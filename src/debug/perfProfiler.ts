import * as THREE from 'three';
import {
  CITY_CONFIG,
  type CityConfigSection,
  type CityRuntimeConfig,
  createDefaultCityConfig,
} from '../config/cityConfig';

import type { SkyMeasurement } from '../scene/skyTiming';

export const DRAW_CALL_BUDGET = 150;
export const FRAME_TIME_BUDGET_MS = 8.33; // 120 FPS
// ~20 fixed infra programs (bloom/PMREM/sky/impostors/ground/windows/depth) + ~26 deduped PBR variants
export const PROGRAM_COUNT_BUDGET = 50;
export const BENCHMARK_FLUSH_FRAMES = 2;
export const BENCHMARK_WARMUP_FRAMES = 15;
export const BENCHMARK_MEASURE_FRAMES = 60;
export const SPIKE_FRAME_MS = 16.7; // 2 dropped 120 Hz frames
const OUTLIER_FRAME_MS = 50;

export interface TelemetrySnapshot {
  fps: number;
  avgMs: number;
  drawCalls: number;
  triangles: number;
  geometries: number;
  textures: number;
  shadowAutoUpdate: boolean;
  shadowsEnabled?: boolean;
  macroShadowActive?: boolean;
  shadowCasterCount: number;
  visibleChunks?: number;
  totalChunks?: number;
  horizonShadowSweepMs?: number;
  skyTiming?: SkyMeasurement;
  skyLutTiming?: SkyMeasurement;
  cloudTiming?: SkyMeasurement;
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

export interface TriangleConsumer {
  name: string;
  trisPerInstance: number;
  instanceCount: number;
  totalTriangles: number;
  indexed: boolean;
  cacheKey: string;
}

export interface PrefixGroupSummary {
  prefix: string;
  calls: number;
  totalTriangles: number;
  activeInstances: number;
  capacityInstances: number;
  indexedCount: number;
  unindexedCount: number;
  cacheKeys: string[];
}

export interface PassRenderStats {
  shadow: { calls: number; triangles: number };
  opaqueCity: { calls: number; triangles: number };
  impostorsAndGround: { calls: number; triangles: number };
  sky: { calls: number; triangles: number };
  bloomPost: { calls: number; triangles: number };
}

export function classifyGeometryPrefix(name: string): string {
  if (!name || name === 'unnamed-mesh' || name === 'batched-mesh') return 'shell/street';
  if (name.startsWith('interior-windows-')) return 'interior-windows';
  if (name.startsWith('window-')) return 'window-*';
  if (name.startsWith('roof-')) return 'roof-*';
  if (name.startsWith('storefront-')) return 'storefront-*';
  if (name.startsWith('entrance-')) return 'entrance-*';
  if (name.startsWith('crown-')) return 'crown-*';
  if (name.startsWith('belt-')) return 'belt-*';
  if (name.startsWith('setback-')) return 'setback-*';
  if (name.startsWith('pier-') || name.startsWith('spandrel-') || name.startsWith('corner-') || name.startsWith('rusticated-')) {
    return 'building-*';
  }
  if (name.startsWith('prop-parked-')) return 'prop-car-*';
  if (name.startsWith('prop-lamp-')) return 'prop-lamp-*';
  if (name.startsWith('prop-signal-')) return 'prop-signal-*';
  if (name.startsWith('prop-tree-') || name.startsWith('park-tree-')) return 'prop-tree-*';
  if (name.startsWith('prop-')) return 'prop-other-*';
  if (name.startsWith('horizon-') || name.startsWith('infinite-')) return 'horizon-*';
  if (name.startsWith('sky-')) return 'sky-*';
  return 'other';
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
  programs: number;
  doubleSideMaterials: number;
  activeInstances: number;
  capacityInstances: number;
  unindexedGeometries: number;
  topConsumers: TriangleConsumer[];
  prefixGroups: PrefixGroupSummary[];
  passStats?: PassRenderStats;
  warnings: string[];
}

export interface FramePassTimings {
  chunkGenMs: number;
  batchRebuildMs: number;
  fadeUpdateMs: number;
  impostorUpdateMs: number;
  shadowBakeMs: number;
  shadowSweepMs: number;
  pmremMs: number;
  skyLutMs: number;
  renderMs: number;
  gcDeltaBytes: number;
}

export interface SpikeEvent {
  timestampMs: number;
  act: string;
  dtMs: number;
  programsDelta: number;
  culprit: string;
  passes: FramePassTimings;
}

export interface FlybyFrameSample {
  ms: number;
  act?: string;
  timestampMs?: number;
  programsDelta?: number;
  passes?: FramePassTimings;
}

export interface FlybySpikeStats {
  frames: number;
  avgMs: number;
  fps: number;
  p50Ms: number;
  p99Ms: number;
  maxMs: number;
  stallMs: number;
}

export interface FlybySpikeAuditReport extends FlybySpikeStats {
  acts: Record<string, FlybySpikeStats>;
  spikeCount: number;
  spikes: SpikeEvent[];
}

export function createEmptyPassTimings(): FramePassTimings {
  return {
    chunkGenMs: 0,
    batchRebuildMs: 0,
    fadeUpdateMs: 0,
    impostorUpdateMs: 0,
    shadowBakeMs: 0,
    shadowSweepMs: 0,
    pmremMs: 0,
    skyLutMs: 0,
    renderMs: 0,
    gcDeltaBytes: 0,
  };
}

function identifySpikeCulprit(dtMs: number, programsDelta: number, passes: FramePassTimings): string {
  if (programsDelta > 0) return `shader-compile (+${programsDelta})`;
  const entries: Array<[string, number]> = [
    ['chunkGen', passes.chunkGenMs],
    ['batchRebuild', passes.batchRebuildMs],
    ['fadeUpdate', passes.fadeUpdateMs],
    ['impostorUpdate', passes.impostorUpdateMs],
    ['shadowBake', passes.shadowBakeMs],
    ['shadowSweep', passes.shadowSweepMs],
    ['pmrem', passes.pmremMs],
    ['skyLut', passes.skyLutMs],
    ['render', passes.renderMs],
  ];
  let bestName = 'unattributed';
  let bestMs = 0;
  let totalTracked = 0;
  for (const [name, ms] of entries) {
    totalTracked += ms;
    if (ms > bestMs) {
      bestMs = ms;
      bestName = name;
    }
  }
  if (bestMs >= 2.0 && bestMs >= totalTracked * 0.35) return bestName;
  if (passes.gcDeltaBytes < -256 * 1024) return 'gc-pause';
  if (totalTracked < dtMs * 0.45) return 'gpu/vsync-wait';
  return bestName;
}

/** Summarizes raw frame deltas; spikes > 16.7ms (2 dropped 120 Hz frames) are accumulated in `stallMs` and logged in `spikes`. */
export function summarizeFlybyFrameSamples(
  samples: ReadonlyArray<FlybyFrameSample>,
  maxSpikes = 12,
): FlybySpikeAuditReport {
  const summarize = (values: number[]): FlybySpikeStats => {
    const clean = values.filter((v) => Number.isFinite(v) && v > 0 && v < 2000);
    if (clean.length === 0) {
      return { frames: 0, avgMs: 0, fps: 0, p50Ms: 0, p99Ms: 0, maxMs: 0, stallMs: 0 };
    }
    const sorted = [...clean].sort((a, b) => a - b);
    const avg = clean.reduce((sum, v) => sum + v, 0) / clean.length;
    return {
      frames: clean.length,
      avgMs: Number(avg.toFixed(3)),
      fps: Math.round(1000 / avg),
      p50Ms: Number(sorted[Math.floor((sorted.length - 1) * 0.5)].toFixed(3)),
      p99Ms: Number(sorted[Math.floor((sorted.length - 1) * 0.99)].toFixed(3)),
      maxMs: Number(sorted[sorted.length - 1].toFixed(3)),
      stallMs: Number(clean.filter((v) => v > SPIKE_FRAME_MS).reduce((sum, v) => sum + v, 0).toFixed(1)),
    };
  };
  const acts: Record<string, FlybySpikeStats> = {};
  const grouped = new Map<string, number[]>();
  const all: number[] = [];
  const allSpikes: SpikeEvent[] = [];
  for (const sample of samples) {
    all.push(sample.ms);
    if (sample.act) {
      const list = grouped.get(sample.act);
      if (list) list.push(sample.ms);
      else grouped.set(sample.act, [sample.ms]);
    }
    if (Number.isFinite(sample.ms) && sample.ms > SPIKE_FRAME_MS && sample.ms < 2000) {
      const passes = sample.passes ?? createEmptyPassTimings();
      const programsDelta = sample.programsDelta ?? 0;
      allSpikes.push({
        timestampMs: Number((sample.timestampMs ?? 0).toFixed(1)),
        act: sample.act ?? 'unknown',
        dtMs: Number(sample.ms.toFixed(2)),
        programsDelta,
        culprit: identifySpikeCulprit(sample.ms, programsDelta, passes),
        passes,
      });
    }
  }
  for (const [act, values] of grouped) acts[act] = summarize(values);
  allSpikes.sort((a, b) => b.dtMs - a.dtMs);
  return {
    ...summarize(all),
    acts,
    spikeCount: allSpikes.length,
    spikes: allSpikes.slice(0, maxSpikes),
  };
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
  statsOverride?: { calls: number; triangles: number },
  passStats?: PassRenderStats,
): SceneAuditReport {
  let regularMeshes = 0;
  let instancedMeshes = 0;
  let shadowCasters = 0;
  let activeInstances = 0;
  let capacityInstances = 0;
  let unindexedGeometries = 0;
  const invalidShadowCasters: string[] = [];
  const consumers: TriangleConsumer[] = [];
  const prefixMap = new Map<string, {
    calls: number;
    totalTriangles: number;
    activeInstances: number;
    capacityInstances: number;
    indexedCount: number;
    unindexedCount: number;
    cacheKeys: Set<string>;
  }>();
  const materials = new Set<THREE.Material>();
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

    const meshMaterials = Array.isArray(obj.material) ? obj.material : [obj.material];
    for (const material of meshMaterials) materials.add(material);

    const indexCount = obj.geometry.index
      ? obj.geometry.index.count
      : obj.geometry.getAttribute('position')?.count ?? 0;
    const trisPerInstance = Math.floor(indexCount / 3);
    const isInst = obj instanceof THREE.InstancedMesh;
    const instanceCount = isInst ? obj.count : 1;
    const totalTriangles = trisPerInstance * instanceCount;
    if (isInst) {
      activeInstances += obj.count;
      capacityInstances += obj.instanceMatrix.count;
    }

    const isIndexed = obj.geometry.index !== null;
    if (!isIndexed) unindexedGeometries += 1;
    const primaryMat = meshMaterials[0];
    const cacheKey = primaryMat
      ? (typeof primaryMat.customProgramCacheKey === 'function'
          ? (() => {
              try {
                const k = primaryMat.customProgramCacheKey();
                return k && k.length > 0 && !k.startsWith('function') ? k : primaryMat.type;
              } catch {
                return primaryMat.type;
              }
            })()
          : primaryMat.type)
      : 'none';

    const consumerName = obj.name || 'unnamed-mesh';
    consumers.push({
      name: consumerName,
      trisPerInstance,
      instanceCount,
      totalTriangles,
      indexed: isIndexed,
      cacheKey,
    });

    const prefix = classifyGeometryPrefix(consumerName);
    let grp = prefixMap.get(prefix);
    if (!grp) {
      grp = {
        calls: 0,
        totalTriangles: 0,
        activeInstances: 0,
        capacityInstances: 0,
        indexedCount: 0,
        unindexedCount: 0,
        cacheKeys: new Set<string>(),
      };
      prefixMap.set(prefix, grp);
    }
    grp.calls += 1;
    grp.totalTriangles += totalTriangles;
    grp.activeInstances += instanceCount;
    grp.capacityInstances += isInst ? obj.instanceMatrix.count : 1;
    if (isIndexed) grp.indexedCount += 1;
    else grp.unindexedCount += 1;
    grp.cacheKeys.add(cacheKey);

    if (isInst) {
      instancedMeshes += 1;
      if (
        !obj.userData.isMergedBatch &&
        obj.name.startsWith('prop-') &&
        !obj.name.startsWith('prop-parked-car-coupe') &&
        trisPerInstance > 600
      ) {
        warnings.push(
          `Prop "${obj.name}" uses ${trisPerInstance} tris/instance (budget <= 500, warn > 600).`,
        );
      }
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

  const drawCalls = statsOverride ? statsOverride.calls : renderer.info.render.calls;
  const triangles = statsOverride ? statsOverride.triangles : renderer.info.render.triangles;
  const geometries = renderer.info.memory.geometries;
  const textures = renderer.info.memory.textures;
  const pixelRatio = renderer.getPixelRatio();
  const shadowAutoUpdate = renderer.shadowMap.autoUpdate;
  let doubleSideMaterials = 0;
  for (const material of materials) {
    if (material.side === THREE.DoubleSide) doubleSideMaterials += 1;
  }
  const programs = renderer.info.programs?.length ?? 0;

  if (drawCalls > DRAW_CALL_BUDGET) {
    warnings.push(`Draw calls (${drawCalls}) exceed budget (<= ${DRAW_CALL_BUDGET}).`);
  }
  if (programs > PROGRAM_COUNT_BUDGET) {
    warnings.push(`Compiled shader programs (${programs}) exceed target (<= ${PROGRAM_COUNT_BUDGET}).`);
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

  consumers.sort((a, b) => b.totalTriangles - a.totalTriangles);
  const topConsumers = consumers.slice(0, 8);
  const prefixGroups: PrefixGroupSummary[] = [...prefixMap.entries()]
    .map(([prefix, g]) => ({
      prefix,
      calls: g.calls,
      totalTriangles: g.totalTriangles,
      activeInstances: g.activeInstances,
      capacityInstances: g.capacityInstances,
      indexedCount: g.indexedCount,
      unindexedCount: g.unindexedCount,
      cacheKeys: [...g.cacheKeys].slice(0, 4),
    }))
    .sort((a, b) => b.totalTriangles - a.totalTriangles);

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
    programs,
    doubleSideMaterials,
    activeInstances,
    capacityInstances,
    unindexedGeometries,
    topConsumers,
    prefixGroups,
    passStats,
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
  stallMs: number;
}

export interface FeatureAuditReport {
  baseline: { fps: number; avgMs: number; calls: number; triangles: number; stallMs: number };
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
  { label: 'Impostor Detail', requiresRebuild: false, set: (c, v) => {
    c.horizon.impostorShaderDetail = v;
    c.horizon.shaderRooftopsEnabled = v;
  } },
  { label: 'Atmospheric Sky & Clouds', requiresRebuild: false, set: (c, v) => {
    c.skyDome.enabled = v;
    c.skyDome.cloudCoverage = v ? 0.61 : 0;
  } },
  { label: 'Horizon Shadow Map', requiresRebuild: false, set: (c, v) => {
    c.horizon.shadowHeightMapEnabled = v;
    c.horizon.shadowHeightHandoff = v;
  } },
  { label: 'Zoning & Park Blocks', requiresRebuild: true, set: (c, v) => {
    c.zoning.enabled = v;
  } },
  { label: 'Glass Warp & Masonry Weathering', requiresRebuild: false, set: (c, v) => {
    c.interiors.paneWarpStrength = v ? 0.018 : 0;
    c.materials.masonryWeathering = v ? 0.55 : 0;
  } },
  { label: 'Selective Bloom', requiresRebuild: false, set: (c, v) => { c.bloom.enabled = v; } },
];

/**
 * Flushes pending rebuild/shader-compile frames, discards warm-up frames,
 * then measures `measureFrames` steady-state frames. Spikes > 50ms are tracked
 * separately in `stallMs` so they never pollute steady-state FPS.
 */
function measureSteadyFrames(
  flushFrames = BENCHMARK_FLUSH_FRAMES,
  warmupFrames = BENCHMARK_WARMUP_FRAMES,
  measureFrames = BENCHMARK_MEASURE_FRAMES,
): Promise<{ avgMs: number; stallMs: number }> {
  return new Promise((resolve) => {
    let phase: 'flush' | 'warmup' | 'measure' = 'flush';
    let remaining = flushFrames;
    let sumMs = 0;
    let countMs = 0;
    let stallMs = 0;
    let last = performance.now();

    const step = (now: number) => {
      const dt = now - last;
      last = now;

      if (phase === 'measure') {
        if (dt > OUTLIER_FRAME_MS) {
          stallMs += dt;
        } else {
          sumMs += dt;
          countMs += 1;
        }
      }

      remaining -= 1;
      if (remaining <= 0) {
        if (phase === 'flush') {
          phase = 'warmup';
          remaining = warmupFrames;
        } else if (phase === 'warmup') {
          phase = 'measure';
          remaining = measureFrames;
          last = performance.now();
        } else {
          const avgMs = countMs > 0 ? sumMs / countMs : stallMs > 0 ? OUTLIER_FRAME_MS : 0;
          resolve({ avgMs, stallMs });
          return;
        }
      }

      requestAnimationFrame(step);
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
  measureFrames = BENCHMARK_MEASURE_FRAMES,
): Promise<FeatureAuditReport> {
  const snapshot = cloneConfig(CITY_CONFIG);
  const totalSteps = AUDIT_FEATURES.length + 1;

  try {
    // Disable all optional features for clean baseline; keep a fixed DPR during isolation timing.
    restoreConfig(CITY_CONFIG, createDefaultCityConfig());
    CITY_CONFIG.lighting.adaptiveDpr = false;
    for (const f of AUDIT_FEATURES) {
      f.set(CITY_CONFIG, false);
    }
    callbacks.rebuildCity();
    callbacks.applyLive();
    callbacks.onProgress?.('Warming baseline...', 1, totalSteps);

    const baseTiming = await measureSteadyFrames(
      BENCHMARK_FLUSH_FRAMES,
      BENCHMARK_WARMUP_FRAMES,
      measureFrames,
    );
    const baseAvgMs = baseTiming.avgMs;
    const baseInfo = callbacks.getRenderInfo();
    const baseFps = baseAvgMs > 0 ? Math.round(1000 / baseAvgMs) : 0;

    const results: FeatureAuditResult[] = [];

    for (let i = 0; i < AUDIT_FEATURES.length; i++) {
      const feature = AUDIT_FEATURES[i];
      // Reset to baseline (all off), then enable ONLY this feature.
      CITY_CONFIG.lighting.adaptiveDpr = false;
      for (const f of AUDIT_FEATURES) {
        f.set(CITY_CONFIG, false);
      }
      feature.set(CITY_CONFIG, true);
      if (feature.requiresRebuild) {
        callbacks.rebuildCity();
      }
      callbacks.applyLive();

      callbacks.onProgress?.(`Testing ${feature.label}...`, i + 2, totalSteps);
      const timing = await measureSteadyFrames(
        BENCHMARK_FLUSH_FRAMES,
        BENCHMARK_WARMUP_FRAMES,
        measureFrames,
      );
      const avgMs = timing.avgMs;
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
        stallMs: Number(timing.stallMs.toFixed(1)),
      });
    }

    // Sort from most expensive (highest steady-state Δ ms) to cheapest.
    results.sort((a, b) => b.deltaMs - a.deltaMs);

    const report: FeatureAuditReport = {
      baseline: {
        fps: baseFps,
        avgMs: Number(baseAvgMs.toFixed(2)),
        calls: baseInfo.calls,
        triangles: baseInfo.triangles,
        stallMs: Number(baseTiming.stallMs.toFixed(1)),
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
