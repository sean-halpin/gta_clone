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

/**
 * Pure helper generating collision-free avenue-centerline waypoints for the
 * 3-stage Manhattan rooftop-to-storefront flyby.
 */
export function buildAvenueFlybyWaypoints(
  cityConfig: Pick<CityConfig, 'buildingSize' | 'streetWidth'>,
  startAltitude: number,
  streetAltitude: number,
): THREE.Vector3[] {
  const cellSize = getCellSize(cityConfig);
  // Road centerline halfway between block columns x=0 (Art Deco) and x=cellSize (Beaux-Arts).
  const avenueX = cellSize * 0.5;
  const crossZ = cellSize * 0.5;

  return [
    // Stage 1: Skyline & rooftop reveal strictly along the avenue centerline (never inside a building)
    new THREE.Vector3(avenueX, startAltitude, crossZ + cellSize * 2.6),
    new THREE.Vector3(avenueX, startAltitude * 0.78, crossZ + cellSize * 1.9),
    // Stage 2: Smooth canyon dive down the avenue centerline (t = 0.30 -> 0.65)
    new THREE.Vector3(avenueX, Math.max(streetAltitude + 26, startAltitude * 0.44), crossZ + cellSize * 1.2),
    new THREE.Vector3(avenueX, Math.max(streetAltitude + 10, 14), crossZ + cellSize * 0.55),
    // Stage 3: Street & storefront glide into intersection reveal (t = 0.65 -> 1.0)
    new THREE.Vector3(avenueX, streetAltitude, crossZ + 4),
    new THREE.Vector3(avenueX, streetAltitude, crossZ - cellSize * 0.65),
    new THREE.Vector3(avenueX, streetAltitude + 1.2, crossZ - cellSize * 1.3),
  ];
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

  private curve: THREE.CatmullRomCurve3 | null = null;
  private active = false;
  private recording = false;
  private elapsed = 0;
  private duration = 18;
  private currentRoll = 0;
  private prevTangentX = 0;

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
  private readonly dampedLook = new THREE.Vector3();
  private readonly tangentScratch = new THREE.Vector3();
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
    const waypoints = buildAvenueFlybyWaypoints(
      this.cityConfig,
      cfg.startAltitude,
      cfg.streetAltitude,
    );
    this.curve = new THREE.CatmullRomCurve3(waypoints, false, 'catmullrom', 0.45);
    this.duration = Math.max(4, cfg.durationSeconds);
    this.elapsed = 0;
    this.currentRoll = 0;
    this.active = true;

    this.curve.getPointAt(0, this.posScratch);
    this.curve.getPointAt(0.06, this.dampedLook);
    this.curve.getTangentAt(0, this.tangentScratch);
    this.prevTangentX = this.tangentScratch.x;

    this.camera.position.copy(this.posScratch);
    this.camera.lookAt(this.dampedLook);

    if (withRecording) {
      this.beginRecording();
    }

    this.callbacks.onStateChange?.({ active: this.active, recording: this.recording });
  }

  stop(): void {
    if (!this.active && !this.recording) return;

    this.active = false;
    this.curve = null;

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
    if (!this.active || !this.curve) return false;

    this.elapsed += dt;
    const linearT = Math.min(1, this.elapsed / this.duration);
    const easedT = smoothstep(linearT);

    this.curve.getPointAt(easedT, this.posScratch);
    const lookT = Math.min(1, easedT + 0.06);
    this.curve.getPointAt(lookT, this.lookScratch);
    this.curve.getTangentAt(easedT, this.tangentScratch);

    // Exponential damping on look-at target for fluid cinematic turns.
    const dampAlpha = 1 - Math.exp(-dt * 4.5);
    this.dampedLook.lerp(this.lookScratch, dampAlpha);

    // Subtle roll banking proportional to horizontal turn rate, clamped to ±0.04 rad.
    const turnRate = dt > 1e-4 ? (this.tangentScratch.x - this.prevTangentX) / dt : 0;
    this.prevTangentX = this.tangentScratch.x;
    const targetRoll = THREE.MathUtils.clamp(
      turnRate * 0.08 * CITY_CONFIG.flyby.bankIntensity,
      -MAX_BANK_RAD,
      MAX_BANK_RAD,
    );
    this.currentRoll = THREE.MathUtils.lerp(this.currentRoll, targetRoll, dampAlpha);

    this.camera.position.copy(this.posScratch);
    this.camera.up.copy(this.upScratch);
    this.camera.lookAt(this.dampedLook);
    this.camera.rotateZ(this.currentRoll);

    if (linearT >= 1) {
      this.stop();
      return false;
    }

    return true;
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
