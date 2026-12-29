import { describe, expect, it } from 'vitest';
import { CITY_CONFIG, serializeCityConfig } from '../src/config/cityConfig';
import { computeEffectiveChunkRadius, spatialHash } from '../src/utils/spatialHash';

describe('spatialHash', () => {
  it('returns identical values in [0, 1) for the same quantized world coordinates', () => {
    const a = spatialHash(12.34, 8.51, -44.02, 2);
    const b = spatialHash(12.31, 8.49, -43.98, 2); // rounds to same 0.1m bucket
    const c = spatialHash(12.34, 8.51, -44.02, 1); // different salt

    expect(a).toBeGreaterThanOrEqual(0);
    expect(a).toBeLessThan(1);
    expect(a).toBe(b);
    expect(a).not.toBe(c);
  });

  it('produces uniform-looking variation across adjacent window coordinates', () => {
    const values = new Set<number>();
    for (let i = 0; i < 16; i++) {
      values.add(spatialHash(i * 4, 12.0, 0, 2));
    }
    expect(values.size).toBe(16);
  });
});

describe('computeEffectiveChunkRadius', () => {
  it('locks load radius beyond fogFar + chunkSize with hysteresis buffer', () => {
    const res = computeEffectiveChunkRadius(38, 480, {
      lockLoadRadiusToFog: true,
      chunkLoadRadius: 300,
    });
    expect(res.loadRadiusMeters).toBe(518);
    expect(res.unloadRadiusMeters).toBeGreaterThan(res.loadRadiusMeters);
    expect(res.unloadRadiusCells).toBeGreaterThan(res.loadRadiusCells);

    const parsed = JSON.parse(serializeCityConfig());
    expect(parsed.streaming.ditherFadeEnabled).toBe(CITY_CONFIG.streaming.ditherFadeEnabled);
    expect(parsed.streaming.deterministicWindowHash).toBe(true);
  });
});
