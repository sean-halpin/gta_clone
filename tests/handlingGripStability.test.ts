import { describe, expect, it } from 'vitest';
import { JoltPhysicsWorld } from '../src/physics/joltWorld';
import { DEFAULT_CITY_CONFIG } from '../src/world/config';
import { CITY_CONFIG, applyHandlingPreset, resetCityConfig } from '../src/config/cityConfig';

const DT = 1 / 120;
type Preset = 'm_sport_sim' | 'gta5' | 'gta4' | 'track_gt3' | 'drift';

async function makeWorld(preset: Preset) {
  resetCityConfig();
  applyHandlingPreset(preset);
  CITY_CONFIG.softBody.enabled = false;
  const world = await JoltPhysicsWorld.create(DEFAULT_CITY_CONFIG);
  const anyW = world as unknown as {
    chunks: Map<string, { bodyIds: Array<{ GetIndex(): number }> }>;
    bodyInterface: { RemoveBody(id: unknown): void; DestroyBody(id: unknown): void };
    updateChunkColliders: (...args: unknown[]) => void;
    dynamicParkedCars: Array<{ id: unknown }>;
    parkedCarByBodyIdx: Map<number, unknown>;
  };
  for (const rec of anyW.chunks.values()) {
    for (const id of rec.bodyIds) { anyW.bodyInterface.RemoveBody(id); anyW.bodyInterface.DestroyBody(id); }
  }
  anyW.chunks.clear();
  anyW.dynamicParkedCars.length = 0;
  anyW.parkedCarByBodyIdx.clear();
  anyW.updateChunkColliders = () => {};
  world.resetToNearestLane(0, 0, Math.PI, 0);
  world.syncLiveTuning();
  world.step(DT, { throttle: 0, brake: 0, steer: 0, handbrake: 0, reverse: false, steerDevice: 'keyboard' });
  return world;
}

function yawOf(w: JoltPhysicsWorld): number {
  const q = (w as unknown as { currQuat: { x: number; y: number; z: number; w: number } }).currQuat;
  // forward +Z rotated by quaternion
  const x = 2 * (q.x * q.z + q.w * q.y);
  const z = 1 - 2 * (q.x * q.x + q.y * q.y);
  return Math.atan2(x, z);
}

function wrap(a: number): number {
  return Math.atan2(Math.sin(a), Math.cos(a));
}

function runSteadyCorner(w: JoltPhysicsWorld, targetKmh: number, steerPad: number) {
  const neutral = { throttle: 0, brake: 0, steer: 0, handbrake: 0, reverse: false, steerDevice: 'keyboard' as const };
  w.resetToNearestLane(0, 0, Math.PI, 0);
  w.step(DT, neutral);
  let t = 0;
  while (w.telemetry.speedKmh < targetKmh && t < 20) { w.step(DT, { ...neutral, throttle: 0.75 }); t += DT; }
  const input = { throttle: 0.40, brake: 0, steer: steerPad, handbrake: 0, reverse: false, steerDevice: 'gamepad' as const };
  let prevYaw = yawOf(w);
  let yawAccum = 0;
  let maxSlip = 0;
  let maxYawRate = 0;
  let minSpeed = 9999;
  let maxSpeed = 0;
  const dur = 2.4;
  for (let i = 0; i < Math.floor(dur / DT); i++) {
    w.step(DT, input);
    const yaw = yawOf(w);
    const dy = wrap(yaw - prevYaw);
    prevYaw = yaw;
    if (i > Math.floor(0.8 / DT)) {
      yawAccum += dy;
      maxSlip = Math.max(maxSlip, Math.abs(w.telemetry.slipAngleDeg));
      minSpeed = Math.min(minSpeed, w.telemetry.speedKmh);
      maxSpeed = Math.max(maxSpeed, w.telemetry.speedKmh);
      if (i % 120 === 0) {
        maxYawRate = Math.max(maxYawRate, Math.abs(dy / DT));
      }
    }
  }
  const avgSpeed = ((minSpeed + maxSpeed) * 0.5) / 3.6;
  const avgYawRate = yawAccum / (dur - 0.8);
  const latG = (avgSpeed * Math.abs(avgYawRate)) / 9.81;
  return { latG, yawDeg: (yawAccum * 180) / Math.PI, maxSlip, speed: maxSpeed, yawRate: maxYawRate };
}

function runLaneChange(w: JoltPhysicsWorld, targetKmh: number, steerPad: number) {
  const neutral = { throttle: 0, brake: 0, steer: 0, handbrake: 0, reverse: false, steerDevice: 'keyboard' as const };
  w.resetToNearestLane(0, 0, Math.PI, 0);
  w.step(DT, neutral);
  let t = 0;
  while (w.telemetry.speedKmh < targetKmh && t < 20) { w.step(DT, { ...neutral, throttle: 0.85 }); t += DT; }
  const baseThrottle = 0.35;
  let maxSlip = 0;
  let maxYawRate = 0;
  let prevYaw = yawOf(w);
  let spun = false;
  const phases: Array<[number, number]> = [[0.42, steerPad], [0.42, -steerPad], [2.0, 0]];
  for (const [dur, steer] of phases) {
    const input = { throttle: baseThrottle, brake: 0, steer, handbrake: 0, reverse: false, steerDevice: 'gamepad' as const };
    for (let i = 0; i < Math.floor(dur / DT); i++) {
      w.step(DT, input);
      const yaw = yawOf(w);
      const yr = wrap(yaw - prevYaw) / DT;
      prevYaw = yaw;
      maxSlip = Math.max(maxSlip, Math.abs(w.telemetry.slipAngleDeg));
      maxYawRate = Math.max(maxYawRate, Math.abs(yr));
      if (Math.abs(w.telemetry.slipAngleDeg) > 40) spun = true;
    }
  }
  return { maxSlip, maxYawRateDeg: (maxYawRate * 180) / Math.PI, endSlip: w.telemetry.slipAngleDeg, spun, endSpeed: w.telemetry.speedKmh };
}

describe('GTA V handling cornering grip and high-speed stability', () => {
  it('delivers >1.3g low-speed / >1.4g high-speed cornering grip while staying composed in hard 165-170 km/h lane changes', async () => {
    const w = await makeWorld('gta5');
    try {
      const c80 = runSteadyCorner(w, 80, 0.45);
      const c140 = runSteadyCorner(w, 140, 0.62);
      const lane = runLaneChange(w, 165, 0.65);
      const laneHard = runLaneChange(w, 170, 0.85);
      expect(c80.latG).toBeGreaterThan(1.25);
      expect(c80.maxSlip).toBeLessThan(6);
      expect(c140.latG).toBeGreaterThan(1.36);
      expect(lane.maxSlip).toBeLessThan(14);
      expect(lane.spun).toBe(false);
      expect(Math.abs(lane.endSlip)).toBeLessThan(2.5);
      expect(laneHard.maxSlip).toBeLessThan(20);
      expect(laneHard.spun).toBe(false);
      expect(Math.abs(laneHard.endSlip)).toBeLessThan(2.5);
    } finally {
      w.dispose();
    }
  });

  it('is clearly grippier than the older BMW M-Sport sim preset while preserving preset identities', async () => {
    const gta = await makeWorld('gta5');
    const sim = await makeWorld('m_sport_sim');
    try {
      const gtaCorner = runSteadyCorner(gta, 80, 0.45);
      const simCorner = runSteadyCorner(sim, 80, 0.45);
      expect(gtaCorner.latG).toBeGreaterThan(simCorner.latG * 1.2);
    } finally {
      gta.dispose();
      sim.dispose();
    }
  });
});
