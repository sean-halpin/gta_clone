import type { PropSlotRef } from './cityBatcher';

/**
 * A sleeping parked-car collider may be present only while its static pooled
 * car is resident and fully uploaded. Awake/moved cars are allowed to keep
 * their collider because the dynamic damage visual owns their presentation.
 */
export function shouldKeepSleepingParkedCarCollider(
  hasReadyStaticVisual: boolean,
  moved: boolean,
  bodyActive: boolean,
): boolean {
  return hasReadyStaticVisual || moved || bodyActive;
}

/** Checks the actual pooled coupe instance, excluding its optional contact-shadow slot. */
export function hasReadyParkedCarVisualSlot(
  refs: readonly PropSlotRef[] | undefined,
  chunkHasPendingCarUpload: (chunkKey: string) => boolean,
): boolean {
  if (!refs) return false;
  for (const ref of refs) {
    const mesh = ref.mesh;
    if (ref.isShadow || mesh.name !== 'prop-parked-car-coupe') continue;
    if (!mesh.visible || ref.index < 0 || ref.index >= mesh.count || !mesh.instanceColor) continue;
    if (ref.chunkKey && chunkHasPendingCarUpload(ref.chunkKey)) continue;

    const offset = ref.index * 16;
    const elements = mesh.instanceMatrix.array as ArrayLike<number>;
    const linearEnergy =
      elements[offset] ** 2 + elements[offset + 1] ** 2 + elements[offset + 2] ** 2 +
      elements[offset + 4] ** 2 + elements[offset + 5] ** 2 + elements[offset + 6] ** 2 +
      elements[offset + 8] ** 2 + elements[offset + 9] ** 2 + elements[offset + 10] ** 2;
    if (Number.isFinite(linearEnergy) && linearEnergy > 1e-8) return true;
  }
  return false;
}

