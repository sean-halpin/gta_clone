import * as THREE from 'three';
import { CITY_CONFIG } from '../config/cityConfig';
import { ANALYTIC_NIGHT_UNIFORMS, SHARED_HEIGHT_FOG_GLSL } from '../lighting/analyticNightLighting';
import { type CityConfig, getCellSize } from './config';
import { ATMOSPHERE_FOG_GLSL, ATMOSPHERE_UNIFORMS, CITY_CLOUD_SHADOW_GLSL } from '../lighting/atmosphere';
import { GAMEPLAY_CAMERA_UNIFORMS } from '../camera/gameplayCameraUniforms';
import { HORIZON_SHADOW_GLSL, HORIZON_SHADOW_UNIFORMS } from '../lighting/horizonShadow';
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

  void main() {
    float halfPitch = uBlockPitch * 0.5;
    vec2 cell = floor((vWorldPos.xz + halfPitch) / uBlockPitch);
    vec2 local = vWorldPos.xz - cell * uBlockPitch;
    vec2 absL = abs(local);
    vec2 fw = max(fwidth(vWorldPos.xz), vec2(0.02));

    // Sidewalk block pad (absL.x < 14.5 && absL.y < 14.5) vs. roadbed corridor.
    float inPadX = 1.0 - smoothstep(uSidewalkHalf - fw.x, uSidewalkHalf + fw.x, absL.x);
    float inPadZ = 1.0 - smoothstep(uSidewalkHalf - fw.y, uSidewalkHalf + fw.y, absL.y);
    float isSidewalk = inPadX * inPadZ;

    // Linear-space weathered charcoal-slate asphalt (#44484d) matching LOD0 streetscape.ts roadMaterial.
    vec3 asphaltCol = vec3(0.058, 0.064, 0.074) * uAsphaltAlbedoScale;
    vec3 sidewalkCol = vec3(0.205, 0.218, 0.236) * uSidewalkAlbedoScale;
    float isPark = gIsPark(cell);
    float lawnHalf = uSidewalkHalf - 2.6;
    float inLawn = (1.0 - smoothstep(lawnHalf - fw.x, lawnHalf + fw.x, absL.x))
                 * (1.0 - smoothstep(lawnHalf - fw.y, lawnHalf + fw.y, absL.y))
                 * isPark;
    // Paved cross-paths inside park blocks matching LOD0 park plaza quadrants.
    float pathX = 1.0 - smoothstep(1.35 - fw.x, 1.35 + fw.x, absL.x);
    float pathZ = 1.0 - smoothstep(1.35 - fw.y, 1.35 + fw.y, absL.y);
    float isPath = max(pathX, pathZ);
    float lawnQuad = inLawn * (1.0 - isPath);
    // Subtle dappled canopy-shadow AO on park lawns so distant parks read with organic depth.
    float dappled = 0.72 + 0.28 * sin(vWorldPos.x * 0.42 + vWorldPos.z * 0.37) * cos(vWorldPos.x * 0.29 - vWorldPos.z * 0.47);
    vec3 parkLawn = mix(vec3(0.085, 0.165, 0.068), vec3(0.125, 0.215, 0.088), 0.5 + 0.5 * sin(vWorldPos.x * 0.22 + vWorldPos.z * 0.19)) * dappled;
    vec3 parkPath = vec3(0.215, 0.220, 0.228) * uSidewalkAlbedoScale;
    vec3 padCol = mix(sidewalkCol, parkPath, inLawn * isPath);
    padCol = mix(padCol, parkLawn, lawnQuad);
    vec3 albedo = mix(asphaltCol, padCol, isSidewalk);

    // Subtle world-space road tire-wear & grime breakup matching analyticNightLighting.ts.
    float roadAve = abs(absL.x - halfPitch);
    float roadSt = abs(absL.y - halfPitch);
    float t1 = (roadAve - 3.0) / 1.4;
    float t2 = (roadSt - 3.0) / 1.4;
    float grime = 1.0 + clamp((exp(-(t1 * t1)) + exp(-(t2 * t2))) * 0.09 - smoothstep(4.8, 7.0, min(roadAve, roadSt)) * 0.08, -0.14, 0.14);
    albedo = mix(albedo * grime, albedo, isSidewalk);

    // fwidth()-antialiased double-yellow centerlines (stop cleanly before crosswalks/intersections).
    float distCenterX = abs(absL.x - halfPitch);
    float distCenterZ = abs(absL.y - halfPitch);
    float stopLimit = uSidewalkHalf - 4.2;
    float lineX = (1.0 - smoothstep(0.16 - fw.x, 0.16 + fw.x, distCenterX))
                * (1.0 - smoothstep(stopLimit - fw.y, stopLimit + fw.y, absL.y));
    float lineZ = (1.0 - smoothstep(0.16 - fw.y, 0.16 + fw.y, distCenterZ))
                * (1.0 - smoothstep(stopLimit - fw.x, stopLimit + fw.x, absL.x));
    float yellowMask = max(lineX, lineZ) * (1.0 - isSidewalk);

    // fwidth()-antialiased intersection zebra crosswalks.
    float stripeWaveX = smoothstep(0.35, 0.65, fract(vWorldPos.x));
    float stripeWaveZ = smoothstep(0.35, 0.65, fract(vWorldPos.z));
    float crossBandX = smoothstep(uSidewalkHalf - 3.3, uSidewalkHalf - 2.9, absL.y)
                     * (1.0 - smoothstep(uSidewalkHalf - 0.3, uSidewalkHalf + 0.1, absL.y))
                     * smoothstep(uSidewalkHalf, uSidewalkHalf + 0.5, absL.x)
                     * stripeWaveX;
    float crossBandZ = smoothstep(uSidewalkHalf - 3.3, uSidewalkHalf - 2.9, absL.x)
                     * (1.0 - smoothstep(uSidewalkHalf - 0.3, uSidewalkHalf + 0.1, absL.x))
                     * smoothstep(uSidewalkHalf, uSidewalkHalf + 0.5, absL.y)
                     * stripeWaveZ;
    float whiteMask = max(crossBandX, crossBandZ) * (1.0 - isSidewalk);

    albedo = mix(albedo, vec3(0.55, 0.36, 0.04), yellowMask * 0.85);
    albedo = mix(albedo, vec3(0.45, 0.48, 0.52), whiteMask * 0.72);

    // Day/twilight lighting + cool PMREM sky sheen parity with LOD0 roadMaterial.
    float macroShadow = sampleMacroShadow(vWorldPos, vec3(0.0, 1.0, 0.0));
    vec3 dayLight = uDayHemiLight + uDaySunLight * (macroShadow * cityCloudLight(vWorldPos));
    vec3 lit = albedo * mix(dayLight, uNightBaseLight, uNightFactor);
    if (isSidewalk < 0.5) {
      // Cool blue-slate sky Fresnel sheen matching LOD0 roadMaterial envMapIntensity = 0.85.
      float skySheen = mix(0.032, 0.008, uNightFactor);
      lit += uSkyTint * skySheen;
    }
    if (uCanyonBounceIntensity > 0.001) {
      lit += albedo * uCanyonBounceColor * (uCanyonBounceIntensity * 0.42);
    }
    if (uAmbientShadowFloor > 0.001) {
      lit = max(lit, albedo * uAmbientShadowFloor);
    }

    if (uNightFactor > 0.01) {
      float dAve = absL.x - halfPitch;
      float dSt = absL.y - halfPitch;
      float roadRibbon = exp(-dAve * dAve * 0.025) + exp(-dSt * dSt * 0.025);
      float intBoost = exp(-(dAve * dAve + dSt * dSt) * 0.012) * 0.85;
      float glow = (roadRibbon * 0.55 + intBoost) * uStreetLightIntensity * (0.45 + 0.55 * uAvenueGlowIntensity);
      vec3 goldenStreet = vec3(1.0, 0.82, 0.55);
      // Add subtle warm golden avenue river sheen on roads & crosswalks.
      lit += goldenStreet * (albedo * 1.4 + vec3(0.045, 0.036, 0.022)) * glow * uNightFactor;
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
