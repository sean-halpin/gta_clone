export type ArchitecturalStyle = 'art-deco' | 'beaux-arts' | 'international';

export const ARCHITECTURAL_STYLES: readonly ArchitecturalStyle[] = [
  'art-deco',
  'beaux-arts',
  'international',
];

/** Standardized metric grid constants (1 Three.js unit = 1 meter). */
export const METRIC = {
  bayWidth: 4.0,
  narrowBayWidth: 2.0,
  shaftFloorHeight: 3.5,
  baseFloorHeight: 5.0,
  minReliefDepth: 0.15,
  maxReliefDepth: 0.6,
} as const;

export interface ManhattanBuildingConfig {
  /** Number of 4.0m bays along the X axis. */
  widthBays: number;
  /** Number of 4.0m bays along the Z axis. */
  depthBays: number;
  /** Total number of stories including the 5.0m ground base floor. */
  floorCount: number;
  /** Number of upper setback tiers (each shrinks width/depth by 2 bays when possible). */
  setbackSteps: number;
  /** Architectural style preset. */
  style: ArchitecturalStyle;
  /** Seed for deterministic per-bay variation (lit windows, blinds, props). */
  seed: number;
}

export interface StylePalette {
  wall: number;
  baseWall: number;
  trim: number;
  spandrel: number;
  mullion: number;
  glass: number;
  glassLit: number;
  blind: number;
  awning: number;
  accent: number;
  metal: number;
  roof: number;
  wood: number;
  wallRoughness: number;
  trimRoughness: number;
  metalness: number;
  glassRoughness: number;
}

export const STYLE_PALETTES: Record<ArchitecturalStyle, StylePalette> = {
  'art-deco': {
    wall: 0xd8cdb8, // Warm Indiana limestone / terracotta
    baseWall: 0x3b3836, // Dark polished granite base
    trim: 0xc9a96e, // Gilded bronze / ochre terracotta
    spandrel: 0x2f353b, // Deep recessed slate spandrel for vertical racing stripes
    mullion: 0x8f7447, // Brushed brass/bronze mullions
    glass: 0x1f2f3d,
    glassLit: 0xf7d88a,
    blind: 0xdfd5c0,
    awning: 0x2b3d38,
    accent: 0xcfa95a, // Art Deco gold/brass accent
    metal: 0x5c5346,
    roof: 0x4f4c47,
    wood: 0x8b623f,
    wallRoughness: 0.82,
    trimRoughness: 0.42,
    metalness: 0.25,
    glassRoughness: 0.08,
  },
  'beaux-arts': {
    wall: 0xe6dfd1, // Cream Beaux-Arts limestone
    baseWall: 0xc7bfb0, // Heavy rusticated ashlar stone
    trim: 0xf0eadc, // Bright carved cornice stone
    spandrel: 0xbab0a0, // Stone spandrel panel
    mullion: 0x45433f, // Dark painted cast-iron sash
    glass: 0x233442,
    glassLit: 0xffdea0,
    blind: 0xebe4d4,
    awning: 0x7c2e2a, // Classic burgundy canvas awning
    accent: 0xd9d0be,
    metal: 0x2d3033, // Wrought iron fire escapes
    roof: 0x5e5a54,
    wood: 0x8c5e3a,
    wallRoughness: 0.88,
    trimRoughness: 0.72,
    metalness: 0.1,
    glassRoughness: 0.1,
  },
  international: {
    wall: 0x5e6e7d, // Sleek brushed aluminum curtain-wall structural frame
    baseWall: 0x546372, // Anodized aluminum / steel base
    trim: 0xaab8c5, // Brushed aluminum coping
    spandrel: 0x3b4d5e, // Reflective blue-slate glass/steel spandrel
    mullion: 0xc2ced9, // Crisp anodized aluminum mullions (catches twilight sheen)
    glass: 0x396382, // Reflective sky-tinted floor-to-ceiling glass
    glassLit: 0xdbeeff, // Cool fluorescent office glow
    blind: 0xc5cdd4,
    awning: 0x2d3740,
    accent: 0xb8c2cc,
    metal: 0x738494,
    roof: 0x495057,
    wood: 0x7d5d44,
    wallRoughness: 0.25,
    trimRoughness: 0.22,
    metalness: 0.85,
    glassRoughness: 0.04,
  },
};

/**
 * Fast deterministic PRNG (Mulberry32) for seeded per-bay variation.
 */
export function createSeededRandom(seed: number): () => number {
  let state = seed | 0;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 0x100000000;
  };
}
