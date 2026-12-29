import * as THREE from 'three';
import { CITY_CONFIG } from '../config/cityConfig';

/**
 * Shared live uniform block for zero-cost C1-continuous analytic Manhattan night lighting.
 * All injected PBR materials reference these exact uniform objects so lighting updates
 * propagate city-wide in O(1) with zero dynamic SpotLights/PointLights.
 */
export const ANALYTIC_NIGHT_UNIFORMS = {
  uNightFactor: { value: 0.0 },
  uStreetLightIntensity: { value: CITY_CONFIG.streetscape.streetLightIntensity },
  uStorefrontSpillIntensity: { value: CITY_CONFIG.streetscape.storefrontSpillIntensity },
  uUpperFacadeBrightness: { value: CITY_CONFIG.lighting.upperFacadeBrightness },
  uBlockPitch: { value: 38.0 },
  uBuildingHalf: { value: 12.0 },
  uStreetLightColor: { value: new THREE.Color('#ffe4bd') }, // Crisp 3800K warm-white NYC LED
  uStorefrontColor: { value: new THREE.Color('#ffd699') },
};

export interface AnalyticNightInjectOptions {
  /** Multiplier for streetlamp diffuse/specular response (default 1.0). */
  streetScale?: number;
  /** Multiplier for ground-floor storefront spill response (default 1.0). */
  storefrontScale?: number;
  /** Enables upper-skyscraper twilight readability floor (`y > 12m`) for building facades. */
  isBuildingFacade?: boolean;
}

/**
 * Updates shared analytic night lighting uniforms from CITY_CONFIG with zero rebuilds.
 */
export function updateAnalyticNightUniforms(): void {
  const enabled =
    CITY_CONFIG.lighting.enabled &&
    CITY_CONFIG.streetscape.enabled &&
    CITY_CONFIG.streetscape.analyticNightLighting;
  const nightFactor = enabled
    ? Math.max(0, Math.min(1, (1.2 - CITY_CONFIG.lighting.sunIntensity) / 0.65))
    : 0.0;

  ANALYTIC_NIGHT_UNIFORMS.uNightFactor.value = nightFactor;
  ANALYTIC_NIGHT_UNIFORMS.uStreetLightIntensity.value =
    CITY_CONFIG.streetscape.streetLightIntensity;
  ANALYTIC_NIGHT_UNIFORMS.uStorefrontSpillIntensity.value =
    CITY_CONFIG.streetscape.storefrontSpillIntensity;
  ANALYTIC_NIGHT_UNIFORMS.uUpperFacadeBrightness.value =
    CITY_CONFIG.lighting.upperFacadeBrightness;
}

const VERTEX_PARS = /* glsl */ `
  varying vec3 vAnalyticWorldPos;
  varying vec3 vAnalyticWorldNormal;
`;

const VERTEX_BODY = /* glsl */ `
  #include <project_vertex>
  {
    vec4 anWorldPos = vec4( transformed, 1.0 );
    #ifdef USE_INSTANCING
      anWorldPos = instanceMatrix * anWorldPos;
    #endif
    anWorldPos = modelMatrix * anWorldPos;
    vAnalyticWorldPos = anWorldPos.xyz;

    vec3 anNormal = objectNormal;
    #ifdef USE_INSTANCING
      anNormal = mat3( instanceMatrix ) * anNormal;
    #endif
    vAnalyticWorldNormal = normalize( mat3( modelMatrix ) * anNormal );
  }
`;

const FRAGMENT_PARS = /* glsl */ `
  uniform float uNightFactor;
  uniform float uStreetLightIntensity;
  uniform float uStorefrontSpillIntensity;
  uniform float uUpperFacadeBrightness;
  uniform float uBlockPitch;
  uniform float uBuildingHalf;
  uniform vec3 uStreetLightColor;
  uniform vec3 uStorefrontColor;
  uniform float uAnalyticStreetScale;
  uniform float uAnalyticStorefrontScale;
  uniform float uAnalyticIsBuilding;

  varying vec3 vAnalyticWorldPos;
  varying vec3 vAnalyticWorldNormal;
`;

const FRAGMENT_BODY = /* glsl */ `
  if ( uNightFactor > 0.01 ) {
    vec3 anN = normalize( vAnalyticWorldNormal );
    vec3 anV = normalize( cameraPosition - vAnalyticWorldPos );
    float anSpecPow = mix( 64.0, 10.0, clamp( roughnessFactor, 0.0, 1.0 ) );
    float anSpecScale = ( 1.0 - clamp( roughnessFactor, 0.0, 1.0 ) ) * 0.65;

    // 1. C1-continuous streetlamp & intersection lighting (zero mod/cell-boundary seams).
    if ( vAnalyticWorldPos.y < 24.0 ) {
      float anHeightFade = 1.0 - smoothstep( 10.0, 23.0, vAnalyticWorldPos.y );
      float streetDiff = 0.0;
      float streetSpec = 0.0;

      // 1a. Sum nearest 2x2 block intersections with smooth Gaussian falloff (decays < 0.0004 at 38m).
      vec2 intBase = floor( vAnalyticWorldPos.xz / uBlockPitch - 0.5 );
      for ( int ox = 0; ox < 2; ox++ ) {
        for ( int oz = 0; oz < 2; oz++ ) {
          vec2 intPos = ( intBase + vec2( float( ox ), float( oz ) ) + 0.5 ) * uBlockPitch;
          vec3 toInt = vec3( intPos.x - vAnalyticWorldPos.x, 6.4 - vAnalyticWorldPos.y, intPos.y - vAnalyticWorldPos.z );
          float d2 = dot( toInt, toInt );
          float att = 0.72 * exp( -d2 * 0.0055 );
          vec3 dir = toInt * inversesqrt( max( d2, 0.25 ) );
          streetDiff += att * max( dot( anN, dir ), 0.34 );
          streetSpec += att * pow( max( dot( anN, normalize( dir + anV ) ), 0.0 ), anSpecPow );
        }
      }

      // 1b. Sum nearest 3 streetlamp intervals (-1, 0, +1, spacing = 19m) along nearest avenue & cross-street.
      // Gaussian exp(-d2 * 0.018) decays to < 0.0015 at 19m mid-block boundary -> completely seamless.
      float lampStep = uBlockPitch * 0.5;
      float aveX = ( floor( vAnalyticWorldPos.x / uBlockPitch ) + 0.5 ) * uBlockPitch;
      float stZ = ( floor( vAnalyticWorldPos.z / uBlockPitch ) + 0.5 ) * uBlockPitch;
      float baseLampZ = floor( vAnalyticWorldPos.z / lampStep + 0.5 ) * lampStep;
      float baseLampX = floor( vAnalyticWorldPos.x / lampStep + 0.5 ) * lampStep;

      for ( int k = -1; k <= 1; k++ ) {
        float fk = float( k );
        vec3 toAve = vec3( aveX - vAnalyticWorldPos.x, 5.6 - vAnalyticWorldPos.y, ( baseLampZ + fk * lampStep ) - vAnalyticWorldPos.z );
        float d2Ave = dot( toAve, toAve );
        float attAve = 0.52 * exp( -d2Ave * 0.018 );
        vec3 dirAve = toAve * inversesqrt( max( d2Ave, 0.25 ) );
        streetDiff += attAve * max( dot( anN, dirAve ), 0.30 );
        streetSpec += attAve * pow( max( dot( anN, normalize( dirAve + anV ) ), 0.0 ), anSpecPow );

        vec3 toSt = vec3( ( baseLampX + fk * lampStep ) - vAnalyticWorldPos.x, 5.6 - vAnalyticWorldPos.y, stZ - vAnalyticWorldPos.z );
        float d2St = dot( toSt, toSt );
        float attSt = 0.52 * exp( -d2St * 0.018 );
        vec3 dirSt = toSt * inversesqrt( max( d2St, 0.25 ) );
        streetDiff += attSt * max( dot( anN, dirSt ), 0.30 );
        streetSpec += attSt * pow( max( dot( anN, normalize( dirSt + anV ) ), 0.0 ), anSpecPow );
      }

      // Softly compress peak intensity on asphalt so white zebra crosswalks retain rich contrast.
      float clampedDiff = ( streetDiff / ( 1.0 + streetDiff * 0.28 ) ) * uStreetLightIntensity * uAnalyticStreetScale;
      float clampedSpec = streetSpec * anSpecScale * uStreetLightIntensity * uAnalyticStreetScale;

      // 2. Smooth ground-floor retail storefront sidewalk spill (y = 0m..5.5m).
      vec2 anCell = floor( ( vAnalyticWorldPos.xz + uBlockPitch * 0.5 ) / uBlockPitch );
      vec2 anAbs = abs( vAnalyticWorldPos.xz - anCell * uBlockPitch );
      vec2 dBox = max( anAbs - vec2( uBuildingHalf ), vec2( 0.0 ) );
      float distToFacade = length( dBox );
      float storeMask = ( 1.0 - smoothstep( 0.0, 4.2, distToFacade ) ) * ( 1.0 - smoothstep( 3.6, 5.6, vAnalyticWorldPos.y ) );
      float bayWave = 0.5 + 0.5 * sin( vAnalyticWorldPos.x * 0.55 + vAnalyticWorldPos.z * 0.43 );
      vec3 neonTint = mix( uStorefrontColor, vec3( 1.0, 0.745, 0.333 ), smoothstep( 0.4, 0.8, bayWave ) );
      neonTint = mix( neonTint, vec3( 0.831, 0.941, 1.0 ), smoothstep( 0.88, 0.98, bayWave ) * 0.5 );
      vec3 storeGlow = neonTint * ( storeMask * 0.36 * uStorefrontSpillIntensity * uAnalyticStorefrontScale );

      vec3 analyticDiffuse = ( uStreetLightColor * clampedDiff + storeGlow ) * diffuseColor.rgb;
      vec3 analyticSpecular = uStreetLightColor * clampedSpec;
      outgoingLight += ( analyticDiffuse + analyticSpecular ) * uNightFactor * anHeightFade;
    }

    // 3. Upper-skyscraper twilight readability floor (y > 10m) so tall shafts & mullions never vanish into black.
    if ( uAnalyticIsBuilding > 0.5 ) {
      float upperMask = smoothstep( 8.0, 22.0, vAnalyticWorldPos.y );
      float skyFacing = 0.55 + 0.45 * max( anN.y, 0.0 );
      vec3 twilightFill = vec3( 0.065, 0.088, 0.132 ) * diffuseColor.rgb * skyFacing;
      float upperLift = max( 0.0, uUpperFacadeBrightness - 0.35 ) * 0.95;
      outgoingLight += twilightFill * upperMask * upperLift * uNightFactor;
    }
  }
  #include <opaque_fragment>
`;

/**
 * Injects zero-cost C1-continuous world-space analytic Manhattan street-grid lighting
 * and upper-skyscraper twilight readability into any MeshStandardMaterial via onBeforeCompile.
 */
export function injectAnalyticNightLighting<T extends THREE.MeshStandardMaterial>(
  material: T,
  options: AnalyticNightInjectOptions = {},
): T {
  const streetScale = options.streetScale ?? 1.0;
  const storefrontScale = options.storefrontScale ?? 1.0;
  const isBuildingFacade = options.isBuildingFacade ? 1.0 : 0.0;

  material.onBeforeCompile = (shader) => {
    shader.uniforms.uNightFactor = ANALYTIC_NIGHT_UNIFORMS.uNightFactor;
    shader.uniforms.uStreetLightIntensity = ANALYTIC_NIGHT_UNIFORMS.uStreetLightIntensity;
    shader.uniforms.uStorefrontSpillIntensity = ANALYTIC_NIGHT_UNIFORMS.uStorefrontSpillIntensity;
    shader.uniforms.uUpperFacadeBrightness = ANALYTIC_NIGHT_UNIFORMS.uUpperFacadeBrightness;
    shader.uniforms.uBlockPitch = ANALYTIC_NIGHT_UNIFORMS.uBlockPitch;
    shader.uniforms.uBuildingHalf = ANALYTIC_NIGHT_UNIFORMS.uBuildingHalf;
    shader.uniforms.uStreetLightColor = ANALYTIC_NIGHT_UNIFORMS.uStreetLightColor;
    shader.uniforms.uStorefrontColor = ANALYTIC_NIGHT_UNIFORMS.uStorefrontColor;
    shader.uniforms.uAnalyticStreetScale = { value: streetScale };
    shader.uniforms.uAnalyticStorefrontScale = { value: storefrontScale };
    shader.uniforms.uAnalyticIsBuilding = { value: isBuildingFacade };

    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', `#include <common>\n${VERTEX_PARS}`)
      .replace('#include <project_vertex>', VERTEX_BODY);

    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', `#include <common>\n${FRAGMENT_PARS}`)
      .replace('#include <opaque_fragment>', FRAGMENT_BODY);
  };

  material.customProgramCacheKey = () =>
    `analytic-night-v2-${streetScale}-${storefrontScale}-${isBuildingFacade}`;
  return material;
}
