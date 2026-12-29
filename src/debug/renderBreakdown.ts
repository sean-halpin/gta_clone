import * as THREE from 'three';

export interface BreakdownRow {
  name: string;
  material: string;
  meshes: number;
  instances: number;
  triangles: number;
  calls: number;
}

export interface RenderBreakdown {
  main: { calls: number; triangles: number; topByTriangles: BreakdownRow[]; topByCalls: BreakdownRow[] };
  shadow: { calls: number; triangles: number; topByTriangles: BreakdownRow[]; topByCalls: BreakdownRow[] };
  programs: Array<{ name: string; type: string; usedTimes: number; cacheKey: string; users: string[] }>;
  programCount: number;
}

function geometryTris(geom: THREE.BufferGeometry): number {
  const full = geom.index ? geom.index.count : (geom.getAttribute('position')?.count ?? 0);
  const count = geom.drawRange && Number.isFinite(geom.drawRange.count)
    ? Math.min(full, geom.drawRange.count)
    : full;
  return Math.floor(count / 3);
}

function collect(scene: THREE.Object3D, frustum: THREE.Frustum, shadowPass: boolean): Map<string, BreakdownRow> {
  const rows = new Map<string, BreakdownRow>();
  const sphere = new THREE.Sphere();
  scene.traverseVisible((obj) => {
    if (!(obj instanceof THREE.Mesh)) return;
    if (shadowPass && !obj.castShadow) return;
    const geom = obj.geometry as THREE.BufferGeometry;
    if (!geom) return;
    if (obj.frustumCulled && !shadowPass) {
      if (!geom.boundingSphere) geom.computeBoundingSphere();
      if (geom.boundingSphere) {
        sphere.copy(geom.boundingSphere).applyMatrix4(obj.matrixWorld);
        if (obj instanceof THREE.InstancedMesh && obj.boundingSphere) {
          sphere.copy(obj.boundingSphere).applyMatrix4(obj.matrixWorld);
        }
        if (!frustum.intersectsSphere(sphere)) return;
      }
    }
    const mat = (Array.isArray(obj.material) ? obj.material[0] : obj.material) as THREE.Material;
    const instances = obj instanceof THREE.InstancedMesh ? obj.count : 1;
    const key = `${obj.name || '(unnamed)'}|${mat?.name || mat?.type}`;
    let row = rows.get(key);
    if (!row) {
      row = { name: obj.name || '(unnamed)', material: `${mat?.type}:${mat?.name ?? ''}`, meshes: 0, instances: 0, triangles: 0, calls: 0 };
      rows.set(key, row);
    }
    row.meshes += 1;
    row.instances += instances;
    row.triangles += geometryTris(geom) * instances;
    row.calls += 1;
  });
  return rows;
}

function summarize(rows: Map<string, BreakdownRow>) {
  const list = Array.from(rows.values());
  return {
    calls: list.reduce((a, r) => a + r.calls, 0),
    triangles: list.reduce((a, r) => a + r.triangles, 0),
    topByTriangles: [...list].sort((a, b) => b.triangles - a.triangles).slice(0, 10),
    topByCalls: [...list].sort((a, b) => b.calls - a.calls).slice(0, 10),
  };
}

/** CPU-side estimate of what the main and shadow passes submit (dev/audit only; allocates). */
export function computeRenderBreakdown(
  scene: THREE.Object3D,
  renderer: THREE.WebGLRenderer,
  camera: THREE.Camera,
): RenderBreakdown {
  const frustum = new THREE.Frustum();
  frustum.setFromProjectionMatrix(
    new THREE.Matrix4().multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse),
  );
  const usersByKey = new Map<string, Set<string>>();
  scene.traverse((obj) => {
    if (!(obj instanceof THREE.Mesh)) return;
    const mats = Array.isArray(obj.material) ? obj.material : [obj.material];
    for (const m of mats) {
      const prog = (renderer.properties.get(m) as { currentProgram?: { cacheKey: string } }).currentProgram;
      if (!prog) continue;
      let set = usersByKey.get(prog.cacheKey);
      if (!set) usersByKey.set(prog.cacheKey, (set = new Set()));
      set.add(`${obj.name || '?'}[${m.name || m.type}${m.userData?.analyticNightOptions?.chunkFade ? ',chunkFade' : ''}${m.userData?.analyticNightOptions?.distanceFade ? ',distFade' : ''}]`);
    }
  });
  const programs = (renderer.info.programs ?? []).map((p) => ({
    name: p.name,
    type: (p as unknown as { type?: string }).type ?? '',
    usedTimes: p.usedTimes,
    cacheKey: String(p.cacheKey).slice(0, 160),
    users: Array.from(usersByKey.get(p.cacheKey) ?? []).slice(0, 8),
  }));
  return {
    main: summarize(collect(scene, frustum, false)),
    shadow: summarize(collect(scene, frustum, true)),
    programs,
    programCount: programs.length,
  };
}
