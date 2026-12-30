import { describe, expect, it } from 'vitest';
import {
  HLOD_LOD0_HERO_RADIUS_M,
  HLOD_LOD1_LOD0_DITHER_BAND_M,
  HLOD_LOD2_LOD1_DITHER_BAND_M,
  HLOD_LOD1_PROXY_RADIUS_M,
  HLOD_LOD2_HORIZON_RADIUS_M,
  selectHlodTier,
  lod1ProxyCoverage,
  lod1OuterSeamCoverage,
} from '../src/world/hlodTiers';

describe('three-tier HLOD selection', () => {
  it('uses the 290m core, 420m proxy, and 2.5km horizon bands', () => {
    expect(HLOD_LOD0_HERO_RADIUS_M).toBe(290);
    expect(HLOD_LOD1_LOD0_DITHER_BAND_M).toBe(45);
    expect(HLOD_LOD2_LOD1_DITHER_BAND_M).toBe(40);
    expect(HLOD_LOD1_PROXY_RADIUS_M).toBe(420);
    expect(HLOD_LOD2_HORIZON_RADIUS_M).toBe(2500);
    expect(selectHlodTier(120, false)).toBe('lod1-proxy');
    expect(selectHlodTier(291, false)).toBe('lod1-proxy');
    expect(selectHlodTier(420, false)).toBe('lod1-proxy');
    expect(selectHlodTier(421, false)).toBe('lod2-horizon');
    expect(selectHlodTier(2500, false)).toBe('lod2-horizon');
    expect(selectHlodTier(2501, false)).toBe('outside');
  });

  it('dissolves committed LOD1 proxies over the 45m outer-to-inner seam', () => {
    expect(lod1ProxyCoverage(290)).toBe(1);
    expect(lod1ProxyCoverage(267.5)).toBeCloseTo(0.5);
    expect(lod1ProxyCoverage(245)).toBe(0);
    expect(lod1ProxyCoverage(120)).toBe(0);
  });

  it('crossfades LOD2 to detailed LOD1 over 440m to 400m', () => {
    expect(lod1OuterSeamCoverage(440)).toBe(0);
    expect(lod1OuterSeamCoverage(420)).toBeCloseTo(0.5);
    expect(lod1OuterSeamCoverage(400)).toBe(1);
  });

  it('gives committed LOD0 exclusive visibility even while the proxy remains in range', () => {
    expect(selectHlodTier(120, true)).toBe('lod0-hero');
    expect(selectHlodTier(300, true)).toBe('lod0-hero');
  });

  it('handles invalid distance inputs as outside', () => {
    expect(selectHlodTier(Number.NaN, false)).toBe('outside');
    expect(selectHlodTier(-1, false)).toBe('outside');
  });
});
