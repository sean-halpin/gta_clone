import { CITY_CONFIG } from '../config/cityConfig';
import type { DriveTelemetry } from '../physics/joltWorld';
import { ENGINE_WORKLET_CODE, ENGINE_WORKLET_NAME } from './engineWorklet';
import { renderCarCrash, renderGlassSmash, renderMetalClang, type StereoRender } from './impactSynthesis';

export interface VehicleAudioStatus {
  active: boolean;
  muted: boolean;
  squeal: number;
  boost: number;
  impactsPlayed: number;
  glassSmashesPlayed: number;
}

/**
 * Main-thread lifecycle & parameter bridge for the BMW I6 AudioWorklet.
 * Autoplay-safe, zero per-frame allocations, suspends cleanly on tab blur.
 */
export class VehicleAudioEngine {
  private ctx: AudioContext | null = null;
  private workletNode: AudioWorkletNode | null = null;
  private masterGain: GainNode | null = null;
  private compressor: DynamicsCompressorNode | null = null;
  private engineDuckGain: GainNode | null = null;
  private blobUrl: string | null = null;
  private initializing = false;
  private disposed = false;
  private driveActive = false;
  private crashBuffers: AudioBuffer[] = [];
  private lightCrashBuffers: AudioBuffer[] = [];
  private glassBuffers: AudioBuffer[] = [];
  private clangBuffers: AudioBuffer[] = [];
  private lastCrashVariant = -1;
  private lastLightCrashVariant = -1;
  private lastGlassVariant = -1;
  private lastClangVariant = -1;
  private activeSfxVoices = 0;
  private sfxRandomState = 0x13579bdf;

  readonly status: VehicleAudioStatus = {
    active: false,
    muted: false,
    squeal: 0,
    boost: 0,
    impactsPlayed: 0,
    glassSmashesPlayed: 0,
  };

  private readonly onVisibilityChange = () => {
    if (!this.ctx) return;
    if (document.hidden || !this.driveActive || CITY_CONFIG.audio.muted) {
      void this.ctx.suspend();
    } else if (this.ctx.state === 'suspended') {
      void this.ctx.resume();
    }
  };

  constructor() {
    if (typeof document !== 'undefined') {
      document.addEventListener('visibilitychange', this.onVisibilityChange);
    }
  }

  /** Lazily initializes AudioContext + AudioWorklet on a user gesture (safe to call repeatedly). */
  async ensureStarted(): Promise<void> {
    if (this.disposed || this.initializing) return;
    if (this.ctx) {
      if (this.ctx.state === 'suspended' && this.driveActive && !CITY_CONFIG.audio.muted && !document.hidden) {
        await this.ctx.resume();
      }
      return;
    }
    if (typeof AudioContext === 'undefined' || typeof AudioWorkletNode === 'undefined') return;

    this.initializing = true;
    try {
      const ctx = new AudioContext({ latencyHint: 'interactive' });
      this.ctx = ctx;
      const blob = new Blob([ENGINE_WORKLET_CODE], { type: 'application/javascript' });
      this.blobUrl = URL.createObjectURL(blob);
      await ctx.audioWorklet.addModule(this.blobUrl);
      if (this.disposed) {
        await ctx.close();
        return;
      }

      const node = new AudioWorkletNode(ctx, ENGINE_WORKLET_NAME, {
        numberOfInputs: 0,
        numberOfOutputs: 1,
        outputChannelCount: [2],
      });
      node.port.onmessage = (e: MessageEvent<{ squeal: number; boost: number }>) => {
        this.status.squeal = e.data.squeal;
        this.status.boost = e.data.boost;
      };

      const comp = ctx.createDynamicsCompressor();
      comp.threshold.value = -10;
      comp.knee.value = 14;
      comp.ratio.value = 4.5;
      comp.attack.value = 0.004;
      comp.release.value = 0.14;

      const gain = ctx.createGain();
      gain.gain.value = CITY_CONFIG.audio.muted ? 0 : CITY_CONFIG.audio.masterVolume;

      // Dedicated engine bus gain lets crash/glass transients briefly duck the drivetrain
      // (~-6dB hold + fast recovery) for AAA impact clarity without clipping the master.
      const duck = ctx.createGain();
      duck.gain.value = 1;

      node.connect(duck);
      duck.connect(comp);
      comp.connect(gain);
      gain.connect(ctx.destination);

      this.workletNode = node;
      this.compressor = comp;
      this.engineDuckGain = duck;
      this.masterGain = gain;
      void this.buildImpactBuffersAsync(ctx);
      this.status.active = true;

      if (!this.driveActive || CITY_CONFIG.audio.muted || document.hidden) {
        await ctx.suspend();
      } else if (ctx.state === 'suspended') {
        await ctx.resume();
      }
    } catch {
      this.status.active = false;
    } finally {
      this.initializing = false;
    }
  }

  setDriveActive(active: boolean): void {
    this.driveActive = active;
    this.syncMuteState();
  }

  syncMuteState(): void {
    const cfg = CITY_CONFIG.audio;
    this.status.muted = cfg.muted;
    if (this.masterGain && this.ctx) {
      const target = cfg.muted || !this.driveActive ? 0 : cfg.masterVolume;
      this.masterGain.gain.setTargetAtTime(target, this.ctx.currentTime, 0.02);
    }
    if (!this.ctx) return;
    if (!this.driveActive || cfg.muted || document.hidden) {
      if (this.ctx.state === 'running') void this.ctx.suspend();
    } else if (this.ctx.state === 'suspended') {
      void this.ctx.resume();
    }
  }

  /** Pushes latest Jolt telemetry to AudioWorklet k-rate AudioParams (zero allocations). */
  update(telemetry: DriveTelemetry | null, active: boolean): void {
    if (active !== this.driveActive) {
      this.setDriveActive(active);
    }
    if (!active || !telemetry || !this.workletNode || !this.ctx || CITY_CONFIG.audio.muted) return;
    const t = this.ctx.currentTime;
    const pm = this.workletNode.parameters;
    const cfg = CITY_CONFIG.audio;

    pm.get('rpm')?.setValueAtTime(telemetry.rpm, t);
    pm.get('throttle')?.setValueAtTime(telemetry.throttle, t);
    pm.get('load')?.setValueAtTime(telemetry.load, t);
    pm.get('boost')?.setValueAtTime(telemetry.boost, t);
    pm.get('shiftCut')?.setValueAtTime(telemetry.shiftCut, t);
    pm.get('shiftBark')?.setValueAtTime(telemetry.shiftBark, t);
    pm.get('brakePressure')?.setValueAtTime(telemetry.brakePressure, t);
    pm.get('absActive')?.setValueAtTime(telemetry.absActive ? 1 : 0, t);
    pm.get('speedKmh')?.setValueAtTime(telemetry.speedKmh, t);
    pm.get('slipLat')?.setValueAtTime(telemetry.slipLat, t);
    pm.get('slipLong')?.setValueAtTime(telemetry.slipLong, t);
    pm.get('skidIntensity')?.setValueAtTime(telemetry.skidIntensityPeak, t);
    const safeContactSlip = Number.isFinite(telemetry.contactSlipSpeedPeak)
      ? Math.max(0, Math.min(40, telemetry.contactSlipSpeedPeak))
      : 0;
    pm.get('contactSlipSpeed')?.setValueAtTime(safeContactSlip, t);
    pm.get('wheelLoad')?.setValueAtTime(telemetry.wheelLoad, t);
    pm.get('bumpImpulse')?.setValueAtTime(telemetry.bumpImpulse, t);
    pm.get('hornActive')?.setValueAtTime(telemetry.hornActive ? 1 : 0, t);
    pm.get('canyonFactor')?.setValueAtTime(telemetry.canyonFactor, t);

    pm.get('engineMix')?.setValueAtTime(cfg.engineMix, t);
    pm.get('exhaustMix')?.setValueAtTime(cfg.exhaustMix, t);
    pm.get('turboMix')?.setValueAtTime(cfg.turboMix, t);
    pm.get('tyreMix')?.setValueAtTime(cfg.tyreMix, t);
    pm.get('brakeMix')?.setValueAtTime(cfg.brakeMix, t);
    pm.get('canyonMix')?.setValueAtTime(cfg.canyonMix, t);
  }

  private async buildImpactBuffersAsync(ctx: AudioContext): Promise<void> {
    const toBuffer = (r: StereoRender): AudioBuffer => {
      const buf = ctx.createBuffer(2, r.left.length, r.sampleRate);
      buf.copyToChannel(new Float32Array(r.left), 0);
      buf.copyToChannel(new Float32Array(r.right), 1);
      return buf;
    };
    // Render one variant per macrotask so startup never blocks the render loop for the full bank.
    const yieldMain = () => new Promise<void>((resolve) => setTimeout(resolve, 0));
    try {
      // Priority warm-up: one heavy crash, one light body tap and one glass smash first so
      // the first collision/glass break is covered even if the user crashes immediately.
      if (this.disposed || this.ctx !== ctx) return;
      this.crashBuffers.push(toBuffer(renderCarCrash(101, ctx.sampleRate, 0.92, 0.92)));
      await yieldMain();
      if (this.disposed || this.ctx !== ctx) return;
      this.glassBuffers.push(toBuffer(renderGlassSmash(211, ctx.sampleRate, 0.94)));
      await yieldMain();
      if (this.disposed || this.ctx !== ctx) return;
      this.lightCrashBuffers.push(toBuffer(renderCarCrash(401, ctx.sampleRate, 0.68, 0.42)));
      await yieldMain();
      for (let i = 1; i < 6; i++) {
        if (this.disposed || this.ctx !== ctx) return;
        this.crashBuffers.push(toBuffer(renderCarCrash(101 + i * 37, ctx.sampleRate, 0.92 + i * 0.05, 0.92 + i * 0.075)));
        await yieldMain();
      }
      for (let i = 1; i < 4; i++) {
        if (this.disposed || this.ctx !== ctx) return;
        this.lightCrashBuffers.push(toBuffer(renderCarCrash(401 + i * 43, ctx.sampleRate, 0.68 + i * 0.06, 0.42 + i * 0.055)));
        await yieldMain();
      }
      for (let i = 1; i < 5; i++) {
        if (this.disposed || this.ctx !== ctx) return;
        this.glassBuffers.push(toBuffer(renderGlassSmash(211 + i * 53, ctx.sampleRate, 0.94 + i * 0.03)));
        await yieldMain();
      }
      for (let i = 0; i < 3; i++) {
        if (this.disposed || this.ctx !== ctx) return;
        this.clangBuffers.push(toBuffer(renderMetalClang(307 + i * 41, ctx.sampleRate)));
        await yieldMain();
      }
    } catch {
      this.crashBuffers = [];
      this.lightCrashBuffers = [];
      this.glassBuffers = [];
      this.clangBuffers = [];
    }
  }

  private nextSfxRandom(): number {
    this.sfxRandomState = (Math.imul(this.sfxRandomState, 1664525) + 1013904223) >>> 0;
    return this.sfxRandomState / 0xffffffff;
  }

  private pickVariant(count: number, last: number): number {
    if (count <= 1) return 0;
    const start = Math.floor(this.nextSfxRandom() * count);
    let idx = start;
    if (idx === last) idx = (idx + 1 + Math.floor(this.nextSfxRandom() * (count - 1))) % count;
    return idx;
  }

  /** Brief sidechain-style engine duck so crash/glass transients punch through clearly. */
  private duckEngine(targetGain: number, holdSeconds: number): void {
    const ctx = this.ctx;
    const duck = this.engineDuckGain;
    if (!ctx || !duck) return;
    try {
      const now = ctx.currentTime;
      const g = duck.gain;
      g.cancelScheduledValues(now);
      g.setTargetAtTime(Math.max(0.2, Math.min(1, targetGain)), now, 0.008);
      g.setTargetAtTime(1.0, now + Math.max(0.02, holdSeconds), 0.10);
    } catch {
      // Ignore automation errors after context teardown.
    }
  }

  private triggerSfxBuffer(
    buffer: AudioBuffer,
    gainValue: number,
    playbackRate: number,
    pan: number,
    distanceMeters = 0,
  ): boolean {
    const ctx = this.ctx;
    const dest = this.compressor;
    if (!ctx || !dest || this.activeSfxVoices >= 14) return false;
    const now = ctx.currentTime;
    try {
      const src = ctx.createBufferSource();
      src.buffer = buffer;
      src.playbackRate.value = playbackRate;
      const gain = ctx.createGain();
      gain.gain.value = Math.max(0.0001, gainValue);
      let tail: AudioNode = src;
      // Air absorption for distant impacts (cheap low-pass, no effect up close).
      const cutoff = 19000 - Math.min(15000, distanceMeters * 210);
      if (cutoff < 16000 && typeof ctx.createBiquadFilter === 'function') {
        const lp = ctx.createBiquadFilter();
        lp.type = 'lowpass';
        lp.frequency.value = Math.max(1400, cutoff);
        lp.Q.value = 0.5;
        src.connect(lp);
        tail = lp;
      }
      const panner = typeof ctx.createStereoPanner === 'function' ? ctx.createStereoPanner() : null;
      if (panner) {
        panner.pan.value = Math.max(-1, Math.min(1, pan));
        tail.connect(gain);
        gain.connect(panner);
        panner.connect(dest);
      } else {
        tail.connect(gain);
        gain.connect(dest);
      }
      this.activeSfxVoices += 1;
      src.onended = () => {
        this.activeSfxVoices = Math.max(0, this.activeSfxVoices - 1);
        try {
          src.disconnect();
          gain.disconnect();
          panner?.disconnect();
        } catch {
          // Ignore disconnect errors after context teardown.
        }
      };
      src.start(now);
      return true;
    } catch {
      return false;
    }
  }

  /**
   * AAA layered procedural car-crash / metal-impact one-shot.
   * Kind 'parkedCar' plays the multi-layer car crash bank; lampPost/hydrant use modal metal clangs.
   */
  playImpact(
    kind: 'parkedCar' | 'lampPost' | 'hydrant' | 'trafficSignal' | 'trashBin' | 'parkBench' | 'parkLamp',
    intensity: number,
    pan = 0,
    distanceMeters = 0,
  ): void {
    const ctx = this.ctx;
    if (!ctx || CITY_CONFIG.audio.muted || !this.driveActive || ctx.state !== 'running') return;
    if (!Number.isFinite(intensity) || intensity <= 0) return;
    const cfg = CITY_CONFIG.audio;
    const clamped = Math.max(0.05, Math.min(1, intensity));
    const distAtten = 1 / (1 + Math.max(0, distanceMeters) / 26);
    const jitterRate = 0.965 + this.nextSfxRandom() * 0.07;
    if (kind === 'parkedCar') {
      const isLight = clamped < 0.36;
      const bank = isLight ? this.lightCrashBuffers : this.crashBuffers;
      if (bank.length === 0) return;
      const idx = isLight
        ? this.pickVariant(bank.length, this.lastLightCrashVariant)
        : this.pickVariant(bank.length, this.lastCrashVariant);
      if (isLight) this.lastLightCrashVariant = idx;
      else this.lastCrashVariant = idx;
      // Light taps keep a tighter, brighter body-hit character; heavy crashes pitch down and open up.
      const rate = isLight
        ? 1.04 + this.nextSfxRandom() * 0.075
        : 0.945 + this.nextSfxRandom() * 0.065;
      const gain = Math.pow(clamped, 0.68) * (cfg.impactMix ?? 1) * (isLight ? 0.94 : 1.12) * distAtten;
      this.duckEngine(isLight ? 0.72 : 0.48, isLight ? 0.07 : 0.15);
      if (this.triggerSfxBuffer(bank[idx], gain, rate, pan, distanceMeters)) {
        this.status.impactsPlayed += 1;
      }
    } else {
      if (this.clangBuffers.length === 0) return;
      const idx = this.pickVariant(this.clangBuffers.length, this.lastClangVariant);
      this.lastClangVariant = idx;
      const kindPitch =
        kind === 'hydrant'
          ? 1.22
          : kind === 'trashBin'
            ? 1.38
            : kind === 'parkLamp'
              ? 1.06
              : kind === 'trafficSignal'
                ? 0.84
                : kind === 'parkBench'
                  ? 0.78
                  : 0.92;
      const kindGain = kind === 'trashBin' ? 0.62 : kind === 'parkBench' ? 0.70 : 0.80;
      const gain = Math.pow(clamped, 0.7) * (cfg.impactMix ?? 1) * kindGain * distAtten;
      const rate = jitterRate * kindPitch;
      this.duckEngine(kind === 'trashBin' ? 0.88 : 0.76, 0.05);
      if (this.triggerSfxBuffer(this.clangBuffers[idx], gain, rate, pan, distanceMeters)) {
        this.status.impactsPlayed += 1;
      }
    }
  }

  /**
   * Car-window glass smash one-shot: sharp crack/snap + pop thump + fracture modes + stereo shard scatter.
   * Pan/distance derive from the smashed pane's world position relative to the camera.
   */
  playGlassSmash(intensity = 1, pan = 0, distanceMeters = 0): void {
    const ctx = this.ctx;
    if (!ctx || CITY_CONFIG.audio.muted || !this.driveActive || ctx.state !== 'running') return;
    if (this.glassBuffers.length === 0) return;
    const cfg = CITY_CONFIG.audio;
    const clamped = Math.max(0.05, Math.min(1, Number.isFinite(intensity) ? intensity : 1));
    const distAtten = 1 / (1 + Math.max(0, distanceMeters) / 22);
    const idx = this.pickVariant(this.glassBuffers.length, this.lastGlassVariant);
    this.lastGlassVariant = idx;
    const rate = 0.955 + this.nextSfxRandom() * 0.09;
    const gain = Math.pow(clamped, 0.75) * (cfg.glassMix ?? 0.95) * 0.92 * distAtten;
    this.duckEngine(0.70, 0.08);
    if (this.triggerSfxBuffer(this.glassBuffers[idx], gain, rate, pan, distanceMeters)) {
      this.status.glassSmashesPlayed += 1;
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', this.onVisibilityChange);
    }
    this.crashBuffers = [];
    this.lightCrashBuffers = [];
    this.glassBuffers = [];
    this.clangBuffers = [];
    this.workletNode?.disconnect();
    this.engineDuckGain?.disconnect();
    this.compressor?.disconnect();
    this.masterGain?.disconnect();
    if (this.blobUrl) {
      URL.revokeObjectURL(this.blobUrl);
      this.blobUrl = null;
    }
    if (this.ctx) {
      void this.ctx.close();
      this.ctx = null;
    }
    this.status.active = false;
  }
}
