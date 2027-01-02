import * as THREE from 'three';
import { injectAnalyticNightLighting } from '../../lighting/analyticNightLighting';
import {
  type StyleSurfaceMaps,
  createDentilStripMaps,
  createStyleSurfaceMaps,
  disposeStyleSurfaceMaps,
} from './surfaceMaps';
import {
  ARCHITECTURAL_STYLES,
  type ArchitecturalStyle,
  STYLE_PALETTES,
} from './types';

export interface StyleMaterialSet {
  wall: THREE.MeshStandardMaterial;
  baseWall: THREE.MeshStandardMaterial;
  trim: THREE.MeshStandardMaterial;
  dentil: THREE.MeshStandardMaterial;
  spandrel: THREE.MeshStandardMaterial;
  mullion: THREE.MeshStandardMaterial;
  glass: THREE.MeshStandardMaterial;
  glassLit: THREE.MeshStandardMaterial;
  blind: THREE.MeshStandardMaterial;
  awning: THREE.MeshStandardMaterial;
  accent: THREE.MeshStandardMaterial;
  metal: THREE.MeshStandardMaterial;
  roof: THREE.MeshStandardMaterial;
  wood: THREE.MeshStandardMaterial;
}

/**
 * Shared material and procedural surface map cache for all three Manhattan styles.
 * Maps are generated ONCE per style at startup, mipmapped, and reused across all buildings.
 * Call dispose() on shutdown to avoid GPU leaks.
 */
export class ManhattanMaterialLibrary {
  private readonly surfaceMaps = new Map<ArchitecturalStyle, StyleSurfaceMaps>();
  private readonly dentilMaps = createDentilStripMaps();
  private readonly sets = new Map<ArchitecturalStyle, StyleMaterialSet>();

  constructor() {
    // Share uniform utility materials across all three architectural styles so cityBatcher
    // collapses their draw calls from 3x down to 1x each without visible loss.
    const sharedGlass = new THREE.MeshStandardMaterial({
      color: 0x223344,
      roughness: 0.1,
      metalness: 0.25,
      envMapIntensity: 1.0,
    });
    const sharedBlind = new THREE.MeshStandardMaterial({
      color: 0xd8d3c8,
      roughness: 0.9,
      metalness: 0.0,
      envMapIntensity: 0.6,
    });
    const sharedGlassLit = new THREE.MeshStandardMaterial({
      color: 0xffd28a,
      emissive: 0xffcf7d,
      emissiveIntensity: 0.72,
      roughness: 0.2,
      metalness: 0.1,
    });
    const sharedRoof = injectAnalyticNightLighting(
      new THREE.MeshStandardMaterial({
        color: 0x3b3d40,
        roughness: 0.95,
        metalness: 0.05,
        envMapIntensity: 0.6,
        vertexColors: true,
      }),
      { streetScale: 0.0, storefrontScale: 0.0, isBuildingFacade: true },
    );
    const sharedWood = injectAnalyticNightLighting(
      new THREE.MeshStandardMaterial({
        color: 0x5c3e26,
        roughness: 0.9,
        metalness: 0.0,
        envMapIntensity: 0.6,
        vertexColors: true,
      }),
      { streetScale: 0.0, storefrontScale: 0.0, isBuildingFacade: true, distanceFade: true },
    );

    for (const style of ARCHITECTURAL_STYLES) {
      const p = STYLE_PALETTES[style];
      const maps = createStyleSurfaceMaps(style);
      this.surfaceMaps.set(style, maps);

      const isIntl = style === 'international';
      const isArtDeco = style === 'art-deco';
      const isBeaux = style === 'beaux-arts';

      const matSet: StyleMaterialSet = {
        wall: injectAnalyticNightLighting(
          new THREE.MeshStandardMaterial({
            color: p.wall,
            map: maps.map,
            normalMap: maps.normalMap,
            normalScale: new THREE.Vector2(isIntl ? 0.45 : isArtDeco ? 0.95 : 1.0, isIntl ? 0.45 : isArtDeco ? 0.95 : 1.0),
            roughnessMap: maps.roughnessMap,
            roughness: 1.0, // Driven directly by roughnessMap (0.65–0.9 masonry, 0.25–0.4 metal)
            metalness: isIntl ? 0.55 : 0.04,
            envMapIntensity: isIntl ? 0.9 : 0.6,
            vertexColors: true,
          }),
          { streetScale: 0.78, storefrontScale: 0.9, isBuildingFacade: true },
        ),
        baseWall: injectAnalyticNightLighting(
          new THREE.MeshStandardMaterial({
            color: p.baseWall,
            map: maps.map,
            normalMap: maps.normalMap,
            normalScale: new THREE.Vector2(isBeaux ? 1.15 : isArtDeco ? 0.62 : 0.42, isBeaux ? 1.15 : isArtDeco ? 0.62 : 0.42),
            roughnessMap: maps.roughnessMap,
            roughness: isBeaux ? 1.0 : isArtDeco ? 0.52 : 0.48,
            metalness: isArtDeco ? 0.18 : isIntl ? 0.58 : 0.05,
            envMapIntensity: isArtDeco ? 0.75 : isIntl ? 0.85 : 0.6,
            vertexColors: true,
          }),
          { streetScale: 0.85, storefrontScale: 1.15, isBuildingFacade: true },
        ),
        trim: injectAnalyticNightLighting(
          new THREE.MeshStandardMaterial({
            color: p.trim,
            map: isBeaux || isArtDeco ? maps.map : null,
            normalMap: maps.normalMap,
            normalScale: new THREE.Vector2(isIntl ? 0.4 : 0.65, isIntl ? 0.4 : 0.65),
            roughnessMap: maps.roughnessMap,
            roughness: 1.0,
            metalness: isIntl ? 0.8 : isArtDeco ? 0.45 : 0.05,
            envMapIntensity: isIntl ? 1.0 : isArtDeco ? 0.9 : 0.65,
            vertexColors: true,
          }),
          { streetScale: 0.78, storefrontScale: 0.9, isBuildingFacade: true },
        ),
        dentil: injectAnalyticNightLighting(
          new THREE.MeshStandardMaterial({
            color: p.trim,
            map: this.dentilMaps.map,
            normalMap: this.dentilMaps.normalMap,
            normalScale: new THREE.Vector2(1.15, 1.15),
            roughness: 0.82,
            metalness: 0.05,
            envMapIntensity: 0.65,
            vertexColors: true,
          }),
          { streetScale: 0.78, storefrontScale: 0.9, isBuildingFacade: true },
        ),
        spandrel: injectAnalyticNightLighting(
          new THREE.MeshStandardMaterial({
            color: p.spandrel,
            normalMap: isIntl ? null : maps.normalMap,
            normalScale: new THREE.Vector2(isIntl ? 0 : 0.5, isIntl ? 0 : 0.5),
            roughness: isIntl ? 0.14 : 0.65,
            metalness: isIntl ? 0.45 : 0.15,
            envMapIntensity: isIntl ? 0.95 : 0.65,
            vertexColors: true,
          }),
          { streetScale: 0.85, storefrontScale: 0.9, isBuildingFacade: true },
        ),
        mullion: injectAnalyticNightLighting(
          new THREE.MeshStandardMaterial({
            color: p.mullion,
            roughnessMap: isIntl ? null : null,
            roughness: isIntl ? 0.25 : 0.4,
            metalness: isIntl ? 0.85 : p.metalness + 0.2,
            envMapIntensity: isIntl ? 1.15 : 0.95,
            vertexColors: true,
          }),
          { streetScale: 0.85, storefrontScale: 0.9, isBuildingFacade: true },
        ),
        glass: sharedGlass,
        glassLit: sharedGlassLit,
        blind: sharedBlind,
        awning: injectAnalyticNightLighting(
          new THREE.MeshStandardMaterial({
            color: p.awning,
            roughness: 0.92,
            metalness: 0.0,
            emissive: 0x000000,
            emissiveIntensity: 0.0,
            envMapIntensity: 0.25,
            vertexColors: true,
          }),
          { streetScale: 0.55, storefrontScale: 0.45, distanceFade: true },
        ),
        accent: injectAnalyticNightLighting(
          new THREE.MeshStandardMaterial({
            color: p.accent,
            roughness: isArtDeco ? 0.35 : 0.65,
            metalness: isArtDeco ? 0.75 : 0.2,
            envMapIntensity: isArtDeco ? 1.0 : 0.7,
            vertexColors: true,
          }),
          { streetScale: 0.9, storefrontScale: 1.0, isBuildingFacade: true },
        ),
        metal: injectAnalyticNightLighting(
          new THREE.MeshStandardMaterial({
            color: p.metal,
            roughnessMap: isIntl ? maps.roughnessMap : null,
            roughness: isIntl ? 1.0 : 0.45,
            metalness: isIntl ? 0.8 : 0.75,
            envMapIntensity: 0.9,
            vertexColors: true,
          }),
          { streetScale: 0.9, storefrontScale: 1.0, isBuildingFacade: true, distanceFade: true },
        ),
        roof: sharedRoof,
        wood: sharedWood,
      };
      this.sets.set(style, matSet);
    }
  }

  get(style: ArchitecturalStyle): StyleMaterialSet {
    const set = this.sets.get(style);
    if (!set) {
      throw new Error(`Unknown architectural style: ${style}`);
    }
    return set;
  }

  getSurfaceMaps(style: ArchitecturalStyle): StyleSurfaceMaps {
    const maps = this.surfaceMaps.get(style);
    if (!maps) {
      throw new Error(`Unknown architectural style: ${style}`);
    }
    return maps;
  }

  dispose(): void {
    const disposed = new Set<THREE.Material>();
    for (const set of this.sets.values()) {
      for (const material of Object.values(set)) {
        const mat = material as THREE.Material;
        if (!disposed.has(mat)) {
          disposed.add(mat);
          mat.dispose();
        }
      }
    }
    this.sets.clear();
    for (const maps of this.surfaceMaps.values()) {
      disposeStyleSurfaceMaps(maps);
    }
    this.surfaceMaps.clear();
    this.dentilMaps.map.dispose();
    this.dentilMaps.normalMap.dispose();
  }
}
