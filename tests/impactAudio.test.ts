import { describe, expect, it } from 'vitest';
import {
  buildImpactVariantBank,
  renderCarCrash,
  renderGlassSmash,
  renderMetalClang,
  type StereoRender,
} from '../src/audio/impactSynthesis';
import { VehicleAudioEngine } from '../src/audio/vehicleAudio';

function peakOf(r: StereoRender): number {
  let peak = 0;
  for (let i = 0; i < r.left.length; i++) {
    peak = Math.max(peak, Math.abs(r.left[i]), Math.abs(r.right[i]));
  }
  return peak;
}

function rmsOf(r: StereoRender, fromSec = 0, toSec = Infinity, sr = r.sampleRate): number {
  const a = Math.max(0, Math.floor(fromSec * sr));
  const b = Math.min(r.left.length, Math.floor(toSec * sr));
  let sum = 0;
  let n = 0;
  for (let i = a; i < b; i++) {
    sum += r.left[i] * r.left[i] + r.right[i] * r.right[i];
    n += 2;
  }
  return n > 0 ? Math.sqrt(sum / n) : 0;
}

function spectralFluxProxy(r: StereoRender): number {
  // Average sample-to-sample change normalized by RMS: higher for bright/glass content.
  let diff = 0;
  let sum = 0;
  for (let i = 1; i < r.left.length; i++) {
    diff += Math.abs(r.left[i] - r.left[i - 1]);
    sum += Math.abs(r.left[i]);
  }
  return diff / Math.max(1e-9, sum);
}

function stereoWidth(r: StereoRender): number {
  let d = 0;
  for (let i = 0; i < r.left.length; i++) d += Math.abs(r.left[i] - r.right[i]);
  return d / r.left.length;
}

describe('Procedural AAA impact & glass synthesis', () => {
  it('renders deterministic, stereo, peak-safe, click-free crash buffers with body and rattle tails', () => {
    const a = renderCarCrash(101, 24000, 1);
    const b = renderCarCrash(101, 24000, 1);
    expect(a.left.length).toBe(b.left.length);
    expect(a.left).toEqual(b.left);
    expect(a.right).toEqual(b.right);
    expect(a.left.length).toBeGreaterThan(24000 * 1.2);

    const peak = peakOf(a);
    expect(peak).toBeGreaterThan(0.55);
    expect(peak).toBeLessThanOrEqual(0.941);
    expect(Number.isFinite(peak)).toBe(true);
    expect(Math.abs(a.left[0])).toBeLessThan(0.01);
    expect(Math.abs(a.left[a.left.length - 1])).toBeLessThan(0.01);
    expect(stereoWidth(a)).toBeGreaterThan(1e-4);
    // Body transient then delayed settling rattle tail.
    expect(rmsOf(a, 0, 0.12)).toBeGreaterThan(rmsOf(a, 0.35, 0.6));
    expect(rmsOf(a, 0.25, 0.85)).toBeGreaterThan(1e-4);

    const other = renderCarCrash(202, 24000, 1);
    expect(other.left.length).toBeGreaterThan(24000 * 1.2);
    let diff = 0;
    const shared = Math.min(a.left.length, other.left.length);
    for (let i = 0; i < shared; i += 17) diff += Math.abs(a.left[i] - other.left[i]);
    expect(diff).toBeGreaterThan(0.1);
  });

  it('renders glass smashes brighter than car crashes with a tight transient and long shard scatter', () => {
    const glass = renderGlassSmash(211, 24000, 1);
    const crash = renderCarCrash(101, 24000, 1);
    const peak = peakOf(glass);
    expect(peak).toBeGreaterThan(0.5);
    expect(peak).toBeLessThanOrEqual(0.901);
    expect(Math.abs(glass.left[0])).toBeLessThan(0.01);
    expect(Math.abs(glass.left[glass.left.length - 1])).toBeLessThan(0.01);
    expect(stereoWidth(glass)).toBeGreaterThan(1e-4);
    // Glass transient energy is sharp, shard scatter persists, and spectral content is much brighter.
    expect(rmsOf(glass, 0, 0.05)).toBeGreaterThan(rmsOf(glass, 0.35, 0.55) * 1.5);
    expect(rmsOf(glass, 0.25, 0.8)).toBeGreaterThan(1e-4);
    expect(spectralFluxProxy(glass)).toBeGreaterThan(spectralFluxProxy(crash) * 1.25);
  });

  it('renders metal clangs and builds complete variant banks without clipping', () => {
    const clang = renderMetalClang(307, 24000);
    expect(peakOf(clang)).toBeGreaterThan(0.4);
    expect(peakOf(clang)).toBeLessThanOrEqual(0.901);
    expect(rmsOf(clang, 0.02, 0.25)).toBeGreaterThan(1e-4);

    const bank = buildImpactVariantBank(16000);
    expect(bank.crashes.length).toBe(6);
    expect(bank.lightCrashes.length).toBe(4);
    expect(bank.glass.length).toBe(5);
    expect(bank.clangs.length).toBe(3);
    for (const r of [...bank.crashes, ...bank.lightCrashes, ...bank.glass, ...bank.clangs]) {
      expect(r.left.length).toBeGreaterThan(1000);
      expect(r.left.length).toBe(r.right.length);
      expect(peakOf(r)).toBeLessThanOrEqual(0.941);
      expect(Number.isFinite(r.left[0])).toBe(true);
    }
  });

  it('separates light body taps from severe structural crashes with longer/deeper tails', () => {
    const light = renderCarCrash(401, 24000, 0.7, 0.45);
    const heavy = renderCarCrash(101, 24000, 1.05, 1.25);
    expect(light.left.length).toBeLessThan(heavy.left.length * 0.8);
    expect(heavy.left.length).toBeGreaterThan(24000 * 1.6);
    // Heavy crash keeps more low-end body weight and a longer, denser rattle tail.
    expect(rmsOf(heavy, 0.0, 0.25)).toBeGreaterThan(rmsOf(light, 0.0, 0.25));
    expect(rmsOf(heavy, 1.05, 1.5)).toBeGreaterThan(1e-4);
    expect(rmsOf(heavy, 0.45, 1.0)).toBeGreaterThan(rmsOf(light, 0.45, 1.0) * 0.85);
    expect(peakOf(light)).toBeLessThanOrEqual(0.941);
    expect(peakOf(heavy)).toBeLessThanOrEqual(0.941);
  });

  it('VehicleAudioEngine impact/glass triggers are safe no-ops before AudioContext startup', () => {
    const audio = new VehicleAudioEngine();
    expect(() => audio.playImpact('parkedCar', 0.9)).not.toThrow();
    expect(() => audio.playImpact('lampPost', 0.5)).not.toThrow();
    expect(() => audio.playGlassSmash(0.8, 0.3, 12)).not.toThrow();
    expect(audio.status.impactsPlayed).toBe(0);
    expect(audio.status.glassSmashesPlayed).toBe(0);
    audio.dispose();
  });
});
