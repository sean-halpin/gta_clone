import * as THREE from 'three';
import {
  CITY_CONFIG,
  getSunAngles,
  MAX_SHADOW_FADE_END,
  MAX_SHADOW_FADE_END_AAA,
  SHADOW_HALF_EXTENT,
  SHADOW_HALF_EXTENT_AAA,
  type ShadowMode,
} from '../config/cityConfig';
import { SHADOW_FADE_UNIFORMS } from '../lighting/analyticNightLighting';
import { HORIZON_SHADOW_UNIFORMS } from '../lighting/horizonShadow';
import { type CityConfig, getCellSize } from '../world/config';
import { AtmosphericSky } from './atmosphericSky';
import type { FarSunOcclusion } from './skyFlare';

export interface EnvironmentController {
  sunLight: THREE.DirectionalLight;
  hemiLight: THREE.HemisphereLight;
  ambientLight: THREE.AmbientLight;
  readonly sky: AtmosphericSky | undefined;
  updateSky: (camera: THREE.PerspectiveCamera, dt: number, time: number, quietFrame: boolean,
    farOccluded?: FarSunOcclusion) => void;
  /**
   * Keeps the tight shadow frustum centered on the player, snapped to exact texel multiples
   * with spatial hysteresis so stationary hovering & small mouse turns trigger 0 rebakes.
   * Returns true if the light target actually moved (so the caller can trigger shadowMap.needsUpdate).
   */
  updateShadowTarget: (worldX: number, worldZ: number, forwardX?: number, forwardZ?: number,
    forwardOffsetM?: number) => boolean;
  /** Applies live CITY_CONFIG.fogSync and CITY_CONFIG.lighting changes with zero rebuild. */
  applyLiveConfig: (renderer?: THREE.WebGLRenderer) => void;
  dispose: () => void;
}

export interface ShadowModeMetrics {
  mode: ShadowMode;
  mapSize: number;
  halfExtent: number;
  spanMeters: number;
  texelSizeMeters: number;
  snapMeters: number;
  fadeStart: number;
  fadeEnd: number;
  freeFlyLeadMeters: number;
  bias: number;
  normalBias: number;
}

export function getShadowModeMetrics(mode: ShadowMode, maxTextureSize = 4096): ShadowModeMetrics {
  if (mode === 'legacy') {
    const mapSize = 2048;
    const halfExtent = SHADOW_HALF_EXTENT;
    const texelSizeMeters = (halfExtent * 2) / mapSize;
    return {
      mode,
      mapSize,
      halfExtent,
      spanMeters: halfExtent * 2,
      texelSizeMeters,
      snapMeters: 223 * texelSizeMeters, // ~23.97 m
      fadeStart: 60,
      fadeEnd: 90,
      freeFlyLeadMeters: 0,
      bias: -0.0005,
      normalBias: 0.02,
    };
  }
  const mapSize = Math.min(4096, Math.max(2048, maxTextureSize));
  const halfExtent = SHADOW_HALF_EXTENT_AAA;
  const texelSizeMeters = (halfExtent * 2) / mapSize;
  return {
    mode,
    mapSize,
    halfExtent,
    spanMeters: halfExtent * 2,
    texelSizeMeters,
    snapMeters: Math.max(1, Math.round(28 / texelSizeMeters)) * texelSizeMeters, // ~28 m texel-exact
    fadeStart: 155,
    fadeEnd: 215,
    freeFlyLeadMeters: 45,
    bias: -0.0004,
    normalBias: 0.025,
  };
}

const horizonColScratch = new THREE.Color();

const SUN_AZIMUTH_RAD = THREE.MathUtils.degToRad(35);
const SUN_ELEVATION_RAD = THREE.MathUtils.degToRad(32);
// Placed far enough along the sun ray that 180 m towers 100 m behind the camera
// never clip shadow.camera.near at steep elevations while keeping ample far margin.
const SUN_DISTANCE = 360;

export function setupEnvironment(
  scene: THREE.Scene,
  config: CityConfig,
  renderer?: THREE.WebGLRenderer,
): EnvironmentController {
  const skyColor = new THREE.Color(config.skyColor);
  scene.background = skyColor;

  const cellSize = getCellSize(config);
  const maxViewDistance = config.viewRadius * cellSize;
  scene.fog = new THREE.Fog(skyColor, maxViewDistance * 0.45, maxViewDistance * 0.98);

  let sky = renderer ? new AtmosphericSky(renderer, scene, config) : undefined;

  // 1. Hemisphere sky/ground bounce + subtle twilight canyon AmbientLight floor.
  const hemiLight = new THREE.HemisphereLight(0x87b8de, 0x2b2927, 0.8);
  hemiLight.position.set(0, 200, 0);
  scene.add(hemiLight);

  const ambientLight = new THREE.AmbientLight(
    CITY_CONFIG.lighting.ambientColor,
    CITY_CONFIG.lighting.ambientIntensity,
  );
  scene.add(ambientLight);

  // 2. Low-angle directional sunlight (~35° azimuth, ~32° elevation) for street-canyon contrast.
  const sunOffset = new THREE.Vector3(
    Math.cos(SUN_ELEVATION_RAD) * Math.sin(SUN_AZIMUTH_RAD) * SUN_DISTANCE,
    Math.sin(SUN_ELEVATION_RAD) * SUN_DISTANCE,
    Math.cos(SUN_ELEVATION_RAD) * Math.cos(SUN_AZIMUTH_RAD) * SUN_DISTANCE,
  );

  const rawMaxTexSize = renderer?.capabilities.maxTextureSize ?? 4096;
  const shadowResOverride =
    typeof window !== 'undefined'
      ? Number(new URLSearchParams(window.location.search).get('shadowRes') ?? 0)
      : 0;
  // Cap runtime directional shadow map at 2048² by default (4× cheaper rebakes on M1 Pro while
  // preserving the full aaa-extended 155–215 m fade span). Opt into 4096² with ?shadowRes=4096.
  const maxTexSize = shadowResOverride === 4096 ? rawMaxTexSize : Math.min(2048, rawMaxTexSize);
  let activeShadowMode: ShadowMode = CITY_CONFIG.lighting.shadowMode;
  let activeMetrics = getShadowModeMetrics(activeShadowMode, maxTexSize);

  const sunLight = new THREE.DirectionalLight(0xfff2dc, 2.5);
  sunLight.position.copy(sunOffset);
  sunLight.castShadow = true;
  sunLight.shadow.mapSize.set(activeMetrics.mapSize, activeMetrics.mapSize);
  sunLight.shadow.camera.near = 10;
  sunLight.shadow.camera.far = activeShadowMode === 'aaa-extended' ? 760 : 680;
  sunLight.shadow.camera.left = -activeMetrics.halfExtent;
  sunLight.shadow.camera.right = activeMetrics.halfExtent;
  sunLight.shadow.camera.top = activeMetrics.halfExtent;
  sunLight.shadow.camera.bottom = -activeMetrics.halfExtent;
  sunLight.shadow.bias = activeMetrics.bias;
  sunLight.shadow.normalBias = activeMetrics.normalBias;

  scene.add(sunLight);
  scene.add(sunLight.target);
  sunLight.target.matrixAutoUpdate = false;
  sunLight.target.updateMatrix();

  let lastSnapX = 0;
  let lastSnapZ = 0;
  SHADOW_FADE_UNIFORMS.uShadowCenter.value.set(0, 0, 0);

  const applyShadowModeGeometry = (mode: ShadowMode, targetRenderer?: THREE.WebGLRenderer): boolean => {
    const rendererMaxTex = targetRenderer?.capabilities.maxTextureSize ?? maxTexSize;
    const next = getShadowModeMetrics(mode, rendererMaxTex);
    const changed = mode !== activeShadowMode || sunLight.shadow.mapSize.x !== next.mapSize;
    activeShadowMode = mode;
    activeMetrics = next;
    HORIZON_SHADOW_UNIFORMS.uShadowMode.value = mode === 'aaa-extended' ? 1.0 : 0.0;
    if (!changed) return false;

    if (sunLight.shadow.map) {
      sunLight.shadow.map.dispose();
      sunLight.shadow.map = null;
    }
    sunLight.shadow.mapSize.set(next.mapSize, next.mapSize);
    sunLight.shadow.camera.left = -next.halfExtent;
    sunLight.shadow.camera.right = next.halfExtent;
    sunLight.shadow.camera.top = next.halfExtent;
    sunLight.shadow.camera.bottom = -next.halfExtent;
    sunLight.shadow.camera.near = 10;
    sunLight.shadow.camera.far = mode === 'aaa-extended' ? 760 : 680;
    sunLight.shadow.camera.updateProjectionMatrix();
    sunLight.shadow.bias = next.bias;
    sunLight.shadow.normalBias = next.normalBias;
    return true;
  };

  const updateSunVector = () => {
    const angles = getSunAngles();
    const az = THREE.MathUtils.degToRad(angles.sunAzimuth);
    const el = THREE.MathUtils.degToRad(angles.sunElevation);
    sunOffset.set(
      Math.cos(el) * Math.sin(az) * SUN_DISTANCE,
      Math.sin(el) * SUN_DISTANCE,
      Math.cos(el) * Math.cos(az) * SUN_DISTANCE,
    );
  };

  const applyLiveConfig = (targetRenderer?: THREE.WebGLRenderer): void => {
    // Fog & sky dome horizon synchronization (module-level scratch color avoids per-frame allocations).
    const horizonCol = horizonColScratch.set(
      CITY_CONFIG.fogSync.enabled ? CITY_CONFIG.fogSync.fogColor : CITY_CONFIG.skyDome.horizonColor,
    );
    if (scene.background instanceof THREE.Color) {
      scene.background.copy(horizonCol);
    } else {
      scene.background = horizonCol.clone();
    }

    if (!sky && targetRenderer) sky = new AtmosphericSky(targetRenderer, scene, config);
    sky?.applyConfig();

    // Keep THREE.Fog attached during normal operation (pushing near/far far out when disabled)
    // so toggling fogSync.enabled never flips USE_FOG and recompiles ~25 shader programs.
    const fogActive = CITY_CONFIG.fogSync.enabled && !CITY_CONFIG.diagnostics.seamCalibrationMode;
    if (CITY_CONFIG.diagnostics.seamCalibrationMode) {
      scene.fog = null;
    } else if (fogActive) {
      const fogNear = CITY_CONFIG.fogSync.fogNear;
      const fogFar = Math.max(fogNear + 10, CITY_CONFIG.fogSync.fogFar);
      if (scene.fog instanceof THREE.Fog) {
        scene.fog.color.copy(horizonCol);
        scene.fog.near = fogNear;
        scene.fog.far = fogFar;
      } else {
        scene.fog = new THREE.Fog(horizonCol.clone(), fogNear, fogFar);
      }
    } else {
      if (scene.fog instanceof THREE.Fog) {
        scene.fog.color.copy(horizonCol);
        scene.fog.near = 1e7;
        scene.fog.far = 2e7;
      } else {
        scene.fog = new THREE.Fog(horizonCol.clone(), 1e7, 2e7);
      }
    }

    // Lighting, Hemisphere sky/ground bounce, & PMREM environment parity.
    // Zero intensities instead of toggling light.visible / shadowMap.enabled / castShadow
    // so shader programs never recompile with NUM_DIR_LIGHTS=0 or non-shadow variants.
    const l = CITY_CONFIG.lighting;
    const shadowModeChanged = applyShadowModeGeometry(l.shadowMode, targetRenderer);
    const lightMul = l.enabled ? 1 : 0;
    sunLight.visible = true;
    hemiLight.visible = true;
    ambientLight.visible = true;
    sunLight.color.set(l.sunColor);
    sunLight.intensity = l.sunIntensity * l.sunContrastScale * lightMul;
    hemiLight.color.set(l.hemiSkyColor);
    hemiLight.groundColor.set(l.hemiGroundColor);
    hemiLight.intensity = l.hemiIntensity * l.ambientFillScale * lightMul;
    ambientLight.color.set(l.ambientColor);
    ambientLight.intensity = l.ambientIntensity * l.ambientFillScale * lightMul;
    const shadowIntensityTarget = l.shadowsEnabled && l.enabled ? THREE.MathUtils.clamp(l.shadowDarkness, 0, 1) : 0;
    const shadowToggleChanged = (sunLight.shadow.intensity > 0) !== (shadowIntensityTarget > 0);
    sunLight.castShadow = true;
    sunLight.shadow.intensity = shadowIntensityTarget;
    const maxFade = l.shadowMode === 'aaa-extended' ? MAX_SHADOW_FADE_END_AAA : MAX_SHADOW_FADE_END;
    const fadeEnd = THREE.MathUtils.clamp(
      Number.isFinite(l.shadowFadeEnd) ? l.shadowFadeEnd : activeMetrics.fadeEnd,
      1,
      maxFade,
    );
    const fadeStart = THREE.MathUtils.clamp(
      Number.isFinite(l.shadowFadeStart) ? l.shadowFadeStart : activeMetrics.fadeStart,
      0,
      fadeEnd - 1,
    );
    SHADOW_FADE_UNIFORMS.uShadowFadeEnd.value = fadeEnd;
    SHADOW_FADE_UNIFORMS.uShadowFadeStart.value = fadeStart;
    scene.environmentIntensity = l.envMapIntensity * l.ambientFillScale * lightMul;

    updateSunVector();
    const sunDirectionChanged = sunLight.position.x !== lastSnapX + sunOffset.x ||
      sunLight.position.y !== sunOffset.y || sunLight.position.z !== lastSnapZ + sunOffset.z;
    sunLight.position.set(lastSnapX + sunOffset.x, sunOffset.y, lastSnapZ + sunOffset.z);
    sunLight.target.position.set(lastSnapX, 0, lastSnapZ);
    sunLight.target.updateMatrix();
    sunLight.target.updateMatrixWorld();

    if (targetRenderer) {
      targetRenderer.toneMappingExposure = l.exposure;
      targetRenderer.shadowMap.enabled = true;
      targetRenderer.shadowMap.autoUpdate = l.shadowAutoUpdate;
      if (l.shadowsEnabled && (shadowToggleChanged || sunDirectionChanged || shadowModeChanged)) {
        targetRenderer.shadowMap.needsUpdate = true;
      }
    }
  };

  const updateShadowTarget = (
    worldX: number,
    worldZ: number,
    forwardX = 0,
    forwardZ = 1,
    forwardOffsetM = 0,
  ): boolean => {
    const forwardLength = Math.hypot(forwardX, forwardZ);
    const dirX = forwardLength > 1e-4 ? forwardX / forwardLength : 0;
    const dirZ = forwardLength > 1e-4 ? forwardZ / forwardLength : 1;
    const effectiveOffset = Math.max(0, forwardOffsetM);
    const anchorX = worldX + dirX * effectiveOffset;
    const anchorZ = worldZ + dirZ * effectiveOffset;
    // The feather follows the snapped/biased anchor continuously so edges stay smooth.
    SHADOW_FADE_UNIFORMS.uShadowCenter.value.set(anchorX, 0, anchorZ);
    const snapMeters = activeMetrics.snapMeters;
    // Spatial hysteresis: only re-snap when moving past 0.85 * snapMeters (~24m at 28m stride)
    // so stationary hovering and small camera turns (<15°) trigger 0 shadow rebakes.
    if (Math.hypot(anchorX - lastSnapX, anchorZ - lastSnapZ) < snapMeters * 0.85) {
      return false;
    }
    const snapX = Math.round(anchorX / snapMeters) * snapMeters;
    const snapZ = Math.round(anchorZ / snapMeters) * snapMeters;
    if (snapX === lastSnapX && snapZ === lastSnapZ) {
      return false;
    }
    lastSnapX = snapX;
    lastSnapZ = snapZ;

    sunLight.target.position.set(snapX, 0, snapZ);
    sunLight.position.set(snapX + sunOffset.x, sunOffset.y, snapZ + sunOffset.z);
    sunLight.target.updateMatrix();
    sunLight.target.updateMatrixWorld();
    return true;
  };

  return {
    sunLight,
    hemiLight,
    ambientLight,
    updateShadowTarget,
    applyLiveConfig,
    get sky() { return sky; },
    updateSky: (camera, dt, time, quietFrame, farOccluded) => {
      const flash = sky?.update(camera, dt, time, quietFrame, farOccluded) ?? 0;
      ambientLight.intensity = CITY_CONFIG.lighting.ambientIntensity * CITY_CONFIG.lighting.ambientFillScale + flash * 0.18;
    },
    dispose: () => sky?.dispose(),
  };
}
