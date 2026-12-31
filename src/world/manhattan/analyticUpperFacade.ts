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
    shader.uniforms.uAnalyticRoomDepth = { value: 1.5 };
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
uniform float uAnalyticRoomDepth;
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
}
vec3 analyticRoomBox(vec2 paneUv, vec3 rayDir, float roomSeed, float blindHeight) {
  // Closed-form slab intersection for the room behind a pane. X/Y are scaled
  // to the pane aspect ratio; Z is the finite room depth. No iterative POM.
  vec3 ro = vec3(paneUv * 2.0 - 1.0, 0.002);
  vec3 rd = normalize(vec3(rayDir.xy, max(rayDir.z, 0.015)));
  vec3 invRd = sign(rd) / max(abs(rd), vec3(0.0001));
  vec3 ta = (-vec3(1.0, 1.0, 0.0) - ro) * invRd;
  vec3 tb = ( vec3(1.0, 1.0, uAnalyticRoomDepth) - ro) * invRd;
  vec2 farXY = max(ta.xy, tb.xy);
  float tSide = min(farXY.x, farXY.y);
  float tBack = (uAnalyticRoomDepth - ro.z) / max(rd.z, 0.015);
  float tExit = min(tSide, tBack);
  vec3 hit = ro + rd * max(tExit, 0.0);
  float sideWall = float(tSide < tBack);
  float sideX = float(farXY.x < farXY.y);
  float faceShade = sideWall > 0.5 ? (sideX > 0.5 ? 0.66 : 0.78) : 1.0;
  float roomVariation = 0.82 + 0.18 * facadeRoomHash(vec4(roomSeed, floor(hit.y * 8.0), floor(hit.x * 8.0), 0.0), 41u);
  // Match the near-black ambient room fill in the real parallax shader; the
  // only bright night contribution is the shared deterministic room emission.
  vec3 wall = vec3(0.030, 0.038, 0.050) * faceShade * roomVariation;
  vec3 ceiling = vec3(0.052, 0.056, 0.060) * roomVariation;
  vec3 floor = vec3(0.016, 0.019, 0.023) * roomVariation;
  float deskTop = (1.0 - smoothstep(0.0, 0.028, abs(hit.y + 0.54))) *
    (1.0 - smoothstep(0.18, 0.24, abs(hit.x)));
  float cabinet = (1.0 - smoothstep(0.0, 0.035, abs(hit.x + 0.48))) *
    (1.0 - smoothstep(0.16, 0.22, abs(hit.y + 0.18)));
  vec3 desk = vec3(0.064, 0.040, 0.022) * deskTop;
  vec3 furniture = vec3(0.036, 0.041, 0.048) * cabinet;
  vec3 room = wall;
  room = mix(room, ceiling, float(hit.y > 0.56) * (1.0 - sideWall));
  room = mix(room, floor, float(hit.y < -0.64) * (1.0 - sideWall));
  room = mix(room, room + desk + furniture, float(tBack <= tSide));
  float slats = 0.5 + 0.5 * sin(paneUv.y * 28.0 * 6.2831853);
  vec3 blind = vec3(0.46, 0.40, 0.31) * (0.34 + 0.12 * slats);
  float blindMask = smoothstep(1.0 - blindHeight - 0.015, 1.0 - blindHeight + 0.015, paneUv.y);
  return mix(room, blind, blindMask);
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
vec2 paneOutside = max(max(-paneUv, paneUv - 1.0), vec2(0.0));
float analyticWindowFrame = (1.0 - pane) * (1.0 - smoothstep(0.0, 0.040, length(paneOutside)));
vec2 paneFw = max(fwidth(paneUv), vec2(0.001));
vec3 analyticMullion = sharedWindowMullionLayer(paneUv, paneFw, 0.0);
float detailDist = length(vAnalyticWorldPosition.xz - cameraPosition.xz);
float detail = 1.0 - smoothstep(uAnalyticUpperDetailNear, uAnalyticUpperDetailFar, detailDist);
float blindHeight = facadeBlindHeight(analyticKey);
float blindMask = blindHeight > 0.001 ? smoothstep(1.0 - blindHeight - 0.015, 1.0 - blindHeight + 0.015, paneUv.y) : 0.0;
float roomLit = facadeRoomLit(analyticKey, 0.0);
float roomSeed = facadeRoomHash(analyticKey, 127u);
vec3 V = normalize(cameraPosition - vAnalyticWorldPosition);
vec3 tangent = normalize(cross(vec3(0.0, 1.0, 0.0), analyticN));
vec3 roomRay = vec3(dot(-V, tangent) * uAnalyticRoomDepth / max(uAnalyticWindowWidthRatio * uAnalyticBayWidth, 0.1),
  dot(-V, vec3(0.0, 1.0, 0.0)) * uAnalyticRoomDepth / max(uAnalyticWindowHeightRatio * uAnalyticFloorHeight, 0.1),
  dot(V, analyticN));
vec3 roomBase = analyticRoomBox(clamp(paneUv, 0.001, 0.999), roomRay, roomSeed, blindHeight);
vec3 roomLight = facadeRoomEmission(roomSeed, 0.0, blindMask > 0.5 ? vec3(0.52, 0.45, 0.34) : vec3(0.42, 0.37, 0.30));
vec3 glassReflection;
float glassFresnel;
float glassGlint;
sharedWindowPaneReflection(analyticN, V, vAnalyticWorldPosition, uAnFogColor, uNightFactor,
  0.42, roomSeed, vec3(0.0, 1.0, 0.0), glassReflection, glassFresnel, glassGlint);
float reflectionMix = clamp(0.08 + glassFresnel * 0.50, 0.0, 0.62);
vec3 paneColor = mix(roomBase, glassReflection, reflectionMix);
paneColor += roomLight * roomLit * uNightFactor;
paneColor += vec3(glassGlint * 0.18);
float paneWidthM = uAnalyticWindowWidthRatio * uAnalyticBayWidth;
float paneHeightM = uAnalyticWindowHeightRatio * uAnalyticFloorHeight;
vec2 edgeMeters = min(paneUv, 1.0 - paneUv) * vec2(paneWidthM, paneHeightM);
float edgeDistanceM = min(edgeMeters.x, edgeMeters.y);
float bevelBand = 1.0 - smoothstep(0.015, 0.040, edgeDistanceM);
float cavityAO = exp(-max(edgeDistanceM, 0.0) * 18.0) * 0.34;
float edgeGlint = bevelBand * (0.16 + 0.24 * max(dot(analyticN, normalize(vec3(0.35, 0.75, 0.55))), 0.0));
float darkJamb = (1.0 - smoothstep(0.0, 0.055, edgeDistanceM)) * pane;
paneColor *= 1.0 - cavityAO * detail;
paneColor += vec3(edgeGlint) * detail;
paneColor = mix(paneColor, vec3(0.014, 0.019, 0.026), analyticMullion.x * detail);
vec3 stoneColor = diffuseColor.rgb;
float floorEdge = min(floorPhase, 1.0 - floorPhase);
float beltMask = 1.0 - smoothstep(0.085, 0.145, floorEdge);
float bayEdge = min(bayUv, 1.0 - bayUv);
float pilasterMask = 1.0 - smoothstep(0.070, 0.135, bayEdge);
float pilasterGroove = 1.0 - smoothstep(0.0, 0.018, abs(bayEdge - 0.135));
float pilasterRib = 1.0 - smoothstep(0.0, 0.020, abs(bayEdge - 0.075));
float spandrelTop = uAnalyticWindowCenterRatio - uAnalyticWindowHeightRatio * 0.5;
float spandrelMask = smoothstep(0.02, 0.11, floorPhase) * (1.0 - smoothstep(spandrelTop - 0.10, spandrelTop + 0.015, floorPhase));
// Recreate the removed continuous upper trim with anti-aliased belt courses,
// full-height pilasters, chamfer glints and a cavity shadow around each reveal.
stoneColor = mix(stoneColor, uAnalyticSpandrelColor, spandrelMask * 0.82 * detail);
stoneColor = mix(stoneColor, uAnalyticTrimColor, beltMask * 0.68 * detail);
stoneColor *= 1.0 - pilasterMask * 0.19 * detail - pilasterGroove * 0.18 * detail + pilasterRib * 0.28 * detail;
float reliefEdge = exp(-bayEdge * 85.0) + exp(-floorEdge * 95.0);
float reliefAO = 1.0 - min(0.20, reliefEdge * 0.13);
stoneColor *= mix(1.0, reliefAO, detail);
float outsideReveal = smoothstep(-0.035, -0.004, min(min(paneUv.x, 1.0 - paneUv.x) * paneWidthM,
  min(paneUv.y, 1.0 - paneUv.y) * paneHeightM));
stoneColor *= 1.0 - outsideReveal * 0.12 * detail;
diffuseColor.rgb = mix(diffuseColor.rgb, stoneColor, detail);
diffuseColor.rgb = mix(diffuseColor.rgb, uAnalyticTrimColor * 0.92, analyticWindowFrame * detail);
diffuseColor.rgb = mix(diffuseColor.rgb, paneColor * (1.0 - darkJamb * 0.45), pane * detail);`)
      .replace('#include <emissivemap_fragment>', `#include <emissivemap_fragment>
totalEmissiveRadiance += facadeRoomEmission(roomSeed, 0.0, vec3(0.42, 0.37, 0.30)) * pane * roomLit * uNightFactor * detail;`)
      // Real interior-windows are a direct linear shader composite, not a PBR
      // albedo re-lit by the MeshStandardMaterial sun/hemi stack. Override only
      // the analytic panes at the opaque stage; masonry remains exact PBR.
      .replace('#include <opaque_fragment>', `
if (pane > 0.0 && detail > 0.0) outgoingLight = mix(outgoingLight, paneColor, pane * detail);
#include <opaque_fragment>`)
      .replace('#include <normal_fragment_maps>', `#include <normal_fragment_maps>
float edgeX = min(paneUv.x, 1.0 - paneUv.x) * paneWidthM;
float edgeY = min(paneUv.y, 1.0 - paneUv.y) * paneHeightM;
float bevelX = (1.0 - smoothstep(0.0, 0.04, edgeX)) * sign(paneUv.x - 0.5);
float bevelY = (1.0 - smoothstep(0.0, 0.04, edgeY)) * sign(paneUv.y - 0.5);
vec3 bevelWorldN = normalize(analyticN + tangent * bevelX * 0.32 + vec3(0.0, 1.0, 0.0) * bevelY * 0.28);
vec3 bevelViewN = normalize(mat3(viewMatrix) * bevelWorldN);
normal = normalize(mix(normal, bevelViewN, pane * detail));`);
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
