import { describe, expect, it } from 'vitest';
import {
  DEFAULT_GRADING_CONFIG,
  blendLutData,
  generateParametricLutData,
  parseCubeLut,
} from '../src/rendering/colorGrading';
import { sanitizeVisualConfigOverride } from '../src/debug/lookDevRig';

describe('3D LUT color grading', () => {
  it('generates valid RGBA Uint8 3D LUT data from parametric grading config', () => {
    const data = generateParametricLutData(DEFAULT_GRADING_CONFIG.presets['crisp-morning'], 8);
    expect(data.length).toBe(8 * 8 * 8 * 4);
    // Alpha channel is always 255.
    expect(data[3]).toBe(255);
    expect(data[data.length - 1]).toBe(255);
    // Near-black stays dark, white stays bright.
    expect(data[0]).toBeLessThan(30);
    expect(data[data.length - 4]).toBeGreaterThan(200);
  });

  it('parses standard .cube 3D LUT text cleanly', () => {
    const cube = [
      'TITLE "Identity2"',
      'LUT_3D_SIZE 2',
      'DOMAIN_MIN 0 0 0',
      'DOMAIN_MAX 1 1 1',
      '0 0 0',
      '1 0 0',
      '0 1 0',
      '1 1 0',
      '0 0 1',
      '1 0 1',
      '0 1 1',
      '1 1 1',
    ].join('\n');
    const parsed = parseCubeLut(cube);
    expect(parsed.title).toBe('Identity2');
    expect(parsed.size).toBe(2);
    expect(parsed.data.length).toBe(2 * 2 * 2 * 4);
    expect(parsed.data[4]).toBe(255); // (1,0,0) R
    expect(parsed.data[5]).toBe(0);   // (1,0,0) G
  });

  it('blends two LUT buffers in-place without allocating', () => {
    const a = new Uint8Array([0, 0, 0, 255, 100, 100, 100, 255]);
    const b = new Uint8Array([200, 100, 50, 255, 200, 200, 200, 255]);
    const out = new Uint8Array(8);
    blendLutData(a, b, 0.5, out);
    expect(Array.from(out)).toEqual([100, 50, 25, 255, 150, 150, 150, 255]);
  });
});

describe('sanitizeVisualConfigOverride', () => {
  it('clamps out-of-range numbers and drops NaN/invalid fields', () => {
    const clean = sanitizeVisualConfigOverride({
      lighting: { exposure: 99, sunIntensity: -5, sunElevation: Number.NaN },
      fog: { fogDensity: 0.5, fogStart: -10 },
      impostors: { impostorLightScale: 10, openGlassArea: 0.001 },
      lut: { enabled: true, intensity: 1.5, saturation: 0.1, gain: [5, -1, 1] },
    });
    expect(clean.lighting).toEqual({ exposure: 4.0, sunIntensity: 0 });
    expect(clean.fog).toEqual({ fogDensity: 0.02, fogStart: 0 });
    expect(clean.impostors).toEqual({ impostorLightScale: 3.0, openGlassArea: 0.05 });
    expect(clean.lut).toEqual({ enabled: true, intensity: 1.0, saturation: 0.5, gain: [1.6, 0.5, 1] });
  });

  it('returns empty object for non-object inputs', () => {
    expect(sanitizeVisualConfigOverride(null)).toEqual({});
    expect(sanitizeVisualConfigOverride('bad')).toEqual({});
  });
});
