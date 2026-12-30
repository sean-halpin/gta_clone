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
import { dampForwardPriority, shouldRetainCoreShellChunk } from '../src/world/cityStreamer';

describe('three-tier HLOD selection', () => {
  it('uses the 200m core, 420m proxy, and 2.5km horizon bands', () => {
    expect(HLOD_LOD0_HERO_RADIUS_M).toBe(200);
    expect(HLOD_LOD1_LOD0_DITHER_BAND_M).toBe(35);
    expect(HLOD_LOD2_LOD1_DITHER_BAND_M).toBe(40);
    expect(HLOD_LOD1_PROXY_RADIUS_M).toBe(420);
    expect(HLOD_LOD2_HORIZON_RADIUS_M).toBe(2500);
    expect(selectHlodTier(120, false)).toBe('lod1-proxy');
    expect(selectHlodTier(201, false)).toBe('lod1-proxy');
    expect(selectHlodTier(420, false)).toBe('lod1-proxy');
    expect(selectHlodTier(421, false)).toBe('lod2-horizon');
    expect(selectHlodTier(2500, false)).toBe('lod2-horizon');
    expect(selectHlodTier(2501, false)).toBe('outside');
  });

  it('dissolves committed LOD1 proxies over the 35m outer-to-inner seam', () => {
    expect(lod1ProxyCoverage(200)).toBe(1);
    expect(lod1ProxyCoverage(182.5)).toBeCloseTo(0.5);
    expect(lod1ProxyCoverage(165)).toBe(0);
    expect(lod1ProxyCoverage(120)).toBe(0);
  });

  it('crossfades LOD2 to detailed LOD1 over 440m to 400m', () => {
    expect(lod1OuterSeamCoverage(440)).toBe(0);
    expect(lod1OuterSeamCoverage(420)).toBeCloseTo(0.5);
    expect(lod1OuterSeamCoverage(400)).toBe(1);
  });

  it('gives committed LOD0 exclusive visibility even while the proxy remains in range', () => {
    expect(selectHlodTier(120, true)).toBe('lod0-hero');
    expect(selectHlodTier(180, true)).toBe('lod0-hero');
  });

  it('handles invalid distance inputs as outside', () => {
    expect(selectHlodTier(Number.NaN, false)).toBe('outside');
    expect(selectHlodTier(-1, false)).toBe('outside');
  });

  it('keeps shell retention independent of velocity and avoids rapid tier reversals during a variable-speed turn', () => {
    const dt = 1 / 60;
    let x = 360;
    let z = -120;
    let heading = Math.PI;
    let coreCommitted = false;
    const history: string[] = [];

    for (let frame = 0; frame < 360; frame++) {
      const accel = frame < 90 ? frame / 90 : frame < 180 ? (180 - frame) / 90 : 0;
      const speed = frame < 180
        ? 69.44 * Math.max(0, accel) // 0→250→0 km/h
        : frame < 280 ? 20 : 35;
      if (frame >= 180 && frame < 240) heading += (Math.PI / 2) / 60; // smooth 90° turn
      const reverse = frame >= 330 ? -1 : 1;
      x += Math.cos(heading) * speed * dt * reverse;
      z += Math.sin(heading) * speed * dt * reverse;

      const distance = Math.hypot(x, z);
      if (!coreCommitted && distance <= HLOD_LOD0_HERO_RADIUS_M) coreCommitted = true;
      else if (coreCommitted && !shouldRetainCoreShellChunk(distance, HLOD_LOD0_HERO_RADIUS_M, 50)) coreCommitted = false;
      const tier = selectHlodTier(distance, coreCommitted);
      if (distance <= HLOD_LOD2_HORIZON_RADIUS_M) expect(tier).not.toBe('outside');
      history.push(tier);
    }

    const transitions = history.flatMap((tier, frame) =>
      frame === 0 || tier === history[frame - 1] ? [] : [{ tier, frame }],
    );
    for (let index = 2; index < transitions.length; index++) {
      const a = transitions[index - 2];
      const b = transitions[index - 1];
      const c = transitions[index];
      if (a.tier === c.tier && a.tier !== b.tier) {
        // A -> B -> A within 60 frames is the visual thrash signature.
        expect(c.frame - a.frame).toBeGreaterThan(60);
      }
    }
    expect(shouldRetainCoreShellChunk(249, 200, 50)).toBe(true);
    expect(shouldRetainCoreShellChunk(251, 200, 50)).toBe(false);
  });

  it('damps only the forward enqueue anchor over about half a second without a turn/reverse teleport', () => {
    let anchorX = 0;
    let anchorZ = 0;
    for (let frame = 0; frame < 30; frame++) {
      anchorZ = dampForwardPriority(anchorZ, 120, 1 / 60, 0.5);
    }
    expect(anchorZ).toBeGreaterThan(70);
    expect(anchorZ).toBeLessThan(80);
    const beforeTurnX = anchorX;
    for (let frame = 0; frame < 30; frame++) {
      anchorX = dampForwardPriority(anchorX, -80, 1 / 60, 0.5);
      anchorZ = dampForwardPriority(anchorZ, 0, 1 / 60, 0.5);
    }
    expect(anchorX).toBeLessThan(beforeTurnX);
    expect(anchorX).toBeGreaterThan(-55);
    expect(anchorZ).toBeLessThan(40);
    const reversedTarget = anchorZ - 120;
    const afterReverse = dampForwardPriority(anchorZ, reversedTarget, 1 / 60, 0.5);
    expect(Math.abs(afterReverse - anchorZ)).toBeLessThan(5);
  });
});
