import { describe, expect, it } from 'vitest';
import { ENGINE_WORKLET_CODE, ENGINE_WORKLET_NAME } from '../src/audio/engineWorklet';

type ParamBag = Record<string, Float32Array>;
interface WorkletInstance {
  port: { postMessage: (msg: unknown) => void; onmessage: unknown };
  process: (inputs: Float32Array[][], outputs: Float32Array[][], parameters: ParamBag) => boolean;
}

function createProcessorClass(): { new (): WorkletInstance; parameterDescriptors: Array<{ name: string; defaultValue: number }> } {
  let registered: unknown = null;
  let registeredName = '';
  const AudioWorkletProcessor = class {
    port = { postMessage: (_: unknown) => {}, onmessage: null };
  };
  const registerProcessor = (name: string, cls: unknown) => {
    registeredName = name;
    registered = cls;
  };
  const fn = new Function('AudioWorkletProcessor', 'registerProcessor', 'sampleRate', ENGINE_WORKLET_CODE);
  fn(AudioWorkletProcessor, registerProcessor, 48000);
  expect(registeredName).toBe(ENGINE_WORKLET_NAME);
  expect(registered).toBeTruthy();
  return registered as { new (): WorkletInstance; parameterDescriptors: Array<{ name: string; defaultValue: number }> };
}

function renderEngine(values: Record<string, number>, blocks = 140): {
  left: Float32Array;
  right: Float32Array;
  rms: number;
  peak: number;
  stereoDiff: number;
  flux: number;
} {
  const Cls = createProcessorClass();
  const proc = new Cls();
  const outL = new Float32Array(blocks * 128);
  const outR = new Float32Array(blocks * 128);
  const params: ParamBag = {};
  for (const desc of Cls.parameterDescriptors) {
    params[desc.name] = new Float32Array([desc.name in values ? values[desc.name] : desc.defaultValue]);
  }
  for (let b = 0; b < blocks; b++) {
    const l = new Float32Array(128);
    const r = new Float32Array(128);
    proc.process([], [[l, r]], params);
    outL.set(l, b * 128);
    outR.set(r, b * 128);
  }
  // Skip 15 warm-up blocks when measuring.
  const start = 15 * 128;
  let sum = 0;
  let peak = 0;
  let diff = 0;
  let sampleDiff = 0;
  let absSum = 0;
  let count = 0;
  for (let i = start; i < outL.length; i++) {
    const l = outL[i];
    const r = outR[i];
    expect(Number.isFinite(l)).toBe(true);
    expect(Number.isFinite(r)).toBe(true);
    sum += l * l + r * r;
    count += 2;
    peak = Math.max(peak, Math.abs(l), Math.abs(r));
    diff += Math.abs(l - r);
    if (i > start) {
      sampleDiff += Math.abs(l - outL[i - 1]);
      absSum += Math.abs(l);
    }
  }
  return {
    left: outL,
    right: outR,
    rms: Math.sqrt(sum / count),
    peak,
    stereoDiff: diff / (outL.length - start),
    flux: sampleDiff / Math.max(1e-9, absSum),
  };
}

describe('Upgraded BMW I6 AudioWorklet engine synthesis', () => {
  it('produces a weighty, audible idle bed and grows with RPM/load without clipping', () => {
    const idle = renderEngine({ rpm: 900, throttle: 0, load: 0, boost: 0, speedKmh: 0 });
    const cruise = renderEngine({ rpm: 3200, throttle: 0.45, load: 0.5, boost: 0.3, speedKmh: 100 });
    const high = renderEngine({ rpm: 6200, throttle: 1, load: 1, boost: 1, speedKmh: 200 });
    // Idle must have presence (not thin/silent), with stereo width from twin-scroll banks.
    expect(idle.rms).toBeGreaterThan(0.025);
    expect(idle.peak).toBeLessThanOrEqual(0.851);
    expect(idle.stereoDiff).toBeGreaterThan(0.001);
    // Load/RPM should clearly lift engine energy and high-frequency content.
    expect(cruise.rms).toBeGreaterThan(idle.rms * 1.15);
    expect(high.rms).toBeGreaterThan(cruise.rms * 1.05);
    expect(high.peak).toBeLessThanOrEqual(0.851);
  });

  it('keeps idle alive with RPM micro-lope rather than a static tone', () => {
    const idle = renderEngine({ rpm: 900, throttle: 0, load: 0, boost: 0, speedKmh: 0 }, 200);
    // Measure block RMS variation during settled idle (physics-driven lope/firing unevenness).
    const blockRms: number[] = [];
    for (let b = 40; b < 190; b++) {
      let sum = 0;
      for (let i = 0; i < 128; i++) {
        const s = idle.left[b * 128 + i];
        sum += s * s;
      }
      blockRms.push(Math.sqrt(sum / 128));
    }
    const min = Math.min(...blockRms);
    const max = Math.max(...blockRms);
    expect(min).toBeGreaterThan(0);
    expect(max / min).toBeGreaterThan(1.08);
  });
});
