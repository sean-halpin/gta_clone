/**
 * Deterministic 32-bit integer hash for procedural cell generation.
 * Same (seed, cx, cz) always yields the same float in [0, 1).
 */
export function hashCell(seed: number, cx: number, cz: number, salt = 0): number {
  let h = seed | 0;
  h = Math.imul(h ^ (cx | 0), 0x27d4eb2d);
  h = Math.imul(h ^ (cz | 0), 0x165667b1);
  h = Math.imul(h ^ (salt | 0), 0x85ebca6b);
  h ^= h >>> 15;
  h = Math.imul(h, 0xc2b2ae35);
  h ^= h >>> 13;
  return (h >>> 0) / 0x100000000;
}
