import * as THREE from 'three';
import { CITY_CONFIG } from '../config/cityConfig';
import { computeNightFactor } from './analyticNightLighting';

/**
 * Shared lighting-state contract for procedural street-level fixtures
 * (cobra-head streetlamps, park globe lamps, bollards, wall sconces).
 *
 * Every fixture reads its emissive color/intensity and optional ground light pool
 * from this single helper so live time-of-day/preset switches update appearance
 * without rebuilding geometry or duplicating shader programs.
 */
export interface StreetFixtureLightState {
  /** Normalized on-state factor in [0, 1] (0 = daylight off, ~0.28 = overcast, ~0.55 = dusk/golden hour, 1 = night). */
  onFactor: number;
  /** True when the fixture should visibly read as powered on. */
  isLit: boolean;
  /** Frosted glass albedo/tint blended from unlit daylight glass toward warm lit diffuser. */
  lensColorHex: string;
  /** Emissive tint hex synced to time of day. */
  emissiveColorHex: string;
  /** Clamped HDR emissive intensity (0 in clear daylight, restrained bloom at dusk/night). */
  emissiveIntensity: number;
  /** Ground light pool opacity multiplier (0 in clear daylight). */
  poolOpacity: number;
}

const UNLIT_GLASS_COLOR = new THREE.Color('#cfd4da');
const DUSK_GLOW_COLOR = new THREE.Color('#ffd394');
const NIGHT_GLOW_COLOR = new THREE.Color('#ffe4bd');
const SCRATCH_COLOR = new THREE.Color();

/** Standard fixture ceiling to keep selective bloom crisp and halo-free. */
export const STREET_FIXTURE_MAX_EMISSIVE = 2.8;
/** Standard diameter multiplier relative to fixture mount height for ground light pools. */
export const PARK_LAMP_POOL_SCALE = 0.58; // 5.8m x 5.8m soft pool around 3.1m-tall park globe lamp.
/** Vertical offset above paver surface (y = 0.14m inside park-plaza) to avoid Z-fighting. */
export const PARK_LAMP_POOL_Y_OFFSET = 0.008;

function smoothstep(edge0: number, edge1: number, x: number): number {
  const t = Math.max(0, Math.min(1, (x - edge0) / Math.max(1e-6, edge1 - edge0)));
  return t * t * (3 - 2 * t);
}

/**
 * Computes a continuous [0, 1] fixture activation factor from live `CITY_CONFIG`:
 * - `crisp-morning` (10.5h, clear): 0.0 (off)
 * - `overcast-rainy` (13.5h, storm clouds): ~0.28 (softly on)
 * - `golden-hour` (17.5h, dusk approach): ~0.55 (warmly on)
 * - `dusk-night` (21.0h, low sun): 1.0 (full on)
 * - Darkening `sunIntensity` manually also turns fixtures on via `computeNightFactor()`.
 */
export function computeStreetFixtureOnFactor(): number {
  if (!CITY_CONFIG.lighting.enabled || !CITY_CONFIG.streetscape.enabled) {
    return 0.0;
  }
  const hour = ((CITY_CONFIG.lighting.timeOfDay % 24) + 24) % 24;
  const eveningOn = smoothstep(15.8, 19.0, hour);
  const morningOn = 1.0 - smoothstep(5.5, 8.0, hour);
  const timeOn = Math.max(eveningOn, morningOn);

  const overcastOn = 0.28 * smoothstep(0.65, 0.90, CITY_CONFIG.skyDome.cloudCoverage);
  const nightOn = computeNightFactor();

  return Math.max(0, Math.min(1, Math.max(timeOn, overcastOn, nightOn)));
}

/**
 * Evaluates the live appearance state for procedural street-level fixtures across
 * all time-of-day presets using restrained bloom and shared color progression.
 */
export function evaluateStreetFixtureLightState(): StreetFixtureLightState {
  const onFactor = computeStreetFixtureOnFactor();
  const isLit = onFactor > 0.05;
  const intensityScale = Math.max(0, CITY_CONFIG.streetscape.streetLightIntensity);

  // Blend diffuser glass from neutral frosted grey (day) to warm amber (dusk) to soft incandescent (night).
  if (onFactor <= 0.001) {
    SCRATCH_COLOR.copy(UNLIT_GLASS_COLOR);
  } else if (onFactor < 0.65) {
    SCRATCH_COLOR.lerpColors(UNLIT_GLASS_COLOR, DUSK_GLOW_COLOR, Math.min(1, onFactor / 0.55));
  } else {
    SCRATCH_COLOR.lerpColors(DUSK_GLOW_COLOR, NIGHT_GLOW_COLOR, (onFactor - 0.65) / 0.35);
  }
  const lensColorHex = `#${SCRATCH_COLOR.getHexString()}`;

  // Emissive hue shifts warmer at dusk and softens slightly toward warm-white incandescent at night.
  SCRATCH_COLOR.lerpColors(DUSK_GLOW_COLOR, NIGHT_GLOW_COLOR, smoothstep(0.45, 1.0, onFactor));
  const emissiveColorHex = `#${SCRATCH_COLOR.getHexString()}`;

  // Restrained bloom curve:
  // - day (0.0): 0.00 (no glow)
  // - overcast (~0.28): ~0.71 (below ~0.95 bloom threshold, visibly warm)
  // - dusk/golden (~0.55): ~1.25 (gentle restrained bloom halo)
  // - night (1.0): ~2.20 * streetLightIntensity (clamped to 2.8)
  const rawEmissive = 2.2 * Math.pow(onFactor, 0.85) * intensityScale;
  const emissiveIntensity = isLit
    ? Math.min(STREET_FIXTURE_MAX_EMISSIVE, rawEmissive)
    : 0.0;

  const poolOpacity = isLit
    ? Math.min(1.0, CITY_CONFIG.streetscape.lightPoolIntensity * 1.15)
    : 0.0;

  return {
    onFactor,
    isLit,
    lensColorHex,
    emissiveColorHex,
    emissiveIntensity,
    poolOpacity,
  };
}

/**
 * Applies the evaluated fixture state directly to a shared emissive diffuser material
 * (`MeshStandardMaterial`) without allocating or recompiling shaders.
 */
export function applyStreetFixtureMaterial(
  material: THREE.MeshStandardMaterial,
  state: StreetFixtureLightState = evaluateStreetFixtureLightState(),
): void {
  material.color.set(state.lensColorHex);
  material.emissive.set(state.emissiveColorHex);
  material.emissiveIntensity = state.emissiveIntensity;
}
