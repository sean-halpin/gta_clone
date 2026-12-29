import * as THREE from 'three';
import {
  CITY_CONFIG,
  type CityConfigSection,
  type CityRuntimeConfig,
  createDefaultCityConfig,
} from '../config/cityConfig';

export const DRAW_CALL_BUDGET = 250;
export const FRAME_TIME_BUDGET_MS = 8.33; // 120 FPS

export interface TelemetrySnapshot {
  fps: number;
  avgMs: number;
  drawCalls: number;
  triangles: number;
  geometries: number;
  textures: number;
  shadowAutoUpdate: boolean;
  shadowCasterCount: number;
}

/**
 * Lightweight rolling frame-time tracker (zero DOM work per frame).
 */
export class FrameStatsTracker {
  private readonly samples: number[] = [];
  private readonly maxSamples: number;
  private cursor = 0;

  constructor(maxSamples = 30) {
    this.maxSamples = maxSamples;
  }

  record(dtMs: number): void {
    if (dtMs <= 0 || !Number.isFinite(dtMs)) return;
    if (this.samples.length < this.maxSamples) {
      this.samples.push(dtMs);
    } else {
      this.samples[this.cursor] = dtMs;
      this.cursor = (this.cursor + 1) % this.maxSamples;
    }
  }

  getStats(): { fps: number; avgMs: number } {
    if (this.samples.length === 0) {
      return { fps: 0, avgMs: 0 };
    }
    let sum = 0;
    for (let i = 0; i < this.samples.length; i++) {
      sum += this.samples[i];
    }
    const avgMs = sum / this.samples.length;
    const fps = avgMs > 0 ? Math.round(1000 / avgMs) : 0;
    return { fps, avgMs };
  }
}

export interface SceneAuditReport {
  regularMeshes: number;
  instancedMeshes: number;
  shadowCasters: number;
  invalidShadowCasters: string[];
  pixelRatio: number;
  shadowAutoUpdate: boolean;
  shadowMapSize: string;
  drawCalls: number;
  triangles: number;
  geometries: number;
  textures: number;
  warnings: string[];
}

const DISALLOWED_SHADOW_PREFIXES = [
  'prop-',
  'interior-windows-',
  'window-',
  'pier-',
  'belt-',
  'storefront-',
  'entrance-',
  'rusticated-',
  'setback-cap-',
  'roof-water-tower-',
  'roof-hvac-',
];

/**
 * Inspects the active Three.js scene & renderer against the 120 FPS budget.
 */
export function auditScenePerformance(
  scene: THREE.Scene,
  renderer: THREE.WebGLRenderer,
): SceneAuditReport {
  let regularMeshes = 0;
  let instancedMeshes = 0;
  let shadowCasters = 0;
  const invalidShadowCasters: string[] = [];
  let shadowMapSize = 'n/a';
  const warnings: string[] = [];

  scene.traverse((obj) => {
    if (obj instanceof THREE.DirectionalLight && obj.castShadow) {
      shadowMapSize = `${obj.shadow.mapSize.x}x${obj.shadow.mapSize.y}`;
      if (obj.shadow.mapSize.x > 2048 || obj.shadow.mapSize.y > 2048) {
        warnings.push(`Shadow map ${shadowMapSize} exceeds 2048x2048 budget.`);
      }
    }

    if (!(obj instanceof THREE.Mesh)) return;

    if (obj instanceof THREE.InstancedMesh) {
      instancedMeshes += 1;
    } else {
      regularMeshes += 1;
    }

    if (obj.castShadow) {
      shadowCasters += 1;
      const name = obj.name || 'unnamed-mesh';
      if (DISALLOWED_SHADOW_PREFIXES.some((p) => name.startsWith(p))) {
        invalidShadowCasters.push(name);
      }
    }
  });

  const drawCalls = renderer.info.render.calls;
  const triangles = renderer.info.render.triangles;
  const geometries = renderer.info.memory.geometries;
  const textures = renderer.info.memory.textures;
  const pixelRatio = renderer.getPixelRatio();
  const shadowAutoUpdate = renderer.shadowMap.autoUpdate;

  if (drawCalls > DRAW_CALL_BUDGET) {
    warnings.push(`Draw calls (${drawCalls}) exceed budget (<= ${DRAW_CALL_BUDGET}).`);
  }
  if (shadowAutoUpdate) {
    warnings.push('renderer.shadowMap.autoUpdate is ON (should be false for cached shadows).');
  }
  if (pixelRatio > 2.0) {
    warnings.push(`Pixel ratio (${pixelRatio.toFixed(2)}) exceeds 2.0 cap.`);
  }
  if (invalidShadowCasters.length > 0) {
    warnings.push(
      `${invalidShadowCasters.length} non-massing meshes have castShadow=true (e.g. ${invalidShadowCasters.slice(0, 3).join(', ')}).`,
    );
  }
  if (regularMeshes > 250) {
    warnings.push(`${regularMeshes} non-instanced meshes detected; batch repeated parts with InstancedMesh.`);
  }

  return {
    regularMeshes,
    instancedMeshes,
    shadowCasters,
    invalidShadowCasters,
    pixelRatio,
    shadowAutoUpdate,
    shadowMapSize,
    drawCalls,
    triangles,
    geometries,
    textures,
    warnings,
  };
}

export interface FeatureAuditResult {
  feature: string;
  fps: number;
  avgMs: number;
  deltaFps: number;
  deltaMs: number;
  deltaCalls: number;
  deltaTriangles: number;
}

export interface FeatureAuditReport {
  baseline: { fps: number; avgMs: number; calls: number; triangles: number };
  results: FeatureAuditResult[];
}

export interface FeatureAuditCallbacks {
  applyLive: () => void;
  rebuildCity: () => void;
  getRenderInfo: () => { calls: number; triangles: number };
  onProgress?: (label: string, index: number, total: number) => void;
}

interface AuditFeatureToggle {
  label: string;
  requiresRebuild: boolean;
  set: (cfg: CityRuntimeConfig, enabled: boolean) => void;
}

const AUDIT_FEATURES: AuditFeatureToggle[] = [
  { label: 'Crowns & Spires', requiresRebuild: true, set: (c, v) => { c.crowns.enabled = v; } },
  { label: 'Interior Windows', requiresRebuild: false, set: (c, v) => { c.interiors.enabled = v; } },
  { label: 'Shadows', requiresRebuild: false, set: (c, v) => { c.lighting.shadowsEnabled = v; } },
  { label: 'Procedural Textures', requiresRebuild: false, set: (c, v) => { c.materials.proceduralTextures = v; } },
  { label: 'Baked Vertex AO', requiresRebuild: false, set: (c, v) => { c.materials.bakedVertexAO = v; } },
  { label: 'Streetscape', requiresRebuild: true, set: (c, v) => { c.streetscape.enabled = v; } },
  { label: 'Light Pools', requiresRebuild: false, set: (c, v) => { c.streetscape.lightPoolsEnabled = v; } },
  { label: 'Street Trees', requiresRebuild: true, set: (c, v) => { c.streetscape.treesEnabled = v; } },
  { label: 'Parked Cars', requiresRebuild: true, set: (c, v) => { c.streetscape.parkedCarsEnabled = v; } },
];

function waitFrames(count: number): Promise<number> {
  return new Promise((resolve) => {
    let remaining = count;
    let totalMs = 0;
    let last = performance.now();

    const step = (now: number) => {
      totalMs += now - last;
      last = now;
      remaining -= 1;
      if (remaining <= 0) {
        resolve(totalMs / count);
      } else {
        requestAnimationFrame(step);
      }
    };
    requestAnimationFrame(step);
  });
}

function cloneConfig(cfg: CityRuntimeConfig): CityRuntimeConfig {
  return JSON.parse(JSON.stringify(cfg)) as CityRuntimeConfig;
}

function restoreConfig(target: CityRuntimeConfig, source: CityRuntimeConfig): void {
  (Object.keys(source) as CityConfigSection[]).forEach((section) => {
    Object.assign(target[section], source[section]);
  });
}

/**
 * Runs a deterministic feature-isolation FPS audit:
 * 1. Snapshots CITY_CONFIG
 * 2. Disables all optional features & measures baseline over `framesPerStep` frames
 * 3. Re-enables each feature individually and measures Δ FPS, Δ ms, Δ calls, Δ triangles
 * 4. Restores original CITY_CONFIG and returns results sorted by cost (highest Δ ms first)
 */
export async function runFeatureFpsAudit(
  callbacks: FeatureAuditCallbacks,
  framesPerStep = 40,
): Promise<FeatureAuditReport> {
  const snapshot = cloneConfig(CITY_CONFIG);
  const totalSteps = AUDIT_FEATURES.length + 1;

  try {
    // Disable all optional features for clean baseline.
    restoreConfig(CITY_CONFIG, createDefaultCityConfig());
    for (const f of AUDIT_FEATURES) {
      f.set(CITY_CONFIG, false);
    }
    callbacks.rebuildCity();
    callbacks.applyLive();
    callbacks.onProgress?.('Measuring baseline...', 1, totalSteps);

    const baseAvgMs = await waitFrames(framesPerStep);
    const baseInfo = callbacks.getRenderInfo();
    const baseFps = baseAvgMs > 0 ? Math.round(1000 / baseAvgMs) : 0;

    const results: FeatureAuditResult[] = [];

    for (let i = 0; i < AUDIT_FEATURES.length; i++) {
      const feature = AUDIT_FEATURES[i];
      // Reset to baseline (all off), then enable ONLY this feature.
      for (const f of AUDIT_FEATURES) {
        f.set(CITY_CONFIG, false);
      }
      feature.set(CITY_CONFIG, true);
      if (feature.requiresRebuild) {
        callbacks.rebuildCity();
      }
      callbacks.applyLive();

      callbacks.onProgress?.(`Testing ${feature.label}...`, i + 2, totalSteps);
      const avgMs = await waitFrames(framesPerStep);
      const info = callbacks.getRenderInfo();
      const fps = avgMs > 0 ? Math.round(1000 / avgMs) : 0;

      results.push({
        feature: feature.label,
        fps,
        avgMs: Number(avgMs.toFixed(2)),
        deltaFps: fps - baseFps,
        deltaMs: Number((avgMs - baseAvgMs).toFixed(2)),
        deltaCalls: info.calls - baseInfo.calls,
        deltaTriangles: info.triangles - baseInfo.triangles,
      });
    }

    // Sort from most expensive (highest Δ ms) to cheapest.
    results.sort((a, b) => b.deltaMs - a.deltaMs);

    const report: FeatureAuditReport = {
      baseline: {
        fps: baseFps,
        avgMs: Number(baseAvgMs.toFixed(2)),
        calls: baseInfo.calls,
        triangles: baseInfo.triangles,
      },
      results,
    };

    console.log('[FPS AUDIT] Baseline:', report.baseline);
    console.table(report.results);
    return report;
  } finally {
    restoreConfig(CITY_CONFIG, snapshot);
    callbacks.rebuildCity();
    callbacks.applyLive();
  }
}

export function formatTriangles(count: number): string {
  if (count >= 1_000_000) return `${(count / 1_000_000).toFixed(2)}M`;
  if (count >= 1_000) return `${Math.round(count / 1_000)}k`;
  return String(count);
}
