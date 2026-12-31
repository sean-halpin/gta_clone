import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import { ensureDistanceFadeMaterial } from '../src/lighting/analyticNightLighting';
import { splitProceduralSportCoupeGeometry } from '../src/vehicle/vehicleParts';
import { classifyCityPoolCategory, TIER_PARKED_CARS } from '../src/world/cityBatchPool';
import { createSportCoupeGeometry, createSportCoupeMaterial } from '../src/world/sportCoupe';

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
});
