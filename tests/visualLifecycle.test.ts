import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  DEFAULT_DESPAWN_FADE_DURATION_S,
  DEFAULT_SPAWN_FADE_DURATION_S,
  VISUAL_LIFECYCLE_GLSL,
  advanceFadeTowards,
  chooseLodTierWithHysteresis,
  computeOffscreenPreferenceScore,
  isPointInHorizontalFrustum,
  quantizedWorldThreshold,
  type CameraFrustumCone,
} from '../src/world/visualLifecycle';
import { DEFAULT_CITY_CONFIG } from '../src/world/config';
import { PedestrianSimulation } from '../src/characters/pedestrianSimulation';

describe('visualLifecycle helpers', () => {
  const cone: CameraFrustumCone = {
    camX: 0,
    camZ: 0,
    fwdX: 0,
    fwdZ: 1,
    cosHalfFov: Math.cos(Math.PI / 4), // 90 deg total horizontal FOV
  };

  it('classifies horizontal frustum visibility accurately with padding', () => {
    expect(isPointInHorizontalFrustum(0, 30, cone)).toBe(true);
    expect(isPointInHorizontalFrustum(0, -30, cone)).toBe(false);
    expect(isPointInHorizontalFrustum(29, 30, cone)).toBe(true);
    expect(isPointInHorizontalFrustum(40, 10, cone)).toBe(false);
    // Point just behind camera within padding radius counts as visible.
    expect(isPointInHorizontalFrustum(0, -0.5, cone, 1.2)).toBe(true);
  });

  it('scores behind-camera positions highest for off-screen spawn/despawn preference', () => {
    expect(computeOffscreenPreferenceScore(0, -25, cone)).toBeCloseTo(1.0, 5);
    expect(computeOffscreenPreferenceScore(25, 0, cone)).toBeCloseTo(0.5, 5);
    expect(computeOffscreenPreferenceScore(0, 25, cone)).toBeCloseTo(0.0, 5);
  });

  it('advances fades smoothly without overshoot', () => {
    let v = 0;
    v = advanceFadeTowards(v, 1, DEFAULT_SPAWN_FADE_DURATION_S * 0.5, DEFAULT_SPAWN_FADE_DURATION_S);
    expect(v).toBeCloseTo(0.5, 5);
    v = advanceFadeTowards(v, 1, DEFAULT_SPAWN_FADE_DURATION_S * 2, DEFAULT_SPAWN_FADE_DURATION_S);
    expect(v).toBe(1);
    v = advanceFadeTowards(v, 0, DEFAULT_DESPAWN_FADE_DURATION_S * 0.25, DEFAULT_DESPAWN_FADE_DURATION_S);
    expect(v).toBeCloseTo(0.75, 5);
    v = advanceFadeTowards(v, 0, 10, DEFAULT_DESPAWN_FADE_DURATION_S);
    expect(v).toBe(0);
  });

  it('prevents LOD oscillation inside symmetric hysteresis bands', () => {
    const l1 = 22;
    const l2 = 45;
    const h = 4;

    // Starting at LOD0, hovering around 22m (20..25m) stays LOD0.
    expect(chooseLodTierWithHysteresis(20, 0, l1, l2, h)).toBe(0);
    expect(chooseLodTierWithHysteresis(25.9, 0, l1, l2, h)).toBe(0);
    expect(chooseLodTierWithHysteresis(26.5, 0, l1, l2, h)).toBe(1);

    // Once at LOD1, oscillating between 19..26m stays LOD1.
    expect(chooseLodTierWithHysteresis(19, 1, l1, l2, h)).toBe(1);
    expect(chooseLodTierWithHysteresis(25, 1, l1, l2, h)).toBe(1);
    expect(chooseLodTierWithHysteresis(17.5, 1, l1, l2, h)).toBe(0);

    // LOD1 <-> LOD2 boundary hysteresis.
    expect(chooseLodTierWithHysteresis(48.5, 1, l1, l2, h)).toBe(1);
    expect(chooseLodTierWithHysteresis(49.5, 1, l1, l2, h)).toBe(2);
    expect(chooseLodTierWithHysteresis(41.5, 2, l1, l2, h)).toBe(2);
    expect(chooseLodTierWithHysteresis(40.5, 2, l1, l2, h)).toBe(1);
  });

  it('produces deterministic grid-anchored world dither thresholds in [0, 1)', () => {
    const a = quantizedWorldThreshold(10.02, 1.5, -20.04);
    const b = quantizedWorldThreshold(10.01, 1.52, -20.03);
    expect(a).toBe(b);
    expect(a).toBeGreaterThanOrEqual(0);
    expect(a).toBeLessThan(1);
  });

  it('exports cohesive GLSL helpers reused across shaders without duplicate inline IGN', () => {
    expect(VISUAL_LIFECYCLE_GLSL).toContain('vlInterleavedGradientNoise');
    expect(VISUAL_LIFECYCLE_GLSL).toContain('vlWorldThreshold');
    expect(VISUAL_LIFECYCLE_GLSL).toContain('vlShouldDiscard');
    expect(VISUAL_LIFECYCLE_GLSL).toContain('vlShouldDiscardComplement');

    const decode = (rel: string) => new TextDecoder().decode(readFileSync(new URL(rel, import.meta.url)));
    const analyticSrc = decode('../src/lighting/analyticNightLighting.ts');
    const coupeSrc = decode('../src/world/sportCoupe.ts');
    const envSrc = decode('../src/world/environmentalMotion.ts');
    const pedSrc = decode('../src/characters/pedestrianSystem.ts');

    expect(analyticSrc).toContain('VISUAL_LIFECYCLE_GLSL');
    expect(analyticSrc).not.toContain('anPropIgn =');
    expect(analyticSrc).not.toContain('anDetailIgn =');
    expect(coupeSrc).toContain('vlShouldDiscard');
    expect(coupeSrc).not.toContain('carIgn =');
    expect(envSrc).toContain('VISUAL_LIFECYCLE_GLSL');
    expect(envSrc).toContain('vEnvAlpha');
    expect(pedSrc).toContain('VISUAL_LIFECYCLE_GLSL');
    expect(pedSrc).not.toContain('slot.root.scale.set(scaleFade');
    expect(pedSrc).not.toContain('slot.root.scale.set(s, s, s)');
  });

  it('transitions in-frustum despawning pedestrians through dither fade rather than instant pop', () => {
    const sim = new PedestrianSimulation(DEFAULT_CITY_CONFIG, {
      enabled: true,
      maxCount: 4,
      spawnRadiusM: 40,
      despawnRadiusM: 50,
      maxCameraHeightM: 32,
    });
    sim.syncCells(new Set(['0,0', '0,1', '0,2']));

    // Spawn pedestrian directly ahead of camera looking along +Z.
    const ped = sim.debugSpawnAt(0, 52, 0, 1);
    expect(ped).not.toBeNull();
    sim.setCameraFrustum(0, 0, 0, 1, Math.cos(Math.PI / 4));

    // Past despawnRadiusM (52 > 50) while inside camera frustum: enters 'despawning' with fading opacity.
    sim.update(0, 2, 0, 0.05);
    expect(ped!.active).toBe(true);
    expect(ped!.state).toBe('despawning');
    expect(ped!.fade).toBeLessThan(1.0);
    expect(ped!.fade).toBeGreaterThan(0.0);

    // Turning camera away (looking along -Z) allows immediate off-frustum cleanup.
    sim.setCameraFrustum(0, 0, 0, -1, Math.cos(Math.PI / 4));
    sim.update(0, 2, 0, 0.05);
    expect(ped!.active).toBe(false);
  });
});
