import * as THREE from 'three';

export interface VertexAOOptions {
  /** Apply street-level contact grime gradient (0.0m -> grimeHeight). */
  groundGrime?: boolean;
  /** Height in meters where street grime fades out to 1.0 (default 3.5m). */
  grimeHeight?: number;
  /** Brightness factor at y = 0 (default 0.55). */
  grimeMin?: number;
  /** Darken vertices underneath overhangs/ledges (e.g. 0.68). */
  overhangDarken?: number;
  /** Darken vertices near inner window recesses (z <= recessMaxZ). */
  recessDarken?: number;
  /** Z threshold for window recess shading (default 0.14m). */
  recessMaxZ?: number;
}

/**
 * Scales BoxGeometry UVs proportionally to real-world meters (default 1 repeat = 2.0m x 2.0m)
 * so masonry blocks and mortar lines stay consistent across narrow piers, wide walls, and tall towers.
 */
export function applyMetricBoxUVs(
  geometry: THREE.BufferGeometry,
  width: number,
  height: number,
  depth: number,
  repeatMeters = 2.0,
): void {
  const uvAttr = geometry.getAttribute('uv');
  const normAttr = geometry.getAttribute('normal');
  if (!uvAttr || !normAttr) return;

  for (let i = 0; i < uvAttr.count; i++) {
    const nx = Math.abs(normAttr.getX(i));
    const ny = Math.abs(normAttr.getY(i));
    const nz = Math.abs(normAttr.getZ(i));

    let uScale = width / repeatMeters;
    let vScale = height / repeatMeters;
    if (nx > 0.5) {
      // ±X faces: spanned by Z (width) and Y (height)
      uScale = depth / repeatMeters;
      vScale = height / repeatMeters;
    } else if (ny > 0.5) {
      // ±Y faces: spanned by X (width) and Z (depth)
      uScale = width / repeatMeters;
      vScale = depth / repeatMeters;
    } else if (nz > 0.5) {
      // ±Z faces: spanned by X (width) and Y (height)
      uScale = width / repeatMeters;
      vScale = height / repeatMeters;
    }

    uvAttr.setXY(i, uvAttr.getX(i) * uScale, uvAttr.getY(i) * vScale);
  }
  uvAttr.needsUpdate = true;
}

/**
 * Bakes zero-cost Ambient Occlusion into a vertex `color` attribute:
 * - Street-level grime gradient (0.0m -> 3.5m, 0.55 -> 1.0)
 * - Overhang / underside contact shadow (0.65–0.75)
 * - Window recess shading (0.7)
 */
export function applyBuildingVertexAO(
  geometry: THREE.BufferGeometry,
  options: VertexAOOptions = {},
): THREE.BufferGeometry {
  const posAttr = geometry.getAttribute('position');
  const normAttr = geometry.getAttribute('normal');
  if (!posAttr) return geometry;

  const {
    groundGrime = false,
    grimeHeight = 3.5,
    grimeMin = 0.55,
    overhangDarken = 1.0,
    recessDarken = 1.0,
    recessMaxZ = 0.14,
  } = options;

  const colors = new Float32Array(posAttr.count * 3);
  for (let i = 0; i < posAttr.count; i++) {
    let ao = 1.0;

    if (groundGrime) {
      const y = posAttr.getY(i);
      const t = Math.max(0, Math.min(1, y / grimeHeight));
      // Smoothstep-like curve for natural street dirt falloff
      const smooth = t * t * (3 - 2 * t);
      ao *= grimeMin + smooth * (1.0 - grimeMin);
    }

    if (overhangDarken < 1.0 && normAttr && normAttr.getY(i) < -0.5) {
      ao *= overhangDarken;
    }

    if (recessDarken < 1.0) {
      const z = posAttr.getZ(i);
      if (z <= recessMaxZ) {
        ao *= recessDarken;
      }
    }

    const idx = i * 3;
    colors[idx] = ao;
    colors[idx + 1] = ao;
    colors[idx + 2] = ao;
  }

  geometry.setAttribute('color', new THREE.BufferAttribute(colors, 3));
  return geometry;
}

/** Attaches a sequential Uint16/Uint32 index buffer if a geometry is unindexed (preserves winding, normals, bounds). */
export function ensureSequentialIndex<T extends THREE.BufferGeometry>(geometry: T): T {
  if (geometry.index) return geometry;
  const pos = geometry.getAttribute('position');
  if (!pos || pos.count === 0) return geometry;
  const indices =
    pos.count <= 65535 ? new Uint16Array(pos.count) : new Uint32Array(pos.count);
  for (let i = 0; i < pos.count; i++) indices[i] = i;
  geometry.setIndex(new THREE.BufferAttribute(indices, 1));
  return geometry;
}

/**
 * Ensures a geometry has a white vertex `color` attribute so materials with
 * `vertexColors: true` render correctly even on simple core boxes.
 */
export function ensureVertexColors(geometry: THREE.BufferGeometry): THREE.BufferGeometry {
  if (geometry.getAttribute('color')) return geometry;
  const posAttr = geometry.getAttribute('position');
  if (!posAttr) return geometry;
  const colors = new Float32Array(posAttr.count * 3);
  colors.fill(1.0);
  geometry.setAttribute('color', new THREE.BufferAttribute(colors, 3));
  return geometry;
}

/**
 * Creates a translated BoxGeometry with metric-scaled UVs baked into its vertices.
 */
export function createBoxPart(
  width: number,
  height: number,
  depth: number,
  x: number,
  y: number,
  z: number,
  aoOptions?: VertexAOOptions,
): THREE.BufferGeometry {
  const geom = new THREE.BoxGeometry(width, height, depth);
  applyMetricBoxUVs(geom, width, height, depth, 2.0);
  geom.translate(x, y, z);
  if (aoOptions) {
    applyBuildingVertexAO(geom, aoOptions);
  }
  return geom;
}

/**
 * Creates a translated CylinderGeometry baked into its vertices.
 */
export function createCylinderPart(
  radiusTop: number,
  radiusBottom: number,
  height: number,
  radialSegments: number,
  x: number,
  y: number,
  z: number,
  aoOptions?: VertexAOOptions,
): THREE.BufferGeometry {
  const geom = new THREE.CylinderGeometry(radiusTop, radiusBottom, height, radialSegments);
  geom.translate(x, y, z);
  if (aoOptions) {
    applyBuildingVertexAO(geom, aoOptions);
  }
  return geom;
}

/**
 * Removes bottom-facing (-Y) triangles from a solid box-like geometry while preserving
 * winding order, normals, remaining attributes, and the original bounding box extents.
 * Unused vertices stay in place so bounding boxes remain exact; they are simply unreferenced.
 */
export function stripHiddenBottomFaces<T extends THREE.BufferGeometry>(geometry: T): T {
  const normal = geometry.getAttribute('normal');
  if (!normal) return geometry;
  const index = geometry.getIndex();
  if (index) {
    const kept: number[] = [];
    for (let i = 0; i < index.count; i += 3) {
      const a = index.getX(i);
      const b = index.getX(i + 1);
      const c = index.getX(i + 2);
      const avgY = (normal.getY(a) + normal.getY(b) + normal.getY(c)) / 3;
      if (avgY < -0.5) continue;
      kept.push(a, b, c);
    }
    const IndexArray = index.array instanceof Uint16Array ? Uint16Array : Uint32Array;
    geometry.setIndex(new THREE.BufferAttribute(new IndexArray(kept), 1));
  }
  geometry.clearGroups();
  geometry.computeBoundingBox();
  geometry.computeBoundingSphere();
  return geometry;
}

/**
 * Removes top-facing triangles from a solid box-like geometry whose top is
 * completely covered by an overlapping roof slab. All non-top faces, including
 * the bottom-facing seam, are retained. The geometry's vertex attributes and
 * bounds are unchanged.
 */
export function stripHiddenTopFaces<T extends THREE.BufferGeometry>(geometry: T): T {
  const normal = geometry.getAttribute('normal');
  if (!normal) return geometry;
  const index = geometry.getIndex();
  if (index) {
    const kept: number[] = [];
    for (let i = 0; i < index.count; i += 3) {
      const a = index.getX(i);
      const b = index.getX(i + 1);
      const c = index.getX(i + 2);
      const avgY = (normal.getY(a) + normal.getY(b) + normal.getY(c)) / 3;
      if (avgY > 0.5) continue;
      kept.push(a, b, c);
    }
    const IndexArray = index.array instanceof Uint16Array ? Uint16Array : Uint32Array;
    geometry.setIndex(new THREE.BufferAttribute(new IndexArray(kept), 1));
  }
  geometry.clearGroups();
  geometry.computeBoundingBox();
  geometry.computeBoundingSphere();
  return geometry;
}

/**
 * Merges multiple indexed or non-indexed BufferGeometries with matching
 * position/normal/uv/color attributes into a single INDEXED BufferGeometry
 * (Uint16 when totalVertices <= 65535, Uint32 otherwise) so repeated vertices
 * share the GPU post-transform cache instead of duplicating 3x per triangle.
 * Disposes the input part geometries after merging.
 */
export function mergeBufferGeometries(parts: THREE.BufferGeometry[]): THREE.BufferGeometry {
  if (parts.length === 0) {
    return new THREE.BufferGeometry();
  }

  let totalVertices = 0;
  let totalIndices = 0;
  for (const g of parts) {
    const count = g.attributes.position.count;
    totalVertices += count;
    totalIndices += g.index ? g.index.count : count;
  }

  const positions = new Float32Array(totalVertices * 3);
  const normals = new Float32Array(totalVertices * 3);
  const uvs = new Float32Array(totalVertices * 2);
  const colors = new Float32Array(totalVertices * 3);
  colors.fill(1.0);

  const indices =
    totalVertices <= 65535 ? new Uint16Array(totalIndices) : new Uint32Array(totalIndices);

  let vOffset = 0;
  let iOffset = 0;
  for (const g of parts) {
    const posAttr = g.attributes.position;
    const normAttr = g.attributes.normal;
    const uvAttr = g.attributes.uv;
    const colorAttr = g.attributes.color;
    const count = posAttr.count;

    positions.set(posAttr.array as Float32Array, vOffset * 3);
    if (normAttr) {
      normals.set(normAttr.array as Float32Array, vOffset * 3);
    }
    if (uvAttr) {
      uvs.set(uvAttr.array as Float32Array, vOffset * 2);
    }
    if (colorAttr) {
      colors.set(colorAttr.array as Float32Array, vOffset * 3);
    }

    if (g.index) {
      const idxArr = g.index.array;
      for (let i = 0; i < idxArr.length; i++) {
        indices[iOffset + i] = idxArr[i] + vOffset;
      }
      iOffset += idxArr.length;
    } else {
      for (let i = 0; i < count; i++) {
        indices[iOffset + i] = vOffset + i;
      }
      iOffset += count;
    }

    vOffset += count;
    g.dispose();
  }

  const merged = new THREE.BufferGeometry();
  merged.setIndex(new THREE.BufferAttribute(indices, 1));
  merged.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  merged.setAttribute('normal', new THREE.BufferAttribute(normals, 3));
  merged.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
  merged.setAttribute('color', new THREE.BufferAttribute(colors, 3));
  merged.computeBoundingSphere();
  return merged;
}
