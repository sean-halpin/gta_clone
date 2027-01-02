import { describe, expect, it, beforeEach } from 'vitest';
import * as THREE from 'three';
import { CITY_CONFIG, resetCityConfig } from '../src/config/cityConfig';
import { DEFAULT_CITY_CONFIG, getCellSize } from '../src/world/config';
import { cellKey, generateCell } from '../src/world/cityLayout';
import {
  STREET_ELEVATION,
  TACTILE_PAD_LAYOUT,
  computeCellStreetProps,
} from '../src/world/streetscape';
import {
  PEDESTRIAN_RAGDOLL_CONTRACT,
  PEDESTRIAN_RAGDOLL_TOTAL_MASS_KG,
} from '../src/characters/pedestrianRagdoll';
import {
  CURB_RAMP_WIDTH_M,
  PEDESTRIAN_RAGDOLL_MIN_SPEED_MS,
  PEDESTRIAN_WALK_CLIP_DURATION_S,
  PEDESTRIAN_WALK_CLIP_STRIDE_M,
  PedestrianSimulation,
  buildCellSidewalkObstacles,
  computePedestrianImpactData,
  getCrosswalkOffsetFromCenter,
  getGroundHeightAtXZ,
  getSidewalkExtent,
  getSidewalkLaneOffset,
  isCameraAbovePedestrianHeight,
  type PedestrianImpactData,
  type PedestrianVehicleBox,
} from '../src/characters/pedestrianSimulation';
import { computeWalkPlaybackRate } from '../src/characters/pedestrianSystem';
import { JoltPhysicsWorld, BREAKABLE_PROP_SPECS } from '../src/physics/joltWorld';

function activeGrid(cx0: number, cz0: number, radius: number): Set<string> {
  const keys = new Set<string>();
  for (let dx = -radius; dx <= radius; dx++) {
    for (let dz = -radius; dz <= radius; dz++) {
      keys.add(cellKey(cx0 + dx, cz0 + dz));
    }
  }
  return keys;
}

function makeImpact(): PedestrianImpactData {
  return {
    pedestrianId: -1,
    vehicleId: '',
    impactPointX: 0,
    impactPointY: 0,
    impactPointZ: 0,
    impactDirX: 0,
    impactDirY: 0,
    impactDirZ: 0,
    relVelX: 0,
    relVelY: 0,
    relVelZ: 0,
    closingSpeedMs: 0,
    launchVelX: 0,
    launchVelY: 0,
    launchVelZ: 0,
    angVelX: 0,
    angVelY: 0,
    angVelZ: 0,
  };
}

describe('PedestrianSimulation (pure deterministic)', () => {
  beforeEach(() => {
    resetCityConfig();
  });

  it('spawns bounded, deterministic pedestrians within camera XZ radius on active sidewalks', () => {
    const keys = activeGrid(0, 0, 2);
    const simA = new PedestrianSimulation(DEFAULT_CITY_CONFIG, {
      maxCount: 10,
      spawnRadiusM: 60,
      despawnRadiusM: 76,
      maxCameraHeightM: 32,
    });
    const simB = new PedestrianSimulation(DEFAULT_CITY_CONFIG, {
      maxCount: 10,
      spawnRadiusM: 60,
      despawnRadiusM: 76,
      maxCameraHeightM: 32,
    });
    simA.syncCells(keys);
    simB.syncCells(keys);

    const statsA = simA.update(19, 2.0, 19, 0.016);
    const statsB = simB.update(19, 2.0, 19, 0.016);

    expect(statsA.active).toBeGreaterThan(0);
    expect(statsA.active).toBeLessThanOrEqual(10);
    expect(statsA.active).toBe(statsB.active);

    const activeA = simA.getEntities().filter((e) => e.active);
    const activeB = simB.getEntities().filter((e) => e.active);
    const bHalf = DEFAULT_CITY_CONFIG.buildingSize * 0.5;
    const swHalf = getSidewalkExtent(DEFAULT_CITY_CONFIG) * 0.5;

    for (let i = 0; i < activeA.length; i++) {
      const a = activeA[i];
      const b = activeB[i];
      // Determinism: identical spawns for identical seed & camera.
      expect(a.x).toBeCloseTo(b.x, 5);
      expect(a.z).toBeCloseTo(b.z, 5);
      expect(a.seed).toBe(b.seed);

      // Spawn radius bound in XZ.
      expect(Math.hypot(a.x - 19, a.z - 19)).toBeLessThanOrEqual(60.01);

      // Strictly clear of building interior and within sidewalk bounds.
      const cellSize = getCellSize(DEFAULT_CITY_CONFIG);
      const lx = Math.abs(a.x - a.cx * cellSize);
      const lz = Math.abs(a.z - a.cz * cellSize);
      const maxAxis = Math.max(lx, lz);
      expect(maxAxis).toBeGreaterThanOrEqual(bHalf + 0.3);
      expect(maxAxis).toBeLessThanOrEqual(swHalf - 0.2);

      // Clear of streetscape props.
      const obstacles = buildCellSidewalkObstacles(DEFAULT_CITY_CONFIG, a.cx, a.cz);
      for (const ob of obstacles) {
        expect(Math.hypot(a.x - ob.x, a.z - ob.z)).toBeGreaterThan(ob.radius + 0.1);
      }
    }
  });

  it('suppresses crowd spawning and recycles active pedestrians when camera is above rooftop threshold', () => {
    const sim = new PedestrianSimulation(DEFAULT_CITY_CONFIG, {
      maxCount: 12,
      spawnRadiusM: 68,
      maxCameraHeightM: 32,
    });
    sim.syncCells(activeGrid(0, 0, 2));

    expect(isCameraAbovePedestrianHeight(2.0, 32)).toBe(false);
    expect(isCameraAbovePedestrianHeight(40.0, 32)).toBe(true);

    const streetStats = sim.update(0, 2.0, 0, 0.016);
    expect(streetStats.active).toBeGreaterThan(0);
    expect(streetStats.suppressedByHeight).toBe(false);

    // Promote one to ragdoll and verify height suppression reports it for cleanup.
    const first = sim.getEntities().find((e) => e.active)!;
    sim.triggerRagdoll(first.id, 10);

    const despawned: number[] = [];
    const roofStats = sim.update(0, 65.0, 0, 0.016, despawned);
    expect(roofStats.active).toBe(0);
    expect(roofStats.suppressedByHeight).toBe(true);
    expect(despawned).toContain(first.id);
  });

  it('crosses at marked tactile-pad crosswalks and lands on the adjacent sidewalk', () => {
    const sim = new PedestrianSimulation(DEFAULT_CITY_CONFIG, {
      maxCount: 4,
      crossingProbability: 1.0,
      idleProbability: 0.0,
      walkSpeedScale: 1.0,
    });
    sim.syncCells(activeGrid(0, 0, 1));

    const lane = getSidewalkLaneOffset(DEFAULT_CITY_CONFIG);
    const crossOff = getCrosswalkOffsetFromCenter(DEFAULT_CITY_CONFIG);
    const swHalf = getSidewalkExtent(DEFAULT_CITY_CONFIG) * 0.5;
    expect(crossOff).toBeCloseTo(swHalf - TACTILE_PAD_LAYOUT.offsetAlongCurb, 5);

    // Stage right before the +X crosswalk corner on side 0 (+Z sidewalk of cell 0,0).
    const ped = sim.debugSpawnAt(crossOff - 0.15, lane, 0, 1)!;
    expect(ped.state).toBe('walking');

    let sawCrossing = false;
    let sawRoadElevation = false;
    for (let i = 0; i < 600; i++) {
      sim.update(0, 2.0, 19, 0.05);
      if (ped.state === 'crossing') {
        sawCrossing = true;
        if (ped.y < STREET_ELEVATION.sidewalkHeight * 0.2) sawRoadElevation = true;
      }
      if (sawCrossing && ped.state === 'walking') break;
    }

    expect(sawCrossing).toBe(true);
    expect(sawRoadElevation).toBe(true);
    expect(ped.cz).toBe(1);
    expect(ped.side).toBe(2);
    expect(ped.y).toBeCloseTo(STREET_ELEVATION.sidewalkHeight, 3);
  });

  it('computes impact-to-ragdoll velocity from impact point, direction, and relative velocity', () => {
    const impact = makeImpact();
    const veh: PedestrianVehicleBox = {
      id: 'player',
      x: 0,
      y: 0.72,
      z: -2.5,
      fwdX: 0,
      fwdZ: 1,
      rightX: -1,
      rightZ: 0,
      halfWidth: 1.06,
      halfLength: 2.3,
      vx: 0,
      vy: 0,
      vz: 14.0,
    };

    const ped = { id: 1, x: 0.2, y: 0.15, z: -0.05, vx: 0, vy: 0, vz: 0 };
    expect(computePedestrianImpactData(ped, veh, impact)).toBe(true);
    expect(impact.closingSpeedMs).toBeGreaterThan(10);
    expect(impact.launchVelZ).toBeGreaterThan(8);
    expect(impact.launchVelY).toBeGreaterThan(2);
    expect(Math.hypot(impact.angVelX, impact.angVelY, impact.angVelZ)).toBeGreaterThan(1);

    // Below speed threshold: must NOT trigger ragdoll.
    const slowVeh: PedestrianVehicleBox = { ...veh, vz: PEDESTRIAN_RAGDOLL_MIN_SPEED_MS * 0.4 };
    expect(computePedestrianImpactData(ped, slowVeh, impact)).toBe(false);
  });

  it('cleans up active pedestrians and ragdolls when their owning chunk unloads', () => {
    const sim = new PedestrianSimulation(DEFAULT_CITY_CONFIG, { maxCount: 8 });
    sim.syncCells(activeGrid(0, 0, 1));
    const ped = sim.debugSpawnAt(0, getSidewalkLaneOffset(DEFAULT_CITY_CONFIG), 0, 1)!;
    sim.triggerRagdoll(ped.id, 15);

    const removed = sim.syncCells(activeGrid(5, 5, 1));
    expect(removed).toContain(ped.id);
    expect(sim.getEntityById(ped.id)).toBeUndefined();
    expect(sim.getStats().active).toBe(0);
  });

  it('keeps feet grounded across concrete sidewalk slabs, curb ramps, and asphalt', () => {
    const swHalf = getSidewalkExtent(DEFAULT_CITY_CONFIG) * 0.5;
    const swY = STREET_ELEVATION.sidewalkHeight;

    // Everywhere inside concrete sidewalk slab stays strictly at sidewalkHeight (never sinks early).
    expect(getGroundHeightAtXZ(0, 0, DEFAULT_CITY_CONFIG)).toBe(swY);
    expect(getGroundHeightAtXZ(0, swHalf - 0.01, DEFAULT_CITY_CONFIG)).toBe(swY);
    expect(getGroundHeightAtXZ(0, swHalf, DEFAULT_CITY_CONFIG)).toBe(swY);

    // Mid curb ramp is strictly between asphalt (0.0) and sidewalkHeight (0.15).
    const midRampY = getGroundHeightAtXZ(0, swHalf + CURB_RAMP_WIDTH_M * 0.5, DEFAULT_CITY_CONFIG);
    expect(midRampY).toBeGreaterThan(0.01);
    expect(midRampY).toBeLessThan(swY - 0.01);

    // Roadway asphalt sits strictly at 0.0.
    expect(getGroundHeightAtXZ(0, swHalf + CURB_RAMP_WIDTH_M + 0.1, DEFAULT_CITY_CONFIG)).toBe(0);
    expect(getGroundHeightAtXZ(0, 19, DEFAULT_CITY_CONFIG)).toBe(0);
  });

  it('avoids prop oscillation via multi-lane look-ahead and excludes roadway parked cars from sidewalk obstacles', () => {
    const obstacles = buildCellSidewalkObstacles(DEFAULT_CITY_CONFIG, 0, 0);
    const swHalf = getSidewalkExtent(DEFAULT_CITY_CONFIG) * 0.5;
    // Every sidewalk obstacle should lie inside the sidewalk band (not roadway parked cars).
    for (const ob of obstacles) {
      expect(Math.max(Math.abs(ob.x), Math.abs(ob.z))).toBeLessThanOrEqual(swHalf + 0.05);
    }

    const sim = new PedestrianSimulation(DEFAULT_CITY_CONFIG, {
      maxCount: 2,
      crossingProbability: 0,
      idleProbability: 0,
    });
    sim.syncCells(activeGrid(0, 0, 1));
    const ped = sim.debugSpawnAt(-5, getSidewalkLaneOffset(DEFAULT_CITY_CONFIG), 0, 1)!;
    let flips = 0;
    let prevDir = ped.dirSign;
    for (let i = 0; i < 180; i++) {
      sim.update(0, 2.0, 14, 0.05);
      if (ped.dirSign !== prevDir) {
        flips += 1;
        prevDir = ped.dirSign;
      }
    }
    // Smooth lane avoidance should prevent rapid back-and-forth ping-ponging.
    expect(flips).toBeLessThanOrEqual(2);
  });

  it('matches Walk animation playback rate to measured GLB stride speed', () => {
    const clipSpeed = PEDESTRIAN_WALK_CLIP_STRIDE_M / PEDESTRIAN_WALK_CLIP_DURATION_S;
    expect(computeWalkPlaybackRate(clipSpeed)).toBeCloseTo(1.0, 3);
    expect(computeWalkPlaybackRate(clipSpeed * 0.8)).toBeCloseTo(0.8, 3);
    expect(computeWalkPlaybackRate(clipSpeed * 1.4)).toBeCloseTo(1.4, 3);
    expect(computeWalkPlaybackRate(0)).toBe(0.55);
    expect(computeWalkPlaybackRate(10)).toBe(1.85);
  });

  it('spawns new pedestrians after speeding strictly in the outer ring with smooth fade-in', () => {
    const sim = new PedestrianSimulation(DEFAULT_CITY_CONFIG, {
      maxCount: 16,
      spawnRadiusM: 68,
      despawnRadiusM: 84,
    });
    sim.syncCells(activeGrid(0, 0, 3));
    sim.update(0, 2.0, 0, 0.016); // initial populate

    // Speed far forward to (0, 2, 190) — all old pedestrians despawn, new ones must spawn in outer ring.
    sim.syncCells(activeGrid(0, 5, 3));
    sim.update(0, 2.0, 190, 0.016);

    const spawned = sim.getEntities().filter((e) => e.active);
    expect(spawned.length).toBeGreaterThan(0);
    for (const p of spawned) {
      const distXZ = Math.hypot(p.x - 0, p.z - 190);
      expect(distXZ).toBeGreaterThanOrEqual(33.9);
      expect(distXZ).toBeLessThanOrEqual(68.1);
      expect(p.fade).toBeLessThan(1.0);
    }

    // Advance 0.6s -> all newly spawned pedestrians have smoothly eased in to fade === 1.0.
    for (let i = 0; i < 15; i++) sim.update(0, 2.0, 190, 0.04);
    for (const p of sim.getEntities().filter((e) => e.active)) {
      expect(p.fade).toBeCloseTo(1.0, 3);
    }
  });
});

describe('PHYS_Pedestrian Jolt ragdoll integration', () => {
  it('verifies 15-body capsule contract matches 72.2 kg total mass', () => {
    expect(PEDESTRIAN_RAGDOLL_CONTRACT).toHaveLength(15);
    expect(PEDESTRIAN_RAGDOLL_TOTAL_MASS_KG).toBeCloseTo(72.2, 2);
  });

  it('spawns articulated ragdolls, respects cap, tumbles in Jolt, and cleans up on reset/dispose', async () => {
    const jolt = await JoltPhysicsWorld.create(DEFAULT_CITY_CONFIG);
    try {
      CITY_CONFIG.pedestrians.maxRagdolls = 2;

      const baseImpact = {
        impactPointY: 0.75,
        launchVelX: 2.0,
        launchVelY: 4.5,
        launchVelZ: 10.0,
        angVelX: -4.0,
        angVelY: 0.5,
        angVelZ: 1.0,
      };

      expect(jolt.spawnRagdoll(101, 19, 0.15, 22, 0, baseImpact)).toBe(true);
      expect(jolt.getRagdollCount()).toBe(1);
      expect(jolt.getRagdollBodyCount()).toBe(15);

      const p0 = new THREE.Vector3();
      const q0 = new THREE.Quaternion();
      expect(jolt.getRagdollRootPose(101, p0, q0)).toBe(true);
      const startZ = p0.z;

      // Step physics 0.5s: ragdoll launches forward (+Z) and stays above ground (y >= 0).
      const zeroInput = { throttle: 0, brake: 0, steer: 0, handbrake: 0, reverse: false };
      for (let i = 0; i < 30; i++) jolt.step(1 / 60, zeroInput);
      expect(jolt.getRagdollRootPose(101, p0, q0)).toBe(true);
      expect(p0.z).toBeGreaterThan(startZ + 1.0);
      expect(p0.y).toBeGreaterThan(-0.2);

      // Spawn 2 more ragdolls -> cap of 2 recycles oldest (101).
      expect(jolt.spawnRagdoll(102, 19, 0.15, 26, 0, baseImpact)).toBe(true);
      expect(jolt.spawnRagdoll(103, 19, 0.15, 30, 0, baseImpact)).toBe(true);
      expect(jolt.getRagdollCount()).toBe(2);
      expect(jolt.getRagdollBodyCount()).toBe(30);
      expect(jolt.getRagdollRootPose(101, p0, q0)).toBe(false);

      // Reset clears all ragdolls and bodies cleanly.
      jolt.resetDynamicProps();
      expect(jolt.getRagdollCount()).toBe(0);
      expect(jolt.getRagdollBodyCount()).toBe(0);
    } finally {
      jolt.dispose();
    }
  });

  it('allows fast ragdolls to break trash bins via the breakable-prop system while respecting thresholds', async () => {
    const jolt = await JoltPhysicsWorld.create(DEFAULT_CITY_CONFIG);
    try {
      jolt.resetToNearestLane(19, 19, 0, 0);
      const cell = generateCell(0, 0, DEFAULT_CITY_CONFIG);
      const swExtent = getSidewalkExtent(DEFAULT_CITY_CONFIG);
      const props = computeCellStreetProps(cell.building.seed, swExtent);
      expect(props.trashBins.length).toBeGreaterThan(0);

      const bin = props.trashBins[0];
      const binX = cell.centerX + bin.x;
      const binZ = cell.centerZ + bin.z;
      const zeroInput = { throttle: 0, brake: 0, steer: 0, handbrake: 0, reverse: false };

      // Slow ragdoll below threshold must NOT break the trash bin.
      CITY_CONFIG.driving.breakablePropsEnabled = true;
      CITY_CONFIG.pedestrians.ragdollPropBreakSpeedMs = 5.5;
      const threshold = CITY_CONFIG.pedestrians.ragdollPropBreakSpeedMs * BREAKABLE_PROP_SPECS.trashBin.speedThresholdMult;
      expect(threshold).toBeCloseTo(3.575, 3);

      jolt.spawnRagdoll(201, binX, 0.15, binZ - 1.4, 0, {
        impactPointY: 0.7,
        launchVelX: 0,
        launchVelY: 0.5,
        launchVelZ: 1.5,
        angVelX: 0,
        angVelY: 0,
        angVelZ: 0,
      });
      for (let i = 0; i < 45; i++) jolt.step(1 / 60, zeroInput);
      expect(jolt.getBrokenPropCount()).toBe(0);
      jolt.removeRagdoll(201);

      // Fast ragdoll aimed straight at the trash bin breaks it through the shared system.
      jolt.spawnRagdoll(202, binX, 0.15, binZ - 1.6, 0, {
        impactPointY: 0.65,
        launchVelX: 0,
        launchVelY: 1.2,
        launchVelZ: 16.0,
        angVelX: -3.0,
        angVelY: 0,
        angVelZ: 0,
      });
      for (let i = 0; i < 45; i++) jolt.step(1 / 60, zeroInput);
      expect(jolt.getBrokenPropCount()).toBeGreaterThanOrEqual(1);
    } finally {
      jolt.dispose();
    }
  });

  it('spawns ragdoll capsules above ground with differential limb follow-through transforms', async () => {
    const jolt = await JoltPhysicsWorld.create(DEFAULT_CITY_CONFIG);
    try {
      const rootY = STREET_ELEVATION.sidewalkHeight;
      expect(
        jolt.spawnRagdoll(301, 19, rootY, 20, 0, {
          impactPointY: rootY + 0.72,
          launchVelX: 1.0,
          launchVelY: 4.0,
          launchVelZ: 12.0,
          angVelX: -5.0,
          angVelY: 0.6,
          angVelZ: 0.8,
        }),
      ).toBe(true);

      const pos = Array.from({ length: 15 }, () => new THREE.Vector3());
      const quat = Array.from({ length: 15 }, () => new THREE.Quaternion());
      expect(jolt.getRagdollBodyTransforms(301, pos, quat)).toBe(true);

      // No capsule center may spawn penetrating below the sidewalk surface.
      for (let i = 0; i < PEDESTRIAN_RAGDOLL_CONTRACT.length; i++) {
        expect(pos[i].y).toBeGreaterThanOrEqual(rootY + PEDESTRIAN_RAGDOLL_CONTRACT[i].radiusM - 1e-4);
      }

      const startHeadY = pos[2].y;
      const startHandZ = pos[5].z;
      const zeroInput = { throttle: 0, brake: 0, steer: 0, handbrake: 0, reverse: false };
      for (let i = 0; i < 20; i++) jolt.step(1 / 60, zeroInput);

      expect(jolt.getRagdollBodyTransforms(301, pos, quat)).toBe(true);
      // Limbs move forward and articulate (pelvis/torso and distal hand travel distinctly).
      expect(pos[5].z).toBeGreaterThan(startHandZ + 0.5);
      expect(Math.abs(pos[2].y - startHeadY)).toBeGreaterThan(0.05);
    } finally {
      jolt.dispose();
    }
  });
});
