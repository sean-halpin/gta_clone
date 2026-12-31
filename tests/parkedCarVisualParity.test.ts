import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import { ensureDistanceFadeMaterial } from '../src/lighting/analyticNightLighting';
import { splitProceduralSportCoupeGeometry } from '../src/vehicle/vehicleParts';
import { classifyCityPoolCategory, TIER_PARKED_CARS } from '../src/world/cityBatchPool';
import {
  createSportCoupeGeometry,
  createSportCoupeMaterial,
  createSportCoupePaintColor,
  SPORT_COUPE_PALETTE,
} from '../src/world/sportCoupe';
import { hasReadyParkedCarVisualSlot, shouldKeepSleepingParkedCarCollider } from '../src/world/parkedCarVisualContract';

function triangleSignatures(geometry: THREE.BufferGeometry): string[] {
  const index = geometry.index;
  if (!index) throw new Error('parked coupe geometry must be indexed');
  const attributes = ['position', 'normal', 'uv', 'color', 'aCarPart'].map((name) => geometry.getAttribute(name));
  const signatures: string[] = [];
  for (let i = 0; i + 2 < index.count; i += 3) {
    const vertices = [0, 1, 2].map((corner) => {
      const vertex = index.getX(i + corner);
      return attributes
        .flatMap((attribute) => Array.from({ length: attribute.itemSize }, (_, component) => attribute.getComponent(vertex, component)))
        .map((value) => value.toFixed(5))
        .join(',');
    });
    vertices.sort();
    signatures.push(vertices.join('|'));
  }
  return signatures.sort();
}

describe('parked coupe static and wake-on-impact parity', () => {
  it('keeps the complete multi-part coupe geometry and attributes through the dynamic split', () => {
    const source = createSportCoupeGeometry();
    const split = splitProceduralSportCoupeGeometry(source);
    const dynamicGeometries = [split.core, ...split.parts.map((part) => part.geometry)];

    expect(classifyCityPoolCategory('prop-parked-car-coupe')).toBe(TIER_PARKED_CARS);
    expect(source.index?.count).toBe(dynamicGeometries.reduce((sum, geometry) => sum + (geometry.index?.count ?? 0), 0));
    const sourceTriangles = triangleSignatures(source);
    const splitTriangles = dynamicGeometries.flatMap(triangleSignatures).sort();
    expect(splitTriangles).toEqual(sourceTriangles);

    for (const geometry of [source, ...dynamicGeometries]) {
      for (const [name, itemSize] of Object.entries({ position: 3, normal: 3, uv: 2, color: 3, aCarPart: 1 })) {
        const attribute = geometry.getAttribute(name);
        expect(attribute, `${name} attribute`).toBeDefined();
        expect(attribute.itemSize).toBe(itemSize);
        expect(attribute.array).toBeInstanceOf(Float32Array);
      }
    }

    source.dispose();
    for (const geometry of dynamicGeometries) geometry.dispose();
  });

  it('uses the coupe-owned 120–160m fade and one shader key for pooled and wake meshes', () => {
    const pooledMaterial = createSportCoupeMaterial();
    const wakeMaterial = createSportCoupeMaterial();

    expect(pooledMaterial.userData.handlesDistanceFade).toBe(true);
    expect(ensureDistanceFadeMaterial(pooledMaterial)).toBe(pooledMaterial);
    expect(pooledMaterial.customProgramCacheKey()).toBe(wakeMaterial.customProgramCacheKey());
    expect(pooledMaterial.customProgramCacheKey()).toBe('sport-coupe-v3');
    expect(pooledMaterial.onBeforeCompile.toString()).toContain('uCarFadeDistance');

    pooledMaterial.dispose();
    wakeMaterial.dispose();
  });

  it('resolves every pooled and wake paint to the exact same linear per-instance color', () => {
    const pooledMaterial = createSportCoupeMaterial();
    const wakeMaterial = createSportCoupeMaterial();
    const geometry = new THREE.BoxGeometry(1, 1, 1);
    const pooled = new THREE.InstancedMesh(geometry, pooledMaterial, SPORT_COUPE_PALETTE.length);
    const wake = new THREE.InstancedMesh(geometry, wakeMaterial, SPORT_COUPE_PALETTE.length);
    const actualPooled = new THREE.Color();
    const actualWake = new THREE.Color();

    expect(pooledMaterial.color.getHex()).toBe(0xffffff);
    expect(wakeMaterial.color.getHex()).toBe(0xffffff);
    SPORT_COUPE_PALETTE.forEach((hex, index) => {
      const paint = createSportCoupePaintColor(hex);
      pooled.setColorAt(index, paint);
      wake.setColorAt(index, createSportCoupePaintColor(hex));
      pooled.getColorAt(index, actualPooled);
      wake.getColorAt(index, actualWake);
      expect(actualWake.toArray()).toEqual(actualPooled.toArray());
      for (let channel = 0; channel < 3; channel++) {
        expect(Math.abs(actualPooled.toArray()[channel] - paint.toArray()[channel])).toBeLessThanOrEqual(1 / 255);
      }
    });

    pooled.dispose();
    wake.dispose();
    geometry.dispose();
    pooledMaterial.dispose();
    wakeMaterial.dispose();
  });

  it('does not expose sleeping colliders before an uploaded static slot exists, including far-cell re-entry', () => {
    const geometry = new THREE.BoxGeometry(1, 1, 1);
    const material = createSportCoupeMaterial();
    const mesh = new THREE.InstancedMesh(geometry, material, 1);
    mesh.name = 'prop-parked-car-coupe';
    mesh.count = 1;
    mesh.visible = false;
    const slot = [{ mesh, index: 0, isShadow: false, chunkKey: 'cell:52:-1' }];
    const pending = new Set<string>(['cell:52:-1']);
    const isPending = (key: string) => pending.has(key);
    const paint = new THREE.Color(0xc0242c);
    mesh.setColorAt(0, paint);
    mesh.setMatrixAt(0, new THREE.Matrix4().compose(
      new THREE.Vector3(2032, 0, -38), new THREE.Quaternion(), new THREE.Vector3(1, 1, 1),
    ));

    expect(hasReadyParkedCarVisualSlot(slot, isPending)).toBe(false); // not mounted
    mesh.visible = true;
    expect(hasReadyParkedCarVisualSlot(slot, isPending)).toBe(false); // upload still pending
    pending.clear();
    expect(hasReadyParkedCarVisualSlot(slot, isPending)).toBe(true);
    expect(shouldKeepSleepingParkedCarCollider(true, false, false)).toBe(true);

    // Eviction clears the slot before a sleeping collider can remain behind.
    mesh.setMatrixAt(0, new THREE.Matrix4().makeScale(0, 0, 0));
    expect(hasReadyParkedCarVisualSlot(slot, isPending)).toBe(false);
    expect(shouldKeepSleepingParkedCarCollider(false, false, false)).toBe(false);

    // The wake path intentionally retains the body while its static slot is hidden.
    expect(shouldKeepSleepingParkedCarCollider(false, true, false)).toBe(true);
    expect(shouldKeepSleepingParkedCarCollider(false, false, true)).toBe(true);

    mesh.dispose();
    geometry.dispose();
    material.dispose();
  });
});
