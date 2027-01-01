import { describe, expect, it } from 'vitest';
import { DEFAULT_CITY_CONFIG, getCellSize } from '../src/world/config';
import { generateCell } from '../src/world/cityLayout';
import { classifyCityPoolCategory } from '../src/world/cityBatchPool';
import { InfiniteGroundPlane, isParkBlockGlslMirror } from '../src/world/infiniteGround';
import { computeTreeLodState, computeTreeOuterVisibility } from '../src/world/lodTransitions';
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

  it('matches infiniteGround GLSL park mask 100% across 24×24 grids at (0,0) and (4000,4000)', () => {
    const cellSize = getCellSize(DEFAULT_CITY_CONFIG);
    for (const [originX, originZ] of [[0, 0], [4000, 4000]] as const) {
      const baseCx = Math.round(originX / cellSize);
      const baseCz = Math.round(originZ / cellSize);
      let mismatches = 0;
      for (let dx = -12; dx < 12; dx++) {
        for (let dz = -12; dz < 12; dz++) {
          const cx = baseCx + dx;
          const cz = baseCz + dz;
          const cpu = isParkBlock(cx, cz, DEFAULT_CITY_CONFIG, DEFAULT_SKYLINE_ZONING);
          const glsl = isParkBlockGlslMirror(
            cx,
            cz,
            DEFAULT_CITY_CONFIG.seed,
            cellSize,
            DEFAULT_SKYLINE_ZONING.parkDensity,
            DEFAULT_SKYLINE_ZONING.enabled,
          );
          if (cpu !== glsl) mismatches++;
        }
      }
      expect(mismatches).toBe(0);
    }
  });

  it('keeps tree impostors rigid (scale 1.0) and visible past 200m out to 340–420m with discard-free infiniteGround', () => {
    expect(classifyCityPoolCategory('prop-tree-canopy')).toBe(0);
    for (const d of [82, 165, 200, 260, 340]) {
      const st = computeTreeLodState(d, 'aaa-rigid', 82, 14);
      expect(st.cardScale).toBe(1.0);
      expect(st.impostorScale).toBe(1.0);
      expect(computeTreeOuterVisibility(d)).toBe(1.0);
    }
    expect(computeTreeOuterVisibility(360)).toBeGreaterThan(0.6);
    expect(computeTreeOuterVisibility(420)).toBe(0.0);

    const ground = new InfiniteGroundPlane(DEFAULT_CITY_CONFIG);
    expect(ground.material.fragmentShader).not.toMatch(/\bdiscard\b/);
    ground.dispose();
  });
});
