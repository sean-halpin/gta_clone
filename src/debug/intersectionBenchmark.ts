export const BENCH_RING_CAPACITY = 4096;
export const BENCH_TARGET_CROSSINGS = 12;
export const BENCH_TARGET_SPEED_KMH = 200;

export interface BenchFrameSample {
  rafDeltaMs: number;
  cpuWorkMs: number;
  blueprintGenMs: number;
  cityBatcherMs: number;
  impostorUpdateMs: number;
  joltStreamMs: number;
  joltStepMs: number;
  shadowFlagMs: number;
  threeRenderMs: number;
  uploadedBufferBytes: number;
  drawCalls: number;
  triangles: number;
  speedKmh?: number;
  shadowRebaked: boolean;
  chunkBoundaryCrossed: boolean;
}

export interface OffsetBucketStats {
  offsetLabel: string;
  count: number;
  avgRafMs: number;
  maxRafMs: number;
  avgCpuMs: number;
  maxCpuMs: number;
  avgBatcherMs: number;
  avgJoltStreamMs: number;
  avgRenderMs: number;
  shadowRebakes: number;
}

export interface IntersectionBenchReport {
  timestampIso: string;
  crossings: number;
  frameCount: number;
  avgFps: number;
  onePctLowFps: number;
  p99FrameMs: number;
  worstFrameMs: number;
  framesOver95Ms: number;
  avgCpuWorkMs: number;
  avgSpeedKmh: number;
  minSpeedKmh: number;
  maxJoltStreamMs: number;
  maxBatcherMs: number;
  shadowRebakeCount: number;
  offsetBreakdown: OffsetBucketStats[];
}

/**
 * Pure PD lane-centering autopilot controller steering cleanly down `x = roadCenterX` at `yaw = 0`
 * while holding `200 km/h` (`55.56 m/s`) across 12 consecutive intersections.
 */
export function computeAutopilotInput(
  carX: number,
  carYaw: number,
  speedKmh: number,
  roadCenterX: number,
): { throttle: number; brake: number; steer: number; handbrake: number; reverse: boolean } {
  const latErr = roadCenterX - carX;
  // Shortest signed angle error toward yaw = 0 (+Z forward)
  let yawErr = -carYaw;
  while (yawErr > Math.PI) yawErr -= Math.PI * 2;
  while (yawErr < -Math.PI) yawErr += Math.PI * 2;

  // Gentle high-speed PD gains so 200+ km/h runs track dead-center with zero yank or spin-out.
  // In RH Y-up with +Z forward, +X is LEFT -> positive latErr needs LEFT steer (-1).
  const rawSteer = -(latErr * 0.045 + yawErr * 0.55);
  const steer = Math.max(-0.18, Math.min(0.18, rawSteer));

  const speedErr = BENCH_TARGET_SPEED_KMH - speedKmh;
  const throttle = speedErr > 0.5 ? Math.min(1, Math.max(0.25, speedErr / 25)) : 0;
  const brake = speedErr < -8 ? Math.min(0.6, (-speedErr - 8) / 40) : 0;

  return { throttle, brake, steer, handbrake: 0, reverse: false };
}

/**
 * Zero-allocation flat typed-array ring buffer recording every frame of a 200 km/h avenue benchmark
 * and computing `T-1..T+4` intersection-crossing correlation statistics.
 */
export class IntersectionBenchmarkProfiler {
  private readonly rafDelta = new Float32Array(BENCH_RING_CAPACITY);
  private readonly cpuWork = new Float32Array(BENCH_RING_CAPACITY);
  private readonly blueprintGen = new Float32Array(BENCH_RING_CAPACITY);
  private readonly cityBatcher = new Float32Array(BENCH_RING_CAPACITY);
  private readonly impostorUpdate = new Float32Array(BENCH_RING_CAPACITY);
  private readonly joltStream = new Float32Array(BENCH_RING_CAPACITY);
  private readonly joltStep = new Float32Array(BENCH_RING_CAPACITY);
  private readonly shadowFlag = new Float32Array(BENCH_RING_CAPACITY);
  private readonly threeRender = new Float32Array(BENCH_RING_CAPACITY);
  private readonly uploadedBytes = new Float32Array(BENCH_RING_CAPACITY);
  private readonly drawCalls = new Uint16Array(BENCH_RING_CAPACITY);
  private readonly triangles = new Uint32Array(BENCH_RING_CAPACITY);
  private readonly speeds = new Float32Array(BENCH_RING_CAPACITY);
  private readonly shadowRebaked = new Uint8Array(BENCH_RING_CAPACITY);
  private readonly crossed = new Uint8Array(BENCH_RING_CAPACITY);
  private readonly crossingIndices: number[] = [];

  private count = 0;
  active = false;
  roadCenterX = 0;
  targetCrossings = BENCH_TARGET_CROSSINGS;
  lastCellKey = '';
  lastReport: IntersectionBenchReport | null = null;

  start(roadCenterX: number, initialCellKey: string, targetCrossings = BENCH_TARGET_CROSSINGS): void {
    this.count = 0;
    this.crossingIndices.length = 0;
    this.roadCenterX = roadCenterX;
    this.lastCellKey = initialCellKey;
    this.targetCrossings = targetCrossings;
    this.active = true;
  }

  stop(): IntersectionBenchReport {
    this.active = false;
    const report = this.buildReport();
    this.lastReport = report;
    return report;
  }

  get crossings(): number {
    return this.crossingIndices.length;
  }

  get frameCount(): number {
    return this.count;
  }

  record(sample: BenchFrameSample): boolean {
    if (!this.active) return false;
    const i = this.count;
    if (i >= BENCH_RING_CAPACITY) {
      return true; // ring full -> auto finish
    }
    this.rafDelta[i] = sample.rafDeltaMs;
    this.cpuWork[i] = sample.cpuWorkMs;
    this.blueprintGen[i] = sample.blueprintGenMs;
    this.cityBatcher[i] = sample.cityBatcherMs;
    this.impostorUpdate[i] = sample.impostorUpdateMs;
    this.joltStream[i] = sample.joltStreamMs;
    this.joltStep[i] = sample.joltStepMs;
    this.shadowFlag[i] = sample.shadowFlagMs;
    this.threeRender[i] = sample.threeRenderMs;
    this.uploadedBytes[i] = sample.uploadedBufferBytes;
    this.drawCalls[i] = sample.drawCalls;
    this.triangles[i] = sample.triangles;
    this.speeds[i] = sample.speedKmh ?? 0;
    this.shadowRebaked[i] = sample.shadowRebaked ? 1 : 0;
    this.crossed[i] = sample.chunkBoundaryCrossed ? 1 : 0;
    if (sample.chunkBoundaryCrossed) {
      this.crossingIndices.push(i);
    }
    this.count = i + 1;
    return this.crossingIndices.length >= this.targetCrossings;
  }

  buildReport(): IntersectionBenchReport {
    const n = this.count;
    if (n === 0) {
      return {
        timestampIso: new Date().toISOString(),
        crossings: 0,
        frameCount: 0,
        avgFps: 0,
        onePctLowFps: 0,
        p99FrameMs: 0,
        worstFrameMs: 0,
        framesOver95Ms: 0,
        avgCpuWorkMs: 0,
        avgSpeedKmh: 0,
        minSpeedKmh: 0,
        maxJoltStreamMs: 0,
        maxBatcherMs: 0,
        shadowRebakeCount: 0,
        offsetBreakdown: [],
      };
    }

    const sorted = Array.from(this.rafDelta.subarray(0, n)).sort((a, b) => a - b);
    let sumRaf = 0;
    let sumCpu = 0;
    let sumSpd = 0;
    let minSpd = Infinity;
    let framesOver95Ms = 0;
    let maxJoltStreamMs = 0;
    let maxBatcherMs = 0;
    let shadowRebakeCount = 0;

    for (let i = 0; i < n; i++) {
      const r = this.rafDelta[i];
      sumRaf += r;
      sumCpu += this.cpuWork[i];
      const sp = this.speeds[i];
      sumSpd += sp;
      if (sp < minSpd) minSpd = sp;
      if (r > 9.5) framesOver95Ms += 1;
      if (this.joltStream[i] > maxJoltStreamMs) maxJoltStreamMs = this.joltStream[i];
      if (this.cityBatcher[i] > maxBatcherMs) maxBatcherMs = this.cityBatcher[i];
      if (this.shadowRebaked[i]) shadowRebakeCount += 1;
    }

    const avgMs = sumRaf / n;
    const p99Idx = Math.min(n - 1, Math.floor(n * 0.99));
    const p99FrameMs = sorted[p99Idx];
    const worstFrameMs = sorted[n - 1];
    const lowCount = Math.max(1, Math.ceil(n * 0.01));
    let lowSum = 0;
    for (let i = n - lowCount; i < n; i++) lowSum += sorted[i];
    const onePctLowMs = lowSum / lowCount;

    const offsets = [-1, 0, 1, 2, 3, 4];
    const offsetBreakdown: OffsetBucketStats[] = offsets.map((off) => {
      let c = 0;
      let sRaf = 0, mRaf = 0, sCpu = 0, mCpu = 0;
      let sBat = 0, sJs = 0, sRen = 0, reb = 0;
      for (let k = 0; k < this.crossingIndices.length; k++) {
        const idx = this.crossingIndices[k] + off;
        if (idx < 0 || idx >= n) continue;
        c += 1;
        const r = this.rafDelta[idx];
        const cp = this.cpuWork[idx];
        sRaf += r;
        if (r > mRaf) mRaf = r;
        sCpu += cp;
        if (cp > mCpu) mCpu = cp;
        sBat += this.cityBatcher[idx];
        sJs += this.joltStream[idx];
        sRen += this.threeRender[idx];
        if (this.shadowRebaked[idx]) reb += 1;
      }
      return {
        offsetLabel: off >= 0 ? `T+${off}` : `T${off}`,
        count: c,
        avgRafMs: c > 0 ? sRaf / c : 0,
        maxRafMs: mRaf,
        avgCpuMs: c > 0 ? sCpu / c : 0,
        maxCpuMs: mCpu,
        avgBatcherMs: c > 0 ? sBat / c : 0,
        avgJoltStreamMs: c > 0 ? sJs / c : 0,
        avgRenderMs: c > 0 ? sRen / c : 0,
        shadowRebakes: reb,
      };
    });

    return {
      timestampIso: new Date().toISOString(),
      crossings: this.crossingIndices.length,
      frameCount: n,
      avgFps: avgMs > 0 ? 1000 / avgMs : 0,
      onePctLowFps: onePctLowMs > 0 ? 1000 / onePctLowMs : 0,
      p99FrameMs,
      worstFrameMs,
      framesOver95Ms,
      avgCpuWorkMs: sumCpu / n,
      avgSpeedKmh: sumSpd / n,
      minSpeedKmh: Number.isFinite(minSpd) ? minSpd : 0,
      maxJoltStreamMs,
      maxBatcherMs,
      shadowRebakeCount,
      offsetBreakdown,
    };
  }
}
