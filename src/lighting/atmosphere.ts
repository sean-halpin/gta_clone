import * as THREE from 'three';

export const SKY_VIEW_WIDTH = 192;
export const SKY_VIEW_HEIGHT = 108;
export const WEATHER_TILE_METERS = 14000;

export const ATMOSPHERE_UNIFORMS = {
  uSkyView: { value: null as THREE.Texture | null },
  uDirectionalFog: { value: 0 },
  uSkySunDirection: { value: new THREE.Vector3(0, 1, 0) },
  uMieFogStrength: { value: 0.35 },
  uWeatherMap: { value: null as THREE.Texture | null },
  uCloudCoverage: { value: 0 },
  uCityCloudShadowStrength: { value: 0 },
  uCloudWind: { value: new THREE.Vector2() },
  uCloudSunOffset: { value: new THREE.Vector2() },
};

export const SKY_MAPPING_GLSL = /* glsl */ `
const float skyPi = 3.14159265359;
vec2 skyUv(vec3 dir, float rows) {
  float az = atan(dir.z, dir.x + 1e-8);
  return vec2(az / (2.0 * skyPi) + 0.5,
    (sqrt(clamp(dir.y, 0.0, 1.0)) * (rows - 1.0) + 0.5) / rows);
}
vec3 skyRay(vec2 pixel, vec2 dimensions) {
  float az = (pixel.x / dimensions.x - 0.5) * 2.0 * skyPi;
  float root = clamp((pixel.y - 0.5) / (dimensions.y - 1.0), 0.0, 1.0);
  float h = root * root;
  return vec3(cos(az) * sqrt(1.0 - h * h), h, sin(az) * sqrt(1.0 - h * h));
}
`;

export const ATMOSPHERE_FOG_GLSL = /* glsl */ `
uniform sampler2D uSkyView;
uniform float uDirectionalFog;
uniform vec3 uSkySunDirection;
uniform float uMieFogStrength;
uniform vec3 uGameplayCameraPos;
${SKY_MAPPING_GLSL}

vec3 atmosphericFogColor(vec3 worldPos, vec3 fallback) {
  if (uDirectionalFog < 0.5) return fallback;
  vec3 ray = worldPos - uGameplayCameraPos;
  vec3 lutColor = texture2D(uSkyView, skyUv(vec3(ray.x, 0.0, ray.z), ${SKY_VIEW_HEIGHT}.0)).rgb;
  float miePhase = pow(max(dot(normalize(ray), normalize(uSkySunDirection)), 0.0), 8.0);
  float mieScatter = miePhase * clamp(length(ray) * 0.00012, 0.0, 0.12) * uMieFogStrength;
  return mix(lutColor, vec3(1.0, 0.76, 0.54), mieScatter);
}
`;

export const WEATHER_GLSL = /* glsl */ `
uniform sampler2D uWeatherMap;
uniform float uCloudCoverage;
uniform vec2 uCloudWind;
uniform vec2 uCloudSunOffset;
const float cloudTile = ${WEATHER_TILE_METERS}.0;

float weatherCoverage(vec2 worldXZ, vec2 wind) {
  float weather = texture2D(uWeatherMap, (worldXZ + wind) / cloudTile).r;
  return smoothstep(0.82 - uCloudCoverage * 0.70, 1.07 - uCloudCoverage * 0.70, weather);
}
`;

export const CITY_CLOUD_SHADOW_GLSL = /* glsl */ `
${WEATHER_GLSL}
uniform float uCityCloudShadowStrength;
float cityCloudLight(vec3 worldPos) {
  if (uCloudCoverage <= 0.0 || uCityCloudShadowStrength <= 0.0) return 1.0;
  return 1.0 - weatherCoverage(worldPos.xz + uCloudSunOffset, uCloudWind) * uCityCloudShadowStrength;
}
`;
