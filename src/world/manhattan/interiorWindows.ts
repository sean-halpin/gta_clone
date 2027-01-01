import * as THREE from 'three';
import { CITY_CONFIG } from '../../config/cityConfig';
import { ATMOSPHERE_FOG_GLSL, ATMOSPHERE_UNIFORMS } from '../../lighting/atmosphere';
import { GAMEPLAY_CAMERA_UNIFORMS } from '../../camera/gameplayCameraUniforms';
import { ANALYTIC_NIGHT_UNIFORMS, CHUNK_VISIBILITY_UNIFORMS, SHARED_HEIGHT_FOG_GLSL } from '../../lighting/analyticNightLighting';
import { FACADE_LIGHT_UNIFORMS, ROOM_EMISSION_GLSL, ROOM_OCCUPANCY_GLSL, WINDOW_BLUEPRINT } from '../../lighting/facadeLighting';
import { WINDOW_PANE_LIGHTING_GLSL } from '../../lighting/windowPaneLighting';
import { HORIZON_SHADOW_GLSL, HORIZON_SHADOW_UNIFORMS } from '../../lighting/horizonShadow';
import { CHUNK_FADE_GLSL, spatialHash } from '../../utils/spatialHash';
import { CHUNK_SLOT_VEC4_COUNT } from '../chunkLifecycle';
import { registerAnisotropyTexture } from '../textureQuality';
import { type ArchitecturalStyle, createSeededRandom } from './types';

interface InteriorStyleVisuals {
  wall: string;
  ceiling: string;
  floor: string;
  accent: string;
  furniture: string;
  ambientColor: number;
  blindColor: number;
  roomDepth: number;
  fresnelStrength: number;
  skyColor: number;
}

const INTERIOR_VISUALS: Record<ArchitecturalStyle, InteriorStyleVisuals> = {
  'art-deco': {
    wall: '#c7b89c',
    ceiling: '#e2d8c5',
    floor: '#5d4430',
    accent: '#9a7a42',
    furniture: '#47362b',
    ambientColor: 0x3b3d42,
    blindColor: 0xcabfa8,
    roomDepth: 1.5,
    fresnelStrength: 0.42,
    skyColor: 0x87ceeb,
  },
  'beaux-arts': {
    wall: '#d8cfc0',
    ceiling: '#ece5d8',
    floor: '#6b4f35',
    accent: '#8c7d65',
    furniture: '#533c2c',
    ambientColor: 0x3c3e45,
    blindColor: 0xe6decb,
    roomDepth: 1.4,
    fresnelStrength: 0.36,
    skyColor: 0x87ceeb,
  },
  international: {
    wall: '#cfd6dc',
    ceiling: '#eef2f5',
    floor: '#58626b',
    accent: '#7d8a96',
    furniture: '#3d4750',
    ambientColor: 0x304556,
    blindColor: 0xbac4cd,
    roomDepth: 1.75,
    fresnelStrength: 0.56,
    skyColor: 0x87ceeb,
  },
};

export function getInteriorStyleVisuals(style: ArchitecturalStyle): Readonly<InteriorStyleVisuals> {
  return INTERIOR_VISUALS[style];
}

const VERTEX_SHADER = /* glsl */ `
  attribute float aChunkSlot;
  attribute float aBlindHeight;
  attribute float aLightState;
  attribute float aChunkFade;
  attribute float aWindowSeed;
  attribute vec4 aRoomKey; // low 24 seed bits, floor, oriented bay, high seed bits
  uniform float uStyleId;
  uniform vec4 uChunkSlotVisible[${CHUNK_SLOT_VEC4_COUNT}];
  uniform vec4 uChunkSlotFrustumVisible[${CHUNK_SLOT_VEC4_COUNT}];
  ${ROOM_OCCUPANCY_GLSL}

  varying vec2 vUv;
  varying vec3 vViewDirTangent;
  varying vec3 vWorldRight;
  varying vec3 vWorldUp;
  varying vec3 vWorldNormal;
  varying vec3 vWorldPos;
  varying float vWindowFogDepth;
  flat varying float vBlindHeight;
  flat varying float vLightState;
  varying float vChunkFade;
  flat varying float vWindowSeed;
  varying float vPaneSeed;

  #include <fog_pars_vertex>

  void main() {
    int slot = int(aChunkSlot + 0.5);
    if (slot > 0 && slot < ${CHUNK_SLOT_VEC4_COUNT * 4}) {
      int vecIndex = slot / 4;
      int component = slot - vecIndex * 4;
      vec4 lifecycle = uChunkSlotVisible[vecIndex];
      float lifecycleVisible = component == 0 ? lifecycle.x : (component == 1 ? lifecycle.y : (component == 2 ? lifecycle.z : lifecycle.w));
      vec4 frustum = uChunkSlotFrustumVisible[vecIndex];
      float frustumVisible = component == 0 ? frustum.x : (component == 1 ? frustum.y : (component == 2 ? frustum.z : frustum.w));
      if (lifecycleVisible < 0.5 || frustumVisible < 0.5) {
        gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
        return;
      }
    }
    vUv = uv;
    bool sharedRoom = aRoomKey.x >= 0.0;
    vBlindHeight = sharedRoom ? (uStyleId < 2.5 ? facadeBlindHeight(aRoomKey) : 0.0) : aBlindHeight;
    vLightState = sharedRoom ? facadeRoomLit(aRoomKey, uStyleId) : aLightState;
    vChunkFade = aChunkFade;
    vWindowSeed = sharedRoom ? facadeRoomHash(aRoomKey, 127u) : aWindowSeed;

    mat4 instMat = modelMatrix * instanceMatrix;
    vec4 worldPosition = instMat * vec4(position, 1.0);
    vWorldPos = worldPosition.xyz;
    vPaneSeed = fract(sin(dot(instMat[3].xyz, vec3(12.9898, 78.233, 37.719))) * 43758.5453);

    // Extract instance tangent basis so 3-layer parallax raycasting aligns at any rotation.
    vec3 worldRight = normalize(instMat[0].xyz);
    vec3 worldUp = normalize(instMat[1].xyz);
    vec3 worldNormal = normalize(instMat[2].xyz);
    vWorldRight = worldRight;
    vWorldUp = worldUp;
    vWorldNormal = worldNormal;

    vec3 rayWorld = worldPosition.xyz - cameraPosition;
    vViewDirTangent = vec3(
      dot(rayWorld, worldRight),
      dot(rayWorld, worldUp),
      dot(rayWorld, worldNormal)
    );

    vec4 mvPosition = viewMatrix * worldPosition;
    gl_Position = projectionMatrix * mvPosition;
    vWindowFogDepth = -mvPosition.z;
    #include <fog_vertex>
  }
`;

const FRAGMENT_SHADER = /* glsl */ `
  uniform sampler2D uAtlas;
  uniform float uRoomDepth;
  uniform vec3 uAmbientColor;
  uniform vec3 uBlindColor;
  uniform vec3 uSkyColor;
  uniform float uFresnelStrength;
  uniform float uGlassWarping;
  uniform float uPaneWarpStrength;
  uniform float uNightFactor;
  uniform float uUnlitBrightness;
  uniform float uDitherFadeEnabled;
  uniform float uShaderWindowTrim;
  uniform float uStyleId;
  uniform vec3 uTrimColor;
  uniform vec3 uJambColor;
  uniform vec2 uWindowSize;
  uniform float uWindowRecessDepth;
  uniform float uMullionBevelStrength;
  uniform float uBlindParallaxOffset;
  uniform float uMullionShadowStrength;
  uniform vec3 uAnFogColor;
  uniform float uAnFogStart;
  uniform float uAnFogDensity;
  uniform float uAnHeightFogFalloff;
  uniform float uAnMaxMidFogOpacity;
  uniform float uAnHorizonRadius;
  uniform float uAnOuterHorizonFadeStart;
  uniform float uAnOuterHorizonFadeEnd;
  uniform float uAnHeightFogEnabled;

  varying vec2 vUv;
  varying vec3 vViewDirTangent;
  varying vec3 vWorldRight;
  varying vec3 vWorldUp;
  varying vec3 vWorldNormal;
  varying vec3 vWorldPos;
  varying float vWindowFogDepth;
  flat varying float vBlindHeight;
  flat varying float vLightState;
  varying float vChunkFade;
  flat varying float vWindowSeed;
  varying float vPaneSeed;

  #include <fog_pars_fragment>
  ${CHUNK_FADE_GLSL}
  ${ATMOSPHERE_FOG_GLSL}
  ${SHARED_HEIGHT_FOG_GLSL}
  ${ROOM_EMISSION_GLSL}
  ${WINDOW_PANE_LIGHTING_GLSL}
  ${HORIZON_SHADOW_GLSL}

  void main() {
    if (uDitherFadeEnabled > 0.5 && discardChunkFragment(vChunkFade, vWorldPos)) {
      discard;
    }

    vec3 rd = normalize(vViewDirTangent);
    vec3 wRight = normalize(vWorldRight);
    vec3 wUp = normalize(vWorldUp);
    vec3 wNorm = normalize(vWorldNormal);
    vec3 sunDir = normalize(vec3(0.45, 0.68, 0.55));
    vec3 V = normalize(cameraPosition - vWorldPos);
    vec2 fw = max(fwidth(vUv), vec2(0.001));

    // =========================================================================
    // LAYER 0: Virtual Exterior Reveal / Jamb Thickness (z = 0 -> -recessDepth)
    // =========================================================================
    float use3Layer = step(0.5, uShaderWindowTrim) * step(uStyleId, 2.5);
    float recessMeters = uWindowRecessDepth * (uStyleId > 1.5 ? 0.44 : 1.0) * use3Layer;
    vec2 uvSlope = (rd.xy / max(-rd.z, 0.22)) / max(uWindowSize, vec2(0.5));
    vec2 glassUv = vUv + uvSlope * recessMeters;

    if (use3Layer > 0.5 && (glassUv.x < 0.0 || glassUv.x > 1.0 || glassUv.y < 0.0 || glassUv.y > 1.0)) {
      // Ray struck one of the 4 recessed exterior reveal walls (sill, soffit, or side jambs).
      float tx = rd.x < -1e-4 ? (-vUv.x / uvSlope.x) : (rd.x > 1e-4 ? ((1.0 - vUv.x) / uvSlope.x) : 1e5);
      float ty = rd.y < -1e-4 ? (-vUv.y / uvSlope.y) : (rd.y > 1e-4 ? ((1.0 - vUv.y) / uvSlope.y) : 1e5);
      float hitDepth = min(tx, ty);
      float depthFrac = clamp(hitDepth / max(recessMeters, 0.01), 0.0, 1.0);

      vec3 revealN;
      if (tx < ty) {
        revealN = rd.x < 0.0 ? wRight : -wRight;
      } else {
        revealN = rd.y < 0.0 ? wUp : -wUp;
      }

      float revealNdl = 0.38 + 0.62 * max(dot(revealN, sunDir), 0.0);
      float cornerAO = mix(0.95, 0.40, depthFrac);
      vec3 dayReveal = uJambColor * revealNdl * cornerAO;
      vec3 nightReveal = uJambColor * (0.14 + 0.14 * max(revealN.y, 0.0)) * cornerAO;
      vec3 revealCol = mix(dayReveal, nightReveal, uNightFactor);
      if (uAnHeightFogEnabled > 0.5) {
        float fogFactor = computeSharedHeightFogFactor(vWorldPos, vWindowFogDepth, uAnFogStart, uAnFogDensity,
          uAnHeightFogFalloff, uAnMaxMidFogOpacity, uAnOuterHorizonFadeStart, uAnOuterHorizonFadeEnd);
        if (fogFactor > 0.001) {
          revealCol = mix(revealCol, atmosphericFogColor(vWorldPos, uAnFogColor), fogFactor);
        }
      }
      gl_FragColor = vec4(revealCol, 1.0);
      #include <tonemapping_fragment>
      #include <colorspace_fragment>
      return;
    }

    vec2 clampedGlassUv = clamp(glassUv, 0.001, 0.999);

    // Single-sheet half-wave pillow bowing + tiny deterministic per-pane glazing tilt (~1–2°).
    float paneSign = vPaneSeed * 2.0 - 1.0;
    float bowAmp = min(uGlassWarping, 0.015) * paneSign;
    vec2 pillowGrad = vec2(
      cos(clampedGlassUv.x * 3.14159265) * sin(clampedGlassUv.y * 3.14159265),
      sin(clampedGlassUv.x * 3.14159265) * cos(clampedGlassUv.y * 3.14159265)
    );
    vec2 paneTilt = (vec2(fract(vWindowSeed * 17.31), fract(vWindowSeed * 31.73)) * 2.0 - 1.0) * uPaneWarpStrength;
    vec3 N = normalize(wNorm + wRight * (pillowGrad.x * bowAmp + paneTilt.x) + wUp * (pillowGrad.y * bowAmp + paneTilt.y));

    vec3 envReflection;
    float fresnel;
    float glassSpecGlint;
    sharedWindowPaneReflection(N, V, vWorldPos, uSkyColor, uNightFactor, uFresnelStrength, vPaneSeed,
      sunDir, envReflection, fresnel, glassSpecGlint);
    float reflectMix = mix(0.09, 0.14, uNightFactor) + fresnel * uFresnelStrength;

    vec2 blindUv = vUv + uvSlope * (recessMeters + uBlindParallaxOffset * use3Layer);
    vec3 behindGlassColor = sharedWindowPaneRoom(clampedGlassUv, blindUv, rd, wNorm, wUp, sunDir,
      uRoomDepth, uAmbientColor, uBlindColor, vBlindHeight, vLightState, vWindowSeed, uStyleId,
      uNightFactor, uUnlitBrightness, envReflection, uAtlas);

    // Directional drop-shadow cast by outer reveal & mullions onto the recessed blinds/room.
    if (use3Layer > 0.5) {
      float topCast = 1.0 - smoothstep(0.0, 0.13, 1.0 - clampedGlassUv.y);
      float sideCast = 1.0 - smoothstep(0.0, 0.075, clampedGlassUv.x);
      vec2 shadowUv = clamp(clampedGlassUv + vec2(-0.028, 0.036), 0.0, 1.0);
      float mullionCast = sharedWindowMullionLayer(shadowUv, fw * 1.8, uStyleId).x * 0.8;
      float totalShadow = clamp(max(max(topCast, sideCast * 0.75), mullionCast), 0.0, 1.0);
      behindGlassColor *= (1.0 - totalShadow * uMullionShadowStrength);
    }

    // Composite exterior glass Fresnel reflection + specular glint ON TOP of BOTH blinds & rooms.
    vec3 surfaceColor = mix(behindGlassColor, envReflection, reflectMix) + vec3(glassSpecGlint);
    surfaceColor *= (1.0 - analyticalStreetCanyonAO(vWorldPos));
    surfaceColor += analyticalNightAvenueUplight(vWorldPos, surfaceColor, uNightFactor);

    // =========================================================================
    // LAYER 1: 3D Beveled PBR-Shaded Mullions at Glass Plane (z = -recessDepth)
    // =========================================================================
    if (use3Layer > 0.5) {
      vec3 mul = sharedWindowMullionLayer(clampedGlassUv, fw, uStyleId);
      if (mul.x > 0.005) {
        vec3 bevelN = normalize(
          wNorm + wRight * (mul.y * uMullionBevelStrength * 0.85) + wUp * (mul.z * uMullionBevelStrength * 0.85)
        );
        float mNdl = 0.35 + 0.65 * max(dot(bevelN, sunDir), 0.0);
        float mSpec = pow(max(dot(bevelN, normalize(sunDir + V)), 0.0), 28.0) * (uStyleId > 1.5 ? 0.55 : 0.25);
        vec3 dayMul = uTrimColor * mNdl + vec3(mSpec) + envReflection * (uStyleId > 1.5 ? 0.22 : 0.08);
        vec3 nightMul = uTrimColor * (0.20 + 0.18 * mNdl) + envReflection * (uStyleId > 1.5 ? 0.32 : 0.12) + vec3(mSpec * 0.3);
        vec3 mulColor = mix(dayMul, nightMul, uNightFactor);
        surfaceColor = mix(surfaceColor, mulColor, mul.x);
      }
    }

    if (uAnHeightFogEnabled > 0.5) {
      float fogFactor = computeSharedHeightFogFactor(vWorldPos, vWindowFogDepth, uAnFogStart, uAnFogDensity,
        uAnHeightFogFalloff, uAnMaxMidFogOpacity, uAnOuterHorizonFadeStart, uAnOuterHorizonFadeEnd);
      if (fogFactor > 0.001) {
        surfaceColor = mix(surfaceColor, atmosphericFogColor(vWorldPos, uAnFogColor), fogFactor);
      }
    }
    gl_FragColor = vec4(surfaceColor, 1.0);
    // Keep #include <fog_fragment> referenced for test parity when height fog is disabled.
    if (uAnHeightFogEnabled <= 0.5) {
      #include <fog_fragment>
    }
    #include <tonemapping_fragment>
    #include <colorspace_fragment>
  }
`;

function hexToRgbBytes(hex: string): [number, number, number] {
  const value = parseInt(hex.replace('#', ''), 16);
  return [(value >> 16) & 255, (value >> 8) & 255, value & 255];
}

/**
 * Fallback procedural DataTexture room atlas for headless Node/test environments
 * where DOM canvas is unavailable.
 */
function createFallbackAtlasTexture(visuals: InteriorStyleVisuals): THREE.DataTexture {
  const size = 64;
  const data = new Uint8Array(size * size * 4);
  const wall = hexToRgbBytes(visuals.wall);
  const ceiling = hexToRgbBytes(visuals.ceiling);
  const floor = hexToRgbBytes(visuals.floor);
  const furniture = hexToRgbBytes(visuals.furniture);

  for (let y = 0; y < size; y++) {
    const v = y / (size - 1);
    for (let x = 0; x < size; x++) {
      const u = x / (size - 1);
      let rgb = wall;
      if (v > 0.75) rgb = ceiling;
      else if (v < 0.25) rgb = floor;
      else if (u > 0.35 && u < 0.65 && v < 0.45) rgb = furniture;

      const idx = (y * size + x) * 4;
      data[idx] = rgb[0];
      data[idx + 1] = rgb[1];
      data[idx + 2] = rgb[2];
      data[idx + 3] = 255;
    }
  }

  const texture = new THREE.DataTexture(data, size, size, THREE.RGBAFormat);
  texture.needsUpdate = true;
  return registerAnisotropyTexture(texture, 'hero');
}

/**
 * Procedurally generates one reusable 2D CanvasTexture room atlas per architectural style
 * containing ceiling, floor, side walls, and back-wall architectural/furniture details.
 */
export function createStyleInteriorTexture(style: ArchitecturalStyle): THREE.Texture {
  const visuals = INTERIOR_VISUALS[style];
  if (typeof document === 'undefined') {
    return createFallbackAtlasTexture(visuals);
  }

  const size = 256;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    return createFallbackAtlasTexture(visuals);
  }

  // Base wall fill
  ctx.fillStyle = visuals.wall;
  ctx.fillRect(0, 0, size, size);

  // Ceiling (top trapezoid)
  ctx.fillStyle = visuals.ceiling;
  ctx.beginPath();
  ctx.moveTo(0, 0);
  ctx.lineTo(size, 0);
  ctx.lineTo(size * 0.75, size * 0.25);
  ctx.lineTo(size * 0.25, size * 0.25);
  ctx.closePath();
  ctx.fill();

  // Floor (bottom trapezoid)
  ctx.fillStyle = visuals.floor;
  ctx.beginPath();
  ctx.moveTo(0, size);
  ctx.lineTo(size, size);
  ctx.lineTo(size * 0.75, size * 0.75);
  ctx.lineTo(size * 0.25, size * 0.75);
  ctx.closePath();
  ctx.fill();

  // Subtle side-wall perspective shading
  ctx.fillStyle = 'rgba(0, 0, 0, 0.12)';
  ctx.beginPath();
  ctx.moveTo(0, 0);
  ctx.lineTo(size * 0.25, size * 0.25);
  ctx.lineTo(size * 0.25, size * 0.75);
  ctx.lineTo(0, size);
  ctx.closePath();
  ctx.fill();

  ctx.beginPath();
  ctx.moveTo(size, 0);
  ctx.lineTo(size * 0.75, size * 0.25);
  ctx.lineTo(size * 0.75, size * 0.75);
  ctx.lineTo(size, size);
  ctx.closePath();
  ctx.fill();

  // Back wall frame (center square)
  ctx.strokeStyle = visuals.accent;
  ctx.lineWidth = 3;
  ctx.strokeRect(size * 0.25, size * 0.25, size * 0.5, size * 0.5);

  if (style === 'international') {
    // Office ceiling fluorescent troffer panels
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(size * 0.36, size * 0.08, size * 0.11, size * 0.09);
    ctx.fillRect(size * 0.53, size * 0.08, size * 0.11, size * 0.09);
    // Modular desk silhouette & monitors on back wall
    ctx.fillStyle = visuals.furniture;
    ctx.fillRect(size * 0.28, size * 0.62, size * 0.44, size * 0.12);
    ctx.fillStyle = '#6f8ea6';
    ctx.fillRect(size * 0.35, size * 0.54, size * 0.09, size * 0.07);
    ctx.fillRect(size * 0.55, size * 0.54, size * 0.09, size * 0.07);
  } else if (style === 'art-deco') {
    // Warm overhead pendant light glow on ceiling
    ctx.fillStyle = '#fff1c9';
    ctx.beginPath();
    ctx.arc(size * 0.5, size * 0.13, size * 0.05, 0, Math.PI * 2);
    ctx.fill();
    // Geometric framed artwork & low credenza
    ctx.fillStyle = visuals.accent;
    ctx.fillRect(size * 0.41, size * 0.35, size * 0.18, size * 0.18);
    ctx.fillStyle = '#33404a';
    ctx.fillRect(size * 0.43, size * 0.37, size * 0.14, size * 0.14);
    ctx.fillStyle = visuals.furniture;
    ctx.fillRect(size * 0.32, size * 0.63, size * 0.36, size * 0.11);
  } else {
    // Beaux-Arts warm chandelier halo, wainscoting, and bookshelf/doorway
    ctx.fillStyle = '#ffedc2';
    ctx.beginPath();
    ctx.arc(size * 0.5, size * 0.14, size * 0.045, 0, Math.PI * 2);
    ctx.fill();
    ctx.fillStyle = visuals.accent;
    ctx.fillRect(size * 0.25, size * 0.59, size * 0.5, size * 0.025);
    ctx.fillStyle = visuals.furniture;
    ctx.fillRect(size * 0.3, size * 0.34, size * 0.14, size * 0.4); // Bookcase
    ctx.fillStyle = '#7c5338';
    ctx.fillRect(size * 0.56, size * 0.38, size * 0.13, size * 0.36); // Panel door
  }

  const texture = new THREE.CanvasTexture(canvas);
  texture.wrapS = THREE.ClampToEdgeWrapping;
  texture.wrapT = THREE.ClampToEdgeWrapping;
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.needsUpdate = true;
  return registerAnisotropyTexture(texture, 'hero');
}

/**
 * Custom GLSL ShaderMaterial factory for parallax interior-mapped windows
 * with mandatory Three.js scene fog parity.
 */
export function createInteriorWindowMaterial(
  style: ArchitecturalStyle,
  atlasTexture?: THREE.Texture,
): THREE.ShaderMaterial {
  const visuals = INTERIOR_VISUALS[style];
  const texture = atlasTexture ?? createStyleInteriorTexture(style);

  const uniforms = THREE.UniformsUtils.merge([
    THREE.UniformsLib.fog,
    {
      uAtlas: { value: texture },
      uRoomDepth: { value: visuals.roomDepth },
      uAmbientColor: { value: new THREE.Color(visuals.ambientColor) },
      uBlindColor: { value: new THREE.Color(visuals.blindColor) },
      uSkyColor: { value: new THREE.Color(visuals.skyColor) },
      uFresnelStrength: { value: visuals.fresnelStrength },
      uGlassWarping: { value: CITY_CONFIG.ultraRealism.glassWarping },
      uPaneWarpStrength: { value: CITY_CONFIG.interiors.paneWarpStrength },
      uNightFactor: { value: 0.0 },
      uUnlitBrightness: { value: CITY_CONFIG.interiors.unlitWindowBrightness },
      uDitherFadeEnabled: { value: CITY_CONFIG.streaming.ditherFadeEnabled ? 1.0 : 0.0 },
      uShaderWindowTrim: { value: CITY_CONFIG.streaming.shaderWindowTrim ? 1.0 : 0.0 },
      uStyleId: { value: style === 'international' ? 2.0 : style === 'beaux-arts' ? 1.0 : 0.0 },
      uTrimColor: {
        value: new THREE.Color(
          style === 'international' ? 0x7a8490 : style === 'beaux-arts' ? 0x2a313b : 0x524534,
        ),
      },
      uJambColor: {
        value: new THREE.Color(
          style === 'international' ? 0x4e5966 : style === 'beaux-arts' ? 0xc8c0b2 : 0xb5aa96,
        ),
      },
      uWindowSize: { value: new THREE.Vector2(WINDOW_BLUEPRINT[style].width, WINDOW_BLUEPRINT[style].height) },
      uWindowRecessDepth: { value: CITY_CONFIG.interiors.windowRecessDepth },
      uMullionBevelStrength: { value: CITY_CONFIG.interiors.mullionBevelStrength },
      uBlindParallaxOffset: { value: CITY_CONFIG.interiors.blindParallaxOffset },
      uMullionShadowStrength: { value: CITY_CONFIG.interiors.mullionShadowStrength },
    },
  ]);

  // UniformsUtils.merge clones uniform values; restore direct texture & shared fog uniform references.
  uniforms.uAtlas.value = texture;
  uniforms.uChunkSlotVisible = CHUNK_VISIBILITY_UNIFORMS.uChunkSlotVisible;
  uniforms.uChunkSlotFrustumVisible = CHUNK_VISIBILITY_UNIFORMS.uChunkSlotFrustumVisible;
  uniforms.uAnFogColor = ANALYTIC_NIGHT_UNIFORMS.uFogColor;
  Object.assign(uniforms, FACADE_LIGHT_UNIFORMS);
  uniforms.uSkyView = ATMOSPHERE_UNIFORMS.uSkyView;
  uniforms.uDirectionalFog = ATMOSPHERE_UNIFORMS.uDirectionalFog;
  uniforms.uSkySunDirection = ATMOSPHERE_UNIFORMS.uSkySunDirection;
  uniforms.uMieFogStrength = ATMOSPHERE_UNIFORMS.uMieFogStrength;
  uniforms.uGameplayCameraPos = GAMEPLAY_CAMERA_UNIFORMS.uGameplayCameraPos;
  Object.assign(uniforms, HORIZON_SHADOW_UNIFORMS);
  uniforms.uAnFogStart = ANALYTIC_NIGHT_UNIFORMS.uFogStart;
  uniforms.uAnFogDensity = ANALYTIC_NIGHT_UNIFORMS.uFogDensity;
  uniforms.uAnHeightFogFalloff = ANALYTIC_NIGHT_UNIFORMS.uHeightFogFalloff;
  uniforms.uAnMaxMidFogOpacity = ANALYTIC_NIGHT_UNIFORMS.uMaxMidFogOpacity;
  uniforms.uAnHorizonRadius = ANALYTIC_NIGHT_UNIFORMS.uHorizonRadius;
  uniforms.uAnOuterHorizonFadeStart = ANALYTIC_NIGHT_UNIFORMS.uOuterHorizonFadeStart;
  uniforms.uAnOuterHorizonFadeEnd = ANALYTIC_NIGHT_UNIFORMS.uOuterHorizonFadeEnd;
  uniforms.uAnHeightFogEnabled = ANALYTIC_NIGHT_UNIFORMS.uHeightFogEnabled;

  return new THREE.ShaderMaterial({
    fog: true,
    vertexShader: VERTEX_SHADER,
    fragmentShader: FRAGMENT_SHADER,
    uniforms,
  });
}

export interface SharedWindowStyleAssets {
  geometry: THREE.PlaneGeometry;
  material: THREE.ShaderMaterial;
  atlasTexture: THREE.Texture;
}

/**
 * Batches interior-mapped windows of one architectural style within a spatial chunk
 * into a single frustum-culled THREE.InstancedMesh, reusing shared style assets
 * (geometry, ShaderMaterial, and atlas texture) across all chunks.
 */
export class StyleWindowBatch {
  readonly style: ArchitecturalStyle;
  readonly material: THREE.ShaderMaterial;
  readonly atlasTexture: THREE.Texture;
  private readonly geometry: THREE.PlaneGeometry;
  private readonly ownsSharedAssets: boolean;
  private readonly dummy = new THREE.Object3D();

  private matrices: THREE.Matrix4[] = [];
  private blindHeights: number[] = [];
  private lightStates: number[] = [];
  private windowSeeds: number[] = [];
  private roomKeys: number[] = [];

  constructor(style: ArchitecturalStyle, sharedAssets?: SharedWindowStyleAssets) {
    this.style = style;
    if (sharedAssets) {
      this.atlasTexture = sharedAssets.atlasTexture;
      this.material = sharedAssets.material;
      this.geometry = sharedAssets.geometry;
      this.ownsSharedAssets = false;
    } else {
      this.atlasTexture = createStyleInteriorTexture(style);
      this.material = createInteriorWindowMaterial(style, this.atlasTexture);
      this.geometry = new THREE.PlaneGeometry(WINDOW_BLUEPRINT[style].width, WINDOW_BLUEPRINT[style].height);
      this.ownsSharedAssets = true;
    }
  }

  /**
   * Registers one window quad recessed slightly behind the exterior masonry frame.
   * Uses stateless world-coordinate spatial hashing (when enabled) so window states
   * stay 100% deterministic regardless of chunk load order or camera distance.
   */
  addWindow(
    position: THREE.Vector3,
    rotationY: number,
    rng: () => number,
    worldHashPos?: THREE.Vector3,
    buildingSeed = -1,
    floorIndex = 0,
    bayIndex = 0,
  ): void {
    this.dummy.position.copy(position);
    this.dummy.rotation.set(0, rotationY, 0);
    this.dummy.scale.set(1, 1, 1);
    this.dummy.updateMatrix();
    this.matrices.push(this.dummy.matrix.clone());

    if (buildingSeed >= 0) {
      this.roomKeys.push(buildingSeed & 0x00ffffff, floorIndex, bayIndex, buildingSeed >>> 24);
      this.blindHeights.push(0);
      this.lightStates.push(0);
      this.windowSeeds.push(0);
      return;
    }

    const useSpatial = CITY_CONFIG.streaming.deterministicWindowHash;
    const hp = worldHashPos ?? position;

    // Realistic distribution driven by CITY_CONFIG.interiors.blindClosedRatio.
    const closedRatio = Math.max(0, Math.min(1, CITY_CONFIG.interiors.blindClosedRatio));
    const blindRoll = useSpatial ? spatialHash(hp.x, hp.y, hp.z, 1) : rng();
    const partialRoll = useSpatial ? spatialHash(hp.x, hp.y, hp.z, 3) : rng();
    const blindHeight =
      blindRoll < closedRatio
        ? 1.0
        : blindRoll < closedRatio + (1 - closedRatio) * 0.45
          ? 0.2 + partialRoll * 0.45
          : 0.0;
    this.blindHeights.push(blindHeight);

    const litProbability = Math.max(0, Math.min(1, CITY_CONFIG.interiors.litRatioUpper));
    const lightState = useSpatial
      ? computeWindowLightState(hp.x, hp.y, hp.z, litProbability, this.style)
      : rng() < litProbability
        ? 1.0
        : 0.0;
    this.lightStates.push(lightState);

    const winSeed = useSpatial ? spatialHash(hp.x, hp.y, hp.z, 3) : rng();
    this.windowSeeds.push(winSeed);
    this.roomKeys.push(-1, 0, 0, 0);
  }

  getCount(): number {
    return this.matrices.length;
  }

  clear(): void {
    this.matrices = [];
    this.blindHeights = [];
    this.lightStates = [];
    this.windowSeeds = [];
    this.roomKeys = [];
  }

  /**
   * Builds one chunk-local InstancedMesh with per-window InstancedBufferAttributes:
   * - aBlindHeight (float, 0.0 to 1.0)
   * - aLightState (float, 0.0 or 1.0)
   * Shares the base vertex attributes with the style's reusable PlaneGeometry.
   */
  finalize(): THREE.InstancedMesh | null {
    const count = this.matrices.length;
    if (count === 0) {
      return null;
    }

    const meshGeometry = new THREE.BufferGeometry();
    meshGeometry.setIndex(this.geometry.getIndex());
    meshGeometry.setAttribute('position', this.geometry.getAttribute('position'));
    meshGeometry.setAttribute('normal', this.geometry.getAttribute('normal'));
    meshGeometry.setAttribute('uv', this.geometry.getAttribute('uv'));

    const blindAttr = new THREE.InstancedBufferAttribute(new Float32Array(this.blindHeights), 1);
    const lightAttr = new THREE.InstancedBufferAttribute(new Float32Array(this.lightStates), 1);
    const fadeArr = new Float32Array(count);
    fadeArr.fill(1.0);
    const fadeAttr = new THREE.InstancedBufferAttribute(fadeArr, 1);
    const seedAttr = new THREE.InstancedBufferAttribute(new Float32Array(this.windowSeeds), 1);
    blindAttr.needsUpdate = true;
    lightAttr.needsUpdate = true;
    fadeAttr.needsUpdate = true;
    seedAttr.needsUpdate = true;
    meshGeometry.setAttribute('aBlindHeight', blindAttr);
    meshGeometry.setAttribute('aLightState', lightAttr);
    meshGeometry.setAttribute('aChunkFade', fadeAttr);
    meshGeometry.setAttribute('aWindowSeed', seedAttr);
    meshGeometry.setAttribute('aRoomKey', new THREE.InstancedBufferAttribute(new Float32Array(this.roomKeys), 4));

    const mesh = new THREE.InstancedMesh(meshGeometry, this.material, count);
    mesh.name = `interior-windows-${this.style}`;
    mesh.castShadow = false;
    mesh.receiveShadow = true;
    for (let i = 0; i < count; i++) {
      mesh.setMatrixAt(i, this.matrices[i]);
    }
    mesh.instanceMatrix.needsUpdate = true;
    mesh.computeBoundingSphere();
    mesh.frustumCulled = true;
    return mesh;
  }

  dispose(): void {
    if (this.ownsSharedAssets) {
      this.geometry.dispose();
      this.material.dispose();
      this.atlasTexture.dispose();
    }
    this.clear();
  }
}

export function createSharedWindowStyleAssets(style: ArchitecturalStyle): SharedWindowStyleAssets {
  const atlasTexture = createStyleInteriorTexture(style);
  const material = createInteriorWindowMaterial(style, atlasTexture);
  const geometry = new THREE.PlaneGeometry(WINDOW_BLUEPRINT[style].width, WINDOW_BLUEPRINT[style].height);
  return { geometry, material, atlasTexture };
}

export function disposeSharedWindowStyleAssets(assets: SharedWindowStyleAssets): void {
  assets.geometry.dispose();
  assets.material.dispose();
  assets.atlasTexture.dispose();
}

export function getWindowPlaneOffset(style: ArchitecturalStyle): number {
  return style === 'international' ? 0.085 : 0.125;
}

export function getWindowCenterY(style: ArchitecturalStyle): number {
  return WINDOW_BLUEPRINT[style].centerY;
}

export function createWindowRng(seed: number): () => number {
  return createSeededRandom(seed);
}

/**
 * Computes deterministic per-window light state (`0.0` or `1.0`).
 * On commercial `international` and tall `art-deco` towers (when `officeFloorBanding` is enabled),
 * correlates adjacent windows horizontally by `floorY` so ~25% of floors form authentic lit
 * open-plan office ribbons (75–90% lit across the floor) instead of random checkerboard noise.
 */
export function computeWindowLightState(
  worldX: number,
  worldY: number,
  worldZ: number,
  litRatio: number,
  styleOrMeshName: string,
): number {
  const ratio = Math.max(0, Math.min(1, litRatio));
  const winHash = spatialHash(worldX, worldY, worldZ, 2);
  const isCommercial =
    styleOrMeshName.includes('international') ||
    (styleOrMeshName.includes('art-deco') && worldY > 18.0);

  if (CITY_CONFIG.interiors.officeFloorBanding && isCommercial && ratio > 0.02 && ratio < 0.85) {
    const cellX = Math.floor((worldX + 19.0) / 38.0) * 38.0;
    const cellZ = Math.floor((worldZ + 19.0) / 38.0) * 38.0;
    const floorY = Math.round(worldY / 3.5) * 3.5;
    const floorHash = spatialHash(cellX, floorY, cellZ, 10);
    // ~25% active office floors when litRatio = 0.28 -> 82% lit across the floor; dark floors -> 7% scattered.
    const activeFloorProb = Math.min(0.65, ratio * 0.92);
    if (floorHash < activeFloorProb) {
      return winHash < 0.82 ? 1.0 : 0.0;
    }
    return winHash < 0.07 ? 1.0 : 0.0;
  }

  return winHash < ratio ? 1.0 : 0.0;
}

/**
 * Generates a shared 4x1 horizontal procedural ground-floor retail storefront interior atlas:
 *   Tile 0: Cool 6000K fluorescent bodega / pharmacy
 *   Tile 1: Warm 2700K diner / cafe
 *   Tile 2: Dim steel-blue bank / office lobby
 *   Tile 3: Darkened closed storefront with subtle rolled security-gate ribbing
 */
export function createStorefrontInteriorTexture(): THREE.Texture {
  if (typeof document === 'undefined') {
    return createFallbackAtlasTexture({
      wall: '#8c694a',
      ceiling: '#c9a679',
      floor: '#423326',
      accent: '#b88c52',
      furniture: '#332419',
      ambientColor: 0x3b3d42,
      blindColor: 0x000000,
      roomDepth: 1.8,
      fresnelStrength: 0.35,
      skyColor: 0x87ceeb,
    });
  }

  const tile = 512;
  const canvas = document.createElement('canvas');
  canvas.width = tile * 4;
  canvas.height = tile;
  const ctx = canvas.getContext('2d');
  if (ctx) {
    const drawRoomShell = (
      ox: number,
      wall: string,
      ceiling: string,
      floor: string,
    ) => {
      ctx.fillStyle = wall;
      ctx.fillRect(ox, 0, tile, tile);
      // Warm/cool ambient depth vignette inside the room box
      const grad = ctx.createRadialGradient(
        ox + tile * 0.5, tile * 0.42, tile * 0.08,
        ox + tile * 0.5, tile * 0.5, tile * 0.65,
      );
      grad.addColorStop(0.0, 'rgba(255,255,255,0.12)');
      grad.addColorStop(1.0, 'rgba(0,0,0,0.32)');
      ctx.fillStyle = ceiling;
      ctx.beginPath();
      ctx.moveTo(ox, 0);
      ctx.lineTo(ox + tile, 0);
      ctx.lineTo(ox + tile * 0.75, tile * 0.25);
      ctx.lineTo(ox + tile * 0.25, tile * 0.25);
      ctx.closePath();
      ctx.fill();
      ctx.fillStyle = floor;
      ctx.beginPath();
      ctx.moveTo(ox, tile);
      ctx.lineTo(ox + tile, tile);
      ctx.lineTo(ox + tile * 0.75, tile * 0.75);
      ctx.lineTo(ox + tile * 0.25, tile * 0.75);
      ctx.closePath();
      ctx.fill();
      ctx.fillStyle = 'rgba(0,0,0,0.22)';
      ctx.beginPath();
      ctx.moveTo(ox, 0);
      ctx.lineTo(ox + tile * 0.25, tile * 0.25);
      ctx.lineTo(ox + tile * 0.25, tile * 0.75);
      ctx.lineTo(ox, tile);
      ctx.closePath();
      ctx.fill();
      ctx.beginPath();
      ctx.moveTo(ox + tile, 0);
      ctx.lineTo(ox + tile * 0.75, tile * 0.25);
      ctx.lineTo(ox + tile * 0.75, tile * 0.75);
      ctx.lineTo(ox + tile, tile);
      ctx.closePath();
      ctx.fill();
      ctx.fillStyle = grad;
      ctx.fillRect(ox, 0, tile, tile);
    };

    // Tile 0: Cool 6000K fluorescent bodega / pharmacy
    drawRoomShell(0, '#c8d6df', '#eef7ff', '#6a747c');
    ctx.fillStyle = '#f2fbff';
    ctx.fillRect(tile * 0.27, tile * 0.08, tile * 0.46, tile * 0.055);
    ctx.fillRect(tile * 0.30, tile * 0.16, tile * 0.40, tile * 0.035);
    // Subtle glowing pharmacy green cross on back wall
    ctx.fillStyle = '#24995d';
    ctx.fillRect(tile * 0.47, tile * 0.27, tile * 0.06, tile * 0.02);
    ctx.fillRect(tile * 0.49, tile * 0.255, tile * 0.02, tile * 0.05);
    // Detailed product aisles
    for (let row = 0; row < 4; row++) {
      const ry = tile * (0.37 + row * 0.082);
      ctx.fillStyle = '#8b99a6';
      ctx.fillRect(tile * 0.26, ry, tile * 0.48, 5);
      for (let col = 0; col < 10; col++) {
        ctx.fillStyle = ['#4f90c4', '#d85548', '#e6ebe9', '#d4a644', '#509e74'][(col + row * 2) % 5];
        const ph = 14 + ((col * 7 + row * 3) % 10);
        ctx.fillRect(tile * (0.275 + col * 0.044), ry - ph, 14, ph);
      }
    }
    ctx.fillStyle = '#dce4ea';
    ctx.fillRect(tile * 0.25, tile * 0.69, tile * 0.5, tile * 0.09);
    ctx.fillStyle = '#7c8b99';
    ctx.fillRect(tile * 0.25, tile * 0.685, tile * 0.5, 4);

    // Tile 1: Warm 2700K diner / cafe (chalkboard menu + espresso counter + glowing pendants)
    const ox1 = tile;
    drawRoomShell(ox1, '#7c5c3e', '#bfa074', '#33271e');
    for (const px of [0.35, 0.5, 0.65]) {
      ctx.fillStyle = '#2e2218';
      ctx.fillRect(ox1 + tile * px - 2, 0, 4, tile * 0.145);
      const pg = ctx.createRadialGradient(ox1 + tile * px, tile * 0.16, 4, ox1 + tile * px, tile * 0.16, 46);
      pg.addColorStop(0.0, 'rgba(255, 224, 150, 0.92)');
      pg.addColorStop(0.35, 'rgba(255, 194, 102, 0.35)');
      pg.addColorStop(1.0, 'rgba(255, 194, 102, 0.0)');
      ctx.fillStyle = pg;
      ctx.beginPath();
      ctx.arc(ox1 + tile * px, tile * 0.16, 46, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle = '#fff0c8';
      ctx.beginPath();
      ctx.arc(ox1 + tile * px, tile * 0.16, 10, 0, Math.PI * 2);
      ctx.fill();
    }
    // Dark cafe menu board with crisp chalk lines
    ctx.fillStyle = '#232629';
    ctx.fillRect(ox1 + tile * 0.31, tile * 0.29, tile * 0.38, tile * 0.17);
    ctx.strokeStyle = '#9c7848';
    ctx.lineWidth = 4;
    ctx.strokeRect(ox1 + tile * 0.31, tile * 0.29, tile * 0.38, tile * 0.17);
    ctx.fillStyle = '#e8dfd0';
    for (let l = 0; l < 4; l++) {
      ctx.fillRect(ox1 + tile * 0.34, tile * (0.325 + l * 0.032), tile * (l % 2 === 0 ? 0.24 : 0.18), 4);
    }
    // Warm timber backbar + coffee machine + bottles
    ctx.fillStyle = '#473220';
    ctx.fillRect(ox1 + tile * 0.27, tile * 0.49, tile * 0.46, tile * 0.17);
    ctx.fillStyle = '#b4b8bc';
    ctx.fillRect(ox1 + tile * 0.32, tile * 0.54, tile * 0.11, tile * 0.09); // espresso machine
    ctx.fillStyle = '#d4a66a';
    for (let b = 0; b < 6; b++) {
      ctx.fillStyle = b % 2 === 0 ? '#c4965a' : '#8e3d35';
      ctx.fillRect(ox1 + tile * (0.48 + b * 0.036), tile * 0.52, 10, 26);
    }
    // Countertop + 3 stools
    ctx.fillStyle = '#2a1d14';
    ctx.fillRect(ox1 + tile * 0.25, tile * 0.65, tile * 0.5, tile * 0.12);
    ctx.fillStyle = '#d2b285';
    ctx.fillRect(ox1 + tile * 0.25, tile * 0.642, tile * 0.5, 6);
    for (const sx of [0.34, 0.5, 0.66]) {
      ctx.fillStyle = '#1f1914';
      ctx.fillRect(ox1 + tile * sx - 16, tile * 0.72, 32, 8);
      ctx.fillRect(ox1 + tile * sx - 4, tile * 0.728, 8, 28);
    }

    // Tile 2: Dim steel-blue bank / office lobby
    const ox2 = tile * 2;
    drawRoomShell(ox2, '#495868', '#68798a', '#2c343d');
    ctx.fillStyle = '#9bb6cf';
    ctx.fillRect(ox2 + tile * 0.33, tile * 0.085, tile * 0.34, tile * 0.045);
    // Vertical architectural lobby columns & brushed elevator doors
    ctx.fillStyle = '#323d48';
    ctx.fillRect(ox2 + tile * 0.28, tile * 0.25, tile * 0.06, tile * 0.50);
    ctx.fillRect(ox2 + tile * 0.66, tile * 0.25, tile * 0.06, tile * 0.50);
    ctx.fillStyle = '#6c7c8c';
    ctx.fillRect(ox2 + tile * 0.42, tile * 0.31, tile * 0.16, tile * 0.38);
    ctx.fillStyle = '#28313a';
    ctx.fillRect(ox2 + tile * 0.498, tile * 0.31, 4, tile * 0.38);
    ctx.fillStyle = '#b4c8dc';
    ctx.fillRect(ox2 + tile * 0.46, tile * 0.275, tile * 0.08, tile * 0.02);
    // Reception desk
    ctx.fillStyle = '#404f5e';
    ctx.fillRect(ox2 + tile * 0.36, tile * 0.60, tile * 0.28, tile * 0.14);

    // Tile 3: Darkened closed storefront with detailed rolled steel security gate
    const ox3 = tile * 3;
    drawRoomShell(ox3, '#2d3136', '#353a40', '#23262a');
    for (let y = 0; y < tile; y += 12) {
      ctx.fillStyle = y % 24 === 0 ? '#3d424a' : '#2c3036';
      ctx.fillRect(ox3, y, tile, 8);
      ctx.fillStyle = '#181a1e';
      ctx.fillRect(ox3, y + 8, tile, 4);
    }
    // Side steel tracks & bottom lock plate
    ctx.fillStyle = '#202428';
    ctx.fillRect(ox3 + 10, 0, 14, tile);
    ctx.fillRect(ox3 + tile - 24, 0, 14, tile);
    ctx.fillStyle = '#4a5058';
    ctx.fillRect(ox3 + tile * 0.46, tile * 0.72, tile * 0.08, tile * 0.06);
  }

  const texture = new THREE.CanvasTexture(canvas);
  texture.wrapS = THREE.ClampToEdgeWrapping;
  texture.wrapT = THREE.ClampToEdgeWrapping;
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.needsUpdate = true;
  return registerAnisotropyTexture(texture, 'hero');
}

/**
 * Fog-synced parallax ShaderMaterial for ground-floor retail storefronts.
 */
export function createStorefrontWindowMaterial(atlasTexture: THREE.Texture): THREE.ShaderMaterial {
  const uniforms = THREE.UniformsUtils.merge([
    THREE.UniformsLib.fog,
    {
      uAtlas: { value: atlasTexture },
      uRoomDepth: { value: 1.75 },
      uAmbientColor: { value: new THREE.Color(0x4a433a) },
      uBlindColor: { value: new THREE.Color(0x000000) },
      uSkyColor: { value: new THREE.Color(0x87ceeb) },
      uFresnelStrength: { value: 0.3 },
      uGlassWarping: { value: CITY_CONFIG.ultraRealism.glassWarping },
      uPaneWarpStrength: { value: CITY_CONFIG.interiors.paneWarpStrength },
      uNightFactor: { value: 0.0 },
      uUnlitBrightness: { value: CITY_CONFIG.interiors.unlitWindowBrightness },
      uDitherFadeEnabled: { value: CITY_CONFIG.streaming.ditherFadeEnabled ? 1.0 : 0.0 },
      uShaderWindowTrim: { value: 0.0 },
      uStyleId: { value: 3.0 },
      uTrimColor: { value: new THREE.Color(0x4a433a) },
      uJambColor: { value: new THREE.Color(0x4a433a) },
      uWindowSize: { value: new THREE.Vector2(WINDOW_BLUEPRINT.storefront.width, WINDOW_BLUEPRINT.storefront.height) },
      uWindowRecessDepth: { value: 0.0 },
      uMullionBevelStrength: { value: 0.0 },
      uBlindParallaxOffset: { value: 0.0 },
      uMullionShadowStrength: { value: 0.0 },
    },
  ]);
  uniforms.uAtlas.value = atlasTexture;
  uniforms.uChunkSlotVisible = CHUNK_VISIBILITY_UNIFORMS.uChunkSlotVisible;
  uniforms.uChunkSlotFrustumVisible = CHUNK_VISIBILITY_UNIFORMS.uChunkSlotFrustumVisible;
  uniforms.uAnFogColor = ANALYTIC_NIGHT_UNIFORMS.uFogColor;
  Object.assign(uniforms, FACADE_LIGHT_UNIFORMS);
  uniforms.uSkyView = ATMOSPHERE_UNIFORMS.uSkyView;
  uniforms.uDirectionalFog = ATMOSPHERE_UNIFORMS.uDirectionalFog;
  uniforms.uSkySunDirection = ATMOSPHERE_UNIFORMS.uSkySunDirection;
  uniforms.uMieFogStrength = ATMOSPHERE_UNIFORMS.uMieFogStrength;
  uniforms.uGameplayCameraPos = GAMEPLAY_CAMERA_UNIFORMS.uGameplayCameraPos;
  Object.assign(uniforms, HORIZON_SHADOW_UNIFORMS);
  uniforms.uAnFogStart = ANALYTIC_NIGHT_UNIFORMS.uFogStart;
  uniforms.uAnFogDensity = ANALYTIC_NIGHT_UNIFORMS.uFogDensity;
  uniforms.uAnHeightFogFalloff = ANALYTIC_NIGHT_UNIFORMS.uHeightFogFalloff;
  uniforms.uAnMaxMidFogOpacity = ANALYTIC_NIGHT_UNIFORMS.uMaxMidFogOpacity;
  uniforms.uAnHorizonRadius = ANALYTIC_NIGHT_UNIFORMS.uHorizonRadius;
  uniforms.uAnOuterHorizonFadeStart = ANALYTIC_NIGHT_UNIFORMS.uOuterHorizonFadeStart;
  uniforms.uAnOuterHorizonFadeEnd = ANALYTIC_NIGHT_UNIFORMS.uOuterHorizonFadeEnd;
  uniforms.uAnHeightFogEnabled = ANALYTIC_NIGHT_UNIFORMS.uHeightFogEnabled;

  return new THREE.ShaderMaterial({
    fog: true,
    vertexShader: VERTEX_SHADER,
    fragmentShader: FRAGMENT_SHADER,
    uniforms,
  });
}
