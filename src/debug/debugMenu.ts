import {
  CITY_CONFIG,
  applyCloudMode,
  type CloudMode,
  type CityConfigSection,
  MOOD_PRESETS,
  SOFTNESS_PRESETS,
  type SoftnessPresetId,
  applyMoodPreset,
  applyHandlingPreset,
  applySoftnessPreset,
  loadCityConfigFromJson,
  notifyCityConfigChange,
  resetCityConfig,
  serializeCityConfig,
} from '../config/cityConfig';
import { clearPersistedConfig } from '../config/persistence';
import {
  loadCollapsibleStates,
  pruneCollapsibleStates,
  saveCollapsibleStates,
} from './collapsibleState';
import type { StrikeProfileId } from '../config/cityConfig';
import {
  HANDLING_PRESETS,
  type HandlingPresetId,
  getHandlingPreset,
} from '../physics/handlingPresets';
import type { OverlapReport } from './overlapDetector';
import type { AutoBalanceResult } from './autoBalancer';
import {
  DRAW_CALL_BUDGET,
  type FeatureAuditReport,
  type FlybySpikeAuditReport,
  type SceneAuditReport,
  type TelemetrySnapshot,
  formatTriangles,
} from './perfProfiler';
import type { IntersectionBenchReport } from './intersectionBenchmark';
import { evaluateImpostorAuditGates, type ImpostorAuditResult } from './impostorAudit';
import type { RenderBreakdown } from './renderBreakdown';

export interface DebugMenuCallbacks {
  onLiveUpdate: (section: CityConfigSection, key: string) => void;
  onRebuildCity: () => void;
  onRunOverlapCheck: () => OverlapReport;
  getTelemetry: () => TelemetrySnapshot;
  onRunSceneAudit: () => SceneAuditReport;
  onCaptureRenderInventory: () => Promise<{ generatedAt: string; normalFrame: RenderBreakdown; shadowRebakeFrame: RenderBreakdown }>;
  onRunFpsAudit: (onProgress: (label: string, index: number, total: number) => void) => Promise<FeatureAuditReport>;
  onRunFlybyAudit: () => Promise<FlybySpikeAuditReport>;
  onRun200KmhBench?: () => Promise<IntersectionBenchReport | null>;
  onRun400KmhBench?: () => Promise<IntersectionBenchReport | null>;
  onGetLastBenchReport?: () => IntersectionBenchReport | null;
  onRunImpostorAudit?: () => Promise<ImpostorAuditResult | null>;
  onRunPropTransitionAudit?: () => PropTransitionAuditReport;
  onToggleInspectorMode?: (force?: boolean) => boolean;
  getInspectorMode?: () => boolean;
  onResetInspectorPose?: () => void;
  onStartFlyby: () => void;
  onRestartFlyby?: () => void;
  onSeekFlyby?: (progress: number) => void;
  getFlybyState?: () => { active: boolean; paused: boolean; progress: number; actName: string };
  onRecordFlyby: () => void;
  onToggleDriveMode?: () => Promise<void>;
  onResetCar?: () => void;
  onClearSkidmarks?: () => void;
  onResetStreetProps?: () => void;
  onRepairCar?: () => void;
  onFireDirectionalImpact?: () => void;
  getDriveTelemetry?: () => {
    active: boolean;
    loading: boolean;
    stats: {
      speedKmh: number;
      steerRaw: number;
      steerFilteredDeg: number;
      steerMaxLockDeg: number;
      steerDevice: 'gamepad' | 'keyboard';
      gear: number;
      rpm: number;
      slipAngleDeg: number;
      physicsStepMs: number;
      activeChunks: number;
      activeColliders: number;
      simSpeedRatio?: number;
    } | null;
    gamepad?: {
      connected: boolean;
      name: string;
      mapping: string;
      isSwitchPro: boolean;
      isRawHidWarning: boolean;
      activeInput: 'gamepad' | 'keyboard';
    };
    audio?: {
      active: boolean;
      muted: boolean;
      squeal: number;
      boost: number;
      impactsPlayed?: number;
      glassSmashesPlayed?: number;
    };
    colliderAudit?: {
      counts: { buildings: number; curbs: number; poles: number; parkedCars: number; total: number };
      playerVisualSize: [number, number, number];
      playerPhysicsSize: [number, number, number];
      playerComOffset: [number, number, number];
      collisionLayerOk: boolean;
      lastImpact: { category: string; point: [number, number, number]; impulse: number } | null;
    } | null;
    wheelSkid?: ReadonlyArray<{
      skidIntensity: number;
      angularVelocity: number;
      suspensionLength: number;
      isLocked: boolean;
      isSpinning: boolean;
    }>;
    dynamicCounts?: { awakeCars: number; brokenProps: number; pitchDeg?: number; rollDeg?: number };
    softBody?: {
      active: boolean;
      damagePct: number;
      stepMs: number;
      activeNodes: number;
      lightsIntact: [boolean, boolean, boolean, boolean];
      selectedNode?: number;
      lastImpact: {
        face: string;
        speedKmh: number;
        accepted: boolean;
        reason: string;
        peakDentCm: number;
      } | null;
    };
    damage?: {
      parts: Array<{ id: string; bent: boolean; detached: boolean; hitCount: number; detachCount: number }>;
      debris: Array<{ key: string; ownerKind: string; ownerPropUid: string; partId: string }>;
      damagedParked: Array<{ propUid: string; parts: Array<{ id: string; bent: boolean; detached: boolean }>; damagePct: number; active: boolean }>;
      selectedDebugNode: number;
      selectedNodeOffset?: [number, number, number];
      manualEditActive: boolean;
      detachedBodies: number;
      glassSmashed?: string[];
      parkedGlassSmashed?: Array<{ propUid: string; panes: string[] }>;
      glassShards?: number;
    };
  };
  onAutoBalance: () => Promise<AutoBalanceResult>;
}

export interface PropTransitionAuditReport {
  generatedAt: string;
  fadeNearM: number;
  fadeFarM: number;
  fadeBrightnessFloor: number;
  totalPools: number;
  visiblePools: number;
  hiddenPopulatedPools: number;
  missingFadePools: string[];
  pools: Array<{
    name: string;
    visible: boolean;
    instances: number;
    fadeEnabled: boolean;
    fadeRequired: boolean;
    fadeColorHex: number | null;
    materialNames: string[];
    baseColorsHex: number[];
    emissiveColorsHex: number[];
    emissiveIntensities: number[];
  }>;
}

interface RangeControlDef {
  kind: 'range';
  key: string;
  label: string;
  tooltip: string;
  min: number;
  max: number;
  step: number;
  requiresRebuild?: boolean;
  repack?: boolean;
}

interface BoolControlDef {
  kind: 'bool';
  key: string;
  label: string;
  tooltip: string;
  requiresRebuild?: boolean;
  repack?: boolean;
}

interface ColorControlDef {
  kind: 'color';
  key: string;
  label: string;
  tooltip: string;
  requiresRebuild?: boolean;
  repack?: boolean;
}

interface SelectControlDef {
  kind: 'select';
  key: string;
  label: string;
  tooltip: string;
  options: Array<{ value: string; label: string }>;
  requiresRebuild?: boolean;
  repack?: boolean;
}

export type DebugMenuControlDef = RangeControlDef | BoolControlDef | ColorControlDef | SelectControlDef;
type ControlDef = DebugMenuControlDef;

interface SectionDef {
  id: CityConfigSection;
  persistId?: string;
  title: string;
  toggleKey?: string;
  toggleRequiresRebuild?: boolean;
  defaultExpanded?: boolean;
  controls: ControlDef[];
  hasOverlapButton?: boolean;
  hasPerfAuditButtons?: boolean;
  hasDrivingControls?: boolean;
  hasSoftBodyControls?: boolean;
}

const SECTIONS: SectionDef[] = [
  {
    id: 'lighting',
    title: 'Lighting, Shadows & PMREM',
    toggleKey: 'enabled',
    defaultExpanded: true,
    controls: [
      { kind: 'range', key: 'timeOfDay', label: 'Time of Day (0–24h)', min: 0, max: 24, step: 0.1, tooltip: 'Drives the procedural sun angle, sky LUT, fog, and night factor across a 0–24h cycle. Live uniform update; triggers one shadow rebake when sun angle moves.' },
      { kind: 'range', key: 'autoCycleSpeed', label: 'Cycle Speed (h/s)', min: 0, max: 2, step: 0.05, tooltip: 'Advances Time of Day continuously in hours per second (0 pauses). Continuous sun movement triggers periodic shadow map rebakes.' },
      { kind: 'color', key: 'sunColor', label: 'Sun Color', tooltip: 'Tint of the primary directional sunlight/moonlight. Live update with zero rebuild or extra draw calls.' },
      { kind: 'range', key: 'sunIntensity', label: 'Sun Intensity', min: 0, max: 6, step: 0.05, tooltip: 'Strength of the primary directional light. Too high clips bright masonry highlights under ACES tone mapping; live uniform update.' },
      { kind: 'range', key: 'sunContrastScale', label: 'Sun Contrast Scale', min: 0.5, max: 2.0, step: 0.05, tooltip: 'Multiplies directional sun contrast relative to ambient fill to sharpen or flatten sunlit vs. shaded facades. Live update.' },
      { kind: 'range', key: 'sunAzimuth', label: 'Sun Azimuth (°)', min: 0, max: 360, step: 1, tooltip: 'Compass bearing of the sun (0–360°) that sets street canyon shadow angles. Changing it triggers one shadow map rebake.' },
      { kind: 'range', key: 'sunElevation', label: 'Sun Elevation (°)', min: 5, max: 85, step: 1, tooltip: 'Sun altitude above the horizon (5–85°). Low angles cast dramatic long canyon shadows and trigger one shadow map rebake.' },
      { kind: 'range', key: 'hemiIntensity', label: 'Hemi Intensity', min: 0, max: 2, step: 0.02, tooltip: 'Strength of cool-sky / warm-ground hemisphere fill. Prevents black shadow crush without flattening directional contrast; live update.' },
      { kind: 'color', key: 'hemiSkyColor', label: 'Hemi Sky Color', tooltip: 'Upper hemisphere sky bounce color illuminating upward-facing roofs and open facades. Live update.' },
      { kind: 'color', key: 'hemiGroundColor', label: 'Hemi Ground Color', tooltip: 'Lower hemisphere ground bounce color filling undersides of cornices and shaded walls. Live update.' },
      { kind: 'range', key: 'ambientIntensity', label: 'Ambient Fill', min: 0, max: 1.5, step: 0.02, tooltip: 'Global ambient fill light intensity. Keep restrained in daylight so roofs retain crisp sun contrast; essential at night to prevent #000000 canyons.' },
      { kind: 'range', key: 'ambientFillScale', label: 'Ambient Fill Scale', min: 0.2, max: 2.0, step: 0.05, tooltip: 'Secondary multiplier on ambient fill for quick preset balancing without overwriting base ambientIntensity. Live update.' },
      { kind: 'color', key: 'ambientColor', label: 'Ambient Color', tooltip: 'Color tint of global ambient fill (cool twilight blue at night keeps shaded masonry legible). Live update.' },
      { kind: 'range', key: 'upperFacadeBrightness', label: 'Upper Facade Brightness', min: 0.4, max: 1.4, step: 0.02, tooltip: 'Lifts upper skyscraper facade brightness above street canyon level at night so towers read cleanly against the sky. Live shader update.' },
      { kind: 'range', key: 'envMapIntensity', label: 'Env Map Intensity', min: 0, max: 1.5, step: 0.02, tooltip: 'Strength of baked PMREM environment reflections on masonry, glass, and cars. Higher values boost wet/metallic sheen; live update.' },
      { kind: 'range', key: 'exposure', label: 'Exposure', min: 0.4, max: 2.0, step: 0.02, tooltip: 'ACES Filmic renderer tone-mapping exposure. Adjusts overall image luminance before bloom/grading; zero GPU overhead.' },
      { kind: 'bool', key: 'lutEnabled', label: 'Color Grading LUT', tooltip: 'Enables the 3D color-grading LUT post-processing pass for final cinematic contrast and tint. Adds one lightweight fullscreen pass.' },
      { kind: 'range', key: 'lutIntensity', label: 'Grade Intensity', min: 0, max: 1, step: 0.02, tooltip: 'Blends between ungraded linear-ACES output (0) and full LUT look-dev grading (1). Live update.' },
      { kind: 'select', tooltip: 'Switches directional shadow map budget: Legacy (2K / ±110m frustum) vs. AAA Extended (4K / ±165m frustum). AAA Extended sharpens mid-range shadows at higher fill cost.', key: 'shadowMode', label: 'Shadow Mode (K)', options: [
        { value: 'legacy', label: 'LEGACY (2K / ±110m)' },
        { value: 'aaa-extended', label: 'AAA EXTENDED (4K / ±165m)' },
      ] },
      { kind: 'bool', key: 'shadowsEnabled', label: 'Shadows Enabled', tooltip: 'Enables or disables directional PCF shadow casting across the city. Disabling eliminates shadow-pass rasterization for quick FPS comparison.' },
      { kind: 'range', key: 'shadowDarkness', label: 'Shadow Darkness', min: 0.2, max: 1.0, step: 0.05, tooltip: 'Controls effective shadow contrast/darkening factor in the lit shaders (0.2–1.0). Live update with no shadow rebake.' },
      { kind: 'range', key: 'shadowFadeStart', label: 'Shadow Fade Start (m)', min: 0, max: 229, step: 1, tooltip: 'Distance (m) from the snapped shadow frustum center where PCF shadows begin fading out into macro horizon shadows. Live update.' },
      { kind: 'range', key: 'shadowFadeEnd', label: 'Shadow Fade End (m)', min: 1, max: 230, step: 1, tooltip: 'Distance (m) from the snapped shadow frustum center where PCF shadows fully hand off to the macro height-map shadow. Must exceed Fade Start.' },
      { kind: 'bool', key: 'shadowAutoUpdate', label: 'Shadow Auto-Update', tooltip: 'Re-renders the shadow map every frame (expensive debug toggle). Keep OFF in production so shadows only rebake on chunk stream or target snap.' },
      { kind: 'range', key: 'pixelRatioCap', label: 'Manual DPR Cap (Override)', min: 1, max: 2, step: 0.05, tooltip: 'Manual upper cap on renderer device pixel ratio when Adaptive DPR is off. Higher DPR sharpens thin mullions/foliage but increases fragment cost quadratically.' },
      { kind: 'bool', key: 'adaptiveDpr', label: 'Adaptive DPR (1.0–1.5)', tooltip: 'Automatically scales DPR between Min and Max using smoothed 0.75s frame windows to hold target FPS. Suspends during flyby and ignores streaming hitches.' },
      { kind: 'range', key: 'adaptiveDprMin', label: 'Adaptive DPR Min', min: 1.0, max: 1.5, step: 0.05, tooltip: 'Lowest DPR Adaptive DPR may drop to under sustained GPU load. Lower values save fragment fill-rate at the cost of softer distant edges.' },
      { kind: 'range', key: 'adaptiveDprMax', label: 'Adaptive DPR Max', min: 1.0, max: 1.5, step: 0.05, tooltip: 'Highest DPR Adaptive DPR may climb to when GPU headroom is available. Higher values sharpen edges at increased fill-rate cost.' },
      { kind: 'range', key: 'cameraNear', label: 'Camera Near (m)', min: 0.2, max: 1.0, step: 0.05, tooltip: 'Base near clip plane (m) of the perspective camera (altitude-scaled at height). Increasing reduces Z-fighting on distant seams; decreasing prevents close clipping.' },
    ],
  },
  {
    id: 'fogSync',
    title: 'Scene Fog & Visibility Sync',
    toggleKey: 'enabled',
    controls: [
      { kind: 'color', key: 'fogColor', label: 'Fog Color', tooltip: 'Fallback linear scene fog color when directional Sky-View LUT fog is disabled. Live uniform update synced across buildings and impostors.' },
      { kind: 'range', key: 'fogNear', label: 'Fog Near (m)', min: 10, max: 300, step: 1, tooltip: 'Start distance (m) for legacy linear Three.js fog (used by non-height-fog materials). Live update.' },
      { kind: 'range', key: 'fogFar', label: 'Fog Far (m)', min: 100, max: 1000, step: 5, tooltip: 'End distance (m) for legacy linear Three.js fog. Keep synced with horizon fade to avoid visible silhouettes against the sky.' },
    ],
  },
  {
    id: 'interiors',
    title: 'Interior Mapping & Windows',
    toggleKey: 'enabled',
    toggleRequiresRebuild: false,
    controls: [
      { kind: 'range', key: 'roomDepth', label: 'Room Depth', min: 0.5, max: 4.0, step: 0.05, tooltip: 'Virtual depth of raycast interior parallax rooms behind each window pane. Deeper rooms increase perspective shift at grazing angles; zero geometry cost.' },
      { kind: 'range', key: 'windowEmissiveScale', label: 'Shared Window Emissive Scale', min: 0, max: 2, step: 0.05, tooltip: 'Shared multiplier applied to both real parallax windows and horizon impostor emissive rooms so night brightness matches across the LOD seam.' },
      { kind: 'range', key: 'litWindowBrightness', label: 'Lit Brightness', min: 0.1, max: 1.5, step: 0.05, tooltip: 'Emission intensity of lit interior room panes. Higher values trigger selective bloom halos at night; live uniform update.' },
      { kind: 'range', key: 'unlitWindowBrightness', label: 'Unlit Brightness', min: 0, max: 0.5, step: 0.01, tooltip: 'Ambient brightness inside unlit rooms so dark offices still show faint interior depth instead of flat black holes.' },
      { kind: 'range', key: 'glassReflection', label: 'Glass Reflection', min: 0, max: 1, step: 0.02, tooltip: 'Strength of sky Fresnel reflections on window panes. Automatically damped by uNightFactor at night so unlit glass stays darker than masonry.' },
      { kind: 'range', key: 'paneWarpStrength', label: 'Per-Pane Optical Warp', min: 0, max: 0.05, step: 0.002, tooltip: 'Subtle per-pane optical normal distortion simulating slight architectural glass waviness in reflections. Zero extra texture fetches.' },
      { kind: 'bool', key: 'colorTempVariation', label: 'Color Temp Variation', tooltip: 'Enables realistic warm-to-cool Kelvin tint diversity across lit office and apartment rooms. Live uniform toggle.' },
      { kind: 'bool', key: 'officeFloorBanding', label: 'Office Floor Bands', tooltip: 'Adds subtle rhythmic brightness/occupancy banding by floor to break up repetitive tower facades. Shared with horizon impostors.' },
      { kind: 'range', key: 'windowRecessDepth', label: 'Window Recess (m)', min: 0.02, max: 0.35, step: 0.01, tooltip: 'Shader-raycast exterior reveal/jamb depth (m) for recessed sills and side jambs without adding real 3D geometry.' },
      { kind: 'range', key: 'mullionBevelStrength', label: 'Mullion Bevel', min: 0, max: 1.5, step: 0.05, tooltip: 'Strength of analytical specular/shadow bevel shading on virtual window mullions. Enhances close-up crispness at minimal ALU cost.' },
      { kind: 'range', key: 'blindParallaxOffset', label: 'Blind Parallax (m)', min: 0, max: 0.3, step: 0.01, tooltip: 'Sets interior blinds slightly behind the outer glass plane (m) so they shift realistically with viewing angle.' },
      { kind: 'range', key: 'mullionShadowStrength', label: 'Mullion Shadow', min: 0, max: 0.8, step: 0.02, tooltip: 'Darkens interior rooms directly beneath virtual mullions and upper lintels for believable recessed window depth.' },
      { kind: 'range', key: 'litRatioUpper', label: 'Lit Ratio (Upper)', min: 0, max: 1, step: 0.01, tooltip: 'Fraction of upper-floor rooms switched ON (0–1). Updates shared occupancy thresholds live with zero geometry rebuild.' },
      { kind: 'range', key: 'litRatioStorefront', label: 'Lit Ratio (Storefront)', min: 0, max: 1, step: 0.01, tooltip: 'Fraction of ground-floor retail storefronts switched ON (0–1). Live uniform update.' },
      { kind: 'range', key: 'blindClosedRatio', label: 'Blind Closed Ratio', min: 0, max: 1, step: 0.01, tooltip: 'Fraction of windows with lowered venetian blinds (0–1). Live uniform update.' },
    ],
  },
  {
    id: 'crowns',
    title: 'Skyline & Art Deco Crowns',
    toggleKey: 'enabled',
    toggleRequiresRebuild: true,
    controls: [
      { kind: 'range', key: 'spireMinFloors', label: 'Spire Min Floors', min: 15, max: 50, step: 1, requiresRebuild: true, tooltip: 'Minimum floor count required before an Art Deco tower may receive a landmark needle spire (keeps spires reserved for hero towers). Requires rebuild.' },
      { kind: 'range', key: 'spireProbability', label: 'Spire Probability', min: 0, max: 1, step: 0.01, requiresRebuild: true, tooltip: 'Chance (0–1) that a qualifying tall Art Deco tower spawns a needle spire instead of a flat parapet or ziggurat. Requires rebuild.' },
      { kind: 'range', key: 'spireMinHeight', label: 'Spire Min Height (m)', min: 4, max: 20, step: 0.5, requiresRebuild: true, tooltip: 'Minimum tapered spire needle height (m) for qualifying landmark towers. Requires rebuild.' },
      { kind: 'range', key: 'spireMaxHeight', label: 'Spire Max Height (m)', min: 10, max: 40, step: 0.5, requiresRebuild: true, tooltip: 'Maximum tapered spire needle height (m) for qualifying landmark towers. Requires rebuild.' },
      { kind: 'range', key: 'zigguratProbability', label: 'Ziggurat Probability', min: 0, max: 1, step: 0.01, requiresRebuild: true, tooltip: 'Chance (0–1) an Art Deco tower uses a stepped ziggurat crown cap instead of a flat bulkhead parapet. Requires rebuild.' },
      { kind: 'range', key: 'crownUplighting', label: 'Crown Uplighting', min: 0, max: 2.0, step: 0.05, tooltip: 'Intensity of architectural night uplighting washing the upper setbacks and crowns of tall towers. Shared uniform; live update.' },
      { kind: 'bool', key: 'faaBeaconsEnabled', label: 'FAA Rooftop Beacons', tooltip: 'Toggles blinking red FAA aviation warning beacons on tall rooftop spires and crowns. Live uniform/visibility toggle.' },
    ],
  },
  {
    id: 'materials',
    title: 'Masonry Textures & Vertex AO',
    toggleKey: 'proceduralTextures',
    toggleRequiresRebuild: false,
    controls: [
      { kind: 'bool', key: 'bakedVertexAO', label: 'Baked Vertex AO', tooltip: 'Enables baked vertex-color ambient occlusion (ground grime, overhang contact shadows, window recesses) on primary masonry. Zero per-frame GPU cost.' },
      { kind: 'range', key: 'groundGrimeHeight', label: 'Grime Height (m)', min: 0, max: 10, step: 0.25, requiresRebuild: true, tooltip: 'Height (m) above the sidewalk where baked contact grime and street splash darkening fade out. Requires city rebuild.' },
      { kind: 'range', key: 'groundGrimeDarkness', label: 'Grime Brightness', min: 0.2, max: 1.0, step: 0.02, requiresRebuild: true, tooltip: 'Brightness floor of baked ground grime at y = 0 (lower = dirtier base). Requires city rebuild.' },
      { kind: 'range', key: 'masonryWeathering', label: 'Masonry Weathering', min: 0, max: 1.2, step: 0.05, tooltip: 'Analytical world-space rainwater mottling, mortar course grooves, and streak contrast on building walls. Zero extra texture lookups; live update.' },
      { kind: 'select', tooltip: 'Maximum anisotropic texture filtering for road/masonry maps. Higher values sharpen grazing avenue textures at modest memory-bandwidth cost.', key: 'anisotropyCap', label: 'Texture Anisotropy Cap', options: [
        { value: '1', label: '1×' },
        { value: '2', label: '2×' },
        { value: '4', label: '4×' },
        { value: 'max', label: 'Max Hardware' },
      ] },
    ],
  },
  {
    id: 'zoning',
    title: 'Macro Skyline Zoning & Parks',
    toggleKey: 'enabled',
    toggleRequiresRebuild: true,
    controls: [
      { kind: 'range', key: 'zoningHeightContrast', label: 'Zoning Height Contrast', min: 0, max: 1, step: 0.02, requiresRebuild: true, tooltip: 'Exaggerates height difference between Midtown/Downtown skyline peaks and lower residential valleys. Requires city rebuild.' },
      { kind: 'range', key: 'heroTowerProbability', label: 'Hero Tower Frequency', min: 0, max: 0.3, step: 0.01, requiresRebuild: true, tooltip: 'Frequency (0–0.3) of oversized landmark hero towers standing out above surrounding zoning. Requires city rebuild.' },
      { kind: 'range', key: 'heroTowerMultiplier', label: 'Hero Tower Height ×', min: 1.0, max: 2.2, step: 0.05, requiresRebuild: true, tooltip: 'Height multiplier applied to selected hero towers. Requires city rebuild.' },
      { kind: 'range', key: 'parkDensity', label: 'Park / Plaza Density', min: 0, max: 0.35, step: 0.01, requiresRebuild: true, tooltip: 'Fraction of city blocks converted into green parks/plazas (0–0.35), shared deterministically between real chunks and horizon impostors. Requires rebuild.' },
    ],
  },
  {
    id: 'streetscape',
    title: 'Streetscape & Curb Props',
    toggleKey: 'enabled',
    toggleRequiresRebuild: true,
    controls: [
      { kind: 'range', key: 'sidewalkHeight', label: 'Sidewalk Height (m)', min: 0.05, max: 0.3, step: 0.01, requiresRebuild: true, tooltip: 'Vertical elevation (m) of raised chamfered sidewalks and building bases above the y = 0 roadbed. Requires rebuild (keep matched with Jolt curb colliders).' },
      { kind: 'range', key: 'streetlampSpacing', label: 'Lamp Spacing (m)', min: 10, max: 40, step: 1, requiresRebuild: true, tooltip: 'Longitudinal spacing (m) between cobra-head streetlamps along avenues and cross streets. Requires city rebuild.' },
      { kind: 'bool', key: 'analyticNightLighting', label: 'Analytic Night Grid Light', tooltip: 'Enables the C1-continuous analytic street/avenue night lighting shader replacing heavy dynamic PointLights. Zero extra lights or draw calls.' },
      { kind: 'range', key: 'streetLightIntensity', label: 'Streetlight Intensity', min: 0, max: 3.0, step: 0.05, tooltip: 'Brightness of analytic streetlamp illumination and shared emissive luminaire globes (street & park lamps) across lit presets. Live uniform update.' },
      { kind: 'range', key: 'avenueGlowIntensity', label: 'Avenue River Glow', min: 0, max: 2.5, step: 0.05, tooltip: 'Intensity of warm golden canyon river glow bouncing between flanking buildings along avenues at night. Live uniform update.' },
      { kind: 'range', key: 'storefrontSpillIntensity', label: 'Storefront Spill', min: 0, max: 3.0, step: 0.05, tooltip: 'Intensity of warm light spilling from lit ground-floor storefronts onto adjacent sidewalks and facades. Live uniform update.' },
      { kind: 'bool', key: 'lightPoolsEnabled', label: 'Legacy Light Decals', requiresRebuild: true, tooltip: 'Toggles legacy additive decal quads under streetlamps (normally superseded by analytic night lighting). Adds instanced overdraw; requires rebuild.' },
      { kind: 'range', key: 'lightPoolIntensity', label: 'Light Pool Opacity', min: 0, max: 2.5, step: 0.05, tooltip: 'Opacity multiplier for park globe-lamp ground pools and legacy streetlamp light-pool decals. Live uniform update.' },
      { kind: 'bool', key: 'volumetricCones', label: 'Volumetric Lamp Cones', tooltip: 'Toggles soft transparent volumetric light-cone meshes hanging beneath streetlamps at night. Adds transparent overdraw.' },
      { kind: 'range', key: 'volumetricConeOpacity', label: 'Cone Opacity', min: 0, max: 0.4, step: 0.01, tooltip: 'Opacity of night volumetric lamp cones. High values can wash out street contrast; live update.' },
      { kind: 'range', key: 'awningCoverage', label: 'Awning Coverage', min: 0, max: 1, step: 0.05, requiresRebuild: true, tooltip: 'Fraction of ground-floor retail bays receiving 3D pitched fabric awnings (0–1). Requires city rebuild.' },
      { kind: 'bool', key: 'treesEnabled', label: 'Street Trees', requiresRebuild: true, tooltip: 'Spawns street trees inside sunken soil/iron grates (maintaining awning clearance). Shares one instanced alpha-card batch; requires rebuild.' },
      { kind: 'bool', key: 'parkedCarsEnabled', label: 'Parked Sport Coupes', requiresRebuild: true, tooltip: 'Spawns up to one parked sport coupe per street block along the right-hand curb using a single instanced multi-part batch. Requires rebuild.' },
      { kind: 'range', key: 'carSpawnChance', label: 'Car Spawn Chance (max 1/street)', min: 0, max: 1, step: 0.05, requiresRebuild: true, tooltip: 'Probability (0–1) a block spawns its single allowed parked sport coupe. Requires city rebuild.' },
      { kind: 'range', key: 'carMetallic', label: 'Car Metallic / Clearcoat', min: 0, max: 1, step: 0.02, tooltip: 'Metallic clearcoat sheen of parked sport coupe paint reflecting the PMREM environment map. Live uniform update.' },
      { kind: 'range', key: 'carPaintGloss', label: 'Car Paint Clearcoat', min: 0, max: 1, step: 0.02, tooltip: 'Controls dual-lobe clearcoat reflection strength and horizon ribbon sharpness on hero and parked sport coupe paint. Live uniform update.' },
      { kind: 'range', key: 'carGlassOpacity', label: 'Car Glass Tint', min: 0.15, max: 0.75, step: 0.02, tooltip: 'Controls base head-on smoked tint opacity of hero car windows for cabin silhouette readability vs. privacy. Live uniform update.' },
      { kind: 'range', key: 'headlightIntensity', label: 'Car Night Lights', min: 0.2, max: 4.0, step: 0.1, tooltip: 'HDR emissive intensity of parked car LED headlights and taillights at night (drives selective bloom). Live uniform update.' },
      { kind: 'range', key: 'carFadeDistance', label: 'Car LOD / Fade Distance (m)', min: 80, max: 260, step: 5, tooltip: 'Distance (m) where parked sport coupes finish fading/shrinking out to save vertex and fragment work. Live uniform update.' },
      { kind: 'range', key: 'tireTrackContrast', label: 'Tire Track Contrast', min: 0, max: 1, step: 0.05, requiresRebuild: true, tooltip: 'Darkness of baked longitudinal tire-track wear paths in driving lanes. Requires city rebuild.' },
      { kind: 'range', key: 'markingWear', label: 'Marking Wear', min: 0, max: 1, step: 0.05, requiresRebuild: true, tooltip: 'Weathering/scuff wear applied to non-emissive road lane lines and crosswalk paint. Requires city rebuild.' },
      { kind: 'range', key: 'canyonBounceIntensity', label: 'Canyon Bounce Fill', min: 0, max: 1.5, step: 0.02, tooltip: 'Warm urban bounce light lifting shaded street trenches below y = 26m so canyons stay readable without washing out rooftops. Live update.' },
      { kind: 'color', key: 'canyonBounceColor', label: 'Canyon Bounce Tint', tooltip: 'Tint of street-canyon bounce fill below y = 26m (typically warm amber/sodium at night). Live update.' },
      { kind: 'range', key: 'asphaltAlbedoScale', label: 'Asphalt Albedo Scale', min: 0.5, max: 2.0, step: 0.05, tooltip: 'Diffuse brightness multiplier for weathered charcoal-slate asphalt across chunk roads and infinite ground. Live update.' },
      { kind: 'range', key: 'sidewalkAlbedoScale', label: 'Sidewalk Albedo Scale', min: 0.5, max: 1.6, step: 0.05, tooltip: 'Diffuse brightness multiplier for mid-grey concrete sidewalks. Avoid over-bright values that reflect excessive sky light.' },
      { kind: 'range', key: 'roadGrimeStrength', label: 'Tire-Wear / Road Grime', min: 0, max: 1.5, step: 0.05, tooltip: 'World-space road grime, oil staining, and tire-wear breakup strength synced with infiniteGround. Live update.' },
      { kind: 'range', key: 'ambientShadowFloor', label: 'Shadow Floor (Ambient Only)', min: 0, max: 0.3, step: 0.01, tooltip: 'Ambient-only minimum radiance floor inside deep shaded street trenches to prevent pure black crush without altering sunlit roofs.' },
      { kind: 'range', key: 'storefrontSidewalkSpill', label: 'Storefront Sidewalk Spill', min: 0, max: 1.5, step: 0.05, tooltip: 'Warm sidewalk splash immediately outside retail windows during Golden Hour and Dusk presets. Live update.' },
    ],
  },
  {
    id: 'trees',
    title: 'Street Trees & Impostors',
    controls: [
      { kind: 'range', key: 'canopyScale', label: 'Canopy Scale', min: 0.75, max: 1.3, step: 0.05, requiresRebuild: true, tooltip: 'Overall scale multiplier for street and park tree crowns. Requires cache rebuild.' },
      { kind: 'range', key: 'leafCardCount', label: 'Leaf Card Count', min: 3, max: 12, step: 1, requiresRebuild: true, tooltip: 'Number of alpha-tested foliage cards per tree crown (higher looks fuller but increases overdraw). Requires cache rebuild.' },
      { kind: 'range', key: 'leafCardSize', label: 'Leaf Card Size', min: 0.75, max: 1.3, step: 0.05, requiresRebuild: true, tooltip: 'Size multiplier of individual foliage cards within each tree crown. Requires cache rebuild.' },
      { kind: 'range', key: 'alphaTest', label: 'Leaf Alpha Test', min: 0.1, max: 0.8, step: 0.01, tooltip: 'Alpha cutoff threshold for crisp foliage card edges (default 0.42). Higher thins leaves; lower can introduce blocky fringes.' },
      { kind: 'bool', key: 'alphaToCoverage', label: 'Alpha-to-Coverage', tooltip: 'Uses 4× MSAA alpha-to-coverage for smooth anti-aliased leaf silhouettes without sorting overhead. Requires WebGL2 MSAA scene pass.' },
      { kind: 'color', key: 'leafTint', label: 'Leaf Tint', tooltip: 'Color tint multiplier applied to foliage card and crossed-impostor leaf pixels. Live uniform update.' },
      { kind: 'range', key: 'leafBrightness', label: 'Leaf Brightness', min: 0.5, max: 1.6, step: 0.05, tooltip: 'Brightness multiplier on tree foliage to match daylight or night ambient levels. Live uniform update.' },
      { kind: 'bool', key: 'impostorEnabled', label: 'Distant Impostor', tooltip: 'Swaps distant tree crowns to crossed-quad impostors inside the same single opaque draw call to cut close-up foliage overdraw.' },
      { kind: 'range', key: 'impostorDistance', label: 'Impostor Distance (m)', min: 20, max: 160, step: 1, tooltip: 'Distance (m) from the gameplay camera where leaf cards crossfade to crossed-quad tree impostors (default ~82m). Live uniform update.' },
      { kind: 'range', key: 'impostorTransition', label: 'Impostor Crossfade (m)', min: 0, max: 40, step: 1, tooltip: 'Transition band width (m) over which close leaf cards and distant tree impostors cross-dissolve. Wider bands soften swaps.' },
    ],
  },
  {
    id: 'environmentMotion',
    title: 'Environmental Motion',
    toggleKey: 'enabled',
    controls: [
      { kind: 'range', key: 'windStrength', label: 'Wind Strength', min: 0, max: 1.5, step: 0.05, tooltip: 'Global urban breeze strength driving flags, awnings, tree sway, litter drift, and steam advection. Live uniform update.' },
      { kind: 'range', key: 'windDirectionDeg', label: 'Wind Direction (°)', min: 0, max: 360, step: 5, tooltip: 'Prevailing horizontal wind direction in degrees across the Manhattan street grid. Live uniform update.' },
      { kind: 'bool', key: 'flagsEnabled', label: 'Fluttering Flags', tooltip: 'Toggles GPU vertex-animated wall banners and rooftop pole flags pinned at their bracket edge.' },
      { kind: 'bool', key: 'awningsEnabled', label: 'Swaying Awnings', tooltip: 'Toggles subtle wind flutter on storefront fabric awning valances.' },
      { kind: 'bool', key: 'treeSwayEnabled', label: 'Tree Canopy Sway', tooltip: 'Toggles height-weighted GPU wind sway inside the shared street and park tree material (0 extra draw calls).' },
      { kind: 'bool', key: 'steamEnabled', label: 'Rising Steam Plumes', tooltip: 'Toggles soft billowing GPU steam plumes rising from manhole grates and rooftop exhaust stacks.' },
      { kind: 'range', key: 'steamIntensity', label: 'Steam Opacity', min: 0, max: 1, step: 0.05, tooltip: 'Controls peak opacity of street-grate and rooftop steam plumes. Live uniform update.' },
      { kind: 'bool', key: 'litterEnabled', label: 'Drifting Litter', tooltip: 'Toggles subtle GPU-driven paper scraps curling gently in street-canyon eddies above sidewalks.' },
      { kind: 'range', key: 'litterDensity', label: 'Litter Density', min: 0, max: 1, step: 0.05, tooltip: 'Controls the fraction of seeded street-litter quads visibly drifting near the curb. Live uniform update.' },
      { kind: 'bool', key: 'lightFlickerEnabled', label: 'Ballast Light Flicker', tooltip: 'Toggles subtle sodium/fluorescent ballast flicker on a small deterministic fraction of streetlamps (0 extra draw calls).' },
      { kind: 'range', key: 'flickerStrength', label: 'Flicker Strength', min: 0, max: 1, step: 0.05, tooltip: 'Amplitude of subtle ballast flicker modulation on affected streetlamp lenses. Live uniform update.' },
      { kind: 'bool', key: 'fansEnabled', label: 'Ventilation Fans', tooltip: 'Toggles GPU-rotated rooftop exhaust fan blades housed inside architectural shrouds.' },
      { kind: 'bool', key: 'birdsEnabled', label: 'Soaring Birds', tooltip: 'Toggles occasional flocks of low-poly pigeons and gulls wheeling smoothly between skyscraper rooftops.' },
      { kind: 'range', key: 'birdDensity', label: 'Bird Flock Density', min: 0, max: 1, step: 0.05, tooltip: 'Controls the visible density of soaring rooftop bird flocks inside the Simulation Bubble. Live uniform update.' },
    ],
  },
  {
    id: 'pedestrians',
    title: 'Pedestrians & Ragdolls',
    toggleKey: 'enabled',
    controls: [
      { kind: 'range', key: 'maxCount', label: 'Max Pedestrians', min: 0, max: 32, step: 1, tooltip: 'Maximum number of active sidewalk pedestrians spawned around the camera XZ position.' },
      { kind: 'range', key: 'spawnRadiusM', label: 'Spawn Radius (m)', min: 20, max: 120, step: 2, tooltip: 'Ground-plane XZ distance from the camera within which pedestrians spawn on active sidewalks.' },
      { kind: 'range', key: 'despawnRadiusM', label: 'Despawn Radius (m)', min: 28, max: 140, step: 2, tooltip: 'Outer ground-plane XZ distance beyond which active pedestrians and ragdolls despawn cleanly.' },
      { kind: 'range', key: 'maxCameraHeightM', label: 'Max Camera Height (m)', min: 8, max: 80, step: 2, tooltip: 'Camera altitude ceiling above which pedestrian spawning is suppressed for rooftop and free-fly views.' },
      { kind: 'range', key: 'crossingProbability', label: 'Crosswalk Chance', min: 0, max: 1, step: 0.05, tooltip: 'Probability that a walking pedestrian crosses at a marked zebra crosswalk upon reaching a corner.' },
      { kind: 'range', key: 'idleProbability', label: 'Idle Pause Chance', min: 0, max: 1, step: 0.05, tooltip: 'Probability that a pedestrian pauses briefly in the Idle animation instead of walking continuously.' },
      { kind: 'range', key: 'walkSpeedScale', label: 'Walk Speed Scale', min: 0.4, max: 2.0, step: 0.05, tooltip: 'Global multiplier applied to pedestrian sidewalk and crosswalk locomotion speeds.' },
      { kind: 'range', key: 'lod1DistanceM', label: 'LOD1 Distance (m)', min: 10, max: 60, step: 1, tooltip: 'Distance at which pedestrian meshes transition from LOD0 (5.4k tris) to LOD1 (2.5k tris).' },
      { kind: 'range', key: 'lod2DistanceM', label: 'LOD2 Distance (m)', min: 25, max: 100, step: 1, tooltip: 'Distance at which pedestrian meshes transition from LOD1 (2.5k tris) to LOD2 (1.2k tris).' },
      { kind: 'range', key: 'maxRagdolls', label: 'Max Active Ragdolls', min: 1, max: 12, step: 1, tooltip: 'Maximum number of simultaneous 15-body Jolt physics ragdolls before recycling the oldest.' },
      { kind: 'range', key: 'ragdollLifetimeSec', label: 'Ragdoll Lifetime (s)', min: 3, max: 30, step: 1, tooltip: 'Seconds a struck pedestrian remains a live physics ragdoll before despawning cleanly.' },
      { kind: 'range', key: 'ragdollPropBreakSpeedMs', label: 'Ragdoll Prop Break (m/s)', min: 2.5, max: 18, step: 0.5, tooltip: 'Minimum ragdoll body speed required to break trash bins or hydrants via the breakable-prop system.' },
    ],
  },
  {
    id: 'skyDome',
    title: 'Atmospheric Sky & Weather',
    toggleKey: 'enabled',
    controls: [
      { kind: 'color', key: 'zenithColor', label: 'Zenith Color', tooltip: 'Fallback sky color straight overhead when procedural atmospheric LUT is overridden. Live update.' },
      { kind: 'color', key: 'horizonColor', label: 'Horizon Color', tooltip: 'Fallback sky color along the horizon line. Live update.' },
      { kind: 'select', tooltip: 'Preset selector for sky cloud layer (none, light-high cirrus, thick-fluffy cumulus, or dark-stormy). Higher coverage increases sky-slice compute cost.', key: 'cloudMode', label: 'Cloud Mode', options: [
        { value: 'none', label: 'No Clouds' },
        { value: 'light-high', label: 'Light High' },
        { value: 'thick-fluffy', label: 'Thick Fluffy' },
        { value: 'dark-stormy', label: 'Dark Stormy' },
      ] },
      { kind: 'range', key: 'cirrusCoverage', label: 'Cirrus Coverage', min: 0, max: 1, step: 0.01, tooltip: 'Amount of thin high-altitude cirrus streaks in the procedural sky. Very low GPU cost.' },
      { kind: 'range', key: 'cirrusSpeed', label: 'Cirrus Drift (m/s)', min: 0, max: 55, step: 1, tooltip: 'Drift speed (m/s) of high-altitude cirrus cloud layers. Live update.' },
      { kind: 'range', key: 'cloudCoverage', label: 'Volumetric Coverage', min: 0, max: 1, step: 0.01, tooltip: 'Volumetric cumulus cloud coverage (0–1). Increases raymarched cloud fill and casts moving shadows onto the city.' },
      { kind: 'range', key: 'cloudDensity', label: 'Cloud Density', min: 0.15, max: 2, step: 0.02, tooltip: 'Optical thickness of volumetric clouds (affects self-shadowing and silver lining contrast). Live update.' },
      { kind: 'range', key: 'cloudErosion', label: 'Worley Erosion', min: 0, max: 1, step: 0.02, tooltip: 'High-frequency Worley noise carving wispy edges into volumetric clouds. Live update.' },
      { kind: 'range', key: 'cloudBase', label: 'Cloud Base (m)', min: 400, max: 6000, step: 50, tooltip: 'Altitude (m) of the bottom of the volumetric cloud layer. Live update.' },
      { kind: 'range', key: 'cloudThickness', label: 'Cloud Thickness (m)', min: 400, max: 4500, step: 50, tooltip: 'Vertical depth (m) of the volumetric cloud deck. Higher values increase raymarch step spacing or contrast.' },
      { kind: 'range', key: 'windSpeed', label: 'Wind (m/s)', min: 0, max: 70, step: 1, tooltip: 'Horizontal advection speed (m/s) of volumetric clouds and city cloud shadows. Live update.' },
      { kind: 'range', key: 'stormAbsorption', label: 'Storm Absorption', min: 0.5, max: 4, step: 0.05, tooltip: 'Light extinction factor inside dense cloud cores for dramatic overcast/storm darkening. Live update.' },
      { kind: 'bool', key: 'sheetLightning', label: 'Sheet Lightning', tooltip: 'Enables periodic subtle internal lightning flashes inside dark storm clouds. Live update.' },
      { kind: 'range', key: 'lightningFrequency', label: 'Lightning Flashes / Min', min: 0, max: 14, step: 0.5, tooltip: 'Average number of sheet lightning flashes per minute when storm lightning is enabled.' },
      { kind: 'bool', key: 'sunOverride', label: 'Override Solar Direction', tooltip: 'Decouples sky/cloud sun direction from lighting.sunElevation/sunAzimuth for dramatic artistic backlighting. Live toggle.' },
      { kind: 'range', key: 'sunElevation', label: 'Solar Override Elevation (°)', min: 1, max: 89, step: 1, tooltip: 'Manual sky-dome sun elevation (°) used only when Override Solar Direction is active.' },
      { kind: 'range', key: 'sunAzimuth', label: 'Solar Override Azimuth (°)', min: 0, max: 360, step: 1, tooltip: 'Manual sky-dome sun azimuth (°) used only when Override Solar Direction is active.' },
      { kind: 'range', key: 'turbidity', label: 'Turbidity', min: 1, max: 10, step: 0.1, tooltip: 'Atmospheric haze/aerosol turbidity affecting warm horizon glow and sky desaturation. Triggers Sky-View LUT update.' },
      { kind: 'range', key: 'mieScale', label: 'Mie Scale', min: 0, max: 3, step: 0.05, tooltip: 'Strength of forward Mie scattering halo around the sun disk and directional horizon fog.' },
      { kind: 'range', key: 'moonPhase', label: 'Moon Phase', min: 0, max: 1, step: 0.01, tooltip: 'Illuminated lunar disk phase (0 = new moon, 1 = full moon) in the night sky dome. Live update.' },
      { kind: 'range', key: 'starIntensity', label: 'Stars', min: 0, max: 2, step: 0.02, tooltip: 'Brightness of procedural night sky starfield. Fades out automatically during twilight and daylight.' },
      { kind: 'range', key: 'cityGlowIntensity', label: 'Metropolitan Night Glow', min: 0, max: 2, step: 0.02, tooltip: 'Warm orange urban light-pollution dome rising from the city horizon at night. Live update.' },
      { kind: 'bool', key: 'lensFlareEnabled', label: 'Lens Flare', tooltip: 'Renders additive screen-space sun lens flare overlay (renderOrder 1001) when looking toward the sun.' },
      { kind: 'range', key: 'lensFlareIntensity', label: 'Lens Flare Intensity', min: 0, max: 1, step: 0.02, tooltip: 'Brightness multiplier for sun lens flare ghosts and halo.' },
      { kind: 'bool', key: 'directionalFog', label: 'Directional Horizon Fog', tooltip: 'Couples distant city fog color to the atmospheric Sky-View LUT at zero elevation so haze matches sunward vs. anti-sunward sky.' },
      { kind: 'range', key: 'cloudShadowStrength', label: 'City Cloud Shadows', min: 0, max: 1, step: 0.02, tooltip: 'Darkening strength of drifting cloud shadows projected onto buildings and roads via the shared weather map.' },
      { kind: 'select', tooltip: 'Amortizes volumetric cloud texture updates across N frames (more slices = lower per-frame GPU cost, slower cloud motion updates).', key: 'cloudSliceDivisor', label: 'Cloud Slice Divisor', options: [
        { value: '8', label: '8 slices' },
        { value: '16', label: '16 slices' },
        { value: '32', label: '32 slices' },
      ] },
    ],
  },
  {
    id: 'bloom',
    title: 'Selective Bloom',
    toggleKey: 'enabled',
    controls: [
      { kind: 'range', key: 'strength', label: 'Bloom Strength', min: 0, max: 1.2, step: 0.02, tooltip: 'Intensity of selective HDR bloom glow around emissive lights, windows, and headlights. Zero extra pass cost while bloom is enabled.' },
      { kind: 'range', key: 'threshold', label: 'Luminance Threshold', min: 0.5, max: 1.5, step: 0.02, tooltip: 'Luminance cutoff for bloom extraction (keep >= 0.85 so sunlit masonry stays crisp while HDR lights glow). Live update.' },
      { kind: 'range', key: 'radius', label: 'Bloom Radius', min: 0, max: 1.0, step: 0.02, tooltip: 'Spatial spread radius of the separable Gaussian bloom blur kernel. Live update.' },
      { kind: 'bool', key: 'halfResolution', label: 'Half-Res Selective Bloom', tooltip: 'Runs UnrealBloomPass at half resolution (4× fewer pixels) for much faster post-processing with nearly identical soft glow.' },
    ],
  },
  {
    id: 'ultraRealism',
    title: 'Ultra-Realism Rendering',
    toggleKey: 'normalMaps',
    controls: [
      { kind: 'range', key: 'asphaltWetness', label: 'Asphalt Wetness', min: 0, max: 1, step: 0.05, tooltip: 'Adds glossy specular puddle/wetness sheen to roadbed asphalt reflecting night lights and sky PMREM. Live uniform update.' },
      { kind: 'range', key: 'glassWarping', label: 'Glass Warping', min: 0, max: 0.08, step: 0.002, tooltip: 'Global optical refraction/distortion factor for window pane reflections. Live uniform update.' },
      { kind: 'bool', key: 'carContactShadows', label: 'Car Contact Shadows', tooltip: 'Renders analytic soft contact shadow quads directly beneath parked and player cars for grounded placement without dynamic shadow casters.' },
      { kind: 'range', key: 'carContactShadowOpacity', label: 'Car Shadow Opacity', min: 0, max: 1, step: 0.02, tooltip: 'Darkness of analytic car contact shadows on the roadbed.' },
      { kind: 'range', key: 'carContactShadowScale', label: 'Car Shadow Scale', min: 0.7, max: 1.4, step: 0.02, tooltip: 'Footprint scale multiplier for analytic car contact shadows.' },
    ],
  },
  {
    id: 'rails',
    title: 'On-Rails Cruise',
    controls: [
      { kind: 'bool', key: 'vehicleEnabled', label: 'Vehicle On-Rails', tooltip: 'Drives the player vehicle autonomously straight down the avenue at constant speed for repeatable streaming/shadow profiling.' },
      { kind: 'range', key: 'vehicleSpeedKmh', label: 'Vehicle Speed (km/h)', min: 20, max: 500, step: 5, tooltip: 'Target cruise speed (km/h) for Vehicle On-Rails mode. Higher speeds stress chunk streaming and Jolt collider prefetch.' },
      { kind: 'bool', key: 'noclipEnabled', label: 'No-Clip On-Rails', tooltip: 'Flies the no-clip camera straight down the avenue at constant speed and altitude for unobstructed visual streaming audits.' },
      { kind: 'range', key: 'noclipSpeedKmh', label: 'No-Clip Speed (km/h)', min: 20, max: 800, step: 5, tooltip: 'Target horizontal speed (km/h) for No-Clip On-Rails mode.' },
      { kind: 'range', key: 'noclipAltitudeM', label: 'No-Clip Altitude (m)', min: 2, max: 280, step: 1, tooltip: 'Fixed altitude (m) maintained during No-Clip On-Rails flight.' },
    ],
  },
  {
    id: 'flyby',
    title: 'Cinematic Flyby & Recording',
    controls: [
      {
        kind: 'select',
        key: 'aspectPreset',
        tooltip: 'Switches between vertical 9:16 Reels (1080×1920) and Landscape 16:9 framing for cinematic flyby playback and recording.',
        label: 'Format',
        options: [
          { value: 'reels-9-16', label: 'Instagram Reels (9:16 1080×1920)' },
          { value: 'landscape-16-9', label: 'Landscape (16:9)' },
        ],
      },
      { kind: 'range', key: 'durationSeconds', label: 'Duration (s)', min: 18, max: 60, step: 1, tooltip: 'Total runtime (s) of the 4-act cinematic camera spline flyby.' },
      { kind: 'range', key: 'skylineHeightAboveRoofs', label: 'Skyline Height Above Roofs (m)', min: 40, max: 180, step: 5, tooltip: 'Clearance altitude (m) above nearby skyscraper roofs during Act III/IV aerial sweep.' },
      { kind: 'range', key: 'streetAltitude', label: 'Street Altitude (m)', min: 1.8, max: 3.0, step: 0.1, tooltip: 'Eye-level camera height (m) during Act I street/storefront tracking shot.' },
      { kind: 'range', key: 'storefrontStandoff', label: 'Storefront Standoff (m)', min: 3.0, max: 6.5, step: 0.25, tooltip: 'Lateral distance (m) from ground-floor retail facades during Act I.' },
      { kind: 'range', key: 'windowClimbStandoff', label: 'Window Climb Standoff (m)', min: 6.0, max: 15.0, step: 0.5, tooltip: 'Distance (m) from the hero tower facade during Act II vertical climb.' },
      { kind: 'bool', key: 'fovBreathing', label: 'FOV Breathing', tooltip: 'Enables subtle organic FOV breathing across cinematic transitions.' },
      { kind: 'range', key: 'fovBreathAmount', label: 'FOV Breath Amount', min: 0, max: 1.5, step: 0.05, tooltip: 'Amplitude (°) of subtle FOV oscillation when FOV Breathing is enabled.' },
      { kind: 'range', key: 'maxBankDeg', label: 'Max Bank Angle (°)', min: 0, max: 4, step: 0.1, tooltip: 'Maximum camera roll banking angle (°) during sweeping turns.' },
      { kind: 'range', key: 'cameraDamping', label: 'Camera Damping', min: 2, max: 14, step: 0.5, tooltip: 'Exponential smoothing rate for cinematic camera position and orientation.' },
      { kind: 'range', key: 'gimbalDrift', label: 'Gimbal Drift (m)', min: 0, max: 0.05, step: 0.005, tooltip: 'Tiny handheld gimbal drift amplitude (m) for realistic drone feel.' },
      { kind: 'bool', key: 'loop', label: 'Loop Playback', tooltip: 'Automatically restarts the flyby from Act I when it finishes.' },
      { kind: 'range', key: 'heroSeedOffset', label: 'Hero Tower Pick', min: 0, max: 5, step: 1, repack: true, tooltip: 'Offsets deterministic hero tower selection (0–5) to showcase different Art Deco landmarks. Repacks flyby route.' },
      { kind: 'range', key: 'reelsFov', label: 'Reels FOV (°)', min: 45, max: 95, step: 1, tooltip: 'Base vertical field of view (°) used during 9:16 Reels framing.' },
      { kind: 'range', key: 'recordFps', label: 'Record FPS', min: 30, max: 60, step: 15, tooltip: 'Capture frame rate (30 or 60 FPS) when recording flyby video.' },
      { kind: 'range', key: 'videoBitrateMbps', label: 'Bitrate (Mbps)', min: 6, max: 30, step: 1, tooltip: 'Target MediaRecorder video bitrate (Mbps). Higher bitrate preserves fine masonry detail at larger file sizes.' },
    ],
  },
  {
    id: 'streaming',
    title: 'Streaming & Pop-In Protection',
    toggleKey: 'ditherFadeEnabled',
    controls: [
      { kind: 'range', key: 'chunkLoadRadius', label: 'LOD0 Hero Radius (m)', min: 100, max: 900, step: 10, tooltip: 'Radius (m) around the gameplay camera where full-detail LOD0 city chunks stream in. Larger radii increase triangle/draw-call load.' },
      { kind: 'range', key: 'streetDetailRadius', label: 'Street Detail Radius (m)', min: 80, max: 350, step: 10, requiresRebuild: true, tooltip: 'Radius (m) where fine streetscape furniture and curbs are generated inside loaded chunks. Requires rebuild.' },
      { kind: 'range', key: 'outerDetailRadius', label: 'Outer Relief Radius (m)', min: 60, max: 300, step: 10, requiresRebuild: true, tooltip: 'Radius (m) for outer facade trim/relief detail tiers. Requires rebuild.' },
      { kind: 'range', key: 'parkedCarRenderRadius', label: 'Parked Car Radius (m)', min: 60, max: 350, step: 10, requiresRebuild: true, tooltip: 'Maximum distance (m) from camera where parked sport coupes are included in streamed chunks. Requires rebuild.' },
      { kind: 'bool', key: 'frustumCullChunks', label: 'Frustum Cull Chunks', tooltip: 'Enables per-chunk frustum culling via uChunkSlotFrustumVisible so off-screen chunks exit early in the vertex shader (shadow pass ignores this).' },
      { kind: 'bool', key: 'quadrantCullingEnabled', label: '4-Quadrant Pool Culling', requiresRebuild: true, tooltip: 'Splits pooled city geometry into 4 spatial quadrants for tighter CPU/GPU frustum culling. Requires city rebuild.' },
      { kind: 'range', key: 'chunkFadeDuration', label: 'Chunk Fade Duration (s)', min: 0.1, max: 4.0, step: 0.05, tooltip: 'Duration (s) of post-commit chunk detail fade-in. Faster snaps in sooner; slower hides arrival transitions better.' },
      { kind: 'bool', key: 'shaderWindowTrim', label: 'Shader Window Trim', tooltip: 'Enables analytical 3-layer recessed window jamb/sill shading inside interiorWindows.ts with zero extra geometry.' },
      { kind: 'bool', key: 'analyticalMasonryRelief', label: 'Analytical Masonry Relief', tooltip: 'Enables world-space horizontal mortar grooves, sill bands, and lintel AO in building shaders at near/mid distance.' },
      { kind: 'bool', key: 'vertexGeoMorphEnabled', label: 'Vertex Geo-Morph LOD', tooltip: 'In legacy-warp LOD mode, smoothly flattens projecting facade trim depth across the detail fade range to reduce popping.' },
      { kind: 'select', tooltip: 'Switches prop/trim LOD transitions between Legacy Warp (vertex scale shrink) and AAA Rigid (interleaved gradient noise screen-door dissolve + specular AA, zero geometry warp).', key: 'lodFadeMode', label: 'LOD Fade Mode (L)', options: [
        { value: 'legacy-warp', label: 'LEGACY WARP' },
        { value: 'aaa-rigid', label: 'AAA RIGID' },
      ] },
      { kind: 'bool', key: 'smoothDetailDither', label: 'Smooth Detail Dither', tooltip: 'Applies smooth IGN/screen-door distance fading on architectural trim and detail batches across Detail Fade Near–Far.' },
      { kind: 'range', key: 'detailFadeNear', label: 'Detail Fade Near (m)', min: 60, max: 220, step: 5, tooltip: 'Distance (m) from the gameplay camera where facade trim/detail LOD fade begins.' },
      { kind: 'range', key: 'detailFadeFar', label: 'Detail Fade Far (m)', min: 100, max: 300, step: 5, tooltip: 'Distance (m) from the gameplay camera where facade trim/detail finishes fading out.' },
      { kind: 'range', key: 'detailFadeBrightnessFloor', label: 'Detail Fade Brightness Floor', min: 0.4, max: 1.0, step: 0.02, tooltip: 'Minimum brightness anchor used by legacy-warp detail fade so distant trim does not flash dark.' },
      { kind: 'bool', key: 'deterministicWindowHash', label: 'Deterministic Window Hash', requiresRebuild: true, tooltip: 'Uses fixed world-coordinate hashes for window lit states and blinds so panes never flicker when chunks reload. Requires rebuild.' },
    ],
  },
  {
    id: 'horizon',
    title: 'Far-Horizon Skyline & Haze',
    toggleKey: 'horizonImpostorsEnabled',
    controls: [
      { kind: 'bool', key: 'infiniteGroundEnabled', label: 'Infinite Avenue Ground', tooltip: 'Renders the infinite avenue ground plane (renderOrder 20, after impostors for Early-Z skipping) seamlessly beyond loaded chunks.' },
      { kind: 'bool', key: 'impostorEarlyZOrder', label: 'Impostor Early-Z Order', tooltip: 'Draws opaque horizon impostors (renderOrder 10) before infinite ground (20) so Early-Z rejects occluded ground pixels.' },
      { kind: 'bool', key: 'impostorFogEnabled', label: 'Impostor Shared Height Fog', tooltip: 'Applies the exact shared elevation-attenuated height fog formula to horizon impostors so silhouettes blend seamlessly into the skyline.' },
      { kind: 'range', key: 'lod1ProxyRadiusM', label: 'LOD1 Proxy Radius (m)', min: 200, max: 800, step: 10, repack: true, tooltip: 'Outer radius (m) of the mid-distance LOD1 horizon proxy ring. Repacks impostor buffers.' },
      { kind: 'range', key: 'horizonRadius', label: 'LOD2 Horizon Radius (m)', min: 1000, max: 2500, step: 50, repack: true, tooltip: 'Outer radius (m) of the far LOD2 horizon skyline ring (up to 2.5km). Larger radii increase distant coverage and ring vertex count.' },
      { kind: 'range', key: 'impostorInwardEpsilon', label: 'Impostor Inward Epsilon (m)', min: 0, max: 0.3, step: 0.01, repack: true, tooltip: 'Tiny inward inset (m) on impostor walls to eliminate Z-fighting where real LOD0 chunks temporarily overlap impostors during handoff.' },
      { kind: 'range', key: 'impostorVertexAoIntensity', label: 'Impostor Vertex AO', min: 0, max: 1.5, step: 0.05, tooltip: 'Intensity of macro crevice and street-level ambient occlusion baked onto horizon impostor boxes.' },
      { kind: 'range', key: 'openGlassArea', label: 'Impostor Open-Glass Area', min: 0.2, max: 1, step: 0.01, tooltip: 'Effective unoccluded glass area scaling emissive room brightness on distant impostors to match real window mullion coverage.' },
      { kind: 'bool', key: 'shadowHeightMapEnabled', label: 'Horizon Shadow Height Map', tooltip: 'Enables the worker-rasterized R16F macro height-map shadow (2km×2km, 8-step sun raymarch) shared across real buildings and horizon impostors.' },
      { kind: 'select', key: 'shadowHeightResolution', label: 'Shadow Map Resolution', options: [{ value: '256', label: '256 × 256' }, { value: '512', label: '512 × 512' }], repack: true, tooltip: 'Resolution of the centered macro skyline height map (256² = 8m/texel, 512² = 4m/texel default). Repacks worker buffers.' },
      { kind: 'range', key: 'shadowHeightSoftness', label: 'Macro Shadow Softness (m)', min: 0.5, max: 20, step: 0.5, tooltip: 'Penumbra softness (m) applied to the 8-step horizon shadow raymarch.' },
      { kind: 'range', key: 'shadowHeightStrength', label: 'Macro Shadow Strength', min: 0, max: 1, step: 0.02, tooltip: 'Maximum occlusion darkening from macro skyline shadows (0 = off, 1 = full darkening).' },
      { kind: 'bool', key: 'shadowHeightHandoff', label: 'Real to Horizon Shadow Handoff', tooltip: 'Blends real building PCF shadows smoothly into macro height-map shadows across the frustum edge so distant occlusion has no seam.' },
      { kind: 'range', key: 'rooftopWeathering', label: 'Rooftop Weathering / Grime', min: 0, max: 1.5, step: 0.05, tooltip: 'Intensity of procedural rooftop tar seams, mottling, and drainage grime.' },
      { kind: 'range', key: 'rooftopClutterDensity', label: 'Rooftop Clutter Density', min: 0, max: 1.5, step: 0.05, requiresRebuild: true, tooltip: 'Spawn density of physical rooftop HVAC boxes, water towers, and bulkheads. Requires city rebuild.' },
      { kind: 'range', key: 'crownUplightIntensity', label: 'Shared Crown Uplight Multiplier', min: 0, max: 2, step: 0.05, tooltip: 'Shared multiplier for illuminated skyscraper crowns across both real buildings and horizon impostors.' },
      { kind: 'range', key: 'floorBandWeight', label: 'Office Floor Band Weight', min: 0, max: 1, step: 0.05, tooltip: 'Controls strength of horizontal office floor occupancy banding shared across real buildings and impostors.' },
      { kind: 'range', key: 'nightPodiumBounce', label: 'Shared Night Podium Bounce', min: 0, max: 1, step: 0.02, tooltip: 'Warm street-level podium bounce rising onto lower impostor walls at night to match real storefront illumination.' },
      { kind: 'range', key: 'farBloomAttenuation', label: 'Far Bloom Retained', min: 0, max: 1, step: 0.05, tooltip: 'Fraction of emissive window HDR bloom retained at maximum horizon distance so far towers do not over-bloom.' },
      { kind: 'range', key: 'shaderLodDistance', label: 'Shader LOD Distance (m)', min: 400, max: 1600, step: 25, tooltip: 'Distance threshold (m) where distant impostor shaders simplify fine facade detail.' },
      { kind: 'range', key: 'fogStart', label: 'Fog Start (m)', min: 0, max: 500, step: 10, tooltip: 'Distance (m) where shared elevation-attenuated height fog begins blending city geometry toward atmospheric haze.' },
      { kind: 'range', key: 'fogDensity', label: 'Fog Density', min: 0.0002, max: 0.005, step: 0.0001, tooltip: 'Exponential density coefficient of shared height fog.' },
      { kind: 'range', key: 'heightFogFalloff', label: 'Height Fog Falloff', min: 0, max: 1, step: 0.02, tooltip: 'Controls how quickly fog thins with altitude y so tall tower crowns pierce cleanly above low street haze.' },
      { kind: 'range', key: 'maxMidFogOpacity', label: 'Max Mid-Fog Opacity', min: 0.2, max: 1.0, step: 0.02, tooltip: 'Upper clamp on mid-distance height fog opacity before the outer horizon sky fade takes over.' },
      { kind: 'range', key: 'outerHorizonFadeStart', label: 'Horizon Fade Start (m)', min: 800, max: 2000, step: 25, tooltip: 'Distance (m) where horizon impostors start fading cleanly into the sky dome.' },
      { kind: 'range', key: 'outerHorizonFadeEnd', label: 'Horizon Fade End (m)', min: 1000, max: 2500, step: 25, tooltip: 'Distance (m) where horizon impostors vanish completely into the sky color.' },
    ],
  },
  {
    id: 'driving',
    title: 'Driving & Physics (Jolt BMW)',
    toggleKey: 'enabled',
    hasDrivingControls: true,
    controls: [
      {
        kind: 'select',
        key: 'handlingPreset',
        tooltip: 'Selects a curated BMW chassis/tire/steering preset (switching manual sliders automatically sets Custom).',
        label: 'Handling Preset',
        options: [
          ...HANDLING_PRESETS.map((p) => ({ value: p.id, label: p.label })),
          { value: 'custom', label: 'Custom' },
        ],
      },
      { kind: 'range', key: 'steerGamma', label: 'Steering Gamma', min: 1.0, max: 2.8, step: 0.05, tooltip: 'Input curve exponent for steering linearity (higher softens small center movements for high-speed stability).' },
      { kind: 'range', key: 'speedSensitivity', label: 'Speed Sensitivity', min: 0, max: 1, step: 0.05, tooltip: 'Reduces maximum steering lock smoothly as vehicle speed rises to prevent twitchiness.' },
      { kind: 'range', key: 'turnInSpeed', label: 'Turn-In Speed', min: 1.5, max: 6.5, step: 0.1, tooltip: 'Rate at which front wheels track toward steering input (higher feels sharper/more darty).' },
      { kind: 'range', key: 'returnMultiplier', label: 'Return / Counter-Steer Mult', min: 1, max: 4, step: 0.1, tooltip: 'Multiplier speeding up rack return-to-center and counter-steer transitions.' },
      { kind: 'range', key: 'casterAssist', label: 'Caster Self-Steer Assist', min: 0, max: 1, step: 0.05, tooltip: 'Self-aligning pneumatic caster assist pulling the wheel gently into a slide during oversteer.' },
      {
        kind: 'select',
        key: 'stabilityMode',
        tooltip: 'Dynamic Stability Control level: DSC ON (strict traction/yaw save), MDM (playful slip), or DSC OFF (full manual control).',
        label: 'Stability Mode',
        options: [
          { value: 'dsc-on', label: 'DSC ON' },
          { value: 'mdm', label: 'MDM (M Dynamic)' },
          { value: 'dsc-off', label: 'DSC OFF' },
        ],
      },
      {
        kind: 'select',
        key: 'cameraView',
        tooltip: 'Selects active driving camera rig (Close Chase, Far Chase, Driver Cockpit, or Hood).',
        label: 'Camera Mode (C Driver · B / - Cycle)',
        options: [
          { value: 'close-chase', label: 'Close Chase' },
          { value: 'far-chase', label: 'Far Chase' },
          { value: 'driver', label: 'Driver Cockpit' },
          { value: 'hood', label: 'Hood' },
        ],
      },
      { kind: 'range', key: 'tireGripScale', label: 'Tire Grip Scale', min: 0.5, max: 1.8, step: 0.05, tooltip: 'Global multiplier on longitudinal and lateral tire friction.' },
      { kind: 'range', key: 'rearGripScale', label: 'Rear Grip Scale', min: 0.5, max: 1.5, step: 0.02, tooltip: 'Independent rear axle grip multiplier (lower induces easier power oversteer/drifting).' },
      { kind: 'range', key: 'handbrakeRearGripMult', label: 'Handbrake Rear Grip', min: 0.15, max: 0.60, step: 0.02, tooltip: 'Rear grip fraction retained while holding the handbrake.' },
      { kind: 'range', key: 'combinedSlipCoupling', label: 'Combined Slip (k)', min: 0.0, max: 1.2, step: 0.05, tooltip: 'Couples braking/throttle slip with cornering grip (friction circle falloff; 0 disables coupling).' },
      { kind: 'bool', key: 'skidmarksEnabled', label: 'Skidmarks On/Off', tooltip: 'Renders persistent tire skidmark ribbons on asphalt when wheels lock or slip.' },
      { kind: 'range', key: 'skidmarksOpacity', label: 'Skidmarks Opacity', min: 0.1, max: 1.0, step: 0.05, tooltip: 'Maximum alpha darkness of rendered tire skidmarks.' },
      { kind: 'bool', key: 'breakablePropsEnabled', label: 'Breakable Street Props', tooltip: 'Allows dynamic street & park props (lamps, hydrants, traffic signals/signs, bins, benches, park lamps) to break loose on impact. Trees stay unbreakable.' },
      { kind: 'range', key: 'breakSpeedThresholdKmh', label: 'Break Threshold (km/h)', min: 8, max: 60, step: 1, tooltip: 'Minimum vehicle speed (km/h) required to shear breakable street props off their mounts.' },
      { kind: 'range', key: 'impactBleedScale', label: 'Impact Speed Bleed', min: 0.2, max: 2.0, step: 0.05, tooltip: 'Scales how much momentum is scrubbed from the player car when smashing breakable props.' },
      { kind: 'range', key: 'parkedCarDrag', label: 'Parked Car Drag', min: 0.3, max: 2.0, step: 0.05, tooltip: 'Linear/angular damping on knocked parked cars so they settle naturally instead of sliding forever.' },
      { kind: 'range', key: 'suspensionFrequency', label: 'Suspension Stiffness (Hz)', min: 1.2, max: 3.8, step: 0.1, tooltip: 'Natural spring stiffness (Hz) of the four-corner Jolt vehicle suspension.' },
      { kind: 'range', key: 'suspensionDamping', label: 'Suspension Damping', min: 0.3, max: 1.2, step: 0.05, tooltip: 'Critical damping ratio controlling rebound oscillation after curbs and bumps.' },
      { kind: 'range', key: 'antiRollStiffness', label: 'Anti-Roll Bar Scale', min: 0.2, max: 2.0, step: 0.1, tooltip: 'Anti-roll bar stiffness resisting body roll during hard cornering.' },
      { kind: 'range', key: 'engineTorqueScale', label: 'Engine Torque Scale', min: 0.5, max: 1.8, step: 0.05, tooltip: 'Multiplier on engine torque curve output across all gears.' },
      { kind: 'range', key: 'brakeBiasFront', label: 'Brake Bias Front', min: 0.45, max: 0.85, step: 0.01, tooltip: 'Fraction of total braking force directed to the front axle (higher adds stability; lower aids turn-in rotation).' },
      { kind: 'range', key: 'lateralPeakSlipDeg', label: 'Lateral Peak Slip (°)', min: 5, max: 16, step: 0.5, tooltip: 'Tire slip angle (°) where peak cornering force is generated.' },
      { kind: 'range', key: 'lateralHighSlipGrip', label: 'High-Slip Grip Retention', min: 0.55, max: 0.98, step: 0.02, tooltip: 'Fraction of peak grip preserved past the peak slip angle during deep slides.' },
      { kind: 'range', key: 'downforceScale', label: 'Aero Downforce Scale', min: 0, max: 1.2, step: 0.02, tooltip: 'Speed-squared aerodynamic downforce pressing tires harder into asphalt at high speed.' },
      { kind: 'range', key: 'digitalTriggerRampMs', label: 'Digital Trigger Ramp (ms)', min: 60, max: 450, step: 10, tooltip: 'Ramp time (ms) for keyboard/digital throttle and brake inputs to reach full lock.' },
      { kind: 'range', key: 'stickDeadzone', label: 'Camera Stick Deadzone', min: 0.02, max: 0.25, step: 0.01, tooltip: 'Radial deadzone ignoring minor analog stick drift on camera orbit input.' },
      { kind: 'range', key: 'cameraAutoCenterDelay', label: 'Cam Auto-Center (s)', min: 0.4, max: 4.0, step: 0.1, tooltip: 'Seconds after manual camera orbit input before chase camera swings back behind the car.' },
      { kind: 'range', key: 'cameraSpringSpeed', label: 'Cam Spring Speed', min: 2.0, max: 12.0, step: 0.25, tooltip: 'Spring responsiveness keeping the chase camera aligned with the car trajectory.' },
      { kind: 'range', key: 'cameraMaxTurnDegPerSec', label: 'Cam Max Turn (°/s)', min: 45, max: 260, step: 5, tooltip: 'Maximum angular speed (°/s) allowed for automatic chase camera swing.' },
      { kind: 'range', key: 'cameraSpinDecouple', label: 'Spin-Out Decoupling', min: 0.0, max: 1.0, step: 0.05, tooltip: 'Damps camera rotation during rapid spin-outs so the horizon stays readable.' },
      { kind: 'bool', key: 'cameraReverseAutoFlip', label: 'Reverse Auto-Flip', tooltip: 'Automatically swings chase camera around to face backward when reversing.' },
      { kind: 'range', key: 'cameraOrbitSensitivity', label: 'Cam Orbit / Driver Look Sensitivity', min: 0.8, max: 5.0, step: 0.1, tooltip: 'Mouse/right-stick orbit and cockpit look sensitivity.' },
      { kind: 'range', key: 'cameraDriftAlign', label: 'Velocity Drift Align', min: 0.0, max: 1.0, step: 0.05, tooltip: 'Blends chase camera target between car heading (0) and velocity vector (1) during drifts.' },
      { kind: 'range', key: 'cameraDynamicFovMax', label: 'Dynamic FOV Max (°)', min: 50, max: 72, step: 1, tooltip: 'Maximum FOV (°) reached at top speed for enhanced sense of speed.' },
      { kind: 'range', key: 'driverFov', label: 'Driver FOV (°)', min: 45, max: 85, step: 1, tooltip: 'Fixed vertical field of view (°) used inside Driver Cockpit camera mode.' },
      { kind: 'range', key: 'driverNear', label: 'Driver Near Plane (m)', min: 0.03, max: 0.2, step: 0.005, tooltip: 'Near clip plane (m) inside Driver Cockpit view so dashboard/steering wheel never clip.' },
      { kind: 'range', key: 'driverLookYawLimitDeg', label: 'Driver Yaw Limit (°)', min: 70, max: 140, step: 5, tooltip: 'Maximum left/right head turn angle (°) in Driver Cockpit view.' },
      { kind: 'range', key: 'driverLookPitchMinDeg', label: 'Driver Pitch Min (°)', min: -45, max: 0, step: 1, tooltip: 'Lowest downward head look angle (°) in Driver Cockpit view.' },
      { kind: 'range', key: 'driverLookPitchMaxDeg', label: 'Driver Pitch Max (°)', min: 10, max: 55, step: 1, tooltip: 'Highest upward head look angle (°) in Driver Cockpit view.' },
      { kind: 'range', key: 'steeringWheelRatio', label: 'Steering Wheel Ratio', min: 4, max: 16, step: 0.5, tooltip: 'Visual cockpit wheel rotation ratio relative to front road wheel angle.' },
      { kind: 'bool', key: 'invertCameraY', label: 'Invert Camera Y', tooltip: 'Inverts vertical mouse/stick look axis in driving cameras.' },
      { kind: 'bool', key: 'headlightsOn', label: 'Headlights (D-Right)', tooltip: 'Toggles player vehicle HDR headlights and beams (D-Right shortcut).' },
      { kind: 'bool', key: 'showColliders', label: 'Show Live Jolt Colliders', tooltip: 'Renders live JoltPhysics wireframe colliders synced directly from bodyInterface poses (debug draw cost when ON).' },
      { kind: 'bool', key: 'colliderShowPlayer', label: '  Show Player Hull & Wheels', tooltip: 'Includes the player tapered 16-vertex ConvexHullShape and wheel raycasts in collider wireframe debug view.' },
      { kind: 'bool', key: 'colliderShowCurbs', label: '  Show Curbs & Sidewalks', tooltip: 'Includes inward 45° beveled curb ramps and raised sidewalk boxes in collider wireframe view.' },
      { kind: 'bool', key: 'colliderShowPoles', label: '  Show Poles & Props', tooltip: 'Includes streetlamp, traffic signal, hydrant, bin, and tree trunk cylinders in collider wireframe view.' },
      { kind: 'bool', key: 'colliderShowBuildings', label: '  Show Buildings', tooltip: 'Includes static building massing box colliders in collider wireframe view.' },
      { kind: 'bool', key: 'colliderShowParkedCars', label: '  Show Parked Cars', tooltip: 'Includes parked sport coupe dynamic/sleeping rigid bodies in collider wireframe view.' },
      { kind: 'bool', key: 'colliderShowContacts', label: '  Show CoM & Contacts', tooltip: 'Displays center-of-mass marker and recent collision contact impulse points.' },
      { kind: 'bool', key: 'showHud', label: 'Show Driving HUD', tooltip: 'Shows or hides the driving speedometer, gear, RPM, and tachometer overlay.' },
    ],
  },
  {
    id: 'softBody',
    title: 'Car Soft-Body Damage',
    toggleKey: 'enabled',
    hasSoftBodyControls: true,
    controls: [
      {
        kind: 'select',
        key: 'softnessPreset',
        tooltip: 'Selects a curated chassis deformation stiffness preset (manual edits switch to Custom).',
        label: 'Softness Preset',
        options: [
          ...SOFTNESS_PRESETS.map((p) => ({ value: p.id, label: p.label })),
          { value: 'custom', label: 'Custom' },
        ],
      },
      { kind: 'bool', key: 'repairOnReset', label: 'Repair on Reset [R]', tooltip: 'Automatically restores bent/detached body panels and smashed glass when pressing [R] to reset the car.' },
      { kind: 'bool', key: 'showCageDebug', label: 'Show Cage Nodes (Click Node · WASD / D-pad · Shift+W/S Z)', tooltip: 'Visualizes deformable soft-body cage nodes; click any node to manually pull/push dents (debug overlay cost).' },
      { kind: 'range', key: 'partDetachSpeedKmh', label: '2nd-Hit Detach Speed (km/h)', min: 20, max: 140, step: 1, tooltip: 'Minimum impact speed (km/h) required to detach an already-bent body panel on a second hit.' },
      { kind: 'range', key: 'partBendMinSpeedKmh', label: 'Part Bend Min Speed (km/h)', min: 5, max: 60, step: 1, tooltip: 'Minimum impact speed (km/h) required to initially bend/dent a vehicle body panel.' },
      { kind: 'range', key: 'partHitMargin', label: 'Part Hit Margin (m)', min: 0, max: 0.6, step: 0.02, tooltip: 'Bounding margin (m) around each panel when routing impact impulses to detachable parts.' },
      { kind: 'range', key: 'manualNodeMoveSpeed', label: 'Manual Node Move Speed (m/s)', min: 0.1, max: 3.0, step: 0.05, tooltip: 'Translation speed (m/s) when dragging/nudging selected cage nodes with WASD / D-pad.' },
      { kind: 'bool', key: 'parkedCarDamageEnabled', label: 'Parked Car Damage & Parts', tooltip: 'Enables soft-body denting and detachable panels on collided parked sport coupes.' },
      { kind: 'bool', key: 'glassSmashEnabled', label: 'Glass Smashing (Pillars / Supports)', tooltip: 'Allows windshield and side windows to shatter when supporting pillars deform past threshold.' },
      { kind: 'range', key: 'glassSmashMinSpeedKmh', label: 'Glass Smash Min Speed (km/h)', min: 5, max: 80, step: 1, tooltip: 'Minimum collision speed (km/h) that can trigger glass shattering.' },
      { kind: 'range', key: 'glassBreakDeformation', label: 'Glass Break Deformation (m)', min: 0.01, max: 0.2, step: 0.005, tooltip: 'Supporting-node deformation threshold (m) required to crack and smash a glass pane.' },
      { kind: 'range', key: 'glassShardCount', label: 'Glass Shards per Pane', min: 2, max: 24, step: 1, tooltip: 'Number of physical/visual glass shards spawned per shattered window pane.' },
    ],
  },
  {
    id: 'audio',
    title: 'Vehicle Audio (BMW I6 Worklet)',
    controls: [
      { kind: 'bool', key: 'muted', label: 'Mute Audio (M)', tooltip: 'Mutes all procedural BMW I6 AudioWorklet synthesis and impact SFX (hotkey M).' },
      { kind: 'range', key: 'masterVolume', label: 'Master Volume', min: 0, max: 1.2, step: 0.02, tooltip: 'Master gain level applied to all procedural vehicle audio buses.' },
      { kind: 'range', key: 'engineMix', label: 'Engine / Intake Mix', min: 0, max: 1.4, step: 0.02, tooltip: 'Relative volume of inline-6 engine harmonics and intake induction growl.' },
      { kind: 'range', key: 'exhaustMix', label: 'Exhaust / Burble Mix', min: 0, max: 1.4, step: 0.02, tooltip: 'Relative volume of exhaust note, overrun crackles, and throttle-lift burbles.' },
      { kind: 'range', key: 'turboMix', label: 'Turbo / BOV Mix', min: 0, max: 1.4, step: 0.02, tooltip: 'Relative volume of turbocharger spool whistle and blow-off valve flutter.' },
      { kind: 'range', key: 'tyreMix', label: 'Tyres / Road Mix', min: 0, max: 1.4, step: 0.02, tooltip: 'Relative volume of tire scrubbing, slip squeal, and rolling road noise.' },
      { kind: 'range', key: 'brakeMix', label: 'Brakes / ABS Mix', min: 0, max: 1.4, step: 0.02, tooltip: 'Relative volume of brake pad bite and ABS pulsing chatter.' },
      { kind: 'range', key: 'canyonMix', label: 'Canyon Reverb Mix', min: 0, max: 1.4, step: 0.02, tooltip: 'Wet mix of procedural skyscraper street-canyon reflection reverb.' },
      { kind: 'range', key: 'impactMix', label: 'Crash / Metal Impact Mix', min: 0, max: 1.5, step: 0.02, tooltip: 'Relative volume of metallic crunch and curb/pole collision thuds.' },
      { kind: 'range', key: 'glassMix', label: 'Glass Smash Mix', min: 0, max: 1.5, step: 0.02, tooltip: 'Relative volume of window shatter and cascading shard SFX.' },
    ],
  },
  {
    id: 'diagnostics',
    persistId: 'diagnostics.overlap',
    title: 'Overlap & Joinery Diagnostics',
    toggleKey: 'unifiedCorners',
    toggleRequiresRebuild: true,
    controls: [
      { kind: 'bool', key: 'seamCalibrationMode', label: 'Seam Calibration Mode [DEV +30 prog]', tooltip: 'Freezes streaming/fog/bloom/ACES for repeatable pixel-exact LOD0-vs-LOD1 seam calibration captures. WARNING: intentionally switches tone mapping and composer state, compiling ~30 extra shader programs for measurement.' },
      { kind: 'bool', key: 'wireframeMode', label: 'Wireframe Visualizer', tooltip: 'Renders city geometry in wireframe overlay to inspect triangle density, hidden-face stripping, and corner joinery.' },
    ],
    hasOverlapButton: true,
  },
  {
    id: 'diagnostics',
    persistId: 'diagnostics.profiling',
    title: 'Performance & Profiling',
    controls: [
      {
        kind: 'select',
        key: 'debugFpsCap',
        tooltip: 'Throttles the animation loop to a fixed FPS cap (60/30/20) for low-power testing or frame-pacing stress tests.',
        label: 'Debug FPS Cap',
        options: [
          { value: 'uncapped', label: 'Uncapped' },
          { value: '60', label: '60 FPS' },
          { value: '30', label: '30 FPS (Low Power)' },
          { value: '20', label: '20 FPS (Stress)' },
        ],
      },
    ],
    hasPerfAuditButtons: true,
  },
];

const STYLES = /* css */ `
  #debug-drawer {
    position: fixed;
    top: 0;
    right: 0;
    height: 100vh;
    max-height: 100vh;
    width: min(360px, calc(100vw - 42px));
    box-sizing: border-box;
    z-index: 9999;
    display: flex;
    flex-direction: column;
    overflow: hidden;
    background: rgba(14, 17, 24, 0.94);
    color: #e6edf5;
    border-left: 1px solid rgba(148, 163, 184, 0.24);
    font-family: system-ui, -apple-system, BlinkMacSystemFont, sans-serif;
    font-size: 12px;
    isolation: isolate;
    contain: layout paint style;
    transform: translate3d(100%, 0, 0);
    backface-visibility: hidden;
    box-shadow: -8px 0 24px rgba(0, 0, 0, 0.36);
    user-select: none;
  }
  #debug-drawer.open {
    transform: translate3d(0, 0, 0);
  }
  #debug-drawer-tab {
    position: absolute;
    left: -36px;
    top: 50%;
    transform: translate3d(0, -50%, 0);
    width: 36px;
    padding: 12px 4px;
    border: 1px solid rgba(148, 163, 184, 0.3);
    border-right: none;
    border-radius: 8px 0 0 8px;
    background: rgba(14, 17, 24, 0.94);
    color: #e6edf5;
    cursor: pointer;
    writing-mode: vertical-rl;
    text-orientation: mixed;
    font-size: 11px;
    font-weight: 600;
    letter-spacing: 0.04em;
    display: flex;
    align-items: center;
    justify-content: center;
  }
  #debug-drawer-tab:hover {
    background: rgba(30, 41, 59, 0.98);
    color: #93c5fd;
  }
  .dd-header {
    flex-shrink: 0;
    padding: 10px 12px;
    border-bottom: 1px solid rgba(148, 163, 184, 0.18);
    display: flex;
    flex-direction: column;
    gap: 8px;
  }
  .dd-header-top {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
  }
  .dd-header-title {
    font-size: 13px;
    font-weight: 700;
    color: #f8fafc;
  }
  .dd-toolbar {
    display: flex;
    align-items: center;
    gap: 6px;
  }
  .dd-search {
    flex: 1;
    min-width: 0;
    background: rgba(15, 23, 42, 0.85);
    border: 1px solid rgba(148, 163, 184, 0.28);
    border-radius: 5px;
    color: #f8fafc;
    font-size: 11px;
    padding: 5px 8px;
    outline: none;
  }
  .dd-search:focus {
    border-color: #60a5fa;
  }
  .dd-body {
    flex: 1 1 0%;
    min-height: 0;
    overflow-y: scroll;
    overflow-x: hidden;
    scrollbar-gutter: stable;
    overscroll-behavior: contain;
    padding: 8px 10px;
    display: flex;
    flex-direction: column;
    gap: 6px;
    scrollbar-width: thin;
    scrollbar-color: rgba(100, 116, 139, 0.55) rgba(15, 23, 42, 0.3);
  }
  .dd-body::-webkit-scrollbar {
    width: 7px;
  }
  .dd-body::-webkit-scrollbar-track {
    background: rgba(15, 23, 42, 0.35);
  }
  .dd-body::-webkit-scrollbar-thumb {
    background: rgba(100, 116, 139, 0.55);
    border-radius: 4px;
  }
  .dd-section {
    flex-shrink: 0;
    border: 1px solid rgba(148, 163, 184, 0.16);
    border-radius: 7px;
    background: rgba(30, 41, 59, 0.4);
    overflow: hidden;
  }
  .dd-section.hidden {
    display: none;
  }
  .dd-section-header {
    display: flex;
    align-items: center;
    gap: 7px;
    min-height: 34px;
    box-sizing: border-box;
    flex-shrink: 0;
    padding: 6px 10px;
    cursor: pointer;
  }
  .dd-section-header:hover {
    background: rgba(51, 65, 85, 0.48);
  }
  .dd-chevron {
    width: 12px;
    text-align: center;
    color: #94a3b8;
    font-size: 11px;
  }
  .dd-section-title {
    flex: 1;
    font-weight: 600;
    color: #e2e8f0;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .dd-badge {
    font-size: 9px;
    font-weight: 700;
    letter-spacing: 0.04em;
    padding: 1px 5px;
    border-radius: 99px;
    text-transform: uppercase;
  }
  .dd-badge-live {
    background: rgba(34, 197, 94, 0.16);
    color: #86efac;
    border: 1px solid rgba(34, 197, 94, 0.35);
  }
  .dd-badge-rebuild {
    background: rgba(245, 158, 11, 0.16);
    color: #fcd34d;
    border: 1px solid rgba(245, 158, 11, 0.35);
  }
  .dd-badge-repack {
    background: rgba(56, 189, 248, 0.16);
    color: #7dd3fc;
    border: 1px solid rgba(56, 189, 248, 0.35);
  }
  .dd-row-disabled {
    opacity: 0.45;
  }
  .dd-seam-banner {
    display: none;
    margin-top: 6px;
    padding: 4px 7px;
    border-radius: 5px;
    background: rgba(245, 158, 11, 0.18);
    border: 1px solid rgba(245, 158, 11, 0.45);
    color: #fde68a;
    font-size: 10px;
    font-weight: 600;
  }
  .dd-seam-banner.active {
    display: block;
  }
  .dd-controls {
    display: none;
    flex-direction: column;
    gap: 4px;
    padding: 7px 10px 8px;
    border-top: 1px solid rgba(148, 163, 184, 0.12);
    background: rgba(15, 23, 42, 0.35);
  }
  .dd-section.expanded .dd-controls {
    display: flex;
  }
  .dd-row {
    display: flex;
    flex-direction: column;
    margin-bottom: 6px;
  }
  .dd-row.hidden {
    display: none;
  }
  .dd-row-inline {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 8px;
    height: 26px;
  }
  .dd-label-line {
    display: flex;
    align-items: center;
    justify-content: space-between;
    gap: 6px;
    font-size: 12px;
  }
  .dd-label-left {
    display: flex;
    align-items: center;
    gap: 5px;
    min-width: 0;
  }
  .dd-label {
    color: #cbd5e1;
    font-size: 12px;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .dd-range-wrap {
    display: flex;
    align-items: center;
    margin-top: 3px;
  }
  .dd-range-wrap input[type="range"] {
    width: 100%;
    height: 4px;
    margin: 0;
    accent-color: #60a5fa;
    cursor: pointer;
  }
  .dd-num {
    width: 58px;
    height: 22px;
    box-sizing: border-box;
    background: rgba(15, 23, 42, 0.92);
    border: 1px solid rgba(148, 163, 184, 0.3);
    border-radius: 4px;
    color: #f8fafc;
    font-size: 11px;
    padding: 0 5px;
    text-align: right;
    font-variant-numeric: tabular-nums;
  }
  .dd-btn {
    background: rgba(51, 65, 85, 0.85);
    border: 1px solid rgba(148, 163, 184, 0.3);
    color: #f8fafc;
    border-radius: 5px;
    padding: 5px 9px;
    font-size: 11px;
    font-weight: 600;
    cursor: pointer;
  }
  .dd-btn:hover {
    background: rgba(71, 85, 105, 0.95);
  }
  .dd-btn-primary {
    background: #2563eb;
    border-color: #3b82f6;
  }
  .dd-btn-primary:hover {
    background: #1d4ed8;
  }
  .dd-btn-success {
    background: #15803d;
    border-color: #22c55e;
  }
  .dd-footer {
    flex-shrink: 0;
    padding: 10px 12px;
    border-top: 1px solid rgba(148, 163, 184, 0.2);
    background: rgba(12, 17, 24, 0.96);
    display: flex;
    flex-direction: column;
    gap: 6px;
  }
  .dd-footer-row {
    display: flex;
    gap: 6px;
    align-items: center;
  }
  .dd-status {
    font-size: 11px;
    color: #93c5fd;
    min-height: 14px;
    font-variant-numeric: tabular-nums;
  }
  .dd-telemetry {
    display: grid;
    grid-template-columns: repeat(2, minmax(0, 1fr));
    grid-template-rows: repeat(7, 15px);
    gap: 3px 8px;
    padding: 8px 10px;
    box-sizing: border-box;
    max-height: 28vh;
    overflow: auto;
    overscroll-behavior: contain;
    border-radius: 6px;
    background: rgba(15, 23, 42, 0.9);
    border: 1px solid rgba(148, 163, 184, 0.18);
    font-size: 11px;
    line-height: 15px;
    font-variant-numeric: tabular-nums;
  }
  .dd-telemetry > div {
    min-width: 0;
    overflow: hidden;
    white-space: nowrap;
    text-overflow: ellipsis;
  }
  .dd-telemetry-wide {
    grid-column: 1 / -1;
  }
  .dd-tel-ok { color: #86efac; font-weight: 600; }
  .dd-tel-warn { color: #fcd34d; font-weight: 700; }
  .dd-tel-bad { color: #f87171; font-weight: 700; }
  .dd-audit-table {
    width: 100%;
    border-collapse: collapse;
    font-size: 10px;
    font-variant-numeric: tabular-nums;
    margin-top: 4px;
  }
  .dd-audit-table th,
  .dd-audit-table td {
    padding: 3px 4px;
    border-bottom: 1px solid rgba(148, 163, 184, 0.14);
    text-align: right;
  }
  .dd-audit-table th:first-child,
  .dd-audit-table td:first-child {
    text-align: left;
  }
  .dd-audit-table th {
    color: #94a3b8;
    font-weight: 600;
  }
  .dd-presets {
    display: grid;
    grid-template-columns: repeat(2, 1fr);
    gap: 4px;
  }
  .dd-preset-btn {
    padding: 4px 6px;
    font-size: 10px;
  }
  #debug-tooltip-popover {
    position: fixed;
    z-index: 10050;
    box-sizing: border-box;
    max-width: 280px;
    padding: 8px 10px;
    border-radius: 6px;
    background: rgba(15, 23, 42, 0.97);
    color: #e2e8f0;
    border: 1px solid rgba(96, 165, 250, 0.38);
    box-shadow: 0 10px 26px rgba(0, 0, 0, 0.48);
    font-family: system-ui, -apple-system, BlinkMacSystemFont, sans-serif;
    font-size: 11px;
    line-height: 1.42;
    pointer-events: none;
    opacity: 0;
    transform: translate3d(0, 2px, 0);
    transition: opacity 0.06s ease-out;
  }
  #debug-tooltip-popover.visible {
    opacity: 1;
    transform: translate3d(0, 0, 0);
  }
  .dd-has-tooltip {
    cursor: help;
  }
`;

export const DEBUG_MENU_SECTIONS: ReadonlyArray<SectionDef> = SECTIONS;

export class DebugMenu {
  private readonly root: HTMLDivElement;
  private readonly styleEl: HTMLStyleElement;
  private readonly tooltipEl: HTMLDivElement;
  private activeTooltipTarget: HTMLElement | null = null;
  private readonly callbacks: DebugMenuCallbacks;
  private isOpen = false;
  private autoRebuild = true;
  private rebuildTimer: number | null = null;
  private telemetryTimer: number | null = null;
  private telemetryEl: HTMLDivElement | null = null;
  private statusEl: HTMLDivElement | null = null;
  private seamBannerEl: HTMLDivElement | null = null;
  private lastSeamBannerActive = false;
  private readonly telNodes: Partial<Record<
    | 'fpsVal' | 'fpsMs' | 'callsVal' | 'trisVal' | 'geoTex'
    | 'chunksVal' | 'sweepVal' | 'shadowsVal' | 'castersVal'
    | 'skyVal' | 'cloudVal' | 'lutVal',
    { el: HTMLElement; text: string; cls?: string }
  >> = {};
  private readonly refreshers: Array<() => void> = [];
  private readonly sectionRefreshers: Array<{ card: HTMLDivElement; fn: () => void }> = [];
  private readonly sectionCards: Array<{
    card: HTMLDivElement;
    chevron: HTMLSpanElement;
    persistKey: string;
    title: string;
    rows: Array<{ el: HTMLElement; label: string }>;
  }> = [];

  constructor(callbacks: DebugMenuCallbacks) {
    this.callbacks = callbacks;

    this.styleEl = document.createElement('style');
    this.styleEl.textContent = STYLES;
    document.head.appendChild(this.styleEl);

    this.tooltipEl = document.createElement('div');
    this.tooltipEl.id = 'debug-tooltip-popover';
    this.tooltipEl.setAttribute('role', 'tooltip');
    this.tooltipEl.setAttribute('aria-hidden', 'true');
    document.body.appendChild(this.tooltipEl);

    this.root = document.createElement('div');
    this.root.id = 'debug-drawer';
    this.buildDOM();
    this.isolateEvents();
    document.body.appendChild(this.root);

    window.addEventListener('keydown', this.onGlobalKeyDown);
  }

  private showTooltip(target: HTMLElement, text: string): void {
    if (!this.isOpen || !text) return;
    this.activeTooltipTarget = target;
    this.tooltipEl.textContent = text;
    this.tooltipEl.setAttribute('aria-hidden', 'false');
    target.setAttribute('aria-describedby', this.tooltipEl.id);
    this.tooltipEl.classList.add('visible');

    const rect = target.getBoundingClientRect();
    const tipRect = this.tooltipEl.getBoundingClientRect();
    const tipW = tipRect.width || 280;
    const tipH = tipRect.height || 60;
    const gap = 10;
    // Prefer placing cleanly to the left of the RHS debug drawer so it never overlaps controls.
    const drawerLeft = this.root.getBoundingClientRect().left;
    let left = Math.min(rect.left, drawerLeft) - tipW - gap;
    if (left < 8) {
      left = Math.min(window.innerWidth - tipW - 8, Math.max(8, rect.left));
    }
    let top = rect.top + (rect.height - tipH) * 0.5;
    top = Math.max(8, Math.min(window.innerHeight - tipH - 8, top));
    this.tooltipEl.style.left = `${Math.round(left)}px`;
    this.tooltipEl.style.top = `${Math.round(top)}px`;
  }

  private hideTooltip(target?: HTMLElement): void {
    if (target && this.activeTooltipTarget && target !== this.activeTooltipTarget) return;
    if (this.activeTooltipTarget) {
      this.activeTooltipTarget.removeAttribute('aria-describedby');
      this.activeTooltipTarget = null;
    }
    this.tooltipEl.classList.remove('visible');
    this.tooltipEl.setAttribute('aria-hidden', 'true');
  }

  private bindTooltip(el: HTMLElement, text: string): void {
    if (!text) return;
    el.setAttribute('title', text);
    el.classList.add('dd-has-tooltip');
    el.addEventListener('pointerenter', () => this.showTooltip(el, text));
    el.addEventListener('pointerleave', () => this.hideTooltip(el));
    el.addEventListener('focusin', () => this.showTooltip(el, text));
    el.addEventListener('focusout', () => this.hideTooltip(el));
    el.addEventListener('pointerdown', () => this.hideTooltip(el));
  }

  toggle(force?: boolean): void {
    this.isOpen = force ?? !this.isOpen;
    this.root.classList.toggle('open', this.isOpen);

    if (this.isOpen) {
      this.refreshTelemetry(true);
      if (this.telemetryTimer === null) {
        // 100 ms = 10 Hz DOM refresh; skipped entirely while collapsed or hidden.
        this.telemetryTimer = window.setInterval(() => this.refreshTelemetry(false), 100);
      }
    } else if (this.telemetryTimer !== null) {
      window.clearInterval(this.telemetryTimer);
      this.telemetryTimer = null;
    }
    if (!this.isOpen) {
      this.hideTooltip();
    }
  }

  /** Synchronizes all rendered debug drawer inputs from the current CITY_CONFIG. */
  refreshControls(): void {
    for (const refresh of this.refreshers) refresh();
  }

  /** Updates the footer status line message (e.g., warmup warnings). */
  setStatus(message: string): void {
    if (this.statusEl) this.statusEl.textContent = message;
  }

  /** Hides the drawer & pull-tab completely during clean-frame video capture. */
  setHiddenForRecording(hidden: boolean): void {
    this.root.style.display = hidden ? 'none' : 'flex';
    if (hidden) {
      this.toggle(false);
    }
  }

  dispose(): void {
    if (this.rebuildTimer !== null) {
      window.clearTimeout(this.rebuildTimer);
    }
    if (this.telemetryTimer !== null) {
      window.clearInterval(this.telemetryTimer);
      this.telemetryTimer = null;
    }
    window.removeEventListener('keydown', this.onGlobalKeyDown);
    this.hideTooltip();
    this.tooltipEl.remove();
    this.root.remove();
    this.styleEl.remove();
  }

  private setTelNode(
    id: keyof DebugMenu['telNodes'],
    text: string,
    cls?: string,
  ): void {
    const slot = this.telNodes[id];
    if (!slot) return;
    if (slot.text !== text) {
      slot.el.textContent = text;
      slot.text = text;
    }
    if (cls !== undefined && slot.cls !== cls) {
      slot.el.className = cls;
      slot.cls = cls;
    }
  }

  private buildTelemetryDom(container: HTMLDivElement): void {
    container.textContent = '';
    const mkSpan = (
      id: keyof DebugMenu['telNodes'],
      tag: 'span' | 'strong',
      initial: string,
      cls = '',
    ): HTMLElement => {
      const el = document.createElement(tag);
      if (cls) el.className = cls;
      el.textContent = initial;
      this.telNodes[id] = { el, text: initial, cls };
      return el;
    };
    const mkCell = (wide = false): HTMLDivElement => {
      const d = document.createElement('div');
      if (wide) d.className = 'dd-telemetry-wide';
      container.appendChild(d);
      return d;
    };

    mkCell().append('FPS: ', mkSpan('fpsVal', 'span', '--', 'dd-tel-ok'), ' ', mkSpan('fpsMs', 'span', '(--ms)'));
    mkCell().append('Calls: ', mkSpan('callsVal', 'span', '--', 'dd-tel-ok'));
    mkCell().append('Tris: ', mkSpan('trisVal', 'strong', '--'));
    mkCell().append('Geo/Tex: ', mkSpan('geoTex', 'span', '--/--'));
    mkCell().append('Visible Chunks: ', mkSpan('chunksVal', 'strong', '—'));
    mkCell().append('Shadow Sweep: ', mkSpan('sweepVal', 'strong', '—'));
    mkCell(true).append('Shadows: ', mkSpan('shadowsVal', 'span', '--', 'dd-tel-ok'), ' · Casters: ', mkSpan('castersVal', 'strong', '0'));
    mkCell(true).append('Sky (frame) ', mkSpan('skyVal', 'strong', '—'));
    mkCell(true).append('Cloud Slice ', mkSpan('cloudVal', 'strong', '—'));
    mkCell(true).append('Sky LUT (bake) ', mkSpan('lutVal', 'strong', '—'));
  }

  private refreshTelemetry(forceAllSections = false): void {
    if (!this.telemetryEl || !this.isOpen || document.hidden) return;
    const t = this.callbacks.getTelemetry();
    const callClass =
      t.drawCalls > DRAW_CALL_BUDGET
        ? 'dd-tel-bad'
        : t.drawCalls > 150
          ? 'dd-tel-warn'
          : 'dd-tel-ok';
    const fpsClass = t.fps >= 100 ? 'dd-tel-ok' : t.fps >= 55 ? 'dd-tel-warn' : 'dd-tel-bad';
    const shadowClass = t.shadowAutoUpdate
      ? 'dd-tel-bad'
      : t.shadowsEnabled === false
        ? 'dd-tel-warn'
        : 'dd-tel-ok';
    const shadowText = t.shadowsEnabled === false
      ? 'OFF (disabled)'
      : t.shadowAutoUpdate
        ? 'ON (auto)'
        : `ON (cached${t.macroShadowActive ? ' + macro' : ''})`;

    const chunks = t.totalChunks === undefined ? '—' : `${t.visibleChunks ?? t.totalChunks} / ${t.totalChunks}`;
    const sweep = t.horizonShadowSweepMs === undefined ? '—' : `${t.horizonShadowSweepMs.toFixed(2)} ms`;

    this.setTelNode('fpsVal', String(t.fps), fpsClass);
    this.setTelNode('fpsMs', `(${t.avgMs.toFixed(1)}ms)`);
    this.setTelNode('callsVal', String(t.drawCalls), callClass);
    this.setTelNode('trisVal', formatTriangles(t.triangles));
    this.setTelNode('geoTex', `${t.geometries}/${t.textures}`);
    this.setTelNode('chunksVal', chunks);
    this.setTelNode('sweepVal', sweep);
    this.setTelNode('shadowsVal', shadowText, shadowClass);
    this.setTelNode('castersVal', String(t.shadowCasterCount));

    const fmtTiming = (sample: TelemetrySnapshot['skyTiming'], showBakes: boolean): string => {
      if (!sample || (sample.bakeCount === 0 && sample.gpuMs === undefined)) return '—';
      const gpuVal = sample.gpuAvgMs ?? sample.gpuMs;
      const gpu = gpuVal === undefined ? 'GPU pending' : `GPU ${gpuVal.toFixed(3)} ms`;
      const cpu = sample.cpuMs <= 0 ? '<0.100 ms' : `${sample.cpuMs.toFixed(3)} ms`;
      const bakes = showBakes ? ` · #${sample.bakeCount}` : '';
      return `CPU ${cpu} · ${gpu}${bakes}`;
    };
    this.setTelNode('skyVal', fmtTiming(t.skyTiming, false));
    this.setTelNode('cloudVal', fmtTiming(t.cloudTiming, false));
    this.setTelNode('lutVal', fmtTiming(t.skyLutTiming, true));

    // Only update controls/telemetry inside currently expanded sections (zero hidden DOM churn).
    for (let i = 0; i < this.sectionRefreshers.length; i++) {
      const entry = this.sectionRefreshers[i];
      if (forceAllSections || entry.card.classList.contains('expanded')) {
        entry.fn();
      }
    }
    const seamActive = CITY_CONFIG.diagnostics.seamCalibrationMode;
    if (this.seamBannerEl && seamActive !== this.lastSeamBannerActive) {
      this.seamBannerEl.classList.toggle('active', seamActive);
      this.lastSeamBannerActive = seamActive;
    }
  }

  private formatSkyTimings(t: TelemetrySnapshot, reserveRows = false): string {
    return ([
      ['Sky (frame)', t.skyTiming],
      ['Cloud Slice', t.cloudTiming],
      ['Sky LUT (bake)', t.skyLutTiming],
    ] as const)
      .map(([label, sample]) => {
        if (!sample || (sample.bakeCount === 0 && sample.gpuMs === undefined)) {
          return reserveRows ? `<div class="dd-telemetry-wide">${label} <strong>—</strong></div>` : '';
        }
        const gpuVal = sample.gpuAvgMs ?? sample.gpuMs;
        const gpu = gpuVal === undefined ? 'GPU pending' : `GPU ${gpuVal.toFixed(3)} ms`;
        const cpu = sample.cpuMs <= 0 ? '<0.100 ms' : `${sample.cpuMs.toFixed(3)} ms`;
        const bakes = label.includes('bake') ? ` · #${sample.bakeCount}` : '';
        return `<div class="dd-telemetry-wide">${label} <strong>CPU ${cpu} · ${gpu}${bakes}</strong></div>`;
      }).join('');
  }

  private runTimedRebuild(): void {
    const t0 = performance.now();
    this.callbacks.onRebuildCity();
    const ms = Math.round(performance.now() - t0);
    if (this.statusEl) {
      this.statusEl.textContent = `Rebuilt city in ${ms}ms`;
    }
  }

  private scheduleRebuild(): void {
    if (!this.autoRebuild) {
      if (this.statusEl) {
        this.statusEl.textContent = 'Click "Rebuild City" to apply changes.';
      }
      return;
    }
    if (this.rebuildTimer !== null) {
      window.clearTimeout(this.rebuildTimer);
    }
    this.rebuildTimer = window.setTimeout(() => {
      this.rebuildTimer = null;
      this.runTimedRebuild();
    }, 160);
  }

  private applyChange(section: CityConfigSection, key: string, requiresRebuild = false): void {
    // Auto-switch softnessPreset to 'custom' when editing individual soft-body tuning sliders.
    if (
      section === 'softBody' &&
      key !== 'softnessPreset' &&
      key !== 'enabled' &&
      key !== 'repairOnReset' &&
      key !== 'showCageDebug' &&
      key !== 'partDetachSpeedKmh' &&
      key !== 'partBendMinSpeedKmh' &&
      key !== 'partHitMargin' &&
      key !== 'manualNodeMoveSpeed' &&
      key !== 'parkedCarDamageEnabled' &&
      key !== 'glassSmashEnabled' &&
      key !== 'glassSmashMinSpeedKmh' &&
      key !== 'glassBreakDeformation' &&
      key !== 'glassShardCount' &&
      CITY_CONFIG.softBody.softnessPreset !== 'custom'
    ) {
      CITY_CONFIG.softBody.softnessPreset = 'custom';
      for (const refresh of this.refreshers) refresh();
    }
    if (
      section === 'driving' &&
      ['tireGripScale', 'rearGripScale', 'suspensionFrequency', 'suspensionDamping', 'antiRollStiffness', 'engineTorqueScale', 'brakeBiasFront', 'lateralPeakSlipDeg', 'lateralHighSlipGrip', 'downforceScale', 'steerGamma', 'speedSensitivity', 'turnInSpeed', 'returnMultiplier', 'casterAssist'].includes(key) &&
      CITY_CONFIG.driving.handlingPreset !== 'custom'
    ) {
      CITY_CONFIG.driving.handlingPreset = 'custom';
      for (const refresh of this.refreshers) refresh();
    }
    notifyCityConfigChange(section, key, requiresRebuild);
    if (
      key === 'enabled' ||
      key === 'cloudMode' ||
      key === 'seamCalibrationMode' ||
      key === 'shadowMode' ||
      key === 'treesEnabled' ||
      key === 'impostorEnabled' ||
      key === 'adaptiveDpr'
    ) {
      for (const refresh of this.refreshers) refresh();
      this.root.querySelector('.dd-seam-banner')?.classList.toggle('active', CITY_CONFIG.diagnostics.seamCalibrationMode);
    }
    if (requiresRebuild) {
      this.scheduleRebuild();
    } else {
      this.callbacks.onLiveUpdate(section, key);
    }
  }

  private readonly onGlobalKeyDown = (event: KeyboardEvent): void => {
    const tag = (event.target as HTMLElement | null)?.tagName;
    if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
    if (event.code === 'KeyH') {
      event.preventDefault();
      this.toggle();
    }
  };

  private isolateEvents(): void {
    const stop = (e: Event) => e.stopPropagation();
    for (const evt of ['mousedown', 'pointerdown', 'pointermove', 'click', 'wheel', 'keydown', 'keyup']) {
      this.root.addEventListener(evt, stop);
    }
  }

  private makeBadge(requiresRebuild?: boolean, repack?: boolean): HTMLSpanElement {
    const badge = document.createElement('span');
    if (requiresRebuild) {
      badge.className = 'dd-badge dd-badge-rebuild';
      badge.textContent = 'rebuild';
    } else if (repack) {
      badge.className = 'dd-badge dd-badge-repack';
      badge.textContent = 'repack';
    } else {
      badge.className = 'dd-badge dd-badge-live';
      badge.textContent = 'live';
    }
    return badge;
  }

  private buildDOM(): void {
    // Load saved collapsible states once before creating any cards (zero flicker).
    // Silently prune obsolete collapsible IDs from older versions.
    const validPersistKeys = new Set<string>([
      ...SECTIONS.map((s) => s.persistId ?? s.id),
      'driving.softBody.tester',
      'driving.softBody.advanced',
      'driving.softBody.zones',
    ]);
    const loadedStates = loadCollapsibleStates();
    const { pruned: collapsibleStates, removedCount } = pruneCollapsibleStates(loadedStates, validPersistKeys);
    if (removedCount > 0) saveCollapsibleStates(collapsibleStates);

    // Vertical pull-tab on left edge
    const tab = document.createElement('button');
    tab.id = 'debug-drawer-tab';
    tab.type = 'button';
    tab.textContent = '⚙ Debug [H]';
    tab.setAttribute('title', 'Toggle City Debug Menu (Hotkey: H)');
    tab.addEventListener('click', (e) => {
      e.stopPropagation();
      this.toggle();
    });
    this.root.appendChild(tab);

    // Header + search + auto-rebuild + expand/collapse all
    const header = document.createElement('div');
    header.className = 'dd-header';

    const headerTop = document.createElement('div');
    headerTop.className = 'dd-header-top';
    const title = document.createElement('span');
    title.className = 'dd-header-title';
    title.textContent = 'City Debug Menu';

    const autoWrap = document.createElement('label');
    autoWrap.className = 'dd-label';
    autoWrap.style.display = 'flex';
    autoWrap.style.alignItems = 'center';
    autoWrap.style.gap = '4px';
    const autoCheck = document.createElement('input');
    autoCheck.type = 'checkbox';
    autoCheck.checked = this.autoRebuild;
    autoCheck.addEventListener('change', () => {
      this.autoRebuild = autoCheck.checked;
    });
    autoWrap.append(autoCheck, document.createTextNode('Auto-rebuild'));
    this.bindTooltip(autoWrap, 'Automatically rebuilds affected city geometry after changing a REBUILD control (debounced). Disable to batch multiple edits before rebuilding.');
    headerTop.append(title, autoWrap);

    const toolbar = document.createElement('div');
    toolbar.className = 'dd-toolbar';

    const searchInput = document.createElement('input');
    searchInput.type = 'search';
    searchInput.className = 'dd-search';
    searchInput.placeholder = 'Filter settings...';
    this.bindTooltip(searchInput, 'Filters sections and controls by label or section title. Matching sections auto-expand.');
    searchInput.addEventListener('input', () => {
      const q = searchInput.value.trim().toLowerCase();
      for (const sec of this.sectionCards) {
        const titleMatch = sec.title.toLowerCase().includes(q);
        let anyRowMatch = false;
        for (const row of sec.rows) {
          const match = !q || titleMatch || row.label.toLowerCase().includes(q);
          row.el.classList.toggle('hidden', !match);
          if (match) anyRowMatch = true;
        }
        const visible = !q || titleMatch || anyRowMatch;
        sec.card.classList.toggle('hidden', !visible);
        if (q && visible) {
          sec.card.classList.add('expanded');
          sec.chevron.textContent = '▾';
        }
      }
    });

    const toggleAllBtn = document.createElement('button');
    toggleAllBtn.type = 'button';
    toggleAllBtn.className = 'dd-btn';
    toggleAllBtn.textContent = 'All';
    this.bindTooltip(toggleAllBtn, 'Expands or collapses all Debug Menu sections at once and saves state to localStorage.');
    toggleAllBtn.addEventListener('click', () => {
      const next = !this.sectionCards.every((s) => s.card.classList.contains('expanded'));
      for (const sec of this.sectionCards) {
        sec.card.classList.toggle('expanded', next);
        sec.chevron.textContent = next ? '▾' : '▸';
        collapsibleStates[sec.persistKey] = next;
      }
      saveCollapsibleStates(collapsibleStates);
    });

    toolbar.append(searchInput, toggleAllBtn);

    const telemetry = document.createElement('div');
    telemetry.className = 'dd-telemetry';
    this.buildTelemetryDom(telemetry);
    this.telemetryEl = telemetry;

    // One-click Mood & Time-of-Day Preset bar
    const presetsWrap = document.createElement('div');
    presetsWrap.className = 'dd-presets';
    for (const preset of MOOD_PRESETS) {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'dd-btn dd-preset-btn';
      btn.textContent = preset.label;
      this.bindTooltip(btn, `Applies the "${preset.label}" lighting, sky, fog, window, and bloom preset in real time.`);
      btn.addEventListener('click', () => {
        applyMoodPreset(preset.id);
        for (const refresh of this.refreshers) refresh();
        this.callbacks.onLiveUpdate('lighting', `preset:${preset.id}`);
        if (preset.requiresRebuild) {
          this.runTimedRebuild();
        } else if (this.statusEl) {
          this.statusEl.textContent = `Applied preset: ${preset.label}`;
        }
      });
      presetsWrap.appendChild(btn);
    }

    const seamBanner = document.createElement('div');
    seamBanner.className = 'dd-seam-banner';
    seamBanner.textContent = 'Seam Calibration ON — fog, bloom, ACES & streaming paused';
    this.seamBannerEl = seamBanner;
    header.append(headerTop, telemetry, presetsWrap, toolbar, seamBanner);
    this.root.appendChild(header);

    // Scrollable section list
    const body = document.createElement('div');
    body.className = 'dd-body';
    body.addEventListener('scroll', () => this.hideTooltip(), { passive: true });

    for (const section of SECTIONS) {
      const persistKey = section.persistId ?? section.id;
      const initialExpanded = Object.prototype.hasOwnProperty.call(collapsibleStates, persistKey)
        ? Boolean(collapsibleStates[persistKey])
        : Boolean(section.defaultExpanded);
      const card = document.createElement('div');
      card.className = initialExpanded ? 'dd-section expanded' : 'dd-section';

      const sHeader = document.createElement('div');
      sHeader.className = 'dd-section-header';

      const chevron = document.createElement('span');
      chevron.className = 'dd-chevron';
      chevron.textContent = initialExpanded ? '▾' : '▸';

      const sectionObj = CITY_CONFIG[section.id] as Record<string, unknown>;
      const sTitle = document.createElement('span');
      sTitle.className = 'dd-section-title';
      sTitle.textContent = section.title;

      if (section.toggleKey) {
        const toggleKey = section.toggleKey;
        const toggleInput = document.createElement('input');
        toggleInput.type = 'checkbox';
        toggleInput.checked = Boolean(sectionObj[toggleKey]);
        toggleInput.addEventListener('click', (e) => e.stopPropagation());
        toggleInput.addEventListener('change', () => {
          sectionObj[toggleKey] = toggleInput.checked;
          this.applyChange(section.id, toggleKey, section.toggleRequiresRebuild);
        });
        this.refreshers.push(() => {
          if (document.activeElement !== toggleInput) {
            toggleInput.checked = Boolean(sectionObj[toggleKey]);
          }
        });
        sHeader.append(chevron, toggleInput, sTitle, this.makeBadge(section.toggleRequiresRebuild));
        this.bindTooltip(toggleInput, `Master enable toggle for ${section.title}.${section.toggleRequiresRebuild ? ' Triggers a city rebuild.' : ' Updates live.'}`);
      } else {
        sHeader.append(chevron, sTitle);
      }
      sHeader.addEventListener('click', () => {
        const expanded = card.classList.toggle('expanded');
        chevron.textContent = expanded ? '▾' : '▸';
        collapsibleStates[persistKey] = expanded;
        saveCollapsibleStates(collapsibleStates);
      });
      card.appendChild(sHeader);

      const controls = document.createElement('div');
      controls.className = 'dd-controls';
      const trackedRows: Array<{ el: HTMLElement; label: string }> = [];

      const isControlDisabled = (ctrlKey: string): boolean => {
        if (section.id === 'skyDome' && ['cloudCoverage', 'cloudDensity', 'cloudErosion', 'cloudBase', 'cloudThickness', 'windSpeed', 'stormAbsorption'].includes(ctrlKey)) {
          return CITY_CONFIG.skyDome.cloudMode === 'none' || !CITY_CONFIG.skyDome.enabled;
        }
        if ((section.id === 'fogSync' || section.id === 'bloom') && CITY_CONFIG.diagnostics.seamCalibrationMode) {
          return true;
        }
        if (section.id === 'horizon' && ['fogStart', 'fogDensity', 'heightFogFalloff', 'maxMidFogOpacity', 'outerHorizonFadeStart', 'outerHorizonFadeEnd'].includes(ctrlKey)) {
          return CITY_CONFIG.diagnostics.seamCalibrationMode;
        }
        if (section.id === 'interiors' && !CITY_CONFIG.interiors.enabled) return true;
        if (section.id === 'bloom' && !CITY_CONFIG.bloom.enabled) return true;
        if (
          section.id === 'lighting' &&
          ['adaptiveDprMin', 'adaptiveDprMax'].includes(ctrlKey) &&
          !CITY_CONFIG.lighting.adaptiveDpr
        ) {
          return true;
        }
        if (section.id === 'softBody' && !CITY_CONFIG.softBody.enabled) return true;
        if (section.id === 'trees') {
          if (!CITY_CONFIG.streetscape.enabled || !CITY_CONFIG.streetscape.treesEnabled) return true;
          if (['impostorDistance', 'impostorTransition'].includes(ctrlKey) && !CITY_CONFIG.trees.impostorEnabled) {
            return true;
          }
        }
        return false;
      };

      for (const ctrl of section.controls) {
        if (section.id === 'driving' && ctrl.key === 'steerGamma') {
          const steeringHeading = document.createElement('div');
          steeringHeading.className = 'dd-subheading';
          steeringHeading.style.cssText = 'font-size:10px;font-weight:700;color:#94a3b8;text-transform:uppercase;letter-spacing:.08em;padding:7px 0 2px';
          steeringHeading.textContent = 'Steering';
          controls.appendChild(steeringHeading);
        }
        if (ctrl.kind === 'range') {
          const row = document.createElement('div');
          row.className = 'dd-row';

          const labelLine = document.createElement('div');
          labelLine.className = 'dd-label-line';
          const left = document.createElement('span');
          left.className = 'dd-label-left';
          const lbl = document.createElement('span');
          lbl.className = 'dd-label';
          lbl.textContent = ctrl.label;
          left.append(lbl, this.makeBadge(ctrl.requiresRebuild, ctrl.repack));

          const wrap = document.createElement('div');
          wrap.className = 'dd-range-wrap';

          const slider = document.createElement('input');
          slider.type = 'range';
          slider.min = String(ctrl.min);
          slider.max = String(ctrl.max);
          slider.step = String(ctrl.step);
          slider.value = String(sectionObj[ctrl.key]);

          const num = document.createElement('input');
          num.type = 'number';
          num.className = 'dd-num';
          num.min = String(ctrl.min);
          num.max = String(ctrl.max);
          num.step = String(ctrl.step);
          num.value = String(sectionObj[ctrl.key]);

          const sync = (raw: string) => {
            const parsed = Number(raw);
            if (!Number.isFinite(parsed)) return;
            sectionObj[ctrl.key] = parsed;
            slider.value = String(parsed);
            num.value = String(parsed);
            this.applyChange(section.id, ctrl.key, ctrl.requiresRebuild);
          };

          slider.addEventListener('input', () => sync(slider.value));
          num.addEventListener('change', () => sync(num.value));
          const syncState = () => {
            if (section.id === 'lighting' && (ctrl.key === 'shadowFadeStart' || ctrl.key === 'shadowFadeEnd')) {
              const isAaa = CITY_CONFIG.lighting.shadowMode === 'aaa-extended';
              const maxEnd = isAaa ? 230 : 105;
              const ctrlMax = ctrl.key === 'shadowFadeStart' ? maxEnd - 1 : maxEnd;
              slider.max = String(ctrlMax);
              num.max = String(ctrlMax);
            }
            if (document.activeElement !== slider && document.activeElement !== num) {
              slider.value = String(sectionObj[ctrl.key]);
              num.value = String(sectionObj[ctrl.key]);
            }
            const disabled = isControlDisabled(ctrl.key);
            slider.disabled = disabled;
            num.disabled = disabled;
            row.classList.toggle('dd-row-disabled', disabled);
          };
          syncState();
          this.refreshers.push(syncState);

          labelLine.append(left, num);
          wrap.append(slider);
          row.append(labelLine, wrap);
          this.bindTooltip(row, ctrl.tooltip);
          controls.appendChild(row);
          trackedRows.push({ el: row, label: ctrl.label });
        } else if (ctrl.kind === 'bool') {
          const row = document.createElement('label');
          row.className = 'dd-row-inline dd-label';
          const left = document.createElement('span');
          left.style.display = 'flex';
          left.style.alignItems = 'center';
          left.style.gap = '6px';
          left.append(document.createTextNode(ctrl.label), this.makeBadge(ctrl.requiresRebuild, ctrl.repack));

          const chk = document.createElement('input');
          chk.type = 'checkbox';
          chk.checked = Boolean(sectionObj[ctrl.key]);
          chk.addEventListener('change', () => {
            sectionObj[ctrl.key] = chk.checked;
            this.applyChange(section.id, ctrl.key, ctrl.requiresRebuild);
          });
          const syncState = () => {
            if (document.activeElement !== chk) {
              chk.checked = Boolean(sectionObj[ctrl.key]);
            }
            const disabled = isControlDisabled(ctrl.key);
            chk.disabled = disabled;
            row.classList.toggle('dd-row-disabled', disabled);
          };
          syncState();
          this.refreshers.push(syncState);

          row.append(left, chk);
          this.bindTooltip(row, ctrl.tooltip);
          controls.appendChild(row);
          trackedRows.push({ el: row, label: ctrl.label });
        } else if (ctrl.kind === 'color') {
          const row = document.createElement('label');
          row.className = 'dd-row-inline dd-label';
          row.textContent = ctrl.label;

          const picker = document.createElement('input');
          picker.type = 'color';
          picker.value = String(sectionObj[ctrl.key]);
          picker.addEventListener('input', () => {
            sectionObj[ctrl.key] = picker.value;
            this.applyChange(section.id, ctrl.key, ctrl.requiresRebuild);
          });
          const syncState = () => {
            if (document.activeElement !== picker) {
              picker.value = String(sectionObj[ctrl.key]);
            }
            const disabled = isControlDisabled(ctrl.key);
            picker.disabled = disabled;
            row.classList.toggle('dd-row-disabled', disabled);
          };
          syncState();
          this.refreshers.push(syncState);

          row.appendChild(picker);
          this.bindTooltip(row, ctrl.tooltip);
          controls.appendChild(row);
          trackedRows.push({ el: row, label: ctrl.label });
        } else if (ctrl.kind === 'select') {
          const row = document.createElement('div');
          row.className = 'dd-row';

          const lbl = document.createElement('span');
          lbl.className = 'dd-label';
          lbl.style.display = 'flex';
          lbl.style.alignItems = 'center';
          lbl.style.gap = '6px';
          lbl.append(document.createTextNode(ctrl.label), this.makeBadge(ctrl.requiresRebuild, ctrl.repack));

          const select = document.createElement('select');
          select.className = 'dd-search';
          select.style.marginTop = '3px';
          for (const opt of ctrl.options) {
            const optEl = document.createElement('option');
            optEl.value = opt.value;
            optEl.textContent = opt.label;
            select.appendChild(optEl);
          }
          select.value = String(sectionObj[ctrl.key]);
          select.addEventListener('change', () => {
            sectionObj[ctrl.key] = select.value;
            if (section.id === 'skyDome' && ctrl.key === 'cloudMode') {
              applyCloudMode(select.value as CloudMode);
              for (const refresh of this.refreshers) refresh();
            } else if (section.id === 'softBody' && ctrl.key === 'softnessPreset') {
              const id = select.value as SoftnessPresetId;
              if (id !== 'custom') {
                applySoftnessPreset(id);
                for (const refresh of this.refreshers) refresh();
              }
            } else if (section.id === 'driving' && ctrl.key === 'handlingPreset') {
              const id = select.value as HandlingPresetId;
              if (id !== 'custom') {
                applyHandlingPreset(id);
                for (const refresh of this.refreshers) refresh();
              }
            }
            this.applyChange(section.id, ctrl.key, ctrl.requiresRebuild);
          });
          const syncState = () => {
            if (document.activeElement !== select) {
              select.value = String(sectionObj[ctrl.key]);
            }
            const disabled = isControlDisabled(ctrl.key);
            select.disabled = disabled;
            row.classList.toggle('dd-row-disabled', disabled);
          };
          syncState();
          this.refreshers.push(syncState);

          row.append(lbl, select);
          this.bindTooltip(row, ctrl.tooltip);
          controls.appendChild(row);
          trackedRows.push({ el: row, label: ctrl.label });
        }
      }

      if (section.id === 'lighting') {
        const balanceBtn = document.createElement('button');
        balanceBtn.type = 'button';
        balanceBtn.className = 'dd-btn dd-btn-primary';
        balanceBtn.style.width = '100%';
        balanceBtn.textContent = 'Auto-Balance Lighting';
        this.bindTooltip(balanceBtn, 'Samples the live scene luminance histogram and tunes exposure/ambient fill for balanced daylight or night contrast.');
        balanceBtn.addEventListener('click', async () => {
          balanceBtn.disabled = true;
          balanceBtn.textContent = 'Balancing...';
          try {
            const result = await this.callbacks.onAutoBalance();
            for (const refresh of this.refreshers) refresh();
            if (this.statusEl) {
              this.statusEl.textContent = result.summary;
            }
          } finally {
            balanceBtn.disabled = false;
            balanceBtn.textContent = 'Auto-Balance Lighting';
        this.bindTooltip(balanceBtn, 'Samples the live scene luminance histogram and tunes exposure/ambient fill for balanced daylight or night contrast.');
          }
        });
        controls.prepend(balanceBtn);
        trackedRows.push({ el: balanceBtn, label: 'auto balance lighting histogram exposure' });
      }

      if (section.id === 'flyby') {
        const flybyRow = document.createElement('div');
        flybyRow.className = 'dd-footer-row';

        const playBtn = document.createElement('button');
        playBtn.type = 'button';
        playBtn.className = 'dd-btn dd-btn-primary';
        playBtn.style.flex = '1';
        playBtn.textContent = '▶ Play [C]';
        playBtn.addEventListener('click', () => {
          this.callbacks.onStartFlyby();
          for (const refresh of this.refreshers) refresh();
        });

        const restartBtn = document.createElement('button');
        restartBtn.type = 'button';
        restartBtn.className = 'dd-btn';
        restartBtn.textContent = '↺ Restart';
        restartBtn.addEventListener('click', () => {
          this.callbacks.onRestartFlyby?.();
          for (const refresh of this.refreshers) refresh();
        });

        const recBtn = document.createElement('button');
        recBtn.type = 'button';
        recBtn.className = 'dd-btn';
        recBtn.textContent = '⏺ Record';
        recBtn.addEventListener('click', () => this.callbacks.onRecordFlyby());

        flybyRow.append(playBtn, restartBtn, recBtn);

        const scrubberRow = document.createElement('div');
        scrubberRow.className = 'dd-row';
        const actLabel = document.createElement('div');
        actLabel.className = 'dd-label-line';
        const actText = document.createElement('span');
        actText.className = 'dd-label';
        actText.textContent = 'Act I: Street / Storefronts';
        const pctText = document.createElement('span');
        pctText.className = 'dd-label';
        pctText.style.fontVariantNumeric = 'tabular-nums';
        pctText.textContent = '0%';
        actLabel.append(actText, pctText);

        const scrubber = document.createElement('input');
        scrubber.type = 'range';
        scrubber.min = '0';
        scrubber.max = '100';
        scrubber.step = '0.5';
        scrubber.value = '0';
        scrubber.style.width = '100%';
        scrubber.addEventListener('input', () => {
          this.callbacks.onSeekFlyby?.(Number(scrubber.value) / 100);
        });
        scrubberRow.append(actLabel, scrubber);

        const actBtnRow = document.createElement('div');
        actBtnRow.className = 'dd-footer-row';
        const acts: Array<[string, number]> = [
          ['I: Street', 0],
          ['II: Climb', 0.26],
          ['III: Roof', 0.58],
          ['IV: +100m', 0.78],
        ];
        for (const [label, u] of acts) {
          const b = document.createElement('button');
          b.type = 'button';
          b.className = 'dd-btn';
          b.style.flex = '1';
          b.style.fontSize = '10px';
          b.style.padding = '4px 4px';
          b.textContent = label;
          b.addEventListener('click', () => {
            this.callbacks.onSeekFlyby?.(u);
            for (const refresh of this.refreshers) refresh();
          });
          actBtnRow.appendChild(b);
        }

        this.refreshers.push(() => {
          const st = this.callbacks.getFlybyState?.();
          if (!st) return;
          playBtn.textContent = st.active && !st.paused ? '⏸ Pause [C]' : '▶ Play [C]';
          actText.textContent = st.actName;
          pctText.textContent = `${Math.round(st.progress * 100)}%`;
          if (document.activeElement !== scrubber) {
            scrubber.value = String((st.progress * 100).toFixed(1));
          }
        });

        controls.prepend(flybyRow, scrubberRow, actBtnRow);
        trackedRows.push({ el: flybyRow, label: 'play pause restart record flyby video camera timeline act' });
      }

      if (section.hasDrivingControls) {
        const driveRow = document.createElement('div');
        driveRow.className = 'dd-footer-row';

        const toggleBtn = document.createElement('button');
        toggleBtn.type = 'button';
        toggleBtn.className = 'dd-btn dd-btn-primary';
        toggleBtn.style.flex = '1';
        toggleBtn.textContent = 'Enter Drive Mode [V]';
        toggleBtn.addEventListener('click', async () => {
          toggleBtn.disabled = true;
          toggleBtn.textContent = 'Loading Jolt...';
          try {
            await this.callbacks.onToggleDriveMode?.();
          } finally {
            toggleBtn.disabled = false;
            for (const refresh of this.refreshers) refresh();
          }
        });

        const resetCarBtn = document.createElement('button');
        resetCarBtn.type = 'button';
        resetCarBtn.className = 'dd-btn';
        resetCarBtn.textContent = 'Reset Car [R]';
        resetCarBtn.addEventListener('click', () => {
          this.callbacks.onResetCar?.();
        });

        driveRow.append(toggleBtn, resetCarBtn);

        const driveTelemetryEl = document.createElement('div');
        driveTelemetryEl.className = 'dd-status';
        driveTelemetryEl.style.marginBottom = '4px';
        driveTelemetryEl.textContent = 'Mode: Free-Cam / No-Clip (press V or click Enter)';

        const steeringTelemetryEl = document.createElement('div');
        steeringTelemetryEl.className = 'dd-status';
        steeringTelemetryEl.style.fontSize = '10px';
        steeringTelemetryEl.style.minHeight = '14px';
        steeringTelemetryEl.style.whiteSpace = 'nowrap';
        steeringTelemetryEl.textContent = 'Steer: 0.00 → 0.0° · Lock 36.0°';

        const handlingBadgeEl = document.createElement('div');
        handlingBadgeEl.className = 'dd-status';
        handlingBadgeEl.style.fontSize = '10px';
        handlingBadgeEl.style.color = '#7dd3fc';
        handlingBadgeEl.style.marginBottom = '4px';
        let lastHandlingTag = '';
        const syncHandlingBadge = () => {
          const hp = getHandlingPreset(CITY_CONFIG.driving.handlingPreset);
          const next = hp ? `Handling: ${hp.tagline}` : 'Handling: Custom manual tuning';
          if (next !== lastHandlingTag) {
            handlingBadgeEl.textContent = next;
            lastHandlingTag = next;
          }
        };
        syncHandlingBadge();
        this.refreshers.push(syncHandlingBadge);

        const padAudioEl = document.createElement('div');
        padAudioEl.className = 'dd-status';
        padAudioEl.style.marginBottom = '6px';
        padAudioEl.style.fontSize = '10px';
        padAudioEl.style.color = '#cbd5e1';
        padAudioEl.textContent = 'Pad: None · Audio: Standby';

        const auditBtn = document.createElement('button');
        auditBtn.type = 'button';
        auditBtn.className = 'dd-btn';
        auditBtn.style.width = '100%';
        auditBtn.style.marginBottom = '4px';
        auditBtn.textContent = 'Run Collider Audit';
        const auditReadoutEl = document.createElement('div');
        auditReadoutEl.className = 'dd-status';
        auditReadoutEl.style.fontSize = '10px';
        auditReadoutEl.style.color = '#94a3b8';
        auditReadoutEl.style.marginBottom = '6px';
        auditReadoutEl.textContent = 'Colliders: enter Drive Mode to audit.';
        auditBtn.addEventListener('click', () => {
          const dt = this.callbacks.getDriveTelemetry?.();
          const rep = dt?.colliderAudit;
          if (!rep) {
            auditReadoutEl.textContent = 'Enter Drive Mode first to inspect live Jolt bodies.';
            return;
          }
          console.log('[JOLT COLLIDER AUDIT]', rep);
          const imp = rep.lastImpact
            ? `${rep.lastImpact.category} @ (${rep.lastImpact.point.join(',')}) ${rep.lastImpact.impulse} N·s`
            : 'none';
          auditReadoutEl.textContent =
            `Bld:${rep.counts.buildings} Curb:${rep.counts.curbs} Pole:${rep.counts.poles} Car:${rep.counts.parkedCars} | CoM:(${rep.playerComOffset.join(',')}) | Hit:${imp}`;
        });

        const clearSkidBtn = document.createElement('button');
        clearSkidBtn.type = 'button';
        clearSkidBtn.className = 'dd-btn';
        clearSkidBtn.style.width = '100%';
        clearSkidBtn.style.marginBottom = '4px';
        clearSkidBtn.textContent = 'Clear Skidmarks';
        clearSkidBtn.addEventListener('click', () => {
          this.callbacks.onClearSkidmarks?.();
        });

        const resetPropsBtn = document.createElement('button');
        resetPropsBtn.type = 'button';
        resetPropsBtn.className = 'dd-btn';
        resetPropsBtn.style.width = '100%';
        resetPropsBtn.style.marginBottom = '4px';
        resetPropsBtn.textContent = 'Reset Street Props & Cars';
        resetPropsBtn.addEventListener('click', () => {
          this.callbacks.onResetStreetProps?.();
        });

        const skidBarEl = document.createElement('div');
        skidBarEl.className = 'dd-status';
        skidBarEl.style.fontSize = '10px';
        skidBarEl.style.color = '#94a3b8';
        skidBarEl.style.marginBottom = '4px';
        skidBarEl.textContent = 'Skid: FR 0% · FL 0% · RR 0% · RL 0%';

        let lastDriveBtn = '';
        let lastDriveBtnCls = '';
        let lastDriveTxt = '';
        let lastSteeringTxt = '';
        let lastPadTxt = '';
        let lastAuditTxt = '';
        let lastSkidTxt = '';
        const setTxt = (el: HTMLElement, next: string, prev: string): string => {
          if (next !== prev) el.textContent = next;
          return next;
        };

        const syncDriveUI = () => {
          const dt = this.callbacks.getDriveTelemetry?.();
          if (!dt) return;
          if (dt.loading) {
            lastDriveBtn = setTxt(toggleBtn, 'Loading Jolt...', lastDriveBtn);
            lastDriveTxt = setTxt(driveTelemetryEl, 'Initializing JoltPhysics WASM...', lastDriveTxt);
            return;
          }
          const btnTxt = dt.active ? 'Exit Drive Mode [V]' : 'Enter Drive Mode [V]';
          const btnCls = dt.active ? 'dd-btn dd-btn-success' : 'dd-btn dd-btn-primary';
          lastDriveBtn = setTxt(toggleBtn, btnTxt, lastDriveBtn);
          if (btnCls !== lastDriveBtnCls) {
            toggleBtn.className = btnCls;
            lastDriveBtnCls = btnCls;
          }
          if (resetCarBtn.disabled !== !dt.active) resetCarBtn.disabled = !dt.active;
          if (!dt.active || !dt.stats) {
            lastDriveTxt = setTxt(driveTelemetryEl, 'Mode: Free-Cam / No-Clip (press V or click Enter)', lastDriveTxt);
            lastSteeringTxt = setTxt(steeringTelemetryEl, 'Steer: 0.00 → 0.0° · Max Lock 36.0°', lastSteeringTxt);
          } else {
            const s = dt.stats;
            const gearLabel = s.gear < 0 ? 'R' : s.gear === 0 ? 'N' : String(s.gear);
            const ratioTxt = s.simSpeedRatio === undefined ? '1.00x' : `${s.simSpeedRatio.toFixed(2)}x`;
            lastDriveTxt = setTxt(
              driveTelemetryEl,
              `${Math.round(s.speedKmh)} km/h · G${gearLabel} · ${Math.round(s.rpm)} rpm · Slip ${s.slipAngleDeg.toFixed(1)}° · Sim ${ratioTxt} · Phys ${s.physicsStepMs.toFixed(2)}ms · ${s.activeChunks}ch/${s.activeColliders}col`,
              lastDriveTxt,
            );
            lastSteeringTxt = setTxt(
              steeringTelemetryEl,
              `Steer ${s.steerDevice === 'gamepad' ? 'Pad' : 'Key'}: ${s.steerRaw.toFixed(2)} → ${s.steerFilteredDeg.toFixed(1)}° · Max Lock ${s.steerMaxLockDeg.toFixed(1)}°`,
              lastSteeringTxt,
            );
          }
          const gp = dt.gamepad;
          const au = dt.audio;
          const padLabel = gp?.connected
            ? `${gp.isSwitchPro ? 'Switch Pro' : gp.name.slice(0, 18)} (${gp.mapping || 'raw'}${gp.isRawHidWarning ? ' ⚠' : ''}) [${gp.activeInput}]`
            : 'None [keyboard]';
          const auLabel = au
            ? `${au.active ? (au.muted ? 'Muted' : 'Worklet ON') : 'Standby'} · Sq ${(au.squeal * 100).toFixed(0)}% · Boost ${(au.boost * 100).toFixed(0)}% · Cr ${au.impactsPlayed ?? 0} · Gl ${au.glassSmashesPlayed ?? 0}`
            : 'Standby';
          lastPadTxt = setTxt(padAudioEl, `Pad: ${padLabel} | Audio: ${auLabel}`, lastPadTxt);
          const rep = dt.colliderAudit;
          if (rep) {
            const imp = rep.lastImpact ? `${rep.lastImpact.category} ${rep.lastImpact.impulse}N·s` : 'none';
            const dyn = dt.dynamicCounts;
            const dynTxt = dyn ? ` | Awake:${dyn.awakeCars} Brk:${dyn.brokenProps}` : '';
            lastAuditTxt = setTxt(
              auditReadoutEl,
              `3×3: Bld ${rep.counts.buildings} · Curb ${rep.counts.curbs} · Pole ${rep.counts.poles} · Cars ${rep.counts.parkedCars}${dynTxt} | Hit: ${imp}`,
              lastAuditTxt,
            );
          }
          if (dt.wheelSkid && dt.wheelSkid.length === 4) {
            const p = (v: number) => `${Math.round(v * 100)}%`;
            const comp = (len: number) => `${Math.round(Math.max(0, Math.min(1, (0.50 - len) / 0.28)) * 100)}%`;
            const wTag = (w: { angularVelocity: number; isLocked: boolean; isSpinning: boolean }) =>
              `${w.angularVelocity.toFixed(0)}${w.isLocked ? 'L' : w.isSpinning ? 'S' : ''}`;
            const ws = dt.wheelSkid;
            const pr = dt.dynamicCounts?.pitchDeg !== undefined
              ? ` | P:${dt.dynamicCounts.pitchDeg.toFixed(1)}° R:${(dt.dynamicCounts.rollDeg ?? 0).toFixed(1)}°`
              : '';
            lastSkidTxt = setTxt(
              skidBarEl,
              `Skid: ${p(ws[0].skidIntensity)}/${p(ws[1].skidIntensity)}/${p(ws[2].skidIntensity)}/${p(ws[3].skidIntensity)} · ω:${wTag(ws[1])}/${wTag(ws[0])}/${wTag(ws[3])}/${wTag(ws[2])} · Susp:${comp(ws[1].suspensionLength)}/${comp(ws[0].suspensionLength)}/${comp(ws[3].suspensionLength)}/${comp(ws[2].suspensionLength)}${pr}`,
              lastSkidTxt,
            );
          }
        };

        this.refreshers.push(syncDriveUI);
        this.sectionRefreshers.push({ card, fn: syncDriveUI });
        syncDriveUI();
        controls.prepend(driveRow, handlingBadgeEl, driveTelemetryEl, steeringTelemetryEl, padAudioEl, skidBarEl, clearSkidBtn, resetPropsBtn, auditBtn, auditReadoutEl);
        trackedRows.push({ el: driveRow, label: 'enter exit drive mode no-clip free cam reset car telemetry speed gear rpm' });
      }

      if (section.hasSoftBodyControls) {
        const mkSubCard = (key: string, label: string, defaultOpen: boolean) => {
          const exp = Object.prototype.hasOwnProperty.call(collapsibleStates, key)
            ? Boolean(collapsibleStates[key])
            : defaultOpen;
          const sc = document.createElement('div');
          sc.className = exp ? 'dd-section expanded' : 'dd-section';
          sc.style.marginTop = '4px';
          const sh = document.createElement('div');
          sh.className = 'dd-section-header';
          sh.style.minHeight = '28px';
          const chev = document.createElement('span');
          chev.className = 'dd-chevron';
          chev.textContent = exp ? '▾' : '▸';
          const ttl = document.createElement('span');
          ttl.className = 'dd-section-title';
          ttl.style.fontSize = '11px';
          ttl.textContent = label;
          sh.append(chev, ttl);
          sh.addEventListener('click', () => {
            const next = sc.classList.toggle('expanded');
            chev.textContent = next ? '▾' : '▸';
            collapsibleStates[key] = next;
            saveCollapsibleStates(collapsibleStates);
          });
          const bodyEl = document.createElement('div');
          bodyEl.className = 'dd-controls';
          sc.append(sh, bodyEl);
          return { card: sc, body: bodyEl };
        };

        const mkRange = (
          parent: HTMLElement,
          label: string,
          min: number,
          max: number,
          step: number,
          getVal: () => number,
          setVal: (v: number) => void,
          isCustomTrigger = false,
        ) => {
          const row = document.createElement('div');
          row.className = 'dd-row';
          const ll = document.createElement('div');
          ll.className = 'dd-label-line';
          const left = document.createElement('span');
          left.className = 'dd-label-left';
          const lbl = document.createElement('span');
          lbl.className = 'dd-label';
          lbl.textContent = label;
          left.append(lbl, this.makeBadge(false, false));

          const slider = document.createElement('input');
          slider.type = 'range';
          slider.min = String(min);
          slider.max = String(max);
          slider.step = String(step);
          slider.value = String(getVal());

          const num = document.createElement('input');
          num.type = 'number';
          num.className = 'dd-num';
          num.min = String(min);
          num.max = String(max);
          num.step = String(step);
          num.value = String(getVal());

          const sync = (raw: string) => {
            const p = Number(raw);
            if (!Number.isFinite(p)) return;
            setVal(p);
            slider.value = String(p);
            num.value = String(p);
            if (isCustomTrigger && CITY_CONFIG.softBody.softnessPreset !== 'custom') {
              CITY_CONFIG.softBody.softnessPreset = 'custom';
              for (const refresh of this.refreshers) refresh();
            }
            this.applyChange('softBody', label, false);
          };
          slider.addEventListener('input', () => sync(slider.value));
          num.addEventListener('change', () => sync(num.value));
          this.refreshers.push(() => {
            if (document.activeElement !== slider && document.activeElement !== num) {
              const cur = getVal();
              slider.value = String(cur);
              num.value = String(cur);
            }
            const dis = !CITY_CONFIG.softBody.enabled;
            slider.disabled = dis;
            num.disabled = dis;
            row.classList.toggle('dd-row-disabled', dis);
          });
          const wrap = document.createElement('div');
          wrap.className = 'dd-range-wrap';
          wrap.append(slider);
          ll.append(left, num);
          row.append(ll, wrap);
          parent.appendChild(row);
          trackedRows.push({ el: row, label });
        };

        // Block 1 (Core): Fire Impact + Repair Car + single-line telemetry
        const actionRow = document.createElement('div');
        actionRow.className = 'dd-footer-row';

        const fireBtn = document.createElement('button');
        fireBtn.type = 'button';
        fireBtn.className = 'dd-btn dd-btn-primary';
        fireBtn.style.flex = '1';
        fireBtn.textContent = 'Fire Impact';
        fireBtn.addEventListener('click', () => {
          this.callbacks.onFireDirectionalImpact?.();
          for (const refresh of this.refreshers) refresh();
        });

        const repairBtn = document.createElement('button');
        repairBtn.type = 'button';
        repairBtn.className = 'dd-btn dd-btn-success';
        repairBtn.style.flex = '1';
        repairBtn.textContent = 'Repair Car';
        repairBtn.addEventListener('click', () => {
          this.callbacks.onRepairCar?.();
          for (const refresh of this.refreshers) refresh();
        });
        actionRow.append(fireBtn, repairBtn);

        const sbReadoutEl = document.createElement('div');
        sbReadoutEl.className = 'dd-status';
        sbReadoutEl.style.fontSize = '10px';
        sbReadoutEl.style.color = '#94a3b8';
        sbReadoutEl.textContent = 'Damage: — (enter Drive Mode) · SLEEPING';

        const lastImpEl = document.createElement('div');
        lastImpEl.className = 'dd-status';
        lastImpEl.style.fontSize = '10px';
        lastImpEl.style.color = '#cbd5e1';
        lastImpEl.style.marginBottom = '2px';
        lastImpEl.textContent = 'Last Impact: none';

        const partsEl = document.createElement('div');
        partsEl.className = 'dd-status';
        partsEl.style.fontSize = '10px';
        partsEl.style.color = '#93c5fd';
        partsEl.style.marginBottom = '2px';
        partsEl.textContent = 'Parts: — · Selected Node: none';

        let lastSbTxt = '';
        let lastImpTxt = '';
        let lastPartsTxt = '';
        const syncSoftBodyUI = () => {
          const dt = this.callbacks.getDriveTelemetry?.();
          const sb = dt?.softBody;
          const dmg = dt?.damage;
          let next: string;
          let nextImp: string;
          let nextParts: string;
          if (!sb) {
            next = 'Damage: — (enter Drive Mode) · SLEEPING';
            nextImp = 'Last Impact: none';
            nextParts = 'Parts: — · Selected Node: none';
          } else {
            const stateTxt = sb.active ? 'ACTIVE' : 'SLEEPING';
            const l = sb.lightsIntact;
            const lightsTxt = `FL:${l[0] ? '●' : '×'} FR:${l[1] ? '●' : '×'} RL:${l[2] ? '●' : '×'} RR:${l[3] ? '●' : '×'}`;
            next = `Damage: ${sb.damagePct.toFixed(1)}% · ${stateTxt} · ${sb.stepMs.toFixed(2)}ms · Nodes:${sb.activeNodes} · ${lightsTxt}`;
            const li = sb.lastImpact;
            nextImp = li
              ? `Last: ${li.face} | ${li.speedKmh.toFixed(1)} km/h | ${li.accepted ? 'ACCEPTED' : `REJECT (${li.reason})`} | Peak ${li.peakDentCm.toFixed(1)} cm`
              : 'Last Impact: none';
            if (dmg) {
              const bent = dmg.parts.filter((p) => p.bent && !p.detached).length;
              const detached = dmg.parts.filter((p) => p.detached).length;
              const selTxt = dmg.selectedDebugNode >= 0
                ? `#${dmg.selectedDebugNode} (WASD / D-pad · Shift+W/S or Q/E Z · Esc exit)`
                : 'none (click a cage node)';
              const dp = dmg.damagedParked.length;
              const glassTxt = dmg.glassSmashed && dmg.glassSmashed.length > 0 ? ` · Glass:${dmg.glassSmashed.length} smashed` : '';
              nextParts = `Parts: ${bent} bent · ${detached} detached / ${dmg.parts.length} · Debris:${dmg.debris.length} · Parked damaged:${dp}${glassTxt} · Node: ${selTxt}`;
            } else {
              nextParts = 'Parts: — · Selected Node: none';
            }
          }
          if (next !== lastSbTxt) {
            sbReadoutEl.textContent = next;
            lastSbTxt = next;
          }
          if (nextImp !== lastImpTxt) {
            lastImpEl.textContent = nextImp;
            lastImpTxt = nextImp;
          }
          if (nextParts !== lastPartsTxt) {
            partsEl.textContent = nextParts;
            lastPartsTxt = nextParts;
          }
        };
        this.refreshers.push(syncSoftBodyUI);
        this.sectionRefreshers.push({ card, fn: syncSoftBodyUI });
        syncSoftBodyUI();

        // Block 2: Collapsible Directional Impact Tester
        const testerSub = mkSubCard('driving.softBody.tester', 'Directional Impact Tester', true);
        const t = CITY_CONFIG.softBody.tester;

        // Compact 1-row quick-snap direction chips (does NOT fire until clicked!)
        const snapRow = document.createElement('div');
        snapRow.style.display = 'grid';
        snapRow.style.gridTemplateColumns = 'repeat(4, 1fr)';
        snapRow.style.gap = '3px';
        snapRow.style.marginBottom = '6px';
        const snaps: Array<[string, number, number, number]> = [
          ['Front', 0, 0, 0.0],
          ['FL', -35, 0, 1.2],
          ['FR', 35, 0, 1.2],
          ['Left', -90, 0, 0.0],
          ['Right', 90, 0, 0.0],
          ['Rear', 180, 0, 0.0],
          ['Roof', 0, 90, -0.1],
          ['Bottom', 0, -90, 0.2],
        ];
        for (const [label, az, el, offZ] of snaps) {
          const b = document.createElement('button');
          b.type = 'button';
          b.className = 'dd-btn';
          b.style.padding = '3px 2px';
          b.style.fontSize = '10px';
          b.textContent = label;
          b.addEventListener('click', () => {
            t.azimuthDeg = az;
            t.elevationDeg = el;
            t.longOffsetM = offZ;
            this.applyChange('softBody', 'tester', false);
            for (const refresh of this.refreshers) refresh();
          });
          snapRow.appendChild(b);
        }
        testerSub.body.appendChild(snapRow);

        mkRange(testerSub.body, 'Azimuth (°)', -180, 180, 5, () => t.azimuthDeg, (v) => { t.azimuthDeg = v; });
        mkRange(testerSub.body, 'Elevation (°)', -90, 90, 5, () => t.elevationDeg, (v) => { t.elevationDeg = v; });
        mkRange(testerSub.body, 'Impact Speed (km/h)', 15, 240, 5, () => t.speedKmh, (v) => { t.speedKmh = v; });
        mkRange(testerSub.body, 'Longitudinal Offset (m)', -1.8, 1.8, 0.1, () => t.longOffsetM, (v) => { t.longOffsetM = v; });

        const profRow = document.createElement('div');
        profRow.className = 'dd-row';
        const profLbl = document.createElement('span');
        profLbl.className = 'dd-label';
        profLbl.textContent = 'Strike Profile';
        const profSel = document.createElement('select');
        profSel.className = 'dd-search';
        profSel.style.marginTop = '3px';
        for (const [v, l] of [['pole', 'Pole (Narrow 0.65×)'], ['car', 'Car (Medium 1.0×)'], ['wall', 'Wall (Wide 1.45×)']] as const) {
          const opt = document.createElement('option');
          opt.value = v;
          opt.textContent = l;
          profSel.appendChild(opt);
        }
        profSel.value = t.strikeProfile;
        profSel.addEventListener('change', () => {
          t.strikeProfile = profSel.value as StrikeProfileId;
          this.applyChange('softBody', 'strikeProfile', false);
        });
        this.refreshers.push(() => { if (document.activeElement !== profSel) profSel.value = t.strikeProfile; });
        profRow.append(profLbl, profSel);
        testerSub.body.appendChild(profRow);

        const mkToggle = (parent: HTMLElement, label: string, getV: () => boolean, setV: (v: boolean) => void) => {
          const row = document.createElement('label');
          row.className = 'dd-row-inline dd-label';
          const chk = document.createElement('input');
          chk.type = 'checkbox';
          chk.checked = getV();
          chk.addEventListener('change', () => {
            setV(chk.checked);
            this.applyChange('softBody', label, false);
          });
          this.refreshers.push(() => { if (document.activeElement !== chk) chk.checked = getV(); });
          row.append(document.createTextNode(label), chk);
          parent.appendChild(row);
        };
        mkToggle(testerSub.body, 'Apply Physics Impulse', () => t.applyPhysicsImpulse, (v) => { t.applyPhysicsImpulse = v; });
        mkToggle(testerSub.body, 'Preview Impact Vector', () => t.previewVector, (v) => { t.previewVector = v; });

        // Block 3: Collapsible Advanced Soft-Body Tuning (default collapsed)
        const advSub = mkSubCard('driving.softBody.advanced', 'Advanced Soft-Body Tuning', false);
        const sbCfg = CITY_CONFIG.softBody;
        mkRange(advSub.body, 'Deformation Scale', 0.2, 2.5, 0.05, () => sbCfg.deformationScale, (v) => { sbCfg.deformationScale = v; }, true);
        mkRange(advSub.body, 'Speed Exponent (KE)', 1.0, 2.2, 0.05, () => sbCfg.speedExponent, (v) => { sbCfg.speedExponent = v; }, true);
        mkRange(advSub.body, 'HS Dent Cap Boost', 1.0, 2.5, 0.05, () => sbCfg.highSpeedDentCapBoost, (v) => { sbCfg.highSpeedDentCapBoost = v; }, true);
        mkRange(advSub.body, 'HS Radius Boost', 1.0, 2.0, 0.05, () => sbCfg.highSpeedRadiusBoost, (v) => { sbCfg.highSpeedRadiusBoost = v; }, true);
        mkRange(advSub.body, 'Yield Threshold (m)', 0.005, 0.08, 0.002, () => sbCfg.yieldThreshold, (v) => { sbCfg.yieldThreshold = v; }, true);
        mkRange(advSub.body, 'Max Dent Scale', 0.2, 2.0, 0.05, () => sbCfg.maxDentScale, (v) => { sbCfg.maxDentScale = v; }, true);
        mkRange(advSub.body, 'Buckling Lift Bias', 0.0, 0.6, 0.02, () => sbCfg.bucklingLiftBias, (v) => { sbCfg.bucklingLiftBias = v; }, true);
        mkRange(advSub.body, 'Spring Stiffness', 40, 400, 5, () => sbCfg.springStiffness, (v) => { sbCfg.springStiffness = v; }, true);
        mkRange(advSub.body, 'Spring Damping', 4, 45, 1, () => sbCfg.springDamping, (v) => { sbCfg.springDamping = v; }, true);
        mkRange(advSub.body, 'Neighbor Coupling', 0.0, 0.6, 0.02, () => sbCfg.neighborCoupling, (v) => { sbCfg.neighborCoupling = v; }, true);
        mkRange(advSub.body, 'Wheel Shift Scale', 0.0, 1.5, 0.05, () => sbCfg.wheelDisplacementScale, (v) => { sbCfg.wheelDisplacementScale = v; }, true);
        mkRange(advSub.body, 'Max Wheel Shift (m)', 0.0, 0.40, 0.01, () => sbCfg.maxWheelShift, (v) => { sbCfg.maxWheelShift = v; }, true);
        mkRange(advSub.body, 'Light Break Threshold (m)', 0.04, 0.4, 0.01, () => sbCfg.lightBreakThreshold, (v) => { sbCfg.lightBreakThreshold = v; }, true);

        const zoneSub = mkSubCard('driving.softBody.zones', 'Zone Compliance', false);
        mkRange(zoneSub.body, 'Front / Rear Bumper', 0.05, 1.5, 0.05, () => sbCfg.zoneCompliance.bumper, (v) => { sbCfg.zoneCompliance.bumper = v; }, true);
        mkRange(zoneSub.body, 'Hood / Trunk / Fender', 0.05, 1.5, 0.05, () => sbCfg.zoneCompliance.hoodFender, (v) => { sbCfg.zoneCompliance.hoodFender = v; }, true);
        mkRange(zoneSub.body, 'Side Doors / Sills', 0.05, 1.5, 0.05, () => sbCfg.zoneCompliance.doorSill, (v) => { sbCfg.zoneCompliance.doorSill = v; }, true);
        mkRange(zoneSub.body, 'Cabin Roof / Pillars', 0.05, 1.5, 0.05, () => sbCfg.zoneCompliance.cabinPillar, (v) => { sbCfg.zoneCompliance.cabinPillar = v; }, true);
        advSub.body.appendChild(zoneSub.card);

        controls.prepend(actionRow, sbReadoutEl, lastImpEl, partsEl);
        controls.append(testerSub.card, advSub.card);
        trackedRows.push({ el: actionRow, label: 'fire impact repair car directional tester soft body damage lights' });
      }

      if (section.id === 'environmentMotion') {
        const emCfg = CITY_CONFIG.environmentMotion;
        const bCfg = emCfg.bubble;

        const presetRow = document.createElement('div');
        presetRow.className = 'dd-row';
        presetRow.style.gap = '4px';
        presetRow.style.flexWrap = 'wrap';
        const mkPresetBtn = (
          label: string,
          tip: string,
          apply: () => void,
        ) => {
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.className = 'dd-btn';
          btn.style.flex = '1 1 auto';
          btn.style.padding = '3px 6px';
          btn.style.fontSize = '11px';
          btn.textContent = label;
          this.bindTooltip(btn, tip);
          btn.addEventListener('click', () => {
            apply();
            this.refreshControls();
            this.applyChange('environmentMotion', `preset:${label.toLowerCase()}`, false);
          });
          return btn;
        };
        presetRow.append(
          mkPresetBtn('Calm', 'Light urban air movement: gentle breeze, sparse litter, soft steam, occasional birds.', () => {
            emCfg.enabled = true;
            emCfg.windStrength = 0.25;
            emCfg.steamIntensity = 0.30;
            emCfg.litterDensity = 0.30;
            emCfg.flickerStrength = 0.20;
            emCfg.birdDensity = 0.35;
          }),
          mkPresetBtn('Breezy', 'Balanced default NYC street life: moderate wind, steady steam, subtle flicker.', () => {
            emCfg.enabled = true;
            emCfg.windStrength = 0.55;
            emCfg.steamIntensity = 0.45;
            emCfg.litterDensity = 0.65;
            emCfg.flickerStrength = 0.35;
            emCfg.birdDensity = 0.55;
          }),
          mkPresetBtn('Windy', 'Strong canyon gusts: brisk flags, swaying trees, lively litter and drifting steam.', () => {
            emCfg.enabled = true;
            emCfg.windStrength = 1.25;
            emCfg.steamIntensity = 0.70;
            emCfg.litterDensity = 0.95;
            emCfg.flickerStrength = 0.45;
            emCfg.birdDensity = 0.85;
          }),
        );

        const bubbleCard = document.createElement('div');
        bubbleCard.style.marginTop = '6px';
        bubbleCard.style.padding = '6px 8px';
        bubbleCard.style.borderRadius = '6px';
        bubbleCard.style.background = 'rgba(255,255,255,0.035)';
        bubbleCard.style.border = '1px solid rgba(255,255,255,0.08)';
        const bubbleTitle = document.createElement('div');
        bubbleTitle.textContent = 'Simulation Bubble Thresholds';
        bubbleTitle.style.fontSize = '11px';
        bubbleTitle.style.fontWeight = '600';
        bubbleTitle.style.opacity = '0.88';
        bubbleTitle.style.marginBottom = '4px';
        bubbleCard.appendChild(bubbleTitle);

        const mkBubbleSlider = (
          label: string,
          min: number,
          max: number,
          step: number,
          tip: string,
          getV: () => number,
          setV: (v: number) => void,
          fmt: (v: number) => string,
        ) => {
          const row = document.createElement('div');
          row.className = 'dd-row';
          row.style.flexDirection = 'column';
          row.style.alignItems = 'stretch';
          row.style.gap = '2px';
          this.bindTooltip(row, tip);

          const top = document.createElement('div');
          top.style.display = 'flex';
          top.style.justifyContent = 'space-between';
          top.style.fontSize = '11px';
          const lbl = document.createElement('span');
          lbl.textContent = label;
          const valEl = document.createElement('span');
          valEl.style.opacity = '0.78';
          valEl.textContent = fmt(getV());
          top.append(lbl, valEl);

          const slider = document.createElement('input');
          slider.type = 'range';
          slider.min = String(min);
          slider.max = String(max);
          slider.step = String(step);
          slider.value = String(getV());
          slider.addEventListener('input', () => {
            const v = Number(slider.value);
            setV(v);
            valEl.textContent = fmt(getV());
            this.applyChange('environmentMotion', `bubble:${label}`, false);
          });
          this.refreshers.push(() => {
            if (document.activeElement !== slider) {
              const cur = getV();
              slider.value = String(cur);
              valEl.textContent = fmt(cur);
            }
          });
          row.append(top, slider);
          bubbleCard.appendChild(row);
        };

        mkBubbleSlider(
          'Near Radius (m)',
          10, 80, 1,
          'Full-detail animation radius around the camera (every frame).',
          () => bCfg.nearRadiusM,
          (v) => {
            bCfg.nearRadiusM = v;
            if (bCfg.midRadiusM <= v + 1) bCfg.midRadiusM = v + 1;
            if (bCfg.farRadiusM <= bCfg.midRadiusM + 1) bCfg.farRadiusM = bCfg.midRadiusM + 1;
          },
          (v) => `${Math.round(v)} m`,
        );
        mkBubbleSlider(
          'Mid Radius (m)',
          40, 200, 5,
          'Simplified animation and reduced update frequency outer radius.',
          () => bCfg.midRadiusM,
          (v) => {
            bCfg.midRadiusM = Math.max(bCfg.nearRadiusM + 1, v);
            if (bCfg.farRadiusM <= bCfg.midRadiusM + 1) bCfg.farRadiusM = bCfg.midRadiusM + 1;
          },
          (v) => `${Math.round(v)} m`,
        );
        mkBubbleSlider(
          'Far Radius (m)',
          120, 500, 10,
          'Cheap shader/impostor outer radius. Beyond this, simulation goes dormant.',
          () => bCfg.farRadiusM,
          (v) => {
            bCfg.farRadiusM = Math.max(bCfg.midRadiusM + 1, v);
          },
          (v) => `${Math.round(v)} m`,
        );
        mkBubbleSlider(
          'Hysteresis (m)',
          0, 20, 1,
          'Symmetric band around each tier boundary to prevent oscillation.',
          () => bCfg.hysteresisM,
          (v) => { bCfg.hysteresisM = v; },
          (v) => `${Math.round(v)} m`,
        );
        mkBubbleSlider(
          'Near Interval (s)',
          0, 0.1, 0.01,
          'Seconds between scheduled updates in the Near tier (0 = every frame).',
          () => bCfg.nearIntervalSec,
          (v) => { bCfg.nearIntervalSec = v; },
          (v) => (v <= 0.001 ? '0 ms (60Hz+)' : `${Math.round(v * 1000)} ms`),
        );
        mkBubbleSlider(
          'Mid Interval (s)',
          0.01, 0.5, 0.01,
          'Seconds between scheduled updates in the Mid tier (~0.05 s = 20 Hz).',
          () => bCfg.midIntervalSec,
          (v) => { bCfg.midIntervalSec = v; },
          (v) => `${Math.round(v * 1000)} ms`,
        );
        mkBubbleSlider(
          'Far Interval (s)',
          0.05, 1.0, 0.05,
          'Seconds between scheduled updates in the Far tier (~0.25 s = 4 Hz).',
          () => bCfg.farIntervalSec,
          (v) => { bCfg.farIntervalSec = v; },
          (v) => `${Math.round(v * 1000)} ms`,
        );

        const statsEl = document.createElement('div');
        statsEl.className = 'dd-status';
        statsEl.style.marginTop = '6px';
        statsEl.textContent = 'Stats: waiting for active frame…';
        const refreshStats = () => {
          const getter = (window as unknown as {
            __getEnvMotionStats?: () => {
              activeCells: number;
              opaqueTriangles: number;
              steamPuffs: number;
              bubble: { near: number; mid: number; far: number; dormant: number; dueThisFrame: number };
            };
          }).__getEnvMotionStats;
          if (!getter) return;
          const s = getter();
          statsEl.textContent = `Cells: ${s.activeCells} (N:${s.bubble.near} M:${s.bubble.mid} F:${s.bubble.far} D:${s.bubble.dormant}) · Due: ${s.bubble.dueThisFrame} · Tris: ${s.opaqueTriangles} · Steam: ${s.steamPuffs}`;
        };
        const refreshBtn = document.createElement('button');
        refreshBtn.type = 'button';
        refreshBtn.className = 'dd-btn';
        refreshBtn.style.width = '100%';
        refreshBtn.style.marginTop = '4px';
        refreshBtn.textContent = 'Refresh Bubble Stats';
        this.bindTooltip(refreshBtn, 'Reads current Simulation Bubble tier counts, animated triangles, and steam puffs.');
        refreshBtn.addEventListener('click', refreshStats);
        this.refreshers.push(refreshStats);

        controls.prepend(presetRow);
        controls.append(bubbleCard, statsEl, refreshBtn);
        trackedRows.push({ el: presetRow, label: 'calm breezy windy environmental wind preset' });
        trackedRows.push({ el: bubbleCard, label: 'simulation bubble near mid far radius hysteresis interval' });
        trackedRows.push({ el: refreshBtn, label: 'refresh simulation bubble stats cells triangles steam' });
      }

      if (section.hasOverlapButton) {
        const resultEl = document.createElement('div');
        resultEl.className = 'dd-status';
        resultEl.textContent = 'No overlap check run yet.';

        const runBtn = document.createElement('button');
        runBtn.type = 'button';
        runBtn.className = 'dd-btn';
        runBtn.style.width = '100%';
        runBtn.textContent = 'Overlap Check';
        runBtn.addEventListener('click', () => {
          const report = this.callbacks.onRunOverlapCheck();
          resultEl.textContent = `Coplanar: ${report.overlapCount} | Volume: ${report.volumeOverlapCount} (${report.totalTriangles} tris)`;
        });

        controls.append(runBtn, resultEl);
        trackedRows.push({ el: runBtn, label: 'overlap check coplanar volume joinery' });
      }

      if (section.hasPerfAuditButtons) {
        const resultEl = document.createElement('div');
        resultEl.className = 'dd-status';
        resultEl.textContent = 'No audit run yet.';

        const meshAuditBtn = document.createElement('button');
        meshAuditBtn.type = 'button';
        meshAuditBtn.className = 'dd-btn';
        meshAuditBtn.style.width = '100%';
        meshAuditBtn.textContent = 'Audit Scene Meshes';
        const auditOutput = document.createElement('div');
        meshAuditBtn.addEventListener('click', () => {
          const report = this.callbacks.onRunSceneAudit();
          console.log('[SCENE AUDIT]', report);
          console.table(report.prefixGroups);
          console.table(report.topConsumers);
          const warnSummary =
            report.warnings.length > 0
              ? `Warnings (${report.warnings.length}): ${report.warnings[0]}`
              : 'All budgets OK.';
          resultEl.textContent =
            `Meshes: ${report.regularMeshes} reg / ${report.instancedMeshes} inst · Casters: ${report.shadowCasters} · Unidx: ${report.unindexedGeometries} · DPR: ${report.pixelRatio.toFixed(2)} · ${warnSummary}`;
          const prefixRows = report.prefixGroups
            .map(
              (g) =>
                `<tr><td>${g.prefix}</td><td>${g.calls}</td><td>${formatTriangles(g.totalTriangles)}</td><td>${g.indexedCount}/${g.indexedCount + g.unindexedCount}</td></tr>`,
            )
            .join('');
          const passHtml = report.passStats
            ? `<table class="dd-audit-table"><thead><tr><th>Pass</th><th>Calls</th><th>Tris</th></tr></thead><tbody>` +
              `<tr><td>Shadow</td><td>${report.passStats.shadow.calls}</td><td>${formatTriangles(report.passStats.shadow.triangles)}</td></tr>` +
              `<tr><td>Opaque City</td><td>${report.passStats.opaqueCity.calls}</td><td>${formatTriangles(report.passStats.opaqueCity.triangles)}</td></tr>` +
              `<tr><td>Impostors+Ground</td><td>${report.passStats.impostorsAndGround.calls}</td><td>${formatTriangles(report.passStats.impostorsAndGround.triangles)}</td></tr>` +
              `<tr><td>Sky</td><td>${report.passStats.sky.calls}</td><td>${report.passStats.sky.triangles}</td></tr>` +
              `<tr><td>Bloom/Post</td><td>${report.passStats.bloomPost.calls}</td><td>${report.passStats.bloomPost.triangles}</td></tr>` +
              `</tbody></table>`
            : '';
          const diagHtml =
            `<div class="dd-status">Programs: ${report.programs} · DoubleSide: ${report.doubleSideMaterials} · Instances: ${report.activeInstances} active / ${report.capacityInstances} capacity</div>`;
          auditOutput.innerHTML =
            diagHtml +
            passHtml +
            `<table class="dd-audit-table"><thead><tr><th>Prefix</th><th>Calls</th><th>Tris</th><th>Idx</th></tr></thead><tbody>${prefixRows}</tbody></table>`;
        });

        const renderInventoryBtn = document.createElement('button');
        renderInventoryBtn.type = 'button';
        renderInventoryBtn.className = 'dd-btn';
        renderInventoryBtn.style.width = '100%';
        renderInventoryBtn.style.marginTop = '4px';
        renderInventoryBtn.textContent = 'Export Live Render Inventory';
        const renderInventoryStatus = document.createElement('div');
        renderInventoryStatus.className = 'dd-status';
        renderInventoryStatus.textContent = 'Captures current draw pools, shader programs, and a forced shadow-map refresh.';
        renderInventoryBtn.addEventListener('click', async () => {
          renderInventoryBtn.disabled = true;
          renderInventoryBtn.textContent = 'Capturing live scene...';
          try {
            const inventory = await this.callbacks.onCaptureRenderInventory();
            const blob = new Blob([JSON.stringify(inventory, null, 2)], { type: 'application/json' });
            const url = URL.createObjectURL(blob);
            const anchor = document.createElement('a');
            anchor.href = url;
            anchor.download = `live-render-inventory-${inventory.generatedAt.replace(/[:.]/g, '-')}.json`;
            anchor.click();
            window.setTimeout(() => URL.revokeObjectURL(url), 1000);
            renderInventoryStatus.textContent =
              `Saved ${inventory.normalFrame.main.calls} normal / ${inventory.shadowRebakeFrame.main.calls} rebake main calls · ` +
              `${inventory.shadowRebakeFrame.shadow.calls} estimated shadow calls · ` +
              `${inventory.shadowRebakeFrame.programCount} programs`;
          } catch (error) {
            renderInventoryStatus.textContent = `Render inventory failed: ${error instanceof Error ? error.message : String(error)}`;
          } finally {
            renderInventoryBtn.disabled = false;
            renderInventoryBtn.textContent = 'Export Live Render Inventory';
          }
        });

        const fpsAuditWrap = document.createElement('div');
        const fpsAuditBtn = document.createElement('button');
        fpsAuditBtn.type = 'button';
        fpsAuditBtn.className = 'dd-btn dd-btn-primary';
        fpsAuditBtn.style.width = '100%';
        fpsAuditBtn.textContent = 'Run FPS Audit';
        fpsAuditBtn.addEventListener('click', async () => {
          fpsAuditBtn.disabled = true;
          auditOutput.textContent = 'Starting FPS isolation benchmark...';
          try {
            const report = await this.callbacks.onRunFpsAudit((label, idx, total) => {
              fpsAuditBtn.textContent = `${label} (${idx}/${total})`;
            });
            const rowsHtml = report.results
              .map(
                (r) =>
                  `<tr><td>${r.feature}</td><td>${r.deltaMs >= 0 ? '+' : ''}${r.deltaMs.toFixed(2)}</td><td>${r.deltaFps >= 0 ? '+' : ''}${r.deltaFps}</td><td>${r.deltaCalls >= 0 ? '+' : ''}${r.deltaCalls}</td><td>${r.stallMs.toFixed(0)}</td></tr>`,
              )
              .join('');
            const sweepMs = this.callbacks.getTelemetry().horizonShadowSweepMs;
            const sweepLabel = sweepMs === undefined ? '' : ` · Last horizon sweep ${sweepMs.toFixed(2)}ms`;
            auditOutput.innerHTML =
              `<div class="dd-status">Baseline: ${report.baseline.fps} FPS (${report.baseline.avgMs}ms, ${report.baseline.calls} calls, stall ${report.baseline.stallMs}ms)${sweepLabel}</div>` +
              this.formatSkyTimings(this.callbacks.getTelemetry()) +
              `<table class="dd-audit-table"><thead><tr><th>Feature</th><th>Δms</th><th>ΔFPS</th><th>ΔCalls</th><th>Stall</th></tr></thead><tbody>${rowsHtml}</tbody></table>`;
          } finally {
            fpsAuditBtn.disabled = false;
            fpsAuditBtn.textContent = 'Run FPS Audit';
            this.refreshTelemetry();
          }
        });

        const flybyAuditBtn = document.createElement('button');
        flybyAuditBtn.type = 'button';
        flybyAuditBtn.className = 'dd-btn';
        flybyAuditBtn.style.width = '100%';
        flybyAuditBtn.textContent = 'Flyby Spike Audit';
        const flybyAuditOutput = document.createElement('div');
        flybyAuditBtn.addEventListener('click', async () => {
          flybyAuditBtn.disabled = true;
          flybyAuditBtn.textContent = 'Recording flyby...';
          flybyAuditOutput.textContent = 'Measuring Act I–IV frame spikes...';
          try {
            const report = await this.callbacks.onRunFlybyAudit();
            const actRows = Object.entries(report.acts)
              .map(
                ([act, a]) =>
                  `<tr><td>${act}</td><td>${a.avgMs.toFixed(2)}</td><td>${a.p99Ms.toFixed(2)}</td><td>${a.maxMs.toFixed(1)}</td></tr>`,
              )
              .join('');
            const spikeRows = report.spikes
              .slice(0, 6)
              .map(
                (s) =>
                  `<tr><td>${s.act.split(' ')[0]}</td><td>${s.dtMs.toFixed(1)}</td><td>${s.culprit}</td><td>${s.programsDelta > 0 ? `+${s.programsDelta}` : '0'}</td></tr>`,
              )
              .join('');
            const spikeTable = report.spikes.length > 0
              ? `<div class="dd-status" style="margin-top:6px;">Worst Spikes (&gt;16.7ms): ${report.spikeCount} total</div>` +
                `<table class="dd-audit-table"><thead><tr><th>Act</th><th>dt ms</th><th>Culprit</th><th>ΔProg</th></tr></thead><tbody>${spikeRows}</tbody></table>`
              : `<div class="dd-status" style="margin-top:6px;">Spikes (&gt;16.7ms): 0</div>`;
            flybyAuditOutput.innerHTML =
              `<div class="dd-status">Flyby: ${report.fps} FPS (${report.avgMs.toFixed(2)}ms) · p99 ${report.p99Ms.toFixed(2)}ms · max ${report.maxMs.toFixed(1)}ms · stall ${report.stallMs.toFixed(1)}ms</div>` +
              `<table class="dd-audit-table"><thead><tr><th>Act</th><th>Avg ms</th><th>p99</th><th>Max</th></tr></thead><tbody>${actRows}</tbody></table>` +
              spikeTable;
          } finally {
            flybyAuditBtn.disabled = false;
            flybyAuditBtn.textContent = 'Flyby Spike Audit';
          }
        });

        const benchBtn = document.createElement('button');
        benchBtn.type = 'button';
        benchBtn.className = 'dd-btn dd-btn-primary';
        benchBtn.style.width = '100%';
        benchBtn.style.marginTop = '4px';
        benchBtn.textContent = 'Run 400 km/h On-Rails Audit';
        const benchLegacyBtn = document.createElement('button');
        benchLegacyBtn.type = 'button';
        benchLegacyBtn.className = 'dd-btn';
        benchLegacyBtn.style.width = '100%';
        benchLegacyBtn.style.marginTop = '4px';
        benchLegacyBtn.textContent = 'Run 200 km/h Audit';
        const benchCopyBtn = document.createElement('button');
        benchCopyBtn.type = 'button';
        benchCopyBtn.className = 'dd-btn';
        benchCopyBtn.style.width = '100%';
        benchCopyBtn.style.marginTop = '4px';
        benchCopyBtn.textContent = 'Copy Audit Report';
        const benchOut = document.createElement('div');
        benchOut.className = 'dd-status';
        benchOut.style.fontSize = '10px';
        benchOut.textContent = '400 km/h bench: idle.';
        const benchTableOut = document.createElement('div');
        benchBtn.addEventListener('click', async () => {
          benchBtn.disabled = true;
          benchBtn.textContent = 'Running 24 crossings...';
          benchTableOut.textContent = '';
          try {
            const rep = await this.callbacks.onRun400KmhBench?.();
            if (rep) {
              benchOut.textContent =
                `${rep.avgFps.toFixed(0)} FPS | 1% low ${rep.onePctLowFps.toFixed(0)} | p99 ${rep.p99FrameMs.toFixed(2)}ms | worst ${rep.worstFrameMs.toFixed(1)}ms | >95ms: ${rep.framesOver95Ms} | ${rep.avgSpeedKmh.toFixed(0)} km/h | ${rep.averageDistanceM.toFixed(0)}m | missed ahead:${rep.missedAheadChunks}`;
              const rows = rep.offsetBreakdown
                .map(
                  (b) =>
                    `<tr><td>${b.offsetLabel}</td><td>${b.avgRafMs.toFixed(2)}</td><td>${b.maxRafMs.toFixed(1)}</td><td>${b.avgJoltStreamMs.toFixed(2)}</td><td>${b.avgBatcherMs.toFixed(2)}</td><td>${b.shadowRebakes}</td></tr>`,
                )
                .join('');
              benchTableOut.innerHTML =
                `<table class="dd-audit-table"><thead><tr><th>Off</th><th>Avg</th><th>Max</th><th>Jolt</th><th>Bat</th><th>Shd</th></tr></thead><tbody>${rows}</tbody></table>`;
            } else {
              benchOut.textContent = 'Benchmark aborted or cancelled.';
            }
          } finally {
            benchBtn.disabled = false;
            benchBtn.textContent = 'Run 400 km/h On-Rails Audit';
          }
        });
        benchLegacyBtn.addEventListener('click', async () => {
          benchLegacyBtn.disabled = true;
          benchLegacyBtn.textContent = 'Running 12 crossings...';
          try {
            const rep = await this.callbacks.onRun200KmhBench?.();
            benchOut.textContent = rep
              ? `${rep.avgFps.toFixed(0)} FPS | 1% low ${rep.onePctLowFps.toFixed(0)} | p99 ${rep.p99FrameMs.toFixed(2)}ms | ${rep.averageDistanceM.toFixed(0)}m`
              : 'Benchmark aborted or cancelled.';
          } finally {
            benchLegacyBtn.disabled = false;
            benchLegacyBtn.textContent = 'Run 200 km/h Audit';
          }
        });
        benchCopyBtn.addEventListener('click', async () => {
          const rep = this.callbacks.onGetLastBenchReport?.();
          if (!rep) {
            benchOut.textContent = 'No benchmark report yet.';
            return;
          }
          const json = JSON.stringify(rep, null, 2);
          try {
            await navigator.clipboard.writeText(json);
            benchOut.textContent = `Copied ${Math.round(rep.speedTargetKmh)} km/h report JSON!`;
          } catch {
            console.log('[INTERSECTION BENCH REPORT]', json);
            benchOut.textContent = 'Logged report JSON to console.';
          }
        });

        const impAuditBtn = document.createElement('button');
        impAuditBtn.type = 'button';
        impAuditBtn.className = 'dd-btn dd-btn-primary';
        impAuditBtn.style.width = '100%';
        impAuditBtn.style.marginTop = '6px';
        impAuditBtn.textContent = 'Run Impostor Pop Audit';
        const impAuditOut = document.createElement('div');
        impAuditOut.className = 'dd-status';
        impAuditOut.style.fontSize = '10px';
        impAuditOut.textContent = 'Impostor audit: idle.';
        const propAuditBtn = document.createElement('button');
        propAuditBtn.type = 'button';
        propAuditBtn.className = 'dd-btn';
        propAuditBtn.style.width = '100%';
        propAuditBtn.style.marginTop = '6px';
        propAuditBtn.textContent = 'Audit Prop Visibility & Fade';
        const propAuditOut = document.createElement('div');
        propAuditOut.className = 'dd-status';
        propAuditOut.style.fontSize = '10px';
        propAuditOut.textContent = 'Prop transition audit: idle.';
        propAuditBtn.addEventListener('click', () => {
          propAuditBtn.disabled = true;
          try {
            const report = this.callbacks.onRunPropTransitionAudit?.();
            if (!report) {
              propAuditOut.textContent = 'Prop transition audit is unavailable.';
              return;
            }
            const payload = JSON.stringify(report, null, 2);
            propAuditOut.textContent = [
              `Pools: ${report.visiblePools}/${report.totalPools} visible · hidden populated: ${report.hiddenPopulatedPools}`,
              `Fade: ${report.fadeNearM}–${report.fadeFarM}m · brightness floor ${report.fadeBrightnessFloor.toFixed(2)}`,
              `Missing distance fade: ${report.missingFadePools.length ? report.missingFadePools.join(', ') : 'none'}`,
            ].join('\n');
            propAuditOut.style.whiteSpace = 'pre-wrap';
            const blob = new Blob([payload], { type: 'application/json' });
            const url = URL.createObjectURL(blob);
            const anchor = document.createElement('a');
            anchor.href = url;
            anchor.download = `prop-transition-audit-${report.generatedAt.replace(/[:.]/g, '-')}.json`;
            anchor.click();
            window.setTimeout(() => URL.revokeObjectURL(url), 1000);
          } finally {
            propAuditBtn.disabled = false;
          }
        });
        const impDownloads = document.createElement('div');
        impDownloads.style.display = 'none';
        impDownloads.style.gap = '4px';
        impDownloads.style.flexWrap = 'wrap';
        impDownloads.style.marginTop = '4px';
        const makeDlBtn = (label: string, filename: string, getHref: () => string | null) => {
          const b = document.createElement('button');
          b.type = 'button';
          b.className = 'dd-btn';
          b.style.flex = '1 1 30%';
          b.textContent = label;
          b.addEventListener('click', () => {
            const href = getHref();
            if (!href) return;
            const a = document.createElement('a');
            a.href = href;
            a.download = filename;
            a.click();
          });
          return b;
        };
        let lastImpResult: ImpostorAuditResult | null = null;
        const impCopyBtn = document.createElement('button');
        impCopyBtn.type = 'button';
        impCopyBtn.className = 'dd-btn';
        impCopyBtn.style.flex = '1 1 30%';
        impCopyBtn.textContent = 'Copy JSON';
        impCopyBtn.addEventListener('click', async () => {
          if (!lastImpResult) return;
          const payload = JSON.stringify({
            gates: evaluateImpostorAuditGates(lastImpResult.report),
            report: lastImpResult.report,
          }, null, 2);
          try {
            await navigator.clipboard.writeText(payload);
            impCopyBtn.textContent = 'Copied!';
            setTimeout(() => { impCopyBtn.textContent = 'Copy JSON'; }, 1400);
          } catch {
            console.log('[IMPOSTOR AUDIT REPORT]', payload);
            impCopyBtn.textContent = 'Logged';
            setTimeout(() => { impCopyBtn.textContent = 'Copy JSON'; }, 1400);
          }
        });
        impDownloads.append(
          makeDlBtn('Archetypes PNG', 'impostor-archetype-montage.png', () => lastImpResult?.archetypeMontageDataUrl ?? null),
          makeDlBtn('Approach PNG', 'impostor-approach-strip.png', () => lastImpResult?.approachStripDataUrl ?? null),
          makeDlBtn('ToD PNG', 'impostor-time-of-day-montage.png', () => lastImpResult?.timeOfDayMontageDataUrl ?? null),
          makeDlBtn('Filmstrip PNG', 'impostor-handoff-filmstrip.png', () => lastImpResult?.handoffFilmstripDataUrl ?? null),
          makeDlBtn('Report JSON', 'impostor-audit-report.json', () =>
            lastImpResult ? `data:application/json;charset=utf-8,${encodeURIComponent(JSON.stringify(lastImpResult.report, null, 2))}` : null),
          impCopyBtn,
        );
        impAuditBtn.addEventListener('click', async () => {
          impAuditBtn.disabled = true;
          impAuditBtn.textContent = 'Running Impostor Pop Audit...';
          impAuditOut.textContent = 'Capturing isolated archetypes & live approach...';
          try {
            const res = await this.callbacks.onRunImpostorAudit?.();
            if (res) {
              lastImpResult = res;
              impDownloads.style.display = 'flex';
              const gates = evaluateImpostorAuditGates(res.report);
              const banner = gates.pass
                ? '[PASS — ALL 4 GATE GROUPS GREEN]'
                : `[FAIL — ${gates.failedCount}/4 GATE GROUPS FAILED]`;
              const g = gates.groups;
              const fmt = (grp: { name: string; pass: boolean; summary: string }) =>
                `${grp.pass ? 'PASS' : 'FAIL'} ${grp.name}: ${grp.summary}`;
              impAuditOut.style.whiteSpace = 'pre-wrap';
              impAuditOut.textContent = [
                banner,
                fmt(g.skyline),
                fmt(g.handoff),
                fmt(g.visualParity),
                fmt(g.perf),
              ].join('\n');
            } else {
              impAuditOut.textContent = 'Impostor audit failed or cancelled.';
            }
          } finally {
            impAuditBtn.disabled = false;
            impAuditBtn.textContent = 'Run Impostor Pop Audit';
          }
        });

        fpsAuditWrap.append(fpsAuditBtn, auditOutput);
        const inspectorRow = document.createElement('div');
        inspectorRow.className = 'dd-footer-row';
        inspectorRow.style.marginBottom = '6px';
        const inspectorBtn = document.createElement('button');
        inspectorBtn.type = 'button';
        inspectorBtn.className = 'dd-btn';
        inspectorBtn.style.flex = '1';
        const syncInspectorBtn = () => {
          const active = this.callbacks.getInspectorMode?.() ?? false;
          inspectorBtn.textContent = active ? 'Exit Inspector / Frustum View [O]' : 'Inspector / Frustum View [O]';
          inspectorBtn.className = active ? 'dd-btn dd-btn-success' : 'dd-btn dd-btn-primary';
        };
        inspectorBtn.addEventListener('click', () => {
          this.callbacks.onToggleInspectorMode?.();
          syncInspectorBtn();
        });
        this.bindTooltip(inspectorBtn, 'Detaches a no-clip observer camera while keeping ALL culling, LOD fades, streaming, shadows, and shader distances locked to the gameplay camera. Renders the game camera marker and visibility cone.');
        const resetInspectorBtn = document.createElement('button');
        resetInspectorBtn.type = 'button';
        resetInspectorBtn.className = 'dd-btn';
        resetInspectorBtn.textContent = 'Reset Inspector Pose';
        resetInspectorBtn.addEventListener('click', () => {
          this.callbacks.onResetInspectorPose?.();
        });
        this.bindTooltip(resetInspectorBtn, 'Repositions the detached Inspector observer camera cleanly behind the active gameplay camera.');
        inspectorRow.append(inspectorBtn, resetInspectorBtn);
        syncInspectorBtn();
        this.refreshers.push(syncInspectorBtn);

        this.bindTooltip(meshAuditBtn, 'Counts active meshes, geometries, textures, shadow casters, and draw-call budget breakdown.');
        this.bindTooltip(renderInventoryBtn, 'Captures a detailed JSON breakdown of normal-frame vs. shadow-rebake draw calls and subsystems.');
        this.bindTooltip(fpsAuditBtn, 'Temporarily toggles individual rendering features to measure each feature’s Δms, ΔFPS, and ΔCalls cost.');
        this.bindTooltip(flybyAuditBtn, 'Runs the 4-act cinematic flyby and records per-act average, p99, max frame times, and shader program deltas.');
        this.bindTooltip(benchBtn, 'Runs the deterministic 24-crossing 400 km/h on-rails benchmark across Jolt, streaming, shadows, and rendering.');
        this.bindTooltip(benchLegacyBtn, 'Runs a shorter 12-crossing 200 km/h on-rails streaming and frame-pacing benchmark.');
        this.bindTooltip(benchCopyBtn, 'Copies the most recent intersection benchmark JSON report to the clipboard.');
        this.bindTooltip(impAuditBtn, 'Captures isolated telephoto archetype comparisons, ToD montages, and handoff filmstrips against NVIDIA FLIP gates.');
        this.bindTooltip(propAuditBtn, 'Inspects every street-prop InstancedMesh pool for visibility and distance-fade shader configuration.');

        controls.append(inspectorRow, meshAuditBtn, resultEl, auditOutput, renderInventoryBtn, renderInventoryStatus, fpsAuditWrap, flybyAuditBtn, flybyAuditOutput, benchBtn, benchLegacyBtn, benchCopyBtn, benchOut, benchTableOut, impAuditBtn, impAuditOut, propAuditBtn, propAuditOut, impDownloads);
        trackedRows.push({ el: meshAuditBtn, label: 'audit scene meshes fps benchmark profiling flyby spike 400 kmh impostor pop' });
      }

      card.appendChild(controls);
      body.appendChild(card);
      this.sectionCards.push({ card, chevron, persistKey, title: section.title, rows: trackedRows });
    }

    this.root.appendChild(body);

    // Sticky Footer with Dump JSON, Download, Rebuild & Reset
    const footer = document.createElement('div');
    footer.className = 'dd-footer';

    const status = document.createElement('div');
    status.className = 'dd-status';
    this.statusEl = status;

    const row1 = document.createElement('div');
    row1.className = 'dd-footer-row';

    const dumpBtn = document.createElement('button');
    dumpBtn.type = 'button';
    dumpBtn.className = 'dd-btn dd-btn-primary';
    dumpBtn.style.flex = '1';
    dumpBtn.textContent = 'Dump JSON';
    this.bindTooltip(dumpBtn, 'Serializes the complete CITY_CONFIG JSON to the clipboard and console for sharing or saving presets.');
    dumpBtn.addEventListener('click', async () => {
      const json = serializeCityConfig();
      console.log('[CITY_CONFIG DUMP]', json);
      try {
        await navigator.clipboard.writeText(json);
        dumpBtn.classList.add('dd-btn-success');
        dumpBtn.textContent = 'Copied JSON!';
        status.textContent = 'Copied formatted CITY_CONFIG to clipboard.';
      } catch {
        status.textContent = 'Logged JSON to console.';
      }
      window.setTimeout(() => {
        dumpBtn.classList.remove('dd-btn-success');
        dumpBtn.textContent = 'Dump JSON';
    this.bindTooltip(dumpBtn, 'Serializes the complete CITY_CONFIG JSON to the clipboard and console for sharing or saving presets.');
      }, 1800);
    });

    const loadBtn = document.createElement('button');
    loadBtn.type = 'button';
    loadBtn.className = 'dd-btn';
    loadBtn.textContent = 'Load JSON';
    this.bindTooltip(loadBtn, 'Imports a saved CITY_CONFIG JSON file (Shift+click to paste JSON text) and syncs all controls.');

    const fileInput = document.createElement('input');
    fileInput.type = 'file';
    fileInput.accept = '.json,application/json';
    fileInput.style.display = 'none';

    const applyJsonText = (raw: string) => {
      const result = loadCityConfigFromJson(raw);
      if (result.ok) {
        for (const refresh of this.refreshers) refresh();
        this.callbacks.onLiveUpdate('lighting', 'load-json');
        status.textContent = 'Loaded CITY_CONFIG JSON.';
      } else {
        status.textContent = `Load error: ${result.error}`;
      }
    };

    fileInput.addEventListener('change', async () => {
      const file = fileInput.files?.[0];
      if (!file) return;
      applyJsonText(await file.text());
      fileInput.value = '';
    });

    loadBtn.addEventListener('click', (e) => {
      if (e.shiftKey) {
        const pasted = window.prompt('Paste dumped CITY_CONFIG JSON:');
        if (pasted) applyJsonText(pasted);
        return;
      }
      fileInput.click();
    });

    const downloadBtn = document.createElement('button');
    downloadBtn.type = 'button';
    downloadBtn.className = 'dd-btn';
    downloadBtn.textContent = 'Download';
    this.bindTooltip(downloadBtn, 'Downloads the current CITY_CONFIG as city-config.json.');
    downloadBtn.addEventListener('click', () => {
      const blob = new Blob([serializeCityConfig()], { type: 'application/json' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = 'city-config.json';
      a.click();
      URL.revokeObjectURL(url);
    });

    row1.append(dumpBtn, loadBtn, downloadBtn, fileInput);

    const row2 = document.createElement('div');
    row2.className = 'dd-footer-row';

    const rebuildBtn = document.createElement('button');
    rebuildBtn.type = 'button';
    rebuildBtn.className = 'dd-btn';
    rebuildBtn.style.flex = '1';
    rebuildBtn.textContent = 'Rebuild City';
    this.bindTooltip(rebuildBtn, 'Forces a full regeneration of all streamed city chunks around the gameplay camera.');
    rebuildBtn.addEventListener('click', () => this.runTimedRebuild());

    const resetBtn = document.createElement('button');
    resetBtn.type = 'button';
    resetBtn.className = 'dd-btn';
    resetBtn.textContent = 'Reset';
    this.bindTooltip(resetBtn, 'Resets CITY_CONFIG to factory defaults, clears persisted localStorage overrides, and rebuilds the city.');
    resetBtn.addEventListener('click', () => {
      resetCityConfig();
      clearPersistedConfig();
      for (const refresh of this.refreshers) refresh();
      this.callbacks.onLiveUpdate('crowns', '*');
      this.runTimedRebuild();
    });

    row2.append(rebuildBtn, resetBtn);
    footer.append(row1, row2, status);
    this.root.appendChild(footer);
  }
}
