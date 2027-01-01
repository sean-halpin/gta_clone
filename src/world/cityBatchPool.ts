import * as THREE from 'three';
import { ensureDistanceFadeMaterial, getChunkVisibilityDepthMaterial } from '../lighting/analyticNightLighting';
import { RENDER_ORDER } from '../rendering/renderOrder';
import { ChunkSlotPool, markDirtyUpdateRange } from './chunkSlotPool';
import type { ChunkFadeBufferRange, PropSlotRef } from './cityBatcher';

const OUTER_DETAIL_PREFIXES = [
  'window-',
  'belt-',
  'pier-',
  'entrance-',
  'corner-trim',
  'roof-water-tower-',
  'roof-hvac-',
  'roof-railing',
  'facade-',
  // Architectural projections stay with the facade/roof detail tier. Street
  // furniture below gets its own earlier, lightweight upload priority.
  'prop-fire-escape-',
  'prop-ac-',
  'storefront-',
];

const LIVE_TOGGLE_NAMES = new Set([
  'prop-lamp-pool',
  'prop-park-lamp-pool',
  'prop-lamp-cone',
  'prop-faa-beacon',
  'prop-car-contact-shadow',
]);

// Movable/breakable props stay in a SINGLE unified InstancedMesh per asset (never static-merged,
// never quadrant-split, frustumCulled=false) so Jolt updates slots directly in place with zero duplication.
const DYNAMIC_PROP_NAMES = new Set([
  'prop-parked-car-coupe',
  'prop-car-contact-shadow',
  'prop-lamp-post',
  'prop-lamp-lens',
  'prop-lamp-pool',
  'prop-lamp-cone',
  'prop-hydrant-red',
  'prop-signal-pole',
  'prop-signal-green-ave',
  'prop-signal-red-cross',
  'prop-signal-spill',
  'prop-street-sign-ave',
  'prop-street-sign-cross',
  'prop-trash-bin',
  'prop-park-bench',
  'prop-park-lamp',
  'prop-park-lamp-globe',
  'prop-park-lamp-pool',
]);
// Overlay/light-effect meshes that zero-scale (hide) when their parent prop is displaced or broken.
const ZERO_ON_DISPLACE_NAMES = new Set([
  'prop-car-contact-shadow',
  'prop-lamp-pool',
  'prop-park-lamp-pool',
  'prop-lamp-cone',
  'prop-signal-spill',
]);
// Chunk-local index groups are selected from all merged pools under a strict
// draw-call budget. They omit both allocator holes and chunks outside the main
// camera frustum without moving live vertex/index data or issuing GPU uploads.

const ZERO_SCALE_MATRIX = new THREE.Matrix4().makeScale(0, 0, 0);
const IDENTITY_MATRIX = new THREE.Matrix4();
const TMP_INST_MAT = new THREE.Matrix4();
const TMP_WORLD_MAT = new THREE.Matrix4();
const TMP_COLOR = new THREE.Color();
const TMP_VEC = new THREE.Vector3();
const TMP_NORM = new THREE.Vector3();
const TMP_NORMAL_MAT = new THREE.Matrix3();

interface UpdateableBuffer {
  updateRanges: Array<{ start: number; count: number }>;
  addUpdateRange: (start: number, count: number) => void;
  needsUpdate: boolean;
  array: { BYTES_PER_ELEMENT: number };
}

interface QueuedRange {
  start: number;
  count: number;
  chunkKeys: string[];
  categories: number[];
  alignment: number;
  isReclamation: boolean;
  onComplete: Array<() => void>;
}

function hasOverlappingUpdateRange(
  updateRanges: ReadonlyArray<{ start: number; count: number }>,
  start: number,
  count: number,
): boolean {
  if (updateRanges.length === 0 || count <= 0) return false;
  const end = start + count;
  for (let i = 0; i < updateRanges.length; i++) {
    const r = updateRanges[i];
    if (start < r.start + r.count && end > r.start) return true;
  }
  return false;
}

/**
 * Queues dirty `[start, start + count)` ranges on CPU without calling `needsUpdate = true` yet.
 * `CityBatchPool.flushDirtyUploads(maxCalls)` drains a bounded number of `gl.bufferSubData` calls
 * per frame to eliminate Chromium IPC / ANGLE Metal pipeline stalls.
 * Tracks exact per-chunk pending upload counts so `Stage Hidden, Commit Atomically` never exposes
 * a partially uploaded chunk.
 */
export class DirtyUploadQueue {
  private readonly pending = new Map<UpdateableBuffer, QueuedRange[]>();
  private readonly companions = new Map<UpdateableBuffer, UpdateableBuffer[]>();
  private readonly chunkPending = new Map<string, number>();
  private readonly chunkTotal = new Map<string, number>();
  private readonly categoryPending = new Map<string, number>();
  private readonly categoryTotal = new Map<string, number>();
  private readonly bufferLabels = new WeakMap<object, string>();
  private diagnosticsEnabled = false;
  private readonly diagnostics = new Map<string, number>();

  setDiagnosticsEnabled(enabled: boolean): void {
    this.diagnosticsEnabled = enabled;
    this.diagnostics.clear();
  }

  takeDiagnostics(): Array<{ buffer: string; bytes: number }> {
    const result = Array.from(this.diagnostics, ([buffer, bytes]) => ({ buffer, bytes }));
    result.sort((a, b) => b.bytes - a.bytes);
    this.diagnostics.clear();
    this.diagnosticsEnabled = false;
    return result;
  }

  label(buf: UpdateableBuffer, name: string): void {
    this.bufferLabels.set(buf as object, name);
  }

  private recordUpload(buf: UpdateableBuffer, bytes: number): void {
    if (!this.diagnosticsEnabled || bytes <= 0) return;
    const label = this.bufferLabels.get(buf as object) ?? 'unnamed city buffer';
    this.diagnostics.set(label, (this.diagnostics.get(label) ?? 0) + bytes);
  }

  recordExternalUpload(label: string, bytes: number): void {
    if (!this.diagnosticsEnabled || bytes <= 0) return;
    this.diagnostics.set(label, (this.diagnostics.get(label) ?? 0) + bytes);
  }

  /** Ensures `prereq` is flushed before `target` (e.g., vertex buffer before index buffer). */
  requireBefore(target: UpdateableBuffer, prereq: UpdateableBuffer): void {
    let prerequisites = this.companions.get(target);
    if (!prerequisites) {
      prerequisites = [];
      this.companions.set(target, prerequisites);
    }
    if (!prerequisites.includes(prereq)) prerequisites.push(prereq);
  }

  private bumpChunkPending(chunkKey?: string): void {
    if (!chunkKey) return;
    this.chunkPending.set(chunkKey, (this.chunkPending.get(chunkKey) ?? 0) + 1);
    this.chunkTotal.set(chunkKey, (this.chunkTotal.get(chunkKey) ?? 0) + 1);
  }

  private bumpCategoryPending(chunkKey: string | undefined, category: number, amount: number): void {
    if (!chunkKey) return;
    const key = `${chunkKey}|${category}`;
    this.categoryPending.set(key, (this.categoryPending.get(key) ?? 0) + amount);
    this.categoryTotal.set(key, (this.categoryTotal.get(key) ?? 0) + amount);
  }

  private finishRange(range: QueuedRange, onChunkReady?: (chunkKey: string) => void): void {
    for (let i = 0; i < range.chunkKeys.length; i++) {
      const key = range.chunkKeys[i];
      const next = (this.chunkPending.get(key) ?? 1) - 1;
      if (next <= 0) {
        this.chunkPending.delete(key);
        onChunkReady?.(key);
      } else {
        this.chunkPending.set(key, next);
      }
      const categoryKey = `${key}|${range.categories[i]}`;
      const categoryNext = (this.categoryPending.get(categoryKey) ?? 1) - 1;
      if (categoryNext <= 0) this.categoryPending.delete(categoryKey);
      else this.categoryPending.set(categoryKey, categoryNext);
    }
    for (let i = 0; i < range.onComplete.length; i++) range.onComplete[i]();
  }

  cancelChunk(chunkKey: string): void {
    let remaining = this.chunkPending.get(chunkKey) ?? 0;
    for (const [buf, ranges] of this.pending) {
      for (let i = ranges.length - 1; i >= 0; i--) {
        const range = ranges[i];
        let removed = 0;
        for (let k = range.chunkKeys.length - 1; k >= 0; k--) {
          if (range.chunkKeys[k] === chunkKey) {
            range.chunkKeys.splice(k, 1);
            range.categories.splice(k, 1);
            removed++;
          }
        }
        remaining -= removed;
        // A merged range can cover adjacent live chunk slices. Keep it when
        // another owner still needs that shared buffer upload; drop it when
        // the evicted chunk was its only owner.
        if (range.chunkKeys.length === 0 && range.onComplete.length === 0) ranges.splice(i, 1);
      }
      if (ranges.length === 0) this.pending.delete(buf);
    }
    if (remaining <= 0) this.chunkPending.delete(chunkKey);
    else this.chunkPending.set(chunkKey, remaining);
    this.chunkTotal.delete(chunkKey);
    for (const key of this.categoryPending.keys()) if (key.startsWith(`${chunkKey}|`)) this.categoryPending.delete(key);
    for (const key of this.categoryTotal.keys()) if (key.startsWith(`${chunkKey}|`)) this.categoryTotal.delete(key);
  }

  resetChunkStats(chunkKey: string): void {
    this.chunkPending.delete(chunkKey);
    this.chunkTotal.delete(chunkKey);
    for (const key of this.categoryPending.keys()) if (key.startsWith(`${chunkKey}|`)) this.categoryPending.delete(key);
    for (const key of this.categoryTotal.keys()) if (key.startsWith(`${chunkKey}|`)) this.categoryTotal.delete(key);
  }

  getChunkStats(chunkKey: string): { flushed: number; total: number; pending: number } {
    const pending = this.chunkPending.get(chunkKey) ?? 0;
    const total = Math.max(pending, this.chunkTotal.get(chunkKey) ?? 0);
    return { flushed: Math.max(0, total - pending), total, pending };
  }

  getChunkCategoryStats(chunkKey: string, category: number): { flushed: number; total: number; pending: number } {
    const key = `${chunkKey}|${category}`;
    const pending = this.categoryPending.get(key) ?? 0;
    const total = Math.max(pending, this.categoryTotal.get(key) ?? 0);
    return { flushed: Math.max(0, total - pending), total, pending };
  }

  enqueue(
    buf: UpdateableBuffer,
    start: number,
    count: number,
    chunkKey?: string,
    label?: string,
    alignment = 1,
    onComplete?: () => void,
    category = 0,
    isReclamation = false,
  ): void {
    if (count <= 0) return;
    if (!Number.isInteger(alignment) || alignment < 1 || start % alignment !== 0 || count % alignment !== 0) {
      throw new Error(`GPU upload range must align to ${alignment} elements (start=${start}, count=${count})`);
    }
    if (label) this.label(buf, label);
    const end = start + count;
    let list = this.pending.get(buf);
    if (!list) {
      list = [];
      this.pending.set(buf, list);
    }
    this.bumpChunkPending(chunkKey);
    this.bumpCategoryPending(chunkKey, category, 1);
    for (let i = 0; i < list.length; i++) {
      const r = list[i];
      const rEnd = r.start + r.count;
      if (start <= rEnd && end >= r.start) {
        r.start = Math.min(r.start, start);
        r.count = Math.max(rEnd, end) - r.start;
        r.isReclamation = r.isReclamation || isReclamation;
        if (chunkKey) {
          r.chunkKeys.push(chunkKey);
          r.categories.push(category);
        }
        if (onComplete) r.onComplete.push(onComplete);
        return;
      }
    }
    // Keep disjoint chunk slices disjoint. Collapsing after a fixed range count
    // bridged unrelated storefront vertex spans, so flushing one urgent chunk
    // could upload ~280KB from the shared VBO and still leave that chunk pending.
    list.push({
      start,
      count,
      chunkKeys: chunkKey ? [chunkKey] : [],
      categories: chunkKey ? [category] : [],
      alignment,
      isReclamation,
      onComplete: onComplete ? [onComplete] : [],
    });
  }

  removeBuffer(buf: UpdateableBuffer): void {
    const ranges = this.pending.get(buf);
    if (ranges) {
      for (let i = 0; i < ranges.length; i++) {
        this.finishRange(ranges[i]);
      }
    }
    this.pending.delete(buf);
    this.companions.delete(buf);
  }

  hasPending(): boolean {
    return this.pending.size > 0;
  }

  hasPendingFor(buf: UpdateableBuffer): boolean {
    const list = this.pending.get(buf);
    return !!list && list.length > 0;
  }

  getPendingCount(): number {
    let total = 0;
    for (const ranges of this.pending.values()) total += ranges.length;
    return total;
  }

  getPendingBytes(): number {
    let total = 0;
    for (const [buf, ranges] of this.pending) {
      const bpe = buf.array.BYTES_PER_ELEMENT;
      for (let i = 0; i < ranges.length; i++) total += ranges[i].count * bpe;
    }
    return total;
  }

  getPendingReclamationCount(): number {
    let total = 0;
    for (const ranges of this.pending.values()) {
      for (let i = 0; i < ranges.length; i++) {
        if (ranges[i].isReclamation) total += 1;
      }
    }
    return total;
  }

  /**
   * Priority pass for retired-slice clear/reclamation uploads so high-speed travel
   * never starves slot recycling behind speculative new-chunk uploads.
   */
  flushReclamations(
    maxBytes = Number.POSITIVE_INFINITY,
    onChunkReady?: (chunkKey: string) => void,
  ): number {
    if (this.pending.size === 0 || maxBytes <= 0) return 0;
    let uploadedBytes = 0;
    for (const [buf, ranges] of Array.from(this.pending.entries())) {
      for (let i = 0; i < ranges.length && uploadedBytes < maxBytes;) {
        const r = ranges[i];
        if (!r.isReclamation) { i += 1; continue; }
        const byteSize = buf.array.BYTES_PER_ELEMENT;
        const alignedBudget = Math.floor((maxBytes - uploadedBytes) / byteSize / r.alignment) * r.alignment;
        const takeCount = Math.min(r.count, alignedBudget);
        if (takeCount <= 0) break;
        markDirtyUpdateRange(buf, r.start, takeCount, r.alignment);
        const bytes = takeCount * byteSize;
        uploadedBytes += bytes;
        this.recordUpload(buf, bytes);
        if (takeCount < r.count) {
          r.start += takeCount;
          r.count -= takeCount;
          break;
        }
        ranges.splice(i, 1);
        this.finishRange(r, onChunkReady);
      }
      if (ranges.length === 0) this.pending.delete(buf);
      if (uploadedBytes >= maxBytes) break;
    }
    return uploadedBytes;
  }

  getPendingChunkCount(): number {
    return this.chunkPending.size;
  }

  /**
   * Flushes up to `maxCalls` dirty sub-ranges and never exceeds `maxBytes` (large
   * ranges are split across frames) to
   * Three.js using true FIFO round-robin so no buffer can ever starve.
   */
  flush(
    maxCalls: number,
    onChunkReady?: (chunkKey: string) => void,
    maxBytes = Number.POSITIVE_INFINITY,
  ): number {
    if (this.pending.size === 0 || maxCalls <= 0) return 0;
    let calls = 0;
    let uploadedBytes = 0;
    let visited = 0;
    const totalBuffers = this.pending.size;
    while (calls < maxCalls && visited < totalBuffers && this.pending.size > 0) {
      if (uploadedBytes >= maxBytes) break;
      const iter = this.pending.entries().next();
      if (iter.done) break;
      const [buf, ranges] = iter.value;
      this.pending.delete(buf);
      visited += 1;

      const prerequisites = this.companions.get(buf);
      if (prerequisites && ranges.length > 0) {
        const targetRange = ranges[0];
        let prerequisiteRange: { buffer: UpdateableBuffer; ranges: QueuedRange[]; index: number } | null = null;
        for (const prerequisite of prerequisites) {
          const pRanges = this.pending.get(prerequisite);
          const pIndex = pRanges?.findIndex((candidate) =>
            candidate.chunkKeys.some((key) => targetRange.chunkKeys.includes(key)),
          ) ?? -1;
          if (pRanges && pIndex >= 0) {
            prerequisiteRange = { buffer: prerequisite, ranges: pRanges, index: pIndex };
            break;
          }
        }
        if (prerequisiteRange) {
          const { buffer: prereq, ranges: pRanges, index: pIndex } = prerequisiteRange;
          this.pending.delete(prereq);
          const pr = pRanges[pIndex];
          const byteSize = prereq.array.BYTES_PER_ELEMENT;
          const alignedBudget = Math.floor((maxBytes - uploadedBytes) / byteSize / pr.alignment) * pr.alignment;
          const takeCount = Math.min(pr.count, alignedBudget);
          if (takeCount <= 0) {
            this.pending.set(buf, ranges);
            this.pending.set(prereq, pRanges);
            break;
          }
          markDirtyUpdateRange(prereq, pr.start, takeCount, pr.alignment);
          const bytes = takeCount * byteSize;
          uploadedBytes += bytes;
          this.recordUpload(prereq, bytes);
          calls += 1;
          if (takeCount < pr.count) {
            pr.start += takeCount;
            pr.count -= takeCount;
            this.pending.set(prereq, pRanges);
            this.pending.set(buf, ranges);
            break;
          }
          pRanges.splice(pIndex, 1);
          this.finishRange(pr, onChunkReady);
          if (pRanges.length > 0) this.pending.set(prereq, pRanges);
          this.pending.set(buf, ranges);
          // Revisit this target only after every packed vertex attribute for the
          // same chunk has reached the GPU. The index slice stays hidden meanwhile.
          if (calls >= maxCalls || uploadedBytes >= maxBytes) break;
          continue;
        }
      }

      if (ranges.length > 0) {
        const r = ranges[0];
        const byteSize = buf.array.BYTES_PER_ELEMENT;
        const alignedBudget = Math.floor((maxBytes - uploadedBytes) / byteSize / r.alignment) * r.alignment;
        const takeCount = Math.min(r.count, alignedBudget);
        if (takeCount <= 0) {
          this.pending.set(buf, ranges);
          break;
        }
        markDirtyUpdateRange(buf, r.start, takeCount, r.alignment);
        const bytes = takeCount * byteSize;
        uploadedBytes += bytes;
        this.recordUpload(buf, bytes);
        calls += 1;
        if (takeCount < r.count) {
          r.start += takeCount;
          r.count -= takeCount;
          this.pending.set(buf, ranges);
          break;
        }
        ranges.shift();
        this.finishRange(r, onChunkReady);
      }
      if (ranges.length > 0) {
        this.pending.set(buf, ranges);
      }
    }
    return uploadedBytes;
  }

  /**
   * Immediately flushes all pending dirty ranges belonging to one urgent chunk
   * (e.g., an in-frustum chunk approaching within <= 115m) so dead-ahead buildings
   * never starve behind peripheral/rear chunks in round-robin order.
   */
  flushForChunk(chunkKey: string, onChunkReady?: (chunkKey: string) => void, maxBytes = Number.POSITIVE_INFINITY): number {
    if ((this.chunkPending.get(chunkKey) ?? 0) <= 0) return 0;
    let uploadedBytes = 0;
    for (const [buf, ranges] of Array.from(this.pending.entries())) {
      for (let i = 0; i < ranges.length && uploadedBytes < maxBytes;) {
        const r = ranges[i];
        if (!r.chunkKeys.includes(chunkKey)) { i += 1; continue; }
        const prerequisites = this.companions.get(buf);
        if (prerequisites) {
          let foundPrerequisite = false;
          const bytesBeforePrerequisite = uploadedBytes;
          for (const prereq of prerequisites) {
            const pRanges = this.pending.get(prereq);
            const pr = pRanges?.find((candidate) => candidate.chunkKeys.includes(chunkKey));
            if (!pr || !pRanges) continue;
            foundPrerequisite = true;
            const alignedBudget = Math.floor((maxBytes - uploadedBytes) / prereq.array.BYTES_PER_ELEMENT / pr.alignment) * pr.alignment;
            const pCount = Math.min(pr.count, alignedBudget);
            if (pCount <= 0) break;
            markDirtyUpdateRange(prereq, pr.start, pCount, pr.alignment);
            const bytes = pCount * prereq.array.BYTES_PER_ELEMENT;
            uploadedBytes += bytes;
            this.recordUpload(prereq, bytes);
            if (pCount < pr.count) { pr.start += pCount; pr.count -= pCount; break; }
            pRanges.splice(pRanges.indexOf(pr), 1);
            this.finishRange(pr, onChunkReady);
            if (pRanges.length === 0) this.pending.delete(prereq);
            // Revisit the target on a subsequent pass; this preserves every
            // prerequisite ordering even when a chunk has multiple packed streams.
            break;
          }
          if (foundPrerequisite) {
            if (uploadedBytes === bytesBeforePrerequisite || uploadedBytes >= maxBytes) break;
            continue;
          }
        }
        const alignedBudget = Math.floor((maxBytes - uploadedBytes) / buf.array.BYTES_PER_ELEMENT / r.alignment) * r.alignment;
        const count = Math.min(r.count, alignedBudget);
        if (count <= 0) break;
        markDirtyUpdateRange(buf, r.start, count, r.alignment);
        const bytes = count * buf.array.BYTES_PER_ELEMENT;
        uploadedBytes += bytes;
        this.recordUpload(buf, bytes);
        if (count < r.count) { r.start += count; r.count -= count; break; }
        ranges.splice(i, 1);
        this.finishRange(r, onChunkReady);
      }
      if (ranges.length === 0) this.pending.delete(buf);
      if (uploadedBytes >= maxBytes) break;
    }
    return uploadedBytes;
  }

  clear(): void {
    this.pending.clear();
    this.companions.clear();
    this.chunkPending.clear();
    this.chunkTotal.clear();
    this.categoryPending.clear();
    this.categoryTotal.clear();
  }
}

export const TIER_PROPS = 1;
export const TIER_OUTER_DETAIL = 2;
export const TIER_PARKED_CARS = 4;

type SliceCategory = 0 | 1 | 2 | 4; // shell, street props, facade/roof detail, parked cars

/** Shared category map keeps every streamed detail pool on the same invisible-commit distance fade. */
export function classifyCityPoolCategory(name: string): SliceCategory {
  // These are enclosing masonry, not detachable trim. Keep them beside the
  // persistent shell so category fades can never leave core window panes bare.
  if (name === 'pier-wall' || name === 'storefront-baseWall') return 0;
  // Decouple tree canopies from the 165m TIER_PROPS cutoff so crossed-plane tree
  // impostors persist cleanly past the 200m LOD0 seam (fading over 340–420m).
  if (name === 'prop-tree-canopy') return 0;
  if (name === 'prop-parked-car-coupe' || name === 'prop-car-contact-shadow') return TIER_PARKED_CARS;
  if (OUTER_DETAIL_PREFIXES.some((prefix) => name.startsWith(prefix))) return TIER_OUTER_DETAIL;
  if (name.startsWith('prop-')) return TIER_PROPS;
  return 0;
}

interface InstancedSlice {
  kind: 'instanced';
  category: SliceCategory;
  pool: InstancedPool;
  allocationKey: string;
  chunkKey: string;
  clearUploaded: boolean;
  start: number;
  count: number;
  payloadBytes: number;
  propUids: string[];
  fadeRange?: ChunkFadeBufferRange;
}

interface MergedSlice {
  kind: 'merged';
  category: SliceCategory;
  pool: MergedPool;
  allocationKey: string;
  chunkKey: string;
  clearUploaded: boolean;
  vStart: number;
  vCount: number;
  iStart: number;
  iCount: number;
  payloadBytes: number;
}

type ChunkSlice = InstancedSlice | MergedSlice;

interface InstancedSource {
  baseGeometry: THREE.BufferGeometry;
  matrices: THREE.Matrix4[];
  colors: THREE.Color[];
  hasColors: boolean;
  propUids: string[];
  blindHeights: number[];
  lightStates: number[];
  windowSeeds: number[];
  roomKeys: number[];
}

interface PoolEntryBase {
  key: string;
  name: string;
  material: THREE.Material;
  castShadow: boolean;
  receiveShadow: boolean;
  mesh: THREE.InstancedMesh;
}

class InstancedPool implements PoolEntryBase {
  readonly key: string;
  readonly name: string;
  readonly material: THREE.Material;
  readonly castShadow: boolean;
  readonly receiveShadow: boolean;
  readonly isWindow: boolean;
  readonly isDynamic: boolean;
  readonly isShadowMesh: boolean;
  readonly ownsGeometry: boolean;
  readonly geometry: THREE.BufferGeometry;
  mesh: THREE.InstancedMesh;
  private slotPool: ChunkSlotPool;
  private capacity: number;
  private hasColorBuffer: boolean;
  private allocationSerial = 0;
  private reallocationCount = 0;
  private readonly retiredSlices: InstancedSlice[] = [];
  private readonly activeAllocations = new Set<string>();
  private blindAttr: THREE.InstancedBufferAttribute | null = null;
  private lightAttr: THREE.InstancedBufferAttribute | null = null;
  private seedAttr: THREE.InstancedBufferAttribute | null = null;
  private roomAttr: THREE.InstancedBufferAttribute | null = null;
  private fadeAttr: THREE.InstancedBufferAttribute | null = null;
  private slotAttr: THREE.InstancedBufferAttribute;

  constructor(
    key: string,
    name: string,
    baseGeometry: THREE.BufferGeometry,
    material: THREE.Material,
    castShadow: boolean,
    receiveShadow: boolean,
    isWindow: boolean,
    isDynamic: boolean,
    wantsColors: boolean,
    initialCapacity: number,
  ) {
    this.key = key;
    this.name = name;
    this.material = material;
    this.castShadow = castShadow;
    this.receiveShadow = receiveShadow;
    this.isWindow = isWindow;
    this.isDynamic = isDynamic;
    this.isShadowMesh = ZERO_ON_DISPLACE_NAMES.has(name);
    this.ownsGeometry = true;
    this.capacity = Math.max(32, initialCapacity);
    this.slotPool = new ChunkSlotPool(this.capacity);
    this.hasColorBuffer = wantsColors;

    const slotArr = new Float32Array(this.capacity);
    this.slotAttr = new THREE.InstancedBufferAttribute(slotArr, 1).setUsage(THREE.DynamicDrawUsage);

    if (isWindow) {
      const winGeom = new THREE.BufferGeometry();
      winGeom.setIndex(baseGeometry.getIndex());
      winGeom.setAttribute('position', baseGeometry.getAttribute('position'));
      winGeom.setAttribute('normal', baseGeometry.getAttribute('normal'));
      winGeom.setAttribute('uv', baseGeometry.getAttribute('uv'));
      this.blindAttr = new THREE.InstancedBufferAttribute(new Float32Array(this.capacity), 1).setUsage(THREE.DynamicDrawUsage);
      this.lightAttr = new THREE.InstancedBufferAttribute(new Float32Array(this.capacity), 1).setUsage(THREE.DynamicDrawUsage);
      this.seedAttr = new THREE.InstancedBufferAttribute(new Float32Array(this.capacity), 1).setUsage(THREE.DynamicDrawUsage);
      this.roomAttr = new THREE.InstancedBufferAttribute(new Float32Array(this.capacity * 4), 4).setUsage(THREE.DynamicDrawUsage);
      const fadeArr = new Float32Array(this.capacity);
      fadeArr.fill(1.0);
      this.fadeAttr = new THREE.InstancedBufferAttribute(fadeArr, 1).setUsage(THREE.DynamicDrawUsage);
      this.fadeAttr.name = `${this.name}.aChunkFade`;
      winGeom.setAttribute('aBlindHeight', this.blindAttr);
      winGeom.setAttribute('aLightState', this.lightAttr);
      winGeom.setAttribute('aWindowSeed', this.seedAttr);
      winGeom.setAttribute('aRoomKey', this.roomAttr);
      winGeom.setAttribute('aChunkFade', this.fadeAttr);
      winGeom.setAttribute('aChunkSlot', this.slotAttr);
      this.geometry = winGeom;
    } else {
      const wrapped = new THREE.BufferGeometry();
      wrapped.setIndex(baseGeometry.getIndex());
      for (const [attrName, attr] of Object.entries(baseGeometry.attributes)) {
        wrapped.setAttribute(attrName, attr);
      }
      wrapped.setAttribute('aChunkSlot', this.slotAttr);
      this.geometry = wrapped;
    }

    this.mesh = this.createMesh(this.capacity);
    if (this.hasColorBuffer) {
      const col = new Float32Array(this.capacity * 3);
      col.fill(1.0);
      this.mesh.instanceColor = new THREE.InstancedBufferAttribute(col, 3).setUsage(THREE.DynamicDrawUsage);
    }
    this.mesh.count = 0;
    this.mesh.visible = false;
  }

  private createMesh(cap: number): THREE.InstancedMesh {
    const mesh = new THREE.InstancedMesh(this.geometry, this.material, cap);
    mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    mesh.name = this.name;
    mesh.castShadow = this.castShadow;
    mesh.receiveShadow = this.receiveShadow;
    if (this.castShadow) {
      mesh.customDepthMaterial = getChunkVisibilityDepthMaterial();
    }
    mesh.renderOrder = RENDER_ORDER.CITY_OPAQUE;
    mesh.matrixAutoUpdate = false;
    mesh.updateMatrix();
    // This is a city-wide pool whose matrices/instances change as chunks stream.
    // A cached bounding sphere can drop the whole pool independently of its peers.
    mesh.frustumCulled = false;
    mesh.boundingSphere = new THREE.Sphere(new THREE.Vector3(0, 50, 0), 800);
    if (this.isDynamic) mesh.userData.isDynamicProp = true;
    if (this.isWindow) mesh.userData.hasChunkFade = true;
    mesh.userData.isPooledBatch = true;
    return mesh;
  }

  replaceMeshWithLarger(
    newCap: number,
    parent: THREE.Group,
    propSlotMap: Map<string, PropSlotRef[]>,
    chunkFadeBuffers: Map<string, ChunkFadeBufferRange[]>,
    uploads: DirtyUploadQueue,
  ): void {
    const oldMesh = this.mesh;
    const oldMatrices = oldMesh.instanceMatrix.array as Float32Array;
    const oldColors = oldMesh.instanceColor ? (oldMesh.instanceColor.array as Float32Array) : null;

    // Detach superseded GPU buffers from the dirty upload queue before disposing
    // so queued writes/clears can never linger on dead buffers or stall slot reclamation.
    uploads.removeBuffer(oldMesh.instanceMatrix);
    if (oldMesh.instanceColor) uploads.removeBuffer(oldMesh.instanceColor);
    uploads.removeBuffer(this.slotAttr);

    const newMesh = this.createMesh(newCap);
    (newMesh.instanceMatrix.array as Float32Array).set(oldMatrices);
    newMesh.instanceMatrix.needsUpdate = true;
    if (this.hasColorBuffer) {
      const col = new Float32Array(newCap * 3);
      col.fill(1.0);
      if (oldColors) col.set(oldColors);
      newMesh.instanceColor = new THREE.InstancedBufferAttribute(col, 3).setUsage(THREE.DynamicDrawUsage);
      newMesh.instanceColor.needsUpdate = true;
    }

    const nextSlotArr = new Float32Array(newCap);
    nextSlotArr.set(this.slotAttr.array as Float32Array);
    this.slotAttr = new THREE.InstancedBufferAttribute(nextSlotArr, 1).setUsage(THREE.DynamicDrawUsage);
    this.slotAttr.needsUpdate = true;
    this.geometry.setAttribute('aChunkSlot', this.slotAttr);
    uploads.requireBefore(newMesh.instanceMatrix, this.slotAttr);
    if (newMesh.instanceColor) uploads.requireBefore(newMesh.instanceMatrix, newMesh.instanceColor);

    if (this.isWindow && this.blindAttr && this.lightAttr && this.seedAttr && this.roomAttr && this.fadeAttr) {
      uploads.removeBuffer(this.blindAttr);
      uploads.removeBuffer(this.lightAttr);
      uploads.removeBuffer(this.seedAttr);
      uploads.removeBuffer(this.roomAttr);
      uploads.removeBuffer(this.fadeAttr);
      const growAttr = (oldAttr: THREE.InstancedBufferAttribute, itemSize: number) => {
        const nextArr = new Float32Array(newCap * itemSize);
        nextArr.set(oldAttr.array as Float32Array);
        const nextAttr = new THREE.InstancedBufferAttribute(nextArr, itemSize).setUsage(THREE.DynamicDrawUsage);
        nextAttr.needsUpdate = true;
        return nextAttr;
      };
      const oldFade = this.fadeAttr;
      this.blindAttr = growAttr(this.blindAttr, 1);
      this.lightAttr = growAttr(this.lightAttr, 1);
      this.seedAttr = growAttr(this.seedAttr, 1);
      this.roomAttr = growAttr(this.roomAttr, 4);
      this.fadeAttr = growAttr(this.fadeAttr, 1);
      this.fadeAttr.name = `${this.name}.aChunkFade`;
      this.geometry.setAttribute('aBlindHeight', this.blindAttr);
      this.geometry.setAttribute('aLightState', this.lightAttr);
      this.geometry.setAttribute('aWindowSeed', this.seedAttr);
      this.geometry.setAttribute('aRoomKey', this.roomAttr);
      this.geometry.setAttribute('aChunkFade', this.fadeAttr);
      for (const ranges of chunkFadeBuffers.values()) {
        for (const r of ranges) {
          if (r.attribute === oldFade) r.attribute = this.fadeAttr;
        }
      }
    }

    for (const refs of propSlotMap.values()) {
      for (const ref of refs) {
        if (ref.mesh === oldMesh) ref.mesh = newMesh;
      }
    }

    newMesh.count = this.slotPool.highWaterMark;
    newMesh.visible = oldMesh.visible;
    parent.remove(oldMesh);
    oldMesh.dispose();
    parent.add(newMesh);
    this.mesh = newMesh;
    this.capacity = newCap;
    this.reallocationCount += 1;
    this.slotPool = this.slotPool.cloneWithCapacity(newCap);
    console.warn(`[CityBatchPool] InstancedPool GROW ${this.name} ${oldMesh.instanceMatrix.count} -> ${newCap}`);
  }

  writeSlice(
    chunkKey: string,
    category: SliceCategory,
    src: InstancedSource,
    fadeVal: number,
    slotId: number,
    displacedProps: ReadonlyMap<string, THREE.Matrix4>,
    propSlotMap: Map<string, PropSlotRef[]>,
    chunkFadeBuffers: Map<string, ChunkFadeBufferRange[]>,
    parent: THREE.Group,
    uploads: DirtyUploadQueue,
  ): { slice: InstancedSlice; uploadBytes: number } {
    const count = src.matrices.length;
    if (src.hasColors && !this.hasColorBuffer) {
      this.hasColorBuffer = true;
      const col = new Float32Array(this.capacity * 3);
      col.fill(1.0);
      this.mesh.instanceColor = new THREE.InstancedBufferAttribute(col, 3).setUsage(THREE.DynamicDrawUsage);
      this.mesh.instanceColor.needsUpdate = true;
    }

    const allocationKey = `${chunkKey}#${this.allocationSerial++}`;
    let range = this.slotPool.allocate(allocationKey, count);
    if (!range) {
      const newCap = Math.max(this.capacity * 2, this.slotPool.highWaterMark + count + 64);
      this.replaceMeshWithLarger(newCap, parent, propSlotMap, chunkFadeBuffers, uploads);
      range = this.slotPool.allocate(allocationKey, count)!;
    }

    const { start } = range;
    this.activeAllocations.add(allocationKey);
    this.mesh.visible = true;
    const matArr = this.mesh.instanceMatrix.array as Float32Array;
    const colAttr = this.mesh.instanceColor;
    const colArr = colAttr ? (colAttr.array as Float32Array) : null;
    const recordedUids: string[] = [];

    for (let i = 0; i < count; i++) {
      const slot = start + i;
      const uid = this.isDynamic ? src.propUids[i] : undefined;
      const override = uid ? displacedProps.get(uid) : undefined;
      const m = override ? (this.isShadowMesh ? ZERO_SCALE_MATRIX : override) : src.matrices[i];
      matArr.set(m.elements, slot * 16);

      if (colArr) {
        const c = src.hasColors ? src.colors[i] : null;
        colArr[slot * 3] = c ? c.r : 1.0;
        colArr[slot * 3 + 1] = c ? c.g : 1.0;
        colArr[slot * 3 + 2] = c ? c.b : 1.0;
      }

      if (uid) {
        recordedUids.push(uid);
        const ref: PropSlotRef = { mesh: this.mesh, index: slot, isShadow: this.isShadowMesh, chunkKey };
        const list = propSlotMap.get(uid);
        if (list) list.push(ref);
        else propSlotMap.set(uid, [ref]);
      }
    }

    let uploadBytes = count * 17 * 4;
    (this.slotAttr.array as Float32Array).fill(slotId, start, start + count);
    // Strict atomic attribute readiness: ensure slot, color, and window attributes reach the GPU
    // before the instanceMatrix that activates the instance (prevents white/un-AO'd flash frames).
    uploads.requireBefore(this.mesh.instanceMatrix, this.slotAttr);
    uploads.enqueue(this.slotAttr, start, count, chunkKey, `${this.name}.aChunkSlot`, 1, undefined, category);
    if (colAttr) {
      uploads.requireBefore(this.mesh.instanceMatrix, colAttr);
      uploads.enqueue(colAttr, start * 3, count * 3, chunkKey, `${this.name}.instanceColor`, 3, undefined, category);
      uploadBytes += count * 3 * 4;
    }
    uploads.enqueue(this.mesh.instanceMatrix, start * 16, count * 16, chunkKey, `${this.name}.instanceMatrix`, 16, undefined, category);

    let fadeRange: ChunkFadeBufferRange | undefined;
    if (this.isWindow && this.blindAttr && this.lightAttr && this.seedAttr && this.roomAttr && this.fadeAttr) {
      (this.blindAttr.array as Float32Array).set(src.blindHeights, start);
      (this.lightAttr.array as Float32Array).set(src.lightStates, start);
      (this.seedAttr.array as Float32Array).set(src.windowSeeds, start);
      (this.roomAttr.array as Float32Array).set(src.roomKeys, start * 4);
      (this.fadeAttr.array as Float32Array).fill(fadeVal, start, start + count);
      uploads.enqueue(this.blindAttr, start, count, chunkKey, `${this.name}.aBlindHeight`, 1, undefined, category);
      uploads.enqueue(this.lightAttr, start, count, chunkKey, `${this.name}.aLightState`, 1, undefined, category);
      uploads.enqueue(this.seedAttr, start, count, chunkKey, `${this.name}.aWindowSeed`, 1, undefined, category);
      uploads.enqueue(this.roomAttr, start * 4, count * 4, chunkKey, `${this.name}.aRoomKey`, 4, undefined, category);
      uploads.enqueue(this.fadeAttr, start, count, chunkKey, `${this.name}.aChunkFade`, 1, undefined, category);
      uploadBytes += count * 8 * 4;
      fadeRange = { attribute: this.fadeAttr, start, end: start + count };
      if (fadeVal < 0.999) {
        const list = chunkFadeBuffers.get(chunkKey);
        if (list) list.push(fadeRange);
        else chunkFadeBuffers.set(chunkKey, [fadeRange]);
      }
    }

    this.mesh.count = this.slotPool.highWaterMark;
    return {
      slice: { kind: 'instanced', category, pool: this, allocationKey, chunkKey, clearUploaded: false, start, count, payloadBytes: uploadBytes, propUids: recordedUids, fadeRange },
      uploadBytes,
    };
  }

  releaseSlice(
    chunkKey: string,
    slice: InstancedSlice,
    propSlotMap: Map<string, PropSlotRef[]>,
    uploads: DirtyUploadQueue,
  ): number {
    if (this.activeAllocations.delete(slice.allocationKey) && this.activeAllocations.size === 0) {
      this.mesh.visible = false;
    }
    const matArr = this.mesh.instanceMatrix.array as Float32Array;
    for (let i = 0; i < slice.count; i++) {
      matArr.set(ZERO_SCALE_MATRIX.elements, (slice.start + i) * 16);
    }
    uploads.enqueue(
      this.mesh.instanceMatrix, slice.start * 16, slice.count * 16, chunkKey, `${this.name}.instanceMatrix`, 16,
      () => { slice.clearUploaded = true; },
      slice.category,
      true,
    );
    let uploadBytes = slice.count * 16 * 4;

    if (this.isWindow && this.fadeAttr) {
      (this.fadeAttr.array as Float32Array).fill(1.0, slice.start, slice.start + slice.count);
      uploads.enqueue(this.fadeAttr, slice.start, slice.count, chunkKey, `${this.name}.aChunkFade`, 1, undefined, slice.category, true);
      uploadBytes += slice.count * 4;
    }

    for (let i = 0; i < slice.propUids.length; i++) {
      const uid = slice.propUids[i];
      const refs = propSlotMap.get(uid);
      if (!refs) continue;
      for (let j = refs.length - 1; j >= 0; j--) {
        if (refs[j].mesh === this.mesh && refs[j].index >= slice.start && refs[j].index < slice.start + slice.count) {
          refs.splice(j, 1);
        }
      }
      if (refs.length === 0) propSlotMap.delete(uid);
    }

    this.retiredSlices.push(slice);
    return uploadBytes;
  }

  finalizeRetiredSlots(): boolean {
    if (this.retiredSlices.length === 0) return false;
    const matrixRanges = this.mesh.instanceMatrix.updateRanges;
    const fadeRanges = this.isWindow && this.fadeAttr ? this.fadeAttr.updateRanges : null;
    let releasedAny = false;
    for (let i = this.retiredSlices.length - 1; i >= 0; i--) {
      const slice = this.retiredSlices[i];
      if (!slice.clearUploaded) continue;
      if (hasOverlappingUpdateRange(matrixRanges, slice.start * 16, slice.count * 16)) continue;
      if (fadeRanges && hasOverlappingUpdateRange(fadeRanges, slice.start, slice.count)) continue;
      this.slotPool.release(slice.allocationKey);
      this.retiredSlices.splice(i, 1);
      releasedAny = true;
    }
    if (releasedAny) {
      this.mesh.count = this.slotPool.highWaterMark;
      if (this.activeAllocations.size === 0 && this.mesh.count === 0) {
        this.mesh.visible = false;
      }
    }
    return releasedAny;
  }

  getQuarantinedSliceCount(): number {
    return this.retiredSlices.length;
  }

  getBufferCapacityBytes(): number {
    let bytes = this.mesh.instanceMatrix.array.byteLength + this.slotAttr.array.byteLength;
    if (this.mesh.instanceColor) bytes += this.mesh.instanceColor.array.byteLength;
    if (this.isWindow) {
      bytes += (this.blindAttr?.array.byteLength ?? 0) +
        (this.lightAttr?.array.byteLength ?? 0) +
        (this.seedAttr?.array.byteLength ?? 0) +
        (this.roomAttr?.array.byteLength ?? 0) +
        (this.fadeAttr?.array.byteLength ?? 0);
    }
    return bytes;
  }

  getReallocationCount(): number {
    return this.reallocationCount;
  }

  getAllocatorAudit(): {
    kind: 'instanced';
    slots: ReturnType<ChunkSlotPool['getStats']>;
    activeAllocations: number;
    retiredSlices: number;
    retiredInstances: number;
  } {
    return {
      kind: 'instanced',
      slots: this.slotPool.getStats(),
      activeAllocations: this.activeAllocations.size,
      retiredSlices: this.retiredSlices.length,
      retiredInstances: this.retiredSlices.reduce((sum, slice) => sum + slice.count, 0),
    };
  }

  get hasRetiredSlots(): boolean {
    return this.retiredSlices.length > 0;
  }

  hasRetiredSlotsForKey(key: string): boolean {
    // Reclamation is pool-wide, but visibility only needs to wait until this
    // chunk's clear reached the GPU. A different chunk's quarantined slice can
    // delay allocator reuse without making this chunk's old data visible.
    return this.retiredSlices.some((slice) => slice.chunkKey === key && !slice.clearUploaded);
  }

  dispose(): void {
    if (this.ownsGeometry) this.geometry.dispose();
    this.mesh.dispose();
  }
}

interface MergedItem {
  baseGeometry: THREE.BufferGeometry;
  worldMatrix: THREE.Matrix4;
  color: THREE.Color | null;
}

export const CITY_MERGED_VERTEX_STRIDE_BYTES = 28;
export const CITY_MERGED_VERTEX_LAYOUT = Object.freeze({
  positionBytes: 12,
  normalBytes: 4,
  uvBytes: 4,
  colorBytes: 4,
  chunkSlotBytes: 4,
});

const NORMAL_STRIDE = 4;
const COLOR_STRIDE = 4;
const HALF_FLOAT_TEMP = new Float32Array(1);
const HALF_FLOAT_BITS = new Uint32Array(HALF_FLOAT_TEMP.buffer);

export function encodeHalfFloat(value: number): number {
  HALF_FLOAT_TEMP[0] = Number.isFinite(value) ? value : 0;
  const bits = HALF_FLOAT_BITS[0];
  const sign = (bits >>> 16) & 0x8000;
  let exponent = ((bits >>> 23) & 0xff) - 127 + 15;
  let mantissa = bits & 0x7fffff;
  if (exponent <= 0) {
    if (exponent < -10) return sign;
    mantissa = (mantissa | 0x800000) >>> (1 - exponent);
    return sign | ((mantissa + 0x1000) >>> 13);
  }
  if (exponent >= 31) return sign | 0x7bff;
  mantissa += 0x1000;
  if (mantissa & 0x800000) {
    mantissa = 0;
    exponent += 1;
    if (exponent >= 31) return sign | 0x7bff;
  }
  return sign | (exponent << 10) | (mantissa >>> 13);
}

export function decodeHalfFloat(value: number): number {
  const sign = (value & 0x8000) ? -1 : 1;
  const exponent = (value >>> 10) & 0x1f;
  const mantissa = value & 0x3ff;
  if (exponent === 0) return sign * Math.pow(2, -14) * (mantissa / 1024);
  if (exponent === 31) return mantissa === 0 ? sign * Infinity : NaN;
  return sign * Math.pow(2, exponent - 15) * (1 + mantissa / 1024);
}

export function encodeSNorm8(value: number): number {
  return Math.max(-127, Math.min(127, Math.round((Number.isFinite(value) ? value : 0) * 127)));
}

export function encodeUNorm8(value: number): number {
  return Math.max(0, Math.min(255, Math.round((Number.isFinite(value) ? value : 0) * 255)));
}

class MergedPool implements PoolEntryBase {
  readonly key: string;
  readonly name: string;
  readonly material: THREE.Material;
  readonly castShadow: boolean;
  readonly receiveShadow: boolean;
  readonly geometry: THREE.BufferGeometry;
  mesh: THREE.InstancedMesh;
  private vCapacity: number;
  private iCapacity: number;
  private reallocationCount = 0;
  private vertexPool: ChunkSlotPool;
  private indexPool: ChunkSlotPool;
  private positionAttr: THREE.BufferAttribute;
  private normalBuffer: THREE.InterleavedBuffer;
  private uvAttr: THREE.BufferAttribute;
  private colorBuffer: THREE.InterleavedBuffer;
  private chunkSlotAttr: THREE.BufferAttribute;
  private indexAttr: THREE.BufferAttribute;
  private allocationSerial = 0;
  private readonly retiredSlices: MergedSlice[] = [];
  private readonly activeAllocations = new Set<string>();
  private readonly activeIndexRanges = new Map<string, { start: number; count: number; chunkKey: string; frustumVisible: boolean }>();
  private groupedDrawing = false;
  private groupedVisibilitySignature = '';

  constructor(
    key: string,
    name: string,
    material: THREE.Material,
    castShadow: boolean,
    receiveShadow: boolean,
    initialVerts: number,
    initialIndices: number,
    uploads: DirtyUploadQueue,
  ) {
    this.key = key;
    this.name = name;
    this.material = material;
    this.castShadow = castShadow;
    this.receiveShadow = receiveShadow;
    this.vCapacity = Math.max(1024, initialVerts);
    this.iCapacity = Math.max(1536, initialIndices);
    this.vertexPool = new ChunkSlotPool(this.vCapacity);
    this.indexPool = new ChunkSlotPool(this.iCapacity);

    this.positionAttr = new THREE.BufferAttribute(new Float32Array(this.vCapacity * 3), 3).setUsage(THREE.DynamicDrawUsage);
    this.normalBuffer = new THREE.InterleavedBuffer(new Int8Array(this.vCapacity * NORMAL_STRIDE), NORMAL_STRIDE).setUsage(THREE.DynamicDrawUsage);
    this.uvAttr = new THREE.Float16BufferAttribute(new Uint16Array(this.vCapacity * 2), 2).setUsage(THREE.DynamicDrawUsage);
    this.colorBuffer = new THREE.InterleavedBuffer(new Uint8Array(this.vCapacity * COLOR_STRIDE), COLOR_STRIDE).setUsage(THREE.DynamicDrawUsage);
    this.chunkSlotAttr = new THREE.BufferAttribute(new Float32Array(this.vCapacity), 1).setUsage(THREE.DynamicDrawUsage);
    this.indexAttr = new THREE.BufferAttribute(new Uint32Array(this.iCapacity), 1).setUsage(THREE.DynamicDrawUsage);
    this.requireVertexBeforeIndex(uploads);

    this.geometry = new THREE.BufferGeometry();
    this.geometry.setIndex(this.indexAttr);
    this.geometry.setAttribute('position', this.positionAttr);
    this.geometry.setAttribute('normal', new THREE.InterleavedBufferAttribute(this.normalBuffer, 3, 0, true));
    this.geometry.setAttribute('uv', this.uvAttr);
    this.geometry.setAttribute('color', new THREE.InterleavedBufferAttribute(this.colorBuffer, 3, 0, true));
    this.geometry.setAttribute('aChunkSlot', this.chunkSlotAttr);
    this.geometry.setDrawRange(0, 0);

    // 1-instance InstancedMesh with identity matrix shares USE_INSTANCING shader variants (0 extra programs).
    this.mesh = new THREE.InstancedMesh(this.geometry, this.material, 1);
    this.mesh.setMatrixAt(0, IDENTITY_MATRIX);
    this.mesh.instanceMatrix.needsUpdate = true;
    this.mesh.name = name;
    this.mesh.visible = false;
    this.mesh.castShadow = castShadow;
    this.mesh.receiveShadow = receiveShadow;
    if (castShadow) {
      this.mesh.customDepthMaterial = getChunkVisibilityDepthMaterial();
    }
    this.mesh.renderOrder = RENDER_ORDER.CITY_OPAQUE;
    this.mesh.matrixAutoUpdate = false;
    this.mesh.updateMatrix();
    // Merged pool bounds are not refreshed per chunk-slot mutation.
    this.mesh.frustumCulled = false;
    this.mesh.boundingSphere = new THREE.Sphere(new THREE.Vector3(0, 50, 0), 800);
    this.mesh.userData.isMergedBatch = true;
    this.mesh.userData.isPooledBatch = true;
  }

  private requireVertexBeforeIndex(uploads: DirtyUploadQueue): void {
    uploads.requireBefore(this.indexAttr, this.positionAttr);
    uploads.requireBefore(this.indexAttr, this.normalBuffer);
    uploads.requireBefore(this.indexAttr, this.uvAttr);
    uploads.requireBefore(this.indexAttr, this.colorBuffer);
    uploads.requireBefore(this.indexAttr, this.chunkSlotAttr);
  }

  private getActiveIndexGroups(visibleOnly = false): Array<{ start: number; count: number }> {
    const ranges: Array<{ start: number; count: number }> = [];
    for (const range of this.activeIndexRanges.values()) {
      if (!visibleOnly || this.castShadow || range.frustumVisible) ranges.push(range);
    }
    ranges.sort((a, b) => a.start - b.start);
    const groups: Array<{ start: number; count: number }> = [];
    let start = -1;
    let end = -1;
    for (const range of ranges) {
      if (start < 0) {
        start = range.start;
        end = range.start + range.count;
      } else if (range.start <= end) {
        end = Math.max(end, range.start + range.count);
      } else {
        groups.push({ start, count: end - start });
        start = range.start;
        end = range.start + range.count;
      }
    }
    if (start >= 0) groups.push({ start, count: end - start });
    return groups;
  }

  getFrustumGroupCandidate(): {
    trianglesSaved: number;
    groups: Array<{ start: number; count: number }>;
    splits: Array<{ beforeStart: number; trianglesSaved: number }>;
  } | null {
    const groups = this.getActiveIndexGroups(!this.castShadow);
    if (groups.length === 0) return null;
    const first = groups[0];
    const last = groups[groups.length - 1];
    const spanCount = last.start + last.count - first.start;
    // Shadow-casting pools MUST remain on a single contiguous active range
    // [first.start, last.start + last.count) with zero main-camera frustum or
    // hole-based splits so behind-camera casters stay intact in the shadow pass.
    if (this.castShadow) {
      const trianglesSaved = Math.floor((this.indexPool.highWaterMark - spanCount) / 3);
      if (trianglesSaved === 0) return null;
      return {
        trianglesSaved,
        groups: [{ start: first.start, count: spanCount }],
        splits: [],
      };
    }
    // One draw group is free: it excludes unused leading/trailing pool ranges.
    // Each extra group can additionally omit one interior gap between visible
    // spans. The caller budgets those gaps globally by saved triangles per call.
    let trianglesSaved = Math.floor((this.indexPool.highWaterMark - spanCount) / 3);
    const splits: Array<{ beforeStart: number; trianglesSaved: number }> = [];
    for (let i = 0; i + 1 < groups.length; i++) {
      const gapStart = groups[i].start + groups[i].count;
      const gapTriangles = Math.floor((groups[i + 1].start - gapStart) / 3);
      trianglesSaved += gapTriangles;
      if (gapTriangles > 0) splits.push({ beforeStart: groups[i + 1].start, trianglesSaved: gapTriangles });
    }
    if (trianglesSaved === 0) return null;
    return { trianglesSaved, groups, splits };
  }

  setFrustumVisibleChunks(visibleChunks: ReadonlySet<string>): boolean {
    let changed = false;
    for (const range of this.activeIndexRanges.values()) {
      const visible = visibleChunks.has(range.chunkKey);
      if (range.frustumVisible !== visible) {
        range.frustumVisible = visible;
        changed = true;
      }
    }
    return changed;
  }

  setGroupedDrawing(
    enabled: boolean,
    splitBeforeStarts: ReadonlySet<number>,
    activeGroups: readonly { start: number; count: number }[] = [],
  ): void {
    if (!enabled) {
      if (!this.groupedDrawing) return;
      this.groupedDrawing = false;
      this.groupedVisibilitySignature = '';
      this.geometry.clearGroups();
      this.mesh.material = this.material;
      return;
    }
    if (activeGroups.length === 0) {
      this.groupedDrawing = false;
      this.groupedVisibilitySignature = '';
      this.geometry.clearGroups();
      this.mesh.material = this.material;
      return;
    }
    const drawGroups: Array<{ start: number; count: number }> = [];
    let runStart = activeGroups[0].start;
    let runEnd = runStart + activeGroups[0].count;
    for (let i = 1; i < activeGroups.length; i++) {
      const group = activeGroups[i];
      if (splitBeforeStarts.has(group.start)) {
        drawGroups.push({ start: runStart, count: runEnd - runStart });
        runStart = group.start;
      }
      runEnd = group.start + group.count;
    }
    drawGroups.push({ start: runStart, count: runEnd - runStart });
    let signature = '';
    for (const group of drawGroups) signature += `${group.start}:${group.count};`;
    if (this.groupedDrawing && signature === this.groupedVisibilitySignature) return;
    this.groupedDrawing = true;
    this.groupedVisibilitySignature = signature;
    this.geometry.clearGroups();
    for (const group of drawGroups) this.geometry.addGroup(group.start, group.count, 0);
    // Three.js only consumes BufferGeometry.groups when material is an array.
    // A one-element array preserves this program but lets it omit zeroed holes.
    this.mesh.material = [this.material];
  }

  getDrawGroupAudit(): { grouped: boolean; candidateGroupCount: number; candidateSavedTriangles: number } {
    const candidate = this.getFrustumGroupCandidate();
    return {
      grouped: this.groupedDrawing,
      candidateGroupCount: candidate?.groups.length ?? 0,
      candidateSavedTriangles: candidate?.trianglesSaved ?? 0,
    };
  }

  private growBuffers(newVCap: number, newICap: number, uploads: DirtyUploadQueue): void {
    console.warn(`[CityBatchPool] MergedPool GROW ${this.name} V:${this.vCapacity}->${newVCap} I:${this.iCapacity}->${newICap}`);
    if (newVCap > this.vCapacity) {
      for (const attr of [this.positionAttr, this.normalBuffer, this.uvAttr, this.colorBuffer, this.chunkSlotAttr]) uploads.removeBuffer(attr);
      const position = new Float32Array(newVCap * 3); position.set(this.positionAttr.array as Float32Array);
      const normal = new Int8Array(newVCap * NORMAL_STRIDE); normal.set(this.normalBuffer.array as Int8Array);
      const uv = new Uint16Array(newVCap * 2); uv.set(this.uvAttr.array as Uint16Array);
      const color = new Uint8Array(newVCap * COLOR_STRIDE); color.set(this.colorBuffer.array as Uint8Array);
      const chunkSlot = new Float32Array(newVCap); chunkSlot.set(this.chunkSlotAttr.array as Float32Array);
      this.positionAttr = new THREE.BufferAttribute(position, 3).setUsage(THREE.DynamicDrawUsage);
      this.normalBuffer = new THREE.InterleavedBuffer(normal, NORMAL_STRIDE).setUsage(THREE.DynamicDrawUsage);
      this.uvAttr = new THREE.Float16BufferAttribute(uv, 2).setUsage(THREE.DynamicDrawUsage);
      this.colorBuffer = new THREE.InterleavedBuffer(color, COLOR_STRIDE).setUsage(THREE.DynamicDrawUsage);
      this.chunkSlotAttr = new THREE.BufferAttribute(chunkSlot, 1).setUsage(THREE.DynamicDrawUsage);
      this.positionAttr.needsUpdate = true;
      this.normalBuffer.needsUpdate = true;
      this.uvAttr.needsUpdate = true;
      this.colorBuffer.needsUpdate = true;
      this.chunkSlotAttr.needsUpdate = true;
      this.geometry.setAttribute('position', this.positionAttr);
      this.geometry.setAttribute('normal', new THREE.InterleavedBufferAttribute(this.normalBuffer, 3, 0, true));
      this.geometry.setAttribute('uv', this.uvAttr);
      this.geometry.setAttribute('color', new THREE.InterleavedBufferAttribute(this.colorBuffer, 3, 0, true));
      this.geometry.setAttribute('aChunkSlot', this.chunkSlotAttr);
      this.vCapacity = newVCap;
      this.vertexPool = this.vertexPool.cloneWithCapacity(newVCap);
    }
    if (newICap > this.iCapacity) {
      uploads.removeBuffer(this.indexAttr);
      const nextArr = new Uint32Array(newICap);
      nextArr.set(this.indexAttr.array as Uint32Array);
      this.indexAttr = new THREE.BufferAttribute(nextArr, 1).setUsage(THREE.DynamicDrawUsage);
      this.indexAttr.needsUpdate = true;
      this.geometry.setIndex(this.indexAttr);
      this.iCapacity = newICap;
      this.indexPool = this.indexPool.cloneWithCapacity(newICap);
    }
    this.reallocationCount += 1;
    this.requireVertexBeforeIndex(uploads);
  }

  writeSlice(
    chunkKey: string,
    category: SliceCategory,
    items: MergedItem[],
    slotId: number,
    uploads: DirtyUploadQueue,
  ): { slice: MergedSlice; uploadBytes: number } {
    let totalV = 0;
    let totalI = 0;
    for (const it of items) {
      const g = it.baseGeometry;
      const v = g.attributes.position.count;
      totalV += v;
      totalI += g.index ? g.index.count : v;
    }

    const allocationKey = `${chunkKey}#${this.allocationSerial++}`;
    let vRange = this.vertexPool.allocate(allocationKey, totalV);
    let iRange = this.indexPool.allocate(allocationKey, totalI);
    if (!vRange || !iRange) {
      if (vRange) this.vertexPool.release(allocationKey);
      if (iRange) this.indexPool.release(allocationKey);
      const nextVCap = !vRange ? Math.max(this.vCapacity * 2, this.vertexPool.highWaterMark + totalV + 1024) : this.vCapacity;
      const nextICap = !iRange ? Math.max(this.iCapacity * 2, this.indexPool.highWaterMark + totalI + 2048) : this.iCapacity;
      this.growBuffers(nextVCap, nextICap, uploads);
      vRange = this.vertexPool.allocate(allocationKey, totalV)!;
      iRange = this.indexPool.allocate(allocationKey, totalI)!;
    }

    const posArr = this.positionAttr.array as Float32Array;
    const normArr = this.normalBuffer.array as Int8Array;
    const uvArr = this.uvAttr.array as Uint16Array;
    const colorArr = this.colorBuffer.array as Uint8Array;
    const slotArr = this.chunkSlotAttr.array as Float32Array;
    const idxArr = this.indexAttr.array as Uint32Array;

    let vOffset = vRange.start;
    let iOffset = iRange.start;
    this.activeAllocations.add(allocationKey);
    this.activeIndexRanges.set(allocationKey, { start: iRange.start, count: totalI, chunkKey, frustumVisible: true });
    this.mesh.visible = true;

    for (const it of items) {
      const g = it.baseGeometry;
      const srcPos = g.attributes.position;
      const srcNorm = g.attributes.normal;
      const srcUv = g.attributes.uv;
      const srcCol = g.attributes.color;
      const srcIdx = g.index;
      const vCount = srcPos.count;
      const iCount = srcIdx ? srcIdx.count : vCount;
      TMP_NORMAL_MAT.getNormalMatrix(it.worldMatrix);
      const ir = it.color ? it.color.r : 1.0;
      const ig = it.color ? it.color.g : 1.0;
      const ib = it.color ? it.color.b : 1.0;

      for (let i = 0; i < vCount; i++) {
        TMP_VEC.fromBufferAttribute(srcPos, i).applyMatrix4(it.worldMatrix);
        const p = (vOffset + i) * 3;
        posArr[p] = TMP_VEC.x;
        posArr[p + 1] = TMP_VEC.y;
        posArr[p + 2] = TMP_VEC.z;
        const n = (vOffset + i) * NORMAL_STRIDE;
        if (srcNorm) {
          TMP_NORM.fromBufferAttribute(srcNorm, i).applyMatrix3(TMP_NORMAL_MAT).normalize();
          normArr[n] = encodeSNorm8(TMP_NORM.x);
          normArr[n + 1] = encodeSNorm8(TMP_NORM.y);
          normArr[n + 2] = encodeSNorm8(TMP_NORM.z);
        } else {
          normArr[n] = 0;
          normArr[n + 1] = 127;
          normArr[n + 2] = 0;
        }
        normArr[n + 3] = 0;
        const uv = (vOffset + i) * 2;
        if (srcUv) {
          uvArr[uv] = encodeHalfFloat(srcUv.getX(i));
          uvArr[uv + 1] = encodeHalfFloat(srcUv.getY(i));
        } else {
          uvArr[uv] = 0;
          uvArr[uv + 1] = 0;
        }
        const c = (vOffset + i) * COLOR_STRIDE;
        if (srcCol) {
          colorArr[c] = encodeUNorm8(srcCol.getX(i) * ir);
          colorArr[c + 1] = encodeUNorm8(srcCol.getY(i) * ig);
          colorArr[c + 2] = encodeUNorm8(srcCol.getZ(i) * ib);
        } else {
          colorArr[c] = encodeUNorm8(ir);
          colorArr[c + 1] = encodeUNorm8(ig);
          colorArr[c + 2] = encodeUNorm8(ib);
        }
        colorArr[c + 3] = 255;
        slotArr[vOffset + i] = slotId;
      }

      if (srcIdx) {
        for (let i = 0; i < iCount; i++) {
          idxArr[iOffset + i] = srcIdx.getX(i) + vOffset;
        }
      } else {
        for (let i = 0; i < iCount; i++) {
          idxArr[iOffset + i] = vOffset + i;
        }
      }
      vOffset += vCount;
      iOffset += iCount;
    }

    uploads.enqueue(this.positionAttr, vRange.start * 3, totalV * 3, chunkKey, `${this.name}.position`, 3, undefined, category);
    uploads.enqueue(this.normalBuffer, vRange.start * NORMAL_STRIDE, totalV * NORMAL_STRIDE, chunkKey, `${this.name}.normal`, NORMAL_STRIDE, undefined, category);
    uploads.enqueue(this.uvAttr, vRange.start * 2, totalV * 2, chunkKey, `${this.name}.uvHalf`, 2, undefined, category);
    uploads.enqueue(this.colorBuffer, vRange.start * COLOR_STRIDE, totalV * COLOR_STRIDE, chunkKey, `${this.name}.colorUnorm8`, COLOR_STRIDE, undefined, category);
    uploads.enqueue(this.chunkSlotAttr, vRange.start, totalV, chunkKey, `${this.name}.chunkSlot`, 1, undefined, category);
    uploads.enqueue(this.indexAttr, iRange.start, totalI, chunkKey, `${this.name}.index`, 3, undefined, category);
    this.geometry.setDrawRange(0, this.indexPool.highWaterMark);

    const uploadBytes = totalV * CITY_MERGED_VERTEX_STRIDE_BYTES + totalI * 4;
    return {
      slice: {
        kind: 'merged',
        category,
        pool: this,
        allocationKey,
        chunkKey,
        clearUploaded: false,
        vStart: vRange.start,
        vCount: totalV,
        iStart: iRange.start,
        iCount: totalI,
        payloadBytes: uploadBytes,
      },
      uploadBytes,
    };
  }

  releaseSlice(chunkKey: string, slice: MergedSlice, uploads: DirtyUploadQueue): number {
    if (this.activeAllocations.delete(slice.allocationKey) && this.activeAllocations.size === 0) {
      this.mesh.visible = false;
    }
    this.activeIndexRanges.delete(slice.allocationKey);
    (this.indexAttr.array as Uint32Array).fill(0, slice.iStart, slice.iStart + slice.iCount);
    uploads.enqueue(
      this.indexAttr, slice.iStart, slice.iCount, chunkKey, `${this.name}.index`, 3,
      () => { slice.clearUploaded = true; },
      slice.category,
      true,
    );
    // Keep storage quarantined until the zeroed index update was consumed by a
    // render. Reusing these ranges while old GPU indices still reference them
    // can connect a new building to stale vertices across the street.
    this.retiredSlices.push(slice);
    return slice.iCount * 4;
  }

  finalizeRetiredSlots(): boolean {
    if (this.retiredSlices.length === 0) return false;
    const indexRanges = this.indexAttr.updateRanges;
    let releasedAny = false;
    for (let i = this.retiredSlices.length - 1; i >= 0; i--) {
      const slice = this.retiredSlices[i];
      if (!slice.clearUploaded) continue;
      if (hasOverlappingUpdateRange(indexRanges, slice.iStart, slice.iCount)) continue;
      this.vertexPool.release(slice.allocationKey);
      this.indexPool.release(slice.allocationKey);
      this.retiredSlices.splice(i, 1);
      releasedAny = true;
    }
    if (releasedAny) {
      this.geometry.setDrawRange(0, this.indexPool.highWaterMark);
      if (this.activeAllocations.size === 0 && this.indexPool.highWaterMark === 0) {
        this.mesh.visible = false;
      }
    }
    return releasedAny;
  }

  getQuarantinedSliceCount(): number {
    return this.retiredSlices.length;
  }

  getBufferCapacityBytes(): number {
    return this.positionAttr.array.byteLength +
      this.normalBuffer.array.byteLength +
      this.uvAttr.array.byteLength +
      this.colorBuffer.array.byteLength +
      this.chunkSlotAttr.array.byteLength +
      this.indexAttr.array.byteLength;
  }

  getReallocationCount(): number {
    return this.reallocationCount;
  }

  getAllocatorAudit(): {
    kind: 'merged';
    vertices: ReturnType<ChunkSlotPool['getStats']>;
    indices: ReturnType<ChunkSlotPool['getStats']>;
    activeAllocations: number;
    retiredSlices: number;
    retiredVertexCount: number;
    retiredIndexCount: number;
  } {
    return {
      kind: 'merged',
      vertices: this.vertexPool.getStats(),
      indices: this.indexPool.getStats(),
      activeAllocations: this.activeAllocations.size,
      retiredSlices: this.retiredSlices.length,
      retiredVertexCount: this.retiredSlices.reduce((sum, slice) => sum + slice.vCount, 0),
      retiredIndexCount: this.retiredSlices.reduce((sum, slice) => sum + slice.iCount, 0),
    };
  }

  get hasRetiredSlots(): boolean {
    return this.retiredSlices.length > 0;
  }

  hasRetiredSlotsForKey(key: string): boolean {
    // A completed degenerate-index upload makes this slice safe to show again;
    // keep the slot quarantined for allocation until pool-wide finalization.
    return this.retiredSlices.some((slice) => slice.chunkKey === key && !slice.clearUploaded);
  }

  dispose(): void {
    this.geometry.dispose();
    this.mesh.dispose();
  }
}

/**
 * Persistent per-material pooled city batcher.
 *
 * Unlike `buildGlobalInstancedBatches`, unchanged chunks NEVER move, re-bake, or re-upload.
 * Entering chunks allocate a contiguous slice from `ChunkSlotPool` and upload only that chunk's
 * dirty range via `addUpdateRange`. Exiting chunks zero their slice's scale (instanced) or
 * indices (merged degenerate triangles) and return the slice to the free list.
 */
export class CityBatchPool {
  readonly group = new THREE.Group();
  private readonly instancedPools = new Map<string, InstancedPool>();
  private readonly mergedPools = new Map<string, MergedPool>();
  private readonly chunkSlices = new Map<string, ChunkSlice[]>();
  private readonly chunkTiers = new Map<string, number>();
  private readonly uploads = new DirtyUploadQueue();
  private readonly maxMergedGroupExtraCalls = 20;

  /** Apply a strict draw-group overhead budget to merged pools' active camera-visible index ranges. */
  private applyFrustumGroupBudget(): void {
    const plans = [...this.mergedPools.values()].map((pool) => ({
      pool,
      candidate: pool.getFrustumGroupCandidate(),
      selectedSplits: new Set<number>(),
    }));
    const splitCandidates = plans.flatMap((plan) => (plan.candidate?.splits ?? []).map((split) => ({
      plan,
      ...split,
    })));
    splitCandidates.sort((a, b) => b.trianglesSaved - a.trianglesSaved || a.beforeStart - b.beforeStart);
    let remainingCalls = this.maxMergedGroupExtraCalls;
    for (const split of splitCandidates) {
      if (remainingCalls <= 0) break;
      split.plan.selectedSplits.add(split.beforeStart);
      remainingCalls -= 1;
    }
    for (const plan of plans) {
      plan.pool.setGroupedDrawing(plan.candidate !== null, plan.selectedSplits, plan.candidate?.groups ?? []);
    }
  }

  /** Update draw-range membership only when the camera-visible chunk set changes. */
  setFrustumVisibleChunks(visibleChunks: ReadonlySet<string>): void {
    let changed = false;
    for (const pool of this.mergedPools.values()) changed = pool.setFrustumVisibleChunks(visibleChunks) || changed;
    if (changed) this.applyFrustumGroupBudget();
  }

  constructor() {
    this.group.name = 'city-global-batches';
    this.group.matrixAutoUpdate = false;
    this.group.updateMatrix();
  }

  hasChunk(key: string): boolean {
    return this.chunkTiers.has(key);
  }

  getChunkTier(key: string): number | undefined {
    return this.chunkTiers.get(key);
  }

  /**
   * Inserts a chunk into persistent pools, or on a tier change updates ONLY the slice categories
   * that toggled (never erasing/re-uploading unchanged permanent walls, trims, crowns, or windows).
   * Returns estimated GPU bytes queued for upload (0 if unchanged).
   */
  setChunk(
    chunkKey: string,
    cell: THREE.Group,
    tierMask: number,
    fadeVal: number,
    displacedProps: ReadonlyMap<string, THREE.Matrix4>,
    propSlotMap: Map<string, PropSlotRef[]>,
    chunkFadeBuffers: Map<string, ChunkFadeBufferRange[]>,
    slotId = 0,
  ): number {
    const oldTier = this.chunkTiers.get(chunkKey);
    if (oldTier === tierMask) return 0;

    let uploadBytes = 0;
    const isFresh = oldTier === undefined;
    const removedMask = isFresh ? 0 : oldTier & ~tierMask;
    const addedMask = isFresh ? tierMask : tierMask & ~oldTier;

    let slices = this.chunkSlices.get(chunkKey);
    if (!slices) {
      slices = [];
      this.chunkSlices.set(chunkKey, slices);
    }

    // Release ONLY categories that turned off. Permanent shell/windows (category === 0) stay untouched.
    if (removedMask !== 0) {
      for (let i = slices.length - 1; i >= 0; i--) {
        const s = slices[i];
        if (s.category !== 0 && (removedMask & s.category) !== 0) {
          if (s.kind === 'instanced') {
            uploadBytes += s.pool.releaseSlice(chunkKey, s, propSlotMap, this.uploads);
          } else {
            uploadBytes += s.pool.releaseSlice(chunkKey, s, this.uploads);
          }
          slices.splice(i, 1);
        }
      }
    }

    if (!isFresh && addedMask === 0) {
      this.chunkTiers.set(chunkKey, tierMask);
      return uploadBytes;
    }

    cell.updateMatrixWorld(true);
    const mergedByKey = new Map<string, { name: string; category: SliceCategory; mat: THREE.Material; castShadow: boolean; receiveShadow: boolean; items: MergedItem[] }>();
    const instByKey = new Map<string, { name: string; category: SliceCategory; mat: THREE.Material; castShadow: boolean; receiveShadow: boolean; isWindow: boolean; isDynamic: boolean; src: InstancedSource }>();

    cell.traverse((obj) => {
      if (!(obj instanceof THREE.Mesh)) return;
      if (Array.isArray(obj.material)) return;

      const geom = obj.geometry;
      let mat: THREE.Material = obj.material;
      const name = obj.name || 'batched-mesh';
      const category = classifyCityPoolCategory(name);

      // On fresh mount, emit category 0 + all active tier categories.
      // On tier change, emit ONLY categories in `addedMask` (zero blinking of existing geometry!).
      if (category === 0) {
        if (!isFresh) return;
      } else if ((addedMask & category) === 0) {
        return;
      }

      if (category !== 0) {
        const detailFadeColor = obj.userData.distanceFadeColor instanceof THREE.Color
          ? obj.userData.distanceFadeColor
          : undefined;
        mat = ensureDistanceFadeMaterial(mat, detailFadeColor);
      }

      const isWindow = name.startsWith('interior-windows-');
      const isDynamic = DYNAMIC_PROP_NAMES.has(name);
      const opts = (mat.userData?.analyticNightOptions ?? {}) as {
        distanceShrink?: boolean;
        illuminatedCrown?: boolean;
        treeFoliage?: boolean;
        vertexMorph?: boolean;
      };
      const canStaticMerge =
        !isWindow &&
        !isDynamic &&
        !LIVE_TOGGLE_NAMES.has(name) &&
        !opts.distanceShrink &&
        !opts.illuminatedCrown &&
        !opts.treeFoliage &&
        !opts.vertexMorph;

      if (canStaticMerge) {
        const mKey = `${mat.uuid}:${obj.castShadow ? 1 : 0}:${obj.receiveShadow ? 1 : 0}:${category}`;
        let group = mergedByKey.get(mKey);
        if (!group) {
          group = { name, category, mat, castShadow: obj.castShadow, receiveShadow: obj.receiveShadow, items: [] };
          mergedByKey.set(mKey, group);
        }
        if (obj instanceof THREE.InstancedMesh) {
          for (let i = 0; i < obj.count; i++) {
            obj.getMatrixAt(i, TMP_INST_MAT);
            TMP_WORLD_MAT.multiplyMatrices(obj.matrixWorld, TMP_INST_MAT);
            let c: THREE.Color | null = null;
            if (obj.instanceColor) {
              obj.getColorAt(i, TMP_COLOR);
              c = TMP_COLOR.clone();
            }
            group.items.push({ baseGeometry: geom, worldMatrix: TMP_WORLD_MAT.clone(), color: c });
          }
        } else {
          group.items.push({ baseGeometry: geom, worldMatrix: obj.matrixWorld.clone(), color: null });
        }
        return;
      }

      const iKey = isWindow
        ? `win:${name}:${mat.uuid}`
        : `std:${mat.uuid}:${geom.uuid}:${obj.castShadow ? 1 : 0}:${obj.receiveShadow ? 1 : 0}`;
      let entry = instByKey.get(iKey);
      if (!entry) {
        entry = {
          name,
          category,
          mat,
          castShadow: obj.castShadow,
          receiveShadow: obj.receiveShadow,
          isWindow,
          isDynamic,
          src: {
            baseGeometry: geom,
            matrices: [],
            colors: [],
            hasColors: false,
            propUids: [],
            blindHeights: [],
            lightStates: [],
            windowSeeds: [],
            roomKeys: [],
          },
        };
        instByKey.set(iKey, entry);
      }

      if (obj instanceof THREE.InstancedMesh) {
        const count = obj.count;
        const blindAttr = isWindow ? (geom.getAttribute('aBlindHeight') as THREE.InstancedBufferAttribute | undefined) : undefined;
        const lightAttr = isWindow ? (geom.getAttribute('aLightState') as THREE.InstancedBufferAttribute | undefined) : undefined;
        const seedAttr = isWindow ? (geom.getAttribute('aWindowSeed') as THREE.InstancedBufferAttribute | undefined) : undefined;
        const room = isWindow ? geom.getAttribute('aRoomKey') : undefined;
        const srcUids = isDynamic ? (obj.userData.propUids as string[] | undefined) : undefined;

        for (let i = 0; i < count; i++) {
          obj.getMatrixAt(i, TMP_INST_MAT);
          TMP_WORLD_MAT.multiplyMatrices(obj.matrixWorld, TMP_INST_MAT);
          entry.src.matrices.push(TMP_WORLD_MAT.clone());
          if (srcUids && srcUids[i]) entry.src.propUids.push(srcUids[i]);
          if (obj.instanceColor) {
            obj.getColorAt(i, TMP_COLOR);
            entry.src.colors.push(TMP_COLOR.clone());
            entry.src.hasColors = true;
          } else if (entry.src.hasColors) {
            entry.src.colors.push(new THREE.Color(0xffffff));
          }
          if (isWindow) {
            entry.src.blindHeights.push(blindAttr ? blindAttr.getX(i) : 0);
            entry.src.lightStates.push(lightAttr ? lightAttr.getX(i) : 0);
            entry.src.windowSeeds.push(seedAttr ? seedAttr.getX(i) : 0.3);
            entry.src.roomKeys.push(
              room?.getX(i) ?? -1,
              room?.getY(i) ?? 0,
              room?.getZ(i) ?? 0,
              room?.getW(i) ?? 0,
            );
          }
        }
      } else {
        entry.src.matrices.push(obj.matrixWorld.clone());
        if (entry.src.hasColors) entry.src.colors.push(new THREE.Color(0xffffff));
      }
    });

    for (const [mKey, group] of mergedByKey) {
      if (group.items.length === 0) continue;
      let pool = this.mergedPools.get(mKey);
      if (!pool) {
        let estV = 0;
        let estI = 0;
        for (const it of group.items) {
          const v = it.baseGeometry.attributes.position.count;
          estV += v;
          estI += it.baseGeometry.index ? it.baseGeometry.index.count : v;
        }
        // Size generously so pools never grow mid-drive (initial chunk may be a park/small lot).
        const isMajorShell =
          group.name === 'entrance-metal' ||
          group.name.includes('-trim') ||
          group.name.includes('-wall');
        const vFloor = isMajorShell ? 360_000 : 128_000;
        const iFloor = isMajorShell ? 540_000 : 196_000;
        pool = new MergedPool(
          mKey,
          group.name,
          group.mat,
          group.castShadow,
          group.receiveShadow,
          Math.max(vFloor, estV * 240),
          Math.max(iFloor, estI * 240),
          this.uploads,
        );
        this.mergedPools.set(mKey, pool);
        this.group.add(pool.mesh);
      }
      const res = pool.writeSlice(chunkKey, group.category, group.items, slotId, this.uploads);
      slices.push(res.slice);
      uploadBytes += res.uploadBytes;
    }

    for (const [iKey, entry] of instByKey) {
      const count = entry.src.matrices.length;
      if (count === 0) continue;
      let pool = this.instancedPools.get(iKey);
      if (!pool) {
        let floor = 1024;
        if (entry.isWindow) floor = entry.name.includes('storefront') ? 4096 : 32_768;
        else if (entry.name.startsWith('window-')) floor = 32_768;
        else if (entry.name.includes('ac-trim')) floor = 2048;
        const cap = Math.max(floor, count * 220);
        pool = new InstancedPool(
          iKey,
          entry.name,
          entry.src.baseGeometry,
          entry.mat,
          entry.castShadow,
          entry.receiveShadow,
          entry.isWindow,
          entry.isDynamic,
          entry.src.hasColors,
          cap,
        );
        this.instancedPools.set(iKey, pool);
        this.group.add(pool.mesh);
      }
      const res = pool.writeSlice(
        chunkKey,
        entry.category,
        entry.src,
        fadeVal,
        slotId,
        displacedProps,
        propSlotMap,
        chunkFadeBuffers,
        this.group,
        this.uploads,
      );
      slices.push(res.slice);
      uploadBytes += res.uploadBytes;
    }

    this.chunkTiers.set(chunkKey, tierMask);
    this.applyFrustumGroupBudget();
    return uploadBytes;
  }

  removeChunk(
    chunkKey: string,
    propSlotMap: Map<string, PropSlotRef[]>,
    chunkFadeBuffers: Map<string, ChunkFadeBufferRange[]>,
  ): number {
    const slices = this.chunkSlices.get(chunkKey);
    if (!slices) return 0;
    // Drop queued writes for this evicted owner before queueing its clear ranges.
    // If an adjacent range also belongs to a live chunk, cancelChunk preserves it.
    this.uploads.cancelChunk(chunkKey);
    let uploadBytes = 0;
    for (let i = 0; i < slices.length; i++) {
      const s = slices[i];
      if (s.kind === 'instanced') {
        uploadBytes += s.pool.releaseSlice(chunkKey, s, propSlotMap, this.uploads);
      } else {
        uploadBytes += s.pool.releaseSlice(chunkKey, s, this.uploads);
      }
    }
    this.chunkSlices.delete(chunkKey);
    this.chunkTiers.delete(chunkKey);
    chunkFadeBuffers.delete(chunkKey);
    this.applyFrustumGroupBudget();
    return uploadBytes;
  }

  /** Keeps pooled non-dynamic bounding spheres centered on the active city window. */
  updateBoundingSpheres(centerX: number, centerZ: number, radius = 800): void {
    for (const pool of this.instancedPools.values()) {
      if (pool.isDynamic || !pool.mesh.boundingSphere) continue;
      pool.mesh.boundingSphere.center.set(centerX, 50, centerZ);
      pool.mesh.boundingSphere.radius = radius;
    }
    for (const pool of this.mergedPools.values()) {
      if (!pool.mesh.boundingSphere) continue;
      pool.mesh.boundingSphere.center.set(centerX, 50, centerZ);
      pool.mesh.boundingSphere.radius = radius;
    }
  }

  applyVisibility(fn: (obj: THREE.Object3D) => void): void {
    for (const pool of this.instancedPools.values()) fn(pool.mesh);
    for (const pool of this.mergedPools.values()) fn(pool.mesh);
  }

  /** Flushes at most `maxCalls` queued GPU `bufferSubData` ranges this frame. */
  flushDirtyUploads(
    maxCalls: number,
    onChunkReady?: (chunkKey: string) => void,
    maxBytes = Number.POSITIVE_INFINITY,
  ): number {
    return this.uploads.flush(maxCalls, onChunkReady, maxBytes);
  }

  flushChunkUploads(chunkKey: string, onChunkReady?: (chunkKey: string) => void, maxBytes = Number.POSITIVE_INFINITY): number {
    return this.uploads.flushForChunk(chunkKey, onChunkReady, maxBytes);
  }

  /** Flushes priority retired-slice clear/reclamation uploads before speculative chunk loads. */
  flushReclamations(
    maxBytes = Number.POSITIVE_INFINITY,
    onChunkReady?: (chunkKey: string) => void,
  ): number {
    return this.uploads.flushReclamations(maxBytes, onChunkReady);
  }

  hasPendingUploads(): boolean {
    return this.uploads.hasPending();
  }

  getPendingUploadCount(): number {
    return this.uploads.getPendingCount();
  }

  getPendingUploadBytes(): number {
    return this.uploads.getPendingBytes();
  }

  getPendingReclamationCount(): number {
    return this.uploads.getPendingReclamationCount();
  }

  getPendingUploadChunkCount(): number {
    return this.uploads.getPendingChunkCount();
  }

  hasPendingUploadChunk(key: string): boolean {
    return this.uploads.getChunkStats(key).pending > 0;
  }

  getQuarantinedSliceCount(): number {
    let total = 0;
    for (const pool of this.instancedPools.values()) total += pool.getQuarantinedSliceCount();
    for (const pool of this.mergedPools.values()) total += pool.getQuarantinedSliceCount();
    return total;
  }

  /** Recycles quarantined slices only after their clear range was rendered. */
  finalizeRetiredSlots(): void {
    let changed = false;
    for (const pool of this.instancedPools.values()) changed = pool.finalizeRetiredSlots() || changed;
    for (const pool of this.mergedPools.values()) changed = pool.finalizeRetiredSlots() || changed;
    if (changed) this.applyFrustumGroupBudget();
  }

  /** Lightweight summary for Cruise-on-Rails soak telemetry. */
  getPoolHealthSnapshot(): {
    activeSlices: number;
    freeSlices: number;
    quarantinedSlices: number;
    highWaterTotal: number;
    bufferCapacityBytes: number;
    reallocationCount: number;
    pendingUploadBytes: number;
    pendingUploadItems: number;
  } {
    let activeSlices = 0;
    let freeSlices = 0;
    let quarantinedSlices = 0;
    let highWaterTotal = 0;
    let bufferCapacityBytes = 0;
    let reallocationCount = 0;
    for (const pool of this.instancedPools.values()) {
      const a = pool.getAllocatorAudit();
      activeSlices += a.activeAllocations;
      freeSlices += a.slots.freeRangeCount;
      quarantinedSlices += a.retiredSlices;
      highWaterTotal += a.slots.highWater;
      bufferCapacityBytes += pool.getBufferCapacityBytes();
      reallocationCount += pool.getReallocationCount();
    }
    for (const pool of this.mergedPools.values()) {
      const a = pool.getAllocatorAudit();
      activeSlices += a.activeAllocations;
      freeSlices += a.indices.freeRangeCount;
      quarantinedSlices += a.retiredSlices;
      highWaterTotal += a.indices.highWater;
      bufferCapacityBytes += pool.getBufferCapacityBytes();
      reallocationCount += pool.getReallocationCount();
    }
    return {
      activeSlices,
      freeSlices,
      quarantinedSlices,
      highWaterTotal,
      bufferCapacityBytes,
      reallocationCount,
      pendingUploadBytes: this.uploads.getPendingBytes(),
      pendingUploadItems: this.uploads.getPendingCount(),
    };
  }

  hasPendingRetiredSlots(): boolean {
    for (const pool of this.instancedPools.values()) if (pool.hasRetiredSlots) return true;
    for (const pool of this.mergedPools.values()) if (pool.hasRetiredSlots) return true;
    return false;
  }

  hasPendingRetiredSlotsForKey(key: string): boolean {
    for (const pool of this.instancedPools.values()) if (pool.hasRetiredSlotsForKey(key)) return true;
    for (const pool of this.mergedPools.values()) if (pool.hasRetiredSlotsForKey(key)) return true;
    return false;
  }

  setUploadDiagnosticsEnabled(enabled: boolean): void {
    this.uploads.setDiagnosticsEnabled(enabled);
  }

  takeUploadDiagnostics(): Array<{ buffer: string; bytes: number }> {
    return this.uploads.takeDiagnostics();
  }

  recordExternalUpload(label: string, bytes: number): void {
    this.uploads.recordExternalUpload(label, bytes);
  }

  getChunkPoolCount(chunkKey: string): number {
    const slices = this.chunkSlices.get(chunkKey);
    return slices ? slices.length : 0;
  }

  getChunkPayloadBytes(chunkKey: string): number {
    const slices = this.chunkSlices.get(chunkKey);
    if (!slices) return 0;
    let bytes = 0;
    for (const slice of slices) bytes += slice.payloadBytes;
    return bytes;
  }

  /** Read-only material/slice metadata for visual audit reports. */
  getChunkAuditSlices(chunkKey: string): Array<Record<string, unknown> & { material: THREE.Material }> {
    const slices = this.chunkSlices.get(chunkKey) ?? [];
    return slices.map((slice) => ({
      kind: slice.kind,
      category: slice.category,
      poolName: slice.pool.name,
      material: slice.pool.material,
      ...(slice.kind === 'instanced'
        ? {
            start: slice.start,
            count: slice.count,
            triangles: Math.floor((slice.pool.geometry.index?.count ?? slice.pool.geometry.getAttribute('position')?.count ?? 0) / 3) * slice.count,
          }
        : { vertexStart: slice.vStart, vertexCount: slice.vCount, triangles: slice.iCount / 3 }),
    }));
  }

  /** Read-only audit totals for currently allocated city pools (not source-only meshes). */
  getLivePoolAuditSummary(): Array<{
    poolKey: string;
    poolName: string;
    visible: boolean;
    category: number;
    chunks: number;
    instances: number;
    triangles: number;
    submittedTriangles: number;
    inactiveSubmittedTriangles: number;
    inactiveAllocatorFreeTriangles: number;
    quarantinedRetiredTriangles: number;
    unaccountedInactiveTriangles: number;
    drawRangeCount: number;
    drawGroupCount: number;
    groupedDrawing: boolean;
    candidateDrawGroupCount: number;
    candidateSavedTriangles: number;
    activeIndexCount: number;
    allocator: ReturnType<InstancedPool['getAllocatorAudit']> | ReturnType<MergedPool['getAllocatorAudit']>;
  }> {
    const totals = new Map<string, {
      poolKey: string;
      poolName: string;
      category: number;
      chunks: Set<string>;
      instances: number;
      triangles: number;
      drawRangeCount: number;
      activeIndexCount: number;
      mesh: THREE.InstancedMesh;
      pool: InstancedPool | MergedPool;
    }>();
    for (const [chunkKey, slices] of this.chunkSlices) {
      for (const slice of slices) {
        const total = totals.get(slice.pool.key) ?? {
          poolKey: slice.pool.key,
          poolName: slice.pool.name,
          category: slice.category,
          chunks: new Set<string>(),
          instances: 0,
          triangles: 0,
          drawRangeCount: 0,
          drawGroupCount: 0,
          activeIndexCount: 0,
          mesh: slice.pool.mesh,
          pool: slice.pool,
        };
        total.chunks.add(chunkKey);
        if (slice.kind === 'instanced') {
          total.instances += slice.count;
          total.triangles += Math.floor((slice.pool.geometry.index?.count ?? slice.pool.geometry.getAttribute('position')?.count ?? 0) / 3) * slice.count;
        } else {
          total.triangles += slice.iCount / 3;
          total.activeIndexCount += slice.iCount;
        }
        totals.set(slice.pool.key, total);
      }
    }
    const visibility = new Map<string, boolean>();
    for (const child of this.group.children) visibility.set(child.name, child.visible);
    return [...totals.entries()]
      .map(([, total]) => {
        const geom = total.mesh.geometry;
        const fullCount = geom.index?.count ?? geom.getAttribute('position')?.count ?? 0;
        const drawStart = Math.max(0, geom.drawRange.start || 0);
        const drawRangeCount = Number.isFinite(geom.drawRange.count)
          ? Math.max(0, Math.min(fullCount, drawStart + geom.drawRange.count) - drawStart)
          : Math.max(0, fullCount - drawStart);
        const groups = geom.groups;
        const submittedIndexCount = groups.length > 0
          ? groups.reduce((sum, group) => {
            const start = Math.max(drawStart, group.start);
            const end = Math.min(drawStart + drawRangeCount, group.start + group.count);
            return sum + Math.max(0, end - start);
          }, 0)
          : drawRangeCount;
        const submittedTriangles = Math.floor(submittedIndexCount / 3) * total.mesh.count;
        const allocator = total.pool.getAllocatorAudit();
        const groupAudit = total.pool instanceof MergedPool
          ? total.pool.getDrawGroupAudit()
          : { grouped: false, candidateGroupCount: 0, candidateSavedTriangles: 0 };
        const trianglesPerInstance = total.instances > 0 ? total.triangles / total.instances : 0;
        const inactiveAllocatorFreeTriangles = allocator.kind === 'merged'
          ? Math.floor(allocator.indices.freeWithinHighWater / 3)
          : allocator.slots.freeWithinHighWater * trianglesPerInstance;
        const quarantinedRetiredTriangles = allocator.kind === 'merged'
          ? Math.floor(allocator.retiredIndexCount / 3)
          : allocator.retiredInstances * trianglesPerInstance;
        const inactiveSubmittedTriangles = Math.max(0, submittedTriangles - total.triangles);
        return {
          poolKey: total.poolKey,
          poolName: total.poolName,
          visible: visibility.get(total.poolName) ?? false,
          category: total.category,
          chunks: total.chunks.size,
          instances: total.instances,
          triangles: total.triangles,
          submittedTriangles,
          inactiveSubmittedTriangles,
          inactiveAllocatorFreeTriangles,
          quarantinedRetiredTriangles,
          unaccountedInactiveTriangles: Math.max(0, inactiveSubmittedTriangles - inactiveAllocatorFreeTriangles - quarantinedRetiredTriangles),
          drawRangeCount,
          drawGroupCount: groups.length,
          groupedDrawing: groupAudit.grouped,
          candidateDrawGroupCount: groupAudit.candidateGroupCount,
          candidateSavedTriangles: groupAudit.candidateSavedTriangles,
          activeIndexCount: total.activeIndexCount,
          allocator,
        };
      })
      .sort((a, b) => a.poolName.localeCompare(b.poolName) || a.poolKey.localeCompare(b.poolKey));
  }

  getChunkUploadStats(chunkKey: string): { flushed: number; total: number; pending: number } {
    return this.uploads.getChunkStats(chunkKey);
  }

  getChunkCategoryUploadStats(chunkKey: string, category: number): { flushed: number; total: number; pending: number } {
    return this.uploads.getChunkCategoryStats(chunkKey, category);
  }

  getChunkPendingUploadCount(chunkKey: string): number {
    return this.uploads.getChunkStats(chunkKey).pending;
  }

  clear(
    propSlotMap: Map<string, PropSlotRef[]>,
    chunkFadeBuffers: Map<string, ChunkFadeBufferRange[]>,
  ): void {
    this.uploads.clear();
    for (const pool of this.instancedPools.values()) {
      this.group.remove(pool.mesh);
      pool.dispose();
    }
    for (const pool of this.mergedPools.values()) {
      this.group.remove(pool.mesh);
      pool.dispose();
    }
    this.instancedPools.clear();
    this.mergedPools.clear();
    this.chunkSlices.clear();
    this.chunkTiers.clear();
    propSlotMap.clear();
    chunkFadeBuffers.clear();
  }

  dispose(
    propSlotMap: Map<string, PropSlotRef[]>,
    chunkFadeBuffers: Map<string, ChunkFadeBufferRange[]>,
  ): void {
    this.clear(propSlotMap, chunkFadeBuffers);
  }
}
