import * as THREE from 'three';
import { CITY_CONFIG } from '../config/cityConfig';

export const MAX_SHADOW_HEIGHT = 192;

export const LEGACY_RAYMARCH_STEPS = [64, 128, 192, 256, 320, 384, 448, 512] as const;
export const AAA_RAYMARCH_STEPS = [10, 20, 34, 54, 86, 134, 208, 324, 512] as const;

export const HORIZON_SHADOW_UNIFORMS = {
  uShadowHeightMap: { value: null as THREE.DataTexture | null },
  uShadowHeightDomain: { value: new THREE.Vector4() }, // min XZ, inverse span, texel size
  uMaxHeight: { value: MAX_SHADOW_HEIGHT },
  uShadowSunDirection: { value: new THREE.Vector3(0, 1, 0) },
  uShadowSoftness: { value: CITY_CONFIG.horizon.shadowHeightSoftness },
  uMacroShadowStrength: { value: 0 },
  uMacroShadowHandoff: { value: 0 },
  uShadowMode: { value: CITY_CONFIG.lighting.shadowMode === 'aaa-extended' ? 1.0 : 0.0 },
  uCanyonAoScale: { value: 1 },
  uNightAvenueUplightScale: { value: 1 },
};

/** Pure CPU mirror of `sampleMacroShadow` for deterministic unit tests. */
export function sampleMacroShadowCpu(
  worldPos: readonly [number, number, number],
  worldNormal: readonly [number, number, number],
  sunDir: readonly [number, number, number],
  sampleHeightAtXZ: (x: number, z: number) => number,
  options: {
    mode: 'legacy' | 'aaa-extended';
    texelSize?: number;
    softness?: number;
    strength?: number;
  },
): number {
  const strength = options.strength ?? 1.0;
  if (strength <= 0) return 1.0;
  const texelSize = options.texelSize ?? 4.0;
  const softness = options.softness ?? 5.0;
  const sunHorizLen = Math.max(Math.hypot(sunDir[0], sunDir[2]), 1e-3);
  const sunX = sunDir[0] / sunHorizLen;
  const sunZ = sunDir[2] / sunHorizLen;
  const slope = Math.max(0, sunDir[1]) / sunHorizLen;
  const biasX = worldNormal[0] * 1.35 * texelSize;
  const biasZ = worldNormal[2] * 1.35 * texelSize;
  const receiverHeight =
    worldPos[1] + 2.5 * Math.max(worldNormal[1], 0) * (worldPos[1] >= 4.0 ? 1 : 0);

  const smoothstep = (e0: number, e1: number, x: number): number => {
    const t = Math.max(0, Math.min(1, (x - e0) / Math.max(1e-6, e1 - e0)));
    return t * t * (3 - 2 * t);
  };

  if (options.mode === 'legacy') {
    let blocked = 0;
    for (let i = 0; i < LEGACY_RAYMARCH_STEPS.length; i++) {
      const dist = LEGACY_RAYMARCH_STEPS[i];
      const roof = sampleHeightAtXZ(worldPos[0] + biasX + sunX * dist, worldPos[2] + biasZ + sunZ * dist);
      const rayH = receiverHeight + dist * slope;
      blocked += smoothstep(rayH - softness, rayH + softness, roof);
    }
    const macroShadow = 1.0 - Math.max(0, Math.min(1, blocked / 8.0));
    return 1.0 + (macroShadow - 1.0) * strength;
  }

  let maxHit = 0;
  let sumHit = 0;
  for (let i = 0; i < AAA_RAYMARCH_STEPS.length; i++) {
    const dist = AAA_RAYMARCH_STEPS[i];
    const startX = worldPos[0] + biasX + sunX * dist;
    const startZ = worldPos[2] + biasZ + sunZ * dist;
    const roof = sampleHeightAtXZ(startX, startZ);
    const rayH = receiverHeight + 0.6 + dist * slope;
    const stepSoft = softness + dist * 0.015;
    const hit = smoothstep(rayH - stepSoft, rayH + stepSoft, roof);
    if (hit > maxHit) maxHit = hit;
    sumHit += hit;
  }
  const combined = Math.max(0, Math.min(1, maxHit * 0.82 + (sumHit / AAA_RAYMARCH_STEPS.length) * 0.35));
  const macroShadow = 1.0 - combined;
  return 1.0 + (macroShadow - 1.0) * strength;
}

export const HORIZON_SHADOW_GLSL = /* glsl */ `
uniform sampler2D uShadowHeightMap;
uniform vec4 uShadowHeightDomain;
uniform float uMaxHeight;
uniform float uShadowSoftness;
uniform float uMacroShadowStrength;
uniform float uShadowMode;
uniform vec3 uShadowSunDirection;
uniform float uCanyonAoScale;
uniform float uNightAvenueUplightScale;

float sampleMacroShadow(vec3 worldPos, vec3 worldNormal) {
  if (uMacroShadowStrength <= 0.0) return 1.0;

  // Move the lookup clear of the receiver's own coarse height texel on vertical faces.
  vec2 biasXZ = worldNormal.xz * (1.35 * uShadowHeightDomain.w);
  vec2 worldUv = (worldPos.xz + biasXZ - uShadowHeightDomain.xy) * uShadowHeightDomain.z;
  vec2 edge = min(worldUv, 1.0 - worldUv);
  float edgeWeight = smoothstep(0.0, 0.035, min(edge.x, edge.y));
  if (edgeWeight <= 0.0) return 1.0;

  float receiverHeight = worldPos.y + 2.5 * max(worldNormal.y, 0.0) * step(4.0, worldPos.y);
  vec2 sunXZ = normalize(uShadowSunDirection.xz + vec2(1e-5));
  float sunSlope = max(0.0, uShadowSunDirection.y) / max(length(uShadowSunDirection.xz), 1e-3);

  if (uShadowMode < 0.5) {
    // Legacy: 8 uniform 64m steps spanning 512m.
    float blocked = 0.0;
    for (int stepIndex = 1; stepIndex <= 8; stepIndex++) {
      float traceDistance = float(stepIndex) * 64.0;
      vec2 sampleUv = (worldPos.xz + biasXZ + sunXZ * traceDistance - uShadowHeightDomain.xy) * uShadowHeightDomain.z;
      if (sampleUv.x >= 0.0 && sampleUv.x <= 1.0 && sampleUv.y >= 0.0 && sampleUv.y <= 1.0) {
        float roofHeight = texture2D(uShadowHeightMap, sampleUv).r * uMaxHeight;
        float rayHeight = receiverHeight + traceDistance * sunSlope;
        blocked += smoothstep(rayHeight - uShadowSoftness, rayHeight + uShadowSoftness, roofHeight);
      }
    }
    float macroShadow = 1.0 - clamp(blocked / 8.0, 0.0, 1.0);
    return mix(1.0, macroShadow, edgeWeight * uMacroShadowStrength);
  }

  // AAA Extended: 9 exponential/quadratic steps starting at 10m to catch opposing buildings
  // across a 14m street with zero self-shadowing, world-space hash jitter (no screen shimmer), and soft penumbra ramp.
  float worldJitterHash = fract(sin(dot(floor(worldPos.xz * 2.0), vec2(12.9898, 78.233))) * 43758.5453);
  float jitter = mix(0.94, 1.06, worldJitterHash);
  float maxHit = 0.0;
  float sumHit = 0.0;
  float stepDists[9];
  stepDists[0] = 10.0;
  stepDists[1] = 20.0;
  stepDists[2] = 34.0;
  stepDists[3] = 54.0;
  stepDists[4] = 86.0;
  stepDists[5] = 134.0;
  stepDists[6] = 208.0;
  stepDists[7] = 324.0;
  stepDists[8] = 512.0;
  for (int i = 0; i < 9; i++) {
    float traceDistance = stepDists[i] * jitter;
    vec2 sampleUv = (worldPos.xz + biasXZ + sunXZ * traceDistance - uShadowHeightDomain.xy) * uShadowHeightDomain.z;
    if (sampleUv.x >= 0.0 && sampleUv.x <= 1.0 && sampleUv.y >= 0.0 && sampleUv.y <= 1.0) {
      float roofHeight = texture2D(uShadowHeightMap, sampleUv).r * uMaxHeight;
      float rayHeight = receiverHeight + 0.6 + traceDistance * sunSlope;
      float penumbra = uShadowSoftness + traceDistance * 0.015;
      float hit = smoothstep(rayHeight - penumbra, rayHeight + penumbra, roofHeight);
      maxHit = max(maxHit, hit);
      sumHit += hit;
    }
  }
  float macroShadow = 1.0 - clamp(maxHit * 0.82 + (sumHit / 9.0) * 0.35, 0.0, 1.0);
  return mix(1.0, macroShadow, edgeWeight * uMacroShadowStrength);
}

// Shared low-frequency street-canyon occlusion. Four cardinal taps average the
// neighboring roof envelope without normals, mips, or per-frame CPU work.
float analyticalStreetCanyonAO(vec3 worldPos) {
  if (uMacroShadowStrength <= 0.0 || worldPos.y >= 45.0) return 0.0;
  vec2 uv = (worldPos.xz - uShadowHeightDomain.xy) * uShadowHeightDomain.z;
  vec2 texel = vec2(uShadowHeightDomain.z * uShadowHeightDomain.w);
  float roof = 0.25 * (
    texture2D(uShadowHeightMap, uv + vec2(texel.x, 0.0)).r +
    texture2D(uShadowHeightMap, uv - vec2(texel.x, 0.0)).r +
    texture2D(uShadowHeightMap, uv + vec2(0.0, texel.y)).r +
    texture2D(uShadowHeightMap, uv - vec2(0.0, texel.y)).r
  ) * uMaxHeight;
  float canyon = smoothstep(22.0, 76.0, roof) * (1.0 - smoothstep(20.0, 45.0, worldPos.y));
  return canyon * 0.16 * uCanyonAoScale;
}

// Avenue-aligned warm bounce shared by real masonry, real window panes, and impostors.
vec3 analyticalNightAvenueUplight(vec3 worldPos, vec3 albedo, float nightFactor) {
  if (nightFactor <= 0.001 || worldPos.y >= 45.0) return vec3(0.0);
  const float pass2BlockPitch = 38.0;
  float aveX = (floor(worldPos.x / pass2BlockPitch) + 0.5) * pass2BlockPitch;
  float aveZ = (floor(worldPos.z / pass2BlockPitch) + 0.5) * pass2BlockPitch;
  float corridor = max(exp(-pow(worldPos.x - aveX, 2.0) * 0.018), exp(-pow(worldPos.z - aveZ, 2.0) * 0.018));
  float heightFade = exp(-max(worldPos.y, 0.0) * 0.065);
  return albedo * vec3(1.0, 0.58, 0.30) * (nightFactor * heightFade * corridor * 0.065 * uNightAvenueUplightScale);
}
`;

