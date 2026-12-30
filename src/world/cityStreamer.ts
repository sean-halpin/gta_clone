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
  DEFAULT_HYSTERESIS_M,
  computeStagingLeadDistance,
} from './chunkLifecycle';
import { setChunkSlotVisible } from '../lighting/analyticNightLighting';
import { markDirtyUpdateRange } from './chunkSlotPool';
import { CityCellBuilder } from './cityBuilder';
import { type CityConfig, getCellSize } from './config';
import { cellKey, diffCells, generateCell, parseCellKey, worldToCell } from './cityLayout';

const URGENT_CITY_UPLOAD_BUDGET_BYTES = 256 * 1024;
const BACKGROUND_CITY_UPLOAD_BUDGET_BYTES = 64 * 1024;

/**
 * Streams a bounded window of procedurally generated city cells around a world position.
 * Source cell groups are stored off-scene and uploaded incrementally per-chunk into persistent
 * GPU pools (`CityBatchPool`). Unchanged chunks never move, re-bake, or re-upload.
 */
export class CityStreamer {
  readonly group = new THREE.Group();
  private readonly config: CityConfig;
  private readonly builder: CityCellBuilder;
  private readonly batchPool = new CityBatchPool();
  private readonly activeCells = new Map<string, THREE.Group>();
  private readonly chunkFadeProgress = new Map<string, number>();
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
  private readonly committedKeysCache = new Set<string>();
  private lastCenterKey: string | null = null;
  private lastCamX = 0;
  private lastCamZ = 0;
  private lastSpeedMs = 0;
  private visibleChunks = 0;
  lastChunkGenMs = 0;
  lastBatchRebuildMs = 0;
  lastCommitDistM = 0;
  private pendingUploadBytes = 0;

  // Reusable frustum culling scratch objects (zero per-frame allocations).
  private readonly frustum = new THREE.Frustum();
  private readonly projScreenMatrix = new THREE.Matrix4();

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
  update(worldX: number, worldZ: number, priorityX = worldX, priorityZ = worldZ): boolean {
    this.lastCamX = worldX;
    this.lastCamZ = worldZ;
    const center = worldToCell(worldX, worldZ, this.config);
    const centerKey = cellKey(center.cx, center.cz);
    this.lastChunkGenMs = 0;
    this.lastBatchRebuildMs = 0;
    this.lifecycle.advanceFrame();
    const leadX = priorityX - worldX;
    const leadZ = priorityZ - worldZ;
    const leadLen = Math.hypot(leadX, leadZ);
    this.lastSpeedMs = leadLen * 2.0;
    const fwdX = leadLen > 0.5 ? leadX / leadLen : 0;
    const fwdZ = leadLen > 0.5 ? leadZ / leadLen : 0;
    const hasForwardDir = leadLen > 0.5;
    const swapDistM = Math.min(CITY_CONFIG.fogSync.fogFar, CITY_CONFIG.streaming.chunkLoadRadius);
    // Velocity look-ahead lead: baseLead + speedMps * 0.45s so chunks hit READY before swapDist at 200-400 km/h.
    const stagingLeadM = computeStagingLeadDistance(
      this.lastSpeedMs,
      38,
      Math.max(60, Math.min(95, 38 + this.lastSpeedMs * 0.45)),
    );

    if (centerKey !== this.lastCenterKey) {
      this.lastCenterKey = centerKey;

      const desiredRadius = computeEffectiveChunkRadius(
        getCellSize(this.config),
        swapDistM + stagingLeadM,
        {
          lockLoadRadiusToFog: CITY_CONFIG.streaming.lockLoadRadiusToFog,
          chunkLoadRadius: swapDistM + stagingLeadM,
          maxCells: this.config.viewRadius + 1,
        },
      );

      const desiredCoords: Array<{ cx: number; cz: number }> = [];
      for (let dx = -desiredRadius.loadRadiusCells; dx <= desiredRadius.loadRadiusCells; dx++) {
        for (let dz = -desiredRadius.loadRadiusCells; dz <= desiredRadius.loadRadiusCells; dz++) {
          desiredCoords.push({ cx: center.cx + dx, cz: center.cz + dz });
        }
      }

      const activeKeys = new Set(this.activeCells.keys());
      const { toAdd } = diffCells(activeKeys, desiredCoords);
      // Frustum-prioritized staging queue: in-frustum chunks along the camera look ray closest
      // to the swap boundary ALWAYS stage first; out-of-frustum / behind-camera chunks defer.
      this.pendingAddQueue.length = 0;
      const cellSize = getCellSize(this.config);
      const scoreChunk = (cx: number, cz: number): number => {
        const dx = cx * cellSize - worldX;
        const dz = cz * cellSize - worldZ;
        const dist = Math.hypot(dx, dz);
        if (!hasForwardDir || dist < 1e-3) return dist;
        const dot = (dx * fwdX + dz * fwdZ) / dist;
        // Forward cone (~70 deg half-angle) gets top priority (-10000), ranked closest to swap boundary first.
        if (dot >= 0.35) {
          return -10000 + Math.abs(dist - swapDistM) * 0.6 + dist * 0.4 - dot * 30;
        }
        return dist + (1 - dot) * 80;
      };
      toAdd.sort((a, b) => scoreChunk(a.cx, a.cz) - scoreChunk(b.cx, b.cz));
      for (let i = 0; i < toAdd.length; i++) {
        const c = toAdd[i];
        this.pendingAddQueue.push({ cx: c.cx, cz: c.cz, key: cellKey(c.cx, c.cz) });
      }

      // Hysteresis unload buffer prevents rapid mount/unmount thrashing at chunk boundaries.
      this.pendingRemoveQueue.length = 0;
      for (const key of activeKeys) {
        const { cx, cz } = parseCellKey(key);
        const distCells = Math.max(Math.abs(cx - center.cx), Math.abs(cz - center.cz));
        if (distCells > desiredRadius.unloadRadiusCells) {
          this.pendingRemoveQueue.push(key);
        }
      }

      // Queue existing chunks whose distance tier changed (closest first).
      const { maxDistSq, maxOuterSq, parkedCarSq } = this.batchCutoffs();
      const tierCandidates: Array<{ key: string; distSq: number }> = [];
      for (const [key, cell] of this.activeCells) {
        const dx = cell.position.x - worldX;
        const dz = cell.position.z - worldZ;
        const dSq = dx * dx + dz * dz;
        const tier = this.computeTierMask(dSq, maxDistSq, maxOuterSq, parkedCarSq);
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
        this.lifecycle.release(key);
        this.batchPool.removeChunk(
          key,
          this.propSlotMap,
          this.chunkFadeBuffers,
        );
        this.builder.disposeCell(cellGroup);
        this.activeCells.delete(key);
        this.cellFades.delete(key);
        this.chunkFadeProgress.delete(key);
        this.cellBounds.delete(key);
        changed = true;
      }
      removed += 1;
    }

    // Amortize entering chunk generation (2 chunks/frame when moving fast so ahead chunks hit READY before swapDist).
    const halfCell = getCellSize(this.config) * 0.5;
    const { maxDistSq, maxOuterSq, parkedCarSq } = this.batchCutoffs();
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
      this.cellBounds.set(
        cellData.key,
        new THREE.Box3(
          new THREE.Vector3(cellData.centerX - halfCell, 0, cellData.centerZ - halfCell),
          new THREE.Vector3(cellData.centerX + halfCell, 150, cellData.centerZ + halfCell),
        ),
      );
      const startFade = !isInitialLoad && CITY_CONFIG.streaming.ditherFadeEnabled ? 0.0 : 1.0;
      this.cellFades.set(cellData.key, startFade);
      if (startFade === 0) this.chunkFadeProgress.set(cellData.key, 0);

      const p0 = performance.now();
      const dx = cellGroup.position.x - worldX;
      const dz = cellGroup.position.z - worldZ;
      const distM = Math.hypot(dx, dz);
      const tier = this.computeTierMask(dx * dx + dz * dz, maxDistSq, maxOuterSq, parkedCarSq);
      // Deterministic radial jitter (+/-12m) breaks up straight rectangular chunk commit lines.
      const cellHash = Math.abs((coord.cx * 73856093) ^ (coord.cz * 19349663)) % 25;
      const radialUpgradeDistM = Math.max(40, swapDistM + (cellHash - 12));
      const lcEntry = this.lifecycle.beginStaging(cellData.key, radialUpgradeDistM, 1, {
        startCommitted: isInitialLoad && distM <= radialUpgradeDistM,
        hysteresisM: DEFAULT_HYSTERESIS_M,
      });
      this.batchPool.setChunk(
        cellData.key,
        cellGroup,
        tier,
        startFade,
        this.displacedProps,
        this.propSlotMap,
        this.chunkFadeBuffers,
        lcEntry.slotId,
      );
      const stats = this.batchPool.getChunkUploadStats(cellData.key);
      this.lifecycle.setLayerCount(cellData.key, Math.max(1, stats.total));
      if (stats.pending === 0) {
        this.lifecycle.markReady(cellData.key);
      }
      poolTimeMs += performance.now() - p0;
      added += 1;
      changed = true;
    }

    // Re-bake up to 2 existing chunks per frame whose distance tier changed (e.g. entered parkedCarRenderRadius).
    if (!isInitialLoad && this.pendingTierQueue.length > 0) {
      const maxTierUpdates = added > 0 ? 1 : 2;
      let updated = 0;
      const p0 = performance.now();
      while (this.pendingTierQueue.length > 0 && updated < maxTierUpdates) {
        const key = this.pendingTierQueue.shift()!;
        const cellGroup = this.activeCells.get(key);
        if (!cellGroup) continue;
        const dx = cellGroup.position.x - worldX;
        const dz = cellGroup.position.z - worldZ;
        const tier = this.computeTierMask(dx * dx + dz * dz, maxDistSq, maxOuterSq, parkedCarSq);
        if (this.batchPool.getChunkTier(key) !== tier) {
          const fadeVal = this.chunkFadeProgress.has(key) ? (this.cellFades.get(key) ?? 1) : 1;
          const slotId = this.lifecycle.getSlotId(key);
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
          updated += 1;
          changed = true;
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
    if (isInitialLoad) {
      flushedUploadBytes += this.batchPool.flushDirtyUploads(Number.POSITIVE_INFINITY, (key) => {
        this.lifecycle.markReady(key);
      });
    }

    // Atomic Stage-Hidden -> Commit / Hysteresis Downgrade check for all active chunks.
    // Any STAGING chunk within <= 115m gets immediate urgent flush so dead-ahead chunks NEVER commit late.
    let commitChanged = false;
    for (const [key, cell] of this.activeCells) {
      const distM = Math.hypot(cell.position.x - worldX, cell.position.z - worldZ);
      if (distM <= 115 && this.lifecycle.getState(key) === 'STAGING') {
        const remainingUploadBudget = Math.max(0, URGENT_CITY_UPLOAD_BUDGET_BYTES - flushedUploadBytes);
        flushedUploadBytes += this.batchPool.flushChunkUploads(
          key,
          (k) => this.lifecycle.markReady(k),
          remainingUploadBudget,
        );
      }
      const stats = this.batchPool.getChunkUploadStats(key);
      if (stats.pending === 0 && this.lifecycle.getState(key) === 'STAGING') {
        this.lifecycle.markReady(key);
      }
      if (this.lifecycle.tryCommit(key, distM)) {
        this.lastCommitDistM = Math.round(distM);
        commitChanged = true;
      } else if (this.lifecycle.shouldDowngrade(key, distM)) {
        this.lifecycle.demoteToReady(key);
        commitChanged = true;
      }
    }
    if (!isInitialLoad) {
      const queued = this.batchPool.getPendingUploadCount();
      const remainingUploadBudget = Math.min(
        BACKGROUND_CITY_UPLOAD_BUDGET_BYTES,
        Math.max(0, URGENT_CITY_UPLOAD_BUDGET_BYTES - flushedUploadBytes),
      );
      if (queued > 0 && remainingUploadBudget > 0) {
        // Flush dead-ahead atomic chunks first, then spend the remaining shared-frame budget on background cells.
        const budget = Math.min(12, Math.max(6, Math.ceil(queued / 4)));
        flushedUploadBytes += this.batchPool.flushDirtyUploads(
          budget,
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
  updateFade(dt: number): boolean {
    if (dt <= 0 || this.chunkFadeProgress.size === 0) return false;
    const configuredDuration = CITY_CONFIG.streaming.chunkFadeDuration;
    const duration = Number.isFinite(configuredDuration) ? Math.max(0.05, configuredDuration) : 2;
    const step = CITY_CONFIG.streaming.ditherFadeEnabled ? dt / duration : 1;
    let anyFinished = false;

    for (const [key, progress] of this.chunkFadeProgress) {
      const next = Math.min(1, progress + step);
      const finished = next >= 1 - 1e-9;
      // Preserve the full ramp before crossing the shared 0.999 handoff threshold.
      const fade = finished ? 1 : Math.fround(0.9989999 * THREE.MathUtils.smoothstep(next, 0, 1));
      if (fade !== this.cellFades.get(key)) {
        this.cellFades.set(key, fade);
        const ranges = this.chunkFadeBuffers.get(key);
        if (ranges) {
          for (const { attribute, start, end } of ranges) {
            (attribute.array as Float32Array).fill(fade, start, end);
            markDirtyUpdateRange(attribute, start, end - start);
            this.pendingUploadBytes += (end - start) * attribute.array.BYTES_PER_ELEMENT;
            this.dirtyFadeAttributes.add(attribute);
          }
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

    for (const attribute of this.dirtyFadeAttributes) attribute.needsUpdate = true;
    this.dirtyFadeAttributes.clear();
    return anyFinished;
  }

  getActiveCellCount(): number {
    return this.activeCells.size;
  }

  getPendingVisualCount(): number {
    return this.pendingAddQueue.length + this.pendingRemoveQueue.length;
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

  /**
   * Read-only layer upload progress for the handoff filmstrip audit.
   */
  getChunkUploadProgress(key: string): { uploaded: number; total: number; committed: boolean } {
    const stats = this.batchPool.getChunkUploadStats(key);
    const total = Math.max(1, stats.total);
    const uploaded = Math.min(total, stats.flushed);
    const committed = this.lifecycle.isCommitted(key);
    return { uploaded, total, committed };
  }

  takeUploadedBufferBytes(): number {
    const bytes = this.pendingUploadBytes;
    this.pendingUploadBytes = 0;
    return bytes;
  }

  hasActiveFade(): boolean {
    return this.chunkFadeProgress.size > 0;
  }

  hasPendingUpdates(): boolean {
    return (
      this.pendingAddQueue.length > 0 ||
      this.pendingRemoveQueue.length > 0 ||
      this.pendingTierQueue.length > 0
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
      if (dx * dx + dz * dz <= safetyDistSq) {
        count += 1;
        continue;
      }
      const bounds = this.cellBounds.get(key);
      if (!bounds || this.frustum.intersectsBox(bounds)) {
        count += 1;
      }
    }
    this.visibleChunks = count;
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
    this.builder.rebuildCaches();
    this.lifecycle.clear();
    this.batchPool.clear(this.propSlotMap, this.chunkFadeBuffers);
    for (const cellGroup of this.activeCells.values()) {
      this.builder.disposeCell(cellGroup);
    }
    this.activeCells.clear();
    this.cellFades.clear();
    this.chunkFadeProgress.clear();
    this.cellBounds.clear();
    this.pendingAddQueue.length = 0;
    this.pendingRemoveQueue.length = 0;
    this.pendingTierQueue.length = 0;
    this.lastCenterKey = null;
    this.update(worldX, worldZ);
    this.applyLiveConfig();
  }

  dispose(): void {
    this.lifecycle.clear();
    this.batchPool.dispose(this.propSlotMap, this.chunkFadeBuffers);
    for (const cellGroup of this.activeCells.values()) {
      this.builder.disposeCell(cellGroup);
    }
    this.activeCells.clear();
    this.cellFades.clear();
    this.chunkFadeProgress.clear();
    this.cellBounds.clear();
    this.pendingAddQueue.length = 0;
    this.pendingRemoveQueue.length = 0;
    this.pendingTierQueue.length = 0;
    this.builder.dispose();
  }

  private batchCutoffs(): { maxDistSq: number; maxOuterSq: number; parkedCarSq: number } {
    // Pad both street prop and outer detail CPU cutoffs by outerDetailPadding (>= 60m,
    // covering ~27m chunk bounding radius + ~27m diagonal cell travel slack between rebuilds)
    // so every detail mesh mounts while still 100% dithered out.
    const pad = Math.max(0, CITY_CONFIG.streaming.outerDetailPadding);
    const ditherCeiling = CITY_CONFIG.streaming.detailFadeFar + pad;
    const effectivePropRadius = CITY_CONFIG.streaming.smoothDetailDither
      ? Math.max(CITY_CONFIG.streaming.streetDetailRadius, ditherCeiling)
      : CITY_CONFIG.streaming.streetDetailRadius;
    const effectiveOuterRadius = CITY_CONFIG.streaming.smoothDetailDither
      ? Math.max(CITY_CONFIG.streaming.outerDetailRadius, ditherCeiling)
      : CITY_CONFIG.streaming.outerDetailRadius;
    const parkedCarRadius = Math.max(0, CITY_CONFIG.streaming.parkedCarRenderRadius);
    return {
      maxDistSq: effectivePropRadius ** 2,
      maxOuterSq: effectiveOuterRadius ** 2,
      parkedCarSq: parkedCarRadius ** 2,
    };
  }

  private computeTierMask(
    distSq: number,
    maxDistSq: number,
    maxOuterSq: number,
    parkedCarSq: number,
  ): number {
    let mask = 0;
    if (distSq <= maxDistSq) mask |= TIER_PROPS;
    if (distSq <= maxOuterSq) mask |= TIER_OUTER_DETAIL;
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
      markDirtyUpdateRange(r.mesh.instanceMatrix, r.index * 16, 16);
    }
    return true;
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
    const { maxDistSq, maxOuterSq, parkedCarSq } = this.batchCutoffs();
    for (const key of this.activeCells.keys()) {
      if (affected.size > 0 && !affected.has(key)) continue;
      const cell = this.activeCells.get(key)!;
      const dx = cell.position.x - this.lastCamX;
      const dz = cell.position.z - this.lastCamZ;
      const tier = this.computeTierMask(dx * dx + dz * dz, maxDistSq, maxOuterSq, parkedCarSq);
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
