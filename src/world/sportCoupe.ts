import * as THREE from 'three';
import { CITY_CONFIG } from '../config/cityConfig';
import { ANALYTIC_NIGHT_UNIFORMS, injectAnalyticNightLighting } from '../lighting/analyticNightLighting';
import { ensureSequentialIndex, stripHiddenBottomFaces } from './manhattan/geometryUtils';

/** Iconic NYC taxi yellow paint color (#F7B731). */
export const NYC_TAXI_YELLOW = 0xf7b731;

/** Curated bright sporty BMW-inspired metallic paint palette (avoids near-black in shaded canyons). */
export const SPORT_COUPE_PALETTE = [
  0xf2f4f7, // Alpine White
  0x2268cc, // Portimao Blue
  0xbec6cf, // Frozen Silver
  0xc0242c, // Melbourne Red
  0x1d7a5a, // Isle of Man Green
  0x7a838e, // Brooklyn Grey
  0x2a4578, // Tanzanite Metallic
] as const;

/** Shared sRGB-hex to linear paint conversion for static pool and wake-on-impact instances. */
export function createSportCoupePaintColor(colorHex: number): THREE.Color {
  return new THREE.Color(colorHex);
}

export const SPORT_COUPE_PART = {
  PAINT: 0,
  GLASS: 1,
  TRIM_TIRE: 2,
  ALLOY: 3,
  HEADLIGHT: 4,
  TAILLIGHT: 5,
  CALIPER: 6,
  INTERIOR: 7,
  GLASS_CLEAR: 8,
  CHROME: 9,
  BRAKE_ROTOR: 10,
  UNDERBODY: 11,
  // Per-corner hero GLB light slots (engine coordinates: FL = +X front, FR = -X front, etc.)
  HEADLIGHT_FL: 12,
  HEADLIGHT_FR: 13,
  TAILLIGHT_RL: 14,
  TAILLIGHT_RR: 15,
} as const;

export interface SportCoupeLightUniforms {
  uCarLightIntact: { value: THREE.Vector4 };
  uCarBrake: { value: number };
}

export interface HeroCarGlassMaterial extends THREE.MeshStandardMaterial {
  userData: {
    heroCarGlass?: boolean;
    [key: string]: unknown;
  };
}

export const SPORT_COUPE_UNIFORMS = {
  uCarMetallic: { value: CITY_CONFIG.streetscape.carMetallic },
  uCarPaintGloss: { value: CITY_CONFIG.streetscape.carPaintGloss },
  uCarGlassOpacity: { value: CITY_CONFIG.streetscape.carGlassOpacity },
  uCarNightLights: { value: CITY_CONFIG.streetscape.headlightIntensity },
  uCarFadeDistance: { value: CITY_CONFIG.streetscape.carFadeDistance },
};

export function updateSportCoupeUniforms(): void {
  SPORT_COUPE_UNIFORMS.uCarMetallic.value = CITY_CONFIG.streetscape.carMetallic;
  SPORT_COUPE_UNIFORMS.uCarPaintGloss.value = CITY_CONFIG.streetscape.carPaintGloss;
  SPORT_COUPE_UNIFORMS.uCarGlassOpacity.value = CITY_CONFIG.streetscape.carGlassOpacity;
  SPORT_COUPE_UNIFORMS.uCarNightLights.value = CITY_CONFIG.streetscape.headlightIntensity;
  SPORT_COUPE_UNIFORMS.uCarFadeDistance.value = CITY_CONFIG.streetscape.carFadeDistance;
}

interface TaggedPart {
  geom: THREE.BufferGeometry;
  partId: number;
  ao?: number;
  smooth?: boolean;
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
 * Computes semi-circular wheel-arch cutout lift along Z for the front (+1.38m)
 * and rear (-1.38m) axles so lower flanks arch cleanly over the tires.
 */
function archCutoutY(z: number, baseBot: number): number {
  const archR = 0.405;
  const archPeakY = 0.335 + archR; // ~0.74m arch lip apex
  for (const axleZ of [-1.38, 1.38]) {
    const dz = Math.abs(z - axleZ);
    if (dz < archR) {
      const h = Math.sqrt(Math.max(0, archR * archR - dz * dz));
      const y = 0.31 + h * 0.96;
      if (y > baseBot) return Math.min(archPeakY, y);
    }
  }
  return baseBot;
}

/**
 * Flared fender lip bulge around front and rear wheel arches.
 */
function fenderFlareX(z: number): number {
  let flare = 0;
  for (const axleZ of [-1.38, 1.38]) {
    const dz = Math.abs(z - axleZ);
    if (dz < 0.62) {
      const t = 1 - dz / 0.62;
      flare = Math.max(flare, t * t * 0.065);
    }
  }
  return flare;
}

interface BodyStation {
  z: number;
  halfWBot: number;
  halfWMid: number;
  halfWTop: number;
  yBot: number;
  yMid: number;
  yTop: number;
  crown: number;
}

/**
 * Splits vertices along styling creases (> ~36° angle) so curved hood/fender panels
 * stay silky smooth while beltline, hood edge, and bumper seams catch razor-crisp highlights.
 */
function applyCreasedNormals(geometry: THREE.BufferGeometry, creaseDeg = 36): THREE.BufferGeometry {
  const nonIdx = geometry.index ? geometry.toNonIndexed() : geometry.clone();
  const pos = nonIdx.getAttribute('position');
  const uv = nonIdx.getAttribute('uv');
  const triCount = Math.floor(pos.count / 3);

  const faceNormals: THREE.Vector3[] = new Array(triCount);
  const a = new THREE.Vector3();
  const b = new THREE.Vector3();
  const c = new THREE.Vector3();
  const ab = new THREE.Vector3();
  const ac = new THREE.Vector3();

  for (let t = 0; t < triCount; t++) {
    const i0 = t * 3;
    a.fromBufferAttribute(pos, i0);
    b.fromBufferAttribute(pos, i0 + 1);
    c.fromBufferAttribute(pos, i0 + 2);
    ab.subVectors(b, a);
    ac.subVectors(c, a);
    const n = new THREE.Vector3().crossVectors(ab, ac);
    if (n.lengthSq() > 1e-12) n.normalize();
    faceNormals[t] = n;
  }

  // Group triangles sharing identical quantized vertex position.
  const bucket = new Map<string, number[]>();
  const keyOf = (i: number) =>
    `${Math.round(pos.getX(i) * 500)},${Math.round(pos.getY(i) * 500)},${Math.round(pos.getZ(i) * 500)}`;
  for (let i = 0; i < pos.count; i++) {
    const k = keyOf(i);
    const list = bucket.get(k);
    if (list) list.push(Math.floor(i / 3));
    else bucket.set(k, [Math.floor(i / 3)]);
  }

  const cosThresh = Math.cos(THREE.MathUtils.degToRad(creaseDeg));
  const outNormals = new Float32Array(pos.count * 3);
  const acc = new THREE.Vector3();

  for (let i = 0; i < pos.count; i++) {
    const myTri = Math.floor(i / 3);
    const myN = faceNormals[myTri];
    acc.copy(myN);
    const neighbors = bucket.get(keyOf(i))!;
    for (let k = 0; k < neighbors.length; k++) {
      const nt = neighbors[k];
      if (nt === myTri) continue;
      const nn = faceNormals[nt];
      if (myN.dot(nn) >= cosThresh) {
        acc.add(nn);
      }
    }
    if (acc.lengthSq() > 1e-12) acc.normalize();
    outNormals[i * 3] = acc.x;
    outNormals[i * 3 + 1] = acc.y;
    outNormals[i * 3 + 2] = acc.z;
  }

  nonIdx.setAttribute('normal', new THREE.BufferAttribute(outNormals, 3));
  if (!uv) {
    nonIdx.setAttribute('uv', new THREE.BufferAttribute(new Float32Array(pos.count * 2), 2));
  }
  ensureSequentialIndex(nonIdx);
  geometry.dispose();
  return nonIdx;
}

/**
 * 16-station cross-section loft with tumblehome flanks, power-dome hood,
 * tapered nose/tail, real semi-circular wheel-arch cutouts, and creased normals.
 */
function makeSculptedBody(stations: BodyStation[], partId: number): TaggedPart {
  const ring = (s: BodyStation): Array<[number, number]> => {
    const flare = fenderFlareX(s.z);
    const archY = archCutoutY(s.z, s.yBot);
    const archMid = Math.max(s.yMid, archY + 0.03);
    return [
      [-(s.halfWBot + flare * 0.85), archY],
      [-(s.halfWMid + flare), archMid],
      [-s.halfWTop, s.yTop],
      [-s.halfWTop * 0.44, s.yTop + s.crown * 0.72], // hood crease / power dome edge
      [0, s.yTop + s.crown],
      [s.halfWTop * 0.44, s.yTop + s.crown * 0.72],
      [s.halfWTop, s.yTop],
      [s.halfWMid + flare, archMid],
      [s.halfWBot + flare * 0.85, archY],
    ];
  };

  const cols = 9;
  const rows = stations.length;
  const pos: number[] = [];
  const uvs: number[] = [];
  const idx: number[] = [];

  for (let r = 0; r < rows; r++) {
    const s = stations[r];
    const pts = ring(s);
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

  // Add crisp front & rear bumper caps.
  const makeCap = (s: BodyStation, flip: boolean): THREE.BufferGeometry => {
    const pts = ring(s);
    const shape = new THREE.Shape();
    shape.moveTo(pts[0][0], pts[0][1]);
    for (let i = 1; i < pts.length; i++) shape.lineTo(pts[i][0], pts[i][1]);
    shape.closePath();
    const cap = new THREE.ShapeGeometry(shape);
    if (flip) cap.rotateY(Math.PI);
    cap.translate(0, 0, s.z);
    ensureSequentialIndex(cap);
    return cap;
  };

  const combined = mergeRaw([g, makeCap(stations[rows - 1], false), makeCap(stations[0], true)]);
  const creased = applyCreasedNormals(combined, 38);
  return { geom: creased, partId, ao: 1.0 };
}

function mergeRaw(geoms: THREE.BufferGeometry[]): THREE.BufferGeometry {
  let tv = 0;
  let ti = 0;
  for (const g of geoms) {
    tv += g.attributes.position.count;
    ti += g.index ? g.index.count : g.attributes.position.count;
  }
  const pos = new Float32Array(tv * 3);
  const uv = new Float32Array(tv * 2);
  const idx = tv <= 65535 ? new Uint16Array(ti) : new Uint32Array(ti);
  let vo = 0;
  let io = 0;
  for (const g of geoms) {
    const c = g.attributes.position.count;
    pos.set(g.attributes.position.array as Float32Array, vo * 3);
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
  out.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
  return out;
}

/**
 * Closed recessed dark matte inner wheel-well tub (arched top liner + inner vertical backing
 * wall + front/rear vertical arch bulkheads) so zero daylight or road is ever visible through
 * the wheel arches from any angle—including drooping suspension or soft-body damage.
 */
function makeWheelWell(x: number, z: number, detailed = true): TaggedPart[] {
  const out: TaggedPart[] = [];
  const outerSign = x < 0 ? -1 : 1;
  const innerX = x - outerSign * 0.21;
  const archR = 0.40;
  const centerY = 0.335;
  const width = 0.36;

  const liner = new THREE.CylinderGeometry(archR, archR, width, detailed ? 14 : 10, 1, true, 0, Math.PI);
  liner.rotateZ(Math.PI / 2);
  liner.translate(x - outerSign * 0.04, centerY, z);
  out.push({ geom: liner, partId: SPORT_COUPE_PART.TRIM_TIRE, ao: 0.42 });

  // Inner vertical tub backing wall closing the arch completely from the opposite side
  out.push(makeBox(0.04, 0.48, 0.80, innerX, centerY + 0.16, z, SPORT_COUPE_PART.TRIM_TIRE, false, 0.35));

  if (detailed) {
    // Front & rear recessed arch bulkheads closing longitudinal sightlines into the bay
    out.push(makeBox(0.32, 0.36, 0.04, x - outerSign * 0.05, centerY + 0.12, z + 0.39, SPORT_COUPE_PART.TRIM_TIRE, false, 0.38));
    out.push(makeBox(0.32, 0.36, 0.04, x - outerSign * 0.05, centerY + 0.12, z - 0.39, SPORT_COUPE_PART.TRIM_TIRE, false, 0.38));
    // Upper wheel-well ceiling slab
    out.push(makeBox(0.34, 0.04, 0.78, x - outerSign * 0.05, centerY + 0.39, z, SPORT_COUPE_PART.TRIM_TIRE, false, 0.36));
  }

  return out;
}

/**
 * Full closed mechanical underbody (-Y faces) for the player BMW coupe:
 * - Matte-dark chassis floorpan / aero undertray sealing front splitter -> rear diffuser
 * - Central driveshaft tunnel + metallic dual exhaust pipes & twin rear mufflers
 * - Front metallic engine skid plate / oil sump
 * - Rear differential housing + lower control arms / subframe bars bridging to all 4 hubs
 */
function buildPlayerUnderbodyParts(): TaggedPart[] {
  const out: TaggedPart[] = [];
  out.push(makeBox(1.52, 0.045, 2.02, 0, 0.23, 0.0, SPORT_COUPE_PART.TRIM_TIRE, false, 0.42));
  out.push(makeBox(1.16, 0.045, 1.32, 0, 0.24, 1.64, SPORT_COUPE_PART.TRIM_TIRE, false, 0.40));
  out.push(makeBox(1.18, 0.045, 1.32, 0, 0.24, -1.64, SPORT_COUPE_PART.TRIM_TIRE, false, 0.40));
  // Central driveshaft tunnel
  out.push(makeBox(0.30, 0.09, 2.45, 0, 0.215, -0.05, SPORT_COUPE_PART.TRIM_TIRE, false, 0.48));
  // Front metallic engine skid plate / oil sump
  out.push(makeBox(0.76, 0.045, 0.78, 0, 0.21, 1.48, SPORT_COUPE_PART.ALLOY, false, 0.65));
  // Dual metallic exhaust pipes running from front sump to twin rear mufflers -> tips
  for (const sx of [-0.14, 0.14]) {
    const pipe = new THREE.CylinderGeometry(0.032, 0.032, 2.85, 8);
    pipe.rotateX(Math.PI / 2);
    pipe.translate(sx, 0.195, -0.15);
    out.push({ geom: pipe, partId: SPORT_COUPE_PART.ALLOY, ao: 0.78 });
  }
  // Twin rear mufflers bridging cleanly into quad rear exhaust tips
  for (const sx of [-0.44, 0.44]) {
    out.push(makeBox(0.28, 0.11, 0.46, sx, 0.23, -1.96, SPORT_COUPE_PART.ALLOY, false, 0.72));
    out.push(makeBox(0.32, 0.045, 0.06, sx * 0.6, 0.20, -1.62, SPORT_COUPE_PART.ALLOY, false, 0.72));
  }
  // Rear differential housing (chunky dark alloy pumpkin at rear axle)
  out.push(makeBox(0.30, 0.17, 0.28, 0, 0.24, -1.38, SPORT_COUPE_PART.ALLOY, false, 0.58));
  // Front & rear lower control-arm / subframe bars bridging toward the 4 wheel hubs
  for (const axleZ of [1.38, -1.38]) {
    out.push(makeBox(1.48, 0.055, 0.12, 0, 0.24, axleZ, SPORT_COUPE_PART.TRIM_TIRE, false, 0.45));
    for (const sx of [-1, 1]) {
      out.push(makeBox(0.46, 0.04, 0.08, sx * 0.58, 0.235, axleZ + (axleZ > 0 ? -0.12 : 0.12), SPORT_COUPE_PART.TRIM_TIRE, false, 0.50));
    }
  }
  return out;
}

/** Lightweight closed underbody (~60 tris) for parked BMWs so flipped cars never look hollow. */
function buildParkedUnderbodyParts(): TaggedPart[] {
  const out: TaggedPart[] = [];
  out.push(makeBox(1.52, 0.045, 2.02, 0, 0.23, 0.0, SPORT_COUPE_PART.TRIM_TIRE, false, 0.42));
  out.push(makeBox(1.16, 0.045, 1.32, 0, 0.24, 1.64, SPORT_COUPE_PART.TRIM_TIRE, false, 0.40));
  out.push(makeBox(1.18, 0.045, 1.32, 0, 0.24, -1.64, SPORT_COUPE_PART.TRIM_TIRE, false, 0.40));
  out.push(makeBox(0.34, 0.04, 2.80, 0, 0.20, -0.25, SPORT_COUPE_PART.ALLOY, false, 0.62));
  out.push(makeBox(0.30, 0.12, 0.26, 0, 0.23, -1.38, SPORT_COUPE_PART.ALLOY, false, 0.55));
  return out;
}

/** Sloped pillar strut between two 3D points (A, B, and Hofmeister-kink C pillars). */
function makePillarStrut(
  p0: [number, number, number],
  p1: [number, number, number],
  w: number,
  d: number,
  partId: number,
): TaggedPart {
  const v0 = new THREE.Vector3(...p0);
  const v1 = new THREE.Vector3(...p1);
  const len = v0.distanceTo(v1);
  const g = new THREE.BoxGeometry(w, len, d);
  const dir = new THREE.Vector3().subVectors(v1, v0).normalize();
  const q = new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(0, 1, 0), dir);
  g.applyQuaternion(q);
  const mid = new THREE.Vector3().addVectors(v0, v1).multiplyScalar(0.5);
  g.translate(mid.x, mid.y, mid.z);
  return { geom: g, partId, ao: 1.0 };
}

/** 20-segment sporty wheel with twin-5-spoke alloy rim, brake rotor, and red brake caliper. */
function makeSportWheel(x: number, z: number, radius = 0.335, width = 0.25, outerSignOverride?: number): TaggedPart[] {
  const out: TaggedPart[] = [];
  const segs = 20;
  const outerSign = outerSignOverride ?? (x < 0 ? -1 : 1);
  const innerSign = -outerSign;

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
  out.push({ geom: tire, partId: SPORT_COUPE_PART.TRIM_TIRE, ao: 0.76 });

  const faceX = x + outerSign * (width * 0.5 + 0.008);

  const rotor = new THREE.CircleGeometry(radius * 0.52, 14);
  rotor.rotateY(outerSign < 0 ? -Math.PI / 2 : Math.PI / 2);
  rotor.translate(faceX - outerSign * 0.014, radius, z);
  out.push({ geom: rotor, partId: SPORT_COUPE_PART.TRIM_TIRE, ao: 0.92 });

  // Red brake caliper accent.
  out.push(
    makeBox(0.032, 0.135, 0.078, faceX - outerSign * 0.008, radius + 0.045, z + 0.095, SPORT_COUPE_PART.CALIPER, false, 1.0),
  );

  // Outer rim barrel lip.
  const rimRing = new THREE.RingGeometry(radius * 0.57, radius * 0.70, 20);
  rimRing.rotateY(outerSign < 0 ? -Math.PI / 2 : Math.PI / 2);
  rimRing.translate(faceX + outerSign * 0.002, radius, z);
  out.push({ geom: rimRing, partId: SPORT_COUPE_PART.ALLOY, ao: 1.0 });

  // Center hub cap.
  const hub = new THREE.CircleGeometry(radius * 0.16, 10);
  hub.rotateY(outerSign < 0 ? -Math.PI / 2 : Math.PI / 2);
  hub.translate(faceX + outerSign * 0.007, radius, z);
  out.push({ geom: hub, partId: SPORT_COUPE_PART.ALLOY, ao: 1.0 });

  // 5 sporty twin-spoke alloy blades (10 spokes).
  for (let s = 0; s < 5; s++) {
    const baseAngle = (s / 5) * Math.PI * 2;
    for (const off of [-0.14, 0.14]) {
      const ang = baseAngle + off;
      const spoke = new THREE.BoxGeometry(0.018, radius * 0.44, 0.025);
      spoke.rotateX(ang);
      spoke.translate(faceX + outerSign * 0.003, radius + Math.cos(ang) * radius * 0.37, z + Math.sin(ang) * radius * 0.37);
      out.push({ geom: spoke, partId: SPORT_COUPE_PART.ALLOY, ao: 1.0 });
    }
  }

  return out;
}

function makeExhaustTip(x: number, y: number, z: number): TaggedPart {
  const tip = new THREE.CylinderGeometry(0.044, 0.048, 0.12, 10, 1, true);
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
      const yAo = 0.80 + 0.20 * Math.max(0, Math.min(1, y / 0.52));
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
 * Rebuilt procedural BMW M4-inspired coupe geometry:
 * - 16-station curved tumblehome loft with real semi-circular wheel-arch cutouts & creased normals
 * - Recessed inner wheel-well liners + flared fender lips
 * - Distinct painted A/C pillars (Hofmeister kink), thin black B-pillars, curved roof skin
 * - Dark cabin interior tub + 2 seat silhouettes behind reflective Fresnel glass
 * - Recessed twin kidney grilles, dual-angel-eye LED headlights, L-taillights, quad exhausts
 */
export function createSportCoupeGeometry(): THREE.BufferGeometry {
  const parts: TaggedPart[] = [];

  // 1. Sculpted 16-station body loft with wheel-arch cutouts & crisp creased normals.
  parts.push(
    makeSculptedBody(
      [
        { z: -2.32, halfWBot: 0.78, halfWMid: 0.85, halfWTop: 0.74, yBot: 0.27, yMid: 0.56, yTop: 0.85, crown: 0.03 },
        { z: -2.20, halfWBot: 0.84, halfWMid: 0.91, halfWTop: 0.80, yBot: 0.26, yMid: 0.60, yTop: 0.95, crown: 0.045 }, // integrated ducktail lip
        { z: -1.96, halfWBot: 0.86, halfWMid: 0.92, halfWTop: 0.82, yBot: 0.25, yMid: 0.61, yTop: 0.92, crown: 0.035 }, // trunk deck dip
        { z: -1.68, halfWBot: 0.88, halfWMid: 0.93, halfWTop: 0.84, yBot: 0.25, yMid: 0.62, yTop: 0.93, crown: 0.03 },
        { z: -1.38, halfWBot: 0.88, halfWMid: 0.93, halfWTop: 0.84, yBot: 0.25, yMid: 0.63, yTop: 0.93, crown: 0.03 }, // rear arch apex
        { z: -1.04, halfWBot: 0.87, halfWMid: 0.92, halfWTop: 0.84, yBot: 0.24, yMid: 0.61, yTop: 0.92, crown: 0.025 },
        { z: -0.68, halfWBot: 0.85, halfWMid: 0.90, halfWTop: 0.83, yBot: 0.24, yMid: 0.59, yTop: 0.90, crown: 0.025 },
        { z:  0.00, halfWBot: 0.84, halfWMid: 0.89, halfWTop: 0.82, yBot: 0.24, yMid: 0.58, yTop: 0.89, crown: 0.025 }, // waist
        { z:  0.64, halfWBot: 0.85, halfWMid: 0.90, halfWTop: 0.82, yBot: 0.24, yMid: 0.58, yTop: 0.89, crown: 0.035 }, // cowl base
        { z:  0.96, halfWBot: 0.86, halfWMid: 0.91, halfWTop: 0.83, yBot: 0.24, yMid: 0.57, yTop: 0.86, crown: 0.055 }, // hood power dome start
        { z:  1.38, halfWBot: 0.88, halfWMid: 0.92, halfWTop: 0.83, yBot: 0.25, yMid: 0.56, yTop: 0.82, crown: 0.065 }, // front arch apex + dome peak
        { z:  1.72, halfWBot: 0.87, halfWMid: 0.91, halfWTop: 0.81, yBot: 0.25, yMid: 0.53, yTop: 0.76, crown: 0.055 },
        { z:  1.98, halfWBot: 0.84, halfWMid: 0.89, halfWTop: 0.78, yBot: 0.24, yMid: 0.50, yTop: 0.70, crown: 0.04 },
        { z:  2.18, halfWBot: 0.79, halfWMid: 0.84, halfWTop: 0.72, yBot: 0.24, yMid: 0.46, yTop: 0.63, crown: 0.025 },
        { z:  2.30, halfWBot: 0.71, halfWMid: 0.78, halfWTop: 0.65, yBot: 0.25, yMid: 0.44, yTop: 0.57, crown: 0.015 },
        { z:  2.34, halfWBot: 0.66, halfWMid: 0.73, halfWTop: 0.60, yBot: 0.26, yMid: 0.42, yTop: 0.54, crown: 0.01 },
      ],
      SPORT_COUPE_PART.PAINT,
    ),
  );

  // 2. Closed dark recessed inner wheel wells inside all 4 arch cutouts + lightweight sealed underbody.
  parts.push(...makeWheelWell(-0.88,  1.38, false));
  parts.push(...makeWheelWell( 0.88,  1.38, false));
  parts.push(...makeWheelWell(-0.88, -1.38, false));
  parts.push(...makeWheelWell( 0.88, -1.38, false));
  parts.push(...buildParkedUnderbodyParts());

  // 3. Dark cabin interior tub + 2 sculpted bucket seat silhouettes with headrests.
  parts.push(makeBox(1.42, 0.22, 1.85, 0, 0.90, -0.32, SPORT_COUPE_PART.INTERIOR, true, 0.75));
  for (const sx of [-0.36, 0.36]) {
    parts.push(makeBox(0.42, 0.34, 0.14, sx, 1.06, -0.45, SPORT_COUPE_PART.INTERIOR, false, 0.85, -0.18)); // backrest
    parts.push(makeBox(0.20, 0.15, 0.10, sx, 1.26, -0.51, SPORT_COUPE_PART.INTERIOR, false, 0.9, -0.12));  // headrest
  }
  // Dashboard brow visible through windshield.
  parts.push(makeBox(1.36, 0.16, 0.38, 0, 0.96, 0.58, SPORT_COUPE_PART.INTERIOR, false, 0.82));

  // 4. Curved painted roof panel (sits crisply atop the pillars).
  parts.push(makeBox(1.32, 0.055, 1.06, 0, 1.355, -0.26, SPORT_COUPE_PART.PAINT, false, 1.0));
  parts.push(makeBox(1.30, 0.032, 0.18, 0, 1.345,  0.30, SPORT_COUPE_PART.PAINT, false, 1.0, 0.18));
  parts.push(makeBox(1.30, 0.032, 0.20, 0, 1.335, -0.82, SPORT_COUPE_PART.PAINT, false, 1.0, -0.22));

  // 5. Distinct painted A-pillars, thin matte-black B-pillars, and flush sculpted C-pillars (zero protruding fin).
  for (const sx of [-1, 1]) {
    parts.push(makePillarStrut([sx * 0.78, 0.885, 0.68], [sx * 0.63, 1.335, 0.28], 0.062, 0.075, SPORT_COUPE_PART.PAINT));
    parts.push(makePillarStrut([sx * 0.78, 0.895, -0.26], [sx * 0.63, 1.335, -0.24], 0.042, 0.065, SPORT_COUPE_PART.TRIM_TIRE));
    parts.push(makePillarStrut([sx * 0.78, 0.92, -1.40], [sx * 0.63, 1.33, -0.78], 0.068, 0.11, SPORT_COUPE_PART.PAINT));
    // Thin black window beltline trim strip.
    parts.push(makeBox(0.032, 0.028, 1.98, sx * 0.80, 0.91, -0.18, SPORT_COUPE_PART.TRIM_TIRE, false, 0.85));
  }

  // 6. Recessed highly reflective glazing (windshield, fastback rear glass, and side windows).
  parts.push(makeBox(1.36, 0.68, 0.035, 0, 1.12, 0.56, SPORT_COUPE_PART.GLASS, false, 1.0, -0.92)); // windshield
  parts.push(makeBox(1.32, 0.74, 0.035, 0, 1.13, -1.16, SPORT_COUPE_PART.GLASS, false, 1.0, 1.02)); // fastback rear
  for (const sx of [-1, 1]) {
    parts.push(makeBox(0.025, 0.42, 1.44, sx * 0.71, 1.12, -0.24, SPORT_COUPE_PART.GLASS, false, 1.0, 0, 0, sx * 0.28));
  }

  // 7. Continuous lower side skirts (bottom faces preserved) & front splitter + side brake ducts.
  parts.push(makeBox(0.12, 0.09, 1.98, -0.88, 0.24, 0.0, SPORT_COUPE_PART.TRIM_TIRE, false, 0.72));
  parts.push(makeBox(0.12, 0.09, 1.98,  0.88, 0.24, 0.0, SPORT_COUPE_PART.TRIM_TIRE, false, 0.72));
  parts.push(makeBox(1.52, 0.048, 0.12, 0, 0.25, 2.31, SPORT_COUPE_PART.TRIM_TIRE, true, 0.7));
  for (const sx of [-0.56, 0.56]) {
    parts.push(makeBox(0.32, 0.14, 0.06, sx, 0.33, 2.29, SPORT_COUPE_PART.TRIM_TIRE, true, 0.65));
  }

  // 8. Front recessed twin kidney grilles + chrome/alloy surround frames.
  for (const sx of [-0.22, 0.22]) {
    parts.push(makeBox(0.33, 0.22, 0.035, sx, 0.46, 2.33, SPORT_COUPE_PART.ALLOY, false, 1.0));
    parts.push(makeBox(0.27, 0.17, 0.045, sx, 0.46, 2.34, SPORT_COUPE_PART.TRIM_TIRE, false, 0.55));
  }

  // 9. Recessed angled dual-angel-eye LED headlights (+Z) & wide wrap-around L-taillights (-Z).
  for (const sx of [-1, 1]) {
    parts.push(makeBox(0.34, 0.09, 0.055, sx * 0.57, 0.56, 2.27, SPORT_COUPE_PART.TRIM_TIRE, false, 0.8, 0, sx * 0.22));
    // Twin angel-eye DRL rings/pods inside headlight housing.
    parts.push(makeBox(0.105, 0.055, 0.06, sx * 0.51, 0.56, 2.285, SPORT_COUPE_PART.HEADLIGHT, false, 1.0, 0, sx * 0.22));
    parts.push(makeBox(0.105, 0.055, 0.06, sx * 0.64, 0.56, 2.265, SPORT_COUPE_PART.HEADLIGHT, false, 1.0, 0, sx * 0.22));
    // Wrap-around L-shaped LED taillight bar.
    parts.push(makeBox(0.42, 0.072, 0.055, sx * 0.57, 0.72, -2.30, SPORT_COUPE_PART.TAILLIGHT, false, 1.0, 0, sx * -0.15));
    parts.push(makeBox(0.08, 0.095, 0.055, sx * 0.74, 0.69, -2.27, SPORT_COUPE_PART.TAILLIGHT, false, 1.0, 0, sx * -0.25));
  }

  // 10. Recessed rear diffuser + flush quad chrome exhaust tips.
  parts.push(makeBox(1.48, 0.14, 0.075, 0, 0.30, -2.30, SPORT_COUPE_PART.TRIM_TIRE, true, 0.65));
  parts.push(makeExhaustTip(-0.52, 0.29, -2.34));
  parts.push(makeExhaustTip(-0.40, 0.29, -2.34));
  parts.push(makeExhaustTip( 0.40, 0.29, -2.34));
  parts.push(makeExhaustTip( 0.52, 0.29, -2.34));

  // 11. Tapered aerodynamic side mirrors on thin angled stalks.
  for (const sx of [-1, 1]) {
    parts.push(makePillarStrut([sx * 0.81, 0.90, 0.52], [sx * 0.94, 0.96, 0.50], 0.032, 0.055, SPORT_COUPE_PART.TRIM_TIRE));
    parts.push(makeBox(0.18, 0.075, 0.12, sx * 0.98, 0.96, 0.50, SPORT_COUPE_PART.PAINT, false, 1.0, 0, sx * -0.18));
  }

  // 12. Four 20-segment sporty wheels with twin-5-spoke alloy rims & red calipers flush in the flared arches.
  parts.push(...makeSportWheel(-0.90,  1.38));
  parts.push(...makeSportWheel( 0.90,  1.38));
  parts.push(...makeSportWheel(-0.90, -1.38));
  parts.push(...makeSportWheel( 0.90, -1.38));

  return mergeTaggedParts(parts);
}

export interface SplitSportCoupeWheel {
  spin: THREE.BufferGeometry;
  caliper: THREE.BufferGeometry;
  x: number;
  z: number;
  outerSign: number;
  isRear: boolean;
}

export interface SplitSportCoupeGeometries {
  chassis: THREE.BufferGeometry;
  wheels: SplitSportCoupeWheel[];
}

/** Split wheel assembly centered at (0,0,0) axle: spinning tyre/rim/rotor + stationary caliper. */
function makeSplitWheel(x: number, z: number, radius = 0.335, width = 0.25): SplitSportCoupeWheel {
  const outerSign = x < 0 ? -1 : 1;
  // Pass explicit outerSign so RHS (-X) wheels never invert rim/sidewall/caliper!
  const parts = makeSportWheel(0, 0, radius, width, outerSign);
  // Shift vertically down by radius so geometric axle sits at exact (0, 0, 0)
  const spinParts: TaggedPart[] = [];
  const caliperParts: TaggedPart[] = [];
  for (const p of parts) {
    // makeSportWheel placed tire at x=0, y=radius, z=0 -> translate by -radius on Y
    p.geom.translate(0, -radius, 0);
    if (p.partId === SPORT_COUPE_PART.CALIPER) {
      caliperParts.push(p);
    } else {
      spinParts.push(p);
    }
  }
  return {
    spin: mergeTaggedParts(spinParts),
    caliper: mergeTaggedParts(caliperParts),
    x,
    z,
    outerSign,
    isRear: z < 0,
  };
}

/**
 * Generates the exact same sculpted BMW coupe split into a chassis mesh plus
 * 4 independent 2-node wheels (hub/caliper + spinning tyre/rim/rotor).
 * Reuses the identical `createSportCoupeMaterial()` (+0 shader programs).
 */
export function createSportCoupeGeometrySplit(): SplitSportCoupeGeometries {
  return {
    chassis: mergeTaggedParts(buildChassisPartsOnly()),
    wheels: [
      makeSplitWheel(-0.90,  1.38), // FR (-X right, +Z front)
      makeSplitWheel( 0.90,  1.38), // FL (+X left, +Z front)
      makeSplitWheel(-0.90, -1.38), // RR
      makeSplitWheel( 0.90, -1.38), // RL
    ],
  };
}

function buildChassisPartsOnly(): TaggedPart[] {
  const parts: TaggedPart[] = [];

  parts.push(
    makeSculptedBody(
      [
        { z: -2.32, halfWBot: 0.72, halfWMid: 0.79, halfWTop: 0.69, yBot: 0.28, yMid: 0.56, yTop: 0.79, crown: 0.02 },
        { z: -2.18, halfWBot: 0.80, halfWMid: 0.86, halfWTop: 0.76, yBot: 0.26, yMid: 0.58, yTop: 0.84, crown: 0.03 },
        { z: -1.88, halfWBot: 0.86, halfWMid: 0.91, halfWTop: 0.81, yBot: 0.25, yMid: 0.60, yTop: 0.88, crown: 0.04 },
        { z: -1.38, halfWBot: 0.88, halfWMid: 0.93, halfWTop: 0.82, yBot: 0.24, yMid: 0.62, yTop: 0.91, crown: 0.04 },
        { z: -0.92, halfWBot: 0.87, halfWMid: 0.92, halfWTop: 0.82, yBot: 0.24, yMid: 0.62, yTop: 0.92, crown: 0.03 },
        { z: -0.35, halfWBot: 0.86, halfWMid: 0.91, halfWTop: 0.82, yBot: 0.24, yMid: 0.61, yTop: 0.91, crown: 0.02 },
        { z:  0.25, halfWBot: 0.86, halfWMid: 0.91, halfWTop: 0.82, yBot: 0.24, yMid: 0.60, yTop: 0.90, crown: 0.03 },
        { z:  0.65, halfWBot: 0.86, halfWMid: 0.91, halfWTop: 0.83, yBot: 0.24, yMid: 0.59, yTop: 0.89, crown: 0.04 },
        { z:  0.96, halfWBot: 0.86, halfWMid: 0.91, halfWTop: 0.83, yBot: 0.24, yMid: 0.57, yTop: 0.86, crown: 0.055 },
        { z:  1.38, halfWBot: 0.88, halfWMid: 0.92, halfWTop: 0.83, yBot: 0.25, yMid: 0.56, yTop: 0.82, crown: 0.065 },
        { z:  1.72, halfWBot: 0.87, halfWMid: 0.91, halfWTop: 0.81, yBot: 0.25, yMid: 0.53, yTop: 0.76, crown: 0.055 },
        { z:  1.98, halfWBot: 0.84, halfWMid: 0.89, halfWTop: 0.78, yBot: 0.24, yMid: 0.50, yTop: 0.70, crown: 0.04 },
        { z:  2.18, halfWBot: 0.79, halfWMid: 0.84, halfWTop: 0.72, yBot: 0.24, yMid: 0.46, yTop: 0.63, crown: 0.025 },
        { z:  2.30, halfWBot: 0.71, halfWMid: 0.78, halfWTop: 0.65, yBot: 0.25, yMid: 0.44, yTop: 0.57, crown: 0.015 },
        { z:  2.34, halfWBot: 0.66, halfWMid: 0.73, halfWTop: 0.60, yBot: 0.26, yMid: 0.42, yTop: 0.54, crown: 0.01 },
      ],
      SPORT_COUPE_PART.PAINT,
    ),
  );

  parts.push(...makeWheelWell(-0.88,  1.38, true));
  parts.push(...makeWheelWell( 0.88,  1.38, true));
  parts.push(...makeWheelWell(-0.88, -1.38, true));
  parts.push(...makeWheelWell( 0.88, -1.38, true));
  parts.push(...buildPlayerUnderbodyParts());

  parts.push(makeBox(1.42, 0.22, 1.85, 0, 0.90, -0.32, SPORT_COUPE_PART.INTERIOR, true, 0.75));
  for (const sx of [-0.36, 0.36]) {
    parts.push(makeBox(0.42, 0.34, 0.14, sx, 1.06, -0.45, SPORT_COUPE_PART.INTERIOR, false, 0.85, -0.18));
    parts.push(makeBox(0.20, 0.15, 0.10, sx, 1.26, -0.51, SPORT_COUPE_PART.INTERIOR, false, 0.9, -0.12));
  }
  parts.push(makeBox(1.36, 0.16, 0.38, 0, 0.96, 0.58, SPORT_COUPE_PART.INTERIOR, false, 0.82));

  parts.push(makeBox(1.32, 0.055, 1.06, 0, 1.355, -0.26, SPORT_COUPE_PART.PAINT, false, 1.0));
  parts.push(makeBox(1.30, 0.032, 0.18, 0, 1.345,  0.30, SPORT_COUPE_PART.PAINT, false, 1.0, 0.18));
  parts.push(makeBox(1.30, 0.032, 0.20, 0, 1.335, -0.82, SPORT_COUPE_PART.PAINT, false, 1.0, -0.22));

  for (const sx of [-1, 1]) {
    parts.push(makePillarStrut([sx * 0.78, 0.885, 0.68], [sx * 0.63, 1.335, 0.28], 0.062, 0.075, SPORT_COUPE_PART.PAINT));
    parts.push(makePillarStrut([sx * 0.78, 0.895, -0.26], [sx * 0.63, 1.335, -0.24], 0.042, 0.065, SPORT_COUPE_PART.TRIM_TIRE));
    parts.push(makePillarStrut([sx * 0.78, 0.92, -1.40], [sx * 0.63, 1.33, -0.78], 0.068, 0.11, SPORT_COUPE_PART.PAINT));
    parts.push(makeBox(0.032, 0.028, 1.98, sx * 0.80, 0.91, -0.18, SPORT_COUPE_PART.TRIM_TIRE, false, 0.85));
  }

  parts.push(makeBox(1.36, 0.68, 0.035, 0, 1.12, 0.56, SPORT_COUPE_PART.GLASS, false, 1.0, -0.92));
  parts.push(makeBox(1.32, 0.74, 0.035, 0, 1.13, -1.16, SPORT_COUPE_PART.GLASS, false, 1.0, 1.02));
  for (const sx of [-1, 1]) {
    parts.push(makeBox(0.025, 0.42, 1.44, sx * 0.71, 1.12, -0.24, SPORT_COUPE_PART.GLASS, false, 1.0, 0, 0, sx * 0.28));
  }

  parts.push(makeBox(0.12, 0.09, 1.98, -0.88, 0.24, 0.0, SPORT_COUPE_PART.TRIM_TIRE, false, 0.72));
  parts.push(makeBox(0.12, 0.09, 1.98,  0.88, 0.24, 0.0, SPORT_COUPE_PART.TRIM_TIRE, false, 0.72));
  parts.push(makeBox(1.52, 0.048, 0.12, 0, 0.25, 2.31, SPORT_COUPE_PART.TRIM_TIRE, true, 0.7));
  for (const sx of [-0.56, 0.56]) {
    parts.push(makeBox(0.32, 0.14, 0.06, sx, 0.33, 2.29, SPORT_COUPE_PART.TRIM_TIRE, true, 0.65));
  }

  for (const sx of [-0.20, 0.20]) {
    parts.push(makeBox(0.28, 0.22, 0.04, sx, 0.43, 2.325, SPORT_COUPE_PART.ALLOY, false, 0.95));
    parts.push(makeBox(0.23, 0.18, 0.045, sx, 0.43, 2.33, SPORT_COUPE_PART.TRIM_TIRE, false, 0.6));
  }

  for (const sx of [-0.58, 0.58]) {
    parts.push(makeBox(0.34, 0.08, 0.055, sx, 0.55, 2.28, SPORT_COUPE_PART.TRIM_TIRE, false, 0.75, 0, sx * 0.18));
    parts.push(makeBox(0.30, 0.045, 0.04, sx, 0.55, 2.30, SPORT_COUPE_PART.HEADLIGHT, false, 1.0, 0, sx * 0.18));
  }

  parts.push(makeBox(0.14, 0.025, 0.045, -0.82, 0.92, 0.58, SPORT_COUPE_PART.TRIM_TIRE, false, 0.7));
  parts.push(makeBox(0.14, 0.025, 0.045,  0.82, 0.92, 0.58, SPORT_COUPE_PART.TRIM_TIRE, false, 0.7));
  parts.push(makeBox(0.16, 0.075, 0.11, -0.92, 0.95, 0.56, SPORT_COUPE_PART.PAINT, false, 1.0));
  parts.push(makeBox(0.16, 0.075, 0.11,  0.92, 0.95, 0.56, SPORT_COUPE_PART.PAINT, false, 1.0));

  parts.push(makeBox(1.30, 0.048, 0.11, 0, 0.84, -2.23, SPORT_COUPE_PART.PAINT, false, 1.0, 0.22));
  parts.push(makeBox(1.38, 0.13, 0.08, 0, 0.30, -2.30, SPORT_COUPE_PART.TRIM_TIRE, true, 0.65));
  for (const sx of [-0.55, -0.43, 0.43, 0.55]) {
    const tip = new THREE.CylinderGeometry(0.040, 0.040, 0.09, 10);
    tip.rotateX(Math.PI / 2);
    tip.translate(sx, 0.30, -2.33);
    parts.push({ geom: tip, partId: SPORT_COUPE_PART.ALLOY, ao: 0.95 });
  }
  for (const sx of [-0.58, 0.58]) {
    parts.push(makeBox(0.36, 0.075, 0.04, sx, 0.66, -2.29, SPORT_COUPE_PART.TAILLIGHT, false, 1.0));
    parts.push(makeBox(0.10, 0.045, 0.06, sx + Math.sign(sx) * 0.15, 0.68, -2.26, SPORT_COUPE_PART.TAILLIGHT, false, 1.0));
  }

  return parts;
}

/**
 * Single shared multi-part PBR material (`sport-coupe-v3`) with crisp metallic clearcoat,
 * bright Fresnel sky-reflective glazing over dark interior silhouettes, matte trim/rubber,
 * bright twin-spoke alloys, red calipers, and night/Golden-Hour HDR LED lamps.
 */
export function createSportCoupeMaterial(): THREE.MeshStandardMaterial {
  const mat = new THREE.MeshStandardMaterial({
    // Per-car paint is supplied by instanceColor in both static and dynamic paths.
    // Keeping the material white prevents the hero's default blue from tinting parked cars.
    color: 0xffffff,
    roughness: 0.24,
    metalness: 0.48,
    vertexColors: true,
    envMapIntensity: 1.32,
  });
  const lightUniforms: SportCoupeLightUniforms = {
    uCarLightIntact: { value: new THREE.Vector4(1, 1, 1, 1) },
    uCarBrake: { value: 0 },
  };
  mat.userData.carLightUniforms = lightUniforms;
  // Parked coupes implement their own opaque 120–160m scale fade below. Keep
  // this material out of the generic fragment-dither wrapper so pooled static
  // cars and wake-on-impact meshes compile and render through the same shader.
  mat.userData.handlesDistanceFade = true;

  injectAnalyticNightLighting(mat, {
    streetScale: 0.72,
    storefrontScale: 0.65,
    distanceFade: false,
    distanceShrink: false,
  });

  const baseOnBeforeCompile = mat.onBeforeCompile;
  mat.onBeforeCompile = (shader, renderer) => {
    baseOnBeforeCompile(shader, renderer);
    shader.uniforms.uCarMetallic = SPORT_COUPE_UNIFORMS.uCarMetallic;
    shader.uniforms.uCarPaintGloss = SPORT_COUPE_UNIFORMS.uCarPaintGloss;
    shader.uniforms.uCarNightLights = SPORT_COUPE_UNIFORMS.uCarNightLights;
    shader.uniforms.uCarFadeDistance = SPORT_COUPE_UNIFORMS.uCarFadeDistance;
    shader.uniforms.uRigidLodFade = ANALYTIC_NIGHT_UNIFORMS.uRigidLodFade;
    shader.uniforms.uCarLightIntact = lightUniforms.uCarLightIntact;
    shader.uniforms.uCarBrake = lightUniforms.uCarBrake;

    shader.vertexShader = shader.vertexShader
      .replace(
        '#include <common>',
        `#include <common>
        attribute float aCarPart;
        uniform float uCarFadeDistance;
        varying float vCarPart;
        varying float vCarOriginDist;
        varying vec3 vCarLocalPos;
        varying vec3 vCarLocalNormal;`,
      )
      .replace(
        '#include <begin_vertex>',
        `#include <begin_vertex>
        vCarPart = aCarPart;
        vCarLocalPos = position;
        vCarLocalNormal = normal;
        {
          vec3 carOrigin;
          #ifdef USE_INSTANCING
            carOrigin = ( modelMatrix * vec4( instanceMatrix[3].xyz, 1.0 ) ).xyz;
          #else
            carOrigin = ( modelMatrix * vec4( 0.0, 0.0, 0.0, 1.0 ) ).xyz;
          #endif
          float carDist = length( carOrigin - uGameplayCameraPos );
          vCarOriginDist = carDist;
          if ( uRigidLodFade < 0.5 ) {
            float carScale = 1.0 - smoothstep( max( 20.0, uCarFadeDistance - 40.0 ), uCarFadeDistance, carDist );
            transformed *= carScale;
          }
        }`,
      );

    shader.fragmentShader = shader.fragmentShader
      .replace(
        '#include <common>',
        `#include <common>
        uniform float uCarMetallic;
        uniform float uCarPaintGloss;
        uniform float uCarNightLights;
        uniform float uCarFadeDistance;
        uniform vec4 uCarLightIntact;
        uniform float uCarBrake;
        varying float vCarPart;
        varying float vCarOriginDist;
        varying vec3 vCarLocalPos;
        varying vec3 vCarLocalNormal;

        // Crisp procedural NYC Empire Gold license plate inside the rear pocket (0 extra textures/calls).
        vec3 evalNycLicensePlate(vec2 uv) {
          vec3 bg = vec3(0.76, 0.54, 0.08);       // classic Empire Gold
          vec3 navy = vec3(0.03, 0.06, 0.16);     // deep navy border/text
          float borderX = step(uv.x, 0.04) + step(0.96, uv.x);
          float borderY = step(uv.y, 0.08) + step(0.92, uv.y);
          float border = clamp(borderX + borderY, 0.0, 1.0);
          // Navy top/bottom header bands ("NEW YORK" / "EMPIRE STATE")
          float topBand = step(0.74, uv.y) * step(0.08, uv.x) * step(uv.x, 0.92);
          float botBand = step(uv.y, 0.22) * step(0.18, uv.x) * step(uv.x, 0.82);
          // Crisp stylized stamped plate characters: 3 + dash + 4 glyphs
          float glyph = 0.0;
          if (uv.y > 0.28 && uv.y < 0.68 && uv.x > 0.09 && uv.x < 0.91) {
            float cellU = (uv.x - 0.09) / 0.82 * 8.0;
            float idx = floor(cellU);
            float f = fract(cellU);
            float fy = (uv.y - 0.28) / 0.40;
            if (idx > 2.9 && idx < 3.9) {
              // Center state emblem dot / dash
              glyph = step(0.32, f) * step(f, 0.68) * step(0.36, fy) * step(fy, 0.64);
            } else {
              float stroke = step(0.18, f) * step(f, 0.82);
              float hBar = step(0.42, fy) * step(fy, 0.58);
              float topBot = step(0.80, fy) + step(fy, 0.20);
              float leftSide = step(0.18, f) * step(f, 0.34);
              float rightSide = step(0.66, f) * step(f, 0.82);
              float p = fract(idx * 0.618 + 0.13);
              float mask = clamp(leftSide + rightSide * step(0.25, p) + topBot * step(0.40, p) + hBar * step(0.55, p), 0.0, 1.0);
              glyph = stroke * mask;
            }
          }
          vec3 col = mix(bg, navy, clamp(border * 0.85 + topBand * 0.9 + botBand * 0.72 + glyph * 0.92, 0.0, 1.0));
          // Subtle stamped plate vignette/dirt so it never pops past bloom threshold.
          float dirt = 0.84 + 0.16 * (1.0 - abs(uv.y - 0.5) * 1.4);
          return col * dirt * 0.78;
        }`,
      )
      .replace(
        '#include <color_fragment>',
        `#include <color_fragment>
        if ( uRigidLodFade > 0.5 ) {
          float carAlpha = 1.0 - smoothstep( max( 20.0, uCarFadeDistance - 40.0 ), uCarFadeDistance, vCarOriginDist );
          float carIgn = fract( 52.9829189 * fract( dot( gl_FragCoord.xy, vec2( 0.06711056, 0.00583715 ) ) ) );
          if ( carAlpha <= carIgn ) discard;
        }
        if ( vCarPart < 0.5 ) {
          // Rich metallic basecoat with subtle lower-rocker, wheel-arch & panel-seam crevice darkening.
          float rockerAo = mix( 0.72, 1.0, smoothstep( 0.20, 0.58, vCarLocalPos.y ) );
          float archDx = min( abs( vCarLocalPos.z - 1.38 ), abs( vCarLocalPos.z + 1.38 ) );
          float archCrease = 1.0 - 0.16 * ( 1.0 - smoothstep( 0.34, 0.52, length( vec2( archDx, vCarLocalPos.y - 0.34 ) ) ) );
          float doorGap = 1.0 - 0.18 * ( 1.0 - smoothstep( 0.0, 0.012, min( abs( vCarLocalPos.z - 0.62 ), abs( vCarLocalPos.z + 0.62 ) ) ) ) * step( 0.34, vCarLocalPos.y ) * step( vCarLocalPos.y, 0.90 );
          float hoodTrunkGap = 1.0 - 0.14 * ( 1.0 - smoothstep( 0.0, 0.016, min( abs( vCarLocalPos.z - 1.92 ), abs( vCarLocalPos.z + 1.88 ) ) ) ) * step( 0.62, vCarLocalPos.y ) * step( abs( vCarLocalPos.x ), 0.80 );
          float panelGap = doorGap * hoodTrunkGap;
          // Lift basecoat readability slightly (0.66 -> 0.76) so Portimao Blue / Melbourne Red pop in canyons.
          diffuseColor.rgb *= ( 0.76 * rockerAo * archCrease * panelGap );
        } else if ( vCarPart > 0.5 && vCarPart < 1.5 ) {
          // Smoked reflective glazing for parked cars (hero GLB uses hero_car_glass).
          diffuseColor.rgb = vec3( 0.04, 0.06, 0.09 );
        } else if ( vCarPart > 1.5 && vCarPart < 2.5 ) {
          // Tire rubber & matte dark trim with subtle sidewall band and tread-shoulder detail.
          float nearAxleZ = min( abs( vCarLocalPos.z - 1.38 ), abs( vCarLocalPos.z + 1.38 ) );
          float isWheelZone = step( nearAxleZ, 0.42 ) * step( vCarLocalPos.y, 0.72 ) * step( 0.62, abs( vCarLocalPos.x ) );
          float radialDist = length( vec2( nearAxleZ, vCarLocalPos.y - 0.34 ) );
          // Sidewall curvature ring & faint tread grooves on the outer circumference (0 extra textures).
          float isTread = isWheelZone * step( 0.55, abs( vCarLocalNormal.y ) + abs( vCarLocalNormal.z ) );
          float treadGroove = 1.0 - 0.22 * isTread * step( 0.72, fract( ( atan( vCarLocalPos.y - 0.34, nearAxleZ ) ) * 14.0 ) );
          float sidewallRing = 1.0 + 0.28 * isWheelZone * smoothstep( 0.22, 0.29, radialDist ) * ( 1.0 - smoothstep( 0.29, 0.335, radialDist ) );
          vec3 rubberBase = vec3( 0.019, 0.021, 0.024 ) * vColor.rgb;
          diffuseColor.rgb = rubberBase * sidewallRing * treadGroove;
          if ( vCarLocalPos.z < -2.18 && vCarLocalNormal.z < -0.55 && abs( vCarLocalPos.x ) < 0.175 && vCarLocalPos.y > 0.555 && vCarLocalPos.y < 0.665 ) {
            vec2 plateUv = vec2( ( -vCarLocalPos.x + 0.175 ) / 0.35, ( vCarLocalPos.y - 0.555 ) / 0.11 );
            diffuseColor.rgb = evalNycLicensePlate( plateUv );
          }
        } else if ( vCarPart > 2.5 && vCarPart < 3.5 ) {
          // Realistic brushed silver/gunmetal alloy rims (<= 0.72 linear, darkened inner barrels).
          float spokeAo = mix( 0.42, 1.0, clamp( ( vColor.r - 0.78 ) / 0.22, 0.0, 1.0 ) );
          diffuseColor.rgb = vec3( 0.32, 0.34, 0.37 ) * spokeAo;
        } else if ( vCarPart > 3.5 && vCarPart < 4.5 ) {
          diffuseColor.rgb = vec3( 0.94, 0.98, 1.0 );
        } else if ( vCarPart > 4.5 && vCarPart < 5.5 ) {
          diffuseColor.rgb = vec3( 0.84, 0.04, 0.04 );
        } else if ( vCarPart > 5.5 && vCarPart < 6.5 ) {
          // Anodized red brake caliper (restrained so it never glows inside wheel wells).
          diffuseColor.rgb = vec3( 0.56, 0.045, 0.04 ) * vColor.rgb;
        } else if ( vCarPart > 6.5 && vCarPart < 7.5 ) {
          diffuseColor.rgb = vec3( 0.045, 0.048, 0.054 ) * vColor.rgb;
        } else if ( vCarPart > 7.5 && vCarPart < 8.5 ) {
          diffuseColor.rgb = vec3( 0.80, 0.88, 0.98 );
        } else if ( vCarPart > 8.5 && vCarPart < 9.5 ) {
          // Metallic chrome trim & quad exhaust tips (no bloom blowout).
          diffuseColor.rgb = vec3( 0.56, 0.59, 0.64 ) * vColor.rgb;
        } else if ( vCarPart > 9.5 && vCarPart < 10.5 ) {
          // Brushed steel brake rotor with subtle concentric wear bands.
          float rotorAxleZ = min( abs( vCarLocalPos.z - 1.38 ), abs( vCarLocalPos.z + 1.38 ) );
          float rotorR = length( vec2( rotorAxleZ, vCarLocalPos.y - 0.34 ) );
          float brushBand = 0.88 + 0.24 * sin( rotorR * 180.0 );
          diffuseColor.rgb = vec3( 0.28, 0.29, 0.31 ) * vColor.rgb * brushBand;
        } else if ( vCarPart > 10.5 && vCarPart < 11.5 ) {
          diffuseColor.rgb = vec3( 0.016, 0.018, 0.020 ) * vColor.rgb;
        } else if ( vCarPart > 11.5 && vCarPart < 13.5 ) {
          diffuseColor.rgb = vec3( 0.94, 0.98, 1.0 );
        } else if ( vCarPart > 13.5 && vCarPart < 15.5 ) {
          diffuseColor.rgb = vec3( 0.84, 0.04, 0.04 );
        }`,
      )
      .replace(
        '#include <roughnessmap_fragment>',
        `#include <roughnessmap_fragment>
        if ( vCarPart < 0.5 ) {
          // Basecoat flake roughness (crisp clearcoat specular lobe added below).
          roughnessFactor = mix( 0.34, 0.24, clamp( uCarMetallic, 0.0, 1.0 ) );
        } else if ( vCarPart < 1.5 ) {
          roughnessFactor = 0.04;
        } else if ( vCarPart < 2.5 ) {
          // Slight satin tire-rubber sheen on wheel sidewalls vs matte black plastic trim.
          float rAxle = min( abs( vCarLocalPos.z - 1.38 ), abs( vCarLocalPos.z + 1.38 ) );
          float isTyre = step( rAxle, 0.42 ) * step( vCarLocalPos.y, 0.72 ) * step( 0.62, abs( vCarLocalPos.x ) );
          roughnessFactor = mix( 0.88, 0.70, isTyre );
        } else if ( vCarPart < 3.5 ) {
          // Brushed alloy satin roughness (~0.22-0.32) eliminates specular bloom fireflies.
          roughnessFactor = 0.28;
        } else if ( vCarPart < 5.5 ) {
          roughnessFactor = 0.14;
        } else if ( vCarPart < 6.5 ) {
          roughnessFactor = 0.34;
        } else if ( vCarPart < 7.5 ) {
          roughnessFactor = 0.92;
        } else if ( vCarPart < 8.5 ) {
          roughnessFactor = 0.05;
        } else if ( vCarPart < 9.5 ) {
          roughnessFactor = 0.14;
        } else if ( vCarPart < 10.5 ) {
          roughnessFactor = 0.38;
        } else if ( vCarPart < 11.5 ) {
          roughnessFactor = 0.92;
        } else if ( vCarPart < 13.5 ) {
          roughnessFactor = 0.10;
        } else if ( vCarPart < 15.5 ) {
          roughnessFactor = 0.16;
        } else {
          roughnessFactor = 0.92;
        }`,
      )
      .replace(
        '#include <metalnessmap_fragment>',
        `#include <metalnessmap_fragment>
        if ( vCarPart < 0.5 ) {
          // Dual-lobe metallic basecoat (~0.40-0.55).
          metalnessFactor = clamp( 0.40 + uCarMetallic * 0.18, 0.38, 0.56 );
        } else if ( vCarPart < 1.5 ) {
          metalnessFactor = 0.88;
        } else if ( vCarPart < 2.5 ) {
          metalnessFactor = 0.04;
        } else if ( vCarPart < 3.5 ) {
          // Brushed alloy rim metalness (~0.85-0.92).
          metalnessFactor = 0.88;
        } else if ( vCarPart < 5.5 ) {
          metalnessFactor = 0.15;
        } else if ( vCarPart < 6.5 ) {
          metalnessFactor = 0.36;
        } else if ( vCarPart < 7.5 ) {
          metalnessFactor = 0.04;
        } else if ( vCarPart < 8.5 ) {
          metalnessFactor = 0.15;
        } else if ( vCarPart < 9.5 ) {
          metalnessFactor = 0.92;
        } else if ( vCarPart < 10.5 ) {
          metalnessFactor = 0.82;
        } else if ( vCarPart < 11.5 ) {
          metalnessFactor = 0.04;
        } else if ( vCarPart < 13.5 ) {
          metalnessFactor = 0.10;
        } else if ( vCarPart < 15.5 ) {
          metalnessFactor = 0.15;
        } else {
          metalnessFactor = 0.04;
        }`,
      )
      .replace(
        '#include <emissivemap_fragment>',
        `#include <emissivemap_fragment>
        {
          vec3 cV = normalize( cameraPosition - vAnalyticWorldPos );
          vec3 cN = normalize( vAnalyticWorldNormal );
          float cNdotV = clamp( dot( cN, cV ), 0.0, 1.0 );
          float cFresnel = pow( 1.0 - cNdotV, 4.0 );
          if ( vCarPart < 0.5 ) {
            // Subtle glowing roof medallion cue on NYC yellow cabs (0 extra draw calls / geometry).
            float isTaxiYellow = step( 0.60, diffuseColor.r ) * step( 0.28, diffuseColor.g ) * ( 1.0 - step( 0.12, diffuseColor.b ) );
            if ( isTaxiYellow > 0.5 && vCarLocalPos.y > 1.28 && abs( vCarLocalPos.x ) < 0.24 && abs( vCarLocalPos.z ) < 0.14 ) {
              totalEmissiveRadiance += vec3( 1.0, 0.78, 0.28 ) * mix( 0.35, 1.55, uNightFactor );
            }
          } else if ( vCarPart > 0.5 && vCarPart < 1.5 ) {
            // Smoked Fresnel sky reflection on parked-car glazing.
            totalEmissiveRadiance += mix( uAnFogColor, vec3( 0.74, 0.84, 0.98 ), 0.55 ) * ( ( 0.05 + cFresnel * 0.42 ) * ( 1.0 - uNightFactor * 0.45 ) );
          } else if ( vCarPart > 3.5 && vCarPart < 4.5 ) {
            float carGlow = clamp( 0.35 + uNightFactor * 1.15 + smoothstep( 0.15, 0.8, uCanyonBounceColor.r - uCanyonBounceColor.b * 0.5 ) * 0.45, 0.0, 1.5 );
            totalEmissiveRadiance += vec3( 0.94, 0.98, 1.0 ) * ( uCarNightLights * 1.65 * carGlow );
          } else if ( vCarPart > 4.5 && vCarPart < 5.5 ) {
            float carGlow = clamp( 0.25 + uNightFactor * 1.15 + smoothstep( 0.15, 0.8, uCanyonBounceColor.r - uCanyonBounceColor.b * 0.5 ) * 0.45, 0.0, 1.5 );
            totalEmissiveRadiance += vec3( 1.0, 0.06, 0.04 ) * ( uCarNightLights * 1.45 * carGlow );
          } else if ( vCarPart > 11.5 && vCarPart < 13.5 ) {
            // Per-corner hero headlights with soft-body break state.
            float intact = vCarPart < 12.5 ? uCarLightIntact.x : uCarLightIntact.y;
            float carGlow = clamp( 0.35 + uNightFactor * 1.15 + smoothstep( 0.15, 0.8, uCanyonBounceColor.r - uCanyonBounceColor.b * 0.5 ) * 0.45, 0.0, 1.5 );
            totalEmissiveRadiance += vec3( 0.94, 0.98, 1.0 ) * ( uCarNightLights * 1.65 * carGlow * intact );
          } else if ( vCarPart > 13.5 && vCarPart < 15.5 ) {
            // Per-corner hero taillights: always glow at night and brighten unmistakably under foot braking.
            float intact = vCarPart < 14.5 ? uCarLightIntact.z : uCarLightIntact.w;
            float carGlow = clamp( 0.25 + uNightFactor * 1.15 + smoothstep( 0.15, 0.8, uCanyonBounceColor.r - uCanyonBounceColor.b * 0.5 ) * 0.45, 0.0, 1.5 );
            float brake = clamp( uCarBrake, 0.0, 1.0 );
            vec3 tailTint = mix( vec3( 1.0, 0.06, 0.04 ), vec3( 1.0, 0.18, 0.07 ), brake );
            totalEmissiveRadiance += tailTint * ( ( uCarNightLights * 1.45 * carGlow ) + brake * 4.5 ) * intact;
          }
        }`,
      )
      .replace(
        '#include <opaque_fragment>',
        `{
          vec3 ccV = normalize( cameraPosition - vAnalyticWorldPos );
          vec3 ccN = normalize( vAnalyticWorldNormal );
          vec3 ccR = reflect( -ccV, ccN );
          float ccNdotV = clamp( dot( ccN, ccV ), 0.0, 1.0 );
          float ccFresnel = 0.04 + 0.96 * pow( 1.0 - ccNdotV, 5.0 );
          if ( vCarPart < 0.5 ) {
            // Dual-lobe clearcoat reflection band (sky -> dark Manhattan horizon -> warm street bounce).
            float horizonBand = smoothstep( -0.18, 0.12, ccR.y );
            float upperSky = smoothstep( 0.06, 0.68, ccR.y );
            vec3 cityMid = mix( vec3( 0.025, 0.032, 0.045 ), uCanyonBounceColor * 0.35 + vec3( 0.04, 0.035, 0.03 ), 0.45 );
            vec3 skyHigh = mix( vec3( 0.42, 0.56, 0.78 ), vec3( 0.12, 0.20, 0.38 ), uNightFactor );
            vec3 envBand = mix( cityMid, skyHigh * 0.85, horizonBand );
            // Sharp crisp horizon ribbon + subtle skyscraper-canyon modulation across curved panels.
            float ribbon = exp( -pow( ( ccR.y - 0.10 ) / 0.10, 2.0 ) );
            float canyonMod = 0.78 + 0.22 * sin( ccR.x * 5.0 + ccR.z * 4.0 );
            vec3 coatCol = ( envBand * canyonMod + mix( uAnFogColor, vec3( 0.76, 0.86, 1.0 ), 0.5 ) * ribbon * 0.48 );
            float glossScale = mix( 0.35, 1.15, clamp( uCarPaintGloss, 0.0, 1.0 ) );
            float coatStrength = ccFresnel * mix( 0.52, 0.38, uNightFactor ) * ( 0.75 + 0.25 * upperSky ) * glossScale;
            // Energy-conserving clearcoat blend preserving rich basecoat saturation at mid angles.
            outgoingLight = outgoingLight * ( 1.0 - coatStrength * 0.30 ) + coatCol * coatStrength;
          }
          // Non-lamp bloom-firefly shoulder: keeps rims, chrome, and clearcoat strictly below bloom threshold (0.94)
          // while letting headlights/taillights/brake lamps retain full HDR selective bloom.
          bool isEmitter = ( vCarPart > 3.5 && vCarPart < 5.5 ) || ( vCarPart > 11.5 && vCarPart < 15.5 );
          if ( !isEmitter ) {
            float lumPeak = max( outgoingLight.r, max( outgoingLight.g, outgoingLight.b ) );
            if ( vCarPart > 2.5 && vCarPart < 3.5 ) {
              // Alloy rims: hard-shoulder rolloff so machined gunmetal never forms white bloom halos.
              float target = min( lumPeak, 0.36 + 0.16 * ( lumPeak / ( lumPeak + 0.55 ) ) );
              outgoingLight *= ( lumPeak > 1e-4 ? target / lumPeak : 1.0 );
            } else if ( vCarPart > 8.5 && vCarPart < 9.5 ) {
              float target = min( lumPeak, 0.68 + 0.16 * ( lumPeak / ( lumPeak + 0.55 ) ) );
              outgoingLight *= ( lumPeak > 1e-4 ? target / lumPeak : 1.0 );
            } else {
              float target = min( lumPeak, 0.72 + 0.18 * ( lumPeak / ( lumPeak + 0.65 ) ) );
              outgoingLight *= ( lumPeak > 1e-4 ? target / lumPeak : 1.0 );
            }
          }
        }
        #include <opaque_fragment>`,
      );
  };

  mat.customProgramCacheKey = () => 'sport-coupe-v3';
  mat.userData.analyticNightOptions = {
    streetScale: 0.72,
    storefrontScale: 0.65,
    distanceFade: false,
    distanceShrink: false,
  };
  return mat;
}

export function getSportCoupeLightUniforms(material: THREE.Material): SportCoupeLightUniforms | undefined {
  return material.userData.carLightUniforms as SportCoupeLightUniforms | undefined;
}

/**
 * Shared transparent Fresnel automotive glass for the player hero GLB only (parked cars keep
 * the opaque shared sport-coupe material). Vertex alpha carries the GLB tinted/clear lens split.
 * View-angle Schlick Fresnel ramps opacity from ~0.42 head-on (cabin/wheel readable) to ~0.90
 * at grazing angles with a crisp sky/avenue reflection lobe.
 */
export function createHeroCarGlassMaterial(): HeroCarGlassMaterial {
  const mat = new THREE.MeshStandardMaterial({
    color: 0xffffff,
    roughness: 0.04,
    metalness: 0.14,
    vertexColors: true,
    transparent: true,
    opacity: 1,
    depthWrite: false,
    side: THREE.DoubleSide,
    envMapIntensity: 1.55,
  }) as HeroCarGlassMaterial;
  mat.name = 'hero_car_glass';
  // Single forward/back pass keeps the shared transparent glass shader to one program.
  mat.forceSinglePass = true;
  mat.onBeforeCompile = (shader) => {
    shader.uniforms.uNightFactor = ANALYTIC_NIGHT_UNIFORMS.uNightFactor;
    shader.uniforms.uAnFogColor = ANALYTIC_NIGHT_UNIFORMS.uFogColor;
    shader.uniforms.uCarGlassOpacity = SPORT_COUPE_UNIFORMS.uCarGlassOpacity;
    shader.vertexShader = shader.vertexShader
      .replace(
        '#include <common>',
        `#include <common>
        varying vec3 vGlassWorldPos;
        varying vec3 vGlassWorldNormal;`,
      )
      .replace(
        '#include <worldpos_vertex>',
        `#include <worldpos_vertex>
        vGlassWorldPos = ( modelMatrix * vec4( transformed, 1.0 ) ).xyz;
        vGlassWorldNormal = normalize( mat3( modelMatrix ) * objectNormal );`,
      );
    shader.fragmentShader = shader.fragmentShader
      .replace(
        '#include <common>',
        `#include <common>
        uniform float uNightFactor;
        uniform vec3 uAnFogColor;
        uniform float uCarGlassOpacity;
        varying vec3 vGlassWorldPos;
        varying vec3 vGlassWorldNormal;`,
      )
      .replace(
        '#include <opaque_fragment>',
        `{
          vec3 gV = normalize( cameraPosition - vGlassWorldPos );
          vec3 gN = normalize( gl_FrontFacing ? vGlassWorldNormal : -vGlassWorldNormal );
          float gNdotV = clamp( dot( gN, gV ), 0.0, 1.0 );
          float gFresnel = pow( 1.0 - gNdotV, 3.2 );
          // Distinguish smoked cabin panes (vColor.a >= 0.22) from clear headlight/taillight lenses.
          float isClearLens = 1.0 - smoothstep( 0.18, 0.24, diffuseColor.a );
          vec3 gR = reflect( -gV, gN );
          float gSky = smoothstep( -0.10, 0.55, gR.y );
          vec3 gSkyCol = mix( uAnFogColor * 0.65, mix( vec3( 0.45, 0.60, 0.84 ), vec3( 0.14, 0.24, 0.44 ), uNightFactor ), gSky );
          float gBand = exp( -pow( ( gR.y - 0.12 ) / 0.14, 2.0 ) );
          vec3 gReflect = gSkyCol * ( 0.35 + gFresnel * 0.65 ) + mix( uAnFogColor, vec3( 0.78, 0.86, 1.0 ), 0.5 ) * gBand * 0.28;
          vec3 smokedTint = vec3( 0.022, 0.030, 0.044 );
          float basePaneAlpha = clamp( uCarGlassOpacity, 0.15, 0.75 );
          float paneAlpha = mix( basePaneAlpha, 0.88, gFresnel );
          float lensAlpha = mix( 0.16, 0.38, gFresnel );
          diffuseColor.a = mix( paneAlpha, lensAlpha, isClearLens );
          // Keep cabin silhouette legible head-on while preserving crisp sky reflection at grazing angles.
          vec3 glassCol = mix( smokedTint + outgoingLight * 0.48, gReflect, mix( 0.22 + gFresnel * 0.62, 0.35, isClearLens ) );
          float gPeak = max( glassCol.r, max( glassCol.g, glassCol.b ) );
          float gTarget = min( gPeak, 0.78 );
          outgoingLight = glassCol * ( gPeak > 1e-4 ? gTarget / gPeak : 1.0 );
        }
        #include <opaque_fragment>`,
      );
  };
  mat.customProgramCacheKey = () => 'hero-car-glass-v1';
  mat.userData.heroCarGlass = true;
  return mat;
}
