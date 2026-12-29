import { describe, expect, it } from 'vitest';
import {
  IntersectionBenchmarkProfiler,
  computeAutopilotInput,
} from '../src/debug/intersectionBenchmark';

describe('200 km/h Avenue Benchmark & Ring-Buffer Profiler', () => {
  it('steers dead-center toward roadCenterX and holds 200 km/h cleanly', () => {
    const leftOfCenter = computeAutopilotInput(18, 0, 120, 19);
    expect(leftOfCenter.steer).toBeLessThan(0); // +X is left -> steer left
    expect(leftOfCenter.throttle).toBeGreaterThan(0.5);

    const rightOfCenter = computeAutopilotInput(20, 0, 120, 19);
    expect(rightOfCenter.steer).toBeGreaterThan(0);

    const onTarget = computeAutopilotInput(19, 0, 200, 19);
    expect(Math.abs(onTarget.steer)).toBeLessThan(0.01);
    expect(onTarget.throttle).toBe(0);
    expect(onTarget.brake).toBe(0);
  });

  it('records frames in zero-alloc ring buffer and computes T-1..T+4 offset stats', () => {
    const p = new IntersectionBenchmarkProfiler();
    p.start(19, '0,0', 2);

    let done = false;
    for (let i = 0; i < 16; i++) {
      const crossed = i === 4 || i === 10;
      done = p.record({
        rafDeltaMs: crossed ? 12.0 : 8.0,
        cpuWorkMs: crossed ? 4.5 : 2.0,
        blueprintGenMs: 0.2,
        cityBatcherMs: crossed ? 1.4 : 0.0,
        impostorUpdateMs: 0.1,
        joltStreamMs: crossed ? 0.6 : 0.0,
        joltStepMs: 0.2,
        shadowFlagMs: 0.1,
        threeRenderMs: 2.1,
        uploadedBufferBytes: 0,
        drawCalls: 120,
        triangles: 900_000,
        shadowRebaked: i === 6, // T+2 of first crossing
        chunkBoundaryCrossed: crossed,
      });
      if (done) break;
    }

    expect(done).toBe(true);
    const rep = p.stop();
    expect(rep.crossings).toBe(2);
    expect(rep.frameCount).toBe(11);
    expect(rep.shadowRebakeCount).toBe(1);
    expect(rep.framesOver95Ms).toBe(2);

    const t0 = rep.offsetBreakdown.find((b) => b.offsetLabel === 'T+0')!;
    expect(t0.count).toBe(2);
    expect(t0.avgRafMs).toBeCloseTo(12.0, 2);

    const t2 = rep.offsetBreakdown.find((b) => b.offsetLabel === 'T+2')!;
    expect(t2.shadowRebakes).toBe(1);
  });
});
