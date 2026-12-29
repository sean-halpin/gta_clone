export interface SkyMeasurement {
  cpuMs: number;
  gpuMs?: number;
  gpuAvgMs?: number;
  bakeCount: number;
  lastBakeAgeMs?: number;
}

interface TimerExtension {
  TIME_ELAPSED_EXT: number;
  GPU_DISJOINT_EXT: number;
}

/** One asynchronous sample in flight per pass. Availability is checked before reading it. */
export class SkyTimer {
  readonly measurement: SkyMeasurement = { cpuMs: 0, bakeCount: 0 };
  private readonly ext: TimerExtension | null;
  private readonly query: WebGLQuery | null;
  private pending = false;
  private active = false;
  private start = 0;
  private passCount = 0;
  private lastPassAt = 0;
  private gpuSampleCount = 0;

  constructor(private readonly gl: WebGL2RenderingContext, private readonly sampleEvery = 1) {
    this.ext = gl.getExtension('EXT_disjoint_timer_query_webgl2') as TimerExtension | null;
    this.query = this.ext ? gl.createQuery() : null;
  }

  /** Polls any in-flight GPU query without starting a new pass (keeps infrequent bakes fresh). */
  poll(now = performance.now()): void {
    if (this.lastPassAt > 0) {
      this.measurement.lastBakeAgeMs = Math.max(0, now - this.lastPassAt);
    }
    const { gl, ext, query } = this;
    if (!ext || !query || !this.pending || this.active) return;
    if (!gl.getQueryParameter(query, gl.QUERY_RESULT_AVAILABLE)) return;
    const disjoint = gl.getParameter(ext.GPU_DISJOINT_EXT);
    const ns = gl.getQueryParameter(query, gl.QUERY_RESULT) as number;
    this.pending = false;
    if (!disjoint && Number.isFinite(ns) && ns >= 0) {
      const ms = ns / 1e6;
      this.measurement.gpuMs = ms;
      this.gpuSampleCount += 1;
      if (this.measurement.gpuAvgMs === undefined || this.gpuSampleCount <= 1) {
        this.measurement.gpuAvgMs = ms;
      } else {
        this.measurement.gpuAvgMs += (ms - this.measurement.gpuAvgMs) * 0.25;
      }
    }
  }

  begin(): void {
    const now = performance.now();
    this.start = now;
    this.poll(now);
    const { gl, ext, query } = this;
    if (!ext || !query || this.active) return;
    if (!this.pending && this.passCount++ % this.sampleEvery === 0) {
      gl.beginQuery(ext.TIME_ELAPSED_EXT, query);
      this.active = true;
    }
  }

  end(): void {
    const now = performance.now();
    this.measurement.cpuMs = Math.max(0, now - this.start);
    this.measurement.bakeCount += 1;
    this.lastPassAt = now;
    this.measurement.lastBakeAgeMs = 0;
    if (this.active && this.ext) {
      this.gl.endQuery(this.ext.TIME_ELAPSED_EXT);
      this.pending = true;
      this.active = false;
    }
  }

  dispose(): void {
    if (this.query) this.gl.deleteQuery(this.query);
  }
}
