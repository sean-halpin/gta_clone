import * as THREE from 'three';
import {
  ManhattanBuildingGenerator,
  computeTierLayout,
  type WindowPlacement,
} from '../world/manhattan/ManhattanBuildingGenerator';
import { WINDOW_BLUEPRINT } from '../lighting/facadeLighting';
import { METRIC, type ArchitecturalStyle, type ManhattanBuildingConfig } from '../world/manhattan/types';

export interface AtlasRect {
  x: number;
  y: number;
  w: number;
  h: number;
  uvMin: [number, number];
  uvMax: [number, number];
}

export interface ArchetypeAtlasEntry {
  id: string;
  style: ArchitecturalStyle;
  row: number;
  bayWidthM: number;
  floorHeightM: number;
  podiumHeightM: number;
  midBays: number;
  midFloors: number;
  midShaft: AtlasRect;
  podium: AtlasRect;
  crown: AtlasRect;
  roof: AtlasRect;
}

export interface ImpostorAtlasManifest {
  version: number;
  width: number;
  height: number;
  tileW: number;
  tileH: number;
  rowStride: number;
  archetypes: ArchetypeAtlasEntry[];
  atlases: {
    albedoAo: string;
    normalOrm: string;
    windowMask: string;
  };
  status: string;
}

export interface ImpostorAtlasBakeResult {
  manifest: ImpostorAtlasManifest;
  /** Raw non-premultiplied RGBA bytes (width * height * 4) encoded as base64. */
  albedoAoBase64: string;
  normalOrmBase64: string;
  windowMaskBase64: string;
}

const ARCHETYPES: Array<{ id: string; cfg: ManhattanBuildingConfig }> = [
  { id: 'art-deco-parapet', cfg: { widthBays: 6, depthBays: 6, floorCount: 22, setbackSteps: 2, style: 'art-deco', seed: 100 } },
  { id: 'art-deco-ziggurat', cfg: { widthBays: 6, depthBays: 6, floorCount: 26, setbackSteps: 2, style: 'art-deco', seed: 102 } },
  { id: 'art-deco-spire', cfg: { widthBays: 6, depthBays: 6, floorCount: 32, setbackSteps: 2, style: 'art-deco', seed: 102 } },
  { id: 'beaux-arts', cfg: { widthBays: 6, depthBays: 6, floorCount: 16, setbackSteps: 1, style: 'beaux-arts', seed: 421 } },
  { id: 'international', cfg: { widthBays: 6, depthBays: 6, floorCount: 28, setbackSteps: 2, style: 'international', seed: 733 } },
];

const ATLAS_W = 2048;
const ATLAS_H = 1024;
const TILE_W = 512;
const TILE_H = 192;
const ROW_STRIDE = 200;
const ROW_PAD_Y = 4;

type PassKind = 'albedo' | 'normalOrm' | 'mask' | 'depth';

function bytesToBase64(bytes: Uint8Array): string {
  const chunkSize = 0x8000;
  let binary = '';
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

function classifyMesh(name: string): {
  isGlass: boolean;
  isTrim: boolean;
  isSpandrel: boolean;
  isMetal: boolean;
  isRoof: boolean;
  isAwning: boolean;
} {
  const n = name.toLowerCase();
  const isGlass = n.includes('interior-windows') || n.includes('glass');
  const isAwning = n.includes('awning');
  const isRoof = n.includes('roof');
  const isSpandrel = n.includes('spandrel');
  const isMetal = n.includes('metal') || n.includes('mullion');
  const isTrim = n.includes('trim') || n.includes('accent') || n.includes('dentil') || n.includes('crown') || n.includes('cornice') || n.includes('belt') || isMetal;
  return { isGlass, isTrim, isSpandrel, isMetal, isRoof, isAwning };
}

function linearToSrgbByte(v: number): number {
  const c = Math.max(0, Math.min(1, v));
  const s = c <= 0.0031308 ? c * 12.92 : 1.055 * Math.pow(c, 1 / 2.4) - 0.055;
  return Math.round(Math.max(0, Math.min(1, s)) * 255);
}

function makePassMaterial(
  mesh: THREE.Mesh,
  pass: PassKind,
  isTopDown: boolean,
  nearDist: number,
  farDist: number,
): THREE.ShaderMaterial {
  const srcMat = (Array.isArray(mesh.material) ? mesh.material[0] : mesh.material) as THREE.MeshStandardMaterial;
  const cls = classifyMesh(mesh.name || '');
  const hasMap = Boolean(srcMat && 'map' in srcMat && srcMat.map);
  const hasVertColor = Boolean(mesh.geometry.attributes.color);
  const baseColor = srcMat && 'color' in srcMat && srcMat.color
    ? srcMat.color.clone()
    : new THREE.Color(cls.isGlass ? 0x1e2c3a : 0x808080);
  const roughness = srcMat && typeof srcMat.roughness === 'number' ? srcMat.roughness : (cls.isGlass ? 0.08 : 0.78);
  const metalness = srcMat && typeof srcMat.metalness === 'number' ? srcMat.metalness : (cls.isMetal ? 0.75 : 0.0);

  if (pass === 'albedo') {
    return new THREE.ShaderMaterial({
      uniforms: {
        uColor: { value: baseColor },
        uHasMap: { value: hasMap ? 1.0 : 0.0 },
        uMap: { value: hasMap ? srcMat.map : null },
        uIsGlass: { value: cls.isGlass ? 1.0 : 0.0 },
      },
      vertexShader: /* glsl */ `
        varying vec2 vUv;
        varying vec3 vColor;
        void main() {
          vUv = uv;
          #ifdef USE_COLOR
            vColor = color;
          #else
            vColor = vec3(1.0);
          #endif
          vec4 localPos = vec4(position, 1.0);
          #ifdef USE_INSTANCING
            localPos = instanceMatrix * localPos;
          #endif
          gl_Position = projectionMatrix * modelViewMatrix * localPos;
        }
      `,
      fragmentShader: /* glsl */ `
        uniform vec3 uColor;
        uniform float uHasMap;
        uniform sampler2D uMap;
        uniform float uIsGlass;
        varying vec2 vUv;
        varying vec3 vColor;
        void main() {
          vec3 col = uColor * vColor;
          if (uHasMap > 0.5) {
            col *= texture2D(uMap, vUv).rgb;
          }
          if (uIsGlass > 0.5) {
            // Subtle glass base reflectance color; dynamic reflections & night lights shade live.
            col = vec3(0.055, 0.085, 0.125);
          }
          gl_FragColor = vec4(clamp(col, 0.0, 1.0), 1.0);
        }
      `,
      vertexColors: hasVertColor,
      side: THREE.DoubleSide,
    });
  }

  if (pass === 'normalOrm') {
    return new THREE.ShaderMaterial({
      uniforms: {
        uRoughness: { value: roughness },
        uMetalness: { value: metalness },
        uIsTopDown: { value: isTopDown ? 1.0 : 0.0 },
      },
      vertexShader: /* glsl */ `
        varying vec3 vWorldNormal;
        void main() {
          vec3 localN = normal;
          vec4 localPos = vec4(position, 1.0);
          #ifdef USE_INSTANCING
            localPos = instanceMatrix * localPos;
            localN = mat3(instanceMatrix) * localN;
          #endif
          vWorldNormal = normalize(mat3(modelMatrix) * localN);
          gl_Position = projectionMatrix * modelViewMatrix * localPos;
        }
      `,
      fragmentShader: /* glsl */ `
        uniform float uRoughness;
        uniform float uMetalness;
        uniform float uIsTopDown;
        varying vec3 vWorldNormal;
        void main() {
          vec3 n = normalize(vWorldNormal);
          // Encode face-tangent XY into [0..1] (for +Z wall: n.xy; for +Y roof: n.xz).
          vec2 tn = uIsTopDown > 0.5 ? n.xz : n.xy;
          gl_FragColor = vec4(tn * 0.5 + 0.5, clamp(uRoughness, 0.0, 1.0), clamp(uMetalness, 0.0, 1.0));
        }
      `,
      side: THREE.DoubleSide,
    });
  }

  if (pass === 'mask') {
    return new THREE.ShaderMaterial({
      uniforms: {
        uMask: {
          value: new THREE.Vector4(
            cls.isGlass ? 1.0 : 0.0,
            cls.isAwning ? 1.0 : 0.0,
            cls.isTrim ? 1.0 : 0.0,
            cls.isSpandrel ? 1.0 : 0.0,
          ),
        },
      },
      vertexShader: /* glsl */ `
        void main() {
          vec4 localPos = vec4(position, 1.0);
          #ifdef USE_INSTANCING
            localPos = instanceMatrix * localPos;
          #endif
          gl_Position = projectionMatrix * modelViewMatrix * localPos;
        }
      `,
      fragmentShader: /* glsl */ `
        uniform vec4 uMask;
        void main() {
          gl_FragColor = uMask;
        }
      `,
      side: THREE.DoubleSide,
    });
  }

  // Depth pass (linear orthographic depth in [0..1])
  return new THREE.ShaderMaterial({
    uniforms: {
      uNear: { value: nearDist },
      uFar: { value: farDist },
    },
    vertexShader: /* glsl */ `
      varying float vViewZ;
      void main() {
        vec4 localPos = vec4(position, 1.0);
        #ifdef USE_INSTANCING
          localPos = instanceMatrix * localPos;
        #endif
        vec4 mvPos = modelViewMatrix * localPos;
        vViewZ = -mvPos.z;
        gl_Position = projectionMatrix * mvPos;
      }
    `,
    fragmentShader: /* glsl */ `
      uniform float uNear;
      uniform float uFar;
      varying float vViewZ;
      void main() {
        float d = clamp((vViewZ - uNear) / max(0.001, uFar - uNear), 0.0, 1.0);
        gl_FragColor = vec4(d, d, d, 1.0);
      }
    `,
    side: THREE.DoubleSide,
  });
}

function makeRect(x: number, y: number, w: number, h: number): AtlasRect {
  return {
    x,
    y,
    w,
    h,
    uvMin: [x / ATLAS_W, 1 - (y + h) / ATLAS_H],
    uvMax: [(x + w) / ATLAS_W, 1 - y / ATLAS_H],
  };
}

/**
 * Renders clean unlit orthographic G-buffer facade & roof atlases directly from
 * ManhattanBuildingGenerator meshes for all 5 archetypes.
 */
export function bakeImpostorAtlases(renderer: THREE.WebGLRenderer): ImpostorAtlasBakeResult {
  const prevTarget = renderer.getRenderTarget();
  const prevAutoClear = renderer.autoClear;
  const prevClearColor = new THREE.Color();
  renderer.getClearColor(prevClearColor);
  const prevClearAlpha = renderer.getClearAlpha();
  const prevToneMapping = renderer.toneMapping;
  const prevOutputColorSpace = renderer.outputColorSpace;

  renderer.toneMapping = THREE.NoToneMapping;
  renderer.outputColorSpace = THREE.LinearSRGBColorSpace;
  renderer.autoClear = true;

  const rt = new THREE.WebGLRenderTarget(TILE_W, TILE_H, {
    format: THREE.RGBAFormat,
    type: THREE.UnsignedByteType,
    minFilter: THREE.NearestFilter,
    magFilter: THREE.NearestFilter,
    depthBuffer: true,
    stencilBuffer: false,
  });

  const albedoAoBuf = new Uint8Array(ATLAS_W * ATLAS_H * 4);
  const normalOrmBuf = new Uint8Array(ATLAS_W * ATLAS_H * 4);
  const windowMaskBuf = new Uint8Array(ATLAS_W * ATLAS_H * 4);

  // Neutral defaults for gutters (normal = (0.5,0.5), rough = 0.85, metal = 0.0, ao = 255)
  for (let i = 0; i < ATLAS_W * ATLAS_H * 4; i += 4) {
    albedoAoBuf[i] = 128;
    albedoAoBuf[i + 1] = 128;
    albedoAoBuf[i + 2] = 128;
    albedoAoBuf[i + 3] = 255;
    normalOrmBuf[i] = 128;
    normalOrmBuf[i + 1] = 128;
    normalOrmBuf[i + 2] = 217;
    normalOrmBuf[i + 3] = 0;
  }

  const readAlbedo = new Uint8Array(TILE_W * TILE_H * 4);
  const readNormal = new Uint8Array(TILE_W * TILE_H * 4);
  const readMask = new Uint8Array(TILE_W * TILE_H * 4);
  const readDepth = new Uint8Array(TILE_W * TILE_H * 4);

  const generator = new ManhattanBuildingGenerator();
  const entries: ArchetypeAtlasEntry[] = [];

  for (let row = 0; row < ARCHETYPES.length; row++) {
    const { id, cfg } = ARCHETYPES[row];
    const layout = computeTierLayout(cfg);
    const outWindows: WindowPlacement[] = [];
    const group = generator.generate(cfg, outWindows);
    group.name = `${id}-bake`;

    // Add real recessed window quads from WindowPlacement so glass mask & reveals bake 1:1.
    const winSpec = WINDOW_BLUEPRINT[cfg.style];
    const winGeom = new THREE.PlaneGeometry(winSpec.width, winSpec.height);
    const winMat = new THREE.MeshStandardMaterial({
      color: 0x1a2c3e,
      // The real curtain-wall pane is a controlled dielectric shader reflection, so the
      // baked atlas must not encode a high-metal PMREM response for International glass.
      roughness: cfg.style === 'international' ? 0.20 : 0.08,
      metalness: cfg.style === 'international' ? 0.20 : 0.1,
    });
    let winInst: THREE.InstancedMesh | null = null;
    if (outWindows.length > 0) {
      winInst = new THREE.InstancedMesh(winGeom, winMat, outWindows.length);
      winInst.name = `interior-windows-${cfg.style}`;
      const dummy = new THREE.Object3D();
      for (let wi = 0; wi < outWindows.length; wi++) {
        const w = outWindows[wi];
        dummy.position.set(w.x, w.y, w.z);
        dummy.rotation.set(0, w.rotY, 0);
        dummy.scale.set(1, 1, 1);
        dummy.updateMatrix();
        winInst.setMatrixAt(wi, dummy.matrix);
      }
      winInst.instanceMatrix.needsUpdate = true;
      group.add(winInst);
    }

    group.updateMatrixWorld(true);

    const bakeScene = new THREE.Scene();
    bakeScene.add(group);

    const meshes: THREE.Mesh[] = [];
    const origMats: Array<THREE.Material | THREE.Material[]> = [];
    group.traverse((obj: THREE.Object3D) => {
      if ((obj as THREE.Mesh).isMesh) {
        const m = obj as THREE.Mesh;
        meshes.push(m);
        origMats.push(m.material);
      }
    });

    const bayW = METRIC.bayWidth;
    const floorH = METRIC.shaftFloorHeight;
    const podiumH = layout.baseHeight;
    const baseW = cfg.widthBays * bayW;
    const baseD = cfg.depthBays * bayW;
    const midBays = 2;
    const midFloors = 2;

    const renderTile = (
      col: number,
      cam: THREE.OrthographicCamera,
      isTopDown: boolean,
      nearDist: number,
      farDist: number,
    ) => {
      const renderPass = (pass: PassKind, outBuf: Uint8Array, clearHex: number) => {
        const tempMats: THREE.ShaderMaterial[] = [];
        for (let i = 0; i < meshes.length; i++) {
          const pm = makePassMaterial(meshes[i], pass, isTopDown, nearDist, farDist);
          tempMats.push(pm);
          meshes[i].material = pm;
        }
        renderer.setRenderTarget(rt);
        renderer.setClearColor(clearHex, 1.0);
        renderer.clear();
        renderer.render(bakeScene, cam);
        renderer.readRenderTargetPixels(rt, 0, 0, TILE_W, TILE_H, outBuf);
        for (let i = 0; i < meshes.length; i++) {
          meshes[i].material = origMats[i];
          tempMats[i].dispose();
        }
      };

      renderPass('albedo', readAlbedo, isTopDown ? 0x45494e : 0x5c5b59);
      renderPass('normalOrm', readNormal, 0x8080d9);
      renderPass('mask', readMask, 0x000000);
      renderPass('depth', readDepth, 0xffffff);

      const dstX = col * TILE_W;
      const dstY = row * ROW_STRIDE + ROW_PAD_Y;

      // Flip Y from WebGL bottom-up readPixels to PNG top-down layout, and compute depth AO.
      for (let py = 0; py < TILE_H; py++) {
        const srcY = TILE_H - 1 - py;
        const atlasY = dstY + py;
        for (let px = 0; px < TILE_W; px++) {
          const srcI = (srcY * TILE_W + px) * 4;
          const dstI = (atlasY * ATLAS_W + dstX + px) * 4;

          // Local 8-neighbor depth difference AO (darkens recessed window reveals & under-cornice ledges).
          const dCenter = readDepth[srcI] / 255;
          let occ = 0;
          const step = 4;
          const offsets = [
            [-step, 0], [step, 0], [0, -step], [0, step],
            [-step, -step], [step, -step], [-step, step], [step, step],
          ];
          for (let k = 0; k < offsets.length; k++) {
            const nx = Math.max(0, Math.min(TILE_W - 1, px + offsets[k][0]));
            const ny = Math.max(0, Math.min(TILE_H - 1, srcY + offsets[k][1]));
            const dN = readDepth[(ny * TILE_W + nx) * 4] / 255;
            const diff = dCenter - dN; // positive = neighbor is closer to camera -> recessed pixel
            if (diff > 0.008) {
              occ += Math.min(1, diff * 12);
            }
          }
          const ao = Math.max(0.22, Math.min(1.0, 1.0 - (occ / offsets.length) * 0.92));

          // Encode albedo RGB as sRGB bytes so GPU SRGBColorSpace texture decodes linearly.
          albedoAoBuf[dstI] = linearToSrgbByte(readAlbedo[srcI] / 255);
          albedoAoBuf[dstI + 1] = linearToSrgbByte(readAlbedo[srcI + 1] / 255);
          albedoAoBuf[dstI + 2] = linearToSrgbByte(readAlbedo[srcI + 2] / 255);
          albedoAoBuf[dstI + 3] = Math.round(ao * 255);

          normalOrmBuf[dstI] = readNormal[srcI];
          normalOrmBuf[dstI + 1] = readNormal[srcI + 1];
          normalOrmBuf[dstI + 2] = readNormal[srcI + 2];
          normalOrmBuf[dstI + 3] = readNormal[srcI + 3];

          windowMaskBuf[dstI] = readMask[srcI];
          windowMaskBuf[dstI + 1] = readMask[srcI + 1];
          windowMaskBuf[dstI + 2] = readMask[srcI + 2];
          windowMaskBuf[dstI + 3] = readMask[srcI + 3];
        }
      }
    };

    // 1. Mid-shaft repeatable tile: 2 bays x 2 floors centered on front +Z face
    //    Sample above podium + 3 floors so flagpoles never repeat across tall towers.
    const midY0 = podiumH + floorH * 3.0;
    const midH = midFloors * floorH;
    const midHalfW = (midBays * bayW) * 0.5;
    const midCam = new THREE.OrthographicCamera(-midHalfW, midHalfW, midH * 0.5, -midH * 0.5, 0.5, baseD + 20);
    midCam.position.set(0, midY0 + midH * 0.5, baseD * 0.5 + 10);
    midCam.lookAt(0, midY0 + midH * 0.5, 0);
    renderTile(0, midCam, false, 0.5, baseD + 20);

    // 2. Podium / storefront tile: 2 bays x podiumH
    const podCam = new THREE.OrthographicCamera(-midHalfW, midHalfW, podiumH * 0.5, -podiumH * 0.5, 0.5, baseD + 20);
    podCam.position.set(0, podiumH * 0.5, baseD * 0.5 + 10);
    podCam.lookAt(0, podiumH * 0.5, 0);
    renderTile(1, podCam, false, 0.5, baseD + 20);

    // 3. Crown / top-floor tile: 2 bays x 5.0m centered on roofline
    const crownH = 5.0;
    const topTier = layout.shaftTiers[layout.shaftTiers.length - 1];
    const crownCam = new THREE.OrthographicCamera(-midHalfW, midHalfW, crownH * 0.5, -crownH * 0.5, 0.5, baseD + 20);
    crownCam.position.set(topTier.offsetX, layout.totalHeight - 1.2, topTier.offsetZ + (topTier.depthBays * bayW) * 0.5 + 10);
    crownCam.lookAt(topTier.offsetX, layout.totalHeight - 1.2, topTier.offsetZ);
    renderTile(2, crownCam, false, 0.5, baseD + 20);

    // 4. Top-down roof cap tile
    const roofHalfW = baseW * 0.5;
    const roofHalfD = baseD * 0.5;
    const roofCam = new THREE.OrthographicCamera(-roofHalfW, roofHalfW, roofHalfD, -roofHalfD, 0.5, layout.totalHeight + 40);
    roofCam.position.set(0, layout.totalHeight + 25, 0);
    roofCam.up.set(0, 0, -1);
    roofCam.lookAt(0, 0, 0);
    renderTile(3, roofCam, true, 0.5, layout.totalHeight + 40);

    const rowY = row * ROW_STRIDE + ROW_PAD_Y;
    entries.push({
      id,
      style: cfg.style,
      row,
      bayWidthM: bayW,
      floorHeightM: floorH,
      podiumHeightM: podiumH,
      midBays,
      midFloors,
      midShaft: makeRect(0 * TILE_W, rowY, TILE_W, TILE_H),
      podium: makeRect(1 * TILE_W, rowY, TILE_W, TILE_H),
      crown: makeRect(2 * TILE_W, rowY, TILE_W, TILE_H),
      roof: makeRect(3 * TILE_W, rowY, TILE_W, TILE_H),
    });

    bakeScene.remove(group);
    if (winInst) winInst.dispose();
    winGeom.dispose();
    winMat.dispose();
    group.traverse((obj: THREE.Object3D) => {
      if ((obj as THREE.Mesh).isMesh) {
        (obj as THREE.Mesh).geometry?.dispose();
      }
    });
  }

  generator.dispose();
  rt.dispose();

  renderer.toneMapping = prevToneMapping;
  renderer.outputColorSpace = prevOutputColorSpace;
  renderer.setRenderTarget(prevTarget);
  renderer.setClearColor(prevClearColor, prevClearAlpha);
  renderer.autoClear = prevAutoClear;

  return {
    manifest: {
      version: 2,
      width: ATLAS_W,
      height: ATLAS_H,
      tileW: TILE_W,
      tileH: TILE_H,
      rowStride: ROW_STRIDE,
      archetypes: entries,
      atlases: {
        albedoAo: '/assets/impostors/impostor_albedo_ao.png',
        normalOrm: '/assets/impostors/impostor_normal_orm.png',
        windowMask: '/assets/impostors/impostor_window_mask.png',
      },
      status: 'baked-orthographic-gbuffer',
    },
    albedoAoBase64: bytesToBase64(albedoAoBuf),
    normalOrmBase64: bytesToBase64(normalOrmBuf),
    windowMaskBase64: bytesToBase64(windowMaskBuf),
  };
}
