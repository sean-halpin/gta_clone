/**
 * Shared runtime/validation contract for the Blender-authored GTA IV-style pedestrian
 * (`scripts/generate_pedestrian.py` → `public/assets/characters/pedestrian_hero.glb`).
 *
 * Coordinate contract (matches `public/assets/cars/sports_coupe_hero.glb` mesh space):
 *   glTF: +Z forward, +Y up, +X = character left; standing rig origin at the feet, ground Y = 0.
 *   Car-local driver anchors below are in that same glTF car-local space so `EnterCar`,
 *   `SitCar`, `ExitCar`, and `SteerCar` align directly to the coupe's driver seat and wheel.
 */
export const PEDESTRIAN_ASSET_VERSION = 1;
export const PEDESTRIAN_GLB_URL = '/assets/characters/pedestrian_hero.glb';

export const PEDESTRIAN_ACTIONS = [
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
  Walk: 1.0,
  Run: 0.7,
  EnterCar: 2.0,
  SitCar: 2.0,
  ExitCar: 2.0,
  SteerCar: 2.4,
  Ragdoll: 1.5,
};

export const PEDESTRIAN_LOOP_ACTIONS: readonly PedestrianAction[] = [
  'Walk',
  'Run',
  'SitCar',
  'SteerCar',
];

export const PEDESTRIAN_PART_NODES = [
  'ped_body',
  'ped_head',
  'ped_arm_L',
  'ped_arm_R',
  'ped_leg_L',
  'ped_leg_R',
] as const;
export type PedestrianPartNode = (typeof PEDESTRIAN_PART_NODES)[number];

export interface PedestrianDetachSpec {
  node: PedestrianPartNode;
  joint: 'neck' | 'shoulder_L' | 'shoulder_R' | 'hip_L' | 'hip_R';
  /** Bones that deform this mesh part; hiding the node leaves a sealed stump socket on `ped_body`. */
  weightedBones: readonly string[];
}

export const PEDESTRIAN_DETACHABLE_PARTS: readonly PedestrianDetachSpec[] = [
  { node: 'ped_head', joint: 'neck', weightedBones: ['head'] },
  { node: 'ped_arm_L', joint: 'shoulder_L', weightedBones: ['upperarm_L', 'forearm_L', 'hand_L'] },
  { node: 'ped_arm_R', joint: 'shoulder_R', weightedBones: ['upperarm_R', 'forearm_R', 'hand_R'] },
  { node: 'ped_leg_L', joint: 'hip_L', weightedBones: ['thigh_L', 'shin_L', 'foot_L', 'toe_L'] },
  { node: 'ped_leg_R', joint: 'hip_R', weightedBones: ['thigh_R', 'shin_R', 'foot_R', 'toe_R'] },
] as const;

export const PEDESTRIAN_BODY_WEIGHTED_BONES: readonly string[] = [
  'pelvis',
  'spine_01',
  'spine_02',
  'spine_03',
  'neck',
];

export const PEDESTRIAN_BONE_NAMES = [
  'root',
  'pelvis',
  'spine_01',
  'spine_02',
  'spine_03',
  'neck',
  'head',
  'clavicle_L',
  'upperarm_L',
  'forearm_L',
  'hand_L',
  'clavicle_R',
  'upperarm_R',
  'forearm_R',
  'hand_R',
  'thigh_L',
  'shin_L',
  'foot_L',
  'toe_L',
  'thigh_R',
  'shin_R',
  'foot_R',
  'toe_R',
] as const;

export const PEDESTRIAN_BUDGET = {
  triangles: 5252,
  maxTriangles: 9000,
  materials: 9,
  maxMaterials: 10,
  bones: 23,
} as const;

/** Driver workspace + animation anchors in glTF car-local space. */
export const PEDESTRIAN_DRIVER_FIT = {
  steeringWheelPivotGltf: [-0.36, 0.785, 0.31] as const,
  steeringColumnPitchDeg: -68,
  steeringWheelRadiusM: 0.172,
  steeringMaxDeg: 28,
  seatCushionTopYM: 0.445,
  floorTopYM: 0.28,
  roofInteriorMinYM: 1.36,
  /** Standing root while seated; hips sit 5 cm above the cushion top, torso reclined 19°. */
  seatedRootGltf: [-0.36, -0.445, -0.13] as const,
  /** Standing root outside the negative-X driver door (`door_L` hinge at X = -0.86). */
  outsideRootGltf: [-1.28, 0.0, -0.4] as const,
  outsideYawDeg: 90,
  doorHandleGltf: [-0.88, 0.81, -0.46] as const,
  entryDoorSide: -1,
  seatedHeadTopYM: 1.3392,
  seatedHeadroomM: 0.0208,
  /** Authored in-place locomotion speeds from stride / stance / duration. */
  walkSpeedMS: 1.31,
  runSpeedMS: 4.08,
} as const;

/**
 * Grip centre on the hero coupe's steering rim for a given steering angle.
 * Matches the coupe's `steering_wheel_pivot` rotation (`-68°` about +X) and its local +Y column axis.
 * `side` is the character's hand: `L` grips the +X local side, `R` grips the -X local side.
 */
export function computePedestrianSteeringGrip(
  side: 'L' | 'R',
  angleDeg: number,
): readonly [number, number, number] {
  const s = side === 'L' ? 1 : -1;
  const a = (angleDeg * Math.PI) / 180;
  // Grip in steering-pivot local X-Z rim plane, rotated around the local Y spin axis by `a`.
  const localX = s * PEDESTRIAN_DRIVER_FIT.steeringWheelRadiusM * Math.cos(a);
  const localZ = -s * PEDESTRIAN_DRIVER_FIT.steeringWheelRadiusM * Math.sin(a);
  const theta = (PEDESTRIAN_DRIVER_FIT.steeringColumnPitchDeg * Math.PI) / 180;
  const cosT = Math.cos(theta);
  const sinT = Math.sin(theta);
  // Pivot-local (x, 0, z) rotated about +X by theta.
  const [px, py, pz] = PEDESTRIAN_DRIVER_FIT.steeringWheelPivotGltf;
  return [px + localX, py - localZ * sinT, pz + localZ * cosT] as const;
}
