import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import { CITY_CONFIG } from '../src/config/cityConfig';
import { CityCellBuilder } from '../src/world/cityBuilder';
import { generateCell } from '../src/world/cityLayout';
import { DEFAULT_CITY_CONFIG } from '../src/world/config';
import { createSportCoupeGeometry } from '../src/world/sportCoupe';
import { STREET_ELEVATION, StreetscapeLibrary } from '../src/world/streetscape';
import { TREE_ATLAS_REGIONS, createStreetTreeGeometry, createTreeAtlasTexture } from '../src/world/trees';

describe('streetscape', () => {
  it('enforces metric elevation hierarchy, curb lamps, light pools, exclusive signals, and zero PointLights', () => {
    expect(STREET_ELEVATION.roadY).toBe(0.0);
    expect(STREET_ELEVATION.markingsY).toBe(0.01);
    expect(STREET_ELEVATION.sidewalkHeight).toBe(0.15);
    expect(STREET_ELEVATION.lampCurbInset).toBe(0.45);

    const lib = new StreetscapeLibrary(DEFAULT_CITY_CONFIG);
    const street = lib.buildCellStreetscape(42);

    let instancedCount = 0;
    let pointLights = 0;
    let hasPolygonOffsetMarkings = false;
    let hasAdditiveLightPool = false;

    street.traverse((obj) => {
      if (obj instanceof THREE.PointLight) {
        pointLights += 1;
      }
      if (obj instanceof THREE.InstancedMesh) {
        instancedCount += 1;
        expect(obj.castShadow).toBe(false);
        expect(obj.receiveShadow).toBe(true);
        if (obj.name === 'prop-lamp-pool') {
          const mat = obj.material as THREE.ShaderMaterial;
          expect(mat.blending).toBe(THREE.AdditiveBlending);
          expect(mat.depthWrite).toBe(false);
          expect(mat.uniforms.uFadeStart.value).toBe(45.0);
          expect(mat.uniforms.uFadeEnd.value).toBe(65.0);
          hasAdditiveLightPool = true;
        }
      }
      if (obj instanceof THREE.Mesh && obj.position.y === STREET_ELEVATION.markingsY) {
        const mat = obj.material as THREE.Material;
        if (mat.polygonOffset) {
          hasPolygonOffsetMarkings = true;
        }
      }
    });

    // Exclusive traffic signal states: Avenue = green lit, Cross = red lit.
    const aveGreen = (street.getObjectByName('prop-signal-green-ave') as THREE.InstancedMesh)
      .material as THREE.MeshStandardMaterial;
    const crossRed = (street.getObjectByName('prop-signal-red-cross') as THREE.InstancedMesh)
      .material as THREE.MeshStandardMaterial;

    expect(aveGreen.emissiveIntensity).toBe(3.0);
    expect(crossRed.emissiveIntensity).toBe(3.0);

    expect(street.getObjectByName('prop-lamp-lens')).toBeDefined();
    expect(street.getObjectByName('prop-lamp-cone')).toBeDefined();
    expect(street.getObjectByName('prop-signal-spill')).toBeDefined();
    expect(street.getObjectByName('prop-street-sign-ave')).toBeDefined();
    expect(street.getObjectByName('prop-street-sign-cross')).toBeDefined();
    expect(street.getObjectByName('prop-manhole')).toBeDefined();
    expect(street.getObjectByName('prop-storm-grate')).toBeDefined();
    expect(street.getObjectByName('prop-trash-bin')).toBeDefined();

    const treeMesh = street.getObjectByName('prop-tree-canopy') as THREE.InstancedMesh;
    expect(treeMesh).toBeDefined();
    const treeGeom = treeMesh.geometry;
    const impostorAttr = treeGeom.getAttribute('aTreeImpostor');
    const foliageAttr = treeGeom.getAttribute('aTreeFoliage');
    expect(impostorAttr).toBeDefined();
    expect(foliageAttr).toBeDefined();
    expect(treeGeom.getAttribute('position').count / 3).toBeLessThanOrEqual(500);
    let detailVerts = 0;
    let impostorVerts = 0;
    for (let i = 0; i < impostorAttr.count; i++) {
      if (impostorAttr.getX(i) > 0.5) impostorVerts += 1;
      else detailVerts += 1;
    }
    expect(detailVerts).toBeGreaterThan(0);
    expect(impostorVerts).toBeGreaterThan(0);
    const treeMat = treeMesh.material as THREE.MeshStandardMaterial;
    expect(treeMat.map).toBeTruthy();
    expect(treeMat.transparent).toBe(false);
    expect(treeMat.depthWrite).toBe(true);
    expect(treeMat.alphaTest).toBeGreaterThan(0.2);
    expect(treeMat.side).toBe(THREE.DoubleSide);
    expect(treeMat.userData.analyticNightOptions?.treeFoliage).toBe(true);

    const intentionallyBlendedEffects = new Set(['prop-lamp-cone', 'prop-signal-spill', 'prop-car-contact-shadow']);
    const closeOccludingProps = new Set([
      'prop-lamp-post', 'prop-signal-pole', 'prop-tree-canopy', 'prop-manhole',
      'prop-storm-grate', 'prop-trash-bin', 'prop-parked-car-coupe',
    ]);
    street.traverse((obj) => {
      if (!(obj instanceof THREE.Mesh)) return;
      const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
      for (const mat of mats) {
        const standard = mat as THREE.MeshStandardMaterial;
        if (closeOccludingProps.has(obj.name)) {
          expect(standard.transparent).toBe(false);
          expect(standard.depthWrite).toBe(true);
        }
        if (standard.userData.analyticNightOptions?.distanceFade || standard.userData.analyticNightOptions?.treeFoliage) {
          expect(standard.transparent).toBe(false);
          expect(standard.depthWrite).toBe(true);
        }
        if (obj.name.startsWith('prop-') && !intentionallyBlendedEffects.has(obj.name)) {
          expect(standard.transparent).toBe(false);
          expect(standard.depthWrite).toBe(true);
        }
      }
    });

    expect(pointLights).toBe(0);
    expect(instancedCount).toBeGreaterThanOrEqual(12);
    expect(hasPolygonOffsetMarkings).toBe(true);
    // Zero-cost analytic grid shader replaces legacy floor light-pool decals by default.
    expect(hasAdditiveLightPool).toBe(false);

    lib.dispose();
  });

  it('seats built buildings at sidewalk height with parallax retail storefronts', () => {
    const builder = new CityCellBuilder(DEFAULT_CITY_CONFIG);
    const cellData = generateCell(0, 0, DEFAULT_CITY_CONFIG);
    const group = builder.build(cellData);

    const building = group.children.find((c) => c.name.startsWith('manhattan-'));
    expect(building).toBeDefined();
    expect(building!.position.y).toBe(STREET_ELEVATION.sidewalkHeight);

    const storefrontMesh = building!.getObjectByName(
      'interior-windows-storefront',
    ) as THREE.InstancedMesh | undefined;
    expect(storefrontMesh).toBeDefined();
    expect((storefrontMesh!.material as THREE.ShaderMaterial).fog).toBe(true);

    group.traverse((obj) => {
      if (!(obj instanceof THREE.Mesh)) return;
      const materials = Array.isArray(obj.material) ? obj.material : [obj.material];
      for (const material of materials) {
        const mat = material as THREE.Material & { userData: Record<string, any> };
        const options = mat.userData.analyticNightOptions;
        if (options?.distanceFade || options?.treeFoliage) {
          expect(mat.depthWrite, `${obj.name} must keep close-range Z writes`).toBe(true);
        }
      }
    });

    builder.disposeCell(group);
    builder.dispose();
  });

  it('uses the shared alpha-card tree asset and impostor for park/plaza trees', () => {
    const builder = new CityCellBuilder(DEFAULT_CITY_CONFIG);
    let parkGroup: THREE.Group | undefined;
    for (let cx = -5; cx <= 5 && !parkGroup; cx++) {
      for (let cz = -5; cz <= 5 && !parkGroup; cz++) {
        const cellData = generateCell(cx, cz, DEFAULT_CITY_CONFIG);
        if (cellData.isPark) {
          parkGroup = builder.build(cellData);
        }
      }
    }
    expect(parkGroup).toBeDefined();
    expect(parkGroup!.getObjectByName('park-tree-trunk')).toBeUndefined();
    const parkTree = parkGroup!.getObjectByName('park-tree-canopy') as THREE.InstancedMesh;
    expect(parkTree).toBeDefined();
    expect(parkTree.count).toBe(4);
    expect(parkTree.geometry.getAttribute('aTreeImpostor')).toBeDefined();
    const mat = parkTree.material as THREE.MeshStandardMaterial;
    expect(mat.map).toBeTruthy();
    expect(mat.alphaTest).toBeGreaterThan(0.2);
    expect(mat.userData.analyticNightOptions?.treeFoliage).toBe(true);

    builder.disposeCell(parkGroup!);
    builder.dispose();
  });

  it('builds a mobile-friendly indexed sporty coupe and enforces max 1 parked car per street', () => {
    const geom = createSportCoupeGeometry();
    expect(geom.index).not.toBeNull();
    expect(geom.getAttribute('aCarPart')).toBeDefined();
    expect(geom.getAttribute('color')).toBeDefined();
    const tris = geom.index!.count / 3;
    expect(tris).toBeGreaterThan(1000);
    expect(tris).toBeLessThanOrEqual(4500);
    geom.computeBoundingBox();
    expect(geom.boundingBox!.min.y).toBeCloseTo(0, 2);
    geom.dispose();

    const lib = new StreetscapeLibrary(DEFAULT_CITY_CONFIG);
    let maxSeen = 0;
    for (let s = 1; s <= 25; s++) {
      const street = lib.buildCellStreetscape(s * 97);
      const coupe = street.getObjectByName('prop-parked-car-coupe') as THREE.InstancedMesh | undefined;
      if (coupe) {
        maxSeen = Math.max(maxSeen, coupe.count);
        expect(coupe.count).toBeLessThanOrEqual(1);
        expect(coupe.castShadow).toBe(false);
        expect(coupe.receiveShadow).toBe(true);
      }
    }
    expect(maxSeen).toBe(1);
    lib.dispose();
  });

  it('uses ClampToEdgeWrapping, padded atlas UV regions, non-degenerate triangles, and tight canopy bounds for trees', () => {
    const tex = createTreeAtlasTexture();
    expect(tex.wrapS).toBe(THREE.ClampToEdgeWrapping);
    expect(tex.wrapT).toBe(THREE.ClampToEdgeWrapping);
    tex.dispose();

    // Padded UV gutters prevent bark quadrant bleeding into leaf/impostor transparent borders.
    expect(TREE_ATLAS_REGIONS.leafA.u1).toBeLessThan(TREE_ATLAS_REGIONS.leafB.u0);
    expect(TREE_ATLAS_REGIONS.impostor.u1).toBeLessThan(TREE_ATLAS_REGIONS.bark.u0);
    expect(TREE_ATLAS_REGIONS.leafB.v0).toBeGreaterThan(TREE_ATLAS_REGIONS.bark.v1);
    expect(TREE_ATLAS_REGIONS.leafA.v0).toBeGreaterThan(TREE_ATLAS_REGIONS.impostor.v1);

    const geom = createStreetTreeGeometry({
      leafCardCount: CITY_CONFIG.trees.leafCardCount,
      leafCardSize: CITY_CONFIG.trees.leafCardSize,
    });
    const pos = geom.getAttribute('position');
    const foliage = geom.getAttribute('aTreeFoliage');
    const a = new THREE.Vector3();
    const b = new THREE.Vector3();
    const c = new THREE.Vector3();
    const ab = new THREE.Vector3();
    const ac = new THREE.Vector3();
    const cross = new THREE.Vector3();

    const triCount = pos.count / 3;
    for (let t = 0; t < triCount; t++) {
      const i = t * 3;
      a.fromBufferAttribute(pos, i);
      b.fromBufferAttribute(pos, i + 1);
      c.fromBufferAttribute(pos, i + 2);
      ab.subVectors(b, a);
      ac.subVectors(c, a);
      const area = cross.crossVectors(ab, ac).length() * 0.5;
      expect(area).toBeGreaterThan(1e-5);
      const maxEdge = Math.max(a.distanceTo(b), b.distanceTo(c), c.distanceTo(a));
      const minAltitude = (2 * area) / Math.max(maxEdge, 1e-6);
      // Reject extreme needle/sliver triangles (foliage cards stay well-proportioned; bark tubes stay finite).
      const isFoliageTri = foliage.getX(i) > 0.5;
      expect(maxEdge / Math.max(minAltitude, 1e-6)).toBeLessThan(isFoliageTri ? 10 : 60);
    }

    for (let i = 0; i < pos.count; i++) {
      if (foliage.getX(i) < 0.5) continue;
      const x = pos.getX(i);
      const y = pos.getY(i);
      const z = pos.getZ(i);
      const r = Math.hypot(x, z);
      expect(r).toBeLessThanOrEqual(3.2);
      expect(y).toBeGreaterThanOrEqual(-0.05);
      expect(y).toBeLessThanOrEqual(6.5);
    }
    geom.dispose();
  });
});
