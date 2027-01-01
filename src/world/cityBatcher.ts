import * as THREE from 'three';
import { CITY_CONFIG } from '../config/cityConfig';
import {
  ensureDistanceFadeMaterial,
} from '../lighting/analyticNightLighting';
import { RENDER_ORDER } from '../rendering/renderOrder';

interface ChunkFadeRange {
  key: string;
  start: number;
  end: number;
}

export interface ChunkFadeBufferRange {
  attribute: THREE.InstancedBufferAttribute;
  start: number;
  end: number;
}

export interface PropSlotRef {
  mesh: THREE.InstancedMesh;
  index: number;
  isShadow: boolean;
  chunkKey?: string;
}

interface BatchBucket {
  name: string;
  baseGeometry: THREE.BufferGeometry;
  material: THREE.Material;
  castShadow: boolean;
  receiveShadow: boolean;
  matrices: THREE.Matrix4[];
  colors: THREE.Color[];
  hasColors: boolean;
  propUids: string[];
  blindHeights: number[];
  lightStates: number[];
  windowSeeds: number[];
  roomKeys: number[];
  fadeRanges: ChunkFadeRange[];
  hasWindowAttrs: boolean;
  hasChunkFadeAttr: boolean;
}

/**
 * Collapses all repeated THREE.Mesh and THREE.InstancedMesh objects across
 * active city cells into ONE global THREE.InstancedMesh per unique
 * (geometry/shared-base, material, castShadow, receiveShadow) key.
 *
 * - Light pools collapse to 1 draw call across the entire city.
 * - Interior windows collapse to 4 draw calls total (3 styles + storefront).
 * - Streetscape props & building modules collapse from ~1,700+ calls to < 120 calls.
 */
// Macro silhouettes (crown-*, setback-cap-*, belt-*, pier-*, corner-*) stay permanently visible
// across ALL distances for 100% silhouette invariance; only secondary breakup props are distance-culled.
const OUTER_DETAIL_PREFIXES = [
  'window-',
  'roof-water-tower-',
  'roof-hvac-',
  'facade-',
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
const ZERO_SCALE_MATRIX = new THREE.Matrix4().makeScale(0, 0, 0);
const IDENTITY_MATRIX = new THREE.Matrix4();

// Static merge threshold: buckets under this tri count sharing (material, castShadow, receiveShadow)
// collapse into ONE indexed world-space Mesh to slash draw calls without inflating rebuild time.
const MERGE_MAX_BUCKET_TRIS = 45_000;
// Heavy instanced pools at or above this tri count split into 4 NW/NE/SW/SE quadrants
// so Three.js frustum culling skips ~50–57% of off-screen triangles while keeping Calls << 150.
const QUADRANT_MIN_TRIS = 45_000;

function getGeometryTriCount(geom: THREE.BufferGeometry): number {
  const count = geom.index ? geom.index.count : geom.getAttribute('position')?.count ?? 0;
  return Math.floor(count / 3);
}

/**
 * Bakes multiple instance transforms of indexed/non-indexed geometries sharing one material
 * into a single indexed world-space BufferGeometry (zero shader changes, preserves vertexColors * instanceColor).
 */
function* bakeMergedWorldGeometry(
  buckets: BatchBucket[],
  budget?: BatchBudget,
): Generator<void, THREE.BufferGeometry, void> {
  let totalVertices = 0;
  let totalIndices = 0;
  for (const b of buckets) {
    const g = b.baseGeometry;
    const vCount = g.attributes.position.count;
    const iCount = g.index ? g.index.count : vCount;
    totalVertices += vCount * b.matrices.length;
    totalIndices += iCount * b.matrices.length;
  }

  const positions = new Float32Array(totalVertices * 3);
  const normals = new Float32Array(totalVertices * 3);
  const uvs = new Float32Array(totalVertices * 2);
  const colors = new Float32Array(totalVertices * 3);
  colors.fill(1.0);
  const indices =
    totalVertices <= 65535 ? new Uint16Array(totalIndices) : new Uint32Array(totalIndices);

  const vTmp = new THREE.Vector3();
  const nTmp = new THREE.Vector3();
  const normalMat = new THREE.Matrix3();
  let vOffset = 0;
  let iOffset = 0;

  for (const b of buckets) {
    const g = b.baseGeometry;
    const posAttr = g.attributes.position;
    const normAttr = g.attributes.normal;
    const uvAttr = g.attributes.uv;
    const colorAttr = g.attributes.color;
    const idxAttr = g.index;
    const vCount = posAttr.count;
    const iCount = idxAttr ? idxAttr.count : vCount;

    for (let m = 0; m < b.matrices.length; m++) {
      if (budget?.over()) yield;
      const mat = b.matrices[m];
      normalMat.getNormalMatrix(mat);
      const ic = b.hasColors ? b.colors[m] : null;
      const ir = ic ? ic.r : 1.0;
      const ig = ic ? ic.g : 1.0;
      const ib = ic ? ic.b : 1.0;

      for (let i = 0; i < vCount; i++) {
        vTmp.fromBufferAttribute(posAttr, i).applyMatrix4(mat);
        const p3 = (vOffset + i) * 3;
        positions[p3] = vTmp.x;
        positions[p3 + 1] = vTmp.y;
        positions[p3 + 2] = vTmp.z;

        if (normAttr) {
          nTmp.fromBufferAttribute(normAttr, i).applyMatrix3(normalMat).normalize();
          normals[p3] = nTmp.x;
          normals[p3 + 1] = nTmp.y;
          normals[p3 + 2] = nTmp.z;
        }
        if (uvAttr) {
          const u2 = (vOffset + i) * 2;
          uvs[u2] = uvAttr.getX(i);
          uvs[u2 + 1] = uvAttr.getY(i);
        }
        if (colorAttr) {
          colors[p3] = colorAttr.getX(i) * ir;
          colors[p3 + 1] = colorAttr.getY(i) * ig;
          colors[p3 + 2] = colorAttr.getZ(i) * ib;
        } else {
          colors[p3] = ir;
          colors[p3 + 1] = ig;
          colors[p3 + 2] = ib;
        }
      }

      if (idxAttr) {
        for (let i = 0; i < iCount; i++) {
          indices[iOffset + i] = idxAttr.getX(i) + vOffset;
        }
      } else {
        for (let i = 0; i < iCount; i++) {
          indices[iOffset + i] = vOffset + i;
        }
      }
      vOffset += vCount;
      iOffset += iCount;
    }
  }

  const merged = new THREE.BufferGeometry();
  merged.setIndex(new THREE.BufferAttribute(indices, 1));
  merged.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  merged.setAttribute('normal', new THREE.BufferAttribute(normals, 3));
  merged.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
  merged.setAttribute('color', new THREE.BufferAttribute(colors, 3));
  merged.computeBoundingBox();
  merged.computeBoundingSphere();
  return merged;
}

/** Cooperative per-frame time budget for incremental batch builds. */
export interface BatchBudget {
  /** Returns true once the current frame's slice of batch work is spent. */
  over(): boolean;
}

/** Synchronous wrapper (initial load, tests): drains the incremental builder to completion. */
export function buildGlobalInstancedBatches(
  cells: Iterable<THREE.Group>,
  cellFades?: ReadonlyMap<string, number>,
  includePropsPredicate?: (cell: THREE.Group) => boolean,
  includeOuterDetailPredicate?: (cell: THREE.Group) => boolean,
  chunkFadeBuffers?: Map<string, ChunkFadeBufferRange[]>,
  quadrantCenterX = 0,
  quadrantCenterZ = 0,
  propSlotMap?: Map<string, PropSlotRef[]>,
  displacedProps?: ReadonlyMap<string, THREE.Matrix4>,
): THREE.Group {
  const gen = buildGlobalInstancedBatchesIncremental(
    cells, cellFades, includePropsPredicate, includeOuterDetailPredicate, chunkFadeBuffers,
    quadrantCenterX, quadrantCenterZ, propSlotMap, displacedProps,
  );
  for (;;) {
    const r = gen.next();
    if (r.done) return r.value;
  }
}

/**
 * Generator form of the batch build. It yields whenever `budget.over()` so the caller can spread
 * the work over many frames (<= ~1 ms each) and only swap the finished group in on one cheap frame.
 */
export function* buildGlobalInstancedBatchesIncremental(
  cells: Iterable<THREE.Group>,
  cellFades?: ReadonlyMap<string, number>,
  includePropsPredicate?: (cell: THREE.Group) => boolean,
  includeOuterDetailPredicate?: (cell: THREE.Group) => boolean,
  chunkFadeBuffers?: Map<string, ChunkFadeBufferRange[]>,
  quadrantCenterX = 0,
  quadrantCenterZ = 0,
  propSlotMap?: Map<string, PropSlotRef[]>,
  displacedProps?: ReadonlyMap<string, THREE.Matrix4>,
  budget?: BatchBudget,
): Generator<void, THREE.Group, void> {
  propSlotMap?.clear();
  const outGroup = new THREE.Group();
  outGroup.name = 'city-global-batches';
  outGroup.matrixAutoUpdate = false;
  outGroup.updateMatrix();

  const buckets = new Map<string, BatchBucket>();
  const instMat = new THREE.Matrix4();
  const worldMat = new THREE.Matrix4();
  const tmpColor = new THREE.Color();

  for (const cell of cells) {
    if (budget?.over()) yield;
    cell.updateMatrixWorld(true);
    const includeProps = includePropsPredicate ? includePropsPredicate(cell) : true;
    const includeOuterDetail = includeOuterDetailPredicate
      ? includeOuterDetailPredicate(cell)
      : true;

    cell.traverse((obj) => {
      if (!(obj instanceof THREE.Mesh)) return;
      if (Array.isArray(obj.material)) return; // Skip multi-material if any

      const geom = obj.geometry;
      let mat: THREE.Material = obj.material;
      const name = obj.name || 'batched-mesh';
      const isCulledProp =
        name !== 'prop-lamp-pool' &&
        name !== 'prop-faa-beacon' &&
        name !== 'prop-parked-car-coupe' &&
        (name.startsWith('prop-') || name.startsWith('storefront-'));
      const isOuterDetail = OUTER_DETAIL_PREFIXES.some((p) => name.startsWith(p));

      if (!includeProps && isCulledProp) {
        return;
      }
      // Parked cars (1.6k tris each, never frustum-culled because Jolt moves them in place) are
      // only batched near the camera so distant chunks don't re-submit hundreds of cars.
      if (name === 'prop-parked-car-coupe' || name === 'prop-car-contact-shadow') {
        const r = CITY_CONFIG.streaming.parkedCarRenderRadius;
        const dx = cell.position.x - quadrantCenterX;
        const dz = cell.position.z - quadrantCenterZ;
        if (dx * dx + dz * dz > r * r) return;
      }
      if (!includeOuterDetail && isOuterDetail) return;

      // Guarantee every distance-culled detail mesh (`window-*`, `facade-*`, `roof-hvac-*`,
      // `roof-water-tower-*`, `prop-*`, `storefront-*`) has the smooth alpha distance-fade shader
      // without adding `discard` to permanent base building shell materials.
      if (isOuterDetail || isCulledProp) {
        const detailFadeColor = obj.userData.distanceFadeColor instanceof THREE.Color
          ? obj.userData.distanceFadeColor
          : undefined;
        mat = ensureDistanceFadeMaterial(mat, detailFadeColor);
      }

      // Window geometries are per-chunk shells sharing base position/normal/uv BufferAttributes;
      // key by mesh name + material uuid so all windows of one style merge into 1 draw call.
      const isWindow = name.startsWith('interior-windows-');
      const ownerCellKey = String(obj.userData.cellKey ?? cell.userData.cellKey ?? '');

      const key = isWindow
        ? `win:${name}:${mat.uuid}`
        : `std:${mat.uuid}:${geom.uuid}:${obj.castShadow ? 1 : 0}:${obj.receiveShadow ? 1 : 0}`;

      let bucket = buckets.get(key);
      if (!bucket) {
        bucket = {
          name,
          baseGeometry: geom,
          material: mat,
          castShadow: obj.castShadow,
          receiveShadow: obj.receiveShadow,
          matrices: [],
          colors: [],
          hasColors: false,
          propUids: [],
          blindHeights: [],
          lightStates: [],
          windowSeeds: [],
          roomKeys: [],
          fadeRanges: [],
          hasWindowAttrs: isWindow,
          hasChunkFadeAttr: false,
        };
        buckets.set(key, bucket);
      }

      const sourceCount = obj instanceof THREE.InstancedMesh ? obj.count : 1;
      if (isWindow && sourceCount > 0) {
        const start = bucket.matrices.length;
        const end = start + sourceCount;
        const last = bucket.fadeRanges.at(-1);
        if (last?.key === ownerCellKey) {
          last.end = end;
        } else {
          bucket.fadeRanges.push({ key: ownerCellKey, start, end });
        }
      }

      if (obj instanceof THREE.InstancedMesh) {
        const count = obj.count;
        const blindAttr = isWindow
          ? (geom.getAttribute('aBlindHeight') as THREE.InstancedBufferAttribute | undefined)
          : undefined;
        const lightAttr = isWindow
          ? (geom.getAttribute('aLightState') as THREE.InstancedBufferAttribute | undefined)
          : undefined;
        const seedAttr = isWindow
          ? (geom.getAttribute('aWindowSeed') as THREE.InstancedBufferAttribute | undefined)
          : undefined;

        const room = isWindow ? geom.getAttribute('aRoomKey') : undefined;
        const srcUids = DYNAMIC_PROP_NAMES.has(name)
          ? (obj.userData.propUids as string[] | undefined)
          : undefined;
        for (let i = 0; i < count; i++) {
          obj.getMatrixAt(i, instMat);
          worldMat.multiplyMatrices(obj.matrixWorld, instMat);
          bucket.matrices.push(worldMat.clone());
          if (srcUids && srcUids[i]) {
            bucket.propUids.push(srcUids[i]);
          }

          if (obj.instanceColor) {
            obj.getColorAt(i, tmpColor);
            bucket.colors.push(tmpColor.clone());
            bucket.hasColors = true;
          } else if (bucket.hasColors) {
            bucket.colors.push(new THREE.Color(0xffffff));
          }

          if (isWindow) {
            bucket.blindHeights.push(blindAttr ? blindAttr.getX(i) : 0);
            bucket.lightStates.push(lightAttr ? lightAttr.getX(i) : 0);
            bucket.windowSeeds.push(seedAttr ? seedAttr.getX(i) : 0.3);
            bucket.roomKeys.push(room?.getX(i) ?? -1, room?.getY(i) ?? 0, room?.getZ(i) ?? 0, room?.getW(i) ?? 0);
          }
        }
      } else {
        bucket.matrices.push(obj.matrixWorld.clone());
        if (bucket.hasColors) {
          bucket.colors.push(new THREE.Color(0xffffff));
        }
      }
    });
  }

  // Split buckets into:
  // 1) mergeGroups: low-count static buckets sharing (material, castShadow, receiveShadow) -> 1 indexed Mesh each.
  // 2) instancedBuckets: high-tri pools, window/fade/tree/crown/shrink/toggle meshes -> InstancedMesh (with optional 4-quadrant split).
  const mergeGroups = new Map<string, BatchBucket[]>();
  const instancedBuckets: BatchBucket[] = [];

  for (const bucket of buckets.values()) {
    const count = bucket.matrices.length;
    if (count === 0) continue;
    const trisPer = getGeometryTriCount(bucket.baseGeometry);
    const totalTris = trisPer * count;
    const opts = (bucket.material.userData?.analyticNightOptions ?? {}) as {
      distanceShrink?: boolean;
      illuminatedCrown?: boolean;
      treeFoliage?: boolean;
      vertexMorph?: boolean;
    };
    const canStaticMerge =
      !bucket.hasWindowAttrs &&
      !bucket.hasChunkFadeAttr &&
      !LIVE_TOGGLE_NAMES.has(bucket.name) &&
      !DYNAMIC_PROP_NAMES.has(bucket.name) &&
      !opts.distanceShrink &&
      !opts.illuminatedCrown &&
      !opts.treeFoliage &&
      !opts.vertexMorph &&
      totalTris <= MERGE_MAX_BUCKET_TRIS &&
      // Guard against blowing up Uint16 index / huge vertex buffers.
      bucket.baseGeometry.attributes.position.count * count <= 180_000;

    if (canStaticMerge) {
      const mKey = `${bucket.material.uuid}:${bucket.castShadow ? 1 : 0}:${bucket.receiveShadow ? 1 : 0}`;
      const list = mergeGroups.get(mKey);
      if (list) list.push(bucket);
      else mergeGroups.set(mKey, [bucket]);
    } else {
      instancedBuckets.push(bucket);
    }
  }

  for (const groupBuckets of mergeGroups.values()) {
    if (budget?.over()) yield;
    const first = groupBuckets[0];
    // If only a single bucket landed in the group, keep it as a lean InstancedMesh (no vertex duplication).
    if (groupBuckets.length === 1) {
      instancedBuckets.push(first);
      continue;
    }
    const mergedGeom = yield* bakeMergedWorldGeometry(groupBuckets, budget);
    // Use a 1-instance InstancedMesh with identity matrix so merged static batches share
    // the exact USE_INSTANCING shader variants with instanced pools (avoids +7 duplicate programs).
    const mesh = new THREE.InstancedMesh(mergedGeom, first.material, 1);
    mesh.setMatrixAt(0, IDENTITY_MATRIX);
    mesh.instanceMatrix.needsUpdate = true;
    mesh.name = first.name;
    mesh.castShadow = first.castShadow;
    mesh.receiveShadow = first.receiveShadow;
    mesh.renderOrder = RENDER_ORDER.CITY_OPAQUE;
    mesh.matrixAutoUpdate = false;
    mesh.updateMatrix();
    mesh.computeBoundingSphere();
    mesh.frustumCulled = true;
    mesh.userData.isMergedBatch = true;
    outGroup.add(mesh);
  }

  const emitInstancedBucket = function* (
    bucket: BatchBucket,
    indices: number[] | null,
    nameSuffix = '',
  ): Generator<void, void, void> {
    const count = indices ? indices.length : bucket.matrices.length;
    if (count === 0) return;

    let geometry = bucket.baseGeometry;
    if (bucket.hasWindowAttrs) {
      const winGeom = new THREE.BufferGeometry();
      winGeom.setIndex(bucket.baseGeometry.getIndex());
      winGeom.setAttribute('position', bucket.baseGeometry.getAttribute('position'));
      winGeom.setAttribute('normal', bucket.baseGeometry.getAttribute('normal'));
      winGeom.setAttribute('uv', bucket.baseGeometry.getAttribute('uv'));

      const blinds = indices ? new Float32Array(indices.map((i) => bucket.blindHeights[i])) : new Float32Array(bucket.blindHeights);
      const lights = indices ? new Float32Array(indices.map((i) => bucket.lightStates[i])) : new Float32Array(bucket.lightStates);
      const seeds = indices ? new Float32Array(indices.map((i) => bucket.windowSeeds[i])) : new Float32Array(bucket.windowSeeds);
      const rooms = new Float32Array(count * 4);
      if (indices) {
        for (let o = 0; o < count; o++) {
          const src = indices[o] * 4;
          rooms[o * 4] = bucket.roomKeys[src];
          rooms[o * 4 + 1] = bucket.roomKeys[src + 1];
          rooms[o * 4 + 2] = bucket.roomKeys[src + 2];
          rooms[o * 4 + 3] = bucket.roomKeys[src + 3];
        }
      } else {
        rooms.set(bucket.roomKeys);
      }
      const blindAttr = new THREE.InstancedBufferAttribute(blinds, 1);
      const lightAttr = new THREE.InstancedBufferAttribute(lights, 1);
      const seedAttr = new THREE.InstancedBufferAttribute(seeds, 1);
      blindAttr.needsUpdate = true;
      lightAttr.needsUpdate = true;
      seedAttr.needsUpdate = true;
      winGeom.setAttribute('aBlindHeight', blindAttr);
      winGeom.setAttribute('aLightState', lightAttr);
      winGeom.setAttribute('aWindowSeed', seedAttr);
      winGeom.setAttribute('aRoomKey', new THREE.InstancedBufferAttribute(rooms, 4));
      geometry = winGeom;
    } else if (bucket.hasChunkFadeAttr) {
      const fadeGeom = new THREE.BufferGeometry();
      fadeGeom.setIndex(bucket.baseGeometry.getIndex());
      for (const [attrName, attr] of Object.entries(bucket.baseGeometry.attributes)) {
        fadeGeom.setAttribute(attrName, attr);
      }
      geometry = fadeGeom;
    }

    if (bucket.hasWindowAttrs || bucket.hasChunkFadeAttr) {
      const values = new Float32Array(count);
      const attribute = new THREE.InstancedBufferAttribute(values, 1).setUsage(THREE.DynamicDrawUsage);
      if (!indices) {
        for (const { key, start, end } of bucket.fadeRanges) {
          const fade = cellFades?.get(key) ?? 1;
          values.fill(fade, start, end);
          if (chunkFadeBuffers && fade < 0.999) {
            const range = { attribute, start, end };
            const buffers = chunkFadeBuffers.get(key);
            if (buffers) buffers.push(range);
            else chunkFadeBuffers.set(key, [range]);
          }
        }
      } else {
        values.fill(1.0);
      }
      geometry.setAttribute('aChunkFade', attribute);
    }

    const mesh = new THREE.InstancedMesh(geometry, bucket.material, count);
    mesh.name = nameSuffix ? `${bucket.name}${nameSuffix}` : bucket.name;
    mesh.castShadow = bucket.castShadow;
    mesh.receiveShadow = bucket.receiveShadow;
    mesh.renderOrder = RENDER_ORDER.CITY_OPAQUE;
    mesh.matrixAutoUpdate = false;
    mesh.updateMatrix();
    if (bucket.hasWindowAttrs || bucket.hasChunkFadeAttr) {
      mesh.userData.hasChunkFade = true;
    }

    const isDynProp = DYNAMIC_PROP_NAMES.has(bucket.name);
    const isShadowMesh = ZERO_ON_DISPLACE_NAMES.has(bucket.name);
    for (let i = 0; i < count; i++) {
      if ((i & 1023) === 1023 && budget?.over()) yield;
      const src = indices ? indices[i] : i;
      const uid = isDynProp ? bucket.propUids[src] : undefined;
      const override = uid && displacedProps ? displacedProps.get(uid) : undefined;
      if (override) {
        mesh.setMatrixAt(i, isShadowMesh ? ZERO_SCALE_MATRIX : override);
      } else {
        mesh.setMatrixAt(i, bucket.matrices[src]);
      }
      if (uid && propSlotMap) {
        const list = propSlotMap.get(uid);
        if (list) list.push({ mesh, index: i, isShadow: isShadowMesh });
        else propSlotMap.set(uid, [{ mesh, index: i, isShadow: isShadowMesh }]);
      }
      if (bucket.hasColors) {
        mesh.setColorAt(i, bucket.colors[src] ?? tmpColor.setHex(0xffffff));
      }
    }
    mesh.instanceMatrix.needsUpdate = true;
    if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
    mesh.computeBoundingSphere();
    mesh.frustumCulled = !isDynProp;
    if (isDynProp) mesh.userData.isDynamicProp = true;
    outGroup.add(mesh);
  };

  const useQuadrants = CITY_CONFIG.streaming.quadrantCullingEnabled;
  const quadSuffixes = ['-nw', '-ne', '-sw', '-se'];

  for (const bucket of instancedBuckets) {
    if (budget?.over()) yield;
    const count = bucket.matrices.length;
    if (count === 0) continue;
    const totalTris = getGeometryTriCount(bucket.baseGeometry) * count;
    const hasTransitioningFade =
      (bucket.hasWindowAttrs || bucket.hasChunkFadeAttr) &&
      bucket.fadeRanges.some((r) => (cellFades?.get(r.key) ?? 1) < 0.999);

    if (
      useQuadrants &&
      totalTris >= QUADRANT_MIN_TRIS &&
      !hasTransitioningFade &&
      count >= 16 &&
      !DYNAMIC_PROP_NAMES.has(bucket.name)
    ) {
      const quads: number[][] = [[], [], [], []];
      for (let i = 0; i < count; i++) {
        const el = bucket.matrices[i].elements;
        const qx = el[12] >= quadrantCenterX ? 1 : 0;
        const qz = el[14] >= quadrantCenterZ ? 2 : 0;
        quads[qx + qz].push(i);
      }
      for (let q = 0; q < 4; q++) {
        if (quads[q].length > 0) {
          yield* emitInstancedBucket(bucket, quads[q], quadSuffixes[q]);
        }
      }
    } else {
      yield* emitInstancedBucket(bucket, null);
    }
  }

  return outGroup;
}

/**
 * Releases only the global InstancedMesh instance buffers & temporary window/merged attribute shells.
 * Shared geometries, materials, and textures owned by builders stay alive.
 */
export function disposeGlobalInstancedBatches(group: THREE.Group): void {
  group.traverse((obj) => {
    if (obj instanceof THREE.InstancedMesh) {
      if (obj.name.startsWith('interior-windows-') || obj.userData.hasChunkFade || obj.userData.isMergedBatch) {
        obj.geometry.dispose();
      }
      obj.dispose();
    } else if (obj instanceof THREE.Mesh && obj.userData.isMergedBatch) {
      obj.geometry.dispose();
    }
  });
}
