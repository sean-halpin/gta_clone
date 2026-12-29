import * as THREE from 'three';
import { type AnisotropyTier, registerAnisotropyTexture } from '../textureQuality';
import { type ArchitecturalStyle, createSeededRandom } from './types';

export interface StyleSurfaceMaps {
  /** Subtle albedo/color tonal variation texture (sRGB). */
  map: THREE.Texture;
  /** Surface relief bump texture (linear, retained for fallback/comparison). */
  bumpMap: THREE.Texture;
  /** Pre-computed tangent-space normal map (linear RGB) for zero-cost crisp relief. */
  normalMap: THREE.Texture;
  /** Surface roughness variation texture (linear; g channel = target roughness). */
  roughnessMap: THREE.Texture;
}

const TEX_SIZE = 256;

function configureTileableTexture(
  texture: THREE.Texture,
  isColor: boolean,
  tier: AnisotropyTier = 'hero',
): THREE.Texture {
  texture.wrapS = THREE.RepeatWrapping;
  texture.wrapT = THREE.RepeatWrapping;
  texture.generateMipmaps = true;
  texture.minFilter = THREE.LinearMipmapLinearFilter;
  texture.magFilter = THREE.LinearFilter;
  if (isColor) {
    texture.colorSpace = THREE.SRGBColorSpace;
  }
  texture.needsUpdate = true;
  return registerAnisotropyTexture(texture, tier);
}

function makeDataTexture(
  data: Uint8Array<ArrayBuffer>,
  size: number,
  isColor: boolean,
  tier: AnisotropyTier = 'hero',
): THREE.DataTexture {
  const tex = new THREE.DataTexture(data, size, size, THREE.RGBAFormat);
  return configureTileableTexture(tex, isColor, tier) as THREE.DataTexture;
}

/**
 * Converts a wrapped RGBA grayscale height buffer into an RGB tangent-space normal buffer.
 */
export function heightBufferToNormalBuffer(
  heightRgba: Uint8Array<ArrayBuffer> | Uint8ClampedArray,
  size: number,
  strength = 2.0,
): Uint8Array<ArrayBuffer> {
  const out = new Uint8Array(size * size * 4);
  const sample = (x: number, y: number): number => {
    const wx = ((x % size) + size) % size;
    const wy = ((y % size) + size) % size;
    return heightRgba[(wy * size + wx) * 4] / 255;
  };

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const hL = sample(x - 1, y);
      const hR = sample(x + 1, y);
      const hD = sample(x, y - 1);
      const hU = sample(x, y + 1);

      let nx = (hL - hR) * strength;
      let ny = (hD - hU) * strength;
      let nz = 1.0;
      const len = Math.hypot(nx, ny, nz) || 1.0;
      nx /= len;
      ny /= len;
      nz /= len;

      const idx = (y * size + x) * 4;
      out[idx] = Math.round((nx * 0.5 + 0.5) * 255);
      out[idx + 1] = Math.round((ny * 0.5 + 0.5) * 255);
      out[idx + 2] = Math.round((nz * 0.5 + 0.5) * 255);
      out[idx + 3] = 255;
    }
  }

  return out;
}

/**
 * Converts a procedural grayscale height HTMLCanvasElement into a tileable
 * RGB tangent-space THREE.CanvasTexture normal map (zero runtime shader cost).
 */
export function heightCanvasToNormalTexture(
  heightCanvas: HTMLCanvasElement,
  strength = 2.2,
  tier: AnisotropyTier = 'hero',
): THREE.CanvasTexture {
  const size = heightCanvas.width;
  const ctx = heightCanvas.getContext('2d');
  const outCanvas = document.createElement('canvas');
  outCanvas.width = size;
  outCanvas.height = size;
  const outCtx = outCanvas.getContext('2d');

  if (ctx && outCtx) {
    const src = ctx.getImageData(0, 0, size, size);
    const normalData = heightBufferToNormalBuffer(src.data, size, strength);
    const dst = outCtx.createImageData(size, size);
    dst.data.set(normalData);
    outCtx.putImageData(dst, 0, 0);
  }

  const tex = new THREE.CanvasTexture(outCanvas);
  return configureTileableTexture(tex, false, tier) as THREE.CanvasTexture;
}

/**
 * Generates shared tileable procedural surface maps (albedo, bump, normal, roughness)
 * for one architectural style. Uses CanvasTexture in browsers and DataTexture
 * in headless Node/test environments so there are zero external asset dependencies.
 */
export function createStyleSurfaceMaps(style: ArchitecturalStyle): StyleSurfaceMaps {
  const seed = style === 'beaux-arts' ? 301 : style === 'art-deco' ? 402 : 503;
  const rand = createSeededRandom(seed);

  const size = typeof document === 'undefined' ? 64 : TEX_SIZE;
  const albedoData = new Uint8Array(size * size * 4);
  const bumpData = new Uint8Array(size * size * 4);
  const roughData = new Uint8Array(size * size * 4);

  for (let y = 0; y < size; y++) {
    const v = y / size;
    for (let x = 0; x < size; x++) {
      const u = x / size;
      const idx = (y * size + x) * 4;
      const noise = rand() - 0.5;

      let albedoR = 235;
      let albedoG = 235;
      let albedoB = 235;
      let bump = 180;
      let rough = 180;

      if (style === 'beaux-arts') {
        const rows = 4;
        const cols = 2;
        const rowPos = v * rows;
        const rowIdx = Math.floor(rowPos);
        const rowFrac = rowPos - rowIdx;
        const colPos = u * cols + (rowIdx % 2) * 0.5;
        const colIdx = Math.floor(colPos);
        const colFrac = colPos - colIdx;

        const isMortar = rowFrac < 0.055 || colFrac < 0.032;
        const blockTint = (((rowIdx * 37 + colIdx * 17) % 11) - 5) * 2.2;
        const speckle = noise * 22;

        if (isMortar) {
          albedoR = 148 + speckle * 0.5;
          albedoG = 141 + speckle * 0.5;
          albedoB = 130 + speckle * 0.5;
          bump = 36;
          rough = 238;
        } else {
          albedoR = 242 + blockTint + speckle * 0.6;
          albedoG = 236 + blockTint + speckle * 0.6;
          albedoB = 224 + blockTint + speckle * 0.6;
          bump = 196 + noise * 28;
          rough = 166 + noise * 18;
        }
      } else if (style === 'art-deco') {
        const fluteWave = Math.sin(u * Math.PI * 2 * 16) * 0.5 + 0.5;
        const rows = 8;
        const rowPos = v * rows;
        const rowIdx = Math.floor(rowPos);
        const rowFrac = rowPos - rowIdx;
        const isJoint = rowFrac < 0.06;
        const firingShift = (((rowIdx * 23) % 9) - 4) * 3.0;

        if (isJoint) {
          albedoR = 172 + noise * 12;
          albedoG = 160 + noise * 12;
          albedoB = 140 + noise * 12;
          bump = 75;
          rough = 225;
        } else {
          const rib = (fluteWave - 0.5) * 16;
          albedoR = 238 + firingShift + rib + noise * 18;
          albedoG = 228 + firingShift * 0.9 + rib * 0.8 + noise * 16;
          albedoB = 208 + firingShift * 0.7 + rib * 0.6 + noise * 14;
          bump = 150 + fluteWave * 75 + noise * 16;
          rough = 158 + (1 - fluteWave) * 26 + noise * 14;
        }
      } else {
        const streak = Math.sin(u * Math.PI * 2 * 32) * 0.5 + 0.5;
        const brushed = noise * 18 + (streak - 0.5) * 14;
        albedoR = 212 + brushed;
        albedoG = 218 + brushed;
        albedoB = 224 + brushed;
        bump = 128 + brushed * 1.4;
        rough = 78 + (streak - 0.5) * 24 + noise * 16;
      }

      const clamp = (n: number) => Math.max(0, Math.min(255, Math.round(n)));
      albedoData[idx] = clamp(albedoR);
      albedoData[idx + 1] = clamp(albedoG);
      albedoData[idx + 2] = clamp(albedoB);
      albedoData[idx + 3] = 255;

      const b = clamp(bump);
      bumpData[idx] = b;
      bumpData[idx + 1] = b;
      bumpData[idx + 2] = b;
      bumpData[idx + 3] = 255;

      const r = clamp(rough);
      roughData[idx] = r;
      roughData[idx + 1] = r;
      roughData[idx + 2] = r;
      roughData[idx + 3] = 255;
    }
  }

  const normalStrength = style === 'beaux-arts' ? 2.6 : style === 'art-deco' ? 2.1 : 1.0;

  if (typeof document !== 'undefined') {
    const toCanvas = (data: Uint8Array<ArrayBuffer>): HTMLCanvasElement => {
      const canvas = document.createElement('canvas');
      canvas.width = size;
      canvas.height = size;
      const ctx = canvas.getContext('2d');
      if (ctx) {
        const img = ctx.createImageData(size, size);
        img.data.set(data);
        ctx.putImageData(img, 0, 0);
      }
      return canvas;
    };

    const albedoCanvas = toCanvas(albedoData);
    const bumpCanvas = toCanvas(bumpData);
    const roughCanvas = toCanvas(roughData);

    return {
      map: configureTileableTexture(new THREE.CanvasTexture(albedoCanvas), true),
      bumpMap: configureTileableTexture(new THREE.CanvasTexture(bumpCanvas), false),
      normalMap: heightCanvasToNormalTexture(bumpCanvas, normalStrength),
      roughnessMap: configureTileableTexture(new THREE.CanvasTexture(roughCanvas), false),
    };
  }

  const normalData = heightBufferToNormalBuffer(bumpData, size, normalStrength);
  return {
    map: makeDataTexture(albedoData, size, true),
    bumpMap: makeDataTexture(bumpData, size, false),
    normalMap: makeDataTexture(normalData, size, false),
    roughnessMap: makeDataTexture(roughData, size, false),
  };
}

export function disposeStyleSurfaceMaps(maps: StyleSurfaceMaps): void {
  maps.map.dispose();
  maps.bumpMap.dispose();
  maps.normalMap.dispose();
  maps.roughnessMap.dispose();
}

/**
 * Generates a shared procedural repeating Beaux-Arts cornice dentil strip
 * (alternating bright carved stone teeth + deep recessed shadow pockets + tangent normal bevels)
 * so rooflines render crisp dentil moulding on a single 12-triangle strip at all LOD distances.
 */
export function createDentilStripMaps(): { map: THREE.Texture; normalMap: THREE.Texture } {
  const size = typeof document === 'undefined' ? 64 : 128;
  const albedoData = new Uint8Array(size * size * 4);
  const heightData = new Uint8Array(size * size * 4);
  const teeth = 4; // 4 dentil teeth per 2.0m UV repeat (8 teeth per 4.0m bay)

  for (let y = 0; y < size; y++) {
    const v = y / size;
    for (let x = 0; x < size; x++) {
      const u = x / size;
      const toothPhase = (u * teeth) % 1;
      const inTooth = toothPhase > 0.16 && toothPhase < 0.78 && v > 0.12 && v < 0.88;
      const idx = (y * size + x) * 4;

      if (inTooth) {
        // Bright carved limestone dentil tooth with subtle underside shadow
        const shade = v < 0.25 ? 210 : 244;
        albedoData[idx] = shade;
        albedoData[idx + 1] = shade - 4;
        albedoData[idx + 2] = shade - 12;
        albedoData[idx + 3] = 255;
        heightData[idx] = 235;
        heightData[idx + 1] = 235;
        heightData[idx + 2] = 235;
        heightData[idx + 3] = 255;
      } else {
        // Deep recessed shadow pocket between dentil blocks
        albedoData[idx] = 92;
        albedoData[idx + 1] = 88;
        albedoData[idx + 2] = 82;
        albedoData[idx + 3] = 255;
        heightData[idx] = 35;
        heightData[idx + 1] = 35;
        heightData[idx + 2] = 35;
        heightData[idx + 3] = 255;
      }
    }
  }

  const normalData = heightBufferToNormalBuffer(heightData, size, 3.2);
  return {
    map: makeDataTexture(albedoData, size, true, 'minor'),
    normalMap: makeDataTexture(normalData, size, false, 'minor'),
  };
}
