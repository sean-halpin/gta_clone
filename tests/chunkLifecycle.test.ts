import { describe, expect, it } from 'vitest';
import {
  ChunkLifecycleManager,
  DEFAULT_HYSTERESIS_M,
  canHideImpostorForChunk,
  computeStagingLeadDistance,
} from '../src/world/chunkLifecycle';
import { gradeFilmstripFrames } from '../src/debug/impostorAudit';

describe('ChunkLifecycleManager (Stage Hidden, Commit Atomically)', () => {
  it('progresses EMPTY -> STAGING -> READY -> COMMITTED while keeping slot hidden until commit', () => {
    const vis = new Map<number, boolean>();
    const mgr = new ChunkLifecycleManager((slotId, visible) => vis.set(slotId, visible));

    // Slot 0 is permanently reserved as always visible for non-pooled meshes.
    expect(vis.get(0)).toBe(true);
    expect(mgr.getState('1,7')).toBe('EMPTY');

    const entry = mgr.beginStaging('1,7', 280, 3);
    expect(entry.slotId).toBeGreaterThan(0);
    expect(mgr.getState('1,7')).toBe('STAGING');
    expect(vis.get(entry.slotId)).toBe(false);
    expect(mgr.isCommitted('1,7')).toBe(false);
    expect(canHideImpostorForChunk(mgr.isCommitted('1,7'))).toBe(false);

    // Partial flushes remain STAGING and hidden.
    expect(mgr.markLayersFlushed('1,7', 1)).toBe('STAGING');
    expect(mgr.tryCommit('1,7', 200)).toBe(false);
    expect(vis.get(entry.slotId)).toBe(false);

    // Final flush promotes STAGING -> READY (still hidden until inside upgradeDistM).
    expect(mgr.markLayersFlushed('1,7', 2)).toBe('READY');
    expect(vis.get(entry.slotId)).toBe(false);
    expect(mgr.tryCommit('1,7', 295)).toBe(false);
    expect(vis.get(entry.slotId)).toBe(false);

    // Inside upgradeDistM -> atomic COMMIT flips visibility to true and allows impostor hide.
    expect(mgr.tryCommit('1,7', 275)).toBe(true);
    expect(mgr.getState('1,7')).toBe('COMMITTED');
    expect(vis.get(entry.slotId)).toBe(true);
    expect(canHideImpostorForChunk(mgr.isCommitted('1,7'))).toBe(true);
  });

  it('enforces hysteresis deadband before downgrading a committed chunk', () => {
    const vis = new Map<number, boolean>();
    const mgr = new ChunkLifecycleManager((slotId, visible) => vis.set(slotId, visible));
    const entry = mgr.beginStaging('2,4', 280, 1);
    mgr.markReady('2,4');
    expect(mgr.tryCommit('2,4', 278)).toBe(true);

    // Moving slightly outside upgradeDistM stays COMMITTED inside deadband.
    expect(mgr.shouldDowngrade('2,4', 280 + DEFAULT_HYSTERESIS_M - 1)).toBe(false);
    // Past deadband triggers reverse handoff -> hides slot before recycling.
    expect(mgr.shouldDowngrade('2,4', 280 + DEFAULT_HYSTERESIS_M + 1)).toBe(true);
    expect(mgr.demoteToReady('2,4')).toBe(true);
    expect(vis.get(entry.slotId)).toBe(false);
    expect(mgr.isCommitted('2,4')).toBe(false);
    expect(canHideImpostorForChunk(mgr.isCommitted('2,4'))).toBe(false);
  });

  it('scales staging lead distance smoothly with vehicle speed', () => {
    const idle = computeStagingLeadDistance(0);
    const mid = computeStagingLeadDistance(55.5); // ~200 km/h
    const fast = computeStagingLeadDistance(111.11); // ~400 km/h
    expect(idle).toBeCloseTo(38, 1);
    expect(mid).toBeGreaterThan(idle);
    expect(fast).toBeCloseTo(60, 1);
  });
});

describe('gradeFilmstripFrames', () => {
  it('passes clean atomic single-frame handoff with >=95% coverage and 0 partial layers', () => {
    const frames = Array.from({ length: 16 }, (_, i) => ({
      distM: 290 - i * 2,
      impostorOn: i < 8,
      realPresent: i >= 4,
      layersUploaded: i < 4 ? 0 : i < 7 ? i - 3 : 4,
      layersTotal: 4,
      committed: i >= 8,
      coveragePct: 99,
      deltaRmse: i === 8 ? 18 : 2.5,
    }));
    const rep = gradeFilmstripFrames(100, '1,8', frames);
    expect(rep.pass).toBe(true);
    expect(rep.minCoveragePct).toBeGreaterThanOrEqual(95);
    expect(rep.partialLayerFrames).toBe(0);
    expect(rep.transitionFrames).toBe(1);
  });

  it('counts the atomic commit frame even when its RMSE stays under the spike threshold', () => {
    const frames = Array.from({ length: 16 }, (_, i) => ({
      distM: 290 - i * 2,
      impostorOn: i < 8,
      realPresent: i >= 4,
      layersUploaded: i < 4 ? 0 : 4,
      layersTotal: 4,
      committed: i >= 8,
      coveragePct: 99,
      deltaRmse: i === 8 ? 4 : 2.5,
    }));
    const rep = gradeFilmstripFrames(400, '1,8', frames);
    expect(rep.transitionFrames).toBe(1);
    expect(rep.frames[8].isCommitFrame).toBe(true);
    expect(rep.frames[8].isTransitionSpike).toBe(false);
  });

  it('fails when a disappearance blink or partial visible layer frame occurs', () => {
    const frames = Array.from({ length: 16 }, (_, i) => ({
      distM: 290 - i * 2,
      impostorOn: i < 6,
      realPresent: i >= 5,
      layersUploaded: i === 6 ? 2 : 4,
      layersTotal: 4,
      committed: i >= 6,
      coveragePct: i === 7 ? 42 : 98,
      deltaRmse: 3,
    }));
    const rep = gradeFilmstripFrames(200, '1,8', frames);
    expect(rep.pass).toBe(false);
    expect(rep.minCoveragePct).toBe(42);
    expect(rep.partialLayerFrames).toBe(1);
    expect(rep.offendingFrames).toContain(6);
    expect(rep.offendingFrames).toContain(7);
  });
});
