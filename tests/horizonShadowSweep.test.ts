import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import { CITY_CONFIG, resetCityConfig } from '../src/config/cityConfig';
import {
  AAA_RAYMARCH_STEPS,
  LEGACY_RAYMARCH_STEPS,
  sampleMacroShadowCpu,
} from '../src/lighting/horizonShadow';
import { getShadowModeMetrics, setupEnvironment } from '../src/scene/environment';
import { DEFAULT_CITY_CONFIG } from '../src/world/config';
import { sweepShadowHeights } from '../src/world/horizonShadowSweep';

describe('horizon shadow height sweep', () => {
  const size = 5;
  const heights = new Float32Array(size * size);
  const shadow = new Float32Array(size * size);
  const pixels = new Uint8Array(size * size);

  it('propagates a tower height downhill at the sun slope and reverses with azimuth', () => {
    heights.fill(0);
    heights[2 * size + 2] = 50;
    heights[2 * size + 1] = 20;
    sweepShadowHeights(heights, shadow, pixels, size, 10, 0.8, 0.6, 0);
    expect(shadow[2 * size + 1]).toBeCloseTo(42.5);
    expect(shadow[2 * size]).toBeCloseTo(35);
    expect(shadow[2 * size + 3]).toBe(0);
    expect(pixels[2 * size + 1]).toBeGreaterThan(0);

    sweepShadowHeights(heights, shadow, pixels, size, 10, -0.8, 0.6, 0);
    expect(shadow[2 * size + 1]).toBe(20);
    expect(shadow[2 * size + 3]).toBeCloseTo(42.5);
  });

  it('follows a diagonal without leaking into the adjacent scanline or using a stale sweep', () => {
    heights.fill(0);
    heights[3 * size + 3] = 45;
    sweepShadowHeights(heights, shadow, pixels, size, 10, 0.6, 0.3, 0.6);
    expect(shadow[2 * size + 2]).toBeCloseTo(40);
    expect(shadow[1 * size + 1]).toBeCloseTo(35);
    expect(shadow[2 * size + 3]).toBe(0);

    heights.fill(0);
    sweepShadowHeights(heights, shadow, pixels, size, 10, 0, 1, 0);
    expect(pixels.every((height) => height === 0)).toBe(true);
  });
});

describe('aaa-extended shadowMode raymarch & PCF hysteresis', () => {
  it('catches opposing building across a 14m street where legacy 64m steps skip over it, with zero self-shadowing', () => {
    expect(LEGACY_RAYMARCH_STEPS).toEqual([64, 128, 192, 256, 320, 384, 448, 512]);
    expect(AAA_RAYMARCH_STEPS[0]).toBeLessThanOrEqual(14);
    expect(AAA_RAYMARCH_STEPS[AAA_RAYMARCH_STEPS.length - 1]).toBe(512);

    // Receiver wall at x=0, opposing 80m tower sitting across a 14m street at x=[14, 38].
    const heightAt = (x: number) => (x >= 14 && x <= 38 ? 80 : 0);
    const sunDir: [number, number, number] = [0.85, 0.52, 0];

    const legacyVis = sampleMacroShadowCpu([0, 6, 0], [1, 0, 0], sunDir, heightAt, { mode: 'legacy' });
    const aaaVis = sampleMacroShadowCpu([0, 6, 0], [1, 0, 0], sunDir, heightAt, { mode: 'aaa-extended' });

    // Legacy 64m steps leap straight over x=[14, 38] -> fully sunlit (1.0)!
    expect(legacyVis).toBe(1.0);
    // AAA extended steps catch the opposing tower cleanly -> strongly shadowed (< 0.25).
    expect(aaaVis).toBeLessThan(0.25);

    // Zero self-shadowing on sunlit wall when only the receiver's own footprint exists behind it (x < 0).
    const selfOnly = (x: number) => (x <= 0 && x >= -24 ? 80 : 0);
    expect(sampleMacroShadowCpu([0, 6, 0], [1, 0, 0], sunDir, selfOnly, { mode: 'aaa-extended' })).toBe(1.0);
  });

  it('uses extended 4096² / ±165m / 155–215m fade metrics and triggers 0 rebakes on stationary/small look turns', () => {
    resetCityConfig();
    expect(CITY_CONFIG.lighting.shadowMode).toBe('aaa-extended');

    const legacy = getShadowModeMetrics('legacy', 4096);
    const aaa = getShadowModeMetrics('aaa-extended', 4096);
    expect(legacy.mapSize).toBe(2048);
    expect(legacy.halfExtent).toBe(110);
    expect(legacy.fadeStart).toBe(60);
    expect(legacy.fadeEnd).toBe(90);

    expect(aaa.mapSize).toBe(4096);
    expect(aaa.halfExtent).toBe(165);
    expect(aaa.texelSizeMeters).toBeLessThan(legacy.texelSizeMeters);
    expect(aaa.fadeStart).toBe(155);
    expect(aaa.fadeEnd).toBe(215);
    expect(aaa.freeFlyLeadMeters).toBe(85);
    // Snap stride is an exact integer multiple of shadow-map texels.
    const texelMultiple = aaa.snapMeters / aaa.texelSizeMeters;
    expect(Math.abs(texelMultiple - Math.round(texelMultiple))).toBeLessThan(1e-6);

    const scene = new THREE.Scene();
    const env = setupEnvironment(scene, DEFAULT_CITY_CONFIG);
    // Initial move anchors to (0, 85).
    env.updateShadowTarget(0, 0, 0, 1, 85);
    // Stationary hovering -> 0 rebakes.
    expect(env.updateShadowTarget(0, 0, 0, 1, 85)).toBe(false);
    // Small mouse-look rotations (< 15°) with 85m lead -> 0 rebakes.
    const angle10 = THREE.MathUtils.degToRad(10);
    expect(env.updateShadowTarget(0, 0, Math.sin(angle10), Math.cos(angle10), 85)).toBe(false);
    const angleNeg12 = THREE.MathUtils.degToRad(-12);
    expect(env.updateShadowTarget(0, 0, Math.sin(angleNeg12), Math.cos(angleNeg12), 85)).toBe(false);
    // Large displacement (>= 35m) triggers exactly 1 texel-snapped update.
    expect(env.updateShadowTarget(0, 40, 0, 1, 85)).toBe(true);
    env.dispose();
  });
});
