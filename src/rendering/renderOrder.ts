/**
 * Coarse opaque-first render order groups.
 * The global city batches stay collapsed (no quadrant split) and render first;
 * horizon impostors draw over them, then infinite ground, sky dome, and transparent overlays.
 */
export const RENDER_ORDER = {
  CITY_OPAQUE: 0,
  HORIZON_IMPOSTORS: 10,
  INFINITE_GROUND: 20,
  SKY_DOME: 1000,
  TRANSPARENT_OVERLAY: 1001,
} as const;
