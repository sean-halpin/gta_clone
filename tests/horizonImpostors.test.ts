import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import {
  ensureDistanceFadeMaterial,
  getChunkFadeMaterial,
  injectAnalyticNightLighting,
} from '../src/lighting/analyticNightLighting';
import { DEFAULT_CITY_CONFIG } from '../src/world/config';
import { HorizonImpostorManager } from '../src/world/horizonImpostors';
import { InfiniteGroundPlane } from '../src/world/infiniteGround';

describe('HorizonImpostorManager & InfiniteGroundPlane', () => {
  it('renders a 100% opaque 1-draw-call far-horizon skyline with crowns, local UVs, and PBR lighting', () => {
    const manager = new HorizonImpostorManager(DEFAULT_CITY_CONFIG);
    const activeKeys = new Set<string>(['0,0', '1,0', '-1,0', '0,1', '0,-1']);

    const updated = manager.update(0, 0, activeKeys, true);
    expect(updated).toBe(true);
    expect(manager.mesh).toBeInstanceOf(THREE.InstancedMesh);
    expect(manager.mesh.castShadow).toBe(false);
    expect(manager.mesh.count).toBeGreaterThan(500);
    expect(manager.mesh.count).toBeLessThanOrEqual(18000);

    // Zero per-frame work when camera stays inside the same chunk coordinate.
    expect(manager.update(2, 2, activeKeys, false)).toBe(false);

    // 100% opaque Early-Z impostors (zero discard, vertex-shader handoff hiding, renderOrder > real chunks),
    // packed Uint8 colors + vec4 layout metrics, vertex AO, axis-aligned bevels, shared custom height-fog
    // (NOT Three.js built-in linear fog_fragment), and sky-dome-matched outer horizon feather.
    expect(manager.mesh.renderOrder).toBeGreaterThan(0);
    expect(manager.material.fog).toBe(false);
    expect(manager.material.toneMapped).toBe(true);
    expect(manager.material.fragmentShader).not.toContain('discard');
    expect(manager.material.fragmentShader).not.toContain('#include <fog_fragment>');
    expect(manager.material.fragmentShader).toContain('computeSharedHeightFogFactor');
    expect(manager.material.fragmentShader).toContain('skyAtRay');
    expect(manager.material.vertexShader).toContain('aVisibility');
    expect(manager.material.vertexShader).toContain('vAo');
    expect(manager.material.fragmentShader).toContain('vLocalOrigin');
    expect(manager.material.fragmentShader).toContain('vLayoutMetrics');
    expect(manager.material.fragmentShader).toContain('axisRight');
    expect(manager.material.fragmentShader).toContain('#include <tonemapping_fragment>');
    expect(manager.material.fragmentShader).toContain('#include <colorspace_fragment>');
    expect(manager.mesh.geometry.getAttribute('aMasonryColor').array).toBeInstanceOf(Uint8Array);
    expect(manager.mesh.geometry.getAttribute('aSpandrelColor').array).toBeInstanceOf(Uint8Array);
    expect(manager.mesh.geometry.getAttribute('aTrimColor').array).toBeInstanceOf(Uint8Array);
    expect(manager.mesh.geometry.getAttribute('aLayoutMetrics').itemSize).toBe(4);
    expect(manager.mesh.geometry.getAttribute('aVisibility').array).toBeInstanceOf(Uint8Array);

    // Fast-path vertex hiding: newly settled chunk gets aVisibility = 0 without rebuilding matrices.
    const nextActive = new Set<string>([...activeKeys, '2,0']);
    manager.syncActiveChunks(nextActive);
    const visArr = manager.mesh.geometry.getAttribute('aVisibility').array as Uint8Array;
    expect(visArr.some((v) => v === 0)).toBe(true);

    manager.dispose();
  });

  it('creates a 2-triangle infinite procedural ground plane seated cleanly below 3D roads', () => {
    const ground = new InfiniteGroundPlane(DEFAULT_CITY_CONFIG);
    expect(ground.mesh).toBeInstanceOf(THREE.Mesh);
    expect(ground.mesh.position.y).toBeCloseTo(-0.04, 3);
    expect(ground.material.polygonOffset).toBe(true);
    expect(ground.material.fragmentShader).toContain('fwidth');
    expect(ground.material.fragmentShader).toContain('yellowMask');
    expect(ground.material.fragmentShader).toContain('uFogDensity');

    ground.update(100, -150);
    expect(ground.mesh.position.y).toBeCloseTo(-0.04, 3);
    ground.dispose();
  });

  it('preserves Early-Z on settled materials while providing cached distance-fade and chunk-fade variants', () => {
    const baseMat = injectAnalyticNightLighting(new THREE.MeshStandardMaterial(), {
      isBuildingFacade: true,
    });
    const distMat = ensureDistanceFadeMaterial(baseMat);
    const fadeMat = getChunkFadeMaterial(baseMat);

    expect(distMat).not.toBe(baseMat);
    expect(fadeMat).not.toBe(baseMat);
    expect(ensureDistanceFadeMaterial(baseMat)).toBe(distMat);
    expect(getChunkFadeMaterial(baseMat)).toBe(fadeMat);
    expect(baseMat.userData.analyticNightOptions?.distanceFade).toBeFalsy();
    expect(baseMat.userData.analyticNightOptions?.chunkFade).toBeFalsy();
    expect(distMat.userData.analyticNightOptions?.distanceFade).toBe(true);
    expect(fadeMat.userData.analyticNightOptions?.chunkFade).toBe(true);

    baseMat.dispose();
    distMat.dispose();
    fadeMat.dispose();
  });
});
