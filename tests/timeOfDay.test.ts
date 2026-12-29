import { describe, expect, it } from 'vitest';
import { NIGHT_PRESET, serializeCityConfig } from '../src/config/cityConfig';
import { analyzeLuminancePixels, computeBalanceTargets } from '../src/debug/autoBalancer';
import { applyTimeOfDay, evaluateTimeOfDay } from '../src/lighting/timeOfDayRig';

describe('timeOfDayRig', () => {
  it('anchors 21:00 and 00:00 to the verified NIGHT_PRESET', () => {
    const night = evaluateTimeOfDay(21.0);
    expect(night.sunElevation).toBe(NIGHT_PRESET.lighting.sunElevation);
    expect(night.sunColor).toBe(NIGHT_PRESET.lighting.sunColor);
    expect(night.ambientIntensity).toBe(NIGHT_PRESET.lighting.ambientIntensity);
    expect(night.hemiIntensity).toBe(NIGHT_PRESET.lighting.hemiIntensity);
    expect(night.exposure).toBe(NIGHT_PRESET.lighting.exposure);

    const midnight = evaluateTimeOfDay(0.0);
    expect(midnight.ambientIntensity).toBe(NIGHT_PRESET.lighting.ambientIntensity);
  });

  it('smoothly interpolates between midday and night and wraps across 24h', () => {
    const noon = evaluateTimeOfDay(12.0);
    const blueHour = evaluateTimeOfDay(19.25);
    expect(noon.litRatioUpper).toBeLessThan(blueHour.litRatioUpper);
    expect(noon.ambientIntensity).toBeLessThan(blueHour.ambientIntensity);

    const wrapped = evaluateTimeOfDay(24.0);
    expect(wrapped.hour).toBe(0);
    expect(wrapped.sunElevation).toBe(evaluateTimeOfDay(0.0).sunElevation);

    applyTimeOfDay(10.5);
    const parsed = JSON.parse(serializeCityConfig());
    expect(parsed.lighting.timeOfDay).toBe(10.5);
    expect(parsed.lighting.autoCycleSpeed).toBe(0);
  });
});

describe('autoBalancer', () => {
  it('detects crushed black frames and blown-out white frames via luminance histogram', () => {
    const dark = new Uint8ClampedArray([5, 5, 5, 255, 10, 10, 10, 255]);
    const darkStats = analyzeLuminancePixels(dark);
    expect(darkStats.p10Luminance).toBeLessThan(0.05);
    expect(darkStats.clippedRatio).toBe(0);

    const bright = new Uint8ClampedArray([255, 255, 255, 255, 250, 250, 250, 255]);
    const brightStats = analyzeLuminancePixels(bright);
    expect(brightStats.meanLuminance).toBeGreaterThan(0.96);
    expect(brightStats.clippedRatio).toBe(1);

    const nightTargets = computeBalanceTargets(true);
    const dayTargets = computeBalanceTargets(false);
    expect(nightTargets.targetShadowFloor).toBe(0.06);
    expect(dayTargets.targetShadowFloor).toBe(0.18);
  });
});
