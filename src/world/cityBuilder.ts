import * as THREE from 'three';
import { CITY_CONFIG } from '../config/cityConfig';
import { computeNightFactor } from '../lighting/analyticNightLighting';
import { type CityConfig } from './config';
import type { CityCellData } from './cityLayout';
import {
  ManhattanBuildingGenerator,
  type WindowPlacement,
} from './manhattan/ManhattanBuildingGenerator';
import {
  type SharedWindowStyleAssets,
  StyleWindowBatch,
  createSharedWindowStyleAssets,
  createWindowRng,
  disposeSharedWindowStyleAssets,
} from './manhattan/interiorWindows';
import { ARCHITECTURAL_STYLES, type ArchitecturalStyle } from './manhattan/types';

import {
  StreetscapeLibrary,
} from './streetscape';

/**
 * Owns shared streetscape geometry/materials, shared per-style window shader/atlas assets,
 * and the reusable ManhattanBuildingGenerator. Each built chunk mounts BOTH its streetscape,
 * its building shell (seated at y = 0.15m), and its frustum-culled per-style window InstancedMesh
 * in the same synchronous group.
 */
export class CityCellBuilder {
  private readonly streetscape: StreetscapeLibrary;
  private readonly buildingGenerator: ManhattanBuildingGenerator;
  private readonly windowAssets = new Map<ArchitecturalStyle, SharedWindowStyleAssets>();
  private readonly tmpPos = new THREE.Vector3();
  private readonly tmpWorldHashPos = new THREE.Vector3();

  constructor(config: CityConfig) {
    this.streetscape = new StreetscapeLibrary(config);
    this.buildingGenerator = new ManhattanBuildingGenerator();

    for (const style of ARCHITECTURAL_STYLES) {
      this.windowAssets.set(style, createSharedWindowStyleAssets(style));
    }
  }

  build(cell: CityCellData): THREE.Group {
    const group = new THREE.Group();
    group.name = `city-cell-${cell.key}`;
    group.position.set(cell.centerX, 0, cell.centerZ);

    // 1. Roadway asphalt (y=0.0m), road markings (y=0.01m), raised sidewalk (y=0.15m), and props.
    const streetGroup = this.streetscape.buildCellStreetscape(cell.building.seed);
    group.add(streetGroup);

    // 2. Building shell seated cleanly on top of the raised sidewalk.
    const sidewalkH = CITY_CONFIG.streetscape.sidewalkHeight;
    const windows: WindowPlacement[] = [];
    const building = this.buildingGenerator.generate(cell.building, windows);
    building.position.y = sidewalkH;
    group.add(building);

    // 3. Build chunk-local window InstancedMesh batches (raised by sidewalkHeight to match building).
    if (windows.length > 0) {
      const styleBatches = new Map<ArchitecturalStyle, StyleWindowBatch>();
      const rng = createWindowRng(cell.building.seed ^ 0x9e3779b9);

      for (const wp of windows) {
        let batch = styleBatches.get(wp.style);
        if (!batch) {
          batch = new StyleWindowBatch(wp.style, this.windowAssets.get(wp.style));
          styleBatches.set(wp.style, batch);
        }
        this.tmpPos.set(wp.x, wp.y + sidewalkH, wp.z);
        this.tmpWorldHashPos.set(cell.centerX + wp.x, wp.y + sidewalkH, cell.centerZ + wp.z);
        batch.addWindow(this.tmpPos, wp.rotY, rng, this.tmpWorldHashPos);
      }

      for (const batch of styleBatches.values()) {
        const mesh = batch.finalize();
        if (mesh) {
          mesh.userData.cellKey = cell.key;
          group.add(mesh);
        }
        // Only clears batch arrays; shared geometry/material/texture stay alive.
        batch.dispose();
      }
    }

    return group;
  }

  /**
   * Releases ONLY chunk-specific InstancedMesh instance buffers when unloading a chunk.
   * Shared style geometries, materials, and procedural textures remain alive.
   */
  disposeCell(group: THREE.Group): void {
    group.traverse((obj) => {
      if (obj instanceof THREE.InstancedMesh) {
        if (obj.name.startsWith('interior-windows-')) {
          obj.geometry.dispose();
        }
        obj.dispose();
      }
    });
  }

  rebuildCaches(): void {
    this.streetscape.rebuildSidewalkGeometry();
    this.buildingGenerator.rebuildBaseCaches();
  }

  applyLiveConfig(): void {
    const nightFactor = computeNightFactor();
    const skyCol = new THREE.Color(CITY_CONFIG.skyDome.horizonColor);
    const ambientVal = THREE.MathUtils.lerp(0.14, 0.03, nightFactor);

    for (const assets of this.windowAssets.values()) {
      assets.material.uniforms.uRoomDepth.value = CITY_CONFIG.interiors.roomDepth;
      assets.material.uniforms.uFresnelStrength.value = CITY_CONFIG.interiors.glassReflection;
      assets.material.uniforms.uGlassWarping.value = CITY_CONFIG.ultraRealism.glassWarping;
      assets.material.uniforms.uNightFactor.value = nightFactor;
      assets.material.uniforms.uLitBrightness.value = CITY_CONFIG.interiors.litWindowBrightness;
      assets.material.uniforms.uUnlitBrightness.value = CITY_CONFIG.interiors.unlitWindowBrightness;
      assets.material.uniforms.uColorTempVariation.value = CITY_CONFIG.interiors.colorTempVariation
        ? 1.0
        : 0.0;
      assets.material.uniforms.uDitherFadeEnabled.value = CITY_CONFIG.streaming.ditherFadeEnabled
        ? 1.0
        : 0.0;
      assets.material.uniforms.uShaderWindowTrim.value = CITY_CONFIG.streaming.shaderWindowTrim
        ? 1.0
        : 0.0;
      assets.material.uniforms.uWindowRecessDepth.value = CITY_CONFIG.interiors.windowRecessDepth;
      assets.material.uniforms.uMullionBevelStrength.value =
        CITY_CONFIG.interiors.mullionBevelStrength;
      assets.material.uniforms.uBlindParallaxOffset.value =
        CITY_CONFIG.interiors.blindParallaxOffset;
      assets.material.uniforms.uMullionShadowStrength.value =
        CITY_CONFIG.interiors.mullionShadowStrength;
      assets.material.uniforms.uSkyColor.value.copy(skyCol);
      assets.material.uniforms.uAmbientColor.value.setRGB(ambientVal, ambientVal * 1.05, ambientVal * 1.2);
    }
    this.streetscape.applyLiveConfig();
    this.buildingGenerator.applyLiveConfig();
  }

  dispose(): void {
    this.streetscape.dispose();
    this.buildingGenerator.dispose();
    for (const assets of this.windowAssets.values()) {
      disposeSharedWindowStyleAssets(assets);
    }
    this.windowAssets.clear();
  }
}
