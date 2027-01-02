import { describe, expect, it } from 'vitest';
import {
  CITY_CONFIG,
  loadCityConfigFromJson,
  resetCityConfig,
  serializeCityConfig,
} from '../src/config/cityConfig';
import { DEFAULT_CITY_CONFIG } from '../src/world/config';
import { generateCell } from '../src/world/cityLayout';
import { computeTierLayout } from '../src/world/manhattan/ManhattanBuildingGenerator';
import { STREET_ELEVATION } from '../src/world/streetscape';
import {
  ENV_ANIM_KIND,
  EnvironmentalMotionSystem,
  buildCellEnvironmentalChunk,
} from '../src/world/environmentalMotion';

describe('EnvironmentalMotionSystem', () => {
  it('generates deterministic, grounded props aligned to building roofs and sidewalks', () => {
    const config = { ...DEFAULT_CITY_CONFIG };
    let sawFan = false;
    let sawFlag = false;
    let sawAwning = false;
    let sawLitter = false;
    let sawBird = false;
    let sawSteam = false;

    for (let cx = -3; cx <= 3; cx++) {
      for (let cz = -3; cz <= 3; cz++) {
        const cell = generateCell(cx, cz, config);
        const chunkA = buildCellEnvironmentalChunk(cell, config);
        const chunkB = buildCellEnvironmentalChunk(cell, config);

        // Strictly deterministic across repeated calls.
        expect(chunkA.vertexCount).toBe(chunkB.vertexCount);
        expect(chunkA.steamVents.length).toBe(chunkB.steamVents.length);

        const roofY = cell.isPark ? 0 : computeTierLayout(cell.building).totalHeight;

        for (let i = 0; i < chunkA.vertexCount; i++) {
          const kind = chunkA.animData[i * 4];
          const py = chunkA.pivots[i * 3 + 1];
          if (kind === ENV_ANIM_KIND.FAN_BLADE) {
            sawFan = true;
            expect(py).toBeGreaterThanOrEqual(roofY);
            expect(py).toBeLessThanOrEqual(roofY + 0.6);
          } else if (kind === ENV_ANIM_KIND.FLAG) {
            sawFlag = true;
          } else if (kind === ENV_ANIM_KIND.AWNING) {
            sawAwning = true;
            expect(py).toBeGreaterThan(2.5);
            expect(py).toBeLessThan(4.5);
          } else if (kind === ENV_ANIM_KIND.LITTER) {
            sawLitter = true;
            expect(py).toBeGreaterThanOrEqual(STREET_ELEVATION.sidewalkHeight);
            expect(py).toBeLessThan(STREET_ELEVATION.sidewalkHeight + 0.5);
          } else if (kind === ENV_ANIM_KIND.BIRD) {
            sawBird = true;
            expect(py).toBeGreaterThanOrEqual(10);
          }
        }

        for (const vent of chunkA.steamVents) {
          sawSteam = true;
          if (vent.isRooftop) {
            expect(vent.y).toBeGreaterThanOrEqual(roofY);
          } else {
            expect(vent.y).toBeGreaterThanOrEqual(STREET_ELEVATION.roadY);
            expect(vent.y).toBeLessThan(STREET_ELEVATION.sidewalkHeight + 0.1);
          }
        }
      }
    }

    expect(sawFan).toBe(true);
    expect(sawFlag).toBe(true);
    expect(sawAwning).toBe(true);
    expect(sawLitter).toBe(true);
    expect(sawBird).toBe(true);
    expect(sawSteam).toBe(true);
  });

  it('tracks active cells in Simulation Bubble and exposes accurate stats', () => {
    const sys = new EnvironmentalMotionSystem();
    const keys = new Set(['0,0', '1,0', '2,0', '10,0']);
    sys.syncCells(keys, DEFAULT_CITY_CONFIG);
    sys.applyLiveConfig();
    sys.update(0, 5, 0, 0.016);

    const stats = sys.getStats();
    expect(stats.activeCells).toBe(4);
    expect(stats.opaqueVertices).toBeGreaterThan(0);
    expect(stats.opaqueTriangles).toBeGreaterThan(0);
    expect(stats.bubble.total).toBe(4);
    expect(stats.bubble.near).toBeGreaterThanOrEqual(1);
    expect(stats.bubble.dormant).toBeGreaterThanOrEqual(1);

    // Removing cells shrinks the Simulation Bubble cleanly.
    sys.syncCells(new Set(['0,0']), DEFAULT_CITY_CONFIG);
    sys.update(0, 5, 0, 0.016);
    expect(sys.getStats().activeCells).toBe(1);

    sys.dispose();
  });

  it('round-trips environmentMotion and nested bubble thresholds through JSON config', () => {
    CITY_CONFIG.environmentMotion.windStrength = 0.92;
    CITY_CONFIG.environmentMotion.bubble.nearRadiusM = 35;
    CITY_CONFIG.environmentMotion.bubble.farRadiusM = 280;
    const json = serializeCityConfig();

    resetCityConfig();
    expect(CITY_CONFIG.environmentMotion.windStrength).toBe(0.65);
    expect(CITY_CONFIG.environmentMotion.bubble.nearRadiusM).toBe(30);

    const res = loadCityConfigFromJson(json);
    expect(res.ok).toBe(true);
    expect(CITY_CONFIG.environmentMotion.windStrength).toBeCloseTo(0.92, 4);
    expect(CITY_CONFIG.environmentMotion.bubble.nearRadiusM).toBe(35);
    expect(CITY_CONFIG.environmentMotion.bubble.farRadiusM).toBe(280);

    resetCityConfig();
  });
});
