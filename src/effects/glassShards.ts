import * as THREE from 'three';
import { RENDER_ORDER } from '../rendering/renderOrder';

/**
 * Low-cost pooled glass shard burst effect (1 draw call while shards are alive, 0 when idle).
 * Pre-allocated typed arrays + deterministic LCG keep spawning/updating allocation-free.
 */
export class GlassShardSystem {
  private readonly mesh: THREE.InstancedMesh;
  private readonly geom: THREE.PlaneGeometry;
  private readonly mat: THREE.MeshBasicMaterial;
  private readonly capacity: number;
  private readonly pos: Float32Array;
  private readonly vel: Float32Array;
  private readonly rot: Float32Array;
  private readonly angVel: Float32Array;
  private readonly life: Float32Array;
  private readonly maxLife: Float32Array;
  private readonly scale: Float32Array;
  private readonly alive: Uint8Array;
  private activeCount = 0;
  private hasAlive = false;
  private cursor = 0;
  private rngState = 0x9e3779b9;
  private readonly tmpPos = new THREE.Vector3();
  private readonly tmpQuat = new THREE.Quaternion();
  private readonly tmpEuler = new THREE.Euler();
  private readonly tmpScale = new THREE.Vector3();
  private readonly tmpMat = new THREE.Matrix4();

  constructor(scene: THREE.Scene, capacity = 192) {
    this.capacity = capacity;
    this.pos = new Float32Array(capacity * 3);
    this.vel = new Float32Array(capacity * 3);
    this.rot = new Float32Array(capacity * 3);
    this.angVel = new Float32Array(capacity * 3);
    this.life = new Float32Array(capacity);
    this.maxLife = new Float32Array(capacity);
    this.scale = new Float32Array(capacity);
    this.alive = new Uint8Array(capacity);

    // Small angular shard quad; DoubleSide is intentional for thin glass slivers.
    this.geom = new THREE.PlaneGeometry(0.085, 0.055);
    this.mat = new THREE.MeshBasicMaterial({
      color: 0xcfe8f5,
      transparent: true,
      opacity: 0.62,
      depthWrite: false,
      side: THREE.DoubleSide,
      polygonOffset: true,
      polygonOffsetFactor: -2,
      polygonOffsetUnits: -2,
    });
    this.mesh = new THREE.InstancedMesh(this.geom, this.mat, capacity);
    this.mesh.name = 'vehicle-glass-shards';
    this.mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
    this.mesh.count = 0;
    this.mesh.visible = false;
    this.mesh.frustumCulled = false;
    this.mesh.castShadow = false;
    this.mesh.receiveShadow = false;
    this.mesh.renderOrder = RENDER_ORDER.INFINITE_GROUND + 3;
    scene.add(this.mesh);
  }

  private nextRandom(): number {
    // Numerical Recipes LCG; deterministic and allocation-free.
    this.rngState = (Math.imul(this.rngState, 1664525) + 1013904223) >>> 0;
    return this.rngState / 0xffffffff;
  }

  /** Spawns a shard burst at a world-space pane center. */
  spawnBurst(
    centerX: number,
    centerY: number,
    centerZ: number,
    halfExtents: [number, number, number],
    count: number,
    baseVelX = 0,
    baseVelY = 0,
    baseVelZ = 0,
  ): void {
    const n = Math.max(1, Math.min(32, Math.round(count)));
    for (let s = 0; s < n; s++) {
      let idx = -1;
      for (let k = 0; k < this.capacity; k++) {
        const probe = (this.cursor + k) % this.capacity;
        if (!this.alive[probe]) {
          idx = probe;
          this.cursor = (probe + 1) % this.capacity;
          break;
        }
      }
      if (idx < 0) {
        idx = this.cursor;
        this.cursor = (this.cursor + 1) % this.capacity;
      }
      const i3 = idx * 3;
      const rx = this.nextRandom() * 2 - 1;
      const ry = this.nextRandom() * 2 - 1;
      const rz = this.nextRandom() * 2 - 1;
      this.pos[i3] = centerX + rx * halfExtents[0] * 0.85;
      this.pos[i3 + 1] = centerY + ry * halfExtents[1] * 0.85;
      this.pos[i3 + 2] = centerZ + rz * halfExtents[2] * 0.85;

      const speed = 1.2 + this.nextRandom() * 3.2;
      const dx = rx * 0.75 + (this.nextRandom() - 0.5) * 1.1;
      const dy = Math.abs(ry) * 0.55 + 0.45 + this.nextRandom() * 0.9;
      const dz = rz * 0.75 + (this.nextRandom() - 0.5) * 1.1;
      const len = Math.hypot(dx, dy, dz) || 1;
      this.vel[i3] = (dx / len) * speed + baseVelX * 0.35;
      this.vel[i3 + 1] = (dy / len) * speed + baseVelY * 0.25 + 0.8;
      this.vel[i3 + 2] = (dz / len) * speed + baseVelZ * 0.35;

      this.rot[i3] = this.nextRandom() * Math.PI * 2;
      this.rot[i3 + 1] = this.nextRandom() * Math.PI * 2;
      this.rot[i3 + 2] = this.nextRandom() * Math.PI * 2;
      this.angVel[i3] = (this.nextRandom() * 2 - 1) * 12;
      this.angVel[i3 + 1] = (this.nextRandom() * 2 - 1) * 12;
      this.angVel[i3 + 2] = (this.nextRandom() * 2 - 1) * 12;
      const l = 0.65 + this.nextRandom() * 0.75;
      this.life[idx] = l;
      this.maxLife[idx] = l;
      this.scale[idx] = 0.65 + this.nextRandom() * 0.9;
      this.alive[idx] = 1;
    }
    this.hasAlive = true;
  }

  update(dtRaw: number): void {
    if (!this.hasAlive && this.activeCount === 0 && this.mesh.visible === false) return;
    const dt = Math.min(0.05, Math.max(0, dtRaw));
    let write = 0;
    for (let i = 0; i < this.capacity; i++) {
      if (!this.alive[i]) continue;
      let remaining = this.life[i] - dt;
      const i3 = i * 3;
      if (remaining <= 0) {
        this.alive[i] = 0;
        continue;
      }
      let px = this.pos[i3] + this.vel[i3] * dt;
      let py = this.pos[i3 + 1] + this.vel[i3 + 1] * dt;
      let pz = this.pos[i3 + 2] + this.vel[i3 + 2] * dt;
      let vx = this.vel[i3];
      let vy = this.vel[i3 + 1] - 9.81 * dt;
      let vz = this.vel[i3 + 2];
      if (py < 0.02) {
        py = 0.02;
        vy = Math.abs(vy) * 0.22;
        vx *= 0.55;
        vz *= 0.55;
        if (Math.abs(vy) < 0.35) vy = 0;
      }
      this.pos[i3] = px;
      this.pos[i3 + 1] = py;
      this.pos[i3 + 2] = pz;
      this.vel[i3] = vx;
      this.vel[i3 + 1] = vy;
      this.vel[i3 + 2] = vz;
      this.rot[i3] += this.angVel[i3] * dt;
      this.rot[i3 + 1] += this.angVel[i3 + 1] * dt;
      this.rot[i3 + 2] += this.angVel[i3 + 2] * dt;
      remaining = Math.max(0, remaining);
      this.life[i] = remaining;
      const fade = Math.min(1, remaining / Math.max(0.05, this.maxLife[i]) * 1.6);
      this.tmpPos.set(px, py, pz);
      this.tmpEuler.set(this.rot[i3], this.rot[i3 + 1], this.rot[i3 + 2]);
      this.tmpQuat.setFromEuler(this.tmpEuler);
      this.tmpScale.setScalar(this.scale[i] * fade);
      this.tmpMat.compose(this.tmpPos, this.tmpQuat, this.tmpScale);
      this.mesh.setMatrixAt(write, this.tmpMat);
      write += 1;
    }
    this.activeCount = write;
    this.hasAlive = write > 0;
    this.mesh.count = write;
    this.mesh.visible = write > 0;
    if (write > 0) this.mesh.instanceMatrix.needsUpdate = true;
  }

  getActiveCount(): number {
    return this.activeCount;
  }

  dispose(): void {
    this.mesh.parent?.remove(this.mesh);
    this.geom.dispose();
    this.mat.dispose();
  }
}
