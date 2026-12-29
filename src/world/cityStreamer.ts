import * as THREE from 'three';
import { CITY_CONFIG } from '../config/cityConfig';
import {
  buildGlobalInstancedBatches,
  disposeGlobalInstancedBatches,
} from './cityBatcher';
import { CityCellBuilder } from './cityBuilder';
import type { CityConfig } from './config';
import { cellKey, diffCells, generateCell, getVisibleCoords, worldToCell } from './cityLayout';

/**
 * Streams a bounded window of procedurally generated city cells around a world position.
 * Source cell groups are stored off-scene and collapsed into ONE global InstancedMesh per
 * unique (geometry, material) key so total WebGL draw calls stay strictly under 150.
 */
export class CityStreamer {
  readonly group = new THREE.Group();
  private readonly config: CityConfig;
  private readonly builder: CityCellBuilder;
  private readonly activeCells = new Map<string, THREE.Group>();
  private batchGroup: THREE.Group | null = null;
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
        this.builder.disposeCell(cellGroup);
        this.activeCells.delete(key);
      }
    }

    for (const coord of toAdd) {
      const cellData = generateCell(coord.cx, coord.cz, this.config);
      const cellGroup = this.builder.build(cellData);
      this.activeCells.set(cellData.key, cellGroup);
    }

    if (toAdd.length > 0 || toRemove.length > 0) {
      this.rebuildGlobalBatches();
      return true;
    }

    return false;
  }

  getActiveCellCount(): number {
    return this.activeCells.size;
  }

  /**
   * Returns one representative source cell group for single-building overlap checks.
   */
  getFirstCellGroup(): THREE.Group | undefined {
    return this.activeCells.values().next().value;
  }

  /** Applies live shader/material uniforms and mesh visibility toggles with zero rebuild. */
  applyLiveConfig(): void {
    this.builder.applyLiveConfig();

    if (!this.batchGroup) return;
    const showInteriors = CITY_CONFIG.interiors.enabled;
    const showPools = CITY_CONFIG.streetscape.enabled && CITY_CONFIG.streetscape.lightPoolsEnabled;
    const showCarShadows =
      CITY_CONFIG.streetscape.enabled &&
      CITY_CONFIG.streetscape.parkedCarsEnabled &&
      CITY_CONFIG.ultraRealism.carContactShadows;
    const litUpper = CITY_CONFIG.interiors.litRatioUpper;
    const litStorefront = CITY_CONFIG.interiors.litRatioStorefront;

    this.batchGroup.traverse((obj) => {
      if (obj.name.startsWith('interior-windows-')) {
        obj.visible = showInteriors;
        if (obj instanceof THREE.InstancedMesh) {
          const lightAttr = obj.geometry.getAttribute(
            'aLightState',
          ) as THREE.InstancedBufferAttribute | undefined;
          if (lightAttr) {
            const ratio = obj.name === 'interior-windows-storefront' ? litStorefront : litUpper;
            let changed = false;
            for (let i = 0; i < lightAttr.count; i++) {
              // Deterministic fast hash per window instance for live ratio updates.
              const h = (Math.imul(i + 1, 2654435761) >>> 0) / 0x100000000;
              const nextVal = h < ratio ? 1.0 : 0.0;
              if (lightAttr.getX(i) !== nextVal) {
                lightAttr.setX(i, nextVal);
                changed = true;
              }
            }
            if (changed) {
              lightAttr.needsUpdate = true;
            }
          }
        }
      } else if (obj.name === 'prop-lamp-pool') {
        obj.visible = showPools;
      } else if (obj.name === 'prop-car-contact-shadow') {
        obj.visible = showCarShadows;
      }
    });
  }

  /** Clears and rebuilds all active cells using the latest CITY_CONFIG parameters. */
  rebuildAll(worldX: number, worldZ: number): void {
    this.builder.rebuildCaches();
    for (const cellGroup of this.activeCells.values()) {
      this.builder.disposeCell(cellGroup);
    }
    this.activeCells.clear();
    this.lastCenterKey = null;
    this.update(worldX, worldZ);
    this.applyLiveConfig();
  }

  dispose(): void {
    if (this.batchGroup) {
      this.group.remove(this.batchGroup);
      disposeGlobalInstancedBatches(this.batchGroup);
      this.batchGroup = null;
    }
    for (const cellGroup of this.activeCells.values()) {
      this.builder.disposeCell(cellGroup);
    }
    this.activeCells.clear();
    this.builder.dispose();
  }

  private rebuildGlobalBatches(): void {
    if (this.batchGroup) {
      this.group.remove(this.batchGroup);
      disposeGlobalInstancedBatches(this.batchGroup);
    }
    this.batchGroup = buildGlobalInstancedBatches(this.activeCells.values());
    this.group.add(this.batchGroup);
    this.applyLiveConfig();
  }
}
