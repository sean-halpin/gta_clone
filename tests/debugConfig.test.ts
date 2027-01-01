import { describe, expect, it, vi } from 'vitest';
import {
  CITY_CONFIG,
  MOOD_PRESETS,
  NIGHT_PRESET,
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
    expect(defaults.interiors.litRatioStorefront).toBe(0.9);
    expect(defaults.fogSync.fogColor).toBe('#87b8de');
    expect(defaults.lighting.shadowAutoUpdate).toBe(false);
    expect(defaults.materials.bakedVertexAO).toBe(true);
    expect(defaults.streetscape.sidewalkHeight).toBe(0.15);
    expect(defaults.lighting.cameraNear).toBe(0.5);
    expect(defaults.lighting.adaptiveDpr).toBe(true);
    expect(defaults.lighting.adaptiveDprMin).toBe(1.0);
    expect(defaults.lighting.adaptiveDprMax).toBe(1.5);
    expect(defaults.materials.anisotropyCap).toBe('4');
    expect(defaults.bloom.halfResolution).toBe(true);
    expect(defaults.trees.canopyScale).toBe(1.0);
    expect(defaults.trees.leafCardCount).toBe(8);
    expect(defaults.trees.leafCardSize).toBe(1.0);
    expect(defaults.trees.alphaTest).toBe(0.42);
    expect(defaults.trees.alphaToCoverage).toBe(true);
    expect(defaults.trees.leafTint).toBe('#ffffff');
    expect(defaults.trees.leafBrightness).toBe(1.0);
    expect(defaults.trees.impostorEnabled).toBe(true);
    expect(defaults.trees.impostorDistance).toBe(82);
    expect(defaults.trees.impostorTransition).toBe(14);
    expect(defaults.diagnostics.unifiedCorners).toBe(true);
    expect(defaults.bloom.threshold).toBeGreaterThanOrEqual(0.85);
    expect(defaults.horizon.horizonImpostorsEnabled).toBe(true);
    expect(defaults.horizon.horizonRadius).toBe(2500);
    expect(defaults.horizon.fogStart).toBe(240);
    expect(defaults.horizon.fogDensity).toBe(0.00065);
    expect(defaults.horizon.heightFogFalloff).toBe(0.78);
    expect(defaults.horizon.maxMidFogOpacity).toBe(0.62);
    expect(defaults.horizon.outerHorizonFadeStart).toBe(1900);
    expect(defaults.horizon.outerHorizonFadeEnd).toBe(2500);
    expect(defaults.zoning.enabled).toBe(true);
    expect(defaults.zoning.parkDensity).toBe(0.1);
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
    expect(CITY_CONFIG.lighting.sunIntensity).toBe(3.6);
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
    expect(CITY_CONFIG.lighting.sunColor).toBe(NIGHT_PRESET.lighting.sunColor);
    expect(CITY_CONFIG.lighting.sunIntensity).toBe(0.65);
    expect(CITY_CONFIG.lighting.sunElevation).toBe(38);
    expect(CITY_CONFIG.lighting.hemiIntensity).toBe(1.05);
    expect(CITY_CONFIG.lighting.hemiSkyColor).toBe('#5b758a');
    expect(CITY_CONFIG.lighting.hemiGroundColor).toBe('#7a4b22');
    expect(CITY_CONFIG.lighting.ambientIntensity).toBe(0.55);
    expect(CITY_CONFIG.lighting.ambientColor).toBe('#2e3a47');
    expect(CITY_CONFIG.lighting.upperFacadeBrightness).toBe(0.95);
    expect(CITY_CONFIG.lighting.envMapIntensity).toBe(0.95);
    expect(CITY_CONFIG.lighting.exposure).toBe(1.06);
    expect(CITY_CONFIG.fogSync.fogColor).toBe('#2c5d7c');
    expect(CITY_CONFIG.fogSync.fogNear).toBe(70);
    expect(CITY_CONFIG.fogSync.fogFar).toBe(360);
    expect(CITY_CONFIG.crowns.crownUplighting).toBe(1.1);
    expect(CITY_CONFIG.crowns.faaBeaconsEnabled).toBe(false);
    expect(CITY_CONFIG.interiors.litRatioUpper).toBe(0.28);
    expect(CITY_CONFIG.interiors.litRatioStorefront).toBe(0.9);
    expect(CITY_CONFIG.interiors.litWindowBrightness).toBe(0.78);
    expect(CITY_CONFIG.interiors.glassReflection).toBe(0.42);
    expect(CITY_CONFIG.interiors.officeFloorBanding).toBe(true);
    expect(CITY_CONFIG.streetscape.lightPoolsEnabled).toBe(false);
    expect(CITY_CONFIG.streetscape.analyticNightLighting).toBe(true);
    expect(CITY_CONFIG.streetscape.streetLightIntensity).toBe(1.15);
    expect(CITY_CONFIG.streetscape.avenueGlowIntensity).toBe(1.5);
    expect(CITY_CONFIG.streetscape.storefrontSpillIntensity).toBe(1.35);
    expect(CITY_CONFIG.streetscape.carsPerBlock).toBe(6);
    expect(CITY_CONFIG.streetscape.headlightIntensity).toBe(1.15);
    expect(CITY_CONFIG.bloom.strength).toBe(0.34);
    expect(CITY_CONFIG.bloom.threshold).toBe(0.94);
    expect(CITY_CONFIG.bloom.radius).toBe(0.50);
    expect(CITY_CONFIG.ultraRealism.glassWarping).toBe(0.012);
    expect(CITY_CONFIG.ultraRealism.carContactShadowOpacity).toBe(0.62);
    expect(CITY_CONFIG.ultraRealism.carContactShadowScale).toBe(1.0);
    expect(CITY_CONFIG.driving.steeringWheelRatio).toBe(10);
    expect(CITY_CONFIG.softBody.partDetachSpeedKmh).toBe(50);
    expect(CITY_CONFIG.softBody.partBendMinSpeedKmh).toBe(10);
    expect(CITY_CONFIG.softBody.partHitMargin).toBe(0.18);
    expect(CITY_CONFIG.softBody.manualNodeMoveSpeed).toBe(0.65);
    expect(CITY_CONFIG.softBody.parkedCarDamageEnabled).toBe(true);
    expect(CITY_CONFIG.interiors.windowRecessDepth).toBe(0.18);
    expect(CITY_CONFIG.interiors.mullionBevelStrength).toBe(1.0);
    expect(CITY_CONFIG.interiors.blindParallaxOffset).toBe(0.14);
    expect(CITY_CONFIG.interiors.mullionShadowStrength).toBe(0.45);

    const parsed = JSON.parse(serializeCityConfig());
    expect(parsed.lighting.sunColor).toBe('#9ec6e8');

    applyMoodPreset('crisp-morning');
    expect(CITY_CONFIG.lighting.sunElevation).toBe(28);
    expect(CITY_CONFIG.lighting.sunIntensity).toBe(3.6);
    expect(CITY_CONFIG.lighting.ambientIntensity).toBe(0.03);
    expect(CITY_CONFIG.lighting.exposure).toBe(1.02);
    expect(CITY_CONFIG.horizon.fogStart).toBe(240);
    expect(CITY_CONFIG.horizon.fogDensity).toBe(0.00065);
    expect(CITY_CONFIG.bloom.strength).toBe(0.24);
    expect(CITY_CONFIG.diagnostics.seamCalibrationMode).toBe(false);

    applyMoodPreset('golden-hour');
    expect(CITY_CONFIG.lighting.sunElevation).toBe(22);
    expect(CITY_CONFIG.horizon.fogStart).toBe(160);
    expect(CITY_CONFIG.horizon.fogDensity).toBe(0.00095);

    applyMoodPreset('overcast-rainy');
    expect(CITY_CONFIG.ultraRealism.asphaltWetness).toBe(0.85);
    expect(CITY_CONFIG.horizon.fogStart).toBe(40);
    expect(CITY_CONFIG.horizon.fogDensity).toBe(0.0019);

    resetCityConfig();
  });

  it('round-trips CITY_CONFIG through loadCityConfigFromJson and rejects invalid input', () => {
    CITY_CONFIG.lighting.hemiSkyColor = '#112233';
    CITY_CONFIG.lighting.shadowFadeStart = 50;
    CITY_CONFIG.lighting.shadowFadeEnd = 80;
    CITY_CONFIG.streaming.chunkFadeDuration = 2.5;
    CITY_CONFIG.interiors.litWindowBrightness = 1.25;
    CITY_CONFIG.interiors.unlitWindowBrightness = 0.08;
    CITY_CONFIG.interiors.glassReflection = 0.22;
    CITY_CONFIG.trees.impostorDistance = 64;
    CITY_CONFIG.trees.leafCardCount = 8;
    CITY_CONFIG.trees.leafTint = '#ffd28a';
    CITY_CONFIG.bloom.halfResolution = false;
    CITY_CONFIG.lighting.adaptiveDpr = false;
    CITY_CONFIG.lighting.cameraNear = 0.4;
    CITY_CONFIG.materials.anisotropyCap = '2';
    CITY_CONFIG.driving.steeringWheelRatio = 12;
    CITY_CONFIG.ultraRealism.carContactShadowOpacity = 0.74;
    CITY_CONFIG.ultraRealism.carContactShadowScale = 1.12;
    CITY_CONFIG.softBody.partDetachSpeedKmh = 64;
    CITY_CONFIG.softBody.partBendMinSpeedKmh = 14;
    CITY_CONFIG.softBody.partHitMargin = 0.24;
    CITY_CONFIG.softBody.manualNodeMoveSpeed = 1.1;
    CITY_CONFIG.softBody.parkedCarDamageEnabled = false;
    CITY_CONFIG.softBody.glassSmashEnabled = false;
    CITY_CONFIG.softBody.glassSmashMinSpeedKmh = 33;
    CITY_CONFIG.softBody.glassBreakDeformation = 0.07;
    CITY_CONFIG.softBody.glassShardCount = 14;
    CITY_CONFIG.driving.brakeBiasFront = 0.6;
    CITY_CONFIG.driving.lateralPeakSlipDeg = 9.5;
    CITY_CONFIG.driving.lateralHighSlipGrip = 0.78;
    CITY_CONFIG.driving.downforceScale = 0.3;
    CITY_CONFIG.audio.impactMix = 1.2;
    CITY_CONFIG.audio.glassMix = 0.8;
    const dumped = serializeCityConfig();

    resetCityConfig();
    expect(CITY_CONFIG.interiors.litWindowBrightness).toBe(0.75);

    const okResult = loadCityConfigFromJson(dumped);
    expect(okResult).toEqual({ ok: true });
    expect(CITY_CONFIG.lighting.hemiSkyColor).toBe('#112233');
    expect(CITY_CONFIG.lighting.shadowFadeStart).toBe(50);
    expect(CITY_CONFIG.lighting.shadowFadeEnd).toBe(80);
    expect(CITY_CONFIG.streaming.chunkFadeDuration).toBe(2.5);

    expect(loadCityConfigFromJson('{"streaming":{"fadeDurationSeconds":1.5}}').ok).toBe(true);
    expect(CITY_CONFIG.streaming.chunkFadeDuration).toBe(1.5);
    expect(serializeCityConfig()).not.toContain('fadeDurationSeconds');
    expect(CITY_CONFIG.interiors.litWindowBrightness).toBe(1.25);
    expect(CITY_CONFIG.interiors.unlitWindowBrightness).toBe(0.08);
    expect(CITY_CONFIG.interiors.glassReflection).toBe(0.22);
    expect(CITY_CONFIG.trees.impostorDistance).toBe(64);
    expect(CITY_CONFIG.trees.leafCardCount).toBe(8);
    expect(CITY_CONFIG.trees.leafTint).toBe('#ffd28a');
    expect(CITY_CONFIG.bloom.halfResolution).toBe(false);
    expect(CITY_CONFIG.lighting.adaptiveDpr).toBe(false);
    expect(CITY_CONFIG.lighting.cameraNear).toBe(0.4);
    expect(CITY_CONFIG.materials.anisotropyCap).toBe('2');
    expect(CITY_CONFIG.driving.steeringWheelRatio).toBe(12);
    expect(CITY_CONFIG.ultraRealism.carContactShadowOpacity).toBe(0.74);
    expect(CITY_CONFIG.ultraRealism.carContactShadowScale).toBe(1.12);
    expect(CITY_CONFIG.softBody.partDetachSpeedKmh).toBe(64);
    expect(CITY_CONFIG.softBody.partBendMinSpeedKmh).toBe(14);
    expect(CITY_CONFIG.softBody.partHitMargin).toBe(0.24);
    expect(CITY_CONFIG.softBody.manualNodeMoveSpeed).toBe(1.1);
    expect(CITY_CONFIG.softBody.parkedCarDamageEnabled).toBe(false);
    expect(CITY_CONFIG.softBody.glassSmashEnabled).toBe(false);
    expect(CITY_CONFIG.softBody.glassSmashMinSpeedKmh).toBe(33);
    expect(CITY_CONFIG.softBody.glassBreakDeformation).toBe(0.07);
    expect(CITY_CONFIG.softBody.glassShardCount).toBe(14);
    expect(CITY_CONFIG.driving.brakeBiasFront).toBeCloseTo(0.6, 5);
    expect(CITY_CONFIG.driving.lateralPeakSlipDeg).toBe(9.5);
    expect(CITY_CONFIG.driving.lateralHighSlipGrip).toBeCloseTo(0.78, 5);
    expect(CITY_CONFIG.driving.downforceScale).toBe(0.3);
    expect(CITY_CONFIG.audio.impactMix).toBe(1.2);
    expect(CITY_CONFIG.audio.glassMix).toBeCloseTo(0.8, 5);

    expect(loadCityConfigFromJson('not json').ok).toBe(false);
    expect(loadCityConfigFromJson('[1,2,3]').ok).toBe(false);

    resetCityConfig();
  });
});
