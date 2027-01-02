import * as THREE from 'three';
import { CITY_CONFIG } from '../config/cityConfig';
import { GAMEPLAY_CAMERA_UNIFORMS } from '../camera/gameplayCameraUniforms';
import {
  computeNightFactor,
  injectAnalyticNightLighting,
  updateAnalyticNightUniforms,
} from '../lighting/analyticNightLighting';
import {
  applyStreetFixtureMaterial,
  evaluateStreetFixtureLightState,
} from '../lighting/streetFixtureLighting';
import { type CityConfig, getCellSize } from './config';
import {
  createBoxPart,
  createCylinderPart,
  ensureSequentialIndex,
  mergeBufferGeometries,
} from './manhattan/geometryUtils';
import { heightCanvasToNormalTexture } from './manhattan/surfaceMaps';
import { createSeededRandom } from './manhattan/types';
import { createStreetTreeGeometry, createTreeAtlasTexture } from './trees';
import {
  NYC_TAXI_YELLOW,
  SPORT_COUPE_PALETTE,
  createSportCoupeGeometry,
  createSportCoupeMaterial,
  createSportCoupePaintColor,
  updateSportCoupeUniforms,
} from './sportCoupe';
import { type AnisotropyTier, registerAnisotropyTexture } from './textureQuality';

export const STREET_ELEVATION = {
  roadY: 0.0,
  markingsY: 0.01,
  sidewalkHeight: 0.15,
  sidewalkWidth: 2.5,
  cornerChamfer: 1.5,
  lampCurbInset: 0.45,
} as const;

/** Shared tactile ADA curb-ramp pad dimensions (relative to sidewalk half-extent). */
export const TACTILE_PAD_LAYOUT = {
  /** Distance from curb edge inward to pad center. */
  insetFromCurb: 0.52,
  /** Distance from adjacent perpendicular curb edge to pad center along the curb. */
  offsetAlongCurb: 2.35,
  /** Pad depth perpendicular to the curb. */
  depth: 0.62,
  /** Pad width parallel to the curb. */
  width: 1.35,
} as const;

export interface TactilePadRect {
  minX: number;
  maxX: number;
  minZ: number;
  maxZ: number;
}

/** Returns all 8 tactile ADA curb-ramp pad AABBs in cell-local XZ coordinates. */
export function getTactilePadRects(sidewalkExtent: number): TactilePadRect[] {
  const half = sidewalkExtent / 2;
  const padInset = half - TACTILE_PAD_LAYOUT.insetFromCurb;
  const padCross = half - TACTILE_PAD_LAYOUT.offsetAlongCurb;
  const halfD = TACTILE_PAD_LAYOUT.depth * 0.5;
  const halfW = TACTILE_PAD_LAYOUT.width * 0.5;
  const rects: TactilePadRect[] = [];
  for (const sx of [-1, 1] as const) {
    for (const sz of [-1, 1] as const) {
      const cxA = sx * padInset;
      const czA = sz * padCross;
      rects.push({ minX: cxA - halfD, maxX: cxA + halfD, minZ: czA - halfW, maxZ: czA + halfW });
      const cxB = sx * padCross;
      const czB = sz * padInset;
      rects.push({ minX: cxB - halfW, maxX: cxB + halfW, minZ: czB - halfD, maxZ: czB + halfD });
    }
  }
  return rects;
}

function configureTexture(
  tex: THREE.Texture,
  repeat: boolean,
  isColor: boolean,
  tier: AnisotropyTier = 'hero',
): THREE.Texture {
  tex.wrapS = repeat ? THREE.RepeatWrapping : THREE.ClampToEdgeWrapping;
  tex.wrapT = repeat ? THREE.RepeatWrapping : THREE.ClampToEdgeWrapping;
  tex.generateMipmaps = true;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.magFilter = THREE.LinearFilter;
  if (isColor) {
    tex.colorSpace = THREE.SRGBColorSpace;
  }
  tex.needsUpdate = true;
  return registerAnisotropyTexture(tex, tier);
}

function makeFallbackTexture(
  size: number,
  fill: [number, number, number, number],
  isColor: boolean,
  tier: AnisotropyTier = 'hero',
): THREE.DataTexture {
  const data = new Uint8Array(size * size * 4);
  for (let i = 0; i < size * size; i++) {
    const idx = i * 4;
    data[idx] = fill[0];
    data[idx + 1] = fill[1];
    data[idx + 2] = fill[2];
    data[idx + 3] = fill[3];
  }
  const tex = new THREE.DataTexture(data, size, size, THREE.RGBAFormat);
  return configureTexture(tex, true, isColor, tier) as THREE.DataTexture;
}

/**
 * Upgraded 512x512 asphalt maps: subtle charcoal aggregate (#1f2226–#292d32),
 * tangent-space normalMap, and wet/worn specular roughnessMap (tire tracks ~0.42,
 * damp patches ~0.28, shoulder aggregate ~0.85).
 */
function createAsphaltMaps(): {
  map: THREE.Texture;
  normalMap: THREE.Texture;
  roughnessMap: THREE.Texture;
} {
  if (typeof document === 'undefined') {
    return {
      map: makeFallbackTexture(32, [35, 38, 42, 255], true),
      normalMap: makeFallbackTexture(32, [128, 128, 255, 255], false),
      roughnessMap: makeFallbackTexture(32, [185, 185, 185, 255], false),
    };
  }

  const size = 512;
  const rand = createSeededRandom(701);
  const makeCanvas = (builder: (data: Uint8ClampedArray) => void) => {
    const canvas = document.createElement('canvas');
    canvas.width = size;
    canvas.height = size;
    const ctx = canvas.getContext('2d');
    if (ctx) {
      const img = ctx.createImageData(size, size);
      builder(img.data);
      ctx.putImageData(img, 0, 0);
    }
    return canvas;
  };

  const albedoCanvas = makeCanvas((data) => {
    // Neutral dusty NYC charcoal asphalt (no bluish tint) with aggregate grain and subtle tire-track polish.
    for (let y = 0; y < size; y++) {
      const v = y / size;
      for (let x = 0; x < size; x++) {
        const u = x / size;
        const trackA = Math.exp(-Math.pow((u - 0.25) / 0.09, 2));
        const trackB = Math.exp(-Math.pow((u - 0.75) / 0.09, 2));
        const polish = (trackA + trackB) * 7.5;
        const gutter = (Math.exp(-Math.pow(u / 0.06, 2)) + Math.exp(-Math.pow((1 - u) / 0.06, 2))) * 14.0;
        const mottle = Math.sin(u * Math.PI * 2 + 0.5) * Math.sin(v * Math.PI * 2 - 0.3) * 5.0;
        const speck = (rand() - 0.5) * 14.0;
        const base = Math.max(40, Math.min(96, Math.round(70 + speck + polish - gutter + mottle)));
        const idx = (y * size + x) * 4;
        data[idx] = base;
        data[idx + 1] = base + 1;
        data[idx + 2] = base + 2;
        data[idx + 3] = 255;
      }
    }
  });
  // Stamp deterministic weathered utility-cut tar patches & meandering crack seams onto albedo + height + roughness.
  const patches: Array<[number, number, number, number, string]> = [
    [64, 96, 86, 58, 'rgba(38, 39, 41, 0.62)'],
    [290, 210, 112, 66, 'rgba(46, 46, 49, 0.54)'],
    [152, 368, 72, 92, 'rgba(34, 35, 38, 0.64)'],
  ];
  const cracks: Array<Array<[number, number]>> = [];
  for (let c = 0; c < 5; c++) {
    let cx = Math.floor(rand() * size);
    let cy = Math.floor(rand() * size);
    const pts: Array<[number, number]> = [[cx, cy]];
    for (let s = 0; s < 14; s++) {
      cx += (rand() - 0.35) * 32;
      cy += (rand() - 0.5) * 28;
      pts.push([cx, cy]);
    }
    cracks.push(pts);
  }
  const aCtx = albedoCanvas.getContext('2d');
  if (aCtx) {
    for (const [px, py, pw, ph, fill] of patches) {
      aCtx.fillStyle = fill;
      aCtx.fillRect(px, py, pw, ph);
      // Softly weathered tar-sealed perimeter seam
      aCtx.strokeStyle = 'rgba(28, 29, 32, 0.34)';
      aCtx.lineWidth = 2;
      aCtx.strokeRect(px, py, pw, ph);
      aCtx.strokeStyle = 'rgba(56, 58, 61, 0.22)';
      aCtx.lineWidth = 1;
      aCtx.strokeRect(px + 1.5, py + 1.5, pw - 3, ph - 3);
    }
    aCtx.strokeStyle = 'rgba(24, 24, 27, 0.36)';
    aCtx.lineWidth = 1.25;
    for (const pts of cracks) {
      aCtx.beginPath();
      aCtx.moveTo(pts[0][0], pts[0][1]);
      for (let s = 1; s < pts.length; s++) aCtx.lineTo(pts[s][0], pts[s][1]);
      aCtx.stroke();
    }
  }
  const map = configureTexture(new THREE.CanvasTexture(albedoCanvas), true, true);
  map.repeat.set(3, 3);

  const heightCanvas = makeCanvas((data) => {
    for (let y = 0; y < size; y++) {
      const v = y / size;
      for (let x = 0; x < size; x++) {
        const u = x / size;
        const cluster = Math.sin(u * Math.PI * 2 * 6) * Math.cos(v * Math.PI * 2 * 5) * 8;
        const fine = (rand() - 0.5) * 28;
        const h = Math.max(96, Math.min(164, Math.round(128 + cluster + fine)));
        const idx = (y * size + x) * 4;
        data[idx] = h;
        data[idx + 1] = h;
        data[idx + 2] = h;
        data[idx + 3] = 255;
      }
    }
  });
  const hCtx = heightCanvas.getContext('2d');
  if (hCtx) {
    for (const [px, py, pw, ph] of patches) {
      hCtx.strokeStyle = 'rgb(96, 96, 96)';
      hCtx.lineWidth = 2;
      hCtx.strokeRect(px, py, pw, ph);
      hCtx.fillStyle = 'rgba(138, 138, 138, 0.28)';
      hCtx.fillRect(px + 2, py + 2, pw - 4, ph - 4);
    }
    hCtx.strokeStyle = 'rgb(92, 92, 92)';
    hCtx.lineWidth = 1.25;
    for (const pts of cracks) {
      hCtx.beginPath();
      hCtx.moveTo(pts[0][0], pts[0][1]);
      for (let s = 1; s < pts.length; s++) hCtx.lineTo(pts[s][0], pts[s][1]);
      hCtx.stroke();
    }
  }
  const normalMap = heightCanvasToNormalTexture(heightCanvas, 1.05);
  normalMap.repeat.set(3, 3);

  const roughCanvas = makeCanvas((data) => {
    for (let y = 0; y < size; y++) {
      const v = y / size;
      for (let x = 0; x < size; x++) {
        const u = x / size;
        // Matte weathered NYC asphalt (0.84–0.94) with subtly smoother tire ruts (~0.74).
        const track = Math.min(
          1,
          Math.exp(-Math.pow((u - 0.25) / 0.1, 2)) +
            Math.exp(-Math.pow((u - 0.75) / 0.1, 2)),
        );
        const dampPatch = Math.pow(
          Math.max(0, Math.sin(u * Math.PI * 2 + 0.6) * Math.sin(v * Math.PI * 2 - 0.4)),
          1.6,
        );
        const trackDrop = 0.14 * CITY_CONFIG.streetscape.tireTrackContrast;
        let rough = 0.89 - track * trackDrop - dampPatch * 0.08 + (rand() - 0.5) * 0.08;
        rough = Math.max(0.64, Math.min(0.95, rough));
        const byte = Math.round(rough * 255);
        const idx = (y * size + x) * 4;
        data[idx] = byte;
        data[idx + 1] = byte;
        data[idx + 2] = byte;
        data[idx + 3] = 255;
      }
    }
  });
  const rCtx = roughCanvas.getContext('2d');
  if (rCtx) {
    rCtx.fillStyle = 'rgb(168, 168, 168)'; // smoother tar patches (~0.66 roughness)
    for (const [px, py, pw, ph] of patches) {
      rCtx.fillRect(px, py, pw, ph);
    }
  }
  const roughnessMap = configureTexture(new THREE.CanvasTexture(roughCanvas), true, false);
  roughnessMap.repeat.set(3, 3);

  return { map, normalMap, roughnessMap };
}

/** Soft-edged rounded-box + 4-tire contact shadow texture for grounded parked vehicles (y = 0.008m). */
function createContactShadowTexture(): THREE.Texture {
  if (typeof document === 'undefined') {
    return makeFallbackTexture(32, [0, 0, 0, 150], true, 'minor');
  }
  const size = 128;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');
  if (ctx) {
    const img = ctx.createImageData(size, size);
    const data = img.data;
    const smoothstep = (e0: number, e1: number, x: number) => {
      const t = Math.max(0, Math.min(1, (x - e0) / (e1 - e0)));
      return t * t * (3 - 2 * t);
    };
    for (let y = 0; y < size; y++) {
      const py = (y / (size - 1) - 0.5) * 2;
      const my = Math.abs(py) * 2.625;
      for (let x = 0; x < size; x++) {
        const px = (x / (size - 1) - 0.5) * 2;
        const mx = Math.abs(px) * 1.275;
        const qx = mx - 0.84 + 0.28;
        const qy = my - 1.98 + 0.28;
        const boxSdf = Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - 0.28;
        const core = 1 - smoothstep(-0.08, 0.28, boxSdf);
        const soft = 1 - smoothstep(-0.18, 0.52, boxSdf);
        const td = Math.hypot((mx - 0.905) / 0.22, (my - 1.38) / 0.42);
        const tireCore = 1 - smoothstep(0.08, 0.62, td);
        const tireSkirt = 1 - smoothstep(0.22, 1.0, td);
        const a = Math.max(0, Math.min(1, Math.max(core * 0.72 + soft * 0.28, tireCore * 1.1 + tireSkirt * 0.3)));
        const idx = (y * size + x) * 4;
        data[idx] = 6;
        data[idx + 1] = 8;
        data[idx + 2] = 12;
        data[idx + 3] = Math.round(a * 212);
      }
    }
    ctx.putImageData(img, 0, 0);
  }
  return configureTexture(new THREE.CanvasTexture(canvas), false, true, 'hero');
}

/** Shared quadratic radial-gradient soft warm light pool texture (fades smoothly before curb edges). */
function createLightPoolTexture(): THREE.Texture {
  if (typeof document === 'undefined') {
    return makeFallbackTexture(32, [255, 213, 145, 90], true, 'minor');
  }

  const size = 128;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');
  if (ctx) {
    const img = ctx.createImageData(size, size);
    const data = img.data;
    const half = size / 2;
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        const dx = (x - half) / half;
        const dy = (y - half) / half;
        const r = Math.min(1, Math.hypot(dx, dy));
        // Ultra-soft cubic/exponential falloff with warm sodium-vapor gradient (#ffd28a -> #ff9e3d -> 0).
        const falloff = Math.pow(Math.max(0.0, 1.0 - r), 3.2);
        const alpha = Math.round(falloff * 165);
        const idx = (y * size + x) * 4;
        data[idx] = 255;
        data[idx + 1] = Math.round(210 - r * 52); // 210 -> 158
        data[idx + 2] = Math.round(138 - r * 77); // 138 -> 61
        data[idx + 3] = alpha;
      }
    }
    ctx.putImageData(img, 0, 0);
  }

  return configureTexture(new THREE.CanvasTexture(canvas), false, true, 'hero');
}

/** Procedural weathered urban NYC concrete sidewalk PBR maps (#7d8187) with expansion joints, aggregate, scuffs, and repair patches. */
function createSidewalkMaps(): {
  map: THREE.Texture;
  normalMap: THREE.Texture;
  roughnessMap: THREE.Texture;
} {
  if (typeof document === 'undefined') {
    return {
      map: makeFallbackTexture(32, [125, 129, 135, 255], true),
      normalMap: makeFallbackTexture(32, [128, 128, 255, 255], false),
      roughnessMap: makeFallbackTexture(32, [224, 224, 224, 255], false),
    };
  }

  const size = 512;
  const rand = createSeededRandom(702);
  const makeCanvas = (builder: (data: Uint8ClampedArray) => void) => {
    const canvas = document.createElement('canvas');
    canvas.width = size;
    canvas.height = size;
    const ctx = canvas.getContext('2d');
    if (ctx) {
      const img = ctx.createImageData(size, size);
      builder(img.data);
      ctx.putImageData(img, 0, 0);
    }
    return canvas;
  };

  // Pre-build 2x2 slab tonal offsets inside one tile so adjacent slabs vary subtly without seams.
  const slabTints = [0, -6, 5, -3];
  const slabRough = [0, 14, -12, 8];

  const albedoCanvas = makeCanvas((data) => {
    for (let y = 0; y < size; y++) {
      const v = y / size;
      const row = y < size * 0.5 ? 0 : 1;
      const ly = (y % (size * 0.5)) / (size * 0.5);
      const isRowJoint = ly < 0.016 || ly > 0.984;
      const isRowEdgeWear = !isRowJoint && (ly < 0.045 || ly > 0.955);
      for (let x = 0; x < size; x++) {
        const u = x / size;
        const col = x < size * 0.5 ? 0 : 1;
        const lx = (x % (size * 0.5)) / (size * 0.5);
        const isColJoint = lx < 0.016 || lx > 0.984;
        const isColEdgeWear = !isColJoint && (lx < 0.045 || lx > 0.955);
        const sIdx = row * 2 + col;
        const grain = (rand() - 0.5) * 20;
        const mottle = Math.sin(u * Math.PI * 2 * 2 + 0.4) * Math.cos(v * Math.PI * 2 * 2 - 0.5) * 6;
        const isJoint = isRowJoint || isColJoint;
        const edgeWear = isRowEdgeWear || isColEdgeWear ? -8 : 0;
        const base = isJoint
          ? 84 + grain * 0.35
          : 127 + slabTints[sIdx] + grain * 0.72 + mottle + edgeWear;
        const idx = (y * size + x) * 4;
        data[idx] = Math.round(Math.max(50, Math.min(200, base + 1)));
        data[idx + 1] = Math.round(Math.max(50, Math.min(200, base + 2)));
        data[idx + 2] = Math.round(Math.max(50, Math.min(200, base + 4)));
        data[idx + 3] = 255;
      }
    }
  });
  // Stamp subtle realistic sidewalk scuffs, gum specks, and a small patched concrete repair.
  const sCtx = albedoCanvas.getContext('2d');
  if (sCtx) {
    sCtx.fillStyle = 'rgba(148, 150, 152, 0.36)';
    sCtx.fillRect(62, 312, 92, 68);
    for (let i = 0; i < 18; i++) {
      const gx = rand() * size;
      const gy = rand() * size;
      const gr = 2 + rand() * 8;
      sCtx.fillStyle = `rgba(68, 70, 74, ${(0.08 + rand() * 0.14).toFixed(2)})`;
      sCtx.beginPath();
      sCtx.arc(gx, gy, gr, 0, Math.PI * 2);
      sCtx.fill();
    }
    // Hairline crack across one slab
    sCtx.strokeStyle = 'rgba(66, 68, 72, 0.45)';
    sCtx.lineWidth = 1.5;
    sCtx.beginPath();
    sCtx.moveTo(286, 64);
    sCtx.lineTo(318, 108);
    sCtx.lineTo(342, 134);
    sCtx.lineTo(368, 186);
    sCtx.stroke();
  }

  const heightCanvas = makeCanvas((data) => {
    for (let y = 0; y < size; y++) {
      const ly = (y % (size * 0.5)) / (size * 0.5);
      const isRowJoint = ly < 0.016 || ly > 0.984;
      const isRowBevel = !isRowJoint && (ly < 0.036 || ly > 0.964);
      for (let x = 0; x < size; x++) {
        const lx = (x % (size * 0.5)) / (size * 0.5);
        const isColJoint = lx < 0.016 || lx > 0.984;
        const isColBevel = !isColJoint && (lx < 0.036 || lx > 0.964);
        const isJoint = isRowJoint || isColJoint;
        const isBevel = isRowBevel || isColBevel;
        const h = isJoint
          ? 52 + (rand() - 0.5) * 10
          : (isBevel ? 106 : 142) + (rand() - 0.5) * 24;
        const byte = Math.max(24, Math.min(220, Math.round(h)));
        const idx = (y * size + x) * 4;
        data[idx] = byte;
        data[idx + 1] = byte;
        data[idx + 2] = byte;
        data[idx + 3] = 255;
      }
    }
  });
  const shCtx = heightCanvas.getContext('2d');
  if (shCtx) {
    shCtx.strokeStyle = 'rgb(76, 76, 76)';
    shCtx.lineWidth = 2;
    shCtx.beginPath();
    shCtx.moveTo(286, 64);
    shCtx.lineTo(318, 108);
    shCtx.lineTo(342, 134);
    shCtx.lineTo(368, 186);
    shCtx.stroke();
  }

  const roughCanvas = makeCanvas((data) => {
    for (let y = 0; y < size; y++) {
      const row = y < size * 0.5 ? 0 : 1;
      const ly = (y % (size * 0.5)) / (size * 0.5);
      const isRowJoint = ly < 0.016 || ly > 0.984;
      for (let x = 0; x < size; x++) {
        const col = x < size * 0.5 ? 0 : 1;
        const lx = (x % (size * 0.5)) / (size * 0.5);
        const isColJoint = lx < 0.016 || lx > 0.984;
        const sIdx = row * 2 + col;
        const base = isRowJoint || isColJoint
          ? 244
          : 214 + slabRough[sIdx] + (rand() - 0.5) * 26;
        const byte = Math.max(178, Math.min(248, Math.round(base)));
        const idx = (y * size + x) * 4;
        data[idx] = byte;
        data[idx + 1] = byte;
        data[idx + 2] = byte;
        data[idx + 3] = 255;
      }
    }
  });

  const map = configureTexture(new THREE.CanvasTexture(albedoCanvas), true, true);
  map.repeat.set(0.25, 0.25);
  const normalMap = heightCanvasToNormalTexture(heightCanvas, 1.35);
  normalMap.repeat.set(0.25, 0.25);
  const roughnessMap = configureTexture(new THREE.CanvasTexture(roughCanvas), true, false);
  roughnessMap.repeat.set(0.25, 0.25);
  return { map, normalMap, roughnessMap };
}

/** Procedural NYC DOT dark-green street name blade + black-and-white ONE WAY arrow plaque (256x112). */
function createStreetSignTexture(label: string): THREE.Texture {
  if (typeof document === 'undefined') {
    return makeFallbackTexture(32, [15, 77, 46, 255], true, 'minor');
  }

  const w = 256;
  const h = 112;
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d');
  if (ctx) {
    // Upper 60%: authentic NYC DOT dark-green street blade (#0f4d2e)
    const bladeH = 66;
    ctx.fillStyle = '#0f4d2e';
    ctx.fillRect(0, 0, w, bladeH);

    ctx.strokeStyle = '#f1f5f9';
    ctx.lineWidth = 4;
    ctx.strokeRect(4, 4, w - 8, bladeH - 8);

    ctx.fillStyle = '#f8fafc';
    ctx.font = 'bold 34px "Arial Narrow", "Helvetica Neue", Arial, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(label, w / 2, bladeH / 2 + 2);

    // Lower 40%: crisp black-and-white ONE WAY arrow plaque
    const plaqueY = bladeH + 4;
    const plaqueH = h - plaqueY - 2;
    ctx.fillStyle = '#14171c';
    ctx.fillRect(14, plaqueY, w - 28, plaqueH);
    ctx.fillStyle = '#f4f6f8';
    ctx.beginPath();
    ctx.moveTo(22, plaqueY + 6);
    ctx.lineTo(w - 58, plaqueY + 6);
    ctx.lineTo(w - 58, plaqueY + 1);
    ctx.lineTo(w - 22, plaqueY + plaqueH / 2);
    ctx.lineTo(w - 58, plaqueY + plaqueH - 1);
    ctx.lineTo(w - 58, plaqueY + plaqueH - 6);
    ctx.lineTo(22, plaqueY + plaqueH - 6);
    ctx.closePath();
    ctx.fill();

    ctx.fillStyle = '#111418';
    ctx.font = 'bold 21px "Arial Narrow", "Helvetica Neue", Arial, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText('ONE WAY', w / 2 - 12, plaqueY + plaqueH / 2 + 1);
  }

  return configureTexture(new THREE.CanvasTexture(canvas), false, true, 'hero');
}

/** Procedural cast-iron tree-pit grate with dark mulch soil, granite curb rim, corner bolts, and concentric rings. */
function createTreeGrateTexture(): THREE.Texture {
  if (typeof document === 'undefined') {
    return makeFallbackTexture(32, [44, 36, 29, 255], true, 'minor');
  }

  const size = 256;
  const rand = createSeededRandom(913);
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');
  if (ctx) {
    // Rich dark organic mulch / soil base with subtle grit speckle
    ctx.fillStyle = '#291f17';
    ctx.fillRect(0, 0, size, size);
    for (let i = 0; i < 650; i++) {
      const gx = rand() * size;
      const gy = rand() * size;
      const shade = 26 + Math.floor(rand() * 34);
      ctx.fillStyle = `rgb(${shade + 14}, ${shade + 5}, ${shade - 4})`;
      ctx.fillRect(gx, gy, 2 + rand() * 3, 1.5 + rand() * 2.5);
    }

    // Outer granite curb frame border
    ctx.strokeStyle = '#686d73';
    ctx.lineWidth = 18;
    ctx.strokeRect(9, 9, size - 18, size - 18);

    // Dark cast-iron inner grate frame & cross seams
    ctx.strokeStyle = '#2b3036';
    ctx.lineWidth = 10;
    ctx.strokeRect(22, 22, size - 44, size - 44);
    ctx.lineWidth = 4;
    ctx.beginPath();
    ctx.moveTo(size / 2, 18);
    ctx.lineTo(size / 2, size - 18);
    ctx.moveTo(18, size / 2);
    ctx.lineTo(size - 18, size / 2);
    ctx.stroke();

    // Concentric radial cast-iron grate rings & spokes
    const c = size / 2;
    ctx.strokeStyle = '#383e45';
    ctx.lineWidth = 7;
    for (const r of [46, 70, 94]) {
      ctx.beginPath();
      ctx.arc(c, c, r, 0, Math.PI * 2);
      ctx.stroke();
    }
    ctx.lineWidth = 5;
    for (let i = 0; i < 12; i++) {
      const a = (i / 12) * Math.PI * 2;
      ctx.beginPath();
      ctx.moveTo(c + Math.cos(a) * 32, c + Math.sin(a) * 32);
      ctx.lineTo(c + Math.cos(a) * 112, c + Math.sin(a) * 112);
      ctx.stroke();
    }

    // Dark soil center collar around trunk root flare
    ctx.fillStyle = '#211811';
    ctx.beginPath();
    ctx.arc(c, c, 34, 0, Math.PI * 2);
    ctx.fill();

    // Corner iron anchor bolts
    ctx.fillStyle = '#4e555e';
    for (const [bx, by] of [
      [30, 30],
      [size - 30, 30],
      [30, size - 30],
      [size - 30, size - 30],
    ]) {
      ctx.beginPath();
      ctx.arc(bx, by, 4, 0, Math.PI * 2);
      ctx.fill();
    }
  }

  return configureTexture(new THREE.CanvasTexture(canvas), false, true, 'hero');
}

/**
 * Shared transparent CanvasTexture overlay for road markings on a single cell tile:
 * - Zebra crosswalks (0.5m wide x 3.0m long, 0.5m gap) & stop bars (0.6m wide, 1.5m before crosswalk)
 * - Double yellow centerlines (0.12m wide each) terminating STRICTLY at the stop bars
 * - Dashed white lane dividers (3.0m dash, 6.0m gap) terminating STRICTLY at the stop bars
 */
function createRoadMarkingsTexture(cellSize: number, sidewalkExtent: number): THREE.Texture {
  if (typeof document === 'undefined') {
    return makeFallbackTexture(32, [0, 0, 0, 0], true);
  }

  const size = 512;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    return makeFallbackTexture(32, [0, 0, 0, 0], true);
  }

  ctx.clearRect(0, 0, size, size);
  const px = (meters: number) => (meters / cellSize) * size;
  const roadHalf = (cellSize - sidewalkExtent) / 2;
  const halfCell = cellSize / 2;

  const yellow = '#b5902b';
  const white = '#b0ada5'; // weathered off-white NYC thermoplastic paint (<= #b8bec4)

  const crossBandLen = 3.0;
  const stripeW = 0.5;
  const stripeStep = 1.0;
  const cornerClear = sidewalkExtent / 2 - 0.2;
  // Exact inner edge of the stop bar so lane lines NEVER enter crosswalks or intersections.
  const stopLimit = cornerClear - crossBandLen - 1.5 - 0.3;

  // 1. Double yellow centerlines stopping cleanly at stop bars.
  ctx.fillStyle = yellow;
  const lineW = px(0.12);
  const gap = px(0.18);
  const lineEdge = halfCell;

  for (const sign of [-1, 1] as const) {
    // Horizontal streets (top & bottom edges)
    const cy = px(halfCell + sign * (lineEdge - 0.14));
    const x1 = px(halfCell - stopLimit);
    const x2 = px(halfCell + stopLimit);
    ctx.fillRect(x1, cy - gap / 2 - lineW / 2, x2 - x1, lineW);
    ctx.fillRect(x1, cy + gap / 2 - lineW / 2, x2 - x1, lineW);

    // Vertical streets (left & right edges)
    const cx = px(halfCell + sign * (lineEdge - 0.14));
    const y1 = px(halfCell - stopLimit);
    const y2 = px(halfCell + stopLimit);
    ctx.fillRect(cx - gap / 2 - lineW / 2, y1, lineW, y2 - y1);
    ctx.fillRect(cx + gap / 2 - lineW / 2, y1, lineW, y2 - y1);
  }

  // 2. Dashed white lane dividers stopping cleanly BEFORE the stop bar.
  ctx.fillStyle = white;
  const laneOffset = roadHalf * 0.52;
  for (const sign of [-1, 1] as const) {
    const start = -stopLimit + 0.6;
    const end = stopLimit - 0.6;
    for (let m = start; m < end; m += 9.0) {
      const dashLen = Math.min(3.0, end - m);
      if (dashLen <= 0.4) continue;
      ctx.fillRect(
        px(halfCell + m),
        px(halfCell + sign * (halfCell - laneOffset)),
        px(dashLen),
        px(0.11),
      );
      ctx.fillRect(
        px(halfCell + sign * (halfCell - laneOffset)),
        px(halfCell + m),
        px(0.11),
        px(dashLen),
      );
    }
  }

  // 3. Zebra crosswalks & white stop bars at every intersection approach.
  for (const side of [-1, 1] as const) {
    for (const end of [-1, 1] as const) {
      const crossX = halfCell + end * (cornerClear - crossBandLen / 2);
      const roadCenterY = halfCell + side * (halfCell - roadHalf / 2);
      for (let off = -roadHalf / 2 + 0.5; off < roadHalf / 2 - 0.3; off += stripeStep) {
        ctx.fillRect(px(crossX - crossBandLen / 2), px(roadCenterY + off), px(crossBandLen), px(stripeW));
      }
      const stopX = crossX - end * (crossBandLen / 2 + 1.5);
      ctx.fillRect(px(stopX - 0.3), px(roadCenterY - roadHalf / 2 + 0.25), px(0.6), px(roadHalf - 0.5));

      const crossY = halfCell + end * (cornerClear - crossBandLen / 2);
      const roadCenterX = halfCell + side * (halfCell - roadHalf / 2);
      for (let off = -roadHalf / 2 + 0.5; off < roadHalf / 2 - 0.3; off += stripeStep) {
        ctx.fillRect(px(roadCenterX + off), px(crossY - crossBandLen / 2), px(stripeW), px(crossBandLen));
      }
      const stopY = crossY - end * (crossBandLen / 2 + 1.5);
      ctx.fillRect(px(roadCenterX - roadHalf / 2 + 0.25), px(stopY - 0.3), px(roadHalf - 0.5), px(0.6));
    }
  }

  // Curb-gutter soot & AO strip (~0.45m wide) around the sidewalk perimeter to ground raised curbs.
  const swHalf = px(sidewalkExtent / 2);
  ctx.save();
  ctx.strokeStyle = 'rgba(18, 19, 22, 0.28)';
  ctx.lineWidth = px(0.95);
  ctx.strokeRect(px(halfCell) - swHalf - px(0.22), px(halfCell) - swHalf - px(0.22), swHalf * 2 + px(0.44), swHalf * 2 + px(0.44));
  ctx.strokeStyle = 'rgba(14, 15, 18, 0.24)';
  ctx.lineWidth = px(0.32);
  ctx.strokeRect(px(halfCell) - swHalf - px(0.08), px(halfCell) - swHalf - px(0.08), swHalf * 2 + px(0.16), swHalf * 2 + px(0.16));
  ctx.restore();

  // Tire-track erosion & asphalt grain speckles punched through painted markings for worn NYC realism.
  const wear = Math.max(0, Math.min(1, CITY_CONFIG.streetscape.markingWear));
  if (wear > 0.01) {
    const wearRand = createSeededRandom(799);
    const speckleCount = Math.round(wear * 2800);
    ctx.save();
    ctx.globalCompositeOperation = 'destination-out';
    ctx.fillStyle = `rgba(0, 0, 0, ${0.28 + wear * 0.36})`;
    for (let i = 0; i < speckleCount; i++) {
      ctx.fillRect(wearRand() * size, wearRand() * size, 1.0 + wearRand() * 2.5, 1.0 + wearRand() * 2.5);
    }
    ctx.restore();
  }

  return configureTexture(new THREE.CanvasTexture(canvas), false, true, 'hero');
}

/** Creates a chamfered square sidewalk slab centered at (0,0,0), extruded from y=0 to y=0.15m,
 *  with 8 raised safety-yellow tactile ADA curb-ramp bump pads merged at the crosswalk corners (0 extra draw calls). */
function createChamferedSidewalkGeometry(extent: number, height: number, chamfer: number): THREE.BufferGeometry {
  const half = extent / 2;
  const c = Math.min(chamfer, half * 0.25);

  const shape = new THREE.Shape();
  shape.moveTo(-half + c, -half);
  shape.lineTo(half - c, -half);
  shape.lineTo(half, -half + c);
  shape.lineTo(half, half - c);
  shape.lineTo(half - c, half);
  shape.lineTo(-half + c, half);
  shape.lineTo(-half, half - c);
  shape.lineTo(-half, -half + c);
  shape.closePath();

  const geom = new THREE.ExtrudeGeometry(shape, {
    depth: height - 0.02,
    bevelEnabled: true,
    bevelThickness: 0.02,
    bevelSize: 0.04,
    bevelSegments: 1,
  });
  geom.rotateX(-Math.PI / 2);

  // Darken vertical granite curb faces (#5a5e63) relative to weathered top (#7d8187).
  const pos = geom.getAttribute('position');
  const norm = geom.getAttribute('normal');
  if (pos && norm) {
    const colors = new Float32Array(pos.count * 3);
    for (let i = 0; i < pos.count; i++) {
      const isTop = norm.getY(i) > 0.5;
      const shade = isTop ? 1.0 : 0.72;
      const idx = i * 3;
      colors[idx] = shade;
      colors[idx + 1] = shade;
      colors[idx + 2] = shade;
    }
    geom.setAttribute('color', new THREE.BufferAttribute(colors, 3));
  }

  // Merge 8 raised safety-yellow tactile ADA curb-ramp pads at the crosswalk corners.
  const parts: THREE.BufferGeometry[] = [geom];
  const padColor = new THREE.Color(0xe6b41c);
  const paintPad = (g: THREE.BufferGeometry) => {
    const p = g.getAttribute('position');
    const cArr = new Float32Array(p.count * 3);
    for (let i = 0; i < p.count; i++) {
      cArr[i * 3] = padColor.r;
      cArr[i * 3 + 1] = padColor.g;
      cArr[i * 3 + 2] = padColor.b;
    }
    g.setAttribute('color', new THREE.BufferAttribute(cArr, 3));
    return g;
  };
  const padInset = half - TACTILE_PAD_LAYOUT.insetFromCurb;
  const padCross = half - TACTILE_PAD_LAYOUT.offsetAlongCurb;
  const padDepth = TACTILE_PAD_LAYOUT.depth;
  const padWidth = TACTILE_PAD_LAYOUT.width;
  for (const sx of [-1, 1] as const) {
    for (const sz of [-1, 1] as const) {
      parts.push(paintPad(createBoxPart(padDepth, 0.018, padWidth, sx * padInset, height + 0.008, sz * padCross)));
      parts.push(paintPad(createBoxPart(padWidth, 0.018, padDepth, sx * padCross, height + 0.008, sz * padInset)));
    }
  }
  const merged = mergeBufferGeometries(parts);
  merged.computeBoundingSphere();
  return merged;
}

export interface CellStreetPropPlacement {
  lamps: Array<{ x: number; z: number; rotY: number }>;
  signals: Array<{ x: number; z: number; rotY: number; isAve: boolean }>;
  hydrants: Array<{ x: number; z: number; rotY: number }>;
  trashBins: Array<{ x: number; z: number }>;
  trees: Array<{ x: number; z: number; rotY: number; scale: number }>;
  parkedCars: Array<{ x: number; z: number; rotY: number; colorHex: number }>;
}

export interface ParkFurnishingPlacement {
  benches: Array<{ x: number; y: number; z: number; rotY: number }>;
  lamps: Array<{ x: number; y: number; z: number }>;
  trashBins: Array<{ x: number; y: number; z: number }>;
}

export interface ParkBoxColliderDef {
  x: number;
  y: number;
  z: number;
  hx: number;
  hy: number;
  hz: number;
}

export interface ParkTreePlacement {
  x: number;
  y: number;
  z: number;
  rotY: number;
  scale: number;
  widthScale: number;
  heightScale: number;
}

export interface ParkLayout {
  pad: number;
  half: number;
  wallLen: number;
  wallOffset: number;
  wallCenterDist: number;
  pierOffset: number;
  pierCenterDist: number;
  walls: ParkBoxColliderDef[];
  piers: ParkBoxColliderDef[];
  fountain: {
    baseRadius: number;
    baseHalfH: number;
    baseCenterY: number;
    basinRadius: number;
    basinHalfH: number;
    basinCenterY: number;
  };
  trees: ParkTreePlacement[];
  furnishings: ParkFurnishingPlacement;
}

/**
 * Single deterministic source of truth for breakable park furnishings (benches,
 * globe lamps, trash receptacles). Shared by both CityCellBuilder visual meshes
 * and JoltPhysicsWorld colliders so physics never drifts from rendering.
 * Park trees remain separate and unbreakable.
 */
export function computeParkFurnishings(buildingSize: number): ParkFurnishingPlacement {
  const pad = Math.max(12, buildingSize - 1.2);
  const half = pad * 0.5;
  const benches: ParkFurnishingPlacement['benches'] = [];
  const benchAngles = [Math.PI * 0.25, Math.PI * 0.75, -Math.PI * 0.75, -Math.PI * 0.25];
  const r = 3.55;
  for (const a of benchAngles) {
    benches.push({
      x: Math.sin(a) * r,
      y: 0.142,
      z: Math.cos(a) * r,
      rotY: a + Math.PI,
    });
  }
  const lamps: ParkFurnishingPlacement['lamps'] = [
    { x: 2.15, y: 0.14, z: 5.2 },
    { x: -2.15, y: 0.14, z: -5.2 },
    { x: 5.2, y: 0.14, z: -2.15 },
    { x: -5.2, y: 0.14, z: 2.15 },
  ];
  const trashBins: ParkFurnishingPlacement['trashBins'] = [
    { x: 2.15, y: 0.14, z: half - 1.2 },
    { x: -2.15, y: 0.14, z: -half + 1.2 },
  ];
  return { benches, lamps, trashBins };
}

/**
 * Full deterministic park layout (perimeter walls w/ open axial walkways,
 * entrance piers, central fountain, unbreakable trees, and breakable furnishings)
 * shared 1:1 between CityCellBuilder and JoltPhysicsWorld so collisions match visuals.
 */
export function computeParkLayout(buildingSize: number, seed: number): ParkLayout {
  const pad = Math.max(12, buildingSize - 1.2);
  const half = pad * 0.5;
  const pathHalfW = 1.5;
  const wallLen = pad * 0.36;
  const wallOffset = half - wallLen * 0.5 - 0.2;
  const wallCenterDist = half - 0.24;
  const pierOffset = pathHalfW + 0.42;
  const pierCenterDist = half - 0.28;

  const walls: ParkBoxColliderDef[] = [];
  const piers: ParkBoxColliderDef[] = [];
  for (const side of [-1, 1] as const) {
    for (const s of [-1, 1] as const) {
      // N/S perimeter seat-walls + coping + wrought-iron rail (leave axial walkway open!)
      walls.push({
        x: s * wallOffset,
        y: 0.46,
        z: side * wallCenterDist,
        hx: wallLen * 0.5,
        hy: 0.46,
        hz: 0.26,
      });
      // E/W perimeter seat-walls + coping + wrought-iron rail
      walls.push({
        x: side * wallCenterDist,
        y: 0.46,
        z: s * wallOffset,
        hx: 0.26,
        hy: 0.46,
        hz: wallLen * 0.5,
      });
      // Entrance piers flanking walkways
      piers.push({
        x: s * pierOffset,
        y: 0.555,
        z: side * pierCenterDist,
        hx: 0.36,
        hy: 0.555,
        hz: 0.36,
      });
      piers.push({
        x: side * pierCenterDist,
        y: 0.555,
        z: s * pierOffset,
        hx: 0.36,
        hy: 0.555,
        hz: 0.36,
      });
    }
  }

  const rng = createSeededRandom(seed ^ 0x4f1bbcdc);
  const canopyScale = Math.max(0.6, Math.min(1.6, CITY_CONFIG.trees.canopyScale));
  const q = half * 0.56;
  const spots: Array<[number, number]> = [[-q, -q], [q, -q], [-q, q], [q, q]];
  const trees: ParkTreePlacement[] = spots.map(([sx, sz]) => {
    const tx = sx + (rng() - 0.5) * 1.1 + Math.sign(sx) * 0.5;
    const tz = sz + (rng() - 0.5) * 1.1 + Math.sign(sz) * 0.5;
    const s = (1.0 + rng() * 0.32) * canopyScale;
    const rotY = rng() * Math.PI * 2;
    const widthScale = s * (0.94 + rng() * 0.14);
    const heightScale = s * (0.94 + rng() * 0.14);
    return { x: tx, y: 0.11, z: tz, rotY, scale: s, widthScale, heightScale };
  });

  return {
    pad,
    half,
    wallLen,
    wallOffset,
    wallCenterDist,
    pierOffset,
    pierCenterDist,
    walls,
    piers,
    fountain: {
      baseRadius: 2.38,
      baseHalfH: 0.11,
      baseCenterY: 0.11,
      basinRadius: 2.04,
      basinHalfH: 0.22,
      basinCenterY: 0.34,
    },
    trees,
    furnishings: computeParkFurnishings(buildingSize),
  };
}

/**
 * Single deterministic source of truth for street-level props & parked BMW placement.
 * Shared by both visual InstancedMesh rendering and JoltPhysics.js 3×3 static colliders
 * so physics never drifts from what is rendered.
 */
export function computeCellStreetProps(
  seed: number,
  sidewalkExtent: number,
): CellStreetPropPlacement {
  const rand = createSeededRandom(seed ^ 0x41c64e6d);
  const curb = sidewalkExtent / 2;
  const lampEdge = curb - STREET_ELEVATION.lampCurbInset;

  const spacing = Math.max(10, CITY_CONFIG.streetscape.streetlampSpacing);
  const usableSpan = Math.max(4, sidewalkExtent - 11.0);
  const lampsPerSide = Math.max(1, Math.min(4, Math.floor(usableSpan / spacing) + 1));

  const lamps: CellStreetPropPlacement['lamps'] = [];
  if (CITY_CONFIG.streetscape.enabled) {
    for (let i = 0; i < lampsPerSide; i++) {
      const t = lampsPerSide === 1 ? 0 : (i / (lampsPerSide - 1)) * 2 - 1;
      const offset = t * (usableSpan * 0.48);
      lamps.push({ x: offset, z: lampEdge, rotY: 0 });
      lamps.push({ x: offset, z: -lampEdge, rotY: Math.PI });
      lamps.push({ x: lampEdge, z: offset, rotY: Math.PI / 2 });
      lamps.push({ x: -lampEdge, z: offset, rotY: -Math.PI / 2 });
    }
  }

  const signals: CellStreetPropPlacement['signals'] = [];
  const hydrants: CellStreetPropPlacement['hydrants'] = [];
  const trashBins: CellStreetPropPlacement['trashBins'] = [];
  const trees: CellStreetPropPlacement['trees'] = [];
  const parkedCars: CellStreetPropPlacement['parkedCars'] = [];

  if (!CITY_CONFIG.streetscape.enabled) {
    return { lamps, signals, hydrants, trashBins, trees, parkedCars };
  }

  signals.push({ x: lampEdge - 0.8, z: lampEdge - 0.8, rotY: 0, isAve: true });
  signals.push({ x: -lampEdge + 0.8, z: -lampEdge + 0.8, rotY: -Math.PI / 2, isAve: false });

  // Place hydrants and trash bins well clear of crosswalks, yellow tactile ADA pads, and tree pits.
  const padInnerDist = curb - (TACTILE_PAD_LAYOUT.offsetAlongCurb + TACTILE_PAD_LAYOUT.width * 0.5);
  const hydrantOffset = Math.max(2.0, padInnerDist - 1.675);
  const trashOffset = Math.max(2.0, padInnerDist - 1.275);
  hydrants.push({ x: -hydrantOffset, z: lampEdge, rotY: 0 });
  trashBins.push({ x: trashOffset, z: lampEdge - 0.15 });
  if (rand() < 0.7) {
    hydrants.push({ x: hydrantOffset, z: -lampEdge, rotY: Math.PI });
  }
  if (rand() < 0.65) {
    trashBins.push({ x: -trashOffset, z: -lampEdge + 0.15 });
  }

  const treeCandidates: Array<[number, number]> = [
    [8.2, curb - 1.05],
    [-8.2, -curb + 1.05],
    [curb - 1.05, 6.8],
    [-curb + 1.05, -6.8],
  ];
  if (CITY_CONFIG.streetscape.treesEnabled) {
    const canopyScale = Math.max(0.6, Math.min(1.6, CITY_CONFIG.trees.canopyScale));
    for (const [tx, tz] of treeCandidates) {
      if (rand() < 0.65) {
        const scale = (0.85 + rand() * 0.32) * canopyScale;
        const rotY = rand() * Math.PI * 2;
        trees.push({ x: tx, z: tz, rotY, scale });
      }
    }
  }

  const carHalfW = 1.85 / 2;
  const carLaneOffset = curb + 0.35 + carHalfW;
  const carCandidates: Array<[number, number, number]> = [
    [3.5, carLaneOffset, Math.PI / 2],
    [-3.5, carLaneOffset, Math.PI / 2],
    [3.5, -carLaneOffset, -Math.PI / 2],
    [-3.5, -carLaneOffset, -Math.PI / 2],
    [carLaneOffset, -3.2, Math.PI],
    [-carLaneOffset, 3.2, 0],
  ];
  if (
    CITY_CONFIG.streetscape.parkedCarsEnabled &&
    CITY_CONFIG.streetscape.carSpawnChance > 0 &&
    rand() < CITY_CONFIG.streetscape.carSpawnChance
  ) {
    const slot = Math.floor(rand() * carCandidates.length);
    const [cx, cz, rotY] = carCandidates[slot];
    // ~24% of parked NYC vehicles are iconic yellow cabs (#F7B731).
    const isTaxi = rand() < 0.24;
    const colorHex = isTaxi
      ? NYC_TAXI_YELLOW
      : SPORT_COUPE_PALETTE[Math.floor(rand() * SPORT_COUPE_PALETTE.length)];
    parkedCars.push({ x: cx, z: cz, rotY, colorHex });
  }

  return { lamps, signals, hydrants, trashBins, trees, parkedCars };
}

/**
 * Shared streetscape geometry & material library reused across all streamed city cells.
 * All street furniture, light pools, clutter, and parked cars use InstancedMesh with
 * castShadow = false and ZERO runtime PointLights.
 */
export class StreetscapeLibrary {
  readonly sidewalkExtent: number;
  private roadGeometry: THREE.PlaneGeometry;
  private markingsGeometry: THREE.PlaneGeometry;
  private sidewalkGeometry: THREE.BufferGeometry;

  private readonly roadMaterial: THREE.MeshStandardMaterial;
  private readonly markingsMaterial: THREE.MeshStandardMaterial;
  private readonly sidewalkMaterial: THREE.MeshStandardMaterial;

  // Streetlamp + distance-gated distant ground light pool + volumetric cone
  private readonly lampPostGeometry: THREE.BufferGeometry;
  private readonly lampLensGeometry: THREE.BufferGeometry;
  private readonly lightPoolGeometry: THREE.PlaneGeometry;
  private readonly lightPoolMaterial: THREE.ShaderMaterial;
  private readonly parkLampPoolMaterial: THREE.ShaderMaterial;
  private readonly lampConeGeometry: THREE.CylinderGeometry;
  private readonly lampConeMaterial: THREE.ShaderMaterial;
  private readonly signalSpillGeometry: THREE.PlaneGeometry;
  private readonly signalGreenSpillMat: THREE.MeshBasicMaterial;

  // Hydrants, traffic signals (exclusive lit state), street signs
  private readonly hydrantRedGeometry: THREE.BufferGeometry;
  private readonly hydrantCapGeometry: THREE.BufferGeometry;
  private readonly signalPoleGeometry: THREE.BufferGeometry;
  private readonly signalRedGeom: THREE.SphereGeometry;
  private readonly signalAmberGeom: THREE.SphereGeometry;
  private readonly signalGreenGeom: THREE.SphereGeometry;
  private readonly streetSignAveGeom: THREE.BufferGeometry;
  private readonly streetSignCrossGeom: THREE.BufferGeometry;
  private readonly streetSignAveMaterial: THREE.MeshStandardMaterial;
  private readonly streetSignCrossMaterial: THREE.MeshStandardMaterial;

  // Alpha-card street trees + baked distant impostors (both in one instanced geometry/batch)
  private readonly treePitGeometry: THREE.BoxGeometry;
  private treeCanopyGeometry: THREE.BufferGeometry;

  // Curb clutter & parked vehicles
  private readonly manholeGeometry: THREE.CylinderGeometry;
  private readonly stormGrateGeometry: THREE.BoxGeometry;
  private readonly trashBinGeometry: THREE.CylinderGeometry;
  private readonly carCoupeGeometry: THREE.BufferGeometry;
  private readonly carShadowGeometry: THREE.PlaneGeometry;
  private readonly carShadowMaterial: THREE.MeshStandardMaterial;

  // Shared prop materials
  private readonly ironMaterial: THREE.MeshStandardMaterial;
  private readonly signalPoleMaterial: THREE.MeshStandardMaterial;
  private readonly lampLensMaterial: THREE.MeshStandardMaterial;
  private readonly hydrantRedMaterial: THREE.MeshStandardMaterial;
  private readonly silverMaterial: THREE.MeshStandardMaterial;
  private readonly signalRedLitMat: THREE.MeshStandardMaterial;
  private readonly signalRedDimMat: THREE.MeshStandardMaterial;
  private readonly signalAmberDimMat: THREE.MeshStandardMaterial;
  private readonly signalGreenLitMat: THREE.MeshStandardMaterial;
  private readonly signalGreenDimMat: THREE.MeshStandardMaterial;
  private readonly treePitMaterial: THREE.MeshStandardMaterial;
  private readonly trunkMaterial: THREE.MeshStandardMaterial;
  private readonly foliageMaterial: THREE.MeshStandardMaterial;
  private readonly carCoupeMaterial: THREE.MeshStandardMaterial;

  private readonly textures: THREE.Texture[] = [];
  private readonly dummy = new THREE.Object3D();

  constructor(config: CityConfig) {
    const cellSize = getCellSize(config);
    this.sidewalkExtent = config.buildingSize + STREET_ELEVATION.sidewalkWidth * 2;

    const asphalt = createAsphaltMaps();
    const sidewalk = createSidewalkMaps();
    const markingsTex = createRoadMarkingsTexture(cellSize, this.sidewalkExtent);
    const lightPoolTex = createLightPoolTexture();
    const contactShadowTex = createContactShadowTexture();
    const aveSignTex = createStreetSignTexture('5TH AVE');
    const crossSignTex = createStreetSignTexture('W 42 ST');
    const treeGrateTex = createTreeGrateTexture();
    const treeAtlasTex = createTreeAtlasTexture();
    this.textures.push(
      asphalt.map,
      asphalt.normalMap,
      asphalt.roughnessMap,
      sidewalk.map,
      sidewalk.normalMap,
      sidewalk.roughnessMap,
      markingsTex,
      lightPoolTex,
      contactShadowTex,
      aveSignTex,
      crossSignTex,
      treeGrateTex,
      treeAtlasTex,
    );

    this.roadGeometry = new THREE.PlaneGeometry(cellSize, cellSize);
    this.roadGeometry.rotateX(-Math.PI / 2);

    this.markingsGeometry = new THREE.PlaneGeometry(cellSize, cellSize);
    this.markingsGeometry.rotateX(-Math.PI / 2);

    this.sidewalkGeometry = ensureSequentialIndex(
      createChamferedSidewalkGeometry(
        this.sidewalkExtent,
        CITY_CONFIG.streetscape.sidewalkHeight,
        STREET_ELEVATION.cornerChamfer,
      ),
    );

    this.roadMaterial = injectAnalyticNightLighting(
      new THREE.MeshStandardMaterial({
        map: asphalt.map,
        normalMap: asphalt.normalMap,
        normalScale: new THREE.Vector2(0.62, 0.62),
        roughnessMap: asphalt.roughnessMap,
        roughness: 1.0 - CITY_CONFIG.ultraRealism.asphaltWetness * 0.08,
        metalness: 0.03,
        envMapIntensity: 0.38,
      }),
      { streetScale: 0.92, storefrontScale: 0.78 },
    );

    // Non-emissive lit road paint so markings darken naturally at night and brighten under analytic streetlights.
    this.markingsMaterial = injectAnalyticNightLighting(
      new THREE.MeshStandardMaterial({
        map: markingsTex,
        transparent: true,
        depthWrite: false,
        roughness: 0.88,
        metalness: 0.0,
        emissive: 0x000000,
        polygonOffset: true,
        polygonOffsetFactor: -1,
        polygonOffsetUnits: -1,
      }),
      { streetScale: 1.2, storefrontScale: 0.7 },
    );

    this.sidewalkMaterial = injectAnalyticNightLighting(
      new THREE.MeshStandardMaterial({
        color: 0xffffff,
        map: sidewalk.map,
        normalMap: sidewalk.normalMap,
        normalScale: new THREE.Vector2(0.65, 0.65),
        roughnessMap: sidewalk.roughnessMap,
        vertexColors: true,
        roughness: 1.0,
        metalness: 0.03,
      }),
      { streetScale: 1.0, storefrontScale: 1.25 },
    );

    // Classic NYC cobra-head streetlamp (arm projects strictly along +Z over the roadway).
    this.lampPostGeometry = mergeBufferGeometries([
      createCylinderPart(0.13, 0.19, 0.65, 8, 0, 0.325, 0),
      createCylinderPart(0.055, 0.085, 4.95, 8, 0, 3.075, 0),
      createBoxPart(0.075, 0.075, 1.05, 0, 5.48, 0.5),
      // Sleek cast-aluminum cobra-head hood (0.25m wide x 0.14m high x 0.55m long)
      createBoxPart(0.25, 0.14, 0.55, 0, 5.46, 1.08),
    ]);
    // Smaller recessed warm-emissive diffuser lens on the underside of the cobra-head hood
    this.lampLensGeometry = createBoxPart(0.18, 0.03, 0.36, 0, 5.38, 1.12);

    // 10.0m x 10.0m distance-gated additive ground glow decal for distant avenues (>55m)
    // fading smoothly from 45m to 65m so near-camera 3D SpotLights blend seamlessly into distant streets.
    this.lightPoolGeometry = new THREE.PlaneGeometry(10.0, 10.0);
    this.lightPoolGeometry.rotateX(-Math.PI / 2);
    const poolUniforms = THREE.UniformsUtils.merge([
      THREE.UniformsLib.fog,
      {
        uMap: { value: lightPoolTex },
        uOpacity: { value: CITY_CONFIG.streetscape.lightPoolIntensity },
        uNightFactor: { value: 0.0 },
        uFadeStart: { value: 45.0 },
        uFadeEnd: { value: 65.0 },
        uDistantOnly: { value: CITY_CONFIG.streetscape.analyticNightLighting ? 1.0 : 0.0 },
      },
    ]);
    poolUniforms.uMap.value = lightPoolTex;
    poolUniforms.uGameplayCameraPos = GAMEPLAY_CAMERA_UNIFORMS.uGameplayCameraPos;
    const poolVertexShader = /* glsl */ `
        uniform vec3 uGameplayCameraPos;
        varying vec2 vUv;
        varying float vCamDist;
        varying float vFogDepth;
        void main() {
          vUv = uv;
          vec4 worldPos = modelMatrix * instanceMatrix * vec4(position, 1.0);
          vCamDist = length(worldPos.xyz - uGameplayCameraPos);
          vec4 mvPosition = viewMatrix * worldPos;
          vFogDepth = -mvPosition.z;
          gl_Position = projectionMatrix * mvPosition;
        }
      `;
    const poolFragmentShader = /* glsl */ `
        uniform sampler2D uMap;
        uniform float uOpacity;
        uniform float uNightFactor;
        uniform float uFadeStart;
        uniform float uFadeEnd;
        uniform float uDistantOnly;
        uniform float fogNear;
        uniform float fogFar;
        varying vec2 vUv;
        varying float vCamDist;
        varying float vFogDepth;
        void main() {
          float distFade = mix(1.0, smoothstep(uFadeStart, uFadeEnd, vCamDist), uDistantOnly);
          if (distFade <= 0.002 || uNightFactor <= 0.01) discard;
          vec4 tex = texture2D(uMap, vUv);
          float fogFactor = smoothstep(fogNear, fogFar, vFogDepth);
          float alpha = tex.a * uOpacity * uNightFactor * distFade * (1.0 - fogFactor);
          if (alpha <= 0.002) discard;
          gl_FragColor = vec4(tex.rgb * alpha, alpha);
        }
      `;
    this.lightPoolMaterial = new THREE.ShaderMaterial({
      fog: true,
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      polygonOffset: true,
      polygonOffsetFactor: -2,
      polygonOffsetUnits: -2,
      uniforms: poolUniforms,
      vertexShader: poolVertexShader,
      fragmentShader: poolFragmentShader,
    });
    // Park globe lamps share the exact same ShaderMaterial GLSL program (0 extra programs)
    // with uDistantOnly = 0.0 so ground pools read cleanly close-up when legacy street decals are off.
    const parkPoolUniforms = THREE.UniformsUtils.merge([
      THREE.UniformsLib.fog,
      {
        uMap: { value: lightPoolTex },
        uOpacity: { value: CITY_CONFIG.streetscape.lightPoolIntensity },
        uNightFactor: { value: 0.0 },
        uFadeStart: { value: 45.0 },
        uFadeEnd: { value: 65.0 },
        uDistantOnly: { value: 0.0 },
      },
    ]);
    parkPoolUniforms.uMap.value = lightPoolTex;
    parkPoolUniforms.uGameplayCameraPos = GAMEPLAY_CAMERA_UNIFORMS.uGameplayCameraPos;
    this.parkLampPoolMaterial = new THREE.ShaderMaterial({
      fog: true,
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      polygonOffset: true,
      polygonOffsetFactor: -2,
      polygonOffsetUnits: -2,
      uniforms: parkPoolUniforms,
      vertexShader: poolVertexShader,
      fragmentShader: poolFragmentShader,
    });
    // Low-poly open-ended volumetric light cone (20 tris, Fresnel-faded additive ShaderMaterial).
    this.lampConeGeometry = new THREE.CylinderGeometry(0.15, 2.6, 5.5, 10, 1, true);
    this.lampConeMaterial = new THREE.ShaderMaterial({
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      side: THREE.DoubleSide,
      uniforms: {
        uColor: { value: new THREE.Color(0xffbe66) },
        uOpacity: { value: CITY_CONFIG.streetscape.volumetricConeOpacity },
      },
      vertexShader: /* glsl */ `
        varying vec2 vUv;
        varying vec3 vNormalView;
        varying vec3 vViewDir;
        void main() {
          vUv = uv;
          vec4 mvPos = modelViewMatrix * instanceMatrix * vec4(position, 1.0);
          vNormalView = normalize(normalMatrix * mat3(instanceMatrix) * normal);
          vViewDir = normalize(-mvPos.xyz);
          gl_Position = projectionMatrix * mvPos;
        }
      `,
      fragmentShader: /* glsl */ `
        uniform vec3 uColor;
        uniform float uOpacity;
        varying vec2 vUv;
        varying vec3 vNormalView;
        varying vec3 vViewDir;
        void main() {
          float edgeFade = pow(abs(dot(normalize(vNormalView), normalize(vViewDir))), 2.0);
          float vertFade = pow(clamp(vUv.y, 0.0, 1.0), 1.4);
          float alpha = edgeFade * vertFade * uOpacity;
          gl_FragColor = vec4(uColor * alpha, alpha);
        }
      `,
    });
    this.signalSpillGeometry = new THREE.PlaneGeometry(3.5, 3.5);
    this.signalSpillGeometry.rotateX(-Math.PI / 2);
    this.signalGreenSpillMat = new THREE.MeshBasicMaterial({
      map: lightPoolTex,
      color: 0xffffff,
      transparent: true,
      opacity: 0.22,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
    });

    // Merge hydrant cap (silver vertex colors) into red body to save 1 global draw call.
    const paintColor = (g: THREE.BufferGeometry, hex: number) => {
      const p = g.getAttribute('position');
      const arr = new Float32Array(p.count * 3);
      const col = new THREE.Color(hex);
      for (let i = 0; i < p.count; i++) {
        arr[i * 3] = col.r;
        arr[i * 3 + 1] = col.g;
        arr[i * 3 + 2] = col.b;
      }
      g.setAttribute('color', new THREE.BufferAttribute(arr, 3));
      return g;
    };
    this.hydrantRedGeometry = mergeBufferGeometries([
      paintColor(createCylinderPart(0.15, 0.17, 0.72, 8, 0, 0.36, 0), 0xb82924),
      paintColor(createCylinderPart(0.18, 0.18, 0.12, 8, 0, 0.68, 0), 0xb82924),
      paintColor(createCylinderPart(0.12, 0.15, 0.12, 8, 0, 0.8, 0), 0xc2c8cf),
      paintColor(createBoxPart(0.42, 0.1, 0.1, 0, 0.5, 0), 0xc2c8cf),
    ]);
    this.hydrantCapGeometry = createBoxPart(0.01, 0.01, 0.01, 0, 0, 0);

    // NYC Traffic signal pole (dark iron with flanged base, gusset brace, mounting collars,
    // louvered black backplate, compact yellow housing, recessed bezels, and deep U-shaped tunnel visors).
    const poleIron = 0x23282e;
    const visorDark = 0x15181d;
    const housingYellow = 0xdca118;
    const lensRedY = 5.05;
    const lensAmberY = 4.78;
    const lensGreenY = 4.51;
    const makeBrace = () => {
      const g = new THREE.BoxGeometry(0.055, 0.055, 0.62);
      g.rotateX(-0.62);
      g.translate(0, 5.14, 0.30);
      return paintColor(g, poleIron);
    };
    const makeVisor = (ly: number, dimHex: number) => {
      const bezel = new THREE.PlaneGeometry(0.22, 0.21);
      bezel.translate(0, ly, 2.280);
      const dimLens = new THREE.CircleGeometry(0.078, 6);
      dimLens.translate(0, ly, 2.288);
      return [
        // Recessed dark bezel pocket (front-facing quad: 2 tris vs 12)
        paintColor(bezel, 0x101317),
        // Subtle unlit tinted glass lens disc (6 tris vs 24)
        paintColor(dimLens, dimHex),
        // Top tunnel visor hood
        paintColor(createBoxPart(0.22, 0.028, 0.19, 0, ly + 0.095, 2.365), visorDark),
        // Left & right tunnel visor cheek shields
        paintColor(createBoxPart(0.024, 0.16, 0.14, -0.10, ly + 0.02, 2.34), visorDark),
        paintColor(createBoxPart(0.024, 0.16, 0.14, 0.10, ly + 0.02, 2.34), visorDark),
      ];
    };
    const makeFrontPlate = (w: number, h: number, tx: number, ty: number, tz: number, hex: number) => {
      const g = new THREE.PlaneGeometry(w, h);
      g.translate(tx, ty, tz);
      return paintColor(g, hex);
    };
    this.signalPoleGeometry = mergeBufferGeometries([
      // Flanged pedestal base collar & decorative ring
      paintColor(createCylinderPart(0.16, 0.18, 0.12, 6, 0, 0.06, 0), poleIron),
      paintColor(createCylinderPart(0.115, 0.15, 0.34, 6, 0, 0.29, 0), poleIron),
      paintColor(createBoxPart(0.23, 0.04, 0.23, 0, 0.46, 0), 0x2e343b),
      // Main vertical pole shaft + finial cap
      paintColor(createCylinderPart(0.075, 0.105, 5.55, 6, 0, 2.775, 0), poleIron),
      paintColor(createCylinderPart(0.04, 0.09, 0.09, 5, 0, 5.59, 0), poleIron),
      // Mast-arm pole clamp collar + horizontal arm + diagonal gusset brace
      paintColor(createBoxPart(0.19, 0.18, 0.19, 0, 5.36, 0), 0x2d333a),
      paintColor(createBoxPart(0.08, 0.08, 2.38, 0, 5.36, 1.18), poleIron),
      makeBrace(),
      // Mast-arm hanger clamp & drop bracket supporting the signal head cleanly
      paintColor(createBoxPart(0.11, 0.11, 0.12, 0, 5.36, 2.15), 0x2d333a),
      paintColor(createBoxPart(0.055, 0.24, 0.07, 0, 5.26, 2.15), poleIron),
      paintColor(createBoxPart(0.14, 0.06, 0.16, 0, 5.23, 2.15), poleIron),
      // Dark matte-black louvered backplate for sharp sky/facade silhouette readability
      paintColor(createBoxPart(0.44, 1.06, 0.036, 0, 4.78, 2.04), visorDark),
      // Compact NYC school-bus yellow 3-lens die-cast housing
      paintColor(createBoxPart(0.30, 0.90, 0.22, 0, 4.78, 2.16), housingYellow),
      // Dark recessed front face plate (front-facing quad: 2 tris vs 12)
      makeFrontPlate(0.26, 0.84, 0, 4.78, 2.273, 0x171b21),
      ...makeVisor(lensRedY, 0x3b1514),
      ...makeVisor(lensAmberY, 0x3a2b0d),
      ...makeVisor(lensGreenY, 0x12321b),
      // Street-sign mounting clamp collars on the pole (blades clear the pole shaft!)
      paintColor(createBoxPart(0.19, 0.11, 0.19, 0, 4.08, 0), 0x333940),
      paintColor(createBoxPart(0.18, 0.07, 0.07, 0.11, 4.08, 0), 0x333940),
      paintColor(createBoxPart(0.19, 0.11, 0.19, 0, 4.54, 0), 0x333940),
      paintColor(createBoxPart(0.07, 0.07, 0.18, 0, 4.54, 0.11), 0x333940),
      // Pedestrian countdown signal box with pole clamp, rear mounting arm, and top hood visor
      paintColor(createBoxPart(0.21, 0.14, 0.21, 0, 2.72, 0), 0x2d333a),
      paintColor(createBoxPart(0.06, 0.08, 0.16, 0, 2.72, 0.10), poleIron),
      paintColor(createBoxPart(0.28, 0.34, 0.18, 0, 2.72, 0.20), 0x1e2228),
      paintColor(createBoxPart(0.26, 0.03, 0.10, 0, 2.885, 0.30), visorDark),
      makeFrontPlate(0.24, 0.28, 0, 2.72, 0.292, 0x0f1216),
    ]);
    // Readable NYC DOT dark-green street name blades + ONE WAY plaques offset CLEAR of the pole shaft.
    // Split each sign box into vertical textured sign faces (no UV bleed on top/bottom/end edges)
    // and solid vertex-colored perimeter edge caps merged into signalPoleGeometry (0 extra draw calls).
    const splitSignBlade = (
      w: number,
      h: number,
      d: number,
      tx: number,
      ty: number,
      tz: number,
      faceAxis: 'z' | 'x',
      edgeHex: number,
    ) => {
      const box = new THREE.BoxGeometry(w, h, d).toNonIndexed();
      box.translate(tx, ty, tz);
      const posAttr = box.getAttribute('position');
      const normAttr = box.getAttribute('normal');
      const uvAttr = box.getAttribute('uv');
      const facePos: number[] = [];
      const faceNorm: number[] = [];
      const faceUv: number[] = [];
      const edgePos: number[] = [];
      const edgeNorm: number[] = [];
      const edgeUv: number[] = [];
      const edgeCol = new THREE.Color(edgeHex);
      const edgeColorArr: number[] = [];
      // BoxGeometry non-indexed face order: 0=+X, 1=-X, 2=+Y, 3=-Y, 4=+Z, 5=-Z (6 verts per face).
      for (let f = 0; f < 6; f++) {
        const isFace = faceAxis === 'z' ? (f === 4 || f === 5) : (f === 0 || f === 1);
        for (let k = 0; k < 6; k++) {
          const i = f * 6 + k;
          if (isFace) {
            facePos.push(posAttr.getX(i), posAttr.getY(i), posAttr.getZ(i));
            faceNorm.push(normAttr.getX(i), normAttr.getY(i), normAttr.getZ(i));
            faceUv.push(uvAttr.getX(i), uvAttr.getY(i));
          } else {
            edgePos.push(posAttr.getX(i), posAttr.getY(i), posAttr.getZ(i));
            edgeNorm.push(normAttr.getX(i), normAttr.getY(i), normAttr.getZ(i));
            edgeUv.push(uvAttr.getX(i), uvAttr.getY(i));
            edgeColorArr.push(edgeCol.r, edgeCol.g, edgeCol.b);
          }
        }
      }
      box.dispose();
      const facesGeom = new THREE.BufferGeometry();
      facesGeom.setAttribute('position', new THREE.Float32BufferAttribute(facePos, 3));
      facesGeom.setAttribute('normal', new THREE.Float32BufferAttribute(faceNorm, 3));
      facesGeom.setAttribute('uv', new THREE.Float32BufferAttribute(faceUv, 2));
      const edgesGeom = new THREE.BufferGeometry();
      edgesGeom.setAttribute('position', new THREE.Float32BufferAttribute(edgePos, 3));
      edgesGeom.setAttribute('normal', new THREE.Float32BufferAttribute(edgeNorm, 3));
      edgesGeom.setAttribute('uv', new THREE.Float32BufferAttribute(edgeUv, 2));
      edgesGeom.setAttribute('color', new THREE.Float32BufferAttribute(edgeColorArr, 3));
      return { facesGeom, edgesGeom };
    };
    const aveSign = splitSignBlade(1.12, 0.44, 0.045, 0.72, 4.08, 0.0, 'z', 0x0f4d2e);
    const crossSign = splitSignBlade(0.045, 0.44, 1.12, 0.0, 4.54, 0.72, 'x', 0x0f4d2e);
    const prevSignalPoleGeom = this.signalPoleGeometry;
    this.signalPoleGeometry = mergeBufferGeometries([
      prevSignalPoleGeom,
      aveSign.edgesGeom,
      crossSign.edgesGeom,
    ]);
    prevSignalPoleGeom.dispose();
    aveSign.edgesGeom.dispose();
    crossSign.edgesGeom.dispose();
    this.streetSignAveGeom = ensureSequentialIndex(aveSign.facesGeom);
    this.streetSignCrossGeom = ensureSequentialIndex(crossSign.facesGeom);

    // Flattened convex traffic lenses recessed inside the dark bezels + crisp 3D pedestrian icons.
    const redLens = new THREE.SphereGeometry(0.084, 8, 4);
    redLens.scale(1, 1, 0.52);
    redLens.translate(0, lensRedY, 2.292);
    const handPalm = createBoxPart(0.095, 0.085, 0.022, 0, 2.69, 0.296);
    const handFingers = createBoxPart(0.095, 0.055, 0.022, 0, 2.755, 0.296);
    const handThumb = new THREE.BoxGeometry(0.026, 0.05, 0.022);
    handThumb.rotateZ(0.45);
    handThumb.translate(-0.058, 2.705, 0.296);
    this.signalRedGeom = mergeBufferGeometries([redLens, handPalm, handFingers, handThumb]) as unknown as THREE.SphereGeometry;

    this.signalAmberGeom = new THREE.SphereGeometry(0.084, 8, 4);
    this.signalAmberGeom.scale(1, 1, 0.52);
    this.signalAmberGeom.translate(0, lensAmberY, 2.292);

    const greenLens = new THREE.SphereGeometry(0.084, 8, 4);
    greenLens.scale(1, 1, 0.52);
    greenLens.translate(0, lensGreenY, 2.292);
    const walkHead = createBoxPart(0.042, 0.042, 0.022, 0.004, 2.79, 0.296);
    const walkTorso = createBoxPart(0.052, 0.082, 0.022, 0, 2.725, 0.296);
    const walkLegL = new THREE.BoxGeometry(0.024, 0.075, 0.022);
    walkLegL.rotateZ(0.35);
    walkLegL.translate(-0.022, 2.652, 0.296);
    const walkLegR = new THREE.BoxGeometry(0.024, 0.075, 0.022);
    walkLegR.rotateZ(-0.35);
    walkLegR.translate(0.024, 2.652, 0.296);
    this.signalGreenGeom = mergeBufferGeometries([greenLens, walkHead, walkTorso, walkLegL, walkLegR]) as unknown as THREE.SphereGeometry;

    // Alpha-card street trees + crossed-plane distant impostor in one shared geometry/batch.
    this.treePitGeometry = new THREE.BoxGeometry(1.45, 0.055, 1.45);
    this.treePitGeometry.translate(0, 0.0275, 0);
    this.treeCanopyGeometry = ensureSequentialIndex(
      createStreetTreeGeometry({
        leafCardCount: CITY_CONFIG.trees.leafCardCount,
        leafCardSize: CITY_CONFIG.trees.leafCardSize,
      }),
    );

    // Manhole cover (0.75m diameter), storm grate, trash bin, parked sedan/taxi
    this.manholeGeometry = new THREE.CylinderGeometry(0.375, 0.375, 0.012, 12);
    this.stormGrateGeometry = new THREE.BoxGeometry(0.9, 0.014, 0.45);
    this.trashBinGeometry = new THREE.CylinderGeometry(0.26, 0.22, 0.86, 8);
    this.trashBinGeometry.translate(0, 0.43, 0);
    this.carCoupeGeometry = createSportCoupeGeometry();
    // Baked undercarriage contact shadow plane sitting at y = 0.008m.
    this.carShadowGeometry = new THREE.PlaneGeometry(2.55, 5.25);
    this.carShadowGeometry.rotateX(-Math.PI / 2);
    this.carShadowGeometry.translate(0, 0.008, 0);
    this.carShadowMaterial = injectAnalyticNightLighting(new THREE.MeshStandardMaterial({
      map: contactShadowTex,
      color: 0xffffff,
      roughness: 1.0,
      metalness: 0.0,
      envMapIntensity: 0.0,
      transparent: true,
      opacity: CITY_CONFIG.ultraRealism.carContactShadowOpacity,
      depthWrite: false,
      polygonOffset: true,
      polygonOffsetFactor: -1,
      polygonOffsetUnits: -1,
    }), { distanceShrink: true, streetScale: 0.0, storefrontScale: 0.0 });

    // Shared prop materials use smooth alpha fades across detailFadeNear -> detailFadeFar.
    this.ironMaterial = injectAnalyticNightLighting(
      new THREE.MeshStandardMaterial({ color: 0x22272c, roughness: 0.58, metalness: 0.58 }),
      { distanceFade: true },
    );
    // Vertex-colored pole material reuses the existing distanceFade+vertexColors shader variant (0 extra programs).
    this.signalPoleMaterial = injectAnalyticNightLighting(
      new THREE.MeshStandardMaterial({ color: 0xffffff, vertexColors: true, roughness: 0.48, metalness: 0.50 }),
      { distanceFade: true },
    );
    this.lampLensMaterial = injectAnalyticNightLighting(
      new THREE.MeshStandardMaterial({
        color: 0xcfd4da,
        emissive: 0xffe4bd,
        emissiveIntensity: 0.0,
        roughness: 0.22,
        metalness: 0.0,
      }),
      { distanceFade: true, lampLensTaper: true, streetScale: 0.0, storefrontScale: 0.0 },
    );
    applyStreetFixtureMaterial(this.lampLensMaterial);
    this.hydrantRedMaterial = injectAnalyticNightLighting(
      new THREE.MeshStandardMaterial({
        color: 0xffffff,
        vertexColors: true,
        roughness: 0.56,
        metalness: 0.25,
      }),
      { distanceShrink: true },
    );
    this.silverMaterial = new THREE.MeshStandardMaterial({ color: 0xc2c8cf, roughness: 0.35, metalness: 0.8 });
    this.streetSignAveMaterial = new THREE.MeshStandardMaterial({
      map: aveSignTex,
      roughness: 0.45,
      metalness: 0.15,
    });
    this.streetSignCrossMaterial = new THREE.MeshStandardMaterial({
      map: crossSignTex,
      roughness: 0.45,
      metalness: 0.15,
    });

    // Exclusive traffic signal lens materials (only ONE bulb brightly lit at 3.0 per head).
    this.signalRedLitMat = new THREE.MeshStandardMaterial({ color: 0xff3b30, emissive: 0xff2a1f, emissiveIntensity: 3.0 });
    this.signalRedDimMat = new THREE.MeshStandardMaterial({ color: 0x3b1a18, emissive: 0xff2a1f, emissiveIntensity: 0.05 });
    this.signalAmberDimMat = new THREE.MeshStandardMaterial({ color: 0x3b3114, emissive: 0xffaa00, emissiveIntensity: 0.05 });
    this.signalGreenLitMat = new THREE.MeshStandardMaterial({ color: 0x30d158, emissive: 0x28c74f, emissiveIntensity: 3.0 });
    this.signalGreenDimMat = new THREE.MeshStandardMaterial({ color: 0x14381d, emissive: 0x28c74f, emissiveIntensity: 0.05 });

    this.treePitMaterial = injectAnalyticNightLighting(
      new THREE.MeshStandardMaterial({
        map: treeGrateTex,
        roughness: 0.88,
        metalness: 0.28,
      }),
      { distanceFade: true },
    );
    this.trunkMaterial = new THREE.MeshStandardMaterial({ color: 0x5c4332, roughness: 0.92, metalness: 0.0 });
    this.foliageMaterial = injectAnalyticNightLighting(
      new THREE.MeshStandardMaterial({
        map: treeAtlasTex,
        color: 0xffffff,
        vertexColors: true,
        roughness: 0.86,
        metalness: 0.0,
        transparent: false,
        depthWrite: true,
        side: THREE.DoubleSide,
        alphaTest: CITY_CONFIG.trees.alphaTest,
        alphaToCoverage: CITY_CONFIG.trees.alphaToCoverage,
      }),
      { streetScale: 0.85, storefrontScale: 0.9, distanceFade: true, treeFoliage: true },
    );
    this.carCoupeMaterial = createSportCoupeMaterial();
  }

  /** Builds roadbed, markings overlay, raised chamfered sidewalk, and instanced street props for one cell. */
  buildCellStreetscape(seed: number): THREE.Group {
    const group = new THREE.Group();
    group.name = 'streetscape';

    // 1. Roadway asphalt at y = 0.0m
    const roadMesh = new THREE.Mesh(this.roadGeometry, this.roadMaterial);
    roadMesh.position.y = STREET_ELEVATION.roadY;
    roadMesh.castShadow = false;
    roadMesh.receiveShadow = true;
    group.add(roadMesh);

    // 2. Road markings overlay at y = 0.01m with polygonOffset
    if (CITY_CONFIG.streetscape.enabled) {
      const markingsMesh = new THREE.Mesh(this.markingsGeometry, this.markingsMaterial);
      markingsMesh.position.y = STREET_ELEVATION.markingsY;
      markingsMesh.castShadow = false;
      markingsMesh.receiveShadow = true;
      group.add(markingsMesh);
    }

    // 3. Raised chamfered concrete sidewalk slab (y = 0.0m -> sidewalkHeight)
    const sidewalkMesh = new THREE.Mesh(this.sidewalkGeometry, this.sidewalkMaterial);
    sidewalkMesh.castShadow = false;
    sidewalkMesh.receiveShadow = true;
    group.add(sidewalkMesh);

    const sy = CITY_CONFIG.streetscape.sidewalkHeight;
    const curb = this.sidewalkExtent / 2;
    const lampEdge = curb - STREET_ELEVATION.lampCurbInset; // 0.45m inward from curb edge
    const props = computeCellStreetProps(seed, this.sidewalkExtent);

    const lampMats: THREE.Matrix4[] = [];
    const coneMats: THREE.Matrix4[] = [];
    const poolMats: THREE.Matrix4[] = [];
    const signalGreenSpillMats: THREE.Matrix4[] = [];
    const signalRedSpillMats: THREE.Matrix4[] = [];
    const hydrantMats: THREE.Matrix4[] = [];
    const signalAveMats: THREE.Matrix4[] = []; // Green lit, Red/Amber dim
    const signalCrossMats: THREE.Matrix4[] = []; // Red lit, Amber/Green dim
    const streetSignMats: THREE.Matrix4[] = [];
    const treePitMats: THREE.Matrix4[] = [];
    const treeCanopyMats: THREE.Matrix4[] = [];
    const treeCanopyColors: THREE.Color[] = [];
    const TREE_TINTS = [0xf2f7e8, 0xdcebd0, 0xe8f0d4, 0xd2e3c2, 0xf4f2da];
    const manholeMats: THREE.Matrix4[] = [];
    const grateMats: THREE.Matrix4[] = [];
    const trashMats: THREE.Matrix4[] = [];
    const carMats: THREE.Matrix4[] = [];
    const carColors: THREE.Color[] = [];

    const makeMat = (x: number, y: number, z: number, rotY: number, scale = 1): THREE.Matrix4 => {
      this.dummy.position.set(x, y, z);
      this.dummy.rotation.set(0, rotY, 0);
      this.dummy.scale.setScalar(scale);
      this.dummy.updateMatrix();
      return this.dummy.matrix.clone();
    };

    if (!CITY_CONFIG.streetscape.enabled) {
      return group;
    }

    const lampUids: string[] = [];
    for (let i = 0; i < props.lamps.length; i++) {
      const lp = props.lamps[i];
      lampMats.push(makeMat(lp.x, sy, lp.z, lp.rotY));
      lampUids.push(`${seed}:lamp:${i}`);
      coneMats.push(makeMat(lp.x + Math.sin(lp.rotY) * 1.4, sy + 2.75, lp.z + Math.cos(lp.rotY) * 1.4, lp.rotY));
      if (CITY_CONFIG.streetscape.lightPoolsEnabled) {
        poolMats.push(makeMat(lp.x + Math.sin(lp.rotY) * 1.8, 0.016, lp.z + Math.cos(lp.rotY) * 1.8, 0, 1.0));
      }
    }

    // Corner traffic signals oriented to face oncoming traffic lanes:
    const signalAveUids: string[] = [];
    const signalCrossUids: string[] = [];
    const signalUids: string[] = [];
    for (let i = 0; i < props.signals.length; i++) {
      const sig = props.signals[i];
      const uid = `${seed}:signal:${i}`;
      signalUids.push(uid);
      if (sig.isAve) {
        signalAveMats.push(makeMat(sig.x, sy, sig.z, sig.rotY));
        signalAveUids.push(uid);
        signalGreenSpillMats.push(makeMat(lampEdge - 0.4, 0.014, lampEdge + 1.4, 0));
      } else {
        signalCrossMats.push(makeMat(sig.x, sy, sig.z, sig.rotY));
        signalCrossUids.push(uid);
        signalRedSpillMats.push(makeMat(-lampEdge - 1.4, 0.014, -lampEdge + 0.4, 0));
      }
      streetSignMats.push(makeMat(sig.x, sy, sig.z, sig.rotY));
    }
    const signalAllUids = [...signalAveUids, ...signalCrossUids];

    const hydrantUids: string[] = [];
    for (let i = 0; i < props.hydrants.length; i++) {
      const h = props.hydrants[i];
      hydrantMats.push(makeMat(h.x, sy, h.z, h.rotY));
      hydrantUids.push(`${seed}:hydrant:${i}`);
    }
    const trashUids: string[] = [];
    for (let i = 0; i < props.trashBins.length; i++) {
      const tr = props.trashBins[i];
      trashMats.push(makeMat(tr.x, sy, tr.z, 0));
      trashUids.push(`${seed}:trash:${i}`);
    }

    // Manhole covers along lane centers & storm grates near curb corners
    manholeMats.push(makeMat(0, 0.012, curb + 2.3, 0));
    manholeMats.push(makeMat(-curb - 2.3, 0.012, 0, 0));
    grateMats.push(makeMat(curb - 4.0, 0.012, curb + 0.3, 0));
    grateMats.push(makeMat(-curb + 4.0, 0.012, -curb - 0.3, 0));

    for (let i = 0; i < props.trees.length; i++) {
      const t = props.trees[i];
      treePitMats.push(makeMat(t.x, sy, t.z, 0, 1));
      const hVar = 0.94 + (((seed + i * 37) & 15) / 15) * 0.14;
      const wVar = 0.92 + (((seed + i * 53) & 15) / 15) * 0.16;
      this.dummy.position.set(t.x, sy, t.z);
      this.dummy.rotation.set(0, t.rotY, 0);
      this.dummy.scale.set(t.scale * wVar, t.scale * hVar, t.scale * wVar);
      this.dummy.updateMatrix();
      treeCanopyMats.push(this.dummy.matrix.clone());
      treeCanopyColors.push(new THREE.Color(TREE_TINTS[(seed + i * 7) % TREE_TINTS.length]));
    }

    const carUids: string[] = [];
    for (let i = 0; i < props.parkedCars.length; i++) {
      const c = props.parkedCars[i];
      carMats.push(makeMat(c.x, 0.0, c.z, c.rotY, 1));
      carColors.push(createSportCoupePaintColor(c.colorHex));
      carUids.push(`${seed}:car:${i}`);
    }

    const addInst = (
      name: string,
      geom: THREE.BufferGeometry,
      mat: THREE.Material,
      mats: THREE.Matrix4[],
      colors?: THREE.Color[],
      propUids?: string[],
    ) => {
      if (mats.length === 0) return;
      const mesh = new THREE.InstancedMesh(geom, mat, mats.length);
      mesh.name = name;
      mesh.castShadow = false; // Zero shadow casting to preserve 120 FPS
      mesh.receiveShadow = true;
      for (let i = 0; i < mats.length; i++) {
        mesh.setMatrixAt(i, mats[i]);
        if (colors) {
          mesh.setColorAt(i, colors[i]);
        }
      }
      if (propUids) {
        mesh.userData.propUids = propUids;
      }
      mesh.instanceMatrix.needsUpdate = true;
      if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
      mesh.computeBoundingSphere();
      mesh.frustumCulled = true;
      group.add(mesh);
    };

    // Combine avenue & cross-street signal ground spills into 1 draw call using instanceColor.
    const signalSpillMats = [...signalGreenSpillMats, ...signalRedSpillMats];
    const signalSpillColors = [
      ...signalGreenSpillMats.map(() => new THREE.Color(0x22ff66)),
      ...signalRedSpillMats.map(() => new THREE.Color(0xff2222)),
    ];
    addInst('prop-lamp-post', this.lampPostGeometry, this.ironMaterial, lampMats, undefined, lampUids);
    addInst('prop-lamp-lens', this.lampLensGeometry, this.lampLensMaterial, lampMats, undefined, lampUids);
    addInst('prop-lamp-pool', this.lightPoolGeometry, this.lightPoolMaterial, poolMats, undefined, poolMats.length === lampUids.length ? lampUids : undefined);
    addInst('prop-lamp-cone', this.lampConeGeometry, this.lampConeMaterial, coneMats, undefined, lampUids);
    addInst('prop-signal-spill', this.signalSpillGeometry, this.signalGreenSpillMat, signalSpillMats, signalSpillColors, signalAllUids);

    addInst('prop-hydrant-red', this.hydrantRedGeometry, this.hydrantRedMaterial, hydrantMats, undefined, hydrantUids);

    // Avenue & cross-street traffic signals share vertex-colored pole/yellow-housing mesh (0 extra draw calls).
    addInst('prop-signal-pole', this.signalPoleGeometry, this.signalPoleMaterial, [...signalAveMats, ...signalCrossMats], undefined, signalAllUids);
    addInst('prop-signal-green-ave', this.signalGreenGeom, this.signalGreenLitMat, signalAveMats, undefined, signalAveUids);
    addInst('prop-signal-red-cross', this.signalRedGeom, this.signalRedLitMat, signalCrossMats, undefined, signalCrossUids);

    addInst('prop-street-sign-ave', this.streetSignAveGeom, this.streetSignAveMaterial, streetSignMats, undefined, signalUids);
    addInst('prop-street-sign-cross', this.streetSignCrossGeom, this.streetSignCrossMaterial, streetSignMats, undefined, signalUids);
    addInst('prop-tree-pit', this.treePitGeometry, this.treePitMaterial, treePitMats);
    addInst('prop-tree-canopy', this.treeCanopyGeometry, this.foliageMaterial, treeCanopyMats, treeCanopyColors);

    addInst('prop-manhole', this.manholeGeometry, this.ironMaterial, manholeMats);
    addInst('prop-storm-grate', this.stormGrateGeometry, this.ironMaterial, grateMats);
    addInst('prop-trash-bin', this.trashBinGeometry, this.ironMaterial, trashMats, undefined, trashUids);

    addInst('prop-parked-car-coupe', this.carCoupeGeometry, this.carCoupeMaterial, carMats, carColors, carUids);
    if (CITY_CONFIG.ultraRealism.carContactShadows) {
      addInst('prop-car-contact-shadow', this.carShadowGeometry, this.carShadowMaterial, carMats, undefined, carUids);
    }

    return group;
  }

  rebuildSidewalkGeometry(): void {
    this.sidewalkGeometry.dispose();
    this.sidewalkGeometry = ensureSequentialIndex(
      createChamferedSidewalkGeometry(
        this.sidewalkExtent,
        CITY_CONFIG.streetscape.sidewalkHeight,
        STREET_ELEVATION.cornerChamfer,
      ),
    );
  }

  rebuildTreeGeometry(): void {
    const next = createStreetTreeGeometry({
      leafCardCount: CITY_CONFIG.trees.leafCardCount,
      leafCardSize: CITY_CONFIG.trees.leafCardSize,
    });
    this.treeCanopyGeometry.dispose();
    this.treeCanopyGeometry = next;
  }

  /** Shared alpha-card tree geometry + material (also used by park/plaza blocks). */
  getStreetTreeAssets(): { geometry: THREE.BufferGeometry; material: THREE.MeshStandardMaterial } {
    return { geometry: this.treeCanopyGeometry, material: this.foliageMaterial };
  }

  /** Shared trash-bin geometry + material so park receptacles batch into `prop-trash-bin` (0 extra draw calls). */
  getTrashBinAssets(): { geometry: THREE.BufferGeometry; material: THREE.MeshStandardMaterial } {
    return { geometry: this.trashBinGeometry, material: this.ironMaterial };
  }

  /** Shared emissive luminaire material synced live across streetlamps and park globe lamps. */
  getLampLensMaterial(): THREE.MeshStandardMaterial {
    return this.lampLensMaterial;
  }

  /** Shared ground light-pool geometry + close-up shader material for park globe lamps (same program as `prop-lamp-pool`). */
  getParkLampPoolAssets(): { geometry: THREE.PlaneGeometry; material: THREE.ShaderMaterial } {
    return { geometry: this.lightPoolGeometry, material: this.parkLampPoolMaterial };
  }

  applyLiveConfig(): void {
    updateAnalyticNightUniforms();
    const nightFactor = computeNightFactor();
    const fixtureState = evaluateStreetFixtureLightState();
    applyStreetFixtureMaterial(this.lampLensMaterial, fixtureState);
    this.lightPoolMaterial.uniforms.uOpacity.value = CITY_CONFIG.streetscape.lightPoolIntensity;
    this.lightPoolMaterial.uniforms.uNightFactor.value = nightFactor;
    this.lightPoolMaterial.uniforms.uDistantOnly.value = CITY_CONFIG.streetscape.analyticNightLighting
      ? 1.0
      : 0.0;
    this.lightPoolMaterial.visible =
      CITY_CONFIG.streetscape.enabled && CITY_CONFIG.streetscape.lightPoolsEnabled;
    this.parkLampPoolMaterial.uniforms.uOpacity.value = fixtureState.poolOpacity;
    this.parkLampPoolMaterial.uniforms.uNightFactor.value = fixtureState.onFactor;
    this.parkLampPoolMaterial.visible = CITY_CONFIG.streetscape.enabled;
    this.lampConeMaterial.uniforms.uColor.value.set(fixtureState.emissiveColorHex);
    this.lampConeMaterial.uniforms.uOpacity.value =
      CITY_CONFIG.streetscape.volumetricConeOpacity * fixtureState.onFactor;
    this.lampConeMaterial.visible =
      CITY_CONFIG.streetscape.enabled && CITY_CONFIG.streetscape.volumetricCones;

    const useNormals = CITY_CONFIG.ultraRealism.normalMaps;
    if (!this.roadMaterial.userData.baseNormalScale) {
      this.roadMaterial.userData.baseNormalScale = this.roadMaterial.normalScale.clone();
    }
    const baseRoadNormalScale = this.roadMaterial.userData.baseNormalScale as THREE.Vector2;
    if (useNormals) this.roadMaterial.normalScale.copy(baseRoadNormalScale);
    else this.roadMaterial.normalScale.set(0, 0);
    // Live street-tree controls (alpha test, alpha-to-coverage, leaf tint/brightness, impostor LOD).
    const nextAlphaTest = Math.max(0, Math.min(1, CITY_CONFIG.trees.alphaTest));
    const nextAlphaToCoverage = Boolean(CITY_CONFIG.trees.alphaToCoverage);
    if (
      this.foliageMaterial.alphaTest !== nextAlphaTest ||
      this.foliageMaterial.alphaToCoverage !== nextAlphaToCoverage
    ) {
      const alphaTestModeChanged = (this.foliageMaterial.alphaTest > 0) !== (nextAlphaTest > 0);
      this.foliageMaterial.alphaTest = nextAlphaTest;
      this.foliageMaterial.alphaToCoverage = nextAlphaToCoverage;
      if (alphaTestModeChanged) this.foliageMaterial.needsUpdate = true;
    }
    this.roadMaterial.color.setScalar(CITY_CONFIG.streetscape.asphaltAlbedoScale);
    this.sidewalkMaterial.color.setScalar(CITY_CONFIG.streetscape.sidewalkAlbedoScale);
    this.roadMaterial.roughness = 1.0 - CITY_CONFIG.ultraRealism.asphaltWetness * 0.1;
    const env = CITY_CONFIG.lighting.envMapIntensity;
    this.roadMaterial.envMapIntensity = env * 0.36; // Keep shaded NYC asphalt matte charcoal, never glossy navy.
    this.sidewalkMaterial.envMapIntensity = env * 0.22; // Keep sidewalks neutral grey, never dyed blue at night.
    this.carCoupeMaterial.envMapIntensity = env * 1.35;
    this.carShadowMaterial.opacity = CITY_CONFIG.ultraRealism.carContactShadowOpacity;
    updateSportCoupeUniforms();
  }

  dispose(): void {
    this.roadGeometry.dispose();
    this.markingsGeometry.dispose();
    this.sidewalkGeometry.dispose();
    this.roadMaterial.dispose();
    this.markingsMaterial.dispose();
    this.sidewalkMaterial.dispose();

    this.lampPostGeometry.dispose();
    this.lampLensGeometry.dispose();
    this.lightPoolGeometry.dispose();
    this.lightPoolMaterial.dispose();
    this.parkLampPoolMaterial.dispose();
    this.hydrantRedGeometry.dispose();
    this.hydrantCapGeometry.dispose();
    this.signalPoleGeometry.dispose();
    this.signalRedGeom.dispose();
    this.signalAmberGeom.dispose();
    this.signalGreenGeom.dispose();
    this.streetSignAveGeom.dispose();
    this.streetSignCrossGeom.dispose();
    this.treePitGeometry.dispose();
    this.treeCanopyGeometry.dispose();
    this.manholeGeometry.dispose();
    this.stormGrateGeometry.dispose();
    this.trashBinGeometry.dispose();
    this.carCoupeGeometry.dispose();
    this.carShadowGeometry.dispose();
    this.carShadowMaterial.dispose();

    this.ironMaterial.dispose();
    this.signalPoleMaterial.dispose();
    this.lampLensMaterial.dispose();
    this.hydrantRedMaterial.dispose();
    this.silverMaterial.dispose();
    this.streetSignAveMaterial.dispose();
    this.streetSignCrossMaterial.dispose();
    this.signalRedLitMat.dispose();
    this.signalRedDimMat.dispose();
    this.signalAmberDimMat.dispose();
    this.signalGreenLitMat.dispose();
    this.signalGreenDimMat.dispose();
    this.treePitMaterial.dispose();
    this.trunkMaterial.dispose();
    this.foliageMaterial.dispose();
    this.carCoupeMaterial.dispose();

    for (const tex of this.textures) {
      tex.dispose();
    }
    this.textures.length = 0;
  }
}
