/**
 * Canonical 15-body `PHYS_Pedestrian` ragdoll contract matching the glTF
 * `extras.physics` metadata baked into `public/assets/characters/pedestrian_*.glb`.
 *
 * Pure module (zero Three.js/WebGL/WASM dependencies).
 */

export interface RagdollBodySpec {
  readonly bone: string;
  readonly parentBone: string | null;
  readonly radiusM: number;
  readonly lengthM: number;
  readonly massKg: number;
  readonly swingLimitDeg: readonly [number, number] | null;
  readonly twistLimitDeg: readonly [number, number] | null;
  /** Standing capsule center offset from pedestrian feet origin (meters, +Y up, +Z forward, +X left). */
  readonly restOffset: readonly [number, number, number];
  /** Standing joint anchor offset from pedestrian feet origin (between parent & child). */
  readonly jointOffset: readonly [number, number, number];
  /** Capsule local axis orientation in standing pose: 'y' vertical, 'x' lateral (arms). */
  readonly axis: 'y' | 'x';
}

/**
 * Parent-first ordered 15-body capsule contract (total mass = 72.2 kg).
 * Order guarantees every `parentBone` index appears strictly before its children.
 */
export const PEDESTRIAN_RAGDOLL_CONTRACT: readonly RagdollBodySpec[] = [
  {
    bone: 'pelvis',
    parentBone: null,
    radiusM: 0.135,
    lengthM: 0.18,
    massKg: 12.0,
    swingLimitDeg: null,
    twistLimitDeg: null,
    restOffset: [0, 0.94, 0],
    jointOffset: [0, 0.94, 0],
    axis: 'y',
  },
  {
    bone: 'spine_02',
    parentBone: 'pelvis',
    radiusM: 0.155,
    lengthM: 0.24,
    massKg: 18.0,
    swingLimitDeg: [-25, 35],
    twistLimitDeg: [-30, 30],
    restOffset: [0, 1.24, 0],
    jointOffset: [0, 1.07, 0],
    axis: 'y',
  },
  {
    bone: 'head',
    parentBone: 'spine_02',
    radiusM: 0.105,
    lengthM: 0.2,
    massKg: 5.0,
    swingLimitDeg: [-45, 45],
    twistLimitDeg: [-55, 55],
    restOffset: [0, 1.62, 0],
    jointOffset: [0, 1.48, 0],
    axis: 'y',
  },
  {
    bone: 'upperarm_l',
    parentBone: 'spine_02',
    radiusM: 0.07,
    lengthM: 0.24,
    massKg: 2.6,
    swingLimitDeg: [-120, 90],
    twistLimitDeg: [-60, 60],
    restOffset: [0.24, 1.36, 0],
    jointOffset: [0.16, 1.40, 0],
    axis: 'x',
  },
  {
    bone: 'lowerarm_l',
    parentBone: 'upperarm_l',
    radiusM: 0.055,
    lengthM: 0.21,
    massKg: 1.9,
    swingLimitDeg: [0, 140],
    twistLimitDeg: [-10, 10],
    restOffset: [0.42, 1.20, 0],
    jointOffset: [0.34, 1.28, 0],
    axis: 'x',
  },
  {
    bone: 'hand_l',
    parentBone: 'lowerarm_l',
    radiusM: 0.04,
    lengthM: 0.1,
    massKg: 0.6,
    swingLimitDeg: [-60, 60],
    twistLimitDeg: [-30, 30],
    restOffset: [0.56, 1.08, 0],
    jointOffset: [0.50, 1.13, 0],
    axis: 'x',
  },
  {
    bone: 'upperarm_r',
    parentBone: 'spine_02',
    radiusM: 0.07,
    lengthM: 0.24,
    massKg: 2.6,
    swingLimitDeg: [-120, 90],
    twistLimitDeg: [-60, 60],
    restOffset: [-0.24, 1.36, 0],
    jointOffset: [-0.16, 1.40, 0],
    axis: 'x',
  },
  {
    bone: 'lowerarm_r',
    parentBone: 'upperarm_r',
    radiusM: 0.055,
    lengthM: 0.21,
    massKg: 1.9,
    swingLimitDeg: [0, 140],
    twistLimitDeg: [-10, 10],
    restOffset: [-0.42, 1.20, 0],
    jointOffset: [-0.34, 1.28, 0],
    axis: 'x',
  },
  {
    bone: 'hand_r',
    parentBone: 'lowerarm_r',
    radiusM: 0.04,
    lengthM: 0.1,
    massKg: 0.6,
    swingLimitDeg: [-60, 60],
    twistLimitDeg: [-30, 30],
    restOffset: [-0.56, 1.08, 0],
    jointOffset: [-0.50, 1.13, 0],
    axis: 'x',
  },
  {
    bone: 'thigh_l',
    parentBone: 'pelvis',
    radiusM: 0.09,
    lengthM: 0.36,
    massKg: 8.5,
    swingLimitDeg: [-105, 35],
    twistLimitDeg: [-35, 35],
    restOffset: [0.10, 0.71, 0],
    jointOffset: [0.10, 0.89, 0],
    axis: 'y',
  },
  {
    bone: 'calf_l',
    parentBone: 'thigh_l',
    radiusM: 0.068,
    lengthM: 0.34,
    massKg: 3.8,
    swingLimitDeg: [0, 145],
    twistLimitDeg: [-6, 6],
    restOffset: [0.10, 0.31, 0],
    jointOffset: [0.10, 0.50, 0],
    axis: 'y',
  },
  {
    bone: 'foot_l',
    parentBone: 'calf_l',
    radiusM: 0.06,
    lengthM: 0.16,
    massKg: 1.2,
    swingLimitDeg: [-35, 45],
    twistLimitDeg: [-15, 15],
    restOffset: [0.10, 0.08, 0.06],
    jointOffset: [0.10, 0.10, 0],
    axis: 'y',
  },
  {
    bone: 'thigh_r',
    parentBone: 'pelvis',
    radiusM: 0.09,
    lengthM: 0.36,
    massKg: 8.5,
    swingLimitDeg: [-105, 35],
    twistLimitDeg: [-35, 35],
    restOffset: [-0.10, 0.71, 0],
    jointOffset: [-0.10, 0.89, 0],
    axis: 'y',
  },
  {
    bone: 'calf_r',
    parentBone: 'thigh_r',
    radiusM: 0.068,
    lengthM: 0.34,
    massKg: 3.8,
    swingLimitDeg: [0, 145],
    twistLimitDeg: [-6, 6],
    restOffset: [-0.10, 0.31, 0],
    jointOffset: [-0.10, 0.50, 0],
    axis: 'y',
  },
  {
    bone: 'foot_r',
    parentBone: 'calf_r',
    radiusM: 0.06,
    lengthM: 0.16,
    massKg: 1.2,
    swingLimitDeg: [-35, 45],
    twistLimitDeg: [-15, 15],
    restOffset: [-0.10, 0.08, 0.06],
    jointOffset: [-0.10, 0.10, 0],
    axis: 'y',
  },
] as const;

export const PEDESTRIAN_RAGDOLL_BODY_INDEX: Readonly<Record<string, number>> = Object.fromEntries(
  PEDESTRIAN_RAGDOLL_CONTRACT.map((b, i) => [b.bone, i]),
);

export const PEDESTRIAN_RAGDOLL_TOTAL_MASS_KG = PEDESTRIAN_RAGDOLL_CONTRACT.reduce(
  (sum, b) => sum + b.massKg,
  0,
);
