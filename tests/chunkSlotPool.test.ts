import { describe, expect, it } from 'vitest';
import { ChunkSlotPool, markDirtyUpdateRange } from '../src/world/chunkSlotPool';

describe('ChunkSlotPool & dirty-range GPU uploads', () => {
  it('allocates contiguous slices, reuses freed slots, coalesces neighbors, and reclaims tail', () => {
    const pool = new ChunkSlotPool(100);
    const a = pool.allocate('0,0', 10)!;
    const b = pool.allocate('1,0', 20)!;
    const c = pool.allocate('2,0', 15)!;
    expect(a).toEqual({ start: 0, count: 10 });
    expect(b).toEqual({ start: 10, count: 20 });
    expect(c).toEqual({ start: 30, count: 15 });
    expect(pool.highWaterMark).toBe(45);
    expect(pool.activeInstances).toBe(45);

    // Release middle and first; should coalesce into single [0, 30) free slice
    pool.release('1,0');
    pool.release('0,0');
    expect(pool.freeSlices).toBe(1);
    expect(pool.activeInstances).toBe(15);
    expect(pool.getStats()).toEqual({
      capacity: 100,
      highWater: 45,
      activeCount: 15,
      freeWithinHighWater: 30,
      trailingCapacity: 55,
      freeRangeCount: 1,
    });

    // Allocate 20 -> reuses [0, 20) from coalesced free slice without bumping highWater
    const d = pool.allocate('3,0', 20)!;
    expect(d).toEqual({ start: 0, count: 20 });
    expect(pool.highWaterMark).toBe(45);

    // Release tail -> reclaims highWater back to 30
    pool.release('2,0');
    expect(pool.highWaterMark).toBe(20); // [20,30) + [30,45) both reclaimed!
    expect(pool.freeSlices).toBe(0);
  });

  it('coalesces adjacent GPU update ranges while keeping disjoint ranges separate', () => {
    const ranges: Array<{ start: number; count: number }> = [];
    const attr = {
      updateRanges: ranges,
      addUpdateRange(start: number, count: number) {
        ranges.push({ start, count });
      },
      needsUpdate: false,
    };

    markDirtyUpdateRange(attr, 160, 32);
    expect(attr.needsUpdate).toBe(true);
    expect(ranges).toEqual([{ start: 160, count: 32 }]);

    // Adjacent/overlapping update coalesces into the same range.
    markDirtyUpdateRange(attr, 144, 16);
    expect(ranges).toEqual([{ start: 144, count: 48 }]);

    // Disjoint update stays separate so we never re-upload large gaps between chunks.
    markDirtyUpdateRange(attr, 0, 16);
    expect(ranges).toEqual([
      { start: 144, count: 48 },
      { start: 0, count: 16 },
    ]);
  });
});
