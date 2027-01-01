import { describe, expect, it } from 'vitest';
import { HORIZON_SHADOW_GLSL } from '../src/lighting/horizonShadow';
import infiniteGroundSrc from '../src/world/infiniteGround.ts?raw';
import analyticSrc from '../src/lighting/analyticNightLighting.ts?raw';
import streetscapeSrc from '../src/world/streetscape.ts?raw';
import horizonImpostorsSrc from '../src/world/horizonImpostors.ts?raw';
import mainSrc from '../src/main.ts?raw';
import surfaceMapsSrc from '../src/world/manhattan/surfaceMaps.ts?raw';
import treesSrc from '../src/world/trees.ts?raw';
import cityConfigSrc from '../src/config/cityConfig.ts?raw';

describe('Avenue Temporal Flicker & Analytical AA Stability', () => {
  it('infiniteGround.ts uses analytical fwidth box filtering, distance fade, grazing clamp, and zero discard', () => {
    const fragStart = infiniteGroundSrc.indexOf('const GROUND_FRAGMENT_SHADER');
    const fragEnd = infiniteGroundSrc.indexOf('export class InfiniteGroundPlane');
    const frag = infiniteGroundSrc.slice(fragStart, fragEnd);

    expect(frag).toContain('fwidth(vWorldPos.xz)');
    expect(frag).toContain('float filteredBox(');
    expect(frag).toContain('float filteredPulseWave(');
    expect(frag).toContain('smoothstep(150.0, 320.0, vFogDepth)');
    expect(frag).toContain('grazeDistFade');
    expect(frag).toContain('grazingSuppress');
    expect(frag).not.toMatch(/\bdiscard\b/);
  });

  it('horizonShadow.ts removes sub-pixel raymarch jitter for deterministic distant canyon shadows', () => {
    expect(HORIZON_SHADOW_GLSL).not.toContain('worldJitterHash');
    expect(HORIZON_SHADOW_GLSL).toContain('smoothstep(rayHeight - penumbra, rayHeight + penumbra, roofHeight)');
  });

  it('prop-lamp-lens applies smooth 70-130m emissive taper and building facades run specular AA', () => {
    expect(analyticSrc).toContain('LAMP_LENS_TAPER_FRAGMENT');
    expect(analyticSrc).toContain('smoothstep( 70.0, 130.0, anLampDist )');
    expect(analyticSrc).toContain('totalEmissiveRadiance *= anLampTaper;');
    expect(analyticSrc).toContain('dFdx( vAnalyticWorldNormal )');
    expect(analyticSrc).toContain('anGrazingFloor');
    expect(analyticSrc).toContain('hasDistanceFade || isBuildingFacade > 0.5');

    expect(streetscapeSrc).toContain('lampLensTaper: true');
  });

  it('horizonImpostors.ts applies specular + grazing AA to all surfaces and stays discard-free', () => {
    expect(horizonImpostorsSrc).toContain('impGrazingFloor');
    expect(horizonImpostorsSrc).toContain(
      'roughnessFactor = clamp(impRoughness + impSpecularAa + impGrazingFloor, 0.04, 1.0);',
    );
    const fragBlocks = horizonImpostorsSrc.match(/gl_FragColor[\s\S]{0,600}/g) ?? [];
    for (const block of fragBlocks) {
      expect(block).not.toMatch(/\bdiscard\b/);
    }
  });

  it('UnrealBloomPass high-pass applies 4-tap Karis weighting and soft-knee luminance clamp', () => {
    expect(mainSrc).toContain('bloomPass.materialHighPassFilter.fragmentShader');
    expect(mainSrc).toContain('float w0 = 1.0 / ( 1.0 + max( luminance( c0 ), 0.0 ) );');
    expect(mainSrc).toContain('float softPeak = min( v, 3.6 );');
  });

  it('procedural and impostor textures configure trilinear mipmaps and hero anisotropy >= 4', () => {
    expect(streetscapeSrc).toContain('THREE.LinearMipmapLinearFilter');
    expect(surfaceMapsSrc).toContain('THREE.LinearMipmapLinearFilter');
    expect(treesSrc).toContain('THREE.LinearMipmapLinearFilter');
    expect(horizonImpostorsSrc).toContain('THREE.LinearMipmapLinearFilter');
    expect(streetscapeSrc).toContain("configureTexture(new THREE.CanvasTexture(canvas), false, true, 'hero')");
    expect(cityConfigSrc).toMatch(/anisotropyCap:\s*'4'/);
  });
});
