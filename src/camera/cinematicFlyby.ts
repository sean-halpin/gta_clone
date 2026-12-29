import * as THREE from 'three';
import { CITY_CONFIG, getActiveMoodPresetId } from '../config/cityConfig';
import { generateCell } from '../world/cityLayout';
import { type CityConfig, getCellSize } from '../world/config';
import { computeRooftopSilhouetteBoxes, computeTierLayout } from '../world/manhattan/ManhattanBuildingGenerator';

export type FlybyActName = 'Street / Storefronts' | 'Window Climb' | 'Rooftop Crest' | 'Skyline +100m';

export const FLYBY_ACTS: ReadonlyArray<{ id: number; label: string; name: FlybyActName; start: number; end: number }> = [
  { id: 0, label: 'I', name: 'Street / Storefronts', start: 0, end: 0.26 },
  { id: 1, label: 'II', name: 'Window Climb', start: 0.26, end: 0.58 },
  { id: 2, label: 'III', name: 'Rooftop Crest', start: 0.58, end: 0.78 },
  { id: 3, label: 'IV', name: 'Skyline +100m', start: 0.78, end: 1 },
];

export interface FlybyCallbacks {
  onStateChange?: (state: { active: boolean; paused: boolean; recording: boolean }) => void;
  onPrewarmPosition?: (worldX: number, worldZ: number) => void;
  onResizeForRecording?: (width: number, height: number, pixelRatio: number) => void;
  onRestoreViewport?: () => void;
}

export interface FlybyRouteMetrics {
  heroCx: number;
  heroCz: number;
  heroRoofHeight: number;
  heroMaxTopY: number;
  localPeakRoofHeight: number;
  skylineTargetY: number;
  positionCurve: THREE.CatmullRomCurve3;
  lookAtCurve: THREE.CatmullRomCurve3;
}

const MAX_DT_CLAMP = 0.05;

/**
 * Look-target spline keyframes are grouped by act so each act's gaze beats align
 * with its camera choreography independent of spatial arc length:
 *   Act I [3 segs], Act II [4 segs], Act III [3 segs], Act IV skyline sweep [4 segs].
 */
const LOOK_ACT_SEGMENTS = [3, 4, 3, 4] as const;
const LOOK_TOTAL_SEGMENTS = LOOK_ACT_SEGMENTS.reduce((sum, n) => sum + n, 0);
const LOOK_CUMULATIVE_SEGMENTS = [
  0,
  LOOK_ACT_SEGMENTS[0],
  LOOK_ACT_SEGMENTS[0] + LOOK_ACT_SEGMENTS[1],
  LOOK_ACT_SEGMENTS[0] + LOOK_ACT_SEGMENTS[1] + LOOK_ACT_SEGMENTS[2],
  LOOK_TOTAL_SEGMENTS,
];
// Spline parameter s boundaries for each act (must match paceProgress()).
const ACT_S_BOUNDS = [0, 0.24, 0.56, 0.80, 1] as const;

/** Maps position-spline parameter s -> uniform Catmull keyframe parameter on lookAtCurve. */
function lookCurveParamFromS(s: number): number {
  const c = Math.max(0, Math.min(1, s));
  let act = 0;
  while (act < 3 && c > ACT_S_BOUNDS[act + 1]) act += 1;
  const s0 = ACT_S_BOUNDS[act];
  const s1 = ACT_S_BOUNDS[act + 1];
  const local = s1 > s0 ? Math.max(0, Math.min(1, (c - s0) / (s1 - s0))) : 0;
  const segStart = LOOK_CUMULATIVE_SEGMENTS[act];
  const segCount = LOOK_ACT_SEGMENTS[act];
  return (segStart + local * segCount) / LOOK_TOTAL_SEGMENTS;
}

function smoothstep(t: number): number {
  const c = Math.max(0, Math.min(1, t));
  return c * c * (3 - 2 * c);
}

/**
 * Weighted pacing curve mapping normalized playback time u ∈ [0,1] -> spline parameter s ∈ [0,1].
 * Keeps street level & parallax window climbs unhurried, gives the roof-to-skyline ascent
 * a sweeping sense of acceleration, and eases gently into a serene skyline hold.
 */
function paceProgress(u: number): number {
  const c = Math.max(0, Math.min(1, u));
  if (c < 0.26) {
    // Act I: calm ease-in sidewalk drift -> covers s in [0, 0.24]
    const t = c / 0.26;
    return 0.24 * (0.28 * t + 0.72 * smoothstep(t));
  }
  if (c < 0.58) {
    // Act II: steady gliding crane ascent -> covers s in [0.24, 0.56]
    const t = (c - 0.26) / 0.32;
    return 0.24 + 0.32 * (0.85 * t + 0.15 * smoothstep(t));
  }
  if (c < 0.78) {
    // Act III: sweeping crest & pullback acceleration -> covers s in [0.56, 0.80]
    const t = (c - 0.58) / 0.20;
    return 0.56 + 0.24 * smoothstep(t);
  }
  // Act IV: stately deceleration into weightless hold -> covers s in [0.80, 1.0]
  const t = (c - 0.78) / 0.22;
  const decel = 1 - Math.pow(1 - t, 2.2);
  return 0.80 + 0.20 * decel;
}

function getTargetFov(u: number, baseFov: number): number {
  const cfg = CITY_CONFIG.flyby;
  if (!cfg.fovBreathing) return baseFov;
  const amt = cfg.fovBreathAmount;
  const street = 48;
  const climb = 43;
  const skyline = 53;
  let desired: number;
  if (u < 0.26) {
    desired = THREE.MathUtils.lerp(street, climb, smoothstep((u - 0.18) / 0.12));
  } else if (u < 0.58) {
    desired = climb;
  } else if (u < 0.82) {
    desired = THREE.MathUtils.lerp(climb, skyline, smoothstep((u - 0.58) / 0.24));
  } else {
    desired = skyline;
  }
  return THREE.MathUtils.lerp(baseFov, desired, Math.max(0, Math.min(1.5, amt)));
}

function pickSupportedMimeType(): { mimeType: string; extension: string } {
  if (typeof MediaRecorder === 'undefined') {
    return { mimeType: 'video/webm', extension: 'webm' };
  }
  const candidates: Array<{ mimeType: string; extension: string }> = [
    { mimeType: 'video/mp4;codecs=avc1', extension: 'mp4' },
    { mimeType: 'video/webm;codecs=vp9', extension: 'webm' },
    { mimeType: 'video/webm;codecs=vp8', extension: 'webm' },
    { mimeType: 'video/webm', extension: 'webm' },
  ];
  for (const cand of candidates) {
    if (typeof MediaRecorder.isTypeSupported === 'function' && MediaRecorder.isTypeSupported(cand.mimeType)) {
      return cand;
    }
  }
  return { mimeType: 'video/webm', extension: 'webm' };
}

/**
 * Dynamically picks a tall, richly articulated non-park hero tower from the shared
 * zoning/blueprint generator and builds two decoupled centripetal CatmullRomCurve3
 * splines (position & lookAt) with clearance around awnings, facades, and rooftop clutter.
 */
export function buildFourActFlybyRoute(
  cityConfig: CityConfig,
  flybyCfg = CITY_CONFIG.flyby,
): FlybyRouteMetrics {
  const block = getCellSize(cityConfig);
  const sidewalkY = CITY_CONFIG.streetscape.sidewalkHeight;
  const halfBldg = cityConfig.buildingSize * 0.5;
  const candidates: Array<{ cx: number; cz: number; centerX: number; centerZ: number; roofH: number; maxTopY: number; score: number }> = [];
  let localPeakRoofHeight = 0;

  for (let cx = -2; cx <= 2; cx++) {
    for (let cz = -2; cz <= 2; cz++) {
      const cell = generateCell(cx, cz, cityConfig);
      if (cell.isPark) continue;
      const layout = computeTierLayout(cell.building);
      const roofH = sidewalkY + layout.totalHeight;
      localPeakRoofHeight = Math.max(localPeakRoofHeight, roofH);
      let maxTopY = roofH;
      for (const box of computeRooftopSilhouetteBoxes(cell.building, layout, CITY_CONFIG.crowns)) {
        maxTopY = Math.max(maxTopY, sidewalkY + box.bottomY + box.height);
      }
      // Prefer tall, well-articulated towers near origin for strong Act I->III reveal.
      const styleBonus = cell.building.style === 'art-deco' ? 8 : cell.building.style === 'international' ? 5 : 2;
      const distPenalty = Math.hypot(cx, cz) * 3.5;
      candidates.push({
        cx,
        cz,
        centerX: cell.centerX,
        centerZ: cell.centerZ,
        roofH,
        maxTopY,
        score: layout.totalHeight + styleBonus - distPenalty,
      });
    }
  }

  candidates.sort((a, b) => b.score - a.score);
  const pickIdx = Math.abs(Math.round(flybyCfg.heroSeedOffset)) % Math.max(1, Math.min(candidates.length, 6));
  const hero = candidates[pickIdx] ?? {
    cx: 0,
    cz: 0,
    centerX: 0,
    centerZ: 0,
    roofH: sidewalkY + 60,
    maxTopY: sidewalkY + 68,
    score: 0,
  };

  if (localPeakRoofHeight < hero.roofH) localPeakRoofHeight = hero.roofH;

  // Ensure safe clearances around BOTH hero and opposite-side buildings inside the street corridor.
  const maxCorridorX = Math.max(4.0, cityConfig.streetWidth - 4.0);
  const safeStorefrontOffset = THREE.MathUtils.clamp(flybyCfg.storefrontStandoff, 3.5, Math.min(6.0, maxCorridorX));
  const safeClimbOffset = THREE.MathUtils.clamp(flybyCfg.windowClimbStandoff, 5.5, Math.min(7.5, maxCorridorX));
  const streetY = sidewalkY + THREE.MathUtils.clamp(flybyCfg.streetAltitude, 1.8, 3.0);
  const storefrontX = hero.centerX + halfBldg + safeStorefrontOffset;
  const climbX = hero.centerX + halfBldg + safeClimbOffset;
  const roofClearY = Math.max(hero.maxTopY + 7.5, hero.roofH + 12);
  const skylineTargetY = localPeakRoofHeight + Math.max(40, flybyCfg.skylineHeightAboveRoofs);

  // Act I -> Act II -> Act III -> Act IV decoupled position keyframes.
  const posPts: THREE.Vector3[] = [
    // Act I: pedestrian/curb-line drift south-to-north along hero block's east storefront face
    new THREE.Vector3(storefrontX, streetY, hero.centerZ + block * 0.72),
    new THREE.Vector3(storefrontX, streetY + 0.1, hero.centerZ + block * 0.18),
    new THREE.Vector3(THREE.MathUtils.lerp(storefrontX, climbX, 0.55), streetY + 0.45, hero.centerZ - halfBldg + 2.0),

    // Act II: pull smoothly to avenue center and ascend obliquely past parallax windows & corner/setbacks
    new THREE.Vector3(climbX, Math.max(12, hero.roofH * 0.24), hero.centerZ + halfBldg * 0.35),
    new THREE.Vector3(climbX, hero.roofH * 0.56, hero.centerZ - halfBldg * 0.25),
    new THREE.Vector3(climbX, hero.roofH * 0.88, hero.centerZ - halfBldg - 4.0),

    // Act III: crest smoothly over the weathered rooftop, then sweep up & back to localPeak + 100m
    new THREE.Vector3(hero.centerX + halfBldg * 0.55, roofClearY, hero.centerZ - halfBldg - 14),
    new THREE.Vector3(hero.centerX + halfBldg + safeClimbOffset, THREE.MathUtils.lerp(roofClearY, skylineTargetY, 0.52), hero.centerZ - block * 0.95),
    new THREE.Vector3(hero.centerX + block * 1.15, skylineTargetY, hero.centerZ - block * 1.65),

    // Act IV: stately lateral arc holding dynamically at localPeakRoofHeight + skylineHeightAboveRoofs
    new THREE.Vector3(hero.centerX + block * 1.65, skylineTargetY, hero.centerZ - block * 1.48),
    new THREE.Vector3(hero.centerX + block * 2.12, skylineTargetY, hero.centerZ - block * 1.25),
  ];

  const positionCurve = new THREE.CatmullRomCurve3(posPts, false, 'centripetal', 0.5);
  positionCurve.updateArcLengths();

  const faceX = hero.centerX + halfBldg;
  const act1LookA = new THREE.Vector3(faceX, streetY + 0.4, hero.centerZ + 4.0);
  const act1LookB = new THREE.Vector3(faceX, streetY + 1.0, hero.centerZ - 4.5);
  const act1LookC = new THREE.Vector3(faceX, Math.max(8, hero.roofH * 0.16), hero.centerZ - halfBldg + 1.0);
  const act2LookA = new THREE.Vector3(hero.centerX + halfBldg * 0.65, hero.roofH * 0.34, hero.centerZ + 1.0);
  const act2LookB = new THREE.Vector3(hero.centerX + halfBldg * 0.35, hero.roofH * 0.66, hero.centerZ - 1.5);
  const act2LookC = new THREE.Vector3(hero.centerX, hero.roofH * 0.96, hero.centerZ);
  const act3LookA = new THREE.Vector3(hero.centerX, hero.roofH + 1.0, hero.centerZ + 2.0);
  const act3LookB = new THREE.Vector3(hero.centerX - block * 0.25, hero.roofH * 0.62, hero.centerZ + block * 0.15);
  const act3LookC = new THREE.Vector3(hero.centerX - block * 0.4, localPeakRoofHeight * 0.45, hero.centerZ + block * 0.6);

  // Act IV: lift gaze from the roof crest out across the horizon, then pan a wide
  // cinematic skyline reveal (>= 100 degrees, ~180 degrees total) as the camera glides.
  const SKYLINE_LOOK_S = [0.85, 0.90, 0.95, 1.0];
  const SKYLINE_LOOK_YAW_DEG = [-95, -45, 5, 30];
  const SKYLINE_LOOK_PITCH_DEG = [-8, -6, -4.5, -3.5];
  const SKYLINE_LOOK_RADIUS_BLOCKS = [2.8, 3.4, 3.6, 3.8];
  const skylineLookPts: THREE.Vector3[] = SKYLINE_LOOK_S.map((s, i) => {
    const cam = positionCurve.getPointAt(s, new THREE.Vector3());
    const yaw = THREE.MathUtils.degToRad(SKYLINE_LOOK_YAW_DEG[i]);
    const pitch = THREE.MathUtils.degToRad(SKYLINE_LOOK_PITCH_DEG[i]);
    const radius = block * SKYLINE_LOOK_RADIUS_BLOCKS[i];
    return new THREE.Vector3(
      cam.x + Math.sin(yaw) * Math.cos(pitch) * radius,
      cam.y + Math.sin(pitch) * radius,
      cam.z - Math.cos(yaw) * Math.cos(pitch) * radius,
    );
  });

  // Decoupled look-at target curve (act-aligned keyframe groups: 3 + 4 + 3 + 4 segments).
  const lookPts: THREE.Vector3[] = [
    // Act I: oblique grazing angle into ground-floor storefronts & awnings
    act1LookA,
    act1LookA.clone().lerp(act1LookB, 0.5),
    act1LookB,
    act1LookC,

    // Act II: oblique parallax gaze sweeping across interior-windows-* & corner setbacks
    act2LookA,
    act2LookA.clone().lerp(act2LookB, 0.5),
    act2LookB,
    act2LookC,

    // Act III: pitched downward across gravel, parapet grime, & HVAC clutter
    act3LookA,
    act3LookB,
    act3LookC,

    // Act IV: roof-to-horizon lift + wide skyline pan
    ...skylineLookPts,
  ];

  const lookAtCurve = new THREE.CatmullRomCurve3(lookPts, false, 'centripetal', 0.5);
  lookAtCurve.updateArcLengths();

  return {
    heroCx: hero.cx,
    heroCz: hero.cz,
    heroRoofHeight: hero.roofH,
    heroMaxTopY: hero.maxTopY,
    localPeakRoofHeight,
    skylineTargetY,
    positionCurve,
    lookAtCurve,
  };
}

/**
 * Four-act, single-take architectural drone shot & native MediaRecorder capture.
 * Uses decoupled centripetal CatmullRomCurve3 splines, critically damped smoothing,
 * FOV breathing, curvature-scaled roll, and zero per-frame allocations.
 */
export class CinematicFlybyController {
  private readonly camera: THREE.PerspectiveCamera;
  private readonly renderer: THREE.WebGLRenderer;
  private readonly cityConfig: CityConfig;
  private readonly callbacks: FlybyCallbacks;

  private route: FlybyRouteMetrics | null = null;
  private active = false;
  private paused = false;
  private recording = false;
  private elapsed = 0;
  private duration = 32;
  private baseFov = 60;
  private currentRoll = 0;
  private previousYaw = 0;

  private savedPos = new THREE.Vector3();
  private savedQuat = new THREE.Quaternion();
  private savedFov = 60;
  private savedViewport: {
    aspect: number;
    fov: number;
    pixelRatio: number;
    canvasCssText: string;
  } | null = null;

  // Pre-allocated scratch math objects (zero per-frame allocations).
  private readonly targetPosScratch = new THREE.Vector3();
  private readonly smoothedPosScratch = new THREE.Vector3();
  private readonly targetLookScratch = new THREE.Vector3();
  private readonly lookDirScratch = new THREE.Vector3();
  private readonly rightScratch = new THREE.Vector3();
  private readonly upScratch = new THREE.Vector3(0, 1, 0);
  private readonly lookMatrixScratch = new THREE.Matrix4();
  private readonly targetQuatScratch = new THREE.Quaternion();
  private readonly rollQuatScratch = new THREE.Quaternion();
  private readonly zAxisScratch = new THREE.Vector3(0, 0, 1);

  // Native MediaRecorder capture state
  private mediaRecorder: MediaRecorder | null = null;
  private recordedChunks: Blob[] = [];
  private recordExtension = 'webm';
  private recPill: HTMLDivElement | null = null;
  private recTimerId: number | null = null;
  private recStartTime = 0;

  constructor(
    camera: THREE.PerspectiveCamera,
    renderer: THREE.WebGLRenderer,
    cityConfig: CityConfig,
    callbacks: FlybyCallbacks = {},
  ) {
    this.camera = camera;
    this.renderer = renderer;
    this.cityConfig = cityConfig;
    this.callbacks = callbacks;
  }

  isActive(): boolean {
    return this.active;
  }

  isPaused(): boolean {
    return this.paused;
  }

  isRecording(): boolean {
    return this.recording;
  }

  isViewportOverridden(): boolean {
    return this.savedViewport !== null;
  }

  getProgress(): number {
    return this.duration > 0 ? Math.max(0, Math.min(1, this.elapsed / this.duration)) : 0;
  }

  getCurrentAct(): (typeof FLYBY_ACTS)[number] {
    const u = this.getProgress();
    return FLYBY_ACTS.find((a) => u < a.end) ?? FLYBY_ACTS[FLYBY_ACTS.length - 1];
  }

  getRouteMetrics(): FlybyRouteMetrics | null {
    return this.route;
  }

  rebuildRoute(): void {
    const wasActive = this.active;
    const progress = this.getProgress();
    this.route = buildFourActFlybyRoute(this.cityConfig, CITY_CONFIG.flyby);
    if (wasActive) {
      this.seek(progress);
    }
  }

  start(withRecording = false): void {
    if (this.active) {
      this.stop();
    }

    this.savedPos.copy(this.camera.position);
    this.savedQuat.copy(this.camera.quaternion);
    this.savedFov = this.camera.fov;
    this.baseFov = this.camera.fov;

    const cfg = CITY_CONFIG.flyby;
    this.route = buildFourActFlybyRoute(this.cityConfig, cfg);
    this.duration = Math.max(10, cfg.durationSeconds);
    this.elapsed = 0;
    this.paused = false;
    this.currentRoll = 0;
    this.active = true;

    // Pre-warm opening chunks before Act I frame 0.
    this.route.positionCurve.getPointAt(0, this.targetPosScratch);
    this.callbacks.onPrewarmPosition?.(this.targetPosScratch.x, this.targetPosScratch.z);
    this.smoothedPosScratch.copy(this.targetPosScratch);
    this.applyAtProgress(0, 0, true);

    if (withRecording) {
      this.beginRecording();
    }

    this.callbacks.onStateChange?.({ active: this.active, paused: this.paused, recording: this.recording });
  }

  pause(): void {
    if (!this.active) return;
    this.paused = true;
    this.callbacks.onStateChange?.({ active: this.active, paused: true, recording: this.recording });
  }

  resume(): void {
    if (!this.active) {
      this.start(false);
      return;
    }
    this.paused = false;
    this.callbacks.onStateChange?.({ active: this.active, paused: false, recording: this.recording });
  }

  restart(): void {
    if (!this.active) {
      this.start(false);
      return;
    }
    this.elapsed = 0;
    this.paused = false;
    this.currentRoll = 0;
    if (this.route) {
      this.route.positionCurve.getPointAt(0, this.targetPosScratch);
      this.callbacks.onPrewarmPosition?.(this.targetPosScratch.x, this.targetPosScratch.z);
      this.smoothedPosScratch.copy(this.targetPosScratch);
    }
    this.applyAtProgress(0, 0, true);
    this.callbacks.onStateChange?.({ active: true, paused: false, recording: this.recording });
  }

  seek(progress: number): void {
    const clamped = Math.max(0, Math.min(1, progress));
    if (!this.active) {
      this.start(false);
      this.paused = true;
    }
    this.duration = Math.max(10, CITY_CONFIG.flyby.durationSeconds);
    this.elapsed = clamped * this.duration;
    if (this.route) {
      const s = paceProgress(clamped);
      this.route.positionCurve.getPointAt(s, this.targetPosScratch);
      this.callbacks.onPrewarmPosition?.(this.targetPosScratch.x, this.targetPosScratch.z);
      this.smoothedPosScratch.copy(this.targetPosScratch);
    }
    this.applyAtProgress(clamped, 0, true);
    this.callbacks.onStateChange?.({ active: this.active, paused: this.paused, recording: this.recording });
  }

  stop(): void {
    if (!this.active && !this.recording) return;

    this.active = false;
    this.paused = false;
    this.route = null;

    if (this.recording) {
      this.finishRecording();
    }

    this.camera.position.copy(this.savedPos);
    this.camera.quaternion.copy(this.savedQuat);
    this.camera.fov = this.savedFov;
    this.camera.updateProjectionMatrix();
    this.restoreViewport();
    this.callbacks.onStateChange?.({ active: false, paused: false, recording: false });
  }

  toggle(): void {
    if (this.active) {
      this.stop();
    } else {
      this.start(false);
    }
  }

  /** Updates camera position/look/FOV/roll with zero per-frame allocations. Returns true while active. */
  update(dt: number): boolean {
    if (!this.active || !this.route) return false;
    if (this.paused) {
      this.applyAtProgress(this.getProgress(), 0, true);
      return true;
    }
    this.duration = Math.max(10, CITY_CONFIG.flyby.durationSeconds);
    if (this.elapsed >= this.duration) {
      if (CITY_CONFIG.flyby.loop && !this.recording) {
        this.restart();
        return true;
      }
      this.stop();
      return false;
    }

    const safeDt = Math.min(Math.max(dt, 0), MAX_DT_CLAMP);
    this.elapsed = Math.min(this.duration, this.elapsed + safeDt);
    this.applyAtProgress(this.elapsed / this.duration, safeDt, false);
    return true;
  }

  private applyAtProgress(u: number, dt: number, snap: boolean): void {
    if (!this.route) return;
    const cfg = CITY_CONFIG.flyby;
    const s = paceProgress(u);

    this.route.positionCurve.getPointAt(s, this.targetPosScratch);
    this.route.lookAtCurve.getPoint(lookCurveParamFromS(s), this.targetLookScratch);

    // Critically damped / exponential position smoothing (zero spline kinks).
    const damping = Math.max(1, cfg.cameraDamping);
    if (snap || dt <= 1e-5) {
      this.smoothedPosScratch.copy(this.targetPosScratch);
    } else {
      this.smoothedPosScratch.lerp(this.targetPosScratch, 1 - Math.exp(-dt * damping));
    }

    // Ultra-subtle low-frequency street-level gimbal drift (<0.03m), fading smoothly to zero with altitude.
    const driftFade = 1 - smoothstep((this.smoothedPosScratch.y - 3.0) / 22.0);
    const driftAmp = cfg.gimbalDrift * driftFade;
    const tSec = this.elapsed;
    const driftX = Math.sin(tSec * 0.94) * driftAmp;
    const driftY = Math.sin(tSec * 1.21 + 0.8) * driftAmp * 0.65;

    this.camera.position.set(
      this.smoothedPosScratch.x + driftX,
      this.smoothedPosScratch.y + driftY,
      this.smoothedPosScratch.z,
    );

    // Orientation via Quaternion.slerp with curvature-proportional roll clamping.
    this.lookDirScratch.subVectors(this.targetLookScratch, this.camera.position).normalize();
    const yaw = Math.atan2(this.lookDirScratch.x, -this.lookDirScratch.z);
    if (snap || dt <= 1e-5) {
      this.previousYaw = yaw;
    }
    let dYaw = yaw - this.previousYaw;
    if (dYaw > Math.PI) dYaw -= Math.PI * 2;
    if (dYaw < -Math.PI) dYaw += Math.PI * 2;
    const yawRate = dt > 1e-4 ? dYaw / dt : 0;
    this.previousYaw = yaw;

    // Ease roll to strictly 0° during Act IV skyline hold.
    const rollFade = 1 - smoothstep((u - 0.72) / 0.10);
    const maxRollRad = THREE.MathUtils.degToRad(Math.max(0, Math.min(4, cfg.maxBankDeg)));
    const targetRoll = THREE.MathUtils.clamp(yawRate * 0.08 * rollFade, -maxRollRad, maxRollRad);
    this.currentRoll = snap || dt <= 1e-5
      ? targetRoll
      : THREE.MathUtils.lerp(this.currentRoll, targetRoll, 1 - Math.exp(-dt * 5.0));

    this.rightScratch.crossVectors(this.lookDirScratch, this.upScratch).normalize();
    this.lookMatrixScratch.lookAt(this.camera.position, this.targetLookScratch, this.upScratch);
    this.targetQuatScratch.setFromRotationMatrix(this.lookMatrixScratch);
    if (Math.abs(this.currentRoll) > 1e-5) {
      this.rollQuatScratch.setFromAxisAngle(this.zAxisScratch, this.currentRoll);
      this.targetQuatScratch.multiply(this.rollQuatScratch);
    }

    if (snap || dt <= 1e-5) {
      this.camera.quaternion.copy(this.targetQuatScratch);
    } else {
      this.camera.quaternion.slerp(this.targetQuatScratch, 1 - Math.exp(-dt * (damping + 1.5)));
    }

    // Smooth lens breathing across acts (preserving explicit Reels FOV when capturing vertical video).
    if (!this.savedViewport) {
      const targetFov = getTargetFov(u, this.baseFov);
      if (Math.abs(this.camera.fov - targetFov) > 0.01) {
        this.camera.fov = targetFov;
        this.camera.updateProjectionMatrix();
      }
    }
  }

  dispose(): void {
    this.stop();
    this.removeRecPill();
  }

  private applyReelsViewport(): { width: number; height: number } {
    const cfg = CITY_CONFIG.flyby;
    const width = Math.max(2, Math.round(cfg.reelsWidth));
    const height = Math.max(2, Math.round(cfg.reelsHeight));
    const canvas = this.renderer.domElement;

    this.savedViewport = {
      aspect: this.camera.aspect,
      fov: this.camera.fov,
      pixelRatio: typeof this.renderer.getPixelRatio === 'function' ? this.renderer.getPixelRatio() : 1,
      canvasCssText: canvas.style?.cssText ?? '',
    };

    if (typeof this.renderer.setPixelRatio === 'function') {
      this.renderer.setPixelRatio(1);
    }
    if (typeof this.renderer.setSize === 'function') {
      this.renderer.setSize(width, height, false);
    }
    this.callbacks.onResizeForRecording?.(width, height, 1);

    this.camera.aspect = width / height;
    this.camera.fov = cfg.reelsFov;
    this.camera.updateProjectionMatrix();

    if (canvas.style) {
      canvas.style.display = 'block';
      canvas.style.maxHeight = '92vh';
      canvas.style.height = '92vh';
      canvas.style.width = 'auto';
      canvas.style.aspectRatio = '9 / 16';
      canvas.style.margin = '4vh auto';
      canvas.style.boxShadow = '0 0 40px rgba(0,0,0,0.8)';
    }

    return { width, height };
  }

  private restoreViewport(): void {
    if (!this.savedViewport) return;
    const snap = this.savedViewport;
    this.savedViewport = null;

    const canvas = this.renderer.domElement;
    if (canvas.style) {
      canvas.style.cssText = snap.canvasCssText;
    }

    this.camera.aspect = snap.aspect;
    this.camera.fov = snap.fov;
    this.camera.updateProjectionMatrix();

    if (typeof this.renderer.setPixelRatio === 'function') {
      this.renderer.setPixelRatio(snap.pixelRatio);
    }
    if (this.callbacks.onRestoreViewport) {
      this.callbacks.onRestoreViewport();
    } else if (typeof window !== 'undefined' && typeof this.renderer.setSize === 'function') {
      this.renderer.setSize(window.innerWidth, window.innerHeight);
    }
  }

  private beginRecording(): void {
    const canvas = this.renderer.domElement;
    if (typeof canvas.captureStream !== 'function' || typeof MediaRecorder === 'undefined') {
      console.warn('[CinematicFlyby] MediaRecorder or captureStream is not supported in this browser.');
      return;
    }

    const cfg = CITY_CONFIG.flyby;
    const isReels = cfg.aspectPreset === 'reels-9-16';
    const dims = isReels ? this.applyReelsViewport() : null;

    const { mimeType, extension } = pickSupportedMimeType();
    this.recordExtension = extension;
    this.recordedChunks = [];

    try {
      const fps = Math.max(15, Math.min(60, Math.round(cfg.recordFps)));
      const bitrate = Math.max(1_000_000, Math.round(cfg.videoBitrateMbps * 1_000_000));
      const stream = canvas.captureStream(fps);
      const recorder = new MediaRecorder(stream, {
        mimeType,
        videoBitsPerSecond: bitrate,
      });

      const preset = getActiveMoodPresetId();
      const timestamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
      const filename = dims
        ? `manhattan-reel-${dims.width}x${dims.height}-${preset}-${timestamp}.${this.recordExtension}`
        : `manhattan-flyby-${preset}-${timestamp}.${this.recordExtension}`;

      recorder.ondataavailable = (event) => {
        if (event.data && event.data.size > 0) {
          this.recordedChunks.push(event.data);
        }
      };

      recorder.onstop = () => {
        if (this.recordedChunks.length === 0) return;
        const blob = new Blob(this.recordedChunks, { type: mimeType });
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = filename;
        a.click();
        URL.revokeObjectURL(url);
        this.recordedChunks = [];
      };

      recorder.start(250);
      this.mediaRecorder = recorder;
      this.recording = true;
      this.recStartTime = performance.now();
      this.showRecPill();
    } catch (err) {
      console.warn('[CinematicFlyby] Failed to start MediaRecorder:', err);
      this.recording = false;
      this.restoreViewport();
    }
  }

  private finishRecording(): void {
    this.recording = false;
    this.removeRecPill();
    if (this.mediaRecorder && this.mediaRecorder.state !== 'inactive') {
      this.mediaRecorder.stop();
    }
    this.mediaRecorder = null;
    this.restoreViewport();
  }

  private showRecPill(): void {
    if (typeof document === 'undefined') return;
    this.removeRecPill();

    const pill = document.createElement('div');
    pill.id = 'flyby-rec-pill';
    pill.style.cssText = [
      'position:fixed',
      'top:14px',
      'left:50%',
      'transform:translateX(-50%)',
      'z-index:10000',
      'display:flex',
      'align-items:center',
      'gap:10px',
      'padding:6px 14px',
      'border-radius:999px',
      'background:rgba(15,20,28,0.9)',
      'color:#f8fafc',
      'font:600 12px system-ui,sans-serif',
      'border:1px solid rgba(248,113,113,0.45)',
    ].join(';');

    const timeSpan = document.createElement('span');
    timeSpan.style.fontVariantNumeric = 'tabular-nums';
    timeSpan.textContent = '● REC 00:00';

    const stopBtn = document.createElement('button');
    stopBtn.type = 'button';
    stopBtn.textContent = 'Stop';
    stopBtn.style.cssText =
      'background:#dc2626;color:#fff;border:none;border-radius:99px;padding:3px 10px;font-size:11px;font-weight:700;cursor:pointer;';
    stopBtn.addEventListener('click', (e) => {
      e.stopPropagation();
      this.stop();
    });

    pill.append(timeSpan, stopBtn);
    document.body.appendChild(pill);
    this.recPill = pill;

    this.recTimerId = window.setInterval(() => {
      const secs = Math.floor((performance.now() - this.recStartTime) / 1000);
      const mm = String(Math.floor(secs / 60)).padStart(2, '0');
      const ss = String(secs % 60).padStart(2, '0');
      timeSpan.textContent = `● REC ${mm}:${ss}`;
    }, 250);
  }

  private removeRecPill(): void {
    if (this.recTimerId !== null) {
      window.clearInterval(this.recTimerId);
      this.recTimerId = null;
    }
    if (this.recPill) {
      this.recPill.remove();
      this.recPill = null;
    }
  }
}
