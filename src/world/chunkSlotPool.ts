export interface InstanceRange {
  start: number;
  count: number;
}

/**
 * Pure free-list range allocator for persistent fixed-capacity `InstancedMesh` pools.
 * - Unchanged chunks NEVER move, repack, or re-upload.
 * - Exiting chunks release their `[start, start + count)` slice to the free list.
 * - Entering chunks reuse a fitting freed slice or allocate from the high-water cursor.
 */
export class ChunkSlotPool {
  readonly capacity: number;
  private highWater = 0;
  private activeCount = 0;
  private readonly rangesByKey = new Map<string, InstanceRange>();
  private readonly freeList: InstanceRange[] = [];

  constructor(capacity: number) {
    this.capacity = Math.max(1, capacity);
  }

  get highWaterMark(): number {
    return this.highWater;
  }

  get activeInstances(): number {
    return this.activeCount;
  }

  get freeSlices(): number {
    return this.freeList.length;
  }

  /** Read-only allocator accounting for streaming/capacity audits. */
  getStats(): { capacity: number; highWater: number; activeCount: number; freeWithinHighWater: number; trailingCapacity: number; freeRangeCount: number } {
    return {
      capacity: this.capacity,
      highWater: this.highWater,
      activeCount: this.activeCount,
      freeWithinHighWater: Math.max(0, this.highWater - this.activeCount),
      trailingCapacity: Math.max(0, this.capacity - this.highWater),
      freeRangeCount: this.freeList.length,
    };
  }

  has(key: string): boolean {
    return this.rangesByKey.has(key);
  }

  get(key: string): InstanceRange | undefined {
    return this.rangesByKey.get(key);
  }

  /**
   * Allocates a contiguous slice of `count` instance indices for `key`.
   * Returns `null` if pool capacity is exhausted (caller should fall back to compact/grow).
   */
  allocate(key: string, count: number): InstanceRange | null {
    if (count <= 0) return null;
    const existing = this.rangesByKey.get(key);
    if (existing) return existing;

    // Best-fit reuse from freeList so small props never fragment the tail.
    let bestIdx = -1;
    let bestWaste = Infinity;
    for (let i = 0; i < this.freeList.length; i++) {
      const f = this.freeList[i];
      if (f.count >= count) {
        const waste = f.count - count;
        if (waste < bestWaste) {
          bestWaste = waste;
          bestIdx = i;
          if (waste === 0) break;
        }
      }
    }

    let range: InstanceRange;
    if (bestIdx >= 0) {
      const free = this.freeList[bestIdx];
      range = { start: free.start, count };
      if (free.count > count) {
        free.start += count;
        free.count -= count;
      } else {
        this.freeList.splice(bestIdx, 1);
      }
    } else {
      if (this.highWater + count > this.capacity) {
        return null;
      }
      range = { start: this.highWater, count };
      this.highWater += count;
    }

    this.rangesByKey.set(key, range);
    this.activeCount += count;
    return range;
  }

  /**
   * Releases `key`'s slice back into the free list (coalescing adjacent free slices).
   * Returns the released range so callers can zero-scale only that slice via `addUpdateRange`.
   */
  release(key: string): InstanceRange | undefined {
    const range = this.rangesByKey.get(key);
    if (!range) return undefined;
    this.rangesByKey.delete(key);
    this.activeCount -= range.count;

    // Insert sorted by start and coalesce adjacent free slices.
    let inserted = false;
    for (let i = 0; i < this.freeList.length; i++) {
      const cur = this.freeList[i];
      if (range.start < cur.start) {
        this.freeList.splice(i, 0, { start: range.start, count: range.count });
        inserted = true;
        // Merge with next if touching
        if (i + 1 < this.freeList.length) {
          const nxt = this.freeList[i + 1];
          if (this.freeList[i].start + this.freeList[i].count === nxt.start) {
            this.freeList[i].count += nxt.count;
            this.freeList.splice(i + 1, 1);
          }
        }
        // Merge with prev if touching
        if (i > 0) {
          const prev = this.freeList[i - 1];
          if (prev.start + prev.count === this.freeList[i].start) {
            prev.count += this.freeList[i].count;
            this.freeList.splice(i, 1);
          }
        }
        break;
      }
    }
    if (!inserted) {
      const last = this.freeList[this.freeList.length - 1];
      if (last && last.start + last.count === range.start) {
        last.count += range.count;
      } else {
        this.freeList.push({ start: range.start, count: range.count });
      }
    }

    // Reclaim tail capacity cleanly when the last free slice reaches highWater.
    const tail = this.freeList[this.freeList.length - 1];
    if (tail && tail.start + tail.count === this.highWater) {
      this.highWater = tail.start;
      this.freeList.pop();
    }

    return range;
  }

  clear(): void {
    this.rangesByKey.clear();
    this.freeList.length = 0;
    this.highWater = 0;
    this.activeCount = 0;
  }

  /** Creates a new pool with a larger capacity preserving all existing allocations and free slices. */
  cloneWithCapacity(newCapacity: number): ChunkSlotPool {
    const next = new ChunkSlotPool(Math.max(newCapacity, this.highWater));
    next.highWater = this.highWater;
    next.activeCount = this.activeCount;
    for (const [k, r] of this.rangesByKey) {
      next.rangesByKey.set(k, { start: r.start, count: r.count });
    }
    for (const f of this.freeList) {
      next.freeList.push({ start: f.start, count: f.count });
    }
    return next;
  }
}

/**
 * Adds a dirty `[offset, offset + count)` GPU buffer range to a `BufferAttribute`.
 * Coalesces only overlapping/adjacent aligned ranges. Disjoint slices stay independent
 * regardless of range count so a retired slot can never be dragged into a live upload.
 */
export function markDirtyUpdateRange(
  attr: {
    updateRanges: Array<{ start: number; count: number }>;
    addUpdateRange: (start: number, count: number) => void;
    needsUpdate: boolean;
  },
  offset: number,
  count: number,
  alignment = 1,
): void {
  if (count <= 0) return;
  if (!Number.isInteger(alignment) || alignment < 1 || offset % alignment !== 0 || count % alignment !== 0) {
    throw new Error(`Dirty update range must align to ${alignment} elements (offset=${offset}, count=${count})`);
  }
  const end = offset + count;
  const ranges = attr.updateRanges;

  // Merge with any existing overlapping or adjacent range.
  for (let i = 0; i < ranges.length; i++) {
    const r = ranges[i];
    const rEnd = r.start + r.count;
    if (offset <= rEnd && end >= r.start) {
      r.start = Math.min(r.start, offset);
      r.count = Math.max(rEnd, end) - r.start;
      attr.needsUpdate = true;
      return;
    }
  }

  // Never bridge unrelated chunk slices. Range count is allowed to grow: three.js
  // consumes each explicit range independently, while spanning gaps reuploads stale slots.
  attr.addUpdateRange(offset, count);
  attr.needsUpdate = true;
}
