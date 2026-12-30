export type HandlingPresetId =
  | 'm_sport_sim'
  | 'gta5'
  | 'gta3'
  | 'nfs'
  | 'drift'
  | 'gta4'
  | 'track_gt3'
  | 'custom';

export interface HandlingPresetDef {
  id: Exclude<HandlingPresetId, 'custom'>;
  label: string;
  tagline: string;
  suspensionFreqFront: number;
  suspensionFreqRear: number;
  suspensionDamping: number;
  antiRollScale: number;
  frontGrip: number;
  rearGrip: number;
  maxSteerDeg: number;
  brakeScale: number;
  /** Front brake torque share (GTA V fBrakeBiasFront, 0.55–0.70 for stable threshold braking). */
  brakeBiasFront: number;
  /** Lateral slip angle (deg) where tire grip peaks (GTA V fTractionCurveLateral). */
  lateralPeakSlipDeg: number;
  /** Retained lateral grip fraction at high slip (30°), controlling drift controllability. */
  lateralHighSlipGrip: number;
  handbrakeTorque: number;
  engineTorqueScale: number;
  limitedSlipRatio: number;
  steerGamma: number;
  speedSensitivity: number;
  casterAssist: number;
  turnInSpeed: number;
  returnMultiplier: number;
  rackAccel: number;
  yawDamping: number;
  brakeToDriftAssist: boolean;
  counterSteerAssist: number;
  aeroDownforceScale: number;
  stabilityMode: 'dsc-on' | 'mdm' | 'dsc-off';
}

export const HANDLING_PRESET_STORAGE_KEY = 'citySim.handlingPreset.v1';

export const HANDLING_PRESETS: readonly HandlingPresetDef[] = [
  {
    id: 'm_sport_sim',
    label: 'BMW M-Sport (Sim)',
    tagline: 'Planted 52:48 RWD · Staggered rear grip · Progressive MDM slide',
    suspensionFreqFront: 1.9,
    suspensionFreqRear: 1.9,
    suspensionDamping: 0.60,
    antiRollScale: 1.0,
    frontGrip: 1.04,
    rearGrip: 1.22,
    maxSteerDeg: 36,
    brakeScale: 1.0,
    brakeBiasFront: 0.68,
    lateralPeakSlipDeg: 8,
    lateralHighSlipGrip: 0.80,
    handbrakeTorque: 5400,
    engineTorqueScale: 1.0,
    limitedSlipRatio: 1.65,
    steerGamma: 1.85,
    speedSensitivity: 0.88,
    casterAssist: 0.35,
    turnInSpeed: 3.8,
    returnMultiplier: 2.3,
    rackAccel: 24,
    yawDamping: 0.15,
    brakeToDriftAssist: false,
    counterSteerAssist: 0.0,
    aeroDownforceScale: 0.0,
    stabilityMode: 'mdm',
  },
  {
    id: 'gta5',
    label: 'GTA V (Research Tuned)',
    tagline: 'RAGE arcade-sim · Progressive ~11° grip, strong 66/34 brakes, planted roll & controllable handbrake',
    suspensionFreqFront: 2.15,
    suspensionFreqRear: 2.15,
    suspensionDamping: 0.72,
    antiRollScale: 1.35,
    frontGrip: 1.36,
    rearGrip: 1.46,
    maxSteerDeg: 37,
    brakeScale: 1.30,
    brakeBiasFront: 0.66,
    lateralPeakSlipDeg: 11,
    lateralHighSlipGrip: 0.86,
    handbrakeTorque: 6000,
    engineTorqueScale: 1.22,
    limitedSlipRatio: 1.55,
    steerGamma: 1.72,
    speedSensitivity: 0.80,
    casterAssist: 0.50,
    turnInSpeed: 4.5,
    returnMultiplier: 2.5,
    rackAccel: 26,
    yawDamping: 0.30,
    brakeToDriftAssist: false,
    counterSteerAssist: 0.30,
    aeroDownforceScale: 0.20,
    stabilityMode: 'mdm',
  },
  {
    id: 'gta3',
    label: 'GTA III (Retro PS2)',
    tagline: 'Loose & bouncy · Exaggerated roll & playful tail',
    suspensionFreqFront: 1.45,
    suspensionFreqRear: 1.45,
    suspensionDamping: 0.40,
    antiRollScale: 0.45,
    frontGrip: 0.85,
    rearGrip: 0.78,
    maxSteerDeg: 40,
    brakeScale: 0.82,
    brakeBiasFront: 0.58,
    lateralPeakSlipDeg: 7,
    lateralHighSlipGrip: 0.75,
    handbrakeTorque: 4800,
    engineTorqueScale: 0.95,
    limitedSlipRatio: 1.35,
    steerGamma: 1.40,
    speedSensitivity: 0.60,
    casterAssist: 0.20,
    turnInSpeed: 5.2,
    returnMultiplier: 2.3,
    rackAccel: 30,
    yawDamping: 0.0,
    brakeToDriftAssist: false,
    counterSteerAssist: 0.0,
    aeroDownforceScale: 0.0,
    stabilityMode: 'dsc-off',
  },
  {
    id: 'nfs',
    label: 'Need for Speed (B2D)',
    tagline: 'Brake-to-drift sweeping powerslides · Punchy exit',
    suspensionFreqFront: 2.2,
    suspensionFreqRear: 2.2,
    suspensionDamping: 0.72,
    antiRollScale: 1.35,
    frontGrip: 1.32,
    rearGrip: 1.42,
    maxSteerDeg: 42,
    brakeScale: 1.20,
    brakeBiasFront: 0.62,
    lateralPeakSlipDeg: 9,
    lateralHighSlipGrip: 0.82,
    handbrakeTorque: 6000,
    engineTorqueScale: 1.25,
    limitedSlipRatio: 1.75,
    steerGamma: 1.90,
    speedSensitivity: 0.80,
    casterAssist: 0.75,
    turnInSpeed: 4.5,
    returnMultiplier: 2.8,
    rackAccel: 30,
    yawDamping: 0.25,
    brakeToDriftAssist: true,
    counterSteerAssist: 0.42,
    aeroDownforceScale: 0.15,
    stabilityMode: 'mdm',
  },
  {
    id: 'drift',
    label: 'Drift Spec (FD)',
    tagline: '52° lock · Locked rear diff · Big smoky angles',
    suspensionFreqFront: 2.4,
    suspensionFreqRear: 1.7,
    suspensionDamping: 0.64,
    antiRollScale: 1.15,
    frontGrip: 1.28,
    rearGrip: 0.78,
    maxSteerDeg: 52,
    brakeScale: 0.95,
    brakeBiasFront: 0.62,
    lateralPeakSlipDeg: 10,
    lateralHighSlipGrip: 0.78,
    handbrakeTorque: 7200,
    engineTorqueScale: 1.25,
    limitedSlipRatio: 2.2,
    steerGamma: 1.85,
    speedSensitivity: 0.72,
    casterAssist: 0.65,
    turnInSpeed: 4.8,
    returnMultiplier: 3.2,
    rackAccel: 34,
    yawDamping: 0.05,
    brakeToDriftAssist: false,
    counterSteerAssist: 0.12,
    aeroDownforceScale: 0.0,
    stabilityMode: 'dsc-off',
  },
  {
    id: 'gta4',
    label: 'GTA IV (Heavy & Boaty)',
    tagline: 'Soft luxury lean · Planted high-speed rear · Huge dive & squat',
    suspensionFreqFront: 1.6,
    suspensionFreqRear: 1.6,
    suspensionDamping: 0.66,
    antiRollScale: 0.9,
    frontGrip: 1.30,
    rearGrip: 1.50,
    maxSteerDeg: 35,
    brakeScale: 0.72,
    brakeBiasFront: 0.62,
    lateralPeakSlipDeg: 9,
    lateralHighSlipGrip: 0.82,
    handbrakeTorque: 4400,
    engineTorqueScale: 0.92,
    limitedSlipRatio: 1.30,
    steerGamma: 2.0,
    speedSensitivity: 0.88,
    casterAssist: 0.30,
    turnInSpeed: 2.6,
    returnMultiplier: 2.3,
    rackAccel: 18,
    yawDamping: 0.35,
    brakeToDriftAssist: false,
    counterSteerAssist: 0.2,
    aeroDownforceScale: 0.0,
    stabilityMode: 'dsc-off',
  },
  {
    id: 'track_gt3',
    label: 'Track / GT3',
    tagline: 'Razor-sharp circuit grip · Aero downforce · Zero roll',
    suspensionFreqFront: 2.9,
    suspensionFreqRear: 2.9,
    suspensionDamping: 0.85,
    antiRollScale: 1.85,
    frontGrip: 1.55,
    rearGrip: 1.68,
    maxSteerDeg: 30,
    brakeScale: 1.50,
    brakeBiasFront: 0.70,
    lateralPeakSlipDeg: 8,
    lateralHighSlipGrip: 0.88,
    handbrakeTorque: 4500,
    engineTorqueScale: 1.15,
    limitedSlipRatio: 1.85,
    steerGamma: 1.75,
    speedSensitivity: 0.86,
    casterAssist: 0.25,
    turnInSpeed: 4.4,
    returnMultiplier: 2.3,
    rackAccel: 28,
    yawDamping: 0.30,
    brakeToDriftAssist: false,
    counterSteerAssist: 0.08,
    aeroDownforceScale: 1.0,
    stabilityMode: 'mdm',
  },
];

export function getHandlingPreset(id: HandlingPresetId): HandlingPresetDef | undefined {
  if (id === 'custom') return undefined;
  return HANDLING_PRESETS.find((p) => p.id === id);
}

export function loadHandlingPresetId(storage?: Storage | null): HandlingPresetId {
  const store = storage === undefined
    ? (() => {
        try {
          return typeof window !== 'undefined' && window.localStorage ? window.localStorage : null;
        } catch {
          return null;
        }
      })()
    : storage;
  if (!store) return 'gta5';
  try {
    const raw = store.getItem(HANDLING_PRESET_STORAGE_KEY);
    if (!raw) return 'gta5';
    if (raw === 'custom' || HANDLING_PRESETS.some((p) => p.id === raw)) {
      return raw as HandlingPresetId;
    }
    return 'gta5';
  } catch {
    return 'gta5';
  }
}

export function saveHandlingPresetId(id: HandlingPresetId, storage?: Storage | null): void {
  const store = storage === undefined
    ? (() => {
        try {
          return typeof window !== 'undefined' && window.localStorage ? window.localStorage : null;
        } catch {
          return null;
        }
      })()
    : storage;
  if (!store) return;
  try {
    store.setItem(HANDLING_PRESET_STORAGE_KEY, id);
  } catch {
    // Ignore storage quota/privacy errors.
  }
}
