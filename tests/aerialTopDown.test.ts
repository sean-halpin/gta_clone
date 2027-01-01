import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import {
  AERIAL_NEAR_FULL_ALTITUDE_M,
  AERIAL_NEAR_MAX_M,
  AERIAL_NEAR_START_ALTITUDE_M,
  computeAdaptiveCameraNear,
} from '../src/camera/cameraNear';
import { hasActiveLod1Swap, lod1DistanceOpacity, lod1SwapOpacity, LOD1_SWAP_TIME_SECONDS } from '../src/world/lodTransitions';
import { ManhattanBuildingGenerator } from '../src/world/manhattan/ManhattanBuildingGenerator';
import { ARCHITECTURAL_STYLES } from '../src/world/manhattan/types';

interface TopFace {
  y: number;
  minX: number;
  maxX: number;
  minZ: number;
  maxZ: number;
  source: string;
}

function collectTopFaces(mesh: THREE.Mesh, source: string): TopFace[] {
  const faces: TopFace[] = [];
  const geom = mesh.geometry;
  const pos = geom.getAttribute('position');
  const norm = geom.getAttribute('normal');
  const index = geom.getIndex();
  if (!pos || !norm) return faces;
  mesh.updateMatrixWorld(true);
  const v = new THREE.Vector3();
  const triCount = index ? index.count / 3 : pos.count / 3;
  for (let t = 0; t < triCount; t++) {
    const i0 = index ? index.getX(t * 3) : t * 3;
    const i1 = index ? index.getX(t * 3 + 1) : t * 3 + 1;
    const i2 = index ? index.getX(t * 3 + 2) : t * 3 + 2;
    const avgNy = (norm.getY(i0) + norm.getY(i1) + norm.getY(i2)) / 3;
    if (avgNy <= 0.8) continue;

    let minX = Infinity;
    let maxX = -Infinity;
    let minZ = Infinity;
    let maxZ = -Infinity;
    let sumY = 0;
    for (const idx of [i0, i1, i2]) {
      v.fromBufferAttribute(pos, idx).applyMatrix4(mesh.matrixWorld);
      minX = Math.min(minX, v.x);
      maxX = Math.max(maxX, v.x);
      minZ = Math.min(minZ, v.z);
      maxZ = Math.max(maxZ, v.z);
      sumY += v.y;
    }
    faces.push({ y: sumY / 3, minX, maxX, minZ, maxZ, source });
  }
  return faces;
}

function xzOverlaps(a: TopFace, b: TopFace): boolean {
  const eps = 1e-3;
  return (
    Math.min(a.maxX, b.maxX) - Math.max(a.minX, b.minX) > eps &&
    Math.min(a.maxZ, b.maxZ) - Math.max(a.minZ, b.minZ) > eps
  );
}

describe('aerial top-down Z-fighting prevention', () => {
  it('has zero coplanar or near-coplanar (< 0.05m) overlapping top faces between building-core and building-roof-slab', () => {
    const generator = new ManhattanBuildingGenerator();
    try {
      for (const style of ARCHITECTURAL_STYLES) {
        for (const seed of [101, 1234, 4242]) {
          for (const floorCount of [8, 22, 34]) {
            const building = generator.generate({
              widthBays: 6,
              depthBays: 5,
              floorCount,
              setbackSteps: style === 'art-deco' && floorCount >= 20 ? 1 : 0,
              style,
              seed,
            });
            building.updateMatrixWorld(true);
            const coreFaces: TopFace[] = [];
            const roofFaces: TopFace[] = [];
            building.traverse((obj) => {
              if (!(obj instanceof THREE.Mesh)) return;
              if (obj.name === 'building-core') {
                coreFaces.push(...collectTopFaces(obj, 'building-core'));
              } else if (obj.name === 'building-roof-slab') {
                roofFaces.push(...collectTopFaces(obj, 'building-roof-slab'));
              }
            });

            expect(roofFaces.length).toBeGreaterThan(0);
            expect(coreFaces.length).toBe(0);

            for (const cf of coreFaces) {
              for (const rf of roofFaces) {
                if (xzOverlaps(cf, rf)) {
                  expect(Math.abs(cf.y - rf.y)).toBeGreaterThanOrEqual(0.05);
                }
              }
            }
          }
        }
      }
    } finally {
      generator.dispose();
    }
  });

  it('suppresses LOD1 proxies over committed LOD0 chunks when camera hovers at y = 280m', () => {
    const cameraX = 19;
    const cameraZ = 48;
    const cameraY = 280;
    const committedBlock = { key: '0,1', x: 19, z: 48, committedAtSeconds: 10, expired: true };

    // Use horizontal XZ distance (same metric as cityStreamer & horizonImpostors GLSL).
    const distXZ = Math.hypot(committedBlock.x - cameraX, committedBlock.z - cameraZ);
    const distXYZ = Math.hypot(committedBlock.x - cameraX, cameraY, committedBlock.z - cameraZ);
    expect(distXZ).toBe(0);
    expect(distXYZ).toBe(280);

    // Committed LOD0 block directly underneath the aerial camera must have zero LOD1 opacity.
    expect(lod1DistanceOpacity(distXZ)).toBe(0);
    expect(lod1SwapOpacity(distXZ, LOD1_SWAP_TIME_SECONDS + 1)).toBe(0);
    expect(hasActiveLod1Swap([committedBlock], cameraX, cameraZ, 11)).toBe(false);
  });

  it('scales camera.near smoothly up at high altitude and resets tightly at ground/driving height', () => {
    const baseNear = 0.5;
    expect(computeAdaptiveCameraNear(baseNear, 0)).toBe(baseNear);
    expect(computeAdaptiveCameraNear(baseNear, 26)).toBe(baseNear);
    expect(computeAdaptiveCameraNear(baseNear, AERIAL_NEAR_START_ALTITUDE_M)).toBe(baseNear);

    const midNear = computeAdaptiveCameraNear(baseNear, 160);
    expect(midNear).toBeGreaterThan(baseNear);
    expect(midNear).toBeLessThan(AERIAL_NEAR_MAX_M);

    const highNear = computeAdaptiveCameraNear(baseNear, AERIAL_NEAR_FULL_ALTITUDE_M);
    expect(highNear).toBeCloseTo(AERIAL_NEAR_MAX_M, 5);
    expect(computeAdaptiveCameraNear(baseNear, 400)).toBeCloseTo(AERIAL_NEAR_MAX_M, 5);

    // Driver view always stays tightly clamped to base near even if altitude is high.
    expect(computeAdaptiveCameraNear(baseNear, 300, { isDriverView: true })).toBe(baseNear);
  });
});
