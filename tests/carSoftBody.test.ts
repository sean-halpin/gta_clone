import { describe, expect, it, beforeEach } from 'vitest';
import * as THREE from 'three';
import { CarSoftBody, SOFT_BODY_NODE_COUNT } from '../src/vehicle/carSoftBody';
import { CITY_CONFIG, resetCityConfig } from '../src/config/cityConfig';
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
    expect(maxPlasticMag).toBeLessThanOrEqual(0.35 * CITY_CONFIG.softBody.maxDentScale);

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
