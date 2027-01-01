import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import { DEFAULT_CITY_CONFIG, getCellSize } from '../src/world/config';
import { CityStreamer } from '../src/world/cityStreamer';
import { HORIZON_SECTOR_COUNT, HorizonImpostorManager } from '../src/world/horizonImpostors';
import { generateCell } from '../src/world/cityLayout';
import { computeTierLayout } from '../src/world/manhattan/ManhattanBuildingGenerator';

const YAW_STEP_DEG = 15;
const PITCHES_DEG = [-45, -20, 0, 15];
const HEIGHTS_M = [2, 80];
const ASPECT_RATIOS = [16 / 9, 21 / 9];

function setCameraPose(
  camera: THREE.PerspectiveCamera,
  x: number,
  y: number,
  z: number,
  yawDeg: number,
  pitchDeg: number,
): void {
  const yaw = THREE.MathUtils.degToRad(yawDeg);
  const pitch = THREE.MathUtils.degToRad(pitchDeg);
  camera.position.set(x, y, z);
  camera.rotation.order = 'YXZ';
  camera.rotation.set(pitch, yaw, 0);
  camera.updateMatrixWorld(true);
  camera.updateProjectionMatrix();
}

describe('360° multi-pitch frustum culling zero false-cull invariant', () => {
  it('has zero false-positive sector culls across 360° yaw, multiple pitches, heights, and aspect ratios', () => {
    const manager = new HorizonImpostorManager(DEFAULT_CITY_CONFIG);
    const cellSize = getCellSize(DEFAULT_CITY_CONFIG);

    const runSweep = (label: string, camX: number, camZ: number) => {
      let totalFalseCulls = 0;
      let totalSectorCulledRatio = 0;
      let totalFineCulledRatio = 0;
      let poseCount = 0;
      let worstPose = '';

      for (const aspect of ASPECT_RATIOS) {
        const camera = new THREE.PerspectiveCamera(50, aspect, 0.5, 3000);
        for (const height of HEIGHTS_M) {
          for (const pitchDeg of PITCHES_DEG) {
            for (let yawDeg = 0; yawDeg < 360; yawDeg += YAW_STEP_DEG) {
              setCameraPose(camera, camX, height, camZ, yawDeg, pitchDeg);
              const result = manager.countFalseCulledInstancesForAudit(camera);
              if (result.falseCullCount > 0 && worstPose === '') {
                worstPose = `${label} aspect=${aspect.toFixed(2)} y=${height} pitch=${pitchDeg} yaw=${yawDeg} false=${result.falseCullCount}`;
              }
              totalFalseCulls += result.falseCullCount;

              const stats = manager.getSectorCullStatsForAudit(camera);
              if (stats.totalTriangles > 0) {
                totalSectorCulledRatio += stats.sectorCulledTriangles / stats.totalTriangles;
                totalFineCulledRatio += stats.fineBoundsCulledEstimateTriangles / stats.totalTriangles;
              }
              poseCount += 1;
            }
          }
        }
      }

      const avgSectorCulledPct = (totalSectorCulledRatio / Math.max(1, poseCount)) * 100;
      const avgFineCulledPct = (totalFineCulledRatio / Math.max(1, poseCount)) * 100;
      console.log(
        `[frustum360] ${label}: falseCulls=${totalFalseCulls} avgSectorCulled=${avgSectorCulledPct.toFixed(1)}% avgFineCulled=${avgFineCulledPct.toFixed(1)}% poses=${poseCount}`,
      );
      expect(totalFalseCulls, worstPose || label).toBe(0);
      expect(avgFineCulledPct, `${label} avg culled %`).toBeGreaterThanOrEqual(45);
      expect(avgSectorCulledPct, `${label} avg sector culled %`).toBeGreaterThanOrEqual(35);
    };

    // 1. Initial full build at origin (0, 0).
    manager.update(0, 0, new Set(), true);
    runSweep('origin(0,0)', 0, 0);

    // 2. Step several cells away from origin so existing instances remain in their
    //    original sector meshes while ringX/ringZ shift (reproducing the wedge-drift bug).
    manager.update(cellSize * 2, cellSize * 2, new Set(), false);
    manager.update(cellSize * 4, cellSize * 3, new Set(), false);
    runSweep('drifted(4,3)', cellSize * 4, cellSize * 3);

    // 3. Teleport to (4000, 4000), force build, then step across multiple cell boundaries.
    manager.update(4000, 4000, new Set(), true);
    manager.update(4000 + cellSize * 2, 4000 - cellSize * 2, new Set(), false);
    manager.update(4000 + cellSize * 3, 4000 - cellSize * 3, new Set(), false);
    runSweep('far(4000,4000)+drift', 4000 + cellSize * 3, 4000 - cellSize * 3);

    // Verify every sector's Box3 is valid and non-empty.
    for (let sector = 0; sector < HORIZON_SECTOR_COUNT; sector++) {
      const box = manager.getSectorBoundsForAudit(sector);
      expect(box.isEmpty()).toBe(false);
    }

    manager.dispose();
  });

  it('keeps LOD0 chunk AABBs enclosing true building height and zero false-culled chunks across 360° sweep', () => {
    const streamer = new CityStreamer(DEFAULT_CITY_CONFIG);

    const verifyLod0Sweep = (label: string, camX: number, camZ: number) => {
      const activeKeys = streamer.getActiveCellKeys();
      expect(activeKeys.size).toBeGreaterThan(0);

      // Verify every active cell's AABB covers its true deterministic building height + margin.
      for (const key of activeKeys) {
        const bounds = streamer.getCellBoundsForAudit(key);
        expect(bounds, `${label} missing bounds for ${key}`).toBeDefined();
        const [cx, cz] = key.split(',').map(Number);
        const cell = generateCell(cx, cz, DEFAULT_CITY_CONFIG);
        if (!cell.isPark) {
          const expectedTop = computeTierLayout(cell.building).totalHeight;
          expect(bounds!.max.y, `${label} ${key} maxY too low`).toBeGreaterThanOrEqual(expectedTop + 20);
        }
      }

      const frustum = new THREE.Frustum();
      const projView = new THREE.Matrix4();
      let falseCulls = 0;
      let worstPose = '';

      for (const aspect of ASPECT_RATIOS) {
        const camera = new THREE.PerspectiveCamera(50, aspect, 0.5, 3000);
        for (const height of HEIGHTS_M) {
          for (const pitchDeg of PITCHES_DEG) {
            for (let yawDeg = 0; yawDeg < 360; yawDeg += YAW_STEP_DEG) {
              setCameraPose(camera, camX, height, camZ, yawDeg, pitchDeg);
              streamer.updateFrustum(camera);
              const visibleKeys = streamer.getFrustumVisibleCellKeysForAudit();
              projView.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
              frustum.setFromProjectionMatrix(projView);

              for (const key of activeKeys) {
                const bounds = streamer.getCellBoundsForAudit(key);
                if (!bounds) continue;
                if (frustum.intersectsBox(bounds) && !visibleKeys.has(key)) {
                  falseCulls += 1;
                  if (!worstPose) {
                    worstPose = `${label} key=${key} aspect=${aspect.toFixed(2)} y=${height} pitch=${pitchDeg} yaw=${yawDeg}`;
                  }
                }
              }
            }
          }
        }
      }

      expect(falseCulls, worstPose || label).toBe(0);
    };

    // Populate at origin (initial load synchronously mounts all in-radius cells).
    streamer.update(0, 0);
    verifyLod0Sweep('lod0-origin', 0, 0);

    // Move far away to evict origin chunks and populate (4000, 4000).
    for (let i = 0; i < 40; i++) streamer.update(4000, 4000, 4000, 4000, 0.5, Number.POSITIVE_INFINITY);
    verifyLod0Sweep('lod0-4000', 4000, 4000);

    // Re-enter origin (exercises eviction + re-entry bounds lifecycle).
    for (let i = 0; i < 40; i++) streamer.update(0, 0, 0, 0, 0.5, Number.POSITIVE_INFINITY);
    verifyLod0Sweep('lod0-reenter-origin', 0, 0);

    streamer.dispose();
  });
});
