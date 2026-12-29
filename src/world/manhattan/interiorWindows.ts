import * as THREE from 'three';
import { CITY_CONFIG } from '../../config/cityConfig';
import { BAYER_4X4_GLSL, spatialHash } from '../../utils/spatialHash';
import { type ArchitecturalStyle, createSeededRandom } from './types';

interface InteriorStyleVisuals {
  wall: string;
  ceiling: string;
  floor: string;
  accent: string;
  furniture: string;
  litColor: number;
  ambientColor: number;
  blindColor: number;
  roomDepth: number;
  fresnelStrength: number;
  litProbability: number;
  skyColor: number;
  windowWidth: number;
  windowHeight: number;
}

const INTERIOR_VISUALS: Record<ArchitecturalStyle, InteriorStyleVisuals> = {
  'art-deco': {
    wall: '#c7b89c',
    ceiling: '#e2d8c5',
    floor: '#5d4430',
    accent: '#9a7a42',
    furniture: '#47362b',
    litColor: 0xffd78c, // Warm tungsten
    ambientColor: 0x3b3d42,
    blindColor: 0xcabfa8,
    roomDepth: 1.5,
    fresnelStrength: 0.42,
    litProbability: 0.24,
    skyColor: 0x87ceeb,
    windowWidth: 2.86,
    windowHeight: 2.32,
  },
  'beaux-arts': {
    wall: '#d8cfc0',
    ceiling: '#ece5d8',
    floor: '#6b4f35',
    accent: '#8c7d65',
    furniture: '#533c2c',
    litColor: 0xffe0a3, // Soft amber residential lamp
    ambientColor: 0x3c3e45,
    blindColor: 0xe6decb,
    roomDepth: 1.4,
    fresnelStrength: 0.36,
    litProbability: 0.28,
    skyColor: 0x87ceeb,
    windowWidth: 2.78,
    windowHeight: 2.24,
  },
  international: {
    wall: '#cfd6dc',
    ceiling: '#eef2f5',
    floor: '#58626b',
    accent: '#7d8a96',
    furniture: '#3d4750',
    litColor: 0xffe8c8, // Slightly warmed office glow so glass towers don't blow out white
    ambientColor: 0x304556,
    blindColor: 0xbac4cd,
    roomDepth: 1.75,
    fresnelStrength: 0.56,
    litProbability: 0.3,
    skyColor: 0x87ceeb,
    windowWidth: 3.96,
    windowHeight: 2.78,
  },
};

const VERTEX_SHADER = /* glsl */ `
  attribute float aBlindHeight;
  attribute float aLightState;
  attribute float aChunkFade;
  attribute float aWindowSeed;

  varying vec2 vUv;
  varying vec3 vViewDirTangent;
  varying vec3 vWorldNormal;
  varying vec3 vWorldPos;
  varying float vBlindHeight;
  varying float vLightState;
  varying float vChunkFade;
  varying float vWindowSeed;
  varying float vPaneSeed;

  #include <fog_pars_vertex>

  void main() {
    vUv = uv;
    vBlindHeight = aBlindHeight;
    vLightState = aLightState;
    vChunkFade = aChunkFade;
    vWindowSeed = aWindowSeed;

    mat4 instMat = modelMatrix * instanceMatrix;
    vec4 worldPosition = instMat * vec4(position, 1.0);
    vWorldPos = worldPosition.xyz;
    vPaneSeed = fract(sin(dot(instMat[3].xyz, vec3(12.9898, 78.233, 37.719))) * 43758.5453);

    // Extract instance tangent basis so parallax raycasting aligns at any rotation.
    vec3 worldRight = normalize(instMat[0].xyz);
    vec3 worldUp = normalize(instMat[1].xyz);
    vec3 worldNormal = normalize(instMat[2].xyz);
    vWorldNormal = worldNormal;

    vec3 rayWorld = worldPosition.xyz - cameraPosition;
    vViewDirTangent = vec3(
      dot(rayWorld, worldRight),
      dot(rayWorld, worldUp),
      dot(rayWorld, worldNormal)
    );

    vec4 mvPosition = viewMatrix * worldPosition;
    gl_Position = projectionMatrix * mvPosition;
    #include <fog_vertex>
  }
`;

const FRAGMENT_SHADER = /* glsl */ `
  uniform sampler2D uAtlas;
  uniform float uRoomDepth;
  uniform vec3 uLitColor;
  uniform vec3 uAmbientColor;
  uniform vec3 uBlindColor;
  uniform vec3 uSkyColor;
  uniform float uFresnelStrength;
  uniform float uGlassWarping;
  uniform float uNightFactor;
  uniform float uLitBrightness;
  uniform float uUnlitBrightness;
  uniform float uDitherFadeEnabled;
  uniform float uColorTempVariation;
  uniform float uShaderWindowTrim;
  uniform float uStyleId;
  uniform vec3 uTrimColor;

  varying vec2 vUv;
  varying vec3 vViewDirTangent;
  varying vec3 vWorldNormal;
  varying vec3 vWorldPos;
  varying float vBlindHeight;
  varying float vLightState;
  varying float vChunkFade;
  varying float vWindowSeed;
  varying float vPaneSeed;

  #include <fog_pars_fragment>
  ${BAYER_4X4_GLSL}

  void main() {
    if (uDitherFadeEnabled > 0.5 && vChunkFade < 0.999 && vChunkFade < bayer4x4(gl_FragCoord.xy)) {
      discard;
    }

    // Subtle per-pane glass warping ("oil-canning") so adjacent panes reflect differently.
    vec3 N = normalize(vWorldNormal);
    float warpPhase = vPaneSeed * 6.28318;
    vec2 oilCan = uGlassWarping * vec2(
      sin(vUv.x * 5.0 + warpPhase) * cos(vUv.y * 4.0 + warpPhase * 0.7),
      cos(vUv.y * 6.0 + warpPhase * 1.3)
    );
    N = normalize(N + vec3(oilCan.x, oilCan.y, oilCan.x * 0.5));

    vec3 V = normalize(cameraPosition - vWorldPos);
    vec3 R = reflect(-V, N);
    float fresnel = pow(1.0 - clamp(abs(dot(N, V)), 0.0, 1.0), 2.6);
    // Allow authentic Blue-Hour sky reflection on unlit glass (up to uFresnelStrength = 0.42).
    float reflectMix = mix(0.09, 0.14, uNightFactor) + fresnel * uFresnelStrength;

    // Urban canyon reflection gradient: sky blue above horizon, luminous Blue-Hour teal sky (#3b7394)
    // and warm lower-floor city-horizon bounce (#8c5828) at dusk/night so dark glass towers gleam.
    vec3 nightSky = vec3(0.055, 0.165, 0.255);
    vec3 daySky = mix(uSkyColor, vec3(0.28, 0.50, 0.78), clamp(R.y, 0.0, 1.0));
    vec3 reflSky = mix(daySky, nightSky, uNightFactor);
    float canyonBand = smoothstep(0.0, -0.35, R.y);
    float buildingWin = step(0.65, fract(R.x * 14.0 + R.z * 9.0 + vPaneSeed)) * mix(0.14, 0.025, uNightFactor);
    vec3 dayCanyon = mix(vec3(0.18, 0.21, 0.26), vec3(0.09, 0.11, 0.14), canyonBand) + vec3(0.95, 0.82, 0.55) * buildingWin;
    float lowMidHeight = 1.0 - smoothstep(4.0, 42.0, vWorldPos.y);
    vec3 nightCanyon = mix(vec3(0.018, 0.042, 0.072), vec3(0.135, 0.068, 0.022), lowMidHeight * 0.52) + vec3(0.95, 0.82, 0.55) * buildingWin * 0.5;
    vec3 reflCanyon = mix(dayCanyon, nightCanyon, uNightFactor);
    float streetGlintMask = (1.0 - smoothstep(0.0, 18.0, vWorldPos.y)) * uNightFactor;
    vec3 streetGlint = vec3(0.032, 0.024, 0.014) * streetGlintMask * (0.3 + fresnel * 0.7);
    vec3 envReflection = mix(reflSky, reflCanyon, smoothstep(0.04, -0.22, R.y)) + streetGlint;

    // 1. Horizontal slatted blinds drawn down from top edge.
    // Branch-light: when covered, skip room texture lookups and box raycasting entirely.
    float fromTop = 1.0 - vUv.y;
    vec3 surfaceColor;

    if (fromTop < vBlindHeight) {
      float slat = 0.84 + 0.16 * sin(vUv.y * 120.0);
      vec3 blindBase = uBlindColor * slat;
      float unlitBlindBase = mix(0.28, 0.012, uNightFactor);
      vec3 blindUnlit = blindBase * unlitBlindBase;
      vec3 blindLitRoom = clamp(blindBase * mix(vec3(1.0), uLitColor, 0.65) * (uLitBrightness * 1.1), 0.0, 0.85);
      vec3 blindColor = mix(blindUnlit, blindLitRoom, vLightState);
      surfaceColor = mix(blindColor, envReflection, reflectMix * 0.65);
    } else {
      // 2. Parallax interior room box raycast in tangent space: X/Y in [-1, 1], Z in [-uRoomDepth, 0].
      vec3 ro = vec3(vUv.x * 2.0 - 1.0, vUv.y * 2.0 - 1.0, 0.0);
      vec3 rd = normalize(vViewDirTangent);

      float invX = abs(rd.x) < 1e-4 ? 1e4 : 1.0 / rd.x;
      float invY = abs(rd.y) < 1e-4 ? 1e4 : 1.0 / rd.y;
      float invZ = rd.z > -1e-4 ? -1e4 : 1.0 / rd.z;

      float tx = ((rd.x > 0.0 ? 1.0 : -1.0) - ro.x) * invX;
      float ty = ((rd.y > 0.0 ? 1.0 : -1.0) - ro.y) * invY;
      float tz = (-uRoomDepth - ro.z) * invZ;

      float t = min(min(tx, ty), tz);
      vec3 hit = ro + rd * t;
      float depthFrac = clamp(-hit.z / uRoomDepth, 0.0, 1.0);

      // 3. Seamless 2D perspective room atlas mapping across all 5 interior faces.
      vec2 atlasUv;
      if (tz <= tx && tz <= ty) {
        // Back wall -> center square [0.25, 0.75]^2
        atlasUv = vec2(0.25, 0.25) + (hit.xy * 0.5 + 0.5) * 0.5;
      } else if (tx <= ty) {
        float span = 0.5 - depthFrac * 0.25;
        float v = 0.5 + hit.y * span;
        if (hit.x < 0.0) {
          atlasUv = vec2(depthFrac * 0.25, v);
        } else {
          atlasUv = vec2(1.0 - depthFrac * 0.25, v);
        }
      } else {
        float span = 0.5 - depthFrac * 0.25;
        float u = 0.5 + hit.x * span;
        if (hit.y < 0.0) {
          atlasUv = vec2(u, depthFrac * 0.25);
        } else {
          atlasUv = vec2(u, 1.0 - depthFrac * 0.25);
        }
      }

      vec3 texColor = texture2D(uAtlas, clamp(atlasUv, 0.004, 0.996)).rgb;

      // Per-window Kelvin color temperature variation + brightness multiplier via aWindowSeed.
      vec3 tempColor = uLitColor;
      float perWinMult = 1.0;
      float subSeed = fract(vWindowSeed * 17.3);
      if (uColorTempVariation > 0.5) {
        if (vWindowSeed < 0.50) {
          tempColor = vec3(1.0, 0.616, 0.259); // 50% Deep Warm Tungsten/Amber #ff9d42
          perWinMult = mix(0.45, 0.80, subSeed);
        } else if (vWindowSeed < 0.80) {
          tempColor = vec3(1.0, 0.831, 0.580); // 30% Cozy Soft Gold #ffd494
          perWinMult = mix(0.55, 0.85, subSeed);
        } else if (vWindowSeed < 0.95) {
          tempColor = vec3(0.722, 0.816, 0.922); // 15% Cool Desaturated Office White #b8d0eb
          perWinMult = mix(0.45, 0.70, subSeed);
        } else {
          tempColor = vec3(0.365, 0.529, 0.722); // 5% Dim TV/Accent Blue-Amber #5d87b8
          perWinMult = 0.30;
        }
      }

      float ao = mix(1.0, 0.52, depthFrac);
      // Unlit windows render as sleek dark reflective Blue-Hour glass catching twilight sky & city glow.
      vec3 dayDimRoom = texColor * uAmbientColor * max(uUnlitBrightness * 5.0, 0.0) * ao;
      vec3 nightDarkGlass = vec3(0.005, 0.012, 0.022) + envReflection * 0.35;
      vec3 dimRoom = mix(dayDimRoom, nightDarkGlass, uNightFactor);

      // Clamp lit room RGB below 0.88 before bloom so room furniture/walls retain crisp contrast.
      vec3 rawLit = texColor * mix(vec3(1.0), tempColor, 0.78) * (uLitBrightness * 1.35 * perWinMult) * ao;
      vec3 litRoom = clamp(rawLit, 0.0, 0.88);
      vec3 roomColor = mix(dimRoom, litRoom, vLightState);

      // 4. Exterior Fresnel urban canyon / sky reflection blended over the interior room.
      surfaceColor = mix(roomColor, envReflection, reflectMix);
    }

    // 5. Shader-baked anti-aliased window frame, style-specific mullions & directional recess shadow.
    if (uShaderWindowTrim > 0.5 && uStyleId < 2.5) {
      vec2 fw = max(fwidth(vUv), vec2(0.001));

      // Directional 0.2m recess cast-shadow along top lintel & sun-facing inner jamb.
      float topRecess = smoothstep(0.0, 0.14, 1.0 - vUv.y);
      float sideRecess = smoothstep(0.0, 0.085, vUv.x);
      float recessAO = mix(0.46, 1.0, topRecess * (0.65 + 0.35 * sideRecess));
      surfaceColor *= recessAO;

      // Outer window frame border
      float edgeL = 1.0 - smoothstep(0.032 - fw.x, 0.032 + fw.x, vUv.x);
      float edgeR = 1.0 - smoothstep(0.032 - fw.x, 0.032 + fw.x, 1.0 - vUv.x);
      float edgeB = 1.0 - smoothstep(0.045 - fw.y, 0.045 + fw.y, vUv.y);
      float edgeT = 1.0 - smoothstep(0.035 - fw.y, 0.035 + fw.y, 1.0 - vUv.y);
      float trimMask = max(max(edgeL, edgeR), max(edgeB, edgeT));

      if (uStyleId > 1.5) {
        // International Style: thin vertical aluminum curtain-wall mullions + lower transom
        float m1 = 1.0 - smoothstep(0.013 - fw.x, 0.013 + fw.x, abs(vUv.x - 0.3333));
        float m2 = 1.0 - smoothstep(0.013 - fw.x, 0.013 + fw.x, abs(vUv.x - 0.6667));
        float trans = 1.0 - smoothstep(0.016 - fw.y, 0.016 + fw.y, abs(vUv.y - 0.20));
        trimMask = max(trimMask, max(max(m1, m2), trans));
      } else if (uStyleId > 0.5) {
        // Beaux-Arts: classic double-hung horizontal sash bar + central vertical muntin
        float sashH = 1.0 - smoothstep(0.022 - fw.y, 0.022 + fw.y, abs(vUv.y - 0.50));
        float sashV = 1.0 - smoothstep(0.016 - fw.x, 0.016 + fw.x, abs(vUv.x - 0.50));
        trimMask = max(trimMask, max(sashH, sashV));
      } else {
        // Art Deco: central vertical casement mullion + upper transom bar
        float decoV = 1.0 - smoothstep(0.017 - fw.x, 0.017 + fw.x, abs(vUv.x - 0.50));
        float decoH = 1.0 - smoothstep(0.017 - fw.y, 0.017 + fw.y, abs(vUv.y - 0.68));
        trimMask = max(trimMask, max(decoV, decoH));
      }

      // Shade procedural frame/mullions with directional light, bottom sill catch-light, and night twilight.
      vec3 sunDir = normalize(vec3(0.45, 0.68, 0.55));
      float ndl = 0.52 + 0.48 * max(dot(normalize(vWorldNormal), sunDir), 0.0);
      float sillHighlight = edgeB * 0.28;
      vec3 dayTrim = uTrimColor * (ndl + sillHighlight);
      vec3 nightTrim = uTrimColor * (0.28 + sillHighlight * 0.5) + envReflection * 0.35;
      vec3 trimCol = mix(dayTrim, nightTrim, uNightFactor);
      surfaceColor = mix(surfaceColor, trimCol, clamp(trimMask, 0.0, 1.0));
    }

    gl_FragColor = vec4(surfaceColor, 1.0);
    #include <fog_fragment>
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
  return texture;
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
  return texture;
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
      uLitColor: { value: new THREE.Color(visuals.litColor) },
      uAmbientColor: { value: new THREE.Color(visuals.ambientColor) },
      uBlindColor: { value: new THREE.Color(visuals.blindColor) },
      uSkyColor: { value: new THREE.Color(visuals.skyColor) },
      uFresnelStrength: { value: visuals.fresnelStrength },
      uGlassWarping: { value: CITY_CONFIG.ultraRealism.glassWarping },
      uNightFactor: { value: 0.0 },
      uLitBrightness: { value: CITY_CONFIG.interiors.litWindowBrightness },
      uUnlitBrightness: { value: CITY_CONFIG.interiors.unlitWindowBrightness },
      uDitherFadeEnabled: { value: CITY_CONFIG.streaming.ditherFadeEnabled ? 1.0 : 0.0 },
      uColorTempVariation: { value: CITY_CONFIG.interiors.colorTempVariation ? 1.0 : 0.0 },
      uShaderWindowTrim: { value: CITY_CONFIG.streaming.shaderWindowTrim ? 1.0 : 0.0 },
      uStyleId: { value: style === 'international' ? 2.0 : style === 'beaux-arts' ? 1.0 : 0.0 },
      uTrimColor: {
        value: new THREE.Color(
          style === 'international' ? 0xbac6d2 : style === 'beaux-arts' ? 0x55524d : 0x8f7447,
        ),
      },
    },
  ]);

  // UniformsUtils.merge clones uniform values; restore direct texture reference.
  uniforms.uAtlas.value = texture;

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

  constructor(style: ArchitecturalStyle, sharedAssets?: SharedWindowStyleAssets) {
    this.style = style;
    const visuals = INTERIOR_VISUALS[style];

    if (sharedAssets) {
      this.atlasTexture = sharedAssets.atlasTexture;
      this.material = sharedAssets.material;
      this.geometry = sharedAssets.geometry;
      this.ownsSharedAssets = false;
    } else {
      this.atlasTexture = createStyleInteriorTexture(style);
      this.material = createInteriorWindowMaterial(style, this.atlasTexture);
      this.geometry = new THREE.PlaneGeometry(visuals.windowWidth, visuals.windowHeight);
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
  ): void {
    this.dummy.position.copy(position);
    this.dummy.rotation.set(0, rotationY, 0);
    this.dummy.scale.set(1, 1, 1);
    this.dummy.updateMatrix();
    this.matrices.push(this.dummy.matrix.clone());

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
  }

  getCount(): number {
    return this.matrices.length;
  }

  clear(): void {
    this.matrices = [];
    this.blindHeights = [];
    this.lightStates = [];
    this.windowSeeds = [];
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
  const visuals = INTERIOR_VISUALS[style];
  const atlasTexture = createStyleInteriorTexture(style);
  const material = createInteriorWindowMaterial(style, atlasTexture);
  const geometry = new THREE.PlaneGeometry(visuals.windowWidth, visuals.windowHeight);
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
  return style === 'international' ? 2.11 : 1.99;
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
 * Generates a shared procedural ground-floor retail storefront interior atlas
 * featuring warm pendant lamps, display shelves, cafe counters/tables, and warm amber depth.
 */
export function createStorefrontInteriorTexture(): THREE.Texture {
  if (typeof document === 'undefined') {
    return createFallbackAtlasTexture({
      wall: '#8c694a',
      ceiling: '#c9a679',
      floor: '#423326',
      accent: '#b88c52',
      furniture: '#332419',
      litColor: 0xffcf87,
      ambientColor: 0x3b3d42,
      blindColor: 0x000000,
      roomDepth: 1.8,
      fresnelStrength: 0.35,
      litProbability: 0.75,
      skyColor: 0x87ceeb,
      windowWidth: 3.3,
      windowHeight: 3.4,
    });
  }

  const size = 256;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');
  if (ctx) {
    // Warm retail interior walls
    ctx.fillStyle = '#8b6848';
    ctx.fillRect(0, 0, size, size);

    // Ceiling (warm lit plaster)
    ctx.fillStyle = '#cfa97a';
    ctx.beginPath();
    ctx.moveTo(0, 0);
    ctx.lineTo(size, 0);
    ctx.lineTo(size * 0.75, size * 0.25);
    ctx.lineTo(size * 0.25, size * 0.25);
    ctx.closePath();
    ctx.fill();

    // Floor (dark wood/terrazzo)
    ctx.fillStyle = '#3b2e23';
    ctx.beginPath();
    ctx.moveTo(0, size);
    ctx.lineTo(size, size);
    ctx.lineTo(size * 0.75, size * 0.75);
    ctx.lineTo(size * 0.25, size * 0.75);
    ctx.closePath();
    ctx.fill();

    // Side wall shadows
    ctx.fillStyle = 'rgba(0,0,0,0.18)';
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

    // Warm hanging pendant lamps on ceiling
    for (const px of [0.36, 0.5, 0.64]) {
      ctx.fillStyle = '#3a2c20';
      ctx.fillRect(size * px - 1, 0, 2, size * 0.14);
      ctx.fillStyle = '#ffe5aa';
      ctx.beginPath();
      ctx.arc(size * px, size * 0.15, size * 0.04, 0, Math.PI * 2);
      ctx.fill();
    }

    // Back wall display shelving silhouette
    ctx.fillStyle = '#4f3825';
    ctx.fillRect(size * 0.28, size * 0.34, size * 0.44, size * 0.26);
    ctx.fillStyle = '#d4aa72';
    for (let row = 0; row < 3; row++) {
      const ry = size * (0.37 + row * 0.08);
      ctx.fillRect(size * 0.3, ry, size * 0.4, 3);
      for (let col = 0; col < 5; col++) {
        ctx.fillStyle = col % 2 === 0 ? '#c4965a' : '#8e3d35';
        ctx.fillRect(size * (0.32 + col * 0.075), ry - 11, 10, 10);
      }
      ctx.fillStyle = '#d4aa72';
    }

    // Foreground cafe / shop counter
    ctx.fillStyle = '#2d2017';
    ctx.fillRect(size * 0.25, size * 0.64, size * 0.5, size * 0.12);
    ctx.fillStyle = '#c8a97e';
    ctx.fillRect(size * 0.25, size * 0.635, size * 0.5, 4);
  }

  const texture = new THREE.CanvasTexture(canvas);
  texture.wrapS = THREE.ClampToEdgeWrapping;
  texture.wrapT = THREE.ClampToEdgeWrapping;
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.needsUpdate = true;
  return texture;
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
      uLitColor: { value: new THREE.Color(0xffc770) },
      uAmbientColor: { value: new THREE.Color(0x4a433a) },
      uBlindColor: { value: new THREE.Color(0x000000) },
      uSkyColor: { value: new THREE.Color(0x87ceeb) },
      uFresnelStrength: { value: 0.3 },
      uGlassWarping: { value: CITY_CONFIG.ultraRealism.glassWarping },
      uNightFactor: { value: 0.0 },
      uLitBrightness: { value: CITY_CONFIG.interiors.litWindowBrightness * 1.35 },
      uUnlitBrightness: { value: CITY_CONFIG.interiors.unlitWindowBrightness },
      uDitherFadeEnabled: { value: CITY_CONFIG.streaming.ditherFadeEnabled ? 1.0 : 0.0 },
      uColorTempVariation: { value: 0.0 },
      uShaderWindowTrim: { value: 0.0 },
      uStyleId: { value: 3.0 },
      uTrimColor: { value: new THREE.Color(0x4a433a) },
    },
  ]);
  uniforms.uAtlas.value = atlasTexture;

  return new THREE.ShaderMaterial({
    fog: true,
    vertexShader: VERTEX_SHADER,
    fragmentShader: FRAGMENT_SHADER,
    uniforms,
  });
}
