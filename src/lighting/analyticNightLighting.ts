import * as THREE from 'three';
import { CITY_CONFIG } from '../config/cityConfig';
import { GAMEPLAY_CAMERA_UNIFORMS } from '../camera/gameplayCameraUniforms';
import { ATMOSPHERE_FOG_GLSL, ATMOSPHERE_UNIFORMS, CITY_CLOUD_SHADOW_GLSL } from './atmosphere';
import { CROWN_UPLIGHT_GLSL, FACADE_LIGHT_UNIFORMS, updateFacadeLightUniforms } from './facadeLighting';
import { HORIZON_SHADOW_GLSL, HORIZON_SHADOW_UNIFORMS } from './horizonShadow';
import { HERO_SHADOW_GLSL, HERO_SHADOW_UNIFORMS } from './heroVehicleShadow';
import { BAYER_4X4_GLSL, CHUNK_FADE_GLSL } from '../utils/spatialHash';
import { CHUNK_SLOT_VEC4_COUNT, MAX_CHUNK_SLOTS } from '../world/chunkLifecycle';
import {
  SMALL_PROP_FADE_INNER_M,
  SMALL_PROP_FADE_OUTER_M,
  TREE_OUTER_FADE_INNER_M,
  TREE_OUTER_FADE_OUTER_M,
} from '../world/lodTransitions';

/**
 * Shared chunk visibility uniform array (`vec4[64]` packing 256 chunk slots)
 * for two-phase "Stage Hidden, Commit Atomically" rendering with zero shader variants
 * and zero fragment `discard`.
 * Slot 0 is permanently 1.0 (always visible) for non-pooled meshes.
 */
const initialSlotVec4s: THREE.Vector4[] = Array.from(
  { length: CHUNK_SLOT_VEC4_COUNT },
  () => new THREE.Vector4(1, 1, 1, 1),
);
const initialFrustumVec4s: THREE.Vector4[] = Array.from(
  { length: CHUNK_SLOT_VEC4_COUNT },
  () => new THREE.Vector4(1, 1, 1, 1),
);
const initialDetailFadeVec4s: THREE.Vector4[] = Array.from(
  { length: CHUNK_SLOT_VEC4_COUNT },
  () => new THREE.Vector4(1, 1, 1, 1),
);

export const CHUNK_VISIBILITY_UNIFORMS = {
  uChunkSlotVisible: { value: initialSlotVec4s },
  uChunkSlotFrustumVisible: { value: initialFrustumVec4s },
  uChunkDetailFade: { value: initialDetailFadeVec4s },
  uPostSwapRampStart: { value: CITY_CONFIG.streaming.chunkLoadRadius },
  uPostSwapRampWidth: { value: 45.0 },
};

function setSlotScalar(values: THREE.Vector4[], slotId: number, scalar: number): void {
  if (slotId <= 0 || slotId >= MAX_CHUNK_SLOTS) return;
  const vecIdx = slotId >> 2;
  const comp = slotId & 3;
  const v = values[vecIdx];
  if (comp === 0) v.x = scalar;
  else if (comp === 1) v.y = scalar;
  else if (comp === 2) v.z = scalar;
  else v.w = scalar;
}

export function setChunkDetailFade(slotId: number, alpha: number): void {
  setSlotScalar(
    CHUNK_VISIBILITY_UNIFORMS.uChunkDetailFade.value,
    slotId,
    Math.max(0, Math.min(1, alpha)),
  );
}

export function getChunkDetailFade(slotId: number): number {
  if (slotId <= 0 || slotId >= MAX_CHUNK_SLOTS) return 1.0;
  const v = CHUNK_VISIBILITY_UNIFORMS.uChunkDetailFade.value[slotId >> 2];
  const comp = slotId & 3;
  return comp === 0 ? v.x : comp === 1 ? v.y : comp === 2 ? v.z : v.w;
}

function setSlotFlag(values: THREE.Vector4[], slotId: number, visible: boolean): void {
  if (slotId <= 0 || slotId >= MAX_CHUNK_SLOTS) return;
  const vecIdx = slotId >> 2;
  const comp = slotId & 3;
  const v = values[vecIdx];
  const val = visible ? 1.0 : 0.0;
  if (comp === 0) v.x = val;
  else if (comp === 1) v.y = val;
  else if (comp === 2) v.z = val;
  else v.w = val;
}

export function setChunkSlotVisible(slotId: number, visible: boolean): void {
  setSlotFlag(CHUNK_VISIBILITY_UNIFORMS.uChunkSlotVisible.value, slotId, visible);
  // A freshly committed/recycled slot must not inherit the previous occupant's
  // frustum state. updateFrustum() applies the current camera result afterward.
  setSlotFlag(CHUNK_VISIBILITY_UNIFORMS.uChunkSlotFrustumVisible.value, slotId, visible);
}

export function setChunkSlotFrustumVisible(slotId: number, visible: boolean): void {
  setSlotFlag(CHUNK_VISIBILITY_UNIFORMS.uChunkSlotFrustumVisible.value, slotId, visible);
}

export function resetAllChunkSlotVisibility(visible = true): void {
  const val = visible ? 1.0 : 0.0;
  const arr = CHUNK_VISIBILITY_UNIFORMS.uChunkSlotVisible.value;
  const frustumArr = CHUNK_VISIBILITY_UNIFORMS.uChunkSlotFrustumVisible.value;
  const detailArr = CHUNK_VISIBILITY_UNIFORMS.uChunkDetailFade.value;
  for (let i = 0; i < arr.length; i++) {
    arr[i].set(val, val, val, val);
    frustumArr[i].set(val, val, val, val);
    detailArr[i].set(1, 1, 1, 1);
  }
  // Slot 0 is permanently always visible for non-pooled meshes.
  arr[0].x = 1.0;
}

const DEPTH_VERTEX_PARS = /* glsl */ `
  attribute float aChunkSlot;
  uniform vec4 uChunkSlotVisible[${CHUNK_SLOT_VEC4_COUNT}];
`;

const DEPTH_VERTEX_BODY = /* glsl */ `
  {
    int anSlot = int( aChunkSlot + 0.5 );
    if ( anSlot > 0 && anSlot < ${MAX_CHUNK_SLOTS} ) {
      int anVecIdx = anSlot / 4;
      int anComp = anSlot - anVecIdx * 4;
      vec4 anVisVec = uChunkSlotVisible[anVecIdx];
      float anVis = anComp == 0 ? anVisVec.x : ( anComp == 1 ? anVisVec.y : ( anComp == 2 ? anVisVec.z : anVisVec.w ) );
      if ( anVis < 0.5 ) {
        gl_Position = vec4( 2.0, 2.0, 2.0, 1.0 );
        return;
      }
    }
  }
  #include <project_vertex>
`;

let sharedChunkVisibilityDepthMaterial: THREE.MeshDepthMaterial | null = null;

/**
 * Shared shadow-pass depth material for pooled city shadow casters.
 * Strictly gates on `uChunkSlotVisible` (upload/commit state) and NEVER reads
 * `uChunkSlotFrustumVisible` so behind-camera buildings always cast shadows.
 */
export function getChunkVisibilityDepthMaterial(): THREE.MeshDepthMaterial {
  if (sharedChunkVisibilityDepthMaterial) return sharedChunkVisibilityDepthMaterial;
  const mat = new THREE.MeshDepthMaterial({
    depthPacking: THREE.RGBADepthPacking,
  });
  mat.name = 'chunk-visibility-depth';
  mat.onBeforeCompile = (shader) => {
    shader.uniforms.uChunkSlotVisible = CHUNK_VISIBILITY_UNIFORMS.uChunkSlotVisible;
    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', `#include <common>\n${DEPTH_VERTEX_PARS}`)
      .replace('#include <project_vertex>', DEPTH_VERTEX_BODY);
  };
  mat.customProgramCacheKey = () => 'chunk-visibility-depth-v1';
  mat.userData.chunkDepthSource = `${DEPTH_VERTEX_PARS}\n${DEPTH_VERTEX_BODY}`;
  sharedChunkVisibilityDepthMaterial = mat;
  return mat;
}

/**
 * Shared live uniform block for zero-cost C1-continuous analytic Manhattan Blue-Hour lighting
 * and smooth alpha distance dissolve for facade/street attachments.
 */
export const ANALYTIC_NIGHT_UNIFORMS = {
  uNightFactor: { value: 0.0 },
  uStreetLightIntensity: { value: CITY_CONFIG.streetscape.streetLightIntensity },
  uAvenueGlowIntensity: { value: CITY_CONFIG.streetscape.avenueGlowIntensity },
  uAnalyticEffectiveStreet: {
    value:
      CITY_CONFIG.streetscape.streetLightIntensity *
      (0.45 + 0.55 * CITY_CONFIG.streetscape.avenueGlowIntensity),
  },
  uStorefrontSpillIntensity: { value: CITY_CONFIG.streetscape.storefrontSpillIntensity },
  uUpperFacadeBrightness: { value: CITY_CONFIG.lighting.upperFacadeBrightness },
  uDetailFadeNear: { value: CITY_CONFIG.streaming.detailFadeNear },
  uDetailFadeFar: { value: CITY_CONFIG.streaming.detailFadeFar },
  uDetailFadeBrightnessFloor: { value: CITY_CONFIG.streaming.detailFadeBrightnessFloor },
  uSmoothDetailDither: { value: CITY_CONFIG.streaming.smoothDetailDither ? 1.0 : 0.0 },
  uAnalyticalMasonryRelief: { value: CITY_CONFIG.streaming.analyticalMasonryRelief ? 1.0 : 0.0 },
  uVertexGeoMorphEnabled: { value: CITY_CONFIG.streaming.vertexGeoMorphEnabled ? 1.0 : 0.0 },
  uRigidLodFade: { value: CITY_CONFIG.streaming.lodFadeMode === 'aaa-rigid' ? 1.0 : 0.0 },
  uFogColor: { value: new THREE.Color(CITY_CONFIG.fogSync.fogColor) },
  uFogStart: { value: CITY_CONFIG.horizon.fogStart },
  uFogDensity: { value: CITY_CONFIG.horizon.fogDensity },
  uHeightFogFalloff: { value: CITY_CONFIG.horizon.heightFogFalloff },
  uMaxMidFogOpacity: { value: CITY_CONFIG.horizon.maxMidFogOpacity },
  uHorizonRadius: { value: CITY_CONFIG.horizon.horizonRadius },
  uOuterHorizonFadeStart: { value: CITY_CONFIG.horizon.outerHorizonFadeStart },
  uOuterHorizonFadeEnd: { value: CITY_CONFIG.horizon.outerHorizonFadeEnd },
  uMasonryWeathering: { value: CITY_CONFIG.materials.masonryWeathering },
  uBakedVertexAoStrength: { value: CITY_CONFIG.materials.bakedVertexAO ? 1.0 : 0.0 },
  uRooftopWeathering: { value: CITY_CONFIG.horizon.rooftopWeathering },
  uHeightFogEnabled: { value: CITY_CONFIG.fogSync.enabled && !CITY_CONFIG.diagnostics.seamCalibrationMode ? 1.0 : 0.0 },
  uSeamCalibration: { value: CITY_CONFIG.diagnostics.seamCalibrationMode ? 1 : 0 },
  uBlockPitch: { value: 38.0 },
  uBuildingHalf: { value: 12.0 },
  uStreetLightColor: { value: new THREE.Color('#ffd996') }, // Golden-white NYC avenue river glow
  uStorefrontColor: { value: new THREE.Color('#ffd699') },
  uCanyonBounceIntensity: { value: CITY_CONFIG.streetscape.canyonBounceIntensity },
  uCanyonBounceColor: { value: new THREE.Color(CITY_CONFIG.streetscape.canyonBounceColor) },
  uRoadGrimeStrength: { value: CITY_CONFIG.streetscape.roadGrimeStrength },
  uAmbientShadowFloor: { value: CITY_CONFIG.streetscape.ambientShadowFloor },
  uStorefrontSidewalkSpill: { value: CITY_CONFIG.streetscape.storefrontSidewalkSpill },
};

export const SHADOW_FADE_UNIFORMS = {
  uShadowCenter: { value: new THREE.Vector3() },
  uShadowFadeStart: { value: CITY_CONFIG.lighting.shadowFadeStart },
  uShadowFadeEnd: { value: CITY_CONFIG.lighting.shadowFadeEnd },
};

/**
 * Shared live uniforms for the alpha-card street trees and their distant
 * silhouette impostor (updated from `CITY_CONFIG.trees` with zero rebuilds).
 */
export const TREE_FOLIAGE_UNIFORMS = {
  uTreeImpostorDistance: { value: CITY_CONFIG.trees.impostorDistance },
  uTreeImpostorTransition: { value: CITY_CONFIG.trees.impostorTransition },
  uTreeImpostorEnabled: { value: CITY_CONFIG.trees.impostorEnabled ? 1.0 : 0.0 },
  uTreeLeafTint: { value: new THREE.Color(CITY_CONFIG.trees.leafTint) },
  uTreeLeafBrightness: { value: CITY_CONFIG.trees.leafBrightness },
};

/**
 * Shared live uniforms driving zero-cost GPU tree canopy sway and subtle
 * streetlamp ballast flicker inside existing city materials (0 extra draw calls / programs).
 */
export const ENV_MOTION_UNIFORMS = {
  uEnvTime: { value: 0 },
  uEnvWindStrength: { value: CITY_CONFIG.environmentMotion.windStrength },
  uEnvWindDir: { value: new THREE.Vector2(Math.cos((CITY_CONFIG.environmentMotion.windDirectionDeg * Math.PI) / 180), Math.sin((CITY_CONFIG.environmentMotion.windDirectionDeg * Math.PI) / 180)) },
  uEnvTreeSwayEnabled: { value: CITY_CONFIG.environmentMotion.enabled && CITY_CONFIG.environmentMotion.treeSwayEnabled ? 1.0 : 0.0 },
  uEnvFlickerEnabled: { value: CITY_CONFIG.environmentMotion.enabled && CITY_CONFIG.environmentMotion.lightFlickerEnabled ? 1.0 : 0.0 },
  uEnvFlickerStrength: { value: CITY_CONFIG.environmentMotion.flickerStrength },
  uEnvSimMidRadius: { value: CITY_CONFIG.environmentMotion.bubble.midRadiusM },
  uEnvSimFarRadius: { value: CITY_CONFIG.environmentMotion.bubble.farRadiusM },
};

export function updateEnvMotionUniforms(elapsedSec: number): void {
  const cfg = CITY_CONFIG.environmentMotion;
  const rad = (cfg.windDirectionDeg * Math.PI) / 180;
  ENV_MOTION_UNIFORMS.uEnvTime.value = elapsedSec;
  ENV_MOTION_UNIFORMS.uEnvWindStrength.value = cfg.enabled ? cfg.windStrength : 0.0;
  ENV_MOTION_UNIFORMS.uEnvWindDir.value.set(Math.cos(rad), Math.sin(rad));
  ENV_MOTION_UNIFORMS.uEnvTreeSwayEnabled.value = cfg.enabled && cfg.treeSwayEnabled ? 1.0 : 0.0;
  ENV_MOTION_UNIFORMS.uEnvFlickerEnabled.value = cfg.enabled && cfg.lightFlickerEnabled ? 1.0 : 0.0;
  ENV_MOTION_UNIFORMS.uEnvFlickerStrength.value = cfg.flickerStrength;
  ENV_MOTION_UNIFORMS.uEnvSimMidRadius.value = cfg.bubble.midRadiusM;
  ENV_MOTION_UNIFORMS.uEnvSimFarRadius.value = cfg.bubble.farRadiusM;
}

/**
 * Shared nightFactor curve (`1.0` at Dusk/Night sunIntensity <= 0.67, `0.0` in daytime >= 1.05).
 */
export function computeNightFactor(): number {
  return Math.max(0, Math.min(1, (1.05 - CITY_CONFIG.lighting.sunIntensity) / 0.38));
}

export interface AnalyticNightInjectOptions {
  /** Multiplier for streetlamp diffuse/specular response (default 1.0). */
  streetScale?: number;
  /** Multiplier for ground-floor storefront spill response (default 1.0). */
  storefrontScale?: number;
  /** Enables upper-skyscraper twilight readability & architectural crown uplighting. */
  isBuildingFacade?: boolean;
  /** Enables shared uplighting on the ornamental crown pieces. */
  illuminatedCrown?: boolean;
  /** Enables the opaque distance fade (detailFadeNear -> detailFadeFar). */
  distanceFade?: boolean;
  /** Scene-linear surface color hidden detail should converge toward while fading. */
  distanceFadeColor?: THREE.Color;
  /** Tiny props collapse cleanly in the vertex shader instead of paying fragment discard. */
  distanceShrink?: boolean;
  /** Enables continuous vertex-shader extrusion morph (detailFadeFar -> detailFadeNear) for 3D trim. */
  vertexMorph?: boolean;
  /** Enables per-instance aChunkFade IGN dither-in (only on transitioning chunks to preserve Early-Z). */
  chunkFade?: boolean;
  /** Enables street-tree per-instance distance LOD (detail cards vs crossed-plane impostor) and leaf tint. */
  treeFoliage?: boolean;
  /** Energy-conserving emissive distance taper (70-130m) for thin streetlamp lenses to prevent sub-pixel blinking. */
  lampLensTaper?: boolean;
}

/**
 * Updates shared analytic night lighting & LOD dither uniforms from CITY_CONFIG with zero rebuilds.
 */
export function updateAnalyticNightUniforms(): void {
  const enabled =
    CITY_CONFIG.lighting.enabled &&
    CITY_CONFIG.streetscape.enabled &&
    CITY_CONFIG.streetscape.analyticNightLighting;
  const nightFactor = enabled ? computeNightFactor() : 0.0;

  ANALYTIC_NIGHT_UNIFORMS.uNightFactor.value = nightFactor;
  updateFacadeLightUniforms(nightFactor);
  ANALYTIC_NIGHT_UNIFORMS.uStreetLightIntensity.value =
    CITY_CONFIG.streetscape.streetLightIntensity;
  ANALYTIC_NIGHT_UNIFORMS.uAvenueGlowIntensity.value =
    CITY_CONFIG.streetscape.avenueGlowIntensity;
  ANALYTIC_NIGHT_UNIFORMS.uAnalyticEffectiveStreet.value =
    CITY_CONFIG.streetscape.streetLightIntensity *
    (0.45 + 0.55 * CITY_CONFIG.streetscape.avenueGlowIntensity);
  ANALYTIC_NIGHT_UNIFORMS.uStorefrontSpillIntensity.value =
    CITY_CONFIG.streetscape.storefrontSpillIntensity;
  ANALYTIC_NIGHT_UNIFORMS.uCanyonBounceIntensity.value =
    CITY_CONFIG.streetscape.canyonBounceIntensity;
  ANALYTIC_NIGHT_UNIFORMS.uCanyonBounceColor.value.set(
    CITY_CONFIG.streetscape.canyonBounceColor,
  );
  ANALYTIC_NIGHT_UNIFORMS.uRoadGrimeStrength.value =
    CITY_CONFIG.streetscape.roadGrimeStrength;
  ANALYTIC_NIGHT_UNIFORMS.uAmbientShadowFloor.value =
    CITY_CONFIG.streetscape.ambientShadowFloor;
  ANALYTIC_NIGHT_UNIFORMS.uStorefrontSidewalkSpill.value =
    CITY_CONFIG.streetscape.storefrontSidewalkSpill;
  ANALYTIC_NIGHT_UNIFORMS.uUpperFacadeBrightness.value =
    CITY_CONFIG.lighting.upperFacadeBrightness;
  ANALYTIC_NIGHT_UNIFORMS.uDetailFadeNear.value = CITY_CONFIG.streaming.detailFadeNear;
  ANALYTIC_NIGHT_UNIFORMS.uDetailFadeFar.value = Math.max(
    CITY_CONFIG.streaming.detailFadeNear + 5,
    CITY_CONFIG.streaming.detailFadeFar,
  );
  ANALYTIC_NIGHT_UNIFORMS.uDetailFadeBrightnessFloor.value = THREE.MathUtils.clamp(
    CITY_CONFIG.streaming.detailFadeBrightnessFloor,
    0.0,
    1.0,
  );
  ANALYTIC_NIGHT_UNIFORMS.uSmoothDetailDither.value = CITY_CONFIG.streaming.smoothDetailDither
    ? 1.0
    : 0.0;
  ANALYTIC_NIGHT_UNIFORMS.uAnalyticalMasonryRelief.value = CITY_CONFIG.streaming
    .analyticalMasonryRelief
    ? 1.0
    : 0.0;
  ANALYTIC_NIGHT_UNIFORMS.uVertexGeoMorphEnabled.value = CITY_CONFIG.streaming
    .vertexGeoMorphEnabled
    ? 1.0
    : 0.0;
  ANALYTIC_NIGHT_UNIFORMS.uRigidLodFade.value = CITY_CONFIG.streaming.lodFadeMode === 'aaa-rigid'
    ? 1.0
    : 0.0;
  ANALYTIC_NIGHT_UNIFORMS.uFogColor.value.set(
    CITY_CONFIG.fogSync.enabled ? CITY_CONFIG.fogSync.fogColor : CITY_CONFIG.skyDome.horizonColor,
  );
  ANALYTIC_NIGHT_UNIFORMS.uFogStart.value = Math.max(0, CITY_CONFIG.horizon.fogStart);
  ANALYTIC_NIGHT_UNIFORMS.uFogDensity.value = CITY_CONFIG.horizon.fogDensity;
  ANALYTIC_NIGHT_UNIFORMS.uHeightFogFalloff.value = CITY_CONFIG.horizon.heightFogFalloff;
  ANALYTIC_NIGHT_UNIFORMS.uMaxMidFogOpacity.value = CITY_CONFIG.horizon.maxMidFogOpacity;
  ANALYTIC_NIGHT_UNIFORMS.uHorizonRadius.value = CITY_CONFIG.horizon.horizonRadius;
  const outerStart = Math.max(100, CITY_CONFIG.horizon.outerHorizonFadeStart);
  const outerEnd = Math.max(outerStart + 50, CITY_CONFIG.horizon.outerHorizonFadeEnd);
  ANALYTIC_NIGHT_UNIFORMS.uOuterHorizonFadeStart.value = outerStart;
  ANALYTIC_NIGHT_UNIFORMS.uOuterHorizonFadeEnd.value = outerEnd;
  ANALYTIC_NIGHT_UNIFORMS.uMasonryWeathering.value = CITY_CONFIG.materials.masonryWeathering;
  ANALYTIC_NIGHT_UNIFORMS.uBakedVertexAoStrength.value = CITY_CONFIG.materials.bakedVertexAO ? 1.0 : 0.0;
  ANALYTIC_NIGHT_UNIFORMS.uRooftopWeathering.value = CITY_CONFIG.horizon.rooftopWeathering;
  ANALYTIC_NIGHT_UNIFORMS.uHeightFogEnabled.value = CITY_CONFIG.fogSync.enabled && !CITY_CONFIG.diagnostics.seamCalibrationMode ? 1.0 : 0.0;
  ANALYTIC_NIGHT_UNIFORMS.uSeamCalibration.value = CITY_CONFIG.diagnostics.seamCalibrationMode ? 1 : 0;
  CHUNK_VISIBILITY_UNIFORMS.uPostSwapRampStart.value = CITY_CONFIG.streaming.chunkLoadRadius;
  TREE_FOLIAGE_UNIFORMS.uTreeImpostorDistance.value = Math.max(5, CITY_CONFIG.trees.impostorDistance);
  TREE_FOLIAGE_UNIFORMS.uTreeImpostorTransition.value = Math.max(0, CITY_CONFIG.trees.impostorTransition);
  TREE_FOLIAGE_UNIFORMS.uTreeImpostorEnabled.value = CITY_CONFIG.trees.impostorEnabled ? 1.0 : 0.0;
  TREE_FOLIAGE_UNIFORMS.uTreeLeafTint.value.set(CITY_CONFIG.trees.leafTint);
  TREE_FOLIAGE_UNIFORMS.uTreeLeafBrightness.value = Math.max(0, CITY_CONFIG.trees.leafBrightness);
}

const VERTEX_PARS = /* glsl */ `
  attribute float aChunkSlot;
  uniform vec4 uChunkSlotVisible[${CHUNK_SLOT_VEC4_COUNT}];
  uniform vec4 uChunkSlotFrustumVisible[${CHUNK_SLOT_VEC4_COUNT}];
  uniform vec4 uChunkDetailFade[${CHUNK_SLOT_VEC4_COUNT}];
  uniform float uDetailFadeNear;
  uniform float uDetailFadeFar;
  uniform float uPostSwapRampStart;
  uniform float uPostSwapRampWidth;
  uniform float uVertexGeoMorphEnabled;
  uniform float uRigidLodFade;
  uniform float uAnalyticVertexMorph;
  uniform vec3 uGameplayCameraPos;
  varying vec3 vAnalyticWorldPos;
  varying vec3 vAnalyticWorldNormal;
  varying float vAnalyticFogDepth;
  varying float vDetailArrival;
`;

const DISTANCE_SHRINK_VERTEX = /* glsl */ `
  {
    if ( uRigidLodFade < 0.5 ) {
      vec3 anShrinkOrigin;
      #ifdef USE_INSTANCING
        anShrinkOrigin = ( modelMatrix * vec4( instanceMatrix[3].xyz, 1.0 ) ).xyz;
      #else
        anShrinkOrigin = ( modelMatrix * vec4( 0.0, 0.0, 0.0, 1.0 ) ).xyz;
      #endif
      float anShrinkDist = length( anShrinkOrigin - uGameplayCameraPos );
      float anShrink = 1.0 - smoothstep( ${SMALL_PROP_FADE_INNER_M.toFixed(1)}, ${SMALL_PROP_FADE_OUTER_M.toFixed(1)}, anShrinkDist );
      float anPropPostRamp = 1.0 - smoothstep( max( 0.0, uPostSwapRampStart - uPostSwapRampWidth ), uPostSwapRampStart, anShrinkDist );
      transformed *= anShrink;
      transformed.y *= anPropPostRamp;
    }
  }
`;

const VERTEX_BODY = /* glsl */ `
  {
    vDetailArrival = 1.0;
    int anSlot = int( aChunkSlot + 0.5 );
    if ( anSlot > 0 && anSlot < ${MAX_CHUNK_SLOTS} ) {
      int anVecIdx = anSlot / 4;
      int anComp = anSlot - anVecIdx * 4;
      vec4 anVisVec = uChunkSlotVisible[anVecIdx];
      float anVis = anComp == 0 ? anVisVec.x : ( anComp == 1 ? anVisVec.y : ( anComp == 2 ? anVisVec.z : anVisVec.w ) );
      if ( anVis < 0.5 ) {
        gl_Position = vec4( 2.0, 2.0, 2.0, 1.0 );
        return;
      }
      vec4 anFrustumVec = uChunkSlotFrustumVisible[anVecIdx];
      float anFrustumVis = anComp == 0 ? anFrustumVec.x : ( anComp == 1 ? anFrustumVec.y : ( anComp == 2 ? anFrustumVec.z : anFrustumVec.w ) );
      if ( anFrustumVis < 0.5 ) {
        gl_Position = vec4( 2.0, 2.0, 2.0, 1.0 );
        return;
      }
      vec4 anDetailVec = uChunkDetailFade[anVecIdx];
      vDetailArrival = anComp == 0 ? anDetailVec.x : ( anComp == 1 ? anDetailVec.y : ( anComp == 2 ? anDetailVec.z : anDetailVec.w ) );
    }
  }
  {
    vec4 anPrePos = vec4( transformed, 1.0 );
    #ifdef USE_INSTANCING
      anPrePos = instanceMatrix * anPrePos;
    #endif
    anPrePos = modelMatrix * anPrePos;
    if ( uRigidLodFade < 0.5 && uAnalyticVertexMorph > 0.5 && uVertexGeoMorphEnabled > 0.5 && transformed.z > 0.02 ) {
      float anVDist = length( anPrePos.xyz - uGameplayCameraPos );
      float anMorph = 1.0 - smoothstep( uDetailFadeNear, uDetailFadeFar, anVDist );
      transformed.z *= mix( 0.12, 1.0, anMorph );
    }
  }
  #include <project_vertex>
  vAnalyticFogDepth = -mvPosition.z;
  {
    vec4 anWorldPos = vec4( transformed, 1.0 );
    #ifdef USE_INSTANCING
      anWorldPos = instanceMatrix * anWorldPos;
    #endif
    anWorldPos = modelMatrix * anWorldPos;
    vAnalyticWorldPos = anWorldPos.xyz;

    vec3 anNormal = objectNormal;
    #ifdef USE_INSTANCING
      anNormal = mat3( instanceMatrix ) * anNormal;
    #endif
    vAnalyticWorldNormal = normalize( mat3( modelMatrix ) * anNormal );
  }
`;

/**
 * Exact elevation-attenuated exponential fog formula shared identically between
 * real 3D building materials (`analyticNightLighting.ts`) and `HorizonImpostorManager`
 * so a real building and an impostor at 320m receive the exact same fog factor at every y.
 */
export const SHARED_HEIGHT_FOG_GLSL = /* glsl */ `
  float computeSharedHeightFogFactor(
    vec3 worldPos,
    float fogDepth,
    float fogStart,
    float fogDensity,
    float heightFogFalloff,
    float maxMidFogOpacity,
    float outerFadeStart,
    float outerFadeEnd
  ) {
    // Stage 1: Foreground clear zone (fog = 0 up to fogStart) + thinner street-hugging aerial haze.
    float hazeDist = max( 0.0, fogDepth - fogStart );
    float hd = mix( 1.0, 1.0 - heightFogFalloff, clamp( worldPos.y / 140.0, 0.0, 1.0 ) );
    float aerialHaze = min( 1.0 - exp( -hazeDist * fogDensity * hd ), maxMidFogOpacity );
    // Stage 2: Dedicated outer horizon ramp blending cleanly into the Sky-View LUT edge.
    float outerRamp = smoothstep( outerFadeStart, max( outerFadeStart + 1.0, outerFadeEnd ), fogDepth );
    return max( aerialHaze, outerRamp );
  }
`;

const FRAGMENT_PARS = /* glsl */ `
  uniform float uNightFactor;
  uniform float uSharedPodiumBounce;
  uniform float uStreetLightIntensity;
  uniform float uAvenueGlowIntensity;
  uniform float uStorefrontSpillIntensity;
  uniform float uUpperFacadeBrightness;
  uniform float uDetailFadeNear;
  uniform float uDetailFadeFar;
  uniform float uDetailFadeBrightnessFloor;
  uniform vec3 uAnDetailFadeColor;
  uniform float uAnDetailFadeUseAlbedo;
  uniform float uSmoothDetailDither;
  uniform float uAnalyticalMasonryRelief;
  uniform float uRigidLodFade;
  uniform vec3 uAnFogColor;
  uniform float uAnFogStart;
  uniform float uAnFogDensity;
  uniform float uAnHeightFogFalloff;
  uniform float uAnMaxMidFogOpacity;
  uniform float uAnHorizonRadius;
  uniform float uAnOuterHorizonFadeStart;
  uniform float uAnOuterHorizonFadeEnd;
  uniform float uMasonryWeathering;
  uniform float uRooftopWeathering;
  uniform float uPostSwapRampStart;
  uniform float uPostSwapRampWidth;
  uniform float uAnHeightFogEnabled;
  uniform float uBlockPitch;
  uniform float uBuildingHalf;
  uniform vec3 uStreetLightColor;
  uniform vec3 uStorefrontColor;
  uniform float uCanyonBounceIntensity;
  uniform vec3 uCanyonBounceColor;
  uniform float uRoadGrimeStrength;
  uniform float uAmbientShadowFloor;
  uniform float uStorefrontSidewalkSpill;
  uniform float uAnalyticStreetScale;
  uniform float uAnalyticStorefrontScale;
  uniform float uAnalyticEffectiveStreet;
  uniform float uAnalyticIsBuilding;
  uniform float uAnalyticDistanceFade;

  #ifdef USE_SHADOWMAP
    uniform vec3 uShadowCenter;
    uniform float uShadowFadeStart;
    uniform float uShadowFadeEnd;
    uniform float uMacroShadowHandoff;
    ${HORIZON_SHADOW_GLSL}
    ${HERO_SHADOW_GLSL}
  #endif

  varying vec3 vAnalyticWorldPos;
  varying vec3 vAnalyticWorldNormal;
  varying float vAnalyticFogDepth;
  varying float vDetailArrival;
  ${BAYER_4X4_GLSL}
  ${SHARED_HEIGHT_FOG_GLSL}
  ${ATMOSPHERE_FOG_GLSL}
  ${CITY_CLOUD_SHADOW_GLSL}
`;

const HEIGHT_FOG_FRAGMENT = /* glsl */ `
  if ( uAnHeightFogEnabled > 0.5 ) {
    float anFogFactor = computeSharedHeightFogFactor(
      vAnalyticWorldPos,
      vAnalyticFogDepth,
      uAnFogStart,
      uAnFogDensity,
      uAnHeightFogFalloff,
      uAnMaxMidFogOpacity,
      uAnOuterHorizonFadeStart,
      uAnOuterHorizonFadeEnd
    );
    if ( anFogFactor > 0.001 ) {
      gl_FragColor.rgb = mix( gl_FragColor.rgb, atmosphericFogColor( vAnalyticWorldPos, uAnFogColor ), anFogFactor );
    }
  }
`;

const CHUNK_FADE_VERTEX_PARS = /* glsl */ `
  attribute float aChunkFade;
  varying float vAnChunkFade;
`;

const CHUNK_FADE_VERTEX_BODY = /* glsl */ `
  vAnChunkFade = aChunkFade;
`;

const CHUNK_FADE_FRAGMENT_PARS = /* glsl */ `
  varying float vAnChunkFade;
  ${CHUNK_FADE_GLSL}
`;

const CHUNK_FADE_FRAGMENT_DISCARD = /* glsl */ `
  if ( discardChunkFragment( vAnChunkFade, vAnalyticWorldPos ) ) discard;
`;

const RIGID_PROP_SHRINK_DISCARD_FRAGMENT = /* glsl */ `
  if ( uRigidLodFade > 0.5 ) {
    float anPropFadeDist = length( vAnalyticWorldPos - uGameplayCameraPos );
    float anPropAlpha = min(
      1.0 - smoothstep( ${SMALL_PROP_FADE_INNER_M.toFixed(1)}, ${SMALL_PROP_FADE_OUTER_M.toFixed(1)}, anPropFadeDist ),
      vDetailArrival
    );
    float anPropIgn = fract( 52.9829189 * fract( dot( gl_FragCoord.xy, vec2( 0.06711056, 0.00583715 ) ) ) );
    if ( anPropAlpha <= anPropIgn ) discard;
  }
`;

const DETAIL_SPECULAR_AA_FRAGMENT = /* glsl */ `
  {
    // Kaplanyan/Toksvig-style screen-space normal-derivative roughness floor + grazing dot(N,V)
    // clamp prevents steep receding canyon walls and dissolving trims from sparkling or tripping bloom.
    vec3 anDnx = dFdx( vAnalyticWorldNormal );
    vec3 anDny = dFdy( vAnalyticWorldNormal );
    float anNormVar = dot( anDnx, anDnx ) + dot( anDny, anDny );
    vec3 anGeoV = normalize( cameraPosition - vAnalyticWorldPos );
    float anNdv = abs( dot( normalize( vAnalyticWorldNormal ), anGeoV ) );
    float anGrazingFloor = ( 1.0 - smoothstep( 0.08, 0.45, anNdv ) ) * 0.24;
    float anSpecAa = clamp( sqrt( anNormVar ) * 0.55 + anGrazingFloor, 0.0, 0.48 );
    roughnessFactor = clamp( roughnessFactor + anSpecAa, 0.04, 1.0 );
  }
`;

const LAMP_FLICKER_FRAGMENT_PARS = /* glsl */ `
  uniform float uEnvTime;
  uniform float uEnvFlickerEnabled;
  uniform float uEnvFlickerStrength;
`;

const LAMP_LENS_TAPER_FRAGMENT = /* glsl */ `
  {
    float anLampDist = length( vAnalyticWorldPos - uGameplayCameraPos );
    float anLampTaper = 1.0 - smoothstep( 70.0, 130.0, anLampDist );
    float anFlickerDistFade = 1.0 - smoothstep( 45.0, 95.0, anLampDist );
    vec2 anLampCell = floor( vAnalyticWorldPos.xz * 0.25 + 0.5 );
    float anLampHash = fract( sin( dot( anLampCell, vec2( 127.1, 311.7 ) ) ) * 43758.5453 );
    float anBallastFlicker = 1.0;
    if ( uEnvFlickerEnabled > 0.5 && anLampHash > 0.89 && anFlickerDistFade > 0.01 ) {
      float anT = uEnvTime * ( 1.8 + anLampHash * 2.4 ) + anLampHash * 41.0;
      float anBurst = smoothstep( 0.84, 0.99, sin( anT * 0.43 ) * sin( anT * 0.19 + 1.3 ) );
      float anBuzz = 0.5 + 0.5 * sin( anT * 23.0 + sin( anT * 7.1 ) * 2.0 );
      anBallastFlicker = 1.0 - anBurst * anBuzz * 0.55 * uEnvFlickerStrength * anFlickerDistFade;
    }
    totalEmissiveRadiance *= anLampTaper;
    totalEmissiveRadiance *= anBallastFlicker;
  }
`;

const OPAQUE_DETAIL_FADE_FRAGMENT = /* glsl */ `
  if ( uAnalyticDistanceFade > 0.5 ) {
    float anCamDist = length( vAnalyticWorldPos - uGameplayCameraPos );
    float anLodAlpha = 1.0 - smoothstep( uDetailFadeNear, uDetailFadeFar, anCamDist );
    if ( uRigidLodFade > 0.5 ) {
      float anCombinedAlpha = min( anLodAlpha, vDetailArrival );
      float anDetailIgn = fract( 52.9829189 * fract( dot( gl_FragCoord.xy, vec2( 0.06711056, 0.00583715 ) ) ) );
      if ( anCombinedAlpha <= anDetailIgn ) discard;
      // Gently attenuate grazing highlights while dissolving in so bloom never flashes.
      outgoingLight *= mix( 0.72, 1.0, anCombinedAlpha );
    } else {
      float anFadeRadiance = mix( uDetailFadeBrightnessFloor, 1.0, smoothstep( 0.65, 1.0, anLodAlpha ) );
      vec3 anFadeAnchor = mix( uAnDetailFadeColor, diffuseColor.rgb, uAnDetailFadeUseAlbedo );
      outgoingLight = mix( anFadeAnchor, outgoingLight * anFadeRadiance, anLodAlpha );
    }
  }
`;

// Tree impostors persist out into LOD1 range (340–420m) so mid-distance parks stay lush.
const TREE_EXTENDED_FADE_FRAGMENT = /* glsl */ `
  if ( uAnalyticDistanceFade > 0.5 ) {
    float anCamDist = length( vAnalyticWorldPos - uGameplayCameraPos );
    float anLodAlpha = 1.0 - smoothstep( ${TREE_OUTER_FADE_INNER_M.toFixed(1)}, ${TREE_OUTER_FADE_OUTER_M.toFixed(1)}, anCamDist );
    if ( uRigidLodFade > 0.5 ) {
      float anDetailIgn = fract( 52.9829189 * fract( dot( gl_FragCoord.xy, vec2( 0.06711056, 0.00583715 ) ) ) );
      if ( anLodAlpha <= anDetailIgn ) discard;
    } else {
      float anFadeRadiance = mix( uDetailFadeBrightnessFloor, 1.0, smoothstep( 0.65, 1.0, anLodAlpha ) );
      vec3 anFadeAnchor = mix( uAnDetailFadeColor, diffuseColor.rgb, uAnDetailFadeUseAlbedo );
      outgoingLight = mix( anFadeAnchor, outgoingLight * anFadeRadiance, anLodAlpha );
    }
  }
`;

const TREE_VERTEX_PARS = /* glsl */ `
  attribute float aTreeImpostor;
  attribute float aTreeFoliage;
  uniform float uTreeImpostorDistance;
  uniform float uTreeImpostorTransition;
  uniform float uTreeImpostorEnabled;
  uniform float uEnvTime;
  uniform float uEnvWindStrength;
  uniform vec2 uEnvWindDir;
  uniform float uEnvTreeSwayEnabled;
  uniform float uEnvSimMidRadius;
  uniform float uEnvSimFarRadius;
  varying float vTreeDist;
  varying float vTreeImpostor;
  varying float vTreeFoliage;
  varying float vTreeBlend;
`;

const TREE_VERTEX_BODY = /* glsl */ `
  #ifdef USE_INSTANCING
    vec3 treeInstOrigin = ( modelMatrix * vec4( instanceMatrix[3].xyz, 1.0 ) ).xyz;
  #else
    vec3 treeInstOrigin = ( modelMatrix * vec4( 0.0, 0.0, 0.0, 1.0 ) ).xyz;
  #endif
  vTreeDist = length( treeInstOrigin - uGameplayCameraPos );
  vTreeImpostor = aTreeImpostor;
  vTreeFoliage = aTreeFoliage;
  vTreeBlend = 0.0;
  if ( uEnvTreeSwayEnabled > 0.5 && uEnvWindStrength > 0.001 ) {
    float treeSwayMask = 1.0 - smoothstep( uEnvSimMidRadius, uEnvSimFarRadius, vTreeDist );
    float treeHeightW = clamp( ( transformed.y - 1.5 ) / 3.8, 0.0, 1.0 );
    float treeFlex = treeHeightW * treeHeightW * ( aTreeFoliage > 0.5 ? 1.0 : 0.45 );
    if ( treeSwayMask > 0.001 && treeFlex > 0.001 ) {
      float treePhase = dot( treeInstOrigin.xz, vec2( 0.13, 0.19 ) );
      float treeMainSway = sin( uEnvTime * 1.15 + treePhase ) * 0.65 + sin( uEnvTime * 2.35 + treePhase * 1.7 + transformed.x * 0.9 ) * 0.35;
      float treeAmp = ( 0.05 + 0.09 * uEnvWindStrength ) * treeFlex * treeSwayMask;
      transformed.xz += uEnvWindDir * treeMainSway * treeAmp;
      transformed.y += cos( uEnvTime * 1.9 + treePhase + transformed.z ) * treeAmp * 0.12 * aTreeFoliage;
    }
  }
  if ( uTreeImpostorEnabled > 0.5 ) {
    float treeHalf = max( uTreeImpostorTransition, 24.0 ) * 0.5;
    float treeBlend = smoothstep( uTreeImpostorDistance - treeHalf, uTreeImpostorDistance + treeHalf, vTreeDist );
    vTreeBlend = treeBlend;
    if ( uRigidLodFade < 0.5 ) {
      float treeLodScale = aTreeImpostor > 0.5 ? treeBlend : ( 1.0 - treeBlend );
      transformed *= treeLodScale;
    }
  } else if ( aTreeImpostor > 0.5 ) {
    transformed *= 0.0;
  }
`;

const TREE_FRAGMENT_PARS = /* glsl */ `
  uniform float uTreeImpostorDistance;
  uniform float uTreeImpostorTransition;
  uniform float uTreeImpostorEnabled;
  uniform vec3 uTreeLeafTint;
  uniform float uTreeLeafBrightness;
  varying float vTreeDist;
  varying float vTreeImpostor;
  varying float vTreeFoliage;
  varying float vTreeBlend;
`;

const TREE_RIGID_CROSSFADE_FRAGMENT = /* glsl */ `
  if ( uRigidLodFade > 0.5 && uTreeImpostorEnabled > 0.5 ) {
    float treeIgn = fract( 52.9829189 * fract( dot( gl_FragCoord.xy, vec2( 0.06711056, 0.00583715 ) ) ) );
    // Complementary rigid screen-door cross-dissolve: zero gaps, zero double-darkened overlap, zero scale warp.
    if ( vTreeImpostor < 0.5 && treeIgn < vTreeBlend ) discard;
    if ( vTreeImpostor > 0.5 && treeIgn >= vTreeBlend ) discard;
  }
`;

const TREE_TINT_FRAGMENT = /* glsl */ `
  if ( vTreeFoliage > 0.5 ) {
    diffuseColor.rgb *= uTreeLeafTint * uTreeLeafBrightness;
  }
`;

const FRAGMENT_BODY_CORE = /* glsl */ `
  // Analytical world-space masonry bay relief & close-up weathering (zero extra texture lookups).
  if ( uAnalyticIsBuilding > 0.5 ) {
    float anCamWDist = length( vAnalyticWorldPos - uGameplayCameraPos );
    // Opaque, Early-Z-safe post-swap micro-detail distance ramp (0 at swapDist -> 1 at swapDist - 25m).
    float anDetailRamp = 1.0 - smoothstep( max( 0.0, uPostSwapRampStart - uPostSwapRampWidth ), uPostSwapRampStart, anCamWDist );
    float anMicroContrast = mix( 0.35, 1.0, anDetailRamp );
    float anWeatherNear = ( 1.0 - smoothstep( 180.0, 320.0, anCamWDist ) ) * anMicroContrast;
    if ( uMasonryWeathering > 0.001 && anWeatherNear > 0.001 ) {
      float anIsTop = smoothstep( 0.55, 0.85, vAnalyticWorldNormal.y );
      float anMacro = sin( vAnalyticWorldPos.x * 0.14 + vAnalyticWorldPos.z * 0.09 ) * 0.5
                    + sin( vAnalyticWorldPos.y * 0.17 - vAnalyticWorldPos.x * 0.07 ) * 0.5;
      float anStreak = sin( vAnalyticWorldPos.x * 0.62 + vAnalyticWorldPos.z * 0.54 ) * 0.5 + 0.5;
      // Subtle grime below horizontal ledges/cornices and soft rainwater mottling across stone bays.
      float anUnderLedge = ( 1.0 - smoothstep( -0.5, -0.1, vAnalyticWorldNormal.y ) ) * 0.22;
      float anFloorBand = 1.0 - smoothstep( 0.0, 0.24, fract( max( 0.0, vAnalyticWorldPos.y - 5.15 ) / 14.0 ) );
      float anWallGrime = clamp( ( anMacro * 0.08 + anStreak * anFloorBand * 0.11 + anUnderLedge ) * uMasonryWeathering, -0.10, 0.28 );
      // Top-face rooftop weathering: gravel/tar-seam patches & parapet drainage darkening.
      float anTar = sin( vAnalyticWorldPos.x * 0.31 ) * cos( vAnalyticWorldPos.z * 0.29 );
      float anTarSeam = 1.0 - smoothstep( 0.0, 0.06, abs( fract( vAnalyticWorldPos.x / 6.0 ) - 0.5 ) );
      float anRoofCellX = abs( vAnalyticWorldPos.x - floor( ( vAnalyticWorldPos.x + uBlockPitch * 0.5 ) / uBlockPitch ) * uBlockPitch );
      float anRoofCellZ = abs( vAnalyticWorldPos.z - floor( ( vAnalyticWorldPos.z + uBlockPitch * 0.5 ) / uBlockPitch ) * uBlockPitch );
      float anParapetRing = smoothstep( 8.2, 11.8, max( anRoofCellX, anRoofCellZ ) );
      float anRoofGrime = clamp( ( anTar * 0.16 + anTarSeam * 0.14 + anParapetRing * 0.30 ) * uRooftopWeathering, -0.14, 0.42 );
      float anWeather = mix( anWallGrime, anRoofGrime, anIsTop ) * anWeatherNear;
      outgoingLight *= ( 1.0 - anWeather );
    }
    if ( uAnalyticalMasonryRelief > 0.5 && abs( vAnalyticWorldNormal.y ) < 0.5 ) {
      float anCourse = fract( vAnalyticWorldPos.y / 0.7 );
      float anGroove = 1.0 - smoothstep( 0.0, 0.09, anCourse );
      float anBevelTop = smoothstep( 0.09, 0.16, anCourse ) * ( 1.0 - smoothstep( 0.16, 0.28, anCourse ) );
      float anFloorFrac = fract( max( 0.0, vAnalyticWorldPos.y - 5.15 ) / 3.5 );
      float anSillBand = smoothstep( 0.19, 0.23, anFloorFrac ) * ( 1.0 - smoothstep( 0.24, 0.29, anFloorFrac ) );
      float anLintelShadow = smoothstep( 0.84, 0.88, anFloorFrac ) * ( 1.0 - smoothstep( 0.89, 0.94, anFloorFrac ) );
      float anReliefAO = 1.0 - anGroove * 0.16 - anLintelShadow * 0.14 + anBevelTop * 0.05 + anSillBand * 0.07;
      // Ease high-frequency relief & mullion sharpness in over the 25m after atomic commit.
      outgoingLight *= mix( 1.0, anReliefAO, anDetailRamp );
    }
  }
  if ( uNightFactor > 0.01 ) {
    vec3 anN = normalize( vAnalyticWorldNormal );
    vec3 anV = normalize( cameraPosition - vAnalyticWorldPos );
    float anSpecPow = mix( 64.0, 10.0, clamp( roughnessFactor, 0.0, 1.0 ) );
    float anSpecScale = ( 1.0 - clamp( roughnessFactor, 0.0, 1.0 ) ) * 0.72;

    // 1. C1-continuous golden avenue river & intersection lighting (zero mod/cell-boundary seams).
    if ( vAnalyticWorldPos.y < 28.0 ) {
      // Smooth exponential bounce up flanking building walls (0m..24m).
      float anHeightFade = exp( -max( 0.0, vAnalyticWorldPos.y ) * 0.095 ) * ( 1.0 - smoothstep( 20.0, 28.0, vAnalyticWorldPos.y ) );
      float streetDiff = 0.0;
      float streetSpec = 0.0;

      // 1a. Sum nearest 2x2 block intersections with smooth Gaussian falloff (decays < 0.0004 at 38m).
      vec2 intBase = floor( vAnalyticWorldPos.xz / uBlockPitch - 0.5 );
      for ( int ox = 0; ox < 2; ox++ ) {
        for ( int oz = 0; oz < 2; oz++ ) {
          vec2 intPos = ( intBase + vec2( float( ox ), float( oz ) ) + 0.5 ) * uBlockPitch;
          vec3 toInt = vec3( intPos.x - vAnalyticWorldPos.x, 6.4 - vAnalyticWorldPos.y, intPos.y - vAnalyticWorldPos.z );
          float d2 = dot( toInt, toInt );
          float att = 0.92 * exp( -d2 * 0.0052 );
          vec3 dir = toInt * inversesqrt( max( d2, 0.25 ) );
          streetDiff += att * max( dot( anN, dir ), 0.36 );
          streetSpec += att * pow( max( dot( anN, normalize( dir + anV ) ), 0.0 ), anSpecPow );
        }
      }

      // 1b. Sum nearest 3 streetlamp intervals (-1, 0, +1, spacing = 19m) along nearest avenue & cross-street.
      float lampStep = uBlockPitch * 0.5;
      float aveX = ( floor( vAnalyticWorldPos.x / uBlockPitch ) + 0.5 ) * uBlockPitch;
      float stZ = ( floor( vAnalyticWorldPos.z / uBlockPitch ) + 0.5 ) * uBlockPitch;
      float baseLampZ = floor( vAnalyticWorldPos.z / lampStep + 0.5 ) * lampStep;
      float baseLampX = floor( vAnalyticWorldPos.x / lampStep + 0.5 ) * lampStep;

      for ( int k = -1; k <= 1; k++ ) {
        float fk = float( k );
        vec3 toAve = vec3( aveX - vAnalyticWorldPos.x, 5.6 - vAnalyticWorldPos.y, ( baseLampZ + fk * lampStep ) - vAnalyticWorldPos.z );
        float d2Ave = dot( toAve, toAve );
        float attAve = 0.72 * exp( -d2Ave * 0.016 );
        vec3 dirAve = toAve * inversesqrt( max( d2Ave, 0.25 ) );
        streetDiff += attAve * max( dot( anN, dirAve ), 0.32 );
        streetSpec += attAve * pow( max( dot( anN, normalize( dirAve + anV ) ), 0.0 ), anSpecPow );

        vec3 toSt = vec3( ( baseLampX + fk * lampStep ) - vAnalyticWorldPos.x, 5.6 - vAnalyticWorldPos.y, stZ - vAnalyticWorldPos.z );
        float d2St = dot( toSt, toSt );
        float attSt = 0.72 * exp( -d2St * 0.016 );
        vec3 dirSt = toSt * inversesqrt( max( d2St, 0.25 ) );
        streetDiff += attSt * max( dot( anN, dirSt ), 0.32 );
        streetSpec += attSt * pow( max( dot( anN, normalize( dirSt + anV ) ), 0.0 ), anSpecPow );
      }

      // Continuous golden avenue centerline ribbon so streets read as rivers of light from aerial views.
      float dAveX = vAnalyticWorldPos.x - aveX;
      float dStZ = vAnalyticWorldPos.z - stZ;
      float ribbonGlow = ( exp( -dAveX * dAveX * 0.022 ) + exp( -dStZ * dStZ * 0.022 ) ) * 0.42 * uAvenueGlowIntensity;

      float effectiveStreet = uAnalyticEffectiveStreet;
      float clampedDiff = ( ( streetDiff + ribbonGlow ) / ( 1.0 + ( streetDiff + ribbonGlow ) * 0.26 ) ) * effectiveStreet * uAnalyticStreetScale;
      float clampedSpec = streetSpec * anSpecScale * effectiveStreet * uAnalyticStreetScale;

      // 2. Smooth ground-floor retail storefront sidewalk spill (y = 0m..5.6m).
      vec2 anCell = floor( ( vAnalyticWorldPos.xz + uBlockPitch * 0.5 ) / uBlockPitch );
      vec2 anAbs = abs( vAnalyticWorldPos.xz - anCell * uBlockPitch );
      vec2 dBox = max( anAbs - vec2( uBuildingHalf ), vec2( 0.0 ) );
      float distToFacade = length( dBox );
      float storeMask = ( 1.0 - smoothstep( 0.0, 4.4, distToFacade ) ) * ( 1.0 - smoothstep( 3.6, 5.8, vAnalyticWorldPos.y ) );
      float bayWave = 0.5 + 0.5 * sin( vAnalyticWorldPos.x * 0.55 + vAnalyticWorldPos.z * 0.43 );
      vec3 neonTint = mix( uStorefrontColor, vec3( 1.0, 0.745, 0.333 ), smoothstep( 0.4, 0.8, bayWave ) );
      neonTint = mix( neonTint, vec3( 0.831, 0.941, 1.0 ), smoothstep( 0.88, 0.98, bayWave ) * 0.45 );
      vec3 storeGlow = neonTint * ( storeMask * 0.42 * uStorefrontSpillIntensity * uAnalyticStorefrontScale );

      vec3 analyticDiffuse = ( uStreetLightColor * clampedDiff + storeGlow ) * diffuseColor.rgb;
      vec3 analyticSpecular = uStreetLightColor * clampedSpec;
      outgoingLight += ( analyticDiffuse + analyticSpecular ) * uNightFactor * anHeightFade * (uSharedPodiumBounce / 0.36);
    }

    // 3. Upper-skyscraper Blue-Hour twilight fill.
    if ( uAnalyticIsBuilding > 0.5 ) {
      float upperMask = smoothstep( 8.0, 22.0, vAnalyticWorldPos.y );
      float skyFacing = 0.55 + 0.45 * max( anN.y, 0.0 );
      vec3 twilightFill = vec3( 0.095, 0.125, 0.155 ) * diffuseColor.rgb * skyFacing;
      float upperLift = max( 0.0, uUpperFacadeBrightness - 0.30 ) * 0.95;
      outgoingLight += twilightFill * upperMask * upperLift * uNightFactor;
    }
  }
  // 0. Canyon-aware bounce fill, world-space road grime/tire-wear, ambient-only shadow floor,
  //    and Golden Hour / Dusk storefront sidewalk spill (keeps sunlit rooftops crisp).
  if ( vAnalyticWorldPos.y < 28.0 ) {
    float anCanyonMask = 1.0 - smoothstep( 2.0, 26.0, vAnalyticWorldPos.y );
    // Cheap world-space macro grime + tire-wear lane breakup on horizontal roadways.
    if ( uRoadGrimeStrength > 0.001 && vAnalyticWorldPos.y < 0.06 && vAnalyticWorldNormal.y > 0.8 ) {
      float anRoadAve = abs( vAnalyticWorldPos.x - ( floor( vAnalyticWorldPos.x / uBlockPitch ) + 0.5 ) * uBlockPitch );
      float anRoadSt  = abs( vAnalyticWorldPos.z - ( floor( vAnalyticWorldPos.z / uBlockPitch ) + 0.5 ) * uBlockPitch );
      float anT1 = ( anRoadAve - 3.0 ) / 1.4;
      float anT2 = ( anRoadAve + 3.0 ) / 1.4;
      float anT3 = ( anRoadSt  - 3.0 ) / 1.4;
      float anT4 = ( anRoadSt  + 3.0 ) / 1.4;
      float anTrackX = exp( -( anT1 * anT1 ) ) + exp( -( anT2 * anT2 ) );
      float anTrackZ = exp( -( anT3 * anT3 ) ) + exp( -( anT4 * anT4 ) );
      float anGutter = smoothstep( 4.8, 7.0, min( anRoadAve, anRoadSt ) );
      float anMacro = sin( vAnalyticWorldPos.x * 0.08 + vAnalyticWorldPos.z * 0.06 ) * 0.08;
      float anRoadMod = 1.0 + clamp( ( ( anTrackX + anTrackZ ) * 0.14 - anGutter * 0.18 + anMacro ) * uRoadGrimeStrength, -0.24, 0.24 );
      outgoingLight *= anRoadMod;
    }
    if ( uCanyonBounceIntensity > 0.001 ) {
      float anUpBias = 0.65 + 0.35 * max( vAnalyticWorldNormal.y, 0.0 );
      outgoingLight += diffuseColor.rgb * uCanyonBounceColor * ( uCanyonBounceIntensity * anCanyonMask * anUpBias * 0.42 );
    }
    if ( uAmbientShadowFloor > 0.001 ) {
      outgoingLight = max( outgoingLight, diffuseColor.rgb * ( uAmbientShadowFloor * anCanyonMask ) );
    }
    #ifdef USE_SHADOWMAP
    // Distance-clamped warm-red hero taillight bounce across nearby road/curb meshes (zero extra draw calls).
    if ( uAnalyticIsBuilding < 0.5 && vAnalyticWorldPos.y < 0.55 ) {
      vec3 anTailBounce = sampleHeroTaillightBounce( vAnalyticWorldPos, normalize( vAnalyticWorldNormal ) );
      outgoingLight += anTailBounce * ( diffuseColor.rgb * 1.45 + vec3( 0.08, 0.01, 0.005 ) );
    }
    #endif
    // Lift crushed-black ground-floor cast-iron/metal piers (>= 0.05 linear floor) with subtle edge rim.
    if ( uAnalyticIsBuilding > 0.5 && vAnalyticWorldPos.y < 6.0 ) {
      float anBaseMask = 1.0 - smoothstep( 4.0, 6.0, vAnalyticWorldPos.y );
      vec3 anBaseV = normalize( cameraPosition - vAnalyticWorldPos );
      vec3 anBaseN = normalize( vAnalyticWorldNormal );
      float anBaseFres = pow( 1.0 - max( dot( anBaseN, anBaseV ), 0.0 ), 3.0 );
      vec3 anBaseMinAlbedo = max( diffuseColor.rgb, vec3( 0.05 ) );
      vec3 anBaseFloor = anBaseMinAlbedo * max( uAmbientShadowFloor * 1.15, 0.05 ) * anBaseMask;
      outgoingLight = max( outgoingLight, anBaseFloor );
      outgoingLight += mix( uCanyonBounceColor, vec3( 0.62, 0.66, 0.72 ), 0.55 ) * ( anBaseFres * 0.08 * anBaseMask );
    }
    // Distance-clamped warm storefront sidewalk spill active at Golden Hour & Dusk (zero dynamic point lights).
    if ( uStorefrontSidewalkSpill > 0.01 && vAnalyticWorldPos.y < 5.2 ) {
      vec2 anSpCell = floor( ( vAnalyticWorldPos.xz + uBlockPitch * 0.5 ) / uBlockPitch );
      vec2 anSpAbs = abs( vAnalyticWorldPos.xz - anSpCell * uBlockPitch );
      vec2 anSpBox = max( anSpAbs - vec2( uBuildingHalf ), vec2( 0.0 ) );
      float anSpDist = length( anSpBox );
      float anSpMask = ( 1.0 - smoothstep( 0.0, 3.6, anSpDist ) ) * ( 1.0 - smoothstep( 1.2, 5.2, vAnalyticWorldPos.y ) );
      float anSpGate = smoothstep( 0.15, 0.9, uCanyonBounceColor.r - uCanyonBounceColor.b * 0.5 + uNightFactor * 0.8 );
      outgoingLight += uStorefrontColor * diffuseColor.rgb * ( anSpMask * anSpGate * uStorefrontSidewalkSpill * 0.28 );
    }
  }
  #ifdef USE_SHADOWMAP
  if (uAnalyticIsBuilding > 0.5) {
    float pass2Ao = analyticalStreetCanyonAO(vAnalyticWorldPos);
    outgoingLight *= (1.0 - pass2Ao);
    outgoingLight += analyticalNightAvenueUplight(vAnalyticWorldPos, diffuseColor.rgb, uNightFactor);
  }
  #endif
  #include <opaque_fragment>
`;

const DIR_SHADOW_ORIG =
  'directLight.color *= ( directLight.visible && receiveShadow ) ? getShadow( directionalShadowMap[ i ], directionalLightShadow.shadowMapSize, directionalLightShadow.shadowIntensity, directionalLightShadow.shadowBias, directionalLightShadow.shadowRadius, vDirectionalShadowCoord[ i ] ) : 1.0;';

const DIR_SHADOW_FEATHERED = /* glsl */ `
  if ( directLight.visible && receiveShadow ) {
    float shadowEdgeDist = length( vAnalyticWorldPos.xz - uShadowCenter.xz );
    float shadowFade = smoothstep( uShadowFadeStart, uShadowFadeEnd, shadowEdgeDist );
    float anShFeather = 0.0;
    float shadow = 1.0;
    if ( shadowFade < 1.0 ) {
      vec3 anShCoord = vDirectionalShadowCoord[ i ].xyz / max( vDirectionalShadowCoord[ i ].w, 1e-4 );
      vec2 anShOffset = abs( anShCoord.xy - 0.5 ) * 2.0;
      float anShEdge = max( anShOffset.x, anShOffset.y );
      // High facades and oblique sunlight can reach the projected edge inside the radial fade;
      // also ramp cast shadow smoothly across 45m post-swap so rooftops never snap dark on commit.
      float anShadowPostRamp = 1.0 - smoothstep( max( 0.0, uPostSwapRampStart - uPostSwapRampWidth ), uPostSwapRampStart, length( vAnalyticWorldPos - uGameplayCameraPos ) );
      anShFeather = ( 1.0 - smoothstep( 0.78, 1.0, anShEdge ) ) * ( 1.0 - shadowFade ) * anShadowPostRamp;
      if ( anShFeather > 0.0 ) {
        shadow = getShadow( directionalShadowMap[ i ], directionalLightShadow.shadowMapSize, directionalLightShadow.shadowIntensity, directionalLightShadow.shadowBias, directionalLightShadow.shadowRadius, vDirectionalShadowCoord[ i ] );
      }
    }
    float macroShadow = 1.0;
    if ( anShFeather < 1.0 && uMacroShadowHandoff > 0.5 ) {
      macroShadow = sampleMacroShadow( vAnalyticWorldPos, normalize( vAnalyticWorldNormal ) );
    }
    float cityShadow = mix( macroShadow, shadow, anShFeather );
    float heroCarShadow = ( uAnalyticIsBuilding < 0.5 )
      ? sampleHeroVehicleShadow( vAnalyticWorldPos, normalize( vAnalyticWorldNormal ) )
      : 1.0;
    directLight.color *= min( cityShadow, heroCarShadow );
  }
`;

const PATCHED_LIGHTS_FRAGMENT_BEGIN = THREE.ShaderChunk.lights_fragment_begin.replace(
  DIR_SHADOW_ORIG,
  DIR_SHADOW_FEATHERED,
).replace(
  'getDirectionalLightInfo( directionalLight, directLight );',
  'getDirectionalLightInfo( directionalLight, directLight ); directLight.color *= cityCloudLight( vAnalyticWorldPos );',
);

/**
 * Injects zero-cost C1-continuous world-space analytic Manhattan Blue-Hour lighting,
 * golden avenue glow, architectural crown uplighting, and feathered shadow-frustum borders
 * into any MeshStandardMaterial.
 *
 * Early-Z preservation: close facade/prop fades remain opaque and blend toward local
 * per-pixel albedo (or a deliberate supplied anchor); only explicit chunk-fade materials
 * may use the existing dither discard.
 */
export function injectAnalyticNightLighting<T extends THREE.MeshStandardMaterial>(
  material: T,
  options: AnalyticNightInjectOptions = {},
): T {
  const streetScale = options.streetScale ?? 1.0;
  const storefrontScale = options.storefrontScale ?? 1.0;
  const isBuildingFacade = options.isBuildingFacade ? 1.0 : 0.0;
  const crownLit = Boolean(options.illuminatedCrown);
  const hasDistanceFade = Boolean(options.distanceFade);
  const distanceFade = hasDistanceFade ? 1.0 : 0.0;
  const hasDistanceShrink = Boolean(options.distanceShrink);
  const distanceShrink = hasDistanceShrink ? 1.0 : 0.0;
  const vertexMorph = options.vertexMorph ? 1.0 : 0.0;
  const hasChunkFade = Boolean(options.chunkFade);
  const chunkFade = hasChunkFade ? 1.0 : 0.0;
  const treeFoliage = Boolean(options.treeFoliage);
  const treeFoliageFlag = treeFoliage ? 1 : 0;
  const lampLensTaper = Boolean(options.lampLensTaper);
  const resolvedOptions = options.distanceFadeColor
    ? { ...options, distanceFadeColor: options.distanceFadeColor.clone() }
    : options;

  // The world scene uses zero-sample composer targets, so alpha-to-coverage is
  // Keep distance-faded details in the opaque pass. Their fade blends toward fog
  // instead of alpha blending, preserving normal close-range Z-buffer ownership.
  if (hasDistanceFade || treeFoliage) {
    material.transparent = false;
    material.depthWrite = true;
  }

  material.userData.analyticNightOptions = { ...resolvedOptions };

  const crownVarying = crownLit ? 'varying float vCrownHeight;' : '';
  const crownVertex = crownLit ? /* glsl */ `
    vCrownHeight = transformed.y;
    #ifdef USE_INSTANCING
      vCrownHeight *= length(instanceMatrix[1].xyz);
    #endif
  ` : '';
  const crownFragment = crownLit ? /* glsl */ `
    outgoingLight += illuminatedCrown(vCrownHeight, normalize(vAnalyticWorldNormal).y);
  ` : '';

  const vertexPars = `${VERTEX_PARS}
${crownVarying}
${hasChunkFade ? CHUNK_FADE_VERTEX_PARS : ''}
${treeFoliage ? TREE_VERTEX_PARS : ''}`;
  const vertexBody = `${hasChunkFade ? CHUNK_FADE_VERTEX_BODY : ''}
${hasDistanceShrink ? DISTANCE_SHRINK_VERTEX : ''}
${treeFoliage ? TREE_VERTEX_BODY : ''}
${VERTEX_BODY}
${crownVertex}`;
  const fragmentPars = `${FRAGMENT_PARS}
${crownVarying}
${crownLit ? CROWN_UPLIGHT_GLSL : ''}
${hasChunkFade ? CHUNK_FADE_FRAGMENT_PARS : ''}
${treeFoliage ? TREE_FRAGMENT_PARS : ''}
${lampLensTaper ? LAMP_FLICKER_FRAGMENT_PARS : ''}`;
  const detailFade = hasDistanceFade
    ? (treeFoliage ? TREE_EXTENDED_FADE_FRAGMENT : OPAQUE_DETAIL_FADE_FRAGMENT)
    : '';
  const propRigidDiscard = hasDistanceShrink ? RIGID_PROP_SHRINK_DISCARD_FRAGMENT : '';
  const treeRigidDiscard = treeFoliage ? TREE_RIGID_CROSSFADE_FRAGMENT : '';
  const coreWithDetailFade = detailFade
    ? FRAGMENT_BODY_CORE.replace('#include <opaque_fragment>', `${detailFade}\n#include <opaque_fragment>`)
    : FRAGMENT_BODY_CORE;
  const fragmentBody = `${hasChunkFade ? CHUNK_FADE_FRAGMENT_DISCARD : ''}${treeRigidDiscard}${propRigidDiscard}${crownFragment}${coreWithDetailFade}`;
  const treeTintFragment = treeFoliage ? TREE_TINT_FRAGMENT : '';


  material.onBeforeCompile = (shader) => {
    Object.assign(shader.uniforms, SHADOW_FADE_UNIFORMS, HORIZON_SHADOW_UNIFORMS, HERO_SHADOW_UNIFORMS, ATMOSPHERE_UNIFORMS, CHUNK_VISIBILITY_UNIFORMS, GAMEPLAY_CAMERA_UNIFORMS);
    shader.uniforms.uSharedPodiumBounce = FACADE_LIGHT_UNIFORMS.uSharedPodiumBounce;
    if (crownLit) shader.uniforms.uSharedCrown = FACADE_LIGHT_UNIFORMS.uSharedCrown;
    shader.uniforms.uNightFactor = ANALYTIC_NIGHT_UNIFORMS.uNightFactor;
    shader.uniforms.uStreetLightIntensity = ANALYTIC_NIGHT_UNIFORMS.uStreetLightIntensity;
    shader.uniforms.uAvenueGlowIntensity = ANALYTIC_NIGHT_UNIFORMS.uAvenueGlowIntensity;
    shader.uniforms.uStorefrontSpillIntensity = ANALYTIC_NIGHT_UNIFORMS.uStorefrontSpillIntensity;
    shader.uniforms.uUpperFacadeBrightness = ANALYTIC_NIGHT_UNIFORMS.uUpperFacadeBrightness;
    shader.uniforms.uDetailFadeNear = ANALYTIC_NIGHT_UNIFORMS.uDetailFadeNear;
    shader.uniforms.uDetailFadeFar = ANALYTIC_NIGHT_UNIFORMS.uDetailFadeFar;
    shader.uniforms.uDetailFadeBrightnessFloor = ANALYTIC_NIGHT_UNIFORMS.uDetailFadeBrightnessFloor;
    shader.uniforms.uAnDetailFadeColor = resolvedOptions.distanceFadeColor
      ? { value: resolvedOptions.distanceFadeColor.clone() }
      : ANALYTIC_NIGHT_UNIFORMS.uFogColor;
    shader.uniforms.uAnDetailFadeUseAlbedo = { value: resolvedOptions.distanceFadeColor ? 0.0 : 1.0 };
    shader.uniforms.uSmoothDetailDither = ANALYTIC_NIGHT_UNIFORMS.uSmoothDetailDither;
    shader.uniforms.uAnalyticalMasonryRelief = ANALYTIC_NIGHT_UNIFORMS.uAnalyticalMasonryRelief;
    shader.uniforms.uVertexGeoMorphEnabled = ANALYTIC_NIGHT_UNIFORMS.uVertexGeoMorphEnabled;
    shader.uniforms.uRigidLodFade = ANALYTIC_NIGHT_UNIFORMS.uRigidLodFade;
    shader.uniforms.uAnFogColor = ANALYTIC_NIGHT_UNIFORMS.uFogColor;
    shader.uniforms.uAnFogStart = ANALYTIC_NIGHT_UNIFORMS.uFogStart;
    shader.uniforms.uAnFogDensity = ANALYTIC_NIGHT_UNIFORMS.uFogDensity;
    shader.uniforms.uAnHeightFogFalloff = ANALYTIC_NIGHT_UNIFORMS.uHeightFogFalloff;
    shader.uniforms.uAnMaxMidFogOpacity = ANALYTIC_NIGHT_UNIFORMS.uMaxMidFogOpacity;
    shader.uniforms.uAnHorizonRadius = ANALYTIC_NIGHT_UNIFORMS.uHorizonRadius;
    shader.uniforms.uAnOuterHorizonFadeStart = ANALYTIC_NIGHT_UNIFORMS.uOuterHorizonFadeStart;
    shader.uniforms.uAnOuterHorizonFadeEnd = ANALYTIC_NIGHT_UNIFORMS.uOuterHorizonFadeEnd;
    shader.uniforms.uMasonryWeathering = ANALYTIC_NIGHT_UNIFORMS.uMasonryWeathering;
    shader.uniforms.uBakedVertexAoStrength = ANALYTIC_NIGHT_UNIFORMS.uBakedVertexAoStrength;
    shader.uniforms.uRooftopWeathering = ANALYTIC_NIGHT_UNIFORMS.uRooftopWeathering;
    shader.uniforms.uAnHeightFogEnabled = ANALYTIC_NIGHT_UNIFORMS.uHeightFogEnabled;
    shader.uniforms.uBlockPitch = ANALYTIC_NIGHT_UNIFORMS.uBlockPitch;
    shader.uniforms.uBuildingHalf = ANALYTIC_NIGHT_UNIFORMS.uBuildingHalf;
    shader.uniforms.uStreetLightColor = ANALYTIC_NIGHT_UNIFORMS.uStreetLightColor;
    shader.uniforms.uStorefrontColor = ANALYTIC_NIGHT_UNIFORMS.uStorefrontColor;
    shader.uniforms.uCanyonBounceIntensity = ANALYTIC_NIGHT_UNIFORMS.uCanyonBounceIntensity;
    shader.uniforms.uCanyonBounceColor = ANALYTIC_NIGHT_UNIFORMS.uCanyonBounceColor;
    shader.uniforms.uRoadGrimeStrength = ANALYTIC_NIGHT_UNIFORMS.uRoadGrimeStrength;
    shader.uniforms.uAmbientShadowFloor = ANALYTIC_NIGHT_UNIFORMS.uAmbientShadowFloor;
    shader.uniforms.uStorefrontSidewalkSpill = ANALYTIC_NIGHT_UNIFORMS.uStorefrontSidewalkSpill;
    shader.uniforms.uAnalyticStreetScale = { value: streetScale };
    shader.uniforms.uAnalyticStorefrontScale = { value: storefrontScale };
    shader.uniforms.uAnalyticEffectiveStreet = ANALYTIC_NIGHT_UNIFORMS.uAnalyticEffectiveStreet;
    shader.uniforms.uAnalyticIsBuilding = { value: isBuildingFacade };
    shader.uniforms.uAnalyticDistanceFade = { value: distanceFade };
    shader.uniforms.uAnalyticVertexMorph = { value: vertexMorph };
    if (treeFoliage) {
      shader.uniforms.uTreeImpostorDistance = TREE_FOLIAGE_UNIFORMS.uTreeImpostorDistance;
      shader.uniforms.uTreeImpostorTransition = TREE_FOLIAGE_UNIFORMS.uTreeImpostorTransition;
      shader.uniforms.uTreeImpostorEnabled = TREE_FOLIAGE_UNIFORMS.uTreeImpostorEnabled;
      shader.uniforms.uTreeLeafTint = TREE_FOLIAGE_UNIFORMS.uTreeLeafTint;
      shader.uniforms.uTreeLeafBrightness = TREE_FOLIAGE_UNIFORMS.uTreeLeafBrightness;
      shader.uniforms.uEnvTime = ENV_MOTION_UNIFORMS.uEnvTime;
      shader.uniforms.uEnvWindStrength = ENV_MOTION_UNIFORMS.uEnvWindStrength;
      shader.uniforms.uEnvWindDir = ENV_MOTION_UNIFORMS.uEnvWindDir;
      shader.uniforms.uEnvTreeSwayEnabled = ENV_MOTION_UNIFORMS.uEnvTreeSwayEnabled;
      shader.uniforms.uEnvSimMidRadius = ENV_MOTION_UNIFORMS.uEnvSimMidRadius;
      shader.uniforms.uEnvSimFarRadius = ENV_MOTION_UNIFORMS.uEnvSimFarRadius;
    }
    if (lampLensTaper) {
      shader.uniforms.uEnvTime = ENV_MOTION_UNIFORMS.uEnvTime;
      shader.uniforms.uEnvFlickerEnabled = ENV_MOTION_UNIFORMS.uEnvFlickerEnabled;
      shader.uniforms.uEnvFlickerStrength = ENV_MOTION_UNIFORMS.uEnvFlickerStrength;
    }

    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', `#include <common>\n${vertexPars}`)
      .replace('#include <project_vertex>', vertexBody);

    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', `#include <common>\nuniform float uBakedVertexAoStrength;\n${fragmentPars}`)
      .replace(
        '#include <color_fragment>',
        isBuildingFacade > 0.5
          ? /* glsl */ `
#if defined( USE_COLOR_ALPHA )
  diffuseColor *= mix( vec4( 1.0 ), vColor, uBakedVertexAoStrength );
#elif defined( USE_COLOR )
  diffuseColor.rgb *= mix( vec3( 1.0 ), vColor, uBakedVertexAoStrength );
#endif
`
          : '#include <color_fragment>',
      )
      .replace('#include <map_fragment>', `#include <map_fragment>\n${treeTintFragment}`)
      .replace(
        '#include <roughnessmap_fragment>',
        hasDistanceFade || isBuildingFacade > 0.5
          ? `#include <roughnessmap_fragment>\n${DETAIL_SPECULAR_AA_FRAGMENT}`
          : '#include <roughnessmap_fragment>',
      )
      .replace(
        '#include <emissivemap_fragment>',
        lampLensTaper
          ? `#include <emissivemap_fragment>\n${LAMP_LENS_TAPER_FRAGMENT}`
          : '#include <emissivemap_fragment>',
      )
      .replace('#include <lights_fragment_begin>', PATCHED_LIGHTS_FRAGMENT_BEGIN)
      .replace('#include <opaque_fragment>', fragmentBody)
      .replace('#include <tonemapping_fragment>', `${HEIGHT_FOG_FRAGMENT}\n#include <tonemapping_fragment>`)
      .replace('#include <fog_fragment>', '');
  };

  material.customProgramCacheKey = () =>
    `analytic-night-v19-${Number(crownLit)}-${distanceFade}-${distanceShrink}-${chunkFade}-${treeFoliageFlag}-${Number(lampLensTaper)}`;
  return material;
}

const illuminatedCrownMaterials = new WeakMap<THREE.MeshStandardMaterial, THREE.MeshStandardMaterial>();

export function getIlluminatedCrownMaterial(material: THREE.MeshStandardMaterial): THREE.MeshStandardMaterial {
  const cached = illuminatedCrownMaterials.get(material);
  if (cached) return cached;
  const variant = injectAnalyticNightLighting(material.clone(), {
    ...material.userData.analyticNightOptions,
    illuminatedCrown: true,
    distanceFade: false,
    vertexMorph: false,
  });
  // Crown glass uses the same controlled HDR wash as the rest of the crown.
  variant.emissiveIntensity = 0;
  material.addEventListener('dispose', () => {
    variant.dispose();
    illuminatedCrownMaterials.delete(material);
  });
  illuminatedCrownMaterials.set(material, variant);
  return variant;
}

const distanceFadeVariantCache = new WeakMap<THREE.Material, Map<number, THREE.Material>>();

/**
 * Ensures any distance-culled detail material (`window-*`, `facade-*`, `roof-hvac-*`, `prop-*`, `storefront-*`)
 * has `distanceFade: true` injected without adding `discard` to the permanent base building shell material.
 */
export function ensureDistanceFadeMaterial(material: THREE.Material, fadeColor?: THREE.Color): THREE.Material {
  // Materials with an equivalent built-in fade must not be wrapped in a second
  // shader variant. Sport coupes use a shared vertex-scale fade and wake-on-
  // impact meshes must retain the exact same material path as their pooled form.
  if (material.userData.handlesDistanceFade === true) return material;
  const opts = material.userData.analyticNightOptions as AnalyticNightInjectOptions | undefined;
  if (opts?.distanceFade || opts?.distanceShrink) return material;

  // Fade attachments toward their per-pixel diffuse albedo by default. This includes sampled
  // tree foliage; the previous global sky/fog fallback made dark props bloom cyan as they appeared.
  const resolvedFadeColor = fadeColor;

  const fadeColorKey = resolvedFadeColor ? resolvedFadeColor.getHex() : -1;
  let variants = distanceFadeVariantCache.get(material);
  const cached = variants?.get(fadeColorKey);
  if (cached) return cached;

  if (material instanceof THREE.MeshStandardMaterial) {
    const clone = material.clone();
    injectAnalyticNightLighting(clone, {
      ...(opts ?? { streetScale: 0.85, storefrontScale: 0.9 }),
      distanceFade: true,
      distanceFadeColor: resolvedFadeColor,
    });
    if (!variants) {
      variants = new Map<number, THREE.Material>();
      distanceFadeVariantCache.set(material, variants);
    }
    variants.set(fadeColorKey, clone);
    return clone;
  }

  return material;
}
