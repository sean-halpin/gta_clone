import * as THREE from 'three';
import { CITY_CONFIG } from '../config/cityConfig';

/**
 * Shared live uniform block for zero-cost analytic Manhattan street-grid night lighting.
 * All injected PBR materials reference these exact uniform objects so lighting updates
 * propagate city-wide in O(1) with zero dynamic SpotLights/PointLights.
 */
export const ANALYTIC_NIGHT_UNIFORMS = {
  uNightFactor: { value: 0.0 },
  uStreetLightIntensity: { value: CITY_CONFIG.streetscape.streetLightIntensity },
  uStorefrontSpillIntensity: { value: CITY_CONFIG.streetscape.storefrontSpillIntensity },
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
    ? Math.max(0, Math.min(1, (1.2 - CITY_CONFIG.lighting.sunIntensity) / 0.75))
    : 0.0;

  ANALYTIC_NIGHT_UNIFORMS.uNightFactor.value = nightFactor;
  ANALYTIC_NIGHT_UNIFORMS.uStreetLightIntensity.value =
    CITY_CONFIG.streetscape.streetLightIntensity;
  ANALYTIC_NIGHT_UNIFORMS.uStorefrontSpillIntensity.value =
    CITY_CONFIG.streetscape.storefrontSpillIntensity;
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
  uniform float uBlockPitch;
  uniform float uBuildingHalf;
  uniform vec3 uStreetLightColor;
  uniform vec3 uStorefrontColor;
  uniform float uAnalyticStreetScale;
  uniform float uAnalyticStorefrontScale;

  varying vec3 vAnalyticWorldPos;
  varying vec3 vAnalyticWorldNormal;
`;

const FRAGMENT_BODY = /* glsl */ `
  if ( uNightFactor > 0.01 && vAnalyticWorldPos.y < 22.0 ) {
    vec3 anN = normalize( vAnalyticWorldNormal );
    vec3 anV = normalize( cameraPosition - vAnalyticWorldPos );
    float anHeightFade = 1.0 - smoothstep( 10.0, 21.0, vAnalyticWorldPos.y );

    // Wrap world XZ into Manhattan cell-local coordinates in [-19, +19].
    vec2 anCell = floor( ( vAnalyticWorldPos.xz + uBlockPitch * 0.5 ) / uBlockPitch );
    vec2 anLocal = vAnalyticWorldPos.xz - anCell * uBlockPitch;
    vec2 anAbs = abs( anLocal );
    vec2 anSign = vec2( anLocal.x >= 0.0 ? 1.0 : -1.0, anLocal.y >= 0.0 ? 1.0 : -1.0 );

    // 1. Continuous C1-smooth curbside streetlamps + bright intersection overhead wash (zero sign-flip seams).
    float curbLampOffset = uBuildingHalf + 3.2; // 15.2m (cobra-head arm over roadbed)
    float halfPitch = uBlockPitch * 0.5;        // 19.0m (intersection center)

    // Nearest point on X-side curb lamp line (continuous across mid-block)
    vec3 lampA = vec3( anSign.x * curbLampOffset, 5.5, clamp( anLocal.y, -8.5, 8.5 ) );
    vec3 toA = lampA - vec3( anLocal.x, vAnalyticWorldPos.y, anLocal.y );
    float d2A = dot( toA, toA );
    vec3 dirA = toA * inversesqrt( max( d2A, 0.25 ) );
    float poolModA = 0.86 + 0.14 * cos( anLocal.y * 0.74 );
    float attA = poolModA / ( 1.0 + d2A * 0.026 );
    float ndlA = max( dot( anN, dirA ), 0.28 );

    // Nearest point on Z-side curb lamp line (continuous across mid-block)
    vec3 lampB = vec3( clamp( anLocal.x, -8.5, 8.5 ), 5.5, anSign.y * curbLampOffset );
    vec3 toB = lampB - vec3( anLocal.x, vAnalyticWorldPos.y, anLocal.y );
    float d2B = dot( toB, toB );
    vec3 dirB = toB * inversesqrt( max( d2B, 0.25 ) );
    float poolModB = 0.86 + 0.14 * cos( anLocal.x * 0.74 );
    float attB = poolModB / ( 1.0 + d2B * 0.026 );
    float ndlB = max( dot( anN, dirB ), 0.28 );

    // Bright intersection overhead wash (eliminates pitch-black crossroads completely)
    vec3 lampInt = vec3( anSign.x * halfPitch, 6.4, anSign.y * halfPitch );
    vec3 toInt = lampInt - vec3( anLocal.x, vAnalyticWorldPos.y, anLocal.y );
    float d2Int = dot( toInt, toInt );
    vec3 dirInt = toInt * inversesqrt( max( d2Int, 0.25 ) );
    float attInt = 1.15 / ( 1.0 + d2Int * 0.014 );
    float ndlInt = max( dot( anN, dirInt ), 0.35 );

    // Wet-asphalt & metallic car specular highlights driven by PBR roughnessFactor.
    float specPow = mix( 64.0, 10.0, clamp( roughnessFactor, 0.0, 1.0 ) );
    float specScale = ( 1.0 - clamp( roughnessFactor, 0.0, 1.0 ) ) * 0.75;
    float specA = pow( max( dot( anN, normalize( dirA + anV ) ), 0.0 ), specPow ) * attA;
    float specB = pow( max( dot( anN, normalize( dirB + anV ) ), 0.0 ), specPow ) * attB;
    float specInt = pow( max( dot( anN, normalize( dirInt + anV ) ), 0.0 ), specPow ) * attInt;

    float streetDiff = ( attA * ndlA + attB * ndlB + attInt * ndlInt ) * uStreetLightIntensity * uAnalyticStreetScale;
    float streetSpec = ( specA + specB + specInt ) * specScale * uStreetLightIntensity * uAnalyticStreetScale;

    // 2. Warm ground-floor retail storefront sidewalk spill (y = 0m..5.5m) with subtle NYC neon accents.
    vec2 dBox = max( anAbs - vec2( uBuildingHalf ), vec2( 0.0 ) );
    float distToFacade = length( dBox );
    float storeMask = ( 1.0 - smoothstep( 0.0, 4.2, distToFacade ) ) * ( 1.0 - smoothstep( 3.6, 5.6, vAnalyticWorldPos.y ) );
    float bayWave = 0.5 + 0.5 * sin( vAnalyticWorldPos.x * 0.55 + vAnalyticWorldPos.z * 0.43 );
    vec3 neonTint = mix( uStorefrontColor, vec3( 1.0, 0.745, 0.333 ), smoothstep( 0.4, 0.8, bayWave ) );
    neonTint = mix( neonTint, vec3( 0.831, 0.941, 1.0 ), smoothstep( 0.88, 0.98, bayWave ) * 0.55 );
    vec3 storeGlow = neonTint * ( storeMask * 0.40 * uStorefrontSpillIntensity * uAnalyticStorefrontScale );

    vec3 analyticDiffuse = ( uStreetLightColor * streetDiff + storeGlow ) * diffuseColor.rgb;
    vec3 analyticSpecular = uStreetLightColor * streetSpec;

    outgoingLight += ( analyticDiffuse + analyticSpecular ) * uNightFactor * anHeightFade;
  }
  #include <opaque_fragment>
`;

/**
 * Injects zero-cost world-space analytic Manhattan street-grid lighting into any
 * MeshStandardMaterial / MeshPhysicalMaterial via onBeforeCompile.
 */
export function injectAnalyticNightLighting<T extends THREE.MeshStandardMaterial>(
  material: T,
  options: AnalyticNightInjectOptions = {},
): T {
  const streetScale = options.streetScale ?? 1.0;
  const storefrontScale = options.storefrontScale ?? 1.0;

  material.onBeforeCompile = (shader) => {
    shader.uniforms.uNightFactor = ANALYTIC_NIGHT_UNIFORMS.uNightFactor;
    shader.uniforms.uStreetLightIntensity = ANALYTIC_NIGHT_UNIFORMS.uStreetLightIntensity;
    shader.uniforms.uStorefrontSpillIntensity = ANALYTIC_NIGHT_UNIFORMS.uStorefrontSpillIntensity;
    shader.uniforms.uBlockPitch = ANALYTIC_NIGHT_UNIFORMS.uBlockPitch;
    shader.uniforms.uBuildingHalf = ANALYTIC_NIGHT_UNIFORMS.uBuildingHalf;
    shader.uniforms.uStreetLightColor = ANALYTIC_NIGHT_UNIFORMS.uStreetLightColor;
    shader.uniforms.uStorefrontColor = ANALYTIC_NIGHT_UNIFORMS.uStorefrontColor;
    shader.uniforms.uAnalyticStreetScale = { value: streetScale };
    shader.uniforms.uAnalyticStorefrontScale = { value: storefrontScale };

    shader.vertexShader = shader.vertexShader
      .replace('#include <common>', `#include <common>\n${VERTEX_PARS}`)
      .replace('#include <project_vertex>', VERTEX_BODY);

    shader.fragmentShader = shader.fragmentShader
      .replace('#include <common>', `#include <common>\n${FRAGMENT_PARS}`)
      .replace('#include <opaque_fragment>', FRAGMENT_BODY);
  };

  material.customProgramCacheKey = () => `analytic-night-v1-${streetScale}-${storefrontScale}`;
  return material;
}
