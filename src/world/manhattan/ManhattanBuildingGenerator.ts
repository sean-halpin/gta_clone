import * as THREE from 'three';
import {
  type FacadePropGeometries,
  type MaterialSlot,
  type ModuleGeometrySet,
  type RoofPropGeometries,
  createBeltCourse,
  createCornerModule,
  createCrownModule,
  createEntranceBay,
  createFacadeProps,
  createRoofProps,
  createRusticatedWall,
  createSetbackCap,
  createSolidPier,
  createStorefrontBay,
  createWindowBay,
  disposeModuleSet,
} from './facadeFactories';
import { ManhattanMaterialLibrary, type StyleMaterialSet } from './materials';
import {
  ARCHITECTURAL_STYLES,
  type ArchitecturalStyle,
  METRIC,
  type ManhattanBuildingConfig,
  createSeededRandom,
} from './types';

export interface TierLayout {
  widthBays: number;
  depthBays: number;
  startY: number;
  floors: number;
  height: number;
}

interface StyleAssetCache {
  windowBay: ModuleGeometrySet;
  solidPier: ModuleGeometrySet;
  cornerOuter: ModuleGeometrySet;
  entranceBay: ModuleGeometrySet;
  storefrontBay: ModuleGeometrySet;
  rusticatedWall: ModuleGeometrySet;
  beltCourse: ModuleGeometrySet;
  setbackCap: ModuleGeometrySet;
  crownModule: ModuleGeometrySet;
  facadeProps: FacadePropGeometries;
  roofProps: RoofPropGeometries;
}

/**
 * Pure metric layout helper for tripartite composition (Base -> Shaft -> Setbacks).
 * Returns the vertical stack of tiers in meters.
 */
export function computeTierLayout(config: ManhattanBuildingConfig): {
  baseHeight: number;
  shaftTiers: TierLayout[];
  totalHeight: number;
} {
  const baseHeight = METRIC.baseFloorHeight;
  const shaftFloorsTotal = Math.max(1, config.floorCount - 1);
  const steps = Math.max(0, Math.min(config.setbackSteps, 3));

  const shaftTiers: TierLayout[] = [];
  let remainingFloors = shaftFloorsTotal;
  let currentY = baseHeight;
  let wBays = Math.max(2, config.widthBays);
  let dBays = Math.max(2, config.depthBays);

  // Split shaft floors across base tier + optional setback tiers.
  const tierCount = steps + 1;
  for (let t = 0; t < tierCount && remainingFloors > 0; t++) {
    const isLast = t === tierCount - 1;
    const minNextSize = Math.min(wBays, dBays) - 2;
    const floorsInTier = isLast
      ? remainingFloors
      : Math.max(1, Math.round(remainingFloors * (t === 0 ? 0.6 : 0.55)));

    const clampedFloors = Math.min(remainingFloors, floorsInTier);
    const height = clampedFloors * METRIC.shaftFloorHeight;

    shaftTiers.push({
      widthBays: wBays,
      depthBays: dBays,
      startY: currentY,
      floors: clampedFloors,
      height,
    });

    currentY += height;
    remainingFloors -= clampedFloors;

    if (!isLast && minNextSize >= 2) {
      wBays -= 2;
      dBays -= 2;
    } else if (!isLast && remainingFloors > 0) {
      // Cannot shrink further while staying >= 2 bays; merge remaining into last tier.
      const lastTier = shaftTiers[shaftTiers.length - 1];
      const extraH = remainingFloors * METRIC.shaftFloorHeight;
      lastTier.floors += remainingFloors;
      lastTier.height += extraH;
      currentY += extraH;
      remainingFloors = 0;
    }
  }

  return {
    baseHeight,
    shaftTiers,
    totalHeight: currentY,
  };
}

/**
 * Emits all transforms for a ModuleGeometrySet as THREE.InstancedMesh draw calls.
 */
function addInstancedModule(
  target: THREE.Group,
  name: string,
  moduleSet: ModuleGeometrySet,
  materials: StyleMaterialSet,
  matrices: THREE.Matrix4[],
): void {
  if (matrices.length === 0) return;

  for (const [slot, geometry] of Object.entries(moduleSet) as Array<
    [MaterialSlot, THREE.BufferGeometry]
  >) {
    if (!geometry) continue;
    const mesh = new THREE.InstancedMesh(geometry, materials[slot], matrices.length);
    mesh.name = `${name}-${slot}`;
    for (let i = 0; i < matrices.length; i++) {
      mesh.setMatrixAt(i, matrices[i]);
    }
    mesh.instanceMatrix.needsUpdate = true;
    mesh.frustumCulled = true;
    target.add(mesh);
  }
}

/**
 * Reusable procedural Manhattan building generator using metric grid math
 * (4.0m bay width, 5.0m base, 3.5m shaft) and instanced rendering.
 */
export class ManhattanBuildingGenerator {
  readonly materials: ManhattanMaterialLibrary;
  private readonly cache = new Map<ArchitecturalStyle, StyleAssetCache>();
  private readonly unitBoxGeometry = new THREE.BoxGeometry(1, 1, 1);
  private readonly litPaneGeometry = new THREE.PlaneGeometry(2.5, 1.95);
  private readonly blindGeometry = new THREE.PlaneGeometry(2.55, 1.0);
  private readonly dummy = new THREE.Object3D();

  constructor(materials?: ManhattanMaterialLibrary) {
    this.materials = materials ?? new ManhattanMaterialLibrary();

    for (const style of ARCHITECTURAL_STYLES) {
      this.cache.set(style, {
        windowBay: createWindowBay(style, 'standard'),
        solidPier: createSolidPier(style),
        cornerOuter: createCornerModule(style, false),
        entranceBay: createEntranceBay(style),
        storefrontBay: createStorefrontBay(style),
        rusticatedWall: createRusticatedWall(style),
        beltCourse: createBeltCourse(style),
        setbackCap: createSetbackCap(style),
        crownModule: createCrownModule(style),
        facadeProps: createFacadeProps(style),
        roofProps: createRoofProps(style),
      });
    }
  }

  /**
   * Builds a complete Manhattan-style building THREE.Group centered at (0, 0, 0) on ground Y = 0.
   */
  generate(config: ManhattanBuildingConfig): THREE.Group {
    const { style, seed } = config;
    const assets = this.cache.get(style)!;
    const matSet = this.materials.get(style);
    const rand = createSeededRandom(seed);
    const layout = computeTierLayout(config);

    const group = new THREE.Group();
    group.name = `manhattan-${style}-${seed}`;

    const bayW = METRIC.bayWidth;
    const floorH = METRIC.shaftFloorHeight;

    // Collect instanced transform matrices per module category.
    const entranceMatrices: THREE.Matrix4[] = [];
    const storefrontMatrices: THREE.Matrix4[] = [];
    const rusticatedMatrices: THREE.Matrix4[] = [];
    const beltMatrices: THREE.Matrix4[] = [];
    const windowMatrices: THREE.Matrix4[] = [];
    const pierMatrices: THREE.Matrix4[] = [];
    const cornerMatrices: THREE.Matrix4[] = [];
    const setbackCapMatrices: THREE.Matrix4[] = [];
    const crownMatrices: THREE.Matrix4[] = [];
    const litPaneMatrices: THREE.Matrix4[] = [];
    const blindMatrices: THREE.Matrix4[] = [];
    const fireEscapeMatrices: THREE.Matrix4[] = [];
    const acMatrices: THREE.Matrix4[] = [];
    const sconceMatrices: THREE.Matrix4[] = [];
    const flagpoleMatrices: THREE.Matrix4[] = [];

    const makeMatrix = (x: number, y: number, z: number, rotY: number, sy = 1): THREE.Matrix4 => {
      this.dummy.position.set(x, y, z);
      this.dummy.rotation.set(0, rotY, 0);
      this.dummy.scale.set(1, sy, 1);
      this.dummy.updateMatrix();
      return this.dummy.matrix.clone();
    };

    const forEachPerimeterBay = (
      wBays: number,
      dBays: number,
      fn: (faceIndex: number, bayIndex: number, bayCount: number, x: number, z: number, rotY: number) => void,
    ) => {
      const halfW = (wBays * bayW) / 2;
      const halfD = (dBays * bayW) / 2;

      // +Z face (front)
      for (let i = 0; i < wBays; i++) {
        fn(0, i, wBays, -halfW + (i + 0.5) * bayW, halfD, 0);
      }
      // -Z face (back)
      for (let i = 0; i < wBays; i++) {
        fn(1, i, wBays, halfW - (i + 0.5) * bayW, -halfD, Math.PI);
      }
      // +X face (right)
      for (let i = 0; i < dBays; i++) {
        fn(2, i, dBays, halfW, halfD - (i + 0.5) * bayW, Math.PI / 2);
      }
      // -X face (left)
      for (let i = 0; i < dBays; i++) {
        fn(3, i, dBays, -halfW, -halfD + (i + 0.5) * bayW, -Math.PI / 2);
      }
    };

    // ------------------------------------------------------------------
    // 1. Base Tier (y = 0, height = 5.0m)
    // ------------------------------------------------------------------
    const baseW = config.widthBays * bayW;
    const baseD = config.depthBays * bayW;
    const baseCore = new THREE.Mesh(this.unitBoxGeometry, matSet.baseWall);
    baseCore.scale.set(baseW - 0.1, layout.baseHeight, baseD - 0.1);
    baseCore.position.y = layout.baseHeight / 2;
    group.add(baseCore);

    forEachPerimeterBay(config.widthBays, config.depthBays, (face, i, count, x, z, rotY) => {
      const isCenter = i === Math.floor(count / 2);
      const isCornerBay = i === 0 || i === count - 1;
      const isFrontOrBack = face === 0 || face === 1;

      if (isFrontOrBack && isCenter) {
        entranceMatrices.push(makeMatrix(x, 0, z, rotY));
        // Flanking sconces at main entrance
        sconceMatrices.push(makeMatrix(x, 0, z, rotY));
      } else if (isCornerBay && style === 'beaux-arts') {
        rusticatedMatrices.push(makeMatrix(x, 0, z, rotY));
      } else {
        storefrontMatrices.push(makeMatrix(x, 0, z, rotY));
      }

      // Belt course separating Base from Shaft
      beltMatrices.push(makeMatrix(x, layout.baseHeight, z, rotY));
    });

    // ------------------------------------------------------------------
    // 2. Shaft Tiers & Optional Setbacks
    // ------------------------------------------------------------------
    layout.shaftTiers.forEach((tier, tierIndex) => {
      const tierW = tier.widthBays * bayW;
      const tierD = tier.depthBays * bayW;
      const halfW = tierW / 2;
      const halfD = tierD / 2;

      // Solid opaque interior core so no gaps show behind window recesses.
      const core = new THREE.Mesh(this.unitBoxGeometry, matSet.wall);
      core.scale.set(tierW - 0.12, tier.height, tierD - 0.12);
      core.position.y = tier.startY + tier.height / 2;
      group.add(core);

      // Roof cap slab at top of each tier, inset slightly inside parapet walls to avoid side Z-fighting.
      const roof = new THREE.Mesh(this.unitBoxGeometry, matSet.roof);
      roof.scale.set(tierW - 0.08, 0.32, tierD - 0.08);
      roof.position.y = tier.startY + tier.height - 0.14;
      group.add(roof);

      const isTopTier = tierIndex === layout.shaftTiers.length - 1;

      // Corner modules stacked across the tier height.
      for (let f = 0; f < tier.floors; f++) {
        const fy = tier.startY + f * floorH;
        cornerMatrices.push(makeMatrix(-halfW, fy, halfD, 0));
        cornerMatrices.push(makeMatrix(halfW, fy, halfD, 0));
        cornerMatrices.push(makeMatrix(-halfW, fy, -halfD, 0));
        cornerMatrices.push(makeMatrix(halfW, fy, -halfD, 0));
      }

      // Choose a fire-escape bay column for Beaux-Arts rear/side facades.
      const fireEscapeSideFace = 2 + (Math.floor(rand() * 2)); // +X or -X
      const fireEscapeBayIndex = Math.floor(tier.depthBays / 2);

      forEachPerimeterBay(tier.widthBays, tier.depthBays, (face, i, count, x, z, rotY) => {
        for (let f = 0; f < tier.floors; f++) {
          const fy = tier.startY + f * floorH;
          windowMatrices.push(makeMatrix(x, fy, z, rotY));

          // Vertical solid piers between adjacent bays
          if (i < count - 1) {
            const offset = bayW / 2;
            const px = x + Math.cos(rotY) * offset;
            const pz = z - Math.sin(rotY) * offset;
            pierMatrices.push(makeMatrix(px, fy, pz, rotY));
          }

          // Seeded emissive lit window pane variation (~18% lit)
          if (rand() < 0.18) {
            const litDummy = new THREE.Object3D();
            litDummy.position.set(
              x + Math.sin(rotY) * 0.145,
              fy + 1.98,
              z + Math.cos(rotY) * 0.145,
            );
            litDummy.rotation.set(0, rotY, 0);
            litDummy.updateMatrix();
            litPaneMatrices.push(litDummy.matrix.clone());
          } else if (rand() < 0.35) {
            // Randomized interior blind drop height
            const blindHeight = 0.25 + rand() * 0.9;
            const blindDummy = new THREE.Object3D();
            blindDummy.position.set(
              x + Math.sin(rotY) * 0.138,
              fy + 2.95 - blindHeight / 2,
              z + Math.cos(rotY) * 0.138,
            );
            blindDummy.rotation.set(0, rotY, 0);
            blindDummy.scale.set(1, blindHeight, 1);
            blindDummy.updateMatrix();
            blindMatrices.push(blindDummy.matrix.clone());
          }

          // Secondary breakup props: fire escapes, AC units, flagpoles
          if (style === 'beaux-arts' && face === fireEscapeSideFace && i === fireEscapeBayIndex && f < tier.floors - 1) {
            fireEscapeMatrices.push(makeMatrix(x, fy, z, rotY));
          } else if (style !== 'international' && rand() < 0.08) {
            acMatrices.push(makeMatrix(x, fy, z, rotY));
          }

          if (face === 0 && i === Math.floor(count / 2) && f === 1 && tierIndex === 0 && style !== 'international') {
            flagpoleMatrices.push(makeMatrix(x, fy, z, rotY));
          }

          // Periodic belt course every 6 floors on taller shafts
          if (f > 0 && f % 6 === 0 && style !== 'international') {
            beltMatrices.push(makeMatrix(x, fy, z, rotY));
          }
        }

        // Top of tier: final crown cornice on top tier, clean setback parapet cap on lower tiers.
        // Never emit both on the same perimeter bay to avoid overlapping parapet geometry.
        const topY = tier.startY + tier.height;
        if (isTopTier) {
          crownMatrices.push(makeMatrix(x, topY, z, rotY));
        } else {
          setbackCapMatrices.push(makeMatrix(x, topY, z, rotY));
        }
      });
    });

    // ------------------------------------------------------------------
    // 3. Emit Instanced Meshes
    // ------------------------------------------------------------------
    addInstancedModule(group, 'entrance', assets.entranceBay, matSet, entranceMatrices);
    addInstancedModule(group, 'storefront', assets.storefrontBay, matSet, storefrontMatrices);
    addInstancedModule(group, 'rusticated', assets.rusticatedWall, matSet, rusticatedMatrices);
    addInstancedModule(group, 'belt', assets.beltCourse, matSet, beltMatrices);
    addInstancedModule(group, 'window', assets.windowBay, matSet, windowMatrices);
    addInstancedModule(group, 'pier', assets.solidPier, matSet, pierMatrices);
    addInstancedModule(group, 'corner', assets.cornerOuter, matSet, cornerMatrices);
    addInstancedModule(group, 'setback-cap', assets.setbackCap, matSet, setbackCapMatrices);
    addInstancedModule(group, 'crown', assets.crownModule, matSet, crownMatrices);

    if (litPaneMatrices.length > 0) {
      const litMesh = new THREE.InstancedMesh(this.litPaneGeometry, matSet.glassLit, litPaneMatrices.length);
      litMesh.name = 'window-lit-panes';
      for (let i = 0; i < litPaneMatrices.length; i++) {
        litMesh.setMatrixAt(i, litPaneMatrices[i]);
      }
      litMesh.instanceMatrix.needsUpdate = true;
      group.add(litMesh);
    }

    if (blindMatrices.length > 0) {
      const blindMesh = new THREE.InstancedMesh(this.blindGeometry, matSet.blind, blindMatrices.length);
      blindMesh.name = 'window-blinds';
      for (let i = 0; i < blindMatrices.length; i++) {
        blindMesh.setMatrixAt(i, blindMatrices[i]);
      }
      blindMesh.instanceMatrix.needsUpdate = true;
      group.add(blindMesh);
    }

    // Facade secondary props
    addInstancedModule(group, 'prop-fire-escape', assets.facadeProps.fireEscape, matSet, fireEscapeMatrices);
    addInstancedModule(group, 'prop-ac', assets.facadeProps.acUnit, matSet, acMatrices);
    addInstancedModule(group, 'prop-sconce', assets.facadeProps.wallSconce, matSet, sconceMatrices);
    addInstancedModule(group, 'prop-flagpole', assets.facadeProps.flagpole, matSet, flagpoleMatrices);

    // ------------------------------------------------------------------
    // 4. Rooftop Props on the Top Tier
    // ------------------------------------------------------------------
    const topTier = layout.shaftTiers[layout.shaftTiers.length - 1];
    const roofY = layout.totalHeight;
    const roofRadiusX = Math.max(2, (topTier.widthBays * bayW) / 2 - 4.0);
    const roofRadiusZ = Math.max(2, (topTier.depthBays * bayW) / 2 - 4.0);

    addInstancedModule(group, 'roof-bulkhead', assets.roofProps.bulkhead, matSet, [
      makeMatrix(0, roofY, 0, 0),
    ]);

    if (style !== 'international' && rand() < 0.7) {
      addInstancedModule(group, 'roof-water-tower', assets.roofProps.waterTower, matSet, [
        makeMatrix((rand() > 0.5 ? 1 : -1) * roofRadiusX * 0.65, roofY, (rand() > 0.5 ? 1 : -1) * roofRadiusZ * 0.65, 0),
      ]);
    }

    const hvacCount = 1 + Math.floor(rand() * 2);
    const hvacMatrices: THREE.Matrix4[] = [];
    for (let i = 0; i < hvacCount; i++) {
      hvacMatrices.push(
        makeMatrix(
          (rand() - 0.5) * roofRadiusX * 1.1,
          roofY,
          (rand() - 0.5) * roofRadiusZ * 1.1,
          rand() * Math.PI,
        ),
      );
    }
    addInstancedModule(group, 'roof-hvac', assets.roofProps.hvac, matSet, hvacMatrices);

    if ((style === 'art-deco' && topTier.floors >= 5) || rand() < 0.25) {
      addInstancedModule(group, 'roof-spire', assets.roofProps.spire, matSet, [
        makeMatrix(0, roofY + 3.4, 0, 0),
      ]);
    }

    return group;
  }

  dispose(): void {
    this.unitBoxGeometry.dispose();
    this.litPaneGeometry.dispose();
    this.blindGeometry.dispose();
    for (const assets of this.cache.values()) {
      disposeModuleSet(assets.windowBay);
      disposeModuleSet(assets.solidPier);
      disposeModuleSet(assets.cornerOuter);
      disposeModuleSet(assets.entranceBay);
      disposeModuleSet(assets.storefrontBay);
      disposeModuleSet(assets.rusticatedWall);
      disposeModuleSet(assets.beltCourse);
      disposeModuleSet(assets.setbackCap);
      disposeModuleSet(assets.crownModule);
      disposeModuleSet(assets.facadeProps.fireEscape);
      disposeModuleSet(assets.facadeProps.acUnit);
      disposeModuleSet(assets.facadeProps.wallSconce);
      disposeModuleSet(assets.facadeProps.flagpole);
      disposeModuleSet(assets.roofProps.waterTower);
      disposeModuleSet(assets.roofProps.bulkhead);
      disposeModuleSet(assets.roofProps.hvac);
      disposeModuleSet(assets.roofProps.spire);
    }
    this.cache.clear();
    this.materials.dispose();
  }
}
