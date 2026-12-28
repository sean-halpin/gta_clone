import * as THREE from 'three';
import { type CityConfig, getCellSize } from './config';
import type { CityCellData } from './cityLayout';
import {
  ManhattanBuildingGenerator,
  type WindowPlacement,
} from './manhattan/ManhattanBuildingGenerator';

export interface BuiltCityCell {
  group: THREE.Group;
  windows: WindowPlacement[];
  seed: number;
}

/**
 * Owns shared street geometry/material and the reusable ManhattanBuildingGenerator
 * so individual city cells stream in/out cheaply without leaking GPU resources.
 */
export class CityCellBuilder {
  private readonly streetGeometry: THREE.PlaneGeometry;
  private readonly streetMaterial: THREE.MeshLambertMaterial;
  private readonly buildingGenerator: ManhattanBuildingGenerator;

  constructor(config: CityConfig) {
    const cellSize = getCellSize(config);

    this.streetGeometry = new THREE.PlaneGeometry(cellSize, cellSize);
    this.streetGeometry.rotateX(-Math.PI / 2);

    this.streetMaterial = new THREE.MeshLambertMaterial({
      color: config.streetColor,
    });

    this.buildingGenerator = new ManhattanBuildingGenerator();
  }

  build(cell: CityCellData): BuiltCityCell {
    const group = new THREE.Group();
    group.name = `city-cell-${cell.key}`;
    group.position.set(cell.centerX, 0, cell.centerZ);

    const streetMesh = new THREE.Mesh(this.streetGeometry, this.streetMaterial);
    streetMesh.position.y = 0;
    group.add(streetMesh);

    const windows: WindowPlacement[] = [];
    const building = this.buildingGenerator.generate(cell.building, windows);
    group.add(building);

    // Convert window placements to world space for city-wide per-style batching.
    for (const w of windows) {
      w.x += cell.centerX;
      w.z += cell.centerZ;
    }

    return { group, windows, seed: cell.building.seed };
  }

  /**
   * Releases per-cell InstancedMesh matrix buffers when a cell leaves view.
   * Shared geometries and materials stay alive inside ManhattanBuildingGenerator.
   */
  disposeCell(group: THREE.Group): void {
    group.traverse((obj) => {
      if (obj instanceof THREE.InstancedMesh) {
        obj.dispose();
      }
    });
  }

  dispose(): void {
    this.streetGeometry.dispose();
    this.streetMaterial.dispose();
    this.buildingGenerator.dispose();
  }
}
