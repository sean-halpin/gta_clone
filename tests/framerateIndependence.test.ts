import { describe, expect, it, beforeEach } from 'vitest';
import * as THREE from 'three';
import {
  FIXED_DT,
  MAX_FRAME_DT,
  MAX_SUBSTEPS,
  computeAccumulatorSteps,
} from '../src/physics/joltWorld';
import { CarSoftBody } from '../src/vehicle/carSoftBody';
import { applySoftnessPreset, resetCityConfig } from '../src/config/cityConfig';

function simulateTotalSteps(fps: number, durationSec: number): { totalSteps: number; simSec: number } {
  const frameDt = 1 / fps;
  const frames = Math.round(durationSec * fps);
  let acc = 0;
  let totalSteps = 0;
  for (let i = 0; i < frames; i++) {
    const res = computeAccumulatorSteps(acc, frameDt);
    acc = res.nextAccumulator;
    totalSteps += res.steps;
  }
  return { totalSteps, simSec: totalSteps * FIXED_DT };
}

describe('Framerate-independence fixed-step accumulator', () => {
  it('guarantees MAX_SUBSTEPS * FIXED_DT >= MAX_FRAME_DT', () => {
    expect(MAX_FRAME_DT).toBe(0.08);
    expect(MAX_SUBSTEPS * FIXED_DT).toBeGreaterThanOrEqual(MAX_FRAME_DT);
  });

  it('advances step(1/30) the exact same simulation time as four step(1/120) calls', () => {
    const single30 = computeAccumulatorSteps(0, 1 / 30);
    let acc = 0;
    let steps120 = 0;
    for (let i = 0; i < 4; i++) {
      const r = computeAccumulatorSteps(acc, 1 / 120);
      acc = r.nextAccumulator;
      steps120 += r.steps;
    }
    expect(single30.steps).toBe(4);
    expect(steps120).toBe(4);
    expect(single30.steps * FIXED_DT).toBeCloseTo(steps120 * FIXED_DT, 6);
  });

  it('maintains 1.00x real-time parity over 5.0 wall-clock seconds at 20, 30, 60, and 120 FPS', () => {
    const target = 5.0;
    for (const fps of [20, 30, 60, 120]) {
      const { simSec } = simulateTotalSteps(fps, target);
      const ratio = simSec / target;
      expect(ratio).toBeGreaterThanOrEqual(0.995);
      expect(ratio).toBeLessThanOrEqual(1.005);
    }
  });

  it('clamps stalled-tab spikes at MAX_FRAME_DT without spiraling', () => {
    const res = computeAccumulatorSteps(0, 2.5);
    expect(res.clampedDt).toBe(MAX_FRAME_DT);
    expect(res.steps).toBeLessThanOrEqual(MAX_SUBSTEPS);
    expect(res.nextAccumulator).toBeLessThan(FIXED_DT);
  });
});

describe('CarSoftBody framerate parity', () => {
  beforeEach(() => {
    resetCityConfig();
    applySoftnessPreset('soft');
  });

  it('produces identical damage and sleep outcome across 30, 60, and 120 FPS', () => {
    const runAtFps = (fps: number): { damagePct: number; active: boolean } => {
      const geom = new THREE.BoxGeometry(1.85, 1.35, 4.65, 2, 2, 4);
      const soft = new CarSoftBody(geom);
      soft.injectTestHighSpeedImpact();
      const dt = 1 / fps;
      const frames = Math.round(2.5 * fps);
      for (let i = 0; i < frames; i++) {
        soft.step(dt);
      }
      const result = { damagePct: soft.telemetry.damagePct, active: soft.telemetry.active };
      geom.dispose();
      return result;
    };

    const r30 = runAtFps(30);
    const r60 = runAtFps(60);
    const r120 = runAtFps(120);

    expect(r30.active).toBe(false);
    expect(r60.active).toBe(false);
    expect(r120.active).toBe(false);
    expect(r30.damagePct).toBeCloseTo(r120.damagePct, 1);
    expect(r60.damagePct).toBeCloseTo(r120.damagePct, 1);
  });
});
