import * as THREE from 'three';
import {
  CITY_CONFIG,
  type CityRuntimeConfig,
  NIGHT_PRESET,
} from '../config/cityConfig';

export interface SolarKeyframe {
  hour: number;
  sunElevation: number;
  sunAzimuth: number;
  sunColor: string;
  sunIntensity: number;
  hemiSkyColor: string;
  hemiGroundColor: string;
  hemiIntensity: number;
  ambientColor: string;
  ambientIntensity: number;
  envMapIntensity: number;
  exposure: number;
  zenithColor: string;
  horizonColor: string;
  fogColor: string;
  fogNear: number;
  fogFar: number;
  litRatioUpper: number;
  litRatioStorefront: number;
  fresnelReflection: number;
  lightPoolIntensity: number;
  bloomStrength: number;
  bloomThreshold: number;
  bloomRadius: number;
}

const NIGHT_ANCHOR: SolarKeyframe = {
  hour: 21.0,
  sunElevation: NIGHT_PRESET.lighting.sunElevation,
  sunAzimuth: NIGHT_PRESET.lighting.sunAzimuth,
  sunColor: NIGHT_PRESET.lighting.sunColor,
  sunIntensity: NIGHT_PRESET.lighting.sunIntensity,
  hemiSkyColor: NIGHT_PRESET.lighting.hemiSkyColor,
  hemiGroundColor: NIGHT_PRESET.lighting.hemiGroundColor,
  hemiIntensity: NIGHT_PRESET.lighting.hemiIntensity,
  ambientColor: NIGHT_PRESET.lighting.ambientColor,
  ambientIntensity: NIGHT_PRESET.lighting.ambientIntensity,
  envMapIntensity: NIGHT_PRESET.lighting.envMapIntensity,
  exposure: NIGHT_PRESET.lighting.exposure,
  zenithColor: NIGHT_PRESET.skyDome.zenithColor,
  horizonColor: NIGHT_PRESET.skyDome.horizonColor,
  fogColor: NIGHT_PRESET.fogSync.fogColor,
  fogNear: NIGHT_PRESET.fogSync.fogNear,
  fogFar: NIGHT_PRESET.fogSync.fogFar,
  litRatioUpper: NIGHT_PRESET.interiors.litRatioUpper,
  litRatioStorefront: NIGHT_PRESET.interiors.litRatioStorefront,
  fresnelReflection: NIGHT_PRESET.interiors.glassReflection,
  lightPoolIntensity: NIGHT_PRESET.streetscape.lightPoolIntensity,
  bloomStrength: NIGHT_PRESET.bloom.strength,
  bloomThreshold: NIGHT_PRESET.bloom.threshold,
  bloomRadius: NIGHT_PRESET.bloom.radius,
};

export const SOLAR_KEYFRAMES: readonly SolarKeyframe[] = [
  { ...NIGHT_ANCHOR, hour: 0.0 },
  {
    hour: 5.5,
    sunElevation: 38,
    sunAzimuth: 85,
    sunColor: '#9c7c66',
    sunIntensity: 1.4,
    hemiSkyColor: '#4c6790',
    hemiGroundColor: '#4a3524',
    hemiIntensity: 1.0,
    ambientColor: '#4b5f80',
    ambientIntensity: 0.72,
    envMapIntensity: 0.95,
    exposure: 1.28,
    zenithColor: '#25395c',
    horizonColor: '#5c5268',
    fogColor: '#5c5268',
    fogNear: 90,
    fogFar: 440,
    litRatioUpper: 0.58,
    litRatioStorefront: 0.9,
    fresnelReflection: 0.25,
    lightPoolIntensity: 1.1,
    bloomStrength: 0.62,
    bloomThreshold: 0.9,
    bloomRadius: 0.7,
  },
  {
    hour: 6.5,
    sunElevation: 22,
    sunAzimuth: 72,
    sunColor: '#ffba7a',
    sunIntensity: 2.6,
    hemiSkyColor: '#99aec9',
    hemiGroundColor: '#3a2c22',
    hemiIntensity: 1.25,
    ambientColor: '#fff2e5',
    ambientIntensity: 0.45,
    envMapIntensity: 0.9,
    exposure: 1.22,
    zenithColor: '#4c73a6',
    horizonColor: '#d9a882',
    fogColor: '#d9a882',
    fogNear: 82,
    fogFar: 390,
    litRatioUpper: 0.35,
    litRatioStorefront: 0.85,
    fresnelReflection: 0.42,
    lightPoolIntensity: 0.75,
    bloomStrength: 0.44,
    bloomThreshold: 0.89,
    bloomRadius: 0.58,
  },
  {
    hour: 12.0,
    sunElevation: 52,
    sunAzimuth: 18,
    sunColor: '#fff6e8',
    sunIntensity: 2.75,
    hemiSkyColor: '#87b8de',
    hemiGroundColor: '#2b2927',
    hemiIntensity: 1.15,
    ambientColor: '#ffffff',
    ambientIntensity: 0.25,
    envMapIntensity: 0.88,
    exposure: 1.08,
    zenithColor: '#4578b0',
    horizonColor: '#87b8de',
    fogColor: '#87b8de',
    fogNear: 80,
    fogFar: 380,
    litRatioUpper: 0.3,
    litRatioStorefront: 0.8,
    fresnelReflection: 0.45,
    lightPoolIntensity: 0.6,
    bloomStrength: 0.32,
    bloomThreshold: 0.88,
    bloomRadius: 0.5,
  },
  {
    hour: 18.25,
    sunElevation: 16,
    sunAzimuth: 305,
    sunColor: '#ffaa5e',
    sunIntensity: 3.0,
    hemiSkyColor: '#d99b72',
    hemiGroundColor: '#261f1d',
    hemiIntensity: 1.15,
    ambientColor: '#fff0df',
    ambientIntensity: 0.42,
    envMapIntensity: 0.8,
    exposure: 1.24,
    zenithColor: '#3f5f8c',
    horizonColor: '#d9a077',
    fogColor: '#d9a077',
    fogNear: 80,
    fogFar: 380,
    litRatioUpper: 0.48,
    litRatioStorefront: 0.9,
    fresnelReflection: 0.36,
    lightPoolIntensity: 0.82,
    bloomStrength: 0.48,
    bloomThreshold: 0.9,
    bloomRadius: 0.55,
  },
  {
    hour: 19.5,
    sunElevation: 42,
    sunAzimuth: 28,
    sunColor: '#8faad4',
    sunIntensity: 0.48,
    hemiSkyColor: '#2b3e5e',
    hemiGroundColor: '#4a3828',
    hemiIntensity: 0.56,
    ambientColor: '#222730',
    ambientIntensity: 0.32,
    envMapIntensity: 0.42,
    exposure: 1.06,
    zenithColor: '#101c30',
    horizonColor: '#192538',
    fogColor: '#192538',
    fogNear: 85,
    fogFar: 320,
    litRatioUpper: 0.3,
    litRatioStorefront: 0.9,
    fresnelReflection: 0.14,
    lightPoolIntensity: 0.55,
    bloomStrength: 0.45,
    bloomThreshold: 0.9,
    bloomRadius: 0.6,
  },
  NIGHT_ANCHOR,
];

const colorA = new THREE.Color();
const colorB = new THREE.Color();

function lerp(a: number, b: number, t: number): number {
  return a + (b - a) * t;
}

function lerpHex(hexA: string, hexB: string, t: number): string {
  colorA.set(hexA);
  colorB.set(hexB);
  colorA.lerp(colorB, t);
  return `#${colorA.getHexString()}`;
}

function wrapHour(hour: number): number {
  const m = hour % 24;
  return m < 0 ? m + 24 : m;
}

function lerpAzimuth(a: number, b: number, t: number): number {
  let delta = ((b - a + 540) % 360) - 180;
  return (a + delta * t + 360) % 360;
}

/**
 * Evaluates smoothly interpolated solar, atmosphere, window, and bloom settings
 * for any hour in `[0, 24)`. Wraps cleanly across midnight.
 */
export function evaluateTimeOfDay(hourInput: number, out?: SolarKeyframe): SolarKeyframe {
  const hour = wrapHour(hourInput);
  const frames = SOLAR_KEYFRAMES;

  let prev = frames[frames.length - 1];
  let next = frames[0];
  let span = 24 - prev.hour + next.hour;
  let dist = hour >= prev.hour ? hour - prev.hour : 24 - prev.hour + hour;

  for (let i = 0; i < frames.length - 1; i++) {
    const a = frames[i];
    const b = frames[i + 1];
    if (hour >= a.hour && hour <= b.hour) {
      prev = a;
      next = b;
      span = Math.max(1e-4, b.hour - a.hour);
      dist = hour - a.hour;
      break;
    }
  }

  const t = Math.max(0, Math.min(1, dist / span));
  const result = out ?? ({} as SolarKeyframe);
  result.hour = hour;
  result.sunElevation = Math.round(lerp(prev.sunElevation, next.sunElevation, t));
  result.sunAzimuth = Math.round(lerpAzimuth(prev.sunAzimuth, next.sunAzimuth, t));
  result.sunColor = lerpHex(prev.sunColor, next.sunColor, t);
  result.sunIntensity = Number(lerp(prev.sunIntensity, next.sunIntensity, t).toFixed(2));
  result.hemiSkyColor = lerpHex(prev.hemiSkyColor, next.hemiSkyColor, t);
  result.hemiGroundColor = lerpHex(prev.hemiGroundColor, next.hemiGroundColor, t);
  result.hemiIntensity = Number(lerp(prev.hemiIntensity, next.hemiIntensity, t).toFixed(2));
  result.ambientColor = lerpHex(prev.ambientColor, next.ambientColor, t);
  result.ambientIntensity = Number(lerp(prev.ambientIntensity, next.ambientIntensity, t).toFixed(2));
  result.envMapIntensity = Number(lerp(prev.envMapIntensity, next.envMapIntensity, t).toFixed(2));
  result.exposure = Number(lerp(prev.exposure, next.exposure, t).toFixed(2));
  result.zenithColor = lerpHex(prev.zenithColor, next.zenithColor, t);
  result.horizonColor = lerpHex(prev.horizonColor, next.horizonColor, t);
  result.fogColor = lerpHex(prev.fogColor, next.fogColor, t);
  result.fogNear = Math.round(lerp(prev.fogNear, next.fogNear, t));
  result.fogFar = Math.round(lerp(prev.fogFar, next.fogFar, t));
  result.litRatioUpper = Number(lerp(prev.litRatioUpper, next.litRatioUpper, t).toFixed(2));
  result.litRatioStorefront = Number(lerp(prev.litRatioStorefront, next.litRatioStorefront, t).toFixed(2));
  result.fresnelReflection = Number(lerp(prev.fresnelReflection, next.fresnelReflection, t).toFixed(2));
  result.lightPoolIntensity = Number(lerp(prev.lightPoolIntensity, next.lightPoolIntensity, t).toFixed(2));
  result.bloomStrength = Number(lerp(prev.bloomStrength, next.bloomStrength, t).toFixed(2));
  result.bloomThreshold = Number(lerp(prev.bloomThreshold, next.bloomThreshold, t).toFixed(2));
  result.bloomRadius = Number(lerp(prev.bloomRadius, next.bloomRadius, t).toFixed(2));
  return result;
}

/** Applies the interpolated 24-hour lighting state directly to `CITY_CONFIG`. */
export function applyTimeOfDay(
  hourInput: number,
  config: CityRuntimeConfig = CITY_CONFIG,
  out?: SolarKeyframe,
): SolarKeyframe {
  const kf = evaluateTimeOfDay(hourInput, out);
  config.lighting.timeOfDay = Number(kf.hour.toFixed(2));
  config.lighting.sunElevation = kf.sunElevation;
  config.lighting.sunAzimuth = kf.sunAzimuth;
  config.lighting.sunColor = kf.sunColor;
  config.lighting.sunIntensity = kf.sunIntensity;
  config.lighting.hemiSkyColor = kf.hemiSkyColor;
  config.lighting.hemiGroundColor = kf.hemiGroundColor;
  config.lighting.hemiIntensity = kf.hemiIntensity;
  config.lighting.ambientColor = kf.ambientColor;
  config.lighting.ambientIntensity = kf.ambientIntensity;
  config.lighting.envMapIntensity = kf.envMapIntensity;
  config.lighting.exposure = kf.exposure;

  config.skyDome.zenithColor = kf.zenithColor;
  config.skyDome.horizonColor = kf.horizonColor;
  config.fogSync.fogColor = kf.fogColor;
  config.fogSync.fogNear = kf.fogNear;
  config.fogSync.fogFar = kf.fogFar;

  config.interiors.litRatioUpper = kf.litRatioUpper;
  config.interiors.litRatioStorefront = kf.litRatioStorefront;
  config.interiors.glassReflection = kf.fresnelReflection;

  config.streetscape.lightPoolIntensity = kf.lightPoolIntensity;
  config.bloom.strength = kf.bloomStrength;
  config.bloom.threshold = kf.bloomThreshold;
  config.bloom.radius = kf.bloomRadius;
  return kf;
}

/** Advances `CITY_CONFIG.lighting.timeOfDay` automatically when `autoCycleSpeed > 0`. */
export class TimeOfDayController {
  private lastSunElevation = CITY_CONFIG.lighting.sunElevation;
  private lastSunAzimuth = CITY_CONFIG.lighting.sunAzimuth;
  private readonly result = { updated: false, sunMoved: false };
  private readonly keyframeScratch = {} as SolarKeyframe;

  /**
   * Steps the time-of-day clock if `autoCycleSpeed > 0`.
   * Returns a reused `{ updated, sunMoved }` snapshot so the render loop allocates nothing.
   */
  update(dt: number): { updated: boolean; sunMoved: boolean } {
    const speed = CITY_CONFIG.lighting.autoCycleSpeed;
    if (speed <= 0 || dt <= 0) {
      this.result.updated = false;
      this.result.sunMoved = false;
      return this.result;
    }

    const nextHour = wrapHour(CITY_CONFIG.lighting.timeOfDay + speed * dt);
    const kf = applyTimeOfDay(nextHour, CITY_CONFIG, this.keyframeScratch);
    this.result.updated = true;
    this.result.sunMoved =
      kf.sunElevation !== this.lastSunElevation || kf.sunAzimuth !== this.lastSunAzimuth;
    this.lastSunElevation = kf.sunElevation;
    this.lastSunAzimuth = kf.sunAzimuth;
    return this.result;
  }
}
