import * as THREE from 'three';
import { FACADE_BAY_STRIDE, FACADE_LIGHT_UNIFORMS, ROOM_EMISSION_GLSL, ROOM_OCCUPANCY_GLSL, WINDOW_BLUEPRINT } from '../../lighting/facadeLighting';
import { WINDOW_PANE_LIGHTING_GLSL } from '../../lighting/windowPaneLighting';
import { METRIC } from './types';

/**
 * Shared opaque PBR facade material for Art Deco parapet upper-wall quads.
 * UVs carry tier bay count/floor offset while world position resolves the same
 * cell/building seed and oriented room key used by interior-windows-art-deco.
 */
export function createAnalyticUpperFacadeMaterial(
  source: THREE.MeshStandardMaterial,
  trimColor: THREE.Color,
  spandrelColor: THREE.Color,
  citySeed: number,
  cellSize: number,
  sidewalkHeight: number,
): THREE.MeshStandardMaterial {
  const material = source.clone();
  material.name = 'art-deco-analytic-upper-wall';
  material.transparent = false;
  material.depthWrite = true;
  material.map = null;
  material.normalMap = null;
  material.roughnessMap = null;
  material.vertexColors = false;
  const sourceCompile = source.onBeforeCompile;
  material.onBeforeCompile = (shader, renderer) => {
    sourceCompile.call(source, shader, renderer);
    Object.assign(shader.uniforms, FACADE_LIGHT_UNIFORMS);
    shader.uniforms.uAnalyticCitySeed = { value: citySeed };
    shader.uniforms.uAnalyticTrimColor = { value: trimColor.clone() };
    shader.uniforms.uAnalyticSpandrelColor = { value: spandrelColor.clone() };
    shader.uniforms.uAnalyticCellSize = { value: cellSize };
    shader.uniforms.uAnalyticSidewalkHeight = { value: sidewalkHeight };
    shader.uniforms.uAnalyticBayWidth = { value: METRIC.bayWidth };
    shader.uniforms.uAnalyticFloorHeight = { value: METRIC.shaftFloorHeight };
    shader.uniforms.uAnalyticBaseHeight = { value: METRIC.baseFloorHeight };
    shader.uniforms.uAnalyticWindowWidthRatio = { value: WINDOW_BLUEPRINT['art-deco'].width / METRIC.bayWidth };
    shader.uniforms.uAnalyticWindowHeightRatio = { value: WINDOW_BLUEPRINT['art-deco'].height / METRIC.shaftFloorHeight };
    shader.uniforms.uAnalyticWindowCenterRatio = { value: WINDOW_BLUEPRINT['art-deco'].centerY / METRIC.shaftFloorHeight };
    shader.uniforms.uAnalyticUpperDetailNear = { value: 165.0 };
    shader.uniforms.uAnalyticUpperDetailFar = { value: 200.0 };
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', '#include <common>\nvarying vec3 vAnalyticWorldPosition;\nvarying vec2 vAnalyticUv;')
      .replace('#include <worldpos_vertex>', '#include <worldpos_vertex>\nvAnalyticWorldPosition = worldPosition.xyz;')
      .replace('#include <uv_vertex>', '#include <uv_vertex>\nvAnalyticUv = uv;');
    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', `#include <common>
varying vec3 vAnalyticWorldPosition;
varying vec2 vAnalyticUv;
uniform float uAnalyticCitySeed;
uniform vec3 uAnalyticTrimColor;
uniform vec3 uAnalyticSpandrelColor;
uniform float uAnalyticCellSize;
uniform float uAnalyticSidewalkHeight;
uniform float uAnalyticBayWidth;
uniform float uAnalyticFloorHeight;
uniform float uAnalyticBaseHeight;
uniform float uAnalyticWindowWidthRatio;
uniform float uAnalyticWindowHeightRatio;
uniform float uAnalyticWindowCenterRatio;
uniform float uAnalyticUpperDetailNear;
uniform float uAnalyticUpperDetailFar;
${ROOM_OCCUPANCY_GLSL}
${ROOM_EMISSION_GLSL}
${WINDOW_PANE_LIGHTING_GLSL}
uint analyticCellHash(int cx, int cz, uint salt) {
  uint h = uint(uAnalyticCitySeed);
  h = (h ^ uint(cx)) * 0x27d4eb2du;
  h = (h ^ uint(cz)) * 0x165667b1u;
  h = (h ^ salt) * 0x85ebca6bu;
  h ^= h >> 15u;
  h *= 0xc2b2ae35u;
  h ^= h >> 13u;
  return h;
}
vec4 analyticRoomKey(vec3 worldPos, vec3 worldNormal, vec2 uv) {
  int cx = int(floor(worldPos.x / uAnalyticCellSize + 0.5));
  int cz = int(floor(worldPos.z / uAnalyticCellSize + 0.5));
  uint h = analyticCellHash(cx, cz, 4u);
  uint seed = h >> 1u;
  if (h != 0u && (h & 1u) == 0u) seed -= 1u;
  float face = abs(worldNormal.z) >= abs(worldNormal.x)
    ? (worldNormal.z >= 0.0 ? 0.0 : 1.0)
    : (worldNormal.x >= 0.0 ? 2.0 : 3.0);
  float encoded = floor(uv.y);
  float bayCount = floor(encoded / 256.0);
  float floorIndex = mod(encoded, 256.0);
  float rawBay = floor(uv.x);
  float bayIndex = (face == 1.0 || face == 2.0) ? bayCount - 1.0 - rawBay : rawBay;
  bayIndex += face * ${FACADE_BAY_STRIDE}.0;
  return vec4(float(seed & 0x00ffffffu), floorIndex, bayIndex, float(seed >> 24u));
}
float analyticAa(float edge, float value) {
  float aa = max(fwidth(value), 0.0005);
  return smoothstep(edge - aa, edge + aa, value);
}
float analyticWindowMask(vec2 localPaneUv) {
  float left = analyticAa(0.0, localPaneUv.x);
  float right = 1.0 - analyticAa(1.0, localPaneUv.x);
  float bottom = analyticAa(0.0, localPaneUv.y);
  float top = 1.0 - analyticAa(1.0, localPaneUv.y);
  return left * right * bottom * top;
}`)
      .replace('#include <color_fragment>', `#include <color_fragment>
vec3 analyticN = normalize(vAnalyticWorldNormal);
vec4 analyticKey = analyticRoomKey(vAnalyticWorldPosition, analyticN, vAnalyticUv);
float bayUv = fract(vAnalyticUv.x);
float floorPhase = fract(vAnalyticUv.y);
vec2 paneUv = vec2(
  (bayUv - (1.0 - uAnalyticWindowWidthRatio) * 0.5) / uAnalyticWindowWidthRatio,
  (floorPhase - (uAnalyticWindowCenterRatio - uAnalyticWindowHeightRatio * 0.5)) / uAnalyticWindowHeightRatio
);
float pane = analyticWindowMask(paneUv);
float paneEdge = min(min(paneUv.x, 1.0 - paneUv.x), min(paneUv.y, 1.0 - paneUv.y));
vec2 paneFw = max(fwidth(paneUv), vec2(0.001));
vec3 analyticMullion = sharedWindowMullionLayer(paneUv, paneFw, 0.0);
float detailDist = length(vAnalyticWorldPosition.xz - cameraPosition.xz);
float detail = 1.0 - smoothstep(uAnalyticUpperDetailNear, uAnalyticUpperDetailFar, detailDist);
float blindHeight = facadeBlindHeight(analyticKey);
float blindMask = blindHeight > 0.001 ? step(1.0 - blindHeight, paneUv.y) : 0.0;
float roomLit = facadeRoomLit(analyticKey, 0.0);
float roomSeed = facadeRoomHash(analyticKey, 127u);
vec3 paneAlbedo = mix(vec3(0.035, 0.062, 0.090), vec3(0.085, 0.112, 0.135), 1.0 - uNightFactor);
vec3 roomDim = mix(vec3(0.055, 0.075, 0.095), vec3(0.007, 0.014, 0.023), uNightFactor);
vec3 blindTint = vec3(0.79, 0.74, 0.64) * mix(0.28, 0.012, uNightFactor);
vec3 roomLight = facadeRoomEmission(roomSeed, 0.0, blindMask > 0.5 ? blindTint : vec3(0.42, 0.37, 0.30));
vec3 roomBase = mix(roomDim, blindTint, blindMask);
vec3 glassReflection;
float glassFresnel;
float glassGlint;
vec3 V = normalize(cameraPosition - vAnalyticWorldPosition);
sharedWindowPaneReflection(analyticN, V, vAnalyticWorldPosition, uWindowStyleTint[0], uNightFactor,
  0.42, roomSeed, vec3(0.0, 1.0, 0.0), glassReflection, glassFresnel, glassGlint);
float reflectionMix = clamp(0.10 + glassFresnel * 0.42, 0.0, 0.58);
vec3 paneColor = mix(roomBase, glassReflection, reflectionMix);
paneColor += roomLight * roomLit * uNightFactor;
paneColor += vec3(glassGlint * 0.18);
float darkJamb = (1.0 - smoothstep(0.0, max(paneFw.x, paneFw.y) * 3.0, paneEdge)) * pane;
vec3 stoneColor = diffuseColor.rgb;
float floorEdge = min(floorPhase, 1.0 - floorPhase);
float beltMask = 1.0 - smoothstep(0.018, 0.042, floorEdge);
float bayEdge = min(bayUv, 1.0 - bayUv);
float pilasterMask = 1.0 - smoothstep(0.035, 0.090, bayEdge);
float spandrelTop = uAnalyticWindowCenterRatio - uAnalyticWindowHeightRatio * 0.5;
float spandrelMask = smoothstep(0.02, 0.11, floorPhase) * (1.0 - smoothstep(spandrelTop - 0.10, spandrelTop + 0.015, floorPhase));
// Recreate the removed continuous upper trim with narrow, anti-aliased analytic
// belts and full-height limestone pilasters. Preserve the palette's dark spandrel.
stoneColor = mix(stoneColor, uAnalyticSpandrelColor, spandrelMask * 0.72);
stoneColor = mix(stoneColor, uAnalyticTrimColor, beltMask * 0.48);
stoneColor = mix(stoneColor * 0.92, stoneColor * 1.08, pilasterMask);
float reliefEdge = exp(-bayEdge * 85.0) + exp(-floorEdge * 95.0);
stoneColor *= 1.0 - min(0.12, reliefEdge * 0.08) * (1.0 - pilasterMask * 0.55);
diffuseColor.rgb = mix(stoneColor, paneColor * (1.0 - darkJamb * 0.45), pane * detail);
diffuseColor.rgb = mix(diffuseColor.rgb, vec3(0.018, 0.024, 0.033), analyticMullion.x * pane * detail);`)
      .replace('#include <emissivemap_fragment>', `#include <emissivemap_fragment>
totalEmissiveRadiance += facadeRoomEmission(roomSeed, 0.0, vec3(0.42, 0.37, 0.30)) * pane * roomLit * uNightFactor * detail;`)
      .replace('#include <normal_fragment_maps>', `#include <normal_fragment_maps>
float analyticBevel = (abs(dFdx(pane)) + abs(dFdy(pane))) * detail;
normal = normalize(normal + vec3(analyticBevel * 0.08, analyticBevel * 0.04, 0.0));`);
  };
  material.customProgramCacheKey = () => 'art-deco-analytic-upper-wall-v2-room-parity';
  return material;
}

/** UV packing preserves tier bay count while keeping one shared material/program. */
export function createAnalyticUpperFacadeGeometry(bayCount: number, floorBase: number, floors: number): THREE.BufferGeometry {
  const geometry = new THREE.PlaneGeometry(1, 1);
  const uv = geometry.getAttribute('uv');
  for (let i = 0; i < uv.count; i++) {
    uv.setXY(i, uv.getX(i) * bayCount, bayCount * 256 + floorBase + uv.getY(i) * floors);
  }
  uv.needsUpdate = true;
  return geometry;
}
