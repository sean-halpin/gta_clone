import { describe, expect, it } from 'vitest';
import { DEFAULT_CITY_CONFIG } from '../src/world/config';
import { generateCell } from '../src/world/cityLayout';
import {
  DEFAULT_SKYLINE_ZONING,
  computeZonedFloorCount,
  isParkBlock,
  sampleZoningDensity,
} from '../src/world/skylineZoning';

describe('skylineZoning', () => {
  it('samples deterministic macro density in [0, 1] with spatial variation', () => {
    const a = sampleZoningDensity(0, 0, DEFAULT_CITY_CONFIG.seed);
    const b = sampleZoningDensity(0, 0, DEFAULT_CITY_CONFIG.seed);
    const far = sampleZoningDensity(640, -480, DEFAULT_CITY_CONFIG.seed);
    expect(a).toBe(b);
    expect(a).toBeGreaterThanOrEqual(0);
    expect(a).toBeLessThanOrEqual(1);
    expect(far).toBeGreaterThanOrEqual(0);
    expect(far).toBeLessThanOrEqual(1);
    expect(Math.abs(a - far)).toBeGreaterThan(0.001);
  });

  it('protects spawn showcase cells from becoming parks while carving parks in the outer grid', () => {
    for (let cx = -1; cx <= 1; cx++) {
      for (let cz = -1; cz <= 1; cz++) {
        expect(isParkBlock(cx, cz, DEFAULT_CITY_CONFIG)).toBe(false);
        expect(generateCell(cx, cz, DEFAULT_CITY_CONFIG).isPark).toBe(false);
      }
    }

    let parks = 0;
    for (let cx = -12; cx <= 12; cx++) {
      for (let cz = -12; cz <= 12; cz++) {
        if (isParkBlock(cx, cz, DEFAULT_CITY_CONFIG)) parks++;
      }
    }
    expect(parks).toBeGreaterThan(10);
    expect(parks).toBeLessThan(180);
  });

  it('modulates building floor counts smoothly with zoning contrast', () => {
    const floors = [];
    for (let cx = -10; cx <= 10; cx += 2) {
      for (let cz = -10; cz <= 10; cz += 2) {
        floors.push(computeZonedFloorCount(0.55, cx, cz, DEFAULT_CITY_CONFIG, DEFAULT_SKYLINE_ZONING));
      }
    }
    const minF = Math.min(...floors);
    const maxF = Math.max(...floors);
    expect(maxF - minF).toBeGreaterThanOrEqual(8);
  });
});
