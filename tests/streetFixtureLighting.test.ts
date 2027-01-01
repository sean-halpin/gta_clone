import * as THREE from 'three';
import { beforeEach, describe, expect, it } from 'vitest';
import {
  CITY_CONFIG,
  applyMoodPreset,
  resetCityConfig,
} from '../src/config/cityConfig';
import {
  STREET_FIXTURE_MAX_EMISSIVE,
  evaluateStreetFixtureLightState,
} from '../src/lighting/streetFixtureLighting';
import { DEFAULT_CITY_CONFIG } from '../src/world/config';
import { buildGlobalInstancedBatches, type PropSlotRef } from '../src/world/cityBatcher';
import { CityCellBuilder } from '../src/world/cityBuilder';
import { generateCell } from '../src/world/cityLayout';
import { StreetscapeLibrary } from '../src/world/streetscape';

describe('procedural street-level light fixture convention (park lamp reference case)', () => {
  beforeEach(() => {
    resetCityConfig();
  });

  it('transitions fixture state cleanly across all 4 mood presets', () => {
    applyMoodPreset('crisp-morning');
    const day = evaluateStreetFixtureLightState();
    expect(day.onFactor).toBe(0);
    expect(day.isLit).toBe(false);
    expect(day.emissiveIntensity).toBe(0);
    expect(day.poolOpacity).toBe(0);

    applyMoodPreset('overcast-rainy');
    const overcast = evaluateStreetFixtureLightState();
    expect(overcast.isLit).toBe(true);
    expect(overcast.onFactor).toBeGreaterThan(0.2);
    expect(overcast.emissiveIntensity).toBeGreaterThan(0);
    // Overcast practical glow stays below the 0.95 bloom threshold.
    expect(overcast.emissiveIntensity).toBeLessThan(0.95);
    expect(overcast.poolOpacity).toBeGreaterThan(0);

    applyMoodPreset('golden-hour');
    const dusk = evaluateStreetFixtureLightState();
    expect(dusk.isLit).toBe(true);
    expect(dusk.onFactor).toBeGreaterThan(overcast.onFactor);
    expect(dusk.emissiveIntensity).toBeGreaterThan(overcast.emissiveIntensity);
    expect(dusk.emissiveIntensity).toBeLessThanOrEqual(STREET_FIXTURE_MAX_EMISSIVE);
    expect(dusk.poolOpacity).toBeGreaterThan(0);

    applyMoodPreset('dusk-night');
    const night = evaluateStreetFixtureLightState();
    expect(night.isLit).toBe(true);
    expect(night.onFactor).toBe(1);
    expect(night.emissiveIntensity).toBeGreaterThan(dusk.emissiveIntensity);
    expect(night.emissiveIntensity).toBeLessThanOrEqual(STREET_FIXTURE_MAX_EMISSIVE);
    expect(night.poolOpacity).toBeGreaterThan(0);
  });

  it('updates shared street and park lamp materials live across presets with zero rebuilds', () => {
    const lib = new StreetscapeLibrary(DEFAULT_CITY_CONFIG);
    try {
      const lensMat = lib.getLampLensMaterial();
      const poolAssets = lib.getParkLampPoolAssets();

      applyMoodPreset('crisp-morning');
      lib.applyLiveConfig();
      expect(lensMat.emissiveIntensity).toBe(0);
      expect(poolAssets.material.uniforms.uNightFactor.value).toBe(0);
      expect(poolAssets.material.uniforms.uOpacity.value).toBe(0);

      applyMoodPreset('golden-hour');
      lib.applyLiveConfig();
      const duskEmissive = lensMat.emissiveIntensity;
      expect(duskEmissive).toBeGreaterThan(0.9);
      expect(poolAssets.material.uniforms.uNightFactor.value).toBeGreaterThan(0.4);
      expect(poolAssets.material.uniforms.uOpacity.value).toBeGreaterThan(0.4);

      applyMoodPreset('dusk-night');
      lib.applyLiveConfig();
      expect(lensMat.emissiveIntensity).toBeGreaterThan(duskEmissive);
      expect(lensMat.emissiveIntensity).toBeLessThanOrEqual(STREET_FIXTURE_MAX_EMISSIVE);
      expect(poolAssets.material.uniforms.uNightFactor.value).toBe(1);
      expect(poolAssets.material.uniforms.uOpacity.value).toBeGreaterThan(0.4);

      // Disabling lighting or streetscape turns fixtures cleanly off.
      CITY_CONFIG.lighting.enabled = false;
      lib.applyLiveConfig();
      expect(lensMat.emissiveIntensity).toBe(0);
      expect(poolAssets.material.uniforms.uNightFactor.value).toBe(0);

      CITY_CONFIG.lighting.enabled = true;
      CITY_CONFIG.streetscape.enabled = false;
      lib.applyLiveConfig();
      expect(lensMat.emissiveIntensity).toBe(0);
      expect(poolAssets.material.visible).toBe(false);
    } finally {
      lib.dispose();
    }
  });

  it('keeps park lamp globe and ground pool instanced, shared-program, fogged, and shadow-free', () => {
    CITY_CONFIG.streetscape.lightPoolsEnabled = true;
    const builder = new CityCellBuilder(DEFAULT_CITY_CONFIG);
    try {
      const base = generateCell(0, 0, DEFAULT_CITY_CONFIG);
      const parkCell = { ...base, isPark: true };
      const group = builder.build(parkCell);

      let pointOrSpotLights = 0;
      group.traverse((o) => {
        if (o instanceof THREE.PointLight || o instanceof THREE.SpotLight) {
          pointOrSpotLights += 1;
        }
      });
      expect(pointOrSpotLights).toBe(0);

      const post = group.getObjectByName('prop-park-lamp') as THREE.InstancedMesh;
      const globe = group.getObjectByName('prop-park-lamp-globe') as THREE.InstancedMesh;
      const pool = group.getObjectByName('prop-park-lamp-pool') as THREE.InstancedMesh;
      const streetLens = group.getObjectByName('prop-lamp-lens') as THREE.InstancedMesh;
      const streetPool = group.getObjectByName('prop-lamp-pool') as THREE.InstancedMesh;

      expect(post).toBeDefined();
      expect(globe).toBeDefined();
      expect(pool).toBeDefined();
      expect(post.count).toBe(4);
      expect(globe.count).toBe(4);
      expect(pool.count).toBe(4);

      expect(post.castShadow).toBe(false);
      expect(globe.castShadow).toBe(false);
      expect(pool.castShadow).toBe(false);

      // Zero extra shader programs: globe reuses exact lampLensMaterial, pool reuses exact GLSL shaders.
      expect(globe.material).toBe(streetLens.material);
      const parkPoolMat = pool.material as THREE.ShaderMaterial;
      const streetPoolMat = streetPool.material as THREE.ShaderMaterial;
      expect(parkPoolMat.vertexShader).toBe(streetPoolMat.vertexShader);
      expect(parkPoolMat.fragmentShader).toBe(streetPoolMat.fragmentShader);
      expect(parkPoolMat.fog).toBe(true);
      expect(parkPoolMat.transparent).toBe(true);
      expect(parkPoolMat.depthWrite).toBe(false);
      expect(parkPoolMat.blending).toBe(THREE.AdditiveBlending);
      expect(parkPoolMat.uniforms.uDistantOnly.value).toBe(0.0);

      // Shared propUids bind post, globe, and ground pool for breakaway sync.
      expect(globe.userData.propUids).toEqual(post.userData.propUids);
      expect(pool.userData.propUids).toEqual(post.userData.propUids);

      builder.disposeCell(group);
    } finally {
      builder.dispose();
    }
  });

  it('moves post and globe together and zero-scales ground pool when a park lamp breaks', () => {
    const builder = new CityCellBuilder(DEFAULT_CITY_CONFIG);
    try {
      const base = generateCell(0, 0, DEFAULT_CITY_CONFIG);
      const parkCell = { ...base, isPark: true };
      const group = builder.build(parkCell);
      group.updateMatrixWorld(true);

      const propSlotMap = new Map<string, PropSlotRef[]>();
      const displaced = new Map<string, THREE.Matrix4>();
      const uid = `${parkCell.building.seed}:parkLamp:0`;
      displaced.set(uid, new THREE.Matrix4().makeTranslation(4, 0.25, -3));

      const batch = buildGlobalInstancedBatches(
        [group],
        undefined,
        undefined,
        undefined,
        undefined,
        0,
        0,
        propSlotMap,
        displaced,
      );

      const refs = propSlotMap.get(uid) ?? [];
      expect(refs.map((r) => r.mesh.name).sort()).toEqual([
        'prop-park-lamp',
        'prop-park-lamp-globe',
        'prop-park-lamp-pool',
      ]);

      const m = new THREE.Matrix4();
      for (const r of refs) {
        expect(r.mesh.frustumCulled).toBe(false);
        expect(r.mesh.userData.isDynamicProp).toBe(true);
        r.mesh.getMatrixAt(r.index, m);
        if (r.mesh.name === 'prop-park-lamp-pool') {
          expect(r.isShadow).toBe(true);
          expect(m.elements[0]).toBe(0);
          expect(m.elements[5]).toBe(0);
          expect(m.elements[10]).toBe(0);
        } else {
          expect(m.elements[12]).toBeCloseTo(4, 4);
          expect(m.elements[13]).toBeCloseTo(0.25, 4);
          expect(m.elements[14]).toBeCloseTo(-3, 4);
        }
      }

      batch.traverse((o) => {
        if (o instanceof THREE.InstancedMesh) o.dispose();
      });
      builder.disposeCell(group);
    } finally {
      builder.dispose();
    }
  });
});
