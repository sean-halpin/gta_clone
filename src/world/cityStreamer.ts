import * as THREE from 'three';
import { CITY_CONFIG } from '../config/cityConfig';
import { computeEffectiveChunkRadius } from '../utils/spatialHash';
import {
  buildGlobalInstancedBatches,
  type ChunkFadeBufferRange,
  disposeGlobalInstancedBatches,
  type PropSlotRef,
} from './cityBatcher';
import { CityCellBuilder } from './cityBuilder';
import { type CityConfig, getCellSize } from './config';
import { cellKey, diffCells, generateCell, parseCellKey, worldToCell } from './cityLayout';

/**
 * Streams a bounded window of procedurally generated city cells around a world position.
 * Source cell groups are stored off-scene and collapsed into ONE global InstancedMesh per
 * unique (geometry, material) key so total WebGL draw calls stay strictly under 150.
 */
export class CityStreamer {
  readonly group = new THREE.Group();
  private readonly config: CityConfig;
  private readonly builder: CityCellBuilder;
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
  private batchGroup: THREE.Group | null = null;
  private lastCenterKey: string | null = null;
  private lastCamX = 0;
  private lastCamZ = 0;
  private visibleChunks = 0;
  private needsBatchSync = false;
  lastChunkGenMs = 0;
  lastBatchRebuildMs = 0;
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

    if (centerKey !== this.lastCenterKey) {
      this.lastCenterKey = centerKey;

      const desiredRadius = computeEffectiveChunkRadius(
        getCellSize(this.config),
        Math.min(CITY_CONFIG.fogSync.fogFar, CITY_CONFIG.streaming.chunkLoadRadius),
        {
          lockLoadRadiusToFog: CITY_CONFIG.streaming.lockLoadRadiusToFog,
          chunkLoadRadius: CITY_CONFIG.streaming.chunkLoadRadius,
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
      // Queue entering chunks sorted closest to camera first so horizon ahead fills smoothly.
      this.pendingAddQueue.length = 0;
      const cellSize = getCellSize(this.config);
      toAdd.sort((a, b) => {
        const da = Math.hypot(a.cx * cellSize - priorityX, a.cz * cellSize - priorityZ);
        const db = Math.hypot(b.cx * cellSize - priorityX, b.cz * cellSize - priorityZ);
        return da - db;
      });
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
    }

    const isInitialLoad = this.activeCells.size === 0;
    const hasPending = this.pendingAddQueue.length > 0 || this.pendingRemoveQueue.length > 0;
    if (!hasPending && !this.needsBatchSync) {
      return false;
    }

    // Drain exiting chunks immediately (cheap map/dispose) only when queue non-empty.
    let changed = false;
    const maxRemoves = isInitialLoad ? 999 : 4;
    let removed = 0;
    while (this.pendingRemoveQueue.length > 0 && removed < maxRemoves) {
      const key = this.pendingRemoveQueue.shift()!;
      const cellGroup = this.activeCells.get(key);
      if (cellGroup) {
        this.builder.disposeCell(cellGroup);
        this.activeCells.delete(key);
        this.cellFades.delete(key);
        this.chunkFadeProgress.delete(key);
        this.cellBounds.delete(key);
        changed = true;
      }
      removed += 1;
    }

    // Amortize entering chunk generation (1–2 chunks/frame on steady driving, all on initial load).
    const halfCell = getCellSize(this.config) * 0.5;
    const maxAdds = isInitialLoad ? 999 : 2;
    let added = 0;
    const chunkGenStart = performance.now();
    while (this.pendingAddQueue.length > 0 && added < maxAdds) {
      const coord = this.pendingAddQueue.shift()!;
      if (this.activeCells.has(coord.key)) continue;
      const cellData = generateCell(coord.cx, coord.cz, this.config);
      const cellGroup = this.builder.build(cellData);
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
      added += 1;
      changed = true;
    }
    if (added > 0) {
      this.lastChunkGenMs = performance.now() - chunkGenStart;
    }

    if (changed) {
      this.needsBatchSync = true;
    }

    // Sync global batch once the current wave of entering chunks finishes (or on initial load).
    // Eliminates repeated 40 ms full-grid rebuilds on T+0 during 200 km/h crossings!
    if (this.needsBatchSync && (isInitialLoad || this.pendingAddQueue.length === 0)) {
      this.needsBatchSync = false;
      this.rebuildGlobalBatches();
      return true;
    }

    return false;
  }

  /**
   * Smoothly animates ONLY newly mounted perimeter chunks (`0.0 -> 1.0`). Already-mounted chunks stay locked at `1.0`.
   * Returns true if any chunk just reached `1.0` so HorizonImpostorManager can hide its overlapping impostor.
   */
  updateFade(dt: number): boolean {
    if (!this.batchGroup || dt <= 0 || this.chunkFadeProgress.size === 0) return false;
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
            // Culled batches may miss several uploads. Keep a single bounded
            // pending range until Three.js clears it after the next upload.
            const pending = attribute.updateRanges[0];
            if (pending) {
              const uploadEnd = Math.max(end, pending.start + pending.count);
              pending.start = Math.min(start, pending.start);
              pending.count = uploadEnd - pending.start;
            } else {
              attribute.addUpdateRange(start, end - start);
            }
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

    if (
      anyFinished &&
      this.chunkFadeProgress.size === 0 &&
      this.pendingAddQueue.length === 0 &&
      CITY_CONFIG.streaming.chunkShellDitherEnabled
    ) {
      // Collapse finished transitioning batches back into pure Early-Z opaque batches on quiet frames only.
      this.dirtyFadeAttributes.clear();
      this.needsBatchSync = true;
      return true;
    }

    for (const attribute of this.dirtyFadeAttributes) attribute.needsUpdate = true;
    this.dirtyFadeAttributes.clear();
    return anyFinished;
  }

  getActiveCellCount(): number {
    return this.activeCells.size;
  }

  getPendingVisualCount(): number {
    return this.pendingAddQueue.length + this.pendingRemoveQueue.length + (this.needsBatchSync ? 1 : 0);
  }

  hasActiveCell(cx: number, cz: number): boolean {
    return this.activeCells.has(cellKey(cx, cz));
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
    return this.pendingAddQueue.length > 0 || this.pendingRemoveQueue.length > 0 || this.needsBatchSync;
  }

  getCellFades(): ReadonlyMap<string, number> {
    return this.cellFades;
  }

  /**
   * Returns cell keys whose full-detail chunks have finished fading to 1.0.
   * Keeping fading-in chunks out of this set lets HorizonImpostorManager overlap
   * until the detailed replacement chunk is 100% opaque.
   */
  getActiveCellKeys(): ReadonlySet<string> {
    const out = new Set<string>();
    for (const key of this.activeCells.keys()) {
      if ((this.cellFades.get(key) ?? 1.0) >= 0.999) {
        out.add(key);
      }
    }
    return out;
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
    if (!this.batchGroup) return out;
    const mat = new THREE.Matrix4();
    const pos = new THREE.Vector3();
    const quat = new THREE.Quaternion();
    const scale = new THREE.Vector3();
    const offset = new THREE.Vector3();

    this.batchGroup.traverse((obj) => {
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

    if (!this.batchGroup) return;
    const showInteriors = CITY_CONFIG.interiors.enabled;
    const showPools = CITY_CONFIG.streetscape.enabled && CITY_CONFIG.streetscape.lightPoolsEnabled;
    const showCarShadows =
      CITY_CONFIG.streetscape.enabled &&
      CITY_CONFIG.streetscape.parkedCarsEnabled &&
      CITY_CONFIG.ultraRealism.carContactShadows;
    this.batchGroup.traverse((obj) => {
      if (obj.name.startsWith('interior-windows-')) {
        // Generated room occupancy is evaluated from the shared shader uniforms.
        obj.visible = showInteriors;
      } else if (obj.name === 'prop-lamp-pool') {
        obj.visible = showPools;
      } else if (obj.name === 'prop-lamp-cone') {
        obj.visible = CITY_CONFIG.streetscape.enabled && CITY_CONFIG.streetscape.volumetricCones;
      } else if (obj.name === 'prop-faa-beacon') {
        obj.visible = CITY_CONFIG.crowns.faaBeaconsEnabled;
      } else if (obj.name === 'prop-car-contact-shadow') {
        obj.visible = showCarShadows;
      }
    });
  }

  /** Clears and rebuilds all active cells using the latest CITY_CONFIG parameters. */
  rebuildAll(worldX: number, worldZ: number): void {
    this.builder.rebuildCaches();
    for (const cellGroup of this.activeCells.values()) {
      this.builder.disposeCell(cellGroup);
    }
    this.activeCells.clear();
    this.cellFades.clear();
    this.chunkFadeProgress.clear();
    this.chunkFadeBuffers.clear();
    this.cellBounds.clear();
    this.lastCenterKey = null;
    this.update(worldX, worldZ);
    this.applyLiveConfig();
  }

  dispose(): void {
    if (this.batchGroup) {
      this.group.remove(this.batchGroup);
      disposeGlobalInstancedBatches(this.batchGroup);
      this.batchGroup = null;
    }
    for (const cellGroup of this.activeCells.values()) {
      this.builder.disposeCell(cellGroup);
    }
    this.activeCells.clear();
    this.cellFades.clear();
    this.chunkFadeProgress.clear();
    this.chunkFadeBuffers.clear();
    this.cellBounds.clear();
    this.builder.dispose();
  }

  private rebuildGlobalBatches(): void {
    const batchStart = performance.now();
    if (this.batchGroup) {
      this.group.remove(this.batchGroup);
      disposeGlobalInstancedBatches(this.batchGroup);
    }
    // Pad both street prop and outer detail CPU cutoffs by outerDetailPadding (>= 60m,
    // covering ~27m chunk bounding radius + ~27m diagonal cell travel slack between 38m rebuilds)
    // so every detail mesh mounts while still 100% dithered out.
    const pad = Math.max(0, CITY_CONFIG.streaming.outerDetailPadding);
    const ditherCeiling = CITY_CONFIG.streaming.detailFadeFar + pad;
    const effectivePropRadius = CITY_CONFIG.streaming.smoothDetailDither
      ? Math.max(CITY_CONFIG.streaming.streetDetailRadius, ditherCeiling)
      : CITY_CONFIG.streaming.streetDetailRadius;
    const effectiveOuterRadius = CITY_CONFIG.streaming.smoothDetailDither
      ? Math.max(CITY_CONFIG.streaming.outerDetailRadius, ditherCeiling)
      : CITY_CONFIG.streaming.outerDetailRadius;
    const maxDistSq = Math.pow(effectivePropRadius, 2);
    const maxOuterSq = Math.pow(effectiveOuterRadius, 2);
    const camX = this.lastCamX;
    const camZ = this.lastCamZ;
    this.chunkFadeBuffers.clear();
    this.batchGroup = buildGlobalInstancedBatches(
      this.activeCells.values(),
      this.cellFades,
      (cell) => {
        const dx = cell.position.x - camX;
        const dz = cell.position.z - camZ;
        return dx * dx + dz * dz <= maxDistSq;
      },
      (cell) => {
        const dx = cell.position.x - camX;
        const dz = cell.position.z - camZ;
        return dx * dx + dz * dz <= maxOuterSq;
      },
      this.chunkFadeBuffers,
      camX,
      camZ,
      this.propSlotMap,
      this.displacedProps,
    );
    this.group.add(this.batchGroup);
    let uploadBytes = 0;
    this.batchGroup.traverse((obj) => {
      if (!(obj instanceof THREE.InstancedMesh)) return;
      uploadBytes += obj.instanceMatrix.array.byteLength;
      if (obj.instanceColor) uploadBytes += obj.instanceColor.array.byteLength;
      for (const name in obj.geometry.attributes) {
        const attribute = obj.geometry.attributes[name];
        if (attribute && 'array' in attribute) uploadBytes += attribute.array.byteLength;
      }
      const index = obj.geometry.index;
      if (index) uploadBytes += index.array.byteLength;
    });
    this.pendingUploadBytes += uploadBytes;
    this.applyLiveConfig();
    this.lastBatchRebuildMs = performance.now() - batchStart;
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
      r.mesh.instanceMatrix.needsUpdate = true;
    }
    return true;
  }

  /** Clears all displaced/broken prop overrides and rebuilds static batches back to rest. */
  resetDisplacedProps(): void {
    this.displacedProps.clear();
    this.rebuildGlobalBatches();
  }
}
