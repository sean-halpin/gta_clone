import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import { CinematicFlybyController } from '../src/camera/cinematicFlyby';
import { CITY_CONFIG, serializeCityConfig } from '../src/config/cityConfig';
import { CityCellBuilder } from '../src/world/cityBuilder';
import { generateCell } from '../src/world/cityLayout';
import { DEFAULT_CITY_CONFIG, getCellSize } from '../src/world/config';

const fakeRenderer = { domElement: {} } as unknown as THREE.WebGLRenderer;

describe('cinematicFlyby', () => {
  it('clears generated building envelopes from skyline through the turn and two-block street run', () => {
    const config = DEFAULT_CITY_CONFIG;
    const block = getCellSize(config);
    const builder = new CityCellBuilder(config);
    const bounds: THREE.Box3[] = [];
    for (let x = -2; x <= 1; x++) {
      for (let z = 0; z <= 3; z++) {
        const cell = builder.build(generateCell(x, z, config));
        cell.updateMatrixWorld(true);
        const building = cell.children.find(child => child.name.startsWith('manhattan-'))!;
        bounds.push(new THREE.Box3().setFromObject(building));
        builder.disposeCell(cell);
      }
    }
    builder.dispose();

    const camera = new THREE.PerspectiveCamera();
    const flyby = new CinematicFlybyController(camera, fakeRenderer, config);
    flyby.start();
    expect(camera.position.y).toBe(140);

    const aim = new THREE.Vector3();
    let minClearance = Infinity;
    const samples = 2800;
    for (let i = 1; i <= samples; i++) {
      expect(flyby.update(CITY_CONFIG.flyby.durationSeconds / samples)).toBe(true);
      for (const box of bounds) {
        minClearance = Math.min(minClearance, box.distanceToPoint(camera.position));
      }
      if (i === samples * 0.44 || i === samples * 0.66) {
        // The middle of each shot points into the east facade of the adjacent block
        // at first-floor window height or ground-floor storefront height.
        camera.getWorldDirection(aim);
        expect(aim.x).toBeLessThan(-0.9);
        const distance = (config.buildingSize * 0.5 - camera.position.x) / aim.x;
        const hitY = camera.position.y + distance * aim.y;
        const hitZ = camera.position.z + distance * aim.z;
        if (i === samples * 0.44) {
          expect(hitY).toBeGreaterThan(5.15);
          expect(hitY).toBeLessThan(8.65);
          expect(Math.abs(hitZ - 2 * block)).toBeLessThan(config.buildingSize * 0.5);
        } else {
          expect(hitY).toBeGreaterThan(1.5);
          expect(hitY).toBeLessThan(3.2);
          expect(Math.abs(hitZ - block)).toBeLessThan(config.buildingSize * 0.5);
        }
      }
    }
    expect(minClearance).toBeGreaterThan(2);
    expect(camera.position.x).toBeCloseTo(block * 0.5 - 2 * block);
    expect(camera.position.y).toBeCloseTo(CITY_CONFIG.flyby.streetAltitude);
    expect(camera.position.z).toBeCloseTo(block * 0.5);
    expect(camera.getWorldDirection(aim).x).toBeCloseTo(-1);
    flyby.dispose();
  });

  it('renders the endpoint before restoring the user camera', () => {
    const camera = new THREE.PerspectiveCamera(70, 16 / 9, 0.5, 500);
    camera.position.set(12, 34, 56);
    camera.lookAt(12, 30, 20);
    const originalPos = camera.position.clone();
    const originalQuat = camera.quaternion.clone();
    const flyby = new CinematicFlybyController(camera, fakeRenderer, DEFAULT_CITY_CONFIG);
    flyby.start();
    expect(flyby.update(CITY_CONFIG.flyby.durationSeconds)).toBe(true);
    expect(camera.position.x).toBeCloseTo(-57);
    expect(flyby.update(1 / 60)).toBe(false);
    expect(flyby.isActive()).toBe(false);
    expect(camera.position.equals(originalPos)).toBe(true);
    expect(camera.quaternion.equals(originalQuat)).toBe(true);
  });

  it('serializes the updated route defaults alongside its recording settings', () => {
    const { flyby } = JSON.parse(serializeCityConfig());
    expect(flyby).toMatchObject({
      durationSeconds: 28,
      startAltitude: 140,
      streetAltitude: 2.6,
      aspectPreset: 'reels-9-16',
      reelsWidth: 1080,
      reelsHeight: 1920,
      reelsFov: 68,
      recordFps: 60,
      videoBitrateMbps: 16,
    });
  });
});
