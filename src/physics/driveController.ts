import * as THREE from 'three';
import { CITY_CONFIG } from '../config/cityConfig';
import { type CityConfig, getCellSize } from '../world/config';
import { createSportCoupeGeometry, createSportCoupeMaterial, SPORT_COUPE_PALETTE } from '../world/sportCoupe';
import { type DriveInput, JoltPhysicsWorld } from './joltWorld';

export class DriveModeController {
  readonly carGroup = new THREE.Group();
  readonly debugCollidersGroup = new THREE.Group();
  private readonly carMesh: THREE.Mesh;
  private readonly shadowMesh: THREE.Mesh;
  private readonly carGeom: THREE.BufferGeometry;
  private readonly carMat: THREE.MeshStandardMaterial;
  private readonly shadowGeom: THREE.PlaneGeometry;
  private readonly shadowMat: THREE.MeshBasicMaterial;
  private readonly config: CityConfig;
  private readonly cellSize: number;

  private jolt: JoltPhysicsWorld | null = null;
  private initializing = false;
  private active = false;
  private readonly keys = new Set<string>();

  // Saved camera state for clean exit restore
  private savedPos = new THREE.Vector3();
  private savedQuat = new THREE.Quaternion();
  private savedFov = 70;

  // Reusable camera/car scratch objects (zero per-frame allocations)
  private readonly carPos = new THREE.Vector3();
  private readonly carQuat = new THREE.Quaternion();
  private readonly camTargetPos = new THREE.Vector3();
  private readonly camTargetLook = new THREE.Vector3();
  private readonly camCurrentPos = new THREE.Vector3();
  private readonly camCurrentLook = new THREE.Vector3();
  private readonly fwd = new THREE.Vector3();
  private readonly up = new THREE.Vector3(0, 1, 0);
  private readonly input: DriveInput = { throttle: 0, brake: 0, steer: 0, handbrake: 0, reverse: false };
  private smoothSteer = 0;

  private readonly onKeyDown: (e: KeyboardEvent) => void;
  private readonly onKeyUp: (e: KeyboardEvent) => void;

  constructor(private readonly scene: THREE.Scene, private readonly camera: THREE.PerspectiveCamera, config: CityConfig) {
    this.config = config;
    this.cellSize = getCellSize(config);

    // Reuse our single PS3-era BMW coupe geometry & shader (zero extra shader programs!).
    this.carGeom = createSportCoupeGeometry();
    this.carMat = createSportCoupeMaterial();
    // Apply vibrant Portimao Blue metallic paint directly to the player's coupe.
    this.carMat.color.setHex(SPORT_COUPE_PALETTE[1]);
    this.carMesh = new THREE.Mesh(this.carGeom, this.carMat);
    this.carMesh.name = 'player-bmw-coupe';
    this.carMesh.castShadow = true;
    this.carMesh.receiveShadow = true;
    // Offset vertically down by ride height so tires rest flush at y = 0.0.
    this.carMesh.position.y = -0.795;

    this.shadowGeom = new THREE.PlaneGeometry(2.25, 4.95);
    this.shadowGeom.rotateX(-Math.PI / 2);
    this.shadowMat = new THREE.MeshBasicMaterial({
      color: 0x05070a,
      transparent: true,
      opacity: 0.45,
      depthWrite: false,
    });
    this.shadowMesh = new THREE.Mesh(this.shadowGeom, this.shadowMat);
    this.shadowMesh.name = 'player-car-contact-shadow';
    this.shadowMesh.position.y = -0.787;

    this.carGroup.name = 'player-vehicle-root';
    this.carGroup.add(this.carMesh, this.shadowMesh);
    this.carGroup.visible = false;
    this.debugCollidersGroup.name = 'jolt-debug-colliders';
    this.debugCollidersGroup.visible = false;
    this.scene.add(this.carGroup, this.debugCollidersGroup);

    this.onKeyDown = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
      this.keys.add(e.code);
      if (!this.active) return;
      if (e.code === 'KeyR') {
        e.preventDefault();
        this.resetCar();
      } else if (e.code === 'KeyB') {
        e.preventDefault();
        CITY_CONFIG.driving.cameraView = CITY_CONFIG.driving.cameraView === 'chase' ? 'hood' : 'chase';
      }
    };
    this.onKeyUp = (e: KeyboardEvent) => {
      this.keys.delete(e.code);
    };
    window.addEventListener('keydown', this.onKeyDown);
    window.addEventListener('keyup', this.onKeyUp);
  }

  isActive(): boolean {
    return this.active;
  }

  isLoading(): boolean {
    return this.initializing;
  }

  getCarPosition(): THREE.Vector3 {
    return this.carPos;
  }

  getTelemetry() {
    return this.jolt?.telemetry ?? null;
  }

  async enter(): Promise<void> {
    if (this.active || this.initializing) return;
    if (!this.jolt) {
      this.initializing = true;
      try {
        this.jolt = await JoltPhysicsWorld.create(this.config);
      } finally {
        this.initializing = false;
      }
    }
    this.savedPos.copy(this.camera.position);
    this.savedQuat.copy(this.camera.quaternion);
    this.savedFov = this.camera.fov;
    this.active = true;
    CITY_CONFIG.driving.enabled = true;
    this.carGroup.visible = true;
    this.jolt.resetToNearestLane(this.camera.position.x, this.camera.position.z, Math.PI);
    this.jolt.getInterpolatedChassis(this.carPos, this.carQuat);
    this.carGroup.position.copy(this.carPos);
    this.carGroup.quaternion.copy(this.carQuat);
    this.fwd.set(0, 0, 1).applyQuaternion(this.carQuat);
    this.camCurrentPos.copy(this.carPos).addScaledVector(this.fwd, -6.2).setY(this.carPos.y + 2.2);
    this.camCurrentLook.copy(this.carPos).addScaledVector(this.fwd, 4.0).setY(this.carPos.y + 1.0);
  }

  exit(): void {
    if (!this.active) return;
    this.active = false;
    CITY_CONFIG.driving.enabled = false;
    this.carGroup.visible = false;
    this.debugCollidersGroup.visible = false;
    this.camera.position.copy(this.savedPos);
    this.camera.quaternion.copy(this.savedQuat);
    this.camera.fov = this.savedFov;
    this.camera.updateProjectionMatrix();
  }

  async toggle(): Promise<void> {
    if (this.active) this.exit();
    else await this.enter();
  }

  resetCar(): void {
    this.jolt?.resetToNearestLane(this.carPos.x, this.carPos.z);
  }

  syncLiveTuning(): void {
    this.jolt?.syncLiveTuning();
    if (this.jolt) {
      this.jolt.syncDebugColliders(this.debugCollidersGroup, this.active && CITY_CONFIG.driving.showColliders);
    }
  }

  private pollInput(dt: number): void {
    let throttle = (this.keys.has('KeyW') || this.keys.has('ArrowUp')) ? 1 : 0;
    let brake = (this.keys.has('KeyS') || this.keys.has('ArrowDown')) ? 1 : 0;
    // Jolt SetDriverInput expects +1 = steer right, -1 = steer left.
    let rawSteer =
      (this.keys.has('KeyD') || this.keys.has('ArrowRight') ? 1 : 0) -
      (this.keys.has('KeyA') || this.keys.has('ArrowLeft') ? 1 : 0);
    let handbrake = this.keys.has('Space') ? 1 : 0;

    // Optional Gamepad analog triggers + left stick steering (+1 = right, -1 = left).
    const pads = typeof navigator !== 'undefined' && navigator.getGamepads ? navigator.getGamepads() : [];
    const pad = pads.find((p) => p && p.connected);
    if (pad) {
      const stickX = pad.axes[0] ?? 0;
      if (Math.abs(stickX) > 0.08) rawSteer = stickX;
      const rt = pad.buttons[7]?.value ?? 0;
      const lt = pad.buttons[6]?.value ?? 0;
      if (rt > 0.05) throttle = Math.max(throttle, rt);
      if (lt > 0.05) brake = Math.max(brake, lt);
      if (pad.buttons[0]?.pressed) handbrake = 1;
    }

    // Smooth steering for natural keyboard control.
    const rate = rawSteer !== 0 ? 7.5 : 10.5;
    this.smoothSteer += (rawSteer - this.smoothSteer) * (1 - Math.exp(-dt * rate));

    const speedKmh = this.jolt?.telemetry.speedKmh ?? 0;
    const reversing = brake > 0.1 && throttle < 0.05 && speedKmh < 3.5;

    this.input.throttle = reversing ? brake : throttle;
    this.input.brake = reversing ? 0 : brake;
    this.input.reverse = reversing;
    this.input.steer = this.smoothSteer;
    this.input.handbrake = handbrake;
  }

  /** Steps Jolt physics, syncs visual coupe, and drives spring-damped Chase / Hood camera. */
  update(dt: number): boolean {
    if (!this.active || !this.jolt) return false;

    this.pollInput(dt);
    this.jolt.step(dt, this.input);
    this.jolt.getInterpolatedChassis(this.carPos, this.carQuat);
    this.carGroup.position.copy(this.carPos);
    this.carGroup.quaternion.copy(this.carQuat);
    this.jolt.syncDebugColliders(this.debugCollidersGroup, CITY_CONFIG.driving.showColliders);

    this.fwd.set(0, 0, 1).applyQuaternion(this.carQuat);
    const speedRatio = Math.min(1, this.jolt.telemetry.speedKmh / 200);

    if (CITY_CONFIG.driving.cameraView === 'hood') {
      this.camTargetPos.copy(this.carPos).addScaledVector(this.fwd, 0.45).addScaledVector(this.up, 0.92);
      this.camTargetLook.copy(this.carPos).addScaledVector(this.fwd, 18.0).addScaledVector(this.up, 0.72);
      this.camera.position.copy(this.camTargetPos);
      this.camera.lookAt(this.camTargetLook);
    } else {
      const dist = 5.6 + speedRatio * 1.1;
      const height = 2.05 + speedRatio * 0.25;
      this.camTargetPos.copy(this.carPos).addScaledVector(this.fwd, -dist).addScaledVector(this.up, height);
      // Clamp against nearby building box bounds so chase camera never clips inside walls.
      const half = this.config.buildingSize * 0.5 + 0.55;
      const bx = Math.round(this.camTargetPos.x / this.cellSize) * this.cellSize;
      const bz = Math.round(this.camTargetPos.z / this.cellSize) * this.cellSize;
      const dx = this.camTargetPos.x - bx;
      const dz = this.camTargetPos.z - bz;
      if (Math.abs(dx) < half && Math.abs(dz) < half) {
        if (Math.abs(dx) > Math.abs(dz)) {
          this.camTargetPos.x = bx + Math.sign(dx || 1) * half;
        } else {
          this.camTargetPos.z = bz + Math.sign(dz || 1) * half;
        }
      }
      this.camTargetLook.copy(this.carPos).addScaledVector(this.fwd, 4.5).addScaledVector(this.up, 0.85);
      const damp = 1 - Math.exp(-dt * 9.0);
      this.camCurrentPos.lerp(this.camTargetPos, damp);
      this.camCurrentLook.lerp(this.camTargetLook, damp);
      this.camera.position.copy(this.camCurrentPos);
      this.camera.lookAt(this.camCurrentLook);
    }

    // Subtle speed-widening FOV (48° -> 56°).
    const targetFov = 48 + speedRatio * 8;
    if (Math.abs(this.camera.fov - targetFov) > 0.05) {
      this.camera.fov += (targetFov - this.camera.fov) * (1 - Math.exp(-dt * 6.0));
      this.camera.updateProjectionMatrix();
    }

    return true;
  }

  dispose(): void {
    window.removeEventListener('keydown', this.onKeyDown);
    window.removeEventListener('keyup', this.onKeyUp);
    this.jolt?.dispose();
    this.jolt = null;
    this.scene.remove(this.carGroup, this.debugCollidersGroup);
    this.carGeom.dispose();
    this.carMat.dispose();
    this.shadowGeom.dispose();
    this.shadowMat.dispose();
  }
}
