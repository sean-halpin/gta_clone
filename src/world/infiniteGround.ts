import * as THREE from 'three';
import { CITY_CONFIG } from '../config/cityConfig';
import { ANALYTIC_NIGHT_UNIFORMS, SHARED_HEIGHT_FOG_GLSL } from '../lighting/analyticNightLighting';
import { type CityConfig, getCellSize } from './config';
import { ATMOSPHERE_FOG_GLSL, ATMOSPHERE_UNIFORMS, CITY_CLOUD_SHADOW_GLSL } from '../lighting/atmosphere';
import { GAMEPLAY_CAMERA_UNIFORMS } from '../camera/gameplayCameraUniforms';
import { HORIZON_SHADOW_GLSL, HORIZON_SHADOW_UNIFORMS } from '../lighting/horizonShadow';
import { HERO_SHADOW_GLSL, HERO_SHADOW_UNIFORMS } from '../lighting/heroVehicleShadow';
import { RENDER_ORDER } from '../rendering/renderOrder';

const GROUND_SIZE = 5000;
const groundLightScratch = new THREE.Color();

const GROUND_VERTEX_SHADER = /* glsl */ `
  varying vec3 vWorldPos;
  varying float vFogDepth;

  void main() {
    vec4 worldPosition = modelMatrix * vec4(position, 1.0);
    vWorldPos = worldPosition.xyz;
    vec4 mvPosition = viewMatrix * worldPosition;
    vFogDepth = -mvPosition.z;
    gl_Position = projectionMatrix * mvPosition;
  }
`;

const GROUND_FRAGMENT_SHADER = /* glsl */ `
  uniform float uBlockPitch;
  uniform float uSidewalkHalf;
  uniform float uNightFactor;
  uniform float uStreetLightIntensity;
  uniform float uAvenueGlowIntensity;
  uniform float uCanyonBounceIntensity;
  uniform vec3 uCanyonBounceColor;
  uniform float uAmbientShadowFloor;
  uniform vec3 uDayHemiLight;
  uniform vec3 uDaySunLight;
  uniform vec3 uNightBaseLight;
  uniform vec3 uSkyTint;
  uniform vec3 uFogColor;
  uniform float uFogStart;
  uniform float uFogDensity;
  uniform float uHeightFogFalloff;
  uniform float uMaxMidFogOpacity;
  uniform float uOuterHorizonFadeStart;
  uniform float uOuterHorizonFadeEnd;
  uniform float uHorizonRadius;
  uniform float uHeightFogEnabled;
  uniform float uSeamCalibration;
  uniform float uParkDensity;
  uniform float uZoningEnabled;
  uniform float uWorldSeed;
  uniform float uAsphaltAlbedoScale;
  uniform float uSidewalkAlbedoScale;

  varying vec3 vWorldPos;
  varying float vFogDepth;

  ${HORIZON_SHADOW_GLSL}
  ${HERO_SHADOW_GLSL}
  ${ATMOSPHERE_FOG_GLSL}
  ${CITY_CLOUD_SHADOW_GLSL}
  ${SHARED_HEIGHT_FOG_GLSL}

  // Exact WebGL2 uint32 mirror of src/world/rng.ts hashCell()
  float gHashCell(int seed, int cx, int cz, int salt) {
    uint h = uint(seed);
    h = (h ^ uint(cx)) * 0x27d4eb2du;
    h = (h ^ uint(cz)) * 0x165667b1u;
    h = (h ^ uint(salt)) * 0x85ebca6bu;
    h = h ^ (h >> 15u);
    h = h * 0xc2b2ae35u;
    h = h ^ (h >> 13u);
    return float(h) / 4294967296.0;
  }

  // Exact WebGL2 uint32 mirror of src/world/skylineZoning.ts latticeHash()
  float gLatticeHash(int seed, int ix, int iz, int channel) {
    int h = ix * 374761393 + iz * 668265263 + (seed ^ channel) * 1442695041;
    uint u = uint(h);
    u = (u ^ (u >> 13u)) * 1274126177u;
    u = u ^ (u >> 16u);
    return float(u) / 4294967296.0;
  }

  float gValueNoise2D(float worldX, float worldZ, float scale, int seed, int channel) {
    float px = worldX / scale;
    float pz = worldZ / scale;
    float fxRaw = floor(px);
    float fzRaw = floor(pz);
    int ix = int(fxRaw);
    int iz = int(fzRaw);
    float fx = smoothstep(0.0, 1.0, px - fxRaw);
    float fz = smoothstep(0.0, 1.0, pz - fzRaw);
    float v00 = gLatticeHash(seed, ix, iz, channel);
    float v10 = gLatticeHash(seed, ix + 1, iz, channel);
    float v01 = gLatticeHash(seed, ix, iz + 1, channel);
    float v11 = gLatticeHash(seed, ix + 1, iz + 1, channel);
    float a = mix(v00, v10, fx);
    float b = mix(v01, v11, fx);
    return mix(a, b, fz);
  }

  float gSampleZoningDensity(float worldX, float worldZ, int seed) {
    float primary = gValueNoise2D(worldX, worldZ, 560.0, seed, 11);
    float secondary = gValueNoise2D(worldX + 137.5, worldZ - 91.3, 280.0, seed, 23);
    float combined = primary * 0.72 + secondary * 0.28;
    return clamp(combined * combined * 0.65 + combined * 0.45, 0.0, 1.0);
  }

  // Exact single-source-of-truth mirror of isParkBlock(cx, cz, config, zoning)
  float gIsPark(vec2 cell) {
    if (uZoningEnabled < 0.5 || uParkDensity <= 0.001) return 0.0;
    int cx = int(floor(cell.x + 0.5));
    int cz = int(floor(cell.y + 0.5));
    if (abs(cx) <= 1 && abs(cz) <= 1) return 0.0;
    int seed = int(floor(uWorldSeed + 0.5));
    float parkSample = gHashCell(seed, cx, cz, 97);
    float density = gSampleZoningDensity(float(cx) * uBlockPitch, float(cz) * uBlockPitch, seed);
    float localThreshold = uParkDensity * (0.65 + (1.0 - density) * 0.75);
    return parkSample < localThreshold ? 1.0 : 0.0;
  }

  // Exact area-integrated coverage of interval [a, b] over pixel footprint [x - w/2, x + w/2].
  // Analytical equivalent of hardware anisotropic box-filtering; zero Nyquist strobing.
  float filteredBox(float x, float w, float a, float b) {
    float safeW = max(w, 1e-4);
    float halfW = 0.5 * safeW;
    float lo = max(x - halfW, a);
    float hi = min(x + halfW, b);
    return clamp((hi - lo) / safeW, 0.0, 1.0);
  }

  // Exact area-integrated periodic box wave covering [pulseStart, pulseEnd) mod 1.0.
  // Smoothly converges to its exact area-weighted duty cycle when w >= 1.0 (zero moiré).
  float filteredPulseWave(float x, float w, float pulseStart, float pulseEnd) {
    float duty = clamp(pulseEnd - pulseStart, 0.0, 1.0);
    float safeW = max(w, 1e-4);
    float halfW = 0.5 * safeW;
    float a = x - halfW - pulseStart;
    float b = x + halfW - pulseStart;
    float fa = floor(a) * duty + min(fract(a), duty);
    float fb = floor(b) * duty + min(fract(b), duty);
    return clamp((fb - fa) / safeW, 0.0, 1.0);
  }

  // Lightweight deterministic 2D hash returning [0, 1) for procedural asphalt/concrete noise.
  float gHash21(vec2 p) {
    vec2 q = fract(p * vec2(123.34, 456.21));
    q += dot(q, q + 45.32);
    return fract(q.x * q.y);
  }

  float gNoise2(vec2 p) {
    vec2 i = floor(p);
    vec2 f = fract(p);
    vec2 u = f * f * (3.0 - 2.0 * f);
    return mix(
      mix(gHash21(i), gHash21(i + vec2(1.0, 0.0)), u.x),
      mix(gHash21(i + vec2(0.0, 1.0)), gHash21(i + vec2(1.0, 1.0)), u.x),
      u.y
    );
  }

  void main() {
    float halfPitch = uBlockPitch * 0.5;
    vec2 cell = floor((vWorldPos.xz + halfPitch) / uBlockPitch);
    vec2 local = vWorldPos.xz - cell * uBlockPitch;
    vec2 absL = abs(local);
    vec2 fw = max(fwidth(vWorldPos.xz), vec2(1e-4));
    float pxScale = max(fw.x, fw.y);
    float nearDetailFade = 1.0 - smoothstep(45.0, 160.0, vFogDepth);
    float microDetailFade = (1.0 - smoothstep(0.08, 0.45, pxScale)) * nearDetailFade;

    // Sidewalk block pad (absL.x < uSidewalkHalf && absL.y < uSidewalkHalf) vs. roadbed corridor.
    float inPadX = filteredBox(absL.x, fw.x, -uSidewalkHalf, uSidewalkHalf);
    float inPadZ = filteredBox(absL.y, fw.y, -uSidewalkHalf, uSidewalkHalf);
    float isSidewalk = inPadX * inPadZ;

    // Linear-space weathered charcoal-slate asphalt (#44484d) matching LOD0 streetscape.ts roadMaterial.
    vec3 asphaltCol = vec3(0.058, 0.063, 0.070) * uAsphaltAlbedoScale;
    vec3 sidewalkCol = vec3(0.205, 0.214, 0.224) * uSidewalkAlbedoScale;
    float isPark = gIsPark(cell);
    float lawnHalf = uSidewalkHalf - 2.6;
    float inLawn = filteredBox(absL.x, fw.x, -lawnHalf, lawnHalf)
                 * filteredBox(absL.y, fw.y, -lawnHalf, lawnHalf)
                 * isPark;
    // Paved cross-paths, central circular plaza hub, and fountain basin matching LOD0 park plaza.
    float pathX = filteredBox(absL.x, fw.x, -1.5, 1.5);
    float pathZ = filteredBox(absL.y, fw.y, -1.5, 1.5);
    float plazaDist = length(local);
    float isPlaza = 1.0 - smoothstep(4.35 - pxScale * 0.5, 4.35 + pxScale * 0.5, plazaDist);
    float isFountainRim = 1.0 - smoothstep(2.25 - pxScale * 0.5, 2.25 + pxScale * 0.5, plazaDist);
    float isFountainWater = 1.0 - smoothstep(1.66 - pxScale * 0.5, 1.66 + pxScale * 0.5, plazaDist);
    float isPath = max(max(pathX, pathZ), isPlaza);
    float lawnQuad = inLawn * (1.0 - isPath);
    // Subtle dappled canopy-shadow AO & mown-stripe modulation on park lawns matching LOD0.
    float dappled = 0.72 + 0.28 * sin(vWorldPos.x * 0.42 + vWorldPos.z * 0.37) * cos(vWorldPos.x * 0.29 - vWorldPos.z * 0.47);
    float mown = 0.94 + 0.06 * sin((vWorldPos.x + vWorldPos.z) * 0.85);
    vec3 parkLawn = mix(vec3(0.080, 0.162, 0.060), vec3(0.122, 0.212, 0.082), 0.5 + 0.5 * sin(vWorldPos.x * 0.22 + vWorldPos.z * 0.19)) * dappled * mown;
    vec3 parkPath = vec3(0.205, 0.208, 0.212) * uSidewalkAlbedoScale;
    vec3 parkFountainRim = vec3(0.26, 0.27, 0.28) * uSidewalkAlbedoScale;
    vec3 parkWater = vec3(0.045, 0.115, 0.175);
    vec3 padCol = mix(sidewalkCol, parkPath, inLawn * isPath);
    padCol = mix(padCol, parkFountainRim, inLawn * isFountainRim);
    padCol = mix(padCol, parkWater, inLawn * isFountainWater);
    padCol = mix(padCol, parkLawn, lawnQuad);

    // NYC Sidewalk concrete speckle noise, subtle slab tinting, wear mottling, and 2.0m expansion joints.
    if (isSidewalk > 0.01 && lawnQuad < 0.99 && nearDetailFade > 0.005) {
      vec2 slabId = floor(vWorldPos.xz * 0.5);
      float slabVar = (gHash21(slabId * 1.37) - 0.5) * 0.095 * nearDetailFade;
      float fineSpeck = (gHash21(floor(vWorldPos.xz * 14.0)) - 0.5) * 0.065 * microDetailFade;
      float wearMottle = (gNoise2(vWorldPos.xz * 0.72) - 0.5) * 0.07 * nearDetailFade;
      float jointX = filteredPulseWave(vWorldPos.x * 0.5, fw.x * 0.5, 0.0, 0.022);
      float jointZ = filteredPulseWave(vWorldPos.z * 0.5, fw.y * 0.5, 0.0, 0.022);
      float jointMask = max(jointX, jointZ) * microDetailFade;
      padCol *= (1.0 + slabVar + fineSpeck + wearMottle) * (1.0 - jointMask * 0.22);
      // Warm-grey mineral bias on sidewalks (avoids sterile bluish concrete).
      padCol *= vec3(1.015, 1.0, 0.975);
    }

    vec3 albedo = mix(asphaltCol, padCol, isSidewalk);

    // Subtle world-space road tire-wear & grime breakup matching analyticNightLighting.ts.
    float roadAve = abs(absL.x - halfPitch);
    float roadSt = abs(absL.y - halfPitch);
    float t1 = (roadAve - 3.0) / 1.4;
    float t2 = (roadSt - 3.0) / 1.4;
    float tireTrack = clamp(exp(-(t1 * t1)) + exp(-(t2 * t2)), 0.0, 1.4);
    float grime = 1.0 + clamp(tireTrack * 0.09 - smoothstep(4.8, 7.0, min(roadAve, roadSt)) * 0.08, -0.14, 0.14);
    float asphaltRoughShift = 0.0;

    // Gritty NYC asphalt aggregate grain (layered fine + micro stone sparkle), utility-cut tar patches, and sealed crack seams.
    if (isSidewalk < 0.99 && nearDetailFade > 0.005) {
      float aggNoise = (gHash21(floor(vWorldPos.xz * 18.0)) - 0.5) * 0.13 * microDetailFade;
      float microGrain = (gHash21(floor(vWorldPos.xz * 46.0)) - 0.5) * 0.16 * microDetailFade;
      float macroMottle = (gNoise2(vWorldPos.xz * 0.45) - 0.5) * 0.12 * nearDetailFade;
      // Occasional rectangular utility-cut tar patches along road corridors.
      vec2 patchGrid = floor(vWorldPos.xz / 7.5);
      vec2 patchLocal = fract(vWorldPos.xz / 7.5);
      float patchChance = gHash21(patchGrid * 3.17 + vec2(11.3, 5.7));
      float inPatchBox = step(0.80, patchChance)
        * filteredBox(patchLocal.x, fw.x / 7.5, 0.18, 0.56 + 0.18 * gHash21(patchGrid + 1.9))
        * filteredBox(patchLocal.y, fw.y / 7.5, 0.20, 0.62 + 0.18 * gHash21(patchGrid + 7.3));
      float patchTone = 0.72 + 0.18 * gHash21(patchGrid + 13.1);
      // Faint meandering tar-sealed crack seams.
      float crackField = gNoise2(vWorldPos.xz * 0.92 + vec2(gNoise2(vWorldPos.xz * 0.35) * 2.2));
      float crackLine = (1.0 - smoothstep(0.0, 0.045, abs(crackField - 0.5))) * microDetailFade * 0.48;
      // Darken patches & crack seams and break up roughness finely so reflections sparkle like real aggregate.
      float patchMix = inPatchBox * (1.0 - isSidewalk) * nearDetailFade;
      grime *= (1.0 + aggNoise + microGrain + macroMottle);
      grime = mix(grime, grime * patchTone, patchMix);
      grime *= (1.0 - crackLine * 0.35);
      asphaltRoughShift += microGrain * 0.55 - patchMix * 0.18 - crackLine * 0.20;
    }

    albedo = mix(albedo * grime, albedo, isSidewalk);

    // Distance fade of high-frequency road markings over 150-320m so distant blocks stay calm.
    float markingFade = 1.0 - smoothstep(150.0, 320.0, vFogDepth);
    float dashFade = 1.0 - smoothstep(120.0, 260.0, vFogDepth);
    float yellowFade = 1.0 - smoothstep(180.0, 360.0, vFogDepth);

    // Deterministic iron manhole covers near intersection centers & curb-side storm grates along avenues.
    if (isSidewalk < 0.99 && markingFade > 0.005) {
      float intDx = absL.x - halfPitch;
      float intDz = absL.y - halfPitch;
      float mhDist = length(vec2(intDx, intDz) - vec2(1.4, -1.6));
      float mhDist2 = length(vec2(intDx, intDz) - vec2(-2.1, 2.2));
      float manholeMask = max(
        1.0 - smoothstep(0.36 - pxScale * 0.5, 0.36 + pxScale * 0.5, mhDist),
        1.0 - smoothstep(0.32 - pxScale * 0.5, 0.32 + pxScale * 0.5, mhDist2)
      ) * (1.0 - isSidewalk) * markingFade;
      float grateDistX = abs(absL.x - (uSidewalkHalf + 0.42));
      float grateDistZ = abs(absL.y - (uSidewalkHalf + 0.42));
      float grateA = filteredBox(grateDistX, fw.x, -0.26, 0.26)
                   * filteredBox(abs(absL.y - 5.5), fw.y, -0.55, 0.55);
      float grateB = filteredBox(grateDistZ, fw.y, -0.26, 0.26)
                   * filteredBox(abs(absL.x - 5.5), fw.x, -0.55, 0.55);
      float grateMask = max(grateA, grateB) * (1.0 - isSidewalk) * markingFade;
      vec3 ironCol = vec3(0.036, 0.039, 0.044);
      float hardwareMask = clamp(max(manholeMask, grateMask), 0.0, 1.0);
      albedo = mix(albedo, ironCol, hardwareMask * 0.85);
      asphaltRoughShift -= hardwareMask * 0.22;
    }

    // Analytical box-filtered double-yellow centerlines (stop cleanly before crosswalks/intersections).
    float distCenterX = abs(absL.x - halfPitch);
    float distCenterZ = abs(absL.y - halfPitch);
    float stopLimit = uSidewalkHalf - 4.2;
    float doubleYellowX = (filteredBox(distCenterX, fw.x, 0.07, 0.18) + filteredBox(distCenterX, fw.x, -0.18, -0.07))
                        * filteredBox(absL.y, fw.y, -stopLimit, stopLimit);
    float doubleYellowZ = (filteredBox(distCenterZ, fw.y, 0.07, 0.18) + filteredBox(distCenterZ, fw.y, -0.18, -0.07))
                        * filteredBox(absL.x, fw.x, -stopLimit, stopLimit);
    float yellowMask = clamp(max(doubleYellowX, doubleYellowZ), 0.0, 1.0) * (1.0 - isSidewalk) * yellowFade;

    // Analytical box-filtered white stop bars (0.40m wide, 1.5m before each crosswalk).
    float stopBarX = filteredBox(absL.y, fw.y, stopLimit - 0.2, stopLimit + 0.2)
                   * filteredBox(distCenterX, fw.x, 0.25, 6.2);
    float stopBarZ = filteredBox(absL.x, fw.x, stopLimit - 0.2, stopLimit + 0.2)
                   * filteredBox(distCenterZ, fw.y, 0.25, 6.2);
    float stopBarMask = max(stopBarX, stopBarZ) * (1.0 - isSidewalk) * markingFade;

    // Analytical box-filtered white dashed lane lines (4.0m period, 30% duty cycle).
    float laneDistX = abs(distCenterX - 3.3);
    float laneDistZ = abs(distCenterZ - 3.3);
    float dashWaveZ = filteredPulseWave(vWorldPos.z / 4.0, fw.y / 4.0, 0.0, 0.30);
    float dashWaveX = filteredPulseWave(vWorldPos.x / 4.0, fw.x / 4.0, 0.0, 0.30);
    float dashedX = filteredBox(laneDistX, fw.x, -0.08, 0.08)
                  * filteredBox(absL.y, fw.y, -stopLimit, stopLimit)
                  * dashWaveZ;
    float dashedZ = filteredBox(laneDistZ, fw.y, -0.08, 0.08)
                  * filteredBox(absL.x, fw.x, -stopLimit, stopLimit)
                  * dashWaveX;
    float dashedMask = max(dashedX, dashedZ) * (1.0 - isSidewalk) * dashFade;

    // Analytical box-filtered intersection zebra crosswalks (1.0m period, 40% bar duty cycle)
    // with eroded tire-track wear along vehicle paths so bars read as weathered NYC thermoplastic.
    float stripeWaveX = filteredPulseWave(vWorldPos.x, fw.x, 0.30, 0.70);
    float stripeWaveZ = filteredPulseWave(vWorldPos.z, fw.y, 0.30, 0.70);
    float crossBandX = filteredBox(absL.y, fw.y, uSidewalkHalf - 3.1, uSidewalkHalf - 0.1)
                     * filteredBox(absL.x, fw.x, uSidewalkHalf, halfPitch + 0.5)
                     * stripeWaveX;
    float crossBandZ = filteredBox(absL.x, fw.x, uSidewalkHalf - 3.1, uSidewalkHalf - 0.1)
                     * filteredBox(absL.y, fw.y, uSidewalkHalf, halfPitch + 0.5)
                     * stripeWaveZ;
    float crosswalkWear = 1.0 - clamp(tireTrack * 0.48 + (gNoise2(vWorldPos.xz * 2.6) - 0.28) * 0.30 * nearDetailFade + (gHash21(floor(vWorldPos.xz * 28.0)) - 0.5) * 0.12 * microDetailFade, 0.0, 0.70);
    float crosswalkMask = max(crossBandX, crossBandZ) * (1.0 - isSidewalk) * markingFade * crosswalkWear;
    float whiteMask = clamp(max(crosswalkMask, max(stopBarMask, dashedMask)), 0.0, 1.0);

    // Bright yellow tactile ADA curb-ramp bump pads at every crosswalk corner (matched to TACTILE_PAD_LAYOUT).
    if (isSidewalk > 0.01 && markingFade > 0.005) {
      float adaA = filteredBox(absL.x, fw.x, uSidewalkHalf - 0.83, uSidewalkHalf - 0.21)
                 * filteredBox(absL.y, fw.y, uSidewalkHalf - 3.025, uSidewalkHalf - 1.675);
      float adaB = filteredBox(absL.y, fw.y, uSidewalkHalf - 0.83, uSidewalkHalf - 0.21)
                 * filteredBox(absL.x, fw.x, uSidewalkHalf - 3.025, uSidewalkHalf - 1.675);
      float adaMask = max(adaA, adaB) * isSidewalk * markingFade;
      if (adaMask > 0.005) {
        float bumpDot = 0.88 + 0.12 * sin(vWorldPos.x * 48.0) * sin(vWorldPos.z * 48.0) * microDetailFade;
        vec3 adaYellow = vec3(0.68, 0.48, 0.035) * bumpDot;
        albedo = mix(albedo, adaYellow, adaMask * 0.90);
      }
    }

    // Curb-gutter soot & AO strip (~0.35m wide) along every curb edge to ground raised sidewalks.
    float curbEdgeX = filteredBox(absL.x - uSidewalkHalf, fw.x, 0.0, 0.35)
                    * filteredBox(absL.y, fw.y, -uSidewalkHalf - 0.35, uSidewalkHalf + 0.35);
    float curbEdgeZ = filteredBox(absL.y - uSidewalkHalf, fw.y, 0.0, 0.35)
                    * filteredBox(absL.x, fw.x, -uSidewalkHalf - 0.35, uSidewalkHalf + 0.35);
    float curbMask = max(curbEdgeX, curbEdgeZ) * (1.0 - isSidewalk) * markingFade;
    float curbWeathered = 0.86 + 0.14 * gNoise2(vWorldPos.xz * 3.8);
    albedo = mix(albedo, asphaltCol * (0.48 * curbWeathered), curbMask * 0.72);
    asphaltRoughShift -= curbMask * 0.18;

    // Warmer worn off-white thermoplastic paint (slightly weathered yellow & cream-white).
    albedo = mix(albedo, vec3(0.52, 0.35, 0.045), yellowMask * 0.80);
    albedo = mix(albedo, vec3(0.46, 0.45, 0.42), whiteMask * 0.68);

    // Grazing-angle roughness widening & broken asphalt roughness (tire ruts/gutters smoother).
    vec3 toCam = cameraPosition - vWorldPos;
    float camDist = max(length(toCam), 1e-3);
    float ndv = clamp(abs(toCam.y) / camDist, 0.0, 1.0);
    float grazeDistFade = 1.0 - smoothstep(100.0, 350.0, vFogDepth);
    float baseAsphaltRough = clamp(0.88 - tireTrack * 0.12 + asphaltRoughShift, 0.52, 0.94);
    float distantRoughness = mix(0.95, baseAsphaltRough, grazeDistFade);
    float grazingSuppress = mix(0.22, 1.0, grazeDistFade) * smoothstep(0.02, 0.28, ndv);

    // Day/twilight lighting + deterministic R16F heightmap shadow + per-frame hero vehicle shadow + cool-neutral slate sky sheen.
    float macroShadow = sampleMacroShadow(vWorldPos, vec3(0.0, 1.0, 0.0));
    float heroCarShadow = sampleHeroVehicleShadow(vWorldPos, vec3(0.0, 1.0, 0.0));
    float combinedGroundShadow = min(macroShadow, heroCarShadow);
    float distantSunGuard = mix(0.86, 1.0, grazeDistFade);
    vec3 dayLight = uDayHemiLight + uDaySunLight * (combinedGroundShadow * cityCloudLight(vWorldPos) * distantSunGuard);
    vec3 lit = albedo * mix(dayLight, uNightBaseLight, uNightFactor);
    if (isSidewalk < 0.5) {
      // Desaturated cool-neutral slate sky Fresnel sheen broken up by tire ruts & utility patches.
      vec3 neutralSheenTint = mix(uSkyTint, vec3(dot(uSkyTint, vec3(0.299, 0.587, 0.114))), 0.45);
      float skySheen = mix(0.030, 0.008, uNightFactor) * grazingSuppress * (1.0 - distantRoughness * 0.52);
      lit += neutralSheenTint * skySheen;
    }
    if (uCanyonBounceIntensity > 0.001) {
      lit += albedo * uCanyonBounceColor * (uCanyonBounceIntensity * 0.42);
    }
    if (uAmbientShadowFloor > 0.001) {
      lit = max(lit, albedo * uAmbientShadowFloor);
    }

    // Distance-clamped warm-red hero taillight ground bounce (opaque, zero extra lights/calls).
    vec3 tailBounce = sampleHeroTaillightBounce(vWorldPos, vec3(0.0, 1.0, 0.0));
    lit += tailBounce * (albedo * 1.45 + vec3(0.08, 0.01, 0.005));

    if (uNightFactor > 0.01) {
      float dAve = absL.x - halfPitch;
      float dSt = absL.y - halfPitch;
      float roadRibbon = exp(-dAve * dAve * 0.025) + exp(-dSt * dSt * 0.025);
      float intBoost = exp(-(dAve * dAve + dSt * dSt) * 0.012) * 0.85;
      float glow = (roadRibbon * 0.55 + intBoost) * uStreetLightIntensity * (0.45 + 0.55 * uAvenueGlowIntensity);
      vec3 goldenStreet = vec3(1.0, 0.82, 0.55);
      // Softly clamp distant avenue river glow so far sunlit/lit slits never spike bloom.
      lit += goldenStreet * (albedo * 1.4 + vec3(0.045, 0.036, 0.022)) * glow * uNightFactor * mix(0.65, 1.0, grazeDistFade);
    }

    // Decoupled aerial perspective haze + dedicated outer horizon ramp.
    float outerRamp = smoothstep(uOuterHorizonFadeStart, max(uOuterHorizonFadeStart + 1.0, uOuterHorizonFadeEnd), vFogDepth);
    float fogFactor = outerRamp * (1.0 - uSeamCalibration);
    if (uHeightFogEnabled > 0.5) {
      fogFactor = max(fogFactor, computeSharedHeightFogFactor(vWorldPos, vFogDepth,
        uFogStart, uFogDensity, uHeightFogFalloff, uMaxMidFogOpacity,
        uOuterHorizonFadeStart, uOuterHorizonFadeEnd));
    }
    if (fogFactor > 0.001) {
      lit = mix(lit, atmosphericFogColor(vWorldPos, uFogColor), fogFactor);
    }

    gl_FragColor = vec4(lit, 1.0);
    #include <tonemapping_fragment>
    #include <colorspace_fragment>
  }
`;

/**
 * 1-draw-call (2 triangles) Infinite Procedural Manhattan Avenue & Block Ground Plane.
 * Sits at y = -0.04m with polygonOffset so foreground 3D roads (y = 0.0m) cleanly occlude it
 * while distant avenues continue unbroken to 2,500m with millimeter grid alignment.
 */
export class InfiniteGroundPlane {
  readonly mesh: THREE.Mesh;
  readonly material: THREE.ShaderMaterial;
  private readonly geometry: THREE.BufferGeometry;
  private readonly cellSize: number;

  constructor(config: CityConfig) {
    this.cellSize = getCellSize(config);
    const sidewalkHalf = config.buildingSize * 0.5 + 2.5;

    const half = GROUND_SIZE * 0.5;
    this.geometry = new THREE.BufferGeometry();
    this.geometry.setAttribute(
      'position',
      new THREE.Float32BufferAttribute(
        [-half, 0, -half, -half, 0, half, half, 0, half, half, 0, -half],
        3,
      ),
    );
    this.geometry.setIndex([0, 1, 2, 0, 2, 3]);
    this.geometry.computeBoundingSphere();

    this.material = new THREE.ShaderMaterial({
      polygonOffset: true,
      polygonOffsetFactor: 2,
      polygonOffsetUnits: 2,
      uniforms: {
        ...HORIZON_SHADOW_UNIFORMS,
        ...HERO_SHADOW_UNIFORMS,
        ...ATMOSPHERE_UNIFORMS,
        ...GAMEPLAY_CAMERA_UNIFORMS,
        uBlockPitch: { value: this.cellSize },
        uSidewalkHalf: { value: sidewalkHalf },
        uNightFactor: ANALYTIC_NIGHT_UNIFORMS.uNightFactor,
        uStreetLightIntensity: ANALYTIC_NIGHT_UNIFORMS.uStreetLightIntensity,
        uAvenueGlowIntensity: ANALYTIC_NIGHT_UNIFORMS.uAvenueGlowIntensity,
        uCanyonBounceIntensity: ANALYTIC_NIGHT_UNIFORMS.uCanyonBounceIntensity,
        uCanyonBounceColor: ANALYTIC_NIGHT_UNIFORMS.uCanyonBounceColor,
        uAmbientShadowFloor: ANALYTIC_NIGHT_UNIFORMS.uAmbientShadowFloor,
        uDayHemiLight: { value: new THREE.Vector3() },
        uDaySunLight: { value: new THREE.Vector3() },
        uNightBaseLight: { value: new THREE.Vector3() },
        uSkyTint: { value: new THREE.Color(CITY_CONFIG.lighting.hemiSkyColor) },
        uFogColor: ANALYTIC_NIGHT_UNIFORMS.uFogColor,
        uFogStart: ANALYTIC_NIGHT_UNIFORMS.uFogStart,
        uFogDensity: ANALYTIC_NIGHT_UNIFORMS.uFogDensity,
        uHeightFogFalloff: ANALYTIC_NIGHT_UNIFORMS.uHeightFogFalloff,
        uMaxMidFogOpacity: ANALYTIC_NIGHT_UNIFORMS.uMaxMidFogOpacity,
        uOuterHorizonFadeStart: ANALYTIC_NIGHT_UNIFORMS.uOuterHorizonFadeStart,
        uOuterHorizonFadeEnd: ANALYTIC_NIGHT_UNIFORMS.uOuterHorizonFadeEnd,
        uHorizonRadius: ANALYTIC_NIGHT_UNIFORMS.uHorizonRadius,
        uHeightFogEnabled: ANALYTIC_NIGHT_UNIFORMS.uHeightFogEnabled,
        uSeamCalibration: ANALYTIC_NIGHT_UNIFORMS.uSeamCalibration,
        uParkDensity: { value: CITY_CONFIG.zoning.enabled ? CITY_CONFIG.zoning.parkDensity : 0 },
        uZoningEnabled: { value: CITY_CONFIG.zoning.enabled ? 1.0 : 0.0 },
        uWorldSeed: { value: config.seed },
        uAsphaltAlbedoScale: { value: CITY_CONFIG.streetscape.asphaltAlbedoScale },
        uSidewalkAlbedoScale: { value: CITY_CONFIG.streetscape.sidewalkAlbedoScale },
      },
      vertexShader: GROUND_VERTEX_SHADER,
      fragmentShader: GROUND_FRAGMENT_SHADER,
    });

    this.mesh = new THREE.Mesh(this.geometry, this.material);
    this.mesh.name = 'infinite-procedural-ground';
    this.mesh.position.y = -0.04;
    this.mesh.castShadow = false;
    this.mesh.receiveShadow = false;
    this.mesh.frustumCulled = false;
    this.mesh.matrixAutoUpdate = false;
    this.mesh.updateMatrix();
    this.mesh.renderOrder = RENDER_ORDER.INFINITE_GROUND;
    this.applyLiveConfig();
  }

  /** Keeps the 5km plane centered on the camera's snapped chunk cell (zero precision drift). */
  update(worldX: number, worldZ: number): void {
    this.mesh.visible = CITY_CONFIG.horizon.infiniteGroundEnabled;
    const snapX = Math.round(worldX / this.cellSize) * this.cellSize;
    const snapZ = Math.round(worldZ / this.cellSize) * this.cellSize;
    this.mesh.position.set(snapX, -0.04, snapZ);
    this.mesh.updateMatrix();
  }

  applyLiveConfig(): void {
    this.mesh.visible = CITY_CONFIG.horizon.infiniteGroundEnabled;
    const l = CITY_CONFIG.lighting;
    const hemiIntensity = l.hemiIntensity * l.ambientFillScale;
    const sunIntensity = l.sunIntensity * l.sunContrastScale;
    groundLightScratch.set(l.hemiSkyColor);
    this.material.uniforms.uSkyTint.value.copy(groundLightScratch);
    this.material.uniforms.uDayHemiLight.value.set(
      groundLightScratch.r * 0.92 * hemiIntensity,
      groundLightScratch.g * 0.92 * hemiIntensity,
      groundLightScratch.b * 0.92 * hemiIntensity,
    );
    this.material.uniforms.uNightBaseLight.value.set(
      groundLightScratch.r * 0.34 * hemiIntensity + 0.06,
      groundLightScratch.g * 0.34 * hemiIntensity + 0.08,
      groundLightScratch.b * 0.34 * hemiIntensity + 0.11,
    );
    groundLightScratch.set(l.sunColor);
    this.material.uniforms.uDaySunLight.value.set(
      groundLightScratch.r * 0.38 * sunIntensity,
      groundLightScratch.g * 0.38 * sunIntensity,
      groundLightScratch.b * 0.38 * sunIntensity,
    );
    this.material.uniforms.uParkDensity.value = CITY_CONFIG.zoning.enabled ? CITY_CONFIG.zoning.parkDensity : 0;
    this.material.uniforms.uZoningEnabled.value = CITY_CONFIG.zoning.enabled ? 1.0 : 0.0;
    this.material.uniforms.uAsphaltAlbedoScale.value = CITY_CONFIG.streetscape.asphaltAlbedoScale;
    this.material.uniforms.uSidewalkAlbedoScale.value = CITY_CONFIG.streetscape.sidewalkAlbedoScale;
  }

  dispose(): void {
    this.geometry.dispose();
    this.material.dispose();
  }
}

/** Exact CPU uint32 mirror of the WebGL2 `gIsPark()` function in `infiniteGround.ts`. */
export function isParkBlockGlslMirror(
  cx: number,
  cz: number,
  seed: number,
  cellSize: number,
  parkDensity: number,
  zoningEnabled = true,
): boolean {
  if (!zoningEnabled || parkDensity <= 0.001) return false;
  if (Math.abs(cx) <= 1 && Math.abs(cz) <= 1) return false;
  const gHashCell = (s: number, x: number, z: number, salt: number): number => {
    let h = s | 0;
    h = Math.imul(h ^ (x | 0), 0x27d4eb2d);
    h = Math.imul(h ^ (z | 0), 0x165667b1);
    h = Math.imul(h ^ (salt | 0), 0x85ebca6b);
    h = h ^ (h >>> 15);
    h = Math.imul(h, 0xc2b2ae35);
    h = h ^ (h >>> 13);
    return (h >>> 0) / 4294967296;
  };
  const gLatticeHash = (s: number, ix: number, iz: number, ch: number): number => {
    let u = (Math.imul(ix, 374761393) + Math.imul(iz, 668265263) + Math.imul(s ^ ch, 1442695041)) | 0;
    u = Math.imul(u ^ (u >>> 13), 1274126177);
    u = u ^ (u >>> 16);
    return (u >>> 0) / 4294967296;
  };
  const smoothstep01 = (t: number): number => {
    const c = Math.max(0, Math.min(1, t));
    return c * c * (3 - 2 * c);
  };
  const gValueNoise2D = (wx: number, wz: number, scale: number, s: number, ch: number): number => {
    const px = wx / scale;
    const pz = wz / scale;
    const ix = Math.floor(px);
    const iz = Math.floor(pz);
    const fx = smoothstep01(px - ix);
    const fz = smoothstep01(pz - iz);
    const v00 = gLatticeHash(s, ix, iz, ch);
    const v10 = gLatticeHash(s, ix + 1, iz, ch);
    const v01 = gLatticeHash(s, ix, iz + 1, ch);
    const v11 = gLatticeHash(s, ix + 1, iz + 1, ch);
    const a = v00 + (v10 - v00) * fx;
    const b = v01 + (v11 - v01) * fx;
    return a + (b - a) * fz;
  };
  const wx = cx * cellSize;
  const wz = cz * cellSize;
  const primary = gValueNoise2D(wx, wz, 560.0, seed, 11);
  const secondary = gValueNoise2D(wx + 137.5, wz - 91.3, 280.0, seed, 23);
  const combined = primary * 0.72 + secondary * 0.28;
  const density = Math.max(0, Math.min(1, combined * combined * 0.65 + combined * 0.45));
  const localThreshold = parkDensity * (0.65 + (1 - density) * 0.75);
  return gHashCell(seed, cx, cz, 97) < localThreshold;
}
