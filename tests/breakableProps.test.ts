import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import { CITY_CONFIG, resetCityConfig } from '../src/config/cityConfig';
import { DEFAULT_CITY_CONFIG } from '../src/world/config';
import { StreetscapeLibrary, computeCellStreetProps, computeParkFurnishings, computeParkLayout } from '../src/world/streetscape';
import { CityCellBuilder } from '../src/world/cityBuilder';
import { buildGlobalInstancedBatches, type PropSlotRef } from '../src/world/cityBatcher';
import {
  BREAKABLE_PROP_KINDS,
  BREAKABLE_PROP_SPECS,
  JoltPhysicsWorld,
} from '../src/physics/joltWorld';
import { generateCell } from '../src/world/cityLayout';

describe('breakable street & park props', () => {
  it('computes deterministic park furnishings inside the park pad', () => {
    const a = computeParkFurnishings(24);
    const b = computeParkFurnishings(24);
    expect(a).toEqual(b);
    expect(a.benches).toHaveLength(4);
    expect(a.lamps).toHaveLength(4);
    expect(a.trashBins).toHaveLength(2);
    const half = (24 - 1.2) * 0.5;
    for (const item of [...a.benches, ...a.lamps, ...a.trashBins]) {
      expect(Math.abs(item.x)).toBeLessThan(half);
      expect(Math.abs(item.z)).toBeLessThan(half);
    }
  });

  it('assigns propUids to eligible street props and never to trees', () => {
    resetCityConfig();
    CITY_CONFIG.streetscape.lightPoolsEnabled = true;
    const lib = new StreetscapeLibrary(DEFAULT_CITY_CONFIG);
    try {
      const seed = 4242;
      const g = lib.buildCellStreetscape(seed);
      const byName = new Map<string, THREE.InstancedMesh>();
      g.traverse((o) => {
        if (o instanceof THREE.InstancedMesh) byName.set(o.name, o);
      });

      const expectedDynamic = [
        'prop-lamp-post',
        'prop-lamp-lens',
        'prop-lamp-pool',
        'prop-lamp-cone',
        'prop-hydrant-red',
        'prop-signal-pole',
        'prop-signal-green-ave',
        'prop-signal-red-cross',
        'prop-signal-spill',
        'prop-street-sign-ave',
        'prop-street-sign-cross',
        'prop-trash-bin',
      ];
      for (const name of expectedDynamic) {
        const m = byName.get(name);
        expect(m, `${name} should exist`).toBeDefined();
        expect(Array.isArray(m!.userData.propUids), `${name} should carry propUids`).toBe(true);
        expect((m!.userData.propUids as string[]).length).toBe(m!.count);
      }

      // Trees must remain unbreakable with no propUids.
      const treeCanopy = byName.get('prop-tree-canopy');
      const treePit = byName.get('prop-tree-pit');
      if (treeCanopy) expect(treeCanopy.userData.propUids).toBeUndefined();
      if (treePit) expect(treePit.userData.propUids).toBeUndefined();

      // Street signs share the traffic signal propUid so the assembly topples together.
      const signAveUids = byName.get('prop-street-sign-ave')!.userData.propUids as string[];
      const signCrossUids = byName.get('prop-street-sign-cross')!.userData.propUids as string[];
      const sigPoleUids = byName.get('prop-signal-pole')!.userData.propUids as string[];
      expect(signAveUids).toEqual(signCrossUids);
      expect(new Set(signAveUids)).toEqual(new Set(sigPoleUids));
    } finally {
      lib.dispose();
    }
  });

  it('batches breakable props in single-owner dynamic pools and zero-scales light overlays on break', () => {
    resetCityConfig();
    CITY_CONFIG.streetscape.lightPoolsEnabled = true;
    const builder = new CityCellBuilder(DEFAULT_CITY_CONFIG);
    try {
      const cell = generateCell(0, 0, DEFAULT_CITY_CONFIG);
      const cellGroup = builder.build(cell);
      cellGroup.updateMatrixWorld(true);
      const propSlotMap = new Map<string, PropSlotRef[]>();
      const displaced = new Map<string, THREE.Matrix4>();
      const lampUid = `${cell.building.seed}:lamp:0`;
      const sigUid = `${cell.building.seed}:signal:0`;
      const movedMat = new THREE.Matrix4().makeTranslation(5, 0.2, 5);
      displaced.set(lampUid, movedMat);
      displaced.set(sigUid, movedMat);

      const batch = buildGlobalInstancedBatches(
        [cellGroup],
        undefined,
        undefined,
        undefined,
        undefined,
        0,
        0,
        propSlotMap,
        displaced,
      );

      const lampRefs = propSlotMap.get(lampUid) ?? [];
      expect(lampRefs.length).toBeGreaterThanOrEqual(4); // post, lens, pool, cone
      for (const r of lampRefs) {
        expect(r.mesh.frustumCulled).toBe(false);
        expect(r.mesh.userData.isDynamicProp).toBe(true);
        const m = new THREE.Matrix4();
        r.mesh.getMatrixAt(r.index, m);
        if (r.mesh.name === 'prop-lamp-pool' || r.mesh.name === 'prop-lamp-cone') {
          expect(r.isShadow).toBe(true);
          expect(m.elements[0]).toBe(0);
          expect(m.elements[5]).toBe(0);
          expect(m.elements[10]).toBe(0);
        } else {
          expect(m.elements[12]).toBeCloseTo(5, 4);
        }
      }

      const sigRefs = propSlotMap.get(sigUid) ?? [];
      expect(sigRefs.length).toBeGreaterThanOrEqual(4); // pole, lens, sign ave, sign cross, spill
      expect(sigRefs.some((r) => r.mesh.name === 'prop-street-sign-ave')).toBe(true);
      expect(sigRefs.some((r) => r.mesh.name === 'prop-street-sign-cross')).toBe(true);
      expect(sigRefs.some((r) => r.mesh.name === 'prop-signal-spill' && r.isShadow)).toBe(true);

      batch.traverse((o) => {
        if (o instanceof THREE.InstancedMesh) o.dispose();
      });
      builder.disposeCell(cellGroup);
    } finally {
      builder.dispose();
    }
  });

  it('reuses street trash-bin geometry/material for park trash bins and keeps park trees unbreakable', () => {
    resetCityConfig();
    const builder = new CityCellBuilder(DEFAULT_CITY_CONFIG);
    try {
      const base = generateCell(0, 0, DEFAULT_CITY_CONFIG);
      const parkCell = { ...base, isPark: true };
      const group = builder.build(parkCell);
      const meshes: THREE.InstancedMesh[] = [];
      group.traverse((o) => {
        if (o instanceof THREE.InstancedMesh) meshes.push(o);
      });
      const trashMeshes = meshes.filter((m) => m.name === 'prop-trash-bin');
      expect(trashMeshes.length).toBe(2); // street + park share exact geometry & material
      expect(trashMeshes[0].geometry).toBe(trashMeshes[1].geometry);
      expect(trashMeshes[0].material).toBe(trashMeshes[1].material);

      const bench = meshes.find((m) => m.name === 'prop-park-bench');
      const parkLamp = meshes.find((m) => m.name === 'prop-park-lamp');
      const parkTree = meshes.find((m) => m.name === 'park-tree-canopy');
      expect(bench?.userData.propUids).toHaveLength(4);
      expect(parkLamp?.userData.propUids).toHaveLength(4);
      expect(parkTree?.userData.propUids).toBeUndefined();

      builder.disposeCell(group);
    } finally {
      builder.dispose();
    }
  });

  it('defines distinct physics specs for every breakable kind and excludes trees in Jolt', async () => {
    resetCityConfig();
    expect(BREAKABLE_PROP_KINDS).toEqual([
      'lampPost',
      'hydrant',
      'trafficSignal',
      'trashBin',
      'parkBench',
      'parkLamp',
    ]);
    for (const kind of BREAKABLE_PROP_KINDS) {
      const s = BREAKABLE_PROP_SPECS[kind];
      expect(s.mass).toBeGreaterThan(0);
      expect(s.poolCap).toBeGreaterThan(0);
      expect(s.speedThresholdMult).toBeGreaterThan(0);
    }
    expect(BREAKABLE_PROP_SPECS.trashBin.speedThresholdMult).toBeLessThan(
      BREAKABLE_PROP_SPECS.trafficSignal.speedThresholdMult,
    );
    expect(BREAKABLE_PROP_SPECS.trashBin.bleed).toBeLessThan(
      BREAKABLE_PROP_SPECS.trafficSignal.bleed,
    );

    const world = await JoltPhysicsWorld.create(DEFAULT_CITY_CONFIG);
    try {
      const wAny = world as unknown as {
        breakableByBodyIdx: Map<number, { kind: string; propKey: string; x: number; z: number }>;
      };
      const kinds = new Set<string>();
      for (const meta of wAny.breakableByBodyIdx.values()) {
        kinds.add(meta.kind);
        expect(meta.propKey).not.toContain('tree');
      }
      expect(kinds.has('lampPost')).toBe(true);
      expect(kinds.has('hydrant')).toBe(true);
      expect(kinds.has('trafficSignal')).toBe(true);
      expect(kinds.has('trashBin')).toBe(true);

      // Verify tree collider positions are NOT in breakableByBodyIdx.
      const cell = generateCell(0, 0, DEFAULT_CITY_CONFIG);
      const sidewalkExtent = DEFAULT_CITY_CONFIG.buildingSize + 2.5 * 2;
      const props = computeCellStreetProps(cell.building.seed, sidewalkExtent);
      for (const t of props.trees) {
        const tx = cell.centerX + t.x;
        const tz = cell.centerZ + t.z;
        const match = [...wAny.breakableByBodyIdx.values()].find(
          (m) => Math.hypot(m.x - tx, m.z - tz) < 0.05,
        );
        expect(match).toBeUndefined();
      }
      expect(world.getBrokenPropCount()).toBe(0);
    } finally {
      world.dispose();
    }
  });

  it('keeps park perimeter walls, piers, fountain, and unbreakable tree trunks aligned with visuals', () => {
    resetCityConfig();
    const seed = 777;
    const layout = computeParkLayout(24, seed);
    expect(layout.walls).toHaveLength(8);
    expect(layout.piers).toHaveLength(8);
    expect(layout.trees).toHaveLength(4);
    expect(layout.wallCenterDist).toBeCloseTo(11.4 - 0.24, 4);

    // Every axial walkway entrance (center ±1.5m) must remain completely unobstructed by walls.
    for (const w of layout.walls) {
      if (w.hx > w.hz) {
        // Horizontal N/S wall segment
        expect(Math.abs(w.x) - w.hx).toBeGreaterThanOrEqual(1.5);
      } else {
        // Vertical E/W wall segment
        expect(Math.abs(w.z) - w.hz).toBeGreaterThanOrEqual(1.5);
      }
    }

    // Visual park-tree positions match computeParkLayout 1:1.
    const builder = new CityCellBuilder(DEFAULT_CITY_CONFIG);
    try {
      const base = generateCell(0, 0, DEFAULT_CITY_CONFIG);
      const parkCell = { ...base, isPark: true, building: { ...base.building, seed } };
      const group = builder.build(parkCell);
      let parkTrees: THREE.InstancedMesh | undefined;
      group.traverse((o) => {
        if (o instanceof THREE.InstancedMesh && o.name === 'park-tree-canopy') parkTrees = o;
      });
      expect(parkTrees).toBeDefined();
      const m = new THREE.Matrix4();
      for (let i = 0; i < layout.trees.length; i++) {
        parkTrees!.getMatrixAt(i, m);
        expect(m.elements[12]).toBeCloseTo(layout.trees[i].x, 4);
        expect(m.elements[13]).toBeCloseTo(layout.trees[i].y, 4);
        expect(m.elements[14]).toBeCloseTo(layout.trees[i].z, 4);
      }
      builder.disposeCell(group);
    } finally {
      builder.dispose();
    }
  });
});
