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
  getChunkDetailFade,
  resetAllChunkSlotVisibility,
  setChunkDetailFade,
  setChunkSlotFrustumVisible,
  updateAnalyticNightUniforms,
} from '../src/lighting/analyticNightLighting';
import {
  computePropVertexScale,
  computeTreeLodState,
  computeTrimExtrusionFactor,
  interleavedGradientNoise,
} from '../src/world/lodTransitions';
import { createSportCoupeMaterial } from '../src/world/sportCoupe';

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
    // Fragment discard is strictly gated behind `uRigidLodFade > 0.5` (inactive in default `legacy-warp`).
    expect(fakeShader.fragmentShader).toContain('if ( uRigidLodFade > 0.5 )');
    expect(fakeShader.fragmentShader).toContain('if ( anPropAlpha <= anPropIgn ) discard;');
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
    // Fragment discard is strictly gated behind `uRigidLodFade > 0.5` (inactive in default `legacy-warp`).
    expect(fakeShader.fragmentShader).toContain('if ( uRigidLodFade > 0.5 )');
    expect(fakeShader.fragmentShader).toContain('if ( anCombinedAlpha <= anDetailIgn ) discard;');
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

  it('switches legacy-warp <-> aaa-rigid via shared uniform with zero program variants and keeps CORE_SHELL discard-free', () => {
    const makeFakeShader = () => ({
      uniforms: {} as Record<string, THREE.IUniform>,
      vertexShader: '#include <common>\nvoid main() {\n#include <project_vertex>\n}',
      fragmentShader:
        '#include <common>\nvoid main() {\n#include <map_fragment>\n#include <lights_fragment_begin>\n#include <opaque_fragment>\n}',
    });

    // CORE_SHELL opaque building material: must have ZERO `discard` instructions.
    const coreMat = injectAnalyticNightLighting(new THREE.MeshStandardMaterial(), {
      isBuildingFacade: true,
    });
    const coreShader = makeFakeShader();
    coreMat.onBeforeCompile(coreShader as unknown as THREE.WebGLProgramParametersWithUniforms, {} as THREE.WebGLRenderer);
    expect(coreShader.fragmentShader).not.toMatch(/\bdiscard\b/);

    // Fading prop (distanceShrink) & detail/trim (distanceFade) materials share one program key across both modes.
    const propMat = injectAnalyticNightLighting(new THREE.MeshStandardMaterial(), { distanceShrink: true });
    const trimMat = injectAnalyticNightLighting(new THREE.MeshStandardMaterial(), { distanceFade: true, vertexMorph: true });
    const propShader = makeFakeShader();
    const trimShader = makeFakeShader();
    propMat.onBeforeCompile(propShader as unknown as THREE.WebGLProgramParametersWithUniforms, {} as THREE.WebGLRenderer);
    trimMat.onBeforeCompile(trimShader as unknown as THREE.WebGLProgramParametersWithUniforms, {} as THREE.WebGLRenderer);

    const propKeyLegacy = propMat.customProgramCacheKey();
    const trimKeyLegacy = trimMat.customProgramCacheKey();
    expect(propShader.uniforms.uRigidLodFade).toBe(ANALYTIC_NIGHT_UNIFORMS.uRigidLodFade);
    expect(trimShader.uniforms.uRigidLodFade).toBe(ANALYTIC_NIGHT_UNIFORMS.uRigidLodFade);
    expect(propShader.vertexShader).toContain('if ( uRigidLodFade < 0.5 )');
    expect(trimShader.vertexShader).toContain('if ( uRigidLodFade < 0.5 && uAnalyticVertexMorph > 0.5');
    expect(propShader.fragmentShader).toContain('52.9829189');
    expect(trimShader.fragmentShader).toContain('52.9829189');
    expect(propShader.fragmentShader).toMatch(/\bdiscard\b/);
    expect(trimShader.fragmentShader).toMatch(/\bdiscard\b/);

    CITY_CONFIG.streaming.lodFadeMode = 'aaa-rigid';
    updateAnalyticNightUniforms();
    expect(ANALYTIC_NIGHT_UNIFORMS.uRigidLodFade.value).toBe(1.0);
    expect(propMat.customProgramCacheKey()).toBe(propKeyLegacy);
    expect(trimMat.customProgramCacheKey()).toBe(trimKeyLegacy);

    CITY_CONFIG.streaming.lodFadeMode = 'legacy-warp';
    updateAnalyticNightUniforms();
    expect(ANALYTIC_NIGHT_UNIFORMS.uRigidLodFade.value).toBe(0.0);

    // Verify pure CPU transition curves across 115–165 m.
    for (const d of [115, 125, 135, 145, 155, 165]) {
      expect(computePropVertexScale(d, 'aaa-rigid')).toBe(1.0);
      expect(computeTrimExtrusionFactor(d, 'aaa-rigid')).toBe(1.0);
    }
    expect(computePropVertexScale(125, 'legacy-warp')).toBeCloseTo(1.0, 5);
    expect(computePropVertexScale(145, 'legacy-warp')).toBeCloseTo(0.5, 5);
    expect(computePropVertexScale(165, 'legacy-warp')).toBeCloseTo(0.0, 5);
    expect(computeTrimExtrusionFactor(115, 'legacy-warp')).toBeCloseTo(1.0, 5);
    expect(computeTrimExtrusionFactor(140, 'legacy-warp')).toBeCloseTo(0.56, 2);
    expect(computeTrimExtrusionFactor(165, 'legacy-warp')).toBeCloseTo(0.12, 5);

    const ignA = interleavedGradientNoise(10.5, 20.5);
    expect(ignA).toBeGreaterThanOrEqual(0);
    expect(ignA).toBeLessThan(1);
    expect(interleavedGradientNoise(10.5, 20.5)).toBe(ignA);

    coreMat.dispose();
    propMat.dispose();
    trimMat.dispose();
    resetCityConfig();
    updateAnalyticNightUniforms();
  });

  it('defaults to aaa-rigid and enforces zero un-gated vertex warping on trees and parked coupes', () => {
    resetCityConfig();
    expect(CITY_CONFIG.streaming.lodFadeMode).toBe('aaa-rigid');

    const makeFakeShader = () => ({
      uniforms: {} as Record<string, THREE.IUniform>,
      vertexShader: '#include <common>\nvoid main() {\n#include <begin_vertex>\n#include <project_vertex>\n}',
      fragmentShader:
        '#include <common>\nvoid main() {\n#include <color_fragment>\n#include <map_fragment>\n#include <roughnessmap_fragment>\n#include <metalnessmap_fragment>\n#include <emissivemap_fragment>\n#include <lights_fragment_begin>\n#include <opaque_fragment>\n}',
    });

    // 1. Trees: complementary IGN cross-dissolve, scale locked to 1.0 in aaa-rigid across 70..170 m.
    const treeMat = injectAnalyticNightLighting(new THREE.MeshStandardMaterial(), {
      distanceFade: true,
      treeFoliage: true,
    });
    const treeShader = makeFakeShader();
    treeMat.onBeforeCompile(treeShader as unknown as THREE.WebGLProgramParametersWithUniforms, {} as THREE.WebGLRenderer);
    expect(treeShader.vertexShader).toContain('if ( uRigidLodFade < 0.5 )');
    expect(treeShader.vertexShader).toContain('vTreeBlend = treeBlend;');
    expect(treeShader.fragmentShader).toContain('vTreeImpostor < 0.5 && treeIgn < vTreeBlend');
    expect(treeShader.fragmentShader).toContain('vTreeImpostor > 0.5 && treeIgn >= vTreeBlend');
    for (const d of [70, 76, 82, 88, 94, 125, 145, 170]) {
      const rigid = computeTreeLodState(d, 'aaa-rigid', 82, 14);
      expect(rigid.cardScale).toBe(1.0);
      expect(rigid.impostorScale).toBe(1.0);
    }
    const legacyMid = computeTreeLodState(82, 'legacy-warp', 82, 14);
    expect(legacyMid.cardScale).toBeCloseTo(0.5, 5);
    expect(legacyMid.impostorScale).toBeCloseTo(0.5, 5);

    // 2. Parked cars (`sportCoupe.ts`): carScale gated by uRigidLodFade < 0.5 + IGN discard in aaa-rigid.
    const carMat = createSportCoupeMaterial();
    const carShader = makeFakeShader();
    carMat.onBeforeCompile(carShader as unknown as THREE.WebGLProgramParametersWithUniforms, {} as THREE.WebGLRenderer);
    expect(carShader.vertexShader).toContain('if ( uRigidLodFade < 0.5 )');
    expect(carShader.vertexShader).toContain('transformed *= carScale;');
    expect(carShader.fragmentShader).toContain('if ( carAlpha <= carIgn ) discard;');

    // 3. CORE_SHELL remains strictly discard-free.
    const coreMat = injectAnalyticNightLighting(new THREE.MeshStandardMaterial(), {
      isBuildingFacade: true,
    });
    const coreShader = makeFakeShader();
    coreMat.onBeforeCompile(coreShader as unknown as THREE.WebGLProgramParametersWithUniforms, {} as THREE.WebGLRenderer);
    expect(coreShader.fragmentShader).not.toMatch(/\bdiscard\b/);

    treeMat.dispose();
    carMat.dispose();
    coreMat.dispose();
  });

  it('ramps aaa-rigid per-chunk detail arrival from 0 -> distanceAlpha with specular AA and zero extra attributes', () => {
    const makeFakeShader = () => ({
      uniforms: {} as Record<string, THREE.IUniform>,
      vertexShader: '#include <common>\nvoid main() {\n#include <begin_vertex>\n#include <project_vertex>\n}',
      fragmentShader:
        '#include <common>\nvoid main() {\n#include <map_fragment>\n#include <roughnessmap_fragment>\n#include <lights_fragment_begin>\n#include <opaque_fragment>\n}',
    });

    // Slot-packed uniform round-trip & clamping (zero extra vertex attributes).
    setChunkDetailFade(7, 0.0);
    expect(getChunkDetailFade(7)).toBe(0.0);
    setChunkDetailFade(7, 0.42);
    expect(getChunkDetailFade(7)).toBeCloseTo(0.42, 5);
    setChunkDetailFade(7, 2.5);
    expect(getChunkDetailFade(7)).toBe(1.0);
    setChunkDetailFade(7, -1.0);
    expect(getChunkDetailFade(7)).toBe(0.0);
    resetAllChunkSlotVisibility(true);
    expect(getChunkDetailFade(7)).toBe(1.0);

    const detailMat = injectAnalyticNightLighting(new THREE.MeshStandardMaterial(), {
      distanceFade: true,
      isBuildingFacade: true,
    });
    const detailShader = makeFakeShader();
    detailMat.onBeforeCompile(detailShader as unknown as THREE.WebGLProgramParametersWithUniforms, {} as THREE.WebGLRenderer);
    expect(detailShader.uniforms.uChunkDetailFade).toBe(CHUNK_VISIBILITY_UNIFORMS.uChunkDetailFade);
    expect(detailShader.vertexShader).toContain('uChunkDetailFade[anVecIdx]');
    expect(detailShader.vertexShader).toContain('vDetailArrival =');
    expect(detailShader.fragmentShader).toContain('min( anLodAlpha, vDetailArrival )');
    expect(detailShader.fragmentShader).toContain('dFdx( vAnalyticWorldNormal )');
    expect(detailShader.fragmentShader).toContain('dFdy( vAnalyticWorldNormal )');
    expect(detailShader.fragmentShader).toContain('outgoingLight *= mix( 0.72, 1.0, anCombinedAlpha )');

    // CORE_SHELL stays strictly discard-free.
    const coreMat = injectAnalyticNightLighting(new THREE.MeshStandardMaterial(), {
      isBuildingFacade: true,
    });
    const coreShader = makeFakeShader();
    coreMat.onBeforeCompile(coreShader as unknown as THREE.WebGLProgramParametersWithUniforms, {} as THREE.WebGLRenderer);
    expect(coreShader.fragmentShader).not.toMatch(/\bdiscard\b/);

    detailMat.dispose();
    coreMat.dispose();
  });
});
