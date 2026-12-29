import * as THREE from 'three';
import { CITY_CONFIG } from '../config/cityConfig';
import {
  ensureDistanceFadeMaterial,
  getChunkFadeMaterial,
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

interface BatchBucket {
  name: string;
  baseGeometry: THREE.BufferGeometry;
  material: THREE.Material;
  castShadow: boolean;
  receiveShadow: boolean;
  matrices: THREE.Matrix4[];
  colors: THREE.Color[];
  hasColors: boolean;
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

export function buildGlobalInstancedBatches(
  cells: Iterable<THREE.Group>,
  cellFades?: ReadonlyMap<string, number>,
  includePropsPredicate?: (cell: THREE.Group) => boolean,
  includeOuterDetailPredicate?: (cell: THREE.Group) => boolean,
  chunkFadeBuffers?: Map<string, ChunkFadeBufferRange[]>,
): THREE.Group {
  const outGroup = new THREE.Group();
  outGroup.name = 'city-global-batches';
  outGroup.matrixAutoUpdate = false;
  outGroup.updateMatrix();

  const buckets = new Map<string, BatchBucket>();
  const instMat = new THREE.Matrix4();
  const worldMat = new THREE.Matrix4();
  const tmpColor = new THREE.Color();

  for (const cell of cells) {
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
        (name.startsWith('prop-') || name.startsWith('storefront-'));
      const isOuterDetail = OUTER_DETAIL_PREFIXES.some((p) => name.startsWith(p));

      if (!includeProps && isCulledProp) {
        return;
      }
      if (!includeOuterDetail && isOuterDetail) return;

      // Guarantee every distance-culled detail mesh (`window-*`, `facade-*`, `roof-hvac-*`,
      // `roof-water-tower-*`, `prop-*`, `storefront-*`) has the Bayer distance-dither shader
      // without adding `discard` to permanent base building shell materials.
      if (isOuterDetail || isCulledProp) {
        mat = ensureDistanceFadeMaterial(mat);
      }

      // Window geometries are per-chunk shells sharing base position/normal/uv BufferAttributes;
      // key by mesh name + material uuid so all windows of one style merge into 1 draw call.
      const isWindow = name.startsWith('interior-windows-');
      const ownerCellKey = String(obj.userData.cellKey ?? cell.userData.cellKey ?? '');
      const cellFadeVal = cellFades?.get(ownerCellKey) ?? 1.0;
      const isTransitioningShell =
        !isWindow &&
        CITY_CONFIG.streaming.ditherFadeEnabled &&
        CITY_CONFIG.streaming.chunkShellDitherEnabled &&
        cellFadeVal < 0.999 &&
        mat instanceof THREE.MeshStandardMaterial;

      if (isTransitioningShell) {
        mat = getChunkFadeMaterial(mat);
      }

      const key = isWindow
        ? `win:${name}:${mat.uuid}`
        : `std:${mat.uuid}:${geom.uuid}:${obj.castShadow ? 1 : 0}:${obj.receiveShadow ? 1 : 0}:${isTransitioningShell ? 1 : 0}`;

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
          blindHeights: [],
          lightStates: [],
          windowSeeds: [],
          roomKeys: [],
          fadeRanges: [],
          hasWindowAttrs: isWindow,
          hasChunkFadeAttr: isTransitioningShell,
        };
        buckets.set(key, bucket);
      }

      const sourceCount = obj instanceof THREE.InstancedMesh ? obj.count : 1;
      if ((isWindow || isTransitioningShell) && sourceCount > 0) {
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
        for (let i = 0; i < count; i++) {
          obj.getMatrixAt(i, instMat);
          worldMat.multiplyMatrices(obj.matrixWorld, instMat);
          bucket.matrices.push(worldMat.clone());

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

  for (const bucket of buckets.values()) {
    const count = bucket.matrices.length;
    if (count === 0) continue;

    let geometry = bucket.baseGeometry;
    if (bucket.hasWindowAttrs) {
      // Share base vertex attributes with zero buffer duplication, attach global instance attributes.
      const winGeom = new THREE.BufferGeometry();
      winGeom.setIndex(bucket.baseGeometry.getIndex());
      winGeom.setAttribute('position', bucket.baseGeometry.getAttribute('position'));
      winGeom.setAttribute('normal', bucket.baseGeometry.getAttribute('normal'));
      winGeom.setAttribute('uv', bucket.baseGeometry.getAttribute('uv'));

      const blindAttr = new THREE.InstancedBufferAttribute(
        new Float32Array(bucket.blindHeights),
        1,
      );
      const lightAttr = new THREE.InstancedBufferAttribute(
        new Float32Array(bucket.lightStates),
        1,
      );
      const seedAttr = new THREE.InstancedBufferAttribute(
        new Float32Array(bucket.windowSeeds),
        1,
      );
      blindAttr.needsUpdate = true;
      lightAttr.needsUpdate = true;
      seedAttr.needsUpdate = true;
      winGeom.setAttribute('aBlindHeight', blindAttr);
      winGeom.setAttribute('aLightState', lightAttr);
      winGeom.setAttribute('aWindowSeed', seedAttr);
      winGeom.setAttribute('aRoomKey', new THREE.InstancedBufferAttribute(new Float32Array(bucket.roomKeys), 4));
      geometry = winGeom;
    } else if (bucket.hasChunkFadeAttr) {
      // Lightweight wrapper sharing all base attributes + per-instance aChunkFade for transitioning chunks.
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
      for (const { key, start, end } of bucket.fadeRanges) {
        const fade = cellFades?.get(key) ?? 1;
        values.fill(fade, start, end);
        if (chunkFadeBuffers && fade < 0.999) {
          const range = { attribute, start, end };
          const buffers = chunkFadeBuffers.get(key);
          if (buffers) {
            buffers.push(range);
          } else {
            chunkFadeBuffers.set(key, [range]);
          }
        }
      }
      geometry.setAttribute('aChunkFade', attribute);
    }

    const mesh = new THREE.InstancedMesh(geometry, bucket.material, count);
    mesh.name = bucket.name;
    mesh.castShadow = bucket.castShadow;
    mesh.receiveShadow = bucket.receiveShadow;
    mesh.renderOrder = RENDER_ORDER.CITY_OPAQUE;
    mesh.matrixAutoUpdate = false;
    mesh.updateMatrix();
    if (bucket.hasWindowAttrs || bucket.hasChunkFadeAttr) {
      mesh.userData.hasChunkFade = true;
    }

    for (let i = 0; i < count; i++) {
      mesh.setMatrixAt(i, bucket.matrices[i]);
      if (bucket.hasColors) {
        mesh.setColorAt(i, bucket.colors[i] ?? tmpColor.setHex(0xffffff));
      }
    }
    mesh.instanceMatrix.needsUpdate = true;
    if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
    mesh.computeBoundingSphere();
    mesh.frustumCulled = true;
    outGroup.add(mesh);
  }

  return outGroup;
}

/**
 * Releases only the global InstancedMesh instance buffers & temporary window attribute shells.
 * Shared geometries, materials, and textures owned by builders stay alive.
 */
export function disposeGlobalInstancedBatches(group: THREE.Group): void {
  group.traverse((obj) => {
    if (obj instanceof THREE.InstancedMesh) {
      if (obj.name.startsWith('interior-windows-') || obj.userData.hasChunkFade) {
        obj.geometry.dispose();
      }
      obj.dispose();
    }
  });
}
