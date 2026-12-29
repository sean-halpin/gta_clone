import * as THREE from 'three';
import { CITY_CONFIG, type DriveCameraView, type StabilityMode } from '../config/cityConfig';
import { type CityConfig, getCellSize } from '../world/config';
import {
  createSportCoupeGeometrySplit,
  createSportCoupeMaterial,
  SPORT_COUPE_PALETTE,
  type SplitSportCoupeGeometries,
} from '../world/sportCoupe';
import { VehicleAudioEngine } from '../audio/vehicleAudio';
import { VehicleContactShadowSystem } from '../effects/contactShadows';
import { SkidmarkSystem } from '../effects/skidmarks';
import { CarSoftBody } from '../vehicle/carSoftBody';
import { GamepadDriveInput } from './gamepadInput';
import { type DriveInput, type ImpactEvent, JoltPhysicsWorld } from './joltWorld';
import { VehicleCameraRig } from './vehicleCamera';

export interface PropTransformSink {
  updateDynamicProp(propUid: string, matrix: THREE.Matrix4): boolean;
  resetDisplacedProps(): void;
}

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
  private readonly softBody: CarSoftBody;
  private readonly contactShadows: VehicleContactShadowSystem;
  private readonly cameraRig = new VehicleCameraRig();
  private readonly carVel = new THREE.Vector3();
  private readonly propSink?: PropTransformSink;
  private readonly tmpDynPos = new THREE.Vector3();
  private readonly tmpDynQuat = new THREE.Quaternion();
  private readonly tmpDynMat = new THREE.Matrix4();
  private readonly tmpDynScale = new THREE.Vector3(1, 1, 1);
  private readonly tmpLocalOff = new THREE.Vector3();
  private readonly tmpEuler = new THREE.Euler(0, 0, 0, 'YXZ');
  private readonly pendingImpacts: ImpactEvent[] = [];
  private readonly missingUidLogged = new Set<string>();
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

  // Reusable car scratch objects (zero per-frame allocations)
  private readonly carPos = new THREE.Vector3();
  private readonly carQuat = new THREE.Quaternion();
  private readonly tmpWheelShift = { x: 0, y: 0, z: 0 };
  private readonly input: DriveInput = { throttle: 0, brake: 0, steer: 0, handbrake: 0, reverse: false, steerDevice: 'keyboard' };
  private autopilotOverride: DriveInput | null = null;
  private railCenterX: number | null = null;
  private railSpeedKmh = 205;

  private readonly onKeyDown: (e: KeyboardEvent) => void;
  private readonly onKeyUp: (e: KeyboardEvent) => void;

  constructor(
    private readonly scene: THREE.Scene,
    private readonly camera: THREE.PerspectiveCamera,
    config: CityConfig,
    propSink?: PropTransformSink,
  ) {
    this.config = config;
    this.cellSize = getCellSize(config);
    this.propSink = propSink;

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

    // 45-node elasto-plastic control cage skinning the player BMW chassis (0.00 ms when asleep).
    this.softBody = new CarSoftBody(this.carSplit.chassis);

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

  getCarYaw(): number {
    this.tmpEuler.setFromQuaternion(this.carQuat, 'YXZ');
    return this.tmpEuler.y;
  }

  getJoltStreamMs(): number {
    return this.jolt?.lastStreamMs ?? 0;
  }

  getPendingJoltItems(): number {
    return this.jolt?.getPendingColliderItems() ?? 0;
  }

  hasJoltChunk(cx: number, cz: number): boolean {
    return this.jolt?.hasChunkCollider(cx, cz) ?? false;
  }

  setAutopilotInput(inp: DriveInput | null): void {
    this.autopilotOverride = inp;
  }

  snapToAvenueCenterline(yaw = 0): number {
    const roadCenterX = (Math.floor(this.carPos.x / this.cellSize) + 0.5) * this.cellSize;
    // Pass laneOffsetX = 0 so the car sits EXACTLY on the unobstructed centerline (not +2.6m near curbs/cars!)
    this.jolt?.resetToNearestLane(roadCenterX, this.carPos.z, yaw, 0);
    this.skidmarks.clear();
    this.cameraRig.resetBehind(this.carQuat);
    return roadCenterX;
  }

  setRailMode(centerX: number | null, speedKmh = 205): void {
    if (centerX === null && this.railCenterX !== null) this.jolt?.stopRailMotion();
    this.railCenterX = centerX;
    this.railSpeedKmh = speedKmh;
  }

  setForwardCruiseSpeed(speedKmh: number, railCenterX?: number): void {
    this.jolt?.setForwardCruiseSpeed(speedKmh, railCenterX);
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
    this.missingUidLogged.clear();
    this.propSink?.resetDisplacedProps();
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
    CITY_CONFIG.driving.enabled = true;
    this.carGroup.visible = true;
    this.jolt.resetToNearestLane(this.camera.position.x, this.camera.position.z, Math.PI);
    this.jolt.getInterpolatedChassis(this.carPos, this.carQuat);
    this.carGroup.position.copy(this.carPos);
    this.carGroup.quaternion.copy(this.carQuat);
    this.cameraRig.resetBehind(this.carQuat);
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
    if (CITY_CONFIG.softBody.repairOnReset) this.softBody.repair();
    this.cameraRig.resetBehind(this.carQuat);
  }

  repairCar(): void {
    this.softBody.repair();
  }

  fireDirectionalImpact(): void {
    const ray = this.softBody.injectDirectionalTesterImpact();
    const t = CITY_CONFIG.softBody.tester;
    if (t.applyPhysicsImpulse && this.jolt) {
      this.jolt.applyLocalImpulse(ray.inwardX, ray.inwardY, ray.inwardZ, t.speedKmh);
    }
    this.camShakeAmp = Math.max(this.camShakeAmp, Math.min(0.28, (t.speedKmh / 140) * 0.18));
  }

  rebakeSoftBodyWeights(): void {
    this.softBody.rebakeSkinWeights();
  }

  getSoftBodyTelemetry() {
    return this.softBody.telemetry;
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

    const speedKmh = this.jolt?.telemetry.speedKmh ?? 0;
    const wasReversing = this.input.reverse;
    const reversing = brake > 0.1 && throttle < 0.05 && (speedKmh < 3.0 || wasReversing);

    this.input.throttle = reversing ? brake : throttle;
    this.input.brake = reversing ? 0 : brake;
    this.input.reverse = reversing;
    this.input.steer = rawSteer;
    this.input.steerDevice = usePad ? 'gamepad' : 'keyboard';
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
    if (this.railCenterX !== null) {
      // Keep Jolt, collider streaming and contact processing active, then clamp back to the exact rail.
      this.jolt.step(dt, this.input);
      this.jolt.advanceOnRail(this.railCenterX, this.railSpeedKmh, dt);
    } else {
      const activeInput = this.autopilotOverride ?? this.input;
      this.jolt.step(dt, activeInput);
    }
    this.jolt.getInterpolatedChassis(this.carPos, this.carQuat);
    this.carGroup.position.copy(this.carPos);
    this.carGroup.quaternion.copy(this.carQuat);

    // Sync 2-node wheel hubs (suspension compression + steering + crumple displacement) and continuous X-axis spin.
    const shift = this.tmpWheelShift;
    for (let i = 0; i < 4; i++) {
      const w = this.jolt.wheelSkid[i];
      const wd = this.carSplit.wheels[i];
      const hub = this.wheelHubs[i];
      const spin = this.wheelSpins[i];
      this.softBody.sampleWheelShift(wd.x, wd.z, shift);
      // Hardpoint y = -0.02 in body-local space; subtract live suspension length (0.22..0.50m).
      hub.position.set(wd.x + shift.x, -0.02 - w.suspensionLength + shift.y, wd.z + shift.z);
      hub.rotation.y = w.steerAngle;
      // Positive X rotation rolls top of wheel forward (+Z) in RH Y-up.
      this.wheelSpinAngle[i] += w.angularVelocity * Math.min(dt, 0.08);
      spin.rotation.x = this.wheelSpinAngle[i];
    }

    this.jolt.syncDebugColliders(this.debugCollidersGroup, CITY_CONFIG.driving.showColliders);
    this.audio.update(this.jolt.telemetry, true);

    // Drain post-step impact events for camera shake, crash audio & 45-node omni-directional soft-body crumple.
    this.pendingImpacts.length = 0;
    if (this.jolt.consumeImpactEvents(this.pendingImpacts) > 0) {
      for (let i = 0; i < this.pendingImpacts.length; i++) {
        const ev = this.pendingImpacts[i];
        if (ev.kind === 'parkedCar' || ev.kind === 'lampPost' || ev.kind === 'hydrant') {
          this.audio.playImpact(ev.kind, ev.intensity);
        } else if (ev.kind === 'static' || ev.kind === 'ground') {
          this.audio.playImpact('parkedCar', ev.intensity * 0.75);
        }
        this.camShakeAmp = Math.max(this.camShakeAmp, ev.intensity * (ev.kind === 'parkedCar' ? 0.22 : 0.14));
        if (ev.closingSpeedKmh > 0) {
          // carMesh sits at y = -0.735 inside carGroup relative to Jolt body origin.
          this.softBody.injectImpact(
            ev.localX,
            ev.localY + 0.735,
            ev.localZ,
            ev.inwardX,
            ev.inwardY,
            ev.inwardZ,
            ev.closingSpeedKmh,
          );
        }
      }
    }
    this.softBody.step(dt);
    this.softBody.syncDebugCage(this.carGroup, this.active && CITY_CONFIG.softBody.showCageDebug);
    this.softBody.syncImpactPreviewArrow(this.carGroup, this.active && CITY_CONFIG.softBody.tester.previewVector);

    // Single-owner in-place sync: move the EXACT original InstancedMesh slot(s) directly from Jolt.
    if (this.propSink) {
      for (let i = 0; i < this.jolt.brokenLamps.length; i++) {
        const lp = this.jolt.brokenLamps[i];
        this.jolt.getBodyWorldTransform(lp.id, this.tmpDynPos, this.tmpDynQuat);
        this.tmpLocalOff.set(0, -lp.halfH, 0).applyQuaternion(this.tmpDynQuat);
        this.tmpDynPos.add(this.tmpLocalOff);
        this.tmpDynMat.compose(this.tmpDynPos, this.tmpDynQuat, this.tmpDynScale);
        if (!this.propSink.updateDynamicProp(lp.propUid, this.tmpDynMat) && !this.missingUidLogged.has(lp.propUid)) {
          this.missingUidLogged.add(lp.propUid);
          console.error('[SingleOwnerProp] Missing static slot for broken lampPost:', lp.propUid);
        }
      }

      for (let i = 0; i < this.jolt.brokenHydrants.length; i++) {
        const h = this.jolt.brokenHydrants[i];
        this.jolt.getBodyWorldTransform(h.id, this.tmpDynPos, this.tmpDynQuat);
        this.tmpLocalOff.set(0, -h.halfH, 0).applyQuaternion(this.tmpDynQuat);
        this.tmpDynPos.add(this.tmpLocalOff);
        this.tmpDynMat.compose(this.tmpDynPos, this.tmpDynQuat, this.tmpDynScale);
        if (!this.propSink.updateDynamicProp(h.propUid, this.tmpDynMat) && !this.missingUidLogged.has(h.propUid)) {
          this.missingUidLogged.add(h.propUid);
          console.error('[SingleOwnerProp] Missing static slot for broken hydrant:', h.propUid);
        }
      }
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

    // Sync moved/displaced parked BMWs in place + decoupled ground-projected shadows.
    this.contactShadows.beginParkedFrame(baseShadowOp);
    for (let i = 0; i < this.jolt.dynamicParkedCars.length; i++) {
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
        if (this.propSink) {
          this.tmpLocalOff.set(0, -0.68, 0).applyQuaternion(this.tmpDynQuat);
          this.tmpDynPos.add(this.tmpLocalOff);
          this.tmpDynMat.compose(this.tmpDynPos, this.tmpDynQuat, this.tmpDynScale);
          if (!this.propSink.updateDynamicProp(pc.propUid, this.tmpDynMat) && !this.missingUidLogged.has(pc.propUid)) {
            this.missingUidLogged.add(pc.propUid);
            console.error('[SingleOwnerProp] Missing static slot for moved parkedCar:', pc.propUid);
          }
        }
      }
    }
    this.contactShadows.endParkedFrame();

    this.skidmarks.update(
      this.jolt.wheelSkid,
      CITY_CONFIG.driving.skidmarksEnabled,
      CITY_CONFIG.driving.skidmarksOpacity,
    );

    // Update damped camera impact shake
    if (this.camShakeAmp > 0.002) {
      this.camShakePhase += dt * 42;
      this.camShakeAmp *= Math.exp(-dt * 11);
    } else {
      this.camShakeAmp = 0;
    }

    this.jolt.getCarVelocity(this.carVel);
    this.cameraRig.update(this.camera, {
      dt,
      view: CITY_CONFIG.driving.cameraView,
      carPos: this.carPos,
      carQuat: this.carQuat,
      carVel: this.carVel,
      carAngVelY: this.jolt.getCarAngVelY(),
      speedKmh: this.jolt.telemetry.speedKmh,
      isReversing: this.jolt.telemetry.isReversing,
      orbitX: camOrbitX,
      orbitY: camOrbitY,
      lookBack,
      shakeAmp: this.camShakeAmp,
      shakePhase: this.camShakePhase,
      buildingSize: this.config.buildingSize,
      cellSize: this.cellSize,
    });

    return true;
  }

  dispose(): void {
    window.removeEventListener('keydown', this.onKeyDown);
    window.removeEventListener('keyup', this.onKeyUp);
    this.audio.dispose();
    this.skidmarks.dispose();
    this.softBody.dispose();
    this.contactShadows.dispose();
    this.jolt?.dispose();
    this.jolt = null;
    this.scene.remove(this.carGroup, this.debugCollidersGroup);
    this.carSplit.chassis.dispose();
    for (const wd of this.carSplit.wheels) {
      wd.spin.dispose();
      wd.caliper.dispose();
    }
    this.carMat.dispose();
  }
}
