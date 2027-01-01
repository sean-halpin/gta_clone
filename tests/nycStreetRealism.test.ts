import { describe, expect, it } from 'vitest';
import agentsMd from '../AGENTS.md?raw';
import analyticNightSrc from '../src/lighting/analyticNightLighting.ts?raw';
import horizonImpostorsSrc from '../src/world/horizonImpostors.ts?raw';
import infiniteGroundSrc from '../src/world/infiniteGround.ts?raw';
import interiorWindowsSrc from '../src/world/manhattan/interiorWindows.ts?raw';
import windowPaneLightingSrc from '../src/lighting/windowPaneLighting.ts?raw';
import { ANALYTIC_NIGHT_UNIFORMS } from '../src/lighting/analyticNightLighting';
import { DEFAULT_CITY_CONFIG } from '../src/world/config';
import { NYC_TAXI_YELLOW } from '../src/world/sportCoupe';
import { computeCellStreetProps, STREET_ELEVATION } from '../src/world/streetscape';
import { InfiniteGroundPlane } from '../src/world/infiniteGround';
import { MOOD_PRESETS, CITY_CONFIG } from '../src/config/cityConfig';

describe('NYC street-level realism & cross-tier parity', () => {
  it('codifies Cross-Tier Visual, LOD & Lighting Parity Contract in AGENTS.md', () => {
    expect(agentsMd).toContain('## Cross-Tier Visual, LOD & Lighting Parity Contract');
    expect(agentsMd).toContain('buildHlodMacroMassingBoxes');
    expect(agentsMd).toContain('horizonShadowMap.ts');
    expect(agentsMd).toContain('public/assets/impostors/*');
  });

  it('keeps infiniteGround.ts strictly discard-free with fwidth analytical AA and NYC grit features', () => {
    const fragStart = infiniteGroundSrc.indexOf('const GROUND_FRAGMENT_SHADER');
    const fragEnd = infiniteGroundSrc.indexOf('export class InfiniteGroundPlane');
    const frag = infiniteGroundSrc.slice(fragStart, fragEnd);

    expect(frag).not.toMatch(/\bdiscard\b/);
    expect(frag).toContain('float filteredBox(');
    expect(frag).toContain('float filteredPulseWave(');
    expect(frag).toContain('fwidth(vWorldPos.xz)');
    // Utility-cut tar patches, crack seams, manhole covers, storm grates, worn crosswalks, ADA curb pads
    expect(frag).toContain('inPatchBox');
    expect(frag).toContain('crackLine');
    expect(frag).toContain('manholeMask');
    expect(frag).toContain('grateMask');
    expect(frag).toContain('crosswalkWear');
    expect(frag).toContain('adaYellow');
    expect(frag).toContain('curbMask');
  });

  it('keeps horizonImpostors.ts strictly discard-free and synced with analyticNightLighting.ts twilight fill', () => {
    expect(horizonImpostorsSrc).not.toMatch(/\bdiscard\s*;/);
    expect(analyticNightSrc).toContain('vec3( 0.095, 0.125, 0.155 )');
    expect(horizonImpostorsSrc).toContain('vec3(0.095, 0.125, 0.155)');
    // Ground-floor crushed-black lift present on LOD0 building bases
    expect(analyticNightSrc).toContain('vec3( 0.05 )');
    expect(analyticNightSrc).toContain('anBaseMinAlbedo');
  });

  it('shares live uniform objects between analyticNightLighting.ts and infiniteGround.ts', () => {
    const ground = new InfiniteGroundPlane(DEFAULT_CITY_CONFIG);
    try {
      expect(ground.material.uniforms.uAmbientShadowFloor).toBe(ANALYTIC_NIGHT_UNIFORMS.uAmbientShadowFloor);
      expect(ground.material.uniforms.uCanyonBounceIntensity).toBe(ANALYTIC_NIGHT_UNIFORMS.uCanyonBounceIntensity);
      expect(ground.material.uniforms.uCanyonBounceColor).toBe(ANALYTIC_NIGHT_UNIFORMS.uCanyonBounceColor);
      expect(ground.material.uniforms.uFogColor).toBe(ANALYTIC_NIGHT_UNIFORMS.uFogColor);
      expect(ground.material.uniforms.uNightFactor).toBe(ANALYTIC_NIGHT_UNIFORMS.uNightFactor);
    } finally {
      ground.dispose();
    }
  });

  it('assigns NYC yellow cabs deterministically at ~20-25% of parked vehicles', () => {
    const prevChance = CITY_CONFIG.streetscape.carSpawnChance;
    const prevEnabled = CITY_CONFIG.streetscape.parkedCarsEnabled;
    const prevStreet = CITY_CONFIG.streetscape.enabled;
    CITY_CONFIG.streetscape.enabled = true;
    CITY_CONFIG.streetscape.parkedCarsEnabled = true;
    CITY_CONFIG.streetscape.carSpawnChance = 1.0;

    try {
      const sidewalkExtent = DEFAULT_CITY_CONFIG.buildingSize + STREET_ELEVATION.sidewalkWidth * 2;
      let totalCars = 0;
      let taxiCount = 0;
      for (let i = 0; i < 400; i++) {
        const props = computeCellStreetProps(1000 + i * 37, sidewalkExtent);
        for (const car of props.parkedCars) {
          totalCars++;
          if (car.colorHex === NYC_TAXI_YELLOW) taxiCount++;
        }
      }
      expect(totalCars).toBeGreaterThan(300);
      const ratio = taxiCount / totalCars;
      expect(ratio).toBeGreaterThanOrEqual(0.18);
      expect(ratio).toBeLessThanOrEqual(0.30);

      // Deterministic check
      const a = computeCellStreetProps(12345, sidewalkExtent);
      const b = computeCellStreetProps(12345, sidewalkExtent);
      expect(a.parkedCars).toEqual(b.parkedCars);
    } finally {
      CITY_CONFIG.streetscape.carSpawnChance = prevChance;
      CITY_CONFIG.streetscape.parkedCarsEnabled = prevEnabled;
      CITY_CONFIG.streetscape.enabled = prevStreet;
    }
  });

  it('packs 4 deterministic storefront interior archetypes including rolled security gates', () => {
    expect(interiorWindowsSrc).toContain('canvas.width = tile * 4');
    expect(interiorWindowsSrc).toContain('6000K fluorescent');
    expect(interiorWindowsSrc).toContain('2700K diner');
    expect(interiorWindowsSrc).toContain('steel-blue bank');
    expect(interiorWindowsSrc).toContain('rolled security-gate');
    expect(windowPaneLightingSrc).toContain('if (styleId > 2.5)');
    expect(windowPaneLightingSrc).toContain('closedGateMask');
  });

  it('keeps cool-neutral concrete slate shadow presets (avoiding saturated cobalt fill)', () => {
    for (const preset of MOOD_PRESETS) {
      if (preset.id === 'crisp-morning' || preset.id === 'golden-hour') {
        const cfg = structuredClone(CITY_CONFIG);
        preset.apply(cfg);
        // Blue channel should not wildly dominate red channel
        const r = parseInt(cfg.lighting.hemiSkyColor.slice(1, 3), 16);
        const b = parseInt(cfg.lighting.hemiSkyColor.slice(5, 7), 16);
        expect(b - r).toBeLessThanOrEqual(55);
      }
    }
  });
});
