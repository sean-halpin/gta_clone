export const BENCH_RING_CAPACITY = 4096;
export const BENCH_TARGET_CROSSINGS = 12;
export const BENCH_TARGET_SPEED_KMH = 200;
export const BENCH_400_TARGET_CROSSINGS = 24;
export const BENCH_400_TARGET_SPEED_KMH = 400;

export interface BenchFrameSample {
  rafDeltaMs: number;
  cpuWorkMs: number;
  blueprintMs: number;
  cityBatcherMs: number;
  impostorMs: number;
  joltStreamMs: number;
  joltStepMs: number;
  groundRecenterMs: number;
  vehicleCamAudioMs: number;
  threeRenderMs: number;
  uploadedBufferBytes: number;
  cityUploadedBufferBytes?: number;
  horizonUploadedBufferBytes?: number;
  drawCalls: number;
  triangles: number;
  programs: number;
  speedKmh: number;
  maxPendingVisualChunks: number;
  maxPendingCellQueueChunks?: number;
  maxPendingCityUploadChunks?: number;
  idleVisualFrameCount?: number;
  maxCityUploadedWhenVisualIdle?: number;
  maxPendingJoltItems: number;
  missedAheadChunks: number;
  missedHeroAheadChunks?: number;
  missedJoltAheadChunks?: number;
  forwardCorridorCoveragePct?: number;
  activeChunkSlots?: number;
  shadowRebaked: boolean;
  groundRecentered: boolean;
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

/** Phase breakdown of the frame whose wall-clock time a worst `rafDeltaMs` actually measured (N-1). */
export interface PrevBenchFrame {
  cpuWorkMs: number;
  blueprintMs: number;
  cityBatcherMs: number;
  impostorMs: number;
  joltStreamMs: number;
  joltStepMs: number;
  groundRecenterMs: number;
  vehicleCamAudioMs: number;
  threeRenderMs: number;
  unaccountedJsMs: number;
  uploadedBufferBytes: number;
  missedHeroAheadChunks: number;
  missedJoltAheadChunks: number;
  shadowRebaked: boolean;
  groundRecentered: boolean;
  drawCalls: number;
  triangles: number;
  programs: number;
}

export interface WorstBenchFrame {
  prevFrame: PrevBenchFrame | null;
  frameIndex: number;
  crossingIndex: number;
  offsetFromCrossing: number;
  rafDeltaMs: number;
  cpuWorkMs: number;
  /** CPU work of the PREVIOUS frame (rAF delta N reflects the wall-clock duration of frame N-1). */
  prevCpuWorkMs: number;
  gpuOrCompositorStallMs: number;
  blueprintMs: number;
  cityBatcherMs: number;
  impostorMs: number;
  joltStreamMs: number;
  joltStepMs: number;
  groundRecenterMs: number;
  vehicleCamAudioMs: number;
  threeRenderMs: number;
  unaccountedJsMs: number;
  uploadedBufferBytes: number;
  shadowRebaked: boolean;
  groundRecentered: boolean;
  pendingVisualChunks: number;
  pendingJoltItems: number;
  missedAheadChunks: number;
  missedHeroAheadChunks: number;
  missedJoltAheadChunks: number;
  drawCalls: number;
  triangles: number;
  programs: number;
}

export interface IntersectionBenchReport {
  timestampIso: string;
  speedTargetKmh: number;
  crossings: number;
  frameCount: number;
  averageDistanceM: number;
  avgFps: number;
  onePctLowFps: number;
  zeroPointOnePctLowFps: number;
  p99FrameMs: number;
  worstFrameMs: number;
  framesOver95Ms: number;
  avgCpuWorkMs: number;
  avgSpeedKmh: number;
  minSpeedKmh: number;
  maxJoltStreamMs: number;
  maxBatcherMs: number;
  maxImpostorMs: number;
  maxPendingVisualChunks: number;
  maxPendingCellQueueChunks: number;
  maxPendingCityUploadChunks: number;
  idleVisualFrameCount: number;
  maxCityUploadedWhenVisualIdle: number;
  maxPendingJoltItems: number;
  missedAheadChunks: number;
  missedHeroAheadChunks: number;
  missedJoltAheadChunks: number;
  minForwardCorridorCoveragePct: number;
  meanForwardCorridorCoveragePct: number;
  maxActiveChunkSlots: number;
  missedAheadEvents: Array<{ frameIndex: number; crossingIndex: number; offsetFromCrossing: number; heroMissing: boolean; joltMissing: boolean }>;
  shadowRebakeCount: number;
  groundRecenterCount: number;
  maxPrograms: number;
  maxDrawCalls: number;
  maxUploadedBufferBytes: number;
  maxCityUploadedBufferBytes: number;
  maxHorizonUploadedBufferBytes: number;
  meanHorizonUploadBytesWhenCityIdle: number;
  hlod?: {
    lod0HeroRadiusM: number;
    lod1ProxyRadiusM: number;
    lod2HorizonRadiusM: number;
    visibleCells: { lod0HeroCells: number; lod1ProxyCells: number; lod2HorizonCells: number; trackedCells: number };
  };
  worstFrames: WorstBenchFrame[];
  offsetBreakdown: OffsetBucketStats[];
}

/** Pure fixed-speed rail pose used by the benchmark and unit tests. */
export function computeOnRailsPose(currentZ: number, dtSeconds: number, speedKmh: number, roadCenterX: number) {
  const speedMs = speedKmh / 3.6;
  return {
    x: roadCenterX,
    y: 0.74,
    z: currentZ + speedMs * Math.max(0, dtSeconds),
    yaw: 0,
    velocityX: 0,
    velocityZ: speedMs,
  };
}

/** Time-based staging lead: a full 2.5 seconds of forward travel at target speed. */
export function computeVelocityLookAheadDistance(speedKmh: number, cellSize: number, leadSeconds = 2.5): number {
  const floor = cellSize * 0.3;
  return Math.max(floor, Math.max(0, speedKmh) / 3.6 * Math.max(0, leadSeconds));
}

/** Legacy PD controller retained for non-rail benchmark experiments. */
export function computeAutopilotInput(
  carX: number,
  carYaw: number,
  speedKmh: number,
  roadCenterX: number,
): { throttle: number; brake: number; steer: number; handbrake: number; reverse: boolean } {
  const latErr = roadCenterX - carX;
  let yawErr = -carYaw;
  while (yawErr > Math.PI) yawErr -= Math.PI * 2;
  while (yawErr < -Math.PI) yawErr += Math.PI * 2;
  const rawSteer = -(latErr * 0.045 + yawErr * 0.55);
  const steer = Math.max(-0.18, Math.min(0.18, rawSteer));
  const speedErr = BENCH_TARGET_SPEED_KMH - speedKmh;
  const throttle = speedErr > 0.5 ? Math.min(1, Math.max(0.25, speedErr / 25)) : 0;
  const brake = speedErr < -8 ? Math.min(0.6, (-speedErr - 8) / 40) : 0;
  return { throttle, brake, steer, handbrake: 0, reverse: false };
}

/** Typed-array recorder. Recording uses scalar arguments only; reports allocate after the run. */
export class IntersectionBenchmarkProfiler {
  private readonly rafDelta = new Float32Array(BENCH_RING_CAPACITY);
  private readonly cpuWork = new Float32Array(BENCH_RING_CAPACITY);
  private readonly prevCpuWork = new Float32Array(BENCH_RING_CAPACITY);
  private readonly gpuStall = new Float32Array(BENCH_RING_CAPACITY);
  private readonly unaccountedJs = new Float32Array(BENCH_RING_CAPACITY);
  private readonly blueprint = new Float32Array(BENCH_RING_CAPACITY);
  private readonly cityBatcher = new Float32Array(BENCH_RING_CAPACITY);
  private readonly impostor = new Float32Array(BENCH_RING_CAPACITY);
  private readonly joltStream = new Float32Array(BENCH_RING_CAPACITY);
  private readonly joltStep = new Float32Array(BENCH_RING_CAPACITY);
  private readonly groundRecenter = new Float32Array(BENCH_RING_CAPACITY);
  private readonly vehicleCamAudio = new Float32Array(BENCH_RING_CAPACITY);
  private readonly render = new Float32Array(BENCH_RING_CAPACITY);
  private readonly uploadedBytes = new Uint32Array(BENCH_RING_CAPACITY);
  private readonly cityUploadedBytes = new Uint32Array(BENCH_RING_CAPACITY);
  private readonly horizonUploadedBytes = new Uint32Array(BENCH_RING_CAPACITY);
  private readonly drawCalls = new Uint16Array(BENCH_RING_CAPACITY);
  private readonly triangles = new Uint32Array(BENCH_RING_CAPACITY);
  private readonly programs = new Uint8Array(BENCH_RING_CAPACITY);
  private readonly speeds = new Float32Array(BENCH_RING_CAPACITY);
  private readonly forwardCoverage = new Float32Array(BENCH_RING_CAPACITY);
  private readonly activeChunkSlots = new Uint16Array(BENCH_RING_CAPACITY);
  private readonly pendingVisual = new Uint16Array(BENCH_RING_CAPACITY);
  private readonly pendingJolt = new Uint16Array(BENCH_RING_CAPACITY);
  private readonly missedAhead = new Uint8Array(BENCH_RING_CAPACITY);
  private readonly missedHeroAhead = new Uint8Array(BENCH_RING_CAPACITY);
  private readonly missedJoltAhead = new Uint8Array(BENCH_RING_CAPACITY);
  private readonly shadowRebaked = new Uint8Array(BENCH_RING_CAPACITY);
  private readonly groundRecentered = new Uint8Array(BENCH_RING_CAPACITY);
  private readonly crossingIndices = new Uint16Array(BENCH_RING_CAPACITY);

  private count = 0;
  private crossingCount = 0;
  private maxPendingCellQueueChunks = 0;
  private maxPendingCityUploadChunks = 0;
  private idleVisualFrameCount = 0;
  private maxCityUploadedWhenVisualIdle = 0;
  active = false;
  roadCenterX = 0;
  targetCrossings = BENCH_TARGET_CROSSINGS;
  speedTargetKmh = BENCH_TARGET_SPEED_KMH;
  cellSizeM = 38;
  lastCellKey = '';
  private lastCellZ = 0;
  lastReport: IntersectionBenchReport | null = null;

  start(roadCenterX: number, initialCellKey: string, targetCrossings = BENCH_TARGET_CROSSINGS, speedTargetKmh = BENCH_TARGET_SPEED_KMH, cellSizeM = 38): void {
    this.count = 0;
    this.crossingCount = 0;
    this.maxPendingCellQueueChunks = 0;
    this.maxPendingCityUploadChunks = 0;
    this.idleVisualFrameCount = 0;
    this.maxCityUploadedWhenVisualIdle = 0;
    this.roadCenterX = roadCenterX;
    this.lastCellKey = initialCellKey;
    const comma = initialCellKey.indexOf(',');
    this.lastCellZ = Number(initialCellKey.slice(comma + 1));
    this.targetCrossings = Math.min(BENCH_RING_CAPACITY, Math.max(1, targetCrossings));
    this.speedTargetKmh = speedTargetKmh;
    this.cellSizeM = cellSizeM;
    this.active = true;
  }

  stop(): IntersectionBenchReport {
    this.active = false;
    const report = this.buildReport();
    this.lastReport = report;
    return report;
  }

  get crossings(): number { return this.crossingCount; }
  get frameCount(): number { return this.count; }

  /**
   * Counts a crossing only when the rail axis (Z) enters a new cell. The rail sits exactly on the
   * half-cell avenue centerline (x = (k + 0.5) * cellSize), where `Math.round(x / cellSize)` flips
   * on sub-millimetre jitter; counting X flips produced spurious crossings (24 "crossings" in ~38
   * frames), which made the p99/1%-low statistics meaningless.
   */
  updateCell(cx: number, cz: number): boolean {
    void cx;
    if (cz === this.lastCellZ) return false;
    this.lastCellZ = cz;
    return true;
  }

  record(sample: BenchFrameSample): boolean {
    return this.recordFrame(
      sample.rafDeltaMs, sample.cpuWorkMs, sample.blueprintMs, sample.cityBatcherMs, sample.impostorMs,
      sample.joltStreamMs, sample.joltStepMs, sample.groundRecenterMs, sample.vehicleCamAudioMs,
      sample.threeRenderMs, sample.uploadedBufferBytes, sample.drawCalls, sample.triangles, sample.programs,
      sample.speedKmh, sample.maxPendingVisualChunks, sample.maxPendingJoltItems, sample.missedAheadChunks,
      sample.shadowRebaked, sample.groundRecentered, sample.chunkBoundaryCrossed,
      sample.cityUploadedBufferBytes ?? sample.uploadedBufferBytes,
      sample.horizonUploadedBufferBytes ?? 0,
      sample.missedHeroAheadChunks ?? sample.missedAheadChunks,
      sample.missedJoltAheadChunks ?? 0,
      sample.maxPendingCellQueueChunks ?? sample.maxPendingVisualChunks,
      sample.maxPendingCityUploadChunks ?? 0,
      sample.forwardCorridorCoveragePct ?? 100,
      sample.activeChunkSlots ?? 0,
    );
  }

  recordFrame(
    rafDeltaMs: number, cpuWorkMs: number, blueprintMs: number, cityBatcherMs: number, impostorMs: number,
    joltStreamMs: number, joltStepMs: number, groundRecenterMs: number, vehicleCamAudioMs: number,
    threeRenderMs: number, uploadedBufferBytes: number, drawCalls: number, triangles: number, programs: number,
    speedKmh: number, pendingVisualChunks: number, pendingJoltItems: number, missedAheadChunks: number,
    shadowRebaked: boolean, groundRecentered: boolean, chunkBoundaryCrossed: boolean,
    cityUploadedBufferBytes = uploadedBufferBytes, horizonUploadedBufferBytes = 0,
    missedHeroAheadChunks = missedAheadChunks, missedJoltAheadChunks = 0,
    pendingCellQueueChunks = pendingVisualChunks, pendingCityUploadChunks = 0,
    forwardCorridorCoveragePct = 100, activeChunkSlots = 0,
  ): boolean {
    if (!this.active) return false;
    const i = this.count;
    if (i >= BENCH_RING_CAPACITY) return true;
    this.rafDelta[i] = rafDeltaMs;
    this.cpuWork[i] = cpuWorkMs;
    // rafDeltaMs at the start of frame N is the wall-clock duration of frame N-1, so the stall
    // residual must be measured against the previous frame's CPU work (0 for the first sample).
    const prevCpu = i > 0 ? this.cpuWork[i - 1] : 0;
    this.prevCpuWork[i] = prevCpu;
    this.gpuStall[i] = rafDeltaMs > 9.5 && i > 0 ? Math.max(0, rafDeltaMs - prevCpu) : 0;
    this.unaccountedJs[i] = Math.max(0, cpuWorkMs - (blueprintMs + cityBatcherMs + impostorMs + joltStreamMs +
      joltStepMs + groundRecenterMs + vehicleCamAudioMs + threeRenderMs));
    this.blueprint[i] = blueprintMs;
    this.cityBatcher[i] = cityBatcherMs;
    this.impostor[i] = impostorMs;
    this.joltStream[i] = joltStreamMs;
    this.joltStep[i] = joltStepMs;
    this.groundRecenter[i] = groundRecenterMs;
    this.vehicleCamAudio[i] = vehicleCamAudioMs;
    this.render[i] = threeRenderMs;
    this.uploadedBytes[i] = Math.max(0, uploadedBufferBytes);
    this.cityUploadedBytes[i] = Math.max(0, cityUploadedBufferBytes);
    this.horizonUploadedBytes[i] = Math.max(0, horizonUploadedBufferBytes);
    this.drawCalls[i] = Math.max(0, drawCalls);
    this.triangles[i] = Math.max(0, triangles);
    this.programs[i] = Math.max(0, programs);
    this.speeds[i] = speedKmh;
    this.forwardCoverage[i] = Math.max(0, Math.min(100, forwardCorridorCoveragePct));
    this.activeChunkSlots[i] = Math.max(0, activeChunkSlots);
    this.pendingVisual[i] = Math.max(0, pendingVisualChunks);
    this.maxPendingCellQueueChunks = Math.max(this.maxPendingCellQueueChunks, pendingCellQueueChunks);
    this.maxPendingCityUploadChunks = Math.max(this.maxPendingCityUploadChunks, pendingCityUploadChunks);
    if (pendingVisualChunks === 0) {
      this.idleVisualFrameCount += 1;
      this.maxCityUploadedWhenVisualIdle = Math.max(this.maxCityUploadedWhenVisualIdle, cityUploadedBufferBytes);
    }
    this.pendingJolt[i] = Math.max(0, pendingJoltItems);
    this.missedAhead[i] = missedAheadChunks > 0 ? 1 : 0;
    this.missedHeroAhead[i] = missedHeroAheadChunks > 0 ? 1 : 0;
    this.missedJoltAhead[i] = missedJoltAheadChunks > 0 ? 1 : 0;
    this.shadowRebaked[i] = shadowRebaked ? 1 : 0;
    this.groundRecentered[i] = groundRecentered ? 1 : 0;
    if (chunkBoundaryCrossed) this.crossingIndices[this.crossingCount++] = i;
    this.count = i + 1;
    return this.crossingCount >= this.targetCrossings || this.count >= BENCH_RING_CAPACITY;
  }

  buildReport(): IntersectionBenchReport {
    const n = this.count;
    if (n === 0) {
      return {
        timestampIso: new Date().toISOString(), speedTargetKmh: this.speedTargetKmh, crossings: 0, frameCount: 0,
        averageDistanceM: 0, avgFps: 0, onePctLowFps: 0, zeroPointOnePctLowFps: 0, p99FrameMs: 0,
        worstFrameMs: 0, framesOver95Ms: 0, avgCpuWorkMs: 0, avgSpeedKmh: 0, minSpeedKmh: 0,
        maxJoltStreamMs: 0, maxBatcherMs: 0, maxImpostorMs: 0, maxPendingVisualChunks: 0,
        maxPendingCellQueueChunks: 0, maxPendingCityUploadChunks: 0,
        idleVisualFrameCount: 0, maxCityUploadedWhenVisualIdle: 0, maxPendingJoltItems: 0,
        missedAheadChunks: 0, missedHeroAheadChunks: 0, missedJoltAheadChunks: 0,
        minForwardCorridorCoveragePct: 100, meanForwardCorridorCoveragePct: 100, maxActiveChunkSlots: 0,
        missedAheadEvents: [],
        shadowRebakeCount: 0, groundRecenterCount: 0, maxPrograms: 0,
        maxDrawCalls: 0, maxUploadedBufferBytes: 0, maxCityUploadedBufferBytes: 0,
        maxHorizonUploadedBufferBytes: 0, meanHorizonUploadBytesWhenCityIdle: 0,
        worstFrames: [], offsetBreakdown: [],
      };
    }

    const sorted = Array.from(this.rafDelta.subarray(0, n)).sort((a, b) => a - b);
    let sumRaf = 0, sumCpu = 0, sumSpeed = 0, minSpeed = Infinity;
    let framesOver95Ms = 0, maxJoltStreamMs = 0, maxBatcherMs = 0, maxImpostorMs = 0;
    let maxPendingVisualChunks = 0, maxPendingJoltItems = 0, missedAheadChunks = 0;
    let missedHeroAheadChunks = 0, missedJoltAheadChunks = 0;
    let minForwardCorridorCoveragePct = 100, sumForwardCorridorCoveragePct = 0, maxActiveChunkSlots = 0;
    let shadowRebakeCount = 0, groundRecenterCount = 0, maxPrograms = 0, maxDrawCalls = 0, maxUploadedBufferBytes = 0;
    let maxCityUploadedBufferBytes = 0, maxHorizonUploadedBufferBytes = 0;
    let horizonBytesWhenCityIdle = 0, cityIdleFrames = 0;
    for (let i = 0; i < n; i++) {
      const raf = this.rafDelta[i];
      sumRaf += raf;
      sumCpu += this.cpuWork[i];
      sumSpeed += this.speeds[i];
      if (this.speeds[i] < minSpeed) minSpeed = this.speeds[i];
      if (raf > 95) framesOver95Ms++;
      if (this.joltStream[i] > maxJoltStreamMs) maxJoltStreamMs = this.joltStream[i];
      if (this.cityBatcher[i] > maxBatcherMs) maxBatcherMs = this.cityBatcher[i];
      if (this.impostor[i] > maxImpostorMs) maxImpostorMs = this.impostor[i];
      if (this.pendingVisual[i] > maxPendingVisualChunks) maxPendingVisualChunks = this.pendingVisual[i];
      if (this.pendingJolt[i] > maxPendingJoltItems) maxPendingJoltItems = this.pendingJolt[i];
      missedAheadChunks += this.missedAhead[i];
      missedHeroAheadChunks += this.missedHeroAhead[i];
      missedJoltAheadChunks += this.missedJoltAhead[i];
      shadowRebakeCount += this.shadowRebaked[i];
      groundRecenterCount += this.groundRecentered[i];
      if (this.programs[i] > maxPrograms) maxPrograms = this.programs[i];
      if (this.forwardCoverage[i] < minForwardCorridorCoveragePct) minForwardCorridorCoveragePct = this.forwardCoverage[i];
      sumForwardCorridorCoveragePct += this.forwardCoverage[i];
      if (this.activeChunkSlots[i] > maxActiveChunkSlots) maxActiveChunkSlots = this.activeChunkSlots[i];
      if (this.drawCalls[i] > maxDrawCalls) maxDrawCalls = this.drawCalls[i];
      if (this.uploadedBytes[i] > maxUploadedBufferBytes) maxUploadedBufferBytes = this.uploadedBytes[i];
      if (this.cityUploadedBytes[i] > maxCityUploadedBufferBytes) maxCityUploadedBufferBytes = this.cityUploadedBytes[i];
      if (this.horizonUploadedBytes[i] > maxHorizonUploadedBufferBytes) maxHorizonUploadedBufferBytes = this.horizonUploadedBytes[i];
      if (this.cityBatcher[i] === 0 && this.pendingVisual[i] === 0) {
        horizonBytesWhenCityIdle += this.horizonUploadedBytes[i];
        cityIdleFrames++;
      }
    }

    const avgMs = sumRaf / n;
    const p99FrameMs = sorted[Math.min(n - 1, Math.ceil(n * 0.99) - 1)];
    const worstFrameMs = sorted[n - 1];
    const low1Count = Math.max(1, Math.ceil(n * 0.01));
    const low01Count = Math.max(1, Math.ceil(n * 0.001));
    let low1Sum = 0, low01Sum = 0;
    for (let i = 0; i < low1Count; i++) low1Sum += sorted[n - 1 - i];
    for (let i = 0; i < low01Count; i++) low01Sum += sorted[n - 1 - i];

    const offsets = [-1, 0, 1, 2, 3, 4];
    const offsetBreakdown: OffsetBucketStats[] = offsets.map((off) => {
      let c = 0, sRaf = 0, mRaf = 0, sCpu = 0, mCpu = 0, sBatch = 0, sJolt = 0, sRender = 0, rebakes = 0;
      for (let k = 0; k < this.crossingCount; k++) {
        const idx = this.crossingIndices[k] + off;
        if (idx < 0 || idx >= n) continue;
        c++;
        const raf = this.rafDelta[idx], cpu = this.cpuWork[idx];
        sRaf += raf; sCpu += cpu; sBatch += this.cityBatcher[idx]; sJolt += this.joltStream[idx]; sRender += this.render[idx];
        if (raf > mRaf) mRaf = raf;
        if (cpu > mCpu) mCpu = cpu;
        rebakes += this.shadowRebaked[idx];
      }
      return {
        offsetLabel: off >= 0 ? `T+${off}` : `T${off}`, count: c,
        avgRafMs: c > 0 ? sRaf / c : 0, maxRafMs: mRaf, avgCpuMs: c > 0 ? sCpu / c : 0,
        maxCpuMs: mCpu, avgBatcherMs: c > 0 ? sBatch / c : 0, avgJoltStreamMs: c > 0 ? sJolt / c : 0,
        avgRenderMs: c > 0 ? sRender / c : 0, shadowRebakes: rebakes,
      };
    });

    const sortedIndices = Array.from({ length: n }, (_, i) => i).sort((a, b) => this.rafDelta[a] - this.rafDelta[b]);
    const missedAheadEvents: IntersectionBenchReport['missedAheadEvents'] = [];
    for (let frameIndex = 0; frameIndex < n; frameIndex++) {
      if (!this.missedAhead[frameIndex]) continue;
      let closestCrossing = -1;
      let offsetFromCrossing = -1;
      let closestDistance = Infinity;
      for (let k = 0; k < this.crossingCount; k++) {
        const dist = frameIndex - this.crossingIndices[k];
        if (Math.abs(dist) < closestDistance) {
          closestDistance = Math.abs(dist);
          closestCrossing = k + 1;
          offsetFromCrossing = dist;
        }
      }
      missedAheadEvents.push({
        frameIndex,
        crossingIndex: closestCrossing,
        offsetFromCrossing,
        heroMissing: this.missedHeroAhead[frameIndex] > 0,
        joltMissing: this.missedJoltAhead[frameIndex] > 0,
      });
    }
    const worstFrames: WorstBenchFrame[] = [];
    for (let wi = n - 1; wi >= Math.max(0, n - 5); wi--) {
      const frameIndex = sortedIndices[wi];
      let closestCrossing = -1, offsetFromCrossing = -1;
      let closestDistance = Infinity;
      for (let k = 0; k < this.crossingCount; k++) {
        const dist = frameIndex - this.crossingIndices[k];
        if (Math.abs(dist) < closestDistance) {
          closestDistance = Math.abs(dist);
          closestCrossing = k + 1;
          offsetFromCrossing = dist;
        }
      }
      const raf = this.rafDelta[frameIndex];
      const pi = frameIndex - 1;
      const prevFrame: PrevBenchFrame | null = pi < 0 ? null : {
        cpuWorkMs: this.cpuWork[pi], blueprintMs: this.blueprint[pi], cityBatcherMs: this.cityBatcher[pi],
        impostorMs: this.impostor[pi], joltStreamMs: this.joltStream[pi], joltStepMs: this.joltStep[pi],
        groundRecenterMs: this.groundRecenter[pi], vehicleCamAudioMs: this.vehicleCamAudio[pi],
        threeRenderMs: this.render[pi], unaccountedJsMs: this.unaccountedJs[pi],
        uploadedBufferBytes: this.uploadedBytes[pi], shadowRebaked: this.shadowRebaked[pi] !== 0,
        groundRecentered: this.groundRecentered[pi] !== 0, drawCalls: this.drawCalls[pi],
        missedHeroAheadChunks: this.missedHeroAhead[pi], missedJoltAheadChunks: this.missedJoltAhead[pi],
        triangles: this.triangles[pi], programs: this.programs[pi],
      };
      worstFrames.push({
        prevFrame,
        frameIndex, crossingIndex: closestCrossing, offsetFromCrossing, rafDeltaMs: raf, cpuWorkMs: this.cpuWork[frameIndex], prevCpuWorkMs: this.prevCpuWork[frameIndex],
        gpuOrCompositorStallMs: this.gpuStall[frameIndex],
        blueprintMs: this.blueprint[frameIndex], cityBatcherMs: this.cityBatcher[frameIndex], impostorMs: this.impostor[frameIndex],
        joltStreamMs: this.joltStream[frameIndex], joltStepMs: this.joltStep[frameIndex],
        groundRecenterMs: this.groundRecenter[frameIndex], vehicleCamAudioMs: this.vehicleCamAudio[frameIndex],
        threeRenderMs: this.render[frameIndex], unaccountedJsMs: this.unaccountedJs[frameIndex],
        uploadedBufferBytes: this.uploadedBytes[frameIndex], shadowRebaked: this.shadowRebaked[frameIndex] !== 0,
        groundRecentered: this.groundRecentered[frameIndex] !== 0, pendingVisualChunks: this.pendingVisual[frameIndex],
        pendingJoltItems: this.pendingJolt[frameIndex], missedAheadChunks: this.missedAhead[frameIndex],
        missedHeroAheadChunks: this.missedHeroAhead[frameIndex], missedJoltAheadChunks: this.missedJoltAhead[frameIndex],
        drawCalls: this.drawCalls[frameIndex], triangles: this.triangles[frameIndex], programs: this.programs[frameIndex],
      });
    }

    return {
      timestampIso: new Date().toISOString(), speedTargetKmh: this.speedTargetKmh, crossings: this.crossingCount, frameCount: n,
      averageDistanceM: this.crossingCount * this.cellSizeM, avgFps: avgMs > 0 ? 1000 / avgMs : 0,
      onePctLowFps: low1Sum > 0 ? 1000 / (low1Sum / low1Count) : 0,
      zeroPointOnePctLowFps: low01Sum > 0 ? 1000 / (low01Sum / low01Count) : 0,
      p99FrameMs, worstFrameMs, framesOver95Ms, avgCpuWorkMs: sumCpu / n,
      avgSpeedKmh: sumSpeed / n, minSpeedKmh: Number.isFinite(minSpeed) ? minSpeed : 0,
      maxJoltStreamMs, maxBatcherMs, maxImpostorMs, maxPendingVisualChunks, maxPendingJoltItems, missedAheadChunks,
      maxPendingCellQueueChunks: this.maxPendingCellQueueChunks,
      maxPendingCityUploadChunks: this.maxPendingCityUploadChunks,
      idleVisualFrameCount: this.idleVisualFrameCount,
      maxCityUploadedWhenVisualIdle: this.maxCityUploadedWhenVisualIdle,
      missedHeroAheadChunks, missedJoltAheadChunks,
      minForwardCorridorCoveragePct, meanForwardCorridorCoveragePct: sumForwardCorridorCoveragePct / n,
      maxActiveChunkSlots,
      missedAheadEvents,
      shadowRebakeCount, groundRecenterCount, maxPrograms, maxDrawCalls, maxUploadedBufferBytes,
      maxCityUploadedBufferBytes, maxHorizonUploadedBufferBytes,
      meanHorizonUploadBytesWhenCityIdle: cityIdleFrames > 0 ? horizonBytesWhenCityIdle / cityIdleFrames : 0,
      worstFrames, offsetBreakdown,
    };
  }
}
