import { CITY_CONFIG } from '../config/cityConfig';
import { type CityConfig, getCellSize } from './config';
import {
  ARCHITECTURAL_STYLES,
  type ManhattanBuildingConfig,
  METRIC,
} from './manhattan/types';
import { hashCell } from './rng';
import { computeZonedFloorCount, isParkBlock, type SkylineZoningSettings } from './skylineZoning';

export interface CellCoord {
  cx: number;
  cz: number;
}

export interface CityCellData {
  key: string;
  cx: number;
  cz: number;
  centerX: number;
  centerZ: number;
  cellSize: number;
  isPark: boolean;
  building: ManhattanBuildingConfig;
}

export interface CellDiff {
  toAdd: CellCoord[];
  toRemove: string[];
}

export function cellKey(cx: number, cz: number): string {
  return `${cx},${cz}`;
}

export function parseCellKey(key: string): CellCoord {
  const [cxStr, czStr] = key.split(',');
  return { cx: Number(cxStr), cz: Number(czStr) };
}

export function worldToCell(x: number, z: number, config: CityConfig): CellCoord {
  const cellSize = getCellSize(config);
  return {
    cx: Math.round(x / cellSize),
    cz: Math.round(z / cellSize),
  };
}

export function generateCell(
  cx: number,
  cz: number,
  config: CityConfig,
  zoning: SkylineZoningSettings = CITY_CONFIG.zoning,
): CityCellData {
  const cellSize = getCellSize(config);
  const centerX = cx * cellSize;
  const centerZ = cz * cellSize;

  const styleSample = hashCell(config.seed, cx, cz, 1);
  const floorSample = hashCell(config.seed, cx, cz, 2);
  const setbackSample = hashCell(config.seed, cx, cz, 3);
  const seedSample = hashCell(config.seed, cx, cz, 4);

  const isPark = isParkBlock(cx, cz, config, zoning);
  const style = ARCHITECTURAL_STYLES[Math.floor(styleSample * ARCHITECTURAL_STYLES.length) % ARCHITECTURAL_STYLES.length];
  const floorCount = computeZonedFloorCount(floorSample, cx, cz, config, zoning);

  // Ensure the three hero styles all appear right near spawn for immediate inspection.
  const resolvedStyle =
    cx === 0 && cz === 0
      ? 'art-deco'
      : cx === 1 && cz === 0
        ? 'beaux-arts'
        : cx === -1 && cz === 0
          ? 'international'
          : style;

  const baseBays = Math.max(4, Math.floor(config.buildingSize / METRIC.bayWidth));
  const setbackSteps =
    resolvedStyle === 'art-deco'
      ? floorCount >= 14
        ? 2
        : 1
      : resolvedStyle === 'beaux-arts'
        ? floorCount >= 16 && setbackSample > 0.6
          ? 1
          : 0
        : floorCount >= 18 && setbackSample > 0.5
          ? 1
          : 0;

  return {
    key: cellKey(cx, cz),
    cx,
    cz,
    centerX,
    centerZ,
    cellSize,
    isPark,
    building: {
      widthBays: baseBays,
      depthBays: baseBays,
      floorCount,
      setbackSteps,
      style: resolvedStyle,
      seed: Math.floor(seedSample * 0x7fffffff),
    },
  };
}

export function getVisibleCoords(
  centerX: number,
  centerZ: number,
  config: CityConfig,
): CellCoord[] {
  const { cx: originX, cz: originZ } = worldToCell(centerX, centerZ, config);
  const radius = config.viewRadius;
  const coords: CellCoord[] = [];

  for (let dx = -radius; dx <= radius; dx++) {
    for (let dz = -radius; dz <= radius; dz++) {
      coords.push({ cx: originX + dx, cz: originZ + dz });
    }
  }

  return coords;
}

export function diffCells(
  activeKeys: ReadonlySet<string>,
  desiredCoords: readonly CellCoord[],
): CellDiff {
  const desiredKeySet = new Set<string>();
  const toAdd: CellCoord[] = [];

  for (const coord of desiredCoords) {
    const key = cellKey(coord.cx, coord.cz);
    desiredKeySet.add(key);
    if (!activeKeys.has(key)) {
      toAdd.push(coord);
    }
  }

  const toRemove: string[] = [];
  for (const key of activeKeys) {
    if (!desiredKeySet.has(key)) {
      toRemove.push(key);
    }
  }

  return { toAdd, toRemove };
}
