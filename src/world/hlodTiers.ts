import {
  HLOD_LOD0_HERO_RADIUS_M,
  HLOD_LOD1_LOD0_DITHER_BAND_M,
  HLOD_LOD2_LOD1_DITHER_BAND_M,
  HLOD_LOD1_PROXY_RADIUS_M,
  HLOD_LOD2_HORIZON_RADIUS_M,
} from '../config/cityConfig';

export {
  HLOD_LOD0_HERO_RADIUS_M,
  HLOD_LOD1_LOD0_DITHER_BAND_M,
  HLOD_LOD2_LOD1_DITHER_BAND_M,
  HLOD_LOD1_PROXY_RADIUS_M,
  HLOD_LOD2_HORIZON_RADIUS_M,
} from '../config/cityConfig';

export type HlodTier = 'lod0-hero' | 'lod1-proxy' | 'lod2-horizon' | 'outside';

/** CPU mirror of the proxy coverage ramp used by the LOD1 IGN shader branch. */
export function lod1ProxyCoverage(distanceM: number, swapRadiusM = HLOD_LOD0_HERO_RADIUS_M): number {
  return Math.max(0, Math.min(1, (distanceM - (swapRadiusM - HLOD_LOD1_LOD0_DITHER_BAND_M)) /
    HLOD_LOD1_LOD0_DITHER_BAND_M));
}

/** Detailed LOD1 share at the LOD2/LOD1 440m-to-400m outer seam. */
export function lod1OuterSeamCoverage(
  distanceM: number,
  proxyRadiusM = HLOD_LOD1_PROXY_RADIUS_M,
  bandM = HLOD_LOD2_LOD1_DITHER_BAND_M,
): number {
  const halfBand = Math.max(0, bandM) * 0.5;
  const t = Math.max(0, Math.min(1, (distanceM - (proxyRadiusM - halfBand)) / Math.max(1e-6, bandM)));
  return 1 - t * t * (3 - 2 * t);
}

/** Chooses one opaque representation for a cell; committed LOD0 always owns visibility. */
export function selectHlodTier(
  distanceM: number,
  lod0Committed: boolean,
  lod1ProxyRadiusM = HLOD_LOD1_PROXY_RADIUS_M,
  lod2HorizonRadiusM = HLOD_LOD2_HORIZON_RADIUS_M,
): HlodTier {
  if (!Number.isFinite(distanceM) || distanceM < 0) return 'outside';
  if (lod0Committed) return 'lod0-hero';
  if (distanceM <= lod1ProxyRadiusM) return 'lod1-proxy';
  if (distanceM <= lod2HorizonRadiusM) return 'lod2-horizon';
  return 'outside';
}
