import { describe, expect, it } from 'vitest';
import { capPixelRatioToBudget } from '../src/rendering/pixelBudget';

describe('render pixel budget', () => {
  it('keeps wide Retina drawing buffers below 2.5 million pixels', () => {
    const ratio = capPixelRatioToBudget(2419, 1237, 2);
    expect(ratio).toBeCloseTo(0.9139, 3);
    expect(2419 * 1237 * ratio * ratio).toBeLessThanOrEqual(2_500_000);
  });

  it('preserves the existing 1.5 DPR cap at ordinary viewports', () => {
    expect(capPixelRatioToBudget(1280, 720, 1.5)).toBe(1.5);
  });
});
