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
/** Aggressive stance: shift every wheel outward by half a tyre width (`0.125m`). */
export const PLAYER_WHEEL_WIDEN_OFFSET = PLAYER_WHEEL_WIDTH * 0.5;
/** Base GLB wheel-centre half track before stance widening (`wheel_anchor_*` X = ±0.78m). */
export const PLAYER_WHEEL_BASE_TRACK_HALF = 0.78;
/** Widened hardpoint half track (Jolt, visual hubs, soft-body wheel guards). */
export const PLAYER_WHEEL_TRACK_HALF = PLAYER_WHEEL_BASE_TRACK_HALF + PLAYER_WHEEL_WIDEN_OFFSET;
export const PLAYER_WHEEL_HARDPOINT_Y = -0.02;
/** Measured Jolt spring equilibrium suspension length (body mass vs. spring frequency/damping). */
export const PLAYER_REST_SUSPENSION_LENGTH = 0.473;
/** Body-local wheel centre Y at nominal rest ride height (`hardpoint - rest suspension`). */
export const PLAYER_REST_WHEEL_CENTER_LOCAL_Y =
  PLAYER_WHEEL_HARDPOINT_Y - PLAYER_REST_SUSPENSION_LENGTH;
/** Jolt body-local center-of-mass offset shared by the player and parked coupes. */
export const PLAYER_BODY_COM_LOCAL: readonly [number, number, number] = [0, -0.22, 0.055];
/** Shared rigid-body origin height / visual mesh offset for parked coupes (same hull as player). */
export const PARKED_CAR_BODY_CENTER_Y = 0.833;
export const PARKED_CAR_MESH_OFFSET_Y = -PARKED_CAR_BODY_CENTER_Y;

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

// Outward widening: GLB FL/RL sit at -X and FR/RR at +X, so both sides move
// away from the centreline by +halfTyreWidth (`±0.905m` from ±0.78m).
export const PLAYER_WHEEL_SPECS: readonly PlayerWheelSpec[] = [
  {
    slot: 'FR',
    glbAnchorName: 'wheel_anchor_FL',
    x: -PLAYER_WHEEL_TRACK_HALF,
    z: 1.38,
    glbAnchorY: 0.34,
    steered: true,
    isRear: false,
    mirrored: true,
  },
  {
    slot: 'FL',
    glbAnchorName: 'wheel_anchor_FR',
    x: PLAYER_WHEEL_TRACK_HALF,
    z: 1.38,
    glbAnchorY: 0.34,
    steered: true,
    isRear: false,
    mirrored: false,
  },
  {
    slot: 'RR',
    glbAnchorName: 'wheel_anchor_RL',
    x: -PLAYER_WHEEL_TRACK_HALF,
    z: -1.38,
    glbAnchorY: 0.34,
    steered: false,
    isRear: true,
    mirrored: true,
  },
  {
    slot: 'RL',
    glbAnchorName: 'wheel_anchor_RR',
    x: PLAYER_WHEEL_TRACK_HALF,
    z: -1.38,
    glbAnchorY: 0.34,
    steered: false,
    isRear: true,
    mirrored: false,
  },
] as const;

/** Pristine widened wheel-centre cache (used by soft-body guards and repair parity tests). */
export const PLAYER_WHEEL_REST_CENTERS: ReadonlyArray<readonly [number, number, number]> =
  PLAYER_WHEEL_SPECS.map((spec) => [spec.x, spec.glbAnchorY, spec.z] as const);

// Driver eye anchors derived from the GLB cabin layout (`output/car_spec.json` +
// `scripts/generate_coupe.py`): LHD steering wheel centre at (-0.36, 0.785, 0.31)m,
// roofline max Y = 1.4394m, seat/headrest around Z = -0.48m.
export const PLAYER_DRIVER_STEERING_X = -0.36;
export const PLAYER_DRIVER_STEERING_Y = 0.785;
export const PLAYER_DRIVER_STEERING_Z = 0.31;
export const PLAYER_DRIVER_ROOF_HEADROOM = 0.30;
export const PLAYER_DRIVER_EYE_TO_WHEEL = 0.58;

/** Eye point in GLB mesh ground-space before applying the `meshOffsetY` carGroup offset. */
export function computePlayerDriverEyeMeshLocal(roofY: number): [number, number, number] {
  return [
    PLAYER_DRIVER_STEERING_X,
    roofY - PLAYER_DRIVER_ROOF_HEADROOM,
    PLAYER_DRIVER_STEERING_Z - PLAYER_DRIVER_EYE_TO_WHEEL,
  ];
}

/** Jolt `WheelSettingsWV` tuples in wheel-index order [FR, FL, RR, RL]. */
export const PLAYER_WHEEL_POSITIONS: ReadonlyArray<[number, number, number, boolean]> =
  PLAYER_WHEEL_SPECS.map((spec) => [
    spec.x,
    PLAYER_WHEEL_HARDPOINT_Y,
    spec.z,
    spec.steered,
  ]);
