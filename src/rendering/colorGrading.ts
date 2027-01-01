import * as THREE from 'three';
import { Pass, FullScreenQuad } from 'three/examples/jsm/postprocessing/Pass.js';
import type { MoodPresetId } from '../config/cityConfig';
import gradingConfigJson from '../config/timeOfDayGrading.json';

export const LUT_SIZE = 32;

export interface LutGradingParams {
  lutUrl?: string;
  lift: [number, number, number];
  gamma: [number, number, number];
  gain: [number, number, number];
  contrast: number;
  pivot: number;
  shadowTint: [number, number, number];
  highlightTint: [number, number, number];
  saturation: number;
  highlightRolloff: number;
  exposureOffsetEv: number;
}

export interface TimeOfDayGradingConfig {
  version: number;
  enabled: boolean;
  intensity: number;
  presets: Record<MoodPresetId, LutGradingParams>;
}

export interface ParsedCubeLut {
  title: string;
  size: number;
  domainMin: [number, number, number];
  domainMax: [number, number, number];
  /** RGBA Uint8Array length size^3 * 4 (universally linearly filterable on WebGL2/Metal). */
  data: Uint8Array;
}

export const DEFAULT_GRADING_CONFIG: TimeOfDayGradingConfig =
  gradingConfigJson as unknown as TimeOfDayGradingConfig;

function clamp01(v: number): number {
  return v < 0 ? 0 : v > 1 ? 1 : v;
}

function srgbToLinear(c: number): number {
  return c <= 0.04045 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4);
}

function linearToSrgb(c: number): number {
  const x = clamp01(c);
  return x <= 0.0031308 ? x * 12.92 : 1.055 * Math.pow(x, 1 / 2.4) - 0.055;
}

/** Fast linear sRGB -> OKLab -> saturation scale -> linear sRGB (gamut clamped). */
function applyOklabSaturation(
  r: number,
  g: number,
  b: number,
  saturation: number,
): [number, number, number] {
  if (Math.abs(saturation - 1) < 1e-4) return [r, g, b];
  const l = 0.4122214708 * r + 0.5363325363 * g + 0.0514459929 * b;
  const m = 0.2119034982 * r + 0.6806995451 * g + 0.1073969566 * b;
  const s = 0.0883024619 * r + 0.2817188376 * g + 0.6299787005 * b;
  const l_ = Math.cbrt(Math.max(0, l));
  const m_ = Math.cbrt(Math.max(0, m));
  const s_ = Math.cbrt(Math.max(0, s));
  const L = 0.2104542553 * l_ + 0.793617785 * m_ - 0.0040720468 * s_;
  const A = (1.9779984951 * l_ - 2.428592205 * m_ + 0.4505937099 * s_) * saturation;
  const B = (0.0259040371 * l_ + 0.7827717662 * m_ - 0.808675766 * s_) * saturation;

  const l2 = L + 0.3963377774 * A + 0.2158037573 * B;
  const m2 = L - 0.1055613458 * A - 0.0638541728 * B;
  const s2 = L - 0.0894841775 * A - 1.291485548 * B;
  const lc = l2 * l2 * l2;
  const mc = m2 * m2 * m2;
  const sc = s2 * s2 * s2;
  return [
    clamp01(4.0767416621 * lc - 3.3077115913 * mc + 0.2309699292 * sc),
    clamp01(-1.2684380046 * lc + 2.6097574011 * mc - 0.3413193965 * sc),
    clamp01(-0.0041960863 * lc - 0.7034186147 * mc + 1.707614701 * sc),
  ];
}

/**
 * Generates a display-domain `size×size×size` RGBA Uint8 3D LUT from parametric
 * Lift/Gamma/Gain, S-curve contrast, shadow/highlight tint split, OKLab saturation,
 * and gamut-safe highlight rolloff. Zero external assets required.
 */
export function generateParametricLutData(
  params: LutGradingParams,
  size = LUT_SIZE,
  out?: Uint8Array,
): Uint8Array {
  const total = size * size * size * 4;
  const data = out && out.length === total ? out : new Uint8Array(total);
  const expGain = Math.pow(2, params.exposureOffsetEv || 0);
  const invMax = 1 / Math.max(1, size - 1);
  const rolloff = clamp01(params.highlightRolloff);

  let idx = 0;
  for (let bz = 0; bz < size; bz++) {
    const sb = bz * invMax;
    for (let gy = 0; gy < size; gy++) {
      const sg = gy * invMax;
      for (let rx = 0; rx < size; rx++) {
        const sr = rx * invMax;

        // Work in linear space for exposure, Lift/Gamma/Gain, and OKLab saturation.
        let r = srgbToLinear(sr) * expGain;
        let g = srgbToLinear(sg) * expGain;
        let b = srgbToLinear(sb) * expGain;

        const luma = 0.2126 * r + 0.7152 * g + 0.0722 * b;
        const hiMask = clamp01(Math.pow(clamp01(luma), 0.75));
        const shMask = 1 - hiMask;

        const ch = (v: number, i: number): number => {
          const tint = params.shadowTint[i] * shMask + params.highlightTint[i] * hiMask;
          const lifted = Math.max(0, v * params.gain[i] * tint + params.lift[i]);
          const gm = Math.max(0.25, params.gamma[i]);
          return clamp01(Math.pow(lifted, 1 / gm));
        };
        r = ch(r, 0);
        g = ch(g, 1);
        b = ch(b, 2);

        // Soft highlight shoulder rolloff to protect sunlit skies/facades.
        if (rolloff > 1e-4) {
          const k = 1 - rolloff * 0.45;
          const compress = (v: number): number =>
            v <= k ? v : k + (1 - k) * ((v - k) / (v - k + (1 - k)));
          r = compress(r);
          g = compress(g);
          b = compress(b);
        }

        [r, g, b] = applyOklabSaturation(r, g, b, params.saturation);

        // Display-domain S-curve contrast around pivot.
        let dr = linearToSrgb(r);
        let dg = linearToSrgb(g);
        let db = linearToSrgb(b);
        const pivot = clamp01(params.pivot);
        const contrast = Math.max(0.2, params.contrast);
        const scurve = (v: number): number => clamp01((v - pivot) * contrast + pivot);
        dr = scurve(dr);
        dg = scurve(dg);
        db = scurve(db);

        data[idx++] = Math.round(dr * 255);
        data[idx++] = Math.round(dg * 255);
        data[idx++] = Math.round(db * 255);
        data[idx++] = 255;
      }
    }
  }
  return data;
}

/** Parses standard Adobe/Resolve `.cube` 3D LUT text into an RGBA Uint8Array. */
export function parseCubeLut(text: string): ParsedCubeLut {
  let title = 'Untitled';
  let size = 0;
  let domainMin: [number, number, number] = [0, 0, 0];
  let domainMax: [number, number, number] = [1, 1, 1];
  const entries: number[] = [];

  const lines = text.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const raw = lines[i].trim();
    if (!raw || raw.startsWith('#')) continue;
    if (raw.startsWith('TITLE')) {
      title = raw.replace(/^TITLE\s+/, '').replace(/^"|"$/g, '');
    } else if (raw.startsWith('LUT_3D_SIZE')) {
      size = parseInt(raw.split(/\s+/)[1], 10);
    } else if (raw.startsWith('DOMAIN_MIN')) {
      const p = raw.split(/\s+/);
      domainMin = [Number(p[1]), Number(p[2]), Number(p[3])];
    } else if (raw.startsWith('DOMAIN_MAX')) {
      const p = raw.split(/\s+/);
      domainMax = [Number(p[1]), Number(p[2]), Number(p[3])];
    } else if (/^[-+0-9.]/.test(raw)) {
      const p = raw.split(/\s+/);
      if (p.length >= 3) {
        entries.push(Number(p[0]), Number(p[1]), Number(p[2]));
      }
    }
  }

  if (size < 2 || size > 65) {
    throw new Error(`Invalid LUT_3D_SIZE: ${size}`);
  }
  const expected = size * size * size;
  if (entries.length < expected * 3) {
    throw new Error(`Incomplete .cube LUT: got ${entries.length / 3} entries, expected ${expected}`);
  }
  const data = new Uint8Array(expected * 4);
  for (let i = 0; i < expected; i++) {
    const si = i * 3;
    const di = i * 4;
    data[di] = Math.round(clamp01(entries[si]) * 255);
    data[di + 1] = Math.round(clamp01(entries[si + 1]) * 255);
    data[di + 2] = Math.round(clamp01(entries[si + 2]) * 255);
    data[di + 3] = 255;
  }
  return { title, size, domainMin, domainMax, data };
}

/** Zero-allocation linear blend between two RGBA Uint8 3D LUT buffers. */
export function blendLutData(
  a: Uint8Array,
  b: Uint8Array,
  t: number,
  out: Uint8Array,
): Uint8Array {
  const k = clamp01(t);
  const inv = 1 - k;
  const len = Math.min(a.length, b.length, out.length);
  for (let i = 0; i < len; i += 4) {
    out[i] = Math.round(a[i] * inv + b[i] * k);
    out[i + 1] = Math.round(a[i + 1] * inv + b[i + 1] * k);
    out[i + 2] = Math.round(a[i + 2] * inv + b[i + 2] * k);
    out[i + 3] = 255;
  }
  return out;
}

export function createLutData3DTexture(data: Uint8Array, size = LUT_SIZE): THREE.Data3DTexture {
  const view = data.buffer instanceof ArrayBuffer
    ? (data as Uint8Array<ArrayBuffer>)
    : new Uint8Array(data);
  const tex = new THREE.Data3DTexture(view, size, size, size);
  tex.format = THREE.RGBAFormat;
  tex.type = THREE.UnsignedByteType;
  tex.minFilter = THREE.LinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.wrapS = THREE.ClampToEdgeWrapping;
  tex.wrapT = THREE.ClampToEdgeWrapping;
  tex.wrapR = THREE.ClampToEdgeWrapping;
  tex.unpackAlignment = 1;
  tex.needsUpdate = true;
  return tex;
}

const COLOR_GRADING_SHADER = {
  uniforms: {
    tDiffuse: { value: null as THREE.Texture | null },
    toneMappingExposure: { value: 1.0 },
    uLut: { value: null as THREE.Data3DTexture | null },
    uLutIntensity: { value: 1.0 },
    uLutSize: { value: LUT_SIZE },
  },
  vertexShader: /* glsl */ `
    varying vec2 vUv;
    void main() {
      vUv = uv;
      gl_Position = projectionMatrix * modelViewMatrix * vec4( position, 1.0 );
    }
  `,
  fragmentShader: /* glsl */ `
    precision highp float;
    precision highp sampler3D;
    uniform sampler2D tDiffuse;
    uniform sampler3D uLut;
    uniform float uLutIntensity;
    uniform float uLutSize;

    #include <tonemapping_pars_fragment>

    varying vec2 vUv;

    void main() {
      vec4 base = texture2D( tDiffuse, vUv );

      #ifdef LINEAR_TONE_MAPPING
        base.rgb = LinearToneMapping( base.rgb );
      #elif defined( REINHARD_TONE_MAPPING )
        base.rgb = ReinhardToneMapping( base.rgb );
      #elif defined( CINEON_TONE_MAPPING )
        base.rgb = CineonToneMapping( base.rgb );
      #elif defined( ACES_FILMIC_TONE_MAPPING )
        base.rgb = ACESFilmicToneMapping( base.rgb );
      #elif defined( AGX_TONE_MAPPING )
        base.rgb = AgXToneMapping( base.rgb );
      #elif defined( NEUTRAL_TONE_MAPPING )
        base.rgb = NeutralToneMapping( base.rgb );
      #endif

      #ifdef SRGB_TRANSFER
        base = sRGBTransferOETF( base );
      #endif

      if ( uLutIntensity > 0.0 ) {
        vec3 c = clamp( base.rgb, 0.0, 1.0 );
        // Half-texel inset aligns texel centers cleanly on [0..1].
        float scale = ( uLutSize - 1.0 ) / uLutSize;
        float offset = 0.5 / uLutSize;
        vec3 graded = texture( uLut, c * scale + offset ).rgb;
        base.rgb = mix( base.rgb, graded, uLutIntensity );
      }

      gl_FragColor = base;
    }
  `,
};

/**
 * Computes the exact defines required for the merged Output + 3D LUT composite pass,
 * mirroring Three.js `OutputPass` so `NoToneMapping` (seam calibration) bypasses cleanly.
 */
export function buildCompositeDefines(
  outputColorSpace: string,
  toneMapping: THREE.ToneMapping,
): Record<string, string> {
  const defines: Record<string, string> = {};
  if (THREE.ColorManagement.getTransfer(outputColorSpace as THREE.ColorSpace) === THREE.SRGBTransfer) {
    defines.SRGB_TRANSFER = '';
  }
  if (toneMapping === THREE.LinearToneMapping) defines.LINEAR_TONE_MAPPING = '';
  else if (toneMapping === THREE.ReinhardToneMapping) defines.REINHARD_TONE_MAPPING = '';
  else if (toneMapping === THREE.CineonToneMapping) defines.CINEON_TONE_MAPPING = '';
  else if (toneMapping === THREE.ACESFilmicToneMapping) defines.ACES_FILMIC_TONE_MAPPING = '';
  else if (toneMapping === THREE.AgXToneMapping) defines.AGX_TONE_MAPPING = '';
  else if (toneMapping === THREE.NeutralToneMapping) defines.NEUTRAL_TONE_MAPPING = '';
  return defines;
}

/**
 * Merged final composite pass executing tone mapping (ACES Filmic + exposure),
 * sRGB OETF transfer, and display-domain 32³ 3D LUT grading in ONE fullscreen pass.
 * Eliminates a separate `OutputPass` read/write and saves 1 shader program.
 */
export class ColorGradingPass extends Pass {
  readonly material: THREE.ShaderMaterial;
  readonly texture: THREE.Data3DTexture;
  private readonly fsQuad: FullScreenQuad;
  private readonly lutCache = new Map<string, Uint8Array>();
  private readonly workingData = new Uint8Array(LUT_SIZE * LUT_SIZE * LUT_SIZE * 4);
  private currentPreset: MoodPresetId = 'crisp-morning';
  private activeParams: LutGradingParams;
  private lastOutputColorSpace: string | null = null;
  private lastToneMapping: THREE.ToneMapping | null = null;

  constructor(initialPreset: MoodPresetId = 'crisp-morning') {
    super();
    this.currentPreset = initialPreset;
    this.activeParams = { ...DEFAULT_GRADING_CONFIG.presets[initialPreset] };
    generateParametricLutData(this.activeParams, LUT_SIZE, this.workingData);
    this.lutCache.set(initialPreset, new Uint8Array(this.workingData));

    this.texture = createLutData3DTexture(this.workingData, LUT_SIZE);
    this.material = new THREE.ShaderMaterial({
      name: 'CompositeOutputColorGradingShader',
      uniforms: THREE.UniformsUtils.clone(COLOR_GRADING_SHADER.uniforms),
      vertexShader: COLOR_GRADING_SHADER.vertexShader,
      fragmentShader: COLOR_GRADING_SHADER.fragmentShader,
      depthTest: false,
      depthWrite: false,
      toneMapped: false,
    });
    this.material.uniforms.uLut.value = this.texture;
    this.material.uniforms.uLutIntensity.value = DEFAULT_GRADING_CONFIG.enabled
      ? DEFAULT_GRADING_CONFIG.intensity
      : 0.0;
    this.fsQuad = new FullScreenQuad(this.material);
    // Always enabled because this pass now performs OutputPass tone mapping + sRGB conversion.
    this.enabled = true;
  }

  getPreset(): MoodPresetId {
    return this.currentPreset;
  }

  getActiveParams(): LutGradingParams {
    return this.activeParams;
  }

  setIntensity(intensity: number): void {
    this.material.uniforms.uLutIntensity.value = clamp01(intensity);
  }

  setPreset(presetId: MoodPresetId): void {
    this.currentPreset = presetId;
    const params = DEFAULT_GRADING_CONFIG.presets[presetId];
    if (!params) return;
    this.activeParams = { ...params };
    let cached = this.lutCache.get(presetId);
    if (!cached) {
      cached = generateParametricLutData(params, LUT_SIZE);
      this.lutCache.set(presetId, cached);
    }
    this.workingData.set(cached);
    this.texture.needsUpdate = true;
    // Try optional .cube upgrade silently in background (fallback already active).
    if (params.lutUrl && typeof fetch !== 'undefined') {
      void this.tryLoadCube(presetId, params.lutUrl);
    }
  }

  private async tryLoadCube(presetId: MoodPresetId, url: string): Promise<void> {
    try {
      const resp = await fetch(url);
      if (!resp.ok) return;
      const text = await resp.text();
      if (!text.includes('LUT_3D_SIZE')) return;
      const parsed = parseCubeLut(text);
      if (parsed.size !== LUT_SIZE) return;
      this.lutCache.set(presetId, parsed.data);
      if (this.currentPreset === presetId) {
        this.workingData.set(parsed.data);
        this.texture.needsUpdate = true;
      }
    } catch {
      // Built-in parametric LUT stays active with zero error noise.
    }
  }

  /** Smooth zero-allocation blend between two preset LUTs. */
  blendPresets(presetA: MoodPresetId, presetB: MoodPresetId, t: number): void {
    const getOrBuild = (id: MoodPresetId): Uint8Array => {
      let buf = this.lutCache.get(id);
      if (!buf) {
        buf = generateParametricLutData(DEFAULT_GRADING_CONFIG.presets[id], LUT_SIZE);
        this.lutCache.set(id, buf);
      }
      return buf;
    };
    blendLutData(getOrBuild(presetA), getOrBuild(presetB), t, this.workingData);
    this.texture.needsUpdate = true;
  }

  /** Live-updates parametric grading overrides (for `window.__applyVisualConfig` / auto-tuner). */
  applyParamsOverride(override: Partial<LutGradingParams>): void {
    this.activeParams = { ...this.activeParams, ...override };
    generateParametricLutData(this.activeParams, LUT_SIZE, this.workingData);
    this.texture.needsUpdate = true;
  }

  override render(
    renderer: THREE.WebGLRenderer,
    writeBuffer: THREE.WebGLRenderTarget,
    readBuffer: THREE.WebGLRenderTarget,
  ): void {
    this.material.uniforms.tDiffuse.value = readBuffer.texture;
    this.material.uniforms.toneMappingExposure.value = renderer.toneMappingExposure;

    if (
      this.lastOutputColorSpace !== renderer.outputColorSpace ||
      this.lastToneMapping !== renderer.toneMapping
    ) {
      this.lastOutputColorSpace = renderer.outputColorSpace;
      this.lastToneMapping = renderer.toneMapping;
      this.material.defines = buildCompositeDefines(renderer.outputColorSpace, renderer.toneMapping);
      this.material.needsUpdate = true;
    }

    if (this.renderToScreen) {
      renderer.setRenderTarget(null);
    } else {
      renderer.setRenderTarget(writeBuffer);
      if (this.clear) {
        renderer.clear(renderer.autoClearColor, renderer.autoClearDepth, renderer.autoClearStencil);
      }
    }
    this.fsQuad.render(renderer);
  }

  override dispose(): void {
    this.texture.dispose();
    this.material.dispose();
    this.fsQuad.dispose();
    this.lutCache.clear();
  }
}
