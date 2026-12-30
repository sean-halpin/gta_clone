import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import {
  ensureDistanceFadeMaterial,
  getChunkFadeMaterial,
  injectAnalyticNightLighting,
} from '../src/lighting/analyticNightLighting';
import { CITY_CONFIG } from '../src/config/cityConfig';
import { CityStreamer } from '../src/world/cityStreamer';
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

    // 100% opaque Early-Z MeshStandardMaterial + onBeforeCompile impostors (zero discard,
    // vertex-shader handoff hiding, renderOrder > real chunks, native PBR + shared height fog).
    expect(manager.mesh.renderOrder).toBeGreaterThan(0);
    expect(manager.material).toBeInstanceOf(THREE.MeshStandardMaterial);
    expect(manager.material.fog).toBe(true);
    expect(manager.material.toneMapped).toBe(true);
    expect(manager.material.transparent).toBe(false);
    expect(manager.mesh.geometry.getAttribute('aMasonryColor').array).toBeInstanceOf(Uint8Array);
    expect(manager.mesh.geometry.getAttribute('aSpandrelColor').array).toBeInstanceOf(Uint8Array);
    expect(manager.mesh.geometry.getAttribute('aTrimColor').array).toBeInstanceOf(Uint8Array);
    expect(manager.mesh.geometry.getAttribute('aLayoutMetrics').itemSize).toBe(4);
    expect(manager.mesh.geometry.getAttribute('aVisibility').array).toBeInstanceOf(Uint8Array);
    expect(manager.mesh.geometry.getAttribute('uv')).toBeUndefined();
    expect(manager.mesh.geometry.index?.count).toBe(30);
    expect(manager.mesh.matrixAutoUpdate).toBe(false);
    expect(manager.mesh.receiveShadow).toBe(false);
    expect(manager.mesh.frustumCulled).toBe(false);
    expect(manager.uniforms.uSunPerMeter).toBeDefined();

    // A same-size swap must hide the replacement and restore the unloaded impostor without repacking.
    const vis = manager.mesh.geometry.getAttribute('aVisibility') as THREE.InstancedBufferAttribute;
    const before = (vis.array as Uint8Array).slice();
    const matrixVersion = manager.mesh.instanceMatrix.version;
    // The finer one-cell ring stride advances the distant seam in smaller increments.
    expect(manager.update(38, 0, new Set(['2,0', '1,0', '-1,0', '0,1', '0,-1']))).toBe(true);
    expect(manager.mesh.instanceMatrix.version).toBe(matrixVersion);
    expect(before.some((v, i) => v < 64 && vis.array[i] >= 64)).toBe(true);
    expect(before.some((v, i) => v >= 64 && vis.array[i] < 64)).toBe(true);
    expect(manager.uniforms.uShaderLodDistance.value).toBe(800);

    manager.dispose();
  });

  it('restores a full opaque LOD1 proxy on the same sync when a committed shell becomes unavailable', () => {
    const manager = new HorizonImpostorManager(DEFAULT_CITY_CONFIG);
    const key = '0,0';
    const active = new Set([key]);
    manager.update(0, 0, active, true, () => false);
    manager.syncActiveChunks(active, () => false);
    const solidProxy = manager.getCellVisibilityBytesForAudit(key);
    expect(solidProxy.length).toBeGreaterThan(0);
    expect(solidProxy.every((byte) => byte === 153)).toBe(true);

    manager.syncActiveChunks(active, () => true);
    expect(manager.getCellVisibilityBytesForAudit(key).every((byte) => byte === 230)).toBe(true);

    manager.syncActiveChunks(active, () => false);
    expect(manager.getCellVisibilityBytesForAudit(key).every((byte) => byte === 153)).toBe(true);
    manager.dispose();
  });

  it('keeps pending visual staging within the configured chunk ceiling', () => {
    const prevDuration = CITY_CONFIG.streaming.chunkFadeDuration;
    const prevShellDither = CITY_CONFIG.streaming.chunkShellDitherEnabled;
    CITY_CONFIG.streaming.chunkFadeDuration = 2.0;
    CITY_CONFIG.streaming.chunkShellDitherEnabled = true;
    const streamer = new CityStreamer({ ...DEFAULT_CITY_CONFIG, viewRadius: 1 });
    try {
      streamer.update(0, 0);
      streamer.update(38, 0);
      expect(streamer.getPendingVisualCount()).toBeLessThanOrEqual(24);
      expect(streamer.getActiveCellKeys().size).toBeLessThanOrEqual(24);
    } finally {
      CITY_CONFIG.streaming.chunkFadeDuration = prevDuration;
      CITY_CONFIG.streaming.chunkShellDitherEnabled = prevShellDither;
      streamer.dispose();
    }
  });

  it('creates a 2-triangle infinite procedural ground plane seated cleanly below 3D roads', () => {
    const ground = new InfiniteGroundPlane(DEFAULT_CITY_CONFIG);
    expect(ground.mesh).toBeInstanceOf(THREE.Mesh);
    expect(ground.mesh.position.y).toBeCloseTo(-0.04, 3);
    expect(ground.material.polygonOffset).toBe(true);
    expect(ground.material.fragmentShader).toContain('fwidth');
    expect(ground.material.fragmentShader).toContain('yellowMask');
    expect(ground.material.fragmentShader).toContain('uFogDensity');
    expect(ground.mesh.renderOrder).toBe(20);
    expect(ground.mesh.matrixAutoUpdate).toBe(false);
    expect(ground.mesh.geometry.getAttribute('uv')).toBeUndefined();
    expect(ground.mesh.geometry.getAttribute('normal')).toBeUndefined();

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
