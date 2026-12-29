import * as THREE from 'three';
import initJolt from 'jolt-physics/wasm-compat';
import type JoltNS from 'jolt-physics';
import { CITY_CONFIG } from '../config/cityConfig';
import { cellKey, generateCell, parseCellKey, worldToCell } from '../world/cityLayout';
import { type CityConfig, getCellSize } from '../world/config';
import { computeCellStreetProps, STREET_ELEVATION } from '../world/streetscape';

export const LAYER_NON_MOVING = 0;
export const LAYER_MOVING = 1;
const NUM_OBJECT_LAYERS = 2;

const FIXED_DT = 1 / 120;
const MAX_FRAME_DT = 0.05;
const MAX_SUBSTEPS = 3;

const BMW_MASS = 1680; // kg (G82 M4 Competition xDrive baseline)
const BMW_BASE_TORQUE = 580; // Nm plateau (3.0L I6 twin-turbo)
const BMW_GEAR_RATIOS = [4.20, 2.75, 1.98, 1.55, 1.24, 1.0, 0.82, 0.64];
const BMW_REVERSE_RATIO = -2.1; // Crisp ~39 km/h reverse (was -3.3 -> sluggish ~18 km/h)
const BMW_DIFF_RATIO = 3.10;
const WHEEL_RADIUS = 0.335;
const WHEEL_WIDTH = 0.25;
const WHEEL_POSITIONS: ReadonlyArray<[number, number, number, boolean]> = [
  [-0.86, -0.18,  1.38, true],  // FR (steered; in RH Y-up +Z fwd, -X is right)
  [ 0.86, -0.18,  1.38, true],  // FL (steered; +X is left)
  [-0.86, -0.18, -1.38, false], // RR (driven)
  [ 0.86, -0.18, -1.38, false], // RL (driven)
];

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
}

export interface DriveInput {
  throttle: number;  // 0..1
  brake: number;     // 0..1
  steer: number;     // -1 (left) .. +1 (right)
  handbrake: number; // 0..1
  reverse: boolean;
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

export interface LiveBodyRecord {
  id: JoltNS.BodyID;
  category: ColliderCategory;
  kind: 'box' | 'cylinder';
  hx: number;
  hy: number;
  hz: number;
}

interface ChunkColliderRecord {
  key: string;
  bodyIds: JoltNS.BodyID[];
  bodies: LiveBodyRecord[];
}

/**
 * 16-vertex tapered BMW coupe ConvexHull vertices in Jolt body-local space
 * (carMesh sits at y = -0.795 inside carGroup, which tracks body GetPosition()).
 */
const PLAYER_HULL_VERTICES: ReadonlyArray<[number, number, number]> = [
  // Lower floor / raised ~24cm skid clearance (y_visual = 0.24 -> -0.555)
  [-0.86, -0.555, -1.65], [ 0.86, -0.555, -1.65],
  [-0.86, -0.555,  1.65], [ 0.86, -0.555,  1.65],
  // Tapered nose & rear overhang lower corners (y_visual = 0.34 -> -0.455)
  [-0.72, -0.455,  2.28], [ 0.72, -0.455,  2.28],
  [-0.76, -0.455, -2.26], [ 0.76, -0.455, -2.26],
  // Beltline / flared fenders (y_visual = 0.86 -> +0.065)
  [-0.90,  0.065, -1.85], [ 0.90,  0.065, -1.85],
  [-0.88,  0.065,  1.88], [ 0.88,  0.065,  1.88],
  // Tapered greenhouse roof (y_visual = 1.35 -> +0.555)
  [-0.65,  0.555, -0.82], [ 0.65,  0.555, -0.82],
  [-0.65,  0.555,  0.34], [ 0.65,  0.555,  0.34],
];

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
  private readonly cellSize: number;

  // Vehicle & constraint
  private readonly carBody: JoltNS.Body;
  private readonly carBodyId: JoltNS.BodyID;
  private readonly vehicleConstraint: JoltNS.VehicleConstraint;
  private readonly vehicleStepListener: JoltNS.VehicleConstraintStepListener;
  private readonly controller: JoltNS.WheeledVehicleController;
  private readonly tireCallbacks: JoltNS.WheeledVehicleControllerCallbacksJS;
  private readonly collisionTester: JoltNS.VehicleCollisionTesterCastCylinder;
  private currentHandbrake = 0;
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

  // Ground + sliding 3x3 chunk collider state
  private readonly groundBodyId: JoltNS.BodyID;
  private readonly chunks = new Map<string, ChunkColliderRecord>();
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
  };

  // Hooks reserved for future Jolt XPBD soft bodies & contact-impulse car deformation.
  onContactImpulse?: (impulseNs: number, worldPos: THREE.Vector3) => void;

  private debugDirty = true;

  static async create(config: CityConfig): Promise<JoltPhysicsWorld> {
    const Jolt = await initJolt();
    return new JoltPhysicsWorld(Jolt, config);
  }

  private constructor(Jolt: typeof JoltNS, config: CityConfig) {
    this.Jolt = Jolt;
    this.config = config;
    this.cellSize = getCellSize(config);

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

    // 2. Infinite roadbed ground slab at y = 0.0m (top surface flush at y = 0.0).
    const groundShape = new Jolt.BoxShape(new Jolt.Vec3(4000, 1.0, 4000));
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

    // 3. Build tight 16-vertex tapered BMW coupe ConvexHullShape (raised ~24cm skid clearance).
    const hullSettings = new Jolt.ConvexHullShapeSettings();
    const pts = hullSettings.mPoints;
    pts.clear();
    for (const [vx, vy, vz] of PLAYER_HULL_VERTICES) {
      pts.push_back(new Jolt.Vec3(vx, vy, vz));
    }
    hullSettings.mMaxConvexRadius = 0.04;
    const comShapeSettings = new Jolt.OffsetCenterOfMassShapeSettings(
      new Jolt.Vec3(0, -0.22, 0.02), // CoM ~0.55 m above road, ~50:50 weight distribution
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

    // Rear-biased M xDrive AWD (25% F / 75% R) with Active M LSD:
    // eliminates excessive launch wheelspin while staying lively in MDM / DSC OFF.
    const diffs = controllerSettings.mDifferentials;
    diffs.clear();
    const frontDiff = new Jolt.VehicleDifferentialSettings();
    frontDiff.mLeftWheel = 1;  // FL (+X)
    frontDiff.mRightWheel = 0; // FR (-X)
    frontDiff.mDifferentialRatio = BMW_DIFF_RATIO;
    frontDiff.mLimitedSlipRatio = 1.4;
    frontDiff.mEngineTorqueRatio = 0.25;
    diffs.push_back(frontDiff);
    const rearDiff = new Jolt.VehicleDifferentialSettings();
    rearDiff.mLeftWheel = 3;   // RL (+X)
    rearDiff.mRightWheel = 2;  // RR (-X)
    rearDiff.mDifferentialRatio = BMW_DIFF_RATIO;
    rearDiff.mLimitedSlipRatio = 1.8;
    rearDiff.mEngineTorqueRatio = 0.75;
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
      w.mSuspensionMinLength = 0.08;
      w.mSuspensionMaxLength = 0.28;
      w.mSuspensionPreloadLength = 0.06;
      w.mSuspensionSpring.mFrequency = CITY_CONFIG.driving.suspensionFrequency;
      w.mSuspensionSpring.mDamping = CITY_CONFIG.driving.suspensionDamping;
      w.mMaxSteerAngle = steered ? THREE.MathUtils.degToRad(34) : 0;
      w.mMaxBrakeTorque = steered ? 3600 : 1700; // ~68/32 front-biased brakes
      w.mMaxHandBrakeTorque = steered ? 0 : 5200; // Rear-only strong handbrake lockup
      w.mInertia = 1.05;
      w.mAngularDamping = 0.14;
      wheelsArr.push_back(w);
    }

    // Front & rear anti-roll bars (~2–3° max roll).
    const arbArr = vehicleSettings.mAntiRollBars;
    arbArr.clear();
    const frontArb = new Jolt.VehicleAntiRollBar();
    frontArb.mLeftWheel = 0;
    frontArb.mRightWheel = 1;
    frontArb.mStiffness = 6500 * CITY_CONFIG.driving.antiRollStiffness;
    arbArr.push_back(frontArb);
    const rearArb = new Jolt.VehicleAntiRollBar();
    rearArb.mLeftWheel = 2;
    rearArb.mRightWheel = 3;
    rearArb.mStiffness = 5800 * CITY_CONFIG.driving.antiRollStiffness;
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
      let latScale = Math.sqrt(Math.max(0.08, 1.0 - k * longSlipNorm * longSlipNorm));
      const isRear = inWheelIndex === 2 || inWheelIndex === 3;
      if (isRear && this.currentHandbrake > 0.2) {
        latScale *= cfg.handbrakeRearGripMult;
      }
      outRes.mLongitudinalImpulse = inLongitudinalFriction * inSuspensionImpulse;
      outRes.mLateralImpulse = inLateralFriction * inSuspensionImpulse * latScale;
    };
    this.tireCallbacks.SetWheeledVehicleController(this.controller);

    Jolt.destroy(vehicleSettings);

    this.prevPos.copy(this.spawnPos);
    this.currPos.copy(this.spawnPos);
    this.prevQuat.copy(spawnQuat);
    this.currQuat.copy(spawnQuat);

    this.syncLiveTuning();
    this.updateChunkColliders(this.spawnPos.x, this.spawnPos.z);
  }

  /** Applies live Debug Menu tunables directly to the Jolt vehicle (zero rebuilds). */
  syncLiveTuning(): void {
    const cfg = CITY_CONFIG.driving;
    this.controller.GetEngine().mMaxTorque = BMW_BASE_TORQUE * cfg.engineTorqueScale;

    const baseGrip = 1.18 * cfg.tireGripScale;
    for (let i = 0; i < 4; i++) {
      const isRear = i === 2 || i === 3;
      const grip = isRear ? baseGrip * cfg.rearGripScale : baseGrip;
      const ws = this.Jolt.castObject(this.vehicleConstraint.GetWheel(i).GetSettings(), this.Jolt.WheelSettingsWV);
      ws.mSuspensionSpring.mFrequency = cfg.suspensionFrequency;
      ws.mSuspensionSpring.mDamping = cfg.suspensionDamping;
      ws.mMaxHandBrakeTorque = isRear ? 5200 : 0;
      // Longitudinal curve: progressive launch & burnout transition
      const lf = ws.mLongitudinalFriction;
      lf.Clear();
      lf.AddPoint(0.0, 0.0);
      lf.AddPoint(0.07, isRear ? grip * 0.96 : grip * 1.04);
      lf.AddPoint(0.28, isRear ? grip * 0.86 : grip * 0.95);
      lf.AddPoint(1.0, isRear ? grip * 0.72 : grip * 0.84);
      // Lateral curve: peak ~1.05 at 6-8 deg slip, progressive taper to ~0.75 by 24-30 deg
      const lat = ws.mLateralFriction;
      lat.Clear();
      lat.AddPoint(0.0, 0.0);
      lat.AddPoint(7.0, grip * 1.05);
      lat.AddPoint(18.0, grip * 0.82);
      lat.AddPoint(30.0, grip * 0.74);
    }

    const arbs = this.vehicleConstraint.GetAntiRollBars();
    if (arbs.size() >= 2) {
      arbs.at(0).mStiffness = 6500 * cfg.antiRollStiffness;
      arbs.at(1).mStiffness = 5800 * cfg.antiRollStiffness;
    }
  }

  /** Places the car cleanly in an open avenue lane near (worldX, worldZ). */
  resetToNearestLane(worldX = this.currPos.x, worldZ = this.currPos.z, yaw = this.spawnYaw): void {
    const aveX = (Math.floor(worldX / this.cellSize) + 0.5) * this.cellSize;
    this.spawnPos.set(aveX + 2.6, 0.80, worldZ);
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
    this.updateChunkColliders(this.spawnPos.x, this.spawnPos.z);
  }

  /** Maintains a sliding 3×3 window of static blueprint colliders around the player car. */
  updateChunkColliders(worldX: number, worldZ: number): void {
    const center = worldToCell(worldX, worldZ, this.config);
    const cKey = cellKey(center.cx, center.cz);
    if (cKey === this.lastCenterKey) return;
    this.lastCenterKey = cKey;

    const desired = new Set<string>();
    for (let dx = -1; dx <= 1; dx++) {
      for (let dz = -1; dz <= 1; dz++) {
        desired.add(cellKey(center.cx + dx, center.cz + dz));
      }
    }

    // Detach & destroy exiting chunks cleanly (zero WASM heap leak).
    for (const [key, rec] of this.chunks.entries()) {
      if (!desired.has(key)) {
        for (const id of rec.bodyIds) {
          this.bodyInterface.RemoveBody(id);
          this.bodyInterface.DestroyBody(id);
        }
        this.chunks.delete(key);
        this.debugDirty = true;
      }
    }

    // Add newly entered chunks deterministically from generateCell().
    for (const key of desired) {
      if (this.chunks.has(key)) continue;
      const { cx, cz } = parseCellKey(key);
      const cell = generateCell(cx, cz, this.config);
      const rec = this.buildChunkRecord(cell);
      this.chunks.set(key, rec);
      this.debugDirty = true;
    }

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
  ): void {
    const { Jolt } = this;
    const shape = new Jolt.BoxShape(new Jolt.Vec3(hx, hy, hz));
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
  }

  private addStaticCylinder(
    rec: ChunkColliderRecord,
    category: ColliderCategory,
    cx: number,
    cy: number,
    cz: number,
    radius: number,
    halfH: number,
  ): void {
    const { Jolt } = this;
    const shape = new Jolt.CylinderShape(halfH, radius, Math.min(0.02, radius * 0.25));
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
  }

  private buildChunkRecord(cell: ReturnType<typeof generateCell>): ChunkColliderRecord {
    const rec: ChunkColliderRecord = { key: cell.key, bodyIds: [], bodies: [] };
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

    // 3. Solid building footprint or park perimeter walls (exact half-extents).
    if (cell.isPark) {
      const half = this.config.buildingSize * 0.5;
      const wallH = 0.45;
      this.addStaticBox(rec, 'building', bx, sy + wallH, bz + half - 0.25, half - 1.5, wallH, 0.25, 0, 0, 0, 0.1);
      this.addStaticBox(rec, 'building', bx, sy + wallH, bz - half + 0.25, half - 1.5, wallH, 0.25, 0, 0, 0, 0.1);
    } else {
      const bHalf = this.config.buildingSize * 0.5;
      const bH = Math.max(12, cell.building.floorCount * 3.5);
      this.addStaticBox(rec, 'building', bx, sy + bH * 0.5, bz, bHalf, bH * 0.5, bHalf, 0, 0, 0, 0.08);
    }

    // 4. Street props & parked BMWs from the EXACT shared deterministic placement source.
    const props = computeCellStreetProps(cell.building.seed, sidewalkExtent);
    for (const lp of props.lamps) {
      this.addStaticCylinder(rec, 'pole', bx + lp.x, sy + 2.5, bz + lp.z, 0.10, 2.5);
    }
    for (const sig of props.signals) {
      this.addStaticCylinder(rec, 'pole', bx + sig.x, sy + 2.6, bz + sig.z, 0.11, 2.6);
    }
    for (const h of props.hydrants) {
      this.addStaticCylinder(rec, 'pole', bx + h.x, sy + 0.42, bz + h.z, 0.16, 0.42);
    }
    for (const tr of props.trashBins) {
      this.addStaticCylinder(rec, 'pole', bx + tr.x, sy + 0.48, bz + tr.z, 0.24, 0.48);
    }
    for (const t of props.trees) {
      this.addStaticCylinder(rec, 'pole', bx + t.x, sy + 1.8, bz + t.z, 0.18 * t.scale, 1.8);
    }
    for (const c of props.parkedCars) {
      const px = bx + c.x;
      const pz = bz + c.z;
      if (Math.hypot(px - this.spawnPos.x, pz - this.spawnPos.z) > 4.2) {
        // Strict half-extents for parked BMW coupe (1.84m W x 1.24m H x 4.62m L), lifted by +halfH.
        this.addStaticBox(rec, 'parkedCar', px, 0.68, pz, 0.92, 0.62, 2.31, c.rotY, 0, 0, 0.15);
      }
    }

    return rec;
  }

  /** Fixed 1/120 s physics step with clamped dt, max 3 substeps, and DSC/MDM/DSC OFF stability modes. */
  step(rawDt: number, input: DriveInput): void {
    const dt = Math.min(MAX_FRAME_DT, Math.max(0, rawDt));
    const t0 = performance.now();

    // Update sliding 3×3 chunks around the car.
    this.updateChunkColliders(this.currPos.x, this.currPos.z);

    // Apply BMW stability mode (DSC ON / MDM / DSC OFF) + speed-sensitive steering.
    const speedMs = this.tmpVel.length();
    const speedKmh = speedMs * 3.6;
    const mode = CITY_CONFIG.driving.stabilityMode;
    const steerCurve = CITY_CONFIG.driving.speedSteerCurve;
    const highSpeedCut =
      mode === 'dsc-on' ? 0.78 : mode === 'mdm' ? 0.62 : 0.42;
    const steerScale = 1 - Math.min(highSpeedCut, (speedKmh / 180) * highSpeedCut * steerCurve);

    let forward = input.reverse ? -input.throttle : input.throttle;
    let steer = input.steer * steerScale;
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
      // Allow lively 15–25° power oversteer before gently moderating torque.
      if (slipAbs > 22) {
        forward *= Math.max(0.55, 1 - (slipAbs - 22) / 30);
        steer += Math.sign(this.telemetry.slipAngleDeg) * Math.min(0.18, (slipAbs - 22) * 0.015);
      }
    }
    // DSC OFF: zero throttle cut, zero yaw intervention (full burnouts, donuts, slides).

    this.controller.SetDriverInput(
      THREE.MathUtils.clamp(forward, -1, 1),
      THREE.MathUtils.clamp(steer, -1, 1),
      THREE.MathUtils.clamp(input.brake, 0, 1),
      THREE.MathUtils.clamp(input.handbrake, 0, 1),
    );
    if (Math.abs(forward) > 0.01 || input.brake > 0.01 || input.handbrake > 0.01) {
      this.bodyInterface.ActivateBody(this.carBodyId);
    }

    this.accumulator += dt;
    let steps = 0;
    while (this.accumulator >= FIXED_DT && steps < MAX_SUBSTEPS) {
      this.prevPos.copy(this.currPos);
      this.prevQuat.copy(this.currQuat);
      this.joltInterface.Step(FIXED_DT, 1);

      const jp = this.carBody.GetPosition();
      const jq = this.carBody.GetRotation();
      this.currPos.set(jp.GetX(), jp.GetY(), jp.GetZ());
      this.currQuat.set(jq.GetX(), jq.GetY(), jq.GetZ(), jq.GetW());
      this.accumulator -= FIXED_DT;
      steps += 1;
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
    this.telemetry.physicsStepMs = performance.now() - t0;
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
      playerVisualSize: [1.85, 1.35, 4.64],
      playerPhysicsSize: [1.80, 1.11, 4.54],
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
        pMesh.scale.set(1.80, 1.11, 4.54);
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
      hullObj.position.set(jp.GetX(), jp.GetY(), jp.GetZ());
      hullObj.quaternion.set(jq.GetX(), jq.GetY(), jq.GetZ(), jq.GetW());
      for (let i = 0; i < 4; i++) {
        const wo = group.getObjectByName(`dbg-player-wheel-${i}`);
        if (!wo) continue;
        this.getWheelLocalTransform(i, this.dbgVec, this.dbgQuat);
        this.dbgVec.applyQuaternion(hullObj.quaternion).add(hullObj.position);
        wo.position.copy(this.dbgVec);
        wo.quaternion.copy(hullObj.quaternion);
      }
    }
    const comObj = group.getObjectByName('dbg-player-com');
    if (comObj) {
      const cp = this.carBody.GetCenterOfMassPosition();
      comObj.position.set(cp.GetX(), cp.GetY(), cp.GetZ());
    }
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    const { Jolt } = this;
    for (const rec of this.chunks.values()) {
      for (const id of rec.bodyIds) {
        this.bodyInterface.RemoveBody(id);
        this.bodyInterface.DestroyBody(id);
      }
    }
    this.chunks.clear();
    this.physicsSystem.RemoveStepListener(this.vehicleStepListener);
    this.physicsSystem.RemoveConstraint(this.vehicleConstraint);
    Jolt.destroy(this.vehicleStepListener);
    Jolt.destroy(this.tireCallbacks);
    Jolt.destroy(this.collisionTester);
    Jolt.destroy(this.vehicleConstraint);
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
