import * as THREE from 'three';
import { CITY_CONFIG } from '../config/cityConfig';
import { injectAnalyticNightLighting } from '../lighting/analyticNightLighting';
import { ensureSequentialIndex, stripHiddenBottomFaces } from './manhattan/geometryUtils';

/** Curated sporty BMW-inspired metallic paint palette (sRGB hex, applied via instanceColor). */
export const SPORT_COUPE_PALETTE = [
  0xf2f3f5, // Alpine White
  0x14161a, // Sapphire Black
  0x4a5058, // Mineral Grey
  0x1b4d8e, // Portimao Blue
  0xadb4bc, // Frozen Silver
  0x9e1b24, // Melbourne Red
  0x153d2e, // British Racing Green
] as const;

export const SPORT_COUPE_PART = {
  PAINT: 0,
  GLASS: 1,
  TRIM_TIRE: 2,
  ALLOY: 3,
  HEADLIGHT: 4,
  TAILLIGHT: 5,
  CALIPER: 6,
} as const;

export const SPORT_COUPE_UNIFORMS = {
  uCarMetallic: { value: CITY_CONFIG.streetscape.carMetallic },
  uCarNightLights: { value: CITY_CONFIG.streetscape.headlightIntensity },
  uCarFadeDistance: { value: CITY_CONFIG.streetscape.carFadeDistance },
};

export function updateSportCoupeUniforms(): void {
  SPORT_COUPE_UNIFORMS.uCarMetallic.value = CITY_CONFIG.streetscape.carMetallic;
  SPORT_COUPE_UNIFORMS.uCarNightLights.value = CITY_CONFIG.streetscape.headlightIntensity;
  SPORT_COUPE_UNIFORMS.uCarFadeDistance.value = CITY_CONFIG.streetscape.carFadeDistance;
}

interface TaggedPart {
  geom: THREE.BufferGeometry;
  partId: number;
  ao?: number;
}

function makeBox(
  w: number,
  h: number,
  d: number,
  x: number,
  y: number,
  z: number,
  partId: number,
  stripBottom = true,
  ao = 1.0,
  rotX = 0,
  rotY = 0,
  rotZ = 0,
): TaggedPart {
  const g = new THREE.BoxGeometry(w, h, d);
  if (stripBottom) stripHiddenBottomFaces(g);
  if (rotX) g.rotateX(rotX);
  if (rotY) g.rotateY(rotY);
  if (rotZ) g.rotateZ(rotZ);
  g.translate(x, y, z);
  return { geom: g, partId, ao };
}

/**
 * Smooth lofted cross-section builder along Z for the curved hood, flared fenders,
 * crisp beltline shoulder crease, side skirts, and sculpted rear deck/bumper.
 * Uses smooth vertex normals across curved panels, with hard edges at nose/tail caps.
 */
interface LoftStation {
  z: number;
  halfWBot: number;
  halfWMid: number; // flared fender / beltline peak
  halfWTop: number; // hood/deck shoulder edge
  yBot: number;
  yMid: number;
  yTop: number;
  crown: number;    // subtle upward curvature (power dome / roof arch)
}

function makeLoftedBody(stations: LoftStation[], partId: number): TaggedPart {
  // Half-profile around right side (+X) then mirrored to left (-X):
  // 0: center-top, 1: mid-top, 2: shoulder, 3: beltline-mid (flared), 4: rocker-bot
  // Duplicate shoulder index for crisp beltline specular crease!
  const ringPoints = (s: LoftStation): Array<[number, number]> => [
    [-s.halfWBot, s.yBot],
    [-s.halfWMid, s.yMid],
    [-s.halfWTop, s.yTop],
    [-s.halfWTop * 0.52, s.yTop + s.crown * 0.72],
    [0, s.yTop + s.crown],
    [s.halfWTop * 0.52, s.yTop + s.crown * 0.72],
    [s.halfWTop, s.yTop],
    [s.halfWMid, s.yMid],
    [s.halfWBot, s.yBot],
  ];

  const cols = 9;
  const rows = stations.length;
  const pos: number[] = [];
  const uvs: number[] = [];
  const idx: number[] = [];

  for (let r = 0; r < rows; r++) {
    const s = stations[r];
    const pts = ringPoints(s);
    const v = r / (rows - 1);
    for (let c = 0; c < cols; c++) {
      pos.push(pts[c][0], pts[c][1], s.z);
      uvs.push(c / (cols - 1), v);
    }
  }

  for (let r = 0; r < rows - 1; r++) {
    for (let c = 0; c < cols - 1; c++) {
      const a = r * cols + c;
      const b = a + 1;
      const d = (r + 1) * cols + c;
      const e = d + 1;
      idx.push(a, d, b, b, d, e);
    }
  }

  const g = new THREE.BufferGeometry();
  g.setAttribute('position', new THREE.Float32BufferAttribute(pos, 3));
  g.setAttribute('uv', new THREE.Float32BufferAttribute(uvs, 2));
  g.setIndex(idx);
  g.computeVertexNormals();

  // Separate crisp front & rear end-caps so bumper faces have flat forward/back normals.
  const makeCap = (s: LoftStation, flip: boolean): THREE.BufferGeometry => {
    const pts = ringPoints(s);
    const shape = new THREE.Shape();
    shape.moveTo(pts[0][0], pts[0][1]);
    for (let i = 1; i < pts.length; i++) shape.lineTo(pts[i][0], pts[i][1]);
    shape.closePath();
    const cap = new THREE.ShapeGeometry(shape);
    if (flip) cap.rotateY(Math.PI);
    cap.translate(0, 0, s.z);
    ensureSequentialIndex(cap);
    cap.computeVertexNormals();
    return cap;
  };

  const frontCap = makeCap(stations[rows - 1], false);
  const rearCap = makeCap(stations[0], true);
  // Combine body + caps into one indexed BufferGeometry while preserving sharp cap normals.
  const merged = mergeRawIndexed([g, frontCap, rearCap]);
  return { geom: merged, partId, ao: 1.0 };
}

function mergeRawIndexed(geoms: THREE.BufferGeometry[]): THREE.BufferGeometry {
  let tv = 0;
  let ti = 0;
  for (const g of geoms) {
    tv += g.attributes.position.count;
    ti += g.index ? g.index.count : g.attributes.position.count;
  }
  const pos = new Float32Array(tv * 3);
  const norm = new Float32Array(tv * 3);
  const uv = new Float32Array(tv * 2);
  const idx = tv <= 65535 ? new Uint16Array(ti) : new Uint32Array(ti);
  let vo = 0;
  let io = 0;
  for (const g of geoms) {
    const c = g.attributes.position.count;
    pos.set(g.attributes.position.array as Float32Array, vo * 3);
    if (g.attributes.normal) norm.set(g.attributes.normal.array as Float32Array, vo * 3);
    if (g.attributes.uv) uv.set(g.attributes.uv.array as Float32Array, vo * 2);
    if (g.index) {
      const a = g.index.array;
      for (let i = 0; i < a.length; i++) idx[io + i] = a[i] + vo;
      io += a.length;
    } else {
      for (let i = 0; i < c; i++) idx[io + i] = vo + i;
      io += c;
    }
    vo += c;
    g.dispose();
  }
  const out = new THREE.BufferGeometry();
  out.setIndex(new THREE.BufferAttribute(idx, 1));
  out.setAttribute('position', new THREE.BufferAttribute(pos, 3));
  out.setAttribute('normal', new THREE.BufferAttribute(norm, 3));
  out.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
  return out;
}

/** Smoothly extruded profile along X with bevels for the Hofmeister kink greenhouse & roof cap. */
function makeExtrudedSideProfile(
  points: ReadonlyArray<[number, number]>,
  width: number,
  bevelSize: number,
  partId: number,
  ao = 1.0,
): TaggedPart {
  const shape = new THREE.Shape();
  shape.moveTo(points[0][0], points[0][1]);
  for (let i = 1; i < points.length; i++) shape.lineTo(points[i][0], points[i][1]);
  shape.closePath();

  const innerW = Math.max(0.1, width - bevelSize * 2);
  const g = new THREE.ExtrudeGeometry(shape, {
    depth: innerW,
    bevelEnabled: bevelSize > 0,
    bevelThickness: bevelSize,
    bevelSize,
    bevelSegments: 2,
    curveSegments: 2,
  });
  g.translate(0, 0, -innerW * 0.5);
  g.rotateY(-Math.PI / 2);
  ensureSequentialIndex(g);
  stripHiddenBottomFaces(g);
  g.computeVertexNormals();
  return { geom: g, partId, ao };
}

/**
 * 20-segment sporty wheel with beveled sidewall tire, inner cap stripped,
 * multi-spoke twin-Y alloy rim, dark brake rotor disc, and crimson caliper hint.
 */
function makeSportWheel(x: number, z: number, radius = 0.335, width = 0.25): TaggedPart[] {
  const out: TaggedPart[] = [];
  const segs = 20;
  const outerSign = x < 0 ? -1 : 1;
  const innerSign = -outerSign;

  // Tire cylinder (outer & tread only; inner hub cap stripped).
  const tire = new THREE.CylinderGeometry(radius, radius, width, segs);
  tire.rotateY(Math.PI / segs);
  tire.rotateZ(Math.PI / 2);
  const idx = tire.getIndex();
  const norm = tire.getAttribute('normal');
  if (idx && norm) {
    const kept: number[] = [];
    for (let i = 0; i < idx.count; i += 3) {
      const a = idx.getX(i);
      const b = idx.getX(i + 1);
      const c = idx.getX(i + 2);
      const nx = (norm.getX(a) + norm.getX(b) + norm.getX(c)) / 3;
      if (nx * innerSign > 0.75) continue;
      kept.push(a, b, c);
    }
    tire.setIndex(kept);
  }
  tire.translate(x, radius, z);
  out.push({ geom: tire, partId: SPORT_COUPE_PART.TRIM_TIRE, ao: 0.75 });

  const faceX = x + outerSign * (width * 0.5 + 0.008);

  // Dark brake rotor behind spokes (slightly recessed).
  const rotor = new THREE.CircleGeometry(radius * 0.52, 14);
  rotor.rotateY(outerSign < 0 ? -Math.PI / 2 : Math.PI / 2);
  rotor.translate(faceX - outerSign * 0.012, radius, z);
  out.push({ geom: rotor, partId: SPORT_COUPE_PART.TRIM_TIRE, ao: 0.95 });

  // Sporty brake caliper accent peeking between alloy spokes.
  out.push(
    makeBox(
      0.03,
      0.13,
      0.075,
      faceX - outerSign * 0.008,
      radius + 0.05,
      z + 0.09,
      SPORT_COUPE_PART.CALIPER,
      false,
      1.0,
    ),
  );

  // Outer alloy rim lip ring.
  const rimRing = new THREE.RingGeometry(radius * 0.56, radius * 0.69, 20);
  rimRing.rotateY(outerSign < 0 ? -Math.PI / 2 : Math.PI / 2);
  rimRing.translate(faceX + outerSign * 0.002, radius, z);
  out.push({ geom: rimRing, partId: SPORT_COUPE_PART.ALLOY, ao: 1.0 });

  // Center alloy hub cap.
  const hub = new THREE.CircleGeometry(radius * 0.16, 10);
  hub.rotateY(outerSign < 0 ? -Math.PI / 2 : Math.PI / 2);
  hub.translate(faceX + outerSign * 0.006, radius, z);
  out.push({ geom: hub, partId: SPORT_COUPE_PART.ALLOY, ao: 1.0 });

  // 5 sporty twin-spoke alloy blades (10 crisp thin spokes).
  for (let s = 0; s < 5; s++) {
    const baseAngle = (s / 5) * Math.PI * 2;
    for (const off of [-0.14, 0.14]) {
      const ang = baseAngle + off;
      const spokeLen = radius * 0.44;
      const rMid = radius * 0.37;
      const spoke = new THREE.BoxGeometry(0.018, spokeLen, 0.026);
      spoke.rotateX(ang);
      spoke.translate(
        faceX + outerSign * 0.003,
        radius + Math.cos(ang) * rMid,
        z + Math.sin(ang) * rMid,
      );
      out.push({ geom: spoke, partId: SPORT_COUPE_PART.ALLOY, ao: 1.0 });
    }
  }

  return out;
}

function makeExhaustTip(x: number, y: number, z: number): TaggedPart {
  const tip = new THREE.CylinderGeometry(0.048, 0.052, 0.12, 12, 1, true);
  tip.rotateX(Math.PI / 2);
  tip.translate(x, y, z);
  return { geom: tip, partId: SPORT_COUPE_PART.ALLOY, ao: 1.0 };
}

function mergeTaggedParts(parts: TaggedPart[]): THREE.BufferGeometry {
  let totalVertices = 0;
  let totalIndices = 0;
  for (const p of parts) {
    const count = p.geom.attributes.position.count;
    totalVertices += count;
    totalIndices += p.geom.index ? p.geom.index.count : count;
  }

  const positions = new Float32Array(totalVertices * 3);
  const normals = new Float32Array(totalVertices * 3);
  const uvs = new Float32Array(totalVertices * 2);
  const colors = new Float32Array(totalVertices * 3);
  const partIds = new Float32Array(totalVertices);
  const indices =
    totalVertices <= 65535 ? new Uint16Array(totalIndices) : new Uint32Array(totalIndices);

  let vOffset = 0;
  let iOffset = 0;
  for (const p of parts) {
    const g = p.geom;
    const posAttr = g.attributes.position;
    const normAttr = g.attributes.normal;
    const uvAttr = g.attributes.uv;
    const count = posAttr.count;
    const ao = p.ao ?? 1.0;

    positions.set(posAttr.array as Float32Array, vOffset * 3);
    if (normAttr) normals.set(normAttr.array as Float32Array, vOffset * 3);
    if (uvAttr) uvs.set(uvAttr.array as Float32Array, vOffset * 2);

    for (let i = 0; i < count; i++) {
      const c3 = (vOffset + i) * 3;
      const y = posAttr.getY(i);
      const yAo = 0.78 + 0.22 * Math.max(0, Math.min(1, y / 0.55));
      const vAo = ao * yAo;
      colors[c3] = vAo;
      colors[c3 + 1] = vAo;
      colors[c3 + 2] = vAo;
      partIds[vOffset + i] = p.partId;
    }

    if (g.index) {
      const idxArr = g.index.array;
      for (let i = 0; i < idxArr.length; i++) {
        indices[iOffset + i] = idxArr[i] + vOffset;
      }
      iOffset += idxArr.length;
    } else {
      for (let i = 0; i < count; i++) {
        indices[iOffset + i] = vOffset + i;
      }
      iOffset += count;
    }

    vOffset += count;
    g.dispose();
  }

  const merged = new THREE.BufferGeometry();
  merged.setIndex(new THREE.BufferAttribute(indices, 1));
  merged.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  merged.setAttribute('normal', new THREE.BufferAttribute(normals, 3));
  merged.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
  merged.setAttribute('color', new THREE.BufferAttribute(colors, 3));
  merged.setAttribute('aCarPart', new THREE.BufferAttribute(partIds, 1));
  merged.computeBoundingBox();
  merged.computeBoundingSphere();
  return merged;
}

/**
 * Builds one PS3-era (GT5 / GTA IV) sporty BMW-inspired coupe geometry
 * (~2.5k–4.5k tris, 100% indexed, bottom -Y faces stripped, nose facing +Z, wheels flush at y = 0).
 */
export function createSportCoupeGeometry(): THREE.BufferGeometry {
  const parts: TaggedPart[] = [];

  // 1. Sculpted lofted lower chassis: curved hood with power dome, flared fenders, beltline crease, sculpted rear bumper.
  parts.push(
    makeLoftedBody(
      [
        { z: -2.32, halfWBot: 0.78, halfWMid: 0.86, halfWTop: 0.76, yBot: 0.27, yMid: 0.56, yTop: 0.86, crown: 0.03 },
        { z: -2.14, halfWBot: 0.84, halfWMid: 0.92, halfWTop: 0.82, yBot: 0.26, yMid: 0.60, yTop: 0.94, crown: 0.04 },
        { z: -1.68, halfWBot: 0.88, halfWMid: 0.96, halfWTop: 0.85, yBot: 0.25, yMid: 0.62, yTop: 0.95, crown: 0.04 }, // rear fender flare
        { z: -1.25, halfWBot: 0.88, halfWMid: 0.97, halfWTop: 0.85, yBot: 0.26, yMid: 0.63, yTop: 0.96, crown: 0.04 }, // rear wheel arch peak
        { z: -0.78, halfWBot: 0.85, halfWMid: 0.92, halfWTop: 0.84, yBot: 0.24, yMid: 0.60, yTop: 0.94, crown: 0.03 },
        { z:  0.00, halfWBot: 0.85, halfWMid: 0.91, halfWTop: 0.84, yBot: 0.24, yMid: 0.59, yTop: 0.92, crown: 0.03 }, // waist / door crease
        { z:  0.80, halfWBot: 0.86, halfWMid: 0.92, halfWTop: 0.84, yBot: 0.24, yMid: 0.58, yTop: 0.90, crown: 0.04 }, // windshield cowl
        { z:  1.38, halfWBot: 0.88, halfWMid: 0.96, halfWTop: 0.84, yBot: 0.25, yMid: 0.57, yTop: 0.84, crown: 0.06 }, // front fender flare + power dome
        { z:  1.88, halfWBot: 0.85, halfWMid: 0.92, halfWTop: 0.80, yBot: 0.24, yMid: 0.52, yTop: 0.74, crown: 0.05 }, // sculpted hood taper
        { z:  2.22, halfWBot: 0.78, halfWMid: 0.85, halfWTop: 0.72, yBot: 0.24, yMid: 0.46, yTop: 0.62, crown: 0.03 }, // aggressive nose
        { z:  2.33, halfWBot: 0.70, halfWMid: 0.78, halfWTop: 0.66, yBot: 0.25, yMid: 0.43, yTop: 0.56, crown: 0.02 },
      ],
      SPORT_COUPE_PART.PAINT,
    ),
  );

  // 2. Sculpted Hofmeister-kink fastback greenhouse (dark reflective glass + interior silhouette tint).
  parts.push(
    makeExtrudedSideProfile(
      [
        [-1.56, 0.94], // rear glass base
        [-1.12, 1.18], // fastback sweep
        [-0.72, 1.35], // C-pillar roof rear
        [0.16, 1.36],  // roof peak front
        [0.86, 0.90],  // windshield base
        [0.82, 0.88],  // cowl tuck
        [-0.86, 0.92], // Hofmeister kink lower edge
        [-1.18, 0.97], // subtle upward kink
        [-1.48, 0.92], // rear deck tuck
      ],
      1.56,
      0.035,
      SPORT_COUPE_PART.GLASS,
      1.0,
    ),
  );

  // Painted roof skin cap sitting cleanly on top of the greenhouse (0.015m proud to avoid Z-fighting).
  parts.push(
    makeExtrudedSideProfile(
      [
        [-0.74, 1.34],
        [0.18, 1.35],
        [0.15, 1.39],
        [-0.70, 1.38],
      ],
      1.48,
      0.02,
      SPORT_COUPE_PART.PAINT,
      1.0,
    ),
  );

  // 3. Lower sporty side skirts connecting front & rear wheel arches.
  parts.push(makeBox(0.10, 0.11, 2.02, -0.89, 0.24, 0.0, SPORT_COUPE_PART.TRIM_TIRE, true, 0.72));
  parts.push(makeBox(0.10, 0.11, 2.02,  0.89, 0.24, 0.0, SPORT_COUPE_PART.TRIM_TIRE, true, 0.72));

  // 4. Trunk lip spoiler (sculpted ducktail blade).
  parts.push(makeBox(1.42, 0.045, 0.16, 0, 0.98, -2.18, SPORT_COUPE_PART.TRIM_TIRE, false, 0.82, -0.18));

  // 5. Recessed twin BMW-style kidney grilles + bright alloy surround frames.
  for (const sx of [-0.22, 0.22]) {
    parts.push(makeBox(0.32, 0.22, 0.04, sx, 0.48, 2.33, SPORT_COUPE_PART.ALLOY, false, 1.0));
    parts.push(makeBox(0.26, 0.17, 0.05, sx, 0.48, 2.34, SPORT_COUPE_PART.TRIM_TIRE, false, 0.65));
  }
  // Lower front splitter & side air intakes.
  parts.push(makeBox(1.58, 0.055, 0.12, 0, 0.25, 2.30, SPORT_COUPE_PART.TRIM_TIRE, true, 0.7));
  parts.push(makeBox(0.34, 0.14, 0.06, -0.58, 0.32, 2.28, SPORT_COUPE_PART.TRIM_TIRE, true, 0.65));
  parts.push(makeBox(0.34, 0.14, 0.06,  0.58, 0.32, 2.28, SPORT_COUPE_PART.TRIM_TIRE, true, 0.65));

  // 6. Sculpted rear diffuser + dual chrome exhaust tips.
  parts.push(makeBox(1.44, 0.13, 0.07, 0, 0.30, -2.31, SPORT_COUPE_PART.TRIM_TIRE, true, 0.7));
  parts.push(makeExhaustTip(-0.46, 0.29, -2.34));
  parts.push(makeExhaustTip( 0.46, 0.29, -2.34));

  // 7. Angled low-profile side mirrors with stalks.
  for (const sx of [-1, 1]) {
    parts.push(makeBox(0.11, 0.04, 0.08, sx * 0.88, 0.90, 0.56, SPORT_COUPE_PART.TRIM_TIRE, false, 0.8));
    parts.push(makeBox(0.19, 0.085, 0.13, sx * 0.98, 0.93, 0.54, SPORT_COUPE_PART.PAINT, false, 0.98, 0, sx * -0.15));
  }

  // 8. Angled swept-back LED headlight housings + slim L-shaped taillights.
  for (const sx of [-1, 1]) {
    parts.push(makeBox(0.34, 0.095, 0.06, sx * 0.58, 0.57, 2.28, SPORT_COUPE_PART.TRIM_TIRE, false, 0.8, 0, sx * 0.22));
    parts.push(makeBox(0.28, 0.062, 0.065, sx * 0.58, 0.57, 2.29, SPORT_COUPE_PART.HEADLIGHT, false, 1.0, 0, sx * 0.22));
    parts.push(makeBox(0.38, 0.075, 0.06, sx * 0.60, 0.71, -2.30, SPORT_COUPE_PART.TAILLIGHT, false, 1.0, 0, sx * -0.16));
  }

  // 9. Four 20-segment sporty wheels with twin-5-spoke alloy rims, brake rotors & crimson calipers.
  parts.push(...makeSportWheel(-0.88, 1.38));
  parts.push(...makeSportWheel( 0.88, 1.38));
  parts.push(...makeSportWheel(-0.88, -1.38));
  parts.push(...makeSportWheel( 0.88, -1.38));

  return mergeTaggedParts(parts);
}

/**
 * Creates the single shared multi-part PBR material for the PS3-era sporty coupe.
 * Uses `aCarPart` + `instanceColor` so body paint, tinted cabin glass (with subtle interior hint),
 * matte rubber/trim, alloy rims, LED headlights/taillights, and crimson calipers all render
 * in ONE draw call with vertex-scale distance shrink (zero fragment `discard`).
 */
export function createSportCoupeMaterial(): THREE.MeshStandardMaterial {
  const mat = new THREE.MeshStandardMaterial({
    color: 0xffffff,
    roughness: 0.22,
    metalness: 0.82,
    vertexColors: true,
    envMapIntensity: 1.45,
  });

  injectAnalyticNightLighting(mat, {
    streetScale: 1.08,
    storefrontScale: 1.0,
    distanceFade: false,
    distanceShrink: false,
  });

  const baseOnBeforeCompile = mat.onBeforeCompile;
  mat.onBeforeCompile = (shader, renderer) => {
    baseOnBeforeCompile(shader, renderer);
    shader.uniforms.uCarMetallic = SPORT_COUPE_UNIFORMS.uCarMetallic;
    shader.uniforms.uCarNightLights = SPORT_COUPE_UNIFORMS.uCarNightLights;
    shader.uniforms.uCarFadeDistance = SPORT_COUPE_UNIFORMS.uCarFadeDistance;

    shader.vertexShader = shader.vertexShader
      .replace(
        '#include <common>',
        `#include <common>
        attribute float aCarPart;
        uniform float uCarFadeDistance;
        varying float vCarPart;`,
      )
      .replace(
        '#include <begin_vertex>',
        `#include <begin_vertex>
        vCarPart = aCarPart;
        {
          vec3 carOrigin;
          #ifdef USE_INSTANCING
            carOrigin = ( modelMatrix * vec4( instanceMatrix[3].xyz, 1.0 ) ).xyz;
          #else
            carOrigin = ( modelMatrix * vec4( 0.0, 0.0, 0.0, 1.0 ) ).xyz;
          #endif
          float carDist = length( carOrigin - cameraPosition );
          float carScale = 1.0 - smoothstep( max( 20.0, uCarFadeDistance - 35.0 ), uCarFadeDistance, carDist );
          transformed *= carScale;
        }`,
      );

    shader.fragmentShader = shader.fragmentShader
      .replace(
        '#include <common>',
        `#include <common>
        uniform float uCarMetallic;
        uniform float uCarNightLights;
        varying float vCarPart;`,
      )
      .replace(
        '#include <color_fragment>',
        `#include <color_fragment>
        if ( vCarPart > 0.5 && vCarPart < 1.5 ) {
          // Dark reflective cabin glass with subtle charcoal interior/seat silhouette hint (no pitch-black void).
          diffuseColor.rgb = vec3( 0.032, 0.044, 0.058 );
        } else if ( vCarPart > 1.5 && vCarPart < 2.5 ) {
          diffuseColor.rgb = vec3( 0.018, 0.020, 0.022 ) * vColor.rgb;
        } else if ( vCarPart > 2.5 && vCarPart < 3.5 ) {
          diffuseColor.rgb = vec3( 0.72, 0.75, 0.79 );
        } else if ( vCarPart > 3.5 && vCarPart < 4.5 ) {
          diffuseColor.rgb = vec3( 0.90, 0.96, 1.0 );
        } else if ( vCarPart > 4.5 && vCarPart < 5.5 ) {
          diffuseColor.rgb = vec3( 0.78, 0.03, 0.03 );
        } else if ( vCarPart > 5.5 ) {
          diffuseColor.rgb = vec3( 0.65, 0.05, 0.04 );
        }`,
      )
      .replace(
        '#include <roughnessmap_fragment>',
        `#include <roughnessmap_fragment>
        if ( vCarPart < 0.5 ) {
          roughnessFactor = mix( 0.32, 0.18, clamp( uCarMetallic, 0.0, 1.0 ) );
        } else if ( vCarPart < 1.5 ) {
          roughnessFactor = 0.07;
        } else if ( vCarPart < 2.5 ) {
          roughnessFactor = 0.88;
        } else if ( vCarPart < 3.5 ) {
          roughnessFactor = 0.20;
        } else if ( vCarPart < 5.5 ) {
          roughnessFactor = 0.16;
        } else {
          roughnessFactor = 0.36;
        }`,
      )
      .replace(
        '#include <metalnessmap_fragment>',
        `#include <metalnessmap_fragment>
        if ( vCarPart < 0.5 ) {
          metalnessFactor = clamp( uCarMetallic, 0.0, 1.0 );
        } else if ( vCarPart < 1.5 ) {
          metalnessFactor = 0.90;
        } else if ( vCarPart < 2.5 ) {
          metalnessFactor = 0.05;
        } else if ( vCarPart < 3.5 ) {
          metalnessFactor = 0.94;
        } else if ( vCarPart < 5.5 ) {
          metalnessFactor = 0.12;
        } else {
          metalnessFactor = 0.45;
        }`,
      )
      .replace(
        '#include <emissivemap_fragment>',
        `#include <emissivemap_fragment>
        {
          float carGlowGate = clamp( uNightFactor * 1.15 + smoothstep( 0.15, 0.8, uCanyonBounceColor.r - uCanyonBounceColor.b * 0.5 ) * 0.45, 0.0, 1.0 );
          if ( vCarPart > 3.5 && vCarPart < 4.5 ) {
            totalEmissiveRadiance += vec3( 0.92, 0.96, 1.0 ) * ( uCarNightLights * 1.65 * carGlowGate );
          } else if ( vCarPart > 4.5 && vCarPart < 5.5 ) {
            totalEmissiveRadiance += vec3( 1.0, 0.06, 0.04 ) * ( uCarNightLights * 1.45 * carGlowGate );
          }
        }`,
      );
  };

  mat.customProgramCacheKey = () => 'sport-coupe-v2';
  mat.userData.analyticNightOptions = {
    streetScale: 1.08,
    storefrontScale: 1.0,
    distanceFade: false,
    distanceShrink: false,
  };
  return mat;
}
