export const SHADOW_HALF_EXTENT = 95;
export const MAX_SHADOW_FADE_END = SHADOW_HALF_EXTENT - 5;

export type CloudMode = 'none' | 'light-high' | 'thick-fluffy' | 'dark-stormy';

export interface CityRuntimeConfig {
  crowns: {
    enabled: boolean;
    spireMinFloors: number;
    spireProbability: number;
    spireMinHeight: number;
    spireMaxHeight: number;
    zigguratProbability: number;
    crownUplighting: number;
    faaBeaconsEnabled: boolean;
  };
  interiors: {
    enabled: boolean;
    roomDepth: number;
    litRatioUpper: number;
    litRatioStorefront: number;
    blindClosedRatio: number;
    fresnelReflection: number;
    litWindowBrightness: number;
    windowEmissiveScale: number;
    unlitWindowBrightness: number;
    glassReflection: number;
    colorTempVariation: boolean;
    officeFloorBanding: boolean;
    windowRecessDepth: number;
    mullionBevelStrength: number;
    blindParallaxOffset: number;
    mullionShadowStrength: number;
  };
  fogSync: {
    enabled: boolean;
    fogColor: string;
    fogNear: number;
    fogFar: number;
  };
  lighting: {
    enabled: boolean;
    timeOfDay: number;
    autoCycleSpeed: number;
    sunColor: string;
    sunIntensity: number;
    sunAzimuth: number;
    sunElevation: number;
    hemiIntensity: number;
    hemiSkyColor: string;
    hemiGroundColor: string;
    ambientIntensity: number;
    ambientColor: string;
    upperFacadeBrightness: number;
    envMapIntensity: number;
    exposure: number;
    shadowsEnabled: boolean;
    shadowAutoUpdate: boolean;
    shadowFadeStart: number;
    shadowFadeEnd: number;
    pixelRatioCap: number;
  };
  materials: {
    proceduralTextures: boolean;
    bumpScale: number;
    bakedVertexAO: boolean;
    groundGrimeHeight: number;
    groundGrimeDarkness: number;
  };
  streetscape: {
    enabled: boolean;
    sidewalkHeight: number;
    streetlampSpacing: number;
    lightPoolsEnabled: boolean;
    lightPoolIntensity: number;
    analyticNightLighting: boolean;
    streetLightIntensity: number;
    avenueGlowIntensity: number;
    storefrontSpillIntensity: number;
    volumetricCones: boolean;
    volumetricConeOpacity: number;
    awningCoverage: number;
    treesEnabled: boolean;
    parkedCarsEnabled: boolean;
    carsPerBlock: number;
    taxiRatio: number;
    headlightIntensity: number;
    tireTrackContrast: number;
    markingWear: number;
  };
  skyDome: {
    enabled: boolean;
    zenithColor: string;
    horizonColor: string;
    cloudMode: CloudMode;
    cirrusCoverage: number;
    cirrusSpeed: number;
    cloudCoverage: number;
    cloudDensity: number;
    cloudErosion: number;
    cloudBase: number;
    cloudThickness: number;
    windSpeed: number;
    stormAbsorption: number;
    sheetLightning: boolean;
    lightningFrequency: number;
    sunOverride: boolean;
    sunElevation: number;
    sunAzimuth: number;
    turbidity: number;
    mieScale: number;
    moonPhase: number;
    starIntensity: number;
    cityGlowIntensity: number;
    lensFlareEnabled: boolean;
    lensFlareIntensity: number;
    directionalFog: boolean;
    cloudShadowStrength: number;
    cloudSliceDivisor: '8' | '16' | '32';
  };
  bloom: {
    enabled: boolean;
    strength: number;
    threshold: number;
    radius: number;
  };
  ultraRealism: {
    normalMaps: boolean;
    asphaltWetness: number;
    glassWarping: number;
    carContactShadows: boolean;
  };
  diagnostics: {
    unifiedCorners: boolean;
    seamCalibrationMode: boolean;
  };
  flyby: {
    durationSeconds: number;
    startAltitude: number;
    streetAltitude: number;
    bankIntensity: number;
    aspectPreset: 'reels-9-16' | 'landscape-16-9';
    reelsWidth: number;
    reelsHeight: number;
    reelsFov: number;
    recordFps: number;
    videoBitrateMbps: number;
  };
  streaming: {
    lockLoadRadiusToFog: boolean;
    chunkLoadRadius: number;
    streetDetailRadius: number;
    outerDetailRadius: number;
    outerDetailPadding: number;
    frustumCullChunks: boolean;
    ditherFadeEnabled: boolean;
    chunkShellDitherEnabled: boolean;
    chunkFadeDuration: number;
    deterministicWindowHash: boolean;
    shaderWindowTrim: boolean;
    analyticalMasonryRelief: boolean;
    vertexGeoMorphEnabled: boolean;
    detailFadeNear: number;
    detailFadeFar: number;
    smoothDetailDither: boolean;
  };
  horizon: {
    horizonImpostorsEnabled: boolean;
    infiniteGroundEnabled: boolean;
    impostorShaderDetail: boolean;
    impostorEarlyZOrder: boolean;
    impostorFogEnabled: boolean;
    horizonRadius: number;
    impostorInwardEpsilon: number;
    impostorLightScale: number;
    impostorGlassFresnel: number;
    impostorGlassSpecular: number;
    impostorBevelStrength: number;
    impostorVertexAoIntensity: number;
    openGlassArea: number;
    envAmbientLiftColor: string;
    envAmbientLiftIntensity: number;
    shadowHeightMapEnabled: boolean;
    shadowHeightResolution: '256' | '512';
    shadowHeightSoftness: number;
    shadowHeightStrength: number;
    shadowHeightHandoff: boolean;
    shaderRooftopsEnabled: boolean;
    parapetShadowStrength: number;
    roofEquipmentEnabled: boolean;
    crownUplightIntensity: number;
    floorBandWeight: number;
    nightPodiumBounce: number;
    farBloomAttenuation: number;
    shaderLodDistance: number;
    fogDensity: number;
    heightFogFalloff: number;
    maxMidFogOpacity: number;
  };
}

export type CityConfigSection = keyof CityRuntimeConfig;

export function createDefaultCityConfig(): CityRuntimeConfig {
  return {
    crowns: {
      enabled: true,
      spireMinFloors: 28,
      spireProbability: 0.15,
      spireMinHeight: 8,
      spireMaxHeight: 22,
      zigguratProbability: 0.15,
      crownUplighting: 1.1,
      faaBeaconsEnabled: false,
    },
    interiors: {
      enabled: true,
      roomDepth: 1.6,
      litRatioUpper: 0.35,
      litRatioStorefront: 0.9,
      blindClosedRatio: 0.2,
      fresnelReflection: 0.45,
      litWindowBrightness: 0.75,
      windowEmissiveScale: 1,
      unlitWindowBrightness: 0.04,
      glassReflection: 0.45,
      colorTempVariation: true,
      officeFloorBanding: true,
      windowRecessDepth: 0.18,
      mullionBevelStrength: 1.0,
      blindParallaxOffset: 0.14,
      mullionShadowStrength: 0.45,
    },
    fogSync: {
      enabled: true,
      fogColor: '#87b8de',
      fogNear: 75,
      fogFar: 280,
    },
    lighting: {
      enabled: true,
      timeOfDay: 10.5,
      autoCycleSpeed: 0,
      sunColor: '#fff2dc',
      sunIntensity: 2.5,
      sunAzimuth: 35,
      sunElevation: 32,
      hemiIntensity: 0.8,
      hemiSkyColor: '#87b8de',
      hemiGroundColor: '#2b2927',
      ambientIntensity: 0.05,
      ambientColor: '#ffffff',
      upperFacadeBrightness: 0.95,
      envMapIntensity: 0.85,
      exposure: 1.05,
      shadowsEnabled: true,
      shadowAutoUpdate: false,
      shadowFadeStart: 60,
      shadowFadeEnd: 90,
      pixelRatioCap: 1.5,
    },
    materials: {
      proceduralTextures: true,
      bumpScale: 0.03,
      bakedVertexAO: true,
      groundGrimeHeight: 3.5,
      groundGrimeDarkness: 0.55,
    },
    streetscape: {
      enabled: true,
      sidewalkHeight: 0.15,
      streetlampSpacing: 20,
      lightPoolsEnabled: false,
      lightPoolIntensity: 0.55,
      analyticNightLighting: true,
      streetLightIntensity: 0.95,
      avenueGlowIntensity: 1.5,
      storefrontSpillIntensity: 1.15,
      volumetricCones: true,
      volumetricConeOpacity: 0.14,
      awningCoverage: 0.55,
      treesEnabled: true,
      parkedCarsEnabled: true,
      carsPerBlock: 4,
      taxiRatio: 0.35,
      headlightIntensity: 1.15,
      tireTrackContrast: 0.55,
      markingWear: 0.25,
    },
    skyDome: {
      enabled: true,
      zenithColor: '#4a7fb5',
      horizonColor: '#87b8de',
      cloudMode: 'light-high',
      cirrusCoverage: 0.31,
      cirrusSpeed: 12,
      cloudCoverage: 0,
      cloudDensity: 0.72,
      cloudErosion: 0.48,
      cloudBase: 2600,
      cloudThickness: 2200,
      windSpeed: 18,
      stormAbsorption: 1,
      sheetLightning: false,
      lightningFrequency: 3,
      sunOverride: false,
      sunElevation: 32,
      sunAzimuth: 35,
      turbidity: 2.1,
      mieScale: 1,
      moonPhase: 0.57,
      starIntensity: 0.7,
      cityGlowIntensity: 0.7,
      lensFlareEnabled: true,
      lensFlareIntensity: 0.42,
      directionalFog: true,
      cloudShadowStrength: 0.49,
      cloudSliceDivisor: '16',
    },
    bloom: {
      enabled: true,
      strength: 0.35,
      threshold: 0.88,
      radius: 0.55,
    },
    ultraRealism: {
      normalMaps: true,
      asphaltWetness: 0.45,
      glassWarping: 0.012,
      carContactShadows: true,
    },
    diagnostics: {
      unifiedCorners: true,
      seamCalibrationMode: false,
    },
    flyby: {
      durationSeconds: 28,
      startAltitude: 140,
      streetAltitude: 2.6,
      bankIntensity: 0.5,
      aspectPreset: 'reels-9-16',
      reelsWidth: 1080,
      reelsHeight: 1920,
      reelsFov: 68,
      recordFps: 60,
      videoBitrateMbps: 16,
    },
    streaming: {
      lockLoadRadiusToFog: true,
      chunkLoadRadius: 320,
      streetDetailRadius: 120,
      outerDetailRadius: 175,
      outerDetailPadding: 60,
      frustumCullChunks: true,
      ditherFadeEnabled: true,
      chunkShellDitherEnabled: true,
      chunkFadeDuration: 2.0,
      deterministicWindowHash: true,
      shaderWindowTrim: true,
      analyticalMasonryRelief: true,
      vertexGeoMorphEnabled: true,
      detailFadeNear: 110,
      detailFadeFar: 175,
      smoothDetailDither: true,
    },
    horizon: {
      horizonImpostorsEnabled: true,
      infiniteGroundEnabled: true,
      impostorShaderDetail: true,
      impostorEarlyZOrder: true,
      impostorFogEnabled: true,
      horizonRadius: 2000,
      impostorInwardEpsilon: 0.08,
      impostorLightScale: 1.0,
      impostorGlassFresnel: 1.0,
      impostorGlassSpecular: 0.35,
      impostorBevelStrength: 0.45,
      impostorVertexAoIntensity: 1.0,
      openGlassArea: 0.55,
      envAmbientLiftColor: '#c4a682',
      envAmbientLiftIntensity: 0.18,
      shadowHeightMapEnabled: true,
      shadowHeightResolution: '256',
      shadowHeightSoftness: 5,
      shadowHeightStrength: 0.72,
      shadowHeightHandoff: true,
      shaderRooftopsEnabled: true,
      parapetShadowStrength: 0.65,
      roofEquipmentEnabled: true,
      crownUplightIntensity: 1,
      floorBandWeight: 1,
      nightPodiumBounce: 0.36,
      farBloomAttenuation: 0.35,
      shaderLodDistance: 800,
      fogDensity: 0.0018,
      heightFogFalloff: 0.65,
      maxMidFogOpacity: 0.82,
    },
  };
}

export type MoodPresetId = 'crisp-morning' | 'golden-hour' | 'dusk-night' | 'overcast-rainy';

export interface MoodPreset {
  id: MoodPresetId;
  label: string;
  requiresRebuild: boolean;
  apply: (cfg: CityRuntimeConfig) => void;
}

export const NIGHT_PRESET = {
  crowns: {
    crownUplighting: 1.1,
    faaBeaconsEnabled: false,
  },
  interiors: {
    litRatioUpper: 0.28,
    litRatioStorefront: 0.9,
    blindClosedRatio: 0.2,
    fresnelReflection: 0.42,
    litWindowBrightness: 0.78,
    unlitWindowBrightness: 0.04,
    glassReflection: 0.42,
    officeFloorBanding: true,
  },
  fogSync: {
    enabled: true,
    fogColor: '#2c5d7c',
    fogNear: 70,
    fogFar: 360,
  },
  lighting: {
    enabled: true,
    sunColor: '#9ec6e8',
    sunIntensity: 0.65,
    sunAzimuth: 35,
    sunElevation: 38,
    hemiIntensity: 1.05,
    hemiSkyColor: '#4d88ad',
    hemiGroundColor: '#7a4b22',
    ambientIntensity: 0.55,
    ambientColor: '#243b52',
    upperFacadeBrightness: 0.95,
    envMapIntensity: 0.95,
    exposure: 1.06,
  },
  streetscape: {
    lightPoolsEnabled: false,
    lightPoolIntensity: 0.55,
    analyticNightLighting: true,
    streetLightIntensity: 1.15,
    avenueGlowIntensity: 1.5,
    storefrontSpillIntensity: 1.35,
    carsPerBlock: 6,
    headlightIntensity: 1.15,
    tireTrackContrast: 0.55,
    markingWear: 0.25,
  },
  skyDome: {
    enabled: true,
    zenithColor: '#1f4e6e',
    horizonColor: '#3b7394',
  },
  bloom: {
    enabled: true,
    strength: 0.48,
    threshold: 0.88,
    radius: 0.62,
  },
  ultraRealism: {
    normalMaps: true,
    asphaltWetness: 0.65,
    glassWarping: 0.012,
    carContactShadows: true,
  },
} as const;

const CLOUD_MODES = {
  none: { cirrusCoverage: 0, cloudCoverage: 0, cloudDensity: 0.72, cloudBase: 2600, cloudThickness: 2200, stormAbsorption: 1 },
  'light-high': { cirrusCoverage: 0.31, cloudCoverage: 0, cloudDensity: 0.72, cloudBase: 2600, cloudThickness: 2200, stormAbsorption: 1 },
  'thick-fluffy': { cirrusCoverage: 0.17, cloudCoverage: 0.61, cloudDensity: 0.93, cloudBase: 2200, cloudThickness: 2400, stormAbsorption: 1 },
  'dark-stormy': { cirrusCoverage: 0.18, cloudCoverage: 0.91, cloudDensity: 1.15, cloudBase: 950, cloudThickness: 2600, stormAbsorption: 2.6 },
} satisfies Record<CloudMode, Partial<CityRuntimeConfig['skyDome']>>;

export function applyCloudMode(mode: CloudMode, config: CityRuntimeConfig = CITY_CONFIG): void {
  Object.assign(config.skyDome, CLOUD_MODES[mode], { cloudMode: mode });
}

export function getSunAngles(config: CityRuntimeConfig = CITY_CONFIG): Pick<CityRuntimeConfig['lighting'], 'sunAzimuth' | 'sunElevation'> {
  return config.skyDome.sunOverride ? config.skyDome : config.lighting;
}

export const MOOD_PRESETS: readonly MoodPreset[] = [
  {
    id: 'crisp-morning',
    label: 'Crisp Morning',
    requiresRebuild: false,
    apply: (c) => {
      c.lighting.timeOfDay = 10.5;
      applyCloudMode('light-high', c);
      c.lighting.sunColor = '#fff2dc';
      c.lighting.sunAzimuth = 35;
      c.lighting.sunElevation = 32;
      c.lighting.sunIntensity = 2.5;
      c.lighting.hemiIntensity = 0.8;
      c.lighting.hemiSkyColor = '#87b8de';
      c.lighting.hemiGroundColor = '#2b2927';
      c.lighting.ambientIntensity = 0.05;
      c.lighting.ambientColor = '#ffffff';
      c.lighting.envMapIntensity = 0.85;
      c.lighting.exposure = 1.05;
      c.skyDome.zenithColor = '#4a7fb5';
      c.skyDome.horizonColor = '#87b8de';
      c.fogSync.fogColor = '#87b8de';
      c.fogSync.fogNear = 80;
      c.fogSync.fogFar = 380;
      c.interiors.litRatioUpper = 0.35;
      c.interiors.litRatioStorefront = 0.85;
      c.interiors.fresnelReflection = 0.45;
      c.interiors.glassReflection = 0.45;
      c.interiors.litWindowBrightness = 0.75;
      c.interiors.unlitWindowBrightness = 0.04;
      c.streetscape.lightPoolIntensity = 0.65;
      c.ultraRealism.asphaltWetness = 0.45;
      c.ultraRealism.glassWarping = 0.025;
      c.bloom.strength = 0.35;
      c.bloom.threshold = 0.88;
      c.bloom.radius = 0.55;
    },
  },
  {
    id: 'golden-hour',
    label: 'Golden Hour',
    requiresRebuild: false,
    apply: (c) => {
      c.lighting.timeOfDay = 17.5;
      applyCloudMode('thick-fluffy', c);
      c.lighting.sunColor = '#ffaa5e';
      c.lighting.sunAzimuth = 35;
      c.lighting.sunElevation = 14;
      c.lighting.sunIntensity = 3.0;
      c.lighting.hemiIntensity = 0.55;
      c.lighting.hemiSkyColor = '#d99b72';
      c.lighting.hemiGroundColor = '#261f1d';
      c.lighting.ambientIntensity = 0.05;
      c.lighting.ambientColor = '#fff0df';
      c.lighting.envMapIntensity = 0.7;
      c.lighting.exposure = 1.08;
      c.skyDome.zenithColor = '#3f5f8c';
      c.skyDome.horizonColor = '#d9a077';
      c.fogSync.fogColor = '#d9a077';
      c.fogSync.fogNear = 80;
      c.fogSync.fogFar = 380;
      c.interiors.litWindowBrightness = 0.75;
      c.interiors.unlitWindowBrightness = 0.04;
      c.streetscape.lightPoolIntensity = 0.78;
      c.ultraRealism.asphaltWetness = 0.52;
      c.ultraRealism.glassWarping = 0.025;
      c.bloom.strength = 0.48;
      c.bloom.threshold = 0.88;
      c.bloom.radius = 0.55;
    },
  },
  {
    id: 'dusk-night',
    label: 'Dusk / Night',
    requiresRebuild: false,
    apply: (c) => {
      c.lighting.timeOfDay = 21.0;
      applyCloudMode('light-high', c);
      Object.assign(c.crowns, NIGHT_PRESET.crowns);
      Object.assign(c.interiors, NIGHT_PRESET.interiors);
      Object.assign(c.fogSync, NIGHT_PRESET.fogSync);
      Object.assign(c.lighting, NIGHT_PRESET.lighting);
      Object.assign(c.streetscape, NIGHT_PRESET.streetscape);
      Object.assign(c.skyDome, NIGHT_PRESET.skyDome);
      Object.assign(c.bloom, NIGHT_PRESET.bloom);
      Object.assign(c.ultraRealism, NIGHT_PRESET.ultraRealism);
    },
  },
  {
    id: 'overcast-rainy',
    label: 'Overcast Rainy',
    requiresRebuild: false,
    apply: (c) => {
      c.lighting.timeOfDay = 13.5;
      applyCloudMode('dark-stormy', c);
      c.lighting.sunColor = '#d8e2eb';
      c.lighting.sunAzimuth = 35;
      c.lighting.sunElevation = 48;
      c.lighting.sunIntensity = 1.1;
      c.lighting.hemiIntensity = 0.65;
      c.lighting.hemiSkyColor = '#6e7b85';
      c.lighting.hemiGroundColor = '#222528';
      c.lighting.ambientIntensity = 0.05;
      c.lighting.ambientColor = '#cfd8e0';
      c.lighting.envMapIntensity = 0.6;
      c.lighting.exposure = 0.98;
      c.skyDome.zenithColor = '#54606b';
      c.skyDome.horizonColor = '#6e7b85';
      c.fogSync.fogColor = '#6e7b85';
      c.fogSync.fogNear = 80;
      c.fogSync.fogFar = 380;
      c.interiors.litWindowBrightness = 0.75;
      c.interiors.unlitWindowBrightness = 0.04;
      c.streetscape.lightPoolIntensity = 0.85;
      c.ultraRealism.asphaltWetness = 0.85;
      c.ultraRealism.glassWarping = 0.025;
      c.bloom.strength = 0.38;
      c.bloom.threshold = 0.88;
      c.bloom.radius = 0.55;
    },
  },
];

/**
 * Single source of truth for all runtime toggles, shader parameters,
 * and procedural generation knobs.
 */
export const CITY_CONFIG: CityRuntimeConfig = createDefaultCityConfig();

export type ConfigChangeListener = (
  section: CityConfigSection,
  key: string,
  requiresRebuild: boolean,
) => void;

const listeners = new Set<ConfigChangeListener>();

export function subscribeCityConfig(listener: ConfigChangeListener): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function notifyCityConfigChange(
  section: CityConfigSection,
  key: string,
  requiresRebuild: boolean,
): void {
  for (const listener of listeners) {
    listener(section, key, requiresRebuild);
  }
}

let activePresetId: MoodPresetId = 'crisp-morning';

export function getActiveMoodPresetId(): MoodPresetId {
  return activePresetId;
}

export function applyMoodPreset(id: MoodPresetId): MoodPreset | undefined {
  const preset = MOOD_PRESETS.find((p) => p.id === id);
  if (!preset) return undefined;
  activePresetId = id;
  preset.apply(CITY_CONFIG);
  notifyCityConfigChange('lighting', `preset:${id}`, preset.requiresRebuild);
  return preset;
}

export function resetCityConfig(): void {
  const defaults = createDefaultCityConfig();
  (Object.keys(defaults) as CityConfigSection[]).forEach((section) => {
    Object.assign(CITY_CONFIG[section], defaults[section]);
  });
  notifyCityConfigChange('crowns', '*', true);
}

export function serializeCityConfig(config: CityRuntimeConfig = CITY_CONFIG): string {
  return JSON.stringify(config, null, 2);
}

/**
 * Safely merges a previously dumped CITY_CONFIG JSON snapshot into the live config.
 * Unknown keys/sections are ignored so older/partial dumps still load cleanly.
 */
export function loadCityConfigFromJson(
  jsonText: string,
): { ok: true } | { ok: false; error: string } {
  try {
    const parsed = JSON.parse(jsonText) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ok: false, error: 'JSON root must be an object.' };
    }
    const sections = Object.keys(CITY_CONFIG) as CityConfigSection[];
    for (const section of sections) {
      const incoming = parsed[section];
      if (incoming && typeof incoming === 'object' && !Array.isArray(incoming)) {
        if (section === 'streaming') {
          const { fadeDurationSeconds, ...streaming } = incoming as Record<string, unknown>;
          if (!('chunkFadeDuration' in streaming) && typeof fadeDurationSeconds === 'number') {
            streaming.chunkFadeDuration = fadeDurationSeconds;
          }
          Object.assign(CITY_CONFIG.streaming, streaming);
        } else {
          Object.assign(CITY_CONFIG[section], incoming);
        }
      }
    }
    notifyCityConfigChange('lighting', 'load-json', false);
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : 'Invalid JSON.' };
  }
}
