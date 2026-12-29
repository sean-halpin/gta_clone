import { type CityConfig, getCellSize } from './config';
import { hashCell } from './rng';

export interface SkylineZoningSettings {
  enabled: boolean;
  /** 0 = flat tabletop distribution, 1 = dramatic peaks vs low-rise districts. */
  zoningHeightContrast: number;
  /** Probability of a standout hero tower in high-density peak districts. */
  heroTowerProbability: number;
  /** Height multiplier applied to standout hero towers (1.0–2.2). */
  heroTowerMultiplier: number;
  /** Fraction of outer city blocks deterministically carved into park/plaza courtyards. */
  parkDensity: number;
}

export const DEFAULT_SKYLINE_ZONING: SkylineZoningSettings = {
  enabled: true,
  zoningHeightContrast: 0.72,
  heroTowerProbability: 0.1,
  heroTowerMultiplier: 1.65,
  parkDensity: 0.1,
};

const ZONING_WAVELENGTH_M = 560;
const ZONING_SECONDARY_M = 280;

function smoothstep01(t: number): number {
  const c = Math.max(0, Math.min(1, t));
  return c * c * (3 - 2 * c);
}

/** Integer lattice hash in [0, 1) matching the GLSL infiniteGround park helper. */
function latticeHash(seed: number, ix: number, iz: number, channel: number): number {
  let h = (Math.imul(ix, 374761393) + Math.imul(iz, 668265263) + Math.imul(seed ^ channel, 1442695041)) | 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  h ^= h >>> 16;
  return (h >>> 0) / 4294967296;
}

function valueNoise2D(worldX: number, worldZ: number, scale: number, seed: number, channel: number): number {
  const px = worldX / scale;
  const pz = worldZ / scale;
  const ix = Math.floor(px);
  const iz = Math.floor(pz);
  const fx = smoothstep01(px - ix);
  const fz = smoothstep01(pz - iz);

  const v00 = latticeHash(seed, ix, iz, channel);
  const v10 = latticeHash(seed, ix + 1, iz, channel);
  const v01 = latticeHash(seed, ix, iz + 1, channel);
  const v11 = latticeHash(seed, ix + 1, iz + 1, channel);

  const a = v00 + (v10 - v00) * fx;
  const b = v01 + (v11 - v01) * fx;
  return a + (b - a) * fz;
}

/**
 * Deterministic low-frequency macro skyline density in [0, 1].
 * Wavelength ~560m + secondary ~280m harmonic creates organic financial-district
 * peaks tapering down into mid-rise and lower-rise neighborhoods.
 */
export function sampleZoningDensity(worldX: number, worldZ: number, seed: number): number {
  const primary = valueNoise2D(worldX, worldZ, ZONING_WAVELENGTH_M, seed, 11);
  const secondary = valueNoise2D(worldX + 137.5, worldZ - 91.3, ZONING_SECONDARY_M, seed, 23);
  const combined = primary * 0.72 + secondary * 0.28;
  // Slightly sharpen peaks so dense downtown cores stand out against mid-rise shoulders.
  return Math.max(0, Math.min(1, combined * combined * 0.65 + combined * 0.45));
}

/**
 * Deterministic park/plaza block mask shared across cityLayout, HorizonImpostorManager,
 * horizonShadowSweep, and infiniteGround GLSL. Keeps the immediate spawn hero block intact.
 */
export function isParkBlock(
  cx: number,
  cz: number,
  config: CityConfig,
  zoning: SkylineZoningSettings = DEFAULT_SKYLINE_ZONING,
): boolean {
  if (!zoning.enabled || zoning.parkDensity <= 0.001) return false;
  // Protect the spawn intersection & hero style showcase blocks.
  if (Math.abs(cx) <= 1 && Math.abs(cz) <= 1) return false;

  const parkSample = hashCell(config.seed, cx, cz, 97);
  const cellSize = getCellSize(config);
  const density = sampleZoningDensity(cx * cellSize, cz * cellSize, config.seed);
  // Parks appear slightly more often outside the very tallest peak cores, while still carving plazas downtown.
  const localThreshold = zoning.parkDensity * (0.65 + (1 - density) * 0.75);
  return parkSample < localThreshold;
}

/**
 * Computes a zoned story count for a cell, optionally lifting peak-district towers
 * into standout hero landmarks (1.5–2× surrounding average height).
 */
export function computeZonedFloorCount(
  baseSample: number,
  cx: number,
  cz: number,
  config: CityConfig,
  zoning: SkylineZoningSettings = DEFAULT_SKYLINE_ZONING,
): number {
  const baseFloors =
    baseSample < 0.8
      ? config.minFloors + Math.floor((baseSample / 0.8) * Math.min(15, config.maxFloors - config.minFloors + 1))
      : Math.min(
          config.maxFloors,
          28 + Math.floor(((baseSample - 0.8) / 0.2) * Math.max(1, config.maxFloors - 27)),
        );

  if (!zoning.enabled) return baseFloors;

  const cellSize = getCellSize(config);
  const density = sampleZoningDensity(cx * cellSize, cz * cellSize, config.seed);
  const contrast = Math.max(0, Math.min(1, zoning.zoningHeightContrast));

  // Taper low-density neighborhoods down to low/mid-rise while boosting downtown peaks.
  const zoneScale = 1 + (density - 0.48) * 1.45 * contrast;
  let floors = Math.round(config.minFloors + (baseFloors - config.minFloors) * Math.max(0.28, zoneScale));

  // Standout hero towers concentrated in denser peak districts.
  const heroRoll = hashCell(config.seed, cx, cz, 131);
  if (density > 0.56 && heroRoll < zoning.heroTowerProbability * (0.6 + density * 0.8)) {
    floors = Math.round(floors * zoning.heroTowerMultiplier);
  }

  // Clamp conservatively inside the horizon shadow-height map range (180m -> ~48 shaft floors max).
  const maxZonedFloors = Math.min(48, Math.round(config.maxFloors * 1.42));
  return Math.max(config.minFloors, Math.min(maxZonedFloors, floors));
}
