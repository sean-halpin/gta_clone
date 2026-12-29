import { describe, expect, it, vi } from 'vitest';
import {
  CITY_CONFIG,
  MOOD_PRESETS,
  applyMoodPreset,
  createDefaultCityConfig,
  loadCityConfigFromJson,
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
    expect(CITY_CONFIG.lighting.sunIntensity).toBe(0.55);
    expect(CITY_CONFIG.lighting.hemiIntensity).toBe(0.65);
    expect(CITY_CONFIG.lighting.hemiGroundColor).toBe('#5e3d1e');
    expect(CITY_CONFIG.lighting.ambientIntensity).toBe(0.28);
    expect(CITY_CONFIG.lighting.ambientColor).toBe('#364f78');
    expect(CITY_CONFIG.lighting.envMapIntensity).toBe(0.35);
    expect(CITY_CONFIG.interiors.litRatioUpper).toBe(0.75);
    expect(CITY_CONFIG.interiors.litRatioStorefront).toBe(0.95);
    expect(CITY_CONFIG.interiors.fresnelReflection).toBe(0.1);
    expect(CITY_CONFIG.bloom.strength).toBe(0.55);

    const parsed = JSON.parse(serializeCityConfig());
    expect(parsed.lighting.sunColor).toBe('#7aa4e8');

    applyMoodPreset('overcast-rainy');
    expect(CITY_CONFIG.ultraRealism.asphaltWetness).toBe(0.85);

    resetCityConfig();
  });

  it('round-trips CITY_CONFIG through loadCityConfigFromJson and rejects invalid input', () => {
    CITY_CONFIG.lighting.hemiSkyColor = '#112233';
    CITY_CONFIG.interiors.litWindowBrightness = 1.25;
    CITY_CONFIG.interiors.unlitWindowBrightness = 0.08;
    CITY_CONFIG.interiors.glassReflection = 0.22;
    const dumped = serializeCityConfig();

    resetCityConfig();
    expect(CITY_CONFIG.interiors.litWindowBrightness).toBe(0.75);

    const okResult = loadCityConfigFromJson(dumped);
    expect(okResult).toEqual({ ok: true });
    expect(CITY_CONFIG.lighting.hemiSkyColor).toBe('#112233');
    expect(CITY_CONFIG.interiors.litWindowBrightness).toBe(1.25);
    expect(CITY_CONFIG.interiors.unlitWindowBrightness).toBe(0.08);
    expect(CITY_CONFIG.interiors.glassReflection).toBe(0.22);

    expect(loadCityConfigFromJson('not json').ok).toBe(false);
    expect(loadCityConfigFromJson('[1,2,3]').ok).toBe(false);

    resetCityConfig();
  });
});
