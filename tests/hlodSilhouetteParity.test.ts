import { describe, expect, it } from 'vitest';
import { CITY_CONFIG } from '../src/config/cityConfig';
import { buildHlodMacroMassingBoxes } from '../src/world/hlodSilhouette';
import {
  computeRooftopSilhouetteBoxes,
  computeTierLayout,
} from '../src/world/manhattan/ManhattanBuildingGenerator';
import type { ArchitecturalStyle, ManhattanBuildingConfig } from '../src/world/manhattan/types';

describe('cross-tier macro silhouette parity', () => {
  it('keeps LOD2 and LOD1 identical to LOD0 massing across styles, crowns, seeds, and heights', () => {
    const cases: Array<{ config: ManhattanBuildingConfig; crown: typeof CITY_CONFIG.crowns }> = [];
    for (const style of ['art-deco', 'beaux-arts', 'international'] as const satisfies readonly ArchitecturalStyle[]) {
      for (const [seed, floorCount, setbackSteps] of [[11, 18, 1], [8123, 34, 3], [99107, 49, 3]]) {
        cases.push({
          config: { widthBays: 12, depthBays: 10, floorCount, setbackSteps, style, seed },
          crown: CITY_CONFIG.crowns,
        });
      }
    }
    const artDeco: ManhattanBuildingConfig = {
      widthBays: 14, depthBays: 12, floorCount: 36, setbackSteps: 3, style: 'art-deco', seed: 771,
    };
    cases.push(
      { config: artDeco, crown: { ...CITY_CONFIG.crowns, spireProbability: 0, zigguratProbability: 0 } },
      { config: artDeco, crown: { ...CITY_CONFIG.crowns, spireProbability: 0, zigguratProbability: 1 } },
      { config: artDeco, crown: { ...CITY_CONFIG.crowns, spireProbability: 1, zigguratProbability: 0 } },
    );

    for (const { config, crown } of cases) {
      const layout = computeTierLayout(config);
      const crownBoxes = computeRooftopSilhouetteBoxes(config, layout, crown);
      const lod0Reference = [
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
        ...crownBoxes,
      ];
      const lod2 = buildHlodMacroMassingBoxes(config, layout, crownBoxes);
      const lod1 = buildHlodMacroMassingBoxes(config, layout, crownBoxes);

      expect(lod2).toEqual(lod1);
      expect(lod2).toEqual(lod0Reference);
      expect(lod2.length).toBe(layout.shaftTiers.length + crownBoxes.length);
      expect(lod2.filter((box) => box.bottomY < layout.totalHeight).length)
        .toBeGreaterThanOrEqual(layout.shaftTiers.length);

      const top = (boxes: typeof lod2) => Math.max(...boxes.map((box) => box.bottomY + box.height));
      expect(Math.abs(top(lod2) - top(lod0Reference)) / top(lod0Reference)).toBeLessThanOrEqual(0.01);
      const footprint = (boxes: typeof lod2) => ({
        minX: Math.min(...boxes.map((box) => box.offsetX - box.width / 2)),
        maxX: Math.max(...boxes.map((box) => box.offsetX + box.width / 2)),
        minZ: Math.min(...boxes.map((box) => box.offsetZ - box.depth / 2)),
        maxZ: Math.max(...boxes.map((box) => box.offsetZ + box.depth / 2)),
      });
      expect(footprint(lod2)).toEqual(footprint(lod0Reference));
    }
  });
});
