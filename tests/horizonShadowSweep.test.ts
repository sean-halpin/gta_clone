import { describe, expect, it } from 'vitest';
import { sweepShadowHeights } from '../src/world/horizonShadowSweep';

describe('horizon shadow height sweep', () => {
  const size = 5;
  const heights = new Float32Array(size * size);
  const shadow = new Float32Array(size * size);
  const pixels = new Uint8Array(size * size);

  it('propagates a tower height downhill at the sun slope and reverses with azimuth', () => {
    heights.fill(0);
    heights[2 * size + 2] = 50;
    heights[2 * size + 1] = 20;
    sweepShadowHeights(heights, shadow, pixels, size, 10, 0.8, 0.6, 0);
    expect(shadow[2 * size + 1]).toBeCloseTo(42.5);
    expect(shadow[2 * size]).toBeCloseTo(35);
    expect(shadow[2 * size + 3]).toBe(0);
    expect(pixels[2 * size + 1]).toBeGreaterThan(0);

    sweepShadowHeights(heights, shadow, pixels, size, 10, -0.8, 0.6, 0);
    expect(shadow[2 * size + 1]).toBe(20);
    expect(shadow[2 * size + 3]).toBeCloseTo(42.5);
  });

  it('follows a diagonal without leaking into the adjacent scanline or using a stale sweep', () => {
    heights.fill(0);
    heights[3 * size + 3] = 45;
    sweepShadowHeights(heights, shadow, pixels, size, 10, 0.6, 0.3, 0.6);
    expect(shadow[2 * size + 2]).toBeCloseTo(40);
    expect(shadow[1 * size + 1]).toBeCloseTo(35);
    expect(shadow[2 * size + 3]).toBe(0);

    heights.fill(0);
    sweepShadowHeights(heights, shadow, pixels, size, 10, 0, 1, 0);
    expect(pixels.every((height) => height === 0)).toBe(true);
  });
});
