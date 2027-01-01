import * as THREE from 'three';
import { CITY_CONFIG } from '../config/cityConfig';
import { computeNightFactor, injectAnalyticNightLighting } from '../lighting/analyticNightLighting';
import { type CityConfig } from './config';
import type { CityCellData } from './cityLayout';
import {
  ManhattanBuildingGenerator,
  type WindowPlacement,
} from './manhattan/ManhattanBuildingGenerator';
import {
  type SharedWindowStyleAssets,
  StyleWindowBatch,
  createSharedWindowStyleAssets,
  createWindowRng,
  disposeSharedWindowStyleAssets,
} from './manhattan/interiorWindows';
import { ARCHITECTURAL_STYLES, type ArchitecturalStyle } from './manhattan/types';

import {
  createBoxPart,
  createCylinderPart,
  mergeBufferGeometries,
} from './manhattan/geometryUtils';
import { createSeededRandom } from './manhattan/types';
import { registerAnisotropyTexture } from './textureQuality';
import {
  PARK_LAMP_POOL_SCALE,
  PARK_LAMP_POOL_Y_OFFSET,
} from '../lighting/streetFixtureLighting';
import {
  StreetscapeLibrary,
  computeParkFurnishings,
  computeParkLayout,
} from './streetscape';

function paintVertexColor(g: THREE.BufferGeometry, hex: number, bottomAo = 1.0, topAo = 1.0): THREE.BufferGeometry {
  const pos = g.getAttribute('position');
  g.computeBoundingBox();
  const minY = g.boundingBox ? g.boundingBox.min.y : 0;
  const maxY = g.boundingBox ? g.boundingBox.max.y : 1;
  const span = Math.max(1e-4, maxY - minY);
  const col = new THREE.Color(hex);
  const arr = new Float32Array(pos.count * 3);
  for (let i = 0; i < pos.count; i++) {
    const t = Math.max(0, Math.min(1, (pos.getY(i) - minY) / span));
    const ao = bottomAo + (topAo - bottomAo) * t;
    arr[i * 3] = col.r * ao;
    arr[i * 3 + 1] = col.g * ao;
    arr[i * 3 + 2] = col.b * ao;
  }
  g.setAttribute('color', new THREE.BufferAttribute(arr, 3));
  return g;
}

function createParkLawnTexture(): THREE.Texture {
  if (typeof document === 'undefined') {
    const data = new Uint8Array([70, 104, 54, 255]);
    const tex = new THREE.DataTexture(data, 1, 1, THREE.RGBAFormat);
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.needsUpdate = true;
    return registerAnisotropyTexture(tex, 'hero');
  }
  const size = 256;
  const rand = createSeededRandom(3141);
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');
  if (ctx) {
    const img = ctx.createImageData(size, size);
    const data = img.data;
    const TWO_PI = Math.PI * 2;
    for (let y = 0; y < size; y++) {
      const v = (y / size) * TWO_PI;
      for (let x = 0; x < size; x++) {
        const u = (x / size) * TWO_PI;
        // Strictly integer-cycle periodic waves -> mathematically seamless tiling (zero wrap seams).
        const stripe = Math.sin(u * 2 + v * 2) * 3.0;
        const mottle =
          Math.sin(u + 0.7) * Math.cos(v - 0.4) * 5.2 +
          Math.sin(u * 3 - v * 2 + 1.1) * 3.0 +
          Math.cos(u * 2 + v * 4) * 1.8;
        const grain = (rand() - 0.5) * 16.0;
        const r = Math.max(40, Math.min(108, Math.round(68 + stripe * 0.65 + mottle * 0.75 + grain * 0.7)));
        const g = Math.max(62, Math.min(146, Math.round(104 + stripe + mottle + grain)));
        const b = Math.max(30, Math.min(82, Math.round(50 + stripe * 0.4 + mottle * 0.45 + grain * 0.55)));
        const idx = (y * size + x) * 4;
        data[idx] = r;
        data[idx + 1] = g;
        data[idx + 2] = b;
        data[idx + 3] = 255;
      }
    }
    ctx.putImageData(img, 0, 0);
  }
  const tex = new THREE.CanvasTexture(canvas);
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.repeat.set(1, 1); // Metric scale applied directly in world-aligned UVs
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.generateMipmaps = true;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.needsUpdate = true;
  return registerAnisotropyTexture(tex, 'hero');
}

function createParkPaverTexture(): THREE.Texture {
  if (typeof document === 'undefined') {
    const data = new Uint8Array([130, 132, 136, 255]);
    const tex = new THREE.DataTexture(data, 1, 1, THREE.RGBAFormat);
    tex.colorSpace = THREE.SRGBColorSpace;
    tex.needsUpdate = true;
    return registerAnisotropyTexture(tex, 'hero');
  }
  const size = 256;
  const rand = createSeededRandom(2718);
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');
  if (ctx) {
    // Staggered NYC bluestone / granite park pavers with mortar joints and subtle warm/cool shifts
    ctx.fillStyle = '#5c5f63';
    ctx.fillRect(0, 0, size, size);
    const rows = 8;
    const cols = 4;
    const rh = size / rows;
    const cw = size / cols;
    for (let r = 0; r < rows; r++) {
      const offsetX = r % 2 === 0 ? 0 : cw * 0.5;
      for (let c = -1; c <= cols; c++) {
        const px = c * cw + offsetX + 2;
        const py = r * rh + 2;
        const tone = 114 + Math.round((rand() - 0.5) * 26);
        const warm = Math.round((rand() - 0.4) * 8);
        ctx.fillStyle = `rgb(${tone + warm}, ${tone}, ${tone - warm * 0.5 + 3})`;
        ctx.fillRect(px, py, cw - 4, rh - 4);
      }
    }
    // Fine mineral speckle
    for (let i = 0; i < 1200; i++) {
      const sx = rand() * size;
      const sy = rand() * size;
      const v = 90 + Math.floor(rand() * 65);
      ctx.fillStyle = `rgba(${v}, ${v}, ${v}, 0.20)`;
      ctx.fillRect(sx, sy, 1.5, 1.5);
    }
  }
  const tex = new THREE.CanvasTexture(canvas);
  tex.wrapS = THREE.RepeatWrapping;
  tex.wrapT = THREE.RepeatWrapping;
  tex.repeat.set(1, 1); // Metric scale applied directly in world-aligned UVs
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.generateMipmaps = true;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.needsUpdate = true;
  return registerAnisotropyTexture(tex, 'hero');
}

function makeBenchParts(x: number, y: number, z: number, rotY: number): THREE.BufferGeometry[] {
  const parts: THREE.BufferGeometry[] = [];
  const xform = (g: THREE.BufferGeometry, hex: number, bAo = 0.8, tAo = 1.0) => {
    paintVertexColor(g, hex, bAo, tAo);
    g.rotateY(rotY);
    g.translate(x, y, z);
    return g;
  };
  const iron = 0x20252a;
  const wood = 0x7c5432;
  const woodHi = 0x8f623c;
  // Two cast-iron leg frames + armrests
  for (const sx of [-0.72, 0.72]) {
    parts.push(xform(createBoxPart(0.06, 0.42, 0.48, sx, 0.21, 0), iron, 0.7, 1.0));
    parts.push(xform(createBoxPart(0.06, 0.50, 0.08, sx, 0.62, -0.20), iron, 0.85, 1.0));
    parts.push(xform(createBoxPart(0.07, 0.04, 0.44, sx, 0.62, 0.02), iron, 0.9, 1.0));
  }
  // Slatted wood seat (3 slats) + backrest (3 slats)
  for (let i = 0; i < 3; i++) {
    parts.push(xform(createBoxPart(1.62, 0.045, 0.13, 0, 0.44, -0.11 + i * 0.145), i === 1 ? woodHi : wood, 0.85, 1.0));
    const backSlat = createBoxPart(1.62, 0.11, 0.04, 0, 0.60 + i * 0.125, -0.20);
    backSlat.rotateX(-0.18);
    parts.push(xform(backSlat, i === 2 ? woodHi : wood, 0.85, 1.0));
  }
  return parts;
}

function makeParkLampPostParts(x: number, y: number, z: number): { metal: THREE.BufferGeometry[]; globe: THREE.BufferGeometry } {
  const metalHex = 0x1e2429;
  const metal = [
    paintVertexColor(createCylinderPart(0.11, 0.15, 0.48, 8, x, y + 0.24, z), metalHex, 0.65, 0.95),
    paintVertexColor(createCylinderPart(0.05, 0.08, 2.45, 8, x, y + 1.68, z), metalHex, 0.8, 1.0),
    paintVertexColor(createCylinderPart(0.12, 0.07, 0.08, 8, x, y + 2.92, z), metalHex, 0.85, 1.0),
    paintVertexColor(createCylinderPart(0.05, 0.12, 0.09, 8, x, y + 3.28, z), metalHex, 0.85, 1.0),
  ];
  const globe = new THREE.SphereGeometry(0.155, 8, 6);
  globe.translate(x, y + 3.10, z);
  return { metal, globe };
}

/**
 * Owns shared streetscape geometry/materials, shared per-style window shader/atlas assets,
 * and the reusable ManhattanBuildingGenerator. Each built chunk mounts BOTH its streetscape,
 * its building shell (seated at y = 0.15m), and its frustum-culled per-style window InstancedMesh
 * in the same synchronous group.
 */
export class CityCellBuilder {
  private readonly streetscape: StreetscapeLibrary;
  private readonly buildingGenerator: ManhattanBuildingGenerator;
  private readonly windowAssets = new Map<ArchitecturalStyle, SharedWindowStyleAssets>();
  private readonly tmpPos = new THREE.Vector3();
  private readonly tmpWorldHashPos = new THREE.Vector3();
  private readonly parkDummy = new THREE.Object3D();
  private readonly parkGeoms: {
    lawn: THREE.BufferGeometry;
    paver: THREE.BufferGeometry;
    detail: THREE.BufferGeometry;
    bench: THREE.BufferGeometry;
    lamp: THREE.BufferGeometry;
    lampGlobe: THREE.BufferGeometry;
  };
  private readonly parkMats: {
    lawn: THREE.MeshStandardMaterial;
    paver: THREE.MeshStandardMaterial;
    detail: THREE.MeshStandardMaterial;
  };
  private readonly parkTextures: THREE.Texture[] = [];

  constructor(config: CityConfig) {
    this.streetscape = new StreetscapeLibrary(config);
    this.buildingGenerator = new ManhattanBuildingGenerator();

    for (const style of ARCHITECTURAL_STYLES) {
      this.windowAssets.set(style, createSharedWindowStyleAssets(style));
    }

    const pad = Math.max(12, config.buildingSize - 1.2);
    const half = pad * 0.5;
    const lawnTex = createParkLawnTexture();
    const paverTex = createParkPaverTexture();
    this.parkTextures.push(lawnTex, paverTex);

    // 1. Pavers: single unified cross-walkway + central circular plaza hub shape (top y = 0.14m, zero coplanar overlap).
    const pathHalfW = 1.5;
    const curbW = 0.22;
    const curbH = 0.19;
    const hubR = 4.35;
    const wallInnerEdge = half - 0.46;
    const armAngle = Math.asin(pathHalfW / hubR);
    const armJoin = Math.sqrt(hubR * hubR - pathHalfW * pathHalfW);
    const paverShape = new THREE.Shape();
    // Trace counter-clockwise in XY (after rotateX(-PI/2): shape X -> +X, shape Y -> -Z).
    paverShape.moveTo(half, -pathHalfW);
    paverShape.lineTo(half, pathHalfW);
    paverShape.lineTo(armJoin, pathHalfW);
    paverShape.absarc(0, 0, hubR, armAngle, Math.PI * 0.5 - armAngle, false);
    paverShape.lineTo(pathHalfW, half);
    paverShape.lineTo(-pathHalfW, half);
    paverShape.lineTo(-pathHalfW, armJoin);
    paverShape.absarc(0, 0, hubR, Math.PI * 0.5 + armAngle, Math.PI - armAngle, false);
    paverShape.lineTo(-half, pathHalfW);
    paverShape.lineTo(-half, -pathHalfW);
    paverShape.lineTo(-armJoin, -pathHalfW);
    paverShape.absarc(0, 0, hubR, Math.PI + armAngle, Math.PI * 1.5 - armAngle, false);
    paverShape.lineTo(-pathHalfW, -half);
    paverShape.lineTo(pathHalfW, -half);
    paverShape.lineTo(pathHalfW, -armJoin);
    paverShape.absarc(0, 0, hubR, Math.PI * 1.5 + armAngle, Math.PI * 2 - armAngle, false);
    paverShape.closePath();

    const applyWorldPlanarUVs = (geom: THREE.BufferGeometry, tileMeters: number) => {
      const pos = geom.getAttribute('position');
      const uv = new Float32Array(pos.count * 2);
      for (let i = 0; i < pos.count; i++) {
        uv[i * 2] = pos.getX(i) / tileMeters;
        uv[i * 2 + 1] = pos.getZ(i) / tileMeters;
      }
      geom.setAttribute('uv', new THREE.BufferAttribute(uv, 2));
      return geom;
    };

    const paverGeom = new THREE.ExtrudeGeometry(paverShape, { depth: 0.14, bevelEnabled: false, curveSegments: 24 });
    paverGeom.rotateX(-Math.PI / 2);
    applyWorldPlanarUVs(paverGeom, 2.4);
    const paverParts: THREE.BufferGeometry[] = [paverGeom];

    // Grass occupies only the four planting quadrants outside the circular plaza hub (r = 4.35),
    // walkway curbs (1.72), and perimeter seat-walls (half - 0.46). Top sits cleanly at y = 0.11m.
    const curbOuterEdge = pathHalfW + curbW;
    const curbStart = Math.sqrt(hubR * hubR - curbOuterEdge * curbOuterEdge);
    const lawnArcAngle = Math.asin(curbOuterEdge / hubR);
    const lawnParts: THREE.BufferGeometry[] = [];
    for (let qIdx = 0; qIdx < 4; qIdx++) {
      const baseAngle = qIdx * (Math.PI * 0.5);
      const qShape = new THREE.Shape();
      // Start at hub arc near +X edge of this quadrant, go out to wall corner, back to +Y edge, arc back.
      const ax0 = Math.cos(lawnArcAngle) * hubR;
      const ay0 = Math.sin(lawnArcAngle) * hubR;
      qShape.moveTo(ax0, ay0);
      qShape.lineTo(wallInnerEdge, curbOuterEdge);
      qShape.lineTo(wallInnerEdge, wallInnerEdge);
      qShape.lineTo(curbOuterEdge, wallInnerEdge);
      qShape.lineTo(curbOuterEdge, Math.sqrt(hubR * hubR - curbOuterEdge * curbOuterEdge));
      qShape.absarc(0, 0, hubR, Math.PI * 0.5 - lawnArcAngle, lawnArcAngle, true);
      qShape.closePath();

      const qGeom = new THREE.ExtrudeGeometry(qShape, { depth: 0.11, bevelEnabled: false, curveSegments: 20 });
      qGeom.rotateX(-Math.PI / 2);
      qGeom.rotateY(baseAngle);
      applyWorldPlanarUVs(qGeom, 6.0);

      // Subtle baked vertex AO darkening grass slightly where it meets stone curbs, plaza hub, and walls.
      const pos = qGeom.getAttribute('position');
      const cols = new Float32Array(pos.count * 3);
      for (let i = 0; i < pos.count; i++) {
        const px = Math.abs(pos.getX(i));
        const pz = Math.abs(pos.getZ(i));
        const r = Math.hypot(px, pz);
        const distCurb = Math.min(px - curbOuterEdge, pz - curbOuterEdge);
        const distWall = Math.min(wallInnerEdge - px, wallInnerEdge - pz);
        const distHub = r - hubR;
        const edgeDist = Math.max(0, Math.min(distCurb, distWall, distHub));
        const ao = 0.78 + 0.22 * Math.min(1, edgeDist / 0.9);
        cols[i * 3] = ao;
        cols[i * 3 + 1] = ao;
        cols[i * 3 + 2] = ao;
      }
      qGeom.setAttribute('color', new THREE.BufferAttribute(cols, 3));
      lawnParts.push(qGeom);
    }

    // 2. Stone: path curbing, perimeter seat-walls w/ coping caps, entrance piers, and central pocket-park fountain.
    const stoneParts: THREE.BufferGeometry[] = [];
    const curbHex = 0x868a90;
    const wallHex = 0x6f7277;
    const capHex = 0x93979c;
    const pierHex = 0x8e9195;
    // Raised granite curbing flanking all 4 walkway quadrants
    const curbLen = Math.max(1.5, half - curbStart - 0.1);
    const curbMid = curbStart + curbLen * 0.5;
    for (const s of [-1, 1] as const) {
      for (const side of [-1, 1] as const) {
        stoneParts.push(paintVertexColor(createBoxPart(curbLen, curbH, curbW, s * curbMid, curbH * 0.5, side * (pathHalfW + curbW * 0.5)), curbHex, 0.72, 1.0));
        stoneParts.push(paintVertexColor(createBoxPart(curbW, curbH, curbLen, side * (pathHalfW + curbW * 0.5), curbH * 0.5, s * curbMid), curbHex, 0.72, 1.0));
      }
    }
    // Perimeter low stone seat-walls with overhanging coping caps + entrance piers
    const wallLen = pad * 0.36;
    const wallOffset = half - wallLen * 0.5 - 0.2;
    const pierOff = pathHalfW + 0.42;
    for (const side of [-1, 1] as const) {
      for (const s of [-1, 1] as const) {
        // Horizontal N/S walls + coping
        stoneParts.push(paintVertexColor(createBoxPart(wallLen, 0.50, 0.44, s * wallOffset, 0.25, side * (half - 0.24)), wallHex, 0.70, 0.98));
        stoneParts.push(paintVertexColor(createBoxPart(wallLen + 0.12, 0.08, 0.56, s * wallOffset, 0.54, side * (half - 0.24)), capHex, 0.85, 1.0));
        // Vertical E/W walls + coping
        stoneParts.push(paintVertexColor(createBoxPart(0.44, 0.50, wallLen, side * (half - 0.24), 0.25, s * wallOffset), wallHex, 0.70, 0.98));
        stoneParts.push(paintVertexColor(createBoxPart(0.56, 0.08, wallLen + 0.12, side * (half - 0.24), 0.54, s * wallOffset), capHex, 0.85, 1.0));
        // Entrance piers flanking walkways
        stoneParts.push(paintVertexColor(createBoxPart(0.68, 1.02, 0.68, s * pierOff, 0.51, side * (half - 0.28)), pierHex, 0.70, 1.0));
        stoneParts.push(paintVertexColor(createBoxPart(0.80, 0.10, 0.80, s * pierOff, 1.06, side * (half - 0.28)), capHex, 0.88, 1.0));
        stoneParts.push(paintVertexColor(createBoxPart(0.68, 1.02, 0.68, side * (half - 0.28), 0.51, s * pierOff), pierHex, 0.70, 1.0));
        stoneParts.push(paintVertexColor(createBoxPart(0.80, 0.10, 0.80, side * (half - 0.28), 1.06, s * pierOff), capHex, 0.88, 1.0));
      }
    }
    // Central pocket-park circular fountain basin (stepped coping, dark wet slate floor, calm cool-blue water, bronze nozzle pedestal)
    stoneParts.push(paintVertexColor(createCylinderPart(2.25, 2.38, 0.22, 16, 0, 0.11, 0), capHex, 0.74, 1.0));
    stoneParts.push(paintVertexColor(createCylinderPart(1.98, 2.04, 0.44, 16, 0, 0.34, 0), wallHex, 0.72, 1.0));
    stoneParts.push(paintVertexColor(createCylinderPart(1.66, 1.66, 0.08, 16, 0, 0.44, 0), 0x2f5b72, 0.92, 1.05));
    stoneParts.push(paintVertexColor(createCylinderPart(0.28, 0.44, 0.46, 10, 0, 0.62, 0), 0x62676d, 0.75, 1.0));
    stoneParts.push(paintVertexColor(createCylinderPart(0.56, 0.26, 0.12, 12, 0, 0.88, 0), 0x767b80, 0.82, 1.0));
    stoneParts.push(paintVertexColor(createCylinderPart(0.10, 0.16, 0.30, 8, 0, 1.05, 0), 0x4b534c, 0.8, 1.0));

    // 3. Finished layered planting: mounded bark-mulch beds with dark-stone edging,
    // organic sculpted multi-lobe boxwood hedges & shrubs, and grounded perennial tufts.
    const plantParts: THREE.BufferGeometry[] = [];
    const mulchPalette = [0x35261b, 0x453122, 0x2a1d14, 0x4d3726];
    const edgingHex = 0x52575c;
    const hedgePalette = [0x2a4822, 0x345729, 0x3f6531, 0x2f4e25];
    const shrubPalette = [0x325528, 0x3e6632, 0x487239, 0x2c4b23];
    const flowerColors = [0x8c77a8, 0xe0d8b6, 0xc2796c, 0xa892be];
    const pRng = createSeededRandom(5519);
    const q = half * 0.56;

    // Creates an organic subdivided shrub lobe with deterministic vertex perturbation,
    // TRUE smooth normals (IcosahedronGeometry is non-indexed, so compute analytic outward
    // normals instead of flat per-triangle normals), and baked vertical + cavity vertex AO.
    const makeOrganicLobe = (
      cx: number,
      baseY: number,
      cz: number,
      rx: number,
      ry: number,
      rz: number,
      hex: number,
      seedOffset: number,
      detail = 1,
    ): THREE.BufferGeometry => {
      const g = new THREE.IcosahedronGeometry(1, detail);
      const pos = g.getAttribute('position');
      const norm = g.getAttribute('normal');
      const baseCol = new THREE.Color(hex);
      const darkCol = baseCol.clone().multiplyScalar(0.46);
      const tipCol = baseCol.clone().lerp(new THREE.Color(0x6d9348), 0.24);
      const colors = new Float32Array(pos.count * 3);
      for (let i = 0; i < pos.count; i++) {
        const ux = pos.getX(i);
        const uy = pos.getY(i);
        const uz = pos.getZ(i);
        // Gentle multi-harmonic organic displacement so silhouettes read as leafy clusters, never spheres/boxes.
        const bump =
          1.0 +
          Math.sin(ux * 3.7 + seedOffset * 1.9 + uz * 2.1) * 0.14 +
          Math.cos(uy * 4.3 - ux * 2.9 + seedOffset * 0.7) * 0.11 +
          Math.sin(uz * 5.1 + uy * 3.1 - seedOffset * 1.3) * 0.08;
        // Flatten underside so shrubs seat naturally into mulch with zero floating gaps.
        const squashY = uy < 0 ? uy * 0.35 : uy;
        const vx = ux * rx * bump;
        const vy = squashY * ry * bump;
        const vz = uz * rz * bump;
        pos.setXYZ(i, vx + cx, vy + baseY + ry * 0.36, vz + cz);
        // Smooth perturbed outward ellipsoid normal (zero faceted polygon seams).
        let nx = ux / Math.max(0.01, rx);
        let ny = (squashY + 0.18) / Math.max(0.01, ry);
        let nz = uz / Math.max(0.01, rz);
        const nPerturb = Math.sin(ux * 7.3 + uz * 6.1 + seedOffset) * 0.12;
        nx += nPerturb;
        nz -= nPerturb * 0.7;
        const nLen = Math.hypot(nx, ny, nz) || 1;
        norm.setXYZ(i, nx / nLen, ny / nLen, nz / nLen);
        // Vertical AO gradient: dark tucked cavity at base, warm sunlit leaf crown on top.
        const hNorm = Math.max(0, Math.min(1, (squashY + 0.35) / 1.35));
        const lobeNoise = 0.88 + 0.24 * Math.sin(vx * 6.5 + vz * 5.8 + seedOffset);
        const col = darkCol.clone().lerp(baseCol, Math.min(1, hNorm * 1.35));
        if (hNorm > 0.60) col.lerp(tipCol, (hNorm - 0.60) / 0.40);
        colors[i * 3] = Math.min(1, col.r * lobeNoise);
        colors[i * 3 + 1] = Math.min(1, col.g * lobeNoise);
        colors[i * 3 + 2] = Math.min(1, col.b * lobeNoise);
      }
      g.setAttribute('color', new THREE.BufferAttribute(colors, 3));
      return g;
    };

    // Builds a softly mounded, non-flat mulch bed surface with organic bark/soil color breakup.
    const makeMoundedMulchBed = (
      cx: number,
      cz: number,
      width: number,
      depth: number,
      baseTopY: number,
      moundRise: number,
      seedOffset: number,
      segsX = 4,
      segsZ = 4,
    ): THREE.BufferGeometry => {
      const g = new THREE.BoxGeometry(width, baseTopY, depth, segsX, 1, segsZ);
      const pos = g.getAttribute('position');
      const colors = new Float32Array(pos.count * 3);
      const cA = new THREE.Color(mulchPalette[0]);
      const cB = new THREE.Color(mulchPalette[1]);
      const cDark = new THREE.Color(mulchPalette[2]);
      const cDry = new THREE.Color(mulchPalette[3]);
      for (let i = 0; i < pos.count; i++) {
        const lx = pos.getX(i);
        const ly = pos.getY(i);
        const lz = pos.getZ(i);
        const nx = lx / Math.max(0.01, width * 0.5);
        const nz = lz / Math.max(0.01, depth * 0.5);
        const edgeDist = Math.max(0, 1 - Math.max(Math.abs(nx), Math.abs(nz)));
        const crown = Math.sin(edgeDist * Math.PI * 0.5);
        const ripple =
          Math.sin(lx * 3.1 + seedOffset) * Math.cos(lz * 3.7 - seedOffset * 0.6) * 0.014 +
          Math.sin((lx + lz) * 5.2 + seedOffset * 1.4) * 0.008;
        const isTop = ly > 0;
        const wy = isTop ? baseTopY + crown * moundRise + ripple * edgeDist : 0.0;
        pos.setXYZ(i, cx + lx, wy, cz + lz);

        // Varied bark-chip / damp-soil tone breakup so beds never read as flat brown slabs.
        const nVal = 0.5 + 0.5 * Math.sin(lx * 4.7 - lz * 3.9 + seedOffset * 2.1);
        const chipHash = Math.sin((lx + seedOffset) * 19.7 + (lz - seedOffset) * 31.3) * 43758.5453;
        const chip = chipHash - Math.floor(chipHash);
        const col = cA.clone().lerp(cB, nVal);
        if (chip > 0.62) col.lerp(cDry, (chip - 0.62) * 1.9);
        else if (chip < 0.34) col.lerp(cDark, (0.34 - chip) * 1.9);
        const edgeAo = isTop ? 0.76 + 0.24 * Math.min(1, edgeDist / 0.35) : 0.62;
        colors[i * 3] = col.r * edgeAo;
        colors[i * 3 + 1] = col.g * edgeAo;
        colors[i * 3 + 2] = col.b * edgeAo;
      }
      g.setAttribute('color', new THREE.BufferAttribute(colors, 3));
      g.computeVertexNormals();
      return g;
    };

    // Low dark-granite landscape edging border framing a mulch bed cleanly against lawn.
    const addBedEdging = (cx: number, cz: number, w: number, d: number) => {
      const ew = 0.075;
      const eh = 0.148;
      plantParts.push(paintVertexColor(createBoxPart(w + ew * 2, eh, ew, cx, eh * 0.5, cz - d * 0.5 - ew * 0.5), edgingHex, 0.72, 1.0));
      plantParts.push(paintVertexColor(createBoxPart(w + ew * 2, eh, ew, cx, eh * 0.5, cz + d * 0.5 + ew * 0.5), edgingHex, 0.72, 1.0));
      plantParts.push(paintVertexColor(createBoxPart(ew, eh, d, cx - w * 0.5 - ew * 0.5, eh * 0.5, cz), edgingHex, 0.72, 1.0));
      plantParts.push(paintVertexColor(createBoxPart(ew, eh, d, cx + w * 0.5 + ew * 0.5, eh * 0.5, cz), edgingHex, 0.72, 1.0));
    };

    // Adds a natural 3–4 lobe shrub cluster grounded into its bed.
    const addShrubCluster = (cx: number, baseY: number, cz: number, radius: number, seedBase: number) => {
      const lobes = 3 + (Math.floor(seedBase) & 1);
      plantParts.push(
        makeOrganicLobe(
          cx,
          baseY,
          cz,
          radius * 0.92,
          radius * 0.68,
          radius * 0.88,
          shrubPalette[Math.floor(seedBase) % shrubPalette.length],
          seedBase,
          1,
        ),
      );
      for (let l = 1; l < lobes; l++) {
        const ang = (l / (lobes - 1)) * Math.PI * 1.45 + seedBase * 0.9;
        const dist = radius * (0.42 + ((seedBase + l * 13) % 7) * 0.04);
        const lr = radius * (0.58 + ((seedBase + l * 7) % 5) * 0.06);
        plantParts.push(
          makeOrganicLobe(
            cx + Math.cos(ang) * dist,
            baseY,
            cz + Math.sin(ang) * dist,
            lr * 0.96,
            lr * 0.62,
            lr * 0.90,
            shrubPalette[(Math.floor(seedBase) + l) % shrubPalette.length],
            seedBase + l * 2.3,
            1,
          ),
        );
      }
    };

    const hedgeStripW = 1.18;
    const hedgeStripCenter = wallInnerEdge - hedgeStripW * 0.5 - 0.02;
    const hedgeSpan = wallLen * 0.78;
    for (const sx of [-1, 1] as const) {
      for (const sz of [-1, 1] as const) {
        const qSeed = (sx > 0 ? 10 : 30) + (sz > 0 ? 1 : 5);

        // 1. Corner mounded bark-mulch tree bed with crisp granite edging (never intersects wall strips).
        const bedCx = sx * (q + 0.55);
        const bedCz = sz * (q + 0.55);
        const bedSize = 3.65;
        plantParts.push(makeMoundedMulchBed(bedCx, bedCz, bedSize, bedSize, 0.126, 0.048, qSeed, 5, 5));
        addBedEdging(bedCx, bedCz, bedSize, bedSize);

        // Low organic bark-chip clumps tucked around tree root zone for close-up surface texture.
        for (let c = 0; c < 6; c++) {
          const ca = (c / 6) * Math.PI * 2 + qSeed * 0.4;
          const cr = 0.72 + pRng() * 0.75;
          const mg = new THREE.IcosahedronGeometry(0.10 + pRng() * 0.06, 0);
          mg.scale(1.4, 0.35, 1.1);
          mg.translate(bedCx + Math.cos(ca) * cr, 0.145, bedCz + Math.sin(ca) * cr);
          plantParts.push(paintVertexColor(mg, mulchPalette[(c + qSeed) % mulchPalette.length], 0.72, 1.0));
        }

        // 2. Non-overlapping L-shaped perimeter mulch bed along outer seat-walls + organic sculpted hedge run.
        const nsCx = sx * wallOffset;
        const nsCz = sz * hedgeStripCenter;
        plantParts.push(makeMoundedMulchBed(nsCx, nsCz, hedgeSpan, hedgeStripW, 0.126, 0.026, qSeed + 11, 5, 2));

        const ewLen = Math.max(1.2, hedgeSpan - hedgeStripW);
        const ewCx = sx * hedgeStripCenter;
        const ewCz = sz * (wallOffset - hedgeStripW * 0.5);
        plantParts.push(makeMoundedMulchBed(ewCx, ewCz, hedgeStripW, ewLen, 0.126, 0.026, qSeed + 23, 2, 5));

        // Continuous organic sculpted boxwood hedge mounds replacing the stacked rectangular boxes.
        // Corner junction cluster ties the N/S and E/W hedge runs together cleanly.
        plantParts.push(
          makeOrganicLobe(
            sx * hedgeStripCenter,
            0.125,
            sz * hedgeStripCenter,
            0.54,
            0.58,
            0.54,
            hedgePalette[qSeed % hedgePalette.length],
            qSeed * 2.7,
            1,
          ),
        );
        const nsCount = 7;
        for (let hi = 0; hi < nsCount; hi++) {
          const t = (hi / (nsCount - 1)) * 2 - 1;
          const hx = nsCx + t * (hedgeSpan * 0.43);
          const hz = nsCz + (pRng() - 0.5) * 0.08;
          const rScale = 0.94 + pRng() * 0.20;
          plantParts.push(
            makeOrganicLobe(
              hx,
              0.125,
              hz,
              0.62 * rScale,
              0.56 * (0.92 + pRng() * 0.16),
              0.48 * rScale,
              hedgePalette[(hi + qSeed) % hedgePalette.length],
              qSeed * 3.1 + hi * 1.7,
              1,
            ),
          );
        }
        const ewCount = 6;
        for (let hi = 0; hi < ewCount; hi++) {
          const t = (hi / (ewCount - 1)) * 2 - 1;
          const hx = ewCx + (pRng() - 0.5) * 0.08;
          const hz = ewCz + t * (ewLen * 0.41);
          const rScale = 0.94 + pRng() * 0.20;
          plantParts.push(
            makeOrganicLobe(
              hx,
              0.125,
              hz,
              0.48 * rScale,
              0.56 * (0.92 + pRng() * 0.16),
              0.62 * rScale,
              hedgePalette[(hi + qSeed + 2) % hedgePalette.length],
              qSeed * 4.3 + hi * 1.9,
              1,
            ),
          );
        }

        // 3. Multi-lobe organic shrubs anchored inside the mulch beds (no bare rocks on grass!).
        addShrubCluster(sx * (q - 0.65), 0.128, sz * (q + 1.05), 0.50, qSeed + 41);
        addShrubCluster(sx * (q + 1.05), 0.128, sz * (q - 0.65), 0.46, qSeed + 53);
        // Entrance framing shrubs seated inside the perimeter hedge ends
        addShrubCluster(sx * 2.55, 0.128, sz * hedgeStripCenter, 0.48, qSeed + 61);
        addShrubCluster(sx * hedgeStripCenter, 0.128, sz * 2.55, 0.48, qSeed + 71);

        // 4. Grounded perennial foliage + blossom clusters nestled along the corner mulch bed edge.
        for (let f = 0; f < 4; f++) {
          const fx = sx * (q - 1.25 + f * 0.72 + (pRng() - 0.5) * 0.18);
          const fz = sz * (q - 1.30 + (f % 2) * 0.22);
          // Leafy base mound
          plantParts.push(makeOrganicLobe(fx, 0.126, fz, 0.20, 0.15, 0.18, shrubPalette[(f + qSeed) % shrubPalette.length], qSeed + f * 5.7, 0));
          // Cluster of 3 small blossom tufts on top of the foliage
          for (let b = 0; b < 3; b++) {
            const ba = (b / 3) * Math.PI * 2 + f;
            const bg = new THREE.IcosahedronGeometry(0.055 + pRng() * 0.02, 0);
            bg.translate(fx + Math.cos(ba) * 0.08, 0.24 + pRng() * 0.04, fz + Math.sin(ba) * 0.08);
            plantParts.push(paintVertexColor(bg, flowerColors[(f + b + qSeed) % flowerColors.length], 0.85, 1.06));
          }
        }
      }
    }

    // 4. Perimeter wrought-iron low fence rail topping the stone seat-walls.
    // Benches, globe lamp posts, and trash bins are emitted separately as breakable props.
    const furnishParts: THREE.BufferGeometry[] = [];
    const ironHex = 0x1f252a;
    for (const side of [-1, 1] as const) {
      for (const s of [-1, 1] as const) {
        furnishParts.push(paintVertexColor(createBoxPart(wallLen, 0.04, 0.04, s * wallOffset, 0.90, side * (half - 0.24)), ironHex, 0.85, 1.0));
        furnishParts.push(paintVertexColor(createBoxPart(0.04, 0.04, wallLen, side * (half - 0.24), 0.90, s * wallOffset), ironHex, 0.85, 1.0));
        // Vertical fence posts
        for (let p = -2; p <= 2; p++) {
          const t = p * (wallLen * 0.21);
          furnishParts.push(paintVertexColor(createBoxPart(0.035, 0.34, 0.035, s * wallOffset + t, 0.74, side * (half - 0.24)), ironHex, 0.78, 1.0));
          furnishParts.push(paintVertexColor(createBoxPart(0.035, 0.34, 0.035, side * (half - 0.24), 0.74, s * wallOffset + t), ironHex, 0.78, 1.0));
        }
      }
    }

    const localLamp = makeParkLampPostParts(0, 0, 0);
    this.parkGeoms = {
      lawn: mergeBufferGeometries(lawnParts),
      paver: mergeBufferGeometries(paverParts),
      detail: mergeBufferGeometries([...stoneParts, ...plantParts, ...furnishParts]),
      bench: mergeBufferGeometries(makeBenchParts(0, 0, 0, 0)),
      lamp: mergeBufferGeometries(localLamp.metal),
      lampGlobe: localLamp.globe,
    };
    this.parkMats = {
      lawn: injectAnalyticNightLighting(new THREE.MeshStandardMaterial({
        map: lawnTex, color: 0xffffff, vertexColors: true, roughness: 0.96, metalness: 0.0, envMapIntensity: 0.35,
      }), { streetScale: 0.45, storefrontScale: 0.0 }),
      paver: injectAnalyticNightLighting(new THREE.MeshStandardMaterial({
        map: paverTex, color: 0xffffff, roughness: 0.90, metalness: 0.02, envMapIntensity: 0.42,
      }), { streetScale: 0.55, storefrontScale: 0.0 }),
      detail: injectAnalyticNightLighting(new THREE.MeshStandardMaterial({
        color: 0xffffff, vertexColors: true, roughness: 0.86, metalness: 0.12, envMapIntensity: 0.46,
      }), { streetScale: 0.55, storefrontScale: 0.0 }),
    };
  }

  private buildParkBlock(seed: number, buildingSize: number): THREE.Group {
    const park = new THREE.Group();
    park.name = 'park-plaza';
    const d = this.parkDummy;
    const addSingle = (name: string, geom: THREE.BufferGeometry, mat: THREE.Material, x: number, y: number, z: number) => {
      const m = new THREE.InstancedMesh(geom, mat, 1);
      m.name = name;
      m.castShadow = false;
      m.receiveShadow = true;
      d.position.set(x, y, z);
      d.rotation.set(0, 0, 0);
      d.scale.set(1, 1, 1);
      d.updateMatrix();
      m.setMatrixAt(0, d.matrix);
      m.computeBoundingSphere();
      park.add(m);
    };

    addSingle('park-lawn', this.parkGeoms.lawn, this.parkMats.lawn, 0, 0, 0);
    addSingle('park-paver', this.parkGeoms.paver, this.parkMats.paver, 0, 0, 0);
    addSingle('park-detail', this.parkGeoms.detail, this.parkMats.detail, 0, 0, 0);

    // Breakable park furnishings from shared deterministic layout (zero drift vs Jolt colliders).
    const furnishings = computeParkFurnishings(buildingSize);
    if (furnishings.benches.length > 0) {
      const benchMesh = new THREE.InstancedMesh(this.parkGeoms.bench, this.parkMats.detail, furnishings.benches.length);
      benchMesh.name = 'prop-park-bench';
      benchMesh.castShadow = false;
      benchMesh.receiveShadow = true;
      const uids: string[] = [];
      for (let i = 0; i < furnishings.benches.length; i++) {
        const b = furnishings.benches[i];
        d.position.set(b.x, b.y, b.z);
        d.rotation.set(0, b.rotY, 0);
        d.scale.set(1, 1, 1);
        d.updateMatrix();
        benchMesh.setMatrixAt(i, d.matrix);
        uids.push(`${seed}:parkBench:${i}`);
      }
      benchMesh.userData.propUids = uids;
      benchMesh.instanceMatrix.needsUpdate = true;
      benchMesh.computeBoundingSphere();
      park.add(benchMesh);
    }
    if (furnishings.lamps.length > 0) {
      const lampMesh = new THREE.InstancedMesh(this.parkGeoms.lamp, this.parkMats.detail, furnishings.lamps.length);
      lampMesh.name = 'prop-park-lamp';
      lampMesh.castShadow = false;
      lampMesh.receiveShadow = true;

      // Dedicated globe + ground light pool sharing streetlamp materials/shaders (0 extra programs).
      const globeMat = this.streetscape.getLampLensMaterial();
      const globeMesh = new THREE.InstancedMesh(this.parkGeoms.lampGlobe, globeMat, furnishings.lamps.length);
      globeMesh.name = 'prop-park-lamp-globe';
      globeMesh.castShadow = false;
      globeMesh.receiveShadow = false;

      const poolAssets = this.streetscape.getParkLampPoolAssets();
      const poolMesh = new THREE.InstancedMesh(poolAssets.geometry, poolAssets.material, furnishings.lamps.length);
      poolMesh.name = 'prop-park-lamp-pool';
      poolMesh.castShadow = false;
      poolMesh.receiveShadow = false;

      const uids: string[] = [];
      for (let i = 0; i < furnishings.lamps.length; i++) {
        const lp = furnishings.lamps[i];
        d.position.set(lp.x, lp.y, lp.z);
        d.rotation.set(0, 0, 0);
        d.scale.set(1, 1, 1);
        d.updateMatrix();
        lampMesh.setMatrixAt(i, d.matrix);
        globeMesh.setMatrixAt(i, d.matrix);

        d.position.set(lp.x, lp.y + PARK_LAMP_POOL_Y_OFFSET, lp.z);
        d.scale.set(PARK_LAMP_POOL_SCALE, 1, PARK_LAMP_POOL_SCALE);
        d.updateMatrix();
        poolMesh.setMatrixAt(i, d.matrix);

        uids.push(`${seed}:parkLamp:${i}`);
      }
      lampMesh.userData.propUids = uids;
      globeMesh.userData.propUids = uids;
      poolMesh.userData.propUids = uids;
      lampMesh.instanceMatrix.needsUpdate = true;
      globeMesh.instanceMatrix.needsUpdate = true;
      poolMesh.instanceMatrix.needsUpdate = true;
      lampMesh.computeBoundingSphere();
      globeMesh.computeBoundingSphere();
      poolMesh.computeBoundingSphere();
      park.add(lampMesh, globeMesh, poolMesh);
    }
    if (furnishings.trashBins.length > 0) {
      // Reuse street trash-bin geometry/material so park bins batch into `prop-trash-bin` (0 extra draw calls).
      const binAssets = this.streetscape.getTrashBinAssets();
      const binMesh = new THREE.InstancedMesh(binAssets.geometry, binAssets.material, furnishings.trashBins.length);
      binMesh.name = 'prop-trash-bin';
      binMesh.castShadow = false;
      binMesh.receiveShadow = true;
      const uids: string[] = [];
      for (let i = 0; i < furnishings.trashBins.length; i++) {
        const tr = furnishings.trashBins[i];
        d.position.set(tr.x, tr.y, tr.z);
        d.rotation.set(0, 0, 0);
        d.scale.set(1, 1, 1);
        d.updateMatrix();
        binMesh.setMatrixAt(i, d.matrix);
        uids.push(`${seed}:parkTrash:${i}`);
      }
      binMesh.userData.propUids = uids;
      binMesh.instanceMatrix.needsUpdate = true;
      binMesh.computeBoundingSphere();
      park.add(binMesh);
    }

    // Four quadrant park trees sharing the alpha-card street-tree asset + impostor batch,
    // placed via computeParkLayout so Jolt trunk colliders match 1:1.
    const parkLayout = computeParkLayout(buildingSize, seed);
    const treeAssets = this.streetscape.getStreetTreeAssets();
    const canopyMesh = new THREE.InstancedMesh(treeAssets.geometry, treeAssets.material, parkLayout.trees.length);
    canopyMesh.name = 'park-tree-canopy';
    canopyMesh.castShadow = false;
    canopyMesh.receiveShadow = true;
    const PARK_TREE_TINTS = [0xf2f7e8, 0xdcebd0, 0xe8f0d4, 0xd2e3c2];
    parkLayout.trees.forEach((t, i) => {
      d.position.set(t.x, t.y, t.z);
      d.rotation.set(0, t.rotY, 0);
      d.scale.set(t.widthScale, t.heightScale, t.widthScale);
      d.updateMatrix();
      canopyMesh.setMatrixAt(i, d.matrix);
      canopyMesh.setColorAt(i, new THREE.Color(PARK_TREE_TINTS[(seed + i * 3) % PARK_TREE_TINTS.length]));
    });
    canopyMesh.instanceMatrix.needsUpdate = true;
    if (canopyMesh.instanceColor) canopyMesh.instanceColor.needsUpdate = true;
    canopyMesh.computeBoundingSphere();
    park.add(canopyMesh);

    return park;
  }

  build(cell: CityCellData): THREE.Group {
    const group = new THREE.Group();
    group.name = `city-cell-${cell.key}`;
    group.position.set(cell.centerX, 0, cell.centerZ);

    // 1. Roadway asphalt (y=0.0m), road markings (y=0.01m), raised sidewalk (y=0.15m), and props.
    const streetGroup = this.streetscape.buildCellStreetscape(cell.building.seed);
    group.add(streetGroup);

    // 2. Building shell OR low-rise park/plaza seated cleanly on top of the raised sidewalk.
    const sidewalkH = CITY_CONFIG.streetscape.sidewalkHeight;
    if (cell.isPark) {
      const park = this.buildParkBlock(cell.building.seed, cell.building.widthBays * 4);
      park.position.y = sidewalkH;
      group.add(park);
      return group;
    }
    const windows: WindowPlacement[] = [];
    const building = this.buildingGenerator.generate(cell.building, windows);
    building.position.y = sidewalkH;
    group.add(building);

    // 3. Build chunk-local window InstancedMesh batches (raised by sidewalkHeight to match building).
    if (windows.length > 0) {
      const styleBatches = new Map<ArchitecturalStyle, StyleWindowBatch>();
      const rng = createWindowRng(cell.building.seed ^ 0x9e3779b9);

      for (const wp of windows) {
        let batch = styleBatches.get(wp.style);
        if (!batch) {
          batch = new StyleWindowBatch(wp.style, this.windowAssets.get(wp.style));
          styleBatches.set(wp.style, batch);
        }
        this.tmpPos.set(wp.x, wp.y + sidewalkH, wp.z);
        this.tmpWorldHashPos.set(cell.centerX + wp.x, wp.y + sidewalkH, cell.centerZ + wp.z);
        batch.addWindow(this.tmpPos, wp.rotY, rng, this.tmpWorldHashPos, cell.building.seed, wp.floorIndex, wp.bayIndex);
      }

      for (const batch of styleBatches.values()) {
        const mesh = batch.finalize();
        if (mesh) {
          mesh.userData.cellKey = cell.key;
          group.add(mesh);
        }
        // Only clears batch arrays; shared geometry/material/texture stay alive.
        batch.dispose();
      }
    }

    return group;
  }

  /**
   * Releases ONLY chunk-specific InstancedMesh instance buffers when unloading a chunk.
   * Shared style geometries, materials, and procedural textures remain alive.
   */
  disposeCell(group: THREE.Group): void {
    group.traverse((obj) => {
      if (obj instanceof THREE.InstancedMesh) {
        if (obj.name.startsWith('interior-windows-')) {
          obj.geometry.dispose();
        }
        obj.dispose();
      }
    });
  }

  rebuildCaches(): void {
    this.streetscape.rebuildSidewalkGeometry();
    this.streetscape.rebuildTreeGeometry();
    this.buildingGenerator.rebuildBaseCaches();
  }

  applyLiveConfig(): void {
    const nightFactor = computeNightFactor();
    const skyCol = new THREE.Color(CITY_CONFIG.skyDome.horizonColor);
    const ambientVal = THREE.MathUtils.lerp(0.14, 0.03, nightFactor);

    for (const assets of this.windowAssets.values()) {
      assets.material.uniforms.uRoomDepth.value = CITY_CONFIG.interiors.roomDepth;
      assets.material.uniforms.uFresnelStrength.value = CITY_CONFIG.interiors.glassReflection;
      assets.material.uniforms.uGlassWarping.value = CITY_CONFIG.ultraRealism.glassWarping;
      if (assets.material.uniforms.uPaneWarpStrength) {
        assets.material.uniforms.uPaneWarpStrength.value = CITY_CONFIG.interiors.paneWarpStrength;
      }
      assets.material.uniforms.uNightFactor.value = nightFactor;
      assets.material.uniforms.uUnlitBrightness.value = CITY_CONFIG.interiors.unlitWindowBrightness;
      assets.material.uniforms.uDitherFadeEnabled.value = CITY_CONFIG.streaming.ditherFadeEnabled
        ? 1.0
        : 0.0;
      assets.material.uniforms.uShaderWindowTrim.value = CITY_CONFIG.streaming.shaderWindowTrim
        ? 1.0
        : 0.0;
      assets.material.uniforms.uWindowRecessDepth.value = CITY_CONFIG.interiors.windowRecessDepth;
      assets.material.uniforms.uMullionBevelStrength.value =
        CITY_CONFIG.interiors.mullionBevelStrength;
      assets.material.uniforms.uBlindParallaxOffset.value =
        CITY_CONFIG.interiors.blindParallaxOffset;
      assets.material.uniforms.uMullionShadowStrength.value =
        CITY_CONFIG.interiors.mullionShadowStrength;
      assets.material.uniforms.uSkyColor.value.copy(skyCol);
      assets.material.uniforms.uAmbientColor.value.setRGB(ambientVal, ambientVal * 1.05, ambientVal * 1.2);
    }
    this.streetscape.applyLiveConfig();
    this.buildingGenerator.applyLiveConfig();
  }

  dispose(): void {
    this.streetscape.dispose();
    this.buildingGenerator.dispose();
    for (const assets of this.windowAssets.values()) {
      disposeSharedWindowStyleAssets(assets);
    }
    this.windowAssets.clear();
    for (const geom of Object.values(this.parkGeoms)) geom.dispose();
    for (const mat of Object.values(this.parkMats)) mat.dispose();
    for (const tex of this.parkTextures) tex.dispose();
    this.parkTextures.length = 0;
  }
}
