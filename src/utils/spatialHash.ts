/**
 * Stateless, deterministic 3D integer hash (Murmur3 / Squirrel3-style bit mixing)
 * returning a float in `[0.0, 1.0)`.
 *
 * Quantizes world coordinates to 0.1m steps so floating-point precision jitter
 * across chunk reloads or LOD switches never changes a window's or prop's state.
 */
export function spatialHash(x: number, y: number, z: number, salt = 0): number {
  const xi = Math.round(x * 10) | 0;
  const yi = Math.round(y * 10) | 0;
  const zi = Math.round(z * 10) | 0;
  const si = salt | 0;

  let h = (Math.imul(xi, 374761393) + Math.imul(yi, 668265263) + Math.imul(zi, 2147483647) + Math.imul(si, 1274126177)) | 0;
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  h = h ^ (h >>> 16);
  return (h >>> 0) / 4294967296;
}

export interface StreamingRadiusResult {
  loadRadiusMeters: number;
  unloadRadiusMeters: number;
  loadRadiusCells: number;
  unloadRadiusCells: number;
}

/**
 * Computes horizon-locked chunk load & unload radii (with hysteresis buffer)
 * so new chunks always mount outside `fogFar` and never pop into clear view.
 */
export function computeEffectiveChunkRadius(
  cellSize: number,
  fogFar: number,
  options: {
    lockLoadRadiusToFog: boolean;
    chunkLoadRadius: number;
    maxCells?: number;
  },
): StreamingRadiusResult {
  const safeCell = Math.max(1, cellSize);
  const rawLoad = options.lockLoadRadiusToFog
    ? Math.max(options.chunkLoadRadius, fogFar + safeCell)
    : options.chunkLoadRadius;
  const rawUnload = rawLoad + safeCell * 1.5;

  const maxCells = options.maxCells ?? 12;
  const loadRadiusCells = Math.max(2, Math.min(maxCells, Math.ceil(rawLoad / safeCell)));
  const unloadRadiusCells = Math.max(
    loadRadiusCells + 1,
    Math.min(maxCells + 2, Math.ceil(rawUnload / safeCell)),
  );

  return {
    loadRadiusMeters: rawLoad,
    unloadRadiusMeters: rawUnload,
    loadRadiusCells,
    unloadRadiusCells,
  };
}

/**
 * Lightweight 4x4 Bayer ordered-dithering threshold function in GLSL.
 * Used with opaque `discard` for distance-based detail fades.
 */
export const BAYER_4X4_GLSL = /* glsl */ `
float bayer4x4(vec2 fragCoord) {
  int x = int(mod(fragCoord.x, 4.0));
  int y = int(mod(fragCoord.y, 4.0));
  int idx = x + y * 4;
  if (idx == 0) return 0.0 / 16.0;
  if (idx == 1) return 8.0 / 16.0;
  if (idx == 2) return 2.0 / 16.0;
  if (idx == 3) return 10.0 / 16.0;
  if (idx == 4) return 12.0 / 16.0;
  if (idx == 5) return 4.0 / 16.0;
  if (idx == 6) return 14.0 / 16.0;
  if (idx == 7) return 6.0 / 16.0;
  if (idx == 8) return 3.0 / 16.0;
  if (idx == 9) return 11.0 / 16.0;
  if (idx == 10) return 1.0 / 16.0;
  if (idx == 11) return 9.0 / 16.0;
  if (idx == 12) return 15.0 / 16.0;
  if (idx == 13) return 7.0 / 16.0;
  if (idx == 14) return 13.0 / 16.0;
  return 5.0 / 16.0;
}
`;

/** Stable world-space threshold shared by shell and glass during the chunk handoff. */
export const CHUNK_FADE_GLSL = /* glsl */ `
float chunkFadeThreshold(vec3 worldPos) {
  // Quantize at 10 cells per metre, matching spatialHash()'s 0.1m world grid.
  // Screen-space IGN swims over static facades as the camera moves, which reads
  // as bright sparkling patches while the incoming LOD is being revealed.
  vec3 cell = floor(worldPos * 10.0 + 0.5);
  return fract(sin(dot(cell, vec3(127.1, 311.7, 74.7))) * 43758.5453);
}
bool discardChunkFragment(float fade, vec3 worldPos) {
  if (fade >= 0.999) return false;
  return fade <= chunkFadeThreshold(worldPos);
}
`;
