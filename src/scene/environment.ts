import * as THREE from 'three';
import { CITY_CONFIG, getSunAngles, MAX_SHADOW_FADE_END, SHADOW_HALF_EXTENT } from '../config/cityConfig';
import { SHADOW_FADE_UNIFORMS } from '../lighting/analyticNightLighting';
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
   * Keeps the tight shadow frustum centered on the player, snapped to prevent shimmering.
   * Returns true if the light target actually moved (so the caller can trigger shadowMap.needsUpdate).
   */
  updateShadowTarget: (worldX: number, worldZ: number, forwardX?: number, forwardZ?: number,
    forwardOffsetM?: number) => boolean;
  /** Applies live CITY_CONFIG.fogSync and CITY_CONFIG.lighting changes with zero rebuild. */
  applyLiveConfig: (renderer?: THREE.WebGLRenderer) => void;
  dispose: () => void;
}

const horizonColScratch = new THREE.Color();

const SUN_AZIMUTH_RAD = THREE.MathUtils.degToRad(35);
const SUN_ELEVATION_RAD = THREE.MathUtils.degToRad(32);
const SUN_DISTANCE = 220;
const SHADOW_MAP_SIZE = 2048;
const SHADOW_TEXEL_SIZE = (SHADOW_HALF_EXTENT * 2) / SHADOW_MAP_SIZE;
// Snap to exact integer multiples of shadow-map texels so moving across chunks never shimmers shadows.
// 223 shadow texels = ~23.97m at the 2048² / 220m shadow map. This halves
// cached-map rebakes while keeping each snap exactly aligned to shadow texels.
const SHADOW_SNAP_METERS = 223 * SHADOW_TEXEL_SIZE;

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

  const sunLight = new THREE.DirectionalLight(0xfff2dc, 2.5);
  sunLight.position.copy(sunOffset);
  sunLight.castShadow = true;
  sunLight.shadow.mapSize.set(2048, 2048);
  sunLight.shadow.camera.near = 25;
  sunLight.shadow.camera.far = 480;
  sunLight.shadow.camera.left = -SHADOW_HALF_EXTENT;
  sunLight.shadow.camera.right = SHADOW_HALF_EXTENT;
  sunLight.shadow.camera.top = SHADOW_HALF_EXTENT;
  sunLight.shadow.camera.bottom = -SHADOW_HALF_EXTENT;
  sunLight.shadow.bias = -0.0005;
  sunLight.shadow.normalBias = 0.02;

  scene.add(sunLight);
  scene.add(sunLight.target);
  sunLight.target.matrixAutoUpdate = false;
  sunLight.target.updateMatrix();

  let lastSnapX = 0;
  let lastSnapZ = 0;
  SHADOW_FADE_UNIFORMS.uShadowCenter.value.set(0, 0, 0);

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

    if (CITY_CONFIG.fogSync.enabled && !CITY_CONFIG.diagnostics.seamCalibrationMode) {
      if (scene.fog instanceof THREE.Fog) {
        scene.fog.color.copy(horizonCol);
        scene.fog.near = CITY_CONFIG.fogSync.fogNear;
        scene.fog.far = Math.max(CITY_CONFIG.fogSync.fogNear + 10, CITY_CONFIG.fogSync.fogFar);
      } else {
        scene.fog = new THREE.Fog(
          horizonCol.clone(),
          CITY_CONFIG.fogSync.fogNear,
          Math.max(CITY_CONFIG.fogSync.fogNear + 10, CITY_CONFIG.fogSync.fogFar),
        );
      }
    } else {
      scene.fog = null;
    }

    // Lighting, Hemisphere sky/ground bounce, & PMREM environment parity
    const l = CITY_CONFIG.lighting;
    sunLight.visible = l.enabled;
    hemiLight.visible = l.enabled;
    ambientLight.visible = l.enabled;
    sunLight.color.set(l.sunColor);
    sunLight.intensity = l.sunIntensity * l.sunContrastScale;
    hemiLight.color.set(l.hemiSkyColor);
    hemiLight.groundColor.set(l.hemiGroundColor);
    hemiLight.intensity = l.hemiIntensity * l.ambientFillScale;
    ambientLight.color.set(l.ambientColor);
    ambientLight.intensity = l.ambientIntensity * l.ambientFillScale;
    const shadowToggleChanged = sunLight.castShadow !== l.shadowsEnabled;
    sunLight.castShadow = l.shadowsEnabled;
    sunLight.shadow.intensity = THREE.MathUtils.clamp(l.shadowDarkness, 0, 1);
    const fadeEnd = THREE.MathUtils.clamp(
      Number.isFinite(l.shadowFadeEnd) ? l.shadowFadeEnd : MAX_SHADOW_FADE_END,
      1,
      MAX_SHADOW_FADE_END,
    );
    SHADOW_FADE_UNIFORMS.uShadowFadeEnd.value = fadeEnd;
    SHADOW_FADE_UNIFORMS.uShadowFadeStart.value = THREE.MathUtils.clamp(
      Number.isFinite(l.shadowFadeStart) ? l.shadowFadeStart : fadeEnd * (2 / 3),
      0,
      fadeEnd - 1,
    );
    scene.environmentIntensity = l.envMapIntensity * l.ambientFillScale;

    updateSunVector();
    const sunDirectionChanged = sunLight.position.x !== lastSnapX + sunOffset.x ||
      sunLight.position.y !== sunOffset.y || sunLight.position.z !== lastSnapZ + sunOffset.z;
    sunLight.position.set(lastSnapX + sunOffset.x, sunOffset.y, lastSnapZ + sunOffset.z);
    sunLight.target.position.set(lastSnapX, 0, lastSnapZ);
    sunLight.target.updateMatrix();
    sunLight.target.updateMatrixWorld();

    if (targetRenderer) {
      targetRenderer.toneMappingExposure = l.exposure;
      targetRenderer.shadowMap.enabled = l.shadowsEnabled;
      targetRenderer.shadowMap.autoUpdate = l.shadowAutoUpdate;
      if (shadowToggleChanged || sunDirectionChanged) targetRenderer.shadowMap.needsUpdate = true;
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
    const anchorX = worldX + dirX * Math.max(0, forwardOffsetM);
    const anchorZ = worldZ + dirZ * Math.max(0, forwardOffsetM);
    // The feather must follow the player continuously; only the shadow camera
    // target is quantized to texels to keep the cached map stable.
    SHADOW_FADE_UNIFORMS.uShadowCenter.value.set(anchorX, 0, anchorZ);
    const snapX = Math.round(anchorX / SHADOW_SNAP_METERS) * SHADOW_SNAP_METERS;
    const snapZ = Math.round(anchorZ / SHADOW_SNAP_METERS) * SHADOW_SNAP_METERS;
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
