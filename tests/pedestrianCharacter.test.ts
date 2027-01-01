import { describe, it, expect } from 'vitest';
import { readFileSync } from 'node:fs';
import * as THREE from 'three';
import pedestrianSpecRaw from '../output/pedestrian_spec.json?raw';
import {
  PEDESTRIAN_ACTIONS,
  PEDESTRIAN_ACTION_DURATIONS_S,
  PEDESTRIAN_BODY_WEIGHTED_BONES,
  PEDESTRIAN_BONE_NAMES,
  PEDESTRIAN_BUDGET,
  PEDESTRIAN_DETACHABLE_PARTS,
  PEDESTRIAN_DRIVER_FIT,
  PEDESTRIAN_GLB_URL,
  PEDESTRIAN_LOOP_ACTIONS,
  PEDESTRIAN_PART_NODES,
  computePedestrianSteeringGrip,
} from '../src/characters/pedestrianSpec';

// ---------------------------------------------------------------------------
// Minimal GLB 2.0 reader + animation sampler (no browser/DOM dependencies)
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
  materials?: Array<{ name?: string }>;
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
    if (type === CHUNK_JSON) {
      json = JSON.parse(decoder.decode(data)) as GltfJson;
    } else if (type === CHUNK_BIN) {
      bin = data;
    }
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
  const parent = new Int32Array(nodes.length).fill(-1);
  nodes.forEach((node, i) => {
    for (const child of node.children ?? []) parent[child] = i;
  });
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
  const roots = doc.json.scenes?.[sceneIndex]?.nodes ?? [];
  for (const root of roots) visit(root, null);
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
  const t0 = times[i];
  const t1 = times[i + 1];
  const alpha = (time - t0) / Math.max(t1 - t0, 1e-9);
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

function boneWorldPosition(pose: SampledPose, name: string): THREE.Vector3 {
  const index = pose.nodeIndex.get(name);
  expect(index, `node ${name}`).toBeDefined();
  return new THREE.Vector3().setFromMatrixPosition(pose.world[index!]);
}

function boneWorldQuaternion(pose: SampledPose, name: string): THREE.Quaternion {
  const index = pose.nodeIndex.get(name);
  expect(index, `node ${name}`).toBeDefined();
  const q = new THREE.Quaternion();
  pose.world[index!].decompose(new THREE.Vector3(), q, new THREE.Vector3());
  return q;
}

function maxBonePositionDelta(a: SampledPose, b: SampledPose, bones: readonly string[]): number {
  let max = 0;
  for (const bone of bones) {
    max = Math.max(max, boneWorldPosition(a, bone).distanceTo(boneWorldPosition(b, bone)));
  }
  return max;
}

// ---------------------------------------------------------------------------
// Asset load + metadata
// ---------------------------------------------------------------------------
interface PedestrianSpec {
  blender_version: string;
  budgets: { triangles: number; vertices: number; materials: number; bones: number; max_triangles: number };
  materials: string[];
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
      hand_L_gltf: number[];
      hand_R_gltf: number[];
      foot_L_gltf: number[];
      foot_R_gltf: number[];
    };
    steering_grip: { max_palm_to_rim_error_m: number; mean_palm_to_rim_error_m: number; max_wrist_target_error_m: number };
    transitions: {
      enter_end_to_sit_max_bone_delta_m: number;
      exit_start_to_sit_max_bone_delta_m: number;
      enter_start_root_gltf: number[];
      exit_end_root_gltf: number[];
    };
    ragdoll_end: { bounds_min: number[]; bounds_max: number[]; root_head_gltf: number[] };
  };
  ragdoll_physics: {
    total_mass_kg: number;
    proxy_count: number;
    proxies: Array<{ bone: string; collider: string; length_m: number; radius_m: number; mass_kg: number; parent: string | null }>;
  };
  rest_bounds_gltf: { min: number[]; max: number[]; size: number[] };
  validation: { passed: boolean; checks: Array<{ name: string; passed: boolean; detail: string }> };
}

const spec = JSON.parse(pedestrianSpecRaw) as PedestrianSpec;
const glbBytes = readFileSync(new URL('../public/assets/characters/pedestrian_hero.glb', import.meta.url));
const pedDoc = parseGlb(glbBytes);
const carBytes = readFileSync(new URL('../public/assets/cars/sports_coupe_hero.glb', import.meta.url));
const carDoc = parseGlb(carBytes);

const PEDESTRIAN_GLB_RELATIVE_PATH = `public${PEDESTRIAN_GLB_URL}`;

describe('GTA IV-style Blender pedestrian character asset', () => {
  it('ships the generated GLB at the shared runtime URL with valid glTF 2.0 metadata', () => {
    expect(PEDESTRIAN_GLB_RELATIVE_PATH).toBe('public/assets/characters/pedestrian_hero.glb');
    expect(pedDoc.json.asset?.version).toBe('2.0');
    expect(pedDoc.json.asset?.generator).toContain('glTF Blender I/O');
    expect(pedDoc.json.scenes?.[pedDoc.json.scene ?? 0]?.nodes?.map((i) => pedDoc.json.nodes![i].name)).toEqual(['ped_rig']);
    expect(pedDoc.json.skins?.length).toBe(1);
    expect(pedDoc.json.skins![0].joints.length).toBe(PEDESTRIAN_BONE_NAMES.length);
    const jointNames = pedDoc.json.skins![0].joints.map((i) => pedDoc.json.nodes![i].name);
    for (const bone of PEDESTRIAN_BONE_NAMES) expect(jointNames).toContain(bone);
    expect(jointNames.length).toBe(23);
  });

  it('stays inside the GTA IV-era low-poly triangle, vertex, material, and bone budgets', () => {
    let triangles = 0;
    let gltfVertices = 0;
    const materialsUsed = new Set<number>();
    for (const mesh of pedDoc.json.meshes ?? []) {
      for (const primitive of mesh.primitives) {
        triangles += pedDoc.json.accessors![primitive.indices!].count / 3;
        gltfVertices += pedDoc.json.accessors![primitive.attributes.POSITION].count;
        if (primitive.material !== undefined) materialsUsed.add(primitive.material);
      }
    }
    expect(triangles).toBe(PEDESTRIAN_BUDGET.triangles);
    expect(triangles).toBe(spec.budgets.triangles);
    expect(triangles).toBeLessThanOrEqual(PEDESTRIAN_BUDGET.maxTriangles);
    expect(gltfVertices).toBeGreaterThan(spec.budgets.vertices); // glTF splits vertices at material seams
    expect(gltfVertices).toBeLessThan(6000);
    expect(materialsUsed.size).toBe(PEDESTRIAN_BUDGET.materials);
    expect(spec.budgets.materials).toBe(PEDESTRIAN_BUDGET.materials);
    expect(spec.budgets.bones).toBe(PEDESTRIAN_BUDGET.bones);
    expect(spec.validation.passed).toBe(true);
    for (const check of spec.validation.checks) expect(check.passed, check.name).toBe(true);
    // Rest bounds in mesh space
    let minY = Infinity;
    let maxY = -Infinity;
    for (const mesh of pedDoc.json.meshes ?? []) {
      for (const primitive of mesh.primitives) {
        const pos = readAccessor(pedDoc, primitive.attributes.POSITION);
        for (let i = 0; i < pos.length; i += 3) {
          minY = Math.min(minY, pos[i + 1]);
          maxY = Math.max(maxY, pos[i + 1]);
        }
      }
    }
    expect(minY).toBeCloseTo(0, 2);
    expect(maxY).toBeGreaterThan(1.76);
    expect(maxY).toBeLessThan(1.84);
    expect(spec.rest_bounds_gltf.min[1]).toBeCloseTo(0, 2);
    expect(spec.rest_bounds_gltf.max[1]).toBeCloseTo(maxY, 2);
  });

  it('exposes six skinned mesh regions with five removable limbs/head and clean bone-restricted weights', () => {
    const nodes = pedDoc.json.nodes ?? [];
    const nodeByName = new Map(nodes.map((node, i) => [node.name, { node, index: i }]));
    const joints = pedDoc.json.skins![0].joints.map((jointIndex) => nodes[jointIndex].name!);
    const detachByNode = new Map(PEDESTRIAN_DETACHABLE_PARTS.map((part) => [part.node, part]));

    for (const partName of PEDESTRIAN_PART_NODES) {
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
      const mesh = pedDoc.json.meshes![entry!.node.mesh!];
      expect(mesh.name).toBe(`${partName}_mesh`);
      const allowedBones = new Set(detach ? detach.weightedBones : PEDESTRIAN_BODY_WEIGHTED_BONES);
      for (const primitive of mesh.primitives) {
        expect(primitive.attributes.JOINTS_0).toBeDefined();
        expect(primitive.attributes.WEIGHTS_0).toBeDefined();
        expect(primitive.attributes.JOINTS_1).toBeUndefined();
        const jointsData = readAccessor(pedDoc, primitive.attributes.JOINTS_0);
        const weightsData = readAccessor(pedDoc, primitive.attributes.WEIGHTS_0);
        const vertexCount = pedDoc.json.accessors![primitive.attributes.POSITION].count;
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
      const specPart = spec.parts.find((p) => p.name === partName);
      expect(specPart, partName).toBeDefined();
      expect(specPart!.detachable).toBe(Boolean(detach));
      expect(specPart!.detach_joint).toBe(detach?.joint ?? '');
    }
    // Body must never be weighted to the head or limb bones, so detached parts leave a stable torso.
    const body = spec.parts.find((p) => p.name === 'ped_body')!;
    expect(body.vertex_groups).not.toContain('head');
    expect(body.vertex_groups.sort()).toEqual([...PEDESTRIAN_BODY_WEIGHTED_BONES].sort());
    const specDetach = spec.detachable_parts.map((p) => p.node).sort();
    expect(specDetach).toEqual(PEDESTRIAN_DETACHABLE_PARTS.map((p) => p.node).sort());
  });

  it('exports all seven required actions with exact durations, loop closure, and no IK clamping', () => {
    const animations = pedDoc.json.animations ?? [];
    expect(animations.map((a) => a.name).sort()).toEqual([...PEDESTRIAN_ACTIONS].sort());
    expect(spec.actions.map((a) => a.name).sort()).toEqual([...PEDESTRIAN_ACTIONS].sort());
    for (const actionName of PEDESTRIAN_ACTIONS) {
      const animation = animations.find((a) => a.name === actionName)!;
      const times = animation.samplers.map((s) => readAccessor(pedDoc, s.input));
      let minTime = Infinity;
      let maxTime = -Infinity;
      for (const t of times) {
        minTime = Math.min(minTime, t[0]);
        maxTime = Math.max(maxTime, t[t.length - 1]);
      }
      const expectedDuration = PEDESTRIAN_ACTION_DURATIONS_S[actionName];
      expect(minTime).toBeCloseTo(0, 4);
      expect(maxTime).toBeCloseTo(expectedDuration, 4);
      const specAction = spec.actions.find((a) => a.name === actionName)!;
      expect(specAction.duration_s).toBeCloseTo(expectedDuration, 4);
      expect(specAction.loop).toBe(PEDESTRIAN_LOOP_ACTIONS.includes(actionName));
      expect(specAction.ik_clamped_frames).toBe(0);
      const channelsPerBone = animation.channels.length / PEDESTRIAN_BONE_NAMES.length;
      expect(Number.isInteger(channelsPerBone)).toBe(true);
      // Every joint is animated.
      for (const bone of PEDESTRIAN_BONE_NAMES) {
        const nodeIndex = pedDoc.json.nodes!.findIndex((n) => n.name === bone);
        expect(nodeIndex).toBeGreaterThanOrEqual(0);
        expect(animation.channels.some((c) => c.target.node === nodeIndex)).toBe(true);
      }
    }
  });

  it('loops Walk and Run cleanly in place and swaps the leading foot across the cycle', () => {
    for (const actionName of ['Walk', 'Run'] as const) {
      const duration = PEDESTRIAN_ACTION_DURATIONS_S[actionName];
      const start = samplePose(pedDoc, actionName, 0);
      const end = samplePose(pedDoc, actionName, duration);
      expect(maxBonePositionDelta(start, end, PEDESTRIAN_BONE_NAMES)).toBeLessThan(1e-4);
      const rootStart = boneWorldPosition(start, 'root');
      expect(rootStart.x).toBeCloseTo(0, 3);
      expect(rootStart.z).toBeCloseTo(0, 3);
      const half = samplePose(pedDoc, actionName, duration * 0.5);
      const leftStart = boneWorldPosition(start, 'foot_L');
      const rightStart = boneWorldPosition(start, 'foot_R');
      const leftHalf = boneWorldPosition(half, 'foot_L');
      const rightHalf = boneWorldPosition(half, 'foot_R');
      const leadStart = leftStart.z - rightStart.z;
      const leadHalf = leftHalf.z - rightHalf.z;
      if (actionName === 'Walk') {
        expect(leadStart).toBeGreaterThan(0.25);
        expect(leadHalf).toBeLessThan(-0.25);
      } else {
        expect(leadStart).toBeGreaterThan(0.45);
        expect(leadHalf).toBeLessThan(-0.45);
      }
      // Feet stay near the ground plane across the loop.
      let minFootY = Infinity;
      const samples = 72;
      for (let i = 0; i < samples; i += 1) {
        const pose = samplePose(pedDoc, actionName, (i / samples) * duration);
        for (const foot of ['foot_L', 'foot_R']) {
          const p = boneWorldPosition(pose, foot);
          minFootY = Math.min(minFootY, p.y);
          expect(p.y).toBeLessThan(0.55);
        }
      }
      expect(minFootY).toBeGreaterThan(0.09);
    }
  });

  it('aligns seated root, pelvis, hands, and feet to the hero coupe seat and floor', () => {
    const pose = samplePose(pedDoc, 'SitCar', 0);
    const root = boneWorldPosition(pose, 'root');
    const pelvis = boneWorldPosition(pose, 'pelvis');
    expect(root.toArray().map((v) => Number(v.toFixed(4)))).toEqual([...PEDESTRIAN_DRIVER_FIT.seatedRootGltf]);
    const seated = spec.driver_fit.seated_frame_1;
    expect(pelvis.x).toBeCloseTo(seated.pelvis_head_gltf[0], 3);
    expect(pelvis.y).toBeCloseTo(seated.pelvis_head_gltf[1], 3);
    expect(pelvis.z).toBeCloseTo(seated.pelvis_head_gltf[2], 3);
    // Hip joint sits 5 cm above the sculpted coupe cushion top (0.445 m).
    expect(pelvis.y - PEDESTRIAN_DRIVER_FIT.seatCushionTopYM).toBeCloseTo(0.05, 2);
    for (const [bone, expected] of [
      ['hand_L', seated.hand_L_gltf],
      ['hand_R', seated.hand_R_gltf],
      ['foot_L', seated.foot_L_gltf],
      ['foot_R', seated.foot_R_gltf],
    ] as const) {
      const p = boneWorldPosition(pose, bone);
      expect(p.x).toBeCloseTo(expected[0], 2);
      expect(p.y).toBeCloseTo(expected[1], 2);
      expect(p.z).toBeCloseTo(expected[2], 2);
    }
    // Both boots rest on the cabin floor (ankle ~10.8 cm above the floor at the slight toe-up pitch).
    expect(seated.bounds_min[1]).toBeGreaterThanOrEqual(PEDESTRIAN_DRIVER_FIT.floorTopYM - 0.005);
    expect(seated.bounds_min[1]).toBeLessThan(PEDESTRIAN_DRIVER_FIT.floorTopYM + 0.03);
    // Head clears the coupe roofline with margin; body stays inside the driver cabin envelope.
    expect(seated.head_top_y).toBeLessThan(PEDESTRIAN_DRIVER_FIT.roofInteriorMinYM - 0.015);
    expect(seated.headroom_to_interior_roof_m).toBeGreaterThan(0.015);
    expect(seated.bounds_min[0]).toBeGreaterThan(-0.78);
    expect(seated.bounds_max[0]).toBeLessThan(0.08);
    expect(seated.bounds_min[2]).toBeGreaterThan(-0.66);
    expect(seated.bounds_max[2]).toBeLessThan(0.82);
  });

  it('matches the hero coupe steering wheel rig and grips the rim through SteerCar ±28°', () => {
    const carNodes = carDoc.json.nodes ?? [];
    const pivotNode = carNodes.find((node) => node.name === 'steering_wheel_pivot');
    expect(pivotNode).toBeDefined();
    expect(pivotNode!.translation).toEqual([-0.36000001430511475, 0.7850000262260437, 0.3100000023841858]);
    const pivotRot = new THREE.Quaternion(...(pivotNode!.rotation ?? [0, 0, 0, 1]));
    expect(pivotRot.x).toBeCloseTo(Math.sin((PEDESTRIAN_DRIVER_FIT.steeringColumnPitchDeg * Math.PI) / 360), 4);
    expect(pivotRot.w).toBeCloseTo(Math.cos((PEDESTRIAN_DRIVER_FIT.steeringColumnPitchDeg * Math.PI) / 360), 4);
    expect(PEDESTRIAN_DRIVER_FIT.steeringWheelPivotGltf).toEqual([-0.36, 0.785, 0.31]);
    expect(PEDESTRIAN_DRIVER_FIT.steeringWheelPivotGltf[0]).toBeCloseTo(pivotNode!.translation![0], 4);
    expect(PEDESTRIAN_DRIVER_FIT.steeringWheelPivotGltf[1]).toBeCloseTo(pivotNode!.translation![1], 4);
    expect(PEDESTRIAN_DRIVER_FIT.steeringWheelPivotGltf[2]).toBeCloseTo(pivotNode!.translation![2], 4);
    expect(spec.driver_fit.steering_wheel_radius_m).toBe(PEDESTRIAN_DRIVER_FIT.steeringWheelRadiusM);
    expect(spec.driver_fit.steering_max_deg).toBe(PEDESTRIAN_DRIVER_FIT.steeringMaxDeg);

    const restWorld = computeWorldMatrices(pedDoc, restLocals(pedDoc));
    const nodeByName = new Map((pedDoc.json.nodes ?? []).map((node, i) => [node.name, i]));
    const localHandVec: Record<'L' | 'R', THREE.Vector3> = { L: new THREE.Vector3(), R: new THREE.Vector3() };
    for (const side of ['L', 'R'] as const) {
      const bone = spec.bones.find((b) => b.name === `hand_${side}`)!;
      const head = new THREE.Vector3(...bone.head_gltf);
      const tail = new THREE.Vector3(...bone.tail_gltf);
      const restQ = new THREE.Quaternion();
      restWorld[nodeByName.get(`hand_${side}`)!].decompose(new THREE.Vector3(), restQ, new THREE.Vector3());
      localHandVec[side].copy(tail.sub(head)).applyQuaternion(restQ.clone().invert());
    }

    const duration = PEDESTRIAN_ACTION_DURATIONS_S.SteerCar;
    const sampleTimes = [0, 0.6, 1.2, 1.8, 2.4];
    let maxError = 0;
    for (const time of sampleTimes) {
      const pose = samplePose(pedDoc, 'SteerCar', time);
      const angle = PEDESTRIAN_DRIVER_FIT.steeringMaxDeg * Math.sin((2 * Math.PI * time) / duration);
      for (const side of ['L', 'R'] as const) {
        const handIndex = nodeByName.get(`hand_${side}`)!;
        const handPos = boneWorldPosition(pose, `hand_${side}`);
        const handQ = boneWorldQuaternion(pose, `hand_${side}`);
        const handDir = localHandVec[side].clone().applyQuaternion(handQ).normalize();
        // The character's authored palm centre (7.5 cm along the hand bone) sits on the wheel rim.
        const palm = handPos.addScaledVector(handDir, 0.075);
        const grip = computePedestrianSteeringGrip(side, angle);
        const error = palm.distanceTo(new THREE.Vector3(...grip));
        maxError = Math.max(maxError, error);
        expect(handIndex).toBeGreaterThanOrEqual(0);
      }
    }
    expect(maxError).toBeLessThan(0.008);
    expect(spec.driver_fit.steering_grip.max_palm_to_rim_error_m).toBeLessThan(0.01);
    expect(spec.driver_fit.steering_grip.max_wrist_target_error_m).toBeLessThan(0.01);
  });

  it('hands off seamlessly EnterCar → SitCar → ExitCar and ends outside the driver door', () => {
    const sitStart = samplePose(pedDoc, 'SitCar', 0);
    const enterStart = samplePose(pedDoc, 'EnterCar', 0);
    const enterEnd = samplePose(pedDoc, 'EnterCar', PEDESTRIAN_ACTION_DURATIONS_S.EnterCar);
    const exitStart = samplePose(pedDoc, 'ExitCar', 0);
    const exitEnd = samplePose(pedDoc, 'ExitCar', PEDESTRIAN_ACTION_DURATIONS_S.ExitCar);
    expect(maxBonePositionDelta(enterEnd, sitStart, PEDESTRIAN_BONE_NAMES)).toBeLessThan(1e-4);
    expect(maxBonePositionDelta(exitStart, sitStart, PEDESTRIAN_BONE_NAMES)).toBeLessThan(1e-4);
    const enterRoot = boneWorldPosition(enterStart, 'root');
    const exitRoot = boneWorldPosition(exitEnd, 'root');
    expect(enterRoot.x).toBeLessThan(-1.15);
    expect(exitRoot.x).toBeLessThan(-1.15);
    expect(enterRoot.x).toBeCloseTo(PEDESTRIAN_DRIVER_FIT.outsideRootGltf[0], 3);
    expect(exitRoot.z).toBeCloseTo(PEDESTRIAN_DRIVER_FIT.outsideRootGltf[2], 3);
    // Mid-entry trajectory actually traverses the door opening toward the seat.
    const midEnter = samplePose(pedDoc, 'EnterCar', 1.0);
    const midRoot = boneWorldPosition(midEnter, 'root');
    expect(midRoot.x).toBeGreaterThan(-1.15);
    expect(midRoot.x).toBeLessThan(-0.75);
    expect(midRoot.y).toBeLessThan(-0.05);
    // Spec continuity metrics match the sampled animation contract.
    expect(spec.driver_fit.transitions.enter_end_to_sit_max_bone_delta_m).toBeLessThan(1e-4);
    expect(spec.driver_fit.transitions.exit_start_to_sit_max_bone_delta_m).toBeLessThan(1e-4);
    expect(spec.driver_fit.transitions.enter_start_root_gltf[0]).toBeCloseTo(enterRoot.x, 3);
    expect(spec.driver_fit.transitions.exit_end_root_gltf[0]).toBeCloseTo(exitRoot.x, 3);
  });

  it('authors a grounded Ragdoll collapse plus Blender/Jolt physics proxy metadata', () => {
    const duration = PEDESTRIAN_ACTION_DURATIONS_S.Ragdoll;
    const start = samplePose(pedDoc, 'Ragdoll', 0);
    const mid = samplePose(pedDoc, 'Ragdoll', duration * 0.4);
    const end = samplePose(pedDoc, 'Ragdoll', duration);
    const headStartY = boneWorldPosition(start, 'head').y;
    const headEndY = boneWorldPosition(end, 'head').y;
    expect(headStartY).toBeGreaterThan(1.5);
    expect(headEndY).toBeLessThan(0.4);
    const rootMid = boneWorldPosition(mid, 'root');
    const rootEnd = boneWorldPosition(end, 'root');
    expect(rootEnd.y).toBeLessThan(0.25);
    expect(rootEnd.y).toBeGreaterThan(0.1);
    // Backward collapse moves the feet root slightly back (-Z) relative to the impact stance.
    expect(rootEnd.z).toBeLessThan(rootMid.z + 0.05);
    const minBoneY = Math.min(...PEDESTRIAN_BONE_NAMES.map((b) => boneWorldPosition(end, b).y));
    expect(minBoneY).toBeGreaterThan(-0.05);
    expect(spec.driver_fit.ragdoll_end.bounds_min[1]).toBeGreaterThanOrEqual(-0.02);
    expect(spec.driver_fit.ragdoll_end.bounds_max[1]).toBeLessThan(0.6);

    expect(spec.ragdoll_physics.proxy_count).toBe(11);
    expect(spec.ragdoll_physics.total_mass_kg).toBeCloseTo(66.8, 1);
    const proxyBones = spec.ragdoll_physics.proxies.map((p) => p.bone);
    for (const bone of ['pelvis', 'spine_02', 'head', 'upperarm_L', 'forearm_L', 'upperarm_R', 'forearm_R', 'thigh_L', 'shin_L', 'thigh_R', 'shin_R']) {
      expect(proxyBones).toContain(bone);
    }
    for (const proxy of spec.ragdoll_physics.proxies) {
      expect(proxy.collider).toBe('capsule');
      expect(proxy.radius_m).toBeGreaterThan(0.04);
      expect(proxy.mass_kg).toBeGreaterThan(0);
      if (proxy.parent !== null) expect(proxyBones).toContain(proxy.parent);
    }
  });
});
