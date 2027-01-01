import * as THREE from 'three';
import { CITY_CONFIG, type DriveCameraView, type StabilityMode } from '../config/cityConfig';
import { type CityConfig, getCellSize } from '../world/config';
import {
  createHeroCarGlassMaterial,
  createSportCoupeMaterial,
  getSportCoupeLightUniforms,
  SPORT_COUPE_PALETTE,
  createSportCoupePaintColor,
  type HeroCarGlassMaterial,
} from '../world/sportCoupe';
import { VehicleAudioEngine } from '../audio/vehicleAudio';
import { VehicleContactShadowSystem } from '../effects/contactShadows';
import { HeroVehicleShadowSystem, HERO_SHADOW_UNIFORMS } from '../lighting/heroVehicleShadow';
import { ANALYTIC_NIGHT_UNIFORMS } from '../lighting/analyticNightLighting';
import { GlassShardSystem } from '../effects/glassShards';
import { SkidmarkSystem } from '../effects/skidmarks';
import { CarSoftBody, type WheelPoseSample } from '../vehicle/carSoftBody';
import {
  createFallbackHeroCarModel,
  loadHeroCarModel,
  type HeroModelMetrics,
  type LoadedHeroCarModel,
} from '../vehicle/carModelLoader';
import {
  PARKED_CAR_BODY_CENTER_Y,
  PARKED_CAR_MESH_OFFSET_Y,
  PLAYER_BODY_COM_LOCAL,
  PLAYER_REST_WHEEL_CENTER_LOCAL_Y,
  PLAYER_WHEEL_HARDPOINT_Y,
  PLAYER_WHEEL_SPECS,
} from '../vehicle/playerCarSpec';
import {
  VEHICLE_PART_IDS,
  VehicleDamageSystem,
  VehiclePartRuntime,
  createProceduralParkedParts,
  createVehiclePartTemplate,
  type VehiclePartId,
  type VehiclePartTemplate,
} from '../vehicle/vehicleParts';
import {
  VehicleGlassSystem,
  createProceduralGlassTemplates,
  type GlassPaneTemplate,
  type GlassSmashEvent,
} from '../vehicle/vehicleGlass';
import { GamepadDriveInput } from './gamepadInput';
import {
  type DetachedPartBodyRecord,
  type DriveInput,
  type ImpactEvent,
  JoltPhysicsWorld,
} from './joltWorld';
import { VehicleCameraRig, type VehicleCameraInputs } from './vehicleCamera';

export interface PropTransformSink {
  updateDynamicProp(propUid: string, matrix: THREE.Matrix4): boolean;
  hasReadyParkedCarVisual(propUid: string): boolean;
  resetDisplacedProps(): void;
}

interface DebrisVisual {
  key: string;
  ownerKind: 'player' | 'parkedCar';
  ownerPropUid: string;
  partId: string;
  record: DetachedPartBodyRecord;
  opaque: THREE.InstancedMesh;
  glass: THREE.Mesh | null;
  ownedGeometries: THREE.BufferGeometry[];
}

interface DamagedParkedCar {
  propUid: string;
  colorHex: number;
  color: THREE.Color;
  group: THREE.Group;
  coreMesh: THREE.InstancedMesh;
  softBody: CarSoftBody;
  damage: VehicleDamageSystem;
  glass: VehicleGlassSystem;
  onGlassSmash: (ev: GlassSmashEvent) => void;
  parts: VehiclePartRuntime[];
  ownedGeometries: THREE.BufferGeometry[];
}

const CAMERA_CYCLE: readonly DriveCameraView[] = ['close-chase', 'far-chase', 'driver', 'hood'];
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

  // Steering wheel rig (driven by the same Jolt front-wheel steer state as the road hubs).
  private steeringWheelPivot: THREE.Group | null = null;
  private steeringWheelMesh: THREE.InstancedMesh | null = null;
  private readonly steeringWheelBaseQuat = new THREE.Quaternion();
  private steeringWheelRotationZ = 0;

  // Detachable bodywork (player) + shared damage system.
  private readonly partRuntimes: VehiclePartRuntime[] = [];
  private readonly partOpaqueMeshes: THREE.InstancedMesh[] = [];
  private readonly partGlassMeshes: THREE.Mesh[] = [];
  private readonly glassPaneMeshes: THREE.Mesh[] = [];
  private damageSystem: VehicleDamageSystem | null = null;
  private glassSystem: VehicleGlassSystem | null = null;
  private readonly glassShards: GlassShardSystem;
  private readonly playerGlassSmashCb = (ev: GlassSmashEvent) => {
    this.spawnGlassSmash(this.carGroup, -this.meshOffsetAbs, ev, this.carVel);
  };

  // Detached debris visuals + damaged parked car visuals.
  private readonly debris = new Map<string, DebrisVisual>();
  private readonly damagedParked = new Map<string, DamagedParkedCar>();
  private parkedCoreTemplate: THREE.BufferGeometry | null = null;
  private parkedPartTemplates: VehiclePartTemplate[] | null = null;
  private readonly zeroScaleMat = new THREE.Matrix4().makeScale(0, 0, 0);
  private readonly tmpDebrisPos = new THREE.Vector3();
  private readonly tmpDebrisQuat = new THREE.Quaternion();
  private readonly tmpPartWorld = new THREE.Vector3();
  private readonly tmpSteerQuat = new THREE.Quaternion();
  // GLB steering-wheel rim lies in its local X-Z plane; the column spin axis is local +Y.
  private readonly steeringAxis = new THREE.Vector3(0, 1, 0);
  private readonly heroPaintColor = createSportCoupePaintColor(SPORT_COUPE_PALETTE[1]);
  private readonly contactShadows: VehicleContactShadowSystem;
  private readonly heroShadow: HeroVehicleShadowSystem;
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
  private readonly carComLocal = new THREE.Vector3(
    PLAYER_BODY_COM_LOCAL[0],
    PLAYER_BODY_COM_LOCAL[1],
    PLAYER_BODY_COM_LOCAL[2],
  );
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
    // Paint is per-instance for hero and parked cars; a shared blue material tint
    // would multiply into every wake-on-impact parked-car paint a second time.
    this.carMat.color.setHex(0xffffff);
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
    this.heroShadow = new HeroVehicleShadowSystem();
    this.heroShadow.syncModel(this.heroModel, this.partRuntimes);
    this.glassShards = new GlassShardSystem(this.scene);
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
      if (e.code === 'Escape' && (this.softBody?.getSelectedDebugNode() ?? -1) >= 0) {
        // Exit crash-cage node manipulation and return to normal driving controls.
        e.preventDefault();
        this.softBody.setSelectedDebugNode(-1);
        return;
      }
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
      if (!this.active || e.button !== 0) return;
      const target = e.target as HTMLElement | null;
      if (!target || target.tagName !== 'CANVAS') return;
      // Click-select crash-deformation cage nodes before starting driver mouse-look.
      if (CITY_CONFIG.softBody.showCageDebug && this.softBody) {
        const rect = target.getBoundingClientRect();
        if (rect.width > 0 && rect.height > 0) {
          const ndcX = ((e.clientX - rect.left) / rect.width) * 2 - 1;
          const ndcY = -((e.clientY - rect.top) / rect.height) * 2 + 1;
          const picked = this.softBody.pickDebugNode(this.camera, ndcX, ndcY);
          if (picked >= 0) {
            this.mouseDragActive = false;
            return;
          }
        }
      }
      if (CITY_CONFIG.driving.cameraView !== 'driver') return;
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

    for (const mesh of this.partOpaqueMeshes) this.carGroup.remove(mesh);
    for (const mesh of this.partGlassMeshes) this.carGroup.remove(mesh);
    for (const mesh of this.glassPaneMeshes) this.carGroup.remove(mesh);
    this.partOpaqueMeshes.length = 0;
    this.partGlassMeshes.length = 0;
    this.glassPaneMeshes.length = 0;
    this.partRuntimes.length = 0;
    this.damageSystem = null;
    this.glassSystem = null;

    if (this.steeringWheelPivot) this.carGroup.remove(this.steeringWheelPivot);
    this.steeringWheelPivot = null;
    this.steeringWheelMesh = null;
    this.steeringWheelRotationZ = 0;
  }

  /** 1-instance wrapper shares the exact instanced `sport-coupe-v3` program with parked coupes (+0 programs). */
  private makeHeroOpaqueMesh(
    geometry: THREE.BufferGeometry,
    name: string,
    color: THREE.Color = this.heroPaintColor,
  ): THREE.InstancedMesh {
    const mesh = new THREE.InstancedMesh(geometry, this.carMat, 1);
    mesh.name = name;
    mesh.instanceMatrix.setUsage(THREE.StaticDrawUsage);
    mesh.setColorAt(0, color);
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
    // Excluded from cached static city shadow map; rendered per-frame into the dedicated 1024² hero shadow pass.
    this.carMesh.castShadow = false;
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

    // Detachable bodywork (10 panels/doors/hood/boot) mounted as cage-skinned part meshes.
    const skinGeoms: THREE.BufferGeometry[] = [model.chassis];
    if (model.glass) skinGeoms.push(model.glass);
    if (model.parts) {
      for (const id of VEHICLE_PART_IDS) {
        const tpl = model.parts[id];
        if (!tpl) continue;
        const opaque = this.makeHeroOpaqueMesh(tpl.geometry, `player-part-${id}`);
        opaque.castShadow = false;
        opaque.receiveShadow = true;
        opaque.position.y = meshOffsetY;
        this.carGroup.add(opaque);
        this.partOpaqueMeshes.push(opaque);
        let glass: THREE.Mesh | null = null;
        if (tpl.glassGeometry) {
          glass = new THREE.Mesh(tpl.glassGeometry, this.heroGlassMat);
          glass.name = `player-part-glass-${id}`;
          glass.castShadow = false;
          glass.receiveShadow = false;
          glass.frustumCulled = false;
          glass.renderOrder = 2;
          glass.position.y = meshOffsetY;
          this.carGroup.add(glass);
          this.partGlassMeshes.push(glass);
          skinGeoms.push(tpl.glassGeometry);
        }
        skinGeoms.push(tpl.geometry);
        this.partRuntimes.push(
          new VehiclePartRuntime({
            template: tpl,
            root: this.carGroup,
            opaqueMesh: opaque,
            glassMesh: glass,
          }),
        );
      }
    }

    // Smashable glass panes: core windows get their own transparent mesh; door glass reuses the
    // part's glass mesh. Pane geometries also feed the soft-body cage so impacts deform them.
    const paneTemplates: GlassPaneTemplate[] = [];
    for (const pane of model.glassPanes ?? []) {
      let paneMesh: THREE.Object3D | undefined;
      if (pane.partId) {
        const owner = this.partRuntimes.find((p) => p.id === pane.partId);
        paneMesh = owner?.glassMesh ?? undefined;
      } else {
        const m = new THREE.Mesh(pane.geometry, this.heroGlassMat);
        m.name = `player-glass-pane-${pane.id}`;
        m.castShadow = false;
        m.receiveShadow = false;
        m.frustumCulled = false;
        m.renderOrder = 2;
        m.position.y = meshOffsetY;
        this.carGroup.add(m);
        this.glassPaneMeshes.push(m);
        skinGeoms.push(pane.geometry);
        paneMesh = m;
      }
      paneTemplates.push({
        id: pane.id,
        bounds: pane.bounds,
        center: pane.center,
        halfExtents: pane.halfExtents,
        mesh: paneMesh,
        partId: pane.partId,
      });
    }

    // Cockpit steering wheel rig (pivot transform from GLB; spin around pivot-local Z).
    if (model.steeringWheel) {
      const sw = model.steeringWheel;
      const pivot = new THREE.Group();
      pivot.name = 'player-steering-wheel-pivot';
      pivot.position.set(sw.pivotLocal[0], sw.pivotLocal[1] + meshOffsetY, sw.pivotLocal[2]);
      this.steeringWheelBaseQuat.fromArray(sw.pivotQuaternion);
      pivot.quaternion.copy(this.steeringWheelBaseQuat);
      const mesh = this.makeHeroOpaqueMesh(sw.geometry, 'player-steering-wheel-mesh');
      mesh.castShadow = false;
      mesh.receiveShadow = true;
      mesh.frustumCulled = false;
      pivot.add(mesh);
      this.carGroup.add(pivot);
      this.steeringWheelPivot = pivot;
      this.steeringWheelMesh = mesh;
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

    // 45-node elasto-plastic control cage skinning all opaque chassis + glass + bodywork sub-meshes
    // together (wheels/calipers stay on Jolt-driven hubs outside the cage).
    if (this.softBody) this.softBody.dispose();
    this.softBody = new CarSoftBody(skinGeoms, meshOffsetY);
    if (this.partRuntimes.length > 0) {
      this.damageSystem = new VehicleDamageSystem(this.softBody, this.partRuntimes, {
        onDetach: (part, ev) => {
          this.heroShadow?.markBodyDirty();
          this.handlePartDetach('player', 'player', this.carGroup, part, ev, this.heroPaintColor);
        },
        onReattach: (part) => {
          this.heroShadow?.markBodyDirty();
          this.handlePartReattach('player', 'player', part, this.carGroup);
        },
      });
    }
    this.glassSystem = paneTemplates.length > 0 ? new VehicleGlassSystem(paneTemplates, this.softBody) : null;
    this.heroShadow?.syncModel(model, this.partRuntimes);
  }

  private spawnGlassSmash(
    ownerGroup: THREE.Object3D,
    meshOffsetY: number,
    ev: GlassSmashEvent,
    baseVel: THREE.Vector3 | null,
  ): void {
    ownerGroup.updateWorldMatrix(true, false);
    this.tmpPartWorld.set(ev.center[0], ev.center[1] + meshOffsetY, ev.center[2]);
    this.tmpPartWorld.applyMatrix4(ownerGroup.matrixWorld);
    this.glassShards.spawnBurst(
      this.tmpPartWorld.x,
      this.tmpPartWorld.y,
      this.tmpPartWorld.z,
      ev.halfExtents,
      CITY_CONFIG.softBody.glassShardCount,
      baseVel ? baseVel.x : 0,
      baseVel ? baseVel.y : 0,
      baseVel ? baseVel.z : 0,
    );
    // Spatialized glass smash audio: pan from camera-right projection + distance attenuation.
    const dx = this.tmpPartWorld.x - this.camera.position.x;
    const dy = this.tmpPartWorld.y - this.camera.position.y;
    const dz = this.tmpPartWorld.z - this.camera.position.z;
    const dist = Math.hypot(dx, dy, dz);
    const e = this.camera.matrixWorld.elements;
    const pan = dist > 0.01 ? Math.max(-1, Math.min(1, ((dx * e[0] + dy * e[4] + dz * e[8]) / (dist + 0.6)) * 0.85)) : 0;
    this.audio.playGlassSmash(ev.strength ?? 0.9, pan, dist);
  }

  private replaceHeroModel(model: LoadedHeroCarModel): void {
    if (this.disposed) {
      model.dispose();
      return;
    }
    const oldModel = this.heroModel;
    this.clearHeroVisuals();
    if (this.softBody) this.softBody.dispose();
    this.clearDebrisForOwner('player', 'player');
    this.wheelSpinAngle.fill(0);
    this.heroModel = model;
    this.buildHeroVisuals();
    oldModel.dispose();
    if (this.active) this.resetCar();
  }

  /** Spawns a physics debris body + visual clone when a body part detaches. */
  private handlePartDetach(
    ownerKind: 'player' | 'parkedCar',
    ownerPropUid: string,
    ownerGroup: THREE.Object3D,
    part: VehiclePartRuntime,
    event: ImpactEvent,
    color: THREE.Color,
  ): void {
    const glassSys = ownerKind === 'player' ? this.glassSystem : this.damagedParked.get(ownerPropUid)?.glass ?? null;
    const glassIntact = !!part.glassMesh && !(glassSys?.isPartSmashed(part.id) ?? false);
    part.opaqueMesh.visible = false;
    if (part.glassMesh) part.glassMesh.visible = false;
    if (!this.jolt) return;
    ownerGroup.updateWorldMatrix(true, false);
    this.tmpPartWorld.set(part.center[0], part.center[1], part.center[2]);
    if (ownerKind === 'player') this.tmpPartWorld.y += -this.meshOffsetAbs;
    else this.tmpPartWorld.y += PARKED_CAR_MESH_OFFSET_Y;
    this.tmpPartWorld.applyMatrix4(ownerGroup.matrixWorld);
    const worldQuat = ownerGroup.getWorldQuaternion(this.tmpDebrisQuat);
    const kickScale = Math.max(0.5, Math.min(4.0, event.closingSpeedKmh * 0.05));
    const record = this.jolt.spawnDetachedPartBody(
      ownerKind,
      ownerPropUid,
      part.id,
      part.halfExtents,
      this.tmpPartWorld.x,
      this.tmpPartWorld.y,
      this.tmpPartWorld.z,
      worldQuat.x,
      worldQuat.y,
      worldQuat.z,
      worldQuat.w,
      event.inwardX * kickScale,
      event.inwardY * kickScale,
      event.inwardZ * kickScale,
    );
    if (!record) return;
    const key = `${ownerKind}:${ownerPropUid}:${part.id}`;
    this.removeDebrisByKey(key);

    const ownedGeometries: THREE.BufferGeometry[] = [];
    const debrisGeom = part.createDetachedGeometry();
    ownedGeometries.push(debrisGeom);
    const opaque = this.makeHeroOpaqueMesh(debrisGeom, `debris-${ownerKind}-${part.id}`, color);
    opaque.castShadow = false;
    opaque.receiveShadow = true;
    opaque.frustumCulled = false;
    this.scene.add(opaque);

    let glass: THREE.Mesh | null = null;
    if (part.glassGeometry && glassIntact) {
      const glassGeom = part.glassGeometry.clone();
      glassGeom.translate(-part.center[0], -part.center[1], -part.center[2]);
      glassGeom.computeBoundingSphere();
      ownedGeometries.push(glassGeom);
      glass = new THREE.Mesh(glassGeom, this.heroGlassMat);
      glass.name = `debris-glass-${ownerKind}-${part.id}`;
      glass.castShadow = false;
      glass.receiveShadow = false;
      glass.frustumCulled = false;
      glass.renderOrder = 2;
      this.scene.add(glass);
    }
    this.debris.set(key, {
      key,
      ownerKind,
      ownerPropUid,
      partId: part.id,
      record,
      opaque,
      glass,
      ownedGeometries,
    });
  }

  private removeDebrisByKey(key: string): void {
    const d = this.debris.get(key);
    if (!d) return;
    this.debris.delete(key);
    this.scene.remove(d.opaque);
    if (d.glass) this.scene.remove(d.glass);
    for (const g of d.ownedGeometries) g.dispose();
    if (this.jolt) this.jolt.removeDetachedPartBody(d.record.id);
  }

  private clearDebrisForOwner(ownerKind: 'player' | 'parkedCar', ownerPropUid: string): void {
    for (const key of [...this.debris.keys()]) {
      const d = this.debris.get(key);
      if (d && d.ownerKind === ownerKind && d.ownerPropUid === ownerPropUid) this.removeDebrisByKey(key);
    }
  }

  private handlePartReattach(
    ownerKind: 'player' | 'parkedCar',
    ownerPropUid: string,
    part: VehiclePartRuntime,
    _ownerGroup: THREE.Object3D,
  ): void {
    part.opaqueMesh.visible = true;
    const glassSys = ownerKind === 'player' ? this.glassSystem : this.damagedParked.get(ownerPropUid)?.glass ?? null;
    if (part.glassMesh) part.glassMesh.visible = !(glassSys?.isPartSmashed(part.id) ?? false);
    this.removeDebrisByKey(`${ownerKind}:${ownerPropUid}:${part.id}`);
  }

  /** Lazily creates a cloned cage + part meshes for a parked car on first damage. */
  private ensureDamagedParkedCar(propUid: string, colorHex: number): DamagedParkedCar | null {
    const existing = this.damagedParked.get(propUid);
    if (existing) return existing;
    if (!this.parkedCoreTemplate || !this.parkedPartTemplates) {
      const tpl = createProceduralParkedParts();
      this.parkedCoreTemplate = tpl.core;
      this.parkedPartTemplates = tpl.parts;
    }
    const color = createSportCoupePaintColor(colorHex);
    const group = new THREE.Group();
    group.name = `damaged-parked-${propUid}`;
    this.scene.add(group);

    const ownedGeometries: THREE.BufferGeometry[] = [];
    const coreGeom = this.parkedCoreTemplate.clone();
    ownedGeometries.push(coreGeom);
    const coreMesh = this.makeHeroOpaqueMesh(coreGeom, `parked-core-${propUid}`, color);
    coreMesh.castShadow = false;
    coreMesh.receiveShadow = true;
    coreMesh.position.y = PARKED_CAR_MESH_OFFSET_Y;
    group.add(coreMesh);

    const skinGeoms: THREE.BufferGeometry[] = [coreGeom];
    const parts: VehiclePartRuntime[] = [];
    for (const tpl of this.parkedPartTemplates) {
      const geom = tpl.geometry.clone();
      const glassGeom = tpl.glassGeometry ? tpl.glassGeometry.clone() : null;
      ownedGeometries.push(geom);
      if (glassGeom) ownedGeometries.push(glassGeom);
      const clonedTpl = createVehiclePartTemplate(tpl.id, geom, glassGeom);
      const opaque = this.makeHeroOpaqueMesh(geom, `parked-part-${propUid}-${tpl.id}`, color);
      opaque.castShadow = false;
      opaque.receiveShadow = true;
      opaque.position.y = PARKED_CAR_MESH_OFFSET_Y;
      group.add(opaque);
      let glass: THREE.Mesh | null = null;
      if (glassGeom) {
        glass = new THREE.Mesh(glassGeom, this.heroGlassMat);
        glass.position.y = PARKED_CAR_MESH_OFFSET_Y;
        glass.renderOrder = 2;
        glass.frustumCulled = false;
        group.add(glass);
      }
      skinGeoms.push(geom);
      if (glassGeom) skinGeoms.push(glassGeom);
      parts.push(
        new VehiclePartRuntime({
          template: clonedTpl,
          root: group,
          opaqueMesh: opaque,
          glassMesh: glass,
        }),
      );
    }

    const softBody = new CarSoftBody(skinGeoms, PARKED_CAR_MESH_OFFSET_Y);
    const damage = new VehicleDamageSystem(softBody, parts, {
      onDetach: (part, ev) => this.handlePartDetach('parkedCar', propUid, group, part, ev, color),
      onReattach: (part) => this.handlePartReattach('parkedCar', propUid, part, group),
    });
    const glass = new VehicleGlassSystem(createProceduralGlassTemplates(skinGeoms), softBody);
    const onGlassSmash = (ev: GlassSmashEvent) => {
      this.spawnGlassSmash(group, PARKED_CAR_MESH_OFFSET_Y, ev, null);
    };
    const state: DamagedParkedCar = {
      propUid,
      colorHex,
      color,
      group,
      coreMesh,
      softBody,
      damage,
      glass,
      onGlassSmash,
      parts,
      ownedGeometries,
    };
    this.damagedParked.set(propUid, state);
    return state;
  }

  private cleanupDamagedParkedCar(propUid: string): void {
    const state = this.damagedParked.get(propUid);
    if (!state) return;
    this.damagedParked.delete(propUid);
    this.clearDebrisForOwner('parkedCar', propUid);
    state.softBody.dispose();
    this.scene.remove(state.group);
    for (const g of state.ownedGeometries) g.dispose();
  }

  private clearAllDamagedParkedCars(): void {
    for (const propUid of [...this.damagedParked.keys()]) {
      this.cleanupDamagedParkedCar(propUid);
    }
    if (this.jolt) this.jolt.removeDetachedPartsForOwner('parkedCar', '*');
  }

  private handleParkedImpact(ev: ImpactEvent): void {
    if (!CITY_CONFIG.softBody.parkedCarDamageEnabled) return;
    if (!ev.targetPropUid || !this.jolt) return;
    const pc = this.jolt.dynamicParkedCars.find((c) => c.propUid === ev.targetPropUid);
    if (!pc) return;
    const state = this.ensureDamagedParkedCar(pc.propUid, pc.colorHex);
    if (!state) return;
    pc.moved = true;
    this.jolt.getBodyWorldTransform(pc.id, state.group.position, state.group.quaternion);
    state.softBody.injectImpact(
      ev.localX,
      ev.localY + PARKED_CAR_BODY_CENTER_Y,
      ev.localZ,
      ev.inwardX,
      ev.inwardY,
      ev.inwardZ,
      ev.closingSpeedKmh,
    );
    state.glass.applyImpact(
      ev.localX,
      ev.localY + PARKED_CAR_BODY_CENTER_Y,
      ev.localZ,
      ev.closingSpeedKmh,
      state.onGlassSmash,
    );
    state.damage.processImpact(ev, ev.localX, ev.localY + PARKED_CAR_BODY_CENTER_Y, ev.localZ);
    state.glass.applyCollapsed();
  }

  /** Moves detached-part debris meshes from their Jolt bodies and prunes evicted ones. */
  private syncDebrisVisuals(): void {
    if (this.debris.size === 0 || !this.jolt) return;
    for (const [key, d] of [...this.debris.entries()]) {
      if (!this.jolt.detachedPartBodies.includes(d.record)) {
        this.debris.delete(key);
        this.scene.remove(d.opaque);
        if (d.glass) this.scene.remove(d.glass);
        for (const g of d.ownedGeometries) g.dispose();
        continue;
      }
      this.jolt.getBodyWorldTransform(d.record.id, this.tmpDebrisPos, this.tmpDebrisQuat);
      if (!Number.isFinite(this.tmpDebrisPos.x)) continue;
      d.opaque.position.copy(this.tmpDebrisPos);
      d.opaque.quaternion.copy(this.tmpDebrisQuat);
      if (d.glass) {
        d.glass.position.copy(this.tmpDebrisPos);
        d.glass.quaternion.copy(this.tmpDebrisQuat);
      }
    }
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
    const frontSteerAngle = this.jolt?.wheelSkid[0]?.steerAngle ?? 0;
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
      steeringWheel: {
        present: this.steeringWheelPivot !== null && this.steeringWheelMesh !== null,
        meshName: this.steeringWheelMesh?.name ?? '',
        pivotName: this.steeringWheelPivot?.name ?? '',
        pivotPos: this.steeringWheelPivot
          ? ([
              this.steeringWheelPivot.position.x,
              this.steeringWheelPivot.position.y,
              this.steeringWheelPivot.position.z,
            ] as [number, number, number])
          : null,
        rotationY: this.steeringWheelRotationZ,
        frontWheelSteerAngle: frontSteerAngle,
        ratio: CITY_CONFIG.driving.steeringWheelRatio,
      },
      parts: this.partRuntimes.map((p) => p.id),
      partStates: this.damageSystem?.getStates() ?? [],
      debrisCount: this.debris.size,
      damagedParkedCount: this.damagedParked.size,
    };
  }

  /** Applies the Jolt front-wheel steer angle (radians) to the cockpit steering wheel. */
  private syncSteeringWheelFromSteerAngle(frontSteerAngle: number): void {
    if (!this.steeringWheelPivot) return;
    this.steeringWheelRotationZ = frontSteerAngle * CITY_CONFIG.driving.steeringWheelRatio;
    this.steeringWheelPivot.quaternion
      .copy(this.steeringWheelBaseQuat)
      .multiply(this.tmpSteerQuat.setFromAxisAngle(this.steeringAxis, this.steeringWheelRotationZ));
  }

  /** Read-only damage/part/detached-body telemetry for Debug Menu and live verification. */
  getVehicleDamageDebugInfo() {
    return {
      parts: this.damageSystem?.getStates() ?? [],
      debris: [...this.debris.values()].map((d) => ({
        key: d.key,
        ownerKind: d.ownerKind,
        ownerPropUid: d.ownerPropUid,
        partId: d.partId,
      })),
      damagedParked: [...this.damagedParked.values()].map((d) => ({
        propUid: d.propUid,
        parts: d.damage.getStates(),
        damagePct: d.softBody.telemetry.damagePct,
        active: d.softBody.telemetry.active,
        glassSmashed: d.glass.getSmashedIds(),
      })),
      selectedDebugNode: this.softBody?.getSelectedDebugNode() ?? -1,
      selectedNodeOffset: this.getSelectedNodeOffset(),
      manualEditActive:
        (this.softBody?.getSelectedDebugNode() ?? -1) >= 0 && CITY_CONFIG.softBody.showCageDebug,
      detachedBodies: this.jolt?.detachedPartBodies.length ?? 0,
      glassSmashed: this.glassSystem?.getSmashedIds() ?? [],
      glassShards: this.glassShards.getActiveCount(),
    };
  }

  private getSelectedNodeOffset(): [number, number, number] {
    const idx = this.softBody?.getSelectedDebugNode() ?? -1;
    if (!this.softBody || idx < 0) return [0, 0, 0];
    const i3 = idx * 3;
    return [
      this.softBody.plasticOffset[i3],
      this.softBody.plasticOffset[i3 + 1],
      this.softBody.plasticOffset[i3 + 2],
    ];
  }

  selectDebugNode(index: number): void {
    this.softBody?.setSelectedDebugNode(index);
  }

  moveSelectedDebugNode(dx: number, dy: number, dz: number): boolean {
    return this.softBody?.moveSelectedDebugNode(dx, dy, dz) ?? false;
  }

  /** Projects a crash-cage node into NDC for live click-selection verification. */
  getDebugNodeScreenNdc(index: number): [number, number, number] | null {
    if (!this.softBody || index < 0 || index >= 45) return null;
    const i3 = index * 3;
    this.tmpPartWorld.set(
      this.softBody.restPos[i3] + this.softBody.plasticOffset[i3] + this.softBody.elasticOffset[i3],
      this.softBody.restPos[i3 + 1] + this.softBody.plasticOffset[i3 + 1] + this.softBody.elasticOffset[i3 + 1] - this.meshOffsetAbs,
      this.softBody.restPos[i3 + 2] + this.softBody.plasticOffset[i3 + 2] + this.softBody.elasticOffset[i3 + 2],
    );
    this.carGroup.updateWorldMatrix(true, false);
    this.tmpPartWorld.applyMatrix4(this.carGroup.matrixWorld).project(this.camera);
    return [this.tmpPartWorld.x, this.tmpPartWorld.y, this.tmpPartWorld.z];
  }

  /** DEV verification helper: routes a synthetic panel impact through the real damage system. */
  debugApplyPartImpact(
    target: 'player' | 'parkedCar',
    partId: string,
    speedKmh: number,
    propUid?: string,
  ): { hit: string[]; bent: string[]; detached: string[] } | null {
    if (!VEHICLE_PART_IDS.includes(partId as VehiclePartId)) return null;
    if (target === 'player') {
      const part = this.damageSystem?.getPart(partId as VehiclePartId);
      if (!part || !this.softBody) return null;
      const [cx, cy, cz] = part.center;
      this.softBody.injectImpact(cx, cy, cz, 0, 0, -1, speedKmh);
      this.glassSystem?.applyImpact(cx, cy, cz, speedKmh, this.playerGlassSmashCb);
      return this.damageSystem!.processImpact(
        {
          kind: 'parkedCar',
          intensity: Math.min(1, speedKmh / 100),
          localX: cx,
          localY: cy - this.meshOffsetAbs,
          localZ: cz,
          inwardX: 0,
          inwardY: 0,
          inwardZ: -1,
          closingSpeedKmh: speedKmh,
          target: 'player',
        },
        cx,
        cy,
        cz,
      );
    }
    if (!propUid || !this.jolt) return null;
    const pc = this.jolt.dynamicParkedCars.find((c) => c.propUid === propUid);
    if (!pc) return null;
    const state = this.ensureDamagedParkedCar(propUid, pc.colorHex);
    if (!state) return null;
    const part = state.damage.getPart(partId as VehiclePartId);
    if (!part) return null;
    const [cx, cy, cz] = part.center;
    this.jolt.getBodyWorldTransform(pc.id, state.group.position, state.group.quaternion);
    pc.moved = true;
    state.softBody.injectImpact(cx, cy, cz, 0, 0, -1, speedKmh);
    state.glass.applyImpact(cx, cy, cz, speedKmh, state.onGlassSmash);
    const res = state.damage.processImpact(
      {
        kind: 'parkedCar',
        intensity: Math.min(1, speedKmh / 100),
        localX: cx,
        localY: cy - PARKED_CAR_BODY_CENTER_Y,
        localZ: cz,
        inwardX: 0,
        inwardY: 0,
        inwardZ: -1,
        closingSpeedKmh: speedKmh,
        target: 'parkedCar',
        targetPropUid: propUid,
      },
      cx,
      cy,
      cz,
    );
    state.glass.applyCollapsed();
    return res;
  }

  getParkedCarsDebugInfo() {
    if (!this.jolt) return [];
    const out: Array<{
      propUid: string;
      chunkKey: string;
      moved: boolean;
      damaged: boolean;
      bodyActive: boolean;
      staticVisualReady: boolean;
      position: [number, number, number];
      quaternion: [number, number, number, number];
    }> = [];
    for (const pc of this.jolt.dynamicParkedCars) {
      this.jolt.getBodyWorldTransform(pc.id, this.tmpDynPos, this.tmpDynQuat);
      out.push({
        propUid: pc.propUid,
        chunkKey: pc.chunkKey,
        moved: pc.moved,
        damaged: this.damagedParked.has(pc.propUid),
        bodyActive: this.jolt.isBodyActive(pc.id),
        staticVisualReady: this.propSink?.hasReadyParkedCarVisual(pc.propUid) ?? true,
        position: [this.tmpDynPos.x, this.tmpDynPos.y, this.tmpDynPos.z],
        quaternion: [this.tmpDynQuat.x, this.tmpDynQuat.y, this.tmpDynQuat.z, this.tmpDynQuat.w],
      });
    }
    return out;
  }

  debugStagePlayerRam(propUid: string, speedKmh: number, distanceM = 7.5): boolean {
    return this.jolt?.debugStagePlayerRam(propUid, speedKmh, distanceM) ?? false;
  }

  getShadowDebugInfo() {
    return this.contactShadows.getDebugInfo();
  }

  getHeroShadowDebugInfo() {
    return {
      mapSize: this.heroShadow.mapSize,
      halfExtent: this.heroShadow.halfExtent,
      cmPerTexel: Number(((2 * this.heroShadow.halfExtent * 100) / this.heroShadow.mapSize).toFixed(3)),
      drawCalls: this.heroShadow.drawCalls,
      passMs: Number(this.heroShadow.passMs.toFixed(4)),
      skipped: this.heroShadow.skipped,
      carMeshCastShadow: this.carMesh?.castShadow ?? false,
      carMeshReceiveShadow: this.carMesh?.receiveShadow ?? false,
    };
  }

  /** Renders the dedicated 1024² per-frame hero vehicle shadow map before the main scene pass. */
  renderHeroShadow(renderer: THREE.WebGLRenderer): void {
    this.heroShadow.render(
      renderer,
      this.carGroup,
      this.wheelHubs,
      this.wheelSpins,
      this.active,
      this.softBody.telemetry.active,
    );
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

  /** Reuses the cached Jolt velocity vector for streaming and shadow prediction. */
  getCarVelocity(): THREE.Vector3 {
    return this.carVel;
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
    this.clearAllDamagedParkedCars();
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
        this.jolt = await JoltPhysicsWorld.create(
          this.config,
          (propUid) => this.propSink?.hasReadyParkedCarVisual(propUid) ?? true,
        );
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
    HERO_SHADOW_UNIFORMS.uHeroTailDir.value.w = 0;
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
    if (CITY_CONFIG.softBody.repairOnReset) this.repairCar();
    this.cameraRig.resetBehind(this.carQuat);
  }

  repairCar(): void {
    if (this.damageSystem) this.damageSystem.repairAll();
    else this.softBody.repair();
    this.glassSystem?.reset();
    this.heroShadow.markBodyDirty();
  }

  fireDirectionalImpact(): void {
    const ray = this.softBody.injectDirectionalTesterImpact();
    this.heroShadow.markBodyDirty();
    const t = CITY_CONFIG.softBody.tester;
    // Route the tester through the exact same part-damage + glass-smash pipeline as live impacts.
    if (this.damageSystem) {
      this.damageSystem.processImpact(
        {
          kind: 'parkedCar',
          intensity: Math.min(1, t.speedKmh / 100),
          localX: ray.contactX,
          localY: ray.contactY - this.meshOffsetAbs,
          localZ: ray.contactZ,
          inwardX: ray.inwardX,
          inwardY: ray.inwardY,
          inwardZ: ray.inwardZ,
          closingSpeedKmh: t.speedKmh,
          target: 'player',
        },
        ray.contactX,
        ray.contactY,
        ray.contactZ,
      );
    }
    this.glassSystem?.applyImpact(ray.contactX, ray.contactY, ray.contactZ, t.speedKmh, this.playerGlassSmashCb);
    this.audio.playImpact('parkedCar', Math.max(0.15, Math.min(1, t.speedKmh / 100)), Math.max(-0.5, Math.min(0.5, ray.contactX * 0.4)), 0);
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
    const editingNode =
      CITY_CONFIG.softBody.showCageDebug && (this.softBody?.getSelectedDebugNode() ?? -1) >= 0;
    const kbThrottle = (this.keys.has('KeyW') || this.keys.has('ArrowUp')) ? 1 : 0;
    const kbBrake = (this.keys.has('KeyS') || this.keys.has('ArrowDown')) ? 1 : 0;
    // Jolt SetDriverInput expects +1 = steer right, -1 = steer left.
    const kbSteer =
      (this.keys.has('KeyD') || this.keys.has('ArrowRight') ? 1 : 0) -
      (this.keys.has('KeyA') || this.keys.has('ArrowLeft') ? 1 : 0);
    const kbHandbrake = this.keys.has('Space') ? 1 : 0;
    const kbHorn = this.keys.has('KeyF');
    const kbEditActive = editingNode && (kbThrottle > 0 || kbBrake > 0 || kbSteer !== 0 || this.keys.has('KeyQ') || this.keys.has('KeyE'));
    const kbActive = kbThrottle > 0 || kbBrake > 0 || kbSteer !== 0 || kbHandbrake > 0 || kbHorn || kbEditActive;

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

    // While a crash-cage node is selected, WASD / arrows / D-pad edit the node instead of driving.
    if (editingNode) {
      const speed = Math.max(0, CITY_CONFIG.softBody.manualNodeMoveSpeed) * Math.max(0, dt);
      // A/Left -> +X (car left), D/Right -> -X (car right); D-pad right = +1 -> -X.
      // Hold Shift to repurpose W/S (or Up/Down / D-pad Up/Down) onto the depth (Z) axis;
      // Q/E always map to Z as well.
      const shiftHeld = this.keys.has('ShiftLeft') || this.keys.has('ShiftRight');
      const xMove = -kbSteer - gp.dpadX;
      const verticalInput = kbThrottle - kbBrake + gp.dpadY;
      const yMove = shiftHeld ? 0 : verticalInput;
      const zMove = (this.keys.has('KeyE') ? 1 : 0) - (this.keys.has('KeyQ') ? 1 : 0) + (shiftHeld ? verticalInput : 0);
      if ((xMove !== 0 || yMove !== 0 || zMove !== 0) && speed > 0) {
        this.softBody.moveSelectedDebugNode(xMove * speed, yMove * speed, zMove * speed);
      }
      this.input.throttle = 0;
      this.input.brake = 0;
      this.input.reverse = false;
      this.input.steer = 0;
      this.input.steerDevice = 'keyboard';
      this.input.handbrake = 0;
      if (this.jolt) this.jolt.telemetry.hornActive = false;
      this.polledCamera.camOrbitX = gp.camOrbitX;
      this.polledCamera.camOrbitY = gp.camOrbitY;
      this.polledCamera.lookBack = gp.lookBack;
      return this.polledCamera;
    }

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

    // Cockpit steering wheel shares the exact Jolt front-wheel steer state (same source as hubs).
    this.syncSteeringWheelFromSteerAngle(this.jolt.wheelSkid[0].steerAngle);

    this.jolt.syncDebugColliders(this.debugCollidersGroup, CITY_CONFIG.driving.showColliders);
    this.audio.update(this.jolt.telemetry, true);

    // Drain post-step impact events for camera shake, crash audio & 45-node omni-directional soft-body crumple.
    this.pendingImpacts.length = 0;
    if (this.jolt.consumeImpactEvents(this.pendingImpacts) > 0) {
      for (let i = 0; i < this.pendingImpacts.length; i++) {
        const ev = this.pendingImpacts[i];
        if (ev.target === 'parkedCar' && ev.targetPropUid) {
          this.handleParkedImpact(ev);
          continue;
        }
        const impactPan = Math.max(-0.55, Math.min(0.55, (ev.localX / 1.1) * 0.45));
        if (ev.kind === 'parkedCar' || ev.kind === 'lampPost' || ev.kind === 'hydrant') {
          this.audio.playImpact(ev.kind, ev.intensity, impactPan, 0);
        } else if (ev.kind === 'static' || ev.kind === 'ground') {
          this.audio.playImpact('parkedCar', ev.intensity * (ev.kind === 'ground' ? 0.72 : 0.85), impactPan, 0);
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
          this.damageSystem?.processImpact(
            ev,
            ev.localX,
            ev.localY + this.meshOffsetAbs,
            ev.localZ,
          );
          this.glassSystem?.applyImpact(
            ev.localX,
            ev.localY + this.meshOffsetAbs,
            ev.localZ,
            ev.closingSpeedKmh,
            this.playerGlassSmashCb,
          );
        }
      }
    }
    this.softBody.step(dt);
    this.glassSystem?.checkDeformation(this.softBody, this.playerGlassSmashCb);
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
    const shadowCfg = CITY_CONFIG.ultraRealism;
    const baseShadowOp = shadowCfg.carContactShadows ? shadowCfg.carContactShadowOpacity : 0.0;
    this.contactShadows.setShadowScale(shadowCfg.carContactShadowScale);
    this.contactShadows.updatePlayer(baseShadowOp > 0, this.carPos, this.carQuat, playerGroundY, baseShadowOp);

    // Distance-clamped warm-red rear taillight ground bounce (reuses scratch vectors, 0 allocations / 0 extra calls).
    {
      const tailUniforms = getSportCoupeLightUniforms(this.carMat);
      const brakeVal = tailUniforms ? tailUniforms.uCarBrake.value : 0;
      const nightVal = ANALYTIC_NIGHT_UNIFORMS.uNightFactor.value;
      const bounceCol = ANALYTIC_NIGHT_UNIFORMS.uCanyonBounceColor.value;
      const duskWarm = Math.max(0, Math.min(1, (bounceCol.r - bounceCol.b * 0.5) * 1.4));
      const effectiveNight = Math.max(nightVal, duskWarm * 0.85);
      const intactRear = tailUniforms
        ? Math.max(tailUniforms.uCarLightIntact.value.z, tailUniforms.uCarLightIntact.value.w)
        : 1;
      const bounceIntensity = (effectiveNight * 0.68 + brakeVal * 0.78 + 0.14 * (1 - effectiveNight)) * intactRear;
      this.tmpLocalOff.set(0, -0.18, -2.32).applyQuaternion(this.carQuat);
      HERO_SHADOW_UNIFORMS.uHeroTailPos.value.set(
        this.carPos.x + this.tmpLocalOff.x,
        Math.max(0.05, playerGroundY + 0.35),
        this.carPos.z + this.tmpLocalOff.z,
      );
      this.tmpLocalOff.set(0, 0, -1).applyQuaternion(this.carQuat);
      HERO_SHADOW_UNIFORMS.uHeroTailDir.value.set(
        this.tmpLocalOff.x,
        this.tmpLocalOff.y,
        this.tmpLocalOff.z,
        this.active ? bounceIntensity : 0,
      );
    }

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
        // Damaged parked cars render through their own cage-skinned clone (handled below).
        if (this.damagedParked.has(pc.propUid)) continue;
        this.contactShadows.pushParked(this.tmpDynPos, this.tmpDynQuat, 0);
        if (this.propSink) {
          this.tmpLocalOff.set(0, PARKED_CAR_MESH_OFFSET_Y, 0).applyQuaternion(this.tmpDynQuat);
          this.tmpDynPos.add(this.tmpLocalOff);
          this.tmpDynMat.compose(this.tmpDynPos, this.tmpDynQuat, this.tmpDynScale);
          if (!this.propSink.updateDynamicProp(pc.propUid, this.tmpDynMat) && !this.missingUidLogged.has(pc.propUid)) {
            this.missingUidLogged.add(pc.propUid);
            console.error('[SingleOwnerProp] Missing static slot for moved parkedCar:', pc.propUid);
          }
        }
      }
    }

    // Damaged parked cars: cage skinning, deformation step, shadow & hide original prop slot.
    if (this.damagedParked.size > 0) {
      for (const [propUid, state] of [...this.damagedParked.entries()]) {
        const pc = this.jolt.dynamicParkedCars.find((c) => c.propUid === propUid);
        if (!pc) {
          this.cleanupDamagedParkedCar(propUid);
          continue;
        }
        this.jolt.getBodyWorldTransform(pc.id, state.group.position, state.group.quaternion);
        if (!Number.isFinite(state.group.position.x) || !Number.isFinite(state.group.position.y) || !Number.isFinite(state.group.position.z)) {
          continue;
        }
        state.softBody.step(dt);
        state.glass.checkDeformation(state.softBody, state.onGlassSmash);
        state.glass.applyCollapsed();
        this.contactShadows.pushParked(state.group.position, state.group.quaternion, 0);
        if (this.propSink) this.propSink.updateDynamicProp(propUid, this.zeroScaleMat);
      }
    }
    this.contactShadows.endParkedFrame();
    this.syncDebrisVisuals();
    this.glassShards.update(dt);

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
    ci.carCoMLocal = this.carComLocal;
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
    this.clearDebrisForOwner('player', 'player');
    for (const key of [...this.debris.keys()]) this.removeDebrisByKey(key);
    this.clearAllDamagedParkedCars();
    this.parkedCoreTemplate?.dispose();
    this.parkedCoreTemplate = null;
    for (const tpl of this.parkedPartTemplates ?? []) {
      tpl.geometry.dispose();
      tpl.glassGeometry?.dispose();
    }
    this.parkedPartTemplates = null;
    this.softBody?.dispose();
    this.contactShadows.dispose();
    this.heroShadow.dispose();
    this.glassShards.dispose();
    this.jolt?.dispose();
    this.jolt = null;
    this.clearHeroVisuals();
    this.scene.remove(this.carGroup, this.debugCollidersGroup);
    this.heroModel.dispose();
    this.carMat.dispose();
    this.heroGlassMat.dispose();
  }
}
