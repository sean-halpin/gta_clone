import * as THREE from 'three';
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
} as const;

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

/** Procedural charcoal asphalt maps (aggregate grain + bump/roughness). */
function createAsphaltMaps(): {
  map: THREE.Texture;
  bumpMap: THREE.Texture;
  roughnessMap: THREE.Texture;
} {
  if (typeof document === 'undefined') {
    return {
      map: makeFallbackTexture(32, [48, 52, 58, 255], true),
      bumpMap: makeFallbackTexture(32, [128, 128, 128, 255], false),
      roughnessMap: makeFallbackTexture(32, [220, 220, 220, 255], false),
    };
  }

  const size = 256;
  const rand = createSeededRandom(701);
  const makeCanvas = (isColor: boolean, builder: (data: Uint8Array) => void) => {
    const canvas = document.createElement('canvas');
    canvas.width = size;
    canvas.height = size;
    const ctx = canvas.getContext('2d');
    if (ctx) {
      const img = ctx.createImageData(size, size);
      builder(img.data as unknown as Uint8Array);
      ctx.putImageData(img, 0, 0);
    }
    return configureTexture(new THREE.CanvasTexture(canvas), true, isColor);
  };

  const map = makeCanvas(true, (data) => {
    for (let i = 0; i < size * size; i++) {
      const speck = (rand() - 0.5) * 26;
      const fine = rand() < 0.04 ? 22 : 0;
      const base = Math.max(24, Math.min(92, Math.round(48 + speck + fine)));
      const idx = i * 4;
      data[idx] = base;
      data[idx + 1] = base + 2;
      data[idx + 2] = base + 5;
      data[idx + 3] = 255;
    }
  });
  map.repeat.set(6, 6);

  const bumpMap = makeCanvas(false, (data) => {
    for (let i = 0; i < size * size; i++) {
      const v = Math.max(40, Math.min(230, Math.round(128 + (rand() - 0.5) * 90)));
      const idx = i * 4;
      data[idx] = v;
      data[idx + 1] = v;
      data[idx + 2] = v;
      data[idx + 3] = 255;
    }
  });
  bumpMap.repeat.set(6, 6);

  const roughnessMap = makeCanvas(false, (data) => {
    for (let i = 0; i < size * size; i++) {
      // Asphalt roughness ~0.78–0.92
      const v = Math.max(198, Math.min(242, Math.round(218 + (rand() - 0.5) * 28)));
      const idx = i * 4;
      data[idx] = v;
      data[idx + 1] = v;
      data[idx + 2] = v;
      data[idx + 3] = 255;
    }
  });
  roughnessMap.repeat.set(6, 6);

  return { map, bumpMap, roughnessMap };
}

/** Procedural concrete sidewalk texture with 2.0m x 2.0m expansion joint grid. */
function createSidewalkTexture(): THREE.Texture {
  if (typeof document === 'undefined') {
    return makeFallbackTexture(32, [168, 166, 160, 255], true);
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
        const base = isRowJoint || isColJoint ? 108 : 172 + grain;
        const idx = (y * size + x) * 4;
        data[idx] = Math.round(base);
        data[idx + 1] = Math.round(base - 2);
        data[idx + 2] = Math.round(base - 6);
        data[idx + 3] = 255;
      }
    }
    ctx.putImageData(img, 0, 0);
  }

  const tex = configureTexture(new THREE.CanvasTexture(canvas), true, true);
  // Sidewalk ExtrudeGeometry UVs are in meters -> 1 repeat every 2.0m.
  tex.repeat.set(0.5, 0.5);
  return tex;
}

/**
 * Shared transparent CanvasTexture overlay for road markings on a single cell tile:
 * - Double yellow centerlines (0.12m wide each)
 * - Dashed white lane dividers (3.0m dash, 6.0m gap)
 * - Zebra crosswalks (0.5m wide x 3.0m long, 0.5m gap) & white stop bars (0.6m wide)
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
  const roadHalf = (cellSize - sidewalkExtent) / 2; // Roadway band along each outer edge
  const halfCell = cellSize / 2;
  const lineEdge = halfCell; // Centerline sits right along cell seam

  const yellow = '#e2b52e';
  const white = '#ebeef2';

  // Helper to draw double yellow centerlines along all 4 cell borders outside the intersection box.
  const drawCenterline = (horizontal: boolean, sign: 1 | -1) => {
    ctx.fillStyle = yellow;
    const stopDist = sidewalkExtent / 2; // Stop before the intersection box
    const lineW = px(0.12);
    const gap = px(0.18);

    if (horizontal) {
      const cy = px(halfCell + sign * (lineEdge - 0.14));
      const x1 = px(halfCell - stopDist + 3.8);
      const x2 = px(halfCell + stopDist - 3.8);
      ctx.fillRect(x1, cy - gap / 2 - lineW / 2, x2 - x1, lineW);
      ctx.fillRect(x1, cy + gap / 2 - lineW / 2, x2 - x1, lineW);
    } else {
      const cx = px(halfCell + sign * (lineEdge - 0.14));
      const y1 = px(halfCell - stopDist + 3.8);
      const y2 = px(halfCell + stopDist - 3.8);
      ctx.fillRect(cx - gap / 2 - lineW / 2, y1, lineW, y2 - y1);
      ctx.fillRect(cx + gap / 2 - lineW / 2, y1, lineW, y2 - y1);
    }
  };

  drawCenterline(true, -1);
  drawCenterline(true, 1);
  drawCenterline(false, -1);
  drawCenterline(false, 1);

  // Dashed white lane line mid-block (3.0m dash, 6.0m gap).
  ctx.fillStyle = white;
  const laneOffset = roadHalf * 0.52;
  for (const sign of [-1, 1] as const) {
    const start = -sidewalkExtent / 2 + 4.5;
    const end = sidewalkExtent / 2 - 4.5;
    for (let m = start; m < end; m += 9.0) {
      const dashLen = Math.min(3.0, end - m);
      if (dashLen <= 0.4) continue;
      // Top & bottom streets
      ctx.fillRect(px(halfCell + m), px(halfCell + sign * (halfCell - laneOffset)), px(dashLen), px(0.11));
      // Left & right streets
      ctx.fillRect(px(halfCell + sign * (halfCell - laneOffset)), px(halfCell + m), px(0.11), px(dashLen));
    }
  }

  // Zebra crosswalks (0.5m wide x 3.0m long, spaced 0.5m apart) + stop bars (0.6m wide, 1.5m back).
  const crossBandLen = 3.0;
  const stripeW = 0.5;
  const stripeStep = 1.0;
  const cornerClear = sidewalkExtent / 2 - 0.2;

  for (const side of [-1, 1] as const) {
    // Horizontal street crosswalks near both ends of block edge
    for (const end of [-1, 1] as const) {
      const crossX = halfCell + end * (cornerClear - crossBandLen / 2);
      const roadCenterY = halfCell + side * (halfCell - roadHalf / 2);
      for (let off = -roadHalf / 2 + 0.5; off < roadHalf / 2 - 0.3; off += stripeStep) {
        ctx.fillRect(px(crossX - crossBandLen / 2), px(roadCenterY + off), px(crossBandLen), px(stripeW));
      }
      // Stop bar set back 1.5m from crosswalk
      const stopX = crossX - end * (crossBandLen / 2 + 1.5);
      ctx.fillRect(px(stopX - 0.3), px(roadCenterY - roadHalf / 2 + 0.25), px(0.6), px(roadHalf - 0.5));
    }

    // Vertical street crosswalks near both ends of block edge
    for (const end of [-1, 1] as const) {
      const crossY = halfCell + end * (cornerClear - crossBandLen / 2);
      const roadCenterX = halfCell + side * (halfCell - roadHalf / 2);
      for (let off = -roadHalf / 2 + 0.5; off < roadHalf / 2 - 0.3; off += stripeStep) {
        ctx.fillRect(px(roadCenterX + off), px(crossY - crossBandLen / 2), px(stripeW), px(crossBandLen));
      }
      // Stop bar set back 1.5m from crosswalk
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
  // Extrude runs along +Z; rotate so it sits flat from y=0 to y=height.
  geom.rotateX(-Math.PI / 2);
  geom.computeBoundingSphere();
  return geom;
}

/**
 * Shared streetscape geometry & material library reused across all streamed city cells.
 * All street furniture is batched in InstancedMesh with castShadow = false and NO PointLights.
 */
export class StreetscapeLibrary {
  readonly sidewalkExtent: number;
  private readonly roadGeometry: THREE.PlaneGeometry;
  private readonly markingsGeometry: THREE.PlaneGeometry;
  private readonly sidewalkGeometry: THREE.ExtrudeGeometry;

  private readonly roadMaterial: THREE.MeshStandardMaterial;
  private readonly markingsMaterial: THREE.MeshBasicMaterial;
  private readonly sidewalkMaterial: THREE.MeshStandardMaterial;

  // Shared street-prop geometries
  private readonly lampPostGeometry: THREE.BufferGeometry;
  private readonly lampGlobeGeometry: THREE.SphereGeometry;
  private readonly hydrantRedGeometry: THREE.BufferGeometry;
  private readonly hydrantCapGeometry: THREE.BufferGeometry;
  private readonly signalPoleGeometry: THREE.BufferGeometry;
  private readonly signalRedGeom: THREE.SphereGeometry;
  private readonly signalAmberGeom: THREE.SphereGeometry;
  private readonly signalGreenGeom: THREE.SphereGeometry;
  private readonly treePitGeometry: THREE.BoxGeometry;
  private readonly treeTrunkGeometry: THREE.CylinderGeometry;
  private readonly treeCanopyGeometry: THREE.DodecahedronGeometry;

  // Shared street-prop materials
  private readonly ironMaterial: THREE.MeshStandardMaterial;
  private readonly lampGlobeMaterial: THREE.MeshStandardMaterial;
  private readonly hydrantRedMaterial: THREE.MeshStandardMaterial;
  private readonly silverMaterial: THREE.MeshStandardMaterial;
  private readonly signalRedMat: THREE.MeshStandardMaterial;
  private readonly signalAmberMat: THREE.MeshStandardMaterial;
  private readonly signalGreenMat: THREE.MeshStandardMaterial;
  private readonly treePitMaterial: THREE.MeshStandardMaterial;
  private readonly trunkMaterial: THREE.MeshStandardMaterial;
  private readonly foliageMaterial: THREE.MeshStandardMaterial;

  private readonly textures: THREE.Texture[] = [];
  private readonly dummy = new THREE.Object3D();

  constructor(config: CityConfig) {
    const cellSize = getCellSize(config);
    this.sidewalkExtent = config.buildingSize + STREET_ELEVATION.sidewalkWidth * 2;

    const asphalt = createAsphaltMaps();
    const sidewalkTex = createSidewalkTexture();
    const markingsTex = createRoadMarkingsTexture(cellSize, this.sidewalkExtent);
    this.textures.push(asphalt.map, asphalt.bumpMap, asphalt.roughnessMap, sidewalkTex, markingsTex);

    this.roadGeometry = new THREE.PlaneGeometry(cellSize, cellSize);
    this.roadGeometry.rotateX(-Math.PI / 2);

    this.markingsGeometry = new THREE.PlaneGeometry(cellSize, cellSize);
    this.markingsGeometry.rotateX(-Math.PI / 2);

    this.sidewalkGeometry = createChamferedSidewalkGeometry(
      this.sidewalkExtent,
      STREET_ELEVATION.sidewalkHeight,
      STREET_ELEVATION.cornerChamfer,
    );

    this.roadMaterial = new THREE.MeshStandardMaterial({
      map: asphalt.map,
      bumpMap: asphalt.bumpMap,
      bumpScale: 0.025,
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
      map: sidewalkTex,
      roughness: 0.88,
      metalness: 0.04,
    });

    // Classic NYC cast-iron streetlamp (post + curved neck arm)
    this.lampPostGeometry = mergeBufferGeometries([
      createCylinderPart(0.14, 0.2, 0.65, 8, 0, 0.325, 0),
      createCylinderPart(0.06, 0.09, 4.9, 8, 0, 3.05, 0),
      createBoxPart(0.08, 0.08, 0.72, 0, 5.45, 0.32),
    ]);
    this.lampGlobeGeometry = new THREE.SphereGeometry(0.22, 10, 8);
    this.lampGlobeGeometry.translate(0, 5.26, 0.62);

    // Fire hydrant (red body + silver cap/nozzles)
    this.hydrantRedGeometry = mergeBufferGeometries([
      createCylinderPart(0.15, 0.17, 0.72, 8, 0, 0.36, 0),
      createCylinderPart(0.18, 0.18, 0.12, 8, 0, 0.68, 0),
    ]);
    this.hydrantCapGeometry = mergeBufferGeometries([
      createCylinderPart(0.12, 0.15, 0.12, 8, 0, 0.8, 0),
      createBoxPart(0.42, 0.1, 0.1, 0, 0.5, 0),
    ]);

    // Corner traffic signal pole + overhanging arm + housing
    this.signalPoleGeometry = mergeBufferGeometries([
      createCylinderPart(0.08, 0.11, 5.6, 8, 0, 2.8, 0),
      createBoxPart(0.09, 0.09, 2.4, 0, 5.35, 1.15),
      createBoxPart(0.28, 0.86, 0.24, 0, 4.92, 2.15),
    ]);
    this.signalRedGeom = new THREE.SphereGeometry(0.08, 6, 6);
    this.signalRedGeom.translate(0, 5.18, 2.28);
    this.signalAmberGeom = new THREE.SphereGeometry(0.08, 6, 6);
    this.signalAmberGeom.translate(0, 4.92, 2.28);
    this.signalGreenGeom = new THREE.SphereGeometry(0.08, 6, 6);
    this.signalGreenGeom.translate(0, 4.66, 2.28);

    // Street tree pit (1.2m x 1.2m dark soil grate flush with sidewalk) + trunk + canopy
    this.treePitGeometry = new THREE.BoxGeometry(1.2, 0.03, 1.2);
    this.treePitGeometry.translate(0, 0.015, 0);
    this.treeTrunkGeometry = new THREE.CylinderGeometry(0.14, 0.22, 2.6, 7);
    this.treeTrunkGeometry.translate(0, 1.3, 0);
    this.treeCanopyGeometry = new THREE.DodecahedronGeometry(1.55, 0);
    this.treeCanopyGeometry.translate(0, 3.65, 0);

    // Shared prop materials
    this.ironMaterial = new THREE.MeshStandardMaterial({ color: 0x22272c, roughness: 0.45, metalness: 0.72 });
    this.lampGlobeMaterial = new THREE.MeshStandardMaterial({
      color: 0xffebc2,
      emissive: 0xffd28a,
      emissiveIntensity: 2.0,
      roughness: 0.2,
      metalness: 0.0,
    });
    this.hydrantRedMaterial = new THREE.MeshStandardMaterial({ color: 0xb82924, roughness: 0.45, metalness: 0.35 });
    this.silverMaterial = new THREE.MeshStandardMaterial({ color: 0xc2c8cf, roughness: 0.35, metalness: 0.8 });
    this.signalRedMat = new THREE.MeshStandardMaterial({ color: 0xff3b30, emissive: 0xff2a1f, emissiveIntensity: 1.8 });
    this.signalAmberMat = new THREE.MeshStandardMaterial({ color: 0xffc040, emissive: 0xffaa00, emissiveIntensity: 1.4 });
    this.signalGreenMat = new THREE.MeshStandardMaterial({ color: 0x30d158, emissive: 0x28c74f, emissiveIntensity: 1.8 });
    this.treePitMaterial = new THREE.MeshStandardMaterial({ color: 0x2c241d, roughness: 0.95, metalness: 0.0 });
    this.trunkMaterial = new THREE.MeshStandardMaterial({ color: 0x5c4332, roughness: 0.92, metalness: 0.0 });
    this.foliageMaterial = new THREE.MeshStandardMaterial({ color: 0x3f6b3a, roughness: 0.88, metalness: 0.0 });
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
    const markingsMesh = new THREE.Mesh(this.markingsGeometry, this.markingsMaterial);
    markingsMesh.position.y = STREET_ELEVATION.markingsY;
    markingsMesh.castShadow = false;
    markingsMesh.receiveShadow = true;
    group.add(markingsMesh);

    // 3. Raised chamfered concrete sidewalk slab (y = 0.0m -> 0.15m)
    const sidewalkMesh = new THREE.Mesh(this.sidewalkGeometry, this.sidewalkMaterial);
    sidewalkMesh.castShadow = false;
    sidewalkMesh.receiveShadow = true;
    group.add(sidewalkMesh);

    // 4. Collect instanced transforms for street furniture (placed on sidewalk y = 0.15m)
    const sy = STREET_ELEVATION.sidewalkHeight;
    const edge = this.sidewalkExtent / 2 - 0.5; // 0.5m inset from curb edge

    const lampMats: THREE.Matrix4[] = [];
    const hydrantMats: THREE.Matrix4[] = [];
    const signalMats: THREE.Matrix4[] = [];
    const treePitMats: THREE.Matrix4[] = [];
    const treeCanopyMats: THREE.Matrix4[] = [];

    const makeMat = (x: number, y: number, z: number, rotY: number, scale = 1): THREE.Matrix4 => {
      this.dummy.position.set(x, y, z);
      this.dummy.rotation.set(0, rotY, 0);
      this.dummy.scale.setScalar(scale);
      this.dummy.updateMatrix();
      return this.dummy.matrix.clone();
    };

    // Streetlamps at ~20m rhythm along all 4 sidewalk edges (2 per side)
    lampMats.push(makeMat(-edge + 5.0, sy, edge, 0));
    lampMats.push(makeMat(edge - 5.0, sy, edge, 0));
    lampMats.push(makeMat(-edge + 5.0, sy, -edge, Math.PI));
    lampMats.push(makeMat(edge - 5.0, sy, -edge, Math.PI));
    lampMats.push(makeMat(edge, sy, 0, Math.PI / 2));
    lampMats.push(makeMat(-edge, sy, 0, -Math.PI / 2));

    // Corner traffic signals (2 opposite corners)
    signalMats.push(makeMat(edge - 1.4, sy, edge - 1.4, 0));
    signalMats.push(makeMat(-edge + 1.4, sy, -edge + 1.4, Math.PI));

    // Fire hydrants near opposite corners
    hydrantMats.push(makeMat(-edge + 2.4, sy, edge, 0));
    if (rand() < 0.7) {
      hydrantMats.push(makeMat(edge - 2.4, sy, -edge, Math.PI));
    }

    // Stylized street trees in sidewalk tree pits (1.2m x 1.2m)
    const treeCandidates: Array<[number, number]> = [
      [0, edge - 0.55],
      [0, -edge + 0.55],
      [edge - 0.55, 6.2],
      [-edge + 0.55, -6.2],
    ];
    for (const [tx, tz] of treeCandidates) {
      if (rand() < 0.65) {
        const s = 0.85 + rand() * 0.35;
        treePitMats.push(makeMat(tx, sy, tz, 0, 1));
        treeCanopyMats.push(makeMat(tx, sy, tz, rand() * Math.PI * 2, s));
      }
    }

    const addInst = (
      name: string,
      geom: THREE.BufferGeometry,
      mat: THREE.Material,
      mats: THREE.Matrix4[],
    ) => {
      if (mats.length === 0) return;
      const mesh = new THREE.InstancedMesh(geom, mat, mats.length);
      mesh.name = name;
      mesh.castShadow = false; // Zero shadow casting to preserve 120 FPS
      mesh.receiveShadow = true;
      for (let i = 0; i < mats.length; i++) {
        mesh.setMatrixAt(i, mats[i]);
      }
      mesh.instanceMatrix.needsUpdate = true;
      mesh.computeBoundingSphere();
      mesh.frustumCulled = true;
      group.add(mesh);
    };

    addInst('prop-lamp-post', this.lampPostGeometry, this.ironMaterial, lampMats);
    addInst('prop-lamp-globe', this.lampGlobeGeometry, this.lampGlobeMaterial, lampMats);
    addInst('prop-hydrant-red', this.hydrantRedGeometry, this.hydrantRedMaterial, hydrantMats);
    addInst('prop-hydrant-cap', this.hydrantCapGeometry, this.silverMaterial, hydrantMats);
    addInst('prop-signal-pole', this.signalPoleGeometry, this.ironMaterial, signalMats);
    addInst('prop-signal-red', this.signalRedGeom, this.signalRedMat, signalMats);
    addInst('prop-signal-amber', this.signalAmberGeom, this.signalAmberMat, signalMats);
    addInst('prop-signal-green', this.signalGreenGeom, this.signalGreenMat, signalMats);
    addInst('prop-tree-pit', this.treePitGeometry, this.treePitMaterial, treePitMats);
    addInst('prop-tree-trunk', this.treeTrunkGeometry, this.trunkMaterial, treeCanopyMats);
    addInst('prop-tree-canopy', this.treeCanopyGeometry, this.foliageMaterial, treeCanopyMats);

    return group;
  }

  dispose(): void {
    this.roadGeometry.dispose();
    this.markingsGeometry.dispose();
    this.sidewalkGeometry.dispose();
    this.roadMaterial.dispose();
    this.markingsMaterial.dispose();
    this.sidewalkMaterial.dispose();

    this.lampPostGeometry.dispose();
    this.lampGlobeGeometry.dispose();
    this.hydrantRedGeometry.dispose();
    this.hydrantCapGeometry.dispose();
    this.signalPoleGeometry.dispose();
    this.signalRedGeom.dispose();
    this.signalAmberGeom.dispose();
    this.signalGreenGeom.dispose();
    this.treePitGeometry.dispose();
    this.treeTrunkGeometry.dispose();
    this.treeCanopyGeometry.dispose();

    this.ironMaterial.dispose();
    this.lampGlobeMaterial.dispose();
    this.hydrantRedMaterial.dispose();
    this.silverMaterial.dispose();
    this.signalRedMat.dispose();
    this.signalAmberMat.dispose();
    this.signalGreenMat.dispose();
    this.treePitMaterial.dispose();
    this.trunkMaterial.dispose();
    this.foliageMaterial.dispose();

    for (const tex of this.textures) {
      tex.dispose();
    }
    this.textures.length = 0;
  }
}
