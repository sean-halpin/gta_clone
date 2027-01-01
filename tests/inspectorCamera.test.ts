import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import { GAMEPLAY_CAMERA_UNIFORMS, updateGameplayCameraUniforms } from '../src/camera/gameplayCameraUniforms';
import { GameplayFrustumGizmo, InspectorCameraController } from '../src/camera/inspectorCamera';
import { CHUNK_VISIBILITY_UNIFORMS } from '../src/lighting/analyticNightLighting';
import { DEFAULT_CITY_CONFIG } from '../src/world/config';
import { CityStreamer } from '../src/world/cityStreamer';
import { HorizonImpostorManager } from '../src/world/horizonImpostors';

function createStubElement(): HTMLElement {
  const listeners = new Map<string, Set<EventListener>>();
  return {
    addEventListener(type: string, fn: EventListener) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type)!.add(fn);
    },
    removeEventListener(type: string, fn: EventListener) {
      listeners.get(type)?.delete(fn);
    },
  } as unknown as HTMLElement;
}

describe('Detached Inspector Camera Zero-Coupling Invariants', () => {
  it('keeps uGameplayCameraPos, CityStreamer, chunk frustum visibility, and HorizonImpostorManager locked to gameplayCamera when inspectorCamera moves 600m away and rotates 180 deg', () => {
    const gameplayCamera = new THREE.PerspectiveCamera(70, 16 / 9, 0.5, 3000);
    gameplayCamera.position.set(19, 26, 48);
    gameplayCamera.lookAt(19, 20, -100);
    gameplayCamera.updateMatrixWorld();
    gameplayCamera.updateProjectionMatrix();

    const cityStreamer = new CityStreamer(DEFAULT_CITY_CONFIG);
    cityStreamer.update(gameplayCamera.position.x, gameplayCamera.position.z);
    cityStreamer.updateFrustum(gameplayCamera);

    const horizon = new HorizonImpostorManager(DEFAULT_CITY_CONFIG);
    horizon.update(
      gameplayCamera.position.x,
      gameplayCamera.position.z,
      cityStreamer.getActiveCellKeys(),
      true,
      (k) => cityStreamer.isChunkCommitted(k),
    );
    horizon.updateFrustumVisibility(gameplayCamera);

    updateGameplayCameraUniforms(gameplayCamera);

    // Snapshot gameplay state
    const expectedPos = GAMEPLAY_CAMERA_UNIFORMS.uGameplayCameraPos.value.clone();
    const expectedViewProj = GAMEPLAY_CAMERA_UNIFORMS.uGameplayViewProj.value.clone();
    const expectedFrustumVecs = CHUNK_VISIBILITY_UNIFORMS.uChunkSlotFrustumVisible.value.map((v) => v.clone());
    const expectedActiveChunks = new Set(cityStreamer.getActiveCellKeys());
    const expectedVisibleImpostors = horizon.getVisibleInstanceCount();

    // Activate inspector and move it 600m away, rotated 180 deg
    const stubEl = createStubElement();
    const prevWindow = (globalThis as { window?: unknown }).window;
    const prevDocument = (globalThis as { document?: unknown }).document;
    (globalThis as { window?: unknown }).window = stubEl;
    (globalThis as { document?: unknown }).document = { pointerLockElement: null };
    try {
      const inspector = new InspectorCameraController(16 / 9, stubEl);
      inspector.setActive(true, gameplayCamera);
      inspector.camera.position.set(
        gameplayCamera.position.x + 600,
        gameplayCamera.position.y + 180,
        gameplayCamera.position.z - 600,
      );
      inspector.camera.lookAt(gameplayCamera.position.x - 1000, 0, gameplayCamera.position.z + 1000);
      inspector.camera.updateMatrixWorld();

      // Re-run gameplay-locked updates (never passing inspector.camera)
      updateGameplayCameraUniforms(gameplayCamera);
      cityStreamer.updateFrustum(gameplayCamera);
      horizon.updateFrustumVisibility(gameplayCamera);

      expect(GAMEPLAY_CAMERA_UNIFORMS.uGameplayCameraPos.value.distanceTo(expectedPos)).toBe(0);
      expect(GAMEPLAY_CAMERA_UNIFORMS.uGameplayViewProj.value.elements).toEqual(expectedViewProj.elements);

      const currentFrustumVecs = CHUNK_VISIBILITY_UNIFORMS.uChunkSlotFrustumVisible.value;
      for (let i = 0; i < expectedFrustumVecs.length; i++) {
        expect(currentFrustumVecs[i].equals(expectedFrustumVecs[i])).toBe(true);
      }

      const currentActiveChunks = new Set(cityStreamer.getActiveCellKeys());
      expect(currentActiveChunks.size).toBe(expectedActiveChunks.size);
      for (const k of expectedActiveChunks) {
        expect(currentActiveChunks.has(k)).toBe(true);
      }
      expect(horizon.getVisibleInstanceCount()).toBe(expectedVisibleImpostors);

      inspector.dispose();
    } finally {
      (globalThis as { window?: unknown }).window = prevWindow;
      (globalThis as { document?: unknown }).document = prevDocument;
      cityStreamer.dispose();
      horizon.dispose();
    }
  });

  it('GameplayFrustumGizmo has 0 visible drawables when OFF and exactly 2 lightweight drawables when ON', () => {
    const gizmo = new GameplayFrustumGizmo();
    const cam = new THREE.PerspectiveCamera(70, 16 / 9, 0.5, 3000);
    cam.position.set(19, 26, 48);
    cam.updateMatrixWorld();

    expect(gizmo.group.visible).toBe(false);
    expect(gizmo.isVisible()).toBe(false);

    gizmo.setVisible(true);
    gizmo.update(cam, 200, 165);
    expect(gizmo.group.visible).toBe(true);
    expect(gizmo.group.children.length).toBe(2);
    for (const child of gizmo.group.children) {
      expect(child.castShadow).toBe(false);
      expect(child.receiveShadow).toBe(false);
      expect(child.frustumCulled).toBe(false);
    }

    gizmo.setVisible(false);
    expect(gizmo.group.visible).toBe(false);
    gizmo.dispose();
  });
});
