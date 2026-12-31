import { describe, expect, it } from 'vitest';
import {
  BENCH_400_TARGET_CROSSINGS,
  BENCH_400_TARGET_SPEED_KMH,
  IntersectionBenchmarkProfiler,
  computeAutopilotInput,
  computeOnRailsPose,
  computeVelocityLookAheadDistance,
} from '../src/debug/intersectionBenchmark';

describe('intersection stress benchmark', () => {
  it('keeps the 400 km/h rail pose centered and advances by the requested speed', () => {
    expect(BENCH_400_TARGET_CROSSINGS).toBe(24);
    expect(BENCH_400_TARGET_SPEED_KMH).toBe(400);
    const pose = computeOnRailsPose(100, 0.1, 400, 18.5);
    expect(pose.x).toBe(18.5);
    expect(pose.z).toBeCloseTo(111.111, 2);
    expect(pose.velocityZ).toBeCloseTo(111.111, 2);
  });

  it('keeps predictive lookahead above the safety floor and within the active window', () => {
    expect(computeVelocityLookAheadDistance(400, 38)).toBeCloseTo((400 / 3.6) * 2.5, 6);
    expect(computeVelocityLookAheadDistance(0, 38)).toBe(38 * 0.3);
    expect(computeVelocityLookAheadDistance(200, 38)).toBeGreaterThan(38 * 0.3);
  });

  it('retains the legacy steering helper behavior', () => {
    expect(computeAutopilotInput(18, 0, 120, 19).steer).toBeLessThan(0);
    expect(computeAutopilotInput(20, 0, 120, 19).steer).toBeGreaterThan(0);
    expect(computeAutopilotInput(19, 0, 200, 19).throttle).toBe(0);
  });

  it('reports worst frames and crossing-relative T-1 through T+4 telemetry', () => {
    const p = new IntersectionBenchmarkProfiler();
    p.start(19, '0,0', 2, 400, 38);
    let done = false;
    for (let i = 0; i < 16; i++) {
      const crossed = i === 4 || i === 10;
      done = p.record({
        rafDeltaMs: crossed ? 102 : 8,
        cpuWorkMs: crossed ? 21 : 2,
        blueprintMs: crossed ? 3 : 0.2,
        cityBatcherMs: crossed ? 12 : 0,
        impostorMs: crossed ? 1 : 0.1,
        joltStreamMs: crossed ? 2 : 0,
        joltStepMs: 0.2,
        groundRecenterMs: 0.1,
        vehicleCamAudioMs: 1,
        threeRenderMs: 2.1,
        uploadedBufferBytes: crossed ? 4096 : 0,
        drawCalls: 120,
        triangles: 900_000,
        programs: 24,
        speedKmh: 399,
        maxPendingVisualChunks: crossed ? 8 : 2,
        maxPendingJoltItems: crossed ? 5 : 1,
        missedAheadChunks: i === 4 ? 1 : 0,
        forwardCorridorCoveragePct: i === 4 ? 83.3 : 100,
        activeChunkSlots: 183 + i,
        shadowRebaked: i === 6,
        groundRecentered: i === 10,
        chunkBoundaryCrossed: crossed,
      });
      if (done) break;
    }
    expect(done).toBe(true);
    const report = p.stop();
    expect(report.crossings).toBe(2);
    expect(report.frameCount).toBe(11);
    expect(report.averageDistanceM).toBe(76);
    expect(report.shadowRebakeCount).toBe(1);
    expect(report.maxImpostorMs).toBe(1);
    expect(report.groundRecenterCount).toBe(1);
    expect(report.framesOver95Ms).toBe(2);
    expect(report.missedAheadChunks).toBe(1);
    expect(report.maxPendingVisualChunks).toBe(8);
    expect(report.maxPendingJoltItems).toBe(5);
    expect(report.minForwardCorridorCoveragePct).toBeCloseTo(83.3);
    expect(report.meanForwardCorridorCoveragePct).toBeLessThan(100);
    expect(report.maxActiveChunkSlots).toBe(193);
    expect(report.worstFrames).toHaveLength(5);
    expect(report.worstFrames[0].gpuOrCompositorStallMs).toBeGreaterThan(0);
    expect(report.offsetBreakdown.map((bucket) => bucket.offsetLabel)).toEqual(['T-1', 'T+0', 'T+1', 'T+2', 'T+3', 'T+4']);
    expect(report.offsetBreakdown.find((bucket) => bucket.offsetLabel === 'T+0')?.avgRafMs).toBeCloseTo(102);
    expect(report.offsetBreakdown.find((bucket) => bucket.offsetLabel === 'T+2')?.shadowRebakes).toBe(1);
  });

  it('attributes a slow rAF delta to the PREVIOUS frame CPU work and counts only Z crossings', () => {
    const prof = new IntersectionBenchmarkProfiler();
    prof.start(19, '0,0', 24, 400, 38);
    // X flipping on the half-cell rail must not register as a crossing.
    expect(prof.updateCell(0, 0)).toBe(false);
    expect(prof.updateCell(1, 0)).toBe(false);
    expect(prof.updateCell(1, 1)).toBe(true);
    // Frame 0: 40 ms of CPU. Frame 1 measures frame 0's wall time (45 ms), 2 ms of its own CPU.
    prof.recordFrame(8, 40, 0, 0, 0, 0, 0, 0, 0, 30, 0, 100, 1000, 40, 400, 0, 0, 0, false, false, false);
    prof.recordFrame(45, 2, 0, 0, 0, 0, 0, 0, 0, 1, 0, 100, 1000, 40, 400, 0, 0, 0, false, false, false);
    const report = prof.stop();
    const worst = report.worstFrames[0];
    expect(worst.rafDeltaMs).toBe(45);
    expect(worst.prevCpuWorkMs).toBe(40);
    expect(worst.gpuOrCompositorStallMs).toBeCloseTo(5, 5);
    expect(worst.prevFrame?.threeRenderMs).toBe(30);
  });
});
