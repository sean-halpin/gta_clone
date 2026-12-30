import * as THREE from 'three';
import { CITY_CONFIG } from '../config/cityConfig';
import { createSportCoupeGeometry } from '../world/sportCoupe';
import type { CarSoftBody } from './carSoftBody';
import type { ImpactEvent } from '../physics/joltWorld';

export type VehiclePartId =
  | 'bumper_front'
  | 'bumper_rear'
  | 'hood'
  | 'boot_lid'
  | 'door_L'
  | 'door_R'
  | 'fender_FL'
  | 'fender_FR'
  | 'quarter_RL'
  | 'quarter_RR';

export const VEHICLE_PART_IDS: readonly VehiclePartId[] = [
  'bumper_front',
  'bumper_rear',
  'hood',
  'boot_lid',
  'door_L',
  'door_R',
  'fender_FL',
  'fender_FR',
  'quarter_RL',
  'quarter_RR',
];

export const VEHICLE_PART_LABELS: Record<VehiclePartId, string> = {
  bumper_front: 'Front Bumper',
  bumper_rear: 'Rear Bumper',
  hood: 'Hood',
  boot_lid: 'Boot Lid',
  door_L: 'Left Door',
  door_R: 'Right Door',
  fender_FL: 'Front Left Fender',
  fender_FR: 'Front Right Fender',
  quarter_RL: 'Rear Left Quarter',
  quarter_RR: 'Rear Right Quarter',
};

export interface VehiclePartTemplate {
  id: VehiclePartId;
  geometry: THREE.BufferGeometry;
  glassGeometry: THREE.BufferGeometry | null;
  bounds: THREE.Box3;
  center: [number, number, number];
  halfExtents: [number, number, number];
}

export interface PartDamageState {
  id: VehiclePartId;
  bent: boolean;
  detached: boolean;
  hitCount: number;
  detachCount: number;
}

export function createVehiclePartTemplate(
  id: VehiclePartId,
  geometry: THREE.BufferGeometry,
  glassGeometry: THREE.BufferGeometry | null = null,
): VehiclePartTemplate {
  geometry.computeBoundingBox();
  const bounds = (geometry.boundingBox ?? new THREE.Box3()).clone();
  if (glassGeometry) {
    glassGeometry.computeBoundingBox();
    if (glassGeometry.boundingBox) bounds.union(glassGeometry.boundingBox);
  }
  const centerVec = bounds.getCenter(new THREE.Vector3());
  const size = bounds.getSize(new THREE.Vector3());
  return {
    id,
    geometry,
    glassGeometry,
    bounds,
    center: [centerVec.x, centerVec.y, centerVec.z],
    halfExtents: [Math.max(0.05, size.x * 0.5), Math.max(0.05, size.y * 0.5), Math.max(0.05, size.z * 0.5)],
  };
}

export interface VehiclePartRuntimeOptions {
  template: VehiclePartTemplate;
  root: THREE.Object3D;
  opaqueMesh: THREE.Object3D;
  glassMesh?: THREE.Object3D | null;
}

/** Runtime state for one detachable body part: rest geometry cache + damage flags + visual binding. */
export class VehiclePartRuntime {
  readonly id: VehiclePartId;
  readonly geometry: THREE.BufferGeometry;
  readonly glassGeometry: THREE.BufferGeometry | null;
  readonly bounds: THREE.Box3;
  readonly center: [number, number, number];
  readonly halfExtents: [number, number, number];
  readonly root: THREE.Object3D;
  readonly opaqueMesh: THREE.Object3D;
  readonly glassMesh: THREE.Object3D | null;

  bent = false;
  detached = false;
  hitCount = 0;
  detachCount = 0;

  private readonly restPositions: Float32Array;
  private readonly restNormals: Float32Array | null;
  private readonly restGlassPositions: Float32Array | null;
  private readonly restGlassNormals: Float32Array | null;

  constructor(opts: VehiclePartRuntimeOptions) {
    const t = opts.template;
    this.id = t.id;
    this.geometry = t.geometry;
    this.glassGeometry = t.glassGeometry;
    this.bounds = t.bounds;
    this.center = t.center;
    this.halfExtents = t.halfExtents;
    this.root = opts.root;
    this.opaqueMesh = opts.opaqueMesh;
    this.glassMesh = opts.glassMesh ?? null;

    const pos = t.geometry.getAttribute('position') as THREE.BufferAttribute;
    const norm = t.geometry.getAttribute('normal') as THREE.BufferAttribute | undefined;
    this.restPositions = new Float32Array(pos.array as Float32Array);
    this.restNormals = norm ? new Float32Array(norm.array as Float32Array) : null;
    if (t.glassGeometry) {
      const gpos = t.glassGeometry.getAttribute('position') as THREE.BufferAttribute;
      const gnorm = t.glassGeometry.getAttribute('normal') as THREE.BufferAttribute | undefined;
      this.restGlassPositions = new Float32Array(gpos.array as Float32Array);
      this.restGlassNormals = gnorm ? new Float32Array(gnorm.array as Float32Array) : null;
    } else {
      this.restGlassPositions = null;
      this.restGlassNormals = null;
    }
  }

  restoreGeometry(): void {
    const pos = this.geometry.getAttribute('position') as THREE.BufferAttribute;
    (pos.array as Float32Array).set(this.restPositions);
    pos.needsUpdate = true;
    const norm = this.geometry.getAttribute('normal') as THREE.BufferAttribute | undefined;
    if (norm && this.restNormals) {
      (norm.array as Float32Array).set(this.restNormals);
      norm.needsUpdate = true;
    }
    if (this.glassGeometry && this.restGlassPositions) {
      const gpos = this.glassGeometry.getAttribute('position') as THREE.BufferAttribute;
      (gpos.array as Float32Array).set(this.restGlassPositions);
      gpos.needsUpdate = true;
      const gnorm = this.glassGeometry.getAttribute('normal') as THREE.BufferAttribute | undefined;
      if (gnorm && this.restGlassNormals) {
        (gnorm.array as Float32Array).set(this.restGlassNormals);
        gnorm.needsUpdate = true;
      }
    }
    this.geometry.computeBoundingSphere();
    this.glassGeometry?.computeBoundingSphere();
  }

  /** Creates a detached debris geometry centered at the part bounds center (keeps current dent). */
  createDetachedGeometry(): THREE.BufferGeometry {
    const clone = this.geometry.clone();
    const [cx, cy, cz] = this.center;
    clone.translate(-cx, -cy, -cz);
    clone.computeBoundingSphere();
    return clone;
  }
}

export interface VehicleDamageCallbacks {
  onDetach: (part: VehiclePartRuntime, event: ImpactEvent) => void;
  onReattach: (part: VehiclePartRuntime) => void;
}

export interface VehicleDamageResult {
  hit: VehiclePartId[];
  bent: VehiclePartId[];
  detached: VehiclePartId[];
}

/** Shared per-vehicle panel damage tracker used by both the player car and parked cars. */
export class VehicleDamageSystem {
  private readonly partsById = new Map<VehiclePartId, VehiclePartRuntime>();
  private readonly tmpPoint = new THREE.Vector3();

  constructor(
    private readonly softBody: CarSoftBody,
    readonly parts: readonly VehiclePartRuntime[],
    private readonly callbacks: VehicleDamageCallbacks,
  ) {
    for (const part of parts) this.partsById.set(part.id, part);
  }

  getPart(id: VehiclePartId): VehiclePartRuntime | undefined {
    return this.partsById.get(id);
  }

  getStates(): PartDamageState[] {
    return this.parts.map((p) => ({
      id: p.id,
      bent: p.bent,
      detached: p.detached,
      hitCount: p.hitCount,
      detachCount: p.detachCount,
    }));
  }

  /**
   * Applies an impact to per-part damage state. Contact point is in visual mesh local space
   * (geometry local), closingSpeedKmh is the relative surface closing speed at the contact point.
   */
  processImpact(
    event: ImpactEvent,
    visualLocalX: number,
    visualLocalY: number,
    visualLocalZ: number,
  ): VehicleDamageResult {
    const result: VehicleDamageResult = { hit: [], bent: [], detached: [] };
    if (this.parts.length === 0) return result;
    const cfg = CITY_CONFIG.softBody;
    const margin = Math.max(0, cfg.partHitMargin);
    this.tmpPoint.set(visualLocalX, visualLocalY, visualLocalZ);

    // Resolve a single best-matching panel for this impact (containment first, then margin).
    let best: VehiclePartRuntime | null = null;
    let bestDist = Infinity;
    for (const part of this.parts) {
      if (part.detached) continue;
      if (!part.bounds.containsPoint(this.tmpPoint)) continue;
      const dx = visualLocalX - part.center[0];
      const dy = visualLocalY - part.center[1];
      const dz = visualLocalZ - part.center[2];
      const d = dx * dx + dy * dy + dz * dz;
      if (d < bestDist) {
        bestDist = d;
        best = part;
      }
    }
    if (!best) {
      // Every car-shell impact should map to a panel: fall back to the nearest panel within
      // the configured margin (or a 0.45m safety radius for roof/pillar-adjacent contacts).
      const searchRadius = Math.max(margin, 0.45);
      let nearDist = searchRadius + 1e-6;
      for (const part of this.parts) {
        if (part.detached) continue;
        const d = part.bounds.distanceToPoint(this.tmpPoint);
        if (d < nearDist) {
          nearDist = d;
          best = part;
        }
      }
    }
    // On a qualifying second hit, prefer detaching an already-bent panel near the contact
    // instead of bending an adjacent fresh panel if the contact point shifted slightly.
    if (event.closingSpeedKmh >= cfg.partDetachSpeedKmh) {
      let bentBest: VehiclePartRuntime | null = null;
      let bentDist = Math.max(margin, 0.35) + 1e-6;
      for (const part of this.parts) {
        if (part.detached || !part.bent) continue;
        const d = part.bounds.distanceToPoint(this.tmpPoint);
        if (d < bentDist) {
          bentDist = d;
          bentBest = part;
        }
      }
      if (bentBest) best = bentBest;
    }
    if (!best) return result;
    result.hit.push(best.id);
    if (best.bent && event.closingSpeedKmh >= cfg.partDetachSpeedKmh) {
      // Second qualifying impact on an already-bent part detaches it once.
      best.detached = true;
      best.detachCount += 1;
      best.hitCount += 1;
      this.softBody.removeGeometry(best.geometry);
      if (best.glassGeometry) this.softBody.removeGeometry(best.glassGeometry);
      this.callbacks.onDetach(best, event);
      result.detached.push(best.id);
    } else if (!best.bent && event.closingSpeedKmh >= cfg.partBendMinSpeedKmh) {
      best.bent = true;
      best.hitCount += 1;
      result.bent.push(best.id);
    } else if (event.closingSpeedKmh >= cfg.partBendMinSpeedKmh) {
      best.hitCount += 1;
    }
    return result;
  }

  /** Restores all attached/detached parts, re-binds detached geometry, and repairs the cage. */
  repairAll(): void {
    for (const part of this.parts) {
      const wasDetached = part.detached;
      part.restoreGeometry();
      if (wasDetached) {
        this.softBody.addGeometry(part.geometry);
        if (part.glassGeometry) this.softBody.addGeometry(part.glassGeometry);
        part.detached = false;
        this.callbacks.onReattach(part);
      }
      part.bent = false;
      part.hitCount = 0;
      part.detachCount = 0;
    }
    this.softBody.repair();
  }
}

function extractTrianglesGeometry(
  src: THREE.BufferGeometry,
  vertexIndices: number[],
): THREE.BufferGeometry {
  const remap = new Map<number, number>();
  const oldVerts: number[] = [];
  const newIndices = new Uint32Array(vertexIndices.length);
  for (let i = 0; i < vertexIndices.length; i++) {
    // `vertexIndices` already contains resolved source vertex indices (i0, i1, i2).
    const oldIdx = vertexIndices[i];
    let ni = remap.get(oldIdx);
    if (ni === undefined) {
      ni = oldVerts.length;
      remap.set(oldIdx, ni);
      oldVerts.push(oldIdx);
    }
    newIndices[i] = ni;
  }
  if (oldVerts.length === 0) {
    const empty = new THREE.BufferGeometry();
    empty.setAttribute('position', new THREE.BufferAttribute(new Float32Array(0), 3));
    return empty;
  }
  const geom = new THREE.BufferGeometry();
  for (const [name, attr] of Object.entries(src.attributes)) {
    const a = attr as THREE.BufferAttribute;
    const itemSize = a.itemSize;
    const arr = a.array as ArrayLike<number>;
    const out = new Float32Array(oldVerts.length * itemSize);
    for (let ni = 0; ni < oldVerts.length; ni++) {
      const oi = oldVerts[ni];
      for (let k = 0; k < itemSize; k++) out[ni * itemSize + k] = arr[oi * itemSize + k];
    }
    geom.setAttribute(name, new THREE.BufferAttribute(out, itemSize));
  }
  geom.setIndex(new THREE.BufferAttribute(oldVerts.length <= 65535 ? new Uint16Array(newIndices) : newIndices, 1));
  geom.computeBoundingBox();
  geom.computeBoundingSphere();
  return geom;
}

function classifyProceduralTriangle(cx: number, cy: number, cz: number): VehiclePartId | 'core' {
  if (cz > 2.03) return 'bumper_front';
  if (cz < -2.03) return 'bumper_rear';
  if (cz > 0.82 && cy > 0.55 && Math.abs(cx) < 0.80) return 'hood';
  if (cz < -1.42 && cz >= -2.03 && cy > 0.76 && Math.abs(cx) < 0.82) return 'boot_lid';
  if (cz > -0.85 && cz < 0.85 && Math.abs(cx) > 0.52 && cy > 0.28) {
    return cx < 0 ? 'door_L' : 'door_R';
  }
  if (cz >= 0.72 && cz <= 2.03 && Math.abs(cx) > 0.55 && cy > 0.24 && cy < 0.98) {
    return cx < 0 ? 'fender_FL' : 'fender_FR';
  }
  if (cz <= -0.82 && cz >= -2.03 && Math.abs(cx) > 0.55 && cy > 0.24 && cy < 1.0) {
    return cx < 0 ? 'quarter_RL' : 'quarter_RR';
  }
  return 'core';
}

/**
 * Splits the single-draw procedural parked coupe into a permanent core plus the same 10
 * detachable panel/door/hood/boot regions used by the player GLB, preserving all vertex attrs.
 */
export function splitProceduralSportCoupeGeometry(
  src: THREE.BufferGeometry,
): { core: THREE.BufferGeometry; parts: VehiclePartTemplate[] } {
  const indexAttr = src.index;
  const triCount = Math.floor((indexAttr ? indexAttr.count : src.getAttribute('position').count) / 3);
  const pos = src.getAttribute('position') as THREE.BufferAttribute;
  const buckets = new Map<VehiclePartId | 'core', number[]>();
  buckets.set('core', []);
  for (const id of VEHICLE_PART_IDS) buckets.set(id, []);
  const idx = indexAttr ? indexAttr.array : null;
  for (let t = 0; t < triCount; t++) {
    const i0 = idx ? (idx[t * 3] as number) : t * 3;
    const i1 = idx ? (idx[t * 3 + 1] as number) : t * 3 + 1;
    const i2 = idx ? (idx[t * 3 + 2] as number) : t * 3 + 2;
    const cx = (pos.getX(i0) + pos.getX(i1) + pos.getX(i2)) / 3;
    const cy = (pos.getY(i0) + pos.getY(i1) + pos.getY(i2)) / 3;
    const cz = (pos.getZ(i0) + pos.getZ(i1) + pos.getZ(i2)) / 3;
    const bucket = classifyProceduralTriangle(cx, cy, cz);
    buckets.get(bucket)!.push(i0, i1, i2);
  }
  const core = extractTrianglesGeometry(src, buckets.get('core')!);
  const parts: VehiclePartTemplate[] = [];
  for (const id of VEHICLE_PART_IDS) {
    const triList = buckets.get(id)!;
    if (triList.length === 0) continue;
    const geom = extractTrianglesGeometry(src, triList);
    parts.push(createVehiclePartTemplate(id, geom));
  }
  return { core, parts };
}

/** Builds fresh split geometry templates for a procedural parked coupe (caller owns geometries). */
export function createProceduralParkedParts(): {
  core: THREE.BufferGeometry;
  parts: VehiclePartTemplate[];
} {
  const src = createSportCoupeGeometry();
  const res = splitProceduralSportCoupeGeometry(src);
  src.dispose();
  return res;
}
