import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import {
  CinematicFlybyController,
  buildAvenueFlybyWaypoints,
} from '../src/camera/cinematicFlyby';
import { CITY_CONFIG, serializeCityConfig } from '../src/config/cityConfig';
import { DEFAULT_CITY_CONFIG, getCellSize } from '../src/world/config';

describe('cinematicFlyby', () => {
  it('builds collision-free 3-stage waypoints down the avenue centerline', () => {
    const waypoints = buildAvenueFlybyWaypoints(DEFAULT_CITY_CONFIG, 115, 2.6);
    const avenueX = getCellSize(DEFAULT_CITY_CONFIG) * 0.5;

    expect(waypoints.length).toBeGreaterThanOrEqual(6);
    expect(waypoints[0].y).toBe(115);

    // Every waypoint (including start & rooftop reveal) stays strictly along the street centerline.
    for (let i = 0; i < waypoints.length; i++) {
      expect(waypoints[i].x).toBeCloseTo(avenueX, 2);
    }
    expect(waypoints[waypoints.length - 2].y).toBeCloseTo(2.6, 2);
  });

  it('animates the camera along the spline and restores user camera on stop', () => {
    const camera = new THREE.PerspectiveCamera(70, 16 / 9, 0.5, 500);
    camera.position.set(12, 34, 56);
    const originalPos = camera.position.clone();

    const fakeRenderer = { domElement: {} } as unknown as THREE.WebGLRenderer;
    const flyby = new CinematicFlybyController(camera, fakeRenderer, DEFAULT_CITY_CONFIG);

    flyby.start(false);
    expect(flyby.isActive()).toBe(true);
    expect(camera.position.y).toBeCloseTo(CITY_CONFIG.flyby.startAltitude, 1);

    // Advance halfway through the flyby
    for (let i = 0; i < 9; i++) {
      flyby.update(1.0);
    }
    expect(camera.position.y).toBeLessThan(CITY_CONFIG.flyby.startAltitude);

    flyby.stop();
    expect(flyby.isActive()).toBe(false);
    expect(camera.position.distanceTo(originalPos)).toBeCloseTo(0, 4);

    // Config serializes cleanly via Dump JSON
    const parsed = JSON.parse(serializeCityConfig());
    expect(parsed.flyby.durationSeconds).toBe(18);
    expect(parsed.flyby.startAltitude).toBe(115);
    expect(parsed.flyby.streetAltitude).toBe(2.6);
    expect(parsed.flyby.aspectPreset).toBe('reels-9-16');
    expect(parsed.flyby.reelsWidth).toBe(1080);
    expect(parsed.flyby.reelsHeight).toBe(1920);
    expect(parsed.flyby.reelsFov).toBe(68);
    expect(parsed.flyby.recordFps).toBe(60);
    expect(parsed.flyby.videoBitrateMbps).toBe(16);
  });
});
