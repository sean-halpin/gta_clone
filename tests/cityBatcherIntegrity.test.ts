import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import {
  CityBatchPool,
  DirtyUploadQueue,
  TIER_OUTER_DETAIL,
  TIER_PROPS,
  classifyCityPoolCategory,
  CITY_MERGED_VERTEX_LAYOUT,
  CITY_MERGED_VERTEX_STRIDE_BYTES,
  decodeHalfFloat,
  encodeHalfFloat,
  encodeSNorm8,
  encodeUNorm8,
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
    if (mesh.instanceMatrix) mesh.instanceMatrix.updateRanges.length = 0;
    if (mesh.instanceColor) mesh.instanceColor.updateRanges.length = 0;
    for (const attribute of Object.values(mesh.geometry.attributes)) {
      if (attribute instanceof THREE.InterleavedBufferAttribute) attribute.data.updateRanges.length = 0;
      else attribute.updateRanges.length = 0;
    }
    if (mesh.geometry.index) mesh.geometry.index.updateRanges.length = 0;
  }
}

function makeCell(material: THREE.Material, meshName = 'integrity-test-wall'): THREE.Group {
  const group = new THREE.Group();
  const mesh = new THREE.Mesh(new THREE.BoxGeometry(1, 1, 1), material);
  mesh.name = meshName;
  group.add(mesh);
  group.updateMatrixWorld(true);
  return group;
}

describe('city batcher buffer integrity', () => {
  it('routes all named facade/roof/street details through distance-faded tiers', () => {
    for (const name of [
      'belt-trim-trim', 'entrance-trim-metal', 'pier-cap-wall', 'corner-trim-accent',
      'window-trim-trim', 'roof-water-tower-wood', 'roof-railing-metal', 'roof-hvac-metal',
      'prop-fire-escape-metal', 'prop-ac-trim', 'storefront-mullion', 'storefront-awnings',
    ]) expect(classifyCityPoolCategory(name)).toBe(TIER_OUTER_DETAIL);
    expect(classifyCityPoolCategory('pier-wall')).toBe(0);
    expect(classifyCityPoolCategory('storefront-baseWall')).toBe(0);
    for (const name of [
      'prop-lamp-post', 'prop-lamp-lens', 'prop-hydrant-red',
    ]) expect(classifyCityPoolCategory(name)).toBe(TIER_PROPS);
    // Decoupled from TIER_PROPS (165m) so crossed-plane tree impostors persist past the 200m LOD0 seam.
    expect(classifyCityPoolCategory('prop-tree-canopy')).toBe(0);
    expect(TIER_OUTER_DETAIL).not.toBe(TIER_PROPS);
    expect(classifyCityPoolCategory('batched-mesh')).toBe(0);
  });

  it('hides empty shared pools and re-shows them when a live slice is inserted', () => {
    const pool = new CityBatchPool();
    const material = new THREE.MeshStandardMaterial();
    const propSlots = new Map<string, import('../src/world/cityBatcher').PropSlotRef[]>();
    const fades = new Map<string, import('../src/world/cityBatcher').ChunkFadeBufferRange[]>();
    const first = makeCell(material);
    pool.setChunk('first', first, 0, 1, new Map(), propSlots, fades, 1);
    expect(pool.group.children).toHaveLength(1);
    expect(pool.group.children[0].visible).toBe(true);

    pool.removeChunk('first', propSlots, fades);
    expect(pool.group.children[0].visible).toBe(false);

    pool.setChunk('second', makeCell(material), 0, 1, new Map(), propSlots, fades, 2);
    expect(pool.group.children[0].visible).toBe(true);
    pool.removeChunk('second', propSlots, fades);
    pool.dispose(propSlots, fades);
    material.dispose();
  });

  it('reports exact per-chunk pool triangles for frustum-culling audits', () => {
    const pool = new CityBatchPool();
    const material = new THREE.MeshStandardMaterial();
    const cell = makeCell(material);
    const propSlots = new Map<string, import('../src/world/cityBatcher').PropSlotRef[]>();
    const fades = new Map<string, import('../src/world/cityBatcher').ChunkFadeBufferRange[]>();
    pool.setChunk('audit-cell', cell, 0, 1, new Map(), propSlots, fades, 1);
    const slices = pool.getChunkAuditSlices('audit-cell');
    expect(slices).toHaveLength(1);
    expect(slices[0].triangles).toBe(12);
    expect(slices[0].poolName).toBe('integrity-test-wall');
    expect(pool.getLivePoolAuditSummary()).toEqual(expect.arrayContaining([
      expect.objectContaining({
        poolName: 'integrity-test-wall',
        inactiveSubmittedTriangles: 0,
        inactiveAllocatorFreeTriangles: 0,
        quarantinedRetiredTriangles: 0,
        allocator: expect.objectContaining({
          kind: 'merged',
          indices: expect.objectContaining({ activeCount: 36, freeWithinHighWater: 0 }),
        }),
      }),
    ]));
    pool.dispose(propSlots, fades);
    cell.traverse((object) => {
      if (object instanceof THREE.Mesh) object.geometry.dispose();
    });
    material.dispose();
  });

  it('omits retired index holes from selected heavy merged pools without moving live slices', () => {
    const pool = new CityBatchPool();
    const material = new THREE.MeshStandardMaterial();
    const propSlots = new Map<string, import('../src/world/cityBatcher').PropSlotRef[]>();
    const fades = new Map<string, import('../src/world/cityBatcher').ChunkFadeBufferRange[]>();
    const cells = ['left', 'middle', 'right'].map(() => makeCell(material, 'building-base-core'));
    for (let i = 0; i < cells.length; i++) {
      pool.setChunk(['left', 'middle', 'right'][i], cells[i], 0, 1, new Map(), propSlots, fades, i + 1);
    }
    const mesh = pool.group.children.find((child) => child.name === 'building-base-core') as THREE.InstancedMesh;
    expect(mesh.geometry.groups).toHaveLength(0);
    expect(pool.getLivePoolAuditSummary()).toEqual(expect.arrayContaining([
      expect.objectContaining({ poolName: 'building-base-core', triangles: 36, submittedTriangles: 36, drawGroupCount: 0 }),
    ]));

    pool.removeChunk('middle', propSlots, fades);
    expect(mesh.geometry.groups).toHaveLength(2);
    expect(mesh.geometry.groups.map((group) => group.count)).toEqual([36, 36]);
    expect(mesh.geometry.groups[0].start + mesh.geometry.groups[0].count).toBeLessThan(mesh.geometry.groups[1].start);
    expect(pool.getLivePoolAuditSummary()).toEqual(expect.arrayContaining([
      expect.objectContaining({ poolName: 'building-base-core', triangles: 24, submittedTriangles: 24, drawGroupCount: 2 }),
    ]));

    pool.dispose(propSlots, fades);
    for (const cell of cells) {
      cell.traverse((object) => { if (object instanceof THREE.Mesh) object.geometry.dispose(); });
    }
    material.dispose();
  });

  it('omits off-frustum merged chunks from bounded active index groups', () => {
    const pool = new CityBatchPool();
    const material = new THREE.MeshStandardMaterial();
    const propSlots = new Map<string, import('../src/world/cityBatcher').PropSlotRef[]>();
    const fades = new Map<string, import('../src/world/cityBatcher').ChunkFadeBufferRange[]>();
    for (const key of ['ahead-a', 'behind', 'ahead-b']) {
      pool.setChunk(key, makeCell(material, 'building-base-core'), 0, 1, new Map(), propSlots, fades, 1);
    }
    const mesh = pool.group.children.find((child) => child.name === 'building-base-core') as THREE.InstancedMesh;
    pool.setFrustumVisibleChunks(new Set(['ahead-a', 'ahead-b']));
    expect(Array.isArray(mesh.material)).toBe(true);
    expect(mesh.geometry.groups).toHaveLength(2);
    expect(pool.getLivePoolAuditSummary()).toEqual(expect.arrayContaining([
      expect.objectContaining({ poolName: 'building-base-core', triangles: 36, submittedTriangles: 24, drawGroupCount: 2 }),
    ]));

    pool.setFrustumVisibleChunks(new Set(['ahead-a']));
    expect(mesh.geometry.groups).toHaveLength(1);
    expect(pool.getLivePoolAuditSummary()).toEqual(expect.arrayContaining([
      expect.objectContaining({ poolName: 'building-base-core', triangles: 36, submittedTriangles: 12, drawGroupCount: 1 }),
    ]));

    pool.dispose(propSlots, fades);
    material.dispose();
  });

  it('uses the group-call budget on the largest omitted spans instead of skipping fragmented pools', () => {
    const pool = new CityBatchPool();
    const material = new THREE.MeshStandardMaterial();
    const propSlots = new Map<string, import('../src/world/cityBatcher').PropSlotRef[]>();
    const fades = new Map<string, import('../src/world/cityBatcher').ChunkFadeBufferRange[]>();
    const cells = Array.from({ length: 60 }, () => makeCell(material, 'building-base-core'));
    const keys = cells.map((_, i) => `chunk-${i}`);
    for (let i = 0; i < cells.length; i++) {
      pool.setChunk(keys[i], cells[i], 0, 1, new Map(), propSlots, fades, i + 1);
    }

    pool.setFrustumVisibleChunks(new Set(keys.filter((_, i) => i % 2 === 0)));
    const mesh = pool.group.children.find((child) => child.name === 'building-base-core') as THREE.InstancedMesh;
    const audit = pool.getLivePoolAuditSummary().find((row) => row.poolName === 'building-base-core')!;
    expect(mesh.geometry.groups).toHaveLength(21); // 1 base group + the 20-call global split budget.
    expect(audit.drawGroupCount).toBe(21);
    expect(audit.candidateDrawGroupCount).toBe(30);
    expect(audit.triangles).toBe(720); // Active slices stay allocated, including off-frustum chunks.
    expect(audit.submittedTriangles).toBe(468); // 9 smallest gaps are bridged to stay in budget.
    expect(audit.submittedTriangles).toBeLessThan(60 * 12);

    pool.dispose(propSlots, fades);
    for (const cell of cells) {
      cell.traverse((object) => { if (object instanceof THREE.Mesh) object.geometry.dispose(); });
    }
    material.dispose();
  });

  it('commits street props before rooftop detail in separate live tiers', () => {
    const pool = new CityBatchPool();
    const material = new THREE.MeshStandardMaterial();
    const geometry = new THREE.BoxGeometry(1, 2, 1);
    const cell = new THREE.Group();
    for (const name of ['prop-lamp-post', 'roof-hvac-metal']) {
      const source = new THREE.InstancedMesh(geometry, material, 1);
      source.name = name;
      source.setMatrixAt(0, new THREE.Matrix4().makeTranslation(name === 'prop-lamp-post' ? -3 : 3, 0, 0));
      source.count = 1;
      cell.add(source);
    }
    cell.updateMatrixWorld(true);

    const propSlots = new Map<string, import('../src/world/cityBatcher').PropSlotRef[]>();
    const fades = new Map<string, import('../src/world/cityBatcher').ChunkFadeBufferRange[]>();
    pool.setChunk('detail-cell', cell, TIER_PROPS, 1, new Map(), propSlots, fades, 1);
    const propSlices = pool.getChunkAuditSlices('detail-cell');
    expect(propSlices.map((slice) => slice.poolName)).toContain('prop-lamp-post');
    expect(propSlices.map((slice) => slice.poolName)).not.toContain('roof-hvac-metal');
    expect(pool.group.children.filter((mesh) => mesh.visible).map((mesh) => mesh.name)).toEqual(
      expect.arrayContaining(['prop-lamp-post']),
    );
    expect(pool.getLivePoolAuditSummary()).toEqual(expect.arrayContaining([
      expect.objectContaining({ poolName: 'prop-lamp-post', visible: true, instances: 1, chunks: 1 }),
    ]));

    pool.setChunk('detail-cell', cell, TIER_PROPS | TIER_OUTER_DETAIL, 1, new Map(), propSlots, fades, 1);
    expect(pool.getChunkAuditSlices('detail-cell').map((slice) => slice.poolName)).toContain('roof-hvac-metal');

    pool.dispose(propSlots, fades);
    geometry.dispose();
    material.dispose();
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

  it('holds indices behind every packed vertex stream and its element alignment', () => {
    const queue = new DirtyUploadQueue();
    const position = fakeBuffer(4);
    const normal = fakeBuffer(1);
    const uv = fakeBuffer(2);
    const color = fakeBuffer(1);
    const slot = fakeBuffer(4);
    const index = fakeBuffer(4);
    for (const vertex of [position, normal, uv, color, slot]) queue.requireBefore(index, vertex);
    queue.enqueue(position, 0, 3, 'packed-cell', 'position', 3);
    queue.enqueue(normal, 0, 4, 'packed-cell', 'normal', 4);
    queue.enqueue(uv, 0, 2, 'packed-cell', 'uv-half', 2);
    queue.enqueue(color, 0, 4, 'packed-cell', 'color-u8', 4);
    queue.enqueue(slot, 0, 1, 'packed-cell', 'slot', 1);
    queue.enqueue(index, 0, 6, 'packed-cell', 'index', 3);

    expect(queue.flushForChunk('packed-cell', undefined, 28)).toBe(28);
    expect(index.updateRanges).toHaveLength(0);
    expect(queue.flushForChunk('packed-cell', undefined, 24)).toBe(24);
    expect(index.updateRanges).toEqual([{ start: 0, count: 6 }]);
    for (const [buffer, alignment] of [[position, 3], [normal, 4], [uv, 2], [color, 4], [slot, 1], [index, 3]] as const) {
      for (const range of buffer.updateRanges) {
        expect(range.start % alignment).toBe(0);
        expect(range.count % alignment).toBe(0);
      }
    }
  });

  it('tracks core-shell readiness independently from a later detail upload tail', () => {
    const queue = new DirtyUploadQueue();
    const core = fakeBuffer();
    const detail = fakeBuffer();
    queue.enqueue(core, 0, 3, 'split-tier-cell', 'core.position', 3, undefined, 0);
    queue.enqueue(detail, 0, 3, 'split-tier-cell', 'detail.position', 3, undefined, 1);
    expect(queue.getChunkCategoryStats('split-tier-cell', 0).pending).toBe(1);
    expect(queue.getChunkCategoryStats('split-tier-cell', 1).pending).toBe(1);

    expect(queue.flushForChunk('split-tier-cell', undefined, 12)).toBe(12);
    expect(queue.getChunkCategoryStats('split-tier-cell', 0).pending).toBe(0);
    expect(queue.getChunkStats('split-tier-cell').pending).toBe(1);
    expect(queue.getChunkCategoryStats('split-tier-cell', 1).pending).toBe(1);
  });

  it('keeps category ownership when adjacent tier writes merge on one buffer', () => {
    const queue = new DirtyUploadQueue();
    const shared = fakeBuffer();
    queue.enqueue(shared, 0, 3, 'mixed-category-cell', 'shared', 3, undefined, 0);
    queue.enqueue(shared, 3, 3, 'mixed-category-cell', 'shared', 3, undefined, 1);
    expect(queue.flushForChunk('mixed-category-cell')).toBe(24);
    expect(queue.getChunkCategoryStats('mixed-category-cell', 0).pending).toBe(0);
    expect(queue.getChunkCategoryStats('mixed-category-cell', 1).pending).toBe(0);
  });

  it('uses the 28-byte GPU vertex payload and accurately round-trips packed formats', () => {
    expect(CITY_MERGED_VERTEX_STRIDE_BYTES).toBe(28);
    expect(Object.values(CITY_MERGED_VERTEX_LAYOUT).reduce((sum, bytes) => sum + bytes, 0)).toBe(28);
    for (const value of [-1, -0.75, -0.1, 0, 0.1, 0.5, 1, 3.25, 16]) {
      expect(decodeHalfFloat(encodeHalfFloat(value))).toBeCloseTo(value, 3);
    }
    expect(encodeSNorm8(-1)).toBe(-127);
    expect(encodeSNorm8(1)).toBe(127);
    expect(encodeUNorm8(0)).toBe(0);
    expect(encodeUNorm8(1)).toBe(255);
    expect(encodeUNorm8(0.5)).toBe(128);

    const pool = new CityBatchPool();
    const material = new THREE.MeshStandardMaterial();
    const propSlots = new Map<string, Array<{ mesh: THREE.InstancedMesh; index: number; isShadow: boolean }>>();
    const fades = new Map<string, Array<{ attribute: THREE.InstancedBufferAttribute; start: number; end: number }>>();
    pool.setChunk('packed-layout', makeCell(material), 0, 1, new Map(), propSlots, fades, 7);
    const mesh = pool.group.children[0] as THREE.InstancedMesh;
    const geometry = mesh.geometry;
    const normal = geometry.getAttribute('normal') as THREE.InterleavedBufferAttribute;
    const color = geometry.getAttribute('color') as THREE.InterleavedBufferAttribute;
    const byteStride = geometry.getAttribute('position').itemSize * 4 +
      normal.data.stride + geometry.getAttribute('uv').itemSize * 2 + color.data.stride +
      geometry.getAttribute('aChunkSlot').itemSize * 4;
    expect(byteStride).toBe(28);
    expect(normal.normalized).toBe(true);
    expect(color.normalized).toBe(true);
    expect(geometry.getAttribute('uv')).toBeInstanceOf(THREE.Float16BufferAttribute);
    pool.dispose(propSlots, fades);
    material.dispose();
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
      mergedPools: Map<string, { positionAttr: THREE.BufferAttribute; chunkSlotAttr: THREE.BufferAttribute; indexAttr: THREE.BufferAttribute; geometry: THREE.BufferGeometry }>;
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
        const vertices = merged.positionAttr.array as Float32Array;
        const chunkSlots = merged.chunkSlotAttr.array as Float32Array;
        const drawCount = merged.geometry.drawRange.count;
        for (let i = 0; i + 2 < drawCount; i += 3) {
          const tri = [indices[i], indices[i + 1], indices[i + 2]];
          if (tri[0] === tri[1] && tri[1] === tri[2]) continue;
          expect(tri.every((index) => index < vertices.length / 3)).toBe(true);
          const owner = active.find((range) => tri.every((index) => index >= range.vStart && index < range.vEnd));
          expect(owner, `triangle at index ${i} must belong to one active slice`).toBeDefined();
          const p = tri.map((index) => [vertices[index * 3], vertices[index * 3 + 1], vertices[index * 3 + 2]]);
          expect(p.flat().every(Number.isFinite)).toBe(true);
          for (const index of tri) expect(committedSlotIds.has(chunkSlots[index])).toBe(true);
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

  it('releases each retired slice independently without all-or-nothing quarantine starvation', () => {
    const pool = new CityBatchPool();
    const material = new THREE.MeshStandardMaterial();
    const propSlots = new Map<string, import('../src/world/cityBatcher').PropSlotRef[]>();
    const fades = new Map<string, import('../src/world/cityBatcher').ChunkFadeBufferRange[]>();
    const geom = new THREE.BoxGeometry(1, 1, 1);
    const makeDynamicCell = (uid: string) => {
      const group = new THREE.Group();
      const inst = new THREE.InstancedMesh(geom, material, 2);
      inst.name = 'prop-parked-car-coupe';
      inst.userData.propUids = [`${uid}:0`, `${uid}:1`];
      inst.setMatrixAt(0, new THREE.Matrix4().makeTranslation(0, 0, 0));
      inst.setMatrixAt(1, new THREE.Matrix4().makeTranslation(4, 0, 0));
      inst.count = 2;
      group.add(inst);
      group.updateMatrixWorld(true);
      return group;
    };

    pool.setChunk('a', makeDynamicCell('a'), 0 | 4, 1, new Map(), propSlots, fades, 1);
    pool.setChunk('b', makeDynamicCell('b'), 0 | 4, 1, new Map(), propSlots, fades, 2);
    pool.flushDirtyUploads(Number.POSITIVE_INFINITY);
    consumeRendererRanges(pool);

    // Retire chunk 'a', flush its reclamation clear, and let a render consume it.
    pool.removeChunk('a', propSlots, fades);
    pool.flushReclamations(Number.POSITIVE_INFINITY);
    consumeRendererRanges(pool);

    // Retire chunk 'b' WITHOUT flushing its clear yet.
    pool.removeChunk('b', propSlots, fades);
    pool.finalizeRetiredSlots();

    // Chunk 'a' MUST be released immediately even though chunk 'b' is still pending!
    const health = pool.getPoolHealthSnapshot();
    expect(health.quarantinedSlices).toBe(1);
    expect(health.freeSlices).toBe(1);

    // Flushing and consuming 'b' clears the remaining quarantine and shrinks highWater back to 0.
    pool.flushReclamations(Number.POSITIVE_INFINITY);
    consumeRendererRanges(pool);
    pool.finalizeRetiredSlots();
    const after = pool.getPoolHealthSnapshot();
    expect(after.quarantinedSlices).toBe(0);
    expect(after.highWaterTotal).toBe(0);

    pool.dispose(propSlots, fades);
    geom.dispose();
    material.dispose();
  });

  it('survives 100-chunk high-speed churn under 315 KiB/frame with flat highWater, zero leaks, and 0 B idle uploads', () => {
    const pool = new CityBatchPool();
    const wallMat = new THREE.MeshStandardMaterial();
    const carMat = new THREE.MeshStandardMaterial();
    const carGeom = new THREE.BoxGeometry(2, 1.5, 4.5);
    const propSlots = new Map<string, import('../src/world/cityBatcher').PropSlotRef[]>();
    const fades = new Map<string, import('../src/world/cityBatcher').ChunkFadeBufferRange[]>();
    const budget = 315 * 1024;
    const windowSize = 6;
    const totalChunks = 120;

    const makeChurnCell = (idx: number) => {
      const group = new THREE.Group();
      const wall = new THREE.Mesh(new THREE.BoxGeometry(8, 12, 8), wallMat);
      wall.name = 'building-base-core';
      group.add(wall);
      const trim = new THREE.Mesh(new THREE.BoxGeometry(8.2, 0.5, 8.2), wallMat);
      trim.name = 'belt-trim';
      group.add(trim);
      const car = new THREE.InstancedMesh(carGeom, carMat, 1);
      car.name = 'prop-parked-car-coupe';
      car.userData.propUids = [`churn-${idx}:0`];
      car.setMatrixAt(0, new THREE.Matrix4().makeTranslation(idx * 2, 0, 0));
      car.count = 1;
      group.add(car);
      group.updateMatrixWorld(true);
      return group;
    };

    const tickFrame = () => {
      let uploaded = pool.flushReclamations(budget);
      if (uploaded < budget) {
        uploaded += pool.flushDirtyUploads(Number.POSITIVE_INFINITY, undefined, budget - uploaded);
      }
      expect(uploaded).toBeLessThanOrEqual(budget);
      consumeRendererRanges(pool);
      pool.finalizeRetiredSlots();
      return uploaded;
    };

    let hwAt30 = 0;
    for (let i = 0; i < totalChunks; i++) {
      const key = `soak-${i}`;
      const cell = makeChurnCell(i);
      pool.setChunk(key, cell, TIER_OUTER_DETAIL | 4, 1, new Map(), propSlots, fades, (i % 200) + 1);
      if (i >= windowSize) {
        pool.removeChunk(`soak-${i - windowSize}`, propSlots, fades);
      }
      // Run 2 render frames per chunk crossing to mirror continuous high-speed travel.
      tickFrame();
      tickFrame();
      if (i === 30) hwAt30 = pool.getPoolHealthSnapshot().highWaterTotal;
    }

    // Drain remaining frames after stopping cruise.
    for (let i = 0; i < 10 && (pool.hasPendingUploads() || pool.hasPendingRetiredSlots()); i++) {
      tickFrame();
    }
    const finalHealth = pool.getPoolHealthSnapshot();
    expect(finalHealth.quarantinedSlices).toBe(0);
    expect(finalHealth.pendingUploadItems).toBe(0);
    expect(finalHealth.pendingUploadBytes).toBe(0);
    expect(finalHealth.reallocationCount).toBe(0);
    expect(finalHealth.activeSlices).toBeLessThanOrEqual(windowSize * 4);
    // High-water mark must stay flat after warm-up (no linear growth over 120 chunks).
    expect(finalHealth.highWaterTotal).toBeLessThanOrEqual(hwAt30 * 1.25 + 64);
    // Zero idle uploads once settled.
    expect(pool.flushReclamations(budget)).toBe(0);
    expect(pool.flushDirtyUploads(Number.POSITIVE_INFINITY, undefined, budget)).toBe(0);

    pool.dispose(propSlots, fades);
    carGeom.dispose();
    wallMat.dispose();
    carMat.dispose();
  });
});
