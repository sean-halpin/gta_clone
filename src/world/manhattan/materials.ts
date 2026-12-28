import * as THREE from 'three';
import {
  ARCHITECTURAL_STYLES,
  type ArchitecturalStyle,
  STYLE_PALETTES,
  createSeededRandom,
} from './types';

export interface StyleMaterialSet {
  wall: THREE.MeshStandardMaterial;
  baseWall: THREE.MeshStandardMaterial;
  trim: THREE.MeshStandardMaterial;
  spandrel: THREE.MeshStandardMaterial;
  mullion: THREE.MeshStandardMaterial;
  glass: THREE.MeshPhysicalMaterial;
  glassLit: THREE.MeshStandardMaterial;
  blind: THREE.MeshStandardMaterial;
  awning: THREE.MeshStandardMaterial;
  accent: THREE.MeshStandardMaterial;
  metal: THREE.MeshStandardMaterial;
  roof: THREE.MeshStandardMaterial;
  wood: THREE.MeshStandardMaterial;
}

/**
 * Generates a tileable procedural masonry bump/roughness DataTexture.
 * Uses DataTexture so it runs standalone in both browsers and Node tests.
 */
function createStoneBumpTexture(rows: number, cols: number, seed: number): THREE.DataTexture {
  const size = 128;
  const data = new Uint8Array(size * size * 4);
  const rand = createSeededRandom(seed);

  for (let y = 0; y < size; y++) {
    const rowPos = (y / size) * rows;
    const rowIndex = Math.floor(rowPos);
    const rowFrac = rowPos - rowIndex;
    const isHorizontalGroove = rowFrac < 0.08 || rowFrac > 0.96;

    for (let x = 0; x < size; x++) {
      const stagger = (rowIndex % 2) * 0.5;
      const colPos = (x / size) * cols + stagger;
      const colFrac = colPos - Math.floor(colPos);
      const isVerticalGroove = colFrac < 0.04;

      const grain = (rand() - 0.5) * 28;
      let val = 195 + grain;
      if (isHorizontalGroove) val = 65;
      else if (isVerticalGroove) val = 100;

      const clamped = Math.max(0, Math.min(255, Math.round(val)));
      const idx = (y * size + x) * 4;
      data[idx] = clamped;
      data[idx + 1] = clamped;
      data[idx + 2] = clamped;
      data[idx + 3] = 255;
    }
  }

  const texture = new THREE.DataTexture(data, size, size, THREE.RGBAFormat);
  texture.wrapS = THREE.RepeatWrapping;
  texture.wrapT = THREE.RepeatWrapping;
  texture.needsUpdate = true;
  return texture;
}

function createGroovedRusticationTexture(seed: number): THREE.DataTexture {
  const size = 128;
  const data = new Uint8Array(size * size * 4);
  const rand = createSeededRandom(seed);

  for (let y = 0; y < size; y++) {
    const courseFrac = ((y / size) * 6) % 1;
    const groove = courseFrac < 0.14 ? 40 : 210;
    for (let x = 0; x < size; x++) {
      const val = Math.max(0, Math.min(255, Math.round(groove + (rand() - 0.5) * 24)));
      const idx = (y * size + x) * 4;
      data[idx] = val;
      data[idx + 1] = val;
      data[idx + 2] = val;
      data[idx + 3] = 255;
    }
  }

  const texture = new THREE.DataTexture(data, size, size, THREE.RGBAFormat);
  texture.wrapS = THREE.RepeatWrapping;
  texture.wrapT = THREE.RepeatWrapping;
  texture.needsUpdate = true;
  return texture;
}

/**
 * Shared material and procedural texture cache for all three Manhattan styles.
 * Reuse across buildings and call dispose() on shutdown to avoid GPU leaks.
 */
export class ManhattanMaterialLibrary {
  private readonly textures: THREE.Texture[] = [];
  private readonly sets = new Map<ArchitecturalStyle, StyleMaterialSet>();

  constructor() {
    const stoneBump = createStoneBumpTexture(8, 4, 101);
    stoneBump.repeat.set(2, 2);
    const rusticationBump = createGroovedRusticationTexture(202);
    rusticationBump.repeat.set(2, 2);
    this.textures.push(stoneBump, rusticationBump);

    for (const style of ARCHITECTURAL_STYLES) {
      const p = STYLE_PALETTES[style];
      const useStoneBump = style !== 'international';

      this.sets.set(style, {
        wall: new THREE.MeshStandardMaterial({
          color: p.wall,
          roughness: p.wallRoughness,
          metalness: style === 'international' ? 0.55 : 0.05,
          envMapIntensity: style === 'international' ? 0.9 : 0.6,
          bumpMap: useStoneBump ? stoneBump : null,
          bumpScale: useStoneBump ? 0.04 : 0,
        }),
        baseWall: new THREE.MeshStandardMaterial({
          color: p.baseWall,
          roughness: style === 'art-deco' ? 0.25 : 0.85,
          metalness: style === 'art-deco' ? 0.2 : style === 'international' ? 0.6 : 0.05,
          envMapIntensity: style === 'art-deco' ? 0.75 : style === 'international' ? 0.85 : 0.6,
          bumpMap: style === 'beaux-arts' ? rusticationBump : null,
          bumpScale: style === 'beaux-arts' ? 0.09 : 0,
        }),
        trim: new THREE.MeshStandardMaterial({
          color: p.trim,
          roughness: p.trimRoughness,
          metalness: style === 'international' ? 0.72 : style === 'art-deco' ? 0.45 : 0.05,
          envMapIntensity: style === 'international' ? 1.0 : style === 'art-deco' ? 0.9 : 0.65,
        }),
        spandrel: new THREE.MeshStandardMaterial({
          color: p.spandrel,
          roughness: style === 'international' ? 0.14 : 0.65,
          metalness: style === 'international' ? 0.45 : 0.15,
          envMapIntensity: style === 'international' ? 0.95 : 0.65,
        }),
        mullion: new THREE.MeshStandardMaterial({
          color: p.mullion,
          roughness: style === 'international' ? 0.28 : 0.42,
          metalness: p.metalness + 0.2,
          envMapIntensity: 0.95,
        }),
        glass: new THREE.MeshPhysicalMaterial({
          color: p.glass,
          roughness: p.glassRoughness,
          metalness: 0.15,
          reflectivity: 0.9,
          clearcoat: 0.8,
          clearcoatRoughness: 0.08,
          envMapIntensity: 1.0,
        }),
        glassLit: new THREE.MeshStandardMaterial({
          color: p.glassLit,
          emissive: p.glassLit,
          emissiveIntensity: style === 'international' ? 0.55 : 0.75,
          roughness: 0.2,
          metalness: 0.1,
        }),
        blind: new THREE.MeshStandardMaterial({
          color: p.blind,
          roughness: 0.9,
          metalness: 0.0,
          envMapIntensity: 0.6,
        }),
        awning: new THREE.MeshStandardMaterial({
          color: p.awning,
          roughness: 0.92,
          metalness: 0.0,
          envMapIntensity: 0.6,
        }),
        accent: new THREE.MeshStandardMaterial({
          color: p.accent,
          roughness: style === 'art-deco' ? 0.32 : 0.65,
          metalness: style === 'art-deco' ? 0.65 : 0.2,
          envMapIntensity: style === 'art-deco' ? 1.0 : 0.7,
        }),
        metal: new THREE.MeshStandardMaterial({
          color: p.metal,
          roughness: 0.45,
          metalness: 0.75,
          envMapIntensity: 0.9,
        }),
        roof: new THREE.MeshStandardMaterial({
          color: p.roof,
          roughness: 0.95,
          metalness: 0.05,
          envMapIntensity: 0.6,
        }),
        wood: new THREE.MeshStandardMaterial({
          color: p.wood,
          roughness: 0.9,
          metalness: 0.0,
          envMapIntensity: 0.6,
        }),
      });
    }
  }

  get(style: ArchitecturalStyle): StyleMaterialSet {
    const set = this.sets.get(style);
    if (!set) {
      throw new Error(`Unknown architectural style: ${style}`);
    }
    return set;
  }

  dispose(): void {
    for (const set of this.sets.values()) {
      for (const material of Object.values(set)) {
        (material as THREE.Material).dispose();
      }
    }
    this.sets.clear();
    for (const texture of this.textures) {
      texture.dispose();
    }
    this.textures.length = 0;
  }
}
