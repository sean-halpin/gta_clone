import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import {
  CHUNK_VISIBILITY_UNIFORMS,
  getChunkVisibilityDepthMaterial,
  setChunkSlotFrustumVisible,
  setChunkSlotVisible,
} from '../src/lighting/analyticNightLighting';
import { CityBatchPool } from '../src/world/cityBatchPool';
import { CITY_CONFIG, resetCityConfig } from '../src/config/cityConfig';
import { getShadowModeMetrics, setupEnvironment } from '../src/scene/environment';
import { DEFAULT_CITY_CONFIG } from '../src/world/config';

function makeShadowCell(material: THREE.Material, name: string): THREE.Group {
  const group = new THREE.Group();
  const mesh = new THREE.Mesh(new THREE.BoxGeometry(10, 40, 10), material);
  mesh.name = name;
  mesh.castShadow = true;
  mesh.receiveShadow = true;
  group.add(mesh);
  group.updateMatrixWorld(true);
  return group;
}

describe('behind-camera shadow-caster integrity', () => {
  it('keeps off-screen committed shadow casters in a single contiguous draw range and gates customDepthMaterial on uChunkSlotVisible only', () => {
    const pool = new CityBatchPool();
    const material = new THREE.MeshStandardMaterial();
    const propSlots = new Map<string, import('../src/world/cityBatcher').PropSlotRef[]>();
    const fades = new Map<string, import('../src/world/cityBatcher').ChunkFadeBufferRange[]>();

    const aheadA = makeShadowCell(material, 'building-core');
    const behind = makeShadowCell(material, 'building-core');
    const aheadB = makeShadowCell(material, 'building-core');
    const roofSlab = makeShadowCell(material, 'building-roof-slab');

    // Place chunks with distinct lifecycle slot IDs.
    pool.setChunk('ahead-a', aheadA, 0, 1, new Map(), propSlots, fades, 1);
    pool.setChunk('behind', behind, 0, 1, new Map(), propSlots, fades, 2);
    pool.setChunk('ahead-b', aheadB, 0, 1, new Map(), propSlots, fades, 3);
    pool.setChunk('roof', roofSlab, 0, 1, new Map(), propSlots, fades, 4);

    // Simulate committed behind-camera chunk: upload-visible = 1, main-camera frustum-visible = 0.
    setChunkSlotVisible(2, true);
    setChunkSlotFrustumVisible(2, false);
    expect(CHUNK_VISIBILITY_UNIFORMS.uChunkSlotVisible.value[0].z).toBe(1);
    expect(CHUNK_VISIBILITY_UNIFORMS.uChunkSlotFrustumVisible.value[0].z).toBe(0);

    // Notify pool that only ahead chunks are in the main camera frustum.
    pool.setFrustumVisibleChunks(new Set(['ahead-a', 'ahead-b', 'roof']));

    const coreMesh = pool.group.children.find((child) => child.name === 'building-core') as THREE.InstancedMesh;
    expect(coreMesh).toBeDefined();
    expect(coreMesh.castShadow).toBe(true);
    expect(coreMesh.frustumCulled).toBe(false);

    // (a) Shadow-casting MergedPool must NOT split or drop the behind-camera chunk.
    const audit = pool.getLivePoolAuditSummary().find((row) => row.poolName === 'building-core')!;
    expect(audit.triangles).toBe(48); // 4 boxes × 12 tris (ahead-a, behind, ahead-b, roof share material+caster)
    expect(audit.submittedTriangles).toBe(48);
    expect(coreMesh.geometry.groups.length).toBeLessThanOrEqual(1);

    // Remove an interior chunk to create a hole; shadow caster must remain a single contiguous span (0 splits).
    pool.removeChunk('behind', propSlots, fades);
    expect(coreMesh.geometry.groups.length).toBeLessThanOrEqual(1);

    // (b) customDepthMaterial must reference ONLY uChunkSlotVisible and NEVER uChunkSlotFrustumVisible.
    const depthMat = coreMesh.customDepthMaterial as THREE.MeshDepthMaterial;
    expect(depthMat).toBe(getChunkVisibilityDepthMaterial());
    expect(depthMat).toBeInstanceOf(THREE.MeshDepthMaterial);

    const mockShader = {
      uniforms: {} as Record<string, unknown>,
      vertexShader: '#include <common>\n#include <project_vertex>',
      fragmentShader: '',
    };
    depthMat.onBeforeCompile(mockShader as unknown as THREE.WebGLProgramParametersWithUniforms, {} as THREE.WebGLRenderer);
    expect(mockShader.uniforms.uChunkSlotVisible).toBe(CHUNK_VISIBILITY_UNIFORMS.uChunkSlotVisible);
    expect(mockShader.uniforms.uChunkSlotFrustumVisible).toBeUndefined();
    expect(mockShader.vertexShader).toContain('uChunkSlotVisible');
    expect(mockShader.vertexShader).not.toContain('uChunkSlotFrustumVisible');

    // Clean up
    setChunkSlotVisible(2, true);
    setChunkSlotFrustumVisible(2, true);
    pool.dispose(propSlots, fades);
    for (const group of [aheadA, behind, aheadB, roofSlab]) {
      group.traverse((obj) => {
        if (obj instanceof THREE.Mesh) obj.geometry.dispose();
      });
    }
    material.dispose();
  });

  it('keeps 180m towers located 40-100m behind the camera inside the shadow ortho frustum and [near, far] across sun angles', () => {
    resetCityConfig();
    CITY_CONFIG.lighting.shadowMode = 'aaa-extended';
    const scene = new THREE.Scene();
    const env = setupEnvironment(scene, DEFAULT_CITY_CONFIG);
    const metrics = getShadowModeMetrics('aaa-extended', 4096);

    const elevations = [15, 32, 45, 60, 85];
    const azimuths = [0, 35, 90, 180, 270];
    const behindDistances = [40, 60, 80, 100];
    const towerHeight = 180;

    for (const el of elevations) {
      for (const az of azimuths) {
        CITY_CONFIG.lighting.sunElevation = el;
        CITY_CONFIG.lighting.sunAzimuth = az;
        env.applyLiveConfig();

        // Camera at origin looking away from the sun (worst case: sun & tower are directly behind camera).
        const azRad = THREE.MathUtils.degToRad(az);
        const sunDirX = Math.sin(azRad);
        const sunDirZ = Math.cos(azRad);
        env.updateShadowTarget(0, 0, -sunDirX, -sunDirZ, metrics.freeFlyLeadMeters);

        const cam = env.sunLight.shadow.camera;
        // Build sun camera view matrix matching DirectionalLightShadow.updateMatrices.
        cam.position.copy(env.sunLight.position);
        cam.lookAt(env.sunLight.target.position);
        cam.updateMatrixWorld(true);
        cam.updateProjectionMatrix();

        const viewMat = new THREE.Matrix4().copy(cam.matrixWorld).invert();
        const pt = new THREE.Vector3();

        for (const dist of behindDistances) {
          // Tower base and roof sitting `dist` meters behind the camera toward the sun.
          for (const y of [0, towerHeight]) {
            pt.set(sunDirX * dist, y, sunDirZ * dist).applyMatrix4(viewMat);
            const depthFromSun = -pt.z;
            expect(
              depthFromSun,
              `el=${el} az=${az} dist=${dist} y=${y}: depth ${depthFromSun.toFixed(1)} must exceed near=${cam.near}`,
            ).toBeGreaterThanOrEqual(cam.near);
            expect(
              depthFromSun,
              `el=${el} az=${az} dist=${dist} y=${y}: depth ${depthFromSun.toFixed(1)} must be below far=${cam.far}`,
            ).toBeLessThanOrEqual(cam.far);
            expect(
              pt.x,
              `el=${el} az=${az} dist=${dist} y=${y}: light-space x=${pt.x.toFixed(1)} outside [${cam.left}, ${cam.right}]`,
            ).toBeGreaterThanOrEqual(cam.left);
            expect(pt.x).toBeLessThanOrEqual(cam.right);
            expect(
              pt.y,
              `el=${el} az=${az} dist=${dist} y=${y}: light-space y=${pt.y.toFixed(1)} outside [${cam.bottom}, ${cam.top}]`,
            ).toBeGreaterThanOrEqual(cam.bottom);
            expect(pt.y).toBeLessThanOrEqual(cam.top);
          }
        }
      }
    }

    env.dispose();
  });
});
