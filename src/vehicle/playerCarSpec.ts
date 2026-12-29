/**
 * Shared player vehicle layout reconciled against `output/sports_coupe_hero.glb` /
 * `output/car_spec.json` and consumed by Jolt wheel settings, the GLB loader, and the
 * DriveModeController wheel-hub hierarchy.
 *
 * Engine convention (right-handed Y-up, +Z forward): +X is the car's LEFT side.
 * The GLB's anchor/material labels use the opposite X naming, so anchors are mapped
 * by their exact coordinates rather than by name:
 *   GLB wheel_anchor_FL (-0.78, 0.34, +1.38) -> engine slot FR (right-front)
 */
export type HeroWheelSlot = 'FR' | 'FL' | 'RR' | 'RL';

export const PLAYER_WHEEL_RADIUS = 0.34;
export const PLAYER_WHEEL_WIDTH = 0.25;
export const PLAYER_WHEEL_HARDPOINT_Y = -0.02;
/** Measured Jolt spring equilibrium suspension length (body mass vs. spring frequency/damping). */
export const PLAYER_REST_SUSPENSION_LENGTH = 0.473;
/** Body-local wheel centre Y at nominal rest ride height (`hardpoint - rest suspension`). */
export const PLAYER_REST_WHEEL_CENTER_LOCAL_Y =
  PLAYER_WHEEL_HARDPOINT_Y - PLAYER_REST_SUSPENSION_LENGTH;

export interface PlayerWheelSpec {
  slot: HeroWheelSlot;
  /** Matching GLB empty node for these exact coordinates (coordinate-mapped, not engine left/right). */
  glbAnchorName: string;
  /** Hardpoint X/Z in Jolt body-local space. */
  x: number;
  z: number;
  /** GLB anchor Y in mesh ground-space (0.34 = outer tyre radius). */
  glbAnchorY: number;
  steered: boolean;
  isRear: boolean;
  /** -X side needs a 180° Y-rotation wrapper so the concave alloy rim faces outward. */
  mirrored: boolean;
}

export const PLAYER_WHEEL_SPECS: readonly PlayerWheelSpec[] = [
  {
    slot: 'FR',
    glbAnchorName: 'wheel_anchor_FL',
    x: -0.78,
    z: 1.38,
    glbAnchorY: 0.34,
    steered: true,
    isRear: false,
    mirrored: true,
  },
  {
    slot: 'FL',
    glbAnchorName: 'wheel_anchor_FR',
    x: 0.78,
    z: 1.38,
    glbAnchorY: 0.34,
    steered: true,
    isRear: false,
    mirrored: false,
  },
  {
    slot: 'RR',
    glbAnchorName: 'wheel_anchor_RL',
    x: -0.78,
    z: -1.38,
    glbAnchorY: 0.34,
    steered: false,
    isRear: true,
    mirrored: true,
  },
  {
    slot: 'RL',
    glbAnchorName: 'wheel_anchor_RR',
    x: 0.78,
    z: -1.38,
    glbAnchorY: 0.34,
    steered: false,
    isRear: true,
    mirrored: false,
  },
] as const;

/** Jolt `WheelSettingsWV` tuples in wheel-index order [FR, FL, RR, RL]. */
export const PLAYER_WHEEL_POSITIONS: ReadonlyArray<[number, number, number, boolean]> =
  PLAYER_WHEEL_SPECS.map((spec) => [
    spec.x,
    PLAYER_WHEEL_HARDPOINT_Y,
    spec.z,
    spec.steered,
  ]);
