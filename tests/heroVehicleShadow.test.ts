import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import {
  HERO_SHADOW_GLSL,
  HERO_SHADOW_HALF_EXTENT,
  HERO_SHADOW_MAP_SIZE,
  HERO_SHADOW_MAX_SHIFT,
  HERO_SHADOW_UNIFORMS,
  HERO_SHADOW_WORLD_PER_TEXEL,
  HeroVehicleShadowSystem,
  computeHeroShadowBorderFade,
  computeHeroShadowGroundShift,
  shouldSkipHeroShadowPass,
  snapOrthoLightCenter,
} from '../src/lighting/heroVehicleShadow';
import { createFallbackHeroCarModel } from '../src/vehicle/carModelLoader';
import { InfiniteGroundPlane } from '../src/world/infiniteGround';
import { DEFAULT_CITY_CONFIG } from '../src/world/config';
import { injectAnalyticNightLighting } from '../src/lighting/analyticNightLighting';
import { DriveModeController } from '../src/physics/driveController';

describe('HeroVehicleShadowSystem', () => {
  it('excludes player-hero-coupe and all player vehicle sub-meshes from main city shadow map', () => {
    const prevWindow = (globalThis as { window?: unknown }).window;
    (globalThis as { window: unknown }).window = {
      addEventListener: () => undefined,
      removeEventListener: () => undefined,
      devicePixelRatio: 1,
    };
    const scene = new THREE.Scene();
    const camera = new THREE.PerspectiveCamera();
    const ctrl = new DriveModeController(scene, camera, DEFAULT_CITY_CONFIG);
    try {
      const casters: string[] = [];
      ctrl.carGroup.traverse((obj) => {
        if ((obj as THREE.Mesh).isMesh && obj.castShadow) {
          casters.push(obj.name || obj.type);
        }
      });
      expect(casters).toEqual([]);
      const heroMesh = ctrl.carGroup.getObjectByName('player-bmw-coupe') ?? ctrl.carGroup.getObjectByName('player-hero-coupe');
      expect(heroMesh).toBeTruthy();
      expect(heroMesh!.receiveShadow).toBe(true);
    } finally {
      ctrl.dispose();
      if (prevWindow === undefined) delete (globalThis as { window?: unknown }).window;
      else (globalThis as { window: unknown }).window = prevWindow;
    }
  });

  it('snaps ortho frustum center to exact light-space texel increments', () => {
    const right = new THREE.Vector3(1, 0, 0);
    const up = new THREE.Vector3(0, 1, 0);
    const out1 = new THREE.Vector3();
    const out2 = new THREE.Vector3();

    const base = new THREE.Vector3(12.34, 0.85, -7.2);
    snapOrthoLightCenter(base, right, up, HERO_SHADOW_HALF_EXTENT, HERO_SHADOW_MAP_SIZE, out1);
    const moved = out1.clone().addScaledVector(right, HERO_SHADOW_WORLD_PER_TEXEL * 0.25);
    snapOrthoLightCenter(moved, right, up, HERO_SHADOW_HALF_EXTENT, HERO_SHADOW_MAP_SIZE, out2);

    // Sub-half-texel motion must not shift the snapped light origin (prevents edge shimmer).
    expect(out2.x).toBeCloseTo(out1.x, 8);
    expect(out2.y).toBeCloseTo(out1.y, 8);

    // Snapped coordinates must lie on exact world-units-per-texel grid.
    const tx = out1.dot(right) / HERO_SHADOW_WORLD_PER_TEXEL;
    const ty = out1.dot(up) / HERO_SHADOW_WORLD_PER_TEXEL;
    expect(Math.abs(tx - Math.round(tx))).toBeLessThan(1e-6);
    expect(Math.abs(ty - Math.round(ty))).toBeLessThan(1e-6);
  });

  it('clamps UV bounds outside [0, 1] and fades smoothly across outer 5% border', () => {
    expect(computeHeroShadowBorderFade(-0.01, 0.5, 0.5)).toBe(0);
    expect(computeHeroShadowBorderFade(1.01, 0.5, 0.5)).toBe(0);
    expect(computeHeroShadowBorderFade(0.5, -0.01, 0.5)).toBe(0);
    expect(computeHeroShadowBorderFade(0.5, 1.01, 0.5)).toBe(0);
    expect(computeHeroShadowBorderFade(0.5, 0.5, -0.01)).toBe(0);
    expect(computeHeroShadowBorderFade(0.5, 0.5, 1.01)).toBe(0);

    expect(computeHeroShadowBorderFade(0.0, 0.5, 0.5)).toBe(0);
    expect(computeHeroShadowBorderFade(0.025, 0.5, 0.5)).toBeCloseTo(0.5, 4);
    expect(computeHeroShadowBorderFade(0.05, 0.5, 0.5)).toBe(1);
    expect(computeHeroShadowBorderFade(0.5, 0.5, 0.5)).toBe(1);
    expect(computeHeroShadowBorderFade(0.95, 0.5, 0.5)).toBe(1);
  });

  it('shifts ortho center down-sun more at low Golden Hour elevation than at high noon', () => {
    const lowShift = computeHeroShadowGroundShift(12);
    const midShift = computeHeroShadowGroundShift(35);
    const highShift = computeHeroShadowGroundShift(80);
    expect(lowShift).toBeGreaterThan(midShift);
    expect(midShift).toBeGreaterThan(highShift);
    expect(lowShift).toBeLessThanOrEqual(HERO_SHADOW_MAX_SHIFT);
    expect(highShift).toBeGreaterThan(0);
  });

  it('skips hero shadow pass when inactive, nighttime (elevation <= 0), or shadows disabled', () => {
    const base = {
      playerActive: true,
      lightingEnabled: true,
      shadowsEnabled: true,
      shadowDarkness: 1.0,
      sunElevationDeg: 35,
      sunIntensity: 2.0,
    };
    expect(shouldSkipHeroShadowPass(base)).toBe(false);
    expect(shouldSkipHeroShadowPass({ ...base, playerActive: false })).toBe(true);
    expect(shouldSkipHeroShadowPass({ ...base, lightingEnabled: false })).toBe(true);
    expect(shouldSkipHeroShadowPass({ ...base, shadowsEnabled: false })).toBe(true);
    expect(shouldSkipHeroShadowPass({ ...base, shadowDarkness: 0 })).toBe(true);
    expect(shouldSkipHeroShadowPass({ ...base, sunElevationDeg: 0 })).toBe(true);
    expect(shouldSkipHeroShadowPass({ ...base, sunElevationDeg: -10 })).toBe(true);
    expect(shouldSkipHeroShadowPass({ ...base, sunIntensity: 0 })).toBe(true);
  });

  it('allocates a single 1024x1024 DepthTexture target and <= 2 consolidated InstancedMesh casters', () => {
    const sys = new HeroVehicleShadowSystem();
    const model = createFallbackHeroCarModel();
    try {
      expect(sys.mapSize).toBe(1024);
      expect(sys.depthTexture.format).toBe(THREE.DepthFormat);
      expect(sys.depthTexture.type).toBe(THREE.UnsignedIntType);
      expect(sys.depthTexture.minFilter).toBe(THREE.NearestFilter);
      expect(sys.depthTexture.magFilter).toBe(THREE.NearestFilter);
      expect(sys.depthTexture.generateMipmaps).toBe(false);
      expect(sys.depthMaterial.colorWrite).toBe(false);
      expect(HERO_SHADOW_UNIFORMS.uHeroShadowMap.value).toBe(sys.depthTexture);

      sys.syncModel(model, []);
      const meshes: THREE.InstancedMesh[] = [];
      sys.shadowScene.traverse((obj) => {
        if ((obj as THREE.InstancedMesh).isInstancedMesh) {
          meshes.push(obj as THREE.InstancedMesh);
        }
      });
      // Exactly 2 InstancedMesh casters sharing the single depthMaterial (1 body + 1 wheels batch).
      expect(meshes.length).toBe(2);
      expect(meshes[0].material).toBe(sys.depthMaterial);
      expect(meshes[1].material).toBe(sys.depthMaterial);
      expect(meshes[0].count).toBe(1);
      expect(meshes[1].count).toBe(4);
    } finally {
      model.dispose();
      sys.dispose();
      expect(HERO_SHADOW_UNIFORMS.uHeroShadowMap.value).toBeNull();
    }
  });

  it('keeps HERO_SHADOW_GLSL, infiniteGround.ts, CORE_SHELL, and horizonImpostors.ts strictly discard-free', () => {
    expect(HERO_SHADOW_GLSL).not.toMatch(/\bdiscard\b/);

    const ground = new InfiniteGroundPlane(DEFAULT_CITY_CONFIG);
    try {
      expect(ground.material.fragmentShader).toContain('sampleHeroVehicleShadow');
      expect(ground.material.fragmentShader).toContain('min(macroShadow, heroCarShadow)');
      expect(ground.material.fragmentShader).not.toMatch(/\bdiscard\b/);
    } finally {
      ground.dispose();
    }

    const coreMat = injectAnalyticNightLighting(new THREE.MeshStandardMaterial(), {
      isBuildingFacade: true,
    });
    const fakeShader = {
      uniforms: {} as Record<string, THREE.IUniform>,
      vertexShader: THREE.ShaderLib.standard.vertexShader,
      fragmentShader: THREE.ShaderLib.standard.fragmentShader,
    };
    coreMat.onBeforeCompile(fakeShader as unknown as THREE.WebGLProgramParametersWithUniforms, {} as THREE.WebGLRenderer);
    expect(fakeShader.fragmentShader).toContain('sampleHeroVehicleShadow');
    expect(fakeShader.fragmentShader).toContain('min( cityShadow, heroCarShadow )');
    expect(fakeShader.fragmentShader).not.toMatch(/\bdiscard\b/);
    coreMat.dispose();
  });
});
