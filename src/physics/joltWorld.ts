import * as THREE from 'three';
import initJolt from 'jolt-physics/wasm-compat';
import type JoltNS from 'jolt-physics';
import { CITY_CONFIG } from '../config/cityConfig';
import { getHandlingPreset } from './handlingPresets';
import { SteeringFilter, type SteeringFilterTuning, type SteeringInputDevice } from './steeringFilter';
import { cellKey, generateCell, parseCellKey, worldToCell } from '../world/cityLayout';
import { type CityConfig, getCellSize } from '../world/config';
import { computeCellStreetProps, computeParkFurnishings, computeParkLayout, STREET_ELEVATION } from '../world/streetscape';
import { shouldKeepSleepingParkedCarCollider } from '../world/parkedCarVisualContract';
import {
  PARKED_CAR_BODY_CENTER_Y,
  PLAYER_BODY_COM_LOCAL,
  PLAYER_WHEEL_POSITIONS,
  PLAYER_WHEEL_RADIUS,
  PLAYER_WHEEL_WIDTH,
} from '../vehicle/playerCarSpec';
import {
  PEDESTRIAN_RAGDOLL_BODY_INDEX,
  PEDESTRIAN_RAGDOLL_CONTRACT,
} from '../characters/pedestrianRagdoll';
import type {
  PedestrianImpactData,
  PedestrianVehicleBox,
} from '../characters/pedestrianSimulation';

export const LAYER_NON_MOVING = 0;
export const LAYER_MOVING = 1;
const NUM_OBJECT_LAYERS = 2;

export const FIXED_DT = 1 / 120;
export const MAX_FRAME_DT = 0.08;
export const MAX_SUBSTEPS = 10;

/**
 * Pure fixed-step accumulator helper guaranteeing 1.00× real-time parity across 20/30/60/120+ FPS
 * while clamping stalled-tab spikes at `MAX_FRAME_DT`.
 */
export function computeAccumulatorSteps(
  accumulator: number,
  rawDt: number,
): { steps: number; nextAccumulator: number; clampedDt: number } {
  const clampedDt = Math.min(MAX_FRAME_DT, Math.max(0, rawDt));
  let acc = accumulator + clampedDt;
  let steps = 0;
  while (acc >= FIXED_DT && steps < MAX_SUBSTEPS) {
    acc -= FIXED_DT;
    steps += 1;
  }
  if (steps === MAX_SUBSTEPS && acc >= FIXED_DT) {
    acc = acc % FIXED_DT;
  }
  return { steps, nextAccumulator: acc, clampedDt };
}

const BMW_MASS = 1680; // kg (G82 M4 RWD baseline)
const BMW_BASE_TORQUE = 600; // Nm plateau (3.0L I6 twin-turbo)
const BMW_GEAR_RATIOS = [4.25, 2.75, 1.98, 1.55, 1.24, 1.0, 0.82, 0.64];
const BMW_REVERSE_RATIO = -2.1; // Crisp ~39 km/h reverse
const BMW_DIFF_RATIO = 3.15;
// Reconciled 1:1 with the staged hero GLB wheel anchors (see src/vehicle/playerCarSpec.ts).
const WHEEL_RADIUS = PLAYER_WHEEL_RADIUS;
const WHEEL_WIDTH = PLAYER_WHEEL_WIDTH;
const WHEEL_POSITIONS = PLAYER_WHEEL_POSITIONS;
// Front-biased anti-roll bars transfer cornering roll load to the front axle for a planted rear.
const FRONT_ARB_BASE_STIFFNESS = 2700;
const REAR_ARB_BASE_STIFFNESS = 1800;

export interface WheelSkidTelemetry {
  hasContact: boolean;
  isRear: boolean;
  skidIntensity: number;     // 0..1 unified (includes stationary burnouts)
  contactSlipSpeed: number;  // m/s
  wheelLoad: number;         // 0..2 normalized normal load
  angularVelocity: number;   // rad/s live Jolt wheel angular velocity
  steerAngle: number;        // rad live Jolt wheel steer angle
  suspensionLength: number;  // m live Jolt suspension length
  isLocked: boolean;
  isSpinning: boolean;
  contactX: number;
  contactY: number;
  contactZ: number;
}

export interface DriveTelemetry {
  speedKmh: number;
  gear: number;
  rpm: number;
  slipAngleDeg: number;
  physicsStepMs: number;
  activeChunks: number;
  activeColliders: number;
  isBraking: boolean;
  isReversing: boolean;
  throttle: number;
  load: number;
  boost: number;
  shiftCut: number;
  shiftBark: number;
  brakePressure: number;
  handbrake: number;
  absActive: boolean;
  slipLat: number;
  slipLong: number;
  skidIntensityPeak: number;
  contactSlipSpeedPeak: number;
  wheelLoad: number;
  bumpImpulse: number;
  hornActive: boolean;
  canyonFactor: number;
  simSpeedRatio: number;
  steerRaw: number;
  steerFilteredDeg: number;
  steerMaxLockDeg: number;
  steerDevice: SteeringInputDevice;
  joltSimulationMs: number;
  groundRecenterMs: number;
  groundRecentered: boolean;
}

export interface DriveInput {
  throttle: number;  // 0..1
  brake: number;     // 0..1
  steer: number;     // -1 (left) .. +1 (right)
  handbrake: number; // 0..1
  reverse: boolean;
  steerDevice?: SteeringInputDevice;
}

export type ColliderCategory = 'building' | 'curb' | 'pole' | 'parkedCar';

export interface ColliderCategoryCounts {
  buildings: number;
  curbs: number;
  poles: number;
  parkedCars: number;
  total: number;
}

export interface ColliderAuditReport {
  counts: ColliderCategoryCounts;
  playerVisualSize: [number, number, number];
  playerPhysicsSize: [number, number, number];
  playerComOffset: [number, number, number];
  collisionLayerOk: boolean;
  lastImpact: {
    category: string;
    point: [number, number, number];
    impulse: number;
  } | null;
}

export type BreakablePropKind =
  | 'lampPost'
  | 'hydrant'
  | 'trafficSignal'
  | 'trashBin'
  | 'parkBench'
  | 'parkLamp';

export const BREAKABLE_PROP_KINDS: readonly BreakablePropKind[] = [
  'lampPost',
  'hydrant',
  'trafficSignal',
  'trashBin',
  'parkBench',
  'parkLamp',
];

export interface BreakablePropPhysicsSpec {
  mass: number;
  poolCap: number;
  speedThresholdMult: number;
  bleed: number;
  friction: number;
  restitution: number;
  linearDamping: number;
  angularDamping: number;
  launchScale: number;
  liftMin: number;
  liftSpeedScale: number;
  spinScale: number;
}

export const BREAKABLE_PROP_SPECS: Record<BreakablePropKind, BreakablePropPhysicsSpec> = {
  lampPost: {
    mass: 110,
    poolCap: 16,
    speedThresholdMult: 1.0,
    bleed: 0.16,
    friction: 0.55,
    restitution: 0.25,
    linearDamping: 0.22,
    angularDamping: 0.28,
    launchScale: 0.85,
    liftMin: 1.8,
    liftSpeedScale: 0.22,
    spinScale: 0.38,
  },
  hydrant: {
    mass: 70,
    poolCap: 12,
    speedThresholdMult: 1.0,
    bleed: 0.22,
    friction: 0.60,
    restitution: 0.20,
    linearDamping: 0.22,
    angularDamping: 0.28,
    launchScale: 1.05,
    liftMin: 1.8,
    liftSpeedScale: 0.34,
    spinScale: 0.65,
  },
  trafficSignal: {
    mass: 160,
    poolCap: 12,
    speedThresholdMult: 1.25,
    bleed: 0.20,
    friction: 0.58,
    restitution: 0.18,
    linearDamping: 0.24,
    angularDamping: 0.30,
    launchScale: 0.72,
    liftMin: 1.4,
    liftSpeedScale: 0.18,
    spinScale: 0.32,
  },
  trashBin: {
    mass: 22,
    poolCap: 24,
    speedThresholdMult: 0.65,
    bleed: 0.06,
    friction: 0.50,
    restitution: 0.32,
    linearDamping: 0.18,
    angularDamping: 0.22,
    launchScale: 1.25,
    liftMin: 2.2,
    liftSpeedScale: 0.42,
    spinScale: 0.90,
  },
  parkBench: {
    mass: 48,
    poolCap: 16,
    speedThresholdMult: 0.75,
    bleed: 0.10,
    friction: 0.62,
    restitution: 0.16,
    linearDamping: 0.24,
    angularDamping: 0.28,
    launchScale: 1.0,
    liftMin: 1.6,
    liftSpeedScale: 0.28,
    spinScale: 0.55,
  },
  parkLamp: {
    mass: 65,
    poolCap: 16,
    speedThresholdMult: 0.85,
    bleed: 0.12,
    friction: 0.55,
    restitution: 0.24,
    linearDamping: 0.22,
    angularDamping: 0.26,
    launchScale: 0.95,
    liftMin: 1.7,
    liftSpeedScale: 0.25,
    spinScale: 0.45,
  },
};

export interface ImpactEvent {
  kind: 'parkedCar' | BreakablePropKind | 'static' | 'ground';
  intensity: number; // 0..1
  localX: number;
  localY: number;
  localZ: number;
  inwardX: number;
  inwardY: number;
  inwardZ: number;
  closingSpeedKmh: number;
  /** Target vehicle for damage routing; omitted means the player car (backwards-compatible). */
  target?: 'player' | 'parkedCar';
  targetPropUid?: string;
}

/**
 * Pure omni-directional contact normal & closing-speed math (handles both `body1` and `body2` ordering
 * and includes rotational surface velocity `v + cross(w, r)` at the contact point).
 * Jolt's `GetWorldSpaceNormal()` points `body1 -> body2`, so inward into the car is `-n` if car is body1, else `+n`.
 */
export function computeOmniDirectionalImpact(params: {
  carIsBody1: boolean;
  worldNormalX: number;
  worldNormalY: number;
  worldNormalZ: number;
  contactX: number;
  contactY: number;
  contactZ: number;
  carPosX: number;
  carPosY: number;
  carPosZ: number;
  carQuatX: number;
  carQuatY: number;
  carQuatZ: number;
  carQuatW: number;
  carLinVelX: number;
  carLinVelY: number;
  carLinVelZ: number;
  carAngVelX: number;
  carAngVelY: number;
  carAngVelZ: number;
  otherPosX: number;
  otherPosY: number;
  otherPosZ: number;
  otherLinVelX: number;
  otherLinVelY: number;
  otherLinVelZ: number;
  otherAngVelX: number;
  otherAngVelY: number;
  otherAngVelZ: number;
}): {
  localX: number;
  localY: number;
  localZ: number;
  inwardX: number;
  inwardY: number;
  inwardZ: number;
  closingSpeedKmh: number;
} {
  const sign = params.carIsBody1 ? -1 : 1;
  let nX = params.worldNormalX * sign;
  let nY = params.worldNormalY * sign;
  let nZ = params.worldNormalZ * sign;
  const nLen = Math.hypot(nX, nY, nZ);
  if (nLen > 1e-6) {
    nX /= nLen;
    nY /= nLen;
    nZ /= nLen;
  } else {
    nX = 0;
    nY = 0;
    nZ = -1;
  }

  // Relative vectors from each body's origin to contact point
  const rCarX = params.contactX - params.carPosX;
  const rCarY = params.contactY - params.carPosY;
  const rCarZ = params.contactZ - params.carPosZ;

  const rOthX = params.contactX - params.otherPosX;
  const rOthY = params.contactY - params.otherPosY;
  const rOthZ = params.contactZ - params.otherPosZ;

  // Surface velocities: v + cross(w, r)
  const vCarX = params.carLinVelX + (params.carAngVelY * rCarZ - params.carAngVelZ * rCarY);
  const vCarY = params.carLinVelY + (params.carAngVelZ * rCarX - params.carAngVelX * rCarZ);
  const vCarZ = params.carLinVelZ + (params.carAngVelX * rCarY - params.carAngVelY * rCarX);

  const vOthX = params.otherLinVelX + (params.otherAngVelY * rOthZ - params.otherAngVelZ * rOthY);
  const vOthY = params.otherLinVelY + (params.otherAngVelZ * rOthX - params.otherAngVelX * rOthZ);
  const vOthZ = params.otherLinVelZ + (params.otherAngVelX * rOthY - params.otherAngVelY * rOthX);

  const relX = vOthX - vCarX;
  const relY = vOthY - vCarY;
  const relZ = vOthZ - vCarZ;

  const normalClosing = Math.max(0, relX * nX + relY * nY + relZ * nZ);
  const tanX = relX - normalClosing * nX;
  const tanY = relY - normalClosing * nY;
  const tanZ = relZ - normalClosing * nZ;
  const tangentSpeed = Math.hypot(tanX, tanY, tanZ);
  const closingSpeedMs = normalClosing + tangentSpeed * 0.16;

  // Inverse quaternion rotate (conjugate of unit quat) into visual car-local space
  const qx = -params.carQuatX;
  const qy = -params.carQuatY;
  const qz = -params.carQuatZ;
  const qw = params.carQuatW;

  const rotVec = (vx: number, vy: number, vz: number): [number, number, number] => {
    const ix = qw * vx + qy * vz - qz * vy;
    const iy = qw * vy + qz * vx - qx * vz;
    const iz = qw * vz + qx * vy - qy * vx;
    const iw = -qx * vx - qy * vy - qz * vz;
    return [
      ix * qw + iw * -qx + iy * -qz - iz * -qy,
      iy * qw + iw * -qy + iz * -qx - ix * -qz,
      iz * qw + iw * -qz + ix * -qy - iy * -qx,
    ];
  };

  const [localX, localY, localZ] = rotVec(rCarX, rCarY, rCarZ);
  const [inwardX, inwardY, inwardZ] = rotVec(nX, nY, nZ);

  return {
    localX,
    localY,
    localZ,
    inwardX,
    inwardY,
    inwardZ,
    closingSpeedKmh: closingSpeedMs * 3.6,
  };
}

export interface DynamicPropRecord {
  id: JoltNS.BodyID;
  propUid: string;
  kind: BreakablePropKind;
  colorHex?: number;
  radius: number;
  halfH: number;
  baseOffsetY: number;
}

export interface DynamicParkedCarRecord {
  id: JoltNS.BodyID;
  chunkKey: string;
  propUid: string;
  colorHex: number;
  moved: boolean;
  lastX: number;
  lastY: number;
  lastZ: number;
  lastFaceHitMs: number[];
}

export interface DetachedPartBodyRecord {
  id: JoltNS.BodyID;
  ownerKind: 'player' | 'parkedCar';
  ownerPropUid: string;
  partId: string;
  halfExtents: [number, number, number];
}

interface BreakableStaticMeta {
  bodyId: JoltNS.BodyID;
  chunkKey: string;
  propKey: string;
  kind: BreakablePropKind;
  shapeKind: 'cylinder' | 'box';
  x: number;
  y: number;
  z: number;
  radius: number;
  halfH: number;
  hx?: number;
  hy?: number;
  hz?: number;
  rotY: number;
}

export interface LiveBodyRecord {
  id: JoltNS.BodyID;
  category: ColliderCategory;
  kind: 'box' | 'cylinder';
  hx: number;
  hy: number;
  hz: number;
}

interface JoltRagdollInstance {
  pedId: number;
  groupId: number;
  bodyIds: JoltNS.BodyID[];
  constraints: JoltNS.Constraint[];
  groupFilter: JoltNS.GroupFilterTable;
  shapes: JoltNS.Shape[];
}

interface RagdollBreakRequest {
  meta: BreakableStaticMeta;
  speedMs: number;
  vx: number;
  vy: number;
  vz: number;
}

interface ChunkColliderRecord {
  key: string;
  bodyIds: JoltNS.BodyID[];
  bodies: LiveBodyRecord[];
  parkedCarCandidates: ParkedCarColliderCandidate[];
}

interface ParkedCarColliderCandidate {
  x: number;
  y: number;
  z: number;
  rotY: number;
  colorHex: number;
  propUid: string;
}

/**
 * 16-vertex tapered coupe ConvexHull vertices in Jolt body-local space, reconciled
 * 1:1 with `public/assets/cars/sports_coupe_hero.glb` bounds (`min y 0.14m`, `max y 1.439m`,
 * `z ±2.31m`, `width 1.86m`) and the `-0.833m` visual mesh offset inside `carGroup`.
 */
const PLAYER_HULL_VERTICES: ReadonlyArray<[number, number, number]> = [
  // Lower floor / skid clearance (y_visual = 0.17 -> -0.663 body-local), widened to enclose the
  // +0.5 tyre-width stance (tyre outer faces at ±1.03m) so body impacts register before wheel casts.
  [-1.00, -0.663, -1.68], [ 1.00, -0.663, -1.68],
  [-1.00, -0.663,  1.68], [ 1.00, -0.663,  1.68],
  // Tapered nose & rear overhang lower corners (y_visual = 0.30 -> -0.533)
  [-0.82, -0.533,  2.30], [ 0.82, -0.533,  2.30],
  [-0.84, -0.533, -2.30], [ 0.84, -0.533, -2.30],
  // Beltline / widened fender envelope (y_visual = 0.88 -> +0.047)
  [-1.06,  0.047, -1.85], [ 1.06,  0.047, -1.85],
  [-1.04,  0.047,  1.90], [ 1.04,  0.047,  1.90],
  // Tapered greenhouse roof (y_visual = 1.44 -> +0.607)
  [-0.68,  0.607, -0.82], [ 0.68,  0.607, -0.82],
  [-0.68,  0.607,  0.40], [ 0.68,  0.607,  0.40],
];
const PLAYER_HULL_MIN: [number, number, number] = [-1.06, -0.663, -2.30];
const PLAYER_HULL_MAX: [number, number, number] = [1.06, 0.607, 2.30];
const PLAYER_HULL_SIZE: [number, number, number] = [
  PLAYER_HULL_MAX[0] - PLAYER_HULL_MIN[0],
  PLAYER_HULL_MAX[1] - PLAYER_HULL_MIN[1],
  PLAYER_HULL_MAX[2] - PLAYER_HULL_MIN[2],
];
const PLAYER_HULL_CENTER_Y = (PLAYER_HULL_MIN[1] + PLAYER_HULL_MAX[1]) * 0.5;

const CATEGORY_COLORS: Record<ColliderCategory, number> = {
  curb: 0x06b6d4,      // Cyan
  pole: 0xfacc15,      // Yellow
  building: 0x3b82f6,  // Blue
  parkedCar: 0xd946ef, // Magenta
};

export class JoltPhysicsWorld {
  private readonly Jolt: typeof JoltNS;
  private readonly joltInterface: JoltNS.JoltInterface;
  private readonly physicsSystem: JoltNS.PhysicsSystem;
  private readonly bodyInterface: JoltNS.BodyInterface;
  private readonly config: CityConfig;
  private readonly hasParkedCarVisual: (propUid: string) => boolean;
  private readonly cellSize: number;

  // Vehicle & constraint
  private readonly carBody: JoltNS.Body;
  private readonly carBodyId: JoltNS.BodyID;
  private readonly vehicleConstraint: JoltNS.VehicleConstraint;
  private readonly vehicleStepListener: JoltNS.VehicleConstraintStepListener;
  private readonly controller: JoltNS.WheeledVehicleController;
  private readonly tireCallbacks: JoltNS.WheeledVehicleControllerCallbacksJS;
  private readonly contactListener: JoltNS.ContactListenerJS;
  private readonly collisionTester: JoltNS.VehicleCollisionTesterCastCylinder;
  private currentHandbrake = 0;
  private b2dTimer = 0;
  private activeYawDamping = 0;
  private activeCounterSteer = 0;
  private activeMaxSteerAngleDeg = 36;
  private readonly steeringFilter = new SteeringFilter();
  private readonly steeringTuning: SteeringFilterTuning = {
    steerGamma: 1.85,
    speedSensitivity: 0.82,
    casterAssist: 0.35,
    turnInSpeed: 3.8,
    returnMultiplier: 2.3,
    rackAccel: 24,
  };
  private activeAeroDownforce = 0;
  private activeB2dEnabled = false;
  private activeHandbrakeTorque = 5400;

  // Dynamic parked cars, breakaway props & post-step contact queue (NEVER mutate inside OnContactAdded!)
  private readonly breakableByBodyIdx = new Map<number, BreakableStaticMeta>();
  private readonly parkedCarByBodyIdx = new Map<number, DynamicParkedCarRecord>();
  readonly brokenPropIds = new Set<string>();
  readonly dynamicParkedCars: DynamicParkedCarRecord[] = [];
  private readonly parkedCarByUid = new Map<string, DynamicParkedCarRecord>();
  readonly detachedPartBodies: DetachedPartBodyRecord[] = [];
  readonly brokenPropsByKind: Record<BreakablePropKind, DynamicPropRecord[]> = {
    lampPost: [],
    hydrant: [],
    trafficSignal: [],
    trashBin: [],
    parkBench: [],
    parkLamp: [],
  };
  readonly brokenLamps: DynamicPropRecord[];
  readonly brokenHydrants: DynamicPropRecord[];
  private readonly breakQueue: BreakableStaticMeta[] = [];
  private readonly ragdollBreakQueue: RagdollBreakRequest[] = [];
  private readonly ragdolls = new Map<number, JoltRagdollInstance>();
  private readonly ragdollOrder: number[] = [];
  private readonly ragdollBodyIdx = new Map<number, number>();
  private nextRagdollGroupId = 100;
  private readonly impactEvents: ImpactEvent[] = [];
  private readonly preStepVel = new THREE.Vector3();
  private readonly preStepAngVel = new THREE.Vector3();
  awakeParkedCarCount = 0;
  private readonly wheelRight: JoltNS.Vec3;
  private readonly wheelUp: JoltNS.Vec3;

  // Pre-allocated scratch math objects (zero per-frame allocations)
  private readonly scratchRVec: JoltNS.RVec3;
  private readonly scratchVec: JoltNS.Vec3;
  private readonly scratchQuat: JoltNS.Quat;
  private readonly prevPos = new THREE.Vector3();
  private readonly currPos = new THREE.Vector3();
  private readonly prevQuat = new THREE.Quaternion();
  private readonly currQuat = new THREE.Quaternion();
  private readonly tmpVel = new THREE.Vector3();
  private readonly tmpFwd = new THREE.Vector3();
  private readonly tmpRight = new THREE.Vector3();
  private readonly tmpMat4 = new THREE.Matrix4();
  private readonly dbgVec = new THREE.Vector3();
  private readonly dbgOriginVec = new THREE.Vector3();
  private readonly dbgQuat = new THREE.Quaternion();
  private readonly wheelLocalPos = [
    new THREE.Vector3(),
    new THREE.Vector3(),
    new THREE.Vector3(),
    new THREE.Vector3(),
  ];
  private readonly wheelLocalQuat = [
    new THREE.Quaternion(),
    new THREE.Quaternion(),
    new THREE.Quaternion(),
    new THREE.Quaternion(),
  ];

  // Ground + sliding 3x3 chunk collider state (time-sliced to avoid intersection spikes)
  private readonly groundBodyId: JoltNS.BodyID;
  private groundCenterX = 0;
  private groundCenterZ = 0;
  private readonly chunks = new Map<string, ChunkColliderRecord>();
  private readonly pendingAddKeys: string[] = [];
  private readonly pendingRemoveKeys: string[] = [];
  private readonly pendingRemoveBodies: JoltNS.BodyID[] = [];
  private readonly shapeCache = new Map<string, JoltNS.Shape>();
  lastStreamMs = 0;
  private lastCenterKey = '';
  private lastCanyonFactor = 0.65;
  private lastGear = 1;
  private shiftCutTimer = 0;
  private shiftBarkTimer = 0;
  private boostState = 0;
  private prevSuspLen = [0.18, 0.18, 0.18, 0.18];
  private spawnPos = new THREE.Vector3(19, 0.80, 32);
  private spawnYaw = Math.PI; // Facing down -Z avenue
  private accumulator = 0;
  private disposed = false;

  // Cached telemetry (updated in place)
  readonly categoryCounts: ColliderCategoryCounts = {
    buildings: 0,
    curbs: 0,
    poles: 0,
    parkedCars: 0,
    total: 0,
  };
  lastImpact: ColliderAuditReport['lastImpact'] = null;
  private lastCarSpeedMs = 0;

  readonly wheelSkid: [WheelSkidTelemetry, WheelSkidTelemetry, WheelSkidTelemetry, WheelSkidTelemetry] = [
    { hasContact: false, isRear: false, skidIntensity: 0, contactSlipSpeed: 0, wheelLoad: 0, angularVelocity: 0, steerAngle: 0, suspensionLength: 0.18, isLocked: false, isSpinning: false, contactX: 0, contactY: 0, contactZ: 0 },
    { hasContact: false, isRear: false, skidIntensity: 0, contactSlipSpeed: 0, wheelLoad: 0, angularVelocity: 0, steerAngle: 0, suspensionLength: 0.18, isLocked: false, isSpinning: false, contactX: 0, contactY: 0, contactZ: 0 },
    { hasContact: false, isRear: true, skidIntensity: 0, contactSlipSpeed: 0, wheelLoad: 0, angularVelocity: 0, steerAngle: 0, suspensionLength: 0.18, isLocked: false, isSpinning: false, contactX: 0, contactY: 0, contactZ: 0 },
    { hasContact: false, isRear: true, skidIntensity: 0, contactSlipSpeed: 0, wheelLoad: 0, angularVelocity: 0, steerAngle: 0, suspensionLength: 0.18, isLocked: false, isSpinning: false, contactX: 0, contactY: 0, contactZ: 0 },
  ];

  readonly telemetry: DriveTelemetry = {
    speedKmh: 0,
    gear: 1,
    rpm: 900,
    slipAngleDeg: 0,
    physicsStepMs: 0,
    activeChunks: 0,
    activeColliders: 0,
    isBraking: false,
    isReversing: false,
    throttle: 0,
    load: 0,
    boost: 0,
    shiftCut: 0,
    shiftBark: 0,
    brakePressure: 0,
    handbrake: 0,
    absActive: false,
    slipLat: 0,
    slipLong: 0,
    skidIntensityPeak: 0,
    contactSlipSpeedPeak: 0,
    wheelLoad: 0.7,
    bumpImpulse: 0,
    hornActive: false,
    canyonFactor: 0.65,
    simSpeedRatio: 1.0,
    steerRaw: 0,
    steerFilteredDeg: 0,
    steerMaxLockDeg: 36,
    steerDevice: 'keyboard',
    joltSimulationMs: 0,
    groundRecenterMs: 0,
    groundRecentered: false,
  };

  // Hooks reserved for future Jolt XPBD soft bodies & contact-impulse car deformation.
  onContactImpulse?: (impulseNs: number, worldPos: THREE.Vector3) => void;

  private debugDirty = true;

  static async create(
    config: CityConfig,
    hasParkedCarVisual: (propUid: string) => boolean = () => true,
  ): Promise<JoltPhysicsWorld> {
    const Jolt = await initJolt();
    return new JoltPhysicsWorld(Jolt, config, hasParkedCarVisual);
  }

  private constructor(Jolt: typeof JoltNS, config: CityConfig, hasParkedCarVisual: (propUid: string) => boolean) {
    this.Jolt = Jolt;
    this.config = config;
    this.hasParkedCarVisual = hasParkedCarVisual;
    this.cellSize = getCellSize(config);
    this.brokenLamps = this.brokenPropsByKind.lampPost;
    this.brokenHydrants = this.brokenPropsByKind.hydrant;

    // 1. Setup Jolt object & broad-phase layers (NON_MOVING static city vs MOVING vehicles).
    const settings = new Jolt.JoltSettings();
    const objectFilter = new Jolt.ObjectLayerPairFilterTable(NUM_OBJECT_LAYERS);
    objectFilter.EnableCollision(LAYER_NON_MOVING, LAYER_MOVING);
    objectFilter.EnableCollision(LAYER_MOVING, LAYER_MOVING);

    const bpInterface = new Jolt.BroadPhaseLayerInterfaceTable(NUM_OBJECT_LAYERS, 2);
    bpInterface.MapObjectToBroadPhaseLayer(LAYER_NON_MOVING, new Jolt.BroadPhaseLayer(0));
    bpInterface.MapObjectToBroadPhaseLayer(LAYER_MOVING, new Jolt.BroadPhaseLayer(1));

    settings.mObjectLayerPairFilter = objectFilter;
    settings.mBroadPhaseLayerInterface = bpInterface;
    settings.mObjectVsBroadPhaseLayerFilter = new Jolt.ObjectVsBroadPhaseLayerFilterTable(
      settings.mBroadPhaseLayerInterface,
      2,
      settings.mObjectLayerPairFilter,
      NUM_OBJECT_LAYERS,
    );
    settings.mMaxBodies = 4096;
    settings.mMaxBodyPairs = 4096;
    settings.mMaxContactConstraints = 2048;

    this.joltInterface = new Jolt.JoltInterface(settings);
    Jolt.destroy(settings);

    this.physicsSystem = this.joltInterface.GetPhysicsSystem();
    this.bodyInterface = this.physicsSystem.GetBodyInterface();
    this.physicsSystem.SetGravity(new Jolt.Vec3(0, -9.81, 0));

    // Reusable scratch math objects.
    this.scratchRVec = new Jolt.RVec3(0, 0, 0);
    this.scratchVec = new Jolt.Vec3(0, 0, 0);
    this.scratchQuat = new Jolt.Quat(0, 0, 0, 1);
    this.wheelRight = new Jolt.Vec3(1, 0, 0);
    this.wheelUp = new Jolt.Vec3(0, 1, 0);

    // 2. Re-centering roadbed ground slab (2km x 2km, 2m thick, top flush at y = 0.0m).
    // Shifts horizontally with the car every >250m so driving at ANY distance stays grounded
    // with crisp broad-phase precision (zero finite-world edge drop-offs!).
    const groundShape = new Jolt.BoxShape(new Jolt.Vec3(1000, 1.0, 1000));
    const groundSettings = new Jolt.BodyCreationSettings(
      groundShape,
      new Jolt.RVec3(0, -1.0, 0),
      new Jolt.Quat(0, 0, 0, 1),
      Jolt.EMotionType_Static,
      LAYER_NON_MOVING,
    );
    groundSettings.mFriction = 1.0;
    groundSettings.mRestitution = 0.0;
    const groundBody = this.bodyInterface.CreateBody(groundSettings);
    this.groundBodyId = groundBody.GetID();
    this.bodyInterface.AddBody(this.groundBodyId, Jolt.EActivation_DontActivate);
    Jolt.destroy(groundSettings);

    // 3. Build tight 16-vertex tapered coupe ConvexHullShape matching the hero GLB silhouette.
    const hullSettings = new Jolt.ConvexHullShapeSettings();
    const pts = hullSettings.mPoints;
    pts.clear();
    for (const [vx, vy, vz] of PLAYER_HULL_VERTICES) {
      pts.push_back(new Jolt.Vec3(vx, vy, vz));
    }
    hullSettings.mMaxConvexRadius = 0.04;
    const comShapeSettings = new Jolt.OffsetCenterOfMassShapeSettings(
      // Subtle forward CoM (+Z 0.055m on 2.76m wheelbase) gives ~52:48 F/R weight distribution.
      new Jolt.Vec3(PLAYER_BODY_COM_LOCAL[0], PLAYER_BODY_COM_LOCAL[1], PLAYER_BODY_COM_LOCAL[2]),
      hullSettings,
    );
    const carShapeResult = comShapeSettings.Create();
    const carShape = carShapeResult.Get();

    const spawnQuat = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), this.spawnYaw);
    const carSettings = new Jolt.BodyCreationSettings(
      carShape,
      new Jolt.RVec3(this.spawnPos.x, this.spawnPos.y, this.spawnPos.z),
      new Jolt.Quat(spawnQuat.x, spawnQuat.y, spawnQuat.z, spawnQuat.w),
      Jolt.EMotionType_Dynamic,
      LAYER_MOVING,
    );
    carSettings.mOverrideMassProperties = Jolt.EOverrideMassProperties_CalculateInertia;
    carSettings.mMassPropertiesOverride.mMass = BMW_MASS;
    carSettings.mMotionQuality = Jolt.EMotionQuality_LinearCast; // CCD against thin poles at 200+ km/h
    carSettings.mFriction = 0.08; // Low-friction flank scrapes slide cleanly instead of snagging
    carSettings.mRestitution = 0.05;
    carSettings.mLinearDamping = 0.04;
    carSettings.mAngularDamping = 0.12;
    this.carBody = this.bodyInterface.CreateBody(carSettings);
    this.carBodyId = this.carBody.GetID();
    this.bodyInterface.AddBody(this.carBodyId, Jolt.EActivation_Activate);
    Jolt.destroy(carSettings);
    // Destroy shape settings only AFTER CreateBody takes ownership of the Shape ref.
    Jolt.destroy(comShapeSettings);

    // 4. Configure Jolt VehicleConstraint + WheeledVehicleControllerSettings (G82 M4 / M340i).
    const vehicleSettings = new Jolt.VehicleConstraintSettings();
    vehicleSettings.mUp = new Jolt.Vec3(0, 1, 0);
    vehicleSettings.mForward = new Jolt.Vec3(0, 0, 1);
    vehicleSettings.mMaxPitchRollAngle = THREE.MathUtils.degToRad(58);

    const controllerSettings = new Jolt.WheeledVehicleControllerSettings();
    const engine = controllerSettings.mEngine;
    engine.mMaxTorque = BMW_BASE_TORQUE * CITY_CONFIG.driving.engineTorqueScale;
    engine.mMinRPM = 900;
    engine.mMaxRPM = 7200;

    const transmission = controllerSettings.mTransmission;
    transmission.mMode = Jolt.ETransmissionMode_Auto;
    transmission.mSwitchTime = 0.12;
    transmission.mClutchStrength = 10.0;
    transmission.mShiftUpRPM = 6300;
    transmission.mShiftDownRPM = 2300;
    const gears = transmission.mGearRatios;
    gears.clear();
    for (const r of BMW_GEAR_RATIOS) gears.push_back(r);
    const revGears = transmission.mReverseGearRatios;
    revGears.clear();
    revGears.push_back(BMW_REVERSE_RATIO);

    // Authentic Rear-Wheel-Drive (RWD) with Active M LSD (limited-slip ratio 1.65):
    // Front wheels (0=FR, 1=FL) receive ZERO engine torque; rear wheels (2=RR, 3=RL) drive 100%.
    const diffs = controllerSettings.mDifferentials;
    diffs.clear();
    const rearDiff = new Jolt.VehicleDifferentialSettings();
    rearDiff.mLeftWheel = 3;   // RL (+X)
    rearDiff.mRightWheel = 2;  // RR (-X)
    rearDiff.mDifferentialRatio = BMW_DIFF_RATIO;
    rearDiff.mLimitedSlipRatio = 1.65;
    rearDiff.mEngineTorqueRatio = 1.0;
    diffs.push_back(rearDiff);

    // Wheels (cylinder-cast collision tester climbs beveled curbs smoothly without snagging).
    const wheelsArr = vehicleSettings.mWheels;
    wheelsArr.clear();
    for (let i = 0; i < 4; i++) {
      const [wx, wy, wz, steered] = WHEEL_POSITIONS[i];
      const w = new Jolt.WheelSettingsWV();
      w.mPosition = new Jolt.Vec3(wx, wy, wz);
      w.mSuspensionDirection = new Jolt.Vec3(0, -1, 0);
      w.mSteeringAxis = new Jolt.Vec3(0, 1, 0);
      w.mWheelUp = new Jolt.Vec3(0, 1, 0);
      w.mWheelForward = new Jolt.Vec3(0, 0, 1);
      w.mRadius = WHEEL_RADIUS;
      w.mWidth = WHEEL_WIDTH;
      w.mSuspensionMinLength = 0.22;
      w.mSuspensionMaxLength = 0.50;
      w.mSuspensionPreloadLength = 0.05;
      w.mSuspensionSpring.mFrequency = CITY_CONFIG.driving.suspensionFrequency;
      w.mSuspensionSpring.mDamping = CITY_CONFIG.driving.suspensionDamping;
      w.mMaxSteerAngle = steered ? THREE.MathUtils.degToRad(34) : 0;
      w.mMaxBrakeTorque = steered ? 3600 : 1700; // ~68/32 front-biased brakes
      w.mMaxHandBrakeTorque = steered ? 0 : 5400; // Rear-only strong handbrake lockup
      w.mInertia = 1.05;
      w.mAngularDamping = 0.14;
      wheelsArr.push_back(w);
    }

    // Front-biased anti-roll bars transfer roll load forward for a planted rear axle.
    const arbArr = vehicleSettings.mAntiRollBars;
    arbArr.clear();
    const frontArb = new Jolt.VehicleAntiRollBar();
    frontArb.mLeftWheel = 0;
    frontArb.mRightWheel = 1;
    frontArb.mStiffness = FRONT_ARB_BASE_STIFFNESS * CITY_CONFIG.driving.antiRollStiffness;
    arbArr.push_back(frontArb);
    const rearArb = new Jolt.VehicleAntiRollBar();
    rearArb.mLeftWheel = 2;
    rearArb.mRightWheel = 3;
    rearArb.mStiffness = REAR_ARB_BASE_STIFFNESS * CITY_CONFIG.driving.antiRollStiffness;
    arbArr.push_back(rearArb);

    vehicleSettings.mController = controllerSettings;
    this.vehicleConstraint = new Jolt.VehicleConstraint(this.carBody, vehicleSettings);
    this.collisionTester = new Jolt.VehicleCollisionTesterCastCylinder(LAYER_MOVING, 0.05);
    this.vehicleConstraint.SetVehicleCollisionTester(this.collisionTester);
    this.physicsSystem.AddConstraint(this.vehicleConstraint);
    this.vehicleStepListener = new Jolt.VehicleConstraintStepListener(this.vehicleConstraint);
    this.physicsSystem.AddStepListener(this.vehicleStepListener);
    this.controller = Jolt.castObject(
      this.vehicleConstraint.GetController(),
      Jolt.WheeledVehicleController,
    );

    // Combined-slip friction circle + handbrake rear lateral grip cap (M-Sport breakaway).
    this.tireCallbacks = new Jolt.WheeledVehicleControllerCallbacksJS();
    this.tireCallbacks.OnTireMaxImpulseCallback = (
      inWheelIndex,
      outResultPtr,
      inSuspensionImpulse,
      inLongitudinalFriction,
      inLateralFriction,
      inLongitudinalSlip,
    ) => {
      const cfg = CITY_CONFIG.driving;
      const outRes = Jolt.wrapPointer(outResultPtr, Jolt.TireMaxImpulseCallbackResult);
      const longSlipNorm = Math.min(1.0, Math.abs(inLongitudinalSlip));
      const k = cfg.combinedSlipCoupling;
      // Linear slip-coupling keeps gentle cornering planted (near-zero slip) while letting
      // deliberate wheelspin throttle-oversteer shed rear lateral grip progressively.
      let latScale = Math.sqrt(Math.max(0.08, 1.0 - k * longSlipNorm));
      const isRear = inWheelIndex === 2 || inWheelIndex === 3;
      if (isRear && this.currentHandbrake > 0.2) {
        latScale *= cfg.handbrakeRearGripMult;
      } else if (isRear && this.b2dTimer > 0) {
        // NFS Brake-to-Drift sweeping power-slide state
        latScale *= 0.52;
      }
      outRes.mLongitudinalImpulse = inLongitudinalFriction * inSuspensionImpulse;
      outRes.mLateralImpulse = inLateralFriction * inSuspensionImpulse * latScale;
    };
    this.tireCallbacks.SetWheeledVehicleController(this.controller);

    // ContactListenerJS: MUST implement all 4 virtuals in Emscripten!
    // Try/catch wrapped so no JS exception can ever cross the WASM trampoline.
    // NEVER call locking BodyInterface methods or store raw BodyID/Vec3 refs across Step().
    this.contactListener = new Jolt.ContactListenerJS();
    this.contactListener.OnContactValidate = () => Jolt.ValidateResult_AcceptAllContactsForThisBodyPair;
    this.contactListener.OnContactRemoved = () => {};
    const lastPlayerFaceHitMs = [0, 0, 0, 0, 0, 0];
    const playerIdx = this.carBodyId.GetIndex();

    // Shared contact -> damage-event extraction for the player car and dynamic parked cars.
    const processVehicleTarget = (
      targetKind: 'player' | 'parkedCar',
      targetRecord: DynamicParkedCarRecord | null,
      targetIsBody1: boolean,
      otherIdx: number,
      wnX: number, wnY: number, wnZ: number,
      cpX: number, cpY: number, cpZ: number,
      tPosX: number, tPosY: number, tPosZ: number,
      tRotX: number, tRotY: number, tRotZ: number, tRotW: number,
      tVelX: number, tVelY: number, tVelZ: number,
      tAngX: number, tAngY: number, tAngZ: number,
      oPosX: number, oPosY: number, oPosZ: number,
      oVelX: number, oVelY: number, oVelZ: number,
      oAngX: number, oAngY: number, oAngZ: number,
      isPersisted: boolean,
    ): void => {
      const imp = computeOmniDirectionalImpact({
        carIsBody1: targetIsBody1,
        worldNormalX: wnX,
        worldNormalY: wnY,
        worldNormalZ: wnZ,
        contactX: cpX,
        contactY: cpY,
        contactZ: cpZ,
        carPosX: tPosX,
        carPosY: tPosY,
        carPosZ: tPosZ,
        carQuatX: tRotX,
        carQuatY: tRotY,
        carQuatZ: tRotZ,
        carQuatW: tRotW,
        carLinVelX: tVelX,
        carLinVelY: tVelY,
        carLinVelZ: tVelZ,
        carAngVelX: tAngX,
        carAngVelY: tAngY,
        carAngVelZ: tAngZ,
        otherPosX: oPosX,
        otherPosY: oPosY,
        otherPosZ: oPosZ,
        otherLinVelX: oVelX,
        otherLinVelY: oVelY,
        otherLinVelZ: oVelZ,
        otherAngVelX: oAngX,
        otherAngVelY: oAngY,
        otherAngVelZ: oAngZ,
      });

      const isGround = otherIdx === this.groundBodyId.GetIndex();
      const isRoofHit = imp.localY > 0.15;
      const minSpdKmh = isGround && isRoofHit ? 8 : CITY_CONFIG.softBody.minImpactSpeedKmh;
      if (!Number.isFinite(imp.closingSpeedKmh) || imp.closingSpeedKmh < minSpdKmh) return;

      const ax = Math.abs(imp.inwardX);
      const ay = Math.abs(imp.inwardY);
      const az = Math.abs(imp.inwardZ);
      let faceIdx = 0;
      if (ay > ax && ay > az) faceIdx = imp.inwardY < 0 ? 4 : 5;
      else if (ax > az) faceIdx = imp.inwardX < 0 ? 2 : 3;
      else faceIdx = imp.inwardZ < 0 ? 0 : 1;

      const hitTimes = targetRecord ? targetRecord.lastFaceHitMs : lastPlayerFaceHitMs;
      const now = performance.now();
      const throttleMs = isPersisted ? 120 : 45;
      if (now - hitTimes[faceIdx] < throttleMs) return;
      hitTimes[faceIdx] = now;

      const otherIsVehicle = otherIdx === playerIdx || this.parkedCarByBodyIdx.has(otherIdx);
      const kind: ImpactEvent['kind'] = otherIsVehicle
        ? 'parkedCar'
        : isGround
          ? 'ground'
          : this.breakableByBodyIdx.has(otherIdx)
            ? this.breakableByBodyIdx.get(otherIdx)!.kind
            : 'static';

      if (this.impactEvents.length < 32) {
        const ev: ImpactEvent = {
          kind,
          intensity: Math.max(0.1, Math.min(1, imp.closingSpeedKmh / 100)),
          localX: imp.localX,
          localY: imp.localY,
          localZ: imp.localZ,
          inwardX: imp.inwardX,
          inwardY: imp.inwardY,
          inwardZ: imp.inwardZ,
          closingSpeedKmh: imp.closingSpeedKmh,
          target: targetKind,
        };
        if (targetKind === 'parkedCar' && targetRecord) ev.targetPropUid = targetRecord.propUid;
        this.impactEvents.push(ev);
      }
    };

    const handleCarContact = (
      inBody1Ptr: number,
      inBody2Ptr: number,
      inManifoldPtr: number,
      isPersisted: boolean,
    ) => {
      try {
        // CRITICAL: Emscripten `Jolt.wrapPointer(ptr, Jolt.Body)` returns a SINGLE cached wrapper!
        // Read ALL values from body1 into plain JS numbers BEFORE wrapping body2.
        const b1 = Jolt.wrapPointer(inBody1Ptr, Jolt.Body);
        const idx1 = b1.GetID().GetIndex();
        const b1Pos = b1.GetPosition();
        const b1PosX = b1Pos.GetX(), b1PosY = b1Pos.GetY(), b1PosZ = b1Pos.GetZ();
        const b1Rot = b1.GetRotation();
        const b1RotX = b1Rot.GetX(), b1RotY = b1Rot.GetY(), b1RotZ = b1Rot.GetZ(), b1RotW = b1Rot.GetW();
        const b1Vel = b1.GetLinearVelocity();
        const b1VelX = b1Vel.GetX(), b1VelY = b1Vel.GetY(), b1VelZ = b1Vel.GetZ();
        const b1Ang = b1.GetAngularVelocity();
        const b1AngX = b1Ang.GetX(), b1AngY = b1Ang.GetY(), b1AngZ = b1Ang.GetZ();

        const b2 = Jolt.wrapPointer(inBody2Ptr, Jolt.Body);
        const idx2 = b2.GetID().GetIndex();
        const parked1 = this.parkedCarByBodyIdx.get(idx1);
        const parked2 = this.parkedCarByBodyIdx.get(idx2);
        const ragdoll1 = this.ragdollBodyIdx.has(idx1);
        const ragdoll2 = this.ragdollBodyIdx.has(idx2);
        const body1IsVehicle = idx1 === playerIdx || !!parked1;
        const body2IsVehicle = idx2 === playerIdx || !!parked2;

        // Fast ragdoll bodies may break bins/hydrants through the existing breakable-prop system.
        if (!isPersisted && CITY_CONFIG.driving.breakablePropsEnabled && (ragdoll1 || ragdoll2)) {
          const otherIdx = ragdoll1 ? idx2 : idx1;
          const meta = this.breakableByBodyIdx.get(otherIdx);
          if (meta && this.ragdollBreakQueue.length < 16) {
            const rv = ragdoll1 ? b1.GetLinearVelocity() : b2.GetLinearVelocity();
            const rvx = rv.GetX(), rvy = rv.GetY(), rvz = rv.GetZ();
            const rSpeed = Math.hypot(rvx, rvy, rvz);
            const spec = BREAKABLE_PROP_SPECS[meta.kind];
            const minRagdollBreakMs = CITY_CONFIG.pedestrians.ragdollPropBreakSpeedMs * spec.speedThresholdMult;
            if (rSpeed >= minRagdollBreakMs) {
              this.ragdollBreakQueue.push({ meta, speedMs: rSpeed, vx: rvx, vy: rvy, vz: rvz });
            }
          }
        }

        if (!body1IsVehicle && !body2IsVehicle) return;

        const b2Pos = b2.GetPosition();
        const b2PosX = b2Pos.GetX(), b2PosY = b2Pos.GetY(), b2PosZ = b2Pos.GetZ();
        const b2Rot = b2.GetRotation();
        const b2RotX = b2Rot.GetX(), b2RotY = b2Rot.GetY(), b2RotZ = b2Rot.GetZ(), b2RotW = b2Rot.GetW();
        const b2Vel = b2.GetLinearVelocity();
        const b2VelX = b2Vel.GetX(), b2VelY = b2Vel.GetY(), b2VelZ = b2Vel.GetZ();
        const b2Ang = b2.GetAngularVelocity();
        const b2AngX = b2Ang.GetX(), b2AngY = b2Ang.GetY(), b2AngZ = b2Ang.GetZ();

        // Breakable props queue (only when player is involved, preserving prior behavior).
        if (!isPersisted && (idx1 === playerIdx || idx2 === playerIdx)) {
          const otherIdx = idx1 === playerIdx ? idx2 : idx1;
          const meta = this.breakableByBodyIdx.get(otherIdx);
          if (meta && CITY_CONFIG.driving.breakablePropsEnabled) {
            if (this.breakQueue.length < 24) this.breakQueue.push(meta);
          }
        }

        const manifold = Jolt.wrapPointer(inManifoldPtr, Jolt.ContactManifold);
        const wn = manifold.get_mWorldSpaceNormal();
        const cp = manifold.GetWorldSpaceContactPointOn1(0);
        const wnX = wn.GetX(), wnY = wn.GetY(), wnZ = wn.GetZ();
        const cpX = cp.GetX(), cpY = cp.GetY(), cpZ = cp.GetZ();

        if (body1IsVehicle) {
          processVehicleTarget(
            idx1 === playerIdx ? 'player' : 'parkedCar',
            parked1 ?? null,
            true,
            idx2,
            wnX, wnY, wnZ, cpX, cpY, cpZ,
            b1PosX, b1PosY, b1PosZ,
            b1RotX, b1RotY, b1RotZ, b1RotW,
            b1VelX, b1VelY, b1VelZ,
            b1AngX, b1AngY, b1AngZ,
            b2PosX, b2PosY, b2PosZ,
            b2VelX, b2VelY, b2VelZ,
            b2AngX, b2AngY, b2AngZ,
            isPersisted,
          );
        }
        if (body2IsVehicle) {
          processVehicleTarget(
            idx2 === playerIdx ? 'player' : 'parkedCar',
            parked2 ?? null,
            false,
            idx1,
            wnX, wnY, wnZ, cpX, cpY, cpZ,
            b2PosX, b2PosY, b2PosZ,
            b2RotX, b2RotY, b2RotZ, b2RotW,
            b2VelX, b2VelY, b2VelZ,
            b2AngX, b2AngY, b2AngZ,
            b1PosX, b1PosY, b1PosZ,
            b1VelX, b1VelY, b1VelZ,
            b1AngX, b1AngY, b1AngZ,
            isPersisted,
          );
        }
      } catch (err) {
        // Never allow JS exceptions to escape Emscripten WASM trampoline.
        console.error('[JoltContact] Error inside handleCarContact:', err);
      }
    };

    this.contactListener.OnContactAdded = (inBody1Ptr, inBody2Ptr, inManifoldPtr) => {
      handleCarContact(inBody1Ptr, inBody2Ptr, inManifoldPtr, false);
    };
    this.contactListener.OnContactPersisted = (inBody1Ptr, inBody2Ptr, inManifoldPtr) => {
      handleCarContact(inBody1Ptr, inBody2Ptr, inManifoldPtr, true);
    };
    this.physicsSystem.SetContactListener(this.contactListener);

    Jolt.destroy(vehicleSettings);

    this.prevPos.copy(this.spawnPos);
    this.currPos.copy(this.spawnPos);
    this.prevQuat.copy(spawnQuat);
    this.currQuat.copy(spawnQuat);

    this.syncLiveTuning();
    this.updateChunkColliders(this.spawnPos.x, this.spawnPos.z, true);
  }

  /** Applies live Debug Menu tunables & Multi-Game Handling Presets directly to the Jolt vehicle (zero rebuilds). */
  syncLiveTuning(): void {
    const cfg = CITY_CONFIG.driving;
    const preset = getHandlingPreset(cfg.handlingPreset);
    this.controller.GetEngine().mMaxTorque = BMW_BASE_TORQUE * cfg.engineTorqueScale;

    this.activeYawDamping = preset?.yawDamping ?? 0;
    this.activeCounterSteer = preset?.counterSteerAssist ?? 0;
    this.activeAeroDownforce = cfg.downforceScale ?? preset?.aeroDownforceScale ?? 0;
    this.activeB2dEnabled = preset?.brakeToDriftAssist ?? false;
    this.activeHandbrakeTorque = preset?.handbrakeTorque ?? 5400;
    this.activeMaxSteerAngleDeg = preset?.maxSteerDeg ?? 36;
    this.steeringTuning.steerGamma = cfg.steerGamma;
    this.steeringTuning.speedSensitivity = cfg.speedSensitivity;
    this.steeringTuning.casterAssist = cfg.casterAssist;
    this.steeringTuning.turnInSpeed = cfg.turnInSpeed;
    this.steeringTuning.returnMultiplier = cfg.returnMultiplier;
    this.steeringTuning.rackAccel = cfg.steeringRackAccel;

    const diffs = this.controller.GetDifferentials();
    if (diffs.size() > 0) {
      diffs.at(0).mLimitedSlipRatio = preset?.limitedSlipRatio ?? 1.65;
    }

    // Single source of truth for both presets and custom sliders:
    // applyHandlingPreset stores tireGripScale = frontGrip / 1.08 and
    // rearGripScale = rearGrip / tireGripScale, so effective grips recover exactly.
    const frontGrip = 1.12 * 1.08 * cfg.tireGripScale;
    const rearGrip = 1.12 * cfg.tireGripScale * cfg.rearGripScale;
    const maxSteerRad = THREE.MathUtils.degToRad(preset?.maxSteerDeg ?? 36);
    const brakeScale = preset?.brakeScale ?? 1.0;

    for (let i = 0; i < 4; i++) {
      const isRear = i === 2 || i === 3;
      const grip = isRear ? rearGrip : frontGrip;
      const freq = preset
        ? (isRear ? preset.suspensionFreqRear : preset.suspensionFreqFront)
        : cfg.suspensionFrequency;
      const ws = this.Jolt.castObject(this.vehicleConstraint.GetWheel(i).GetSettings(), this.Jolt.WheelSettingsWV);
      ws.mSuspensionSpring.mFrequency = freq;
      ws.mSuspensionSpring.mDamping = cfg.suspensionDamping;
      ws.mMaxSteerAngle = isRear ? 0 : maxSteerRad;
      // GTA V fBrakeBiasFront: split total brake torque across axles (0.66 front = stable threshold braking).
      const brakeTotal = 5600;
      const brakeBias = THREE.MathUtils.clamp(cfg.brakeBiasFront, 0.45, 0.85);
      ws.mMaxBrakeTorque = (isRear ? brakeTotal * (1 - brakeBias) : brakeTotal * brakeBias) * brakeScale;
      ws.mMaxHandBrakeTorque = isRear ? this.activeHandbrakeTorque : 0;
      // Longitudinal curve: progressive launch, power-oversteer stays possible on rear.
      const lf = ws.mLongitudinalFriction;
      lf.Clear();
      lf.AddPoint(0.0, 0.0);
      lf.AddPoint(0.07, isRear ? grip * 0.98 : grip * 1.04);
      lf.AddPoint(0.28, isRear ? grip * 0.84 : grip * 0.95);
      lf.AddPoint(1.0, isRear ? grip * 0.62 : grip * 0.84);
      // Lateral curve (GTA V fTractionCurveLateral): broader progressive peak around ~8-12° slip
      // instead of a snappy 7° spike, retaining cfg.lateralHighSlipGrip at high slip for controllable slides.
      const latPeak = THREE.MathUtils.clamp(cfg.lateralPeakSlipDeg, 5, 16);
      const highSlip = THREE.MathUtils.clamp(cfg.lateralHighSlipGrip, 0.55, 0.98);
      const lat = ws.mLateralFriction;
      lat.Clear();
      lat.AddPoint(0.0, 0.0);
      lat.AddPoint(latPeak * 0.45, grip * (isRear ? 0.96 : 0.98));
      lat.AddPoint(latPeak, grip * (isRear ? 1.00 : 1.04));
      lat.AddPoint(Math.min(30, latPeak * 1.75), grip * ((1.0 + highSlip) * 0.5));
      lat.AddPoint(30.0, grip * highSlip);
    }

    const arbs = this.vehicleConstraint.GetAntiRollBars();
    if (arbs.size() >= 2) {
      arbs.at(0).mStiffness = FRONT_ARB_BASE_STIFFNESS * cfg.antiRollStiffness;
      arbs.at(1).mStiffness = REAR_ARB_BASE_STIFFNESS * cfg.antiRollStiffness;
    }
  }

  /** Advances the car smoothly on a collision-free straight rail along `x = railCenterX` at `speedKmh`
   *  so 200+ km/h FPS/intersection audits never clip curbs or parked cars.
   *  Live 3×3 chunk collider streaming, wheel spin, and rendering remain 100% active. */
  advanceOnRail(railCenterX: number, speedKmh: number, dt: number): void {
    const vMs = speedKmh / 3.6;
    const clampedDt = Math.min(MAX_FRAME_DT, Math.max(0, dt));
    const nextZ = this.currPos.z + vMs * clampedDt;

    this.prevPos.copy(this.currPos);
    this.prevQuat.copy(this.currQuat);
    this.currPos.set(railCenterX, 0.74, nextZ);
    this.currQuat.set(0, 0, 0, 1);

    this.scratchRVec.Set(railCenterX, 0.74, nextZ);
    this.scratchQuat.Set(0, 0, 0, 1);
    this.bodyInterface.SetPositionAndRotation(
      this.carBodyId,
      this.scratchRVec,
      this.scratchQuat,
      this.Jolt.EActivation_Activate,
    );
    this.scratchVec.Set(0, 0, vMs);
    this.bodyInterface.SetLinearVelocity(this.carBodyId, this.scratchVec);
    this.scratchVec.Set(0, 0, 0);
    this.bodyInterface.SetAngularVelocity(this.carBodyId, this.scratchVec);

    // Keep live ground slab & time-sliced 3×3 chunk collider streaming 100% active!
    const omega = vMs / WHEEL_RADIUS;
    for (let i = 0; i < 4; i++) {
      this.wheelSkid[i].angularVelocity = omega;
      this.wheelSkid[i].steerAngle = 0;
      this.wheelSkid[i].suspensionLength = 0.36;
      this.wheelSkid[i].skidIntensity = 0;
      this.wheelSkid[i].hasContact = true;
    }
    this.telemetry.speedKmh = speedKmh;
    this.telemetry.gear = 7;
    this.telemetry.rpm = 5600;
    this.telemetry.slipAngleDeg = 0;
    this.telemetry.simSpeedRatio = 1.0;
    this.telemetry.throttle = 1.0;
    this.telemetry.load = 0.65;
    this.telemetry.boost = 0.55;
  }

  /** Clear rail velocity while keeping the final car pose for ordinary player control. */
  stopRailMotion(): void {
    this.scratchVec.Set(0, 0, 0);
    this.bodyInterface.SetLinearVelocity(this.carBodyId, this.scratchVec);
    this.bodyInterface.SetAngularVelocity(this.carBodyId, this.scratchVec);
    this.controller.SetDriverInput(0, 0, 0, 0);
    this.telemetry.speedKmh = 0;
    this.telemetry.rpm = 850;
    this.telemetry.gear = 1;
    this.telemetry.throttle = 0;
    this.telemetry.load = 0;
    this.telemetry.boost = 0;
  }

  /** Sets forward (+Z) cruise speed along a clean unobstructed avenue rail (`x = roadCenterX`, `yaw = 0`)
   *  while keeping live Jolt stepping, suspension, gravity, and chunk streaming active (200 km/h bench). */
  setForwardCruiseSpeed(speedKmh: number, railCenterX?: number): void {
    const v = this.carBody.GetLinearVelocity();
    const targetZ = speedKmh / 3.6;
    if (railCenterX !== undefined) {
      const p = this.carBody.GetPosition();
      // Gently snap lateral drift back to exact centerline with upright heading.
      this.scratchRVec.Set(railCenterX, p.GetY(), p.GetZ());
      this.scratchQuat.Set(0, 0, 0, 1);
      this.bodyInterface.SetPositionAndRotation(
        this.carBodyId,
        this.scratchRVec,
        this.scratchQuat,
        this.Jolt.EActivation_Activate,
      );
      this.currPos.set(railCenterX, p.GetY(), p.GetZ());
      this.currQuat.set(0, 0, 0, 1);
    }
    this.scratchVec.Set(0, v.GetY(), targetZ);
    this.bodyInterface.SetLinearVelocity(this.carBodyId, this.scratchVec);
    this.scratchVec.Set(0, 0, 0);
    this.bodyInterface.SetAngularVelocity(this.carBodyId, this.scratchVec);
    this.bodyInterface.ActivateBody(this.carBodyId);
  }

  /** Applies a scaled directional impact impulse to the player chassis in car-local space (zero allocs). */
  applyLocalImpulse(
    dirX: number,
    dirY: number,
    dirZ: number,
    speedKmh: number,
  ): void {
    this.tmpFwd.set(dirX, dirY, dirZ).applyQuaternion(this.currQuat);
    const impulseMag = Math.min(24000, BMW_MASS * (speedKmh / 3.6) * 0.28);
    this.scratchVec.Set(
      this.tmpFwd.x * impulseMag,
      this.tmpFwd.y * impulseMag + Math.abs(dirY) * 1800,
      this.tmpFwd.z * impulseMag,
    );
    this.bodyInterface.AddImpulse(this.carBodyId, this.scratchVec);
    this.bodyInterface.ActivateBody(this.carBodyId);
  }

  /** Re-centers the car on the nearest road lane (pass `laneOffsetX = 0` for exact centerline). */
  resetToNearestLane(
    worldX = this.currPos.x,
    worldZ = this.currPos.z,
    yaw = this.spawnYaw,
    laneOffsetX = 2.6,
  ): void {
    this.steeringFilter.reset();
    this.telemetry.steerFilteredDeg = 0;
    this.telemetry.steerRaw = 0;
    this.telemetry.steerMaxLockDeg = this.activeMaxSteerAngleDeg;
    this.telemetry.steerDevice = 'keyboard';
    const aveX = (Math.floor(worldX / this.cellSize) + 0.5) * this.cellSize;
    this.spawnPos.set(aveX + laneOffsetX, 0.80, worldZ);
    this.spawnYaw = yaw;
    const q = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), yaw);

    this.scratchRVec.Set(this.spawnPos.x, this.spawnPos.y, this.spawnPos.z);
    this.scratchQuat.Set(q.x, q.y, q.z, q.w);
    this.bodyInterface.SetPositionAndRotation(
      this.carBodyId,
      this.scratchRVec,
      this.scratchQuat,
      this.Jolt.EActivation_Activate,
    );
    this.scratchVec.Set(0, 0, 0);
    this.bodyInterface.SetLinearVelocity(this.carBodyId, this.scratchVec);
    this.bodyInterface.SetAngularVelocity(this.carBodyId, this.scratchVec);
    this.controller.SetDriverInput(0, 0, 0, 0);
    this.prevPos.copy(this.spawnPos);
    this.currPos.copy(this.spawnPos);
    this.prevQuat.copy(q);
    this.currQuat.copy(q);
    this.recenterGroundSlab(this.spawnPos.x, this.spawnPos.z, true);
    this.updateChunkColliders(this.spawnPos.x, this.spawnPos.z, true);
  }

  /** Horizontally re-centers the 2km×2km ground slab (zero vertical seam, sleeping bodies stay asleep). */
  private recenterGroundSlab(worldX: number, worldZ: number, force = false): boolean {
    if (
      !force &&
      Math.abs(worldX - this.groundCenterX) <= 250 &&
      Math.abs(worldZ - this.groundCenterZ) <= 250
    ) {
      return false;
    }
    this.groundCenterX = Math.round(worldX / this.cellSize) * this.cellSize;
    this.groundCenterZ = Math.round(worldZ / this.cellSize) * this.cellSize;
    this.scratchRVec.Set(this.groundCenterX, -1.0, this.groundCenterZ);
    this.bodyInterface.SetPosition(
      this.groundBodyId,
      this.scratchRVec,
      this.Jolt.EActivation_DontActivate,
    );
    return true;
  }

  /** Gets or creates a cached immutable cylinder shape (pinned with AddRef for zero UAF). */
  private getCachedCylinderShape(radius: number, halfH: number): JoltNS.Shape {
    const r = Number.isFinite(radius) && radius > 0.01 ? radius : 0.1;
    const h = Number.isFinite(halfH) && halfH > 0.01 ? halfH : 0.5;
    const k = `cyl:${r.toFixed(3)}:${h.toFixed(3)}`;
    let s = this.shapeCache.get(k);
    if (!s) {
      s = new this.Jolt.CylinderShape(h, r, Math.min(0.02, r * 0.25));
      s.AddRef(); // Pin refcount >= 1 so destroying bodies never frees the cached WASM Shape!
      this.shapeCache.set(k, s);
    }
    return s;
  }

  /** Gets or creates a cached immutable box shape (pinned with AddRef for zero UAF). */
  private getCachedBoxShape(hx: number, hy: number, hz: number): JoltNS.Shape {
    const x = Number.isFinite(hx) && hx > 0.01 ? hx : 0.1;
    const y = Number.isFinite(hy) && hy > 0.01 ? hy : 0.1;
    const z = Number.isFinite(hz) && hz > 0.01 ? hz : 0.1;
    const k = `box:${x.toFixed(3)}:${y.toFixed(3)}:${z.toFixed(3)}`;
    let s = this.shapeCache.get(k);
    if (!s) {
      s = new this.Jolt.BoxShape(new this.Jolt.Vec3(x, y, z));
      s.AddRef(); // Pin refcount >= 1 so destroying bodies never frees the cached WASM Shape!
      this.shapeCache.set(k, s);
    }
    return s;
  }

  /** Maintains a time-sliced 3×3 window of static blueprint colliders around the player car
   *  with 30% block look-ahead prefetch and sub-chunk body-granularity removal budgeting. */
  updateChunkColliders(worldX: number, worldZ: number, forceSync = false): void {
    const tStream0 = performance.now();
    // 30% block look-ahead along velocity so entering chunks queue before crossing crosswalk
    const spd = Math.hypot(this.tmpVel.x, this.tmpVel.z);
    const lookX = spd > 5 ? (this.tmpVel.x / spd) * this.cellSize * 0.30 : 0;
    const lookZ = spd > 5 ? (this.tmpVel.z / spd) * this.cellSize * 0.30 : 0;
    const center = worldToCell(worldX + lookX, worldZ + lookZ, this.config);
    const cKey = cellKey(center.cx, center.cz);
    if (cKey !== this.lastCenterKey) {
      this.lastCenterKey = cKey;

      const desired = new Set<string>();
      for (let dx = -1; dx <= 1; dx++) {
        for (let dz = -1; dz <= 1; dz++) {
          desired.add(cellKey(center.cx + dx, center.cz + dz));
        }
      }

      // Keep a speed-scaled forward collider corridor ready at high velocity. The normal
      // 3x3 safety neighborhood remains centered on the car; this only extends it ahead.
      const leadCells = spd > 5 ? Math.min(4, Math.max(1, Math.ceil((spd * 2.5) / this.cellSize))) : 0;
      const dirX = spd > 5 ? Math.round(this.tmpVel.x / spd) : 0;
      const dirZ = spd > 5 ? Math.round(this.tmpVel.z / spd) : 0;
      for (let step = 1; step <= leadCells; step++) {
        const aheadX = center.cx + dirX * step;
        const aheadZ = center.cz + dirZ * step;
        if (dirZ !== 0) {
          for (let lane = -1; lane <= 1; lane++) desired.add(cellKey(aheadX + lane, aheadZ));
        } else {
          for (let lane = -1; lane <= 1; lane++) desired.add(cellKey(aheadX, aheadZ + lane));
        }
      }

      // Queue exiting chunks (drop any stale pending adds outside desired window).
      this.pendingRemoveKeys.length = 0;
      for (const key of this.chunks.keys()) {
        if (!desired.has(key)) this.pendingRemoveKeys.push(key);
      }
      this.pendingAddKeys.length = 0;
      for (const key of desired) {
        if (!this.chunks.has(key)) this.pendingAddKeys.push(key);
      }
      // Build the farthest forward queued collider cells first so the corridor is ready early.
      if (this.pendingAddKeys.length > 1) {
        // The corridor reaches up to four cells ahead, but the next entered cell is always
        // the first queued so the 1-op/frame budget cannot spend its time on farther cells.
        const priorityX = worldX + (spd > 5 ? (this.tmpVel.x / spd) * this.cellSize : 0);
        const priorityZ = worldZ + (spd > 5 ? (this.tmpVel.z / spd) * this.cellSize : 0);
        this.pendingAddKeys.sort((a, b) => {
          const pa = parseCellKey(a);
          const pb = parseCellKey(b);
          const da = Math.hypot(pa.cx * this.cellSize - priorityX, pa.cz * this.cellSize - priorityZ);
          const db = Math.hypot(pb.cx * this.cellSize - priorityX, pb.cz * this.cellSize - priorityZ);
          return da - db;
        });
      }
    }

    this.syncParkedCarColliders();
    if (this.pendingRemoveKeys.length === 0 && this.pendingRemoveBodies.length === 0 && this.pendingAddKeys.length === 0) {
      this.lastStreamMs = 0;
      return;
    }

    // Drain exiting chunks at body granularity (max 6 bodies/frame) so destruction never spikes a crossing frame.
    const maxOps = forceSync ? 99 : 1;
    const maxBodiesToRemove = forceSync ? 9999 : 6;
    if (this.pendingRemoveKeys.length > 0 && (forceSync || this.pendingRemoveBodies.length === 0)) {
      let keysMoved = 0;
      while (this.pendingRemoveKeys.length > 0 && keysMoved < maxOps) {
        const key = this.pendingRemoveKeys.shift()!;
        const rec = this.chunks.get(key);
        if (rec) {
          for (let i = 0; i < rec.bodyIds.length; i++) {
            const id = rec.bodyIds[i];
            const idx = id.GetIndex();
            this.breakableByBodyIdx.delete(idx);
            this.parkedCarByBodyIdx.delete(idx);
            this.pendingRemoveBodies.push(id);
          }
          for (let i = this.dynamicParkedCars.length - 1; i >= 0; i--) {
            if (this.dynamicParkedCars[i].chunkKey === key) {
              this.parkedCarByUid.delete(this.dynamicParkedCars[i].propUid);
              this.removeDetachedPartsForOwner('parkedCar', this.dynamicParkedCars[i].propUid);
              this.dynamicParkedCars.splice(i, 1);
            }
          }
          this.chunks.delete(key);
          this.debugDirty = true;
        }
        keysMoved += 1;
      }
    }

    let removedCount = 0;
    while (this.pendingRemoveBodies.length > 0 && removedCount < maxBodiesToRemove) {
      const id = this.pendingRemoveBodies.pop()!;
      const idx = id.GetIndex();
      this.breakableByBodyIdx.delete(idx);
      this.parkedCarByBodyIdx.delete(idx);
      this.destroyLiveBody(id);
      removedCount += 1;
    }

    let ops = 0;
    while (this.pendingAddKeys.length > 0 && ops < maxOps) {
      const key = this.pendingAddKeys.shift()!;
      if (!this.chunks.has(key)) {
        const { cx, cz } = parseCellKey(key);
        const cell = generateCell(cx, cz, this.config);
        const rec = this.buildChunkRecord(cell);
        this.chunks.set(key, rec);
        this.debugDirty = true;
      }
      ops++;
    }
    this.syncParkedCarColliders();
    this.lastStreamMs = performance.now() - tStream0;

    let total = 0;
    let buildings = 0;
    let curbs = 0;
    let poles = 0;
    let parkedCars = 0;
    let heightSum = 0;
    let bCount = 0;
    for (const rec of this.chunks.values()) {
      total += rec.bodyIds.length;
      for (const b of rec.bodies) {
        if (b.category === 'building') {
          buildings += 1;
          heightSum += b.hy * 2;
          bCount += 1;
        } else if (b.category === 'curb') {
          curbs += 1;
        } else if (b.category === 'pole') {
          poles += 1;
        } else if (b.category === 'parkedCar') {
          parkedCars += 1;
        }
      }
    }
    this.categoryCounts.buildings = buildings;
    this.categoryCounts.curbs = curbs;
    this.categoryCounts.poles = poles;
    this.categoryCounts.parkedCars = parkedCars;
    this.categoryCounts.total = total;
    this.lastCanyonFactor = bCount > 0 ? THREE.MathUtils.clamp((heightSum / bCount - 10) / 85, 0.15, 1.0) : 0.15;
    this.telemetry.canyonFactor = this.lastCanyonFactor;
    this.telemetry.activeChunks = this.chunks.size;
    this.telemetry.activeColliders = total;
  }

  private addStaticBox(
    rec: ChunkColliderRecord,
    category: ColliderCategory,
    cx: number,
    cy: number,
    cz: number,
    hx: number,
    hy: number,
    hz: number,
    rotY = 0,
    rotX = 0,
    rotZ = 0,
    friction = 0.55,
  ): JoltNS.BodyID {
    const { Jolt } = this;
    const shape = this.getCachedBoxShape(hx, hy, hz);
    const e = new THREE.Euler(rotX, rotY, rotZ, 'YXZ');
    const q = new THREE.Quaternion().setFromEuler(e);
    const settings = new Jolt.BodyCreationSettings(
      shape,
      new Jolt.RVec3(cx, cy, cz),
      new Jolt.Quat(q.x, q.y, q.z, q.w),
      Jolt.EMotionType_Static,
      LAYER_NON_MOVING,
    );
    settings.mFriction = friction;
    settings.mRestitution = 0.0;
    const body = this.bodyInterface.CreateBody(settings);
    const id = body.GetID();
    this.bodyInterface.AddBody(id, Jolt.EActivation_DontActivate);
    Jolt.destroy(settings);
    rec.bodyIds.push(id);
    rec.bodies.push({ id, category, kind: 'box', hx, hy, hz });
    return id;
  }

  private addStaticCylinder(
    rec: ChunkColliderRecord,
    category: ColliderCategory,
    cx: number,
    cy: number,
    cz: number,
    radius: number,
    halfH: number,
  ): JoltNS.BodyID {
    const { Jolt } = this;
    const shape = this.getCachedCylinderShape(radius, halfH);
    const settings = new Jolt.BodyCreationSettings(
      shape,
      new Jolt.RVec3(cx, cy, cz),
      new Jolt.Quat(0, 0, 0, 1),
      Jolt.EMotionType_Static,
      LAYER_NON_MOVING,
    );
    settings.mFriction = 0.15;
    settings.mRestitution = 0.0;
    const body = this.bodyInterface.CreateBody(settings);
    const id = body.GetID();
    this.bodyInterface.AddBody(id, Jolt.EActivation_DontActivate);
    Jolt.destroy(settings);
    rec.bodyIds.push(id);
    rec.bodies.push({ id, category, kind: 'cylinder', hx: radius, hy: halfH, hz: radius });
    return id;
  }

  private addDynamicParkedCar(
    rec: ChunkColliderRecord,
    cx: number,
    cy: number,
    cz: number,
    rotY: number,
    colorHex: number,
    propUid: string,
  ): void {
    const { Jolt } = this;
    const drag = CITY_CONFIG.driving.parkedCarDrag;
    // Same tapered 16-vertex coupe hull as the player car (widened ±1.06m envelope),
    // with the floor plane extended to ground (`-0.833m`) since parked cars have no wheel
    // ray-cast suspension. Rest body origin therefore matches `PARKED_CAR_BODY_CENTER_Y`.
    const hullSettings = new Jolt.ConvexHullShapeSettings();
    const pts = hullSettings.mPoints;
    pts.clear();
    for (const [vx, vy, vz] of PLAYER_HULL_VERTICES) {
      const gy = vy < -0.5 ? -PARKED_CAR_BODY_CENTER_Y : vy;
      pts.push_back(new Jolt.Vec3(vx, gy, vz));
    }
    hullSettings.mMaxConvexRadius = 0.04;
    const comSettings = new Jolt.OffsetCenterOfMassShapeSettings(
      new Jolt.Vec3(PLAYER_BODY_COM_LOCAL[0], PLAYER_BODY_COM_LOCAL[1], PLAYER_BODY_COM_LOCAL[2]),
      hullSettings,
    );
    const shape = comSettings.Create().Get();
    const q = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), rotY);
    const settings = new Jolt.BodyCreationSettings(
      shape,
      new Jolt.RVec3(cx, cy, cz),
      new Jolt.Quat(q.x, q.y, q.z, q.w),
      Jolt.EMotionType_Dynamic,
      LAYER_MOVING,
    );
    settings.mOverrideMassProperties = Jolt.EOverrideMassProperties_CalculateInertia;
    settings.mMassPropertiesOverride.mMass = 1650;
    settings.mAllowSleeping = true;
    settings.mFriction = 0.86;
    settings.mRestitution = 0.06;
    settings.mLinearDamping = 0.72 * drag;
    settings.mAngularDamping = 0.92 * drag;
    const body = this.bodyInterface.CreateBody(settings);
    const id = body.GetID();
    // Starts asleep at near-zero CPU cost; wakes automatically on contact!
    this.bodyInterface.AddBody(id, Jolt.EActivation_DontActivate);
    Jolt.destroy(settings);
    Jolt.destroy(comSettings);

    rec.bodyIds.push(id);
    rec.bodies.push({ id, category: 'parkedCar', kind: 'box', hx: 1.06, hy: 0.72, hz: 2.30 });
    const pRec: DynamicParkedCarRecord = {
      id,
      chunkKey: rec.key,
      propUid,
      colorHex,
      moved: false,
      lastX: cx,
      lastY: cy,
      lastZ: cz,
      lastFaceHitMs: [0, 0, 0, 0, 0, 0],
    };
    this.dynamicParkedCars.push(pRec);
    this.parkedCarByBodyIdx.set(id.GetIndex(), pRec);
    this.parkedCarByUid.set(propUid, pRec);
  }

  private buildChunkRecord(cell: ReturnType<typeof generateCell>): ChunkColliderRecord {
    const rec: ChunkColliderRecord = { key: cell.key, bodyIds: [], bodies: [], parkedCarCandidates: [] };
    const bx = cell.centerX;
    const bz = cell.centerZ;
    const sy = CITY_CONFIG.streetscape.sidewalkHeight; // 0.15m
    const sidewalkExtent = this.config.buildingSize + STREET_ELEVATION.sidewalkWidth * 2;
    const swHalf = sidewalkExtent * 0.5;

    // 1. Sidewalk slab inset slightly so the inward 45° bevel ramp meets the asphalt flush at swHalf.
    const bevelInset = sy;
    this.addStaticBox(rec, 'curb', bx, sy * 0.5, bz, swHalf - bevelInset, sy * 0.5, swHalf - bevelInset, 0, 0, 0, 0.85);
    // 2. Inward 45° beveled curb ramps (outer asphalt edge flush at ±swHalf, NEVER protruding into road!).
    const curbR = sy * 0.7071; // half-diagonal == sy so rotated 45° top matches sy and bottom edge meets swHalf
    this.addStaticBox(rec, 'curb', bx, 0, bz + swHalf - bevelInset, swHalf - bevelInset, curbR, curbR, 0, Math.PI / 4, 0, 0.75);
    this.addStaticBox(rec, 'curb', bx, 0, bz - swHalf + bevelInset, swHalf - bevelInset, curbR, curbR, 0, Math.PI / 4, 0, 0.75);
    this.addStaticBox(rec, 'curb', bx + swHalf - bevelInset, 0, bz, curbR, curbR, swHalf - bevelInset, 0, 0, Math.PI / 4, 0.75);
    this.addStaticBox(rec, 'curb', bx - swHalf + bevelInset, 0, bz, curbR, curbR, swHalf - bevelInset, 0, 0, Math.PI / 4, 0.75);

    // 3. Solid building footprint OR exact park layout (walls w/ open walkways, piers, fountain, unbreakable trees).
    if (cell.isPark) {
      const parkLayout = computeParkLayout(this.config.buildingSize, cell.building.seed);
      for (const w of parkLayout.walls) {
        this.addStaticBox(rec, 'building', bx + w.x, sy + w.y, bz + w.z, w.hx, w.hy, w.hz, 0, 0, 0, 0.1);
      }
      for (const p of parkLayout.piers) {
        this.addStaticBox(rec, 'building', bx + p.x, sy + p.y, bz + p.z, p.hx, p.hy, p.hz, 0, 0, 0, 0.1);
      }
      // Central circular fountain basin (stepped base + main stone rim).
      const f = parkLayout.fountain;
      this.addStaticCylinder(rec, 'building', bx, sy + f.baseCenterY, bz, f.baseRadius, f.baseHalfH);
      this.addStaticCylinder(rec, 'building', bx, sy + f.basinCenterY, bz, f.basinRadius, f.basinHalfH);
      // Park trees are STRICTLY unbreakable static trunk cylinders matching visual placement.
      for (const t of parkLayout.trees) {
        this.addStaticCylinder(rec, 'pole', bx + t.x, sy + t.y + 1.8, bz + t.z, 0.18 * t.scale, 1.8);
      }
    } else {
      const bHalf = this.config.buildingSize * 0.5;
      const bH = Math.max(12, cell.building.floorCount * 3.5);
      this.addStaticBox(rec, 'building', bx, sy + bH * 0.5, bz, bHalf, bH * 0.5, bHalf, 0, 0, 0, 0.08);
    }

    // 4. Street props & parked BMWs from the EXACT shared deterministic placement source.
    const props = computeCellStreetProps(cell.building.seed, sidewalkExtent);
    for (let i = 0; i < props.lamps.length; i++) {
      const lp = props.lamps[i];
      const propKey = `${cell.building.seed}:lamp:${i}`;
      if (this.brokenPropIds.has(propKey)) continue;
      const id = this.addStaticCylinder(rec, 'pole', bx + lp.x, sy + 2.5, bz + lp.z, 0.10, 2.5);
      this.breakableByBodyIdx.set(id.GetIndex(), {
        bodyId: id,
        chunkKey: rec.key,
        propKey,
        kind: 'lampPost',
        shapeKind: 'cylinder',
        x: bx + lp.x,
        y: sy + 2.5,
        z: bz + lp.z,
        radius: 0.10,
        halfH: 2.5,
        rotY: lp.rotY,
      });
    }
    for (let i = 0; i < props.signals.length; i++) {
      const sig = props.signals[i];
      const propKey = `${cell.building.seed}:signal:${i}`;
      if (this.brokenPropIds.has(propKey)) continue;
      const id = this.addStaticCylinder(rec, 'pole', bx + sig.x, sy + 2.6, bz + sig.z, 0.11, 2.6);
      this.breakableByBodyIdx.set(id.GetIndex(), {
        bodyId: id,
        chunkKey: rec.key,
        propKey,
        kind: 'trafficSignal',
        shapeKind: 'cylinder',
        x: bx + sig.x,
        y: sy + 2.6,
        z: bz + sig.z,
        radius: 0.11,
        halfH: 2.6,
        rotY: sig.rotY,
      });
    }
    for (let i = 0; i < props.hydrants.length; i++) {
      const h = props.hydrants[i];
      const propKey = `${cell.building.seed}:hydrant:${i}`;
      if (this.brokenPropIds.has(propKey)) continue;
      const id = this.addStaticCylinder(rec, 'pole', bx + h.x, sy + 0.42, bz + h.z, 0.16, 0.42);
      this.breakableByBodyIdx.set(id.GetIndex(), {
        bodyId: id,
        chunkKey: rec.key,
        propKey,
        kind: 'hydrant',
        shapeKind: 'cylinder',
        x: bx + h.x,
        y: sy + 0.42,
        z: bz + h.z,
        radius: 0.16,
        halfH: 0.42,
        rotY: h.rotY,
      });
    }
    for (let i = 0; i < props.trashBins.length; i++) {
      const tr = props.trashBins[i];
      const propKey = `${cell.building.seed}:trash:${i}`;
      if (this.brokenPropIds.has(propKey)) continue;
      const id = this.addStaticCylinder(rec, 'pole', bx + tr.x, sy + 0.43, bz + tr.z, 0.24, 0.43);
      this.breakableByBodyIdx.set(id.GetIndex(), {
        bodyId: id,
        chunkKey: rec.key,
        propKey,
        kind: 'trashBin',
        shapeKind: 'cylinder',
        x: bx + tr.x,
        y: sy + 0.43,
        z: bz + tr.z,
        radius: 0.24,
        halfH: 0.43,
        rotY: 0,
      });
    }
    // Trees are STRICTLY unbreakable and remain static cylinders.
    for (const t of props.trees) {
      this.addStaticCylinder(rec, 'pole', bx + t.x, sy + 1.8, bz + t.z, 0.18 * t.scale, 1.8);
    }
    // Breakable park furnishings from the shared deterministic layout (park trees excluded).
    if (cell.isPark) {
      const furnishings = computeParkFurnishings(this.config.buildingSize);
      for (let i = 0; i < furnishings.benches.length; i++) {
        const b = furnishings.benches[i];
        const propKey = `${cell.building.seed}:parkBench:${i}`;
        if (this.brokenPropIds.has(propKey)) continue;
        const hx = 0.84;
        const hy = 0.44;
        const hz = 0.28;
        const id = this.addStaticBox(rec, 'pole', bx + b.x, sy + b.y + hy, bz + b.z, hx, hy, hz, b.rotY, 0, 0, 0.35);
        this.breakableByBodyIdx.set(id.GetIndex(), {
          bodyId: id,
          chunkKey: rec.key,
          propKey,
          kind: 'parkBench',
          shapeKind: 'box',
          x: bx + b.x,
          y: sy + b.y + hy,
          z: bz + b.z,
          radius: 0.3,
          halfH: hy,
          hx,
          hy,
          hz,
          rotY: b.rotY,
        });
      }
      for (let i = 0; i < furnishings.lamps.length; i++) {
        const lp = furnishings.lamps[i];
        const propKey = `${cell.building.seed}:parkLamp:${i}`;
        if (this.brokenPropIds.has(propKey)) continue;
        const id = this.addStaticCylinder(rec, 'pole', bx + lp.x, sy + lp.y + 1.65, bz + lp.z, 0.11, 1.65);
        this.breakableByBodyIdx.set(id.GetIndex(), {
          bodyId: id,
          chunkKey: rec.key,
          propKey,
          kind: 'parkLamp',
          shapeKind: 'cylinder',
          x: bx + lp.x,
          y: sy + lp.y + 1.65,
          z: bz + lp.z,
          radius: 0.11,
          halfH: 1.65,
          rotY: 0,
        });
      }
      for (let i = 0; i < furnishings.trashBins.length; i++) {
        const tr = furnishings.trashBins[i];
        const propKey = `${cell.building.seed}:parkTrash:${i}`;
        if (this.brokenPropIds.has(propKey)) continue;
        const id = this.addStaticCylinder(rec, 'pole', bx + tr.x, sy + tr.y + 0.43, bz + tr.z, 0.24, 0.43);
        this.breakableByBodyIdx.set(id.GetIndex(), {
          bodyId: id,
          chunkKey: rec.key,
          propKey,
          kind: 'trashBin',
          shapeKind: 'cylinder',
          x: bx + tr.x,
          y: sy + tr.y + 0.43,
          z: bz + tr.z,
          radius: 0.24,
          halfH: 0.43,
          rotY: 0,
        });
      }
    }
    for (let i = 0; i < props.parkedCars.length; i++) {
      const c = props.parkedCars[i];
      const px = bx + c.x;
      const pz = bz + c.z;
      if (Math.hypot(px - this.spawnPos.x, pz - this.spawnPos.z) > 4.2) {
        rec.parkedCarCandidates.push({
          x: px,
          y: PARKED_CAR_BODY_CENTER_Y,
          z: pz,
          rotY: c.rotY,
          colorHex: c.colorHex,
          propUid: `${cell.building.seed}:car:${i}`,
        });
      }
    }

    return rec;
  }

  /**
   * Jolt's ahead corridor can finish before the visual upload queue. Add sleeping
   * cars only once the matching opaque pooled instance is drawable, and retire
   * any still-sleeping collider if its visual slot was evicted.
   */
  private syncParkedCarColliders(): void {
    for (const rec of this.chunks.values()) {
      for (const candidate of rec.parkedCarCandidates) {
        if (this.parkedCarByUid.has(candidate.propUid) || !this.hasParkedCarVisual(candidate.propUid)) continue;
        this.addDynamicParkedCar(
          rec,
          candidate.x,
          candidate.y,
          candidate.z,
          candidate.rotY,
          candidate.colorHex,
          candidate.propUid,
        );
      }
    }

    for (let i = this.dynamicParkedCars.length - 1; i >= 0; i--) {
      const car = this.dynamicParkedCars[i];
      const keep = shouldKeepSleepingParkedCarCollider(
        this.hasParkedCarVisual(car.propUid),
        car.moved,
        this.bodyInterface.IsActive(car.id),
      );
      if (keep) continue;

      const rec = this.chunks.get(car.chunkKey);
      const bodyIndex = car.id.GetIndex();
      const bodyKey = car.id.GetIndexAndSequenceNumber();
      if (rec) {
        const index = rec.bodyIds.findIndex((id) => id.GetIndexAndSequenceNumber() === bodyKey);
        if (index >= 0) {
          rec.bodyIds.splice(index, 1);
          rec.bodies.splice(index, 1);
        }
      }
      this.parkedCarByBodyIdx.delete(bodyIndex);
      this.parkedCarByUid.delete(car.propUid);
      this.dynamicParkedCars.splice(i, 1);
      this.destroyLiveBody(car.id);
    }
  }

  /** Removes and destroys an added Jolt body exactly once (IsAdded checks BodyID sequence number). */
  private destroyLiveBody(id: JoltNS.BodyID): void {
    if (!this.bodyInterface.IsAdded(id)) return;
    this.bodyInterface.RemoveBody(id);
    this.bodyInterface.DestroyBody(id);
  }

  /** Fixed 1/120 s physics step with 80ms frame cap (full 1.00× real-time down to ~12.5 FPS). */
  step(rawDt: number, input: DriveInput): void {
    const dt = Math.min(MAX_FRAME_DT, Math.max(0, rawDt));
    const t0 = performance.now();
    const tGroundStart = performance.now();

    // Re-center ground slab & update time-sliced 3×3 chunks around the car.
    this.telemetry.groundRecentered = this.recenterGroundSlab(this.currPos.x, this.currPos.z);
    this.telemetry.groundRecenterMs = performance.now() - tGroundStart;
    this.updateChunkColliders(this.currPos.x, this.currPos.z);

    // Apply BMW stability mode (DSC ON / MDM / DSC OFF) + speed-sensitive steering.
    const speedMs = this.tmpVel.length();
    const speedKmh = speedMs * 3.6;
    const mode = CITY_CONFIG.driving.stabilityMode;
    let forward = input.reverse ? -input.throttle : input.throttle;
    let steer = input.steer;
    this.currentHandbrake = input.handbrake;
    const slipAbs = Math.abs(this.telemetry.slipAngleDeg);

    if (mode === 'dsc-on' && speedKmh > 14 && !input.reverse) {
      if (slipAbs > 6) {
        forward *= Math.max(0.25, 1 - (slipAbs - 6) / 16);
        steer += Math.sign(this.telemetry.slipAngleDeg) * Math.min(0.42, (slipAbs - 6) * 0.03);
      }
      if (this.telemetry.slipLong > 0.30) {
        forward *= Math.max(0.42, 1 - (this.telemetry.slipLong - 0.30) * 0.85);
      }
    } else if (mode === 'mdm' && speedKmh > 22 && !input.reverse && input.handbrake < 0.2) {
      // M Dynamic Mode: loyally allows ~13° slip at low/mid speed for playful rotation, then
      // progressively tightens to ~9° at high speed with gentle torque trim and stabilizing
      // counter-steer — preserving GTA-style arcade drift while killing 140+ km/h snap oversteer.
      const highSpeedT = THREE.MathUtils.clamp((speedKmh - 70) / 110, 0, 1);
      const slipGate = 13 - highSpeedT * 4;
      if (slipAbs > slipGate) {
        const over = slipAbs - slipGate;
        forward *= Math.max(0.42, 1 - over * (0.018 + highSpeedT * 0.010));
        steer += Math.sign(this.telemetry.slipAngleDeg) * Math.min(0.26, over * (0.014 + highSpeedT * 0.008));
      }
    }
    // DSC OFF: zero throttle cut, zero yaw intervention (full burnouts, donuts, slides).

    // NFS Brake-to-Drift assist: tap brake/handbrake above 45 km/h while steering
    if (this.activeB2dEnabled && speedKmh > 45 && !input.reverse && Math.abs(input.steer) > 0.25 && (input.brake > 0.2 || input.handbrake > 0.2)) {
      this.b2dTimer = 0.85;
    } else if (this.b2dTimer > 0) {
      this.b2dTimer = Math.max(0, this.b2dTimer - dt);
    }
    if (this.activeCounterSteer > 0 && speedKmh > 18 && !input.reverse && slipAbs > 8) {
      steer += Math.sign(this.telemetry.slipAngleDeg) * Math.min(0.45, (slipAbs - 8) * 0.025) * this.activeCounterSteer;
    }
    if (this.activeAeroDownforce > 0 && speedMs > 8) {
      const df = Math.min(14000, speedMs * speedMs * 4.5 * this.activeAeroDownforce);
      this.scratchVec.Set(0, -df, 0);
      this.bodyInterface.AddForce(this.carBodyId, this.scratchVec, this.Jolt.EActivation_Activate);
    }
    if (this.activeYawDamping > 0 && Math.abs(input.steer) < 0.08 && speedKmh > 15) {
      const w = this.carBody.GetAngularVelocity();
      const damp = Math.exp(-dt * 4.5 * this.activeYawDamping);
      this.scratchVec.Set(w.GetX(), w.GetY() * damp, w.GetZ());
      this.bodyInterface.SetAngularVelocity(this.carBodyId, this.scratchVec);
    }

    if (Math.abs(forward) > 0.01 || input.brake > 0.01 || input.handbrake > 0.01) {
      this.bodyInterface.ActivateBody(this.carBodyId);
    }

    this.accumulator += dt;
    let steps = 0;
    let joltSimulationMs = 0;
    while (this.accumulator >= FIXED_DT && steps < MAX_SUBSTEPS) {
      this.prevPos.copy(this.currPos);
      this.prevQuat.copy(this.currQuat);
      // Snapshot pre-step velocities so breakaway props bleed momentum instead of brick-wall stopping.
      const preV = this.carBody.GetLinearVelocity();
      this.preStepVel.set(preV.GetX(), preV.GetY(), preV.GetZ());
      const preW = this.carBody.GetAngularVelocity();
      this.preStepAngVel.set(preW.GetX(), preW.GetY(), preW.GetZ());

      const vx = this.preStepVel.x;
      const vz = this.preStepVel.z;
      const qx = this.currQuat.x;
      const qy = this.currQuat.y;
      const qz = this.currQuat.z;
      const qw = this.currQuat.w;
      const forwardX = 2 * (qx * qz + qw * qy);
      const forwardZ = 1 - 2 * (qx * qx + qy * qy);
      const forwardSpeed = vx * forwardX + vz * forwardZ;
      let betaDeg = 0;
      const stepSpeedKmh = Math.hypot(vx, vz) * 3.6;
      if (forwardSpeed > 4) {
        const beta = Math.atan2(vx * forwardZ - vz * forwardX, forwardSpeed);
        betaDeg = THREE.MathUtils.radToDeg(beta);
      }
      const maxSteerAngleDeg = this.activeMaxSteerAngleDeg;
      const steerResult = this.steeringFilter.update(
        THREE.MathUtils.clamp(steer, -1, 1),
        FIXED_DT,
        stepSpeedKmh,
        betaDeg,
        maxSteerAngleDeg,
        input.steerDevice ?? 'keyboard',
        this.steeringTuning,
      );
      this.telemetry.steerRaw = input.steer;
      this.telemetry.steerFilteredDeg = steerResult.steerNorm * maxSteerAngleDeg;
      this.telemetry.steerMaxLockDeg = steerResult.maxLockDeg;
      this.telemetry.steerDevice = input.steerDevice ?? 'keyboard';
      this.controller.SetDriverInput(
        THREE.MathUtils.clamp(forward, -1, 1),
        THREE.MathUtils.clamp(steerResult.steerNorm, -1, 1),
        THREE.MathUtils.clamp(input.brake, 0, 1),
        THREE.MathUtils.clamp(input.handbrake, 0, 1),
      );

      const tJoltStart = performance.now();
      this.joltInterface.Step(FIXED_DT, 1);
      joltSimulationMs += performance.now() - tJoltStart;

      if (this.breakQueue.length > 0) {
        this.drainBreakQueue();
      }
      if (this.ragdollBreakQueue.length > 0) {
        this.drainRagdollBreakQueue();
      }

      const jp = this.carBody.GetPosition();
      const jq = this.carBody.GetRotation();
      this.currPos.set(jp.GetX(), jp.GetY(), jp.GetZ());
      this.currQuat.set(jq.GetX(), jq.GetY(), jq.GetZ(), jq.GetW());
      this.accumulator -= FIXED_DT;
      steps += 1;
    }
    if (steps === MAX_SUBSTEPS && this.accumulator >= FIXED_DT) {
      this.accumulator = this.accumulator % FIXED_DT;
    }
    if (rawDt > 0.0005) {
      const simDt = steps * FIXED_DT;
      const instantRatio = Math.min(2.0, simDt / Math.max(0.0005, Math.min(0.25, rawDt)));
      this.telemetry.simSpeedRatio += (instantRatio - this.telemetry.simSpeedRatio) * (1 - Math.exp(-dt * 4.0));
    }

    // Read velocity, slip angle, gear & RPM into cached telemetry object (zero allocations).
    const jv = this.carBody.GetLinearVelocity();
    this.tmpVel.set(jv.GetX(), jv.GetY(), jv.GetZ());
    this.tmpFwd.set(0, 0, 1).applyQuaternion(this.currQuat);
    // In RH Y-up with +Z forward, true car-right is (-1, 0, 0).
    this.tmpRight.set(-1, 0, 0).applyQuaternion(this.currQuat);

    const vFwd = this.tmpVel.dot(this.tmpFwd);
    const vRight = this.tmpVel.dot(this.tmpRight);
    const slipRad = this.tmpVel.length() > 2.5 ? Math.atan2(vRight, Math.max(0.5, Math.abs(vFwd))) : 0;

    const newGear = this.controller.GetTransmission().GetCurrentGear();
    const newRpm = this.controller.GetEngine().GetCurrentRPM();
    const curSpeedKmh = this.tmpVel.length() * 3.6;
    const slipAngleDeg = THREE.MathUtils.radToDeg(slipRad);

    // Detect ZF 8-speed upshift cut (~70ms) and downshift rev-match bark.
    if (newGear !== this.lastGear && curSpeedKmh > 6) {
      if (newGear > this.lastGear && this.lastGear > 0 && input.throttle > 0.25) {
        this.shiftCutTimer = 0.075;
        this.shiftBarkTimer = 0.095;
      } else if (newGear < this.lastGear && newGear > 0) {
        this.shiftBarkTimer = 0.14;
      }
      this.lastGear = newGear;
    } else if (newGear !== this.lastGear) {
      this.lastGear = newGear;
    }
    this.shiftCutTimer = Math.max(0, this.shiftCutTimer - dt);
    this.shiftBarkTimer = Math.max(0, this.shiftBarkTimer - dt);

    // Twin-turbo spool state (builds with RPM * throttle, falls on lift-off).
    const rpmNorm = THREE.MathUtils.clamp((newRpm - 1400) / 5000, 0, 1);
    const boostTarget = input.throttle * rpmNorm;
    const boostRate = boostTarget > this.boostState ? 3.8 : 7.5;
    this.boostState += (boostTarget - this.boostState) * (1 - Math.exp(-dt * boostRate));

    // Per-wheel unified skidIntensity (includes stationary burnouts!), slip, load & contact point.
    let peakLat = 0;
    let peakLong = 0;
    let peakSkid = 0;
    let peakSlipSpeed = 0;
    let loadSum = 0;
    let contacts = 0;
    let maxSuspDrop = 0;
    let wheelSpeedMismatch = 0;
    for (let i = 0; i < 4; i++) {
      const w = this.vehicleConstraint.GetWheel(i);
      const wsOut = this.wheelSkid[i];
      const isRear = i === 2 || i === 3;
      const len = w.GetSuspensionLength();
      const prevLen = this.prevSuspLen[i];
      const dropVel = dt > 1e-4 ? (prevLen - len) / dt : 0;
      this.prevSuspLen[i] = len;

      const grounded = w.HasContact();
      const angVel = w.GetAngularVelocity();
      wsOut.hasContact = grounded;
      wsOut.angularVelocity = angVel;
      wsOut.steerAngle = w.GetSteerAngle();
      wsOut.suspensionLength = len;
      wsOut.isLocked = curSpeedKmh > 6 && Math.abs(angVel) < 0.8;
      wsOut.isSpinning = Math.abs(Math.abs(angVel) * WHEEL_RADIUS - Math.abs(vFwd)) > 2.2;
      if (grounded) {
        contacts += 1;
        const wLoad = Math.min(2.0, Math.abs(w.GetSuspensionLambda()) / 4200);
        wsOut.wheelLoad = wLoad;
        loadSum += wLoad;
        if (dropVel > maxSuspDrop) maxSuspDrop = dropVel;

        const wSpeed = Math.abs(w.GetAngularVelocity()) * WHEEL_RADIUS;
        const longDiff = Math.abs(wSpeed - Math.abs(vFwd));
        if (longDiff > wheelSpeedMismatch) wheelSpeedMismatch = longDiff;

        const latSlipSpd = curSpeedKmh > 2 ? Math.abs(vRight) : 0;
        const handbrakeLock = isRear && input.handbrake > 0.2 ? Math.abs(vFwd) * 0.95 : 0;
        const totalSlipSpd = Math.max(Math.hypot(longDiff, latSlipSpd), handbrakeLock);
        const lat = THREE.MathUtils.clamp((latSlipSpd - 0.55) / 5.2, 0, 1);
        const lng = THREE.MathUtils.clamp((Math.max(longDiff, handbrakeLock) - 0.85) / 5.8, 0, 1);
        const rawSkid = THREE.MathUtils.clamp(Math.hypot(lng, lat) * Math.min(1.25, Math.max(0.5, wLoad)), 0, 1);

        wsOut.contactSlipSpeed = totalSlipSpd;
        wsOut.skidIntensity = rawSkid;
        const cp = w.GetContactPosition();
        wsOut.contactX = cp.GetX();
        wsOut.contactY = cp.GetY();
        wsOut.contactZ = cp.GetZ();

        if (lat > peakLat) peakLat = lat;
        if (lng > peakLong) peakLong = lng;
        if (rawSkid > peakSkid) peakSkid = rawSkid;
        if (totalSlipSpd > peakSlipSpeed) peakSlipSpeed = totalSlipSpd;
      } else {
        wsOut.skidIntensity = 0;
        wsOut.contactSlipSpeed = 0;
        wsOut.wheelLoad = 0;
      }
    }
    const avgLoad = contacts > 0 ? THREE.MathUtils.clamp(loadSum / 4, 0, 1.5) : 0;
    const absActive = input.brake > 0.55 && curSpeedKmh > 12 && wheelSpeedMismatch > 2.2;
    const bumpImpulse = maxSuspDrop > 0.45 ? THREE.MathUtils.clamp((maxSuspDrop - 0.45) / 2.2, 0, 1) : 0;

    // Track sharp speed-drop impact events for the Collider Audit readout.
    const newSpeedMs = this.tmpVel.length();
    const speedDrop = this.lastCarSpeedMs - newSpeedMs;
    if (speedDrop > 2.2 && dt > 1e-4) {
      const impulse = speedDrop * BMW_MASS;
      const cat = this.findNearestColliderCategory(this.currPos.x, this.currPos.z);
      this.lastImpact = {
        category: cat,
        point: [
          Number(this.currPos.x.toFixed(2)),
          Number(this.currPos.y.toFixed(2)),
          Number(this.currPos.z.toFixed(2)),
        ],
        impulse: Math.round(impulse),
      };
    }
    this.lastCarSpeedMs = newSpeedMs;

    // Count awake dynamic parked cars cleanly (zero allocations).
    let awakeCars = 0;
    for (let i = 0; i < this.dynamicParkedCars.length; i++) {
      if (this.bodyInterface.IsActive(this.dynamicParkedCars[i].id)) awakeCars += 1;
    }
    this.awakeParkedCarCount = awakeCars;

    this.telemetry.speedKmh = curSpeedKmh;
    this.telemetry.slipAngleDeg = slipAngleDeg;
    this.telemetry.gear = newGear;
    this.telemetry.rpm = newRpm;
    this.telemetry.isBraking = input.brake > 0.05 || input.handbrake > 0.05;
    this.telemetry.isReversing = newGear < 0;
    this.telemetry.throttle = input.throttle;
    this.telemetry.load = THREE.MathUtils.clamp(input.throttle * 0.72 + this.boostState * 0.28, 0, 1);
    this.telemetry.boost = this.boostState;
    this.telemetry.shiftCut = this.shiftCutTimer > 0 ? this.shiftCutTimer / 0.075 : 0;
    this.telemetry.shiftBark = this.shiftBarkTimer > 0 ? this.shiftBarkTimer / 0.14 : 0;
    this.telemetry.brakePressure = input.brake;
    this.telemetry.handbrake = input.handbrake;
    this.telemetry.absActive = absActive;
    this.telemetry.slipLat = peakLat;
    this.telemetry.slipLong = peakLong;
    this.telemetry.skidIntensityPeak = peakSkid;
    this.telemetry.contactSlipSpeedPeak = peakSlipSpeed;
    this.telemetry.wheelLoad = avgLoad;
    this.telemetry.bumpImpulse = bumpImpulse;
    this.telemetry.canyonFactor = this.lastCanyonFactor;
    this.telemetry.joltSimulationMs = joltSimulationMs;
    this.telemetry.physicsStepMs = performance.now() - t0;
  }

  getCarVelocity(out: THREE.Vector3): THREE.Vector3 {
    return out.copy(this.tmpVel);
  }

  getPendingColliderItems(): number {
    return this.pendingAddKeys.length + this.pendingRemoveKeys.length + this.pendingRemoveBodies.length;
  }

  hasChunkCollider(cx: number, cz: number): boolean {
    return this.chunks.has(`${cx},${cz}`);
  }

  getCarAngVelY(): number {
    return this.carBody ? this.carBody.GetAngularVelocity().GetY() : 0;
  }

  /** Copies interpolated chassis world position & quaternion into caller-provided objects. */
  getInterpolatedChassis(outPos: THREE.Vector3, outQuat: THREE.Quaternion): void {
    const alpha = THREE.MathUtils.clamp(this.accumulator / FIXED_DT, 0, 1);
    outPos.lerpVectors(this.prevPos, this.currPos, alpha);
    outQuat.slerpQuaternions(this.prevQuat, this.currQuat, alpha);
  }

  /** Copies wheel local position/quaternion from Jolt's GetWheelLocalTransform (zero allocations). */
  getWheelLocalTransform(index: number, outPos: THREE.Vector3, outQuat: THREE.Quaternion): void {
    const mat44 = this.vehicleConstraint.GetWheelLocalTransform(index, this.wheelRight, this.wheelUp);
    const c0 = mat44.GetColumn4(0);
    const c1 = mat44.GetColumn4(1);
    const c2 = mat44.GetColumn4(2);
    const c3 = mat44.GetColumn4(3);
    this.tmpMat4.set(
      c0.GetX(), c1.GetX(), c2.GetX(), c3.GetX(),
      c0.GetY(), c1.GetY(), c2.GetY(), c3.GetY(),
      c0.GetZ(), c1.GetZ(), c2.GetZ(), c3.GetZ(),
      0, 0, 0, 1,
    );
    this.tmpMat4.decompose(this.wheelLocalPos[index], this.wheelLocalQuat[index], this.tmpFwd);
    outPos.copy(this.wheelLocalPos[index]);
    outQuat.copy(this.wheelLocalQuat[index]);
  }

  private findNearestColliderCategory(px: number, pz: number): string {
    let bestDist = Infinity;
    let bestCat = 'world';
    for (const rec of this.chunks.values()) {
      for (const b of rec.bodies) {
        if (b.category === 'curb') continue;
        const p = this.bodyInterface.GetPosition(b.id);
        const dx = p.GetX() - px;
        const dz = p.GetZ() - pz;
        const d = Math.hypot(dx, dz) - Math.max(b.hx, b.hz);
        if (d < bestDist) {
          bestDist = d;
          bestCat = b.category;
        }
      }
    }
    return bestCat;
  }

  /** Returns live startup / on-demand Collider Audit comparing visual vs. Jolt bounds. */
  getColliderAuditReport(): ColliderAuditReport {
    const pos = this.carBody.GetPosition();
    const com = this.carBody.GetCenterOfMassPosition();
    return {
      counts: { ...this.categoryCounts },
      // Full GLB bounds include side mirrors (2.154m wide); hull matches the 1.86m body shell.
      playerVisualSize: [2.154, 1.4394, 4.6338],
      playerPhysicsSize: [...PLAYER_HULL_SIZE],
      playerComOffset: [
        Number((com.GetX() - pos.GetX()).toFixed(3)),
        Number((com.GetY() - pos.GetY()).toFixed(3)),
        Number((com.GetZ() - pos.GetZ()).toFixed(3)),
      ],
      collisionLayerOk: true,
      lastImpact: this.lastImpact,
    };
  }

  /**
   * Renders live Jolt bodies directly from bodyInterface.GetPosition/GetRotation
   * (never from blueprint estimates!), color-coded by category.
   */
  syncDebugColliders(group: THREE.Group, enabled: boolean): void {
    group.visible = enabled;
    if (!enabled) return;

    const cfg = CITY_CONFIG.driving;
    const filterKey = `${cfg.colliderShowPlayer ? 1 : 0}${cfg.colliderShowCurbs ? 1 : 0}${cfg.colliderShowPoles ? 1 : 0}${cfg.colliderShowBuildings ? 1 : 0}${cfg.colliderShowParkedCars ? 1 : 0}${cfg.colliderShowContacts ? 1 : 0}`;
    if (this.debugDirty || group.userData.filterKey !== filterKey) {
      this.debugDirty = false;
      group.userData.filterKey = filterKey;
      while (group.children.length > 0) {
        const child = group.children.pop() as THREE.Object3D;
        if ((child as THREE.Mesh).geometry) (child as THREE.Mesh).geometry.dispose();
        const m = (child as THREE.Mesh).material;
        if (m && !Array.isArray(m)) m.dispose();
      }

      const unitBox = new THREE.BoxGeometry(1, 1, 1);
      const unitCyl = new THREE.CylinderGeometry(1, 1, 1, 10);
      const mats: Record<ColliderCategory, THREE.MeshBasicMaterial> = {
        curb: new THREE.MeshBasicMaterial({ color: CATEGORY_COLORS.curb, wireframe: true, transparent: true, opacity: 0.55 }),
        pole: new THREE.MeshBasicMaterial({ color: CATEGORY_COLORS.pole, wireframe: true, transparent: true, opacity: 0.78 }),
        building: new THREE.MeshBasicMaterial({ color: CATEGORY_COLORS.building, wireframe: true, transparent: true, opacity: 0.35 }),
        parkedCar: new THREE.MeshBasicMaterial({ color: CATEGORY_COLORS.parkedCar, wireframe: true, transparent: true, opacity: 0.85 }),
      };

      const showCat: Record<ColliderCategory, boolean> = {
        curb: cfg.colliderShowCurbs,
        pole: cfg.colliderShowPoles,
        building: cfg.colliderShowBuildings,
        parkedCar: cfg.colliderShowParkedCars,
      };

      for (const rec of this.chunks.values()) {
        for (const b of rec.bodies) {
          if (!showCat[b.category]) continue;
          const jp = this.bodyInterface.GetPosition(b.id);
          const jq = this.bodyInterface.GetRotation(b.id);
          const mesh = new THREE.Mesh(b.kind === 'cylinder' ? unitCyl : unitBox, mats[b.category]);
          mesh.position.set(jp.GetX(), jp.GetY(), jp.GetZ());
          mesh.quaternion.set(jq.GetX(), jq.GetY(), jq.GetZ(), jq.GetW());
          if (b.kind === 'cylinder') {
            mesh.scale.set(b.hx, b.hy * 2, b.hz);
          } else {
            mesh.scale.set(b.hx * 2, b.hy * 2, b.hz * 2);
          }
          group.add(mesh);
        }
      }

      // Live player hull + 4 wheels (Green)
      if (cfg.colliderShowPlayer) {
        const hullGeom = new THREE.BufferGeometry();
        const hullPts = new Float32Array(PLAYER_HULL_VERTICES.length * 3);
        for (let i = 0; i < PLAYER_HULL_VERTICES.length; i++) {
          hullPts[i * 3] = PLAYER_HULL_VERTICES[i][0];
          hullPts[i * 3 + 1] = PLAYER_HULL_VERTICES[i][1];
          hullPts[i * 3 + 2] = PLAYER_HULL_VERTICES[i][2];
        }
        hullGeom.setAttribute('position', new THREE.BufferAttribute(hullPts, 3));
        const pMat = new THREE.MeshBasicMaterial({ color: 0x22c55e, wireframe: true, transparent: true, opacity: 0.9 });
        const pMesh = new THREE.Mesh(unitBox, pMat);
        pMesh.name = 'dbg-player-hull';
        pMesh.scale.set(PLAYER_HULL_SIZE[0], PLAYER_HULL_SIZE[1], PLAYER_HULL_SIZE[2]);
        group.add(pMesh);
        hullGeom.dispose();

        const wMat = new THREE.MeshBasicMaterial({ color: 0x4ade80, wireframe: true, transparent: true, opacity: 0.85 });
        for (let i = 0; i < 4; i++) {
          const wg = new THREE.CylinderGeometry(WHEEL_RADIUS, WHEEL_RADIUS, WHEEL_WIDTH, 12);
          wg.rotateZ(Math.PI / 2);
          const wm = new THREE.Mesh(wg, wMat);
          wm.name = `dbg-player-wheel-${i}`;
          group.add(wm);
        }
      }

      // CoM marker (Red/Orange) + wheel contact points
      if (cfg.colliderShowContacts) {
        const comGeom = new THREE.SphereGeometry(0.12, 8, 8);
        const comMat = new THREE.MeshBasicMaterial({ color: 0xef4444, wireframe: true });
        const comMesh = new THREE.Mesh(comGeom, comMat);
        comMesh.name = 'dbg-player-com';
        group.add(comMesh);
      }

      unitBox.dispose();
      unitCyl.dispose();
    }

    // Update dynamic player hull, wheel, and CoM markers directly from live Jolt transforms.
    const hullObj = group.getObjectByName('dbg-player-hull');
    if (hullObj) {
      const jp = this.carBody.GetPosition();
      const jq = this.carBody.GetRotation();
      hullObj.quaternion.set(jq.GetX(), jq.GetY(), jq.GetZ(), jq.GetW());
      // Hull bounds center sits slightly below the Jolt body origin after the -0.833m mesh offset.
      this.dbgVec.set(0, PLAYER_HULL_CENTER_Y, 0).applyQuaternion(hullObj.quaternion);
      hullObj.position.set(
        jp.GetX() + this.dbgVec.x,
        jp.GetY() + this.dbgVec.y,
        jp.GetZ() + this.dbgVec.z,
      );
      this.dbgVec.set(jp.GetX(), jp.GetY(), jp.GetZ());
      for (let i = 0; i < 4; i++) {
        const wo = group.getObjectByName(`dbg-player-wheel-${i}`);
        if (!wo) continue;
        this.getWheelLocalTransform(i, this.dbgOriginVec, this.dbgQuat);
        this.dbgOriginVec.applyQuaternion(hullObj.quaternion).add(this.dbgVec);
        wo.position.copy(this.dbgOriginVec);
        wo.quaternion.copy(hullObj.quaternion);
      }
    }
    const comObj = group.getObjectByName('dbg-player-com');
    if (comObj) {
      const cp = this.carBody.GetCenterOfMassPosition();
      comObj.position.set(cp.GetX(), cp.GetY(), cp.GetZ());
    }
  }

  getBrokenPropCount(): number {
    let total = 0;
    for (let k = 0; k < BREAKABLE_PROP_KINDS.length; k++) {
      total += this.brokenPropsByKind[BREAKABLE_PROP_KINDS[k]].length;
    }
    return total;
  }

  private drainBreakQueue(): void {
    const preSpeedMs = this.preStepVel.length();
    const minBreakMs = CITY_CONFIG.driving.breakSpeedThresholdKmh / 3.6;
    const bleedScale = CITY_CONFIG.driving.impactBleedScale;

    while (this.breakQueue.length > 0) {
      const meta = this.breakQueue.pop()!;
      if (this.brokenPropIds.has(meta.propKey)) continue;
      const spec = BREAKABLE_PROP_SPECS[meta.kind];
      if (preSpeedMs < minBreakMs * spec.speedThresholdMult) continue;

      const cRec = this.chunks.get(meta.chunkKey);
      if (!cRec) continue;

      this.brokenPropIds.add(meta.propKey);
      this.breakableByBodyIdx.delete(meta.bodyId.GetIndex());

      // Remove intact static body from Jolt & chunk record.
      const bodyKey = meta.bodyId.GetIndexAndSequenceNumber();
      const bi = cRec.bodyIds.findIndex((id) => id.GetIndexAndSequenceNumber() === bodyKey);
      if (bi >= 0) cRec.bodyIds.splice(bi, 1);
      const mi = cRec.bodies.findIndex((b) => b.id.GetIndexAndSequenceNumber() === bodyKey);
      if (mi >= 0) cRec.bodies.splice(mi, 1);
      this.destroyLiveBody(meta.bodyId);

      // Spawn dynamic tumbling prop inside its capped ring pool.
      this.spawnBrokenProp(meta, this.preStepVel.x, this.preStepVel.y, this.preStepVel.z);

      // Moderate momentum bleed instead of 1-frame dead stop.
      const keep = Math.max(0.45, 1.0 - Math.min(0.55, spec.bleed * bleedScale));
      this.scratchVec.Set(
        this.preStepVel.x * keep,
        this.preStepVel.y * keep + (meta.kind === 'hydrant' ? 0.35 : meta.kind === 'trashBin' ? 0.08 : 0.18),
        this.preStepVel.z * keep,
      );
      this.bodyInterface.SetLinearVelocity(this.carBodyId, this.scratchVec);
      this.scratchVec.Set(
        this.preStepAngVel.x * 0.9,
        this.preStepAngVel.y + (Math.random() - 0.5) * 0.28 * bleedScale * (spec.bleed / 0.16),
        this.preStepAngVel.z * 0.9,
      );
      this.bodyInterface.SetAngularVelocity(this.carBodyId, this.scratchVec);

      this.impactEvents.push({
        kind: meta.kind,
        intensity: Math.min(1, preSpeedMs / 25),
        localX: 0,
        localY: 0,
        localZ: 0,
        inwardX: 0,
        inwardY: 0,
        inwardZ: 0,
        closingSpeedKmh: 0, // Soft-body deformation is already queued with true contact normal in handleCarContact
      });
      this.debugDirty = true;
    }
  }

  private drainRagdollBreakQueue(): void {
    while (this.ragdollBreakQueue.length > 0) {
      const req = this.ragdollBreakQueue.pop()!;
      const { meta, speedMs, vx, vy, vz } = req;
      if (this.brokenPropIds.has(meta.propKey)) continue;
      const spec = BREAKABLE_PROP_SPECS[meta.kind];
      const minBreakMs = CITY_CONFIG.pedestrians.ragdollPropBreakSpeedMs * spec.speedThresholdMult;
      if (speedMs < minBreakMs) continue;

      const cRec = this.chunks.get(meta.chunkKey);
      if (!cRec) continue;

      this.brokenPropIds.add(meta.propKey);
      this.breakableByBodyIdx.delete(meta.bodyId.GetIndex());

      const bodyKey = meta.bodyId.GetIndexAndSequenceNumber();
      const bi = cRec.bodyIds.findIndex((id) => id.GetIndexAndSequenceNumber() === bodyKey);
      if (bi >= 0) cRec.bodyIds.splice(bi, 1);
      const mi = cRec.bodies.findIndex((b) => b.id.GetIndexAndSequenceNumber() === bodyKey);
      if (mi >= 0) cRec.bodies.splice(mi, 1);
      this.destroyLiveBody(meta.bodyId);

      // Scale launch slightly lower than a 1.5t car hit while remaining visibly kinetic.
      this.spawnBrokenProp(meta, vx * 0.72, vy * 0.5, vz * 0.72);
      this.impactEvents.push({
        kind: meta.kind,
        intensity: Math.min(1, speedMs / 20),
        localX: 0,
        localY: 0,
        localZ: 0,
        inwardX: 0,
        inwardY: 0,
        inwardZ: 0,
        closingSpeedKmh: 0,
      });
      this.debugDirty = true;
    }
  }

  private spawnBrokenProp(
    meta: BreakableStaticMeta,
    impactVx = this.preStepVel.x,
    impactVy = this.preStepVel.y,
    impactVz = this.preStepVel.z,
  ): void {
    const { Jolt } = this;
    const spec = BREAKABLE_PROP_SPECS[meta.kind];
    const pool = this.brokenPropsByKind[meta.kind];

    if (pool.length >= spec.poolCap) {
      const oldest = pool.shift()!;
      this.bodyInterface.RemoveBody(oldest.id);
      this.bodyInterface.DestroyBody(oldest.id);
    }

    const isBox = meta.shapeKind === 'box';
    let boxSettings: JoltNS.BoxShapeSettings | null = null;
    const shape: JoltNS.Shape = isBox
      ? (() => {
          boxSettings = new Jolt.BoxShapeSettings(
            new Jolt.Vec3(meta.hx ?? 0.5, meta.hy ?? meta.halfH, meta.hz ?? 0.3),
          );
          return boxSettings.Create().Get();
        })()
      : new Jolt.CylinderShape(meta.halfH, meta.radius, Math.min(0.02, meta.radius * 0.25));
    const q = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), meta.rotY);
    const settings = new Jolt.BodyCreationSettings(
      shape,
      new Jolt.RVec3(meta.x, meta.y, meta.z),
      new Jolt.Quat(q.x, q.y, q.z, q.w),
      Jolt.EMotionType_Dynamic,
      LAYER_MOVING,
    );
    settings.mOverrideMassProperties = Jolt.EOverrideMassProperties_CalculateInertia;
    settings.mMassPropertiesOverride.mMass = spec.mass;
    settings.mAllowSleeping = true;
    settings.mFriction = spec.friction;
    settings.mRestitution = spec.restitution;
    settings.mLinearDamping = spec.linearDamping;
    settings.mAngularDamping = spec.angularDamping;

    const body = this.bodyInterface.CreateBody(settings);
    const id = body.GetID();
    this.bodyInterface.AddBody(id, Jolt.EActivation_Activate);
    Jolt.destroy(settings);
    if (boxSettings) Jolt.destroy(boxSettings);

    const impactSpeed = Math.hypot(impactVx, impactVy, impactVz);
    // Apply topple impulse + angular launch kick from impacting velocity.
    this.scratchVec.Set(
      impactVx * spec.launchScale,
      Math.max(spec.liftMin, impactSpeed * spec.liftSpeedScale),
      impactVz * spec.launchScale,
    );
    this.bodyInterface.SetLinearVelocity(id, this.scratchVec);
    // Perpendicular spin vector so tall poles shear & pivot naturally away from impact.
    this.scratchVec.Set(
      impactVz * spec.spinScale,
      (Math.random() - 0.5) * (isBox ? 2.2 : 1.4),
      -impactVx * spec.spinScale,
    );
    this.bodyInterface.SetAngularVelocity(id, this.scratchVec);

    const baseOffsetY = isBox ? -(meta.hy ?? meta.halfH) : -meta.halfH;
    pool.push({ id, propUid: meta.propKey, kind: meta.kind, radius: meta.radius, halfH: meta.halfH, baseOffsetY });
  }

  /** Spawns a dynamic rigid body for a detached body panel inheriting its owner's velocity. */
  spawnDetachedPartBody(
    ownerKind: 'player' | 'parkedCar',
    ownerPropUid: string,
    partId: string,
    halfExtents: [number, number, number],
    worldPosX: number,
    worldPosY: number,
    worldPosZ: number,
    worldQuatX: number,
    worldQuatY: number,
    worldQuatZ: number,
    worldQuatW: number,
    kickX: number,
    kickY: number,
    kickZ: number,
  ): DetachedPartBodyRecord | null {
    const { Jolt } = this;
    if (this.detachedPartBodies.length >= 48) {
      const oldest = this.detachedPartBodies.shift()!;
      this.bodyInterface.RemoveBody(oldest.id);
      this.bodyInterface.DestroyBody(oldest.id);
    }
    // Locate owner body to inherit linear + angular contact velocity.
    let ownerId: JoltNS.BodyID | null = null;
    if (ownerKind === 'player') {
      ownerId = this.carBodyId;
    } else {
      for (let i = 0; i < this.dynamicParkedCars.length; i++) {
        if (this.dynamicParkedCars[i].propUid === ownerPropUid) {
          ownerId = this.dynamicParkedCars[i].id;
          break;
        }
      }
    }
    let linX = kickX * 2.2;
    let linY = Math.max(0.6, kickY * 1.4 + 0.5);
    let linZ = kickZ * 2.2;
    let angX = 0;
    let angY = 0;
    let angZ = 0;
    if (ownerId) {
      const op = this.bodyInterface.GetPosition(ownerId);
      const opX = op.GetX(), opY = op.GetY(), opZ = op.GetZ();
      const ov = this.bodyInterface.GetLinearVelocity(ownerId);
      const ovX = ov.GetX(), ovY = ov.GetY(), ovZ = ov.GetZ();
      const ow = this.bodyInterface.GetAngularVelocity(ownerId);
      const owX = ow.GetX(), owY = ow.GetY(), owZ = ow.GetZ();
      const rx = worldPosX - opX;
      const ry = worldPosY - opY;
      const rz = worldPosZ - opZ;
      // v_point = v_lin + w x r
      linX = ovX + (owY * rz - owZ * ry) + kickX * 1.8;
      linY = ovY + (owZ * rx - owX * rz) + Math.max(0.4, kickY * 1.2 + 0.4);
      linZ = ovZ + (owX * ry - owY * rx) + kickZ * 1.8;
      angX = owX + kickZ * 0.6;
      angY = owY + kickX * 0.4;
      angZ = owZ - kickX * 0.6;
    }

    const boxSettings = new Jolt.BoxShapeSettings(
      new Jolt.Vec3(
        Math.max(0.05, halfExtents[0]),
        Math.max(0.05, halfExtents[1]),
        Math.max(0.05, halfExtents[2]),
      ),
    );
    const shape = boxSettings.Create().Get();
    const settings = new Jolt.BodyCreationSettings(
      shape,
      new Jolt.RVec3(worldPosX, worldPosY, worldPosZ),
      new Jolt.Quat(worldQuatX, worldQuatY, worldQuatZ, worldQuatW),
      Jolt.EMotionType_Dynamic,
      LAYER_MOVING,
    );
    settings.mOverrideMassProperties = Jolt.EOverrideMassProperties_CalculateInertia;
    settings.mMassPropertiesOverride.mMass = Math.max(6, halfExtents[0] * halfExtents[1] * halfExtents[2] * 120);
    settings.mAllowSleeping = true;
    settings.mFriction = 0.62;
    settings.mRestitution = 0.18;
    settings.mLinearDamping = 0.18;
    settings.mAngularDamping = 0.24;
    const body = this.bodyInterface.CreateBody(settings);
    const id = body.GetID();
    this.bodyInterface.AddBody(id, Jolt.EActivation_Activate);
    Jolt.destroy(settings);
    Jolt.destroy(boxSettings);
    this.scratchVec.Set(linX, linY, linZ);
    this.bodyInterface.SetLinearVelocity(id, this.scratchVec);
    this.scratchVec.Set(angX, angY, angZ);
    this.bodyInterface.SetAngularVelocity(id, this.scratchVec);

    const rec: DetachedPartBodyRecord = { id, ownerKind, ownerPropUid, partId, halfExtents };
    this.detachedPartBodies.push(rec);
    return rec;
  }

  removeDetachedPartBody(id: JoltNS.BodyID): void {
    const idx = this.detachedPartBodies.findIndex((r) => r.id === id);
    if (idx < 0) return;
    this.detachedPartBodies.splice(idx, 1);
    this.bodyInterface.RemoveBody(id);
    this.bodyInterface.DestroyBody(id);
  }

  removeDetachedPartsForOwner(ownerKind: 'player' | 'parkedCar', ownerPropUid: string): void {
    for (let i = this.detachedPartBodies.length - 1; i >= 0; i--) {
      const rec = this.detachedPartBodies[i];
      if (rec.ownerKind === ownerKind && (ownerPropUid === '*' || rec.ownerPropUid === ownerPropUid)) {
        this.detachedPartBodies.splice(i, 1);
        this.bodyInterface.RemoveBody(rec.id);
        this.bodyInterface.DestroyBody(rec.id);
      }
    }
  }

  private clearAllDetachedPartBodies(ownerKind?: 'player' | 'parkedCar'): void {
    for (let i = this.detachedPartBodies.length - 1; i >= 0; i--) {
      const rec = this.detachedPartBodies[i];
      if (ownerKind && rec.ownerKind !== ownerKind) continue;
      this.detachedPartBodies.splice(i, 1);
      this.bodyInterface.RemoveBody(rec.id);
      this.bodyInterface.DestroyBody(rec.id);
    }
  }

  /** Copies pending impact events into caller array and clears internal queue (zero allocations). */
  consumeImpactEvents(out: ImpactEvent[]): number {
    const n = this.impactEvents.length;
    for (let i = 0; i < n; i++) out.push(this.impactEvents[i]);
    this.impactEvents.length = 0;
    return n;
  }

  /** Restores all broken lamp posts/hydrants and resets displaced parked cars cleanly. */
  resetDynamicProps(): void {
    for (let k = 0; k < BREAKABLE_PROP_KINDS.length; k++) {
      const pool = this.brokenPropsByKind[BREAKABLE_PROP_KINDS[k]];
      for (let i = 0; i < pool.length; i++) {
        this.bodyInterface.RemoveBody(pool[i].id);
        this.bodyInterface.DestroyBody(pool[i].id);
      }
      pool.length = 0;
    }
    this.brokenPropIds.clear();
    this.breakQueue.length = 0;
    this.ragdollBreakQueue.length = 0;
    this.impactEvents.length = 0;
    this.clearRagdolls();
    // Street-prop reset restores parked cars; player-detached bodywork stays with the player car.
    this.clearAllDetachedPartBodies('parkedCar');

    // Force full 3×3 chunk collider rebuild to restore intact props & parked cars.
    for (const rec of this.chunks.values()) {
      for (const id of rec.bodyIds) {
        this.breakableByBodyIdx.delete(id.GetIndex());
        this.parkedCarByBodyIdx.delete(id.GetIndex());
        this.bodyInterface.RemoveBody(id);
        this.bodyInterface.DestroyBody(id);
      }
    }
    for (const id of this.pendingRemoveBodies) {
      this.bodyInterface.RemoveBody(id);
      this.bodyInterface.DestroyBody(id);
    }
    this.pendingRemoveBodies.length = 0;
    this.chunks.clear();
    this.pendingAddKeys.length = 0;
    this.pendingRemoveKeys.length = 0;
    for (const s of this.shapeCache.values()) {
      s.Release();
    }
    this.shapeCache.clear();
    this.dynamicParkedCars.length = 0;
    this.parkedCarByUid.clear();
    this.lastCenterKey = '';
    this.debugDirty = true;
    this.updateChunkColliders(this.currPos.x, this.currPos.z, true);
  }

  /** DEV/verification helper: stages the player car behind a parked car at a given closing speed. */
  debugStagePlayerRam(propUid: string, speedKmh: number, distanceM = 7.5): boolean {
    const pc = this.dynamicParkedCars.find((c) => c.propUid === propUid);
    if (!pc) return false;
    const { Jolt } = this;
    const p = this.bodyInterface.GetPosition(pc.id);
    const q = this.bodyInterface.GetRotation(pc.id);
    const px = p.GetX(), pz = p.GetZ();
    const qx = q.GetX(), qy = q.GetY(), qz = q.GetZ(), qw = q.GetW();
    // Parked car forward = (0,0,1) rotated by its quaternion.
    const fx = 2 * (qx * qz + qw * qy);
    const fz = 1 - 2 * (qx * qx + qy * qy);
    const flen = Math.hypot(fx, fz) || 1;
    const nx = fx / flen;
    const nz = fz / flen;
    const speedMs = Math.max(0, speedKmh) / 3.6;
    this.scratchRVec.Set(px - nx * distanceM, 0.84, pz - nz * distanceM);
    this.scratchQuat.Set(qx, qy, qz, qw);
    this.scratchVec.Set(nx * speedMs, 0, nz * speedMs);
    const zeroAng = new Jolt.Vec3(0, 0, 0);
    this.bodyInterface.SetPositionRotationAndVelocity(
      this.carBodyId,
      this.scratchRVec,
      this.scratchQuat,
      this.scratchVec,
      zeroAng,
    );
    Jolt.destroy(zeroAng);
    this.bodyInterface.ActivateBody(this.carBodyId);
    this.currPos.set(px - nx * distanceM, 0.84, pz - nz * distanceM);
    this.prevPos.copy(this.currPos);
    this.currQuat.set(qx, qy, qz, qw);
    this.prevQuat.copy(this.currQuat);
    this.accumulator = 0;
    return true;
  }

  /** Spawns a 15-body articulated `PHYS_Pedestrian` ragdoll driven by Jolt SwingTwist constraints. */
  spawnRagdoll(
    pedId: number,
    rootX: number,
    rootY: number,
    rootZ: number,
    yaw: number,
    impact: Pick<
      PedestrianImpactData,
      'impactPointY' | 'launchVelX' | 'launchVelY' | 'launchVelZ' | 'angVelX' | 'angVelY' | 'angVelZ'
    >,
  ): boolean {
    if (this.disposed) return false;
    if (this.ragdolls.has(pedId)) this.removeRagdoll(pedId);

    const maxRagdolls = Math.max(1, CITY_CONFIG.pedestrians.maxRagdolls);
    while (this.ragdollOrder.length >= maxRagdolls) {
      const oldest = this.ragdollOrder.shift()!;
      this.removeRagdoll(oldest);
    }

    const { Jolt } = this;
    const count = PEDESTRIAN_RAGDOLL_CONTRACT.length;
    const groupFilter = new Jolt.GroupFilterTable(count);
    const groupId = this.nextRagdollGroupId++;

    // Disable self-collision between adjacent parent-child pairs and core torso/hip clusters.
    for (let i = 0; i < count; i++) {
      const spec = PEDESTRIAN_RAGDOLL_CONTRACT[i];
      if (spec.parentBone) {
        const pIdx = PEDESTRIAN_RAGDOLL_BODY_INDEX[spec.parentBone];
        if (pIdx !== undefined) groupFilter.DisableCollision(i, pIdx);
      }
    }
    const pelvisIdx = PEDESTRIAN_RAGDOLL_BODY_INDEX.pelvis;
    const thighLIdx = PEDESTRIAN_RAGDOLL_BODY_INDEX.thigh_l;
    const thighRIdx = PEDESTRIAN_RAGDOLL_BODY_INDEX.thigh_r;
    if (thighLIdx !== undefined && thighRIdx !== undefined) {
      groupFilter.DisableCollision(thighLIdx, thighRIdx);
    }
    if (pelvisIdx !== undefined && thighLIdx !== undefined) groupFilter.DisableCollision(pelvisIdx, thighLIdx);
    if (pelvisIdx !== undefined && thighRIdx !== undefined) groupFilter.DisableCollision(pelvisIdx, thighRIdx);

    const cosY = Math.cos(yaw);
    const sinY = Math.sin(yaw);
    const bodyIds: JoltNS.BodyID[] = [];
    const shapes: JoltNS.Shape[] = [];
    const bodies: JoltNS.Body[] = [];
    const constraints: JoltNS.Constraint[] = [];

    const armRot = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 0, 1), Math.PI * 0.5);
    const yawQuat = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 1, 0), yaw);
    const tmpQuat = new THREE.Quaternion();

    for (let i = 0; i < count; i++) {
      const spec = PEDESTRIAN_RAGDOLL_CONTRACT[i];
      const halfH = Math.max(0.02, spec.lengthM * 0.5);
      const shape = new Jolt.CapsuleShape(halfH, spec.radiusM);
      shapes.push(shape);

      const ox = spec.restOffset[0];
      const oy = spec.restOffset[1];
      const oz = spec.restOffset[2];
      const wx = rootX + ox * cosY + oz * sinY;
      // Ensure no capsule spawns penetrating below the ground/sidewalk surface.
      const wy = Math.max(rootY + spec.radiusM, rootY + oy);
      const wz = rootZ - ox * sinY + oz * cosY;

      tmpQuat.copy(yawQuat);
      if (spec.axis === 'x') tmpQuat.multiply(armRot);

      const settings = new Jolt.BodyCreationSettings(
        shape,
        new Jolt.RVec3(wx, wy, wz),
        new Jolt.Quat(tmpQuat.x, tmpQuat.y, tmpQuat.z, tmpQuat.w),
        Jolt.EMotionType_Dynamic,
        LAYER_MOVING,
      );
      settings.mOverrideMassProperties = Jolt.EOverrideMassProperties_CalculateInertia;
      settings.mMassPropertiesOverride.mMass = spec.massKg;
      settings.mFriction = 0.52;
      settings.mRestitution = 0.22;
      settings.mLinearDamping = 0.06;
      settings.mAngularDamping = 0.11;
      settings.mAllowSleeping = true;
      settings.mCollisionGroup = new Jolt.CollisionGroup(groupFilter, groupId, i);

      const body = this.bodyInterface.CreateBody(settings);
      const id = body.GetID();
      this.bodyInterface.AddBody(id, Jolt.EActivation_Activate);
      Jolt.destroy(settings);

      // Differential impulse distribution: struck core/pelvis takes full hit velocity while
      // distal limbs lag slightly so SwingTwist constraints produce realistic whip & follow-through.
      const isExtremity = spec.bone === 'hand_l' || spec.bone === 'hand_r' || spec.bone === 'foot_l' || spec.bone === 'foot_r';
      const isMidLimb = spec.bone === 'lowerarm_l' || spec.bone === 'lowerarm_r' || spec.bone === 'calf_l' || spec.bone === 'calf_r' || spec.bone === 'head';
      const heightDiff = Math.abs(wy - impact.impactPointY);
      const proximityScale = isExtremity
        ? 0.64
        : isMidLimb
          ? 0.78
          : 1.0 + Math.max(0, 0.35 - heightDiff * 0.4);
      const angScale = spec.bone === 'head' ? 1.35 : isExtremity ? 1.25 : 1.0;

      this.scratchVec.Set(
        impact.launchVelX * proximityScale,
        impact.launchVelY * (spec.bone === 'pelvis' || spec.bone === 'spine_02' ? 1.0 : isExtremity ? 0.82 : 0.9),
        impact.launchVelZ * proximityScale,
      );
      this.bodyInterface.SetLinearVelocity(id, this.scratchVec);
      this.scratchVec.Set(impact.angVelX * angScale, impact.angVelY * angScale, impact.angVelZ * angScale);
      this.bodyInterface.SetAngularVelocity(id, this.scratchVec);

      bodyIds.push(id);
      bodies.push(body);
      this.ragdollBodyIdx.set(id.GetIndex(), pedId);
    }

    // Link child bodies to their parent with SwingTwist constraints matching glTF extras.physics.
    for (let i = 0; i < count; i++) {
      const spec = PEDESTRIAN_RAGDOLL_CONTRACT[i];
      if (!spec.parentBone) continue;
      const pIdx = PEDESTRIAN_RAGDOLL_BODY_INDEX[spec.parentBone];
      if (pIdx === undefined) continue;

      const jx = rootX + spec.jointOffset[0] * cosY + spec.jointOffset[2] * sinY;
      const jy = rootY + spec.jointOffset[1];
      const jz = rootZ - spec.jointOffset[0] * sinY + spec.jointOffset[2] * cosY;

      const cs = new Jolt.SwingTwistConstraintSettings();
      cs.mSpace = Jolt.EConstraintSpace_WorldSpace;
      cs.mPosition1 = new Jolt.RVec3(jx, jy, jz);
      cs.mPosition2 = new Jolt.RVec3(jx, jy, jz);

      const twistAxis = spec.axis === 'x'
        ? new Jolt.Vec3(cosY, 0, -sinY)
        : new Jolt.Vec3(0, 1, 0);
      const planeAxis = spec.axis === 'x'
        ? new Jolt.Vec3(0, 1, 0)
        : new Jolt.Vec3(cosY, 0, -sinY);
      cs.mTwistAxis1 = twistAxis;
      cs.mTwistAxis2 = twistAxis;
      cs.mPlaneAxis1 = planeAxis;
      cs.mPlaneAxis2 = planeAxis;

      const swingMinDeg = spec.swingLimitDeg ? spec.swingLimitDeg[0] : -40;
      const swingMaxDeg = spec.swingLimitDeg ? spec.swingLimitDeg[1] : 40;
      const swingSpanDeg = Math.max(12, Math.min(135, (swingMaxDeg - swingMinDeg) * 0.5));
      const isHingeLike = spec.bone.startsWith('calf_') || spec.bone.startsWith('lowerarm_');
      const twistMaxDeg = spec.twistLimitDeg
        ? Math.max(5, Math.min(75, Math.max(Math.abs(spec.twistLimitDeg[0]), Math.abs(spec.twistLimitDeg[1]))))
        : 25;
      const swingRad = (swingSpanDeg * Math.PI) / 180;
      const twistRad = (twistMaxDeg * Math.PI) / 180;
      // Keep elbows/knees tighter laterally so they hinge naturally without sideways snapping.
      cs.mNormalHalfConeAngle = swingRad;
      cs.mPlaneHalfConeAngle = isHingeLike ? Math.min(swingRad * 0.25, 0.28) : swingRad * 0.72;
      cs.mTwistMinAngle = -twistRad;
      cs.mTwistMaxAngle = twistRad;

      const constraint = cs.Create(bodies[pIdx], bodies[i]);
      this.physicsSystem.AddConstraint(constraint);
      constraints.push(constraint);
      Jolt.destroy(cs);
      Jolt.destroy(twistAxis);
      Jolt.destroy(planeAxis);
    }

    this.ragdolls.set(pedId, { pedId, groupId, bodyIds, constraints, groupFilter, shapes });
    this.ragdollOrder.push(pedId);
    this.debugDirty = true;
    return true;
  }

  /** Destroys an active ragdoll's constraints, bodies, and collision filter cleanly. */
  removeRagdoll(pedId: number): boolean {
    const inst = this.ragdolls.get(pedId);
    if (!inst) return false;
    this.ragdolls.delete(pedId);
    const oi = this.ragdollOrder.indexOf(pedId);
    if (oi >= 0) this.ragdollOrder.splice(oi, 1);

    for (let i = 0; i < inst.constraints.length; i++) {
      this.physicsSystem.RemoveConstraint(inst.constraints[i]);
    }
    for (let i = 0; i < inst.bodyIds.length; i++) {
      const id = inst.bodyIds[i];
      this.ragdollBodyIdx.delete(id.GetIndex());
      this.bodyInterface.RemoveBody(id);
      this.bodyInterface.DestroyBody(id);
    }
    this.debugDirty = true;
    return true;
  }

  /** Destroys all active pedestrian ragdolls. */
  clearRagdolls(): void {
    const ids = [...this.ragdolls.keys()];
    for (let i = 0; i < ids.length; i++) {
      this.removeRagdoll(ids[i]);
    }
    this.ragdollOrder.length = 0;
    this.ragdollBodyIdx.clear();
    this.ragdollBreakQueue.length = 0;
  }

  getRagdollCount(): number {
    return this.ragdolls.size;
  }

  /** Reads the pelvis world pose for a ragdoll (zero allocations). */
  getRagdollRootPose(pedId: number, outPos: THREE.Vector3, outQuat: THREE.Quaternion): boolean {
    const inst = this.ragdolls.get(pedId);
    if (!inst || inst.bodyIds.length === 0) return false;
    this.getBodyWorldTransform(inst.bodyIds[0], outPos, outQuat);
    return true;
  }

  /** Reads world transforms for all 15 ragdoll bodies (zero allocations). */
  getRagdollBodyTransforms(
    pedId: number,
    outPositions: THREE.Vector3[],
    outQuaternions: THREE.Quaternion[],
  ): boolean {
    const inst = this.ragdolls.get(pedId);
    if (!inst) return false;
    for (let i = 0; i < inst.bodyIds.length; i++) {
      this.getBodyWorldTransform(inst.bodyIds[i], outPositions[i], outQuaternions[i]);
    }
    return true;
  }

  /** Writes the live player coupe oriented box & velocity into `out` (zero allocations). */
  getPlayerVehicleBox(out: PedestrianVehicleBox): void {
    out.id = 'player';
    out.x = this.currPos.x;
    out.y = this.currPos.y;
    out.z = this.currPos.z;
    out.fwdX = this.tmpFwd.x;
    out.fwdZ = this.tmpFwd.z;
    out.rightX = this.tmpRight.x;
    out.rightZ = this.tmpRight.z;
    out.halfWidth = PLAYER_HULL_SIZE[0] * 0.5;
    out.halfLength = PLAYER_HULL_SIZE[2] * 0.5;
    out.vx = this.tmpVel.x;
    out.vy = this.tmpVel.y;
    out.vz = this.tmpVel.z;
  }

  /** Returns active ragdoll body count (15 per ragdoll). */
  getRagdollBodyCount(): number {
    return this.ragdollBodyIdx.size;
  }

  getBodyWorldTransform(id: JoltNS.BodyID, outPos: THREE.Vector3, outQuat: THREE.Quaternion): void {
    const p = this.bodyInterface.GetPosition(id);
    const q = this.bodyInterface.GetRotation(id);
    outPos.set(p.GetX(), p.GetY(), p.GetZ());
    outQuat.set(q.GetX(), q.GetY(), q.GetZ(), q.GetW());
  }

  isBodyActive(id: JoltNS.BodyID): boolean {
    return this.bodyInterface.IsActive(id);
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    const { Jolt } = this;
    for (let k = 0; k < BREAKABLE_PROP_KINDS.length; k++) {
      const pool = this.brokenPropsByKind[BREAKABLE_PROP_KINDS[k]];
      for (let i = 0; i < pool.length; i++) {
        this.bodyInterface.RemoveBody(pool[i].id);
        this.bodyInterface.DestroyBody(pool[i].id);
      }
      pool.length = 0;
    }
    this.clearAllDetachedPartBodies();
    this.clearRagdolls();
    for (const rec of this.chunks.values()) {
      for (const id of rec.bodyIds) {
        this.bodyInterface.RemoveBody(id);
        this.bodyInterface.DestroyBody(id);
      }
    }
    for (const id of this.pendingRemoveBodies) {
      this.bodyInterface.RemoveBody(id);
      this.bodyInterface.DestroyBody(id);
    }
    this.pendingRemoveBodies.length = 0;
    this.chunks.clear();
    this.pendingAddKeys.length = 0;
    this.pendingRemoveKeys.length = 0;
    for (const s of this.shapeCache.values()) {
      s.Release();
    }
    this.shapeCache.clear();
    this.dynamicParkedCars.length = 0;
    this.parkedCarByUid.clear();
    this.breakableByBodyIdx.clear();
    this.parkedCarByBodyIdx.clear();
    this.physicsSystem.RemoveStepListener(this.vehicleStepListener);
    this.physicsSystem.RemoveConstraint(this.vehicleConstraint);
    Jolt.destroy(this.contactListener);
    Jolt.destroy(this.vehicleStepListener);
    Jolt.destroy(this.tireCallbacks);
    Jolt.destroy(this.collisionTester);
    this.bodyInterface.RemoveBody(this.carBodyId);
    this.bodyInterface.DestroyBody(this.carBodyId);
    this.bodyInterface.RemoveBody(this.groundBodyId);
    this.bodyInterface.DestroyBody(this.groundBodyId);
    Jolt.destroy(this.wheelRight);
    Jolt.destroy(this.wheelUp);
    Jolt.destroy(this.scratchRVec);
    Jolt.destroy(this.scratchVec);
    Jolt.destroy(this.scratchQuat);
    Jolt.destroy(this.joltInterface);
  }
}
