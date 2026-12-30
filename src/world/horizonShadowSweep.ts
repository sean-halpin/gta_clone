import { type CityRuntimeConfig } from '../config/cityConfig';
import { MAX_SHADOW_HEIGHT } from '../lighting/horizonShadow';
import { generateCell } from './cityLayout';
import { type CityConfig, getCellSize } from './config';
import { type SkylineZoningSettings } from './skylineZoning';
import {
  computeRooftopSilhouetteBoxes,
  computeTierLayout,
} from './manhattan/ManhattanBuildingGenerator';
import { METRIC } from './manhattan/types';

export type ShadowHeightResolution = 256 | 512;

export interface HorizonShadowJob {
  layoutKey: string;
  resolution: ShadowHeightResolution;
  minX: number;
  minZ: number;
  texelSize: number;
  azimuth: number;
  elevation: number;
  crownSettings: CityRuntimeConfig['crowns'];
  zoningSettings?: SkylineZoningSettings;
  city: CityConfig;
}

export interface HorizonShadowResult {
  job: HorizonShadowJob;
  pixels: Uint16Array<ArrayBuffer>;
  sweepMs: number;
}

/** IEEE-754 float32 to binary16, used to publish the R16F DataTexture payload. */
const HALF_CONVERSION_FLOAT = new Float32Array(1);
const HALF_CONVERSION_UINT = new Uint32Array(HALF_CONVERSION_FLOAT.buffer);
export function floatToHalf(value: number): number {
  HALF_CONVERSION_FLOAT[0] = value;
  const bits = HALF_CONVERSION_UINT[0];
  const sign = (bits >>> 16) & 0x8000;
  let exponent = ((bits >>> 23) & 0xff) - 127 + 15;
  let mantissa = bits & 0x7fffff;
  if (exponent <= 0) {
    if (exponent < -10) return sign;
    mantissa = (mantissa | 0x800000) >>> (1 - exponent);
    return sign | ((mantissa + 0x1000) >>> 13);
  }
  if (exponent >= 31) return sign | 0x7c00;
  return sign | (exponent << 10) | ((mantissa + 0x1000) >>> 13);
}

/** Rasterize the actual deterministic tier and crown boxes into a conservative height field. */
export function rasterizeHorizonHeights(output: Float32Array, job: HorizonShadowJob): void {
  const { resolution: size, minX, minZ, texelSize, city, crownSettings } = job;
  output.fill(0, 0, size * size);
  const pitch = getCellSize(city);
  const rasterBox = (x: number, z: number, width: number, depth: number, height: number) => {
    const x0 = Math.max(0, Math.floor((x - width / 2 - minX) / texelSize));
    const z0 = Math.max(0, Math.floor((z - depth / 2 - minZ) / texelSize));
    const x1 = Math.min(size, Math.ceil((x + width / 2 - minX) / texelSize));
    const z1 = Math.min(size, Math.ceil((z + depth / 2 - minZ) / texelSize));
    for (let tz = z0; tz < z1; tz++) {
      for (let tx = x0; tx < x1; tx++) {
        const index = tz * size + tx;
        output[index] = Math.max(output[index], height);
      }
    }
  };

  const lastX = Math.floor((minX + size * texelSize) / pitch + 0.5);
  const lastZ = Math.floor((minZ + size * texelSize) / pitch + 0.5);
  for (let cz = Math.floor(minZ / pitch - 0.5); cz <= lastZ; cz++) {
    for (let cx = Math.floor(minX / pitch - 0.5); cx <= lastX; cx++) {
      const { building, centerX, centerZ, isPark } = generateCell(cx, cz, city, job.zoningSettings);
      if (isPark) continue;
      const layout = computeTierLayout(building);
      // The podium uses the full lot footprint, including under a narrow first shaft tier.
      rasterBox(centerX, centerZ, building.widthBays * METRIC.bayWidth,
        building.depthBays * METRIC.bayWidth, layout.baseHeight + 0.15);
      for (const tier of layout.shaftTiers) {
        rasterBox(centerX + tier.offsetX, centerZ + tier.offsetZ, tier.widthBays * METRIC.bayWidth,
          tier.depthBays * METRIC.bayWidth, tier.startY + tier.height + 0.15);
      }
      for (const crown of computeRooftopSilhouetteBoxes(building, layout, crownSettings)) {
        rasterBox(centerX + crown.offsetX, centerZ + crown.offsetZ, crown.width, crown.depth,
          crown.bottomY + crown.height + 0.15);
      }
    }
  }
}

/**
 * Sweep perpendicular slices from sunward to leeward. Interpolate the preceding slice at
 * the projected upwind position, supporting arbitrary azimuth in a single linear pass.
 */
export function sweepShadowHeights(
  heights: Float32Array,
  shadow: Float32Array,
  pixels: Uint8Array,
  size: number,
  texelSize: number,
  sunX: number,
  sunY: number,
  sunZ: number,
): void {
  const majorIsX = Math.abs(sunX) >= Math.abs(sunZ);
  const major = majorIsX ? sunX : sunZ;
  const minor = majorIsX ? sunZ : sunX;
  const mainStride = majorIsX ? 1 : size;
  const sideStride = majorIsX ? size : 1;
  const direction = major < 0 ? -1 : 1;
  const sideOffset = minor / Math.max(Math.abs(major), 0.001);
  const fall = texelSize * Math.max(0, sunY) / Math.max(Math.abs(major), 0.001);
  const fraction = Math.abs(sideOffset);
  const sideDirection = sideOffset < 0 ? -1 : 1;
  const firstSlice = direction > 0 ? size - 1 : 0;
  let slice = firstSlice;

  for (let row = 0; row < size; row++, slice -= direction) {
    const base = slice * mainStride;
    for (let side = 0; side < size; side++) {
      const index = base + side * sideStride;
      let height = heights[index];
      if (row > 0) {
        const up = index + direction * mainStride;
        const neighbor = side + sideDirection;
        const adjacent = neighbor >= 0 && neighbor < size ? shadow[up + sideDirection * sideStride] : 0;
        height = Math.max(height, shadow[up] * (1 - fraction) + adjacent * fraction - fall);
      }
      shadow[index] = height;
      pixels[index] = Math.min(255, Math.round(height * (255 / MAX_SHADOW_HEIGHT)));
    }
  }
}
