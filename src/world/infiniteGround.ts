import * as THREE from 'three';
import { CITY_CONFIG } from '../config/cityConfig';
import { ANALYTIC_NIGHT_UNIFORMS, SHARED_HEIGHT_FOG_GLSL } from '../lighting/analyticNightLighting';
import { type CityConfig, getCellSize } from './config';
import { ATMOSPHERE_FOG_GLSL, ATMOSPHERE_UNIFORMS, CITY_CLOUD_SHADOW_GLSL } from '../lighting/atmosphere';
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
  uniform float uWorldSeed;

  varying vec3 vWorldPos;
  varying float vFogDepth;

  ${HORIZON_SHADOW_GLSL}
  ${ATMOSPHERE_FOG_GLSL}
  ${CITY_CLOUD_SHADOW_GLSL}
  ${SHARED_HEIGHT_FOG_GLSL}

  float gHash(vec2 p, float ch) {
    float h = sin(dot(p + vec2(ch * 13.7, uWorldSeed * 0.013), vec2(127.1, 311.7))) * 43758.5453;
    return fract(h);
  }
  float gIsPark(vec2 cell) {
    if (uParkDensity <= 0.001 || (abs(cell.x) <= 1.0 && abs(cell.y) <= 1.0)) return 0.0;
    return step(gHash(cell, 97.0), uParkDensity);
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

    // Dark charcoal damp asphalt (#1d2126), weathered grey concrete sidewalk (#6e737a), & park lawn pads.
    vec3 asphaltCol = vec3(0.028, 0.033, 0.042);
    vec3 sidewalkCol = vec3(0.18, 0.195, 0.215);
    float inLawn = (1.0 - smoothstep(uSidewalkHalf - 2.6 - fw.x, uSidewalkHalf - 2.6 + fw.x, absL.x))
                 * (1.0 - smoothstep(uSidewalkHalf - 2.6 - fw.y, uSidewalkHalf - 2.6 + fw.y, absL.y))
                 * gIsPark(cell);
    vec3 parkLawn = mix(vec3(0.09, 0.16, 0.07), vec3(0.12, 0.20, 0.085), 0.5 + 0.5 * sin(vWorldPos.x * 0.22 + vWorldPos.z * 0.19));
    vec3 padCol = mix(sidewalkCol, parkLawn, inLawn);
    vec3 albedo = mix(asphaltCol, padCol, isSidewalk);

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

    // Day/twilight lighting + canyon bounce/shadow floor + continuous golden Manhattan avenue glow at night.
    float macroShadow = sampleMacroShadow(vWorldPos, vec3(0.0, 1.0, 0.0));
    vec3 dayLight = uDayHemiLight + uDaySunLight * (macroShadow * cityCloudLight(vWorldPos));
    vec3 lit = albedo * mix(dayLight, uNightBaseLight, uNightFactor);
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
        uWorldSeed: { value: config.seed },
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
    this.material.uniforms.uDayHemiLight.value.set(
      groundLightScratch.r * 0.72 * hemiIntensity,
      groundLightScratch.g * 0.72 * hemiIntensity,
      groundLightScratch.b * 0.72 * hemiIntensity,
    );
    this.material.uniforms.uNightBaseLight.value.set(
      groundLightScratch.r * 0.28 * hemiIntensity + 0.05,
      groundLightScratch.g * 0.28 * hemiIntensity + 0.07,
      groundLightScratch.b * 0.28 * hemiIntensity + 0.10,
    );
    groundLightScratch.set(l.sunColor);
    this.material.uniforms.uDaySunLight.value.set(
      groundLightScratch.r * 0.34 * sunIntensity,
      groundLightScratch.g * 0.34 * sunIntensity,
      groundLightScratch.b * 0.34 * sunIntensity,
    );
    this.material.uniforms.uParkDensity.value = CITY_CONFIG.zoning.enabled ? CITY_CONFIG.zoning.parkDensity : 0;
  }

  dispose(): void {
    this.geometry.dispose();
    this.material.dispose();
  }
}
