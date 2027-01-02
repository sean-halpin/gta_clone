import * as THREE from 'three';
import { CITY_CONFIG } from '../config/cityConfig';
import { GAMEPLAY_CAMERA_UNIFORMS } from '../camera/gameplayCameraUniforms';
import { RENDER_ORDER } from '../rendering/renderOrder';
import {
  SimulationBubbleManager,
  type SimulationBubbleCounts,
} from '../simulation/simulationBubble';
import { type CityConfig, getCellSize } from './config';
import { generateCell, type CityCellData } from './cityLayout';
import { computeTierLayout } from './manhattan/ManhattanBuildingGenerator';
import { METRIC, createSeededRandom } from './manhattan/types';
import { hashCell } from './rng';
import { STREET_ELEVATION } from './streetscape';
import { VISUAL_LIFECYCLE_GLSL } from './visualLifecycle';

/** Animation kinds stored in `aAnimData.x` for the unified opaque GPU shader. */
export const ENV_ANIM_KIND = {
  STATIC: 0,
  FLAG: 1,
  AWNING: 2,
  FAN_BLADE: 3,
  LITTER: 4,
  BIRD: 5,
} as const;

export interface EnvMotionStats {
  activeCells: number;
  opaqueVertices: number;
  opaqueTriangles: number;
  steamPuffs: number;
  bubble: SimulationBubbleCounts;
}

interface SteamVentSpec {
  x: number;
  y: number;
  z: number;
  height: number;
  baseRadius: number;
  maxRadius: number;
  opacity: number;
  isRooftop: boolean;
  seed: number;
}

interface CellEnvChunk {
  key: string;
  cx: number;
  cz: number;
  positions: Float32Array;
  normals: Float32Array;
  colors: Float32Array;
  animData: Float32Array;
  pivots: Float32Array;
  vertexCount: number;
  steamVents: SteamVentSpec[];
}

const MAX_OPAQUE_VERTS = 90000;
const MAX_STEAM_PUFFS = 1200;
const STEAM_PUFFS_PER_VENT = 5;

interface BannerPalette {
  field: number;
  border: number;
  stripe: number;
  accent: number;
}

const BANNER_PALETTES: readonly BannerPalette[] = [
  { field: 0x1d365c, border: 0x13223b, stripe: 0xc2b69c, accent: 0xb58d3d }, // Lincoln Center navy & gold
  { field: 0x7d232f, border: 0x54151e, stripe: 0xc9bfa8, accent: 0xc29b48 }, // Fifth Ave crimson & cream
  { field: 0x244a3d, border: 0x173028, stripe: 0xc6bba4, accent: 0xb08a41 }, // Bryant Park forest & parchment
  { field: 0x2e3540, border: 0x1e232b, stripe: 0xbab3a3, accent: 0xb5843a }, // Midtown slate & brass
  { field: 0x5c2432, border: 0x3b1620, stripe: 0xc7bba6, accent: 0xc09b4a }, // Museum burgundy & ivory
];

const FLAG_COLORS = BANNER_PALETTES.map((p) => p.field);

const AWNING_COLORS = [
  0x244239, // Deep forest green
  0x702725, // Classic burgundy
  0x1c314c, // Navy canvas
  0x363432, // Charcoal slate
  0x614626, // Warm bronze tan
];

const LITTER_COLORS = [
  0xd9d4c7, // Newspaper scrap
  0xc8c0ae, // Aged kraft paper
  0xe4e0d4, // Crisp receipt/flyer
  0xa98d66, // Dry autumn leaf
];

class GeometryWriter {
  private pos: number[] = [];
  private norm: number[] = [];
  private col: number[] = [];
  private anim: number[] = [];
  private piv: number[] = [];
  private readonly tmpColor = new THREE.Color();

  pushVertex(
    x: number,
    y: number,
    z: number,
    nx: number,
    ny: number,
    nz: number,
    r: number,
    g: number,
    b: number,
    kind: number,
    param: number,
    seed: number,
    span: number,
    px: number,
    py: number,
    pz: number,
  ): void {
    this.pos.push(x, y, z);
    this.norm.push(nx, ny, nz);
    this.col.push(r, g, b);
    this.anim.push(kind, param, seed, span);
    this.piv.push(px, py, pz);
  }

  pushTri(
    ax: number, ay: number, az: number,
    bx: number, by: number, bz: number,
    cx: number, cy: number, cz: number,
    hex: number,
    kind: number,
    pa: number, pb: number, pc: number,
    seed: number,
    span: number,
    px: number, py: number, pz: number,
    shadeA = 1.0,
    shadeB = 1.0,
    shadeC = 1.0,
  ): void {
    const ux = bx - ax;
    const uy = by - ay;
    const uz = bz - az;
    const vx = cx - ax;
    const vy = cy - ay;
    const vz = cz - az;
    let nx = uy * vz - uz * vy;
    let ny = uz * vx - ux * vz;
    let nz = ux * vy - uy * vx;
    const len = Math.hypot(nx, ny, nz) || 1;
    nx /= len;
    ny /= len;
    nz /= len;
    this.tmpColor.setHex(hex);
    const cr = this.tmpColor.r;
    const cg = this.tmpColor.g;
    const cb = this.tmpColor.b;
    this.pushVertex(ax, ay, az, nx, ny, nz, cr * shadeA, cg * shadeA, cb * shadeA, kind, pa, seed, span, px, py, pz);
    this.pushVertex(bx, by, bz, nx, ny, nz, cr * shadeB, cg * shadeB, cb * shadeB, kind, pb, seed, span, px, py, pz);
    this.pushVertex(cx, cy, cz, nx, ny, nz, cr * shadeC, cg * shadeC, cb * shadeC, kind, pc, seed, span, px, py, pz);
  }

  pushBox(
    cx: number,
    cy: number,
    cz: number,
    w: number,
    h: number,
    d: number,
    hex: number,
    kind: number,
    seed: number,
    px: number,
    py: number,
    pz: number,
  ): void {
    const hw = w * 0.5;
    const hh = h * 0.5;
    const hd = d * 0.5;
    const x0 = cx - hw, x1 = cx + hw;
    const y0 = cy - hh, y1 = cy + hh;
    const z0 = cz - hd, z1 = cz + hd;
    const q = (
      ax: number, ay: number, az: number,
      bx: number, by: number, bz: number,
      ex: number, ey: number, ez: number,
      fx: number, fy: number, fz: number,
      shade = 1.0,
    ) => {
      this.pushTri(ax, ay, az, bx, by, bz, ex, ey, ez, hex, kind, 0, 0, 0, seed, 1, px, py, pz, shade, shade, shade);
      this.pushTri(ax, ay, az, ex, ey, ez, fx, fy, fz, hex, kind, 0, 0, 0, seed, 1, px, py, pz, shade, shade, shade);
    };
    // Skip bottom (-Y) face on grounded static boxes.
    q(x0, y0, z1, x1, y0, z1, x1, y1, z1, x0, y1, z1, 0.95);
    q(x1, y0, z0, x0, y0, z0, x0, y1, z0, x1, y1, z0, 0.90);
    q(x1, y0, z1, x1, y0, z0, x1, y1, z0, x1, y1, z1, 0.92);
    q(x0, y0, z0, x0, y0, z1, x0, y1, z1, x0, y1, z0, 0.88);
    q(x0, y1, z1, x1, y1, z1, x1, y1, z0, x0, y1, z0, 1.05);
  }

  /** Builds a hollow square/octagonal exhaust fan shroud ring centered at `(cx, baseY, cz)`. */
  pushFanShroud(cx: number, baseY: number, cz: number, radius: number, height: number, hex: number, seed: number): void {
    const segs = 8;
    const rOut = radius;
    const rIn = radius * 0.82;
    const y0 = baseY;
    const y1 = baseY + height;
    for (let i = 0; i < segs; i++) {
      const a0 = (i / segs) * Math.PI * 2;
      const a1 = ((i + 1) / segs) * Math.PI * 2;
      const c0 = Math.cos(a0), s0 = Math.sin(a0);
      const c1 = Math.cos(a1), s1 = Math.sin(a1);
      // Outer skirt
      this.pushTri(
        cx + c0 * rOut, y0, cz + s0 * rOut,
        cx + c1 * rOut, y0, cz + s1 * rOut,
        cx + c1 * rOut, y1, cz + s1 * rOut,
        hex, ENV_ANIM_KIND.STATIC, 0, 0, 0, seed, 1, cx, y0, cz, 0.78, 0.78, 0.95,
      );
      this.pushTri(
        cx + c0 * rOut, y0, cz + s0 * rOut,
        cx + c1 * rOut, y1, cz + s1 * rOut,
        cx + c0 * rOut, y1, cz + s0 * rOut,
        hex, ENV_ANIM_KIND.STATIC, 0, 0, 0, seed, 1, cx, y0, cz, 0.78, 0.95, 0.95,
      );
      // Top rim bevel
      this.pushTri(
        cx + c0 * rOut, y1, cz + s0 * rOut,
        cx + c1 * rOut, y1, cz + s1 * rOut,
        cx + c1 * rIn, y1, cz + s1 * rIn,
        hex, ENV_ANIM_KIND.STATIC, 0, 0, 0, seed, 1, cx, y0, cz, 1.0, 1.0, 0.82,
      );
      this.pushTri(
        cx + c0 * rOut, y1, cz + s0 * rOut,
        cx + c1 * rIn, y1, cz + s1 * rIn,
        cx + c0 * rIn, y1, cz + s0 * rIn,
        hex, ENV_ANIM_KIND.STATIC, 0, 0, 0, seed, 1, cx, y0, cz, 1.0, 0.82, 0.82,
      );
    }
    // Dark recessed interior floor disk so sky never peeks through the duct
    for (let i = 0; i < segs; i++) {
      const a0 = (i / segs) * Math.PI * 2;
      const a1 = ((i + 1) / segs) * Math.PI * 2;
      this.pushTri(
        cx, y0 + 0.05, cz,
        cx + Math.cos(a1) * rIn, y0 + 0.05, cz + Math.sin(a1) * rIn,
        cx + Math.cos(a0) * rIn, y0 + 0.05, cz + Math.sin(a0) * rIn,
        0x14171a, ENV_ANIM_KIND.STATIC, 0, 0, 0, seed, 1, cx, y0, cz, 0.6, 0.6, 0.6,
      );
    }
  }

  /** Builds 4 pitched metal fan blades centered at `(cx, bladeY, cz)`. */
  pushFanBlades(cx: number, bladeY: number, cz: number, radius: number, speed: number, seed: number): void {
    const bladeCount = 4;
    const hex = 0x3b4046;
    const hubR = radius * 0.22;
    const tipR = radius * 0.78;
    const halfW = radius * 0.14;
    const pitch = 0.07;
    for (let i = 0; i < bladeCount; i++) {
      const a = (i / bladeCount) * Math.PI * 2;
      const dx = Math.cos(a);
      const dz = Math.sin(a);
      const px = -dz;
      const pz = dx;
      const ax = cx + dx * hubR + px * halfW * 0.65;
      const az = cz + dz * hubR + pz * halfW * 0.65;
      const bx = cx + dx * hubR - px * halfW * 0.65;
      const bz = cz + dz * hubR - pz * halfW * 0.65;
      const ex = cx + dx * tipR - px * halfW;
      const ez = cz + dz * tipR - pz * halfW;
      const fx = cx + dx * tipR + px * halfW;
      const fz = cz + dz * tipR + pz * halfW;
      this.pushTri(ax, bladeY - pitch, az, bx, bladeY + pitch, bz, ex, bladeY + pitch, ez, hex, ENV_ANIM_KIND.FAN_BLADE, speed, speed, speed, seed, radius, cx, bladeY, cz, 0.85, 0.95, 1.05);
      this.pushTri(ax, bladeY - pitch, az, ex, bladeY + pitch, ez, fx, bladeY - pitch, fz, hex, ENV_ANIM_KIND.FAN_BLADE, speed, speed, speed, seed, radius, cx, bladeY, cz, 0.85, 1.05, 0.95);
    }
  }

  /**
   * Builds a well-mounted NYC banner bracket + subdivided folded fabric banner
   * with classic border/stripe/emblem vertex-color design and restrained wind motion.
   */
  pushFlagAssembly(
    baseX: number,
    baseY: number,
    baseZ: number,
    yaw: number,
    poleHeight: number,
    flagW: number,
    flagH: number,
    hex: number,
    seed: number,
    wallMounted: boolean,
  ): void {
    const dirX = Math.cos(yaw);
    const dirZ = Math.sin(yaw);
    const perpX = -dirZ;
    const perpZ = dirX;
    const palette =
      BANNER_PALETTES.find((p) => p.field === hex) ??
      BANNER_PALETTES[Math.floor(seed * BANNER_PALETTES.length) % BANNER_PALETTES.length];

    if (wallMounted) {
      // Flush wrought-iron wall escutcheon plate + clean horizontal upper/lower crossbars
      // with forged collars and finial caps (zero awkward diagonal pole).
      const plateH = flagH + 0.34;
      const topY = baseY + 0.04;
      const botY = topY - flagH - 0.14;
      const midY = (topY + botY) * 0.5;
      const armLen = poleHeight * 0.88;
      const axisX = Math.abs(dirX) > 0.5;

      // Wall mounting plate
      this.pushBox(baseX + dirX * 0.03, midY, baseZ + dirZ * 0.03, axisX ? 0.05 : 0.14, plateH, axisX ? 0.14 : 0.05, 0x22262b, ENV_ANIM_KIND.STATIC, seed, baseX, midY, baseZ);
      // Forged wall collars
      this.pushBox(baseX + dirX * 0.06, topY, baseZ + dirZ * 0.06, axisX ? 0.08 : 0.18, 0.12, axisX ? 0.18 : 0.08, 0x2e3338, ENV_ANIM_KIND.STATIC, seed, baseX, topY, baseZ);
      this.pushBox(baseX + dirX * 0.06, botY, baseZ + dirZ * 0.06, axisX ? 0.08 : 0.18, 0.12, axisX ? 0.18 : 0.08, 0x2e3338, ENV_ANIM_KIND.STATIC, seed, baseX, botY, baseZ);
      // Upper horizontal crossbar + finial cap
      this.pushBox(baseX + dirX * (armLen * 0.5), topY, baseZ + dirZ * (armLen * 0.5), axisX ? armLen : 0.05, 0.05, axisX ? 0.05 : armLen, 0x353b42, ENV_ANIM_KIND.STATIC, seed, baseX, topY, baseZ);
      this.pushBox(baseX + dirX * (armLen + 0.04), topY, baseZ + dirZ * (armLen + 0.04), 0.08, 0.08, 0.08, 0x8f7438, ENV_ANIM_KIND.STATIC, seed, baseX, topY, baseZ);
      // Lower horizontal stabilizer rod + finial cap
      this.pushBox(baseX + dirX * (armLen * 0.5), botY, baseZ + dirZ * (armLen * 0.5), axisX ? armLen : 0.04, 0.04, axisX ? 0.04 : armLen, 0x353b42, ENV_ANIM_KIND.STATIC, seed, baseX, botY, baseZ);
      this.pushBox(baseX + dirX * (armLen + 0.03), botY, baseZ + dirZ * (armLen + 0.03), 0.065, 0.065, 0.065, 0x8f7438, ENV_ANIM_KIND.STATIC, seed, baseX, botY, baseZ);

      // Subdivided vertical banner cloth with restrained folds + crisp NYC pattern.
      const segsU = 6;
      const segsV = 6;
      const spanStart = 0.22;
      const spanEnd = armLen - 0.08;
      const anchorX = baseX + dirX * ((spanStart + spanEnd) * 0.5);
      const anchorY = topY - 0.03;
      const anchorZ = baseZ + dirZ * ((spanStart + spanEnd) * 0.5);

      const sampleColor = (u: number, v: number): number => {
        if (u < 0.14 || u > 0.86 || v < 0.08 || v > 0.92) return palette.border;
        if ((v > 0.16 && v < 0.23) || (v > 0.77 && v < 0.84)) return palette.stripe;
        const dx = (u - 0.5) * 1.1;
        const dy = (v - 0.5) * 1.5;
        if (Math.abs(dx) + Math.abs(dy) < 0.28) return palette.accent;
        return palette.field;
      };
      const samplePt = (u: number, v: number): [number, number, number] => {
        const d = spanStart + u * (spanEnd - spanStart);
        const fold = Math.sin(u * Math.PI * 2.5) * 0.028 * Math.sin(v * Math.PI);
        return [
          baseX + dirX * d + perpX * fold,
          anchorY - v * flagH,
          baseZ + dirZ * d + perpZ * fold,
        ];
      };

      for (let iu = 0; iu < segsU; iu++) {
        const u0 = iu / segsU;
        const u1 = (iu + 1) / segsU;
        for (let iv = 0; iv < segsV; iv++) {
          const v0 = iv / segsV;
          const v1 = (iv + 1) / segsV;
          const p00 = samplePt(u0, v0);
          const p10 = samplePt(u1, v0);
          const p11 = samplePt(u1, v1);
          const p01 = samplePt(u0, v1);
          const col = sampleColor((u0 + u1) * 0.5, (v0 + v1) * 0.5);
          const sh0 = 0.96 - v0 * 0.10 + Math.sin(u0 * Math.PI * 2.5) * 0.06;
          const sh1 = 0.96 - v1 * 0.10 + Math.sin(u1 * Math.PI * 2.5) * 0.06;
          // Pinned gently along top and bottom bars (max sway in middle belly).
          const w0 = Math.sin(v0 * Math.PI) * 0.55;
          const w1 = Math.sin(v1 * Math.PI) * 0.55;
          this.pushTri(p00[0], p00[1], p00[2], p10[0], p10[1], p10[2], p11[0], p11[1], p11[2], col, ENV_ANIM_KIND.FLAG, w0, w0, w1, seed, flagW, anchorX, anchorY, anchorZ, sh0, sh0, sh1);
          this.pushTri(p00[0], p00[1], p00[2], p11[0], p11[1], p11[2], p01[0], p01[1], p01[2], col, ENV_ANIM_KIND.FLAG, w0, w1, w1, seed, flagW, anchorX, anchorY, anchorZ, sh0, sh1, sh1);
        }
      }
      return;
    }

    // Rooftop flagpole: stepped cast-iron flange base, slender mast, brass finial ball, halyard collar.
    this.pushBox(baseX, baseY + 0.09, baseZ, 0.44, 0.18, 0.44, 0x2c3036, ENV_ANIM_KIND.STATIC, seed, baseX, baseY, baseZ);
    this.pushBox(baseX, baseY + 0.24, baseZ, 0.26, 0.14, 0.26, 0x3b4047, ENV_ANIM_KIND.STATIC, seed, baseX, baseY, baseZ);
    this.pushBox(baseX, baseY + poleHeight * 0.5, baseZ, 0.075, poleHeight, 0.075, 0x737b85, ENV_ANIM_KIND.STATIC, seed, baseX, baseY, baseZ);
    this.pushBox(baseX, baseY + poleHeight + 0.08, baseZ, 0.14, 0.14, 0.14, 0xb89444, ENV_ANIM_KIND.STATIC, seed, baseX, baseY + poleHeight, baseZ);

    const segsX = 6;
    const segsY = 4;
    const anchorX = baseX;
    const anchorY = baseY + poleHeight - flagH * 0.54;
    const anchorZ = baseZ;

    // Classic designed tri-band rooftop flag pinned cleanly at mast (u = 0).
    for (let ix = 0; ix < segsX; ix++) {
      const u0 = ix / segsX;
      const u1 = (ix + 1) / segsX;
      const um = (u0 + u1) * 0.5;
      for (let iy = 0; iy < segsY; iy++) {
        const v0 = iy / segsY;
        const v1 = (iy + 1) / segsY;
        const vm = (v0 + v1) * 0.5;
        const f0 = Math.sin(u0 * Math.PI * 2.0) * 0.04 * u0;
        const f1 = Math.sin(u1 * Math.PI * 2.0) * 0.04 * u1;
        const y0 = anchorY + (v0 - 0.5) * flagH;
        const y1 = anchorY + (v1 - 0.5) * flagH;
        const p0x = anchorX + dirX * (u0 * flagW) + perpX * f0;
        const p0z = anchorZ + dirZ * (u0 * flagW) + perpZ * f0;
        const p1x = anchorX + dirX * (u1 * flagW) + perpX * f1;
        const p1z = anchorZ + dirZ * (u1 * flagW) + perpZ * f1;
        const col =
          um < 0.34
            ? palette.field
            : um < 0.66
              ? palette.stripe
              : palette.accent;
        const sh0 = 0.90 + u0 * 0.12 + (vm > 0.4 && vm < 0.6 ? 0.04 : 0);
        const sh1 = 0.90 + u1 * 0.12 + (vm > 0.4 && vm < 0.6 ? 0.04 : 0);
        this.pushTri(p0x, y0, p0z, p1x, y0, p1z, p1x, y1, p1z, col, ENV_ANIM_KIND.FLAG, u0, u1, u1, seed, flagW, anchorX, anchorY, anchorZ, sh0, sh1, sh1);
        this.pushTri(p0x, y0, p0z, p1x, y1, p1z, p0x, y1, p0z, col, ENV_ANIM_KIND.FLAG, u0, u1, u0, seed, flagW, anchorX, anchorY, anchorZ, sh0, sh1, sh0);
      }
    }
  }

  /** Builds a sleek wrought-iron wall bracket with a bordered, folded hanging storefront pennant. */
  pushAwningValance(cx: number, topY: number, cz: number, length: number, dropH: number, outX: number, outZ: number, hex: number, seed: number): void {
    const axisX = Math.abs(outZ) > 0.5;
    const w = axisX ? 0.05 : length;
    const d = axisX ? length : 0.05;
    const perpX = -outZ;
    const perpZ = outX;
    const midX = cx + outX * (length * 0.5);
    const midZ = cz + outZ * (length * 0.5);
    const palette =
      BANNER_PALETTES.find((p) => p.field === hex) ??
      BANNER_PALETTES[Math.floor(seed * BANNER_PALETTES.length) % BANNER_PALETTES.length];

    // Forged wall plate, horizontal rod, and brass finial tip.
    this.pushBox(cx + outX * 0.03, topY - 0.02, cz + outZ * 0.03, axisX ? 0.14 : 0.06, 0.22, axisX ? 0.06 : 0.14, 0x22262b, ENV_ANIM_KIND.STATIC, seed, cx, topY, cz);
    this.pushBox(midX, topY, midZ, w, 0.045, d, 0x31363c, ENV_ANIM_KIND.STATIC, seed, cx, topY, cz);
    this.pushBox(cx + outX * (length + 0.03), topY, cz + outZ * (length + 0.03), 0.07, 0.07, 0.07, 0x9c7f3f, ENV_ANIM_KIND.STATIC, seed, cx, topY, cz);

    // Subdivided designed hanging pennant with vertical folds & gentle swallowtail notch.
    const segsU = 4;
    const segsV = 3;
    const dStart = 0.14;
    const dEnd = length - 0.07;
    const pt = (u: number, v: number): [number, number, number] => {
      const dist = dStart + u * (dEnd - dStart);
      const notch = v > 0.7 ? (1 - Math.abs(u - 0.5) * 2) * 0.10 * ((v - 0.7) / 0.3) : 0;
      const fold = Math.sin(u * Math.PI * 2.0) * 0.014 * v;
      return [
        cx + outX * dist + perpX * fold,
        topY - 0.03 - v * dropH + notch,
        cz + outZ * dist + perpZ * fold,
      ];
    };
    for (let iu = 0; iu < segsU; iu++) {
      const u0 = iu / segsU;
      const u1 = (iu + 1) / segsU;
      const um = (u0 + u1) * 0.5;
      for (let iv = 0; iv < segsV; iv++) {
        const v0 = iv / segsV;
        const v1 = (iv + 1) / segsV;
        const vm = (v0 + v1) * 0.5;
        const col =
          um < 0.25 || um > 0.75 || vm > 0.75
            ? palette.border
            : vm < 0.35
              ? palette.stripe
              : palette.field;
        const p00 = pt(u0, v0);
        const p10 = pt(u1, v0);
        const p11 = pt(u1, v1);
        const p01 = pt(u0, v1);
        const sh0 = 0.98 - v0 * 0.12;
        const sh1 = 0.98 - v1 * 0.12;
        this.pushTri(p00[0], p00[1], p00[2], p10[0], p10[1], p10[2], p11[0], p11[1], p11[2], col, ENV_ANIM_KIND.AWNING, v0, v0, v1, seed, length, cx, topY, cz, sh0, sh0, sh1);
        this.pushTri(p00[0], p00[1], p00[2], p11[0], p11[1], p11[2], p01[0], p01[1], p01[2], col, ENV_ANIM_KIND.AWNING, v0, v1, v1, seed, length, cx, topY, cz, sh0, sh1, sh1);
      }
    }
  }

  /** Builds one small folded-paper litter scrap drifting above the sidewalk/gutter. */
  pushLitterScrap(cx: number, cy: number, cz: number, size: number, hex: number, seed: number): void {
    const h = size * 0.5;
    const fold = size * 0.14;
    this.pushTri(cx - h, cy, cz - h * 0.7, cx + h, cy + fold, cz - h * 0.5, cx + h * 0.8, cy, cz + h * 0.7, hex, ENV_ANIM_KIND.LITTER, 0, 1, 1, seed, size, cx, cy, cz, 0.96, 1.05, 0.90);
    this.pushTri(cx - h, cy, cz - h * 0.7, cx + h * 0.8, cy, cz + h * 0.7, cx - h * 0.85, cy + fold, cz + h * 0.65, hex, ENV_ANIM_KIND.LITTER, 0, 1, 0, seed, size, cx, cy, cz, 0.96, 0.90, 1.02);
  }

  /** Builds one crisp low-poly V-winged bird silhouette orbiting `(ox, oy, oz)`. */
  pushBird(ox: number, oy: number, oz: number, span: number, orbitRadius: number, seed: number): void {
    const hex = seed > 0.6 ? 0x26292e : 0x3b4048;
    const bodyLen = span * 0.42;
    const halfSpan = span * 0.5;
    // Left wing (param = -1 at tip, 0 at body)
    this.pushTri(ox, oy, oz + bodyLen * 0.5, ox - halfSpan, oy + 0.04, oz - bodyLen * 0.12, ox, oy, oz - bodyLen * 0.45, hex, ENV_ANIM_KIND.BIRD, 0, -1, 0, seed, orbitRadius, ox, oy, oz, 1.0, 0.82, 0.92);
    // Right wing (param = +1 at tip, 0 at body)
    this.pushTri(ox, oy, oz + bodyLen * 0.5, ox, oy, oz - bodyLen * 0.45, ox + halfSpan, oy + 0.04, oz - bodyLen * 0.12, hex, ENV_ANIM_KIND.BIRD, 0, 0, 1, seed, orbitRadius, ox, oy, oz, 1.0, 0.92, 0.82);
  }

  toChunk(key: string, cx: number, cz: number, steamVents: SteamVentSpec[]): CellEnvChunk {
    return {
      key,
      cx,
      cz,
      positions: new Float32Array(this.pos),
      normals: new Float32Array(this.norm),
      colors: new Float32Array(this.col),
      animData: new Float32Array(this.anim),
      pivots: new Float32Array(this.piv),
      vertexCount: this.pos.length / 3,
      steamVents,
    };
  }
}

/**
 * Generates deterministic, architecturally grounded environmental animation
 * props for one city cell, synced directly to `computeTierLayout()` and
 * `STREET_ELEVATION` so no props float or clip.
 */
export function buildCellEnvironmentalChunk(
  cell: CityCellData,
  config: CityConfig,
): CellEnvChunk {
  const writer = new GeometryWriter();
  const steamVents: SteamVentSpec[] = [];
  const rand = createSeededRandom(cell.building.seed ^ 0x9e3779b9);
  const cx = cell.centerX;
  const cz = cell.centerZ;
  const halfBldg = config.buildingSize * 0.5;
  const swY = STREET_ELEVATION.sidewalkHeight;
  const curb = halfBldg + STREET_ELEVATION.sidewalkWidth;

  // 1. Drifting street litter (subtle sidewalk/gutter scraps in both building and park cells).
  const litterCount = cell.isPark ? 3 : 5;
  for (let i = 0; i < litterCount; i++) {
    const side = Math.floor(rand() * 4);
    const along = (rand() * 2 - 1) * (curb - 2.2);
    const offset = curb - 0.55 - rand() * 0.7;
    const lx = side === 0 ? cx + along : side === 1 ? cx + along : side === 2 ? cx + offset : cx - offset;
    const lz = side === 0 ? cz + offset : side === 1 ? cz - offset : side === 2 ? cz + along : cz + along;
    const hex = LITTER_COLORS[Math.floor(rand() * LITTER_COLORS.length) % LITTER_COLORS.length];
    writer.pushLitterScrap(lx, swY + 0.08 + rand() * 0.14, lz, 0.16 + rand() * 0.08, hex, rand());
  }

  // 2. Street-level manhole/grate steam vent on ~68% of cells (grounded at curb/roadway).
  if (rand() < 0.68) {
    const side = Math.floor(rand() * 4);
    const along = (rand() * 2 - 1) * (curb - 4.5);
    const roadOffset = curb + 0.85;
    const sx = side === 0 ? cx + along : side === 1 ? cx + along : side === 2 ? cx + roadOffset : cx - roadOffset;
    const sz = side === 0 ? cz + roadOffset : side === 1 ? cz - roadOffset : side === 2 ? cz + along : cz + along;
    steamVents.push({
      x: sx,
      y: STREET_ELEVATION.roadY + 0.06,
      z: sz,
      height: 3.6 + rand() * 2.4,
      baseRadius: 0.38,
      maxRadius: 2.35 + rand() * 0.85,
      opacity: 0.30 + rand() * 0.10,
      isRooftop: false,
      seed: rand(),
    });
  }

  if (cell.isPark) {
    // Occasional soaring pigeons wheeling over parks.
    if (rand() < 0.65) {
      const birdCount = 3 + Math.floor(rand() * 2);
      const baseAlt = 14 + rand() * 14;
      for (let i = 0; i < birdCount; i++) {
        writer.pushBird(cx, baseAlt + (rand() - 0.5) * 4, cz, 0.72 + rand() * 0.22, 9 + rand() * 7, rand());
      }
    }
    return writer.toChunk(cell.key, cell.cx, cell.cz, steamVents);
  }

  const layout = computeTierLayout(cell.building);
  const topTier = layout.shaftTiers[layout.shaftTiers.length - 1];
  const roofY = layout.totalHeight + 0.02;
  const topW = topTier.widthBays * METRIC.bayWidth;
  const topD = topTier.depthBays * METRIC.bayWidth;
  const topX = cx + topTier.offsetX;
  const topZ = cz + topTier.offsetZ;

  // 3. Rooftop exhaust fan assembly (shroud + spinning GPU blades), offset safely from center bulkhead.
  const fanR = 0.62 + rand() * 0.22;
  const fanCornerX = topX + (rand() < 0.5 ? -1 : 1) * Math.max(1.8, topW * 0.28);
  const fanCornerZ = topZ + (rand() < 0.5 ? -1 : 1) * Math.max(1.8, topD * 0.28);
  writer.pushFanShroud(fanCornerX, roofY, fanCornerZ, fanR, 0.42, 0x3b3f45, rand());
  writer.pushFanBlades(fanCornerX, roofY + 0.30, fanCornerZ, fanR, 2.2 + rand() * 2.4, rand());

  // 4. Rooftop steam exhaust stack on ~30% of buildings (opposite corner from fan).
  if (rand() < 0.30) {
    const stackX = topX - (fanCornerX - topX) * 0.85;
    const stackZ = topZ - (fanCornerZ - topZ) * 0.85;
    writer.pushBox(stackX, roofY + 0.45, stackZ, 0.52, 0.90, 0.52, 0x4b4f55, ENV_ANIM_KIND.STATIC, rand(), stackX, roofY, stackZ);
    steamVents.push({
      x: stackX,
      y: roofY + 0.94,
      z: stackZ,
      height: 5.5 + rand() * 3.5,
      baseRadius: 0.32,
      maxRadius: 3.1 + rand() * 1.1,
      opacity: 0.20 + rand() * 0.08,
      isRooftop: true,
      seed: rand(),
    });
  }

  // 5. Fluttering flags: facade vertical banner on Art Deco / Beaux-Arts ground-upper transition, or rooftop mast.
  if (rand() < 0.58) {
    const flagHex = FLAG_COLORS[Math.floor(rand() * FLAG_COLORS.length) % FLAG_COLORS.length];
    if (rand() < 0.52 && cell.building.style !== 'international') {
      // Wall-mounted banner projecting outward from second-story facade
      const side = Math.floor(rand() * 4);
      const yaw = side === 0 ? 0 : side === 1 ? Math.PI : side === 2 ? Math.PI * 0.5 : -Math.PI * 0.5;
      const along = (Math.floor(rand() * 3) - 1) * METRIC.bayWidth;
      const wallY = METRIC.baseFloorHeight + 2.4;
      const bx = side === 0 ? cx + halfBldg + 0.02 : side === 1 ? cx - halfBldg - 0.02 : cx + along;
      const bz = side === 2 ? cz + halfBldg + 0.02 : side === 3 ? cz - halfBldg - 0.02 : cz + along;
      writer.pushFlagAssembly(bx, wallY, bz, yaw, 1.55, 0.95, 1.95, flagHex, rand(), true);
    } else {
      // Rooftop flagpole anchored cleanly on the top parapet deck
      const poleX = topX + (rand() < 0.5 ? -1 : 1) * Math.max(1.2, topW * 0.36);
      const poleZ = topZ + (rand() < 0.5 ? -1 : 1) * Math.max(1.2, topD * 0.36);
      writer.pushFlagAssembly(poleX, roofY, poleZ, rand() * Math.PI * 2, 4.4 + rand() * 1.4, 1.85, 1.15, flagHex, rand(), false);
    }
  }

  // 6. Bracketed swaying storefront banners anchored directly to masonry piers (strictly outward normal).
  const bannerCount = 2;
  for (let i = 0; i < bannerCount; i++) {
    if (rand() > 0.45) continue;
    const side = (i * 2 + Math.floor(rand() * 2)) % 4;
    const pierOffset = (Math.floor(rand() * 2) === 0 ? -1 : 1) * METRIC.bayWidth;
    const wallHalf = halfBldg + 0.02;
    const outX = side === 2 ? 1 : side === 3 ? -1 : 0;
    const outZ = side === 0 ? 1 : side === 1 ? -1 : 0;
    const ax = side === 0 || side === 1 ? cx + pierOffset : cx + outX * wallHalf;
    const az = side === 0 || side === 1 ? cz + outZ * wallHalf : cz + pierOffset;
    const hex = AWNING_COLORS[Math.floor(rand() * AWNING_COLORS.length) % AWNING_COLORS.length];
    writer.pushAwningValance(ax, 3.85, az, 0.85, 0.52, outX, outZ, hex, rand());
  }

  // 7. Occasional soaring bird flocks wheeling above mid/high-rise rooftops.
  if (rand() < 0.22) {
    const flockSize = 2 + Math.floor(rand() * 3);
    const orbitAlt = Math.max(28, roofY + 8 + rand() * 18);
    for (let i = 0; i < flockSize; i++) {
      writer.pushBird(topX, orbitAlt + (rand() - 0.5) * 4.5, topZ, 0.78 + rand() * 0.24, 14 + rand() * 12, rand());
    }
  }

  return writer.toChunk(cell.key, cell.cx, cell.cz, steamVents);
}

const OPAQUE_VERTEX_SHADER = /* glsl */ `
  attribute vec4 aAnimData;
  attribute vec3 aPivot;

  uniform float uTime;
  uniform float uWindStrength;
  uniform vec2 uWindDir;
  uniform float uFlagsEnabled;
  uniform float uAwningsEnabled;
  uniform float uFansEnabled;
  uniform float uLitterEnabled;
  uniform float uLitterDensity;
  uniform float uBirdsEnabled;
  uniform float uBirdDensity;
  uniform float uNearRadius;
  uniform float uMidRadius;
  uniform float uFarRadius;
  uniform vec3 uGameplayCameraPos;

  varying vec3 vColor;
  varying vec3 vWorldNormal;
  varying vec3 vWorldPos;
  varying float vFogDepth;
  varying float vEnvAlpha;

  void main() {
    vColor = color;
    vEnvAlpha = 1.0;
    vec3 pos = position;
    vec3 norm = normal;

    float kind = aAnimData.x;
    float param = aAnimData.y;
    float seed = aAnimData.z;
    float span = aAnimData.w;

    float dist = length(aPivot - uGameplayCameraPos);
    float activeMask = 1.0 - smoothstep(uFarRadius - 20.0, uFarRadius + 10.0, dist);
    float nearMask = 1.0 - smoothstep(uNearRadius, uMidRadius, dist);
    float wind = max(0.05, uWindStrength);

    // 1 = Fluttering flag / mounted banner cloth (restrained architectural ripple)
    if (kind > 0.5 && kind < 1.5) {
      if (uFlagsEnabled > 0.5 && activeMask > 0.001) {
        float phase = seed * 6.2831853;
        float gust = 0.65 + 0.35 * sin(uTime * 0.55 + phase * 1.7);
        float w1 = sin(uTime * (4.2 + seed * 1.4) - param * 5.2 + phase);
        float w2 = sin(uTime * (8.1 + seed * 1.8) - param * 9.0 + phase * 2.3) * nearMask;
        float amp = param * param * (0.045 + 0.055 * wind) * gust * activeMask;
        vec2 perp = vec2(-uWindDir.y, uWindDir.x);
        float disp = (w1 + 0.30 * w2) * amp;
        pos.xz += perp * disp;
        pos.y += sin(uTime * 3.1 - param * 2.6 + phase) * amp * 0.12;
      }
    }
    // 2 = Swaying storefront awning valance
    else if (kind > 1.5 && kind < 2.5) {
      if (uAwningsEnabled > 0.5 && activeMask > 0.001) {
        float phase = seed * 6.2831853;
        float sway = sin(uTime * (2.6 + seed * 1.1) + pos.x * 0.8 + pos.z * 0.8 + phase);
        float gust = 0.6 + 0.4 * sin(uTime * 0.45 + phase);
        float amp = param * (0.025 + 0.035 * wind) * gust * (0.4 + 0.6 * nearMask) * activeMask;
        pos.xz += uWindDir * sway * amp;
        pos.y += abs(sway) * amp * 0.25;
      }
    }
    // 3 = Rotating ventilation fan blades
    else if (kind > 2.5 && kind < 3.5) {
      float speed = (uFansEnabled > 0.5 && activeMask > 0.001) ? param * (0.65 + 0.35 * wind) : 0.0;
      float angle = uTime * speed + seed * 6.2831853;
      float cs = cos(angle);
      float sn = sin(angle);
      vec2 rel = pos.xz - aPivot.xz;
      pos.x = aPivot.x + rel.x * cs - rel.y * sn;
      pos.z = aPivot.z + rel.x * sn + rel.y * cs;
      vec2 rn = norm.xz;
      norm.x = rn.x * cs - rn.y * sn;
      norm.z = rn.x * sn + rn.y * cs;
    }
    // 4 = Drifting street litter (full rigid silhouette with GPU dithered distance fade)
    else if (kind > 3.5 && kind < 4.5) {
      float litterActive = step(seed, uLitterDensity) * uLitterEnabled;
      float litterAlpha = litterActive * (1.0 - smoothstep(uMidRadius * 0.72, uMidRadius, dist));
      vEnvAlpha = litterAlpha;
      if (litterAlpha <= 0.001) {
        pos = aPivot;
      } else {
        float t = uTime * (0.38 + seed * 0.22) * (0.6 + 0.5 * wind) + seed * 6.2831853;
        vec3 rel = pos - aPivot;
        // Tumbling local spin
        float spin = t * 3.1;
        float c1 = cos(spin), s1 = sin(spin);
        float rx = rel.x * c1 - rel.z * s1;
        float rz = rel.x * s1 + rel.z * c1;
        float pitch = sin(t * 2.3 + seed * 4.0) * 0.65 * nearMask;
        float cp = cos(pitch), sp = sin(pitch);
        rel.x = rx;
        rel.y = rel.y * cp - rz * sp;
        rel.z = rel.y * sp + rz * cp;
        // Gentle street-canyon eddy curl
        vec3 drift = vec3(
          sin(t * 0.9) * 1.35 + uWindDir.x * sin(t * 0.35) * 1.2,
          abs(sin(t * 1.25)) * (0.28 + 0.25 * wind) * litterActive,
          cos(t * 0.75) * 1.35 + uWindDir.y * sin(t * 0.35) * 1.2
        );
        pos = aPivot + rel + drift;
      }
    }
    // 5 = Soaring rooftop birds (full rigid silhouette with GPU dithered distance fade)
    else if (kind > 4.5 && kind < 5.5) {
      float birdActive = step(seed, uBirdDensity) * uBirdsEnabled;
      float birdAlpha = birdActive * activeMask;
      vEnvAlpha = birdAlpha;
      if (birdAlpha <= 0.001) {
        pos = aPivot;
      } else {
        float orbitSpeed = (0.14 + seed * 0.08) * (0.85 + 0.15 * wind);
        float theta = uTime * orbitSpeed + seed * 6.2831853;
        float radius = max(8.0, span);
        vec3 center = aPivot + vec3(cos(theta) * radius, sin(theta * 2.0 + seed * 3.14) * 1.6, sin(theta) * radius);
        // Tangent heading along orbit
        vec2 fwd = normalize(vec2(-sin(theta), cos(theta)));
        vec2 right = vec2(-fwd.y, fwd.x);
        vec3 rel = pos - aPivot;
        // Intermittent wing flap alternating with soaring glide
        float flapGate = smoothstep(0.35, 0.85, sin(uTime * 0.45 + seed * 11.0));
        float flap = sin(uTime * (8.5 + seed * 3.2)) * flapGate * abs(param) * 0.24 * (0.35 + 0.65 * nearMask);
        float bank = -0.22;
        vec3 localP = vec3(rel.x, rel.y + flap + rel.x * bank, rel.z);
        pos = center + vec3(right.x * localP.x + fwd.x * localP.z, localP.y, right.y * localP.x + fwd.y * localP.z);
      }
    }

    vec4 mvPosition = modelViewMatrix * vec4(pos, 1.0);
    vWorldPos = pos;
    vWorldNormal = normalize(norm);
    vFogDepth = -mvPosition.z;
    gl_Position = projectionMatrix * mvPosition;
  }
`;

const OPAQUE_FRAGMENT_SHADER = /* glsl */ `
  uniform vec3 uSunDir;
  uniform vec3 uSunColor;
  uniform vec3 uAmbientColor;
  uniform vec3 uFogColor;
  uniform float uFogNear;
  uniform float uFogFar;

  varying vec3 vColor;
  varying vec3 vWorldNormal;
  varying vec3 vWorldPos;
  varying float vFogDepth;
  varying float vEnvAlpha;

  ${VISUAL_LIFECYCLE_GLSL}

  void main() {
    if ( vEnvAlpha < 0.999 && vlShouldDiscard( vEnvAlpha, vlInterleavedGradientNoise( gl_FragCoord.xy ) ) ) discard;
    vec3 n = normalize(gl_FrontFacing ? vWorldNormal : -vWorldNormal);
    float ndl = max(0.0, dot(n, normalize(uSunDir)));
    float hemi = 0.5 + 0.5 * n.y;
    vec3 lit = vColor * (uAmbientColor * (0.65 + 0.55 * hemi) + uSunColor * ndl * 0.85);
    float fogFactor = smoothstep(uFogNear, uFogFar, vFogDepth);
    vec3 col = mix(lit, uFogColor, fogFactor);
    gl_FragColor = vec4(col, 1.0);
    #include <tonemapping_fragment>
    #include <colorspace_fragment>
  }
`;

const STEAM_VERTEX_SHADER = /* glsl */ `
  attribute vec3 aOrigin;
  attribute vec4 aSeed; // x=phase, y=height, z=maxRadius, w=opacity

  uniform float uTime;
  uniform float uWindStrength;
  uniform vec2 uWindDir;
  uniform float uSteamEnabled;
  uniform float uSteamIntensity;
  uniform float uFarRadius;
  uniform vec3 uGameplayCameraPos;

  varying vec2 vUv;
  varying float vAlpha;

  void main() {
    vUv = uv;
    float dist = length(aOrigin - uGameplayCameraPos);
    float distFade = 1.0 - smoothstep(uFarRadius * 0.55, uFarRadius, dist);
    if (uSteamEnabled < 0.5 || uSteamIntensity <= 0.001 || distFade <= 0.001) {
      vAlpha = 0.0;
      gl_Position = vec4(2.0, 2.0, 2.0, 1.0);
      return;
    }

    float phase = fract(uTime * (0.14 + aSeed.x * 0.06) + aSeed.x);
    float rise = phase * aSeed.y;
    float curl = sin(phase * 6.2831853 + aSeed.x * 19.0) * 0.35 * phase;
    float drift = phase * phase * (0.8 + 1.8 * uWindStrength);
    vec3 center = aOrigin + vec3(
      uWindDir.x * drift - uWindDir.y * curl,
      rise,
      uWindDir.y * drift + uWindDir.x * curl
    );

    float size = mix(0.42, aSeed.z, smoothstep(0.0, 0.85, phase));
    // Camera-facing billboard using view matrix right/up basis
    vec3 right = vec3(viewMatrix[0][0], viewMatrix[1][0], viewMatrix[2][0]);
    vec3 up = vec3(viewMatrix[0][1], viewMatrix[1][1], viewMatrix[2][1]);
    vec3 worldPos = center + (right * position.x + up * position.y) * size;

    float lifeAlpha = smoothstep(0.0, 0.18, phase) * (1.0 - smoothstep(0.55, 1.0, phase));
    vAlpha = lifeAlpha * aSeed.w * uSteamIntensity * distFade;
    gl_Position = projectionMatrix * viewMatrix * vec4(worldPos, 1.0);
  }
`;

const STEAM_FRAGMENT_SHADER = /* glsl */ `
  uniform vec3 uSteamColor;
  varying vec2 vUv;
  varying float vAlpha;

  void main() {
    if (vAlpha <= 0.001) discard;
    vec2 p = vUv * 2.0 - 1.0;
    float r2 = dot(p, p);
    float puff = exp(-r2 * 2.8) * smoothstep(1.0, 0.25, sqrt(r2));
    // Soft wispy organic breakup
    float wisp = 0.82 + 0.18 * sin(p.x * 5.0 + p.y * 4.0) * cos(p.y * 6.0 - p.x * 3.0);
    float alpha = clamp(puff * wisp * vAlpha, 0.0, 0.45);
    gl_FragColor = vec4(uSteamColor, alpha);
    #include <tonemapping_fragment>
    #include <colorspace_fragment>
  }
`;

export class EnvironmentalMotionSystem {
  readonly group = new THREE.Group();
  readonly bubble: SimulationBubbleManager;

  private readonly opaqueGeometry: THREE.BufferGeometry;
  private readonly opaqueMaterial: THREE.ShaderMaterial;
  private readonly opaqueMesh: THREE.Mesh;
  private readonly posBuf: Float32Array;
  private readonly normBuf: Float32Array;
  private readonly colBuf: Float32Array;
  private readonly animBuf: Float32Array;
  private readonly pivBuf: Float32Array;

  private readonly steamGeometry: THREE.InstancedBufferGeometry;
  private readonly steamMaterial: THREE.ShaderMaterial;
  private readonly steamMesh: THREE.Mesh;
  private readonly steamOriginBuf: Float32Array;
  private readonly steamSeedBuf: Float32Array;

  private readonly chunks = new Map<string, CellEnvChunk>();
  private dirty = false;
  private activeVertexCount = 0;
  private activeSteamCount = 0;
  private elapsedSec = 0;

  constructor() {
    this.group.name = 'environmental-motion';

    const bubbleCfg = CITY_CONFIG.environmentMotion.bubble;
    this.bubble = new SimulationBubbleManager({ ...bubbleCfg });

    // Pre-allocated unified opaque buffer (1 draw call, 1 program for static mounts + flags + awnings + fans + litter + birds)
    this.posBuf = new Float32Array(MAX_OPAQUE_VERTS * 3);
    this.normBuf = new Float32Array(MAX_OPAQUE_VERTS * 3);
    this.colBuf = new Float32Array(MAX_OPAQUE_VERTS * 3);
    this.animBuf = new Float32Array(MAX_OPAQUE_VERTS * 4);
    this.pivBuf = new Float32Array(MAX_OPAQUE_VERTS * 3);

    this.opaqueGeometry = new THREE.BufferGeometry();
    this.opaqueGeometry.setAttribute('position', new THREE.BufferAttribute(this.posBuf, 3));
    this.opaqueGeometry.setAttribute('normal', new THREE.BufferAttribute(this.normBuf, 3));
    this.opaqueGeometry.setAttribute('color', new THREE.BufferAttribute(this.colBuf, 3));
    this.opaqueGeometry.setAttribute('aAnimData', new THREE.BufferAttribute(this.animBuf, 4));
    this.opaqueGeometry.setAttribute('aPivot', new THREE.BufferAttribute(this.pivBuf, 3));
    this.opaqueGeometry.setDrawRange(0, 0);

    this.opaqueMaterial = new THREE.ShaderMaterial({
      vertexShader: OPAQUE_VERTEX_SHADER,
      fragmentShader: OPAQUE_FRAGMENT_SHADER,
      vertexColors: true,
      side: THREE.DoubleSide,
      transparent: false,
      depthWrite: true,
      uniforms: {
        uTime: { value: 0 },
        uWindStrength: { value: CITY_CONFIG.environmentMotion.windStrength },
        uWindDir: { value: new THREE.Vector2(Math.cos(0.56), Math.sin(0.56)) },
        uFlagsEnabled: { value: 1 },
        uAwningsEnabled: { value: 1 },
        uFansEnabled: { value: 1 },
        uLitterEnabled: { value: 1 },
        uLitterDensity: { value: CITY_CONFIG.environmentMotion.litterDensity },
        uBirdsEnabled: { value: 1 },
        uBirdDensity: { value: CITY_CONFIG.environmentMotion.birdDensity },
        uNearRadius: { value: bubbleCfg.nearRadiusM },
        uMidRadius: { value: bubbleCfg.midRadiusM },
        uFarRadius: { value: bubbleCfg.farRadiusM },
        uGameplayCameraPos: GAMEPLAY_CAMERA_UNIFORMS.uGameplayCameraPos,
        uSunDir: { value: new THREE.Vector3(0.45, 0.72, 0.52).normalize() },
        uSunColor: { value: new THREE.Color(0xfff1d6) },
        uAmbientColor: { value: new THREE.Color(0x6d84a6) },
        uFogColor: { value: new THREE.Color(0x87b8de) },
        uFogNear: { value: 90 },
        uFogFar: { value: 360 },
      },
    });
    this.opaqueMesh = new THREE.Mesh(this.opaqueGeometry, this.opaqueMaterial);
    this.opaqueMesh.name = 'env-motion-opaque';
    this.opaqueMesh.frustumCulled = false;
    this.opaqueMesh.castShadow = false;
    this.opaqueMesh.receiveShadow = false;
    this.opaqueMesh.renderOrder = RENDER_ORDER.CITY_OPAQUE;
    this.opaqueMesh.matrixAutoUpdate = false;
    this.group.add(this.opaqueMesh);

    // Pre-allocated pooled billboard steam plumes (1 draw call, 1 program)
    const baseQuad = new THREE.PlaneGeometry(1, 1);
    this.steamGeometry = new THREE.InstancedBufferGeometry();
    this.steamGeometry.index = baseQuad.index;
    this.steamGeometry.setAttribute('position', baseQuad.getAttribute('position'));
    this.steamGeometry.setAttribute('uv', baseQuad.getAttribute('uv'));

    this.steamOriginBuf = new Float32Array(MAX_STEAM_PUFFS * 3);
    this.steamSeedBuf = new Float32Array(MAX_STEAM_PUFFS * 4);
    this.steamGeometry.setAttribute('aOrigin', new THREE.InstancedBufferAttribute(this.steamOriginBuf, 3));
    this.steamGeometry.setAttribute('aSeed', new THREE.InstancedBufferAttribute(this.steamSeedBuf, 4));
    this.steamGeometry.instanceCount = 0;

    this.steamMaterial = new THREE.ShaderMaterial({
      vertexShader: STEAM_VERTEX_SHADER,
      fragmentShader: STEAM_FRAGMENT_SHADER,
      transparent: true,
      depthWrite: false,
      blending: THREE.NormalBlending,
      uniforms: {
        uTime: { value: 0 },
        uWindStrength: { value: CITY_CONFIG.environmentMotion.windStrength },
        uWindDir: { value: new THREE.Vector2(Math.cos(0.56), Math.sin(0.56)) },
        uSteamEnabled: { value: 1 },
        uSteamIntensity: { value: CITY_CONFIG.environmentMotion.steamIntensity },
        uFarRadius: { value: bubbleCfg.farRadiusM },
        uGameplayCameraPos: GAMEPLAY_CAMERA_UNIFORMS.uGameplayCameraPos,
        uSteamColor: { value: new THREE.Color(0xcfd8e2) },
      },
    });
    this.steamMesh = new THREE.Mesh(this.steamGeometry, this.steamMaterial);
    this.steamMesh.name = 'env-motion-steam';
    this.steamMesh.frustumCulled = false;
    this.steamMesh.renderOrder = RENDER_ORDER.TRANSPARENT_OVERLAY;
    this.steamMesh.matrixAutoUpdate = false;
    this.group.add(this.steamMesh);
  }

  /** Synchronizes active city chunk keys with the Environmental Motion pools & Simulation Bubble. */
  syncCells(activeKeys: ReadonlySet<string>, config: CityConfig): void {
    let changed = false;

    for (const key of this.chunks.keys()) {
      if (!activeKeys.has(key)) {
        this.chunks.delete(key);
        this.bubble.unregister(key);
        changed = true;
      }
    }

    const cellSize = getCellSize(config);
    for (const key of activeKeys) {
      if (this.chunks.has(key)) continue;
      const comma = key.indexOf(',');
      if (comma <= 0) continue;
      const cx = Number(key.slice(0, comma));
      const cz = Number(key.slice(comma + 1));
      if (!Number.isFinite(cx) || !Number.isFinite(cz)) continue;
      // Deterministically skip a tiny fraction only via internal seed rules.
      void hashCell;
      const cell = generateCell(cx, cz, config);
      const envChunk = buildCellEnvironmentalChunk(cell, config);
      this.chunks.set(key, envChunk);
      this.bubble.register(key, cx * cellSize, 8, cz * cellSize, cellSize * 0.5);
      changed = true;
    }

    if (changed) {
      this.dirty = true;
    }
  }

  private rebuildGpuBuffers(): void {
    let vOffset = 0;
    let sOffset = 0;

    for (const chunk of this.chunks.values()) {
      if (vOffset + chunk.vertexCount <= MAX_OPAQUE_VERTS) {
        this.posBuf.set(chunk.positions, vOffset * 3);
        this.normBuf.set(chunk.normals, vOffset * 3);
        this.colBuf.set(chunk.colors, vOffset * 3);
        this.animBuf.set(chunk.animData, vOffset * 4);
        this.pivBuf.set(chunk.pivots, vOffset * 3);
        vOffset += chunk.vertexCount;
      }
      for (let i = 0; i < chunk.steamVents.length; i++) {
        const v = chunk.steamVents[i];
        for (let p = 0; p < STEAM_PUFFS_PER_VENT; p++) {
          if (sOffset >= MAX_STEAM_PUFFS) break;
          this.steamOriginBuf[sOffset * 3] = v.x;
          this.steamOriginBuf[sOffset * 3 + 1] = v.y;
          this.steamOriginBuf[sOffset * 3 + 2] = v.z;
          this.steamSeedBuf[sOffset * 4] = (v.seed + p / STEAM_PUFFS_PER_VENT) % 1;
          this.steamSeedBuf[sOffset * 4 + 1] = v.height;
          this.steamSeedBuf[sOffset * 4 + 2] = v.maxRadius;
          this.steamSeedBuf[sOffset * 4 + 3] = v.opacity;
          sOffset += 1;
        }
      }
    }

    this.activeVertexCount = vOffset;
    this.activeSteamCount = sOffset;

    const opaquePosAttr = this.opaqueGeometry.getAttribute('position') as THREE.BufferAttribute;
    const opaqueNormAttr = this.opaqueGeometry.getAttribute('normal') as THREE.BufferAttribute;
    const opaqueColAttr = this.opaqueGeometry.getAttribute('color') as THREE.BufferAttribute;
    const opaqueAnimAttr = this.opaqueGeometry.getAttribute('aAnimData') as THREE.BufferAttribute;
    const opaquePivAttr = this.opaqueGeometry.getAttribute('aPivot') as THREE.BufferAttribute;
    opaquePosAttr.needsUpdate = true;
    opaqueNormAttr.needsUpdate = true;
    opaqueColAttr.needsUpdate = true;
    opaqueAnimAttr.needsUpdate = true;
    opaquePivAttr.needsUpdate = true;
    this.opaqueGeometry.setDrawRange(0, vOffset);

    const steamOriginAttr = this.steamGeometry.getAttribute('aOrigin') as THREE.InstancedBufferAttribute;
    const steamSeedAttr = this.steamGeometry.getAttribute('aSeed') as THREE.InstancedBufferAttribute;
    steamOriginAttr.needsUpdate = true;
    steamSeedAttr.needsUpdate = true;
    this.steamGeometry.instanceCount = sOffset;
    this.dirty = false;
  }

  applyLiveConfig(scene?: THREE.Scene, sunDirection?: THREE.Vector3, sunColor?: THREE.Color, ambientColor?: THREE.Color): void {
    const cfg = CITY_CONFIG.environmentMotion;
    const rad = (cfg.windDirectionDeg * Math.PI) / 180;
    const wx = Math.cos(rad);
    const wz = Math.sin(rad);

    this.bubble.setConfig(cfg.bubble);

    const ou = this.opaqueMaterial.uniforms;
    ou.uWindStrength.value = cfg.enabled ? cfg.windStrength : 0;
    ou.uWindDir.value.set(wx, wz);
    ou.uFlagsEnabled.value = cfg.enabled && cfg.flagsEnabled ? 1 : 0;
    ou.uAwningsEnabled.value = cfg.enabled && cfg.awningsEnabled ? 1 : 0;
    ou.uFansEnabled.value = cfg.enabled && cfg.fansEnabled ? 1 : 0;
    ou.uLitterEnabled.value = cfg.enabled && cfg.litterEnabled ? 1 : 0;
    ou.uLitterDensity.value = cfg.litterDensity;
    ou.uBirdsEnabled.value = cfg.enabled && cfg.birdsEnabled ? 1 : 0;
    ou.uBirdDensity.value = cfg.birdDensity;
    ou.uNearRadius.value = cfg.bubble.nearRadiusM;
    ou.uMidRadius.value = cfg.bubble.midRadiusM;
    ou.uFarRadius.value = cfg.bubble.farRadiusM;

    if (sunDirection) ou.uSunDir.value.copy(sunDirection).normalize();
    if (sunColor) ou.uSunColor.value.copy(sunColor);
    if (ambientColor) ou.uAmbientColor.value.copy(ambientColor);

    if (scene?.fog && 'color' in scene.fog) {
      const fog = scene.fog as THREE.Fog;
      ou.uFogColor.value.copy(fog.color);
      ou.uFogNear.value = fog.near;
      ou.uFogFar.value = fog.far;
      this.steamMaterial.uniforms.uSteamColor.value.copy(fog.color).lerp(new THREE.Color(0xe6ecf2), 0.58);
    }

    const su = this.steamMaterial.uniforms;
    su.uWindStrength.value = cfg.enabled ? cfg.windStrength : 0;
    su.uWindDir.value.set(wx, wz);
    su.uSteamEnabled.value = cfg.enabled && cfg.steamEnabled ? 1 : 0;
    su.uSteamIntensity.value = cfg.steamIntensity;
    su.uFarRadius.value = cfg.bubble.farRadiusM;

    this.group.visible = cfg.enabled;
  }

  /** Called once per frame in the main loop (zero allocations). */
  update(camX: number, camY: number, camZ: number, dtSec: number): void {
    const cfg = CITY_CONFIG.environmentMotion;
    if (!cfg.enabled) {
      this.group.visible = false;
      return;
    }
    this.group.visible = true;
    this.elapsedSec += Math.max(0, Math.min(0.05, dtSec));

    if (this.dirty) {
      this.rebuildGpuBuffers();
    }

    this.bubble.update(camX, camY, camZ, dtSec);
    this.opaqueMaterial.uniforms.uTime.value = this.elapsedSec;
    this.steamMaterial.uniforms.uTime.value = this.elapsedSec;
  }

  getStats(): EnvMotionStats {
    return {
      activeCells: this.chunks.size,
      opaqueVertices: this.activeVertexCount,
      opaqueTriangles: Math.floor(this.activeVertexCount / 3),
      steamPuffs: this.activeSteamCount,
      bubble: { ...this.bubble.getCounts() },
    };
  }

  dispose(): void {
    this.bubble.clear();
    this.chunks.clear();
    this.opaqueGeometry.dispose();
    this.opaqueMaterial.dispose();
    this.steamGeometry.dispose();
    this.steamMaterial.dispose();
  }
}
