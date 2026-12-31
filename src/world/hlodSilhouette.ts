import {
  computeRooftopSilhouetteBoxes,
  computeTierLayout,
  type CrownBoxSpec,
  type TierLayout,
} from './manhattan/ManhattanBuildingGenerator';
import type { ManhattanBuildingConfig } from './manhattan/types';

export interface HlodMacroMassingBox {
  offsetX: number;
  bottomY: number;
  height: number;
  offsetZ: number;
  width: number;
  depth: number;
  illuminated?: boolean;
  isSpireOrTrim?: boolean;
}

/**
 * Canonical opaque macro massing shared by the LOD2 horizon, LOD1 proxy, and
 * LOD0 blueprint geometry: base/shaft tiers, setback ledges, and full crown.
 */
export function buildHlodMacroMassingBoxes(
  config: ManhattanBuildingConfig,
  layout: { baseHeight: number; totalHeight: number; shaftTiers: TierLayout[] } = computeTierLayout(config),
  crownBoxes: CrownBoxSpec[] = computeRooftopSilhouetteBoxes(config, layout),
): HlodMacroMassingBox[] {
  const first = layout.shaftTiers[0];
  const boxes: HlodMacroMassingBox[] = [{
    offsetX: first.offsetX,
    bottomY: 0,
    height: layout.baseHeight + first.height,
    offsetZ: first.offsetZ,
    width: config.widthBays * 4,
    depth: config.depthBays * 4,
  }];
  for (let i = 1; i < layout.shaftTiers.length; i++) {
    const tier = layout.shaftTiers[i];
    boxes.push({
      offsetX: tier.offsetX,
      bottomY: tier.startY,
      height: tier.height,
      offsetZ: tier.offsetZ,
      width: tier.widthBays * 4,
      depth: tier.depthBays * 4,
    });
  }
  for (const crown of crownBoxes) boxes.push({ ...crown });
  return boxes;
}
