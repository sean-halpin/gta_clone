import * as THREE from 'three';
import { CITY_CONFIG, getSunAngles } from '../config/cityConfig';
import {
  ANALYTIC_NIGHT_UNIFORMS,
  SHARED_HEIGHT_FOG_GLSL,
} from '../lighting/analyticNightLighting';
import { generateCell } from './cityLayout';
import { type CityConfig, getCellSize } from './config';
import { ATMOSPHERE_FOG_GLSL, ATMOSPHERE_UNIFORMS, CITY_CLOUD_SHADOW_GLSL } from '../lighting/atmosphere';
import { HORIZON_SHADOW_GLSL, HORIZON_SHADOW_UNIFORMS } from '../lighting/horizonShadow';
import { HorizonShadowMap } from './horizonShadowMap';
import {
  computeRooftopSilhouetteBoxes,
  computeTierLayout,
} from './manhattan/ManhattanBuildingGenerator';
import { type ArchitecturalStyle, METRIC, STYLE_PALETTES } from './manhattan/types';

const MAX_IMPOSTOR_INSTANCES = 28000;
const IMPOSTOR_REBUILD_STRIDE_CELLS = 5;
const SIDEWALK_Y = 0.15;

const IMPOSTOR_VERTEX_SHADER = /* glsl */ `
  attribute vec3 aMasonryColor;
  attribute vec3 aSpandrelColor;
  attribute vec3 aTrimColor;
  attribute vec4 aLayoutMetrics; // (floorHeight, bayWidth, podiumHeight, buildingSeed)
  attribute float aStyleId;
  attribute vec3 aTierBounds; // bottom, top, main roof height
  attribute vec2 aLocalOrigin;
  attribute float aVisibility;

  uniform float uVertexAoIntensity;

  varying vec3 vWorldPos;
  varying vec3 vWorldNormal;
  varying vec3 vLocalNormal;
  varying vec3 vMasonryColor;
  varying vec3 vSpandrelColor;
  varying vec3 vTrimColor;
  varying vec4 vLayoutMetrics;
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

    // Zero-fragment-cost vertex AO: street-canyon darkening (0..28m) + tier-seam base contact shadow.
    float streetAo = mix(0.48, 1.0, smoothstep(0.0, 28.0, worldPosition.y));
    float tierSeamAo = mix(0.76, 1.0, smoothstep(0.0, 2.4, worldPosition.y - aTierBounds.x));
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
  uniform float uCrownUplighting;
  uniform float uImpostorShaderDetail;
  uniform float uImpostorLightScale;
  uniform float uImpostorGlassFresnel;
  uniform float uImpostorGlassSpecular;
  uniform float uImpostorBevelStrength;
  uniform float uImpostorNightWindowEmissive;
  uniform float uLitRatioUpper;
  uniform float uOfficeFloorBanding;
  uniform float uShaderLodDistance;
  uniform float uShaderRooftops;
  uniform float uParapetShadowStrength;
  uniform float uRoofEquipment;
  uniform float uCrownMood;
  uniform float uCrownUplightIntensity;
  uniform float uFloorBandWeight;
  uniform float uNightPodiumBounce;
  uniform float uHdrEmissiveScale;
  uniform float uFarBloomAttenuation;
  uniform float uWindowBrightness;
  uniform vec3 uSunDir;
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
  uniform float uFogDensity;
  uniform float uHeightFogFalloff;
  uniform float uMaxMidFogOpacity;
  uniform float uHorizonRadius;
  uniform float uHeightFogEnabled;
  uniform float uImpostorFogEnabled;

  varying vec3 vWorldPos;
  varying vec3 vWorldNormal;
  varying vec3 vLocalNormal;
  varying vec3 vMasonryColor;
  varying vec3 vSpandrelColor;
  varying vec3 vTrimColor;
  varying vec4 vLayoutMetrics;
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

  float hash31(vec3 p) {
    return fract(sin(dot(p, vec3(127.1, 311.7, 74.7))) * 43758.5453);
  }

  float rectMask(vec2 p, vec2 halfSize, float aa) {
    vec2 d = abs(p) - halfSize;
    return 1.0 - smoothstep(-aa, aa, max(d.x, d.y));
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

  vec3 shadeRoof(vec3 membrane, vec3 hemiLight, vec3 sunLight, vec3 lightDir, float detail, float seed) {
    vec2 roofSize = vRoofMetrics.zw;
    vec2 p = (vRoofMetrics.xy - 0.5) * roofSize;
    float aa = max(0.04, min(0.45, length(fwidth(p))));
    float parapetWidth = mix(0.8, 1.2, seed);
    vec2 inner = max(vec2(0.25), 0.5 * roofSize - parapetWidth);
    float interior = rectMask(p, inner, aa);
    vec2 sunPerMeter = lightDir.xz / max(lightDir.y, 0.25);
    float roofShadow = 1.0 - rectMask(p + sunPerMeter * 0.95, inner, aa);

    vec3 roofColor = mix(vTrimColor * 0.65 + vMasonryColor * 0.35, membrane, interior);
    if (uRoofEquipment > 0.5 && min(roofSize.x, roofSize.y) >= 8.0) {
      // Four fixed slots keep the unit layout stable for a given footprint and building seed.
      int unitCount = 2 + int(floor(hash31(vec3(seed, 8.0, 4.0)) * 3.0));
      for (int i = 0; i < 4; i++) {
        if (i >= unitCount) break;
        float slot = float(i);
        float variant = hash31(vec3(seed, slot, 52.0));
        vec2 quadrant = vec2(mod(slot, 2.0), floor(slot * 0.5)) * 2.0 - 1.0;
        vec2 center = quadrant * inner * (0.32 + variant * 0.25);
        vec2 halfSize = min(inner * 0.24, mix(vec2(0.6, 0.45), vec2(1.9, 1.25), variant));
        float unitHeight = mix(0.7, 2.7, variant);
        float unit = rectMask(p - center, halfSize, aa);
        roofShadow = max(roofShadow, roofUnitShadow(p - center, sunPerMeter * unitHeight,
          halfSize) * (1.0 - unit));
        vec3 equipmentColor = mix(vec3(0.18, 0.22, 0.26), vMasonryColor * 0.75, variant);
        roofColor = mix(roofColor, equipmentColor, unit * interior);
      }
    }

    vec3 detailedRoof = roofColor * (hemiLight + sunLight * (1.0 - interior * roofShadow * uParapetShadowStrength));
    return mix(membrane * (hemiLight + sunLight), detailedRoof, detail);
  }

  void main() {
    vec3 N = normalize(vWorldNormal);
    vec3 L = uSunDir;
    bool isRoof = vLocalNormal.y > 0.5;
    bool isCrownPart = vStyleId > 2.5;
    float camDist = length(vWorldPos - cameraPosition);
    float lodDetail = 1.0 - smoothstep(uShaderLodDistance - 100.0, uShaderLodDistance, camDist);
    float hdrDistance = mix(1.0, uFarBloomAttenuation, smoothstep(320.0, uHorizonRadius, camDist));
    float hdrScale = uHdrEmissiveScale * hdrDistance;
    float floorH = max(2.5, vLayoutMetrics.x);
    float bayW = max(2.0, vLayoutMetrics.y);
    float podiumH = vLayoutMetrics.z;
    float bSeed = vLayoutMetrics.w;

    vec3 axisRight = abs(vLocalNormal.x) > 0.5 ? vec3(0.0, 0.0, 1.0) : vec3(1.0, 0.0, 0.0);
    vec3 axisUp = vec3(0.0, 1.0, 0.0);
    float localHoriz = abs(N.x) > 0.5 ? (vWorldPos.z - vLocalOrigin.y) : (vWorldPos.x - vLocalOrigin.x);
    float relY = max(0.0, vWorldPos.y - (0.15 + podiumH));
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

    // 2. Lean PBR-matched scene lighting (sun + hemisphere + ambient, Lambertian / PI, vertex AO)
    float ndl = max(dot(shadedN, L), 0.0);
    vec3 hemi = mix(uHemiGroundColor, uHemiSkyColor, shadedN.y * 0.5 + 0.5);
    float macroShadow = ndl > 0.0 ? sampleMacroShadow(vWorldPos, N) * cityCloudLight(vWorldPos) : 1.0;
    vec3 directDiff = uSunColor * (uSunIntensity * ndl * macroShadow / 3.14159265);
    vec3 indirectDiff = (hemi * uHemiIntensity + uAmbientColor * uAmbientIntensity) / 3.14159265;
    float lightScale = uImpostorLightScale * vAo;
    vec3 canyonBounce = vec3(1.0, 0.84, 0.58) *
      (exp(-max(0.0, vWorldPos.y) * 0.08) * uNightFactor * uNightPodiumBounce);
    vec3 light = (directDiff + indirectDiff) * lightScale + canyonBounce;
    float distFromTop = max(0.0, vTierBounds.y - vWorldPos.y);
    vec3 col;

    if (isRoof && !isCrownPart) {
      vec3 membrane = mix(vec3(0.14, 0.16, 0.19), vec3(0.03, 0.042, 0.06), uNightFactor);
      vec3 roofFill = vec3(0.45) + 0.55 * (indirectDiff * lightScale + canyonBounce);
      vec3 roofSun = 0.55 * directDiff * lightScale;
      col = uShaderRooftops > 0.5 && lodDetail > 0.0
        ? shadeRoof(membrane, roofFill, roofSun, L, lodDetail, bSeed)
        : membrane * (roofFill + roofSun);
    } else if (isCrownPart || uImpostorShaderDetail < 0.5) {
      col = vMasonryColor * light;
    } else {
      float floorIdx = floor(grid.y);
      bool isPodium = vWorldPos.y < (0.15 + podiumH);
      float commercial = max(step(1.5, vStyleId), step(vStyleId, 0.5) * step(18.0, vWorldPos.y));
      float bandWeight = uLitRatioUpper > 0.02 && uLitRatioUpper < 0.85
        ? uOfficeFloorBanding * uFloorBandWeight * commercial : 0.0;
      float occupied = bandWeight > 0.0 && uNightFactor > 0.0
        ? step(hash31(vec3(bSeed * 53.0, floorIdx, 10.0)), min(0.65, uLitRatioUpper * 0.92))
        : 0.0;
      float glow = uImpostorNightWindowEmissive * uWindowBrightness * hdrScale;
      float farOccupancy = mix(uLitRatioUpper, mix(0.07, 0.82, occupied), bandWeight);
      vec3 farTint = vec3(1.0, 0.80, 0.55);
      float farBand = smoothstep(0.19 - fw.y, 0.19 + fw.y, bayUv.y)
                    * (1.0 - smoothstep(0.87 - fw.y, 0.87 + fw.y, bayUv.y));
      float farGlowMask = mix(0.68, farBand, detailFilter);
      vec3 farFacade = mix(vMasonryColor, vSpandrelColor, 0.42) * light;
      farFacade += farTint * (farOccupancy * farGlowMask * glow * uNightFactor * 0.32);
      col = farFacade;

      if (lodDetail > 0.0) {
        // Detailed glass and window dressing only enter the near LOD.
        vec3 V = (cameraPosition - vWorldPos) / max(camDist, 0.001);
        float ndv = clamp(dot(N, V), 0.0, 1.0);
        float schlick = 0.04 + 0.96 * pow(1.0 - ndv, 4.0);
        vec3 R = reflect(-V, N);
        vec3 skyRefl = mix(uSkyHorizonColor, uSkyZenithColor, pow(clamp(R.y, 0.0, 1.0), 0.65));
        vec3 canyonRefl = mix(uHemiGroundColor * 0.85, vec3(0.28, 0.20, 0.12), uNightFactor);
        vec3 envRefl = mix(canyonRefl, skyRefl, smoothstep(-0.18, 0.28, R.y));
        vec3 H = normalize(L + V);
        float sunGlint = pow(max(dot(N, H), 0.0), 48.0) * uSunIntensity * uImpostorGlassSpecular * (1.0 - uNightFactor * 0.75) * macroShadow;

        float winHash = hash31(vec3(bSeed * 97.0, floorIdx, floor(grid.x)));
        float blindDrop = winHash < 0.22 ? (0.35 + fract(winHash * 17.3) * 0.45) : 0.0;
        float inBlind = step(1.0 - blindDrop, bayUv.y) * detailFilter;
        vec3 blindDay = mix(vec3(0.32, 0.30, 0.27), vec3(0.015, 0.018, 0.024), uNightFactor) * (0.45 + 0.55 * light);
        float litMask = mix(step(1.0 - uLitRatioUpper, winHash),
          mix(step(0.93, winHash), step(0.18, winHash), occupied), bandWeight);

        vec3 litTint = winHash < 0.60 ? vec3(1.0, 0.78, 0.44) : vec3(0.82, 0.90, 1.0);
        vec3 interiorDark = mix(vec3(0.038, 0.056, 0.082), vec3(0.010, 0.018, 0.032), uNightFactor);
        vec3 interiorBase = mix(interiorDark, blindDay, inBlind * (1.0 - litMask * uNightFactor));
        vec3 glassRefl = envRefl * (schlick * uEnvMapIntensity * uImpostorGlassFresnel * mix(0.95, 0.55, uNightFactor)) + uSunColor * sunGlint;
        vec3 unlitGlass = interiorBase + glassRefl;
        float fixtureBrightness = mix(0.38, 1.0, smoothstep(0.72, 0.96, winHash));
        vec3 litRoom = litTint * (glow * fixtureBrightness) + glassRefl * 0.35;
        vec3 winCol = mix(unlitGlass, litRoom, litMask * uNightFactor);

        // Subtle recessed jamb shadow along upper & sun-facing inner window border (matches analyticalMasonryRelief)
        float sunSideSign = dot(axisRight, L);
        float jambSide = sunSideSign >= 0.0
          ? (1.0 - smoothstep(0.16, 0.26, bayUv.x))
          : smoothstep(0.74, 0.84, bayUv.x);
        float jambTop = smoothstep(0.76, 0.88, bayUv.y);
        float jambShadow = 1.0 - clamp(jambTop * 0.42 + jambSide * 0.28, 0.0, 0.55) * uImpostorBevelStrength * detailFilter;
        winCol *= mix(jambShadow, 1.0, litMask * uNightFactor * 0.7);

        vec3 wallBase = vMasonryColor * light;
        vec3 spandrelBase = vSpandrelColor * light;
        vec3 trimBase = vTrimColor * light;

        if (vStyleId < 0.5) {
          // ART DECO: Masonry piers flanking blueprint spandrel columns + recessed glass
          float inBayX = smoothstep(0.16 - fw.x, 0.16 + fw.x, bayUv.x)
                       * (1.0 - smoothstep(0.84 - fw.x, 0.84 + fw.x, bayUv.x));
          float inWinY = smoothstep(0.26 - fw.y, 0.26 + fw.y, bayUv.y)
                       * (1.0 - smoothstep(0.88 - fw.y, 0.88 + fw.y, bayUv.y));
          vec3 detailed = mix(wallBase, spandrelBase, inBayX);
          detailed = mix(detailed, winCol, inBayX * inWinY);
          vec3 avgFacade = mix(wallBase, mix(spandrelBase, winCol, 0.62), 0.68);
          col = mix(avgFacade, detailed, detailFilter);
        } else if (vStyleId < 1.5) {
          // BEAUX-ARTS: Limestone piers, belt-course trim bands, dark top cornice & rusticated podium
          float inBayX = smoothstep(0.17 - fw.x, 0.17 + fw.x, bayUv.x)
                       * (1.0 - smoothstep(0.83 - fw.x, 0.83 + fw.x, bayUv.x));
          float inWinY = smoothstep(0.25 - fw.y, 0.25 + fw.y, bayUv.y)
                       * (1.0 - smoothstep(0.86 - fw.y, 0.86 + fw.y, bayUv.y));
          float beltLine = 1.0 - smoothstep(0.0, 0.09, fract(relY / (floorH * 4.0)));
          float corniceBand = 1.0 - smoothstep(0.25, 1.35, distFromTop);
          vec3 stoneWall = mix(wallBase, trimBase * 0.78, beltLine * 0.45) * (1.0 - corniceBand * 0.34);
          vec3 detailed = mix(stoneWall, winCol, inBayX * inWinY);
          vec3 avgFacade = mix(stoneWall, winCol, 0.40);
          col = mix(avgFacade, detailed, detailFilter);
        } else {
          // INTERNATIONAL: Reflective curtain-wall glass + blueprint aluminum mullions & spandrels
          float mEdge = 1.0 - smoothstep(0.05 - fw.x, 0.05 + fw.x, min(bayUv.x, 1.0 - bayUv.x));
          float mSub = 1.0 - smoothstep(0.025 - fw.x, 0.025 + fw.x, min(abs(bayUv.x - 0.333), abs(bayUv.x - 0.667)));
          float spandrel = 1.0 - smoothstep(0.20 - fw.y, 0.20 + fw.y, bayUv.y);
          float mullionMask = clamp(max(max(mEdge, mSub * 0.7), spandrel), 0.0, 1.0);
          vec3 steelFrame = mix(trimBase, spandrelBase, spandrel * 0.65) + envRefl * (0.12 * uEnvMapIntensity);
          vec3 detailed = mix(winCol, steelFrame, mullionMask);
          vec3 avgFacade = mix(winCol, steelFrame, 0.32);
          col = mix(avgFacade, detailed, detailFilter);
        }

        // Ground-floor podium stone/granite framing & warm retail glow band
        if (isPodium) {
          float storeBand = (1.0 - smoothstep(podiumH - 1.1, podiumH, vWorldPos.y - 0.15))
                          * smoothstep(0.12, 0.20, bayUv.x) * (1.0 - smoothstep(0.80, 0.88, bayUv.x));
          vec3 podiumFrame = spandrelBase * 0.92;
          vec3 retailGlow = vec3(0.95, 0.68, 0.34) * glow;
          col = mix(podiumFrame, mix(unlitGlass, retailGlow, uNightFactor), storeBand * 0.82);
        }

        col = mix(farFacade, col, lodDetail);
      }
    }

    // Warm style-dependent wash shared by detailed and far tiers. The fade reaches
    // zero below the upper 6m; HDR output stays in scene-linear space for bloom.
    float crownMood = max(uNightFactor, uCrownMood);
    if (!isRoof && crownMood > 0.01 && vTierBounds.z > 65.0 && distFromTop < 6.0) {
      vec3 crownTint = bSeed < (vStyleId > 1.5 && !isCrownPart ? 0.35 : 0.65)
        ? vec3(1.0, 0.73, 0.36) : vec3(0.88, 0.94, 1.0);
      float wash = exp(-distFromTop * 0.65) * (1.0 - smoothstep(3.0, 6.0, distFromTop));
      float tierStrength = mix(0.22, 1.0, step(vTierBounds.z - 0.1, vTierBounds.y));
      float tallMask = smoothstep(65.0, 95.0, vTierBounds.z);
      col += crownTint * (wash * tierStrength * tallMask * uCrownUplighting *
        uCrownUplightIntensity * crownMood * hdrScale * 0.48);
    }

    gl_FragColor = vec4(col, 1.0);
    // Exact shared per-fragment custom height-attenuated fog (identical to MeshStandardMaterial walls)
    // + 220m outer horizon feather blended into the exact sky-dome gradient behind each rooftop.
    if (uImpostorFogEnabled > 0.5) {
      if (uHeightFogEnabled > 0.5) {
        float fogFactor = computeSharedHeightFogFactor(
          vWorldPos,
          vFogDepth,
          uFogDensity,
          uHeightFogFalloff,
          uMaxMidFogOpacity,
          uHorizonRadius
        );
        if (fogFactor > 0.001) {
          gl_FragColor.rgb = mix(gl_FragColor.rgb, atmosphericFogColor(vWorldPos, uFogColor), fogFactor);
        }
      }
      float outerFade = 1.0 - smoothstep(max(200.0, uHorizonRadius - 220.0), uHorizonRadius, camDist);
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
  private readonly geometry: THREE.BoxGeometry;
  private readonly config: CityConfig;

  // Compact packed instanced attributes
  private readonly masonryColors = new Uint8Array(MAX_IMPOSTOR_INSTANCES * 3);
  private readonly spandrelColors = new Uint8Array(MAX_IMPOSTOR_INSTANCES * 3);
  private readonly trimColors = new Uint8Array(MAX_IMPOSTOR_INSTANCES * 3);
  private readonly layoutMetrics = new Float32Array(MAX_IMPOSTOR_INSTANCES * 4);
  private readonly styleIds = new Uint8Array(MAX_IMPOSTOR_INSTANCES);
  private readonly tierBounds = new Float32Array(MAX_IMPOSTOR_INSTANCES * 3);
  private readonly localOrigins = new Float32Array(MAX_IMPOSTOR_INSTANCES * 2);
  private readonly visibilityFlags = new Uint8Array(MAX_IMPOSTOR_INSTANCES);

  private readonly masonryAttr: THREE.InstancedBufferAttribute;
  private readonly spandrelAttr: THREE.InstancedBufferAttribute;
  private readonly trimAttr: THREE.InstancedBufferAttribute;
  private readonly layoutAttr: THREE.InstancedBufferAttribute;
  private readonly styleAttr: THREE.InstancedBufferAttribute;
  private readonly boundsAttr: THREE.InstancedBufferAttribute;
  private readonly originAttr: THREE.InstancedBufferAttribute;
  private readonly visibilityAttr: THREE.InstancedBufferAttribute;

  private readonly instanceCellKeys: string[] = [];

  private ringX = Number.POSITIVE_INFINITY;
  private ringZ = Number.POSITIVE_INFINITY;
  private lastHorizonRadius = -1;
  private lastInwardEpsilon = -1;

  constructor(config: CityConfig) {
    this.config = config;
    this.shadowHeightMap = new HorizonShadowMap(config);
    this.geometry = new THREE.BoxGeometry(1, 1, 1);

    this.masonryAttr = new THREE.InstancedBufferAttribute(this.masonryColors, 3, true);
    this.spandrelAttr = new THREE.InstancedBufferAttribute(this.spandrelColors, 3, true);
    this.trimAttr = new THREE.InstancedBufferAttribute(this.trimColors, 3, true);
    this.layoutAttr = new THREE.InstancedBufferAttribute(this.layoutMetrics, 4);
    this.styleAttr = new THREE.InstancedBufferAttribute(this.styleIds, 1, false);
    this.boundsAttr = new THREE.InstancedBufferAttribute(this.tierBounds, 3);
    this.originAttr = new THREE.InstancedBufferAttribute(this.localOrigins, 2);
    this.visibilityAttr = new THREE.InstancedBufferAttribute(this.visibilityFlags, 1, true);

    this.geometry.setAttribute('aMasonryColor', this.masonryAttr);
    this.geometry.setAttribute('aSpandrelColor', this.spandrelAttr);
    this.geometry.setAttribute('aTrimColor', this.trimAttr);
    this.geometry.setAttribute('aLayoutMetrics', this.layoutAttr);
    this.geometry.setAttribute('aStyleId', this.styleAttr);
    this.geometry.setAttribute('aTierBounds', this.boundsAttr);
    this.geometry.setAttribute('aLocalOrigin', this.originAttr);
    this.geometry.setAttribute('aVisibility', this.visibilityAttr);

    this.material = new THREE.ShaderMaterial({
      fog: false,
      toneMapped: true,
      uniforms: {
        ...HORIZON_SHADOW_UNIFORMS,
        ...ATMOSPHERE_UNIFORMS,
        uCrownMood: { value: 0 },
        uShaderLodDistance: { value: CITY_CONFIG.horizon.shaderLodDistance },
        uShaderRooftops: { value: CITY_CONFIG.horizon.shaderRooftopsEnabled ? 1 : 0 },
        uParapetShadowStrength: { value: CITY_CONFIG.horizon.parapetShadowStrength },
        uRoofEquipment: { value: CITY_CONFIG.horizon.roofEquipmentEnabled ? 1 : 0 },
        uCrownUplightIntensity: { value: CITY_CONFIG.horizon.crownUplightIntensity },
        uFloorBandWeight: { value: CITY_CONFIG.horizon.floorBandWeight },
        uNightPodiumBounce: { value: CITY_CONFIG.horizon.nightPodiumBounce },
        uHdrEmissiveScale: { value: CITY_CONFIG.horizon.hdrEmissiveScale },
        uFarBloomAttenuation: { value: CITY_CONFIG.horizon.farBloomAttenuation },
        uWindowBrightness: { value: CITY_CONFIG.interiors.litWindowBrightness },
        uNightFactor: ANALYTIC_NIGHT_UNIFORMS.uNightFactor,
        uCrownUplighting: ANALYTIC_NIGHT_UNIFORMS.uCrownUplighting,
        uImpostorShaderDetail: { value: CITY_CONFIG.horizon.impostorShaderDetail ? 1.0 : 0.0 },
        uImpostorFogEnabled: { value: CITY_CONFIG.horizon.impostorFogEnabled ? 1.0 : 0.0 },
        uImpostorLightScale: { value: CITY_CONFIG.horizon.impostorLightScale },
        uImpostorGlassFresnel: { value: CITY_CONFIG.horizon.impostorGlassFresnel },
        uImpostorGlassSpecular: { value: CITY_CONFIG.horizon.impostorGlassSpecular },
        uImpostorBevelStrength: { value: CITY_CONFIG.horizon.impostorBevelStrength },
        uVertexAoIntensity: { value: CITY_CONFIG.horizon.impostorVertexAoIntensity },
        uImpostorNightWindowEmissive: { value: CITY_CONFIG.horizon.impostorNightWindowEmissive },
        uLitRatioUpper: { value: CITY_CONFIG.interiors.litRatioUpper },
        uOfficeFloorBanding: { value: CITY_CONFIG.interiors.officeFloorBanding ? 1.0 : 0.0 },
        uSunDir: { value: new THREE.Vector3(0.49, 0.53, 0.69) },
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
        uFogDensity: ANALYTIC_NIGHT_UNIFORMS.uFogDensity,
        uHeightFogFalloff: ANALYTIC_NIGHT_UNIFORMS.uHeightFogFalloff,
        uMaxMidFogOpacity: ANALYTIC_NIGHT_UNIFORMS.uMaxMidFogOpacity,
        uHorizonRadius: ANALYTIC_NIGHT_UNIFORMS.uHorizonRadius,
        uHeightFogEnabled: ANALYTIC_NIGHT_UNIFORMS.uHeightFogEnabled,
      },
      vertexShader: IMPOSTOR_VERTEX_SHADER,
      fragmentShader: IMPOSTOR_FRAGMENT_SHADER,
    });

    this.mesh = new THREE.InstancedMesh(this.geometry, this.material, MAX_IMPOSTOR_INSTANCES);
    this.mesh.name = 'horizon-impostor-ring';
    this.mesh.count = 0;
    this.mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.visibilityAttr.setUsage(THREE.DynamicDrawUsage);
    this.mesh.castShadow = false;
    this.mesh.receiveShadow = false;
    this.mesh.frustumCulled = false;
    this.mesh.renderOrder = CITY_CONFIG.horizon.impostorEarlyZOrder ? 10 : 0;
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
      seedNorm: number,
      roofY: number,
      visibleByte: number,
      applyEpsilon = true,
    ) => {
      if (idx >= MAX_IMPOSTOR_INSTANCES) return;
      const shrinkW = applyEpsilon ? Math.max(0.4, w - eps * 2) : w;
      const shrinkD = applyEpsilon ? Math.max(0.4, d - eps * 2) : d;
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
      this.layoutMetrics[mOff + 3] = seedNorm;

      this.styleIds[idx] = styleId;
      this.tierBounds[idx * 3] = bottomY;
      this.tierBounds[idx * 3 + 1] = bottomY + height;
      this.tierBounds[idx * 3 + 2] = roofY;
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
        const layout = computeTierLayout(cell.building);
        const palette = STYLE_PALETTES[cell.building.style];
        const sId = styleToId(cell.building.style);
        const trimHex = cell.building.style === 'international' ? palette.mullion : palette.trim;
        const seedNorm = ((cell.building.seed >>> 0) & 0xffff) / 65535.0;

        const roofY = SIDEWALK_Y + layout.totalHeight;
        const baseW = cell.building.widthBays * bayW;
        const baseD = cell.building.depthBays * bayW;

        if (distSq > farSimplifySq) {
          pushBox(
            key,
            wx,
            SIDEWALK_Y,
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
            seedNorm,
            roofY,
            visibleByte,
          );
        } else {
          const firstTier = layout.shaftTiers[0];
          const lowerH = layout.baseHeight + firstTier.height;
          pushBox(
            key,
            wx + firstTier.offsetX,
            SIDEWALK_Y,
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
            seedNorm,
            roofY,
            visibleByte,
          );

          for (let t = 1; t < layout.shaftTiers.length; t++) {
            const tier = layout.shaftTiers[t];
            const tw = tier.widthBays * bayW;
            const td = tier.depthBays * bayW;
            pushBox(
              key,
              wx + tier.offsetX,
              SIDEWALK_Y + tier.startY,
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
              seedNorm,
              roofY,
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
                SIDEWALK_Y + cb.bottomY,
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
                seedNorm,
                roofY,
                visibleByte,
                !cb.isSpireOrTrim,
              );
            }
          }
        }
      }
    }

    this.mesh.count = idx;
    for (const attr of [this.mesh.instanceMatrix, this.masonryAttr, this.spandrelAttr,
      this.trimAttr, this.layoutAttr, this.styleAttr, this.boundsAttr, this.originAttr, this.visibilityAttr]) {
      attr.clearUpdateRanges();
      attr.addUpdateRange(0, idx * attr.itemSize);
      attr.needsUpdate = true;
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

  /** Hides impostor instances in the vertex shader (`aVisibility = 0`) once their 3D chunk reaches `aChunkFade == 1.0`. */
  syncActiveChunks(activeChunkKeys: ReadonlySet<string>): void {
    let start = this.mesh.count;
    let end = -1;
    for (let i = 0; i < this.instanceCellKeys.length; i++) {
      const target = activeChunkKeys.has(this.instanceCellKeys[i]) ? 0 : 255;
      if (this.visibilityFlags[i] !== target) {
        this.visibilityFlags[i] = target;
        start = Math.min(start, i);
        end = i;
      }
    }
    if (end >= start) {
      this.visibilityAttr.addUpdateRange(start, end - start + 1);
      this.visibilityAttr.needsUpdate = true;
    }
  }

  /** Syncs scene lighting, fog bounds, renderOrder, and live impostor tuning uniforms with zero rebuilds. */
  applyLiveConfig(): void {
    this.mesh.visible = CITY_CONFIG.horizon.horizonImpostorsEnabled;
    this.mesh.renderOrder = CITY_CONFIG.horizon.impostorEarlyZOrder ? 10 : 0;

    const u = this.material.uniforms;
    u.uShaderLodDistance.value = CITY_CONFIG.horizon.shaderLodDistance;
    u.uShaderRooftops.value = CITY_CONFIG.horizon.shaderRooftopsEnabled ? 1 : 0;
    u.uParapetShadowStrength.value = CITY_CONFIG.horizon.parapetShadowStrength;
    u.uRoofEquipment.value = CITY_CONFIG.horizon.roofEquipmentEnabled ? 1 : 0;
    u.uCrownUplightIntensity.value = CITY_CONFIG.horizon.crownUplightIntensity;
    u.uFloorBandWeight.value = CITY_CONFIG.horizon.floorBandWeight;
    u.uNightPodiumBounce.value = CITY_CONFIG.horizon.nightPodiumBounce;
    u.uHdrEmissiveScale.value = CITY_CONFIG.horizon.hdrEmissiveScale;
    u.uFarBloomAttenuation.value = CITY_CONFIG.horizon.farBloomAttenuation;
    u.uWindowBrightness.value = CITY_CONFIG.interiors.enabled ? CITY_CONFIG.interiors.litWindowBrightness : 0;
    const hour = CITY_CONFIG.lighting.timeOfDay;
    const dusk = THREE.MathUtils.smoothstep(hour, 15.75, 18.5);
    const dawn = 1 - THREE.MathUtils.smoothstep(hour, 5.25, 7.5);
    u.uCrownMood.value = Math.max(dawn, dusk);

    u.uImpostorShaderDetail.value = CITY_CONFIG.horizon.impostorShaderDetail ? 1.0 : 0.0;
    u.uImpostorFogEnabled.value = CITY_CONFIG.horizon.impostorFogEnabled ? 1.0 : 0.0;
    u.uImpostorLightScale.value = CITY_CONFIG.horizon.impostorLightScale;
    u.uImpostorGlassFresnel.value = CITY_CONFIG.horizon.impostorGlassFresnel;
    u.uImpostorGlassSpecular.value = CITY_CONFIG.horizon.impostorGlassSpecular;
    u.uImpostorBevelStrength.value = CITY_CONFIG.horizon.impostorBevelStrength;
    u.uVertexAoIntensity.value = CITY_CONFIG.horizon.impostorVertexAoIntensity;
    u.uImpostorNightWindowEmissive.value = CITY_CONFIG.horizon.impostorNightWindowEmissive;
    u.uLitRatioUpper.value = CITY_CONFIG.interiors.litRatioUpper;
    u.uOfficeFloorBanding.value = CITY_CONFIG.interiors.officeFloorBanding ? 1.0 : 0.0;

    const angles = getSunAngles();
    const az = THREE.MathUtils.degToRad(angles.sunAzimuth);
    const el = THREE.MathUtils.degToRad(angles.sunElevation);
    u.uSunDir.value.set(
      Math.cos(el) * Math.sin(az),
      Math.sin(el),
      Math.cos(el) * Math.cos(az),
    );
    u.uSunColor.value.set(CITY_CONFIG.lighting.sunColor);
    u.uSunIntensity.value = CITY_CONFIG.lighting.sunIntensity;
    u.uHemiSkyColor.value.set(CITY_CONFIG.lighting.hemiSkyColor);
    u.uHemiGroundColor.value.set(CITY_CONFIG.lighting.hemiGroundColor);
    u.uHemiIntensity.value = CITY_CONFIG.lighting.hemiIntensity;
    u.uAmbientColor.value.set(CITY_CONFIG.lighting.ambientColor);
    u.uAmbientIntensity.value = CITY_CONFIG.lighting.ambientIntensity;
    u.uSkyZenithColor.value.set(CITY_CONFIG.skyDome.zenithColor);
    u.uSkyHorizonColor.value.set(CITY_CONFIG.skyDome.horizonColor);
    u.uEnvMapIntensity.value = CITY_CONFIG.lighting.envMapIntensity;
  }

  dispose(): void {
    this.shadowHeightMap.dispose();
    this.geometry.dispose();
    this.material.dispose();
    this.mesh.dispose();
  }
}
