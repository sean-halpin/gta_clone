import * as THREE from 'three';
import { CITY_CONFIG } from '../config/cityConfig';
import { computeNightFactor, injectAnalyticNightLighting } from '../lighting/analyticNightLighting';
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
  private readonly parkDummy = new THREE.Object3D();
  private readonly parkGeoms: {
    lawn: THREE.BoxGeometry;
    pathX: THREE.BoxGeometry;
    pathZ: THREE.BoxGeometry;
    wallH: THREE.BoxGeometry;
    wallV: THREE.BoxGeometry;
    trunk: THREE.CylinderGeometry;
    canopy: THREE.DodecahedronGeometry;
  };
  private readonly parkMats: {
    lawn: THREE.MeshStandardMaterial;
    path: THREE.MeshStandardMaterial;
    wall: THREE.MeshStandardMaterial;
    trunk: THREE.MeshStandardMaterial;
    canopy: THREE.MeshStandardMaterial;
  };

  constructor(config: CityConfig) {
    this.streetscape = new StreetscapeLibrary(config);
    this.buildingGenerator = new ManhattanBuildingGenerator();

    for (const style of ARCHITECTURAL_STYLES) {
      this.windowAssets.set(style, createSharedWindowStyleAssets(style));
    }

    const pad = Math.max(12, config.buildingSize - 1.2);
    this.parkGeoms = {
      lawn: new THREE.BoxGeometry(pad, 0.14, pad),
      pathX: new THREE.BoxGeometry(pad, 0.18, 3.0),
      pathZ: new THREE.BoxGeometry(3.0, 0.18, pad),
      wallH: new THREE.BoxGeometry(pad * 0.42, 0.55, 0.45),
      wallV: new THREE.BoxGeometry(0.45, 0.55, pad * 0.42),
      trunk: new THREE.CylinderGeometry(0.18, 0.28, 2.8, 6),
      canopy: new THREE.DodecahedronGeometry(2.35, 1),
    };
    this.parkMats = {
      lawn: injectAnalyticNightLighting(new THREE.MeshStandardMaterial({
        color: 0x456639, roughness: 0.94, metalness: 0.0, envMapIntensity: 0.45,
      }), { streetScale: 0.45, storefrontScale: 0.0 }),
      path: injectAnalyticNightLighting(new THREE.MeshStandardMaterial({
        color: 0x808388, roughness: 0.9, metalness: 0.0, envMapIntensity: 0.45,
      }), { streetScale: 0.5, storefrontScale: 0.0 }),
      wall: injectAnalyticNightLighting(new THREE.MeshStandardMaterial({
        color: 0x6c6e72, roughness: 0.88, metalness: 0.04, envMapIntensity: 0.5,
      }), { streetScale: 0.55, storefrontScale: 0.0 }),
      trunk: injectAnalyticNightLighting(new THREE.MeshStandardMaterial({
        color: 0x4a3829, roughness: 0.95, metalness: 0.0,
      }), { streetScale: 0.35, storefrontScale: 0.0 }),
      canopy: injectAnalyticNightLighting(new THREE.MeshStandardMaterial({
        color: 0x3b6332, roughness: 0.92, metalness: 0.0, envMapIntensity: 0.4,
      }), { streetScale: 0.35, storefrontScale: 0.0 }),
    };
  }

  private buildParkBlock(seed: number, buildingSize: number): THREE.Group {
    const park = new THREE.Group();
    park.name = 'park-plaza';
    const d = this.parkDummy;
    const addSingle = (name: string, geom: THREE.BufferGeometry, mat: THREE.Material, x: number, y: number, z: number) => {
      const m = new THREE.InstancedMesh(geom, mat, 1);
      m.name = name;
      m.castShadow = false;
      m.receiveShadow = true;
      d.position.set(x, y, z);
      d.rotation.set(0, 0, 0);
      d.scale.set(1, 1, 1);
      d.updateMatrix();
      m.setMatrixAt(0, d.matrix);
      m.computeBoundingSphere();
      park.add(m);
    };

    const half = Math.max(6, (buildingSize - 1.2) * 0.5);
    addSingle('park-lawn', this.parkGeoms.lawn, this.parkMats.lawn, 0, 0.07, 0);
    addSingle('park-path-x', this.parkGeoms.pathX, this.parkMats.path, 0, 0.09, 0);
    addSingle('park-path-z', this.parkGeoms.pathZ, this.parkMats.path, 0, 0.09, 0);

    // Low perimeter stone planter walls leaving open walkway entrances at the center.
    const wallMesh = new THREE.InstancedMesh(this.parkGeoms.wallH, this.parkMats.wall, 4);
    wallMesh.name = 'park-wall-h';
    wallMesh.castShadow = false;
    wallMesh.receiveShadow = true;
    const wallOffset = half * 0.58;
    [
      [-wallOffset, -half + 0.25], [wallOffset, -half + 0.25],
      [-wallOffset, half - 0.25], [wallOffset, half - 0.25],
    ].forEach(([wx, wz], i) => {
      d.position.set(wx, 0.275, wz);
      d.rotation.set(0, 0, 0);
      d.scale.set(1, 1, 1);
      d.updateMatrix();
      wallMesh.setMatrixAt(i, d.matrix);
    });
    wallMesh.computeBoundingSphere();
    park.add(wallMesh);

    const wallVMesh = new THREE.InstancedMesh(this.parkGeoms.wallV, this.parkMats.wall, 4);
    wallVMesh.name = 'park-wall-v';
    wallVMesh.castShadow = false;
    wallVMesh.receiveShadow = true;
    [
      [-half + 0.25, -wallOffset], [-half + 0.25, wallOffset],
      [half - 0.25, -wallOffset], [half - 0.25, wallOffset],
    ].forEach(([wx, wz], i) => {
      d.position.set(wx, 0.275, wz);
      d.rotation.set(0, 0, 0);
      d.scale.set(1, 1, 1);
      d.updateMatrix();
      wallVMesh.setMatrixAt(i, d.matrix);
    });
    wallVMesh.computeBoundingSphere();
    park.add(wallVMesh);

    // Four quadrant park trees with deterministic slight jitter & scale variety.
    const rng = createWindowRng(seed ^ 0x4f1bbcdc);
    const trunkMesh = new THREE.InstancedMesh(this.parkGeoms.trunk, this.parkMats.trunk, 4);
    const canopyMesh = new THREE.InstancedMesh(this.parkGeoms.canopy, this.parkMats.canopy, 8);
    trunkMesh.name = 'park-tree-trunk';
    canopyMesh.name = 'park-tree-canopy';
    trunkMesh.castShadow = false;
    trunkMesh.receiveShadow = true;
    canopyMesh.castShadow = false;
    canopyMesh.receiveShadow = true;
    const q = half * 0.56;
    const spots: [number, number][] = [[-q, -q], [q, -q], [-q, q], [q, q]];
    spots.forEach(([sx, sz], i) => {
      const tx = sx + (rng() - 0.5) * 1.4;
      const tz = sz + (rng() - 0.5) * 1.4;
      const s = 0.85 + rng() * 0.35;
      d.position.set(tx, 1.4 * s, tz);
      d.rotation.set(0, rng() * Math.PI * 2, 0);
      d.scale.set(s, s, s);
      d.updateMatrix();
      trunkMesh.setMatrixAt(i, d.matrix);

      d.position.set(tx, 3.6 * s, tz);
      d.scale.set(s, s * 0.9, s);
      d.updateMatrix();
      canopyMesh.setMatrixAt(i * 2, d.matrix);

      d.position.set(tx + (rng() - 0.5) * 1.1, 4.35 * s, tz + (rng() - 0.5) * 1.1);
      d.scale.set(s * 0.72, s * 0.68, s * 0.72);
      d.updateMatrix();
      canopyMesh.setMatrixAt(i * 2 + 1, d.matrix);
    });
    trunkMesh.computeBoundingSphere();
    canopyMesh.computeBoundingSphere();
    park.add(trunkMesh, canopyMesh);

    return park;
  }

  build(cell: CityCellData): THREE.Group {
    const group = new THREE.Group();
    group.name = `city-cell-${cell.key}`;
    group.position.set(cell.centerX, 0, cell.centerZ);

    // 1. Roadway asphalt (y=0.0m), road markings (y=0.01m), raised sidewalk (y=0.15m), and props.
    const streetGroup = this.streetscape.buildCellStreetscape(cell.building.seed);
    group.add(streetGroup);

    // 2. Building shell OR low-rise park/plaza seated cleanly on top of the raised sidewalk.
    const sidewalkH = CITY_CONFIG.streetscape.sidewalkHeight;
    if (cell.isPark) {
      const park = this.buildParkBlock(cell.building.seed, cell.building.widthBays * 4);
      park.position.y = sidewalkH;
      group.add(park);
      return group;
    }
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
        batch.addWindow(this.tmpPos, wp.rotY, rng, this.tmpWorldHashPos, cell.building.seed, wp.floorIndex, wp.bayIndex);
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
      if (assets.material.uniforms.uPaneWarpStrength) {
        assets.material.uniforms.uPaneWarpStrength.value = CITY_CONFIG.interiors.paneWarpStrength;
      }
      assets.material.uniforms.uNightFactor.value = nightFactor;
      assets.material.uniforms.uUnlitBrightness.value = CITY_CONFIG.interiors.unlitWindowBrightness;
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
    for (const geom of Object.values(this.parkGeoms)) geom.dispose();
    for (const mat of Object.values(this.parkMats)) mat.dispose();
  }
}
