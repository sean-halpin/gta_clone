import * as THREE from 'three';
import { FlyCameraController } from './controls/flyCamera';
import { DebugMenu } from './debug/debugMenu';
import { detectOverlappingGeometry } from './debug/overlapDetector';
import {
  FrameStatsTracker,
  auditScenePerformance,
  runFeatureFpsAudit,
} from './debug/perfProfiler';
import { setupEnvironment } from './scene/environment';
import { DEFAULT_CITY_CONFIG } from './world/config';
import { CityStreamer } from './world/cityStreamer';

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
  500,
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
container.appendChild(renderer.domElement);

const environment = setupEnvironment(scene, config, renderer);
environment.updateShadowTarget(camera.position.x, camera.position.z);

const cityStreamer = new CityStreamer(config);
scene.add(cityStreamer.group);
cityStreamer.update(camera.position.x, camera.position.z);

const flyCamera = new FlyCameraController(camera, renderer.domElement);

const frameStats = new FrameStatsTracker(30);

const runOverlapCheck = () => {
  const firstCell = cityStreamer.group.children.find((c) => c.name.startsWith('city-cell-'));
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
  onLiveUpdate: () => {
    environment.applyLiveConfig(renderer);
    cityStreamer.applyLiveConfig();
  },
  onRebuildCity: () => {
    cityStreamer.rebuildAll(camera.position.x, camera.position.z);
    environment.applyLiveConfig(renderer);
    renderer.shadowMap.needsUpdate = true;
  },
  onRunOverlapCheck: runOverlapCheck,
  getTelemetry: () => {
    const { fps, avgMs } = frameStats.getStats();
    return {
      fps,
      avgMs,
      drawCalls: renderer.info.render.calls,
      triangles: renderer.info.render.triangles,
      geometries: renderer.info.memory.geometries,
      textures: renderer.info.memory.textures,
      shadowAutoUpdate: renderer.shadowMap.autoUpdate,
      shadowCasterCount: countShadowCasters(),
    };
  },
  onRunSceneAudit: () => auditScenePerformance(scene, renderer),
  onRunFpsAudit: (onProgress) =>
    runFeatureFpsAudit({
      applyLive: () => {
        environment.applyLiveConfig(renderer);
        cityStreamer.applyLiveConfig();
      },
      rebuildCity: () => {
        cityStreamer.rebuildAll(camera.position.x, camera.position.z);
        renderer.shadowMap.needsUpdate = true;
      },
      getRenderInfo: () => ({
        calls: renderer.info.render.calls,
        triangles: renderer.info.render.triangles,
      }),
      onProgress,
    }),
});

// Expose dev-mode overlap detector helper for console diagnostics.
if (import.meta.env.DEV) {
  (window as unknown as Record<string, unknown>).checkBuildingOverlaps = runOverlapCheck;
}

function handleResize(): void {
  camera.aspect = window.innerWidth / window.innerHeight;
  camera.updateProjectionMatrix();
  renderer.setSize(window.innerWidth, window.innerHeight);
  renderer.setPixelRatio(Math.min(window.devicePixelRatio, MAX_PIXEL_RATIO));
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

  flyCamera.update(dt);
  const chunksChanged = cityStreamer.update(camera.position.x, camera.position.z);
  const sunMoved = environment.updateShadowTarget(camera.position.x, camera.position.z);
  if (chunksChanged || sunMoved) {
    renderer.shadowMap.needsUpdate = true;
  }

  renderer.render(scene, camera);
}

rafId = requestAnimationFrame(animate);

window.addEventListener('beforeunload', () => {
  cancelAnimationFrame(rafId);
  window.removeEventListener('resize', handleResize);
  debugMenu.dispose();
  flyCamera.dispose();
  cityStreamer.dispose();
  environment.dispose();
  renderer.dispose();
});
