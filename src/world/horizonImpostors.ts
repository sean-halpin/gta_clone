import * as THREE from 'three';
import { CITY_CONFIG, getSunAngles } from '../config/cityConfig';
import {
  ANALYTIC_NIGHT_UNIFORMS,
  SHARED_HEIGHT_FOG_GLSL,
} from '../lighting/analyticNightLighting';
import { generateCell } from './cityLayout';
import { type CityConfig, getCellSize } from './config';
import { ATMOSPHERE_FOG_GLSL, ATMOSPHERE_UNIFORMS, CITY_CLOUD_SHADOW_GLSL } from '../lighting/atmosphere';
import { GAMEPLAY_CAMERA_UNIFORMS } from '../camera/gameplayCameraUniforms';
import {
  CROWN_UPLIGHT_GLSL, FACADE_BAY_STRIDE, FACADE_LIGHT_UNIFORMS, ROOM_EMISSION_GLSL,
  ROOM_OCCUPANCY_GLSL,
} from '../lighting/facadeLighting';
import { HORIZON_SHADOW_GLSL, HORIZON_SHADOW_UNIFORMS } from '../lighting/horizonShadow';
import { WINDOW_PANE_LIGHTING_GLSL } from '../lighting/windowPaneLighting';
import { HorizonShadowMap } from './horizonShadowMap';
import { computeRooftopSilhouetteBoxes, computeTierLayout } from './manhattan/ManhattanBuildingGenerator';
import { buildHlodMacroMassingBoxes } from './hlodSilhouette';
import { type ArchitecturalStyle, METRIC, STYLE_PALETTES } from './manhattan/types';
import { stripHiddenBottomFaces } from './manhattan/geometryUtils';
import { RENDER_ORDER } from '../rendering/renderOrder';
import { canHideImpostorForChunk } from './chunkLifecycle';
import {
  lod1DistanceOpacity,
  lod1SwapOpacity,
  LOD1_SWAP_INNER_M,
  LOD1_SWAP_OUTER_M,
  LOD1_SWAP_TIME_SECONDS,
  type Lod1SwapState,
} from './lodTransitions';

// Every LOD2 cell now carries the same macro shaft/setback/crown boxes as LOD1.
// 96k slots cover a full 2.6km ring while retaining one instanced draw per pass.
const MAX_IMPOSTOR_INSTANCES = 96000;
export const HORIZON_SECTOR_COUNT = 8;
const HORIZON_SECTOR_CAPACITY = MAX_IMPOSTOR_INSTANCES / HORIZON_SECTOR_COUNT;
const HORIZON_TRANSITION_CAPACITY = 2048;
const HORIZON_SECTOR_FINE_DIVISIONS = 4;
const HORIZON_SECTOR_RADIAL_DIVISIONS = 8;
const HORIZON_SECTOR_ANGLE_OFFSET = Math.PI / HORIZON_SECTOR_COUNT;
const MAX_HORIZON_CELLS_PER_FRAME = 32;
const IMPOSTOR_REBUILD_STRIDE_CELLS = 1;

const IMP_TIER_LOD2 = 0;
const IMP_TIER_LOD1 = 1;
const IMP_VIS_LOD2 = 102;
const IMP_VIS_LOD1 = 153;
const IMP_VIS_COMMITTED_LOD1 = 230;

export interface HlodTierCounts {
  lod0HeroCells: number;
  lod1ProxyCells: number;
  lod2HorizonCells: number;
  trackedCells: number;
}

function styleToId(style: ArchitecturalStyle): number {
  return style === 'international' ? 2 : style === 'beaux-arts' ? 1 : 0;
}

const compareSlotIndices = (a: number, b: number): number => a - b;

/** Eight equal 45-degree radial wedges around the active ring anchor. */
export function getHorizonSectorIndex(dx: number, dz: number): number {
  const angle = (Math.atan2(dz, dx) + Math.PI * 2 + HORIZON_SECTOR_ANGLE_OFFSET) % (Math.PI * 2);
  return Math.min(HORIZON_SECTOR_COUNT - 1, Math.floor((angle / (Math.PI * 2)) * HORIZON_SECTOR_COUNT + 1e-9));
}

/**
 * Keep only the outside-facing walls that can be seen from the camera inside a
 * radial sector, plus the roof. Axis-centered sectors retain both adjacent
 * side orientations because their 45° wedge straddles the axis. This is an
 * exact back-face cull for the inward-facing horizon view, not a silhouette LOD.
 */
export function createHorizonSectorBoxGeometry(base: THREE.BufferGeometry, sector: number): THREE.BufferGeometry {
  const geometry = base.clone();
  const index = base.index;
  const normal = base.getAttribute('normal');
  if (!index || !normal) return geometry;
  const centerAngle = (sector % HORIZON_SECTOR_COUNT) * (Math.PI * 2 / HORIZON_SECTOR_COUNT);
  const radialX = Math.cos(centerAngle);
  const radialZ = Math.sin(centerAngle);
  const keepBothX = Math.abs(radialX) < 1e-6;
  const keepBothZ = Math.abs(radialZ) < 1e-6;
  const inwardX = radialX >= 0 ? -1 : 1;
  const inwardZ = radialZ >= 0 ? -1 : 1;
  const filtered: number[] = [];
  for (let i = 0; i + 2 < index.count; i += 3) {
    const vertex = index.getX(i);
    const nx = normal.getX(vertex);
    const ny = normal.getY(vertex);
    const nz = normal.getZ(vertex);
    const visibleFace = ny > 0.5 ||
      (Math.abs(nx) > 0.5 && (keepBothX || nx * inwardX > 0.5)) ||
      (Math.abs(nz) > 0.5 && (keepBothZ || nz * inwardZ > 0.5));
    if (!visibleFace) continue;
    filtered.push(index.getX(i), index.getX(i + 1), index.getX(i + 2));
  }
  geometry.setIndex(new THREE.BufferAttribute(new Uint16Array(filtered), 1));
  return geometry;
}

const LINEAR_PALETTE_BYTES = new Map<number, number>();
{
  const color = new THREE.Color();
  for (const palette of Object.values(STYLE_PALETTES)) {
    for (const hex of [palette.wall, palette.spandrel, palette.trim, palette.mullion]) {
      color.setHex(hex);
      const r = Math.round(color.r * 255);
      const g = Math.round(color.g * 255);
      const b = Math.round(color.b * 255);
      LINEAR_PALETTE_BYTES.set(hex, (r << 16) | (g << 8) | b);
    }
  }
}

function packColorBytes(target: Uint8Array, offset: number, hex: number): void {
  const packed = LINEAR_PALETTE_BYTES.get(hex) ?? 0;
  target[offset] = packed >>> 16;
  target[offset + 1] = (packed >>> 8) & 255;
  target[offset + 2] = packed & 255;
}

/**
 * 1-draw-call, 100% Opaque Early-Z Far-Horizon Skyscraper Impostor Ring.
 * Built directly on THREE.MeshStandardMaterial + onBeforeCompile so distant impostors
 * execute the EXACT same GGX BRDF, PMREM IBL reflections, HemisphereLight, DirectionalLight,
 * shared height fog, exposure, tone mapping, and 32^3 3D LUT as real buildings.
 * - Retired instances collapse in the vertex shader; committed LOD1 proxies use two shared opaque-depth/alpha passes.
 * - Samples 3 baked orthographic G-buffer atlases (albedo+AO, normal+ORM, window mask).
 */
export class HorizonImpostorManager {
  /** Group root keeps the legacy visibility handle while each radial sector owns a cullable draw. */
  readonly mesh: THREE.Group;
  readonly sectorMeshes: THREE.InstancedMesh[] = [];
  readonly sectorBlendMeshes: THREE.InstancedMesh[] = [];
  readonly primaryMesh: THREE.InstancedMesh;
  readonly transitionBlendMesh: THREE.InstancedMesh;
  readonly material: THREE.MeshStandardMaterial;
  readonly transitionBlendMaterial: THREE.MeshStandardMaterial;
  readonly uniforms: Record<string, THREE.IUniform>;
  readonly shadowHeightMap: HorizonShadowMap;
  private readonly sectorGeometries: THREE.BufferGeometry[] = [];
  private readonly transitionGeometries: THREE.BufferGeometry[] = [];
  private readonly sectorBounds = Array.from({ length: HORIZON_SECTOR_COUNT }, () => new THREE.Box3());
  private readonly sectorFineBounds = Array.from(
    { length: HORIZON_SECTOR_COUNT * HORIZON_SECTOR_FINE_DIVISIONS * HORIZON_SECTOR_RADIAL_DIVISIONS },
    () => new THREE.Box3(),
  );
  private readonly sectorBoundsMin = new THREE.Vector3();
  private readonly sectorBoundsMax = new THREE.Vector3();
  private readonly sectorFrustum = new THREE.Frustum();
  private readonly sectorProjectionView = new THREE.Matrix4();
  private readonly activeTransitionSectors = new Uint8Array(HORIZON_SECTOR_COUNT);
  private readonly instanceMatrices = new Float32Array(MAX_IMPOSTOR_INSTANCES * 16);
  private readonly sectorHighWater = new Uint16Array(HORIZON_SECTOR_COUNT);
  private readonly sectorFreeSlots: number[][] = Array.from({ length: HORIZON_SECTOR_COUNT }, () => []);
  private readonly transitionSectorCounts = new Uint16Array(HORIZON_SECTOR_COUNT);
  private readonly transitionCellSlots = new Map<string, Array<{ sector: number; slot: number }>>();
  private readonly transitionSlotOwners = Array.from({ length: HORIZON_SECTOR_COUNT }, () =>
    new Array<string | undefined>(HORIZON_TRANSITION_CAPACITY));
  private readonly transitionSlotSources = Array.from({ length: HORIZON_SECTOR_COUNT }, () =>
    new Uint32Array(HORIZON_TRANSITION_CAPACITY));
  private readonly transitionMatrixAttrs: THREE.InstancedBufferAttribute[] = [];
  private readonly transitionMasonryAttrs: THREE.InstancedBufferAttribute[] = [];
  private readonly transitionSpandrelAttrs: THREE.InstancedBufferAttribute[] = [];
  private readonly transitionTrimAttrs: THREE.InstancedBufferAttribute[] = [];
  private readonly transitionLayoutAttrs: THREE.InstancedBufferAttribute[] = [];
  private readonly transitionStyleSeedAttrs: THREE.InstancedBufferAttribute[] = [];
  private readonly transitionBoundsAttrs: THREE.InstancedBufferAttribute[] = [];
  private readonly transitionOriginAttrs: THREE.InstancedBufferAttribute[] = [];
  private readonly transitionVisibilityAttrs: THREE.InstancedBufferAttribute[] = [];
  private readonly dirtyReleasedSlots: number[] = [];
  private readonly masonryAttrs: THREE.InstancedBufferAttribute[] = [];
  private readonly spandrelAttrs: THREE.InstancedBufferAttribute[] = [];
  private readonly trimAttrs: THREE.InstancedBufferAttribute[] = [];
  private readonly layoutAttrs: THREE.InstancedBufferAttribute[] = [];
  private readonly styleSeedAttrs: THREE.InstancedBufferAttribute[] = [];
  private readonly boundsAttrs: THREE.InstancedBufferAttribute[] = [];
  private readonly originAttrs: THREE.InstancedBufferAttribute[] = [];
  private readonly visibilityAttrs: THREE.InstancedBufferAttribute[] = [];
  private readonly config: CityConfig;

  // Compact packed instanced attributes
  private readonly masonryColors = new Uint8Array(MAX_IMPOSTOR_INSTANCES * 4);
  private readonly spandrelColors = new Uint8Array(MAX_IMPOSTOR_INSTANCES * 3);
  private readonly trimColors = new Uint8Array(MAX_IMPOSTOR_INSTANCES * 3);
  private readonly layoutMetrics = new Float32Array(MAX_IMPOSTOR_INSTANCES * 4);
  // style id (0..5) plus the high seed byte * 8 preserves room-hash inputs
  // while using one vertex attribute instead of separate style/window vectors.
  private readonly styleSeeds = new Float32Array(MAX_IMPOSTOR_INSTANCES);
  private readonly tierBounds = new Float32Array(MAX_IMPOSTOR_INSTANCES * 3);
  private readonly localOrigins = new Float32Array(MAX_IMPOSTOR_INSTANCES * 2);
  private readonly visibilityFlags = new Uint8Array(MAX_IMPOSTOR_INSTANCES);
  private readonly tierFlags = new Uint8Array(MAX_IMPOSTOR_INSTANCES);
  private readonly coreSlotFlags = new Uint8Array(MAX_IMPOSTOR_INSTANCES);

  private readonly instanceCellKeys: string[] = [];
  private readonly cellToSlots = new Map<string, { slots: number[]; detailed: boolean }>();
  private readonly committedCellState = new Map<string, boolean>();
  private readonly transitionStates = new Map<string, Lod1SwapState>();
  private readonly transitionStateList: Lod1SwapState[] = [];
  private readonly dirtyVisibilitySlots: number[] = [];
  private readonly dirtyMasonrySlots: number[] = [];
  private readonly pendingRingAdds: Array<{
    cx: number; cz: number; key: string; detailed: boolean; distSq: number; estimatedBytes?: number;
    payload?: {
      cell: ReturnType<typeof generateCell>;
      layout: ReturnType<typeof computeTierLayout>;
      macroBoxes?: ReturnType<typeof buildHlodMacroMassingBoxes>;
    };
  }> = [];
  private pendingRingCursor = 0;
  private highWaterCount = 0;

  private ringX = Number.POSITIVE_INFINITY;
  private ringZ = Number.POSITIVE_INFINITY;
  private pendingUploadBytes = 0;
  lastUpdateSyncedVisibility = false;
  private lastHorizonRadius = -1;
  private lastLod1ProxyRadiusM = -1;
  private lastInwardEpsilon = -1;
  private atlasTextures: THREE.Texture[] = [];
  private disposed = false;

  /** Read-only per-instance payload for an explicit visual seam audit. */
  getAuditCellInstanceState(key: string): Record<string, unknown> {
    const entry = this.cellToSlots.get(key);
    const instances = (entry?.slots ?? []).map((slot) => {
      const m = slot * 16;
      const c = slot * 4;
      const q = slot * 4;
      const b = slot * 3;
      const o = slot * 2;
      return {
        slot,
        sectorIndex: Math.floor(slot / HORIZON_SECTOR_CAPACITY),
        visible: this.visibilityFlags[slot] / 255,
        matrix: Array.from(this.instanceMatrices.slice(m, m + 16)),
        masonryColor: Array.from(this.masonryColors.slice(c, c + 3)),
        masonryAlpha: this.masonryColors[c + 3],
        spandrelColor: Array.from(this.spandrelColors.slice(c, c + 3)),
        trimColor: Array.from(this.trimColors.slice(c, c + 3)),
        layoutMetrics: Array.from(this.layoutMetrics.slice(q, q + 4)),
        styleId: this.styleSeeds[slot] % 8,
        roomSeedHighByte: Math.floor(this.styleSeeds[slot] / 8),
        tierBounds: Array.from(this.tierBounds.slice(b, b + 3)),
        localOrigin: Array.from(this.localOrigins.slice(o, o + 2)),
      };
    });
    return { key, detailed: entry?.detailed ?? null, count: instances.length, instances };
  }

  /** Audit-only visibility isolation for a locked single-cell LOD seam capture. */
  setOnlyCellVisibleForAudit(key: string | null): void {
    let start = MAX_IMPOSTOR_INSTANCES;
    let end = -1;
    for (let slot = 0; slot < MAX_IMPOSTOR_INSTANCES; slot++) {
      const target = key && this.instanceCellKeys[slot] === key ? IMP_VIS_LOD1 : 0;
      if (this.visibilityFlags[slot] === target) continue;
      this.visibilityFlags[slot] = target;
      start = Math.min(start, slot);
      end = slot;
    }
    if (end >= start) {
      this.pendingUploadBytes += this.markSlotRange(this.visibilityAttrs, start, end - start + 1);
    }
  }

  /** Audit-only single-cell override: the LOD1 tier is solid; 0 hides its proxy. */
  setCellVisibleForAudit(key: string, visible: boolean): void {
    const entry = this.cellToSlots.get(key);
    if (!entry) return;
    let start = MAX_IMPOSTOR_INSTANCES;
    let end = -1;
    const target = visible ? IMP_VIS_LOD1 : 0;
    for (const slot of entry.slots) {
      if (this.visibilityFlags[slot] === target) continue;
      this.visibilityFlags[slot] = target;
      start = Math.min(start, slot);
      end = Math.max(end, slot);
    }
    if (end >= start) {
      this.pendingUploadBytes += this.markSlotRange(this.visibilityAttrs, start, end - start + 1);
    }
  }

  /** Current CPU mirror of a cell's GPU visibility bytes for deterministic seam tests/audits. */
  getCellVisibilityBytesForAudit(key: string): number[] {
    const entry = this.cellToSlots.get(key);
    if (!entry) return [];
    return entry.slots.map((slot) => this.visibilityFlags[slot]);
  }

  private markSlotRange(attrs: THREE.InstancedBufferAttribute[], startSlot: number, countSlots: number): number {
    if (countSlots <= 0) return 0;
    const itemSize = attrs[0]?.itemSize ?? 1;
    const endSlot = startSlot + countSlots;
    let bytes = 0;
    for (let sector = 0; sector < HORIZON_SECTOR_COUNT; sector++) {
      const sectorStart = sector * HORIZON_SECTOR_CAPACITY;
      const sectorEnd = sectorStart + HORIZON_SECTOR_CAPACITY;
      const overlapStart = Math.max(startSlot, sectorStart);
      const overlapEnd = Math.min(endSlot, sectorEnd);
      if (overlapEnd <= overlapStart) continue;
      const attr = attrs[sector];
      const localStart = (overlapStart - sectorStart) * itemSize;
      const count = (overlapEnd - overlapStart) * itemSize;
      attr.addUpdateRange(localStart, count);
      attr.needsUpdate = true;
      bytes += count * attr.array.BYTES_PER_ELEMENT;
    }
    return bytes;
  }

  private markDirtySlots(attrs: THREE.InstancedBufferAttribute[], slots: number[], maxGap = 4): number {
    if (slots.length === 0) return 0;
    slots.sort(compareSlotIndices);
    let bytes = 0;
    let start = slots[0];
    let end = start;
    const flush = () => { bytes += this.markSlotRange(attrs, start, end - start + 1); };
    for (let i = 1; i < slots.length; i++) {
      const slot = slots[i];
      if (slot <= end + maxGap + 1) {
        end = slot;
      } else {
        flush();
        start = end = slot;
      }
    }
    flush();
    slots.length = 0;
    return bytes;
  }

  private copyTransitionSlot(sector: number, targetSlot: number, sourceSlot: number): void {
    this.transitionMatrixAttrs[sector].array.set(
      this.instanceMatrices.subarray(sourceSlot * 16, sourceSlot * 16 + 16), targetSlot * 16,
    );
    const copy = (source: Uint8Array | Float32Array, itemSize: number, target: THREE.InstancedBufferAttribute) => {
      target.array.set(source.subarray(sourceSlot * itemSize, sourceSlot * itemSize + itemSize), targetSlot * itemSize);
    };
    copy(this.masonryColors, 4, this.transitionMasonryAttrs[sector]);
    copy(this.spandrelColors, 3, this.transitionSpandrelAttrs[sector]);
    copy(this.trimColors, 3, this.transitionTrimAttrs[sector]);
    copy(this.layoutMetrics, 4, this.transitionLayoutAttrs[sector]);
    copy(this.styleSeeds, 1, this.transitionStyleSeedAttrs[sector]);
    copy(this.tierBounds, 3, this.transitionBoundsAttrs[sector]);
    copy(this.localOrigins, 2, this.transitionOriginAttrs[sector]);
    this.transitionVisibilityAttrs[sector].array[targetSlot] = this.visibilityFlags[sourceSlot];
  }

  private markTransitionSlotDirty(sector: number, slot: number): void {
    const matrix = this.transitionMatrixAttrs[sector];
    matrix.addUpdateRange(slot * 16, 16);
    matrix.needsUpdate = true;
    this.pendingUploadBytes += 16 * matrix.array.BYTES_PER_ELEMENT;
    const attrs = [
      this.transitionMasonryAttrs[sector],
      this.transitionSpandrelAttrs[sector],
      this.transitionTrimAttrs[sector],
      this.transitionLayoutAttrs[sector],
      this.transitionStyleSeedAttrs[sector],
      this.transitionBoundsAttrs[sector],
      this.transitionOriginAttrs[sector],
      this.transitionVisibilityAttrs[sector],
    ];
    for (const attr of attrs) {
      attr.addUpdateRange(slot * attr.itemSize, attr.itemSize);
      attr.needsUpdate = true;
      this.pendingUploadBytes += attr.itemSize * attr.array.BYTES_PER_ELEMENT;
    }
  }

  private addTransitionCell(key: string, sourceSlots: readonly number[]): void {
    if (this.transitionCellSlots.has(key)) return;
    const refs: Array<{ sector: number; slot: number }> = [];
    for (const sourceSlot of sourceSlots) {
      if (this.tierFlags[sourceSlot] !== IMP_TIER_LOD1) continue;
      const sector = Math.floor(sourceSlot / HORIZON_SECTOR_CAPACITY);
      const targetSlot = this.transitionSectorCounts[sector];
      if (targetSlot >= HORIZON_TRANSITION_CAPACITY) continue;
      this.transitionSectorCounts[sector] = targetSlot + 1;
      this.copyTransitionSlot(sector, targetSlot, sourceSlot);
      this.transitionSlotOwners[sector][targetSlot] = key;
      this.transitionSlotSources[sector][targetSlot] = sourceSlot;
      refs.push({ sector, slot: targetSlot });
      this.markTransitionSlotDirty(sector, targetSlot);
      this.sectorBlendMeshes[sector].count = targetSlot + 1;
    }
    if (refs.length > 0) this.transitionCellSlots.set(key, refs);
  }

  private removeTransitionCell(key: string): void {
    const refs = this.transitionCellSlots.get(key);
    if (!refs) return;
    while (refs.length > 0) {
      const ref = refs.pop()!;
      const { sector, slot } = ref;
      const lastSlot = this.transitionSectorCounts[sector] - 1;
      if (lastSlot < 0) continue;
      if (slot !== lastSlot) {
        const movedOwner = this.transitionSlotOwners[sector][lastSlot];
        const movedSource = this.transitionSlotSources[sector][lastSlot];
        this.copyTransitionSlot(sector, slot, movedSource);
        this.transitionSlotSources[sector][slot] = movedSource;
        this.transitionSlotOwners[sector][slot] = movedOwner;
        const movedRefs = movedOwner ? this.transitionCellSlots.get(movedOwner) : undefined;
        const movedRef = movedRefs?.find((candidate) => candidate.sector === sector && candidate.slot === lastSlot);
        if (movedRef) movedRef.slot = slot;
        this.markTransitionSlotDirty(sector, slot);
      }
      this.transitionSlotOwners[sector][lastSlot] = undefined;
      this.transitionSectorCounts[sector] = lastSlot;
      this.sectorBlendMeshes[sector].count = lastSlot;
    }
    this.transitionCellSlots.delete(key);
  }

  private syncSectorCountsAndBounds(): void {
    const sphere = new THREE.Sphere();
    const point = new THREE.Vector3();
    const farA = new THREE.Vector3();
    const farB = new THREE.Vector3();
    const center = new THREE.Vector3();
    for (const bounds of this.sectorFineBounds) bounds.makeEmpty();
    for (let sector = 0; sector < HORIZON_SECTOR_COUNT; sector++) {
      const count = this.sectorHighWater[sector];
      const main = this.sectorMeshes[sector];
      const blend = this.sectorBlendMeshes[sector];
      main.count = count;
      blend.count = this.transitionSectorCounts[sector];
      const base = sector * HORIZON_SECTOR_CAPACITY;
      let firstSlot = -1;
      let maxHalfDiagonal = 0;
      const bounds = this.sectorBounds[sector].makeEmpty();
      const sectorCenterAngle = sector * ((Math.PI * 2) / HORIZON_SECTOR_COUNT);
      const sectorWidth = (Math.PI * 2) / HORIZON_SECTOR_COUNT;
      for (let local = 0; local < count; local++) {
        const slot = base + local;
        if (!this.instanceCellKeys[slot]) continue;
        const o = slot * 16;
        const hx = Math.abs(this.instanceMatrices[o]) * 0.5 + 0.5;
        const hy = Math.abs(this.instanceMatrices[o + 5]) * 0.5 + 0.5;
        const hz = Math.abs(this.instanceMatrices[o + 10]) * 0.5 + 0.5;
        if (firstSlot < 0) firstSlot = slot;
        maxHalfDiagonal = Math.max(maxHalfDiagonal, Math.hypot(hx, hy, hz));
        this.sectorBoundsMin.set(
          this.instanceMatrices[o + 12] - hx,
          this.instanceMatrices[o + 13] - hy,
          this.instanceMatrices[o + 14] - hz,
        );
        this.sectorBoundsMax.set(
          this.instanceMatrices[o + 12] + hx,
          this.instanceMatrices[o + 13] + hy,
          this.instanceMatrices[o + 14] + hz,
        );
        bounds.expandByPoint(this.sectorBoundsMin).expandByPoint(this.sectorBoundsMax);
        const dx = this.instanceMatrices[o + 12] - this.ringX;
        const dz = this.instanceMatrices[o + 14] - this.ringZ;
        // Bucket strictly within the owning `sector` slice. After a ring recenter,
        // previously allocated instances stay in their original sector mesh even if
        // their angle relative to the new (ringX, ringZ) crosses a wedge boundary;
        // re-bucketing by raw angle put their AABB into a sibling sector and caused
        // false-positive frustum culls of the owning sector.
        let relAngle = Math.atan2(dz, dx) - sectorCenterAngle;
        while (relAngle > Math.PI) relAngle -= Math.PI * 2;
        while (relAngle < -Math.PI) relAngle += Math.PI * 2;
        const localNorm = (relAngle + HORIZON_SECTOR_ANGLE_OFFSET) / sectorWidth;
        const localFine = Math.max(
          0,
          Math.min(HORIZON_SECTOR_FINE_DIVISIONS - 1, Math.floor(localNorm * HORIZON_SECTOR_FINE_DIVISIONS)),
        );
        const fineIndex = sector * HORIZON_SECTOR_FINE_DIVISIONS + localFine;
        const radialDistance = Math.hypot(dx, dz);
        const radialIndex = Math.max(
          0,
          Math.min(
            HORIZON_SECTOR_RADIAL_DIVISIONS - 1,
            Math.floor((radialDistance / Math.max(CITY_CONFIG.horizon.horizonRadius, 1)) * HORIZON_SECTOR_RADIAL_DIVISIONS),
          ),
        );
        const boundsIndex = fineIndex * HORIZON_SECTOR_RADIAL_DIVISIONS + radialIndex;
        this.sectorFineBounds[boundsIndex].expandByPoint(this.sectorBoundsMin).expandByPoint(this.sectorBoundsMax);
      }
      if (firstSlot < 0) {
        sphere.center.set(0, 0, 0);
        sphere.radius = 0;
        bounds.makeEmpty();
      } else {
        const getPoint = (slot: number, target: THREE.Vector3) => {
          const o = slot * 16;
          return target.set(this.instanceMatrices[o + 12], this.instanceMatrices[o + 13], this.instanceMatrices[o + 14]);
        };
        getPoint(firstSlot, farA);
        let farthest = -1;
        for (let local = 0; local < count; local++) {
          const slot = base + local;
          if (!this.instanceCellKeys[slot]) continue;
          getPoint(slot, point);
          const d = farA.distanceToSquared(point);
          if (d > farthest) { farthest = d; getPoint(slot, farB); }
        }
        farthest = -1;
        for (let local = 0; local < count; local++) {
          const slot = base + local;
          if (!this.instanceCellKeys[slot]) continue;
          getPoint(slot, point);
          const d = farB.distanceToSquared(point);
          if (d > farthest) { farthest = d; getPoint(slot, center); }
        }
        sphere.center.copy(farB).add(center).multiplyScalar(0.5);
        sphere.radius = Math.sqrt(farthest) * 0.5;
        for (let local = 0; local < count; local++) {
          const slot = base + local;
          if (!this.instanceCellKeys[slot]) continue;
          getPoint(slot, point);
          const distance = point.distanceTo(sphere.center);
          if (distance > sphere.radius) {
            const nextRadius = (sphere.radius + distance) * 0.5;
            sphere.center.addScaledVector(point.sub(sphere.center), (nextRadius - sphere.radius) / distance);
            sphere.radius = nextRadius;
          }
        }
        sphere.radius += maxHalfDiagonal;
      }
      main.boundingSphere = sphere.clone();
      blend.boundingSphere = sphere.clone();
    }
  }

  /**
   * Apply tight world-space sector bounds before scene traversal. Three's default
   * InstancedMesh sphere test cannot reject radial wedges whose enclosing spheres
   * include the camera, so it leaves the whole skyline active.
   */
  updateFrustumVisibility(camera: THREE.Camera): void {
    camera.updateMatrixWorld(true);
    this.sectorProjectionView.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
    this.sectorFrustum.setFromProjectionMatrix(this.sectorProjectionView);
    for (let sector = 0; sector < HORIZON_SECTOR_COUNT; sector++) {
      const main = this.sectorMeshes[sector];
      const inView = this.mesh.visible && main.count > 0 && this.sectorIntersectsFrustum(sector, this.sectorFrustum);
      main.visible = inView;
      const transitionVisible = inView && this.activeTransitionSectors[sector] !== 0;
      this.sectorBlendMeshes[sector].visible = transitionVisible;
    }
  }

  private sectorIntersectsFrustum(sector: number, frustum: THREE.Frustum): boolean {
    const start = sector * HORIZON_SECTOR_FINE_DIVISIONS * HORIZON_SECTOR_RADIAL_DIVISIONS;
    for (let fine = 0; fine < HORIZON_SECTOR_FINE_DIVISIONS; fine++) {
      const angularStart = start + fine * HORIZON_SECTOR_RADIAL_DIVISIONS;
      for (let radial = 0; radial < HORIZON_SECTOR_RADIAL_DIVISIONS; radial++) {
        const bounds = this.sectorFineBounds[angularStart + radial];
        if (!bounds.isEmpty() && frustum.intersectsBox(bounds)) return true;
      }
    }
    return false;
  }

  /** Audit-only read of a sector's conservative world-space AABB. */
  getSectorBoundsForAudit(sector: number): THREE.Box3 {
    return this.sectorBounds[sector].clone();
  }

  /** Audit-only check for false-positive sector frustum culls across all active instances. */
  countFalseCulledInstancesForAudit(camera: THREE.Camera): {
    falseCullCount: number;
    activeInstanceCount: number;
    visibleSectorCount: number;
  } {
    this.updateFrustumVisibility(camera);
    const frustum = this.sectorFrustum;
    let falseCullCount = 0;
    let activeInstanceCount = 0;
    let visibleSectorCount = 0;
    const min = new THREE.Vector3();
    const max = new THREE.Vector3();
    const box = new THREE.Box3();
    for (let sector = 0; sector < HORIZON_SECTOR_COUNT; sector++) {
      const sectorVisible = this.sectorMeshes[sector].visible;
      if (sectorVisible) visibleSectorCount += 1;
      const base = sector * HORIZON_SECTOR_CAPACITY;
      for (let local = 0; local < this.sectorHighWater[sector]; local++) {
        const slot = base + local;
        if (!this.instanceCellKeys[slot] || this.visibilityFlags[slot] < 64) continue;
        activeInstanceCount += 1;
        if (sectorVisible) continue;
        const o = slot * 16;
        const hx = Math.abs(this.instanceMatrices[o]) * 0.5;
        const hy = Math.abs(this.instanceMatrices[o + 5]) * 0.5;
        const hz = Math.abs(this.instanceMatrices[o + 10]) * 0.5;
        min.set(
          this.instanceMatrices[o + 12] - hx,
          this.instanceMatrices[o + 13] - hy,
          this.instanceMatrices[o + 14] - hz,
        );
        max.set(
          this.instanceMatrices[o + 12] + hx,
          this.instanceMatrices[o + 13] + hy,
          this.instanceMatrices[o + 14] + hz,
        );
        box.set(min, max);
        if (frustum.intersectsBox(box)) falseCullCount += 1;
      }
    }
    return { falseCullCount, activeInstanceCount, visibleSectorCount };
  }

  constructor(config: CityConfig) {
    this.config = config;
    this.shadowHeightMap = new HorizonShadowMap(config);
    const makeSectorAttribute = <T extends Uint8Array | Float32Array>(array: T, itemSize: number, normalized = false) => {
      const attrs: THREE.InstancedBufferAttribute[] = [];
      for (let sector = 0; sector < HORIZON_SECTOR_COUNT; sector++) {
        const start = sector * HORIZON_SECTOR_CAPACITY * itemSize;
        const end = start + HORIZON_SECTOR_CAPACITY * itemSize;
        attrs.push(new THREE.InstancedBufferAttribute(array.subarray(start, end), itemSize, normalized).setUsage(THREE.DynamicDrawUsage));
      }
      return attrs;
    };
    const baseGeometry = stripHiddenBottomFaces(new THREE.BoxGeometry(1, 1, 1));
    baseGeometry.deleteAttribute('uv');
    this.masonryAttrs.push(...makeSectorAttribute(this.masonryColors, 4, true));
    this.spandrelAttrs.push(...makeSectorAttribute(this.spandrelColors, 3, true));
    this.trimAttrs.push(...makeSectorAttribute(this.trimColors, 3, true));
    this.layoutAttrs.push(...makeSectorAttribute(this.layoutMetrics, 4));
    this.styleSeedAttrs.push(...makeSectorAttribute(this.styleSeeds, 1));
    this.boundsAttrs.push(...makeSectorAttribute(this.tierBounds, 3));
    this.originAttrs.push(...makeSectorAttribute(this.localOrigins, 2));
    this.visibilityAttrs.push(...makeSectorAttribute(this.visibilityFlags, 1, true));

    for (let sector = 0; sector < HORIZON_SECTOR_COUNT; sector++) {
      const geometry = createHorizonSectorBoxGeometry(baseGeometry, sector);
      geometry.setAttribute('aMasonryColor', this.masonryAttrs[sector]);
      geometry.setAttribute('aSpandrelColor', this.spandrelAttrs[sector]);
      geometry.setAttribute('aTrimColor', this.trimAttrs[sector]);
      geometry.setAttribute('aLayoutMetrics', this.layoutAttrs[sector]);
      geometry.setAttribute('aStyleSeed', this.styleSeedAttrs[sector]);
      geometry.setAttribute('aTierBounds', this.boundsAttrs[sector]);
      geometry.setAttribute('aLocalOrigin', this.originAttrs[sector]);
      geometry.setAttribute('aVisibility', this.visibilityAttrs[sector]);
      this.sectorGeometries.push(geometry);

      // Transition overlays contain only committed LOD1 macro boxes. Keeping a
      // compact per-sector instance buffer avoids re-submitting the entire
      // 96k-instance horizon for every active seam fade.
      const transitionGeometry = createHorizonSectorBoxGeometry(baseGeometry, sector);
      const matrixAttr = new THREE.InstancedBufferAttribute(new Float32Array(HORIZON_TRANSITION_CAPACITY * 16), 16).setUsage(THREE.DynamicDrawUsage);
      const masonryAttr = new THREE.InstancedBufferAttribute(new Uint8Array(HORIZON_TRANSITION_CAPACITY * 4), 4, true).setUsage(THREE.DynamicDrawUsage);
      const spandrelAttr = new THREE.InstancedBufferAttribute(new Uint8Array(HORIZON_TRANSITION_CAPACITY * 3), 3, true).setUsage(THREE.DynamicDrawUsage);
      const trimAttr = new THREE.InstancedBufferAttribute(new Uint8Array(HORIZON_TRANSITION_CAPACITY * 3), 3, true).setUsage(THREE.DynamicDrawUsage);
      const layoutAttr = new THREE.InstancedBufferAttribute(new Float32Array(HORIZON_TRANSITION_CAPACITY * 4), 4).setUsage(THREE.DynamicDrawUsage);
      const styleSeedAttr = new THREE.InstancedBufferAttribute(new Float32Array(HORIZON_TRANSITION_CAPACITY), 1).setUsage(THREE.DynamicDrawUsage);
      const boundsAttr = new THREE.InstancedBufferAttribute(new Float32Array(HORIZON_TRANSITION_CAPACITY * 3), 3).setUsage(THREE.DynamicDrawUsage);
      const originAttr = new THREE.InstancedBufferAttribute(new Float32Array(HORIZON_TRANSITION_CAPACITY * 2), 2).setUsage(THREE.DynamicDrawUsage);
      const visibilityAttr = new THREE.InstancedBufferAttribute(new Uint8Array(HORIZON_TRANSITION_CAPACITY), 1, true).setUsage(THREE.DynamicDrawUsage);
      transitionGeometry.setAttribute('aMasonryColor', masonryAttr);
      transitionGeometry.setAttribute('aSpandrelColor', spandrelAttr);
      transitionGeometry.setAttribute('aTrimColor', trimAttr);
      transitionGeometry.setAttribute('aLayoutMetrics', layoutAttr);
      transitionGeometry.setAttribute('aStyleSeed', styleSeedAttr);
      transitionGeometry.setAttribute('aTierBounds', boundsAttr);
      transitionGeometry.setAttribute('aLocalOrigin', originAttr);
      transitionGeometry.setAttribute('aVisibility', visibilityAttr);
      this.transitionGeometries.push(transitionGeometry);
      this.transitionMatrixAttrs.push(matrixAttr);
      this.transitionMasonryAttrs.push(masonryAttr);
      this.transitionSpandrelAttrs.push(spandrelAttr);
      this.transitionTrimAttrs.push(trimAttr);
      this.transitionLayoutAttrs.push(layoutAttr);
      this.transitionStyleSeedAttrs.push(styleSeedAttr);
      this.transitionBoundsAttrs.push(boundsAttr);
      this.transitionOriginAttrs.push(originAttr);
      this.transitionVisibilityAttrs.push(visibilityAttr);
    }

    this.uniforms = {
      ...HORIZON_SHADOW_UNIFORMS,
      ...FACADE_LIGHT_UNIFORMS,
      ...ATMOSPHERE_UNIFORMS,
      ...GAMEPLAY_CAMERA_UNIFORMS,
      uOpenGlassArea: { value: CITY_CONFIG.horizon.openGlassArea },
      uSidewalkY: { value: CITY_CONFIG.streetscape.sidewalkHeight },
      uUpperFacadeBrightness: ANALYTIC_NIGHT_UNIFORMS.uUpperFacadeBrightness,
      uAmbientShadowFloor: ANALYTIC_NIGHT_UNIFORMS.uAmbientShadowFloor,
      uCanyonBounceIntensity: ANALYTIC_NIGHT_UNIFORMS.uCanyonBounceIntensity,
      uCanyonBounceColor: ANALYTIC_NIGHT_UNIFORMS.uCanyonBounceColor,
      uShaderLodDistance: { value: CITY_CONFIG.horizon.shaderLodDistance },
      uFarBloomAttenuation: { value: CITY_CONFIG.horizon.farBloomAttenuation },
      uNightFactor: ANALYTIC_NIGHT_UNIFORMS.uNightFactor,
      uImpostorFogEnabled: { value: CITY_CONFIG.horizon.impostorFogEnabled ? 1.0 : 0.0 },
      uVertexAoIntensity: { value: CITY_CONFIG.horizon.impostorVertexAoIntensity },
      uLod0HeroRadiusM: { value: CITY_CONFIG.streaming.chunkLoadRadius },
      uHlodNowSeconds: { value: 0 },
      uSunPerMeter: { value: new THREE.Vector2(0.49 / 0.53, 0.69 / 0.53) },
      uSkyZenithColor: { value: new THREE.Color(CITY_CONFIG.skyDome.zenithColor) },
      uFogColor: ANALYTIC_NIGHT_UNIFORMS.uFogColor,
      uFogStart: ANALYTIC_NIGHT_UNIFORMS.uFogStart,
      uFogDensity: ANALYTIC_NIGHT_UNIFORMS.uFogDensity,
      uHeightFogFalloff: ANALYTIC_NIGHT_UNIFORMS.uHeightFogFalloff,
      uMaxMidFogOpacity: ANALYTIC_NIGHT_UNIFORMS.uMaxMidFogOpacity,
      uOuterHorizonFadeStart: ANALYTIC_NIGHT_UNIFORMS.uOuterHorizonFadeStart,
      uOuterHorizonFadeEnd: ANALYTIC_NIGHT_UNIFORMS.uOuterHorizonFadeEnd,
      uHorizonRadius: ANALYTIC_NIGHT_UNIFORMS.uHorizonRadius,
      uHeightFogEnabled: ANALYTIC_NIGHT_UNIFORMS.uHeightFogEnabled,
      uAtlasEnabled: { value: 0.0 },
      uAtlasAoStrength: { value: 0.72 },
      uAtlasAlbedoAo: { value: null },
      uAtlasNormalOrm: { value: null },
      uAtlasWindowMask: { value: null },
    };

    this.material = new THREE.MeshStandardMaterial({
      color: 0xffffff,
      roughness: 1.0,
      metalness: 1.0,
      envMapIntensity: 0.72,
      fog: true,
      toneMapped: true,
      transparent: false,
    });
    this.material.customProgramCacheKey = () => 'horizon-impostor-pbr-smooth-hlod-v4-packed-seed';
    this.material.onBeforeCompile = (shader) => {
      Object.assign(shader.uniforms, this.uniforms);
      shader.uniforms.uHlodRenderPass = { value: 0.0 };

      shader.vertexShader = shader.vertexShader
        .replace(
          '#include <common>',
          /* glsl */ `
          #include <common>
          attribute vec4 aMasonryColor;
          attribute vec3 aSpandrelColor;
          attribute vec3 aTrimColor;
          attribute vec4 aLayoutMetrics;
          attribute float aStyleSeed;
          attribute vec3 aTierBounds;
          attribute vec2 aLocalOrigin;
          attribute float aVisibility;
          varying float vImpSwapOpacity;
          uniform float uHlodRenderPass;
          uniform float uHlodNowSeconds;
          uniform float uLod0HeroRadiusM;
          uniform float uVertexAoIntensity;
          uniform vec3 uGameplayCameraPos;
          uniform mat4 uGameplayView;
          uniform mat4 uGameplayProj;

          varying vec3 vImpWorldPos;
          varying vec3 vImpWorldNormal;
          varying vec3 vImpLocalNormal;
          varying vec3 vMasonryColor;
          varying vec3 vSpandrelColor;
          varying vec3 vTrimColor;
          flat varying vec4 vLayoutMetrics;
          flat varying float vRoomSeedHighByte;
          varying float vStyleId;
          varying vec3 vTierBounds;
          varying vec2 vLocalOrigin;
          varying float vImpAo;
          varying vec4 vRoofMetrics;
          varying float vImpFogDepth;
          `,
        )
        .replace(
          '#include <project_vertex>',
          /* glsl */ `
          bool isCommittedLod1 = aVisibility >= 0.85;
          if (aVisibility < 0.25 || (uHlodRenderPass < 0.5 && isCommittedLod1) ||
              (uHlodRenderPass > 0.5 && !isCommittedLod1)) {
            gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
            return;
          }
          vImpSwapOpacity = 1.0;
          if (isCommittedLod1) {
            vec3 committedOrigin = (modelMatrix * vec4(instanceMatrix[3].xyz, 1.0)).xyz;
            float swapDistance = length(committedOrigin.xz - uGameplayCameraPos.xz);
            float distanceOpacity = smoothstep(${LOD1_SWAP_INNER_M.toFixed(1)}, ${LOD1_SWAP_OUTER_M.toFixed(1)}, swapDistance);
            float elapsed = aMasonryColor.a > 0.999 ? 1.0 : fract(uHlodNowSeconds - aMasonryColor.a);
            float timeOpacity = aMasonryColor.a > 0.999
              ? 0.0
              : 1.0 - smoothstep(0.0, ${LOD1_SWAP_TIME_SECONDS.toFixed(2)}, elapsed);
            vImpSwapOpacity = max(distanceOpacity, timeOpacity);
            if (vImpSwapOpacity <= 0.001) {
              gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
              return;
            }
          }
          // Sector bounds are deliberately conservative AABBs. Reject individual
          // building instances that fall outside the camera frustum while keeping
          // the box's complete macro silhouette intact whenever any part can enter
          // view. This is a vertex-only early-out: opaque depth and fragment shading
          // remain unchanged, with no CPU-side per-frame instance walk or upload.
          vec3 impCenterView = (uGameplayView * modelMatrix * instanceMatrix * vec4(0.0, 0.0, 0.0, 1.0)).xyz;
          float impHalfDiagonal = 0.5 * length(vec3(
            length(instanceMatrix[0].xyz),
            length(instanceMatrix[1].xyz),
            length(instanceMatrix[2].xyz)
          ));
          float impDepth = -impCenterView.z;
          if (impDepth > impHalfDiagonal) {
            vec4 impCenterClip = uGameplayProj * vec4(impCenterView, 1.0);
            vec2 impCenterNdc = impCenterClip.xy / max(impCenterClip.w, 0.0001);
            float impNearestDepth = max(impDepth - impHalfDiagonal, 0.001);
            vec2 impProjectionScale = vec2(uGameplayProj[0][0], uGameplayProj[1][1]);
            // Include the off-axis perspective term: the sphere can grow in NDC
            // as its near side moves closer, so radius*P/depth alone is too small
            // near the left/right/top/bottom frustum edges.
            vec2 impRadiusNdc = impHalfDiagonal * (impProjectionScale + abs(impCenterNdc)) / impNearestDepth;
            if (any(greaterThan(abs(impCenterNdc), vec2(1.0) + impRadiusNdc))) {
              gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
              return;
            }
          }
          vMasonryColor = aMasonryColor.rgb;
          vSpandrelColor = aSpandrelColor;
          vTrimColor = aTrimColor;
          vLayoutMetrics = aLayoutMetrics;
          vStyleId = mod(aStyleSeed, 8.0);
          vRoomSeedHighByte = floor(aStyleSeed / 8.0);
          vTierBounds = aTierBounds;
          vLocalOrigin = aLocalOrigin;
          vImpLocalNormal = normal;

          mat4 impInstMat = modelMatrix;
          #ifdef USE_INSTANCING
            impInstMat = modelMatrix * instanceMatrix;
          #endif
          vec4 impWorldPosition = impInstMat * vec4(transformed, 1.0);
          vImpWorldPos = impWorldPosition.xyz;
          vImpWorldNormal = normalize(mat3(impInstMat) * objectNormal);
          vRoofMetrics = vec4(position.xz + 0.5, impInstMat[0].x, impInstMat[2].z);

          float streetAo = mix(0.76, 1.0, smoothstep(0.0, 4.0, impWorldPosition.y));
          float tierSeamAo = mix(0.88, 1.0, smoothstep(0.0, 2.0, impWorldPosition.y - aTierBounds.x));
          vImpAo = mix(1.0, streetAo * tierSeamAo, uVertexAoIntensity);

          vec4 mvPosition = viewMatrix * impWorldPosition;
          vImpFogDepth = -mvPosition.z;
          gl_Position = projectionMatrix * mvPosition;
          `,
        );

      shader.fragmentShader = shader.fragmentShader
        .replace(
          '#include <common>',
          /* glsl */ `
          #include <common>
          uniform float uNightFactor;
          uniform float uFarBloomAttenuation;
          uniform float uOpenGlassArea;
          uniform float uSidewalkY;
          uniform float uUpperFacadeBrightness;
          uniform float uAmbientShadowFloor;
          uniform float uSharedPodiumBounce;
          uniform float uCanyonBounceIntensity;
          uniform vec3 uCanyonBounceColor;
          uniform vec3 uSkyZenithColor;
          uniform vec3 uFogColor;
          uniform float uFogStart;
          uniform float uFogDensity;
          uniform float uHeightFogFalloff;
          uniform float uMaxMidFogOpacity;
          uniform float uOuterHorizonFadeStart;
          uniform float uOuterHorizonFadeEnd;
          uniform float uHorizonRadius;
          uniform float uHeightFogEnabled;
          uniform float uImpostorFogEnabled;
          uniform float uAtlasEnabled;
          uniform float uLod0HeroRadiusM;
          uniform float uHlodRenderPass;
          uniform float uAtlasAoStrength;
          uniform sampler2D uAtlasAlbedoAo;
          uniform sampler2D uAtlasNormalOrm;
          uniform sampler2D uAtlasWindowMask;

          varying vec3 vImpWorldPos;
          varying vec3 vImpWorldNormal;
          varying vec3 vImpLocalNormal;
          varying vec3 vMasonryColor;
          varying vec3 vSpandrelColor;
          varying vec3 vTrimColor;
          flat varying vec4 vLayoutMetrics;
          flat varying float vRoomSeedHighByte;
          varying float vStyleId;
          varying vec3 vTierBounds;
          varying vec2 vLocalOrigin;
          varying float vImpAo;
          varying vec4 vRoofMetrics;
          varying float vImpFogDepth;
          varying float vImpSwapOpacity;

          ${SHARED_HEIGHT_FOG_GLSL}
          ${HORIZON_SHADOW_GLSL}
          ${ATMOSPHERE_FOG_GLSL}
          ${CITY_CLOUD_SHADOW_GLSL}
          ${ROOM_OCCUPANCY_GLSL}
          ${ROOM_EMISSION_GLSL}
          ${WINDOW_PANE_LIGHTING_GLSL}
          ${CROWN_UPLIGHT_GLSL}

          vec2 impAtlasTileUv(float col, float row, vec2 tileUv) {
            float px = col * 512.0 + 0.5 + clamp(tileUv.x, 0.0, 1.0) * 511.0;
            float pyTop = row * 200.0 + 4.0 + 0.5 + clamp(1.0 - tileUv.y, 0.0, 1.0) * 191.0;
            return vec2(px / 2048.0, 1.0 - pyTop / 1024.0);
          }
          `,
        )
        .replace(
          '#include <color_fragment>',
          /* glsl */ `
          #include <color_fragment>
          vec3 impN = normalize(vImpWorldNormal);
          bool impIsRoof = vImpLocalNormal.y > 0.5;
          bool impIsCrown = vStyleId > 2.5;
          float impBaseStyle = impIsCrown ? mod(vStyleId - 3.0, 3.0) : vStyleId;
          // Wide crown boxes (> 8m span) are outer parapet/cornice rims whose top face must show
          // the dark tar-black roof deck + bright coping rim rather than a solid light-grey lid!
          bool impIsParapetRoofTop = impIsCrown && impIsRoof && min(vRoofMetrics.z, vRoofMetrics.w) > 8.0;
          float impFloorH = max(2.5, vLayoutMetrics.x);
          float impBayW = max(2.0, vLayoutMetrics.y);
          float impPodiumH = vLayoutMetrics.z;
          float impLocalHoriz = abs(impN.x) > 0.5 ? (vImpWorldPos.z - vLocalOrigin.y) : (vImpWorldPos.x - vLocalOrigin.x);
          float impFacadeY = vImpWorldPos.y - uSidewalkY;
          float impRelY = max(0.0, impFacadeY - impPodiumH);
          float impDistFromTop = max(0.0, vTierBounds.y - vImpWorldPos.y);
          vec2 impGrid = vec2(impLocalHoriz / impBayW, impRelY / impFloorH);
          vec2 impBayUv = fract(impGrid);
          float impAtlasU = fract(impLocalHoriz / (impBayW * 2.0));
          // The -Z and +X real facade planes reverse their local U tangent after rotation.
          // Mirror those two faces to the +Z-oriented baked atlas camera.
          if (impN.z < -0.5 || impN.x > 0.5) impAtlasU = 1.0 - impAtlasU;

          float impRoughness = 0.85;
          float impMetalness = 0.05;
          float impBakedAo = 1.0;
          float impIsGlass = 0.0;
          vec2 impTangentN = vec2(0.0);

          if (uAtlasEnabled > 0.5 && (!impIsCrown || impIsParapetRoofTop)) {
            float impAtlasRow = impBaseStyle < 0.5 ? 0.0 : (impBaseStyle < 1.5 ? 3.0 : 4.0);
            vec2 impUv;
            if (impIsRoof) {
              impUv = impAtlasTileUv(3.0, impAtlasRow, vRoofMetrics.xy);
            } else if (impFacadeY < impPodiumH) {
              impUv = impAtlasTileUv(1.0, impAtlasRow, vec2(impAtlasU, clamp(impFacadeY / max(0.1, impPodiumH), 0.0, 1.0)));
            } else if (impDistFromTop < 5.0) {
              impUv = impAtlasTileUv(2.0, impAtlasRow, vec2(impAtlasU, clamp(1.0 - impDistFromTop / 5.0, 0.0, 1.0)));
            } else {
              impUv = impAtlasTileUv(0.0, impAtlasRow, vec2(impAtlasU, fract(impRelY / (impFloorH * 2.0))));
            }
            vec4 gAlbedoAo = texture2D(uAtlasAlbedoAo, impUv);
            vec4 gNormOrm = texture2D(uAtlasNormalOrm, impUv);
            vec4 gMask = texture2D(uAtlasWindowMask, impUv);

            diffuseColor.rgb = gAlbedoAo.rgb;
            // Art Deco has deep recessed bays and should retain more of the baked jamb and
            // sill occlusion. Beaux-Arts limestone uses broader, shallower relief.
            float styleAoScale = impBaseStyle < 0.5 ? 1.35 : (impBaseStyle < 1.5 ? 0.62 : 0.9);
            impBakedAo = mix(1.0, gAlbedoAo.a, clamp(uAtlasAoStrength * styleAoScale, 0.0, 1.0));
            // Match real geometry vertex-color AO, which shades the base response
            // before lighting instead of applying an AO map only to indirect light.
            diffuseColor.rgb *= mix(1.0, impBakedAo * vImpAo, 0.25);
            impRoughness = clamp(gNormOrm.b, 0.06, 1.0);
            impMetalness = clamp(gNormOrm.a, 0.0, 1.0);
            impIsGlass = gMask.r;
            impTangentN = (gNormOrm.rg * 2.0 - 1.0) * 0.65;
            if (!impIsRoof && impIsGlass < 0.35 && impBaseStyle > 0.5 && impBaseStyle < 1.5) {
              // The atlas is a broad limestone slice; restore the real Beaux-Arts wall fill
              // at distance where the impostor's shared fog attenuates contrast the most.
              float beauxDistance = length(vImpWorldPos - uGameplayCameraPos);
              float beauxDistanceFill = mix(1.0, 1.30, smoothstep(300.0, 560.0, beauxDistance));
              // The Beaux-Arts limestone atlas loses real PBR hemisphere/environment
              // fill at night. Keep its style-specific indirect compensation active;
              // real Beaux masonry retains that cool fill under the night preset.
              diffuseColor.rgb *= beauxDistanceFill * mix(1.35, 1.45, uNightFactor);
            }
            if (!impIsRoof && impIsGlass > 0.35) {
              bool isPodG = impFacadeY < impPodiumH;
              float faceG = abs(impN.x) > 0.5 ? (impN.x > 0.0 ? 2.0 : 3.0) : (impN.z > 0.0 ? 0.0 : 1.0);
              float rawBayG = floor(impGrid.x);
              float faceBayCountG = ceil((abs(impN.x) > 0.5 ? vRoofMetrics.w : vRoofMetrics.z) / impBayW);
              float orientedBayG = (faceG == 1.0 || faceG == 2.0) ? faceBayCountG - 1.0 - rawBayG : rawBayG;
              vec4 rkG = vec4(vLayoutMetrics.w, isPodG ? 0.0 : floor(impGrid.y), orientedBayG + faceG * ${FACADE_BAY_STRIDE}.0, vRoomSeedHighByte);
              float blindG = isPodG ? 0.0 : step(1.0 - facadeBlindHeight(rkG), impBayUv.y);
              // International's real parallax glass carries a cool sky/PMREM fill during
              // daylight. Keep the macro pane brighter and bluer than the limestone atlas
              // so the 280m telephoto crop does not turn warm and muddy.
              vec3 intDay = vec3(0.030, 0.034, 0.040);
              if (impBaseStyle > 1.5) {
                // Use active directional-light warmth to calibrate glass from live
                // preset data instead of a fixed blue boost that over-lit Crisp Morning.
                vec3 daySunColor = vec3(1.0);
                #if NUM_DIR_LIGHTS > 0
                  daySunColor = directionalLights[0].color;
                #endif
                float sunWarmth = clamp(1.0 - daySunColor.b / max(daySunColor.r, 1e-4), 0.0, 1.0);
                float goldenBlend = smoothstep(0.35, 0.90, sunWarmth);
                vec3 crispGlass = vec3(0.045, 0.070, 0.125);
                vec3 goldenGlass = vec3(0.040, 0.130, 0.350);
                intDay = mix(crispGlass, goldenGlass, goldenBlend);
                // The exact locked 180m A/B uses the closest LOD1 band, where
                // procedural panes lose some of the real shader's room/sky fill.
                // Restore that daylight fill only at the LOD0 seam; the 280m+
                // Time-of-Day tiles and night glass remain unchanged.
                float seamCamDist = length(vImpWorldPos - uGameplayCameraPos);
                float seamEnd = uLod0HeroRadiusM + 60.0;
                float seamT = smoothstep(uLod0HeroRadiusM, seamEnd, seamCamDist);
                float impTierHeight = max(0.0, vTierBounds.y - vTierBounds.x);
                float lowRiseFill = 1.0 + 1.6 * (1.0 - smoothstep(36.0, 58.0, impTierHeight));
                intDay *= mix(lowRiseFill, 1.0, seamT);
              }
              vec3 blindCol = impBaseStyle > 1.5 ? vec3(0.12, 0.21, 0.34) : (impBaseStyle > 0.5 ? vec3(0.24, 0.22, 0.19) : vec3(0.16, 0.145, 0.12));
              // Approximate a shallow parallax room without a texture fetch: the
              // view-ray shifts the deterministic room wall and ceiling bands in
              // facade-local pane coordinates before the LOD0 swap.
              vec3 roomView = normalize(cameraPosition - vImpWorldPos);
              vec3 facadeTangent = abs(impN.z) > 0.5
                ? vec3(impN.z > 0.0 ? 1.0 : -1.0, 0.0, 0.0)
                : vec3(0.0, 0.0, impN.x > 0.0 ? -1.0 : 1.0);
              float roomSeed = facadeRoomHash(rkG, 41u);
              float roomDepth = mix(0.45, 1.1, roomSeed);
              vec3 roomOrigin = vec3(clamp(impBayUv, 0.001, 0.999) * 2.0 - 1.0, 0.0);
              vec3 roomRay = normalize(vec3(-dot(roomView, facadeTangent), -roomView.y, -max(abs(dot(roomView, impN)), 0.08)));
              float roomInvX = abs(roomRay.x) < 1e-4 ? 1e4 : 1.0 / roomRay.x;
              float roomInvY = abs(roomRay.y) < 1e-4 ? 1e4 : 1.0 / roomRay.y;
              float roomInvZ = roomRay.z > -1e-4 ? -1e4 : 1.0 / roomRay.z;
              float roomTx = ((roomRay.x > 0.0 ? 1.0 : -1.0) - roomOrigin.x) * roomInvX;
              float roomTy = ((roomRay.y > 0.0 ? 1.0 : -1.0) - roomOrigin.y) * roomInvY;
              float roomTz = (-roomDepth - roomOrigin.z) * roomInvZ;
              float roomHitT = min(min(roomTx, roomTy), roomTz);
              vec3 roomHit = roomOrigin + roomRay * roomHitT;
              float roomDepthShade = mix(0.60, 1.0, clamp(-roomHit.z / roomDepth, 0.0, 1.0));
              float roomFaceShade = roomTz <= roomTx && roomTz <= roomTy ? 0.90 : (roomTy < roomTx ? 0.64 : 0.72);
              float roomCeiling = 1.0 - smoothstep(0.80, 1.0, roomHit.y);
              float roomWallShade = 0.74 + 0.26 * smoothstep(-0.9, 0.9, roomHit.x);
              vec3 roomTint = mix(vec3(0.025, 0.034, 0.052), vec3(0.085, 0.105, 0.135), roomSeed);
              vec3 roomInterior = roomTint * roomWallShade * roomDepthShade * roomFaceShade * mix(1.0, 0.72, roomCeiling);
              vec3 glassDay = mix(intDay + roomInterior * 0.32, blindCol, blindG);
              vec3 glassNight = impBaseStyle > 1.5 ? vec3(0.007, 0.010, 0.016) : vec3(0.018, 0.028, 0.044);
              diffuseColor.rgb = mix(diffuseColor.rgb, mix(glassDay, glassNight, uNightFactor), impIsGlass);
              impRoughness = mix(impRoughness, impBaseStyle > 1.5
                ? mix(0.16, mix(0.40, 0.58, blindG), uNightFactor)
                : mix(0.14, 0.72, blindG * (1.0 - uNightFactor)), impIsGlass);
              if (impBaseStyle > 1.5) impMetalness = mix(impMetalness, mix(0.18, 0.05, uNightFactor), impIsGlass);
            }
            if (impIsRoof) {
              impRoughness = max(impRoughness, 0.94);
              impMetalness = min(impMetalness, 0.03);
            }
          } else if (impIsCrown) {
            // Rooftop penthouses, bulkheads, parapets & crowns use real stone/concrete albedo & matte roughness.
            diffuseColor.rgb = vMasonryColor;
            impRoughness = 0.84;
            impMetalness = 0.06;
          } else {
            diffuseColor.rgb = impIsRoof ? vec3(0.044, 0.047, 0.051) : mix(vMasonryColor, vSpandrelColor, 0.35);
            impRoughness = impIsRoof ? 0.96 : 0.82;
            impMetalness = impIsRoof ? 0.02 : 0.06;
          }
          `,
        )
        .replace(
          '#include <normal_fragment_maps>',
          /* glsl */ `
          #include <normal_fragment_maps>
          if (uAtlasEnabled > 0.5 && !impIsRoof && !impIsCrown) {
            // Apply the already-sampled atlas normal without a TBN matrix or extra fetch.
            // Atlas U follows the +Z bake camera; mirrored facades use the matching signed tangent.
            vec3 impWorldTangent = abs(impN.z) > 0.5
              ? vec3(impN.z > 0.0 ? 1.0 : -1.0, 0.0, 0.0)
              : vec3(0.0, 0.0, impN.x > 0.0 ? -1.0 : 1.0);
            vec3 impWorldMappedNormal = normalize(impN + impWorldTangent * impTangentN.x + vec3(0.0, impTangentN.y, 0.0));
            normal = normalize(mat3(viewMatrix) * impWorldMappedNormal);
          }
          `,
        )
        .replace(
          '#include <roughnessmap_fragment>',
          /* glsl */ `
          #include <roughnessmap_fragment>
          float impSpecularAa = min(0.24, length(fwidth(impTangentN)) * 1.75);
          float impNdv = abs(dot(normalize(impN), normalize(cameraPosition - vImpWorldPos)));
          float impGrazingFloor = (1.0 - smoothstep(0.08, 0.45, impNdv)) * 0.22;
          roughnessFactor = clamp(impRoughness + impSpecularAa + impGrazingFloor, 0.04, 1.0);
          `,
        )
        .replace(
          '#include <metalnessmap_fragment>',
          /* glsl */ `
          #include <metalnessmap_fragment>
          metalnessFactor = impMetalness;
          `,
        )
        .replace(
          '#include <emissivemap_fragment>',
          /* glsl */ `
          #include <emissivemap_fragment>
          vec3 impWindowEmissive = vec3(0.0);
          float impCamDist = length(vImpWorldPos - uGameplayCameraPos);
          float impHdrDist = mix(1.0, uFarBloomAttenuation, smoothstep(320.0, uHorizonRadius, impCamDist));
          if (!impIsRoof && !impIsCrown && impIsGlass > 0.35) {
            bool isPodium = impFacadeY < impPodiumH;
            float face = abs(impN.x) > 0.5 ? (impN.x > 0.0 ? 2.0 : 3.0) : (impN.z > 0.0 ? 0.0 : 1.0);
            float bay = floor(impGrid.x);
            float faceBayCount = ceil((abs(impN.x) > 0.5 ? vRoofMetrics.w : vRoofMetrics.z) / impBayW);
            float orientedBay = (face == 1.0 || face == 2.0) ? faceBayCount - 1.0 - bay : bay;
            float style = isPodium ? 3.0 : vStyleId;
            float floorIdx = isPodium ? 0.0 : floor(impGrid.y);
            vec4 roomKey = vec4(vLayoutMetrics.w, floorIdx, orientedBay + face * ${FACADE_BAY_STRIDE}.0, vRoomSeedHighByte);
            float litMask = facadeRoomLit(roomKey, style);
            float roomSeed = facadeRoomHash(roomKey, 127u);
            float blind = isPodium ? 0.0 : step(1.0 - facadeBlindHeight(roomKey), impBayUv.y);
            float roomAlbedo = mix(0.41, 0.69, smoothstep(0.12, 0.74, impBayUv.y));
            float styleEmitGain = impBaseStyle > 1.5 ? 1.25 : (impBaseStyle > 0.5 ? 1.45 : 1.0);
            // LOD1 panes cover less than the real parallax glass and lose the
            // nearby room's reflected fill. Restore only near-seam night emission;
            // the gain fades toward the distant horizon and leaves daytime intact.
            float nearNightWindowGain = mix(1.0, 2.8, uNightFactor) *
              mix(1.0, 0.35, smoothstep(uLod0HeroRadiusM, 420.0, impCamDist));
            vec3 room = facadeRoomEmission(roomSeed, style, vec3(roomAlbedo)) *
              (impHdrDist * uOpenGlassArea * styleEmitGain * nearNightWindowGain);
            room *= mix(1.0, 0.37, blind);
            impWindowEmissive = room * (litMask * impIsGlass);
            totalEmissiveRadiance += impWindowEmissive;
          }
          if (vTierBounds.z > 0.25 && vTierBounds.z < 1.5) {
            totalEmissiveRadiance += illuminatedCrown(vImpWorldPos.y - vTierBounds.x, impN.y);
          }
          `,
        )
        .replace(
          '#include <lights_fragment_end>',
          /* glsl */ `
          #include <lights_fragment_end>
          float impMacroShadow = sampleMacroShadow(vImpWorldPos, impN) * cityCloudLight(vImpWorldPos);
          reflectedLight.directDiffuse *= impMacroShadow;
          reflectedLight.directSpecular *= impMacroShadow;
          // Crevice, street, and tier AO are already applied softly to diffuseColor
          // above, matching the real path's vertex-color shading. Applying them a
          // second time here compounded AO on indirect-only presets.
          if (!impIsRoof && !impIsCrown && impIsGlass > 0.35) {
            vec3 impViewDir = normalize(cameraPosition - vImpWorldPos);
            vec3 impSkyReflection;
            float impFresnel;
            float impGlassGlint;
            float impPaneSeed = fract(sin(dot(floor(vImpWorldPos.xz), vec2(12.9898, 78.233))) * 43758.5453);
            float styleFresnel = impBaseStyle > 1.5 ? 0.28 : (impBaseStyle > 0.5 ? 0.20 : 0.18);
            sharedWindowPaneReflection(impN, impViewDir, vImpWorldPos, uSkyZenithColor,
              uNightFactor, styleFresnel, impPaneSeed, normalize(uShadowSunDirection),
              impSkyReflection, impFresnel, impGlassGlint);
            float impReflectAmount = mix(0.035, 0.10, uNightFactor) + impFresnel * styleFresnel;
            impReflectAmount *= mix(1.0, 0.30, uNightFactor);
            reflectedLight.indirectSpecular = mix(reflectedLight.indirectSpecular, impSkyReflection,
              clamp(impReflectAmount, 0.0, 0.58));
            reflectedLight.indirectSpecular += vec3(impGlassGlint * 0.35);
          }
          // Match analyticNightLighting.ts night upper-facade lift, canyon bounce, & ambient shadow floor.
          `,
        )
        .replace(
          '#include <opaque_fragment>',
          /* glsl */ `
          // Keep the shared analytic lighting in outgoing-light space. The real city
          // shader adds these terms after PBR composition; adding them to
          // reflectedLight.indirectDiffuse attenuates them by Lambert's 1/pi and made
          // distant impostors much darker at Golden Hour and Dusk/Night. Keep linear
          // window emission out of canyon AO, as it is on real window panes.
          float pass2Ao = analyticalStreetCanyonAO(vImpWorldPos);
          vec3 impLitOutgoing = outgoingLight - impWindowEmissive;
          outgoingLight = impWindowEmissive + impLitOutgoing * (1.0 - pass2Ao);
          outgoingLight += analyticalNightAvenueUplight(vImpWorldPos, outgoingLight, uNightFactor);
          float impCanyonMask = 1.0 - smoothstep(2.0, 26.0, vImpWorldPos.y);
          outgoingLight += diffuseColor.rgb * uCanyonBounceColor * (uCanyonBounceIntensity * impCanyonMask * 0.42);
          if (uNightFactor > 0.01) {
            if (!impIsRoof && !impIsCrown && impBaseStyle > 1.5 && impIsGlass > 0.35) {
              outgoingLight += vec3(0.040, 0.055, 0.060) * uNightFactor;
            }
            float upperMask = smoothstep(8.0, 22.0, vImpWorldPos.y);
            float skyFacing = 0.55 + 0.45 * max(impN.y, 0.0);
            vec3 twilightFill = vec3(0.075, 0.135, 0.195) * diffuseColor.rgb * skyFacing;
            float upperLift = max(0.0, uUpperFacadeBrightness - 0.30) * 0.95;
            outgoingLight += twilightFill * (upperMask * upperLift * uNightFactor);
            outgoingLight += diffuseColor.rgb * vec3(1.0, 0.84, 0.58) *
              (exp(-max(0.0, vImpWorldPos.y) * 0.08) * uNightFactor * uSharedPodiumBounce);
          }
          if (uAmbientShadowFloor > 0.001) {
            outgoingLight = max(outgoingLight, diffuseColor.rgb * (uAmbientShadowFloor * impCanyonMask));
          }
          if (uHlodRenderPass > 1.5) diffuseColor.a *= vImpSwapOpacity;
          #include <opaque_fragment>
          `,
        )
        .replace(
          '#include <tonemapping_fragment>',
          /* glsl */ `
          if (uImpostorFogEnabled > 0.5) {
            if (uHeightFogEnabled > 0.5) {
              float fogFactor = computeSharedHeightFogFactor(
                vImpWorldPos,
                vImpFogDepth,
                uFogStart,
                uFogDensity,
                uHeightFogFalloff,
                uMaxMidFogOpacity,
                uOuterHorizonFadeStart,
                uOuterHorizonFadeEnd
              );
              if (fogFactor > 0.001) {
                gl_FragColor.rgb = mix(gl_FragColor.rgb, atmosphericFogColor(vImpWorldPos, uFogColor), fogFactor);
              }
            }
            float outerFade = 1.0 - smoothstep(uOuterHorizonFadeStart, max(uOuterHorizonFadeStart + 1.0, uOuterHorizonFadeEnd), vImpFogDepth);
            if (outerFade < 0.999) {
              vec3 rayDir = normalize(vImpWorldPos - uGameplayCameraPos);
              float skyH = clamp(rayDir.y, 0.0, 1.0);
              vec3 skyAtRay = uDirectionalFog > 0.5
                ? texture2D(uSkyView, skyUv(rayDir, 108.0)).rgb
                : mix(uFogColor, uSkyZenithColor, pow(skyH, 0.55));
              gl_FragColor.rgb = mix(skyAtRay, gl_FragColor.rgb, outerFade);
            }
          }
          #include <tonemapping_fragment>
          `,
        )
        // The custom height/Mie haze above runs in linear light before tone mapping,
        // matching real analyticNightLighting.ts. Never apply Three.js's second fog pass.
        .replace('#include <fog_fragment>', '');
    };

    const baseProgramKey = this.material.customProgramCacheKey();
    const baseCompile = this.material.onBeforeCompile;
    this.transitionBlendMaterial = this.material.clone();
    this.transitionBlendMaterial.name = 'horizon-impostor-swap-blend';
    this.transitionBlendMaterial.onBeforeCompile = (shader, renderer) => {
      baseCompile.call(this.material, shader, renderer);
      shader.uniforms.uHlodRenderPass = { value: 2.0 };
    };
    this.transitionBlendMaterial.customProgramCacheKey = () => `${baseProgramKey}-swap-blend`;
    this.transitionBlendMaterial.transparent = true;
    this.transitionBlendMaterial.depthWrite = false;
    // The blend pass tests directly against the already-rendered city depth.
    // This removes a full horizon-ring depth-only submission while preserving
    // the same polygon-offset seam and the LOD1 opacity ramp.
    this.transitionBlendMaterial.depthFunc = THREE.LessEqualDepth;
    this.transitionBlendMaterial.blending = THREE.NormalBlending;
    this.transitionBlendMaterial.polygonOffset = true;
    this.transitionBlendMaterial.polygonOffsetFactor = -1;
    this.transitionBlendMaterial.polygonOffsetUnits = -1;

    this.loadBakedAtlases();

    this.mesh = new THREE.Group();
    this.mesh.name = 'horizon-impostor-ring';
    this.mesh.matrixAutoUpdate = false;
    this.mesh.updateMatrix();
    const renderOrder = CITY_CONFIG.horizon.impostorEarlyZOrder ? RENDER_ORDER.HORIZON_IMPOSTORS : RENDER_ORDER.CITY_OPAQUE;
    for (let sector = 0; sector < HORIZON_SECTOR_COUNT; sector++) {
      const start = sector * HORIZON_SECTOR_CAPACITY * 16;
      const end = start + HORIZON_SECTOR_CAPACITY * 16;
      const instanceMatrix = new THREE.InstancedBufferAttribute(this.instanceMatrices.subarray(start, end), 16).setUsage(THREE.DynamicDrawUsage);
      const main = new THREE.InstancedMesh(this.sectorGeometries[sector], this.material, HORIZON_SECTOR_CAPACITY);
      const blend = new THREE.InstancedMesh(this.transitionGeometries[sector], this.transitionBlendMaterial, HORIZON_TRANSITION_CAPACITY);
      main.instanceMatrix = instanceMatrix;
      blend.instanceMatrix = this.transitionMatrixAttrs[sector];
      main.name = sector === 0 ? 'horizon-impostor-sector-0' : `horizon-impostor-sector-${sector}`;
      blend.name = `horizon-impostor-swap-blend-sector-${sector}`;
      main.count = 0;
      blend.count = 0;
      for (const item of [main, blend]) {
        item.castShadow = false;
        item.receiveShadow = false;
        item.frustumCulled = true;
        item.matrixAutoUpdate = false;
        item.updateMatrix();
        item.renderOrder = item === blend ? renderOrder + 1 : renderOrder;
      }
      blend.frustumCulled = false;
      blend.visible = true;
      main.add(blend);
      this.mesh.add(main);
      this.sectorMeshes.push(main);
      this.sectorBlendMeshes.push(blend);
    }
    this.primaryMesh = this.sectorMeshes[0];
    this.transitionBlendMesh = this.sectorBlendMeshes[0];
  }

  /**
   * Updates the far-horizon impostor ring incrementally via a persistent cell-slot pool.
   * - On `force = true` (initial load / config change / tests): builds synchronously.
   * - On `force = false` (live driving / 400 km/h): recycles exiting cell slots and drains
   *   <= 32 entering/LOD-changed cells per frame (under the shared 17 KiB estimated upload slice),
   *   eliminating the 7.1ms / 2.27 MB single-frame recenter stall completely.
   */
  update(
    worldX: number,
    worldZ: number,
    activeChunkKeys: ReadonlySet<string>,
    force = false,
    isChunkCommitted?: (key: string) => boolean,
    uploadBudgetBytes = 315 * 1024,
  ): boolean {
    this.lastUpdateSyncedVisibility = false;
    this.dirtyReleasedSlots.length = 0;
    this.mesh.visible = CITY_CONFIG.horizon.horizonImpostorsEnabled;
    if (!this.mesh.visible) return false;

    const cellSize = getCellSize(this.config);
    const stride = IMPOSTOR_REBUILD_STRIDE_CELLS;
    const ringCx = Math.round(worldX / (stride * cellSize)) * stride;
    const ringCz = Math.round(worldZ / (stride * cellSize)) * stride;
    const ringX = ringCx * cellSize;
    const ringZ = ringCz * cellSize;
    const horizonRadius = Math.max(400, Math.min(2600, CITY_CONFIG.horizon.horizonRadius));
    const lod1RadiusCurrent = THREE.MathUtils.clamp(CITY_CONFIG.horizon.lod1ProxyRadiusM, 130, horizonRadius);
    const eps = Math.max(0, Math.min(0.4, CITY_CONFIG.horizon.impostorInwardEpsilon));

    const needsFullReset =
      force ||
      this.highWaterCount === 0 ||
      horizonRadius !== this.lastHorizonRadius ||
      lod1RadiusCurrent !== this.lastLod1ProxyRadiusM ||
      Math.abs(eps - this.lastInwardEpsilon) >= 1e-4;

    const ringMoved = ringX !== this.ringX || ringZ !== this.ringZ;

    if (!needsFullReset && !ringMoved && this.pendingRingAdds.length === 0) {
      this.syncActiveChunks(activeChunkKeys, isChunkCommitted);
      this.lastUpdateSyncedVisibility = true;
      return false;
    }

    const buildRadius = horizonRadius + stride * cellSize * Math.SQRT1_2;
    const maxCells = Math.ceil(buildRadius / cellSize);
    const maxDistSq = buildRadius * buildRadius;
    // LOD1 and LOD2 use the same stepped macro box list (same opaque instanced mesh,
    // atlas PBR material, shared shadows/AO/fog). Only tier ownership changes at the
    // proxy radius; both tiers remain exclusive for each cell.
    const lod1Radius = THREE.MathUtils.clamp(CITY_CONFIG.horizon.lod1ProxyRadiusM, 130, horizonRadius);
    const lod1DetailEdge = lod1Radius;
    const bayW = METRIC.bayWidth;
    const floorH = METRIC.shaftFloorHeight;
    const sidewalkY = CITY_CONFIG.streetscape.sidewalkHeight;
    const matrices = this.instanceMatrices;

    const dirtyAttrSets = [
      this.sectorMeshes.map((mesh) => mesh.instanceMatrix),
      this.masonryAttrs, this.spandrelAttrs, this.trimAttrs, this.layoutAttrs,
      this.styleSeedAttrs, this.boundsAttrs, this.originAttrs,
      this.visibilityAttrs,
    ];

    const writtenSlots: number[] = [];

    const allocSlot = (sector: number): number => {
      const free = this.sectorFreeSlots[sector];
      if (free.length > 0) return sector * HORIZON_SECTOR_CAPACITY + free.pop()!;
      const local = this.sectorHighWater[sector];
      if (local >= HORIZON_SECTOR_CAPACITY || this.highWaterCount >= MAX_IMPOSTOR_INSTANCES) return -1;
      this.sectorHighWater[sector] = local + 1;
      this.highWaterCount++;
      return sector * HORIZON_SECTOR_CAPACITY + local;
    };

    const writeBoxAt = (
      slot: number,
      cellKeyStr: string,
      x: number,
      bottomY: number,
      height: number,
      z: number,
      w: number,
      d: number,
      styleId: number,
      originX: number,
      originZ: number,
      masonryHex: number,
      spandrelHex: number,
      trimHex: number,
      podiumH: number,
      seed: number,
      style: ArchitecturalStyle,
      visibleByte: number,
      applyEpsilon = true,
      illuminated = false,
    ) => {
      const stylePadW =
        style === 'beaux-arts' ? 0.47 : style === 'art-deco' ? 0.46 : 0.24;
      const envPadW = applyEpsilon && eps < 0.001 ? stylePadW : 0;
      const shrinkW = applyEpsilon ? Math.max(0.4, w - eps * 2 + envPadW * 2) : w;
      const shrinkD = applyEpsilon ? Math.max(0.4, d - eps * 2 + envPadW * 2) : d;
      const shrinkH = applyEpsilon ? Math.max(0.4, height - eps) : height;
      const offset = slot * 16;
      matrices[offset] = shrinkW;
      matrices[offset + 5] = shrinkH;
      matrices[offset + 10] = shrinkD;
      matrices[offset + 12] = x;
      matrices[offset + 13] = bottomY + shrinkH * 0.5;
      matrices[offset + 14] = z;
      // Instanced box transforms must remain affine points, not directions. A
      // zero homogeneous component drops view-matrix translation and made far
      // skyline boxes project from world origin, effectively erasing them.
      matrices[offset + 15] = 1;

      packColorBytes(this.masonryColors, slot * 4, masonryHex);
      packColorBytes(this.spandrelColors, slot * 3, spandrelHex);
      packColorBytes(this.trimColors, slot * 3, trimHex);

      const mOff = slot * 4;
      this.layoutMetrics[mOff] = floorH;
      this.layoutMetrics[mOff + 1] = bayW;
      this.layoutMetrics[mOff + 2] = podiumH;
      this.layoutMetrics[mOff + 3] = seed & 0x00ffffff;

      this.styleSeeds[slot] = styleId + (seed >>> 24) * 8;
      this.tierBounds[slot * 3] = bottomY;
      this.tierBounds[slot * 3 + 1] = bottomY + height;
      this.tierBounds[slot * 3 + 2] = illuminated ? 0.5 : 0;
      this.masonryColors[slot * 4 + 3] = 255;
      this.localOrigins[slot * 2] = originX;
      this.localOrigins[slot * 2 + 1] = originZ;
      this.visibilityFlags[slot] = visibleByte;
      this.coreSlotFlags[slot] = 0;
      this.tierFlags[slot] = visibleByte === IMP_VIS_LOD1 || visibleByte === IMP_VIS_COMMITTED_LOD1
        ? IMP_TIER_LOD1 : IMP_TIER_LOD2;
      this.instanceCellKeys[slot] = cellKeyStr;
      writtenSlots.push(slot);
    };

    const releaseCell = (key: string) => {
      const entry = this.cellToSlots.get(key);
      if (!entry) return;
      this.removeTransitionState(key);
      for (let i = 0; i < entry.slots.length; i++) {
        const s = entry.slots[i];
        this.visibilityFlags[s] = 0;
        this.coreSlotFlags[s] = 0;
        this.instanceCellKeys[s] = '';
        this.dirtyReleasedSlots.push(s);
        const sector = Math.floor(s / HORIZON_SECTOR_CAPACITY);
        this.sectorFreeSlots[sector].push(s - sector * HORIZON_SECTOR_CAPACITY);
      }
      this.cellToSlots.delete(key);
    };

    const emitCell = (
      cx: number, cz: number, key: string, detailed: boolean, distSq: number,
      payload?: (typeof this.pendingRingAdds)[number]['payload'],
    ) => {
      if (this.cellToSlots.has(key)) releaseCell(key);
      const cell = payload?.cell ?? generateCell(cx, cz, this.config);
      if (cell.isPark) return;
      const wx = cx * cellSize;
      const wz = cz * cellSize;
      const dxToAnchor = wx - ringX;
      const dzToAnchor = wz - ringZ;
      const isCoreCell = dxToAnchor * dxToAnchor + dzToAnchor * dzToAnchor <= Math.pow(cellSize * 8, 2);
      const sector = getHorizonSectorIndex(dxToAnchor, dzToAnchor);
      const committed = canHideImpostorForChunk(
        isChunkCommitted ? isChunkCommitted(key) : activeChunkKeys.has(key),
      );
      const cellDistM = Math.sqrt(distSq);
      const lod2VisibleByte = cellDistM > lod1Radius ? IMP_VIS_LOD2 : 0;
      const lod1VisibleByte = detailed
        ? (committed ? IMP_VIS_COMMITTED_LOD1 : IMP_VIS_LOD1)
        : 0;
      const layout = payload?.layout ?? computeTierLayout(cell.building);
      const palette = STYLE_PALETTES[cell.building.style];
      const sId = styleToId(cell.building.style);
      const trimHex = cell.building.style === 'international' ? palette.mullion : palette.trim;
      const macroBoxes = payload?.macroBoxes ?? buildHlodMacroMassingBoxes(cell.building, layout);
      const slots: number[] = [];

      const push = (
        x: number, bottomY: number, height: number, z: number, w: number, d: number,
        styleId: number, originX: number, originZ: number, masonryHex: number,
        visibleByte: number, applyEpsilon = true, illuminated = false,
      ) => {
        if (visibleByte === 0) return;
      const slot = allocSlot(sector);
        if (slot < 0) return;
        writeBoxAt(
          slot, key, x, bottomY, height, z, w, d, styleId, originX, originZ,
          masonryHex, palette.spandrel, trimHex, layout.baseHeight,
          cell.building.seed, cell.building.style, visibleByte, applyEpsilon, illuminated,
        );
        if (isCoreCell) this.coreSlotFlags[slot] = 1;
        slots.push(slot);
      };

      const visibleByte = lod2VisibleByte || lod1VisibleByte;
      if (visibleByte !== 0) {
        for (const box of macroBoxes) {
          const cHex = box.isSpireOrTrim || cell.building.style === 'international' ? palette.trim : palette.wall;
          push(
            wx + box.offsetX, sidewalkY + box.bottomY, box.height,
            wz + box.offsetZ, box.width, box.depth,
            box.isSpireOrTrim || box.illuminated ? 3 + sId : sId,
            wx + box.offsetX - box.width * 0.5,
            wz + box.offsetZ - box.depth * 0.5,
            cHex, visibleByte, !box.isSpireOrTrim, box.illuminated ?? false,
          );
        }
      }
      if (slots.length > 0) {
        this.cellToSlots.set(key, { slots, detailed });
      }
    };

    if (needsFullReset) {
      this.ringX = ringX;
      this.ringZ = ringZ;
      this.lastHorizonRadius = horizonRadius;
      this.lastLod1ProxyRadiusM = lod1RadiusCurrent;
      this.lastInwardEpsilon = eps;
      this.cellToSlots.clear();
      this.transitionStates.clear();
      this.transitionStateList.length = 0;
      this.transitionCellSlots.clear();
      this.transitionSectorCounts.fill(0);
      this.activeTransitionSectors.fill(0);
      for (let sector = 0; sector < HORIZON_SECTOR_COUNT; sector++) {
        this.transitionSlotOwners[sector].fill(undefined);
        this.sectorBlendMeshes[sector].count = 0;
      }
      this.sectorHighWater.fill(0);
      for (const free of this.sectorFreeSlots) free.length = 0;
      this.pendingRingAdds.length = 0;
      this.pendingRingCursor = 0;
      this.instanceCellKeys.length = 0;
      this.highWaterCount = 0;

      for (let dx = -maxCells; dx <= maxCells; dx++) {
        for (let dz = -maxCells; dz <= maxCells; dz++) {
          if (this.highWaterCount >= MAX_IMPOSTOR_INSTANCES - 8) break;
          const cx = ringCx + dx;
          const cz = ringCz + dz;
          const wx = cx * cellSize;
          const wz = cz * cellSize;
          const distSq = (wx - ringX) * (wx - ringX) + (wz - ringZ) * (wz - ringZ);
          if (distSq > maxDistSq) continue;
          emitCell(
            cx,
            cz,
            `${cx},${cz}`,
            Math.sqrt(distSq) <= lod1DetailEdge,
            distSq,
          );
        }
      }
      for (const attrSet of dirtyAttrSets) {
        for (const attr of attrSet) attr.clearUpdateRanges();
        for (let sector = 0; sector < HORIZON_SECTOR_COUNT; sector++) {
          this.pendingUploadBytes += this.markSlotRange(attrSet, sector * HORIZON_SECTOR_CAPACITY, this.sectorHighWater[sector]);
        }
      }
      this.syncSectorCountsAndBounds();
      return true;
    }

    if (ringMoved) {
      const oldRingCx = Number.isFinite(this.ringX) ? Math.round(this.ringX / cellSize) : ringCx;
      const oldRingCz = Number.isFinite(this.ringZ) ? Math.round(this.ringZ / cellSize) : ringCz;
      const shiftCells = Math.hypot(ringCx - oldRingCx, ringCz - oldRingCz);
      this.ringX = ringX;
      this.ringZ = ringZ;
      // 1. Release only the old ring's outer annulus during normal one-cell
      // recentering (the circular symmetric difference fits inside this band).
      // Large teleports fall back to a full map scan so no stale cells survive.
      if (shiftCells > 4) {
        for (const key of this.cellToSlots.keys()) {
          const comma = key.indexOf(',');
          const cx = Number(key.slice(0, comma));
          const cz = Number(key.slice(comma + 1));
          const dxM = cx * cellSize - ringX;
          const dzM = cz * cellSize - ringZ;
          if (dxM * dxM + dzM * dzM > maxDistSq) releaseCell(key);
        }
      } else {
        const oldRadiusCells = buildRadius / cellSize;
        const bandCells = Math.ceil(shiftCells) + 2;
        const releaseIfOutside = (key: string) => {
          if (!this.cellToSlots.has(key)) return;
          const comma = key.indexOf(',');
          const cx = Number(key.slice(0, comma));
          const cz = Number(key.slice(comma + 1));
          const dxM = cx * cellSize - ringX;
          const dzM = cz * cellSize - ringZ;
          if (dxM * dxM + dzM * dzM > maxDistSq) releaseCell(key);
        };
        for (let dx = -maxCells; dx <= maxCells; dx++) {
          const zEdge = Math.sqrt(Math.max(0, oldRadiusCells * oldRadiusCells - dx * dx));
          const zStart = Math.max(0, Math.floor(zEdge) - bandCells);
          const zEnd = Math.min(maxCells, Math.ceil(zEdge) + 1);
          for (let dz = zStart; dz <= zEnd; dz++) {
            releaseIfOutside(`${oldRingCx + dx},${oldRingCz + dz}`);
            if (dz > 0) releaseIfOutside(`${oldRingCx + dx},${oldRingCz - dz}`);
          }
        }
      }
      // 2. Preserve unprocessed work from the previous anchor, then queue cells
      // entering the new circle through the old circle's corners. Testing only
      // the old bounding square misses these cells and leaves a growing empty
      // band in front of a moving player.
      const previouslyPending = this.pendingRingAdds.slice(this.pendingRingCursor);
      this.pendingRingAdds.length = 0;
      this.pendingRingCursor = 0;
      const queuedKeys = new Set<string>();
      const queueCell = (cx: number, cz: number, distSq: number) => {
        const key = `${cx},${cz}`;
        if (queuedKeys.has(key)) return;
        const detailed = Math.sqrt(distSq) <= lod1DetailEdge;
        const existing = this.cellToSlots.get(key);
        if (existing && existing.detailed === detailed) return;
        this.pendingRingAdds.push({ cx, cz, key, detailed, distSq });
        queuedKeys.add(key);
      };
      for (const item of previouslyPending) {
        const wx = item.cx * cellSize;
        const wz = item.cz * cellSize;
        const distSq = (wx - ringX) * (wx - ringX) + (wz - ringZ) * (wz - ringZ);
        if (distSq <= maxDistSq) queueCell(item.cx, item.cz, distSq);
      }
      for (let dx = -maxCells; dx <= maxCells; dx++) {
        for (let dz = -maxCells; dz <= maxCells; dz++) {
          const cx = ringCx + dx;
          const cz = ringCz + dz;
          const wx = cx * cellSize;
          const wz = cz * cellSize;
          const distSq = (wx - ringX) * (wx - ringX) + (wz - ringZ) * (wz - ringZ);
          if (distSq > maxDistSq) continue;
          const oldDx = (cx - oldRingCx) * cellSize;
          const oldDz = (cz - oldRingCz) * cellSize;
          const oldDistSq = oldDx * oldDx + oldDz * oldDz;
          if (oldDistSq > maxDistSq) queueCell(cx, cz, distSq);
        }
      }
      const detailBandCells = Math.ceil((lod1DetailEdge + cellSize * 2) / cellSize);
      for (let dx = -detailBandCells; dx <= detailBandCells; dx++) {
        for (let dz = -detailBandCells; dz <= detailBandCells; dz++) {
          const cx = ringCx + dx;
          const cz = ringCz + dz;
          const wx = cx * cellSize;
          const wz = cz * cellSize;
          const distSq = (wx - ringX) * (wx - ringX) + (wz - ringZ) * (wz - ringZ);
          if (distSq > maxDistSq) continue;
          const key = `${cx},${cz}`;
          const detailed = Math.sqrt(distSq) <= lod1DetailEdge;
          const existing = this.cellToSlots.get(key);
          if (!existing || existing.detailed !== detailed) queueCell(cx, cz, distSq);
        }
      }
      this.pendingRingAdds.sort((a, b) => a.distSq - b.distSq);
    }

    if (ringMoved) {
      this.syncActiveChunks(activeChunkKeys, isChunkCommitted);
      this.lastUpdateSyncedVisibility = true;
    }

    // 3. Time-slice entering cell uploads: inspect up to 32 cells/frame. The 17 KiB
    // byte budget remains the hard cap, while this avoids a long empty skyline tail
    // after a large noclip relocation where many park cells cost no GPU slots.
    // Float32 instanced payload is 120B (matrix 64, layout 16, style 4,
    // windows 16, bounds 12, origin 8); normalized byte payload is 11B.
    const bytesPerSlot = 131;
    const estimateItemBytes = (item: (typeof this.pendingRingAdds)[number]): number => {
      if (item.estimatedBytes !== undefined) return item.estimatedBytes;
      const oldCount = this.cellToSlots.get(item.key)?.slots.length ?? 0;
      const cell = generateCell(item.cx, item.cz, this.config);
      if (cell.isPark) {
        item.payload = { cell, layout: computeTierLayout(cell.building) };
        item.estimatedBytes = oldCount;
        return oldCount;
      }
      const layout = computeTierLayout(cell.building);
      const macroBoxes = buildHlodMacroMassingBoxes(cell.building, layout);
      const slots = macroBoxes.length;
      item.payload = { cell, layout, macroBoxes };
      item.estimatedBytes = Math.max(slots, oldCount) * bytesPerSlot + oldCount;
      return item.estimatedBytes;
    };
    // `emitCell` initializes each new slot from the current commit state. Live
    // city commit changes are synchronized by main.ts once per committed frame;
    // avoid a second full instance scan while a ring queue is draining.
    let remainingUploadBytes = Math.max(0, uploadBudgetBytes - this.pendingUploadBytes);
    let drained = 0;
    while (this.pendingRingCursor < this.pendingRingAdds.length && drained < MAX_HORIZON_CELLS_PER_FRAME) {
      const item = this.pendingRingAdds[this.pendingRingCursor];
      const estimatedBytes = estimateItemBytes(item);
      if (estimatedBytes > remainingUploadBytes) break;
      this.pendingRingCursor += 1;
      emitCell(item.cx, item.cz, item.key, item.detailed, item.distSq, item.payload);
      remainingUploadBytes -= estimatedBytes;
      drained += 1;
    }
    if (this.pendingRingCursor >= this.pendingRingAdds.length) {
      this.pendingRingAdds.length = 0;
      this.pendingRingCursor = 0;
    }

    this.syncSectorCountsAndBounds();
    if (writtenSlots.length > 0) {
      // Merge into disjoint contiguous runs so scattered recycled slots NEVER bridge gaps into MB uploads!
      writtenSlots.sort((a, b) => a - b);
      let runStart = writtenSlots[0];
      let runEnd = runStart;
      const flushRun = (s: number, e: number) => {
        const span = e - s + 1;
        for (const attrSet of dirtyAttrSets) {
          this.pendingUploadBytes += this.markSlotRange(attrSet, s, span);
        }
      };
      for (let i = 1; i < writtenSlots.length; i++) {
        const sl = writtenSlots[i];
        if (sl <= runEnd + 2) {
          runEnd = sl;
        } else {
          flushRun(runStart, runEnd);
          runStart = runEnd = sl;
        }
      }
      flushRun(runStart, runEnd);
    }

    // Recycling a sparse set of distant cells must not upload the entire
    // min-to-max span across sector buffers. Slots reused by this update are
    // already included in `writtenSlots` with their final visibility value.
    let releasedCount = 0;
    for (let i = 0; i < this.dirtyReleasedSlots.length; i++) {
      const slot = this.dirtyReleasedSlots[i];
      if (this.instanceCellKeys[slot] !== '') continue;
      this.dirtyReleasedSlots[releasedCount++] = slot;
    }
    this.dirtyReleasedSlots.length = releasedCount;
    this.pendingUploadBytes += this.markDirtySlots(this.visibilityAttrs, this.dirtyReleasedSlots, 0);

    return drained > 0 || ringMoved;
  }

  needsRecenter(worldX: number, worldZ: number): boolean {
    if (!this.mesh.visible) return false;
    // Always keep draining queued entering horizon cells until the ring is 100% populated!
    if (this.pendingRingCursor < this.pendingRingAdds.length) return true;
    const halfStride = IMPOSTOR_REBUILD_STRIDE_CELLS * getCellSize(this.config) * 0.5;
    return (
      worldX < this.ringX - halfStride || worldX >= this.ringX + halfStride ||
      worldZ < this.ringZ - halfStride || worldZ >= this.ringZ + halfStride
    );
  }

  /** Returns the exact count of currently visible horizon instances across both proxy tiers. */
  getVisibleInstanceCount(): number {
    if (!this.mesh.visible) return 0;
    let visible = 0;
    for (let i = 0; i < MAX_IMPOSTOR_INSTANCES; i++) {
      if (this.visibilityFlags[i] >= 64) visible += 1;
    }
    return visible;
  }

  private instanceIntersectsFrustumForAudit(slot: number, sector: number, frustum: THREE.Frustum): boolean {
    const offset = slot * 16;
    const center = this.sectorBoundsMin.set(
      this.instanceMatrices[offset + 12],
      this.instanceMatrices[offset + 13],
      this.instanceMatrices[offset + 14],
    ).applyMatrix4(this.sectorMeshes[sector].matrixWorld);
    const halfX = Math.hypot(this.instanceMatrices[offset], this.instanceMatrices[offset + 1], this.instanceMatrices[offset + 2]) * 0.5;
    const halfY = Math.hypot(this.instanceMatrices[offset + 4], this.instanceMatrices[offset + 5], this.instanceMatrices[offset + 6]) * 0.5;
    const halfZ = Math.hypot(this.instanceMatrices[offset + 8], this.instanceMatrices[offset + 9], this.instanceMatrices[offset + 10]) * 0.5;
    const objectScale = this.sectorMeshes[sector].getWorldScale(this.sectorBoundsMax);
    const radius = Math.hypot(halfX, halfY, halfZ) * Math.max(objectScale.x, objectScale.y, objectScale.z);
    for (let planeIndex = 0; planeIndex < 4; planeIndex++) {
      if (frustum.planes[planeIndex].distanceToPoint(center) < -radius) return false;
    }
    return true;
  }

  getSectorCullStatsForAudit(camera: THREE.Camera): {
    totalTriangles: number;
    sectorCandidateTriangles: number;
    sectorCulledTriangles: number;
    fineBoundsVisibleEstimateTriangles: number;
    fineBoundsVisibleEstimateInstances: number;
    fineBoundsCulledEstimateTriangles: number;
    visibleSectors: number;
    sectorTriangles: number[];
    visibleSectorIndices: number[];
  } {
    camera.updateMatrixWorld(true);
    this.mesh.updateMatrixWorld(true);
    const frustum = new THREE.Frustum();
    frustum.setFromProjectionMatrix(new THREE.Matrix4().multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse));
    let totalTriangles = 0;
    let sectorCandidateTriangles = 0;
    let visibleTriangles = 0;
    let visibleInstances = 0;
    let visibleSectors = 0;
    const sectorTriangles = new Array<number>(HORIZON_SECTOR_COUNT).fill(0);
    const visibleSectorIndices: number[] = [];
    for (let sector = 0; sector < HORIZON_SECTOR_COUNT; sector++) {
      const base = sector * HORIZON_SECTOR_CAPACITY;
      let activeInstances = 0;
      for (let local = 0; local < this.sectorHighWater[sector]; local++) {
        if (this.visibilityFlags[base + local] >= 64) activeInstances++;
      }
      const trisPerInstance = Math.floor((this.sectorGeometries[sector].index?.count ?? 0) / 3);
      const tris = activeInstances * trisPerInstance;
      sectorTriangles[sector] = tris;
      totalTriangles += tris;
      if (activeInstances > 0 && this.sectorIntersectsFrustum(sector, frustum)) {
        visibleSectors++;
        visibleSectorIndices.push(sector);
        sectorCandidateTriangles += tris;
        for (let local = 0; local < this.sectorHighWater[sector]; local++) {
          const slot = base + local;
          if (this.visibilityFlags[slot] < 64 || !this.instanceIntersectsFrustumForAudit(slot, sector, frustum)) continue;
          visibleInstances++;
          visibleTriangles += trisPerInstance;
        }
      }
    }
    return {
      totalTriangles,
      sectorCandidateTriangles,
      sectorCulledTriangles: totalTriangles - sectorCandidateTriangles,
      fineBoundsVisibleEstimateTriangles: visibleTriangles,
      fineBoundsVisibleEstimateInstances: visibleInstances,
      fineBoundsCulledEstimateTriangles: totalTriangles - visibleTriangles,
      visibleSectors,
      sectorTriangles,
      visibleSectorIndices,
    };
  }

  /** Audit-time geometry comparison against the former flat LOD2 box representation. */
  getVisibleMacroGeometryStats(): { visibleLod1Cells: number; visibleLod2Cells: number; currentBoxes: number; previousBoxes: number; currentTriangles: number; previousTriangles: number } {
    let visibleLod1Cells = 0;
    let visibleLod2Cells = 0;
    let currentBoxes = 0;
    let previousBoxes = 0;
    const cellSize = getCellSize(this.config);
    const crownDistanceSq = Math.pow(Math.min(CITY_CONFIG.horizon.horizonRadius, 1200), 2);
    for (const [key, entry] of this.cellToSlots) {
      let visibleSlots = 0;
      for (const slot of entry.slots) if (this.visibilityFlags[slot] >= 64) visibleSlots++;
      if (visibleSlots === 0) continue;
      currentBoxes += visibleSlots;
      if (!entry.detailed) {
        visibleLod2Cells++;
        previousBoxes++;
        continue;
      }
      visibleLod1Cells++;
      const [cx, cz] = key.split(',').map(Number);
      const cell = generateCell(cx, cz, this.config);
      const layout = computeTierLayout(cell.building);
      previousBoxes += layout.shaftTiers.length;
      const dx = cx * cellSize - this.ringX;
      const dz = cz * cellSize - this.ringZ;
      if (dx * dx + dz * dz <= crownDistanceSq) {
        previousBoxes += computeRooftopSilhouetteBoxes(cell.building, layout).length;
      }
    }
    return {
      visibleLod1Cells,
      visibleLod2Cells,
      currentBoxes,
      previousBoxes,
      currentTriangles: currentBoxes * 10,
      previousTriangles: previousBoxes * 10,
    };
  }

  /** Audit-only coverage of the live ring around an arbitrary world-space center. */
  getVisibleCompassCoverageForAudit(
    centerX: number,
    centerZ: number,
    radiusM = Math.max(400, Math.min(2600, CITY_CONFIG.horizon.horizonRadius)),
  ): {
    visibleCells: number;
    north: number;
    south: number;
    east: number;
    west: number;
    maxDistanceM: number;
    northMaxDistanceM: number;
    southMaxDistanceM: number;
    eastMaxDistanceM: number;
    westMaxDistanceM: number;
  } {
    const coverage = {
      visibleCells: 0,
      north: 0,
      south: 0,
      east: 0,
      west: 0,
      maxDistanceM: 0,
      northMaxDistanceM: 0,
      southMaxDistanceM: 0,
      eastMaxDistanceM: 0,
      westMaxDistanceM: 0,
    };
    const cellSize = getCellSize(this.config);
    const maxDistanceSq = radiusM * radiusM;
    for (const [key, entry] of this.cellToSlots) {
      let isVisible = false;
      for (const slot of entry.slots) {
        if (this.visibilityFlags[slot] >= 64) {
          isVisible = true;
          break;
        }
      }
      if (!isVisible) continue;
      const comma = key.indexOf(',');
      const dx = Number(key.slice(0, comma)) * cellSize - centerX;
      const dz = Number(key.slice(comma + 1)) * cellSize - centerZ;
      const distanceM = Math.hypot(dx, dz);
      if (distanceM * distanceM > maxDistanceSq) continue;
      coverage.visibleCells++;
      coverage.maxDistanceM = Math.max(coverage.maxDistanceM, distanceM);
      if (dz < 0) {
        coverage.north++;
        coverage.northMaxDistanceM = Math.max(coverage.northMaxDistanceM, distanceM);
      } else if (dz > 0) {
        coverage.south++;
        coverage.southMaxDistanceM = Math.max(coverage.southMaxDistanceM, distanceM);
      }
      if (dx > 0) {
        coverage.east++;
        coverage.eastMaxDistanceM = Math.max(coverage.eastMaxDistanceM, distanceM);
      } else if (dx < 0) {
        coverage.west++;
        coverage.westMaxDistanceM = Math.max(coverage.westMaxDistanceM, distanceM);
      }
    }
    return coverage;
  }

  /** One-shot audit snapshot of the mutually exclusive cell representations. */
  getHlodTierCounts(isChunkCommitted: (key: string) => boolean): HlodTierCounts {
    const counts: HlodTierCounts = { lod0HeroCells: 0, lod1ProxyCells: 0, lod2HorizonCells: 0, trackedCells: this.cellToSlots.size };
    for (const [key, entry] of this.cellToSlots) {
      if (isChunkCommitted(key)) {
        counts.lod0HeroCells++;
      } else if (entry.slots.length && this.visibilityFlags[entry.slots[0]] >= 64) {
        if (entry.detailed) counts.lod1ProxyCells++;
        else counts.lod2HorizonCells++;
      }
    }
    return counts;
  }

  /** Per-cell representation label for deterministic motion-audit oscillation checks. */
  getCellRepresentationTierForAudit(key: string, isChunkCommitted: (key: string) => boolean): 'lod0' | 'lod1' | 'lod2' | 'none' {
    if (isChunkCommitted(key)) return 'lod0';
    const entry = this.cellToSlots.get(key);
    if (!entry || entry.slots.length === 0) return 'none';
    const visible = entry.slots.some((slot) => this.visibilityFlags[slot] >= 64);
    if (!visible) return 'none';
    return entry.detailed ? 'lod1' : 'lod2';
  }

  syncActiveChunks(
    activeChunkKeys: ReadonlySet<string>,
    isChunkCommitted?: (key: string) => boolean,
    nowSeconds = performance.now() * 0.001,
  ): void {
    this.dirtyVisibilitySlots.length = 0;
    this.dirtyMasonrySlots.length = 0;
    const updateCell = (key: string, committed: boolean) => {
      const entry = this.cellToSlots.get(key);
      if (!entry) return;
      for (const i of entry.slots) {
        const tier = this.tierFlags[i];
        const target = committed
          ? (tier === IMP_TIER_LOD1 && isChunkCommitted
            ? IMP_VIS_COMMITTED_LOD1
            : 0)
          : (tier === IMP_TIER_LOD1 ? IMP_VIS_LOD1 : IMP_VIS_LOD2);
        if (this.visibilityFlags[i] !== target) {
          this.visibilityFlags[i] = target;
          this.dirtyVisibilitySlots.push(i);
        }
      }
    };
    const beginTransition = (key: string, entry: { slots: number[]; detailed: boolean }) => {
      if (!entry.detailed || this.transitionStates.has(key)) return;
      this.addTransitionCell(key, entry.slots);
      const [cx, cz] = key.split(',').map(Number);
      const transitionState = {
        key,
        x: cx * getCellSize(this.config),
        z: cz * getCellSize(this.config),
        committedAtSeconds: nowSeconds,
      };
      this.transitionStates.set(key, transitionState);
      this.transitionStateList.push(transitionState);
      const phaseByte = Math.min(254, Math.floor((((nowSeconds % 1) + 1) % 1) * 255));
      for (const slot of entry.slots) {
        if (this.tierFlags[slot] !== IMP_TIER_LOD1) continue;
        this.masonryColors[slot * 4 + 3] = phaseByte;
        this.dirtyMasonrySlots.push(slot);
      }
      // The compact seam buffer is a separate GPU allocation, so seed it with
      // the same transition phase after marking its newly occupied slots dirty.
      for (const ref of this.transitionCellSlots.get(key) ?? []) {
        this.transitionMasonryAttrs[ref.sector].array[ref.slot * 4 + 3] = phaseByte;
        const attr = this.transitionMasonryAttrs[ref.sector];
        attr.addUpdateRange(ref.slot * 4 + 3, 1);
        attr.needsUpdate = true;
        this.pendingUploadBytes += 1;
      }
    };

    // City commits change for only a few of the ~17k horizon cells per frame.
    // Track per-cell state so we inspect the small active city set and update
    // only slots whose LOD0 handoff state changed, rather than scanning every
    // impostor instance on each ring recenter.
    for (const key of activeChunkKeys) {
      const committed = canHideImpostorForChunk(isChunkCommitted ? isChunkCommitted(key) : true);
      if (this.committedCellState.get(key) === committed) {
        if (committed) {
          const entry = this.cellToSlots.get(key);
          if (entry) beginTransition(key, entry);
        }
        continue;
      }
      this.committedCellState.set(key, committed);
      updateCell(key, committed);
      const entry = this.cellToSlots.get(key);
      if (committed && entry?.detailed) {
        beginTransition(key, entry);
      } else {
        this.removeTransitionState(key);
      }
    }
    for (const [key, committed] of this.committedCellState) {
      if (activeChunkKeys.has(key)) continue;
      this.committedCellState.delete(key);
      if (committed) updateCell(key, false);
      this.removeTransitionState(key);
    }
    this.pendingUploadBytes += this.markDirtySlots(this.visibilityAttrs, this.dirtyVisibilitySlots);
    this.pendingUploadBytes += this.markDirtySlots(this.masonryAttrs, this.dirtyMasonrySlots);
  }

  /** Advances the shared LOD1 blend clock and submits the two extra passes only while needed. */
  updateTransitionState(nowSeconds: number, cameraX: number, cameraZ: number): void {
    this.uniforms.uHlodNowSeconds.value = nowSeconds;
    let start = MAX_IMPOSTOR_INSTANCES;
    let end = -1;
    for (let i = 0; i < this.transitionStateList.length; i++) {
      const state = this.transitionStateList[i];
      if (state.expired || nowSeconds - state.committedAtSeconds < LOD1_SWAP_TIME_SECONDS) continue;
      state.expired = true;
      const stateKey = state.key;
      const entry = stateKey ? this.cellToSlots.get(stateKey) : undefined;
      if (!entry) continue;
      for (const slot of entry.slots) {
        if (this.tierFlags[slot] !== IMP_TIER_LOD1) continue;
        this.masonryColors[slot * 4 + 3] = 255;
        start = Math.min(start, slot);
        end = Math.max(end, slot);
        for (const ref of this.transitionCellSlots.get(stateKey!) ?? []) {
          if (this.transitionSlotSources[ref.sector][ref.slot] !== slot) continue;
          const attr = this.transitionMasonryAttrs[ref.sector];
          attr.array[ref.slot * 4 + 3] = 255;
          attr.addUpdateRange(ref.slot * 4 + 3, 1);
          attr.needsUpdate = true;
          this.pendingUploadBytes += 1;
        }
      }
    }
    if (end >= start) {
      const span = end - start + 1;
      this.pendingUploadBytes += this.markSlotRange(this.masonryAttrs, start, span);
    }
    this.activeTransitionSectors.fill(0);
    for (let i = 0; i < this.transitionStateList.length; i++) {
      const state = this.transitionStateList[i];
      const distance = Math.hypot(state.x - cameraX, state.z - cameraZ);
      const opacity = state.expired
        ? lod1DistanceOpacity(distance)
        : lod1SwapOpacity(distance, nowSeconds - state.committedAtSeconds);
      if (opacity <= 0.001) continue;
      const entry = state.key ? this.cellToSlots.get(state.key) : undefined;
      if (!entry) continue;
      for (const slot of entry.slots) {
        if (this.tierFlags[slot] !== IMP_TIER_LOD1) continue;
        this.activeTransitionSectors[Math.floor(slot / HORIZON_SECTOR_CAPACITY)] = 1;
      }
    }
    for (let sector = 0; sector < HORIZON_SECTOR_COUNT; sector++) {
      const inView = this.sectorMeshes[sector].visible;
      const transitionVisible = inView && this.activeTransitionSectors[sector] !== 0;
      this.sectorBlendMeshes[sector].visible = transitionVisible;
    }
  }

  private removeTransitionState(key: string): void {
    this.removeTransitionCell(key);
    const state = this.transitionStates.get(key);
    if (!state) return;
    this.transitionStates.delete(key);
    const index = this.transitionStateList.indexOf(state);
    if (index >= 0) {
      const last = this.transitionStateList.pop();
      if (last && index < this.transitionStateList.length) this.transitionStateList[index] = last;
    }
  }

  takeUploadedBufferBytes(): number {
    const bytes = this.pendingUploadBytes;
    this.pendingUploadBytes = 0;
    return bytes;
  }

  /** Syncs scene lighting, fog bounds, renderOrder, and live uniforms with zero rebuilds. */
  applyLiveConfig(): void {
    this.mesh.visible = CITY_CONFIG.horizon.horizonImpostorsEnabled;
    const renderOrder = CITY_CONFIG.horizon.impostorEarlyZOrder ? RENDER_ORDER.HORIZON_IMPOSTORS : RENDER_ORDER.CITY_OPAQUE;
    for (const mesh of this.sectorMeshes) mesh.renderOrder = renderOrder;
    for (const mesh of this.sectorBlendMeshes) mesh.renderOrder = renderOrder + 1;
    // Keep scene-environment specular energy on the exact real-building scale. The
    // previous 0.72 multiplier made dusk/night roof and curtain-wall highlights dimmer
    // across the live swap than the real material envMapIntensity in ManhattanBuildingGenerator.
    this.material.envMapIntensity = CITY_CONFIG.lighting.envMapIntensity;
    this.transitionBlendMaterial.envMapIntensity = this.material.envMapIntensity;

    const u = this.uniforms;
    u.uShaderLodDistance.value = CITY_CONFIG.horizon.shaderLodDistance;
    u.uFarBloomAttenuation.value = CITY_CONFIG.horizon.farBloomAttenuation;
    u.uOpenGlassArea.value = CITY_CONFIG.horizon.openGlassArea;
    u.uSidewalkY.value = CITY_CONFIG.streetscape.sidewalkHeight;
    u.uImpostorFogEnabled.value = CITY_CONFIG.horizon.impostorFogEnabled && !CITY_CONFIG.diagnostics.seamCalibrationMode ? 1.0 : 0.0;
    u.uVertexAoIntensity.value = CITY_CONFIG.horizon.impostorVertexAoIntensity;
    u.uLod0HeroRadiusM.value = CITY_CONFIG.streaming.chunkLoadRadius;

    const angles = getSunAngles();
    const az = THREE.MathUtils.degToRad(angles.sunAzimuth);
    const el = THREE.MathUtils.degToRad(angles.sunElevation);
    const sunX = Math.cos(el) * Math.sin(az);
    const sunY = Math.sin(el);
    const sunZ = Math.cos(el) * Math.cos(az);
    const invSunY = 1 / Math.max(sunY, 0.25);
    u.uSunPerMeter.value.set(sunX * invSunY, sunZ * invSunY);
    u.uSkyZenithColor.value.set(CITY_CONFIG.skyDome.zenithColor);
  }

  private loadBakedAtlases(): void {
    if (typeof window === 'undefined' || typeof Image === 'undefined') return;
    const loader = new THREE.TextureLoader();
    const specs: Array<{ url: string; uniform: string; isSrgb: boolean }> = [
      { url: '/assets/impostors/impostor_albedo_ao.png', uniform: 'uAtlasAlbedoAo', isSrgb: true },
      { url: '/assets/impostors/impostor_normal_orm.png', uniform: 'uAtlasNormalOrm', isSrgb: false },
      { url: '/assets/impostors/impostor_window_mask.png', uniform: 'uAtlasWindowMask', isSrgb: false },
    ];
    let loaded = 0;
    const parsedAniso = parseInt(String(CITY_CONFIG.materials.anisotropyCap), 10);
    const maxAniso = Math.min(4, Number.isFinite(parsedAniso) && parsedAniso > 0 ? parsedAniso : 4);
    for (const s of specs) {
      loader.load(
        s.url,
        (tex) => {
          if (this.disposed) {
            tex.dispose();
            return;
          }
          tex.colorSpace = s.isSrgb ? THREE.SRGBColorSpace : THREE.NoColorSpace;
          tex.wrapS = THREE.ClampToEdgeWrapping;
          tex.wrapT = THREE.ClampToEdgeWrapping;
          tex.minFilter = THREE.LinearMipmapLinearFilter;
          tex.magFilter = THREE.LinearFilter;
          tex.generateMipmaps = true;
          tex.anisotropy = maxAniso;
          tex.needsUpdate = true;
          this.atlasTextures.push(tex);
          this.uniforms[s.uniform].value = tex;
          loaded += 1;
          if (loaded === specs.length) {
            this.uniforms.uAtlasEnabled.value = 1.0;
          }
        },
        undefined,
        () => {
          // Keep fallback active if atlases are absent.
        },
      );
    }
  }

  dispose(): void {
    this.disposed = true;
    for (const tex of this.atlasTextures) tex.dispose();
    this.atlasTextures.length = 0;
    this.shadowHeightMap.dispose();
    for (const geometry of this.sectorGeometries) geometry.dispose();
    for (const geometry of this.transitionGeometries) geometry.dispose();
    this.material.dispose();
    this.transitionBlendMaterial.dispose();
    for (const mesh of this.sectorMeshes) mesh.dispose();
    for (const mesh of this.sectorBlendMeshes) mesh.dispose();
    this.mesh.clear();
  }
}
