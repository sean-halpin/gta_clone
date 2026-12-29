import { describe, expect, it, beforeEach } from 'vitest';
import {
  HANDLING_PRESETS,
  HANDLING_PRESET_STORAGE_KEY,
  getHandlingPreset,
  loadHandlingPresetId,
  saveHandlingPresetId,
} from '../src/physics/handlingPresets';
import { CITY_CONFIG, applyHandlingPreset, resetCityConfig } from '../src/config/cityConfig';

function createMockStorage(initial: Record<string, string> = {}): Storage {
  const data = new Map<string, string>(Object.entries(initial));
  return {
    get length() { return data.size; },
    clear() { data.clear(); },
    getItem(k: string) { return data.has(k) ? (data.get(k) as string) : null; },
    key(i: number) { return Array.from(data.keys())[i] ?? null; },
    removeItem(k: string) { data.delete(k); },
    setItem(k: string, v: string) { data.set(k, String(v)); },
  };
}

describe('Multi-Game Handling Presets', () => {
  beforeEach(() => {
    resetCityConfig();
  });

  it('defines all 7 required distinct presets', () => {
    expect(HANDLING_PRESETS.map((p) => p.id)).toEqual([
      'm_sport_sim',
      'gta5',
      'gta3',
      'nfs',
      'drift',
      'gta4',
      'track_gt3',
    ]);
    for (const p of HANDLING_PRESETS) {
      expect(p.label.length).toBeGreaterThan(2);
      expect(p.tagline.length).toBeGreaterThan(5);
      expect(p.maxSteerDeg).toBeGreaterThanOrEqual(25);
      expect(p.maxSteerDeg).toBeLessThanOrEqual(60);
    }
    expect(getHandlingPreset('drift')?.maxSteerDeg).toBe(52);
    expect(getHandlingPreset('nfs')?.brakeToDriftAssist).toBe(true);
    expect(getHandlingPreset('track_gt3')?.aeroDownforceScale).toBeGreaterThan(0.5);
  });

  it('applies every preset cleanly to CITY_CONFIG.driving', () => {
    for (const p of HANDLING_PRESETS) {
      applyHandlingPreset(p.id);
      expect(CITY_CONFIG.driving.handlingPreset).toBe(p.id);
      expect(CITY_CONFIG.driving.stabilityMode).toBe(p.stabilityMode);
      expect(CITY_CONFIG.driving.suspensionFrequency).toBe(p.suspensionFreqFront);
      expect(CITY_CONFIG.driving.suspensionDamping).toBe(p.suspensionDamping);
      expect(CITY_CONFIG.driving.antiRollStiffness).toBe(p.antiRollScale);
      expect(CITY_CONFIG.driving.engineTorqueScale).toBe(p.engineTorqueScale);
      expect(CITY_CONFIG.driving.steerGamma).toBe(p.steerGamma);
      expect(CITY_CONFIG.driving.speedSensitivity).toBe(p.speedSensitivity);
      expect(CITY_CONFIG.driving.turnInSpeed).toBe(p.turnInSpeed);
      expect(CITY_CONFIG.driving.returnMultiplier).toBe(p.returnMultiplier);
      expect(CITY_CONFIG.driving.casterAssist).toBe(p.casterAssist);
      expect(CITY_CONFIG.driving.steeringRackAccel).toBe(p.rackAccel);
    }
  });

  it('persists and falls back safely on malformed or throwing Storage', () => {
    const store = createMockStorage();
    expect(loadHandlingPresetId(store)).toBe('m_sport_sim');
    saveHandlingPresetId('drift', store);
    expect(loadHandlingPresetId(store)).toBe('drift');
    store.setItem(HANDLING_PRESET_STORAGE_KEY, 'not-a-preset');
    expect(loadHandlingPresetId(store)).toBe('m_sport_sim');

    const throwing: Storage = {
      length: 0,
      clear() { throw new Error('err'); },
      getItem() { throw new Error('err'); },
      key() { return null; },
      removeItem() { throw new Error('err'); },
      setItem() { throw new Error('err'); },
    };
    expect(loadHandlingPresetId(throwing)).toBe('m_sport_sim');
    expect(() => saveHandlingPresetId('gta5', throwing)).not.toThrow();
  });
});
