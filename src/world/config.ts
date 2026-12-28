export interface CityConfig {
  /** Seed for deterministic procedural generation. */
  seed: number;
  /** Width and depth of each skyscraper's square lot (meters, multiple of 4.0m bay width). */
  buildingSize: number;
  /** Width of the flat street separating adjacent buildings (meters). */
  streetWidth: number;
  /** Minimum skyscraper story count (including the 5.0m ground floor). */
  minFloors: number;
  /** Maximum skyscraper story count (including the 5.0m ground floor). */
  maxFloors: number;
  /** Number of grid cells rendered in each cardinal direction around the player. */
  viewRadius: number;
  /** Flat street color (hex integer). */
  streetColor: number;
  /** Sky background and fog color (hex integer). */
  skyColor: number;
}

export const DEFAULT_CITY_CONFIG: CityConfig = {
  seed: 1337,
  buildingSize: 24, // 6 x 4.0m metric bays
  streetWidth: 14,
  minFloors: 6,
  maxFloors: 34,
  viewRadius: 4, // 9 x 9 = 81 detailed Manhattan buildings around the player
  streetColor: 0x363b42,
  skyColor: 0x87ceeb,
};

export function getCellSize(config: Pick<CityConfig, 'buildingSize' | 'streetWidth'>): number {
  return config.buildingSize + config.streetWidth;
}
