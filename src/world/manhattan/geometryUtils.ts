import * as THREE from 'three';

/**
 * Creates a translated BoxGeometry whose local position is baked into its vertices.
 * Useful for composing modular parts into a single instanced BufferGeometry.
 */
export function createBoxPart(
  width: number,
  height: number,
  depth: number,
  x: number,
  y: number,
  z: number,
): THREE.BufferGeometry {
  const geom = new THREE.BoxGeometry(width, height, depth);
  geom.translate(x, y, z);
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
): THREE.BufferGeometry {
  const geom = new THREE.CylinderGeometry(radiusTop, radiusBottom, height, radialSegments);
  geom.translate(x, y, z);
  return geom;
}

/**
 * Merges multiple indexed or non-indexed BufferGeometries with matching
 * position/normal/uv attributes into a single non-indexed BufferGeometry
 * so they can be rendered via one THREE.InstancedMesh draw call.
 * Disposes the input part geometries after merging.
 */
export function mergeBufferGeometries(parts: THREE.BufferGeometry[]): THREE.BufferGeometry {
  if (parts.length === 0) {
    return new THREE.BufferGeometry();
  }

  const normalized = parts.map((g) => (g.index ? g.toNonIndexed() : g));

  let totalVertices = 0;
  for (const g of normalized) {
    totalVertices += g.attributes.position.count;
  }

  const positions = new Float32Array(totalVertices * 3);
  const normals = new Float32Array(totalVertices * 3);
  const uvs = new Float32Array(totalVertices * 2);

  let vOffset = 0;
  for (const g of normalized) {
    const posAttr = g.attributes.position;
    const normAttr = g.attributes.normal;
    const uvAttr = g.attributes.uv;
    const count = posAttr.count;

    positions.set(posAttr.array as Float32Array, vOffset * 3);
    if (normAttr) {
      normals.set(normAttr.array as Float32Array, vOffset * 3);
    }
    if (uvAttr) {
      uvs.set(uvAttr.array as Float32Array, vOffset * 2);
    }

    vOffset += count;
    g.dispose();
  }

  for (const g of parts) {
    g.dispose();
  }

  const merged = new THREE.BufferGeometry();
  merged.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  merged.setAttribute('normal', new THREE.BufferAttribute(normals, 3));
  merged.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
  merged.computeBoundingSphere();
  return merged;
}
