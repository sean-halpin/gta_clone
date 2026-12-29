import { SKY_MAPPING_GLSL, SKY_VIEW_HEIGHT, SKY_VIEW_WIDTH, WEATHER_GLSL } from '../lighting/atmosphere';

export const FULLSCREEN_VERTEX = /* glsl */ `
void main() {
  gl_Position = vec4(position.xy, 0.0, 1.0);
}
`;

export const SKY_VERTEX = /* glsl */ `
uniform mat4 uInverseProjection;
varying vec3 vSkyRay;
void main() {
  vec4 pos = vec4(position.xy, 1.0, 1.0);
  vSkyRay = transpose(mat3(viewMatrix)) * (uInverseProjection * pos).xyz;
  gl_Position = pos.xyww;
}
`;

const PHASE_GLSL = /* glsl */ `
float hg(float cosine, float g) {
  float g2 = g * g;
  float d = max(0.001, 1.0 + g2 - 2.0 * g * cosine);
  return (1.0 - g2) / (d * sqrt(d));
}
`;

export const SKY_VIEW_FRAGMENT = /* glsl */ `
uniform vec3 uSunDirection;
uniform vec3 uSunTint;
uniform vec3 uSkyZenith;
uniform vec3 uSkyHorizon;
uniform float uTurbidity;
uniform float uMieScale;
uniform float uSkyNight;
uniform float uCityGlow;
${SKY_MAPPING_GLSL}
${PHASE_GLSL}

// Kilometers. The node spacing concentrates samples in the lower atmosphere.
const float earth = 6360.0;
const float top = 6420.0;
vec3 densities(float height) {
  return vec3(exp(-height / 8.0), exp(-height / 1.25), max(1.0 - abs(height - 25.0) / 17.0, 0.0));
}

void main() {
  vec3 ray = skyRay(gl_FragCoord.xy, vec2(${SKY_VIEW_WIDTH}.0, ${SKY_VIEW_HEIGHT}.0));
  float r = earth + 0.15;
  float b = r * ray.y;
  float path = sqrt(b * b + top * top - r * r) - b;
  float mu = dot(ray, uSunDirection);
  vec3 rayleigh = vec3(0.0058, 0.0135, 0.0331);
  vec3 mie = vec3(0.0040 * uTurbidity * uMieScale);
  vec3 ozone = vec3(0.00065, 0.00188, 0.00008);
  float rayleighPhase = 0.75 * (1.0 + mu * mu);
  float miePhase = 0.12 * hg(mu, 0.76);
  vec3 integral = vec3(0.0);
  vec3 optical = vec3(0.0);
  float last = 0.0;
  for (int i = 0; i < 8; ++i) {
    float q = float(i + 1) / 8.0;
    float edge = path * q * q;
    float distance = (edge + last) * 0.5;
    float height = sqrt(r * r + distance * (distance + 2.0 * b)) - earth;
    vec3 local = densities(height) * (edge - last);
    optical += local * 0.5;
    float lightY = uSunDirection.y + distance * (mu - ray.y * uSunDirection.y) / earth;
    float airMass = 1.0 / max(0.075, lightY + 0.075);
    vec3 lightPath = densities(height) * vec3(8.0, 1.25, 16.0) * airMass;
    vec3 depth = optical + lightPath;
    vec3 transmittance = exp(-(rayleigh * depth.x + mie * depth.y + ozone * depth.z));
    integral += (rayleigh * local.x * rayleighPhase + mie * local.y * miePhase) * transmittance;
    optical += local * 0.5;
    last = edge;
  }

  vec3 palette = mix(uSkyHorizon, uSkyZenith, pow(ray.y, 0.53));
  vec3 physical = integral * mix(vec3(1.0), uSunTint, 0.32);
  // Preserve the mood palette while adding directional extinction and aureole.
  vec3 daySky = palette * (0.62 + 0.13 * mu) + physical * 0.74;
  float lowerSky = exp(-ray.y * 13.0);
  float facing = 0.55 + 0.45 * pow(max(mu, 0.0), 2.0);
  vec3 city = vec3(0.36, 0.15, 0.045) * (lowerSky * facing * uCityGlow * 0.36);
  vec3 nightSky = palette * (0.76 + 0.08 * mu) + city;
  gl_FragColor = vec4(mix(daySky, nightSky, uSkyNight), 1.0);
}
`;

export const CLOUD_SLICE_FRAGMENT = /* glsl */ `
uniform highp sampler3D uCloudNoise;
uniform vec3 uSunDirection;
uniform vec3 uSunTint;
uniform float uSkyNight;
uniform float uCloudBase;
uniform float uCloudThickness;
uniform float uCloudDensity;
uniform float uCloudErosion;
uniform float uStormAbsorption;
${SKY_MAPPING_GLSL}
${WEATHER_GLSL}
${PHASE_GLSL}

void main() {
  vec3 ray = skyRay(gl_FragCoord.xy, vec2(512.0));
  if (ray.y < 0.018) {
    gl_FragColor = vec4(0.0);
    return;
  }
  float vertical = max(ray.y, 0.04);
  float entry = uCloudBase / vertical;
  float stepLength = min(36000.0, uCloudThickness / vertical) / 12.0;
  float mu = dot(ray, uSunDirection);
  float phase = min(3.0, 0.67 * hg(mu, 0.63) + 0.33 * hg(mu, -0.25));
  float transmittance = 1.0;
  vec3 radiance = vec3(0.0);
  vec3 fill = mix(vec3(0.43, 0.51, 0.63), vec3(0.055, 0.088, 0.14), uSkyNight);
  fill /= mix(1.0, uStormAbsorption, 0.65);
  vec3 sunlight = mix(uSunTint * 1.05, vec3(0.07, 0.105, 0.16), uSkyNight);
  sunlight *= smoothstep(-0.02, 0.18, uSunDirection.y) / mix(1.0, uStormAbsorption, 0.5);

  float jitter = fract(sin(dot(gl_FragCoord.xy, vec2(12.9898, 78.233))) * 43758.5453);
  float coverageFrom = weatherCoverage(ray.xz * (entry + 2.0 * stepLength), uCloudWind);
  float coverageTo = weatherCoverage(ray.xz * (entry + 10.0 * stepLength), uCloudWind);
  if (max(coverageFrom, coverageTo) < 0.025) {
    gl_FragColor = vec4(0.0);
    return;
  }
  for (int i = 0; i < 12; ++i) {
    float stepIndex = float(i) + mix(0.37, 0.63, jitter);
    float t = entry + stepIndex * stepLength;
    vec3 p = ray * t;
    float coverage = mix(coverageFrom, coverageTo, clamp((stepIndex - 2.0) * 0.125, 0.0, 1.0));
    if (coverage > 0.025) {
      vec3 noiseUV = (p + vec3(uCloudWind.x, 0.0, uCloudWind.y)) / vec3(6800.0, 4100.0, 6800.0);
      vec2 shape = texture(uCloudNoise, noiseUV).rg;
      float layer = clamp((p.y - uCloudBase) / uCloudThickness, 0.0, 1.0);
      float profile = smoothstep(0.0, 0.17, layer) * (1.0 - smoothstep(0.59, 1.0, layer));
      float body = smoothstep(0.30, 0.69, shape.r + coverage * 0.36 - shape.g * uCloudErosion * 0.32);
      float density = coverage * body * profile * uCloudDensity;
      float optical = density * stepLength * (0.0026 * uStormAbsorption);
      float extinction = exp(-optical);
      float overhead = density * (1.0 - layer) * uStormAbsorption * 2.4 +
        (1.0 - shape.r) * 0.17;
      float beer = exp(-overhead);
      float beerPowder = beer * (1.0 - beer * beer);
      vec3 lighting = fill * (0.62 + 0.38 * layer) + sunlight * (0.34 + 0.78 * phase) * beerPowder;
      radiance += transmittance * (1.0 - extinction) * lighting;
      transmittance *= extinction;
      if (transmittance < 0.025) break;
    }
  }
  float horizonFade = smoothstep(0.018, 0.105, ray.y);
  gl_FragColor = vec4(radiance, 1.0 - transmittance) * horizonFade;
}
`;

export const SKY_FRAGMENT = /* glsl */ `
uniform sampler2D uSkyView;
uniform sampler2D uCloudView;
uniform vec3 uSunDirection;
uniform vec3 uCelestialSun;
uniform vec3 uSunTint;
uniform vec3 uMoonDirection;
uniform vec3 uGroundBounce;
uniform float uSkyNight;
uniform float uSkyTime;
uniform float uStars;
uniform float uCirrusCoverage;
uniform float uCirrusDrift;
uniform float uHasCloudView;
uniform float uLightning;
uniform vec3 uFlashDirection;
uniform float uPresentation;
varying vec3 vSkyRay;
${SKY_MAPPING_GLSL}
${WEATHER_GLSL}

float skyHash(vec3 cell) {
  cell = fract(cell * 0.1031);
  cell += dot(cell, cell.yzx + 31.32);
  return fract((cell.x + cell.y) * cell.z);
}

vec3 sunRadiance(vec3 ray) {
  float mu = dot(ray, uSunDirection);
  if (mu < 0.979 || uSkyNight > 0.998) return vec3(0.0);
  float radial = max(0.0, 2.0 * (1.0 - mu)) / 0.0000856;
  float limb = 0.53 + 0.47 * sqrt(max(0.0, 1.0 - radial));
  float disc = 1.0 - smoothstep(0.76, 1.21, radial);
  float corona = 1.25 * exp(-radial * 0.19) + 0.31 * exp(-radial * 0.018);
  return uSunTint * ((disc * limb * 21.0 + corona) * (1.0 - uSkyNight));
}

vec3 moonAndStars(vec3 ray) {
  if (uSkyNight < 0.004 || ray.y <= 0.0) return vec3(0.0);
  float moonDot = dot(ray, uMoonDirection);
  vec3 col = moonDot > 0.980
    ? vec3(0.10, 0.19, 0.35) * exp((moonDot - 1.0) * 520.0) : vec3(0.0);
  if (moonDot > 0.9998) {
    vec3 right = normalize(cross(vec3(0.0, 1.0, 0.01), uMoonDirection));
    vec3 up = cross(uMoonDirection, right);
    vec2 p = vec2(dot(ray, right), dot(ray, up)) / 0.0105;
    float rr = dot(p, p);
    float disc = 1.0 - smoothstep(0.83, 1.10, rr);
    vec3 moonNormal = p.x * right + p.y * up - sqrt(max(0.0, 1.0 - rr)) * uMoonDirection;
    float phase = max(0.0, dot(moonNormal, uCelestialSun));
    float terrain = 0.76 + 0.16 * sin(dot(p, vec2(13.0, 7.0))) * sin(dot(p, vec2(-7.0, 21.0)));
    col += disc * terrain * (0.065 + 1.68 * phase) * vec3(0.81, 0.87, 1.0);
  }

  if (uPresentation > 0.5 && uStars > 0.0 && ray.y > 0.08 && uCirrusCoverage < 0.95) {
    vec3 grid = ray * 263.0;
    vec3 cell = floor(grid);
    float seed = skyHash(cell);
    float footprint = max(0.065, min(0.28, length(fwidth(grid)) * 0.48));
    if (seed >= 0.980) {
      vec3 center = vec3(0.25) + vec3(seed, fract(seed * 27.1), fract(seed * 61.3)) * 0.5;
      vec3 offset = fract(grid) - center;
      float star = 1.0 - smoothstep(footprint * 0.15, footprint, length(offset));
      float glow = (0.7 + 0.3 * sin(uSkyTime * (1.3 + seed * 1.8) + seed * 170.0));
      float extinction = smoothstep(0.08, 0.43, ray.y) * (1.0 - smoothstep(0.975, 1.0, moonDot));
      col += vec3(0.75, 0.84, 1.0) * (star * glow * extinction * uStars * 0.67);
    }
  }
  return col * uSkyNight;
}

vec4 highCloud(vec3 ray) {
  // Intersect a shell 9km above the observer on an Earth-radius dome.
  const float earth = 6371000.0;
  float b = ray.y * earth;
  float reach = sqrt(b * b + 9000.0 * (2.0 * earth + 9000.0)) - b;
  vec2 p = ray.xz * reach;
  vec2 warp = texture2D(uWeatherMap, (p + vec2(uCirrusDrift, uCirrusDrift * 0.35)) / 82000.0).rg;
  float trail = texture2D(uWeatherMap, (p + 5500.0 * vec2(warp.y, -warp.x) +
    vec2(uCirrusDrift, -uCirrusDrift * 0.24)) / vec2(62000.0, 15500.0)).g;
  float opacity = smoothstep(0.79 - uCirrusCoverage * 0.62, 0.96 - uCirrusCoverage * 0.62, trail)
    * smoothstep(0.26, 0.69, warp.x) * uCirrusCoverage * smoothstep(0.045, 0.25, ray.y);
  float silverBase = max(dot(ray, uSunDirection), 0.0);
  float silver2 = silverBase * silverBase;
  float silver4 = silver2 * silver2;
  float silver = silver4 * silver4 * silver4 * silverBase * (1.0 - uSkyNight);
  vec3 lighting = mix(vec3(0.67, 0.77, 0.87), vec3(0.18, 0.24, 0.32), uSkyNight);
  return vec4(lighting + uSunTint * silver * 0.59, opacity);
}

void main() {
  vec3 ray = normalize(vSkyRay);
  vec2 baseUv = skyUv(ray, ${SKY_VIEW_HEIGHT}.0);
  vec3 col = texture2D(uSkyView, baseUv).rgb;
  if (ray.y > 0.0) {
    col += sunRadiance(ray) + moonAndStars(ray);
    if (uCirrusCoverage > 0.0 && ray.y > 0.045) {
      vec4 cirrus = highCloud(ray);
      col = mix(col, cirrus.rgb, cirrus.a);
    }
    if (uHasCloudView > 0.5 && uCloudCoverage > 0.0) {
      float root = (baseUv.y * ${SKY_VIEW_HEIGHT}.0 - 0.5) / (${SKY_VIEW_HEIGHT}.0 - 1.0);
      vec4 cloud = texture2D(uCloudView, vec2(baseUv.x, (root * 511.0 + 0.5) / 512.0));
      col = col * (1.0 - cloud.a) + cloud.rgb;
      if (uLightning > 0.002) {
        col += vec3(0.58, 0.71, 1.0) * (uLightning * cloud.a * exp((dot(ray, uFlashDirection) - 1.0) * 52.0));
      }
    }
  } else if (uPresentation < 0.5) {
    col = mix(col, uGroundBounce, smoothstep(0.0, 0.35, -ray.y));
  }
  gl_FragColor = vec4(col, 1.0);
  #include <tonemapping_fragment>
  #include <colorspace_fragment>
  if (uPresentation > 0.5) {
    float ign = fract(52.9829189 * fract(dot(gl_FragCoord.xy, vec2(0.06711056, 0.00583715))));
    gl_FragColor.rgb += (ign - 0.5) / 255.0;
  }
}
`;
