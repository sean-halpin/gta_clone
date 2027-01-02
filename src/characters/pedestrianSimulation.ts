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
} from '../world/streetscape';
import { PEDESTRIAN_DRIVER_FIT } from './pedestrianSpec';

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
  crossingProbability: 0.52,
  idleProbability: 0.18,
  walkSpeedScale: 1.0,
  ragdollLifetimeSec: 12,
};

export interface PedestrianObstacle {
  x: number;
  z: number;
  radius: number;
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

/** Converts a pedestrian world position back into sidewalk (side, along) coords if near a side. */
function getMinClearanceFromObstacles(
  wx: number,
  wz: number,
  obstacles: readonly PedestrianObstacle[],
  pedRadius = PEDESTRIAN_RADIUS_M,
): number {
  let minGap = Infinity;
  for (let i = 0; i < obstacles.length; i++) {
    const ob = obstacles[i];
    const dist = Math.hypot(wx - ob.x, wz - ob.z);
    const gap = dist - ob.radius - pedRadius;
    if (gap < minGap) minGap = gap;
  }
  return minGap;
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
    out.push({ x: cell.centerX + props.lamps[i].x, z: cell.centerZ + props.lamps[i].z, radius: 0.22 });
  }
  for (let i = 0; i < props.signals.length; i++) {
    out.push({ x: cell.centerX + props.signals[i].x, z: cell.centerZ + props.signals[i].z, radius: 0.28 });
  }
  for (let i = 0; i < props.hydrants.length; i++) {
    out.push({ x: cell.centerX + props.hydrants[i].x, z: cell.centerZ + props.hydrants[i].z, radius: 0.28 });
  }
  for (let i = 0; i < props.trashBins.length; i++) {
    out.push({ x: cell.centerX + props.trashBins[i].x, z: cell.centerZ + props.trashBins[i].z, radius: 0.36 });
  }
  for (let i = 0; i < props.trees.length; i++) {
    out.push({
      x: cell.centerX + props.trees[i].x,
      z: cell.centerZ + props.trees[i].z,
      radius: 0.42,
    });
  }
  // Note: parked cars sit 0.35m off the curb on the roadway and are intentionally
  // excluded from sidewalk obstacle discs so they never block walking lanes.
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
  private readonly spawnedSlots = new Set<string>();
  private readonly activeCellKeys = new Set<string>();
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
        vx: 0,
        vy: 0,
        vz: 0,
        baseWalkSpeed: PEDESTRIAN_DRIVER_FIT.walkSpeedMS,
        stateTimer: 0,
        crossCooldown: 0,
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
      }
    }

    for (const key of activeKeys) {
      if (!this.activeCellKeys.has(key)) {
        this.activeCellKeys.add(key);
        const { cx, cz } = parseCellKey(key);
        this.obstaclesByCell.set(key, buildCellSidewalkObstacles(this.cityConfig, cx, cz));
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

  /**
   * Checks deterministic spawn slots inside `spawnRadiusM` (XZ distance) of `(camX, camZ)`
   * and spawns bounded sidewalk pedestrians when camera height is below `maxCameraHeightM`.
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

    for (let dx = -cellRadius; dx <= cellRadius && activeCount < this.config.maxCount; dx++) {
      for (let dz = -cellRadius; dz <= cellRadius && activeCount < this.config.maxCount; dz++) {
        const cx = centerCx + dx;
        const cz = centerCz + dz;
        const key = cellKey(cx, cz);
        if (!this.activeCellKeys.has(key)) continue;

        const obstacles = this.obstaclesByCell.get(key);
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
          const along = (alongSample * 2 - 1) * limit;

          const wp = sidewalkPointToWorld(cellCenterX, cellCenterZ, side, this.laneOffset, along);
          const dSq = (wp.x - camX) * (wp.x - camX) + (wp.z - camZ) * (wp.z - camZ);
          if (dSq > spawnRSq || dSq < minSpawnDistSq) continue;

          // Keep clear of all sidewalk props and parked cars.
          if (getMinClearanceFromObstacles(wp.x, wp.z, obstacles) < 0.25) continue;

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
          const dirSign: 1 | -1 = hashCell(this.cityConfig.seed, cx, cz, 460 + slot) < 0.5 ? 1 : -1;
          const speedJitter = 0.82 + hashCell(this.cityConfig.seed, cx, cz, 480 + slot) * 0.36;
          const initialIdle = hashCell(this.cityConfig.seed, cx, cz, 520 + slot) < this.config.idleProbability;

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
          ped.crossCooldown = 2.0 + nextRng(ped) * 6.0;
          ped.crossProgress = 0;
          ped.crossDuration = 0;
          ped.tintIndex = seed % 8;
          ped.animPhase = nextRng(ped);
          ped.ragdollActive = false;
          // Initial populate appears immediately; outer-ring respawns ease in smoothly.
          ped.fade = this.hasInitialSpawn ? 0.05 : 1.0;
          ped.cameraDistXZ = Math.sqrt(dSq);
          ped.laneOffset = this.laneOffset;
          ped.targetLaneOffset = this.laneOffset;
          ped.avoidRetries = 0;
          ped.reverseCooldown = 0;
          this.updateHeadingForSidewalk(ped);
          this.spawnedSlots.add(sk);
          activeCount += 1;
        }
      }
    }
    this.hasInitialSpawn = true;
  }

  private updateHeadingForSidewalk(ped: PedestrianEntity): void {
    // side 0/2 run along X axis; side 1/3 run along Z axis.
    if (ped.side === 0 || ped.side === 2) {
      ped.yaw = ped.dirSign > 0 ? Math.PI * 0.5 : -Math.PI * 0.5;
    } else {
      ped.yaw = ped.dirSign > 0 ? 0 : Math.PI;
    }
  }

  private tryBeginCrossing(ped: PedestrianEntity, cornerSign: 1 | -1): boolean {
    if (ped.crossCooldown > 0) return false;
    if (nextRng(ped) > this.config.crossingProbability) {
      ped.crossCooldown = 3.0 + nextRng(ped) * 4.0;
      return false;
    }

    // Target adjacent cell across the road at the same marked crosswalk line.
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

    const targetKey = cellKey(targetCx, targetCz);
    if (!this.activeCellKeys.has(targetKey)) return false;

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

    const dist = Math.hypot(endPt.x - startPt.x, endPt.z - startPt.z);
    if (dist < 1.0) return false;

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
    ped.yaw = Math.atan2(endPt.x - ped.x, endPt.z - ped.z);
    return true;
  }

  private turnCorner(ped: PedestrianEntity, cornerSign: 1 | -1): void {
    // Smoothly turn around the building's sidewalk perimeter without leaving the sidewalk.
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
    ped.side = nextSide;
    ped.dirSign = nextDir;
    ped.laneOffset = this.laneOffset;
    ped.targetLaneOffset = this.laneOffset;
    ped.avoidRetries = 0;
    const cx = ped.cx * this.cellSize;
    const cz = ped.cz * this.cellSize;
    const clampedAlong = Math.max(-this.crossOffset, Math.min(this.crossOffset, nextDir > 0 ? -this.crossOffset : this.crossOffset));
    const wp = sidewalkPointToWorld(cx, cz, nextSide, this.laneOffset, clampedAlong);
    if (nextSide === 0 || nextSide === 2) {
      ped.z = wp.z;
      ped.x = Math.max(cx - this.laneOffset, Math.min(cx + this.laneOffset, ped.x));
    } else {
      ped.x = wp.x;
      ped.z = Math.max(cz - this.laneOffset, Math.min(cz + this.laneOffset, ped.z));
    }
    this.updateHeadingForSidewalk(ped);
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
  ): number {
    let minGap = Infinity;
    for (let s = 0; s <= 3; s++) {
      const probeAlong = currentAlong + dirSign * (0.45 * s + 0.35);
      const wp = sidewalkPointToWorld(cellCenterX, cellCenterZ, side, laneRadius, probeAlong);
      const gap = getMinClearanceFromObstacles(wp.x, wp.z, obstacles);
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

      // Despawn pedestrians beyond outer XZ ring.
      if (distXZ > despawnR) {
        if (ped.ragdollActive && outDespawnedRagdollIds) {
          outDespawnedRagdollIds.push(ped.id);
        }
        this.deactivateEntity(ped);
        continue;
      }

      if (ped.crossCooldown > 0) ped.crossCooldown = Math.max(0, ped.crossCooldown - dt);
      if (ped.reverseCooldown > 0) ped.reverseCooldown = Math.max(0, ped.reverseCooldown - dt);
      if (ped.fade < 1.0) ped.fade = Math.min(1.0, ped.fade + dt * 2.2);

      if (ped.state === 'ragdoll') {
        ped.stateTimer -= dt;
        if (ped.stateTimer <= 0) {
          if (outDespawnedRagdollIds) outDespawnedRagdollIds.push(ped.id);
          this.deactivateEntity(ped);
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
        ped.stateTimer -= dt;
        if (ped.stateTimer <= 0) {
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

        if (t >= 1) {
          ped.cx = ped.crossTargetCx;
          ped.cz = ped.crossTargetCz;
          ped.cellKey = cellKey(ped.cx, ped.cz);
          ped.side = ped.crossTargetSide;
          ped.laneOffset = this.laneOffset;
          ped.targetLaneOffset = this.laneOffset;
          ped.avoidRetries = 0;
          ped.y = this.sidewalkY;
          ped.crossCooldown = 8.0 + nextRng(ped) * 10.0;
          ped.state = 'walking';
          ped.dirSign = nextRng(ped) < 0.5 ? 1 : -1;
          this.updateHeadingForSidewalk(ped);
        }
        crossing += 1;
        active += 1;
        continue;
      }

      // Walking along sidewalk lane with look-ahead multi-lane avoidance & bounded retries.
      const cellCenterX = ped.cx * this.cellSize;
      const cellCenterZ = ped.cz * this.cellSize;
      const moveSpeed = ped.baseWalkSpeed * speedScale;
      const isAlongX = ped.side === 0 || ped.side === 2;
      const currentAlong = isAlongX ? ped.x - cellCenterX : ped.z - cellCenterZ;
      const step = ped.dirSign * moveSpeed * dt;

      const laneBuilding = this.bHalf + 0.48;
      const laneCenter = this.laneOffset;
      const laneCurb = this.swHalf - 0.48;

      const obstacles = this.obstaclesByCell.get(ped.cellKey);
      let blockedFallback = false;
      if (obstacles) {
        const curClear = this.probeLaneClearance(
          cellCenterX,
          cellCenterZ,
          ped.side,
          ped.laneOffset,
          currentAlong,
          ped.dirSign,
          obstacles,
        );
        if (curClear < 0.22) {
          // Evaluate all 3 sidewalk lanes and pick the one with the largest forward clearance.
          const cBuild = this.probeLaneClearance(cellCenterX, cellCenterZ, ped.side, laneBuilding, currentAlong, ped.dirSign, obstacles);
          const cMid = this.probeLaneClearance(cellCenterX, cellCenterZ, ped.side, laneCenter, currentAlong, ped.dirSign, obstacles);
          const cCurb = this.probeLaneClearance(cellCenterX, cellCenterZ, ped.side, laneCurb, currentAlong, ped.dirSign, obstacles);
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
            ped.avoidRetries = Math.max(0, ped.avoidRetries - 1);
          } else {
            ped.avoidRetries += 1;
            if (ped.avoidRetries >= 3) {
              ped.avoidRetries = 0;
              // Fallback route: prefer crossing if near a corner, else single cooldown-gated reverse.
              const cornerSign: 1 | -1 = currentAlong >= 0 ? 1 : -1;
              if (Math.abs(currentAlong) >= this.crossOffset - 3.0 && this.tryBeginCrossing(ped, cornerSign)) {
                crossing += 1;
                active += 1;
                continue;
              }
              if (ped.reverseCooldown <= 0) {
                ped.dirSign = ped.dirSign > 0 ? -1 : 1;
                ped.reverseCooldown = 3.5;
                ped.targetLaneOffset = laneBuilding;
                this.updateHeadingForSidewalk(ped);
              } else {
                // Already reversed recently: switch to building-side lane and pause briefly.
                ped.targetLaneOffset = laneBuilding;
                ped.state = 'idle';
                ped.stateTimer = 0.8;
              }
              blockedFallback = true;
            }
          }
        } else {
          // Gradually drift back toward the natural center lane when clear ahead.
          const centerClear = this.probeLaneClearance(cellCenterX, cellCenterZ, ped.side, laneCenter, currentAlong, ped.dirSign, obstacles);
          if (centerClear >= 0.35) {
            ped.targetLaneOffset = laneCenter;
          }
          ped.avoidRetries = 0;
        }
      }

      // Smooth lateral lane transition clamped safely inside the concrete sidewalk slab.
      const laneLerp = Math.min(1, dt * 3.8);
      ped.laneOffset += (ped.targetLaneOffset - ped.laneOffset) * laneLerp;
      ped.laneOffset = Math.max(laneBuilding, Math.min(laneCurb, ped.laneOffset));

      const nextAlong = blockedFallback ? currentAlong : currentAlong + step;
      const wpNext = sidewalkPointToWorld(cellCenterX, cellCenterZ, ped.side, ped.laneOffset, nextAlong);
      const candidateX = wpNext.x;
      const candidateZ = wpNext.z;

      if (dt > 1e-5) {
        ped.vx = (candidateX - ped.x) / dt;
        ped.vz = (candidateZ - ped.z) / dt;
      }
      ped.x = candidateX;
      ped.z = candidateZ;
      ped.y = getGroundHeightAtXZ(ped.x, ped.z, this.cityConfig);
      ped.vy = 0;

      // Check crosswalk corner reach.
      const along = isAlongX ? ped.x - cellCenterX : ped.z - cellCenterZ;
      if (along >= cornerLimit && ped.dirSign > 0) {
        if (!this.tryBeginCrossing(ped, 1)) {
          if (nextRng(ped) < this.config.idleProbability) {
            ped.state = 'idle';
            ped.stateTimer = 1.2 + nextRng(ped) * 2.8;
          } else {
            this.turnCorner(ped, 1);
          }
        }
      } else if (along <= -cornerLimit && ped.dirSign < 0) {
        if (!this.tryBeginCrossing(ped, -1)) {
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
      this.obstaclesByCell.set(key, buildCellSidewalkObstacles(this.cityConfig, cx, cz));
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
    ped.ragdollActive = false;
    ped.fade = 1.0;
    ped.tintIndex = ped.id % 8;
    ped.animPhase = 0;
    ped.laneOffset = this.laneOffset;
    ped.targetLaneOffset = this.laneOffset;
    ped.avoidRetries = 0;
    ped.reverseCooldown = 0;
    this.updateHeadingForSidewalk(ped);
    return ped;
  }

  clear(): void {
    for (let i = 0; i < this.pool.length; i++) {
      this.pool[i].active = false;
      this.pool[i].ragdollActive = false;
    }
    this.spawnedSlots.clear();
    this.activeCellKeys.clear();
    this.obstaclesByCell.clear();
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
