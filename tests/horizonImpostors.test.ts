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
    expect(manager.mesh.geometry.getAttribute('uv')).toBeUndefined();
    expect(manager.mesh.geometry.index?.count).toBe(30);
    expect(manager.mesh.matrixAutoUpdate).toBe(false);
    expect(manager.mesh.receiveShadow).toBe(false);
    expect(manager.material.uniforms.uSunPerMeter).toBeDefined();

    // A same-size swap must hide the replacement and restore the unloaded impostor without repacking.
    const vis = manager.mesh.geometry.getAttribute('aVisibility') as THREE.InstancedBufferAttribute;
    const before = (vis.array as Uint8Array).slice();
    const matrixVersion = manager.mesh.instanceMatrix.version;
    expect(manager.update(38, 0, new Set(['2,0', '1,0', '-1,0', '0,1', '0,-1']))).toBe(false);
    expect(manager.mesh.instanceMatrix.version).toBe(matrixVersion);
    expect(before.some((v, i) => v === 0 && vis.array[i] === 255)).toBe(true);
    expect(before.some((v, i) => v === 255 && vis.array[i] === 0)).toBe(true);
    expect(manager.material.fragmentShader).toContain('shadeRoof');
    expect(manager.material.fragmentShader).toContain('sampleMacroShadow');
    expect(manager.material.uniforms.uShaderLodDistance.value).toBe(800);

    manager.dispose();
  });

  it('updates transitioning instance spans and keeps settled windows opaque', () => {
    const prevDuration = CITY_CONFIG.streaming.chunkFadeDuration;
    const prevShellDither = CITY_CONFIG.streaming.chunkShellDitherEnabled;
    CITY_CONFIG.streaming.chunkFadeDuration = 2.0;
    CITY_CONFIG.streaming.chunkShellDitherEnabled = true;
    const streamer = new CityStreamer({ ...DEFAULT_CITY_CONFIG, viewRadius: 1 });
    try {
      streamer.update(0, 0);
      streamer.update(38, 0);
      while (streamer.hasPendingUpdates()) {
        streamer.update(38, 0);
      }
      const windows = streamer.group.getObjectByName('interior-windows-art-deco') as THREE.InstancedMesh;
      const fade = windows.geometry.getAttribute('aChunkFade') as THREE.InstancedBufferAttribute;
      const initial = fade.array.slice();
      expect(initial.some(value => value === 0)).toBe(true);
      expect(initial.some(value => value === 1)).toBe(true);

      // Check repeated updates without a render to exercise the pending upload bound.
      streamer.updateFade(0.5);
      streamer.updateFade(0.5);
      for (let i = 0; i < windows.count; i++) {
        expect(fade.getX(i)).toBeCloseTo(initial[i] === 0 ? 0.4995 : 1, 4);
      }
      expect(fade.updateRanges).toHaveLength(1);
      expect(fade.updateRanges[0].count).toBeLessThan(fade.count);
      expect(streamer.getActiveCellKeys().has('3,0')).toBe(false);

      expect(streamer.updateFade(1)).toBe(true);
      // Stage-Hidden, Commit-Atomically: flush queued GPU ranges before chunk commits.
      for (let t = 0; t < 30 && !streamer.isChunkCommitted('3,0'); t++) {
        streamer.update(38, 0);
      }
      expect(streamer.getActiveCellKeys().has('3,0')).toBe(true);
      const settled = streamer.group.getObjectByName('interior-windows-art-deco') as THREE.InstancedMesh;
      expect(settled.geometry.getAttribute('aChunkFade').array.every(value => value === 1)).toBe(true);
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
