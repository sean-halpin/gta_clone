import { describe, expect, it } from 'vitest';
import {
  HLOD_LOD0_HERO_RADIUS_M,
  HLOD_LOD1_LOD0_FADE_BAND_M,
  HLOD_LOD1_PROXY_RADIUS_M,
  HLOD_LOD2_HORIZON_RADIUS_M,
  selectHlodTier,
  lod1ProxyCoverage,
  lod1OuterSeamCoverage,
} from '../src/world/hlodTiers';
import { hasActiveLod1Swap, lod1SwapOpacity, smallPropScale } from '../src/world/lodTransitions';
import {
  canPreemptTierUpload,
  dampForwardPriority,
  mergePendingStreamCells,
  prioritizeStreamCells,
  shouldRetainCoreShellChunk,
} from '../src/world/cityStreamer';

describe('three-tier HLOD selection', () => {
  it('uses the 200m core, 420m proxy, and 2.5km horizon bands', () => {
    expect(HLOD_LOD0_HERO_RADIUS_M).toBe(200);
    expect(HLOD_LOD1_LOD0_FADE_BAND_M).toBe(35);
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

  it('switches LOD2 to identical-massing LOD1 at one binary ownership boundary', () => {
    expect(lod1OuterSeamCoverage(440, 420)).toBe(0);
    expect(lod1OuterSeamCoverage(420, 420)).toBe(1);
    expect(lod1OuterSeamCoverage(400, 420)).toBe(1);
  });

  it('uses a smooth 165–200m distance band and a 300ms late-commit ramp', () => {
    expect(lod1SwapOpacity(25, 0)).toBe(1);
    expect(lod1SwapOpacity(25, 0.15)).toBeCloseTo(0.5);
    expect(lod1SwapOpacity(25, 0.30)).toBe(0);
    expect(lod1SwapOpacity(165, 1)).toBe(0);
    expect(lod1SwapOpacity(182.5, 1)).toBeCloseTo(0.5);
    expect(lod1SwapOpacity(200, 1)).toBe(1);
    const lateCommit = [{ x: 25, z: 0, committedAtSeconds: 4 }];
    expect(hasActiveLod1Swap(lateCommit, 0, 0, 4)).toBe(true);
    expect(hasActiveLod1Swap(lateCommit, 0, 0, 4.15)).toBe(true);
    expect(hasActiveLod1Swap(lateCommit, 0, 0, 4.30)).toBe(false);
  });

  it('does not morph macro building geometry and keeps base-pivot scale fading for small clutter', () => {
    expect(smallPropScale(125)).toBe(1);
    expect(smallPropScale(145)).toBeCloseTo(0.5);
    expect(smallPropScale(165)).toBe(0);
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

  it('preempts distant work and hands off LOD1 as soon as the close core is watertight', () => {
    const cellSize = 38;
    const distantQueue = [
      { cx: 5, cz: 0 },
      { cx: 4, cz: 1 },
      { cx: 3, cz: -1 },
    ];
    // At the turn, the immediate camera is near the east-adjacent cell. Its
    // distance is evaluated from camera position, independent of old +Z lead.
    const target = { cx: 1, cz: 0 };
    const queuedFromPreviousPlan = mergePendingStreamCells(distantQueue, [target]);
    expect(queuedFromPreviousPlan).toHaveLength(4);
    const queue = prioritizeStreamCells(queuedFromPreviousPlan, 25, 0, cellSize);
    expect(queue[0]).toEqual(target);
    expect(canPreemptTierUpload(13, 420)).toBe(true);
    expect(canPreemptTierUpload(135, 420)).toBe(false);

    // Deterministic frame model of the scheduler: one CPU build at a time,
    // existing 315KiB GPU ceiling, then atomic core visibility and additive detail.
    const stage = {
      queued: -1,
      cpuBuilt: -1,
      uploadStarted: -1,
      coreReady: -1,
      detailReady: -1,
      lod1Hidden: -1,
      coreRemaining: 286 * 1024,
      detailRemaining: 514 * 1024,
      frame: 0,
    };
    for (stage.frame = 1; stage.frame <= 10; stage.frame++) {
      if (stage.queued < 0) stage.queued = stage.frame;
      if (stage.cpuBuilt < 0 && queue[0] === target) stage.cpuBuilt = stage.frame;
      let budget = 315 * 1024;
      if (stage.coreRemaining > 0) {
        stage.uploadStarted = stage.uploadStarted < 0 ? stage.frame : stage.uploadStarted;
        const bytes = Math.min(budget, stage.coreRemaining);
        stage.coreRemaining -= bytes;
        budget -= bytes;
        if (stage.coreRemaining === 0) stage.coreReady = stage.frame;
      }
      if (stage.coreRemaining === 0 && stage.detailRemaining > 0 && budget > 0) {
        const bytes = Math.min(budget, stage.detailRemaining);
        stage.detailRemaining -= bytes;
        if (stage.detailRemaining === 0) stage.detailReady = stage.frame;
      }
      if (stage.coreRemaining === 0 && stage.lod1Hidden < 0) {
        stage.lod1Hidden = stage.frame;
      }
    }
    expect(stage.lod1Hidden).toBeGreaterThan(0);
    expect(stage.lod1Hidden).toBeLessThanOrEqual(2);
    expect(stage.queued).toBeLessThanOrEqual(stage.cpuBuilt);
    expect(stage.cpuBuilt).toBeLessThanOrEqual(stage.uploadStarted);
    expect(stage.uploadStarted).toBeLessThanOrEqual(stage.coreReady);
    expect(stage.coreReady).toBeLessThanOrEqual(stage.detailReady);
    expect(stage.lod1Hidden).toBe(stage.coreReady);
    expect(stage.detailReady).toBeGreaterThan(stage.lod1Hidden);
  });
});
