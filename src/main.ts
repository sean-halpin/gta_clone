import * as THREE from 'three';
import { EffectComposer } from 'three/examples/jsm/postprocessing/EffectComposer.js';
import { OutputPass } from 'three/examples/jsm/postprocessing/OutputPass.js';
import { Pass } from 'three/examples/jsm/postprocessing/Pass.js';
import { RenderPass } from 'three/examples/jsm/postprocessing/RenderPass.js';
import { UnrealBloomPass } from 'three/examples/jsm/postprocessing/UnrealBloomPass.js';
import { CinematicFlybyController } from './camera/cinematicFlyby';
import { CITY_CONFIG, type MoodPresetId, applyMoodPreset, serializeCityConfig } from './config/cityConfig';
import { FlyCameraController } from './controls/flyCamera';
import { autoBalanceCurrentLighting } from './debug/autoBalancer';
import { DebugMenu } from './debug/debugMenu';
import { updateAnalyticNightUniforms } from './lighting/analyticNightLighting';
import { TimeOfDayController, applyTimeOfDay } from './lighting/timeOfDayRig';
import { FAA_BEACON_UNIFORMS } from './world/manhattan/ManhattanBuildingGenerator';
import { detectOverlappingGeometry } from './debug/overlapDetector';
import {
  FrameStatsTracker,
  auditScenePerformance,
  runFeatureFpsAudit,
} from './debug/perfProfiler';
import { setupEnvironment } from './scene/environment';
import { DEFAULT_CITY_CONFIG } from './world/config';
import { CityStreamer } from './world/cityStreamer';
import { HorizonImpostorManager } from './world/horizonImpostors';
import { InfiniteGroundPlane } from './world/infiniteGround';

const container = document.getElementById('app');
if (!container) {
  throw new Error('Missing #app container element');
}

const fpsElement = document.getElementById('fps');

const config = DEFAULT_CITY_CONFIG;

const scene = new THREE.Scene();

const camera = new THREE.PerspectiveCamera(
  70,
  window.innerWidth / window.innerHeight,
  0.5,
  3000,
);
// Start floating down an avenue looking straight at the Art Deco, Beaux-Arts & International hero blocks.
camera.position.set(19, 26, 48);

const MAX_PIXEL_RATIO = 1.5;

const renderer = new THREE.WebGLRenderer({ antialias: true });
renderer.setPixelRatio(Math.min(window.devicePixelRatio, MAX_PIXEL_RATIO));
renderer.setSize(window.innerWidth, window.innerHeight);
renderer.shadowMap.enabled = true;
renderer.shadowMap.type = THREE.PCFShadowMap;
renderer.shadowMap.autoUpdate = false;
renderer.shadowMap.needsUpdate = true;
renderer.toneMapping = THREE.ACESFilmicToneMapping;
renderer.toneMappingExposure = 1.05;
renderer.sortObjects = true; // Enables front-to-back opaque Early-Z rejection.
container.appendChild(renderer.domElement);

const environment = setupEnvironment(scene, config, renderer);
environment.applyLiveConfig(renderer);
environment.updateShadowTarget(camera.position.x, camera.position.z);

// Disable autoReset so we can snapshot real 3D scene draw calls/triangles right after RenderPass
// before UnrealBloomPass / OutputPass overwrite renderer.info.render with fullscreen quads.
renderer.info.autoReset = false;
const sceneRenderStats = { calls: 0, triangles: 0 };

class StatsCapturePass extends Pass {
  constructor() {
    super();
    this.needsSwap = false;
  }
  render(r: THREE.WebGLRenderer): void {
    sceneRenderStats.calls = r.info.render.calls;
    sceneRenderStats.triangles = r.info.render.triangles;
  }
}

// Lightweight half-resolution selective bloom (high luminance threshold preserves sunlit masonry).
const composer = new EffectComposer(renderer);
composer.addPass(new RenderPass(scene, camera));
composer.addPass(new StatsCapturePass());
const bloomPass = new UnrealBloomPass(
  new THREE.Vector2(Math.max(1, Math.floor(window.innerWidth / 2)), Math.max(1, Math.floor(window.innerHeight / 2))),
  CITY_CONFIG.bloom.strength,
  CITY_CONFIG.bloom.radius,
  CITY_CONFIG.bloom.threshold,
);
composer.addPass(bloomPass);
composer.addPass(new OutputPass());

const seamAnchor = new THREE.Vector2();
let seamFrozen = false;
const useBloom = () => CITY_CONFIG.bloom.enabled && !CITY_CONFIG.diagnostics.seamCalibrationMode;
const syncBloomConfig = () => {
  const freeze = CITY_CONFIG.diagnostics.seamCalibrationMode;
  if (freeze && !seamFrozen) seamAnchor.set(camera.position.x, camera.position.z);
  seamFrozen = freeze;
  renderer.toneMapping = freeze ? THREE.NoToneMapping : THREE.ACESFilmicToneMapping;
  bloomPass.enabled = useBloom();
  bloomPass.strength = CITY_CONFIG.bloom.strength;
  bloomPass.threshold = CITY_CONFIG.bloom.threshold;
  bloomPass.radius = CITY_CONFIG.bloom.radius;
};
syncBloomConfig();

const cityStreamer = new CityStreamer(config);
scene.add(cityStreamer.group);
cityStreamer.update(camera.position.x, camera.position.z);
updateAnalyticNightUniforms();

const infiniteGround = new InfiniteGroundPlane(config);
scene.add(infiniteGround.mesh);
infiniteGround.applyLiveConfig();
infiniteGround.update(camera.position.x, camera.position.z);

const horizonImpostors = new HorizonImpostorManager(config);
let rebuiltSinceRender = false;
scene.add(horizonImpostors.mesh);
horizonImpostors.applyLiveConfig();
horizonImpostors.update(
  seamFrozen ? seamAnchor.x : camera.position.x,
  seamFrozen ? seamAnchor.y : camera.position.z,
  cityStreamer.getActiveCellKeys(),
  true,
);

const flyCamera = new FlyCameraController(camera, renderer.domElement);
const timeOfDayController = new TimeOfDayController();
const hudElement = document.getElementById('hud');

let debugMenuRef: DebugMenu | null = null;
const flyby = new CinematicFlybyController(camera, renderer, config, {
  onStateChange: ({ recording }) => {
    if (hudElement) {
      hudElement.style.display = recording ? 'none' : '';
    }
    debugMenuRef?.setHiddenForRecording(recording);
  },
  onPrewarmPosition: (worldX, worldZ) => {
    const changed = cityStreamer.update(worldX, worldZ);
    infiniteGround.update(worldX, worldZ);
    if (changed) {
      horizonImpostors.syncActiveChunks(cityStreamer.getActiveCellKeys());
      renderer.shadowMap.needsUpdate = true;
    }
  },
  onResizeForRecording: (width, height, pixelRatio) => {
    renderer.setPixelRatio(pixelRatio);
    renderer.setSize(width, height, false);
    composer.setSize(width, height);
    bloomPass.resolution.set(width, height);
  },
  onRestoreViewport: () => {
    handleResize();
  },
});

const onFlybyKey = (event: KeyboardEvent) => {
  const tag = (event.target as HTMLElement | null)?.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
  if (event.code === 'KeyH' && event.shiftKey && hudElement) {
    event.preventDefault();
    hudElement.style.display = hudElement.style.display === 'none' ? '' : 'none';
  } else if (event.code === 'KeyC') {
    event.preventDefault();
    flyby.toggle();
  } else if (event.code === 'Escape' && flyby.isActive()) {
    flyby.stop();
  }
};
window.addEventListener('keydown', onFlybyKey);

const frameStats = new FrameStatsTracker(30);

const runOverlapCheck = () => {
  const firstCell = cityStreamer.getFirstCellGroup();
  if (!firstCell) {
    return { totalTriangles: 0, overlapCount: 0, overlaps: [], volumeOverlapCount: 0, volumeOverlaps: [] };
  }
  return detectOverlappingGeometry(firstCell, { logWarnings: true });
};

const countShadowCasters = (): number => {
  let count = 0;
  scene.traverse((obj) => {
    if (obj instanceof THREE.Mesh && obj.castShadow) count += 1;
  });
  return count;
};

const debugMenu = new DebugMenu({
  onLiveUpdate: (section, key) => {
    if (key === 'timeOfDay') {
      applyTimeOfDay(CITY_CONFIG.lighting.timeOfDay);
    }
    if (section === 'skyDome') {
      environment.applyLiveConfig();
      updateAnalyticNightUniforms();
    } else if (section === 'horizon') {
      updateAnalyticNightUniforms();
    } else {
      environment.applyLiveConfig(renderer);
      cityStreamer.applyLiveConfig();
    }
    infiniteGround.applyLiveConfig();
    horizonImpostors.applyLiveConfig();
    if (
      key === 'horizonRadius' ||
      key === 'horizonImpostorsEnabled' ||
      key === 'impostorInwardEpsilon' ||
      key === 'load-json'
    ) {
      rebuiltSinceRender = horizonImpostors.update(
        seamFrozen ? seamAnchor.x : camera.position.x,
        seamFrozen ? seamAnchor.y : camera.position.z,
        cityStreamer.getActiveCellKeys(),
        true,
      ) || rebuiltSinceRender;
    }
    if (section === 'flyby' && (key === 'heroSeedOffset' || key === 'skylineHeightAboveRoofs' || key === 'storefrontStandoff' || key === 'windowClimbStandoff' || key === 'streetAltitude')) {
      flyby.rebuildRoute();
    }
    syncBloomConfig();
    if (key.startsWith('preset:') || key === 'cloudMode' || key === 'timeOfDay' || key === 'load-json' || key === '*') {
      environment.sky?.requestReflections();
    }
    if (
      key.startsWith('preset:') ||
      key === 'load-json' ||
      key === 'timeOfDay' ||
      key === 'sunAzimuth' ||
      key === 'sunElevation' ||
      key === 'sunOverride' ||
      key === 'shadowsEnabled'
    ) {
      renderer.shadowMap.needsUpdate = true;
    }
  },
  onRebuildCity: () => {
    rebuiltSinceRender = true;
    const x = seamFrozen ? seamAnchor.x : camera.position.x;
    const z = seamFrozen ? seamAnchor.y : camera.position.z;
    cityStreamer.rebuildAll(x, z);
    environment.applyLiveConfig(renderer);
    infiniteGround.applyLiveConfig();
    horizonImpostors.applyLiveConfig();
    horizonImpostors.update(x, z, cityStreamer.getActiveCellKeys(), true);
    syncBloomConfig();
    renderer.shadowMap.needsUpdate = true;
  },
  onRunOverlapCheck: runOverlapCheck,
  getTelemetry: () => {
    const { fps, avgMs } = frameStats.getStats();
    const chunkStats = cityStreamer.getChunkStats();
    return {
      fps,
      avgMs,
      drawCalls: sceneRenderStats.calls,
      triangles: sceneRenderStats.triangles,
      geometries: renderer.info.memory.geometries,
      textures: renderer.info.memory.textures,
      shadowAutoUpdate: renderer.shadowMap.autoUpdate,
      shadowsEnabled: CITY_CONFIG.lighting.shadowsEnabled,
      macroShadowActive: CITY_CONFIG.horizon.shadowHeightMapEnabled && CITY_CONFIG.lighting.shadowsEnabled,
      shadowCasterCount: countShadowCasters(),
      visibleChunks: chunkStats.visible,
      totalChunks: chunkStats.total,
      horizonShadowSweepMs: horizonImpostors.shadowHeightMap.lastSweepMs,
      skyTiming: environment.sky?.skyTimer.measurement,
      cloudTiming: environment.sky?.cloudTimer.measurement,
      skyLutTiming: environment.sky?.lutTimer.measurement,
    };
  },
  onRunSceneAudit: () => auditScenePerformance(scene, renderer, sceneRenderStats),
  onRunFpsAudit: (onProgress) =>
    runFeatureFpsAudit({
      applyLive: () => {
        environment.applyLiveConfig(renderer);
        cityStreamer.applyLiveConfig();
        infiniteGround.applyLiveConfig();
        horizonImpostors.applyLiveConfig();
        syncBloomConfig();
      },
      rebuildCity: () => {
        rebuiltSinceRender = true;
        cityStreamer.rebuildAll(camera.position.x, camera.position.z);
        horizonImpostors.update(camera.position.x, camera.position.z, cityStreamer.getActiveCellKeys(), true);
        renderer.shadowMap.needsUpdate = true;
      },
      getRenderInfo: () => ({
        calls: sceneRenderStats.calls,
        triangles: sceneRenderStats.triangles,
      }),
      onProgress,
    }),
  onStartFlyby: () => {
    if (!flyby.isActive()) flyby.start(false);
    else if (flyby.isPaused()) flyby.resume();
    else flyby.pause();
  },
  onRestartFlyby: () => flyby.restart(),
  onSeekFlyby: (u) => flyby.seek(u),
  getFlybyState: () => ({
    active: flyby.isActive(),
    paused: flyby.isPaused(),
    progress: flyby.getProgress(),
    actName: flyby.getCurrentAct().name,
  }),
  onRecordFlyby: () => flyby.start(true),
  onAutoBalance: () =>
    autoBalanceCurrentLighting({
      canvas: renderer.domElement,
      applyLive: () => {
        environment.applyLiveConfig(renderer);
        cityStreamer.applyLiveConfig();
        infiniteGround.applyLiveConfig();
        horizonImpostors.applyLiveConfig();
        syncBloomConfig();
      },
      renderFrame: () => {
        renderer.info.reset();
        if (useBloom()) {
          composer.render();
        } else {
          renderer.render(scene, camera);
          sceneRenderStats.calls = renderer.info.render.calls;
          sceneRenderStats.triangles = renderer.info.render.triangles;
        }
      },
    }),
});
debugMenuRef = debugMenu;

// Expose dev-mode overlap detector & lighting calibration hooks for diagnostics/scripts.
if (import.meta.env.DEV) {
  const devWin = window as unknown as Record<string, unknown>;
  devWin.checkBuildingOverlaps = runOverlapCheck;
  devWin.__calibration = {
    setCamera: (x: number, y: number, z: number, lx: number, ly: number, lz: number) => {
      camera.position.set(x, y, z);
      camera.lookAt(lx, ly, lz);
    },
    setTimeOfDay: (hour: number) => {
      applyTimeOfDay(hour);
      environment.applyLiveConfig(renderer);
      environment.sky?.requestReflections();
      cityStreamer.applyLiveConfig();
      infiniteGround.applyLiveConfig();
      horizonImpostors.applyLiveConfig();
      syncBloomConfig();
      renderer.shadowMap.needsUpdate = true;
    },
    applyPreset: (id: MoodPresetId) => {
      applyMoodPreset(id);
      environment.applyLiveConfig(renderer);
      environment.sky?.requestReflections();
      cityStreamer.applyLiveConfig();
      infiniteGround.applyLiveConfig();
      horizonImpostors.applyLiveConfig();
      syncBloomConfig();
      renderer.shadowMap.needsUpdate = true;
    },
    autoBalance: (steps = 15) =>
      autoBalanceCurrentLighting({
        canvas: renderer.domElement,
        applyLive: () => {
          environment.applyLiveConfig(renderer);
          cityStreamer.applyLiveConfig();
          infiniteGround.applyLiveConfig();
          horizonImpostors.applyLiveConfig();
          syncBloomConfig();
        },
        renderFrame: () => {
          renderer.info.reset();
          if (useBloom()) {
            composer.render();
          } else {
            renderer.render(scene, camera);
          }
        },
        steps,
      }),
    skyTiming: () => ({
      sky: environment.sky?.skyTimer.measurement,
      cloud: environment.sky?.cloudTimer.measurement,
      lut: environment.sky?.lutTimer.measurement,
    }),
    seamState: () => ({
      frozen: seamFrozen,
      fog: scene.fog !== null,
      bloom: bloomPass.enabled,
      linear: renderer.toneMapping === THREE.NoToneMapping,
      realCells: [...cityStreamer.getActiveCellKeys()],
    }),
    getConfig: () => JSON.parse(serializeCityConfig()),
    audit: () => auditScenePerformance(scene, renderer, sceneRenderStats),
  };
}

function handleResize(): void {
  if (flyby.isViewportOverridden()) return;
  camera.aspect = window.innerWidth / window.innerHeight;
  camera.updateProjectionMatrix();
  renderer.setSize(window.innerWidth, window.innerHeight);
  renderer.setPixelRatio(Math.min(window.devicePixelRatio, CITY_CONFIG.lighting.pixelRatioCap || MAX_PIXEL_RATIO));
  composer.setSize(window.innerWidth, window.innerHeight);
  bloomPass.resolution.set(
    Math.max(1, Math.floor(window.innerWidth / 2)),
    Math.max(1, Math.floor(window.innerHeight / 2)),
  );
}
window.addEventListener('resize', handleResize);

const MAX_DT = 0.1;
let lastTime = performance.now();
let rafId = 0;
let fpsFrames = 0;
let fpsElapsed = 0;

function animate(now: number): void {
  rafId = requestAnimationFrame(animate);
  const rawDt = (now - lastTime) / 1000;
  const dt = Math.min(rawDt, MAX_DT);
  lastTime = now;
  frameStats.record(rawDt * 1000);

  // Update top-left FPS readout roughly 4 times per second.
  fpsFrames += 1;
  fpsElapsed += rawDt;
  if (fpsElement && fpsElapsed >= 0.25) {
    const fps = Math.round(fpsFrames / fpsElapsed);
    fpsElement.textContent = `FPS: ${fps}`;
    fpsFrames = 0;
    fpsElapsed = 0;
  }

  if (!flyby.update(dt)) {
    flyCamera.update(dt);
  }
  const tod = timeOfDayController.update(dt);
  if (tod.updated) {
    environment.applyLiveConfig(renderer);
    cityStreamer.applyLiveConfig();
    infiniteGround.applyLiveConfig();
    horizonImpostors.applyLiveConfig();
    syncBloomConfig();
    if (tod.sunMoved) {
      renderer.shadowMap.needsUpdate = true;
    }
  }
  const fadeFinished = !seamFrozen && cityStreamer.updateFade(rawDt);
  const chunksChanged = !seamFrozen && cityStreamer.update(camera.position.x, camera.position.z);
  cityStreamer.updateFrustum(camera);
  if (!seamFrozen) infiniteGround.update(camera.position.x, camera.position.z);
  if (chunksChanged || fadeFinished) {
    horizonImpostors.syncActiveChunks(cityStreamer.getActiveCellKeys());
  } else if (!seamFrozen && !rebuiltSinceRender && horizonImpostors.needsRecenter(camera.position.x, camera.position.z)) {
    // Repack the padded impostor ring separately from the detailed chunk upload.
    rebuiltSinceRender = horizonImpostors.update(
      camera.position.x,
      camera.position.z,
      cityStreamer.getActiveCellKeys(),
    );
  }
  FAA_BEACON_UNIFORMS.uTime.value = now * 0.001;
  const sunMoved = !seamFrozen && environment.updateShadowTarget(camera.position.x, camera.position.z);
  if (chunksChanged || sunMoved) {
    renderer.shadowMap.needsUpdate = true;
  }
  const shadowHeights = horizonImpostors.shadowHeightMap;
  const shadowWasUpdating = shadowHeights.updating;
  const quietFrame = !chunksChanged && !fadeFinished && !rebuiltSinceRender;
  shadowHeights.update(seamFrozen ? seamAnchor.x : camera.position.x,
    seamFrozen ? seamAnchor.y : camera.position.z, quietFrame);
  environment.updateSky(camera, dt, now * 0.001,
    quietFrame && !shadowWasUpdating && !shadowHeights.updating &&
      (!renderer.shadowMap.enabled || !CITY_CONFIG.lighting.enabled || !renderer.shadowMap.needsUpdate),
    shadowHeights.blocksFarSun);
  rebuiltSinceRender = false;

  renderer.info.reset();
  if (useBloom()) {
    composer.render();
  } else {
    renderer.render(scene, camera);
    sceneRenderStats.calls = renderer.info.render.calls;
    sceneRenderStats.triangles = renderer.info.render.triangles;
  }
}

rafId = requestAnimationFrame(animate);

window.addEventListener('beforeunload', () => {
  cancelAnimationFrame(rafId);
  window.removeEventListener('resize', handleResize);
  window.removeEventListener('keydown', onFlybyKey);
  flyby.dispose();
  debugMenu.dispose();
  flyCamera.dispose();
  infiniteGround.dispose();
  horizonImpostors.dispose();
  cityStreamer.dispose();
  environment.dispose();
  composer.dispose();
  renderer.dispose();
});
