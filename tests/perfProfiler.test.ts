import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import {
  DRAW_CALL_BUDGET,
  FrameStatsTracker,
  auditScenePerformance,
  formatTriangles,
  summarizeFlybyFrameSamples,
} from '../src/debug/perfProfiler';

describe('perfProfiler', () => {
  it('computes rolling FPS and average frame time', () => {
    const tracker = new FrameStatsTracker(30);
    for (let i = 0; i < 30; i++) {
      tracker.record(8.0); // 125 FPS
    }
    const stats = tracker.getStats();
    expect(stats.avgMs).toBeCloseTo(8.0, 2);
    expect(stats.fps).toBe(125);
  });

  it('formats triangle counts cleanly', () => {
    expect(formatTriangles(420)).toBe('420');
    expect(formatTriangles(420_000)).toBe('420k');
    expect(formatTriangles(1_250_000)).toBe('1.25M');
  });

  it('audits scene meshes and flags disallowed shadow casters and autoUpdate warnings', () => {
    const scene = new THREE.Scene();
    const geom = new THREE.BoxGeometry(1, 1, 1);
    const mat = new THREE.MeshBasicMaterial({ side: THREE.DoubleSide });

    const badLamp = new THREE.Mesh(geom, mat);
    badLamp.name = 'prop-lamp-post';
    badLamp.castShadow = true;
    scene.add(badLamp);

    const inst = new THREE.InstancedMesh(geom, mat, 5);
    inst.name = 'crown-wall';
    inst.castShadow = true;
    scene.add(inst);

    const fakeRenderer = {
      info: {
        render: { calls: DRAW_CALL_BUDGET + 25, triangles: 50_000 },
        memory: { geometries: 12, textures: 6 },
        programs: new Array(7),
      },
      getPixelRatio: () => 1.5,
      shadowMap: { autoUpdate: true },
    } as unknown as THREE.WebGLRenderer;

    const report = auditScenePerformance(scene, fakeRenderer);
    expect(report.regularMeshes).toBe(1);
    expect(report.instancedMeshes).toBe(1);
    expect(report.shadowCasters).toBe(2);
    expect(report.invalidShadowCasters).toEqual(['prop-lamp-post']);
    expect(report.warnings.length).toBeGreaterThanOrEqual(3);
    expect(report.programs).toBe(7);
    expect(report.doubleSideMaterials).toBe(1);
    expect(report.activeInstances).toBe(5);
    expect(report.capacityInstances).toBe(5);

    geom.dispose();
    mat.dispose();
  });

  it('summarizes flyby frame samples with p50, p99, max, stalls, and per-act stats', () => {
    const samples = [
      ...Array.from({ length: 90 }, () => ({ ms: 4, act: 'Act I' })),
      ...Array.from({ length: 8 }, () => ({ ms: 6, act: 'Act IV' })),
      { ms: 80, act: 'Act IV' },
      { ms: 80, act: 'Act IV' },
    ];
    const report = summarizeFlybyFrameSamples(samples);
    expect(report.frames).toBe(100);
    expect(report.maxMs).toBe(80);
    expect(report.p99Ms).toBe(80);
    expect(report.stallMs).toBe(160);
    expect(report.acts['Act I'].avgMs).toBeCloseTo(4, 2);
    expect(report.acts['Act IV'].frames).toBe(10);
  });
});
