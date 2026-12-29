import * as THREE from 'three';
import { CITY_CONFIG } from '../config/cityConfig';
import { ANALYTIC_NIGHT_UNIFORMS } from '../lighting/analyticNightLighting';
import { BAYER_4X4_GLSL } from '../utils/spatialHash';
import { generateCell, worldToCell } from './cityLayout';
import { type CityConfig, getCellSize } from './config';
import { computeTierLayout } from './manhattan/ManhattanBuildingGenerator';
import { type ArchitecturalStyle, METRIC, STYLE_PALETTES } from './manhattan/types';

const MAX_IMPOSTOR_INSTANCES = 14000;
const SIDEWALK_Y = 0.15;

const IMPOSTOR_VERTEX_SHADER = /* glsl */ `
  attribute vec3 aBaseColor;
  attribute float aStyleId;
  attribute vec2 aTierBounds;
  attribute float aHandoffFade;

  varying vec3 vWorldPos;
  varying vec3 vWorldNormal;
  varying vec3 vBaseColor;
  varying float vStyleId;
  varying vec2 vTierBounds;
  varying float vHandoffFade;
  varying float vFogDepth;

  void main() {
    vBaseColor = aBaseColor;
    vStyleId = aStyleId;
    vTierBounds = aTierBounds;
    vHandoffFade = aHandoffFade;

    mat4 instMat = modelMatrix * instanceMatrix;
    vec4 worldPosition = instMat * vec4(position, 1.0);
    vWorldPos = worldPosition.xyz;
    vWorldNormal = normalize(mat3(instMat) * normal);

    vec4 mvPosition = viewMatrix * worldPosition;
    vFogDepth = -mvPosition.z;
    gl_Position = projectionMatrix * mvPosition;
  }
`;

const IMPOSTOR_FRAGMENT_SHADER = /* glsl */ `
  uniform float uNightFactor;
  uniform float uCrownUplighting;
  uniform float uImpostorShaderDetail;
  uniform vec3 uSunDir;
  uniform vec3 uSunColor;
  uniform vec3 uHemiSkyColor;
  uniform vec3 uHemiGroundColor;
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
  varying float vHandoffFade;
  varying float vFogDepth;

  ${BAYER_4X4_GLSL}

  float hash21(vec2 p) {
    return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453);
  }

  void main() {
    // Complementary 4x4 Bayer cross-dissolve handoff (exact complement of detailed chunk aChunkFade).
    if (vHandoffFade < 0.999) {
      if (vHandoffFade <= 0.001 || vHandoffFade < (1.0 - bayer4x4(gl_FragCoord.xy))) {
        discard;
      }
    }

    vec3 N = normalize(vWorldNormal);
    vec3 V = normalize(cameraPosition - vWorldPos);
    bool isRoof = N.y > 0.5;

    // 1. Directional sun/moon + hemisphere sky/ground bounce for crisp X vs. Z corner contrast.
    float ndl = max(dot(N, normalize(uSunDir)), 0.0);
    vec3 hemi = mix(uHemiGroundColor, uHemiSkyColor, N.y * 0.5 + 0.5);
    vec3 light = hemi * mix(0.68, 0.58, uNightFactor) + uSunColor * ndl * mix(0.95, 0.34, uNightFactor);

    // Warm lower-canyon street bounce (y = 0..22m) matching foreground MeshStandardMaterial walls.
    float canyonBounce = exp(-max(0.0, vWorldPos.y) * 0.095) * uNightFactor;
    light += vec3(1.0, 0.84, 0.58) * (canyonBounce * 0.42);

    vec3 col;

    if (isRoof) {
      // Dark slate/tar flat roof (#1b212b) — never bright wall stone!
      vec3 roofBase = mix(vec3(0.14, 0.16, 0.19), vec3(0.025, 0.036, 0.052), uNightFactor);
      col = roofBase * (0.65 + 0.35 * light);
    } else if (uImpostorShaderDetail < 0.5) {
      col = vBaseColor * light;
    } else {
      // 2. Style-matched fwidth()-antialiased procedural facade synthesis
      float horiz = abs(N.x) > 0.5 ? vWorldPos.z : vWorldPos.x;
      vec2 bayUv = vec2(fract(horiz * 0.25), fract(max(0.0, vWorldPos.y - 5.15) / 3.5));
      vec2 fw = max(fwidth(bayUv), vec2(0.004));

      float fresnel = pow(1.0 - clamp(abs(dot(N, V)), 0.0, 1.0), 2.5);
      // Dark recessed unlit glass (#0d1622) + twilight sky Fresnel reflection (never wall grey!).
      vec3 glassDay = mix(vec3(0.055, 0.085, 0.125), vec3(0.12, 0.24, 0.36), fresnel);
      vec3 glassNight = vec3(0.014, 0.028, 0.048) + vec3(0.055, 0.145, 0.22) * fresnel;
      vec3 unlitGlass = mix(glassDay, glassNight, uNightFactor);

      // Deterministic floor-correlated lit window bands at night
      vec2 bCell = floor((vWorldPos.xz + 19.0) / 38.0);
      float floorIdx = floor(vWorldPos.y / 3.5);
      float floorHash = hash21(vec2(bCell.x * 13.0 + bCell.y * 7.0, floorIdx));
      float bayHash = hash21(vec2(floor(horiz * 0.25), floorIdx + bCell.x * 3.0));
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
        vec3 darkSpandrel = vec3(0.035, 0.042, 0.040) * (0.6 + 0.4 * light);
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
        vec3 steelFrame = mix(vec3(0.16, 0.20, 0.25), vec3(0.08, 0.12, 0.17), uNightFactor) * (0.7 + 0.5 * light);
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
 * Renders style-matched architectural shaders (dark tar roofs, dark recessed glass, Art Deco
 * spandrels, Beaux-Arts cornices, International curtain walls) with complementary Bayer
 * cross-dissolve handoff as detailed chunks fade in.
 */
export class HorizonImpostorManager {
  readonly mesh: THREE.InstancedMesh;
  readonly material: THREE.ShaderMaterial;
  private readonly geometry: THREE.BoxGeometry;
  private readonly config: CityConfig;
  private readonly baseColors = new Float32Array(MAX_IMPOSTOR_INSTANCES * 3);
  private readonly styleIds = new Float32Array(MAX_IMPOSTOR_INSTANCES);
  private readonly tierBounds = new Float32Array(MAX_IMPOSTOR_INSTANCES * 2);
  private readonly handoffFades = new Float32Array(MAX_IMPOSTOR_INSTANCES);
  private readonly colorAttr: THREE.InstancedBufferAttribute;
  private readonly styleAttr: THREE.InstancedBufferAttribute;
  private readonly boundsAttr: THREE.InstancedBufferAttribute;
  private readonly handoffAttr: THREE.InstancedBufferAttribute;
  private readonly instanceCellKeys: string[] = [];
  private readonly dummy = new THREE.Object3D();
  private readonly tmpColor = new THREE.Color();

  private lastCenterKey = '';
  private lastHorizonRadius = -1;
  private lastActiveCount = -1;

  constructor(config: CityConfig) {
    this.config = config;
    this.geometry = new THREE.BoxGeometry(1, 1, 1);

    this.colorAttr = new THREE.InstancedBufferAttribute(this.baseColors, 3);
    this.styleAttr = new THREE.InstancedBufferAttribute(this.styleIds, 1);
    this.boundsAttr = new THREE.InstancedBufferAttribute(this.tierBounds, 2);
    this.handoffAttr = new THREE.InstancedBufferAttribute(this.handoffFades, 1);
    this.geometry.setAttribute('aBaseColor', this.colorAttr);
    this.geometry.setAttribute('aStyleId', this.styleAttr);
    this.geometry.setAttribute('aTierBounds', this.boundsAttr);
    this.geometry.setAttribute('aHandoffFade', this.handoffAttr);

    this.material = new THREE.ShaderMaterial({
      uniforms: {
        uNightFactor: ANALYTIC_NIGHT_UNIFORMS.uNightFactor,
        uCrownUplighting: ANALYTIC_NIGHT_UNIFORMS.uCrownUplighting,
        uImpostorShaderDetail: { value: CITY_CONFIG.horizon.impostorShaderDetail ? 1.0 : 0.0 },
        uSunDir: { value: new THREE.Vector3(0.49, 0.53, 0.69) },
        uSunColor: { value: new THREE.Color(CITY_CONFIG.lighting.sunColor) },
        uHemiSkyColor: { value: new THREE.Color(CITY_CONFIG.lighting.hemiSkyColor) },
        uHemiGroundColor: { value: new THREE.Color(CITY_CONFIG.lighting.hemiGroundColor) },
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
   * Rebuilds impostor matrices ONLY when the camera enters a new chunk cell or horizonRadius changes.
   * Excludes any `(cx, cz)` fully mounted (`fade >= 1.0`), and assigns complementary `aHandoffFade = 1 - fade`
   * to chunks currently fading in.
   */
  update(
    worldX: number,
    worldZ: number,
    activeChunkKeys: ReadonlySet<string>,
    force = false,
    cellFades?: ReadonlyMap<string, number>,
  ): boolean {
    this.mesh.visible = CITY_CONFIG.horizon.horizonImpostorsEnabled;
    if (!this.mesh.visible) return false;

    const center = worldToCell(worldX, worldZ, this.config);
    const centerKey = `${center.cx},${center.cz}`;
    const horizonRadius = Math.max(400, Math.min(2600, CITY_CONFIG.horizon.horizonRadius));

    if (
      !force &&
      centerKey === this.lastCenterKey &&
      horizonRadius === this.lastHorizonRadius &&
      activeChunkKeys.size === this.lastActiveCount
    ) {
      return false;
    }

    this.lastCenterKey = centerKey;
    this.lastHorizonRadius = horizonRadius;
    this.lastActiveCount = activeChunkKeys.size;

    const cellSize = getCellSize(this.config);
    const maxCells = Math.ceil(horizonRadius / cellSize);
    const maxDistSq = horizonRadius * horizonRadius;
    const farSimplifySq = Math.pow(horizonRadius * 0.52, 2);
    const bayW = METRIC.bayWidth;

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
      handoff: number,
    ) => {
      if (idx >= MAX_IMPOSTOR_INSTANCES) return;
      this.dummy.position.set(x, bottomY + height * 0.5, z);
      this.dummy.rotation.set(0, 0, 0);
      this.dummy.scale.set(w, height, d);
      this.dummy.updateMatrix();
      this.mesh.setMatrixAt(idx, this.dummy.matrix);
      this.baseColors[idx * 3] = this.tmpColor.r;
      this.baseColors[idx * 3 + 1] = this.tmpColor.g;
      this.baseColors[idx * 3 + 2] = this.tmpColor.b;
      this.styleIds[idx] = styleId;
      this.tierBounds[idx * 2] = bottomY;
      this.tierBounds[idx * 2 + 1] = bottomY + height;
      this.handoffFades[idx] = handoff;
      this.instanceCellKeys.push(cellKeyStr);
      idx += 1;
    };

    for (let dx = -maxCells; dx <= maxCells; dx++) {
      for (let dz = -maxCells; dz <= maxCells; dz++) {
        if (idx >= MAX_IMPOSTOR_INSTANCES - 4) break;
        const cx = center.cx + dx;
        const cz = center.cz + dz;
        const key = `${cx},${cz}`;
        if (activeChunkKeys.has(key)) continue;

        const wx = cx * cellSize;
        const wz = cz * cellSize;
        const distSq = (wx - worldX) * (wx - worldX) + (wz - worldZ) * (wz - worldZ);
        if (distSq > maxDistSq) continue;

        const chunkFade = cellFades?.get(key) ?? 0.0;
        const handoff = Math.max(0, Math.min(1, 1.0 - chunkFade));
        if (handoff <= 0.001) continue;

        const cell = generateCell(cx, cz, this.config);
        const layout = computeTierLayout(cell.building);
        const palette = STYLE_PALETTES[cell.building.style];
        this.tmpColor.setHex(palette.wall);
        const sId = styleToId(cell.building.style);

        if (distSq > farSimplifySq) {
          pushBox(
            key,
            wx,
            SIDEWALK_Y,
            layout.totalHeight,
            wz,
            cell.building.widthBays * bayW,
            cell.building.depthBays * bayW,
            sId,
            handoff,
          );
        } else {
          const baseW = cell.building.widthBays * bayW;
          const baseD = cell.building.depthBays * bayW;
          const firstTier = layout.shaftTiers[0];
          const lowerH = layout.baseHeight + firstTier.height;
          pushBox(key, wx + firstTier.offsetX, SIDEWALK_Y, lowerH, wz + firstTier.offsetZ, baseW, baseD, sId, handoff);

          for (let t = 1; t < layout.shaftTiers.length; t++) {
            const tier = layout.shaftTiers[t];
            pushBox(
              key,
              wx + tier.offsetX,
              SIDEWALK_Y + tier.startY,
              tier.height,
              wz + tier.offsetZ,
              tier.widthBays * bayW,
              tier.depthBays * bayW,
              sId,
              handoff,
            );
          }
        }
      }
    }

    this.mesh.count = idx;
    this.mesh.instanceMatrix.needsUpdate = true;
    this.colorAttr.needsUpdate = true;
    this.styleAttr.needsUpdate = true;
    this.boundsAttr.needsUpdate = true;
    this.handoffAttr.needsUpdate = true;
    return true;
  }

  /** Updates complementary `aHandoffFade = 1.0 - chunkFade` for chunks currently cross-dissolving. */
  syncHandoffFades(cellFades: ReadonlyMap<string, number>): void {
    if (!this.mesh.visible || this.mesh.count === 0) return;
    let dirty = false;
    for (let i = 0; i < this.instanceCellKeys.length; i++) {
      const f = cellFades.get(this.instanceCellKeys[i]);
      const target = f === undefined ? 1.0 : Math.max(0, Math.min(1, 1.0 - f));
      if (Math.abs(this.handoffFades[i] - target) > 0.002) {
        this.handoffFades[i] = target;
        dirty = true;
      }
    }
    if (dirty) {
      this.handoffAttr.needsUpdate = true;
    }
  }

  /** Syncs sun direction, lighting colors, and shader detail toggle with zero rebuilds. */
  applyLiveConfig(): void {
    this.mesh.visible = CITY_CONFIG.horizon.horizonImpostorsEnabled;
    this.material.uniforms.uImpostorShaderDetail.value = CITY_CONFIG.horizon.impostorShaderDetail
      ? 1.0
      : 0.0;
    const az = THREE.MathUtils.degToRad(CITY_CONFIG.lighting.sunAzimuth);
    const el = THREE.MathUtils.degToRad(CITY_CONFIG.lighting.sunElevation);
    this.material.uniforms.uSunDir.value.set(
      Math.cos(el) * Math.sin(az),
      Math.sin(el),
      Math.cos(el) * Math.cos(az),
    );
    this.material.uniforms.uSunColor.value.set(CITY_CONFIG.lighting.sunColor);
    this.material.uniforms.uHemiSkyColor.value.set(CITY_CONFIG.lighting.hemiSkyColor);
    this.material.uniforms.uHemiGroundColor.value.set(CITY_CONFIG.lighting.hemiGroundColor);
  }

  dispose(): void {
    this.geometry.dispose();
    this.material.dispose();
    this.mesh.dispose();
  }
}
