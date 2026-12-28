import * as THREE from 'three';
import { CITY_CONFIG } from '../config/cityConfig';
import { CityCellBuilder } from './cityBuilder';
import type { CityConfig } from './config';
import { cellKey, diffCells, generateCell, getVisibleCoords, worldToCell } from './cityLayout';

/**
 * Streams a bounded window of procedurally generated city cells around a world position.
 * Each cell group contains both its building shell and its per-style interior-mapped window
 * InstancedMesh so mounting, culling, and unloading happen atomically in the same frame.
 */
export class CityStreamer {
  readonly group = new THREE.Group();
  private readonly config: CityConfig;
  private readonly builder: CityCellBuilder;
  private readonly activeCells = new Map<string, THREE.Group>();
  private lastCenterKey: string | null = null;

  constructor(config: CityConfig) {
    this.config = config;
    this.builder = new CityCellBuilder(config);
    this.group.name = 'city-streamer';
  }

  /**
   * Streams cells around (worldX, worldZ). Returns true if any cell was added or removed
   * so callers using on-demand shadow maps can trigger `renderer.shadowMap.needsUpdate = true`.
   */
  update(worldX: number, worldZ: number): boolean {
    const center = worldToCell(worldX, worldZ, this.config);
    const centerKey = cellKey(center.cx, center.cz);
    if (centerKey === this.lastCenterKey) {
      return false;
    }
    this.lastCenterKey = centerKey;

    const desiredCoords = getVisibleCoords(worldX, worldZ, this.config);
    const activeKeys = new Set(this.activeCells.keys());
    const { toAdd, toRemove } = diffCells(activeKeys, desiredCoords);

    for (const key of toRemove) {
      const cellGroup = this.activeCells.get(key);
      if (cellGroup) {
        this.group.remove(cellGroup);
        this.builder.disposeCell(cellGroup);
        this.activeCells.delete(key);
      }
    }

    for (const coord of toAdd) {
      const cellData = generateCell(coord.cx, coord.cz, this.config);
      const cellGroup = this.builder.build(cellData);
      this.group.add(cellGroup);
      this.activeCells.set(cellData.key, cellGroup);
    }

    return toAdd.length > 0 || toRemove.length > 0;
  }

  getActiveCellCount(): number {
    return this.activeCells.size;
  }

  /** Applies live shader/material uniforms and mesh visibility toggles with zero rebuild. */
  applyLiveConfig(): void {
    this.builder.applyLiveConfig();

    const showInteriors = CITY_CONFIG.interiors.enabled;
    const showPools = CITY_CONFIG.streetscape.enabled && CITY_CONFIG.streetscape.lightPoolsEnabled;
    for (const cellGroup of this.activeCells.values()) {
      cellGroup.traverse((obj) => {
        if (obj.name.startsWith('interior-windows-')) {
          obj.visible = showInteriors;
        } else if (obj.name === 'prop-lamp-pool') {
          obj.visible = showPools;
        }
      });
    }
  }

  /** Clears and rebuilds all active cells using the latest CITY_CONFIG parameters. */
  rebuildAll(worldX: number, worldZ: number): void {
    this.builder.rebuildCaches();
    for (const cellGroup of this.activeCells.values()) {
      this.group.remove(cellGroup);
      this.builder.disposeCell(cellGroup);
    }
    this.activeCells.clear();
    this.lastCenterKey = null;
    this.update(worldX, worldZ);
    this.applyLiveConfig();
  }

  dispose(): void {
    for (const cellGroup of this.activeCells.values()) {
      this.group.remove(cellGroup);
      this.builder.disposeCell(cellGroup);
    }
    this.activeCells.clear();
    this.builder.dispose();
  }
}
