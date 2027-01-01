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
  '#223a1b',
  '#2c4c22',
  '#365d28',
  '#426d2f',
  '#4f7c35',
  '#5d8b3c',
  '#6e9a45',
  '#82aa50',
  '#96b75d',
];

const TREE_BARK_HEX = '#5a4533';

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
  const radiusX = size * 0.36 * aspectX;
  const radiusY = size * 0.36 * aspectY;

  // Subtle dark branchlets fanning out from inside the lower leaf cluster (kept clear of UV borders).
  ctx.save();
  ctx.strokeStyle = '#3f3124';
  ctx.lineCap = 'round';
  for (let i = 0; i < 5; i++) {
    const spread = (i - 2) * 0.28 + (rand() - 0.5) * 0.1;
    ctx.lineWidth = Math.max(2, size * 0.012 * (1 - Math.abs(i - 2) * 0.15));
    ctx.beginPath();
    ctx.moveTo(cx, originY + size * 0.84);
    ctx.quadraticCurveTo(cx + Math.sin(spread) * size * 0.14, cy + radiusY * 0.3, cx + Math.sin(spread) * size * 0.26, cy - radiusY * 0.12);
    ctx.stroke();
  }
  ctx.restore();

  const leafCount = 250;
  // Back layer: slightly darker leaves, then front sunlit layer.
  for (let layer = 0; layer < 2; layer++) {
    const layerCount = layer === 0 ? Math.round(leafCount * 0.48) : Math.round(leafCount * 0.52);
    for (let i = 0; i < layerCount; i++) {
      const theta = rand() * Math.PI * 2;
      const radial = Math.sqrt(rand());
      const px = cx + Math.cos(theta) * radiusX * radial;
      const py = cy + Math.sin(theta) * radiusY * radial;
      const normY = (py - (cy - radiusY)) / (radiusY * 2);
      const normX = (px - (cx - radiusX)) / (radiusX * 2);
      // Brighter top-left leaves, darker underside/right.
      const light = Math.max(0, Math.min(1, 1 - normY * 0.72 - normX * 0.16 + (rand() - 0.5) * 0.28));
      if (layer === 0) {
        const idx = Math.min(4, Math.floor(light * 4 + rand() * 1.4));
        const color = LEAF_PALETTE[Math.max(0, idx)];
        drawLeaf(
          ctx,
          px,
          py,
          size * (0.05 + rand() * 0.034),
          size * (0.024 + rand() * 0.018),
          theta + Math.PI * 0.5 + (rand() - 0.5) * 1.5,
          color,
        );
      } else {
        const idx = Math.min(LEAF_PALETTE.length - 1, 2 + Math.floor(light * 6.4 + rand() * 0.8));
        const color = LEAF_PALETTE[Math.max(0, idx)];
        drawLeaf(
          ctx,
          px,
          py,
          size * (0.045 + rand() * 0.032),
          size * (0.022 + rand() * 0.016),
          theta + Math.PI * 0.5 + (rand() - 0.5) * 1.7,
          color,
        );
      }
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

  // Organic multi-lobe canopy painted as hundreds of individual leaves so the
  // distant silhouette reads as a broadleaf street tree rather than a blob.
  const clusterCenters: Array<[number, number, number]> = [
    [0.5, 0.28, 0.22],
    [0.3, 0.4, 0.2],
    [0.7, 0.39, 0.21],
    [0.42, 0.52, 0.2],
    [0.62, 0.54, 0.19],
    [0.5, 0.17, 0.16],
    [0.23, 0.58, 0.15],
    [0.78, 0.58, 0.15],
  ];

  const totalLeaves = 780;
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
        const pyClamped = Math.max(originY + size * 0.035, Math.min(originY + size * 0.76, py));
        const normY = (pyClamped - originY - size * 0.03) / (size * 0.7);
        const normX = (px - originX) / size;
        const light = Math.max(0, Math.min(1, 1 - normY * 0.76 - normX * 0.14 + (rand() - 0.5) * 0.3));
        const paletteIdx =
          layer === 0
            ? Math.max(0, Math.min(4, Math.floor(light * 4 + rand() * 1.2)))
            : Math.max(1, Math.min(LEAF_PALETTE.length - 1, 2 + Math.floor(light * 6.1 + rand() * 0.7)));
        drawLeaf(
          ctx,
          px,
          pyClamped,
          size * (0.022 + rand() * 0.015) * (layer === 0 ? 1.12 : 1),
          size * (0.011 + rand() * 0.008),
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
  const cardCount = Math.max(3, Math.min(8, Math.round(options.leafCardCount)));
  const cardSize = Math.max(0.5, Math.min(1.6, options.leafCardSize));
  const parts: TreePart[] = [];

  // Tapered trunk (base at y = 0, reaches canopy underside at ~2.9m).
  parts.push(
    makeBarkTubePart(
      0.105,
      0.225,
      2.95,
      7,
      false,
      TREE_ATLAS_REGIONS.bark,
      0,
      0,
      0,
      0,
      0,
      0.7,
      1.0,
    ),
  );

  // Three supporting limbs angled up into the leaf cards.
  const limbSpecs: Array<{ yaw: number; tilt: number; length: number; baseY: number }> = [
    { yaw: 0.35, tilt: 0.62, length: 1.75, baseY: 1.85 },
    { yaw: 2.45, tilt: -0.58, length: 1.55, baseY: 1.95 },
    { yaw: 4.25, tilt: 0.7, length: 1.45, baseY: 1.75 },
  ];
  for (const limb of limbSpecs) {
    parts.push(
      makeBarkTubePart(
        0.032,
        0.085,
        limb.length,
        5,
        true,
        TREE_ATLAS_REGIONS.bark,
        0,
        limb.baseY,
        0,
        limb.yaw,
        limb.tilt,
        0.72,
        0.92,
      ),
    );
  }

  // Radial leaf cards (planes distributed across 180° because material is DoubleSide).
  for (let i = 0; i < cardCount; i++) {
    const yaw = (i / cardCount) * Math.PI + 0.18;
    const polarity = i % 2 === 0 ? 1 : -1;
    const tiltX = polarity * (0.1 + 0.1 * ((i * 5) % 3));
    const tiltZ = (((i * 7) % 3) - 1) * 0.07;
    const centerY = 4.12 + (((i * 3) % 5) - 2) * 0.07;
    const cardW = 4.05 * cardSize * (0.94 + ((i * 5) % 4) * 0.03);
    const cardH = 3.3 * cardSize;
    const offsetX = Math.sin(yaw + 0.7) * 0.2 * cardSize;
    const offsetZ = Math.cos(yaw + 0.7) * 0.2 * cardSize;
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
        0.72,
        1.0,
      ),
    );
  }

  // Tilted top cap card gives canopy volume from elevated / drone views.
  parts.push(
    makeLeafCardPart(
      3.05 * cardSize,
      2.75 * cardSize,
      4.45 * cardSize,
      0.55,
      -0.92,
      0.12,
      0,
      -0.08 * cardSize,
      TREE_ATLAS_REGIONS.leafA,
      0.78,
      1.0,
    ),
  );

  // Distant impostor: three crossed full-tree silhouette planes (6 tris total).
  for (let i = 0; i < 3; i++) {
    parts.push(
      makeImpostorPlanePart(
        4.85,
        5.75,
        2.875,
        (i / 3) * Math.PI,
        TREE_ATLAS_REGIONS.impostor,
      ),
    );
  }

  return mergeTreeParts(parts);
}
