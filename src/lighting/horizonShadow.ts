import * as THREE from 'three';
import { CITY_CONFIG } from '../config/cityConfig';

export const MAX_SHADOW_HEIGHT = 192;

export const HORIZON_SHADOW_UNIFORMS = {
  uShadowHeightMap: { value: null as THREE.DataTexture | null },
  uShadowHeightDomain: { value: new THREE.Vector4() }, // min XZ, inverse span, texel size
  uMaxHeight: { value: MAX_SHADOW_HEIGHT },
  uShadowSunDirection: { value: new THREE.Vector3(0, 1, 0) },
  uShadowSoftness: { value: CITY_CONFIG.horizon.shadowHeightSoftness },
  uMacroShadowStrength: { value: 0 },
  uMacroShadowHandoff: { value: 0 },
  uCanyonAoScale: { value: 1 },
  uNightAvenueUplightScale: { value: 1 },
};

export const HORIZON_SHADOW_GLSL = /* glsl */ `
uniform sampler2D uShadowHeightMap;
uniform vec4 uShadowHeightDomain;
uniform float uMaxHeight;
uniform float uShadowSoftness;
uniform float uMacroShadowStrength;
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

  // Eight low-cost samples along the sun ray against raw half-float building heights.
  // The trace begins beyond the close PCF map and spans 512m for distant tower occlusion.
  float receiverHeight = worldPos.y + 2.5 * max(worldNormal.y, 0.0) * step(4.0, worldPos.y);
  float blocked = 0.0;
  vec2 sunXZ = normalize(uShadowSunDirection.xz + vec2(1e-5));
  for (int stepIndex = 1; stepIndex <= 8; stepIndex++) {
    float traceDistance = float(stepIndex) * 64.0;
    vec2 sampleUv = (worldPos.xz + biasXZ + sunXZ * traceDistance - uShadowHeightDomain.xy) * uShadowHeightDomain.z;
    if (sampleUv.x >= 0.0 && sampleUv.x <= 1.0 && sampleUv.y >= 0.0 && sampleUv.y <= 1.0) {
      float roofHeight = texture2D(uShadowHeightMap, sampleUv).r * uMaxHeight;
      float rayHeight = receiverHeight + traceDistance * max(0.0, uShadowSunDirection.y) / max(length(uShadowSunDirection.xz), 1e-3);
      blocked += smoothstep(rayHeight - uShadowSoftness, rayHeight + uShadowSoftness, roofHeight);
    }
  }
  float macroShadow = 1.0 - clamp(blocked / 8.0, 0.0, 1.0);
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

