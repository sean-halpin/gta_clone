export const AERIAL_NEAR_START_ALTITUDE_M = 40;
export const AERIAL_NEAR_FULL_ALTITUDE_M = 280;
export const AERIAL_NEAR_MAX_M = 3.0;

/**
 * Smoothly scales `camera.near` with altitude so ground/driving views keep a
 * tight near plane (e.g. 0.5m) while high-altitude aerial/noclip views lift
 * `near` up to 3.0m for 6x better 24-bit depth-buffer precision at 200-400m.
 */
export function computeAdaptiveCameraNear(
  baseNear: number,
  cameraY: number,
  options?: {
    isDriverView?: boolean;
    minNear?: number;
    maxGroundNear?: number;
    maxAerialNear?: number;
  },
): number {
  const minNear = options?.minNear ?? 0.1;
  const maxGroundNear = options?.maxGroundNear ?? 1.0;
  const maxAerialNear = options?.maxAerialNear ?? AERIAL_NEAR_MAX_M;
  const clampedBase = Math.max(minNear, Math.min(maxGroundNear, baseNear));
  if (options?.isDriverView) return clampedBase;
  if (!Number.isFinite(cameraY) || cameraY <= AERIAL_NEAR_START_ALTITUDE_M) {
    return clampedBase;
  }
  const t = Math.max(
    0,
    Math.min(
      1,
      (cameraY - AERIAL_NEAR_START_ALTITUDE_M) /
        (AERIAL_NEAR_FULL_ALTITUDE_M - AERIAL_NEAR_START_ALTITUDE_M),
    ),
  );
  const smooth = t * t * (3 - 2 * t);
  const targetMax = Math.max(clampedBase, maxAerialNear);
  return clampedBase + (targetMax - clampedBase) * smooth;
}
