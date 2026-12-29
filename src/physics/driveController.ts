import * as THREE from 'three';
import { CITY_CONFIG, type DriveCameraView, type StabilityMode } from '../config/cityConfig';
import { type CityConfig, getCellSize } from '../world/config';
import {
  createSportCoupeGeometry,
  createSportCoupeGeometrySplit,
  createSportCoupeMaterial,
  SPORT_COUPE_PALETTE,
  type SplitSportCoupeGeometries,
} from '../world/sportCoupe';
import { VehicleAudioEngine } from '../audio/vehicleAudio';
import { VehicleContactShadowSystem } from '../effects/contactShadows';
import { SkidmarkSystem } from '../effects/skidmarks';
import { GamepadDriveInput } from './gamepadInput';
import { type DriveInput, type ImpactEvent, JoltPhysicsWorld } from './joltWorld';

const CAMERA_CYCLE: readonly DriveCameraView[] = ['close-chase', 'far-chase', 'hood', 'cinematic'];
const STABILITY_CYCLE: readonly StabilityMode[] = ['dsc-on', 'mdm', 'dsc-off'];

export class DriveModeController {
  readonly carGroup = new THREE.Group();
  readonly debugCollidersGroup = new THREE.Group();
  private readonly carMesh: THREE.Mesh;
  private readonly carSplit: SplitSportCoupeGeometries;
  private readonly wheelHubs: THREE.Group[] = [];
  private readonly wheelSpins: THREE.Mesh[] = [];
  private readonly wheelSpinAngle = [0, 0, 0, 0];
  private readonly carMat: THREE.MeshStandardMaterial;
  private readonly contactShadows: VehicleContactShadowSystem;
  private readonly brokenLampMesh: THREE.InstancedMesh;
  private readonly brokenHydrantMesh: THREE.InstancedMesh;
  private readonly movedCarMesh: THREE.InstancedMesh;
  private readonly brokenLampGeom: THREE.CylinderGeometry;
  private readonly brokenHydrantGeom: THREE.CylinderGeometry;
  private readonly movedCarGeom: THREE.BufferGeometry;
  private readonly brokenLampMat: THREE.MeshStandardMaterial;
  private readonly brokenHydrantMat: THREE.MeshStandardMaterial;
  private readonly tmpDynPos = new THREE.Vector3();
  private readonly tmpDynQuat = new THREE.Quaternion();
  private readonly tmpDynMat = new THREE.Matrix4();
  private readonly tmpDynScale = new THREE.Vector3(1, 1, 1);
  private readonly tmpColor = new THREE.Color();
  private readonly tmpEuler = new THREE.Euler(0, 0, 0, 'YXZ');
  private readonly pendingImpacts: ImpactEvent[] = [];
  private camShakeAmp = 0;
  private camShakePhase = 0;
  private readonly config: CityConfig;
  private readonly cellSize: number;
  private readonly gamepad = new GamepadDriveInput();
  readonly audio = new VehicleAudioEngine();
  readonly skidmarks: SkidmarkSystem;

  private jolt: JoltPhysicsWorld | null = null;
  private initializing = false;
  private active = false;
  private readonly keys = new Set<string>();

  // Saved camera state for clean exit restore
  private savedPos = new THREE.Vector3();
  private savedQuat = new THREE.Quaternion();
  private savedFov = 70;

  // GTA V-style free camera orbit state
  private orbitYaw = 0;
  private orbitPitch = 0.14;
  private orbitIdleSec = 0;
  private cinematicTime = 0;

  // Reusable camera/car scratch objects (zero per-frame allocations)
  private readonly carPos = new THREE.Vector3();
  private readonly carQuat = new THREE.Quaternion();
  private readonly camTargetPos = new THREE.Vector3();
  private readonly camTargetLook = new THREE.Vector3();
  private readonly camCurrentPos = new THREE.Vector3();
  private readonly camCurrentLook = new THREE.Vector3();
  private readonly fwd = new THREE.Vector3();
  private readonly right = new THREE.Vector3();
  private readonly up = new THREE.Vector3(0, 1, 0);
  private readonly orbitOffset = new THREE.Vector3();
  private readonly input: DriveInput = { throttle: 0, brake: 0, steer: 0, handbrake: 0, reverse: false };
  private smoothSteer = 0;

  private readonly onKeyDown: (e: KeyboardEvent) => void;
  private readonly onKeyUp: (e: KeyboardEvent) => void;

  constructor(private readonly scene: THREE.Scene, private readonly camera: THREE.PerspectiveCamera, config: CityConfig) {
    this.config = config;
    this.cellSize = getCellSize(config);

    // Reuse our single PS3-era BMW coupe material (+0 shader programs!) with split 2-node wheels.
    this.carSplit = createSportCoupeGeometrySplit();
    this.carMat = createSportCoupeMaterial();
    // Apply vibrant Portimao Blue metallic paint directly to the player's coupe.
    this.carMat.color.setHex(SPORT_COUPE_PALETTE[1]);
    this.carMesh = new THREE.Mesh(this.carSplit.chassis, this.carMat);
    this.carMesh.name = 'player-bmw-coupe';
    this.carMesh.castShadow = true;
    this.carMesh.receiveShadow = true;
    // Offset vertically down by ride height (~0.735m) so tires rest flush at y = 0.0.
    this.carMesh.position.y = -0.735;

    this.carGroup.name = 'player-vehicle-root';
    this.carGroup.add(this.carMesh);

    // Decoupled ground-projected, yaw-only feathered contact shadows (never pitch/roll/flip with chassis).
    this.contactShadows = new VehicleContactShadowSystem(this.scene);

    // 2-node wheel hierarchy: wheelHub (steer + suspension + stationary red caliper)
    //                        -> wheelSpin (tyre + 5-spoke alloy rim + brake rotor spinning around +X)
    const wheelNames = ['FR', 'FL', 'RR', 'RL'];
    for (let i = 0; i < 4; i++) {
      const wd = this.carSplit.wheels[i];
      const hub = new THREE.Group();
      hub.name = `wheelHub_${wheelNames[i]}`;
      hub.position.set(wd.x, -0.36, wd.z);

      const caliperMesh = new THREE.Mesh(wd.caliper, this.carMat);
      caliperMesh.name = `wheelCaliper_${wheelNames[i]}`;
      caliperMesh.castShadow = false;
      caliperMesh.receiveShadow = true;

      const spinMesh = new THREE.Mesh(wd.spin, this.carMat);
      spinMesh.name = `wheelSpin_${wheelNames[i]}`;
      spinMesh.castShadow = false;
      spinMesh.receiveShadow = true;

      hub.add(caliperMesh, spinMesh);
      this.carGroup.add(hub);
      this.wheelHubs.push(hub);
      this.wheelSpins.push(spinMesh);
    }
    this.carGroup.visible = false;
    this.debugCollidersGroup.name = 'jolt-debug-colliders';
    this.debugCollidersGroup.visible = false;
    this.scene.add(this.carGroup, this.debugCollidersGroup);
    this.skidmarks = new SkidmarkSystem(this.scene);

    // Tiny pooled dynamic InstancedMesh batches for knocked poles, hydrants & moved parked BMWs (+0 shader programs).
    this.brokenLampGeom = new THREE.CylinderGeometry(0.085, 0.11, 5.0, 8);
    this.brokenLampMat = new THREE.MeshStandardMaterial({ color: 0x26292e, roughness: 0.45, metalness: 0.72 });
    this.brokenLampMesh = new THREE.InstancedMesh(this.brokenLampGeom, this.brokenLampMat, 16);
    this.brokenLampMesh.name = 'dynamic-broken-lamps';
    this.brokenLampMesh.count = 0;
    this.brokenLampMesh.frustumCulled = false;

    this.brokenHydrantGeom = new THREE.CylinderGeometry(0.14, 0.16, 0.84, 8);
    this.brokenHydrantMat = new THREE.MeshStandardMaterial({ color: 0xc22a2a, roughness: 0.4, metalness: 0.35 });
    this.brokenHydrantMesh = new THREE.InstancedMesh(this.brokenHydrantGeom, this.brokenHydrantMat, 12);
    this.brokenHydrantMesh.name = 'dynamic-broken-hydrants';
    this.brokenHydrantMesh.count = 0;
    this.brokenHydrantMesh.frustumCulled = false;

    this.movedCarGeom = createSportCoupeGeometry();
    this.movedCarMesh = new THREE.InstancedMesh(this.movedCarGeom, this.carMat, 16);
    this.movedCarMesh.name = 'dynamic-parked-cars';
    this.movedCarMesh.count = 0;
    this.movedCarMesh.frustumCulled = false;
    this.scene.add(this.brokenLampMesh, this.brokenHydrantMesh, this.movedCarMesh);

    this.onKeyDown = (e: KeyboardEvent) => {
      const tag = (e.target as HTMLElement | null)?.tagName;
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return;
      this.keys.add(e.code);
      if (e.code === 'KeyM') {
        e.preventDefault();
        CITY_CONFIG.audio.muted = !CITY_CONFIG.audio.muted;
        this.audio.syncMuteState();
        return;
      }
      if (!this.active) return;
      if (e.code === 'KeyR') {
        e.preventDefault();
        this.resetCar();
      } else if (e.code === 'KeyB') {
        e.preventDefault();
        this.cycleCamera();
      }
    };
    this.onKeyUp = (e: KeyboardEvent) => {
      this.keys.delete(e.code);
    };
    window.addEventListener('keydown', this.onKeyDown);
    window.addEventListener('keyup', this.onKeyUp);
  }

  cycleCamera(): void {
    const idx = CAMERA_CYCLE.indexOf(CITY_CONFIG.driving.cameraView);
    CITY_CONFIG.driving.cameraView = CAMERA_CYCLE[(idx + 1) % CAMERA_CYCLE.length];
    this.orbitYaw = 0;
    this.orbitPitch = 0.14;
    this.orbitIdleSec = 0;
  }

  cycleStability(): void {
    const idx = STABILITY_CYCLE.indexOf(CITY_CONFIG.driving.stabilityMode);
    CITY_CONFIG.driving.stabilityMode = STABILITY_CYCLE[(idx + 1) % STABILITY_CYCLE.length];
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

  getGamepadState() {
    return this.gamepad.state;
  }

  getAudioStatus() {
    return this.audio.status;
  }

  getColliderAuditReport() {
    return this.jolt?.getColliderAuditReport() ?? null;
  }

  getWheelSkid() {
    return this.jolt?.wheelSkid ?? null;
  }

  clearSkidmarks(): void {
    this.skidmarks.clear();
  }

  resetStreetProps(): void {
    this.jolt?.resetDynamicProps();
    this.brokenLampMesh.count = 0;
    this.brokenHydrantMesh.count = 0;
    this.movedCarMesh.count = 0;
  }

  getDynamicCounts() {
    if (!this.jolt) return { awakeCars: 0, brokenProps: 0, pitchDeg: 0, rollDeg: 0 };
    this.tmpEuler.setFromQuaternion(this.carQuat, 'YXZ');
    return {
      awakeCars: this.jolt.awakeParkedCarCount,
      brokenProps: this.jolt.brokenLamps.length + this.jolt.brokenHydrants.length,
      pitchDeg: THREE.MathUtils.radToDeg(this.tmpEuler.x),
      rollDeg: THREE.MathUtils.radToDeg(this.tmpEuler.z),
    };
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
    this.orbitYaw = 0;
    this.orbitPitch = 0.14;
    this.orbitIdleSec = 0;
    CITY_CONFIG.driving.enabled = true;
    this.carGroup.visible = true;
    this.jolt.resetToNearestLane(this.camera.position.x, this.camera.position.z, Math.PI);
    this.jolt.getInterpolatedChassis(this.carPos, this.carQuat);
    this.carGroup.position.copy(this.carPos);
    this.carGroup.quaternion.copy(this.carQuat);
    this.fwd.set(0, 0, 1).applyQuaternion(this.carQuat);
    this.camCurrentPos.copy(this.carPos).addScaledVector(this.fwd, -6.2).setY(this.carPos.y + 2.2);
    this.camCurrentLook.copy(this.carPos).addScaledVector(this.fwd, 4.0).setY(this.carPos.y + 1.0);
    this.audio.setDriveActive(true);
    void this.audio.ensureStarted();
  }

  exit(): void {
    if (!this.active) return;
    this.active = false;
    CITY_CONFIG.driving.enabled = false;
    this.audio.setDriveActive(false);
    this.carGroup.visible = false;
    this.debugCollidersGroup.visible = false;
    this.contactShadows.playerShadow.visible = false;
    this.contactShadows.parkedShadows.count = 0;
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
    this.skidmarks.clear();
    this.orbitYaw = 0;
    this.orbitPitch = 0.14;
  }

  syncLiveTuning(): void {
    this.jolt?.syncLiveTuning();
    this.audio.syncMuteState();
    if (this.jolt) {
      this.jolt.syncDebugColliders(this.debugCollidersGroup, this.active && CITY_CONFIG.driving.showColliders);
    }
  }

  private pollInput(dt: number): { camOrbitX: number; camOrbitY: number; lookBack: boolean } {
    const kbThrottle = (this.keys.has('KeyW') || this.keys.has('ArrowUp')) ? 1 : 0;
    const kbBrake = (this.keys.has('KeyS') || this.keys.has('ArrowDown')) ? 1 : 0;
    // Jolt SetDriverInput expects +1 = steer right, -1 = steer left.
    const kbSteer =
      (this.keys.has('KeyD') || this.keys.has('ArrowRight') ? 1 : 0) -
      (this.keys.has('KeyA') || this.keys.has('ArrowLeft') ? 1 : 0);
    const kbHandbrake = this.keys.has('Space') ? 1 : 0;
    const kbHorn = this.keys.has('KeyF');
    const kbActive = kbThrottle > 0 || kbBrake > 0 || kbSteer !== 0 || kbHandbrake > 0 || kbHorn;

    const cfg = CITY_CONFIG.driving;
    const gp = this.gamepad.poll(
      dt,
      {
        digitalTriggerRampMs: cfg.digitalTriggerRampMs,
        stickDeadzone: cfg.stickDeadzone,
        invertCameraY: cfg.invertCameraY,
      },
      kbActive,
    );

    if (gp.cycleCameraPressed) this.cycleCamera();
    if (gp.cycleStabilityPressed) this.cycleStability();
    if (gp.toggleHeadlightsPressed) cfg.headlightsOn = !cfg.headlightsOn;
    if (gp.resetPressed) this.resetCar();

    const usePad = gp.connected && gp.activeInput === 'gamepad';
    const throttle = usePad ? gp.throttle : kbThrottle;
    const brake = usePad ? gp.brake : kbBrake;
    const rawSteer = usePad ? gp.steer : kbSteer;
    const handbrake = usePad ? gp.handbrake : kbHandbrake;

    // Smooth steering for natural keyboard control; snappy response on gamepad stick.
    const rate = usePad ? 16.0 : (rawSteer !== 0 ? 7.5 : 10.5);
    this.smoothSteer += (rawSteer - this.smoothSteer) * (1 - Math.exp(-dt * rate));

    const speedKmh = this.jolt?.telemetry.speedKmh ?? 0;
    const wasReversing = this.input.reverse;
    const reversing = brake > 0.1 && throttle < 0.05 && (speedKmh < 3.0 || wasReversing);

    this.input.throttle = reversing ? brake : throttle;
    this.input.brake = reversing ? 0 : brake;
    this.input.reverse = reversing;
    this.input.steer = this.smoothSteer;
    this.input.handbrake = handbrake;

    if (this.jolt) {
      this.jolt.telemetry.hornActive = gp.horn || kbHorn;
    }

    return { camOrbitX: gp.camOrbitX, camOrbitY: gp.camOrbitY, lookBack: gp.lookBack };
  }

  /** Steps Jolt physics, syncs visual coupe & AudioWorklet, and drives GTA V chase/orbit camera. */
  update(dt: number): boolean {
    if (!this.active || !this.jolt) {
      this.audio.update(null, false);
      return false;
    }

    const { camOrbitX, camOrbitY, lookBack } = this.pollInput(dt);
    this.jolt.step(dt, this.input);
    this.jolt.getInterpolatedChassis(this.carPos, this.carQuat);
    this.carGroup.position.copy(this.carPos);
    this.carGroup.quaternion.copy(this.carQuat);

    // Sync 2-node wheel hubs (suspension compression + steering) and continuous X-axis spin.
    for (let i = 0; i < 4; i++) {
      const w = this.jolt.wheelSkid[i];
      const wd = this.carSplit.wheels[i];
      const hub = this.wheelHubs[i];
      const spin = this.wheelSpins[i];
      // Hardpoint y = -0.02 in body-local space; subtract live suspension length (0.22..0.50m).
      hub.position.set(wd.x, -0.02 - w.suspensionLength, wd.z);
      hub.rotation.y = w.steerAngle;
      // Positive X rotation rolls top of wheel forward (+Z) in RH Y-up.
      this.wheelSpinAngle[i] += w.angularVelocity * Math.min(dt, 0.05);
      spin.rotation.x = this.wheelSpinAngle[i];
    }

    this.jolt.syncDebugColliders(this.debugCollidersGroup, CITY_CONFIG.driving.showColliders);
    this.audio.update(this.jolt.telemetry, true);

    // Drain post-step impact events for camera shake + procedural crash audio.
    this.pendingImpacts.length = 0;
    if (this.jolt.consumeImpactEvents(this.pendingImpacts) > 0) {
      for (let i = 0; i < this.pendingImpacts.length; i++) {
        const ev = this.pendingImpacts[i];
        this.audio.playImpact(ev.kind, ev.intensity);
        this.camShakeAmp = Math.max(this.camShakeAmp, ev.intensity * (ev.kind === 'parkedCar' ? 0.22 : 0.14));
      }
    }

    // Sync pooled dynamic broken lamp posts & hydrants directly from Jolt.
    let nLamps = 0;
    for (let i = 0; i < this.jolt.brokenLamps.length && i < 16; i++) {
      this.jolt.getBodyWorldTransform(this.jolt.brokenLamps[i].id, this.tmpDynPos, this.tmpDynQuat);
      this.tmpDynMat.compose(this.tmpDynPos, this.tmpDynQuat, this.tmpDynScale);
      this.brokenLampMesh.setMatrixAt(nLamps++, this.tmpDynMat);
    }
    if (nLamps !== this.brokenLampMesh.count || nLamps > 0) {
      this.brokenLampMesh.count = nLamps;
      this.brokenLampMesh.instanceMatrix.needsUpdate = true;
    }

    let nHyd = 0;
    for (let i = 0; i < this.jolt.brokenHydrants.length && i < 12; i++) {
      this.jolt.getBodyWorldTransform(this.jolt.brokenHydrants[i].id, this.tmpDynPos, this.tmpDynQuat);
      this.tmpDynMat.compose(this.tmpDynPos, this.tmpDynQuat, this.tmpDynScale);
      this.brokenHydrantMesh.setMatrixAt(nHyd++, this.tmpDynMat);
    }
    if (nHyd !== this.brokenHydrantMesh.count || nHyd > 0) {
      this.brokenHydrantMesh.count = nHyd;
      this.brokenHydrantMesh.instanceMatrix.needsUpdate = true;
    }

    // Sync decoupled ground-projected player shadow (lowest grounded wheel Y or road 0.0).
    let playerGroundY = 0;
    let foundGround = false;
    for (let i = 0; i < 4; i++) {
      const ws = this.jolt.wheelSkid[i];
      if (ws.hasContact && (!foundGround || ws.contactY < playerGroundY)) {
        playerGroundY = ws.contactY;
        foundGround = true;
      }
    }
    const baseShadowOp = CITY_CONFIG.ultraRealism.carContactShadows ? 0.58 : 0.0;
    this.contactShadows.updatePlayer(baseShadowOp > 0, this.carPos, this.carQuat, playerGroundY, baseShadowOp);

    // Sync moved/displaced parked BMWs from Jolt + their ground-projected shadows.
    // Once a parked car wakes & moves, KEEP its dynamic pool slot visible even after it sleeps again!
    this.contactShadows.beginParkedFrame(baseShadowOp);
    let nCars = 0;
    for (let i = 0; i < this.jolt.dynamicParkedCars.length && nCars < 16; i++) {
      const pc = this.jolt.dynamicParkedCars[i];
      const isAwake = this.jolt.isBodyActive(pc.id);
      if (isAwake || pc.moved) {
        this.jolt.getBodyWorldTransform(pc.id, this.tmpDynPos, this.tmpDynQuat);
        if (!Number.isFinite(this.tmpDynPos.x) || !Number.isFinite(this.tmpDynPos.y) || !Number.isFinite(this.tmpDynPos.z)) {
          continue;
        }
        if (!pc.moved) {
          const movedSq =
            (this.tmpDynPos.x - pc.lastX) * (this.tmpDynPos.x - pc.lastX) +
            (this.tmpDynPos.z - pc.lastZ) * (this.tmpDynPos.z - pc.lastZ);
          if (movedSq > 0.002 || isAwake) pc.moved = true;
        }
        if (!pc.moved) continue;
        this.contactShadows.pushParked(this.tmpDynPos, this.tmpDynQuat, 0);
        this.tmpDynPos.y -= 0.68; // Coupe geometry bottom rests at local y=0
        this.tmpDynMat.compose(this.tmpDynPos, this.tmpDynQuat, this.tmpDynScale);
        this.movedCarMesh.setMatrixAt(nCars, this.tmpDynMat);
        this.movedCarMesh.setColorAt(nCars, this.tmpColor.setHex(pc.colorHex));
        nCars++;
      }
    }
    this.contactShadows.endParkedFrame();
    if (nCars > 0 || this.movedCarMesh.count !== 0) {
      this.movedCarMesh.count = nCars;
      this.movedCarMesh.instanceMatrix.needsUpdate = true;
      if (this.movedCarMesh.instanceColor) this.movedCarMesh.instanceColor.needsUpdate = true;
    }

    this.skidmarks.update(
      this.jolt.wheelSkid,
      CITY_CONFIG.driving.skidmarksEnabled,
      CITY_CONFIG.driving.skidmarksOpacity,
    );

    this.fwd.set(0, 0, 1).applyQuaternion(this.carQuat);
    this.right.set(-1, 0, 0).applyQuaternion(this.carQuat);
    const speedKmh = this.jolt.telemetry.speedKmh;
    const speedRatio = Math.min(1, speedKmh / 200);
    const view = CITY_CONFIG.driving.cameraView;

    if (view === 'hood') {
      this.camTargetPos.copy(this.carPos).addScaledVector(this.fwd, 0.45).addScaledVector(this.up, 0.92);
      this.camTargetLook.copy(this.carPos).addScaledVector(this.fwd, lookBack ? -18.0 : 18.0).addScaledVector(this.up, 0.72);
      this.camera.position.copy(this.camTargetPos);
      this.camera.lookAt(this.camTargetLook);
    } else {
      // Right-stick free 360° orbit + clamped pitch + GTA V auto-recenter while moving.
      if (Math.abs(camOrbitX) > 0.01 || Math.abs(camOrbitY) > 0.01) {
        this.orbitYaw -= camOrbitX * 2.6 * dt;
        this.orbitPitch = THREE.MathUtils.clamp(this.orbitPitch + camOrbitY * 1.45 * dt, -0.05, 0.72);
        this.orbitIdleSec = 0;
      } else {
        this.orbitIdleSec += dt;
        if (speedKmh > 6 && this.orbitIdleSec >= CITY_CONFIG.driving.cameraAutoCenterDelay) {
          const recenter = 1 - Math.exp(-dt * 4.5);
          this.orbitYaw *= 1 - recenter;
          this.orbitPitch += (0.14 - this.orbitPitch) * recenter;
        }
      }

      let dist = view === 'far-chase' ? 7.4 + speedRatio * 1.4 : 5.4 + speedRatio * 1.0;
      let height = view === 'far-chase' ? 2.55 + speedRatio * 0.35 : 1.95 + speedRatio * 0.25;
      let yawOffset = lookBack ? Math.PI : this.orbitYaw;

      if (view === 'cinematic' && !lookBack) {
        this.cinematicTime += dt;
        yawOffset = Math.sin(this.cinematicTime * 0.45) * 0.55;
        dist = 6.2 + Math.cos(this.cinematicTime * 0.32) * 1.1;
        height = 1.65 + Math.sin(this.cinematicTime * 0.28) * 0.4;
      }

      const cosP = Math.cos(this.orbitPitch);
      const sinP = Math.sin(this.orbitPitch);
      const sinY = Math.sin(yawOffset);
      const cosY = Math.cos(yawOffset);
      // Local orbit direction around car rear (-fwd)
      this.orbitOffset
        .set(0, 0, 0)
        .addScaledVector(this.fwd, -cosY * cosP * dist)
        .addScaledVector(this.right, sinY * cosP * dist)
        .addScaledVector(this.up, height + sinP * dist * 0.55);

      this.camTargetPos.copy(this.carPos).add(this.orbitOffset);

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

      this.camTargetLook
        .copy(this.carPos)
        .addScaledVector(this.fwd, lookBack ? -4.5 : 4.2)
        .addScaledVector(this.up, 0.85);

      const damp = lookBack ? 1.0 : 1 - Math.exp(-dt * 9.5);
      this.camCurrentPos.lerp(this.camTargetPos, damp);
      this.camCurrentLook.lerp(this.camTargetLook, damp);
      this.camera.position.copy(this.camCurrentPos);
      if (this.camShakeAmp > 0.002) {
        this.camShakePhase += dt * 42;
        this.camera.position.x += Math.sin(this.camShakePhase) * this.camShakeAmp;
        this.camera.position.y += Math.cos(this.camShakePhase * 1.3) * this.camShakeAmp * 0.7;
        this.camShakeAmp *= Math.exp(-dt * 11);
      } else {
        this.camShakeAmp = 0;
      }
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
    this.audio.dispose();
    this.skidmarks.dispose();
    this.contactShadows.dispose();
    this.jolt?.dispose();
    this.jolt = null;
    this.scene.remove(this.carGroup, this.debugCollidersGroup, this.brokenLampMesh, this.brokenHydrantMesh, this.movedCarMesh);
    this.brokenLampGeom.dispose();
    this.brokenLampMat.dispose();
    this.brokenHydrantGeom.dispose();
    this.brokenHydrantMat.dispose();
    this.movedCarGeom.dispose();
    this.carSplit.chassis.dispose();
    for (const wd of this.carSplit.wheels) {
      wd.spin.dispose();
      wd.caliper.dispose();
    }
    this.carMat.dispose();
  }
}
