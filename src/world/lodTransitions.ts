export const LOD1_SWAP_OUTER_M = 200;
export const LOD1_SWAP_INNER_M = 165;
export const LOD1_SWAP_TIME_SECONDS = 0.30;
export const SMALL_PROP_FADE_OUTER_M = 165;
export const SMALL_PROP_FADE_INNER_M = 125;

export interface Lod1SwapState {
  key?: string;
  x: number;
  z: number;
  committedAtSeconds: number;
  expired?: boolean;
}

export function smoothRamp01(value: number): number {
  const t = Math.max(0, Math.min(1, value));
  return t * t * (3 - 2 * t);
}

export function lod1DistanceOpacity(distanceM: number): number {
  return smoothRamp01((distanceM - LOD1_SWAP_INNER_M) / (LOD1_SWAP_OUTER_M - LOD1_SWAP_INNER_M));
}

export function lod1TimeOpacity(elapsedSeconds: number): number {
  return 1 - smoothRamp01(elapsedSeconds / LOD1_SWAP_TIME_SECONDS);
}

/** LOD1 remains over the committed shell until the distance or late-commit ramp reaches zero. */
export function lod1SwapOpacity(distanceM: number, elapsedSeconds: number): number {
  return Math.max(lod1DistanceOpacity(distanceM), lod1TimeOpacity(Math.max(0, elapsedSeconds)));
}

export function smallPropScale(distanceM: number): number {
  return 1 - smoothRamp01((distanceM - SMALL_PROP_FADE_INNER_M) /
    (SMALL_PROP_FADE_OUTER_M - SMALL_PROP_FADE_INNER_M));
}

/** Shared predicate for whether the two LOD1 swap passes need to be submitted. */
export function hasActiveLod1Swap(
  states: readonly Lod1SwapState[],
  cameraX: number,
  cameraZ: number,
  nowSeconds: number,
): boolean {
  for (let i = 0; i < states.length; i++) {
    const state = states[i];
    const distance = Math.hypot(state.x - cameraX, state.z - cameraZ);
    const opacity = state.expired
      ? lod1DistanceOpacity(distance)
      : lod1SwapOpacity(distance, nowSeconds - state.committedAtSeconds);
    if (opacity > 0.001) return true;
  }
  return false;
}
