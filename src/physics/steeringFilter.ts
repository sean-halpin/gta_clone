export type SteeringInputDevice = 'gamepad' | 'keyboard';

export interface SteeringFilterTuning {
  steerGamma: number;
  speedSensitivity: number;
  casterAssist: number;
  turnInSpeed: number;
  returnMultiplier: number;
  rackAccel: number;
  deadzone?: number;
  outerDeadzone?: number;
}

export interface SteeringFilterState {
  currentSteerNorm: number;
  steerVel: number;
  lastInputDevice: SteeringInputDevice;
  keyboardHeldSign: number;
  keyboardHeldSeconds: number;
}

export interface SteeringFilterResult {
  steerNorm: number;
  maxLockDeg: number;
  betaDeg: number;
}

const DEG_TO_RAD = Math.PI / 180;
const clamp = (x: number, lo: number, hi: number): number => Math.max(lo, Math.min(hi, x));
const smoothstep = (a: number, b: number, x: number): number => {
  const t = clamp((x - a) / (b - a), 0, 1);
  return t * t * (3 - 2 * t);
};

/** Monotone smoothstep interpolation for the requested speed-to-lock curve. */
export function steeringLockScale(speedKmh: number, sensitivity = 1): number {
  const speed = Math.max(0, speedKmh);
  let lowSpeed: number;
  let highSpeed: number;
  let t: number;
  if (speed <= 25) return 1;
  if (speed < 60) {
    lowSpeed = 25; highSpeed = 60; t = (speed - lowSpeed) / (highSpeed - lowSpeed);
    lowSpeed = 1 + (0.58 - 1) * (t * t * (3 - 2 * t));
    return 1 + (lowSpeed - 1) * clamp(sensitivity, 0, 1);
  }
  if (speed < 120) {
    lowSpeed = 60; highSpeed = 120; t = (speed - lowSpeed) / (highSpeed - lowSpeed);
    lowSpeed = 0.58 + (0.30 - 0.58) * (t * t * (3 - 2 * t));
    return 1 + (lowSpeed - 1) * clamp(sensitivity, 0, 1);
  }
  if (speed < 200) {
    lowSpeed = 120; highSpeed = 200; t = (speed - lowSpeed) / (highSpeed - lowSpeed);
    lowSpeed = 0.30 + (0.16 - 0.30) * (t * t * (3 - 2 * t));
    return 1 + (lowSpeed - 1) * clamp(sensitivity, 0, 1);
  }
  return 1 + (0.16 - 1) * clamp(sensitivity, 0, 1);
}

/** Persistent, allocation-free steering rack state. Call once for each fixed physics step. */
export class SteeringFilter {
  readonly result: SteeringFilterResult = { steerNorm: 0, maxLockDeg: 36, betaDeg: 0 };
  readonly state: SteeringFilterState = {
    currentSteerNorm: 0,
    steerVel: 0,
    lastInputDevice: 'keyboard',
    keyboardHeldSign: 0,
    keyboardHeldSeconds: 0,
  };

  update(
    rawInput: number,
    dtSeconds: number,
    speedKmh: number,
    betaDeg: number,
    maxSteerAngleDeg: number,
    device: SteeringInputDevice,
    tuning: SteeringFilterTuning,
  ): SteeringFilterResult {
    const dt = clamp(dtSeconds, 0, 0.05);
    const beta = Math.abs(betaDeg) < 0.001 ? 0 : betaDeg;
    const absBeta = Math.abs(beta);
    let shaped = clamp(rawInput, -1, 1);

    if (device === 'gamepad') {
      const sign = Math.sign(shaped);
      const magnitude = Math.abs(shaped);
      const deadzone = tuning.deadzone ?? 0.06;
      const outer = Math.max(deadzone + 0.01, tuning.outerDeadzone ?? 0.98);
      const rescaled = clamp((magnitude - deadzone) / (outer - deadzone), 0, 1);
      shaped = sign * Math.pow(rescaled, Math.max(0.1, tuning.steerGamma));
      this.state.keyboardHeldSign = 0;
      this.state.keyboardHeldSeconds = 0;
    } else {
      const sign = Math.sign(shaped);
      if (sign === 0) {
        this.state.keyboardHeldSign = 0;
        this.state.keyboardHeldSeconds = 0;
        shaped = 0;
      } else {
        if (sign !== this.state.keyboardHeldSign) {
          this.state.keyboardHeldSign = sign;
          this.state.keyboardHeldSeconds = 0;
        }
        this.state.keyboardHeldSeconds += dt;
        const progress = clamp(this.state.keyboardHeldSeconds / 0.34, 0, 1);
        shaped = sign * progress * progress * (3 - 2 * progress);
      }
    }
    this.state.lastInputDevice = device;

    let effectiveLock = steeringLockScale(speedKmh, tuning.speedSensitivity);
    const maxAngle = Math.max(1, maxSteerAngleDeg);
    const counterSign = -Math.sign(beta);
    if (absBeta > 6 && shaped * counterSign > 0) {
      const driftLock = Math.min(1, (absBeta + 12) / maxAngle);
      effectiveLock = Math.max(effectiveLock, driftLock);
    }

    const casterGate = smoothstep(3, 18, absBeta);
    const casterLimit = effectiveLock * 0.35;
    const casterCenter = speedKmh / 3.6 > 4
      ? clamp(-beta * DEG_TO_RAD * tuning.casterAssist / (maxAngle * DEG_TO_RAD), -casterLimit, casterLimit) * casterGate
      : 0;
    const target = clamp(casterCenter + shaped * effectiveLock, -1, 1);
    const speedFactor = clamp(speedKmh / 200, 0, 1);
    const baseTurnRate = Math.max(0.1, tuning.turnInSpeed) * (1 - 0.48 * speedFactor);
    const rate = baseTurnRate * (device === 'keyboard' ? 0.68 : 1);
    const offsetFromCenter = this.state.currentSteerNorm - casterCenter;
    const returningToCenter = offsetFromCenter * (target - this.state.currentSteerNorm) < 0;
    const counterSteering = absBeta > 6 && (target - casterCenter) * counterSign > 0;
    const movementRate = returningToCenter || counterSteering
      ? rate * clamp(tuning.returnMultiplier, 1, 4)
      : rate;

    if (dt > 0) {
      const offset = this.state.currentSteerNorm - target;
      const omega = Math.max(1, movementRate * Math.sqrt(Math.max(0.1, tuning.rackAccel) / 24) * 2.7);
      const term = this.state.steerVel + omega * offset;
      const exp = Math.exp(-omega * dt);
      const next = target + (offset + term * dt) * exp;
      const nextVelocity = (this.state.steerVel - omega * term * dt) * exp;
      this.state.currentSteerNorm = clamp(next, -1, 1);
      this.state.steerVel = next === this.state.currentSteerNorm ? nextVelocity : 0;
      if (Math.abs(target - this.state.currentSteerNorm) < 1e-5 && Math.abs(this.state.steerVel) < 1e-4) {
        this.state.currentSteerNorm = target;
        this.state.steerVel = 0;
      }
    }

    this.result.steerNorm = this.state.currentSteerNorm;
    this.result.maxLockDeg = maxAngle * effectiveLock;
    this.result.betaDeg = beta;
    return this.result;
  }

  reset(): void {
    this.state.currentSteerNorm = 0;
    this.state.steerVel = 0;
    this.state.lastInputDevice = 'keyboard';
    this.state.keyboardHeldSign = 0;
    this.state.keyboardHeldSeconds = 0;
  }
}
