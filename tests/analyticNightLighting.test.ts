import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import { CITY_CONFIG, applyMoodPreset, resetCityConfig } from '../src/config/cityConfig';
import {
  ANALYTIC_NIGHT_UNIFORMS,
  SHADOW_FADE_UNIFORMS,
  injectAnalyticNightLighting,
  getIlluminatedCrownMaterial,
  getChunkFadeMaterial,
  ensureDistanceFadeMaterial,
  CHUNK_VISIBILITY_UNIFORMS,
  resetAllChunkSlotVisibility,
  setChunkSlotFrustumVisible,
  updateAnalyticNightUniforms,
} from '../src/lighting/analyticNightLighting';

describe('analyticNightLighting', () => {
  it('culls committed chunk slots independently from lifecycle visibility in the vertex shader', () => {
    const mat = injectAnalyticNightLighting(new THREE.MeshStandardMaterial(), { isBuildingFacade: true });
    const fakeShader = {
      uniforms: {} as Record<string, THREE.IUniform>,
      vertexShader: '#include <common>\nvoid main() {\n#include <project_vertex>}',
      fragmentShader: '#include <common>\nvoid main() {\n#include <lights_fragment_begin>\n#include <opaque_fragment>}',
    };
    mat.onBeforeCompile(fakeShader as unknown as THREE.WebGLProgramParametersWithUniforms, {} as THREE.WebGLRenderer);
    expect(fakeShader.uniforms.uChunkSlotVisible).toBe(CHUNK_VISIBILITY_UNIFORMS.uChunkSlotVisible);
    expect(fakeShader.uniforms.uChunkSlotFrustumVisible).toBe(CHUNK_VISIBILITY_UNIFORMS.uChunkSlotFrustumVisible);
    expect(fakeShader.vertexShader).toContain('anFrustumVis < 0.5');
    expect(fakeShader.vertexShader).not.toMatch(/discard/);
    const slot = 9;
    setChunkSlotFrustumVisible(slot, false);
    const frustum = CHUNK_VISIBILITY_UNIFORMS.uChunkSlotFrustumVisible.value[slot >> 2];
    const lifecycle = CHUNK_VISIBILITY_UNIFORMS.uChunkSlotVisible.value[slot >> 2];
    expect(frustum.y).toBe(0);
    expect(lifecycle.y).toBe(1);
    resetAllChunkSlotVisibility(true);
    mat.dispose();
  });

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

  it('dissolves distance-faded roof and facade details over the lower LOD without a fog-color flash', () => {
    const fadeColor = new THREE.Color(0x272a30);
    const mat = injectAnalyticNightLighting(new THREE.MeshStandardMaterial(), {
      distanceFade: true,
      distanceFadeColor: fadeColor,
    });
    const fakeShader = {
      uniforms: {} as Record<string, THREE.IUniform>,
      vertexShader: '#include <common>\nvoid main() {\n#include <project_vertex>\n}',
      fragmentShader: '#include <common>\nvoid main() {\n#include <lights_fragment_begin>\n#include <opaque_fragment>\n}',
    };
    mat.onBeforeCompile(fakeShader as unknown as THREE.WebGLProgramParametersWithUniforms, {} as THREE.WebGLRenderer);
    expect(fakeShader.uniforms.uAnDetailFadeColor.value.getHex()).toBe(fadeColor.getHex());
    expect(fakeShader.uniforms.uDetailFadeBrightnessFloor).toBeDefined();
    expect(fakeShader.uniforms.uAnDetailFadeUseAlbedo.value).toBe(0);
    expect(fakeShader.fragmentShader).toContain('uniform float uDetailFadeBrightnessFloor;');
    expect(fakeShader.fragmentShader).toContain('uniform vec3 uAnDetailFadeColor;');
    expect(fakeShader.fragmentShader).toContain('outgoingLight * anFadeRadiance');
    expect(fakeShader.fragmentShader).toContain('smoothstep( 0.65, 1.0, anLodAlpha )');
    expect(fakeShader.fragmentShader).toContain('mix( uAnDetailFadeColor, diffuseColor.rgb, uAnDetailFadeUseAlbedo )');
    expect(fakeShader.fragmentShader).toContain('mix( anFadeAnchor, outgoingLight * anFadeRadiance, anLodAlpha )');
    expect(fakeShader.fragmentShader).not.toMatch(/\bdiscard\b/);
    mat.dispose();
  });

  it('caches detail fade variants by their underlying roof or wall color', () => {
    const source = new THREE.MeshStandardMaterial();
    const roof = new THREE.Color(0x282b30);
    const wall = new THREE.Color(0xb9aa8e);
    const roofFade = ensureDistanceFadeMaterial(source, roof);
    expect(ensureDistanceFadeMaterial(source, roof)).toBe(roofFade);
    expect(ensureDistanceFadeMaterial(source, wall)).not.toBe(roofFade);
    expect(roofFade.userData.analyticNightOptions.distanceFadeColor.getHex()).toBe(roof.getHex());
    source.dispose();
    roofFade.dispose();
  });

  it('uses sampled material albedo instead of the bright sky color as the default fade anchor', () => {
    const source = new THREE.MeshStandardMaterial({ color: 0x34383d });
    const faded = ensureDistanceFadeMaterial(source) as THREE.MeshStandardMaterial;
    expect(faded.userData.analyticNightOptions.distanceFadeColor).toBeUndefined();
    const fakeShader = {
      uniforms: {} as Record<string, THREE.IUniform>,
      vertexShader: '#include <common>\nvoid main() {\n#include <project_vertex>\n}',
      fragmentShader: '#include <common>\nvoid main() {\n#include <lights_fragment_begin>\n#include <opaque_fragment>\n}',
    };
    faded.onBeforeCompile(fakeShader as unknown as THREE.WebGLProgramParametersWithUniforms, {} as THREE.WebGLRenderer);
    expect(fakeShader.uniforms.uAnDetailFadeUseAlbedo.value).toBe(1);
    source.dispose();
    faded.dispose();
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
    expect(fakeShader.uniforms.uAnDetailFadeUseAlbedo.value).toBe(1);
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
