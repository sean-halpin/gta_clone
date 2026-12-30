import { describe, expect, it } from 'vitest';
import {
  HLOD_LOD0_HERO_RADIUS_M,
  HLOD_LOD1_PROXY_RADIUS_M,
  HLOD_LOD2_HORIZON_RADIUS_M,
  selectHlodTier,
} from '../src/world/hlodTiers';

describe('three-tier HLOD selection', () => {
  it('uses the 130m hero, 420m proxy, and 2.5km horizon bands', () => {
    expect(HLOD_LOD0_HERO_RADIUS_M).toBe(130);
    expect(HLOD_LOD1_PROXY_RADIUS_M).toBe(420);
    expect(HLOD_LOD2_HORIZON_RADIUS_M).toBe(2500);
    expect(selectHlodTier(120, false)).toBe('lod1-proxy');
    expect(selectHlodTier(131, false)).toBe('lod1-proxy');
    expect(selectHlodTier(420, false)).toBe('lod1-proxy');
    expect(selectHlodTier(421, false)).toBe('lod2-horizon');
    expect(selectHlodTier(2500, false)).toBe('lod2-horizon');
    expect(selectHlodTier(2501, false)).toBe('outside');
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
