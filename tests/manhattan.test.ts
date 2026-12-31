import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import { CITY_CONFIG } from '../src/config/cityConfig';
import { CityCellBuilder } from '../src/world/cityBuilder';
import { generateCell } from '../src/world/cityLayout';
import { CityBatchPool } from '../src/world/cityBatchPool';
import { DEFAULT_CITY_CONFIG } from '../src/world/config';
import {
  ART_DECO_SPIRE_MIN_FLOORS,
  ManhattanBuildingGenerator,
  chooseArtDecoCrown,
  computeTierLayout,
} from '../src/world/manhattan/ManhattanBuildingGenerator';
import {
  type ModuleGeometrySet,
  createBeltCornerCap,
  createBeltCourse,
  createCornerModule,
  createCrownCornerCap,
  createCrownModule,
  createEntranceBay,
  createFacadeProps,
  createRoofProps,
  createRusticatedWall,
  createSetbackCap,
  createSetbackCornerCap,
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
      expectNonEmptyModule(createBeltCornerCap(style));
      expectNonEmptyModule(createSetbackCap(style));
      expectNonEmptyModule(createSetbackCornerCap(style));
      expectNonEmptyModule(createCrownModule(style));
      expectNonEmptyModule(createCrownCornerCap(style));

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

  it('prototypes single-quad Art Deco upper walls without changing the hero skirt or macro height', () => {
    const generator = new ManhattanBuildingGenerator();
    const config = { widthBays: 6, depthBays: 6, floorCount: 20, setbackSteps: 1, style: 'art-deco' as const, seed: 4201 };
    const previous = CITY_CONFIG.streaming.analyticArtDecoUpperWalls;
    const countTriangles = (root: THREE.Object3D, names: RegExp): number => {
      let total = 0;
      root.traverse((object) => {
        if (!(object instanceof THREE.Mesh) || !names.test(object.name)) return;
        const indexCount = object.geometry.index?.count ?? object.geometry.getAttribute('position')?.count ?? 0;
        total += Math.floor(indexCount / 3) * (object instanceof THREE.InstancedMesh ? object.count : 1);
      });
      return total;
    };
    const upperUploadBytes = (root: THREE.Object3D): number => {
      let total = 0;
      root.traverse((object) => {
        if (!(object instanceof THREE.Mesh)) return;
        const n = object.name;
        if (!/^(?:corner-|belt-|window-|spandrel-column-|pier-|interior-windows-art-deco|analytic-upper-wall)/.test(n)) return;
        const positionCount = object.geometry.getAttribute('position')?.count ?? 0;
        const indexCount = object.geometry.index?.count ?? positionCount;
        if (n.startsWith('interior-windows-') && object instanceof THREE.InstancedMesh) total += object.count * 100;
        else total += (positionCount * 28 + indexCount * 4) * (object instanceof THREE.InstancedMesh ? object.count : 1);
      });
      return total;
    };
    const lowerGeometrySnapshot = (root: THREE.Group): string => {
      root.updateMatrixWorld(true);
      const entries: unknown[] = [];
      const lowerLimit = METRIC.baseFloorHeight + 0.001;
      root.traverse((object) => {
        if (!(object instanceof THREE.Mesh)) return;
        const geometry = object.geometry;
        geometry.computeBoundingBox();
        if (!geometry.boundingBox) return;
        const add = (matrix: THREE.Matrix4, instanceIndex: number | null) => {
          const box = geometry.boundingBox!.clone().applyMatrix4(matrix);
          if (box.min.y < -0.001 || box.max.y > lowerLimit) return;
          entries.push({
            name: object.name,
            instanceIndex,
            matrix: matrix.toArray(),
            position: Array.from(geometry.getAttribute('position').array),
            normal: geometry.getAttribute('normal') ? Array.from(geometry.getAttribute('normal').array) : [],
            uv: geometry.getAttribute('uv') ? Array.from(geometry.getAttribute('uv').array) : [],
            index: geometry.index ? Array.from(geometry.index.array) : [],
            instanceColor: object instanceof THREE.InstancedMesh && object.instanceColor
              ? Array.from(object.instanceColor.array)
              : [],
          });
        };
        if (object instanceof THREE.InstancedMesh) {
          const instance = new THREE.Matrix4();
          for (let i = 0; i < object.count; i++) {
            object.getMatrixAt(i, instance);
            add(object.matrixWorld.clone().multiply(instance), i);
          }
        } else {
          add(object.matrixWorld, null);
        }
      });
      return JSON.stringify(entries);
    };
    try {
      CITY_CONFIG.streaming.analyticArtDecoUpperWalls = false;
      const detailed = generator.generate(config);
      const detailedLowerGeometry = lowerGeometrySnapshot(detailed);
      const detailedUpperTris = countTriangles(detailed, /^(?:corner-|belt-|window-|spandrel-column-|pier-|interior-windows-art-deco)/);
      const detailedSkirtTris = countTriangles(detailed, /^(?:entrance-|storefront-|rusticated-wall|storefront-awnings)/);
      const detailedBox = new THREE.Box3().setFromObject(detailed);

      CITY_CONFIG.streaming.analyticArtDecoUpperWalls = true;
      const analytic = generator.generate(config);
      const analyticLowerGeometry = lowerGeometrySnapshot(analytic);
      const analyticUpperTris = countTriangles(analytic, /^(?:corner-|belt-|window-|spandrel-column-|pier-|interior-windows-art-deco|analytic-upper-wall)/);
      const analyticSkirtTris = countTriangles(analytic, /^(?:entrance-|storefront-|rusticated-wall|storefront-awnings)/);
      const analyticBox = new THREE.Box3().setFromObject(analytic);
      console.log('analytic-upper-wall-prototype', {
        detailedUpperTris, analyticUpperTris, detailedSkirtTris, analyticSkirtTris,
        detailedUpperBytes: upperUploadBytes(detailed), analyticUpperBytes: upperUploadBytes(analytic),
      });
      const analyticQuads: THREE.Mesh[] = [];
      analytic.traverse((object) => { if (object instanceof THREE.Mesh && object.name === 'analytic-upper-wall') analyticQuads.push(object); });

      expect(analyticQuads).toHaveLength(8);
      expect(analyticUpperTris).toBeLessThanOrEqual(detailedUpperTris * 0.3);
      expect(analyticSkirtTris).toBe(detailedSkirtTris);
      expect(analyticLowerGeometry).toBe(detailedLowerGeometry);
      expect(analyticBox.min.y).toBeCloseTo(detailedBox.min.y, 5);
      expect(analyticBox.max.y).toBeCloseTo(detailedBox.max.y, 5);
      expect(analyticBox.min.x).toBeCloseTo(detailedBox.min.x, 3);
      expect(analyticBox.max.x).toBeCloseTo(detailedBox.max.x, 3);
    } finally {
      CITY_CONFIG.streaming.analyticArtDecoUpperWalls = previous;
      generator.dispose();
    }
  });

  it('measures packed whole-cell upload savings for the Art Deco upper-wall prototype', () => {
    const previous = CITY_CONFIG.streaming.analyticArtDecoUpperWalls;
    const measureCellUpload = (analytic: boolean): number => {
      CITY_CONFIG.streaming.analyticArtDecoUpperWalls = analytic;
      const builder = new CityCellBuilder(DEFAULT_CITY_CONFIG);
      const cell = builder.build(generateCell(0, 0, DEFAULT_CITY_CONFIG));
      const pool = new CityBatchPool();
      const propSlots = new Map();
      const fadeBuffers = new Map();
      try {
        const uploadedBytes = pool.setChunk(cell.name.replace('city-cell-', ''), cell, 7, 1, new Map(), propSlots, fadeBuffers);
        expect(pool.getChunkPayloadBytes('0,0')).toBe(uploadedBytes);
        return uploadedBytes;
      } finally {
        pool.clear(propSlots, fadeBuffers);
        builder.disposeCell(cell);
        builder.dispose();
      }
    };
    try {
      const detailedBytes = measureCellUpload(false);
      const analyticBytes = measureCellUpload(true);
      const savedBytes = detailedBytes - analyticBytes;
      console.log('analytic-upper-cell-upload', { detailedBytes, analyticBytes, savedBytes });
      expect(savedBytes).toBeGreaterThan(180 * 1024);
    } finally {
      CITY_CONFIG.streaming.analyticArtDecoUpperWalls = previous;
    }
  });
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
      const baseCore = building.getObjectByName('building-base-core') as THREE.Mesh | undefined;
      const roof = building.getObjectByName('building-roof-slab') as THREE.Mesh | undefined;
      const core = building.getObjectByName('building-core') as THREE.Mesh | undefined;
      expect(baseCore?.castShadow).toBe(false);
      expect(baseCore?.receiveShadow).toBe(true);
      expect(roof?.castShadow).toBe(false);
      expect(roof?.receiveShadow).toBe(true);
      expect(core?.castShadow).toBe(true);
      building.traverse((obj) => {
        if (obj instanceof THREE.InstancedMesh) {
          instancedCount += 1;
        }
      });

      expect(instancedCount).toBeGreaterThan(5);
    }

    generator.dispose();
  });

  it('keeps setbackCap compact and avoids overlapping setback/crown parapets', () => {
    for (const style of ARCHITECTURAL_STYLES) {
      const cap = createSetbackCap(style);
      const box = new THREE.Box3();
      for (const geometry of Object.values(cap)) {
        if (!geometry) continue;
        geometry.computeBoundingBox();
        box.union(geometry.boundingBox!);
      }
      expect(box.min.z).toBeGreaterThanOrEqual(-0.1);
      expect(box.max.z).toBeLessThanOrEqual(0.8);
      disposeModuleSet(cap);
    }

    const generator = new ManhattanBuildingGenerator();
    // 1 setback step: lower tier = 6x6 (24 perimeter bays), top tier = 4x4 (16 perimeter bays).
    const building = generator.generate({
      widthBays: 6,
      depthBays: 6,
      floorCount: 14,
      setbackSteps: 1,
      style: 'art-deco',
      seed: 99,
    });

    const setbackMesh = building.getObjectByName('setback-cap-trim') as THREE.InstancedMesh | undefined;
    const crownMesh = building.getObjectByName('crown-wall') as THREE.InstancedMesh | undefined;
    expect(setbackMesh?.count).toBe(24);
    expect(crownMesh?.count).toBe(16);

    generator.dispose();
  });

  it('gates Art Deco spires by height and probability and diversifies crown types', () => {
    // 1. Mid-rise Art Deco buildings (< 28 floors) must NEVER generate spires.
    let midSpireCount = 0;
    let midZigguratCount = 0;
    let midParapetCount = 0;
    for (let i = 0; i < 200; i++) {
      let s = i * 7919 + 1;
      const rng = () => {
        s = (s * 1664525 + 1013904223) >>> 0;
        return s / 0x100000000;
      };
      const decision = chooseArtDecoCrown(16, rng, 16);
      if (decision.type === 'spire') midSpireCount += 1;
      else if (decision.type === 'ziggurat') midZigguratCount += 1;
      else midParapetCount += 1;
    }
    expect(midSpireCount).toBe(0);
    expect(midZigguratCount).toBeGreaterThan(0);
    expect(midParapetCount).toBeGreaterThan(midZigguratCount);

    // 2. Tall Art Deco towers (>= 28 floors) show all three crown types with rare varied spires.
    let tallSpireCount = 0;
    let tallZigguratCount = 0;
    let tallParapetCount = 0;
    for (let i = 0; i < 400; i++) {
      let s = i * 7919 + 17;
      const rng = () => {
        s = (s * 1664525 + 1013904223) >>> 0;
        return s / 0x100000000;
      };
      const decision = chooseArtDecoCrown(ART_DECO_SPIRE_MIN_FLOORS + 2, rng, 16);
      if (decision.type === 'spire') {
        tallSpireCount += 1;
        expect(decision.spireHeight).toBeGreaterThanOrEqual(8.0);
        expect(decision.spireHeight).toBeLessThanOrEqual(22.0);
        expect([1, 2]).toContain(decision.baseTierCount);
        expect(decision.spireRadius).toBeGreaterThan(0);
      } else if (decision.type === 'ziggurat') {
        tallZigguratCount += 1;
      } else {
        tallParapetCount += 1;
      }
    }
    expect(tallSpireCount).toBeGreaterThan(0);
    expect(tallSpireCount / 400).toBeLessThanOrEqual(0.2);
    expect(tallZigguratCount).toBeGreaterThan(0);
    expect(tallParapetCount).toBeGreaterThan(tallZigguratCount);
  });

  it('uses diverse crowns on Art Deco (no water tower), overhanging cornice on Beaux-Arts, and curtain wall on International', () => {
    const generator = new ManhattanBuildingGenerator();

    // Mid-rise Art Deco (16 floors) must never spawn a needle spire or water tower.
    const midDeco = generator.generate({
      widthBays: 6,
      depthBays: 6,
      floorCount: 16,
      setbackSteps: 1,
      style: 'art-deco',
      seed: 42,
    });
    expect(midDeco.getObjectByName('roof-water-tower-wood')).toBeUndefined();
    expect(midDeco.getObjectByName('roof-spire-accent')).toBeUndefined();

    const intl = generator.generate({
      widthBays: 6,
      depthBays: 6,
      floorCount: 12,
      setbackSteps: 0,
      style: 'international',
      seed: 42,
    });
    expect(intl.getObjectByName('corner-wall')).toBeUndefined();

    const beauxCrown = createCrownModule('beaux-arts');
    const crownBox = new THREE.Box3();
    for (const geometry of Object.values(beauxCrown)) {
      if (!geometry) continue;
      geometry.computeBoundingBox();
      crownBox.union(geometry.boundingBox!);
    }
    expect(crownBox.max.z).toBeGreaterThanOrEqual(1.0);
    disposeModuleSet(beauxCrown);

    // Closed 90-degree corner caps must be emitted on Beaux-Arts buildings.
    const beaux = generator.generate({
      widthBays: 6,
      depthBays: 6,
      floorCount: 10,
      setbackSteps: 0,
      style: 'beaux-arts',
      seed: 11,
    });
    expect((beaux.getObjectByName('belt-corner-trim') as THREE.InstancedMesh).count).toBeGreaterThanOrEqual(4);
    expect((beaux.getObjectByName('crown-corner-trim') as THREE.InstancedMesh).count).toBe(4);

    generator.dispose();
  });
});
