/**
 * Shared runtime pedestrian NPC loader, LOD manager, animation mixer, and ragdoll bridge.
 *
 * Budget & parity design:
 *   - Loads `pedestrian_hero.glb`, `pedestrian_lod1.glb`, and `pedestrian_lod2.glb` once.
 *   - Shares textures, `AnimationClip`s, and a single compiled skinned PBR program across
 *     every pedestrian in the crowd (zero shader spikes).
 *   - Merges the 6 `M_Ped_Atlas` sub-parts of each LOD into a single `SkinnedMesh` sharing
 *     the exact 53-bone `SKEL_Pedestrian` skeleton -> 1 draw call per visible pedestrian
 *     instead of 6.
 *   - Switches LOD0 / LOD1 / LOD2 with hysteresis (`lod1DistanceM`, `lod2DistanceM`).
 *   - Suppresses crowd spawning/rendering above `maxCameraHeightM` so rooftop/free-fly
 *     views add zero pedestrian draw calls.
 *   - Bridges vehicle strikes into Jolt's 15-body `PHYS_Pedestrian` ragdoll system and
 *     syncs ragdoll bone transforms directly from Jolt physics.
 */

import * as THREE from 'three';
import { GLTFLoader } from 'three/examples/jsm/loaders/GLTFLoader.js';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import { clone as cloneSkinned } from 'three/examples/jsm/utils/SkeletonUtils.js';
import { CITY_CONFIG } from '../config/cityConfig';
import { RENDER_ORDER } from '../rendering/renderOrder';
import { SimulationBubbleManager } from '../simulation/simulationBubble';
import { type CityConfig } from '../world/config';
import type { JoltPhysicsWorld } from '../physics/joltWorld';
import {
  PEDESTRIAN_LOD_URLS,
  type PedestrianLodLevel,
} from './pedestrianSpec';
import {
  PEDESTRIAN_RAGDOLL_CONTRACT,
} from './pedestrianRagdoll';
import {
  PEDESTRIAN_WALK_CLIP_DURATION_S,
  PEDESTRIAN_WALK_CLIP_STRIDE_M,
  PedestrianSimulation,
  type PedestrianEntity,
  type PedestrianImpactData,
  type PedestrianSimStats,
  type PedestrianVehicleBox,
} from './pedestrianSimulation';

/**
 * Computes the exact `Walk` AnimationAction timeScale so footfalls match ground
 * travel speed with zero skating/sliding.
 */
export function computeWalkPlaybackRate(groundSpeedMs: number): number {
  const clipSpeedMs = PEDESTRIAN_WALK_CLIP_STRIDE_M / PEDESTRIAN_WALK_CLIP_DURATION_S;
  if (!Number.isFinite(groundSpeedMs) || groundSpeedMs <= 0.05) return 0.55;
  return Math.max(0.55, Math.min(1.85, groundSpeedMs / clipSpeedMs));
}

const PEDESTRIAN_TINTS = [
  0xffffff, // Original look
  0xe8eef5, // Cool daylight tint
  0xf2e6da, // Warm sand tint
  0xdbe4e0, // Subtle sage tint
  0xe6dce2, // Muted slate rose
  0xd8dde8, // Cool navy shift
  0xede5cf, // Soft ochre shift
  0xdcdad6, // Neutral ash
] as const;

const LOD_HYSTERESIS_M = 3.0;

interface LoadedLodTemplate {
  lod: PedestrianLodLevel;
  scene: THREE.Group;
  material: THREE.MeshStandardMaterial;
  clips: THREE.AnimationClip[];
  mergedGeometry: THREE.BufferGeometry;
  skeletonBones: string[];
  triangleCount: number;
}

interface PedestrianVisualSlot {
  pedId: number;
  root: THREE.Group;
  lodGroups: [THREE.Group, THREE.Group, THREE.Group];
  skinnedMeshes: [THREE.SkinnedMesh, THREE.SkinnedMesh, THREE.SkinnedMesh];
  mixers: [THREE.AnimationMixer, THREE.AnimationMixer, THREE.AnimationMixer];
  idleActions: [THREE.AnimationAction | null, THREE.AnimationAction | null, THREE.AnimationAction | null];
  walkActions: [THREE.AnimationAction | null, THREE.AnimationAction | null, THREE.AnimationAction | null];
  ragdollActions: [THREE.AnimationAction | null, THREE.AnimationAction | null, THREE.AnimationAction | null];
  boneMaps: [Map<string, THREE.Bone>, Map<string, THREE.Bone>, Map<string, THREE.Bone>];
  /** Rest local position & quaternion per bone per LOD so recycled ragdoll slots restore cleanly. */
  boneRestPos: [Map<string, THREE.Vector3>, Map<string, THREE.Vector3>, Map<string, THREE.Vector3>];
  boneRestQuat: [Map<string, THREE.Quaternion>, Map<string, THREE.Quaternion>, Map<string, THREE.Quaternion>];
  /** Precomputed inv(capsuleRestQuat) * boneRestWorldQuat per ragdoll body per LOD. */
  bodyToBoneQuats: [THREE.Quaternion[], THREE.Quaternion[], THREE.Quaternion[]];
  /** Monotonic timestamp (s) of the last AnimationMixer step for exact elapsed dt. */
  lastMixerUpdateSec: number;
  activeLod: PedestrianLodLevel;
  activeClip: 'idle' | 'walk' | 'ragdoll';
  tintIndex: number;
  inUse: boolean;
}

export interface PedestrianSystemStats {
  ready: boolean;
  sim: PedestrianSimStats;
  visibleDrawSlots: number;
  ragdollBodies: number;
  lodCounts: [number, number, number];
}

/**
 * Merges multiple `SkinnedMesh` parts that share the same skeleton & `M_Ped_Atlas` material
 * into a single `SkinnedMesh` geometry, preserving bone indices/weights and UVs.
 */
function buildMergedSkinnedLodTemplate(
  lod: PedestrianLodLevel,
  gltfScene: THREE.Group,
  animations: THREE.AnimationClip[],
): LoadedLodTemplate | null {
  const parts: THREE.SkinnedMesh[] = [];
  gltfScene.traverse((obj) => {
    if ((obj as THREE.SkinnedMesh).isSkinnedMesh) {
      parts.push(obj as THREE.SkinnedMesh);
    }
  });
  if (parts.length === 0) return null;

  const refPart = parts[0];
  const refMaterial = (Array.isArray(refPart.material) ? refPart.material[0] : refPart.material) as THREE.MeshStandardMaterial;
  const sharedMaterial = refMaterial.clone();
  sharedMaterial.side = THREE.FrontSide;
  sharedMaterial.fog = true;
  sharedMaterial.envMapIntensity = Math.max(0.95, Math.min(1.6, CITY_CONFIG.lighting.envMapIntensity * 1.15));
  sharedMaterial.roughness = Math.max(0.68, Math.min(0.85, sharedMaterial.roughness));
  sharedMaterial.metalness = Math.min(0.08, sharedMaterial.metalness);
  sharedMaterial.emissive.setHex(0x1f242b);
  sharedMaterial.emissiveIntensity = 0.08;
  sharedMaterial.needsUpdate = true;

  const normalizedGeos: THREE.BufferGeometry[] = [];
  for (let i = 0; i < parts.length; i++) {
    const src = parts[i].geometry.clone();
    // Ensure consistent indexed/non-indexed format for mergeGeometries.
    const nonIdx = src.index ? src.toNonIndexed() : src;
    if (nonIdx !== src) src.dispose();
    // Keep only attributes shared across all sub-parts.
    for (const key of Object.keys(nonIdx.attributes)) {
      if (key !== 'position' && key !== 'normal' && key !== 'uv' && key !== 'skinIndex' && key !== 'skinWeight') {
        nonIdx.deleteAttribute(key);
      }
    }
    normalizedGeos.push(nonIdx);
  }

  const merged = mergeGeometries(normalizedGeos, false);
  for (const g of normalizedGeos) g.dispose();
  if (!merged) return null;

  const skeletonBones = refPart.skeleton.bones.map((b) => b.name);
  const posAttr = merged.getAttribute('position');
  const triangleCount = posAttr ? Math.floor(posAttr.count / 3) : 0;

  // Replace the 6 sub-parts in the template scene with the single merged SkinnedMesh.
  const parent = refPart.parent ?? gltfScene;
  const mergedMesh = new THREE.SkinnedMesh(merged, sharedMaterial);
  mergedMesh.name = `SK_Ped_Merged_LOD${lod}`;
  mergedMesh.castShadow = false;
  mergedMesh.receiveShadow = true;
  mergedMesh.frustumCulled = true;
  mergedMesh.renderOrder = RENDER_ORDER.CITY_OPAQUE;
  mergedMesh.bind(refPart.skeleton, refPart.bindMatrix);
  for (const p of parts) p.removeFromParent();
  parent.add(mergedMesh);

  // Build reusable per-template cloned material list (shared program via identical shader defines).
  return {
    lod,
    scene: gltfScene,
    material: sharedMaterial,
    clips: animations,
    mergedGeometry: merged,
    skeletonBones,
    triangleCount,
  };
}

export class PedestrianSystem {
  readonly group = new THREE.Group();
  readonly simulation: PedestrianSimulation;
  private readonly bubble = new SimulationBubbleManager({
    nearRadiusM: 22,
    midRadiusM: 48,
    farRadiusM: 88,
    hysteresisM: 3,
    nearIntervalSec: 0,
    midIntervalSec: 0.05,
    farIntervalSec: 0.12,
  });

  private templates: [LoadedLodTemplate, LoadedLodTemplate, LoadedLodTemplate] | null = null;
  private tintMaterials: THREE.MeshStandardMaterial[] = [];
  private readonly slots: PedestrianVisualSlot[] = [];
  private readonly slotByPedId = new Map<number, PedestrianVisualSlot>();
  private loading = false;
  private disposed = false;

  // Zero-allocation scratch arrays & objects for hot loop.
  private readonly despawnedIdsScratch: number[] = [];
  private readonly impactsScratch: PedestrianImpactData[] = [];
  private readonly vehiclesScratch: PedestrianVehicleBox[] = [
    {
      id: 'player',
      x: 0,
      y: 0,
      z: 0,
      fwdX: 0,
      fwdZ: 1,
      rightX: -1,
      rightZ: 0,
      halfWidth: 1.0,
      halfLength: 2.3,
      vx: 0,
      vy: 0,
      vz: 0,
    },
  ];
  private readonly tmpPos = new THREE.Vector3();
  private readonly tmpQuat = new THREE.Quaternion();
  private readonly tmpParentWorldQuat = new THREE.Quaternion();
  private readonly tmpInvParentWorldQuat = new THREE.Quaternion();
  private readonly tmpLocalQuat = new THREE.Quaternion();
  private readonly tmpDesiredBoneWorldQuat = new THREE.Quaternion();
  private readonly tmpBoneOffset = new THREE.Vector3();
  private clockSec = 0;
  private readonly ragdollBodyPos: THREE.Vector3[] = [];
  private readonly ragdollBodyQuat: THREE.Quaternion[] = [];
  private readonly lodCounts: [number, number, number] = [0, 0, 0];

  private joltRef: JoltPhysicsWorld | null = null;
  private visibleDrawSlots = 0;

  constructor(cityConfig: CityConfig) {
    this.group.name = 'pedestrian-crowd';
    this.simulation = new PedestrianSimulation(cityConfig, {
      enabled: CITY_CONFIG.pedestrians.enabled,
      maxCount: CITY_CONFIG.pedestrians.maxCount,
      spawnRadiusM: CITY_CONFIG.pedestrians.spawnRadiusM,
      despawnRadiusM: CITY_CONFIG.pedestrians.despawnRadiusM,
      maxCameraHeightM: CITY_CONFIG.pedestrians.maxCameraHeightM,
      crossingProbability: CITY_CONFIG.pedestrians.crossingProbability,
      idleProbability: CITY_CONFIG.pedestrians.idleProbability,
      walkSpeedScale: CITY_CONFIG.pedestrians.walkSpeedScale,
      ragdollLifetimeSec: CITY_CONFIG.pedestrians.ragdollLifetimeSec,
    });

    for (let i = 0; i < PEDESTRIAN_RAGDOLL_CONTRACT.length; i++) {
      this.ragdollBodyPos.push(new THREE.Vector3());
      this.ragdollBodyQuat.push(new THREE.Quaternion());
    }
  }

  /** Starts asynchronous GLB loading for LOD0/LOD1/LOD2. Safe to call multiple times. */
  load(): void {
    if (this.templates || this.loading || this.disposed) return;
    this.loading = true;

    const loader = new GLTFLoader();
    Promise.all([
      loader.loadAsync(PEDESTRIAN_LOD_URLS[0]),
      loader.loadAsync(PEDESTRIAN_LOD_URLS[1]),
      loader.loadAsync(PEDESTRIAN_LOD_URLS[2]),
    ])
      .then(([g0, g1, g2]) => {
        if (this.disposed) return;
        const t0 = buildMergedSkinnedLodTemplate(0, g0.scene, g0.animations);
        const t1 = buildMergedSkinnedLodTemplate(1, g1.scene, g1.animations);
        const t2 = buildMergedSkinnedLodTemplate(2, g2.scene, g2.animations);
        if (!t0 || !t1 || !t2) {
          this.loading = false;
          return;
        }
        this.templates = [t0, t1, t2];

        // Pre-allocate tint material variants sharing identical shader program defines/textures.
        this.tintMaterials = PEDESTRIAN_TINTS.map((hex) => {
          const mat = t0.material.clone();
          mat.color.setHex(hex);
          return mat;
        });

        // Pre-allocate visual slot pool up to reasonable ceiling.
        const poolCap = Math.max(CITY_CONFIG.pedestrians.maxCount, 24);
        for (let i = 0; i < poolCap; i++) {
          this.slots.push(this.createVisualSlot(i));
        }
        this.loading = false;
      })
      .catch(() => {
        this.loading = false;
      });
  }

  private createVisualSlot(index: number): PedestrianVisualSlot {
    const [t0, t1, t2] = this.templates!;
    const root = new THREE.Group();
    root.name = `ped-slot-${index}`;
    root.visible = false;

    const buildLod = (tpl: LoadedLodTemplate) => {
      const cloned = cloneSkinned(tpl.scene) as THREE.Group;
      let mesh: THREE.SkinnedMesh | null = null;
      const boneMap = new Map<string, THREE.Bone>();
      const boneRestPos = new Map<string, THREE.Vector3>();
      const boneRestQuat = new Map<string, THREE.Quaternion>();
      cloned.traverse((o) => {
        if ((o as THREE.SkinnedMesh).isSkinnedMesh && !mesh) {
          mesh = o as THREE.SkinnedMesh;
        }
        if ((o as THREE.Bone).isBone) {
          boneMap.set(o.name, o as THREE.Bone);
          boneRestPos.set(o.name, o.position.clone());
          boneRestQuat.set(o.name, o.quaternion.clone());
        }
      });
      const mixer = new THREE.AnimationMixer(cloned);
      const findClip = (name: string) => tpl.clips.find((c) => c.name === name) ?? null;
      const idleClip = findClip('Idle');
      const walkClip = findClip('Walk');
      const ragdollClip = findClip('Ragdoll');

      const idleAction = idleClip ? mixer.clipAction(idleClip) : null;
      const walkAction = walkClip ? mixer.clipAction(walkClip) : null;
      const ragdollAction = ragdollClip ? mixer.clipAction(ragdollClip) : null;

      if (idleAction) idleAction.play();
      if (walkAction) {
        walkAction.play();
        walkAction.weight = 0;
      }
      if (ragdollAction) {
        ragdollAction.setLoop(THREE.LoopOnce, 1);
        ragdollAction.clampWhenFinished = true;
      }

      cloned.visible = tpl.lod === 0;
      root.add(cloned);

      // Compute exact rest-pose quaternion offset from Jolt capsule frame -> GLB bone frame.
      cloned.updateMatrixWorld(true);
      const armRestQuat = new THREE.Quaternion().setFromAxisAngle(new THREE.Vector3(0, 0, 1), Math.PI * 0.5);
      const identityQuat = new THREE.Quaternion();
      const bodyToBoneQuats: THREE.Quaternion[] = [];
      for (let i = 0; i < PEDESTRIAN_RAGDOLL_CONTRACT.length; i++) {
        const spec = PEDESTRIAN_RAGDOLL_CONTRACT[i];
        const bone = boneMap.get(spec.bone);
        const boneRestWorld = new THREE.Quaternion();
        if (bone) bone.getWorldQuaternion(boneRestWorld);
        const bodyRest = spec.axis === 'x' ? armRestQuat : identityQuat;
        bodyToBoneQuats.push(bodyRest.clone().invert().multiply(boneRestWorld));
      }

      return { group: cloned, mesh: mesh!, mixer, idleAction, walkAction, ragdollAction, boneMap, boneRestPos, boneRestQuat, bodyToBoneQuats };
    };

    const l0 = buildLod(t0);
    const l1 = buildLod(t1);
    const l2 = buildLod(t2);
    this.group.add(root);

    return {
      pedId: -1,
      root,
      lodGroups: [l0.group, l1.group, l2.group],
      skinnedMeshes: [l0.mesh, l1.mesh, l2.mesh],
      mixers: [l0.mixer, l1.mixer, l2.mixer],
      idleActions: [l0.idleAction, l1.idleAction, l2.idleAction],
      walkActions: [l0.walkAction, l1.walkAction, l2.walkAction],
      ragdollActions: [l0.ragdollAction, l1.ragdollAction, l2.ragdollAction],
      boneMaps: [l0.boneMap, l1.boneMap, l2.boneMap],
      boneRestPos: [l0.boneRestPos, l1.boneRestPos, l2.boneRestPos],
      boneRestQuat: [l0.boneRestQuat, l1.boneRestQuat, l2.boneRestQuat],
      bodyToBoneQuats: [l0.bodyToBoneQuats, l1.bodyToBoneQuats, l2.bodyToBoneQuats],
      lastMixerUpdateSec: 0,
      activeLod: 0,
      activeClip: 'idle',
      tintIndex: 0,
      inUse: false,
    };
  }

  /** Connects/disconnects the active JoltPhysicsWorld (called on Drive Mode toggle). */
  setPhysicsWorld(jolt: JoltPhysicsWorld | null): void {
    if (this.joltRef === jolt) return;
    if (this.joltRef) {
      this.joltRef.clearRagdolls();
    }
    this.joltRef = jolt;
  }

  /** Syncs simulation cell ownership with `CityStreamer.getActiveCellKeys()`. */
  syncCells(activeKeys: ReadonlySet<string>): void {
    const removed = this.simulation.syncCells(activeKeys);
    if (removed.length > 0 && this.joltRef) {
      for (let i = 0; i < removed.length; i++) {
        this.joltRef.removeRagdoll(removed[i]);
      }
    }
  }

  /** Syncs live config values from `CITY_CONFIG.pedestrians`. */
  applyLiveConfig(): void {
    const cfg = CITY_CONFIG.pedestrians;
    this.simulation.setConfig({
      enabled: cfg.enabled,
      maxCount: cfg.maxCount,
      spawnRadiusM: cfg.spawnRadiusM,
      despawnRadiusM: cfg.despawnRadiusM,
      maxCameraHeightM: cfg.maxCameraHeightM,
      crossingProbability: cfg.crossingProbability,
      idleProbability: cfg.idleProbability,
      walkSpeedScale: cfg.walkSpeedScale,
      ragdollLifetimeSec: cfg.ragdollLifetimeSec,
    });

    if (this.tintMaterials.length > 0) {
      const env = Math.max(0.95, Math.min(1.6, CITY_CONFIG.lighting.envMapIntensity * 1.15));
      for (let i = 0; i < this.tintMaterials.length; i++) {
        this.tintMaterials[i].envMapIntensity = env;
      }
    }
  }

  /**
   * Restores every bone's local transform back to rest pose (critically restoring
   * `pelvis.position.y = 0.94m` after ragdoll zeroing) and re-arms Idle/Walk actions
   * so recycled slots can NEVER spawn T-posed or halfway underground.
   */
  private resetSlotPose(slot: PedestrianVisualSlot, desiredClip: 'idle' | 'walk' = 'idle', phaseSec = 0): void {
    slot.root.quaternion.identity();
    slot.root.scale.set(1, 1, 1);
    for (let l = 0; l < 3; l++) {
      const boneMap = slot.boneMaps[l];
      const restPos = slot.boneRestPos[l];
      const restQuat = slot.boneRestQuat[l];
      for (const [name, bone] of boneMap) {
        const p = restPos.get(name);
        const q = restQuat.get(name);
        if (p) bone.position.copy(p);
        if (q) bone.quaternion.copy(q);
      }
      const idleAct = slot.idleActions[l];
      const walkAct = slot.walkActions[l];
      const ragAct = slot.ragdollActions[l];
      if (ragAct) {
        ragAct.stop();
        ragAct.weight = 0;
      }
      if (idleAct) {
        idleAct.enabled = true;
        idleAct.play();
        idleAct.weight = desiredClip === 'idle' ? 1 : 0;
      }
      if (walkAct) {
        walkAct.enabled = true;
        walkAct.play();
        walkAct.weight = desiredClip === 'walk' ? 1 : 0;
      }
      slot.mixers[l].setTime(phaseSec);
      slot.mixers[l].update(0);
    }
    slot.activeClip = desiredClip;
  }

  private acquireSlot(ped: PedestrianEntity): PedestrianVisualSlot | null {
    const existing = this.slotByPedId.get(ped.id);
    if (existing) return existing;
    for (let i = 0; i < this.slots.length; i++) {
      const slot = this.slots[i];
      if (!slot.inUse) {
        slot.inUse = true;
        slot.pedId = ped.id;
        slot.tintIndex = ped.tintIndex % this.tintMaterials.length;
        slot.lastMixerUpdateSec = this.clockSec;
        const desiredClip: 'idle' | 'walk' = ped.state === 'idle' ? 'idle' : 'walk';
        const mat = this.tintMaterials[slot.tintIndex];
        for (let l = 0; l < 3; l++) {
          slot.skinnedMeshes[l].material = mat;
        }
        // Choose exact initial LOD before showing so there is no 1-frame LOD pop.
        const initialLod = this.chooseLod(ped.cameraDistXZ, slot.activeLod);
        if (initialLod !== slot.activeLod) {
          slot.lodGroups[slot.activeLod].visible = false;
          slot.activeLod = initialLod;
          slot.lodGroups[initialLod].visible = true;
        }
        // Fully restore rest bone positions (fixes half-underground pelvis) & animation weights (fixes T-pose).
        this.resetSlotPose(slot, desiredClip, ped.animPhase * 2.0);
        slot.root.position.set(ped.x, ped.y, ped.z);
        slot.root.rotation.set(0, ped.yaw, 0);
        const s = Math.max(0.01, Math.min(1.0, ped.fade));
        slot.root.scale.set(s, s, s);
        slot.root.visible = true;
        this.slotByPedId.set(ped.id, slot);
        this.bubble.register(`ped-${ped.id}`, ped.x, ped.y, ped.z, 0.9);
        return slot;
      }
    }
    return null;
  }

  private releaseSlot(slot: PedestrianVisualSlot): void {
    this.slotByPedId.delete(slot.pedId);
    this.bubble.unregister(`ped-${slot.pedId}`);
    slot.inUse = false;
    slot.pedId = -1;
    slot.root.visible = false;
    this.resetSlotPose(slot, 'idle', 0);
  }

  private chooseLod(distM: number, prev: PedestrianLodLevel): PedestrianLodLevel {
    const l1 = CITY_CONFIG.pedestrians.lod1DistanceM;
    const l2 = Math.max(l1 + 6, CITY_CONFIG.pedestrians.lod2DistanceM);
    if (prev === 0) {
      if (distM > l2 + LOD_HYSTERESIS_M) return 2;
      if (distM > l1 + LOD_HYSTERESIS_M) return 1;
      return 0;
    }
    if (prev === 1) {
      if (distM < l1 - LOD_HYSTERESIS_M) return 0;
      if (distM > l2 + LOD_HYSTERESIS_M) return 2;
      return 1;
    }
    if (distM < l1 - LOD_HYSTERESIS_M) return 0;
    if (distM < l2 - LOD_HYSTERESIS_M) return 1;
    return 2;
  }

  private syncRagdollBones(slot: PedestrianVisualSlot, ped: PedestrianEntity): void {
    const jolt = this.joltRef;
    if (!jolt) return;
    if (!jolt.getRagdollBodyTransforms(ped.id, this.ragdollBodyPos, this.ragdollBodyQuat)) return;

    // Update simulation entity root from pelvis so despawn/chunk checks track ragdoll travel.
    const pelvisPos = this.ragdollBodyPos[0];
    this.simulation.syncRagdollRoot(ped.id, pelvisPos.x, pelvisPos.y - 0.94, pelvisPos.z);

    // Keep root position at pelvis with identity rotation; every ragdoll bone (including pelvis)
    // maps 1:1 from its Jolt capsule quaternion using the precomputed rest-pose offset.
    slot.root.position.set(pelvisPos.x, pelvisPos.y, pelvisPos.z);
    slot.root.quaternion.identity();
    slot.root.scale.set(1, 1, 1);
    slot.root.updateMatrixWorld(true);

    const lodIdx = slot.activeLod;
    const boneMap = slot.boneMaps[lodIdx];
    const offsets = slot.bodyToBoneQuats[lodIdx];

    for (let i = 0; i < PEDESTRIAN_RAGDOLL_CONTRACT.length; i++) {
      const spec = PEDESTRIAN_RAGDOLL_CONTRACT[i];
      const bone = boneMap.get(spec.bone);
      if (!bone || !bone.parent) continue;
      if (i === 0) bone.position.set(0, 0, 0);
      bone.parent.getWorldQuaternion(this.tmpParentWorldQuat);
      this.tmpInvParentWorldQuat.copy(this.tmpParentWorldQuat).invert();
      this.tmpDesiredBoneWorldQuat.copy(this.ragdollBodyQuat[i]).multiply(offsets[i]);
      this.tmpLocalQuat.copy(this.tmpInvParentWorldQuat).multiply(this.tmpDesiredBoneWorldQuat);
      bone.quaternion.copy(this.tmpLocalQuat);
      bone.updateMatrixWorld(true);
    }
    void this.tmpBoneOffset;
  }

  /** Resets all active ragdolls (e.g. on street-prop reset). */
  resetRagdolls(): void {
    if (this.joltRef) {
      this.joltRef.clearRagdolls();
    }
    const entities = this.simulation.getEntities();
    for (let i = 0; i < entities.length; i++) {
      const ped = entities[i];
      if (ped.active && ped.ragdollActive) {
        ped.state = 'walking';
        ped.ragdollActive = false;
        const slot = this.slotByPedId.get(ped.id);
        if (slot) this.resetSlotPose(slot, 'walk', ped.animPhase * 2.0);
      }
    }
  }

  /** Per-frame update: simulation, vehicle impacts, Jolt ragdoll syncing, LODs, and mixers. */
  update(camX: number, camY: number, camZ: number, dtSec: number): void {
    if (this.disposed) return;

    this.despawnedIdsScratch.length = 0;
    this.simulation.update(camX, camY, camZ, dtSec, this.despawnedIdsScratch);

    if (this.despawnedIdsScratch.length > 0 && this.joltRef) {
      for (let i = 0; i < this.despawnedIdsScratch.length; i++) {
        this.joltRef.removeRagdoll(this.despawnedIdsScratch[i]);
      }
    }

    // Check player car strikes against active pedestrians when driving.
    if (this.joltRef) {
      this.joltRef.getPlayerVehicleBox(this.vehiclesScratch[0]);
      this.impactsScratch.length = 0;
      if (this.simulation.checkVehicleImpacts(this.vehiclesScratch, this.impactsScratch) > 0) {
        for (let i = 0; i < this.impactsScratch.length; i++) {
          const imp = this.impactsScratch[i];
          const ped = this.simulation.getEntityById(imp.pedestrianId);
          if (ped) {
            this.joltRef.spawnRagdoll(ped.id, ped.x, ped.y, ped.z, ped.yaw, imp);
          }
        }
      }
    }

    if (!this.templates) {
      this.visibleDrawSlots = 0;
      return;
    }

    this.clockSec += Math.min(0.08, Math.max(0, dtSec));

    // Sync simulation bubble positions BEFORE update() so tiering uses current coords.
    const entities = this.simulation.getEntities();
    for (let i = 0; i < entities.length; i++) {
      const ped = entities[i];
      if (!ped.active) continue;
      const bEntity = this.bubble.getEntity(`ped-${ped.id}`);
      if (bEntity) {
        bEntity.x = ped.x;
        bEntity.y = ped.y;
        bEntity.z = ped.z;
      }
    }
    this.bubble.update(camX, camY, camZ, dtSec);
    // Release slots whose entities are no longer active.
    for (let i = 0; i < this.slots.length; i++) {
      const slot = this.slots[i];
      if (!slot.inUse) continue;
      const ped = this.simulation.getEntityById(slot.pedId);
      if (!ped || !ped.active) {
        this.releaseSlot(slot);
      }
    }

    let visible = 0;
    this.lodCounts[0] = 0;
    this.lodCounts[1] = 0;
    this.lodCounts[2] = 0;

    for (let i = 0; i < entities.length; i++) {
      const ped = entities[i];
      if (!ped.active) continue;

      const slot = this.acquireSlot(ped);
      if (!slot) continue;

      const nextLod = this.chooseLod(ped.cameraDistXZ, slot.activeLod);
      if (nextLod !== slot.activeLod) {
        slot.lodGroups[slot.activeLod].visible = false;
        slot.activeLod = nextLod;
        slot.lodGroups[nextLod].visible = true;
      }
      this.lodCounts[nextLod] += 1;

      if (ped.ragdollActive && this.joltRef) {
        if (slot.activeClip !== 'ragdoll') {
          slot.activeClip = 'ragdoll';
          const idleAct = slot.idleActions[nextLod];
          const walkAct = slot.walkActions[nextLod];
          if (idleAct) idleAct.weight = 0;
          if (walkAct) walkAct.weight = 0;
        }
        this.syncRagdollBones(slot, ped);
        visible += 1;
        continue;
      }

      // Standing / walking / crossing pedestrian.
      slot.root.position.set(ped.x, ped.y, ped.z);
      slot.root.rotation.set(0, ped.yaw, 0);
      const scaleFade = Math.max(0.01, Math.min(1.0, ped.fade));
      slot.root.scale.set(scaleFade, scaleFade, scaleFade);

      const desiredClip: 'idle' | 'walk' = ped.state === 'idle' ? 'idle' : 'walk';
      const idleAct = slot.idleActions[nextLod];
      const walkAct = slot.walkActions[nextLod];
      if (desiredClip !== slot.activeClip) {
        slot.activeClip = desiredClip;
        if (idleAct) {
          idleAct.enabled = true;
          idleAct.weight = desiredClip === 'idle' ? 1 : 0;
        }
        if (walkAct) {
          walkAct.enabled = true;
          walkAct.weight = desiredClip === 'walk' ? 1 : 0;
        }
      }
      if (walkAct && desiredClip === 'walk') {
        const groundSpeedMs = Math.hypot(ped.vx, ped.vz);
        walkAct.setEffectiveTimeScale(computeWalkPlaybackRate(groundSpeedMs));
      }

      // Throttle mixer updates by simulation bubble tier using our monotonic clock
      // (SimulationBubbleManager resets elapsedSinceUpdate to 0 when `due` flips true).
      const bEntity = this.bubble.getEntity(`ped-${ped.id}`);
      if (!bEntity || bEntity.due) {
        const stepDt = Math.max(dtSec, this.clockSec - slot.lastMixerUpdateSec);
        slot.lastMixerUpdateSec = this.clockSec;
        slot.mixers[nextLod].update(Math.min(0.2, stepDt));
      }
      visible += 1;
    }

    this.visibleDrawSlots = visible;
    void this.tmpPos;
    void this.tmpQuat;
  }

  getStats(): PedestrianSystemStats {
    return {
      ready: this.templates !== null,
      sim: { ...this.simulation.getStats() },
      visibleDrawSlots: this.visibleDrawSlots,
      ragdollBodies: this.joltRef ? this.joltRef.getRagdollBodyCount() : 0,
      lodCounts: [this.lodCounts[0], this.lodCounts[1], this.lodCounts[2]],
    };
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (this.joltRef) {
      this.joltRef.clearRagdolls();
      this.joltRef = null;
    }
    this.simulation.clear();
    this.bubble.clear();
    for (let i = 0; i < this.slots.length; i++) {
      for (let l = 0; l < 3; l++) {
        this.slots[i].mixers[l].stopAllAction();
      }
      this.slots[i].root.removeFromParent();
    }
    this.slots.length = 0;
    this.slotByPedId.clear();
    for (let i = 0; i < this.tintMaterials.length; i++) {
      this.tintMaterials[i].dispose();
    }
    this.tintMaterials.length = 0;
    if (this.templates) {
      for (let i = 0; i < this.templates.length; i++) {
        this.templates[i].mergedGeometry.dispose();
        this.templates[i].material.dispose();
      }
      this.templates = null;
    }
  }
}
