import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import { DEFAULT_CITY_CONFIG } from '../src/world/config';
import { HorizonImpostorManager } from '../src/world/horizonImpostors';
import { InfiniteGroundPlane } from '../src/world/infiniteGround';

describe('HorizonImpostorManager & InfiniteGroundPlane', () => {
  it('renders a 1-draw-call far-horizon skyline ring with style shaders and complementary Bayer handoff', () => {
    const manager = new HorizonImpostorManager(DEFAULT_CITY_CONFIG);
    const activeKeys = new Set<string>(['0,0', '1,0', '-1,0', '0,1', '0,-1']);

    const updated = manager.update(0, 0, activeKeys, true);
    expect(updated).toBe(true);
    expect(manager.mesh).toBeInstanceOf(THREE.InstancedMesh);
    expect(manager.mesh.castShadow).toBe(false);
    expect(manager.mesh.count).toBeGreaterThan(500);
    expect(manager.mesh.count).toBeLessThanOrEqual(14000);

    // Zero per-frame work when camera stays inside the same chunk coordinate.
    expect(manager.update(2, 2, activeKeys, false)).toBe(false);

    // Shader includes synchronized height-aware haze, outer feather, dark roofs, and Bayer cross-dissolve.
    expect(manager.material.fragmentShader).toContain('uHeightFogFalloff');
    expect(manager.material.fragmentShader).toContain('uMaxMidFogOpacity');
    expect(manager.material.fragmentShader).toContain('outerFade');
    expect(manager.material.fragmentShader).toContain('bayer4x4');
    expect(manager.material.fragmentShader).toContain('isRoof');

    manager.dispose();
  });

  it('creates a 2-triangle infinite procedural ground plane seated cleanly below 3D roads', () => {
    const ground = new InfiniteGroundPlane(DEFAULT_CITY_CONFIG);
    expect(ground.mesh).toBeInstanceOf(THREE.Mesh);
    expect(ground.mesh.position.y).toBeCloseTo(-0.04, 3);
    expect(ground.material.polygonOffset).toBe(true);
    expect(ground.material.fragmentShader).toContain('fwidth');
    expect(ground.material.fragmentShader).toContain('yellowMask');
    expect(ground.material.fragmentShader).toContain('uFogDensity');

    ground.update(100, -150);
    expect(ground.mesh.position.y).toBeCloseTo(-0.04, 3);
    ground.dispose();
  });
});
