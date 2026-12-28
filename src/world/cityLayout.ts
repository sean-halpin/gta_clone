import { type CityConfig, getCellSize } from './config';
import { hashCell } from './rng';

export interface CellCoord {
  cx: number;
  cz: number;
}

export interface BuildingData {
  x: number;
  z: number;
  size: number;
  height: number;
  color: number;
}

export interface CityCellData {
  key: string;
  cx: number;
  cz: number;
  centerX: number;
  centerZ: number;
  cellSize: number;
  building: BuildingData;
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

export function generateCell(cx: number, cz: number, config: CityConfig): CityCellData {
  const cellSize = getCellSize(config);
  const centerX = cx * cellSize;
  const centerZ = cz * cellSize;

  const heightSample = hashCell(config.seed, cx, cz, 1);
  const colorSample = hashCell(config.seed, cx, cz, 2);

  const height =
    config.minHeight + heightSample * (config.maxHeight - config.minHeight);
  const colorIndex = Math.floor(colorSample * config.buildingColors.length) % config.buildingColors.length;

  return {
    key: cellKey(cx, cz),
    cx,
    cz,
    centerX,
    centerZ,
    cellSize,
    building: {
      x: centerX,
      z: centerZ,
      size: config.buildingSize,
      height,
      color: config.buildingColors[colorIndex],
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
