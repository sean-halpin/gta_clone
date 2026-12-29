import * as THREE from 'three';
import { CITY_CONFIG } from '../config/cityConfig';
import { type CityConfig, getCellSize } from './config';
import {
  createBoxPart,
  createCylinderPart,
  mergeBufferGeometries,
} from './manhattan/geometryUtils';
import { createSeededRandom } from './manhattan/types';

export const STREET_ELEVATION = {
  roadY: 0.0,
  markingsY: 0.01,
  sidewalkHeight: 0.15,
  sidewalkWidth: 2.5,
  cornerChamfer: 1.5,
  lampCurbInset: 0.45,
} as const;

const PARKED_CAR_COLORS = [
  0xe8b923, // NYC yellow cab
  0xe8b923, // Extra cab frequency
  0x243447, // Deep navy sedan
  0x363a40, // Charcoal sedan
  0x9ba3ab, // Silver sedan
  0x5c1f24, // Burgundy sedan
  0x2d3f35, // Dark green sedan
];

function configureTexture(tex: THREE.Texture, repeat: boolean, isColor: boolean): THREE.Texture {
  tex.wrapS = repeat ? THREE.RepeatWrapping : THREE.ClampToEdgeWrapping;
  tex.wrapT = repeat ? THREE.RepeatWrapping : THREE.ClampToEdgeWrapping;
  tex.generateMipmaps = true;
  tex.minFilter = THREE.LinearMipmapLinearFilter;
  tex.magFilter = THREE.LinearFilter;
  if (isColor) {
    tex.colorSpace = THREE.SRGBColorSpace;
  }
  tex.needsUpdate = true;
  return tex;
}

function makeFallbackTexture(
  size: number,
  fill: [number, number, number, number],
  isColor: boolean,
): THREE.DataTexture {
  const data = new Uint8Array(size * size * 4);
  for (let i = 0; i < size * size; i++) {
    const idx = i * 4;
    data[idx] = fill[0];
    data[idx + 1] = fill[1];
    data[idx + 2] = fill[2];
    data[idx + 3] = fill[3];
  }
  const tex = new THREE.DataTexture(data, size, size, THREE.RGBAFormat);
  return configureTexture(tex, true, isColor) as THREE.DataTexture;
}

/**
 * Refined subtle dark charcoal asphalt (#1f2226 to #292d32) with low-contrast aggregate grain
 * and faint longitudinal tire-wear tracks along driving lanes.
 */
function createAsphaltMaps(): {
  map: THREE.Texture;
  bumpMap: THREE.Texture;
  roughnessMap: THREE.Texture;
} {
  if (typeof document === 'undefined') {
    return {
      map: makeFallbackTexture(32, [35, 38, 42, 255], true),
      bumpMap: makeFallbackTexture(32, [128, 128, 128, 255], false),
      roughnessMap: makeFallbackTexture(32, [224, 224, 224, 255], false),
    };
  }

  const size = 256;
  const rand = createSeededRandom(701);
  const makeCanvas = (isColor: boolean, builder: (data: Uint8ClampedArray) => void) => {
    const canvas = document.createElement('canvas');
    canvas.width = size;
    canvas.height = size;
    const ctx = canvas.getContext('2d');
    if (ctx) {
      const img = ctx.createImageData(size, size);
      builder(img.data);
      ctx.putImageData(img, 0, 0);
    }
    return configureTexture(new THREE.CanvasTexture(canvas), true, isColor);
  };

  const map = makeCanvas(true, (data) => {
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        const u = x / size;
        // Subtle darker longitudinal tire-wear tracks along lane centers.
        const trackA = Math.exp(-Math.pow((u - 0.25) / 0.08, 2));
        const trackB = Math.exp(-Math.pow((u - 0.75) / 0.08, 2));
        const wear = (trackA + trackB) * 5.0;

        // Low-contrast charcoal aggregate (#1f2226 = 31,34,38 to #292d32 = 41,45,50).
        const speck = (rand() - 0.5) * 9.0;
        const base = Math.max(26, Math.min(46, Math.round(37 + speck - wear)));
        const idx = (y * size + x) * 4;
        data[idx] = base;
        data[idx + 1] = base + 3;
        data[idx + 2] = base + 7;
        data[idx + 3] = 255;
      }
    }
  });
  map.repeat.set(4, 4);

  const bumpMap = makeCanvas(false, (data) => {
    for (let i = 0; i < size * size; i++) {
      const v = Math.max(96, Math.min(168, Math.round(128 + (rand() - 0.5) * 44)));
      const idx = i * 4;
      data[idx] = v;
      data[idx + 1] = v;
      data[idx + 2] = v;
      data[idx + 3] = 255;
    }
  });
  bumpMap.repeat.set(4, 4);

  const roughnessMap = makeCanvas(false, (data) => {
    for (let y = 0; y < size; y++) {
      for (let x = 0; x < size; x++) {
        const u = x / size;
        // Slightly smoother polished sheen in tire-wear tracks.
        const wear =
          Math.exp(-Math.pow((u - 0.25) / 0.08, 2)) +
          Math.exp(-Math.pow((u - 0.75) / 0.08, 2));
        const v = Math.max(195, Math.min(242, Math.round(224 + (rand() - 0.5) * 16 - wear * 16)));
        const idx = (y * size + x) * 4;
        data[idx] = v;
        data[idx + 1] = v;
        data[idx + 2] = v;
        data[idx + 3] = 255;
      }
    }
  });
  roughnessMap.repeat.set(4, 4);

  return { map, bumpMap, roughnessMap };
}

/** Shared radial-gradient soft warm light pool texture (0xffd591 -> transparent). */
function createLightPoolTexture(): THREE.Texture {
  if (typeof document === 'undefined') {
    return makeFallbackTexture(32, [255, 213, 145, 90], true);
  }

  const size = 128;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');
  if (ctx) {
    const grad = ctx.createRadialGradient(
      size / 2,
      size / 2,
      0,
      size / 2,
      size / 2,
      size / 2,
    );
    grad.addColorStop(0.0, 'rgba(255, 213, 145, 0.48)');
    grad.addColorStop(0.38, 'rgba(255, 213, 145, 0.20)');
    grad.addColorStop(0.75, 'rgba(255, 200, 120, 0.05)');
    grad.addColorStop(1.0, 'rgba(0, 0, 0, 0.0)');
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, size, size);
  }

  return configureTexture(new THREE.CanvasTexture(canvas), false, true);
}

/** Procedural weathered urban grey concrete sidewalk texture (#7d8187) with 2.0m x 2.0m expansion joints. */
function createSidewalkTexture(): THREE.Texture {
  if (typeof document === 'undefined') {
    return makeFallbackTexture(32, [125, 129, 135, 255], true);
  }

  const size = 256;
  const rand = createSeededRandom(702);
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');
  if (ctx) {
    const img = ctx.createImageData(size, size);
    const data = img.data;
    for (let y = 0; y < size; y++) {
      const isRowJoint = y < 3 || y > size - 3;
      for (let x = 0; x < size; x++) {
        const isColJoint = x < 3 || x > size - 3;
        const grain = (rand() - 0.5) * 18;
        const base = isRowJoint || isColJoint ? 76 : 125 + grain;
        const idx = (y * size + x) * 4;
        data[idx] = Math.round(Math.max(40, Math.min(200, base)));
        data[idx + 1] = Math.round(Math.max(40, Math.min(200, base + 4)));
        data[idx + 2] = Math.round(Math.max(40, Math.min(200, base + 10)));
        data[idx + 3] = 255;
      }
    }
    ctx.putImageData(img, 0, 0);
  }

  const tex = configureTexture(new THREE.CanvasTexture(canvas), true, true);
  tex.repeat.set(0.5, 0.5);
  return tex;
}

/** Procedural NYC green street name blade CanvasTexture (256x64, crisp white border & text). */
function createStreetSignTexture(label: string): THREE.Texture {
  if (typeof document === 'undefined') {
    return makeFallbackTexture(32, [20, 82, 48, 255], true);
  }

  const w = 256;
  const h = 64;
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d');
  if (ctx) {
    ctx.fillStyle = '#145230';
    ctx.fillRect(0, 0, w, h);

    ctx.strokeStyle = '#f1f5f9';
    ctx.lineWidth = 4;
    ctx.strokeRect(4, 4, w - 8, h - 8);

    ctx.fillStyle = '#f8fafc';
    ctx.font = 'bold 34px "Arial Narrow", "Helvetica Neue", Arial, sans-serif';
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';
    ctx.fillText(label, w / 2, h / 2 + 2);
  }

  return configureTexture(new THREE.CanvasTexture(canvas), false, true);
}

/** Procedural cast-iron tree-pit grate with dark soil and concentric radial rings/spokes. */
function createTreeGrateTexture(): THREE.Texture {
  if (typeof document === 'undefined') {
    return makeFallbackTexture(32, [44, 36, 29, 255], true);
  }

  const size = 128;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');
  if (ctx) {
    // Dark organic soil base
    ctx.fillStyle = '#2b221a';
    ctx.fillRect(0, 0, size, size);

    // Cast-iron frame border
    ctx.strokeStyle = '#3b4046';
    ctx.lineWidth = 10;
    ctx.strokeRect(5, 5, size - 10, size - 10);

    // Concentric radial grate rings
    const c = size / 2;
    ctx.strokeStyle = '#434950';
    ctx.lineWidth = 4;
    for (const r of [24, 38, 52]) {
      ctx.beginPath();
      ctx.arc(c, c, r, 0, Math.PI * 2);
      ctx.stroke();
    }

    // Radial spokes
    ctx.lineWidth = 3;
    for (let i = 0; i < 8; i++) {
      const a = (i / 8) * Math.PI * 2;
      ctx.beginPath();
      ctx.moveTo(c + Math.cos(a) * 14, c + Math.sin(a) * 14);
      ctx.lineTo(c + Math.cos(a) * 58, c + Math.sin(a) * 58);
      ctx.stroke();
    }
  }

  return configureTexture(new THREE.CanvasTexture(canvas), false, true);
}

/**
 * Shared transparent CanvasTexture overlay for road markings on a single cell tile:
 * - Zebra crosswalks (0.5m wide x 3.0m long, 0.5m gap) & stop bars (0.6m wide, 1.5m before crosswalk)
 * - Double yellow centerlines (0.12m wide each) terminating STRICTLY at the stop bars
 * - Dashed white lane dividers (3.0m dash, 6.0m gap) terminating STRICTLY at the stop bars
 */
function createRoadMarkingsTexture(cellSize: number, sidewalkExtent: number): THREE.Texture {
  if (typeof document === 'undefined') {
    return makeFallbackTexture(32, [0, 0, 0, 0], true);
  }

  const size = 512;
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    return makeFallbackTexture(32, [0, 0, 0, 0], true);
  }

  ctx.clearRect(0, 0, size, size);
  const px = (meters: number) => (meters / cellSize) * size;
  const roadHalf = (cellSize - sidewalkExtent) / 2;
  const halfCell = cellSize / 2;

  const yellow = '#e2b52e';
  const white = '#ebeef2';

  const crossBandLen = 3.0;
  const stripeW = 0.5;
  const stripeStep = 1.0;
  const cornerClear = sidewalkExtent / 2 - 0.2;
  // Exact inner edge of the stop bar so lane lines NEVER enter crosswalks or intersections.
  const stopLimit = cornerClear - crossBandLen - 1.5 - 0.3;

  // 1. Double yellow centerlines stopping cleanly at stop bars.
  ctx.fillStyle = yellow;
  const lineW = px(0.12);
  const gap = px(0.18);
  const lineEdge = halfCell;

  for (const sign of [-1, 1] as const) {
    // Horizontal streets (top & bottom edges)
    const cy = px(halfCell + sign * (lineEdge - 0.14));
    const x1 = px(halfCell - stopLimit);
    const x2 = px(halfCell + stopLimit);
    ctx.fillRect(x1, cy - gap / 2 - lineW / 2, x2 - x1, lineW);
    ctx.fillRect(x1, cy + gap / 2 - lineW / 2, x2 - x1, lineW);

    // Vertical streets (left & right edges)
    const cx = px(halfCell + sign * (lineEdge - 0.14));
    const y1 = px(halfCell - stopLimit);
    const y2 = px(halfCell + stopLimit);
    ctx.fillRect(cx - gap / 2 - lineW / 2, y1, lineW, y2 - y1);
    ctx.fillRect(cx + gap / 2 - lineW / 2, y1, lineW, y2 - y1);
  }

  // 2. Dashed white lane dividers stopping cleanly BEFORE the stop bar.
  ctx.fillStyle = white;
  const laneOffset = roadHalf * 0.52;
  for (const sign of [-1, 1] as const) {
    const start = -stopLimit + 0.6;
    const end = stopLimit - 0.6;
    for (let m = start; m < end; m += 9.0) {
      const dashLen = Math.min(3.0, end - m);
      if (dashLen <= 0.4) continue;
      ctx.fillRect(
        px(halfCell + m),
        px(halfCell + sign * (halfCell - laneOffset)),
        px(dashLen),
        px(0.11),
      );
      ctx.fillRect(
        px(halfCell + sign * (halfCell - laneOffset)),
        px(halfCell + m),
        px(0.11),
        px(dashLen),
      );
    }
  }

  // 3. Zebra crosswalks & white stop bars at every intersection approach.
  for (const side of [-1, 1] as const) {
    for (const end of [-1, 1] as const) {
      const crossX = halfCell + end * (cornerClear - crossBandLen / 2);
      const roadCenterY = halfCell + side * (halfCell - roadHalf / 2);
      for (let off = -roadHalf / 2 + 0.5; off < roadHalf / 2 - 0.3; off += stripeStep) {
        ctx.fillRect(px(crossX - crossBandLen / 2), px(roadCenterY + off), px(crossBandLen), px(stripeW));
      }
      const stopX = crossX - end * (crossBandLen / 2 + 1.5);
      ctx.fillRect(px(stopX - 0.3), px(roadCenterY - roadHalf / 2 + 0.25), px(0.6), px(roadHalf - 0.5));

      const crossY = halfCell + end * (cornerClear - crossBandLen / 2);
      const roadCenterX = halfCell + side * (halfCell - roadHalf / 2);
      for (let off = -roadHalf / 2 + 0.5; off < roadHalf / 2 - 0.3; off += stripeStep) {
        ctx.fillRect(px(roadCenterX + off), px(crossY - crossBandLen / 2), px(stripeW), px(crossBandLen));
      }
      const stopY = crossY - end * (crossBandLen / 2 + 1.5);
      ctx.fillRect(px(roadCenterX - roadHalf / 2 + 0.25), px(stopY - 0.3), px(roadHalf - 0.5), px(0.6));
    }
  }

  return configureTexture(new THREE.CanvasTexture(canvas), false, true);
}

/** Creates a chamfered square sidewalk slab centered at (0,0,0), extruded from y=0 to y=0.15m. */
function createChamferedSidewalkGeometry(extent: number, height: number, chamfer: number): THREE.ExtrudeGeometry {
  const half = extent / 2;
  const c = Math.min(chamfer, half * 0.25);

  const shape = new THREE.Shape();
  shape.moveTo(-half + c, -half);
  shape.lineTo(half - c, -half);
  shape.lineTo(half, -half + c);
  shape.lineTo(half, half - c);
  shape.lineTo(half - c, half);
  shape.lineTo(-half + c, half);
  shape.lineTo(-half, half - c);
  shape.lineTo(-half, -half + c);
  shape.closePath();

  const geom = new THREE.ExtrudeGeometry(shape, {
    depth: height - 0.02,
    bevelEnabled: true,
    bevelThickness: 0.02,
    bevelSize: 0.04,
    bevelSegments: 1,
  });
  geom.rotateX(-Math.PI / 2);

  // Darken vertical granite curb faces (#5a5e63) relative to weathered top (#7d8187).
  const pos = geom.getAttribute('position');
  const norm = geom.getAttribute('normal');
  if (pos && norm) {
    const colors = new Float32Array(pos.count * 3);
    for (let i = 0; i < pos.count; i++) {
      const isTop = norm.getY(i) > 0.5;
      const shade = isTop ? 1.0 : 0.72;
      const idx = i * 3;
      colors[idx] = shade;
      colors[idx + 1] = shade;
      colors[idx + 2] = shade;
    }
    geom.setAttribute('color', new THREE.BufferAttribute(colors, 3));
  }

  geom.computeBoundingSphere();
  return geom;
}

/**
 * Multi-cluster organic street tree canopy built from 5 overlapping soft-shaded spheres
 * with baked vertex color shading (sunlit green #4e733d top -> shaded #263b1e underside).
 */
function createOrganicCanopyGeometry(): THREE.BufferGeometry {
  const clusters: Array<[number, number, number, number]> = [
    [0, 3.85, 0, 1.32],
    [0.72, 3.55, 0.45, 0.92],
    [-0.68, 3.48, 0.35, 0.88],
    [0.25, 3.42, -0.74, 0.95],
    [-0.38, 4.18, -0.32, 0.82],
  ];

  const parts = clusters.map(([x, y, z, r]) => {
    const g = new THREE.SphereGeometry(r, 8, 6);
    g.translate(x, y, z);
    return g;
  });

  const merged = mergeBufferGeometries(parts);
  const pos = merged.getAttribute('position');
  const norm = merged.getAttribute('normal');
  const colors = new Float32Array(pos.count * 3);

  const topColor = new THREE.Color(0x4e733d);
  const bottomColor = new THREE.Color(0x263b1e);
  const tmp = new THREE.Color();

  for (let i = 0; i < pos.count; i++) {
    const hT = Math.max(0, Math.min(1, (pos.getY(i) - 2.6) / 2.4));
    const nT = norm ? Math.max(0, Math.min(1, norm.getY(i) * 0.5 + 0.5)) : hT;
    const blend = hT * 0.65 + nT * 0.35;
    tmp.copy(bottomColor).lerp(topColor, blend);
    const idx = i * 3;
    colors[idx] = tmp.r;
    colors[idx + 1] = tmp.g;
    colors[idx + 2] = tmp.b;
  }

  merged.setAttribute('color', new THREE.BufferAttribute(colors, 3));
  merged.computeBoundingSphere();
  return merged;
}

/**
 * Detailed low-poly sedan / yellow cab body (4.6m long x 1.85m wide x 1.45m tall).
 * Includes tapered hood, rear trunk deck, front/rear bumpers, and sculpted cabin roof.
 */
function createParkedCarGeometry(): THREE.BufferGeometry {
  const parts: THREE.BufferGeometry[] = [
    // Main lower chassis between wheels (y: 0.28 -> 0.80)
    createBoxPart(1.85, 0.52, 4.3, 0, 0.54, 0),
    // Front & rear bumpers (slight proud relief)
    createBoxPart(1.88, 0.22, 0.28, 0, 0.38, 2.18),
    createBoxPart(1.88, 0.22, 0.28, 0, 0.38, -2.18),
    // Rear trunk deck
    createBoxPart(1.76, 0.22, 0.95, 0, 0.84, -1.62),
    // Cabin roof panel (sits at top y = 1.45m)
    createBoxPart(1.52, 0.14, 1.85, 0, 1.38, -0.18),
    // Corner roof pillars framing windows
    createBoxPart(0.1, 0.54, 0.12, -0.71, 1.12, -1.02),
    createBoxPart(0.1, 0.54, 0.12, 0.71, 1.12, -1.02),
  ];

  // Gently tapered front hood
  const hood = new THREE.BoxGeometry(1.74, 0.18, 1.25);
  hood.rotateX(0.08);
  hood.translate(0, 0.82, 1.48);
  parts.push(hood);

  return mergeBufferGeometries(parts);
}

/** Dark reflective sloped front/rear windshields and recessed side cabin glass. */
function createParkedCarGlassGeometry(): THREE.BufferGeometry {
  const frontGlass = new THREE.BoxGeometry(1.48, 0.58, 0.08);
  frontGlass.rotateX(-0.56);
  frontGlass.translate(0, 1.12, 0.92);

  const rearGlass = new THREE.BoxGeometry(1.46, 0.54, 0.08);
  rearGlass.rotateX(0.58);
  rearGlass.translate(0, 1.12, -1.18);

  const sideGlass = createBoxPart(1.5, 0.46, 1.8, 0, 1.11, -0.16);
  return mergeBufferGeometries([frontGlass, rearGlass, sideGlass]);
}

/** Four grounded rubber tires (0.65m diameter -> radius 0.325m, bottom flush at y = 0.0m). */
function createParkedCarWheelsGeometry(): THREE.BufferGeometry {
  const r = 0.325;
  const wheel = (x: number, z: number) => {
    const g = new THREE.CylinderGeometry(r, r, 0.24, 10);
    g.rotateZ(Math.PI / 2);
    g.translate(x, r, z);
    return g;
  };
  return mergeBufferGeometries([
    wheel(-0.88, 1.38),
    wheel(0.88, 1.38),
    wheel(-0.88, -1.38),
    wheel(0.88, -1.38),
  ]);
}

function createCarHeadlightsGeometry(): THREE.BufferGeometry {
  return mergeBufferGeometries([
    createBoxPart(0.32, 0.14, 0.08, -0.62, 0.62, 2.18),
    createBoxPart(0.32, 0.14, 0.08, 0.62, 0.62, 2.18),
  ]);
}

function createCarTaillightsGeometry(): THREE.BufferGeometry {
  return mergeBufferGeometries([
    createBoxPart(0.36, 0.13, 0.08, -0.62, 0.64, -2.18),
    createBoxPart(0.36, 0.13, 0.08, 0.62, 0.64, -2.18),
  ]);
}

function createTaxiRoofSignGeometry(): THREE.BufferGeometry {
  return createBoxPart(0.56, 0.16, 0.24, 0, 1.53, -0.05);
}

/**
 * Shared streetscape geometry & material library reused across all streamed city cells.
 * All street furniture, light pools, clutter, and parked cars use InstancedMesh with
 * castShadow = false and ZERO runtime PointLights.
 */
export class StreetscapeLibrary {
  readonly sidewalkExtent: number;
  private roadGeometry: THREE.PlaneGeometry;
  private markingsGeometry: THREE.PlaneGeometry;
  private sidewalkGeometry: THREE.ExtrudeGeometry;

  private readonly roadMaterial: THREE.MeshStandardMaterial;
  private readonly markingsMaterial: THREE.MeshBasicMaterial;
  private readonly sidewalkMaterial: THREE.MeshStandardMaterial;

  // Streetlamp + additive ground light pool
  private readonly lampPostGeometry: THREE.BufferGeometry;
  private readonly lampLensGeometry: THREE.BufferGeometry;
  private readonly lightPoolGeometry: THREE.PlaneGeometry;
  private readonly lightPoolMaterial: THREE.MeshBasicMaterial;

  // Hydrants, traffic signals (exclusive lit state), street signs
  private readonly hydrantRedGeometry: THREE.BufferGeometry;
  private readonly hydrantCapGeometry: THREE.BufferGeometry;
  private readonly signalPoleGeometry: THREE.BufferGeometry;
  private readonly signalRedGeom: THREE.SphereGeometry;
  private readonly signalAmberGeom: THREE.SphereGeometry;
  private readonly signalGreenGeom: THREE.SphereGeometry;
  private readonly streetSignAveGeom: THREE.BufferGeometry;
  private readonly streetSignCrossGeom: THREE.BufferGeometry;
  private readonly streetSignAveMaterial: THREE.MeshStandardMaterial;
  private readonly streetSignCrossMaterial: THREE.MeshStandardMaterial;

  // Organic multi-cluster street trees
  private readonly treePitGeometry: THREE.BoxGeometry;
  private readonly treeTrunkGeometry: THREE.CylinderGeometry;
  private readonly treeCanopyGeometry: THREE.BufferGeometry;

  // Curb clutter & parked vehicles
  private readonly manholeGeometry: THREE.CylinderGeometry;
  private readonly stormGrateGeometry: THREE.BoxGeometry;
  private readonly trashBinGeometry: THREE.CylinderGeometry;
  private readonly carBodyGeometry: THREE.BufferGeometry;
  private readonly carGlassGeometry: THREE.BufferGeometry;
  private readonly carWheelsGeometry: THREE.BufferGeometry;
  private readonly carHeadlightGeometry: THREE.BufferGeometry;
  private readonly carTaillightGeometry: THREE.BufferGeometry;
  private readonly taxiSignGeometry: THREE.BufferGeometry;

  // Shared prop materials
  private readonly ironMaterial: THREE.MeshStandardMaterial;
  private readonly lampLensMaterial: THREE.MeshStandardMaterial;
  private readonly hydrantRedMaterial: THREE.MeshStandardMaterial;
  private readonly silverMaterial: THREE.MeshStandardMaterial;
  private readonly signalRedLitMat: THREE.MeshStandardMaterial;
  private readonly signalRedDimMat: THREE.MeshStandardMaterial;
  private readonly signalAmberDimMat: THREE.MeshStandardMaterial;
  private readonly signalGreenLitMat: THREE.MeshStandardMaterial;
  private readonly signalGreenDimMat: THREE.MeshStandardMaterial;
  private readonly treePitMaterial: THREE.MeshStandardMaterial;
  private readonly trunkMaterial: THREE.MeshStandardMaterial;
  private readonly foliageMaterial: THREE.MeshStandardMaterial;
  private readonly carBodyMaterial: THREE.MeshStandardMaterial;
  private readonly carGlassMaterial: THREE.MeshStandardMaterial;
  private readonly tireMaterial: THREE.MeshStandardMaterial;
  private readonly headlightMaterial: THREE.MeshStandardMaterial;
  private readonly taillightMaterial: THREE.MeshStandardMaterial;
  private readonly taxiSignMaterial: THREE.MeshStandardMaterial;

  private readonly textures: THREE.Texture[] = [];
  private readonly dummy = new THREE.Object3D();

  constructor(config: CityConfig) {
    const cellSize = getCellSize(config);
    this.sidewalkExtent = config.buildingSize + STREET_ELEVATION.sidewalkWidth * 2;

    const asphalt = createAsphaltMaps();
    const sidewalkTex = createSidewalkTexture();
    const markingsTex = createRoadMarkingsTexture(cellSize, this.sidewalkExtent);
    const lightPoolTex = createLightPoolTexture();
    const aveSignTex = createStreetSignTexture('5 AVE');
    const crossSignTex = createStreetSignTexture('W 42 ST');
    const treeGrateTex = createTreeGrateTexture();
    this.textures.push(
      asphalt.map,
      asphalt.bumpMap,
      asphalt.roughnessMap,
      sidewalkTex,
      markingsTex,
      lightPoolTex,
      aveSignTex,
      crossSignTex,
      treeGrateTex,
    );

    this.roadGeometry = new THREE.PlaneGeometry(cellSize, cellSize);
    this.roadGeometry.rotateX(-Math.PI / 2);

    this.markingsGeometry = new THREE.PlaneGeometry(cellSize, cellSize);
    this.markingsGeometry.rotateX(-Math.PI / 2);

    this.sidewalkGeometry = createChamferedSidewalkGeometry(
      this.sidewalkExtent,
      CITY_CONFIG.streetscape.sidewalkHeight,
      STREET_ELEVATION.cornerChamfer,
    );

    this.roadMaterial = new THREE.MeshStandardMaterial({
      map: asphalt.map,
      bumpMap: asphalt.bumpMap,
      bumpScale: 0.018,
      roughnessMap: asphalt.roughnessMap,
      roughness: 1.0,
      metalness: 0.05,
    });

    this.markingsMaterial = new THREE.MeshBasicMaterial({
      map: markingsTex,
      transparent: true,
      depthWrite: false,
      polygonOffset: true,
      polygonOffsetFactor: -1,
      polygonOffsetUnits: -1,
    });

    this.sidewalkMaterial = new THREE.MeshStandardMaterial({
      color: 0xffffff,
      map: sidewalkTex,
      vertexColors: true,
      roughness: 0.88,
      metalness: 0.04,
    });

    // Classic NYC cobra-head streetlamp (arm projects strictly along +Z over the roadway).
    this.lampPostGeometry = mergeBufferGeometries([
      createCylinderPart(0.13, 0.19, 0.65, 8, 0, 0.325, 0),
      createCylinderPart(0.055, 0.085, 4.95, 8, 0, 3.075, 0),
      createBoxPart(0.075, 0.075, 1.05, 0, 5.48, 0.5),
      // Sleek cast-aluminum cobra-head hood (0.25m wide x 0.14m high x 0.55m long)
      createBoxPart(0.25, 0.14, 0.55, 0, 5.46, 1.08),
    ]);
    // Smaller recessed warm-emissive diffuser lens on the underside of the cobra-head hood
    this.lampLensGeometry = createBoxPart(0.18, 0.03, 0.36, 0, 5.38, 1.12);

    // 4.5m x 4.5m additive ground light-pool decal quad
    this.lightPoolGeometry = new THREE.PlaneGeometry(4.5, 4.5);
    this.lightPoolGeometry.rotateX(-Math.PI / 2);
    this.lightPoolMaterial = new THREE.MeshBasicMaterial({
      map: lightPoolTex,
      transparent: true,
      depthWrite: false,
      blending: THREE.AdditiveBlending,
      polygonOffset: true,
      polygonOffsetFactor: -2,
      polygonOffsetUnits: -2,
    });

    // Fire hydrant (red body + silver cap/nozzles)
    this.hydrantRedGeometry = mergeBufferGeometries([
      createCylinderPart(0.15, 0.17, 0.72, 8, 0, 0.36, 0),
      createCylinderPart(0.18, 0.18, 0.12, 8, 0, 0.68, 0),
    ]);
    this.hydrantCapGeometry = mergeBufferGeometries([
      createCylinderPart(0.12, 0.15, 0.12, 8, 0, 0.8, 0),
      createBoxPart(0.42, 0.1, 0.1, 0, 0.5, 0),
    ]);

    // Traffic signal pole + overhanging arm + housing + street name blade sign (#1c5e3a)
    this.signalPoleGeometry = mergeBufferGeometries([
      createCylinderPart(0.08, 0.11, 5.6, 8, 0, 2.8, 0),
      createBoxPart(0.09, 0.09, 2.4, 0, 5.35, 1.15),
      createBoxPart(0.28, 0.86, 0.24, 0, 4.92, 2.15),
    ]);
    // Readable NYC street name blade signs (#145230 green + crisp white text).
    this.streetSignAveGeom = createBoxPart(0.95, 0.24, 0.04, 0, 4.16, 0.0);
    this.streetSignCrossGeom = createBoxPart(0.04, 0.24, 0.95, 0, 4.42, 0.0);
    this.signalRedGeom = new THREE.SphereGeometry(0.08, 6, 6);
    this.signalRedGeom.translate(0, 5.18, 2.28);
    this.signalAmberGeom = new THREE.SphereGeometry(0.08, 6, 6);
    this.signalAmberGeom.translate(0, 4.92, 2.28);
    this.signalGreenGeom = new THREE.SphereGeometry(0.08, 6, 6);
    this.signalGreenGeom.translate(0, 4.66, 2.28);

    // Organic multi-cluster street trees
    this.treePitGeometry = new THREE.BoxGeometry(1.2, 0.03, 1.2);
    this.treePitGeometry.translate(0, 0.015, 0);
    this.treeTrunkGeometry = new THREE.CylinderGeometry(0.14, 0.22, 2.6, 7);
    this.treeTrunkGeometry.translate(0, 1.3, 0);
    this.treeCanopyGeometry = createOrganicCanopyGeometry();

    // Manhole cover (0.75m diameter), storm grate, trash bin, parked sedan/taxi
    this.manholeGeometry = new THREE.CylinderGeometry(0.375, 0.375, 0.012, 12);
    this.stormGrateGeometry = new THREE.BoxGeometry(0.9, 0.014, 0.45);
    this.trashBinGeometry = new THREE.CylinderGeometry(0.26, 0.22, 0.86, 8);
    this.trashBinGeometry.translate(0, 0.43, 0);
    this.carBodyGeometry = createParkedCarGeometry();
    this.carGlassGeometry = createParkedCarGlassGeometry();
    this.carWheelsGeometry = createParkedCarWheelsGeometry();
    this.carHeadlightGeometry = createCarHeadlightsGeometry();
    this.carTaillightGeometry = createCarTaillightsGeometry();
    this.taxiSignGeometry = createTaxiRoofSignGeometry();

    // Shared prop materials
    this.ironMaterial = new THREE.MeshStandardMaterial({ color: 0x22272c, roughness: 0.45, metalness: 0.72 });
    this.lampLensMaterial = new THREE.MeshStandardMaterial({
      color: 0xffdfad,
      emissive: 0xffd591,
      emissiveIntensity: 2.2,
      roughness: 0.2,
      metalness: 0.0,
    });
    this.hydrantRedMaterial = new THREE.MeshStandardMaterial({ color: 0xb82924, roughness: 0.45, metalness: 0.35 });
    this.silverMaterial = new THREE.MeshStandardMaterial({ color: 0xc2c8cf, roughness: 0.35, metalness: 0.8 });
    this.streetSignAveMaterial = new THREE.MeshStandardMaterial({
      map: aveSignTex,
      roughness: 0.45,
      metalness: 0.15,
    });
    this.streetSignCrossMaterial = new THREE.MeshStandardMaterial({
      map: crossSignTex,
      roughness: 0.45,
      metalness: 0.15,
    });

    // Exclusive traffic signal lens materials (only ONE bulb brightly lit at 3.0 per head).
    this.signalRedLitMat = new THREE.MeshStandardMaterial({ color: 0xff3b30, emissive: 0xff2a1f, emissiveIntensity: 3.0 });
    this.signalRedDimMat = new THREE.MeshStandardMaterial({ color: 0x3b1a18, emissive: 0xff2a1f, emissiveIntensity: 0.05 });
    this.signalAmberDimMat = new THREE.MeshStandardMaterial({ color: 0x3b3114, emissive: 0xffaa00, emissiveIntensity: 0.05 });
    this.signalGreenLitMat = new THREE.MeshStandardMaterial({ color: 0x30d158, emissive: 0x28c74f, emissiveIntensity: 3.0 });
    this.signalGreenDimMat = new THREE.MeshStandardMaterial({ color: 0x14381d, emissive: 0x28c74f, emissiveIntensity: 0.05 });

    this.treePitMaterial = new THREE.MeshStandardMaterial({
      map: treeGrateTex,
      roughness: 0.88,
      metalness: 0.28,
    });
    this.trunkMaterial = new THREE.MeshStandardMaterial({ color: 0x5c4332, roughness: 0.92, metalness: 0.0 });
    this.foliageMaterial = new THREE.MeshStandardMaterial({
      color: 0xffffff,
      vertexColors: true,
      roughness: 0.88,
      metalness: 0.0,
    });
    this.carBodyMaterial = new THREE.MeshStandardMaterial({
      color: 0xffffff,
      roughness: 0.32,
      metalness: 0.48,
    });
    this.carGlassMaterial = new THREE.MeshStandardMaterial({
      color: 0x1a2633,
      roughness: 0.08,
      metalness: 0.85,
      envMapIntensity: 1.0,
    });
    this.tireMaterial = new THREE.MeshStandardMaterial({ color: 0x181a1d, roughness: 0.92, metalness: 0.05 });
    this.headlightMaterial = new THREE.MeshStandardMaterial({
      color: 0xfff5db,
      emissive: 0xfff0cc,
      emissiveIntensity: 1.8,
    });
    this.taillightMaterial = new THREE.MeshStandardMaterial({
      color: 0xff3b30,
      emissive: 0xff2222,
      emissiveIntensity: 2.0,
    });
    this.taxiSignMaterial = new THREE.MeshStandardMaterial({
      color: 0xf7b500,
      emissive: 0xf7b500,
      emissiveIntensity: 1.6,
    });
  }

  /** Builds roadbed, markings overlay, raised chamfered sidewalk, and instanced street props for one cell. */
  buildCellStreetscape(seed: number): THREE.Group {
    const group = new THREE.Group();
    group.name = 'streetscape';
    const rand = createSeededRandom(seed ^ 0x41c64e6d);

    // 1. Roadway asphalt at y = 0.0m
    const roadMesh = new THREE.Mesh(this.roadGeometry, this.roadMaterial);
    roadMesh.position.y = STREET_ELEVATION.roadY;
    roadMesh.castShadow = false;
    roadMesh.receiveShadow = true;
    group.add(roadMesh);

    // 2. Road markings overlay at y = 0.01m with polygonOffset
    if (CITY_CONFIG.streetscape.enabled) {
      const markingsMesh = new THREE.Mesh(this.markingsGeometry, this.markingsMaterial);
      markingsMesh.position.y = STREET_ELEVATION.markingsY;
      markingsMesh.castShadow = false;
      markingsMesh.receiveShadow = true;
      group.add(markingsMesh);
    }

    // 3. Raised chamfered concrete sidewalk slab (y = 0.0m -> sidewalkHeight)
    const sidewalkMesh = new THREE.Mesh(this.sidewalkGeometry, this.sidewalkMaterial);
    sidewalkMesh.castShadow = false;
    sidewalkMesh.receiveShadow = true;
    group.add(sidewalkMesh);

    const sy = CITY_CONFIG.streetscape.sidewalkHeight;
    const curb = this.sidewalkExtent / 2;
    const lampEdge = curb - STREET_ELEVATION.lampCurbInset; // 0.45m inward from curb edge

    const lampMats: THREE.Matrix4[] = [];
    const poolMats: THREE.Matrix4[] = [];
    const hydrantMats: THREE.Matrix4[] = [];
    const signalAveMats: THREE.Matrix4[] = []; // Green lit, Red/Amber dim
    const signalCrossMats: THREE.Matrix4[] = []; // Red lit, Amber/Green dim
    const streetSignMats: THREE.Matrix4[] = [];
    const treePitMats: THREE.Matrix4[] = [];
    const treeCanopyMats: THREE.Matrix4[] = [];
    const manholeMats: THREE.Matrix4[] = [];
    const grateMats: THREE.Matrix4[] = [];
    const trashMats: THREE.Matrix4[] = [];
    const carMats: THREE.Matrix4[] = [];
    const taxiMats: THREE.Matrix4[] = [];
    const carColors: THREE.Color[] = [];

    const makeMat = (x: number, y: number, z: number, rotY: number, scale = 1): THREE.Matrix4 => {
      this.dummy.position.set(x, y, z);
      this.dummy.rotation.set(0, rotY, 0);
      this.dummy.scale.setScalar(scale);
      this.dummy.updateMatrix();
      return this.dummy.matrix.clone();
    };

    // Streetlamps spaced dynamically by CITY_CONFIG.streetscape.streetlampSpacing,
    // 0.45m inward from curb, set back >= 2.0m from crosswalk ramps, arm pointing OVER roadway.
    const spacing = Math.max(10, CITY_CONFIG.streetscape.streetlampSpacing);
    const usableSpan = Math.max(4, this.sidewalkExtent - 11.0);
    const lampsPerSide = Math.max(1, Math.min(4, Math.floor(usableSpan / spacing) + 1));

    const lampPlacements: Array<[number, number, number]> = [];
    for (let i = 0; i < lampsPerSide; i++) {
      const t = lampsPerSide === 1 ? 0 : (i / (lampsPerSide - 1)) * 2 - 1;
      const offset = t * (usableSpan * 0.48);
      lampPlacements.push([offset, lampEdge, 0]); // +Z roadward
      lampPlacements.push([offset, -lampEdge, Math.PI]); // -Z roadward
      lampPlacements.push([lampEdge, offset, Math.PI / 2]); // +X roadward
      lampPlacements.push([-lampEdge, offset, -Math.PI / 2]); // -X roadward
    }

    if (CITY_CONFIG.streetscape.enabled) {
      for (const [lx, lz, rotY] of lampPlacements) {
        lampMats.push(makeMat(lx, sy, lz, rotY));
        if (CITY_CONFIG.streetscape.lightPoolsEnabled) {
          poolMats.push(makeMat(lx + Math.sin(rotY) * 1.12, 0.015, lz + Math.cos(rotY) * 1.12, 0));
        }
      }
    }

    if (!CITY_CONFIG.streetscape.enabled) {
      return group;
    }

    // Corner traffic signals oriented to face oncoming traffic lanes:
    // Avenue pole faces oncoming traffic (+Z / -Z) with GREEN lit; Cross-street faces (+X / -X) with RED lit.
    signalAveMats.push(makeMat(lampEdge - 0.8, sy, lampEdge - 0.8, 0));
    streetSignMats.push(makeMat(lampEdge - 0.8, sy, lampEdge - 0.8, 0));

    signalCrossMats.push(makeMat(-lampEdge + 0.8, sy, -lampEdge + 0.8, -Math.PI / 2));
    streetSignMats.push(makeMat(-lampEdge + 0.8, sy, -lampEdge + 0.8, -Math.PI / 2));

    // Fire hydrants & trash bins near block corners
    hydrantMats.push(makeMat(-lampEdge + 2.4, sy, lampEdge, 0));
    trashMats.push(makeMat(lampEdge - 2.3, sy, lampEdge - 0.15, 0));
    if (rand() < 0.7) {
      hydrantMats.push(makeMat(lampEdge - 2.4, sy, -lampEdge, Math.PI));
    }
    if (rand() < 0.65) {
      trashMats.push(makeMat(-lampEdge + 2.3, sy, -lampEdge + 0.15, 0));
    }

    // Manhole covers along lane centers & storm grates near curb corners
    manholeMats.push(makeMat(0, 0.012, curb + 2.3, 0));
    manholeMats.push(makeMat(-curb - 2.3, 0.012, 0, 0));
    grateMats.push(makeMat(curb - 4.0, 0.012, curb + 0.3, 0));
    grateMats.push(makeMat(-curb + 4.0, 0.012, -curb - 0.3, 0));

    // Multi-cluster street trees in 1.2m x 1.2m sidewalk pits.
    // Enforce >= 4.0m clearance from entrance canopies/signs (centered at x=0 on +Z/-Z faces).
    const treeCandidates: Array<[number, number]> = [
      [7.5, curb - 1.05],
      [-7.5, -curb + 1.05],
      [curb - 1.05, 6.2],
      [-curb + 1.05, -6.2],
    ];
    if (CITY_CONFIG.streetscape.treesEnabled) {
      for (const [tx, tz] of treeCandidates) {
        if (rand() < 0.65) {
          const s = 0.85 + rand() * 0.32;
          treePitMats.push(makeMat(tx, sy, tz, 0, 1));
          treeCanopyMats.push(makeMat(tx, sy, tz, rand() * Math.PI * 2, s));
        }
      }
    }

    // Parked sedans / yellow cabs parallel along straight curb segments (0.3m clear of curb).
    // Reliable 2–4 vehicles per block face while skipping crosswalks and hydrants.
    const carHalfW = 1.85 / 2;
    const carLaneOffset = curb + 0.3 + carHalfW;
    const carCandidates: Array<[number, number, number]> = [
      [2.8, carLaneOffset, Math.PI / 2],
      [-2.8, carLaneOffset, Math.PI / 2],
      [2.8, -carLaneOffset, -Math.PI / 2],
      [-2.8, -carLaneOffset, -Math.PI / 2],
      [carLaneOffset, -2.0, 0],
      [-carLaneOffset, 2.2, Math.PI],
    ];
    if (CITY_CONFIG.streetscape.parkedCarsEnabled) {
      for (const [cx, cz, rotY] of carCandidates) {
        if (rand() < 0.72) {
          const mat = makeMat(cx, 0.0, cz, rotY, 1);
          carMats.push(mat);
          const hex = PARKED_CAR_COLORS[Math.floor(rand() * PARKED_CAR_COLORS.length)];
          carColors.push(new THREE.Color(hex));
          if (hex === 0xe8b923) {
            taxiMats.push(mat);
          }
        }
      }
    }

    const addInst = (
      name: string,
      geom: THREE.BufferGeometry,
      mat: THREE.Material,
      mats: THREE.Matrix4[],
      colors?: THREE.Color[],
    ) => {
      if (mats.length === 0) return;
      const mesh = new THREE.InstancedMesh(geom, mat, mats.length);
      mesh.name = name;
      mesh.castShadow = false; // Zero shadow casting to preserve 120 FPS
      mesh.receiveShadow = true;
      for (let i = 0; i < mats.length; i++) {
        mesh.setMatrixAt(i, mats[i]);
        if (colors) {
          mesh.setColorAt(i, colors[i]);
        }
      }
      mesh.instanceMatrix.needsUpdate = true;
      if (mesh.instanceColor) mesh.instanceColor.needsUpdate = true;
      mesh.computeBoundingSphere();
      mesh.frustumCulled = true;
      group.add(mesh);
    };

    addInst('prop-lamp-post', this.lampPostGeometry, this.ironMaterial, lampMats);
    addInst('prop-lamp-lens', this.lampLensGeometry, this.lampLensMaterial, lampMats);
    addInst('prop-lamp-pool', this.lightPoolGeometry, this.lightPoolMaterial, poolMats);

    addInst('prop-hydrant-red', this.hydrantRedGeometry, this.hydrantRedMaterial, hydrantMats);
    addInst('prop-hydrant-cap', this.hydrantCapGeometry, this.silverMaterial, hydrantMats);

    // Avenue traffic signal (ONLY green lit)
    addInst('prop-signal-pole-ave', this.signalPoleGeometry, this.ironMaterial, signalAveMats);
    addInst('prop-signal-red-ave', this.signalRedGeom, this.signalRedDimMat, signalAveMats);
    addInst('prop-signal-amber-ave', this.signalAmberGeom, this.signalAmberDimMat, signalAveMats);
    addInst('prop-signal-green-ave', this.signalGreenGeom, this.signalGreenLitMat, signalAveMats);

    // Cross-street traffic signal (ONLY red lit)
    addInst('prop-signal-pole-cross', this.signalPoleGeometry, this.ironMaterial, signalCrossMats);
    addInst('prop-signal-red-cross', this.signalRedGeom, this.signalRedLitMat, signalCrossMats);
    addInst('prop-signal-amber-cross', this.signalAmberGeom, this.signalAmberDimMat, signalCrossMats);
    addInst('prop-signal-green-cross', this.signalGreenGeom, this.signalGreenDimMat, signalCrossMats);

    addInst('prop-street-sign-ave', this.streetSignAveGeom, this.streetSignAveMaterial, streetSignMats);
    addInst('prop-street-sign-cross', this.streetSignCrossGeom, this.streetSignCrossMaterial, streetSignMats);
    addInst('prop-tree-pit', this.treePitGeometry, this.treePitMaterial, treePitMats);
    addInst('prop-tree-trunk', this.treeTrunkGeometry, this.trunkMaterial, treeCanopyMats);
    addInst('prop-tree-canopy', this.treeCanopyGeometry, this.foliageMaterial, treeCanopyMats);

    addInst('prop-manhole', this.manholeGeometry, this.ironMaterial, manholeMats);
    addInst('prop-storm-grate', this.stormGrateGeometry, this.ironMaterial, grateMats);
    addInst('prop-trash-bin', this.trashBinGeometry, this.ironMaterial, trashMats);

    addInst('prop-parked-car-body', this.carBodyGeometry, this.carBodyMaterial, carMats, carColors);
    addInst('prop-parked-car-glass', this.carGlassGeometry, this.carGlassMaterial, carMats);
    addInst('prop-parked-car-wheels', this.carWheelsGeometry, this.tireMaterial, carMats);
    addInst('prop-parked-car-headlights', this.carHeadlightGeometry, this.headlightMaterial, carMats);
    addInst('prop-parked-car-taillights', this.carTaillightGeometry, this.taillightMaterial, carMats);
    addInst('prop-parked-taxi-sign', this.taxiSignGeometry, this.taxiSignMaterial, taxiMats);

    return group;
  }

  rebuildSidewalkGeometry(): void {
    this.sidewalkGeometry.dispose();
    this.sidewalkGeometry = createChamferedSidewalkGeometry(
      this.sidewalkExtent,
      CITY_CONFIG.streetscape.sidewalkHeight,
      STREET_ELEVATION.cornerChamfer,
    );
  }

  applyLiveConfig(): void {
    this.lightPoolMaterial.opacity = CITY_CONFIG.streetscape.lightPoolIntensity;
    this.lightPoolMaterial.visible =
      CITY_CONFIG.streetscape.enabled && CITY_CONFIG.streetscape.lightPoolsEnabled;
  }

  dispose(): void {
    this.roadGeometry.dispose();
    this.markingsGeometry.dispose();
    this.sidewalkGeometry.dispose();
    this.roadMaterial.dispose();
    this.markingsMaterial.dispose();
    this.sidewalkMaterial.dispose();

    this.lampPostGeometry.dispose();
    this.lampLensGeometry.dispose();
    this.lightPoolGeometry.dispose();
    this.lightPoolMaterial.dispose();
    this.hydrantRedGeometry.dispose();
    this.hydrantCapGeometry.dispose();
    this.signalPoleGeometry.dispose();
    this.signalRedGeom.dispose();
    this.signalAmberGeom.dispose();
    this.signalGreenGeom.dispose();
    this.streetSignAveGeom.dispose();
    this.streetSignCrossGeom.dispose();
    this.treePitGeometry.dispose();
    this.treeTrunkGeometry.dispose();
    this.treeCanopyGeometry.dispose();
    this.manholeGeometry.dispose();
    this.stormGrateGeometry.dispose();
    this.trashBinGeometry.dispose();
    this.carBodyGeometry.dispose();
    this.carGlassGeometry.dispose();
    this.carWheelsGeometry.dispose();
    this.carHeadlightGeometry.dispose();
    this.carTaillightGeometry.dispose();
    this.taxiSignGeometry.dispose();

    this.ironMaterial.dispose();
    this.lampLensMaterial.dispose();
    this.hydrantRedMaterial.dispose();
    this.silverMaterial.dispose();
    this.streetSignAveMaterial.dispose();
    this.streetSignCrossMaterial.dispose();
    this.signalRedLitMat.dispose();
    this.signalRedDimMat.dispose();
    this.signalAmberDimMat.dispose();
    this.signalGreenLitMat.dispose();
    this.signalGreenDimMat.dispose();
    this.treePitMaterial.dispose();
    this.trunkMaterial.dispose();
    this.foliageMaterial.dispose();
    this.carBodyMaterial.dispose();
    this.carGlassMaterial.dispose();
    this.tireMaterial.dispose();
    this.headlightMaterial.dispose();
    this.taillightMaterial.dispose();
    this.taxiSignMaterial.dispose();

    for (const tex of this.textures) {
      tex.dispose();
    }
    this.textures.length = 0;
  }
}
