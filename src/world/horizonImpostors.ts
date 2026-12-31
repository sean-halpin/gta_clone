import * as THREE from 'three';
import { CITY_CONFIG, getSunAngles } from '../config/cityConfig';
import {
  ANALYTIC_NIGHT_UNIFORMS,
  SHARED_HEIGHT_FOG_GLSL,
} from '../lighting/analyticNightLighting';
import { generateCell } from './cityLayout';
import { type CityConfig, getCellSize } from './config';
import { ATMOSPHERE_FOG_GLSL, ATMOSPHERE_UNIFORMS, CITY_CLOUD_SHADOW_GLSL } from '../lighting/atmosphere';
import {
  CROWN_UPLIGHT_GLSL, FACADE_BAY_STRIDE, FACADE_LIGHT_UNIFORMS, ROOM_EMISSION_GLSL,
  ROOM_OCCUPANCY_GLSL, WINDOW_BLUEPRINT,
} from '../lighting/facadeLighting';
import { HORIZON_SHADOW_GLSL, HORIZON_SHADOW_UNIFORMS } from '../lighting/horizonShadow';
import { WINDOW_PANE_LIGHTING_GLSL } from '../lighting/windowPaneLighting';
import { HorizonShadowMap } from './horizonShadowMap';
import {
  HLOD_LOD1_LOD0_DITHER_BAND_M,
  HLOD_LOD2_LOD1_DITHER_BAND_M,
} from './hlodTiers';
import {
  computeRooftopSilhouetteBoxes,
  computeTierLayout,
} from './manhattan/ManhattanBuildingGenerator';
import { type ArchitecturalStyle, METRIC, STYLE_PALETTES } from './manhattan/types';
import { stripHiddenBottomFaces } from './manhattan/geometryUtils';
import { RENDER_ORDER } from '../rendering/renderOrder';
import { canHideImpostorForChunk } from './chunkLifecycle';

const MAX_IMPOSTOR_INSTANCES = 28000;
// Re-evaluate the 40m LOD2/LOD1 overlap at half-cell intervals so its dither
// band cannot be skipped by a 190m ring recenter.
const IMPOSTOR_REBUILD_STRIDE_CELLS = 1;

const IMP_TIER_LOD2 = 0;
const IMP_TIER_LOD1 = 1;
const IMP_TIER_LOD2_BLEND = 2;
const IMP_TIER_LOD1_BLEND = 3;
const IMP_VIS_LOD2 = 102;
const IMP_VIS_LOD1 = 153;
const IMP_VIS_LOD2_BLEND = 82;
const IMP_VIS_LOD1_BLEND = 173;
const IMP_VIS_COMMITTED_LOD1 = 230;

export interface HlodTierCounts {
  lod0HeroCells: number;
  lod1ProxyCells: number;
  lod2HorizonCells: number;
  trackedCells: number;
}

function styleToId(style: ArchitecturalStyle): number {
  return style === 'international' ? 2 : style === 'beaux-arts' ? 1 : 0;
}

const LINEAR_PALETTE_BYTES = new Map<number, number>();
{
  const color = new THREE.Color();
  for (const palette of Object.values(STYLE_PALETTES)) {
    for (const hex of [palette.wall, palette.spandrel, palette.trim, palette.mullion]) {
      color.setHex(hex);
      const r = Math.round(color.r * 255);
      const g = Math.round(color.g * 255);
      const b = Math.round(color.b * 255);
      LINEAR_PALETTE_BYTES.set(hex, (r << 16) | (g << 8) | b);
    }
  }
}

function packColorBytes(target: Uint8Array, offset: number, hex: number): void {
  const packed = LINEAR_PALETTE_BYTES.get(hex) ?? 0;
  target[offset] = packed >>> 16;
  target[offset + 1] = (packed >>> 8) & 255;
  target[offset + 2] = packed & 255;
}

/**
 * 1-draw-call, 100% Opaque Early-Z Far-Horizon Skyscraper Impostor Ring.
 * Built directly on THREE.MeshStandardMaterial + onBeforeCompile so distant impostors
 * execute the EXACT same GGX BRDF, PMREM IBL reflections, HemisphereLight, DirectionalLight,
 * shared height fog, exposure, tone mapping, and 32^3 3D LUT as real buildings.
 * - Retired instances collapse in the vertex shader; only committed LOD1 proxy fragments use IGN discard in the 25m swap band.
 * - Samples 3 baked orthographic G-buffer atlases (albedo+AO, normal+ORM, window mask).
 */
export class HorizonImpostorManager {
  readonly mesh: THREE.InstancedMesh;
  readonly material: THREE.MeshStandardMaterial;
  readonly uniforms: Record<string, THREE.IUniform>;
  readonly shadowHeightMap: HorizonShadowMap;
  private readonly geometry: THREE.BufferGeometry;
  private readonly config: CityConfig;

  // Compact packed instanced attributes
  private readonly masonryColors = new Uint8Array(MAX_IMPOSTOR_INSTANCES * 3);
  private readonly spandrelColors = new Uint8Array(MAX_IMPOSTOR_INSTANCES * 3);
  private readonly trimColors = new Uint8Array(MAX_IMPOSTOR_INSTANCES * 3);
  private readonly layoutMetrics = new Float32Array(MAX_IMPOSTOR_INSTANCES * 4);
  private readonly styleIds = new Uint8Array(MAX_IMPOSTOR_INSTANCES);
  private readonly windowMetrics = new Float32Array(MAX_IMPOSTOR_INSTANCES * 4);
  private readonly tierBounds = new Float32Array(MAX_IMPOSTOR_INSTANCES * 3);
  private readonly localOrigins = new Float32Array(MAX_IMPOSTOR_INSTANCES * 2);
  private readonly visibilityFlags = new Uint8Array(MAX_IMPOSTOR_INSTANCES);
  private readonly tierFlags = new Uint8Array(MAX_IMPOSTOR_INSTANCES);

  private readonly masonryAttr: THREE.InstancedBufferAttribute;
  private readonly spandrelAttr: THREE.InstancedBufferAttribute;
  private readonly trimAttr: THREE.InstancedBufferAttribute;
  private readonly layoutAttr: THREE.InstancedBufferAttribute;
  private readonly styleAttr: THREE.InstancedBufferAttribute;
  private readonly windowMetricsAttr: THREE.InstancedBufferAttribute;
  private readonly boundsAttr: THREE.InstancedBufferAttribute;
  private readonly originAttr: THREE.InstancedBufferAttribute;
  private readonly visibilityAttr: THREE.InstancedBufferAttribute;

  private readonly instanceCellKeys: string[] = [];
  private readonly cellToSlots = new Map<string, { slots: number[]; detailed: boolean }>();
  private readonly committedCellState = new Map<string, boolean>();
  private readonly freeSlots: number[] = [];
  private readonly pendingRingAdds: Array<{
    cx: number; cz: number; key: string; detailed: boolean; distSq: number; estimatedBytes?: number;
    payload?: {
      cell: ReturnType<typeof generateCell>;
      layout: ReturnType<typeof computeTierLayout>;
      crownBoxes?: ReturnType<typeof computeRooftopSilhouetteBoxes>;
    };
  }> = [];
  private pendingRingCursor = 0;
  private highWaterCount = 0;

  private ringX = Number.POSITIVE_INFINITY;
  private ringZ = Number.POSITIVE_INFINITY;
  private pendingUploadBytes = 0;
  lastUpdateSyncedVisibility = false;
  private lastHorizonRadius = -1;
  private lastInwardEpsilon = -1;
  private atlasTextures: THREE.Texture[] = [];
  private disposed = false;

  /** Read-only per-instance payload for an explicit visual seam audit. */
  getAuditCellInstanceState(key: string): Record<string, unknown> {
    const entry = this.cellToSlots.get(key);
    const instances = (entry?.slots ?? []).map((slot) => {
      const m = slot * 16;
      const c = slot * 3;
      const q = slot * 4;
      const b = slot * 3;
      const o = slot * 2;
      return {
        slot,
        visible: this.visibilityFlags[slot] / 255,
        matrix: Array.from(this.mesh.instanceMatrix.array.slice(m, m + 16)),
        masonryColor: Array.from(this.masonryColors.slice(c, c + 3)),
        spandrelColor: Array.from(this.spandrelColors.slice(c, c + 3)),
        trimColor: Array.from(this.trimColors.slice(c, c + 3)),
        layoutMetrics: Array.from(this.layoutMetrics.slice(q, q + 4)),
        styleId: this.styleIds[slot],
        tierBounds: Array.from(this.tierBounds.slice(b, b + 3)),
        windowMetrics: Array.from(this.windowMetrics.slice(q, q + 4)),
        localOrigin: Array.from(this.localOrigins.slice(o, o + 2)),
      };
    });
    return { key, detailed: entry?.detailed ?? null, count: instances.length, instances };
  }

  /** Audit-only visibility isolation for a locked single-cell LOD seam capture. */
  setOnlyCellVisibleForAudit(key: string | null): void {
    let start = this.mesh.count;
    let end = -1;
    for (let slot = 0; slot < this.mesh.count; slot++) {
      const target = key && this.instanceCellKeys[slot] === key ? IMP_VIS_LOD1 : 0;
      if (this.visibilityFlags[slot] === target) continue;
      this.visibilityFlags[slot] = target;
      start = Math.min(start, slot);
      end = slot;
    }
    if (end >= start) {
      this.visibilityAttr.addUpdateRange(start, end - start + 1);
      this.visibilityAttr.needsUpdate = true;
      this.pendingUploadBytes += end - start + 1;
    }
  }

  /** Audit-only single-cell override: the LOD1 tier is solid; 0 hides its proxy. */
  setCellVisibleForAudit(key: string, visible: boolean): void {
    const entry = this.cellToSlots.get(key);
    if (!entry) return;
    let start = this.mesh.count;
    let end = -1;
    const target = visible ? IMP_VIS_LOD1 : 0;
    for (const slot of entry.slots) {
      if (this.visibilityFlags[slot] === target) continue;
      this.visibilityFlags[slot] = target;
      start = Math.min(start, slot);
      end = Math.max(end, slot);
    }
    if (end >= start) {
      this.visibilityAttr.addUpdateRange(start, end - start + 1);
      this.visibilityAttr.needsUpdate = true;
      this.pendingUploadBytes += end - start + 1;
    }
  }

  /** Current CPU mirror of a cell's GPU visibility bytes for deterministic seam tests/audits. */
  getCellVisibilityBytesForAudit(key: string): number[] {
    const entry = this.cellToSlots.get(key);
    if (!entry) return [];
    return entry.slots.map((slot) => this.visibilityFlags[slot]);
  }

  constructor(config: CityConfig) {
    this.config = config;
    this.shadowHeightMap = new HorizonShadowMap(config);
    this.geometry = stripHiddenBottomFaces(new THREE.BoxGeometry(1, 1, 1));
    this.geometry.deleteAttribute('uv');

    this.masonryAttr = new THREE.InstancedBufferAttribute(this.masonryColors, 3, true);
    this.spandrelAttr = new THREE.InstancedBufferAttribute(this.spandrelColors, 3, true);
    this.trimAttr = new THREE.InstancedBufferAttribute(this.trimColors, 3, true);
    this.layoutAttr = new THREE.InstancedBufferAttribute(this.layoutMetrics, 4);
    this.styleAttr = new THREE.InstancedBufferAttribute(this.styleIds, 1, false);
    this.windowMetricsAttr = new THREE.InstancedBufferAttribute(this.windowMetrics, 4);
    this.boundsAttr = new THREE.InstancedBufferAttribute(this.tierBounds, 3);
    this.originAttr = new THREE.InstancedBufferAttribute(this.localOrigins, 2);
    this.visibilityAttr = new THREE.InstancedBufferAttribute(this.visibilityFlags, 1, true);

    this.geometry.setAttribute('aMasonryColor', this.masonryAttr);
    this.geometry.setAttribute('aSpandrelColor', this.spandrelAttr);
    this.geometry.setAttribute('aTrimColor', this.trimAttr);
    this.geometry.setAttribute('aLayoutMetrics', this.layoutAttr);
    this.geometry.setAttribute('aStyleId', this.styleAttr);
    this.geometry.setAttribute('aTierBounds', this.boundsAttr);
    this.geometry.setAttribute('aWindowMetrics', this.windowMetricsAttr);
    this.geometry.setAttribute('aLocalOrigin', this.originAttr);
    this.geometry.setAttribute('aVisibility', this.visibilityAttr);

    this.uniforms = {
      ...HORIZON_SHADOW_UNIFORMS,
      ...FACADE_LIGHT_UNIFORMS,
      ...ATMOSPHERE_UNIFORMS,
      uOpenGlassArea: { value: CITY_CONFIG.horizon.openGlassArea },
      uSidewalkY: { value: CITY_CONFIG.streetscape.sidewalkHeight },
      uUpperFacadeBrightness: ANALYTIC_NIGHT_UNIFORMS.uUpperFacadeBrightness,
      uAmbientShadowFloor: ANALYTIC_NIGHT_UNIFORMS.uAmbientShadowFloor,
      uCanyonBounceIntensity: ANALYTIC_NIGHT_UNIFORMS.uCanyonBounceIntensity,
      uCanyonBounceColor: ANALYTIC_NIGHT_UNIFORMS.uCanyonBounceColor,
      uShaderLodDistance: { value: CITY_CONFIG.horizon.shaderLodDistance },
      uFarBloomAttenuation: { value: CITY_CONFIG.horizon.farBloomAttenuation },
      uNightFactor: ANALYTIC_NIGHT_UNIFORMS.uNightFactor,
      uImpostorFogEnabled: { value: CITY_CONFIG.horizon.impostorFogEnabled ? 1.0 : 0.0 },
      uVertexAoIntensity: { value: CITY_CONFIG.horizon.impostorVertexAoIntensity },
      uLod0HeroRadiusM: { value: CITY_CONFIG.streaming.chunkLoadRadius },
      uLod1ProxyRadiusM: { value: CITY_CONFIG.horizon.lod1ProxyRadiusM },
      uLod2Lod1BandM: { value: HLOD_LOD2_LOD1_DITHER_BAND_M },
      uSunPerMeter: { value: new THREE.Vector2(0.49 / 0.53, 0.69 / 0.53) },
      uSkyZenithColor: { value: new THREE.Color(CITY_CONFIG.skyDome.zenithColor) },
      uFogColor: ANALYTIC_NIGHT_UNIFORMS.uFogColor,
      uFogStart: ANALYTIC_NIGHT_UNIFORMS.uFogStart,
      uFogDensity: ANALYTIC_NIGHT_UNIFORMS.uFogDensity,
      uHeightFogFalloff: ANALYTIC_NIGHT_UNIFORMS.uHeightFogFalloff,
      uMaxMidFogOpacity: ANALYTIC_NIGHT_UNIFORMS.uMaxMidFogOpacity,
      uOuterHorizonFadeStart: ANALYTIC_NIGHT_UNIFORMS.uOuterHorizonFadeStart,
      uOuterHorizonFadeEnd: ANALYTIC_NIGHT_UNIFORMS.uOuterHorizonFadeEnd,
      uHorizonRadius: ANALYTIC_NIGHT_UNIFORMS.uHorizonRadius,
      uHeightFogEnabled: ANALYTIC_NIGHT_UNIFORMS.uHeightFogEnabled,
      uAtlasEnabled: { value: 0.0 },
      uAtlasAoStrength: { value: 0.72 },
      uAtlasAlbedoAo: { value: null },
      uAtlasNormalOrm: { value: null },
      uAtlasWindowMask: { value: null },
    };

    this.material = new THREE.MeshStandardMaterial({
      color: 0xffffff,
      roughness: 1.0,
      metalness: 1.0,
      envMapIntensity: 0.72,
      fog: true,
      toneMapped: true,
      transparent: false,
    });
    this.material.customProgramCacheKey = () => 'horizon-impostor-pbr-lod1-ign-v2';
    this.material.onBeforeCompile = (shader) => {
      Object.assign(shader.uniforms, this.uniforms);

      shader.vertexShader = shader.vertexShader
        .replace(
          '#include <common>',
          /* glsl */ `
          #include <common>
          attribute vec3 aMasonryColor;
          attribute vec3 aSpandrelColor;
          attribute vec3 aTrimColor;
          attribute vec4 aLayoutMetrics;
          attribute float aStyleId;
          attribute vec3 aTierBounds;
          attribute vec4 aWindowMetrics;
          attribute vec2 aLocalOrigin;
          attribute float aVisibility;
          varying float vImpSwapFadeActive;
          varying float vImpLod1Tier;
          varying float vImpLodTransitionActive;
          uniform float uLod0HeroRadiusM;
          uniform float uLod1ProxyRadiusM;
          uniform float uLod2Lod1BandM;
          uniform float uVertexAoIntensity;

          varying vec3 vImpWorldPos;
          varying vec3 vImpWorldNormal;
          varying vec3 vImpLocalNormal;
          varying vec3 vMasonryColor;
          varying vec3 vSpandrelColor;
          varying vec3 vTrimColor;
          flat varying vec4 vLayoutMetrics;
          flat varying vec4 vWindowMetrics;
          varying float vStyleId;
          varying vec3 vTierBounds;
          varying vec2 vLocalOrigin;
          varying float vImpAo;
          varying vec4 vRoofMetrics;
          varying float vImpFogDepth;
          `,
        )
        .replace(
          '#include <project_vertex>',
          /* glsl */ `
          if (aVisibility < 0.25) {
            gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
            return;
          }
          vImpLod1Tier = step(0.50, aVisibility);
          vImpLodTransitionActive =
            step(0.28, aVisibility) * (1.0 - step(0.38, aVisibility)) +
            step(0.62, aVisibility) * (1.0 - step(0.75, aVisibility));
          vImpSwapFadeActive = step(0.85, aVisibility);
          vMasonryColor = aMasonryColor;
          vSpandrelColor = aSpandrelColor;
          vTrimColor = aTrimColor;
          vLayoutMetrics = aLayoutMetrics;
          vWindowMetrics = aWindowMetrics;
          vStyleId = aStyleId;
          vTierBounds = aTierBounds;
          vLocalOrigin = aLocalOrigin;
          vImpLocalNormal = normal;

          mat4 impInstMat = modelMatrix;
          #ifdef USE_INSTANCING
            impInstMat = modelMatrix * instanceMatrix;
          #endif
          vec4 impWorldPosition = impInstMat * vec4(transformed, 1.0);
          vImpWorldPos = impWorldPosition.xyz;
          vImpWorldNormal = normalize(mat3(impInstMat) * objectNormal);
          vRoofMetrics = vec4(position.xz + 0.5, impInstMat[0].x, impInstMat[2].z);

          float streetAo = mix(0.76, 1.0, smoothstep(0.0, 4.0, impWorldPosition.y));
          float tierSeamAo = mix(0.88, 1.0, smoothstep(0.0, 2.0, impWorldPosition.y - aTierBounds.x));
          vImpAo = mix(1.0, streetAo * tierSeamAo, uVertexAoIntensity);

          vec4 mvPosition = viewMatrix * impWorldPosition;
          vImpFogDepth = -mvPosition.z;
          gl_Position = projectionMatrix * mvPosition;
          `,
        );

      shader.fragmentShader = shader.fragmentShader
        .replace(
          '#include <common>',
          /* glsl */ `
          #include <common>
          uniform float uNightFactor;
          uniform float uFarBloomAttenuation;
          uniform float uOpenGlassArea;
          uniform float uSidewalkY;
          uniform float uUpperFacadeBrightness;
          uniform float uAmbientShadowFloor;
          uniform float uSharedPodiumBounce;
          uniform float uCanyonBounceIntensity;
          uniform vec3 uCanyonBounceColor;
          uniform vec3 uSkyZenithColor;
          uniform vec3 uFogColor;
          uniform float uFogStart;
          uniform float uFogDensity;
          uniform float uHeightFogFalloff;
          uniform float uMaxMidFogOpacity;
          uniform float uOuterHorizonFadeStart;
          uniform float uOuterHorizonFadeEnd;
          uniform float uHorizonRadius;
          uniform float uHeightFogEnabled;
          uniform float uImpostorFogEnabled;
          uniform float uAtlasEnabled;
          uniform float uLod0HeroRadiusM;
          uniform float uLod1ProxyRadiusM;
          uniform float uLod2Lod1BandM;
          uniform float uAtlasAoStrength;
          uniform sampler2D uAtlasAlbedoAo;
          uniform sampler2D uAtlasNormalOrm;
          uniform sampler2D uAtlasWindowMask;

          varying vec3 vImpWorldPos;
          varying vec3 vImpWorldNormal;
          varying vec3 vImpLocalNormal;
          varying vec3 vMasonryColor;
          varying vec3 vSpandrelColor;
          varying vec3 vTrimColor;
          flat varying vec4 vLayoutMetrics;
          flat varying vec4 vWindowMetrics;
          varying float vStyleId;
          varying vec3 vTierBounds;
          varying vec2 vLocalOrigin;
          varying float vImpAo;
          varying vec4 vRoofMetrics;
          varying float vImpFogDepth;
          varying float vImpSwapFadeActive;
          varying float vImpLod1Tier;
          varying float vImpLodTransitionActive;

          ${SHARED_HEIGHT_FOG_GLSL}
          ${HORIZON_SHADOW_GLSL}
          ${ATMOSPHERE_FOG_GLSL}
          ${CITY_CLOUD_SHADOW_GLSL}
          ${ROOM_OCCUPANCY_GLSL}
          ${ROOM_EMISSION_GLSL}
          ${WINDOW_PANE_LIGHTING_GLSL}
          ${CROWN_UPLIGHT_GLSL}

          vec2 impAtlasTileUv(float col, float row, vec2 tileUv) {
            float px = col * 512.0 + 0.5 + clamp(tileUv.x, 0.0, 1.0) * 511.0;
            float pyTop = row * 200.0 + 4.0 + 0.5 + clamp(1.0 - tileUv.y, 0.0, 1.0) * 191.0;
            return vec2(px / 2048.0, 1.0 - pyTop / 1024.0);
          }
          `,
        )
        .replace(
          '#include <color_fragment>',
          /* glsl */ `
          #include <color_fragment>
          vec3 impN = normalize(vImpWorldNormal);
          bool impIsRoof = vImpLocalNormal.y > 0.5;
          bool impIsCrown = vStyleId > 2.5;
          float impBaseStyle = impIsCrown ? mod(vStyleId - 3.0, 3.0) : vStyleId;
          // Wide crown boxes (> 8m span) are outer parapet/cornice rims whose top face must show
          // the dark tar-black roof deck + bright coping rim rather than a solid light-grey lid!
          bool impIsParapetRoofTop = impIsCrown && impIsRoof && min(vRoofMetrics.z, vRoofMetrics.w) > 8.0;
          float impFloorH = max(2.5, vLayoutMetrics.x);
          float impBayW = max(2.0, vLayoutMetrics.y);
          float impPodiumH = vLayoutMetrics.z;
          float impLocalHoriz = abs(impN.x) > 0.5 ? (vImpWorldPos.z - vLocalOrigin.y) : (vImpWorldPos.x - vLocalOrigin.x);
          float impFacadeY = vImpWorldPos.y - uSidewalkY;
          float impRelY = max(0.0, impFacadeY - impPodiumH);
          float impDistFromTop = max(0.0, vTierBounds.y - vImpWorldPos.y);
          vec2 impGrid = vec2(impLocalHoriz / impBayW, impRelY / impFloorH);
          vec2 impBayUv = fract(impGrid);
          float impAtlasU = fract(impLocalHoriz / (impBayW * 2.0));
          // The -Z and +X real facade planes reverse their local U tangent after rotation.
          // Mirror those two faces to the +Z-oriented baked atlas camera.
          if (impN.z < -0.5 || impN.x > 0.5) impAtlasU = 1.0 - impAtlasU;

          float impRoughness = 0.85;
          float impMetalness = 0.05;
          float impBakedAo = 1.0;
          float impIsGlass = 0.0;
          vec2 impTangentN = vec2(0.0);

          if (uAtlasEnabled > 0.5 && (!impIsCrown || impIsParapetRoofTop)) {
            float impAtlasRow = impBaseStyle < 0.5 ? 0.0 : (impBaseStyle < 1.5 ? 3.0 : 4.0);
            vec2 impUv;
            if (impIsRoof) {
              impUv = impAtlasTileUv(3.0, impAtlasRow, vRoofMetrics.xy);
            } else if (impFacadeY < impPodiumH) {
              impUv = impAtlasTileUv(1.0, impAtlasRow, vec2(impAtlasU, clamp(impFacadeY / max(0.1, impPodiumH), 0.0, 1.0)));
            } else if (impDistFromTop < 5.0) {
              impUv = impAtlasTileUv(2.0, impAtlasRow, vec2(impAtlasU, clamp(1.0 - impDistFromTop / 5.0, 0.0, 1.0)));
            } else {
              impUv = impAtlasTileUv(0.0, impAtlasRow, vec2(impAtlasU, fract(impRelY / (impFloorH * 2.0))));
            }
            vec4 gAlbedoAo = texture2D(uAtlasAlbedoAo, impUv);
            vec4 gNormOrm = texture2D(uAtlasNormalOrm, impUv);
            vec4 gMask = texture2D(uAtlasWindowMask, impUv);

            diffuseColor.rgb = gAlbedoAo.rgb;
            // Art Deco has deep recessed bays and should retain more of the baked jamb and
            // sill occlusion. Beaux-Arts limestone uses broader, shallower relief.
            float styleAoScale = impBaseStyle < 0.5 ? 1.35 : (impBaseStyle < 1.5 ? 0.62 : 0.9);
            impBakedAo = mix(1.0, gAlbedoAo.a, clamp(uAtlasAoStrength * styleAoScale, 0.0, 1.0));
            // Match real geometry vertex-color AO, which shades the base response
            // before lighting instead of applying an AO map only to indirect light.
            diffuseColor.rgb *= mix(1.0, impBakedAo * vImpAo, 0.25);
            impRoughness = clamp(gNormOrm.b, 0.06, 1.0);
            impMetalness = clamp(gNormOrm.a, 0.0, 1.0);
            impIsGlass = gMask.r;
            impTangentN = (gNormOrm.rg * 2.0 - 1.0) * 0.65;
            if (!impIsRoof && impIsGlass < 0.35 && impBaseStyle > 0.5 && impBaseStyle < 1.5) {
              // The atlas is a broad limestone slice; restore the real Beaux-Arts wall fill
              // at distance where the impostor's shared fog attenuates contrast the most.
              float beauxDistance = length(vImpWorldPos - cameraPosition);
              float beauxDistanceFill = mix(1.0, 1.30, smoothstep(300.0, 560.0, beauxDistance));
              // The Beaux-Arts limestone atlas loses real PBR hemisphere/environment
              // fill at night. Keep its style-specific indirect compensation active;
              // real Beaux masonry retains that cool fill under the night preset.
              diffuseColor.rgb *= beauxDistanceFill * mix(1.35, 1.45, uNightFactor);
            }
            if (!impIsRoof && impIsGlass > 0.35) {
              bool isPodG = impFacadeY < impPodiumH;
              float faceG = abs(impN.x) > 0.5 ? (impN.x > 0.0 ? 2.0 : 3.0) : (impN.z > 0.0 ? 0.0 : 1.0);
              float rawBayG = floor(impGrid.x);
              float faceBayCountG = ceil((abs(impN.x) > 0.5 ? vRoofMetrics.w : vRoofMetrics.z) / impBayW);
              float orientedBayG = (faceG == 1.0 || faceG == 2.0) ? faceBayCountG - 1.0 - rawBayG : rawBayG;
              vec4 rkG = vec4(vLayoutMetrics.w, isPodG ? 0.0 : floor(impGrid.y), orientedBayG + faceG * ${FACADE_BAY_STRIDE}.0, vWindowMetrics.w);
              float blindG = isPodG ? 0.0 : step(1.0 - facadeBlindHeight(rkG), impBayUv.y);
              // International's real parallax glass carries a cool sky/PMREM fill during
              // daylight. Keep the macro pane brighter and bluer than the limestone atlas
              // so the 280m telephoto crop does not turn warm and muddy.
              vec3 intDay = vec3(0.030, 0.034, 0.040);
              if (impBaseStyle > 1.5) {
                // Use active directional-light warmth to calibrate glass from live
                // preset data instead of a fixed blue boost that over-lit Crisp Morning.
                vec3 daySunColor = vec3(1.0);
                #if NUM_DIR_LIGHTS > 0
                  daySunColor = directionalLights[0].color;
                #endif
                float sunWarmth = clamp(1.0 - daySunColor.b / max(daySunColor.r, 1e-4), 0.0, 1.0);
                float goldenBlend = smoothstep(0.35, 0.90, sunWarmth);
                vec3 crispGlass = vec3(0.045, 0.070, 0.125);
                vec3 goldenGlass = vec3(0.040, 0.130, 0.350);
                intDay = mix(crispGlass, goldenGlass, goldenBlend);
                // The exact locked 180m A/B uses the closest LOD1 band, where
                // procedural panes lose some of the real shader's room/sky fill.
                // Restore that daylight fill only at the LOD0 seam; the 280m+
                // Time-of-Day tiles and night glass remain unchanged.
                float seamCamDist = length(vImpWorldPos - cameraPosition);
                float seamEnd = uLod0HeroRadiusM + 60.0;
                float seamT = smoothstep(uLod0HeroRadiusM, seamEnd, seamCamDist);
                float impTierHeight = max(0.0, vTierBounds.y - vTierBounds.x);
                float lowRiseFill = 1.0 + 1.6 * (1.0 - smoothstep(36.0, 58.0, impTierHeight));
                intDay *= mix(lowRiseFill, 1.0, seamT);
              }
              vec3 blindCol = impBaseStyle > 1.5 ? vec3(0.12, 0.21, 0.34) : (impBaseStyle > 0.5 ? vec3(0.24, 0.22, 0.19) : vec3(0.16, 0.145, 0.12));
              // Approximate a shallow parallax room without a texture fetch: the
              // view-ray shifts the deterministic room wall and ceiling bands in
              // facade-local pane coordinates before the LOD0 swap.
              vec3 roomView = normalize(cameraPosition - vImpWorldPos);
              vec3 facadeTangent = abs(impN.z) > 0.5
                ? vec3(impN.z > 0.0 ? 1.0 : -1.0, 0.0, 0.0)
                : vec3(0.0, 0.0, impN.x > 0.0 ? -1.0 : 1.0);
              float roomSeed = facadeRoomHash(rkG, 41u);
              float roomDepth = mix(0.45, 1.1, roomSeed);
              vec3 roomOrigin = vec3(clamp(impBayUv, 0.001, 0.999) * 2.0 - 1.0, 0.0);
              vec3 roomRay = normalize(vec3(-dot(roomView, facadeTangent), -roomView.y, -max(abs(dot(roomView, impN)), 0.08)));
              float roomInvX = abs(roomRay.x) < 1e-4 ? 1e4 : 1.0 / roomRay.x;
              float roomInvY = abs(roomRay.y) < 1e-4 ? 1e4 : 1.0 / roomRay.y;
              float roomInvZ = roomRay.z > -1e-4 ? -1e4 : 1.0 / roomRay.z;
              float roomTx = ((roomRay.x > 0.0 ? 1.0 : -1.0) - roomOrigin.x) * roomInvX;
              float roomTy = ((roomRay.y > 0.0 ? 1.0 : -1.0) - roomOrigin.y) * roomInvY;
              float roomTz = (-roomDepth - roomOrigin.z) * roomInvZ;
              float roomHitT = min(min(roomTx, roomTy), roomTz);
              vec3 roomHit = roomOrigin + roomRay * roomHitT;
              float roomDepthShade = mix(0.60, 1.0, clamp(-roomHit.z / roomDepth, 0.0, 1.0));
              float roomFaceShade = roomTz <= roomTx && roomTz <= roomTy ? 0.90 : (roomTy < roomTx ? 0.64 : 0.72);
              float roomCeiling = 1.0 - smoothstep(0.80, 1.0, roomHit.y);
              float roomWallShade = 0.74 + 0.26 * smoothstep(-0.9, 0.9, roomHit.x);
              vec3 roomTint = mix(vec3(0.025, 0.034, 0.052), vec3(0.085, 0.105, 0.135), roomSeed);
              vec3 roomInterior = roomTint * roomWallShade * roomDepthShade * roomFaceShade * mix(1.0, 0.72, roomCeiling);
              vec3 glassDay = mix(intDay + roomInterior * 0.32, blindCol, blindG);
              vec3 glassNight = impBaseStyle > 1.5 ? vec3(0.007, 0.010, 0.016) : vec3(0.018, 0.028, 0.044);
              diffuseColor.rgb = mix(diffuseColor.rgb, mix(glassDay, glassNight, uNightFactor), impIsGlass);
              impRoughness = mix(impRoughness, impBaseStyle > 1.5
                ? mix(0.16, mix(0.40, 0.58, blindG), uNightFactor)
                : mix(0.14, 0.72, blindG * (1.0 - uNightFactor)), impIsGlass);
              if (impBaseStyle > 1.5) impMetalness = mix(impMetalness, mix(0.18, 0.05, uNightFactor), impIsGlass);
            }
            if (impIsRoof) {
              impRoughness = max(impRoughness, 0.94);
              impMetalness = min(impMetalness, 0.03);
            }
          } else if (impIsCrown) {
            // Rooftop penthouses, bulkheads, parapets & crowns use real stone/concrete albedo & matte roughness.
            diffuseColor.rgb = vMasonryColor;
            impRoughness = 0.84;
            impMetalness = 0.06;
          } else {
            diffuseColor.rgb = impIsRoof ? vec3(0.044, 0.047, 0.051) : mix(vMasonryColor, vSpandrelColor, 0.35);
            impRoughness = impIsRoof ? 0.96 : 0.82;
            impMetalness = impIsRoof ? 0.02 : 0.06;
          }
          `,
        )
        .replace(
          '#include <normal_fragment_maps>',
          /* glsl */ `
          #include <normal_fragment_maps>
          if (uAtlasEnabled > 0.5 && !impIsRoof && !impIsCrown) {
            // Apply the already-sampled atlas normal without a TBN matrix or extra fetch.
            // Atlas U follows the +Z bake camera; mirrored facades use the matching signed tangent.
            vec3 impWorldTangent = abs(impN.z) > 0.5
              ? vec3(impN.z > 0.0 ? 1.0 : -1.0, 0.0, 0.0)
              : vec3(0.0, 0.0, impN.x > 0.0 ? -1.0 : 1.0);
            vec3 impWorldMappedNormal = normalize(impN + impWorldTangent * impTangentN.x + vec3(0.0, impTangentN.y, 0.0));
            normal = normalize(mat3(viewMatrix) * impWorldMappedNormal);
          }
          `,
        )
        .replace(
          '#include <roughnessmap_fragment>',
          /* glsl */ `
          #include <roughnessmap_fragment>
          float impSpecularAa = min(0.16, length(fwidth(impTangentN)) * 1.75);
          roughnessFactor = clamp(impRoughness + impSpecularAa * impIsGlass, 0.04, 1.0);
          `,
        )
        .replace(
          '#include <metalnessmap_fragment>',
          /* glsl */ `
          #include <metalnessmap_fragment>
          metalnessFactor = impMetalness;
          `,
        )
        .replace(
          '#include <emissivemap_fragment>',
          /* glsl */ `
          #include <emissivemap_fragment>
          vec3 impWindowEmissive = vec3(0.0);
          float impCamDist = length(vImpWorldPos - cameraPosition);
          float impHdrDist = mix(1.0, uFarBloomAttenuation, smoothstep(320.0, uHorizonRadius, impCamDist));
          if (!impIsRoof && !impIsCrown && impIsGlass > 0.35) {
            bool isPodium = impFacadeY < impPodiumH;
            float face = abs(impN.x) > 0.5 ? (impN.x > 0.0 ? 2.0 : 3.0) : (impN.z > 0.0 ? 0.0 : 1.0);
            float bay = floor(impGrid.x);
            float faceBayCount = ceil((abs(impN.x) > 0.5 ? vRoofMetrics.w : vRoofMetrics.z) / impBayW);
            float orientedBay = (face == 1.0 || face == 2.0) ? faceBayCount - 1.0 - bay : bay;
            float style = isPodium ? 3.0 : vStyleId;
            float floorIdx = isPodium ? 0.0 : floor(impGrid.y);
            vec4 roomKey = vec4(vLayoutMetrics.w, floorIdx, orientedBay + face * ${FACADE_BAY_STRIDE}.0, vWindowMetrics.w);
            float litMask = facadeRoomLit(roomKey, style);
            float roomSeed = facadeRoomHash(roomKey, 127u);
            float blind = isPodium ? 0.0 : step(1.0 - facadeBlindHeight(roomKey), impBayUv.y);
            float roomAlbedo = mix(0.41, 0.69, smoothstep(0.12, 0.74, impBayUv.y));
            float styleEmitGain = impBaseStyle > 1.5 ? 1.25 : (impBaseStyle > 0.5 ? 1.45 : 1.0);
            // LOD1 panes cover less than the real parallax glass and lose the
            // nearby room's reflected fill. Restore only near-seam night emission;
            // the gain fades toward the distant horizon and leaves daytime intact.
            float nearNightWindowGain = mix(1.0, 2.8, uNightFactor) *
              mix(1.0, 0.35, smoothstep(uLod0HeroRadiusM, 420.0, impCamDist));
            vec3 room = facadeRoomEmission(roomSeed, style, vec3(roomAlbedo)) *
              (impHdrDist * uOpenGlassArea * styleEmitGain * nearNightWindowGain);
            room *= mix(1.0, 0.37, blind);
            impWindowEmissive = room * (litMask * impIsGlass);
            totalEmissiveRadiance += impWindowEmissive;
          }
          if (vTierBounds.z > 0.5) {
            totalEmissiveRadiance += illuminatedCrown(vImpWorldPos.y - vTierBounds.x, impN.y);
          }
          `,
        )
        .replace(
          '#include <lights_fragment_end>',
          /* glsl */ `
          #include <lights_fragment_end>
          float impMacroShadow = sampleMacroShadow(vImpWorldPos, impN) * cityCloudLight(vImpWorldPos);
          reflectedLight.directDiffuse *= impMacroShadow;
          reflectedLight.directSpecular *= impMacroShadow;
          // Crevice, street, and tier AO are already applied softly to diffuseColor
          // above, matching the real path's vertex-color shading. Applying them a
          // second time here compounded AO on indirect-only presets.
          if (!impIsRoof && !impIsCrown && impIsGlass > 0.35) {
            vec3 impViewDir = normalize(cameraPosition - vImpWorldPos);
            vec3 impSkyReflection;
            float impFresnel;
            float impGlassGlint;
            float impPaneSeed = fract(sin(dot(floor(vImpWorldPos.xz), vec2(12.9898, 78.233))) * 43758.5453);
            float styleFresnel = impBaseStyle > 1.5 ? 0.28 : (impBaseStyle > 0.5 ? 0.20 : 0.18);
            sharedWindowPaneReflection(impN, impViewDir, vImpWorldPos, uSkyZenithColor,
              uNightFactor, styleFresnel, impPaneSeed, normalize(uShadowSunDirection),
              impSkyReflection, impFresnel, impGlassGlint);
            float impReflectAmount = mix(0.035, 0.10, uNightFactor) + impFresnel * styleFresnel;
            impReflectAmount *= mix(1.0, 0.30, uNightFactor);
            reflectedLight.indirectSpecular = mix(reflectedLight.indirectSpecular, impSkyReflection,
              clamp(impReflectAmount, 0.0, 0.58));
            reflectedLight.indirectSpecular += vec3(impGlassGlint * 0.35);
          }
          // Match analyticNightLighting.ts night upper-facade lift, canyon bounce, & ambient shadow floor.
          `,
        )
        .replace(
          '#include <opaque_fragment>',
          /* glsl */ `
          // Keep the shared analytic lighting in outgoing-light space. The real city
          // shader adds these terms after PBR composition; adding them to
          // reflectedLight.indirectDiffuse attenuates them by Lambert's 1/pi and made
          // distant impostors much darker at Golden Hour and Dusk/Night. Keep linear
          // window emission out of canyon AO, as it is on real window panes.
          float pass2Ao = analyticalStreetCanyonAO(vImpWorldPos);
          vec3 impLitOutgoing = outgoingLight - impWindowEmissive;
          outgoingLight = impWindowEmissive + impLitOutgoing * (1.0 - pass2Ao);
          outgoingLight += analyticalNightAvenueUplight(vImpWorldPos, outgoingLight, uNightFactor);
          float impCanyonMask = 1.0 - smoothstep(2.0, 26.0, vImpWorldPos.y);
          outgoingLight += diffuseColor.rgb * uCanyonBounceColor * (uCanyonBounceIntensity * impCanyonMask * 0.42);
          if (uNightFactor > 0.01) {
            if (!impIsRoof && !impIsCrown && impBaseStyle > 1.5 && impIsGlass > 0.35) {
              outgoingLight += vec3(0.040, 0.055, 0.060) * uNightFactor;
            }
            float upperMask = smoothstep(8.0, 22.0, vImpWorldPos.y);
            float skyFacing = 0.55 + 0.45 * max(impN.y, 0.0);
            vec3 twilightFill = vec3(0.075, 0.135, 0.195) * diffuseColor.rgb * skyFacing;
            float upperLift = max(0.0, uUpperFacadeBrightness - 0.30) * 0.95;
            outgoingLight += twilightFill * (upperMask * upperLift * uNightFactor);
            outgoingLight += diffuseColor.rgb * vec3(1.0, 0.84, 0.58) *
              (exp(-max(0.0, vImpWorldPos.y) * 0.08) * uNightFactor * uSharedPodiumBounce);
          }
          if (uAmbientShadowFloor > 0.001) {
            outgoingLight = max(outgoingLight, diffuseColor.rgb * (uAmbientShadowFloor * impCanyonMask));
          }
          float impDistanceToCamera = length(vImpWorldPos.xz - cameraPosition.xz);
          float impIgn = fract(52.9829189 * fract(dot(gl_FragCoord.xy, vec2(0.06711056, 0.00583715))));
          float impCoverage = 1.0;
          float impKeepBelowThreshold = 1.0;
          if (vImpLodTransitionActive > 0.5) {
            float lod1HalfBand = uLod2Lod1BandM * 0.5;
            float lod1Coverage = 1.0 - smoothstep(
              uLod1ProxyRadiusM - lod1HalfBand,
              uLod1ProxyRadiusM + lod1HalfBand,
              impDistanceToCamera
            );
            impCoverage = lod1Coverage;
            impKeepBelowThreshold = vImpLod1Tier;
          }
          if (vImpSwapFadeActive > 0.5) {
            float swapRadius = uLod0HeroRadiusM;
            float proxyCoverage = clamp(
              (impDistanceToCamera - (swapRadius - ${HLOD_LOD1_LOD0_DITHER_BAND_M.toFixed(1)})) /
                ${HLOD_LOD1_LOD0_DITHER_BAND_M.toFixed(1)},
              0.0,
              1.0
            );
            impCoverage = proxyCoverage;
            impKeepBelowThreshold = 1.0;
          }
          if ((impKeepBelowThreshold > 0.5 && impIgn > impCoverage) ||
              (impKeepBelowThreshold <= 0.5 && impIgn <= impCoverage)) discard;
          #include <opaque_fragment>
          `,
        )
        .replace(
          '#include <tonemapping_fragment>',
          /* glsl */ `
          if (uImpostorFogEnabled > 0.5) {
            if (uHeightFogEnabled > 0.5) {
              float fogFactor = computeSharedHeightFogFactor(
                vImpWorldPos,
                vImpFogDepth,
                uFogStart,
                uFogDensity,
                uHeightFogFalloff,
                uMaxMidFogOpacity,
                uOuterHorizonFadeStart,
                uOuterHorizonFadeEnd
              );
              if (fogFactor > 0.001) {
                gl_FragColor.rgb = mix(gl_FragColor.rgb, atmosphericFogColor(vImpWorldPos, uFogColor), fogFactor);
              }
            }
            float outerFade = 1.0 - smoothstep(uOuterHorizonFadeStart, max(uOuterHorizonFadeStart + 1.0, uOuterHorizonFadeEnd), vImpFogDepth);
            if (outerFade < 0.999) {
              vec3 rayDir = normalize(vImpWorldPos - cameraPosition);
              float skyH = clamp(rayDir.y, 0.0, 1.0);
              vec3 skyAtRay = uDirectionalFog > 0.5
                ? texture2D(uSkyView, skyUv(rayDir, 108.0)).rgb
                : mix(uFogColor, uSkyZenithColor, pow(skyH, 0.55));
              gl_FragColor.rgb = mix(skyAtRay, gl_FragColor.rgb, outerFade);
            }
          }
          #include <tonemapping_fragment>
          `,
        )
        // The custom height/Mie haze above runs in linear light before tone mapping,
        // matching real analyticNightLighting.ts. Never apply Three.js's second fog pass.
        .replace('#include <fog_fragment>', '');
    };

    this.loadBakedAtlases();

    this.mesh = new THREE.InstancedMesh(this.geometry, this.material, MAX_IMPOSTOR_INSTANCES);
    this.mesh.name = 'horizon-impostor-ring';
    this.mesh.count = 0;
    this.mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.visibilityAttr.setUsage(THREE.DynamicDrawUsage);
    this.mesh.castShadow = false;
    this.mesh.receiveShadow = false;
    this.mesh.frustumCulled = false;
    this.mesh.matrixAutoUpdate = false;
    this.mesh.updateMatrix();
    this.mesh.renderOrder = CITY_CONFIG.horizon.impostorEarlyZOrder ? RENDER_ORDER.HORIZON_IMPOSTORS : RENDER_ORDER.CITY_OPAQUE;
  }

  /**
   * Updates the far-horizon impostor ring incrementally via a persistent cell-slot pool.
   * - On `force = true` (initial load / config change / tests): builds synchronously.
   * - On `force = false` (live driving / 400 km/h): recycles exiting cell slots and drains
   *   <= 24 entering/LOD-changed cells per frame (< 0.4ms CPU, <= 32 KB/frame GPU upload),
   *   eliminating the 7.1ms / 2.27 MB single-frame recenter stall completely.
   */
  update(
    worldX: number,
    worldZ: number,
    activeChunkKeys: ReadonlySet<string>,
    force = false,
    isChunkCommitted?: (key: string) => boolean,
    uploadBudgetBytes = 315 * 1024,
  ): boolean {
    this.lastUpdateSyncedVisibility = false;
    this.mesh.visible = CITY_CONFIG.horizon.horizonImpostorsEnabled;
    if (!this.mesh.visible) return false;

    const cellSize = getCellSize(this.config);
    const stride = IMPOSTOR_REBUILD_STRIDE_CELLS;
    const ringCx = Math.round(worldX / (stride * cellSize)) * stride;
    const ringCz = Math.round(worldZ / (stride * cellSize)) * stride;
    const ringX = ringCx * cellSize;
    const ringZ = ringCz * cellSize;
    const horizonRadius = Math.max(400, Math.min(2600, CITY_CONFIG.horizon.horizonRadius));
    const eps = Math.max(0, Math.min(0.4, CITY_CONFIG.horizon.impostorInwardEpsilon));

    const needsFullReset =
      force ||
      this.highWaterCount === 0 ||
      horizonRadius !== this.lastHorizonRadius ||
      Math.abs(eps - this.lastInwardEpsilon) >= 1e-4;

    const ringMoved = ringX !== this.ringX || ringZ !== this.ringZ;

    if (!needsFullReset && !ringMoved && this.pendingRingAdds.length === 0) {
      this.syncActiveChunks(activeChunkKeys, isChunkCommitted);
      this.lastUpdateSyncedVisibility = true;
      return false;
    }

    const buildRadius = horizonRadius + stride * cellSize * Math.SQRT1_2;
    const maxCells = Math.ceil(buildRadius / cellSize);
    const maxDistSq = buildRadius * buildRadius;
    // LOD1 uses the existing stepped 3D block proxies (same opaque instanced mesh,
    // atlas PBR material, shared shadows/AO/fog). Beyond 420m, LOD2 uses one simple
    // block per building. Both tiers share this ring and never overlap per cell.
    const lod1Radius = THREE.MathUtils.clamp(CITY_CONFIG.horizon.lod1ProxyRadiusM, 130, horizonRadius);
    const lod1DetailEdge = lod1Radius + HLOD_LOD2_LOD1_DITHER_BAND_M * 0.5;
    const crownDetailSq = Math.pow(Math.min(horizonRadius, 1200), 2);
    const bayW = METRIC.bayWidth;
    const floorH = METRIC.shaftFloorHeight;
    const sidewalkY = CITY_CONFIG.streetscape.sidewalkHeight;
    const matrices = this.mesh.instanceMatrix.array;

    const dirtyAttrs = [
      this.mesh.instanceMatrix,
      this.masonryAttr,
      this.spandrelAttr,
      this.trimAttr,
      this.layoutAttr,
      this.styleAttr,
      this.boundsAttr,
      this.windowMetricsAttr,
      this.originAttr,
      this.visibilityAttr,
    ];

    const writtenSlots: number[] = [];
    let minVisSlot = MAX_IMPOSTOR_INSTANCES;
    let maxVisSlot = -1;

    const allocSlot = (): number => {
      if (this.freeSlots.length > 0) return this.freeSlots.pop()!;
      if (this.highWaterCount >= MAX_IMPOSTOR_INSTANCES) return -1;
      return this.highWaterCount++;
    };

    const writeBoxAt = (
      slot: number,
      cellKeyStr: string,
      x: number,
      bottomY: number,
      height: number,
      z: number,
      w: number,
      d: number,
      styleId: number,
      originX: number,
      originZ: number,
      masonryHex: number,
      spandrelHex: number,
      trimHex: number,
      podiumH: number,
      seed: number,
      style: ArchitecturalStyle,
      visibleByte: number,
      applyEpsilon = true,
      illuminated = false,
    ) => {
      const stylePadW =
        style === 'beaux-arts' ? 0.47 : style === 'art-deco' ? 0.46 : 0.24;
      const envPadW = applyEpsilon && eps < 0.001 ? stylePadW : 0;
      const shrinkW = applyEpsilon ? Math.max(0.4, w - eps * 2 + envPadW * 2) : w;
      const shrinkD = applyEpsilon ? Math.max(0.4, d - eps * 2 + envPadW * 2) : d;
      const shrinkH = applyEpsilon ? Math.max(0.4, height - eps) : height;
      const offset = slot * 16;
      matrices[offset] = shrinkW;
      matrices[offset + 5] = shrinkH;
      matrices[offset + 10] = shrinkD;
      matrices[offset + 12] = x;
      matrices[offset + 13] = bottomY + shrinkH * 0.5;
      matrices[offset + 14] = z;

      packColorBytes(this.masonryColors, slot * 3, masonryHex);
      packColorBytes(this.spandrelColors, slot * 3, spandrelHex);
      packColorBytes(this.trimColors, slot * 3, trimHex);

      const mOff = slot * 4;
      this.layoutMetrics[mOff] = floorH;
      this.layoutMetrics[mOff + 1] = bayW;
      this.layoutMetrics[mOff + 2] = podiumH;
      this.layoutMetrics[mOff + 3] = seed & 0x00ffffff;

      this.styleIds[slot] = styleId;
      this.tierBounds[slot * 3] = bottomY;
      this.tierBounds[slot * 3 + 1] = bottomY + height;
      this.tierBounds[slot * 3 + 2] = illuminated ? 1 : 0;
      const win = WINDOW_BLUEPRINT[style];
      this.windowMetrics[mOff] = win.width / bayW;
      this.windowMetrics[mOff + 1] = win.height / floorH;
      this.windowMetrics[mOff + 2] = win.centerY / floorH;
      this.windowMetrics[mOff + 3] = seed >>> 24;
      this.localOrigins[slot * 2] = originX;
      this.localOrigins[slot * 2 + 1] = originZ;
      this.visibilityFlags[slot] = visibleByte;
      this.tierFlags[slot] = visibleByte === IMP_VIS_LOD2_BLEND ? IMP_TIER_LOD2_BLEND
        : visibleByte === IMP_VIS_LOD1_BLEND ? IMP_TIER_LOD1_BLEND
          : visibleByte === IMP_VIS_LOD1 || visibleByte === IMP_VIS_COMMITTED_LOD1 ? IMP_TIER_LOD1
            : IMP_TIER_LOD2;
      this.instanceCellKeys[slot] = cellKeyStr;
      writtenSlots.push(slot);
    };

    const releaseCell = (key: string) => {
      const entry = this.cellToSlots.get(key);
      if (!entry) return;
      for (let i = 0; i < entry.slots.length; i++) {
        const s = entry.slots[i];
        this.visibilityFlags[s] = 0;
        this.instanceCellKeys[s] = '';
        this.freeSlots.push(s);
        if (s < minVisSlot) minVisSlot = s;
        if (s > maxVisSlot) maxVisSlot = s;
      }
      this.cellToSlots.delete(key);
    };

    const emitCell = (
      cx: number, cz: number, key: string, detailed: boolean, distSq: number,
      payload?: (typeof this.pendingRingAdds)[number]['payload'],
    ) => {
      if (this.cellToSlots.has(key)) releaseCell(key);
      const cell = payload?.cell ?? generateCell(cx, cz, this.config);
      if (cell.isPark) return;
      const wx = cx * cellSize;
      const wz = cz * cellSize;
      const committed = canHideImpostorForChunk(
        isChunkCommitted ? isChunkCommitted(key) : activeChunkKeys.has(key),
      );
      const cellDistM = Math.sqrt(distSq);
      const seamHalfBandM = HLOD_LOD2_LOD1_DITHER_BAND_M * 0.5;
      const inLod2Lod1Blend = Math.abs(cellDistM - lod1Radius) < seamHalfBandM;
      const lod2VisibleByte = cellDistM >= lod1Radius - seamHalfBandM
        ? (inLod2Lod1Blend ? IMP_VIS_LOD2_BLEND : IMP_VIS_LOD2)
        : 0;
      const lod1VisibleByte = detailed
        ? (committed
          ? IMP_VIS_COMMITTED_LOD1
          : (inLod2Lod1Blend ? IMP_VIS_LOD1_BLEND : IMP_VIS_LOD1))
        : 0;
      const layout = payload?.layout ?? computeTierLayout(cell.building);
      const palette = STYLE_PALETTES[cell.building.style];
      const sId = styleToId(cell.building.style);
      const trimHex = cell.building.style === 'international' ? palette.mullion : palette.trim;
      const baseW = cell.building.widthBays * bayW;
      const baseD = cell.building.depthBays * bayW;
      const slots: number[] = [];

      const push = (
        x: number, bottomY: number, height: number, z: number, w: number, d: number,
        styleId: number, originX: number, originZ: number, masonryHex: number,
        visibleByte: number, applyEpsilon = true, illuminated = false,
      ) => {
        if (visibleByte === 0) return;
        const slot = allocSlot();
        if (slot < 0) return;
        writeBoxAt(
          slot, key, x, bottomY, height, z, w, d, styleId, originX, originZ,
          masonryHex, palette.spandrel, trimHex, layout.baseHeight,
          cell.building.seed, cell.building.style, visibleByte, applyEpsilon, illuminated,
        );
        slots.push(slot);
      };

      if (lod2VisibleByte !== 0) {
        push(
          wx, sidewalkY, layout.totalHeight, wz, baseW, baseD, sId,
          wx - baseW * 0.5, wz - baseD * 0.5, palette.wall,
          lod2VisibleByte,
        );
      }
      if (lod1VisibleByte !== 0) {
        const firstTier = layout.shaftTiers[0];
        const lowerH = layout.baseHeight + firstTier.height;
        push(
          wx + firstTier.offsetX, sidewalkY, lowerH, wz + firstTier.offsetZ, baseW, baseD, sId,
          wx + firstTier.offsetX - baseW * 0.5, wz + firstTier.offsetZ - baseD * 0.5, palette.wall,
          lod1VisibleByte,
        );
        for (let t = 1; t < layout.shaftTiers.length; t++) {
          const tier = layout.shaftTiers[t];
          const tw = tier.widthBays * bayW;
          const td = tier.depthBays * bayW;
          push(
            wx + tier.offsetX, sidewalkY + tier.startY, tier.height, wz + tier.offsetZ, tw, td, sId,
            wx + tier.offsetX - tw * 0.5, wz + tier.offsetZ - td * 0.5, palette.wall,
            lod1VisibleByte,
          );
        }
        if (distSq <= crownDetailSq) {
          const crownBoxes = payload?.crownBoxes ?? computeRooftopSilhouetteBoxes(cell.building, layout, CITY_CONFIG.crowns);
          for (const cb of crownBoxes) {
            const cHex = cb.isSpireOrTrim || cell.building.style === 'international' ? palette.trim : palette.wall;
            push(
              wx + cb.offsetX, sidewalkY + cb.bottomY, cb.height, wz + cb.offsetZ,
              cb.width, cb.depth, 3 + sId,
              wx + cb.offsetX - cb.width * 0.5, wz + cb.offsetZ - cb.depth * 0.5,
              cHex, lod1VisibleByte, !cb.isSpireOrTrim, cb.illuminated ?? false,
            );
          }
        }
      }
      if (slots.length > 0) {
        this.cellToSlots.set(key, { slots, detailed });
      }
    };

    if (needsFullReset) {
      this.ringX = ringX;
      this.ringZ = ringZ;
      this.lastHorizonRadius = horizonRadius;
      this.lastInwardEpsilon = eps;
      this.cellToSlots.clear();
      this.freeSlots.length = 0;
      this.pendingRingAdds.length = 0;
      this.pendingRingCursor = 0;
      this.instanceCellKeys.length = 0;
      this.highWaterCount = 0;

      for (let dx = -maxCells; dx <= maxCells; dx++) {
        for (let dz = -maxCells; dz <= maxCells; dz++) {
          if (this.highWaterCount >= MAX_IMPOSTOR_INSTANCES - 8) break;
          const cx = ringCx + dx;
          const cz = ringCz + dz;
          const wx = cx * cellSize;
          const wz = cz * cellSize;
          const distSq = (wx - ringX) * (wx - ringX) + (wz - ringZ) * (wz - ringZ);
          if (distSq > maxDistSq) continue;
          emitCell(
            cx,
            cz,
            `${cx},${cz}`,
            Math.sqrt(distSq) <= lod1DetailEdge,
            distSq,
          );
        }
      }
      this.mesh.count = this.highWaterCount;
      for (const attr of dirtyAttrs) {
        attr.clearUpdateRanges();
        attr.addUpdateRange(0, this.highWaterCount * attr.itemSize);
        attr.needsUpdate = true;
        this.pendingUploadBytes += this.highWaterCount * attr.itemSize * attr.array.BYTES_PER_ELEMENT;
      }
      return true;
    }

    if (ringMoved) {
      const oldRingCx = Number.isFinite(this.ringX) ? Math.round(this.ringX / cellSize) : ringCx;
      const oldRingCz = Number.isFinite(this.ringZ) ? Math.round(this.ringZ / cellSize) : ringCz;
      const shiftCells = Math.hypot(ringCx - oldRingCx, ringCz - oldRingCz);
      this.ringX = ringX;
      this.ringZ = ringZ;
      // 1. Release only the old ring's outer annulus during normal one-cell
      // recentering (the circular symmetric difference fits inside this band).
      // Large teleports fall back to a full map scan so no stale cells survive.
      if (shiftCells > 4) {
        for (const key of this.cellToSlots.keys()) {
          const comma = key.indexOf(',');
          const cx = Number(key.slice(0, comma));
          const cz = Number(key.slice(comma + 1));
          const dxM = cx * cellSize - ringX;
          const dzM = cz * cellSize - ringZ;
          if (dxM * dxM + dzM * dzM > maxDistSq) releaseCell(key);
        }
      } else {
        const oldRadiusCells = buildRadius / cellSize;
        const bandCells = Math.ceil(shiftCells) + 2;
        const releaseIfOutside = (key: string) => {
          if (!this.cellToSlots.has(key)) return;
          const comma = key.indexOf(',');
          const cx = Number(key.slice(0, comma));
          const cz = Number(key.slice(comma + 1));
          const dxM = cx * cellSize - ringX;
          const dzM = cz * cellSize - ringZ;
          if (dxM * dxM + dzM * dzM > maxDistSq) releaseCell(key);
        };
        for (let dx = -maxCells; dx <= maxCells; dx++) {
          const zEdge = Math.sqrt(Math.max(0, oldRadiusCells * oldRadiusCells - dx * dx));
          const zStart = Math.max(0, Math.floor(zEdge) - bandCells);
          const zEnd = Math.min(maxCells, Math.ceil(zEdge) + 1);
          for (let dz = zStart; dz <= zEnd; dz++) {
            releaseIfOutside(`${oldRingCx + dx},${oldRingCz + dz}`);
            if (dz > 0) releaseIfOutside(`${oldRingCx + dx},${oldRingCz - dz}`);
          }
        }
      }
      // 2. Queue cells entering through the ring's rectangular perimeter, plus
      // the small annulus whose detailed/proxy flag can change. Avoid scanning
      // and sorting the full ~17k-cell horizon on every 38m recenter.
      this.pendingRingAdds.length = 0;
      this.pendingRingCursor = 0;
      for (let dx = -maxCells; dx <= maxCells; dx++) {
        for (let dz = -maxCells; dz <= maxCells; dz++) {
          const cx = ringCx + dx;
          const cz = ringCz + dz;
          if (Math.abs(cx - oldRingCx) <= maxCells && Math.abs(cz - oldRingCz) <= maxCells) continue;
          const wx = cx * cellSize;
          const wz = cz * cellSize;
          const distSq = (wx - ringX) * (wx - ringX) + (wz - ringZ) * (wz - ringZ);
          if (distSq > maxDistSq) continue;
          const key = `${cx},${cz}`;
          this.pendingRingAdds.push({ cx, cz, key, detailed: Math.sqrt(distSq) <= lod1DetailEdge, distSq });
        }
      }
      const detailBandCells = Math.ceil((lod1DetailEdge + cellSize * 2) / cellSize);
      for (let dx = -detailBandCells; dx <= detailBandCells; dx++) {
        for (let dz = -detailBandCells; dz <= detailBandCells; dz++) {
          const cx = ringCx + dx;
          const cz = ringCz + dz;
          const wx = cx * cellSize;
          const wz = cz * cellSize;
          const distSq = (wx - ringX) * (wx - ringX) + (wz - ringZ) * (wz - ringZ);
          if (distSq > maxDistSq) continue;
          const key = `${cx},${cz}`;
          const detailed = Math.sqrt(distSq) <= lod1DetailEdge;
          const existing = this.cellToSlots.get(key);
          if (!existing || existing.detailed !== detailed) {
            this.pendingRingAdds.push({ cx, cz, key, detailed, distSq });
          }
        }
      }
      this.pendingRingAdds.sort((a, b) => a.distSq - b.distSq);
    }

    if (ringMoved) {
      this.syncActiveChunks(activeChunkKeys, isChunkCommitted);
      this.lastUpdateSyncedVisibility = true;
    }

    // 3. Time-slice entering cell uploads: <= 16 cells/frame, leaving time for city streaming.
    const bytesPerSlot = 127;
    const estimateItemBytes = (item: (typeof this.pendingRingAdds)[number]): number => {
      if (item.estimatedBytes !== undefined) return item.estimatedBytes;
      const oldCount = this.cellToSlots.get(item.key)?.slots.length ?? 0;
      const cell = generateCell(item.cx, item.cz, this.config);
      if (cell.isPark) {
        item.payload = { cell, layout: computeTierLayout(cell.building) };
        item.estimatedBytes = oldCount;
        return oldCount;
      }
      const layout = computeTierLayout(cell.building);
      let slots = Math.sqrt(item.distSq) >= lod1Radius - HLOD_LOD2_LOD1_DITHER_BAND_M * 0.5 ? 1 : 0;
      if (item.detailed) {
        slots += layout.shaftTiers.length;
        let crownBoxes: ReturnType<typeof computeRooftopSilhouetteBoxes> | undefined;
        if (item.distSq <= crownDetailSq) {
          crownBoxes = computeRooftopSilhouetteBoxes(cell.building, layout, CITY_CONFIG.crowns);
          slots += crownBoxes.length;
        }
        item.payload = { cell, layout, crownBoxes };
      } else {
        item.payload = { cell, layout };
      }
      item.estimatedBytes = Math.max(slots, oldCount) * bytesPerSlot + oldCount;
      return item.estimatedBytes;
    };
    // `emitCell` initializes each new slot from the current commit state. Live
    // city commit changes are synchronized by main.ts once per committed frame;
    // avoid a second full instance scan while a ring queue is draining.
    let remainingUploadBytes = Math.max(0, uploadBudgetBytes - this.pendingUploadBytes);
    const maxCellsPerFrame = 16;
    let drained = 0;
    while (this.pendingRingCursor < this.pendingRingAdds.length && drained < maxCellsPerFrame) {
      const item = this.pendingRingAdds[this.pendingRingCursor];
      const estimatedBytes = estimateItemBytes(item);
      if (estimatedBytes > remainingUploadBytes) break;
      this.pendingRingCursor += 1;
      emitCell(item.cx, item.cz, item.key, item.detailed, item.distSq, item.payload);
      remainingUploadBytes -= estimatedBytes;
      drained += 1;
    }
    if (this.pendingRingCursor >= this.pendingRingAdds.length) {
      this.pendingRingAdds.length = 0;
      this.pendingRingCursor = 0;
    }

    this.mesh.count = this.highWaterCount;
    if (writtenSlots.length > 0) {
      // Merge into disjoint contiguous runs so scattered recycled slots NEVER bridge gaps into MB uploads!
      writtenSlots.sort((a, b) => a - b);
      let runStart = writtenSlots[0];
      let runEnd = runStart;
      const flushRun = (s: number, e: number) => {
        const span = e - s + 1;
        for (const attr of dirtyAttrs) {
          attr.addUpdateRange(s * attr.itemSize, span * attr.itemSize);
          attr.needsUpdate = true;
          this.pendingUploadBytes += span * attr.itemSize * attr.array.BYTES_PER_ELEMENT;
        }
      };
      for (let i = 1; i < writtenSlots.length; i++) {
        const sl = writtenSlots[i];
        if (sl <= runEnd + 2) {
          runEnd = sl;
        } else {
          flushRun(runStart, runEnd);
          runStart = runEnd = sl;
        }
      }
      flushRun(runStart, runEnd);
    } else if (maxVisSlot >= minVisSlot) {
      const span = maxVisSlot - minVisSlot + 1;
      this.visibilityAttr.addUpdateRange(minVisSlot, span);
      this.visibilityAttr.needsUpdate = true;
      this.pendingUploadBytes += span;
    }

    return drained > 0 || ringMoved;
  }

  needsRecenter(worldX: number, worldZ: number): boolean {
    if (!this.mesh.visible) return false;
    // Always keep draining queued entering horizon cells until the ring is 100% populated!
    if (this.pendingRingCursor < this.pendingRingAdds.length) return true;
    const halfStride = IMPOSTOR_REBUILD_STRIDE_CELLS * getCellSize(this.config) * 0.5;
    return (
      worldX < this.ringX - halfStride || worldX >= this.ringX + halfStride ||
      worldZ < this.ringZ - halfStride || worldZ >= this.ringZ + halfStride
    );
  }

  /** Returns the exact count of currently visible horizon instances across both proxy tiers. */
  getVisibleInstanceCount(): number {
    if (!this.mesh.visible) return 0;
    let visible = 0;
    for (let i = 0; i < this.mesh.count; i++) {
      if (this.visibilityFlags[i] >= 64) visible += 1;
    }
    return visible;
  }

  /** One-shot audit snapshot of the mutually exclusive cell representations. */
  getHlodTierCounts(isChunkCommitted: (key: string) => boolean): HlodTierCounts {
    const counts: HlodTierCounts = { lod0HeroCells: 0, lod1ProxyCells: 0, lod2HorizonCells: 0, trackedCells: this.cellToSlots.size };
    for (const [key, entry] of this.cellToSlots) {
      if (isChunkCommitted(key)) {
        counts.lod0HeroCells++;
      } else if (entry.slots.length && this.visibilityFlags[entry.slots[0]] >= 64) {
        if (entry.detailed) counts.lod1ProxyCells++;
        else counts.lod2HorizonCells++;
      }
    }
    return counts;
  }

  /** Per-cell representation label for deterministic motion-audit oscillation checks. */
  getCellRepresentationTierForAudit(key: string, isChunkCommitted: (key: string) => boolean): 'lod0' | 'lod1' | 'lod2' | 'none' {
    if (isChunkCommitted(key)) return 'lod0';
    const entry = this.cellToSlots.get(key);
    if (!entry || entry.slots.length === 0) return 'none';
    const visible = entry.slots.some((slot) => this.visibilityFlags[slot] >= 64);
    if (!visible) return 'none';
    return entry.detailed ? 'lod1' : 'lod2';
  }

  syncActiveChunks(
    activeChunkKeys: ReadonlySet<string>,
    isChunkCommitted?: (key: string) => boolean,
  ): void {
    let start = this.mesh.count;
    let end = -1;
    const updateCell = (key: string, committed: boolean) => {
      const entry = this.cellToSlots.get(key);
      if (!entry) return;
      for (const i of entry.slots) {
        const tier = this.tierFlags[i];
        const target = committed
          ? ((tier === IMP_TIER_LOD1 || tier === IMP_TIER_LOD1_BLEND) && isChunkCommitted
            ? IMP_VIS_COMMITTED_LOD1
            : 0)
          : (tier === IMP_TIER_LOD2_BLEND ? IMP_VIS_LOD2_BLEND
            : tier === IMP_TIER_LOD1_BLEND ? IMP_VIS_LOD1_BLEND
              : tier === IMP_TIER_LOD1 ? IMP_VIS_LOD1
                : IMP_VIS_LOD2);
        if (this.visibilityFlags[i] !== target) {
          this.visibilityFlags[i] = target;
          start = Math.min(start, i);
          end = Math.max(end, i);
        }
      }
    };

    // City commits change for only a few of the ~17k horizon cells per frame.
    // Track per-cell state so we inspect the small active city set and update
    // only slots whose LOD0 handoff state changed, rather than scanning every
    // impostor instance on each ring recenter.
    for (const key of activeChunkKeys) {
      const committed = canHideImpostorForChunk(isChunkCommitted ? isChunkCommitted(key) : true);
      if (this.committedCellState.get(key) === committed) continue;
      this.committedCellState.set(key, committed);
      updateCell(key, committed);
    }
    for (const [key, committed] of this.committedCellState) {
      if (activeChunkKeys.has(key)) continue;
      this.committedCellState.delete(key);
      if (committed) updateCell(key, false);
    }
    if (end >= start) {
      this.visibilityAttr.addUpdateRange(start, end - start + 1);
      this.visibilityAttr.needsUpdate = true;
      this.pendingUploadBytes += (end - start + 1) * this.visibilityAttr.itemSize * this.visibilityAttr.array.BYTES_PER_ELEMENT;
    }
  }

  takeUploadedBufferBytes(): number {
    const bytes = this.pendingUploadBytes;
    this.pendingUploadBytes = 0;
    return bytes;
  }

  /** Syncs scene lighting, fog bounds, renderOrder, and live uniforms with zero rebuilds. */
  applyLiveConfig(): void {
    this.mesh.visible = CITY_CONFIG.horizon.horizonImpostorsEnabled;
    this.mesh.renderOrder = CITY_CONFIG.horizon.impostorEarlyZOrder ? RENDER_ORDER.HORIZON_IMPOSTORS : RENDER_ORDER.CITY_OPAQUE;
    // Keep scene-environment specular energy on the exact real-building scale. The
    // previous 0.72 multiplier made dusk/night roof and curtain-wall highlights dimmer
    // across the live swap than the real material envMapIntensity in ManhattanBuildingGenerator.
    this.material.envMapIntensity = CITY_CONFIG.lighting.envMapIntensity;

    const u = this.uniforms;
    u.uShaderLodDistance.value = CITY_CONFIG.horizon.shaderLodDistance;
    u.uFarBloomAttenuation.value = CITY_CONFIG.horizon.farBloomAttenuation;
    u.uOpenGlassArea.value = CITY_CONFIG.horizon.openGlassArea;
    u.uSidewalkY.value = CITY_CONFIG.streetscape.sidewalkHeight;
    u.uImpostorFogEnabled.value = CITY_CONFIG.horizon.impostorFogEnabled && !CITY_CONFIG.diagnostics.seamCalibrationMode ? 1.0 : 0.0;
    u.uVertexAoIntensity.value = CITY_CONFIG.horizon.impostorVertexAoIntensity;
    u.uLod0HeroRadiusM.value = CITY_CONFIG.streaming.chunkLoadRadius;
    u.uLod1ProxyRadiusM.value = CITY_CONFIG.horizon.lod1ProxyRadiusM;
    u.uLod2Lod1BandM.value = HLOD_LOD2_LOD1_DITHER_BAND_M;

    const angles = getSunAngles();
    const az = THREE.MathUtils.degToRad(angles.sunAzimuth);
    const el = THREE.MathUtils.degToRad(angles.sunElevation);
    const sunX = Math.cos(el) * Math.sin(az);
    const sunY = Math.sin(el);
    const sunZ = Math.cos(el) * Math.cos(az);
    const invSunY = 1 / Math.max(sunY, 0.25);
    u.uSunPerMeter.value.set(sunX * invSunY, sunZ * invSunY);
    u.uSkyZenithColor.value.set(CITY_CONFIG.skyDome.zenithColor);
  }

  private loadBakedAtlases(): void {
    if (typeof window === 'undefined' || typeof Image === 'undefined') return;
    const loader = new THREE.TextureLoader();
    const specs: Array<{ url: string; uniform: string; isSrgb: boolean }> = [
      { url: '/assets/impostors/impostor_albedo_ao.png', uniform: 'uAtlasAlbedoAo', isSrgb: true },
      { url: '/assets/impostors/impostor_normal_orm.png', uniform: 'uAtlasNormalOrm', isSrgb: false },
      { url: '/assets/impostors/impostor_window_mask.png', uniform: 'uAtlasWindowMask', isSrgb: false },
    ];
    let loaded = 0;
    const parsedAniso = parseInt(String(CITY_CONFIG.materials.anisotropyCap), 10);
    const maxAniso = Math.min(4, Number.isFinite(parsedAniso) && parsedAniso > 0 ? parsedAniso : 4);
    for (const s of specs) {
      loader.load(
        s.url,
        (tex) => {
          if (this.disposed) {
            tex.dispose();
            return;
          }
          tex.colorSpace = s.isSrgb ? THREE.SRGBColorSpace : THREE.NoColorSpace;
          tex.wrapS = THREE.ClampToEdgeWrapping;
          tex.wrapT = THREE.ClampToEdgeWrapping;
          tex.minFilter = THREE.LinearMipmapLinearFilter;
          tex.magFilter = THREE.LinearFilter;
          tex.generateMipmaps = true;
          tex.anisotropy = maxAniso;
          tex.needsUpdate = true;
          this.atlasTextures.push(tex);
          this.uniforms[s.uniform].value = tex;
          loaded += 1;
          if (loaded === specs.length) {
            this.uniforms.uAtlasEnabled.value = 1.0;
          }
        },
        undefined,
        () => {
          // Keep fallback active if atlases are absent.
        },
      );
    }
  }

  dispose(): void {
    this.disposed = true;
    for (const tex of this.atlasTextures) tex.dispose();
    this.atlasTextures.length = 0;
    this.shadowHeightMap.dispose();
    this.geometry.dispose();
    this.material.dispose();
    this.mesh.dispose();
  }
}
