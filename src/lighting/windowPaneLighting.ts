/** Shared glass reflection and sun glint used by real parallax panes and horizon panes. */
export const WINDOW_PANE_LIGHTING_GLSL = /* glsl */ `
vec3 sharedWindowMullionLayer(vec2 uv, vec2 fw, float styleId) {
  float mask = 0.0;
  float bx = 0.0;
  float by = 0.0;
  float edgeL = 1.0 - smoothstep(0.028 - fw.x, 0.028 + fw.x, uv.x);
  float edgeR = 1.0 - smoothstep(0.028 - fw.x, 0.028 + fw.x, 1.0 - uv.x);
  float edgeB = 1.0 - smoothstep(0.036 - fw.y, 0.036 + fw.y, uv.y);
  float edgeT = 1.0 - smoothstep(0.030 - fw.y, 0.030 + fw.y, 1.0 - uv.y);
  mask = max(max(edgeL, edgeR), max(edgeB, edgeT));
  bx += edgeL * 0.85 - edgeR * 0.85;
  by += edgeB * 0.9 - edgeT * 0.85;
  if (styleId > 1.5) {
    float d1 = uv.x - 0.3333;
    float m1 = 1.0 - smoothstep(0.013 - fw.x, 0.013 + fw.x, abs(d1));
    float d2 = uv.x - 0.6667;
    float m2 = 1.0 - smoothstep(0.013 - fw.x, 0.013 + fw.x, abs(d2));
    float dt = uv.y - 0.20;
    float tr = 1.0 - smoothstep(0.015 - fw.y, 0.015 + fw.y, abs(dt));
    mask = max(mask, max(max(m1, m2), tr));
    bx += m1 * clamp(d1 / 0.013, -1.0, 1.0) + m2 * clamp(d2 / 0.013, -1.0, 1.0);
    by += tr * clamp(dt / 0.015, -1.0, 1.0);
  } else if (styleId > 0.5) {
    float dh = uv.y - 0.50;
    float sh = 1.0 - smoothstep(0.021 - fw.y, 0.021 + fw.y, abs(dh));
    float dv = uv.x - 0.50;
    float sv = 1.0 - smoothstep(0.015 - fw.x, 0.015 + fw.x, abs(dv));
    mask = max(mask, max(sh, sv));
    bx += sv * clamp(dv / 0.015, -1.0, 1.0);
    by += sh * clamp(dh / 0.021, -1.0, 1.0);
  } else {
    float dv = uv.x - 0.50;
    float mv = 1.0 - smoothstep(0.016 - fw.x, 0.016 + fw.x, abs(dv));
    float dh = uv.y - 0.68;
    float mh = 1.0 - smoothstep(0.016 - fw.y, 0.016 + fw.y, abs(dh));
    mask = max(mask, max(mv, mh));
    bx += mv * clamp(dv / 0.016, -1.0, 1.0);
    by += mh * clamp(dh / 0.016, -1.0, 1.0);
  }
  return vec3(clamp(mask, 0.0, 1.0), clamp(bx, -1.0, 1.0), clamp(by, -1.0, 1.0));
}

// Compatibility name retained for existing shader diagnostics; math lives above.
vec3 evalMullionLayer(vec2 uv, vec2 fw, float styleId) {
  return sharedWindowMullionLayer(uv, fw, styleId);
}

void sharedWindowPaneReflection(
  vec3 N, vec3 V, vec3 worldPos, vec3 skyColor, float nightFactor,
  float fresnelStrength, float paneSeed, vec3 sunDir,
  out vec3 envReflection, out float fresnel, out float glassSpecGlint
) {
  vec3 R = reflect(-V, N);
  fresnel = pow(1.0 - clamp(abs(dot(N, V)), 0.0, 1.0), 2.6);
  vec3 nightSky = vec3(0.055, 0.165, 0.255);
  vec3 daySky = mix(skyColor, vec3(0.28, 0.50, 0.78), clamp(R.y, 0.0, 1.0));
  vec3 reflSky = mix(daySky, nightSky, nightFactor);
  float canyonBand = 1.0 - smoothstep(-0.35, 0.0, R.y);
  float buildingWin = step(0.65, fract(R.x * 14.0 + R.z * 9.0 + paneSeed)) * mix(0.14, 0.025, nightFactor);
  vec3 dayCanyon = mix(vec3(0.18, 0.21, 0.26), vec3(0.09, 0.11, 0.14), canyonBand) + vec3(0.95, 0.82, 0.55) * buildingWin;
  float lowMidHeight = 1.0 - smoothstep(4.0, 42.0, worldPos.y);
  vec3 nightCanyon = mix(vec3(0.018, 0.042, 0.072), vec3(0.135, 0.068, 0.022), lowMidHeight * 0.52) + vec3(0.95, 0.82, 0.55) * buildingWin * 0.5;
  vec3 reflCanyon = mix(dayCanyon, nightCanyon, nightFactor);
  float streetGlintMask = (1.0 - smoothstep(0.0, 18.0, worldPos.y)) * nightFactor;
  vec3 streetGlint = vec3(0.032, 0.024, 0.014) * streetGlintMask * (0.3 + fresnel * 0.7);
  envReflection = mix(reflSky, reflCanyon, 1.0 - smoothstep(-0.22, 0.04, R.y)) + streetGlint;
  glassSpecGlint = pow(max(dot(N, normalize(sunDir + V)), 0.0), 48.0) * mix(0.55, 0.18, nightFactor);
}

vec3 sharedWindowPaneRoom(
  vec2 paneUv, vec2 blindUv, vec3 rd, vec3 wNorm, vec3 wUp, vec3 sunDir,
  float roomDepth, vec3 ambientColor, vec3 blindColor, float blindHeight,
  float lightState, float windowSeed, float styleId, float nightFactor,
  float unlitBrightness, vec3 envReflection, sampler2D roomAtlas
) {
  vec3 behindGlassColor;
  float fromTop = 1.0 - blindUv.y;
  if (fromTop < blindHeight && blindUv.x >= 0.0 && blindUv.x <= 1.0 && blindUv.y >= 0.0 && blindUv.y <= 1.0) {
    float slatPhase = fract(blindUv.y * 28.0);
    float slatAngle = sin(slatPhase * 6.2831853);
    vec3 slatN = normalize(wNorm + wUp * (slatAngle * 0.45));
    float slatShade = 0.74 + 0.26 * max(dot(slatN, sunDir), 0.0);
    float stringL = 1.0 - smoothstep(0.005, 0.012, abs(blindUv.x - 0.22));
    float stringR = 1.0 - smoothstep(0.005, 0.012, abs(blindUv.x - 0.78));
    float ladderMask = max(stringL, stringR) * 0.22;
    vec3 blindBase = blindColor * slatShade * (1.0 - ladderMask);
      float unlitBlindBase = mix(0.28, 0.012, nightFactor);
      vec3 blindUnlit = blindBase * unlitBlindBase;
    vec3 blindLitRoom = facadeRoomEmission(windowSeed, styleId, blindBase * 0.82);
    behindGlassColor = mix(blindUnlit, blindLitRoom, lightState);
  } else {
    vec3 ro = vec3(clamp(paneUv, 0.001, 0.999) * 2.0 - 1.0, 0.0);
    float invX = abs(rd.x) < 1e-4 ? 1e4 : 1.0 / rd.x;
    float invY = abs(rd.y) < 1e-4 ? 1e4 : 1.0 / rd.y;
    float invZ = rd.z > -1e-4 ? -1e4 : 1.0 / rd.z;
    float tx = ((rd.x > 0.0 ? 1.0 : -1.0) - ro.x) * invX;
    float ty = ((rd.y > 0.0 ? 1.0 : -1.0) - ro.y) * invY;
    float tz = (-roomDepth - ro.z) * invZ;
    float t = min(min(tx, ty), tz);
    vec3 hit = ro + rd * t;
    float depthFrac = clamp(-hit.z / roomDepth, 0.0, 1.0);
    vec2 atlasUv;
    if (tz <= tx && tz <= ty) {
      atlasUv = vec2(0.25, 0.25) + (hit.xy * 0.5 + 0.5) * 0.5;
    } else if (tx <= ty) {
      float span = 0.5 - depthFrac * 0.25;
      float v = 0.5 + hit.y * span;
      atlasUv = hit.x < 0.0 ? vec2(depthFrac * 0.25, v) : vec2(1.0 - depthFrac * 0.25, v);
    } else {
      float span = 0.5 - depthFrac * 0.25;
      float u = 0.5 + hit.x * span;
      atlasUv = hit.y < 0.0 ? vec2(u, depthFrac * 0.25) : vec2(u, 1.0 - depthFrac * 0.25);
    }
    vec2 clampedAtlasUv = clamp(atlasUv, 0.004, 0.996);
    float closedGateMask = 0.0;
    if (styleId > 2.5) {
      // 4 deterministic storefront interior archetypes packed into a 4x1 horizontal strip atlas:
      // 0 = 6000K fluorescent bodega/pharmacy, 1 = 2700K diner/cafe,
      // 2 = dim steel-blue bank/office lobby, 3 = closed storefront with rolled security gate.
      float shopTile = floor(fract(windowSeed * 7.31 + 0.13) * 4.0);
      clampedAtlasUv.x = (shopTile + clampedAtlasUv.x) * 0.25;
      closedGateMask = step(2.5, shopTile);
    }
    vec3 texColor = texture2D(roomAtlas, clampedAtlasUv).rgb;
    float ao = mix(1.0, 0.52, depthFrac);
    vec3 dayDimRoom = texColor * ambientColor * max(unlitBrightness * 5.0, 0.0) * ao;
    vec3 nightDarkGlass = vec3(0.012, 0.016, 0.022) + envReflection * 0.35;
    vec3 dimRoom = mix(dayDimRoom, nightDarkGlass, nightFactor);
    if (closedGateMask > 0.5) {
      float gateRib = 0.80 + 0.20 * sin(paneUv.y * 110.0);
      vec3 gateTint = vec3(0.11, 0.12, 0.13) * gateRib;
      dimRoom = mix(gateTint * mix(0.55, 0.26, nightFactor), dimRoom, 0.22);
      behindGlassColor = mix(dimRoom, gateTint * mix(0.65, 0.32, nightFactor), 0.72);
    } else {
      vec3 litRoom = facadeRoomEmission(windowSeed, styleId, texColor * ao);
      behindGlassColor = mix(dimRoom, litRoom, lightState);
    }
  }
  return behindGlassColor;
}
`;
