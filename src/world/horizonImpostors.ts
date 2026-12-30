import * as THREE from 'three';
import { CITY_CONFIG, getSunAngles } from '../config/cityConfig';
import {
  ANALYTIC_NIGHT_UNIFORMS,
  SHARED_HEIGHT_FOG_GLSL,
} from '../lighting/analyticNightLighting';
import { generateCell } from './cityLayout';
import { type CityConfig, getCellSize } from './config';
import { ATMOSPHERE_FOG_GLSL, ATMOSPHERE_UNIFORMS, CITY_CLOUD_SHADOW_GLSL } from '../lighting/atmosphere';
import {
  CROWN_UPLIGHT_GLSL, FACADE_BAY_STRIDE, FACADE_LIGHT_UNIFORMS, ROOM_EMISSION_GLSL,
  ROOM_OCCUPANCY_GLSL, STOREFRONT_WINDOW_RATIOS, WINDOW_BLUEPRINT,
} from '../lighting/facadeLighting';
import { HORIZON_SHADOW_GLSL, HORIZON_SHADOW_UNIFORMS } from '../lighting/horizonShadow';
import { HorizonShadowMap } from './horizonShadowMap';
import {
  computeRooftopSilhouetteBoxes,
  computeTierLayout,
} from './manhattan/ManhattanBuildingGenerator';
import { type ArchitecturalStyle, METRIC, STYLE_PALETTES } from './manhattan/types';
import { stripHiddenBottomFaces } from './manhattan/geometryUtils';
import { RENDER_ORDER } from '../rendering/renderOrder';
import { canHideImpostorForChunk } from './chunkLifecycle';

const MAX_IMPOSTOR_INSTANCES = 28000;
const IMPOSTOR_REBUILD_STRIDE_CELLS = 5;

const IMPOSTOR_VERTEX_SHADER = /* glsl */ `
  attribute vec3 aMasonryColor;
  attribute vec3 aSpandrelColor;
  attribute vec3 aTrimColor;
  attribute vec4 aLayoutMetrics; // (floorHeight, bayWidth, podiumHeight, buildingSeed)
  attribute float aStyleId;
  attribute vec3 aTierBounds; // bottom, top, illuminated-crown bit
  attribute vec4 aWindowMetrics; // width ratio, height ratio, center height ratio, high seed bits
  attribute vec2 aLocalOrigin;
  attribute float aVisibility;

  uniform float uVertexAoIntensity;

  varying vec3 vWorldPos;
  varying vec3 vWorldNormal;
  varying vec3 vLocalNormal;
  varying vec3 vMasonryColor;
  varying vec3 vSpandrelColor;
  varying vec3 vTrimColor;
  flat varying vec4 vLayoutMetrics;
  flat varying vec4 vWindowMetrics;
  varying float vStyleId;
  varying vec3 vTierBounds;
  varying vec2 vLocalOrigin;
  varying float vAo;
  varying float vFogDepth;
  varying vec4 vRoofMetrics; // local XZ UV, tier XZ size in meters

  void main() {
    // Vertex-shader instance hiding once the real 3D chunk reaches aChunkFade == 1.0 (zero fragment discard).
    if (aVisibility < 0.5) {
      gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
      return;
    }

    vMasonryColor = aMasonryColor;
    vSpandrelColor = aSpandrelColor;
    vTrimColor = aTrimColor;
    vLayoutMetrics = aLayoutMetrics;
    vWindowMetrics = aWindowMetrics;
    vStyleId = aStyleId;
    vTierBounds = aTierBounds;
    vLocalOrigin = aLocalOrigin;
    vLocalNormal = normal;

    mat4 instMat = modelMatrix * instanceMatrix;
    vec4 worldPosition = instMat * vec4(position, 1.0);
    vWorldPos = worldPosition.xyz;
    vWorldNormal = normalize(mat3(instMat) * normal);
    // Axis-aligned tier instances carry their width and depth directly in the matrix.
    vRoofMetrics = vec4(position.xz + 0.5, instMat[0].x, instMat[2].z);

    // Zero-fragment-cost vertex AO matching real building vertex AO (ground grime 0..4m + subtle tier seam).
    float streetAo = mix(0.72, 1.0, smoothstep(0.0, 4.0, worldPosition.y));
    float tierSeamAo = mix(0.84, 1.0, smoothstep(0.0, 2.0, worldPosition.y - aTierBounds.x));
    vAo = mix(1.0, streetAo * tierSeamAo, uVertexAoIntensity);

    vec4 mvPosition = viewMatrix * worldPosition;
    vFogDepth = -mvPosition.z;
    gl_Position = projectionMatrix * mvPosition;
  }
`;

/**
 * 100% Opaque Early-Z Far-Horizon Impostor Fragment Shader (ZERO discard statements).
 * - Driven by exact blueprint Uint8 colors + vec4(floorHeight, bayWidth, podiumHeight, buildingSeed).
 * - Uses axis-aligned analytic bevels (zero TBN matrix) + recessed jamb shadow strips.
 * - Uses Schlick Fresnel sky-dome reflection + Blinn-Phong sun glint on glass pixels.
 * - Uses distance-filtered hashed blinds & night lit-room banding matching interior-windows-*.
 * - Ends with Three.js <tonemapping_fragment>, <colorspace_fragment>, and shared height fog.
 */
const IMPOSTOR_FRAGMENT_SHADER = /* glsl */ `
  uniform float uNightFactor;
  uniform float uImpostorShaderDetail;
  uniform float uImpostorLightScale;
  uniform float uImpostorGlassFresnel;
  uniform float uImpostorGlassSpecular;
  uniform float uImpostorBevelStrength;
  uniform float uShaderLodDistance;
  uniform float uShaderRooftops;
  uniform float uParapetShadowStrength;
  uniform float uRooftopWeathering;
  uniform float uRooftopClutterDensity;
  uniform float uRoofEquipment;
  uniform float uSharedPodiumBounce;
  uniform float uFarBloomAttenuation;
  uniform float uOpenGlassArea;
  uniform vec4 uEnvAmbientLift;
  uniform float uSidewalkY;
  uniform float uUpperFacadeBrightness;
  uniform float uCanyonBounceIntensity;
  uniform vec3 uCanyonBounceColor;
  uniform vec3 uSunDir;
  uniform vec2 uSunPerMeter;
  uniform vec3 uSunColor;
  uniform float uSunIntensity;
  uniform vec3 uHemiSkyColor;
  uniform vec3 uHemiGroundColor;
  uniform float uHemiIntensity;
  uniform vec3 uAmbientColor;
  uniform float uAmbientIntensity;
  uniform vec3 uSkyZenithColor;
  uniform vec3 uSkyHorizonColor;
  uniform float uEnvMapIntensity;
  uniform vec3 uFogColor;
  uniform float uFogStart;
  uniform float uFogDensity;
  uniform float uHeightFogFalloff;
  uniform float uMaxMidFogOpacity;
  uniform float uOuterHorizonFadeStart;
  uniform float uOuterHorizonFadeEnd;
  uniform float uHorizonRadius;
  uniform float uHeightFogEnabled;
  uniform float uImpostorFogEnabled;
  uniform float uAtlasEnabled;
  uniform float uAtlasAoStrength;
  uniform sampler2D uAtlasAlbedoAo;
  uniform sampler2D uAtlasNormalOrm;
  uniform sampler2D uAtlasWindowMask;

  varying vec3 vWorldPos;
  varying vec3 vWorldNormal;
  varying vec3 vLocalNormal;
  varying vec3 vMasonryColor;
  varying vec3 vSpandrelColor;
  varying vec3 vTrimColor;
  flat varying vec4 vLayoutMetrics;
  flat varying vec4 vWindowMetrics;
  varying float vStyleId;
  varying vec3 vTierBounds;
  varying vec2 vLocalOrigin;
  varying float vAo;
  varying float vFogDepth;
  varying vec4 vRoofMetrics; // local XZ UV, tier XZ size in meters

  ${SHARED_HEIGHT_FOG_GLSL}
  ${HORIZON_SHADOW_GLSL}
  ${ATMOSPHERE_FOG_GLSL}
  ${CITY_CLOUD_SHADOW_GLSL}
  ${ROOM_OCCUPANCY_GLSL}
  ${ROOM_EMISSION_GLSL}
  ${CROWN_UPLIGHT_GLSL}

  float hash31(vec3 p) {
    return fract(sin(dot(p, vec3(127.1, 311.7, 74.7))) * 43758.5453);
  }

  float rectMask(vec2 p, vec2 halfSize, float aa) {
    vec2 d = abs(p) - halfSize;
    return 1.0 - smoothstep(-aa, aa, max(d.x, d.y));
  }

  vec2 atlasTileUv(float col, float row, vec2 tileUv) {
    // Half-texel inset within 2048x1024 atlas (tile 512x192, rowStride 200, rowPadY 4)
    // keeps bilinear/mipmap taps inside the exact archetype tile with zero bleed.
    float px = col * 512.0 + 0.5 + clamp(tileUv.x, 0.0, 1.0) * 511.0;
    float pyTop = row * 200.0 + 4.0 + 0.5 + clamp(1.0 - tileUv.y, 0.0, 1.0) * 191.0;
    return vec2(px / 2048.0, 1.0 - pyTop / 1024.0);
  }

  // Test the whole sunward ray segment against the footprint for a connected drop shadow.
  float roofUnitShadow(vec2 p, vec2 ray, vec2 halfSize) {
    vec2 invRay = sign(ray + vec2(1e-6)) / max(abs(ray), vec2(1e-6));
    vec2 t0 = (-halfSize - p) * invRay;
    vec2 t1 = (halfSize - p) * invRay;
    vec2 enter = min(t0, t1);
    vec2 leave = max(t0, t1);
    return step(max(0.0, max(enter.x, enter.y)), min(1.0, min(leave.x, leave.y)));
  }

  vec3 shadeRoof(vec3 membrane, vec3 hemiLight, vec3 sunLight, float detail, float seed) {
    vec2 roofSize = vRoofMetrics.zw;
    vec2 p = (vRoofMetrics.xy - 0.5) * roofSize;
    float aa = max(0.04, min(0.45, length(fwidth(p))));
    float parapetWidth = mix(0.8, 1.2, seed);
    vec2 inner = max(vec2(0.25), 0.5 * roofSize - parapetWidth);
    float interior = rectMask(p, inner, aa);
    float roofShadow = 1.0 - rectMask(p + uSunPerMeter * 0.95, inner, aa);

    // Procedural tar-seam gravel breakup & parapet grime/drainage ring (synced with real roofs).
    float tarPatch = sin(vWorldPos.x * 0.31) * cos(vWorldPos.z * 0.29);
    float tarSeam = 1.0 - smoothstep(0.0, 0.06, abs(fract(vWorldPos.x / 6.0) - 0.5));
    vec2 edgeFrac = abs(p) / max(inner, vec2(0.25));
    float grimeRing = smoothstep(0.68, 1.0, max(edgeFrac.x, edgeFrac.y));
    float weatherDark = clamp((tarPatch * 0.16 + tarSeam * 0.14 + grimeRing * 0.30) * uRooftopWeathering, -0.14, 0.42);
    vec3 weatheredMembrane = membrane * (1.0 - weatherDark);

    vec3 roofColor = mix(vTrimColor * 0.65 + vMasonryColor * 0.35, weatheredMembrane, interior);
    if (uRoofEquipment > 0.5 && min(roofSize.x, roofSize.y) >= 8.0 && uRooftopClutterDensity > 0.05) {
      // Elevated central penthouse + grouped HVAC chiller banks, duct strips, and skylights.
      int unitCount = clamp(int(round((2.0 + hash31(vec3(seed, 8.0, 4.0)) * 3.0) * uRooftopClutterDensity)), 1, 6);
      for (int i = 0; i < 6; i++) {
        if (i >= unitCount) break;
        float slot = float(i);
        float variant = hash31(vec3(seed, slot, 52.0));
        float angle = slot * 2.094 + seed * 6.283185;
        vec2 center = i == 0 ? vec2(0.0) : vec2(cos(angle), sin(angle)) * inner * (0.34 + variant * 0.26);
        vec2 halfSize = i == 0
          ? min(inner * 0.28, vec2(2.4, 2.0))
          : min(inner * 0.24, mix(vec2(0.75, 0.5), vec2(2.0, 1.2), variant));
        float unitHeight = i == 0 ? mix(2.2, 3.6, seed) : mix(0.8, 2.3, variant);
        float unit = rectMask(p - center, halfSize, aa);
        roofShadow = max(roofShadow, roofUnitShadow(p - center, uSunPerMeter * unitHeight,
          halfSize) * (1.0 - unit));
        // Subtle skylight glass tint on one secondary slot for storytelling variety.
        vec3 equipmentColor = i == 2
          ? mix(vec3(0.16, 0.26, 0.34), vec3(0.32, 0.42, 0.52), 1.0 - uNightFactor)
          : mix(vec3(0.18, 0.22, 0.26), vMasonryColor * 0.72, variant);
        roofColor = mix(roofColor, equipmentColor, unit * interior);
      }
    }

    vec3 detailedRoof = roofColor * (hemiLight + sunLight * (1.0 - interior * roofShadow * uParapetShadowStrength));
    return mix(weatheredMembrane * (hemiLight + sunLight), detailedRoof, detail);
  }

  void main() {
    vec3 N = normalize(vWorldNormal);
    vec3 L = uSunDir;
    bool isRoof = vLocalNormal.y > 0.5;
    bool isCrownPart = vStyleId > 2.5;
    float camDist = length(vWorldPos - cameraPosition);
    float lodDetail = 1.0 - smoothstep(max(332.0, uShaderLodDistance - 100.0), uShaderLodDistance, camDist);
    float hdrDistance = mix(1.0, uFarBloomAttenuation, smoothstep(320.0, uHorizonRadius, camDist));
    float floorH = max(2.5, vLayoutMetrics.x);
    float bayW = max(2.0, vLayoutMetrics.y);
    float podiumH = vLayoutMetrics.z;
    float bSeed = mod(vLayoutMetrics.w, 65536.0) / 65535.0;

    vec3 axisRight = abs(vLocalNormal.x) > 0.5 ? vec3(0.0, 0.0, 1.0) : vec3(1.0, 0.0, 0.0);
    vec3 axisUp = vec3(0.0, 1.0, 0.0);
    float localHoriz = abs(N.x) > 0.5 ? (vWorldPos.z - vLocalOrigin.y) : (vWorldPos.x - vLocalOrigin.x);
    float facadeY = vWorldPos.y - uSidewalkY;
    float relY = max(0.0, facadeY - podiumH);
    vec2 grid = vec2(localHoriz / bayW, relY / floorH);
    vec2 bayUv = fract(grid);
    vec2 fw = max(fwidth(grid), vec2(0.004));
    float detailFilter = 1.0 - smoothstep(0.32, 0.85, max(fw.x, fw.y));

    vec3 shadedN = N;
    if (!isRoof && !isCrownPart && uImpostorShaderDetail > 0.5 && uImpostorBevelStrength > 0.001 && lodDetail > 0.0) {
      float pierEdgeL = smoothstep(0.11, 0.16, bayUv.x) * (1.0 - smoothstep(0.16, 0.21, bayUv.x));
      float pierEdgeR = smoothstep(0.79, 0.84, bayUv.x) * (1.0 - smoothstep(0.84, 0.89, bayUv.x));
      float pierSlope = pierEdgeL - pierEdgeR;
      float beltSlope = (1.0 - smoothstep(0.0, 0.10, bayUv.y)) - smoothstep(0.86, 0.96, bayUv.y);
      float bevelAmt = 0.24 * uImpostorBevelStrength * detailFilter * lodDetail;
      shadedN = normalize(N + axisRight * (pierSlope * bevelAmt) + axisUp * (beltSlope * bevelAmt));
    }

    // 2. PBR-matched scene lighting (sun + hemisphere + ambient + PMREM diffuse fill + canyon bounce).
    // Apply AO ONLY to indirect light (never halve direct sunlight on lower floors).
    float ndl = max(dot(shadedN, L), 0.0);
    vec3 hemi = mix(uHemiGroundColor, uHemiSkyColor, shadedN.y * 0.5 + 0.5);
    float macroShadow = ndl > 0.0 ? sampleMacroShadow(vWorldPos, N) * cityCloudLight(vWorldPos) : 1.0;
    vec3 directDiff = uSunColor * (uSunIntensity * ndl * macroShadow / 3.14159265);
    vec3 indirectDiff = (hemi * uHemiIntensity + uAmbientColor * uAmbientIntensity) / 3.14159265;
    // Match MeshStandardMaterial PMREM sky-hemisphere diffuse fill (balanced physical scale — zero night white glow).
    vec3 pmremFill = mix(uHemiGroundColor, uSkyZenithColor * 0.45 + uHemiSkyColor * 0.55, clamp(shadedN.y * 0.5 + 0.5, 0.0, 1.0));
    indirectDiff += pmremFill * (uEnvMapIntensity * 0.24);
    indirectDiff += uEnvAmbientLift.rgb * (uEnvAmbientLift.a * mix(0.65, 0.55, uNightFactor));
    float upperLift = max(0.0, uUpperFacadeBrightness - 0.30) * 0.85 * uNightFactor;
    indirectDiff += uHemiSkyColor * (upperLift * 0.42 *
      smoothstep(8.0, 22.0, vWorldPos.y) * (0.55 + 0.45 * max(N.y, 0.0)));
    float lightScale = uImpostorLightScale;
    float canyonMask = 1.0 - smoothstep(2.0, 26.0, vWorldPos.y);
    vec3 canyonBounce = uCanyonBounceColor * (canyonMask * uCanyonBounceIntensity * 0.12)
      + vec3(1.0, 0.84, 0.58) * (exp(-max(0.0, vWorldPos.y) * 0.08) * uNightFactor * uSharedPodiumBounce);
    vec3 light = directDiff * (lightScale * mix(0.82, 1.0, uNightFactor)) + indirectDiff * (lightScale * vAo * mix(0.76, 1.0, uNightFactor)) + canyonBounce;
    float distFromTop = max(0.0, vTierBounds.y - vWorldPos.y);
    vec3 col;

    if (uAtlasEnabled > 0.5 && !isCrownPart && uImpostorShaderDetail > 0.5) {
      // Baked orthographic G-buffer PBR path (1 shader, 1 draw call, 100% opaque Early-Z).
      float atlasRow = vStyleId < 0.5 ? 0.0 : (vStyleId < 1.5 ? 3.0 : 4.0);
      vec2 aUv;
      if (isRoof) {
        aUv = atlasTileUv(3.0, atlasRow, vRoofMetrics.xy);
      } else if (facadeY < podiumH) {
        aUv = atlasTileUv(1.0, atlasRow, vec2(fract(localHoriz / (bayW * 2.0)), clamp(facadeY / max(0.1, podiumH), 0.0, 1.0)));
      } else if (distFromTop < 5.0) {
        aUv = atlasTileUv(2.0, atlasRow, vec2(fract(localHoriz / (bayW * 2.0)), clamp(1.0 - distFromTop / 5.0, 0.0, 1.0)));
      } else {
        aUv = atlasTileUv(0.0, atlasRow, vec2(fract(localHoriz / (bayW * 2.0)), fract(relY / (floorH * 2.0))));
      }

      vec4 gAlbedoAo = texture2D(uAtlasAlbedoAo, aUv);
      vec4 gNormOrm = texture2D(uAtlasNormalOrm, aUv);
      vec4 gMask = texture2D(uAtlasWindowMask, aUv);

      vec3 baseAlbedo = gAlbedoAo.rgb;
      float bakedAo = mix(1.0, gAlbedoAo.a, uAtlasAoStrength);
      float roughness = clamp(gNormOrm.b, 0.04, 1.0);
      float metalness = clamp(gNormOrm.a, 0.0, 1.0);
      float isGlass = gMask.r;

      // Perturb world normal from baked face-tangent XY normal.
      vec2 tn = (gNormOrm.rg * 2.0 - 1.0) * (detailFilter * 0.85);
      vec3 gN = isRoof
        ? normalize(vec3(tn.x, max(0.35, N.y), tn.y))
        : normalize(N + axisRight * tn.x + axisUp * tn.y);

      float gNdl = max(dot(gN, L), 0.0);
      vec3 gHemi = mix(uHemiGroundColor, uHemiSkyColor, gN.y * 0.5 + 0.5);
      float gShadow = gNdl > 0.0 ? sampleMacroShadow(vWorldPos, N) * cityCloudLight(vWorldPos) : 1.0;
      vec3 gDirectDiff = uSunColor * (uSunIntensity * gNdl * gShadow / 3.14159265);
      vec3 gIndirectDiff = (gHemi * uHemiIntensity + uAmbientColor * uAmbientIntensity) / 3.14159265;
      // Match MeshStandardMaterial PMREM sky-hemisphere diffuse energy cleanly.
      vec3 gPmremFill = mix(uHemiGroundColor * 0.85, uSkyZenithColor * 0.45 + uHemiSkyColor * 0.55, clamp(gN.y * 0.5 + 0.5, 0.0, 1.0));
      gIndirectDiff += gPmremFill * (uEnvMapIntensity * 0.48);
      gIndirectDiff += uEnvAmbientLift.rgb * (uEnvAmbientLift.a * mix(0.65, 0.55, uNightFactor));
      gIndirectDiff += uHemiSkyColor * (upperLift * 0.55 * smoothstep(8.0, 22.0, vWorldPos.y) * (0.55 + 0.45 * max(N.y, 0.0)));

      // Avoid double-darkening baked vertex AO in albedo_ao.rgb.
      float gAo = mix(1.0, vAo * bakedAo, 0.35);
      float isBeaux = smoothstep(0.5, 1.0, vStyleId) * (1.0 - smoothstep(1.5, 2.0, vStyleId));
      vec3 diffAlbedo = baseAlbedo * (1.0 - metalness * 0.55) * mix(1.0, 1.38, isBeaux);
      vec3 gDiff = diffAlbedo * (
        gDirectDiff * (1.08 * lightScale)
        + gIndirectDiff * (gAo * lightScale)
        + canyonBounce * (isRoof ? 0.20 : 1.0)
      );

      // Live sky-dome / PMREM specular & Fresnel reflection (matches metallic International glass & windows).
      vec3 V = (cameraPosition - vWorldPos) / max(camDist, 0.001);
      float ndv = clamp(dot(gN, V), 0.0, 1.0);
      vec3 F0 = mix(vec3(0.04), max(baseAlbedo, vec3(0.18)), metalness);
      vec3 fresnel = F0 + (1.0 - F0) * pow(1.0 - ndv, 4.0);
      vec3 R = reflect(-V, gN);
      vec3 skyRefl = mix(uSkyHorizonColor, uSkyZenithColor, pow(clamp(R.y, 0.0, 1.0), 0.60));
      vec3 canyonRefl = mix(uHemiSkyColor * 0.55 + uHemiGroundColor * 0.30, uSkyZenithColor * 0.35 + uHemiSkyColor * 0.45, uNightFactor);
      vec3 envRefl = mix(canyonRefl, skyRefl, smoothstep(-0.28, 0.14, R.y));
      float isIntlGlass = smoothstep(1.5, 2.0, vStyleId);
      envRefl = mix(envRefl, mix(uSkyZenithColor, uHemiSkyColor, 0.45), isIntlGlass * 0.55);
      float specWeight = max(isGlass * 0.85, metalness) * (1.0 - roughness * 0.55);
      vec3 H = normalize(L + V);
      float specPow = mix(64.0, 10.0, roughness);
      float sunGlint = pow(max(dot(gN, H), 0.0), specPow) * uSunIntensity * uImpostorGlassSpecular * gShadow * (1.0 - uNightFactor * 0.72);
      float envGain = mix(1.0, 2.35, max(metalness, isIntlGlass * 0.85));
      vec3 gSpec = envRefl * (fresnel * uEnvMapIntensity * uImpostorGlassFresnel * envGain * (0.45 + specWeight * 1.15))
        + uSunColor * (sunGlint * specWeight);

      // Synced deterministic night window illumination driven by baked glass mask.
      vec3 gEmissive = vec3(0.0);
      if (!isRoof && isGlass > 0.35) {
        bool isPodium = facadeY < podiumH;
        float face = abs(N.x) > 0.5 ? (N.x > 0.0 ? 2.0 : 3.0) : (N.z > 0.0 ? 0.0 : 1.0);
        float bay = floor(grid.x);
        float style = isPodium ? 3.0 : vStyleId;
        float floorIdx = isPodium ? 0.0 : floor(grid.y);
        vec4 roomKey = vec4(vLayoutMetrics.w, floorIdx, bay + face * ${FACADE_BAY_STRIDE}.0, vWindowMetrics.w);
        float litMask = facadeRoomLit(roomKey, style);
        float roomSeed = facadeRoomHash(roomKey, 127u);
        float blind = isPodium ? 0.0 : step(1.0 - facadeBlindHeight(roomKey), bayUv.y);
        float roomAlbedo = mix(0.41, 0.69, smoothstep(0.12, 0.74, bayUv.y));
        vec3 room = facadeRoomEmission(roomSeed, style, vec3(roomAlbedo)) * (hdrDistance * uOpenGlassArea * mix(1.0, 1.45, isIntlGlass));
        room *= mix(1.0, 0.37, blind);
        gEmissive = room * (litMask * isGlass);
      }

      col = gDiff + gSpec + gEmissive;
    } else if (isRoof && !isCrownPart) {
      vec3 membrane = mix(vec3(0.14, 0.16, 0.19), vec3(0.03, 0.042, 0.06), uNightFactor);
      // Physical roof lighting (removed hardcoded vec3(0.45) white floor that glowed at night).
      vec3 roofFill = indirectDiff * lightScale + canyonBounce * 0.20;
      vec3 roofSun = directDiff * lightScale;
      col = uShaderRooftops > 0.5 && lodDetail > 0.0
        ? shadeRoof(membrane, roofFill, roofSun, lodDetail, bSeed)
        : membrane * (roofFill + roofSun);
    } else if (isCrownPart || uImpostorShaderDetail < 0.5) {
      col = vMasonryColor * light;
    } else {
      bool isPodium = facadeY < podiumH;
      float face = abs(N.x) > 0.5 ? (N.x > 0.0 ? 2.0 : 3.0) : (N.z > 0.0 ? 0.0 : 1.0);
      float bay = floor(grid.x);
      float style = isPodium ? 3.0 : vStyleId;
      float floorIdx = isPodium ? 0.0 : floor(grid.y);
      vec4 roomKey = vec4(vLayoutMetrics.w, floorIdx, bay + face * ${FACADE_BAY_STRIDE}.0, vWindowMetrics.w);
      vec3 metrics = isPodium ? vec3(${STOREFRONT_WINDOW_RATIOS.join(', ')}) : vWindowMetrics.xyz;
      float paneY = isPodium ? facadeY / podiumH : bayUv.y;
      vec2 panePos = vec2(bayUv.x - 0.5, paneY - metrics.z);
      float litProbability = facadeRoomProbability(roomKey, style) * uWindowOccupancy.w;
      vec3 meanRoom = facadeRoomEmission(0.58, style, vec3(0.69)) * (hdrDistance * uOpenGlassArea);
      vec3 farFacade = mix(vMasonryColor, vSpandrelColor, 0.42) * light;
      farFacade += meanRoom * (litProbability * metrics.x * metrics.y);
      col = farFacade;

      if (lodDetail > 0.0) {
        // Detailed glass and window dressing only enter the near LOD.
        vec3 V = (cameraPosition - vWorldPos) / max(camDist, 0.001);
        float ndv = clamp(dot(N, V), 0.0, 1.0);
        float schlick = 0.04 + 0.96 * pow(1.0 - ndv, 4.0);
        vec3 R = reflect(-V, N);
        vec3 skyRefl = mix(uSkyHorizonColor, uSkyZenithColor, pow(clamp(R.y, 0.0, 1.0), 0.65));
        vec3 canyonRefl = mix(uHemiSkyColor * 0.45 + uHemiGroundColor * 0.25, vec3(0.08, 0.11, 0.16), uNightFactor);
        vec3 envRefl = mix(canyonRefl, skyRefl, smoothstep(-0.28, 0.14, R.y));
        vec3 H = normalize(L + V);
        float sunGlint = pow(max(dot(N, H), 0.0), 48.0) * uSunIntensity * uImpostorGlassSpecular * (1.0 - uNightFactor * 0.75) * macroShadow;

        float litMask = facadeRoomLit(roomKey, style);
        float roomSeed = facadeRoomHash(roomKey, 127u);
        vec2 paneHalf = metrics.xy * 0.5;
        vec2 paneFw = isPodium ? vec2(fw.x, max(fwidth(facadeY / podiumH), 0.004)) : fw;
        vec2 edge = 1.0 - smoothstep(paneHalf - paneFw, paneHalf + paneFw, abs(panePos));
        float paneMask = edge.x * edge.y;
        if (isPodium) {
          float count = round((abs(N.x) > 0.5 ? vRoofMetrics.w : vRoofMetrics.z) / bayW);
          float orderedBay = face == 1.0 || face == 2.0 ? count - 1.0 - bay : bay;
          bool entrance = face < 2.0 && orderedBay == floor(count * 0.5);
          bool stoneCorner = vStyleId == 1.0 && (bay == 0.0 || bay == count - 1.0);
          if (entrance || stoneCorner) paneMask = 0.0;
        }

        vec2 paneUv = panePos / metrics.xy + 0.5;
        float paneUvY = paneUv.y;
        float blind = isPodium ? 0.0 : step(1.0 - facadeBlindHeight(roomKey), paneUvY);
        vec3 interiorDark = mix(vec3(0.065, 0.095, 0.135), vec3(0.025, 0.042, 0.072), uNightFactor);
        vec3 blindDark = mix(vec3(0.32, 0.30, 0.27), vec3(0.085, 0.105, 0.135), uNightFactor);
        float isIntlGlass = smoothstep(1.5, 2.0, vStyleId);
        // Real International curtain wall is metallic (0.55) so it reflects cool upper zenith sky (PMREM).
        vec3 skyReflTint = mix(uSkyZenithColor, uHemiSkyColor, 0.45);
        float reflGain = mix(0.65, 1.55, isIntlGlass) * mix(1.0, 1.15, uNightFactor);
        vec3 glassRefl = mix(envRefl, skyReflTint, isIntlGlass * 0.80)
          * (schlick * uEnvMapIntensity * uImpostorGlassFresnel * reflGain + isIntlGlass * 0.20 * uEnvMapIntensity)
          + uSunColor * sunGlint;
        // Preserve the darker floor edge of the room atlas and the curtain-wall mullions.
        float roomAlbedo = mix(0.41, 0.69, smoothstep(0.12, 0.74, paneUvY));
        vec3 room = facadeRoomEmission(roomSeed, style, vec3(roomAlbedo)) * (hdrDistance * uOpenGlassArea);
        room *= mix(1.0, 0.37, blind);
        vec3 winCol = mix(mix(interiorDark, blindDark, blind), room, litMask) + glassRefl;
        if (!isPodium && vStyleId > 1.5) {
          float divider = min(abs(paneUv.x - 0.3333), abs(paneUv.x - 0.6667));
          float frameWidth = max(0.011, 0.35 * paneFw.x / metrics.x);
          float mullion = 1.0 - smoothstep(frameWidth, frameWidth * 1.45, divider);
          winCol = mix(winCol, vTrimColor * light * 0.48, mullion);
        }

        vec3 wallBase = vMasonryColor * light;
        vec3 spandrelBase = vSpandrelColor * light;
        vec3 trimBase = vTrimColor * light;
        vec3 wall = wallBase;
        if (isPodium) {
          wall = spandrelBase * 0.92;
        } else if (vStyleId < 0.5) {
          float bayIn = 1.0 - smoothstep(0.33 - fw.x, 0.34 + fw.x, abs(panePos.x));
          wall = mix(wallBase, spandrelBase, bayIn);
        } else if (vStyleId < 1.5) {
          float beltLine = 1.0 - smoothstep(0.0, 0.09, fract(relY / (floorH * 4.0)));
          float corniceBand = 1.0 - smoothstep(0.25, 1.35, distFromTop);
          wall = mix(wallBase, trimBase * 0.78, beltLine * 0.45) * (1.0 - corniceBand * 0.34);
        } else {
          float mSub = 1.0 - smoothstep(0.025 - fw.x, 0.025 + fw.x, min(abs(bayUv.x - 0.333), abs(bayUv.x - 0.667)));
          // International spandrel glass is metallic-reflective (less warm diffuse, more cool sky fill).
          wall = mix(spandrelBase * 0.58 + glassRefl * 0.85, trimBase * 0.85, mSub);
        }

        vec3 detailed = mix(wall, winCol, paneMask);
        col = mix(farFacade, detailed, lodDetail * mix(0.46, 1.0, detailFilter));
      }
    }

    // Only the procedural landmark components carry the matching real-geometry flag.
    if (vTierBounds.z > 0.5) {
      col += illuminatedCrown(vWorldPos.y - vTierBounds.x, N.y);
    }

    gl_FragColor = vec4(col, 1.0);
    // Decoupled aerial perspective fog + dedicated outer horizon ramp blending into the Sky-View LUT edge.
    if (uImpostorFogEnabled > 0.5) {
      if (uHeightFogEnabled > 0.5) {
        float fogFactor = computeSharedHeightFogFactor(
          vWorldPos,
          vFogDepth,
          uFogStart,
          uFogDensity,
          uHeightFogFalloff,
          uMaxMidFogOpacity,
          uOuterHorizonFadeStart,
          uOuterHorizonFadeEnd
        );
        if (fogFactor > 0.001) {
          gl_FragColor.rgb = mix(gl_FragColor.rgb, atmosphericFogColor(vWorldPos, uFogColor), fogFactor);
        }
      }
      float outerFade = 1.0 - smoothstep(uOuterHorizonFadeStart, max(uOuterHorizonFadeStart + 1.0, uOuterHorizonFadeEnd), vFogDepth);
      if (outerFade < 0.999) {
        vec3 rayDir = normalize(vWorldPos - cameraPosition);
        float skyH = clamp(rayDir.y, 0.0, 1.0);
        vec3 skyAtRay = uDirectionalFog > 0.5
          ? texture2D(uSkyView, skyUv(rayDir, 108.0)).rgb
          : mix(uFogColor, uSkyZenithColor, pow(skyH, 0.55));
        gl_FragColor.rgb = mix(skyAtRay, gl_FragColor.rgb, outerFade);
      }
    }
    #include <tonemapping_fragment>
    #include <colorspace_fragment>
  }
`;

function styleToId(style: ArchitecturalStyle): number {
  return style === 'international' ? 2 : style === 'beaux-arts' ? 1 : 0;
}

const LINEAR_PALETTE_BYTES = new Map<number, number>();
{
  const color = new THREE.Color();
  for (const palette of Object.values(STYLE_PALETTES)) {
    for (const hex of [palette.wall, palette.spandrel, palette.trim, palette.mullion]) {
      color.setHex(hex);
      const r = Math.round(color.r * 255);
      const g = Math.round(color.g * 255);
      const b = Math.round(color.b * 255);
      LINEAR_PALETTE_BYTES.set(hex, (r << 16) | (g << 8) | b);
    }
  }
}

function packColorBytes(target: Uint8Array, offset: number, hex: number): void {
  const packed = LINEAR_PALETTE_BYTES.get(hex) ?? 0;
  target[offset] = packed >>> 16;
  target[offset + 1] = (packed >>> 8) & 255;
  target[offset + 2] = packed & 255;
}

/**
 * 1-draw-call, 100% Opaque Early-Z Far-Horizon Skyscraper Impostor Ring.
 * - Zero `discard` statements; hidden chunk instances collapse in the vertex shader (`aVisibility`).
 * - Renders after real city chunks (`renderOrder = 10` when `impostorEarlyZOrder` is enabled) so
 *   hardware Early-Z rejects occluded impostor fragments behind foreground buildings.
 * - Packs exact blueprint colors as normalized `Uint8Array` attributes and layout metrics into a `vec4`.
 * - Ends with Three.js `<tonemapping_fragment>`, `<colorspace_fragment>`, and shared height fog.
 */
export class HorizonImpostorManager {
  readonly mesh: THREE.InstancedMesh;
  readonly material: THREE.ShaderMaterial;
  readonly shadowHeightMap: HorizonShadowMap;
  private readonly geometry: THREE.BufferGeometry;
  private readonly config: CityConfig;

  // Compact packed instanced attributes
  private readonly masonryColors = new Uint8Array(MAX_IMPOSTOR_INSTANCES * 3);
  private readonly spandrelColors = new Uint8Array(MAX_IMPOSTOR_INSTANCES * 3);
  private readonly trimColors = new Uint8Array(MAX_IMPOSTOR_INSTANCES * 3);
  private readonly layoutMetrics = new Float32Array(MAX_IMPOSTOR_INSTANCES * 4);
  private readonly styleIds = new Uint8Array(MAX_IMPOSTOR_INSTANCES);
  private readonly windowMetrics = new Float32Array(MAX_IMPOSTOR_INSTANCES * 4);
  private readonly tierBounds = new Float32Array(MAX_IMPOSTOR_INSTANCES * 3);
  private readonly localOrigins = new Float32Array(MAX_IMPOSTOR_INSTANCES * 2);
  private readonly visibilityFlags = new Uint8Array(MAX_IMPOSTOR_INSTANCES);

  private readonly masonryAttr: THREE.InstancedBufferAttribute;
  private readonly spandrelAttr: THREE.InstancedBufferAttribute;
  private readonly trimAttr: THREE.InstancedBufferAttribute;
  private readonly layoutAttr: THREE.InstancedBufferAttribute;
  private readonly styleAttr: THREE.InstancedBufferAttribute;
  private readonly windowMetricsAttr: THREE.InstancedBufferAttribute;
  private readonly boundsAttr: THREE.InstancedBufferAttribute;
  private readonly originAttr: THREE.InstancedBufferAttribute;
  private readonly visibilityAttr: THREE.InstancedBufferAttribute;

  private readonly instanceCellKeys: string[] = [];

  private ringX = Number.POSITIVE_INFINITY;
  private ringZ = Number.POSITIVE_INFINITY;
  private pendingUploadBytes = 0;
  private lastHorizonRadius = -1;
  private lastInwardEpsilon = -1;
  private readonly envTint = new THREE.Color();
  private atlasTextures: THREE.Texture[] = [];
  private disposed = false;

  constructor(config: CityConfig) {
    this.config = config;
    this.shadowHeightMap = new HorizonShadowMap(config);
    this.geometry = stripHiddenBottomFaces(new THREE.BoxGeometry(1, 1, 1));
    this.geometry.deleteAttribute('uv');

    this.masonryAttr = new THREE.InstancedBufferAttribute(this.masonryColors, 3, true);
    this.spandrelAttr = new THREE.InstancedBufferAttribute(this.spandrelColors, 3, true);
    this.trimAttr = new THREE.InstancedBufferAttribute(this.trimColors, 3, true);
    this.layoutAttr = new THREE.InstancedBufferAttribute(this.layoutMetrics, 4);
    this.styleAttr = new THREE.InstancedBufferAttribute(this.styleIds, 1, false);
    this.windowMetricsAttr = new THREE.InstancedBufferAttribute(this.windowMetrics, 4);
    this.boundsAttr = new THREE.InstancedBufferAttribute(this.tierBounds, 3);
    this.originAttr = new THREE.InstancedBufferAttribute(this.localOrigins, 2);
    this.visibilityAttr = new THREE.InstancedBufferAttribute(this.visibilityFlags, 1, true);

    this.geometry.setAttribute('aMasonryColor', this.masonryAttr);
    this.geometry.setAttribute('aSpandrelColor', this.spandrelAttr);
    this.geometry.setAttribute('aTrimColor', this.trimAttr);
    this.geometry.setAttribute('aLayoutMetrics', this.layoutAttr);
    this.geometry.setAttribute('aStyleId', this.styleAttr);
    this.geometry.setAttribute('aTierBounds', this.boundsAttr);
    this.geometry.setAttribute('aWindowMetrics', this.windowMetricsAttr);
    this.geometry.setAttribute('aLocalOrigin', this.originAttr);
    this.geometry.setAttribute('aVisibility', this.visibilityAttr);

    this.material = new THREE.ShaderMaterial({
      fog: false,
      toneMapped: true,
      uniforms: {
        ...HORIZON_SHADOW_UNIFORMS,
        ...FACADE_LIGHT_UNIFORMS,
        uOpenGlassArea: { value: CITY_CONFIG.horizon.openGlassArea },
        uEnvAmbientLift: { value: new THREE.Vector4() },
        uSidewalkY: { value: CITY_CONFIG.streetscape.sidewalkHeight },
        uUpperFacadeBrightness: ANALYTIC_NIGHT_UNIFORMS.uUpperFacadeBrightness,
        uCanyonBounceIntensity: ANALYTIC_NIGHT_UNIFORMS.uCanyonBounceIntensity,
        uCanyonBounceColor: ANALYTIC_NIGHT_UNIFORMS.uCanyonBounceColor,
        ...ATMOSPHERE_UNIFORMS,
        uShaderLodDistance: { value: CITY_CONFIG.horizon.shaderLodDistance },
        uShaderRooftops: { value: CITY_CONFIG.horizon.shaderRooftopsEnabled ? 1 : 0 },
        uParapetShadowStrength: { value: CITY_CONFIG.horizon.parapetShadowStrength },
        uRooftopWeathering: ANALYTIC_NIGHT_UNIFORMS.uRooftopWeathering,
        uRooftopClutterDensity: { value: CITY_CONFIG.horizon.rooftopClutterDensity },
        uRoofEquipment: { value: CITY_CONFIG.horizon.roofEquipmentEnabled ? 1 : 0 },
        uFarBloomAttenuation: { value: CITY_CONFIG.horizon.farBloomAttenuation },
        uNightFactor: ANALYTIC_NIGHT_UNIFORMS.uNightFactor,
        uImpostorShaderDetail: { value: CITY_CONFIG.horizon.impostorShaderDetail ? 1.0 : 0.0 },
        uImpostorFogEnabled: { value: CITY_CONFIG.horizon.impostorFogEnabled ? 1.0 : 0.0 },
        uImpostorLightScale: { value: CITY_CONFIG.horizon.impostorLightScale },
        uImpostorGlassFresnel: { value: CITY_CONFIG.horizon.impostorGlassFresnel },
        uImpostorGlassSpecular: { value: CITY_CONFIG.horizon.impostorGlassSpecular },
        uImpostorBevelStrength: { value: CITY_CONFIG.horizon.impostorBevelStrength },
        uVertexAoIntensity: { value: CITY_CONFIG.horizon.impostorVertexAoIntensity },
        uSunDir: { value: new THREE.Vector3(0.49, 0.53, 0.69) },
        uSunPerMeter: { value: new THREE.Vector2(0.49 / 0.53, 0.69 / 0.53) },
        uSunColor: { value: new THREE.Color(CITY_CONFIG.lighting.sunColor) },
        uSunIntensity: { value: CITY_CONFIG.lighting.sunIntensity },
        uHemiSkyColor: { value: new THREE.Color(CITY_CONFIG.lighting.hemiSkyColor) },
        uHemiGroundColor: { value: new THREE.Color(CITY_CONFIG.lighting.hemiGroundColor) },
        uHemiIntensity: { value: CITY_CONFIG.lighting.hemiIntensity },
        uAmbientColor: { value: new THREE.Color(CITY_CONFIG.lighting.ambientColor) },
        uAmbientIntensity: { value: CITY_CONFIG.lighting.ambientIntensity },
        uSkyZenithColor: { value: new THREE.Color(CITY_CONFIG.skyDome.zenithColor) },
        uSkyHorizonColor: { value: new THREE.Color(CITY_CONFIG.skyDome.horizonColor) },
        uEnvMapIntensity: { value: CITY_CONFIG.lighting.envMapIntensity },
        uFogColor: ANALYTIC_NIGHT_UNIFORMS.uFogColor,
        uFogStart: ANALYTIC_NIGHT_UNIFORMS.uFogStart,
        uFogDensity: ANALYTIC_NIGHT_UNIFORMS.uFogDensity,
        uHeightFogFalloff: ANALYTIC_NIGHT_UNIFORMS.uHeightFogFalloff,
        uMaxMidFogOpacity: ANALYTIC_NIGHT_UNIFORMS.uMaxMidFogOpacity,
        uOuterHorizonFadeStart: ANALYTIC_NIGHT_UNIFORMS.uOuterHorizonFadeStart,
        uOuterHorizonFadeEnd: ANALYTIC_NIGHT_UNIFORMS.uOuterHorizonFadeEnd,
        uHorizonRadius: ANALYTIC_NIGHT_UNIFORMS.uHorizonRadius,
        uHeightFogEnabled: ANALYTIC_NIGHT_UNIFORMS.uHeightFogEnabled,
        uAtlasEnabled: { value: 0.0 },
        uAtlasAoStrength: { value: 0.28 },
        uAtlasAlbedoAo: { value: null },
        uAtlasNormalOrm: { value: null },
        uAtlasWindowMask: { value: null },
      },
      vertexShader: IMPOSTOR_VERTEX_SHADER,
      fragmentShader: IMPOSTOR_FRAGMENT_SHADER,
    });

    this.loadBakedAtlases();

    this.mesh = new THREE.InstancedMesh(this.geometry, this.material, MAX_IMPOSTOR_INSTANCES);
    this.mesh.name = 'horizon-impostor-ring';
    this.mesh.count = 0;
    this.mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.visibilityAttr.setUsage(THREE.DynamicDrawUsage);
    this.mesh.castShadow = false;
    this.mesh.receiveShadow = false;
    this.mesh.frustumCulled = false;
    this.mesh.matrixAutoUpdate = false;
    this.mesh.updateMatrix();
    this.mesh.renderOrder = CITY_CONFIG.horizon.impostorEarlyZOrder ? RENDER_ORDER.HORIZON_IMPOSTORS : RENDER_ORDER.CITY_OPAQUE;
  }

  /**
   * Rebuilds impostor matrices when the camera crosses the coarse ring stride, horizonRadius changes,
   * or `force` is true. Keeps impostors 100% opaque while real 3D chunks fade in, and hides them
   * in the vertex shader (`aVisibility = 0`) once their replacement chunk reaches `aChunkFade == 1.0`.
   */
  update(
    worldX: number,
    worldZ: number,
    activeChunkKeys: ReadonlySet<string>,
    force = false,
  ): boolean {
    this.mesh.visible = CITY_CONFIG.horizon.horizonImpostorsEnabled;
    if (!this.mesh.visible) return false;

    const cellSize = getCellSize(this.config);
    const stride = IMPOSTOR_REBUILD_STRIDE_CELLS;
    const ringCx = Math.round(worldX / (stride * cellSize)) * stride;
    const ringCz = Math.round(worldZ / (stride * cellSize)) * stride;
    const ringX = ringCx * cellSize;
    const ringZ = ringCz * cellSize;
    const horizonRadius = Math.max(400, Math.min(2600, CITY_CONFIG.horizon.horizonRadius));
    const eps = Math.max(0, Math.min(0.4, CITY_CONFIG.horizon.impostorInwardEpsilon));

    if (
      !force &&
      ringX === this.ringX && ringZ === this.ringZ &&
      horizonRadius === this.lastHorizonRadius &&
      Math.abs(eps - this.lastInwardEpsilon) < 1e-4
    ) {
      // Streamed cells can enter and leave at the same time, keeping the count constant.
      this.syncActiveChunks(activeChunkKeys);
      return false;
    }

    this.ringX = ringX;
    this.ringZ = ringZ;
    this.lastHorizonRadius = horizonRadius;
    this.lastInwardEpsilon = eps;

    // Cover the shader horizon from anywhere inside the coarse ring's square.
    const buildRadius = horizonRadius + stride * cellSize * Math.SQRT1_2;
    const maxCells = Math.ceil(buildRadius / cellSize);
    const maxDistSq = buildRadius * buildRadius;
    const farSimplifySq = Math.pow(horizonRadius * 0.55, 2);
    const crownDetailSq = Math.pow(Math.min(horizonRadius, 1200), 2);
    const bayW = METRIC.bayWidth;
    const floorH = METRIC.shaftFloorHeight;
    const sidewalkY = CITY_CONFIG.streetscape.sidewalkHeight;

    let idx = 0;
    const matrices = this.mesh.instanceMatrix.array;
    this.instanceCellKeys.length = 0;

    const pushBox = (
      cellKeyStr: string,
      x: number,
      bottomY: number,
      height: number,
      z: number,
      w: number,
      d: number,
      styleId: number,
      originX: number,
      originZ: number,
      masonryHex: number,
      spandrelHex: number,
      trimHex: number,
      podiumH: number,
      seed: number,
      style: ArchitecturalStyle,
      visibleByte: number,
      applyEpsilon = true,
      illuminated = false,
    ) => {
      if (idx >= MAX_IMPOSTOR_INSTANCES) return;
      // Style-exact outer pier/quoin corner envelope matching createCornerModule().
      const stylePadW =
        style === 'beaux-arts' ? 0.47 : style === 'art-deco' ? 0.46 : 0.24;
      const envPadW = applyEpsilon && eps < 0.001 ? stylePadW : 0;
      const shrinkW = applyEpsilon ? Math.max(0.4, w - eps * 2 + envPadW * 2) : w;
      const shrinkD = applyEpsilon ? Math.max(0.4, d - eps * 2 + envPadW * 2) : d;
      const shrinkH = applyEpsilon ? Math.max(0.4, height - eps) : height;
      // Three initializes the instanced matrices to identity. These boxes only
      // write the scale and translation components of that column-major layout.
      const offset = idx * 16;
      matrices[offset] = shrinkW;
      matrices[offset + 5] = shrinkH;
      matrices[offset + 10] = shrinkD;
      matrices[offset + 12] = x;
      matrices[offset + 13] = bottomY + shrinkH * 0.5;
      matrices[offset + 14] = z;

      packColorBytes(this.masonryColors, idx * 3, masonryHex);
      packColorBytes(this.spandrelColors, idx * 3, spandrelHex);
      packColorBytes(this.trimColors, idx * 3, trimHex);

      const mOff = idx * 4;
      this.layoutMetrics[mOff] = floorH;
      this.layoutMetrics[mOff + 1] = bayW;
      this.layoutMetrics[mOff + 2] = podiumH;
      this.layoutMetrics[mOff + 3] = seed & 0x00ffffff;

      this.styleIds[idx] = styleId;
      this.tierBounds[idx * 3] = bottomY;
      this.tierBounds[idx * 3 + 1] = bottomY + height;
      this.tierBounds[idx * 3 + 2] = illuminated ? 1 : 0;
      const window = WINDOW_BLUEPRINT[style];
      this.windowMetrics[mOff] = window.width / bayW;
      this.windowMetrics[mOff + 1] = window.height / floorH;
      this.windowMetrics[mOff + 2] = window.centerY / floorH;
      this.windowMetrics[mOff + 3] = seed >>> 24;
      this.localOrigins[idx * 2] = originX;
      this.localOrigins[idx * 2 + 1] = originZ;
      this.visibilityFlags[idx] = visibleByte;
      this.instanceCellKeys.push(cellKeyStr);
      idx += 1;
    };

    for (let dx = -maxCells; dx <= maxCells; dx++) {
      for (let dz = -maxCells; dz <= maxCells; dz++) {
        if (idx >= MAX_IMPOSTOR_INSTANCES - 8) break;
        const cx = ringCx + dx;
        const cz = ringCz + dz;
        const wx = cx * cellSize;
        const wz = cz * cellSize;
        const distSq = (wx - ringX) * (wx - ringX) + (wz - ringZ) * (wz - ringZ);
        if (distSq > maxDistSq) continue;

        const key = `${cx},${cz}`;
        const visibleByte = activeChunkKeys.has(key) ? 0 : 255;

        const cell = generateCell(cx, cz, this.config);
        if (cell.isPark) continue;
        const layout = computeTierLayout(cell.building);
        const palette = STYLE_PALETTES[cell.building.style];
        const sId = styleToId(cell.building.style);
        const trimHex = cell.building.style === 'international' ? palette.mullion : palette.trim;

        const baseW = cell.building.widthBays * bayW;
        const baseD = cell.building.depthBays * bayW;

        if (distSq > farSimplifySq) {
          pushBox(
            key,
            wx,
            sidewalkY,
            layout.totalHeight,
            wz,
            baseW,
            baseD,
            sId,
            wx - baseW * 0.5,
            wz - baseD * 0.5,
            palette.wall,
            palette.spandrel,
            trimHex,
            layout.baseHeight,
            cell.building.seed,
            cell.building.style,
            visibleByte,
          );
        } else {
          const firstTier = layout.shaftTiers[0];
          const lowerH = layout.baseHeight + firstTier.height;
          pushBox(
            key,
            wx + firstTier.offsetX,
            sidewalkY,
            lowerH,
            wz + firstTier.offsetZ,
            baseW,
            baseD,
            sId,
            wx + firstTier.offsetX - baseW * 0.5,
            wz + firstTier.offsetZ - baseD * 0.5,
            palette.wall,
            palette.spandrel,
            trimHex,
            layout.baseHeight,
            cell.building.seed,
            cell.building.style,
            visibleByte,
          );

          for (let t = 1; t < layout.shaftTiers.length; t++) {
            const tier = layout.shaftTiers[t];
            const tw = tier.widthBays * bayW;
            const td = tier.depthBays * bayW;
            pushBox(
              key,
              wx + tier.offsetX,
              sidewalkY + tier.startY,
              tier.height,
              wz + tier.offsetZ,
              tw,
              td,
              sId,
              wx + tier.offsetX - tw * 0.5,
              wz + tier.offsetZ - td * 0.5,
              palette.wall,
              palette.spandrel,
              trimHex,
              layout.baseHeight,
              cell.building.seed,
              cell.building.style,
              visibleByte,
            );
          }

          // Emit matching rooftop crowns, ziggurats, spires, and mechanical bulkheads within 1.2 km
          if (distSq <= crownDetailSq) {
            const crownBoxes = computeRooftopSilhouetteBoxes(cell.building, layout, CITY_CONFIG.crowns);
            for (const cb of crownBoxes) {
              const cHex = cb.isSpireOrTrim ? palette.trim : palette.wall;
              pushBox(
                key,
                wx + cb.offsetX,
                sidewalkY + cb.bottomY,
                cb.height,
                wz + cb.offsetZ,
                cb.width,
                cb.depth,
                3, // Crown / bulkhead / spire massing (no procedural window grid)
                wx + cb.offsetX - cb.width * 0.5,
                wz + cb.offsetZ - cb.depth * 0.5,
                cHex,
                palette.spandrel,
                trimHex,
                layout.baseHeight,
                cell.building.seed,
                cell.building.style,
                visibleByte,
                !cb.isSpireOrTrim,
                cb.illuminated ?? false,
              );
            }
          }
        }
      }
    }

    this.mesh.count = idx;
    for (const attr of [this.mesh.instanceMatrix, this.masonryAttr, this.spandrelAttr,
      this.trimAttr, this.layoutAttr, this.styleAttr, this.boundsAttr, this.windowMetricsAttr, this.originAttr, this.visibilityAttr]) {
      attr.clearUpdateRanges();
      attr.addUpdateRange(0, idx * attr.itemSize);
      attr.needsUpdate = true;
      this.pendingUploadBytes += idx * attr.itemSize * attr.array.BYTES_PER_ELEMENT;
    }
    return true;
  }

  needsRecenter(worldX: number, worldZ: number): boolean {
    const halfStride = IMPOSTOR_REBUILD_STRIDE_CELLS * getCellSize(this.config) * 0.5;
    return this.mesh.visible && (
      worldX < this.ringX - halfStride || worldX >= this.ringX + halfStride ||
      worldZ < this.ringZ - halfStride || worldZ >= this.ringZ + halfStride
    );
  }

  /**
   * Hides impostor instances in the vertex shader (`aVisibility = 0`) strictly when
   * `canHideImpostorForChunk(isCommitted)` is true. Never hides based on distance alone.
   */
  syncActiveChunks(
    activeChunkKeys: ReadonlySet<string>,
    isChunkCommitted?: (key: string) => boolean,
  ): void {
    let start = this.mesh.count;
    let end = -1;
    for (let i = 0; i < this.instanceCellKeys.length; i++) {
      const key = this.instanceCellKeys[i];
      const committed = isChunkCommitted ? isChunkCommitted(key) : activeChunkKeys.has(key);
      const target = canHideImpostorForChunk(committed) ? 0 : 255;
      if (this.visibilityFlags[i] !== target) {
        this.visibilityFlags[i] = target;
        start = Math.min(start, i);
        end = i;
      }
    }
    if (end >= start) {
      this.visibilityAttr.addUpdateRange(start, end - start + 1);
      this.visibilityAttr.needsUpdate = true;
      this.pendingUploadBytes += (end - start + 1) * this.visibilityAttr.itemSize * this.visibilityAttr.array.BYTES_PER_ELEMENT;
    }
  }

  takeUploadedBufferBytes(): number {
    const bytes = this.pendingUploadBytes;
    this.pendingUploadBytes = 0;
    return bytes;
  }

  /** Syncs scene lighting, fog bounds, renderOrder, and live impostor tuning uniforms with zero rebuilds. */
  applyLiveConfig(): void {
    this.mesh.visible = CITY_CONFIG.horizon.horizonImpostorsEnabled;
    this.mesh.renderOrder = CITY_CONFIG.horizon.impostorEarlyZOrder ? RENDER_ORDER.HORIZON_IMPOSTORS : RENDER_ORDER.CITY_OPAQUE;

    const u = this.material.uniforms;
    u.uShaderLodDistance.value = CITY_CONFIG.horizon.shaderLodDistance;
    u.uShaderRooftops.value = CITY_CONFIG.horizon.shaderRooftopsEnabled ? 1 : 0;
    u.uParapetShadowStrength.value = CITY_CONFIG.horizon.parapetShadowStrength;
    u.uRooftopClutterDensity.value = CITY_CONFIG.horizon.rooftopClutterDensity;
    u.uRoofEquipment.value = CITY_CONFIG.horizon.roofEquipmentEnabled ? 1 : 0;
    u.uFarBloomAttenuation.value = CITY_CONFIG.horizon.farBloomAttenuation;
    this.envTint.set(CITY_CONFIG.horizon.envAmbientLiftColor)
      .lerp(u.uHemiSkyColor.value.set(CITY_CONFIG.lighting.hemiSkyColor),
        (1 - ANALYTIC_NIGHT_UNIFORMS.uNightFactor.value) * 0.65);
    u.uEnvAmbientLift.value.set(this.envTint.r, this.envTint.g, this.envTint.b,
      CITY_CONFIG.horizon.envAmbientLiftIntensity * CITY_CONFIG.lighting.envMapIntensity * CITY_CONFIG.lighting.ambientFillScale);
    u.uOpenGlassArea.value = CITY_CONFIG.horizon.openGlassArea;
    u.uSidewalkY.value = CITY_CONFIG.streetscape.sidewalkHeight;

    u.uImpostorShaderDetail.value = CITY_CONFIG.horizon.impostorShaderDetail ? 1.0 : 0.0;
    u.uImpostorFogEnabled.value = CITY_CONFIG.horizon.impostorFogEnabled && !CITY_CONFIG.diagnostics.seamCalibrationMode ? 1.0 : 0.0;
    u.uImpostorLightScale.value = CITY_CONFIG.horizon.impostorLightScale;
    u.uImpostorGlassFresnel.value = CITY_CONFIG.horizon.impostorGlassFresnel;
    u.uImpostorGlassSpecular.value = CITY_CONFIG.horizon.impostorGlassSpecular;
    u.uImpostorBevelStrength.value = CITY_CONFIG.horizon.impostorBevelStrength;
    u.uVertexAoIntensity.value = CITY_CONFIG.horizon.impostorVertexAoIntensity;

    const angles = getSunAngles();
    const az = THREE.MathUtils.degToRad(angles.sunAzimuth);
    const el = THREE.MathUtils.degToRad(angles.sunElevation);
    u.uSunDir.value.set(
      Math.cos(el) * Math.sin(az),
      Math.sin(el),
      Math.cos(el) * Math.cos(az),
    );
    const invSunY = 1 / Math.max(u.uSunDir.value.y, 0.25);
    u.uSunPerMeter.value.set(u.uSunDir.value.x * invSunY, u.uSunDir.value.z * invSunY);
    u.uSunColor.value.set(CITY_CONFIG.lighting.sunColor);
    u.uSunIntensity.value = CITY_CONFIG.lighting.sunIntensity * CITY_CONFIG.lighting.sunContrastScale;
    u.uHemiSkyColor.value.set(CITY_CONFIG.lighting.hemiSkyColor);
    u.uHemiGroundColor.value.set(CITY_CONFIG.lighting.hemiGroundColor);
    u.uHemiIntensity.value = CITY_CONFIG.lighting.hemiIntensity * CITY_CONFIG.lighting.ambientFillScale;
    u.uAmbientColor.value.set(CITY_CONFIG.lighting.ambientColor);
    u.uAmbientIntensity.value = CITY_CONFIG.lighting.ambientIntensity * CITY_CONFIG.lighting.ambientFillScale;
    u.uSkyZenithColor.value.set(CITY_CONFIG.skyDome.zenithColor);
    u.uSkyHorizonColor.value.set(CITY_CONFIG.skyDome.horizonColor);
    u.uEnvMapIntensity.value = CITY_CONFIG.lighting.envMapIntensity * CITY_CONFIG.lighting.ambientFillScale;
  }

  private loadBakedAtlases(): void {
    if (typeof window === 'undefined' || typeof Image === 'undefined') return;
    const loader = new THREE.TextureLoader();
    const specs: Array<{ url: string; uniform: string; isSrgb: boolean }> = [
      { url: '/assets/impostors/impostor_albedo_ao.png', uniform: 'uAtlasAlbedoAo', isSrgb: true },
      { url: '/assets/impostors/impostor_normal_orm.png', uniform: 'uAtlasNormalOrm', isSrgb: false },
      { url: '/assets/impostors/impostor_window_mask.png', uniform: 'uAtlasWindowMask', isSrgb: false },
    ];
    let loaded = 0;
    const parsedAniso = parseInt(String(CITY_CONFIG.materials.anisotropyCap), 10);
    const maxAniso = Math.min(4, Number.isFinite(parsedAniso) && parsedAniso > 0 ? parsedAniso : 4);
    for (const s of specs) {
      loader.load(
        s.url,
        (tex) => {
          if (this.disposed) {
            tex.dispose();
            return;
          }
          tex.colorSpace = s.isSrgb ? THREE.SRGBColorSpace : THREE.NoColorSpace;
          tex.wrapS = THREE.ClampToEdgeWrapping;
          tex.wrapT = THREE.ClampToEdgeWrapping;
          tex.minFilter = THREE.LinearMipmapLinearFilter;
          tex.magFilter = THREE.LinearFilter;
          tex.generateMipmaps = true;
          tex.anisotropy = maxAniso;
          tex.needsUpdate = true;
          this.atlasTextures.push(tex);
          this.material.uniforms[s.uniform].value = tex;
          loaded += 1;
          if (loaded === specs.length) {
            this.material.uniforms.uAtlasEnabled.value = 1.0;
          }
        },
        undefined,
        () => {
          // Keep procedural fallback active if atlases are absent.
        },
      );
    }
  }

  dispose(): void {
    this.disposed = true;
    for (const tex of this.atlasTextures) tex.dispose();
    this.atlasTextures.length = 0;
    this.shadowHeightMap.dispose();
    this.geometry.dispose();
    this.material.dispose();
    this.mesh.dispose();
  }
}
