export interface SkyMeasurement {
  cpuMs: number;
  gpuMs?: number;
}

interface TimerExtension {
  TIME_ELAPSED_EXT: number;
  GPU_DISJOINT_EXT: number;
}

/** One asynchronous sample in flight per pass. Availability is checked before reading it. */
export class SkyTimer {
  readonly measurement: SkyMeasurement = { cpuMs: 0 };
  private readonly ext: TimerExtension | null;
  private readonly query: WebGLQuery | null;
  private pending = false;
  private active = false;
  private start = 0;
  private passCount = 0;

  constructor(private readonly gl: WebGL2RenderingContext, private readonly sampleEvery = 1) {
    this.ext = gl.getExtension('EXT_disjoint_timer_query_webgl2') as TimerExtension | null;
    this.query = this.ext ? gl.createQuery() : null;
  }

  begin(): void {
    this.start = performance.now();
    const { gl, ext, query } = this;
    if (!ext || !query) return;
    if (this.pending && gl.getQueryParameter(query, gl.QUERY_RESULT_AVAILABLE)) {
      if (!gl.getParameter(ext.GPU_DISJOINT_EXT)) {
        this.measurement.gpuMs = gl.getQueryParameter(query, gl.QUERY_RESULT) / 1e6;
      }
      this.pending = false;
    }
    if (!this.pending && this.passCount++ % this.sampleEvery === 0) {
      gl.beginQuery(ext.TIME_ELAPSED_EXT, query);
      this.active = true;
    }
  }

  end(): void {
    this.measurement.cpuMs = performance.now() - this.start;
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
