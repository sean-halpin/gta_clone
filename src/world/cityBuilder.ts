import * as THREE from 'three';
import { type CityConfig, getCellSize } from './config';
import type { CityCellData } from './cityLayout';

/**
 * Owns shared geometries and materials for city cells so individual
 * cells can be added and removed cheaply without leaking GPU resources.
 */
export class CityCellBuilder {
  private readonly streetGeometry: THREE.PlaneGeometry;
  private readonly buildingGeometry: THREE.BoxGeometry;
  private readonly streetMaterial: THREE.MeshLambertMaterial;
  private readonly buildingMaterials: Map<number, THREE.MeshLambertMaterial>;

  constructor(config: CityConfig) {
    const cellSize = getCellSize(config);

    this.streetGeometry = new THREE.PlaneGeometry(cellSize, cellSize);
    this.streetGeometry.rotateX(-Math.PI / 2);

    this.buildingGeometry = new THREE.BoxGeometry(1, 1, 1);

    this.streetMaterial = new THREE.MeshLambertMaterial({
      color: config.streetColor,
    });

    this.buildingMaterials = new Map();
    for (const color of config.buildingColors) {
      this.buildingMaterials.set(color, new THREE.MeshLambertMaterial({ color }));
    }
  }

  build(cell: CityCellData): THREE.Group {
    const group = new THREE.Group();
    group.name = `city-cell-${cell.key}`;
    group.position.set(cell.centerX, 0, cell.centerZ);

    const streetMesh = new THREE.Mesh(this.streetGeometry, this.streetMaterial);
    streetMesh.position.y = 0;
    group.add(streetMesh);

    const { size, height, color } = cell.building;
    const buildingMaterial =
      this.buildingMaterials.get(color) ?? this.createFallbackMaterial(color);

    const buildingMesh = new THREE.Mesh(this.buildingGeometry, buildingMaterial);
    buildingMesh.scale.set(size, height, size);
    buildingMesh.position.y = height / 2;
    group.add(buildingMesh);

    return group;
  }

  dispose(): void {
    this.streetGeometry.dispose();
    this.buildingGeometry.dispose();
    this.streetMaterial.dispose();
    for (const material of this.buildingMaterials.values()) {
      material.dispose();
    }
    this.buildingMaterials.clear();
  }

  private createFallbackMaterial(color: number): THREE.MeshLambertMaterial {
    const material = new THREE.MeshLambertMaterial({ color });
    this.buildingMaterials.set(color, material);
    return material;
  }
}
