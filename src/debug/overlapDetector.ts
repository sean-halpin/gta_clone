import * as THREE from 'three';

export interface OverlapFinding {
  meshA: string;
  meshB: string;
  instanceA: number;
  instanceB: number;
  normal: [number, number, number];
  planeDistance: number;
  point: [number, number, number];
}

export interface VolumeOverlapFinding {
  meshA: string;
  meshB: string;
  instanceA: number;
  instanceB: number;
  point: [number, number, number];
  volume: number;
}

export interface OverlapReport {
  totalTriangles: number;
  overlapCount: number;
  overlaps: OverlapFinding[];
  volumeOverlapCount: number;
  volumeOverlaps: VolumeOverlapFinding[];
}

export interface DetectOverlapOptions {
  /** Quantization step for coplanar distance buckets in meters (default 0.002m = 2mm). */
  planeEpsilon?: number;
  /** Minimum interior overlap margin in meters to ignore edge-to-edge touching seams (default 0.02m). */
  edgeMargin?: number;
  /** Shrink epsilon for 3D AABB volume intersection testing in meters (default 0.005m = 5mm). */
  volumeEpsilon?: number;
  /** Maximum overlap findings collected before stopping (default 200). */
  maxFindings?: number;
  /** Whether to log warnings to console when overlaps are found (default true). */
  logWarnings?: boolean;
  /** Optional list of mesh name prefixes to skip (e.g. additive ground decals). */
  ignorePrefixes?: string[];
}

interface WorldTriangle {
  meshName: string;
  instanceIndex: number;
  nx: number;
  ny: number;
  nz: number;
  d: number;
  minX: number;
  maxX: number;
  minY: number;
  maxY: number;
  minZ: number;
  maxZ: number;
  cx: number;
  cy: number;
  cz: number;
}

const MUTUALLY_EXCLUSIVE_TYPES = new Set([
  'wall',
  'entrance',
  'storefront',
  'rusticated',
  'window',
  'pier',
]);

export interface SlotConflict {
  buildingId: string;
  tier: number;
  face: number;
  bayIndex: number;
  existing: string;
  incoming: string;
}

/**
 * Lightweight assembly-time registry that catches mutually exclusive structural
 * bays placed at the same (tier, face, bayIndex) coordinate.
 */
export class SlotOccupancyTracker {
  private readonly occupied = new Map<string, string>();
  readonly conflicts: SlotConflict[] = [];

  registerSlot(
    buildingId: string,
    tier: number,
    face: number,
    bayIndex: number,
    componentType: string,
  ): boolean {
    if (!MUTUALLY_EXCLUSIVE_TYPES.has(componentType)) {
      return true;
    }

    const key = `${buildingId}:${tier}:${face}:${bayIndex}`;
    const existing = this.occupied.get(key);
    if (existing) {
      const conflict: SlotConflict = {
        buildingId,
        tier,
        face,
        bayIndex,
        existing,
        incoming: componentType,
      };
      this.conflicts.push(conflict);
      console.warn(
        `[SlotOccupancyTracker] Duplicate structural bay in ${buildingId} at tier=${tier} face=${face} bay=${bayIndex}: "${existing}" vs "${componentType}"`,
      );
      return false;
    }

    this.occupied.set(key, componentType);
    return true;
  }

  getOccupiedCount(): number {
    return this.occupied.size;
  }
}

/**
 * Scans both THREE.Mesh and THREE.InstancedMesh objects beneath `rootObject`
 * for coplanar overlapping triangles (< 2mm separation) that cause Z-fighting.
 */
export function detectOverlappingGeometry(
  rootObject: THREE.Object3D,
  options: DetectOverlapOptions = {},
): OverlapReport {
  const {
    planeEpsilon = 0.002,
    edgeMargin = 0.02,
    volumeEpsilon = 0.005,
    maxFindings = 200,
    logWarnings = true,
    ignorePrefixes = ['prop-lamp-pool'],
  } = options;

  rootObject.updateMatrixWorld(true);

  const buckets = new Map<string, WorldTriangle[]>();
  const partBoxes: Array<{
    meshName: string;
    instanceIndex: number;
    box: THREE.Box3;
  }> = [];
  const localBox = new THREE.Box3();
  const vA = new THREE.Vector3();
  const vB = new THREE.Vector3();
  const vC = new THREE.Vector3();
  const e1 = new THREE.Vector3();
  const e2 = new THREE.Vector3();
  const normal = new THREE.Vector3();
  const instMat = new THREE.Matrix4();
  const worldMat = new THREE.Matrix4();

  let totalTriangles = 0;

  const pushTriangle = (
    meshName: string,
    instanceIndex: number,
    a: THREE.Vector3,
    b: THREE.Vector3,
    c: THREE.Vector3,
  ) => {
    e1.subVectors(b, a);
    e2.subVectors(c, a);
    normal.crossVectors(e1, e2);
    const area2 = normal.length();
    if (area2 < 1e-6) return;

    normal.divideScalar(area2);
    const d = normal.dot(a);

    const qnx = Math.round(normal.x * 20);
    const qny = Math.round(normal.y * 20);
    const qnz = Math.round(normal.z * 20);
    const qd = Math.round(d / planeEpsilon);
    const bucketKey = `${qnx},${qny},${qnz}:${qd}`;

    const tri: WorldTriangle = {
      meshName,
      instanceIndex,
      nx: normal.x,
      ny: normal.y,
      nz: normal.z,
      d,
      minX: Math.min(a.x, b.x, c.x),
      maxX: Math.max(a.x, b.x, c.x),
      minY: Math.min(a.y, b.y, c.y),
      maxY: Math.max(a.y, b.y, c.y),
      minZ: Math.min(a.z, b.z, c.z),
      maxZ: Math.max(a.z, b.z, c.z),
      cx: (a.x + b.x + c.x) / 3,
      cy: (a.y + b.y + c.y) / 3,
      cz: (a.z + b.z + c.z) / 3,
    };

    let list = buckets.get(bucketKey);
    if (!list) {
      list = [];
      buckets.set(bucketKey, list);
    }
    list.push(tri);
    totalTriangles += 1;
  };

  rootObject.traverse((obj) => {
    if (!(obj instanceof THREE.Mesh)) return;
    const meshName = obj.name || 'unnamed-mesh';
    if (ignorePrefixes.some((p) => meshName.startsWith(p))) return;

    const geom = obj.geometry;
    const pos = geom.getAttribute('position');
    if (!pos) return;
    const index = geom.getIndex();
    const triCount = index ? Math.floor(index.count / 3) : Math.floor(pos.count / 3);

    const isInstanced = obj instanceof THREE.InstancedMesh;
    const instanceCount = isInstanced ? obj.count : 1;

    if (!geom.boundingBox) {
      geom.computeBoundingBox();
    }

    for (let inst = 0; inst < instanceCount; inst++) {
      if (isInstanced) {
        obj.getMatrixAt(inst, instMat);
        worldMat.multiplyMatrices(obj.matrixWorld, instMat);
      } else {
        worldMat.copy(obj.matrixWorld);
      }

      if (geom.boundingBox) {
        localBox.copy(geom.boundingBox).applyMatrix4(worldMat);
        // Shrink AABB slightly on all sides so touching flush surfaces don't false-positive.
        localBox.min.addScalar(volumeEpsilon);
        localBox.max.subScalar(volumeEpsilon);
        if (
          localBox.min.x < localBox.max.x &&
          localBox.min.y < localBox.max.y &&
          localBox.min.z < localBox.max.z
        ) {
          partBoxes.push({ meshName, instanceIndex: inst, box: localBox.clone() });
        }
      }

      for (let t = 0; t < triCount; t++) {
        const i0 = index ? index.getX(t * 3) : t * 3;
        const i1 = index ? index.getX(t * 3 + 1) : t * 3 + 1;
        const i2 = index ? index.getX(t * 3 + 2) : t * 3 + 2;

        vA.fromBufferAttribute(pos, i0).applyMatrix4(worldMat);
        vB.fromBufferAttribute(pos, i1).applyMatrix4(worldMat);
        vC.fromBufferAttribute(pos, i2).applyMatrix4(worldMat);
        pushTriangle(meshName, inst, vA, vB, vC);
      }
    }
  });

  const overlaps: OverlapFinding[] = [];
  let overlapCount = 0;

  for (const list of buckets.values()) {
    if (list.length < 2) continue;
    for (let i = 0; i < list.length; i++) {
      const a = list[i];
      for (let j = i + 1; j < list.length; j++) {
        const b = list[j];
        // Ignore triangles belonging to the exact same mesh & instance.
        if (a.meshName === b.meshName && a.instanceIndex === b.instanceIndex) {
          continue;
        }
        // Require same-facing normal within ~5 degrees and plane distance < planeEpsilon.
        const dotN = a.nx * b.nx + a.ny * b.ny + a.nz * b.nz;
        if (dotN < 0.995) continue;
        if (Math.abs(a.d - b.d) >= planeEpsilon) continue;

        // Require interior overlap along all axes (ignoring tiny touching seams).
        const overlapX = Math.min(a.maxX, b.maxX) - Math.max(a.minX, b.minX);
        const overlapY = Math.min(a.maxY, b.maxY) - Math.max(a.minY, b.minY);
        const overlapZ = Math.min(a.maxZ, b.maxZ) - Math.max(a.minZ, b.minZ);

        const absX = Math.abs(a.nx);
        const absY = Math.abs(a.ny);
        const absZ = Math.abs(a.nz);

        const axisOkX = absX > 0.7 || overlapX > edgeMargin;
        const axisOkY = absY > 0.7 || overlapY > edgeMargin;
        const axisOkZ = absZ > 0.7 || overlapZ > edgeMargin;

        if (axisOkX && axisOkY && axisOkZ) {
          overlapCount += 1;
          if (overlaps.length < maxFindings) {
            overlaps.push({
              meshA: a.meshName,
              meshB: b.meshName,
              instanceA: a.instanceIndex,
              instanceB: b.instanceIndex,
              normal: [Number(a.nx.toFixed(2)), Number(a.ny.toFixed(2)), Number(a.nz.toFixed(2))],
              planeDistance: Number(Math.abs(a.d - b.d).toFixed(4)),
              point: [
                Number(((a.cx + b.cx) * 0.5).toFixed(2)),
                Number(((a.cy + b.cy) * 0.5).toFixed(2)),
                Number(((a.cz + b.cz) * 0.5).toFixed(2)),
              ],
            });
          }
        }
      }
    }
  }

  // 2. Shrunk AABB 3D volume intersection check between distinct sibling parts/instances.
  const volumeOverlaps: VolumeOverlapFinding[] = [];
  let volumeOverlapCount = 0;
  const interBox = new THREE.Box3();
  const interCenter = new THREE.Vector3();
  const interSize = new THREE.Vector3();

  for (let i = 0; i < partBoxes.length; i++) {
    const a = partBoxes[i];
    for (let j = i + 1; j < partBoxes.length; j++) {
      const b = partBoxes[j];
      if (a.meshName === b.meshName && a.instanceIndex === b.instanceIndex) {
        continue;
      }
      if (!a.box.intersectsBox(b.box)) continue;

      interBox.copy(a.box).intersect(b.box);
      interBox.getSize(interSize);
      const volume = interSize.x * interSize.y * interSize.z;
      if (volume <= 0) continue;

      interBox.getCenter(interCenter);
      volumeOverlapCount += 1;
      if (volumeOverlaps.length < maxFindings) {
        volumeOverlaps.push({
          meshA: a.meshName,
          meshB: b.meshName,
          instanceA: a.instanceIndex,
          instanceB: b.instanceIndex,
          point: [
            Number(interCenter.x.toFixed(2)),
            Number(interCenter.y.toFixed(2)),
            Number(interCenter.z.toFixed(2)),
          ],
          volume: Number(volume.toFixed(4)),
        });
      }
    }
  }

  if (logWarnings && (overlapCount > 0 || volumeOverlapCount > 0)) {
    console.warn(
      `[overlapDetector] Found ${overlapCount} coplanar overlaps and ${volumeOverlapCount} 3D volume intersections across ${totalTriangles} triangles.`,
      { coplanar: overlaps.slice(0, 8), volume: volumeOverlaps.slice(0, 8) },
    );
  }

  return { totalTriangles, overlapCount, overlaps, volumeOverlapCount, volumeOverlaps };
}
