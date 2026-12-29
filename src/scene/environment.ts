import * as THREE from 'three';
import { CITY_CONFIG, MAX_SHADOW_FADE_END, SHADOW_HALF_EXTENT } from '../config/cityConfig';
import { SHADOW_FADE_UNIFORMS } from '../lighting/analyticNightLighting';
import { type CityConfig, getCellSize } from '../world/config';

export interface EnvironmentController {
  sunLight: THREE.DirectionalLight;
  hemiLight: THREE.HemisphereLight;
  ambientLight: THREE.AmbientLight;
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
const SHADOW_MAP_SIZE = 2048;
const SHADOW_TEXEL_SIZE = (SHADOW_HALF_EXTENT * 2) / SHADOW_MAP_SIZE;
// Snap to exact integer multiples of shadow-map texels so moving across chunks never shimmers shadows.
const SHADOW_SNAP_METERS = Math.round(16.0 / SHADOW_TEXEL_SIZE) * SHADOW_TEXEL_SIZE;

function createSkyEnvironmentScene(
  zenithHex: string,
  horizonHex: string,
  groundHex: string,
  sunHex: string,
  sunGlowStrength: number,
): THREE.Scene {
  const envScene = new THREE.Scene();

  const domeGeometry = new THREE.SphereGeometry(40, 24, 16);
  const domeMaterial = new THREE.ShaderMaterial({
    side: THREE.BackSide,
    depthWrite: false,
    uniforms: {
      uZenith: { value: new THREE.Color(zenithHex) },
      uHorizon: { value: new THREE.Color(horizonHex) },
      uGround: { value: new THREE.Color(groundHex) },
      uSun: { value: new THREE.Color(sunHex) },
      uSunGlow: { value: sunGlowStrength },
    },
    vertexShader: /* glsl */ `
      varying vec3 vDir;
      void main() {
        vDir = normalize(position);
        gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
      }
    `,
    fragmentShader: /* glsl */ `
      uniform vec3 uZenith;
      uniform vec3 uHorizon;
      uniform vec3 uGround;
      uniform vec3 uSun;
      uniform float uSunGlow;
      varying vec3 vDir;
      void main() {
        float h = vDir.y;
        vec3 sky = h >= 0.0
          ? mix(uHorizon, uZenith, pow(clamp(h, 0.0, 1.0), 0.55))
          : mix(uHorizon * 0.45, uGround, pow(clamp(-h, 0.0, 1.0), 0.45));

        vec3 sunDir = normalize(vec3(0.49, 0.53, 0.69));
        float sunGlow = pow(max(dot(normalize(vDir), sunDir), 0.0), 48.0);
        sky += uSun * sunGlow * uSunGlow;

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

  // 0. Lightweight vertical gradient sky dome enclosing the 2.2 km far-horizon impostor ring.
  const skyDomeGeom = new THREE.SphereGeometry(2650, 24, 16);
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

  // 3. Procedural environment reflection map baked via PMREMGenerator (re-baked on sky color changes).
  let envRenderTarget: THREE.WebGLRenderTarget | null = null;
  let lastEnvKey = '';

  const bakeEnvironment = (targetRenderer: THREE.WebGLRenderer): void => {
    const key = `${CITY_CONFIG.skyDome.zenithColor}|${CITY_CONFIG.skyDome.horizonColor}|${CITY_CONFIG.lighting.hemiGroundColor}|${CITY_CONFIG.lighting.sunColor}`;
    if (key === lastEnvKey && envRenderTarget) {
      return;
    }
    lastEnvKey = key;

    const pmrem = new THREE.PMREMGenerator(targetRenderer);
    pmrem.compileEquirectangularShader();
    const sunGlow = Math.min(0.7, CITY_CONFIG.lighting.sunIntensity * 0.25);
    const envScene = createSkyEnvironmentScene(
      CITY_CONFIG.skyDome.zenithColor,
      CITY_CONFIG.skyDome.horizonColor,
      CITY_CONFIG.lighting.hemiGroundColor,
      CITY_CONFIG.lighting.sunColor,
      sunGlow,
    );
    const nextRT = pmrem.fromScene(envScene, 0.04);
    if (envRenderTarget) {
      envRenderTarget.dispose();
    }
    envRenderTarget = nextRT;
    scene.environment = envRenderTarget.texture;
    scene.environmentIntensity = CITY_CONFIG.lighting.envMapIntensity;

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
  };

  if (renderer) {
    bakeEnvironment(renderer);
  }

  let lastSnapX = 0;
  let lastSnapZ = 0;
  SHADOW_FADE_UNIFORMS.uShadowCenter.value.set(0, 0, 0);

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

    // Lighting, Hemisphere sky/ground bounce, & PMREM environment parity
    const l = CITY_CONFIG.lighting;
    sunLight.visible = l.enabled;
    hemiLight.visible = l.enabled;
    ambientLight.visible = l.enabled;
    sunLight.color.set(l.sunColor);
    sunLight.intensity = l.sunIntensity;
    hemiLight.color.set(l.hemiSkyColor);
    hemiLight.groundColor.set(l.hemiGroundColor);
    hemiLight.intensity = l.hemiIntensity;
    ambientLight.color.set(l.ambientColor);
    ambientLight.intensity = l.ambientIntensity;
    sunLight.castShadow = l.shadowsEnabled;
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
    scene.environmentIntensity = l.envMapIntensity;

    updateSunVector();
    sunLight.position.set(lastSnapX + sunOffset.x, sunOffset.y, lastSnapZ + sunOffset.z);
    sunLight.target.position.set(lastSnapX, 0, lastSnapZ);
    sunLight.target.updateMatrixWorld();

    if (targetRenderer) {
      bakeEnvironment(targetRenderer);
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
    // The shadow camera's optical axis crosses the ground at this snapped target.
    SHADOW_FADE_UNIFORMS.uShadowCenter.value.copy(sunLight.target.position);
    skyDomeMesh.position.set(snapX, 0, snapZ);
    return true;
  };

  return {
    sunLight,
    hemiLight,
    ambientLight,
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
