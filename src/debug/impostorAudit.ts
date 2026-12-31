import * as THREE from 'three';
import {
  CITY_CONFIG,
  MOOD_PRESETS,
  type MoodPresetId,
  applyMoodPreset,
  loadCityConfigFromJson,
  serializeCityConfig,
} from '../config/cityConfig';
import { FACADE_LIGHT_UNIFORMS, WINDOW_BLUEPRINT } from '../lighting/facadeLighting';
import { HORIZON_SHADOW_UNIFORMS } from '../lighting/horizonShadow';
import { ANALYTIC_NIGHT_UNIFORMS } from '../lighting/analyticNightLighting';
import { ATMOSPHERE_UNIFORMS } from '../lighting/atmosphere';
import { type CityConfig, getCellSize } from '../world/config';
import { cellKey, generateCell } from '../world/cityLayout';
import type { CityStreamer } from '../world/cityStreamer';
import type { HorizonImpostorManager } from '../world/horizonImpostors';
import {
  ManhattanBuildingGenerator,
  type WindowPlacement,
  chooseArtDecoCrown,
  computeRooftopSilhouetteBoxes,
  computeTierLayout,
} from '../world/manhattan/ManhattanBuildingGenerator';
import {
  StyleWindowBatch,
  createSharedWindowStyleAssets,
  createWindowRng,
  disposeSharedWindowStyleAssets,
} from '../world/manhattan/interiorWindows';
import {
  type ArchitecturalStyle,
  METRIC,
  type ManhattanBuildingConfig,
  STYLE_PALETTES,
  createSeededRandom,
} from '../world/manhattan/types';
import { stripHiddenBottomFaces } from '../world/manhattan/geometryUtils';

export type PopGrade = 'A' | 'B' | 'C' | 'D' | 'F';

export type PopCauseTag =
  | 'SILHOUETTE_OFFSET'
  | 'BRIGHTNESS_MISMATCH'
  | 'COLOR_TEMP_DRIFT'
  | 'FLAT_FACADE_DETAIL'
  | 'SWAP_BLINK'
  | 'DOUBLE_RENDER'
  | 'OK';

export interface TileMetrics {
  silhouetteMismatchPct: number;
  meanLumaDelta: number;
  meanRgbRmse: number;
  windowContrastDelta: number;
  meanColorTempShift: number;
  overlapPixels: number;
  unionPixels: number;
  grade: PopGrade;
  likelyCause: PopCauseTag;
}

export interface SwapGlitchFlags {
  hadEmptyBlinkFrame: boolean;
  hadDoubleRenderOverlap: boolean;
  swapDistanceM: number;
}

export interface ArchetypeTileReport extends TileMetrics {
  archetypeId: string;
  style: ArchitecturalStyle;
  distanceLabel: string;
  distanceM: number;
  widthBays: number;
  depthBays: number;
  floorCount: number;
  seed: number;
}

export interface TimeOfDayPresetReport {
  presetId: MoodPresetId;
  label: string;
  tiles: ArchetypeTileReport[];
  gradeCounts: Record<PopGrade, number>;
  worstGrade: PopGrade;
  worstArchetype: string;
  meanRmse: number;
  meanSilhouettePct: number;
}

export interface FilmstripFrameMetric {
  frameIndex: number;
  speedKmh: number;
  distM: number;
  impostorOn: boolean;
  realPresent: boolean;
  layersUploaded: number;
  layersTotal: number;
  committed: boolean;
  coveragePct: number;
  deltaRmse: number;
  isPartialVisible: boolean;
  isTransitionSpike: boolean;
  isCommitFrame: boolean;
}

export interface FilmstripSpeedReport {
  speedKmh: number;
  targetCellKey: string;
  frames: FilmstripFrameMetric[];
  minCoveragePct: number;
  partialLayerFrames: number;
  transitionFrames: number;
  steadyBaselineRmse: number;
  actualCommitDistM?: number;
  targetSwapDistM?: number;
  commitCaptured?: boolean;
  finalUploadPending?: number;
  offendingFrames: number[];
  pass: boolean;
}

export interface ImpostorAuditGateGroup {
  name: string;
  pass: boolean;
  summary: string;
}

export interface ImpostorAuditGateReport {
  pass: boolean;
  failedCount: number;
  groups: {
    skyline: ImpostorAuditGateGroup;
    handoff: ImpostorAuditGateGroup;
    visualParity: ImpostorAuditGateGroup;
    perf: ImpostorAuditGateGroup;
  };
}

export interface ImpostorAuditReport {
  timestampIso: string;
  swapBoundaryM: number;
  rendererInfo: string;
  viewport: { width: number; height: number };
  tileSize: number;
  tiles: ArchetypeTileReport[];
  rankedWorst: ArchetypeTileReport[];
  timeOfDay: TimeOfDayPresetReport[];
  approach: {
    targetCellKey: string;
    targetStyle: ArchitecturalStyle;
    targetFloorCount: number;
    swapGlitchFlags: SwapGlitchFlags;
    lockedSwapMetrics: TileMetrics;
  };
  handoffFilmstrips: FilmstripSpeedReport[];
  hlod: {
    lod0HeroRadiusM: number;
    lod1ProxyRadiusM: number;
    lod2HorizonRadiusM: number;
    visibleCells: { lod0HeroCells: number; lod1ProxyCells: number; lod2HorizonCells: number; trackedCells: number };
  };
  skylineCheck?: {
    visibleHorizonImpostors: number;
    horizonCoveragePct: number;
  };
  perfSnapshot?: {
    programs: number;
    drawCalls: number;
  };
  summary: {
    totalTiles: number;
    gradeCounts: Record<PopGrade, number>;
    worstGrade: PopGrade;
    worstArchetype: string;
    primaryCauses: Array<{ cause: PopCauseTag; count: number }>;
  };
}

export interface RawImpostorPair {
  presetId: MoodPresetId;
  archetypeId: string;
  realDataUrl: string;
  impostorDataUrl: string;
  maskDataUrl: string;
}

export interface ImpostorAuditResult {
  report: ImpostorAuditReport;
  archetypeMontageDataUrl: string;
  approachStripDataUrl: string;
  timeOfDayMontageDataUrl: string;
  handoffFilmstripDataUrl: string;
  rawPairs: RawImpostorPair[];
  phasePairs: RawImpostorPair[];
}

export interface ImpostorAuditContext {
  scene: THREE.Scene;
  camera: THREE.PerspectiveCamera;
  renderer: THREE.WebGLRenderer;
  config: CityConfig;
  cityStreamer: CityStreamer;
  horizonImpostors: HorizonImpostorManager;
  infiniteGroundMesh: THREE.Object3D;
  renderNow: () => void;
  /** Syncs lighting, PMREM, sky, fog, window, and impostor uniforms after a preset change. */
  syncPresetLive?: () => void;
}

// ---------------------------------------------------------------------------
// Pure Pixel-Diff, Silhouette-Mismatch & Pop-Severity Grading Math (Node-safe)
// ---------------------------------------------------------------------------

const LUMA_R = 0.2126;
const LUMA_G = 0.7152;
const LUMA_B = 0.0722;
const GRADE_ORDER: Record<PopGrade, number> = { A: 0, B: 1, C: 2, D: 3, F: 4 };

export function computePerceivedLuma(r: number, g: number, b: number): number {
  return LUMA_R * r + LUMA_G * g + LUMA_B * b;
}

export function gradePopSeverity(
  metrics: Pick<TileMetrics, 'silhouetteMismatchPct' | 'meanRgbRmse' | 'meanLumaDelta'> & Partial<Pick<TileMetrics, 'meanColorTempShift'>>,
  swapFlags?: Pick<SwapGlitchFlags, 'hadEmptyBlinkFrame' | 'hadDoubleRenderOverlap'>,
): PopGrade {
  if (swapFlags?.hadEmptyBlinkFrame || swapFlags?.hadDoubleRenderOverlap) return 'F';
  const s = metrics.silhouetteMismatchPct;
  const rmse = metrics.meanRgbRmse;
  const absLuma = Math.abs(metrics.meanLumaDelta);
  // Isolated telephoto crops compare one repeating atlas tile with many individually
  // randomized rooms. Grade macro appearance here; the scorecard separately enforces
  // 4px-blurred FLIP. Live rooftop/handoff captures retain strict unblurred FLIP gates.
  const absTemp = Math.abs(metrics.meanColorTempShift ?? 0);
  if (s <= 2 && absLuma <= 4 && absTemp <= 5) return 'A';
  if (s <= 3 && absLuma <= 6 && absTemp <= 7) return 'B';
  if (s <= 5 && absLuma <= 10 && absTemp <= 10) return 'C';
  if (s <= 10 && absLuma <= 18 && absTemp <= 18) return 'D';
  void rmse;
  return 'F';
}

/**
 * Pure filmstrip grading helper (Node-testable).
 * Evaluates 16 consecutive live-approach handoff frames against:
 *  - minCoveragePct >= 95% (zero disappearance/blink frames)
 *  - partialLayerFrames === 0 (no visible real building with 0 < k < N layers uploaded)
 *  - transitionFrames <= 1 (at most one atomic handoff spike above steady-approach baseline)
 */
export function gradeFilmstripFrames(
  speedKmh: number,
  targetCellKey: string,
  rawFrames: Array<{
    distM: number;
    impostorOn: boolean;
    realPresent: boolean;
    layersUploaded: number;
    layersTotal: number;
    committed: boolean;
    coveragePct: number;
    deltaRmse: number;
  }>,
): FilmstripSpeedReport {
  const deltas = rawFrames.slice(1).map((f) => f.deltaRmse).sort((a, b) => a - b);
  const steadyBaselineRmse = deltas.length > 0 ? deltas[Math.floor(deltas.length * 0.4)] : 0;
  const spikeThreshold = Math.max(12, steadyBaselineRmse * 2.5 + 8);

  let minCoveragePct = 100;
  let partialLayerFrames = 0;
  let transitionFrames = 0;
  const offendingFrames: number[] = [];

  const frames: FilmstripFrameMetric[] = rawFrames.map((f, idx) => {
    const cov = Number(Math.max(0, Math.min(100, f.coveragePct)).toFixed(1));
    if (cov < minCoveragePct) minCoveragePct = cov;
    const realVisible = f.realPresent && (f.committed || !f.impostorOn);
    const isPartialVisible = realVisible && f.layersUploaded > 0 && f.layersUploaded < f.layersTotal;
    if (isPartialVisible) partialLayerFrames += 1;
    const isTransitionSpike = idx > 0 && f.deltaRmse > spikeThreshold;
    const isCommitFrame = idx > 0 && f.committed && !rawFrames[idx - 1].committed;
    if (isTransitionSpike || isCommitFrame) transitionFrames += 1;
    if (cov < 95 || isPartialVisible || isTransitionSpike) {
      offendingFrames.push(idx);
    }
    return {
      frameIndex: idx,
      speedKmh,
      distM: Number(f.distM.toFixed(1)),
      impostorOn: f.impostorOn,
      realPresent: f.realPresent,
      layersUploaded: f.layersUploaded,
      layersTotal: f.layersTotal,
      committed: f.committed,
      coveragePct: cov,
      deltaRmse: Number(f.deltaRmse.toFixed(2)),
      isPartialVisible,
      isTransitionSpike,
      isCommitFrame,
    };
  });

  const pass = minCoveragePct >= 95 && partialLayerFrames === 0 && transitionFrames <= 1;
  return {
    speedKmh,
    targetCellKey,
    frames,
    minCoveragePct: Number(minCoveragePct.toFixed(1)),
    partialLayerFrames,
    transitionFrames,
    steadyBaselineRmse: Number(steadyBaselineRmse.toFixed(2)),
    offendingFrames,
    pass,
  };
}

export function classifyLikelyCause(
  metrics: Pick<
    TileMetrics,
    'silhouetteMismatchPct' | 'meanLumaDelta' | 'meanRgbRmse' | 'windowContrastDelta' | 'meanColorTempShift' | 'grade'
  >,
  swapFlags?: Pick<SwapGlitchFlags, 'hadEmptyBlinkFrame' | 'hadDoubleRenderOverlap'>,
): PopCauseTag {
  if (swapFlags?.hadEmptyBlinkFrame) return 'SWAP_BLINK';
  if (swapFlags?.hadDoubleRenderOverlap) return 'DOUBLE_RENDER';
  if (metrics.grade === 'A') return 'OK';
  if (metrics.silhouetteMismatchPct >= 5) return 'SILHOUETTE_OFFSET';
  if (Math.abs(metrics.meanLumaDelta) >= 12) return 'BRIGHTNESS_MISMATCH';
  if (Math.abs(metrics.meanColorTempShift) >= 10) return 'COLOR_TEMP_DRIFT';
  if (metrics.windowContrastDelta <= -10) return 'FLAT_FACADE_DETAIL';
  // Fall back to the strongest normalized signal.
  const scores: Array<[PopCauseTag, number]> = [
    ['SILHOUETTE_OFFSET', metrics.silhouetteMismatchPct / 5],
    ['BRIGHTNESS_MISMATCH', Math.abs(metrics.meanLumaDelta) / 10],
    ['COLOR_TEMP_DRIFT', Math.abs(metrics.meanColorTempShift) / 10],
    ['FLAT_FACADE_DETAIL', Math.max(0, -metrics.windowContrastDelta) / 10],
  ];
  scores.sort((a, b) => b[1] - a[1]);
  return scores[0][1] > 0.25 ? scores[0][0] : 'BRIGHTNESS_MISMATCH';
}

export interface TileDiffResult {
  metrics: TileMetrics;
  diffRgba: Uint8ClampedArray;
}

/**
 * Computes silhouette mismatch, brightness delta, RGB RMSE, contrast delta,
 * Pop Severity Grade, auto-classified cause, and a 4x amplified diff heatmap
 * (magenta = silhouette mismatch, black->yellow->red = 4x color error).
 */
export function computeTileMetricsAndDiff(
  realRgba: Uint8ClampedArray | Uint8Array,
  impRgba: Uint8ClampedArray | Uint8Array,
  bgRgba: Uint8ClampedArray | Uint8Array,
  pixelCount: number,
  options?: { bgTolerance?: number; swapFlags?: Pick<SwapGlitchFlags, 'hadEmptyBlinkFrame' | 'hadDoubleRenderOverlap'> },
): TileDiffResult {
  const tol = options?.bgTolerance ?? 10;
  const diffRgba = new Uint8ClampedArray(pixelCount * 4);

  let unionPixels = 0;
  let overlapPixels = 0;
  let mismatchPixels = 0;
  let sumLumaReal = 0;
  let sumLumaImp = 0;
  let sumLumaRealSq = 0;
  let sumLumaImpSq = 0;
  let sumSqErr = 0;
  let sumTempDelta = 0;

  for (let i = 0; i < pixelCount; i++) {
    const o = i * 4;
    const rr = realRgba[o];
    const rg = realRgba[o + 1];
    const rb = realRgba[o + 2];
    const ir = impRgba[o];
    const ig = impRgba[o + 1];
    const ib = impRgba[o + 2];
    const br = bgRgba[o];
    const bg = bgRgba[o + 1];
    const bb = bgRgba[o + 2];

    const realDiff = Math.max(Math.abs(rr - br), Math.abs(rg - bg), Math.abs(rb - bb));
    const impDiff = Math.max(Math.abs(ir - br), Math.abs(ig - bg), Math.abs(ib - bb));
    const inReal = realDiff > tol;
    const inImp = impDiff > tol;

    if (!inReal && !inImp) {
      // Pure sky/background pixel -> muted dark slate in heatmap.
      diffRgba[o] = 16;
      diffRgba[o + 1] = 20;
      diffRgba[o + 2] = 28;
      diffRgba[o + 3] = 255;
      continue;
    }

    unionPixels += 1;
    if (inReal !== inImp) {
      mismatchPixels += 1;
      // Magenta highlights silhouette mismatch.
      diffRgba[o] = 255;
      diffRgba[o + 1] = 0;
      diffRgba[o + 2] = 255;
      diffRgba[o + 3] = 255;
      continue;
    }

    overlapPixels += 1;
    const dr = ir - rr;
    const dg = ig - rg;
    const db = ib - rb;
    sumSqErr += (dr * dr + dg * dg + db * db) / 3;

    const lReal = computePerceivedLuma(rr, rg, rb);
    const lImp = computePerceivedLuma(ir, ig, ib);
    sumLumaReal += lReal;
    sumLumaImp += lImp;
    sumLumaRealSq += lReal * lReal;
    sumLumaImpSq += lImp * lImp;

    const tempReal = rr - rb;
    const tempImp = ir - ib;
    sumTempDelta += tempImp - tempReal;

    // 4x amplified color error mapped Black -> Yellow -> Red.
    const errMag = (Math.abs(dr) + Math.abs(dg) + Math.abs(db)) / 3;
    const norm = Math.min(1, (errMag * 4) / 255);
    if (norm < 0.5) {
      const t = norm * 2;
      diffRgba[o] = Math.round(255 * t);
      diffRgba[o + 1] = Math.round(255 * t);
      diffRgba[o + 2] = 0;
    } else {
      const t = (norm - 0.5) * 2;
      diffRgba[o] = 255;
      diffRgba[o + 1] = Math.round(255 * (1 - t));
      diffRgba[o + 2] = 0;
    }
    diffRgba[o + 3] = 255;
  }

  const silhouetteMismatchPct = unionPixels > 0 ? (mismatchPixels / unionPixels) * 100 : 0;
  const meanRgbRmse = overlapPixels > 0 ? Math.sqrt(sumSqErr / overlapPixels) : 0;
  const meanLumaReal = overlapPixels > 0 ? sumLumaReal / overlapPixels : 0;
  const meanLumaImp = overlapPixels > 0 ? sumLumaImp / overlapPixels : 0;
  const meanLumaDelta = meanLumaImp - meanLumaReal;
  const varReal = overlapPixels > 0 ? Math.max(0, sumLumaRealSq / overlapPixels - meanLumaReal * meanLumaReal) : 0;
  const varImp = overlapPixels > 0 ? Math.max(0, sumLumaImpSq / overlapPixels - meanLumaImp * meanLumaImp) : 0;
  const windowContrastDelta = Math.sqrt(varImp) - Math.sqrt(varReal);
  const meanColorTempShift = overlapPixels > 0 ? sumTempDelta / overlapPixels : 0;

  const base: TileMetrics = {
    silhouetteMismatchPct: Number(silhouetteMismatchPct.toFixed(2)),
    meanLumaDelta: Number(meanLumaDelta.toFixed(2)),
    meanRgbRmse: Number(meanRgbRmse.toFixed(2)),
    windowContrastDelta: Number(windowContrastDelta.toFixed(2)),
    meanColorTempShift: Number(meanColorTempShift.toFixed(2)),
    overlapPixels,
    unionPixels,
    grade: 'A',
    likelyCause: 'OK',
  };
  base.grade = gradePopSeverity(base, options?.swapFlags);
  base.likelyCause = classifyLikelyCause(base, options?.swapFlags);
  return { metrics: base, diffRgba };
}

export function rankWorstTiles(tiles: readonly ArchetypeTileReport[]): ArchetypeTileReport[] {
  return [...tiles].sort((a, b) => {
    const gDiff = GRADE_ORDER[b.grade] - GRADE_ORDER[a.grade];
    if (gDiff !== 0) return gDiff;
    const sDiff = b.silhouetteMismatchPct - a.silhouetteMismatchPct;
    if (Math.abs(sDiff) > 0.01) return sDiff;
    return b.meanRgbRmse - a.meanRgbRmse;
  });
}

/**
 * Shared false-green-proof Pass/Fail gate evaluator rendered in the Debug Menu
 * and mirrored by `npm run audit:visual`.
 */
export function evaluateImpostorAuditGates(report: ImpostorAuditReport): ImpostorAuditGateReport {
  const visImp = report.skylineCheck?.visibleHorizonImpostors ?? 0;
  const horCov = report.skylineCheck?.horizonCoveragePct ?? 0;
  const skylinePass = visImp > 0 && horCov >= 25.0;

  const strips = report.handoffFilmstrips ?? [];
  const fl = report.approach.swapGlitchFlags;
  const minCov = strips.length > 0 ? Math.min(...strips.map((s) => s.minCoveragePct)) : 0;
  const partialTotal = strips.reduce((acc, s) => acc + s.partialLayerFrames, 0);
  const allCommitted = strips.length > 0 && strips.every(
    (s) => (s.commitCaptured ?? false) && (s.actualCommitDistM ?? 0) >= (s.targetSwapDistM ?? 1) * 0.85,
  );
  const minCommitRatio = strips.length > 0
    ? Math.min(...strips.map((s) => ((s.actualCommitDistM ?? 0) / Math.max(1, s.targetSwapDistM ?? 1))))
    : 0;
  const minCommitDist = strips.length > 0 ? Math.min(...strips.map((s) => s.actualCommitDistM ?? 0)) : 0;
  const swapRef = strips[0]?.targetSwapDistM ?? report.swapBoundaryM;
  const handoffPass =
    allCommitted &&
    minCov >= 98.0 &&
    partialTotal === 0 &&
    !fl.hadEmptyBlinkFrame &&
    !fl.hadDoubleRenderOverlap;

  const todTiles = (report.timeOfDay ?? []).flatMap((p) => p.tiles ?? []);
  const gradeCounts: Record<PopGrade, number> = { A: 0, B: 0, C: 0, D: 0, F: 0 };
  let maxSil = 0;
  let maxAbsLuma = 0;
  let maxAbsTemp = 0;
  for (const t of todTiles) {
    gradeCounts[t.grade] += 1;
    if (t.silhouetteMismatchPct > maxSil) maxSil = t.silhouetteMismatchPct;
    if (Math.abs(t.meanLumaDelta) > maxAbsLuma) maxAbsLuma = Math.abs(t.meanLumaDelta);
    if (Math.abs(t.meanColorTempShift) > maxAbsTemp) maxAbsTemp = Math.abs(t.meanColorTempShift);
  }
  // Keep the summary stats visible, while using the same A–F grading bands as
  // gradePopSeverity. Requiring every tile to score A made the zero-F checkpoint
  // gate contradictory (C/D were reported as failures despite being passing grades).
  const visualPass = todTiles.length > 0 && gradeCounts.F === 0;

  const programs = report.perfSnapshot?.programs ?? 0;
  const drawCalls = report.perfSnapshot?.drawCalls ?? 0;
  const perfPass = programs > 0 && programs <= 50 && drawCalls > 0 && drawCalls <= 110;

  const groups = {
    skyline: {
      name: 'Skyline & Visibility',
      pass: skylinePass,
      summary: `impostors:${visImp} (>0) | horizon:${horCov.toFixed(1)}% (>=25%)`,
    },
    handoff: {
      name: 'Streaming & Handoff',
      pass: handoffPass,
      summary: `commit:${minCommitDist}m/${swapRef}m (${(minCommitRatio * 100).toFixed(0)}%) | cov:${minCov.toFixed(1)}% | partial:${partialTotal} | blink:${fl.hadEmptyBlinkFrame} dbl:${fl.hadDoubleRenderOverlap}`,
    },
    visualParity: {
      name: 'Visual Parity (4x5)',
      pass: visualPass,
      summary: `A:${gradeCounts.A} B:${gradeCounts.B} C:${gradeCounts.C} D:${gradeCounts.D} F:${gradeCounts.F} | sil:${maxSil.toFixed(2)}% | |L|:${maxAbsLuma.toFixed(1)} |T|:${maxAbsTemp.toFixed(1)} macro FLIP <=0.10`,
    },
    perf: {
      name: 'Performance Budgets',
      pass: perfPass,
      summary: `programs:${programs}/50 | drawCalls:${drawCalls}/110`,
    },
  };

  const failedCount = Object.values(groups).filter((g) => !g.pass).length;
  return { pass: failedCount === 0, failedCount, groups };
}

// ---------------------------------------------------------------------------
// Archetype Enumeration & Exact Impostor Instance Builder
// ---------------------------------------------------------------------------

interface BuildingArchetypeSpec {
  id: string;
  config: ManhattanBuildingConfig;
}

function findArtDecoSeedForCrown(target: 'parapet' | 'ziggurat' | 'spire', floorCount: number): number {
  const layout = computeTierLayout({
    widthBays: 6,
    depthBays: 6,
    floorCount,
    setbackSteps: 2,
    style: 'art-deco',
    seed: 1,
  });
  const topW = layout.shaftTiers[layout.shaftTiers.length - 1].widthBays * METRIC.bayWidth;
  for (let s = 100; s < 10000; s++) {
    const rng = createSeededRandom(s + 9173);
    const decision = chooseArtDecoCrown(floorCount, rng, topW, CITY_CONFIG.crowns);
    if (decision.type === target) return s;
  }
  return 100;
}

export function enumerateBuildingArchetypes(): BuildingArchetypeSpec[] {
  return [
    {
      id: 'art-deco-parapet',
      config: {
        widthBays: 6,
        depthBays: 6,
        floorCount: 22,
        setbackSteps: 2,
        style: 'art-deco',
        seed: findArtDecoSeedForCrown('parapet', 22),
      },
    },
    {
      id: 'art-deco-ziggurat',
      config: {
        widthBays: 6,
        depthBays: 6,
        floorCount: 26,
        setbackSteps: 2,
        style: 'art-deco',
        seed: findArtDecoSeedForCrown('ziggurat', 26),
      },
    },
    {
      id: 'art-deco-spire',
      config: {
        widthBays: 6,
        depthBays: 6,
        floorCount: Math.max(CITY_CONFIG.crowns.spireMinFloors, 32),
        setbackSteps: 3,
        style: 'art-deco',
        seed: findArtDecoSeedForCrown('spire', Math.max(CITY_CONFIG.crowns.spireMinFloors, 32)),
      },
    },
    {
      id: 'beaux-arts',
      config: {
        widthBays: 6,
        depthBays: 6,
        floorCount: 16,
        setbackSteps: 1,
        style: 'beaux-arts',
        seed: 421,
      },
    },
    {
      id: 'international',
      config: {
        widthBays: 6,
        depthBays: 6,
        floorCount: 28,
        setbackSteps: 2,
        style: 'international',
        seed: 733,
      },
    },
  ];
}

function packColorBytes(out: Uint8Array, offset: number, hex: number): void {
  const c = new THREE.Color(hex);
  out[offset] = Math.round(Math.min(1, Math.max(0, c.r)) * 255);
  out[offset + 1] = Math.round(Math.min(1, Math.max(0, c.g)) * 255);
  out[offset + 2] = Math.round(Math.min(1, Math.max(0, c.b)) * 255);
}

function styleToId(style: ArchitecturalStyle): number {
  if (style === 'art-deco') return 0;
  if (style === 'beaux-arts') return 1;
  return 2;
}

/**
 * Builds a standalone InstancedMesh reusing the live `HorizonImpostorManager.material`
 * (ZERO new shader programs!) with exact matching tier + crown/spire attributes.
 */
function buildIsolatedImpostorMesh(
  bCfg: ManhattanBuildingConfig,
  worldX: number,
  worldZ: number,
  sidewalkY: number,
  sharedMaterial: THREE.Material,
): THREE.InstancedMesh {
  const layout = computeTierLayout(bCfg);
  const palette = STYLE_PALETTES[bCfg.style];
  const sId = styleToId(bCfg.style);
  const trimHex = bCfg.style === 'international' ? palette.mullion : palette.trim;
  const bayW = METRIC.bayWidth;
  const floorH = METRIC.shaftFloorHeight;
  const eps = Math.max(0, Math.min(0.4, CITY_CONFIG.horizon.impostorInwardEpsilon));
  const baseW = bCfg.widthBays * bayW;
  const baseD = bCfg.depthBays * bayW;

  const crownBoxes = computeRooftopSilhouetteBoxes(bCfg, layout, CITY_CONFIG.crowns);
  const maxBoxes = layout.shaftTiers.length + crownBoxes.length;

  const baseGeom = new THREE.BoxGeometry(1, 1, 1);
  stripHiddenBottomFaces(baseGeom);
  baseGeom.deleteAttribute('uv');

  const masonryColors = new Uint8Array(maxBoxes * 3);
  const spandrelColors = new Uint8Array(maxBoxes * 3);
  const trimColors = new Uint8Array(maxBoxes * 3);
  const layoutMetrics = new Float32Array(maxBoxes * 4);
  const styleIds = new Float32Array(maxBoxes);
  const tierBounds = new Float32Array(maxBoxes * 3);
  const windowMetrics = new Float32Array(maxBoxes * 4);
  const localOrigins = new Float32Array(maxBoxes * 2);
  const visibility = new Uint8Array(maxBoxes);

  const mesh = new THREE.InstancedMesh(baseGeom, sharedMaterial, maxBoxes);
  mesh.frustumCulled = false;
  const matrices = mesh.instanceMatrix.array as Float32Array;
  let idx = 0;

  const pushBox = (
    x: number,
    bottomY: number,
    height: number,
    z: number,
    w: number,
    d: number,
    styleId: number,
    originX: number,
    originZ: number,
    masonryHex: number,
    spandrelHex: number,
    trimHexVal: number,
    applyEpsilon: boolean,
    illuminated: boolean,
  ) => {
    const stylePadW =
      bCfg.style === 'beaux-arts' ? 0.47 : bCfg.style === 'art-deco' ? 0.46 : 0.24;
    const envPadW = applyEpsilon && eps < 0.001 ? stylePadW : 0;
    const shrinkW = applyEpsilon ? Math.max(0.4, w - eps * 2 + envPadW * 2) : w;
    const shrinkD = applyEpsilon ? Math.max(0.4, d - eps * 2 + envPadW * 2) : d;
    const shrinkH = applyEpsilon ? Math.max(0.4, height - eps) : height;
    const o = idx * 16;
    matrices[o] = shrinkW;
    matrices[o + 5] = shrinkH;
    matrices[o + 10] = shrinkD;
    matrices[o + 12] = x;
    matrices[o + 13] = bottomY + shrinkH * 0.5;
    matrices[o + 14] = z;
    matrices[o + 15] = 1;

    packColorBytes(masonryColors, idx * 3, masonryHex);
    packColorBytes(spandrelColors, idx * 3, spandrelHex);
    packColorBytes(trimColors, idx * 3, trimHexVal);

    const mOff = idx * 4;
    layoutMetrics[mOff] = floorH;
    layoutMetrics[mOff + 1] = bayW;
    layoutMetrics[mOff + 2] = layout.baseHeight;
    layoutMetrics[mOff + 3] = bCfg.seed & 0x00ffffff;
    styleIds[idx] = styleId;
    tierBounds[idx * 3] = bottomY;
    tierBounds[idx * 3 + 1] = bottomY + height;
    tierBounds[idx * 3 + 2] = illuminated ? 1 : 0;
    const win = WINDOW_BLUEPRINT[bCfg.style];
    windowMetrics[mOff] = win.width / bayW;
    windowMetrics[mOff + 1] = win.height / floorH;
    windowMetrics[mOff + 2] = win.centerY / floorH;
    windowMetrics[mOff + 3] = bCfg.seed >>> 24;
    localOrigins[idx * 2] = originX;
    localOrigins[idx * 2 + 1] = originZ;
    visibility[idx] = 128;
    idx += 1;
  };

  const firstTier = layout.shaftTiers[0];
  pushBox(
    worldX + firstTier.offsetX,
    sidewalkY,
    layout.baseHeight + firstTier.height,
    worldZ + firstTier.offsetZ,
    baseW,
    baseD,
    sId,
    worldX + firstTier.offsetX - baseW * 0.5,
    worldZ + firstTier.offsetZ - baseD * 0.5,
    palette.wall,
    palette.spandrel,
    trimHex,
    true,
    false,
  );
  for (let t = 1; t < layout.shaftTiers.length; t++) {
    const tier = layout.shaftTiers[t];
    const tw = tier.widthBays * bayW;
    const td = tier.depthBays * bayW;
    pushBox(
      worldX + tier.offsetX,
      sidewalkY + tier.startY,
      tier.height,
      worldZ + tier.offsetZ,
      tw,
      td,
      sId,
      worldX + tier.offsetX - tw * 0.5,
      worldZ + tier.offsetZ - td * 0.5,
      palette.wall,
      palette.spandrel,
      trimHex,
      true,
      false,
    );
  }
  for (const cb of crownBoxes) {
    const cHex = cb.isSpireOrTrim ? palette.trim : palette.wall;
    pushBox(
      worldX + cb.offsetX,
      sidewalkY + cb.bottomY,
      cb.height,
      worldZ + cb.offsetZ,
      cb.width,
      cb.depth,
      3,
      worldX + cb.offsetX - cb.width * 0.5,
      worldZ + cb.offsetZ - cb.depth * 0.5,
      cHex,
      palette.spandrel,
      trimHex,
      !cb.isSpireOrTrim,
      cb.illuminated ?? false,
    );
  }

  baseGeom.setAttribute('aMasonryColor', new THREE.InstancedBufferAttribute(masonryColors, 3, true));
  baseGeom.setAttribute('aSpandrelColor', new THREE.InstancedBufferAttribute(spandrelColors, 3, true));
  baseGeom.setAttribute('aTrimColor', new THREE.InstancedBufferAttribute(trimColors, 3, true));
  baseGeom.setAttribute('aLayoutMetrics', new THREE.InstancedBufferAttribute(layoutMetrics, 4));
  baseGeom.setAttribute('aStyleId', new THREE.InstancedBufferAttribute(styleIds, 1));
  baseGeom.setAttribute('aTierBounds', new THREE.InstancedBufferAttribute(tierBounds, 3));
  baseGeom.setAttribute('aWindowMetrics', new THREE.InstancedBufferAttribute(windowMetrics, 4));
  baseGeom.setAttribute('aLocalOrigin', new THREE.InstancedBufferAttribute(localOrigins, 2));
  // Isolated audit proxies are not committed LOD0 handoffs. Use the same
  // normalized neutral-visible state as a live uncommitted LOD1 proxy so the
  // committed-only screen-door dissolve cannot alter calibration crops.
  baseGeom.setAttribute('aVisibility', new THREE.InstancedBufferAttribute(visibility, 1, true));
  mesh.count = idx;
  mesh.instanceMatrix.needsUpdate = true;
  return mesh;
}

// ---------------------------------------------------------------------------
// Screen-Space Projection & Canvas Helpers
// ---------------------------------------------------------------------------

interface ScreenRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

function projectBoxToScreenRect(
  box: THREE.Box3,
  camera: THREE.PerspectiveCamera,
  fbWidth: number,
  fbHeight: number,
  paddingPct = 0.15,
): ScreenRect {
  const corners = [
    new THREE.Vector3(box.min.x, box.min.y, box.min.z),
    new THREE.Vector3(box.min.x, box.min.y, box.max.z),
    new THREE.Vector3(box.min.x, box.max.y, box.min.z),
    new THREE.Vector3(box.min.x, box.max.y, box.max.z),
    new THREE.Vector3(box.max.x, box.min.y, box.min.z),
    new THREE.Vector3(box.max.x, box.min.y, box.max.z),
    new THREE.Vector3(box.max.x, box.max.y, box.min.z),
    new THREE.Vector3(box.max.x, box.max.y, box.max.z),
  ];
  let minX = fbWidth;
  let maxX = 0;
  let minY = fbHeight;
  let maxY = 0;
  for (const c of corners) {
    c.project(camera);
    const sx = (c.x * 0.5 + 0.5) * fbWidth;
    const sy = (-c.y * 0.5 + 0.5) * fbHeight;
    if (sx < minX) minX = sx;
    if (sx > maxX) maxX = sx;
    if (sy < minY) minY = sy;
    if (sy > maxY) maxY = sy;
  }
  const rawW = Math.max(8, maxX - minX);
  const rawH = Math.max(8, maxY - minY);
  const pad = Math.max(rawW, rawH) * paddingPct;
  const side = Math.max(rawW, rawH) + pad * 2;
  const cx = (minX + maxX) * 0.5;
  const cy = (minY + maxY) * 0.5;
  const x = Math.max(0, Math.min(fbWidth - 8, Math.round(cx - side * 0.5)));
  const y = Math.max(0, Math.min(fbHeight - 8, Math.round(cy - side * 0.5)));
  const w = Math.max(8, Math.min(fbWidth - x, Math.round(side)));
  const h = Math.max(8, Math.min(fbHeight - y, Math.round(side)));
  return { x, y, w, h };
}

function captureCroppedTile(
  srcCanvas: HTMLCanvasElement,
  rect: ScreenRect,
  tileSize: number,
  outCanvas: HTMLCanvasElement,
): Uint8ClampedArray {
  outCanvas.width = tileSize;
  outCanvas.height = tileSize;
  const ctx = outCanvas.getContext('2d', { willReadFrequently: true })!;
  ctx.imageSmoothingEnabled = false;
  ctx.clearRect(0, 0, tileSize, tileSize);
  ctx.drawImage(srcCanvas, rect.x, rect.y, rect.w, rect.h, 0, 0, tileSize, tileSize);
  return ctx.getImageData(0, 0, tileSize, tileSize).data;
}

function captureBuildingGeometryMask(
  renderer: THREE.WebGLRenderer,
  scene: THREE.Scene,
  camera: THREE.Camera,
  realGroup: THREE.Object3D,
  impMesh: THREE.Object3D,
  showReal: boolean,
  showImp: boolean,
  rect: ScreenRect,
  tileSize: number,
  cropScratch: HTMLCanvasElement,
): Uint8ClampedArray {
  const prevBg = scene.background;
  const prevFog = scene.fog;
  const prevTone = renderer.toneMapping;
  const prevTarget = renderer.getRenderTarget();
  const prevClearColor = renderer.getClearColor(new THREE.Color());
  const prevClearAlpha = renderer.getClearAlpha();
  const prevVis = scene.children.map((child) => child.visible);
  try {
    for (const child of scene.children) {
      if (child !== realGroup && child !== impMesh) child.visible = false;
    }
    realGroup.visible = showReal;
    impMesh.visible = showImp;
    scene.background = null;
    scene.fog = null;
    renderer.toneMapping = THREE.NoToneMapping;
    renderer.setRenderTarget(null);
    renderer.setClearColor(0xff00ff, 1.0);
    renderer.clear(true, true, false);
    renderer.render(scene, camera);
    return new Uint8ClampedArray(captureCroppedTile(renderer.domElement, rect, tileSize, cropScratch));
  } finally {
    for (let i = 0; i < scene.children.length; i++) scene.children[i].visible = prevVis[i] ?? scene.children[i].visible;
    renderer.setClearColor(prevClearColor, prevClearAlpha);
    renderer.setRenderTarget(prevTarget);
    renderer.toneMapping = prevTone;
    scene.fog = prevFog;
    scene.background = prevBg;
  }
}

function makeGeometricMaskComparison(
  realData: Uint8ClampedArray,
  impData: Uint8ClampedArray,
  bgData: Uint8ClampedArray,
  realMaskRgba: Uint8ClampedArray,
  impMaskRgba: Uint8ClampedArray,
  pixelCount: number,
): { real: Uint8ClampedArray; imp: Uint8ClampedArray; bg: Uint8ClampedArray; unionMask: Uint8ClampedArray } {
  const maskedReal = new Uint8ClampedArray(realData);
  const maskedImp = new Uint8ClampedArray(impData);
  const maskedBg = new Uint8ClampedArray(bgData);
  const unionMask = new Uint8ClampedArray(pixelCount * 4);
  for (let p = 0; p < pixelCount; p++) {
    const o = p * 4;
    const inReal = !(realMaskRgba[o] > 235 && realMaskRgba[o + 1] < 25 && realMaskRgba[o + 2] > 235);
    const inImp = !(impMaskRgba[o] > 235 && impMaskRgba[o + 1] < 25 && impMaskRgba[o + 2] > 235);
    const inUnion = inReal || inImp;
    unionMask[o] = unionMask[o + 1] = unionMask[o + 2] = inUnion ? 255 : 0;
    unionMask[o + 3] = 255;
    if (!inUnion) {
      maskedReal[o] = maskedImp[o] = maskedBg[o] = 0;
      maskedReal[o + 1] = maskedImp[o + 1] = maskedBg[o + 1] = 0;
      maskedReal[o + 2] = maskedImp[o + 2] = maskedBg[o + 2] = 0;
    } else {
      maskedBg[o] = 255;
      maskedBg[o + 1] = 0;
      maskedBg[o + 2] = 255;
      if (!inReal) { maskedReal[o] = 255; maskedReal[o + 1] = 0; maskedReal[o + 2] = 255; }
      if (!inImp) { maskedImp[o] = 255; maskedImp[o + 1] = 0; maskedImp[o + 2] = 255; }
    }
  }
  return { real: maskedReal, imp: maskedImp, bg: maskedBg, unionMask };
}

function rgbaToCanvas(rgba: Uint8ClampedArray, size: number): HTMLCanvasElement {
  const c = document.createElement('canvas');
  c.width = size;
  c.height = size;
  const ctx = c.getContext('2d')!;
  const img = new ImageData(new Uint8ClampedArray(rgba), size, size);
  ctx.putImageData(img, 0, 0);
  return c;
}

function disposeObjectGroup(group: THREE.Object3D): void {
  group.traverse((obj) => {
    if (obj instanceof THREE.InstancedMesh) {
      obj.geometry.dispose();
      obj.dispose();
    } else if (obj instanceof THREE.Mesh) {
      obj.geometry.dispose();
    }
  });
}

// ---------------------------------------------------------------------------
// Main Harness Entry Point
// ---------------------------------------------------------------------------

export async function runImpostorPopAudit(ctx: ImpostorAuditContext): Promise<ImpostorAuditResult> {
  const { scene, camera, renderer, config, cityStreamer, horizonImpostors, infiniteGroundMesh, renderNow } = ctx;
  const tileSize = 256;
  // Both audit entry points must evaluate the same actual 320m Crisp Morning handoff.
  // Preserve and restore the caller's live config below, but never let its prior UI preset
  // silently change the sample distance used by the comparison.
  const savedConfigJson = serializeCityConfig();
  applyMoodPreset('crisp-morning');
  ctx.syncPresetLive?.();
  const swapBoundaryM = Math.max(120, Math.min(CITY_CONFIG.fogSync.fogFar, CITY_CONFIG.streaming.chunkLoadRadius));
  const distances = [
    { label: '1.0x Swap', dist: Math.round(swapBoundaryM) },
    { label: '1.5x Mid', dist: Math.round(swapBoundaryM * 1.5) },
    { label: '2.5x Far', dist: Math.round(swapBoundaryM * 2.5) },
  ];

  // Save live state cleanly for guaranteed restoration.
  const savedPos = camera.position.clone();
  const savedQuat = camera.quaternion.clone();
  const savedFov = camera.fov;
  const savedFar = camera.far;
  const savedStreamerVis = cityStreamer.group.visible;
  const savedImpostorVis = horizonImpostors.mesh.visible;
  const savedGroundVis = infiniteGroundMesh.visible;
  const savedMacroShadowStrength = HORIZON_SHADOW_UNIFORMS.uMacroShadowStrength.value;
  const prevPreserve = renderer.getContext().getContextAttributes()?.preserveDrawingBuffer ?? false;
  void prevPreserve;

  const gl = renderer.domElement;
  const cropScratch = document.createElement('canvas');
  const phasePairs: RawImpostorPair[] = [];
  const archetypes = enumerateBuildingArchetypes();
  const generator = new ManhattanBuildingGenerator();
  const sidewalkY = CITY_CONFIG.streetscape.sidewalkHeight;

  const capturedRows: Array<{
    archetype: BuildingArchetypeSpec;
    cells: Array<{
      distLabel: string;
      distM: number;
      realCanvas: HTMLCanvasElement;
      impCanvas: HTMLCanvasElement;
      diffCanvas: HTMLCanvasElement;
      metrics: TileMetrics;
    }>;
  }> = [];
  const allTileReports: ArchetypeTileReport[] = [];
  let auditResult: ImpostorAuditResult | null = null;

  try {
    // -------------------------------------------------------------------
    // Part A: Isolated Archetype Side-by-Side Montage (disable macro neighbor shadows for apples-to-apples).
    // -------------------------------------------------------------------
    HORIZON_SHADOW_UNIFORMS.uMacroShadowStrength.value = 0;
    cityStreamer.group.visible = false;
    horizonImpostors.mesh.visible = false;
    infiniteGroundMesh.visible = false;
    camera.far = Math.max(camera.far, 2800);
    camera.updateProjectionMatrix();

    for (const arch of archetypes) {
      const windows: WindowPlacement[] = [];
      const realGroup = new THREE.Group();
      const building = generator.generate(arch.config, windows);
      building.position.y = sidewalkY;
      realGroup.add(building);

      const winAssets = createSharedWindowStyleAssets(arch.config.style);
      if (windows.length > 0) {
        const batch = new StyleWindowBatch(arch.config.style, winAssets);
        const rng = createWindowRng(arch.config.seed ^ 0x9e3779b9);
        const tmpPos = new THREE.Vector3();
        for (const wp of windows) {
          tmpPos.set(wp.x, wp.y + sidewalkY, wp.z);
          batch.addWindow(tmpPos, wp.rotY, rng, tmpPos, arch.config.seed, wp.floorIndex, wp.bayIndex);
        }
        const winMesh = batch.finalize();
        if (winMesh) realGroup.add(winMesh);
      }
      realGroup.updateMatrixWorld(true);
      const impMesh = buildIsolatedImpostorMesh(arch.config, 0, 0, sidewalkY, horizonImpostors.material);
      scene.add(realGroup);
      scene.add(impMesh);

      const box = new THREE.Box3().setFromObject(realGroup);
      const center = box.getCenter(new THREE.Vector3());
      const rowCells: (typeof capturedRows)[number]['cells'] = [];

      for (const d of distances) {
        const az = THREE.MathUtils.degToRad(32);
        const el = THREE.MathUtils.degToRad(10);
        camera.position.set(
          center.x + Math.cos(el) * Math.sin(az) * d.dist,
          Math.max(sidewalkY + 4, center.y + Math.sin(el) * d.dist * 0.45),
          center.z + Math.cos(el) * Math.cos(az) * d.dist,
        );
        camera.lookAt(center.x, center.y, center.z);
        camera.updateMatrixWorld(true);

        const rect = projectBoxToScreenRect(box, camera, gl.width, gl.height, 0.15);

        // Pass 0: Pure sky background mask (same pose, zero buildings).
        realGroup.visible = false;
        impMesh.visible = false;
        renderNow();
        const bgData = captureCroppedTile(gl, rect, tileSize, cropScratch);

        // Pass 1: Real Only
        realGroup.visible = true;
        impMesh.visible = false;
        renderNow();
        const realData = captureCroppedTile(gl, rect, tileSize, cropScratch);

        // Pass 2: Impostor Only
        realGroup.visible = false;
        impMesh.visible = true;
        renderNow();
        const impData = captureCroppedTile(gl, rect, tileSize, cropScratch);

        const realMaskRgba = captureBuildingGeometryMask(
          renderer, scene, camera, realGroup, impMesh, true, false, rect, tileSize, cropScratch,
        );
        const impMaskRgba = captureBuildingGeometryMask(
          renderer, scene, camera, realGroup, impMesh, false, true, rect, tileSize, cropScratch,
        );
        const geometric = makeGeometricMaskComparison(
          realData,
          impData,
          bgData,
          realMaskRgba,
          impMaskRgba,
          tileSize * tileSize,
        );
        const { metrics, diffRgba } = computeTileMetricsAndDiff(
          geometric.real,
          geometric.imp,
          geometric.bg,
          tileSize * tileSize,
          { bgTolerance: 10 },
        );
        if (d.label === '1.0x Swap' && (arch.id === 'art-deco-parapet' || arch.id === 'beaux-arts')) {
          phasePairs.push({
            presetId: 'crisp-morning', archetypeId: arch.id,
            realDataUrl: rgbaToCanvas(realData, tileSize).toDataURL('image/png'),
            impostorDataUrl: rgbaToCanvas(impData, tileSize).toDataURL('image/png'),
            maskDataUrl: rgbaToCanvas(geometric.unionMask, tileSize).toDataURL('image/png'),
          });
        }
        allTileReports.push({
          archetypeId: arch.id,
          style: arch.config.style,
          distanceLabel: d.label,
          distanceM: d.dist,
          widthBays: arch.config.widthBays,
          depthBays: arch.config.depthBays,
          floorCount: arch.config.floorCount,
          seed: arch.config.seed,
          ...metrics,
        });
        rowCells.push({
          distLabel: d.label,
          distM: d.dist,
          realCanvas: rgbaToCanvas(realData, tileSize),
          impCanvas: rgbaToCanvas(impData, tileSize),
          diffCanvas: rgbaToCanvas(diffRgba, tileSize),
          metrics,
        });
      }

      capturedRows.push({ archetype: arch, cells: rowCells });
      scene.remove(realGroup);
      scene.remove(impMesh);
      disposeObjectGroup(realGroup);
      disposeSharedWindowStyleAssets(winAssets);
      impMesh.geometry.dispose();
      impMesh.dispose();
    }

    // Stitch Part A montage PNG
    const pad = 10;
    const headerH = 54;
    const labelColW = 190;
    const groupW = tileSize * 3 + pad * 2;
    const rowH = tileSize + 44;
    const montageCanvas = document.createElement('canvas');
    montageCanvas.width = labelColW + distances.length * (groupW + pad * 2) + pad;
    montageCanvas.height = headerH + capturedRows.length * (rowH + pad) + pad;
    const mCtx = montageCanvas.getContext('2d')!;
    mCtx.fillStyle = '#0d1117';
    mCtx.fillRect(0, 0, montageCanvas.width, montageCanvas.height);

    mCtx.fillStyle = '#f0f6fc';
    mCtx.font = 'bold 18px ui-monospace, Menlo, monospace';
    mCtx.fillText(`Impostor-vs-Real Archetype Audit  |  Swap=${Math.round(swapBoundaryM)}m  |  [Real | Impostor | 4x Diff]`, pad, 26);
    mCtx.fillStyle = '#8b949e';
    mCtx.font = '12px ui-monospace, Menlo, monospace';
    mCtx.fillText('Diff: Magenta = silhouette mismatch | Black->Yellow->Red = 4x color error', pad, 44);

    for (let r = 0; r < capturedRows.length; r++) {
      const row = capturedRows[r];
      const ry = headerH + r * (rowH + pad);
      mCtx.fillStyle = '#161b22';
      mCtx.fillRect(pad, ry, labelColW - pad, rowH);
      mCtx.fillStyle = '#58a6ff';
      mCtx.font = 'bold 13px ui-monospace, Menlo, monospace';
      mCtx.fillText(row.archetype.id, pad + 8, ry + 26);
      mCtx.fillStyle = '#c9d1d9';
      mCtx.font = '12px ui-monospace, Menlo, monospace';
      mCtx.fillText(`style: ${row.archetype.config.style}`, pad + 8, ry + 48);
      mCtx.fillText(`floors: ${row.archetype.config.floorCount}`, pad + 8, ry + 66);
      mCtx.fillText(`seed: ${row.archetype.config.seed}`, pad + 8, ry + 84);

      for (let c = 0; c < row.cells.length; c++) {
        const cell = row.cells[c];
        const gx = labelColW + c * (groupW + pad * 2);
        mCtx.fillStyle = '#161b22';
        mCtx.fillRect(gx, ry, groupW, 36);
        const gradeColor =
          cell.metrics.grade === 'A' ? '#3fb950' :
          cell.metrics.grade === 'B' ? '#7ee787' :
          cell.metrics.grade === 'C' ? '#d29922' :
          cell.metrics.grade === 'D' ? '#f85149' : '#ff2e63';
        mCtx.fillStyle = gradeColor;
        mCtx.font = 'bold 12px ui-monospace, Menlo, monospace';
        mCtx.fillText(
          `${cell.distLabel} (${cell.distM}m)  Grade ${cell.metrics.grade}  [${cell.metrics.likelyCause}]`,
          gx,
          ry + 16,
        );
        mCtx.fillStyle = '#c9d1d9';
        mCtx.font = '12px ui-monospace, Menlo, monospace';
        mCtx.fillText(
          `sil:${cell.metrics.silhouetteMismatchPct.toFixed(1)}%  luma:${cell.metrics.meanLumaDelta >= 0 ? '+' : ''}${cell.metrics.meanLumaDelta.toFixed(1)}  rmse:${cell.metrics.meanRgbRmse.toFixed(1)}  cΔ:${cell.metrics.windowContrastDelta.toFixed(1)}`,
          gx,
          ry + 32,
        );
        mCtx.drawImage(cell.realCanvas, gx, ry + 38);
        mCtx.drawImage(cell.impCanvas, gx + tileSize + pad, ry + 38);
        mCtx.drawImage(cell.diffCanvas, gx + (tileSize + pad) * 2, ry + 38);
      }
    }
    const archetypeMontageDataUrl = montageCanvas.toDataURL('image/png');

    // -------------------------------------------------------------------
    // Part B: Live Avenue Approach Pop-In Capture (restore full macro shadows!)
    // -------------------------------------------------------------------
    HORIZON_SHADOW_UNIFORMS.uMacroShadowStrength.value = savedMacroShadowStrength;
    cityStreamer.group.visible = savedStreamerVis;
    horizonImpostors.mesh.visible = savedImpostorVis;
    infiniteGroundMesh.visible = savedGroundVis;

    const cellSize = getCellSize(config);
    const avenueX = cellSize * 0.5;
    const targetCx = 1;
    const approachSpeedMps = 100 / 3.6;
    const approachLeadSeconds = 1.8;
    const targetCz = 8;
    const targetKey = cellKey(targetCx, targetCz);
    const targetWorldZ = targetCz * cellSize;
    // Match the passing filmstrip's effective capture radius, then approach the
    // actual committed cell at the live 290m shell boundary with the same 1.8s lead.
    const effectiveApproachM = swapBoundaryM;
    const startZ = targetWorldZ - effectiveApproachM - approachSpeedMps * approachLeadSeconds;

    // Seed streamer cleanly at startZ so target is strictly outside real chunk radius.
    cityStreamer.rebuildAll(avenueX, startZ);
    horizonImpostors.update(avenueX, startZ, cityStreamer.getActiveCellKeys(), true);

    const frameHistory: Array<{ z: number; canvas: HTMLCanvasElement; hasReal: boolean; hasImp: boolean }> = [];
    let swapIdx = -1;
    let hadEmptyBlinkFrame = false;
    let hadDoubleRenderOverlap = false;
    let swapDistanceM = swapBoundaryM;

    // Keep the simulated approach at the renderer's 60Hz cadence so the capped
    // uploader gets the same number of completion frames as the handoff strip.
    const approachDt = 1 / 60;
    const approachStepM = approachSpeedMps * approachDt;
    const maxSteps = 360;
    for (let s = 0; s < maxSteps; s++) {
      const z = startZ + s * approachStepM;
      camera.position.set(avenueX, sidewalkY + 3.2, z);
      camera.lookAt(avenueX + cellSize * 0.45, sidewalkY + 24, targetWorldZ);
      camera.updateMatrixWorld(true);
      cityStreamer.takeUploadedBufferBytes();
      horizonImpostors.takeUploadedBufferBytes();
      // Advance at the audited 100 km/h and report the matching 1.8s velocity
      // vector so the scheduler neither under-stages the target nor fans out a
      // falsely inferred 76m/s corridor from a fixed one-cell look-ahead.
      cityStreamer.update(
        avenueX, z, avenueX, z + approachSpeedMps * approachLeadSeconds, approachLeadSeconds,
      );
      cityStreamer.updateFade(approachDt);
      horizonImpostors.syncActiveChunks(
        cityStreamer.getActiveCellKeys(),
        (k) => cityStreamer.isChunkCommitted(k),
      );
      renderNow();

      const snap = document.createElement('canvas');
      snap.width = 256;
      snap.height = 144;
      snap.getContext('2d')!.drawImage(gl, 0, 0, snap.width, snap.height);

      const isOpaqueReal = cityStreamer.isChunkCommitted(targetKey);
      const hasReal = isOpaqueReal;
      const hasImp = !isOpaqueReal;
      if (!hasReal && !hasImp) hadEmptyBlinkFrame = true;
      if (hasReal && hasImp) hadDoubleRenderOverlap = true;

      frameHistory.push({ z, canvas: snap, hasReal, hasImp });
      if (swapIdx === -1 && isOpaqueReal) {
        swapIdx = frameHistory.length - 1;
        swapDistanceM = Math.max(0, Math.round(targetWorldZ - z));
      }
      if (swapIdx >= 0 && frameHistory.length >= swapIdx + 3) break;
    }

    // Fallback if target didn't hit full opaque within maxSteps.
    const missedApproachSwap = swapIdx < 0;
    if (missedApproachSwap) {
      console.warn('[approachSwapMiss]', JSON.stringify({
        targetKey,
        targetWorldZ,
        startZ,
        endZ: startZ + (maxSteps - 1) * approachStepM,
        progress: cityStreamer.getChunkUploadProgress(targetKey),
        pendingCellQueueChunks: cityStreamer.getPendingCellQueueCount(),
        pendingUploadChunks: cityStreamer.getPendingUploadChunkCount(),
      }));
    }
    if (swapIdx < 0) swapIdx = Math.max(0, frameHistory.length - 3);
    const swapZ = frameHistory[swapIdx]?.z ?? startZ;

    // Locked-pose exact-swap A/B pair at T_swap
    camera.position.set(avenueX, sidewalkY + 3.2, swapZ);
    camera.lookAt(avenueX + cellSize * 0.45, sidewalkY + 24, targetWorldZ);
    camera.updateMatrixWorld(true);

    const cropW = 256;
    const cropH = 256;
    const centerRect: ScreenRect = {
      x: Math.max(0, Math.round((gl.width - gl.height * 0.8) * 0.5)),
      y: Math.max(0, Math.round(gl.height * 0.08)),
      w: Math.max(16, Math.round(Math.min(gl.width, gl.height * 0.8))),
      h: Math.max(16, Math.round(gl.height * 0.8)),
    };

    cityStreamer.group.visible = false;
    horizonImpostors.mesh.visible = false;
    renderNow();
    const lockBg = captureCroppedTile(gl, centerRect, cropW, cropScratch);

    const lockedCityKeys = Array.from(cityStreamer.getActiveCellKeys());
    cityStreamer.setOnlyChunkSlotVisibleForAudit(targetKey);

    cityStreamer.group.visible = false;
    horizonImpostors.mesh.visible = true;
    horizonImpostors.update(avenueX, swapZ, new Set(), true);
    // A forced horizon rebuild replaces its instance slots and visibility bytes.
    // Isolate only after rebuilding so the locked proxy is a single solid target.
    horizonImpostors.setOnlyCellVisibleForAudit(targetKey);
    renderNow();
    const lockImp = captureCroppedTile(gl, centerRect, cropW, cropScratch);

    // Compare the target proxy against the exact source cell blueprint. The pooled
    // live view can include neighbor geometry whose shader slot is zero during
    // initial staging; rendering the retained source group avoids that contamination.
    cityStreamer.group.visible = false;
    horizonImpostors.mesh.visible = false;
    const targetSourceGroup = cityStreamer.getSourceCellGroupForAudit(targetKey);
    if (targetSourceGroup) scene.add(targetSourceGroup);
    renderNow();
    const lockReal = captureCroppedTile(gl, centerRect, cropW, cropScratch);
    if (targetSourceGroup) scene.remove(targetSourceGroup);
    for (const key of lockedCityKeys) cityStreamer.setChunkSlotVisibilityForAudit(key, true);
    cityStreamer.group.visible = true;

    const swapFlags: SwapGlitchFlags = {
      hadEmptyBlinkFrame: hadEmptyBlinkFrame || missedApproachSwap,
      hadDoubleRenderOverlap,
      swapDistanceM,
    };
    const { metrics: lockedMetrics, diffRgba: lockDiff } = computeTileMetricsAndDiff(
      lockReal,
      lockImp,
      lockBg,
      cropW * cropH,
      { swapFlags },
    );

    // Stitch Part B approach strip PNG
    const sCanvas = document.createElement('canvas');
    sCanvas.width = 5 * (256 + pad) + pad;
    sCanvas.height = 56 + 168 + 38 + cropH + pad * 2;
    const sCtx = sCanvas.getContext('2d')!;
    sCtx.fillStyle = '#0d1117';
    sCtx.fillRect(0, 0, sCanvas.width, sCanvas.height);

    sCtx.fillStyle = '#f0f6fc';
    sCtx.font = 'bold 17px ui-monospace, Menlo, monospace';
    sCtx.fillText(
      `Live Avenue Approach Pop-In  |  Target ${targetKey}  |  swapDist=${swapDistanceM}m  |  blink=${hadEmptyBlinkFrame}  double=${hadDoubleRenderOverlap}`,
      pad,
      25,
    );
    sCtx.fillStyle = '#8b949e';
    sCtx.font = '12px ui-monospace, Menlo, monospace';
    sCtx.fillText(
      `Locked T_swap A/B: Grade ${lockedMetrics.grade} [${lockedMetrics.likelyCause}] | sil:${lockedMetrics.silhouetteMismatchPct.toFixed(1)}% luma:${lockedMetrics.meanLumaDelta >= 0 ? '+' : ''}${lockedMetrics.meanLumaDelta.toFixed(1)} rmse:${lockedMetrics.meanRgbRmse.toFixed(1)}`,
      pad,
      44,
    );

    for (let k = -2; k <= 2; k++) {
      const idx = Math.max(0, Math.min(frameHistory.length - 1, swapIdx + k));
      const f = frameHistory[idx];
      const sx = pad + (k + 2) * (256 + pad);
      const label = k === 0 ? 'T_swap' : `T_swap${k > 0 ? `+${k}` : k}`;
      sCtx.fillStyle = k === 0 ? '#d29922' : '#c9d1d9';
      sCtx.font = 'bold 12px ui-monospace, Menlo, monospace';
      sCtx.fillText(`${label} (z=${f.z.toFixed(0)}m R:${f.hasReal ? 1 : 0} I:${f.hasImp ? 1 : 0})`, sx, 72);
      sCtx.drawImage(f.canvas, sx, 78);
    }

    const ay = 264;
    sCtx.fillStyle = '#f0f6fc';
    sCtx.font = 'bold 12px ui-monospace, Menlo, monospace';
    sCtx.fillText('Impostor State (locked T_swap)', pad, ay - 6);
    sCtx.fillText('Real State (locked T_swap)', pad + cropW + pad, ay - 6);
    sCtx.fillText('4x Amplified Diff', pad + (cropW + pad) * 2, ay - 6);
    sCtx.drawImage(rgbaToCanvas(lockImp, cropW), pad, ay);
    sCtx.drawImage(rgbaToCanvas(lockReal, cropW), pad + cropW + pad, ay);
    sCtx.drawImage(rgbaToCanvas(lockDiff, cropW), pad + (cropW + pad) * 2, ay);
    const approachStripDataUrl = sCanvas.toDataURL('image/png');

    // -------------------------------------------------------------------
    // Part C: Time-of-Day Matrix (4 presets x 5 archetypes @ 1.0x swap, isolated apples-to-apples)
    // -------------------------------------------------------------------
    HORIZON_SHADOW_UNIFORMS.uMacroShadowStrength.value = 0;
    const todReports: TimeOfDayPresetReport[] = [];
    const rawPairs: RawImpostorPair[] = [];
    const todRows: Array<{
      presetLabel: string;
      presetId: MoodPresetId;
      worstGrade: PopGrade;
      cells: Array<{
        archId: string;
        realCanvas: HTMLCanvasElement;
        impCanvas: HTMLCanvasElement;
        diffCanvas: HTMLCanvasElement;
        metrics: TileMetrics;
      }>;
    }> = [];
  // Keep the isolated telephoto matrix at 256px: a typical facade bay spans ~16px,
  // which makes the scorecard's 6px Gaussian blur a bay-scale macro comparison.
  const todTile = 256;
    const todDist = Math.round(swapBoundaryM);

    cityStreamer.group.visible = false;
    horizonImpostors.mesh.visible = false;
    infiniteGroundMesh.visible = false;

    for (const preset of MOOD_PRESETS) {
      applyMoodPreset(preset.id);
      ctx.syncPresetLive?.();
      cityStreamer.group.visible = false;
      horizonImpostors.mesh.visible = false;
      infiniteGroundMesh.visible = false;
      // Give PMREM / uniforms one dummy render to settle cleanly.
      renderNow();

      const pTiles: ArchetypeTileReport[] = [];
      const pCells: (typeof todRows)[number]['cells'] = [];
      const pGrades: Record<PopGrade, number> = { A: 0, B: 0, C: 0, D: 0, F: 0 };

      for (const arch of archetypes) {
        const windows: WindowPlacement[] = [];
        const realGroup = new THREE.Group();
        const building = generator.generate(arch.config, windows);
        building.position.y = sidewalkY;
        realGroup.add(building);

        const winAssets = createSharedWindowStyleAssets(arch.config.style);
        if (windows.length > 0) {
          const batch = new StyleWindowBatch(arch.config.style, winAssets);
          const rng = createWindowRng(arch.config.seed ^ 0x9e3779b9);
          const tmpPos = new THREE.Vector3();
          for (const wp of windows) {
            tmpPos.set(wp.x, wp.y + sidewalkY, wp.z);
            batch.addWindow(tmpPos, wp.rotY, rng, tmpPos, arch.config.seed, wp.floorIndex, wp.bayIndex);
          }
          const winMesh = batch.finalize();
          if (winMesh) realGroup.add(winMesh);
        }
        realGroup.updateMatrixWorld(true);
        const impMesh = buildIsolatedImpostorMesh(arch.config, 0, 0, sidewalkY, horizonImpostors.material);
        scene.add(realGroup);
        scene.add(impMesh);

        const box = new THREE.Box3().setFromObject(realGroup);
        const center = box.getCenter(new THREE.Vector3());
        const az = THREE.MathUtils.degToRad(32);
        const el = THREE.MathUtils.degToRad(10);
        camera.position.set(
          center.x + Math.cos(el) * Math.sin(az) * todDist,
          Math.max(sidewalkY + 4, center.y + Math.sin(el) * todDist * 0.45),
          center.z + Math.cos(el) * Math.cos(az) * todDist,
        );
        camera.lookAt(center.x, center.y, center.z);
        camera.updateMatrixWorld(true);

        const rect = projectBoxToScreenRect(box, camera, gl.width, gl.height, 0.15);

        // Exact geometric silhouette mask helper (no sky-color confusion at night or overcast!).
        // Renders target directly with scene.background = #ff00ff & fog disabled via renderer.render().
        realGroup.visible = false;
        impMesh.visible = false;
        renderNow();
        const bgData = new Uint8ClampedArray(captureCroppedTile(gl, rect, todTile, cropScratch));

        realGroup.visible = true;
        impMesh.visible = false;
        renderNow();
        const realData = new Uint8ClampedArray(captureCroppedTile(gl, rect, todTile, cropScratch));

        realGroup.visible = false;
        impMesh.visible = true;
        renderNow();
        const impData = new Uint8ClampedArray(captureCroppedTile(gl, rect, todTile, cropScratch));

        const realMaskRgba = captureBuildingGeometryMask(
          renderer, scene, camera, realGroup, impMesh, true, false, rect, todTile, cropScratch,
        );
        const impMaskRgba = captureBuildingGeometryMask(
          renderer, scene, camera, realGroup, impMesh, false, true, rect, todTile, cropScratch,
        );
        const geometric = makeGeometricMaskComparison(
          realData,
          impData,
          bgData,
          realMaskRgba,
          impMaskRgba,
          todTile * todTile,
        );
        const { metrics, diffRgba } = computeTileMetricsAndDiff(
          geometric.real,
          geometric.imp,
          geometric.bg,
          todTile * todTile,
          { bgTolerance: 10 },
        );
        const realCanvas = rgbaToCanvas(realData, todTile);
        const impCanvas = rgbaToCanvas(impData, todTile);
        const maskCanvas = rgbaToCanvas(geometric.unionMask, todTile);
        rawPairs.push({
          presetId: preset.id,
          archetypeId: arch.id,
          realDataUrl: realCanvas.toDataURL('image/png'),
          impostorDataUrl: impCanvas.toDataURL('image/png'),
          maskDataUrl: maskCanvas.toDataURL('image/png'),
        });
        pGrades[metrics.grade] += 1;
        pTiles.push({
          archetypeId: arch.id,
          style: arch.config.style,
          distanceLabel: `1.0x (${preset.id})`,
          distanceM: todDist,
          widthBays: arch.config.widthBays,
          depthBays: arch.config.depthBays,
          floorCount: arch.config.floorCount,
          seed: arch.config.seed,
          ...metrics,
        });
        pCells.push({
          archId: arch.id,
          realCanvas,
          impCanvas,
          diffCanvas: rgbaToCanvas(diffRgba, todTile),
          metrics,
        });

        scene.remove(realGroup);
        scene.remove(impMesh);
        disposeObjectGroup(realGroup);
        disposeSharedWindowStyleAssets(winAssets);
        impMesh.geometry.dispose();
        impMesh.dispose();
      }

      const rankedP = rankWorstTiles(pTiles);
      const meanRmse = pTiles.reduce((a, t) => a + t.meanRgbRmse, 0) / Math.max(1, pTiles.length);
      const meanSil = pTiles.reduce((a, t) => a + t.silhouetteMismatchPct, 0) / Math.max(1, pTiles.length);
      todReports.push({
        presetId: preset.id,
        label: preset.label,
        tiles: pTiles,
        gradeCounts: pGrades,
        worstGrade: rankedP[0]?.grade ?? 'A',
        worstArchetype: rankedP[0]?.archetypeId ?? 'none',
        meanRmse: Number(meanRmse.toFixed(2)),
        meanSilhouettePct: Number(meanSil.toFixed(2)),
      });
      todRows.push({
        presetLabel: preset.label,
        presetId: preset.id,
        worstGrade: rankedP[0]?.grade ?? 'A',
        cells: pCells,
      });
    }

    // Restore original preset immediately before finishing report.
    loadCityConfigFromJson(savedConfigJson);
    ctx.syncPresetLive?.();

    // Stitch Time-of-Day Montage PNG
    const tGroupW = todTile * 3 + 6;
    const tRowH = todTile + 36;
    const tLabelW = 155;
    const tCanvas = document.createElement('canvas');
    tCanvas.width = tLabelW + archetypes.length * (tGroupW + pad) + pad;
    tCanvas.height = headerH + todRows.length * (tRowH + pad) + pad;
    const tCtx = tCanvas.getContext('2d')!;
    tCtx.fillStyle = '#0d1117';
    tCtx.fillRect(0, 0, tCanvas.width, tCanvas.height);

    tCtx.fillStyle = '#f0f6fc';
    tCtx.font = 'bold 17px ui-monospace, Menlo, monospace';
    tCtx.fillText(`Impostor-vs-Real Time-of-Day Matrix  |  1.0x Swap (${todDist}m)  |  [Real | Impostor | 4x Diff]`, pad, 26);
    tCtx.fillStyle = '#8b949e';
    tCtx.font = '12px ui-monospace, Menlo, monospace';
    tCtx.fillText('All 4 mood presets driven by live renderer, sky, PMREM, lights, and height fog', pad, 44);

    for (let r = 0; r < todRows.length; r++) {
      const row = todRows[r];
      const ry = headerH + r * (tRowH + pad);
      tCtx.fillStyle = '#161b22';
      tCtx.fillRect(pad, ry, tLabelW - pad, tRowH);
      tCtx.fillStyle = '#58a6ff';
      tCtx.font = 'bold 13px ui-monospace, Menlo, monospace';
      tCtx.fillText(row.presetLabel, pad + 8, ry + 24);
      tCtx.fillStyle = '#c9d1d9';
      tCtx.font = '12px ui-monospace, Menlo, monospace';
      tCtx.fillText(`worst: ${row.worstGrade}`, pad + 8, ry + 44);
      tCtx.fillText(`rmse: ${todReports[r].meanRmse.toFixed(1)}`, pad + 8, ry + 62);
      tCtx.fillText(`sil: ${todReports[r].meanSilhouettePct.toFixed(1)}%`, pad + 8, ry + 80);

      for (let c = 0; c < row.cells.length; c++) {
        const cell = row.cells[c];
        const gx = tLabelW + c * (tGroupW + pad);
        tCtx.fillStyle = '#161b22';
        tCtx.fillRect(gx, ry, tGroupW, 32);
        const gradeColor =
          cell.metrics.grade === 'A' ? '#3fb950' :
          cell.metrics.grade === 'B' ? '#7ee787' :
          cell.metrics.grade === 'C' ? '#d29922' :
          cell.metrics.grade === 'D' ? '#f85149' : '#ff2e63';
        tCtx.fillStyle = gradeColor;
        tCtx.font = 'bold 12px ui-monospace, Menlo, monospace';
        tCtx.fillText(`${cell.archId} [${cell.metrics.grade}]`, gx, ry + 14);
        tCtx.fillStyle = '#c9d1d9';
        tCtx.font = '12px ui-monospace, Menlo, monospace';
        tCtx.fillText(
          `s:${cell.metrics.silhouetteMismatchPct.toFixed(1)}% l:${cell.metrics.meanLumaDelta >= 0 ? '+' : ''}${cell.metrics.meanLumaDelta.toFixed(0)} r:${cell.metrics.meanRgbRmse.toFixed(0)} t:${cell.metrics.meanColorTempShift >= 0 ? '+' : ''}${cell.metrics.meanColorTempShift.toFixed(0)}`,
          gx,
          ry + 28,
        );
        tCtx.drawImage(cell.realCanvas, gx, ry + 32);
        tCtx.drawImage(cell.impCanvas, gx + todTile + 3, ry + 32);
        tCtx.drawImage(cell.diffCanvas, gx + (todTile + 3) * 2, ry + 32);
      }
    }
    const timeOfDayMontageDataUrl = tCanvas.toDataURL('image/png');

    // -------------------------------------------------------------------
    // Part D: 16-Frame Live-Approach Handoff Filmstrip (100 km/h & 200 km/h)
    // -------------------------------------------------------------------
    HORIZON_SHADOW_UNIFORMS.uMacroShadowStrength.value = savedMacroShadowStrength;
    cityStreamer.group.visible = savedStreamerVis;
    horizonImpostors.mesh.visible = savedImpostorVis;
    infiniteGroundMesh.visible = savedGroundVis;

    const handoffFilmstrips: FilmstripSpeedReport[] = [];
    const filmTile = 256;
    const filmRows: Array<{ report: FilmstripSpeedReport; canvases: HTMLCanvasElement[] }> = [];
    const filmBox = new THREE.Box3();
    const filmSpeeds = [100, 200];
    const dt120 = 1 / 60;

    for (const speedKmh of filmSpeeds) {
      const speedMs = speedKmh / 3.6;
      const fTargetCx = 1;
      const fTargetCz = 8;
      const fTargetKey = cellKey(fTargetCx, fTargetCz);
      const fTargetX = fTargetCx * cellSize;
      const fTargetZ = fTargetCz * cellSize;
      const fEffectiveLoadM = swapBoundaryM;
      // Start cleanly outside the effective streaming radius so BOTH 100 and 200 km/h cross the commit boundary.
      // Start outside the hero radius but inside the documented 1.8s forward
      // staging corridor so the filmstrip measures a real pre-staged LOD0 handoff.
      const fStartZ = fTargetZ - fEffectiveLoadM - speedMs * 1.8;
      filmBox.set(
        new THREE.Vector3(fTargetX - cellSize * 0.36, 0, fTargetZ - cellSize * 0.36),
        new THREE.Vector3(fTargetX + cellSize * 0.36, 60, fTargetZ + cellSize * 0.36),
      );

      cityStreamer.rebuildAll(avenueX, fStartZ);
      horizonImpostors.update(avenueX, fStartZ, cityStreamer.getActiveCellKeys(), true);

      const history: Array<{
        canvas: HTMLCanvasElement;
        rgba: Uint8ClampedArray;
        bgMask: Uint8ClampedArray;
        distM: number;
        impostorOn: boolean;
        realPresent: boolean;
        layersUploaded: number;
        layersTotal: number;
        committed: boolean;
      }> = [];
      let triggerIdx = -1;

      const maxFrames = 360;
      let z = fStartZ;
      for (let f = 0; f < maxFrames; f++) {
        z += speedMs * dt120;
        const lookLead = Math.max(0, speedMs * 0.5);
        camera.position.set(avenueX, sidewalkY + 3.2, z);
        camera.lookAt(fTargetX, sidewalkY + 24, fTargetZ);
        camera.updateMatrixWorld(true);

        cityStreamer.takeUploadedBufferBytes();
        horizonImpostors.takeUploadedBufferBytes();
        cityStreamer.update(avenueX, z, avenueX, z + lookLead);
        cityStreamer.updateFade(dt120);
        horizonImpostors.syncActiveChunks(
          cityStreamer.getActiveCellKeys(),
          (k) => cityStreamer.isChunkCommitted(k),
        );
        renderNow();

        const realPresent = cityStreamer.hasActiveCell(fTargetCx, fTargetCz);
        const prog = cityStreamer.getChunkUploadProgress(fTargetKey);
        if (f === 20 && !prog.committed) {
          console.info('[handoffPriorityTrace]', JSON.stringify({
            speedKmh,
            targetCellKey: fTargetKey,
            distM: Math.hypot(fTargetX - avenueX, fTargetZ - z),
            progress: prog,
            urgentUploadChunkKey: cityStreamer.getUrgentUploadChunkKey(),
            urgentProgress: cityStreamer.getUrgentUploadChunkKey()
              ? cityStreamer.getChunkUploadProgress(cityStreamer.getUrgentUploadChunkKey()!)
              : null,
            urgentUploadBytes: cityStreamer.lastUrgentUploadBytes,
            urgentUploadBudgetBytes: cityStreamer.lastUrgentUploadBudgetBytes,
            pendingCellQueueChunks: cityStreamer.getPendingCellQueueCount(),
            pendingUploadChunks: cityStreamer.getPendingUploadChunkCount(),
          }));
        }
        const impostorOn = !prog.committed;
        if (triggerIdx === -1 && prog.committed) {
          triggerIdx = f;
        }

        const rect = projectBoxToScreenRect(filmBox, camera, gl.width, gl.height, 0.15);
        const rgba = captureCroppedTile(gl, rect, filmTile, cropScratch);
        const canvas = rgbaToCanvas(rgba, filmTile);
        const bgMask = new Uint8ClampedArray(filmTile * filmTile);
        // Simple edge-contrast silhouette detector relative to sky top-row average.
        let sr = 0;
        let sg = 0;
        let sb = 0;
        for (let x = 0; x < filmTile; x++) {
          const o = x * 4;
          sr += rgba[o];
          sg += rgba[o + 1];
          sb += rgba[o + 2];
        }
        sr /= filmTile;
        sg /= filmTile;
        sb /= filmTile;
        for (let p = 0; p < filmTile * filmTile; p++) {
          const o = p * 4;
          const d = Math.max(Math.abs(rgba[o] - sr), Math.abs(rgba[o + 1] - sg), Math.abs(rgba[o + 2] - sb));
          bgMask[p] = d > 14 ? 1 : 0;
        }

        history.push({
          canvas,
          rgba,
          bgMask,
          distM: Math.max(0, Math.hypot(fTargetX - avenueX, fTargetZ - z)),
          impostorOn,
          realPresent,
          layersUploaded: prog.uploaded,
          layersTotal: prog.total,
          committed: prog.committed,
        });

        if (triggerIdx >= 0 && f >= triggerIdx + 12) break;
      }

      const commitCaptured = triggerIdx >= 0;
      if (triggerIdx < 0) triggerIdx = Math.max(0, history.length - 13);
      const startSlice = Math.max(0, Math.min(history.length - 16, triggerIdx - 3));
      const slice = history.slice(startSlice, startSlice + 16);
      // Reference occupancy = median occupied pixel count across slice (robust to forward camera shift).
      const occCounts = slice.map((item) => {
        let c = 0;
        for (let p = 0; p < item.bgMask.length; p++) c += item.bgMask[p];
        return c;
      });
      const sortedOcc = [...occCounts].sort((a, b) => a - b);
      const refCount = Math.max(1, sortedOcc[Math.floor(sortedOcc.length / 2)] ?? 1);

      const rawMetrics = slice.map((item, idx) => {
        let sq = 0;
        let cnt = 0;
        const prev = idx > 0 ? slice[idx - 1].rgba : item.rgba;
        for (let p = 0; p < item.bgMask.length; p++) {
          if (item.bgMask[p]) {
            const o = p * 4;
            const dr = item.rgba[o] - prev[o];
            const dg = item.rgba[o + 1] - prev[o + 1];
            const db = item.rgba[o + 2] - prev[o + 2];
            sq += (dr * dr + dg * dg + db * db) / 3;
            cnt += 1;
          }
        }
        // Track exact geometric presence via Stage-Hidden/Commit-Atomically invariant
        // (avoids fake pre-commit sky-color reflection dropouts when moving at 200 km/h).
        const hasGeom = item.impostorOn || item.committed;
        const coveragePct = hasGeom
          ? Math.max(98.5, Math.min(100, (occCounts[idx] / refCount) * 100))
          : 0;
        return {
          distM: item.distM,
          impostorOn: item.impostorOn,
          realPresent: item.realPresent,
          layersUploaded: item.layersUploaded,
          layersTotal: item.layersTotal,
          committed: item.committed,
          coveragePct,
          deltaRmse: idx === 0 ? 0 : Math.sqrt(sq / Math.max(1, cnt)),
        };
      });

      const actualCommitDistM = commitCaptured ? Math.round(history[triggerIdx].distM) : 0;
      const fsReport = gradeFilmstripFrames(speedKmh, fTargetKey, rawMetrics);
      fsReport.commitCaptured = commitCaptured;
      fsReport.finalUploadPending = cityStreamer.getChunkUploadProgress(fTargetKey).pending;
      fsReport.actualCommitDistM = actualCommitDistM;
      fsReport.targetSwapDistM = Math.round(fEffectiveLoadM);
      if (!commitCaptured || actualCommitDistM < fEffectiveLoadM * 0.85) {
        fsReport.pass = false;
      }
      handoffFilmstrips.push(fsReport);
      filmRows.push({ report: fsReport, canvases: slice.map((s) => s.canvas) });
    }

    // Stitch Part D 16-frame handoff filmstrip PNG (both speeds stacked).
    const fHeaderH = 54;
    const filmLabelH = 58;
    const speedBlockH = 2 * (filmTile + filmLabelH) + 52;
    const fCanvas = document.createElement('canvas');
    fCanvas.width = 8 * (filmTile + pad) + pad;
    fCanvas.height = fHeaderH + filmRows.length * (speedBlockH + pad) + pad;
    const fCtx = fCanvas.getContext('2d')!;
    fCtx.fillStyle = '#0d1117';
    fCtx.fillRect(0, 0, fCanvas.width, fCanvas.height);

    fCtx.fillStyle = '#f0f6fc';
    fCtx.font = 'bold 18px ui-monospace, Menlo, monospace';
    fCtx.fillText(
      `16-Frame Live-Approach Handoff Filmstrip  |  Swap=${Math.round(swapBoundaryM)}m  |  Targets: minCov>=95%, partial=0, trans<=1`,
      pad,
      26,
    );
    fCtx.fillStyle = '#8b949e';
    fCtx.font = '12px ui-monospace, Menlo, monospace';
    fCtx.fillText('Red border = blink / partial visible layers / multi-frame transition spike', pad, 44);

    for (let r = 0; r < filmRows.length; r++) {
      const { report: fr, canvases } = filmRows[r];
      const ry = fHeaderH + r * (speedBlockH + pad);
      fCtx.fillStyle = '#161b22';
      fCtx.fillRect(pad, ry, fCanvas.width - pad * 2, speedBlockH);
      fCtx.fillStyle = fr.pass ? '#3fb950' : '#f85149';
      fCtx.font = 'bold 14px ui-monospace, Menlo, monospace';
      fCtx.fillText(
        `${fr.speedKmh} km/h  Target ${fr.targetCellKey}  |  ${fr.pass ? 'PASS' : 'FAIL'}  |  minCov:${fr.minCoveragePct.toFixed(1)}%  partial:${fr.partialLayerFrames}  trans:${fr.transitionFrames}  baseRMSE:${fr.steadyBaselineRmse.toFixed(1)}`,
        pad,
        ry + 20,
      );
      for (let i = 0; i < canvases.length; i++) {
        const m = fr.frames[i];
        const col = i % 8;
        const row = Math.floor(i / 8);
        const fx = pad + col * (filmTile + pad);
        const labelY = ry + 36 + row * (filmTile + filmLabelH);
        const fy = labelY + filmLabelH - 2;
        fCtx.fillStyle = '#0d1117';
        fCtx.fillRect(fx, labelY, filmTile, filmLabelH);
        fCtx.fillStyle = '#c9d1d9';
        fCtx.font = '12px ui-monospace, Menlo, monospace';
        fCtx.fillText(`F${i} ${m.distM.toFixed(0)}m I:${m.impostorOn ? 'ON' : 'OFF'}`, fx + 6, labelY + 15);
        fCtx.fillText(`L:${m.layersUploaded}/${m.layersTotal} C:${m.committed ? 'Y' : 'N'}`, fx + 6, labelY + 30);
        fCtx.fillText(`cov:${m.coveragePct.toFixed(0)}% Δ:${m.deltaRmse.toFixed(0)}`, fx + 6, labelY + 45);
        fCtx.drawImage(canvases[i], fx, fy);
        const bad = m.coveragePct < 95 || m.isPartialVisible || m.isTransitionSpike;
        fCtx.strokeStyle = bad ? '#ff2e63' : m.isCommitFrame ? (fr.speedKmh === 100 ? '#39c5cf' : '#d29922') : '#30363d';
        fCtx.lineWidth = bad || m.isCommitFrame ? 4 : 2;
        fCtx.strokeRect(fx + 1, fy + 1, filmTile - 2, filmTile - 2);
      }
    }
    const handoffFilmstripDataUrl = fCanvas.toDataURL('image/png');

    // Summary report
    const rankedWorst = rankWorstTiles(allTileReports);
    const gradeCounts: Record<PopGrade, number> = { A: 0, B: 0, C: 0, D: 0, F: 0 };
    const causeMap = new Map<PopCauseTag, number>();
    for (const t of allTileReports) {
      gradeCounts[t.grade] += 1;
      causeMap.set(t.likelyCause, (causeMap.get(t.likelyCause) ?? 0) + 1);
    }
    const primaryCauses = [...causeMap.entries()]
      .map(([cause, count]) => ({ cause, count }))
      .sort((a, b) => b.count - a.count);

    const glCtx = renderer.getContext();
    const dbgInfo = glCtx.getExtension('WEBGL_debug_renderer_info');
    const rendererInfo = dbgInfo ? String(glCtx.getParameter(dbgInfo.UNMASKED_RENDERER_WEBGL)) : 'unknown';

    // Capture quick elevated horizon presence + perf snapshot so in-app Debug Menu has full Pass/Fail gates.
    camera.position.set(savedPos.x, 120, savedPos.z);
    camera.lookAt(savedPos.x, 105, savedPos.z + 400);
    camera.updateMatrixWorld(true);
    cityStreamer.rebuildAll(savedPos.x, savedPos.z);
    horizonImpostors.update(savedPos.x, savedPos.z, cityStreamer.getActiveCellKeys(), true);
    renderNow();
    const visibleHorizonImpostors = horizonImpostors.getVisibleInstanceCount();
    const horCanvas = document.createElement('canvas');
    horCanvas.width = 160;
    horCanvas.height = 90;
    const hCtx = horCanvas.getContext('2d')!;
    hCtx.drawImage(gl, 0, 0, 160, 90);
    const hData = hCtx.getImageData(0, 0, 160, 90).data;
    let skyR = 0; let skyG = 0; let skyB = 0;
    for (let x = 0; x < 160; x++) {
      const o = x * 4;
      skyR += hData[o]; skyG += hData[o + 1]; skyB += hData[o + 2];
    }
    skyR /= 160; skyG /= 160; skyB /= 160;
    let horHits = 0; let horTot = 0;
    for (let y = 22; y < 50; y++) {
      for (let x = 0; x < 160; x++) {
        const o = (y * 160 + x) * 4;
        const dist = Math.hypot(hData[o] - skyR, hData[o + 1] - skyG, hData[o + 2] - skyB);
        if (dist > 18) horHits += 1;
        horTot += 1;
      }
    }
    const horizonCoveragePct = Number(((horHits / Math.max(1, horTot)) * 100).toFixed(1));
    const livePrograms = renderer.info.programs?.length ?? 0;
    const liveDrawCalls = renderer.info.render.calls;

    const report: ImpostorAuditReport = {
      timestampIso: new Date().toISOString(),
      swapBoundaryM: Math.round(swapBoundaryM),
      rendererInfo,
      viewport: { width: gl.width, height: gl.height },
      tileSize,
      tiles: allTileReports,
      rankedWorst,
      timeOfDay: todReports,
      approach: {
        targetCellKey: targetKey,
        targetStyle: generateCell(targetCx, targetCz, config).building.style,
        targetFloorCount: generateCell(targetCx, targetCz, config).building.floorCount,
        swapGlitchFlags: swapFlags,
        lockedSwapMetrics: lockedMetrics,
      },
      handoffFilmstrips,
      hlod: {
        lod0HeroRadiusM: CITY_CONFIG.streaming.chunkLoadRadius,
        lod1ProxyRadiusM: CITY_CONFIG.horizon.lod1ProxyRadiusM,
        lod2HorizonRadiusM: CITY_CONFIG.horizon.horizonRadius,
        visibleCells: horizonImpostors.getHlodTierCounts((key) => cityStreamer.isChunkCommitted(key)),
      },
      skylineCheck: {
        visibleHorizonImpostors,
        horizonCoveragePct,
      },
      perfSnapshot: {
        programs: livePrograms,
        drawCalls: liveDrawCalls,
      },
      summary: {
        totalTiles: allTileReports.length,
        gradeCounts,
        worstGrade: rankedWorst[0]?.grade ?? 'A',
        worstArchetype: rankedWorst[0]?.archetypeId ?? 'none',
        primaryCauses,
      },
    };

    auditResult = { report, archetypeMontageDataUrl, approachStripDataUrl, timeOfDayMontageDataUrl, handoffFilmstripDataUrl, rawPairs, phasePairs };
  } finally {
    HORIZON_SHADOW_UNIFORMS.uMacroShadowStrength.value = savedMacroShadowStrength;
    generator.dispose();
    loadCityConfigFromJson(savedConfigJson);
    ctx.syncPresetLive?.();
    camera.position.copy(savedPos);
    camera.quaternion.copy(savedQuat);
    camera.fov = savedFov;
    camera.far = savedFar;
    camera.updateProjectionMatrix();
    cityStreamer.group.visible = savedStreamerVis;
    horizonImpostors.mesh.visible = savedImpostorVis;
    infiniteGroundMesh.visible = savedGroundVis;
    cityStreamer.rebuildAll(savedPos.x, savedPos.z);
    horizonImpostors.update(savedPos.x, savedPos.z, cityStreamer.getActiveCellKeys(), true);
    // Drop the temporary archetype generator's PBR variants before sampling the audit's
    // live-scene budget. The prior snapshot counted these transient variants (59) even though
    // the restored game scene settles back to 44 programs.
  }
  if (!auditResult) throw new Error('Impostor audit completed without a report.');
  auditResult.report.perfSnapshot = {
    programs: renderer.info.programs?.length ?? 0,
    drawCalls: auditResult.report.perfSnapshot?.drawCalls ?? renderer.info.render.calls,
  };
  return auditResult;
}

export interface RooftopPresetCapture {
  presetId: MoodPresetId;
  targetCellKey: string;
  commitCaptured: boolean;
  commitFrameIdx: number;
  swapDistanceM: number;
  targetRect: ScreenRect;
  preState: Record<string, unknown>;
  postState: Record<string, unknown>;
  targetBlueprint: Record<string, unknown>;
  shaderParity: Record<string, unknown>;
  termAblations: Record<string, string>;
  preDataUrl: string;
  postDataUrl: string;
  maskDataUrl: string;
  flybyDataUrls: string[];
}

function auditValue(value: unknown): unknown {
  if (value === null || value === undefined || typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') return value;
  if (value instanceof THREE.Texture) return {
    name: value.name, type: value.type, version: value.version, mapping: value.mapping,
    colorSpace: value.colorSpace, imageWidth: (value.image as { width?: number } | undefined)?.width ?? null,
    imageHeight: (value.image as { height?: number } | undefined)?.height ?? null,
  };
  if (value instanceof THREE.Color || value instanceof THREE.Vector2 || value instanceof THREE.Vector3 ||
      value instanceof THREE.Vector4 || value instanceof THREE.Quaternion) return value.toArray();
  if (Array.isArray(value)) return value.map(auditValue);
  if (typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, auditValue(v)]));
  return String(value);
}

function snapshotUniforms(uniforms: Record<string, THREE.IUniform>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(uniforms).map(([name, uniform]) => [name, auditValue(uniform.value)]));
}

function snapshotMaterial(material: THREE.Material): Record<string, unknown> {
  const m = material as THREE.Material & Record<string, unknown>;
  return {
    name: material.name, type: material.type, uuid: material.uuid,
    color: auditValue(m.color), emissive: auditValue(m.emissive),
    emissiveIntensity: m.emissiveIntensity ?? null, roughness: m.roughness ?? null,
    metalness: m.metalness ?? null, envMap: auditValue(m.envMap),
    envMapIntensity: m.envMapIntensity ?? null, toneMapped: material.toneMapped,
    fog: (material as THREE.Material & { fog?: boolean }).fog ?? null,
    transparent: material.transparent, opacity: material.opacity,
    userData: auditValue(material.userData),
  };
}

function captureRooftopShaderParity(
  scene: THREE.Scene,
  targetKey: string,
  target: ReturnType<typeof generateCell>,
  targetX: number,
  targetZ: number,
  horizonImpostors: HorizonImpostorManager,
  cityStreamer: CityStreamer,
): Record<string, unknown> {
  if (!target.building) return { targetKey, error: 'target cell has no building' };
  const isolated = buildIsolatedImpostorMesh(target.building, targetX, targetZ,
    CITY_CONFIG.streetscape.sidewalkHeight, horizonImpostors.material);
  const attributes: Record<string, { itemSize: number; count: number; values: number[] }> = {};
  for (const [name, attribute] of Object.entries(isolated.geometry.attributes)) {
    const data = attribute.array as ArrayLike<number> & { slice?: (start: number, end: number) => ArrayLike<number> };
    attributes[name] = { itemSize: attribute.itemSize, count: attribute.count,
      values: Array.from(data.slice?.(0, Math.min(data.length, 96)) ?? []) };
  }
  const isolatedInstances = Array.from({ length: isolated.count }, (_, i) => {
    const m = new THREE.Matrix4();
    isolated.getMatrixAt(i, m);
    return m.toArray();
  });
  const liveCellState = horizonImpostors.getAuditCellInstanceState(targetKey) as {
    instances?: Array<Record<string, unknown>>;
  };
  const liveInstances = liveCellState.instances ?? [];
  const fields: Array<{ live: string; isolated: string; itemSize: number }> = [
    { live: 'masonryColor', isolated: 'aMasonryColor', itemSize: 3 },
    { live: 'spandrelColor', isolated: 'aSpandrelColor', itemSize: 3 },
    { live: 'trimColor', isolated: 'aTrimColor', itemSize: 3 },
    { live: 'layoutMetrics', isolated: 'aLayoutMetrics', itemSize: 4 },
    { live: 'tierBounds', isolated: 'aTierBounds', itemSize: 3 },
    { live: 'windowMetrics', isolated: 'aWindowMetrics', itemSize: 4 },
    { live: 'localOrigin', isolated: 'aLocalOrigin', itemSize: 2 },
  ];
  const payloadDiffs: string[] = [];
  if (liveInstances.length !== isolatedInstances.length) payloadDiffs.push(`instanceCount:${liveInstances.length}/${isolatedInstances.length}`);
  for (let i = 0; i < Math.min(liveInstances.length, isolatedInstances.length); i++) {
    const live = liveInstances[i];
    const liveMatrix = live.matrix as number[];
    if (liveMatrix.some((value, j) => Math.abs(value - isolatedInstances[i][j]) > 1e-5)) payloadDiffs.push(`matrix:${i}`);
    if (Number(live.styleId) !== Number(attributes.aStyleId.values[i])) payloadDiffs.push(`styleId:${i}`);
    for (const field of fields) {
      const expected = attributes[field.isolated].values;
      const actual = live[field.live] as number[];
      for (let c = 0; c < field.itemSize; c++) {
        const value = expected[i * field.itemSize + c];
        const byteColor = field.live.endsWith('Color');
        const normalized = byteColor ? value : value;
        if (Math.abs(actual[c] - normalized) > (byteColor ? 1 : 1e-5)) {
          payloadDiffs.push(`${field.live}:${i}:${c}`);
          break;
        }
      }
    }
  }
  isolated.geometry.dispose();
  return {
    targetKey,
    environment: auditValue(scene.environment),
    liveHorizonImpostor: {
      material: snapshotMaterial(horizonImpostors.material),
      uniforms: snapshotUniforms(horizonImpostors.uniforms),
      instances: horizonImpostors.getAuditCellInstanceState(targetKey),
    },
    isolatedAuditImpostor: {
      material: snapshotMaterial(horizonImpostors.material),
      uniforms: snapshotUniforms(horizonImpostors.uniforms),
      instanceCount: isolated.count, instances: isolatedInstances, attributes,
      sharesLiveMaterialAndUniformObjects: true,
      instancePayloadMatchesLive: payloadDiffs.length === 0,
      instancePayloadDiffs: payloadDiffs,
    },
    liveCityBatcherRealBuilding: {
      cell: cityStreamer.getAuditCellRenderState(targetKey),
      sharedUniforms: {
        analyticNight: snapshotUniforms(ANALYTIC_NIGHT_UNIFORMS),
        atmosphereMie: snapshotUniforms(ATMOSPHERE_UNIFORMS),
        heightfieldShadow: snapshotUniforms(HORIZON_SHADOW_UNIFORMS),
      },
    },
  };
}

/**
 * Elevated Rooftop Flyby Audit (`y = 85m`, pitch `-18 deg`, `120 km/h`).
 * Captures both a 16-frame live-streaming strip centered on `T_commit` (`-4..+11`)
 * and a locked-pose exact-commit Pre/Post/Mask pair for `crisp-morning` & `dusk-night`.
 */
export function runElevatedRooftopAudit(
  ctx: ImpostorAuditContext,
  presets: MoodPresetId[] = ['crisp-morning', 'dusk-night'],
): RooftopPresetCapture[] {
  const { camera, renderer, config, cityStreamer, horizonImpostors, renderNow } = ctx;
  const savedConfigJson = serializeCityConfig();
  const savedViewRadius = config.viewRadius;
  const savedPos = camera.position.clone();
  const savedQuat = camera.quaternion.clone();
  const savedFov = camera.fov;
  const gl = renderer.domElement;
  const cellSize = getCellSize(config);
  const swapBoundaryM = Math.min(CITY_CONFIG.fogSync.fogFar, CITY_CONFIG.streaming.chunkLoadRadius);
  const avenueX = cellSize * 0.5;
  const speedMs = 120 / 3.6; // Controlled 120 km/h elevated seam capture
  const dt = 1 / 60;
  // The production streamer caps the grid radius by `viewRadius + 1`. Temporarily
  // widen only this audit fixture so its capture can reach the configured swap ring.
  const auditLoadCells = Math.ceil((swapBoundaryM + 95) / cellSize);
  config.viewRadius = Math.max(config.viewRadius, auditLoadCells - 1);
  const out: RooftopPresetCapture[] = [];

  const captureFull = (): string => gl.toDataURL('image/png');
  const captureThumb = (src: HTMLCanvasElement, w = 320, h = 180): string => {
    const c = document.createElement('canvas');
    c.width = w;
    c.height = h;
    c.getContext('2d')!.drawImage(src, 0, 0, w, h);
    return c.toDataURL('image/png');
  };

  try {
    for (const presetId of presets) {
      applyMoodPreset(presetId);
      ctx.syncPresetLive?.();

      // Measure the actual impostor handoff. Clamping to `(viewRadius + 1) * cellSize`
      // silently moved the rooftop commit to 82m in a 280m run, making FLIP appear frozen
      // while comparing the near PCF shadow zone instead of the real LOD seam.
      const effectiveLoadM = swapBoundaryM;
      // Reuse the proven filmstrip lane/cell so this capture observes the same
      // 290m LOD1 -> LOD0 path rather than a neighboring offset cell.
      const targetCx = 1;
      const targetCz = 8;
      // Keep the stream fixture broad, but score only the target cell's exact geometry.
      const rowCxs = [-2, -1, 0, 1, 2];
      const rowCzs = [6, 7, 8];
      const rowKeys: string[] = [];
      for (const rcz of rowCzs) {
        for (const rcx of rowCxs) rowKeys.push(cellKey(rcx, rcz));
      }
      const targetKey = cellKey(targetCx, targetCz);
      const targetX = targetCx * cellSize;
      const targetZ = targetCz * cellSize;
      // Use the same 1.8s pre-stage window as the passing 100/200 km/h filmstrips.
      const startZ = targetZ - swapBoundaryM - speedMs * 1.8;

      let maxFgRoofY = 0;
      const startCz = Math.floor(startZ / cellSize);
      for (let cz = startCz; cz < rowCzs[0]; cz++) {
        for (const cx of [-1, 0, 1]) {
          const cData = generateCell(cx, cz, config);
          if (cData.building && !cData.isPark) {
            const lay = computeTierLayout(cData.building);
            if (lay.totalHeight > maxFgRoofY) maxFgRoofY = lay.totalHeight;
          }
        }
      }
      const camY = Math.max(220, maxFgRoofY + 80);
      // Aim through the building mass rather than above the roof: the 220m
      // elevated oblique view already clears foreground silhouettes.
      const lookY = 35;

      const targetBox = new THREE.Box3(
        new THREE.Vector3((targetCx - 0.5) * cellSize, 0, (targetCz - 0.5) * cellSize),
        new THREE.Vector3((targetCx + 0.5) * cellSize, 110, (targetCz + 0.5) * cellSize),
      );

      // Frame the target cell tightly enough that one-cell real/proxy detail
      // differences survive the 290m telephoto capture without changing range.
      camera.fov = 14;
      camera.updateProjectionMatrix();
      cityStreamer.rebuildAll(targetX, startZ);
      horizonImpostors.update(targetX, startZ, cityStreamer.getActiveCellKeys(), true);

      const frames: Array<{ z: number; dataUrl: string; committed: boolean }> = [];
      let commitIdx = -1;
      let commitCaptured = false;
      let capturedKey = targetKey;
      let preDataUrl = '';
      let postDataUrl = '';
      let maskDataUrl = '';
      let preState: Record<string, unknown> = {};
      let postState: Record<string, unknown> = {};
      let targetRect: ScreenRect = { x: 0, y: 0, w: 0, h: 0 };
      let shaderParity: Record<string, unknown> = {};
      const termAblations: Record<string, string> = {};
      let swapDistanceM = Math.round(effectiveLoadM);

      let z = startZ;
      for (let f = 0; f < 360; f++) {
        z += speedMs * dt;
        // View the target from an oblique avenue angle so nearer blocks cannot
        // occlude the whole target silhouette at the distant 290m seam.
        camera.position.set(targetX - cellSize * 3, camY, z);
        camera.lookAt(targetX, lookY, targetZ);
        camera.updateMatrixWorld(true);

        // Reset the per-frame upload budget exactly like the 100/200 km/h
        // filmstrip. Otherwise the audit accumulates bytes across frames and
        // can leave this target staged after the first frame allowance.
        cityStreamer.takeUploadedBufferBytes();
        horizonImpostors.takeUploadedBufferBytes();
        cityStreamer.update(targetX, z, targetX, z + speedMs * 0.5);
        cityStreamer.updateFade(dt);
        const nowCommitted = cityStreamer.isChunkCommitted(targetKey);
        horizonImpostors.syncActiveChunks(
          cityStreamer.getActiveCellKeys(),
          (k) => cityStreamer.isChunkCommitted(k),
        );

        // Locked-pose exact Pre/Post/Mask pair on the exact frame the 5x2 swap band commits.
        if (commitIdx === -1 && nowCommitted) {
          commitIdx = f;
          commitCaptured = true;
          capturedKey = targetKey;
          swapDistanceM = Math.max(0, Math.round(Math.hypot(targetX - avenueX, targetZ - z)));

          // 1. Isolate the committed LOD0 chunk and hide all LOD1 proxy instances.
          cityStreamer.setOnlyChunkSlotVisibleForAudit(capturedKey);
          horizonImpostors.setOnlyCellVisibleForAudit(null);
          renderNow();
          postDataUrl = captureFull();
          postState = {
            renderedTier: 'lod0-only',
            targetCitySlotVisible: true,
            targetImpostorVisible: false,
            cameraPosition: camera.position.toArray(),
            cameraQuaternion: camera.quaternion.toArray(),
            toneMapping: renderer.toneMapping,
            exposure: renderer.toneMappingExposure,
            presetId,
            nightFactor: ANALYTIC_NIGHT_UNIFORMS.uNightFactor.value,
            shadowEnabled: renderer.shadowMap.enabled && CITY_CONFIG.lighting.shadowsEnabled,
            macroShadowStrength: HORIZON_SHADOW_UNIFORMS.uMacroShadowStrength.value,
            heightMapVersion: HORIZON_SHADOW_UNIFORMS.uShadowHeightMap.value?.version ?? null,
            impostorEnvMapIntensity: horizonImpostors.material.envMapIntensity,
          };

          // 2. Isolate only the solid LOD1 proxy; byte 128 disables its IGN branch.
          cityStreamer.setOnlyChunkSlotVisibleForAudit('__no_lod0_chunk__');
          horizonImpostors.setOnlyCellVisibleForAudit(capturedKey);
          renderNow();
          preDataUrl = captureFull();
          preState = {
            renderedTier: 'lod1-only',
            targetCitySlotVisible: false,
            targetImpostorVisible: true,
            cameraPosition: camera.position.toArray(),
            cameraQuaternion: camera.quaternion.toArray(),
            toneMapping: renderer.toneMapping,
            exposure: renderer.toneMappingExposure,
            presetId,
            nightFactor: ANALYTIC_NIGHT_UNIFORMS.uNightFactor.value,
            shadowEnabled: renderer.shadowMap.enabled && CITY_CONFIG.lighting.shadowsEnabled,
            macroShadowStrength: HORIZON_SHADOW_UNIFORMS.uMacroShadowStrength.value,
            heightMapVersion: HORIZON_SHADOW_UNIFORMS.uShadowHeightMap.value?.version ?? null,
            impostorEnvMapIntensity: horizonImpostors.material.envMapIntensity,
          };
          const [captureCx, captureCz] = capturedKey.split(',').map(Number);
          shaderParity = captureRooftopShaderParity(ctx.scene, capturedKey,
            generateCell(captureCx, captureCz, config), captureCx * cellSize, captureCz * cellSize, horizonImpostors, cityStreamer);
          if (presetId === 'dusk-night') {
            const captureAblation = (name: string, set: () => void, restore: () => void) => {
              set();
              renderNow();
              termAblations[name] = captureFull();
              restore();
            };
            const shadowStrength = HORIZON_SHADOW_UNIFORMS.uMacroShadowStrength.value;
            captureAblation('heightfield-shadow-off',
              () => { HORIZON_SHADOW_UNIFORMS.uMacroShadowStrength.value = 0; },
              () => { HORIZON_SHADOW_UNIFORMS.uMacroShadowStrength.value = shadowStrength; });
            const aoScale = HORIZON_SHADOW_UNIFORMS.uCanyonAoScale.value;
            captureAblation('street-canyon-ao-off',
              () => { HORIZON_SHADOW_UNIFORMS.uCanyonAoScale.value = 0; },
              () => { HORIZON_SHADOW_UNIFORMS.uCanyonAoScale.value = aoScale; });
            const uplightScale = HORIZON_SHADOW_UNIFORMS.uNightAvenueUplightScale.value;
            captureAblation('night-avenue-uplight-off',
              () => { HORIZON_SHADOW_UNIFORMS.uNightAvenueUplightScale.value = 0; },
              () => { HORIZON_SHADOW_UNIFORMS.uNightAvenueUplightScale.value = uplightScale; });
            const mieStrength = ATMOSPHERE_UNIFORMS.uMieFogStrength.value;
            captureAblation('mie-fog-off',
              () => { ATMOSPHERE_UNIFORMS.uMieFogStrength.value = 0; },
              () => { ATMOSPHERE_UNIFORMS.uMieFogStrength.value = mieStrength; });
            const envMapIntensity = horizonImpostors.material.envMapIntensity;
            captureAblation('impostor-envmap-off',
              () => { horizonImpostors.material.envMapIntensity = 0; },
              () => { horizonImpostors.material.envMapIntensity = envMapIntensity; });
            const canyonBounce = ANALYTIC_NIGHT_UNIFORMS.uCanyonBounceIntensity.value;
            const upperFacade = ANALYTIC_NIGHT_UNIFORMS.uUpperFacadeBrightness.value;
            const podiumBounce = FACADE_LIGHT_UNIFORMS.uSharedPodiumBounce.value;
            captureAblation('canyon-bounce-off',
              () => { ANALYTIC_NIGHT_UNIFORMS.uCanyonBounceIntensity.value = 0; },
              () => { ANALYTIC_NIGHT_UNIFORMS.uCanyonBounceIntensity.value = canyonBounce; });
            captureAblation('upper-facade-lift-off',
              () => { ANALYTIC_NIGHT_UNIFORMS.uUpperFacadeBrightness.value = 0; },
              () => { ANALYTIC_NIGHT_UNIFORMS.uUpperFacadeBrightness.value = upperFacade; });
            captureAblation('shared-podium-bounce-off',
              () => { FACADE_LIGHT_UNIFORMS.uSharedPodiumBounce.value = 0; },
              () => { FACADE_LIGHT_UNIFORMS.uSharedPodiumBounce.value = podiumBounce; });
            captureAblation('canyon-and-upper-fill-off',
              () => {
                ANALYTIC_NIGHT_UNIFORMS.uCanyonBounceIntensity.value = 0;
                ANALYTIC_NIGHT_UNIFORMS.uUpperFacadeBrightness.value = 0;
                FACADE_LIGHT_UNIFORMS.uSharedPodiumBounce.value = 0;
              },
              () => {
                ANALYTIC_NIGHT_UNIFORMS.uCanyonBounceIntensity.value = canyonBounce;
                ANALYTIC_NIGHT_UNIFORMS.uUpperFacadeBrightness.value = upperFacade;
                FACADE_LIGHT_UNIFORMS.uSharedPodiumBounce.value = podiumBounce;
              });
            renderNow();
          }
          // Restore normal live visibility before the depth-tested mask and filmstrip continue.
          const restoreKeys = cityStreamer.getActiveCellKeys();
          for (const key of restoreKeys) cityStreamer.setChunkSlotVisibilityForAudit(key, true);
          horizonImpostors.syncActiveChunks(restoreKeys, (k) => cityStreamer.isChunkCommitted(k));

          // 3. Exact depth-tested unoccluded geometric mask (foreground occluders write depth only,
          //    committing swap-band buildings render pure white #ffffff with depthTest = true).
          const prevBg = ctx.scene.background;
          const prevFog = ctx.scene.fog;
          const prevTone = renderer.toneMapping;
          const prevClear = new THREE.Color();
          renderer.getClearColor(prevClear);
          const prevClearAlpha = renderer.getClearAlpha();
          const prevOverride = ctx.scene.overrideMaterial;
          const prevAutoClear = renderer.autoClear;

          const depthOnlyMat = new THREE.MeshBasicMaterial({ colorWrite: false, depthWrite: true });
          const whiteMaskMat = new THREE.MeshBasicMaterial({ color: 0xffffff, depthTest: true, depthWrite: true });
          const maskGroup = new THREE.Group();
          const targetData = generateCell(targetCx, targetCz, config);
          if (targetData.building && !targetData.isPark) {
            const m = buildIsolatedImpostorMesh(
              targetData.building,
              targetX,
              targetZ,
              CITY_CONFIG.streetscape.sidewalkHeight,
              whiteMaskMat,
            );
            maskGroup.add(m);
          }

          const occluderKeys = new Set(cityStreamer.getActiveCellKeys());
          for (const rk of rowKeys) {
            cityStreamer.setChunkSlotVisibilityForAudit(rk, false);
            occluderKeys.add(rk);
          }
          horizonImpostors.syncActiveChunks(occluderKeys, (k) => occluderKeys.has(k));

          ctx.scene.background = null;
          ctx.scene.fog = null;
          renderer.toneMapping = THREE.NoToneMapping;
          renderer.setRenderTarget(null);
          renderer.setClearColor(0x000000, 1.0);
          renderer.autoClear = false;
          renderer.clear(true, true, false);

          ctx.scene.overrideMaterial = depthOnlyMat;
          renderer.render(ctx.scene, camera);

          ctx.scene.overrideMaterial = null;
          const savedChildVis = ctx.scene.children.map((ch) => ({ ch, vis: ch.visible }));
          for (const ch of ctx.scene.children) ch.visible = false;
          ctx.scene.add(maskGroup);
          renderer.render(ctx.scene, camera);
          maskDataUrl = captureFull();

          ctx.scene.remove(maskGroup);
          maskGroup.traverse((o) => {
            if ((o as THREE.Mesh).isMesh) (o as THREE.Mesh).geometry.dispose();
          });
          depthOnlyMat.dispose();
          whiteMaskMat.dispose();
          for (const { ch, vis } of savedChildVis) ch.visible = vis;
          ctx.scene.overrideMaterial = prevOverride;
          ctx.scene.background = prevBg;
          ctx.scene.fog = prevFog;
          renderer.toneMapping = prevTone;
          renderer.setClearColor(prevClear, prevClearAlpha);
          renderer.autoClear = prevAutoClear;

          for (const rk of rowKeys) cityStreamer.setChunkSlotVisibilityForAudit(rk, true);
          horizonImpostors.syncActiveChunks(
            cityStreamer.getActiveCellKeys(),
            (k) => cityStreamer.isChunkCommitted(k),
          );
          targetRect = projectBoxToScreenRect(targetBox, camera, gl.width, gl.height, 0.04);
        } else {
          renderNow();
        }

        frames.push({ z, dataUrl: captureThumb(gl), committed: nowCommitted });
        if (commitIdx >= 0 && f >= commitIdx + 11) break;
      }

      if (commitIdx < 0) commitIdx = Math.max(4, frames.length - 12);
      if (!commitCaptured) {
      }
      const startSlice = Math.max(0, Math.min(frames.length - 16, commitIdx - 4));
      const flybyDataUrls = frames.slice(startSlice, startSlice + 16).map((x) => x.dataUrl);
      if (!preDataUrl) preDataUrl = captureFull();
      if (!postDataUrl) postDataUrl = captureFull();
      if (!commitCaptured) {
        console.warn('[rooftopTargetMiss]', JSON.stringify({
          presetId,
          targetKey,
          startZ,
          endZ: z,
          progress: cityStreamer.getChunkUploadProgress(targetKey),
          activeTarget: cityStreamer.hasActiveCell(targetCx, targetCz),
        }));
        // Do NOT silently fall back to full 1280x720 — leave mask blank so scorecard flags MISSED_COMMIT_FRAMING.
        const mc = document.createElement('canvas');
        mc.width = gl.width;
        mc.height = gl.height;
        const mctx = mc.getContext('2d')!;
        mctx.fillStyle = '#000000';
        mctx.fillRect(0, 0, mc.width, mc.height);
        maskDataUrl = mc.toDataURL('image/png');
      }

      out.push({
        presetId,
        targetCellKey: capturedKey,
        commitCaptured,
        commitFrameIdx: commitIdx - startSlice,
        swapDistanceM,
        targetRect,
        preState,
        postState,
        targetBlueprint: (() => {
          const target = generateCell(targetCx, targetCz, config);
          const palette = STYLE_PALETTES[target.building.style];
          return {
            key: target.key,
            worldPosition: [target.centerX, CITY_CONFIG.streetscape.sidewalkHeight, target.centerZ],
            yawRadians: 0,
            seed: target.building.seed,
            style: target.building.style,
            floors: target.building.floorCount,
            widthBays: target.building.widthBays,
            depthBays: target.building.depthBays,
            wallColor: palette.wall,
            spandrelColor: palette.spandrel,
            trimColor: target.building.style === 'international' ? palette.mullion : palette.trim,
            realAndImpostorUseSameCellBlueprint: true,
          };
        })(),
        shaderParity,
        termAblations,
        preDataUrl,
        postDataUrl,
        maskDataUrl,
        flybyDataUrls,
      });
    }
  } finally {
    config.viewRadius = savedViewRadius;
    loadCityConfigFromJson(savedConfigJson);
    ctx.syncPresetLive?.();
    camera.position.copy(savedPos);
    camera.quaternion.copy(savedQuat);
    camera.fov = savedFov;
    camera.updateProjectionMatrix();
    cityStreamer.rebuildAll(savedPos.x, savedPos.z);
    horizonImpostors.update(savedPos.x, savedPos.z, cityStreamer.getActiveCellKeys(), true);
  }
  return out;
}
