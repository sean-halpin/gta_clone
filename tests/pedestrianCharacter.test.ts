import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import * as THREE from 'three';
import pedestrianSpecRaw from '../output/pedestrian_spec.json?raw';
import {
  PEDESTRIAN_ACTIONS,
  PEDESTRIAN_ACTION_DURATIONS_S,
  PEDESTRIAN_ATLAS,
  PEDESTRIAN_BODY_WEIGHTED_BONES,
  PEDESTRIAN_BONE_NAMES,
  PEDESTRIAN_BUDGET,
  PEDESTRIAN_DETACHABLE_PARTS,
  PEDESTRIAN_DRIVER_FIT,
  PEDESTRIAN_FINGER_BONES_PER_HAND,
  PEDESTRIAN_GLB_URL,
  PEDESTRIAN_LOD_URLS,
  PEDESTRIAN_LOOP_ACTIONS,
  PEDESTRIAN_PART_NODES,
  PEDESTRIAN_PHYSICS_BODY_NAMES,
  PEDESTRIAN_PHYSICS_TOTAL_MASS_KG,
  PEDESTRIAN_RIG_PROFILE,
  PEDESTRIAN_SKELETON_NAME,
  PEDESTRIAN_SOCKETS,
  computePedestrianSteeringGrip,
  computePedestrianSteeringPalmCenter,
  getPedestrianFingerBones,
} from '../src/characters/pedestrianSpec';

// ---------------------------------------------------------------------------
// Minimal GLB 2.0 reader + animation sampler (independent of Three.js GLTFLoader)
// ---------------------------------------------------------------------------
interface GltfNode {
  name?: string;
  mesh?: number;
  skin?: number;
  children?: number[];
  translation?: [number, number, number];
  rotation?: [number, number, number, number];
  scale?: [number, number, number];
  extras?: Record<string, unknown>;
}
interface GltfAccessor {
  bufferView?: number;
  byteOffset?: number;
  componentType: number;
  normalized?: boolean;
  count: number;
  type: string;
}
interface GltfBufferView {
  buffer: number;
  byteOffset?: number;
  byteLength: number;
  byteStride?: number;
}
interface GltfAnimation {
  name?: string;
  channels: Array<{
    sampler: number;
    target: { node?: number; path: 'translation' | 'rotation' | 'scale' | 'weights' };
  }>;
  samplers: Array<{ input: number; output: number; interpolation?: string }>;
}
interface GltfMaterial {
  name?: string;
  doubleSided?: boolean;
  pbrMetallicRoughness?: {
    baseColorTexture?: { index: number };
    metallicRoughnessTexture?: { index: number };
  };
  extras?: Record<string, unknown>;
}
interface GltfJson {
  asset?: { version?: string; generator?: string };
  scene?: number;
  scenes?: Array<{ nodes?: number[] }>;
  nodes?: GltfNode[];
  meshes?: Array<{
    name?: string;
    primitives: Array<{
      attributes: Record<string, number>;
      indices?: number;
      material?: number;
    }>;
  }>;
  skins?: Array<{ joints: number[]; skeleton?: number }>;
  materials?: GltfMaterial[];
  images?: Array<{ bufferView?: number; mimeType?: string; name?: string; uri?: string }>;
  textures?: Array<{ sampler?: number; source?: number }>;
  animations?: GltfAnimation[];
  accessors?: GltfAccessor[];
  bufferViews?: GltfBufferView[];
}

interface GlbDocument {
  json: GltfJson;
  bin: Uint8Array;
  accessorCache: Map<number, Float64Array>;
}

const GLB_MAGIC = 0x46546c67;
const CHUNK_JSON = 0x4e4f534a;
const CHUNK_BIN = 0x004e4942;
const TYPE_COMPONENTS: Record<string, number> = {
  SCALAR: 1,
  VEC2: 2,
  VEC3: 3,
  VEC4: 4,
  MAT2: 4,
  MAT3: 9,
  MAT4: 16,
};
const COMPONENT_BYTES: Record<number, number> = {
  5120: 1,
  5121: 1,
  5122: 2,
  5123: 2,
  5125: 4,
  5126: 4,
};

function parseGlb(bytes: Uint8Array): GlbDocument {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  expect(view.getUint32(0, true)).toBe(GLB_MAGIC);
  expect(view.getUint32(4, true)).toBe(2);
  expect(view.getUint32(8, true)).toBe(bytes.byteLength);
  let offset = 12;
  let json: GltfJson | null = null;
  let bin: Uint8Array | null = null;
  const decoder = new TextDecoder();
  while (offset + 8 <= bytes.byteLength) {
    const length = view.getUint32(offset, true);
    const type = view.getUint32(offset + 4, true);
    const data = bytes.subarray(offset + 8, offset + 8 + length);
    if (type === CHUNK_JSON) json = JSON.parse(decoder.decode(data)) as GltfJson;
    else if (type === CHUNK_BIN) bin = data;
    offset += 8 + length;
  }
  expect(json).not.toBeNull();
  expect(bin).not.toBeNull();
  return { json: json!, bin: bin!, accessorCache: new Map() };
}

function readAccessor(doc: GlbDocument, index: number): Float64Array {
  const cached = doc.accessorCache.get(index);
  if (cached) return cached;
  const accessor = doc.json.accessors![index];
  const components = TYPE_COMPONENTS[accessor.type];
  const compBytes = COMPONENT_BYTES[accessor.componentType];
  const out = new Float64Array(accessor.count * components);
  if (accessor.bufferView !== undefined) {
    const bv = doc.json.bufferViews![accessor.bufferView];
    const base = (bv.byteOffset ?? 0) + (accessor.byteOffset ?? 0);
    const stride = bv.byteStride ?? compBytes * components;
    const view = new DataView(doc.bin.buffer, doc.bin.byteOffset, doc.bin.byteLength);
    for (let i = 0; i < accessor.count; i += 1) {
      for (let c = 0; c < components; c += 1) {
        const at = base + i * stride + c * compBytes;
        let value: number;
        switch (accessor.componentType) {
          case 5120:
            value = view.getInt8(at);
            break;
          case 5121:
            value = view.getUint8(at);
            break;
          case 5122:
            value = view.getInt16(at, true);
            break;
          case 5123:
            value = view.getUint16(at, true);
            break;
          case 5125:
            value = view.getUint32(at, true);
            break;
          case 5126:
            value = view.getFloat32(at, true);
            break;
          default:
            throw new Error(`Unsupported glTF componentType ${accessor.componentType}`);
        }
        if (accessor.normalized) {
          if (accessor.componentType === 5121) value /= 255;
          else if (accessor.componentType === 5123) value /= 65535;
          else if (accessor.componentType === 5120) value = Math.max(value / 127, -1);
          else if (accessor.componentType === 5122) value = Math.max(value / 32767, -1);
        }
        out[i * components + c] = value;
      }
    }
  }
  doc.accessorCache.set(index, out);
  return out;
}

function readImageBytes(doc: GlbDocument, imageIndex: number): Uint8Array {
  const image = doc.json.images![imageIndex];
  expect(image.uri).toBeUndefined();
  expect(image.bufferView).toBeDefined();
  const bv = doc.json.bufferViews![image.bufferView!];
  const start = bv.byteOffset ?? 0;
  return doc.bin.subarray(start, start + bv.byteLength);
}

function pngDimensions(bytes: Uint8Array): { width: number; height: number } {
  expect(Array.from(bytes.subarray(0, 8))).toEqual([137, 80, 78, 71, 13, 10, 26, 10]);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  return { width: view.getUint32(16, false), height: view.getUint32(20, false) };
}

const _localMatrix = new THREE.Matrix4();
const _localPos = new THREE.Vector3();
const _localQuat = new THREE.Quaternion();
const _localScale = new THREE.Vector3();

function restLocals(doc: GlbDocument): Array<{
  translation: THREE.Vector3;
  rotation: THREE.Quaternion;
  scale: THREE.Vector3;
}> {
  return (doc.json.nodes ?? []).map((node) => ({
    translation: new THREE.Vector3(...(node.translation ?? [0, 0, 0])),
    rotation: new THREE.Quaternion(...(node.rotation ?? [0, 0, 0, 1])),
    scale: new THREE.Vector3(...(node.scale ?? [1, 1, 1])),
  }));
}

function computeWorldMatrices(
  doc: GlbDocument,
  locals: ReturnType<typeof restLocals>,
): THREE.Matrix4[] {
  const nodes = doc.json.nodes ?? [];
  const world = new Array<THREE.Matrix4>(nodes.length);
  const visit = (index: number, parentWorld: THREE.Matrix4 | null) => {
    const local = locals[index];
    _localPos.copy(local.translation);
    _localQuat.copy(local.rotation);
    _localScale.copy(local.scale);
    _localMatrix.compose(_localPos, _localQuat, _localScale);
    const matrix = parentWorld ? parentWorld.clone().multiply(_localMatrix) : _localMatrix.clone();
    world[index] = matrix;
    for (const child of nodes[index].children ?? []) visit(child, matrix);
  };
  const sceneIndex = doc.json.scene ?? 0;
  for (const root of doc.json.scenes?.[sceneIndex]?.nodes ?? []) visit(root, null);
  nodes.forEach((_node, i) => {
    if (!world[i]) visit(i, null);
  });
  return world;
}

function sampleChannel(
  doc: GlbDocument,
  sampler: GltfAnimation['samplers'][number],
  time: number,
  isQuat: boolean,
): number[] {
  const times = readAccessor(doc, sampler.input);
  const outputs = readAccessor(doc, sampler.output);
  const accessor = doc.json.accessors![sampler.output];
  const comps = TYPE_COMPONENTS[accessor.type];
  const count = times.length;
  const valueAt = (i: number): number[] => {
    const result: number[] = [];
    for (let c = 0; c < comps; c += 1) result.push(outputs[i * comps + c]);
    return result;
  };
  if (time <= times[0]) return valueAt(0);
  if (time >= times[count - 1]) return valueAt(count - 1);
  let i = 0;
  while (i + 1 < count && times[i + 1] <= time) i += 1;
  if ((sampler.interpolation ?? 'LINEAR') === 'STEP') return valueAt(i);
  const alpha = (time - times[i]) / Math.max(times[i + 1] - times[i], 1e-9);
  const a = valueAt(i);
  const b = valueAt(i + 1);
  if (isQuat) {
    const qa = new THREE.Quaternion(a[0], a[1], a[2], a[3]);
    const qb = new THREE.Quaternion(b[0], b[1], b[2], b[3]);
    qa.slerp(qb, alpha);
    return [qa.x, qa.y, qa.z, qa.w];
  }
  return a.map((v, c) => v + (b[c] - v) * alpha);
}

interface SampledPose {
  locals: ReturnType<typeof restLocals>;
  world: THREE.Matrix4[];
  nodeIndex: Map<string, number>;
}

function restPose(doc: GlbDocument): SampledPose {
  const locals = restLocals(doc);
  const nodeIndex = new Map<string, number>();
  (doc.json.nodes ?? []).forEach((node, i) => {
    if (node.name) nodeIndex.set(node.name, i);
  });
  return { locals, world: computeWorldMatrices(doc, locals), nodeIndex };
}

function samplePose(doc: GlbDocument, animationName: string, time: number): SampledPose {
  const locals = restLocals(doc);
  const nodes = doc.json.nodes ?? [];
  const nodeIndex = new Map<string, number>();
  nodes.forEach((node, i) => {
    if (node.name) nodeIndex.set(node.name, i);
  });
  const animation = doc.json.animations?.find((a) => a.name === animationName);
  expect(animation, `animation ${animationName}`).toBeDefined();
  for (const channel of animation!.channels) {
    const node = channel.target.node;
    if (node === undefined || channel.target.path === 'weights') continue;
    const sampler = animation!.samplers[channel.sampler];
    const values = sampleChannel(doc, sampler, time, channel.target.path === 'rotation');
    if (channel.target.path === 'translation') locals[node].translation.set(values[0], values[1], values[2]);
    else if (channel.target.path === 'rotation') {
      locals[node].rotation.set(values[0], values[1], values[2], values[3]);
    } else if (channel.target.path === 'scale') locals[node].scale.set(values[0], values[1], values[2]);
  }
  return { locals, world: computeWorldMatrices(doc, locals), nodeIndex };
}

function nodeWorldPosition(pose: SampledPose, name: string): THREE.Vector3 {
  const index = pose.nodeIndex.get(name);
  expect(index, `node ${name}`).toBeDefined();
  return new THREE.Vector3().setFromMatrixPosition(pose.world[index!]);
}

function nodeWorldQuaternion(pose: SampledPose, name: string): THREE.Quaternion {
  const index = pose.nodeIndex.get(name);
  expect(index, `node ${name}`).toBeDefined();
  const q = new THREE.Quaternion();
  pose.world[index!].decompose(new THREE.Vector3(), q, new THREE.Vector3());
  return q;
}

function maxBonePositionDelta(a: SampledPose, b: SampledPose, bones: readonly string[]): number {
  let max = 0;
  for (const bone of bones) {
    max = Math.max(max, nodeWorldPosition(a, bone).distanceTo(nodeWorldPosition(b, bone)));
  }
  return max;
}

function nodeParentName(doc: GlbDocument, nodeName: string): string | null {
  const nodes = doc.json.nodes ?? [];
  const target = nodes.findIndex((n) => n.name === nodeName);
  expect(target).toBeGreaterThanOrEqual(0);
  for (const node of nodes) {
    if ((node.children ?? []).includes(target)) return node.name ?? null;
  }
  return null;
}

function summarizeMeshes(doc: GlbDocument): {
  triangles: number;
  vertices: number;
  primitives: number;
  materials: number;
} {
  let triangles = 0;
  let vertices = 0;
  let primitives = 0;
  const materialIndices = new Set<number>();
  for (const mesh of doc.json.meshes ?? []) {
    for (const primitive of mesh.primitives) {
      primitives += 1;
      triangles += doc.json.accessors![primitive.indices!].count / 3;
      vertices += doc.json.accessors![primitive.attributes.POSITION].count;
      if (primitive.material !== undefined) materialIndices.add(primitive.material);
    }
  }
  return { triangles, vertices, primitives, materials: materialIndices.size };
}

// ---------------------------------------------------------------------------
// Asset load + typed spec
// ---------------------------------------------------------------------------
interface PedestrianSpec {
  blender_version: string;
  rig_conventions: {
    rig_profile: string;
    rest_pose: string;
    rest_arm_abduction_deg: number;
    units: string;
    up_axis: string;
    forward_axis: string;
    side_suffix: string;
    root_bone: string;
    deform_only_skeleton: boolean;
    finger_joints_per_hand: number;
    physics_asset: string;
    material_slots: number;
    single_sided: boolean;
    animation_fps: number;
    lod_count: number;
  };
  budgets: {
    triangles: number;
    vertices: number;
    materials: number;
    material_channels: number;
    bones: number;
    max_triangles: number;
    max_bones: number;
    max_lod1_triangle_ratio: number;
    max_lod2_triangle_ratio: number;
  };
  materials: string[];
  atlas: {
    material: string;
    grid: number[];
    resolution: number[];
    base_color: string;
    orm: string;
    swatches: Array<{ name: string; srgb: string }>;
  };
  sockets: Array<{ name: string; bone: string; role: string; rest_position_gltf: number[] }>;
  lod_assets: Array<{
    lod: number;
    file: string;
    triangles: number;
    vertices: number;
    parts: string[];
    animations: string[];
  }>;
  bones: Array<{ name: string; parent: string | null; head_gltf: number[]; tail_gltf: number[] }>;
  parts: Array<{
    name: string;
    vertices: number;
    triangles: number;
    materials: string[];
    detachable: boolean;
    detach_joint: string;
    vertex_groups: string[];
  }>;
  actions: Array<{ name: string; duration_s: number; loop: boolean; ik_clamped_frames: number }>;
  detachable_parts: Array<{ node: string; joint: string }>;
  driver_fit: {
    steering_wheel_pivot_gltf: number[];
    steering_wheel_radius_m: number;
    steering_hand_outward_clearance_m: number;
    steering_hand_palm_along_m: number;
    steering_max_deg: number;
    seat_cushion_top_y_m: number;
    floor_top_y_m: number;
    roof_interior_min_y_m: number;
    seated_frame_1: {
      bounds_min: number[];
      bounds_max: number[];
      head_top_y: number;
      headroom_to_interior_roof_m: number;
      pelvis_head_gltf: number[];
      hand_l_gltf: number[];
      hand_r_gltf: number[];
      foot_l_gltf: number[];
      foot_r_gltf: number[];
    };
    steering_grip: {
      max_palm_center_to_grip_error_m: number;
      max_wrist_target_error_m: number;
      outward_clearance_m: number;
      palm_along_m: number;
    };
    transitions: {
      enter_end_to_sit_max_bone_delta_m: number;
      exit_start_to_sit_max_bone_delta_m: number;
      enter_start_root_gltf: number[];
      exit_end_root_gltf: number[];
    };
    ragdoll_end: { bounds_min: number[]; bounds_max: number[]; root_head_gltf: number[] };
  };
  ragdoll_physics: {
    asset_name: string;
    total_mass_kg: number;
    body_count: number;
    proxies: Array<{
      bone: string;
      collider: string;
      radius_m: number;
      length_m: number;
      mass_kg: number;
      parent: string | null;
      collision_group: string;
      disable_collision_with_parent: boolean;
    }>;
  };
  rest_bounds_gltf: { min: number[]; max: number[]; size: number[] };
  validation: { passed: boolean; checks: Array<{ name: string; passed: boolean; detail: string }> };
}

const spec = JSON.parse(pedestrianSpecRaw) as PedestrianSpec;
const readLod = (level: 0 | 1 | 2) =>
  parseGlb(readFileSync(new URL(`../public${PEDESTRIAN_LOD_URLS[level]}`, import.meta.url)));
const pedDocs = { 0: readLod(0), 1: readLod(1), 2: readLod(2) };
const pedDoc = pedDocs[0];
const carDoc = parseGlb(
  readFileSync(new URL('../public/assets/cars/sports_coupe_hero.glb', import.meta.url)),
);

const PEDESTRIAN_GLB_RELATIVE_PATH = `public${PEDESTRIAN_GLB_URL}`;

describe('Convention-compliant GTA IV-style Blender pedestrian', () => {
  it('ships LOD0/LOD1/LOD2 GLBs with valid glTF 2.0 metadata, shared skeleton, clips, sockets and atlas', () => {
    expect(PEDESTRIAN_GLB_RELATIVE_PATH).toBe('public/assets/characters/pedestrian_hero.glb');
    expect(PEDESTRIAN_LOD_URLS[1]).toBe('/assets/characters/pedestrian_lod1.glb');
    expect(PEDESTRIAN_LOD_URLS[2]).toBe('/assets/characters/pedestrian_lod2.glb');
    for (const level of [0, 1, 2] as const) {
      const doc = pedDocs[level];
      expect(doc.json.asset?.version).toBe('2.0');
      expect(doc.json.asset?.generator).toContain('glTF Blender I/O');
      expect(doc.json.scenes?.[doc.json.scene ?? 0]?.nodes?.map((i) => doc.json.nodes![i].name)).toEqual([
        PEDESTRIAN_SKELETON_NAME,
      ]);
      expect(doc.json.skins?.length).toBe(1);
      const jointNames = doc.json.skins![0].joints.map((i) => doc.json.nodes![i].name);
      expect(jointNames.length).toBe(PEDESTRIAN_BONE_NAMES.length);
      expect(jointNames.length).toBe(53);
      for (const bone of PEDESTRIAN_BONE_NAMES) expect(jointNames).toContain(bone);
      // Skeleton nodes are meshes/sockets/physics-free at the root and act as a single hierarchy.
      const rigNode = doc.json.nodes![doc.json.scenes![0].nodes![0]];
      expect(rigNode.extras?.rig_profile).toBe(PEDESTRIAN_RIG_PROFILE);
      expect(rigNode.extras?.rest_pose).toBe('A-pose');
      expect(rigNode.extras?.units).toBe('meters');
      expect(rigNode.extras?.up_axis).toBe('+Y');
      expect(rigNode.extras?.forward_axis).toBe('+Z');
      expect(rigNode.extras?.lod_count).toBe(3);
      // Root bone at origin with identity glTF rest transform.
      const rootNode = doc.json.nodes!.find((n) => n.name === 'root')!;
      expect(rootNode.translation).toBeUndefined();
      expect(rootNode.rotation).toBeUndefined();
      expect(rootNode.scale).toBeUndefined();
      // Sockets present on every LOD with identical names/bones.
      for (const socket of PEDESTRIAN_SOCKETS) {
        const node = doc.json.nodes!.find((n) => n.name === socket.name);
        expect(node, socket.name).toBeDefined();
        expect(node!.extras?.socket).toBe(true);
        expect(node!.extras?.socket_bone).toBe(socket.bone);
        expect(nodeParentName(doc, socket.name)).toBe(socket.bone);
      }
      // One atlas PBR material with embedded BC + ORM textures on every primitive.
      expect(doc.json.materials?.length).toBe(1);
      const mat = doc.json.materials![0];
      expect(mat.name).toBe(PEDESTRIAN_ATLAS.material);
      expect(mat.doubleSided).toBeFalsy();
      expect(mat.pbrMetallicRoughness?.baseColorTexture).toBeDefined();
      expect(mat.pbrMetallicRoughness?.metallicRoughnessTexture).toBeDefined();
      expect(doc.json.images?.length).toBe(2);
      expect(doc.json.images!.every((img) => img.uri === undefined && img.mimeType === 'image/png')).toBe(true);
      expect(doc.json.images!.map((img) => img.name).sort()).toEqual([...PEDESTRIAN_ATLAS.textureNames].sort());
      for (let i = 0; i < 2; i += 1) {
        const dim = pngDimensions(readImageBytes(doc, i));
        expect(dim.width).toBe(512);
        expect(dim.height).toBe(512);
      }
      for (const mesh of doc.json.meshes ?? []) {
        expect(mesh.primitives.length).toBe(1);
        for (const prim of mesh.primitives) {
          expect(prim.material).toBe(0);
          expect(prim.attributes.TEXCOORD_0).toBeDefined();
          const uv = readAccessor(doc, prim.attributes.TEXCOORD_0);
          let min = Infinity;
          let max = -Infinity;
          for (const value of uv) {
            min = Math.min(min, value);
            max = Math.max(max, value);
          }
          expect(min).toBeGreaterThanOrEqual(0);
          expect(max).toBeLessThanOrEqual(1);
        }
      }
      // Physics extras on the canonical 15 joint nodes.
      for (const body of PEDESTRIAN_PHYSICS_BODY_NAMES) {
        const node = doc.json.nodes!.find((n) => n.name === body);
        expect(node, body).toBeDefined();
        const phys = node!.extras?.physics as Record<string, unknown> | undefined;
        expect(phys, `physics extras on ${body}`).toBeDefined();
        expect(phys!.collider).toBe('capsule');
        expect(phys!.collision_group).toBe('ragdoll_body');
        expect(phys!.disable_collision_with_parent).toBe(true);
        expect(phys!.mass_kg).toBeGreaterThan(0);
      }
    }
    expect(spec.rig_conventions.rig_profile).toBe(PEDESTRIAN_RIG_PROFILE);
    expect(spec.validation.passed).toBe(true);
    for (const check of spec.validation.checks) expect(check.passed, check.name).toBe(true);
  });

  it('stays within triangle/material/bone budgets and LOD ratios with matching meshes and bounds', () => {
    const summaries = {
      0: summarizeMeshes(pedDocs[0]),
      1: summarizeMeshes(pedDocs[1]),
      2: summarizeMeshes(pedDocs[2]),
    };
    expect(summaries[0].triangles).toBe(PEDESTRIAN_BUDGET.triangles);
    expect(summaries[0].triangles).toBe(spec.budgets.triangles);
    expect(summaries[0].materials).toBe(PEDESTRIAN_BUDGET.materials);
    expect(summaries[0].primitives).toBe(6);
    expect(spec.budgets.materials).toBe(1);
    expect(spec.budgets.material_channels).toBe(9);
    expect(spec.budgets.bones).toBe(53);
    expect(spec.materials).toEqual([PEDESTRIAN_ATLAS.material]);
    expect(summaries[1].triangles).toBe(spec.lod_assets[1].triangles);
    expect(summaries[2].triangles).toBe(spec.lod_assets[2].triangles);
    expect(summaries[1].triangles / summaries[0].triangles).toBeLessThanOrEqual(0.55);
    expect(summaries[2].triangles / summaries[0].triangles).toBeLessThanOrEqual(0.3);
    expect(summaries[1].triangles).toBeLessThan(summaries[0].triangles);
    expect(summaries[2].triangles).toBeLessThan(summaries[1].triangles);
    for (const level of [1, 2] as const) {
      expect(summaries[level].materials).toBe(1);
      expect(summaries[level].primitives).toBe(6);
      const names = pedDocs[level].json.meshes!.map((m) => m.name).sort();
      expect(names).toEqual(
        PEDESTRIAN_PART_NODES.map((node) => `${node.replace('_LOD0', `_LOD${level}`)}_Mesh`).sort(),
      );
      // Mesh-space envelopes match LOD0 closely (same A-pose silhouette, not telescoped).
      for (const doc of [pedDocs[level]]) {
        for (const mesh of doc.json.meshes ?? []) {
          const prim = mesh.primitives[0];
          const pos = readAccessor(doc, prim.attributes.POSITION);
          let minY = Infinity;
          let maxY = -Infinity;
          for (let i = 0; i < pos.length; i += 3) {
            minY = Math.min(minY, pos[i + 1]);
            maxY = Math.max(maxY, pos[i + 1]);
          }
          expect(minY).toBeGreaterThan(-0.04);
          expect(maxY).toBeLessThan(1.86);
        }
      }
    }
    // LOD0 rest bounds: height 1.752m (HEAD_DROP 0.046m), width includes A-pose hands (~1.24m).
    let minX = Infinity;
    let maxX = -Infinity;
    let minY = Infinity;
    let maxY = -Infinity;
    for (const mesh of pedDoc.json.meshes ?? []) {
      const pos = readAccessor(pedDoc, mesh.primitives[0].attributes.POSITION);
      for (let i = 0; i < pos.length; i += 3) {
        minX = Math.min(minX, pos[i]);
        maxX = Math.max(maxX, pos[i]);
        minY = Math.min(minY, pos[i + 1]);
        maxY = Math.max(maxY, pos[i + 1]);
      }
    }
    expect(minY).toBeCloseTo(0, 2);
    expect(maxY).toBeGreaterThan(1.74);
    expect(maxY).toBeLessThan(1.84);
    expect(maxX - minX).toBeGreaterThan(1.15);
    expect(spec.rest_bounds_gltf.size[0]).toBeGreaterThan(1.15);
    expect(spec.rest_bounds_gltf.max[1]).toBeCloseTo(maxY, 2);
    expect(spec.lod_assets.map((l) => l.lod)).toEqual([0, 1, 2]);
    expect(spec.lod_assets.map((l) => l.file)).toEqual([
      'public/assets/characters/pedestrian_hero.glb',
      'public/assets/characters/pedestrian_lod1.glb',
      'public/assets/characters/pedestrian_lod2.glb',
    ]);
  });

  it('uses A-pose rest, UE5-compatible lowercase _l/_r bone names, 30 finger joints, and normalized chain weights on all LODs', () => {
    const docs = [0, 1, 2] as const;
    for (const level of docs) {
      const doc = pedDocs[level];
      const nodes = doc.json.nodes ?? [];
      const nodeByName = new Map(nodes.map((node, i) => [node.name, { node, index: i }]));
      const joints = doc.json.skins![0].joints.map((jointIndex) => nodes[jointIndex].name!);
      for (const bone of PEDESTRIAN_BONE_NAMES) {
        expect(bone).toBe(bone.toLowerCase());
        expect(joints).toContain(bone);
      }
      expect(PEDESTRIAN_BONE_NAMES.filter((b) => getPedestrianFingerBones('l').includes(b)).length).toBe(
        PEDESTRIAN_FINGER_BONES_PER_HAND,
      );
      expect(PEDESTRIAN_FINGER_BONES_PER_HAND).toBe(15);
      // Rest pose: A-pose left/right arm abduction ~41 deg from vertical, symmetric.
      const rest = restPose(doc);
      const shoulderL = nodeWorldPosition(rest, 'upperarm_l');
      const elbowL = nodeWorldPosition(rest, 'lowerarm_l');
      const shoulderR = nodeWorldPosition(rest, 'upperarm_r');
      const elbowR = nodeWorldPosition(rest, 'lowerarm_r');
      const dirL = elbowL.clone().sub(shoulderL).normalize();
      const dirR = elbowR.clone().sub(shoulderR).normalize();
      const abductL = THREE.MathUtils.radToDeg(Math.acos(THREE.MathUtils.clamp(-dirL.y, -1, 1)));
      const abductR = THREE.MathUtils.radToDeg(Math.acos(THREE.MathUtils.clamp(-dirR.y, -1, 1)));
      expect(abductL).toBeGreaterThan(30);
      expect(abductL).toBeLessThan(50);
      expect(abductL).toBeCloseTo(abductR, 1);
      expect(dirL.x).toBeGreaterThan(0.3); // +X = character left
      expect(dirR.x).toBeLessThan(-0.3);
      expect(shoulderL.y).toBeCloseTo(shoulderR.y, 3);
      // Root at origin; armature/mesh/part nodes carry no authored transforms (no scale tricks).
      expect(nodeWorldPosition(rest, 'root').length()).toBeLessThan(1e-5);
      const rigNode = nodes[doc.json.scenes![0].nodes![0]];
      expect(rigNode.translation).toBeUndefined();
      expect(rigNode.rotation).toBeUndefined();
      expect(rigNode.scale).toBeUndefined();
      for (const node of nodes) {
        if (node.name && PEDESTRIAN_PART_NODES.some((p) => p.replace('_LOD0', `_LOD${level}`) === node.name)) {
          expect(node.translation).toBeUndefined();
          expect(node.rotation).toBeUndefined();
          expect(node.scale).toBeUndefined();
        }
      }

      const detachByNode = new Map(
        PEDESTRIAN_DETACHABLE_PARTS.map((part) => [part.node.replace('_LOD0', `_LOD${level}`), part]),
      );
      for (const partName of PEDESTRIAN_PART_NODES.map((p) => p.replace('_LOD0', `_LOD${level}`))) {
        const entry = nodeByName.get(partName);
        expect(entry, partName).toBeDefined();
        expect(entry!.node.skin).toBe(0);
        expect(entry!.node.mesh).toBeDefined();
        const extras = entry!.node.extras ?? {};
        const detach = detachByNode.get(partName);
        if (detach) {
          expect(extras.detachable).toBe(true);
          expect(extras.detach_joint).toBe(detach.joint);
        } else {
          expect(extras.detachable).toBe(false);
        }
        const mesh = doc.json.meshes![entry!.node.mesh!];
        expect(mesh.name).toBe(`${partName}_Mesh`);
        const allowedBones = new Set(
          detach
            ? detach.weightedBones
            : PEDESTRIAN_BODY_WEIGHTED_BONES,
        );
        for (const primitive of mesh.primitives) {
          expect(primitive.attributes.JOINTS_0).toBeDefined();
          expect(primitive.attributes.WEIGHTS_0).toBeDefined();
          expect(primitive.attributes.JOINTS_1).toBeUndefined();
          const jointsData = readAccessor(doc, primitive.attributes.JOINTS_0);
          const weightsData = readAccessor(doc, primitive.attributes.WEIGHTS_0);
          const vertexCount = doc.json.accessors![primitive.attributes.POSITION].count;
          for (let v = 0; v < vertexCount; v += 1) {
            let sum = 0;
            for (let k = 0; k < 4; k += 1) {
              const w = weightsData[v * 4 + k];
              const jointName = joints[jointsData[v * 4 + k]];
              if (w > 1e-5) {
                sum += w;
                expect(allowedBones.has(jointName), `${partName} unexpected weight on ${jointName}`).toBe(true);
              }
            }
            expect(sum).toBeGreaterThan(0.999);
            expect(sum).toBeLessThan(1.001);
          }
        }
      }
    }
    // Body part weights never touch head/limb/finger bones; every finger joint deforms its own arm.
    const bodySpec = spec.parts.find((p) => p.name === 'SK_Ped_Body_LOD0')!;
    expect(bodySpec.vertex_groups).not.toContain('head');
    expect(bodySpec.vertex_groups.sort()).toEqual([...PEDESTRIAN_BODY_WEIGHTED_BONES].sort());
    const armL = spec.parts.find((p) => p.name === 'SK_Ped_Arm_L_LOD0')!;
    expect(armL.vertex_groups).toContain('index_03_l');
    expect(armL.vertex_groups).toContain('lowerarm_l');
    expect(spec.detachable_parts.map((p) => p.node).sort()).toEqual(
      PEDESTRIAN_DETACHABLE_PARTS.map((p) => p.node).sort(),
    );
    expect(spec.detachable_parts.map((p) => p.joint).sort()).toEqual(
      PEDESTRIAN_DETACHABLE_PARTS.map((p) => p.joint).sort(),
    );
  });

  it('exports all eight clips on every LOD with exact durations, loop closure, 30 fps sampling and no scale tracks', () => {
    for (const level of [0, 1, 2] as const) {
      const doc = pedDocs[level];
      const animations = doc.json.animations ?? [];
      expect(animations.map((a) => a.name).sort()).toEqual([...PEDESTRIAN_ACTIONS].sort());
      expect(spec.actions.map((a) => a.name).sort()).toEqual([...PEDESTRIAN_ACTIONS].sort());
      expect(spec.lod_assets[level].animations).toEqual([...PEDESTRIAN_ACTIONS]);
      for (const actionName of PEDESTRIAN_ACTIONS) {
        const animation = animations.find((a) => a.name === actionName)!;
        expect(animation.channels.some((c) => c.target.path === 'scale')).toBe(false);
        const pathCounts = animation.channels.reduce<Record<string, number>>((acc, channel) => {
          acc[channel.target.path] = (acc[channel.target.path] ?? 0) + 1;
          return acc;
        }, {});
        expect(pathCounts.rotation).toBe(PEDESTRIAN_BONE_NAMES.length);
        expect(pathCounts.translation).toBe(1);
        let minTime = Infinity;
        let maxTime = -Infinity;
        for (const sampler of animation.samplers) {
          const times = readAccessor(doc, sampler.input);
          minTime = Math.min(minTime, times[0]);
          maxTime = Math.max(maxTime, times[times.length - 1]);
        }
        const expectedDuration = PEDESTRIAN_ACTION_DURATIONS_S[actionName];
        expect(minTime).toBeCloseTo(0, 4);
        expect(maxTime).toBeCloseTo(expectedDuration, 4);
        const specAction = spec.actions.find((a) => a.name === actionName)!;
        expect(specAction.duration_s).toBeCloseTo(expectedDuration, 4);
        expect(specAction.loop).toBe(PEDESTRIAN_LOOP_ACTIONS.includes(actionName));
        expect(specAction.ik_clamped_frames).toBe(0);
        for (const bone of PEDESTRIAN_BONE_NAMES) {
          const nodeIndex = doc.json.nodes!.findIndex((n) => n.name === bone);
          expect(animation.channels.some((c) => c.target.node === nodeIndex)).toBe(true);
        }
      }
    }
  });

  it('loops Idle, Walk and Run cleanly in place; gait swaps lead feet and fingers articulate', () => {
    // Idle loop closure + subtle breathing/weight shift at ground level.
    const idleStart = samplePose(pedDoc, 'Idle', 0);
    const idleEnd = samplePose(pedDoc, 'Idle', PEDESTRIAN_ACTION_DURATIONS_S.Idle);
    expect(maxBonePositionDelta(idleStart, idleEnd, PEDESTRIAN_BONE_NAMES)).toBeLessThan(1e-4);
    const idleMid = samplePose(pedDoc, 'Idle', 0.5);
    const idleRoot = nodeWorldPosition(idleStart, 'root');
    expect(Math.abs(idleRoot.x)).toBeLessThan(1e-4);
    expect(Math.abs(idleRoot.z)).toBeLessThan(1e-4);
    expect(nodeWorldPosition(idleMid, 'head').distanceTo(nodeWorldPosition(idleStart, 'head'))).toBeGreaterThan(0.002);
    expect(nodeWorldPosition(idleMid, 'head').distanceTo(nodeWorldPosition(idleStart, 'head'))).toBeLessThan(0.03);
    expect(nodeWorldPosition(idleStart, 'foot_l').y).toBeLessThan(0.12);
    expect(nodeWorldPosition(idleStart, 'foot_r').y).toBeLessThan(0.12);

    for (const actionName of ['Walk', 'Run'] as const) {
      const duration = PEDESTRIAN_ACTION_DURATIONS_S[actionName];
      const start = samplePose(pedDoc, actionName, 0);
      const end = samplePose(pedDoc, actionName, duration);
      expect(maxBonePositionDelta(start, end, PEDESTRIAN_BONE_NAMES)).toBeLessThan(1e-4);
      const rootStart = nodeWorldPosition(start, 'root');
      expect(rootStart.x).toBeCloseTo(0, 3);
      expect(rootStart.z).toBeCloseTo(0, 3);
      const half = samplePose(pedDoc, actionName, duration * 0.5);
      const leadStart = nodeWorldPosition(start, 'foot_l').z - nodeWorldPosition(start, 'foot_r').z;
      const leadHalf = nodeWorldPosition(half, 'foot_l').z - nodeWorldPosition(half, 'foot_r').z;
      if (actionName === 'Walk') {
        expect(leadStart).toBeGreaterThan(0.25);
        expect(leadHalf).toBeLessThan(-0.25);
      } else {
        expect(leadStart).toBeGreaterThan(0.45);
        expect(leadHalf).toBeLessThan(-0.45);
      }
      let minFootY = Infinity;
      const samples = 48;
      for (let i = 0; i < samples; i += 1) {
        const pose = samplePose(pedDoc, actionName, (i / samples) * duration);
        for (const foot of ['foot_l', 'foot_r']) {
          const p = nodeWorldPosition(pose, foot);
          minFootY = Math.min(minFootY, p.y);
          expect(p.y).toBeLessThan(0.55);
        }
      }
      expect(minFootY).toBeGreaterThan(0.09);
    }

    // Articulated fingers: steering grip curls differ from relaxed Idle.
    const idleQ = (() => {
      const idx = pedDoc.json.nodes!.findIndex((n) => n.name === 'index_02_l');
      return samplePose(pedDoc, 'Idle', 0).locals[idx].rotation;
    })();
    const steerQ = (() => {
      const idx = pedDoc.json.nodes!.findIndex((n) => n.name === 'index_02_l');
      return samplePose(pedDoc, 'SteerCar', 0).locals[idx].rotation;
    })();
    expect(idleQ.angleTo(steerQ)).toBeGreaterThan(0.3);
  });

  it('aligns seated root, pelvis, hands, and feet to the hero coupe seat and floor', () => {
    const pose = samplePose(pedDoc, 'SitCar', 0);
    const root = nodeWorldPosition(pose, 'root');
    const pelvis = nodeWorldPosition(pose, 'pelvis');
    expect(root.toArray().map((v) => Number(v.toFixed(4)))).toEqual([...PEDESTRIAN_DRIVER_FIT.seatedRootGltf]);
    const seated = spec.driver_fit.seated_frame_1;
    expect(pelvis.x).toBeCloseTo(seated.pelvis_head_gltf[0], 3);
    expect(pelvis.y).toBeCloseTo(seated.pelvis_head_gltf[1], 3);
    expect(pelvis.z).toBeCloseTo(seated.pelvis_head_gltf[2], 3);
    expect(pelvis.y - PEDESTRIAN_DRIVER_FIT.seatCushionTopYM).toBeCloseTo(0.105, 2);
    for (const [bone, expected] of [
      ['hand_l', seated.hand_l_gltf],
      ['hand_r', seated.hand_r_gltf],
      ['foot_l', seated.foot_l_gltf],
      ['foot_r', seated.foot_r_gltf],
    ] as const) {
      const p = nodeWorldPosition(pose, bone);
      expect(p.x).toBeCloseTo(expected[0], 2);
      expect(p.y).toBeCloseTo(expected[1], 2);
      expect(p.z).toBeCloseTo(expected[2], 2);
    }
    expect(seated.bounds_min[1]).toBeGreaterThanOrEqual(PEDESTRIAN_DRIVER_FIT.floorTopYM - 0.005);
    expect(seated.bounds_min[1]).toBeLessThan(PEDESTRIAN_DRIVER_FIT.floorTopYM + 0.03);
    expect(seated.head_top_y).toBeLessThan(PEDESTRIAN_DRIVER_FIT.roofInteriorMinYM - 0.015);
    expect(seated.headroom_to_interior_roof_m).toBeGreaterThan(0.015);
    expect(seated.bounds_min[0]).toBeGreaterThan(-0.78);
    expect(seated.bounds_max[0]).toBeLessThan(0.08);
    expect(seated.bounds_min[2]).toBeGreaterThan(-0.66);
    expect(seated.bounds_max[2]).toBeLessThan(0.93);
    expect(seated.bounds_max[2]).toBeGreaterThan(0.88);
    expect(PEDESTRIAN_DRIVER_FIT.seatedHeadTopYM).toBeCloseTo(seated.head_top_y, 3);
    expect(PEDESTRIAN_DRIVER_FIT.seatedHeadroomM).toBeCloseTo(seated.headroom_to_interior_roof_m, 3);
  });

  it('matches the hero coupe steering wheel rig and grips the rim through SteerCar ±28°', () => {
    const carNodes = carDoc.json.nodes ?? [];
    const pivotNode = carNodes.find((node) => node.name === 'steering_wheel_pivot');
    expect(pivotNode).toBeDefined();
    expect(pivotNode!.translation).toEqual([-0.36000001430511475, 0.9049999713897705, 0.3400000035762787]);
    const pivotRot = new THREE.Quaternion(...(pivotNode!.rotation ?? [0, 0, 0, 1]));
    expect(pivotRot.x).toBeCloseTo(
      Math.sin((PEDESTRIAN_DRIVER_FIT.steeringColumnPitchDeg * Math.PI) / 360),
      4,
    );
    expect(pivotRot.w).toBeCloseTo(
      Math.cos((PEDESTRIAN_DRIVER_FIT.steeringColumnPitchDeg * Math.PI) / 360),
      4,
    );
    expect(PEDESTRIAN_DRIVER_FIT.steeringWheelPivotGltf).toEqual([-0.36, 0.905, 0.34]);
    expect(PEDESTRIAN_DRIVER_FIT.steeringWheelPivotGltf[0]).toBeCloseTo(pivotNode!.translation![0], 4);
    expect(PEDESTRIAN_DRIVER_FIT.steeringWheelPivotGltf[1]).toBeCloseTo(pivotNode!.translation![1], 4);
    expect(PEDESTRIAN_DRIVER_FIT.steeringWheelPivotGltf[2]).toBeCloseTo(pivotNode!.translation![2], 4);
    expect(spec.driver_fit.steering_wheel_radius_m).toBe(PEDESTRIAN_DRIVER_FIT.steeringWheelRadiusM);
    expect(spec.driver_fit.steering_hand_outward_clearance_m).toBe(PEDESTRIAN_DRIVER_FIT.steeringHandOutwardClearanceM);
    expect(spec.driver_fit.steering_hand_palm_along_m).toBe(PEDESTRIAN_DRIVER_FIT.steeringHandPalmAlongM);
    expect(spec.driver_fit.steering_max_deg).toBe(PEDESTRIAN_DRIVER_FIT.steeringMaxDeg);
    expect(PEDESTRIAN_DRIVER_FIT.outsideYawDeg).toBe(0);

    const rest = restPose(pedDoc);
    const localHandVec: Record<'L' | 'R', THREE.Vector3> = {
      L: new THREE.Vector3(),
      R: new THREE.Vector3(),
    };
    for (const side of ['L', 'R'] as const) {
      const bone = spec.bones.find((b) => b.name === `hand_${side.toLowerCase()}`)!;
      const head = new THREE.Vector3(...bone.head_gltf);
      const tail = new THREE.Vector3(...bone.tail_gltf);
      const restQ = nodeWorldQuaternion(rest, `hand_${side.toLowerCase()}`);
      localHandVec[side].copy(tail.sub(head)).applyQuaternion(restQ.clone().invert());
    }

    const duration = PEDESTRIAN_ACTION_DURATIONS_S.SteerCar;
    let maxError = 0;
    for (const time of [0, 0.6, 1.2, 1.8, 2.4]) {
      const pose = samplePose(pedDoc, 'SteerCar', time);
      const angle = PEDESTRIAN_DRIVER_FIT.steeringMaxDeg * Math.sin((2 * Math.PI * time) / duration);
      for (const side of ['L', 'R'] as const) {
        const handName = `hand_${side.toLowerCase()}`;
        const handPos = nodeWorldPosition(pose, handName);
        const handQ = nodeWorldQuaternion(pose, handName);
        const handDir = localHandVec[side].clone().applyQuaternion(handQ).normalize();
        const palm = handPos.addScaledVector(handDir, PEDESTRIAN_DRIVER_FIT.steeringHandPalmAlongM);
        const grip = new THREE.Vector3(...computePedestrianSteeringGrip(side, angle));
        const palmCenter = new THREE.Vector3(...computePedestrianSteeringPalmCenter(side, angle));
        maxError = Math.max(maxError, palm.distanceTo(palmCenter));
        // Palm rests on the rim's outer surface, radially clear of the torus centerline.
        expect(palm.distanceTo(grip)).toBeCloseTo(PEDESTRIAN_DRIVER_FIT.steeringHandOutwardClearanceM, 2);
        expect(palmCenter.distanceTo(grip)).toBeCloseTo(PEDESTRIAN_DRIVER_FIT.steeringHandOutwardClearanceM, 3);
      }
    }
    expect(maxError).toBeLessThan(0.008);
    expect(spec.driver_fit.steering_grip.max_palm_center_to_grip_error_m).toBeLessThan(0.01);
    expect(spec.driver_fit.steering_grip.max_wrist_target_error_m).toBeLessThan(0.01);
    expect(spec.driver_fit.steering_grip.outward_clearance_m).toBe(PEDESTRIAN_DRIVER_FIT.steeringHandOutwardClearanceM);
    expect(spec.driver_fit.steering_grip.palm_along_m).toBe(PEDESTRIAN_DRIVER_FIT.steeringHandPalmAlongM);
  });

  it('hands off seamlessly EnterCar → SitCar → ExitCar and ends outside the driver door', () => {
    const sitStart = samplePose(pedDoc, 'SitCar', 0);
    const enterStart = samplePose(pedDoc, 'EnterCar', 0);
    const enterEnd = samplePose(pedDoc, 'EnterCar', PEDESTRIAN_ACTION_DURATIONS_S.EnterCar);
    const exitStart = samplePose(pedDoc, 'ExitCar', 0);
    const exitEnd = samplePose(pedDoc, 'ExitCar', PEDESTRIAN_ACTION_DURATIONS_S.ExitCar);
    expect(maxBonePositionDelta(enterEnd, sitStart, PEDESTRIAN_BONE_NAMES)).toBeLessThan(1e-4);
    expect(maxBonePositionDelta(exitStart, sitStart, PEDESTRIAN_BONE_NAMES)).toBeLessThan(1e-4);
    const enterRoot = nodeWorldPosition(enterStart, 'root');
    const exitRoot = nodeWorldPosition(exitEnd, 'root');
    expect(enterRoot.x).toBeLessThan(-1.15);
    expect(exitRoot.x).toBeLessThan(-1.15);
    expect(enterRoot.x).toBeCloseTo(PEDESTRIAN_DRIVER_FIT.outsideRootGltf[0], 3);
    expect(exitRoot.z).toBeCloseTo(PEDESTRIAN_DRIVER_FIT.outsideRootGltf[2], 3);
    const midEnter = samplePose(pedDoc, 'EnterCar', 1.0);
    const midRoot = nodeWorldPosition(midEnter, 'root');
    expect(midRoot.x).toBeGreaterThan(-1.15);
    expect(midRoot.x).toBeLessThan(-0.70);
    expect(midRoot.y).toBeLessThan(-0.05);
    expect(spec.driver_fit.transitions.enter_end_to_sit_max_bone_delta_m).toBeLessThan(1e-4);
    expect(spec.driver_fit.transitions.exit_start_to_sit_max_bone_delta_m).toBeLessThan(1e-4);
    expect(spec.driver_fit.transitions.enter_start_root_gltf[0]).toBeCloseTo(enterRoot.x, 3);
    expect(spec.driver_fit.transitions.exit_end_root_gltf[0]).toBeCloseTo(exitRoot.x, 3);
  });

  it('authors a grounded Ragdoll collapse with a 15-body / 72.2 kg PHYS_Pedestrian capsule contract', () => {
    const duration = PEDESTRIAN_ACTION_DURATIONS_S.Ragdoll;
    const start = samplePose(pedDoc, 'Ragdoll', 0);
    const end = samplePose(pedDoc, 'Ragdoll', duration);
    expect(nodeWorldPosition(start, 'head').y).toBeGreaterThan(1.4);
    expect(nodeWorldPosition(end, 'head').y).toBeLessThan(0.4);
    const rootEnd = nodeWorldPosition(end, 'root');
    expect(rootEnd.y).toBeLessThan(0.25);
    expect(rootEnd.y).toBeGreaterThan(0.1);
    const minBoneY = Math.min(...PEDESTRIAN_BONE_NAMES.map((b) => nodeWorldPosition(end, b).y));
    expect(minBoneY).toBeGreaterThan(-0.05);
    expect(spec.driver_fit.ragdoll_end.bounds_min[1]).toBeGreaterThanOrEqual(-0.02);
    expect(spec.driver_fit.ragdoll_end.bounds_max[1]).toBeLessThan(0.6);

    expect(spec.ragdoll_physics.asset_name).toBe('PHYS_Pedestrian');
    expect(spec.ragdoll_physics.body_count).toBe(PEDESTRIAN_BUDGET.physicsBodies);
    expect(spec.ragdoll_physics.body_count).toBe(15);
    expect(spec.ragdoll_physics.total_mass_kg).toBeCloseTo(PEDESTRIAN_PHYSICS_TOTAL_MASS_KG, 2);
    expect(spec.ragdoll_physics.total_mass_kg).toBeCloseTo(72.2, 1);
    expect(spec.ragdoll_physics.proxies.map((p) => p.bone)).toEqual([...PEDESTRIAN_PHYSICS_BODY_NAMES]);
    for (const proxy of spec.ragdoll_physics.proxies) {
      expect(proxy.collider).toBe('capsule');
      expect(proxy.radius_m).toBeGreaterThan(0.03);
      expect(proxy.mass_kg).toBeGreaterThan(0);
      expect(proxy.collision_group).toBe('ragdoll_body');
      expect(proxy.disable_collision_with_parent).toBe(true);
      if (proxy.parent !== null) expect(PEDESTRIAN_PHYSICS_BODY_NAMES).toContain(proxy.parent);
    }
  });

  it('binds all SOCKET_* empties to their bones and moves them with the skeleton', () => {
    const rest = restPose(pedDoc);
    const sit = samplePose(pedDoc, 'SitCar', 0);
    expect(spec.sockets.map((s) => s.name)).toEqual(PEDESTRIAN_SOCKETS.map((s) => s.name));
    for (const socket of PEDESTRIAN_SOCKETS) {
      const restPos = nodeWorldPosition(rest, socket.name);
      const bonePos = nodeWorldPosition(rest, socket.bone);
      const specPos = new THREE.Vector3(...spec.sockets.find((s) => s.name === socket.name)!.rest_position_gltf);
      expect(restPos.distanceTo(specPos)).toBeLessThan(0.02);
      expect(restPos.distanceTo(bonePos)).toBeLessThan(0.45);
      const sitPos = nodeWorldPosition(sit, socket.name);
      const sitBonePos = nodeWorldPosition(sit, socket.bone);
      // Socket remains rigidly tied to its bone during animation (offset preserved).
      const offsetRest = restPos.clone().sub(bonePos);
      const offsetSit = sitPos.clone().sub(sitBonePos);
      expect(offsetRest.length()).toBeCloseTo(offsetSit.length(), 2);
      if (socket.name === 'SOCKET_Hand_L') {
        expect(sitPos.distanceTo(restPos)).toBeGreaterThan(0.2);
      }
    }
  });

  it('keeps identical skeleton rest offsets and clip poses across LOD0/LOD1/LOD2', () => {
    const rest0 = restPose(pedDocs[0]);
    for (const level of [1, 2] as const) {
      const rest = restPose(pedDocs[level]);
      expect(maxBonePositionDelta(rest0, rest, PEDESTRIAN_BONE_NAMES)).toBeLessThan(1e-4);
      const sit0 = samplePose(pedDocs[0], 'SitCar', 0);
      const sitL = samplePose(pedDocs[level], 'SitCar', 0);
      expect(maxBonePositionDelta(sit0, sitL, PEDESTRIAN_BONE_NAMES)).toBeLessThan(1e-4);
      const walk0 = samplePose(pedDocs[0], 'Walk', 0.4);
      const walkL = samplePose(pedDocs[level], 'Walk', 0.4);
      expect(maxBonePositionDelta(walk0, walkL, PEDESTRIAN_BONE_NAMES)).toBeLessThan(1e-4);
    }
  });
});
