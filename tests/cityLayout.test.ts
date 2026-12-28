import { describe, expect, it } from 'vitest';
import { DEFAULT_CITY_CONFIG, getCellSize } from '../src/world/config';
import {
  cellKey,
  diffCells,
  generateCell,
  getVisibleCoords,
  parseCellKey,
  worldToCell,
} from '../src/world/cityLayout';
import { ARCHITECTURAL_STYLES, METRIC } from '../src/world/manhattan/types';
import { hashCell } from '../src/world/rng';

describe('hashCell', () => {
  it('is deterministic for the same seed, coordinates, and salt', () => {
    expect(hashCell(42, 3, -5, 1)).toBe(hashCell(42, 3, -5, 1));
    expect(hashCell(42, 3, -5, 1)).not.toBe(hashCell(42, 3, -5, 2));
    expect(hashCell(42, 3, -5, 1)).not.toBe(hashCell(43, 3, -5, 1));
  });

  it('produces values in [0, 1)', () => {
    for (let cx = -10; cx <= 10; cx++) {
      for (let cz = -10; cz <= 10; cz++) {
        const value = hashCell(DEFAULT_CITY_CONFIG.seed, cx, cz);
        expect(value).toBeGreaterThanOrEqual(0);
        expect(value).toBeLessThan(1);
      }
    }
  });
});

describe('cityLayout', () => {
  const config = DEFAULT_CITY_CONFIG;
  const cellSize = getCellSize(config);

  it('round-trips cell keys', () => {
    const key = cellKey(-12, 34);
    expect(key).toBe('-12,34');
    expect(parseCellKey(key)).toEqual({ cx: -12, cz: 34 });
  });

  it('maps world positions to the nearest grid cell', () => {
    expect(worldToCell(0, 0, config)).toEqual({ cx: 0, cz: 0 });
    expect(worldToCell(cellSize * 2 + 1, -cellSize * 3 - 2, config)).toEqual({
      cx: 2,
      cz: -3,
    });
  });

  it('generates deterministic Manhattan building configs within metric bounds', () => {
    const a = generateCell(5, -7, config);
    const b = generateCell(5, -7, config);
    expect(a).toEqual(b);

    expect(a.cellSize).toBe(cellSize);
    expect(a.centerX).toBe(5 * cellSize);
    expect(a.centerZ).toBe(-7 * cellSize);
    expect(a.building.widthBays * METRIC.bayWidth).toBe(config.buildingSize);
    expect(a.building.depthBays * METRIC.bayWidth).toBe(config.buildingSize);
    expect(a.building.floorCount).toBeGreaterThanOrEqual(config.minFloors);
    expect(a.building.floorCount).toBeLessThanOrEqual(config.maxFloors);
    expect(ARCHITECTURAL_STYLES).toContain(a.building.style);
  });

  it('places all three hero styles near origin for inspection', () => {
    expect(generateCell(0, 0, config).building.style).toBe('art-deco');
    expect(generateCell(1, 0, config).building.style).toBe('beaux-arts');
    expect(generateCell(-1, 0, config).building.style).toBe('international');
  });

  it('returns a bounded square window of cells around the player', () => {
    const coords = getVisibleCoords(cellSize * 10, cellSize * -4, config);
    const expectedSide = config.viewRadius * 2 + 1;
    expect(coords).toHaveLength(expectedSide * expectedSide);

    const xs = coords.map((c) => c.cx);
    const zs = coords.map((c) => c.cz);
    expect(Math.min(...xs)).toBe(10 - config.viewRadius);
    expect(Math.max(...xs)).toBe(10 + config.viewRadius);
    expect(Math.min(...zs)).toBe(-4 - config.viewRadius);
    expect(Math.max(...zs)).toBe(-4 + config.viewRadius);
  });

  it('diffs active and desired cells without churning unchanged ones', () => {
    const active = new Set([cellKey(0, 0), cellKey(1, 0), cellKey(2, 0)]);
    const desired = [
      { cx: 1, cz: 0 },
      { cx: 2, cz: 0 },
      { cx: 3, cz: 0 },
    ];

    const diff = diffCells(active, desired);
    expect(diff.toAdd).toEqual([{ cx: 3, cz: 0 }]);
    expect(diff.toRemove).toEqual([cellKey(0, 0)]);
  });
});
