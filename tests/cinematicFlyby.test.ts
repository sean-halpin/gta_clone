import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import { buildFourActFlybyRoute, CinematicFlybyController } from '../src/camera/cinematicFlyby';
import { CITY_CONFIG, serializeCityConfig } from '../src/config/cityConfig';
import { CityCellBuilder } from '../src/world/cityBuilder';
import { generateCell } from '../src/world/cityLayout';
import { DEFAULT_CITY_CONFIG, getCellSize } from '../src/world/config';

const fakeRenderer = { domElement: {} } as unknown as THREE.WebGLRenderer;

describe('cinematicFlyby', () => {
  it('clears generated building envelopes across all four acts and reaches localPeak + 100m', () => {
    const config = DEFAULT_CITY_CONFIG;
    const block = getCellSize(config);
    const builder = new CityCellBuilder(config);
    const bounds: THREE.Box3[] = [];
    for (let x = -2; x <= 2; x++) {
      for (let z = -2; z <= 2; z++) {
        const cellData = generateCell(x, z, config);
        if (cellData.isPark) continue;
        const cell = builder.build(cellData);
        cell.updateMatrixWorld(true);
        const building = cell.children.find(child => child.name.startsWith('manhattan-'));
        if (building) bounds.push(new THREE.Box3().setFromObject(building));
        builder.disposeCell(cell);
      }
    }
    builder.dispose();

    const camera = new THREE.PerspectiveCamera(60, 16 / 9, 0.5, 2500);
    const flyby = new CinematicFlybyController(camera, fakeRenderer, config);
    flyby.start();

    const metrics = flyby.getRouteMetrics()!;
    expect(metrics.skylineTargetY).toBeCloseTo(
      metrics.localPeakRoofHeight + CITY_CONFIG.flyby.skylineHeightAboveRoofs,
      2,
    );
    expect(camera.position.y).toBeCloseTo(CITY_CONFIG.streetscape.sidewalkHeight + CITY_CONFIG.flyby.streetAltitude, 1);
    expect(camera.fov).toBeCloseTo(48, 0);

    let minClearance = Infinity;
    let sawWindowFov = false;
    let sawRoofLook = false;
    let sawSkylineFov = false;
    let act4YawSweepDeg = 0;
    let previousYaw: number | null = null;
    const aim = new THREE.Vector3();
    const samples = 800;
    const dt = CITY_CONFIG.flyby.durationSeconds / samples;
    for (let i = 1; i <= samples; i++) {
      expect(flyby.update(dt)).toBe(true);
      const u = i / samples;
      camera.getWorldDirection(aim);
      const yaw = Math.atan2(aim.x, -aim.z) * 180 / Math.PI;
      const pitch = Math.asin(THREE.MathUtils.clamp(aim.y, -1, 1)) * 180 / Math.PI;
      if (previousYaw !== null && u > 0.78) {
        let dYaw = yaw - previousYaw;
        if (dYaw > 180) dYaw -= 360;
        if (dYaw < -180) dYaw += 360;
        act4YawSweepDeg += dYaw;
      }
      previousYaw = yaw;
      if (i > samples * 0.3 && i < samples * 0.55 && camera.fov < 44) sawWindowFov = true;
      if (u > 0.6 && u < 0.78 && pitch < -20) sawRoofLook = true;
      if (i > samples * 0.85 && camera.fov > 52) sawSkylineFov = true;
      // Only test strict exterior clearance around blocks away from the start/end padding
      for (const box of bounds) {
        minClearance = Math.min(minClearance, box.distanceToPoint(camera.position));
      }
    }

    expect(minClearance).toBeGreaterThan(2);
    expect(CITY_CONFIG.lighting.cameraNear).toBeLessThan(minClearance);
    expect(sawWindowFov).toBe(true);
    expect(sawRoofLook).toBe(true);
    expect(sawSkylineFov).toBe(true);
    expect(act4YawSweepDeg).toBeGreaterThanOrEqual(100);
    expect(camera.position.y).toBeCloseTo(metrics.skylineTargetY, 0);
    expect(block).toBeGreaterThan(0);
    flyby.dispose();
  });

  it('starts alongside a different hero building than the origin pick', () => {
    expect(CITY_CONFIG.flyby.heroSeedOffset).toBe(1);
    const defaultRoute = buildFourActFlybyRoute(DEFAULT_CITY_CONFIG, CITY_CONFIG.flyby);
    const originRoute = buildFourActFlybyRoute(DEFAULT_CITY_CONFIG, {
      ...CITY_CONFIG.flyby,
      heroSeedOffset: 0,
    });
    expect([defaultRoute.heroCx, defaultRoute.heroCz]).not.toEqual([originRoute.heroCx, originRoute.heroCz]);
  });

  it('supports pause, resume, seek, act readout, and restores camera on stop', () => {
    const camera = new THREE.PerspectiveCamera(60, 16 / 9, 0.5, 500);
    camera.position.set(12, 34, 56);
    camera.lookAt(12, 30, 20);
    const originalPos = camera.position.clone();
    const originalQuat = camera.quaternion.clone();
    const originalFov = camera.fov;

    const flyby = new CinematicFlybyController(camera, fakeRenderer, DEFAULT_CITY_CONFIG);
    flyby.seek(0.05);
    expect(flyby.getCurrentAct().name).toBe('Street / Storefronts');
    expect(flyby.isPaused()).toBe(true);

    flyby.seek(0.4);
    expect(flyby.getCurrentAct().name).toBe('Window Climb');

    flyby.seek(0.65);
    expect(flyby.getCurrentAct().name).toBe('Rooftop Crest');

    flyby.seek(0.88);
    expect(flyby.getCurrentAct().name).toBe('Skyline +100m');

    flyby.resume();
    expect(flyby.isPaused()).toBe(false);
    flyby.stop();
    expect(flyby.isActive()).toBe(false);
    expect(camera.position.equals(originalPos)).toBe(true);
    expect(camera.quaternion.equals(originalQuat)).toBe(true);
    expect(camera.fov).toBe(originalFov);
  });

  it('serializes the 4-act drone defaults alongside its recording settings', () => {
    const { flyby } = JSON.parse(serializeCityConfig());
    expect(flyby).toMatchObject({
      durationSeconds: 32,
      skylineHeightAboveRoofs: 100,
      streetAltitude: 2.0,
      storefrontStandoff: 4.5,
      windowClimbStandoff: 10.0,
      fovBreathing: true,
      maxBankDeg: 2.0,
      heroSeedOffset: 1,
      aspectPreset: 'reels-9-16',
      reelsWidth: 1080,
      reelsHeight: 1920,
      reelsFov: 68,
      recordFps: 60,
      videoBitrateMbps: 16,
    });
  });
});
