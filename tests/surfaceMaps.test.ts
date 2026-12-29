import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import {
  applyBuildingVertexAO,
  applyMetricBoxUVs,
  createBoxPart,
  mergeBufferGeometries,
  stripHiddenBottomFaces,
} from '../src/world/manhattan/geometryUtils';
import { ManhattanMaterialLibrary } from '../src/world/manhattan/materials';
import {
  createStyleSurfaceMaps,
  disposeStyleSurfaceMaps,
} from '../src/world/manhattan/surfaceMaps';
import { ARCHITECTURAL_STYLES } from '../src/world/manhattan/types';
import { CITY_CONFIG, resetCityConfig } from '../src/config/cityConfig';
import { refreshTextureAnisotropy, setAnisotropyHardwareMax } from '../src/world/textureQuality';

describe('surfaceMaps', () => {
  it('generates mipmapped tileable albedo, bump, and roughness maps per style', () => {
    for (const style of ARCHITECTURAL_STYLES) {
      const maps = createStyleSurfaceMaps(style);

      for (const tex of [maps.map, maps.bumpMap, maps.normalMap, maps.roughnessMap]) {
        expect(tex).toBeInstanceOf(THREE.Texture);
        expect(tex.wrapS).toBe(THREE.RepeatWrapping);
        expect(tex.wrapT).toBe(THREE.RepeatWrapping);
        expect(tex.generateMipmaps).toBe(true);
        expect(tex.minFilter).toBe(THREE.LinearMipmapLinearFilter);
      }

      disposeStyleSurfaceMaps(maps);
    }
  });

  it('caps texture anisotropy and updates live when the selector changes', () => {
    setAnisotropyHardwareMax(16);
    const maps = createStyleSurfaceMaps('art-deco');
    expect(maps.map.anisotropy).toBe(4);
    CITY_CONFIG.materials.anisotropyCap = '2';
    refreshTextureAnisotropy();
    expect(maps.map.anisotropy).toBe(2);
    expect(maps.normalMap.anisotropy).toBe(2);
    CITY_CONFIG.materials.anisotropyCap = 'max';
    refreshTextureAnisotropy();
    expect(maps.map.anisotropy).toBe(16);
    resetCityConfig();
    refreshTextureAnisotropy();
    expect(maps.map.anisotropy).toBe(4);
    disposeStyleSurfaceMaps(maps);
  });

  it('reuses one shared map set per style and enables normalMap + vertexColors on masonry materials', () => {
    const library = new ManhattanMaterialLibrary();
    for (const style of ARCHITECTURAL_STYLES) {
      const matSet = library.get(style);
      const maps = library.getSurfaceMaps(style);
      expect(matSet.wall.map).toBe(maps.map);
      expect(matSet.wall.normalMap).toBe(maps.normalMap);
      expect(matSet.wall.roughnessMap).toBe(maps.roughnessMap);
      expect(matSet.wall.vertexColors).toBe(true);
      expect(matSet.trim.vertexColors).toBe(true);
    }

    expect(library.get('art-deco').accent.metalness).toBeGreaterThanOrEqual(0.7);
    expect(library.get('international').mullion.metalness).toBeGreaterThanOrEqual(0.75);
    library.dispose();
  });
});

describe('metric UVs and baked vertex AO', () => {
  it('scales BoxGeometry UVs proportionally to real-world meters (1 repeat = 2.0m)', () => {
    const geom = new THREE.BoxGeometry(4, 6, 2);
    applyMetricBoxUVs(geom, 4, 6, 2, 2.0);
    const uvs = geom.getAttribute('uv');
    const norms = geom.getAttribute('normal');

    let maxUFront = 0;
    let maxVFront = 0;
    for (let i = 0; i < uvs.count; i++) {
      if (Math.abs(norms.getZ(i)) > 0.5) {
        maxUFront = Math.max(maxUFront, uvs.getX(i));
        maxVFront = Math.max(maxVFront, uvs.getY(i));
      }
    }
    expect(maxUFront).toBeCloseTo(2.0); // 4m / 2m
    expect(maxVFront).toBeCloseTo(3.0); // 6m / 2m
    geom.dispose();
  });

  it('strips hidden bottom faces from box geometry while preserving bounds and winding', () => {
    const box = stripHiddenBottomFaces(new THREE.BoxGeometry(1, 1, 1));
    expect(box.index?.count).toBe(30);
    box.computeBoundingBox();
    expect(box.boundingBox?.min.y).toBeCloseTo(-0.5, 5);
    expect(box.boundingBox?.max.y).toBeCloseTo(0.5, 5);
    const normals = box.getAttribute('normal');
    const index = box.getIndex()!;
    for (let i = 0; i < index.count; i++) {
      expect(normals.getY(index.getX(i))).toBeGreaterThanOrEqual(-0.5);
    }
    box.dispose();
  });

  it('bakes street-level grime, overhang darkening, and window recess AO into vertex colors', () => {
    const wall = createBoxPart(4, 5, 0.4, 0, 2.5, 0.2);
    applyBuildingVertexAO(wall, { groundGrime: true, grimeHeight: 3.5, grimeMin: 0.55 });

    const pos = wall.getAttribute('position');
    const col = wall.getAttribute('color');
    expect(col).toBeDefined();

    for (let i = 0; i < pos.count; i++) {
      const y = pos.getY(i);
      const brightness = col.getX(i);
      if (y <= 0.01) {
        expect(brightness).toBeCloseTo(0.55, 2);
      } else if (y >= 3.5) {
        expect(brightness).toBeCloseTo(1.0, 2);
      }
    }

    const recess = createBoxPart(2, 2, 0.2, 0, 1, 0.08);
    applyBuildingVertexAO(recess, { recessDarken: 0.7, recessMaxZ: 0.14 });
    const recessPos = recess.getAttribute('position');
    const recessCol = recess.getAttribute('color');
    for (let i = 0; i < recessPos.count; i++) {
      if (recessPos.getZ(i) <= 0.14) {
        expect(recessCol.getX(i)).toBeCloseTo(0.7, 2);
      } else {
        expect(recessCol.getX(i)).toBeCloseTo(1.0, 2);
      }
    }

    const merged = mergeBufferGeometries([wall, recess]);
    expect(merged.getAttribute('color').count).toBe(merged.getAttribute('position').count);
    merged.dispose();
  });
});
