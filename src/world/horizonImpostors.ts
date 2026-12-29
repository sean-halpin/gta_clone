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
  attribute vec3 aBaseColor;
  attribute float aStyleId;
  attribute vec2 aTierBounds;
  attribute vec2 aLocalOrigin;

  varying vec3 vWorldPos;
  varying vec3 vWorldNormal;
  varying vec3 vBaseColor;
  varying float vStyleId;
  varying vec2 vTierBounds;
  varying vec2 vLocalOrigin;
  varying float vFogDepth;

  void main() {
    vBaseColor = aBaseColor;
    vStyleId = aStyleId;
    vTierBounds = aTierBounds;
    vLocalOrigin = aLocalOrigin;

    mat4 instMat = modelMatrix * instanceMatrix;
    vec4 worldPosition = instMat * vec4(position, 1.0);
    vWorldPos = worldPosition.xyz;
    vWorldNormal = normalize(mat3(instMat) * normal);

    vec4 mvPosition = viewMatrix * worldPosition;
    vFogDepth = -mvPosition.z;
    gl_Position = projectionMatrix * mvPosition;
  }
`;

/**
 * 100% Opaque Far-Horizon Impostor Fragment Shader (zero discard -> full Early-Z).
 * - Driven directly by main scene sun, hemisphere, ambient, and sky-dome uniforms.
 * - Aligns procedural window bays to each building tier's local metric origin (aLocalOrigin).
 * - Computes PBR-matched Schlick Fresnel sky-dome + sun specular reflections on procedural glass.
 * - Style IDs: 0 = art-deco, 1 = beaux-arts, 2 = international, 3 = crown/bulkhead/spire massing (no windows).
 */
const IMPOSTOR_FRAGMENT_SHADER = /* glsl */ `
  uniform float uNightFactor;
  uniform float uCrownUplighting;
  uniform float uImpostorShaderDetail;
  uniform float uImpostorLightScale;
  uniform float uImpostorGlassFresnel;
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

  varying vec3 vWorldPos;
  varying vec3 vWorldNormal;
  varying vec3 vBaseColor;
  varying float vStyleId;
  varying vec2 vTierBounds;
  varying vec2 vLocalOrigin;
  varying float vFogDepth;

  float hash21(vec2 p) {
    return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453);
  }

  void main() {
    vec3 N = normalize(vWorldNormal);
    vec3 V = normalize(cameraPosition - vWorldPos);
    vec3 L = normalize(uSunDir);
    bool isRoof = N.y > 0.5;
    bool isCrownPart = vStyleId > 2.5;

    // 1. Scene-driven PBR diffuse lighting (matching Three.js MeshStandardMaterial sun + hemi + ambient).
    float ndl = max(dot(N, L), 0.0);
    vec3 hemi = mix(uHemiGroundColor, uHemiSkyColor, N.y * 0.5 + 0.5);
    // Divide by PI (Lambertian BRDF) and scale by uImpostorLightScale to match MeshStandardMaterial brightness.
    vec3 directDiff = uSunColor * (uSunIntensity * ndl / 3.14159265);
    vec3 indirectDiff = (hemi * uHemiIntensity + uAmbientColor * uAmbientIntensity) / 3.14159265;
    vec3 light = (directDiff + indirectDiff) * uImpostorLightScale;

    // Warm lower-canyon street bounce (y = 0..22m) matching foreground analytic night lighting.
    float canyonBounce = exp(-max(0.0, vWorldPos.y) * 0.095) * uNightFactor;
    light += vec3(1.0, 0.84, 0.58) * (canyonBounce * 0.36);

    // Subtle ground-contact grime AO matching baked vertex AO on foreground shells.
    float groundAO = mix(0.62, 1.0, smoothstep(0.0, 3.8, vWorldPos.y));
    light *= groundAO;

    vec3 col;

    if (isRoof && !isCrownPart) {
      // Dark slate/tar flat roof (#1b212b) — never bright wall stone!
      vec3 roofBase = mix(vec3(0.14, 0.16, 0.19), vec3(0.03, 0.042, 0.06), uNightFactor);
      col = roofBase * (0.45 + 0.55 * light);
    } else if (isCrownPart || uImpostorShaderDetail < 0.5) {
      col = vBaseColor * light;
      if (isCrownPart && uNightFactor > 0.05 && uCrownUplighting > 0.01) {
        vec2 bCell = floor((vWorldPos.xz + 19.0) / 38.0);
        float bHash = hash21(bCell);
        vec3 crownTint = bHash < 0.65 ? vec3(1.0, 0.824, 0.541) : vec3(0.910, 0.949, 1.0);
        col += crownTint * (0.22 + 0.78 * vBaseColor) * (0.30 * uCrownUplighting * uNightFactor);
      }
    } else {
      // 2. Building-local-origin aligned fwidth()-antialiased procedural facade synthesis
      float localHoriz = abs(N.x) > 0.5 ? (vWorldPos.z - vLocalOrigin.y) : (vWorldPos.x - vLocalOrigin.x);
      vec2 bayUv = vec2(fract(localHoriz * 0.25), fract(max(0.0, vWorldPos.y - 5.15) / 3.5));
      vec2 fw = max(fwidth(bayUv), vec2(0.004));

      // PBR Schlick Fresnel sky-dome + urban canyon reflection + sun specular glint on glass
      float ndv = clamp(dot(N, V), 0.0, 1.0);
      float schlick = 0.04 + 0.96 * pow(1.0 - ndv, 4.0);
      vec3 R = reflect(-V, N);
      vec3 skyRefl = mix(uSkyHorizonColor, uSkyZenithColor, pow(clamp(R.y, 0.0, 1.0), 0.65));
      vec3 canyonRefl = mix(uHemiGroundColor * 0.85, vec3(0.28, 0.20, 0.12), uNightFactor);
      vec3 envRefl = mix(canyonRefl, skyRefl, smoothstep(-0.18, 0.28, R.y));
      float sunSpec = pow(max(dot(R, L), 0.0), 42.0) * uSunIntensity * 0.22 * (1.0 - uNightFactor * 0.7);
      vec3 glassBase = mix(vec3(0.04, 0.06, 0.09), vec3(0.012, 0.022, 0.038), uNightFactor);
      vec3 unlitGlass = glassBase + envRefl * (schlick * uEnvMapIntensity * uImpostorGlassFresnel * mix(0.95, 0.58, uNightFactor)) + uSunColor * sunSpec;

      // Deterministic floor-correlated lit window bands at night
      vec2 bCell = floor((vWorldPos.xz + 19.0) / 38.0);
      float floorIdx = floor(vWorldPos.y / 3.5);
      float floorHash = hash21(vec2(bCell.x * 13.0 + bCell.y * 7.0, floorIdx));
      float bayHash = hash21(vec2(floor(localHoriz * 0.25), floorIdx + bCell.x * 3.0));
      float isCommercial = step(1.5, vStyleId) + step(vStyleId, 0.5) * step(18.0, vWorldPos.y);
      float litMask = isCommercial > 0.5
        ? (floorHash < 0.26 ? step(0.20, bayHash) : step(0.92, bayHash))
        : step(0.72, bayHash);
      vec3 litColor = bayHash < 0.62 ? vec3(1.0, 0.76, 0.40) : vec3(0.80, 0.88, 1.0);
      vec3 winCol = mix(unlitGlass, litColor * 0.86, litMask * uNightFactor);

      vec3 wallBase = vBaseColor * light;
      float distFromTop = max(0.0, vTierBounds.y - vWorldPos.y);

      if (vStyleId < 0.5) {
        // ART DECO: Bright vertical piers flanking dark charcoal/bronze spandrel columns (#181c1a)
        float inBayX = smoothstep(0.16 - fw.x, 0.16 + fw.x, bayUv.x)
                     * (1.0 - smoothstep(0.84 - fw.x, 0.84 + fw.x, bayUv.x));
        float inWinY = smoothstep(0.26 - fw.y, 0.26 + fw.y, bayUv.y)
                     * (1.0 - smoothstep(0.88 - fw.y, 0.88 + fw.y, bayUv.y));
        vec3 darkSpandrel = vec3(0.035, 0.042, 0.040) * (0.55 + 0.45 * light);
        col = mix(wallBase, darkSpandrel, inBayX);
        col = mix(col, winCol, inBayX * inWinY);
      } else if (vStyleId < 1.5) {
        // BEAUX-ARTS: Cream limestone piers, belt-course shadow lines every 4 stories, dark top cornice & rusticated base
        float inBayX = smoothstep(0.17 - fw.x, 0.17 + fw.x, bayUv.x)
                     * (1.0 - smoothstep(0.83 - fw.x, 0.83 + fw.x, bayUv.x));
        float inWinY = smoothstep(0.25 - fw.y, 0.25 + fw.y, bayUv.y)
                     * (1.0 - smoothstep(0.86 - fw.y, 0.86 + fw.y, bayUv.y));
        float beltShadow = 1.0 - smoothstep(0.0, 0.08, fract(vWorldPos.y / 14.0));
        float corniceShadow = 1.0 - smoothstep(0.3, 1.4, distFromTop);
        float baseDarken = 1.0 - 0.22 * (1.0 - smoothstep(4.5, 5.6, vWorldPos.y));
        vec3 stoneWall = wallBase * baseDarken * (1.0 - beltShadow * 0.24 - corniceShadow * 0.35);
        col = mix(stoneWall, winCol, inBayX * inWinY);
      } else {
        // INTERNATIONAL: Sleek dark steel-blue curtain-wall glass with fwidth()-filtered aluminum mullions
        float mEdge = 1.0 - smoothstep(0.05 - fw.x, 0.05 + fw.x, min(bayUv.x, 1.0 - bayUv.x));
        float mSub = 1.0 - smoothstep(0.025 - fw.x, 0.025 + fw.x, min(abs(bayUv.x - 0.333), abs(bayUv.x - 0.667)));
        float spandrel = 1.0 - smoothstep(0.20 - fw.y, 0.20 + fw.y, bayUv.y);
        float mullionMask = clamp(max(max(mEdge, mSub * 0.7), spandrel), 0.0, 1.0);
        vec3 steelFrame = mix(vec3(0.22, 0.26, 0.31), vec3(0.09, 0.13, 0.18), uNightFactor) * (0.55 + 0.65 * light) + envRefl * (0.14 * uEnvMapIntensity);
        col = mix(winCol, steelFrame, mullionMask);
      }

      // Ground-floor warm retail glow band (y < 5.0m) at night
      if (uNightFactor > 0.05 && vWorldPos.y < 5.0) {
        float storeBand = (1.0 - smoothstep(3.8, 5.0, vWorldPos.y)) * smoothstep(0.12, 0.20, bayUv.x) * (1.0 - smoothstep(0.80, 0.88, bayUv.x));
        col = mix(col, vec3(0.95, 0.68, 0.34) * 0.85, storeBand * 0.75 * uNightFactor);
      }

      // Architectural crown uplighting near top of tall horizon towers
      if (uNightFactor > 0.05 && uCrownUplighting > 0.01 && vWorldPos.y > 26.0) {
        float bHash = hash21(bCell);
        vec3 crownTint = bHash < 0.65 ? vec3(1.0, 0.824, 0.541) : vec3(0.910, 0.949, 1.0);
        float topWash = (1.0 - smoothstep(0.0, 14.0, distFromTop)) * smoothstep(26.0, 48.0, vWorldPos.y);
        col += crownTint * (0.2 + 0.8 * vBaseColor) * (topWash * 0.28 * uCrownUplighting * uNightFactor);
      }
    }

    // 3. Synchronized height-aware asymptotic atmospheric perspective + smooth 220m outer perimeter feather
    float camDist = length(vWorldPos - cameraPosition);
    float outerFade = smoothstep(uHorizonRadius, max(200.0, uHorizonRadius - 220.0), camDist);
    if (uHeightFogEnabled > 0.5) {
      float heightDensity = mix(1.0, 1.0 - uHeightFogFalloff, clamp(vWorldPos.y / 140.0, 0.0, 1.0));
      float rawFog = 1.0 - exp(-vFogDepth * uFogDensity * heightDensity);
      float horizonBlend = smoothstep(uHorizonRadius * 0.78, uHorizonRadius * 0.98, vFogDepth);
      float fogCap = mix(uMaxMidFogOpacity, 0.98, horizonBlend);
      float fogFactor = max(min(rawFog, fogCap), 1.0 - outerFade);
      col = mix(col, uFogColor, clamp(fogFactor, 0.0, 1.0));
    } else {
      col = mix(uFogColor, col, outerFade);
    }

    gl_FragColor = vec4(col, 1.0);
  }
`;

function styleToId(style: ArchitecturalStyle): number {
  return style === 'international' ? 2.0 : style === 'beaux-arts' ? 1.0 : 0.0;
}

/**
 * 1-draw-call Far-Horizon Skyscraper Impostor Ring (`chunkLoadRadius` -> `horizonRadius = 2000m`).
 * - 100% opaque (zero discard -> full Early-Z) with a tiny inward scale epsilon (`impostorInwardEpsilon`)
 *   so real 3D chunks can dither in cleanly over the opaque impostor with zero sky pinholes or Z-fighting.
 * - Emits matching shaft tiers + deterministic rooftop crowns, spires, ziggurats, and mechanical bulkheads.
 * - Aligns window bays to each building's local origin and drives lighting from main scene sun/hemi/ambient/sky uniforms.
 */
export class HorizonImpostorManager {
  readonly mesh: THREE.InstancedMesh;
  readonly material: THREE.ShaderMaterial;
  private readonly geometry: THREE.BoxGeometry;
  private readonly config: CityConfig;
  private readonly baseColors = new Float32Array(MAX_IMPOSTOR_INSTANCES * 3);
  private readonly styleIds = new Float32Array(MAX_IMPOSTOR_INSTANCES);
  private readonly tierBounds = new Float32Array(MAX_IMPOSTOR_INSTANCES * 2);
  private readonly localOrigins = new Float32Array(MAX_IMPOSTOR_INSTANCES * 2);
  private readonly colorAttr: THREE.InstancedBufferAttribute;
  private readonly styleAttr: THREE.InstancedBufferAttribute;
  private readonly boundsAttr: THREE.InstancedBufferAttribute;
  private readonly originAttr: THREE.InstancedBufferAttribute;
  private readonly dummy = new THREE.Object3D();
  private readonly tmpColor = new THREE.Color();

  private lastCenterKey = '';
  private lastHorizonRadius = -1;
  private lastActiveCount = -1;
  private lastInwardEpsilon = -1;

  constructor(config: CityConfig) {
    this.config = config;
    this.geometry = new THREE.BoxGeometry(1, 1, 1);

    this.colorAttr = new THREE.InstancedBufferAttribute(this.baseColors, 3);
    this.styleAttr = new THREE.InstancedBufferAttribute(this.styleIds, 1);
    this.boundsAttr = new THREE.InstancedBufferAttribute(this.tierBounds, 2);
    this.originAttr = new THREE.InstancedBufferAttribute(this.localOrigins, 2);
    this.geometry.setAttribute('aBaseColor', this.colorAttr);
    this.geometry.setAttribute('aStyleId', this.styleAttr);
    this.geometry.setAttribute('aTierBounds', this.boundsAttr);
    this.geometry.setAttribute('aLocalOrigin', this.originAttr);

    this.material = new THREE.ShaderMaterial({
      uniforms: {
        uNightFactor: ANALYTIC_NIGHT_UNIFORMS.uNightFactor,
        uCrownUplighting: ANALYTIC_NIGHT_UNIFORMS.uCrownUplighting,
        uImpostorShaderDetail: { value: CITY_CONFIG.horizon.impostorShaderDetail ? 1.0 : 0.0 },
        uImpostorLightScale: { value: CITY_CONFIG.horizon.impostorLightScale },
        uImpostorGlassFresnel: { value: CITY_CONFIG.horizon.impostorGlassFresnel },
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
    this.mesh.castShadow = false;
    this.mesh.receiveShadow = false;
    this.mesh.frustumCulled = false;
  }

  /**
   * Rebuilds impostor matrices ONLY when the camera enters a new chunk cell, horizonRadius changes,
   * or a transitioning chunk reaches `aChunkFade >= 1.0`.
   * Keeps impostors 100% opaque (shrunk inward by `impostorInwardEpsilon`) while real 3D chunks
   * dither in from `0 -> 1`, and hides them only once the real chunk is in `activeChunkKeys` (`fade >= 1.0`).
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
      activeChunkKeys.size === this.lastActiveCount &&
      Math.abs(eps - this.lastInwardEpsilon) < 1e-4
    ) {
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

    let idx = 0;

    const pushBox = (
      x: number,
      bottomY: number,
      height: number,
      z: number,
      w: number,
      d: number,
      styleId: number,
      originX: number,
      originZ: number,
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
      this.baseColors[idx * 3] = this.tmpColor.r;
      this.baseColors[idx * 3 + 1] = this.tmpColor.g;
      this.baseColors[idx * 3 + 2] = this.tmpColor.b;
      this.styleIds[idx] = styleId;
      this.tierBounds[idx * 2] = bottomY;
      this.tierBounds[idx * 2 + 1] = bottomY + height;
      this.localOrigins[idx * 2] = originX;
      this.localOrigins[idx * 2 + 1] = originZ;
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
        this.tmpColor.setHex(palette.wall);
        const sId = styleToId(cell.building.style);

        const baseW = cell.building.widthBays * bayW;
        const baseD = cell.building.depthBays * bayW;

        if (distSq > farSimplifySq) {
          pushBox(
            wx,
            SIDEWALK_Y,
            layout.totalHeight,
            wz,
            baseW,
            baseD,
            sId,
            wx - baseW * 0.5,
            wz - baseD * 0.5,
          );
        } else {
          const firstTier = layout.shaftTiers[0];
          const lowerH = layout.baseHeight + firstTier.height;
          pushBox(
            wx + firstTier.offsetX,
            SIDEWALK_Y,
            lowerH,
            wz + firstTier.offsetZ,
            baseW,
            baseD,
            sId,
            wx + firstTier.offsetX - baseW * 0.5,
            wz + firstTier.offsetZ - baseD * 0.5,
          );

          for (let t = 1; t < layout.shaftTiers.length; t++) {
            const tier = layout.shaftTiers[t];
            const tw = tier.widthBays * bayW;
            const td = tier.depthBays * bayW;
            pushBox(
              wx + tier.offsetX,
              SIDEWALK_Y + tier.startY,
              tier.height,
              wz + tier.offsetZ,
              tw,
              td,
              sId,
              wx + tier.offsetX - tw * 0.5,
              wz + tier.offsetZ - td * 0.5,
            );
          }

          // Emit matching rooftop crowns, ziggurats, spires, and mechanical bulkheads within 1.2 km
          if (distSq <= crownDetailSq) {
            const crownBoxes = computeRooftopSilhouetteBoxes(cell.building, layout, CITY_CONFIG.crowns);
            for (const cb of crownBoxes) {
              this.tmpColor.setHex(cb.isSpireOrTrim ? palette.trim : palette.wall);
              pushBox(
                wx + cb.offsetX,
                SIDEWALK_Y + cb.bottomY,
                cb.height,
                wz + cb.offsetZ,
                cb.width,
                cb.depth,
                3.0, // Crown / bulkhead / spire massing (no procedural window grid)
                wx + cb.offsetX - cb.width * 0.5,
                wz + cb.offsetZ - cb.depth * 0.5,
                !cb.isSpireOrTrim,
              );
            }
          }
        }
      }
    }

    this.mesh.count = idx;
    this.mesh.instanceMatrix.needsUpdate = true;
    this.colorAttr.needsUpdate = true;
    this.styleAttr.needsUpdate = true;
    this.boundsAttr.needsUpdate = true;
    this.originAttr.needsUpdate = true;
    return true;
  }

  /** Syncs sun, hemisphere, ambient, sky-dome, and impostor multiplier uniforms with zero rebuilds. */
  applyLiveConfig(): void {
    this.mesh.visible = CITY_CONFIG.horizon.horizonImpostorsEnabled;
    this.material.uniforms.uImpostorShaderDetail.value = CITY_CONFIG.horizon.impostorShaderDetail
      ? 1.0
      : 0.0;
    this.material.uniforms.uImpostorLightScale.value = CITY_CONFIG.horizon.impostorLightScale;
    this.material.uniforms.uImpostorGlassFresnel.value = CITY_CONFIG.horizon.impostorGlassFresnel;

    const az = THREE.MathUtils.degToRad(CITY_CONFIG.lighting.sunAzimuth);
    const el = THREE.MathUtils.degToRad(CITY_CONFIG.lighting.sunElevation);
    this.material.uniforms.uSunDir.value.set(
      Math.cos(el) * Math.sin(az),
      Math.sin(el),
      Math.cos(el) * Math.cos(az),
    );
    this.material.uniforms.uSunColor.value.set(CITY_CONFIG.lighting.sunColor);
    this.material.uniforms.uSunIntensity.value = CITY_CONFIG.lighting.sunIntensity;
    this.material.uniforms.uHemiSkyColor.value.set(CITY_CONFIG.lighting.hemiSkyColor);
    this.material.uniforms.uHemiGroundColor.value.set(CITY_CONFIG.lighting.hemiGroundColor);
    this.material.uniforms.uHemiIntensity.value = CITY_CONFIG.lighting.hemiIntensity;
    this.material.uniforms.uAmbientColor.value.set(CITY_CONFIG.lighting.ambientColor);
    this.material.uniforms.uAmbientIntensity.value = CITY_CONFIG.lighting.ambientIntensity;
    this.material.uniforms.uSkyZenithColor.value.set(CITY_CONFIG.skyDome.zenithColor);
    this.material.uniforms.uSkyHorizonColor.value.set(CITY_CONFIG.skyDome.horizonColor);
    this.material.uniforms.uEnvMapIntensity.value = CITY_CONFIG.lighting.envMapIntensity;
  }

  dispose(): void {
    this.geometry.dispose();
    this.material.dispose();
    this.mesh.dispose();
  }
}
