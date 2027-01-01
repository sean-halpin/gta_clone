import * as THREE from 'three';
import { describe, expect, it } from 'vitest';
import impostorsSrc from '../src/world/horizonImpostors.ts?raw';
import mainSrc from '../src/main.ts?raw';
import dmSrc from '../src/debug/debugMenu.ts?raw';
import {
  CITY_CONFIG,
  loadCityConfigFromJson,
  resetCityConfig,
  serializeCityConfig,
} from '../src/config/cityConfig';
import { DEBUG_MENU_SECTIONS } from '../src/debug/debugMenu';
import {
  ANALYTIC_NIGHT_UNIFORMS,
  injectAnalyticNightLighting,
  updateAnalyticNightUniforms,
} from '../src/lighting/analyticNightLighting';

const REMOVED_KEYS: Array<{ section: string; key: string }> = [
  { section: 'streaming', key: 'outerDetailPadding' },
  { section: 'streaming', key: 'chunkShellDitherEnabled' },
  { section: 'horizon', key: 'impostorShaderDetail' },
  { section: 'horizon', key: 'impostorLightScale' },
  { section: 'horizon', key: 'impostorBevelStrength' },
  { section: 'horizon', key: 'impostorGlassFresnel' },
  { section: 'horizon', key: 'impostorGlassSpecular' },
  { section: 'horizon', key: 'envAmbientLiftColor' },
  { section: 'horizon', key: 'envAmbientLiftIntensity' },
  { section: 'horizon', key: 'shaderRooftopsEnabled' },
  { section: 'horizon', key: 'parapetShadowStrength' },
  { section: 'horizon', key: 'roofEquipmentEnabled' },
];

describe('Debug Menu wiring integrity', () => {
  it('ensures every declarative control has a non-empty tooltip and maps to a valid CITY_CONFIG path', () => {
    let count = 0;
    for (const section of DEBUG_MENU_SECTIONS) {
      const cfgSection = CITY_CONFIG[section.id] as Record<string, unknown>;
      expect(cfgSection, `Missing CITY_CONFIG section: ${section.id}`).toBeDefined();
      if (section.toggleKey) {
        expect(
          section.toggleKey in cfgSection,
          `Missing toggleKey ${section.id}.${section.toggleKey}`,
        ).toBe(true);
      }
      for (const ctrl of section.controls) {
        count += 1;
        expect(
          ctrl.key in cfgSection,
          `Missing config key ${section.id}.${ctrl.key}`,
        ).toBe(true);
        expect(
          (ctrl.tooltip ?? '').trim().length,
          `Tooltip too short for ${section.id}.${ctrl.key}`,
        ).toBeGreaterThanOrEqual(15);
      }
    }
    expect(count).toBeGreaterThan(250);
  });

  it('excludes all 12 removed dead / Early-Z hazard controls from DEBUG_MENU_SECTIONS', () => {
    for (const { section, key } of REMOVED_KEYS) {
      const sec = DEBUG_MENU_SECTIONS.find((s) => s.id === section);
      const hit = sec?.controls.find((c) => c.key === key);
      expect(hit, `Removed control ${section}.${key} still in DEBUG_MENU_SECTIONS`).toBeUndefined();
    }
  });

  it('clamps shadowDarkness slider max to 1.0 matching environment.ts', () => {
    const lighting = DEBUG_MENU_SECTIONS.find((s) => s.id === 'lighting');
    const ctrl = lighting?.controls.find((c) => c.key === 'shadowDarkness');
    expect(ctrl?.kind).toBe('range');
    if (ctrl?.kind === 'range') {
      expect(ctrl.max).toBe(1.0);
    }
  });

  it('loads legacy JSON containing the 12 removed keys without throwing', () => {
    resetCityConfig();
    const parsed = JSON.parse(serializeCityConfig()) as Record<string, Record<string, unknown>>;
    parsed.streaming.outerDetailPadding = 45;
    parsed.streaming.chunkShellDitherEnabled = true;
    parsed.horizon.impostorShaderDetail = false;
    parsed.horizon.impostorLightScale = 1.25;
    parsed.horizon.impostorBevelStrength = 0.7;
    parsed.horizon.impostorGlassFresnel = 1.1;
    parsed.horizon.impostorGlassSpecular = 0.3;
    parsed.horizon.envAmbientLiftColor = '#ffffff';
    parsed.horizon.envAmbientLiftIntensity = 0.2;
    parsed.horizon.shaderRooftopsEnabled = false;
    parsed.horizon.parapetShadowStrength = 0.5;
    parsed.horizon.roofEquipmentEnabled = false;
    const res = loadCityConfigFromJson(JSON.stringify(parsed));
    expect(res.ok).toBe(true);
    resetCityConfig();
  });

  it('keeps CORE_SHELL building materials free of fragment discard and gates bakedVertexAO via uniform', () => {
    const mat = injectAnalyticNightLighting(new THREE.MeshStandardMaterial({ vertexColors: true }), {
      isBuildingFacade: true,
    });
    const fakeShader = {
      uniforms: {} as Record<string, THREE.IUniform>,
      vertexShader: '#include <common>\nvoid main() {\n#include <project_vertex>\n}',
      fragmentShader: '#include <common>\n#include <color_fragment>\n#include <map_fragment>\n#include <roughnessmap_fragment>\n#include <emissivemap_fragment>\n#include <lights_fragment_begin>\n#include <opaque_fragment>\n#include <tonemapping_fragment>\n#include <fog_fragment>',
    };
    mat.onBeforeCompile(fakeShader as unknown as THREE.WebGLProgramParametersWithUniforms, {} as THREE.WebGLRenderer);
    expect(fakeShader.fragmentShader).not.toContain('discard;');
    expect(fakeShader.fragmentShader).toContain('uBakedVertexAoStrength');
    expect(mat.userData.analyticNightOptions?.chunkFade).toBeFalsy();

    const prev = CITY_CONFIG.materials.bakedVertexAO;
    try {
      CITY_CONFIG.materials.bakedVertexAO = false;
      updateAnalyticNightUniforms();
      expect(ANALYTIC_NIGHT_UNIFORMS.uBakedVertexAoStrength.value).toBe(0.0);
      CITY_CONFIG.materials.bakedVertexAO = true;
      updateAnalyticNightUniforms();
      expect(ANALYTIC_NIGHT_UNIFORMS.uBakedVertexAoStrength.value).toBe(1.0);
    } finally {
      CITY_CONFIG.materials.bakedVertexAO = prev;
      updateAnalyticNightUniforms();
      mat.dispose();
    }
  });

  it('triggers impostor full reset on lod1ProxyRadiusM, propagates skyDome updates to cityStreamer, and notifies on inline softBody edits', () => {
    expect(impostorsSrc).toContain('lod1RadiusCurrent !== this.lastLod1ProxyRadiusM');

    expect(mainSrc).toContain("key === 'lod1ProxyRadiusM'");
    expect(mainSrc).toMatch(/if \(section === 'skyDome'\) \{[\s\S]*?cityStreamer\.applyLiveConfig\(\);/);

    expect(dmSrc).toContain("this.applyChange('softBody', label, false);");
    expect(dmSrc).toContain("this.applyChange('softBody', 'tester', false);");
    expect(dmSrc).toContain("this.applyChange('softBody', 'strikeProfile', false);");
    expect(dmSrc).toContain('onResetInspectorPose');
    expect(dmSrc).not.toContain('wheelWellGuard');
  });
});
