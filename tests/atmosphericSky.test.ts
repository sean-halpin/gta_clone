import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import { CITY_CONFIG, applyCloudMode, applyMoodPreset, getSunAngles, loadCityConfigFromJson, resetCityConfig, serializeCityConfig } from '../src/config/cityConfig';
import { createCloudNoise, createWeatherTexture } from '../src/scene/atmosphereTextures';

describe('atmospheric weather', () => {
  it('switches cloud layers independently of the light rig and preserves the controls through JSON', () => {
    try {
      applyMoodPreset('golden-hour');
      const elevation = CITY_CONFIG.lighting.sunElevation;
      expect(CITY_CONFIG.skyDome.cloudMode).toBe('thick-fluffy');
      expect(CITY_CONFIG.skyDome.cloudCoverage).toBeGreaterThan(0);

      applyCloudMode('none');
      expect(CITY_CONFIG.skyDome.cloudCoverage).toBe(0);
      expect(CITY_CONFIG.skyDome.cirrusCoverage).toBe(0);
      applyCloudMode('light-high');
      expect(CITY_CONFIG.skyDome.cirrusCoverage).toBeGreaterThan(0);
      expect(CITY_CONFIG.skyDome.cloudCoverage).toBe(0);
      applyCloudMode('dark-stormy');
      expect(CITY_CONFIG.skyDome.cloudCoverage).toBeCloseTo(0.91);
      expect(getSunAngles().sunElevation).toBe(elevation);

      CITY_CONFIG.skyDome.sunOverride = true;
      CITY_CONFIG.skyDome.sunElevation = 9;
      CITY_CONFIG.skyDome.cloudSliceDivisor = '32';
      const snapshot = serializeCityConfig();
      resetCityConfig();
      expect(loadCityConfigFromJson(snapshot).ok).toBe(true);
      expect(getSunAngles().sunElevation).toBe(9);
      expect(CITY_CONFIG.skyDome.cloudSliceDivisor).toBe('32');
    } finally {
      resetCityConfig();
    }
  });

  it('prepares reusable, periodic weather and packed Worley/gradient noise textures', () => {
    const weather = createWeatherTexture();
    const cloud = createCloudNoise();
    expect(weather.image.data.length).toBe(128 * 128 * 2);
    expect(weather.wrapS).toBe(THREE.RepeatWrapping);
    expect(weather.wrapT).toBe(THREE.RepeatWrapping);
    expect(weather.minFilter).toBe(THREE.LinearFilter);
    expect(cloud.image.data.length).toBe(64 ** 3 * 2);
    expect(cloud.wrapR).toBe(THREE.RepeatWrapping);
    expect(cloud.format).toBe(THREE.RGFormat);
    expect(cloud.image.data.some((value, i) => (i & 1) === 1 && value !== cloud.image.data[i - 1])).toBe(true);
    weather.dispose();
    cloud.dispose();
  });
});
