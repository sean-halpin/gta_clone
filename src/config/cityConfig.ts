export interface CityRuntimeConfig {
  crowns: {
    enabled: boolean;
    spireMinFloors: number;
    spireProbability: number;
    spireMinHeight: number;
    spireMaxHeight: number;
    zigguratProbability: number;
  };
  interiors: {
    enabled: boolean;
    roomDepth: number;
    litRatioUpper: number;
    litRatioStorefront: number;
    blindClosedRatio: number;
    fresnelReflection: number;
  };
  fogSync: {
    enabled: boolean;
    fogColor: string;
    fogNear: number;
    fogFar: number;
  };
  lighting: {
    enabled: boolean;
    sunIntensity: number;
    sunAzimuth: number;
    sunElevation: number;
    hemiIntensity: number;
    envMapIntensity: number;
    shadowsEnabled: boolean;
    shadowAutoUpdate: boolean;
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
    awningCoverage: number;
    treesEnabled: boolean;
    parkedCarsEnabled: boolean;
  };
  diagnostics: {
    unifiedCorners: boolean;
  };
  skyDome: {
    enabled: boolean;
    zenithColor: string;
    horizonColor: string;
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
    },
    interiors: {
      enabled: true,
      roomDepth: 1.6,
      litRatioUpper: 0.35,
      litRatioStorefront: 0.85,
      blindClosedRatio: 0.2,
      fresnelReflection: 0.45,
    },
    fogSync: {
      enabled: true,
      fogColor: '#87b8de',
      fogNear: 80,
      fogFar: 380,
    },
    lighting: {
      enabled: true,
      sunIntensity: 2.5,
      sunAzimuth: 35,
      sunElevation: 32,
      hemiIntensity: 0.8,
      envMapIntensity: 0.8,
      shadowsEnabled: true,
      shadowAutoUpdate: false,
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
      lightPoolsEnabled: true,
      lightPoolIntensity: 0.65,
      awningCoverage: 0.55,
      treesEnabled: true,
      parkedCarsEnabled: true,
    },
    diagnostics: {
      unifiedCorners: true,
    },
    skyDome: {
      enabled: true,
      zenithColor: '#4a7fb5',
      horizonColor: '#87b8de',
    },
    bloom: {
      enabled: true,
      strength: 0.35,
      threshold: 0.88,
      radius: 0.55,
    },
    ultraRealism: {
      normalMaps: true,
      asphaltWetness: 0.5,
      glassWarping: 0.025,
      carContactShadows: true,
    },
  };
}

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
