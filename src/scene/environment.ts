import * as THREE from 'three';
import { CITY_CONFIG } from '../config/cityConfig';
import { type CityConfig, getCellSize } from '../world/config';

export interface EnvironmentController {
  sunLight: THREE.DirectionalLight;
  hemiLight: THREE.HemisphereLight;
  /**
   * Keeps the tight shadow frustum centered on the player, snapped to prevent shimmering.
   * Returns true if the light target actually moved (so the caller can trigger shadowMap.needsUpdate).
   */
  updateShadowTarget: (worldX: number, worldZ: number) => boolean;
  /** Applies live CITY_CONFIG.fogSync and CITY_CONFIG.lighting changes with zero rebuild. */
  applyLiveConfig: (renderer?: THREE.WebGLRenderer) => void;
  dispose: () => void;
}

const SUN_AZIMUTH_RAD = THREE.MathUtils.degToRad(35);
const SUN_ELEVATION_RAD = THREE.MathUtils.degToRad(32);
const SUN_DISTANCE = 220;
const SHADOW_HALF_EXTENT = 95;
const SHADOW_SNAP_METERS = 16.0;

function createSkyEnvironmentScene(): THREE.Scene {
  const envScene = new THREE.Scene();

  const domeGeometry = new THREE.SphereGeometry(40, 24, 16);
  const domeMaterial = new THREE.ShaderMaterial({
    side: THREE.BackSide,
    depthWrite: false,
    vertexShader: /* glsl */ `
      varying vec3 vDir;
      void main() {
        vDir = normalize(position);
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }
    `,
    fragmentShader: /* glsl */ `
      varying vec3 vDir;
      void main() {
        float h = vDir.y;
        vec3 zenith = vec3(0.32, 0.58, 0.88);
        vec3 horizon = vec3(0.84, 0.90, 0.96);
        vec3 ground = vec3(0.17, 0.16, 0.15);

        vec3 sky = h >= 0.0
          ? mix(horizon, zenith, pow(clamp(h, 0.0, 1.0), 0.55))
          : mix(horizon * 0.55, ground, pow(clamp(-h, 0.0, 1.0), 0.45));

        // Subtle warm solar highlight for metallic trim & mullions.
        vec3 sunDir = normalize(vec3(0.49, 0.53, 0.69));
        float sunGlow = pow(max(dot(normalize(vDir), sunDir), 0.0), 48.0);
        sky += vec3(1.0, 0.92, 0.78) * sunGlow * 0.65;

        gl_FragColor = vec4(sky, 1.0);
      }
    `,
  });

  const dome = new THREE.Mesh(domeGeometry, domeMaterial);
  envScene.add(dome);
  return envScene;
}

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

  // 0. Lightweight vertical gradient sky dome matching scene.fog.color at the horizon.
  const skyDomeGeom = new THREE.SphereGeometry(420, 24, 16);
  const skyDomeMat = new THREE.ShaderMaterial({
    side: THREE.BackSide,
    depthWrite: false,
    fog: false,
    uniforms: {
      uZenithColor: { value: new THREE.Color(CITY_CONFIG.skyDome.zenithColor) },
      uHorizonColor: { value: new THREE.Color(CITY_CONFIG.fogSync.fogColor) },
    },
    vertexShader: /* glsl */ `
      varying vec3 vWorldDir;
      void main() {
        vWorldDir = normalize(position);
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }
    `,
    fragmentShader: /* glsl */ `
      uniform vec3 uZenithColor;
      uniform vec3 uHorizonColor;
      varying vec3 vWorldDir;
      void main() {
        float h = clamp(vWorldDir.y, 0.0, 1.0);
        float blend = pow(h, 0.55);
        vec3 col = mix(uHorizonColor, uZenithColor, blend);
        gl_FragColor = vec4(col, 1.0);
      }
    `,
  });
  const skyDomeMesh = new THREE.Mesh(skyDomeGeom, skyDomeMat);
  skyDomeMesh.name = 'sky-dome';
  skyDomeMesh.frustumCulled = false;
  skyDomeMesh.visible = CITY_CONFIG.skyDome.enabled;
  scene.add(skyDomeMesh);

  // 1. Hemisphere sky/ground bounce light (cool blue sky fill, dark warm asphalt bounce).
  const hemiLight = new THREE.HemisphereLight(0x87b8de, 0x2b2927, 0.8);
  hemiLight.position.set(0, 200, 0);
  scene.add(hemiLight);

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

  // 3. Procedural environment reflection map baked once via PMREMGenerator.
  let envRenderTarget: THREE.WebGLRenderTarget | null = null;
  if (renderer) {
    const pmrem = new THREE.PMREMGenerator(renderer);
    pmrem.compileEquirectangularShader();
    const envScene = createSkyEnvironmentScene();
    envRenderTarget = pmrem.fromScene(envScene, 0.04);
    scene.environment = envRenderTarget.texture;

    envScene.traverse((obj) => {
      if (obj instanceof THREE.Mesh) {
        obj.geometry.dispose();
        if (Array.isArray(obj.material)) {
          obj.material.forEach((m) => m.dispose());
        } else {
          obj.material.dispose();
        }
      }
    });
    pmrem.dispose();
  }

  let lastSnapX = 0;
  let lastSnapZ = 0;

  const updateSunVector = () => {
    const az = THREE.MathUtils.degToRad(CITY_CONFIG.lighting.sunAzimuth);
    const el = THREE.MathUtils.degToRad(CITY_CONFIG.lighting.sunElevation);
    sunOffset.set(
      Math.cos(el) * Math.sin(az) * SUN_DISTANCE,
      Math.sin(el) * SUN_DISTANCE,
      Math.cos(el) * Math.cos(az) * SUN_DISTANCE,
    );
  };

  const applyLiveConfig = (targetRenderer?: THREE.WebGLRenderer): void => {
    // Fog & sky dome horizon synchronization
    const horizonCol = new THREE.Color(
      CITY_CONFIG.fogSync.enabled ? CITY_CONFIG.fogSync.fogColor : CITY_CONFIG.skyDome.horizonColor,
    );
    scene.background = horizonCol;

    skyDomeMesh.visible = CITY_CONFIG.skyDome.enabled;
    skyDomeMat.uniforms.uZenithColor.value.set(CITY_CONFIG.skyDome.zenithColor);
    skyDomeMat.uniforms.uHorizonColor.value.copy(horizonCol);

    if (CITY_CONFIG.fogSync.enabled) {
      if (scene.fog instanceof THREE.Fog) {
        scene.fog.color.copy(horizonCol);
        scene.fog.near = CITY_CONFIG.fogSync.fogNear;
        scene.fog.far = Math.max(CITY_CONFIG.fogSync.fogNear + 10, CITY_CONFIG.fogSync.fogFar);
      } else {
        scene.fog = new THREE.Fog(
          horizonCol,
          CITY_CONFIG.fogSync.fogNear,
          Math.max(CITY_CONFIG.fogSync.fogNear + 10, CITY_CONFIG.fogSync.fogFar),
        );
      }
    } else {
      scene.fog = null;
    }

    // Lighting & shadows
    const l = CITY_CONFIG.lighting;
    sunLight.visible = l.enabled;
    hemiLight.visible = l.enabled;
    sunLight.color.set(l.sunColor);
    sunLight.intensity = l.sunIntensity;
    hemiLight.intensity = l.hemiIntensity;
    sunLight.castShadow = l.shadowsEnabled;

    updateSunVector();
    sunLight.position.set(lastSnapX + sunOffset.x, sunOffset.y, lastSnapZ + sunOffset.z);
    sunLight.target.position.set(lastSnapX, 0, lastSnapZ);
    sunLight.target.updateMatrixWorld();

    if (targetRenderer) {
      targetRenderer.toneMappingExposure = l.exposure;
      targetRenderer.shadowMap.enabled = l.shadowsEnabled;
      targetRenderer.shadowMap.autoUpdate = l.shadowAutoUpdate;
      targetRenderer.shadowMap.needsUpdate = true;
      targetRenderer.setPixelRatio(Math.min(window.devicePixelRatio, l.pixelRatioCap));
    }
  };

  const updateShadowTarget = (worldX: number, worldZ: number): boolean => {
    const snapX = Math.round(worldX / SHADOW_SNAP_METERS) * SHADOW_SNAP_METERS;
    const snapZ = Math.round(worldZ / SHADOW_SNAP_METERS) * SHADOW_SNAP_METERS;
    if (snapX === lastSnapX && snapZ === lastSnapZ) {
      return false;
    }
    lastSnapX = snapX;
    lastSnapZ = snapZ;

    sunLight.target.position.set(snapX, 0, snapZ);
    sunLight.position.set(snapX + sunOffset.x, sunOffset.y, snapZ + sunOffset.z);
    sunLight.target.updateMatrixWorld();
    skyDomeMesh.position.set(snapX, 0, snapZ);
    return true;
  };

  return {
    sunLight,
    hemiLight,
    updateShadowTarget,
    applyLiveConfig,
    dispose: () => {
      skyDomeGeom.dispose();
      skyDomeMat.dispose();
      scene.remove(skyDomeMesh);
      if (envRenderTarget) {
        envRenderTarget.dispose();
        envRenderTarget = null;
      }
      scene.environment = null;
    },
  };
}
