import * as THREE from 'three';
import { CITY_CONFIG } from '../config/cityConfig';

export const MAX_SHADOW_HEIGHT = 192;

export const HORIZON_SHADOW_UNIFORMS = {
  uShadowHeightMap: { value: null as THREE.DataTexture | null },
  uShadowHeightDomain: { value: new THREE.Vector4() }, // min XZ, inverse span, texel size
  uMaxHeight: { value: MAX_SHADOW_HEIGHT },
  uShadowSoftness: { value: CITY_CONFIG.horizon.shadowHeightSoftness },
  uMacroShadowStrength: { value: 0 },
  uMacroShadowHandoff: { value: 0 },
};

export const HORIZON_SHADOW_GLSL = /* glsl */ `
uniform sampler2D uShadowHeightMap;
uniform vec4 uShadowHeightDomain;
uniform float uMaxHeight;
uniform float uShadowSoftness;
uniform float uMacroShadowStrength;

float sampleMacroShadow(vec3 worldPos, vec3 worldNormal) {
  if (uMacroShadowStrength <= 0.0) return 1.0;

  // Move the lookup clear of the receiver's own coarse height texel on vertical faces.
  vec2 biasXZ = worldNormal.xz * (1.35 * uShadowHeightDomain.w);
  vec2 worldUv = (worldPos.xz + biasXZ - uShadowHeightDomain.xy) * uShadowHeightDomain.z;
  vec2 edge = min(worldUv, 1.0 - worldUv);
  float edgeWeight = smoothstep(0.0, 0.035, min(edge.x, edge.y));
  if (edgeWeight <= 0.0) return 1.0;

  float shadowElev = texture2D(uShadowHeightMap, worldUv).r * uMaxHeight;
  // Offset sky-facing roofs above their own quantized height. Ground receivers keep y = 0.
  float receiverHeight = worldPos.y + 2.5 * max(worldNormal.y, 0.0) * step(4.0, worldPos.y);
  float macroShadow = smoothstep(shadowElev - uShadowSoftness, shadowElev + 2.0, receiverHeight);
  return mix(1.0, macroShadow, edgeWeight * uMacroShadowStrength * smoothstep(0.0, 2.0, shadowElev));
}
`;

