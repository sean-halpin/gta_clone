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
import { getCellSize } from '../src/world/config';
import { generateCell } from '../src/world/cityLayout';
import { createHorizonSectorBoxGeometry, getHorizonSectorIndex, HorizonImpostorManager } from '../src/world/horizonImpostors';
import { InfiniteGroundPlane } from '../src/world/infiniteGround';

describe('HorizonImpostorManager & InfiniteGroundPlane', () => {
  it('partitions all quadrants into eight equal 45-degree radial sectors', () => {
    expect(getHorizonSectorIndex(1, 0)).toBe(0);
    expect(getHorizonSectorIndex(1, 1)).toBe(1);
    expect(getHorizonSectorIndex(0, 1)).toBe(2);
    expect(getHorizonSectorIndex(-1, 1)).toBe(3);
    expect(getHorizonSectorIndex(-1, 0)).toBe(4);
    expect(getHorizonSectorIndex(-1, -1)).toBe(5);
    expect(getHorizonSectorIndex(0, -1)).toBe(6);
    expect(getHorizonSectorIndex(1, -1)).toBe(7);
  });
  it('keeps roof and camera-facing horizon box walls while dropping radial back faces', () => {
    const base = new THREE.BoxGeometry(1, 1, 1);
    for (let sector = 0; sector < 8; sector++) {
      const geometry = createHorizonSectorBoxGeometry(base, sector);
      const index = geometry.index!;
      const normal = geometry.getAttribute('normal');
      const angle = sector * Math.PI / 4;
      const radialX = Math.cos(angle);
      const radialZ = Math.sin(angle);
      const keepBothX = Math.abs(radialX) < 1e-6;
      const keepBothZ = Math.abs(radialZ) < 1e-6;
      const inwardX = radialX >= 0 ? -1 : 1;
      const inwardZ = radialZ >= 0 ? -1 : 1;
      expect(index.count).toBe(sector % 2 === 0 ? 24 : 18);
      for (let i = 0; i < index.count; i += 3) {
        const n = index.getX(i);
        const nx = normal.getX(n);
        const ny = normal.getY(n);
        const nz = normal.getZ(n);
        expect(ny > 0.5 ||
          (Math.abs(nx) > 0.5 && (keepBothX || nx * inwardX > 0.5)) ||
          (Math.abs(nz) > 0.5 && (keepBothZ || nz * inwardZ > 0.5))).toBe(true);
      }
      geometry.dispose();
    }
    base.dispose();
  });
  it('renders a 100% opaque 1-draw-call far-horizon skyline with crowns, local UVs, and PBR lighting', () => {
    const manager = new HorizonImpostorManager(DEFAULT_CITY_CONFIG);
    const activeKeys = new Set<string>(['0,0', '1,0', '-1,0', '0,1', '0,-1']);

    const updated = manager.update(0, 0, activeKeys, true);
    expect(updated).toBe(true);
    expect(manager.mesh).toBeInstanceOf(THREE.Group);
    expect(manager.sectorMeshes).toHaveLength(8);
    expect(manager.sectorMeshes.every((sector) => sector.frustumCulled)).toBe(true);
    expect(manager.sectorMeshes.every((sector) => sector.castShadow === false)).toBe(true);
    expect(manager.getVisibleInstanceCount()).toBeGreaterThan(500);
    expect(manager.getVisibleInstanceCount()).toBeLessThanOrEqual(96000);

    // Zero per-frame work when camera stays inside the same chunk coordinate.
    expect(manager.update(2, 2, activeKeys, false)).toBe(false);

    // 100% opaque Early-Z MeshStandardMaterial + onBeforeCompile impostors (zero discard,
    // vertex-shader handoff hiding, renderOrder > real chunks, native PBR + shared height fog).
    expect(manager.primaryMesh.renderOrder).toBeGreaterThan(0);
    expect(manager.material).toBeInstanceOf(THREE.MeshStandardMaterial);
    expect(manager.material.fog).toBe(true);
    expect(manager.material.toneMapped).toBe(true);
    expect(manager.material.transparent).toBe(false);
    expect(manager.primaryMesh.geometry.getAttribute('aMasonryColor').array).toBeInstanceOf(Uint8Array);
    expect(manager.primaryMesh.geometry.getAttribute('aSpandrelColor').array).toBeInstanceOf(Uint8Array);
    expect(manager.primaryMesh.geometry.getAttribute('aTrimColor').array).toBeInstanceOf(Uint8Array);
    expect(manager.primaryMesh.geometry.getAttribute('aLayoutMetrics').itemSize).toBe(4);
    expect(manager.primaryMesh.geometry.getAttribute('aVisibility').array).toBeInstanceOf(Uint8Array);
    expect(manager.primaryMesh.geometry.getAttribute('aStyleSeed').itemSize).toBe(1);
    expect(manager.primaryMesh.geometry.getAttribute('aWindowMetrics')).toBeUndefined();
    const packedSeedState = manager.getAuditCellInstanceState('0,0') as {
      instances: Array<{ styleId: number; roomSeedHighByte: number; matrix: number[] }>;
    };
    expect(packedSeedState.instances.length).toBeGreaterThan(0);
    expect(packedSeedState.instances[0].styleId).toBeGreaterThanOrEqual(0);
    expect(packedSeedState.instances[0].styleId).toBeLessThan(8);
    expect(packedSeedState.instances[0].roomSeedHighByte).toBeGreaterThanOrEqual(0);
    expect(packedSeedState.instances[0].roomSeedHighByte).toBeLessThanOrEqual(255);
    expect(packedSeedState.instances.every((instance) => instance.matrix[15] === 1)).toBe(true);
    expect(manager.primaryMesh.geometry.getAttribute('aMasonryColor').itemSize).toBe(4);
    expect(manager.primaryMesh.geometry.getAttribute('aTierBounds').itemSize).toBe(3);
    expect(manager.primaryMesh.geometry.getAttribute('aMasonryColor').array)
      .not.toBe(manager.primaryMesh.geometry.getAttribute('aTierBounds').array);
    expect(manager.primaryMesh.geometry.getAttribute('aLocalOrigin').array)
      .not.toBe(manager.primaryMesh.geometry.getAttribute('aMasonryColor').array);
    expect(manager.primaryMesh.geometry.getAttribute('aMorphBaseHeight')).toBeUndefined();
    expect(manager.primaryMesh.geometry.getAttribute('aCommitTime')).toBeUndefined();
    const attributeNames = Object.keys(manager.primaryMesh.geometry.attributes);
    expect(new Set(attributeNames).size).toBe(attributeNames.length);
    const vertexAttributeLocations = Object.values(manager.primaryMesh.geometry.attributes)
      .reduce((sum, attribute) => sum + Math.ceil(attribute.itemSize / 4), 4); // instanceMatrix occupies 4 locations
    expect(vertexAttributeLocations).toBeLessThanOrEqual(14);
    expect(manager.primaryMesh.geometry.getAttribute('uv')).toBeUndefined();
    expect(manager.primaryMesh.geometry.index?.count).toBe(24);
    expect(manager.primaryMesh.matrixAutoUpdate).toBe(false);
    expect(manager.primaryMesh.receiveShadow).toBe(false);
    expect(manager.uniforms.uSunPerMeter).toBeDefined();
    manager.updateTransitionState(performance.now() * 0.001 + 1, 0, 0);
    expect(manager.transitionBlendMesh.visible).toBe(false);
    expect(manager.transitionBlendMesh.instanceMatrix.array.length)
      .toBeLessThan(manager.primaryMesh.instanceMatrix.array.length);
    expect(manager.transitionBlendMesh.renderOrder).toBe(manager.primaryMesh.renderOrder + 1);
    expect(manager.transitionBlendMaterial.transparent).toBe(true);
    expect(manager.transitionBlendMaterial.depthWrite).toBe(false);
    expect(manager.transitionBlendMaterial.depthFunc).toBe(THREE.LessEqualDepth);
    expect(manager.transitionBlendMaterial.polygonOffset).toBe(true);

    // A same-size swap must hide the replacement and restore the unloaded impostor without repacking.
    const before = manager.sectorMeshes.flatMap((sector) =>
      Array.from((sector.geometry.getAttribute('aVisibility') as THREE.InstancedBufferAttribute).array as Uint8Array));
    const matrixVersion = manager.primaryMesh.instanceMatrix.version;
    // The finer one-cell ring stride advances the distant seam in smaller increments.
    expect(manager.update(38, 0, new Set(['2,0', '1,0', '-1,0', '0,1', '0,-1']))).toBe(true);
    expect(manager.primaryMesh.instanceMatrix.version).toBe(matrixVersion);
    const after = manager.sectorMeshes.flatMap((sector) =>
      Array.from((sector.geometry.getAttribute('aVisibility') as THREE.InstancedBufferAttribute).array as Uint8Array));
    expect(before.some((v, i) => v < 64 && after[i] >= 64)).toBe(true);
    expect(before.some((v, i) => v >= 64 && after[i] < 64)).toBe(true);
    expect(manager.uniforms.uShaderLodDistance.value).toBe(800);

    manager.dispose();
  });

  it('uses no screen-door discard in LOD1/LOD2 and submits swap passes only while opacity remains', () => {
    const manager = new HorizonImpostorManager(DEFAULT_CITY_CONFIG);
    const shader = {
      vertexShader: '#include <common>\nvoid main() { #include <project_vertex> }',
      fragmentShader: [
        '#include <common>', '#include <color_fragment>', '#include <normal_fragment_maps>',
        '#include <lights_fragment_end>', '#include <opaque_fragment>',
        '#include <tonemapping_fragment>', '#include <fog_fragment>',
      ].join('\n'),
      uniforms: {} as Record<string, unknown>,
    };
    manager.material.onBeforeCompile(shader as never, {} as THREE.WebGLRenderer);
    expect(shader.fragmentShader).not.toMatch(/\bdiscard\b/);
    expect(shader.fragmentShader).not.toContain('52.9829189');
    expect(shader.vertexShader).toContain('uHlodRenderPass');
    expect(shader.vertexShader).toContain('aMasonryColor.a');
    expect(shader.vertexShader).toContain('uHlodNowSeconds');
    expect(shader.vertexShader).not.toContain('applyHlodMorph');
    expect(shader.vertexShader).not.toContain('length(impWorldPosition.xz - cameraPosition.xz)');
    expect(shader.vertexShader).toContain('impHalfDiagonal');
    expect(shader.vertexShader).toContain('abs(impCenterNdc)');

    const key = '0,0';
    const active = new Set([key]);
    manager.update(0, 0, active, true, () => false);
    manager.syncActiveChunks(active, () => false, 1);
    manager.updateTransitionState(1, 0, 0);
    expect(manager.transitionBlendMesh.visible).toBe(false);
    manager.syncActiveChunks(active, () => true, 1);
    manager.updateTransitionState(1, 25, 0);
    const transitioningCell = manager.getAuditCellInstanceState(key) as {
      instances: Array<{ masonryAlpha: number; sectorIndex: number }>;
    };
    expect(transitioningCell.instances.every((instance) => instance.masonryAlpha < 255)).toBe(true);
    expect(manager.transitionBlendMesh.visible).toBe(true);
    expect(manager.sectorBlendMeshes.reduce((sum, mesh) => sum + mesh.count, 0))
      .toBe(transitioningCell.instances.length);
    const transitionSectors = new Set(transitioningCell.instances.map((instance) => instance.sectorIndex));
    expect(manager.sectorBlendMeshes.flatMap((mesh, sector) => mesh.visible ? [sector] : []))
      .toEqual([...transitionSectors]);
    manager.updateTransitionState(1.15, 25, 0);
    expect(manager.transitionBlendMesh.visible).toBe(true);
    manager.updateTransitionState(1.30, 25, 0);
    expect(manager.transitionBlendMesh.visible).toBe(false);
    manager.dispose();
  });

  it('keeps distant horizon commit updates as sparse dirty ranges', () => {
    const manager = new HorizonImpostorManager(DEFAULT_CITY_CONFIG);
    const active = new Set(['-10,0', '10,0']);
    manager.update(0, 0, active, true, () => false);
    manager.takeUploadedBufferBytes();
    manager.syncActiveChunks(active, () => true, 1);
    expect(manager.takeUploadedBufferBytes()).toBeLessThan(4096);
    manager.dispose();
  });

  it('reduces actual horizon draw submission by sector and reports finer vertex visibility separately', () => {
    const manager = new HorizonImpostorManager(DEFAULT_CITY_CONFIG);
    manager.update(4000, -4000, new Set(), true);

    const captureAndCheckSectorBounds = (): THREE.Vector3[] => manager.sectorMeshes.map((sector) => {
      const sphere = sector.boundingSphere;
      expect(sphere).not.toBeNull();
      expect(sphere!.radius).toBeGreaterThan(0);
      // A single full-ring sphere would be about sqrt(2) * horizonRadius. Each
      // sector sphere should remain materially tighter than that after recenter.
      expect(sphere!.radius).toBeLessThan(CITY_CONFIG.horizon.horizonRadius * 0.9);
      const matrix = new THREE.Matrix4();
      const center = new THREE.Vector3();
      const scale = new THREE.Vector3();
      const visibility = sector.geometry.getAttribute('aVisibility') as THREE.InstancedBufferAttribute;
      for (let i = 0; i < sector.count; i++) {
        // High-water slots can retain stale matrices after a ring recenter. The
        // vertex shader collapses those zero-visibility instances off-screen.
        if (visibility.getX(i) < 64) continue;
        sector.getMatrixAt(i, matrix);
        center.setFromMatrixPosition(matrix).applyMatrix4(sector.matrixWorld);
        scale.setFromMatrixScale(matrix);
        const instanceRadius = sector.geometry.boundingSphere!.radius * Math.max(scale.x, scale.y, scale.z);
        expect(center.distanceTo(sphere!.center) + instanceRadius).toBeLessThanOrEqual(sphere!.radius + 0.01);
      }
      return sphere!.center.clone();
    });
    const beforeRecentering = captureAndCheckSectorBounds();
    const coverage = manager.getVisibleCompassCoverageForAudit(4000, -4000, 1500);
    expect(coverage.north).toBeGreaterThan(0);
    expect(coverage.south).toBeGreaterThan(0);
    expect(coverage.east).toBeGreaterThan(0);
    expect(coverage.west).toBeGreaterThan(0);

    const camera = new THREE.PerspectiveCamera(50, 16 / 9, 0.1, 3000);
    camera.position.set(4000, 12, -4000);
    camera.lookAt(4071, 12, -3929);
    camera.updateProjectionMatrix();
    const stats = manager.getSectorCullStatsForAudit(camera);
    expect(stats.totalTriangles).toBeGreaterThan(100_000);
    expect(stats.sectorCulledTriangles).toBe(stats.totalTriangles - stats.sectorCandidateTriangles);
    expect(stats.sectorCulledTriangles / stats.totalTriangles).toBeGreaterThan(0.1);
    expect(stats.visibleSectors).toBeLessThanOrEqual(4);
    expect(stats.fineBoundsVisibleEstimateTriangles).toBeLessThanOrEqual(stats.sectorCandidateTriangles);
    expect(stats.fineBoundsVisibleEstimateTriangles).toBeLessThan(stats.sectorCandidateTriangles);
    expect(stats.fineBoundsCulledEstimateTriangles).toBeGreaterThanOrEqual(stats.sectorCulledTriangles);
    expect(stats.fineBoundsVisibleEstimateTriangles).toBeGreaterThan(0);
    manager.update(4038, -4000, new Set(), false);
    const afterRecentering = captureAndCheckSectorBounds();
    expect(afterRecentering.some((center, index) => center.distanceTo(beforeRecentering[index]) > 1)).toBe(true);
    manager.dispose();
  });

  it('continues generating the forward horizon as the player advances through cell boundaries', () => {
    const manager = new HorizonImpostorManager(DEFAULT_CITY_CONFIG);
    const cellSize = getCellSize(DEFAULT_CITY_CONFIG);
    const radius = CITY_CONFIG.horizon.horizonRadius;
    const active = new Set<string>();
    const drainAt = (x: number) => {
      manager.update(x, 0, active, false, () => false, 17 * 1024);
      manager.takeUploadedBufferBytes();
      let ticks = 0;
      while (manager.needsRecenter(x, 0) && ticks < 64) {
        manager.update(x, 0, active, false, () => false, 17 * 1024);
        manager.takeUploadedBufferBytes();
        ticks++;
      }
      expect(ticks).toBeLessThan(64);
    };

    manager.update(0, 0, active, true, () => false);
    manager.takeUploadedBufferBytes();
    const initialInstances = manager.getVisibleInstanceCount();
    let minimumForwardCells = Number.POSITIVE_INFINITY;
    for (let x = 5; x <= 500; x += 5) {
      drainAt(x);
      const ringCx = Math.round(x / cellSize);
      const edgeOffset = Math.floor((radius - cellSize * 2) / cellSize);
      let found = false;
      for (let side = -10; side <= 10; side++) {
        const key = `${ringCx + edgeOffset},${side}`;
        if (generateCell(ringCx + edgeOffset, side, DEFAULT_CITY_CONFIG).isPark) continue;
        if (manager.getCellRepresentationTierForAudit(key, () => false) !== 'none') found = true;
      }
      const forwardCells = manager.getVisibleCompassCoverageForAudit(x, 0, radius).east;
      minimumForwardCells = Math.min(minimumForwardCells, forwardCells);
      expect(found, `no newly generated horizon building near the forward ring edge at x=${x}`).toBe(true);
      expect(manager.getVisibleInstanceCount()).toBeGreaterThan(initialInstances * 0.9);
      expect(forwardCells).toBeGreaterThan(500);
    }
    expect(minimumForwardCells).toBeGreaterThan(500);
    manager.dispose();
  });

  it('recenters the complete skyline far from origin in car and noclip travel', () => {
    const manager = new HorizonImpostorManager(DEFAULT_CITY_CONFIG);
    const cellSize = getCellSize(DEFAULT_CITY_CONFIG);
    manager.update(0, 0, new Set(), true, () => false);
    const spawnCount = manager.getVisibleInstanceCount();
    const destinations = [
      { mode: 'car', x: 0, z: 4000 },
      { mode: 'car', x: 4000, z: 0 },
      { mode: 'noclip', x: 0, z: -4000 },
      { mode: 'noclip', x: 5000, z: 5000 },
    ];
    for (const destination of destinations) {
      const activeCell = `${Math.round(destination.x / cellSize)},${Math.round(destination.z / cellSize)}`;
      manager.update(destination.x, destination.z, new Set([activeCell]), false, () => false, 17 * 1024);
      let ticks = 0;
      while (manager.needsRecenter(destination.x, destination.z) && ticks < 2500) {
        manager.update(destination.x, destination.z, new Set([activeCell]), false, () => false, 17 * 1024);
        manager.takeUploadedBufferBytes();
        ticks++;
      }
      expect(ticks).toBeLessThan(2500);
      expect(manager.getVisibleInstanceCount()).toBeGreaterThanOrEqual(Math.floor(spawnCount * 0.9));
      const coverage = manager.getVisibleCompassCoverageForAudit(destination.x, destination.z, 2500);
      expect(coverage.visibleCells).toBeGreaterThan(1000);
      expect(coverage.north).toBeGreaterThan(0);
      expect(coverage.south).toBeGreaterThan(0);
      expect(coverage.east).toBeGreaterThan(0);
      expect(coverage.west).toBeGreaterThan(0);
      expect(coverage.northMaxDistanceM).toBeGreaterThanOrEqual(2000);
      expect(coverage.southMaxDistanceM).toBeGreaterThanOrEqual(2000);
      expect(coverage.eastMaxDistanceM).toBeGreaterThanOrEqual(2000);
      expect(coverage.westMaxDistanceM).toBeGreaterThanOrEqual(2000);
    }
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

  it('keeps smooth facade and large-prop fades opaque with local palette anchoring', () => {
    const material = injectAnalyticNightLighting(new THREE.MeshStandardMaterial(), {
      distanceFade: true,
      distanceShrink: true,
      treeFoliage: true,
    });
    expect(material.transparent).toBe(false);
    expect(material.depthWrite).toBe(true);
    const shader = {
      vertexShader: '#include <common>\n#include <worldpos_vertex>\n#include <project_vertex>',
      fragmentShader: [
        '#include <common>', '#include <map_fragment>', '#include <lights_fragment_begin>',
        '#include <opaque_fragment>', '#include <tonemapping_fragment>', '#include <fog_fragment>',
      ].join('\n'),
      uniforms: {} as Record<string, unknown>,
    };
    material.onBeforeCompile(shader as never, {} as THREE.WebGLRenderer);
    expect(shader.fragmentShader).toContain('if ( uRigidLodFade > 0.5 )');
    expect(shader.fragmentShader).toContain('outgoingLight = mix( anFadeAnchor, outgoingLight * anFadeRadiance, anLodAlpha )');
    expect(shader.vertexShader).toContain('treeLodScale');
    expect(shader.vertexShader).toContain('transformed *= treeLodScale');
    expect(shader.vertexShader).toContain('anShrink');
    expect(shader.vertexShader).not.toContain('52.9829189');
    material.dispose();
  });
});
