import { computeRenderBreakdown } from './debug/renderBreakdown';
import { computeAdaptiveCameraNear } from './camera/cameraNear';
import { type ImpostorAuditResult, runElevatedRooftopAudit, runImpostorPopAudit } from './debug/impostorAudit';
import { LookDevCalibrationRig, sanitizeVisualConfigOverride } from './debug/lookDevRig';
import { ColorGradingPass } from './rendering/colorGrading';
import { capPixelRatioToBudget } from './rendering/pixelBudget';
import * as THREE from 'three';
import { EffectComposer } from 'three/examples/jsm/postprocessing/EffectComposer.js';
import { Pass } from 'three/examples/jsm/postprocessing/Pass.js';
import { UnrealBloomPass } from 'three/examples/jsm/postprocessing/UnrealBloomPass.js';
import { CinematicFlybyController } from './camera/cinematicFlyby';
import { updateGameplayCameraUniforms } from './camera/gameplayCameraUniforms';
import { GameplayFrustumGizmo, InspectorCameraController } from './camera/inspectorCamera';
import { CITY_CONFIG, type MoodPresetId, applyMoodPreset, serializeCityConfig } from './config/cityConfig';
import { createSessionSaver, restoreCameraPose, restoreCityConfig } from './config/persistence';
import { FlyCameraController } from './controls/flyCamera';
import { autoBalanceCurrentLighting } from './debug/autoBalancer';
import { runLodSilhouetteAudit } from './debug/lodSilhouetteAudit';
import { DebugMenu, type PropTransitionAuditReport } from './debug/debugMenu';
import { updateAnalyticNightUniforms, updateEnvMotionUniforms } from './lighting/analyticNightLighting';
import { TimeOfDayController, applyTimeOfDay } from './lighting/timeOfDayRig';
import { FAA_BEACON_UNIFORMS } from './world/manhattan/ManhattanBuildingGenerator';
import { detectOverlappingGeometry } from './debug/overlapDetector';
import { cellKey, worldToCell } from './world/cityLayout';
import {
  BENCH_400_TARGET_CROSSINGS,
  BENCH_400_TARGET_SPEED_KMH,
  IntersectionBenchmarkProfiler,
  type IntersectionBenchReport,
} from './debug/intersectionBenchmark';
import {
  FrameStatsTracker,
  auditScenePerformance,
  createEmptyPassTimings,
  runFeatureFpsAudit,
  summarizeFlybyFrameSamples,
  type FlybyFrameSample,
  type FlybySpikeAuditReport,
  type PassRenderStats,
} from './debug/perfProfiler';
import { setupEnvironment } from './scene/environment';
import { DEFAULT_CITY_CONFIG, getCellSize } from './world/config';
import { CityStreamer, dampForwardPriority, writeNoclipStreamVectors, type NoclipStreamVectors } from './world/cityStreamer';
import { HorizonImpostorManager } from './world/horizonImpostors';
import { EnvironmentalMotionSystem } from './world/environmentalMotion';
import { PedestrianSystem } from './characters/pedestrianSystem';
import { InfiniteGroundPlane } from './world/infiniteGround';
import { refreshTextureAnisotropy, setAnisotropyHardwareMax } from './world/textureQuality';
import { DriveModeController } from './physics/driveController';
import { DrivingHud } from './physics/drivingHud';

const MAX_COMBINED_STREAM_UPLOAD_BYTES = 315 * 1024;
// Matching a full macro tier list costs more horizon bytes than the former flat
// LOD2 box. Reserve enough room for entering ring cells and their sparse ranges.
const MAX_HORIZON_ESTIMATED_UPLOAD_BYTES = 64 * 1024;
const MAX_CITY_STREAM_UPLOAD_BYTES = MAX_COMBINED_STREAM_UPLOAD_BYTES - MAX_HORIZON_ESTIMATED_UPLOAD_BYTES;

const container = document.getElementById('app');
if (!container) {
  throw new Error('Missing #app container element');
}

const fpsElement = document.getElementById('fps');

const config = DEFAULT_CITY_CONFIG;
restoreCityConfig();
if (typeof window !== 'undefined') {
  const sp = new URLSearchParams(window.location.search);
  const lodFadeParam = sp.get('lodFade');
  if (lodFadeParam === 'aaa' || lodFadeParam === 'aaa-rigid') {
    CITY_CONFIG.streaming.lodFadeMode = 'aaa-rigid';
  } else if (lodFadeParam === 'legacy' || lodFadeParam === 'legacy-warp') {
    CITY_CONFIG.streaming.lodFadeMode = 'legacy-warp';
  }
  const shadowModeParam = sp.get('shadowMode');
  if (shadowModeParam === 'legacy') {
    CITY_CONFIG.lighting.shadowMode = 'legacy';
  } else if (shadowModeParam === 'aaa' || shadowModeParam === 'aaa-extended') {
    CITY_CONFIG.lighting.shadowMode = 'aaa-extended';
  }
}
const streamForwardScratch = new THREE.Vector3(0, 0, 1);
const cameraForwardScratch = new THREE.Vector3();
const streamVelocityScratch = new THREE.Vector3();
const streamViewForwardScratch = new THREE.Vector3(0, 0, 1);
const noclipStreamVectors: NoclipStreamVectors = {
  speedMps: 0,
  velocityForwardX: 0,
  velocityForwardZ: 1,
  viewForwardX: 0,
  viewForwardZ: 1,
};

const scene = new THREE.Scene();

const CAMERA_NEAR_MIN = 0.1;
const CAMERA_NEAR_MAX = 1.0;
const getSafeCameraNear = () =>
  Math.max(CAMERA_NEAR_MIN, Math.min(CAMERA_NEAR_MAX, CITY_CONFIG.lighting.cameraNear));

const camera = new THREE.PerspectiveCamera(
  70,
  window.innerWidth / window.innerHeight,
  getSafeCameraNear(),
  3000,
);
// Start floating down an avenue looking straight at the Art Deco, Beaux-Arts & International hero blocks.
camera.position.set(19, 26, 48);
restoreCameraPose(camera);
updateGameplayCameraUniforms(camera);

const inspectorController = new InspectorCameraController(
  window.innerWidth / window.innerHeight,
  document.body,
);
const frustumGizmo = new GameplayFrustumGizmo();
scene.add(frustumGizmo.group);
let inspectorMode = false;
const getRenderCamera = (): THREE.PerspectiveCamera =>
  inspectorMode ? inspectorController.camera : camera;

const MAX_PIXEL_RATIO = 1.5;

const renderer = new THREE.WebGLRenderer({
  antialias: true,
  stencil: false,
  preserveDrawingBuffer: false,
});
setAnisotropyHardwareMax(renderer.capabilities.getMaxAnisotropy());
renderer.setPixelRatio(capPixelRatioToBudget(window.innerWidth, window.innerHeight, Math.min(window.devicePixelRatio, MAX_PIXEL_RATIO)));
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
// before UnrealBloomPass / composite pass overwrite renderer.info.render with fullscreen quads.
renderer.info.autoReset = false;
const sceneRenderStats = { calls: 0, triangles: 0 };

// Dedicated MSAA render target for the initial 3D scene pass.
// Capped at 0× (single-sample HalfFloat) by default: 4× MSAA over 1.1M+ tris with
// dither/alpha-test foliage pushed Apple M1 Pro driving FPS down to ~31–41 FPS.
// Override with `?msaa=2` or `?msaa=4` when profiling quality vs fill-rate.
const requestedMsaa = Number(new URLSearchParams(window.location.search).get('msaa') ?? 0);
const clampedRequestedMsaa = requestedMsaa === 4 ? 4 : requestedMsaa === 2 ? 2 : 0;
const sceneMsaaSamples = renderer.capabilities.isWebGL2
  ? Math.min(clampedRequestedMsaa, renderer.capabilities.maxSamples || 0)
  : 0;
const initialDrawSize = renderer.getDrawingBufferSize(new THREE.Vector2());
const sceneMsaaTarget = new THREE.WebGLRenderTarget(
  Math.max(1, initialDrawSize.x),
  Math.max(1, initialDrawSize.y),
  {
    type: THREE.HalfFloatType,
    depthBuffer: true,
    stencilBuffer: false,
    samples: sceneMsaaSamples,
    resolveDepthBuffer: false,
  },
);
sceneMsaaTarget.texture.name = 'SceneMsaaTarget';

class SceneMsaaRenderPass extends Pass {
  private readonly colorScratch = new THREE.Color();
  private readonly invalidationRead: number[] = [];
  constructor(
    private readonly targetScene: THREE.Scene,
    private readonly getCamera: () => THREE.Camera,
    private readonly msaaTarget: THREE.WebGLRenderTarget,
  ) {
    super();
    this.needsSwap = false;
  }

  override setSize(width: number, height: number): void {
    const w = Math.max(1, Math.floor(width));
    const h = Math.max(1, Math.floor(height));
    if (this.msaaTarget.width !== w || this.msaaTarget.height !== h) {
      this.msaaTarget.setSize(w, h);
    }
  }

  override render(
    r: THREE.WebGLRenderer,
    _writeBuffer: THREE.WebGLRenderTarget,
    readBuffer: THREE.WebGLRenderTarget,
  ): void {
    const prevAutoClear = r.autoClear;
    r.autoClear = false;

    const useMsaa = this.msaaTarget.samples > 0 && !this.renderToScreen;
    if (useMsaa) {
      r.initRenderTarget(readBuffer);
      r.setRenderTarget(this.msaaTarget);
    } else {
      r.setRenderTarget(this.renderToScreen ? null : readBuffer);
    }
    r.getClearColor(this.colorScratch);
    r.clear(r.autoClearColor, r.autoClearDepth, r.autoClearStencil);
    r.render(this.targetScene, this.getCamera());

    // Capture exact 3D scene telemetry before any resolve/post-processing quads run.
    sceneRenderStats.calls = r.info.render.calls;
    sceneRenderStats.triangles = r.info.render.triangles;

    if (useMsaa) {
      const gl = r.getContext() as WebGL2RenderingContext;
      const srcProps = r.properties.get(this.msaaTarget) as { __webglMultisampledFramebuffer?: WebGLFramebuffer };
      const dstProps = r.properties.get(readBuffer) as { __webglFramebuffer?: WebGLFramebuffer };
      if (srcProps.__webglMultisampledFramebuffer && dstProps.__webglFramebuffer && typeof gl.blitFramebuffer === 'function') {
        r.state.bindFramebuffer(gl.READ_FRAMEBUFFER, srcProps.__webglMultisampledFramebuffer);
        r.state.bindFramebuffer(gl.DRAW_FRAMEBUFFER, dstProps.__webglFramebuffer);
        gl.blitFramebuffer(
          0, 0, this.msaaTarget.width, this.msaaTarget.height,
          0, 0, readBuffer.width, readBuffer.height,
          gl.COLOR_BUFFER_BIT,
          gl.NEAREST,
        );
        this.invalidationRead.length = 2;
        this.invalidationRead[0] = gl.COLOR_ATTACHMENT0;
        this.invalidationRead[1] = gl.DEPTH_ATTACHMENT;
        gl.invalidateFramebuffer(gl.READ_FRAMEBUFFER, this.invalidationRead);
        r.state.bindFramebuffer(gl.READ_FRAMEBUFFER, null);
        r.state.bindFramebuffer(gl.DRAW_FRAMEBUFFER, null);
        // Switch Three.js's cached active target to readBuffer without triggering a second resolve.
        const savedSamples = this.msaaTarget.samples;
        this.msaaTarget.samples = 0;
        r.setRenderTarget(readBuffer);
        this.msaaTarget.samples = savedSamples;
      } else {
        r.setRenderTarget(readBuffer);
      }
    }

    r.autoClear = prevAutoClear;
  }
}

// Lightweight half-resolution selective bloom (high luminance threshold preserves sunlit masonry).
const composer = new EffectComposer(renderer);
for (const rt of [composer.renderTarget1, composer.renderTarget2]) {
  rt.depthBuffer = true;
  rt.stencilBuffer = false;
  rt.samples = 0;
}
composer.addPass(new SceneMsaaRenderPass(scene, getRenderCamera, sceneMsaaTarget));
const bloomPass = new UnrealBloomPass(
  new THREE.Vector2(Math.max(1, Math.floor(window.innerWidth / 2)), Math.max(1, Math.floor(window.innerHeight / 2))),
  CITY_CONFIG.bloom.strength,
  CITY_CONFIG.bloom.radius,
  CITY_CONFIG.bloom.threshold,
);
for (const rt of [
  bloomPass.renderTargetBright,
  ...bloomPass.renderTargetsHorizontal,
  ...bloomPass.renderTargetsVertical,
]) {
  rt.depthBuffer = false;
  rt.stencilBuffer = false;
  rt.samples = 0;
}
// Collapse the 5 separable-blur programs (KERNEL_RADIUS 3/5/7/9/11) into ONE: every material uses
// KERNEL_RADIUS 11 with its original Gaussian coefficients zero-padded, so output is pixel-identical.
for (const blur of bloomPass.separableBlurMaterials) {
  const coeffs = blur.uniforms.gaussianCoefficients.value as number[];
  while (coeffs.length < 11) coeffs.push(0);
  blur.defines.KERNEL_RADIUS = 11;
  blur.needsUpdate = true;
}
// Firefly suppression inside the existing high-pass filter (zero extra passes / zero extra programs):
// 4-tap Karis-weighted average + soft-knee luminance clamp prevents isolated sub-pixel spikes
// from flashing across the separable bloom pyramid.
bloomPass.materialHighPassFilter.fragmentShader = /* glsl */ `
  uniform sampler2D tDiffuse;
  uniform vec3 defaultColor;
  uniform float defaultOpacity;
  uniform float luminosityThreshold;
  uniform float smoothWidth;
  varying vec2 vUv;

  void main() {
    vec2 texel = 1.0 / max( vec2( textureSize( tDiffuse, 0 ) ), vec2( 1.0 ) );
    vec3 c0 = texture2D( tDiffuse, vUv + texel * vec2( -0.5, -0.5 ) ).rgb;
    vec3 c1 = texture2D( tDiffuse, vUv + texel * vec2(  0.5, -0.5 ) ).rgb;
    vec3 c2 = texture2D( tDiffuse, vUv + texel * vec2( -0.5,  0.5 ) ).rgb;
    vec3 c3 = texture2D( tDiffuse, vUv + texel * vec2(  0.5,  0.5 ) ).rgb;
    float w0 = 1.0 / ( 1.0 + max( luminance( c0 ), 0.0 ) );
    float w1 = 1.0 / ( 1.0 + max( luminance( c1 ), 0.0 ) );
    float w2 = 1.0 / ( 1.0 + max( luminance( c2 ), 0.0 ) );
    float w3 = 1.0 / ( 1.0 + max( luminance( c3 ), 0.0 ) );
    vec3 avg = ( c0 * w0 + c1 * w1 + c2 * w2 + c3 * w3 ) / max( w0 + w1 + w2 + w3, 1e-4 );
    float v = luminance( avg );
    // Soft-knee clamp caps extreme single-pixel HDR spikes before the separable blur spreads them.
    float softPeak = min( v, 3.6 );
    vec3 clamped = avg * ( v > 1e-4 ? softPeak / v : 1.0 );
    float alpha = smoothstep( luminosityThreshold, luminosityThreshold + smoothWidth, v );
    gl_FragColor = mix( vec4( defaultColor.rgb, defaultOpacity ), vec4( clamped, 1.0 ), alpha );
  }
`;
bloomPass.materialHighPassFilter.needsUpdate = true;
composer.addPass(bloomPass);
const colorGradingPass = new ColorGradingPass('crisp-morning');
composer.addPass(colorGradingPass);

// UnrealBloomPass halves its input size internally; passing full physical size keeps its
// bright/blur targets at half resolution. Disabling the half-res toggle passes 2× physical size.
const rendererSizeScratch = new THREE.Vector2();
const applyBloomSize = () => {
  renderer.getSize(rendererSizeScratch);
  const pr = renderer.getPixelRatio();
  const width = Math.max(1, Math.round(rendererSizeScratch.x * pr));
  const height = Math.max(1, Math.round(rendererSizeScratch.y * pr));
  const scale = CITY_CONFIG.bloom.halfResolution ? 1 : 2;
  bloomPass.setSize(width * scale, height * scale);
};
applyBloomSize();

const seamAnchor = new THREE.Vector2();
let seamFrozen = false;
const useBloom = () => CITY_CONFIG.bloom.enabled && !CITY_CONFIG.diagnostics.seamCalibrationMode;
const useComposer = () => !CITY_CONFIG.diagnostics.seamCalibrationMode;
const syncBloomConfig = () => {
  const freeze = CITY_CONFIG.diagnostics.seamCalibrationMode;
  if (freeze && !seamFrozen) seamAnchor.set(camera.position.x, camera.position.z);
  seamFrozen = freeze;
  renderer.toneMapping = freeze ? THREE.NoToneMapping : THREE.ACESFilmicToneMapping;
  bloomPass.enabled = useBloom();
  bloomPass.strength = CITY_CONFIG.bloom.strength;
  bloomPass.threshold = CITY_CONFIG.bloom.threshold;
  bloomPass.radius = CITY_CONFIG.bloom.radius;
  colorGradingPass.enabled = true;
  colorGradingPass.setIntensity(freeze || !CITY_CONFIG.lighting.lutEnabled ? 0 : CITY_CONFIG.lighting.lutIntensity);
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

const environmentalMotion = new EnvironmentalMotionSystem();
scene.add(environmentalMotion.group);
environmentalMotion.syncCells(cityStreamer.getActiveCellKeys(), config);
environmentalMotion.applyLiveConfig(scene);
environmentalMotion.update(camera.position.x, camera.position.y, camera.position.z, 0);
(window as unknown as Record<string, unknown>).__getEnvMotionStats = () => environmentalMotion.getStats();
(window as unknown as Record<string, unknown>).__applyEnvMotionConfig = () => {
  environmentalMotion.applyLiveConfig(scene);
  updateEnvMotionUniforms(performance.now() * 0.001);
};

const pedestrianSystem = new PedestrianSystem(config);
scene.add(pedestrianSystem.group);
pedestrianSystem.syncCells(cityStreamer.getActiveCellKeys());
pedestrianSystem.load();
(window as unknown as Record<string, unknown>).__getPedestrianStats = () => pedestrianSystem.getStats();

const horizonImpostors = new HorizonImpostorManager(config);
let rebuiltSinceRender = false;
scene.add(horizonImpostors.mesh);
horizonImpostors.applyLiveConfig();
horizonImpostors.update(
  seamFrozen ? seamAnchor.x : camera.position.x,
  seamFrozen ? seamAnchor.y : camera.position.z,
  cityStreamer.getActiveCellKeys(),
  true,
  (key) => cityStreamer.isChunkCommitted(key),
);

// Bake the initial Sky-View LUT + PMREM environment before compiling scene shaders so Three.js
// never compiles duplicate `envMap=null` shader variants on frame 1.
environment.sky?.bakeInitialEnvironment();

// Pre-warm active scene shaders once at startup into the exact composer target color space
// (`srgb-linear`) so lazy compilation never duplicates programs.
if (useComposer()) {
  const prevTarget = renderer.getRenderTarget();
  renderer.setRenderTarget(composer.renderTarget1);
  renderer.compile(scene, camera);
  renderer.setRenderTarget(prevTarget);
} else {
  renderer.compile(scene, camera);
}

const flyCamera = new FlyCameraController(camera, renderer.domElement);
const driveController = new DriveModeController(scene, camera, config, cityStreamer);
driveController.onResetStreetProps = () => pedestrianSystem.resetRagdolls();
const drivingHud = new DrivingHud();
const timeOfDayController = new TimeOfDayController();
const hudElement = document.getElementById('hud');
const hudLodFadeElement = document.getElementById('hud-lod-fade');
const hudShadowModeElement = document.getElementById('hud-shadow-mode');
const syncLodFadeHud = (): void => {
  if (!hudLodFadeElement) return;
  const isRigid = CITY_CONFIG.streaming.lodFadeMode === 'aaa-rigid';
  hudLodFadeElement.textContent = isRigid ? 'LOD Fade: AAA RIGID' : 'LOD Fade: LEGACY WARP';
  hudLodFadeElement.style.color = isRigid ? '#86efac' : '#fcd34d';
};
const syncShadowModeHud = (): void => {
  if (!hudShadowModeElement) return;
  const isAaa = CITY_CONFIG.lighting.shadowMode === 'aaa-extended';
  hudShadowModeElement.textContent = isAaa ? 'Shadow: AAA EXT' : 'Shadow: LEGACY';
  hudShadowModeElement.style.color = isAaa ? '#86efac' : '#fcd34d';
};
syncLodFadeHud();
syncShadowModeHud();
const sessionSaver = createSessionSaver(camera, () => !driveController.isActive() && !flyby.isActive());
const hudHintsElement = document.getElementById('hud-hints');
const hudInspectorBadgeElement = document.getElementById('hud-inspector-badge');
const syncInspectorBadge = (): void => {
  if (hudInspectorBadgeElement) {
    hudInspectorBadgeElement.style.display = inspectorMode ? '' : 'none';
  }
};
let lastHudDriveActive: boolean | null = null;
const updateHudHints = (driving: boolean): void => {
  if (!hudHintsElement || lastHudDriveActive === driving) return;
  lastHudDriveActive = driving;
  hudHintsElement.innerHTML = driving
    ? '<div>Drive Mode: WASD / Arrows or ZR/ZL + L-Stick &nbsp;•&nbsp; Space / R / B: Handbrake &nbsp;•&nbsp; F / L3: Horn &nbsp;•&nbsp; R / +: Reset</div>' +
      '<div>C: Driver / Chase &nbsp;•&nbsp; B / -: Cam &nbsp;•&nbsp; O: Inspector &nbsp;•&nbsp; Mouse Drag / Right Stick: Look &nbsp;•&nbsp; L: LOD Fade &nbsp;•&nbsp; K: Shadows &nbsp;•&nbsp; M: Mute &nbsp;•&nbsp; V: Exit &nbsp;•&nbsp; H: Debug</div>' +
      '<div>Cage Debug: Click Node Select &nbsp;•&nbsp; WASD / D-pad: Move X/Y &nbsp;•&nbsp; Shift+W/S or Q/E: Z &nbsp;•&nbsp; Esc: Exit Node Edit &nbsp;•&nbsp; 2nd Hit &gt;50 km/h: Detach Panel</div>'
    : '<div>No-Clip: WASD / Arrows: Move &nbsp;•&nbsp; Space / E: Up &nbsp;•&nbsp; Q: Down &nbsp;•&nbsp; Shift: Fast</div>' +
      '<div>Mouse: Look &nbsp;•&nbsp; Click: Focus &nbsp;•&nbsp; Esc: Release &nbsp;•&nbsp; V: Drive &nbsp;•&nbsp; C: Flyby &nbsp;•&nbsp; O: Inspector &nbsp;•&nbsp; L: LOD Fade &nbsp;•&nbsp; K: Shadows &nbsp;•&nbsp; H: Debug &nbsp;•&nbsp; Shift+H: HUD</div>';
};

const setInspectorMode = (force?: boolean): boolean => {
  const next = force ?? !inspectorMode;
  if (next === inspectorMode) return inspectorMode;
  inspectorMode = next;
  inspectorController.setActive(inspectorMode, camera);
  frustumGizmo.setVisible(inspectorMode);
  if (inspectorMode) {
    frustumGizmo.update(camera, CITY_CONFIG.streaming.chunkLoadRadius, CITY_CONFIG.streaming.detailFadeFar);
    flyCamera.setInputEnabled(false);
  } else {
    flyCamera.setInputEnabled(!driveController.isActive() && !noclipRailActive);
  }
  syncInspectorBadge();
  debugMenuRef?.refreshControls();
  return inspectorMode;
};

let debugMenuRef: DebugMenu | null = null;
const flyby = new CinematicFlybyController(camera, renderer, config, {
  onStateChange: ({ active, recording }) => {
    if (hudElement) {
      hudElement.style.display = recording ? 'none' : '';
    }
    debugMenuRef?.setHiddenForRecording(recording);
    // Keep cinematic flyby views at crisp full DPR and avoid mid-shot render-target resize hitches.
    if (active || !recording) syncDprFromConfig(true);
  },
  onPrewarmPosition: (worldX, worldZ) => {
    const changed = cityStreamer.update(worldX, worldZ);
    infiniteGround.update(worldX, worldZ);
    if (changed) {
      horizonImpostors.syncActiveChunks(cityStreamer.getActiveCellKeys(), (k) => cityStreamer.isChunkCommitted(k));
      renderer.shadowMap.needsUpdate = true;
    }
  },
  onResizeForRecording: (width, height, pixelRatio) => {
    renderer.setPixelRatio(pixelRatio);
    renderer.setSize(width, height, false);
    composer.setPixelRatio(pixelRatio);
    composer.setSize(width, height);
    applyBloomSize();
  },
  onRestoreViewport: () => {
    handleResize(true);
  },
});

// ---------------------------------------------------------------------------
// Adaptive DPR (1.0–1.5) with smoothed hysteresis + manual pixelRatioCap override
// ---------------------------------------------------------------------------
const getDprBounds = () => {
  const device = Math.max(1, window.devicePixelRatio || 1);
  const manualCap = Math.max(0.5, Math.min(3, CITY_CONFIG.lighting.pixelRatioCap || MAX_PIXEL_RATIO));
  const hardMax = capPixelRatioToBudget(window.innerWidth, window.innerHeight, Math.min(device, manualCap, MAX_PIXEL_RATIO));
  const configuredMin = Number.isFinite(CITY_CONFIG.lighting.adaptiveDprMin)
    ? CITY_CONFIG.lighting.adaptiveDprMin
    : 1.0;
  const configuredMax = Number.isFinite(CITY_CONFIG.lighting.adaptiveDprMax)
    ? CITY_CONFIG.lighting.adaptiveDprMax
    : MAX_PIXEL_RATIO;
  const min = Math.max(0.75, Math.min(hardMax, configuredMin));
  const max = Math.max(min, Math.min(hardMax, configuredMax));
  return { min, max, hardMax };
};

let adaptiveDprCurrent = 0;
let adaptiveSmoothedMs = 0;
let adaptiveWindowSec = 0;
let adaptiveFastestFrameMs = Infinity;
let adaptiveHighWindows = 0;
let adaptiveLowWindows = 0;
let lastDprChangeMs = -Infinity;
let adaptiveWarmupUntilMs = performance.now() + 4000;

const applyRendererDpr = (dpr: number): void => {
  if (flyby.isViewportOverridden()) return;
  const bounded = Math.max(0.75, Math.min(3, Math.round(dpr * 20) / 20));
  if (Math.abs(renderer.getPixelRatio() - bounded) < 0.001) return;
  renderer.setPixelRatio(bounded);
  renderer.setSize(window.innerWidth, window.innerHeight);
  composer.setPixelRatio(bounded);
  composer.setSize(window.innerWidth, window.innerHeight);
  applyBloomSize();
};

const syncDprFromConfig = (reset = false): void => {
  const bounds = getDprBounds();
  if (!CITY_CONFIG.lighting.adaptiveDpr) {
    adaptiveDprCurrent = bounds.hardMax;
    applyRendererDpr(adaptiveDprCurrent);
    return;
  }
  if (reset || adaptiveDprCurrent <= 0) {
    adaptiveDprCurrent = bounds.max;
  } else {
    adaptiveDprCurrent = Math.max(bounds.min, Math.min(bounds.max, adaptiveDprCurrent));
  }
  adaptiveSmoothedMs = 0;
  adaptiveWindowSec = 0;
  adaptiveFastestFrameMs = Infinity;
  adaptiveHighWindows = 0;
  adaptiveLowWindows = 0;
  adaptiveWarmupUntilMs = performance.now() + 4000;
  applyRendererDpr(adaptiveDprCurrent);
};

syncDprFromConfig(true);

const onFlybyKey = (event: KeyboardEvent) => {
  const tag = (event.target as HTMLElement | null)?.tagName;
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
  if (event.code === 'KeyH' && event.shiftKey && hudElement) {
    event.preventDefault();
    hudElement.style.display = hudElement.style.display === 'none' ? '' : 'none';
  } else if (event.code === 'KeyC') {
    event.preventDefault();
    if (driveController.isActive()) driveController.toggleDriverView();
    else flyby.toggle();
  } else if (event.code === 'KeyV') {
    event.preventDefault();
    if (flyby.isActive()) flyby.stop();
    void driveController.toggle();
  } else if (event.code === 'KeyL') {
    event.preventDefault();
    CITY_CONFIG.streaming.lodFadeMode =
      CITY_CONFIG.streaming.lodFadeMode === 'aaa-rigid' ? 'legacy-warp' : 'aaa-rigid';
    updateAnalyticNightUniforms();
    syncLodFadeHud();
    debugMenuRef?.refreshControls();
    sessionSaver.markConfigDirty();
  } else if (event.code === 'KeyK') {
    event.preventDefault();
    CITY_CONFIG.lighting.shadowMode =
      CITY_CONFIG.lighting.shadowMode === 'aaa-extended' ? 'legacy' : 'aaa-extended';
    environment.applyLiveConfig(renderer);
    syncShadowModeHud();
    debugMenuRef?.refreshControls();
    renderer.shadowMap.needsUpdate = true;
    sessionSaver.markConfigDirty();
  } else if (event.code === 'KeyO') {
    event.preventDefault();
    setInspectorMode();
  } else if (event.code === 'Escape' && flyby.isActive()) {
    flyby.stop();
  }
};
window.addEventListener('keydown', onFlybyKey);

const frameStats = new FrameStatsTracker(30);
const lastPassTimings = createEmptyPassTimings();
const perfMem = () =>
  (performance as Performance & { memory?: { usedJSHeapSize: number } }).memory?.usedJSHeapSize ?? 0;
let lastHeapBytes = perfMem();
let lastProgramsCount = renderer.info.programs?.length ?? 0;
let lastProgramsDelta = 0;

let activeFlybyAudit: {
  samples: FlybyFrameSample[];
  warmupFrames: number;
  lastNow: number;
  resolve: (report: FlybySpikeAuditReport) => void;
} | null = null;

const runOverlapCheck = () => {
  const firstCell = cityStreamer.getFirstCellGroup();
  if (!firstCell) {
    return { totalTriangles: 0, overlapCount: 0, overlaps: [], volumeOverlapCount: 0, volumeOverlaps: [] };
  }
  return detectOverlappingGeometry(firstCell, { logWarnings: true });
};

const syncWireframeMode = () => {
  const wf = CITY_CONFIG.diagnostics.wireframeMode;
  scene.traverse((obj) => {
    if (!(obj instanceof THREE.Mesh)) return;
    const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
    for (const m of mats) {
      if ('wireframe' in m) {
        (m as THREE.MeshStandardMaterial).wireframe = wf;
      }
    }
  });
};

const measurePassStats = (): PassRenderStats => {
  const stats: PassRenderStats = {
    shadow: { calls: 0, triangles: 0 },
    opaqueCity: { calls: 0, triangles: 0 },
    impostorsAndGround: { calls: 0, triangles: 0 },
    sky: { calls: 0, triangles: 0 },
    bloomPost: { calls: 0, triangles: 0 },
  };
  let shadowCasters = 0;
  let shadowTris = 0;
  scene.traverse((obj) => {
    if (!(obj instanceof THREE.Mesh) || !obj.visible) return;
    const idx = obj.geometry.index
      ? obj.geometry.index.count
      : obj.geometry.getAttribute('position')?.count ?? 0;
    const trisPer = Math.floor(idx / 3);
    const count = obj instanceof THREE.InstancedMesh ? obj.count : 1;
    const tris = trisPer * count;
    if (obj.castShadow) {
      shadowCasters += 1;
      shadowTris += tris;
    }
    const name = obj.name || '';
    if (name === 'horizon-impostor-ring' || name === 'infinite-procedural-ground') {
      stats.impostorsAndGround.calls += 1;
      stats.impostorsAndGround.triangles += tris;
    } else if (name === 'sky-dome' || name === 'sky-flare') {
      stats.sky.calls += 1;
      stats.sky.triangles += tris;
    } else {
      stats.opaqueCity.calls += 1;
      stats.opaqueCity.triangles += tris;
    }
  });
  stats.shadow.calls = CITY_CONFIG.lighting.shadowsEnabled ? shadowCasters : 0;
  stats.shadow.triangles = CITY_CONFIG.lighting.shadowsEnabled ? shadowTris : 0;
  if (useBloom()) {
    // Bright pass + 5 horizontal/vertical blur pairs + composite + merged Output+LUT = 12 fullscreen quads (24 tris).
    stats.bloomPost.calls = 12;
    stats.bloomPost.triangles = 24;
  }
  return stats;
};

const runSceneAudit = () => auditScenePerformance(scene, renderer, sceneRenderStats, measurePassStats());

const countShadowCasters = (): number => {
  let count = 0;
  scene.traverse((obj) => {
    if (obj instanceof THREE.Mesh && obj.castShadow) count += 1;
  });
  return count;
};

const applyCameraNear = () => {
  if (driveController.isActive() && driveController.isDriverView()) return;
  const near = computeAdaptiveCameraNear(getSafeCameraNear(), camera.position.y, {
    minNear: CAMERA_NEAR_MIN,
    maxGroundNear: CAMERA_NEAR_MAX,
  });
  if (Math.abs(camera.near - near) > 1e-3) {
    camera.near = near;
    camera.updateProjectionMatrix();
  }
};

const benchProfiler = new IntersectionBenchmarkProfiler();
let idleCityUploadDiagnosticLogged = false;
let benchPrestageSpeedKmh = 0;
let benchResolve: ((r: IntersectionBenchReport | null) => void) | null = null;
let firstHeroMissLogged = false;

async function prewarmSpawnHeroCorridor(): Promise<boolean> {
  // Hold the drive-mode ready gate until the near spawn disk is committed as
  // real LOD0 shells. The render loop continues draining the shared upload cap.
  for (let frame = 0; frame < 600; frame++) {
    if (cityStreamer.getPendingVisualCount() === 0 &&
        cityStreamer.isCoreShellCorridorReady(camera.position.x, camera.position.z, 120)) {
      return true;
    }
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
  }
  console.error('[CityStreamer] Spawn hero corridor did not finish warming; drive mode was not entered.');
  return false;
}

async function runIntersectionBenchmark(speedKmh: number, crossings: number): Promise<IntersectionBenchReport | null> {
  if (benchProfiler.active) return null;
  if (flyby.isActive()) flyby.stop();
  if (!driveController.isActive()) {
    if (!await prewarmSpawnHeroCorridor()) return null;
    await driveController.enter();
  }
  const roadCenterX = driveController.snapToAvenueCenterline(0);
  benchPrestageSpeedKmh = speedKmh;
  firstHeroMissLogged = false;
  // Hold position while the velocity-aware streaming corridor is prepared. The
  // prior warmup drove at target speed and continuously replaced the queue.
  driveController.setRailMode(roadCenterX, 0);
  // Let the normal frame-budgeted streamer finish mounting the drive-mode neighborhood before
  // measurements begin. This keeps initial scene construction out of the crossing sample.
  let waitFrames = 0;
  while (waitFrames < 180 && (cityStreamer.getPendingVisualCount() > 0 || driveController.getPendingJoltItems() > 0)) {
    waitFrames++;
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
  }
  // Warm up a few steady-state frames so cold shader/PSO compilation stays out of the sample.
  for (let i = 0; i < 8; i++) {
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
  }
  driveController.setRailMode(roadCenterX, speedKmh);
  const pos = driveController.getCarPosition();
  const c = worldToCell(pos.x, pos.z, config);
  benchProfiler.start(roadCenterX, cellKey(c.cx, c.cz), crossings, speedKmh, getCellSize(config));
  console.log(`[${Math.round(speedKmh)}KMH BENCH] Starting Jolt-active on-rails run across ${crossings} cell crossings, x =`, roadCenterX);
  return new Promise((resolve) => {
    benchResolve = resolve;
  });
}

const run200KmhBenchmark = (): Promise<IntersectionBenchReport | null> => runIntersectionBenchmark(200, 12);
const run400KmhBenchmark = (): Promise<IntersectionBenchReport | null> =>
  runIntersectionBenchmark(BENCH_400_TARGET_SPEED_KMH, BENCH_400_TARGET_CROSSINGS);

const finishBench = (aborted = false): void => {
  if (!benchProfiler.active) return;
  driveController.setRailMode(null);
  driveController.setAutopilotInput(null);
  const report = benchProfiler.stop();
  (report as unknown as Record<string, unknown>).visibleHorizonImpostorCount = horizonImpostors.getVisibleInstanceCount();
  report.hlod = {
    lod0HeroRadiusM: CITY_CONFIG.streaming.chunkLoadRadius,
    lod1ProxyRadiusM: CITY_CONFIG.horizon.lod1ProxyRadiusM,
    lod2HorizonRadiusM: CITY_CONFIG.horizon.horizonRadius,
    visibleCells: horizonImpostors.getHlodTierCounts((key) => cityStreamer.isChunkCommitted(key)),
  };
  (report as unknown as Record<string, unknown>).averageCompleteChunkPayloadBytes =
    cityStreamer.getAverageCompleteChunkPayloadBytes();
  (window as unknown as Record<string, unknown>).__lastRenderBreakdown = computeRenderBreakdown(scene, renderer, camera, sceneRenderStats, useBloom());
  (window as unknown as Record<string, unknown>).__lastIntersectionBench = report;
  if (!aborted) {
    console.log(`[${Math.round(report.speedTargetKmh)}KMH BENCH SUMMARY]`, report);
    console.table(report.offsetBreakdown);
  }
  const res = benchResolve;
  benchResolve = null;
  benchPrestageSpeedKmh = 0;
  res?.(aborted ? null : report);
};

let impostorAuditRunning = false;
async function runImpostorAuditNow(): Promise<ImpostorAuditResult | null> {
  if (impostorAuditRunning || benchProfiler.active) return null;
  impostorAuditRunning = true;
  if (flyby.isActive()) flyby.stop();
  try {
    const result = await runImpostorPopAudit({
      scene,
      camera,
      renderer,
      config,
      cityStreamer,
      horizonImpostors,
      infiniteGroundMesh: infiniteGround.mesh,
      renderNow: () => {
        horizonImpostors.updateFrustumVisibility(camera);
        renderer.info.reset();
        if (useBloom()) composer.render();
        else renderer.render(scene, camera);
        // The audit advances city streaming in a synchronous synthetic frame
        // loop, outside the live RAF telemetry drain. Consume its per-frame
        // upload counters here so later audit frames keep their full budget.
        cityStreamer.takeUploadedBufferBytes();
        horizonImpostors.takeUploadedBufferBytes();
      },
      syncPresetLive: () => {
        environment.applyLiveConfig(renderer);
        environment.sky?.requestReflections();
        cityStreamer.applyLiveConfig();
        infiniteGround.applyLiveConfig();
    environmentalMotion.applyLiveConfig(scene);
        horizonImpostors.applyLiveConfig();
        syncBloomConfig();
        renderer.shadowMap.needsUpdate = true;
      },
    });
    (window as unknown as Record<string, unknown>).__lastImpostorAudit = result;
    console.log('[IMPOSTOR POP AUDIT SUMMARY]', result.report.summary, result.report.approach.swapGlitchFlags);
    return result;
  } finally {
    impostorAuditRunning = false;
    renderer.shadowMap.needsUpdate = true;
  }
}

// Trigger repeatable runs via `?bench=200kmh`, `?bench=400kmh`, or `?audit=impostor` URL flags.
if (typeof window !== 'undefined') {
  const sp = new URLSearchParams(window.location.search);
  const benchParam = sp.get('bench') ?? '';
  if (['200kmh', '400kmh'].includes(benchParam)) {
    window.setTimeout(() => {
      if (benchParam === '400kmh') void run400KmhBenchmark();
      else void run200KmhBenchmark();
    }, 1500);
  } else if (sp.get('audit') === 'impostor') {
    window.setTimeout(() => {
      void runImpostorAuditNow();
    }, 1500);
  }
}

const onBenchAbortKey = (e: KeyboardEvent): void => {
  if (e.code === 'Escape' && (vehicleRailActive || noclipRailActive)) {
    stopAllRails();
    debugMenuRef?.refreshControls();
    return;
  }
  if (!benchProfiler.active) return;
  if (e.code === 'Escape' || e.code === 'KeyA' || e.code === 'KeyD' || e.code === 'KeyS') {
    finishBench(true);
  }
};
window.addEventListener('keydown', onBenchAbortKey);

let vehicleRailActive = false;
let vehicleRailCenterX = 0;
let noclipRailActive = false;
let noclipRailCenterX = 0;

const stopVehicleRail = (): void => {
  if (vehicleRailActive) {
    driveController.setRailMode(null);
    vehicleRailActive = false;
  }
  CITY_CONFIG.rails.vehicleEnabled = false;
};

const stopNoclipRail = (): void => {
  if (noclipRailActive) {
    noclipRailActive = false;
    flyCamera.syncFromCamera();
    flyCamera.setInputEnabled(!driveController.isActive());
  }
  CITY_CONFIG.rails.noclipEnabled = false;
};

const stopAllRails = (): void => {
  stopVehicleRail();
  stopNoclipRail();
};

const syncRailsFromConfig = async (changedKey?: string): Promise<void> => {
  const r = CITY_CONFIG.rails;
  if (changedKey === 'vehicleEnabled' && r.vehicleEnabled) {
    stopNoclipRail();
    if (flyby.isActive()) flyby.stop();
    if (!driveController.isActive()) {
      const ready = await prewarmSpawnHeroCorridor();
      if (!ready || !CITY_CONFIG.rails.vehicleEnabled) {
        CITY_CONFIG.rails.vehicleEnabled = false;
        debugMenuRef?.refreshControls();
        return;
      }
      await driveController.enter();
    }
    vehicleRailCenterX = driveController.snapToAvenueCenterline(0);
    driveController.setRailMode(vehicleRailCenterX, r.vehicleSpeedKmh);
    vehicleRailActive = true;
    debugMenuRef?.refreshControls();
    return;
  }
  if (changedKey === 'noclipEnabled' && r.noclipEnabled) {
    stopVehicleRail();
    if (flyby.isActive()) flyby.stop();
    if (driveController.isActive()) driveController.exit();
    const cellSize = getCellSize(config);
    noclipRailCenterX = (Math.floor(camera.position.x / cellSize) + 0.5) * cellSize;
    camera.position.x = noclipRailCenterX;
    camera.position.y = r.noclipAltitudeM;
    camera.lookAt(noclipRailCenterX, Math.max(4, r.noclipAltitudeM * 0.55), camera.position.z + 120);
    flyCamera.setInputEnabled(false);
    noclipRailActive = true;
    debugMenuRef?.refreshControls();
    return;
  }
  if (!r.vehicleEnabled && vehicleRailActive) stopVehicleRail();
  if (!r.noclipEnabled && noclipRailActive) stopNoclipRail();
  if (vehicleRailActive) {
    driveController.setRailMode(vehicleRailCenterX, r.vehicleSpeedKmh);
  }
};

const debugMenu = new DebugMenu({
  onToggleInspectorMode: (force) => setInspectorMode(force),
  getInspectorMode: () => inspectorMode,
  onResetInspectorPose: () => inspectorController.positionBehind(camera),
  onLiveUpdate: (section, key) => {
    if (key === 'timeOfDay') {
      applyTimeOfDay(CITY_CONFIG.lighting.timeOfDay);
    }
    if (section === 'skyDome') {
      environment.applyLiveConfig();
      cityStreamer.applyLiveConfig();
      updateAnalyticNightUniforms();
    } else if (section === 'horizon') {
      updateAnalyticNightUniforms();
    } else {
      environment.applyLiveConfig(renderer);
      cityStreamer.applyLiveConfig();
    }
    if (section === 'streaming' && (key === 'lodFadeMode' || key === 'load-json' || key === '*')) {
      syncLodFadeHud();
    }
    if (section === 'lighting' && (key === 'shadowMode' || key === 'load-json' || key === '*')) {
      syncShadowModeHud();
    }
    infiniteGround.applyLiveConfig();
    environmentalMotion.applyLiveConfig(scene);
    horizonImpostors.applyLiveConfig();
    if (section === 'lighting' && key === 'cameraNear') applyCameraNear();
    if (
      key === 'load-json' ||
      key === '*' ||
      (section === 'lighting' && ['adaptiveDpr', 'adaptiveDprMin', 'adaptiveDprMax', 'pixelRatioCap'].includes(key))
    ) {
      syncDprFromConfig(true);
    }
    if (section === 'materials' && (key === 'anisotropyCap' || key === 'load-json' || key === '*')) {
      refreshTextureAnisotropy();
    }
    if (section === 'diagnostics' && key === 'wireframeMode') syncWireframeMode();
    sessionSaver.markConfigDirty();
    if (section === 'rails') {
      void syncRailsFromConfig(key);
    }
    if (section === 'driving' || section === 'audio') {
      driveController.syncLiveTuning();
      if (key === 'enabled') {
        if (CITY_CONFIG.driving.enabled && !driveController.isActive()) {
          if (flyby.isActive()) flyby.stop();
          void prewarmSpawnHeroCorridor().then((ready) => {
            if (ready && CITY_CONFIG.driving.enabled && !driveController.isActive()) {
              return driveController.enter();
            }
            if (!ready && CITY_CONFIG.driving.enabled) {
              CITY_CONFIG.driving.enabled = false;
              debugMenuRef?.setStatus('Drive Mode unavailable: spawn hero corridor did not finish warming.');
              debugMenuRef?.refreshControls();
            }
            return undefined;
          });
        } else if (!CITY_CONFIG.driving.enabled && driveController.isActive()) {
          driveController.exit();
        }
      }
    }
    if (key === 'load-json' || key === '*') {
      applyCameraNear();
      syncWireframeMode();
    }
    if (
      key === 'horizonRadius' ||
      key === 'lod1ProxyRadiusM' ||
      key === 'horizonImpostorsEnabled' ||
      key === 'impostorInwardEpsilon' ||
      key === 'load-json'
    ) {
      rebuiltSinceRender = horizonImpostors.update(
        seamFrozen ? seamAnchor.x : camera.position.x,
        seamFrozen ? seamAnchor.y : camera.position.z,
        cityStreamer.getActiveCellKeys(),
        true,
        (key) => cityStreamer.isChunkCommitted(key),
      ) || rebuiltSinceRender;
    }
    if (section === 'flyby' && (key === 'heroSeedOffset' || key === 'skylineHeightAboveRoofs' || key === 'storefrontStandoff' || key === 'windowClimbStandoff' || key === 'streetAltitude')) {
      flyby.rebuildRoute();
    }
    syncBloomConfig();
    if (key === 'halfResolution' || key === 'load-json' || key === '*') {
      applyBloomSize();
    }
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
    sessionSaver.markConfigDirty();
    rebuiltSinceRender = true;
    const x = seamFrozen ? seamAnchor.x : camera.position.x;
    const z = seamFrozen ? seamAnchor.y : camera.position.z;
    cityStreamer.rebuildAll(x, z);
    environment.applyLiveConfig(renderer);
    infiniteGround.applyLiveConfig();
    environmentalMotion.applyLiveConfig(scene);
    horizonImpostors.applyLiveConfig();
    horizonImpostors.update(x, z, cityStreamer.getActiveCellKeys(), true, (key) => cityStreamer.isChunkCommitted(key));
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
  onRunSceneAudit: runSceneAudit,
  onCaptureRenderInventory: async () => {
    const normalFrame = computeRenderBreakdown(scene, renderer, camera, sceneRenderStats, useBloom());
    if (CITY_CONFIG.lighting.shadowsEnabled && renderer.shadowMap.enabled) {
      renderer.shadowMap.needsUpdate = true;
      // RAF callbacks run before their frame render. The second callback sees
      // StatsCapturePass values from the frame that performed the shadow refresh.
      await new Promise<void>((resolve) => requestAnimationFrame(() => requestAnimationFrame(() => resolve())));
    }
    const shadowRebakeFrame = computeRenderBreakdown(scene, renderer, camera, sceneRenderStats, useBloom());
    return { generatedAt: new Date().toISOString(), normalFrame, shadowRebakeFrame };
  },
  onRunFpsAudit: (onProgress) =>
    runFeatureFpsAudit({
      applyLive: () => {
        environment.applyLiveConfig(renderer);
        cityStreamer.applyLiveConfig();
        infiniteGround.applyLiveConfig();
    environmentalMotion.applyLiveConfig(scene);
        horizonImpostors.applyLiveConfig();
        syncBloomConfig();
        syncDprFromConfig(true);
      },
      rebuildCity: () => {
        rebuiltSinceRender = true;
        cityStreamer.rebuildAll(camera.position.x, camera.position.z);
        horizonImpostors.update(camera.position.x, camera.position.z, cityStreamer.getActiveCellKeys(), true, (key) => cityStreamer.isChunkCommitted(key));
        renderer.shadowMap.needsUpdate = true;
      },
      getRenderInfo: () => ({
        calls: sceneRenderStats.calls,
        triangles: sceneRenderStats.triangles,
      }),
      onProgress,
    }),
  onRunFlybyAudit: () =>
    new Promise<FlybySpikeAuditReport>((resolve) => {
      flyby.stop();
      flyby.start(false);
      lastProgramsCount = renderer.info.programs?.length ?? 0;
      lastProgramsDelta = 0;
      activeFlybyAudit = {
        samples: [],
        warmupFrames: 20,
        lastNow: 0,
        resolve,
      };
    }),
  onRun200KmhBench: () => run200KmhBenchmark(),
  onRun400KmhBench: () => run400KmhBenchmark(),
  onGetLastBenchReport: () => benchProfiler.lastReport,
  onRunImpostorAudit: () => runImpostorAuditNow(),
  onRunPropTransitionAudit: (): PropTransitionAuditReport => {
    const pools: PropTransitionAuditReport['pools'] = [];
    const missingFadePools: string[] = [];
    scene.traverse((object) => {
      if (!(object instanceof THREE.Mesh)) return;
      const name = object.name || '';
      if (!/^(prop[-_]|window-|belt-|pier-|entrance-|corner-trim|roof-water-tower-|roof-hvac-|roof-railing|facade-|storefront-)|street[-_]?lamp|water[-_]?tower|parked[-_]?car|traffic[-_]?signal|hydrant/i.test(name)) return;
      const materials = (Array.isArray(object.material) ? object.material : [object.material]) as THREE.Material[];
      const fadeRequired = /^(window-|roof-water-tower-|roof-hvac-|facade-|storefront-|entrance-|corner-trim|prop-)/i.test(name) &&
        !/^(prop-lamp-pool|prop-faa-beacon|prop-car-contact-shadow)$/i.test(name);
      const fadeEnabled = materials.some((material) => {
        const options = material.userData?.analyticNightOptions as { distanceFade?: boolean; distanceShrink?: boolean } | undefined;
        return Boolean(options?.distanceFade || options?.distanceShrink || material.userData?.handlesDistanceFade === true);
      });
      const fadeColorHex = materials
        .map((material) => (material.userData?.analyticNightOptions as { distanceFadeColor?: THREE.Color } | undefined)?.distanceFadeColor?.getHex() ?? null)
        .find((color) => color !== null) ?? null;
      const emissiveIntensities = materials.flatMap((material) => {
        const emissiveMaterial = material as THREE.Material & { emissiveIntensity?: number };
        return typeof emissiveMaterial.emissiveIntensity === 'number' ? [emissiveMaterial.emissiveIntensity] : [];
      });
      const baseColorsHex = materials.flatMap((material) => {
        const colorMaterial = material as THREE.Material & { color?: THREE.Color };
        return colorMaterial.color?.isColor ? [colorMaterial.color.getHex()] : [];
      });
      const emissiveColorsHex = materials.flatMap((material) => {
        const emissiveMaterial = material as THREE.Material & { emissive?: THREE.Color };
        return emissiveMaterial.emissive?.isColor ? [emissiveMaterial.emissive.getHex()] : [];
      });
      const position = object.geometry.getAttribute('position');
      const hasGeometry = Boolean(position && position.count > 0 && object.geometry.drawRange.count !== 0);
      const instances = object instanceof THREE.InstancedMesh ? object.count : hasGeometry ? 1 : 0;
      let parent = object.parent;
      let visible = object.visible;
      while (visible && parent) {
        visible = parent.visible;
        parent = parent.parent;
      }
      if (instances > 0 && fadeRequired && !fadeEnabled) missingFadePools.push(name);
      pools.push({
        name,
        visible,
        instances,
        fadeEnabled,
        fadeRequired,
        fadeColorHex,
        materialNames: materials.map((material) => material.name || material.type),
        baseColorsHex,
        emissiveColorsHex,
        emissiveIntensities,
      });
    });
    return {
      generatedAt: new Date().toISOString(),
      fadeNearM: CITY_CONFIG.streaming.detailFadeNear,
      fadeFarM: CITY_CONFIG.streaming.detailFadeFar,
      fadeBrightnessFloor: CITY_CONFIG.streaming.detailFadeBrightnessFloor,
      totalPools: pools.length,
      visiblePools: pools.filter((pool) => pool.visible).length,
      hiddenPopulatedPools: pools.filter((pool) => !pool.visible && pool.instances > 0).length,
      missingFadePools,
      pools,
    };
  },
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
  onToggleDriveMode: () => {
    if (flyby.isActive()) flyby.stop();
    return driveController.toggle();
  },
  onResetCar: () => driveController.resetCar(),
  onClearSkidmarks: () => driveController.clearSkidmarks(),
  onResetStreetProps: () => driveController.resetStreetProps(),
  onRepairCar: () => driveController.repairCar(),
  onFireDirectionalImpact: () => driveController.fireDirectionalImpact(),
  getDriveTelemetry: () => ({
    active: driveController.isActive(),
    loading: driveController.isLoading(),
    stats: driveController.getTelemetry(),
    gamepad: driveController.getGamepadState(),
    audio: driveController.getAudioStatus(),
    colliderAudit: driveController.getColliderAuditReport(),
    wheelSkid: driveController.getWheelSkid() ?? undefined,
    dynamicCounts: driveController.getDynamicCounts(),
    softBody: driveController.getSoftBodyTelemetry(),
    damage: driveController.getVehicleDamageDebugInfo(),
  }),
  onAutoBalance: () =>
    autoBalanceCurrentLighting({
      canvas: renderer.domElement,
      applyLive: () => {
        environment.applyLiveConfig(renderer);
        cityStreamer.applyLiveConfig();
        infiniteGround.applyLiveConfig();
    environmentalMotion.applyLiveConfig(scene);
        horizonImpostors.applyLiveConfig();
        syncBloomConfig();
      },
      renderFrame: () => {
        horizonImpostors.updateFrustumVisibility(camera);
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
  const collectOptDiagnostics = () => {
    let activeInstances = 0;
    let capacityInstances = 0;
    let instancedMeshes = 0;
    scene.traverse((obj) => {
      if (obj instanceof THREE.InstancedMesh) {
        instancedMeshes += 1;
        activeInstances += obj.count;
        capacityInstances += obj.instanceMatrix.count;
      }
    });
    const materials = new Set<THREE.Material>();
    scene.traverse((obj) => {
      if (obj instanceof THREE.Mesh) {
        const list = Array.isArray(obj.material) ? obj.material : [obj.material];
        for (const m of list) materials.add(m);
      }
    });
    let doubleSideMaterials = 0;
    for (const m of materials) {
      if (m.side === THREE.DoubleSide) doubleSideMaterials += 1;
    }
    return {
      dpr: renderer.getPixelRatio(),
      calls: sceneRenderStats.calls,
      triangles: sceneRenderStats.triangles,
      programs: renderer.info.programs?.length ?? 0,
      geometries: renderer.info.memory.geometries,
      textures: renderer.info.memory.textures,
      poolHealth: cityStreamer.getPoolHealthSnapshot(),
      chunkStats: cityStreamer.getChunkStats(),
      sceneMsaaSamples: sceneMsaaTarget.samples,
      composerTargetSamples: composer.renderTarget1.samples,
      bloomTargetSamples: bloomPass.renderTargetBright.samples,
      instancedMeshes,
      activeInstances,
      capacityInstances,
      doubleSideMaterials,
      near: camera.near,
      adaptiveDprTarget: adaptiveDprCurrent,
      adaptiveSmoothedMs: Number(adaptiveSmoothedMs.toFixed(2)),
    };
  };
  devWin.__setLodFadeMode = (mode: 'legacy-warp' | 'aaa-rigid') => {
    CITY_CONFIG.streaming.lodFadeMode = mode;
    updateAnalyticNightUniforms();
    syncLodFadeHud();
    debugMenuRef?.refreshControls();
  };
  devWin.__getLodFadeMode = () => CITY_CONFIG.streaming.lodFadeMode;
  devWin.__setShadowMode = (mode: 'legacy' | 'aaa-extended') => {
    CITY_CONFIG.lighting.shadowMode = mode;
    environment.applyLiveConfig(renderer);
    syncShadowModeHud();
    debugMenuRef?.refreshControls();
    renderer.shadowMap.needsUpdate = true;
  };
  devWin.__getShadowMode = () => CITY_CONFIG.lighting.shadowMode;
  devWin.__setInspectorMode = (enabled: boolean) => setInspectorMode(Boolean(enabled));
  devWin.__getInspectorMode = () => inspectorMode;
  devWin.__getInspectorState = () => ({
    active: inspectorMode,
    gameplayCameraPos: camera.position.toArray(),
    inspectorCameraPos: inspectorController.camera.position.toArray(),
    inspectorCameraQuat: inspectorController.camera.quaternion.toArray(),
    uGameplayCameraPos: [
      camera.position.x,
      camera.position.y,
      camera.position.z,
    ],
    gizmoVisible: frustumGizmo.isVisible(),
  });
  devWin.__setInspectorPose = (x: number, y: number, z: number, tx: number, ty: number, tz: number) => {
    inspectorController.camera.position.set(x, y, z);
    inspectorController.camera.lookAt(tx, ty, tz);
    inspectorController.camera.updateMatrixWorld();
  };
  if (new URLSearchParams(window.location.search).get('inspector') === '1') {
    setInspectorMode(true);
  }
  devWin.__calibration = {
    lodSilhouetteAudit: runLodSilhouetteAudit,
    lodRuntimeSnapshot: () => ({
      visibleHorizonImpostorCount: horizonImpostors.getVisibleInstanceCount(),
      horizonMacroGeometry: horizonImpostors.getVisibleMacroGeometryStats(),
      sceneTriangles: sceneRenderStats.triangles,
      drawCalls: sceneRenderStats.calls,
      programs: renderer.info.programs?.length ?? 0,
    }),
    optDiagnostics: collectOptDiagnostics,
    heroCarDebug: () => ({
      active: driveController.isActive(),
      loading: driveController.isLoading(),
      metrics: driveController.getHeroModelMetrics(),
      scene: driveController.getHeroSceneDebugInfo(),
    }),
    cameraDebug: () => driveController.getCameraDebugInfo(),
    driveCar: {
      telemetry: () => driveController.getTelemetry(),
      wheelSkid: () => driveController.getWheelSkid(),
      softBody: () => driveController.getSoftBodyTelemetry(),
      damage: () => driveController.getVehicleDamageDebugInfo(),
      heroScene: () => driveController.getHeroSceneDebugInfo(),
      selectNode: (index: number) => driveController.selectDebugNode(index),
      moveNode: (dx: number, dy: number, dz: number) => driveController.moveSelectedDebugNode(dx, dy, dz),
      nodeScreenNdc: (index: number) => driveController.getDebugNodeScreenNdc(index),
      applyPartImpact: (target: 'player' | 'parkedCar', partId: string, speedKmh: number, propUid?: string) =>
        driveController.debugApplyPartImpact(target, partId, speedKmh, propUid),
      parkedCars: () => driveController.getParkedCarsDebugInfo(),
      stagePlayerRam: (propUid: string, speedKmh: number, distanceM?: number) =>
        driveController.debugStagePlayerRam(propUid, speedKmh, distanceM),
      shadowDebug: () => driveController.getShadowDebugInfo(),
      heroShadowDebug: () => driveController.getHeroShadowDebugInfo(),
      audio: () => driveController.getAudioStatus(),
      pose: () => ({
        position: driveController.getCarPosition().toArray(),
        quaternion: driveController.carGroup.quaternion.toArray(),
      }),
      fireImpact: () => driveController.fireDirectionalImpact(),
      repair: () => driveController.repairCar(),
      reset: () => driveController.resetCar(),
      setForwardCruiseSpeed: (speedKmh: number) => driveController.setForwardCruiseSpeed(speedKmh),
      resetStreetProps: () => driveController.resetStreetProps(),
    },
    flybyControl: {
      start: () => flyby.start(false),
      stop: () => flyby.stop(),
      seek: (u: number) => flyby.seek(u),
      resume: () => flyby.resume(),
      pause: () => flyby.pause(),
      getState: () => ({
        active: flyby.isActive(),
        paused: flyby.isPaused(),
        progress: flyby.getProgress(),
        act: flyby.getCurrentAct().name,
      }),
    },
    setCamera: (x: number, y: number, z: number, lx: number, ly: number, lz: number) => {
      camera.position.set(x, y, z);
      camera.lookAt(lx, ly, lz);
    },
    captureRendererFrame: (x: number, y: number, z: number, lx: number, ly: number, lz: number) => {
      camera.position.set(x, y, z);
      camera.lookAt(lx, ly, lz);
      camera.updateMatrixWorld(true);
      cityStreamer.update(camera.position.x, camera.position.z);
      cityStreamer.updateFrustum(camera);
      if (horizonImpostors.needsRecenter(camera.position.x, camera.position.z)) {
        horizonImpostors.update(camera.position.x, camera.position.z, cityStreamer.getActiveCellKeys(), false,
          (key) => cityStreamer.isChunkCommitted(key),
          Math.min(MAX_HORIZON_ESTIMATED_UPLOAD_BYTES,
            Math.max(0, MAX_COMBINED_STREAM_UPLOAD_BYTES - cityStreamer.getFrameUploadedBufferBytes())));
      }
      infiniteGround.update(camera.position.x, camera.position.z);
      horizonImpostors.updateFrustumVisibility(camera);
      renderer.info.reset();
      if (useBloom()) composer.render();
      else renderer.render(scene, camera);
      return renderer.domElement.toDataURL('image/png');
    },
    setTimeOfDay: (hour: number) => {
      applyTimeOfDay(hour);
      environment.applyLiveConfig(renderer);
      environment.sky?.requestReflections();
      cityStreamer.applyLiveConfig();
      infiniteGround.applyLiveConfig();
      horizonImpostors.applyLiveConfig();
      environmentalMotion.applyLiveConfig(scene);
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
      environmentalMotion.applyLiveConfig(scene);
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
    environmentalMotion.applyLiveConfig(scene);
          horizonImpostors.applyLiveConfig();
          syncBloomConfig();
        },
        renderFrame: () => {
          horizonImpostors.updateFrustumVisibility(camera);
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
    programGroups: () => {
      const programs = renderer.info.programs ?? [];
      const groups = new Map<string, number>();
      for (const p of programs) {
        const key = `${p.name || 'unnamed'}::${String((p as unknown as { cacheKey?: string }).cacheKey ?? '').slice(0, 120)}`;
        groups.set(key, (groups.get(key) ?? 0) + 1);
      }
      return [...groups.entries()]
        .map(([key, count]) => ({ key, count }))
        .sort((a, b) => b.count - a.count);
    },
    drawCallList: () => {
      const items: Array<{ name: string; count: number; trisPer: number; totalTris: number; visible: boolean }> = [];
      scene.traverse((obj) => {
        if (!(obj instanceof THREE.Mesh)) return;
        const idx = obj.geometry.index ? obj.geometry.index.count : obj.geometry.getAttribute('position')?.count ?? 0;
        const trisPer = Math.floor(idx / 3);
        const count = obj instanceof THREE.InstancedMesh ? obj.count : 1;
        items.push({ name: obj.name || 'unnamed', count, trisPer, totalTris: trisPer * count, visible: obj.visible });
      });
      return items.sort((a, b) => b.totalTris - a.totalTris);
    },
    runFlybyAudit: () =>
      new Promise<FlybySpikeAuditReport>((resolve) => {
        flyby.stop();
        flyby.start(false);
        lastProgramsCount = renderer.info.programs?.length ?? 0;
        lastProgramsDelta = 0;
        activeFlybyAudit = {
          samples: [],
          warmupFrames: 20,
          lastNow: 0,
          resolve,
        };
      }),
    seamState: () => ({
      frozen: seamFrozen,
      fog: scene.fog !== null,
      bloom: bloomPass.enabled,
      linear: renderer.toneMapping === THREE.NoToneMapping,
      realCells: [...cityStreamer.getActiveCellKeys()],
    }),
    getConfig: () => JSON.parse(serializeCityConfig()),
    audit: runSceneAudit,
  };

  const applyVisualConfigLive = (rawOverride: unknown) => {
    const clean = sanitizeVisualConfigOverride(rawOverride);
    if (clean.lighting) Object.assign(CITY_CONFIG.lighting, clean.lighting);
    if (clean.fog) Object.assign(CITY_CONFIG.horizon, clean.fog);
    if (clean.impostors) {
      const { canyonBounceIntensity, ...impFields } = clean.impostors;
      Object.assign(CITY_CONFIG.horizon, impFields);
      if (canyonBounceIntensity !== undefined) {
        CITY_CONFIG.streetscape.canyonBounceIntensity = canyonBounceIntensity;
      }
    }
    if (clean.lut) {
      const { enabled, intensity, ...lutFields } = clean.lut;
      if (enabled !== undefined) CITY_CONFIG.lighting.lutEnabled = enabled;
      if (intensity !== undefined) CITY_CONFIG.lighting.lutIntensity = intensity;
      if (Object.keys(lutFields).length > 0) colorGradingPass.applyParamsOverride(lutFields);
    }
    environment.applyLiveConfig(renderer);
    updateAnalyticNightUniforms();
    cityStreamer.applyLiveConfig();
    horizonImpostors.applyLiveConfig();
    infiniteGround.applyLiveConfig();
    environmentalMotion.applyLiveConfig(scene);
    syncBloomConfig();
    renderer.shadowMap.needsUpdate = true;
    return clean;
  };
  devWin.__applyVisualConfig = applyVisualConfigLive;
  devWin.__setColorGradingPreset = (presetId: MoodPresetId) => {
    applyMoodPreset(presetId);
    colorGradingPass.setPreset(presetId);
    environment.applyLiveConfig(renderer);
    environment.sky?.bakeInitialEnvironment();
    updateAnalyticNightUniforms();
    cityStreamer.applyLiveConfig();
    horizonImpostors.applyLiveConfig();
    infiniteGround.applyLiveConfig();
    environmentalMotion.applyLiveConfig(scene);
    syncBloomConfig();
    renderer.shadowMap.needsUpdate = true;
  };
  devWin.__getVisualAuditState = () => ({
    fogFar: CITY_CONFIG.fogSync.fogFar,
    chunkLoadRadius: CITY_CONFIG.streaming.chunkLoadRadius,
    streetPropsEnabled: CITY_CONFIG.streetscape.enabled,
    treesEnabled: CITY_CONFIG.streetscape.treesEnabled,
    streetDetailRadius: CITY_CONFIG.streaming.streetDetailRadius,
    outerDetailRadius: CITY_CONFIG.streaming.outerDetailRadius,
    detailFadeNear: CITY_CONFIG.streaming.detailFadeNear,
    detailFadeFar: CITY_CONFIG.streaming.detailFadeFar,
    cityPools: cityStreamer.getLivePoolAuditSummary(),
    dpr: renderer.getPixelRatio(),
    width: renderer.domElement.width,
    height: renderer.domElement.height,
    atlasReady: horizonImpostors.uniforms.uAtlasEnabled.value > 0.5,
  });
  devWin.__captureLookDevFrame = (presetId: MoodPresetId, graded: boolean) => {
    (devWin.__setColorGradingPreset as (id: MoodPresetId) => void)(presetId);
    colorGradingPass.enabled = true;
    colorGradingPass.setIntensity(graded && CITY_CONFIG.lighting.lutEnabled ? CITY_CONFIG.lighting.lutIntensity : 0);
    const prevPos = camera.position.clone();
    const prevQuat = camera.quaternion.clone();
    const prevFov = camera.fov;
    // Elevate calibration triad cleanly above the Manhattan skyline (y = 220m) in unobstructed
    // direct sun + live sky/PMREM/hemisphere, looking ~38 deg off the sun azimuth so the sunlit
    // hemisphere of the 18% grey ball faces the camera clearly.
    const sunAzRad = ((CITY_CONFIG.lighting.sunAzimuth ?? 45) + 180 + 38) * (Math.PI / 180);
    camera.position.set(19, 220, 48);
    camera.lookAt(
      19 + Math.sin(sunAzRad) * 28,
      218,
      48 + Math.cos(sunAzRad) * 28,
    );
    camera.fov = 50;
    camera.updateProjectionMatrix();
    camera.updateMatrixWorld(true);
    const rig = new LookDevCalibrationRig();
    rig.placeInFrontOf(camera, 4.6);
    scene.add(rig.group);
    horizonImpostors.updateFrustumVisibility(camera);
    renderer.info.reset();
    composer.render();
    const metadata = rig.computeScreenMetadata(camera, renderer.domElement.width, renderer.domElement.height);
    const dataUrl = renderer.domElement.toDataURL('image/png');
    scene.remove(rig.group);
    rig.dispose();
    camera.position.copy(prevPos);
    camera.quaternion.copy(prevQuat);
    camera.fov = prevFov;
    camera.updateProjectionMatrix();
    colorGradingPass.enabled = true;
    colorGradingPass.setIntensity(CITY_CONFIG.lighting.lutEnabled ? CITY_CONFIG.lighting.lutIntensity : 0);
    return { dataUrl, metadata };
  };
  devWin.__captureHeroFrame = (presetId: MoodPresetId, camMode: 'street' | 'skyline') => {
    (devWin.__setColorGradingPreset as (id: MoodPresetId) => void)(presetId);
    const prevPos = camera.position.clone();
    const prevQuat = camera.quaternion.clone();
    const prevFov = camera.fov;
    if (camMode === 'street') {
      camera.position.set(19, 3.2, 48);
      camera.lookAt(19, 18, -120);
      camera.fov = 65;
    } else {
      camera.position.set(-140, 125, 220);
      camera.lookAt(19, 45, 0);
      camera.fov = 55;
    }
    camera.updateProjectionMatrix();
    cityStreamer.update(camera.position.x, camera.position.z);
    horizonImpostors.update(camera.position.x, camera.position.z, cityStreamer.getActiveCellKeys(), true, (key) => cityStreamer.isChunkCommitted(key));
    infiniteGround.update(camera.position.x, camera.position.z);
    renderer.shadowMap.needsUpdate = true;
    horizonImpostors.updateFrustumVisibility(camera);
    renderer.info.reset();
    composer.render();
    const dataUrl = renderer.domElement.toDataURL('image/png');
    const horizonStats = horizonImpostors.getSectorCullStatsForAudit(camera);
    const perf = {
      programs: renderer.info.programs?.length ?? 0,
      drawCalls: sceneRenderStats.calls,
      triangles: sceneRenderStats.triangles,
      horizonTotalTriangles: horizonStats.totalTriangles,
      horizonFineBoundsVisibleEstimateTriangles: horizonStats.fineBoundsVisibleEstimateTriangles,
      horizonFineBoundsVisibleEstimateInstances: horizonStats.fineBoundsVisibleEstimateInstances,
    };
    camera.position.copy(prevPos);
    camera.quaternion.copy(prevQuat);
    camera.fov = prevFov;
    camera.updateProjectionMatrix();
    return { dataUrl, perf };
  };
  const urlParams = new URLSearchParams(window.location.search);
  const vcRaw = urlParams.get('visualConfig');
  if (vcRaw) {
    try {
      applyVisualConfigLive(JSON.parse(vcRaw));
    } catch {
      // Ignore malformed query param.
    }
  }
  devWin.__runVisualAudit = async () => {
    const audit = runImpostorPopAudit({
      scene,
      camera,
      renderer,
      config,
      cityStreamer,
      horizonImpostors,
      infiniteGroundMesh: infiniteGround.mesh,
      renderNow: () => {
        horizonImpostors.updateFrustumVisibility(camera);
        renderer.info.reset();
        composer.render();
      },
      syncPresetLive: () => {
        environment.applyLiveConfig(renderer);
        environment.sky?.bakeInitialEnvironment();
        updateAnalyticNightUniforms();
        cityStreamer.applyLiveConfig();
        horizonImpostors.applyLiveConfig();
        infiniteGround.applyLiveConfig();
    environmentalMotion.applyLiveConfig(scene);
        syncBloomConfig();
        renderer.shadowMap.needsUpdate = true;
      },
    });
    return audit;
  };
  devWin.__runRooftopAudit = async () =>
    runElevatedRooftopAudit({
      scene,
      camera,
      renderer,
      config,
      cityStreamer,
      horizonImpostors,
      infiniteGroundMesh: infiniteGround.mesh,
      renderNow: () => {
        horizonImpostors.updateFrustumVisibility(camera);
        renderer.info.reset();
        composer.render();
      },
      syncPresetLive: () => {
        environment.applyLiveConfig(renderer);
        environment.sky?.bakeInitialEnvironment();
        updateAnalyticNightUniforms();
        cityStreamer.applyLiveConfig();
        horizonImpostors.applyLiveConfig();
        infiniteGround.applyLiveConfig();
    environmentalMotion.applyLiveConfig(scene);
        syncBloomConfig();
        renderer.shadowMap.needsUpdate = true;
      },
    });
  devWin.__runMotionAudit = (mode: 'street-drive' | 'rooftop-flyover') => {
    structuralMotionAuditActive = true;
    const previousPosition = camera.position.clone();
    const previousQuaternion = camera.quaternion.clone();
    const previousFov = camera.fov;
    const previousPriorityX = smoothedPriorityX;
    const previousPriorityZ = smoothedPriorityZ;
    const frameDataUrls: string[] = [];
    const frameMetrics: Array<Record<string, number | boolean | string>> = [];
    const horizonCullSamples: Array<Record<string, number | number[]>> = [];
    const tierHistory = new Map<string, { beforeLast: string; last: string; changedAt: number }>();
    let oscillations = 0;
    const auditFrameCanvas = document.createElement('canvas');
    auditFrameCanvas.width = 320;
    auditFrameCanvas.height = 180;
    const auditFrameContext = auditFrameCanvas.getContext('2d');
    if (!auditFrameContext) throw new Error('Motion audit could not allocate its PNG capture surface');
    let pathX = 19;
    let pathZ = 48;
    let yaw = 0;
    let warmupFrames = 0;
    const frameCount = mode === 'street-drive' ? 72 : 60;
    const dt = 0.08;
    try {
      // The app may expose the audit before the normal loop has drained its
      // startup queue. Warm the stationary near-car set through real bounded
      // streamer/render ticks so frame 0 measures a live, ready street.
      if (mode === 'street-drive') {
        const warmSpeedMps = 60 / 3.6;
        const warmDt = 1 / 60;
        for (; warmupFrames < 360; warmupFrames++) {
          const leadM = warmSpeedMps * 1.4;
          camera.position.set(pathX, 3.2, pathZ - 9);
          camera.lookAt(pathX, 16, pathZ + 75);
          camera.updateProjectionMatrix();
          camera.updateMatrixWorld(true);
          const warmFadeFinished = cityStreamer.updateFade(warmDt);
          const chunksChanged = cityStreamer.update(pathX, pathZ, pathX, pathZ + leadM, 1.4, MAX_CITY_STREAM_UPLOAD_BYTES, camera.position.x, camera.position.z, 0, 1);
          cityStreamer.updateFrustum(camera);
          if (chunksChanged || warmFadeFinished) {
            horizonImpostors.syncActiveChunks(cityStreamer.getActiveCellKeys(), (key) => cityStreamer.isChunkCommitted(key));
          }
          if (horizonImpostors.needsRecenter(pathX, pathZ)) {
            horizonImpostors.update(
              pathX,
              pathZ,
              cityStreamer.getActiveCellKeys(),
              false,
              (key) => cityStreamer.isChunkCommitted(key),
              Math.min(MAX_HORIZON_ESTIMATED_UPLOAD_BYTES, Math.max(0, MAX_COMBINED_STREAM_UPLOAD_BYTES - cityStreamer.getFrameUploadedBufferBytes())),
            );
          }
          infiniteGround.update(pathX, pathZ);
          horizonImpostors.updateFrustumVisibility(camera);
          renderer.info.reset();
          composer.render();
          cityStreamer.takeUploadedBufferBytes();
          horizonImpostors.takeUploadedBufferBytes();
          if (cityStreamer.getMissingNearDetailCellCount(pathX, pathZ, 0, 1, 95) === 0) break;
        }
      }
      for (let frameIndex = 0; frameIndex < frameCount; frameIndex++) {
        const t = frameIndex / Math.max(1, frameCount - 1);
        const speedKmh = mode === 'street-drive'
          ? (frameIndex < 24
            ? 60 + (160 * frameIndex) / 23
            : frameIndex < 48
              ? 220 - (180 * (frameIndex - 24)) / 23
              : 40 + 55 * Math.sin((frameIndex - 48) / 23 * Math.PI))
          : 150 + 100 * (0.5 + 0.5 * Math.sin(t * Math.PI * 2));
        if (mode === 'street-drive' && frameIndex >= 48) yaw = ((frameIndex - 48) / 23) * Math.PI / 2;
        if (mode === 'rooftop-flyover') yaw = Math.sin(t * Math.PI * 2) * 0.18;
        const forwardX = Math.sin(yaw);
        const forwardZ = Math.cos(yaw);
        const speedMps = speedKmh / 3.6;
        const street = mode === 'street-drive';
        const height = street ? 3.2 : 165;
        const back = street ? 9 : 0;
        const lookAhead = street ? 75 : 125;
        const leadM = Math.min(speedMps * 1.4, 120);
        // Keep the 80ms filmstrip sample spacing, but execute five true 60Hz
        // streamer/render ticks inside it. The former one-update-per-sample
        // audit gave uploads 1/5 the live throughput and manufactured queue misses.
        let cityUploadedBytes = 0;
        let horizonUploadedBytes = 0;
        let maxSubframeUploadedBytes = 0;
        let maxSubframeCityUploadedBytes = 0;
        let maxSubframeHorizonUploadedBytes = 0;
        let cityBytesAtUploadPeak = 0;
        let horizonBytesAtUploadPeak = 0;
        let maxIdleCityUploadedBytes = 0;
        let idleCitySubframes = 0;
        let renderSubmitTotalMs = 0;
        const substeps = 5;
        const subDt = dt / substeps;
        for (let substep = 0; substep < substeps; substep++) {
          pathX += forwardX * speedMps * subDt;
          pathZ += forwardZ * speedMps * subDt;
          camera.position.set(pathX - forwardX * back, height, pathZ - forwardZ * back);
          camera.lookAt(pathX + forwardX * lookAhead, street ? 16 : 115, pathZ + forwardZ * lookAhead);
          camera.fov = street ? 68 : 70;
          camera.updateProjectionMatrix();
          camera.updateMatrixWorld(true);
          const hadPendingCityWork = cityStreamer.getPendingVisualCount() > 0;
          const fadeFinished = cityStreamer.updateFade(subDt);
          const chunksChanged = cityStreamer.update(
            pathX,
            pathZ,
            pathX + forwardX * leadM,
            pathZ + forwardZ * leadM,
            speedMps > 0.1 ? leadM / speedMps : 0.5,
            MAX_CITY_STREAM_UPLOAD_BYTES,
            camera.position.x,
            camera.position.z,
            forwardX,
            forwardZ,
          );
          cityStreamer.updateFrustum(camera);
          if (chunksChanged || fadeFinished) {
            horizonImpostors.syncActiveChunks(cityStreamer.getActiveCellKeys(), (key) => cityStreamer.isChunkCommitted(key));
          }
          if (horizonImpostors.needsRecenter(pathX, pathZ)) {
            horizonImpostors.update(
              pathX,
              pathZ,
              cityStreamer.getActiveCellKeys(),
              false,
              (key) => cityStreamer.isChunkCommitted(key),
              Math.min(MAX_HORIZON_ESTIMATED_UPLOAD_BYTES, Math.max(0, MAX_COMBINED_STREAM_UPLOAD_BYTES - cityStreamer.getFrameUploadedBufferBytes())),
            );
          }
          infiniteGround.update(pathX, pathZ);
          horizonImpostors.updateFrustumVisibility(camera);
          renderer.info.reset();
          const renderStart = performance.now();
          composer.render();
          renderSubmitTotalMs += performance.now() - renderStart;
          // Match the live loop: drain both per-rendered-frame counters after draw.
          const cityBytes = cityStreamer.takeUploadedBufferBytes();
          const horizonBytes = horizonImpostors.takeUploadedBufferBytes();
          cityUploadedBytes += cityBytes;
          horizonUploadedBytes += horizonBytes;
          maxSubframeCityUploadedBytes = Math.max(maxSubframeCityUploadedBytes, cityBytes);
          maxSubframeHorizonUploadedBytes = Math.max(maxSubframeHorizonUploadedBytes, horizonBytes);
          const subframeUploadedBytes = cityBytes + horizonBytes;
          if (subframeUploadedBytes > maxSubframeUploadedBytes) {
            maxSubframeUploadedBytes = subframeUploadedBytes;
            cityBytesAtUploadPeak = cityBytes;
            horizonBytesAtUploadPeak = horizonBytes;
          }
          if (!hadPendingCityWork && !chunksChanged && cityStreamer.getPendingVisualCount() === 0) {
            idleCitySubframes++;
            maxIdleCityUploadedBytes = Math.max(maxIdleCityUploadedBytes, cityBytes);
          }
        }
        const renderSubmitMs = renderSubmitTotalMs / substeps;
        const uploadedBytes = cityUploadedBytes + horizonUploadedBytes;
        auditFrameContext.drawImage(renderer.domElement, 0, 0, 320, 180);
        frameDataUrls.push(auditFrameCanvas.toDataURL('image/png'));
        const activeKeys = cityStreamer.getActiveCellKeys();
        const hlodCounts = horizonImpostors.getHlodTierCounts((key) => cityStreamer.isChunkCommitted(key));
        let committedShellCells = 0;
        let floatingWindowCells = 0;
        for (const key of activeKeys) {
          const tier = horizonImpostors.getCellRepresentationTierForAudit(key, (cellKey) => cityStreamer.isChunkCommitted(cellKey));
          const history = tierHistory.get(key);
          if (!history) tierHistory.set(key, { beforeLast: '', last: tier, changedAt: frameIndex });
          else if (tier !== history.last) {
            if (tier === history.beforeLast && frameIndex - history.changedAt <= 60) oscillations++;
            history.beforeLast = history.last;
            history.last = tier;
            history.changedAt = frameIndex;
          }
          if (!cityStreamer.isChunkCommitted(key)) continue;
          committedShellCells++;
          const slices = cityStreamer.getChunkAuditSlices(key);
          const hasWindows = slices.some((slice) => String(slice.poolName).startsWith('interior-windows-'));
          const hasOpaqueShell = slices.some((slice) => slice.category === 0 && !String(slice.poolName).startsWith('interior-windows-'));
          if (hasWindows && !hasOpaqueShell) floatingWindowCells++;
        }
        const representedCells = hlodCounts.lod0HeroCells + hlodCounts.lod1ProxyCells + hlodCounts.lod2HorizonCells;
        const missingNearPropCellKeys = cityStreamer.getMissingNearDetailCellKeys(pathX, pathZ, forwardX, forwardZ, 95);
        // Audit a rotating sample of frames so the culling gate covers the live
        // camera's full motion instead of only the final screenshot orientation.
        if (frameIndex % 6 === 0 || frameIndex === frameCount - 1) {
          const cull = horizonImpostors.getSectorCullStatsForAudit(camera);
          horizonCullSamples.push({
            frameIndex,
            totalTriangles: cull.totalTriangles,
            sectorCandidateTriangles: cull.sectorCandidateTriangles,
            sectorCulledTriangles: cull.sectorCulledTriangles,
            fineBoundsVisibleEstimateTriangles: cull.fineBoundsVisibleEstimateTriangles,
            fineBoundsVisibleEstimateInstances: cull.fineBoundsVisibleEstimateInstances,
            fineBoundsCulledEstimateTriangles: cull.fineBoundsCulledEstimateTriangles,
            // `sectorCulledPct` reflects triangles removed from Three's draw submission.
            // `fineBoundsCulledPct` is a vertex-stage visibility estimate only.
            sectorCulledPct: cull.totalTriangles > 0 ? (cull.sectorCulledTriangles / cull.totalTriangles) * 100 : 0,
            fineBoundsCulledPct: cull.totalTriangles > 0 ? (cull.fineBoundsCulledEstimateTriangles / cull.totalTriangles) * 100 : 0,
            visibleSectors: cull.visibleSectors,
          });
        }
        frameMetrics.push({ frameIndex, speedKmh, renderSubmitMs, committedShellCells, committedDetailCells: cityStreamer.getCommittedDetailCellCount(), missingNearPropCells: missingNearPropCellKeys.length, missingNearPropCellKeys: missingNearPropCellKeys.join('|'), urgentUploadChunkKey: cityStreamer.getUrgentUploadChunkKey() ?? '', uploadedBytes, cityUploadedBytes, horizonUploadedBytes, maxSubframeUploadedBytes, cityBytesAtUploadPeak, horizonBytesAtUploadPeak, maxSubframeCityUploadedBytes, maxSubframeHorizonUploadedBytes, maxIdleCityUploadedBytes, idleCitySubframes, pendingVisualChunks: cityStreamer.getPendingVisualCount(), oscillations, floatingWindowCells, activeCells: activeKeys.size, lod0HeroCells: hlodCounts.lod0HeroCells, lod1ProxyCells: hlodCounts.lod1ProxyCells, lod2HorizonCells: hlodCounts.lod2HorizonCells, trackedCells: hlodCounts.trackedCells, representationHoles: Math.max(0, hlodCounts.trackedCells - representedCells), horizonInstances: horizonImpostors.getVisibleInstanceCount(), programs: renderer.info.programs?.length ?? 0, drawCalls: sceneRenderStats.calls });
      }
      const horizonSectorCull = horizonImpostors.getSectorCullStatsForAudit(camera);
      camera.updateMatrixWorld(true);
      const cityFrustum = new THREE.Frustum().setFromProjectionMatrix(
        new THREE.Matrix4().multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse),
      );
      const cityPoolFrustumTotals = new Map<string, {
        totalTriangles: number;
        frustumCandidateTriangles: number;
        chunkKeys: Set<string>;
        candidateChunkKeys: Set<string>;
      }>();
      let totalCityPoolTriangles = 0;
      let frustumCandidateCityTriangles = 0;
      let totalCityChunks = 0;
      let candidateCityChunks = 0;
      for (const key of cityStreamer.getMountedCellKeysForAudit()) {
        const bounds = cityStreamer.getChunkAuditBounds(key);
        if (!bounds) continue;
        const candidate = cityFrustum.intersectsBox(bounds);
        totalCityChunks++;
        if (candidate) candidateCityChunks++;
        for (const slice of cityStreamer.getChunkAuditSlices(key)) {
          const triangles = Number(slice.triangles ?? 0);
          if (triangles <= 0) continue;
          const poolName = String(slice.poolName ?? 'unknown');
          const row = cityPoolFrustumTotals.get(poolName) ?? {
            totalTriangles: 0,
            frustumCandidateTriangles: 0,
            chunkKeys: new Set<string>(),
            candidateChunkKeys: new Set<string>(),
          };
          row.totalTriangles += triangles;
          row.chunkKeys.add(key);
          totalCityPoolTriangles += triangles;
          if (candidate) {
            row.frustumCandidateTriangles += triangles;
            row.candidateChunkKeys.add(key);
            frustumCandidateCityTriangles += triangles;
          }
          cityPoolFrustumTotals.set(poolName, row);
        }
      }
      const cityPoolFrustumAudit = {
        method: 'per-cell world Box3 intersection with the final audit camera frustum; conservative candidate count before occlusion',
        totalCityChunks,
        candidateCityChunks,
        culledCityChunks: Math.max(0, totalCityChunks - candidateCityChunks),
        totalCityPoolTriangles,
        frustumCandidateCityTriangles,
        frustumCandidateTrianglePct: totalCityPoolTriangles > 0 ? (frustumCandidateCityTriangles / totalCityPoolTriangles) * 100 : 0,
        topPools: [...cityPoolFrustumTotals.entries()]
          .map(([poolName, values]) => ({
            poolName,
            totalTriangles: values.totalTriangles,
            frustumCandidateTriangles: values.frustumCandidateTriangles,
            chunks: values.chunkKeys.size,
            candidateChunks: values.candidateChunkKeys.size,
          }))
          .sort((a, b) => b.totalTriangles - a.totalTriangles)
          .slice(0, 20),
      };
      const renderSubmitSamples = frameMetrics.map((frame) => Number(frame.renderSubmitMs)).sort((a, b) => a - b);
      return {
        mode,
        warmupFrames,
        frameDataUrls,
        frameMetrics,
        horizonCullSamples,
        livePoolAudit: cityStreamer.getLivePoolAuditSummary(),
        liveRenderBreakdown: computeRenderBreakdown(scene, renderer, camera, sceneRenderStats, useBloom()),
        horizonSectorCull,
        cityPoolFrustumAudit,
        meanRenderSubmitMs: renderSubmitSamples.reduce((sum, value) => sum + value, 0) / renderSubmitSamples.length,
        p95RenderSubmitMs: renderSubmitSamples[Math.floor(renderSubmitSamples.length * 0.95)] ?? 0,
        maxPrograms: Math.max(...frameMetrics.map((frame) => Number(frame.programs))),
        maxDrawCalls: Math.max(...frameMetrics.map((frame) => Number(frame.drawCalls))),
        maxCommittedShellCells: Math.max(...frameMetrics.map((frame) => Number(frame.committedShellCells))),
        oscillations,
        floatingWindowFrames: frameMetrics.filter((frame) => Number(frame.floatingWindowCells) > 0).length,
      };
    } finally {
      camera.position.copy(previousPosition);
      camera.quaternion.copy(previousQuaternion);
      camera.fov = previousFov;
      camera.updateProjectionMatrix();
      smoothedPriorityX = previousPriorityX;
      smoothedPriorityZ = previousPriorityZ;
      structuralMotionAuditActive = false;
    }
  };
  devWin.__runTopDownAudit = (options?: {
    x?: number;
    y?: number;
    z?: number;
    pitchDeg?: number;
    nudgeMeters?: number;
    nudgeDeg?: number;
  }) => {
    structuralMotionAuditActive = true;
    const previousPosition = camera.position.clone();
    const previousQuaternion = camera.quaternion.clone();
    const previousFov = camera.fov;
    const previousNear = camera.near;
    const previousPriorityX = smoothedPriorityX;
    const previousPriorityZ = smoothedPriorityZ;
    const x = options?.x ?? 19;
    const y = options?.y ?? 280;
    const z = options?.z ?? 48;
    const pitchDeg = options?.pitchDeg ?? -88;
    const nudgeMeters = options?.nudgeMeters ?? 0.15;
    const nudgeDeg = options?.nudgeDeg ?? 0.2;
    const setAerialPose = (px: number, py: number, pz: number, pitch: number) => {
      const absPitchRad = Math.abs(pitch) * Math.PI / 180;
      const forwardDist = py / Math.max(Math.tan(absPitchRad), 1e-4);
      camera.position.set(px, py, pz);
      camera.up.set(0, 1, 0);
      camera.lookAt(px, 0, pz - forwardDist);
      camera.updateMatrixWorld(true);
      applyCameraNear();
      camera.updateProjectionMatrix();
    };
    try {
      setAerialPose(x, y, z, pitchDeg);
      const cellSize = getCellSize(config);
      for (let frame = 0; frame < 420; frame++) {
        const fadeFinished = cityStreamer.updateFade(1 / 60);
        const changed = cityStreamer.update(
          x, z, x, z, 0.5, MAX_CITY_STREAM_UPLOAD_BYTES,
          camera.position.x, camera.position.z, 0, -1,
        );
        cityStreamer.updateFrustum(camera);
        if (changed || fadeFinished) {
          horizonImpostors.syncActiveChunks(
            cityStreamer.getActiveCellKeys(),
            (key) => cityStreamer.isChunkCommitted(key),
            1000,
          );
        }
        if (horizonImpostors.needsRecenter(x, z)) {
          horizonImpostors.update(
            x, z, cityStreamer.getActiveCellKeys(), false,
            (key) => cityStreamer.isChunkCommitted(key),
            Math.min(
              MAX_HORIZON_ESTIMATED_UPLOAD_BYTES,
              Math.max(0, MAX_COMBINED_STREAM_UPLOAD_BYTES - cityStreamer.getFrameUploadedBufferBytes()),
            ),
          );
        }
        infiniteGround.update(x, z);
        horizonImpostors.updateTransitionState(1002, x, z);
        horizonImpostors.updateFrustumVisibility(camera);
        renderer.info.reset();
        composer.render();
        cityStreamer.takeUploadedBufferBytes();
        horizonImpostors.takeUploadedBufferBytes();
        if (
          frame >= 30 &&
          cityStreamer.getPendingVisualCount() === 0 &&
          cityStreamer.isCoreShellCorridorReady(x, z, 120)
        ) {
          break;
        }
      }
      // Ensure transition clock has expired so committed LOD1 proxies are fully settled.
      horizonImpostors.syncActiveChunks(
        cityStreamer.getActiveCellKeys(),
        (key) => cityStreamer.isChunkCommitted(key),
        1000,
      );
      horizonImpostors.updateTransitionState(1005, x, z);
      const centerCellX = Math.round(x / cellSize);
      const centerCellZ = Math.round(z / cellSize);
      let overlappingLod1Cells = 0;
      let committedLod0Cells = 0;
      for (const key of cityStreamer.getActiveCellKeys()) {
        if (!cityStreamer.isChunkCommitted(key)) continue;
        committedLod0Cells++;
        const comma = key.indexOf(',');
        const cx = Number(key.slice(0, comma));
        const cz = Number(key.slice(comma + 1));
        const distXZ = Math.hypot(cx * cellSize - x, cz * cellSize - z);
        if (distXZ <= 120) {
          const auditEntry = horizonImpostors.getAuditCellInstanceState(key) as {
            instances?: Array<{ visible?: number }>;
          };
          const hasVisibleProxy = (auditEntry.instances ?? []).some((inst) => (inst.visible ?? 0) > 0.25 && (inst.visible ?? 0) < 0.85);
          if (hasVisibleProxy) overlappingLod1Cells++;
        }
      }
      setAerialPose(x, y, z, pitchDeg);
      horizonImpostors.updateFrustumVisibility(camera);
      renderer.info.reset();
      composer.render();
      const frameAUrl = renderer.domElement.toDataURL('image/png');
      const renderStats = {
        triangles: sceneRenderStats.triangles,
        drawCalls: sceneRenderStats.calls,
        programs: renderer.info.programs?.length ?? 0,
      };
      setAerialPose(x + nudgeMeters, y, z, pitchDeg + nudgeDeg);
      horizonImpostors.updateFrustumVisibility(camera);
      renderer.info.reset();
      composer.render();
      const frameBUrl = renderer.domElement.toDataURL('image/png');
      return {
        pose: { x, y, z, pitchDeg, nudgeMeters, nudgeDeg, centerCellX, centerCellZ },
        cameraNear: camera.near,
        cameraFar: camera.far,
        renderStats,
        committedLod0Cells,
        overlappingLod1Cells,
        frameAUrl,
        frameBUrl,
      };
    } finally {
      camera.position.copy(previousPosition);
      camera.quaternion.copy(previousQuaternion);
      camera.fov = previousFov;
      camera.near = previousNear;
      camera.updateProjectionMatrix();
      smoothedPriorityX = previousPriorityX;
      smoothedPriorityZ = previousPriorityZ;
      structuralMotionAuditActive = false;
    }
  };
  devWin.__runStage2VisualAudit = () => {
    structuralMotionAuditActive = true;
    const previousPosition = camera.position.clone();
    const previousQuaternion = camera.quaternion.clone();
    const previousFov = camera.fov;
    const auditRender = () => {
      horizonImpostors.updateFrustumVisibility(camera);
      renderer.info.reset();
      composer.render();
      return {
        programs: renderer.info.programs?.length ?? 0,
        drawCalls: sceneRenderStats.calls,
      };
    };
    const settleSpawnStreet = () => {
      const x = 19;
      const z = 48;
      const leadM = 30;
      let uploadPeak = 0;
      for (let frame = 0; frame < 360; frame++) {
        camera.position.set(x, 3.8, z - 9);
        camera.lookAt(x, 13, z + 75);
        camera.updateMatrixWorld(true);
        const fadeFinished = cityStreamer.updateFade(1 / 60);
        const changed = cityStreamer.update(x, z, x, z + leadM, 1.4, MAX_CITY_STREAM_UPLOAD_BYTES,
          camera.position.x, camera.position.z, 0, 1);
        cityStreamer.updateFrustum(camera);
        if (changed || fadeFinished) {
          horizonImpostors.syncActiveChunks(cityStreamer.getActiveCellKeys(), (key) => cityStreamer.isChunkCommitted(key));
        }
        if (horizonImpostors.needsRecenter(x, z)) {
          horizonImpostors.update(x, z, cityStreamer.getActiveCellKeys(), false,
            (key) => cityStreamer.isChunkCommitted(key),
            Math.min(MAX_HORIZON_ESTIMATED_UPLOAD_BYTES,
              Math.max(0, MAX_COMBINED_STREAM_UPLOAD_BYTES - cityStreamer.getFrameUploadedBufferBytes())));
        }
        infiniteGround.update(x, z);
        horizonImpostors.updateFrustumVisibility(camera);
        renderer.info.reset();
        composer.render();
        const cityBytes = cityStreamer.takeUploadedBufferBytes();
        const horizonBytes = horizonImpostors.takeUploadedBufferBytes();
        uploadPeak = Math.max(uploadPeak, cityBytes + horizonBytes);
        if (cityStreamer.getMissingNearDetailCellCount(x, z, 0, 1, 95) === 0) break;
      }
      camera.position.set(x, 4.5, z - 9);
      camera.lookAt(x + 3, 8, z + 34);
      camera.fov = 68;
      camera.updateProjectionMatrix();
      camera.updateMatrixWorld(true);
      horizonImpostors.updateFrustumVisibility(camera);
      renderer.info.reset();
      composer.render();
      const metrics = {
        missingNearDetailCells: cityStreamer.getMissingNearDetailCellCount(x, z, 0, 1, 95),
        uploadPeak,
        programs: renderer.info.programs?.length ?? 0,
        drawCalls: sceneRenderStats.calls,
        png: renderer.domElement.toDataURL('image/png'),
      };
      let fadeMaterialCount = 0;
      const unsafePools: string[] = [];
      scene.traverse((object) => {
        if (!(object instanceof THREE.Mesh) || object.visible === false) return;
        const materials = Array.isArray(object.material) ? object.material : [object.material];
        for (const material of materials) {
          const options = material.userData.analyticNightOptions as { distanceFade?: boolean; treeFoliage?: boolean } | undefined;
          if (!options?.distanceFade && !options?.treeFoliage) continue;
          fadeMaterialCount++;
          if (material.transparent && !material.depthWrite) unsafePools.push(object.name || material.name || 'unnamed');
        }
      });
      return { ...metrics, fadeMaterialCount, unsafePools };
    };
    const checkOcclusionDepth = () => {
      const target = new THREE.WebGLRenderTarget(2, 2, { depthBuffer: true, stencilBuffer: false });
      const probe = new THREE.Scene();
      const probeCamera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0.1, 10);
      probeCamera.position.set(0, 0, 5);
      probeCamera.lookAt(0, 0, 0);
      const front = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), new THREE.MeshBasicMaterial({
        color: 0xff0000, transparent: true, opacity: 1, depthWrite: true, toneMapped: false,
      }));
      front.position.z = 1;
      front.renderOrder = 0;
      const back = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), new THREE.MeshBasicMaterial({
        color: 0x0000ff, transparent: true, opacity: 1, depthWrite: true, toneMapped: false,
      }));
      back.position.z = 0;
      back.renderOrder = 1;
      probe.add(front, back);
      const previousTarget = renderer.getRenderTarget();
      const pixel = new Uint8Array(4);
      const previousClearColor = renderer.getClearColor(new THREE.Color()).clone();
      const previousClearAlpha = renderer.getClearAlpha();
      try {
        renderer.setRenderTarget(target);
        renderer.setClearColor(0x000000, 1);
        renderer.clear(true, true, true);
        renderer.render(probe, probeCamera);
        renderer.readRenderTargetPixels(target, 1, 1, 1, 1, pixel);
      } finally {
        renderer.setRenderTarget(previousTarget);
        renderer.setClearColor(previousClearColor, previousClearAlpha);
        front.geometry.dispose();
        back.geometry.dispose();
        front.material.dispose();
        back.material.dispose();
        target.dispose();
      }
      return { foregroundRed: pixel[0], backgroundBlue: pixel[2], passed: pixel[0] > 220 && pixel[2] < 35 };
    };
    try {
      const closeCorner = settleSpawnStreet();
      const spawnVisibleInstances = horizonImpostors.getVisibleInstanceCount();
      const roofApproachFrames: Array<{ distanceM: number; png: string }> = [];
      let roofApproachUploadPeak = 0;
      // Move a high view toward the settled spawn skyline. A box now receives one
      // camera-distance sample in its vertex shader, so its roof corners stay level.
      for (let distanceM = 460; distanceM >= 180; distanceM -= 40) {
        const x = 19;
        const z = 48 + distanceM;
        camera.position.set(x + 24, 178, z);
        camera.lookAt(x, 96, 48);
        camera.updateMatrixWorld(true);
        for (let tick = 0; tick < 16; tick++) {
          horizonImpostors.update(x, z, cityStreamer.getActiveCellKeys(), false,
            (key) => cityStreamer.isChunkCommitted(key), MAX_HORIZON_ESTIMATED_UPLOAD_BYTES);
          horizonImpostors.updateFrustumVisibility(camera);
          renderer.info.reset();
          composer.render();
          roofApproachUploadPeak = Math.max(roofApproachUploadPeak, horizonImpostors.takeUploadedBufferBytes());
        }
        roofApproachFrames.push({ distanceM, png: renderer.domElement.toDataURL('image/png') });
      }
      let far: Record<string, unknown> = {};
      const x = 0;
      const z = 4000;
      camera.position.set(x, 165, z - 100);
      camera.lookAt(x, 115, z + 130);
      camera.fov = 70;
      camera.updateProjectionMatrix();
      camera.updateMatrixWorld(true);
      let uploadPeak = 0;
      let recenterFrames = 0;
      const emptyCity = new Set<string>();
      while (horizonImpostors.needsRecenter(x, z) && recenterFrames < 2500) {
        horizonImpostors.update(x, z, emptyCity, false, () => false, MAX_HORIZON_ESTIMATED_UPLOAD_BYTES);
        infiniteGround.update(x, z);
        horizonImpostors.updateFrustumVisibility(camera);
        renderer.info.reset();
        composer.render();
        uploadPeak = Math.max(uploadPeak, horizonImpostors.takeUploadedBufferBytes());
        recenterFrames++;
      }
      const coverage = horizonImpostors.getVisibleCompassCoverageForAudit(x, z, 2500);
      const farRender = auditRender();
      far = {
        recenterFrames,
        spawnVisibleInstances,
        visibleInstances: horizonImpostors.getVisibleInstanceCount(),
        visibleInstanceRetention: horizonImpostors.getVisibleInstanceCount() / Math.max(1, spawnVisibleInstances),
        ...coverage,
        uploadPeak: Math.max(uploadPeak, roofApproachUploadPeak),
        roofApproachDistances: roofApproachFrames.map((frame) => frame.distanceM),
        roofApproachFrames,
        programs: farRender.programs,
        drawCalls: farRender.drawCalls,
        png: renderer.domElement.toDataURL('image/png'),
      };
      return { closeCorner, far, occlusion: checkOcclusionDepth() };
    } finally {
      camera.position.copy(previousPosition);
      camera.quaternion.copy(previousQuaternion);
      camera.fov = previousFov;
      camera.updateProjectionMatrix();
      structuralMotionAuditActive = false;
    }
  };
  devWin.__bakeImpostorAtlases = async () => {
    const { bakeImpostorAtlases } = await import('./debug/impostorAtlasBaker');
    return bakeImpostorAtlases(renderer);
  };
  if (urlParams.get('audit') === 'lookdev') {
    setTimeout(() => {
      const lookdev = (['crisp-morning', 'golden-hour', 'dusk-night', 'overcast-rainy'] as MoodPresetId[]).map((id) => ({
        presetId: id,
        ungraded: (devWin.__captureLookDevFrame as (p: MoodPresetId, g: boolean) => unknown)(id, false),
        graded: (devWin.__captureLookDevFrame as (p: MoodPresetId, g: boolean) => unknown)(id, true),
      }));
      devWin.__lastLookDevAudit = lookdev;
    }, 600);
  }
}

let lastCanvasW = Math.round(window.innerWidth);
let lastCanvasH = Math.round(window.innerHeight);
let lastCanvasDpr = renderer.getPixelRatio();

function handleResize(force = false): void {
  if (flyby.isViewportOverridden()) return;
  const w = Math.max(1, Math.round(window.innerWidth));
  const h = Math.max(1, Math.round(window.innerHeight));
  const bounds = getDprBounds();
  const dpr = CITY_CONFIG.lighting.adaptiveDpr
    ? Math.max(bounds.min, Math.min(bounds.max, adaptiveDprCurrent || bounds.max))
    : bounds.hardMax;
  const dprChanged = Math.abs(dpr - lastCanvasDpr) > 0.001;
  if (!force && w === lastCanvasW && h === lastCanvasH && !dprChanged) {
    return;
  }
  lastCanvasW = w;
  lastCanvasH = h;
  lastCanvasDpr = dpr;
  camera.aspect = w / h;
  camera.updateProjectionMatrix();
  inspectorController.setAspect(w / h);
  renderer.setPixelRatio(dpr);
  renderer.setSize(w, h);
  composer.setPixelRatio(dpr);
  composer.setSize(w, h);
  applyBloomSize();
}
const onWindowResize = (): void => handleResize(false);
window.addEventListener('resize', onWindowResize);

const MAX_DT = 0.1;
let lastFlyInputSuspended = false;
let lastTime = performance.now();
let rafId = 0;
let fpsFrames = 0;
let fpsElapsed = 0;
let structuralMotionAuditActive = false;
let smoothedPriorityX = Number.NaN;
let smoothedPriorityZ = Number.NaN;

function animate(now: number): void {
  rafId = requestAnimationFrame(animate);
  if (structuralMotionAuditActive) return;
  const fpsCap = CITY_CONFIG.diagnostics.debugFpsCap;
  if (fpsCap !== 'uncapped') {
    const minFrameMs = 1000 / Number(fpsCap);
    if (now - lastTime < minFrameMs - 0.5) return;
  }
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

  const tFrameCpuStart = performance.now();
  const tDriveUpdateStart = performance.now();
  const drivingActive = driveController.update(dt);
  const driveUpdateMs = performance.now() - tDriveUpdateStart;
  const shouldSuspendFly = drivingActive || noclipRailActive || inspectorMode;
  if (lastFlyInputSuspended !== shouldSuspendFly) {
    lastFlyInputSuspended = shouldSuspendFly;
    flyCamera.setInputEnabled(!shouldSuspendFly);
  }
  if (lastHudDriveActive === true && !drivingActive) {
    flyCamera.syncFromCamera();
  }
  updateHudHints(drivingActive);
  const showDrivingHud =
    drivingActive &&
    CITY_CONFIG.driving.showHud &&
    !flyby.isRecording() &&
    hudElement?.style.display !== 'none';
  drivingHud.update(showDrivingHud, driveController.getTelemetry(), CITY_CONFIG.driving.stabilityMode);
  const flybyActive = !drivingActive && !noclipRailActive && flyby.update(dt);
  if (noclipRailActive && !drivingActive) {
    const alt = CITY_CONFIG.rails.noclipAltitudeM;
    const speedMps = Math.max(0, CITY_CONFIG.rails.noclipSpeedKmh) / 3.6;
    camera.position.x = noclipRailCenterX;
    camera.position.y = alt;
    camera.position.z += speedMps * dt;
    camera.lookAt(noclipRailCenterX, Math.max(4, alt * 0.55), camera.position.z + 120);
  } else if (!drivingActive && !flybyActive && !inspectorMode) {
    flyCamera.update(dt);
  }
  if (inspectorMode) {
    inspectorController.update(dt);
    frustumGizmo.update(camera, CITY_CONFIG.streaming.chunkLoadRadius, CITY_CONFIG.streaming.detailFadeFar);
  }
  applyCameraNear();
  updateGameplayCameraUniforms(camera);
  const focusPos = drivingActive ? driveController.getCarPosition() : camera.position;
  const tod = timeOfDayController.update(dt);
  if (tod.updated) {
    environment.applyLiveConfig(renderer);
    cityStreamer.applyLiveConfig();
    infiniteGround.applyLiveConfig();
    horizonImpostors.applyLiveConfig();
    environmentalMotion.applyLiveConfig(scene);
    syncBloomConfig();
    if (tod.sunMoved) {
      renderer.shadowMap.needsUpdate = true;
    }
  }
  const tFadeStart = performance.now();
  const fadeFinished = !seamFrozen && cityStreamer.updateFade(dt);
  lastPassTimings.fadeUpdateMs = performance.now() - tFadeStart;
  const noclipActive = !drivingActive && !flybyActive && !noclipRailActive;
  const prestageSpeedKmh = benchProfiler.active ? benchProfiler.speedTargetKmh : benchPrestageSpeedKmh;
  const driveTelemetryForStream = drivingActive ? driveController.getTelemetry() : null;
  camera.getWorldDirection(cameraForwardScratch);
  cameraForwardScratch.y = 0;
  if (cameraForwardScratch.lengthSq() > 1e-6) cameraForwardScratch.normalize();
  if (noclipActive) {
    flyCamera.getVelocity(streamVelocityScratch);
    writeNoclipStreamVectors(
      noclipStreamVectors,
      streamVelocityScratch.x,
      streamVelocityScratch.z,
      cameraForwardScratch.x,
      cameraForwardScratch.z,
    );
  }
  const planarFlySpeedMps = noclipActive ? noclipStreamVectors.speedMps : 0;
  const streamSpeedMps = noclipRailActive
    ? Math.max(0, CITY_CONFIG.rails.noclipSpeedKmh) / 3.6
    : noclipActive
      ? planarFlySpeedMps
      : prestageSpeedKmh > 0
        ? prestageSpeedKmh / 3.6
        : Math.max(0, (driveTelemetryForStream?.speedKmh ?? 0) / 3.6);
  if (noclipRailActive) {
    streamForwardScratch.set(0, 0, 1);
    streamViewForwardScratch.set(0, 0, 1);
  } else if (drivingActive) {
    const velocity = driveController.getCarVelocity();
    const planarSpeed = Math.hypot(velocity.x, velocity.z);
    if (planarSpeed > 2.0) {
      streamForwardScratch.set(velocity.x / planarSpeed, 0, velocity.z / planarSpeed);
    } else {
      const yaw = driveController.getCarYaw();
      streamForwardScratch.set(Math.sin(yaw), 0, Math.cos(yaw));
    }
  } else if (noclipActive) {
    streamForwardScratch.set(noclipStreamVectors.velocityForwardX, 0, noclipStreamVectors.velocityForwardZ);
    streamViewForwardScratch.set(noclipStreamVectors.viewForwardX, 0, noclipStreamVectors.viewForwardZ);
  } else if (cameraForwardScratch.lengthSq() > 1e-6) {
    streamForwardScratch.copy(cameraForwardScratch);
  }
  // Flight look direction is an immediate frustum-priority signal. Keep it
  // separate from velocity direction, which determines the staging lead.
  if (drivingActive) streamViewForwardScratch.copy(streamForwardScratch);
  else if (!noclipActive) streamViewForwardScratch.copy(streamForwardScratch);
  // Keep a 1.4s forward streaming focus, capped at 120m, so LOD0 shells and
  // shadow casters across the visible avenue are staged ahead of the car.
  const visualPriorityLead = Math.min(streamSpeedMps * 1.4, 120);
  const desiredPriorityX = focusPos.x + streamForwardScratch.x * visualPriorityLead;
  const desiredPriorityZ = focusPos.z + streamForwardScratch.z * visualPriorityLead;
  if (!Number.isFinite(smoothedPriorityX) || !Number.isFinite(smoothedPriorityZ)) {
    smoothedPriorityX = desiredPriorityX;
    smoothedPriorityZ = desiredPriorityZ;
  } else {
    smoothedPriorityX = dampForwardPriority(smoothedPriorityX, desiredPriorityX, dt, 0.5);
    smoothedPriorityZ = dampForwardPriority(smoothedPriorityZ, desiredPriorityZ, dt, 0.5);
  }
  // Keep the streamer's recovered speed estimate accurate while the forward
  // enqueue point is damped; using the undamped lead duration underestimates
  // the staging radius during high-speed acceleration and can miss a seam.
  const smoothedLeadM = Math.hypot(smoothedPriorityX - focusPos.x, smoothedPriorityZ - focusPos.z);
  const priorityLeadSeconds = streamSpeedMps > 0.1
    ? smoothedLeadM / streamSpeedMps
    : 0.5;
  cityStreamer.setUploadDiagnosticsEnabled(
    benchProfiler.active && !idleCityUploadDiagnosticLogged,
  );
  const chunksChanged = !seamFrozen && cityStreamer.update(
    focusPos.x,
    focusPos.z,
    smoothedPriorityX,
    smoothedPriorityZ,
    priorityLeadSeconds,
    MAX_CITY_STREAM_UPLOAD_BYTES,
    camera.position.x,
    camera.position.z,
    streamViewForwardScratch.x,
    streamViewForwardScratch.z,
  );
  lastPassTimings.chunkGenMs = cityStreamer.lastChunkGenMs;
  lastPassTimings.batchRebuildMs = cityStreamer.lastBatchRebuildMs;
  cityStreamer.updateFrustum(camera);
  if (!seamFrozen && (chunksChanged || fadeFinished)) {
    // Include commit visibility/late-fade ranges in the horizon pool's remaining
    // upload budget before its queued ring writes are admitted this frame.
    horizonImpostors.syncActiveChunks(cityStreamer.getActiveCellKeys(), (k) => cityStreamer.isChunkCommitted(k), now * 0.001);
  }
  if (!seamFrozen) infiniteGround.update(focusPos.x, focusPos.z);
  if (!seamFrozen && chunksChanged) {
    environmentalMotion.syncCells(cityStreamer.getActiveCellKeys(), config);
    pedestrianSystem.syncCells(cityStreamer.getActiveCellKeys());
  }
  updateEnvMotionUniforms(now * 0.001);
  environmentalMotion.update(focusPos.x, focusPos.y, focusPos.z, dt);
  pedestrianSystem.setPhysicsWorld(driveController.getJoltWorld());
  pedestrianSystem.update(focusPos.x, focusPos.y, focusPos.z, dt, camera);
  const tImpostorStart = performance.now();
  if (!seamFrozen && horizonImpostors.needsRecenter(focusPos.x, focusPos.z)) {
    // Incremental cell-slot ring pool drains at most 17 KiB of estimated writes/frame,
    // leaving room for sparse-range expansion when the driver flushes dirty VBO slices.
    rebuiltSinceRender = horizonImpostors.update(
      focusPos.x,
      focusPos.z,
      cityStreamer.getActiveCellKeys(),
      false,
      (key) => cityStreamer.isChunkCommitted(key),
      Math.min(MAX_HORIZON_ESTIMATED_UPLOAD_BYTES, Math.max(0, MAX_COMBINED_STREAM_UPLOAD_BYTES - cityStreamer.getFrameUploadedBufferBytes())),
    );
  }
  horizonImpostors.updateTransitionState(now * 0.001, focusPos.x, focusPos.z);
  lastPassTimings.impostorUpdateMs = performance.now() - tImpostorStart;
  FAA_BEACON_UNIFORMS.uTime.value = now * 0.001;
  const shadowForwardOffsetM = CITY_CONFIG.lighting.shadowMode === 'aaa-extended'
    ? (drivingActive ? Math.max(45, Math.min(110, streamSpeedMps * 1.4)) : 45)
    : (drivingActive ? Math.min(65, streamSpeedMps * (65 / (200 / 3.6))) : 0);
  const sunMoved = !seamFrozen && environment.updateShadowTarget(
    focusPos.x,
    focusPos.z,
    streamViewForwardScratch.x,
    streamViewForwardScratch.z,
    shadowForwardOffsetM,
  );
  // Re-bake on the same frame as each texel-snapped target move. The forward-shifted
  // frustum must not trail the car by a frame at highway speeds.
  if (sunMoved && CITY_CONFIG.lighting.shadowsEnabled) {
    renderer.shadowMap.needsUpdate = true;
  }
  const shadowHeights = horizonImpostors.shadowHeightMap;
  const shadowWasUpdating = shadowHeights.updating;
  const quietFrame = !chunksChanged && !fadeFinished && !rebuiltSinceRender;
  const tSweepStart = performance.now();
  shadowHeights.update(seamFrozen ? seamAnchor.x : camera.position.x,
    seamFrozen ? seamAnchor.y : camera.position.z, quietFrame);
  lastPassTimings.shadowSweepMs = performance.now() - tSweepStart;
  environment.updateSky(getRenderCamera(), dt, now * 0.001,
    quietFrame && !shadowWasUpdating && !shadowHeights.updating &&
      (!renderer.shadowMap.enabled || !CITY_CONFIG.lighting.enabled || !renderer.shadowMap.needsUpdate),
    shadowHeights.blocksFarSun);
  lastPassTimings.skyLutMs = environment.sky?.lastLutMs ?? 0;
  lastPassTimings.pmremMs = environment.sky?.lastPmremMs ?? 0;
  const shadowWillBake = renderer.shadowMap.enabled && renderer.shadowMap.needsUpdate;
  const sceneBusy =
    chunksChanged || fadeFinished || rebuiltSinceRender || cityStreamer.hasActiveFade();
  rebuiltSinceRender = false;

  // Adaptive DPR: exponential frame-time smoothing + consecutive-window hysteresis prevents resolution pumping.
  // Streaming/rebuild frames and >60 ms compile hitches are ignored so only sustained load adjusts resolution.
  if (
    CITY_CONFIG.lighting.adaptiveDpr &&
    !flyby.isActive() &&
    !flyby.isViewportOverridden() &&
    !document.hidden &&
    !sceneBusy
  ) {
    const frameMs = rawDt * 1000;
    if (frameMs > 0 && frameMs <= 60 && now > adaptiveWarmupUntilMs) {
      if (adaptiveSmoothedMs <= 0) {
        adaptiveSmoothedMs = frameMs;
      } else {
        const alpha = 1 - Math.exp(-rawDt * 2.2);
        adaptiveSmoothedMs += (frameMs - adaptiveSmoothedMs) * alpha;
      }
      adaptiveWindowSec += rawDt;
      if (frameMs < adaptiveFastestFrameMs) adaptiveFastestFrameMs = frameMs;
      if (adaptiveWindowSec >= 0.75) {
        const bounds = getDprBounds();
        // Detect vsync-locked displays (e.g. 60 Hz ~16.7 ms) so light views are not downscaled.
        const effectiveTarget = adaptiveFastestFrameMs >= 12 ? adaptiveFastestFrameMs * 1.18 : 8.33;
        if (adaptiveSmoothedMs > effectiveTarget * 1.08) {
          adaptiveHighWindows += 1;
          adaptiveLowWindows = 0;
        } else if (adaptiveSmoothedMs < effectiveTarget * 0.74) {
          adaptiveLowWindows += 1;
          adaptiveHighWindows = 0;
        } else {
          adaptiveHighWindows = 0;
          adaptiveLowWindows = 0;
        }
        if (now - lastDprChangeMs > 1500 && bounds.max > bounds.min + 0.001) {
          if (adaptiveHighWindows >= 3 && adaptiveDprCurrent > bounds.min + 0.001) {
            adaptiveDprCurrent = Math.max(bounds.min, Math.round((adaptiveDprCurrent - 0.1) * 20) / 20);
            applyRendererDpr(adaptiveDprCurrent);
            lastDprChangeMs = now;
            adaptiveHighWindows = 0;
            adaptiveWarmupUntilMs = now + 1000;
            adaptiveSmoothedMs = 0;
          } else if (adaptiveLowWindows >= 4 && adaptiveDprCurrent < bounds.max - 0.001) {
            adaptiveDprCurrent = Math.min(bounds.max, Math.round((adaptiveDprCurrent + 0.05) * 20) / 20);
            applyRendererDpr(adaptiveDprCurrent);
            lastDprChangeMs = now;
            adaptiveLowWindows = 0;
            adaptiveWarmupUntilMs = now + 1000;
            adaptiveSmoothedMs = 0;
          }
        }
        adaptiveWindowSec = 0;
        adaptiveFastestFrameMs = Infinity;
      }
    }
  }

  horizonImpostors.updateFrustumVisibility(camera);
  renderer.info.reset();
  const tRenderStart = performance.now();
  driveController.renderHeroShadow(renderer);
  if (useComposer()) {
    composer.render();
  } else {
    renderer.render(scene, getRenderCamera());
    sceneRenderStats.calls = renderer.info.render.calls;
    sceneRenderStats.triangles = renderer.info.render.triangles;
  }
  const totalRenderMs = performance.now() - tRenderStart;
  lastPassTimings.shadowBakeMs = shadowWillBake ? totalRenderMs : 0;
  lastPassTimings.renderMs = totalRenderMs;

  const cityUploadedBufferBytes = cityStreamer.takeUploadedBufferBytes();
  const horizonUploadedBufferBytes = horizonImpostors.takeUploadedBufferBytes();
  const uploadedBufferBytes = cityUploadedBufferBytes + horizonUploadedBufferBytes;
  // The pending queue can reach zero on the same frame its final GPU range is
  // flushed. Count that completion frame as visual work, not as an idle upload.
  const pendingVisualChunksForTelemetry = Math.max(
    cityStreamer.getPendingVisualCount(), cityUploadedBufferBytes > 0 ? 1 : 0,
  );
  if (
    benchProfiler.active && !idleCityUploadDiagnosticLogged &&
    pendingVisualChunksForTelemetry === 0 && cityUploadedBufferBytes > 4 * 1024
  ) {
    idleCityUploadDiagnosticLogged = true;
    console.info('[cityUploadIdleTrace]', JSON.stringify({
      cityUploadedBufferBytes,
      pendingVisualChunks: pendingVisualChunksForTelemetry,
      pendingCellQueueChunks: cityStreamer.getPendingCellQueueCount(),
      pendingUploadChunks: cityStreamer.getPendingUploadChunkCount(),
      buffers: cityStreamer.takeUploadDiagnostics(),
    }));
  }
  if (benchProfiler.active && drivingActive) {
    const cp = driveController.getCarPosition();
    const cellSize = getCellSize(config);
    const cellX0 = Math.floor(cp.x / cellSize);
    const cellZ = Math.round(cp.z / cellSize);
    const crossed = benchProfiler.updateCell(cellX0, cellZ);
    let corridorRequired = 0;
    let corridorCommitted = 0;
    // The half-cell centerline spans the four adjacent block rows at ±2 cells.
    const sideMin = cellX0 - 1;
    const sideMax = cellX0 + 2;
    const maxForwardCells = Math.ceil(160 / cellSize) + 1;
    for (let zOffset = 1; zOffset <= maxForwardCells; zOffset++) {
      const targetZ = cellZ + zOffset;
      if (targetZ * cellSize - cp.z > 160) continue;
        for (let targetX = sideMin; targetX <= sideMax; targetX++) {
          if (cityStreamer.isParkCell(targetX, targetZ)) continue;
        corridorRequired++;
        if (cityStreamer.isChunkCommitted(`${targetX},${targetZ}`)) corridorCommitted++;
      }
    }
    const forwardCorridorCoveragePct = corridorRequired > 0
      ? (corridorCommitted / corridorRequired) * 100
      : 100;
    const missedHeroAhead = crossed && corridorCommitted < corridorRequired ? 1 : 0;
    const missedJoltAhead = crossed && (
      !driveController.hasJoltChunk(cellX0, cellZ + 1) ||
      !driveController.hasJoltChunk(cellX0 + 1, cellZ + 1)
    ) ? 1 : 0;
    if (crossed && missedHeroAhead > 0 && !firstHeroMissLogged) {
      firstHeroMissLogged = true;
      const missedCells: Array<Record<string, unknown>> = [];
      for (let zOffset = 1; zOffset <= maxForwardCells; zOffset++) {
        const targetZ = cellZ + zOffset;
        if (targetZ * cellSize - cp.z > 160) continue;
        for (let targetX = sideMin; targetX <= sideMax; targetX++) {
          const key = `${targetX},${targetZ}`;
          if (cityStreamer.isParkCell(targetX, targetZ)) continue;
          if (!cityStreamer.isChunkCommitted(key)) {
            missedCells.push({ key, ...cityStreamer.getChunkUploadProgress(key) });
          }
        }
      }
      console.error('[heroCrossingMiss]', JSON.stringify({
        crossing: benchProfiler.crossings + 1,
        carPosition: cp.toArray(),
        forward: streamForwardScratch.toArray(),
        corridorCoveragePct: forwardCorridorCoveragePct,
        cells: missedCells,
      }));
    }
    const missedAhead = missedHeroAhead || missedJoltAhead ? 1 : 0;
    const driveTelemetry = driveController.getTelemetry();
    const joltStreamMs = driveController.getJoltStreamMs();
    const joltStepMs = driveTelemetry?.joltSimulationMs ?? 0;
    const groundRecenterMs = driveTelemetry?.groundRecenterMs ?? 0;
    const vehicleCamAudioMs = Math.max(0, driveUpdateMs - joltStreamMs - joltStepMs - groundRecenterMs);
    const cpuWorkMs = performance.now() - tFrameCpuStart;
    const done = benchProfiler.recordFrame(
      rawDt * 1000, cpuWorkMs, lastPassTimings.chunkGenMs, lastPassTimings.batchRebuildMs,
      lastPassTimings.impostorUpdateMs, joltStreamMs, joltStepMs, groundRecenterMs, vehicleCamAudioMs,
      totalRenderMs, uploadedBufferBytes, sceneRenderStats.calls, sceneRenderStats.triangles,
      renderer.info.programs?.length ?? 0, driveTelemetry?.speedKmh ?? 0,
      pendingVisualChunksForTelemetry, driveController.getPendingJoltItems(), missedAhead,
      shadowWillBake, driveTelemetry?.groundRecentered ?? false, crossed,
      cityUploadedBufferBytes, horizonUploadedBufferBytes,
      missedHeroAhead, missedJoltAhead,
      cityStreamer.getPendingCellQueueCount(), cityStreamer.getPendingUploadChunkCount(),
      forwardCorridorCoveragePct, cityStreamer.getAllocatedChunkSlotCount(),
    );
    if (done) finishBench(false);
  }

  const currentPrograms = renderer.info.programs?.length ?? 0;
  lastProgramsDelta = currentPrograms - lastProgramsCount;
  lastProgramsCount = currentPrograms;

  const heapNow = perfMem();
  lastPassTimings.gcDeltaBytes = heapNow > 0 && lastHeapBytes > 0 ? heapNow - lastHeapBytes : 0;
  lastHeapBytes = heapNow;

  if (activeFlybyAudit) {
    const audit = activeFlybyAudit;
    if (audit.warmupFrames > 0) {
      audit.warmupFrames -= 1;
      if (audit.warmupFrames <= 0 && flyby.isActive()) {
        // Flush compile/stream frames, rewind to Act I, then begin sampling.
        flyby.seek(0);
        audit.lastNow = now;
      }
    } else {
      const ms = now - audit.lastNow;
      audit.lastNow = now;
      const isSpike = ms > 16.7;
      audit.samples.push({
        ms,
        act: flyby.getCurrentAct().name,
        timestampMs: now,
        programsDelta: lastProgramsDelta,
        passes: isSpike ? { ...lastPassTimings } : undefined,
      });
      if (!flyby.isActive()) {
        activeFlybyAudit = null;
        flyby.stop();
        const x = camera.position.x;
        const z = camera.position.z;
        cityStreamer.rebuildAll(x, z);
        horizonImpostors.update(x, z, cityStreamer.getActiveCellKeys(), true, (key) => cityStreamer.isChunkCommitted(key));
        renderer.shadowMap.needsUpdate = true;
        audit.resolve(summarizeFlybyFrameSamples(audit.samples));
      }
    }
  }
}

rafId = requestAnimationFrame(animate);

window.addEventListener('beforeunload', () => {
  cancelAnimationFrame(rafId);
  window.removeEventListener('resize', onWindowResize);
  window.removeEventListener('keydown', onFlybyKey);
  flyby.dispose();
  debugMenu.dispose();
  driveController.dispose();
  drivingHud.dispose();
  sessionSaver.dispose();
  flyCamera.dispose();
  inspectorController.dispose();
  frustumGizmo.dispose();
  infiniteGround.dispose();
  horizonImpostors.dispose();
  cityStreamer.dispose();
  environment.dispose();
  colorGradingPass.dispose();
  sceneMsaaTarget.dispose();
  composer.dispose();
  renderer.dispose();
});
