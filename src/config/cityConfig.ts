import {
  type HandlingPresetId,
  getHandlingPreset,
  saveHandlingPresetId,
} from '../physics/handlingPresets';

export const SHADOW_HALF_EXTENT = 110;
export const MAX_SHADOW_FADE_END = SHADOW_HALF_EXTENT - 5;
export const SHADOW_HALF_EXTENT_AAA = 165;
export const MAX_SHADOW_FADE_END_AAA = 230;
export type ShadowMode = 'legacy' | 'aaa-extended';
export const HLOD_LOD0_HERO_RADIUS_M = 200;
export const HLOD_LOD1_LOD0_FADE_BAND_M = 35;
export const HLOD_LOD1_PROXY_RADIUS_M = 420;
export const HLOD_LOD2_HORIZON_RADIUS_M = 2500;

export type CloudMode = 'none' | 'light-high' | 'thick-fluffy' | 'dark-stormy';

export type StabilityMode = 'dsc-on' | 'mdm' | 'dsc-off';
export type DriveCameraView = 'close-chase' | 'far-chase' | 'driver' | 'hood';
export type SoftnessPresetId = 'stiff' | 'realistic' | 'soft' | 'tin-can' | 'custom';
export type StrikeProfileId = 'pole' | 'car' | 'wall';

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
    litWindowBrightness: number;
    windowEmissiveScale: number;
    unlitWindowBrightness: number;
    glassReflection: number;
    paneWarpStrength: number;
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
    sunContrastScale: number;
    sunAzimuth: number;
    sunElevation: number;
    hemiIntensity: number;
    hemiSkyColor: string;
    hemiGroundColor: string;
    ambientIntensity: number;
    ambientFillScale: number;
    ambientColor: string;
    upperFacadeBrightness: number;
    envMapIntensity: number;
    exposure: number;
    lutEnabled: boolean;
    lutIntensity: number;
    shadowMode: ShadowMode;
    shadowsEnabled: boolean;
    shadowDarkness: number;
    shadowAutoUpdate: boolean;
    shadowFadeStart: number;
    shadowFadeEnd: number;
    pixelRatioCap: number;
    cameraNear: number;
    adaptiveDpr: boolean;
    adaptiveDprMin: number;
    adaptiveDprMax: number;
  };
  materials: {
    proceduralTextures: boolean;
    bakedVertexAO: boolean;
    groundGrimeHeight: number;
    groundGrimeDarkness: number;
    masonryWeathering: number;
    anisotropyCap: '1' | '2' | '4' | 'max';
  };
  zoning: {
    enabled: boolean;
    zoningHeightContrast: number;
    heroTowerProbability: number;
    heroTowerMultiplier: number;
    parkDensity: number;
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
    carSpawnChance: number;
    carMetallic: number;
    carPaintGloss: number;
    carGlassOpacity: number;
    carFadeDistance: number;
    taxiRatio: number;
    headlightIntensity: number;
    tireTrackContrast: number;
    markingWear: number;
    canyonBounceIntensity: number;
    canyonBounceColor: string;
    asphaltAlbedoScale: number;
    sidewalkAlbedoScale: number;
    roadGrimeStrength: number;
    ambientShadowFloor: number;
    storefrontSidewalkSpill: number;
  };
  trees: {
    canopyScale: number;
    leafCardCount: number;
    leafCardSize: number;
    alphaTest: number;
    alphaToCoverage: boolean;
    leafTint: string;
    leafBrightness: number;
    impostorEnabled: boolean;
    impostorDistance: number;
    impostorTransition: number;
  };
  environmentMotion: {
    enabled: boolean;
    windStrength: number;
    windDirectionDeg: number;
    flagsEnabled: boolean;
    awningsEnabled: boolean;
    treeSwayEnabled: boolean;
    steamEnabled: boolean;
    litterEnabled: boolean;
    lightFlickerEnabled: boolean;
    fansEnabled: boolean;
    birdsEnabled: boolean;
    steamIntensity: number;
    litterDensity: number;
    flickerStrength: number;
    birdDensity: number;
    bubble: {
      nearRadiusM: number;
      midRadiusM: number;
      farRadiusM: number;
      hysteresisM: number;
      nearIntervalSec: number;
      midIntervalSec: number;
      farIntervalSec: number;
    };
  };
  pedestrians: {
    enabled: boolean;
    maxCount: number;
    spawnRadiusM: number;
    despawnRadiusM: number;
    maxCameraHeightM: number;
    crossingProbability: number;
    idleProbability: number;
    walkSpeedScale: number;
    lod1DistanceM: number;
    lod2DistanceM: number;
    maxRagdolls: number;
    ragdollLifetimeSec: number;
    ragdollPropBreakSpeedMs: number;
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
    halfResolution: boolean;
  };
  ultraRealism: {
    normalMaps: boolean;
    asphaltWetness: number;
    glassWarping: number;
    carContactShadows: boolean;
    carContactShadowOpacity: number;
    carContactShadowScale: number;
  };
  diagnostics: {
    unifiedCorners: boolean;
    seamCalibrationMode: boolean;
    wireframeMode: boolean;
    debugFpsCap: 'uncapped' | '60' | '30' | '20';
  };
  flyby: {
    durationSeconds: number;
    skylineHeightAboveRoofs: number;
    streetAltitude: number;
    storefrontStandoff: number;
    windowClimbStandoff: number;
    fovBreathing: boolean;
    fovBreathAmount: number;
    maxBankDeg: number;
    cameraDamping: number;
    gimbalDrift: number;
    loop: boolean;
    heroSeedOffset: number;
    aspectPreset: 'reels-9-16' | 'landscape-16-9';
    reelsWidth: number;
    reelsHeight: number;
    reelsFov: number;
    recordFps: number;
    videoBitrateMbps: number;
  };
  driving: {
    enabled: boolean;
    handlingPreset: HandlingPresetId;
    stabilityMode: StabilityMode;
    cameraView: DriveCameraView;
    tireGripScale: number;
    suspensionFrequency: number;
    suspensionDamping: number;
    antiRollStiffness: number;
    engineTorqueScale: number;
    brakeBiasFront: number;
    lateralPeakSlipDeg: number;
    lateralHighSlipGrip: number;
    downforceScale: number;
    steerGamma: number;
    speedSensitivity: number;
    turnInSpeed: number;
    returnMultiplier: number;
    casterAssist: number;
    steeringRackAccel: number;
    showColliders: boolean;
    colliderShowPlayer: boolean;
    colliderShowCurbs: boolean;
    colliderShowPoles: boolean;
    colliderShowBuildings: boolean;
    colliderShowParkedCars: boolean;
    colliderShowContacts: boolean;
    handbrakeRearGripMult: number;
    combinedSlipCoupling: number;
    rearGripScale: number;
    skidmarksEnabled: boolean;
    skidmarksOpacity: number;
    breakablePropsEnabled: boolean;
    breakSpeedThresholdKmh: number;
    impactBleedScale: number;
    parkedCarDrag: number;
    showHud: boolean;
    headlightsOn: boolean;
    digitalTriggerRampMs: number;
    stickDeadzone: number;
    cameraAutoCenterDelay: number;
    cameraSpringSpeed: number;
    cameraOrbitSensitivity: number;
    cameraDriftAlign: number;
    cameraDynamicFovMax: number;
    cameraMaxTurnDegPerSec: number;
    cameraSpinDecouple: number;
    cameraReverseAutoFlip: boolean;
    invertCameraY: boolean;
    driverFov: number;
    driverNear: number;
    driverLookYawLimitDeg: number;
    driverLookPitchMinDeg: number;
    driverLookPitchMaxDeg: number;
    /** Cockpit steering-wheel visual rotation per radian of front-wheel steer angle. */
    steeringWheelRatio: number;
  };
  softBody: {
    enabled: boolean;
    softnessPreset: SoftnessPresetId;
    repairOnReset: boolean;
    minImpactSpeedKmh: number;
    deformationScale: number;
    speedExponent: number;
    highSpeedDentCapBoost: number;
    highSpeedRadiusBoost: number;
    impactRadiusScale: number;
    yieldThreshold: number;
    maxDentScale: number;
    bucklingLiftBias: number;
    springStiffness: number;
    springDamping: number;
    neighborCoupling: number;
    sleepEpsilon: number;
    wheelWellGuard: number;
    wheelDisplacementScale: number;
    maxWheelShift: number;
    zoneCompliance: {
      bumper: number;
      hoodFender: number;
      doorSill: number;
      cabinPillar: number;
    };
    normalRecomputeInterval: number;
    lightBreakThreshold: number;
    showCageDebug: boolean;
    partDetachSpeedKmh: number;
    partBendMinSpeedKmh: number;
    partHitMargin: number;
    manualNodeMoveSpeed: number;
    parkedCarDamageEnabled: boolean;
    glassSmashEnabled: boolean;
    glassSmashMinSpeedKmh: number;
    glassBreakDeformation: number;
    glassShardCount: number;
    tester: {
      azimuthDeg: number;
      elevationDeg: number;
      speedKmh: number;
      strikeProfile: StrikeProfileId;
      longOffsetM: number;
      applyPhysicsImpulse: boolean;
      previewVector: boolean;
    };
  };
  audio: {
    muted: boolean;
    masterVolume: number;
    engineMix: number;
    exhaustMix: number;
    turboMix: number;
    tyreMix: number;
    brakeMix: number;
    canyonMix: number;
    impactMix: number;
    glassMix: number;
  };
  streaming: {
    lockLoadRadiusToFog: boolean;
    chunkLoadRadius: number;
    streetDetailRadius: number;
    outerDetailRadius: number;
    /** Parked cars + contact shadows are only batched for chunks within this radius of the camera (m). */
    parkedCarRenderRadius: number;
    frustumCullChunks: boolean;
    quadrantCullingEnabled: boolean;
    ditherFadeEnabled: boolean;
    chunkFadeDuration: number;
    deterministicWindowHash: boolean;
    shaderWindowTrim: boolean;
    analyticalMasonryRelief: boolean;
    vertexGeoMorphEnabled: boolean;
    lodFadeMode: 'legacy-warp' | 'aaa-rigid';
    detailFadeNear: number;
    detailFadeFar: number;
    detailFadeBrightnessFloor: number;
    smoothDetailDither: boolean;
  };
  rails: {
    vehicleEnabled: boolean;
    vehicleSpeedKmh: number;
    noclipEnabled: boolean;
    noclipSpeedKmh: number;
    noclipAltitudeM: number;
  };
  horizon: {
    horizonImpostorsEnabled: boolean;
    infiniteGroundEnabled: boolean;
    impostorEarlyZOrder: boolean;
    impostorFogEnabled: boolean;
    horizonRadius: number;
    /** Radius where detailed 3D stepped proxies become simplified horizon silhouettes. */
    lod1ProxyRadiusM: number;
    impostorInwardEpsilon: number;
    impostorVertexAoIntensity: number;
    openGlassArea: number;
    shadowHeightMapEnabled: boolean;
    shadowHeightResolution: '256' | '512';
    shadowHeightSoftness: number;
    shadowHeightStrength: number;
    shadowHeightHandoff: boolean;
    rooftopWeathering: number;
    rooftopClutterDensity: number;
    crownUplightIntensity: number;
    floorBandWeight: number;
    nightPodiumBounce: number;
    farBloomAttenuation: number;
    shaderLodDistance: number;
    fogStart: number;
    fogDensity: number;
    heightFogFalloff: number;
    maxMidFogOpacity: number;
    outerHorizonFadeStart: number;
    outerHorizonFadeEnd: number;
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
      litWindowBrightness: 0.75,
      windowEmissiveScale: 1,
      unlitWindowBrightness: 0.04,
      glassReflection: 0.58,
      paneWarpStrength: 0.018,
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
      sunColor: '#fff0d1',
      sunIntensity: 3.6,
      sunContrastScale: 1.0,
      sunAzimuth: 35,
      sunElevation: 28,
      hemiIntensity: 0.44,
      hemiSkyColor: '#6fa4d8',
      hemiGroundColor: '#23201e',
      ambientIntensity: 0.03,
      ambientFillScale: 1.0,
      ambientColor: '#dce8f5',
      upperFacadeBrightness: 0.95,
      envMapIntensity: 0.58,
      exposure: 1.02,
      lutEnabled: true,
      lutIntensity: 1.0,
      shadowMode: 'aaa-extended',
      shadowsEnabled: true,
      shadowDarkness: 1.0,
      shadowAutoUpdate: false,
      shadowFadeStart: 60,
      shadowFadeEnd: 90,
      pixelRatioCap: 1.5,
      cameraNear: 0.5,
      adaptiveDpr: true,
      adaptiveDprMin: 1.0,
      adaptiveDprMax: 1.5,
    },
    materials: {
      proceduralTextures: true,
      bakedVertexAO: true,
      groundGrimeHeight: 3.5,
      groundGrimeDarkness: 0.55,
      masonryWeathering: 0.55,
      anisotropyCap: '4',
    },
    zoning: {
      enabled: true,
      zoningHeightContrast: 0.72,
      heroTowerProbability: 0.1,
      heroTowerMultiplier: 1.65,
      parkDensity: 0.1,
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
      carsPerBlock: 1,
      carSpawnChance: 0.85,
      carMetallic: 0.82,
      carPaintGloss: 0.84,
      carGlassOpacity: 0.34,
      carFadeDistance: 160,
      taxiRatio: 0.35,
      headlightIntensity: 1.15,
      tireTrackContrast: 0.55,
      markingWear: 0.25,
      canyonBounceIntensity: 0.42,
      canyonBounceColor: '#8fb6d9',
      asphaltAlbedoScale: 1.0,
      sidewalkAlbedoScale: 1.0,
      roadGrimeStrength: 0.55,
      ambientShadowFloor: 0.11,
      storefrontSidewalkSpill: 0.35,
    },
    trees: {
      canopyScale: 1.0,
      leafCardCount: 8,
      leafCardSize: 1.0,
      alphaTest: 0.42,
      alphaToCoverage: true,
      leafTint: '#ffffff',
      leafBrightness: 1.0,
      impostorEnabled: true,
      impostorDistance: 82,
      impostorTransition: 14,
    },
    environmentMotion: {
      enabled: true,
      windStrength: 0.65,
      windDirectionDeg: 32,
      flagsEnabled: true,
      awningsEnabled: true,
      treeSwayEnabled: true,
      steamEnabled: true,
      litterEnabled: true,
      lightFlickerEnabled: true,
      fansEnabled: true,
      birdsEnabled: true,
      steamIntensity: 0.62,
      litterDensity: 0.80,
      flickerStrength: 0.35,
      birdDensity: 0.65,
      bubble: {
        nearRadiusM: 30,
        midRadiusM: 100,
        farRadiusM: 300,
        hysteresisM: 5,
        nearIntervalSec: 0,
        midIntervalSec: 0.05,
        farIntervalSec: 0.25,
      },
    },
    pedestrians: {
      enabled: true,
      maxCount: 28,
      spawnRadiusM: 58,
      despawnRadiusM: 78,
      maxCameraHeightM: 32,
      crossingProbability: 0.52,
      idleProbability: 0.18,
      walkSpeedScale: 1.0,
      lod1DistanceM: 22,
      lod2DistanceM: 45,
      maxRagdolls: 6,
      ragdollLifetimeSec: 12,
      ragdollPropBreakSpeedMs: 5.5,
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
      strength: 0.24,
      threshold: 0.96,
      radius: 0.45,
      halfResolution: true,
    },
    ultraRealism: {
      normalMaps: true,
      asphaltWetness: 0.45,
      glassWarping: 0.012,
      carContactShadows: true,
      carContactShadowOpacity: 0.62,
      carContactShadowScale: 1.0,
    },
    diagnostics: {
      unifiedCorners: true,
      seamCalibrationMode: false,
      wireframeMode: false,
      debugFpsCap: 'uncapped',
    },
    flyby: {
      durationSeconds: 32,
      skylineHeightAboveRoofs: 100,
      streetAltitude: 2.0,
      storefrontStandoff: 4.5,
      windowClimbStandoff: 10.0,
      fovBreathing: true,
      fovBreathAmount: 1.0,
      maxBankDeg: 2.0,
      cameraDamping: 6.5,
      gimbalDrift: 0.02,
      loop: false,
      heroSeedOffset: 1,
      aspectPreset: 'reels-9-16',
      reelsWidth: 1080,
      reelsHeight: 1920,
      reelsFov: 68,
      recordFps: 60,
      videoBitrateMbps: 16,
    },
    driving: {
      enabled: false,
      handlingPreset: 'gta5',
      stabilityMode: 'mdm',
      cameraView: 'close-chase',
      // Mirrors GTA V (Research Tuned): 1.36 F / 1.46 R staggered grip, progressive 11° lateral peak.
      tireGripScale: 1.66 / 1.08,
      suspensionFrequency: 2.25,
      suspensionDamping: 0.74,
      antiRollStiffness: 1.45,
      engineTorqueScale: 1.22,
      brakeBiasFront: 0.66,
      lateralPeakSlipDeg: 12,
      lateralHighSlipGrip: 0.92,
      downforceScale: 0.46,
      steerGamma: 1.72,
      speedSensitivity: 0.80,
      turnInSpeed: 4.5,
      returnMultiplier: 2.5,
      casterAssist: 0.50,
      steeringRackAccel: 26,
      showColliders: false,
      colliderShowPlayer: true,
      colliderShowCurbs: true,
      colliderShowPoles: true,
      colliderShowBuildings: true,
      colliderShowParkedCars: true,
      colliderShowContacts: false,
      handbrakeRearGripMult: 0.26,
      combinedSlipCoupling: 0.78,
      rearGripScale: 1.84 / (1.66 / 1.08),
      skidmarksEnabled: true,
      skidmarksOpacity: 0.72,
      breakablePropsEnabled: true,
      breakSpeedThresholdKmh: 18,
      impactBleedScale: 1.0,
      parkedCarDrag: 1.0,
      showHud: true,
      headlightsOn: false,
      digitalTriggerRampMs: 220,
      stickDeadzone: 0.10,
      cameraAutoCenterDelay: 1.4,
      cameraSpringSpeed: 5.5,
      cameraOrbitSensitivity: 2.6,
      cameraDriftAlign: 0.65,
      cameraDynamicFovMax: 59,
      cameraMaxTurnDegPerSec: 130,
      cameraSpinDecouple: 0.85,
      cameraReverseAutoFlip: false,
      invertCameraY: false,
      driverFov: 62,
      driverNear: 0.065,
      driverLookYawLimitDeg: 120,
      driverLookPitchMinDeg: -25,
      driverLookPitchMaxDeg: 35,
      steeringWheelRatio: 10,
    },
    softBody: {
      enabled: true,
      softnessPreset: 'soft',
      repairOnReset: false,
      minImpactSpeedKmh: 10,
      deformationScale: 1.55,
      speedExponent: 1.70,
      highSpeedDentCapBoost: 1.95,
      highSpeedRadiusBoost: 1.50,
      impactRadiusScale: 1.25,
      yieldThreshold: 0.014,
      maxDentScale: 1.35,
      bucklingLiftBias: 0.30,
      springStiffness: 125,
      springDamping: 13,
      neighborCoupling: 0.32,
      sleepEpsilon: 0.001,
      wheelWellGuard: 0.25,
      wheelDisplacementScale: 0.95,
      maxWheelShift: 0.26,
      zoneCompliance: {
        bumper: 1.35,
        hoodFender: 1.15,
        doorSill: 0.85,
        cabinPillar: 0.42,
      },
      normalRecomputeInterval: 2,
      lightBreakThreshold: 0.16,
      showCageDebug: false,
      partDetachSpeedKmh: 50,
      partBendMinSpeedKmh: 10,
      partHitMargin: 0.18,
      manualNodeMoveSpeed: 0.65,
      parkedCarDamageEnabled: true,
      glassSmashEnabled: true,
      glassSmashMinSpeedKmh: 22,
      glassBreakDeformation: 0.045,
      glassShardCount: 10,
      tester: {
        azimuthDeg: 35,
        elevationDeg: 0,
        speedKmh: 95,
        strikeProfile: 'car',
        longOffsetM: 0.0,
        applyPhysicsImpulse: false,
        previewVector: false,
      },
    },
    audio: {
      muted: false,
      masterVolume: 0.72,
      engineMix: 0.85,
      exhaustMix: 0.82,
      turboMix: 0.55,
      tyreMix: 0.75,
      brakeMix: 0.65,
      canyonMix: 0.52,
      impactMix: 1.0,
      glassMix: 0.95,
    },
    streaming: {
      lockLoadRadiusToFog: false,
      chunkLoadRadius: HLOD_LOD0_HERO_RADIUS_M,
      streetDetailRadius: 165,
      outerDetailRadius: 165,
      parkedCarRenderRadius: 165,
      frustumCullChunks: true,
      quadrantCullingEnabled: true,
      ditherFadeEnabled: true,
      chunkFadeDuration: 0.25,
      deterministicWindowHash: true,
      shaderWindowTrim: true,
      analyticalMasonryRelief: true,
      vertexGeoMorphEnabled: true,
      lodFadeMode: 'aaa-rigid',
      detailFadeNear: 115,
      detailFadeFar: 165,
      detailFadeBrightnessFloor: 0.62,
      smoothDetailDither: true,
    },
    rails: {
      vehicleEnabled: false,
      vehicleSpeedKmh: 160,
      noclipEnabled: false,
      noclipSpeedKmh: 200,
      noclipAltitudeM: 35,
    },
    horizon: {
      horizonImpostorsEnabled: true,
      infiniteGroundEnabled: true,
      impostorEarlyZOrder: true,
      impostorFogEnabled: true,
      horizonRadius: HLOD_LOD2_HORIZON_RADIUS_M,
      lod1ProxyRadiusM: HLOD_LOD1_PROXY_RADIUS_M,
      impostorInwardEpsilon: 0.0,
      impostorVertexAoIntensity: 1.0,
      openGlassArea: 0.31,
      shadowHeightMapEnabled: true,
      shadowHeightResolution: '512',
      shadowHeightSoftness: 5,
      shadowHeightStrength: 0.85,
      shadowHeightHandoff: true,
      rooftopWeathering: 0.7,
      rooftopClutterDensity: 0.75,
      crownUplightIntensity: 1,
      floorBandWeight: 1,
      nightPodiumBounce: 0.36,
      farBloomAttenuation: 0.35,
      shaderLodDistance: 800,
      fogStart: 240,
      fogDensity: 0.00065,
      heightFogFalloff: 0.78,
      maxMidFogOpacity: 0.62,
      outerHorizonFadeStart: 1900,
      outerHorizonFadeEnd: 2500,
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
    hemiSkyColor: '#5b758a',
    hemiGroundColor: '#7a4b22',
    ambientIntensity: 0.55,
    ambientColor: '#2e3a47',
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
    strength: 0.34,
    threshold: 0.94,
    radius: 0.50,
  },
  ultraRealism: {
    normalMaps: true,
    asphaltWetness: 0.65,
    glassWarping: 0.012,
    carContactShadows: true,
    carContactShadowOpacity: 0.62,
    carContactShadowScale: 1.0,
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
      c.lighting.sunColor = '#fff0d1';
      c.lighting.sunAzimuth = 35;
      c.lighting.sunElevation = 28;
      c.lighting.sunIntensity = 3.6;
      c.lighting.hemiIntensity = 0.44;
      c.lighting.hemiSkyColor = '#8ea4b8';
      c.lighting.hemiGroundColor = '#23201e';
      c.lighting.ambientIntensity = 0.03;
      c.lighting.ambientColor = '#dfe5eb';
      c.lighting.envMapIntensity = 0.58;
      c.lighting.exposure = 1.02;
      c.skyDome.zenithColor = '#4a7fb5';
      c.skyDome.horizonColor = '#87b8de';
      c.fogSync.fogColor = '#87b8de';
      c.fogSync.fogNear = 240;
      c.fogSync.fogFar = 950;
      c.horizon.shadowHeightStrength = 0.85;
      c.horizon.fogStart = 240;
      c.horizon.fogDensity = 0.00065;
      c.horizon.heightFogFalloff = 0.78;
      c.horizon.maxMidFogOpacity = 0.62;
      c.horizon.outerHorizonFadeStart = 1900;
      c.horizon.outerHorizonFadeEnd = 2500;
      c.interiors.litRatioUpper = 0.35;
      c.interiors.litRatioStorefront = 0.85;
      c.interiors.glassReflection = 0.58;
      c.interiors.litWindowBrightness = 0.75;
      c.interiors.unlitWindowBrightness = 0.04;
      c.streetscape.lightPoolIntensity = 0.65;
      c.streetscape.canyonBounceIntensity = 0.42;
      c.streetscape.canyonBounceColor = '#a2b0bd';
      c.streetscape.ambientShadowFloor = 0.11;
      c.streetscape.storefrontSidewalkSpill = 0.12;
      c.ultraRealism.asphaltWetness = 0.45;
      c.ultraRealism.glassWarping = 0.025;
      c.bloom.strength = 0.24;
      c.bloom.threshold = 0.96;
      c.bloom.radius = 0.45;
    },
  },
  {
    id: 'golden-hour',
    label: 'Golden Hour',
    requiresRebuild: false,
    apply: (c) => {
      c.lighting.timeOfDay = 17.5;
      applyCloudMode('thick-fluffy', c);
      c.lighting.sunColor = '#ffaa54';
      c.lighting.sunAzimuth = 35;
      c.lighting.sunElevation = 22;
      c.lighting.sunIntensity = 4.6;
      c.lighting.hemiIntensity = 0.78;
      c.lighting.hemiSkyColor = '#8692a1';
      c.lighting.hemiGroundColor = '#241b16';
      c.lighting.ambientIntensity = 0.06;
      c.lighting.ambientColor = '#dcdfe6';
      c.lighting.envMapIntensity = 0.78;
      c.lighting.exposure = 1.24;
      c.skyDome.zenithColor = '#3f5f8c';
      c.skyDome.horizonColor = '#d9a077';
      c.fogSync.fogColor = '#d9a077';
      c.fogSync.fogNear = 160;
      c.fogSync.fogFar = 850;
      c.horizon.shadowHeightStrength = 0.86;
      c.horizon.fogStart = 160;
      c.horizon.fogDensity = 0.00095;
      c.horizon.heightFogFalloff = 0.72;
      c.horizon.maxMidFogOpacity = 0.7;
      c.horizon.outerHorizonFadeStart = 1900;
      c.horizon.outerHorizonFadeEnd = 2500;
      c.interiors.glassReflection = 0.56;
      c.interiors.litWindowBrightness = 0.75;
      c.interiors.unlitWindowBrightness = 0.04;
      c.streetscape.lightPoolIntensity = 0.78;
      c.streetscape.canyonBounceIntensity = 0.48;
      c.streetscape.canyonBounceColor = '#f2c58a';
      c.streetscape.ambientShadowFloor = 0.11;
      c.streetscape.storefrontSidewalkSpill = 0.58;
      c.ultraRealism.asphaltWetness = 0.52;
      c.ultraRealism.glassWarping = 0.025;
      c.bloom.strength = 0.30;
      c.bloom.threshold = 0.94;
      c.bloom.radius = 0.48;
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
      c.streetscape.canyonBounceIntensity = 0.34;
      c.streetscape.canyonBounceColor = '#c99c62';
      c.streetscape.ambientShadowFloor = 0.09;
      c.streetscape.storefrontSidewalkSpill = 0.82;
      Object.assign(c.skyDome, NIGHT_PRESET.skyDome);
      Object.assign(c.bloom, NIGHT_PRESET.bloom);
      Object.assign(c.ultraRealism, NIGHT_PRESET.ultraRealism);
      c.horizon.shadowHeightStrength = 0.72;
      c.horizon.fogStart = 190;
      c.horizon.fogDensity = 0.00085;
      c.horizon.heightFogFalloff = 0.74;
      c.horizon.maxMidFogOpacity = 0.68;
      c.horizon.outerHorizonFadeStart = 1900;
      c.horizon.outerHorizonFadeEnd = 2500;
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
      c.lighting.sunIntensity = 1.95;
      c.lighting.hemiIntensity = 2.05;
      c.lighting.hemiSkyColor = '#8d9daa';
      c.lighting.hemiGroundColor = '#3a4046';
      c.lighting.ambientIntensity = 0.28;
      c.lighting.ambientColor = '#cfd8e0';
      c.lighting.envMapIntensity = 0.95;
      c.lighting.exposure = 1.32;
      c.skyDome.zenithColor = '#54606b';
      c.skyDome.horizonColor = '#6e7b85';
      c.fogSync.fogColor = '#6e7b85';
      c.fogSync.fogNear = 40;
      c.fogSync.fogFar = 520;
      c.horizon.shadowHeightStrength = 0.55;
      c.horizon.fogStart = 40;
      c.horizon.fogDensity = 0.0019;
      c.horizon.heightFogFalloff = 0.45;
      c.horizon.maxMidFogOpacity = 0.85;
      c.horizon.outerHorizonFadeStart = 1900;
      c.horizon.outerHorizonFadeEnd = 2500;
      c.interiors.glassReflection = 0.52;
      c.interiors.litWindowBrightness = 0.75;
      c.interiors.unlitWindowBrightness = 0.04;
      c.streetscape.lightPoolIntensity = 0.85;
      c.streetscape.canyonBounceIntensity = 0.46;
      c.streetscape.canyonBounceColor = '#9aa5b3';
      c.streetscape.ambientShadowFloor = 0.13;
      c.streetscape.storefrontSidewalkSpill = 0.25;
      c.ultraRealism.asphaltWetness = 0.85;
      c.ultraRealism.glassWarping = 0.025;
      c.bloom.strength = 0.26;
      c.bloom.threshold = 0.95;
      c.bloom.radius = 0.45;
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
        } else if (section === 'interiors') {
          const { fresnelReflection, ...interiors } = incoming as Record<string, unknown>;
          if (!('glassReflection' in interiors) && typeof fresnelReflection === 'number') {
            interiors.glassReflection = fresnelReflection;
          }
          Object.assign(CITY_CONFIG.interiors, interiors);
        } else if (section === 'materials') {
          const { bumpScale: _ignored, ...materials } = incoming as Record<string, unknown>;
          Object.assign(CITY_CONFIG.materials, materials);
        } else if (section === 'environmentMotion') {
          const { bubble, ...rest } = incoming as Record<string, unknown>;
          Object.assign(CITY_CONFIG.environmentMotion, rest);
          if (bubble && typeof bubble === 'object' && !Array.isArray(bubble)) {
            Object.assign(CITY_CONFIG.environmentMotion.bubble, bubble);
          }
        } else {
          Object.assign(CITY_CONFIG[section], incoming);
        }
      }
    }
    if (!['close-chase', 'far-chase', 'driver', 'hood'].includes(CITY_CONFIG.driving.cameraView as string)) {
      CITY_CONFIG.driving.cameraView = 'close-chase';
    }
    notifyCityConfigChange('lighting', 'load-json', false);
    return { ok: true };
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : 'Invalid JSON.' };
  }
}

export interface SoftnessPresetDef {
  id: Exclude<SoftnessPresetId, 'custom'>;
  label: string;
  values: {
    minImpactSpeedKmh: number;
    deformationScale: number;
    speedExponent: number;
    highSpeedDentCapBoost: number;
    highSpeedRadiusBoost: number;
    yieldThreshold: number;
    maxDentScale: number;
    impactRadiusScale: number;
    bucklingLiftBias: number;
    neighborCoupling: number;
    springStiffness: number;
    springDamping: number;
    zoneCompliance: {
      bumper: number;
      hoodFender: number;
      doorSill: number;
      cabinPillar: number;
    };
    wheelDisplacementScale: number;
    maxWheelShift: number;
  };
}

export const SOFTNESS_PRESETS: readonly SoftnessPresetDef[] = [
  {
    id: 'stiff',
    label: 'Stiff (Arcade)',
    values: {
      minImpactSpeedKmh: 18,
      deformationScale: 0.65,
      speedExponent: 1.15,
      highSpeedDentCapBoost: 1.15,
      highSpeedRadiusBoost: 1.10,
      yieldThreshold: 0.040,
      maxDentScale: 0.70,
      impactRadiusScale: 0.85,
      bucklingLiftBias: 0.10,
      neighborCoupling: 0.10,
      springStiffness: 240,
      springDamping: 24,
      zoneCompliance: { bumper: 0.80, hoodFender: 0.55, doorSill: 0.35, cabinPillar: 0.12 },
      wheelDisplacementScale: 0.35,
      maxWheelShift: 0.12,
    },
  },
  {
    id: 'realistic',
    label: 'Realistic (M-Sport)',
    values: {
      minImpactSpeedKmh: 12,
      deformationScale: 1.10,
      speedExponent: 1.50,
      highSpeedDentCapBoost: 1.55,
      highSpeedRadiusBoost: 1.30,
      yieldThreshold: 0.022,
      maxDentScale: 1.05,
      impactRadiusScale: 1.05,
      bucklingLiftBias: 0.20,
      neighborCoupling: 0.20,
      springStiffness: 170,
      springDamping: 17,
      zoneCompliance: { bumper: 1.10, hoodFender: 0.85, doorSill: 0.60, cabinPillar: 0.25 },
      wheelDisplacementScale: 0.70,
      maxWheelShift: 0.20,
    },
  },
  {
    id: 'soft',
    label: 'Soft (High-Speed)',
    values: {
      minImpactSpeedKmh: 10,
      deformationScale: 1.55,
      speedExponent: 1.70,
      highSpeedDentCapBoost: 1.95,
      highSpeedRadiusBoost: 1.50,
      yieldThreshold: 0.014,
      maxDentScale: 1.35,
      impactRadiusScale: 1.25,
      bucklingLiftBias: 0.30,
      neighborCoupling: 0.32,
      springStiffness: 125,
      springDamping: 13,
      zoneCompliance: { bumper: 1.35, hoodFender: 1.15, doorSill: 0.85, cabinPillar: 0.42 },
      wheelDisplacementScale: 0.95,
      maxWheelShift: 0.26,
    },
  },
  {
    id: 'tin-can',
    label: 'Tin Can (Extreme)',
    values: {
      minImpactSpeedKmh: 6,
      deformationScale: 2.15,
      speedExponent: 1.85,
      highSpeedDentCapBoost: 2.35,
      highSpeedRadiusBoost: 1.70,
      yieldThreshold: 0.008,
      maxDentScale: 1.65,
      impactRadiusScale: 1.45,
      bucklingLiftBias: 0.40,
      neighborCoupling: 0.44,
      springStiffness: 90,
      springDamping: 10,
      zoneCompliance: { bumper: 1.50, hoodFender: 1.40, doorSill: 1.15, cabinPillar: 0.68 },
      wheelDisplacementScale: 1.15,
      maxWheelShift: 0.30,
    },
  },
];

export const SOFTNESS_PRESET_STORAGE_KEY = 'citySim.softBody.preset.v1';

/** Applies a built-in Softness Preset to CITY_CONFIG.softBody and persists the choice safely. */
export function applySoftnessPreset(id: Exclude<SoftnessPresetId, 'custom'>): void {
  const preset = SOFTNESS_PRESETS.find((p) => p.id === id);
  if (!preset) return;
  const sb = CITY_CONFIG.softBody;
  sb.softnessPreset = preset.id;
  sb.minImpactSpeedKmh = preset.values.minImpactSpeedKmh;
  sb.deformationScale = preset.values.deformationScale;
  sb.speedExponent = preset.values.speedExponent;
  sb.highSpeedDentCapBoost = preset.values.highSpeedDentCapBoost;
  sb.highSpeedRadiusBoost = preset.values.highSpeedRadiusBoost;
  sb.yieldThreshold = preset.values.yieldThreshold;
  sb.maxDentScale = preset.values.maxDentScale;
  sb.impactRadiusScale = preset.values.impactRadiusScale;
  sb.bucklingLiftBias = preset.values.bucklingLiftBias;
  sb.neighborCoupling = preset.values.neighborCoupling;
  sb.springStiffness = preset.values.springStiffness;
  sb.springDamping = preset.values.springDamping;
  sb.zoneCompliance.bumper = preset.values.zoneCompliance.bumper;
  sb.zoneCompliance.hoodFender = preset.values.zoneCompliance.hoodFender;
  sb.zoneCompliance.doorSill = preset.values.zoneCompliance.doorSill;
  sb.zoneCompliance.cabinPillar = preset.values.zoneCompliance.cabinPillar;
  sb.wheelDisplacementScale = preset.values.wheelDisplacementScale;
  sb.maxWheelShift = preset.values.maxWheelShift;
  try {
    if (typeof window !== 'undefined' && window.localStorage) {
      window.localStorage.setItem(SOFTNESS_PRESET_STORAGE_KEY, preset.id);
    }
  } catch {
    // Ignore storage quota/privacy restrictions.
  }
  notifyCityConfigChange('softBody', 'softnessPreset', false);
}

/** Applies a Multi-Game Handling Preset live to CITY_CONFIG.driving and persists safely. */
export function applyHandlingPreset(id: Exclude<HandlingPresetId, 'custom'>): void {
  const preset = getHandlingPreset(id);
  if (!preset) return;
  const d = CITY_CONFIG.driving;
  d.handlingPreset = preset.id;
  d.stabilityMode = preset.stabilityMode;
  d.tireGripScale = preset.frontGrip / 1.08;
  d.rearGripScale = preset.rearGrip / Math.max(0.01, preset.frontGrip / 1.08);
  d.suspensionFrequency = preset.suspensionFreqFront;
  d.suspensionDamping = preset.suspensionDamping;
  d.antiRollStiffness = preset.antiRollScale;
  d.engineTorqueScale = preset.engineTorqueScale;
  d.brakeBiasFront = preset.brakeBiasFront;
  d.lateralPeakSlipDeg = preset.lateralPeakSlipDeg;
  d.lateralHighSlipGrip = preset.lateralHighSlipGrip;
  d.downforceScale = preset.aeroDownforceScale;
  d.steerGamma = preset.steerGamma;
  d.speedSensitivity = preset.speedSensitivity;
  d.turnInSpeed = preset.turnInSpeed;
  d.returnMultiplier = preset.returnMultiplier;
  d.casterAssist = preset.casterAssist;
  d.steeringRackAccel = preset.rackAccel;
  saveHandlingPresetId(preset.id);
  notifyCityConfigChange('driving', 'handlingPreset', false);
}
