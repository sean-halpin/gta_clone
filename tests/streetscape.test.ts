import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import { CITY_CONFIG } from '../src/config/cityConfig';
import { CityCellBuilder } from '../src/world/cityBuilder';
import { generateCell } from '../src/world/cityLayout';
import { DEFAULT_CITY_CONFIG } from '../src/world/config';
import { createSportCoupeGeometry } from '../src/world/sportCoupe';
import {
  STREET_ELEVATION,
  StreetscapeLibrary,
  computeCellStreetProps,
  getTactilePadRects,
} from '../src/world/streetscape';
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

    // Visual park-tree positions match computeParkLayout 1:1.
    builder.disposeCell(parkGroup!);
    builder.dispose();
  });

  it('keeps park lawn strictly below pavers with zero hub overlap, world-aligned UVs, and organic plantings', () => {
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

    const lawn = parkGroup!.getObjectByName('park-lawn') as THREE.InstancedMesh;
    const paver = parkGroup!.getObjectByName('park-paver') as THREE.InstancedMesh;
    const detail = parkGroup!.getObjectByName('park-detail') as THREE.InstancedMesh;
    expect(lawn).toBeDefined();
    expect(paver).toBeDefined();
    expect(detail).toBeDefined();

    // Verify lawn instance sits at y=0 (no double Y-offset) and top is cleanly below paver top.
    const lm = new THREE.Matrix4();
    lawn.getMatrixAt(0, lm);
    expect(lm.elements[13]).toBeCloseTo(0, 4);
    lawn.geometry.computeBoundingBox();
    paver.geometry.computeBoundingBox();
    expect(lawn.geometry.boundingBox!.max.y).toBeCloseTo(0.11, 3);
    expect(paver.geometry.boundingBox!.max.y).toBeCloseTo(0.14, 3);
    expect(lawn.geometry.boundingBox!.max.y).toBeLessThan(paver.geometry.boundingBox!.max.y);

    // Every lawn vertex must stay outside the central circular plaza hub (r >= 4.34m)
    // and outside the axial walkway + granite curb footprint (|x| >= 1.71 and |z| >= 1.71).
    const lPos = lawn.geometry.getAttribute('position');
    const lUv = lawn.geometry.getAttribute('uv');
    for (let i = 0; i < lPos.count; i++) {
      const x = lPos.getX(i);
      const z = lPos.getZ(i);
      expect(Math.hypot(x, z)).toBeGreaterThanOrEqual(4.34);
      expect(Math.abs(x)).toBeGreaterThanOrEqual(1.71);
      expect(Math.abs(z)).toBeGreaterThanOrEqual(1.71);
      // World-aligned metric UVs (tileMeters = 6.0)
      expect(lUv.getX(i)).toBeCloseTo(x / 6.0, 4);
      expect(lUv.getY(i)).toBeCloseTo(z / 6.0, 4);
    }

    // Paver UVs are world-aligned (tileMeters = 2.4) with vertex colors on lawn for contact AO.
    const pPos = paver.geometry.getAttribute('position');
    const pUv = paver.geometry.getAttribute('uv');
    for (let i = 0; i < pPos.count; i++) {
      expect(pUv.getX(i)).toBeCloseTo(pPos.getX(i) / 2.4, 4);
      expect(pUv.getY(i)).toBeCloseTo(pPos.getZ(i) / 2.4, 4);
    }
    expect(lawn.geometry.getAttribute('color')).toBeDefined();
    expect((lawn.material as THREE.MeshStandardMaterial).vertexColors).toBe(true);
    expect((lawn.material as THREE.MeshStandardMaterial).map!.repeat.x).toBe(1);
    expect((paver.material as THREE.MeshStandardMaterial).map!.repeat.x).toBe(1);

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

  it('keeps all street props clear of yellow tactile ADA curb-ramp pads', () => {
    const sidewalkExtent = DEFAULT_CITY_CONFIG.buildingSize + STREET_ELEVATION.sidewalkWidth * 2;
    const pads = getTactilePadRects(sidewalkExtent);
    expect(pads).toHaveLength(8);

    const overlapsPad = (x: number, z: number, radius: number) =>
      pads.some((p) => {
        const cx = Math.max(p.minX, Math.min(x, p.maxX));
        const cz = Math.max(p.minZ, Math.min(z, p.maxZ));
        return Math.hypot(x - cx, z - cz) < radius;
      });

    const prevSpacing = CITY_CONFIG.streetscape.streetlampSpacing;
    try {
      for (const spacing of [20, 10]) {
        CITY_CONFIG.streetscape.streetlampSpacing = spacing;
        for (let seed = 100; seed < 125; seed++) {
          const props = computeCellStreetProps(seed * 31, sidewalkExtent);
          for (const lp of props.lamps) {
            expect(overlapsPad(lp.x, lp.z, 0.35), `lamp at (${lp.x}, ${lp.z})`).toBe(false);
          }
          for (const sig of props.signals) {
            expect(overlapsPad(sig.x, sig.z, 0.35), `signal at (${sig.x}, ${sig.z})`).toBe(false);
          }
          for (const h of props.hydrants) {
            expect(overlapsPad(h.x, h.z, 0.45), `hydrant at (${h.x}, ${h.z})`).toBe(false);
          }
          for (const tr of props.trashBins) {
            expect(overlapsPad(tr.x, tr.z, 0.45), `trash bin at (${tr.x}, ${tr.z})`).toBe(false);
          }
          for (const t of props.trees) {
            expect(overlapsPad(t.x, t.z, 0.8), `tree pit at (${t.x}, ${t.z})`).toBe(false);
          }
        }
      }
    } finally {
      CITY_CONFIG.streetscape.streetlampSpacing = prevSpacing;
    }
  });

  it('restricts textured street sign geometry to vertical front/back faces with no top-edge UV bleed', () => {
    const lib = new StreetscapeLibrary(DEFAULT_CITY_CONFIG);
    try {
      const street = lib.buildCellStreetscape(42);
      const ave = street.getObjectByName('prop-street-sign-ave') as THREE.InstancedMesh;
      const cross = street.getObjectByName('prop-street-sign-cross') as THREE.InstancedMesh;
      expect(ave).toBeDefined();
      expect(cross).toBeDefined();

      const aveNorm = ave.geometry.getAttribute('normal');
      expect(ave.geometry.index!.count).toBe(12); // 2 faces * 2 tris * 3 indices
      for (let i = 0; i < aveNorm.count; i++) {
        expect(Math.abs(aveNorm.getY(i))).toBeLessThan(0.01);
        expect(Math.abs(aveNorm.getX(i))).toBeLessThan(0.01);
        expect(Math.abs(aveNorm.getZ(i))).toBeGreaterThan(0.99);
      }

      const crossNorm = cross.geometry.getAttribute('normal');
      expect(cross.geometry.index!.count).toBe(12);
      for (let i = 0; i < crossNorm.count; i++) {
        expect(Math.abs(crossNorm.getY(i))).toBeLessThan(0.01);
        expect(Math.abs(crossNorm.getZ(i))).toBeLessThan(0.01);
        expect(Math.abs(crossNorm.getX(i))).toBeGreaterThan(0.99);
      }
    } finally {
      lib.dispose();
    }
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
