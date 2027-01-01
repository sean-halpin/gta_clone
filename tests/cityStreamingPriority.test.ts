import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import { DEFAULT_CITY_CONFIG, getCellSize } from '../src/world/config';
import { CityStreamer, shouldStageDetailTier, writeNoclipStreamVectors, type NoclipStreamVectors } from '../src/world/cityStreamer';
import { CHUNK_VISIBILITY_UNIFORMS } from '../src/lighting/analyticNightLighting';

describe('CityStreamer close-range catch-up', () => {
  it('updates per-slot frustum visibility while retaining the close safety radius', () => {
    const streamer = new CityStreamer({ ...DEFAULT_CITY_CONFIG, viewRadius: 2 });
    try {
      streamer.update(0, 0, 0, 0, 0.5, 315 * 1024, 0, 0, 0, -1);
      streamer.takeUploadedBufferBytes();
      const camera = new THREE.PerspectiveCamera(68, 16 / 9, 0.1, 1500);
      camera.position.set(0, 32, 0);
      camera.lookAt(0, 32, 300);
      camera.updateProjectionMatrix();
      camera.updateMatrixWorld(true);
      const readFlag = (values: THREE.Vector4[], slot: number) => {
        const value = values[slot >> 2];
        return [value.x, value.y, value.z, value.w][slot & 3];
      };

      let behindSlot = 0;
      const safeSlot = streamer.getChunkUploadProgress('0,0').slotId;
      for (const key of streamer.getMountedCellKeysForAudit()) {
        const cz = Number(key.slice(key.indexOf(',') + 1));
        const slot = streamer.getChunkUploadProgress(key).slotId;
        if (slot <= 0) continue;
        if (cz <= -2 && behindSlot === 0) behindSlot = slot;
      }
      expect(behindSlot).toBeGreaterThan(0);
      expect(safeSlot).toBeGreaterThan(0);
      const lifecycleBefore = readFlag(CHUNK_VISIBILITY_UNIFORMS.uChunkSlotVisible.value, behindSlot);
      streamer.updateFrustum(camera);
      expect(readFlag(CHUNK_VISIBILITY_UNIFORMS.uChunkSlotFrustumVisible.value, behindSlot)).toBe(0);
      expect(readFlag(CHUNK_VISIBILITY_UNIFORMS.uChunkSlotFrustumVisible.value, safeSlot)).toBe(1);
      // Frustum culling is independent from lifecycle/commit visibility.
      expect(readFlag(CHUNK_VISIBILITY_UNIFORMS.uChunkSlotVisible.value, behindSlot)).toBe(lifecycleBefore);
    } finally {
      streamer.dispose();
    }
  });

  it('pre-stages forward detail through the padded fade radius, not just to the shader edge', () => {
    expect(shouldStageDetailTier(180, 195, true, 180, 0, 38)).toBe(true);
    expect(shouldStageDetailTier(194, 195, true, 194, 0, 38)).toBe(true);
    expect(shouldStageDetailTier(196, 195, true, 196, 0, 38)).toBe(false);
    expect(shouldStageDetailTier(180, 195, true, 180, 58, 38)).toBe(false);
    expect(shouldStageDetailTier(110, 195, false, 0, 0, 38)).toBe(true);
  });

  it('builds and commits a 25m cell after a 90 degree turn ahead of queued distant cells', () => {
    const cellSize = getCellSize(DEFAULT_CITY_CONFIG);
    const streamer = new CityStreamer({ ...DEFAULT_CITY_CONFIG, viewRadius: 1 });
    try {
      // Start far west, then stage a long +X avenue so distant work remains in
      // the admission queue while the cell at the origin is still unloaded.
      streamer.update(-400, 0, -400, 0, 0.5, 315 * 1024, -400, 0, 0, 1);
      streamer.takeUploadedBufferBytes();
      streamer.update(-215, 0, -115, 0, 1.4, 315 * 1024, -215, 0, 1, 0);
      streamer.takeUploadedBufferBytes();
      const targetKey = '0,0';
      expect(streamer.getChunkUploadProgress(targetKey).state).toBe('EMPTY');
      expect(streamer.getPendingCellQueueCount()).toBeGreaterThan(0);
      expect(streamer.getPendingUploadChunkSnapshot(-215, 0).some((cell) => cell.distanceM > 100)).toBe(true);

      // Brake/turn 90° and approach the target. Its center is at x=0, 25m from
      // the real camera, while old queued work was staged ahead from the west.
      const frameUploads: number[] = [];
      for (let frame = 0; frame < 6; frame++) {
        streamer.update(-25, 0, -25, 0, 0.5, 315 * 1024, -25, 0, 1, 0);
        frameUploads.push(streamer.takeUploadedBufferBytes());
        const progress = streamer.getChunkUploadProgress(targetKey);
        if (progress.committed) break;
      }

      const progress = streamer.getChunkUploadProgress(targetKey);
      expect(progress.state).toBe('COMMITTED');
      expect(progress.committed).toBe(true);
      expect(progress.distanceM).toBeCloseTo(25, 0);
      expect(progress.queuedFrame).toBeGreaterThan(0);
      expect(progress.enteredCloseRangeFrame).toBeGreaterThan(0);
      expect(progress.queuedFrame).toBeGreaterThanOrEqual(progress.enteredCloseRangeFrame);
      expect(progress.cpuBuildFrame).toBeGreaterThanOrEqual(progress.queuedFrame);
      expect(progress.gpuUploadStartFrame).toBeGreaterThanOrEqual(progress.cpuBuildFrame);
      expect(progress.coreReadyFrame).toBeGreaterThanOrEqual(progress.gpuUploadStartFrame);
      expect(progress.lod1HideFrame).toBe(progress.coreReadyFrame);
      expect(progress.detailReadyFrame).toBe(-1);
      expect(progress.lod1HideFrame - progress.enteredCloseRangeFrame).toBeLessThanOrEqual(6);
      expect(Math.max(...frameUploads)).toBeLessThanOrEqual(315 * 1024);
      expect(cellSize).toBe(38);
    } finally {
      streamer.dispose();
    }
  });

  it('upgrades a newly faced building within four frames during 50m-altitude noclip flight without waiting for detail', () => {
    const streamer = new CityStreamer({ ...DEFAULT_CITY_CONFIG, viewRadius: 1 });
    const cameraPosition = { x: 25, y: 50, z: 0 };
    const motion: NoclipStreamVectors = {
      speedMps: 0,
      velocityForwardX: 0,
      velocityForwardZ: 1,
      viewForwardX: 0,
      viewForwardZ: 1,
    };
    try {
      // Build an avenue facing +X. Cell 0,0 is behind and just outside the
      // hero radius; after the camera turns 180°, it is 25m ahead in XZ.
      streamer.update(400, 0, 400, 0, 0.5, 315 * 1024, 400, 0, 1, 0);
      streamer.takeUploadedBufferBytes();
      streamer.update(215, 0, 115, 0, 1.4, 315 * 1024, 215, 0, 1, 0);
      streamer.takeUploadedBufferBytes();
      const targetKey = '0,0';
      expect(streamer.getChunkUploadProgress(targetKey).state).toBe('EMPTY');

      // Check velocity capture separately, then stop and turn 180° to face the
      // target. Elevation is present on the camera position, but the streamer
      // receives only its horizontal coordinates.
      writeNoclipStreamVectors(motion, 12, 0, 1, 0);
      expect(motion.speedMps).toBe(12);
      expect(motion.velocityForwardX).toBe(1);
      for (let frame = 0; frame < 2; frame++) {
        streamer.update(cameraPosition.x, cameraPosition.z, 42, 0, 1.4, 315 * 1024, cameraPosition.x, cameraPosition.z, motion.viewForwardX, motion.viewForwardZ);
        streamer.takeUploadedBufferBytes();
      }
      writeNoclipStreamVectors(motion, 0, 0, -1, 0);
      expect(motion.speedMps).toBe(0);
      expect(motion.viewForwardX).toBe(-1);
      let committedFrame = streamer.getChunkUploadProgress(targetKey).committed ? 0 : -1;
      for (let frame = 1; frame <= 4; frame++) {
        streamer.update(
          cameraPosition.x,
          cameraPosition.z,
          cameraPosition.x,
          cameraPosition.z,
          0.5,
          315 * 1024,
          cameraPosition.x,
          cameraPosition.z,
          motion.viewForwardX,
          motion.viewForwardZ,
        );
        streamer.takeUploadedBufferBytes();
        const progress = streamer.getChunkUploadProgress(targetKey);
        if (progress.committed) {
          committedFrame = frame;
          expect(progress.distanceM).toBeCloseTo(25, 0);
          expect(progress.coreReadyFrame).toBeGreaterThan(0);
          expect(progress.lod1HideFrame).toBe(progress.coreReadyFrame);
          // DETAIL may still be uploading at the shell handoff.
          expect(progress.detailReadyFrame).toBe(-1);
          break;
        }
      }
      expect(cameraPosition.y).toBe(50);
      expect(committedFrame).toBeGreaterThan(0);
      expect(committedFrame).toBeLessThanOrEqual(4);

      let detailFollowFrames = 0;
      let detailReadyFrame = streamer.getChunkUploadProgress(targetKey).detailReadyFrame;
      while (detailReadyFrame < 0 && detailFollowFrames < 20) {
        detailFollowFrames++;
        streamer.update(
          cameraPosition.x,
          cameraPosition.z,
          cameraPosition.x,
          cameraPosition.z,
          0.5,
          315 * 1024,
          cameraPosition.x,
          cameraPosition.z,
          motion.viewForwardX,
          motion.viewForwardZ,
        );
        streamer.takeUploadedBufferBytes();
        detailReadyFrame = streamer.getChunkUploadProgress(targetKey).detailReadyFrame;
      }
      expect(detailReadyFrame).toBeGreaterThan(0);
      expect(detailReadyFrame).toBeGreaterThan(streamer.getChunkUploadProgress(targetKey).lod1HideFrame);
      expect(detailFollowFrames).toBeLessThanOrEqual(6);
    } finally {
      streamer.dispose();
    }
  });
});
