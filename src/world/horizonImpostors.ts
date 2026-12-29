import * as THREE from 'three';
import { CITY_CONFIG } from '../config/cityConfig';
import { ANALYTIC_NIGHT_UNIFORMS } from '../lighting/analyticNightLighting';
import { generateCell, worldToCell } from './cityLayout';
import { type CityConfig, getCellSize } from './config';
import { computeTierLayout } from './manhattan/ManhattanBuildingGenerator';
import { type ArchitecturalStyle, METRIC, STYLE_PALETTES } from './manhattan/types';

const MAX_IMPOSTOR_INSTANCES = 14000;
const SIDEWALK_Y = 0.15;

const IMPOSTOR_VERTEX_SHADER = /* glsl */ `
  attribute vec3 aBaseColor;
  attribute float aStyleId;

  varying vec3 vWorldPos;
  varying vec3 vWorldNormal;
  varying vec3 vBaseColor;
  varying float vStyleId;
  varying float vFogDepth;

  void main() {
    vBaseColor = aBaseColor;
    vStyleId = aStyleId;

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
  varying float vFogDepth;

  float hash21(vec2 p) {
    return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453);
  }

  void main() {
    vec3 N = normalize(vWorldNormal);
    bool isWall = abs(N.y) < 0.5;

    // 1. Directional sun/moon + hemisphere twilight fill
    float ndl = max(dot(N, normalize(uSunDir)), 0.0);
    vec3 hemi = mix(uHemiGroundColor, uHemiSkyColor, N.y * 0.5 + 0.5);
    vec3 light = hemi * mix(0.65, 0.55, uNightFactor) + uSunColor * ndl * mix(0.85, 0.28, uNightFactor);

    vec3 col = vBaseColor * light;

    if (isWall) {
      // 2. Ultra-cheap world-space procedural facade grid (bayWidth = 4.0m, floorHeight = 3.5m)
      float horiz = abs(N.x) > 0.5 ? vWorldPos.z : vWorldPos.x;
      vec2 bayUv = vec2(fract(horiz * 0.25), fract(vWorldPos.y / 3.5));

      float winMarginX = vStyleId > 1.5 ? 0.06 : 0.17;
      float winMinY = vStyleId > 1.5 ? 0.20 : 0.24;
      float winMaxY = vStyleId > 1.5 ? 0.94 : 0.88;
      float isWin = step(winMarginX, bayUv.x) * step(bayUv.x, 1.0 - winMarginX)
                  * step(winMinY, bayUv.y) * step(bayUv.y, winMaxY);

      // Dark recessed glass / vertical spandrel rhythm
      vec3 glassDay = mix(vec3(0.14, 0.19, 0.25), vec3(0.22, 0.36, 0.50), step(1.5, vStyleId));
      vec3 glassNight = vec3(0.035, 0.085, 0.135);
      vec3 unlitWin = mix(glassDay, glassNight, uNightFactor);

      // Deterministic floor-correlated lit window ribbons at night
      vec2 bCell = floor((vWorldPos.xz + 19.0) / 38.0);
      float floorIdx = floor(vWorldPos.y / 3.5);
      float floorHash = hash21(vec2(bCell.x * 13.0 + bCell.y * 7.0, floorIdx));
      float bayHash = hash21(vec2(floor(horiz * 0.25), floorIdx + bCell.x * 3.0));
      float isCommercial = step(1.5, vStyleId) + step(vStyleId, 0.5) * step(18.0, vWorldPos.y);
      float litMask = isCommercial > 0.5
        ? (floorHash < 0.26 ? step(0.22, bayHash) : step(0.92, bayHash))
        : step(0.72, bayHash);
      vec3 litColor = bayHash < 0.65 ? vec3(1.0, 0.78, 0.44) : vec3(0.82, 0.90, 1.0);
      vec3 winCol = mix(unlitWin, litColor * 0.88, litMask * uNightFactor);

      col = mix(col, winCol, isWin);

      // Architectural crown uplighting on tall horizon towers
      if (uNightFactor > 0.05 && uCrownUplighting > 0.01 && vWorldPos.y > 32.0) {
        float bHash = hash21(bCell);
        vec3 crownTint = bHash < 0.65 ? vec3(1.0, 0.824, 0.541) : vec3(0.910, 0.949, 1.0);
        float crownGrad = smoothstep(32.0, 68.0, vWorldPos.y);
        col += crownTint * (0.2 + 0.8 * vBaseColor) * (crownGrad * 0.22 * uCrownUplighting * uNightFactor);
      }
    } else {
      // Subtle roof darkening
      col *= 0.62;
    }

    // 3. Synchronized height-aware asymptotic atmospheric perspective + smooth 220m outer perimeter feather
    // so discrete (playerCx, playerCz) ring updates never pop distant background towers into view.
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
 * Reuses `generateCell` and `computeTierLayout` so distant silhouettes match full-detail chunks
 * with atomic zero-overlap handoff and zero per-frame CPU overhead.
 */
export class HorizonImpostorManager {
  readonly mesh: THREE.InstancedMesh;
  readonly material: THREE.ShaderMaterial;
  private readonly geometry: THREE.BoxGeometry;
  private readonly config: CityConfig;
  private readonly baseColors = new Float32Array(MAX_IMPOSTOR_INSTANCES * 3);
  private readonly styleIds = new Float32Array(MAX_IMPOSTOR_INSTANCES);
  private readonly colorAttr: THREE.InstancedBufferAttribute;
  private readonly styleAttr: THREE.InstancedBufferAttribute;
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
    this.geometry.setAttribute('aBaseColor', this.colorAttr);
    this.geometry.setAttribute('aStyleId', this.styleAttr);

    this.material = new THREE.ShaderMaterial({
      uniforms: {
        uNightFactor: ANALYTIC_NIGHT_UNIFORMS.uNightFactor,
        uCrownUplighting: ANALYTIC_NIGHT_UNIFORMS.uCrownUplighting,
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
    this.mesh.frustumCulled = false; // Spans the entire 2km horizon ring around camera
  }

  /**
   * Rebuilds impostor matrices ONLY when the camera enters a new chunk cell or horizonRadius changes.
   * Excludes any `(cx, cz)` currently mounted in `activeChunkKeys` for atomic handoff.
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

    // Instance 0: 2.5km far-horizon dark asphalt ground plane (y = -0.12m, 0 extra draw calls)
    // so distant avenues beyond chunkLoadRadius never reveal a sky gap between impostor towers.
    const groundSpan = horizonRadius * 2.2;
    this.dummy.position.set(worldX, -0.12, worldZ);
    this.dummy.rotation.set(0, 0, 0);
    this.dummy.scale.set(groundSpan, 0.1, groundSpan);
    this.dummy.updateMatrix();
    this.mesh.setMatrixAt(idx, this.dummy.matrix);
    this.baseColors[idx * 3] = 0.15;
    this.baseColors[idx * 3 + 1] = 0.16;
    this.baseColors[idx * 3 + 2] = 0.19;
    this.styleIds[idx] = 0.0;
    idx += 1;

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

        const cell = generateCell(cx, cz, this.config);
        const layout = computeTierLayout(cell.building);
        const palette = STYLE_PALETTES[cell.building.style];
        this.tmpColor.setHex(palette.wall);
        const sId = styleToId(cell.building.style);

        if (distSq > farSimplifySq) {
          // Far outer ring (>52% horizonRadius): 1 clean box per building to stay < 70k extra tris.
          const w = cell.building.widthBays * bayW;
          const d = cell.building.depthBays * bayW;
          const h = layout.totalHeight;
          this.dummy.position.set(wx, SIDEWALK_Y + h * 0.5, wz);
          this.dummy.rotation.set(0, 0, 0);
          this.dummy.scale.set(w, h, d);
          this.dummy.updateMatrix();
          this.mesh.setMatrixAt(idx, this.dummy.matrix);
          this.baseColors[idx * 3] = this.tmpColor.r;
          this.baseColors[idx * 3 + 1] = this.tmpColor.g;
          this.baseColors[idx * 3 + 2] = this.tmpColor.b;
          this.styleIds[idx] = sId;
          idx += 1;
        } else {
          // Mid ring (chunkLoadRadius -> 52% horizonRadius): exact multi-tier setback silhouettes.
          const baseW = cell.building.widthBays * bayW;
          const baseD = cell.building.depthBays * bayW;
          const firstTier = layout.shaftTiers[0];
          const lowerH = layout.baseHeight + firstTier.height;

          this.dummy.position.set(wx + firstTier.offsetX, SIDEWALK_Y + lowerH * 0.5, wz + firstTier.offsetZ);
          this.dummy.rotation.set(0, 0, 0);
          this.dummy.scale.set(baseW, lowerH, baseD);
          this.dummy.updateMatrix();
          this.mesh.setMatrixAt(idx, this.dummy.matrix);
          this.baseColors[idx * 3] = this.tmpColor.r;
          this.baseColors[idx * 3 + 1] = this.tmpColor.g;
          this.baseColors[idx * 3 + 2] = this.tmpColor.b;
          this.styleIds[idx] = sId;
          idx += 1;

          for (let t = 1; t < layout.shaftTiers.length && idx < MAX_IMPOSTOR_INSTANCES; t++) {
            const tier = layout.shaftTiers[t];
            const tw = tier.widthBays * bayW;
            const td = tier.depthBays * bayW;
            this.dummy.position.set(
              wx + tier.offsetX,
              SIDEWALK_Y + tier.startY + tier.height * 0.5,
              wz + tier.offsetZ,
            );
            this.dummy.scale.set(tw, tier.height, td);
            this.dummy.updateMatrix();
            this.mesh.setMatrixAt(idx, this.dummy.matrix);
            this.baseColors[idx * 3] = this.tmpColor.r;
            this.baseColors[idx * 3 + 1] = this.tmpColor.g;
            this.baseColors[idx * 3 + 2] = this.tmpColor.b;
            this.styleIds[idx] = sId;
            idx += 1;
          }
        }
      }
    }

    this.mesh.count = idx;
    this.mesh.instanceMatrix.needsUpdate = true;
    this.colorAttr.needsUpdate = true;
    this.styleAttr.needsUpdate = true;
    return true;
  }

  /** Syncs sun direction & lighting colors with zero rebuilds. */
  applyLiveConfig(): void {
    this.mesh.visible = CITY_CONFIG.horizon.horizonImpostorsEnabled;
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
