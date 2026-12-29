import * as THREE from 'three';
import { CITY_CONFIG, getActiveMoodPresetId } from '../config/cityConfig';
import { type CityConfig, getCellSize } from '../world/config';

export interface FlybyCallbacks {
  onStateChange?: (state: { active: boolean; recording: boolean }) => void;
  onResizeForRecording?: (width: number, height: number, pixelRatio: number) => void;
  onRestoreViewport?: () => void;
}

const MAX_BANK_RAD = 0.04;

function smoothstep(t: number): number {
  const c = Math.max(0, Math.min(1, t));
  return c * c * (3 - 2 * c);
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

interface FlybyKeyframe {
  time: number;
  position: THREE.Vector3;
  /** World velocity per unit of normalized playback time. */
  velocity: THREE.Vector3;
  yaw: number;
  pitch: number;
}

interface FlybyShot {
  from: FlybyKeyframe;
  to: FlybyKeyframe;
  path: THREE.CubicBezierCurve3;
}

/**
 * The descent follows one avenue, the rounded turn stays inside its intersection,
 * and the final leg follows the perpendicular street centerline. Each cubic stays
 * inside the hull of its control points, including between sampled positions.
 */
function buildFlybyShots(
  cityConfig: Pick<CityConfig, 'buildingSize' | 'streetWidth'>,
  startAltitude: number,
  streetAltitude: number,
): FlybyShot[] {
  const block = getCellSize(cityConfig);
  const intersection = block * 0.5;
  const radius = cityConfig.streetWidth * 0.25;
  const windowAltitude = Math.max(7.2, streetAltitude + 3);
  const turnStart = 0.76;
  const turnEnd = 0.82;
  // Match the straight legs to the endpoint tangents of a cubic quarter circle.
  const turnSpeed = 4 * (Math.SQRT2 - 1) * radius / (turnEnd - turnStart);

  const avenue = (time: number, blocksSouth: number, altitude: number, speed: number,
    yaw: number, pitch: number): FlybyKeyframe => ({
    time,
    position: new THREE.Vector3(intersection, altitude, intersection + blocksSouth * block),
    velocity: new THREE.Vector3(0, 0, -speed),
    yaw: THREE.MathUtils.degToRad(yaw),
    pitch: THREE.MathUtils.degToRad(pitch),
  });

  const keyframes: FlybyKeyframe[] = [
    // Skyline glide south of the Art Deco and Beaux-Arts blocks.
    avenue(0, 2.6, startAltitude, 0, -22, -15),
    avenue(0.13, 2.10, startAltitude, 5 * block, -18, -27),
    // Descend to the first shaft windows and pan along the facade on the left.
    avenue(0.39, 1.55, windowAltitude, 2.2 * block, -68, -2),
    avenue(0.51, 1.20, windowAltitude, 2.2 * block, -72, -2),
    // Cross the next intersection while descending to the storefront glass.
    avenue(0.62, 0.67, streetAltitude, 3.3 * block, -72, -5),
    avenue(0.70, 0.39, streetAltitude, 3.2 * block, -68, -4),
    avenue(turnStart, radius / block, streetAltitude, turnSpeed, 0, -2),
    {
      time: turnEnd,
      position: new THREE.Vector3(intersection - radius, streetAltitude, intersection),
      velocity: new THREE.Vector3(-turnSpeed, 0, 0),
      yaw: -Math.PI / 2,
      pitch: THREE.MathUtils.degToRad(-2),
    },
    {
      time: 1,
      position: new THREE.Vector3(intersection - 2 * block, streetAltitude, intersection),
      velocity: new THREE.Vector3(),
      yaw: -Math.PI / 2,
      pitch: 0,
    },
  ];

  return keyframes.slice(1).map((to, i) => {
    const from = keyframes[i];
    const tangentScale = (to.time - from.time) / 3;
    return {
      from,
      to,
      path: new THREE.CubicBezierCurve3(
        from.position,
        from.position.clone().addScaledVector(from.velocity, tangentScale),
        to.position.clone().addScaledVector(to.velocity, -tangentScale),
        to.position,
      ),
    };
  });
}

/**
 * Spline-based Cinematic Flyby Camera & Native MediaRecorder Video Capture.
 * Pre-allocates all scratch Vector3 objects so update(dt) performs zero allocations.
 */
export class CinematicFlybyController {
  private readonly camera: THREE.PerspectiveCamera;
  private readonly renderer: THREE.WebGLRenderer;
  private readonly cityConfig: CityConfig;
  private readonly callbacks: FlybyCallbacks;

  private shots: FlybyShot[] = [];
  private shotIndex = 0;
  private active = false;
  private recording = false;
  private elapsed = 0;
  private duration = 28;
  private currentRoll = 0;
  private previousYaw = 0;

  private savedPos = new THREE.Vector3();
  private savedQuat = new THREE.Quaternion();
  private savedViewport: {
    aspect: number;
    fov: number;
    pixelRatio: number;
    canvasCssText: string;
  } | null = null;

  // Pre-allocated scratch vectors (zero per-frame GC stalls).
  private readonly posScratch = new THREE.Vector3();
  private readonly lookScratch = new THREE.Vector3();
  private readonly upScratch = new THREE.Vector3(0, 1, 0);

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

  isRecording(): boolean {
    return this.recording;
  }

  isViewportOverridden(): boolean {
    return this.savedViewport !== null;
  }

  start(withRecording = false): void {
    if (this.active) {
      this.stop();
    }

    this.savedPos.copy(this.camera.position);
    this.savedQuat.copy(this.camera.quaternion);

    const cfg = CITY_CONFIG.flyby;
    this.shots = buildFlybyShots(this.cityConfig, cfg.startAltitude, cfg.streetAltitude);
    this.shotIndex = 0;
    this.previousYaw = this.shots[0].from.yaw;
    this.duration = Math.max(4, cfg.durationSeconds);
    this.elapsed = 0;
    this.currentRoll = 0;
    this.active = true;

    this.applyShot(0, 0);

    if (withRecording) {
      this.beginRecording();
    }

    this.callbacks.onStateChange?.({ active: this.active, recording: this.recording });
  }

  stop(): void {
    if (!this.active && !this.recording) return;

    this.active = false;
    this.shots = [];

    if (this.recording) {
      this.finishRecording();
    }

    this.camera.position.copy(this.savedPos);
    this.camera.quaternion.copy(this.savedQuat);
    this.restoreViewport();
    this.callbacks.onStateChange?.({ active: false, recording: false });
  }

  toggle(): void {
    if (this.active) {
      this.stop();
    } else {
      this.start(false);
    }
  }

  /** Updates camera position/look/roll with zero per-frame allocations. Returns true while active. */
  update(dt: number): boolean {
    if (!this.active) return false;
    if (this.elapsed >= this.duration) {
      this.stop();
      return false;
    }

    // Render the exact endpoint once before restoring the user's camera.
    this.elapsed = Math.min(this.duration, this.elapsed + dt);
    this.applyShot(this.elapsed / this.duration, dt);
    return true;
  }

  private applyShot(progress: number, dt: number): void {
    while (this.shotIndex < this.shots.length - 1 && progress > this.shots[this.shotIndex].to.time) {
      this.shotIndex += 1;
    }
    const { from, to, path } = this.shots[this.shotIndex];
    const t = (progress - from.time) / (to.time - from.time);
    const aim = smoothstep(t);
    const yaw = THREE.MathUtils.lerp(from.yaw, to.yaw, aim);
    const pitch = THREE.MathUtils.lerp(from.pitch, to.pitch, aim);
    const yawRate = dt > 1e-4 ? (yaw - this.previousYaw) / dt : 0;
    this.previousYaw = yaw;
    const targetRoll = THREE.MathUtils.clamp(
      yawRate * 0.08 * CITY_CONFIG.flyby.bankIntensity,
      -MAX_BANK_RAD,
      MAX_BANK_RAD,
    );
    this.currentRoll = THREE.MathUtils.lerp(this.currentRoll, targetRoll, 1 - Math.exp(-dt * 4.5));

    path.getPoint(t, this.posScratch);
    this.lookScratch.set(Math.sin(yaw) * Math.cos(pitch), Math.sin(pitch), -Math.cos(yaw) * Math.cos(pitch));
    this.camera.position.copy(this.posScratch);
    this.camera.up.copy(this.upScratch);
    this.camera.lookAt(this.lookScratch.add(this.posScratch));
    this.camera.rotateZ(this.currentRoll);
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
