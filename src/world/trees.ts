import * as THREE from 'three';
import { registerAnisotropyTexture } from './textureQuality';
import { createSeededRandom } from './manhattan/types';

export interface TreeAtlasRegion {
  u0: number;
  u1: number;
  v0: number;
  v1: number;
}

export type TreeAtlasRegions = {
  leafA: TreeAtlasRegion;
  leafB: TreeAtlasRegion;
  impostor: TreeAtlasRegion;
  bark: TreeAtlasRegion;
};

export interface StreetTreeGeometryOptions {
  leafCardCount: number;
  leafCardSize: number;
}

export const TREE_ATLAS_SIZE = 1024;
/** Transparent gutter inset (px) inside each 512px quadrant so mipmaps never bleed bark into leaf/impostor edges. */
export const TREE_ATLAS_PADDING_PX = 8;

// Canvas quadrants (pixel coordinates are top-left origin; UVs are bottom-left after flipY):
//   top-left     512x512  leaf cluster tile A
//   top-right    512x512  leaf cluster tile B
//   bottom-left  512x512  full-tree impostor silhouette
//   bottom-right 512x512  bark strip tile
function canvasRectToUv(
  x: number,
  y: number,
  width: number,
  height: number,
  padPx = TREE_ATLAS_PADDING_PX,
  size = TREE_ATLAS_SIZE,
): TreeAtlasRegion {
  return {
    u0: (x + padPx) / size,
    u1: (x + width - padPx) / size,
    v0: 1 - (y + height - padPx) / size,
    v1: 1 - (y + padPx) / size,
  };
}

export const TREE_ATLAS_REGIONS: TreeAtlasRegions = {
  leafA: canvasRectToUv(0, 0, 512, 512),
  leafB: canvasRectToUv(512, 0, 512, 512),
  impostor: canvasRectToUv(0, 512, 512, 512),
  bark: canvasRectToUv(512, 512, 512, 512),
};

const LEAF_PALETTE = [
  '#1b3015',
  '#24401c',
  '#2f5223',
  '#3b632a',
  '#487330',
  '#568236',
  '#66913e',
  '#79a148',
  '#8eb054',
  '#a1be62',
];

const TREE_BARK_HEX = '#534131';

function drawLeaf(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  length: number,
  width: number,
  angle: number,
  color: string,
): void {
  const hl = length * 0.5;
  const hw = width * 0.5;
  ctx.save();
  ctx.translate(x, y);
  ctx.rotate(angle);
  ctx.beginPath();
  ctx.moveTo(-hl, 0);
  ctx.quadraticCurveTo(-hl * 0.15, -hw, hl, 0);
  ctx.quadraticCurveTo(-hl * 0.15, hw, -hl, 0);
  ctx.closePath();
  ctx.fillStyle = color;
  ctx.fill();
  // Subtle midrib highlight for close-up card detail.
  ctx.strokeStyle = 'rgba(206, 230, 160, 0.22)';
  ctx.lineWidth = Math.max(0.8, width * 0.06);
  ctx.beginPath();
  ctx.moveTo(-hl * 0.78, 0);
  ctx.lineTo(hl * 0.64, 0);
  ctx.stroke();
  ctx.restore();
}

function drawLeafClusterTile(
  ctx: CanvasRenderingContext2D,
  originX: number,
  originY: number,
  size: number,
  seed: number,
  aspectX: number,
  aspectY: number,
): void {
  const rand = createSeededRandom(seed);
  const cx = originX + size * 0.5;
  const cy = originY + size * 0.5;
  const radiusX = size * 0.40 * aspectX;
  const radiusY = size * 0.38 * aspectY;

  // Darker internal twig fan emerging from the lower leaf cluster (kept clear of UV borders).
  ctx.save();
  ctx.strokeStyle = '#382b20';
  ctx.lineCap = 'round';
  for (let i = 0; i < 6; i++) {
    const spread = (i - 2.5) * 0.25 + (rand() - 0.5) * 0.08;
    ctx.lineWidth = Math.max(2.2, size * 0.013 * (1 - Math.abs(i - 2.5) * 0.14));
    ctx.beginPath();
    ctx.moveTo(cx, originY + size * 0.86);
    ctx.quadraticCurveTo(cx + Math.sin(spread) * size * 0.15, cy + radiusY * 0.28, cx + Math.sin(spread) * size * 0.29, cy - radiusY * 0.16);
    ctx.stroke();
  }
  ctx.restore();

  // Three depth layers: deep shaded interior -> mid-tone volume -> sunlit outer tips.
  const leafCount = 340;
  for (let layer = 0; layer < 3; layer++) {
    const layerCount = Math.round(leafCount * (layer === 0 ? 0.34 : layer === 1 ? 0.36 : 0.30));
    for (let i = 0; i < layerCount; i++) {
      const theta = rand() * Math.PI * 2;
      const radialBase = layer === 0 ? rand() * 0.82 : layer === 1 ? Math.sqrt(rand()) * 0.96 : 0.22 + Math.sqrt(rand()) * 0.78;
      const px = cx + Math.cos(theta) * radiusX * radialBase;
      const py = cy + Math.sin(theta) * radiusY * radialBase;
      const normY = (py - (cy - radiusY)) / (radiusY * 2);
      const normX = (px - (cx - radiusX)) / (radiusX * 2);
      // Brighter top-left sunlit leaves, richer dark green interior/underside.
      const light = Math.max(0, Math.min(1, 1 - normY * 0.74 - normX * 0.16 + (rand() - 0.5) * 0.24));
      let idx: number;
      if (layer === 0) {
        idx = Math.min(3, Math.floor(light * 3.2 + rand() * 1.1));
      } else if (layer === 1) {
        idx = Math.min(7, 2 + Math.floor(light * 5.0 + rand() * 0.9));
      } else {
        idx = Math.min(LEAF_PALETTE.length - 1, 3 + Math.floor(light * 6.5 + rand() * 0.7));
      }
      const sizeScale = layer === 0 ? 1.18 : layer === 1 ? 1.02 : 0.88;
      drawLeaf(
        ctx,
        px,
        py,
        size * (0.048 + rand() * 0.032) * sizeScale,
        size * (0.024 + rand() * 0.017) * sizeScale,
        theta + Math.PI * 0.5 + (rand() - 0.5) * 1.6,
        LEAF_PALETTE[Math.max(0, idx)],
      );
    }
  }
}

function drawImpostorTreeTile(
  ctx: CanvasRenderingContext2D,
  originX: number,
  originY: number,
  size: number,
  seed: number,
): void {
  const rand = createSeededRandom(seed);
  const baseX = originX + size * 0.5;
  const baseY = originY + size * 0.965;
  const canopyCY = originY + size * 0.4;
  const treeHeight = size * 0.92;

  // Trunk with root flare and two main limbs.
  ctx.fillStyle = '#4b3929';
  ctx.beginPath();
  ctx.moveTo(baseX - size * 0.048, baseY);
  ctx.quadraticCurveTo(baseX - size * 0.03, baseY - treeHeight * 0.24, baseX - size * 0.022, canopyCY + size * 0.11);
  ctx.lineTo(baseX + size * 0.022, canopyCY + size * 0.11);
  ctx.quadraticCurveTo(baseX + size * 0.03, baseY - treeHeight * 0.24, baseX + size * 0.052, baseY);
  ctx.closePath();
  ctx.fill();
  ctx.strokeStyle = 'rgba(132, 104, 76, 0.45)';
  ctx.lineWidth = size * 0.012;
  ctx.beginPath();
  ctx.moveTo(baseX - size * 0.018, baseY - size * 0.02);
  ctx.lineTo(baseX - size * 0.008, canopyCY + size * 0.16);
  ctx.stroke();

  ctx.strokeStyle = '#493728';
  ctx.lineCap = 'round';
  const limbSpecs: Array<[number, number, number, number]> = [
    [baseX, canopyCY + size * 0.14, baseX - size * 0.17, canopyCY - size * 0.06],
    [baseX, canopyCY + size * 0.14, baseX + size * 0.18, canopyCY - size * 0.05],
    [baseX, canopyCY + size * 0.12, baseX + size * 0.04, canopyCY - size * 0.17],
  ];
  for (const [x0, y0, x1, y1] of limbSpecs) {
    ctx.lineWidth = size * 0.024;
    ctx.beginPath();
    ctx.moveTo(x0, y0);
    ctx.quadraticCurveTo((x0 + x1) * 0.5, y0 - size * 0.07, x1, y1);
    ctx.stroke();
  }

  // Organic broad multi-lobe crown (London plane / NYC street tree silhouette).
  const clusterCenters: Array<[number, number, number]> = [
    [0.5, 0.26, 0.23],
    [0.28, 0.39, 0.22],
    [0.72, 0.38, 0.22],
    [0.41, 0.52, 0.21],
    [0.61, 0.53, 0.20],
    [0.48, 0.15, 0.17],
    [0.20, 0.56, 0.16],
    [0.80, 0.56, 0.16],
    [0.34, 0.23, 0.16],
    [0.67, 0.24, 0.16],
  ];

  const totalLeaves = 980;
  const leavesPerCluster = Math.floor(totalLeaves / clusterCenters.length);
  for (let layer = 0; layer < 2; layer++) {
    for (const [cxNorm, cyNorm, rNorm] of clusterCenters) {
      const cx = originX + size * cxNorm;
      const cy = originY + size * cyNorm;
      const radius = size * rNorm;
      const count = layer === 0 ? Math.round(leavesPerCluster * 0.5) : Math.round(leavesPerCluster * 0.5);
      for (let i = 0; i < count; i++) {
        const theta = rand() * Math.PI * 2;
        const radial = Math.sqrt(rand());
        const px = cx + Math.cos(theta) * radius * radial;
        const py = cy + Math.sin(theta) * radius * radial;
        const pyClamped = Math.max(originY + size * 0.032, Math.min(originY + size * 0.77, py));
        const normY = (pyClamped - originY - size * 0.03) / (size * 0.7);
        const normX = (px - originX) / size;
        const light = Math.max(0, Math.min(1, 1 - normY * 0.76 - normX * 0.14 + (rand() - 0.5) * 0.28));
        const paletteIdx =
          layer === 0
            ? Math.max(0, Math.min(4, Math.floor(light * 4 + rand() * 1.1)))
            : Math.max(1, Math.min(LEAF_PALETTE.length - 1, 2 + Math.floor(light * 7.0 + rand() * 0.7)));
        drawLeaf(
          ctx,
          px,
          pyClamped,
          size * (0.023 + rand() * 0.016) * (layer === 0 ? 1.16 : 1),
          size * (0.012 + rand() * 0.008),
          theta + Math.PI * 0.5 + (rand() - 0.5) * 1.7,
          LEAF_PALETTE[paletteIdx],
        );
      }
    }
  }
}

function drawBarkTile(ctx: CanvasRenderingContext2D, originX: number, originY: number, size: number): void {
  const rand = createSeededRandom(9917);
  ctx.fillStyle = TREE_BARK_HEX;
  ctx.fillRect(originX, originY, size, size);
  for (let i = 0; i < 320; i++) {
    const x = originX + rand() * size;
    const y = originY + rand() * size;
    const w = size * (0.008 + rand() * 0.02);
    const h = size * (0.06 + rand() * 0.22);
    const shade = 38 + Math.floor(rand() * 58);
    const r = Math.round(shade * 1.32);
    const g = Math.round(shade * 1.02);
    const b = Math.round(shade * 0.72);
    ctx.strokeStyle = `rgba(${r}, ${g}, ${b}, ${0.26 + rand() * 0.36})`;
    ctx.lineWidth = w;
    ctx.beginPath();
    ctx.moveTo(x, y);
    ctx.bezierCurveTo(
      x + (rand() - 0.5) * size * 0.025,
      y + h * 0.35,
      x + (rand() - 0.5) * size * 0.025,
      y + h * 0.7,
      x + (rand() - 0.5) * size * 0.02,
      y + h,
    );
    ctx.stroke();
  }
  for (let i = 0; i < 8; i++) {
    const x = originX + size * (0.12 + rand() * 0.76);
    const y = originY + size * (0.12 + rand() * 0.76);
    ctx.strokeStyle = 'rgba(34, 25, 18, 0.55)';
    ctx.lineWidth = size * 0.014;
    ctx.beginPath();
    ctx.ellipse(x, y, size * 0.03, size * 0.05, rand() * Math.PI, 0, Math.PI * 2);
    ctx.stroke();
  }
}

function createFallbackTreeAtlas(): THREE.DataTexture {
  const size = 64;
  const data = new Uint8Array(size * size * 4);
  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const idx = (y * size + x) * 4;
      const left = x < size / 2;
      const top = y < size / 2;
      if (!top && !left) {
        // Bark quadrant (bottom-right in canvas coordinates).
        data[idx] = 90;
        data[idx + 1] = 69;
        data[idx + 2] = 51;
        data[idx + 3] = 255;
      } else {
        // Leaf / impostor quadrants.
        const variation = ((x * 13 + y * 7) % 5) * 8;
        data[idx] = 58 + variation;
        data[idx + 1] = 96 + variation;
        data[idx + 2] = 44 + variation;
        data[idx + 3] = 255;
      }
    }
  }
  const tex = new THREE.DataTexture(data, size, size, THREE.RGBAFormat);
  tex.wrapS = THREE.ClampToEdgeWrapping;
  tex.wrapT = THREE.ClampToEdgeWrapping;
  tex.generateMipmaps = true;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.needsUpdate = true;
  return registerAnisotropyTexture(tex, 'hero');
}

/**
 * Builds the shared 1024² street-tree atlas:
 *  - two 512² leaf-cluster cards for close range
 *  - one 512² full-tree silhouette impostor for distance
 *  - one 512² bark tile for the trunk and limbs
 */
export function createTreeAtlasTexture(): THREE.Texture {
  if (typeof document === 'undefined') {
    return createFallbackTreeAtlas();
  }
  const size = TREE_ATLAS_SIZE;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');
  if (!ctx) return createFallbackTreeAtlas();
  ctx.clearRect(0, 0, size, size);

  drawLeafClusterTile(ctx, 0, 0, 512, 4127, 1.0, 0.98);
  drawLeafClusterTile(ctx, 512, 0, 512, 8231, 0.96, 1.02);
  drawImpostorTreeTile(ctx, 0, 512, 512, 12983);
  drawBarkTile(ctx, 512, 512, 512);
  // Enforce a clean transparent outer gutter around each leaf/impostor quadrant so
  // bilinear/anisotropic taps never pick up neighboring opaque bark pixels.
  ctx.clearRect(0, 512 - 16, 1024, 16);
  ctx.clearRect(512 - 16, 0, 16, 512);
  ctx.clearRect(512 - 16, 512, 16, 512);

  const tex = new THREE.CanvasTexture(canvas);
  tex.wrapS = THREE.ClampToEdgeWrapping;
  tex.wrapT = THREE.ClampToEdgeWrapping;
  tex.generateMipmaps = true;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.magFilter = THREE.LinearFilter;
  tex.colorSpace = THREE.SRGBColorSpace;
  tex.needsUpdate = true;
  return registerAnisotropyTexture(tex, 'hero');
}

interface TreePart {
  geometry: THREE.BufferGeometry;
  impostor: boolean;
  foliage: boolean;
}

function remapRegionUv(geometry: THREE.BufferGeometry, region: TreeAtlasRegion): void {
  const uv = geometry.getAttribute('uv');
  if (!uv) return;
  for (let i = 0; i < uv.count; i++) {
    uv.setXY(
      i,
      region.u0 + uv.getX(i) * (region.u1 - region.u0),
      region.v0 + uv.getY(i) * (region.v1 - region.v0),
    );
  }
  uv.needsUpdate = true;
}

function applyShadeColors(
  geometry: THREE.BufferGeometry,
  bottomShade: number,
  topShade: number,
  minY: number,
  maxY: number,
): void {
  const pos = geometry.getAttribute('position');
  const colors = new Float32Array(pos.count * 3);
  const span = Math.max(1e-4, maxY - minY);
  for (let i = 0; i < pos.count; i++) {
    const t = Math.max(0, Math.min(1, (pos.getY(i) - minY) / span));
    const shade = bottomShade + (topShade - bottomShade) * t;
    colors[i * 3] = shade;
    colors[i * 3 + 1] = shade;
    colors[i * 3 + 2] = shade;
  }
  geometry.setAttribute('color', new THREE.BufferAttribute(colors, 3));
}

function makeLeafCardPart(
  width: number,
  height: number,
  centerY: number,
  yaw: number,
  tiltX: number,
  tiltZ: number,
  offsetX: number,
  offsetZ: number,
  region: TreeAtlasRegion,
  bottomShade: number,
  topShade: number,
): TreePart {
  const geo = new THREE.PlaneGeometry(width, height, 1, 1);
  remapRegionUv(geo, region);
  applyShadeColors(geo, bottomShade, topShade, -height * 0.5, height * 0.5);
  geo.rotateX(tiltX);
  geo.rotateZ(tiltZ);
  geo.rotateY(yaw);
  geo.translate(offsetX, centerY, offsetZ);
  return { geometry: geo, impostor: false, foliage: true };
}

function makeImpostorPlanePart(
  width: number,
  height: number,
  centerY: number,
  yaw: number,
  region: TreeAtlasRegion,
): TreePart {
  const geo = new THREE.PlaneGeometry(width, height, 1, 1);
  remapRegionUv(geo, region);
  applyShadeColors(geo, 0.92, 1.0, -height * 0.5, height * 0.5);
  geo.rotateY(yaw);
  geo.translate(0, centerY, 0);
  return { geometry: geo, impostor: true, foliage: true };
}

function makeBarkTubePart(
  radiusTop: number,
  radiusBottom: number,
  height: number,
  radialSegments: number,
  openEnded: boolean,
  region: TreeAtlasRegion,
  baseX: number,
  baseY: number,
  baseZ: number,
  yaw: number,
  tiltZ: number,
  bottomShade: number,
  topShade: number,
): TreePart {
  const geo = new THREE.CylinderGeometry(radiusTop, radiusBottom, height, radialSegments, 1, openEnded);
  remapRegionUv(geo, region);
  applyShadeColors(geo, bottomShade, topShade, -height * 0.5, height * 0.5);
  geo.translate(0, height * 0.5, 0);
  geo.rotateZ(tiltZ);
  geo.rotateY(yaw);
  geo.translate(baseX, baseY, baseZ);
  return { geometry: geo, impostor: false, foliage: false };
}

function mergeTreeParts(parts: TreePart[]): THREE.BufferGeometry {
  const normalized = parts.map((p) => ({
    ...p,
    geometry: p.geometry.index ? p.geometry.toNonIndexed() : p.geometry,
  }));
  let total = 0;
  for (const p of normalized) total += p.geometry.getAttribute('position').count;

  const positions = new Float32Array(total * 3);
  const normals = new Float32Array(total * 3);
  const uvs = new Float32Array(total * 2);
  const colors = new Float32Array(total * 3);
  const impostorAttr = new Float32Array(total);
  const foliageAttr = new Float32Array(total);

  let vertexOffset = 0;
  for (const part of normalized) {
    const geo = part.geometry;
    const pos = geo.getAttribute('position');
    const norm = geo.getAttribute('normal');
    const uv = geo.getAttribute('uv');
    const color = geo.getAttribute('color');
    const count = pos.count;

    positions.set(pos.array as Float32Array, vertexOffset * 3);
    if (norm) normals.set(norm.array as Float32Array, vertexOffset * 3);
    if (uv) uvs.set(uv.array as Float32Array, vertexOffset * 2);
    if (color) colors.set(color.array as Float32Array, vertexOffset * 3);

    impostorAttr.fill(part.impostor ? 1 : 0, vertexOffset, vertexOffset + count);
    foliageAttr.fill(part.foliage ? 1 : 0, vertexOffset, vertexOffset + count);
    vertexOffset += count;
    geo.dispose();
  }
  for (const p of parts) p.geometry.dispose();

  const merged = new THREE.BufferGeometry();
  merged.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  merged.setAttribute('normal', new THREE.BufferAttribute(normals, 3));
  merged.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
  merged.setAttribute('color', new THREE.BufferAttribute(colors, 3));
  merged.setAttribute('aTreeImpostor', new THREE.BufferAttribute(impostorAttr, 1));
  merged.setAttribute('aTreeFoliage', new THREE.BufferAttribute(foliageAttr, 1));
  merged.computeBoundingBox();
  merged.computeBoundingSphere();
  return merged;
}

/**
 * Builds one shared instanced street-tree mesh containing both:
 *  - close-up card tree: tapered trunk, 3 limbs, radial alpha-tested leaf cards + top cap
 *  - distant impostor: 3 crossed silhouette planes (6 tris) sharing the same material/draw call
 * The vertex shader flags `aTreeImpostor` so the material collapsible/cross-dissolves by camera distance.
 */
export function createStreetTreeGeometry(options: StreetTreeGeometryOptions): THREE.BufferGeometry {
  const cardCount = Math.max(3, Math.min(12, Math.round(options.leafCardCount)));
  const cardSize = Math.max(0.5, Math.min(1.6, options.leafCardSize));
  const parts: TreePart[] = [];

  // Flared root collar grounding the trunk smoothly into the soil/iron tree pit.
  parts.push(
    makeBarkTubePart(
      0.205,
      0.305,
      0.46,
      7,
      false,
      TREE_ATLAS_REGIONS.bark,
      0,
      0,
      0,
      0,
      0,
      0.52,
      0.72,
    ),
  );

  // Tapered main trunk rising into the lower crown.
  parts.push(
    makeBarkTubePart(
      0.11,
      0.205,
      2.65,
      7,
      false,
      TREE_ATLAS_REGIONS.bark,
      0,
      0.40,
      0,
      0.15,
      0,
      0.70,
      0.98,
    ),
  );

  // Five gracefully spreading limbs giving rich upward canopy structure.
  const limbSpecs: Array<{ yaw: number; tilt: number; length: number; baseY: number; rBot: number; rTop: number }> = [
    { yaw: 0.25, tilt: 0.58, length: 1.95, baseY: 1.95, rBot: 0.09, rTop: 0.032 },
    { yaw: 1.55, tilt: -0.52, length: 1.75, baseY: 2.15, rBot: 0.082, rTop: 0.03 },
    { yaw: 2.85, tilt: 0.64, length: 1.85, baseY: 1.88, rBot: 0.086, rTop: 0.03 },
    { yaw: 4.15, tilt: -0.60, length: 1.70, baseY: 2.08, rBot: 0.078, rTop: 0.028 },
    { yaw: 5.35, tilt: 0.44, length: 1.65, baseY: 2.35, rBot: 0.072, rTop: 0.026 },
  ];
  for (const limb of limbSpecs) {
    parts.push(
      makeBarkTubePart(
        limb.rTop,
        limb.rBot,
        limb.length,
        5,
        true,
        TREE_ATLAS_REGIONS.bark,
        0,
        limb.baseY,
        0,
        limb.yaw,
        limb.tilt,
        0.68,
        0.92,
      ),
    );
  }

  // Layer 1: Outer radial skirt cards forming a broader, fuller NYC broadleaf silhouette.
  for (let i = 0; i < cardCount; i++) {
    const yaw = (i / cardCount) * Math.PI + 0.14;
    const polarity = i % 2 === 0 ? 1 : -1;
    const tiltX = polarity * (0.14 + 0.10 * ((i * 5) % 3));
    const tiltZ = (((i * 7) % 3) - 1) * 0.09;
    const centerY = 3.95 + (((i * 3) % 5) - 2) * 0.14;
    const cardW = 3.95 * cardSize * (0.94 + ((i * 5) % 4) * 0.035);
    const cardH = 3.25 * cardSize * (0.95 + ((i * 3) % 3) * 0.04);
    const offsetX = Math.sin(yaw + 0.65) * 0.28 * cardSize;
    const offsetZ = Math.cos(yaw + 0.65) * 0.28 * cardSize;
    parts.push(
      makeLeafCardPart(
        cardW,
        cardH,
        centerY,
        yaw,
        tiltX,
        tiltZ,
        offsetX,
        offsetZ,
        i % 2 === 0 ? TREE_ATLAS_REGIONS.leafA : TREE_ATLAS_REGIONS.leafB,
        0.64,
        0.98,
      ),
    );
  }

  // Layer 2: Upper inner dome cards to eliminate flat cross-plane gaps and add rounded height.
  for (let i = 0; i < 4; i++) {
    const yaw = (i / 4) * Math.PI + 0.39;
    const tiltX = (i % 2 === 0 ? 1 : -1) * 0.42;
    const centerY = 4.78 + (i % 2) * 0.16;
    const offsetX = Math.cos(yaw) * 0.26 * cardSize;
    const offsetZ = Math.sin(yaw) * 0.26 * cardSize;
    parts.push(
      makeLeafCardPart(
        3.05 * cardSize,
        2.35 * cardSize,
        centerY,
        yaw,
        tiltX,
        0.08 * (i % 2 === 0 ? 1 : -1),
        offsetX,
        offsetZ,
        i % 2 === 0 ? TREE_ATLAS_REGIONS.leafB : TREE_ATLAS_REGIONS.leafA,
        0.74,
        1.04,
      ),
    );
  }

  // Two crossed angled top cap cards give lush multi-lobed canopy volume from elevated views.
  parts.push(
    makeLeafCardPart(
      3.1 * cardSize,
      2.65 * cardSize,
      4.92 * Math.min(1.08, cardSize),
      0.45,
      -0.96,
      0.12,
      0,
      -0.1 * cardSize,
      TREE_ATLAS_REGIONS.leafA,
      0.80,
      1.04,
    ),
  );
  parts.push(
    makeLeafCardPart(
      2.85 * cardSize,
      2.45 * cardSize,
      5.08 * Math.min(1.08, cardSize),
      2.02,
      -0.92,
      -0.14,
      0.08 * cardSize,
      0.06 * cardSize,
      TREE_ATLAS_REGIONS.leafB,
      0.82,
      1.06,
    ),
  );

  // Distant impostor: three crossed full-tree silhouette planes (6 tris total).
  for (let i = 0; i < 3; i++) {
    parts.push(
      makeImpostorPlanePart(
        5.05,
        5.95,
        2.975,
        (i / 3) * Math.PI,
        TREE_ATLAS_REGIONS.impostor,
      ),
    );
  }

  return mergeTreeParts(parts);
}
