import * as THREE from 'three';
import { CITY_CONFIG } from '../config/cityConfig';
import { type ArchitecturalStyle, METRIC } from '../world/manhattan/types';

export const WINDOW_BLUEPRINT = {
  'art-deco': { width: 2.86, height: 2.32, centerY: 1.99, tint: 0xffd78c },
  'beaux-arts': { width: 2.78, height: 2.24, centerY: 1.99, tint: 0xffe0a3 },
  international: { width: 3.96, height: 2.78, centerY: 2.11, tint: 0xffe8c8 },
  storefront: { width: 3.32, height: 3.47, centerY: 2.42, tint: 0xffcf87 },
} satisfies Record<ArchitecturalStyle | 'storefront', { width: number; height: number; centerY: number; tint: number }>;

export const FACADE_BAY_STRIDE = 16384;
export function getFacadeBayIndex(face: number, bay: number, count: number): number {
  return face * FACADE_BAY_STRIDE + (face === 1 || face === 2 ? count - 1 - bay : bay);
}

export const FACADE_LIGHT_UNIFORMS = {
  uWindowOccupancy: { value: new THREE.Vector4() }, // upper ratio, retail ratio, floor-band weight, window visibility
  uOfficeLitThresholds: { value: new THREE.Vector4(0.65, 0.92, 0.82, 0.07) },
  uWindowEmission: { value: new THREE.Vector4(1, 0.88, 1, 1.35) }, // brightness, shared peak cap, temp variation, room multiplier
  uSharedPodiumBounce: { value: 0.36 },
  uSharedBlindRatio: { value: 0.2 },
  uWindowWarm: { value: new THREE.Vector3(1, 0.616, 0.259) },
  uWindowTungsten: { value: new THREE.Vector3(1, 0.831, 0.580) },
  uWindowOffice: { value: new THREE.Vector3(0.84, 0.87, 0.90) },
  uWindowStyleTint: { value: Object.values(WINDOW_BLUEPRINT).map(window => new THREE.Color(window.tint)) },
  uSharedCrown: { value: new THREE.Vector2() }, // strength and time-of-day intensity
};

export function updateFacadeLightUniforms(night: number): void {
  const { horizon, interiors, crowns, lighting } = CITY_CONFIG;
  FACADE_LIGHT_UNIFORMS.uWindowOccupancy.value.set(interiors.litRatioUpper, interiors.litRatioStorefront,
    interiors.officeFloorBanding ? horizon.floorBandWeight : 0, interiors.enabled ? 1 : 0);
  FACADE_LIGHT_UNIFORMS.uWindowEmission.value.set(interiors.litWindowBrightness * interiors.windowEmissiveScale,
    0.88, interiors.colorTempVariation ? 1 : 0, 1.35);
  FACADE_LIGHT_UNIFORMS.uSharedPodiumBounce.value = horizon.nightPodiumBounce;
  FACADE_LIGHT_UNIFORMS.uSharedBlindRatio.value = interiors.blindClosedRatio;
  const hour = lighting.timeOfDay;
  const dusk = THREE.MathUtils.smoothstep(hour, 15.75, 18.5);
  const dawn = 1 - THREE.MathUtils.smoothstep(hour, 5.25, 7.5);
  FACADE_LIGHT_UNIFORMS.uSharedCrown.value.set(
    crowns.enabled ? crowns.crownUplighting * horizon.crownUplightIntensity : 0, Math.max(night, dawn, dusk));
}

export const ROOM_OCCUPANCY_GLSL = /* glsl */ `
uniform vec4 uWindowOccupancy;
uniform vec4 uOfficeLitThresholds;
uniform float uSharedBlindRatio;

float facadeRoomHash(vec4 key, uint salt) {
  uint seed = uint(key.x) | (uint(key.w) << 24u);
  uint h = seed * 747796405u ^ uint(key.y) * 2891336453u ^
           uint(key.z) * 277803737u ^ salt;
  h = (h ^ (h >> 16u)) * 2246822519u;
  h = (h ^ (h >> 13u)) * 3266489917u;
  return float((h ^ (h >> 16u)) >> 8u) / 16777216.0;
}

float facadeRoomProbability(vec4 key, float style) {
  bool retail = style > 2.5;
  float ratio = retail ? uWindowOccupancy.y : uWindowOccupancy.x;
  bool commercial = !retail && (style > 1.5 || (style < 0.5 && key.y >= 4.0));
  if (!commercial || ratio <= 0.02 || ratio >= 0.85 || uWindowOccupancy.z <= 0.0) return ratio;
  float occupied = float(facadeRoomHash(vec4(key.xy, 0.0, key.w), 19u) < min(uOfficeLitThresholds.x, ratio * uOfficeLitThresholds.y));
  return mix(ratio, mix(uOfficeLitThresholds.w, uOfficeLitThresholds.z, occupied), uWindowOccupancy.z);
}
float facadeBlindHeight(vec4 key) {
  float roll = facadeRoomHash(key, 9u);
  return roll < uSharedBlindRatio ? 1.0 : roll < uSharedBlindRatio + (1.0 - uSharedBlindRatio) * 0.45
    ? 0.2 + facadeRoomHash(key, 93u) * 0.45 : 0.0;
}
float facadeRoomLit(vec4 key, float style) {
  return float(facadeRoomHash(key, 71u) < facadeRoomProbability(key, style)) * uWindowOccupancy.w;
}
`;

export const ROOM_EMISSION_GLSL = /* glsl */ `
uniform vec4 uWindowEmission;
uniform vec3 uWindowWarm;
uniform vec3 uWindowTungsten;
uniform vec3 uWindowOffice;
uniform vec3 uWindowStyleTint[4];

vec3 facadeRoomEmission(float seed, float style, vec3 albedo) {
  vec3 tone = uWindowStyleTint[int(style)];
  float brightness = 1.0;
  if (uWindowEmission.z > 0.5) {
    float variation = fract(seed * 17.3);
    if (seed < 0.50) {
      tone = uWindowWarm;
      brightness = mix(0.45, 0.80, variation);
    } else if (seed < 0.80) {
      tone = uWindowTungsten;
      brightness = mix(0.55, 0.85, variation);
    } else {
      tone = uWindowOffice;
      brightness = mix(0.45, 0.70, variation);
    }
  }
  return min(albedo * mix(vec3(1.0), tone, 0.78) * (uWindowEmission.x * uWindowEmission.w * brightness),
    vec3(uWindowEmission.y));
}
`;

export const CROWN_UPLIGHT_GLSL = /* glsl */ `
uniform vec2 uSharedCrown;
vec3 illuminatedCrown(float heightAboveBase, float normalY) {
  float h = max(0.0, heightAboveBase);
  float wash = exp(-h * 0.55) * (1.0 - smoothstep(3.0, 6.0, h));
  float side = 1.0 - 0.68 * max(0.0, normalY);
  return vec3(1.0, 0.65, 0.30) * (0.28 * wash * side * uSharedCrown.x * uSharedCrown.y);
}
`;

export const STOREFRONT_WINDOW_RATIOS = [
  WINDOW_BLUEPRINT.storefront.width / METRIC.bayWidth,
  WINDOW_BLUEPRINT.storefront.height / METRIC.baseFloorHeight,
  WINDOW_BLUEPRINT.storefront.centerY / METRIC.baseFloorHeight,
] as const;

updateFacadeLightUniforms(0);
