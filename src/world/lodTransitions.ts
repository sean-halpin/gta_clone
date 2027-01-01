export const LOD1_SWAP_OUTER_M = 200;
export const LOD1_SWAP_INNER_M = 165;
export const LOD1_SWAP_TIME_SECONDS = 0.30;
export const SMALL_PROP_FADE_OUTER_M = 165;
export const SMALL_PROP_FADE_INNER_M = 125;
export const TREE_OUTER_FADE_INNER_M = 340;
export const TREE_OUTER_FADE_OUTER_M = 420;

export function computeTreeOuterVisibility(distanceM: number): number {
  return 1 - smoothRamp01((distanceM - TREE_OUTER_FADE_INNER_M) /
    (TREE_OUTER_FADE_OUTER_M - TREE_OUTER_FADE_INNER_M));
}

export type LodFadeMode = 'legacy-warp' | 'aaa-rigid';

export function smallPropScale(distanceM: number): number {
  return 1 - smoothRamp01((distanceM - SMALL_PROP_FADE_INNER_M) /
    (SMALL_PROP_FADE_OUTER_M - SMALL_PROP_FADE_INNER_M));
}

/** Vertex scale for small street props: shrinks in `legacy-warp`, stays locked at `1.0` in `aaa-rigid`. */
export function computePropVertexScale(distanceM: number, mode: LodFadeMode): number {
  return mode === 'aaa-rigid' ? 1.0 : smallPropScale(distanceM);
}

/** Trim extrusion factor for 3D facade trims: morphs `1.0 -> 0.12` in `legacy-warp`, stays locked at `1.0` in `aaa-rigid`. */
export function computeTrimExtrusionFactor(
  distanceM: number,
  mode: LodFadeMode,
  detailFadeNearM = 115,
  detailFadeFarM = 165,
): number {
  if (mode === 'aaa-rigid') return 1.0;
  const morph = 1 - smoothRamp01((distanceM - detailFadeNearM) / Math.max(1e-6, detailFadeFarM - detailFadeNearM));
  return 0.12 + (1.0 - 0.12) * morph;
}

/** Exact CPU mirror of the GLSL Interleaved Gradient Noise (IGN) screen-door threshold. */
export function interleavedGradientNoise(fragX: number, fragY: number): number {
  const dot = fragX * 0.06711056 + fragY * 0.00583715;
  const inner = dot - Math.floor(dot);
  const outer = 52.9829189 * inner;
  return outer - Math.floor(outer);
}

/** Tree card <-> crossed impostor scale and blend factor across `impostorDist ± max(transition, 24)/2`. */
export function computeTreeLodState(
  distanceM: number,
  mode: LodFadeMode,
  impostorDistM = 82,
  transitionM = 14,
): { cardScale: number; impostorScale: number; blend: number } {
  const half = Math.max(transitionM, 24) * 0.5;
  const blend = smoothRamp01((distanceM - (impostorDistM - half)) / (2 * half));
  if (mode === 'aaa-rigid') {
    return { cardScale: 1.0, impostorScale: 1.0, blend };
  }
  return { cardScale: 1.0 - blend, impostorScale: blend, blend };
}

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
