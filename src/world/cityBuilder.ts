import * as THREE from 'three';
import { type CityConfig, getCellSize } from './config';
import type { CityCellData } from './cityLayout';
import {
  ManhattanBuildingGenerator,
  type WindowPlacement,
} from './manhattan/ManhattanBuildingGenerator';
import {
  type SharedWindowStyleAssets,
  StyleWindowBatch,
  createSharedWindowStyleAssets,
  createWindowRng,
  disposeSharedWindowStyleAssets,
} from './manhattan/interiorWindows';
import { ARCHITECTURAL_STYLES, type ArchitecturalStyle } from './manhattan/types';

/**
 * Owns shared street geometry/material, shared per-style window shader/atlas assets,
 * and the reusable ManhattanBuildingGenerator. Each built chunk mounts BOTH its building
 * shell and its frustum-culled per-style window InstancedMesh in the same synchronous group.
 */
export class CityCellBuilder {
  private readonly streetGeometry: THREE.PlaneGeometry;
  private readonly streetMaterial: THREE.MeshLambertMaterial;
  private readonly buildingGenerator: ManhattanBuildingGenerator;
  private readonly windowAssets = new Map<ArchitecturalStyle, SharedWindowStyleAssets>();
  private readonly tmpPos = new THREE.Vector3();

  constructor(config: CityConfig) {
    const cellSize = getCellSize(config);

    this.streetGeometry = new THREE.PlaneGeometry(cellSize, cellSize);
    this.streetGeometry.rotateX(-Math.PI / 2);

    this.streetMaterial = new THREE.MeshLambertMaterial({
      color: config.streetColor,
    });

    this.buildingGenerator = new ManhattanBuildingGenerator();

    for (const style of ARCHITECTURAL_STYLES) {
      this.windowAssets.set(style, createSharedWindowStyleAssets(style));
    }
  }

  build(cell: CityCellData): THREE.Group {
    const group = new THREE.Group();
    group.name = `city-cell-${cell.key}`;
    group.position.set(cell.centerX, 0, cell.centerZ);

    const streetMesh = new THREE.Mesh(this.streetGeometry, this.streetMaterial);
    streetMesh.position.y = 0;
    streetMesh.castShadow = false;
    streetMesh.receiveShadow = true;
    group.add(streetMesh);

    const windows: WindowPlacement[] = [];
    const building = this.buildingGenerator.generate(cell.building, windows);
    group.add(building);

    // Build chunk-local window InstancedMesh batches (one per style present in this chunk)
    // and attach them to the same group for atomic mount/hide/unload visibility.
    if (windows.length > 0) {
      const styleBatches = new Map<ArchitecturalStyle, StyleWindowBatch>();
      const rng = createWindowRng(cell.building.seed ^ 0x9e3779b9);

      for (const wp of windows) {
        let batch = styleBatches.get(wp.style);
        if (!batch) {
          batch = new StyleWindowBatch(wp.style, this.windowAssets.get(wp.style));
          styleBatches.set(wp.style, batch);
        }
        this.tmpPos.set(wp.x, wp.y, wp.z);
        batch.addWindow(this.tmpPos, wp.rotY, rng);
      }

      for (const batch of styleBatches.values()) {
        const mesh = batch.finalize();
        if (mesh) {
          group.add(mesh);
        }
        // Only clears batch arrays; shared geometry/material/texture stay alive.
        batch.dispose();
      }
    }

    return group;
  }

  /**
   * Releases ONLY chunk-specific InstancedMesh instance buffers when unloading a chunk.
   * Shared style geometries, materials, and procedural textures remain alive.
   */
  disposeCell(group: THREE.Group): void {
    group.traverse((obj) => {
      if (obj instanceof THREE.InstancedMesh) {
        if (obj.name.startsWith('interior-windows-')) {
          obj.geometry.dispose();
        }
        obj.dispose();
      }
    });
  }

  dispose(): void {
    this.streetGeometry.dispose();
    this.streetMaterial.dispose();
    this.buildingGenerator.dispose();
    for (const assets of this.windowAssets.values()) {
      disposeSharedWindowStyleAssets(assets);
    }
    this.windowAssets.clear();
  }
}
