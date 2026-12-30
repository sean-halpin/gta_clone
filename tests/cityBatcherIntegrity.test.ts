import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import {
  CityBatchPool,
  DirtyUploadQueue,
  TIER_OUTER_DETAIL,
  TIER_PROPS,
  classifyCityPoolCategory,
} from '../src/world/cityBatchPool';
import { ChunkSlotPool, markDirtyUpdateRange } from '../src/world/chunkSlotPool';

function fakeBuffer(bytesPerElement = 4) {
  return {
    updateRanges: [] as Array<{ start: number; count: number }>,
    needsUpdate: false,
    array: { BYTES_PER_ELEMENT: bytesPerElement },
    addUpdateRange(start: number, count: number) { this.updateRanges.push({ start, count }); },
  };
}

function consumeRendererRanges(pool: CityBatchPool): void {
  for (const object of pool.group.children) {
    const mesh = object as THREE.InstancedMesh;
    for (const attribute of Object.values(mesh.geometry.attributes)) {
      if (attribute instanceof THREE.InterleavedBufferAttribute) attribute.data.updateRanges.length = 0;
      else attribute.updateRanges.length = 0;
    }
    if (mesh.geometry.index) mesh.geometry.index.updateRanges.length = 0;
  }
}

function makeCell(material: THREE.Material): THREE.Group {
  const group = new THREE.Group();
  const mesh = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), material);
  mesh.name = 'integrity-test-wall';
  group.add(mesh);
  group.updateMatrixWorld(true);
  return group;
}

describe('city batcher buffer integrity', () => {
  it('routes all named facade/roof/street details through distance-faded tiers', () => {
    for (const name of [
      'belt-trim-trim', 'entrance-trim-metal', 'pier-cap-wall', 'corner-trim-accent',
      'window-trim-trim', 'roof-water-tower-wood', 'roof-railing-metal', 'roof-hvac-metal',
    ]) expect(classifyCityPoolCategory(name)).toBe(TIER_OUTER_DETAIL);
    expect(classifyCityPoolCategory('pier-wall')).toBe(0);
    expect(classifyCityPoolCategory('storefront-baseWall')).toBe(0);
    for (const name of [
      'storefront-mullion', 'storefront-awnings', 'storefront-trim',
      'prop-fire-escape-metal', 'prop-ac-trim', 'prop-lamp-post', 'prop-tree-canopy',
    ]) expect(classifyCityPoolCategory(name)).toBe(TIER_PROPS);
    expect(classifyCityPoolCategory('batched-mesh')).toBe(0);
  });

  it('keeps more than sixteen disjoint aligned ranges separate', () => {
    const attr = fakeBuffer();
    for (let i = 0; i < 50; i++) markDirtyUpdateRange(attr, i * 36, 12, 12);
    expect(attr.updateRanges).toHaveLength(50);
    for (const range of attr.updateRanges) {
      expect(range.start % 12).toBe(0);
      expect(range.count % 12).toBe(0);
      expect(range.count).toBe(12);
    }
    expect(() => markDirtyUpdateRange(attr, 13, 12, 12)).toThrow(/align/);
    expect(() => markDirtyUpdateRange(attr, 24, 11, 12)).toThrow(/align/);
  });

  it('splits interleaved vertices on stride boundaries and completes every vertex slice before indices', () => {
    const queue = new DirtyUploadQueue();
    const vertex = fakeBuffer();
    const index = fakeBuffer();
    queue.requireBefore(index, vertex);
    queue.enqueue(vertex, 0, 12, 'chunk-a', 'wall.interleavedVertex', 12);
    queue.enqueue(vertex, 24, 12, 'chunk-a', 'wall.interleavedVertex', 12);
    queue.enqueue(index, 0, 6, 'chunk-a', 'wall.index', 3);

    expect(queue.flushForChunk('chunk-a', undefined, 48)).toBe(48);
    expect(vertex.updateRanges).toHaveLength(1);
    expect(index.updateRanges).toHaveLength(0);
    expect(queue.flushForChunk('chunk-a', undefined, 48)).toBe(48);
    expect(vertex.updateRanges).toHaveLength(2);
    expect(index.updateRanges).toHaveLength(0);
    expect(queue.flushForChunk('chunk-a', undefined, 24)).toBe(24);
    expect(index.updateRanges).toEqual([{ start: 0, count: 6 }]);
    for (const range of vertex.updateRanges) {
      expect(range.start % 12).toBe(0);
      expect(range.count % 12).toBe(0);
    }
    for (const range of index.updateRanges) {
      expect(range.start % 3).toBe(0);
      expect(range.count % 3).toBe(0);
    }
  });

  it('quarantines recycled merged slices until cleared indices have passed through a render', () => {
    const pool = new CityBatchPool();
    const material = new THREE.MeshStandardMaterial();
    const map = new Map<string, THREE.Matrix4>();
    const propSlots = new Map<string, Array<{ mesh: THREE.InstancedMesh; index: number; isShadow: boolean }>>();
    const fades = new Map<string, Array<{ attribute: THREE.InstancedBufferAttribute; start: number; end: number }>>();
    const internals = pool as unknown as {
      chunkSlices: Map<string, Array<{ kind: string; vStart?: number; vCount?: number; iStart?: number; iCount?: number }>>;
    };

    pool.setChunk('old', makeCell(material), 0, 1, map, propSlots, fades, 1);
    expect(pool.group.children.every((object) => !object.frustumCulled)).toBe(true);
    pool.flushDirtyUploads(Number.POSITIVE_INFINITY);
    consumeRendererRanges(pool);
    const oldSlice = internals.chunkSlices.get('old')?.[0];
    expect(oldSlice?.kind).toBe('merged');

    pool.removeChunk('old', propSlots, fades);
    pool.setChunk('new', makeCell(material), 0, 1, map, propSlots, fades, 2);
    const newSlice = internals.chunkSlices.get('new')?.[0];
    expect(newSlice?.kind).toBe('merged');
    expect(newSlice?.vStart).toBeGreaterThanOrEqual((oldSlice?.vStart ?? 0) + (oldSlice?.vCount ?? 0));
    expect(newSlice?.iStart).toBeGreaterThanOrEqual((oldSlice?.iStart ?? 0) + (oldSlice?.iCount ?? 0));

    pool.flushDirtyUploads(Number.POSITIVE_INFINITY);
    expect(pool.hasPendingRetiredSlots()).toBe(true);
    pool.finalizeRetiredSlots();
    expect(pool.hasPendingRetiredSlots()).toBe(true);
    consumeRendererRanges(pool);
    pool.finalizeRetiredSlots();
    expect(pool.hasPendingRetiredSlots()).toBe(false);
    pool.dispose(propSlots, fades);
    material.dispose();
  });

  it('keeps chunk allocator ownership disjoint through rapid 50 chunk reuse cycles', () => {
    const slots = new ChunkSlotPool(256);
    const live = new Map<string, { start: number; count: number }>();
    for (let i = 0; i < 50; i++) {
      const key = `stream-${i}`;
      const range = slots.allocate(key, 3 + (i % 5));
      expect(range).not.toBeNull();
      for (const other of live.values()) {
        expect(range!.start + range!.count <= other.start || other.start + other.count <= range!.start).toBe(true);
      }
      live.set(key, range!);
      if (i >= 3) {
        const retired = `stream-${i - 3}`;
        slots.release(retired);
        live.delete(retired);
      }
    }
    expect(slots.activeInstances).toBe([...live.values()].reduce((sum, range) => sum + range.count, 0));
  });

  it('streams and evicts 50 merged chunks under 300 KB/frame without orphaned or stretched triangles', () => {
    const pool = new CityBatchPool();
    const material = new THREE.MeshStandardMaterial();
    const propSlots = new Map<string, Array<{ mesh: THREE.InstancedMesh; index: number; isShadow: boolean }>>();
    const fades = new Map<string, Array<{ attribute: THREE.InstancedBufferAttribute; start: number; end: number }>>();
    const internals = pool as unknown as {
      chunkSlices: Map<string, Array<{ kind: string; pool: unknown; vStart?: number; vCount?: number; iStart?: number; iCount?: number }>>;
      mergedPools: Map<string, { interleaved: THREE.InterleavedBuffer; indexAttr: THREE.BufferAttribute; geometry: THREE.BufferGeometry }>;
    };
    const slotIds = new Map<string, number>();
    const budget = 300 * 1024;
    const flushFrame = () => {
      let total = 0;
      for (let guard = 0; guard < 100 && pool.getPendingUploadCount() > 0; guard++) {
        const uploaded = pool.flushDirtyUploads(Number.POSITIVE_INFINITY, undefined, budget);
        expect(uploaded).toBeLessThanOrEqual(budget);
        total += uploaded;
        consumeRendererRanges(pool);
        pool.finalizeRetiredSlots();
      }
      expect(pool.getPendingUploadCount()).toBe(0);
      return total;
    };
    const assertDrawnTrianglesAreOwned = () => {
      for (const merged of internals.mergedPools.values()) {
        const active: Array<{ vStart: number; vEnd: number }> = [];
        const committedSlotIds = new Set<number>();
        for (const [key, slices] of internals.chunkSlices) {
          const slotId = slotIds.get(key);
          if (slotId !== undefined) committedSlotIds.add(slotId);
          for (const slice of slices) {
            if (slice.kind === 'merged' && slice.pool === merged) {
              active.push({ vStart: slice.vStart!, vEnd: slice.vStart! + slice.vCount! });
            }
          }
        }
        const indices = merged.indexAttr.array as Uint32Array;
        const vertices = merged.interleaved.array as Float32Array;
        const drawCount = merged.geometry.drawRange.count;
        for (let i = 0; i + 2 < drawCount; i += 3) {
          const tri = [indices[i], indices[i + 1], indices[i + 2]];
          if (tri[0] === tri[1] && tri[1] === tri[2]) continue;
          expect(tri.every((index) => index < vertices.length / 12)).toBe(true);
          const owner = active.find((range) => tri.every((index) => index >= range.vStart && index < range.vEnd));
          expect(owner, `triangle at index ${i} must belong to one active slice`).toBeDefined();
          const p = tri.map((index) => [vertices[index * 12], vertices[index * 12 + 1], vertices[index * 12 + 2]]);
          expect(p.flat().every(Number.isFinite)).toBe(true);
          for (const index of tri) expect(committedSlotIds.has(vertices[index * 12 + 11])).toBe(true);
          for (let edge = 0; edge < 3; edge++) {
            const a = p[edge];
            const b = p[(edge + 1) % 3];
            const len = Math.hypot(a[0] - b[0], a[1] - b[1], a[2] - b[2]);
            expect(len).toBeLessThan(2.0);
          }
        }
      }
    };

    for (let i = 0; i < 50; i++) {
      const key = `stream-cell-${i}`;
      const group = makeCell(material);
      group.position.x = i * 2;
      group.updateMatrixWorld(true);
      const slotId = (i % 200) + 1;
      slotIds.set(key, slotId);
      pool.setChunk(key, group, 0, 1, new Map(), propSlots, fades, slotId);
      flushFrame();
      if (i >= 3) {
        pool.removeChunk(`stream-cell-${i - 3}`, propSlots, fades);
        slotIds.delete(`stream-cell-${i - 3}`);
        flushFrame();
      }
      assertDrawnTrianglesAreOwned();
    }
    expect(pool.getPendingUploadCount()).toBe(0);
    expect(pool.flushDirtyUploads(Number.POSITIVE_INFINITY, undefined, budget)).toBe(0);
    expect(pool.hasPendingRetiredSlots()).toBe(false);
    pool.dispose(propSlots, fades);
    material.dispose();
  });
});
