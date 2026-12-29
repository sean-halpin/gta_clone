import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import { POOLED_SPOTLIGHT_COUNT, StreetLightPool } from '../src/lighting/streetLightPool';

describe('StreetLightPool', () => {
  it('assigns 20 shadowless SpotLights with wide intersection reach at night and hides them in daytime', () => {
    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera(70, 16 / 9, 0.5, 500);
    camera.position.set(0, 10, 20);
    camera.lookAt(0, 0, -20);
    camera.updateMatrixWorld();

    const pool = new StreetLightPool(scene);
    expect(pool.lights.length).toBe(POOLED_SPOTLIGHT_COUNT);
    expect(POOLED_SPOTLIGHT_COUNT).toBe(20);
    for (const l of pool.lights) {
      expect(l.castShadow).toBe(false);
      expect(l.distance).toBe(44);
      expect(l.penumbra).toBeCloseTo(0.92, 2);
      expect(l.decay).toBeCloseTo(1.35, 2);
    }

    const lamps: THREE.Vector3[] = [];
    for (let i = 0; i < 30; i++) {
      lamps.push(new THREE.Vector3((i % 2 === 0 ? -6 : 6), 5.4, 15 - i * 5));
    }
    pool.setLampPositions(lamps);

    // Night: 20 nearest lamps are illuminated.
    pool.update(camera, 1000, 1.0, true);
    const activeNight = pool.lights.filter((l) => l.visible && l.intensity > 0);
    expect(activeNight.length).toBe(POOLED_SPOTLIGHT_COUNT);

    // Bright midday: streetlamps turn off cleanly.
    pool.update(camera, 2000, 0.0, true);
    const activeDay = pool.lights.filter((l) => l.visible);
    expect(activeDay.length).toBe(0);

    pool.dispose(scene);
  });
});
