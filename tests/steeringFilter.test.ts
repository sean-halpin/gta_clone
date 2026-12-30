import { describe, expect, it } from 'vitest';
import { SteeringFilter, steeringLockScale } from '../src/physics/steeringFilter';

const tuning = {
  steerGamma: 1.85,
  speedSensitivity: 1,
  casterAssist: 0.35,
  turnInSpeed: 3.8,
  returnMultiplier: 2.3,
  rackAccel: 24,
};

function run(filter: SteeringFilter, raw: number, dt: number, steps: number, speed = 0, beta = 0, device: 'gamepad' | 'keyboard' = 'gamepad') {
  let out = filter.result;
  for (let i = 0; i < steps; i++) out = filter.update(raw, dt, speed, beta, 36, device, tuning);
  return out;
}

describe('SteeringFilter', () => {
  it('resolves the gamepad deadzone continuously and keeps near-center gamma inputs fine', () => {
    const dead = new SteeringFilter();
    expect(run(dead, 0.06, 1 / 120, 1).steerNorm).toBe(0);

    const justInside = new SteeringFilter();
    const justOutside = new SteeringFilter();
    const near = run(justInside, 0.061, 1 / 120, 12).steerNorm;
    const small = run(justOutside, 0.12, 1 / 120, 12).steerNorm;
    expect(near).toBeGreaterThan(0);
    expect(near).toBeLessThan(0.01);
    expect(small).toBeGreaterThan(near);

    const medium = new SteeringFilter();
    const strong = new SteeringFilter();
    const mediumSteer = run(medium, 0.28, 1 / 120, 60).steerNorm;
    const strongSteer = run(strong, 0.56, 1 / 120, 60).steerNorm;
    expect(strongSteer).toBeGreaterThan(mediumSteer * 1.4);
  });

  it('uses a smooth monotonic speed lock curve and expands only counter-lock during a slide', () => {
    expect(steeringLockScale(0)).toBe(1);
    expect(steeringLockScale(60)).toBeCloseTo(0.68, 8);
    expect(steeringLockScale(120)).toBeCloseTo(0.46, 8);
    expect(steeringLockScale(200)).toBeCloseTo(0.30, 8);
    expect(steeringLockScale(160)).toBeLessThan(steeringLockScale(120));
    expect(steeringLockScale(200, 0)).toBe(1);

    const normal = new SteeringFilter();
    const drift = new SteeringFilter();
    const normalLock = run(normal, -1, 1 / 120, 120, 200, 0).maxLockDeg;
    const counterLock = run(drift, -1, 1 / 120, 120, 200, 25).maxLockDeg;
    expect(normalLock).toBeCloseTo(10.8, 2);
    expect(counterLock).toBe(36);
    expect(drift.state.currentSteerNorm).toBeLessThan(-0.95);

    const caster = new SteeringFilter();
    run(caster, 1, 1 / 120, 120, 200, 25);
    expect(caster.state.currentSteerNorm).toBeGreaterThan(0);
    expect(Math.abs(caster.state.currentSteerNorm)).toBeLessThanOrEqual(steeringLockScale(200) + 1e-6);
  });

  it('returns and counter-steers faster than turn-in while retaining a progressive keyboard ramp', () => {
    const turnIn = new SteeringFilter();
    const returning = new SteeringFilter();
    run(turnIn, 0, 1 / 120, 1);
    run(returning, 1, 1 / 120, 120);
    const start = returning.state.currentSteerNorm;
    run(returning, 0, 1 / 120, 18);
    run(turnIn, 1, 1 / 120, 18);
    const returnDistance = start - returning.state.currentSteerNorm;
    expect(returnDistance).toBeGreaterThan(turnIn.state.currentSteerNorm * 1.8);

    const keyboard = new SteeringFilter();
    run(keyboard, 1, 1 / 120, 1, 0, 0, 'keyboard');
    const early = keyboard.state.currentSteerNorm;
    run(keyboard, 1, 1 / 120, 24, 0, 0, 'keyboard');
    expect(keyboard.state.currentSteerNorm).toBeGreaterThan(early);
  });

  it('integrates to the same steering angle at 30 and 120 fixed steps per second', () => {
    const at120 = new SteeringFilter();
    const at60 = new SteeringFilter();
    const at30 = new SteeringFilter();
    run(at120, 0.68, 1 / 120, 120, 145);
    run(at60, 0.68, 1 / 60, 60, 145);
    run(at30, 0.68, 1 / 30, 30, 145);
    expect(at120.state.currentSteerNorm).toBeCloseTo(at60.state.currentSteerNorm, 8);
    expect(at120.state.currentSteerNorm).toBeCloseTo(at30.state.currentSteerNorm, 8);
    expect(at120.state.steerVel).toBeCloseTo(at60.state.steerVel, 8);
    expect(at120.state.steerVel).toBeCloseTo(at30.state.steerVel, 8);
  });
});
