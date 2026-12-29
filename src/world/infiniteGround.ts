import * as THREE from 'three';
import { CITY_CONFIG } from '../config/cityConfig';
import { ANALYTIC_NIGHT_UNIFORMS, SHARED_HEIGHT_FOG_GLSL } from '../lighting/analyticNightLighting';
import { type CityConfig, getCellSize } from './config';
import { ATMOSPHERE_FOG_GLSL, ATMOSPHERE_UNIFORMS, CITY_CLOUD_SHADOW_GLSL } from '../lighting/atmosphere';
import { HORIZON_SHADOW_GLSL, HORIZON_SHADOW_UNIFORMS } from '../lighting/horizonShadow';

const GROUND_SIZE = 5000;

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
  uniform vec3 uSunColor;
  uniform vec3 uHemiSkyColor;
  uniform vec3 uFogColor;
  uniform float uFogDensity;
  uniform float uHeightFogFalloff;
  uniform float uMaxMidFogOpacity;
  uniform float uHorizonRadius;
  uniform float uHeightFogEnabled;
  uniform float uSeamCalibration;

  varying vec3 vWorldPos;
  varying float vFogDepth;

  ${HORIZON_SHADOW_GLSL}
  ${ATMOSPHERE_FOG_GLSL}
  ${CITY_CLOUD_SHADOW_GLSL}
  ${SHARED_HEIGHT_FOG_GLSL}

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

    // Dark charcoal damp asphalt (#1d2126) & weathered grey concrete sidewalk (#6e737a).
    vec3 asphaltCol = vec3(0.028, 0.033, 0.042);
    vec3 sidewalkCol = vec3(0.18, 0.195, 0.215);
    vec3 albedo = mix(asphaltCol, sidewalkCol, isSidewalk);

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

    // Day/twilight lighting + continuous golden Manhattan avenue river glow at night.
    float macroShadow = sampleMacroShadow(vWorldPos, vec3(0.0, 1.0, 0.0));
    vec3 dayLight = uHemiSkyColor * 0.65 + uSunColor * (0.75 * macroShadow * cityCloudLight(vWorldPos));
    vec3 nightBase = uHemiSkyColor * 0.28 + vec3(0.05, 0.07, 0.10);
    vec3 lit = albedo * mix(dayLight, nightBase, uNightFactor);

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

    // Synchronized height-aware atmospheric haze + 220m outer horizon fade.
    float camDist = length(vWorldPos - cameraPosition);
    float outerFade = 1.0 - smoothstep(max(200.0, uHorizonRadius - 220.0), uHorizonRadius, camDist);
    float fogFactor = (1.0 - outerFade) * (1.0 - uSeamCalibration);
    if (uHeightFogEnabled > 0.5) {
      fogFactor = max(fogFactor, computeSharedHeightFogFactor(vWorldPos, vFogDepth,
        uFogDensity, uHeightFogFalloff, uMaxMidFogOpacity, uHorizonRadius));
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
  private readonly geometry: THREE.PlaneGeometry;
  private readonly cellSize: number;

  constructor(config: CityConfig) {
    this.cellSize = getCellSize(config);
    const sidewalkHalf = config.buildingSize * 0.5 + 2.5;

    this.geometry = new THREE.PlaneGeometry(GROUND_SIZE, GROUND_SIZE);
    this.geometry.rotateX(-Math.PI / 2);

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
        uSunColor: { value: new THREE.Color(CITY_CONFIG.lighting.sunColor) },
        uHemiSkyColor: { value: new THREE.Color(CITY_CONFIG.lighting.hemiSkyColor) },
        uFogColor: ANALYTIC_NIGHT_UNIFORMS.uFogColor,
        uFogDensity: ANALYTIC_NIGHT_UNIFORMS.uFogDensity,
        uHeightFogFalloff: ANALYTIC_NIGHT_UNIFORMS.uHeightFogFalloff,
        uMaxMidFogOpacity: ANALYTIC_NIGHT_UNIFORMS.uMaxMidFogOpacity,
        uHorizonRadius: ANALYTIC_NIGHT_UNIFORMS.uHorizonRadius,
        uHeightFogEnabled: ANALYTIC_NIGHT_UNIFORMS.uHeightFogEnabled,
        uSeamCalibration: ANALYTIC_NIGHT_UNIFORMS.uSeamCalibration,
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
  }

  /** Keeps the 5km plane centered on the camera's snapped chunk cell (zero precision drift). */
  update(worldX: number, worldZ: number): void {
    this.mesh.visible = CITY_CONFIG.horizon.infiniteGroundEnabled;
    const snapX = Math.round(worldX / this.cellSize) * this.cellSize;
    const snapZ = Math.round(worldZ / this.cellSize) * this.cellSize;
    this.mesh.position.set(snapX, -0.04, snapZ);
  }

  applyLiveConfig(): void {
    this.mesh.visible = CITY_CONFIG.horizon.infiniteGroundEnabled;
    this.material.uniforms.uSunColor.value.set(CITY_CONFIG.lighting.sunColor);
    this.material.uniforms.uHemiSkyColor.value.set(CITY_CONFIG.lighting.hemiSkyColor);
  }

  dispose(): void {
    this.geometry.dispose();
    this.material.dispose();
  }
}
