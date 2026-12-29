import * as THREE from 'three';
import type { WheelSkidTelemetry } from '../physics/joltWorld';
import { RENDER_ORDER } from '../rendering/renderOrder';

const MAX_QUADS = 3600;
const SKID_THRESHOLD = 0.18;
const MIN_SEG_DIST_SQ = 0.14 * 0.14;
const MAX_SEG_DIST_SQ = 3.5 * 3.5;

interface WheelRibbonState {
  active: boolean;
  prevX: number;
  prevY: number;
  prevZ: number;
  prevLeftX: number;
  prevLeftZ: number;
  prevRightX: number;
  prevRightZ: number;
  prevAlpha: number;
}

/**
 * Single-draw-call ring-buffer road rubber / skidmarks mesh.
 * Zero per-frame allocations, DynamicDrawUsage, polygonOffset flush above roads/crosswalks.
 */
export class SkidmarkSystem {
  readonly mesh: THREE.Mesh;
  private readonly geom: THREE.BufferGeometry;
  private readonly mat: THREE.ShaderMaterial;
  private readonly positions: Float32Array;
  private readonly alphas: Float32Array;
  private readonly posAttr: THREE.BufferAttribute;
  private readonly alphaAttr: THREE.BufferAttribute;
  private writeQuad = 0;
  private usedQuads = 0;

  private readonly ribbons: [WheelRibbonState, WheelRibbonState, WheelRibbonState, WheelRibbonState] = [
    { active: false, prevX: 0, prevY: 0, prevZ: 0, prevLeftX: 0, prevLeftZ: 0, prevRightX: 0, prevRightZ: 0, prevAlpha: 0 },
    { active: false, prevX: 0, prevY: 0, prevZ: 0, prevLeftX: 0, prevLeftZ: 0, prevRightX: 0, prevRightZ: 0, prevAlpha: 0 },
    { active: false, prevX: 0, prevY: 0, prevZ: 0, prevLeftX: 0, prevLeftZ: 0, prevRightX: 0, prevRightZ: 0, prevAlpha: 0 },
    { active: false, prevX: 0, prevY: 0, prevZ: 0, prevLeftX: 0, prevLeftZ: 0, prevRightX: 0, prevRightZ: 0, prevAlpha: 0 },
  ];

  constructor(scene: THREE.Scene) {
    this.positions = new Float32Array(MAX_QUADS * 4 * 3);
    this.alphas = new Float32Array(MAX_QUADS * 4);
    const indices = new Uint16Array(MAX_QUADS * 6);
    for (let i = 0; i < MAX_QUADS; i++) {
      const v = i * 4;
      const idx = i * 6;
      indices[idx] = v;
      indices[idx + 1] = v + 1;
      indices[idx + 2] = v + 2;
      indices[idx + 3] = v + 1;
      indices[idx + 4] = v + 3;
      indices[idx + 5] = v + 2;
    }

    this.geom = new THREE.BufferGeometry();
    this.posAttr = new THREE.BufferAttribute(this.positions, 3);
    this.posAttr.setUsage(THREE.DynamicDrawUsage);
    this.alphaAttr = new THREE.BufferAttribute(this.alphas, 1);
    this.alphaAttr.setUsage(THREE.DynamicDrawUsage);
    this.geom.setAttribute('position', this.posAttr);
    this.geom.setAttribute('aAlpha', this.alphaAttr);
    this.geom.setIndex(new THREE.BufferAttribute(indices, 1));
    this.geom.setDrawRange(0, 0);

    this.mat = new THREE.ShaderMaterial({
      uniforms: {
        uOpacity: { value: 0.72 },
        uColor: { value: new THREE.Color(0x0b0c0e) },
      },
      vertexShader: /* glsl */ `
        attribute float aAlpha;
        varying float vAlpha;
        void main() {
          vAlpha = aAlpha;
          gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
        }
      `,
      fragmentShader: /* glsl */ `
        uniform float uOpacity;
        uniform vec3 uColor;
        varying float vAlpha;
        void main() {
          float a = vAlpha * uOpacity;
          if (a < 0.01) discard;
          gl_FragColor = vec4(uColor, a);
        }
      `,
      transparent: true,
      depthWrite: false,
      polygonOffset: true,
      polygonOffsetFactor: -2,
      polygonOffsetUnits: -2,
      side: THREE.DoubleSide,
    });

    this.mesh = new THREE.Mesh(this.geom, this.mat);
    this.mesh.name = 'road-skidmarks';
    this.mesh.frustumCulled = false;
    this.mesh.renderOrder = RENDER_ORDER.INFINITE_GROUND + 1;
    scene.add(this.mesh);
  }

  update(
    wheels: readonly WheelSkidTelemetry[] | null,
    enabled: boolean,
    opacity: number,
  ): void {
    this.mesh.visible = enabled;
    this.mat.uniforms.uOpacity.value = opacity;
    if (!enabled || !wheels) return;

    let dirty = false;
    for (let i = 0; i < 4; i++) {
      const w = wheels[i];
      const r = this.ribbons[i];
      if (!w.hasContact || w.skidIntensity <= SKID_THRESHOLD) {
        r.active = false;
        continue;
      }

      const cx = w.contactX;
      const cy = w.contactY + 0.015;
      const cz = w.contactZ;
      const alpha = Math.min(1, ((w.skidIntensity - SKID_THRESHOLD) / (1 - SKID_THRESHOLD)) * Math.max(0.45, Math.min(1.2, w.wheelLoad)));

      if (!r.active) {
        r.active = true;
        r.prevX = cx;
        r.prevY = cy;
        r.prevZ = cz;
        r.prevAlpha = 0;
        r.prevLeftX = cx;
        r.prevLeftZ = cz;
        r.prevRightX = cx;
        r.prevRightZ = cz;
        continue;
      }

      const dx = cx - r.prevX;
      const dz = cz - r.prevZ;
      const distSq = dx * dx + dz * dz;
      if (distSq < MIN_SEG_DIST_SQ) continue;
      if (distSq > MAX_SEG_DIST_SQ) {
        r.active = false;
        continue;
      }

      const invLen = 1 / Math.sqrt(distSq);
      const halfW = w.isRear ? 0.135 : 0.12; // 0.27m rear, 0.24m front
      const px = -dz * invLen * halfW;
      const pz = dx * invLen * halfW;

      const curLX = cx + px;
      const curLZ = cz + pz;
      const curRX = cx - px;
      const curRZ = cz - pz;

      // Ensure first segment after break uses valid perpendicular width
      const pLX = r.prevAlpha <= 0.001 ? r.prevX + px : r.prevLeftX;
      const pLZ = r.prevAlpha <= 0.001 ? r.prevZ + pz : r.prevLeftZ;
      const pRX = r.prevAlpha <= 0.001 ? r.prevX - px : r.prevRightX;
      const pRZ = r.prevAlpha <= 0.001 ? r.prevZ - pz : r.prevRightZ;

      const baseV = this.writeQuad * 4;
      const baseP = baseV * 3;
      this.positions[baseP] = pLX;
      this.positions[baseP + 1] = r.prevY;
      this.positions[baseP + 2] = pLZ;
      this.positions[baseP + 3] = pRX;
      this.positions[baseP + 4] = r.prevY;
      this.positions[baseP + 5] = pRZ;
      this.positions[baseP + 6] = curLX;
      this.positions[baseP + 7] = cy;
      this.positions[baseP + 8] = curLZ;
      this.positions[baseP + 9] = curRX;
      this.positions[baseP + 10] = cy;
      this.positions[baseP + 11] = curRZ;

      this.alphas[baseV] = r.prevAlpha;
      this.alphas[baseV + 1] = r.prevAlpha;
      this.alphas[baseV + 2] = alpha;
      this.alphas[baseV + 3] = alpha;

      // Gently fade the next oldest segment ahead of the ring-buffer write cursor
      const fadeQuad = (this.writeQuad + 1) % MAX_QUADS;
      const fBase = fadeQuad * 4;
      if (this.usedQuads >= MAX_QUADS - 2) {
        this.alphas[fBase] *= 0.25;
        this.alphas[fBase + 1] *= 0.25;
        this.alphas[fBase + 2] *= 0.25;
        this.alphas[fBase + 3] *= 0.25;
      }

      this.writeQuad = (this.writeQuad + 1) % MAX_QUADS;
      if (this.usedQuads < MAX_QUADS) this.usedQuads += 1;

      r.prevX = cx;
      r.prevY = cy;
      r.prevZ = cz;
      r.prevLeftX = curLX;
      r.prevLeftZ = curLZ;
      r.prevRightX = curRX;
      r.prevRightZ = curRZ;
      r.prevAlpha = alpha;
      dirty = true;
    }

    if (dirty) {
      this.posAttr.needsUpdate = true;
      this.alphaAttr.needsUpdate = true;
      this.geom.setDrawRange(0, this.usedQuads * 6);
    }
  }

  clear(): void {
    this.writeQuad = 0;
    this.usedQuads = 0;
    this.alphas.fill(0);
    this.alphaAttr.needsUpdate = true;
    this.geom.setDrawRange(0, 0);
    for (const r of this.ribbons) r.active = false;
  }

  dispose(): void {
    this.mesh.parent?.remove(this.mesh);
    this.geom.dispose();
    this.mat.dispose();
  }
}
