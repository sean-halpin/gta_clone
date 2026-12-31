import * as THREE from 'three';
import { CITY_CONFIG, type DriveCameraView } from '../config/cityConfig';
import { DriverViewController, type DriverLookState } from '../camera/driverView';
import { PLAYER_BODY_COM_LOCAL } from '../vehicle/playerCarSpec';

const MIN_PITCH = THREE.MathUtils.degToRad(-3);
const MAX_PITCH = THREE.MathUtils.degToRad(55);
const DEFAULT_PITCH = THREE.MathUtils.degToRad(12);
const BASE_FOV = 50;

export function wrapAngle(rad: number): number {
  return Math.atan2(Math.sin(rad), Math.cos(rad));
}

function smoothstep(edge0: number, edge1: number, x: number): number {
  const t = Math.max(0, Math.min(1, (x - edge0) / (edge1 - edge0)));
  return t * t * (3 - 2 * t);
}

export interface VehicleCameraInputs {
  dt: number;
  view: DriveCameraView;
  carPos: THREE.Vector3;
  carQuat: THREE.Quaternion;
  carVel: THREE.Vector3;
  carAngVelY?: number;
  speedKmh: number;
  isReversing: boolean;
  orbitX: number;
  orbitY: number;
  lookBack: boolean;
  shakeAmp: number;
  shakePhase: number;
  buildingSize: number;
  cellSize: number;
  /** CarGroup-local driver eye (GLB eye + meshOffsetY); required for Driver View. */
  driverEyeLocal?: THREE.Vector3;
  /** Body-local center of mass used as the chase/orbit pivot (defaults to the shared coupe CoM). */
  carCoMLocal?: THREE.Vector3;
  /** Chase/free-cam near plane restored when leaving Driver View. */
  baseNear?: number;
}

/**
 * AAA GTA V / Forza Horizon vehicle camera rig:
 * - Branch-cut-safe velocity blending (`smoothstep(2.5, 11.0, vForward)` — zero hard speed cutoffs)
 * - Spin-out / donut decoupling (`absYawRate > 2.2 rad/s` or `absSlip > 75°`)
 * - Reverse hysteresis (holds forward view during short reverse; optional `reverseAutoFlip` after `1.3s` @ `-20 km/h`)
 * - Committed `±180°` turn-sign lock (`>145°` lock, `<35°` release) preventing mid-swing hunting
 * - Two-stage slew-rate-capped critically damped gimbal (`zeta = 1.0`)
 * - Soft-damped visual pivot (`~20 Hz`), horizon-level roll lock (`up = (0,1,0)`), zero per-frame allocations
 */
export class VehicleCameraRig {
  private worldYaw = Math.PI;
  private worldPitch = DEFAULT_PITCH;
  private yawVel = 0;
  private pitchVel = 0;
  private targetChaseYaw = Math.PI;
  private smoothedTargetYaw = Math.PI;
  private idleSec = 0;
  private recenterRamp = 0;
  private currentDist = 4.6;
  private longLag = 0;
  private prevSpeedMs = 0;
  private lookAheadBlend = 1;
  private readonly driverView = new DriverViewController();
  private readonly defaultDriverEyeLocal = new THREE.Vector3(-0.36, 0.306, -0.27);
  private readonly defaultComLocal = new THREE.Vector3(
    PLAYER_BODY_COM_LOCAL[0],
    PLAYER_BODY_COM_LOCAL[1],
    PLAYER_BODY_COM_LOCAL[2],
  );
  private readonly comWorld = new THREE.Vector3();
  private lastView: DriveCameraView | null = null;
  private springOutValue = 0;
  private springOutVelocity = 0;

  /**
   * Analytic critically damped 2nd-order spring (zeta = 1.0, zero overshoot, framerate-independent).
   * Caps output velocity to `±maxVel` so even 180° snaps resolve smoothly; writes to scratch fields.
   */
  private dampSpringCapped(
    current: number,
    target: number,
    vel: number,
    omega: number,
    dt: number,
    maxVel: number,
  ): void {
    if (omega <= 0.001) {
      this.springOutValue = current;
      this.springOutVelocity = 0;
      return;
    }
    const exp = Math.exp(-omega * dt);
    const diff = current - target;
    const temp = (vel + omega * diff) * dt;
    let newVel = (vel - omega * temp) * exp;
    newVel = Math.max(-maxVel, Math.min(maxVel, newVel));
    let newVal = target + (diff + temp) * exp;
    const maxStep = maxVel * dt;
    const step = newVal - current;
    if (step > maxStep) newVal = current + maxStep;
    else if (step < -maxStep) newVal = current - maxStep;
    this.springOutValue = newVal;
    this.springOutVelocity = newVel;
  }

  // Spin-out & reverse hysteresis state
  private spinSettleTimer = 0;
  private reverseTimer = 0;
  private committedTurnSign = 0; // -1, 0, or +1
  private pivotInitialized = false;

  // Pre-allocated scratch math (zero GC per frame)
  private readonly pivot = new THREE.Vector3();
  private readonly smoothPivot = new THREE.Vector3();
  private readonly fwd = new THREE.Vector3();
  private readonly velDir = new THREE.Vector3();
  private readonly up = new THREE.Vector3(0, 1, 0);
  private readonly offset = new THREE.Vector3();
  private readonly desiredPos = new THREE.Vector3();
  private readonly lookTarget = new THREE.Vector3();

  getCurrentYaw(): number {
    return this.worldYaw;
  }

  getCurrentYawVel(): number {
    return this.yawVel;
  }

  /** Cockpit look diagnostics (zero allocation). */
  getDriverLookState(): DriverLookState {
    return this.driverView.getLookState();
  }

  addDriverMouseLook(dxPixels: number, dyPixels: number): void {
    this.driverView.addMouseLook(dxPixels, dyPixels);
  }

  resetBehind(carQuat: THREE.Quaternion): void {
    this.fwd.set(0, 0, 1).applyQuaternion(carQuat);
    const yaw = Math.atan2(this.fwd.x, this.fwd.z);
    this.targetChaseYaw = yaw;
    this.smoothedTargetYaw = yaw;
    this.worldYaw = yaw;
    this.worldPitch = DEFAULT_PITCH;
    this.yawVel = 0;
    this.pitchVel = 0;
    this.idleSec = 0;
    this.recenterRamp = 0;
    this.longLag = 0;
    this.prevSpeedMs = 0;
    this.spinSettleTimer = 0;
    this.reverseTimer = 0;
    this.committedTurnSign = 0;
    this.pivotInitialized = false;
    this.lastView = null;
    this.driverView.reset();
  }

  update(camera: THREE.PerspectiveCamera, inp: VehicleCameraInputs): void {
    const dt = Math.min(0.08, Math.max(0.0001, inp.dt));
    const cfg = CITY_CONFIG.driving;

    if (this.lastView !== inp.view) {
      if (inp.view === 'driver') this.driverView.reset();
      this.lastView = inp.view;
    }

    // Cockpit mode: tightly-mounted LHD driver camera with free-look, auto-recenter and
    // near-plane tightening; all other views restore the configured chase near plane.
    if (inp.view === 'driver') {
      const eyeLocal = inp.driverEyeLocal ?? this.defaultDriverEyeLocal;
      this.driverView.update(
        camera,
        dt,
        inp.carPos,
        inp.carQuat,
        inp.carVel,
        inp.isReversing,
        inp.orbitX,
        inp.orbitY,
        inp.lookBack,
        eyeLocal,
      );
      return;
    }
    if (inp.baseNear !== undefined && Math.abs(camera.near - inp.baseNear) > 1e-4) {
      camera.near = inp.baseNear;
      camera.updateProjectionMatrix();
    }

    this.fwd.set(0, 0, 1).applyQuaternion(inp.carQuat);
    const carYaw = Math.atan2(this.fwd.x, this.fwd.z);

    // 1. Rigid approximate car centre-of-mass pivot. Horizontal position locks directly to the
    // physical CoM so orbiting from the side/front never trails behind the car (the old 20Hz
    // low-pass lagged ~1.5m at 110 km/h, making the chase cam appear to pivot around the boot).
    // Only vertical motion keeps subtle shock damping for curb bumps.
    const comLocal = inp.carCoMLocal ?? this.defaultComLocal;
    this.comWorld.copy(comLocal).applyQuaternion(inp.carQuat).add(inp.carPos);
    const targetPx = this.comWorld.x;
    const targetPy = this.comWorld.y + 0.10; // slight framing lift around CoM / visual body centre
    const targetPz = this.comWorld.z;
    if (!this.pivotInitialized) {
      this.smoothPivot.set(targetPx, targetPy, targetPz);
      this.pivotInitialized = true;
    } else {
      const pAlpha = 1 - Math.exp(-dt * 18);
      this.smoothPivot.x = targetPx;
      this.smoothPivot.z = targetPz;
      this.smoothPivot.y += (targetPy - this.smoothPivot.y) * pAlpha;
    }
    this.pivot.copy(this.smoothPivot);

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

    // 2. Branch-cut-safe velocity & spin-out decoupling state machine
    const vMag = Math.hypot(inp.carVel.x, inp.carVel.z);
    const vForward = inp.carVel.x * this.fwd.x + inp.carVel.z * this.fwd.z;
    const velYaw = vMag > 0.5 ? Math.atan2(inp.carVel.x, inp.carVel.z) : carYaw;
    const absYawRate = Math.abs(inp.carAngVelY ?? 0);
    const absSlip = vMag > 2.0 ? Math.abs(wrapAngle(velYaw - carYaw)) : 0;

    // Reverse hysteresis: hold forward chase during short reverse; flip only if enabled & sustained
    if (vForward < -5.5) {
      this.reverseTimer += dt;
    } else if (vForward > -1.0) {
      this.reverseTimer = 0;
    }
    const doReverseFlip = cfg.cameraReverseAutoFlip && this.reverseTimer > 1.3;

    // Spin-out & donut decoupling
    const isSpinningHard = absYawRate > 2.2 || absSlip > THREE.MathUtils.degToRad(75);
    if (isSpinningHard) {
      this.spinSettleTimer = 0.35;
    } else if (absYawRate < 1.2) {
      this.spinSettleTimer = Math.max(0, this.spinSettleTimer - dt);
    }
    const spinDecouple = Math.max(
      smoothstep(2.0, 4.0, absYawRate),
      this.spinSettleTimer > 0 ? 0.85 : 0,
    ) * cfg.cameraSpinDecouple;

    if (doReverseFlip) {
      this.targetChaseYaw = wrapAngle(carYaw + Math.PI);
    } else if (vForward < -0.5) {
      // Short reverse: gently hold current forward alignment (no 180° whip-snap!)
      const d = wrapAngle(carYaw - this.targetChaseYaw);
      this.targetChaseYaw = wrapAngle(this.targetChaseYaw + d * (1 - Math.exp(-dt * 0.4)));
    } else if (spinDecouple > 0.45 && vMag <= 6.0) {
      // Stationary donut / post-crash spin: hold horizon calm until car settles
    } else {
      // Normal drive & smooth drift blending via smoothstep (zero hard speed cutoffs)
      const velWeight = smoothstep(2.5, 11.0, vForward);
      const driftBlend = velWeight * (spinDecouple > 0.45 ? 1.0 : cfg.cameraDriftAlign);
      const blended = wrapAngle(carYaw + wrapAngle(velYaw - carYaw) * driftBlend);
      const followRate = 6.5 * (1 - spinDecouple * 0.65);
      this.targetChaseYaw = wrapAngle(
        this.targetChaseYaw + wrapAngle(blended - this.targetChaseYaw) * (1 - Math.exp(-dt * followRate)),
      );
    }

    // Stage 1: soft target conditioning so single-frame curb kicks never spike the spring
    this.smoothedTargetYaw = wrapAngle(
      this.smoothedTargetYaw +
        wrapAngle(this.targetChaseYaw - this.smoothedTargetYaw) * (1 - Math.exp(-dt * 7.5)),
    );

    // 3. Committed ±180° turn-direction lock (anti-hunting)
    let rawErr = wrapAngle(this.smoothedTargetYaw - this.worldYaw);
    if (Math.abs(rawErr) > THREE.MathUtils.degToRad(145)) {
      if (this.committedTurnSign === 0) {
        this.committedTurnSign = this.yawVel !== 0 ? Math.sign(this.yawVel) : (rawErr >= 0 ? 1 : -1);
      }
    } else if (Math.abs(rawErr) < THREE.MathUtils.degToRad(35)) {
      this.committedTurnSign = 0;
    }
    if (this.committedTurnSign !== 0 && Math.sign(rawErr) !== this.committedTurnSign && Math.abs(rawErr) > 0.2) {
      rawErr += this.committedTurnSign * Math.PI * 2;
    }

    // 4. Manual world-space orbit vs Stage 2 slew-capped critically damped gimbal
    const isOrbiting = Math.abs(inp.orbitX) > 0.01 || Math.abs(inp.orbitY) > 0.01;
    const maxTurnRad = THREE.MathUtils.degToRad(Math.max(30, cfg.cameraMaxTurnDegPerSec));
    if (isOrbiting) {
      this.worldYaw = wrapAngle(this.worldYaw - inp.orbitX * cfg.cameraOrbitSensitivity * dt);
      this.worldPitch = THREE.MathUtils.clamp(
        this.worldPitch + inp.orbitY * cfg.cameraOrbitSensitivity * 0.62 * dt,
        MIN_PITCH,
        MAX_PITCH,
      );
      this.yawVel = 0;
      this.pitchVel = 0;
      this.idleSec = 0;
      this.recenterRamp = 0;
      this.committedTurnSign = 0;
      this.lookAheadBlend = Math.max(0, this.lookAheadBlend - dt * 5.0);
    } else {
      this.idleSec += dt;
      const canRecenter = vMag >= 1.5 && this.idleSec >= cfg.cameraAutoCenterDelay && !inp.lookBack;
      if (canRecenter) {
        this.recenterRamp = Math.min(1, this.recenterRamp + dt / 0.35);
        const omega = cfg.cameraSpringSpeed * this.recenterRamp;
        this.dampSpringCapped(0, rawErr, this.yawVel, omega, dt, maxTurnRad);
        this.worldYaw = wrapAngle(this.worldYaw + this.springOutValue);
        this.yawVel = this.springOutVelocity;

        this.dampSpringCapped(
          this.worldPitch,
          DEFAULT_PITCH,
          this.pitchVel,
          omega,
          dt,
          maxTurnRad * 0.75,
        );
        this.worldPitch = THREE.MathUtils.clamp(this.springOutValue, MIN_PITCH, MAX_PITCH);
        this.pitchVel = this.springOutVelocity;
        const laTarget = vForward > 1.5 && spinDecouple < 0.4 ? 1 : 0;
        this.lookAheadBlend += (laTarget - this.lookAheadBlend) * (1 - Math.exp(-dt * 4.0));
      } else {
        this.recenterRamp = 0;
        const damp = Math.exp(-dt * 12);
        this.yawVel *= damp;
        this.pitchVel *= damp;
      }
    }

    // 5. Longitudinal acceleration spring lag + subtle reverse pull-back (~0.4m)
    const accel = (vMag - this.prevSpeedMs) / dt;
    this.prevSpeedMs = vMag;
    const revPull = vForward < -0.5 ? 0.4 : 0;
    const targetLag = THREE.MathUtils.clamp(accel * 0.04, -0.22, 0.38) + revPull;
    this.longLag += (targetLag - this.longLag) * (1 - Math.exp(-dt * 6.0));

    // 6. Spherical placement strictly around geometric car center pivot
    const baseDist = inp.view === 'far-chase' ? 6.2 : 4.6;
    let activeYaw = inp.lookBack ? wrapAngle(this.smoothedTargetYaw + Math.PI) : this.worldYaw;
    let activePitch = inp.lookBack ? DEFAULT_PITCH : this.worldPitch;


    const desiredDist = baseDist + this.longLag;
    const cosP = Math.cos(activePitch);
    const sinP = Math.sin(activePitch);
    this.offset.set(
      -Math.sin(activeYaw) * cosP * desiredDist,
      sinP * desiredDist,
      -Math.cos(activeYaw) * cosP * desiredDist,
    );
    this.desiredPos.copy(this.pivot).add(this.offset);

    // 7. Asymmetric building-wall avoidance (instant pull-in, smooth ~0.5s recovery)
    let clampedDist = desiredDist;
    const half = inp.buildingSize * 0.5 + 0.55;
    const bx = Math.round(this.desiredPos.x / inp.cellSize) * inp.cellSize;
    const bz = Math.round(this.desiredPos.z / inp.cellSize) * inp.cellSize;
    const dx = this.desiredPos.x - bx;
    const dz = this.desiredPos.z - bz;
    if (Math.abs(dx) < half && Math.abs(dz) < half) {
      if (Math.abs(dx) > Math.abs(dz)) {
        this.desiredPos.x = bx + Math.sign(dx || 1) * half;
      } else {
        this.desiredPos.z = bz + Math.sign(dz || 1) * half;
      }
      clampedDist = Math.max(1.8, this.desiredPos.distanceTo(this.pivot));
    }

    if (clampedDist < this.currentDist) {
      this.currentDist = clampedDist;
    } else {
      this.currentDist += (clampedDist - this.currentDist) * (1 - Math.exp(-dt * 4.0));
    }

    const distScale = desiredDist > 0.001 ? this.currentDist / desiredDist : 1;
    camera.position.copy(this.pivot).addScaledVector(this.offset, distScale);
    if (camera.position.y < 0.35) camera.position.y = 0.35;

    if (inp.shakeAmp > 0.002) {
      camera.position.x += Math.sin(inp.shakePhase) * inp.shakeAmp;
      camera.position.y += Math.cos(inp.shakePhase * 1.3) * inp.shakeAmp * 0.65;
    }

    // Look target: centered on coupe during reverse, spin-outs, or manual orbit
    this.lookTarget.copy(this.pivot);
    if (!inp.lookBack && this.lookAheadBlend > 0.01 && vForward > 1.5 && spinDecouple < 0.4) {
      this.velDir.set(Math.sin(this.smoothedTargetYaw), 0, Math.cos(this.smoothedTargetYaw));
      this.lookTarget.addScaledVector(this.velDir, this.lookAheadBlend * 1.15);
    }
    camera.up.set(0, 1, 0);
    camera.lookAt(this.lookTarget);

    // 8. Speed-based FOV dilation (50° -> cameraDynamicFovMax)
    const speedRatio = Math.min(1, inp.speedKmh / 200);
    const targetFov = BASE_FOV + speedRatio * (cfg.cameraDynamicFovMax - BASE_FOV);
    if (Math.abs(camera.fov - targetFov) > 0.05) {
      camera.fov += (targetFov - camera.fov) * (1 - Math.exp(-dt * 6.0));
      camera.updateProjectionMatrix();
    }
  }
}
