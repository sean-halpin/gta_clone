import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import { DEFAULT_CITY_CONFIG } from '../src/world/config';
import { HorizonImpostorManager } from '../src/world/horizonImpostors';

describe('HorizonImpostorManager', () => {
  it('renders a 1-draw-call far-horizon skyline ring and excludes active full-detail chunks', () => {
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

    // Shader includes synchronized height-aware asymptotic atmospheric perspective.
    expect(manager.material.fragmentShader).toContain('uHeightFogFalloff');
    expect(manager.material.fragmentShader).toContain('uMaxMidFogOpacity');
    expect(manager.material.fragmentShader).toContain('outerFade');

    manager.dispose();
  });
});
