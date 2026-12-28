import * as THREE from 'three';
import { describe, expect, it, vi } from 'vitest';
import {
  SlotOccupancyTracker,
  detectOverlappingGeometry,
} from '../src/debug/overlapDetector';
import {
  createEntranceBay,
  createFacadeProps,
  disposeModuleSet,
  instantiateModuleGroup,
} from '../src/world/manhattan/facadeFactories';
import { ManhattanMaterialLibrary } from '../src/world/manhattan/materials';
import { ARCHITECTURAL_STYLES } from '../src/world/manhattan/types';

describe('overlapDetector', () => {
  it('detects intentionally coplanar overlapping triangles across meshes', () => {
    const group = new THREE.Group();
    const geom = new THREE.PlaneGeometry(2, 2);
    const mat = new THREE.MeshBasicMaterial();

    const a = new THREE.Mesh(geom, mat);
    a.name = 'quad-a';
    const b = new THREE.Mesh(geom, mat);
    b.name = 'quad-b';
    b.position.z = 0.0005; // 0.5mm separation (< 2mm threshold)
    group.add(a, b);

    const report = detectOverlappingGeometry(group, { logWarnings: false });
    expect(report.overlapCount).toBeGreaterThan(0);
    expect(report.overlaps[0].meshA).toBe('quad-a');
    expect(report.overlaps[0].meshB).toBe('quad-b');

    // Moving apart by >= 1cm clears the overlap.
    b.position.z = 0.02;
    const clean = detectOverlappingGeometry(group, { logWarnings: false });
    expect(clean.overlapCount).toBe(0);

    geom.dispose();
    mat.dispose();
  });

  it('tracks mutually exclusive structural grid slots via SlotOccupancyTracker', () => {
    const warnSpy = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const tracker = new SlotOccupancyTracker();

    expect(tracker.registerSlot('b1', 0, 0, 3, 'entrance')).toBe(true);
    expect(tracker.registerSlot('b1', 0, 0, 3, 'storefront')).toBe(false);
    expect(tracker.registerSlot('b1', 0, 0, 4, 'storefront')).toBe(true);
    expect(tracker.conflicts).toHaveLength(1);
    expect(tracker.conflicts[0].existing).toBe('entrance');
    expect(tracker.conflicts[0].incoming).toBe('storefront');

    warnSpy.mockRestore();
  });

  it('reports zero coplanar overlaps in createEntranceBay for all three styles', () => {
    const materials = new ManhattanMaterialLibrary();
    for (const style of ARCHITECTURAL_STYLES) {
      const bay = createEntranceBay(style);
      const group = instantiateModuleGroup(bay, materials.get(style));
      const report = detectOverlappingGeometry(group, { logWarnings: false });
      expect(report.overlapCount).toBe(0);
      disposeModuleSet(bay);
    }
    materials.dispose();
  });

  it('detects 3D bounding-box volume intersections between crossing perpendicular blocks', () => {
    const group = new THREE.Group();
    const geomA = new THREE.BoxGeometry(2.0, 0.5, 0.6);
    const geomB = new THREE.BoxGeometry(0.6, 0.5, 2.0);
    const mat = new THREE.MeshBasicMaterial();

    const a = new THREE.Mesh(geomA, mat);
    a.name = 'quoin-x';
    const b = new THREE.Mesh(geomB, mat);
    b.name = 'quoin-z';
    group.add(a, b);

    const report = detectOverlappingGeometry(group, { logWarnings: false });
    expect(report.volumeOverlapCount).toBeGreaterThan(0);
    expect(report.volumeOverlaps[0].volume).toBeGreaterThan(0);

    // Separating them along X clears the 3D volume intersection.
    b.position.x = 2.0;
    const clean = detectOverlappingGeometry(group, { logWarnings: false });
    expect(clean.volumeOverlapCount).toBe(0);

    geomA.dispose();
    geomB.dispose();
    mat.dispose();
  });

  it('mounts wall sconces symmetrically on the flanking outer piers (±1.63m), not doorway center', () => {
    const props = createFacadeProps('art-deco');
    const metalGeom = props.wallSconce.metal!;
    metalGeom.computeBoundingBox();
    const box = metalGeom.boundingBox!;

    expect(box.min.x).toBeLessThan(-1.5);
    expect(box.max.x).toBeGreaterThan(1.5);
    // Exterior backplate sits at z = 0.49m (>= 0.01m proud of pier face 0.48m).
    expect(box.min.z).toBeCloseTo(0.49, 2);

    disposeModuleSet(props.fireEscape);
    disposeModuleSet(props.acUnit);
    disposeModuleSet(props.wallSconce);
    disposeModuleSet(props.flagpole);
  });
});
