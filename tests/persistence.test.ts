import { afterEach, describe, expect, it, vi } from 'vitest';
import { createDefaultCityConfig, resetCityConfig } from '../src/config/cityConfig';
import { restoreCityConfig, STORAGE_KEY_CONFIG } from '../src/config/persistence';

describe('persisted Step A and B defaults', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
    resetCityConfig();
  });

  it('migrates saved shadow, detail fade, and decoupled shell radii', () => {
    const values = new Map<string, string>();
    const storage = {
      getItem: (key: string) => values.get(key) ?? null,
      setItem: (key: string, value: string) => values.set(key, value),
      removeItem: (key: string) => { values.delete(key); },
    };
    vi.stubGlobal('window', { localStorage: storage });

    const saved = createDefaultCityConfig();
    saved.lighting.shadowFadeStart = 60;
    saved.lighting.shadowFadeEnd = 90;
    saved.streetscape.carFadeDistance = 135;
    saved.streaming.chunkLoadRadius = 180;
    saved.horizon.lod1ProxyRadiusM = 420;
    saved.horizon.horizonRadius = 2500;
    values.set(STORAGE_KEY_CONFIG, JSON.stringify(saved));
    values.set('gta_clone.streamingDefaultsMig.v4', '1');
    values.set('gta_clone.swapBoundaryMig.v5', '1');
    values.set('gta_clone.threeTierHlodMig.v7', '1');
    values.set('gta_clone.stepBDecoupledShellMig.v9', '1');

    expect(restoreCityConfig()).toBe(true);
    const persisted = JSON.parse(values.get(STORAGE_KEY_CONFIG) ?? '{}');
    expect(persisted.lighting.shadowFadeStart).toBe(60);
    expect(persisted.lighting.shadowFadeEnd).toBe(90);
    expect(persisted.streetscape.carFadeDistance).toBe(160);
    expect(persisted.streaming.chunkLoadRadius).toBe(200);
    expect(persisted.streaming.detailFadeNear).toBe(110);
    expect(persisted.streaming.detailFadeFar).toBe(155);
    expect(persisted.streaming.streetDetailRadius).toBe(165);
    expect(persisted.streaming.outerDetailRadius).toBe(165);
    expect(persisted.horizon.lod1ProxyRadiusM).toBe(420);
    expect(persisted.horizon.horizonRadius).toBe(2500);
  });
});
