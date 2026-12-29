import { describe, expect, it, vi } from 'vitest';
import {
  CITY_CONFIG,
  MOOD_PRESETS,
  applyMoodPreset,
  createDefaultCityConfig,
  notifyCityConfigChange,
  resetCityConfig,
  serializeCityConfig,
  subscribeCityConfig,
} from '../src/config/cityConfig';

describe('CITY_CONFIG', () => {
  it('provides all 7 expected config sections with sensible defaults', () => {
    const defaults = createDefaultCityConfig();
    expect(defaults.crowns.enabled).toBe(true);
    expect(defaults.crowns.spireMinFloors).toBe(28);
    expect(defaults.crowns.spireProbability).toBe(0.15);
    expect(defaults.interiors.roomDepth).toBe(1.6);
    expect(defaults.interiors.litRatioStorefront).toBe(0.85);
    expect(defaults.fogSync.fogColor).toBe('#87b8de');
    expect(defaults.lighting.shadowAutoUpdate).toBe(false);
    expect(defaults.materials.bakedVertexAO).toBe(true);
    expect(defaults.streetscape.sidewalkHeight).toBe(0.15);
    expect(defaults.diagnostics.unifiedCorners).toBe(true);
    expect(defaults.bloom.threshold).toBeGreaterThanOrEqual(0.85);
  });

  it('serializes cleanly to formatted JSON and notifies subscribers on change', () => {
    const listener = vi.fn();
    const unsub = subscribeCityConfig(listener);

    CITY_CONFIG.lighting.sunIntensity = 3.2;
    notifyCityConfigChange('lighting', 'sunIntensity', false);
    expect(listener).toHaveBeenCalledWith('lighting', 'sunIntensity', false);

    const json = serializeCityConfig();
    const parsed = JSON.parse(json);
    expect(parsed.lighting.sunIntensity).toBe(3.2);

    resetCityConfig();
    expect(CITY_CONFIG.lighting.sunIntensity).toBe(2.5);
    unsub();
  });

  it('applies all four mood presets cleanly and serializes them via Dump JSON', () => {
    expect(MOOD_PRESETS.map((p) => p.id)).toEqual([
      'crisp-morning',
      'golden-hour',
      'dusk-night',
      'overcast-rainy',
    ]);

    applyMoodPreset('dusk-night');
    expect(CITY_CONFIG.lighting.sunIntensity).toBe(0.45);
    expect(CITY_CONFIG.lighting.hemiIntensity).toBe(0.5);
    expect(CITY_CONFIG.lighting.hemiGroundColor).toBe('#52351a');
    expect(CITY_CONFIG.lighting.envMapIntensity).toBe(0.3);
    expect(CITY_CONFIG.interiors.litRatioUpper).toBe(0.75);
    expect(CITY_CONFIG.interiors.litRatioStorefront).toBe(0.95);
    expect(CITY_CONFIG.interiors.fresnelReflection).toBe(0.18);
    expect(CITY_CONFIG.bloom.strength).toBe(0.55);

    const parsed = JSON.parse(serializeCityConfig());
    expect(parsed.lighting.sunColor).toBe('#6d96d9');

    applyMoodPreset('overcast-rainy');
    expect(CITY_CONFIG.ultraRealism.asphaltWetness).toBe(0.85);

    resetCityConfig();
  });
});
