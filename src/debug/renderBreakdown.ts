import * as THREE from 'three';
import { classifyCityPoolCategory } from '../world/cityBatchPool';

export interface BreakdownRow {
  name: string;
  material: string;
  meshes: number;
  instances: number;
  triangles: number;
  calls: number;
}

export interface RenderInventoryDrawRow {
  subsystem: string;
  tier: 'HORIZON' | 'CORE_SHELL' | 'DETAIL' | 'PROP' | 'OTHER';
  name: string;
  geometryKind: 'merged' | 'instanced' | 'mesh';
  materialType: string;
  materialName: string;
  materialCustomProgramKey: string;
  compiledProgramCacheKey: string;
  hasOnBeforeCompilePatch: boolean;
  castShadow: boolean;
  receiveShadow: boolean;
  frustumCulled: boolean;
  mainFrustumVisible: boolean;
  objectCount: number;
  instances: number;
  triangles: number;
  mainCalls: number;
  shadowCallsPerRebake: number;
}

export interface RenderBreakdown {
  capturedAt: string;
  rendererFrame: {
    calls: number;
    triangles: number;
    shadowMapEnabled: boolean;
    shadowMapAutoUpdate: boolean;
    shadowMapNeedsUpdate: boolean;
  };
  postFx: { active: boolean; estimatedCalls: number; estimatedTriangles: number };
  main: { calls: number; triangles: number; topByTriangles: BreakdownRow[]; topByCalls: BreakdownRow[] };
  shadow: { calls: number; triangles: number; topByTriangles: BreakdownRow[]; topByCalls: BreakdownRow[] };
  drawCalls: RenderInventoryDrawRow[];
  programs: Array<{
    index: number;
    name: string;
    type: string;
    usedTimes: number;
    cacheKey: string;
    dead: boolean;
    users: string[];
  }>;
  programCount: number;
}

function materialCustomKey(material: THREE.Material): string {
  try {
    return material.customProgramCacheKey();
  } catch {
    return '';
  }
}

function materialHasCompilePatch(material: THREE.Material): boolean {
  return material.onBeforeCompile !== THREE.Material.prototype.onBeforeCompile;
}

function geometryKind(obj: THREE.Mesh): RenderInventoryDrawRow['geometryKind'] {
  if (obj.userData.isMergedBatch === true) return 'merged';
  if (obj instanceof THREE.InstancedMesh) return 'instanced';
  return 'mesh';
}

function renderSubsystem(obj: THREE.Mesh): string {
  const name = obj.name.toLowerCase();
  if (name === 'horizon-impostor-ring' || name.startsWith('horizon-impostor-sector-') || name.startsWith('horizon-impostor-swap-')) {
    return 'HorizonImpostorManager';
  }
  if (name === 'infinite-procedural-ground' || name.includes('road') || name.includes('sidewalk') || name.includes('marking')) {
    return 'roads-ground';
  }
  if (name.startsWith('sky-') || name.includes('atmosphere')) return 'sky-atmosphere-postfx';
  if (name.startsWith('player-') || name.startsWith('vehicle-') || name.startsWith('debris-player-')) return 'player-dynamic-vehicle';
  if (obj.userData.isPooledBatch === true || obj.userData.isMergedBatch === true) return 'cityBatchPool';
  for (let parent = obj.parent; parent; parent = parent.parent) {
    if (parent.name === 'streetscape') return 'roads-ground';
    if (parent.name.startsWith('debug-') || parent.name.startsWith('vfx-') || parent.name.startsWith('lookdev-')) return 'debug-helpers';
  }
  if (name.startsWith('debug-') || name.startsWith('vfx-') || name.startsWith('lookdev-')) return 'debug-helpers';
  return 'other';
}

function renderTier(obj: THREE.Mesh): RenderInventoryDrawRow['tier'] {
  if (renderSubsystem(obj) === 'HorizonImpostorManager') return 'HORIZON';
  const poolCategory = classifyCityPoolCategory(obj.name);
  if (poolCategory === 2) return 'DETAIL';
  if (poolCategory === 1 || poolCategory === 4 || obj.name.startsWith('prop-')) return 'PROP';
  if (renderSubsystem(obj) === 'roads-ground' || renderSubsystem(obj) === 'sky-atmosphere-postfx' ||
      renderSubsystem(obj) === 'player-dynamic-vehicle' || renderSubsystem(obj) === 'debug-helpers') return 'OTHER';
  return 'CORE_SHELL';
}

function buildFrustum(camera: THREE.Camera): THREE.Frustum {
  const frustum = new THREE.Frustum();
  frustum.setFromProjectionMatrix(
    new THREE.Matrix4().multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse),
  );
  return frustum;
}

function summarize(rows: Map<string, BreakdownRow>) {
  const list = Array.from(rows.values());
  return {
    calls: list.reduce((a, r) => a + r.calls, 0),
    triangles: list.reduce((a, r) => a + r.triangles, 0),
    topByTriangles: [...list].sort((a, b) => b.triangles - a.triangles).slice(0, 15),
    topByCalls: [...list].sort((a, b) => b.calls - a.calls).slice(0, 10),
  };
}

/** Captures the current scene inventory. Shadow counts are estimates for a shadow-map refresh. */
export function computeRenderBreakdown(
  scene: THREE.Scene,
  renderer: THREE.WebGLRenderer,
  camera: THREE.Camera,
  renderedFrame?: { calls: number; triangles: number },
  postFxActive = false,
): RenderBreakdown {
  const mainFrustum = buildFrustum(camera);
  const shadowFrusta: THREE.Frustum[] = [];
  scene.traverse((obj) => {
    if (obj instanceof THREE.Light && obj.castShadow && obj.shadow?.camera) {
      const shadowCamera = obj.shadow.camera;
      shadowCamera.updateMatrixWorld(true);
      shadowCamera.matrixWorldInverse.copy(shadowCamera.matrixWorld).invert();
      shadowFrusta.push(buildFrustum(shadowCamera));
    }
  });

  const mainRows = new Map<string, BreakdownRow>();
  const shadowRows = new Map<string, BreakdownRow>();
  const drawRows = new Map<string, RenderInventoryDrawRow>();
  const usersByKey = new Map<string, Set<string>>();
  const sphere = new THREE.Sphere();

  scene.traverse((obj) => {
    if (!(obj instanceof THREE.Mesh)) return;
    const materialList = Array.isArray(obj.material) ? obj.material : [obj.material];
    for (const material of materialList) {
      const prop = renderer.properties.get(material) as { currentProgram?: { cacheKey?: string } };
      const cacheKey = prop.currentProgram?.cacheKey;
      if (!cacheKey) continue;
      let users = usersByKey.get(cacheKey);
      if (!users) usersByKey.set(cacheKey, (users = new Set()));
      users.add(`${obj.name || '(unnamed)'}[${material.name || material.type}]`);
    }
  });

  scene.traverseVisible((obj) => {
    if (!(obj instanceof THREE.Mesh) || (obj instanceof THREE.InstancedMesh && obj.count === 0)) return;
    const materialList = Array.isArray(obj.material) ? obj.material : [obj.material];
    const geom = obj.geometry as THREE.BufferGeometry;
    if (!geom) return;
    const instances = obj instanceof THREE.InstancedMesh ? obj.count : 1;
    const fullCount = geom.index ? geom.index.count : (geom.getAttribute('position')?.count ?? 0);
    const drawStart = Math.max(0, geom.drawRange.start || 0);
    const requestedCount = Number.isFinite(geom.drawRange.count) ? geom.drawRange.count : fullCount;
    const drawEnd = Math.min(fullCount, drawStart + requestedCount);
    const groups = geom.groups.length > 0
      ? geom.groups
      : [{ start: 0, count: fullCount, materialIndex: 0 }];
    let mainVisible = true;
    if (obj.frustumCulled) {
      if (!geom.boundingSphere) geom.computeBoundingSphere();
      if (geom.boundingSphere) {
        sphere.copy(geom.boundingSphere).applyMatrix4(obj.matrixWorld);
        if (obj instanceof THREE.InstancedMesh && obj.boundingSphere) {
          sphere.copy(obj.boundingSphere).applyMatrix4(obj.matrixWorld);
        }
        mainVisible = mainFrustum.intersectsSphere(sphere);
      }
    }
    const shadowVisible = renderer.shadowMap.enabled && obj.castShadow && shadowFrusta.some((frustum) => {
      if (!obj.frustumCulled) return true;
      if (!geom.boundingSphere) geom.computeBoundingSphere();
      if (!geom.boundingSphere) return true;
      sphere.copy(geom.boundingSphere).applyMatrix4(obj.matrixWorld);
      if (obj instanceof THREE.InstancedMesh && obj.boundingSphere) {
        sphere.copy(obj.boundingSphere).applyMatrix4(obj.matrixWorld);
      }
      return frustum.intersectsSphere(sphere);
    });

    groups.forEach((group) => {
      const material = materialList[group.materialIndex ?? 0] ?? materialList[0];
      if (!material || !material.visible) return;
      const groupStart = Math.max(group.start, drawStart);
      const groupEnd = Math.min(group.start + group.count, drawEnd);
      const groupCount = Math.max(0, groupEnd - groupStart);
      if (groupCount <= 0) return;
      const triangles = Math.floor(groupCount / 3) * instances;
      const name = obj.name || '(unnamed)';
      const kind = geometryKind(obj);
      const customKey = materialCustomKey(material);
      const program = (renderer.properties.get(material) as { currentProgram?: { cacheKey?: string } }).currentProgram;
      const programKey = program?.cacheKey ?? '';
      const rowKey = `${name}|${kind}|${material.type}|${material.name}|${customKey}|${programKey}|${obj.castShadow}|${obj.receiveShadow}`;

      if (mainVisible) {
        const row = mainRows.get(rowKey) ?? {
          name,
          material: `${material.type}:${material.name}`,
          meshes: 0,
          instances: 0,
          triangles: 0,
          calls: 0,
        };
        row.meshes += 1;
        row.instances += instances;
        row.triangles += triangles;
        row.calls += 1;
        mainRows.set(rowKey, row);
      }
      if (shadowVisible) {
        const row = shadowRows.get(rowKey) ?? {
          name,
          material: `${material.type}:${material.name}`,
          meshes: 0,
          instances: 0,
          triangles: 0,
          calls: 0,
        };
        row.meshes += 1;
        row.instances += instances;
        row.triangles += triangles;
        row.calls += 1;
        shadowRows.set(rowKey, row);
      }

      let detail = drawRows.get(rowKey);
      if (!detail) {
        detail = {
          subsystem: renderSubsystem(obj),
          tier: renderTier(obj),
          name,
          geometryKind: kind,
          materialType: material.type,
          materialName: material.name,
          materialCustomProgramKey: customKey,
          compiledProgramCacheKey: programKey,
          hasOnBeforeCompilePatch: materialHasCompilePatch(material),
          castShadow: obj.castShadow,
          receiveShadow: obj.receiveShadow,
          frustumCulled: obj.frustumCulled,
          mainFrustumVisible: mainVisible,
          objectCount: 0,
          instances: 0,
          triangles: 0,
          mainCalls: 0,
          shadowCallsPerRebake: 0,
        };
        drawRows.set(rowKey, detail);
      }
      detail.objectCount += 1;
      detail.instances += instances;
      detail.triangles += triangles;
      if (mainVisible) detail.mainCalls += 1;
      if (shadowVisible) detail.shadowCallsPerRebake += 1;
    });
  });

  const programs = (renderer.info.programs ?? []).map((program, index) => ({
    index,
    name: program.name,
    type: (program as unknown as { type?: string }).type ?? '',
    usedTimes: program.usedTimes,
    cacheKey: String(program.cacheKey),
    dead: program.usedTimes === 0,
    users: Array.from(usersByKey.get(program.cacheKey) ?? []),
  }));
  return {
    capturedAt: new Date().toISOString(),
    rendererFrame: {
      calls: renderedFrame?.calls ?? renderer.info.render.calls,
      triangles: renderedFrame?.triangles ?? renderer.info.render.triangles,
      shadowMapEnabled: renderer.shadowMap.enabled,
      shadowMapAutoUpdate: renderer.shadowMap.autoUpdate,
      shadowMapNeedsUpdate: renderer.shadowMap.needsUpdate,
    },
    postFx: {
      active: postFxActive,
      estimatedCalls: postFxActive ? 13 : 0,
      estimatedTriangles: postFxActive ? 26 : 0,
    },
    main: summarize(mainRows),
    shadow: summarize(shadowRows),
    // Keep the exhaustive inventory directly actionable: largest triangle
    // contributors first, with stable tie-breaking for comparable audit runs.
    drawCalls: Array.from(drawRows.values()).sort((a, b) =>
      b.triangles - a.triangles || a.name.localeCompare(b.name) || a.materialType.localeCompare(b.materialType)),
    programs,
    programCount: programs.length,
  };
}
