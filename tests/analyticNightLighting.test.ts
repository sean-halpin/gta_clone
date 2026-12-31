import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import { CITY_CONFIG, applyMoodPreset, resetCityConfig } from '../src/config/cityConfig';
import {
  ANALYTIC_NIGHT_UNIFORMS,
  SHADOW_FADE_UNIFORMS,
  injectAnalyticNightLighting,
  getIlluminatedCrownMaterial,
  getChunkFadeMaterial,
  updateAnalyticNightUniforms,
} from '../src/lighting/analyticNightLighting';

describe('analyticNightLighting', () => {
  it('injects analytic Manhattan street-grid shader hooks with zero SpotLights/PointLights', () => {
    const mat = injectAnalyticNightLighting(new THREE.MeshStandardMaterial(), {
      isBuildingFacade: true,
    });
    expect(mat.customProgramCacheKey()).toContain('analytic-night');

    const fakeShader = {
      uniforms: {} as Record<string, THREE.IUniform>,
      vertexShader: '#include <common>\nvoid main() {\n#include <project_vertex>\n}',
      fragmentShader: '#include <common>\nvoid main() {\n#include <lights_fragment_begin>\n#include <opaque_fragment>\n}',
    };
    mat.onBeforeCompile(fakeShader as unknown as THREE.WebGLProgramParametersWithUniforms, {} as THREE.WebGLRenderer);

    expect(fakeShader.uniforms.uNightFactor).toBe(ANALYTIC_NIGHT_UNIFORMS.uNightFactor);
    expect(fakeShader.uniforms.uUpperFacadeBrightness).toBe(
      ANALYTIC_NIGHT_UNIFORMS.uUpperFacadeBrightness,
    );
    expect(fakeShader.uniforms.uStreetLightColor.value.getHexString()).toBe('ffd996');
    expect(fakeShader.fragmentShader).not.toContain("illuminatedCrown(");
    expect(fakeShader.uniforms.uAvenueGlowIntensity).toBe(
      ANALYTIC_NIGHT_UNIFORMS.uAvenueGlowIntensity,
    );
    expect(fakeShader.vertexShader).toContain('vAnalyticWorldPos');
    expect(fakeShader.fragmentShader).toContain('intBase');
    expect(fakeShader.fragmentShader).toContain('exp(');
    expect(fakeShader.fragmentShader).toContain('ribbonGlow');
    expect(fakeShader.uniforms.uShadowCenter).toBe(SHADOW_FADE_UNIFORMS.uShadowCenter);
    expect(fakeShader.fragmentShader).toContain('vAnalyticWorldPos.xz - uShadowCenter.xz');
    expect(fakeShader.fragmentShader).toContain('mix( macroShadow, shadow, anShFeather )');
    expect(fakeShader.fragmentShader).toContain('anShFeather');
    expect(fakeShader.fragmentShader).not.toContain('discardChunkFragment');
    expect(fakeShader.fragmentShader).toContain('anReliefAO');
    expect(fakeShader.vertexShader).toContain('anMorph');

    const crown = getIlluminatedCrownMaterial(mat);
    expect(getIlluminatedCrownMaterial(mat)).toBe(crown);
    expect(crown.userData.analyticNightOptions.illuminatedCrown).toBe(true);
    expect(crown.userData.analyticNightOptions.distanceFade).toBe(false);

    applyMoodPreset('dusk-night');
    updateAnalyticNightUniforms();
    expect(ANALYTIC_NIGHT_UNIFORMS.uNightFactor.value).toBe(1);

    applyMoodPreset('crisp-morning');
    updateAnalyticNightUniforms();
    expect(ANALYTIC_NIGHT_UNIFORMS.uNightFactor.value).toBe(0);

    resetCityConfig();
    mat.dispose();
  });

  it('collapses tiny props with vertex shrink instead of fragment discard', () => {
    const mat = injectAnalyticNightLighting(new THREE.MeshStandardMaterial(), {
      distanceShrink: true,
    });
    const fakeShader = {
      uniforms: {} as Record<string, THREE.IUniform>,
      vertexShader: '#include <common>\nvoid main() {\n#include <project_vertex>\n}',
      fragmentShader: '#include <common>\nvoid main() {\n#include <lights_fragment_begin>\n#include <opaque_fragment>\n}',
    };
    mat.onBeforeCompile(
      fakeShader as unknown as THREE.WebGLProgramParametersWithUniforms,
      {} as THREE.WebGLRenderer,
    );
    expect(fakeShader.vertexShader).toContain('transformed *= anShrink');
    expect(fakeShader.fragmentShader).not.toContain('discard;');
    mat.dispose();
  });

  it('anchors chunk LOD dissolve noise to world space so it does not shimmer with camera motion', () => {
    const mat = getChunkFadeMaterial(new THREE.MeshStandardMaterial());
    const fakeShader = {
      uniforms: {} as Record<string, THREE.IUniform>,
      vertexShader: '#include <common>\nvoid main() {\n#include <project_vertex>\n}',
      fragmentShader: '#include <common>\nvoid main() {\n#include <lights_fragment_begin>\n#include <opaque_fragment>\n}',
    };
    mat.onBeforeCompile(fakeShader as unknown as THREE.WebGLProgramParametersWithUniforms, {} as THREE.WebGLRenderer);
    expect(fakeShader.fragmentShader).toContain('discardChunkFragment( vAnChunkFade, vAnalyticWorldPos )');
    expect(fakeShader.fragmentShader).toContain('floor(worldPos * 10.0 + 0.5)');
    expect(fakeShader.fragmentShader).not.toContain('gl_FragCoord');
    mat.dispose();
  });

  it('injects street-tree impostor LOD and leaf tint hooks with live uniform updates', () => {
    const mat = injectAnalyticNightLighting(new THREE.MeshStandardMaterial(), {
      distanceFade: true,
      treeFoliage: true,
    });
    const fakeShader = {
      uniforms: {} as Record<string, THREE.IUniform>,
      vertexShader: '#include <common>\nvoid main() {\n#include <project_vertex>\n}',
      fragmentShader:
        '#include <common>\nvoid main() {\n#include <map_fragment>\n#include <lights_fragment_begin>\n#include <opaque_fragment>\n}',
    };
    mat.onBeforeCompile(
      fakeShader as unknown as THREE.WebGLProgramParametersWithUniforms,
      {} as THREE.WebGLRenderer,
    );
    expect(fakeShader.uniforms.uTreeImpostorDistance).toBeDefined();
    expect(fakeShader.uniforms.uTreeLeafTint).toBeDefined();
    expect(fakeShader.vertexShader).toContain('aTreeImpostor');
    expect(fakeShader.vertexShader).toContain('instanceMatrix[3].xyz');
    expect(fakeShader.fragmentShader).toContain('uTreeLeafTint');
    expect(fakeShader.fragmentShader).toContain('vTreeDist');
    expect(fakeShader.fragmentShader).toContain('bayer4x4');

    CITY_CONFIG.trees.impostorEnabled = false;
    CITY_CONFIG.trees.impostorDistance = 55;
    CITY_CONFIG.trees.impostorTransition = 8;
    CITY_CONFIG.trees.leafTint = '#ffcc88';
    CITY_CONFIG.trees.leafBrightness = 1.25;
    updateAnalyticNightUniforms();
    expect(fakeShader.uniforms.uTreeImpostorEnabled.value).toBe(0);
    expect(fakeShader.uniforms.uTreeImpostorDistance.value).toBe(55);
    expect(fakeShader.uniforms.uTreeImpostorTransition.value).toBe(8);
    expect(fakeShader.uniforms.uTreeLeafTint.value.getHexString()).toBe('ffcc88');
    expect(fakeShader.uniforms.uTreeLeafBrightness.value).toBe(1.25);

    resetCityConfig();
    updateAnalyticNightUniforms();
    expect(fakeShader.uniforms.uTreeImpostorEnabled.value).toBe(1);
    mat.dispose();
  });
});
