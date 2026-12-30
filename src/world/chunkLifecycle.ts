/**
 * Two-phase chunk lifecycle manager for "Stage Hidden, Commit Atomically".
 *
 * State machine:
 *   EMPTY -> STAGING (0..N layers uploading while GPU-hidden via uChunkSlotVisible[slot] = 0)
 *         -> READY   (N/N layers uploaded and flushed, still hidden)
 *         -> COMMITTED (visible, uChunkSlotVisible[slot] = 1; impostor may ONLY hide here)
 *
 * Slot 0 is permanently reserved as ALWAYS VISIBLE (1.0) for non-pooled meshes
 * (player hero car, isolated audit buildings, sky, ground).
 */

export type ChunkLifecycleState = 'EMPTY' | 'STAGING' | 'READY' | 'COMMITTED';

export const MAX_CHUNK_SLOTS = 256;
export const CHUNK_SLOT_VEC4_COUNT = MAX_CHUNK_SLOTS / 4; // 64 vec4 uniform registers
export const DEFAULT_HYSTERESIS_M = 18;
export const DEFAULT_STAGING_LEAD_BASE_M = 38;
export const DEFAULT_STAGING_LEAD_MAX_M = 60;

export interface ChunkLifecycleEntry {
  key: string;
  slotId: number;
  state: ChunkLifecycleState;
  layersTotal: number;
  layersFlushed: number;
  upgradeDistM: number;
  downgradeDistM: number;
  commitFrame: number;
}

/**
 * Pure helper: computes speed-scaled invisible staging lead distance (38m..60m)
 * so chunks finish N/N uploads and reach READY before entering swap distance
 * even at 200-400 km/h.
 */
export function computeStagingLeadDistance(
  speedMs: number,
  baseLeadM = DEFAULT_STAGING_LEAD_BASE_M,
  maxLeadM = DEFAULT_STAGING_LEAD_MAX_M,
): number {
  const safeSpeed = Math.max(0, Number.isFinite(speedMs) ? speedMs : 0);
  // Scales smoothly from baseLeadM at rest to maxLeadM at ~111 m/s (400 km/h).
  const t = Math.min(1, safeSpeed / 111.11);
  return baseLeadM + (maxLeadM - baseLeadM) * t;
}

/**
 * Hard invariant: HorizonImpostorManager is strictly forbidden from hiding a
 * chunk's impostor based on distance alone. It may only hide when committed.
 */
export function canHideImpostorForChunk(isChunkCommitted: boolean): boolean {
  return isChunkCommitted === true;
}

export class ChunkLifecycleManager {
  private readonly entries = new Map<string, ChunkLifecycleEntry>();
  private readonly freeSlots: number[] = [];
  private readonly onVisibilityChange: (slotId: number, visible: boolean) => void;
  private frameCounter = 0;

  constructor(onVisibilityChange: (slotId: number, visible: boolean) => void = () => {}) {
    this.onVisibilityChange = onVisibilityChange;
    // Reserve slot 0 permanently as always-visible (1.0).
    this.onVisibilityChange(0, true);
    for (let id = MAX_CHUNK_SLOTS - 1; id >= 1; id--) {
      this.freeSlots.push(id);
    }
  }

  /** Allocates a slot (if needed) and enters STAGING with GPU visibility forced hidden (0.0). */
  beginStaging(
    key: string,
    upgradeDistM: number,
    layersTotal: number,
    options?: { startCommitted?: boolean; hysteresisM?: number },
  ): ChunkLifecycleEntry {
    const hysteresis = options?.hysteresisM ?? DEFAULT_HYSTERESIS_M;
    let entry = this.entries.get(key);
    if (!entry) {
      const slotId = this.freeSlots.pop() ?? 1;
      entry = {
        key,
        slotId,
        state: 'EMPTY',
        layersTotal: Math.max(1, layersTotal),
        layersFlushed: 0,
        upgradeDistM,
        downgradeDistM: upgradeDistM + hysteresis,
        commitFrame: -1,
      };
      this.entries.set(key, entry);
    } else {
      entry.upgradeDistM = upgradeDistM;
      entry.downgradeDistM = upgradeDistM + hysteresis;
      entry.layersTotal = Math.max(1, layersTotal);
    }

    if (options?.startCommitted) {
      entry.layersFlushed = entry.layersTotal;
      entry.state = 'COMMITTED';
      entry.commitFrame = this.frameCounter;
      this.onVisibilityChange(entry.slotId, true);
    } else if (entry.state !== 'COMMITTED') {
      entry.state = 'STAGING';
      entry.layersFlushed = 0;
      this.onVisibilityChange(entry.slotId, false);
    }
    return entry;
  }

  /** Updates the total layer count for a chunk currently staging/ready/committed. */
  setLayerCount(key: string, layersTotal: number): void {
    const entry = this.entries.get(key);
    if (!entry) return;
    entry.layersTotal = Math.max(1, layersTotal);
    if (entry.state === 'STAGING' && entry.layersFlushed >= entry.layersTotal) {
      entry.state = 'READY';
    }
  }

  /** Marks `delta` layers flushed to GPU; promotes STAGING -> READY once all N/N layers flush. */
  markLayersFlushed(key: string, delta = 1): ChunkLifecycleState {
    const entry = this.entries.get(key);
    if (!entry) return 'EMPTY';
    if (delta > 0) {
      entry.layersFlushed = Math.min(entry.layersTotal, entry.layersFlushed + delta);
    }
    if (entry.state === 'STAGING' && entry.layersFlushed >= entry.layersTotal) {
      entry.state = 'READY';
    }
    return entry.state;
  }

  /** Forces a chunk directly to READY (e.g. after synchronous initial-load flush). */
  markReady(key: string): void {
    const entry = this.entries.get(key);
    if (!entry) return;
    entry.layersFlushed = entry.layersTotal;
    if (entry.state !== 'COMMITTED') {
      entry.state = 'READY';
    }
  }

  /**
   * Atomically flips a READY chunk to COMMITTED when inside `upgradeDistM`.
   * Returns true if a commit transition occurred on this tick.
   */
  tryCommit(key: string, distM: number): boolean {
    const entry = this.entries.get(key);
    if (!entry || entry.state !== 'READY') return false;
    if (distM > entry.upgradeDistM) return false;
    entry.state = 'COMMITTED';
    entry.commitFrame = this.frameCounter;
    this.onVisibilityChange(entry.slotId, true);
    return true;
  }

  /**
   * Returns true when a COMMITTED chunk has moved strictly outside its
   * hysteresis deadband (`upgradeDistM + hysteresisM`).
   */
  shouldDowngrade(key: string, distM: number): boolean {
    const entry = this.entries.get(key);
    if (!entry || entry.state !== 'COMMITTED') return false;
    return distM >= entry.downgradeDistM;
  }

  /**
   * Reverses a committed chunk back to READY (hidden) so impostor can turn back ON
   * atomically on the same tick without recycling the chunk slot.
   */
  demoteToReady(key: string): boolean {
    const entry = this.entries.get(key);
    if (!entry || entry.state !== 'COMMITTED') return false;
    entry.state = 'READY';
    this.onVisibilityChange(entry.slotId, false);
    return true;
  }

  /** Hides the slot immediately and returns it to the free list (call on chunk unload). */
  release(key: string): number {
    const entry = this.entries.get(key);
    if (!entry) return 0;
    const slotId = entry.slotId;
    this.onVisibilityChange(slotId, false);
    this.entries.delete(key);
    if (slotId >= 1 && slotId < MAX_CHUNK_SLOTS) {
      this.freeSlots.push(slotId);
    }
    return slotId;
  }

  advanceFrame(): void {
    this.frameCounter += 1;
  }

  getSlotId(key: string): number {
    return this.entries.get(key)?.slotId ?? 0;
  }

  getState(key: string): ChunkLifecycleState {
    return this.entries.get(key)?.state ?? 'EMPTY';
  }

  getEntry(key: string): ChunkLifecycleEntry | undefined {
    return this.entries.get(key);
  }

  isCommitted(key: string): boolean {
    return this.entries.get(key)?.state === 'COMMITTED';
  }

  getCommittedKeys(): Set<string> {
    const out = new Set<string>();
    for (const [key, entry] of this.entries) {
      if (entry.state === 'COMMITTED') out.add(key);
    }
    return out;
  }

  /** Number of currently allocated pooled slots, excluding the permanent reserved slot 0. */
  getAllocatedSlotCount(): number {
    return this.entries.size;
  }

  fillCommittedKeys(out: Set<string>): Set<string> {
    out.clear();
    for (const [key, entry] of this.entries) {
      if (entry.state === 'COMMITTED') out.add(key);
    }
    return out;
  }

  getUploadProgress(key: string): {
    uploaded: number;
    total: number;
    state: ChunkLifecycleState;
    committed: boolean;
  } {
    const entry = this.entries.get(key);
    if (!entry) return { uploaded: 0, total: 1, state: 'EMPTY', committed: false };
    return {
      uploaded: entry.layersFlushed,
      total: entry.layersTotal,
      state: entry.state,
      committed: entry.state === 'COMMITTED',
    };
  }

  clear(): void {
    for (const entry of this.entries.values()) {
      this.onVisibilityChange(entry.slotId, false);
      if (entry.slotId >= 1 && entry.slotId < MAX_CHUNK_SLOTS) {
        this.freeSlots.push(entry.slotId);
      }
    }
    this.entries.clear();
  }
}
