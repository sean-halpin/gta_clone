import * as THREE from 'three';
import { type BuiltCityCell, CityCellBuilder } from './cityBuilder';
import type { CityConfig } from './config';
import { cellKey, diffCells, generateCell, getVisibleCoords, worldToCell } from './cityLayout';
import {
  StyleWindowBatch,
  createWindowRng,
} from './manhattan/interiorWindows';
import { ARCHITECTURAL_STYLES, type ArchitecturalStyle } from './manhattan/types';

/**
 * Streams a bounded window of procedurally generated city cells around a world position.
 * Groups all interior-mapped windows across the scene into just one InstancedMesh per style.
 */
export class CityStreamer {
  readonly group = new THREE.Group();
  private readonly config: CityConfig;
  private readonly builder: CityCellBuilder;
  private readonly activeCells = new Map<string, BuiltCityCell>();
  private readonly windowBatches = new Map<ArchitecturalStyle, StyleWindowBatch>();
  private readonly windowMeshes = new Map<ArchitecturalStyle, THREE.InstancedMesh>();
  private readonly tmpPos = new THREE.Vector3();
  private lastCenterKey: string | null = null;

  constructor(config: CityConfig) {
    this.config = config;
    this.builder = new CityCellBuilder(config);
    this.group.name = 'city-streamer';

    for (const style of ARCHITECTURAL_STYLES) {
      this.windowBatches.set(style, new StyleWindowBatch(style));
    }
  }

  update(worldX: number, worldZ: number): void {
    const center = worldToCell(worldX, worldZ, this.config);
    const centerKey = cellKey(center.cx, center.cz);
    if (centerKey === this.lastCenterKey) {
      return;
    }
    this.lastCenterKey = centerKey;

    const desiredCoords = getVisibleCoords(worldX, worldZ, this.config);
    const activeKeys = new Set(this.activeCells.keys());
    const { toAdd, toRemove } = diffCells(activeKeys, desiredCoords);

    for (const key of toRemove) {
      const cell = this.activeCells.get(key);
      if (cell) {
        this.group.remove(cell.group);
        this.builder.disposeCell(cell.group);
        this.activeCells.delete(key);
      }
    }

    for (const coord of toAdd) {
      const cellData = generateCell(coord.cx, coord.cz, this.config);
      const cell = this.builder.build(cellData);
      this.group.add(cell.group);
      this.activeCells.set(cellData.key, cell);
    }

    if (toAdd.length > 0 || toRemove.length > 0) {
      this.rebuildWindowBatches();
    }
  }

  getActiveCellCount(): number {
    return this.activeCells.size;
  }

  dispose(): void {
    for (const cell of this.activeCells.values()) {
      this.group.remove(cell.group);
      this.builder.disposeCell(cell.group);
    }
    this.activeCells.clear();

    for (const mesh of this.windowMeshes.values()) {
      this.group.remove(mesh);
      mesh.geometry.dispose();
      mesh.dispose();
    }
    this.windowMeshes.clear();

    for (const batch of this.windowBatches.values()) {
      batch.dispose();
    }
    this.windowBatches.clear();

    this.builder.dispose();
  }

  private rebuildWindowBatches(): void {
    for (const mesh of this.windowMeshes.values()) {
      this.group.remove(mesh);
      mesh.geometry.dispose();
      mesh.dispose();
    }
    this.windowMeshes.clear();

    for (const batch of this.windowBatches.values()) {
      batch.clear();
    }

    for (const cell of this.activeCells.values()) {
      const rng = createWindowRng(cell.seed ^ 0x9e3779b9);
      for (const wp of cell.windows) {
        const batch = this.windowBatches.get(wp.style);
        if (!batch) continue;
        this.tmpPos.set(wp.x, wp.y, wp.z);
        batch.addWindow(this.tmpPos, wp.rotY, rng);
      }
    }

    for (const [style, batch] of this.windowBatches.entries()) {
      const mesh = batch.finalize();
      if (mesh) {
        this.group.add(mesh);
        this.windowMeshes.set(style, mesh);
      }
    }
  }
}
