/**
 * Pure, deterministic, allocation-free pedestrian crowd simulation.
 *
 * Zero Three.js/WebGL/WASM dependencies so it runs identically in Node unit tests
 * and in the live runtime loop.
 *
 * Geometry & layout parity:
 *   - Uses the exact same `cellSize`, `buildingSize`, `STREET_ELEVATION`,
 *     `TACTILE_PAD_LAYOUT`, `computeCellStreetProps()`, and `computeParkLayout()`
 *     dimensions as `CityCellBuilder`, `StreetscapeLibrary`, and `JoltPhysicsWorld`.
 *   - Crossings align directly with the tactile ADA curb ramps and zebra crosswalks.
 *   - Sidewalk lanes stay inside the 2.5 m chamfered sidewalk band clear of building
 *     facades, park walls, lamp posts, hydrants, signals, trash bins, and trees.
 */

import { type CityConfig, getCellSize } from '../world/config';
import { cellKey, generateCell, parseCellKey } from '../world/cityLayout';
import { hashCell } from '../world/rng';
import {
  STREET_ELEVATION,
  TACTILE_PAD_LAYOUT,
  computeCellStreetProps,
  computeParkLayout,
} from '../world/streetscape';
import { PEDESTRIAN_DRIVER_FIT } from './pedestrianSpec';
import {
  DEFAULT_DESPAWN_FADE_DURATION_S,
  DEFAULT_SPAWN_FADE_DURATION_S,
  advanceFadeTowards,
  isPointInHorizontalFrustum,
  type CameraFrustumCone,
} from '../world/visualLifecycle';

export type PedestrianState = 'idle' | 'walking' | 'crossing' | 'ragdoll' | 'despawning';
export type PedestrianSide = 0 | 1 | 2 | 3; // 0: +Z (South), 1: +X (East), 2: -Z (North), 3: -X (West)

export interface PedestrianConfig {
  enabled: boolean;
  maxCount: number;
  spawnRadiusM: number;
  despawnRadiusM: number;
  maxCameraHeightM: number;
  crossingProbability: number;
  idleProbability: number;
  walkSpeedScale: number;
  ragdollLifetimeSec: number;
}

export const DEFAULT_PEDESTRIAN_SIM_CONFIG: PedestrianConfig = {
  enabled: true,
  maxCount: 28,
  spawnRadiusM: 58,
  despawnRadiusM: 78,
  maxCameraHeightM: 32,
  crossingProbability: 0.62,
  idleProbability: 0.16,
  walkSpeedScale: 1.0,
  ragdollLifetimeSec: 12,
};

export interface PedestrianObstacle {
  x: number;
  z: number;
  radius: number;
}

export interface PedestrianBoxObstacle {
  cx: number;
  cz: number;
  hx: number;
  hz: number;
  cosY: number;
  sinY: number;
}

export interface PedestrianVehicleBox {
  id: string;
  x: number;
  y: number;
  z: number;
  /** Unit forward direction in XZ. */
  fwdX: number;
  fwdZ: number;
  /** Unit right direction in XZ. */
  rightX: number;
  rightZ: number;
  halfWidth: number;
  halfLength: number;
  /** Velocity in world space (m/s). */
  vx: number;
  vy: number;
  vz: number;
}

export interface PedestrianImpactData {
  pedestrianId: number;
  vehicleId: string;
  impactPointX: number;
  impactPointY: number;
  impactPointZ: number;
  impactDirX: number;
  impactDirY: number;
  impactDirZ: number;
  relVelX: number;
  relVelY: number;
  relVelZ: number;
  closingSpeedMs: number;
  launchVelX: number;
  launchVelY: number;
  launchVelZ: number;
  angVelX: number;
  angVelY: number;
  angVelZ: number;
}

export interface PedestrianEntity {
  id: number;
  seed: number;
  active: boolean;
  state: PedestrianState;
  /** Current owning chunk key (`"cx,cz"`). */
  cellKey: string;
  cx: number;
  cz: number;
  /** Sidewalk edge on the owning cell: 0=+Z, 1=+X, 2=-Z, 3=-X. */
  side: PedestrianSide;
  /** Walking sign along the sidewalk tangent (+1 or -1). */
  dirSign: 1 | -1;
  /** World-space position (feet Y). */
  x: number;
  y: number;
  z: number;
  /** Heading yaw in radians (+Z forward: atan2(dx, dz)). */
  yaw: number;
  /** Desired smooth heading yaw in radians. */
  targetYaw: number;
  /** Current linear velocity (m/s). */
  vx: number;
  vy: number;
  vz: number;
  /** Base individual walk speed (m/s). */
  baseWalkSpeed: number;
  /** Remaining timer for idle pause or ragdoll lifetime. */
  stateTimer: number;
  /** Cooldown before attempting another crosswalk crossing. */
  crossCooldown: number;
  /** True while waiting at a crosswalk curb for signal green / oncoming traffic. */
  waitingToCross: boolean;
  /** Pending crosswalk corner sign (+1 / -1) while waiting at curb. */
  waitingCornerSign: 1 | -1;
  /** Smooth quadratic-Bezier corner-arc turn state. */
  turnActive: boolean;
  turnStartX: number;
  turnStartZ: number;
  turnCtrlX: number;
  turnCtrlZ: number;
  turnEndX: number;
  turnEndZ: number;
  turnProgress: number;
  turnDuration: number;
  turnTargetSide: PedestrianSide;
  turnTargetDir: 1 | -1;
  /** Seconds remaining to hold current lane offset after steering past an obstacle (anti-oscillation). */
  avoidHoldTimer: number;
  /** Start & end world coordinates when crossing a marked crosswalk. */
  crossStartX: number;
  crossStartZ: number;
  crossEndX: number;
  crossEndZ: number;
  crossProgress: number;
  crossDuration: number;
  crossTargetCx: number;
  crossTargetCz: number;
  crossTargetSide: PedestrianSide;
  /** Variant tint index (0..7) for clothing diversity without extra programs. */
  tintIndex: number;
  /** Normalized animation playback phase seed. */
  animPhase: number;
  /** True when the entity was struck and is currently driven by Jolt ragdoll physics. */
  ragdollActive: boolean;
  /** Fade factor [0..1] for smooth spawn/despawn. */
  fade: number;
  /** Distance from camera XZ on last tick. */
  cameraDistXZ: number;
  /** Per-entity smooth lateral lane offset from cell center (m). */
  laneOffset: number;
  /** Desired lateral lane offset chosen by look-ahead obstacle avoidance (m). */
  targetLaneOffset: number;
  /** Bounded consecutive blocked-path retries before fallback route. */
  avoidRetries: number;
  /** Cooldown (s) preventing rapid back-and-forth reversals. */
  reverseCooldown: number;
  /** Per-entity deterministic PRNG state. */
  rngState: number;
}

export interface PedestrianSimStats {
  active: number;
  idle: number;
  walking: number;
  crossing: number;
  ragdoll: number;
  suppressedByHeight: boolean;
}

/** Sidewalk curb-ramp transition width just outside the concrete slab edge (m). */
export const CURB_RAMP_WIDTH_M = 0.45;
/** Pedestrian capsule radius (m) used for sidewalk and prop clearance. */
export const PEDESTRIAN_RADIUS_M = 0.32;
/** Pedestrian center-of-mass height above feet (m). */
export const PEDESTRIAN_COM_HEIGHT_M = 0.92;
/** Pedestrian total height (m). */
export const PEDESTRIAN_HEIGHT_M = 1.8;
/** Minimum relative impact speed (m/s) required to knock a pedestrian into ragdoll. */
export const PEDESTRIAN_RAGDOLL_MIN_SPEED_MS = 2.0;
/** Measured full-cycle stride of `Walk` animation in `pedestrian_hero.glb` (m). */
export const PEDESTRIAN_WALK_CLIP_STRIDE_M = 1.66;
/** Duration of `Walk` clip in `pedestrian_hero.glb` (s). */
export const PEDESTRIAN_WALK_CLIP_DURATION_S = 1.0;

/**
 * Exact shared ground elevation query matching `StreetscapeLibrary` and `JoltPhysicsWorld`:
 *   - Concrete sidewalk slab (`max(|lx|, |lz|) <= swHalf`): `sidewalkHeight` (`0.15 m`)
 *   - Curb ramp band (`swHalf .. swHalf + 0.45 m`): smoothstep `0.15 m -> 0.0 m`
 *   - Asphalt roadway: `0.0 m`
 */
export function getGroundHeightAtXZ(
  wx: number,
  wz: number,
  cityConfig: Pick<CityConfig, 'buildingSize' | 'streetWidth'>,
): number {
  const cellSize = getCellSize(cityConfig);
  const swHalf = getSidewalkExtent(cityConfig) * 0.5;
  const cx = Math.round(wx / cellSize);
  const cz = Math.round(wz / cellSize);
  const lx = Math.abs(wx - cx * cellSize);
  const lz = Math.abs(wz - cz * cellSize);
  const edgeDist = Math.max(lx, lz) - swHalf;
  if (edgeDist <= 0) return STREET_ELEVATION.sidewalkHeight;
  if (edgeDist >= CURB_RAMP_WIDTH_M) return STREET_ELEVATION.roadY;
  const t = edgeDist / CURB_RAMP_WIDTH_M;
  const smooth = t * t * (3 - 2 * t);
  return STREET_ELEVATION.sidewalkHeight * (1 - smooth);
}

/** Max pedestrian slots considered per active cell. */
const SLOTS_PER_CELL = 6;

function nextRng(entity: PedestrianEntity): number {
  let x = entity.rngState | 0;
  x ^= x << 13;
  x ^= x >>> 17;
  x ^= x << 5;
  entity.rngState = x >>> 0;
  return (entity.rngState & 0x0fffffff) / 0x10000000;
}

/** Sidewalk half-extent shared with `StreetscapeLibrary` and `CityCellBuilder`. */
export function getSidewalkExtent(cityConfig: Pick<CityConfig, 'buildingSize'>): number {
  return cityConfig.buildingSize + STREET_ELEVATION.sidewalkWidth * 2;
}

/** Optimal sidewalk center offset from the cell center (midway between building & curb). */
export function getSidewalkLaneOffset(cityConfig: Pick<CityConfig, 'buildingSize'>): number {
  const bHalf = cityConfig.buildingSize * 0.5;
  const swHalf = getSidewalkExtent(cityConfig) * 0.5;
  // Slightly toward building-clear centerline, staying >= 0.55m from facade and curb.
  return (bHalf + swHalf) * 0.5;
}

/**
 * Longitudinal coordinate along a sidewalk where the marked zebra crosswalk /
 * yellow tactile ADA curb ramp meets the curb (relative to cell center).
 */
export function getCrosswalkOffsetFromCenter(cityConfig: Pick<CityConfig, 'buildingSize'>): number {
  const swHalf = getSidewalkExtent(cityConfig) * 0.5;
  return swHalf - TACTILE_PAD_LAYOUT.offsetAlongCurb;
}

/** Returns true if a pedestrian should be suppressed due to elevated camera height. */
export function isCameraAbovePedestrianHeight(
  cameraY: number,
  maxCameraHeightM: number,
): boolean {
  return cameraY > maxCameraHeightM;
}

/**
 * Computes deterministic world-space coordinates for a sidewalk point.
 * `side`: 0=+Z, 1=+X, 2=-Z, 3=-X.
 * `along`: coordinate along the sidewalk tangent in [-limit, +limit].
 * `lateralOffset`: signed offset outward from the sidewalk centerline.
 */
export function sidewalkPointToWorld(
  cellCenterX: number,
  cellCenterZ: number,
  side: PedestrianSide,
  laneOffset: number,
  along: number,
  lateralOffset = 0,
): { x: number; z: number } {
  const r = laneOffset + lateralOffset;
  switch (side) {
    case 0:
      return { x: cellCenterX + along, z: cellCenterZ + r };
    case 1:
      return { x: cellCenterX + r, z: cellCenterZ + along };
    case 2:
      return { x: cellCenterX + along, z: cellCenterZ - r };
    case 3:
      return { x: cellCenterX - r, z: cellCenterZ + along };
  }
}

/** Deterministic pedestrian signal cycle duration (s). */
export const SIGNAL_CYCLE_SEC = 18.0;
/** Minimum gap between sidewalk edge and pedestrian center (m). */
const SIDEWALK_CURB_CLEAR_M = 0.42;
/** Minimum gap between building facade and pedestrian center (m). */
const BUILDING_WALL_CLEAR_M = 0.46;
/** Max angular turning rate for smooth cornering & lane shifts (rad/s). */
const MAX_YAW_RATE_RAD_S = 3.4;
/** Max lateral lane shift speed for smooth obstacle avoidance (m/s). */
const MAX_LATERAL_SPEED_MS = 0.72;

/** Wraps an angle delta into [-PI, +PI] and advances smoothly toward `target`. */
export function stepAngleSmooth(current: number, target: number, maxStep: number): number {
  let diff = target - current;
  while (diff > Math.PI) diff -= Math.PI * 2;
  while (diff < -Math.PI) diff += Math.PI * 2;
  if (Math.abs(diff) <= maxStep) return target;
  return current + Math.sign(diff) * maxStep;
}

/**
 * Deterministic intersection signal state shared across crosswalks.
 * Sides 0/2 cross along Z (avenue traffic along X); sides 1/3 cross along X (cross-street traffic along Z).
 */
export function isCrosswalkSignalGreen(
  cx: number,
  cz: number,
  side: PedestrianSide,
  simTimeSec: number,
): boolean {
  const phaseOffset = (((cx * 73856093) ^ (cz * 19349663)) & 0xff) / 255;
  const phase = ((simTimeSec / SIGNAL_CYCLE_SEC) + phaseOffset) % 1.0;
  const normPhase = phase < 0 ? phase + 1.0 : phase;
  // 0.00..0.44: Z-crossing green (sides 0/2), 0.44..0.50: clearance,
  // 0.50..0.94: X-crossing green (sides 1/3), 0.94..1.00: clearance.
  if (side === 0 || side === 2) {
    return normPhase < 0.44;
  }
  return normPhase >= 0.5 && normPhase < 0.94;
}

/**
 * Checks whether a crosswalk strip is clear of oncoming moving vehicles.
 * Returns `false` if any vehicle is inside or approaching the crossing corridor.
 */
export function isCrosswalkClearOfVehicles(
  startX: number,
  startZ: number,
  endX: number,
  endZ: number,
  vehicles: readonly PedestrianVehicleBox[],
): boolean {
  if (vehicles.length === 0) return true;
  const midX = (startX + endX) * 0.5;
  const midZ = (startZ + endZ) * 0.5;
  const dx = endX - startX;
  const dz = endZ - startZ;
  const len = Math.hypot(dx, dz) || 1;
  const ux = dx / len;
  const uz = dz / len;
  // Perpendicular to crossing = roadway travel direction.
  const rx = -uz;
  const rz = ux;
  const halfCrossLen = len * 0.5 + 1.6;

  for (let i = 0; i < vehicles.length; i++) {
    const v = vehicles[i];
    const relX = v.x - midX;
    const relZ = v.z - midZ;
    const alongCross = relX * ux + relZ * uz;
    const alongRoad = relX * rx + relZ * rz;
    if (Math.abs(alongCross) > halfCrossLen + v.halfWidth + 1.2) continue;

    const speed = Math.hypot(v.vx, v.vz);
    // Vehicle already parked/stopped inside the crosswalk strip blocks crossing.
    if (Math.abs(alongRoad) < v.halfLength + 2.6) return false;
    if (speed < 1.2) continue;

    // Approaching speed toward the crosswalk centerline.
    const approachSpeed = -(v.vx * rx + v.vz * rz) * Math.sign(alongRoad);
    if (approachSpeed <= 0.5) continue;

    // Braking distance + 1.4 s reaction margin.
    const safeStopDist = Math.max(6.5, approachSpeed * 1.4 + (approachSpeed * approachSpeed) / 10.0 + v.halfLength);
    if (Math.abs(alongRoad) < safeStopDist) return false;
  }
  return true;
}

/** Signed clearance from a point `(wx, wz)` to an oriented box obstacle minus `pedRadius`. */
function getGapToBoxObstacle(
  wx: number,
  wz: number,
  box: PedestrianBoxObstacle,
  pedRadius: number,
): number {
  const dx = wx - box.cx;
  const dz = wz - box.cz;
  const lx = dx * box.cosY + dz * box.sinY;
  const lz = -dx * box.sinY + dz * box.cosY;
  const qx = Math.max(-box.hx, Math.min(box.hx, lx));
  const qz = Math.max(-box.hz, Math.min(box.hz, lz));
  const dist = Math.hypot(lx - qx, lz - qz);
  return dist - pedRadius;
}

/** Converts a pedestrian world position back into sidewalk (side, along) coords if near a side. */
function getMinClearanceFromObstacles(
  wx: number,
  wz: number,
  obstacles: readonly PedestrianObstacle[],
  pedRadius = PEDESTRIAN_RADIUS_M,
  boxObstacles?: readonly PedestrianBoxObstacle[],
): number {
  let minGap = Infinity;
  for (let i = 0; i < obstacles.length; i++) {
    const ob = obstacles[i];
    const dist = Math.hypot(wx - ob.x, wz - ob.z);
    const gap = dist - ob.radius - pedRadius;
    if (gap < minGap) minGap = gap;
  }
  if (boxObstacles) {
    for (let i = 0; i < boxObstacles.length; i++) {
      const gap = getGapToBoxObstacle(wx, wz, boxObstacles[i], pedRadius);
      if (gap < minGap) minGap = gap;
    }
  }
  return minGap;
}

/**
 * Gently pushes `(x, z)` outside any penetrated disc obstacle, oriented box obstacle
 * (benches, park walls, piers), or solid building footprint so pedestrians never clip
 * through walls or street furniture.
 */
function resolveSidewalkPenetration(
  px: number,
  pz: number,
  cellCenterX: number,
  cellCenterZ: number,
  isPark: boolean,
  bHalf: number,
  swHalf: number,
  obstacles: readonly PedestrianObstacle[],
  boxObstacles: readonly PedestrianBoxObstacle[],
  pedRadius = PEDESTRIAN_RADIUS_M,
): { x: number; z: number } {
  let x = px;
  let z = pz;

  // 1. Two light projection passes eliminate corner pinching between adjacent props.
  for (let iter = 0; iter < 2; iter++) {
    // Disc obstacles (lamps, signals, hydrants, trash bins, trees, fountain).
    for (let i = 0; i < obstacles.length; i++) {
      const ob = obstacles[i];
      const dx = x - ob.x;
      const dz = z - ob.z;
      const minD = ob.radius + pedRadius;
      const dSq = dx * dx + dz * dz;
      if (dSq < minD * minD) {
        const d = Math.sqrt(dSq);
        if (d > 1e-4) {
          const push = (minD - d) / d;
          x += dx * push;
          z += dz * push;
        } else {
          // Degenerate center overlap: push radially away from cell center.
          const rx = x - cellCenterX;
          const rz = z - cellCenterZ;
          const rLen = Math.hypot(rx, rz) || 1;
          x += (rx / rLen) * minD;
          z += (rz / rLen) * minD;
        }
      }
    }

    // Oriented box obstacles (park benches, seat walls, entrance piers).
    for (let i = 0; i < boxObstacles.length; i++) {
      const box = boxObstacles[i];
      const dx = x - box.cx;
      const dz = z - box.cz;
      const lx = dx * box.cosY + dz * box.sinY;
      const lz = -dx * box.sinY + dz * box.cosY;
      const qx = Math.max(-box.hx, Math.min(box.hx, lx));
      const qz = Math.max(-box.hz, Math.min(box.hz, lz));
      const ex = lx - qx;
      const ez = lz - qz;
      const dSq = ex * ex + ez * ez;
      if (dSq < pedRadius * pedRadius) {
        let pushLx = 0;
        let pushLz = 0;
        const d = Math.sqrt(dSq);
        if (d > 1e-4) {
          pushLx = (ex / d) * (pedRadius - d);
          pushLz = (ez / d) * (pedRadius - d);
        } else {
          // Inside box: push out through the nearest face.
          const penX = box.hx - Math.abs(lx) + pedRadius;
          const penZ = box.hz - Math.abs(lz) + pedRadius;
          if (penX < penZ) {
            pushLx = (lx >= 0 ? 1 : -1) * penX;
          } else {
            pushLz = (lz >= 0 ? 1 : -1) * penZ;
          }
        }
        x += pushLx * box.cosY - pushLz * box.sinY;
        z += pushLx * box.sinY + pushLz * box.cosY;
      }
    }

    // Solid building footprint clearance (non-park cells).
    if (!isPark) {
      const lx = x - cellCenterX;
      const lz = z - cellCenterZ;
      const minB = bHalf + BUILDING_WALL_CLEAR_M;
      if (Math.abs(lx) < minB && Math.abs(lz) < minB) {
        const penX = minB - Math.abs(lx);
        const penZ = minB - Math.abs(lz);
        if (penX < penZ) {
          x = cellCenterX + (lx >= 0 ? minB : -minB);
        } else {
          z = cellCenterZ + (lz >= 0 ? minB : -minB);
        }
      }
    }

    // Outer sidewalk curb clamp so walking pedestrians stay on concrete slab.
    const maxR = swHalf - SIDEWALK_CURB_CLEAR_M;
    x = Math.max(cellCenterX - maxR, Math.min(cellCenterX + maxR, x));
    z = Math.max(cellCenterZ - maxR, Math.min(cellCenterZ + maxR, z));
  }

  return { x, z };
}

/**
 * Pure helper to compute ragdoll launch physics from a vehicle-pedestrian collision.
 * Derives initial motion strictly from impact point, direction, and relative velocity.
 */
export function computePedestrianImpactData(
  ped: Pick<PedestrianEntity, 'id' | 'x' | 'y' | 'z' | 'vx' | 'vy' | 'vz'>,
  veh: PedestrianVehicleBox,
  out: PedestrianImpactData,
): boolean {
  const dx = ped.x - veh.x;
  const dz = ped.z - veh.z;

  // Transform pedestrian center into vehicle local XZ frame.
  const localRight = dx * veh.rightX + dz * veh.rightZ;
  const localFwd = dx * veh.fwdX + dz * veh.fwdZ;

  // Closest point on vehicle OBB expanded slightly by pedestrian radius.
  const clampedRight = Math.max(-veh.halfWidth, Math.min(veh.halfWidth, localRight));
  const clampedFwd = Math.max(-veh.halfLength, Math.min(veh.halfLength, localFwd));

  const closestX = veh.x + veh.rightX * clampedRight + veh.fwdX * clampedFwd;
  const closestZ = veh.z + veh.rightZ * clampedRight + veh.fwdZ * clampedFwd;

  const sepX = ped.x - closestX;
  const sepZ = ped.z - closestZ;
  const sepDist = Math.hypot(sepX, sepZ);

  if (sepDist > PEDESTRIAN_RADIUS_M) return false;

  // Relative velocity of vehicle relative to pedestrian.
  const relVx = veh.vx - ped.vx;
  const relVy = veh.vy - ped.vy;
  const relVz = veh.vz - ped.vz;
  const relSpeed = Math.hypot(relVx, relVz);

  // Impact normal points from vehicle contact point toward pedestrian center.
  let nX: number;
  let nZ: number;
  if (sepDist > 1e-4) {
    nX = sepX / sepDist;
    nZ = sepZ / sepDist;
  } else if (relSpeed > 1e-4) {
    nX = relVx / relSpeed;
    nZ = relVz / relSpeed;
  } else {
    nX = veh.fwdX;
    nZ = veh.fwdZ;
  }

  // Closing speed along the impact normal (positive when vehicle moves into pedestrian).
  const closingAlongNormal = relVx * nX + relVz * nZ;
  const effectiveSpeed = Math.max(closingAlongNormal, relSpeed * 0.72);
  if (effectiveSpeed < PEDESTRIAN_RAGDOLL_MIN_SPEED_MS) return false;

  // Blend geometric normal with vehicle travel direction so strikes launch naturally forward-outward.
  let dirX = nX * 0.45 + (relSpeed > 1e-4 ? (relVx / relSpeed) * 0.55 : veh.fwdX * 0.55);
  let dirZ = nZ * 0.45 + (relSpeed > 1e-4 ? (relVz / relSpeed) * 0.55 : veh.fwdZ * 0.55);
  const dirLen = Math.hypot(dirX, dirZ) || 1;
  dirX /= dirLen;
  dirZ /= dirLen;

  // Impact height roughly at bumper/hood height clamped to pedestrian body.
  const impactY = Math.max(ped.y + 0.35, Math.min(ped.y + 1.15, veh.y + 0.15));
  const comY = ped.y + PEDESTRIAN_COM_HEIGHT_M;
  const leverY = impactY - comY; // negative = low bumper hit -> flips legs out, head toward hood

  // Launch speed scales from relative velocity with upward loft proportional to closing speed.
  const launchHoriz = Math.min(24.0, Math.max(2.6, effectiveSpeed * 0.98));
  const liftY = Math.min(8.5, 1.4 + effectiveSpeed * 0.28);

  // Angular tumble velocity (cross product of lever arm (0, leverY, 0) x impulse direction).
  // Low bumper hit (leverY < 0) with +Z velocity pitches around -X (head flips back toward windshield).
  const spinMag = Math.min(12.0, 2.0 + effectiveSpeed * 0.48);
  const leverSign = leverY <= 0 ? -1 : 1;
  const angX = leverSign * dirZ * spinMag;
  const angZ = -leverSign * dirX * spinMag;
  // Side-glancing offset induces natural yaw spin.
  const lateralRatio = Math.max(-1, Math.min(1, localRight / Math.max(0.2, veh.halfWidth)));
  const angY = -lateralRatio * Math.min(5.0, effectiveSpeed * 0.25);

  out.pedestrianId = ped.id;
  out.vehicleId = veh.id;
  out.impactPointX = closestX;
  out.impactPointY = impactY;
  out.impactPointZ = closestZ;
  out.impactDirX = dirX;
  out.impactDirY = 0;
  out.impactDirZ = dirZ;
  out.relVelX = relVx;
  out.relVelY = relVy;
  out.relVelZ = relVz;
  out.closingSpeedMs = effectiveSpeed;
  out.launchVelX = ped.vx + dirX * launchHoriz;
  out.launchVelY = liftY;
  out.launchVelZ = ped.vz + dirZ * launchHoriz;
  out.angVelX = angX;
  out.angVelY = angY;
  out.angVelZ = angZ;
  return true;
}

/**
 * Computes sidewalk obstacle discs for a cell using the exact shared
 * `computeCellStreetProps()` layout so pedestrians never spawn inside props.
 */
export function buildCellSidewalkObstacles(
  cityConfig: CityConfig,
  cx: number,
  cz: number,
): PedestrianObstacle[] {
  const cell = generateCell(cx, cz, cityConfig);
  const sidewalkExtent = getSidewalkExtent(cityConfig);
  const props = computeCellStreetProps(cell.building.seed, sidewalkExtent);
  const out: PedestrianObstacle[] = [];

  for (let i = 0; i < props.lamps.length; i++) {
    out.push({ x: cell.centerX + props.lamps[i].x, z: cell.centerZ + props.lamps[i].z, radius: 0.24 });
  }
  for (let i = 0; i < props.signals.length; i++) {
    out.push({ x: cell.centerX + props.signals[i].x, z: cell.centerZ + props.signals[i].z, radius: 0.30 });
  }
  for (let i = 0; i < props.hydrants.length; i++) {
    out.push({ x: cell.centerX + props.hydrants[i].x, z: cell.centerZ + props.hydrants[i].z, radius: 0.30 });
  }
  for (let i = 0; i < props.trashBins.length; i++) {
    out.push({ x: cell.centerX + props.trashBins[i].x, z: cell.centerZ + props.trashBins[i].z, radius: 0.38 });
  }
  for (let i = 0; i < props.trees.length; i++) {
    out.push({
      x: cell.centerX + props.trees[i].x,
      z: cell.centerZ + props.trees[i].z,
      radius: 0.48,
    });
  }

  // Park cells also include fountain, park trees, park lamps, and park trash bins.
  if (cell.isPark) {
    const park = computeParkLayout(cityConfig.buildingSize, cell.building.seed);
    out.push({ x: cell.centerX, z: cell.centerZ, radius: park.fountain.baseRadius + 0.08 });
    for (let i = 0; i < park.trees.length; i++) {
      const t = park.trees[i];
      out.push({ x: cell.centerX + t.x, z: cell.centerZ + t.z, radius: 0.38 * t.scale });
    }
    for (let i = 0; i < park.furnishings.lamps.length; i++) {
      const lp = park.furnishings.lamps[i];
      out.push({ x: cell.centerX + lp.x, z: cell.centerZ + lp.z, radius: 0.26 });
    }
    for (let i = 0; i < park.furnishings.trashBins.length; i++) {
      const tb = park.furnishings.trashBins[i];
      out.push({ x: cell.centerX + tb.x, z: cell.centerZ + tb.z, radius: 0.36 });
    }
  }
  // Note: parked cars sit 0.35m off the curb on the roadway and are intentionally
  // excluded from sidewalk obstacle discs so they never block walking lanes.
  return out;
}

/**
 * Computes oriented solid box obstacles (park benches, perimeter seat walls, entrance piers)
 * from the exact shared `computeParkLayout()` source of truth.
 */
export function buildCellSidewalkBoxObstacles(
  cityConfig: CityConfig,
  cx: number,
  cz: number,
): PedestrianBoxObstacle[] {
  const cell = generateCell(cx, cz, cityConfig);
  const out: PedestrianBoxObstacle[] = [];
  if (!cell.isPark) return out;

  const park = computeParkLayout(cityConfig.buildingSize, cell.building.seed);
  for (let i = 0; i < park.walls.length; i++) {
    const w = park.walls[i];
    out.push({ cx: cell.centerX + w.x, cz: cell.centerZ + w.z, hx: w.hx, hz: w.hz, cosY: 1, sinY: 0 });
  }
  for (let i = 0; i < park.piers.length; i++) {
    const p = park.piers[i];
    out.push({ cx: cell.centerX + p.x, cz: cell.centerZ + p.z, hx: p.hx, hz: p.hz, cosY: 1, sinY: 0 });
  }
  for (let i = 0; i < park.furnishings.benches.length; i++) {
    const b = park.furnishings.benches[i];
    out.push({
      cx: cell.centerX + b.x,
      cz: cell.centerZ + b.z,
      hx: 0.92,
      hz: 0.36,
      cosY: Math.cos(b.rotY),
      sinY: Math.sin(b.rotY),
    });
  }
  return out;
}

export class PedestrianSimulation {
  private readonly cityConfig: CityConfig;
  private readonly cellSize: number;
  private readonly sidewalkExtent: number;
  private readonly laneOffset: number;
  private readonly crossOffset: number;
  private readonly bHalf: number;
  private readonly swHalf: number;
  private readonly sidewalkY: number;

  private readonly pool: PedestrianEntity[] = [];
  private readonly maxPoolSize = 48;
  private readonly obstaclesByCell = new Map<string, PedestrianObstacle[]>();
  private readonly boxObstaclesByCell = new Map<string, PedestrianBoxObstacle[]>();
  private readonly isParkByCell = new Map<string, boolean>();
  private readonly spawnedSlots = new Set<string>();
  private readonly activeCellKeys = new Set<string>();
  private activeVehicles: readonly PedestrianVehicleBox[] = [];
  private cameraCone: CameraFrustumCone | null = null;
  private readonly cameraConeScratch: CameraFrustumCone = {
    camX: 0,
    camZ: 0,
    fwdX: 0,
    fwdZ: 1,
    cosHalfFov: 0.5,
  };
  private simTimeSec = 0;
  private readonly stats: PedestrianSimStats = {
    active: 0,
    idle: 0,
    walking: 0,
    crossing: 0,
    ragdoll: 0,
    suppressedByHeight: false,
  };
  private readonly scratchImpact: PedestrianImpactData = {
    pedestrianId: -1,
    vehicleId: '',
    impactPointX: 0,
    impactPointY: 0,
    impactPointZ: 0,
    impactDirX: 0,
    impactDirY: 0,
    impactDirZ: 0,
    relVelX: 0,
    relVelY: 0,
    relVelZ: 0,
    closingSpeedMs: 0,
    launchVelX: 0,
    launchVelY: 0,
    launchVelZ: 0,
    angVelX: 0,
    angVelY: 0,
    angVelZ: 0,
  };

  private nextEntityId = 1;
  private config: PedestrianConfig;
  private lastCamX = 0;
  private lastCamZ = 0;
  private lastCamY = 2;
  private hasInitialSpawn = false;

  constructor(cityConfig: CityConfig, config: Partial<PedestrianConfig> = {}) {
    this.cityConfig = cityConfig;
    this.config = { ...DEFAULT_PEDESTRIAN_SIM_CONFIG, ...config };
    this.cellSize = getCellSize(cityConfig);
    this.sidewalkExtent = getSidewalkExtent(cityConfig);
    this.laneOffset = getSidewalkLaneOffset(cityConfig);
    this.crossOffset = getCrosswalkOffsetFromCenter(cityConfig);
    this.bHalf = cityConfig.buildingSize * 0.5;
    this.swHalf = this.sidewalkExtent * 0.5;
    this.sidewalkY = STREET_ELEVATION.sidewalkHeight;

    for (let i = 0; i < this.maxPoolSize; i++) {
      this.pool.push({
        id: 0,
        seed: 0,
        active: false,
        state: 'idle',
        cellKey: '',
        cx: 0,
        cz: 0,
        side: 0,
        dirSign: 1,
        x: 0,
        y: this.sidewalkY,
        z: 0,
        yaw: 0,
        targetYaw: 0,
        vx: 0,
        vy: 0,
        vz: 0,
        baseWalkSpeed: PEDESTRIAN_DRIVER_FIT.walkSpeedMS,
        stateTimer: 0,
        crossCooldown: 0,
        waitingToCross: false,
        waitingCornerSign: 1,
        turnActive: false,
        turnStartX: 0,
        turnStartZ: 0,
        turnCtrlX: 0,
        turnCtrlZ: 0,
        turnEndX: 0,
        turnEndZ: 0,
        turnProgress: 0,
        turnDuration: 0,
        turnTargetSide: 0,
        turnTargetDir: 1,
        avoidHoldTimer: 0,
        crossStartX: 0,
        crossStartZ: 0,
        crossEndX: 0,
        crossEndZ: 0,
        crossProgress: 0,
        crossDuration: 0,
        crossTargetCx: 0,
        crossTargetCz: 0,
        crossTargetSide: 0,
        tintIndex: 0,
        animPhase: 0,
        ragdollActive: false,
        fade: 0,
        cameraDistXZ: 0,
        laneOffset: this.laneOffset,
        targetLaneOffset: this.laneOffset,
        avoidRetries: 0,
        reverseCooldown: 0,
        rngState: 1,
      });
    }
  }

  getConfig(): Readonly<PedestrianConfig> {
    return this.config;
  }

  setConfig(partial: Partial<PedestrianConfig>): void {
    Object.assign(this.config, partial);
    this.config.maxCount = Math.max(0, Math.min(this.maxPoolSize, Math.round(this.config.maxCount)));
    this.config.spawnRadiusM = Math.max(10, this.config.spawnRadiusM);
    this.config.despawnRadiusM = Math.max(this.config.spawnRadiusM + 4, this.config.despawnRadiusM);
    this.config.maxCameraHeightM = Math.max(4, this.config.maxCameraHeightM);
    this.config.crossingProbability = Math.max(0, Math.min(1, this.config.crossingProbability));
    this.config.idleProbability = Math.max(0, Math.min(1, this.config.idleProbability));
    this.config.walkSpeedScale = Math.max(0.25, Math.min(3.0, this.config.walkSpeedScale));
    this.config.ragdollLifetimeSec = Math.max(1, this.config.ragdollLifetimeSec);
  }

  getEntities(): readonly PedestrianEntity[] {
    return this.pool;
  }

  getStats(): Readonly<PedestrianSimStats> {
    return this.stats;
  }

  getEntityById(id: number): PedestrianEntity | undefined {
    for (let i = 0; i < this.pool.length; i++) {
      if (this.pool[i].active && this.pool[i].id === id) return this.pool[i];
    }
    return undefined;
  }

  /** Updates live vehicle boxes used to gate safe crosswalk entry. */
  setVehicles(vehicles: readonly PedestrianVehicleBox[]): void {
    this.activeVehicles = vehicles;
  }

  /**
   * Synchronizes active streamed cells with `CityStreamer.getActiveCellKeys()`.
   * Returns an array of pedestrian IDs whose owning cell was unloaded (including
   * ragdolls) so physics bodies can be torn down immediately.
   */
  syncCells(activeKeys: ReadonlySet<string>): number[] {
    const removedIds: number[] = [];

    for (const key of this.activeCellKeys) {
      if (!activeKeys.has(key)) {
        this.activeCellKeys.delete(key);
        this.obstaclesByCell.delete(key);
        this.boxObstaclesByCell.delete(key);
        this.isParkByCell.delete(key);
      }
    }

    for (const key of activeKeys) {
      if (!this.activeCellKeys.has(key)) {
        this.activeCellKeys.add(key);
        const { cx, cz } = parseCellKey(key);
        const cell = generateCell(cx, cz, this.cityConfig);
        this.isParkByCell.set(key, cell.isPark);
        this.obstaclesByCell.set(key, buildCellSidewalkObstacles(this.cityConfig, cx, cz));
        this.boxObstaclesByCell.set(key, buildCellSidewalkBoxObstacles(this.cityConfig, cx, cz));
      }
    }

    for (let i = 0; i < this.pool.length; i++) {
      const ped = this.pool[i];
      if (!ped.active) continue;
      if (!this.activeCellKeys.has(ped.cellKey)) {
        removedIds.push(ped.id);
        this.deactivateEntity(ped);
      }
    }

    return removedIds;
  }

  private getSlotKey(cellKeyStr: string, slot: number): string {
    return `${cellKeyStr}#${slot}`;
  }

  private deactivateEntity(ped: PedestrianEntity): void {
    if (!ped.active) return;
    ped.active = false;
    ped.ragdollActive = false;
    ped.state = 'idle';
    ped.vx = 0;
    ped.vy = 0;
    ped.vz = 0;
    ped.fade = 0;
    // Remove matching slot key if present
    for (let s = 0; s < SLOTS_PER_CELL; s++) {
      const sk = this.getSlotKey(ped.cellKey, s);
      if (this.spawnedSlots.has(sk)) {
        // Only free exact seed slot matching this entity
        const expectedSeed = Math.floor(hashCell(this.cityConfig.seed, ped.cx, ped.cz, 500 + s) * 0x7fffffff) || 1;
        if (ped.seed === expectedSeed) {
          this.spawnedSlots.delete(sk);
          break;
        }
      }
    }
  }

  private findFreeEntity(): PedestrianEntity | null {
    for (let i = 0; i < this.pool.length; i++) {
      if (!this.pool[i].active) return this.pool[i];
    }
    return null;
  }

  /** Provides the active camera's horizontal view cone so spawning/despawning prefers off-frustum slots. */
  setCameraFrustum(
    camX: number,
    camZ: number,
    fwdX: number,
    fwdZ: number,
    cosHalfFov: number,
  ): void {
    const len = Math.hypot(fwdX, fwdZ);
    if (len < 1e-4) {
      this.cameraCone = null;
      return;
    }
    this.cameraConeScratch.camX = camX;
    this.cameraConeScratch.camZ = camZ;
    this.cameraConeScratch.fwdX = fwdX / len;
    this.cameraConeScratch.fwdZ = fwdZ / len;
    this.cameraConeScratch.cosHalfFov = Math.max(-1, Math.min(1, cosHalfFov));
    this.cameraCone = this.cameraConeScratch;
  }

  /** Clears the active camera frustum cone (falls back to pure radial outer-ring spawn/despawn). */
  clearCameraFrustum(): void {
    this.cameraCone = null;
  }

  /**
   * Checks deterministic spawn slots inside `spawnRadiusM` (XZ distance) of `(camX, camZ)`
   * and spawns bounded sidewalk pedestrians when camera height is below `maxCameraHeightM`.
   *
   * Prefers slots outside the camera's horizontal view cone first (zero visible pop-in),
   * falling back to outer-ring visible slots eased in via GPU-driven dithered opacity fade.
   */
  private trySpawnAroundCamera(camX: number, camY: number, camZ: number): void {
    if (!this.config.enabled) return;
    if (isCameraAbovePedestrianHeight(camY, this.config.maxCameraHeightM)) return;

    let activeCount = 0;
    for (let i = 0; i < this.pool.length; i++) {
      if (this.pool[i].active) activeCount += 1;
    }
    if (activeCount >= this.config.maxCount) return;

    const spawnR = this.config.spawnRadiusM;
    const spawnRSq = spawnR * spawnR;
    // After the initial street populate, only spawn new pedestrians in the outer ring
    // (>= 34m away) so they never pop into existence right beside a speeding car.
    const minSpawnDistM = this.hasInitialSpawn ? Math.min(spawnR * 0.52, 34.0) : 0;
    const minSpawnDistSq = minSpawnDistM * minSpawnDistM;
    const centerCx = Math.round(camX / this.cellSize);
    const centerCz = Math.round(camZ / this.cellSize);
    const cellRadius = Math.ceil((spawnR + this.swHalf) / this.cellSize);
    const cone = this.hasInitialSpawn ? this.cameraCone : null;
    const passCount = cone ? 2 : 1;

    for (let pass = 0; pass < passCount && activeCount < this.config.maxCount; pass++) {
      const requireOffFrustum = cone !== null && pass === 0;
      for (let dx = -cellRadius; dx <= cellRadius && activeCount < this.config.maxCount; dx++) {
        for (let dz = -cellRadius; dz <= cellRadius && activeCount < this.config.maxCount; dz++) {
          const cx = centerCx + dx;
          const cz = centerCz + dz;
          const key = cellKey(cx, cz);
          if (!this.activeCellKeys.has(key)) continue;

          const obstacles = this.obstaclesByCell.get(key);
          const boxObstacles = this.boxObstaclesByCell.get(key);
          if (!obstacles) continue;

          const cellCenterX = cx * this.cellSize;
          const cellCenterZ = cz * this.cellSize;

          for (let slot = 0; slot < SLOTS_PER_CELL && activeCount < this.config.maxCount; slot++) {
            const sk = this.getSlotKey(key, slot);
            if (this.spawnedSlots.has(sk)) continue;

            // Deterministic slot placement & probability gate.
            const existSample = hashCell(this.cityConfig.seed, cx, cz, 400 + slot);
            if (existSample > 0.90) continue;

            const sideSample = hashCell(this.cityConfig.seed, cx, cz, 420 + slot);
            const side = (Math.floor(sideSample * 4) % 4) as PedestrianSide;
            const alongSample = hashCell(this.cityConfig.seed, cx, cz, 440 + slot);
            const limit = Math.max(2.0, this.crossOffset - 0.8);
            // Bias ~45% of pedestrians to start nearer a marked crosswalk approach
            // so road crossings visibly happen soon after spawning.
            const earlyCrossIntent = hashCell(this.cityConfig.seed, cx, cz, 540 + slot) < 0.45;
            let along: number;
            let dirSign: 1 | -1;
            if (earlyCrossIntent) {
              const endSign: 1 | -1 = hashCell(this.cityConfig.seed, cx, cz, 460 + slot) < 0.5 ? 1 : -1;
              const approachDist = 1.4 + hashCell(this.cityConfig.seed, cx, cz, 560 + slot) * 3.8;
              along = endSign * Math.max(1.5, limit - approachDist);
              dirSign = endSign;
            } else {
              along = (alongSample * 2 - 1) * limit;
              dirSign = hashCell(this.cityConfig.seed, cx, cz, 460 + slot) < 0.5 ? 1 : -1;
            }

            const wp = sidewalkPointToWorld(cellCenterX, cellCenterZ, side, this.laneOffset, along);
            const dSq = (wp.x - camX) * (wp.x - camX) + (wp.z - camZ) * (wp.z - camZ);
            if (dSq > spawnRSq || dSq < minSpawnDistSq) continue;

            const inFrustum = cone ? isPointInHorizontalFrustum(wp.x, wp.z, cone, 1.5) : false;
            if (requireOffFrustum && inFrustum) continue;
            if (!requireOffFrustum && cone && !inFrustum) continue;

            // Keep clear of all sidewalk props, trees, lamps, park walls, and benches.
            if (getMinClearanceFromObstacles(wp.x, wp.z, obstacles, PEDESTRIAN_RADIUS_M, boxObstacles) < 0.28) continue;

            // Keep clear of already active pedestrians (prevent spawn stacking).
            let crowded = false;
            for (let i = 0; i < this.pool.length; i++) {
              const other = this.pool[i];
              if (!other.active) continue;
              if (Math.hypot(other.x - wp.x, other.z - wp.z) < 2.2) {
                crowded = true;
                break;
              }
            }
            if (crowded) continue;

            const ped = this.findFreeEntity();
            if (!ped) return;

            const seed = Math.floor(hashCell(this.cityConfig.seed, cx, cz, 500 + slot) * 0x7fffffff) || 1;
            const speedJitter = 0.82 + hashCell(this.cityConfig.seed, cx, cz, 480 + slot) * 0.36;
            const initialIdle = !earlyCrossIntent && hashCell(this.cityConfig.seed, cx, cz, 520 + slot) < this.config.idleProbability;

            ped.id = this.nextEntityId++;
            ped.seed = seed;
            ped.rngState = seed >>> 0;
            ped.active = true;
            ped.state = initialIdle ? 'idle' : 'walking';
            ped.cellKey = key;
            ped.cx = cx;
            ped.cz = cz;
            ped.side = side;
            ped.dirSign = dirSign;
            ped.x = wp.x;
            ped.y = this.sidewalkY;
            ped.z = wp.z;
            ped.vx = 0;
            ped.vy = 0;
            ped.vz = 0;
            ped.baseWalkSpeed = PEDESTRIAN_DRIVER_FIT.walkSpeedMS * speedJitter;
            ped.stateTimer = initialIdle ? 1.5 + nextRng(ped) * 3.5 : 0;
            ped.crossCooldown = earlyCrossIntent ? 0.15 + nextRng(ped) * 0.6 : 1.0 + nextRng(ped) * 3.5;
            ped.waitingToCross = false;
            ped.waitingCornerSign = dirSign;
            ped.turnActive = false;
            ped.turnProgress = 0;
            ped.avoidHoldTimer = 0;
            ped.crossProgress = 0;
            ped.crossDuration = 0;
            ped.tintIndex = seed % 8;
            ped.animPhase = nextRng(ped);
            ped.ragdollActive = false;
            // Off-frustum spawns (when camera cone is known) and initial populate start solid;
            // in-frustum or cone-less outer-ring spawns dissolve in via GPU-driven dithered opacity.
            ped.fade = !this.hasInitialSpawn || (cone !== null && !inFrustum) ? 1.0 : 0.05;
            ped.cameraDistXZ = Math.sqrt(dSq);
            ped.laneOffset = this.laneOffset;
            ped.targetLaneOffset = this.laneOffset;
            ped.avoidRetries = 0;
            ped.reverseCooldown = 0;
            this.updateHeadingForSidewalk(ped, true);
            this.spawnedSlots.add(sk);
            activeCount += 1;
          }
        }
      }
    }
    this.hasInitialSpawn = true;
  }

  private updateHeadingForSidewalk(ped: PedestrianEntity, snap = false): void {
    // side 0/2 run along X axis; side 1/3 run along Z axis.
    const nextYaw = ped.side === 0 || ped.side === 2
      ? (ped.dirSign > 0 ? Math.PI * 0.5 : -Math.PI * 0.5)
      : (ped.dirSign > 0 ? 0 : Math.PI);
    ped.targetYaw = nextYaw;
    if (snap) ped.yaw = nextYaw;
  }

  private getCrossingEndpoints(ped: PedestrianEntity, cornerSign: 1 | -1) {
    let targetCx = ped.cx;
    let targetCz = ped.cz;
    let targetSide: PedestrianSide = ped.side;
    if (ped.side === 0) {
      targetCz += 1;
      targetSide = 2;
    } else if (ped.side === 2) {
      targetCz -= 1;
      targetSide = 0;
    } else if (ped.side === 1) {
      targetCx += 1;
      targetSide = 3;
    } else {
      targetCx -= 1;
      targetSide = 1;
    }
    const along = cornerSign * this.crossOffset;
    const startPt = sidewalkPointToWorld(
      ped.cx * this.cellSize,
      ped.cz * this.cellSize,
      ped.side,
      this.laneOffset,
      along,
    );
    const endPt = sidewalkPointToWorld(
      targetCx * this.cellSize,
      targetCz * this.cellSize,
      targetSide,
      this.laneOffset,
      along,
    );
    return { targetCx, targetCz, targetSide, startPt, endPt };
  }

  private tryBeginCrossing(ped: PedestrianEntity, cornerSign: 1 | -1): 'started' | 'waiting' | 'declined' {
    if (ped.crossCooldown > 0) return 'declined';
    if (!ped.waitingToCross && nextRng(ped) > this.config.crossingProbability) {
      ped.crossCooldown = 2.0 + nextRng(ped) * 3.0;
      return 'declined';
    }

    const { targetCx, targetCz, targetSide, startPt, endPt } = this.getCrossingEndpoints(ped, cornerSign);
    const targetKey = cellKey(targetCx, targetCz);
    if (!this.activeCellKeys.has(targetKey)) return 'declined';

    const dist = Math.hypot(endPt.x - startPt.x, endPt.z - startPt.z);
    if (dist < 1.0) return 'declined';

    // Respect shared intersection signal phase and oncoming traffic safety corridor.
    const signalGreen = isCrosswalkSignalGreen(ped.cx, ped.cz, ped.side, this.simTimeSec);
    const roadClear = isCrosswalkClearOfVehicles(ped.x, ped.z, endPt.x, endPt.z, this.activeVehicles);
    if (!signalGreen || !roadClear) {
      ped.waitingToCross = true;
      ped.waitingCornerSign = cornerSign;
      ped.state = 'idle';
      ped.stateTimer = 0.35;
      ped.targetYaw = Math.atan2(endPt.x - ped.x, endPt.z - ped.z);
      ped.vx = 0;
      ped.vz = 0;
      return 'waiting';
    }

    ped.waitingToCross = false;
    ped.turnActive = false;
    ped.state = 'crossing';
    ped.crossStartX = ped.x;
    ped.crossStartZ = ped.z;
    ped.crossEndX = endPt.x;
    ped.crossEndZ = endPt.z;
    ped.crossProgress = 0;
    ped.crossDuration = dist / Math.max(0.5, ped.baseWalkSpeed * this.config.walkSpeedScale * 1.12);
    ped.crossTargetCx = targetCx;
    ped.crossTargetCz = targetCz;
    ped.crossTargetSide = targetSide;
    ped.targetYaw = Math.atan2(endPt.x - ped.x, endPt.z - ped.z);
    return 'started';
  }

  private turnCorner(ped: PedestrianEntity, cornerSign: 1 | -1): void {
    // Initiate a smooth quadratic-Bezier corner arc staying strictly inside the sidewalk.
    let nextSide: PedestrianSide;
    let nextDir: 1 | -1;
    if (ped.side === 0) {
      nextSide = cornerSign > 0 ? 1 : 3;
      nextDir = -1;
    } else if (ped.side === 2) {
      nextSide = cornerSign > 0 ? 1 : 3;
      nextDir = 1;
    } else if (ped.side === 1) {
      nextSide = cornerSign > 0 ? 0 : 2;
      nextDir = -1;
    } else {
      nextSide = cornerSign > 0 ? 0 : 2;
      nextDir = 1;
    }

    const cx = ped.cx * this.cellSize;
    const cz = ped.cz * this.cellSize;
    const safeCorner = this.laneOffset;
    const entryOffset = Math.max(0.8, safeCorner - 1.4);

    // Control point sits at the smooth sidewalk corner intersection.
    const ctrlX = (ped.side === 0 || ped.side === 2)
      ? cx + cornerSign * safeCorner
      : cx + (ped.side === 1 ? safeCorner : -safeCorner);
    const ctrlZ = (ped.side === 0 || ped.side === 2)
      ? cz + (ped.side === 0 ? safeCorner : -safeCorner)
      : cz + cornerSign * safeCorner;

    const endAlong = nextDir > 0 ? -entryOffset : entryOffset;
    const endPt = sidewalkPointToWorld(cx, cz, nextSide, this.laneOffset, endAlong);

    const arcLen = Math.hypot(ctrlX - ped.x, ctrlZ - ped.z) + Math.hypot(endPt.x - ctrlX, endPt.z - ctrlZ);
    const moveSpeed = Math.max(0.6, ped.baseWalkSpeed * this.config.walkSpeedScale * 0.92);

    ped.turnActive = true;
    ped.turnStartX = ped.x;
    ped.turnStartZ = ped.z;
    ped.turnCtrlX = ctrlX;
    ped.turnCtrlZ = ctrlZ;
    ped.turnEndX = endPt.x;
    ped.turnEndZ = endPt.z;
    ped.turnProgress = 0;
    ped.turnDuration = Math.max(0.45, arcLen / moveSpeed);
    ped.turnTargetSide = nextSide;
    ped.turnTargetDir = nextDir;
    ped.laneOffset = this.laneOffset;
    ped.targetLaneOffset = this.laneOffset;
    ped.avoidRetries = 0;
    ped.avoidHoldTimer = 0;
  }

  /** Evaluates minimum clearance along a forward probe ray on a candidate sidewalk lane. */
  private probeLaneClearance(
    cellCenterX: number,
    cellCenterZ: number,
    side: PedestrianSide,
    laneRadius: number,
    currentAlong: number,
    dirSign: 1 | -1,
    obstacles: readonly PedestrianObstacle[],
    boxObstacles?: readonly PedestrianBoxObstacle[],
  ): number {
    let minGap = Infinity;
    for (let s = 0; s <= 4; s++) {
      const probeAlong = currentAlong + dirSign * (0.65 * s + 0.35);
      const wp = sidewalkPointToWorld(cellCenterX, cellCenterZ, side, laneRadius, probeAlong);
      const gap = getMinClearanceFromObstacles(wp.x, wp.z, obstacles, PEDESTRIAN_RADIUS_M, boxObstacles);
      if (gap < minGap) minGap = gap;
    }
    return minGap;
  }

  /**
   * Advances all active pedestrians. Zero heap allocations.
   * Returns count of pedestrians that expired or despawned this step if caller tracks ragdolls.
   */
  update(
    camX: number,
    camY: number,
    camZ: number,
    dtSec: number,
    outDespawnedRagdollIds?: number[],
  ): Readonly<PedestrianSimStats> {
    const dt = Math.min(0.08, Math.max(0, dtSec));
    this.simTimeSec += dt;
    this.lastCamX = camX;
    this.lastCamY = camY;
    this.lastCamZ = camZ;

    const suppressed = isCameraAbovePedestrianHeight(camY, this.config.maxCameraHeightM);
    this.stats.suppressedByHeight = suppressed;

    if (!this.config.enabled || suppressed) {
      // Recycle crowd cleanly when disabled or camera rises above rooftops.
      for (let i = 0; i < this.pool.length; i++) {
        const ped = this.pool[i];
        if (!ped.active) continue;
        if (ped.ragdollActive && outDespawnedRagdollIds) {
          outDespawnedRagdollIds.push(ped.id);
        }
        this.deactivateEntity(ped);
      }
      this.stats.active = 0;
      this.stats.idle = 0;
      this.stats.walking = 0;
      this.stats.crossing = 0;
      this.stats.ragdoll = 0;
      return this.stats;
    }

    this.trySpawnAroundCamera(camX, camY, camZ);

    const despawnR = this.config.despawnRadiusM;
    const speedScale = this.config.walkSpeedScale;
    const cornerLimit = this.crossOffset;
    let active = 0;
    let idle = 0;
    let walking = 0;
    let crossing = 0;
    let ragdoll = 0;

    for (let i = 0; i < this.pool.length; i++) {
      const ped = this.pool[i];
      if (!ped.active) continue;

      const distXZ = Math.hypot(ped.x - camX, ped.z - camZ);
      ped.cameraDistXZ = distXZ;
      const inFrustum = this.cameraCone
        ? isPointInHorizontalFrustum(ped.x, ped.z, this.cameraCone, 1.2)
        : false;

      // Despawn pedestrians beyond outer XZ ring.
      // Prefer immediate cleanup when outside the camera frustum; otherwise dither out smoothly.
      if (distXZ > despawnR) {
        if (!inFrustum || distXZ > despawnR + 12) {
          if (ped.ragdollActive && outDespawnedRagdollIds) {
            outDespawnedRagdollIds.push(ped.id);
          }
          this.deactivateEntity(ped);
          continue;
        }
        ped.state = 'despawning';
      }

      if (ped.crossCooldown > 0) ped.crossCooldown = Math.max(0, ped.crossCooldown - dt);
      if (ped.reverseCooldown > 0) ped.reverseCooldown = Math.max(0, ped.reverseCooldown - dt);
      if (ped.avoidHoldTimer > 0) ped.avoidHoldTimer = Math.max(0, ped.avoidHoldTimer - dt);

      if (ped.state === 'despawning') {
        ped.vx = 0;
        ped.vy = 0;
        ped.vz = 0;
        ped.fade = advanceFadeTowards(ped.fade, 0, dt, DEFAULT_DESPAWN_FADE_DURATION_S);
        if (!inFrustum || ped.fade <= 0.01) {
          if (ped.ragdollActive && outDespawnedRagdollIds) {
            outDespawnedRagdollIds.push(ped.id);
          }
          this.deactivateEntity(ped);
          continue;
        }
        active += 1;
        continue;
      }

      if (ped.fade < 1.0) {
        ped.fade = advanceFadeTowards(ped.fade, 1, dt, DEFAULT_SPAWN_FADE_DURATION_S);
      }

      if (ped.state === 'ragdoll') {
        ped.stateTimer -= dt;
        if (ped.stateTimer <= 0) {
          if (!inFrustum) {
            if (outDespawnedRagdollIds) outDespawnedRagdollIds.push(ped.id);
            this.deactivateEntity(ped);
            continue;
          }
          ped.state = 'despawning';
          active += 1;
          continue;
        }
        // Keep owning cell key synchronized with current ragdoll XZ so chunk unloads clean it up.
        const rcx = Math.round(ped.x / this.cellSize);
        const rcz = Math.round(ped.z / this.cellSize);
        const rkey = cellKey(rcx, rcz);
        if (!this.activeCellKeys.has(rkey)) {
          if (outDespawnedRagdollIds) outDespawnedRagdollIds.push(ped.id);
          this.deactivateEntity(ped);
          continue;
        }
        ped.cx = rcx;
        ped.cz = rcz;
        ped.cellKey = rkey;
        ragdoll += 1;
        active += 1;
        continue;
      }

      if (ped.state === 'idle') {
        ped.vx = 0;
        ped.vy = 0;
        ped.vz = 0;
        ped.yaw = stepAngleSmooth(ped.yaw, ped.targetYaw, MAX_YAW_RATE_RAD_S * dt);
        ped.stateTimer -= dt;
        if (ped.stateTimer <= 0) {
          if (ped.waitingToCross) {
            const crossResult = this.tryBeginCrossing(ped, ped.waitingCornerSign);
            if (crossResult === 'started') {
              crossing += 1;
              active += 1;
              continue;
            }
            if (crossResult === 'waiting') {
              idle += 1;
              active += 1;
              continue;
            }
            ped.waitingToCross = false;
          }
          ped.state = 'walking';
          if (nextRng(ped) < 0.25) ped.dirSign = ped.dirSign > 0 ? -1 : 1;
          this.updateHeadingForSidewalk(ped);
        }
        idle += 1;
        active += 1;
        continue;
      }

      if (ped.state === 'crossing') {
        ped.crossProgress += dt / Math.max(0.2, ped.crossDuration);
        const t = Math.min(1, ped.crossProgress);
        const nextX = ped.crossStartX + (ped.crossEndX - ped.crossStartX) * t;
        const nextZ = ped.crossStartZ + (ped.crossEndZ - ped.crossStartZ) * t;
        if (dt > 1e-5) {
          ped.vx = (nextX - ped.x) / dt;
          ped.vz = (nextZ - ped.z) / dt;
        }
        ped.x = nextX;
        ped.z = nextZ;
        // Ground height strictly follows the actual sidewalk slab edge + 0.45m curb ramp.
        ped.y = getGroundHeightAtXZ(ped.x, ped.z, this.cityConfig);
        ped.vy = 0;
        ped.yaw = stepAngleSmooth(ped.yaw, ped.targetYaw, MAX_YAW_RATE_RAD_S * 1.2 * dt);

        if (t >= 1) {
          ped.cx = ped.crossTargetCx;
          ped.cz = ped.crossTargetCz;
          ped.cellKey = cellKey(ped.cx, ped.cz);
          ped.side = ped.crossTargetSide;
          ped.laneOffset = this.laneOffset;
          ped.targetLaneOffset = this.laneOffset;
          ped.avoidRetries = 0;
          ped.avoidHoldTimer = 0;
          ped.y = this.sidewalkY;
          ped.crossCooldown = 5.0 + nextRng(ped) * 7.0;
          ped.state = 'walking';
          ped.dirSign = nextRng(ped) < 0.5 ? 1 : -1;
          this.updateHeadingForSidewalk(ped);
        }
        crossing += 1;
        active += 1;
        continue;
      }

      const cellCenterX = ped.cx * this.cellSize;
      const cellCenterZ = ped.cz * this.cellSize;
      const obstacles = this.obstaclesByCell.get(ped.cellKey);
      const boxObstacles = this.boxObstaclesByCell.get(ped.cellKey);
      const isPark = this.isParkByCell.get(ped.cellKey) ?? false;

      // Smooth quadratic-Bezier corner turn arc (eliminates 90° snapping).
      if (ped.turnActive) {
        ped.turnProgress += dt / Math.max(0.25, ped.turnDuration);
        const t = Math.min(1, ped.turnProgress);
        const u = 1 - t;
        let nextX = u * u * ped.turnStartX + 2 * u * t * ped.turnCtrlX + t * t * ped.turnEndX;
        let nextZ = u * u * ped.turnStartZ + 2 * u * t * ped.turnCtrlZ + t * t * ped.turnEndZ;
        if (obstacles && boxObstacles) {
          const resolved = resolveSidewalkPenetration(
            nextX, nextZ, cellCenterX, cellCenterZ, isPark, this.bHalf, this.swHalf, obstacles, boxObstacles,
          );
          nextX = resolved.x;
          nextZ = resolved.z;
        }
        const tx = 2 * u * (ped.turnCtrlX - ped.turnStartX) + 2 * t * (ped.turnEndX - ped.turnCtrlX);
        const tz = 2 * u * (ped.turnCtrlZ - ped.turnStartZ) + 2 * t * (ped.turnEndZ - ped.turnCtrlZ);
        if (Math.hypot(tx, tz) > 1e-4) {
          ped.targetYaw = Math.atan2(tx, tz);
        }
        ped.yaw = stepAngleSmooth(ped.yaw, ped.targetYaw, MAX_YAW_RATE_RAD_S * dt);
        if (dt > 1e-5) {
          ped.vx = (nextX - ped.x) / dt;
          ped.vz = (nextZ - ped.z) / dt;
        }
        ped.x = nextX;
        ped.z = nextZ;
        ped.y = getGroundHeightAtXZ(ped.x, ped.z, this.cityConfig);
        ped.vy = 0;
        if (t >= 1) {
          ped.turnActive = false;
          ped.side = ped.turnTargetSide;
          ped.dirSign = ped.turnTargetDir;
          this.updateHeadingForSidewalk(ped);
        }
        walking += 1;
        active += 1;
        continue;
      }

      // Walking along sidewalk lane with hysteresis-stabilized look-ahead avoidance.
      const moveSpeed = ped.baseWalkSpeed * speedScale;
      const isAlongX = ped.side === 0 || ped.side === 2;
      const currentAlong = isAlongX ? ped.x - cellCenterX : ped.z - cellCenterZ;
      const step = ped.dirSign * moveSpeed * dt;

      const laneBuilding = this.bHalf + BUILDING_WALL_CLEAR_M;
      const laneCenter = this.laneOffset;
      const laneCurb = this.swHalf - SIDEWALK_CURB_CLEAR_M;

      let blockedFallback = false;
      if (obstacles) {
        const curClear = this.probeLaneClearance(
          cellCenterX,
          cellCenterZ,
          ped.side,
          ped.targetLaneOffset,
          currentAlong,
          ped.dirSign,
          obstacles,
          boxObstacles,
        );
        if (curClear < 0.24) {
          // Evaluate all 3 sidewalk lanes and pick the one with largest forward clearance.
          const cBuild = this.probeLaneClearance(cellCenterX, cellCenterZ, ped.side, laneBuilding, currentAlong, ped.dirSign, obstacles, boxObstacles);
          const cMid = this.probeLaneClearance(cellCenterX, cellCenterZ, ped.side, laneCenter, currentAlong, ped.dirSign, obstacles, boxObstacles);
          const cCurb = this.probeLaneClearance(cellCenterX, cellCenterZ, ped.side, laneCurb, currentAlong, ped.dirSign, obstacles, boxObstacles);
          let bestLane = laneBuilding;
          let bestClear = cBuild;
          if (cMid > bestClear) {
            bestLane = laneCenter;
            bestClear = cMid;
          }
          if (cCurb > bestClear) {
            bestLane = laneCurb;
            bestClear = cCurb;
          }

          if (bestClear >= 0.08) {
            ped.targetLaneOffset = bestLane;
            // Hold chosen avoidance lane until strictly past the obstacle to prevent oscillation.
            ped.avoidHoldTimer = 1.6;
            ped.avoidRetries = Math.max(0, ped.avoidRetries - 1);
          } else {
            ped.avoidRetries += 1;
            if (ped.avoidRetries >= 3) {
              ped.avoidRetries = 0;
              const cornerSign: 1 | -1 = currentAlong >= 0 ? 1 : -1;
              if (Math.abs(currentAlong) >= this.crossOffset - 3.5) {
                const crossResult = this.tryBeginCrossing(ped, cornerSign);
                if (crossResult === 'started') {
                  crossing += 1;
                  active += 1;
                  continue;
                }
                if (crossResult === 'waiting') {
                  idle += 1;
                  active += 1;
                  continue;
                }
              }
              if (ped.reverseCooldown <= 0) {
                ped.dirSign = ped.dirSign > 0 ? -1 : 1;
                ped.reverseCooldown = 4.0;
                ped.targetLaneOffset = laneBuilding;
                ped.avoidHoldTimer = 1.4;
                this.updateHeadingForSidewalk(ped);
              } else {
                ped.targetLaneOffset = laneBuilding;
                ped.state = 'idle';
                ped.stateTimer = 0.8;
              }
              blockedFallback = true;
            }
          }
        } else if (ped.avoidHoldTimer <= 0) {
          // Only drift gently back toward the center lane once the hold timer expires and path is clear.
          const centerClear = this.probeLaneClearance(cellCenterX, cellCenterZ, ped.side, laneCenter, currentAlong, ped.dirSign, obstacles, boxObstacles);
          if (centerClear >= 0.40) {
            ped.targetLaneOffset = laneCenter;
          }
          ped.avoidRetries = 0;
        }
      }

      // Rate-limited smooth lateral lane shift clamped inside concrete sidewalk slab.
      const laneDiff = ped.targetLaneOffset - ped.laneOffset;
      const maxLatStep = MAX_LATERAL_SPEED_MS * dt;
      if (Math.abs(laneDiff) <= maxLatStep) {
        ped.laneOffset = ped.targetLaneOffset;
      } else {
        ped.laneOffset += Math.sign(laneDiff) * maxLatStep;
      }
      ped.laneOffset = Math.max(laneBuilding, Math.min(laneCurb, ped.laneOffset));

      const nextAlong = blockedFallback ? currentAlong : currentAlong + step;
      const wpNext = sidewalkPointToWorld(cellCenterX, cellCenterZ, ped.side, ped.laneOffset, nextAlong);
      let candidateX = wpNext.x;
      let candidateZ = wpNext.z;

      // Hard clearance enforcement against all props, benches, park walls, and solid building footprints.
      if (obstacles && boxObstacles) {
        const resolved = resolveSidewalkPenetration(
          candidateX, candidateZ, cellCenterX, cellCenterZ, isPark, this.bHalf, this.swHalf, obstacles, boxObstacles,
        );
        candidateX = resolved.x;
        candidateZ = resolved.z;
      }

      if (dt > 1e-5) {
        ped.vx = (candidateX - ped.x) / dt;
        ped.vz = (candidateZ - ped.z) / dt;
      }
      // Smoothly aim heading along actual displacement vector when moving.
      const moveLen = Math.hypot(candidateX - ped.x, candidateZ - ped.z);
      if (moveLen > 1e-4) {
        ped.targetYaw = Math.atan2(candidateX - ped.x, candidateZ - ped.z);
      } else {
        this.updateHeadingForSidewalk(ped);
      }
      ped.yaw = stepAngleSmooth(ped.yaw, ped.targetYaw, MAX_YAW_RATE_RAD_S * dt);

      ped.x = candidateX;
      ped.z = candidateZ;
      ped.y = getGroundHeightAtXZ(ped.x, ped.z, this.cityConfig);
      ped.vy = 0;

      // Check crosswalk corner reach.
      const along = isAlongX ? ped.x - cellCenterX : ped.z - cellCenterZ;
      if (along >= cornerLimit && ped.dirSign > 0) {
        if (this.tryBeginCrossing(ped, 1) === 'declined') {
          if (nextRng(ped) < this.config.idleProbability) {
            ped.state = 'idle';
            ped.stateTimer = 1.2 + nextRng(ped) * 2.8;
          } else {
            this.turnCorner(ped, 1);
          }
        }
      } else if (along <= -cornerLimit && ped.dirSign < 0) {
        if (this.tryBeginCrossing(ped, -1) === 'declined') {
          if (nextRng(ped) < this.config.idleProbability) {
            ped.state = 'idle';
            ped.stateTimer = 1.2 + nextRng(ped) * 2.8;
          } else {
            this.turnCorner(ped, -1);
          }
        }
      }

      walking += 1;
      active += 1;
    }

    this.stats.active = active;
    this.stats.idle = idle;
    this.stats.walking = walking;
    this.stats.crossing = crossing;
    this.stats.ragdoll = ragdoll;
    return this.stats;
  }

  /**
   * Tests moving vehicles against active non-ragdoll pedestrians.
   * Transitions struck pedestrians to `'ragdoll'` and appends impact descriptors to `outImpacts`.
   */
  checkVehicleImpacts(
    vehicles: readonly PedestrianVehicleBox[],
    outImpacts: PedestrianImpactData[],
  ): number {
    let hits = 0;
    for (let p = 0; p < this.pool.length; p++) {
      const ped = this.pool[p];
      if (!ped.active || ped.ragdollActive) continue;

      for (let v = 0; v < vehicles.length; v++) {
        const veh = vehicles[v];
        if (Math.hypot(veh.vx, veh.vz) < PEDESTRIAN_RAGDOLL_MIN_SPEED_MS * 0.5) continue;

        if (computePedestrianImpactData(ped, veh, this.scratchImpact)) {
          ped.state = 'ragdoll';
          ped.ragdollActive = true;
          ped.stateTimer = this.config.ragdollLifetimeSec;
          ped.vx = this.scratchImpact.launchVelX;
          ped.vy = this.scratchImpact.launchVelY;
          ped.vz = this.scratchImpact.launchVelZ;
          outImpacts.push({ ...this.scratchImpact });
          hits += 1;
          break;
        }
      }
    }
    return hits;
  }

  /** Synchronizes a ragdoll-driven pedestrian's root pose from Jolt physics. */
  syncRagdollRoot(pedId: number, x: number, y: number, z: number): void {
    const ped = this.getEntityById(pedId);
    if (!ped || !ped.ragdollActive) return;
    ped.x = x;
    ped.y = y;
    ped.z = z;
  }

  /** Force-transitions an entity into ragdoll state (useful for tests & debug tools). */
  triggerRagdoll(pedId: number, lifetimeSec = this.config.ragdollLifetimeSec): boolean {
    const ped = this.getEntityById(pedId);
    if (!ped) return false;
    ped.state = 'ragdoll';
    ped.ragdollActive = true;
    ped.stateTimer = lifetimeSec;
    return true;
  }

  /** Spawns a pedestrian directly at an exact world coordinate (for deterministic tests/staging). */
  debugSpawnAt(x: number, z: number, side: PedestrianSide = 0, dirSign: 1 | -1 = 1): PedestrianEntity | null {
    const ped = this.findFreeEntity();
    if (!ped) return null;
    const cx = Math.round(x / this.cellSize);
    const cz = Math.round(z / this.cellSize);
    const key = cellKey(cx, cz);
    if (!this.activeCellKeys.has(key)) {
      this.activeCellKeys.add(key);
      const cell = generateCell(cx, cz, this.cityConfig);
      this.isParkByCell.set(key, cell.isPark);
      this.obstaclesByCell.set(key, buildCellSidewalkObstacles(this.cityConfig, cx, cz));
      this.boxObstaclesByCell.set(key, buildCellSidewalkBoxObstacles(this.cityConfig, cx, cz));
    }
    ped.id = this.nextEntityId++;
    ped.seed = ped.id * 2654435761;
    ped.rngState = ped.seed >>> 0;
    ped.active = true;
    ped.state = 'walking';
    ped.cellKey = key;
    ped.cx = cx;
    ped.cz = cz;
    ped.side = side;
    ped.dirSign = dirSign;
    ped.x = x;
    ped.y = this.sidewalkY;
    ped.z = z;
    ped.vx = 0;
    ped.vy = 0;
    ped.vz = 0;
    ped.baseWalkSpeed = PEDESTRIAN_DRIVER_FIT.walkSpeedMS;
    ped.stateTimer = 0;
    ped.crossCooldown = 0;
    ped.waitingToCross = false;
    ped.waitingCornerSign = dirSign;
    ped.turnActive = false;
    ped.turnProgress = 0;
    ped.avoidHoldTimer = 0;
    ped.ragdollActive = false;
    ped.fade = 1.0;
    ped.tintIndex = ped.id % 8;
    ped.animPhase = 0;
    ped.laneOffset = this.laneOffset;
    ped.targetLaneOffset = this.laneOffset;
    ped.avoidRetries = 0;
    ped.reverseCooldown = 0;
    this.updateHeadingForSidewalk(ped, true);
    return ped;
  }

  clear(): void {
    for (let i = 0; i < this.pool.length; i++) {
      this.pool[i].active = false;
      this.pool[i].ragdollActive = false;
      this.pool[i].turnActive = false;
      this.pool[i].waitingToCross = false;
    }
    this.spawnedSlots.clear();
    this.activeCellKeys.clear();
    this.obstaclesByCell.clear();
    this.boxObstaclesByCell.clear();
    this.isParkByCell.clear();
    this.simTimeSec = 0;
    this.activeVehicles = [];
    this.stats.active = 0;
    this.stats.idle = 0;
    this.stats.walking = 0;
    this.stats.crossing = 0;
    this.stats.ragdoll = 0;
    this.lastCamX = 0;
    this.lastCamY = 2;
    this.lastCamZ = 0;
    this.hasInitialSpawn = false;
    void this.lastCamX;
    void this.lastCamY;
    void this.lastCamZ;
  }
}
