import * as THREE from 'three';

/**
 * Shared gameplay-camera uniforms consumed by every distance-based LOD, dither,
 * fog, tree-impostor swap, and vertex-frustum early-out shader.
 *
 * In normal mode these match the active camera passed to `renderer.render(...)`.
 * In Inspector / Frustum View mode these stay strictly locked to `gameplayCamera`
 * while `inspectorCamera` is used solely for rasterizing `gl_Position`.
 */
export const GAMEPLAY_CAMERA_UNIFORMS = {
  uGameplayCameraPos: { value: new THREE.Vector3(19, 26, 48) },
  uGameplayView: { value: new THREE.Matrix4() },
  uGameplayProj: { value: new THREE.Matrix4() },
  uGameplayViewProj: { value: new THREE.Matrix4() },
};

const gameplayWorldPosScratch = new THREE.Vector3();

/**
 * Updates `GAMEPLAY_CAMERA_UNIFORMS` from `gameplayCamera` with zero per-frame allocations.
 */
export function updateGameplayCameraUniforms(camera: THREE.Camera): void {
  camera.updateMatrixWorld();
  camera.getWorldPosition(gameplayWorldPosScratch);
  GAMEPLAY_CAMERA_UNIFORMS.uGameplayCameraPos.value.copy(gameplayWorldPosScratch);
  GAMEPLAY_CAMERA_UNIFORMS.uGameplayView.value.copy(camera.matrixWorldInverse);
  if ('projectionMatrix' in camera) {
    const cam = camera as THREE.PerspectiveCamera;
    GAMEPLAY_CAMERA_UNIFORMS.uGameplayProj.value.copy(cam.projectionMatrix);
    GAMEPLAY_CAMERA_UNIFORMS.uGameplayViewProj.value.multiplyMatrices(
      cam.projectionMatrix,
      cam.matrixWorldInverse,
    );
  }
}
