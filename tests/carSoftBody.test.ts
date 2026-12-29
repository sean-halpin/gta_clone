import { describe, expect, it, beforeEach } from 'vitest';
import * as THREE from 'three';
import { CarSoftBody, SOFT_BODY_NODE_COUNT } from '../src/vehicle/carSoftBody';
import { CITY_CONFIG, SOFTNESS_PRESETS, applySoftnessPreset, resetCityConfig } from '../src/config/cityConfig';
import {
  COLLAPSIBLES_STORAGE_KEY,
  loadCollapsibleStates,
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
});
