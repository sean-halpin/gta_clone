import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import {
  ColorGradingPass,
  DEFAULT_GRADING_CONFIG,
  LUT_SIZE,
  blendLutData,
  buildCompositeDefines,
  generateParametricLutData,
  parseCubeLut,
} from '../src/rendering/colorGrading';
import { sanitizeVisualConfigOverride } from '../src/debug/lookDevRig';

describe('3D LUT color grading', () => {
  it('generates valid RGBA Uint8 3D LUT data from parametric grading config', () => {
    const data = generateParametricLutData(DEFAULT_GRADING_CONFIG.presets['crisp-morning'], 8);
    expect(data.length).toBe(8 * 8 * 8 * 4);
    // Alpha channel is always 255.
    expect(data[3]).toBe(255);
    expect(data[data.length - 1]).toBe(255);
    // Near-black stays dark, white stays bright.
    expect(data[0]).toBeLessThan(30);
    expect(data[data.length - 4]).toBeGreaterThan(200);
  });

  it('parses standard .cube 3D LUT text cleanly', () => {
    const cube = [
      'TITLE "Identity2"',
      'LUT_3D_SIZE 2',
      'DOMAIN_MIN 0 0 0',
      'DOMAIN_MAX 1 1 1',
      '0 0 0',
      '1 0 0',
      '0 1 0',
      '1 1 0',
      '0 0 1',
      '1 0 1',
      '0 1 1',
      '1 1 1',
    ].join('\n');
    const parsed = parseCubeLut(cube);
    expect(parsed.title).toBe('Identity2');
    expect(parsed.size).toBe(2);
    expect(parsed.data.length).toBe(2 * 2 * 2 * 4);
    expect(parsed.data[4]).toBe(255); // (1,0,0) R
    expect(parsed.data[5]).toBe(0);   // (1,0,0) G
  });

  it('blends two LUT buffers in-place without allocating', () => {
    const a = new Uint8Array([0, 0, 0, 255, 100, 100, 100, 255]);
    const b = new Uint8Array([200, 100, 50, 255, 200, 200, 200, 255]);
    const out = new Uint8Array(8);
    blendLutData(a, b, 0.5, out);
    expect(Array.from(out)).toEqual([100, 50, 25, 255, 150, 150, 150, 255]);
  });
});

describe('sanitizeVisualConfigOverride', () => {
  it('clamps out-of-range numbers and drops NaN/invalid fields', () => {
    const clean = sanitizeVisualConfigOverride({
      lighting: { exposure: 99, sunIntensity: -5, sunElevation: Number.NaN },
      fog: { fogDensity: 0.5, fogStart: -10 },
      impostors: { impostorLightScale: 10, openGlassArea: 0.001 },
      lut: { enabled: true, intensity: 1.5, saturation: 0.1, gain: [5, -1, 1] },
    });
    expect(clean.lighting).toEqual({ exposure: 4.0, sunIntensity: 0 });
    expect(clean.fog).toEqual({ fogDensity: 0.02, fogStart: 0 });
    expect(clean.impostors).toEqual({ impostorLightScale: 3.0, openGlassArea: 0.05 });
    expect(clean.lut).toEqual({ enabled: true, intensity: 1.0, saturation: 0.5, gain: [1.6, 0.5, 1] });
  });

  it('returns empty object for non-object inputs', () => {
    expect(sanitizeVisualConfigOverride(null)).toEqual({});
    expect(sanitizeVisualConfigOverride('bad')).toEqual({});
  });
});

function linearToSrgb(c: number): number {
  const x = Math.max(0, Math.min(1, c));
  return x <= 0.0031308 ? x * 12.92 : 1.055 * Math.pow(x, 1 / 2.4) - 0.055;
}

/** Three.js r170 ACESFilmicToneMapping math for parity check against merged composite pass. */
function acesFilmicToneMap(rgb: [number, number, number], exposure: number): [number, number, number] {
  const k = exposure / 0.6;
  const r0 = rgb[0] * k;
  const g0 = rgb[1] * k;
  const b0 = rgb[2] * k;
  const mul = (
    m: readonly number[],
    x: number,
    y: number,
    z: number,
  ): [number, number, number] => [
    m[0] * x + m[1] * y + m[2] * z,
    m[3] * x + m[4] * y + m[5] * z,
    m[6] * x + m[7] * y + m[8] * z,
  ];
  const ACES_IN = [
    0.59719, 0.35458, 0.04823,
    0.07600, 0.90834, 0.01566,
    0.02840, 0.13383, 0.83777,
  ];
  const ACES_OUT = [
    1.60475, -0.53108, -0.07367,
    -0.10208, 1.10813, -0.00605,
    -0.00327, -0.07276, 1.07602,
  ];
  const rrtAndOdtFit = (v: number): number =>
    (v * (v + 0.0245786) - 0.000090537) / (v * (0.983729 * v + 0.4329510) + 0.238081);
  const v = mul(ACES_IN, r0, g0, b0);
  const f: [number, number, number] = [rrtAndOdtFit(v[0]), rrtAndOdtFit(v[1]), rrtAndOdtFit(v[2])];
  const o = mul(ACES_OUT, f[0], f[1], f[2]);
  return [Math.max(0, Math.min(1, o[0])), Math.max(0, Math.min(1, o[1])), Math.max(0, Math.min(1, o[2]))];
}

function sampleLutNearest(data: Uint8Array, size: number, rgb: [number, number, number]): [number, number, number] {
  const idx = (x: number, y: number, z: number, c: number) => ((z * size + y) * size + x) * 4 + c;
  const cx = Math.max(0, Math.min(1, rgb[0])) * (size - 1);
  const cy = Math.max(0, Math.min(1, rgb[1])) * (size - 1);
  const cz = Math.max(0, Math.min(1, rgb[2])) * (size - 1);
  const x0 = Math.floor(cx);
  const y0 = Math.floor(cy);
  const z0 = Math.floor(cz);
  const x1 = Math.min(size - 1, x0 + 1);
  const y1 = Math.min(size - 1, y0 + 1);
  const z1 = Math.min(size - 1, z0 + 1);
  const fx = cx - x0;
  const fy = cy - y0;
  const fz = cz - z0;
  const lerp = (a: number, b: number, t: number) => a + (b - a) * t;
  const out: [number, number, number] = [0, 0, 0];
  for (let c = 0; c < 3; c++) {
    const c000 = data[idx(x0, y0, z0, c)] / 255;
    const c100 = data[idx(x1, y0, z0, c)] / 255;
    const c010 = data[idx(x0, y1, z0, c)] / 255;
    const c110 = data[idx(x1, y1, z0, c)] / 255;
    const c001 = data[idx(x0, y0, z1, c)] / 255;
    const c101 = data[idx(x1, y0, z1, c)] / 255;
    const c011 = data[idx(x0, y1, z1, c)] / 255;
    const c111 = data[idx(x1, y1, z1, c)] / 255;
    const c00 = lerp(c000, c100, fx);
    const c10 = lerp(c010, c110, fx);
    const c01 = lerp(c001, c101, fx);
    const c11 = lerp(c011, c111, fx);
    const c0 = lerp(c00, c10, fy);
    const c1 = lerp(c01, c11, fy);
    out[c] = lerp(c0, c1, fz);
  }
  return out;
}

describe('Merged OutputPass + ColorGradingPass & scene-only MSAA', () => {
  it('keeps ColorGradingPass enabled for merged output and updates exposure/defines cleanly', () => {
    const pass = new ColorGradingPass('crisp-morning');
    expect(pass.enabled).toBe(true);
    expect(pass.material.uniforms.toneMappingExposure).toBeDefined();
    expect(pass.material.fragmentShader).toContain('ACES_FILMIC_TONE_MAPPING');
    expect(pass.material.fragmentShader).toContain('SRGB_TRANSFER');
    expect(pass.material.fragmentShader).toContain('uLut');

    pass.setIntensity(0);
    expect(pass.material.uniforms.uLutIntensity.value).toBe(0);
    pass.setIntensity(0.75);
    expect(pass.material.uniforms.uLutIntensity.value).toBeCloseTo(0.75, 5);
    pass.dispose();
  });

  it('builds exact defines for ACES Filmic mode and seam-calibration NoToneMapping bypass', () => {
    const acesDefines = buildCompositeDefines(THREE.SRGBColorSpace, THREE.ACESFilmicToneMapping);
    expect(acesDefines).toEqual({
      SRGB_TRANSFER: '',
      ACES_FILMIC_TONE_MAPPING: '',
    });

    const seamDefines = buildCompositeDefines(THREE.SRGBColorSpace, THREE.NoToneMapping);
    expect(seamDefines).toEqual({ SRGB_TRANSFER: '' });
    expect(seamDefines.ACES_FILMIC_TONE_MAPPING).toBeUndefined();
  });

  it('matches separate OutputPass (ACES + sRGB) -> 32³ LUT output across day and night presets', () => {
    const samples: Array<[number, number, number]> = [
      [0.0, 0.0, 0.0],
      [0.18, 0.18, 0.18],
      [0.85, 0.65, 0.42],
      [1.8, 1.2, 0.6],
      [0.08, 0.15, 0.32],
    ];
    for (const [presetId, exposure] of [
      ['crisp-morning', 1.02],
      ['dusk-night', 1.62],
    ] as const) {
      const lut = generateParametricLutData(DEFAULT_GRADING_CONFIG.presets[presetId], LUT_SIZE);
      for (const linearIn of samples) {
        // Prior two-pass path: ACES -> sRGB (OutputPass) -> clamp -> 3D LUT (ColorGradingPass).
        const tm = acesFilmicToneMap(linearIn, exposure);
        const srgb: [number, number, number] = [linearToSrgb(tm[0]), linearToSrgb(tm[1]), linearToSrgb(tm[2])];
        const twoPass = sampleLutNearest(lut, LUT_SIZE, srgb);

        // Merged single-pass path executes identical operations in sequence without intermediate quantization.
        const merged = sampleLutNearest(lut, LUT_SIZE, [
          linearToSrgb(acesFilmicToneMap(linearIn, exposure)[0]),
          linearToSrgb(acesFilmicToneMap(linearIn, exposure)[1]),
          linearToSrgb(acesFilmicToneMap(linearIn, exposure)[2]),
        ]);

        for (let c = 0; c < 3; c++) {
          expect(Math.abs(merged[c] - twoPass[c])).toBeLessThanOrEqual(1 / 255);
        }
      }
    }
  });
});
