/**
 * Shared Visual Lifecycle Convention for entity spawning, despawning, streaming,
 * and LOD transitions across NPCs, vehicles, props, trees, and environmental objects.
 *
 * Design principles:
 *   1. Zero morphing, stretching, or uniform scaling during lifecycle/LOD changes.
 *   2. Prefer spawning, despawning, and LOD switching outside the camera frustum
 *      or beyond visible distances (Simulation Bubble outer/dormant bands).
 *   3. When a visible transition is unavoidable, use subtle GPU-driven dithered
 *      opacity fades (`transparent: false`, `depthWrite: true`) preserving normal
 *      geometry, proportions, lighting, and depth-buffer behavior.
 *   4. Apply symmetric hysteresis around every distance boundary so stationary or
 *      slowly moving cameras never cause repeated transitions.
 *   5. Zero per-frame heap allocations inside hot loops.
 *
 * Pure module (zero Three.js dependency) so all math and GLSL helpers are directly
 * unit-testable in Node.
 */

export type VisualLifecyclePhase =
  | 'dormant'
  | 'spawning'
  | 'fading-in'
  | 'visible'
  | 'fading-out'
  | 'despawning';

/** Default duration (s) for visible spawn/despawn dither fades. */
export const DEFAULT_SPAWN_FADE_DURATION_S = 0.45;
export const DEFAULT_DESPAWN_FADE_DURATION_S = 0.40;
/** Default duration (s) for complementary in-frustum LOD cross-dissolves. */
export const DEFAULT_LOD_CROSSFADE_DURATION_S = 0.28;
/** Default cosine margin added around the horizontal view cone for off-frustum spawning. */
export const DEFAULT_FRUSTUM_MARGIN_RAD = 0.14;

/**
 * Shared GLSL helpers for GPU-driven dithered opacity transitions.
 *
 * - `vlInterleavedGradientNoise(vec2)`: screen-space IGN (good for moving/skinned
 *   meshes and complementary LOD cross-dissolves where two meshes overlap pixels).
 * - `vlWorldThreshold(vec3)`: quantized world-space noise anchored to a 0.1 m grid
 *   so static geometry (props, parked cars, facade trim, litter) never exhibits
 *   swimming/crawling shimmer as the camera pans or rotates.
 * - `vlShouldDiscard(float alpha, float threshold)`: early-outs when `alpha >= 0.999`
 *   so fully visible geometry pays zero dither overhead.
 * - `vlShouldDiscardComplement(float blend, float threshold, float isIncoming)`:
 *   zero-gap, zero-double-overlap complementary crossfade between outgoing LOD
 *   (`isIncoming < 0.5`) and incoming LOD (`isIncoming > 0.5`).
 */
export const VISUAL_LIFECYCLE_GLSL = /* glsl */ `
float vlInterleavedGradientNoise( vec2 fragCoord ) {
  return fract( 52.9829189 * fract( dot( fragCoord, vec2( 0.06711056, 0.00583715 ) ) ) );
}

float vlWorldThreshold( vec3 worldPos ) {
  vec3 cell = floor( worldPos * 10.0 + 0.5 );
  return fract( sin( dot( cell, vec3( 127.1, 311.7, 74.7 ) ) ) * 43758.5453 );
}

bool vlShouldDiscard( float alpha, float threshold ) {
  if ( alpha >= 0.999 ) return false;
  if ( alpha <= 0.001 ) return true;
  return alpha <= threshold;
}

bool vlShouldDiscardComplement( float blend, float threshold, float isIncoming ) {
  float b = clamp( blend, 0.0, 1.0 );
  if ( isIncoming < 0.5 ) {
    if ( b <= 0.001 ) return false;
    if ( b >= 0.999 ) return true;
    return threshold < b;
  }
  if ( b >= 0.999 ) return false;
  if ( b <= 0.001 ) return true;
  return threshold >= b;
}
`;

export interface CameraFrustumCone {
  /** Camera world X. */
  camX: number;
  /** Camera world Z. */
  camZ: number;
  /** Normalized horizontal forward X. */
  fwdX: number;
  /** Normalized horizontal forward Z. */
  fwdZ: number;
  /** Cosine of half horizontal FOV (already widened by margin if desired). */
  cosHalfFov: number;
}

/**
 * Fast allocation-free horizontal view-cone test for preferring off-frustum
 * spawns, despawns, and LOD switches.
 *
 * Returns `true` when the point `(wx, wz)` (expanded by `paddingRadiusM`) lies
 * within the camera's forward horizontal cone.
 */
export function isPointInHorizontalFrustum(
  wx: number,
  wz: number,
  cone: CameraFrustumCone,
  paddingRadiusM = 0,
): boolean {
  const dx = wx - cone.camX;
  const dz = wz - cone.camZ;
  const distSq = dx * dx + dz * dz;
  // Points virtually on top of or inside padding of the camera are treated as visible.
  const pad = Math.max(0, paddingRadiusM);
  if (distSq <= pad * pad + 1e-4) return true;
  const dist = Math.sqrt(distSq);
  const dot = (dx * cone.fwdX + dz * cone.fwdZ) / dist;
  // Account for angular radius of `paddingRadiusM` at `dist`.
  const angularSlack = pad > 0 ? Math.min(0.5, pad / dist) : 0;
  const threshold = Math.max(-1, cone.cosHalfFov - angularSlack);
  return dot >= threshold;
}

/**
 * Returns a preference score in `[0..1]` where higher means better suited for
 * an imperceptible spawn/despawn (1.0 = directly behind camera).
 */
export function computeOffscreenPreferenceScore(
  wx: number,
  wz: number,
  cone: CameraFrustumCone,
): number {
  const dx = wx - cone.camX;
  const dz = wz - cone.camZ;
  const distSq = dx * dx + dz * dz;
  if (distSq < 1e-4) return 0;
  const invDist = 1 / Math.sqrt(distSq);
  const forwardDot = (dx * cone.fwdX + dz * cone.fwdZ) * invDist; // +1 ahead, -1 behind
  return Math.max(0, Math.min(1, (1 - forwardDot) * 0.5));
}

/**
 * Advances a scalar fade value `[0..1]` smoothly toward `target` at a fixed
 * rate derived from `durationSec` without overshoot.
 */
export function advanceFadeTowards(
  current: number,
  target: number,
  dtSec: number,
  durationSec: number,
): number {
  const clampedTarget = Math.max(0, Math.min(1, target));
  const clampedCurrent = Math.max(0, Math.min(1, current));
  if (durationSec <= 1e-5) return clampedTarget;
  const step = Math.max(0, dtSec) / durationSec;
  if (clampedCurrent < clampedTarget) {
    return Math.min(clampedTarget, clampedCurrent + step);
  }
  if (clampedCurrent > clampedTarget) {
    return Math.max(clampedTarget, clampedCurrent - step);
  }
  return clampedTarget;
}

/**
 * Selects a discrete 3-tier LOD (`0 | 1 | 2`) with symmetric hysteresis around
 * both boundaries so entities hovering near a tier edge never oscillate.
 */
export function chooseLodTierWithHysteresis(
  distanceM: number,
  prevLod: 0 | 1 | 2,
  lod1DistanceM: number,
  lod2DistanceM: number,
  hysteresisM: number,
): 0 | 1 | 2 {
  const h = Math.max(0, hysteresisM);
  const l1 = Math.max(1, lod1DistanceM);
  const l2 = Math.max(l1 + h * 2 + 1, lod2DistanceM);

  if (prevLod === 0) {
    if (distanceM > l2 + h) return 2;
    if (distanceM > l1 + h) return 1;
    return 0;
  }
  if (prevLod === 1) {
    if (distanceM < l1 - h) return 0;
    if (distanceM > l2 + h) return 2;
    return 1;
  }
  if (distanceM < l1 - h) return 0;
  if (distanceM < l2 - h) return 1;
  return 2;
}

/**
 * Pure CPU mirror of `vlWorldThreshold(worldPos)` for deterministic Node tests.
 */
export function quantizedWorldThreshold(wx: number, wy: number, wz: number): number {
  const cx = Math.floor(wx * 10 + 0.5);
  const cy = Math.floor(wy * 10 + 0.5);
  const cz = Math.floor(wz * 10 + 0.5);
  const s = Math.sin(cx * 127.1 + cy * 311.7 + cz * 74.7) * 43758.5453;
  return s - Math.floor(s);
}
