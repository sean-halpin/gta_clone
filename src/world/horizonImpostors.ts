import * as THREE from 'three';
import { CITY_CONFIG } from '../config/cityConfig';
import { ANALYTIC_NIGHT_UNIFORMS } from '../lighting/analyticNightLighting';
import { generateCell, worldToCell } from './cityLayout';
import { type CityConfig, getCellSize } from './config';
import {
  computeRooftopSilhouetteBoxes,
  computeTierLayout,
} from './manhattan/ManhattanBuildingGenerator';
import { type ArchitecturalStyle, METRIC, STYLE_PALETTES } from './manhattan/types';

const MAX_IMPOSTOR_INSTANCES = 18000;
const SIDEWALK_Y = 0.15;

const IMPOSTOR_VERTEX_SHADER = /* glsl */ `
  attribute vec3 aMasonryColor;
  attribute vec3 aSpandrelColor;
  attribute vec3 aTrimColor;
  attribute vec4 aLayoutMetrics; // (floorHeight, bayWidth, podiumHeight, buildingSeed)
  attribute float aStyleId;
  attribute vec2 aTierBounds;
  attribute vec2 aLocalOrigin;
  attribute float aVisibility;

  uniform float uVertexAoIntensity;
  uniform float uFogDensity;
  uniform float uHeightFogFalloff;
  uniform float uMaxMidFogOpacity;
  uniform float uHorizonRadius;
  uniform float uHeightFogEnabled;
  uniform float uSceneFogNear;
  uniform float uSceneFogFar;

  varying vec3 vWorldPos;
  varying vec3 vWorldNormal;
  varying vec3 vLocalNormal;
  varying vec3 vMasonryColor;
  varying vec3 vSpandrelColor;
  varying vec3 vTrimColor;
  varying vec4 vLayoutMetrics;
  varying float vStyleId;
  varying vec2 vTierBounds;
  varying vec2 vLocalOrigin;
  varying float vAo;

  #include <fog_pars_vertex>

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

    // Zero-fragment-cost vertex AO: street-canyon darkening (0..28m) + tier-seam base contact shadow.
    float streetAo = mix(0.48, 1.0, smoothstep(0.0, 28.0, worldPosition.y));
    float tierSeamAo = mix(0.76, 1.0, smoothstep(0.0, 2.4, worldPosition.y - aTierBounds.x));
    vAo = mix(1.0, streetAo * tierSeamAo, uVertexAoIntensity);

    vec4 mvPosition = viewMatrix * worldPosition;
    gl_Position = projectionMatrix * mvPosition;

    #ifdef USE_FOG
      float rawDepth = -mvPosition.z;
      float camDist = length(worldPosition.xyz - cameraPosition);
      float outerFade = smoothstep(uHorizonRadius, max(200.0, uHorizonRadius - 220.0), camDist);
      if (uHeightFogEnabled > 0.5) {
        float hd = mix(1.0, 1.0 - uHeightFogFalloff, clamp(worldPosition.y / 140.0, 0.0, 1.0));
        float rawFog = 1.0 - exp(-rawDepth * uFogDensity * hd);
        float horizBlend = smoothstep(uHorizonRadius * 0.78, uHorizonRadius * 0.98, rawDepth);
        float fogCap = mix(uMaxMidFogOpacity, 0.98, horizBlend);
        float effectiveFog = clamp(max(min(rawFog, fogCap), 1.0 - outerFade), 0.0, 1.0);
        // Map effective height-fog + 220m outer feather into [uSceneFogNear, uSceneFogFar] for built-in <fog_fragment>.
        vFogDepth = mix(uSceneFogNear, uSceneFogFar, effectiveFog);
      } else {
        vFogDepth = mix(uSceneFogNear, uSceneFogFar, 1.0 - outerFade);
      }
    #endif
  }
`;

/**
 * 100% Opaque Early-Z Far-Horizon Impostor Fragment Shader (ZERO discard statements).
 * - Driven by exact blueprint Uint8 colors + vec4(floorHeight, bayWidth, podiumHeight, buildingSeed).
 * - Uses axis-aligned analytic bevels (zero TBN matrix) + recessed jamb shadow strips.
 * - Uses Schlick Fresnel sky-dome reflection + Blinn-Phong sun glint on glass pixels.
 * - Uses distance-filtered hashed blinds & night lit-room banding matching interior-windows-*.
 * - Ends with Three.js <tonemapping_fragment>, <colorspace_fragment>, and <fog_fragment>.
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

  varying vec3 vWorldPos;
  varying vec3 vWorldNormal;
  varying vec3 vLocalNormal;
  varying vec3 vMasonryColor;
  varying vec3 vSpandrelColor;
  varying vec3 vTrimColor;
  varying vec4 vLayoutMetrics;
  varying float vStyleId;
  varying vec2 vTierBounds;
  varying vec2 vLocalOrigin;
  varying float vAo;

  #include <fog_pars_fragment>

  float hash31(vec3 p) {
    return fract(sin(dot(p, vec3(127.1, 311.7, 74.7))) * 43758.5453);
  }

  void main() {
    vec3 N = normalize(vWorldNormal);
    vec3 V = normalize(cameraPosition - vWorldPos);
    vec3 L = normalize(uSunDir);
    bool isRoof = N.y > 0.5;
    bool isCrownPart = vStyleId > 2.5;

    float floorH = max(2.5, vLayoutMetrics.x);
    float bayW = max(2.0, vLayoutMetrics.y);
    float podiumH = vLayoutMetrics.z;
    float bSeed = vLayoutMetrics.w;

    // 1. Axis-aligned analytic bevels (no TBN matrix) & metric bay coordinates
    vec3 axisRight = abs(vLocalNormal.x) > 0.5 ? vec3(0.0, 0.0, 1.0) : vec3(1.0, 0.0, 0.0);
    vec3 axisUp = vec3(0.0, 1.0, 0.0);

    float localHoriz = abs(N.x) > 0.5 ? (vWorldPos.z - vLocalOrigin.y) : (vWorldPos.x - vLocalOrigin.x);
    float relY = max(0.0, vWorldPos.y - (0.15 + podiumH));
    vec2 bayUv = vec2(fract(localHoriz / bayW), fract(relY / floorH));
    vec2 fw = max(fwidth(bayUv), vec2(0.004));
    // Smoothly filter high-frequency window/bevel detail to average facade color at extreme distances.
    float detailFilter = 1.0 - smoothstep(0.32, 0.85, max(fw.x, fw.y));

    vec3 shadedN = N;
    if (!isRoof && !isCrownPart && uImpostorShaderDetail > 0.5 && uImpostorBevelStrength > 0.001) {
      float pierEdgeL = smoothstep(0.11, 0.16, bayUv.x) * (1.0 - smoothstep(0.16, 0.21, bayUv.x));
      float pierEdgeR = smoothstep(0.79, 0.84, bayUv.x) * (1.0 - smoothstep(0.84, 0.89, bayUv.x));
      float pierSlope = pierEdgeL - pierEdgeR;
      float beltSlope = (1.0 - smoothstep(0.0, 0.10, bayUv.y)) - smoothstep(0.86, 0.96, bayUv.y);
      float bevelAmt = 0.24 * uImpostorBevelStrength * detailFilter;
      shadedN = normalize(N + axisRight * (pierSlope * bevelAmt) + axisUp * (beltSlope * bevelAmt));
    }

    // 2. Lean PBR-matched scene lighting (sun + hemisphere + ambient, Lambertian / PI, vertex AO)
    float ndl = max(dot(shadedN, L), 0.0);
    vec3 hemi = mix(uHemiGroundColor, uHemiSkyColor, shadedN.y * 0.5 + 0.5);
    vec3 directDiff = uSunColor * (uSunIntensity * ndl / 3.14159265);
    vec3 indirectDiff = (hemi * uHemiIntensity + uAmbientColor * uAmbientIntensity) / 3.14159265;
    vec3 light = (directDiff + indirectDiff) * uImpostorLightScale * vAo;

    // Warm lower-canyon street bounce (y = 0..22m) at night
    float canyonBounce = exp(-max(0.0, vWorldPos.y) * 0.095) * uNightFactor;
    light += vec3(1.0, 0.84, 0.58) * (canyonBounce * 0.36);

    vec3 col;

    if (isRoof && !isCrownPart) {
      vec3 roofBase = mix(vec3(0.14, 0.16, 0.19), vec3(0.03, 0.042, 0.06), uNightFactor);
      col = roofBase * (0.45 + 0.55 * light);
    } else if (isCrownPart || uImpostorShaderDetail < 0.5) {
      col = vMasonryColor * light;
      if (isCrownPart && uNightFactor > 0.05 && uCrownUplighting > 0.01) {
        vec3 crownTint = bSeed < 0.65 ? vec3(1.0, 0.824, 0.541) : vec3(0.910, 0.949, 1.0);
        col += crownTint * (0.22 + 0.78 * vMasonryColor) * (0.30 * uCrownUplighting * uNightFactor);
      }
    } else {
      // 3. Schlick Fresnel glass reflection + Blinn-Phong sun glint + hashed per-window blinds & night lights
      float ndv = clamp(dot(N, V), 0.0, 1.0);
      float schlick = 0.04 + 0.96 * pow(1.0 - ndv, 4.0);
      vec3 R = reflect(-V, N);
      vec3 skyRefl = mix(uSkyHorizonColor, uSkyZenithColor, pow(clamp(R.y, 0.0, 1.0), 0.65));
      vec3 canyonRefl = mix(uHemiGroundColor * 0.85, vec3(0.28, 0.20, 0.12), uNightFactor);
      vec3 envRefl = mix(canyonRefl, skyRefl, smoothstep(-0.18, 0.28, R.y));
      vec3 H = normalize(L + V);
      float sunGlint = pow(max(dot(N, H), 0.0), 48.0) * uSunIntensity * uImpostorGlassSpecular * (1.0 - uNightFactor * 0.75);

      float floorIdx = floor(relY / floorH);
      float bayIdx = floor(localHoriz / bayW);
      float winHash = hash31(vec3(bSeed * 97.0, floorIdx, bayIdx));
      float floorHash = hash31(vec3(bSeed * 53.0, floorIdx, 10.0));

      // Blind coverage (top-down partial blind matching interior-windows-*)
      float blindDrop = winHash < 0.22 ? (0.35 + fract(winHash * 17.3) * 0.45) : 0.0;
      float inBlind = step(1.0 - blindDrop, bayUv.y) * detailFilter;
      vec3 blindDay = mix(vec3(0.32, 0.30, 0.27), vec3(0.015, 0.018, 0.024), uNightFactor) * (0.45 + 0.55 * light);

      // Office floor banding & residential night distribution matching computeWindowLightState
      float isCommercial = step(1.5, vStyleId) + step(vStyleId, 0.5) * step(18.0, vWorldPos.y);
      float activeFloorProb = min(0.65, uLitRatioUpper * 0.92);
      float litMask = (uOfficeFloorBanding > 0.5 && isCommercial > 0.5)
        ? (floorHash < activeFloorProb ? step(0.18, winHash) : step(0.93, winHash))
        : step(1.0 - uLitRatioUpper, winHash);

      vec3 litTint = winHash < 0.60 ? vec3(1.0, 0.78, 0.44) : vec3(0.82, 0.90, 1.0);
      vec3 interiorDark = mix(vec3(0.038, 0.056, 0.082), vec3(0.010, 0.018, 0.032), uNightFactor);
      vec3 interiorBase = mix(interiorDark, blindDay, inBlind * (1.0 - litMask * uNightFactor));
      vec3 glassRefl = envRefl * (schlick * uEnvMapIntensity * uImpostorGlassFresnel * mix(0.95, 0.55, uNightFactor)) + uSunColor * sunGlint;
      vec3 unlitGlass = interiorBase + glassRefl;
      vec3 litRoom = litTint * (0.85 * uImpostorNightWindowEmissive) + glassRefl * 0.35;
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
      float distFromTop = max(0.0, vTierBounds.y - vWorldPos.y);
      bool isPodium = vWorldPos.y < (0.15 + podiumH);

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
        vec3 retailGlow = vec3(0.95, 0.68, 0.34) * (0.85 * uImpostorNightWindowEmissive);
        col = mix(podiumFrame, mix(unlitGlass, retailGlow, uNightFactor), storeBand * 0.82);
      }

      // Architectural crown uplighting near top of tall horizon towers
      if (uNightFactor > 0.05 && uCrownUplighting > 0.01 && vWorldPos.y > 26.0) {
        vec3 crownTint = bSeed < 0.65 ? vec3(1.0, 0.824, 0.541) : vec3(0.910, 0.949, 1.0);
        float topWash = (1.0 - smoothstep(0.0, 14.0, distFromTop)) * smoothstep(26.0, 48.0, vWorldPos.y);
        col += crownTint * (0.2 + 0.8 * vMasonryColor) * (topWash * 0.28 * uCrownUplighting * uNightFactor);
      }
    }

    gl_FragColor = vec4(col, 1.0);
    #include <tonemapping_fragment>
    #include <colorspace_fragment>
    #include <fog_fragment>
  }
`;

function styleToId(style: ArchitecturalStyle): number {
  return style === 'international' ? 2 : style === 'beaux-arts' ? 1 : 0;
}

function packColorBytes(target: Uint8Array, offset: number, color: THREE.Color): void {
  target[offset] = Math.max(0, Math.min(255, Math.round(color.r * 255)));
  target[offset + 1] = Math.max(0, Math.min(255, Math.round(color.g * 255)));
  target[offset + 2] = Math.max(0, Math.min(255, Math.round(color.b * 255)));
}

/**
 * 1-draw-call, 100% Opaque Early-Z Far-Horizon Skyscraper Impostor Ring.
 * - Zero `discard` statements; hidden chunk instances collapse in the vertex shader (`aVisibility`).
 * - Renders after real city chunks (`renderOrder = 10` when `impostorEarlyZOrder` is enabled) so
 *   hardware Early-Z rejects occluded impostor fragments behind foreground buildings.
 * - Packs exact blueprint colors as normalized `Uint8Array` attributes and layout metrics into a `vec4`.
 * - Ends with Three.js `<tonemapping_fragment>`, `<colorspace_fragment>`, and `<fog_fragment>`.
 */
export class HorizonImpostorManager {
  readonly mesh: THREE.InstancedMesh;
  readonly material: THREE.ShaderMaterial;
  private readonly geometry: THREE.BoxGeometry;
  private readonly config: CityConfig;

  // Compact packed instanced attributes
  private readonly masonryColors = new Uint8Array(MAX_IMPOSTOR_INSTANCES * 3);
  private readonly spandrelColors = new Uint8Array(MAX_IMPOSTOR_INSTANCES * 3);
  private readonly trimColors = new Uint8Array(MAX_IMPOSTOR_INSTANCES * 3);
  private readonly layoutMetrics = new Float32Array(MAX_IMPOSTOR_INSTANCES * 4);
  private readonly styleIds = new Uint8Array(MAX_IMPOSTOR_INSTANCES);
  private readonly tierBounds = new Float32Array(MAX_IMPOSTOR_INSTANCES * 2);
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
  private readonly dummy = new THREE.Object3D();
  private readonly tmpColor = new THREE.Color();

  private lastCenterKey = '';
  private lastHorizonRadius = -1;
  private lastActiveCount = -1;
  private lastInwardEpsilon = -1;

  constructor(config: CityConfig) {
    this.config = config;
    this.geometry = new THREE.BoxGeometry(1, 1, 1);

    this.masonryAttr = new THREE.InstancedBufferAttribute(this.masonryColors, 3, true);
    this.spandrelAttr = new THREE.InstancedBufferAttribute(this.spandrelColors, 3, true);
    this.trimAttr = new THREE.InstancedBufferAttribute(this.trimColors, 3, true);
    this.layoutAttr = new THREE.InstancedBufferAttribute(this.layoutMetrics, 4);
    this.styleAttr = new THREE.InstancedBufferAttribute(this.styleIds, 1, false);
    this.boundsAttr = new THREE.InstancedBufferAttribute(this.tierBounds, 2);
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

    const uniforms = THREE.UniformsUtils.merge([
      THREE.UniformsLib.fog,
      {
        uNightFactor: ANALYTIC_NIGHT_UNIFORMS.uNightFactor,
        uCrownUplighting: ANALYTIC_NIGHT_UNIFORMS.uCrownUplighting,
        uImpostorShaderDetail: { value: CITY_CONFIG.horizon.impostorShaderDetail ? 1.0 : 0.0 },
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
        uFogDensity: ANALYTIC_NIGHT_UNIFORMS.uFogDensity,
        uHeightFogFalloff: ANALYTIC_NIGHT_UNIFORMS.uHeightFogFalloff,
        uMaxMidFogOpacity: ANALYTIC_NIGHT_UNIFORMS.uMaxMidFogOpacity,
        uHorizonRadius: ANALYTIC_NIGHT_UNIFORMS.uHorizonRadius,
        uHeightFogEnabled: ANALYTIC_NIGHT_UNIFORMS.uHeightFogEnabled,
        uSceneFogNear: { value: CITY_CONFIG.fogSync.fogNear },
        uSceneFogFar: { value: CITY_CONFIG.fogSync.fogFar },
      },
    ]);
    // Re-bind live shared uniform references after UniformsUtils.merge cloned the wrapper objects.
    uniforms.uNightFactor = ANALYTIC_NIGHT_UNIFORMS.uNightFactor;
    uniforms.uCrownUplighting = ANALYTIC_NIGHT_UNIFORMS.uCrownUplighting;
    uniforms.uFogDensity = ANALYTIC_NIGHT_UNIFORMS.uFogDensity;
    uniforms.uHeightFogFalloff = ANALYTIC_NIGHT_UNIFORMS.uHeightFogFalloff;
    uniforms.uMaxMidFogOpacity = ANALYTIC_NIGHT_UNIFORMS.uMaxMidFogOpacity;
    uniforms.uHorizonRadius = ANALYTIC_NIGHT_UNIFORMS.uHorizonRadius;
    uniforms.uHeightFogEnabled = ANALYTIC_NIGHT_UNIFORMS.uHeightFogEnabled;

    this.material = new THREE.ShaderMaterial({
      fog: true,
      toneMapped: true,
      uniforms,
      vertexShader: IMPOSTOR_VERTEX_SHADER,
      fragmentShader: IMPOSTOR_FRAGMENT_SHADER,
    });

    this.mesh = new THREE.InstancedMesh(this.geometry, this.material, MAX_IMPOSTOR_INSTANCES);
    this.mesh.name = 'horizon-impostor-ring';
    this.mesh.count = 0;
    this.mesh.castShadow = false;
    this.mesh.receiveShadow = false;
    this.mesh.frustumCulled = false;
    this.mesh.renderOrder = CITY_CONFIG.horizon.impostorEarlyZOrder ? 10 : 0;
  }

  /**
   * Rebuilds impostor matrices ONLY when the camera enters a new chunk cell, horizonRadius changes,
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

    const center = worldToCell(worldX, worldZ, this.config);
    const centerKey = `${center.cx},${center.cz}`;
    const horizonRadius = Math.max(400, Math.min(2600, CITY_CONFIG.horizon.horizonRadius));
    const eps = Math.max(0, Math.min(0.4, CITY_CONFIG.horizon.impostorInwardEpsilon));

    if (
      !force &&
      centerKey === this.lastCenterKey &&
      horizonRadius === this.lastHorizonRadius &&
      Math.abs(eps - this.lastInwardEpsilon) < 1e-4
    ) {
      // Fast path: hide newly settled chunks in the vertex shader without rebuilding all matrices.
      if (activeChunkKeys.size !== this.lastActiveCount) {
        this.lastActiveCount = activeChunkKeys.size;
        this.syncActiveChunks(activeChunkKeys);
        return true;
      }
      return false;
    }

    this.lastCenterKey = centerKey;
    this.lastHorizonRadius = horizonRadius;
    this.lastActiveCount = activeChunkKeys.size;
    this.lastInwardEpsilon = eps;

    const cellSize = getCellSize(this.config);
    const maxCells = Math.ceil(horizonRadius / cellSize);
    const maxDistSq = horizonRadius * horizonRadius;
    const farSimplifySq = Math.pow(horizonRadius * 0.55, 2);
    const crownDetailSq = Math.pow(Math.min(horizonRadius, 1200), 2);
    const bayW = METRIC.bayWidth;
    const floorH = METRIC.shaftFloorHeight;

    let idx = 0;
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
      visibleByte: number,
      applyEpsilon = true,
    ) => {
      if (idx >= MAX_IMPOSTOR_INSTANCES) return;
      const shrinkW = applyEpsilon ? Math.max(0.4, w - eps * 2) : w;
      const shrinkD = applyEpsilon ? Math.max(0.4, d - eps * 2) : d;
      const shrinkH = applyEpsilon ? Math.max(0.4, height - eps) : height;
      this.dummy.position.set(x, bottomY + shrinkH * 0.5, z);
      this.dummy.rotation.set(0, 0, 0);
      this.dummy.scale.set(shrinkW, shrinkH, shrinkD);
      this.dummy.updateMatrix();
      this.mesh.setMatrixAt(idx, this.dummy.matrix);

      this.tmpColor.setHex(masonryHex);
      packColorBytes(this.masonryColors, idx * 3, this.tmpColor);
      this.tmpColor.setHex(spandrelHex);
      packColorBytes(this.spandrelColors, idx * 3, this.tmpColor);
      this.tmpColor.setHex(trimHex);
      packColorBytes(this.trimColors, idx * 3, this.tmpColor);

      const mOff = idx * 4;
      this.layoutMetrics[mOff] = floorH;
      this.layoutMetrics[mOff + 1] = bayW;
      this.layoutMetrics[mOff + 2] = podiumH;
      this.layoutMetrics[mOff + 3] = seedNorm;

      this.styleIds[idx] = styleId;
      this.tierBounds[idx * 2] = bottomY;
      this.tierBounds[idx * 2 + 1] = bottomY + height;
      this.localOrigins[idx * 2] = originX;
      this.localOrigins[idx * 2 + 1] = originZ;
      this.visibilityFlags[idx] = visibleByte;
      this.instanceCellKeys.push(cellKeyStr);
      idx += 1;
    };

    for (let dx = -maxCells; dx <= maxCells; dx++) {
      for (let dz = -maxCells; dz <= maxCells; dz++) {
        if (idx >= MAX_IMPOSTOR_INSTANCES - 8) break;
        const cx = center.cx + dx;
        const cz = center.cz + dz;
        const key = `${cx},${cz}`;
        if (activeChunkKeys.has(key)) continue;

        const wx = cx * cellSize;
        const wz = cz * cellSize;
        const distSq = (wx - worldX) * (wx - worldX) + (wz - worldZ) * (wz - worldZ);
        if (distSq > maxDistSq) continue;

        const cell = generateCell(cx, cz, this.config);
        const layout = computeTierLayout(cell.building);
        const palette = STYLE_PALETTES[cell.building.style];
        const sId = styleToId(cell.building.style);
        const trimHex = cell.building.style === 'international' ? palette.mullion : palette.trim;
        const seedNorm = ((cell.building.seed >>> 0) & 0xffff) / 65535.0;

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
            255,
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
            255,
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
              255,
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
                255,
                !cb.isSpireOrTrim,
              );
            }
          }
        }
      }
    }

    this.mesh.count = idx;
    this.mesh.instanceMatrix.needsUpdate = true;
    this.masonryAttr.needsUpdate = true;
    this.spandrelAttr.needsUpdate = true;
    this.trimAttr.needsUpdate = true;
    this.layoutAttr.needsUpdate = true;
    this.styleAttr.needsUpdate = true;
    this.boundsAttr.needsUpdate = true;
    this.originAttr.needsUpdate = true;
    this.visibilityAttr.needsUpdate = true;
    return true;
  }

  /** Hides impostor instances in the vertex shader (`aVisibility = 0`) once their 3D chunk reaches `aChunkFade == 1.0`. */
  syncActiveChunks(activeChunkKeys: ReadonlySet<string>): void {
    let dirty = false;
    for (let i = 0; i < this.instanceCellKeys.length; i++) {
      const target = activeChunkKeys.has(this.instanceCellKeys[i]) ? 0 : 255;
      if (this.visibilityFlags[i] !== target) {
        this.visibilityFlags[i] = target;
        dirty = true;
      }
    }
    if (dirty) {
      this.visibilityAttr.needsUpdate = true;
    }
  }

  /** Syncs scene lighting, fog bounds, renderOrder, and live impostor tuning uniforms with zero rebuilds. */
  applyLiveConfig(): void {
    this.mesh.visible = CITY_CONFIG.horizon.horizonImpostorsEnabled;
    this.mesh.renderOrder = CITY_CONFIG.horizon.impostorEarlyZOrder ? 10 : 0;

    const u = this.material.uniforms;
    u.uImpostorShaderDetail.value = CITY_CONFIG.horizon.impostorShaderDetail ? 1.0 : 0.0;
    u.uImpostorLightScale.value = CITY_CONFIG.horizon.impostorLightScale;
    u.uImpostorGlassFresnel.value = CITY_CONFIG.horizon.impostorGlassFresnel;
    u.uImpostorGlassSpecular.value = CITY_CONFIG.horizon.impostorGlassSpecular;
    u.uImpostorBevelStrength.value = CITY_CONFIG.horizon.impostorBevelStrength;
    u.uVertexAoIntensity.value = CITY_CONFIG.horizon.impostorVertexAoIntensity;
    u.uImpostorNightWindowEmissive.value = CITY_CONFIG.horizon.impostorNightWindowEmissive;
    u.uLitRatioUpper.value = CITY_CONFIG.interiors.litRatioUpper;
    u.uOfficeFloorBanding.value = CITY_CONFIG.interiors.officeFloorBanding ? 1.0 : 0.0;

    const az = THREE.MathUtils.degToRad(CITY_CONFIG.lighting.sunAzimuth);
    const el = THREE.MathUtils.degToRad(CITY_CONFIG.lighting.sunElevation);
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
    u.uSceneFogNear.value = CITY_CONFIG.fogSync.fogNear;
    u.uSceneFogFar.value = Math.max(CITY_CONFIG.fogSync.fogNear + 10, CITY_CONFIG.fogSync.fogFar);
  }

  dispose(): void {
    this.geometry.dispose();
    this.material.dispose();
    this.mesh.dispose();
  }
}
