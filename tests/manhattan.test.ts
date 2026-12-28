import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import {
  ManhattanBuildingGenerator,
  computeTierLayout,
} from '../src/world/manhattan/ManhattanBuildingGenerator';
import {
  type ModuleGeometrySet,
  createBeltCourse,
  createCornerModule,
  createCrownModule,
  createEntranceBay,
  createFacadeProps,
  createRoofProps,
  createRusticatedWall,
  createSetbackCap,
  createSolidPier,
  createStorefrontBay,
  createWindowBay,
  disposeModuleSet,
} from '../src/world/manhattan/facadeFactories';
import { ARCHITECTURAL_STYLES, METRIC } from '../src/world/manhattan/types';

function expectNonEmptyModule(set: ModuleGeometrySet): void {
  const geometries = Object.values(set).filter(Boolean) as THREE.BufferGeometry[];
  expect(geometries.length).toBeGreaterThan(0);
  for (const g of geometries) {
    expect(g.attributes.position.count).toBeGreaterThan(0);
  }
  disposeModuleSet(set);
}

describe('Manhattan modular facade factories', () => {
  it('creates valid reusable geometry for every required factory and style', () => {
    for (const style of ARCHITECTURAL_STYLES) {
      expectNonEmptyModule(createWindowBay(style, 'standard'));
      expectNonEmptyModule(createWindowBay(style, 'narrow'));
      expectNonEmptyModule(createWindowBay(style, 'double'));
      expectNonEmptyModule(createSolidPier(style));
      expectNonEmptyModule(createCornerModule(style, false));
      expectNonEmptyModule(createCornerModule(style, true));
      expectNonEmptyModule(createEntranceBay(style));
      expectNonEmptyModule(createStorefrontBay(style));
      expectNonEmptyModule(createRusticatedWall(style));
      expectNonEmptyModule(createBeltCourse(style));
      expectNonEmptyModule(createSetbackCap(style));
      expectNonEmptyModule(createCrownModule(style));

      const fProps = createFacadeProps(style);
      expectNonEmptyModule(fProps.fireEscape);
      expectNonEmptyModule(fProps.acUnit);
      expectNonEmptyModule(fProps.wallSconce);
      expectNonEmptyModule(fProps.flagpole);

      const rProps = createRoofProps(style);
      expectNonEmptyModule(rProps.waterTower);
      expectNonEmptyModule(rProps.bulkhead);
      expectNonEmptyModule(rProps.hvac);
      expectNonEmptyModule(rProps.spire);
    }
  });
});

describe('computeTierLayout', () => {
  it('uses 5.0m base and 3.5m shaft floors with metric setbacks', () => {
    const layout = computeTierLayout({
      widthBays: 6,
      depthBays: 6,
      floorCount: 15,
      setbackSteps: 2,
      style: 'art-deco',
      seed: 7,
    });

    expect(layout.baseHeight).toBe(METRIC.baseFloorHeight);
    expect(layout.shaftTiers.length).toBeGreaterThanOrEqual(2);
    expect(layout.shaftTiers[0].widthBays).toBe(6);
    expect(layout.shaftTiers[1].widthBays).toBe(4);
    expect(layout.totalHeight).toBe(
      METRIC.baseFloorHeight + 14 * METRIC.shaftFloorHeight,
    );
  });
});

describe('ManhattanBuildingGenerator', () => {
  it('generates instanced meshes for all three styles and disposes cleanly', () => {
    const generator = new ManhattanBuildingGenerator();

    for (const style of ARCHITECTURAL_STYLES) {
      const building = generator.generate({
        widthBays: 6,
        depthBays: 6,
        floorCount: 10,
        setbackSteps: style === 'art-deco' ? 1 : 0,
        style,
        seed: 1234,
      });

      let instancedCount = 0;
      building.traverse((obj) => {
        if (obj instanceof THREE.InstancedMesh) {
          instancedCount += 1;
        }
      });

      expect(instancedCount).toBeGreaterThan(5);
    }

    generator.dispose();
  });
});
