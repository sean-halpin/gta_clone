export interface CityConfig {
  /** Seed for deterministic procedural generation. */
  seed: number;
  /** Width and depth of each skyscraper's square base (meters). */
  buildingSize: number;
  /** Width of the flat street separating adjacent buildings (meters). */
  streetWidth: number;
  /** Minimum skyscraper height (meters). */
  minHeight: number;
  /** Maximum skyscraper height (meters). */
  maxHeight: number;
  /** Number of grid cells rendered in each cardinal direction around the player. */
  viewRadius: number;
  /** Palette of flat skyscraper colors (hex integers). */
  buildingColors: number[];
  /** Flat street color (hex integer). */
  streetColor: number;
  /** Sky background and fog color (hex integer). */
  skyColor: number;
}

export const DEFAULT_CITY_CONFIG: CityConfig = {
  seed: 1337,
  buildingSize: 24,
  streetWidth: 12,
  minHeight: 18,
  maxHeight: 110,
  viewRadius: 7,
  buildingColors: [
    0x9aa5b1,
    0x829ab1,
    0xbcccdc,
    0x7b8794,
    0xa3b1bf,
    0xcbd2d9,
    0x6e7f91,
  ],
  streetColor: 0x3b4048,
  skyColor: 0x87ceeb,
};

export function getCellSize(config: Pick<CityConfig, 'buildingSize' | 'streetWidth'>): number {
  return config.buildingSize + config.streetWidth;
}
