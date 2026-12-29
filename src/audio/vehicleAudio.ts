import { CITY_CONFIG } from '../config/cityConfig';
import type { DriveTelemetry } from '../physics/joltWorld';
import { ENGINE_WORKLET_CODE, ENGINE_WORKLET_NAME } from './engineWorklet';

export interface VehicleAudioStatus {
  active: boolean;
  muted: boolean;
  squeal: number;
  boost: number;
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
  private blobUrl: string | null = null;
  private initializing = false;
  private disposed = false;
  private driveActive = false;

  readonly status: VehicleAudioStatus = {
    active: false,
    muted: false,
    squeal: 0,
    boost: 0,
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

      node.connect(comp);
      comp.connect(gain);
      gain.connect(ctx.destination);

      this.workletNode = node;
      this.compressor = comp;
      this.masterGain = gain;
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
    pm.get('contactSlipSpeed')?.setValueAtTime(telemetry.contactSlipSpeedPeak, t);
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

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (typeof document !== 'undefined') {
      document.removeEventListener('visibilitychange', this.onVisibilityChange);
    }
    this.workletNode?.disconnect();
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
