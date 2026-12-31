import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import { CityCellBuilder } from '../src/world/cityBuilder';
import { generateCell } from '../src/world/cityLayout';
import { DEFAULT_CITY_CONFIG } from '../src/world/config';
import { createSportCoupeGeometry } from '../src/world/sportCoupe';
import { STREET_ELEVATION, StreetscapeLibrary } from '../src/world/streetscape';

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
});
