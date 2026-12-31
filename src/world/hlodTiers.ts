import {
  HLOD_LOD0_HERO_RADIUS_M,
  HLOD_LOD1_LOD0_FADE_BAND_M,
  HLOD_LOD1_PROXY_RADIUS_M,
  HLOD_LOD2_HORIZON_RADIUS_M,
} from '../config/cityConfig';
import { lod1DistanceOpacity } from './lodTransitions';

export {
  HLOD_LOD0_HERO_RADIUS_M,
  HLOD_LOD1_LOD0_FADE_BAND_M,
  HLOD_LOD1_PROXY_RADIUS_M,
  HLOD_LOD2_HORIZON_RADIUS_M,
} from '../config/cityConfig';

export type HlodTier = 'lod0-hero' | 'lod1-proxy' | 'lod2-horizon' | 'outside';

/** CPU mirror of the opaque LOD1 distance fade used by the shared blend passes. */
export function lod1ProxyCoverage(distanceM: number, swapRadiusM = HLOD_LOD0_HERO_RADIUS_M): number {
  if (swapRadiusM === HLOD_LOD0_HERO_RADIUS_M) return lod1DistanceOpacity(distanceM);
  const inner = swapRadiusM - HLOD_LOD1_LOD0_FADE_BAND_M;
  const t = Math.max(0, Math.min(1, (distanceM - inner) / Math.max(1e-6, swapRadiusM - inner)));
  return t * t * (3 - 2 * t);
}

/** Binary ownership at the LOD2/LOD1 seam; canonical macro boxes match exactly. */
export function lod1OuterSeamCoverage(
  distanceM: number,
  proxyRadiusM = HLOD_LOD1_PROXY_RADIUS_M,
): number {
  return distanceM <= proxyRadiusM ? 1 : 0;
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
