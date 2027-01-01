import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import { CITY_CONFIG, applyMoodPreset, type MoodPresetId } from '../src/config/cityConfig';
import { DEFAULT_CITY_CONFIG } from '../src/world/config';
import { setupEnvironment } from '../src/scene/environment';
import { applyTimeOfDay } from '../src/lighting/timeOfDayRig';

describe('shader program stability guard', () => {
  it('keeps fog, shadows, and primary lights enabled across all presets and time-of-day hours', () => {
    const prevPreset = {
      fogEnabled: CITY_CONFIG.fogSync.enabled,
      seamCalibration: CITY_CONFIG.diagnostics.seamCalibrationMode,
      lightingEnabled: CITY_CONFIG.lighting.enabled,
      shadowsEnabled: CITY_CONFIG.lighting.shadowsEnabled,
    };
    const scene = new THREE.Scene();
    const env = setupEnvironment(scene, DEFAULT_CITY_CONFIG);

    try {
      const presets: MoodPresetId[] = ['crisp-morning', 'golden-hour', 'dusk-night', 'overcast-rainy'];
      for (const preset of presets) {
        applyMoodPreset(preset);
        env.applyLiveConfig();
        expect(scene.fog, `preset ${preset} must keep scene.fog active to avoid fogless duplicate shader programs`).toBeInstanceOf(THREE.Fog);
        expect(CITY_CONFIG.lighting.shadowsEnabled, `preset ${preset} must keep shadowsEnabled true to avoid shadowless duplicate shader programs`).toBe(true);
        expect(env.sunLight.castShadow, `preset ${preset} must keep sunLight.castShadow true`).toBe(true);
        expect(env.sunLight.visible, `preset ${preset} must keep sunLight visible`).toBe(true);
        expect(env.hemiLight.visible, `preset ${preset} must keep hemiLight visible`).toBe(true);
        expect(env.ambientLight.visible, `preset ${preset} must keep ambientLight visible`).toBe(true);
      }

      for (let hour = 0; hour <= 24; hour += 3) {
        applyTimeOfDay(hour);
        env.applyLiveConfig();
        expect(scene.fog, `hour ${hour} must keep scene.fog active`).toBeInstanceOf(THREE.Fog);
        expect(CITY_CONFIG.lighting.shadowsEnabled, `hour ${hour} must keep shadowsEnabled true`).toBe(true);
        expect(env.sunLight.castShadow, `hour ${hour} must keep sunLight.castShadow true`).toBe(true);
        expect(env.sunLight.visible, `hour ${hour} must keep sunLight visible`).toBe(true);
      }
    } finally {
      CITY_CONFIG.fogSync.enabled = prevPreset.fogEnabled;
      CITY_CONFIG.diagnostics.seamCalibrationMode = prevPreset.seamCalibration;
      CITY_CONFIG.lighting.enabled = prevPreset.lightingEnabled;
      CITY_CONFIG.lighting.shadowsEnabled = prevPreset.shadowsEnabled;
      applyMoodPreset('crisp-morning');
    }
  });
});
