import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import {
  ART_DECO_SPIRE_MIN_FLOORS,
  ManhattanBuildingGenerator,
  chooseArtDecoCrown,
  computeRooftopSilhouetteBoxes,
  computeTierLayout,
  type WindowPlacement,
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

  it('omits only roof-covered top and bottom faces inside setback parapet backing', () => {
    const triangleCount = (set: ModuleGeometrySet) =>
      Object.values(set).reduce((sum, geometry) => {
        if (!geometry) return sum;
        const indexCount = geometry.index?.count ?? geometry.getAttribute('position').count;
        return sum + Math.floor(indexCount / 3);
      }, 0);

    for (const style of ARCHITECTURAL_STYLES) {
      // One open-ended 12-triangle wall (8 side triangles) plus the unchanged
      // closed 12-triangle coping cap.
      const setback = createSetbackCap(style);
      expect(triangleCount(setback)).toBe(20);
      disposeModuleSet(setback);

      const corner = createSetbackCornerCap(style);
      expect(triangleCount(corner)).toBe(style === 'art-deco' ? 32 : 20);
      disposeModuleSet(corner);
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

  it('keeps Art Deco upper facades fully 3D with every perimeter bay represented', () => {
    const generator = new ManhattanBuildingGenerator();
    const config = { widthBays: 6, depthBays: 6, floorCount: 20, setbackSteps: 1, style: 'art-deco' as const, seed: 4201 };
    const windows: WindowPlacement[] = [];
    try {
      const building = generator.generate(config, windows);
      const names = new Set<string>();
      let upperTriangles = 0;
      building.traverse((object) => {
        if (!(object instanceof THREE.Mesh)) return;
        names.add(object.name);
        if (!/^(?:corner-|belt-|window-|spandrel-column-|pier-|interior-windows-art-deco)/.test(object.name)) return;
        const indexCount = object.geometry.index?.count ?? object.geometry.getAttribute('position')?.count ?? 0;
        upperTriangles += Math.floor(indexCount / 3) * (object instanceof THREE.InstancedMesh ? object.count : 1);
      });
      const layout = computeTierLayout(config);
      const expectedFacadeBays = layout.shaftTiers.reduce(
        (sum, tier) => sum + (2 * tier.widthBays + 2 * tier.depthBays) * tier.floors,
        0,
      );
      const expectedTop = Math.max(
        layout.totalHeight,
        ...computeRooftopSilhouetteBoxes(config, layout).map((box) => box.bottomY + box.height),
      );
      const bounds = new THREE.Box3().setFromObject(building);
      expect(names.has('analytic-upper-wall')).toBe(false);
      expect([...names].some((name) => name.startsWith('pier-'))).toBe(true);
      expect([...names].some((name) => name.startsWith('spandrel-column-'))).toBe(true);
      expect([...names].some((name) => name.startsWith('window-'))).toBe(true);
      expect(windows).toHaveLength(expectedFacadeBays);
      expect(upperTriangles).toBeGreaterThan(3_000);
      expect(bounds.min.y).toBeCloseTo(0, 5);
      expect(Math.abs(bounds.max.y - expectedTop)).toBeLessThan(expectedTop * 0.01);
    } finally {
      generator.dispose();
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
      const horizontalFaceCount = (mesh: THREE.Mesh | undefined, up: boolean): number => {
        const geometry = mesh?.geometry;
        const normal = geometry?.getAttribute('normal');
        const index = geometry?.getIndex();
        if (!normal || !index) return 0;
        let count = 0;
        for (let i = 0; i < index.count; i += 3) {
          const y = (normal.getY(index.getX(i)) + normal.getY(index.getX(i + 1)) + normal.getY(index.getX(i + 2))) / 3;
          if (up ? y > 0.5 : y < -0.5) count++;
        }
        return count;
      };
      expect(baseCore?.castShadow).toBe(false);
      expect(baseCore?.receiveShadow).toBe(true);
      expect(roof?.castShadow).toBe(true);
      expect(roof?.receiveShadow).toBe(true);
      expect(core?.castShadow).toBe(true);
      expect(horizontalFaceCount(baseCore, false)).toBe(0);
      expect(horizontalFaceCount(baseCore, true)).toBe(0);
      expect(horizontalFaceCount(core, false)).toBe(0);
      // Shaft core strips its hidden top face (covered by the shadow-casting roof slab)
      // to eliminate the 0.02m near-coplanar Z-fighting surface from aerial cameras.
      expect(horizontalFaceCount(core, true)).toBe(0);
      expect(horizontalFaceCount(roof, true)).toBeGreaterThan(0);
      if (core && roof) {
        const coreBottom = core.position.y - core.scale.y * 0.5;
        const coreTop = core.position.y + core.scale.y * 0.5;
        const roofBottom = roof.position.y - roof.scale.y * 0.5;
        expect(coreBottom).toBeCloseTo(0, 4);
        expect(roofBottom).toBeLessThan(coreTop);
        expect(roof.scale.x).toBeGreaterThan(core.scale.x);
        expect(roof.scale.z).toBeGreaterThan(core.scale.z);
      }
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

  it('caps storefront and flagpole awning albedo, keeps matte roughness, zero daytime emissive, and vertex colors', () => {
    const generator = new ManhattanBuildingGenerator();
    const srgbColor = new THREE.Color();

    for (const style of ARCHITECTURAL_STYLES) {
      const building = generator.generate({
        widthBays: 6,
        depthBays: 6,
        floorCount: 10,
        setbackSteps: 0,
        style,
        seed: 77,
      });

      const awningMeshes: THREE.Mesh[] = [];
      building.traverse((obj) => {
        if (obj instanceof THREE.Mesh && obj.name.includes('awning')) {
          awningMeshes.push(obj);
        }
      });

      for (const mesh of awningMeshes) {
        expect(mesh.receiveShadow).toBe(true);
        const mat = mesh.material as THREE.MeshStandardMaterial;
        expect(mat.roughness).toBeGreaterThanOrEqual(0.8);
        expect(mat.metalness).toBe(0);
        expect(mat.emissiveIntensity).toBe(0);
        expect(mat.vertexColors).toBe(true);
        // Albedo capped <= 0.78 sRGB so awnings never blow out past bloom threshold.
        srgbColor.copy(mat.color).convertLinearToSRGB();
        expect(Math.max(srgbColor.r, srgbColor.g, srgbColor.b)).toBeLessThanOrEqual(0.79);
      }

      const styleAwning = generator.materials.get(style).awning;
      expect(styleAwning.roughness).toBeGreaterThanOrEqual(0.8);
      expect(styleAwning.metalness).toBe(0);
      expect(styleAwning.emissiveIntensity).toBe(0);
      expect(styleAwning.vertexColors).toBe(true);
    }

    generator.dispose();
  });

  it('seals every building archetype shadow-casting occluder continuously from y=0 to totalHeight', () => {
    const generator = new ManhattanBuildingGenerator();

    for (const style of ARCHITECTURAL_STYLES) {
      const config = {
        widthBays: 6,
        depthBays: 6,
        floorCount: 14,
        setbackSteps: style === 'art-deco' ? 2 : 1,
        style,
        seed: 314,
      };
      const layout = computeTierLayout(config);
      const building = generator.generate(config);

      const intervals: Array<[number, number]> = [];
      building.traverse((obj) => {
        if (obj instanceof THREE.Mesh && obj.castShadow && obj.name === 'building-core') {
          const minY = obj.position.y - obj.scale.y * 0.5;
          const maxY = obj.position.y + obj.scale.y * 0.5;
          intervals.push([minY, maxY]);
        }
      });

      expect(intervals.length).toBeGreaterThan(0);
      intervals.sort((a, b) => a[0] - b[0]);
      expect(intervals[0][0]).toBeCloseTo(0, 4);
      let coveredTop = intervals[0][1];
      for (let i = 1; i < intervals.length; i++) {
        // No vertical gap allowed between consecutive shadow-casting tiers.
        expect(intervals[i][0]).toBeLessThanOrEqual(coveredTop + 1e-3);
        coveredTop = Math.max(coveredTop, intervals[i][1]);
      }
      expect(coveredTop).toBeCloseTo(layout.totalHeight, 3);
    }

    generator.dispose();
  });
});
