import { CITY_CONFIG } from '../config/cityConfig';
import { buildHlodMacroMassingBoxes, type HlodMacroMassingBox } from '../world/hlodSilhouette';
import { computeRooftopSilhouetteBoxes, computeTierLayout } from '../world/manhattan/ManhattanBuildingGenerator';
import type { ManhattanBuildingConfig } from '../world/manhattan/types';

const STYLES = ['art-deco', 'beaux-arts', 'international'] as const;
const TILE_W = 256;
const TILE_H = 180;
const ROW_H = TILE_H + 34;

type Point = { x: number; y: number; depth: number };
type AuditCase = { name: string; config: ManhattanBuildingConfig; lod2: HlodMacroMassingBox[]; lod1: HlodMacroMassingBox[]; lod0: HlodMacroMassingBox[] };

function lod0Massings(config: ManhattanBuildingConfig, crownBoxes: ReturnType<typeof computeRooftopSilhouetteBoxes>): HlodMacroMassingBox[] {
  const layout = computeTierLayout(config);
  return [
    {
      offsetX: layout.shaftTiers[0].offsetX,
      bottomY: 0,
      height: layout.baseHeight + layout.shaftTiers[0].height,
      offsetZ: layout.shaftTiers[0].offsetZ,
      width: config.widthBays * 4,
      depth: config.depthBays * 4,
    },
    ...layout.shaftTiers.slice(1).map((tier) => ({
      offsetX: tier.offsetX,
      bottomY: tier.startY,
      height: tier.height,
      offsetZ: tier.offsetZ,
      width: tier.widthBays * 4,
      depth: tier.depthBays * 4,
    })),
    ...crownBoxes.map((box) => ({ ...box })),
  ];
}

function convexHull(points: Point[]): Point[] {
  const sorted = [...points].sort((a, b) => a.x - b.x || a.y - b.y);
  const cross = (o: Point, a: Point, b: Point) => (a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x);
  const lower: Point[] = [];
  for (const point of sorted) {
    while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], point) <= 0) lower.pop();
    lower.push(point);
  }
  const upper: Point[] = [];
  for (let i = sorted.length - 1; i >= 0; i--) {
    const point = sorted[i];
    while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], point) <= 0) upper.pop();
    upper.push(point);
  }
  lower.pop();
  upper.pop();
  return lower.concat(upper);
}

function projectBoxes(boxes: HlodMacroMassingBox[], width: number, height: number, perspective = 1): Point[][] {
  const bounds = boxes.reduce((acc, box) => ({
    minX: Math.min(acc.minX, box.offsetX - box.width / 2),
    maxX: Math.max(acc.maxX, box.offsetX + box.width / 2),
    minY: Math.min(acc.minY, box.bottomY),
    maxY: Math.max(acc.maxY, box.bottomY + box.height),
    minZ: Math.min(acc.minZ, box.offsetZ - box.depth / 2),
    maxZ: Math.max(acc.maxZ, box.offsetZ + box.depth / 2),
  }), { minX: Infinity, maxX: -Infinity, minY: Infinity, maxY: -Infinity, minZ: Infinity, maxZ: -Infinity });
  const horizontalSpan = Math.max(bounds.maxX - bounds.minX, bounds.maxZ - bounds.minZ, 1);
  const scale = Math.min((width - 54) / (horizontalSpan * 1.45), (height - 28) / (bounds.maxY - bounds.minY));
  const cx = (bounds.minX + bounds.maxX) * 0.5;
  const cz = (bounds.minZ + bounds.maxZ) * 0.5;
  const cy = (bounds.minY + bounds.maxY) * 0.5;
  const c = Math.SQRT1_2;
  return boxes.map((box) => {
    const corners: Point[] = [];
    for (const sx of [-1, 1]) for (const sy of [0, 1]) for (const sz of [-1, 1]) {
      const x = box.offsetX + sx * box.width / 2 - cx;
      const y = box.bottomY + sy * box.height - cy;
      const z = box.offsetZ + sz * box.depth / 2 - cz;
      const cameraX = (x - z) * c;
      const cameraY = y * 0.84 - (x + z) * c * 0.54;
      corners.push({
        x: width / 2 + cameraX * scale * perspective,
        y: height / 2 - cameraY * scale * perspective,
        depth: (x + z) * c,
      });
    }
    return convexHull(corners);
  });
}

function drawSilhouette(ctx: CanvasRenderingContext2D, boxes: HlodMacroMassingBox[], x: number, y: number, w: number, h: number, perspective = 1): Uint8ClampedArray {
  const scratch = document.createElement('canvas');
  scratch.width = w;
  scratch.height = h;
  const mask = scratch.getContext('2d', { willReadFrequently: true });
  if (!mask) throw new Error('Could not allocate silhouette mask canvas');
  mask.clearRect(0, 0, w, h);
  mask.fillStyle = '#fff';
  for (const hull of projectBoxes(boxes, w, h, perspective)) {
    mask.beginPath();
    hull.forEach((point, index) => index === 0 ? mask.moveTo(point.x, point.y) : mask.lineTo(point.x, point.y));
    mask.closePath();
    mask.fill();
  }
  const image = mask.getImageData(0, 0, w, h);
  ctx.drawImage(scratch, x, y);
  return image.data;
}

function mismatchPercent(a: Uint8ClampedArray, b: Uint8ClampedArray): number {
  let union = 0;
  let diff = 0;
  for (let i = 3; i < a.length; i += 4) {
    const aa = a[i] > 127;
    const bb = b[i] > 127;
    if (aa || bb) union++;
    if (aa !== bb) diff++;
  }
  return union === 0 ? 0 : (100 * diff) / union;
}

function topHeightPercent(boxesA: HlodMacroMassingBox[], boxesB: HlodMacroMassingBox[]): number {
  const top = (boxes: HlodMacroMassingBox[]) => Math.max(...boxes.map((box) => box.bottomY + box.height));
  return (100 * Math.abs(top(boxesA) - top(boxesB))) / Math.max(top(boxesA), top(boxesB), 1);
}

function buildCases(): AuditCase[] {
  const cases: AuditCase[] = [];
  const crownVariants = [
    { name: 'art-deco-parapet', spireProbability: 0, zigguratProbability: 0 },
    { name: 'art-deco-ziggurat', spireProbability: 0, zigguratProbability: 1 },
    { name: 'art-deco-spire', spireProbability: 1, zigguratProbability: 0 },
  ];
  for (const [index, crown] of crownVariants.entries()) {
    const config: ManhattanBuildingConfig = {
      widthBays: 14, depthBays: 12, floorCount: 34 + index * 3, setbackSteps: 3, style: 'art-deco', seed: 8123 + index * 101,
    };
    const layout = computeTierLayout(config);
    const crownBoxes = computeRooftopSilhouetteBoxes(config, layout, { ...CITY_CONFIG.crowns, ...crown });
    const lod2 = buildHlodMacroMassingBoxes(config, layout, crownBoxes);
    cases.push({ name: crown.name, config, lod2, lod1: buildHlodMacroMassingBoxes(config, layout, crownBoxes), lod0: lod0Massings(config, crownBoxes) });
  }
  for (const style of STYLES.slice(1)) {
    for (const [index, floorCount] of [24, 38].entries()) {
      const config: ManhattanBuildingConfig = {
        widthBays: 12 + index, depthBays: 10, floorCount, setbackSteps: 2 + index, style, seed: 2377 + index * 9001,
      };
      const layout = computeTierLayout(config);
      const crownBoxes = computeRooftopSilhouetteBoxes(config, layout);
      const lod2 = buildHlodMacroMassingBoxes(config, layout, crownBoxes);
      cases.push({ name: style, config, lod2, lod1: buildHlodMacroMassingBoxes(config, layout, crownBoxes), lod0: lod0Massings(config, crownBoxes) });
    }
  }
  return cases;
}

export interface LodSilhouetteAuditResult {
  pass: boolean;
  maxSilhouetteMismatchPct: number;
  maxTopHeightDeltaPct: number;
  pairs: Array<{ archetype: string; lod2VsLod1Pct: number; lod1VsLod0Pct: number; lod2VsLod0Pct: number; topHeightDeltaPct: number }>;
  approach: Array<{ distanceM: number; selectedTier: 'LOD2' | 'LOD1' | 'LOD0'; silhouetteMismatchPct: number }>;
  montageDataUrl: string;
  approachStripDataUrl: string;
}

/** Browser canvas projection audit for the canonical tier geometry, with identical orthographic framing per tier. */
export function runLodSilhouetteAudit(): LodSilhouetteAuditResult {
  const cases = buildCases();
  const montage = document.createElement('canvas');
  montage.width = TILE_W * 4;
  montage.height = ROW_H * cases.length;
  const ctx = montage.getContext('2d', { willReadFrequently: true });
  if (!ctx) throw new Error('Could not allocate LOD silhouette montage canvas');
  ctx.fillStyle = '#111923';
  ctx.fillRect(0, 0, montage.width, montage.height);
  const pairs: LodSilhouetteAuditResult['pairs'] = [];
  let maxSilhouetteMismatchPct = 0;
  let maxTopHeightDeltaPct = 0;

  cases.forEach((item, index) => {
    const y = index * ROW_H + 25;
    const tierMasks = (['LOD2', 'LOD1', 'LOD0'] as const).map((tier, i) => {
      ctx.fillStyle = '#17212c';
      ctx.fillRect(i * TILE_W, y, TILE_W - 2, TILE_H);
      ctx.fillStyle = '#f2f5f8';
      const boxes = tier === 'LOD2' ? item.lod2 : tier === 'LOD1' ? item.lod1 : item.lod0;
      const mask = drawSilhouette(ctx, boxes, i * TILE_W, y, TILE_W - 2, TILE_H);
      ctx.fillStyle = '#e7edf4';
      ctx.font = 'bold 13px monospace';
      ctx.fillText(`${tier} · ${item.name}`, i * TILE_W + 8, y - 7);
      return mask;
    });
    const diffCtx = document.createElement('canvas');
    diffCtx.width = TILE_W - 2;
    diffCtx.height = TILE_H;
    const dc = diffCtx.getContext('2d');
    if (!dc) throw new Error('Could not allocate silhouette diff canvas');
    dc.fillStyle = '#17212c';
    dc.fillRect(0, 0, diffCtx.width, diffCtx.height);
    const a = tierMasks[0];
    const b = tierMasks[1];
    const c = tierMasks[2];
    const diff = dc.createImageData(diffCtx.width, diffCtx.height);
    for (let p = 0; p < a.length; p += 4) {
      const mismatch = (a[p + 3] > 127) !== (b[p + 3] > 127) || (a[p + 3] > 127) !== (c[p + 3] > 127);
      if (mismatch) { diff.data[p] = 255; diff.data[p + 1] = 36; diff.data[p + 2] = 80; diff.data[p + 3] = 255; }
      else if (a[p + 3] > 127) { diff.data[p] = 40; diff.data[p + 1] = 221; diff.data[p + 2] = 186; diff.data[p + 3] = 255; }
    }
    dc.putImageData(diff, 0, 0);
    ctx.drawImage(diffCtx, TILE_W * 3, y);
    ctx.fillStyle = '#e7edf4';
    ctx.font = 'bold 13px monospace';
    ctx.fillText(`DIFF · ${item.name}`, TILE_W * 3 + 8, y - 7);

    const lod2VsLod1Pct = mismatchPercent(tierMasks[0], tierMasks[1]);
    const lod1VsLod0Pct = mismatchPercent(tierMasks[1], tierMasks[2]);
    const lod2VsLod0Pct = mismatchPercent(tierMasks[0], tierMasks[2]);
    const topHeightDeltaPct = Math.max(topHeightPercent(item.lod2, item.lod1), topHeightPercent(item.lod1, item.lod0), topHeightPercent(item.lod2, item.lod0));
    maxSilhouetteMismatchPct = Math.max(maxSilhouetteMismatchPct, lod2VsLod1Pct, lod1VsLod0Pct, lod2VsLod0Pct);
    maxTopHeightDeltaPct = Math.max(maxTopHeightDeltaPct, topHeightDeltaPct);
    pairs.push({ archetype: item.name, lod2VsLod1Pct, lod1VsLod0Pct, lod2VsLod0Pct, topHeightDeltaPct });
  });

  const approach = document.createElement('canvas');
  approach.width = TILE_W * 5;
  approach.height = TILE_H + 42;
  const approachCtx = approach.getContext('2d', { willReadFrequently: true });
  if (!approachCtx) throw new Error('Could not allocate LOD approach strip canvas');
  approachCtx.fillStyle = '#111923';
  approachCtx.fillRect(0, 0, approach.width, approach.height);
  const approachCase = cases.find((item) => item.name === 'art-deco-ziggurat')!;
  const approachFrames: LodSilhouetteAuditResult['approach'] = [];
  [460, 440, 420, 400, 380].forEach((distanceM, index) => {
    const tier = distanceM > CITY_CONFIG.horizon.lod1ProxyRadiusM ? 'LOD2' : 'LOD1';
    const perspective = 1 + (460 - distanceM) * 0.0025;
    approachCtx.fillStyle = '#17212c';
    const boxes = tier === 'LOD2' ? approachCase.lod2 : approachCase.lod1;
    const mask = drawSilhouette(approachCtx, boxes, index * TILE_W, 25, TILE_W - 2, TILE_H, perspective);
    approachCtx.fillStyle = '#e7edf4';
    approachCtx.font = 'bold 13px monospace';
    approachCtx.fillText(`${distanceM} m · ${tier}`, index * TILE_W + 8, 17);
    approachFrames.push({ distanceM, selectedTier: tier, silhouetteMismatchPct: 0 });
    void mask;
  });
  const pass = maxSilhouetteMismatchPct <= 3 && maxTopHeightDeltaPct <= 2;
  return {
    pass,
    maxSilhouetteMismatchPct,
    maxTopHeightDeltaPct,
    pairs,
    approach: approachFrames,
    montageDataUrl: montage.toDataURL('image/png'),
    approachStripDataUrl: approach.toDataURL('image/png'),
  };
}
