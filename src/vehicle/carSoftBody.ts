import * as THREE from 'three';
import { CITY_CONFIG } from '../config/cityConfig';
import { PLAYER_WHEEL_REST_CENTERS } from './playerCarSpec';

const NX = 3; // width: left, center, right
const NY = 3; // height: sill, beltline, roof
const NZ = 5; // length: rear bumper, rear quarter, cabin, front fender/hood, front bumper
export const SOFT_BODY_NODE_COUNT = NX * NY * NZ; // 45

const ZONE_BUMPER = 0;
const ZONE_HOOD_FENDER = 1;
const ZONE_DOOR_SILL = 2;
const ZONE_CABIN_PILLAR = 3;

const BASE_MAX_DENT: readonly number[] = [0.34, 0.24, 0.18, 0.20];

export type TestImpactFace = 'front' | 'rear' | 'left' | 'right' | 'roof' | 'bottom';

export const STRIKE_PROFILE_MULT = {
  pole: 0.65,
  car: 1.0,
  wall: 1.45,
} as const;

export interface DirectionalImpactRay {
  contactX: number;
  contactY: number;
  contactZ: number;
  inwardX: number;
  inwardY: number;
  inwardZ: number;
  fromX: number;
  fromY: number;
  fromZ: number;
}

/**
 * Pure spherical `(azimuthDeg, elevationDeg, longOffsetM)` -> exact hull surface contact ray.
 * `0°` az = front (+Z), `+90°` = right (-X), `-90°` = left (+X), `±180°` = rear (-Z).
 * `0°` el = horizontal, `+90°` = straight down onto roof, `-90°` = straight up into underbody.
 */
export function computeDirectionalImpactRay(
  azimuthDeg: number,
  elevationDeg: number,
  longOffsetM = 0,
): DirectionalImpactRay {
  const az = THREE.MathUtils.degToRad(azimuthDeg);
  const el = THREE.MathUtils.degToRad(elevationDeg);
  const cosEl = Math.cos(el);
  const fromX = -Math.sin(az) * cosEl;
  const fromY = Math.sin(el);
  const fromZ = Math.cos(az) * cosEl;
  const inwardX = -fromX;
  const inwardY = -fromY;
  const inwardZ = -fromZ;

  // BMW cage AABB in carMesh local space
  const minX = -0.90, maxX = 0.90;
  const minY = 0.22, maxY = 1.34;
  const minZ = -2.34, maxZ = 2.34;

  const targetZ = THREE.MathUtils.clamp(longOffsetM, -1.8, 1.8);
  const targetY = 0.78;
  const distStart = 6.0;
  const ox = fromX * distStart;
  const oy = targetY + fromY * distStart;
  const oz = targetZ + fromZ * distStart;

  let tMin = 0;
  let tMax = 12;
  const slab = (o: number, d: number, mn: number, mx: number): void => {
    if (Math.abs(d) < 1e-6) {
      if (o < mn || o > mx) tMin = tMax + 1;
      return;
    }
    const t1 = (mn - o) / d;
    const t2 = (mx - o) / d;
    tMin = Math.max(tMin, Math.min(t1, t2));
    tMax = Math.min(tMax, Math.max(t1, t2));
  };
  slab(ox, inwardX, minX, maxX);
  slab(oy, inwardY, minY, maxY);
  slab(oz, inwardZ, minZ, maxZ);

  const hitT = tMin <= tMax ? Math.max(0, tMin) : distStart;
  return {
    contactX: THREE.MathUtils.clamp(ox + inwardX * hitT, minX, maxX),
    contactY: THREE.MathUtils.clamp(oy + inwardY * hitT, minY, maxY),
    contactZ: THREE.MathUtils.clamp(oz + inwardZ * hitT, minZ, maxZ),
    inwardX,
    inwardY,
    inwardZ,
    fromX,
    fromY,
    fromZ,
  };
}

export function classifyImpactFace(inwardX: number, inwardY: number, inwardZ: number): string {
  const ax = Math.abs(inwardX);
  const ay = Math.abs(inwardY);
  const az = Math.abs(inwardZ);
  if (ay > ax && ay > az) return inwardY < 0 ? 'Roof' : 'Underbody';
  if (ax > az) return inwardX < 0 ? 'Left Side' : 'Right Side';
  return inwardZ < 0 ? 'Front' : 'Rear';
}

// Corner node indices (beltline y=1) for headlight/taillight break checks
const CORNER_NODE_FL = nodeIndex(2, 1, 4); // +X, beltline, +Z front
const CORNER_NODE_FR = nodeIndex(0, 1, 4); // -X, beltline, +Z front
const CORNER_NODE_RL = nodeIndex(2, 1, 0); // +X, beltline, -Z rear
const CORNER_NODE_RR = nodeIndex(0, 1, 0); // -X, beltline, -Z rear

// Pristine widened wheel centres (shared with Jolt/visual hardpoints; ±0.905m).
export const SOFT_BODY_WHEEL_REST_CENTERS: ReadonlyArray<readonly [number, number, number]> =
  PLAYER_WHEEL_REST_CENTERS;
const WHEEL_CENTERS: ReadonlyArray<readonly [number, number, number]> = SOFT_BODY_WHEEL_REST_CENTERS;

function nodeIndex(ix: number, iy: number, iz: number): number {
  return (iz * NY + iy) * NX + ix;
}

export interface SoftBodyTelemetry {
  active: boolean;
  damagePct: number;
  stepMs: number;
  activeNodes: number;
  lightsIntact: [boolean, boolean, boolean, boolean]; // FL, FR, RL, RR
  selectedNode: number;
  lastImpact: {
    face: string;
    speedKmh: number;
    accepted: boolean;
    reason: string;
    peakDentCm: number;
  } | null;
}

export interface WheelPoseSample {
  x: number;
  y: number;
  z: number;
  toe: number;
  camber: number;
  wobble: number;
}

interface GeometryBinding {
  geom: THREE.BufferGeometry;
  posAttr: THREE.BufferAttribute;
  restVerts: Float32Array;
  restNormals: Float32Array | null;
  vertNodeIdx: Uint8Array;
  vertNodeW: Float32Array;
  vertCount: number;
}

/**
 * 45-Node (3×3×5) Elasto-Plastic Control Cage with top-4 IDW skinning.
 * - Sleeps at 0.00 ms steady-state cost once settled.
 * - Zero per-frame allocations inside step().
 * - Zero extra shader programs (mutates existing chassis BufferGeometry in place).
 */
export class CarSoftBody {
  readonly restPos = new Float32Array(SOFT_BODY_NODE_COUNT * 3);
  readonly plasticOffset = new Float32Array(SOFT_BODY_NODE_COUNT * 3);
  readonly elasticOffset = new Float32Array(SOFT_BODY_NODE_COUNT * 3);
  readonly velocity = new Float32Array(SOFT_BODY_NODE_COUNT * 3);
  readonly zoneId = new Uint8Array(SOFT_BODY_NODE_COUNT);

  private readonly linksA: Uint8Array;
  private readonly linksB: Uint8Array;

  private readonly bindings: GeometryBinding[] = [];
  private readonly meshOffsetY: number;
  private readonly wheelPoseScratch: { x: number; y: number; z: number } = { x: 0, y: 0, z: 0 };

  private isActive = false;
  private activeFrames = 0;
  private substepAcc = 0;
  private activeCapBoost = 1.0;
  private activeYieldScale = 1.0;
  private debugGroup: THREE.Group | null = null;
  private debugNodesMesh: THREE.InstancedMesh | null = null;
  private debugLinksMesh: THREE.LineSegments | null = null;
  private previewGroup: THREE.Group | null = null;
  private previewLine: THREE.Line | null = null;
  private previewHead: THREE.Mesh | null = null;
  private selectedDebugNode = -1;
  private readonly manualEdited = new Uint8Array(SOFT_BODY_NODE_COUNT);
  private readonly debugRaycaster = new THREE.Raycaster();
  private readonly debugNdc = new THREE.Vector2();
  private readonly tmpMat = new THREE.Matrix4();
  private readonly tmpColor = new THREE.Color();
  private readonly tmpScale = new THREE.Vector3();

  readonly telemetry: SoftBodyTelemetry = {
    active: false,
    damagePct: 0,
    stepMs: 0,
    activeNodes: 0,
    lightsIntact: [true, true, true, true],
    selectedNode: -1,
    lastImpact: null,
  };

  constructor(
    chassisGeoms: THREE.BufferGeometry | THREE.BufferGeometry[],
    meshOffsetY = -0.735,
  ) {
    this.meshOffsetY = meshOffsetY;
    const geoms = Array.isArray(chassisGeoms) ? chassisGeoms : [chassisGeoms];
    for (const geom of geoms) {
      this.createBinding(geom);
    }

    // 1. Build 3×3×5 local-space control cage wrapping the BMW chassis
    const xs = [-0.90, 0.0, 0.90];
    const ys = [0.24, 0.78, 1.35];
    const zs = [-2.32, -1.38, -0.15, 1.38, 2.34];
    for (let iz = 0; iz < NZ; iz++) {
      for (let iy = 0; iy < NY; iy++) {
        for (let ix = 0; ix < NX; ix++) {
          const i = nodeIndex(ix, iy, iz);
          this.restPos[i * 3] = xs[ix];
          this.restPos[i * 3 + 1] = ys[iy];
          this.restPos[i * 3 + 2] = zs[iz];

          if (iz === 0 || iz === 4) {
            this.zoneId[i] = ZONE_BUMPER;
          } else if (iy === 2 && iz === 2) {
            this.zoneId[i] = ZONE_CABIN_PILLAR;
          } else if (iz === 2) {
            this.zoneId[i] = ZONE_DOOR_SILL;
          } else {
            this.zoneId[i] = ZONE_HOOD_FENDER;
          }
        }
      }
    }

    // 2. Precompute orthogonal neighbor links (~96 links) for panel-to-panel buckling propagation
    const aList: number[] = [];
    const bList: number[] = [];
    for (let iz = 0; iz < NZ; iz++) {
      for (let iy = 0; iy < NY; iy++) {
        for (let ix = 0; ix < NX; ix++) {
          const u = nodeIndex(ix, iy, iz);
          if (ix + 1 < NX) { aList.push(u); bList.push(nodeIndex(ix + 1, iy, iz)); }
          if (iy + 1 < NY) { aList.push(u); bList.push(nodeIndex(ix, iy + 1, iz)); }
          if (iz + 1 < NZ) { aList.push(u); bList.push(nodeIndex(ix, iy, iz + 1)); }
        }
      }
    }
    this.linksA = new Uint8Array(aList);
    this.linksB = new Uint8Array(bList);

    // 3. Precompute top-4 IDW skinning weights for every bound geometry (one-time)
    this.rebakeSkinWeights();
  }

  private createBinding(geom: THREE.BufferGeometry): GeometryBinding | null {
    const posAttr = geom.getAttribute('position') as THREE.BufferAttribute | undefined;
    if (!posAttr) return null;
    posAttr.setUsage(THREE.DynamicDrawUsage);
    const normAttr = geom.getAttribute('normal') as THREE.BufferAttribute | undefined;
    const vertCount = posAttr.count;
    const binding: GeometryBinding = {
      geom,
      posAttr,
      restVerts: new Float32Array(posAttr.array as Float32Array),
      restNormals: normAttr ? new Float32Array(normAttr.array as Float32Array) : null,
      vertNodeIdx: new Uint8Array(vertCount * 4),
      vertNodeW: new Float32Array(vertCount * 4),
      vertCount,
    };
    this.bindings.push(binding);
    return binding;
  }

  /** Attaches an additional geometry to the cage (used by detachable panels / repair). */
  addGeometry(geom: THREE.BufferGeometry): boolean {
    if (this.bindings.some((b) => b.geom === geom)) return false;
    const binding = this.createBinding(geom);
    if (!binding) return false;
    this.computeBindingWeights(binding);
    return true;
  }

  /** Detaches a geometry from cage skinning without disposing it (debris keeps its last dent). */
  removeGeometry(geom: THREE.BufferGeometry): boolean {
    const idx = this.bindings.findIndex((b) => b.geom === geom);
    if (idx < 0) return false;
    this.bindings.splice(idx, 1);
    return true;
  }

  hasGeometry(geom: THREE.BufferGeometry): boolean {
    return this.bindings.some((b) => b.geom === geom);
  }

  /** Computes normalized top-4 Inverse Distance Weights with wheel-well guard attenuation. */
  rebakeSkinWeights(): void {
    for (const binding of this.bindings) this.computeBindingWeights(binding);
  }

  private computeBindingWeights(binding: GeometryBinding): void {
    const guardFactor = CITY_CONFIG.softBody.wheelWellGuard;
    const topIdx = [0, 0, 0, 0];
    const topDistSq = [Infinity, Infinity, Infinity, Infinity];
    {
      const { restVerts, vertCount, vertNodeIdx, vertNodeW } = binding;
      for (let v = 0; v < vertCount; v++) {
        const vx = restVerts[v * 3];
        const vy = restVerts[v * 3 + 1];
        const vz = restVerts[v * 3 + 2];

        topDistSq[0] = topDistSq[1] = topDistSq[2] = topDistSq[3] = Infinity;
        for (let n = 0; n < SOFT_BODY_NODE_COUNT; n++) {
          const dx = vx - this.restPos[n * 3];
          const dy = vy - this.restPos[n * 3 + 1];
          const dz = vz - this.restPos[n * 3 + 2];
          const dSq = dx * dx + dy * dy + dz * dz;
          if (dSq < topDistSq[3]) {
            let slot = 3;
            while (slot > 0 && dSq < topDistSq[slot - 1]) {
              topDistSq[slot] = topDistSq[slot - 1];
              topIdx[slot] = topIdx[slot - 1];
              slot--;
            }
            topDistSq[slot] = dSq;
            topIdx[slot] = n;
          }
        }

        let wSum = 0;
        const base = v * 4;
        for (let k = 0; k < 4; k++) {
          const dist = Math.sqrt(topDistSq[k]);
          const w = 1 / (Math.pow(dist, 3.5) + 1e-4);
          vertNodeIdx[base + k] = topIdx[k];
          vertNodeW[base + k] = w;
          wSum += w;
        }

        // Guard wheel wells so crumpled fenders don't clip aggressively through spinning tyres
        let guard = 1.0;
        for (let c = 0; c < 4; c++) {
          const [wx, wy, wz] = WHEEL_CENTERS[c];
          const d = Math.hypot(vx - wx, vy - wy, vz - wz);
          if (d < 0.48) {
            guard = Math.min(guard, guardFactor + (1 - guardFactor) * (d / 0.48));
          }
        }

        const invSum = (wSum > 0 ? 1 / wSum : 0) * guard;
        for (let k = 0; k < 4; k++) {
          vertNodeW[base + k] *= invSum;
        }
      }
    }
  }

  private getZoneCompliance(zone: number): number {
    const zc = CITY_CONFIG.softBody.zoneCompliance;
    if (zone === ZONE_BUMPER) return zc.bumper;
    if (zone === ZONE_HOOD_FENDER) return zc.hoodFender;
    if (zone === ZONE_DOOR_SILL) return zc.doorSill;
    return zc.cabinPillar;
  }

  /**
   * Injects an impact in car-local space (called strictly from post-step Jolt queue).
   * Uses a non-linear kinetic-energy curve (`normSpeed^speedExponent`) so gentle bumps
   * stay restrained while high-speed crashes crumple deeply across adjacent tiers.
   */
  injectImpact(
    localX: number,
    localY: number,
    localZ: number,
    dirX: number,
    dirY: number,
    dirZ: number,
    speedKmh: number,
    radiusMult = 1.0,
  ): void {
    const cfg = CITY_CONFIG.softBody;
    const face = classifyImpactFace(dirX, dirY, dirZ);
    if (!cfg.enabled) {
      this.telemetry.lastImpact = { face, speedKmh, accepted: false, reason: 'disabled', peakDentCm: 0 };
      return;
    }
    if (speedKmh < cfg.minImpactSpeedKmh) {
      this.telemetry.lastImpact = {
        face,
        speedKmh,
        accepted: false,
        reason: `< ${cfg.minImpactSpeedKmh} km/h`,
        peakDentCm: 0,
      };
      return;
    }

    const normSpeed = Math.max(0, (speedKmh - cfg.minImpactSpeedKmh) / 60);
    const energyFactor = Math.pow(normSpeed, cfg.speedExponent);
    // Ramp cap & radius smoothly from 60 km/h up to 170+ km/h.
    const hsT = Math.max(0, Math.min(1, (speedKmh - 60) / 110));
    const radiusBoost = 1 + hsT * (cfg.highSpeedRadiusBoost - 1);
    const capBoost = 1 + hsT * (cfg.highSpeedDentCapBoost - 1);
    const radius = (0.55 + Math.min(1.0, normSpeed) * 0.7) * cfg.impactRadiusScale * radiusBoost * radiusMult;
    const impulseMag = Math.min(28, energyFactor * 3.1 * cfg.deformationScale);
    const isLongitudinal = Math.abs(dirZ) > Math.abs(dirX) * 0.9;

    // Above 90 km/h, ease yieldThreshold downward so kinetic energy folds metal permanently.
    if (speedKmh > 90) {
      const yieldEase = Math.max(0.45, 1.0 - Math.min(1, (speedKmh - 90) / 110) * 0.45);
      this.activeYieldScale = Math.min(this.activeYieldScale, yieldEase);
    }
    this.activeCapBoost = Math.max(this.activeCapBoost, capBoost);

    let woke = false;
    for (let n = 0; n < SOFT_BODY_NODE_COUNT; n++) {
      const i3 = n * 3;
      const d = Math.hypot(
        this.restPos[i3] - localX,
        this.restPos[i3 + 1] - localY,
        this.restPos[i3 + 2] - localZ,
      );
      if (d >= radius) continue;
      const falloff = 1 - d / radius;
      const w = falloff * falloff * this.getZoneCompliance(this.zoneId[n]);
      const imp = impulseMag * w;
      if (imp <= 0.001) continue;

      this.velocity[i3] += dirX * imp;
      this.velocity[i3 + 1] += dirY * imp + (isLongitudinal ? cfg.bucklingLiftBias * imp : 0);
      this.velocity[i3 + 2] += dirZ * imp;
      woke = true;
    }

    if (woke) {
      this.isActive = true;
      this.activeFrames = 0;
      this.telemetry.lastImpact = {
        face,
        speedKmh,
        accepted: true,
        reason: 'ok',
        peakDentCm: this.telemetry.lastImpact?.peakDentCm ?? 0,
      };
    } else {
      this.telemetry.lastImpact = {
        face,
        speedKmh,
        accepted: false,
        reason: 'no nodes in radius',
        peakDentCm: this.telemetry.lastImpact?.peakDentCm ?? 0,
      };
    }
  }

  /** Synthetic ~65 km/h front-left corner hit for live Debug Menu tuning while parked. */
  injectTestCornerImpact(): void {
    this.injectImpact(0.75, 0.58, 2.28, -0.35, 0.0, -0.94, 65);
  }

  /** Synthetic ~140 km/h front-left high-speed impact for side-by-side preset comparison. */
  injectTestHighSpeedImpact(): void {
    this.injectImpact(0.75, 0.58, 2.28, -0.22, 0.0, -0.975, 140);
  }

  /** Synthetic 6-face test impact trigger for verifying every direction while parked. */
  injectTestFaceImpact(face: TestImpactFace): void {
    switch (face) {
      case 'front':
        this.injectImpact(0.75, 0.58, 2.28, -0.35, 0.0, -0.94, 65);
        break;
      case 'rear':
        this.injectImpact(-0.35, 0.58, -2.28, 0.15, 0.0, 0.99, 65);
        break;
      case 'left':
        this.injectImpact(0.88, 0.68, -0.10, -1.0, 0.0, 0.0, 60);
        break;
      case 'right':
        this.injectImpact(-0.88, 0.68, -0.10, 1.0, 0.0, 0.0, 60);
        break;
      case 'roof':
        this.injectImpact(0.0, 1.35, -0.10, 0.0, -1.0, 0.0, 55);
        break;
      case 'bottom':
        this.injectImpact(0.0, 0.24, 0.20, 0.0, 1.0, 0.0, 60);
        break;
    }
  }

  getSelectedDebugNode(): number {
    return this.selectedDebugNode;
  }

  setSelectedDebugNode(index: number): void {
    this.selectedDebugNode = index >= 0 && index < SOFT_BODY_NODE_COUNT ? index : -1;
    this.telemetry.selectedNode = this.selectedDebugNode;
  }

  /** Raycasts the visible debug cage spheres; returns instance index or -1. */
  pickDebugNode(camera: THREE.PerspectiveCamera, ndcX: number, ndcY: number): number {
    if (!this.debugGroup || !this.debugGroup.visible || !this.debugNodesMesh || !this.debugNodesMesh.visible) {
      return -1;
    }
    this.debugNdc.set(ndcX, ndcY);
    this.debugRaycaster.setFromCamera(this.debugNdc, camera);
    this.debugNodesMesh.updateWorldMatrix(true, false);
    const hits = this.debugRaycaster.intersectObject(this.debugNodesMesh, false);
    if (hits.length === 0) return -1;
    const id = hits[0].instanceId;
    if (id === undefined || id < 0 || id >= SOFT_BODY_NODE_COUNT) return -1;
    this.setSelectedDebugNode(id);
    return id;
  }

  /**
   * Manual debug edit: moves one cage node immediately through the plastic deformation system.
   * Bypasses yield/maxDent/lattice limits for the edited node; returns false if index invalid.
   */
  applyManualNodeOffset(node: number, dx: number, dy: number, dz: number): boolean {
    if (node < 0 || node >= SOFT_BODY_NODE_COUNT) return false;
    if (!Number.isFinite(dx) || !Number.isFinite(dy) || !Number.isFinite(dz)) return false;
    if (dx === 0 && dy === 0 && dz === 0) return true;
    const i3 = node * 3;
    this.plasticOffset[i3] += dx;
    this.plasticOffset[i3 + 1] += dy;
    this.plasticOffset[i3 + 2] += dz;
    this.elasticOffset[i3] = 0;
    this.elasticOffset[i3 + 1] = 0;
    this.elasticOffset[i3 + 2] = 0;
    this.velocity[i3] = 0;
    this.velocity[i3 + 1] = 0;
    this.velocity[i3 + 2] = 0;
    this.manualEdited[node] = 1;
    this.applySkinning();
    this.recomputeNormals();
    return true;
  }

  moveSelectedDebugNode(dx: number, dy: number, dz: number): boolean {
    return this.applyManualNodeOffset(this.selectedDebugNode, dx, dy, dz);
  }

  private applySkinning(): void {
    for (const binding of this.bindings) {
      const arr = binding.posAttr.array as Float32Array;
      const restVerts = binding.restVerts;
      const { vertCount, vertNodeIdx, vertNodeW } = binding;
      for (let v = 0; v < vertCount; v++) {
        const v3 = v * 3;
        const b4 = v * 4;
        let dx = 0;
        let dy = 0;
        let dz = 0;
        for (let k = 0; k < 4; k++) {
          const n3 = vertNodeIdx[b4 + k] * 3;
          const w = vertNodeW[b4 + k];
          dx += w * (this.plasticOffset[n3] + this.elasticOffset[n3]);
          dy += w * (this.plasticOffset[n3 + 1] + this.elasticOffset[n3 + 1]);
          dz += w * (this.plasticOffset[n3 + 2] + this.elasticOffset[n3 + 2]);
        }
        arr[v3] = restVerts[v3] + dx;
        arr[v3 + 1] = restVerts[v3 + 1] + dy;
        arr[v3 + 2] = restVerts[v3 + 2] + dz;
      }
      binding.posAttr.needsUpdate = true;
    }
  }

  private recomputeNormals(): void {
    for (const binding of this.bindings) binding.geom.computeVertexNormals();
  }

  /** Zero-allocation wheel-arch displacement query driven by the nearest lower fender cage node. */
  sampleWheelShift(wheelX: number, wheelZ: number, out: { x: number; y: number; z: number }): void {
    const cfg = CITY_CONFIG.softBody;
    if (!cfg.enabled || cfg.wheelDisplacementScale <= 0 || cfg.maxWheelShift <= 0) {
      out.x = 0;
      out.y = 0;
      out.z = 0;
      return;
    }
    const ix = wheelX < 0 ? 0 : 2;
    const iz = wheelZ > 0 ? 3 : 1;
    const i3 = nodeIndex(ix, 0, iz) * 3;
    const s = cfg.wheelDisplacementScale;
    let dx = this.plasticOffset[i3] * s;
    let dy = this.plasticOffset[i3 + 1] * s * 0.4;
    let dz = this.plasticOffset[i3 + 2] * s;
    const mag = Math.hypot(dx, dy, dz);
    if (mag > cfg.maxWheelShift && mag > 0) {
      const k = cfg.maxWheelShift / mag;
      dx *= k;
      dy *= k;
      dz *= k;
    }
    out.x = dx;
    out.y = dy;
    out.z = dz;
  }

  /**
   * Zero-allocation wheel pose query: displacement + cage-derived toe, camber and bent-rim wobble.
   * Deformation from the 45-node cage drives all 4 wheel hubs through the same plastic/elastic state.
   */
  sampleWheelPose(wheelX: number, wheelZ: number, out: WheelPoseSample): void {
    this.sampleWheelShift(wheelX, wheelZ, this.wheelPoseScratch);
    out.x = this.wheelPoseScratch.x;
    out.y = this.wheelPoseScratch.y;
    out.z = this.wheelPoseScratch.z;
    const cfg = CITY_CONFIG.softBody;
    if (!cfg.enabled) {
      out.toe = 0;
      out.camber = 0;
      out.wobble = 0;
      return;
    }
    const ix = wheelX < 0 ? 0 : 2;
    const iz = wheelZ > 0 ? 3 : 1;
    const lower = nodeIndex(ix, 0, iz) * 3;
    const upper = nodeIndex(ix, 1, iz) * 3;
    const center = nodeIndex(1, 1, iz) * 3;
    const pl = this.plasticOffset;
    const el = this.elasticOffset;
    const dzLowerCenter = (pl[lower + 2] + el[lower + 2]) - (pl[center + 2] + el[center + 2]);
    const dxUpperLower = (pl[upper] + el[upper]) - (pl[lower] + el[lower]);
    const side = wheelX < 0 ? -1 : 1;
    const dispMag = Math.hypot(pl[lower], pl[lower + 1], pl[lower + 2]);
    const s = cfg.wheelDisplacementScale;
    out.toe = THREE.MathUtils.clamp(
      -side * Math.atan2(dzLowerCenter, 0.9) * s * 1.4,
      -0.24,
      0.24,
    );
    out.camber = THREE.MathUtils.clamp(
      -Math.atan2(dxUpperLower, 0.54) * s * 0.9,
      -0.22,
      0.22,
    );
    out.wobble = THREE.MathUtils.clamp((dispMag - cfg.yieldThreshold) * 0.35, 0, 0.055);
  }

  /**
   * Anti-Inversion Safety Clamp: enforces monotonic Z-tier spacing outward from the cabin
   * and prevents left/right outer X-tiers from crossing the vehicle centerline (`x = 0`).
   */
  private clampLatticeOrder(): void {
    const minGapZ = 0.28;
    const minHalfX = 0.18;
    for (let iy = 0; iy < NY; iy++) {
      // Z-tier monotonic guard outward from cabin (iz = 2)
      for (let ix = 0; ix < NX; ix++) {
        // Frontward: iz = 3 then iz = 4
        let prevZ =
          this.restPos[nodeIndex(ix, iy, 2) * 3 + 2] +
          this.plasticOffset[nodeIndex(ix, iy, 2) * 3 + 2];
        for (let iz = 3; iz < NZ; iz++) {
          const node = nodeIndex(ix, iy, iz);
          const i3 = node * 3;
          const curZ = this.restPos[i3 + 2] + this.plasticOffset[i3 + 2];
          if (!this.manualEdited[node] && curZ < prevZ + minGapZ) {
            this.plasticOffset[i3 + 2] = prevZ + minGapZ - this.restPos[i3 + 2];
          }
          prevZ = this.restPos[i3 + 2] + this.plasticOffset[i3 + 2];
        }
        // Rearward: iz = 1 then iz = 0
        prevZ =
          this.restPos[nodeIndex(ix, iy, 2) * 3 + 2] +
          this.plasticOffset[nodeIndex(ix, iy, 2) * 3 + 2];
        for (let iz = 1; iz >= 0; iz--) {
          const node = nodeIndex(ix, iy, iz);
          const i3 = node * 3;
          const curZ = this.restPos[i3 + 2] + this.plasticOffset[i3 + 2];
          if (!this.manualEdited[node] && curZ > prevZ - minGapZ) {
            this.plasticOffset[i3 + 2] = prevZ - minGapZ - this.restPos[i3 + 2];
          }
          prevZ = this.restPos[i3 + 2] + this.plasticOffset[i3 + 2];
        }
      }

      // X-tier centerline guard: left (ix=0) <= -minHalfX, right (ix=2) >= +minHalfX
      for (let iz = 0; iz < NZ; iz++) {
        const lNode = nodeIndex(0, iy, iz);
        const l3 = lNode * 3;
        if (!this.manualEdited[lNode] && this.restPos[l3] + this.plasticOffset[l3] > -minHalfX) {
          this.plasticOffset[l3] = -minHalfX - this.restPos[l3];
        }
        const rNode = nodeIndex(2, iy, iz);
        const r3 = rNode * 3;
        if (!this.manualEdited[rNode] && this.restPos[r3] + this.plasticOffset[r3] < minHalfX) {
          this.plasticOffset[r3] = minHalfX - this.restPos[r3];
        }
      }
    }

    // Y-tier anti-inversion guard: roof (iy=2) stays above beltline+0.16, floorpan (iy=0) stays below beltline-0.16.
    const minGapY = 0.16;
    for (let iz = 0; iz < NZ; iz++) {
      for (let ix = 0; ix < NX; ix++) {
        const mid3 = nodeIndex(ix, 1, iz) * 3;
        const beltY = this.restPos[mid3 + 1] + this.plasticOffset[mid3 + 1];

        const topNode = nodeIndex(ix, 2, iz);
        const top3 = topNode * 3;
        if (!this.manualEdited[topNode] && this.restPos[top3 + 1] + this.plasticOffset[top3 + 1] < beltY + minGapY) {
          this.plasticOffset[top3 + 1] = beltY + minGapY - this.restPos[top3 + 1];
        }
        const botNode = nodeIndex(ix, 0, iz);
        const bot3 = botNode * 3;
        if (!this.manualEdited[botNode] && this.restPos[bot3 + 1] + this.plasticOffset[bot3 + 1] > beltY - minGapY) {
          this.plasticOffset[bot3 + 1] = beltY - minGapY - this.restPos[bot3 + 1];
        }
      }
    }
  }

  /** Advances the 45-node elasto-plastic solver using fixed 1/120 s substeps (0.00 ms when asleep!). */
  step(rawDt: number): boolean {
    const cfg = CITY_CONFIG.softBody;
    if (!cfg.enabled || !this.isActive) {
      this.substepAcc = 0;
      this.telemetry.active = false;
      this.telemetry.stepMs = 0;
      this.telemetry.activeNodes = 0;
      return false;
    }

    const t0 = performance.now();
    const frameDt = Math.min(0.08, Math.max(0, rawDt));
    const fixedDt = 1 / 120;
    this.substepAcc += frameDt;
    const maxSubsteps = 10;
    const kSpring = cfg.springStiffness;
    const cDamp = cfg.springDamping;
    const yieldThr = cfg.yieldThreshold * this.activeYieldScale;
    const maxDentScale = cfg.maxDentScale * this.activeCapBoost;
    const coupling = cfg.neighborCoupling;
    const sleepEps = cfg.sleepEpsilon;

    let maxVel = 0;
    let maxEl = 0;
    let activeNodes = 0;
    let totalDamage = 0;
    let totalCap = 0;
    let ranSubsteps = 0;

    while (this.substepAcc >= fixedDt && ranSubsteps < maxSubsteps) {
      const dt = fixedDt;
      this.substepAcc -= fixedDt;
      ranSubsteps += 1;

      // 1. Elastic spring-damper integration + transient neighbor buckling coupling
      // Couple elasticOffset only (never permanent plasticOffset) so settled dents can sleep at 0.00 ms.
      for (let l = 0; l < this.linksA.length; l++) {
        const a = this.linksA[l] * 3;
        const b = this.linksB[l] * 3;
        for (let c = 0; c < 3; c++) {
          const diff = this.elasticOffset[b + c] - this.elasticOffset[a + c];
          const f = diff * coupling * dt * 28;
          this.velocity[a + c] += f;
          this.velocity[b + c] -= f;
        }
      }

      maxVel = 0;
      maxEl = 0;
      activeNodes = 0;
      totalDamage = 0;
      totalCap = 0;

      for (let n = 0; n < SOFT_BODY_NODE_COUNT; n++) {
        const i3 = n * 3;
        const maxDent = BASE_MAX_DENT[this.zoneId[n]] * maxDentScale;
        totalCap += maxDent;

        for (let c = 0; c < 3; c++) {
          const ex = this.elasticOffset[i3 + c];
          const vx = this.velocity[i3 + c];
          const acc = -kSpring * ex - cDamp * vx;
          const nv = vx + acc * dt;
          const ne = ex + nv * dt;
          this.velocity[i3 + c] = nv;
          this.elasticOffset[i3 + c] = ne;
        }

        // Metallic plasticity rule: transfer excess beyond yieldThreshold permanently into plasticOffset
        const eMag = Math.hypot(
          this.elasticOffset[i3],
          this.elasticOffset[i3 + 1],
          this.elasticOffset[i3 + 2],
        );
        if (eMag > yieldThr) {
          const excessRatio = (eMag - yieldThr) / eMag;
          this.plasticOffset[i3] += this.elasticOffset[i3] * excessRatio;
          this.plasticOffset[i3 + 1] += this.elasticOffset[i3 + 1] * excessRatio;
          this.plasticOffset[i3 + 2] += this.elasticOffset[i3 + 2] * excessRatio;
          const keepRatio = yieldThr / eMag;
          this.elasticOffset[i3] *= keepRatio;
          this.elasticOffset[i3 + 1] *= keepRatio;
          this.elasticOffset[i3 + 2] *= keepRatio;
        }

        // Clamp permanent dent magnitude to per-zone cap
        const pMag = Math.hypot(
          this.plasticOffset[i3],
          this.plasticOffset[i3 + 1],
          this.plasticOffset[i3 + 2],
        );
        if (!this.manualEdited[n] && pMag > maxDent && pMag > 0) {
          const s = maxDent / pMag;
          this.plasticOffset[i3] *= s;
          this.plasticOffset[i3 + 1] *= s;
          this.plasticOffset[i3 + 2] *= s;
        }
        totalDamage += Math.min(pMag, maxDent);

        const vMag = Math.hypot(this.velocity[i3], this.velocity[i3 + 1], this.velocity[i3 + 2]);
        if (vMag > maxVel) maxVel = vMag;
        if (eMag > maxEl) maxEl = eMag;
        if (vMag > sleepEps || eMag > sleepEps) activeNodes++;
      }

      // Enforce monotonic lattice order so high-speed crashes never invert polygons inside-out.
      this.clampLatticeOrder();
    }
    if (ranSubsteps === maxSubsteps && this.substepAcc >= fixedDt) {
      this.substepAcc = this.substepAcc % fixedDt;
    }
    if (ranSubsteps === 0) {
      this.telemetry.stepMs = 0;
      return false;
    }

    // 2. Skin all bound chassis/glass vertices from restPos + sum(w_k * (plastic + elastic))
    this.applySkinning();

    // 3. Sleep automatically when settled (+ guaranteed final normal pass!)
    const settled = maxVel < Math.max(0.01, sleepEps * 10) && maxEl < sleepEps;
    this.activeFrames += 1;
    const interval = Math.max(1, Math.round(cfg.normalRecomputeInterval));
    if (settled || this.activeFrames % interval === 0) {
      this.recomputeNormals();
    }
    if (settled) {
      this.elasticOffset.fill(0);
      this.velocity.fill(0);
      this.isActive = false;
    }

    // 4. Update corner light-break flags
    const thr = cfg.lightBreakThreshold;
    const pMagAt = (idx: number) =>
      Math.hypot(this.plasticOffset[idx * 3], this.plasticOffset[idx * 3 + 1], this.plasticOffset[idx * 3 + 2]);
    this.telemetry.lightsIntact[0] = pMagAt(CORNER_NODE_FL) < thr;
    this.telemetry.lightsIntact[1] = pMagAt(CORNER_NODE_FR) < thr;
    this.telemetry.lightsIntact[2] = pMagAt(CORNER_NODE_RL) < thr;
    this.telemetry.lightsIntact[3] = pMagAt(CORNER_NODE_RR) < thr;

    let peakDent = 0;
    for (let n = 0; n < SOFT_BODY_NODE_COUNT; n++) {
      const i3 = n * 3;
      const pm = Math.hypot(this.plasticOffset[i3], this.plasticOffset[i3 + 1], this.plasticOffset[i3 + 2]);
      if (pm > peakDent) peakDent = pm;
    }
    if (this.telemetry.lastImpact) {
      this.telemetry.lastImpact.peakDentCm = peakDent * 100;
    }
    this.telemetry.active = this.isActive;
    this.telemetry.activeNodes = activeNodes;
    this.telemetry.damagePct = totalCap > 0 ? Math.min(100, (totalDamage / totalCap) * 280) : 0;
    this.telemetry.stepMs = performance.now() - t0;
    return true;
  }

  /** Instantly repairs all 45 cage nodes, restores rest positions/normals & lights, and sleeps. */
  repair(): void {
    this.plasticOffset.fill(0);
    this.elasticOffset.fill(0);
    this.velocity.fill(0);
    this.manualEdited.fill(0);
    this.selectedDebugNode = -1;
    this.telemetry.selectedNode = -1;
    for (const binding of this.bindings) {
      (binding.posAttr.array as Float32Array).set(binding.restVerts);
      binding.posAttr.needsUpdate = true;
      const normAttr = binding.geom.getAttribute('normal') as THREE.BufferAttribute | undefined;
      if (normAttr && binding.restNormals) {
        (normAttr.array as Float32Array).set(binding.restNormals);
        normAttr.needsUpdate = true;
      }
    }
    this.isActive = false;
    this.activeCapBoost = 1.0;
    this.activeYieldScale = 1.0;
    this.telemetry.active = false;
    this.telemetry.damagePct = 0;
    this.telemetry.stepMs = 0;
    this.telemetry.activeNodes = 0;
    this.telemetry.lightsIntact[0] = true;
    this.telemetry.lightsIntact[1] = true;
    this.telemetry.lightsIntact[2] = true;
    this.telemetry.lightsIntact[3] = true;
    this.telemetry.lastImpact = null;
  }

  /** Updates the pre-allocated 3D directional impact preview arrow (0 new shaders, 0 per-frame allocs). */
  syncImpactPreviewArrow(parent: THREE.Object3D, enabled: boolean): void {
    if (!enabled) {
      if (this.previewGroup) this.previewGroup.visible = false;
      return;
    }
    if (!this.previewGroup) {
      this.previewGroup = new THREE.Group();
      this.previewGroup.name = 'softbody-impact-preview';
      const lg = new THREE.BufferGeometry();
      lg.setAttribute('position', new THREE.BufferAttribute(new Float32Array(6), 3).setUsage(THREE.DynamicDrawUsage));
      this.previewLine = new THREE.Line(lg, new THREE.LineBasicMaterial({ color: 0xf97316 }));
      this.previewHead = new THREE.Mesh(
        new THREE.ConeGeometry(0.11, 0.28, 8),
        new THREE.MeshBasicMaterial({ color: 0xf97316 }),
      );
      this.previewGroup.position.y = this.meshOffsetY;
      this.previewGroup.add(this.previewLine, this.previewHead);
      parent.add(this.previewGroup);
    }
    this.previewGroup.visible = true;
    const t = CITY_CONFIG.softBody.tester;
    const ray = computeDirectionalImpactRay(t.azimuthDeg, t.elevationDeg, t.longOffsetM);
    const tailLen = 1.65;
    const sx = ray.contactX + ray.fromX * tailLen;
    const sy = ray.contactY + ray.fromY * tailLen;
    const sz = ray.contactZ + ray.fromZ * tailLen;
    if (this.previewLine) {
      const p = this.previewLine.geometry.getAttribute('position') as THREE.BufferAttribute;
      const a = p.array as Float32Array;
      a[0] = sx; a[1] = sy; a[2] = sz;
      a[3] = ray.contactX; a[4] = ray.contactY; a[5] = ray.contactZ;
      p.needsUpdate = true;
    }
    if (this.previewHead) {
      this.previewHead.position.set(
        ray.contactX + ray.fromX * 0.14,
        ray.contactY + ray.fromY * 0.14,
        ray.contactZ + ray.fromZ * 0.14,
      );
      this.previewHead.quaternion.setFromUnitVectors(
        new THREE.Vector3(0, 1, 0),
        new THREE.Vector3(ray.inwardX, ray.inwardY, ray.inwardZ),
      );
    }
  }

  /** Fires the configured Directional Impact Tester shot through the exact same `injectImpact()` path. */
  injectDirectionalTesterImpact(): DirectionalImpactRay {
    const t = CITY_CONFIG.softBody.tester;
    const ray = computeDirectionalImpactRay(t.azimuthDeg, t.elevationDeg, t.longOffsetM);
    const mult = STRIKE_PROFILE_MULT[t.strikeProfile];
    this.injectImpact(
      ray.contactX,
      ray.contactY,
      ray.contactZ,
      ray.inwardX,
      ray.inwardY,
      ray.inwardZ,
      t.speedKmh,
      mult,
    );
    return ray;
  }

  /** Optional cage debug visualizer (zero cost when off). */
  syncDebugCage(parent: THREE.Object3D, enabled: boolean): void {
    if (!enabled) {
      if (this.debugGroup) this.debugGroup.visible = false;
      if (this.selectedDebugNode !== -1) this.setSelectedDebugNode(-1);
      return;
    }
    if (!this.debugGroup) {
      this.debugGroup = new THREE.Group();
      this.debugGroup.name = 'softbody-cage-debug';
      const sg = new THREE.SphereGeometry(0.07, 8, 8);
      const sm = new THREE.MeshBasicMaterial({ color: 0xffffff });
      this.debugNodesMesh = new THREE.InstancedMesh(sg, sm, SOFT_BODY_NODE_COUNT);
      this.debugNodesMesh.position.y = this.meshOffsetY;
      this.debugNodesMesh.frustumCulled = false;

      const linePos = new Float32Array(this.linksA.length * 6);
      const lg = new THREE.BufferGeometry();
      lg.setAttribute('position', new THREE.BufferAttribute(linePos, 3).setUsage(THREE.DynamicDrawUsage));
      this.debugLinksMesh = new THREE.LineSegments(lg, new THREE.LineBasicMaterial({ color: 0x38bdf8, transparent: true, opacity: 0.5 }));
      this.debugLinksMesh.position.y = this.meshOffsetY;
      this.debugLinksMesh.frustumCulled = false;

      this.debugGroup.add(this.debugNodesMesh, this.debugLinksMesh);
      parent.add(this.debugGroup);
    }
    this.debugGroup.visible = true;

    if (this.debugNodesMesh) {
      for (let n = 0; n < SOFT_BODY_NODE_COUNT; n++) {
        const i3 = n * 3;
        const px = this.restPos[i3] + this.plasticOffset[i3] + this.elasticOffset[i3];
        const py = this.restPos[i3 + 1] + this.plasticOffset[i3 + 1] + this.elasticOffset[i3 + 1];
        const pz = this.restPos[i3 + 2] + this.plasticOffset[i3 + 2] + this.elasticOffset[i3 + 2];
        this.tmpMat.makeTranslation(px, py, pz);
        this.debugNodesMesh.setMatrixAt(n, this.tmpMat);

        const pMag = Math.hypot(this.plasticOffset[i3], this.plasticOffset[i3 + 1], this.plasticOffset[i3 + 2]);
        const eMag = Math.hypot(this.elasticOffset[i3], this.elasticOffset[i3 + 1], this.elasticOffset[i3 + 2]);
        this.tmpColor.setHex(
          n === this.selectedDebugNode
            ? 0x22d3ee
            : pMag > 0.02
              ? 0xef4444
              : eMag > 0.005
                ? 0xfacc15
                : 0x22c55e,
        );
        this.debugNodesMesh.setColorAt(n, this.tmpColor);
        if (n === this.selectedDebugNode) {
          this.tmpScale.setScalar(1.35);
          this.tmpMat.scale(this.tmpScale);
          this.debugNodesMesh.setMatrixAt(n, this.tmpMat);
        }
      }
      this.debugNodesMesh.instanceMatrix.needsUpdate = true;
      if (this.debugNodesMesh.instanceColor) this.debugNodesMesh.instanceColor.needsUpdate = true;
    }

    if (this.debugLinksMesh) {
      const lp = this.debugLinksMesh.geometry.getAttribute('position') as THREE.BufferAttribute;
      const arr = lp.array as Float32Array;
      for (let l = 0; l < this.linksA.length; l++) {
        const a3 = this.linksA[l] * 3;
        const b3 = this.linksB[l] * 3;
        const o = l * 6;
        arr[o] = this.restPos[a3] + this.plasticOffset[a3] + this.elasticOffset[a3];
        arr[o + 1] = this.restPos[a3 + 1] + this.plasticOffset[a3 + 1] + this.elasticOffset[a3 + 1];
        arr[o + 2] = this.restPos[a3 + 2] + this.plasticOffset[a3 + 2] + this.elasticOffset[a3 + 2];
        arr[o + 3] = this.restPos[b3] + this.plasticOffset[b3] + this.elasticOffset[b3];
        arr[o + 4] = this.restPos[b3 + 1] + this.plasticOffset[b3 + 1] + this.elasticOffset[b3 + 1];
        arr[o + 5] = this.restPos[b3 + 2] + this.plasticOffset[b3 + 2] + this.elasticOffset[b3 + 2];
      }
      lp.needsUpdate = true;
    }
  }

  dispose(): void {
    if (this.previewGroup) {
      this.previewLine?.geometry.dispose();
      (this.previewLine?.material as THREE.Material | undefined)?.dispose();
      this.previewHead?.geometry.dispose();
      (this.previewHead?.material as THREE.Material | undefined)?.dispose();
      this.previewGroup.removeFromParent();
      this.previewGroup = null;
      this.previewLine = null;
      this.previewHead = null;
    }
    if (this.debugGroup) {
      this.debugNodesMesh?.geometry.dispose();
      (this.debugNodesMesh?.material as THREE.Material | undefined)?.dispose();
      this.debugLinksMesh?.geometry.dispose();
      (this.debugLinksMesh?.material as THREE.Material | undefined)?.dispose();
      this.debugGroup.parent?.remove(this.debugGroup);
      this.debugGroup = null;
    }
  }
}
