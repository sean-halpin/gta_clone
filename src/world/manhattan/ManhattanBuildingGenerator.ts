import * as THREE from 'three';
import { CITY_CONFIG } from '../../config/cityConfig';
import {
  computeNightFactor,
  injectAnalyticNightLighting,
  getIlluminatedCrownMaterial,
} from '../../lighting/analyticNightLighting';
import { SlotOccupancyTracker } from '../../debug/overlapDetector';
import {
  type FacadePropGeometries,
  type MaterialSlot,
  type ModuleGeometrySet,
  type RoofPropGeometries,
  createBeltCornerCap,
  createBeltCourse,
  createCornerModule,
  createCrownCornerCap,
  createCrownModule,
  createEntranceBay,
  createFacadeProps,
  createRoofProps,
  createRusticatedWall,
  createSetbackCap,
  createSetbackCornerCap,
  createSolidPier,
  createSpandrelColumn,
  createStorefrontBay,
  createWindowBay,
  disposeModuleSet,
} from './facadeFactories';
import { ensureSequentialIndex, ensureVertexColors, stripHiddenBottomFaces, stripHiddenTopFaces } from './geometryUtils';
import {
  StyleWindowBatch,
  createStorefrontInteriorTexture,
  createStorefrontWindowMaterial,
  getWindowCenterY,
  getWindowPlaneOffset,
} from './interiorWindows';
import { getFacadeBayIndex, WINDOW_BLUEPRINT } from '../../lighting/facadeLighting';
import { ManhattanMaterialLibrary, type StyleMaterialSet } from './materials';
import {
  ARCHITECTURAL_STYLES,
  type ArchitecturalStyle,
  METRIC,
  type ManhattanBuildingConfig,
  createSeededRandom,
} from './types';

export interface WindowPlacement {
  x: number;
  y: number;
  z: number;
  rotY: number;
  style: ArchitecturalStyle;
  floorIndex: number;
  bayIndex: number;
}

export type ArtDecoCrownType = 'parapet' | 'ziggurat' | 'spire';

export interface ArtDecoCrownDecision {
  type: ArtDecoCrownType;
  /** Number of stepped ornamental tiers (1 or 2) for ziggurat caps and spire bases. */
  baseTierCount: number;
  /** Needle spire height in meters (8.0 to 22.0) when type === 'spire'. */
  spireHeight: number;
  /** Tapered needle spire base radius in meters, proportional to top tier width. */
  spireRadius: number;
}

export const ART_DECO_SPIRE_MIN_FLOORS = 28;
export const ART_DECO_SPIRE_PROBABILITY = 0.15;

export interface ArtDecoCrownConfig {
  spireMinFloors: number;
  spireProbability: number;
  spireMinHeight: number;
  spireMaxHeight: number;
  zigguratProbability: number;
}

/**
 * Pure skyline-hierarchy selector for Art Deco roof terminations:
 * - Low/mid-rise (< spireMinFloors): never spawns spires.
 * - Tall landmark towers (>= spireMinFloors): rare needle spire, ziggurat cap, or parapet + bulkhead.
 */
export function chooseArtDecoCrown(
  floorCount: number,
  rng: () => number,
  topTierWidth: number,
  crownCfg: ArtDecoCrownConfig = CITY_CONFIG.crowns,
): ArtDecoCrownDecision {
  const roll = rng();
  const minF = crownCfg.spireMinFloors;
  const spireProb = crownCfg.spireProbability;
  const ziggProb = crownCfg.zigguratProbability;

  if (floorCount >= minF && roll < spireProb) {
    const baseTierCount = rng() < 0.5 ? 1 : 2;
    const minH = crownCfg.spireMinHeight;
    const maxH = Math.max(minH + 0.5, crownCfg.spireMaxHeight);
    const spireHeight = minH + rng() * (maxH - minH);
    const spireRadius = Math.max(0.28, topTierWidth * (0.025 + rng() * 0.015));
    return { type: 'spire', baseTierCount, spireHeight, spireRadius };
  }

  const zigguratThreshold = floorCount >= minF ? spireProb + ziggProb : ziggProb + 0.03;
  if (roll < zigguratThreshold) {
    return {
      type: 'ziggurat',
      baseTierCount: rng() < 0.5 ? 1 : 2,
      spireHeight: 0,
      spireRadius: 0,
    };
  }

  return { type: 'parapet', baseTierCount: 0, spireHeight: 0, spireRadius: 0 };
}

export interface CrownBoxSpec {
  offsetX: number;
  bottomY: number;
  height: number;
  offsetZ: number;
  width: number;
  depth: number;
  /** True for dark/metallic spires or trim accents, false for primary wall/masonry crowns. */
  isSpireOrTrim?: boolean;
  illuminated?: boolean;
}

/**
 * Pure deterministic rooftop crown/bulkhead/spire silhouette spec shared by both
 * ManhattanBuildingGenerator and HorizonImpostorManager so distant impostors
 * match close-up 3D skyline silhouettes 1:1.
 */
export function computeRooftopSilhouetteBoxes(
  config: ManhattanBuildingConfig,
  layout: { totalHeight: number; shaftTiers: TierLayout[] },
  crownCfg: ArtDecoCrownConfig & { enabled?: boolean } = CITY_CONFIG.crowns,
): CrownBoxSpec[] {
  const boxes: CrownBoxSpec[] = [];
  const topTier = layout.shaftTiers[layout.shaftTiers.length - 1];
  const roofY = layout.totalHeight + 0.02;
  const topX = topTier.offsetX;
  const topZ = topTier.offsetZ;
  const topW = topTier.widthBays * METRIC.bayWidth;
  const topD = topTier.depthBays * METRIC.bayWidth;
  const crownRand = createSeededRandom(config.seed ^ 0x3c6ef372);

  // Match real setbackCap parapet ledges on every lower tier (zero missing terrace silhouette).
  const setbackH = config.style === 'international' ? 1.02 : 1.23;
  const setbackPad = config.style === 'international' ? 0.68 : 0.78;
  for (let t = 0; t < layout.shaftTiers.length - 1; t++) {
    const tier = layout.shaftTiers[t];
    boxes.push({
      offsetX: tier.offsetX,
      bottomY: tier.startY + tier.height,
      height: setbackH,
      offsetZ: tier.offsetZ,
      width: tier.widthBays * METRIC.bayWidth + setbackPad,
      depth: tier.depthBays * METRIC.bayWidth + setbackPad,
      isSpireOrTrim: true,
    });
  }

  if (config.style === 'art-deco') {
    // Match real Art Deco crownModule parapet wall + stepped vertical fins (y: 0..2.30m).
    boxes.push({
      offsetX: topX,
      bottomY: roofY,
      height: 2.05,
      offsetZ: topZ,
      width: topW + 0.88,
      depth: topD + 0.88,
      isSpireOrTrim: true,
    });
    if (crownCfg.enabled === false) {
      boxes.push({ offsetX: topX, bottomY: roofY, height: 3.4, offsetZ: topZ, width: 5.6, depth: 5.2 });
      return boxes;
    }
    const crown = chooseArtDecoCrown(config.floorCount, crownRand, topW, crownCfg);
    if (crown.type === 'parapet') {
      boxes.push({ offsetX: topX, bottomY: roofY, height: 3.4, offsetZ: topZ, width: 5.6, depth: 5.2 });
    } else if (crown.type === 'ziggurat') {
      let cursorY = roofY;
      let span = Math.min(topW, topD) * 0.56;
      for (let t = 0; t < crown.baseTierCount; t++) {
        const tierH = 2.1 + crownRand() * 0.9;
        boxes.push({ illuminated: true, offsetX: topX, bottomY: cursorY, height: tierH, offsetZ: topZ, width: span, depth: span });
        cursorY += tierH;
        span *= 0.68;
      }
      const capH = 1.6 + crownRand() * 1.4;
      boxes.push({
        illuminated: true,
        offsetX: topX,
        bottomY: cursorY,
        height: capH,
        offsetZ: topZ,
        width: span * 1.02,
        depth: span * 1.02,
        isSpireOrTrim: true,
      });
    } else {
      let cursorY = roofY;
      let radius = Math.min(topW, topD) * 0.24;
      for (let t = 0; t < crown.baseTierCount; t++) {
        const tierH = 2.6 + crownRand() * 1.2;
        boxes.push({
          illuminated: true,
        offsetX: topX,
          bottomY: cursorY,
          height: tierH,
          offsetZ: topZ,
          width: radius * 1.8,
          depth: radius * 1.8,
        });
        cursorY += tierH;
        radius *= 0.62;
      }
      const spireSpan = Math.max(0.75, crown.spireRadius * 1.7);
      boxes.push({
        illuminated: true,
        offsetX: topX,
        bottomY: cursorY,
        height: crown.spireHeight,
        offsetZ: topZ,
        width: spireSpan,
        depth: spireSpan,
        isSpireOrTrim: true,
      });
    }
  } else {
    if (config.style === 'beaux-arts') {
      // Match real Beaux-Arts crownModule frieze/parapet wall (y: 0.15..2.10m, z: 0..0.44m)
      // and overhanging cornice slab (y: 0.82..1.22m, z: -0.04..1.32m).
      boxes.push({
        offsetX: topX,
        bottomY: roofY + 0.15,
        height: 1.95,
        offsetZ: topZ,
        width: topW + 0.88,
        depth: topD + 0.88,
        isSpireOrTrim: false,
      });
      boxes.push({
        offsetX: topX,
        bottomY: roofY + 0.82,
        height: 0.40,
        offsetZ: topZ,
        width: topW + 2.64,
        depth: topD + 2.64,
        isSpireOrTrim: true,
      });
    } else {
      // Match real International coping parapet (y: 0..1.26m, z: 0..0.30m).
      boxes.push({
        offsetX: topX,
        bottomY: roofY,
        height: 1.26,
        offsetZ: topZ,
        width: topW + 0.60,
        depth: topD + 0.60,
        isSpireOrTrim: true,
      });
    }
    boxes.push({ offsetX: topX, bottomY: roofY, height: 3.4, offsetZ: topZ, width: 5.6, depth: 5.2 });
    if (config.style === 'international' && crownRand() < 0.3) {
      boxes.push({
        offsetX: topX,
        bottomY: roofY + 3.63,
        height: 9.0,
        offsetZ: topZ,
        width: 0.75,
        depth: 0.75,
        isSpireOrTrim: true,
      });
    }
  }
  return boxes;
}

export interface TierLayout {
  widthBays: number;
  depthBays: number;
  /** Horizontal offset in meters allowing asymmetric street-facing setbacks. */
  offsetX: number;
  offsetZ: number;
  startY: number;
  floors: number;
  height: number;
}

interface StyleAssetCache {
  windowBay: ModuleGeometrySet;
  spandrelColumn: ModuleGeometrySet;
  solidPier: ModuleGeometrySet;
  cornerOuter: ModuleGeometrySet;
  entranceBay: ModuleGeometrySet;
  storefrontBay: ModuleGeometrySet;
  rusticatedWall: ModuleGeometrySet;
  beltCourse: ModuleGeometrySet;
  beltCornerCap: ModuleGeometrySet;
  setbackCap: ModuleGeometrySet;
  setbackCornerCap: ModuleGeometrySet;
  crownModule: ModuleGeometrySet;
  crownCornerCap: ModuleGeometrySet;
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
  // Favor taller lower/main shafts so buildings don't read like uniform wedding cakes.
  const tierCount = steps + 1;
  let offsetX = 0;
  let offsetZ = 0;
  const rand = createSeededRandom(config.seed ^ 0x5f3759df);
  const asymmetricFrontBias = config.style === 'art-deco' && rand() < 0.75 ? -1 : 0;

  for (let t = 0; t < tierCount && remainingFloors > 0; t++) {
    const isLast = t === tierCount - 1;
    const minNextSize = Math.min(wBays, dBays) - 2;
    const ratio = t === 0 ? 0.58 : t === 1 ? 0.62 : 0.5;
    const floorsInTier = isLast
      ? remainingFloors
      : Math.max(2, Math.round(remainingFloors * ratio));

    const clampedFloors = Math.min(remainingFloors, floorsInTier);
    const height = clampedFloors * METRIC.shaftFloorHeight;

    shaftTiers.push({
      widthBays: wBays,
      depthBays: dBays,
      offsetX,
      offsetZ,
      startY: currentY,
      floors: clampedFloors,
      height,
    });

    currentY += height;
    remainingFloors -= clampedFloors;

    if (!isLast && minNextSize >= 2) {
      // Step inward by 2 bays normally, or asymmetrically deeper away from the street face (+Z).
      const shrinkW = 2;
      const shrinkD = 2;
      wBays -= shrinkW;
      dBays -= shrinkD;

      if (asymmetricFrontBias !== 0) {
        // Shift upper tier toward rear (-Z) by 0.5 bay (2.0m) so the front setback terrace is deeper.
        // Lower tier extends from offsetZ - dBays/2*bayW to offsetZ + dBays/2*bayW, keeping it strictly inside.
        offsetZ -= METRIC.bayWidth * 0.5;
      }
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
  castShadow = true,
  receiveShadow = true,
  illuminated = false,
): void {
  if (matrices.length === 0) return;

  for (const [slot, geometry] of Object.entries(moduleSet) as Array<
    [MaterialSlot, THREE.BufferGeometry]
  >) {
    if (!geometry) continue;
    const mesh = new THREE.InstancedMesh(geometry, illuminated ? getIlluminatedCrownMaterial(materials[slot]) : materials[slot], matrices.length);
    mesh.name = `${name}-${slot}`;
    if (name.startsWith('roof-')) mesh.userData.distanceFadeColor = materials.roof.color;
    else if (name.startsWith('window-') || name.startsWith('facade-')) {
      mesh.userData.distanceFadeColor = materials.wall.color;
    }
    mesh.castShadow = castShadow;
    mesh.receiveShadow = receiveShadow;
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
const AWNING_PALETTE = [
  0x6b1d24, // Deep burgundy
  0x1b2d45, // Navy
  0x183b2c, // Forest green
  0x2b2e33, // Charcoal
] as const;

export const FAA_BEACON_UNIFORMS = {
  uTime: { value: 0.0 },
  uNightFactor: { value: 0.0 },
};

function createShadedCoreBoxGeometry(): THREE.BufferGeometry {
  // Subdivided 1x4x1 unit box with baked top cornice overhang & bottom belt-course contact AO (0.72)
  // so distant low-poly building shells keep identical vertical architectural rhythm from 350m to 10m.
  const geom = ensureVertexColors(stripHiddenBottomFaces(new THREE.BoxGeometry(1, 1, 1, 1, 4, 1)));
  const pos = geom.getAttribute('position');
  const norm = geom.getAttribute('normal');
  const col = geom.getAttribute('color');
  for (let i = 0; i < pos.count; i++) {
    const ny = Math.abs(norm.getY(i));
    if (ny > 0.5) continue; // Keep roof/bottom faces un-darkened
    const y = pos.getY(i) + 0.5; // 0..1
    let ao = 1.0;
    if (y > 0.88) ao = 0.72; // Under-cornice shadow band
    else if (y < 0.12) ao = 0.76; // Base/belt-course contact shadow band
    else if (Math.abs(y - 0.5) < 0.05) ao = 0.88; // Mid-shaft setback rhythm
    col.setXYZ(i, ao, ao, ao);
  }
  col.needsUpdate = true;
  return geom;
}

function createShadedShaftCoreGeometry(): THREE.BufferGeometry {
  // Strip both hidden horizontal caps: the bottom sits inside the podium/ground
  // and the top is fully covered by building-roof-slab (which casts shadows and
  // extends 0.02m wider on each side). Eliminating the 0.02m core/roof separation
  // prevents high-altitude top-down Z-fighting with zero shadow leaks.
  return stripHiddenTopFaces(createShadedCoreBoxGeometry());
}

const FASCIA_SIGN_TINTS = [
  0xefd7a8, // warm bodega cream
  0xe3a86b, // diner amber-gold
  0x9ad4b5, // pharmacy sage-mint
  0xe5988a, // pizza terracotta-red
  0x9eb8d6, // laundry/dry-clean steel blue
  0xdcc292, // bakery warm gold
] as const;

function createFasciaSignAtlasTexture(): THREE.Texture {
  if (typeof document === 'undefined') {
    const data = new Uint8Array([255, 240, 200, 255]);
    const tex = new THREE.DataTexture(data, 1, 1, THREE.RGBAFormat);
    tex.needsUpdate = true;
    return tex;
  }
  const w = 512;
  const h = 96;
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d');
  if (ctx) {
    // Classic backlit NYC storefront fascia signbox (dark anodized frame, soft warm diffuser, crisp lettering).
    ctx.fillStyle = '#181a1f';
    ctx.fillRect(0, 0, w, h);
    ctx.fillStyle = '#efe6d2';
    ctx.fillRect(6, 6, w - 12, h - 12);
    ctx.strokeStyle = '#6e2824';
    ctx.lineWidth = 4;
    ctx.strokeRect(10, 10, w - 20, h - 20);
    ctx.fillStyle = '#1d2128';
    ctx.font = 'bold 38px "Arial Narrow", "Helvetica Neue", Arial, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText('DELI  •  COFFEE  •  BAKERY', w / 2, h / 2 + 2);
  }
  const tex = new THREE.CanvasTexture(canvas);
  tex.wrapS = THREE.ClampToEdgeWrapping;
  tex.wrapT = THREE.ClampToEdgeWrapping;
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.needsUpdate = true;
  return tex;
}

export class ManhattanBuildingGenerator {
  readonly materials: ManhattanMaterialLibrary;
  private readonly cache = new Map<ArchitecturalStyle, StyleAssetCache>();
  private readonly unitBoxGeometry = createShadedCoreBoxGeometry();
  // The podium shell meets the first shaft tier at baseHeight. Its top cap is
  // enclosed beneath that tier and never contributes an exterior surface.
  private readonly baseCoreGeometry = stripHiddenTopFaces(createShadedCoreBoxGeometry());
  private readonly shaftCoreGeometry = createShadedShaftCoreGeometry();
  private readonly storefrontGeometry = new THREE.PlaneGeometry(WINDOW_BLUEPRINT.storefront.width, WINDOW_BLUEPRINT.storefront.height);
  private readonly storefrontAtlasTexture: THREE.Texture;
  private readonly storefrontMaterial: THREE.ShaderMaterial;
  private readonly faaBeaconGeometry = new THREE.SphereGeometry(0.32, 6, 4);
  private readonly faaBeaconMaterial: THREE.ShaderMaterial;
  private readonly awningGeometry: THREE.BufferGeometry;
  private readonly awningMaterial = injectAnalyticNightLighting(
    new THREE.MeshStandardMaterial({
      color: 0xc7c7c7,
      roughness: 0.92,
      metalness: 0.0,
      emissive: 0x000000,
      emissiveIntensity: 0.0,
      envMapIntensity: 0.25,
      vertexColors: true,
    }),
    { streetScale: 0.55, storefrontScale: 0.45, distanceFade: true },
  );
  private readonly fasciaSignAtlasTexture: THREE.Texture;
  private readonly fasciaSignGeometry: THREE.BufferGeometry;
  private readonly fasciaSignMaterial: THREE.MeshStandardMaterial;
  private readonly dummy = new THREE.Object3D();

  constructor(materials?: ManhattanMaterialLibrary) {
    this.materials = materials ?? new ManhattanMaterialLibrary();
    this.storefrontAtlasTexture = createStorefrontInteriorTexture();
    this.storefrontMaterial = createStorefrontWindowMaterial(this.storefrontAtlasTexture);
    this.faaBeaconMaterial = new THREE.ShaderMaterial({
      visible: CITY_CONFIG.crowns.faaBeaconsEnabled,
      uniforms: {
        uTime: FAA_BEACON_UNIFORMS.uTime,
        uNightFactor: FAA_BEACON_UNIFORMS.uNightFactor,
      },
      vertexShader: /* glsl */ `
        varying float vPulsePhase;
        void main() {
          vec4 worldPos = modelMatrix * instanceMatrix * vec4(position, 1.0);
          vPulsePhase = worldPos.x * 0.13 + worldPos.z * 0.17;
          gl_Position = projectionMatrix * viewMatrix * worldPos;
        }
      `,
      fragmentShader: /* glsl */ `
        uniform float uTime;
        uniform float uNightFactor;
        varying float vPulsePhase;
        void main() {
          float pulse = 0.55 + 0.45 * sin(uTime * 2.4 + vPulsePhase);
          float glow = mix(0.25, 3.6 * pulse, uNightFactor);
          gl_FragColor = vec4(glow, glow * 0.08, glow * 0.08, 1.0);
        }
      `,
    });

    // Solid 3D pitched wedge awning with closed side cheeks & front valance
    // (height = 0.56m, projection = 1.1m) so awnings never look paper-thin from street level.
    const awWidth = METRIC.bayWidth - 0.36;
    const awProj = 1.1;
    const awHeight = 0.56;
    const valanceH = 0.18;
    const wedgeShape = new THREE.Shape();
    wedgeShape.moveTo(0, 0);
    wedgeShape.lineTo(awProj, 0);
    wedgeShape.lineTo(awProj, valanceH);
    wedgeShape.lineTo(0, awHeight);
    wedgeShape.closePath();

    const awningExtrude = new THREE.ExtrudeGeometry(wedgeShape, {
      depth: awWidth,
      bevelEnabled: false,
    });
    // Extrude runs along +Z; rotate so wedge spans X=width, Y=height, Z=outward projection.
    awningExtrude.translate(0, 0, -awWidth / 2);
    awningExtrude.rotateY(-Math.PI / 2);
    awningExtrude.translate(0, METRIC.baseFloorHeight - 1.25, 0.42);
    this.awningGeometry = ensureVertexColors(ensureSequentialIndex(awningExtrude));

    this.fasciaSignAtlasTexture = createFasciaSignAtlasTexture();
    // Sized & positioned cleanly inside the bay transom: y=4.39–4.73m (clears awning top 4.31m & belt 5.0m),
    // width 3.04m (clears side piers ±1.52m), z=0.47m (flush proud, zero clipping).
    const signBox = new THREE.BoxGeometry(METRIC.bayWidth - 0.96, 0.34, 0.09);
    signBox.translate(0, METRIC.baseFloorHeight - 0.44, 0.47);
    this.fasciaSignGeometry = ensureVertexColors(ensureSequentialIndex(signBox));
    this.fasciaSignMaterial = new THREE.MeshStandardMaterial({
      map: this.fasciaSignAtlasTexture,
      emissiveMap: this.fasciaSignAtlasTexture,
      emissive: 0xffd9a0,
      emissiveIntensity: 0.44,
      roughness: 0.42,
      metalness: 0.05,
      vertexColors: false,
    });

    for (const style of ARCHITECTURAL_STYLES) {
      this.cache.set(style, {
        windowBay: createWindowBay(style, 'standard'),
        spandrelColumn: createSpandrelColumn(style),
        solidPier: createSolidPier(style),
        cornerOuter: createCornerModule(style, false),
        entranceBay: createEntranceBay(style),
        storefrontBay: createStorefrontBay(style),
        rusticatedWall: createRusticatedWall(style),
        beltCourse: createBeltCourse(style),
        beltCornerCap: createBeltCornerCap(style),
        setbackCap: createSetbackCap(style),
        setbackCornerCap: createSetbackCornerCap(style),
        crownModule: createCrownModule(style),
        crownCornerCap: createCrownCornerCap(style),
        facadeProps: createFacadeProps(style),
        roofProps: createRoofProps(style),
      });
    }
  }

  /**
   * Builds a complete Manhattan-style building THREE.Group centered at (0, 0, 0) on ground Y = 0.
   * When `outWindows` is provided, parallax window placements are pushed into it so a city-level
   * StyleWindowBatch can render all windows of each style in one InstancedMesh draw call.
   */
  generate(config: ManhattanBuildingConfig, outWindows?: WindowPlacement[]): THREE.Group {
    const { style, seed } = config;
    const assets = this.cache.get(style)!;
    const matSet = this.materials.get(style);
    const rand = createSeededRandom(seed);
    const bayW = METRIC.bayWidth;
    const floorH = METRIC.shaftFloorHeight;
    const layout = computeTierLayout(config);
    const crownRand = createSeededRandom(config.seed ^ 0x3c6ef372);
    const topTierLayout = layout.shaftTiers[layout.shaftTiers.length - 1];
    const crownDecision = style === 'art-deco' && CITY_CONFIG.crowns.enabled
      ? chooseArtDecoCrown(
          config.floorCount,
          crownRand,
          topTierLayout.widthBays * bayW,
          CITY_CONFIG.crowns,
        )
      : null;

    const group = new THREE.Group();
    const buildingId = `manhattan-${style}-${seed}`;
    group.name = buildingId;
    const slotTracker = new SlotOccupancyTracker();

    // Collect instanced transform matrices per module category.
    const entranceMatrices: THREE.Matrix4[] = [];
    const storefrontMatrices: THREE.Matrix4[] = [];
    const storefrontWindowMatrices: THREE.Matrix4[] = [];
    const storefrontLightStates: number[] = [];
    const storefrontRoomKeys: number[] = [];
    const awningMatrices: THREE.Matrix4[] = [];
    const awningColors: THREE.Color[] = [];
    const fasciaSignMatrices: THREE.Matrix4[] = [];
    const fasciaSignColors: THREE.Color[] = [];
    const rusticatedMatrices: THREE.Matrix4[] = [];
    const beltMatrices: THREE.Matrix4[] = [];
    const beltCornerMatrices: THREE.Matrix4[] = [];
    const windowMatrices: THREE.Matrix4[] = [];
    const spandrelColumnMatrices: THREE.Matrix4[] = [];
    const pierMatrices: THREE.Matrix4[] = [];
    const cornerMatrices: THREE.Matrix4[] = [];
    const setbackCapMatrices: THREE.Matrix4[] = [];
    const setbackCornerMatrices: THREE.Matrix4[] = [];
    const crownMatrices: THREE.Matrix4[] = [];
    const crownCornerMatrices: THREE.Matrix4[] = [];
    const windowPlacements: WindowPlacement[] = [];
    const fireEscapeMatrices: THREE.Matrix4[] = [];
    const acMatrices: THREE.Matrix4[] = [];
    const sconceMatrices: THREE.Matrix4[] = [];
    const flagpoleMatrices: THREE.Matrix4[] = [];

    const makeMatrix = (x: number, y: number, z: number, rotY: number, sy = 1, sx = 1): THREE.Matrix4 => {
      this.dummy.position.set(x, y, z);
      this.dummy.rotation.set(0, rotY, 0);
      this.dummy.scale.set(sx, sy, 1);
      this.dummy.updateMatrix();
      return this.dummy.matrix.clone();
    };

    const pushFullWidthBelt = (
      wBays: number,
      dBays: number,
      cx: number,
      cz: number,
      y: number,
    ) => {
      const hw = (wBays * bayW) / 2;
      const hd = (dBays * bayW) / 2;
      beltMatrices.push(makeMatrix(cx, y, cz + hd, 0, 1, wBays));
      beltMatrices.push(makeMatrix(cx, y, cz - hd, Math.PI, 1, wBays));
      beltMatrices.push(makeMatrix(cx + hw, y, cz, Math.PI / 2, 1, dBays));
      beltMatrices.push(makeMatrix(cx - hw, y, cz, -Math.PI / 2, 1, dBays));
    };

    const forEachPerimeterBay = (
      wBays: number,
      dBays: number,
      centerX: number,
      centerZ: number,
      fn: (faceIndex: number, bayIndex: number, bayCount: number, x: number, z: number, rotY: number) => void,
    ) => {
      const halfW = (wBays * bayW) / 2;
      const halfD = (dBays * bayW) / 2;

      // +Z face (front)
      for (let i = 0; i < wBays; i++) {
        fn(0, i, wBays, centerX - halfW + (i + 0.5) * bayW, centerZ + halfD, 0);
      }
      // -Z face (back)
      for (let i = 0; i < wBays; i++) {
        fn(1, i, wBays, centerX + halfW - (i + 0.5) * bayW, centerZ - halfD, Math.PI);
      }
      // +X face (right)
      for (let i = 0; i < dBays; i++) {
        fn(2, i, dBays, centerX + halfW, centerZ + halfD - (i + 0.5) * bayW, Math.PI / 2);
      }
      // -X face (left)
      for (let i = 0; i < dBays; i++) {
        fn(3, i, dBays, centerX - halfW, centerZ - halfD + (i + 0.5) * bayW, -Math.PI / 2);
      }
    };

    // ------------------------------------------------------------------
    // 1. Base Tier (y = 0, height = 5.0m)
    // ------------------------------------------------------------------
    const baseW = config.widthBays * bayW;
    const baseD = config.depthBays * bayW;
    const baseCore = new THREE.Mesh(this.baseCoreGeometry, matSet.baseWall);
    baseCore.name = 'building-base-core';
    baseCore.scale.set(baseW - 0.1, layout.baseHeight, baseD - 0.1);
    baseCore.position.y = layout.baseHeight / 2;
    // The full-height shell shares this footprint; the base's 0.1m overhang does
    // not justify another shadow caster draw for each material family.
    baseCore.castShadow = false;
    baseCore.receiveShadow = true;
    group.add(baseCore);

    forEachPerimeterBay(config.widthBays, config.depthBays, 0, 0, (face, i, count, x, z, rotY) => {
      const isCenter = i === Math.floor(count / 2);
      const isCornerBay = i === 0 || i === count - 1;
      const isFrontOrBack = face === 0 || face === 1;

      if (isFrontOrBack && isCenter) {
        slotTracker.registerSlot(buildingId, 0, face, i, 'entrance');
        entranceMatrices.push(makeMatrix(x, 0, z, rotY));
        // Flanking sconces mounted on outer piers inside wallSconce geometry (±1.63m).
        sconceMatrices.push(makeMatrix(x, 0, z, rotY));
      } else if (isCornerBay && style === 'beaux-arts') {
        slotTracker.registerSlot(buildingId, 0, face, i, 'rusticated');
        rusticatedMatrices.push(makeMatrix(x, 0, z, rotY));
      } else {
        slotTracker.registerSlot(buildingId, 0, face, i, 'storefront');
        storefrontMatrices.push(makeMatrix(x, 0, z, rotY));
        // Parallax retail storefront interior (always open blinds, lit ratio from CITY_CONFIG).
        storefrontWindowMatrices.push(
          makeMatrix(x + Math.sin(rotY) * 0.12, WINDOW_BLUEPRINT.storefront.centerY, z + Math.cos(rotY) * 0.12, rotY),
        );
        storefrontLightStates.push(rand() < CITY_CONFIG.interiors.litRatioStorefront ? 1.0 : 0.0);
        storefrontRoomKeys.push(config.seed & 0x00ffffff, 0, getFacadeBayIndex(face, i, count), config.seed >>> 24);

        // Awning diversity driven by CITY_CONFIG.streetscape.awningCoverage.
        if (style !== 'international' && rand() < CITY_CONFIG.streetscape.awningCoverage) {
          awningMatrices.push(makeMatrix(x, 0, z, rotY));
          const hex = AWNING_PALETTE[Math.floor(rand() * AWNING_PALETTE.length)];
          awningColors.push(new THREE.Color(hex));
        }
        // Backlit NYC storefront fascia signbox above ~45% of non-international shop bays.
        if (style !== 'international' && rand() < 0.45) {
          fasciaSignMatrices.push(makeMatrix(x, 0, z, rotY));
          const tint = FASCIA_SIGN_TINTS[Math.floor(rand() * FASCIA_SIGN_TINTS.length)];
          fasciaSignColors.push(new THREE.Color(tint));
        }
      }
    });

    // Single full-width horizontal belt bars separating Base from Shaft (6x fewer tris).
    pushFullWidthBelt(config.widthBays, config.depthBays, 0, 0, layout.baseHeight);

    // Closed 90-degree corner caps for the base belt course.
    const baseHalfW = baseW / 2;
    const baseHalfD = baseD / 2;
    beltCornerMatrices.push(makeMatrix(-baseHalfW, layout.baseHeight, baseHalfD, 0));
    beltCornerMatrices.push(makeMatrix(baseHalfW, layout.baseHeight, baseHalfD, 0));
    beltCornerMatrices.push(makeMatrix(-baseHalfW, layout.baseHeight, -baseHalfD, 0));
    beltCornerMatrices.push(makeMatrix(baseHalfW, layout.baseHeight, -baseHalfD, 0));

    // ------------------------------------------------------------------
    // 2. Shaft Tiers & Optional Setbacks
    // ------------------------------------------------------------------
    layout.shaftTiers.forEach((tier, tierIndex) => {
      const tierW = tier.widthBays * bayW;
      const tierD = tier.depthBays * bayW;
      const halfW = tierW / 2;
      const halfD = tierD / 2;

      // Solid opaque interior core so no gaps show behind window recesses.
      // For tier 0, extend down to y = 0 strictly inside baseCore (0.01m inset)
      // to seal the ground-floor shadow volume with zero extra draw calls.
      const core = new THREE.Mesh(this.shaftCoreGeometry, matSet.wall);
      core.name = 'building-core';
      const coreStartY = tierIndex === 0 ? 0 : tier.startY;
      const coreHeight = tierIndex === 0 ? tier.startY + tier.height : tier.height;
      core.scale.set(tierW - 0.12, coreHeight, tierD - 0.12);
      core.position.set(tier.offsetX, coreStartY + coreHeight / 2, tier.offsetZ);
      core.castShadow = true;
      core.receiveShadow = true;
      group.add(core);

      // Roof cap slab at top of each tier, inset slightly inside parapet walls to avoid side Z-fighting.
      const roof = new THREE.Mesh(this.unitBoxGeometry, matSet.roof);
      roof.name = 'building-roof-slab';
      roof.scale.set(tierW - 0.08, 0.32, tierD - 0.08);
      roof.position.set(tier.offsetX, tier.startY + tier.height - 0.14, tier.offsetZ);
      // Seals the top of each shaft tier in the directional shadow map now that
      // building-core strips its covered top face to prevent top-down Z-fighting.
      roof.castShadow = true;
      roof.receiveShadow = true;
      group.add(roof);

      const isTopTier = tierIndex === layout.shaftTiers.length - 1;

      // Single unbroken full-tier-height corner columns (18x fewer triangles, permanent across all LODs).
      if (style !== 'international') {
        cornerMatrices.push(makeMatrix(tier.offsetX - halfW, tier.startY, tier.offsetZ + halfD, 0, tier.floors));
        cornerMatrices.push(makeMatrix(tier.offsetX + halfW, tier.startY, tier.offsetZ + halfD, 0, tier.floors));
        cornerMatrices.push(makeMatrix(tier.offsetX - halfW, tier.startY, tier.offsetZ - halfD, 0, tier.floors));
        cornerMatrices.push(makeMatrix(tier.offsetX + halfW, tier.startY, tier.offsetZ - halfD, 0, tier.floors));
      }

      // Choose a fire-escape bay column for Beaux-Arts rear/side facades.
      const fireEscapeSideFace = 2 + (Math.floor(rand() * 2)); // +X or -X
      const fireEscapeBayIndex = Math.floor(tier.depthBays / 2);

      forEachPerimeterBay(tier.widthBays, tier.depthBays, tier.offsetX, tier.offsetZ, (face, i, count, x, z, rotY) => {
        spandrelColumnMatrices.push(makeMatrix(x, tier.startY, z, rotY, tier.floors));

        // Single unbroken vertical pier running from tier base to tier top (12-24 tris, 18x fewer tris).
        if (i < count - 1) {
          const offset = bayW / 2;
          const px = x + Math.cos(rotY) * offset;
          const pz = z - Math.sin(rotY) * offset;
          pierMatrices.push(makeMatrix(px, tier.startY, pz, rotY, tier.floors));
        }

        // Art Deco fluted pilasters & International I-beam ribs run unbroken full tier height (18x fewer tris).
        if (style !== 'beaux-arts') {
          windowMatrices.push(makeMatrix(x, tier.startY, z, rotY, tier.floors));
        }

        for (let f = 0; f < tier.floors; f++) {
          const fy = tier.startY + f * floorH;
          slotTracker.registerSlot(buildingId, tierIndex * 100 + f + 1, face, i, 'window');
          if (style === 'beaux-arts' && !CITY_CONFIG.streaming.shaderWindowTrim) {
            windowMatrices.push(makeMatrix(x, fy, z, rotY));
          }

          // Queue parallax interior-mapped window quad recessed behind mullions/masonry.
          const planeOffset = getWindowPlaneOffset(style);
          const centerY = getWindowCenterY(style);
          windowPlacements.push({
            x: x + Math.sin(rotY) * planeOffset,
            y: fy + centerY,
            z: z + Math.cos(rotY) * planeOffset,
            rotY,
            style,
            floorIndex: Math.round((fy - layout.baseHeight) / floorH),
            bayIndex: getFacadeBayIndex(face, i, count),
          });

          // Secondary breakup props: fire escapes, AC units, flagpoles
          if (style === 'beaux-arts' && face === fireEscapeSideFace && i === fireEscapeBayIndex && f < tier.floors - 1) {
            fireEscapeMatrices.push(makeMatrix(x, fy, z, rotY));
          } else if (style !== 'international' && rand() < 0.08) {
            acMatrices.push(makeMatrix(x, fy, z, rotY));
          }

          if (face === 0 && i === Math.floor(count / 2) && f === 1 && tierIndex === 0 && style !== 'international') {
            flagpoleMatrices.push(makeMatrix(x, fy, z, rotY));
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

      // Full-width periodic belt bars + closed 90-degree corner caps every 6 floors on taller shafts.
      if (style !== 'international') {
        for (let f = 6; f < tier.floors; f += 6) {
          const fy = tier.startY + f * floorH;
          pushFullWidthBelt(tier.widthBays, tier.depthBays, tier.offsetX, tier.offsetZ, fy);
          beltCornerMatrices.push(makeMatrix(tier.offsetX - halfW, fy, tier.offsetZ + halfD, 0));
          beltCornerMatrices.push(makeMatrix(tier.offsetX + halfW, fy, tier.offsetZ + halfD, 0));
          beltCornerMatrices.push(makeMatrix(tier.offsetX - halfW, fy, tier.offsetZ - halfD, 0));
          beltCornerMatrices.push(makeMatrix(tier.offsetX + halfW, fy, tier.offsetZ - halfD, 0));
        }
      }

      // Closed 90-degree corner miter blocks for crown cornice or setback parapet.
      const tierTopY = tier.startY + tier.height;
      const targetCornerList = isTopTier ? crownCornerMatrices : setbackCornerMatrices;
      targetCornerList.push(makeMatrix(tier.offsetX - halfW, tierTopY, tier.offsetZ + halfD, 0));
      targetCornerList.push(makeMatrix(tier.offsetX + halfW, tierTopY, tier.offsetZ + halfD, 0));
      targetCornerList.push(makeMatrix(tier.offsetX - halfW, tierTopY, tier.offsetZ - halfD, 0));
      targetCornerList.push(makeMatrix(tier.offsetX + halfW, tierTopY, tier.offsetZ - halfD, 0));
    });

    // ------------------------------------------------------------------
    // 3. Emit Instanced Meshes
    // ------------------------------------------------------------------
    // Shadow caster budget: only primary building massing casts shadows;
    // high-count trim, mullions, piers, windows, and small breakup props receive only.
    addInstancedModule(group, 'entrance', assets.entranceBay, matSet, entranceMatrices, false, true);
    addInstancedModule(group, 'storefront', assets.storefrontBay, matSet, storefrontMatrices, false, true);
    addInstancedModule(group, 'rusticated', assets.rusticatedWall, matSet, rusticatedMatrices, false, true);
    const useUnifiedCorners = CITY_CONFIG.diagnostics.unifiedCorners;
    const useCrowns = CITY_CONFIG.crowns.enabled;

    addInstancedModule(group, 'belt', assets.beltCourse, matSet, beltMatrices, false, true);
    if (useUnifiedCorners) {
      addInstancedModule(group, 'belt-corner', assets.beltCornerCap, matSet, beltCornerMatrices, false, true);
    }
    addInstancedModule(group, 'window', assets.windowBay, matSet, windowMatrices, false, true);
    addInstancedModule(group, 'spandrel-column', assets.spandrelColumn, matSet, spandrelColumnMatrices, false, true);
    addInstancedModule(group, 'pier', assets.solidPier, matSet, pierMatrices, false, true);
    if (useUnifiedCorners) {
      addInstancedModule(group, 'corner', assets.cornerOuter, matSet, cornerMatrices, false, true);
    }
    addInstancedModule(group, 'setback-cap', assets.setbackCap, matSet, setbackCapMatrices, false, true);
    if (useUnifiedCorners) {
      addInstancedModule(group, 'setback-corner', assets.setbackCornerCap, matSet, setbackCornerMatrices, false, true);
    }
    if (useCrowns) {
      addInstancedModule(group, 'crown', assets.crownModule, matSet, crownMatrices, false, true);
      if (useUnifiedCorners) {
        addInstancedModule(group, 'crown-corner', assets.crownCornerCap, matSet, crownCornerMatrices, false, true);
      }
    }

    if (storefrontWindowMatrices.length > 0) {
      const storeGeom = new THREE.BufferGeometry();
      storeGeom.setIndex(this.storefrontGeometry.getIndex());
      storeGeom.setAttribute('position', this.storefrontGeometry.getAttribute('position'));
      storeGeom.setAttribute('normal', this.storefrontGeometry.getAttribute('normal'));
      storeGeom.setAttribute('uv', this.storefrontGeometry.getAttribute('uv'));

      const blindAttr = new THREE.InstancedBufferAttribute(
        new Float32Array(storefrontWindowMatrices.length),
        1,
      );
      const lightAttr = new THREE.InstancedBufferAttribute(
        new Float32Array(storefrontLightStates),
        1,
      );
      storeGeom.setAttribute('aBlindHeight', blindAttr);
      storeGeom.setAttribute('aLightState', lightAttr);
      storeGeom.setAttribute('aRoomKey', new THREE.InstancedBufferAttribute(new Float32Array(storefrontRoomKeys), 4));

      const storeMesh = new THREE.InstancedMesh(
        storeGeom,
        this.storefrontMaterial,
        storefrontWindowMatrices.length,
      );
      storeMesh.name = 'interior-windows-storefront';
      storeMesh.castShadow = false;
      storeMesh.receiveShadow = true;
      for (let i = 0; i < storefrontWindowMatrices.length; i++) {
        storeMesh.setMatrixAt(i, storefrontWindowMatrices[i]);
      }
      storeMesh.instanceMatrix.needsUpdate = true;
      storeMesh.computeBoundingSphere();
      storeMesh.frustumCulled = true;
      group.add(storeMesh);
    }

    if (awningMatrices.length > 0) {
      const awningMesh = new THREE.InstancedMesh(
        this.awningGeometry,
        this.awningMaterial,
        awningMatrices.length,
      );
      awningMesh.name = 'storefront-awnings';
      awningMesh.castShadow = false;
      awningMesh.receiveShadow = true;
      for (let i = 0; i < awningMatrices.length; i++) {
        awningMesh.setMatrixAt(i, awningMatrices[i]);
        awningMesh.setColorAt(i, awningColors[i]);
      }
      awningMesh.instanceMatrix.needsUpdate = true;
      if (awningMesh.instanceColor) awningMesh.instanceColor.needsUpdate = true;
      awningMesh.computeBoundingSphere();
      awningMesh.frustumCulled = true;
      group.add(awningMesh);
    }

    if (fasciaSignMatrices.length > 0) {
      const signMesh = new THREE.InstancedMesh(
        this.fasciaSignGeometry,
        this.fasciaSignMaterial,
        fasciaSignMatrices.length,
      );
      signMesh.name = 'storefront-fascia-signs';
      signMesh.castShadow = false;
      signMesh.receiveShadow = true;
      for (let i = 0; i < fasciaSignMatrices.length; i++) {
        signMesh.setMatrixAt(i, fasciaSignMatrices[i]);
        signMesh.setColorAt(i, fasciaSignColors[i]);
      }
      signMesh.instanceMatrix.needsUpdate = true;
      if (signMesh.instanceColor) signMesh.instanceColor.needsUpdate = true;
      signMesh.computeBoundingSphere();
      signMesh.frustumCulled = true;
      group.add(signMesh);
    }

    if (outWindows) {
      for (const wp of windowPlacements) {
        outWindows.push(wp);
      }
    } else if (windowPlacements.length > 0) {
      // Standalone mode (e.g. single-building preview or tests): attach one InstancedMesh directly.
      const batch = new StyleWindowBatch(style);
      const pos = new THREE.Vector3();
      for (const wp of windowPlacements) {
        pos.set(wp.x, wp.y, wp.z);
        batch.addWindow(pos, wp.rotY, rand, undefined, config.seed, wp.floorIndex, wp.bayIndex);
      }
      const windowMesh = batch.finalize();
      if (windowMesh) {
        group.add(windowMesh);
      }
    }

    // Facade secondary props: disable castShadow on high-count small breakup props to preserve FPS.
    addInstancedModule(group, 'prop-fire-escape', assets.facadeProps.fireEscape, matSet, fireEscapeMatrices, false, true);
    addInstancedModule(group, 'prop-ac', assets.facadeProps.acUnit, matSet, acMatrices, false, true);
    // Share identical wallSconce geometry + bronze metal material across all 3 styles so
    // cityBatcher collapses prop-sconce-metal & prop-sconce-glassLit from 3× -> 1× each.
    const sharedSconce = this.cache.get('art-deco')?.facadeProps.wallSconce ?? assets.facadeProps.wallSconce;
    const sconceMatSet = { ...matSet, metal: this.materials.get('art-deco').metal };
    addInstancedModule(group, 'prop-sconce', sharedSconce, sconceMatSet, sconceMatrices, false, true);
    addInstancedModule(group, 'prop-flagpole', assets.facadeProps.flagpole, matSet, flagpoleMatrices, false, true);

    // ------------------------------------------------------------------
    // 4. Rooftop Props on the Top Tier (strictly spaced, zero overlap)
    // ------------------------------------------------------------------
    const topTier = layout.shaftTiers[layout.shaftTiers.length - 1];
    const roofY = layout.totalHeight + 0.02;
    const topX = topTier.offsetX;
    const topZ = topTier.offsetZ;
    const topW = topTier.widthBays * bayW;
    const topD = topTier.depthBays * bayW;

    if (style === 'art-deco') {
      if (!CITY_CONFIG.crowns.enabled) {
        // Crowns disabled: plain flat roof with recessed mechanical bulkhead.
        addInstancedModule(group, 'roof-bulkhead', assets.roofProps.bulkhead, matSet, [
          makeMatrix(topX, roofY, topZ, 0),
        ], false, true);
      } else {
        // Art Deco roof hierarchy: never spawn water towers; strictly height-gate spires.
        const crown = crownDecision!;

      const makeScaledMatrix = (
        x: number,
        y: number,
        z: number,
        sx: number,
        sy: number,
        sz: number,
      ): THREE.Matrix4 => {
        this.dummy.position.set(x, y, z);
        this.dummy.rotation.set(0, 0, 0);
        this.dummy.scale.set(sx, sy, sz);
        this.dummy.updateMatrix();
        return this.dummy.matrix.clone();
      };

      if (crown.type === 'parapet') {
        // ~75%: Decorative stepped parapet wall (already emitted by crownModule) + recessed bulkhead.
        addInstancedModule(group, 'roof-bulkhead', assets.roofProps.bulkhead, matSet, [
          makeMatrix(topX, roofY, topZ, 0),
        ], false, true);
        if (topW >= 16 && topD >= 16) {
          addInstancedModule(group, 'roof-hvac', assets.roofProps.hvac, matSet, [
            makeMatrix(topX - topW * 0.32, roofY, topZ + topD * 0.32, 0),
          ], false, true);
        }
      } else if (crown.type === 'ziggurat') {
        // ~15%: 1–2 stepped ornamental tiers + low-pitched pyramidal cap (no needle spire).
        const tierMatrices: THREE.Matrix4[] = [];
        let cursorY = roofY;
        let span = Math.min(topW, topD) * 0.56;

        for (let t = 0; t < crown.baseTierCount; t++) {
          const tierH = 2.1 + crownRand() * 0.9;
          tierMatrices.push(makeScaledMatrix(topX, cursorY, topZ, span, tierH, span));
          cursorY += tierH;
          span *= 0.68;
        }
        addInstancedModule(group, 'roof-ziggurat', assets.roofProps.zigguratTier, matSet, tierMatrices, false, true, true);

        const capH = 1.6 + crownRand() * 1.4;
        addInstancedModule(group, 'roof-ziggurat-cap', assets.roofProps.zigguratCap, matSet, [
          makeScaledMatrix(topX, cursorY, topZ, span * 1.02, capH, span * 1.02),
        ], false, true, true);
      } else {
        // Rare height-gated landmark spire (floorCount >= 28 && rng() < 0.15).
        const lanternMatrices: THREE.Matrix4[] = [];
        let cursorY = roofY;
        let radius = Math.min(topW, topD) * 0.24;

        for (let t = 0; t < crown.baseTierCount; t++) {
          const tierH = 2.6 + crownRand() * 1.2;
          lanternMatrices.push(makeScaledMatrix(topX, cursorY, topZ, radius, tierH, radius));
          cursorY += tierH;
          radius *= 0.62;
        }
        // Skip illuminatedCrown clone on rare spire lanterns so glassLit never compiles lazily mid-drive.
        addInstancedModule(group, 'roof-lantern', assets.roofProps.lanternTier, matSet, lanternMatrices, false, true, false);

        addInstancedModule(group, 'roof-spire', assets.roofProps.spireNeedle, matSet, [
          makeScaledMatrix(topX, cursorY, topZ, crown.spireRadius, crown.spireHeight, crown.spireRadius),
        ], false, true, true);
      }
      }
    } else {
      // Flat utility roofs (Beaux-Arts & International): centered bulkhead, offset water tower & HVAC.
      addInstancedModule(group, 'roof-bulkhead', assets.roofProps.bulkhead, matSet, [
        makeMatrix(topX, roofY, topZ, 0),
      ], false, true);

      const cornerSignX = rand() > 0.5 ? 1 : -1;
      const cornerSignZ = rand() > 0.5 ? 1 : -1;

      if (style === 'beaux-arts' && topW >= 16 && topD >= 16 && rand() < 0.8) {
        // Place cedar water tower clearly outside the 5.6m x 5.2m bulkhead footprint.
        // Disable castShadow on detailed water-tower legs to preserve 120 FPS shadow budget.
        const wtX = topX + cornerSignX * (topW / 2 - 3.6);
        const wtZ = topZ + cornerSignZ * (topD / 2 - 3.6);
        addInstancedModule(group, 'roof-water-tower', assets.roofProps.waterTower, matSet, [
          makeMatrix(wtX, roofY, wtZ, 0),
        ], false, true);
      }

      if (topW >= 16 && topD >= 16) {
        // Place HVAC on the opposite corner from the water tower so they never overlap.
        const hvacMats: THREE.Matrix4[] = [];
        const hvacX = topX - cornerSignX * (topW / 2 - 3.5);
        const hvacZ = topZ - cornerSignZ * (topD / 2 - 3.5);
        hvacMats.push(makeMatrix(hvacX, roofY, hvacZ, rand() * Math.PI * 0.5));
        // Add extra grouped HVAC chiller/duct units proportional to rooftopClutterDensity & roof area.
        const clutter = CITY_CONFIG.horizon.rooftopClutterDensity;
        if (clutter > 0.35 && topW >= 20 && topD >= 20) {
          hvacMats.push(makeMatrix(topX + cornerSignX * (topW / 2 - 3.5), roofY, topZ - cornerSignZ * (topD / 2 - 3.5), 0));
        }
        if (clutter > 0.7 && topW >= 20 && topD >= 20 && rand() < 0.75) {
          hvacMats.push(makeMatrix(topX - cornerSignX * (topW / 2 - 3.5), roofY, topZ + cornerSignZ * (topD / 2 - 3.5), Math.PI * 0.5));
        }
        addInstancedModule(group, 'roof-hvac', assets.roofProps.hvac, matSet, hvacMats, false, true);
      }

      if (style === 'international' && crownRand() < 0.3) {
        addInstancedModule(group, 'roof-spire', assets.roofProps.spire, matSet, [
          makeMatrix(topX, roofY + 3.63, topZ, 0),
        ], false, true);
      }
    }

    // Red FAA rooftop aviation warning beacons on tall towers (floorCount >= 22) -> 1 global draw call when enabled.
    if (CITY_CONFIG.crowns.faaBeaconsEnabled && config.floorCount >= 22) {
      const beaconMats: THREE.Matrix4[] = [];
      const halfW = Math.max(2, topW / 2 - 0.55);
      const halfD = Math.max(2, topD / 2 - 0.55);
      const beaconY = roofY + 0.65;
      beaconMats.push(
        makeMatrix(topX - halfW, beaconY, topZ - halfD, 0),
        makeMatrix(topX + halfW, beaconY, topZ - halfD, 0),
        makeMatrix(topX - halfW, beaconY, topZ + halfD, 0),
        makeMatrix(topX + halfW, beaconY, topZ + halfD, 0),
      );
      // Add central mast/crown tip beacon on tall Art Deco / International towers
      beaconMats.push(makeMatrix(topX, roofY + (style === 'art-deco' ? 9.5 : 4.2), topZ, 0));

      const beaconMesh = new THREE.InstancedMesh(
        this.faaBeaconGeometry,
        this.faaBeaconMaterial,
        beaconMats.length,
      );
      beaconMesh.name = 'prop-faa-beacon';
      beaconMesh.castShadow = false;
      beaconMesh.receiveShadow = false;
      for (let i = 0; i < beaconMats.length; i++) {
        beaconMesh.setMatrixAt(i, beaconMats[i]);
      }
      beaconMesh.instanceMatrix.needsUpdate = true;
      beaconMesh.computeBoundingSphere();
      beaconMesh.frustumCulled = true;
      group.add(beaconMesh);
    }

    return group;
  }

  /** Regenerates ground-floor module caches when grime height/darkness changes. */
  rebuildBaseCaches(): void {
    const gh = CITY_CONFIG.materials.groundGrimeHeight;
    const gm = CITY_CONFIG.materials.groundGrimeDarkness;
    for (const style of ARCHITECTURAL_STYLES) {
      const assets = this.cache.get(style);
      if (!assets) continue;
      disposeModuleSet(assets.entranceBay);
      disposeModuleSet(assets.storefrontBay);
      disposeModuleSet(assets.rusticatedWall);
      assets.entranceBay = createEntranceBay(style, gh, gm);
      assets.storefrontBay = createStorefrontBay(style, gh, gm);
      assets.rusticatedWall = createRusticatedWall(style, gh, gm);
    }
  }

  applyLiveConfig(): void {
    const nightFactor = computeNightFactor();
    FAA_BEACON_UNIFORMS.uNightFactor.value = nightFactor;
    this.faaBeaconMaterial.visible = CITY_CONFIG.crowns.faaBeaconsEnabled;
    const skyCol = new THREE.Color(CITY_CONFIG.skyDome.horizonColor);
    const ambientVal = THREE.MathUtils.lerp(0.16, 0.04, nightFactor);

    this.storefrontMaterial.uniforms.uRoomDepth.value = CITY_CONFIG.interiors.roomDepth;
    this.storefrontMaterial.uniforms.uFresnelStrength.value = CITY_CONFIG.interiors.glassReflection;
    this.storefrontMaterial.uniforms.uGlassWarping.value = CITY_CONFIG.ultraRealism.glassWarping;
    this.storefrontMaterial.uniforms.uNightFactor.value = nightFactor;
    this.storefrontMaterial.uniforms.uUnlitBrightness.value = CITY_CONFIG.interiors.unlitWindowBrightness;
    this.storefrontMaterial.uniforms.uSkyColor.value.copy(skyCol);
    this.storefrontMaterial.uniforms.uAmbientColor.value.setRGB(ambientVal, ambientVal * 1.0, ambientVal * 0.9);

    const useTex = CITY_CONFIG.materials.proceduralTextures;
    const useNormals = useTex && CITY_CONFIG.ultraRealism.normalMaps;
    const env = CITY_CONFIG.lighting.envMapIntensity;

    const applyNormalScale = (mat: THREE.MeshStandardMaterial) => {
      if (!mat.userData.baseNormalScale) {
        mat.userData.baseNormalScale = mat.normalScale.clone();
      }
      const base = mat.userData.baseNormalScale as THREE.Vector2;
      if (useNormals) mat.normalScale.copy(base);
      else mat.normalScale.set(0, 0);
    };

    for (const style of ARCHITECTURAL_STYLES) {
      const matSet = this.materials.get(style);
      const maps = this.materials.getSurfaceMaps(style);
      const isIntl = style === 'international';
      const isBeaux = style === 'beaux-arts';

      const nextMap = useTex ? maps.map : null;
      const nextRough = useTex ? maps.roughnessMap : null;

      // Keep normalMap and vertexColors permanently bound so toggling normalMaps or
      // bakedVertexAO never triggers WebGL shader program recompilation.
      if (matSet.wall.map !== nextMap || matSet.wall.roughnessMap !== nextRough) {
        matSet.wall.map = nextMap;
        matSet.wall.roughnessMap = nextRough;
        matSet.wall.needsUpdate = true;
      }
      applyNormalScale(matSet.wall);
      matSet.wall.roughness = useTex ? 1.0 : 0.78;

      if (isBeaux && (matSet.baseWall.map !== nextMap || matSet.baseWall.roughnessMap !== nextRough)) {
        matSet.baseWall.map = nextMap;
        matSet.baseWall.roughnessMap = nextRough;
        matSet.baseWall.needsUpdate = true;
      }
      applyNormalScale(matSet.baseWall);

      const nextTrimMap = useTex && !isIntl ? maps.map : null;
      if (matSet.trim.map !== nextTrimMap || matSet.trim.roughnessMap !== nextRough) {
        matSet.trim.map = nextTrimMap;
        matSet.trim.roughnessMap = nextRough;
        matSet.trim.needsUpdate = true;
      }
      applyNormalScale(matSet.trim);

      if (!isIntl) applyNormalScale(matSet.spandrel);

      // Update envMapIntensity across all building materials; keep International steel mullions >= 0.52 at night.
      for (const m of Object.values(matSet)) {
        if (m instanceof THREE.MeshStandardMaterial) {
          m.envMapIntensity = isIntl ? Math.max(env, 0.52) : env;
        }
      }
    }
  }

  dispose(): void {
    this.unitBoxGeometry.dispose();
    this.baseCoreGeometry.dispose();
    this.shaftCoreGeometry.dispose();
    this.storefrontGeometry.dispose();
    this.storefrontMaterial.dispose();
    this.storefrontAtlasTexture.dispose();
    this.faaBeaconGeometry.dispose();
    this.faaBeaconMaterial.dispose();
    this.awningGeometry.dispose();
    this.awningMaterial.dispose();
    this.fasciaSignGeometry.dispose();
    this.fasciaSignMaterial.dispose();
    this.fasciaSignAtlasTexture.dispose();
    for (const assets of this.cache.values()) {
      disposeModuleSet(assets.windowBay);
      disposeModuleSet(assets.spandrelColumn);
      disposeModuleSet(assets.solidPier);
      disposeModuleSet(assets.cornerOuter);
      disposeModuleSet(assets.entranceBay);
      disposeModuleSet(assets.storefrontBay);
      disposeModuleSet(assets.rusticatedWall);
      disposeModuleSet(assets.beltCourse);
      disposeModuleSet(assets.beltCornerCap);
      disposeModuleSet(assets.setbackCap);
      disposeModuleSet(assets.setbackCornerCap);
      disposeModuleSet(assets.crownModule);
      disposeModuleSet(assets.crownCornerCap);
      disposeModuleSet(assets.facadeProps.fireEscape);
      disposeModuleSet(assets.facadeProps.acUnit);
      disposeModuleSet(assets.facadeProps.wallSconce);
      disposeModuleSet(assets.facadeProps.flagpole);
      disposeModuleSet(assets.roofProps.waterTower);
      disposeModuleSet(assets.roofProps.bulkhead);
      disposeModuleSet(assets.roofProps.hvac);
      disposeModuleSet(assets.roofProps.spire);
      disposeModuleSet(assets.roofProps.zigguratTier);
      disposeModuleSet(assets.roofProps.zigguratCap);
      disposeModuleSet(assets.roofProps.lanternTier);
      disposeModuleSet(assets.roofProps.spireNeedle);
    }
    this.cache.clear();
    this.materials.dispose();
  }
}
