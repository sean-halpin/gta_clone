import * as THREE from 'three';
import { CITY_CONFIG } from '../config/cityConfig';

export interface DriverLookState {
  lookYaw: number;
  lookPitch: number;
  yawVel: number;
  pitchVel: number;
  idleSec: number;
  recenterRamp: number;
  headOffsetY: number;
  headPitch: number;
}

/**
 * First-person Driver cockpit camera:
 * - Mounted at the LHD GLB driver eye on the alpha-interpolated visual chassis transform.
 * - Cabin-local mouse/right-stick free-look clamped to ±yawLimit and dash/sky pitch bounds.
 * - Subtle critically damped vertical/pitch head-shock filtering driven by chassis vertical velocity.
 * - Chase-style auto-recenter: pauses when parked (<1.5m/s) or while looking; after
 *   `cameraAutoCenterDelay` driving forward, ramps a velocity-capped critically damped spring to (0,0).
 * - R3 look-back instantly glances behind and cleanly returns to the previous look angles.
 * - Dynamically switches near plane to `driverNear` (0.065m default) and FOV to `driverFov`.
 * Zero per-frame allocations.
 */
export class DriverViewController {
  lookYaw = 0;
  lookPitch = 0;
  private yawVel = 0;
  private pitchVel = 0;
  private idleSec = 0;
  private recenterRamp = 0;
  private prevLookBack = false;
  private stickWasActive = false;
  private headOffsetY = 0;
  private headOffsetYVel = 0;
  private headPitch = 0;
  private headPitchVel = 0;

  private readonly dirLocal = new THREE.Vector3();
  private readonly dirWorld = new THREE.Vector3();
  private readonly eyeWorld = new THREE.Vector3();
  private readonly upLocal = new THREE.Vector3();
  private readonly lookTarget = new THREE.Vector3();
  private readonly fwdWorld = new THREE.Vector3();
  // Allocation-free spring scratch outputs.
  private springValue = 0;
  private springVelocity = 0;

  /** Critically damped 2nd-order spring (zeta=1, zero overshoot) with velocity/step cap. */
  private stepSpring(
    current: number,
    target: number,
    vel: number,
    omega: number,
    dt: number,
    maxVel: number,
  ): void {
    if (omega <= 0.001) {
      this.springValue = current;
      this.springVelocity = 0;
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
    this.springValue = newVal;
    this.springVelocity = newVel;
  }

  reset(): void {
    this.lookYaw = 0;
    this.lookPitch = 0;
    this.yawVel = 0;
    this.pitchVel = 0;
    this.idleSec = 0;
    this.recenterRamp = 0;
    this.prevLookBack = false;
    this.stickWasActive = false;
    this.headOffsetY = 0;
    this.headOffsetYVel = 0;
    this.headPitch = 0;
    this.headPitchVel = 0;
  }

  /** Mouse drag look delta in CSS pixels; positive dx turns right, positive dy looks down. */
  addMouseLook(dxPixels: number, dyPixels: number): void {
    const cfg = CITY_CONFIG.driving;
    const sens = cfg.cameraOrbitSensitivity * 0.0012;
    this.lookYaw = THREE.MathUtils.clamp(
      this.lookYaw + dxPixels * sens,
      -THREE.MathUtils.degToRad(cfg.driverLookYawLimitDeg),
      THREE.MathUtils.degToRad(cfg.driverLookYawLimitDeg),
    );
    this.lookPitch = THREE.MathUtils.clamp(
      this.lookPitch - dyPixels * sens,
      THREE.MathUtils.degToRad(cfg.driverLookPitchMinDeg),
      THREE.MathUtils.degToRad(cfg.driverLookPitchMaxDeg),
    );
    this.yawVel = 0;
    this.pitchVel = 0;
    this.idleSec = 0;
    this.recenterRamp = 0;
  }

  getLookState(): DriverLookState {
    return {
      lookYaw: this.lookYaw,
      lookPitch: this.lookPitch,
      yawVel: this.yawVel,
      pitchVel: this.pitchVel,
      idleSec: this.idleSec,
      recenterRamp: this.recenterRamp,
      headOffsetY: this.headOffsetY,
      headPitch: this.headPitch,
    };
  }

  update(
    camera: THREE.PerspectiveCamera,
    dtRaw: number,
    carPos: THREE.Vector3,
    carQuat: THREE.Quaternion,
    carVel: THREE.Vector3,
    isReversing: boolean,
    orbitX: number,
    orbitY: number,
    lookBack: boolean,
    eyeLocal: THREE.Vector3,
  ): void {
    const dt = Math.min(0.08, Math.max(0.0001, dtRaw));
    const cfg = CITY_CONFIG.driving;
    const yawLimit = THREE.MathUtils.degToRad(cfg.driverLookYawLimitDeg);
    const minPitch = THREE.MathUtils.degToRad(cfg.driverLookPitchMinDeg);
    const maxPitch = THREE.MathUtils.degToRad(cfg.driverLookPitchMaxDeg);

    // 1. Free-look from right stick (orbiting rate) or accumulated mouse drag deltas.
    const stickActive = Math.abs(orbitX) > 0.01 || Math.abs(orbitY) > 0.01;
    if (stickActive) {
      const rate = cfg.cameraOrbitSensitivity;
      this.lookYaw = THREE.MathUtils.clamp(
        this.lookYaw + orbitX * rate * dt,
        -yawLimit,
        yawLimit,
      );
      this.lookPitch = THREE.MathUtils.clamp(
        this.lookPitch - orbitY * rate * 0.62 * dt,
        minPitch,
        maxPitch,
      );
      this.yawVel = 0;
      this.pitchVel = 0;
      this.idleSec = 0;
      this.recenterRamp = 0;
    } else {
      if (lookBack !== this.prevLookBack) {
        this.idleSec = 0;
        this.recenterRamp = 0;
        this.yawVel = 0;
        this.pitchVel = 0;
      }
      const vMag = Math.hypot(carVel.x, carVel.z);
      this.fwdWorld.set(0, 0, 1).applyQuaternion(carQuat);
      const fwdSpeed = carVel.x * this.fwdWorld.x + carVel.z * this.fwdWorld.z;
      const drivingForward = vMag >= 1.5 && fwdSpeed > 0.5 && !isReversing;
      if (lookBack || !drivingForward) {
        // Parked, reversing or looking back: pause the auto-recenter timer completely.
        this.idleSec = 0;
        this.recenterRamp = 0;
        const damp = Math.exp(-dt * 12);
        this.yawVel *= damp;
        this.pitchVel *= damp;
      } else {
        if (this.stickWasActive) {
          // Grace period begins when the stick is released.
          this.idleSec = 0;
          this.recenterRamp = 0;
        } else {
          this.idleSec += dt;
        }
        const canRecenter = this.idleSec >= cfg.cameraAutoCenterDelay;

        if (canRecenter) {
          this.recenterRamp = Math.min(1, this.recenterRamp + dt / 0.35);
          const omega = cfg.cameraSpringSpeed * this.recenterRamp;
          const maxTurnRad = THREE.MathUtils.degToRad(Math.max(30, cfg.cameraMaxTurnDegPerSec));
          this.stepSpring(this.lookYaw, 0, this.yawVel, omega, dt, maxTurnRad);
          this.lookYaw = THREE.MathUtils.clamp(this.springValue, -yawLimit, yawLimit);
          this.yawVel = this.springVelocity;
          this.stepSpring(this.lookPitch, 0, this.pitchVel, omega, dt, maxTurnRad * 0.75);
          this.lookPitch = THREE.MathUtils.clamp(this.springValue, minPitch, maxPitch);
          this.pitchVel = this.springVelocity;
        } else {
          this.recenterRamp = 0;
          const damp = Math.exp(-dt * 12);
          this.yawVel *= damp;
          this.pitchVel *= damp;
        }
      }
    }
    this.stickWasActive = stickActive;
    this.prevLookBack = lookBack;

    // 2. Subtle framerate-independent head-shock damping from chassis vertical velocity.
    const targetHeadY = THREE.MathUtils.clamp(-carVel.y * 0.014, -0.022, 0.022);
    const targetHeadPitch = THREE.MathUtils.clamp(-carVel.y * 0.022, -0.018, 0.018);
    this.stepSpring(this.headOffsetY, targetHeadY, this.headOffsetYVel, 18, dt, 0.25);
    this.headOffsetY = this.springValue;
    this.headOffsetYVel = this.springVelocity;
    this.stepSpring(this.headPitch, targetHeadPitch, this.headPitchVel, 16, dt, 0.12);
    this.headPitch = this.springValue;
    this.headPitchVel = this.springVelocity;

    // 3. Anchor to the alpha-interpolated visual chassis transform.
    this.eyeWorld.copy(eyeLocal);
    this.eyeWorld.y += this.headOffsetY;
    this.eyeWorld.applyQuaternion(carQuat).add(carPos);
    camera.position.copy(this.eyeWorld);

    const effectiveYaw = lookBack ? Math.PI : this.lookYaw;
    const effectivePitch = lookBack ? 0 : this.lookPitch + this.headPitch;
    const cosP = Math.cos(effectivePitch);
    const sinP = Math.sin(effectivePitch);
    // Cabin-local basis: +Z forward, +X left; positive yaw looks right (-X).
    this.dirLocal.set(-Math.sin(effectiveYaw) * cosP, sinP, Math.cos(effectiveYaw) * cosP);
    this.dirWorld.copy(this.dirLocal).applyQuaternion(carQuat);
    this.upLocal.set(0, 1, 0).applyQuaternion(carQuat);
    camera.up.copy(this.upLocal);
    this.lookTarget.copy(camera.position).add(this.dirWorld);
    camera.lookAt(this.lookTarget);

    // 4. Cockpit FOV + tight near plane so dashboard/steering wheel never clip.
    let projectionDirty = false;
    const nearTarget = THREE.MathUtils.clamp(cfg.driverNear, 0.025, 0.2);
    if (Math.abs(camera.near - nearTarget) > 1e-4) {
      camera.near = nearTarget;
      projectionDirty = true;
    }
    const fovTarget = THREE.MathUtils.clamp(cfg.driverFov, 40, 95);
    if (Math.abs(camera.fov - fovTarget) > 0.05) {
      camera.fov += (fovTarget - camera.fov) * (1 - Math.exp(-dt * 8.0));
      if (Math.abs(camera.fov - fovTarget) <= 0.05) camera.fov = fovTarget;
      projectionDirty = true;
    }
    if (projectionDirty) camera.updateProjectionMatrix();
  }
}
