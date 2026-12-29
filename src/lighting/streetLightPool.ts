import * as THREE from 'three';
import { CITY_CONFIG } from '../config/cityConfig';

export const POOLED_SPOTLIGHT_COUNT = 12;
const REASSIGN_INTERVAL_MS = 150;
const REASSIGN_MOVE_DIST_SQ = 16; // 4.0m^2

export interface StreetLightPoolOptions {
  count?: number;
  color?: number;
  distance?: number;
  angle?: number;
  penumbra?: number;
  decay?: number;
}

/**
 * High-performance nearest-N pooled THREE.SpotLight manager (`castShadow = false`).
 * Dynamically binds 12 shadowless spotlights to the nearest visible streetlamps around
 * the camera so real 3D PBR lighting & specular highlights hit asphalt, cars, curbs,
 * trees, and lower stone facades at < 0.3ms GPU cost.
 */
export class StreetLightPool {
  readonly lights: THREE.SpotLight[] = [];
  private readonly group = new THREE.Group();
  private readonly frustum = new THREE.Frustum();
  private readonly projScreenMatrix = new THREE.Matrix4();
  private readonly lastCamPos = new THREE.Vector3(Infinity, Infinity, Infinity);
  private lastAssignTime = -Infinity;
  private lampPositions: THREE.Vector3[] = [];

  constructor(scene: THREE.Scene, options: StreetLightPoolOptions = {}) {
    const count = options.count ?? POOLED_SPOTLIGHT_COUNT;
    const color = options.color ?? 0xffb86b;
    const distance = options.distance ?? 28;
    const angle = options.angle ?? Math.PI / 2.6;
    const penumbra = options.penumbra ?? 0.85;
    const decay = options.decay ?? 1.6;

    this.group.name = 'street-light-pool';

    for (let i = 0; i < count; i++) {
      const spot = new THREE.SpotLight(color, 0, distance, angle, penumbra, decay);
      spot.castShadow = false; // Zero shadow-pass cost
      spot.visible = false;
      spot.position.set(0, 5.4, 0);
      spot.target.position.set(0, 0, 0);
      this.group.add(spot);
      this.group.add(spot.target);
      this.lights.push(spot);
    }

    scene.add(this.group);
  }

  /** Replaces cached streetlamp luminaire world positions whenever chunks stream in/out. */
  setLampPositions(positions: THREE.Vector3[]): void {
    this.lampPositions = positions;
    this.lastAssignTime = -Infinity;
  }

  /** Reassigns the 12 pooled SpotLights every 150ms or when camera moves > 4m. */
  update(camera: THREE.Camera, nowMs: number, nightFactor: number, force = false): void {
    const enabled =
      CITY_CONFIG.streetscape.enabled &&
      CITY_CONFIG.streetscape.pooledSpotLights &&
      CITY_CONFIG.lighting.enabled;

    if (!enabled || this.lampPositions.length === 0 || nightFactor <= 0.05) {
      for (const light of this.lights) {
        light.visible = false;
        light.intensity = 0;
      }
      return;
    }

    const baseIntensity = CITY_CONFIG.streetscape.spotLightIntensity * Math.min(1, nightFactor * 1.25);
    const movedSq = camera.position.distanceToSquared(this.lastCamPos);
    const shouldReassign =
      force || movedSq > REASSIGN_MOVE_DIST_SQ || nowMs - this.lastAssignTime >= REASSIGN_INTERVAL_MS;

    if (!shouldReassign) {
      for (const light of this.lights) {
        if (light.visible) light.intensity = baseIntensity;
      }
      return;
    }

    this.lastCamPos.copy(camera.position);
    this.lastAssignTime = nowMs;

    camera.updateMatrixWorld();
    this.projScreenMatrix.multiplyMatrices(camera.projectionMatrix, camera.matrixWorldInverse);
    this.frustum.setFromProjectionMatrix(this.projScreenMatrix);

    const camX = camera.position.x;
    const camZ = camera.position.z;

    // Score lamps: prioritize in-frustum lamps closest to camera.
    const scored: Array<{ pos: THREE.Vector3; score: number }> = [];
    for (let i = 0; i < this.lampPositions.length; i++) {
      const p = this.lampPositions[i];
      const dx = p.x - camX;
      const dz = p.z - camZ;
      const distSq = dx * dx + dz * dz;
      if (distSq > 160 * 160) continue;
      const inFrustum = this.frustum.containsPoint(p);
      scored.push({ pos: p, score: inFrustum ? distSq : distSq * 4.0 + 400 });
    }

    scored.sort((a, b) => a.score - b.score);

    const activeCount = Math.min(this.lights.length, scored.length);
    for (let i = 0; i < this.lights.length; i++) {
      const light = this.lights[i];
      if (i < activeCount) {
        const p = scored[i].pos;
        light.position.set(p.x, p.y, p.z);
        light.target.position.set(p.x, 0, p.z);
        light.target.updateMatrixWorld();
        light.intensity = baseIntensity;
        light.visible = true;
      } else {
        light.visible = false;
        light.intensity = 0;
      }
    }
  }

  dispose(scene: THREE.Scene): void {
    for (const light of this.lights) {
      light.dispose();
    }
    scene.remove(this.group);
    this.lights.length = 0;
    this.lampPositions = [];
  }
}
