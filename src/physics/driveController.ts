import * as THREE from 'three';
import { CITY_CONFIG, type DriveCameraView, type StabilityMode } from '../config/cityConfig';
import { type CityConfig, getCellSize } from '../world/config';
import {
  createHeroCarGlassMaterial,
  createSportCoupeMaterial,
  getSportCoupeLightUniforms,
  SPORT_COUPE_PALETTE,
  type HeroCarGlassMaterial,
} from '../world/sportCoupe';
import { VehicleAudioEngine } from '../audio/vehicleAudio';
import { VehicleContactShadowSystem } from '../effects/contactShadows';
import { SkidmarkSystem } from '../effects/skidmarks';
import { CarSoftBody, type WheelPoseSample } from '../vehicle/carSoftBody';
import {
  createFallbackHeroCarModel,
  loadHeroCarModel,
  type HeroModelMetrics,
  type LoadedHeroCarModel,
} from '../vehicle/carModelLoader';
import {
  PLAYER_REST_WHEEL_CENTER_LOCAL_Y,
  PLAYER_WHEEL_HARDPOINT_Y,
  PLAYER_WHEEL_SPECS,
} from '../vehicle/playerCarSpec';
import { GamepadDriveInput } from './gamepadInput';
import { type DriveInput, type ImpactEvent, JoltPhysicsWorld } from './joltWorld';
import { VehicleCameraRig, type VehicleCameraInputs } from './vehicleCamera';

export interface PropTransformSink {
  updateDynamicProp(propUid: string, matrix: THREE.Matrix4): boolean;
  resetDisplacedProps(): void;
}

const CAMERA_CYCLE: readonly DriveCameraView[] = ['close-chase', 'far-chase', 'driver', 'hood', 'cinematic'];
const STABILITY_CYCLE: readonly StabilityMode[] = ['dsc-on', 'mdm', 'dsc-off'];

export class DriveModeController {
  readonly carGroup = new THREE.Group();
  readonly debugCollidersGroup = new THREE.Group();
  private carMesh!: THREE.Mesh;
  private glassMesh: THREE.Mesh | null = null;
  private heroModel: LoadedHeroCarModel;
  private heroModelLoadPromise: Promise<void> | null = null;
  private readonly wheelHubs: THREE.Group[] = [];
  private readonly wheelSpins: THREE.Group[] = [];
  private readonly wheelSpinAngle = [0, 0, 0, 0];
  private readonly carMat: THREE.MeshStandardMaterial;
  private readonly heroGlassMat: HeroCarGlassMaterial;
  private softBody!: CarSoftBody;
  private meshOffsetAbs = 0;
  private disposed = false;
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
  private lastNonDriverView: DriveCameraView = 'close-chase';
  private mouseDragActive = false;
  private lastMouseX = 0;
  private lastMouseY = 0;
  private readonly driverEyeLocal = new THREE.Vector3(-0.36, 0.306, -0.27);
  private readonly cameraInputs: VehicleCameraInputs = {
    dt: 0,
    view: 'close-chase',
    carPos: new THREE.Vector3(),
    carQuat: new THREE.Quaternion(),
    carVel: new THREE.Vector3(),
    speedKmh: 0,
    isReversing: false,
    orbitX: 0,
    orbitY: 0,
    lookBack: false,
    shakeAmp: 0,
    shakePhase: 0,
    buildingSize: 24,
    cellSize: 38,
    baseNear: 0.5,
  };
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
  private readonly heroWhiteColor = new THREE.Color(1, 1, 1);
  private readonly wheelPose: WheelPoseSample = { x: 0, y: 0, z: 0, toe: 0, camber: 0, wobble: 0 };
  private readonly input: DriveInput = { throttle: 0, brake: 0, steer: 0, handbrake: 0, reverse: false, steerDevice: 'keyboard' };
  private readonly polledCamera = { camOrbitX: 0, camOrbitY: 0, lookBack: false };
  private autopilotOverride: DriveInput | null = null;
  private railCenterX: number | null = null;
  private railSpeedKmh = 205;

  private readonly onKeyDown: (e: KeyboardEvent) => void;
  private readonly onKeyUp: (e: KeyboardEvent) => void;
  private readonly onPointerDown: (e: PointerEvent) => void;
  private readonly onPointerMove: (e: PointerEvent) => void;
  private readonly onPointerUp: (e: PointerEvent) => void;
  private readonly onWindowBlur: () => void;

  constructor(
    private readonly scene: THREE.Scene,
    private readonly camera: THREE.PerspectiveCamera,
    config: CityConfig,
    propSink?: PropTransformSink,
  ) {
    this.config = config;
    this.cellSize = getCellSize(config);
    this.propSink = propSink;

    // Existing shared multi-part PBR material (+0 shader programs vs. parked coupes) + one
    // shared transparent hero glass material for the GLB window panes.
    this.carMat = createSportCoupeMaterial();
    this.carMat.name = 'sport-coupe-v3';
    // Apply vibrant Portimao Blue metallic paint directly to the player's coupe.
    this.carMat.color.setHex(SPORT_COUPE_PALETTE[1]);
    this.heroGlassMat = createHeroCarGlassMaterial();
    this.carGroup.name = 'player-vehicle-root';
    this.scene.add(this.carGroup);

    // Start with the existing procedural player car; asynchronously swap in public hero GLB.
    this.heroModel = createFallbackHeroCarModel();
    this.buildHeroVisuals();
    this.heroModelLoadPromise = loadHeroCarModel()
      .then((model) => {
        if (this.disposed) {
          model.dispose();
          return;
        }
        if (model.source === 'glb') {
          this.replaceHeroModel(model);
        } else {
          // Already running the procedural fallback; release duplicate fallback buffers.
          model.dispose();
        }
      })
      .catch(() => undefined);

    // Decoupled ground-projected, yaw-only feathered contact shadows (never pitch/roll/flip with chassis).
    this.contactShadows = new VehicleContactShadowSystem(this.scene);
    this.carGroup.visible = false;
    this.debugCollidersGroup.name = 'jolt-debug-colliders';
    this.debugCollidersGroup.visible = false;
    this.scene.add(this.debugCollidersGroup);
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
    this.onPointerDown = (e: PointerEvent) => {
      if (!this.active || e.button !== 0 || CITY_CONFIG.driving.cameraView !== 'driver') return;
      const target = e.target as HTMLElement | null;
      if (!target || target.tagName !== 'CANVAS') return;
      this.mouseDragActive = true;
      this.lastMouseX = e.clientX;
      this.lastMouseY = e.clientY;
    };
    this.onPointerMove = (e: PointerEvent) => {
      if (!this.mouseDragActive) return;
      if (!this.active || CITY_CONFIG.driving.cameraView !== 'driver') {
        this.mouseDragActive = false;
        return;
      }
      const dx = e.clientX - this.lastMouseX;
      const dy = e.clientY - this.lastMouseY;
      this.lastMouseX = e.clientX;
      this.lastMouseY = e.clientY;
      if (dx !== 0 || dy !== 0) this.cameraRig.addDriverMouseLook(dx, dy);
    };
    this.onPointerUp = () => {
      this.mouseDragActive = false;
    };
    this.onWindowBlur = () => {
      this.mouseDragActive = false;
      this.keys.clear();
    };
    window.addEventListener('keydown', this.onKeyDown);
    window.addEventListener('keyup', this.onKeyUp);
    window.addEventListener('pointerdown', this.onPointerDown);
    window.addEventListener('pointermove', this.onPointerMove);
    window.addEventListener('pointerup', this.onPointerUp);
    window.addEventListener('pointercancel', this.onPointerUp);
    window.addEventListener('blur', this.onWindowBlur);
  }

  private clearHeroVisuals(): void {
    if (this.carMesh) this.carGroup.remove(this.carMesh);
    if (this.glassMesh) this.carGroup.remove(this.glassMesh);
    for (const hub of this.wheelHubs) this.carGroup.remove(hub);
    this.wheelHubs.length = 0;
    this.wheelSpins.length = 0;
    this.glassMesh = null;
  }

  /** 1-instance wrapper shares the exact instanced `sport-coupe-v3` program with parked coupes (+0 programs). */
  private makeHeroOpaqueMesh(geometry: THREE.BufferGeometry, name: string): THREE.InstancedMesh {
    const mesh = new THREE.InstancedMesh(geometry, this.carMat, 1);
    mesh.name = name;
    mesh.instanceMatrix.setUsage(THREE.StaticDrawUsage);
    this.heroWhiteColor.setRGB(1, 1, 1);
    mesh.setColorAt(0, this.heroWhiteColor);
    if (mesh.instanceColor) mesh.instanceColor.setUsage(THREE.StaticDrawUsage);
    mesh.frustumCulled = false;
    return mesh;
  }

  private buildHeroVisuals(): void {
    const model = this.heroModel;
    const meshOffsetY = model.metrics.meshOffsetY;
    this.meshOffsetAbs = -meshOffsetY;
    this.driverEyeLocal.fromArray(model.metrics.driverEyeLocal);

    this.carMesh = this.makeHeroOpaqueMesh(model.chassis, model.source === 'glb' ? 'player-hero-coupe' : 'player-bmw-coupe');
    this.carMesh.castShadow = true;
    this.carMesh.receiveShadow = true;
    this.carMesh.position.y = meshOffsetY;
    this.carGroup.add(this.carMesh);

    if (model.glass) {
      this.glassMesh = new THREE.Mesh(model.glass, this.heroGlassMat);
      this.glassMesh.name = 'player-hero-glass';
      this.glassMesh.castShadow = false;
      this.glassMesh.receiveShadow = false;
      this.glassMesh.frustumCulled = false;
      this.glassMesh.renderOrder = 2;
      this.glassMesh.position.y = meshOffsetY;
      this.carGroup.add(this.glassMesh);
    }

    // 2-node wheel hierarchy: wheelHub (steer + suspension + stationary red caliper)
    // -> wheelSpin (wheel_spin_template clone spinning around +X, with inner Y-rotation
    // wrapper on the -X side so alloy rims face outward without negative-scale inversion).
    for (const spec of PLAYER_WHEEL_SPECS) {
      const wd = model.wheels[spec.slot];
      if (!wd) continue;
      const hub = new THREE.Group();
      hub.name = `wheelHub_${spec.slot}`;
      // Nominal rest hub height (hardpoint - rest suspension = anchor.y + meshOffsetY).
      hub.position.set(wd.anchor.x, PLAYER_REST_WHEEL_CENTER_LOCAL_Y, wd.anchor.z);

      const caliperWrap = new THREE.Group();
      caliperWrap.name = `wheelCaliperWrap_${spec.slot}`;
      if (wd.mirrored) caliperWrap.rotation.y = Math.PI;
      const caliperMesh = this.makeHeroOpaqueMesh(wd.caliper, `wheelCaliper_${spec.slot}`);
      caliperMesh.castShadow = false;
      caliperMesh.receiveShadow = true;
      caliperWrap.add(caliperMesh);
      hub.add(caliperWrap);

      const spin = new THREE.Group();
      spin.name = `wheelSpin_${spec.slot}`;
      const spinWrap = new THREE.Group();
      spinWrap.name = `wheelSpinWrap_${spec.slot}`;
      if (wd.mirrored) spinWrap.rotation.y = Math.PI;
      const spinMesh = this.makeHeroOpaqueMesh(wd.spin, `wheelSpinMesh_${spec.slot}`);
      spinMesh.castShadow = false;
      spinMesh.receiveShadow = true;
      spinWrap.add(spinMesh);
      spin.add(spinWrap);
      hub.add(spin);

      this.carGroup.add(hub);
      this.wheelHubs.push(hub);
      this.wheelSpins.push(spin);
    }

    // 45-node elasto-plastic control cage skinning all opaque chassis + glass sub-meshes
    // together (wheels/calipers stay on Jolt-driven hubs outside the cage).
    if (this.softBody) this.softBody.dispose();
    const skinGeoms: THREE.BufferGeometry[] = [model.chassis];
    if (model.glass) skinGeoms.push(model.glass);
    this.softBody = new CarSoftBody(skinGeoms, meshOffsetY);
  }

  private replaceHeroModel(model: LoadedHeroCarModel): void {
    if (this.disposed) {
      model.dispose();
      return;
    }
    const oldModel = this.heroModel;
    this.clearHeroVisuals();
    if (this.softBody) this.softBody.dispose();
    this.wheelSpinAngle.fill(0);
    this.heroModel = model;
    this.buildHeroVisuals();
    oldModel.dispose();
    if (this.active) this.resetCar();
  }

  getHeroModelMetrics(): HeroModelMetrics {
    return this.heroModel.metrics;
  }

  isHeroGlbLoaded(): boolean {
    return this.heroModel.source === 'glb';
  }

  getCameraDebugInfo() {
    const dir = new THREE.Vector3();
    this.camera.getWorldDirection(dir);
    const look = this.cameraRig.getDriverLookState();
    return {
      view: CITY_CONFIG.driving.cameraView,
      near: this.camera.near,
      fov: this.camera.fov,
      position: [this.camera.position.x, this.camera.position.y, this.camera.position.z],
      forward: [dir.x, dir.y, dir.z],
      driverLook: look,
    };
  }

  /** Read-only diagnostics used by live verification and tests (zero per-frame work). */
  getHeroSceneDebugInfo() {
    const uniforms = getSportCoupeLightUniforms(this.carMat);
    const hubs = this.wheelHubs.map((hub, i) => {
      const spin = this.wheelSpins[i];
      const caliperWrap = hub.children.find((c) => c.name.startsWith('wheelCaliperWrap_'));
      const spinWrap = spin?.children.find((c) => c.name.startsWith('wheelSpinWrap_'));
      return {
        hubName: hub.name,
        hubPos: [hub.position.x, hub.position.y, hub.position.z] as [number, number, number],
        hubRotY: hub.rotation.y,
        spinName: spin?.name ?? '',
        spinRotX: spin?.rotation.x ?? 0,
        spinWrapRotY: spinWrap?.rotation.y ?? 0,
        caliperWrapRotY: caliperWrap?.rotation.y ?? 0,
      };
    });
    return {
      source: this.heroModel.source,
      carMeshName: this.carMesh?.name ?? '',
      glassMeshName: this.glassMesh?.name ?? '',
      meshOffsetAbs: this.meshOffsetAbs,
      softBodyMeshOffsetY: this.softBody ? (this.softBody as unknown as { meshOffsetY?: number }).meshOffsetY : null,
      lightUniforms: uniforms
        ? {
            intact: [
              uniforms.uCarLightIntact.value.x,
              uniforms.uCarLightIntact.value.y,
              uniforms.uCarLightIntact.value.z,
              uniforms.uCarLightIntact.value.w,
            ],
            brake: uniforms.uCarBrake.value,
          }
        : null,
      hubs,
    };
  }

  private updateHeroLightUniforms(brakeInput: number): void {
    const uniforms = getSportCoupeLightUniforms(this.carMat);
    if (!uniforms) return;
    const intact = this.softBody.telemetry.lightsIntact;
    uniforms.uCarLightIntact.value.set(
      intact[0] ? 1 : 0,
      intact[1] ? 1 : 0,
      intact[2] ? 1 : 0,
      intact[3] ? 1 : 0,
    );
    uniforms.uCarBrake.value = THREE.MathUtils.clamp(brakeInput, 0, 1);
  }

  cycleCamera(): void {
    const idx = CAMERA_CYCLE.indexOf(CITY_CONFIG.driving.cameraView);
    const next = CAMERA_CYCLE[(idx + 1) % CAMERA_CYCLE.length];
    if (next !== 'driver') this.lastNonDriverView = next;
    CITY_CONFIG.driving.cameraView = next;
    this.mouseDragActive = false;
  }

  /** C-key toggle between Chase (last non-driver view) and Driver cockpit. */
  toggleDriverView(): void {
    if (CITY_CONFIG.driving.cameraView === 'driver') {
      CITY_CONFIG.driving.cameraView = this.lastNonDriverView;
    } else {
      this.lastNonDriverView = CITY_CONFIG.driving.cameraView;
      CITY_CONFIG.driving.cameraView = 'driver';
    }
    this.mouseDragActive = false;
  }

  isDriverView(): boolean {
    return CITY_CONFIG.driving.cameraView === 'driver';
  }

  private getChaseNear(): number {
    return Math.max(0.1, Math.min(1.0, CITY_CONFIG.lighting.cameraNear));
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
        // Ensure the staged hero GLB (or procedural fallback) is mounted before driving starts.
        if (this.heroModelLoadPromise) await this.heroModelLoadPromise;
        if (this.disposed) return;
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
    this.updateHeroLightUniforms(0);
    this.mouseDragActive = false;
    this.cameraRig.resetBehind(this.carQuat);
    this.audio.setDriveActive(true);
    void this.audio.ensureStarted();
  }

  exit(): void {
    if (!this.active) return;
    this.active = false;
    this.mouseDragActive = false;
    CITY_CONFIG.driving.enabled = false;
    this.audio.setDriveActive(false);
    this.carGroup.visible = false;
    this.debugCollidersGroup.visible = false;
    this.contactShadows.playerShadow.visible = false;
    this.contactShadows.parkedShadows.count = 0;
    this.camera.position.copy(this.savedPos);
    this.camera.quaternion.copy(this.savedQuat);
    this.camera.fov = this.savedFov;
    this.camera.near = this.getChaseNear();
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

    this.polledCamera.camOrbitX = gp.camOrbitX;
    this.polledCamera.camOrbitY = gp.camOrbitY;
    this.polledCamera.lookBack = gp.lookBack;
    return this.polledCamera;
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

    // Sync 2-node wheel hubs from live Jolt wheel hardpoints/suspension + soft-body pose offsets.
    // All 4 wheels share positive spin sign in Jolt wheel angular velocity: positive X rotation
    // rolls the top of each wheel forward (+Z), including mirrored -X wheels (inner Y-PI wrapper).
    const wheelDt = Math.min(dt, 0.08);
    for (let i = 0; i < PLAYER_WHEEL_SPECS.length; i++) {
      const spec = PLAYER_WHEEL_SPECS[i];
      const w = this.jolt.wheelSkid[i];
      const wd = this.heroModel.wheels[spec.slot];
      const hub = this.wheelHubs[i];
      const spin = this.wheelSpins[i];
      if (!wd || !hub || !spin) continue;
      this.softBody.sampleWheelPose(wd.anchor.x, wd.anchor.z, this.wheelPose);
      const pose = this.wheelPose;
      hub.position.set(
        wd.anchor.x + pose.x,
        PLAYER_WHEEL_HARDPOINT_Y - w.suspensionLength + pose.y,
        wd.anchor.z + pose.z,
      );
      const steer = spec.steered ? w.steerAngle : 0;
      hub.rotation.set(0, steer + pose.toe, pose.camber);
      this.wheelSpinAngle[i] += w.angularVelocity * wheelDt;
      spin.rotation.x = this.wheelSpinAngle[i];
      spin.rotation.z = pose.wobble > 0
        ? Math.sin(this.wheelSpinAngle[i] * 2.6 + i * 1.7) * pose.wobble
        : 0;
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
          // carMesh sits at negative meshOffsetY inside carGroup relative to Jolt body origin.
          this.softBody.injectImpact(
            ev.localX,
            ev.localY + this.meshOffsetAbs,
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
    this.updateHeroLightUniforms(this.autopilotOverride ? this.autopilotOverride.brake : this.input.brake);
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
    const ci = this.cameraInputs;
    ci.dt = dt;
    ci.view = CITY_CONFIG.driving.cameraView;
    ci.carPos.copy(this.carPos);
    ci.carQuat.copy(this.carQuat);
    ci.carVel.copy(this.carVel);
    ci.carAngVelY = this.jolt.getCarAngVelY();
    ci.speedKmh = this.jolt.telemetry.speedKmh;
    ci.isReversing = this.jolt.telemetry.isReversing;
    ci.orbitX = camOrbitX;
    ci.orbitY = camOrbitY;
    ci.lookBack = lookBack;
    ci.shakeAmp = this.camShakeAmp;
    ci.shakePhase = this.camShakePhase;
    ci.buildingSize = this.config.buildingSize;
    ci.cellSize = this.cellSize;
    ci.driverEyeLocal = this.driverEyeLocal;
    ci.baseNear = this.getChaseNear();
    this.cameraRig.update(this.camera, ci);

    return true;
  }

  dispose(): void {
    this.disposed = true;
    window.removeEventListener('keydown', this.onKeyDown);
    window.removeEventListener('keyup', this.onKeyUp);
    window.removeEventListener('pointerdown', this.onPointerDown);
    window.removeEventListener('pointermove', this.onPointerMove);
    window.removeEventListener('pointerup', this.onPointerUp);
    window.removeEventListener('pointercancel', this.onPointerUp);
    window.removeEventListener('blur', this.onWindowBlur);
    this.audio.dispose();
    this.skidmarks.dispose();
    this.softBody?.dispose();
    this.contactShadows.dispose();
    this.jolt?.dispose();
    this.jolt = null;
    this.clearHeroVisuals();
    this.scene.remove(this.carGroup, this.debugCollidersGroup);
    this.heroModel.dispose();
    this.carMat.dispose();
    this.heroGlassMat.dispose();
  }
}
