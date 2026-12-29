import { describe, expect, it, beforeEach } from 'vitest';
import * as THREE from 'three';
import {
  CarSoftBody,
  SOFT_BODY_NODE_COUNT,
  SOFT_BODY_WHEEL_REST_CENTERS,
  computeDirectionalImpactRay,
  type TestImpactFace,
} from '../src/vehicle/carSoftBody';
import { computeOmniDirectionalImpact } from '../src/physics/joltWorld';
import { CITY_CONFIG, SOFTNESS_PRESETS, applySoftnessPreset, resetCityConfig } from '../src/config/cityConfig';
import {
  COLLAPSIBLES_STORAGE_KEY,
  loadCollapsibleStates,
  pruneCollapsibleStates,
  saveCollapsibleStates,
} from '../src/debug/collapsibleState';

function createMockStorage(initial: Record<string, string> = {}): Storage {
  const data = new Map<string, string>(Object.entries(initial));
  return {
    get length() {
      return data.size;
    },
    clear() {
      data.clear();
    },
    getItem(key: string) {
      return data.has(key) ? (data.get(key) as string) : null;
    },
    key(index: number) {
      return Array.from(data.keys())[index] ?? null;
    },
    removeItem(key: string) {
      data.delete(key);
    },
    setItem(key: string, value: string) {
      data.set(key, String(value));
    },
  };
}

describe('CarSoftBody (45-node elasto-plastic cage)', () => {
  beforeEach(() => {
    resetCityConfig();
  });

  it('ignores gentle impacts below minImpactSpeedKmh and stays asleep', () => {
    const geom = new THREE.BoxGeometry(1.85, 1.35, 4.65, 2, 2, 4);
    const soft = new CarSoftBody(geom);

    expect(SOFT_BODY_NODE_COUNT).toBe(45);
    expect(soft.telemetry.active).toBe(false);

    soft.injectImpact(0.7, 0.5, 2.2, 0, 0, -1, CITY_CONFIG.softBody.minImpactSpeedKmh - 1);
    expect(soft.step(1 / 60)).toBe(false);
    expect(soft.telemetry.active).toBe(false);
    expect(soft.telemetry.damagePct).toBe(0);
    for (let i = 0; i < soft.plasticOffset.length; i++) {
      expect(soft.plasticOffset[i]).toBe(0);
    }
    geom.dispose();
  });

  it('wakes on heavy impact, yields permanent plastic dent, clamps to maxDent, sleeps, and repairs cleanly', () => {
    const geom = new THREE.BoxGeometry(1.85, 1.35, 4.65, 2, 2, 4);
    const posAttr = geom.getAttribute('position') as THREE.BufferAttribute;
    const restCopy = new Float32Array(posAttr.array as Float32Array);

    const soft = new CarSoftBody(geom);
    soft.injectTestCornerImpact();
    expect(soft.telemetry.active).toBe(false); // telemetry updates on step()

    let ranSteps = 0;
    let wokeOnce = false;
    for (let i = 0; i < 360; i++) {
      const stepped = soft.step(1 / 60);
      if (stepped) {
        wokeOnce = true;
        ranSteps++;
      } else if (wokeOnce) {
        break;
      }
    }

    expect(wokeOnce).toBe(true);
    expect(ranSteps).toBeGreaterThan(5);
    expect(soft.telemetry.active).toBe(false); // settled back to sleep
    expect(soft.telemetry.damagePct).toBeGreaterThan(0);

    // Verify permanent plastic dent exists and stays clamped within maxDent (bumper max 0.34m * scale)
    let maxPlasticMag = 0;
    for (let n = 0; n < SOFT_BODY_NODE_COUNT; n++) {
      const i3 = n * 3;
      const mag = Math.hypot(
        soft.plasticOffset[i3],
        soft.plasticOffset[i3 + 1],
        soft.plasticOffset[i3 + 2],
      );
      if (mag > maxPlasticMag) maxPlasticMag = mag;
    }
    expect(maxPlasticMag).toBeGreaterThan(0.01);
    expect(maxPlasticMag).toBeLessThanOrEqual(0.35 * CITY_CONFIG.softBody.maxDentScale * CITY_CONFIG.softBody.highSpeedDentCapBoost);

    // Verify vertices actually deformed
    let movedVerts = 0;
    const deformed = posAttr.array as Float32Array;
    for (let i = 0; i < deformed.length; i++) {
      if (Math.abs(deformed[i] - restCopy[i]) > 1e-4) movedVerts++;
    }
    expect(movedVerts).toBeGreaterThan(0);

    // Repair restores exact rest vertices, clears damage, and resets lights
    soft.repair();
    expect(soft.telemetry.active).toBe(false);
    expect(soft.telemetry.damagePct).toBe(0);
    expect(soft.telemetry.lightsIntact).toEqual([true, true, true, true]);
    const restored = posAttr.array as Float32Array;
    for (let i = 0; i < restored.length; i++) {
      expect(restored[i]).toBe(restCopy[i]);
    }
    geom.dispose();
  });

  it('keeps widened wheel rest centers and restores zero wheel pose after Repair Car', () => {
    expect(SOFT_BODY_WHEEL_REST_CENTERS.map((c) => c[0])).toEqual([-0.905, 0.905, -0.905, 0.905]);
    const geom = new THREE.BoxGeometry(1.85, 1.35, 4.65, 2, 2, 4);
    const soft = new CarSoftBody(geom, -0.833);
    const pose = { x: 0, y: 0, z: 0, toe: 0, camber: 0, wobble: 0 };
    const [wx, wy, wz] = SOFT_BODY_WHEEL_REST_CENTERS[0];
    soft.sampleWheelPose(wx, wz, pose);
    expect(pose.x).toBe(0);
    expect(pose.y).toBe(0);
    expect(pose.z).toBe(0);

    soft.injectImpact(wx, wy, wz, 1.0, 0.0, 0.0, 120);
    for (let i = 0; i < 150; i++) soft.step(1 / 60);
    soft.sampleWheelPose(wx, wz, pose);
    expect(Math.hypot(pose.x, pose.y, pose.z)).toBeGreaterThan(0.001);

    soft.repair();
    soft.sampleWheelPose(wx, wz, pose);
    expect(pose.x).toBe(0);
    expect(pose.y).toBe(0);
    expect(pose.z).toBe(0);
    geom.dispose();
  });

  it('skins multiple bound geometries (opaque chassis + transparent glass) and repairs both together', () => {
    const chassis = new THREE.BoxGeometry(1.85, 1.35, 4.65, 2, 2, 4);
    const glass = new THREE.PlaneGeometry(1.2, 0.7, 2, 2);
    glass.translate(0, 1.0, 1.35);
    const chassisRest = new Float32Array(chassis.getAttribute('position').array as Float32Array);
    const glassRest = new Float32Array(glass.getAttribute('position').array as Float32Array);
    const soft = new CarSoftBody([chassis, glass], -0.833);

    soft.injectImpact(0.75, 0.58, 2.28, -0.35, 0.0, -0.94, 120);
    for (let i = 0; i < 180; i++) soft.step(1 / 60);

    const chassisPos = chassis.getAttribute('position').array as Float32Array;
    const glassPos = glass.getAttribute('position').array as Float32Array;
    let chassisMoved = 0;
    let glassMoved = 0;
    for (let i = 0; i < chassisRest.length; i++) {
      if (Math.abs(chassisPos[i] - chassisRest[i]) > 1e-4) chassisMoved++;
    }
    for (let i = 0; i < glassRest.length; i++) {
      if (Math.abs(glassPos[i] - glassRest[i]) > 1e-4) glassMoved++;
    }
    expect(chassisMoved).toBeGreaterThan(0);
    expect(glassMoved).toBeGreaterThan(0);

    soft.repair();
    for (let i = 0; i < chassisRest.length; i++) expect(chassisPos[i]).toBeCloseTo(chassisRest[i], 4);
    for (let i = 0; i < glassRest.length; i++) expect(glassPos[i]).toBeCloseTo(glassRest[i], 4);
    expect(soft.telemetry.lightsIntact).toEqual([true, true, true, true]);
    chassis.dispose();
    glass.dispose();
  });

  it('scales non-linearly with speedExponent so 140 km/h crumples dramatically deeper than 25 km/h', () => {
    const geomLow = new THREE.BoxGeometry(1.85, 1.35, 4.65, 2, 2, 4);
    const geomHigh = new THREE.BoxGeometry(1.85, 1.35, 4.65, 2, 2, 4);
    const softLow = new CarSoftBody(geomLow);
    const softHigh = new CarSoftBody(geomHigh);

    applySoftnessPreset('soft');
    softLow.injectImpact(0.75, 0.58, 2.28, -0.22, 0, -0.975, 25);
    softHigh.injectTestHighSpeedImpact();

    for (let i = 0; i < 240; i++) {
      softLow.step(1 / 60);
      softHigh.step(1 / 60);
    }

    expect(softHigh.telemetry.damagePct).toBeGreaterThan(softLow.telemetry.damagePct * 3);
    geomLow.dispose();
    geomHigh.dispose();
  });

  it('enforces monotonic lattice anti-inversion at 220 km/h under Tin Can (Extreme)', () => {
    const geom = new THREE.BoxGeometry(1.85, 1.35, 4.65, 2, 2, 4);
    const soft = new CarSoftBody(geom);
    applySoftnessPreset('tin-can');

    soft.injectImpact(0.75, 0.58, 2.28, -0.45, 0, -0.89, 220);
    soft.injectImpact(-0.75, 0.58, -2.28, 0.45, 0, 0.89, 220);

    for (let i = 0; i < 240; i++) {
      soft.step(1 / 60);
    }

    // Check Z monotonic order outward from cabin (iz=2) and X centerline guard for all tiers.
    const idx = (ix: number, iy: number, iz: number) => ((iz * 3 + iy) * 3 + ix) * 3;
    for (let iy = 0; iy < 3; iy++) {
      for (let ix = 0; ix < 3; ix++) {
        const z = (iz: number) => soft.restPos[idx(ix, iy, iz) + 2] + soft.plasticOffset[idx(ix, iy, iz) + 2];
        expect(z(4)).toBeGreaterThanOrEqual(z(3) + 0.279);
        expect(z(3)).toBeGreaterThanOrEqual(z(2) + 0.279);
        expect(z(1)).toBeLessThanOrEqual(z(2) - 0.279);
        expect(z(0)).toBeLessThanOrEqual(z(1) - 0.279);
      }
      for (let iz = 0; iz < 5; iz++) {
        const xL = soft.restPos[idx(0, iy, iz)] + soft.plasticOffset[idx(0, iy, iz)];
        const xR = soft.restPos[idx(2, iy, iz)] + soft.plasticOffset[idx(2, iy, iz)];
        expect(xL).toBeLessThanOrEqual(-0.179);
        expect(xR).toBeGreaterThanOrEqual(0.179);
      }
    }
    geom.dispose();
  });

  it('applies all 4 softness presets cleanly to CITY_CONFIG.softBody', () => {
    expect(SOFTNESS_PRESETS.map((p) => p.id)).toEqual(['stiff', 'realistic', 'soft', 'tin-can']);
    for (const preset of SOFTNESS_PRESETS) {
      applySoftnessPreset(preset.id);
      expect(CITY_CONFIG.softBody.softnessPreset).toBe(preset.id);
      expect(CITY_CONFIG.softBody.speedExponent).toBe(preset.values.speedExponent);
      expect(CITY_CONFIG.softBody.highSpeedDentCapBoost).toBe(preset.values.highSpeedDentCapBoost);
      expect(CITY_CONFIG.softBody.highSpeedRadiusBoost).toBe(preset.values.highSpeedRadiusBoost);
      expect(CITY_CONFIG.softBody.wheelDisplacementScale).toBe(preset.values.wheelDisplacementScale);
      expect(CITY_CONFIG.softBody.maxWheelShift).toBe(preset.values.maxWheelShift);
      expect(CITY_CONFIG.softBody.zoneCompliance).toEqual(preset.values.zoneCompliance);
    }
  });

  it('deforms all 6 faces inward with correct face labels (front, rear, left, right, roof, bottom)', () => {
    const cases: Array<{
      face: TestImpactFace;
      label: string;
      axis: 0 | 1 | 2;
      expectedSign: -1 | 1;
      nodeCheck: (ix: number, iy: number, iz: number) => boolean;
    }> = [
      { face: 'front', label: 'Front', axis: 2, expectedSign: -1, nodeCheck: (_x, _y, z) => z === 4 },
      { face: 'rear', label: 'Rear', axis: 2, expectedSign: 1, nodeCheck: (_x, _y, z) => z === 0 },
      { face: 'left', label: 'Left Side', axis: 0, expectedSign: -1, nodeCheck: (x, _y, _z) => x === 2 },
      { face: 'right', label: 'Right Side', axis: 0, expectedSign: 1, nodeCheck: (x, _y, _z) => x === 0 },
      { face: 'roof', label: 'Roof', axis: 1, expectedSign: -1, nodeCheck: (_x, y, _z) => y === 2 },
      { face: 'bottom', label: 'Underbody', axis: 1, expectedSign: 1, nodeCheck: (_x, y, _z) => y === 0 },
    ];

    applySoftnessPreset('soft');
    for (const c of cases) {
      const geom = new THREE.BoxGeometry(1.85, 1.35, 4.65, 2, 2, 4);
      const soft = new CarSoftBody(geom);
      soft.injectTestFaceImpact(c.face);
      for (let i = 0; i < 240; i++) soft.step(1 / 60);

      expect(soft.telemetry.lastImpact?.face).toBe(c.label);
      expect(soft.telemetry.lastImpact?.accepted).toBe(true);
      expect(soft.telemetry.damagePct).toBeGreaterThan(0);

      let maxInward = 0;
      for (let iz = 0; iz < 5; iz++) {
        for (let iy = 0; iy < 3; iy++) {
          for (let ix = 0; ix < 3; ix++) {
            if (!c.nodeCheck(ix, iy, iz)) continue;
            const i3 = ((iz * 3 + iy) * 3 + ix) * 3;
            const d = soft.plasticOffset[i3 + c.axis] * c.expectedSign;
            if (d > maxInward) maxInward = d;
          }
        }
      }
      expect(maxInward).toBeGreaterThan(0.02);
      geom.dispose();
    }
  });

  it('enforces 6-axis anti-inversion (X, Y, Z) under extreme 220 km/h all-face impacts', () => {
    const geom = new THREE.BoxGeometry(1.85, 1.35, 4.65, 2, 2, 4);
    const soft = new CarSoftBody(geom);
    applySoftnessPreset('tin-can');

    soft.injectImpact(0.0, 1.35, -0.1, 0, -1, 0, 220); // crush roof hard
    soft.injectImpact(0.0, 0.24, 0.2, 0, 1, 0, 220);   // slam floorpan hard
    soft.injectImpact(0.9, 0.78, 0.0, -1, 0, 0, 220);  // crush left side
    soft.injectImpact(-0.9, 0.78, 0.0, 1, 0, 0, 220);  // crush right side
    soft.injectImpact(0.0, 0.6, 2.3, 0, 0, -1, 220);   // crush front
    soft.injectImpact(0.0, 0.6, -2.3, 0, 0, 1, 220);   // crush rear

    for (let i = 0; i < 300; i++) soft.step(1 / 60);

    const idx = (ix: number, iy: number, iz: number) => ((iz * 3 + iy) * 3 + ix) * 3;
    for (let iz = 0; iz < 5; iz++) {
      for (let ix = 0; ix < 3; ix++) {
        const y = (iy: number) => soft.restPos[idx(ix, iy, iz) + 1] + soft.plasticOffset[idx(ix, iy, iz) + 1];
        expect(y(2)).toBeGreaterThanOrEqual(y(1) + 0.159);
        expect(y(0)).toBeLessThanOrEqual(y(1) - 0.159);
      }
    }
    geom.dispose();
  });

  it('produces identical inward normal & closing speed for carIsBody1 vs carIsBody2', () => {
    const base = {
      contactX: 0,
      contactY: 1.0,
      contactZ: 2.3,
      carPosX: 0,
      carPosY: 0.7,
      carPosZ: 0,
      carQuatX: 0,
      carQuatY: 0,
      carQuatZ: 0,
      carQuatW: 1,
      carLinVelX: 0,
      carLinVelY: 0,
      carLinVelZ: 20, // 72 km/h forward into static wall
      carAngVelX: 0,
      carAngVelY: 0,
      carAngVelZ: 0,
      otherPosX: 0,
      otherPosY: 1.0,
      otherPosZ: 3.0,
      otherLinVelX: 0,
      otherLinVelY: 0,
      otherLinVelZ: 0,
      otherAngVelX: 0,
      otherAngVelY: 0,
      otherAngVelZ: 0,
    };
    const asBody1 = computeOmniDirectionalImpact({
      ...base,
      carIsBody1: true,
      worldNormalX: 0,
      worldNormalY: 0,
      worldNormalZ: 1, // body1 -> body2
    });
    const asBody2 = computeOmniDirectionalImpact({
      ...base,
      carIsBody1: false,
      worldNormalX: 0,
      worldNormalY: 0,
      worldNormalZ: -1, // body1 -> body2 (flipped)
    });
    expect(asBody1.inwardZ).toBeCloseTo(-1, 5);
    expect(asBody2.inwardZ).toBeCloseTo(-1, 5);
    expect(asBody1.closingSpeedKmh).toBeCloseTo(72, 2);
    expect(asBody2.closingSpeedKmh).toBeCloseTo(72, 2);
  });
});

describe('Debug Menu collapsibleState persistence', () => {
  it('returns empty map when missing or malformed', () => {
    expect(loadCollapsibleStates(createMockStorage())).toEqual({});
    expect(
      loadCollapsibleStates(createMockStorage({ [COLLAPSIBLES_STORAGE_KEY]: '{not-json' })),
    ).toEqual({});
    expect(
      loadCollapsibleStates(createMockStorage({ [COLLAPSIBLES_STORAGE_KEY]: '[true,false]' })),
    ).toEqual({});
    expect(
      loadCollapsibleStates(createMockStorage({ [COLLAPSIBLES_STORAGE_KEY]: '42' })),
    ).toEqual({});
  });

  it('round-trips boolean section states and ignores non-boolean entries', () => {
    const store = createMockStorage();
    saveCollapsibleStates({ lighting: true, softBody: false, 'driving.softBody.zones': true }, store);
    expect(loadCollapsibleStates(store)).toEqual({
      lighting: true,
      softBody: false,
      'driving.softBody.zones': true,
    });

    store.setItem(
      COLLAPSIBLES_STORAGE_KEY,
      JSON.stringify({ lighting: true, bad: 'yes', num: 1, softBody: false }),
    );
    expect(loadCollapsibleStates(store)).toEqual({ lighting: true, softBody: false });
  });

  it('handles throwing Storage gracefully without crashing', () => {
    const throwingStore: Storage = {
      length: 0,
      clear() {
        throw new Error('denied');
      },
      getItem() {
        throw new Error('denied');
      },
      key() {
        return null;
      },
      removeItem() {
        throw new Error('denied');
      },
      setItem() {
        throw new Error('quota');
      },
    };
    expect(loadCollapsibleStates(throwingStore)).toEqual({});
    expect(() => saveCollapsibleStates({ lighting: true }, throwingStore)).not.toThrow();
  });

  it('prunes obsolete collapsible IDs silently while preserving valid keys', () => {
    const valid = new Set(['lighting', 'softBody', 'driving.softBody.tester']);
    const { pruned, removedCount } = pruneCollapsibleStates(
      { lighting: true, oldRemovedPanel: true, 'driving.softBody.tester': false, staleKey: false },
      valid,
    );
    expect(removedCount).toBe(2);
    expect(pruned).toEqual({ lighting: true, 'driving.softBody.tester': false });
  });

  it('projects spherical azimuth/elevation rays onto the exact outer hull surface', () => {
    const front = computeDirectionalImpactRay(0, 0, 0);
    expect(front.contactZ).toBeCloseTo(2.34, 3);
    expect(front.inwardZ).toBeCloseTo(-1, 4);

    const rear = computeDirectionalImpactRay(180, 0, 0);
    expect(rear.contactZ).toBeCloseTo(-2.34, 3);
    expect(rear.inwardZ).toBeCloseTo(1, 4);

    const right = computeDirectionalImpactRay(90, 0, 1.1);
    expect(right.contactX).toBeCloseTo(-0.90, 3);
    expect(right.contactZ).toBeCloseTo(1.1, 3);
    expect(right.inwardX).toBeCloseTo(1, 4);

    const left = computeDirectionalImpactRay(-90, 0, -1.0);
    expect(left.contactX).toBeCloseTo(0.90, 3);
    expect(left.contactZ).toBeCloseTo(-1.0, 3);
    expect(left.inwardX).toBeCloseTo(-1, 4);

    const roof = computeDirectionalImpactRay(0, 90, -0.1);
    expect(roof.contactY).toBeCloseTo(1.34, 3);
    expect(roof.inwardY).toBeCloseTo(-1, 4);

    const bottom = computeDirectionalImpactRay(0, -90, 0.2);
    expect(bottom.contactY).toBeCloseTo(0.22, 3);
    expect(bottom.inwardY).toBeCloseTo(1, 4);
  });
});
