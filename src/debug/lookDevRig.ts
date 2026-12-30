import * as THREE from 'three';
import type { LutGradingParams } from '../rendering/colorGrading';

/** Standard 24-patch X-Rite/Macbeth ColorChecker sRGB values (row-major 4×6). */
export const MACBETH_SRGB_PATCHES: ReadonlyArray<readonly [string, number, number, number]> = [
  // Row 1
  ['dark_skin', 115, 82, 68],
  ['light_skin', 194, 150, 130],
  ['blue_sky', 98, 122, 157],
  ['foliage', 87, 108, 67],
  ['blue_flower', 133, 128, 177],
  ['bluish_green', 103, 189, 170],
  // Row 2
  ['orange', 214, 126, 44],
  ['purplish_blue', 80, 91, 166],
  ['moderate_red', 193, 90, 99],
  ['purple', 94, 60, 108],
  ['yellow_green', 157, 188, 64],
  ['orange_yellow', 224, 163, 46],
  // Row 3
  ['blue', 56, 61, 150],
  ['green', 70, 148, 73],
  ['red', 175, 54, 60],
  ['yellow', 231, 199, 31],
  ['magenta', 187, 86, 149],
  ['cyan', 8, 133, 161],
  // Row 4 (neutral ramp)
  ['white', 243, 243, 242],
  ['neutral_8', 200, 200, 200],
  ['neutral_65', 160, 160, 160],
  ['neutral_5', 122, 122, 121],
  ['neutral_35', 85, 85, 85],
  ['black', 52, 52, 52],
];

export interface BallScreenRoi {
  cx: number;
  cy: number;
  r: number;
}

export interface PatchScreenRoi {
  name: string;
  x: number;
  y: number;
  w: number;
  h: number;
  expectedSrgb: [number, number, number];
}

export interface LookDevMetadata {
  greyBall: BallScreenRoi;
  chromeBall: BallScreenRoi;
  macbethPatches: PatchScreenRoi[];
}

export interface VisualConfigOverride {
  lighting?: Partial<{
    sunElevation: number;
    sunAzimuth: number;
    sunIntensity: number;
    hemiIntensity: number;
    ambientIntensity: number;
    envMapIntensity: number;
    exposure: number;
  }>;
  fog?: Partial<{
    fogDensity: number;
    fogStart: number;
    heightFogFalloff: number;
    maxMidFogOpacity: number;
  }>;
  impostors?: Partial<{
    impostorLightScale: number;
    impostorGlassFresnel: number;
    impostorGlassSpecular: number;
    impostorBevelStrength: number;
    openGlassArea: number;
    canyonBounceIntensity: number;
  }>;
  lut?: Partial<LutGradingParams> & { enabled?: boolean; intensity?: number };
}

function clampFinite(v: unknown, min: number, max: number): number | undefined {
  if (typeof v !== 'number' || !Number.isFinite(v)) return undefined;
  return Math.max(min, Math.min(max, v));
}

function clampRgb(v: unknown, min: number, max: number): [number, number, number] | undefined {
  if (!Array.isArray(v) || v.length !== 3) return undefined;
  const r = clampFinite(v[0], min, max);
  const g = clampFinite(v[1], min, max);
  const b = clampFinite(v[2], min, max);
  if (r === undefined || g === undefined || b === undefined) return undefined;
  return [r, g, b];
}

/**
 * Pure validator/sanitizer for `window.__applyVisualConfig(partialConfig)` so the
 * numerical auto-tuner can safely explore bounded uniforms without NaN/clipping.
 */
export function sanitizeVisualConfigOverride(raw: unknown): VisualConfigOverride {
  if (!raw || typeof raw !== 'object') return {};
  const src = raw as Record<string, unknown>;
  const out: VisualConfigOverride = {};

  if (src.lighting && typeof src.lighting === 'object') {
    const l = src.lighting as Record<string, unknown>;
    const clean: NonNullable<VisualConfigOverride['lighting']> = {};
    const elev = clampFinite(l.sunElevation, 2, 89);
    const azim = clampFinite(l.sunAzimuth, -360, 360);
    const sunI = clampFinite(l.sunIntensity, 0, 8);
    const hemiI = clampFinite(l.hemiIntensity, 0, 5);
    const ambI = clampFinite(l.ambientIntensity, 0, 4);
    const envI = clampFinite(l.envMapIntensity, 0, 4);
    const exp = clampFinite(l.exposure, 0.2, 4.0);
    if (elev !== undefined) clean.sunElevation = elev;
    if (azim !== undefined) clean.sunAzimuth = azim;
    if (sunI !== undefined) clean.sunIntensity = sunI;
    if (hemiI !== undefined) clean.hemiIntensity = hemiI;
    if (ambI !== undefined) clean.ambientIntensity = ambI;
    if (envI !== undefined) clean.envMapIntensity = envI;
    if (exp !== undefined) clean.exposure = exp;
    if (Object.keys(clean).length > 0) out.lighting = clean;
  }

  if (src.fog && typeof src.fog === 'object') {
    const f = src.fog as Record<string, unknown>;
    const clean: NonNullable<VisualConfigOverride['fog']> = {};
    const dens = clampFinite(f.fogDensity, 0, 0.02);
    const start = clampFinite(f.fogStart, 0, 600);
    const falloff = clampFinite(f.heightFogFalloff, 0, 1);
    const maxMid = clampFinite(f.maxMidFogOpacity, 0, 1);
    if (dens !== undefined) clean.fogDensity = dens;
    if (start !== undefined) clean.fogStart = start;
    if (falloff !== undefined) clean.heightFogFalloff = falloff;
    if (maxMid !== undefined) clean.maxMidFogOpacity = maxMid;
    if (Object.keys(clean).length > 0) out.fog = clean;
  }

  if (src.impostors && typeof src.impostors === 'object') {
    const imp = src.impostors as Record<string, unknown>;
    const clean: NonNullable<VisualConfigOverride['impostors']> = {};
    const lightS = clampFinite(imp.impostorLightScale, 0.1, 3.0);
    const fres = clampFinite(imp.impostorGlassFresnel, 0, 3.0);
    const spec = clampFinite(imp.impostorGlassSpecular, 0, 4.0);
    const bevel = clampFinite(imp.impostorBevelStrength, 0, 2.0);
    const openGlass = clampFinite(imp.openGlassArea, 0.05, 1.0);
    const canyon = clampFinite(imp.canyonBounceIntensity, 0, 2.5);
    if (lightS !== undefined) clean.impostorLightScale = lightS;
    if (fres !== undefined) clean.impostorGlassFresnel = fres;
    if (spec !== undefined) clean.impostorGlassSpecular = spec;
    if (bevel !== undefined) clean.impostorBevelStrength = bevel;
    if (openGlass !== undefined) clean.openGlassArea = openGlass;
    if (canyon !== undefined) clean.canyonBounceIntensity = canyon;
    if (Object.keys(clean).length > 0) out.impostors = clean;
  }

  if (src.lut && typeof src.lut === 'object') {
    const lt = src.lut as Record<string, unknown>;
    const clean: NonNullable<VisualConfigOverride['lut']> = {};
    if (typeof lt.enabled === 'boolean') clean.enabled = lt.enabled;
    const inten = clampFinite(lt.intensity, 0, 1);
    const lift = clampRgb(lt.lift, -0.15, 0.15);
    const gamma = clampRgb(lt.gamma, 0.5, 2.0);
    const gain = clampRgb(lt.gain, 0.5, 1.6);
    const contrast = clampFinite(lt.contrast, 0.6, 1.6);
    const pivot = clampFinite(lt.pivot, 0.1, 0.8);
    const shTint = clampRgb(lt.shadowTint, 0.75, 1.25);
    const hiTint = clampRgb(lt.highlightTint, 0.75, 1.25);
    const sat = clampFinite(lt.saturation, 0.5, 1.6);
    const rolloff = clampFinite(lt.highlightRolloff, 0, 0.8);
    const expEv = clampFinite(lt.exposureOffsetEv, -1.5, 1.5);
    if (inten !== undefined) clean.intensity = inten;
    if (lift) clean.lift = lift;
    if (gamma) clean.gamma = gamma;
    if (gain) clean.gain = gain;
    if (contrast !== undefined) clean.contrast = contrast;
    if (pivot !== undefined) clean.pivot = pivot;
    if (shTint) clean.shadowTint = shTint;
    if (hiTint) clean.highlightTint = hiTint;
    if (sat !== undefined) clean.saturation = sat;
    if (rolloff !== undefined) clean.highlightRolloff = rolloff;
    if (expEv !== undefined) clean.exposureOffsetEv = expEv;
    if (Object.keys(clean).length > 0) out.lut = clean;
  }

  return out;
}

/**
 * Temporary VFX Look-Dev calibration triad:
 *  - 18% Diffuse Grey Ball (linear reflectance 0.18, roughness 1.0, metalness 0.0)
 *  - 100% Chrome Ball (roughness 0.02, metalness 1.0)
 *  - 24-patch Macbeth ColorChecker card (exact linear sRGB reflectances)
 *
 * Strictly disposes every temporary geometry/material when done.
 */
export class LookDevCalibrationRig {
  readonly group = new THREE.Group();
  private readonly greyBall: THREE.Mesh;
  private readonly chromeBall: THREE.Mesh;
  private readonly patchMeshes: Array<{ name: string; mesh: THREE.Mesh; expectedSrgb: [number, number, number] }> = [];
  private readonly disposables: Array<{ dispose: () => void }> = [];
  private readonly ballRadius = 0.52;
  private readonly patchW = 0.175;
  private readonly patchH = 0.175;

  constructor() {
    this.group.name = 'vfx-lookdev-rig';

    const sphereGeo = new THREE.SphereGeometry(this.ballRadius, 48, 32);
    this.disposables.push(sphereGeo);

    // Exact linear 0.18 reflectance (bypass sRGB conversion via setRGB directly).
    const greyMat = new THREE.MeshStandardMaterial({
      color: new THREE.Color().setRGB(0.18, 0.18, 0.18),
      roughness: 1.0,
      metalness: 0.0,
      envMapIntensity: 1.0,
    });
    const chromeMat = new THREE.MeshStandardMaterial({
      color: new THREE.Color().setRGB(1.0, 1.0, 1.0),
      roughness: 0.02,
      metalness: 1.0,
      envMapIntensity: 1.0,
    });
    this.disposables.push(greyMat, chromeMat);

    this.greyBall = new THREE.Mesh(sphereGeo, greyMat);
    this.greyBall.position.set(-1.35, 0.35, 0);
    this.greyBall.castShadow = false;
    this.greyBall.receiveShadow = true;

    this.chromeBall = new THREE.Mesh(sphereGeo, chromeMat);
    this.chromeBall.position.set(1.35, 0.35, 0);
    this.chromeBall.castShadow = false;
    this.chromeBall.receiveShadow = false;

    const cardBackGeo = new THREE.BoxGeometry(1.32, 0.90, 0.03);
    const cardBackMat = new THREE.MeshStandardMaterial({
      color: new THREE.Color().setRGB(0.03, 0.03, 0.03),
      roughness: 0.95,
      metalness: 0.0,
    });
    const cardBack = new THREE.Mesh(cardBackGeo, cardBackMat);
    cardBack.position.set(0, 0.35, -0.02);
    this.disposables.push(cardBackGeo, cardBackMat);

    const patchGeo = new THREE.PlaneGeometry(this.patchW, this.patchH);
    this.disposables.push(patchGeo);

    const gap = 0.032;
    const cols = 6;
    const rows = 4;
    const startX = -((cols - 1) * (this.patchW + gap)) * 0.5;
    const startY = 0.35 + ((rows - 1) * (this.patchH + gap)) * 0.5;

    for (let i = 0; i < MACBETH_SRGB_PATCHES.length; i++) {
      const [name, sr, sg, sb] = MACBETH_SRGB_PATCHES[i];
      const col = i % cols;
      const row = Math.floor(i / cols);
      const colLin = new THREE.Color().setRGB(sr / 255, sg / 255, sb / 255, THREE.SRGBColorSpace);
      const mat = new THREE.MeshStandardMaterial({
        color: colLin,
        roughness: 0.92,
        metalness: 0.0,
        envMapIntensity: 0.7,
      });
      this.disposables.push(mat);
      const pm = new THREE.Mesh(patchGeo, mat);
      pm.position.set(startX + col * (this.patchW + gap), startY - row * (this.patchH + gap), 0.002);
      this.group.add(pm);
      this.patchMeshes.push({ name, mesh: pm, expectedSrgb: [sr, sg, sb] });
    }

    this.group.add(this.greyBall, this.chromeBall, cardBack);
  }

  /** Positions the calibration triad directly in front of the camera facing it cleanly. */
  placeInFrontOf(camera: THREE.PerspectiveCamera, distance = 4.6): void {
    const forward = new THREE.Vector3(0, 0, -1).applyQuaternion(camera.quaternion);
    this.group.position.copy(camera.position).addScaledVector(forward, distance);
    this.group.position.y -= 0.32;
    this.group.quaternion.copy(camera.quaternion);
    this.group.updateMatrixWorld(true);
  }

  /** Projects exact pixel ROIs for both balls and all 24 Macbeth patches. */
  computeScreenMetadata(
    camera: THREE.PerspectiveCamera,
    width: number,
    height: number,
  ): LookDevMetadata {
    camera.updateMatrixWorld(true);
    const tmp = new THREE.Vector3();
    const project = (worldPos: THREE.Vector3): [number, number] => {
      tmp.copy(worldPos).project(camera);
      return [(tmp.x * 0.5 + 0.5) * width, (-tmp.y * 0.5 + 0.5) * height];
    };
    const projectBall = (mesh: THREE.Mesh): BallScreenRoi => {
      const center = new THREE.Vector3();
      mesh.getWorldPosition(center);
      const [cx, cy] = project(center);
      const edge = center.clone().add(
        new THREE.Vector3(this.ballRadius, 0, 0).applyQuaternion(camera.quaternion),
      );
      const [ex, ey] = project(edge);
      return {
        cx: Number(cx.toFixed(1)),
        cy: Number(cy.toFixed(1)),
        r: Number(Math.hypot(ex - cx, ey - cy).toFixed(1)),
      };
    };

    const macbethPatches: PatchScreenRoi[] = this.patchMeshes.map(({ name, mesh, expectedSrgb }) => {
      const c = new THREE.Vector3();
      mesh.getWorldPosition(c);
      const [cx, cy] = project(c);
      const right = c.clone().add(new THREE.Vector3(this.patchW * 0.5, 0, 0).applyQuaternion(camera.quaternion));
      const up = c.clone().add(new THREE.Vector3(0, this.patchH * 0.5, 0).applyQuaternion(camera.quaternion));
      const [rx] = project(right);
      const [, uy] = project(up);
      const w = Math.max(2, Math.abs(rx - cx) * 2);
      const h = Math.max(2, Math.abs(cy - uy) * 2);
      return {
        name,
        x: Number((cx - w * 0.5).toFixed(1)),
        y: Number((cy - h * 0.5).toFixed(1)),
        w: Number(w.toFixed(1)),
        h: Number(h.toFixed(1)),
        expectedSrgb,
      };
    });

    return {
      greyBall: projectBall(this.greyBall),
      chromeBall: projectBall(this.chromeBall),
      macbethPatches,
    };
  }

  dispose(): void {
    for (const d of this.disposables) d.dispose();
    this.disposables.length = 0;
  }
}
