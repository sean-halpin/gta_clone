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
  handbrakeTorque: number;
  engineTorqueScale: number;
  limitedSlipRatio: number;
  speedSteerCurve: number;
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
    tagline: 'Balanced 50:50 RWD · Progressive MDM oversteer',
    suspensionFreqFront: 1.9,
    suspensionFreqRear: 1.9,
    suspensionDamping: 0.60,
    antiRollScale: 1.0,
    frontGrip: 1.08,
    rearGrip: 0.96,
    maxSteerDeg: 36,
    brakeScale: 1.0,
    handbrakeTorque: 5400,
    engineTorqueScale: 1.0,
    limitedSlipRatio: 1.65,
    speedSteerCurve: 0.72,
    yawDamping: 0.0,
    brakeToDriftAssist: false,
    counterSteerAssist: 0.0,
    aeroDownforceScale: 0.0,
    stabilityMode: 'mdm',
  },
  {
    id: 'gta5',
    label: 'GTA V',
    tagline: 'Snappy arcade-sim · High grip & effortless 180s',
    suspensionFreqFront: 2.4,
    suspensionFreqRear: 2.4,
    suspensionDamping: 0.78,
    antiRollScale: 1.55,
    frontGrip: 1.38,
    rearGrip: 1.32,
    maxSteerDeg: 38,
    brakeScale: 1.35,
    handbrakeTorque: 6200,
    engineTorqueScale: 1.18,
    limitedSlipRatio: 1.55,
    speedSteerCurve: 0.60,
    yawDamping: 0.35,
    brakeToDriftAssist: false,
    counterSteerAssist: 0.25,
    aeroDownforceScale: 0.2,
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
    handbrakeTorque: 4800,
    engineTorqueScale: 0.95,
    limitedSlipRatio: 1.35,
    speedSteerCurve: 0.42,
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
    rearGrip: 1.26,
    maxSteerDeg: 42,
    brakeScale: 1.20,
    handbrakeTorque: 6000,
    engineTorqueScale: 1.25,
    limitedSlipRatio: 1.75,
    speedSteerCurve: 0.55,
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
    handbrakeTorque: 7200,
    engineTorqueScale: 1.25,
    limitedSlipRatio: 2.2,
    speedSteerCurve: 0.35,
    yawDamping: 0.05,
    brakeToDriftAssist: false,
    counterSteerAssist: 0.12,
    aeroDownforceScale: 0.0,
    stabilityMode: 'dsc-off',
  },
  {
    id: 'gta4',
    label: 'GTA IV (Heavy & Boaty)',
    tagline: 'Soft luxury lean · Huge dive, squat & weight',
    suspensionFreqFront: 1.25,
    suspensionFreqRear: 1.25,
    suspensionDamping: 0.42,
    antiRollScale: 0.32,
    frontGrip: 0.90,
    rearGrip: 0.85,
    maxSteerDeg: 35,
    brakeScale: 0.72,
    handbrakeTorque: 4400,
    engineTorqueScale: 0.92,
    limitedSlipRatio: 1.30,
    speedSteerCurve: 0.68,
    yawDamping: 0.10,
    brakeToDriftAssist: false,
    counterSteerAssist: 0.0,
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
    rearGrip: 1.52,
    maxSteerDeg: 30,
    brakeScale: 1.50,
    handbrakeTorque: 4500,
    engineTorqueScale: 1.15,
    limitedSlipRatio: 1.85,
    speedSteerCurve: 0.85,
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
  if (!store) return 'm_sport_sim';
  try {
    const raw = store.getItem(HANDLING_PRESET_STORAGE_KEY);
    if (!raw) return 'm_sport_sim';
    if (raw === 'custom' || HANDLING_PRESETS.some((p) => p.id === raw)) {
      return raw as HandlingPresetId;
    }
    return 'm_sport_sim';
  } catch {
    return 'm_sport_sim';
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
