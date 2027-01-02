/**
 * Shared runtime/validation contract for the Blender-authored GTA IV-style pedestrian
 * (`scripts/generate_pedestrian.py` → `public/assets/characters/pedestrian_hero.glb`).
 *
 * Production conventions applied (see `docs/CHARACTER_CONVENTIONS.md`):
 *   - glTF axes: +Y up, +Z forward, +X = character left; 1 unit = 1 meter; feet at origin.
 *   - UE5 Mannequin-compatible skeleton naming (`pelvis`, `spine_01..03`, `neck_01`, `head`,
 *     `clavicle_l`, `upperarm_l`, `lowerarm_l`, `hand_l`, `thigh_l`, `calf_l`, `foot_l`,
 *     `ball_l`) with 3-joint fingers and lowercase `_l`/`_r` side suffixes.
 *   - A-pose bind/rest pose (~41 deg arm abduction), root bone at origin, identity rest transform.
 *   - One PBR atlas material (`M_Ped_Atlas`) with BC + ORM textures, UVs, single-sided opaque.
 *   - Named bone-parented `SOCKET_*` empties, 15-body `PHYS_Pedestrian` capsule contract, and
 *     LOD0/LOD1/LOD2 GLBs sharing the same skeleton, sockets, atlas, and eight animation clips.
 *   - Car-local driver anchors use the glTF car-local space of `sports_coupe_hero.glb`.
 */
export const PEDESTRIAN_ASSET_VERSION = 2;
export const PEDESTRIAN_RIG_PROFILE = 'Humanoid_A_Pose_UE5_Compatible';
export const PEDESTRIAN_SKELETON_NAME = 'SKEL_Pedestrian';
export const PEDESTRIAN_PHYSICS_ASSET_NAME = 'PHYS_Pedestrian';
export const PEDESTRIAN_MATERIAL_NAME = 'M_Ped_Atlas';

export const PEDESTRIAN_GLB_URL = '/assets/characters/pedestrian_hero.glb';
export const PEDESTRIAN_LOD_URLS = {
  0: '/assets/characters/pedestrian_hero.glb',
  1: '/assets/characters/pedestrian_lod1.glb',
  2: '/assets/characters/pedestrian_lod2.glb',
} as const;
export type PedestrianLodLevel = keyof typeof PEDESTRIAN_LOD_URLS;

export const PEDESTRIAN_ACTIONS = [
  'Idle',
  'Walk',
  'Run',
  'EnterCar',
  'SitCar',
  'ExitCar',
  'SteerCar',
  'Ragdoll',
] as const;
export type PedestrianAction = (typeof PEDESTRIAN_ACTIONS)[number];

export const PEDESTRIAN_ACTION_DURATIONS_S: Readonly<Record<PedestrianAction, number>> = {
  Idle: 2.0,
  Walk: 1.0,
  Run: 0.7,
  EnterCar: 2.0,
  SitCar: 2.0,
  ExitCar: 2.0,
  SteerCar: 2.4,
  Ragdoll: 1.5,
};

export const PEDESTRIAN_LOOP_ACTIONS: readonly PedestrianAction[] = [
  'Idle',
  'Walk',
  'Run',
  'SitCar',
  'SteerCar',
];

export const PEDESTRIAN_DIGIT_NAMES = ['thumb', 'index', 'middle', 'ring', 'pinky'] as const;
export const PEDESTRIAN_FINGER_BONES_PER_HAND = 15;
export type PedestrianDigitName = (typeof PEDESTRIAN_DIGIT_NAMES)[number];

/** 15 finger bones per hand (`thumb_01_l` … `pinky_03_l`). */
export function getPedestrianFingerBones(side: 'l' | 'r'): string[] {
  const bones: string[] = [];
  for (const digit of PEDESTRIAN_DIGIT_NAMES) {
    for (const segment of ['01', '02', '03']) bones.push(`${digit}_${segment}_${side}`);
  }
  return bones;
}

const BASE_BONE_NAMES = ['root', 'pelvis', 'spine_01', 'spine_02', 'spine_03', 'neck_01', 'head'] as const;
const CORE_LIMB_BONES = (side: 'l' | 'r') => [
  `clavicle_${side}`,
  `upperarm_${side}`,
  `lowerarm_${side}`,
  `hand_${side}`,
  ...getPedestrianFingerBones(side),
  `thigh_${side}`,
  `calf_${side}`,
  `foot_${side}`,
  `ball_${side}`,
];
export const PEDESTRIAN_BONE_NAMES: readonly string[] = [
  ...BASE_BONE_NAMES,
  ...CORE_LIMB_BONES('l'),
  ...CORE_LIMB_BONES('r'),
];

export const PEDESTRIAN_PART_NODES = [
  'SK_Ped_Body_LOD0',
  'SK_Ped_Head_LOD0',
  'SK_Ped_Arm_L_LOD0',
  'SK_Ped_Arm_R_LOD0',
  'SK_Ped_Leg_L_LOD0',
  'SK_Ped_Leg_R_LOD0',
] as const;
export type PedestrianPartNode = (typeof PEDESTRIAN_PART_NODES)[number];

export const PEDESTRIAN_DETACH_JOINTS = [
  'neck_01',
  'shoulder_l',
  'shoulder_r',
  'hip_l',
  'hip_r',
] as const;
export type PedestrianDetachJoint = (typeof PEDESTRIAN_DETACH_JOINTS)[number];

export interface PedestrianDetachSpec {
  node: PedestrianPartNode;
  joint: PedestrianDetachJoint;
  /** Bones that deform this mesh part; hiding the node leaves a sealed stump socket on the body. */
  weightedBones: readonly string[];
}

export const PEDESTRIAN_DETACHABLE_PARTS: readonly PedestrianDetachSpec[] = [
  { node: 'SK_Ped_Head_LOD0', joint: 'neck_01', weightedBones: ['head'] },
  {
    node: 'SK_Ped_Arm_L_LOD0',
    joint: 'shoulder_l',
    weightedBones: ['upperarm_l', 'lowerarm_l', 'hand_l', ...getPedestrianFingerBones('l')],
  },
  {
    node: 'SK_Ped_Arm_R_LOD0',
    joint: 'shoulder_r',
    weightedBones: ['upperarm_r', 'lowerarm_r', 'hand_r', ...getPedestrianFingerBones('r')],
  },
  {
    node: 'SK_Ped_Leg_L_LOD0',
    joint: 'hip_l',
    weightedBones: ['thigh_l', 'calf_l', 'foot_l', 'ball_l'],
  },
  {
    node: 'SK_Ped_Leg_R_LOD0',
    joint: 'hip_r',
    weightedBones: ['thigh_r', 'calf_r', 'foot_r', 'ball_r'],
  },
] as const;

export const PEDESTRIAN_BODY_WEIGHTED_BONES: readonly string[] = [
  'pelvis',
  'spine_01',
  'spine_02',
  'spine_03',
  'neck_01',
];

export const PEDESTRIAN_SOCKETS = [
  { name: 'SOCKET_Head', bone: 'head', role: 'hat/head attachment' },
  { name: 'SOCKET_Neck', bone: 'neck_01', role: 'head detach socket' },
  { name: 'SOCKET_Shoulder_L', bone: 'upperarm_l', role: 'left arm detach socket' },
  { name: 'SOCKET_Shoulder_R', bone: 'upperarm_r', role: 'right arm detach socket' },
  { name: 'SOCKET_Hip_L', bone: 'thigh_l', role: 'left leg detach socket' },
  { name: 'SOCKET_Hip_R', bone: 'thigh_r', role: 'right leg detach socket' },
  { name: 'SOCKET_Hand_L', bone: 'hand_l', role: 'left palm/weapon attach' },
  { name: 'SOCKET_Hand_R', bone: 'hand_r', role: 'right palm/weapon attach' },
  { name: 'SOCKET_Foot_L', bone: 'foot_l', role: 'left foot attach' },
  { name: 'SOCKET_Foot_R', bone: 'foot_r', role: 'right foot attach' },
  { name: 'SOCKET_Back', bone: 'spine_03', role: 'back/gear attach' },
] as const;

export const PEDESTRIAN_PHYSICS_BODIES = [
  'pelvis',
  'spine_02',
  'head',
  'upperarm_l',
  'lowerarm_l',
  'hand_l',
  'upperarm_r',
  'lowerarm_r',
  'hand_r',
  'thigh_l',
  'calf_l',
  'foot_l',
  'thigh_r',
  'calf_r',
  'foot_r',
] as const;

export const PEDESTRIAN_PHYSICS_BODY_NAMES = PEDESTRIAN_PHYSICS_BODIES;
export const PEDESTRIAN_PHYSICS_TOTAL_MASS_KG = 72.2;

export const PEDESTRIAN_BUDGET = {
  triangles: 5372,
  lods: {
    0: { triangles: 5372, maxTriangleRatio: 1.0 },
    1: { triangles: 2466, maxTriangleRatio: 0.55 },
    2: { triangles: 1178, maxTriangleRatio: 0.3 },
  },
  maxTriangles: 9000,
  materials: 1,
  materialChannels: 9,
  maxMaterials: 1,
  bones: 53,
  maxBones: 64,
  fingerJointsPerHand: 15,
  physicsBodies: 15,
  physicsTotalMassKg: 72.2,
  sockets: 11,
} as const;

export const PEDESTRIAN_ATLAS = {
  material: PEDESTRIAN_MATERIAL_NAME,
  grid: [4, 4] as const,
  resolution: [512, 512] as const,
  baseColorSource: 'output/textures/T_Ped_Atlas_BC.png',
  ormSource: 'output/textures/T_Ped_Atlas_ORM.png',
  channelPacking: 'ORM (R=AO, G=Roughness, B=Metallic)',
  textureNames: ['T_Ped_Atlas_BC', 'T_Ped_Atlas_ORM'] as const,
} as const;

export const PEDESTRIAN_REST_POSE = {
  pose: 'A-pose',
  armAbductionDeg: 40.92,
  heightM: 1.752,
  boundsGltf: {
    min: [-0.6199, 0.0005, -0.16] as const,
    max: [0.6199, 1.752, 0.235] as const,
  },
  units: 'meters',
  upAxis: '+Y',
  forwardAxis: '+Z',
  fps: 30,
} as const;

/** Driver workspace + animation anchors in glTF car-local space. */
export const PEDESTRIAN_DRIVER_FIT = {
  /** Raised, forward-set steering pivot (hero coupe cockpit revision: rim bottom clears the knees). */
  steeringWheelPivotGltf: [-0.36, 0.905, 0.34] as const,
  steeringColumnPitchDeg: -68,
  steeringWheelRadiusM: 0.172,
  /** Radial offset from the rim centerline to the palm center (rim tube + palm half-thickness). */
  steeringHandOutwardClearanceM: 0.06,
  /** Wrist-to-palm distance along the hand bone used by the grip solver. */
  steeringHandPalmAlongM: 0.075,
  steeringMaxDeg: 28,
  seatCushionTopYM: 0.445,
  floorTopYM: 0.28,
  roofInteriorMinYM: 1.36,
  /**
   * Seated root: the pelvis/butt compresses ~3 cm into the cushion foam so the hips sit
   * 10.5 cm above the cushion top; torso reclined 25° and knees tucked under the raised wheel.
   */
  seatedRootGltf: [-0.36, -0.39, -0.08] as const,
  /**
   * Root outside the negative-X driver door (`door_L` hinge at X = -0.86), facing forward (+Z).
   * `EnterCar` / `ExitCar` assume the door is already open; there is no handle grasp phase.
   */
  outsideRootGltf: [-1.28, 0.0, -0.4] as const,
  outsideYawDeg: 0,
  /** Door handle reference position (unchanged on the open door panel). */
  doorHandleGltf: [-0.88, 0.81, -0.46] as const,
  entryDoorSide: -1,
  seatedHeadTopYM: 1.331,
  seatedHeadroomM: 0.029,
  /** Authored in-place locomotion speeds from stride / stance / duration. */
  walkSpeedMS: 1.31,
  runSpeedMS: 4.08,
  /** Seated mesh bounds at `SitCar` frame 1 (glTF car-local). */
  seatedBoundsMinGltf: [-0.7293, 0.2804, -0.4312] as const,
  seatedBoundsMaxGltf: [0.0081, 1.331, 0.8967] as const,
} as const;

function steeringWheelPlanePoint(
  side: 'L' | 'R',
  angleDeg: number,
  radiusM: number,
): readonly [number, number, number] {
  const s = side === 'L' ? 1 : -1;
  const a = (angleDeg * Math.PI) / 180;
  const localX = s * radiusM * Math.cos(a);
  const localZ = -s * radiusM * Math.sin(a);
  const theta = (PEDESTRIAN_DRIVER_FIT.steeringColumnPitchDeg * Math.PI) / 180;
  const cosT = Math.cos(theta);
  const sinT = Math.sin(theta);
  const [px, py, pz] = PEDESTRIAN_DRIVER_FIT.steeringWheelPivotGltf;
  return [px + localX, py - localZ * sinT, pz + localZ * cosT] as const;
}

/**
 * Grip centre on the hero coupe's steering rim centerline for a given steering angle.
 * Matches the coupe's `steering_wheel_pivot` rotation (`-68°` about +X) and its local +Y column axis.
 */
export function computePedestrianSteeringGrip(
  side: 'L' | 'R',
  angleDeg: number,
): readonly [number, number, number] {
  return steeringWheelPlanePoint(side, angleDeg, PEDESTRIAN_DRIVER_FIT.steeringWheelRadiusM);
}

/**
 * Palm centre resting on the outer surface of the steering rim (radially offset by
 * `steeringHandOutwardClearanceM`) so the palm/fingers wrap the torus without embedding in it.
 */
export function computePedestrianSteeringPalmCenter(
  side: 'L' | 'R',
  angleDeg: number,
): readonly [number, number, number] {
  return steeringWheelPlanePoint(
    side,
    angleDeg,
    PEDESTRIAN_DRIVER_FIT.steeringWheelRadiusM + PEDESTRIAN_DRIVER_FIT.steeringHandOutwardClearanceM,
  );
}
