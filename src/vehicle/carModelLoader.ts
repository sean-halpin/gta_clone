import * as THREE from 'three';
import {
  SPORT_COUPE_PART,
  createSportCoupeGeometrySplit,
} from '../world/sportCoupe';
import {
  PLAYER_DRIVER_STEERING_X,
  PLAYER_DRIVER_STEERING_Y,
  PLAYER_DRIVER_STEERING_Z,
  PLAYER_REST_SUSPENSION_LENGTH,
  PLAYER_WHEEL_HARDPOINT_Y,
  PLAYER_WHEEL_SPECS,
  computePlayerDriverEyeMeshLocal,
  type HeroWheelSlot,
} from './playerCarSpec';
import {
  VEHICLE_PART_IDS,
  createVehiclePartTemplate,
  splitProceduralSportCoupeGeometry,
  type VehiclePartId,
  type VehiclePartTemplate,
} from './vehicleParts';

export const HERO_CAR_GLB_URL = '/assets/cars/sports_coupe_hero.glb';

export type HeroMaterialSlotName =
  | 'body_paint'
  | 'glass_tinted'
  | 'glass_clear_lens'
  | 'interior_dark'
  | 'dark_trim'
  | 'chrome_metal'
  | 'underbody_matte'
  | 'headlight_FL'
  | 'headlight_FR'
  | 'taillight_RL'
  | 'taillight_RR'
  | 'tyre_rubber'
  | 'alloy_rim'
  | 'brake_rotor'
  | 'brake_caliper'
  | 'mirror_glass';

export type HeroLightCorner = 'FL' | 'FR' | 'RL' | 'RR';

export interface HeroMaterialSlotMapping {
  material: 'sport-coupe-v3' | 'hero-car-glass-v1';
  partId?: number;
  corner?: HeroLightCorner;
}

export interface HeroModelMetrics {
  source: 'glb' | 'fallback';
  forwardAxis: '+Z';
  bounds: { min: [number, number, number]; max: [number, number, number] };
  chassisBounds: { min: [number, number, number]; max: [number, number, number] };
  rawAnchors: Record<string, [number, number, number]>;
  /** Effective widened track anchors used by Jolt, visual hubs and soft-body queries. */
  wheelAnchors: Record<HeroWheelSlot, [number, number, number]>;
  wheelRadius: number;
  wheelWidth: number;
  meshOffsetY: number;
  /** GLB mesh-space LHD driver eye point (before `meshOffsetY`). */
  driverEyeMeshLocal: [number, number, number];
  /** CarGroup-local driver eye point (includes `meshOffsetY`). */
  driverEyeLocal: [number, number, number];
  hierarchy: Array<{ depth: number; name: string; type: string }>;
  materialSlots: string[];
  materialMapping: Record<string, HeroMaterialSlotMapping>;
  detachablePartIds: VehiclePartId[];
  hasSteeringWheel: boolean;
}

export interface HeroGlassPane {
  id: string;
  geometry: THREE.BufferGeometry;
  bounds: THREE.Box3;
  center: [number, number, number];
  halfExtents: [number, number, number];
  /** Owning detachable part for door glass (mesh shared with the part's glassMesh). */
  partId?: VehiclePartId;
}

export interface LoadedHeroSteeringWheel {
  geometry: THREE.BufferGeometry;
  pivotLocal: [number, number, number];
  pivotQuaternion: [number, number, number, number];
}

export interface LoadedHeroWheel {
  slot: HeroWheelSlot;
  anchor: THREE.Vector3;
  spin: THREE.BufferGeometry;
  caliper: THREE.BufferGeometry;
  mirrored: boolean;
  steered: boolean;
  isRear: boolean;
}

export interface LoadedHeroCarModel {
  source: 'glb' | 'fallback';
  chassis: THREE.BufferGeometry;
  glass: THREE.BufferGeometry | null;
  wheels: Record<HeroWheelSlot, LoadedHeroWheel>;
  /** Detachable body parts keyed by shared VehiclePartId (all geometry in chassisRoot local space). */
  parts?: Partial<Record<VehiclePartId, VehiclePartTemplate>>;
  /** Turnable steering wheel rig (geometry in pivot-local space; pivotLocal in chassisRoot space). */
  steeringWheel?: LoadedHeroSteeringWheel | null;
  /** Individual smashable glass panes (windshield, rear, quarters, doors). */
  glassPanes?: HeroGlassPane[];
  metrics: HeroModelMetrics;
  dispose(): void;
}

interface RawHeroPart {
  geom: THREE.BufferGeometry;
  partId: number;
  glassRgba?: [number, number, number, number];
}

const WHEEL_SLOT_TO_PART: Record<string, number> = {
  tyre_rubber: SPORT_COUPE_PART.TRIM_TIRE,
  alloy_rim: SPORT_COUPE_PART.ALLOY,
  brake_rotor: SPORT_COUPE_PART.BRAKE_ROTOR,
  chrome_metal: SPORT_COUPE_PART.CHROME,
  brake_caliper: SPORT_COUPE_PART.CALIPER,
};

const GLB_GLASS_RGBA: Record<'glass_tinted' | 'glass_clear_lens', [number, number, number, number]> = {
  // Light blue-grey tint: readable cabin silhouettes outside, crisp outward visibility in cockpit.
  glass_tinted: [0.05, 0.07, 0.1, 0.32],
  // Clear headlight/taillight outer lenses over the emitters.
  glass_clear_lens: [0.86, 0.93, 1.0, 0.16],
};

// GLB interior shells: for body paint, split triangles whose outward normal already faces the
// cabin (closed pillar tubes) to the shared matte INTERIOR part ID and add reversed dark
// backing copies for single-sided outer shells (roof/door skins/hood/trunk cowl). Other
// cabin-visible trim gets reversed dark backing copies. Zero extra materials or programs.
const INTERIOR_BACKING_SLOTS = new Set(['dark_trim', 'chrome_metal', 'interior_dark']);
const CABIN_CENTER = new THREE.Vector3(0, 0.85, -0.2);

const FALLBACK_RAW_SLOT_MAP: Record<HeroMaterialSlotName, HeroMaterialSlotMapping> = {
  body_paint: { material: 'sport-coupe-v3', partId: SPORT_COUPE_PART.PAINT },
  glass_tinted: { material: 'sport-coupe-v3', partId: SPORT_COUPE_PART.GLASS },
  glass_clear_lens: { material: 'sport-coupe-v3', partId: SPORT_COUPE_PART.GLASS_CLEAR },
  interior_dark: { material: 'sport-coupe-v3', partId: SPORT_COUPE_PART.INTERIOR },
  dark_trim: { material: 'sport-coupe-v3', partId: SPORT_COUPE_PART.TRIM_TIRE },
  chrome_metal: { material: 'sport-coupe-v3', partId: SPORT_COUPE_PART.CHROME },
  underbody_matte: { material: 'sport-coupe-v3', partId: SPORT_COUPE_PART.UNDERBODY },
  // GLB corner names use the opposite X convention from the engine (+X = left):
  // GLB *_FL/*_RL sit at -X (engine right) and GLB *_FR/*_RR sit at +X (engine left).
  headlight_FL: { material: 'sport-coupe-v3', partId: SPORT_COUPE_PART.HEADLIGHT_FR, corner: 'FR' },
  headlight_FR: { material: 'sport-coupe-v3', partId: SPORT_COUPE_PART.HEADLIGHT_FL, corner: 'FL' },
  taillight_RL: { material: 'sport-coupe-v3', partId: SPORT_COUPE_PART.TAILLIGHT_RR, corner: 'RR' },
  taillight_RR: { material: 'sport-coupe-v3', partId: SPORT_COUPE_PART.TAILLIGHT_RL, corner: 'RL' },
  tyre_rubber: { material: 'sport-coupe-v3', partId: SPORT_COUPE_PART.TRIM_TIRE },
  alloy_rim: { material: 'sport-coupe-v3', partId: SPORT_COUPE_PART.ALLOY },
  brake_rotor: { material: 'sport-coupe-v3', partId: SPORT_COUPE_PART.BRAKE_ROTOR },
  brake_caliper: { material: 'sport-coupe-v3', partId: SPORT_COUPE_PART.CALIPER },
  // Shared chrome PBR mapping keeps mirror glass reflective without adding a material/program.
  mirror_glass: { material: 'sport-coupe-v3', partId: SPORT_COUPE_PART.CHROME },
};

export const HERO_MATERIAL_SLOTS: readonly HeroMaterialSlotName[] = [
  'body_paint',
  'glass_tinted',
  'glass_clear_lens',
  'interior_dark',
  'dark_trim',
  'chrome_metal',
  'underbody_matte',
  'headlight_FL',
  'headlight_FR',
  'taillight_RL',
  'taillight_RR',
  'tyre_rubber',
  'alloy_rim',
  'brake_rotor',
  'brake_caliper',
  'mirror_glass',
];

// GLB detachable node name -> shared VehiclePartId.
const GLB_PART_NODE_IDS: Record<string, VehiclePartId> = {
  panel_bumper_front: 'bumper_front',
  panel_bumper_rear: 'bumper_rear',
  panel_hood: 'hood',
  boot_lid: 'boot_lid',
  door_L: 'door_L',
  door_R: 'door_R',
  panel_fender_FL: 'fender_FL',
  panel_fender_FR: 'fender_FR',
  panel_quarter_RL: 'quarter_RL',
  panel_quarter_RR: 'quarter_RR',
};

// GLB glass mesh node -> smashable pane id. Headlight lenses stay in the non-smashable core glass mesh.
const GLB_GLASS_PANE_IDS: Record<string, string> = {
  window_windshield: 'windshield',
  window_rear: 'rear',
  window_quarter_L: 'quarter_L',
  window_quarter_R: 'quarter_R',
  window_door_L: 'door_L',
  window_door_R: 'door_R',
};

function makeGlassPane(id: string, geometry: THREE.BufferGeometry, partId?: VehiclePartId): HeroGlassPane {
  geometry.computeBoundingBox();
  const bounds = (geometry.boundingBox ?? new THREE.Box3()).clone();
  const c = bounds.getCenter(new THREE.Vector3());
  const size = bounds.getSize(new THREE.Vector3());
  return {
    id,
    geometry,
    bounds,
    center: [c.x, c.y, c.z],
    halfExtents: [Math.max(0.04, size.x * 0.5), Math.max(0.04, size.y * 0.5), Math.max(0.04, size.z * 0.5)],
    partId,
  };
}

function materialNameOf(mesh: THREE.Mesh): string {
  const mat = Array.isArray(mesh.material) ? mesh.material[0] : mesh.material;
  return mat?.name ?? '';
}

function cloneTransformedGeometry(mesh: THREE.Mesh, invRootWorld: THREE.Matrix4): THREE.BufferGeometry {
  const geom = mesh.geometry.clone();
  const rel = new THREE.Matrix4().multiplyMatrices(invRootWorld, mesh.matrixWorld);
  geom.applyMatrix4(rel);
  if (!geom.getAttribute('normal')) geom.computeVertexNormals();
  return geom;
}

/** Merges cloned indexed GLB parts into one indexed BufferGeometry with vertex colors + aCarPart. */
function mergeHeroParts(parts: RawHeroPart[], colorSize: 3 | 4, withCarPart: boolean): THREE.BufferGeometry {
  let totalVertices = 0;
  let totalIndices = 0;
  for (const part of parts) {
    ensureIndex(part.geom);
    totalVertices += part.geom.getAttribute('position').count;
    totalIndices += part.geom.index!.count;
  }
  const positions = new Float32Array(totalVertices * 3);
  const normals = new Float32Array(totalVertices * 3);
  const colors = new Float32Array(totalVertices * colorSize);
  const partIds = withCarPart ? new Float32Array(totalVertices) : null;
  const IndexArray = totalVertices <= 65535 ? Uint16Array : Uint32Array;
  const indices = new IndexArray(totalIndices);

  let vOffset = 0;
  let iOffset = 0;
  for (const part of parts) {
    const geom = part.geom;
    const pos = geom.getAttribute('position');
    const norm = geom.getAttribute('normal');
    const index = geom.index!;
    const count = pos.count;
    // Read via component accessors so interleaved/non-zero-offset GLTF attributes stay correct.
    for (let i = 0; i < count; i++) {
      const o3 = (vOffset + i) * 3;
      positions[o3] = pos.getX(i);
      positions[o3 + 1] = pos.getY(i);
      positions[o3 + 2] = pos.getZ(i);
      if (norm) {
        normals[o3] = norm.getX(i);
        normals[o3 + 1] = norm.getY(i);
        normals[o3 + 2] = norm.getZ(i);
      }
    }
    if (part.glassRgba) {
      for (let i = 0; i < count; i++) {
        const o = (vOffset + i) * 4;
        colors[o] = part.glassRgba[0];
        colors[o + 1] = part.glassRgba[1];
        colors[o + 2] = part.glassRgba[2];
        colors[o + 3] = part.glassRgba[3];
      }
    } else {
      for (let i = 0; i < count; i++) {
        const y = pos.getY(i);
        const yAo = 0.78 + 0.22 * Math.max(0, Math.min(1, y / 0.55));
        const o = (vOffset + i) * 3;
        colors[o] = yAo;
        colors[o + 1] = yAo;
        colors[o + 2] = yAo;
      }
    }
    if (partIds) partIds.fill(part.partId, vOffset, vOffset + count);
    const srcIdx = index.array;
    for (let i = 0; i < srcIdx.length; i++) indices[iOffset + i] = srcIdx[i] + vOffset;
    vOffset += count;
    iOffset += srcIdx.length;
    geom.dispose();
  }

  const merged = new THREE.BufferGeometry();
  merged.setIndex(new THREE.BufferAttribute(indices, 1));
  merged.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  merged.setAttribute('normal', new THREE.BufferAttribute(normals, 3));
  merged.setAttribute('color', new THREE.BufferAttribute(colors, colorSize));
  if (partIds) merged.setAttribute('aCarPart', new THREE.BufferAttribute(partIds, 1));
  merged.computeBoundingBox();
  merged.computeBoundingSphere();
  return merged;
}

function ensureIndex(geom: THREE.BufferGeometry): void {
  if (geom.index) return;
  const count = geom.getAttribute('position')?.count ?? 0;
  const IndexArray = count <= 65535 ? Uint16Array : Uint32Array;
  const indices = new IndexArray(count);
  for (let i = 0; i < count; i++) indices[i] = i;
  geom.setIndex(new THREE.BufferAttribute(indices, 1));
}

/** Reverse-wound, inward-normal clone for cabin-visible inner faces (FrontSide-safe). */
function createInteriorBackingGeometry(src: THREE.BufferGeometry): THREE.BufferGeometry {
  const geom = src.clone();
  ensureIndex(geom);
  const norm = geom.getAttribute('normal') as THREE.BufferAttribute | undefined;
  if (norm) {
    for (let i = 0; i < norm.count; i++) {
      norm.setXYZ(i, -norm.getX(i), -norm.getY(i), -norm.getZ(i));
    }
    norm.needsUpdate = true;
  }
  const idx = geom.index!;
  const arr = idx.array as Uint16Array | Uint32Array;
  for (let i = 0; i + 2 < arr.length; i += 3) {
    const tmp = arr[i + 1];
    arr[i + 1] = arr[i + 2];
    arr[i + 2] = tmp;
  }
  idx.needsUpdate = true;
  return geom;
}

/**
 * Splits a closed/single-sided body-paint shell into:
 *  - outer: original outward-facing blue triangles,
 *  - inward: triangles whose outward normal already faces the cabin (pillar/door tube inner sides),
 *  - backing: reverse-wound dark copies of the outward-facing triangles for roof/door-skin interiors.
 */
function splitBodyPaintForInterior(src: THREE.BufferGeometry): {
  outer: THREE.BufferGeometry;
  inward: THREE.BufferGeometry;
  backing: THREE.BufferGeometry;
} {
  ensureIndex(src);
  const pos = src.getAttribute('position') as THREE.BufferAttribute;
  const norm = src.getAttribute('normal') as THREE.BufferAttribute;
  const srcIdx = src.index!.array as Uint16Array | Uint32Array;
  const outerIdx: number[] = [];
  const inwardIdx: number[] = [];
  const backingIdx: number[] = [];
  const n = new THREE.Vector3();
  const c = new THREE.Vector3();
  const toCabin = new THREE.Vector3();
  const triCount = Math.floor(srcIdx.length / 3);
  for (let t = 0; t < triCount; t++) {
    const a = srcIdx[t * 3];
    const b = srcIdx[t * 3 + 1];
    const d = srcIdx[t * 3 + 2];
    n.set(norm.getX(a) + norm.getX(b) + norm.getX(d), norm.getY(a) + norm.getY(b) + norm.getY(d), norm.getZ(a) + norm.getZ(b) + norm.getZ(d));
    if (n.lengthSq() < 1e-8) continue;
    n.normalize();
    c.set(
      (pos.getX(a) + pos.getX(b) + pos.getX(d)) / 3,
      (pos.getY(a) + pos.getY(b) + pos.getY(d)) / 3,
      (pos.getZ(a) + pos.getZ(b) + pos.getZ(d)) / 3,
    );
    toCabin.subVectors(CABIN_CENTER, c);
    const facingCabin = n.dot(toCabin) > toCabin.length() * 0.15;
    if (facingCabin) {
      inwardIdx.push(a, b, d);
    } else {
      outerIdx.push(a, b, d);
      backingIdx.push(a, d, b);
    }
  }
  const outer = src.clone();
  outer.setIndex(new THREE.BufferAttribute(new Uint32Array(outerIdx), 1));
  const inward = src.clone();
  inward.setIndex(new THREE.BufferAttribute(new Uint32Array(inwardIdx), 1));
  const backing = createInteriorBackingGeometry(src);
  backing.setIndex(new THREE.BufferAttribute(new Uint32Array(backingIdx), 1));
  return { outer, inward, backing };
}

function resolveChassisSlotMapping(
  slotName: string,
  centerX: number,
): { mapping: HeroMaterialSlotMapping; isGlass: boolean } | null {
  if (slotName === 'glass_tinted' || slotName === 'glass_clear_lens') {
    return {
      mapping: { material: 'hero-car-glass-v1' },
      isGlass: true,
    };
  }
  if (slotName === 'headlight_FL' || slotName === 'headlight_FR') {
    // Engine convention: +X is left (FL). GLB names are flipped on X, so map by actual vertex position.
    const corner: HeroLightCorner = centerX > 0 ? 'FL' : 'FR';
    return {
      mapping: {
        material: 'sport-coupe-v3',
        partId: corner === 'FL' ? SPORT_COUPE_PART.HEADLIGHT_FL : SPORT_COUPE_PART.HEADLIGHT_FR,
        corner,
      },
      isGlass: false,
    };
  }
  if (slotName === 'taillight_RL' || slotName === 'taillight_RR') {
    const corner: HeroLightCorner = centerX > 0 ? 'RL' : 'RR';
    return {
      mapping: {
        material: 'sport-coupe-v3',
        partId: corner === 'RL' ? SPORT_COUPE_PART.TAILLIGHT_RL : SPORT_COUPE_PART.TAILLIGHT_RR,
        corner,
      },
      isGlass: false,
    };
  }
  const fallback = FALLBACK_RAW_SLOT_MAP[slotName as HeroMaterialSlotName];
  if (!fallback) return null;
  return { mapping: fallback, isGlass: false };
}

/** Pure mapping used by the GLB loader and tests; `centerX` resolves coordinate-mapped light corners. */
export function resolveHeroMaterialSlotMapping(
  slotName: string,
  centerX = 0,
): HeroMaterialSlotMapping | null {
  return resolveChassisSlotMapping(slotName, centerX)?.mapping ?? null;
}

function collectHierarchy(root: THREE.Object3D): Array<{ depth: number; name: string; type: string }> {
  const out: Array<{ depth: number; name: string; type: string }> = [];
  const walk = (obj: THREE.Object3D, depth: number): void => {
    out.push({ depth, name: obj.name || '(unnamed)', type: obj.type });
    for (const child of obj.children) walk(child, depth + 1);
  };
  walk(root, 0);
  return out;
}

function computeModelBounds(
  chassis: THREE.BufferGeometry,
  glass: THREE.BufferGeometry | null,
  wheels: Record<HeroWheelSlot, LoadedHeroWheel>,
  parts?: Partial<Record<VehiclePartId, VehiclePartTemplate>>,
  glassPanes?: HeroGlassPane[],
): { bounds: HeroModelMetrics['bounds']; chassisBounds: HeroModelMetrics['chassisBounds'] } {
  chassis.computeBoundingBox();
  const cb = chassis.boundingBox!;
  const chassisBounds: HeroModelMetrics['chassisBounds'] = {
    min: [cb.min.x, cb.min.y, cb.min.z],
    max: [cb.max.x, cb.max.y, cb.max.z],
  };
  const full = cb.clone();
  const tmp = new THREE.Box3();
  if (glass) {
    glass.computeBoundingBox();
    if (glass.boundingBox) full.union(glass.boundingBox);
  }
  if (parts) {
    for (const id of VEHICLE_PART_IDS) {
      const part = parts[id];
      if (part) full.union(part.bounds);
    }
  }
  if (glassPanes) {
    for (const pane of glassPanes) full.union(pane.bounds);
  }
  for (const spec of PLAYER_WHEEL_SPECS) {
    const wheel = wheels[spec.slot];
    if (!wheel) continue;
    wheel.spin.computeBoundingBox();
    if (wheel.spin.boundingBox) {
      tmp.copy(wheel.spin.boundingBox);
      tmp.translate(wheel.anchor);
      full.union(tmp);
    }
  }
  return {
    chassisBounds,
    bounds: {
      min: [full.min.x, full.min.y, full.min.z],
      max: [full.max.x, full.max.y, full.max.z],
    },
  };
}

function computeMeshOffsetY(anchorY: number): number {
  const restCenterLocalY = PLAYER_WHEEL_HARDPOINT_Y - PLAYER_REST_SUSPENSION_LENGTH;
  return restCenterLocalY - anchorY;
}

function createFallbackSteeringWheelGeometry(): THREE.BufferGeometry {
  const parts: RawHeroPart[] = [];
  parts.push({ geom: new THREE.TorusGeometry(0.172, 0.019, 8, 20), partId: SPORT_COUPE_PART.INTERIOR });
  const hub = new THREE.CylinderGeometry(0.056, 0.048, 0.067, 12);
  hub.rotateX(Math.PI / 2);
  hub.translate(0, 0, -0.0115);
  parts.push({ geom: hub, partId: SPORT_COUPE_PART.INTERIOR });
  for (const ang of [0, Math.PI, -Math.PI / 2]) {
    const spoke = new THREE.BoxGeometry(0.028, 0.17, 0.018);
    spoke.translate(0, 0.085, 0);
    spoke.rotateZ(ang - Math.PI / 2);
    parts.push({ geom: spoke, partId: SPORT_COUPE_PART.INTERIOR });
  }
  const merged = mergeHeroParts(parts, 3, true);
  // Match the GLB convention: rim in local X-Z plane, column spin axis = local +Y.
  merged.rotateX(-Math.PI / 2);
  merged.computeBoundingBox();
  merged.computeBoundingSphere();
  return merged;
}

/** Procedural fallback preserving the existing split sport-coupe player car when GLB cannot load. */
export function createFallbackHeroCarModel(): LoadedHeroCarModel {
  const split = createSportCoupeGeometrySplit();
  const splitBody = splitProceduralSportCoupeGeometry(split.chassis);
  split.chassis.dispose();
  const parts: Partial<Record<VehiclePartId, VehiclePartTemplate>> = {};
  for (const p of splitBody.parts) parts[p.id] = p;
  const owned: THREE.BufferGeometry[] = [splitBody.core];
  for (const p of splitBody.parts) {
    owned.push(p.geometry);
    if (p.glassGeometry) owned.push(p.glassGeometry);
  }
  const steeringGeometry = createFallbackSteeringWheelGeometry();
  owned.push(steeringGeometry);
  const steeringWheel: LoadedHeroSteeringWheel = {
    geometry: steeringGeometry,
    pivotLocal: [PLAYER_DRIVER_STEERING_X, PLAYER_DRIVER_STEERING_Y, PLAYER_DRIVER_STEERING_Z],
    pivotQuaternion: new THREE.Quaternion()
      .setFromAxisAngle(new THREE.Vector3(1, 0, 0), THREE.MathUtils.degToRad(-68))
      .toArray() as [number, number, number, number],
  };
  const slots: HeroWheelSlot[] = ['FR', 'FL', 'RR', 'RL'];
  const wheels = {} as Record<HeroWheelSlot, LoadedHeroWheel>;
  const specBySlot = new Map(PLAYER_WHEEL_SPECS.map((spec) => [spec.slot, spec]));
  const rawAnchors: Record<string, [number, number, number]> = {};
  const wheelAnchors = {} as Record<HeroWheelSlot, [number, number, number]>;

  for (let i = 0; i < 4; i++) {
    const wd = split.wheels[i];
    const slot = slots[i];
    const spec = specBySlot.get(slot)!;
    owned.push(wd.spin, wd.caliper);
    // Keep hub anchors aligned with the reconciled widened Jolt hardpoints (spec.x ± 0.905, ± 1.38)
    // while preserving the procedural split geometry's original 0.335m radius and chassis offset.
    const anchor = new THREE.Vector3(spec.x, 0.335, spec.z);
    wheels[slot] = {
      slot,
      anchor,
      spin: wd.spin,
      caliper: wd.caliper,
      mirrored: false,
      steered: spec.steered,
      isRear: spec.isRear,
    };
    rawAnchors[spec.glbAnchorName] = [anchor.x, anchor.y, anchor.z];
    wheelAnchors[slot] = [anchor.x, anchor.y, anchor.z];
  }

  const { bounds, chassisBounds } = computeModelBounds(splitBody.core, null, wheels, parts);
  const meshOffsetY = -0.735;
  const driverEyeMeshLocal = computePlayerDriverEyeMeshLocal(bounds.max[1]);
  const metrics: HeroModelMetrics = {
    source: 'fallback',
    forwardAxis: '+Z',
    bounds,
    chassisBounds,
    rawAnchors,
    wheelAnchors,
    wheelRadius: 0.335,
    wheelWidth: 0.25,
    // Old procedural coupe chassis geometry expects the original -0.735m vertical mesh offset.
    meshOffsetY,
    driverEyeMeshLocal,
    driverEyeLocal: [
      driverEyeMeshLocal[0],
      driverEyeMeshLocal[1] + meshOffsetY,
      driverEyeMeshLocal[2],
    ],
    hierarchy: [
      { depth: 0, name: 'procedural_fallback', type: 'Group' },
      { depth: 1, name: 'chassis_root', type: 'Mesh' },
      { depth: 1, name: 'steering_wheel_pivot', type: 'Group' },
      { depth: 1, name: 'wheel_spin_template', type: 'Mesh' },
      { depth: 1, name: 'brake_caliper_template', type: 'Mesh' },
    ],
    materialSlots: [...HERO_MATERIAL_SLOTS],
    materialMapping: { ...FALLBACK_RAW_SLOT_MAP },
    detachablePartIds: splitBody.parts.map((p) => p.id),
    hasSteeringWheel: true,
  };

  let disposed = false;
  return {
    source: 'fallback',
    chassis: splitBody.core,
    glass: null,
    wheels,
    parts,
    steeringWheel,
    glassPanes: [],
    metrics,
    dispose(): void {
      if (disposed) return;
      disposed = true;
      for (const geom of owned) geom.dispose();
    },
  };
}

async function loadGlbHeroModel(url: string): Promise<LoadedHeroCarModel> {
  const { GLTFLoader } = await import('three/examples/jsm/loaders/GLTFLoader.js');
  const gltf = await new GLTFLoader().loadAsync(url);
  const root = gltf.scene;
  root.updateMatrixWorld(true);

  const chassisRoot = root.getObjectByName('chassis_root');
  const wheelTemplate = root.getObjectByName('wheel_spin_template');
  const caliperTemplate = root.getObjectByName('brake_caliper_template');
  if (!chassisRoot || !wheelTemplate || !caliperTemplate) {
    throw new Error('Hero GLB missing chassis_root / wheel templates.');
  }
  const invChassisWorld = chassisRoot.matrixWorld.clone().invert();

  const rawAnchors: Record<string, [number, number, number]> = {};
  for (const spec of PLAYER_WHEEL_SPECS) {
    const node = root.getObjectByName(spec.glbAnchorName);
    if (!node) throw new Error(`Hero GLB missing ${spec.glbAnchorName}.`);
    const worldPos = new THREE.Vector3();
    node.getWorldPosition(worldPos);
    worldPos.applyMatrix4(invChassisWorld);
    rawAnchors[spec.glbAnchorName] = [worldPos.x, worldPos.y, worldPos.z];
  }

  const pivotNode = root.getObjectByName('steering_wheel_pivot');
  const invPivotWorld = pivotNode ? pivotNode.matrixWorld.clone().invert() : null;
  const coreOpaqueParts: RawHeroPart[] = [];
  const coreGlassParts: RawHeroPart[] = [];
  const coreGlassPaneParts = new Map<string, RawHeroPart[]>();
  const partOpaque = new Map<VehiclePartId, RawHeroPart[]>();
  const partGlass = new Map<VehiclePartId, RawHeroPart[]>();
  for (const id of VEHICLE_PART_IDS) {
    partOpaque.set(id, []);
    partGlass.set(id, []);
  }
  const steeringParts: RawHeroPart[] = [];
  const materialMapping: Record<string, HeroMaterialSlotMapping> = {};
  const materialSlotSet = new Set<string>();

  const pushOpaque = (slotName: string, resolved: { mapping: HeroMaterialSlotMapping }, geom: THREE.BufferGeometry, list: RawHeroPart[]) => {
    const partId = resolved.mapping.partId ?? SPORT_COUPE_PART.PAINT;
    if (slotName === 'body_paint') {
      const split = splitBodyPaintForInterior(geom);
      list.push({ geom: split.outer, partId: SPORT_COUPE_PART.PAINT });
      list.push({ geom: split.inward, partId: SPORT_COUPE_PART.INTERIOR });
      list.push({ geom: split.backing, partId: SPORT_COUPE_PART.INTERIOR });
      geom.dispose();
    } else {
      list.push({ geom, partId });
      if (INTERIOR_BACKING_SLOTS.has(slotName)) {
        list.push({ geom: createInteriorBackingGeometry(geom), partId: SPORT_COUPE_PART.INTERIOR });
      }
    }
  };

  chassisRoot.traverse((obj) => {
    if (!(obj instanceof THREE.Mesh)) return;
    const slotName = materialNameOf(obj);
    if (!slotName) return;
    let ownerPart: VehiclePartId | null = GLB_PART_NODE_IDS[obj.name] ?? null;
    let isSteering = false;
    let cur: THREE.Object3D | null = obj.parent;
    while (cur && cur !== chassisRoot) {
      if (cur.name === 'steering_wheel_pivot') {
        isSteering = true;
        break;
      }
      const pid = GLB_PART_NODE_IDS[cur.name];
      if (pid) {
        ownerPart = pid;
        break;
      }
      cur = cur.parent;
    }
    const geom = cloneTransformedGeometry(obj, isSteering && invPivotWorld ? invPivotWorld : invChassisWorld);
    geom.computeBoundingBox();
    const box = geom.boundingBox!;
    const centerX = (box.min.x + box.max.x) * 0.5;
    const resolved = resolveChassisSlotMapping(slotName, centerX);
    if (!resolved) {
      geom.dispose();
      return;
    }
    materialSlotSet.add(slotName);
    materialMapping[slotName] = resolved.mapping;
    if (isSteering) {
      if (resolved.isGlass) {
        const rgba = GLB_GLASS_RGBA[slotName as 'glass_tinted' | 'glass_clear_lens'] ?? [0.08, 0.1, 0.12, 0.32];
        steeringParts.push({ geom, partId: SPORT_COUPE_PART.GLASS, glassRgba: rgba });
      } else {
        steeringParts.push({ geom, partId: resolved.mapping.partId ?? SPORT_COUPE_PART.INTERIOR });
      }
    } else if (ownerPart) {
      if (resolved.isGlass) {
        const rgba = GLB_GLASS_RGBA[slotName as 'glass_tinted' | 'glass_clear_lens'] ?? [0.08, 0.1, 0.12, 0.32];
        partGlass.get(ownerPart)!.push({ geom, partId: SPORT_COUPE_PART.GLASS, glassRgba: rgba });
      } else {
        pushOpaque(slotName, resolved, geom, partOpaque.get(ownerPart)!);
      }
    } else if (resolved.isGlass) {
      const rgba = GLB_GLASS_RGBA[slotName as 'glass_tinted' | 'glass_clear_lens'] ?? [0.08, 0.1, 0.12, 0.32];
      const paneId = GLB_GLASS_PANE_IDS[obj.name];
      if (paneId) {
        const list = coreGlassPaneParts.get(paneId) ?? [];
        list.push({ geom, partId: SPORT_COUPE_PART.GLASS, glassRgba: rgba });
        coreGlassPaneParts.set(paneId, list);
      } else {
        coreGlassParts.push({ geom, partId: SPORT_COUPE_PART.GLASS, glassRgba: rgba });
      }
    } else {
      pushOpaque(slotName, resolved, geom, coreOpaqueParts);
    }
  });

  const extractTemplateParts = (
    template: THREE.Object3D,
  ): { parts: RawHeroPart[]; tyreBounds?: THREE.Box3; slots: string[] } => {
    const invTemplate = template.matrixWorld.clone().invert();
    const parts: RawHeroPart[] = [];
    const slots: string[] = [];
    let tyreBounds: THREE.Box3 | undefined;
    template.traverse((obj) => {
      if (!(obj instanceof THREE.Mesh)) return;
      const slotName = materialNameOf(obj);
      if (!slotName) return;
      slots.push(slotName);
      const partId = WHEEL_SLOT_TO_PART[slotName];
      if (partId === undefined) return;
      const geom = cloneTransformedGeometry(obj, invTemplate);
      if (slotName === 'tyre_rubber') {
        geom.computeBoundingBox();
        if (geom.boundingBox) tyreBounds = geom.boundingBox.clone();
      }
      parts.push({ geom, partId });
    });
    return { parts, tyreBounds, slots };
  };

  const wheelExtract = extractTemplateParts(wheelTemplate);
  const caliperExtract = extractTemplateParts(caliperTemplate);
  if (wheelExtract.parts.length === 0 || caliperExtract.parts.length === 0) {
    throw new Error('Hero GLB wheel/caliper templates contain no mapped primitives.');
  }
  for (const slotName of [...wheelExtract.slots, ...caliperExtract.slots]) {
    materialSlotSet.add(slotName);
    if (!materialMapping[slotName]) {
      const partId = WHEEL_SLOT_TO_PART[slotName];
      if (partId !== undefined) materialMapping[slotName] = { material: 'sport-coupe-v3', partId };
    }
  }
  const wheelSpinGeom = mergeHeroParts(wheelExtract.parts, 3, true);
  const caliperGeom = mergeHeroParts(caliperExtract.parts, 3, true);
  for (const glassSlot of ['glass_tinted', 'glass_clear_lens'] as const) {
    if (materialSlotSet.has(glassSlot) || glassSlot === 'glass_tinted') {
      materialMapping[glassSlot] = { material: 'hero-car-glass-v1' };
    }
  }
  const chassisGeom = mergeHeroParts(coreOpaqueParts, 3, true);
  const glassGeom = coreGlassParts.length > 0 ? mergeHeroParts(coreGlassParts, 4, false) : null;
  const glassPanes: HeroGlassPane[] = [];
  const corePaneGeoms: THREE.BufferGeometry[] = [];
  for (const [paneId, paneParts] of coreGlassPaneParts) {
    const paneGeom = mergeHeroParts(paneParts, 4, false);
    corePaneGeoms.push(paneGeom);
    glassPanes.push(makeGlassPane(paneId, paneGeom));
  }

  const parts: Partial<Record<VehiclePartId, VehiclePartTemplate>> = {};
  for (const id of VEHICLE_PART_IDS) {
    const op = partOpaque.get(id)!;
    const gl = partGlass.get(id)!;
    if (op.length === 0 && gl.length === 0) continue;
    const opGeom = op.length > 0 ? mergeHeroParts(op, 3, true) : null;
    const glGeom = gl.length > 0 ? mergeHeroParts(gl, 4, false) : null;
    if (opGeom) {
      parts[id] = createVehiclePartTemplate(id, opGeom, glGeom);
    } else if (glGeom) {
      parts[id] = createVehiclePartTemplate(id, glGeom, null);
    }
  }
  for (const doorId of ['door_L', 'door_R'] as const) {
    const doorGlass = parts[doorId]?.glassGeometry;
    if (doorGlass) glassPanes.push(makeGlassPane(doorId, doorGlass, doorId));
  }

  let steeringWheel: LoadedHeroSteeringWheel | null = null;
  if (pivotNode && steeringParts.length > 0) {
    const swGeom = mergeHeroParts(steeringParts, 3, true);
    const worldPos = new THREE.Vector3();
    pivotNode.getWorldPosition(worldPos);
    worldPos.applyMatrix4(invChassisWorld);
    const pivotQ = new THREE.Quaternion();
    pivotNode.getWorldQuaternion(pivotQ);
    const chassisQ = new THREE.Quaternion();
    chassisRoot.getWorldQuaternion(chassisQ);
    pivotQ.premultiply(chassisQ.invert());
    steeringWheel = {
      geometry: swGeom,
      pivotLocal: [worldPos.x, worldPos.y, worldPos.z],
      pivotQuaternion: [pivotQ.x, pivotQ.y, pivotQ.z, pivotQ.w],
    };
  }

  const tyreBox = wheelExtract.tyreBounds;
  const wheelRadius = tyreBox ? (tyreBox.max.y - tyreBox.min.y) * 0.5 : 0.34;
  const wheelWidth = tyreBox ? tyreBox.max.x - tyreBox.min.x : 0.25;

  const wheels = {} as Record<HeroWheelSlot, LoadedHeroWheel>;
  const wheelAnchors = {} as Record<HeroWheelSlot, [number, number, number]>;
  for (const spec of PLAYER_WHEEL_SPECS) {
    const raw = rawAnchors[spec.glbAnchorName];
    // Keep raw GLB anchors for audit; apply the outward +0.5 tyre-width stance to effective anchors.
    const anchor = new THREE.Vector3(spec.x, raw[1], raw[2]);
    wheels[spec.slot] = {
      slot: spec.slot,
      anchor,
      spin: wheelSpinGeom,
      caliper: caliperGeom,
      mirrored: spec.mirrored,
      steered: spec.steered,
      isRear: spec.isRear,
    };
    wheelAnchors[spec.slot] = [anchor.x, anchor.y, anchor.z];
  }

  const { bounds, chassisBounds } = computeModelBounds(chassisGeom, glassGeom, wheels, parts, glassPanes);
  const hierarchy = collectHierarchy(root);
  const firstAnchor = PLAYER_WHEEL_SPECS[0];
  const firstAnchorY = rawAnchors[firstAnchor.glbAnchorName]?.[1] ?? firstAnchor.glbAnchorY;
  const meshOffsetY = computeMeshOffsetY(firstAnchorY);
  const driverEyeMeshLocal = computePlayerDriverEyeMeshLocal(bounds.max[1]);
  // Ensure every documented GLB material slot has an explicit mapping entry.
  for (const slot of HERO_MATERIAL_SLOTS) {
    if (!materialMapping[slot]) {
      materialMapping[slot] = FALLBACK_RAW_SLOT_MAP[slot];
    }
  }
  const orderedSlots = [
    ...HERO_MATERIAL_SLOTS.filter((slot) => materialSlotSet.has(slot)),
    ...[...materialSlotSet].filter((slot) => !(HERO_MATERIAL_SLOTS as readonly string[]).includes(slot)),
  ];

  const metrics: HeroModelMetrics = {
    source: 'glb',
    forwardAxis: '+Z',
    bounds,
    chassisBounds,
    rawAnchors,
    wheelAnchors,
    wheelRadius,
    wheelWidth,
    meshOffsetY,
    driverEyeMeshLocal,
    driverEyeLocal: [
      driverEyeMeshLocal[0],
      driverEyeMeshLocal[1] + meshOffsetY,
      driverEyeMeshLocal[2],
    ],
    hierarchy,
    materialSlots: orderedSlots,
    materialMapping,
    detachablePartIds: Object.keys(parts) as VehiclePartId[],
    hasSteeringWheel: steeringWheel !== null,
  };

  // Dispose original GLTF resources after cloning/merging (no GPU leaks on async swap).
  const disposedMaterials = new Set<THREE.Material>();
  root.traverse((obj) => {
    if (!(obj instanceof THREE.Mesh)) return;
    obj.geometry.dispose();
    const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
    for (const m of mats) {
      if (m && !disposedMaterials.has(m)) {
        disposedMaterials.add(m);
        const material = m as THREE.MeshStandardMaterial;
        material.map?.dispose();
        material.normalMap?.dispose();
        material.roughnessMap?.dispose();
        material.metalnessMap?.dispose();
        material.emissiveMap?.dispose();
        material.dispose();
      }
    }
  });

  const owned: THREE.BufferGeometry[] = [chassisGeom, wheelSpinGeom, caliperGeom];
  if (glassGeom) owned.push(glassGeom);
  for (const paneGeom of corePaneGeoms) owned.push(paneGeom);
  for (const id of VEHICLE_PART_IDS) {
    const p = parts[id];
    if (p) {
      owned.push(p.geometry);
      if (p.glassGeometry) owned.push(p.glassGeometry);
    }
  }
  if (steeringWheel) owned.push(steeringWheel.geometry);
  let disposed = false;
  return {
    source: 'glb',
    chassis: chassisGeom,
    glass: glassGeom,
    wheels,
    parts,
    steeringWheel,
    glassPanes,
    metrics,
    dispose(): void {
      if (disposed) return;
      disposed = true;
      for (const geom of owned) geom.dispose();
    },
  };
}

/** Loads the staged hero GLB in browsers, with graceful procedural fallback in Node/tests or on error. */
export async function loadHeroCarModel(
  options: { url?: string; forceFallback?: boolean } = {},
): Promise<LoadedHeroCarModel> {
  if (options.forceFallback || typeof window === 'undefined' || typeof document === 'undefined') {
    return createFallbackHeroCarModel();
  }
  try {
    return await loadGlbHeroModel(options.url ?? HERO_CAR_GLB_URL);
  } catch (err) {
    console.warn('[carModelLoader] Hero GLB failed; using procedural fallback.', err);
    return createFallbackHeroCarModel();
  }
}
