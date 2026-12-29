import * as THREE from 'three';
import { CITY_CONFIG, type DriveCameraView } from '../config/cityConfig';

const MIN_PITCH = THREE.MathUtils.degToRad(-3);
const MAX_PITCH = THREE.MathUtils.degToRad(55);
const DEFAULT_PITCH = THREE.MathUtils.degToRad(12);
const BASE_FOV = 50;

function shortestAngleDelta(from: number, to: number): number {
  const d = to - from;
  return Math.atan2(Math.sin(d), Math.cos(d));
}

/**
 * Critically damped 2nd-order spring (zeta = 1.0, zero overshoot, framerate-independent).
 */
function dampSpring(
  current: number,
  target: number,
  vel: number,
  omega: number,
  dt: number,
): [number, number] {
  const exp = Math.exp(-omega * dt);
  const diff = current - target;
  const temp = (vel + omega * diff) * dt;
  const newVel = (vel - omega * temp) * exp;
  const newVal = target + (diff + temp) * exp;
  return [newVal, newVel];
}

export interface VehicleCameraInputs {
  dt: number;
  view: DriveCameraView;
  carPos: THREE.Vector3;
  carQuat: THREE.Quaternion;
  carVel: THREE.Vector3;
  speedKmh: number;
  isReversing: boolean;
  orbitX: number;
  orbitY: number;
  lookBack: boolean;
  shakeAmp: number;
  shakePhase: number;
  buildingSize: number;
  cellSize: number;
}

/**
 * GTA V / Forza-style spherical vehicle camera rig:
 * - Dead-center geometric car pivot (never orbits around the hood or CoM!)
 * - Velocity-aligned chaseYaw for crisp RWD drift framing
 * - Immediate world-space right-stick / mouse orbit
 * - Critically damped auto-recenter (disabled when parked < 5 km/h)
 * - Instant R3 look-back, longitudinal accel lag, speed FOV, asymmetric wall avoidance
 * - Zero per-frame allocations
 */
export class VehicleCameraRig {
  private worldYaw = Math.PI;
  private worldPitch = DEFAULT_PITCH;
  private yawVel = 0;
  private pitchVel = 0;
  private chaseYaw = Math.PI;
  private idleSec = 0;
  private currentDist = 4.6;
  private longLag = 0;
  private prevSpeedMs = 0;
  private cinematicTime = 0;
  private lookAheadBlend = 1;

  private readonly pivot = new THREE.Vector3();
  private readonly fwd = new THREE.Vector3();
  private readonly velDir = new THREE.Vector3();
  private readonly up = new THREE.Vector3(0, 1, 0);
  private readonly offset = new THREE.Vector3();
  private readonly desiredPos = new THREE.Vector3();
  private readonly lookTarget = new THREE.Vector3();

  resetBehind(carQuat: THREE.Quaternion): void {
    this.fwd.set(0, 0, 1).applyQuaternion(carQuat);
    const yaw = Math.atan2(this.fwd.x, this.fwd.z);
    this.chaseYaw = yaw;
    this.worldYaw = yaw;
    this.worldPitch = DEFAULT_PITCH;
    this.yawVel = 0;
    this.pitchVel = 0;
    this.idleSec = 0;
    this.longLag = 0;
    this.prevSpeedMs = 0;
  }

  update(camera: THREE.PerspectiveCamera, inp: VehicleCameraInputs): void {
    const dt = Math.min(0.05, Math.max(0.0001, inp.dt));
    const cfg = CITY_CONFIG.driving;

    this.fwd.set(0, 0, 1).applyQuaternion(inp.carQuat);
    const carYaw = Math.atan2(this.fwd.x, this.fwd.z);

    // 1. Geometric center pivot (dead-center between axles and wheels + 1.05m height)
    this.pivot.set(inp.carPos.x, inp.carPos.y + 0.32, inp.carPos.z);

    if (inp.view === 'hood') {
      camera.position
        .copy(inp.carPos)
        .addScaledVector(this.fwd, 0.45)
        .addScaledVector(this.up, 0.92);
      this.lookTarget
        .copy(inp.carPos)
        .addScaledVector(this.fwd, inp.lookBack ? -18 : 18)
        .addScaledVector(this.up, 0.72);
      camera.up.set(0, 1, 0);
      camera.lookAt(this.lookTarget);
      return;
    }

    // 2. Velocity-aligned chaseYaw (holds steady below 8 km/h or short reverse)
    const speedMs = Math.hypot(inp.carVel.x, inp.carVel.z);
    if (inp.speedKmh > 8 && !inp.isReversing) {
      const velYaw = Math.atan2(inp.carVel.x, inp.carVel.z);
      const driftDelta = shortestAngleDelta(carYaw, velYaw);
      const targetChase = carYaw + driftDelta * cfg.cameraDriftAlign;
      const d = shortestAngleDelta(this.chaseYaw, targetChase);
      this.chaseYaw += d * (1 - Math.exp(-dt * 6.5));
    } else if (inp.speedKmh < 3) {
      // Gently keep chaseYaw reference aligned without moving worldYaw
      const d = shortestAngleDelta(this.chaseYaw, carYaw);
      this.chaseYaw += d * (1 - Math.exp(-dt * 1.5));
    }

    // 3. Immediate world-space orbit (Right Stick / mouse) vs critically damped auto-recenter
    const isOrbiting = Math.abs(inp.orbitX) > 0.01 || Math.abs(inp.orbitY) > 0.01;
    if (isOrbiting) {
      this.worldYaw -= inp.orbitX * cfg.cameraOrbitSensitivity * dt;
      this.worldPitch = THREE.MathUtils.clamp(
        this.worldPitch + inp.orbitY * cfg.cameraOrbitSensitivity * 0.62 * dt,
        MIN_PITCH,
        MAX_PITCH,
      );
      this.yawVel = 0;
      this.pitchVel = 0;
      this.idleSec = 0;
      this.lookAheadBlend = Math.max(0, this.lookAheadBlend - dt * 5.0);
    } else {
      this.idleSec += dt;
      const canRecenter = inp.speedKmh >= 5 && this.idleSec >= cfg.cameraAutoCenterDelay && !inp.lookBack;
      if (canRecenter) {
        const omega = cfg.cameraSpringSpeed;
        const delta = shortestAngleDelta(this.worldYaw, this.chaseYaw);
        const [newYaw, newYv] = dampSpring(0, delta, this.yawVel, omega, dt);
        this.worldYaw += newYaw;
        this.yawVel = newYv;

        const [newPitch, newPv] = dampSpring(this.worldPitch, DEFAULT_PITCH, this.pitchVel, omega, dt);
        this.worldPitch = THREE.MathUtils.clamp(newPitch, MIN_PITCH, MAX_PITCH);
        this.pitchVel = newPv;
        this.lookAheadBlend = Math.min(1, this.lookAheadBlend + dt * 2.5);
      } else {
        const damp = Math.exp(-dt * 12);
        this.yawVel *= damp;
        this.pitchVel *= damp;
      }
    }

    // 4. Longitudinal acceleration spring lag (~0.35m trailing on hard launch)
    const accel = (speedMs - this.prevSpeedMs) / dt;
    this.prevSpeedMs = speedMs;
    const targetLag = THREE.MathUtils.clamp(accel * 0.04, -0.22, 0.38);
    this.longLag += (targetLag - this.longLag) * (1 - Math.exp(-dt * 6.0));

    // 5. Spherical placement strictly around geometric car center pivot
    const baseDist = inp.view === 'far-chase' ? 6.2 : inp.view === 'cinematic' ? 5.8 : 4.6;
    let activeYaw = inp.lookBack ? this.chaseYaw + Math.PI : this.worldYaw;
    let activePitch = inp.lookBack ? DEFAULT_PITCH : this.worldPitch;

    if (inp.view === 'cinematic' && !inp.lookBack && !isOrbiting) {
      this.cinematicTime += dt;
      activeYaw = this.chaseYaw + Math.sin(this.cinematicTime * 0.42) * 0.55;
      activePitch = DEFAULT_PITCH + Math.sin(this.cinematicTime * 0.28) * 0.1;
    }

    const desiredDist = baseDist + this.longLag;
    const cosP = Math.cos(activePitch);
    const sinP = Math.sin(activePitch);
    // Camera sits behind activeYaw looking toward pivot
    this.offset.set(
      -Math.sin(activeYaw) * cosP * desiredDist,
      sinP * desiredDist,
      -Math.cos(activeYaw) * cosP * desiredDist,
    );
    this.desiredPos.copy(this.pivot).add(this.offset);

    // 6. Asymmetric building-wall avoidance (instant pull-in, smooth ~0.45s recovery)
    let clampedDist = desiredDist;
    const half = inp.buildingSize * 0.5 + 0.55;
    const bx = Math.round(this.desiredPos.x / inp.cellSize) * inp.cellSize;
    const bz = Math.round(this.desiredPos.z / inp.cellSize) * inp.cellSize;
    const dx = this.desiredPos.x - bx;
    const dz = this.desiredPos.z - bz;
    if (Math.abs(dx) < half && Math.abs(dz) < half) {
      // Pull in immediately to outside wall surface
      if (Math.abs(dx) > Math.abs(dz)) {
        this.desiredPos.x = bx + Math.sign(dx || 1) * half;
      } else {
        this.desiredPos.z = bz + Math.sign(dz || 1) * half;
      }
      clampedDist = Math.max(1.8, this.desiredPos.distanceTo(this.pivot));
    }

    if (clampedDist < this.currentDist) {
      this.currentDist = clampedDist; // instant pull-in when blocked
    } else {
      this.currentDist += (clampedDist - this.currentDist) * (1 - Math.exp(-dt * 4.2)); // smooth recovery
    }

    // Apply final spherical distance
    const distScale = desiredDist > 0.001 ? this.currentDist / desiredDist : 1;
    camera.position.copy(this.pivot).addScaledVector(this.offset, distScale);

    // Ground floor clamp so low asphalt angle never dips under y=0.35m
    if (camera.position.y < 0.35) camera.position.y = 0.35;

    // Subtle impact shake
    if (inp.shakeAmp > 0.002) {
      camera.position.x += Math.sin(inp.shakePhase) * inp.shakeAmp;
      camera.position.y += Math.cos(inp.shakePhase * 1.3) * inp.shakeAmp * 0.65;
    }

    // Look target: dead-center pivot when orbiting, subtle look-ahead when pure chasing
    this.lookTarget.copy(this.pivot);
    if (!inp.lookBack && this.lookAheadBlend > 0.01 && inp.speedKmh > 6) {
      this.velDir.set(Math.sin(this.chaseYaw), 0, Math.cos(this.chaseYaw));
      this.lookTarget.addScaledVector(this.velDir, this.lookAheadBlend * 1.15);
    }
    camera.up.set(0, 1, 0); // strictly horizon-level (roll = 0)
    camera.lookAt(this.lookTarget);

    // 7. Speed-based FOV dilation (50° -> cameraDynamicFovMax)
    const speedRatio = Math.min(1, inp.speedKmh / 200);
    const targetFov = BASE_FOV + speedRatio * (cfg.cameraDynamicFovMax - BASE_FOV);
    if (Math.abs(camera.fov - targetFov) > 0.05) {
      camera.fov += (targetFov - camera.fov) * (1 - Math.exp(-dt * 6.0));
      camera.updateProjectionMatrix();
    }
  }
}
