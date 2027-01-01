import * as THREE from 'three';
import { CITY_CONFIG } from '../config/cityConfig';
import { computeEffectiveChunkRadius } from '../utils/spatialHash';
import {
  type ChunkFadeBufferRange,
  type PropSlotRef,
} from './cityBatcher';
import {
  CityBatchPool,
  TIER_OUTER_DETAIL,
  TIER_PARKED_CARS,
  TIER_PROPS,
} from './cityBatchPool';
import {
  ChunkLifecycleManager,
  MAX_CHUNK_SLOTS,
} from './chunkLifecycle';
import {
  setChunkDetailFade,
  setChunkSlotFrustumVisible,
  setChunkSlotVisible,
} from '../lighting/analyticNightLighting';
import { hasReadyParkedCarVisualSlot } from './parkedCarVisualContract';
import { markDirtyUpdateRange } from './chunkSlotPool';
import { CityCellBuilder } from './cityBuilder';
import { computeTierLayout } from './manhattan/ManhattanBuildingGenerator';
import { type CityConfig, getCellSize } from './config';
import { cellKey, diffCells, generateCell, parseCellKey, worldToCell } from './cityLayout';

const URGENT_CITY_UPLOAD_BUDGET_BYTES = 300 * 1024;
// Leave staging headroom inside the user-visible <=24 ceiling. The old wide
// admission filled every slot on initial load before adjacent forward cells could enter.
const MAX_PENDING_VISUAL_CHUNKS = 12;
const MAX_BACKPRESSURE_UPLOAD_BYTES = 3 * 1024 * 1024;
const MAX_BACKPRESSURE_QUARANTINED_SLICES = 128;
const NEAR_URGENT_RADIUS_M = 200;
const CORE_SHELL_HYSTERESIS_M = 50;
const DETAIL_TIER_HYSTERESIS_M = 40;
// Pool detail slightly before its 165m opaque fade edge. These uploads remain
// completely invisible until the existing shader fade starts, giving fast
// approaches enough time to finish the 83-layer atomic chunk payload.
const DETAIL_UPLOAD_PRESTAGE_M = 30;
const DETAIL_FORWARD_CORRIDOR_START_M = 120;
const CLOSE_RANGE_PRIORITY_M = 80;
const BACKGROUND_WORK_DISTANCE_M = 100;

/**
 * Beyond the close zone, only stage detail along the forward avenue. The
 * scheduler measures chunk centers, so use the padded pre-stage radius rather
 * than the shader's per-vertex fade edge; otherwise edge-near lamps and roof
 * details remain absent until their whole chunk center reaches the close zone.
 */
export function shouldStageDetailTier(
  distanceM: number,
  prestageRadiusM: number,
  hasForwardDir: boolean,
  longitudinalM: number,
  lateralM: number,
  cellSizeM: number,
): boolean {
  if (distanceM <= DETAIL_FORWARD_CORRIDOR_START_M) return true;
  return hasForwardDir && distanceM <= prestageRadiusM && longitudinalM > 0 && lateralM <= cellSizeM * 1.5;
}

export interface StreamCellCandidate {
  cx: number;
  cz: number;
  key?: string;
}

export interface NoclipStreamVectors {
  speedMps: number;
  velocityForwardX: number;
  velocityForwardZ: number;
  viewForwardX: number;
  viewForwardZ: number;
}

/** Writes planar free-fly motion and immediate view direction without allocating. */
export function writeNoclipStreamVectors(
  output: NoclipStreamVectors,
  velocityX: number,
  velocityZ: number,
  viewForwardX: number,
  viewForwardZ: number,
): void {
  const speedMps = Math.hypot(velocityX, velocityZ);
  const viewLength = Math.hypot(viewForwardX, viewForwardZ);
  output.speedMps = speedMps;
  if (speedMps > 0.5) {
    output.velocityForwardX = velocityX / speedMps;
    output.velocityForwardZ = velocityZ / speedMps;
  } else if (viewLength > 1e-4) {
    output.velocityForwardX = viewForwardX / viewLength;
    output.velocityForwardZ = viewForwardZ / viewLength;
  } else {
    output.velocityForwardX = 0;
    output.velocityForwardZ = 1;
  }
  if (viewLength > 1e-4) {
    output.viewForwardX = viewForwardX / viewLength;
    output.viewForwardZ = viewForwardZ / viewLength;
  } else {
    output.viewForwardX = output.velocityForwardX;
    output.viewForwardZ = output.velocityForwardZ;
  }
}

/** A replan keeps still-desired queued cells and adds newly discovered cells without dropping either set. */
export function mergePendingStreamCells<T extends StreamCellCandidate>(retained: readonly T[], discovered: readonly T[]): T[] {
  const merged = new Map<string, T>();
  for (const candidate of retained) merged.set(candidate.key ?? cellKey(candidate.cx, candidate.cz), candidate);
  for (const candidate of discovered) merged.set(candidate.key ?? cellKey(candidate.cx, candidate.cz), candidate);
  return [...merged.values()];
}

/** Close visible work is always ordered before background cells, independent of the look-ahead anchor. */
export function prioritizeStreamCells<T extends StreamCellCandidate>(
  candidates: readonly T[], cameraX: number, cameraZ: number, cellSize: number,
): T[] {
  return [...candidates].sort((a, b) => {
    const ad = Math.hypot(a.cx * cellSize - cameraX, a.cz * cellSize - cameraZ);
    const bd = Math.hypot(b.cx * cellSize - cameraX, b.cz * cellSize - cameraZ);
    const aBand = ad <= CLOSE_RANGE_PRIORITY_M ? 0 : ad <= BACKGROUND_WORK_DISTANCE_M ? 1 : 2;
    const bBand = bd <= CLOSE_RANGE_PRIORITY_M ? 0 : bd <= BACKGROUND_WORK_DISTANCE_M ? 1 : 2;
    return aBand - bBand || ad - bd;
  });
}

/** A near-cell detail promotion may bypass a distant tier upload lock. */
export function canPreemptTierUpload(candidateDistanceM: number, inFlightDistanceM: number): boolean {
  return candidateDistanceM <= CLOSE_RANGE_PRIORITY_M && inFlightDistanceM > BACKGROUND_WORK_DISTANCE_M;
}

/** Radial shell retention is anchored to the real camera position, never a look-ahead point. */
export function shouldRetainCoreShellChunk(
  cameraDistanceM: number,
  coreRadiusM = CITY_CONFIG.streaming.chunkLoadRadius,
  hysteresisM = 50,
): boolean {
  return Number.isFinite(cameraDistanceM) && cameraDistanceM <= coreRadiusM + hysteresisM;
}

/** Scalar, allocation-free critically damped style lerp used only for enqueue priority. */
export function dampForwardPriority(current: number, target: number, dtSeconds: number, timeConstantSeconds = 0.5): number {
  if (!Number.isFinite(current)) return target;
  const tau = Math.max(1e-4, timeConstantSeconds);
  const alpha = 1 - Math.exp(-Math.max(0, dtSeconds) / tau);
  return current + (target - current) * alpha;
}

/**
 * Streams a bounded window of procedurally generated city cells around a world position.
 * Source cell groups are stored off-scene and uploaded incrementally per-chunk into persistent
 * GPU pools (`CityBatchPool`). Unchanged chunks never move, re-bake, or re-upload.
 */
export class CityStreamer {
  private readonly parkedCarChunkUploadPending = (chunkKey: string): boolean =>
    this.batchPool.getChunkCategoryUploadStats(chunkKey, TIER_PARKED_CARS).pending > 0;
  readonly group = new THREE.Group();
  private readonly config: CityConfig;
  private readonly builder: CityCellBuilder;
  private readonly batchPool = new CityBatchPool();
  private readonly activeCells = new Map<string, THREE.Group>();
  private readonly parkCellCache = new Map<string, boolean>();
  private readonly pendingLifecycleReleases = new Set<string>();
  private readonly enqueueFrameByKey = new Map<string, number>();
  private readonly queuedFrameByKey = new Map<string, number>();
  private readonly enteredCloseRangeFrameByKey = new Map<string, number>();
  private readonly uploadStartFrameByKey = new Map<string, number>();
  private readonly coreReadyFrameByKey = new Map<string, number>();
  private readonly detailReadyFrameByKey = new Map<string, number>();
  private readonly handoffFrameByKey = new Map<string, number>();
  private updateFrameSerial = 0;
  private readonly chunkFadeProgress = new Map<string, number>();
  private readonly detailArrivalProgress = new Map<string, number>();
  private readonly fadeKeys: string[] = [];
  private fadeCursor = 0;
  private readonly chunkFadeBuffers = new Map<string, ChunkFadeBufferRange[]>();
  private readonly propSlotMap = new Map<string, PropSlotRef[]>();
  private readonly displacedProps = new Map<string, THREE.Matrix4>();
  private readonly zeroScaleMat = new THREE.Matrix4().makeScale(0, 0, 0);
  private readonly dirtyFadeAttributes = new Set<THREE.InstancedBufferAttribute>();
  private readonly cellFades = new Map<string, number>();
  private readonly cellBounds = new Map<string, THREE.Box3>();
  private readonly pendingAddQueue: Array<{ cx: number; cz: number; key: string }> = [];
  private readonly pendingRemoveQueue: string[] = [];
  private readonly pendingTierQueue: string[] = [];
  private readonly lifecycle = new ChunkLifecycleManager(setChunkSlotVisible);
  private readonly markChunkReady = (key: string): void => this.lifecycle.markReady(key);
  private readonly committedKeysCache = new Set<string>();
  private lastCenterKey: string | null = null;
  private lastPlanHasForwardDir = false;
  private lastForwardX = 0;
  private lastForwardZ = 0;
  private lastLookAheadRadiusM = 0;
  private deferredCellAdds = false;
  private lastCamX = 0;
  private lastCamZ = 0;
  private lastSpeedMs = 0;
  private visibleChunks = 0;
  lastChunkGenMs = 0;
  lastBatchRebuildMs = 0;
  lastCommitDistM = 0;
  lastUrgentUploadBytes = 0;
  lastUrgentUploadBudgetBytes = 0;
  private pendingUploadBytes = 0;
  private urgentUploadChunkKey: string | null = null;
  private tierUploadInFlightKey: string | null = null;

  // Reusable frustum culling scratch objects (zero per-frame allocations).
  private readonly frustum = new THREE.Frustum();
  private readonly projScreenMatrix = new THREE.Matrix4();
  private lastFrustumVisibleCellKeys = new Set<string>();
  private frustumVisibleCellScratch = new Set<string>();

  constructor(config: CityConfig) {
    this.config = config;
    this.builder = new CityCellBuilder(config);
    this.group.name = 'city-streamer';
    this.group.matrixAutoUpdate = false;
    this.group.updateMatrix();
    this.group.add(this.batchPool.group);
  }

  /**
   * Streams cells around (worldX, worldZ). Returns true if any cell was added or removed
   * so callers using on-demand shadow maps can trigger `renderer.shadowMap.needsUpdate = true`.
   */
  update(
    worldX: number,
    worldZ: number,
    priorityX = worldX,
    priorityZ = worldZ,
    priorityLeadSeconds = 0.5,
    maxUploadBytes = 315 * 1024,
    evictionCameraX = worldX,
    evictionCameraZ = worldZ,
    immediateForwardX = 0,
    immediateForwardZ = 0,
  ): boolean {
    this.updateFrameSerial += 1;
    this.lastCamX = evictionCameraX;
    this.lastCamZ = evictionCameraZ;
    const center = worldToCell(worldX, worldZ, this.config);
    const centerKey = cellKey(center.cx, center.cz);
    this.lastChunkGenMs = 0;
    this.lastBatchRebuildMs = 0;
    this.lastUrgentUploadBytes = 0;
    this.lifecycle.advanceFrame();
    this.batchPool.finalizeRetiredSlots();
    if (this.tierUploadInFlightKey && this.batchPool.getChunkUploadStats(this.tierUploadInFlightKey).pending === 0) {
      this.tierUploadInFlightKey = null;
    }
    for (const key of this.pendingLifecycleReleases) {
      if (this.batchPool.hasPendingRetiredSlotsForKey(key)) continue;
      if (!this.activeCells.has(key)) this.lifecycle.release(key);
      this.pendingLifecycleReleases.delete(key);
    }
    const leadX = priorityX - worldX;
    const leadZ = priorityZ - worldZ;
    const leadLen = Math.hypot(leadX, leadZ);
    // Benchmark/live callers pass a 2.5s velocity look-ahead point. Recover its
    // speed estimate in m/s instead of treating the look-ahead distance as 0.5s.
    this.lastSpeedMs = leadLen / Math.max(0.1, priorityLeadSeconds);
    const immediateForwardLen = Math.hypot(immediateForwardX, immediateForwardZ);
    const hasImmediateForward = immediateForwardLen > 1e-4;
    // The velocity-derived lead controls look-ahead depth and time-to-intercept.
    // Current view direction controls corridor admission immediately (notably
    // after a noclip 180° turn) instead of waiting for a damped anchor to rotate.
    const fwdX = hasImmediateForward ? immediateForwardX / immediateForwardLen : leadLen > 0.5 ? leadX / leadLen : 0;
    const fwdZ = hasImmediateForward ? immediateForwardZ / immediateForwardLen : leadLen > 0.5 ? leadZ / leadLen : 0;
    const hasForwardDir = hasImmediateForward || leadLen > 0.5;
    const turnFwdX = hasImmediateForward ? immediateForwardX / immediateForwardLen : fwdX;
    const turnFwdZ = hasImmediateForward ? immediateForwardZ / immediateForwardLen : fwdZ;
    // The persistent LOD0 shell radius is its own streaming contract. Fog may
    // begin elsewhere, but must not silently pull hero commits inside this seam.
    const swapDistM = CITY_CONFIG.streaming.chunkLoadRadius;
    // Keep a narrow, depth-prioritized forward corridor with enough lead time
    // to finish one 83-layer cell under the bounded per-frame upload budget.
    const stagingLeadM = Math.max(38, this.lastSpeedMs * 5.2);

    const cellSize = getCellSize(this.config);
    const cellSupportM = cellSize * Math.SQRT1_2;
    const coreLoadRadiusM = swapDistM;
    const lookAheadRadiusM = swapDistM + stagingLeadM + cellSupportM;
    const directionChanged = hasForwardDir !== this.lastPlanHasForwardDir || (
      hasForwardDir && (turnFwdX * this.lastForwardX + turnFwdZ * this.lastForwardZ) < 0.995
    );
    const lookAheadChanged = Math.abs(lookAheadRadiusM - this.lastLookAheadRadiusM) >= cellSize;
    const retryDeferredAdds = this.deferredCellAdds && this.pendingAddQueue.length === 0 &&
      this.getPendingUniqueUploadCount() < MAX_PENDING_VISUAL_CHUNKS;
    if (centerKey !== this.lastCenterKey || directionChanged || lookAheadChanged || retryDeferredAdds) {
      this.lastCenterKey = centerKey;
      this.lastPlanHasForwardDir = hasForwardDir;
      this.lastForwardX = turnFwdX;
      this.lastForwardZ = turnFwdZ;
      this.lastLookAheadRadiusM = lookAheadRadiusM;

      const desiredRadius = computeEffectiveChunkRadius(
        cellSize,
        lookAheadRadiusM,
        {
          lockLoadRadiusToFog: false,
          chunkLoadRadius: lookAheadRadiusM,
          maxCells: Math.max(2, Math.ceil(lookAheadRadiusM / cellSize)),
        },
      );

      const desiredCoords: Array<{ cx: number; cz: number }> = [];
      const activeKeys = new Set(this.activeCells.keys());
      for (let dx = -desiredRadius.loadRadiusCells; dx <= desiredRadius.loadRadiusCells; dx++) {
        for (let dz = -desiredRadius.loadRadiusCells; dz <= desiredRadius.loadRadiusCells; dz++) {
          const cx = center.cx + dx;
          const cz = center.cz + dz;
          const wx = cx * cellSize - worldX;
          const wz = cz * cellSize - worldZ;
          const dist = Math.hypot(wx, wz);
          if (dist <= coreLoadRadiusM) {
            const key = cellKey(cx, cz);
            // Keep the close disk stageable regardless of heading so an
            // Once moving, do not admit new work behind the current corridor.
            if (hasForwardDir && (wx * fwdX + wz * fwdZ) / Math.max(dist, 1e-3) < -0.2 && !activeKeys.has(key)) {
              continue;
            }
            desiredCoords.push({ cx, cz });
            continue;
          }
          if (hasForwardDir && dist <= lookAheadRadiusM) {
            const forwardDot = (wx * fwdX + wz * fwdZ) / Math.max(dist, 1e-3);
            const lateralM = Math.abs(wx * fwdZ - wz * fwdX);
            // Stage center plus both adjacent avenue blocks. A small footprint
            // margin keeps floating-point boundary cells inside the measured
            // corridor without admitting the full diagonal cell radius.
            if (forwardDot >= 0.72 && lateralM <= cellSize * 2.1) desiredCoords.push({ cx, cz });
          }
        }
      }

      // Preserve unfinished admissions across replans. The previous code added
      // retained keys to plannedKeys, then cleared the queue and only enqueued
      // `toAdd`; retained work therefore vanished on every direction/lead replan.
      const desiredKeySet = new Set<string>();
      for (const c of desiredCoords) desiredKeySet.add(cellKey(c.cx, c.cz));
      const retainedAdds: typeof this.pendingAddQueue = [];
      const plannedKeys = new Set(activeKeys);
      for (const queued of this.pendingAddQueue) {
        if (!activeKeys.has(queued.key) && desiredKeySet.has(queued.key)) {
          retainedAdds.push(queued);
          plannedKeys.add(queued.key);
        }
      }
      const { toAdd } = diffCells(plannedKeys, desiredCoords);
      const allCandidates = mergePendingStreamCells(retainedAdds, toAdd);
      // Close candidates are ordered by distance from the real camera, not by
      // the damped look-ahead anchor; turns and braking cannot leave them behind.
      const orderedCandidates = prioritizeStreamCells(allCandidates, evictionCameraX, evictionCameraZ, cellSize);
      this.pendingAddQueue.length = 0;
      this.pendingRemoveQueue.length = 0;
      const pendingBase = this.getPendingVisualCount();
      const pendingPerAddedChunk = CITY_CONFIG.streaming.ditherFadeEnabled ? 2 : 1;
      const underBackpressure =
        this.batchPool.getPendingUploadBytes() > MAX_BACKPRESSURE_UPLOAD_BYTES ||
        this.batchPool.getQuarantinedSliceCount() > MAX_BACKPRESSURE_QUARANTINED_SLICES;
      const backgroundCapacity = underBackpressure
        ? 0
        : Math.max(
            0,
            Math.floor((MAX_PENDING_VISUAL_CHUNKS - pendingBase) / pendingPerAddedChunk),
          );
      const urgentCandidates: typeof orderedCandidates = [];
      const backgroundCandidates: typeof orderedCandidates = [];
      for (const candidate of orderedCandidates) {
        const distance = Math.hypot(candidate.cx * cellSize - evictionCameraX, candidate.cz * cellSize - evictionCameraZ);
        const key = cellKey(candidate.cx, candidate.cz);
        if (distance <= CLOSE_RANGE_PRIORITY_M && !this.enteredCloseRangeFrameByKey.has(key)) {
          this.enteredCloseRangeFrameByKey.set(key, this.updateFrameSerial);
        }
        (distance <= CLOSE_RANGE_PRIORITY_M ? urgentCandidates : backgroundCandidates).push(candidate);
      }
      // Preserve the work cap for background cells, but reserve a direct lane
      // for visible <=80m work. If the add queue is full, evict its farthest
      // speculative entries before enqueuing the urgent cell.
      this.deferredCellAdds = backgroundCandidates.length > backgroundCapacity;
      const admitted = [...urgentCandidates, ...backgroundCandidates.slice(0, backgroundCapacity)];
      if (admitted.length > MAX_PENDING_VISUAL_CHUNKS) {
        admitted.length = MAX_PENDING_VISUAL_CHUNKS;
        this.deferredCellAdds = true;
      }
      const admittedKeys = new Set(admitted.map((candidate) => cellKey(candidate.cx, candidate.cz)));
      for (const candidate of allCandidates) {
        const key = cellKey(candidate.cx, candidate.cz);
        if (!admittedKeys.has(key)) this.queuedFrameByKey.delete(key);
      }
      for (const c of admitted) {
        const key = cellKey(c.cx, c.cz);
        this.pendingAddQueue.push({ cx: c.cx, cz: c.cz, key });
        if (!this.queuedFrameByKey.has(key)) this.queuedFrameByKey.set(key, this.updateFrameSerial);
      }

      // Hysteresis unload buffer prevents rapid mount/unmount thrashing at chunk boundaries.
      this.pendingRemoveQueue.length = 0;
      for (const key of activeKeys) {
        const { cx, cz } = parseCellKey(key);
        const dx = cx * cellSize - evictionCameraX;
        const dz = cz * cellSize - evictionCameraZ;
        const dist = Math.hypot(dx, dz);
        // Eviction is radial from the actual camera anchor with wide shell
        // hysteresis. The velocity look-ahead vector orders staging only; it
        // must never decide that a committed shell behind a turn was expendable.
        if (!shouldRetainCoreShellChunk(dist, coreLoadRadiusM, 50)) {
          this.pendingRemoveQueue.push(key);
        }
      }

      // Queue existing chunks whose distance tier changed (closest first).
      const { maxDistSq, maxOuterSq, maxPropExitSq, maxOuterExitSq, parkedCarSq } = this.batchCutoffs();
      const tierCandidates: Array<{ key: string; distSq: number }> = [];
      for (const [key, cell] of this.activeCells) {
        const dx = cell.position.x - evictionCameraX;
        const dz = cell.position.z - evictionCameraZ;
        const dSq = dx * dx + dz * dz;
        const oldTier = this.batchPool.getChunkTier(key) ?? 0;
        const tier = this.computeTierMask(dSq, maxDistSq, maxOuterSq, parkedCarSq, oldTier, maxPropExitSq, maxOuterExitSq);
        if (oldTier === 0 && tier !== 0) {
          const dist = Math.sqrt(dSq);
          // Beyond the close zone, stage detail through the padded pre-stage
          // radius. The shader fade is per vertex but this scheduler measures
          // chunk centers, so stopping at the fade edge leaves near cell-edge
          // props unmounted until the entire chunk enters the close zone.
          if (dist > DETAIL_FORWARD_CORRIDOR_START_M) {
            const dxForward = cell.position.x - evictionCameraX;
            const dzForward = cell.position.z - evictionCameraZ;
            const longitudinal = dxForward * fwdX + dzForward * fwdZ;
            const lateral = Math.abs(dxForward * fwdZ - dzForward * fwdX);
            if (!shouldStageDetailTier(dist, Math.sqrt(maxDistSq), hasForwardDir, longitudinal, lateral, cellSize)) continue;
          }
        }
        if (this.batchPool.getChunkTier(key) !== tier) {
          tierCandidates.push({ key, distSq: dSq });
        }
      }
      tierCandidates.sort((a, b) => a.distSq - b.distSq);
      this.pendingTierQueue.length = 0;
      for (let i = 0; i < tierCandidates.length; i++) {
        this.pendingTierQueue.push(tierCandidates[i].key);
      }
    }

    const isInitialLoad = this.activeCells.size === 0;
    const hasPending =
      this.pendingAddQueue.length > 0 ||
      this.pendingRemoveQueue.length > 0 ||
      this.pendingTierQueue.length > 0 ||
      this.batchPool.hasPendingUploads() ||
      this.activeCells.size > 0;
    if (!hasPending) {
      return false;
    }

    let changed = false;
    const batchStart = performance.now();
    // Drain exiting chunks immediately: reverse handoff (hide slot FIRST) before recycling.
    const maxRemoves = isInitialLoad ? 999 : 4;
    let removed = 0;
    while (this.pendingRemoveQueue.length > 0 && removed < maxRemoves) {
      const key = this.pendingRemoveQueue.shift()!;
      const cellGroup = this.activeCells.get(key);
      if (cellGroup) {
        // Hide committed geometry immediately, but retain its lifecycle slot
        // until all pooled index clears have reached and passed through a render.
        this.lifecycle.demoteToReady(key);
        this.batchPool.removeChunk(
          key,
          this.propSlotMap,
          this.chunkFadeBuffers,
        );
        this.builder.disposeCell(cellGroup);
        this.activeCells.delete(key);
        this.pendingLifecycleReleases.add(key);
        this.enqueueFrameByKey.delete(key);
        this.queuedFrameByKey.delete(key);
        this.enteredCloseRangeFrameByKey.delete(key);
        this.uploadStartFrameByKey.delete(key);
        this.coreReadyFrameByKey.delete(key);
        this.detailReadyFrameByKey.delete(key);
        this.handoffFrameByKey.delete(key);
        this.cellFades.delete(key);
        this.chunkFadeProgress.delete(key);
        const removedSlotId = this.lifecycle.getSlotId(key);
        if (removedSlotId > 0) setChunkDetailFade(removedSlotId, 1.0);
        this.detailArrivalProgress.delete(key);
        this.cellBounds.delete(key);
        changed = true;
      }
      removed += 1;
    }

    // Amortize entering chunk generation (2 chunks/frame when moving fast so ahead chunks hit READY before swapDist).
    const halfCell = getCellSize(this.config) * 0.5;
    const { maxDistSq, maxOuterSq, maxPropExitSq, maxOuterExitSq, parkedCarSq } = this.batchCutoffs();
    const maxAdds = isInitialLoad ? 999 : (this.lastSpeedMs > 15 ? 2 : 1);
    let added = 0;
    let genTimeMs = 0;
    let poolTimeMs = 0;
    while (this.pendingAddQueue.length > 0 && added < maxAdds) {
      const coord = this.pendingAddQueue.shift()!;
      if (this.activeCells.has(coord.key)) continue;
      const g0 = performance.now();
      const cellData = generateCell(coord.cx, coord.cz, this.config);
      const cellGroup = this.builder.build(cellData);
      genTimeMs += performance.now() - g0;
      cellGroup.userData.cellKey = cellData.key;
      this.activeCells.set(cellData.key, cellGroup);
      this.enqueueFrameByKey.set(cellData.key, this.updateFrameSerial);
      if (!this.queuedFrameByKey.has(cellData.key)) this.queuedFrameByKey.set(cellData.key, this.updateFrameSerial);
      const sidewalkY = CITY_CONFIG.streetscape.sidewalkHeight;
      const cellMarginXZ = 1.5;
      const maxBuildingY = cellData.isPark
        ? sidewalkY + 22
        : sidewalkY + computeTierLayout(cellData.building).totalHeight + 32;
      this.cellBounds.set(
        cellData.key,
        new THREE.Box3(
          new THREE.Vector3(cellData.centerX - halfCell - cellMarginXZ, -0.5, cellData.centerZ - halfCell - cellMarginXZ),
          new THREE.Vector3(cellData.centerX + halfCell + cellMarginXZ, maxBuildingY, cellData.centerZ + halfCell + cellMarginXZ),
        ),
      );
      const startFade = !isInitialLoad && CITY_CONFIG.streaming.ditherFadeEnabled ? 0.0 : 1.0;
      this.cellFades.set(cellData.key, startFade);
      if (startFade === 0) {
        this.chunkFadeProgress.set(cellData.key, 0);
        this.fadeKeys.push(cellData.key);
      }

      const p0 = performance.now();
      const dx = cellGroup.position.x - evictionCameraX;
      const dz = cellGroup.position.z - evictionCameraZ;
      const distM = Math.hypot(dx, dz);
      const tier = this.computeTierMask(dx * dx + dz * dz, maxDistSq, maxOuterSq, parkedCarSq, 0, maxPropExitSq, maxOuterExitSq);
      // Deterministic radial jitter (+/-12m) breaks up straight rectangular chunk commit lines.
      const cellHash = Math.abs((coord.cx * 73856093) ^ (coord.cz * 19349663)) % 25;
      // LOD0 may commit only at/inside the configured persistent-shell ring.
      // Keep a small inward jitter so cell seams are not perfectly straight.
      const radialUpgradeDistM = Math.max(40, swapDistM - (cellHash % 7));
      const lcEntry = this.lifecycle.beginStaging(cellData.key, radialUpgradeDistM, 1, {
        startCommitted: isInitialLoad && distM <= radialUpgradeDistM,
        hysteresisM: CORE_SHELL_HYSTERESIS_M,
      });
      // Commit only CORE_SHELL here. Detail pools share this slot but their
      // multi-hundred-KiB upload tail must not hold the building massing hidden.
      this.batchPool.setChunk(
        cellData.key,
        cellGroup,
        0,
        startFade,
        this.displacedProps,
        this.propSlotMap,
        this.chunkFadeBuffers,
        lcEntry.slotId,
      );
      const coreStats = this.batchPool.getChunkCategoryUploadStats(cellData.key, 0);
      this.lifecycle.setLayerCount(cellData.key, Math.max(1, coreStats.total));
      if (coreStats.pending === 0) {
        this.lifecycle.markReady(cellData.key);
      }
      if (tier !== 0) this.pendingTierQueue.push(cellData.key);
      poolTimeMs += performance.now() - p0;
      added += 1;
      changed = true;
    }

    // Re-bake up to 2 existing chunks per frame whose distance tier changed (e.g. entered parkedCarRenderRadius).
    // Re-evaluate the real-camera close zone every frame. A braking or 90° turn
    // can bring an already-active proxy inside 80m without crossing a cell or
    // changing the damped look-ahead radius that normally rebuilds the tier list.
    for (const [key, cell] of this.activeCells) {
      const dx = cell.position.x - evictionCameraX;
      const dz = cell.position.z - evictionCameraZ;
      const distanceSq = dx * dx + dz * dz;
      if (distanceSq > CLOSE_RANGE_PRIORITY_M * CLOSE_RANGE_PRIORITY_M) continue;
      if (!this.enteredCloseRangeFrameByKey.has(key)) {
        this.enteredCloseRangeFrameByKey.set(key, this.updateFrameSerial);
      }
      const desiredTier = this.computeTierMask(
        distanceSq,
        maxDistSq,
        maxOuterSq,
        parkedCarSq,
        this.batchPool.getChunkTier(key) ?? 0,
        maxPropExitSq,
        maxOuterExitSq,
      );
      if (this.batchPool.getChunkTier(key) !== desiredTier && !this.pendingTierQueue.includes(key)) {
        this.pendingTierQueue.unshift(key);
      }
    }
    const tierLockCell = this.tierUploadInFlightKey ? this.activeCells.get(this.tierUploadInFlightKey) : undefined;
    const tierLockDistance = tierLockCell
      ? Math.hypot(tierLockCell.position.x - evictionCameraX, tierLockCell.position.z - evictionCameraZ)
      : Number.POSITIVE_INFINITY;
    const hasNearTierCandidate = this.pendingTierQueue.some((key) => {
      const cell = this.activeCells.get(key);
      return !!cell && Math.hypot(cell.position.x - evictionCameraX, cell.position.z - evictionCameraZ) <= CLOSE_RANGE_PRIORITY_M;
    });
    const tierWorkMayStart = !this.tierUploadInFlightKey || canPreemptTierUpload(
      CLOSE_RANGE_PRIORITY_M,
      tierLockDistance,
    ) && hasNearTierCandidate;
    if (!isInitialLoad && this.pendingTierQueue.length > 0 && tierWorkMayStart) {
      // DETAIL payloads can be hundreds of KiB. Start one nearest chunk per
      // frame so the shared upload budget completes it before opening several
      // competing writes that would starve the 120m avenue and grow the queue.
      const maxTierUpdates = 1;
      let updated = 0;
      const p0 = performance.now();
      while (this.pendingTierQueue.length > 0 && updated < maxTierUpdates) {
        let queueIndex = 0;
        if (this.tierUploadInFlightKey && tierLockDistance > BACKGROUND_WORK_DISTANCE_M) {
          queueIndex = this.pendingTierQueue.findIndex((candidateKey) => {
            const candidateCell = this.activeCells.get(candidateKey);
            return !!candidateCell && canPreemptTierUpload(
              Math.hypot(candidateCell.position.x - evictionCameraX, candidateCell.position.z - evictionCameraZ),
              tierLockDistance,
            );
          });
          if (queueIndex < 0) break;
        }
        const [key] = this.pendingTierQueue.splice(queueIndex, 1);
        const cellGroup = this.activeCells.get(key);
        if (!cellGroup) continue;
        const dx = cellGroup.position.x - evictionCameraX;
        const dz = cellGroup.position.z - evictionCameraZ;
        const tierDistanceSq = dx * dx + dz * dz;
        const nearUrgent = tierDistanceSq <= NEAR_URGENT_RADIUS_M * NEAR_URGENT_RADIUS_M;
        // The global visual queue cap controls speculative/distant admissions. A
        // near-car detail promotion is safety-critical and bypasses that cap.
        if (!nearUrgent && this.getPendingVisualCount() >= MAX_PENDING_VISUAL_CHUNKS - 1) {
          this.pendingTierQueue.unshift(key);
          break;
        }
        const oldTier = this.batchPool.getChunkTier(key) ?? 0;
        const desiredTier = this.computeTierMask(
          tierDistanceSq,
          maxDistSq,
          maxOuterSq,
          parkedCarSq,
          oldTier,
          maxPropExitSq,
          maxOuterExitSq,
        );
        // Publish street furniture before the much larger facade/roof detail
        // payload. Both remain independently distance-faded, but a chunk's
        // lamps/trees must not wait behind hundreds of KiB of trim uploads.
        const needsStreetProps = tierDistanceSq > DETAIL_FORWARD_CORRIDOR_START_M * DETAIL_FORWARD_CORRIDOR_START_M &&
          (desiredTier & TIER_PROPS) !== 0 && (oldTier & TIER_PROPS) === 0;
        const tier = needsStreetProps ? oldTier | TIER_PROPS : desiredTier;
        if (this.batchPool.getChunkTier(key) !== tier) {
          // Detail is appended only after every CORE_SHELL range is uploaded.
          // Leaving the key queued lets the shell commit first and avoids
          // turning a large detail payload into a LOD0 visibility dependency.
          if (this.batchPool.getChunkUploadStats(key).pending > 0) {
            this.pendingTierQueue.unshift(key);
            break;
          }
          const fadeVal = this.chunkFadeProgress.has(key) ? (this.cellFades.get(key) ?? 1) : 1;
          const slotId = this.lifecycle.getSlotId(key);
          // A category change only appends/removes DETAIL slices. Keep an already
          // committed CORE_SHELL visible while those invisible-distance-faded
          // detail ranges upload or clear; never demote the whole building.
          this.batchPool.setChunk(
            key,
            cellGroup,
            tier,
            fadeVal,
            this.displacedProps,
            this.propSlotMap,
            this.chunkFadeBuffers,
            slotId,
          );
          // Start a smooth per-chunk arrival ramp for newly promoted detail/prop tiers so
          // late-committing chunks inside 165m dissolve in from 0 -> 1 instead of flashing on.
          if ((tier & ~oldTier) !== 0 && slotId > 0) {
            this.detailArrivalProgress.set(key, 0.0);
            setChunkDetailFade(slotId, 0.0);
          }
          if (this.batchPool.getChunkUploadStats(key).pending > 0) {
            if (!this.tierUploadInFlightKey || tierLockDistance <= BACKGROUND_WORK_DISTANCE_M) {
              this.tierUploadInFlightKey = key;
            }
          }
          updated += 1;
          changed = true;
        }
        // A prop-first partial tier still owes its facade/roof detail tier.
        // Requeue after this chunk's current upload tail drains.
        if (tier !== desiredTier && !this.pendingTierQueue.includes(key)) {
          this.pendingTierQueue.push(key);
        }
      }
      poolTimeMs += performance.now() - p0;
    }

    this.lastChunkGenMs = genTimeMs;
    this.lastBatchRebuildMs = changed ? Math.max(poolTimeMs, performance.now() - batchStart - genTimeMs) : 0;
    if (changed) {
      this.batchPool.updateBoundingSpheres(worldX, worldZ);
      this.applyLiveConfig();
    }
    let flushedUploadBytes = 0;
    const streamUploadBudgetBytes = Math.max(0, maxUploadBytes - this.pendingUploadBytes);
    const urgentBudgetBytes = Math.min(URGENT_CITY_UPLOAD_BUDGET_BYTES, streamUploadBudgetBytes);
    this.lastUrgentUploadBudgetBytes = urgentBudgetBytes;
    if (isInitialLoad) {
      flushedUploadBytes += this.batchPool.flushDirtyUploads(Number.POSITIVE_INFINITY, (key) => {
        this.lifecycle.markReady(key);
      }, streamUploadBudgetBytes);
    } else if (streamUploadBudgetBytes > 0) {
      // Strict reclamation priority when retired slices accumulate (high-speed travel)
      // or when no close urgent upload is active, so slot reuse can never starve while
      // sudden close-range turns keep their full frame budget when quarantine is low.
      const hasUrgentClose =
        this.pendingAddQueue.length > 0 ||
        this.pendingTierQueue.length > 0 ||
        this.urgentUploadChunkKey !== null ||
        this.tierUploadInFlightKey !== null;
      const pendingReclamations = this.batchPool.getPendingReclamationCount();
      if (pendingReclamations > 0 && (!hasUrgentClose || pendingReclamations >= MAX_BACKPRESSURE_QUARANTINED_SLICES)) {
        const reclamationBudgetBytes = hasUrgentClose
          ? Math.floor(streamUploadBudgetBytes * 0.20)
          : streamUploadBudgetBytes;
        flushedUploadBytes += this.batchPool.flushReclamations(
          reclamationBudgetBytes,
          this.markChunkReady,
        );
      }
    }

    // Drain exactly one highest-priority staged hero cell per frame. Finish all
    // of its 83-layer dirty slices before spending bytes on farther cells.
    let commitChanged = false;
    let urgentChunkKey = this.urgentUploadChunkKey;
    if (
      urgentChunkKey &&
      (!this.activeCells.has(urgentChunkKey) || this.lifecycle.getState(urgentChunkKey) !== 'STAGING')
    ) {
      urgentChunkKey = null;
      this.urgentUploadChunkKey = null;
    }
    let bestCorePriority = Number.POSITIVE_INFINITY;
    let nearestNearPriority = Number.POSITIVE_INFINITY;
    let nearestNearKey: string | null = null;
    // Near-car shell or detail work wins even over a previously pinned distant
    // core upload. This keeps props and sidewalks ahead of speculative skyline.
    for (const [key, cell] of this.activeCells) {
      if (this.batchPool.getChunkUploadStats(key).pending <= 0) continue;
      const dx = cell.position.x - worldX;
      const dz = cell.position.z - worldZ;
      const distM = Math.hypot(dx, dz);
      if (distM <= NEAR_URGENT_RADIUS_M) {
        const allPending = this.batchPool.getChunkUploadStats(key).pending;
        const corePending = this.batchPool.getChunkCategoryUploadStats(key, 0).pending;
        // Inside 120m every tier is urgent. Beyond it, finish remaining core
        // shells before speculative detail tails so visible buildings arrive on
        // time without letting far detail work pin the avenue.
        const priorityClass = distM <= 120 ? 0 : corePending > 0 ? 1 : 2;
        const priority = priorityClass * 100_000 + distM + (allPending - corePending) * 0.001;
        if (priority < nearestNearPriority) {
          nearestNearPriority = priority;
          nearestNearKey = key;
        }
      }
    }
    if (nearestNearKey) {
      urgentChunkKey = nearestNearKey;
      this.urgentUploadChunkKey = urgentChunkKey;
    }
    if (!urgentChunkKey && hasForwardDir) {
      for (const [key, cell] of this.activeCells) {
        if (this.lifecycle.getState(key) !== 'STAGING') continue;
        const dx = cell.position.x - worldX;
        const dz = cell.position.z - worldZ;
        const distM = Math.hypot(dx, dz);
        if (distM > swapDistM + stagingLeadM) continue;
        const forwardDot = (dx * fwdX + dz * fwdZ) / Math.max(distM, 1e-3);
        const lateralM = Math.abs(dx * fwdZ - dz * fwdX);
        if (forwardDot < 0.35 || lateralM > cellSize * 2) continue;
        const longitudinalM = dx * fwdX + dz * fwdZ;
        const corePriority = distM <= swapDistM
          ? distM + lateralM * 2
          : 1000 + ((longitudinalM - swapDistM) / Math.max(1, this.lastSpeedMs)) * 100 + lateralM * 2;
        if (corePriority < bestCorePriority) {
          bestCorePriority = corePriority;
          urgentChunkKey = key;
        }
      }
      this.urgentUploadChunkKey = urgentChunkKey;
    }
    let urgentChunkIncomplete = false;
    // Greedily pack the city budget. Keep depth-first ordering inside a cell,
    // then immediately spend leftover bytes on the next nearest urgent cell.
    // This avoids stranding most of a frame behind a small background cap.
    while (urgentChunkKey && flushedUploadBytes < urgentBudgetBytes) {
      const remainingUploadBudget = urgentBudgetBytes - flushedUploadBytes;
      const bytes = this.batchPool.flushChunkUploads(
        urgentChunkKey,
        this.markChunkReady,
        remainingUploadBudget,
      );
      this.lastUrgentUploadBytes += bytes;
      flushedUploadBytes += bytes;
      urgentChunkIncomplete = this.batchPool.getChunkUploadStats(urgentChunkKey).pending > 0;
      if (urgentChunkIncomplete) break;
      this.urgentUploadChunkKey = null;

      // Pick the next highest-priority cell after the previous atomic payload
      // completed. Do not start a farther chunk if the remaining budget cannot
      // make progress; flushChunkUploads safely enforces the byte ceiling.
      let nextKey: string | null = null;
      let nextPriority = Number.POSITIVE_INFINITY;
      for (const [key, cell] of this.activeCells) {
        if (key === urgentChunkKey || this.batchPool.getChunkUploadStats(key).pending <= 0) continue;
        const dx = cell.position.x - worldX;
        const dz = cell.position.z - worldZ;
        const distM = Math.hypot(dx, dz);
        if (distM > NEAR_URGENT_RADIUS_M) continue;
        const pending = this.batchPool.getChunkUploadStats(key).pending;
        const corePending = this.batchPool.getChunkCategoryUploadStats(key, 0).pending;
        const priorityClass = distM <= 120 ? 0 : corePending > 0 ? 1 : 2;
        const priority = priorityClass * 100_000 + distM + (pending - corePending) * 0.001;
        if (priority < nextPriority) {
          nextPriority = priority;
          nextKey = key;
        }
      }
      urgentChunkKey = nextKey;
      this.urgentUploadChunkKey = nextKey;
    }

    // Atomic Stage-Hidden -> Commit / Hysteresis Downgrade check for all active chunks.
    for (const [key, cell] of this.activeCells) {
      const dx = cell.position.x - worldX;
      const dz = cell.position.z - worldZ;
      const distM = Math.hypot(dx, dz);
      const coreStats = this.batchPool.getChunkCategoryUploadStats(key, 0);
      // CORE_SHELL is the watertight building contract. Commit it as soon as
      // its complete index/vertex payload is resident; DETAIL remains additive
      // and can finish later without holding LOD1 over the real shell.
      if (coreStats.pending === 0) {
        if (this.lifecycle.getState(key) === 'STAGING') this.lifecycle.markReady(key);
        if (!this.coreReadyFrameByKey.has(key)) this.coreReadyFrameByKey.set(key, this.updateFrameSerial);
      }
      const desiredTier = this.computeTierMask(
        dx * dx + dz * dz,
        maxDistSq,
        maxOuterSq,
        parkedCarSq,
        this.batchPool.getChunkTier(key) ?? 0,
        maxPropExitSq,
        maxOuterExitSq,
      );
      const currentTier = this.batchPool.getChunkTier(key) ?? 0;
      const detailResident = (currentTier & desiredTier) === desiredTier;
      const uploadsPending = this.batchPool.getChunkUploadStats(key).pending;
      if (desiredTier !== 0 && detailResident && uploadsPending === 0 && !this.detailReadyFrameByKey.has(key)) {
        this.detailReadyFrameByKey.set(key, this.updateFrameSerial);
      }
      if (!this.batchPool.hasPendingRetiredSlotsForKey(key) && coreStats.pending === 0 && this.lifecycle.tryCommit(key, distM)) {
        this.lastCommitDistM = Math.round(distM);
        this.handoffFrameByKey.set(key, this.updateFrameSerial);
        commitChanged = true;
      } else if (this.lifecycle.shouldDowngrade(key, distM)) {
        this.lifecycle.demoteToReady(key);
        commitChanged = true;
      }
    }
    for (const [key] of this.activeCells) {
      if (!this.uploadStartFrameByKey.has(key) && this.batchPool.getChunkUploadStats(key).flushed > 0) {
        this.uploadStartFrameByKey.set(key, this.updateFrameSerial);
      }
    }
    if (!isInitialLoad) {
      const queued = this.batchPool.getPendingUploadCount();
      const remainingUploadBudget = Math.min(
        Math.max(0, urgentBudgetBytes - flushedUploadBytes),
        Math.max(0, streamUploadBudgetBytes - flushedUploadBytes),
      );
      if (queued > 0 && remainingUploadBudget > 0 && !urgentChunkIncomplete) {
        // Flush dead-ahead atomic chunks first, then spend the remaining shared-frame budget on background cells.
        flushedUploadBytes += this.batchPool.flushDirtyUploads(
          Number.POSITIVE_INFINITY,
          (key) => this.lifecycle.markReady(key),
          remainingUploadBudget,
        );
      }
    }
    this.pendingUploadBytes += flushedUploadBytes;
    return changed || commitChanged;
  }

  /**
   * Smoothly animates ONLY newly mounted perimeter chunks (`0.0 -> 1.0`). Already-mounted chunks stay locked at `1.0`.
   * Returns true if any chunk just reached `1.0` so HorizonImpostorManager can hide its overlapping impostor.
   */
  updateFade(dt: number, maxUploadBytes = 28 * 1024): boolean {
    if (dt <= 0) return false;
    if (this.detailArrivalProgress.size > 0) {
      const arrivalStep = dt / 0.30;
      for (const [key, progress] of this.detailArrivalProgress) {
        const slotId = this.lifecycle.getSlotId(key);
        if (slotId <= 0 || !this.activeCells.has(key)) {
          this.detailArrivalProgress.delete(key);
          continue;
        }
        // Hold detail alpha at 0 until every attribute & index slice of the tier finished uploading.
        if (this.batchPool.getChunkUploadStats(key).pending > 0) {
          setChunkDetailFade(slotId, 0.0);
          continue;
        }
        const next = Math.min(1.0, progress + arrivalStep);
        setChunkDetailFade(slotId, next);
        if (next >= 1.0) {
          this.detailArrivalProgress.delete(key);
        } else {
          this.detailArrivalProgress.set(key, next);
        }
      }
    }
    if (this.chunkFadeProgress.size === 0) return false;
    const configuredDuration = CITY_CONFIG.streaming.chunkFadeDuration;
    const duration = Number.isFinite(configuredDuration) ? Math.max(0.05, configuredDuration) : 2;
    const step = CITY_CONFIG.streaming.ditherFadeEnabled ? dt / duration : 1;
    let anyFinished = false;
    let remainingUploadBytes = Math.max(0, maxUploadBytes);
    const visitCount = this.fadeKeys.length;
    let visited = 0;
    while (this.fadeKeys.length > 0 && visited < visitCount && remainingUploadBytes > 0) {
      if (this.fadeCursor >= this.fadeKeys.length) this.fadeCursor = 0;
      const key = this.fadeKeys[this.fadeCursor++];
      visited++;
      const progress = this.chunkFadeProgress.get(key);
      if (progress === undefined) continue;
      const ranges = this.chunkFadeBuffers.get(key);
      let uploadBytes = 0;
      if (ranges) {
        for (const r of ranges) uploadBytes += (r.end - r.start) * r.attribute.array.BYTES_PER_ELEMENT;
      }
      if (uploadBytes > remainingUploadBytes) continue;
      const next = Math.min(1, progress + step);
      const finished = next >= 1 - 1e-9;
      // Preserve the full ramp before crossing the shared 0.999 handoff threshold.
      const fade = finished ? 1 : Math.fround(0.9989999 * THREE.MathUtils.smoothstep(next, 0, 1));
      if (fade !== this.cellFades.get(key)) {
        this.cellFades.set(key, fade);
        if (ranges) {
          for (const { attribute, start, end } of ranges) {
            (attribute.array as Float32Array).fill(fade, start, end);
            markDirtyUpdateRange(attribute, start, end - start);
            this.dirtyFadeAttributes.add(attribute);
            this.batchPool.recordExternalUpload(
              attribute.name || 'city-window.aChunkFade',
              (end - start) * attribute.array.BYTES_PER_ELEMENT,
            );
          }
          this.pendingUploadBytes += uploadBytes;
          remainingUploadBytes -= uploadBytes;
        }
      }
      if (finished) {
        this.chunkFadeProgress.delete(key);
        this.chunkFadeBuffers.delete(key);
        anyFinished = true;
      } else {
        this.chunkFadeProgress.set(key, next);
      }
    }

    if (this.fadeKeys.length > this.chunkFadeProgress.size * 2 + 32) {
      let write = 0;
      for (let i = 0; i < this.fadeKeys.length; i++) {
        const key = this.fadeKeys[i];
        if (this.chunkFadeProgress.has(key)) this.fadeKeys[write++] = key;
      }
      this.fadeKeys.length = write;
      this.fadeCursor %= Math.max(1, write);
    }

    for (const attribute of this.dirtyFadeAttributes) attribute.needsUpdate = true;
    this.dirtyFadeAttributes.clear();
    return anyFinished;
  }

  getActiveCellCount(): number {
    return this.activeCells.size;
  }

  /** All mounted cells, including staging cells hidden by chunk-slot visibility. Audit-only. */
  getMountedCellKeysForAudit(): string[] {
    return [...this.activeCells.keys()];
  }

  /** Read-only slice metadata used by structural motion audits. */
  getChunkAuditSlices(chunkKey: string): Array<Record<string, unknown> & { material: THREE.Material }> {
    return this.batchPool.getChunkAuditSlices(chunkKey);
  }

  /** Conservative world bounds for a single live cell, used only by audit tooling. */
  getChunkAuditBounds(chunkKey: string): THREE.Box3 | null {
    const group = this.activeCells.get(chunkKey);
    if (!group) return null;
    group.updateMatrixWorld(true);
    const bounds = new THREE.Box3().setFromObject(group);
    return bounds.isEmpty() ? null : bounds;
  }

  getLivePoolAuditSummary(): ReturnType<CityBatchPool['getLivePoolAuditSummary']> {
    return this.batchPool.getLivePoolAuditSummary();
  }

  getPoolHealthSnapshot(): ReturnType<CityBatchPool['getPoolHealthSnapshot']> {
    return this.batchPool.getPoolHealthSnapshot();
  }

  getAllocatedChunkSlotCount(): number {
    return this.lifecycle.getAllocatedSlotCount();
  }

  /** Cached deterministic park lookup for allocation-free forward-corridor telemetry. */
  isParkCell(cx: number, cz: number): boolean {
    const key = cellKey(cx, cz);
    const cached = this.parkCellCache.get(key);
    if (cached !== undefined) return cached;
    const isPark = generateCell(cx, cz, this.config).isPark;
    this.parkCellCache.set(key, isPark);
    return isPark;
  }

  getPendingVisualCount(): number {
    let pending = this.pendingAddQueue.length + this.batchPool.getPendingUploadChunkCount();
    for (const key of this.chunkFadeProgress.keys()) {
      if (!this.batchPool.hasPendingUploadChunk(key)) pending++;
    }
    for (let i = 0; i < this.pendingRemoveQueue.length; i++) {
      const key = this.pendingRemoveQueue[i];
      if (!this.batchPool.hasPendingUploadChunk(key) && !this.chunkFadeProgress.has(key)) pending++;
    }
    return pending;
  }

  /** True when every non-park core cell in the spawn/near-car disk is committed. */
  isCoreShellCorridorReady(worldX: number, worldZ: number, radiusM = 120): boolean {
    const cellSize = getCellSize(this.config);
    const center = worldToCell(worldX, worldZ, this.config);
    const cellRadius = Math.ceil(radiusM / cellSize) + 1;
    const radiusSq = radiusM * radiusM;
    for (let dx = -cellRadius; dx <= cellRadius; dx++) {
      for (let dz = -cellRadius; dz <= cellRadius; dz++) {
        const cx = center.cx + dx;
        const cz = center.cz + dz;
        const cellX = cx * cellSize;
        const cellZ = cz * cellSize;
        const ox = cellX - worldX;
        const oz = cellZ - worldZ;
        if (ox * ox + oz * oz > radiusSq || this.isParkCell(cx, cz)) continue;
        if (!this.isChunkCommitted(cellKey(cx, cz))) return false;
      }
    }
    return true;
  }

  /** Number of committed active chunks with their complete near-detail tier mounted. */
  getCommittedDetailCellCount(): number {
    let count = 0;
    for (const key of this.activeCells.keys()) {
      const tier = this.batchPool.getChunkTier(key) ?? 0;
      if (this.lifecycle.isCommitted(key) && (tier & (TIER_PROPS | TIER_OUTER_DETAIL)) === (TIER_PROPS | TIER_OUTER_DETAIL) &&
          this.batchPool.getChunkUploadStats(key).pending === 0) count++;
    }
    return count;
  }

  /** Average full core+detail GPU payload for active chunks whose detail uploads completed. */
  getAverageCompleteChunkPayloadBytes(): number {
    let total = 0;
    let count = 0;
    for (const [key] of this.activeCells) {
      const tier = this.batchPool.getChunkTier(key) ?? 0;
      if ((tier & (TIER_PROPS | TIER_OUTER_DETAIL)) !== (TIER_PROPS | TIER_OUTER_DETAIL)) continue;
      if (this.batchPool.getChunkUploadStats(key).pending > 0) continue;
      total += this.batchPool.getChunkPayloadBytes(key);
      count++;
    }
    return count > 0 ? total / count : 0;
  }

  /** Motion-audit completeness for all cell centers in the forward near-car disk. */
  getMissingNearDetailCellCount(worldX: number, worldZ: number, forwardX: number, forwardZ: number, radiusM = 95): number {
    return this.getMissingNearDetailCellKeys(worldX, worldZ, forwardX, forwardZ, radiusM).length;
  }

  getMissingNearDetailCellKeys(worldX: number, worldZ: number, forwardX: number, forwardZ: number, radiusM = 95): string[] {
    const cellSize = getCellSize(this.config);
    const center = worldToCell(worldX, worldZ, this.config);
    const radiusCells = Math.ceil(radiusM / cellSize) + 1;
    const missing: string[] = [];
    for (let dxCell = -radiusCells; dxCell <= radiusCells; dxCell++) {
      for (let dzCell = -radiusCells; dzCell <= radiusCells; dzCell++) {
        const cx = center.cx + dxCell;
        const cz = center.cz + dzCell;
        const dx = cx * cellSize - worldX;
        const dz = cz * cellSize - worldZ;
        const distance = Math.hypot(dx, dz);
        if (distance > radiusM || dx * forwardX + dz * forwardZ < 0) continue;
        const key = cellKey(cx, cz);
        const tierMask = this.batchPool.getChunkTier(key) ?? 0;
        const pending = this.batchPool.getChunkUploadStats(key).pending;
        const reason = !this.activeCells.has(key) ? 'inactive'
          : !this.lifecycle.isCommitted(key) ? 'uncommitted'
            : (tierMask & (TIER_PROPS | TIER_OUTER_DETAIL)) !== (TIER_PROPS | TIER_OUTER_DETAIL) ? `detail-tier-${tierMask}`
              : pending > 0 ? `upload-pending-${pending}-dist-${Math.round(Math.hypot((this.activeCells.get(key)?.position.x ?? 0) - this.lastCamX, (this.activeCells.get(key)?.position.z ?? 0) - this.lastCamZ))}` : '';
        if (reason) missing.push(`${key}:${reason}`);
      }
    }
    return missing;
  }

  /** Read-only tier mask for audit telemetry; bits 1 and 2 are street props and facade/roof detail. */
  getChunkTierMask(key: string): number {
    return this.batchPool.getChunkTier(key) ?? 0;
  }

  getPendingCellQueueCount(): number {
    return this.pendingAddQueue.length + this.pendingRemoveQueue.length;
  }

  /** Read-only pending GPU upload distances for deterministic stream diagnostics. */
  getPendingUploadChunkSnapshot(cameraX: number, cameraZ: number): Array<{ key: string; distanceM: number; pending: number }> {
    const snapshot: Array<{ key: string; distanceM: number; pending: number }> = [];
    for (const [key, cell] of this.activeCells) {
      const pending = this.batchPool.getChunkUploadStats(key).pending;
      if (pending <= 0) continue;
      snapshot.push({ key, distanceM: Math.hypot(cell.position.x - cameraX, cell.position.z - cameraZ), pending });
    }
    return snapshot;
  }


  getPendingUploadChunkCount(): number {
    return this.getPendingUniqueUploadCount();
  }

  private getPendingUniqueUploadCount(): number {
    let pending = this.batchPool.getPendingUploadChunkCount();
    for (const key of this.chunkFadeProgress.keys()) {
      if (!this.batchPool.hasPendingUploadChunk(key)) pending++;
    }
    return pending;
  }

  getUrgentUploadChunkKey(): string | null {
    return this.urgentUploadChunkKey;
  }

  hasActiveCell(cx: number, cz: number): boolean {
    return this.activeCells.has(cellKey(cx, cz));
  }

  /**
   * Read-only chunk commit state for audits and HorizonImpostorManager.
   * Strictly true ONLY after N/N layers flushed and chunk atomically committed.
   */
  isChunkCommitted(key: string): boolean {
    return this.lifecycle.isCommitted(key);
  }

  /**
   * Audit-only hook: temporarily toggles a chunk's GPU slot visibility (`uChunkSlotVisible`)
   * without recycling its buffers so locked-pose Pre/Post captures isolate the exact chunk.
   */
  setChunkSlotVisibilityForAudit(key: string, visible: boolean): void {
    const slotId = this.lifecycle.getSlotId(key);
    if (slotId > 0) setChunkSlotVisible(slotId, visible);
  }

  /** Audit-only isolation also clears slots left by cells evicted before the capture. */
  setOnlyChunkSlotVisibleForAudit(key: string): void {
    for (let slotId = 1; slotId < MAX_CHUNK_SLOTS; slotId++) {
      setChunkSlotVisible(slotId, false);
    }
    const targetSlotId = this.lifecycle.getSlotId(key);
    if (targetSlotId > 0) setChunkSlotVisible(targetSlotId, true);
  }

  /** Read-only source and pooled render state for an explicit visual audit capture. */
  getAuditCellRenderState(key: string): Record<string, unknown> {
    const group = this.activeCells.get(key);
    const sourceMeshes: Array<Record<string, unknown>> = [];
    group?.traverse((object) => {
      const mesh = object as THREE.Mesh;
      if (!mesh.isMesh) return;
      const materials = (Array.isArray(mesh.material) ? mesh.material : [mesh.material]).map((material) => ({
        name: material.name,
        type: material.type,
        uuid: material.uuid,
        color: 'color' in material ? (material as THREE.Material & { color: THREE.Color }).color.toArray() : null,
        emissive: 'emissive' in material ? (material as THREE.Material & { emissive: THREE.Color }).emissive.toArray() : null,
        emissiveIntensity: 'emissiveIntensity' in material ? (material as THREE.Material & { emissiveIntensity: number }).emissiveIntensity : null,
        roughness: 'roughness' in material ? (material as THREE.Material & { roughness: number }).roughness : null,
        metalness: 'metalness' in material ? (material as THREE.Material & { metalness: number }).metalness : null,
        envMap: 'envMap' in material ? (material as THREE.Material & { envMap: THREE.Texture | null }).envMap?.name ?? null : null,
        envMapIntensity: 'envMapIntensity' in material ? (material as THREE.Material & { envMapIntensity: number }).envMapIntensity : null,
        toneMapped: material.toneMapped,
        fog: (material as THREE.Material & { fog?: boolean }).fog ?? null,
      }));
      const color = mesh.geometry.getAttribute('color');
      let colorRange: { min: number[]; max: number[]; count: number } | null = null;
      if (color) {
        const min = [Infinity, Infinity, Infinity];
        const max = [-Infinity, -Infinity, -Infinity];
        for (let i = 0; i < color.count; i++) {
          for (let c = 0; c < Math.min(3, color.itemSize); c++) {
            const value = color.getComponent(i, c);
            min[c] = Math.min(min[c], value);
            max[c] = Math.max(max[c], value);
          }
        }
        colorRange = { min, max, count: color.count };
      }
      sourceMeshes.push({ name: mesh.name, materials, attributes: Object.keys(mesh.geometry.attributes), colorRange,
        instanceCount: (mesh as THREE.InstancedMesh).isInstancedMesh ? (mesh as THREE.InstancedMesh).count : null });
    });
    return {
      key,
      sourceGroupPosition: group?.position.toArray() ?? null,
      sourceMeshes,
      pooledSlices: this.batchPool.getChunkAuditSlices(key).map(({ material, ...slice }) => ({
        ...slice,
        material: {
          name: material.name,
          type: material.type,
          uuid: material.uuid,
          toneMapped: material.toneMapped,
          fog: (material as THREE.Material & { fog?: boolean }).fog ?? null,
          userData: material.userData,
        },
      })),
    };
  }

  /** Source cell group retained for exact, single-cell visual A/B captures. */
  getSourceCellGroupForAudit(key: string): THREE.Group | null {
    return this.activeCells.get(key) ?? null;
  }

  /**
   * Read-only layer upload progress for the handoff filmstrip audit.
   */
  getChunkUploadProgress(key: string): {
    uploaded: number;
    total: number;
    pending: number;
    coreUploaded: number;
    coreTotal: number;
    corePending: number;
    committed: boolean;
    state: string;
    slotId: number;
    enqueuedFrame: number;
    distanceM: number;
    pendingRetiredClear: boolean;
    queuedFrame: number;
    cpuBuildFrame: number;
    gpuUploadStartFrame: number;
    coreReadyFrame: number;
    detailReadyFrame: number;
    lod1HideFrame: number;
    enteredCloseRangeFrame: number;
  } {
    const stats = this.batchPool.getChunkUploadStats(key);
    const coreStats = this.batchPool.getChunkCategoryUploadStats(key, 0);
    const total = Math.max(1, stats.total);
    const uploaded = Math.min(total, stats.flushed);
    const committed = this.lifecycle.isCommitted(key);
    const cell = this.activeCells.get(key);
    const distanceM = cell ? Math.hypot(cell.position.x - this.lastCamX, cell.position.z - this.lastCamZ) : Number.POSITIVE_INFINITY;
    return {
      uploaded,
      total,
      pending: stats.pending,
      coreUploaded: coreStats.flushed,
      coreTotal: coreStats.total,
      corePending: coreStats.pending,
      committed,
      state: this.lifecycle.getState(key),
      slotId: this.lifecycle.getSlotId(key),
      enqueuedFrame: this.enqueueFrameByKey.get(key) ?? -1,
      distanceM,
      pendingRetiredClear: this.batchPool.hasPendingRetiredSlotsForKey(key),
      queuedFrame: this.queuedFrameByKey.get(key) ?? -1,
      cpuBuildFrame: this.enqueueFrameByKey.get(key) ?? -1,
      gpuUploadStartFrame: this.uploadStartFrameByKey.get(key) ?? -1,
      coreReadyFrame: this.coreReadyFrameByKey.get(key) ?? -1,
      detailReadyFrame: this.detailReadyFrameByKey.get(key) ?? -1,
      lod1HideFrame: this.handoffFrameByKey.get(key) ?? -1,
      enteredCloseRangeFrame: this.enteredCloseRangeFrameByKey.get(key) ?? -1,
    };
  }

  takeUploadedBufferBytes(): number {
    const bytes = this.pendingUploadBytes;
    this.pendingUploadBytes = 0;
    return bytes;
  }

  setUploadDiagnosticsEnabled(enabled: boolean): void {
    this.batchPool.setUploadDiagnosticsEnabled(enabled);
  }

  takeUploadDiagnostics(): Array<{ buffer: string; bytes: number }> {
    return this.batchPool.takeUploadDiagnostics();
  }

  /** Actual city attribute bytes flushed so far in the current rendered frame. */
  getFrameUploadedBufferBytes(): number {
    return this.pendingUploadBytes;
  }

  hasActiveFade(): boolean {
    return this.chunkFadeProgress.size > 0 || this.detailArrivalProgress.size > 0;
  }

  hasPendingUpdates(): boolean {
    return (
      this.pendingAddQueue.length > 0 ||
      this.pendingRemoveQueue.length > 0 ||
      this.pendingTierQueue.length > 0 ||
      (this.deferredCellAdds && this.pendingAddQueue.length === 0 &&
        this.getPendingUniqueUploadCount() < MAX_PENDING_VISUAL_CHUNKS)
    );
  }

  getCellFades(): ReadonlyMap<string, number> {
    return this.cellFades;
  }

  /**
   * Returns ONLY cell keys that have completed N/N layer uploads AND atomically committed
   * (zero allocations per frame via cached Set). Impostors MUST remain visible for any
   * STAGING or READY chunk.
   */
  getActiveCellKeys(): ReadonlySet<string> {
    this.lifecycle.fillCommittedKeys(this.committedKeysCache);
    if (CITY_CONFIG.streaming.chunkShellDitherEnabled && this.chunkFadeProgress.size > 0) {
      for (const fadingKey of this.chunkFadeProgress.keys()) {
        this.committedKeysCache.delete(fadingKey);
      }
    }
    return this.committedKeysCache;
  }

  getChunkStats(): { visible: number; total: number } {
    const total = this.activeCells.size;
    return {
      visible: CITY_CONFIG.streaming.frustumCullChunks ? this.visibleChunks : total,
      total,
    };
  }

  /**
   * Returns world-space positions of mounted streetlamp luminaires (`y ~ 5.4m`)
   * for the pooled shadowless StreetLightPool manager.
   */
  getStreetlampWorldPositions(): THREE.Vector3[] {
    const out: THREE.Vector3[] = [];
    const mat = new THREE.Matrix4();
    const pos = new THREE.Vector3();
    const quat = new THREE.Quaternion();
    const scale = new THREE.Vector3();
    const offset = new THREE.Vector3();

    this.batchPool.group.traverse((obj) => {
      if (!(obj instanceof THREE.InstancedMesh) || obj.name !== 'prop-lamp-lens') return;
      for (let i = 0; i < obj.count; i++) {
        obj.getMatrixAt(i, mat);
        mat.decompose(pos, quat, scale);
        // Cobra-head diffuser sits +1.12m forward along lamp +Z, +5.38m up.
        offset.set(0, 5.38, 1.12).applyQuaternion(quat);
        out.push(pos.clone().add(offset));
      }
    });
    return out;
  }

  /**
   * Evaluates camera frustum against precomputed chunk world Box3 bounds
   * (zero allocations per frame) with a 1.2 * chunkSize safety radius around camera.
   */
  updateFrustum(camera: THREE.Camera): void {
    const total = this.activeCells.size;
    if (!CITY_CONFIG.streaming.frustumCullChunks || total === 0) {
      this.frustumVisibleCellScratch.clear();
      for (const key of this.activeCells.keys()) {
        this.frustumVisibleCellScratch.add(key);
        const slotId = this.lifecycle.getSlotId(key);
        if (slotId > 0) setChunkSlotFrustumVisible(slotId, true);
      }
      this.publishFrustumVisibleCellKeys();
      this.visibleChunks = total;
      return;
    }

    camera.updateMatrixWorld();
    this.projScreenMatrix.multiplyMatrices(
      camera.projectionMatrix,
      camera.matrixWorldInverse,
    );
    this.frustum.setFromProjectionMatrix(this.projScreenMatrix);

    const safetyDistSq = Math.pow(getCellSize(this.config) * 1.2, 2);
    const camX = camera.position.x;
    const camZ = camera.position.z;
    let count = 0;

    for (const [key, cell] of this.activeCells.entries()) {
      const dx = cell.position.x - camX;
      const dz = cell.position.z - camZ;
      const bounds = this.cellBounds.get(key);
      const inFrustum = dx * dx + dz * dz <= safetyDistSq || !bounds || this.frustum.intersectsBox(bounds);
      if (inFrustum) this.frustumVisibleCellScratch.add(key);
      const slotId = this.lifecycle.getSlotId(key);
      if (slotId > 0) setChunkSlotFrustumVisible(slotId, inFrustum);
      if (inFrustum) count += 1;
    }
    this.publishFrustumVisibleCellKeys();
    this.visibleChunks = count;
  }

  /** Reuse two sets and notify merged pools only when a cell crosses the main frustum. */
  private publishFrustumVisibleCellKeys(): void {
    let changed = this.lastFrustumVisibleCellKeys.size !== this.frustumVisibleCellScratch.size;
    if (!changed) {
      for (const key of this.frustumVisibleCellScratch) {
        if (!this.lastFrustumVisibleCellKeys.has(key)) {
          changed = true;
          break;
        }
      }
    }
    if (changed) {
      this.batchPool.setFrustumVisibleChunks(this.frustumVisibleCellScratch);
      const previous = this.lastFrustumVisibleCellKeys;
      this.lastFrustumVisibleCellKeys = this.frustumVisibleCellScratch;
      this.frustumVisibleCellScratch = previous;
    }
    this.frustumVisibleCellScratch.clear();
  }

  /** Returns the active chunk keys currently inside the camera frustum. */
  getFrustumVisibleCellKeysForAudit(): ReadonlySet<string> {
    return this.lastFrustumVisibleCellKeys;
  }

  /** Returns a copy of a chunk's conservative world-space AABB for culling tests. */
  getCellBoundsForAudit(key: string): THREE.Box3 | undefined {
    const bounds = this.cellBounds.get(key);
    return bounds ? bounds.clone() : undefined;
  }

  /**
   * Returns one representative source cell group for single-building overlap checks.
   */
  getFirstCellGroup(): THREE.Group | undefined {
    return this.activeCells.values().next().value;
  }

  /** Applies live shader/material uniforms and mesh visibility toggles with zero rebuild. */
  applyLiveConfig(): void {
    this.builder.applyLiveConfig();
    this.batchPool.applyVisibility((obj) => this.applyBatchVisibility(obj));
  }

  private applyBatchVisibility(obj: THREE.Object3D): void {
    if (obj.name.startsWith('interior-windows-')) {
      // Generated room occupancy is evaluated from the shared shader uniforms.
      obj.visible = CITY_CONFIG.interiors.enabled;
    } else if (obj.name === 'prop-lamp-pool') {
      obj.visible = CITY_CONFIG.streetscape.enabled && CITY_CONFIG.streetscape.lightPoolsEnabled;
    } else if (obj.name === 'prop-lamp-cone') {
      obj.visible = CITY_CONFIG.streetscape.enabled && CITY_CONFIG.streetscape.volumetricCones;
    } else if (obj.name === 'prop-faa-beacon') {
      obj.visible = CITY_CONFIG.crowns.faaBeaconsEnabled;
    } else if (obj.name === 'prop-car-contact-shadow') {
      obj.visible =
        CITY_CONFIG.streetscape.enabled &&
        CITY_CONFIG.streetscape.parkedCarsEnabled &&
        CITY_CONFIG.ultraRealism.carContactShadows;
    }
  }

  /** Clears and rebuilds all active cells using the latest CITY_CONFIG parameters. */
  rebuildAll(worldX: number, worldZ: number): void {
    this.urgentUploadChunkKey = null;
    this.tierUploadInFlightKey = null;
    this.pendingUploadBytes = 0;
    this.builder.rebuildCaches();
    this.lifecycle.clear();
    this.pendingLifecycleReleases.clear();
    this.batchPool.clear(this.propSlotMap, this.chunkFadeBuffers);
    for (const cellGroup of this.activeCells.values()) {
      this.builder.disposeCell(cellGroup);
    }
    this.activeCells.clear();
    this.cellFades.clear();
    this.chunkFadeProgress.clear();
    this.fadeKeys.length = 0;
    this.fadeCursor = 0;
    this.cellBounds.clear();
    this.pendingAddQueue.length = 0;
    this.pendingRemoveQueue.length = 0;
    this.pendingTierQueue.length = 0;
    this.enqueueFrameByKey.clear();
    this.queuedFrameByKey.clear();
    this.enteredCloseRangeFrameByKey.clear();
    this.uploadStartFrameByKey.clear();
    this.coreReadyFrameByKey.clear();
    this.detailReadyFrameByKey.clear();
    this.handoffFrameByKey.clear();
    this.lastCenterKey = null;
    this.update(worldX, worldZ);
    this.applyLiveConfig();
  }

  dispose(): void {
    this.lifecycle.clear();
    this.pendingLifecycleReleases.clear();
    this.batchPool.dispose(this.propSlotMap, this.chunkFadeBuffers);
    for (const cellGroup of this.activeCells.values()) {
      this.builder.disposeCell(cellGroup);
    }
    this.activeCells.clear();
    this.cellFades.clear();
    this.chunkFadeProgress.clear();
    this.fadeKeys.length = 0;
    this.fadeCursor = 0;
    this.cellBounds.clear();
    this.pendingAddQueue.length = 0;
    this.pendingRemoveQueue.length = 0;
    this.pendingTierQueue.length = 0;
    this.enqueueFrameByKey.clear();
    this.queuedFrameByKey.clear();
    this.enteredCloseRangeFrameByKey.clear();
    this.uploadStartFrameByKey.clear();
    this.coreReadyFrameByKey.clear();
    this.detailReadyFrameByKey.clear();
    this.handoffFrameByKey.clear();
    this.builder.dispose();
  }

  private batchCutoffs(): {
    maxDistSq: number;
    maxOuterSq: number;
    maxPropExitSq: number;
    maxOuterExitSq: number;
    parkedCarSq: number;
  } {
    const propRadius = Math.max(0, CITY_CONFIG.streaming.streetDetailRadius);
    const outerRadius = Math.max(0, CITY_CONFIG.streaming.outerDetailRadius);
    const parkedCarRadius = Math.max(0, CITY_CONFIG.streaming.parkedCarRenderRadius);
    const detailPrestageRadius = Math.max(
      propRadius,
      outerRadius,
      CITY_CONFIG.streaming.detailFadeFar + DETAIL_UPLOAD_PRESTAGE_M,
    );
    return {
      maxDistSq: detailPrestageRadius ** 2,
      maxOuterSq: detailPrestageRadius ** 2,
      maxPropExitSq: (propRadius + DETAIL_TIER_HYSTERESIS_M) ** 2,
      maxOuterExitSq: (outerRadius + DETAIL_TIER_HYSTERESIS_M) ** 2,
      parkedCarSq: parkedCarRadius ** 2,
    };
  }

  private computeTierMask(
    distSq: number,
    maxDistSq: number,
    maxOuterSq: number,
    parkedCarSq: number,
    previousTier = 0,
    maxPropExitSq = maxDistSq,
    maxOuterExitSq = maxOuterSq,
  ): number {
    let mask = 0;
    if (distSq <= maxDistSq || ((previousTier & TIER_PROPS) !== 0 && distSq <= maxPropExitSq)) mask |= TIER_PROPS;
    if (distSq <= maxOuterSq || ((previousTier & TIER_OUTER_DETAIL) !== 0 && distSq <= maxOuterExitSq)) mask |= TIER_OUTER_DETAIL;
    if (distSq <= parkedCarSq) mask |= TIER_PARKED_CARS;
    return mask;
  }

  /**
   * Single-owner in-place prop update: moves the EXACT original InstancedMesh slot(s)
   * directly (zero cloned meshes!) and remembers the override across chunk repacks.
   */
  updateDynamicProp(propUid: string, matrix: THREE.Matrix4): boolean {
    let cached = this.displacedProps.get(propUid);
    if (!cached) {
      cached = new THREE.Matrix4();
      this.displacedProps.set(propUid, cached);
    }
    cached.copy(matrix);

    const refs = this.propSlotMap.get(propUid);
    if (!refs || refs.length === 0) return false;
    for (let i = 0; i < refs.length; i++) {
      const r = refs[i];
      r.mesh.setMatrixAt(r.index, r.isShadow ? this.zeroScaleMat : matrix);
      markDirtyUpdateRange(r.mesh.instanceMatrix, r.index * 16, 16, 16);
    }
    return true;
  }

  /** True only after the static coupe instance is resident and its category upload completed. */
  hasReadyParkedCarVisual(propUid: string): boolean {
    return hasReadyParkedCarVisualSlot(this.propSlotMap.get(propUid), this.parkedCarChunkUploadPending);
  }

  /** Clears all displaced/broken prop overrides and restores affected chunks in place. */
  resetDisplacedProps(): void {
    const affected = new Set<string>();
    for (const uid of this.displacedProps.keys()) {
      const seed = uid.split(':')[0];
      for (const [key, cell] of this.activeCells) {
        if (String(cell.userData.seed ?? '') === seed || key.includes(seed)) {
          affected.add(key);
        }
      }
    }
    this.displacedProps.clear();
      const { maxDistSq, maxOuterSq, maxPropExitSq, maxOuterExitSq, parkedCarSq } = this.batchCutoffs();
    for (const key of this.activeCells.keys()) {
      if (affected.size > 0 && !affected.has(key)) continue;
      const cell = this.activeCells.get(key)!;
      const dx = cell.position.x - this.lastCamX;
      const dz = cell.position.z - this.lastCamZ;
        const oldTier = this.batchPool.getChunkTier(key) ?? 0;
        const tier = this.computeTierMask(dx * dx + dz * dz, maxDistSq, maxOuterSq, parkedCarSq, oldTier, maxPropExitSq, maxOuterExitSq);
      this.batchPool.removeChunk(key, this.propSlotMap, this.chunkFadeBuffers);
      this.batchPool.setChunk(
        key,
        cell,
        tier,
        this.cellFades.get(key) ?? 1,
        this.displacedProps,
        this.propSlotMap,
        this.chunkFadeBuffers,
        this.lifecycle.getSlotId(key),
      );
    }
    this.batchPool.flushDirtyUploads(Number.POSITIVE_INFINITY);
  }
}
