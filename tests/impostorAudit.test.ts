import { describe, expect, it } from 'vitest';
import {
  classifyLikelyCause,
  computeTileMetricsAndDiff,
  enumerateBuildingArchetypes,
  gradePopSeverity,
  rankWorstTiles,
  type ArchetypeTileReport,
} from '../src/debug/impostorAudit';

function fillPixels(rgba: Uint8ClampedArray, r: number, g: number, b: number, a = 255): void {
  for (let i = 0; i < rgba.length; i += 4) {
    rgba[i] = r;
    rgba[i + 1] = g;
    rgba[i + 2] = b;
    rgba[i + 3] = a;
  }
}

describe('impostorAudit pixel-diff and grading math', () => {
  it('grades identical real and impostor pixels as A with zero mismatch and zero error', () => {
    const n = 16;
    const bg = new Uint8ClampedArray(n * 4);
    const real = new Uint8ClampedArray(n * 4);
    const imp = new Uint8ClampedArray(n * 4);
    fillPixels(bg, 20, 30, 50);
    fillPixels(real, 120, 120, 120);
    fillPixels(imp, 120, 120, 120);

    const { metrics, diffRgba } = computeTileMetricsAndDiff(real, imp, bg, n);
    expect(metrics.silhouetteMismatchPct).toBe(0);
    expect(metrics.meanRgbRmse).toBe(0);
    expect(metrics.meanLumaDelta).toBe(0);
    expect(metrics.windowContrastDelta).toBe(0);
    expect(metrics.grade).toBe('A');
    expect(metrics.likelyCause).toBe('OK');
    // Zero error on overlapping pixels renders black in heatmap.
    expect(diffRgba[0]).toBe(0);
    expect(diffRgba[1]).toBe(0);
    expect(diffRgba[2]).toBe(0);
  });

  it('highlights silhouette mismatch in magenta and classifies SILHOUETTE_OFFSET', () => {
    const n = 10;
    const bg = new Uint8ClampedArray(n * 4);
    const real = new Uint8ClampedArray(n * 4);
    const imp = new Uint8ClampedArray(n * 4);
    fillPixels(bg, 10, 10, 20);
    fillPixels(real, 150, 150, 150);
    fillPixels(imp, 150, 150, 150);
    // 2 of 10 pixels missing from impostor => 20% silhouette mismatch.
    for (let i = 0; i < 2; i++) {
      imp[i * 4] = 10;
      imp[i * 4 + 1] = 10;
      imp[i * 4 + 2] = 20;
    }

    const { metrics, diffRgba } = computeTileMetricsAndDiff(real, imp, bg, n);
    expect(metrics.silhouetteMismatchPct).toBeCloseTo(20, 1);
    expect(metrics.grade).toBe('F');
    expect(metrics.likelyCause).toBe('SILHOUETTE_OFFSET');
    // Mismatched pixel should be magenta (255, 0, 255).
    expect([diffRgba[0], diffRgba[1], diffRgba[2]]).toEqual([255, 0, 255]);
  });

  it('detects brightness mismatch, color-temp drift, and swap glitch flags', () => {
    expect(gradePopSeverity({ silhouetteMismatchPct: 1, meanRgbRmse: 8, meanLumaDelta: 4 })).toBe('A');
    expect(gradePopSeverity({ silhouetteMismatchPct: 3, meanRgbRmse: 14, meanLumaDelta: 9 })).toBe('B');
    expect(gradePopSeverity({ silhouetteMismatchPct: 7, meanRgbRmse: 25, meanLumaDelta: 15 })).toBe('C');
    expect(gradePopSeverity({ silhouetteMismatchPct: 12, meanRgbRmse: 40, meanLumaDelta: 22 })).toBe('D');
    expect(gradePopSeverity({ silhouetteMismatchPct: 25, meanRgbRmse: 55, meanLumaDelta: 30 })).toBe('F');
    expect(
      gradePopSeverity(
        { silhouetteMismatchPct: 0, meanRgbRmse: 0, meanLumaDelta: 0 },
        { hadEmptyBlinkFrame: true, hadDoubleRenderOverlap: false },
      ),
    ).toBe('F');
    expect(
      classifyLikelyCause(
        { silhouetteMismatchPct: 0, meanRgbRmse: 0, meanLumaDelta: 0, windowContrastDelta: 0, meanColorTempShift: 0, grade: 'F' },
        { hadEmptyBlinkFrame: false, hadDoubleRenderOverlap: true },
      ),
    ).toBe('DOUBLE_RENDER');

    const n = 4;
    const bg = new Uint8ClampedArray(n * 4);
    const real = new Uint8ClampedArray(n * 4);
    const imp = new Uint8ClampedArray(n * 4);
    fillPixels(bg, 10, 10, 20);
    fillPixels(real, 100, 100, 100);
    fillPixels(imp, 140, 140, 140);
    const bright = computeTileMetricsAndDiff(real, imp, bg, n);
    expect(bright.metrics.meanLumaDelta).toBeCloseTo(40, 1);
    expect(bright.metrics.likelyCause).toBe('BRIGHTNESS_MISMATCH');

    fillPixels(imp, 120, 100, 80); // warmer (R-B = +40)
    const warm = computeTileMetricsAndDiff(real, imp, bg, n);
    expect(warm.metrics.meanColorTempShift).toBeCloseTo(40, 1);
    expect(warm.metrics.likelyCause).toBe('COLOR_TEMP_DRIFT');
  });

  it('enumerates all distinct building archetypes and ranks worst tiles first', () => {
    const archetypes = enumerateBuildingArchetypes();
    const ids = archetypes.map((a) => a.id);
    expect(ids).toEqual([
      'art-deco-parapet',
      'art-deco-ziggurat',
      'art-deco-spire',
      'beaux-arts',
      'international',
    ]);

    const fake = (archetypeId: string, grade: ArchetypeTileReport['grade'], rmse: number): ArchetypeTileReport => ({
      archetypeId,
      style: 'art-deco',
      distanceLabel: '1.0x Swap',
      distanceM: 320,
      widthBays: 6,
      depthBays: 6,
      floorCount: 20,
      seed: 1,
      silhouetteMismatchPct: 1,
      meanLumaDelta: 0,
      meanRgbRmse: rmse,
      windowContrastDelta: 0,
      meanColorTempShift: 0,
      overlapPixels: 100,
      unionPixels: 100,
      grade,
      likelyCause: 'OK',
    });
    const ranked = rankWorstTiles([fake('good', 'A', 2), fake('bad', 'F', 50), fake('mid', 'C', 22)]);
    expect(ranked.map((r) => r.archetypeId)).toEqual(['bad', 'mid', 'good']);
  });
});
