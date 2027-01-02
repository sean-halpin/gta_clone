#!/usr/bin/env python3
"""
Generate the GTA IV-style low-poly pedestrian hero asset for gta_clone.

Run headless with Blender 5.x:
    /Applications/Blender.app/Contents/MacOS/Blender --background --python scripts/generate_pedestrian.py
    # optional: --skip-previews  (skip Cycles preview renders, faster iteration)

Outputs:
    public/assets/characters/pedestrian_hero.glb   (rigged, skinned, 8 actions)
    output/pedestrian_spec.json                    (verified bounds, fit, actions, physics metadata)
    output/pedestrian_hero.blend                   (editable Blender source scene)
    output/previews/pedestrian/*.jpg               (studio / action / car-fit renders)

Coordinate contract:
    Blender source: -Y forward, +Z up, X = character left (+X on the left limb meshes).
    Exported glTF:  +Z forward, +Y up, X = character left; tyres/road ground at Y = 0.
    Car-local driver anchors use the same glTF space as public/assets/cars/sports_coupe_hero.glb
    (steering wheel pivot (-0.36, 0.905, 0.34), driver at -X side door/driver seat).
"""

import bpy
import bmesh
import json
import math
import os
import sys
from mathutils import Vector, Quaternion, Matrix, Euler

# ---------------------------------------------------------------------------
# Paths & configuration
# ---------------------------------------------------------------------------
SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
ROOT_DIR = os.path.dirname(SCRIPT_DIR)
CHAR_DIR = os.path.join(ROOT_DIR, "public", "assets", "characters")
OUTPUT_DIR = os.path.join(ROOT_DIR, "output")
PREVIEW_DIR = os.path.join(OUTPUT_DIR, "previews", "pedestrian")
GLB_PATH = os.path.join(CHAR_DIR, "pedestrian_hero.glb")
SPEC_PATH = os.path.join(OUTPUT_DIR, "pedestrian_spec.json")
BLEND_PATH = os.path.join(OUTPUT_DIR, "pedestrian_hero.blend")

FPS = 30
RENDER_PREVIEWS = "--skip-previews" not in sys.argv
SAVE_BLEND = "--no-blend" not in sys.argv

# ---------------------------------------------------------------------------
# Car / driver fitting constants (glTF car-local space, derived from generate_coupe.py)
# ---------------------------------------------------------------------------
CAR_STEER_PIVOT = Vector((-0.36, 0.905, 0.34))
CAR_STEER_PIVOT_QUAT = Quaternion((1.0, 0.0, 0.0), math.radians(-68.0))
CAR_STEER_RADIUS = 0.172
CAR_SEAT_CUSHION_TOP_Y = 0.445
CAR_FLOOR_TOP_Y = 0.28
CAR_ROOF_INTERIOR_MIN_Y = 1.36
CAR_DOOR_HANDLE = Vector((-0.88, 0.81, -0.46))
DRIVER_ROOT_GLTF = (-0.36, -0.39, -0.08)
OUTSIDE_ROOT_GLTF = (-1.28, 0.0, -0.40)
OUTSIDE_YAW_DEG = 0.0
STEER_MAX_DEG = 28.0
STEER_HAND_OUTWARD_CLEARANCE = 0.060
STEER_HAND_PALM_ALONG = 0.075
HAND_REST_WRIST_GLTF = {
    "L": Vector((0.285, 0.855, 0.0)),
    "R": Vector((-0.285, 0.855, 0.0)),
}

# ---------------------------------------------------------------------------
# Coordinate helpers
# ---------------------------------------------------------------------------
def g2b(v):
    """glTF (+Z forward, +Y up) -> Blender (-Y forward, +Z up)."""
    if isinstance(v, (tuple, list)):
        x, y, z = v
    else:
        x, y, z = v.x, v.y, v.z
    return Vector((x, -z, y))


def b2g(v):
    """Blender (-Y forward, +Z up) -> glTF (+Z forward, +Y up)."""
    return Vector((v.x, v.z, -v.y))


def b2g_tuple(v):
    p = b2g(v)
    return [round(p.x, 4), round(p.y, 4), round(p.z, 4)]


def clamp(x, lo, hi):
    return lo if x < lo else hi if x > hi else x


def smoothstep(a, b, x):
    if a == b:
        return 0.0 if x < a else 1.0
    t = clamp((x - a) / (b - a), 0.0, 1.0)
    return t * t * (3.0 - 2.0 * t)


def lerp(a, b, t):
    return a + (b - a) * t


def vlerp(a, b, t):
    return Vector(a) * (1.0 - t) + Vector(b) * t


def sample_keys(t, keys, ease=True):
    """Piecewise interpolation over [(time, value), ...]; values can be float/Vector/tuple."""
    if t <= keys[0][0]:
        return keys[0][1]
    if t >= keys[-1][0]:
        return keys[-1][1]
    for i in range(len(keys) - 1):
        t0, v0 = keys[i]
        t1, v1 = keys[i + 1]
        if t0 <= t <= t1:
            u = (t - t0) / max(t1 - t0, 1e-9)
            if ease:
                u = u * u * (3.0 - 2.0 * u)
            if isinstance(v0, (int, float)):
                return v0 + (v1 - v0) * u
            return vlerp(v0, v1, u)
    return keys[-1][1]


def srgb_to_linear(c):
    return c / 12.92 if c <= 0.04045 else ((c + 0.055) / 1.055) ** 2.4


def hex_lin(h):
    h = h.lstrip("#")
    return tuple(srgb_to_linear(int(h[i:i + 2], 16) / 255.0) for i in (0, 2, 4))


def local_euler(pitch=0.0, roll=0.0, yaw=0.0):
    """Quaternion in armature rest axes: yaw(Z) * roll(Y) * pitch(X), radians."""
    return (
        Quaternion((0.0, 0.0, 1.0), yaw)
        @ Quaternion((0.0, 1.0, 0.0), roll)
        @ Quaternion((1.0, 0.0, 0.0), pitch)
    )


# ---------------------------------------------------------------------------
# Production conventions / rig profile
# ---------------------------------------------------------------------------
# Humanoid naming follows the Unreal Engine 5 Mannequin / game-production convention:
# lowercase tokens, `_l`/`_r` side suffixes, `lowerarm`/`calf`/`ball` anatomy names, and
# three-joint fingers (`thumb_01_l`, `index_01_l`, ...). The rig is FK-only deformation bones.
RIG_PROFILE = "Humanoid_A_Pose_UE5_Compatible"
A_POSE_ARM_ADD_DEG = 30.0  # extra abduction on top of the modeled 9 deg -> ~39 deg A-pose
A_POSE_ARM_ADD_RAD = math.radians(A_POSE_ARM_ADD_DEG)
HEAD_DROP = 0.046  # slight neck shortening keeps the A-pose head below the coupe roof
DIGIT_NAMES = ("thumb", "index", "middle", "ring", "pinky")
ARM_SHOULDER_OLD = Vector((0.20, 0.0, 1.39))


def arm_rest_rot(side_suffix):
    """Rotation (about Y) used to move the vertical-authored arm into the A-pose rest pose."""
    s = 1.0 if side_suffix == "l" else -1.0
    return Quaternion((0.0, 1.0, 0.0), -s * A_POSE_ARM_ADD_RAD)


def arm_rest_point(side_suffix, point_old):
    s = 1.0 if side_suffix == "l" else -1.0
    shoulder = Vector((s * ARM_SHOULDER_OLD.x, ARM_SHOULDER_OLD.y, ARM_SHOULDER_OLD.z))
    return shoulder + arm_rest_rot(side_suffix) @ (Vector(point_old) - shoulder)


def arm_local_euler(side_suffix, pitch=0.0, roll=0.0, yaw=0.0):
    """Rotation about arm-local axes (A-pose compensated) for natural elbow/shoulder bends."""
    qa = arm_rest_rot(side_suffix)
    return qa @ local_euler(pitch, roll, yaw) @ qa.inverted()


def arm_local_point(side_suffix, point_rest):
    s = 1.0 if side_suffix == "l" else -1.0
    shoulder = Vector((s * ARM_SHOULDER_OLD.x, ARM_SHOULDER_OLD.y, ARM_SHOULDER_OLD.z))
    return shoulder + arm_rest_rot(side_suffix).inverted() @ (Vector(point_rest) - shoulder)


def digit_local_points(side_suffix):
    """Return {digit: [p0, p1, p2, p3]} in the vertical-authored arm space."""
    s = 1.0 if side_suffix == "l" else -1.0
    out = {}
    specs = {
        "index": (-0.0255, 0.040),
        "middle": (-0.0085, 0.045),
        "ring": (0.0085, 0.047),
        "pinky": (0.0250, 0.040),
    }
    for name, (y, fl) in specs.items():
        x = s * 0.292
        out[name] = [
            Vector((x, y, 0.779)),
            Vector((x, y - 0.003, 0.779 - fl * 0.40)),
            Vector((x, y - 0.009, 0.779 - fl * 0.72)),
            Vector((x, y - 0.020, 0.779 - fl * 1.00)),
        ]
    out["thumb"] = [
        Vector((s * 0.274, -0.036, 0.804)),
        Vector((s * 0.271, -0.046, 0.792)),
        Vector((s * 0.268, -0.055, 0.777)),
        Vector((s * 0.266, -0.064, 0.759)),
    ]
    return out


def digit_bone_names(side_suffix):
    return [
        f"{digit}_{seg:02d}_{side_suffix}"
        for digit in DIGIT_NAMES
        for seg in (1, 2, 3)
    ]


# ---------------------------------------------------------------------------
# Scene / materials / texture atlas
# ---------------------------------------------------------------------------
TEXTURE_DIR = os.path.join(OUTPUT_DIR, "textures")
ATLAS_PATH_BC = os.path.join(TEXTURE_DIR, "T_Ped_Atlas_BC.png")
ATLAS_PATH_ORM = os.path.join(TEXTURE_DIR, "T_Ped_Atlas_ORM.png")
ATLAS_GRID = 4
ATLAS_SIZE = 512
ATLAS_CELL = ATLAS_SIZE // ATLAS_GRID
MATERIAL_NAME = "M_Ped_Atlas"
MATERIAL_SLOT_COUNT = 1  # one atlas PBR material shared by every skinned part

# Material channel ids used internally by mesh builders; all are packed into ONE atlas material.
MAT_DEFS = [
    ("skin", "#b98263", 0.58, 0.0),
    ("hair", "#241b16", 0.82, 0.0),
    ("jacket", "#3f493a", 0.78, 0.0),
    ("trim", "#2b302b", 0.86, 0.0),
    ("hoodie", "#858580", 0.90, 0.0),
    ("denim", "#2e3e55", 0.86, 0.0),
    ("boots", "#33231a", 0.52, 0.0),
    ("accent", "#1a1a1b", 0.62, 0.0),
    ("eye_white", "#d7d2c7", 0.32, 0.0),
]


def clear_scene():
    bpy.ops.wm.read_factory_settings(use_empty=True)
    for block in (bpy.data.meshes, bpy.data.materials, bpy.data.armatures,
                  bpy.data.actions, bpy.data.cameras, bpy.data.lights,
                  bpy.data.images, bpy.data.collections):
        for item in list(block):
            if block is bpy.data.collections:
                continue
            if item.users == 0:
                block.remove(item)


def ensure_collection(name):
    coll = bpy.data.collections.get(name)
    if coll is None:
        coll = bpy.data.collections.new(name)
        bpy.context.scene.collection.children.link(coll)
    return coll


def move_to_collection(obj, coll):
    for c in list(obj.users_collection):
        c.objects.unlink(obj)
    coll.objects.link(obj)


def make_material(name, base_hex, roughness=0.75, metallic=0.0):
    mat = bpy.data.materials.new(name=name)
    mat.use_nodes = True
    nt = mat.node_tree
    nt.nodes.clear()
    out = nt.nodes.new("ShaderNodeOutputMaterial")
    bsdf = nt.nodes.new("ShaderNodeBsdfPrincipled")
    rgb = hex_lin(base_hex)
    bsdf.inputs["Base Color"].default_value = (*rgb, 1.0)
    bsdf.inputs["Roughness"].default_value = roughness
    bsdf.inputs["Metallic"].default_value = metallic
    nt.links.new(bsdf.outputs["BSDF"], out.inputs["Surface"])
    mat.diffuse_color = (*rgb, 1.0)
    return mat


def _srgb_hex_tuple(h):
    h = h.lstrip("#")
    return tuple(int(h[i:i + 2], 16) / 255.0 for i in (0, 2, 4))


def _hash01(x, y, seed):
    n = (x * 374761393 + y * 668265263 + seed * 2246822519) & 0xFFFFFFFF
    n = ((n ^ (n >> 13)) * 1274126177) & 0xFFFFFFFF
    n = (n ^ (n >> 16)) & 0xFFFFFFFF
    return n / 4294967295.0


def _cell_pattern(cell_idx, x, y):
    """Deterministic micro-texture inside each atlas swatch (returns color multiplier)."""
    n = _hash01(x, y, cell_idx + 11) - 0.5
    if cell_idx == 2:      # field jacket: fine diagonal weave
        weave = 0.5 + 0.5 * math.sin((x + y) * 0.55)
        return 1.0 + n * 0.045 + (weave - 0.5) * 0.018
    if cell_idx == 3:      # ribbed trim/cuffs
        rib = 0.5 + 0.5 * math.sin(x * 0.95)
        return 1.0 + n * 0.025 + (rib - 0.5) * 0.055
    if cell_idx == 4:      # heather hoodie speckle
        return 1.0 + n * 0.060
    if cell_idx == 5:      # denim twill
        twill = 0.5 + 0.5 * math.sin((x * 0.85 - y * 0.85))
        return 1.0 + n * 0.035 + (twill - 0.5) * 0.032
    if cell_idx == 6:      # leather grain
        return 1.0 + n * 0.045 + 0.020 * math.sin(x * 0.21) * math.sin(y * 0.17)
    if cell_idx == 1:      # hair strands
        strand = 0.5 + 0.5 * math.sin(x * 1.3)
        return 1.0 + n * 0.07 + (strand - 0.5) * 0.045
    if cell_idx == 0:      # skin
        return 1.0 + n * 0.025
    return 1.0 + n * 0.015


def _build_atlas_images():
    os.makedirs(TEXTURE_DIR, exist_ok=True)
    size = ATLAS_SIZE
    bc = [0.0] * (size * size * 4)
    orm = [0.0] * (size * size * 4)
    cells = [_srgb_hex_tuple(h) for (_n, h, _r, _m) in MAT_DEFS]
    roughs = [r for (_n, _h, r, _m) in MAT_DEFS]
    metals = [m for (_n, _h, _r, m) in MAT_DEFS]
    for py in range(size):
        row_cell = py // ATLAS_CELL
        ly = py % ATLAS_CELL
        for px in range(size):
            col_cell = px // ATLAS_CELL
            lx = px % ATLAS_CELL
            cell = row_cell * ATLAS_GRID + col_cell
            i = (py * size + px) * 4
            if cell < len(cells):
                base = cells[cell]
                mult = _cell_pattern(cell, lx, ly)
                bc[i] = clamp(base[0] * mult, 0.0, 1.0)
                bc[i + 1] = clamp(base[1] * mult, 0.0, 1.0)
                bc[i + 2] = clamp(base[2] * mult, 0.0, 1.0)
                bc[i + 3] = 1.0
                r = clamp(roughs[cell] + (_hash01(lx, ly, 71 + cell) - 0.5) * 0.06, 0.05, 1.0)
                orm[i] = 1.0  # R: ambient occlusion (neutral; no unique lightmap on low-poly NPC)
                orm[i + 1] = r  # G: roughness
                orm[i + 2] = metals[cell]  # B: metallic
                orm[i + 3] = 1.0
            else:
                # Unused palette cells: dark neutral, never sampled by UVs.
                bc[i] = bc[i + 1] = bc[i + 2] = 0.08
                bc[i + 3] = 1.0
                orm[i] = 1.0
                orm[i + 1] = orm[i + 2] = 0.0
                orm[i + 3] = 1.0

    def make_img(name, path, pixels, colorspace):
        img = bpy.data.images.get(name)
        if img is not None:
            bpy.data.images.remove(img)
        img = bpy.data.images.new(name, width=size, height=size, alpha=True, float_buffer=False)
        img.colorspace_settings.name = colorspace
        img.alpha_mode = "STRAIGHT"
        img.pixels.foreach_set(pixels)
        img.filepath_raw = path
        img.file_format = "PNG"
        img.save()
        img.pack()
        img.use_fake_user = True
        return img

    img_bc = make_img("T_Ped_Atlas_BC", ATLAS_PATH_BC, bc, "sRGB")
    img_orm = make_img("T_Ped_Atlas_ORM", ATLAS_PATH_ORM, orm, "Non-Color")
    return img_bc, img_orm


def create_materials():
    """Create the single PBR atlas material + textures (one material / one primitive per part)."""
    img_bc, img_orm = _build_atlas_images()
    mat = bpy.data.materials.new(MATERIAL_NAME)
    mat.use_nodes = True
    nt = mat.node_tree
    nt.nodes.clear()
    out = nt.nodes.new("ShaderNodeOutputMaterial")
    out.location = (520, 0)
    bsdf = nt.nodes.new("ShaderNodeBsdfPrincipled")
    bsdf.location = (200, 0)
    tex_bc = nt.nodes.new("ShaderNodeTexImage")
    tex_bc.name = "T_Ped_Atlas_BC"
    tex_bc.image = img_bc
    tex_bc.location = (-520, 180)
    tex_orm = nt.nodes.new("ShaderNodeTexImage")
    tex_orm.name = "T_Ped_Atlas_ORM"
    tex_orm.image = img_orm
    tex_orm.location = (-520, -180)
    sep = nt.nodes.new("ShaderNodeSeparateColor")
    sep.location = (-220, -180)
    nt.links.new(tex_bc.outputs["Color"], bsdf.inputs["Base Color"])
    nt.links.new(tex_orm.outputs["Color"], sep.inputs["Color"])
    nt.links.new(sep.outputs["Green"], bsdf.inputs["Roughness"])
    nt.links.new(sep.outputs["Blue"], bsdf.inputs["Metallic"])
    nt.links.new(bsdf.outputs["BSDF"], out.inputs["Surface"])
    mat.diffuse_color = (0.42, 0.42, 0.42, 1.0)
    mat.use_backface_culling = True
    mat["texture_set"] = "T_Ped_Atlas"
    mat["channel_packing"] = "ORM (R=AO, G=Roughness, B=Metallic)"
    # Builder material-channel lookup: names -> MAT_DEFS index (geometry faces store cell id).
    mats = {name: idx for idx, (name, *_rest) in enumerate(MAT_DEFS)}
    return mats, [mat]


# ---------------------------------------------------------------------------
# Skeleton (UE5 Mannequin-compatible naming, 3-joint fingers, A-pose rest)
# ---------------------------------------------------------------------------
# Bones use Blender rest coordinates: -Y forward, +Z up, +X = character LEFT.
def _make_bone_specs():
    specs = [
        ("root", None, (0.0, 0.0, 0.0), (0.0, 0.0, 0.12), False),
        ("pelvis", "root", (0.0, 0.0, 0.94), (0.0, 0.0, 1.03), False),
        ("spine_01", "pelvis", (0.0, 0.0, 1.03), (0.0, 0.0, 1.15), True),
        ("spine_02", "spine_01", (0.0, 0.0, 1.15), (0.0, 0.0, 1.27), True),
        ("spine_03", "spine_02", (0.0, 0.0, 1.27), (0.0, 0.0, 1.43), True),
        ("neck_01", "spine_03", (0.0, 0.0, 1.43), (0.0, 0.0, 1.52 - HEAD_DROP), True),
        ("head", "neck_01", (0.0, 0.0, 1.52 - HEAD_DROP), (0.0, 0.0, 1.76 - HEAD_DROP), True),
    ]
    for suffix, s in (("l", 1.0), ("r", -1.0)):
        specs.extend([
            (f"clavicle_{suffix}", "spine_03", (s * 0.025, 0.0, 1.385), (s * 0.20, 0.0, 1.39), False),
            (f"upperarm_{suffix}", f"clavicle_{suffix}",
             tuple(arm_rest_point(suffix, (s * 0.20, 0.0, 1.39))),
             tuple(arm_rest_point(suffix, (s * 0.255, 0.0, 1.105))), True),
            (f"lowerarm_{suffix}", f"upperarm_{suffix}",
             tuple(arm_rest_point(suffix, (s * 0.255, 0.0, 1.105))),
             tuple(arm_rest_point(suffix, (s * 0.285, 0.0, 0.855))), True),
            (f"hand_{suffix}", f"lowerarm_{suffix}",
             tuple(arm_rest_point(suffix, (s * 0.285, 0.0, 0.855))),
             tuple(arm_rest_point(suffix, (s * 0.295, -0.018, 0.735))), True),
        ])
        # Three-joint fingers (thumb/index/middle/ring/pinky) in the A-pose rest space.
        digit_pts = digit_local_points(suffix)
        for digit in DIGIT_NAMES:
            pts = [arm_rest_point(suffix, p) for p in digit_pts[digit]]
            for seg_i in range(3):
                name = f"{digit}_{seg_i + 1:02d}_{suffix}"
                parent = f"hand_{suffix}" if seg_i == 0 else f"{digit}_{seg_i:02d}_{suffix}"
                specs.append((name, parent, tuple(pts[seg_i]), tuple(pts[seg_i + 1]), True))
        specs.extend([
            (f"thigh_{suffix}", "pelvis", (s * 0.10, 0.0, 0.94), (s * 0.105, 0.0, 0.51), False),
            (f"calf_{suffix}", f"thigh_{suffix}", (s * 0.105, 0.0, 0.51), (s * 0.11, 0.0, 0.105), True),
            (f"foot_{suffix}", f"calf_{suffix}", (s * 0.11, 0.0, 0.105), (s * 0.11, -0.15, 0.035), True),
            (f"ball_{suffix}", f"foot_{suffix}", (s * 0.11, -0.15, 0.035), (s * 0.11, -0.255, 0.035), True),
        ])
    return specs


BONE_SPECS = _make_bone_specs()
BONE_NAMES = [b[0] for b in BONE_SPECS]
BONE_PARENT = {b[0]: b[1] for b in BONE_SPECS}
BONE_REST_HEAD = {b[0]: Vector(b[2]) for b in BONE_SPECS}
BONE_REST_TAIL = {b[0]: Vector(b[3]) for b in BONE_SPECS}
BONE_REST_VEC = {n: (BONE_REST_TAIL[n] - BONE_REST_HEAD[n]) for n in BONE_NAMES}
BONE_ORDER = [b[0] for b in BONE_SPECS]
FINGER_BONES = {suffix: digit_bone_names(suffix) for suffix in ("l", "r")}

# Physics asset (capsules on the standard humanoid bodies). Exported as bone `physics` extras
# and mirrored in output/pedestrian_spec.json + the hidden PHYS_Pedestrian_Ragdoll collection.
PHYSICS_BODY_SPECS = [
    # bone, radius_m, length_m, mass_kg, parent_bone, swing_limits_deg (min,max), twist_limits_deg
    ("pelvis", 0.135, 0.18, 12.0, None, None, None),
    ("spine_02", 0.155, 0.24, 18.0, "pelvis", (-25.0, 35.0), (-30.0, 30.0)),
    ("head", 0.105, 0.20, 5.0, "spine_02", (-45.0, 45.0), (-55.0, 55.0)),
    ("upperarm_l", 0.070, 0.24, 2.6, "spine_02", (-120.0, 90.0), (-60.0, 60.0)),
    ("lowerarm_l", 0.055, 0.21, 1.9, "upperarm_l", (0.0, 140.0), (-10.0, 10.0)),
    ("hand_l", 0.040, 0.10, 0.6, "lowerarm_l", (-60.0, 60.0), (-30.0, 30.0)),
    ("upperarm_r", 0.070, 0.24, 2.6, "spine_02", (-120.0, 90.0), (-60.0, 60.0)),
    ("lowerarm_r", 0.055, 0.21, 1.9, "upperarm_r", (0.0, 140.0), (-10.0, 10.0)),
    ("hand_r", 0.040, 0.10, 0.6, "lowerarm_r", (-60.0, 60.0), (-30.0, 30.0)),
    ("thigh_l", 0.090, 0.36, 8.5, "pelvis", (-105.0, 35.0), (-35.0, 35.0)),
    ("calf_l", 0.068, 0.34, 3.8, "thigh_l", (0.0, 145.0), (-6.0, 6.0)),
    ("foot_l", 0.060, 0.16, 1.2, "calf_l", (-35.0, 45.0), (-15.0, 15.0)),
    ("thigh_r", 0.090, 0.36, 8.5, "pelvis", (-105.0, 35.0), (-35.0, 35.0)),
    ("calf_r", 0.068, 0.34, 3.8, "thigh_r", (0.0, 145.0), (-6.0, 6.0)),
    ("foot_r", 0.060, 0.16, 1.2, "calf_r", (-35.0, 45.0), (-15.0, 15.0)),
]

# Gameplay / detach sockets exported as bone-parented empties (`SOCKET_*`).
SOCKET_SPECS = [
    # name, parent bone, world rest position (Blender), role
    ("SOCKET_Head", "head", (0.0, 0.006, 1.795 - HEAD_DROP), "hat/head attachment"),
    ("SOCKET_Neck", "neck_01", (0.0, 0.004, 1.50), "head detach socket"),
    ("SOCKET_Shoulder_L", "upperarm_l", tuple(arm_rest_point("l", (0.20, 0.0, 1.39))), "left arm detach socket"),
    ("SOCKET_Shoulder_R", "upperarm_r", tuple(arm_rest_point("r", (-0.20, 0.0, 1.39))), "right arm detach socket"),
    ("SOCKET_Hip_L", "thigh_l", (0.10, 0.0, 0.94), "left leg detach socket"),
    ("SOCKET_Hip_R", "thigh_r", (-0.10, 0.0, 0.94), "right leg detach socket"),
    ("SOCKET_Hand_L", "hand_l", tuple(arm_rest_point("l", (0.292, -0.010, 0.790))), "left palm/weapon attach"),
    ("SOCKET_Hand_R", "hand_r", tuple(arm_rest_point("r", (-0.292, -0.010, 0.790))), "right palm/weapon attach"),
    ("SOCKET_Foot_L", "foot_l", (0.11, -0.15, 0.035), "left foot attach"),
    ("SOCKET_Foot_R", "foot_r", (-0.11, -0.15, 0.035), "right foot attach"),
    ("SOCKET_Back", "spine_03", (0.0, 0.17, 1.33), "back/gear attach"),
]


def _bone_roll_vec(name):
    if name in ("root",) or name.startswith(("foot_", "ball_")):
        return Vector((0.0, 0.0, 1.0))
    return Vector((0.0, -1.0, 0.0))


def build_armature():
    char_coll = ensure_collection("CHARACTER")
    arm_data = bpy.data.armatures.new("SKEL_Pedestrian_Data")
    arm_obj = bpy.data.objects.new("SKEL_Pedestrian", arm_data)
    char_coll.objects.link(arm_obj)
    bpy.context.view_layer.objects.active = arm_obj
    arm_obj.select_set(True)
    bpy.ops.object.mode_set(mode="EDIT")
    ebones = {}
    for name, parent, head, tail, connect in BONE_SPECS:
        eb = arm_data.edit_bones.new(name)
        eb.head = head
        eb.tail = tail
        eb.roll = 0.0
        if parent:
            eb.parent = ebones[parent]
            eb.use_connect = connect
        eb.align_roll(_bone_roll_vec(name))
        ebones[name] = eb
    bpy.ops.object.mode_set(mode="OBJECT")
    arm_obj.show_in_front = True
    arm_obj.data.display_type = "OCTAHEDRAL"
    arm_obj["asset_type"] = "SkeletalMesh"
    arm_obj["asset_name"] = "SK_Pedestrian"
    arm_obj["skeleton_name"] = "SKEL_Pedestrian"
    arm_obj["physics_asset"] = "PHYS_Pedestrian"
    arm_obj["rig_profile"] = RIG_PROFILE
    arm_obj["rig_version"] = 2
    arm_obj["units"] = "meters"
    arm_obj["fps"] = FPS
    arm_obj["up_axis"] = "+Y"
    arm_obj["forward_axis"] = "+Z"
    arm_obj["rest_pose"] = "A-pose"
    arm_obj["lod_count"] = 3
    arm_obj["actions"] = "Idle,Walk,Run,EnterCar,SitCar,ExitCar,SteerCar,Ragdoll"
    # Per-bone physics metadata (exported as glTF joint extras by the Blender exporter).
    bpy.ops.object.mode_set(mode="POSE")
    for bone_name, radius, length, mass, parent_bone, swing, twist in PHYSICS_BODY_SPECS:
        pb = arm_obj.pose.bones.get(bone_name)
        if pb is None:
            continue
        pb["physics"] = {
            "collider": "capsule",
            "radius_m": radius,
            "length_m": length,
            "mass_kg": mass,
            "parent_bone": parent_bone,
            "constraint_type": "cone_limit" if parent_bone else "none",
            "swing_limit_deg": list(swing) if swing else None,
            "twist_limit_deg": list(twist) if twist else None,
            "collision_group": "ragdoll_body",
            "disable_collision_with_parent": True,
        }
    bpy.ops.object.mode_set(mode="OBJECT")
    return arm_obj


def build_sockets(arm_obj):
    """Create bone-parented SOCKET_* empties and put them in the Sockets collection."""
    sock_coll = ensure_collection("Sockets")
    sockets = []
    for name, bone_name, world_pos, role in SOCKET_SPECS:
        emp = bpy.data.objects.new(name, None)
        emp.empty_display_type = "PLAIN_AXES"
        emp.empty_display_size = 0.06
        sock_coll.objects.link(emp)
        emp.parent = arm_obj
        emp.parent_type = "BONE"
        emp.parent_bone = bone_name
        emp["socket"] = True
        emp["socket_bone"] = bone_name
        emp["socket_role"] = role
        bpy.context.view_layer.update()
        # Bone-parented empties are placed relative to the bone's TAIL; set world matrix cleanly.
        emp.matrix_world = Matrix.Translation(Vector(world_pos))
        bpy.context.view_layer.update()
        sockets.append(emp)
    arm_obj["sockets"] = ",".join(s[0] for s in SOCKET_SPECS)
    return sockets


# ---------------------------------------------------------------------------
# Mesh building helpers
# ---------------------------------------------------------------------------
def ring_xy(cx, cy, z, rx, ry, n=12, exp=2.2, phase=0.0):
    pts = []
    for i in range(n):
        a = 2.0 * math.pi * i / n + phase
        ca, sa = math.cos(a), math.sin(a)
        ex = 2.0 / exp
        x = math.copysign(abs(ca) ** ex, ca) * rx
        y = math.copysign(abs(sa) ** ex, sa) * ry
        pts.append(Vector((cx + x, cy + y, z)))
    return pts


def ring_xz(cx, cy, cz, rx, ry, n=10, exp=2.2, phase=0.0):
    pts = []
    for i in range(n):
        a = 2.0 * math.pi * i / n + phase
        ca, sa = math.cos(a), math.sin(a)
        ex = 2.0 / exp
        x = math.copysign(abs(ca) ** ex, ca) * rx
        y = math.copysign(abs(sa) ** ex, sa) * ry
        pts.append(Vector((cx + x, cy, cz + y)))
    return pts


def add_loft(bm, rings, mat_idx, cap_start=True, cap_end=True, cap_mat=None):
    """Connect rings of equal vertex count with quads and optional fan caps."""
    vrings = []
    for ring in rings:
        vrings.append([bm.verts.new(p) for p in ring])
    n = len(rings[0])
    for r0, r1 in zip(vrings[:-1], vrings[1:]):
        for i in range(n):
            j = (i + 1) % n
            try:
                f = bm.faces.new((r0[i], r0[j], r1[j], r1[i]))
                f.material_index = mat_idx
                f.smooth = True
            except ValueError:
                pass
    c_mat = mat_idx if cap_mat is None else cap_mat
    if cap_start:
        center = sum((p for p in rings[0]), Vector()) / n
        cv = bm.verts.new(center)
        for i in range(n):
            j = (i + 1) % n
            try:
                f = bm.faces.new((cv, vrings[0][j], vrings[0][i]))
                f.material_index = c_mat
                f.smooth = False
            except ValueError:
                pass
    if cap_end:
        center = sum((p for p in rings[-1]), Vector()) / n
        cv = bm.verts.new(center)
        for i in range(n):
            j = (i + 1) % n
            try:
                f = bm.faces.new((cv, vrings[-1][i], vrings[-1][j]))
                f.material_index = c_mat
                f.smooth = False
            except ValueError:
                pass
    return vrings


def add_ellipsoid(bm, center, radii, mat_idx, segs=10, rings=6):
    cx, cy, cz = center
    rx, ry, rz = radii
    lat_steps = rings
    ring_verts = []
    for j in range(1, lat_steps):
        lat = -math.pi * 0.5 + math.pi * j / lat_steps
        cl = math.cos(lat)
        sl = math.sin(lat)
        ring = []
        for i in range(segs):
            a = 2.0 * math.pi * i / segs
            ring.append(bm.verts.new((
                cx + math.cos(a) * rx * cl,
                cy + math.sin(a) * ry * cl,
                cz + sl * rz,
            )))
        ring_verts.append(ring)
    bottom = bm.verts.new((cx, cy, cz - rz))
    top = bm.verts.new((cx, cy, cz + rz))

    def add_face(vs):
        try:
            f = bm.faces.new(vs)
            f.material_index = mat_idx
            f.smooth = True
            return f
        except ValueError:
            return None

    for i in range(segs):
        j = (i + 1) % segs
        add_face((bottom, ring_verts[0][j], ring_verts[0][i]))
        add_face((top, ring_verts[-1][i], ring_verts[-1][j]))
    for r0, r1 in zip(ring_verts[:-1], ring_verts[1:]):
        for i in range(segs):
            j = (i + 1) % segs
            add_face((r0[i], r0[j], r1[j], r1[i]))


def add_box(bm, center, size, mat_idx, rot_euler=(0.0, 0.0, 0.0)):
    cx, cy, cz = center
    sx, sy, sz = size[0] * 0.5, size[1] * 0.5, size[2] * 0.5
    rot = Euler(rot_euler, "XYZ").to_matrix()
    corners = [
        (-sx, -sy, -sz), (sx, -sy, -sz), (sx, sy, -sz), (-sx, sy, -sz),
        (-sx, -sy, sz), (sx, -sy, sz), (sx, sy, sz), (-sx, sy, sz),
    ]
    vs = []
    for c in corners:
        p = rot @ Vector(c) + Vector((cx, cy, cz))
        vs.append(bm.verts.new(p))
    faces = [
        (0, 3, 2, 1), (4, 5, 6, 7), (0, 1, 5, 4),
        (1, 2, 6, 5), (2, 3, 7, 6), (3, 0, 4, 7),
    ]
    for f in faces:
        try:
            face = bm.faces.new([vs[i] for i in f])
            face.material_index = mat_idx
            face.smooth = False
        except ValueError:
            pass


def add_cylinder_between(bm, p0, p1, r0, r1, mat_idx, sides=10, cap_mat=None):
    p0 = Vector(p0)
    p1 = Vector(p1)
    axis = p1 - p0
    length = axis.length
    if length < 1e-6:
        return
    axis.normalize()
    ref = Vector((0, 0, 1)) if abs(axis.z) < 0.9 else Vector((1, 0, 0))
    u = axis.cross(ref).normalized()
    v = axis.cross(u).normalized()
    ring0, ring1 = [], []
    for i in range(sides):
        a = 2.0 * math.pi * i / sides
        off = u * math.cos(a) + v * math.sin(a)
        ring0.append(p0 + off * r0)
        ring1.append(p1 + off * r1)
    add_loft(bm, [ring0, ring1], mat_idx, cap_start=True, cap_end=True, cap_mat=cap_mat)


def add_segment_box(bm, p0, p1, sx, sy, mat_idx, tag_layer=None, tag=0):
    """Oriented box connecting p0->p1 (width along X = sx, other cross-axis = sy)."""
    p0 = Vector(p0)
    p1 = Vector(p1)
    axis = p1 - p0
    length = axis.length
    if length < 1e-6:
        return []
    ax = axis / length
    side_x = Vector((1.0, 0.0, 0.0))
    # orthogonalize X against the segment direction for fingers that lean slightly
    side_x = (side_x - ax * side_x.dot(ax))
    if side_x.length < 1e-6:
        side_x = ax.cross(Vector((0.0, 0.0, 1.0)))
    side_x.normalize()
    side_y = ax.cross(side_x).normalized()
    center = (p0 + p1) * 0.5
    hx = side_x * (sx * 0.5)
    hy = side_y * (sy * 0.5)
    ha = ax * (length * 0.5)
    corners = [
        center - hx - hy - ha, center + hx - hy - ha,
        center + hx + hy - ha, center - hx + hy - ha,
        center - hx - hy + ha, center + hx - hy + ha,
        center + hx + hy + ha, center - hx + hy + ha,
    ]
    vs = [bm.verts.new(c) for c in corners]
    faces = [
        (0, 1, 2, 3), (7, 6, 5, 4), (0, 4, 5, 1),
        (1, 5, 6, 2), (2, 6, 7, 3), (3, 7, 4, 0),
    ]
    for f in faces:
        try:
            face = bm.faces.new([vs[i] for i in f])
            face.material_index = mat_idx
            face.smooth = False
        except ValueError:
            pass
    if tag_layer is not None and tag:
        for v in vs:
            v[tag_layer] = tag
    return vs


def finish_part(bm, name, arm_obj, mats_ordered, weight_fn, detach_joint=None):
    bmesh.ops.recalc_face_normals(bm, faces=bm.faces[:])
    # Split sharp edges for crisp low-poly facets while keeping smooth tubes.
    sharp_edges = []
    for e in bm.edges:
        if len(e.link_faces) == 2 and e.calc_face_angle(0.0) > math.radians(55.0):
            sharp_edges.append(e)
    if sharp_edges:
        bmesh.ops.split_edges(bm, edges=sharp_edges)
    bm.verts.ensure_lookup_table()
    bm.verts.index_update()
    tag_layer = bm.verts.layers.int.get("wtag")
    rest_positions = [v.co.copy() for v in bm.verts]
    tags = [v[tag_layer] if tag_layer is not None else 0 for v in bm.verts]

    # UV map into the 4x4 PBR swatch atlas (one material / one primitive per part).
    uv_layer = bm.loops.layers.uv.verify()
    margin = 0.12
    inv_n = 1.0 / ATLAS_GRID
    for face in bm.faces:
        cell = face.material_index
        col = cell % ATLAS_GRID
        row = cell // ATLAS_GRID
        for loop in face.loops:
            co = loop.vert.co
            # Continuous object-space noise coordinates keep texture detail seamless on attached parts.
            nu = 0.5 + 0.5 * math.sin(co.x * 9.1 + co.z * 4.3 + co.y * 2.1)
            nv = 0.5 + 0.5 * math.sin(co.z * 10.7 - co.y * 5.9 + co.x * 1.7)
            u = (col + margin + (1.0 - 2.0 * margin) * nu) * inv_n
            v = (row + margin + (1.0 - 2.0 * margin) * nv) * inv_n
            loop[uv_layer].uv = (u, v)
        face.material_index = 0

    mesh = bpy.data.meshes.new(name + "_Mesh")
    bm.to_mesh(mesh)
    bm.free()
    for mat in mats_ordered:
        mesh.materials.append(mat)
    mesh.update()

    obj = bpy.data.objects.new(name, mesh)
    char_coll = ensure_collection("CHARACTER")
    char_coll.objects.link(obj)
    obj.parent = arm_obj
    obj["detachable"] = detach_joint is not None
    if detach_joint:
        obj["detach_joint"] = detach_joint
    obj["part"] = name
    obj["asset_type"] = "SkeletalMesh"

    # Vertex groups from deterministic rest-position weights (chain-restricted, normalized).
    groups = {}
    for vi, co in enumerate(rest_positions):
        weights = weight_fn(co, tags[vi])
        total = sum(w for _, w in weights if w > 0.0)
        if total <= 1e-9:
            weights = [("pelvis", 1.0)]
            total = 1.0
        for bone, w in weights:
            if w <= 1e-5:
                continue
            vg = groups.get(bone)
            if vg is None:
                vg = obj.vertex_groups.new(name=bone)
                groups[bone] = vg
            vg.add([vi], w / total, "REPLACE")

    mod = obj.modifiers.new(name="Armature", type="ARMATURE")
    mod.object = arm_obj
    mod.use_vertex_groups = True
    return obj


# ---------------------------------------------------------------------------
# Deterministic skin weights
# ---------------------------------------------------------------------------
def body_weights(co, _tag=0):
    x, y, z = co.x, co.y, co.z
    if z >= 1.445 and abs(x) < 0.10:
        t = smoothstep(1.445, 1.505, z)
        return [("spine_03", 1.0 - t), ("neck_01", t)]
    if z <= 0.93:
        return [("pelvis", 1.0)]
    if z >= 1.33:
        return [("spine_03", 1.0)]
    centers = [("spine_01", 1.04), ("spine_02", 1.16), ("spine_03", 1.31)]
    if z <= centers[0][1]:
        t = smoothstep(0.93, 1.04, z)
        return [("pelvis", 1.0 - t), ("spine_01", t)]
    for i in range(len(centers) - 1):
        z0 = centers[i][1]
        z1 = centers[i + 1][1]
        if z0 <= z <= z1:
            t = smoothstep(z0, z1, z)
            return [("spine_01" if i == 0 else centers[i][0], 1.0 - t),
                    (centers[i + 1][0], t)]
    return [("spine_03", 1.0)]


def head_weights(_co, _tag=0):
    return [("head", 1.0)]


def arm_weights_factory(side_suffix):
    upper = f"upperarm_{side_suffix}"
    fore = f"lowerarm_{side_suffix}"
    hand = f"hand_{side_suffix}"
    non_thumb = ("index", "middle", "ring", "pinky")

    def fn(co, tag=0):
        # Finger boxes carry explicit digit tags (10..21 = index..pinky, 30..32 = thumb).
        if tag >= 30:
            return [(f"thumb_{tag - 30 + 1:02d}_{side_suffix}", 1.0)]
        if tag >= 10:
            fi = (tag - 10) // 3
            seg = (tag - 10) % 3
            digit = non_thumb[min(fi, 3)]
            return [(f"{digit}_{seg + 1:02d}_{side_suffix}", 1.0)]
        # Sleeve / palm: classify in the vertical-authored local arm space.
        local = arm_local_point(side_suffix, co)
        z = local.z
        if z >= 1.16:
            return [(upper, 1.0)]
        if z >= 1.045:
            t = smoothstep(1.045, 1.16, z)
            return [(fore, 1.0 - t), (upper, t)]
        if z >= 0.895:
            return [(fore, 1.0)]
        if z >= 0.835:
            t = smoothstep(0.835, 0.895, z)
            return [(hand, 1.0 - t), (fore, t)]
        return [(hand, 1.0)]
    return fn


def leg_weights_factory(side_suffix):
    thigh = f"thigh_{side_suffix}"
    calf = f"calf_{side_suffix}"
    foot = f"foot_{side_suffix}"
    ball = f"ball_{side_suffix}"

    def fn(co, _tag=0):
        z = co.z
        if z >= 0.565:
            return [(thigh, 1.0)]
        if z >= 0.455:
            t = smoothstep(0.455, 0.565, z)
            return [(calf, 1.0 - t), (thigh, t)]
        if z >= 0.165:
            return [(calf, 1.0)]
        if z >= 0.115:
            t = smoothstep(0.115, 0.165, z)
            return [(foot, 1.0 - t), (calf, t)]
        y = co.y
        if y <= -0.155:
            return [(ball, 1.0)]
        if y <= -0.115:
            t = smoothstep(-0.155, -0.115, y)
            return [(foot, 1.0 - t), (ball, t)]
        return [(foot, 1.0)]
    return fn


# ---------------------------------------------------------------------------
# Mesh part builders
# ---------------------------------------------------------------------------
def build_body(arm_obj, mats, mats_ordered):
    mi = {name: i for i, (name, *_rest) in enumerate(MAT_DEFS)}
    bm = bmesh.new()

    def loft_z(rings, mat, n=14, exp=2.35, cap_start=True, cap_end=True, cap_mat=None):
        pts = [ring_xy(r[0], r[1], r[2], r[3], r[4], n=n, exp=exp) for r in rings]
        add_loft(bm, pts, mi[mat], cap_start, cap_end, mi[cap_mat] if cap_mat else None)

    # Jacket shell (rings: cx, cy, z, rx, ry)
    jacket_rings = [
        (0.0, 0.006, 0.855, 0.214, 0.148),
        (0.0, 0.006, 0.905, 0.222, 0.152),
        (0.0, 0.004, 0.975, 0.212, 0.147),
        (0.0, 0.000, 1.050, 0.190, 0.137),
        (0.0, 0.000, 1.130, 0.200, 0.142),
        (0.0, -0.002, 1.210, 0.218, 0.150),
        (0.0, -0.004, 1.290, 0.228, 0.155),
        (0.0, -0.002, 1.360, 0.235, 0.153),
        (0.0, 0.000, 1.405, 0.215, 0.143),
        (0.0, 0.005, 1.435, 0.150, 0.120),
        (0.0, 0.010, 1.460, 0.095, 0.095),
    ]
    loft_z(jacket_rings, "jacket", n=14, exp=2.35, cap_mat="trim")

    # Ribbed jacket hem + stand collar
    loft_z([
        (0.0, 0.006, 0.835, 0.220, 0.152),
        (0.0, 0.006, 0.865, 0.228, 0.157),
        (0.0, 0.006, 0.912, 0.228, 0.157),
        (0.0, 0.006, 0.925, 0.220, 0.151),
    ], "trim", n=14, exp=2.35, cap_mat="trim")
    loft_z([
        (0.0, 0.012, 1.422, 0.132, 0.123),
        (0.0, 0.014, 1.455, 0.131, 0.121),
        (0.0, 0.015, 1.482, 0.122, 0.113),
        (0.0, 0.015, 1.494, 0.108, 0.100),
    ], "trim", n=14, exp=2.15, cap_start=False, cap_end=False)

    # Hoodie collar roll, bunched hood at the back, and front henley panel
    loft_z([
        (0.0, 0.012, 1.435, 0.100, 0.102),
        (0.0, 0.012, 1.464, 0.108, 0.105),
        (0.0, 0.012, 1.490, 0.100, 0.096),
        (0.0, 0.012, 1.503, 0.084, 0.082),
    ], "hoodie", n=12, exp=2.05, cap_start=False, cap_end=False)
    add_ellipsoid(bm, (0.0, 0.096, 1.432), (0.122, 0.064, 0.068), mi["hoodie"], segs=12, rings=6)
    # Small hoodie neck insert tucked into the zipper V
    add_box(bm, (0.0, -0.140, 1.405), (0.058, 0.010, 0.050), mi["hoodie"], (math.radians(-8.0), 0.0, 0.0))

    # Front zipper tape follows the chest curve (no floating straight slab in profile)
    zipper_segments = [
        (0.905, 0.980, -0.146), (0.980, 1.060, -0.140), (1.060, 1.150, -0.143),
        (1.150, 1.250, -0.151), (1.250, 1.360, -0.158), (1.360, 1.408, -0.149),
        (1.408, 1.438, -0.131),
    ]
    for z0, z1, y in zipper_segments:
        add_box(bm, (0.0, y, (z0 + z1) * 0.5), (0.015, 0.006, (z1 - z0) + 0.004), mi["trim"])
    add_box(bm, (0.004, -0.161, 1.365), (0.013, 0.010, 0.030), mi["accent"])
    # Subtle hoodie drawstrings resting on the upper chest
    for s in (-1.0, 1.0):
        add_box(bm, (s * 0.032, -0.158, 1.352), (0.008, 0.007, 0.084), mi["hoodie"],
                (math.radians(-4.0), 0.0, math.radians(-s * 4.0)))
        add_box(bm, (s * 0.034, -0.159, 1.306), (0.011, 0.009, 0.014), mi["trim"])
    # Chest zip pockets
    for s in (-1.0, 1.0):
        add_box(bm, (s * 0.108, -0.145, 1.215), (0.080, 0.012, 0.012), mi["accent"],
                (0.0, 0.0, math.radians(-s * 7.0)))
    # Lower patch pockets with flaps
    for s in (-1.0, 1.0):
        add_box(bm, (s * 0.112, -0.137, 0.992), (0.108, 0.020, 0.052), mi["trim"],
                (0.0, 0.0, math.radians(-s * 8.0)))
        add_box(bm, (s * 0.113, -0.132, 0.948), (0.100, 0.018, 0.075), mi["jacket"],
                (0.0, 0.0, math.radians(-s * 8.0)))
    # Denim pelvis/seat under jacket hem
    loft_z([
        (0.0, 0.012, 0.815, 0.150, 0.112),
        (0.0, 0.014, 0.850, 0.178, 0.126),
        (0.0, 0.014, 0.890, 0.196, 0.136),
        (0.0, 0.012, 0.935, 0.196, 0.135),
        (0.0, 0.010, 0.965, 0.184, 0.128),
    ], "denim", n=12, exp=2.2, cap_mat="denim")

    # Detachable-limb stump sockets (hidden while limbs are attached)
    for s in (-1.0, 1.0):
        add_cylinder_between(bm, (s * 0.214, 0.0, 1.380), (s * 0.238, 0.0, 1.380),
                             0.056, 0.054, mi["accent"], sides=12)
        add_cylinder_between(bm, (s * 0.100, 0.004, 0.842), (s * 0.100, 0.004, 0.812),
                             0.080, 0.078, mi["accent"], sides=12)

    # Lower neck + dark detached-head stump cap
    add_cylinder_between(bm, (0.0, 0.006, 1.415), (0.0, 0.006, 1.505),
                         0.058, 0.054, mi["skin"], sides=10, cap_mat=mi["skin"])
    add_cylinder_between(bm, (0.0, 0.006, 1.500), (0.0, 0.006, 1.510),
                         0.052, 0.051, mi["accent"], sides=10)

    return finish_part(bm, "SK_Ped_Body_LOD0", arm_obj, mats_ordered, body_weights)


def build_head(arm_obj, mats, mats_ordered):
    mi = {name: i for i, (name, *_rest) in enumerate(MAT_DEFS)}
    bm = bmesh.new()

    # Upper neck (visible when head is attached; hidden cap on body when removed)
    add_cylinder_between(bm, (0.0, 0.004, 1.485), (0.0, 0.002, 1.575),
                         0.056, 0.058, mi["skin"], sides=10, cap_mat=mi["skin"])

    # Skull rings (cx, cy, z, rx, ry) — centered on X = 0
    skull = [
        (0.0, -0.010, 1.535, 0.052, 0.058),
        (0.0, -0.012, 1.558, 0.072, 0.085),
        (0.0, -0.008, 1.600, 0.085, 0.099),
        (0.0, -0.002, 1.645, 0.092, 0.106),
        (0.0, 0.002, 1.690, 0.095, 0.108),
        (0.0, 0.004, 1.735, 0.087, 0.101),
        (0.0, 0.006, 1.768, 0.066, 0.079),
        (0.0, 0.006, 1.783, 0.030, 0.037),
    ]
    rings = [ring_xy(r[0], r[1], r[2], r[3], r[4], n=14, exp=2.15) for r in skull]
    add_loft(bm, rings, mi["skin"], cap_start=True, cap_end=True, cap_mat=mi["skin"])

    # Nose bridge, tip, ears
    add_ellipsoid(bm, (0.0, -0.109, 1.644), (0.017, 0.019, 0.032), mi["skin"], segs=8, rings=5)
    add_ellipsoid(bm, (0.0, -0.108, 1.616), (0.021, 0.016, 0.012), mi["skin"], segs=8, rings=4)
    for s in (-1.0, 1.0):
        add_ellipsoid(bm, (s * 0.093, 0.003, 1.642), (0.009, 0.018, 0.027), mi["skin"], segs=8, rings=5)

    # Eyes / brows / mouth — seated flush on the skull front surface
    for s in (-1.0, 1.0):
        add_ellipsoid(bm, (s * 0.036, -0.1015, 1.674), (0.0125, 0.0065, 0.0075), mi["eye_white"], segs=8, rings=4)
        add_ellipsoid(bm, (s * 0.036, -0.107, 1.674), (0.0052, 0.0032, 0.0052), mi["hair"], segs=8, rings=4)
        add_ellipsoid(bm, (s * 0.036, -0.1015, 1.6935), (0.018, 0.0045, 0.0042), mi["hair"], segs=8, rings=4)
    add_box(bm, (0.0, -0.102, 1.585), (0.038, 0.007, 0.006), mi["accent"])
    add_ellipsoid(bm, (0.0, -0.087, 1.551), (0.028, 0.012, 0.014), mi["skin"], segs=8, rings=4)

    # Short dark hair cap + back/side hair + sideburns — encloses the skull with no poke-through
    hair_cap = [
        (0.0, 0.006, 1.708, 0.103, 0.119),
        (0.0, 0.006, 1.746, 0.099, 0.115),
        (0.0, 0.008, 1.776, 0.082, 0.097),
        (0.0, 0.010, 1.798, 0.046, 0.055),
    ]
    add_loft(bm, [ring_xy(r[0], r[1], r[2], r[3], r[4], n=14, exp=2.1) for r in hair_cap],
             mi["hair"], cap_start=True, cap_end=True, cap_mat=mi["hair"])
    add_ellipsoid(bm, (0.0, 0.058, 1.664), (0.098, 0.054, 0.082), mi["hair"], segs=12, rings=6)
    # Short fringe wedge softens the hairline
    add_ellipsoid(bm, (0.0, -0.086, 1.719), (0.062, 0.030, 0.018), mi["hair"], segs=10, rings=4)
    for s in (-1.0, 1.0):
        add_box(bm, (s * 0.088, -0.030, 1.660), (0.010, 0.022, 0.055), mi["hair"],
                (0.0, math.radians(s * 4.0), 0.0))

    for v in bm.verts:
        v.co.z -= HEAD_DROP
    return finish_part(bm, "SK_Ped_Head_LOD0", arm_obj, mats_ordered, head_weights, detach_joint="neck_01")


def build_arm(side, arm_obj, mats, mats_ordered):
    suffix = side.lower()
    s = 1.0 if side == "L" else -1.0
    mi = {name: i for i, (name, *_rest) in enumerate(MAT_DEFS)}
    bm = bmesh.new()
    tag_layer = bm.verts.layers.int.new("wtag")

    # Sleeve rings (cx, cy, z, rx, ry) authored in vertical arm space, then A-posed below.
    sleeve = [
        (0.199, 0.0, 1.442, 0.030, 0.034),
        (0.202, 0.0, 1.428, 0.064, 0.070),
        (0.208, 0.0, 1.398, 0.086, 0.089),
        (0.218, 0.0, 1.340, 0.087, 0.090),
        (0.227, 0.0, 1.270, 0.082, 0.085),
        (0.238, 0.0, 1.190, 0.078, 0.080),
        (0.248, 0.0, 1.130, 0.074, 0.077),
        (0.255, 0.0, 1.095, 0.073, 0.076),
        (0.262, 0.0, 1.040, 0.071, 0.073),
        (0.271, 0.0, 0.975, 0.067, 0.069),
        (0.279, 0.0, 0.915, 0.061, 0.063),
        (0.284, 0.0, 0.878, 0.056, 0.059),
    ]
    rings = [ring_xy(s * r[0], r[1], r[2], r[3], r[4], n=12, exp=2.05) for r in sleeve]
    add_loft(bm, rings, mi["jacket"], cap_start=True, cap_end=True, cap_mat=mi["jacket"])

    # Ribbed cuff band
    cuff = [
        (0.283, 0.0, 0.888, 0.060, 0.062),
        (0.285, 0.0, 0.862, 0.062, 0.064),
        (0.287, 0.0, 0.836, 0.057, 0.059),
        (0.288, 0.0, 0.826, 0.050, 0.052),
    ]
    add_loft(bm, [ring_xy(s * r[0], r[1], r[2], r[3], r[4], n=12, exp=2.05) for r in cuff],
             mi["trim"], cap_start=False, cap_end=True, cap_mat=mi["trim"])

    # Elbow patch on back (+Y) of sleeve, upper-sleeve utility pocket on outer side
    add_box(bm, (s * 0.255, 0.071, 1.105), (0.086, 0.016, 0.105), mi["trim"],
            (math.radians(8.0), 0.0, 0.0))
    add_box(bm, (s * 0.299, 0.008, 1.255), (0.011, 0.074, 0.090), mi["trim"],
            (0.0, 0.0, math.radians(-s * 4.0)))

    # Hand palm (tag 0 -> hand bone via wrist/height blend)
    palm = [
        (s * 0.286, 0.000, 0.852, 0.033, 0.036),
        (s * 0.288, -0.005, 0.822, 0.039, 0.031),
        (s * 0.290, -0.010, 0.793, 0.043, 0.029),
        (s * 0.291, -0.014, 0.777, 0.040, 0.026),
    ]
    add_loft(bm, [ring_xy(r[0], r[1], r[2], r[3], r[4], n=10, exp=2.35) for r in palm],
             mi["skin"], cap_start=True, cap_end=True, cap_mat=mi["skin"])

    # Three-joint articulated fingers: 4 fingers x 3 boxes + thumb x 3 boxes, each tagged to
    # its matching production finger bone (`index_01_l`, ...). Overlap boxes slightly at joints.
    digit_pts = digit_local_points(suffix)
    non_thumb = ("index", "middle", "ring", "pinky")
    widths = [(0.020, 0.016), (0.019, 0.015), (0.017, 0.014)]

    def add_digit_box(p0, p1, sx, sy, tag):
        d = p1 - p0
        add_segment_box(bm, p0 - d * 0.06, p1 + d * 0.06, sx, sy, mi["skin"], tag_layer, tag)

    for fi, digit in enumerate(non_thumb):
        pts = digit_pts[digit]
        for seg in range(3):
            tag = 10 + fi * 3 + seg
            sx, sy = widths[seg]
            add_digit_box(pts[seg], pts[seg + 1], sx, sy, tag)
    thumb_pts = digit_pts["thumb"]
    thumb_widths = [(0.021, 0.021), (0.019, 0.019), (0.017, 0.017)]
    for seg in range(3):
        sx, sy = thumb_widths[seg]
        add_digit_box(thumb_pts[seg], thumb_pts[seg + 1], sx, sy, 30 + seg)

    # Move the whole limb from vertical-authored space into the A-pose rest pose.
    for v in bm.verts:
        v.co = arm_rest_point(suffix, v.co)

    return finish_part(bm, f"SK_Ped_Arm_{side}_LOD0", arm_obj, mats_ordered, arm_weights_factory(suffix),
                       detach_joint=f"shoulder_{suffix}")


def build_leg(side, arm_obj, mats, mats_ordered):
    suffix = side.lower()
    s = 1.0 if side == "L" else -1.0
    mi = {name: i for i, (name, *_rest) in enumerate(MAT_DEFS)}
    bm = bmesh.new()

    # Jeans leg (cx, cy, z, rx, ry)
    jeans = [
        (0.099, 0.002, 0.952, 0.105, 0.117),
        (0.100, 0.002, 0.900, 0.105, 0.118),
        (0.101, 0.002, 0.820, 0.100, 0.112),
        (0.102, 0.001, 0.720, 0.092, 0.102),
        (0.103, 0.000, 0.620, 0.083, 0.093),
        (0.104, -0.002, 0.540, 0.076, 0.086),
        (0.105, -0.004, 0.510, 0.073, 0.082),
        (0.105, 0.002, 0.460, 0.070, 0.080),
        (0.106, 0.006, 0.390, 0.067, 0.078),
        (0.107, 0.004, 0.300, 0.060, 0.069),
        (0.108, 0.002, 0.235, 0.055, 0.062),
        (0.108, 0.002, 0.205, 0.053, 0.060),
    ]
    add_loft(bm, [ring_xy(s * r[0], r[1], r[2], r[3], r[4], n=12, exp=2.15) for r in jeans],
             mi["denim"], cap_start=True, cap_end=True, cap_mat=mi["denim"])
    # Rolled denim cuff
    cuff = [
        (0.108, 0.002, 0.242, 0.057, 0.064),
        (0.108, 0.002, 0.212, 0.059, 0.066),
        (0.108, 0.002, 0.198, 0.053, 0.060),
    ]
    add_loft(bm, [ring_xy(s * r[0], r[1], r[2], r[3], r[4], n=12, exp=2.15) for r in cuff],
             mi["trim"], cap_start=False, cap_end=True, cap_mat=mi["trim"])

    # Cargo pocket on outer thigh
    add_box(bm, (s * 0.184, 0.004, 0.705), (0.020, 0.102, 0.130), mi["denim"],
            (0.0, math.radians(-s * 3.0), 0.0))
    add_box(bm, (s * 0.190, 0.004, 0.770), (0.020, 0.110, 0.038), mi["trim"],
            (0.0, math.radians(-s * 3.0), 0.0))
    # Knee seam
    add_box(bm, (s * 0.105, -0.082, 0.512), (0.094, 0.010, 0.018), mi["trim"],
            (math.radians(-4.0), 0.0, 0.0))

    # Boot shaft (tucked under jean hem)
    add_cylinder_between(bm, (s * 0.109, 0.002, 0.115), (s * 0.108, 0.002, 0.268),
                         0.058, 0.054, mi["boots"], sides=12, cap_mat=mi["boots"])

    # Boot foot loft in X-Z rings along Y (heel +Y -> toe -Y)
    foot_profile = [
        (0.072, 0.042, 0.024, 0.094),
        (0.030, 0.051, 0.024, 0.118),
        (-0.020, 0.055, 0.024, 0.122),
        (-0.080, 0.056, 0.024, 0.108),
        (-0.140, 0.054, 0.024, 0.088),
        (-0.190, 0.048, 0.024, 0.070),
        (-0.226, 0.034, 0.026, 0.052),
    ]
    foot_rings = []
    for y, rx, z0, z1 in foot_profile:
        cz = (z0 + z1) * 0.5
        rz = (z1 - z0) * 0.5
        foot_rings.append(ring_xz(s * 0.110, y, cz, rx, rz, n=10, exp=2.55))
    add_loft(bm, foot_rings, mi["boots"], cap_start=True, cap_end=True, cap_mat=mi["boots"])

    # Heavy rubber sole + heel block shaped to match the boot footprint
    sole_profile = [
        (0.076, 0.047), (0.024, 0.057), (-0.040, 0.061),
        (-0.110, 0.060), (-0.180, 0.053), (-0.228, 0.038),
    ]
    sole_rings = []
    for y, rx in sole_profile:
        sole_rings.append(ring_xz(s * 0.110, y, 0.014, rx, 0.014, n=10, exp=3.0))
    add_loft(bm, sole_rings, mi["accent"], cap_start=True, cap_end=True, cap_mat=mi["accent"])
    # Toe cap and laces
    add_ellipsoid(bm, (s * 0.110, -0.198, 0.058), (0.047, 0.037, 0.031), mi["boots"], segs=8, rings=4)
    for i, (y, z) in enumerate([(-0.035, 0.116), (-0.078, 0.110), (-0.120, 0.098), (-0.160, 0.085)]):
        add_box(bm, (s * 0.110, y, z), (0.072, 0.012, 0.011), mi["accent"],
                (math.radians(-15.0 + i * 3.0), 0.0, 0.0))

    return finish_part(bm, f"SK_Ped_Leg_{side}_LOD0", arm_obj, mats_ordered, leg_weights_factory(suffix),
                       detach_joint=f"hip_{suffix}")


# ---------------------------------------------------------------------------
# IK / pose solver
# ---------------------------------------------------------------------------
def solve_two_bone(S, T, L1, L2, pole_dir):
    dvec = T - S
    raw_d = dvec.length
    mind = abs(L1 - L2) + 1e-4
    maxd = L1 + L2 - 1e-5
    clamped = raw_d > L1 + L2 + 0.0015 or raw_d < mind - 0.0015
    d = clamp(raw_d, mind, maxd)
    if raw_d < 1e-8:
        dirv = Vector((0.0, 0.0, 1.0))
    else:
        dirv = dvec / raw_d
    a = (L1 * L1 - L2 * L2 + d * d) / (2.0 * d)
    h = math.sqrt(max(L1 * L1 - a * a, 0.0))
    perp = Vector(pole_dir) - dirv * Vector(pole_dir).dot(dirv)
    if perp.length < 1e-6:
        ref = Vector((1.0, 0.0, 0.0)) if abs(dirv.x) < 0.8 else Vector((0.0, 1.0, 0.0))
        perp = dirv.cross(ref)
    perp.normalize()
    E = S + dirv * a + perp * h
    T_actual = S + dirv * d
    return E, T_actual, clamped


def frame_quat(axis, palm):
    """Orthonormal basis quaternion mapping local frame x=axis, y~palm."""
    x = Vector(axis).normalized()
    y = Vector(palm) - x * Vector(palm).dot(x)
    if y.length < 1e-6:
        ref = Vector((0.0, 0.0, 1.0)) if abs(x.z) < 0.8 else Vector((1.0, 0.0, 0.0))
        y = ref - x * ref.dot(x)
    y.normalize()
    z = x.cross(y).normalized()
    mat = Matrix((x, y, z)).transposed()
    return mat.to_quaternion()


REST_HAND_AXIS_BL = {}
REST_HAND_PALM_BL = {}
for _side, _s in (("L", 1.0), ("R", -1.0)):
    _sfx = _side.lower()
    REST_HAND_AXIS_BL[_side] = (
        BONE_REST_TAIL[f"hand_{_sfx}"] - BONE_REST_HEAD[f"hand_{_sfx}"]
    ).normalized()
    # Palms face medially in vertical space, then rotate with the A-posed arm.
    REST_HAND_PALM_BL[_side] = (arm_rest_rot(_sfx) @ Vector((-_s, 0.0, 0.0))).normalized()

ARM_L1 = {s: BONE_REST_VEC[f"upperarm_{s.lower()}"].length for s in ("L", "R")}
ARM_L2 = {s: BONE_REST_VEC[f"lowerarm_{s.lower()}"].length for s in ("L", "R")}
LEG_L1 = {s: BONE_REST_VEC[f"thigh_{s.lower()}"].length for s in ("L", "R")}
LEG_L2 = {s: BONE_REST_VEC[f"calf_{s.lower()}"].length for s in ("L", "R")}
REST_ROT = {}


def finger_curl_pose(rot, side, prox, mid, tip, thumb=None, splay=0.0):
    """Set a natural curl on all 3-joint fingers (radians) for one hand."""
    sfx = side.lower()
    s = 1.0 if side == "L" else -1.0
    for i, digit in enumerate(("index", "middle", "ring", "pinky")):
        extra = (i - 1.5) * 0.06 * splay
        rot[f"{digit}_01_{sfx}"] = arm_local_euler(sfx, 0.0, s * prox, extra)
        rot[f"{digit}_02_{sfx}"] = arm_local_euler(sfx, 0.0, s * mid, 0.0)
        rot[f"{digit}_03_{sfx}"] = arm_local_euler(sfx, 0.0, s * tip, 0.0)
    tp, tm, tt = thumb if thumb is not None else (prox * 0.55, mid * 0.65, tip * 0.55)
    rot[f"thumb_01_{sfx}"] = arm_local_euler(sfx, 0.0, s * tp, -s * 0.22)
    rot[f"thumb_02_{sfx}"] = arm_local_euler(sfx, 0.0, s * tm, 0.0)
    rot[f"thumb_03_{sfx}"] = arm_local_euler(sfx, 0.0, s * tt, 0.0)


def compute_bone_basis(arm_obj, pose):
    """Return (basis_quats, root_loc_basis, debug_info) for a pose dict."""
    root_loc_bl = g2b(pose.get("root_loc_gltf", (0.0, 0.0, 0.0)))
    root_euler = pose.get("root_euler", (0.0, 0.0, 0.0))  # pitch X, roll Y, yaw Z (Blender axes)
    Q_root = local_euler(root_euler[0], root_euler[1], root_euler[2])
    local_rot = pose.get("rot", {})
    arms = pose.get("arms", {})
    legs = pose.get("legs", {})
    ik_clamped = []

    Qd = {}
    heads = {}
    Qd["root"] = Q_root
    heads["root"] = root_loc_bl

    arm_skip = set()
    for side in ("L", "R"):
        if side in arms:
            sfx = side.lower()
            arm_skip.update((f"upperarm_{sfx}", f"lowerarm_{sfx}", f"hand_{sfx}"))
    leg_skip = set()
    for side in ("L", "R"):
        if side in legs:
            sfx = side.lower()
            leg_skip.update((f"thigh_{sfx}", f"calf_{sfx}", f"foot_{sfx}", f"ball_{sfx}"))
    skip = arm_skip | leg_skip

    # Forward kinematics for non-IK bones (fingers under FK hands are covered here).
    for name in BONE_ORDER:
        if name == "root" or name in skip:
            continue
        parent = BONE_PARENT[name]
        if parent not in Qd:
            continue
        q_local = local_rot.get(name, Quaternion())
        Qd[name] = Qd[parent] @ q_local
        heads[name] = heads[parent] + Qd[parent] @ (BONE_REST_HEAD[name] - BONE_REST_HEAD[parent])

    # Arm IK
    for side in ("L", "R"):
        if side not in arms:
            continue
        spec = arms[side]
        sfx = side.lower()
        upper, fore, hand = f"upperarm_{sfx}", f"lowerarm_{sfx}", f"hand_{sfx}"
        clav = f"clavicle_{sfx}"
        S = heads[clav] + Qd[clav] @ (BONE_REST_HEAD[upper] - BONE_REST_HEAD[clav])
        T = g2b(spec["wrist"])
        E, T_actual, was_clamped = solve_two_bone(S, T, ARM_L1[side], ARM_L2[side], g2b(spec["pole"]))
        if was_clamped:
            ik_clamped.append(("arm", side))
        d_up = (E - S).normalized()
        d_fore = (T_actual - E).normalized()
        Qd[upper] = BONE_REST_VEC[upper].normalized().rotation_difference(d_up)
        heads[upper] = S
        Qd[fore] = BONE_REST_VEC[fore].normalized().rotation_difference(d_fore)
        heads[fore] = E
        heads[hand] = T_actual
        axis_g = spec.get("axis", (0.0, -1.0, 0.18))
        palm_g = spec.get("palm", (-1.0 if side == "L" else 1.0, 0.0, 0.0))
        Qd[hand] = frame_quat(g2b(axis_g), g2b(palm_g)) @ frame_quat(
            REST_HAND_AXIS_BL[side], REST_HAND_PALM_BL[side]).inverted()

    # Leg IK
    for side in ("L", "R"):
        if side not in legs:
            continue
        spec = legs[side]
        sfx = side.lower()
        thigh, calf, foot, ball = f"thigh_{sfx}", f"calf_{sfx}", f"foot_{sfx}", f"ball_{sfx}"
        pel = "pelvis"
        S = heads[pel] + Qd[pel] @ (BONE_REST_HEAD[thigh] - BONE_REST_HEAD[pel])
        T = g2b(spec["ankle"])
        E, T_actual, was_clamped = solve_two_bone(S, T, LEG_L1[side], LEG_L2[side], g2b(spec["pole"]))
        if was_clamped:
            ik_clamped.append(("leg", side))
        d_thigh = (E - S).normalized()
        d_calf = (T_actual - E).normalized()
        Qd[thigh] = BONE_REST_VEC[thigh].normalized().rotation_difference(d_thigh)
        heads[thigh] = S
        Qd[calf] = BONE_REST_VEC[calf].normalized().rotation_difference(d_calf)
        heads[calf] = E
        heads[foot] = T_actual
        pitch = spec.get("pitch", 0.0)
        yaw = spec.get("yaw", 0.0)
        Qd[foot] = Quaternion((0.0, 0.0, 1.0), yaw) @ Quaternion((1.0, 0.0, 0.0), pitch)
        ball_pitch = spec.get("toe", 0.0)
        Qd[ball] = Qd[foot] @ Quaternion((1.0, 0.0, 0.0), ball_pitch)
        heads[ball] = T_actual + Qd[foot] @ (BONE_REST_HEAD[ball] - BONE_REST_HEAD[foot])

    # Resolve finger chains whose hand was driven by IK (and any other deferred children).
    for name in BONE_ORDER:
        if name in Qd or name in skip:
            continue
        parent = BONE_PARENT[name]
        if parent not in Qd:
            continue
        q_local = local_rot.get(name, Quaternion())
        Qd[name] = Qd[parent] @ q_local
        heads[name] = heads[parent] + Qd[parent] @ (BONE_REST_HEAD[name] - BONE_REST_HEAD[parent])

    # Convert global delta quaternions to pose-bone local basis rotations
    basis = {}
    for name in BONE_ORDER:
        parent = BONE_PARENT[name]
        q_parent = Qd[parent] if parent is not None else Quaternion()
        q_delta = Qd[name]
        q_local = q_parent.inverted() @ q_delta
        rest_q = arm_obj.data.bones[name].matrix_local.to_quaternion()
        basis[name] = rest_q.inverted() @ q_local @ rest_q
    root_rest_q = arm_obj.data.bones["root"].matrix_local.to_quaternion()
    root_loc_basis = root_rest_q.inverted() @ root_loc_bl
    return basis, root_loc_basis, ik_clamped


def apply_pose_to_armature(arm_obj, pose, frame, prev_basis):
    basis, root_loc_basis, ik_clamped = compute_bone_basis(arm_obj, pose)
    for name in BONE_ORDER:
        pb = arm_obj.pose.bones[name]
        pb.rotation_mode = "QUATERNION"
        q = basis[name].copy()
        prev = prev_basis.get(name)
        if prev is not None and q.dot(prev) < 0.0:
            q.negate()
        prev_basis[name] = q.copy()
        pb.rotation_quaternion = q
        pb.keyframe_insert(data_path="rotation_quaternion", frame=frame)
        if name == "root":
            pb.location = root_loc_basis
            pb.keyframe_insert(data_path="location", frame=frame)
        else:
            pb.location = (0.0, 0.0, 0.0)
    return ik_clamped


# ---------------------------------------------------------------------------
# Pose generators
# ---------------------------------------------------------------------------
TOE_HEEL_CONTACTS = ((-0.225, -0.105), (0.075, -0.105), (-0.110, -0.105))


def ankle_ground_height(pitch):
    """Minimum ankle height above a flat floor so the boot sole does not sink."""
    sp, cp = math.sin(pitch), math.cos(pitch)
    max_drop = 0.0
    for y, z in TOE_HEEL_CONTACTS:
        z_rot = y * sp + z * cp
        if -z_rot > max_drop:
            max_drop = -z_rot
    return max_drop


def relaxed_arm_spec(side, yaw_rad=0.0, root_gltf=(0.0, 0.0, 0.0), torso_pitch=0.0):
    """Relaxed arms-down IK spec relative to the current root transform."""
    s = 1.0 if side == "L" else -1.0
    root = Vector(root_gltf)
    # Follow the upper torso shift when leaning forward/back so the arms stay naturally attached.
    reach = 0.46
    local_wrist = Vector((
        s * 0.285,
        0.885 - (1.0 - math.cos(torso_pitch)) * reach * 0.70,
        0.035 + math.sin(torso_pitch) * reach,
    ))
    local_axis = Vector((s * 0.06, -0.985, 0.16)).normalized()
    local_palm = Vector((-s, 0.0, 0.0))
    local_pole = Vector((s * 0.45, -0.80, -0.35))
    rot = Quaternion((0.0, 1.0, 0.0), yaw_rad)
    return {
        "wrist": root + rot @ local_wrist,
        "axis": rot @ local_axis,
        "palm": rot @ local_palm,
        "pole": rot @ local_pole,
    }


def standing_leg_spec(side, root_gltf, yaw_deg, pitch=0.0, lift=0.0, forward_offset=0.0):
    s = 1.0 if side == "L" else -1.0
    root = Vector(root_gltf)
    yaw = math.radians(yaw_deg)
    rot = Quaternion((0.0, 1.0, 0.0), yaw)
    local_ankle = Vector((s * 0.11, ankle_ground_height(pitch) + lift, forward_offset))
    return {
        "ankle": root + rot @ local_ankle,
        "pole": rot @ Vector((0.0, 0.20, 1.0)),
        "pitch": pitch,
        "yaw": yaw,
        "toe": 0.0,
    }


def pose_idle(u):
    """Standard in-place Idle loop (2.0 s): planted feet, breathing, subtle weight shift."""
    phase = 2.0 * math.pi * u
    breath = math.sin(phase)
    sway = math.sin(phase)
    root_gltf = (0.0, -0.018 + 0.0025 * breath, 0.0)
    rot = {
        "pelvis": local_euler(0.012, 0.006 * sway, 0.0),
        "spine_01": local_euler(0.012 * breath, -0.004 * sway, 0.0),
        "spine_02": local_euler(0.018 * breath, -0.003 * sway, 0.0),
        "spine_03": local_euler(0.016 * breath, 0.0, 0.018 * sway),
        "neck_01": local_euler(-0.020 - 0.012 * breath, 0.0, -0.020 * sway),
        "head": local_euler(-0.012 - 0.010 * breath, 0.0, -0.035 * sway),
    }
    for side, s in (("L", 1.0), ("R", -1.0)):
        sfx = side.lower()
        rot[f"clavicle_{sfx}"] = local_euler(0.0, 0.0, 0.0)
        # Adduct the A-posed arms back to a relaxed stance at the sides.
        rot[f"upperarm_{sfx}"] = arm_local_euler(sfx, 0.035 * breath, s * (A_POSE_ARM_ADD_RAD - 0.075), 0.0)
        rot[f"lowerarm_{sfx}"] = arm_local_euler(sfx, -(0.20 + 0.025 * breath), 0.0, 0.0)
        rot[f"hand_{sfx}"] = arm_local_euler(sfx, 0.05, 0.0, 0.0)
        finger_curl_pose(rot, side, 0.30, 0.38, 0.28, thumb=(0.14, 0.18, 0.12), splay=0.05)
    legs = {}
    for side, s in (("L", 1.0), ("R", -1.0)):
        legs[side] = {
            "ankle": Vector((s * 0.11, ankle_ground_height(0.0), 0.0)),
            "pole": Vector((s * 0.06, 0.20, 1.0)),
            "pitch": 0.0,
            "yaw": 0.0,
            "toe": 0.0,
        }
    return {"root_loc_gltf": root_gltf, "root_euler": (0.0, 0.0, 0.0), "rot": rot, "legs": legs}


def pose_walk_run(u, mode):
    """In-place walk or run loop. u in [0, 1). Foot IK keeps stance soles planted."""
    is_run = mode == "run"
    if is_run:
        stance = 0.28
        stride_half = 0.40
        lift_h = 0.25
        bob_base = -0.110
        bob_amp = 0.045
        lean = 0.19
        arm_swing = 0.78
        elbow_base = 1.18
        arm_out = 0.10
        pelvis_yaw_amp = 0.13
        chest_yaw_amp = 0.17
        head_stab = 0.55
    else:
        stance = 0.52
        stride_half = 0.34
        lift_h = 0.095
        bob_base = -0.085
        bob_amp = 0.018
        lean = 0.055
        arm_swing = 0.38
        elbow_base = 0.28
        arm_out = 0.04
        pelvis_yaw_amp = 0.085
        chest_yaw_amp = 0.115
        head_stab = 0.45

    phase = 2.0 * math.pi * u
    if is_run:
        flight_center = (stance + 0.5) * 0.5
        bob = bob_base + bob_amp * math.cos(4.0 * math.pi * (u - flight_center))
    else:
        bob = bob_base - bob_amp * math.cos(2.0 * phase)

    root_gltf = (0.0, bob, 0.0)
    pelvis_yaw = -pelvis_yaw_amp * math.cos(phase)
    pelvis_roll = (0.035 if is_run else 0.022) * math.sin(phase)
    torso_pitch = lean
    frac = [0.25, 0.20, 0.25, 0.30]
    yaws = [pelvis_yaw, -0.35 * pelvis_yaw * 0.5,
            chest_yaw_amp * 0.55 * math.cos(phase), chest_yaw_amp * 0.45 * math.cos(phase)]
    rot = {
        "pelvis": local_euler(torso_pitch * frac[0], pelvis_roll, yaws[0]),
        "spine_01": local_euler(torso_pitch * frac[1], -pelvis_roll * 0.4, yaws[1]),
        "spine_02": local_euler(torso_pitch * frac[2], -pelvis_roll * 0.2, yaws[2]),
        "spine_03": local_euler(torso_pitch * frac[3], 0.0, yaws[3]),
        "neck_01": local_euler(-torso_pitch * 0.42 * head_stab, 0.0, -chest_yaw_amp * 0.35 * math.cos(phase)),
        "head": local_euler(-torso_pitch * 0.34 * head_stab, 0.0, -chest_yaw_amp * 0.25 * math.cos(phase)),
    }
    # Arms counter-swing the legs; adduct from A-pose rest toward the torso while swinging.
    for side, s, phase_off in (("L", 1.0, 0.0), ("R", -1.0, 0.5)):
        sfx = side.lower()
        swing = arm_swing * math.cos(phase + 2.0 * math.pi * phase_off)
        rot[f"clavicle_{sfx}"] = local_euler(0.0, 0.0, 0.0)
        arm_roll = s * (A_POSE_ARM_ADD_RAD - arm_out)
        rot[f"upperarm_{sfx}"] = arm_local_euler(sfx, swing, arm_roll, 0.0)
        elbow_flex = -(elbow_base + (0.22 if is_run else 0.10) * max(0.0, -swing / max(arm_swing, 1e-6)))
        rot[f"lowerarm_{sfx}"] = arm_local_euler(sfx, elbow_flex, 0.0, 0.0)
        rot[f"hand_{sfx}"] = arm_local_euler(sfx, 0.10 if is_run else 0.02, 0.0, 0.0)
        if is_run:
            finger_curl_pose(rot, side, 0.48, 0.58, 0.42, thumb=(0.24, 0.30, 0.20), splay=0.06)
        else:
            finger_curl_pose(rot, side, 0.34, 0.42, 0.30, thumb=(0.16, 0.20, 0.14), splay=0.05)

    legs = {}
    for side, s, off in (("L", 1.0, 0.0), ("R", -1.0, 0.5)):
        p = (u + off) % 1.0
        if p < stance:
            t_st = p / stance
            fwd = stride_half * (1.0 - 2.0 * t_st)
            lift = 0.0
            heel_strike = -0.20 if not is_run else -0.12
            toe_off = 0.30 if not is_run else 0.42
            pitch = heel_strike * (1.0 - smoothstep(0.0, 0.20, t_st)) + toe_off * smoothstep(0.68, 1.0, t_st)
            if is_run and t_st > 0.88:
                lift += 0.015 * smoothstep(0.88, 1.0, t_st)
        else:
            t_sw = (p - stance) / (1.0 - stance)
            fwd = stride_half * (-1.0 + 2.0 * smoothstep(0.0, 1.0, t_sw))
            lift = lift_h * math.sin(math.pi * t_sw) ** 1.25
            start_pitch = 0.30 if not is_run else 0.42
            end_pitch = -0.20 if not is_run else -0.12
            pitch = start_pitch * (1.0 - smoothstep(0.0, 0.38, t_sw)) + end_pitch * smoothstep(0.38, 0.90, t_sw)
        ankle_y = ankle_ground_height(pitch) + lift
        legs[side] = {
            "ankle": Vector((s * 0.11, ankle_y, fwd)),
            "pole": Vector((s * 0.06, 0.20, 1.0)),
            "pitch": pitch,
            "yaw": 0.0,
            "toe": 0.0,
        }

    return {
        "root_loc_gltf": root_gltf,
        "root_euler": (0.0, 0.0, 0.0),
        "rot": rot,
        "legs": legs,
    }


def steering_wrist_gltf(side, angle_deg):
    """Return wrist target, rim centerline grip, hand direction, outward radial axis.

    The palm sits at the rim's outward surface (rim tube radius + palm half-thickness),
    and the fingers curl around the rim without intersecting the torus.
    """
    s = 1.0 if side == "L" else -1.0
    a = math.radians(angle_deg)
    outward = CAR_STEER_PIVOT_QUAT @ Vector((s * math.cos(a), 0.0, -s * math.sin(a)))
    toward_driver = CAR_STEER_PIVOT_QUAT @ Vector((0.0, 1.0, 0.0))
    grip = CAR_STEER_PIVOT + outward * CAR_STEER_RADIUS
    palm_center = grip + outward * STEER_HAND_OUTWARD_CLEARANCE
    hand_dir = (-toward_driver).normalized()
    wrist = palm_center - hand_dir * STEER_HAND_PALM_ALONG
    return wrist, grip, hand_dir, outward


def steering_grip_gltf(side, angle_deg):
    s = 1.0 if side == "L" else -1.0
    a = math.radians(angle_deg)
    local = Vector((s * CAR_STEER_RADIUS * math.cos(a), 0.0, -s * CAR_STEER_RADIUS * math.sin(a)))
    return CAR_STEER_PIVOT + CAR_STEER_PIVOT_QUAT @ local


def seated_legs():
    """Relaxed driving legs: knees under the raised steering rim, boots in the deep footwell."""
    pitch = -0.04
    base = CAR_FLOOR_TOP_Y + ankle_ground_height(pitch)
    return {
        "L": {
            "ankle": Vector((-0.26, base, 0.66)),
            "pole": Vector((0.0, 0.0, 1.0)),
            "pitch": pitch,
            "yaw": 0.0,
            "toe": 0.0,
        },
        "R": {
            "ankle": Vector((-0.46, base, 0.66)),
            "pole": Vector((0.0, 0.0, 1.0)),
            "pitch": pitch,
            "yaw": 0.0,
            "toe": 0.0,
        },
    }


def seated_pose(mode="sit", u=0.0, steer_deg=0.0):
    """Seated cabin pose. mode = 'sit' | 'steer'. Uses glTF car-local coords."""
    is_steer = mode == "steer"
    phase = 2.0 * math.pi * u
    breath = math.sin(phase)
    torso_pitch = math.radians(-25.0 + (0.30 if is_steer else 0.5) * breath)
    frac = (0.28, 0.22, 0.24, 0.26)
    steer_bias = math.radians(steer_deg / STEER_MAX_DEG) if is_steer else 0.0
    spine_yaw = -0.08 * steer_bias
    head_yaw = (0.055 * math.sin(phase) if not is_steer else 0.10 * steer_bias + 0.015 * math.sin(phase))
    head_pitch = 0.012 * breath
    rot = {
        "pelvis": local_euler(torso_pitch * frac[0], 0.0, 0.0),
        "spine_01": local_euler(torso_pitch * frac[1], 0.0, spine_yaw * 0.25),
        "spine_02": local_euler(torso_pitch * frac[2] + 0.002 * breath, 0.0, spine_yaw * 0.35),
        "spine_03": local_euler(torso_pitch * frac[3], 0.0, spine_yaw * 0.40),
        "neck_01": local_euler(math.radians(2.0) + 0.004 * breath, 0.0, head_yaw * 0.4),
        "head": local_euler(math.radians(2.0) + head_pitch, 0.0, head_yaw * 0.6),
        "clavicle_l": local_euler(0.0, 0.0, 0.0),
        "clavicle_r": local_euler(0.0, 0.0, 0.0),
    }
    for side in ("L", "R"):
        if is_steer:
            finger_curl_pose(rot, side, 0.72, 0.92, 0.68, thumb=(0.55, 0.72, 0.52), splay=0.0)
        else:
            finger_curl_pose(rot, side, 0.34, 0.44, 0.32, thumb=(0.20, 0.24, 0.18), splay=0.05)
    arms = {}
    if is_steer:
        for side in ("L", "R"):
            wrist, grip, axis, outward = steering_wrist_gltf(side, steer_deg)
            s = 1.0 if side == "L" else -1.0
            arms[side] = {
                "wrist": wrist,
                "axis": axis,
                "palm": -outward,
                "pole": Vector((s * 0.55, -0.78, -0.32)),
            }
    else:
        for side in ("L", "R"):
            s = 1.0 if side == "L" else -1.0
            # Hands rest just above the thighs (1-2 cm clearance, verified by mesh BVH scan).
            breathe_lift = 0.003 * breath
            wrist = Vector((-0.36 + s * 0.115, 0.772 + breathe_lift, 0.06 + 0.004 * s))
            axis = Vector((0.0, -0.12, 0.99)).normalized()
            palm = Vector((0.0, -1.0, 0.0))
            arms[side] = {
                "wrist": wrist,
                "axis": axis,
                "palm": palm,
                "pole": Vector((s * 0.70, -0.30, -0.40)).normalized(),
            }
    return {
        "root_loc_gltf": DRIVER_ROOT_GLTF,
        "root_euler": (0.0, 0.0, 0.0),
        "rot": rot,
        "arms": arms,
        "legs": seated_legs(),
    }


def mix_arm_specs(a, b, t):
    if t <= 0.0:
        return {k: (v.copy() if isinstance(v, Vector) else v) for k, v in a.items()}
    if t >= 1.0:
        return {k: (v.copy() if isinstance(v, Vector) else v) for k, v in b.items()}

    def mix_vec(v0, v1):
        return vlerp(v0, v1, t)
    return {
        "wrist": mix_vec(a["wrist"], b["wrist"]),
        "axis": mix_vec(a["axis"], b["axis"]).normalized(),
        "palm": mix_vec(a["palm"], b["palm"]).normalized(),
        "pole": mix_vec(a["pole"], b["pole"]).normalized(),
    }


def enter_car_pose(t):
    """Driver-side boarding assuming the driver door is already open.

    t in [0, 1]: sidestep to the aperture -> crouch and slide in under the roof rail
    with a slight torso twist -> hands take the steering wheel while the trailing leg
    swings into the footwell -> settle exactly into SitCar frame 1.
    Scanned frame-by-frame against the hero coupe body/glass/interior BVHs:
    zero body/pillar/glass/door/wheel/dash intersections (only hidden seat contact).
    """
    if t >= 1.0 - 1e-9:
        return seated_pose("sit", 0.0)
    if t <= 0.0:
        t = 0.0
    root_keys = [
        (0.00, Vector((-1.28, 0.000, -0.40))),
        (0.12, Vector((-1.24, -0.030, -0.22))),
        (0.22, Vector((-1.16, -0.100, 0.02))),
        (0.30, Vector((-1.10, -0.240, 0.10))),
        (0.36, Vector((-1.00, -0.380, 0.13))),
        (0.42, Vector((-0.86, -0.440, 0.14))),
        (0.49, Vector((-0.75, -0.445, 0.19))),
        (0.55, Vector((-0.68, -0.452, 0.20))),
        (0.60, Vector((-0.60, -0.452, 0.16))),
        (0.64, Vector((-0.56, -0.447, 0.14))),
        (0.68, Vector((-0.53, -0.435, 0.10))),
        (0.71, Vector((-0.51, -0.420, 0.05))),
        (0.74, Vector((-0.48, -0.405, -0.03))),
        (0.77, Vector((-0.46, -0.395, -0.07))),
        (0.80, Vector((-0.44, -0.390, -0.08))),
        (0.86, Vector((-0.39, -0.390, -0.08))),
        (0.94, Vector((-0.36, -0.390, -0.08))),
        (1.00, Vector(DRIVER_ROOT_GLTF)),
    ]
    yaw_keys = [(0.00, 0.0), (1.00, 0.0)]
    torso_keys = [
        (0.00, 0.0), (0.14, 3.0), (0.24, 6.0), (0.31, 4.0),
        (0.37, -6.0), (0.43, -15.0), (0.52, -16.5), (0.62, -16.5),
        (0.66, -15.0), (0.71, -19.0), (0.76, -23.0), (0.80, -25.0), (1.00, -25.0),
    ]
    neck_keys = [
        (0.00, 0.0), (0.20, 3.0), (0.30, -3.0), (0.40, -15.0),
        (0.68, -12.0), (0.73, -3.0), (0.79, 2.0), (1.00, 2.0),
    ]
    head_keys = [
        (0.00, 0.0), (0.20, 2.0), (0.30, -2.0), (0.40, -11.0),
        (0.68, -8.0), (0.73, -2.0), (0.79, 2.0), (1.00, 2.0),
    ]
    torso_yaw_keys = [
        (0.00, 0.0), (0.38, 0.0), (0.50, 12.0), (0.58, 16.0),
        (0.62, 12.0), (0.66, 6.0), (0.72, 2.0), (0.80, 0.0), (1.00, 0.0),
    ]
    root = sample_keys(t, root_keys)
    yaw = math.radians(sample_keys(t, yaw_keys))
    torso = math.radians(sample_keys(t, torso_keys))
    torso_yaw = math.radians(sample_keys(t, torso_yaw_keys))
    neck = math.radians(sample_keys(t, neck_keys))
    head = math.radians(sample_keys(t, head_keys))
    frac = (0.28, 0.22, 0.24, 0.26)
    rot = {
        "pelvis": local_euler(torso * frac[0], 0.0, 0.0),
        "spine_01": local_euler(torso * frac[1], 0.0, torso_yaw * 0.25),
        "spine_02": local_euler(torso * frac[2], 0.0, torso_yaw * 0.35),
        "spine_03": local_euler(torso * frac[3], 0.0, torso_yaw * 0.40),
        "neck_01": local_euler(neck, 0.0, 0.0),
        "head": local_euler(head, 0.0, 0.0),
        "clavicle_l": local_euler(0.0, 0.0, 0.0),
        "clavicle_r": local_euler(0.0, 0.0, 0.0),
    }
    ground = ankle_ground_height(0.0)
    base_in = CAR_FLOOR_TOP_Y + ankle_ground_height(-0.04)
    left_ankle_keys = [
        (0.00, Vector((-1.17, ground, -0.40))),
        (0.03, Vector((-1.14, 0.18, -0.30))),
        (0.09, Vector((-1.07, ground, -0.12))),
        (0.14, Vector((-1.05, 0.10, -0.08))),
        (0.22, Vector((-1.05, ground, -0.04))),
        (0.28, Vector((-1.04, 0.20, 0.06))),
        (0.33, Vector((-0.98, 0.38, 0.14))),
        (0.38, Vector((-0.86, 0.48, 0.24))),
        (0.44, Vector((-0.66, 0.48, 0.38))),
        (0.50, Vector((-0.40, 0.45, 0.56))),
        (0.56, Vector((-0.26, base_in, 0.66))),
        (1.00, Vector((-0.26, base_in, 0.66))),
    ]
    left_yaw_keys = [(0.00, 0.0), (1.00, 0.0)]
    left_pitch_keys = [(0.00, 0.0), (0.28, 0.0), (0.38, -0.10), (0.50, -0.06), (0.56, -0.04), (1.00, -0.04)]
    left_pole_keys = [
        (0.00, Vector((0.06, 0.20, 1.0))),
        (0.28, Vector((0.06, 0.20, 1.0))),
        (0.42, Vector((0.0, 0.20, 1.0))),
        (0.56, Vector((0.0, 0.0, 1.0))),
        (1.00, Vector((0.0, 0.0, 1.0))),
    ]
    right_ankle_keys = [
        (0.00, Vector((-1.39, ground, -0.40))),
        (0.06, Vector((-1.39, ground, -0.40))),
        (0.10, Vector((-1.36, 0.15, -0.25))),
        (0.16, Vector((-1.28, ground, 0.08))),
        (0.22, Vector((-1.27, ground, 0.12))),
        (0.30, Vector((-1.22, ground, 0.10))),
        (0.42, Vector((-1.18, ground, 0.06))),
        (0.55, Vector((-1.16, ground, 0.05))),
        (0.64, Vector((-1.15, ground, 0.05))),
        (0.70, Vector((-1.12, 0.20, 0.10))),
        (0.75, Vector((-1.03, 0.34, 0.17))),
        (0.79, Vector((-0.92, 0.43, 0.27))),
        (0.83, Vector((-0.80, 0.46, 0.36))),
        (0.87, Vector((-0.66, 0.42, 0.47))),
        (0.91, Vector((-0.54, 0.42, 0.58))),
        (0.95, Vector((-0.46, base_in, 0.66))),
        (1.00, Vector((-0.46, base_in, 0.66))),
    ]
    right_yaw_keys = [(0.00, 0.0), (1.00, 0.0)]
    right_pitch_keys = [(0.00, 0.0), (0.28, 0.0), (0.66, 0.0), (0.74, -0.10), (0.83, -0.08), (0.95, -0.04), (1.00, -0.04)]
    right_pole_keys = [
        (0.00, Vector((-0.06, 0.20, 1.0))),
        (0.28, Vector((-0.06, 0.20, 1.0))),
        (0.62, Vector((-0.06, 0.20, 1.0))),
        (0.70, Vector((-0.65, 0.25, 1.0))),
        (0.90, Vector((-0.65, 0.25, 1.0))),
        (0.97, Vector((0.0, 0.0, 1.0))),
        (1.00, Vector((0.0, 0.0, 1.0))),
    ]
    legs = {
        "L": {
            "ankle": sample_keys(t, left_ankle_keys),
            "pole": sample_keys(t, left_pole_keys).normalized(),
            "pitch": sample_keys(t, left_pitch_keys),
            "yaw": math.radians(sample_keys(t, left_yaw_keys)),
            "toe": 0.0,
        },
        "R": {
            "ankle": sample_keys(t, right_ankle_keys),
            "pole": sample_keys(t, right_pole_keys).normalized(),
            "pitch": sample_keys(t, right_pitch_keys),
            "yaw": math.radians(sample_keys(t, right_yaw_keys)),
            "toe": 0.0,
        },
    }
    # arm blend weights
    l_balance_w = smoothstep(0.10, 0.26, t)
    l_pos1 = smoothstep(0.44, 0.56, t)
    l_orient = smoothstep(0.42, 0.54, t)
    l_grip = smoothstep(0.54, 0.64, t)
    l_back = smoothstep(0.84, 0.90, t)
    l_lap = smoothstep(0.90, 0.995, t)
    r_pos1 = smoothstep(0.40, 0.54, t)
    r_orient = smoothstep(0.38, 0.52, t)
    r_grip = smoothstep(0.52, 0.64, t)
    r_back = smoothstep(0.84, 0.90, t)
    r_lap = smoothstep(0.90, 0.995, t)
    wheel_deg = 28.0 * smoothstep(0.66, 0.80, t) * (1.0 - smoothstep(0.86, 0.94, t))
    curl_blend = smoothstep(0.90, 0.995, t)
    for side in ("L", "R"):
        grip = (l_grip * (1.0 - l_lap)) if side == "L" else (r_grip * (1.0 - r_lap))
        a0 = lerp(lerp(0.30, 0.72, grip), 0.34, curl_blend)
        a1 = lerp(lerp(0.38, 0.92, grip), 0.44, curl_blend)
        a2 = lerp(lerp(0.28, 0.68, grip), 0.32, curl_blend)
        th = (lerp(lerp(0.14, 0.55, grip), 0.20, curl_blend),
              lerp(lerp(0.18, 0.72, grip), 0.24, curl_blend),
              lerp(lerp(0.12, 0.52, grip), 0.18, curl_blend))
        sp = lerp(0.05, 0.0, grip)
        finger_curl_pose(rot, side, a0, a1, a2, thumb=th, splay=sp)

    sit = seated_pose("sit", 0.0)

    def hand_pose(side, base_spec, pos1, orient_w, grip_w, back_w, lap_w):
        s = 1.0 if side == "L" else -1.0
        gw, gc, hd, out = steering_wrist_gltf(side, wheel_deg)
        approach = gw - hd * 0.14
        pole_xy = (s * 0.55, -0.78, -0.32) if side == "L" else (-0.35, -0.82, -0.30)
        wheel_orient = {
            "wrist": gw,
            "axis": hd,
            "palm": -out,
            "pole": Vector(pole_xy).normalized(),
        }
        # wrist path: base -> approach -> grip -> (release) approach -> lap
        w1 = vlerp(base_spec["wrist"], approach, pos1)
        w2 = vlerp(w1, gw, grip_w)
        w3 = vlerp(w2, approach, back_w)
        lap = sit["arms"][side]
        wrist = vlerp(w3, lap["wrist"], lap_w)
        # orientation: base -> wheel while approaching, then -> lap on release
        raw = mix_arm_specs(base_spec, wheel_orient, orient_w)
        raw["wrist"] = wrist
        raw = mix_arm_specs(raw, lap, lap_w)
        raw["wrist"] = wrist
        # pole: use wheel pole while gripping; lap pole ultimately
        return raw

    arms = {}
    # Left arm: relaxed -> hand resting on upper thigh/lap -> wheel -> lap
    l_balance_keys = [
        (0.00, Vector((-0.995, 0.86, -0.365))),
        (0.14, Vector((-0.95, 0.86, -0.08))),
        (0.22, Vector((-0.86, 0.86, -0.01))),
        (0.30, Vector((-0.82, 0.86, 0.08))),
        (0.38, Vector((-0.78, 0.91, 0.07))),
        (0.46, Vector((-0.70, 0.91, 0.07))),
        (0.52, Vector((-0.62, 0.91, 0.09))),
        (0.60, Vector((-0.55, 0.91, 0.10))),
        (1.00, Vector((-0.55, 0.91, 0.10))),
    ]
    l_balance = {
        "wrist": sample_keys(t, l_balance_keys),
        "axis": Vector((0.0, -0.30, 0.95)).normalized(),
        "palm": Vector((0.0, -1.0, 0.0)),
        "pole": Vector((0.40, -0.40, -0.80)).normalized(),
    }
    l_relaxed = relaxed_arm_spec("L", yaw, root, torso)
    l_base = mix_arm_specs(l_relaxed, l_balance, l_balance_w)
    arms["L"] = hand_pose("L", l_base, l_pos1, l_orient, l_grip, l_back, l_lap)

    # Right arm: relaxed -> hand resting on right thigh -> wheel -> lap
    r_wrist_keys = [
        (0.00, Vector((-1.565, 0.885, -0.365))),
        (0.14, Vector((-1.510, 0.845, -0.145))),
        (0.22, Vector((-1.445, 0.780, 0.055))),
        (0.28, Vector((-1.395, 0.680, 0.125))),
        (0.30, Vector((-1.290, 0.880, 0.120))),
        (0.33, Vector((-1.170, 0.800, 0.220))),
        (0.35, Vector((-1.120, 0.740, 0.200))),
        (0.40, Vector((-1.040, 0.700, 0.240))),
        (0.46, Vector((-1.080, 0.710, 0.100))),
        (0.50, Vector((-0.900, 0.720, 0.140))),
        (0.60, Vector((-0.800, 0.700, 0.100))),
        (1.00, Vector((-0.800, 0.700, 0.100))),
    ]
    r_follow = {
        "wrist": sample_keys(t, r_wrist_keys),
        "axis": Vector((0.0, -0.35, 0.94)).normalized(),
        "palm": Vector((0.0, -1.0, 0.0)),
        "pole": Vector((-0.45, -0.40, -0.80)).normalized(),
    }
    r_relaxed = relaxed_arm_spec("R", yaw, root, torso)
    r_base = r_follow
    arms["R"] = hand_pose("R", r_base, r_pos1, r_orient, r_grip, r_back, r_lap)
    return {
        "root_loc_gltf": root,
        "root_euler": (0.0, 0.0, yaw),
        "rot": rot,
        "arms": arms,
        "legs": legs,
    }


def exit_car_pose(t):
    if t <= 1e-9:
        return seated_pose("sit", 0.0)
    return enter_car_pose(1.0 - t)


def ragdoll_pose(t):
    """Authored limp collapse fallback for the physics-driven ragdoll state (non-looping)."""
    root_keys = [
        (0.00, Vector((0.0, 0.0, 0.0))),
        (0.10, Vector((0.0, -0.015, -0.035))),
        (0.30, Vector((0.015, 0.035, -0.13))),
        (0.52, Vector((0.02, 0.14, -0.21))),
        (0.66, Vector((0.02, 0.17, -0.20))),
        (0.80, Vector((0.02, 0.148, -0.20))),
        (1.00, Vector((0.02, 0.152, -0.20))),
    ]
    root = sample_keys(t, root_keys)
    pitch_deg = sample_keys(t, [
        (0.00, 0.0), (0.12, -12.0), (0.34, -56.0), (0.55, -84.0),
        (0.68, -86.0), (0.82, -88.0), (1.00, -88.0),
    ])
    roll_deg = sample_keys(t, [
        (0.00, 0.0), (0.35, 4.0), (0.65, 9.0), (0.85, 12.0), (1.00, 12.0),
    ])
    yaw_deg = sample_keys(t, [
        (0.00, 0.0), (0.40, 6.0), (0.70, 13.0), (1.00, 15.0),
    ])
    upper_pitch = sample_keys(t, [(0.0, 0.0), (0.18, -1.1), (0.45, -0.35), (0.70, 0.18), (1.0, 0.22)])
    upper_roll = sample_keys(t, [(0.0, 0.0), (0.18, 0.55), (0.50, 0.95), (0.72, 1.16), (1.0, 1.18)])
    elbow = sample_keys(t, [(0.0, -0.15), (0.18, -0.85), (0.55, -0.35), (0.80, -0.22), (1.0, -0.18)])
    thigh_pitch = sample_keys(t, [(0.0, 0.0), (0.15, -0.45), (0.45, -0.85), (0.68, -0.55), (1.0, -0.42)])
    thigh_roll = sample_keys(t, [(0.0, 0.0), (0.25, 0.15), (0.62, 0.34), (1.0, 0.38)])
    knee = sample_keys(t, [(0.0, 0.05), (0.15, 0.75), (0.46, 1.15), (0.72, 0.85), (1.0, 0.72)])
    spine_curl = sample_keys(t, [(0.0, 0.03), (0.18, -0.15), (0.48, 0.12), (0.75, 0.02), (1.0, 0.01)])
    head_drop = sample_keys(t, [(0.0, 0.0), (0.2, -0.45), (0.55, 0.28), (0.80, 0.42), (1.0, 0.48)])
    stand_adduct = A_POSE_ARM_ADD_RAD * (1.0 - smoothstep(0.04, 0.34, t))
    finger_curl = sample_keys(t, [(0.0, 0.32), (0.28, 0.70), (0.65, 0.36), (1.0, 0.30)])

    rot = {
        "pelvis": local_euler(spine_curl * 0.35, 0.0, 0.0),
        "spine_01": local_euler(spine_curl * 0.25, 0.0, 0.0),
        "spine_02": local_euler(spine_curl * 0.20, 0.0, 0.0),
        "spine_03": local_euler(spine_curl * 0.20, 0.0, 0.0),
        "neck_01": local_euler(head_drop * 0.4, 0.0, 0.0),
        "head": local_euler(head_drop * 0.6, 0.0, 0.0),
        "clavicle_l": local_euler(0.0, 0.0, 0.0),
        "clavicle_r": local_euler(0.0, 0.0, 0.0),
    }
    for side, s in (("L", 1.0), ("R", -1.0)):
        sfx = side.lower()
        asym = 1.0 if side == "L" else 0.82
        rot[f"upperarm_{sfx}"] = arm_local_euler(
            sfx, -upper_pitch * asym, s * stand_adduct - s * upper_roll * asym, 0.0)
        rot[f"lowerarm_{sfx}"] = arm_local_euler(sfx, elbow * asym, 0.0, 0.0)
        rot[f"hand_{sfx}"] = arm_local_euler(sfx, 0.15, 0.0, 0.0)
        rot[f"thigh_{sfx}"] = local_euler(thigh_pitch * asym, -s * thigh_roll, 0.0)
        rot[f"calf_{sfx}"] = local_euler(knee * asym, 0.0, 0.0)
        rot[f"foot_{sfx}"] = local_euler(0.25 * asym, 0.0, 0.0)
        rot[f"ball_{sfx}"] = local_euler(0.0, 0.0, 0.0)
        finger_curl_pose(rot, side, finger_curl, finger_curl * 1.2, finger_curl,
                         thumb=(finger_curl * 0.5, finger_curl * 0.65, finger_curl * 0.5), splay=0.08)

    return {
        "root_loc_gltf": root,
        "root_euler": (math.radians(pitch_deg), math.radians(roll_deg), math.radians(yaw_deg)),
        "rot": rot,
    }


# ---------------------------------------------------------------------------
# Action creation
# ---------------------------------------------------------------------------
ACTION_DEFS = [
    ("Idle", 1, 61, True, "In-place relaxed breathing idle loop (2.0 s)"),
    ("Walk", 1, 31, True, "In-place walk loop (~1.31 m/s authored stride, 1.0 s)"),
    ("Run", 1, 22, True, "In-place run loop (~4.08 m/s authored stride, 0.7 s)"),
    ("EnterCar", 1, 61, False, "Driver-side boarding (door open): sidestep, duck and slide in, hands to wheel, swing leg in, settle (2.0 s)"),
    ("SitCar", 1, 61, True, "Seated cabin idle with hands on thighs and feet on floor (2.0 s loop)"),
    ("ExitCar", 1, 61, False, "Seated-to-roadside egress, reverse of the open-door boarding trajectory (2.0 s)"),
    ("SteerCar", 1, 73, True, "Seated driving loop with hands tracking +-28 deg steering rim (2.4 s)"),
    ("Ragdoll", 1, 46, False, "Authored limp collapse fallback for physics ragdoll (1.5 s)"),
]


def action_pose_fn(name, frame, first, last):
    span = max(last - first, 1)
    u = (frame - first) / span
    if name == "Idle":
        uu = 0.0 if frame == last else u
        return pose_idle(uu % 1.0)
    if name == "Walk":
        return pose_walk_run(u % 1.0, "walk") if frame < last else pose_walk_run(0.0, "walk")
    if name == "Run":
        return pose_walk_run(u % 1.0, "run") if frame < last else pose_walk_run(0.0, "run")
    if name == "EnterCar":
        return enter_car_pose(u)
    if name == "ExitCar":
        return exit_car_pose(u)
    if name == "SitCar":
        uu = 0.0 if frame == last else u
        return seated_pose("sit", uu % 1.0)
    if name == "SteerCar":
        uu = 0.0 if frame == last else u
        steer = STEER_MAX_DEG * math.sin(2.0 * math.pi * uu)
        return seated_pose("steer", uu % 1.0, steer)
    if name == "Ragdoll":
        return ragdoll_pose(u)
    raise ValueError(name)


def create_actions(arm_obj):
    actions = {}
    diagnostics = {}
    scene = bpy.context.scene
    scene.render.fps = FPS
    arm_obj.animation_data_create()
    for name, first, last, looped, desc in ACTION_DEFS:
        act = bpy.data.actions.new(name)
        act.use_fake_user = True
        arm_obj.animation_data.action = act
        prev_basis = {}
        ik_clamped_frames = []
        for f in range(first, last + 1):
            pose = action_pose_fn(name, f, first, last)
            clamped = apply_pose_to_armature(arm_obj, pose, f, prev_basis)
            if clamped:
                ik_clamped_frames.append([f - first, [[k, s] for k, s in clamped]])
        # Linear interpolation between per-frame keys
        try:
            for fc in act.fcurves:
                for kp in fc.keyframe_points:
                    kp.interpolation = "LINEAR"
        except Exception:
            # Blender 5.x layered actions do not expose legacy fcurves; sampled keys are already 1/frame.
            pass
        actions[name] = act
        diagnostics[name] = {
            "ik_clamped_frames": ik_clamped_frames,
            "clamped_frame_count": len(ik_clamped_frames),
        }
    arm_obj.animation_data.action = actions["SitCar"]
    try:
        if arm_obj.animation_data.action_slot is None and len(actions["SitCar"].slots):
            arm_obj.animation_data.action_slot = actions["SitCar"].slots[0]
    except Exception:
        pass
    return actions, diagnostics


def set_action_frame(arm_obj, act, frame):
    ad = arm_obj.animation_data
    ad.action = act
    try:
        if ad.action_slot is None and len(act.slots):
            ad.action_slot = act.slots[0]
    except Exception:
        pass
    bpy.context.scene.frame_set(frame)
    bpy.context.view_layer.update()


# ---------------------------------------------------------------------------
# Validation / measurements
# ---------------------------------------------------------------------------
def evaluated_world_bounds(obj, depsgraph):
    eval_obj = obj.evaluated_get(depsgraph)
    mesh = eval_obj.to_mesh()
    mw = eval_obj.matrix_world
    mn = Vector((1e9, 1e9, 1e9))
    mx = Vector((-1e9, -1e9, -1e9))
    for v in mesh.vertices:
        p = b2g(mw @ v.co)
        for i in range(3):
            if p[i] < mn[i]:
                mn[i] = p[i]
            if p[i] > mx[i]:
                mx[i] = p[i]
    eval_obj.to_mesh_clear()
    return mn, mx


def pose_world_bones_gltf(arm_obj):
    result = {}
    for pb in arm_obj.pose.bones:
        head = b2g(arm_obj.matrix_world @ pb.head)
        tail = b2g(arm_obj.matrix_world @ pb.tail)
        result[pb.name] = {"head": head, "tail": tail, "dir": (tail - head).normalized()}
    return result


def measure_frame(arm_obj, part_objs, frame):
    bpy.context.scene.frame_set(frame)
    bpy.context.view_layer.update()
    depsgraph = bpy.context.evaluated_depsgraph_get()
    bounds = {}
    total_min = Vector((1e9, 1e9, 1e9))
    total_max = Vector((-1e9, -1e9, -1e9))
    for obj in part_objs:
        mn, mx = evaluated_world_bounds(obj, depsgraph)
        bounds[obj.name] = {"min": [round(v, 4) for v in mn], "max": [round(v, 4) for v in mx]}
        for i in range(3):
            total_min[i] = min(total_min[i], mn[i])
            total_max[i] = max(total_max[i], mx[i])
    bones = pose_world_bones_gltf(arm_obj)
    return {
        "bounds": bounds,
        "total_min": total_min,
        "total_max": total_max,
        "bones": bones,
    }


def validate_asset(arm_obj, parts, actions, action_diag):
    checks = []
    metrics = {}

    def check(name, passed, detail):
        checks.append({"name": name, "passed": bool(passed), "detail": detail})
        return passed

    # Rest bounds / counts
    bpy.context.scene.frame_set(0)
    arm_obj.animation_data.action = None
    for pb in arm_obj.pose.bones:
        pb.rotation_mode = "QUATERNION"
        pb.rotation_quaternion = (1.0, 0.0, 0.0, 0.0)
        pb.location = (0.0, 0.0, 0.0)
    bpy.context.view_layer.update()
    depsgraph = bpy.context.evaluated_depsgraph_get()
    rest_min = Vector((1e9, 1e9, 1e9))
    rest_max = Vector((-1e9, -1e9, -1e9))
    for obj in parts:
        mn, mx = evaluated_world_bounds(obj, depsgraph)
        for i in range(3):
            rest_min[i] = min(rest_min[i], mn[i])
            rest_max[i] = max(rest_max[i], mx[i])
    metrics["rest_bounds_gltf"] = {
        "min": [round(v, 4) for v in rest_min],
        "max": [round(v, 4) for v in rest_max],
        "size": [round(rest_max[i] - rest_min[i], 4) for i in range(3)],
    }
    check("standing feet on ground", abs(rest_min.y) <= 0.015, f"rest minY={rest_min.y:.4f}m")
    check("character height 1.74-1.86m", 1.74 <= rest_max.y <= 1.86, f"height={rest_max.y:.4f}m")

    # SitCar base frame
    set_action_frame(arm_obj, actions["SitCar"], 1)
    sit_measure = measure_frame(arm_obj, parts, 1)
    sb_min, sb_max = sit_measure["total_min"], sit_measure["total_max"]
    metrics["sit_frame_1"] = {
        "bounds_min": [round(v, 4) for v in sb_min],
        "bounds_max": [round(v, 4) for v in sb_max],
        "head_top_y": round(sb_max.y, 4),
        "headroom_to_interior_roof_m": round(CAR_ROOF_INTERIOR_MIN_Y - sb_max.y, 4),
        "pelvis_head_gltf": [round(v, 4) for v in sit_measure["bones"]["pelvis"]["head"]],
        "hand_l_gltf": [round(v, 4) for v in sit_measure["bones"]["hand_l"]["head"]],
        "hand_r_gltf": [round(v, 4) for v in sit_measure["bones"]["hand_r"]["head"]],
        "foot_l_gltf": [round(v, 4) for v in sit_measure["bones"]["foot_l"]["head"]],
        "foot_r_gltf": [round(v, 4) for v in sit_measure["bones"]["foot_r"]["head"]],
    }
    check("seated head clears coupe roofline", sb_max.y <= CAR_ROOF_INTERIOR_MIN_Y - 0.02,
          f"head top={sb_max.y:.3f}m, roof interior={CAR_ROOF_INTERIOR_MIN_Y:.2f}m")
    check("seated boots meet floor without sinking", sb_min.y >= CAR_FLOOR_TOP_Y - 0.025,
          f"minY={sb_min.y:.3f}m, floor={CAR_FLOOR_TOP_Y:.2f}m")
    check("seated body inside cabin width", sb_min.x >= -0.80 and sb_max.x <= 0.10,
          f"x range [{sb_min.x:.3f}, {sb_max.x:.3f}]m")
    check("seated body inside cabin length", sb_min.z >= -0.68 and sb_max.z <= 0.93,
          f"z range [{sb_min.z:.3f}, {sb_max.z:.3f}]m")
    seat_delta = sit_measure["bones"]["pelvis"]["head"].y - CAR_SEAT_CUSHION_TOP_Y
    check("pelvis sits on sculpted seat cushion", 0.08 <= seat_delta <= 0.20,
          f"pelvisY-cushionTop={seat_delta:.3f}m")

    # Steering grip fit across SteerCar loop
    steer_errors = []
    steer_wrist_errors = []
    steer_frames = [1, 10, 19, 28, 37, 46, 55, 64, 73]
    for f in steer_frames:
        set_action_frame(arm_obj, actions["SteerCar"], f)
        bpy.context.scene.frame_set(f)
        bpy.context.view_layer.update()
        bones = pose_world_bones_gltf(arm_obj)
        u = (f - 1) / 72.0
        angle = STEER_MAX_DEG * math.sin(2.0 * math.pi * u)
        for side in ("L", "R"):
            hand = bones[f"hand_{side.lower()}"]
            palm = hand["head"] + hand["dir"] * STEER_HAND_PALM_ALONG
            wrist_target, grip, hand_dir, outward = steering_wrist_gltf(side, angle)
            palm_center_expected = grip + outward * STEER_HAND_OUTWARD_CLEARANCE
            steer_errors.append((palm - palm_center_expected).length)
            steer_wrist_errors.append((hand["head"] - wrist_target).length)
    metrics["steer_grip"] = {
        "max_palm_center_to_grip_error_m": round(max(steer_errors), 4),
        "mean_palm_center_to_grip_error_m": round(sum(steer_errors) / len(steer_errors), 4),
        "max_wrist_target_error_m": round(max(steer_wrist_errors), 4),
        "outward_clearance_m": STEER_HAND_OUTWARD_CLEARANCE,
        "palm_along_m": STEER_HAND_PALM_ALONG,
        "frames_tested": steer_frames,
    }
    check("steering hands grip wheel rim across +-28 deg", max(steer_errors) <= 0.010,
          f"max palm-center-to-grip error={max(steer_errors):.4f}m")
    check("steering wrist IK reaches wheel targets", max(steer_wrist_errors) <= 0.012,
          f"max wrist error={max(steer_wrist_errors):.4f}m")

    # Enter/Exit exact continuity with SitCar frame 1
    enter_end = measure_frame(arm_obj, parts, 0)  # placeholder for assignment
    set_action_frame(arm_obj, actions["EnterCar"], 61)
    enter_end = measure_frame(arm_obj, parts, 61)
    set_action_frame(arm_obj, actions["ExitCar"], 1)
    exit_start = measure_frame(arm_obj, parts, 1)
    set_action_frame(arm_obj, actions["ExitCar"], 61)
    exit_end = measure_frame(arm_obj, parts, 61)
    set_action_frame(arm_obj, actions["EnterCar"], 1)
    enter_start = measure_frame(arm_obj, parts, 1)

    def bone_delta(a, b, bone):
        return (a["bones"][bone]["head"] - b["bones"][bone]["head"]).length

    continuity_enter = max(bone_delta(enter_end, sit_measure, b) for b in ("pelvis", "head", "hand_l", "hand_r", "foot_l", "foot_r"))
    continuity_exit = max(bone_delta(exit_start, sit_measure, b) for b in ("pelvis", "head", "hand_l", "hand_r", "foot_l", "foot_r"))
    metrics["transitions"] = {
        "enter_end_to_sit_max_bone_delta_m": round(continuity_enter, 5),
        "exit_start_to_sit_max_bone_delta_m": round(continuity_exit, 5),
        "enter_start_bounds": {"min": [round(v, 4) for v in enter_start["total_min"]], "max": [round(v, 4) for v in enter_start["total_max"]]},
        "exit_end_bounds": {"min": [round(v, 4) for v in exit_end["total_min"]], "max": [round(v, 4) for v in exit_end["total_max"]]},
        "enter_start_root_gltf": [round(v, 4) for v in enter_start["bones"]["root"]["head"]],
        "exit_end_root_gltf": [round(v, 4) for v in exit_end["bones"]["root"]["head"]],
    }
    check("EnterCar ends exactly in SitCar pose", continuity_enter <= 1e-4,
          f"max bone delta={continuity_enter:.5f}m")
    check("ExitCar starts exactly in SitCar pose", continuity_exit <= 1e-4,
          f"max bone delta={continuity_exit:.5f}m")
    check("EnterCar starts outside driver door", enter_start["bones"]["root"]["head"].x <= -1.15,
          f"rootX={enter_start['bones']['root']['head'].x:.3f}m")
    check("ExitCar ends outside driver door", exit_end["bones"]["root"]["head"].x <= -1.15,
          f"rootX={exit_end['bones']['root']['head'].x:.3f}m")
    check("EnterCar outside stance on ground", abs(enter_start["total_min"].y) <= 0.03,
          f"minY={enter_start['total_min'].y:.3f}m")

    # Ragdoll end: lying low, above ground
    set_action_frame(arm_obj, actions["Ragdoll"], 46)
    rag_measure = measure_frame(arm_obj, parts, 46)
    metrics["ragdoll_end"] = {
        "bounds_min": [round(v, 4) for v in rag_measure["total_min"]],
        "bounds_max": [round(v, 4) for v in rag_measure["total_max"]],
        "root_head_gltf": [round(v, 4) for v in rag_measure["bones"]["root"]["head"]],
    }
    check("ragdoll settles low on ground", rag_measure["total_max"].y <= 0.62 and rag_measure["total_min"].y >= -0.035,
          f"bounds Y [{rag_measure['total_min'].y:.3f}, {rag_measure['total_max'].y:.3f}]m")

    # IK clamping summary (not necessarily a failure; report for tuning)
    total_clamped = sum(d["clamped_frame_count"] for d in action_diag.values())
    metrics["ik_clamped_frame_count"] = total_clamped
    metrics["action_diagnostics"] = action_diag
    check("IK targets reachable in authored key poses", total_clamped == 0,
          f"clamped frames across all actions={total_clamped}")

    # Materials / parts metadata
    part_stats = []
    total_verts = 0
    total_tris = 0
    for obj in parts:
        mesh = obj.data
        mesh.calc_loop_triangles()
        tris = len(mesh.loop_triangles)
        verts = len(mesh.vertices)
        total_verts += verts
        total_tris += tris
        mats = [m.name for m in mesh.materials if m is not None]
        used = sorted({f.material_index for f in mesh.polygons})
        used_mats = [mesh.materials[i].name for i in used]
        part_stats.append({
            "name": obj.name,
            "vertices": verts,
            "triangles": tris,
            "materials": used_mats,
            "detachable": bool(obj.get("detachable", False)),
            "detach_joint": obj.get("detach_joint", ""),
            "vertex_groups": sorted(vg.name for vg in obj.vertex_groups),
        })
    metrics["total_vertices"] = total_verts
    metrics["total_triangles"] = total_tris
    metrics["parts"] = part_stats
    check("GTA IV-era low-poly triangle budget", 3500 <= total_tris <= 9000, f"triangles={total_tris}")
    check("single PBR atlas material (one primitive per part)", MATERIAL_SLOT_COUNT == 1 and all(
        len([m for m in obj.data.materials if m is not None]) == 1 for obj in parts),
          f"material_slots={MATERIAL_SLOT_COUNT} (atlas channels={len(MAT_DEFS)})")
    check("all mesh parts have a UV map", all(len(obj.data.uv_layers) >= 1 for obj in parts),
          f"uv_layers={[len(obj.data.uv_layers) for obj in parts]}")
    check("six detachable mesh regions present", len(parts) == 6 and sum(1 for p in part_stats if p["detachable"]) == 5,
          f"parts={len(parts)}, detachable={sum(1 for p in part_stats if p['detachable'])}")

    # Production skeleton / rest-pose / naming conventions
    reset_rest_pose(arm_obj)
    pose_world_bones_gltf_rest = pose_world_bones_gltf(arm_obj)
    rest_bones = pose_world_bones_gltf_rest
    up_arm = rest_bones["upperarm_l"]["dir"]
    rest_abduction_deg = math.degrees(math.acos(clamp(-up_arm.y, -1.0, 1.0)))
    metrics["rest_abduction_deg"] = round(rest_abduction_deg, 2)
    check("A-pose rest arms abducted 30-50 deg", 30.0 <= rest_abduction_deg <= 50.0,
          f"upperarm_l abduction={rest_abduction_deg:.1f} deg")
    root_rest = rest_bones["root"]["head"]
    check("root bone at world origin", root_rest.length <= 1e-5, f"root={list(round(v, 4) for v in root_rest)}")
    check("identity armature/part transforms (no scale/rotation)", all(
        max(abs(a) for a in obj.rotation_euler) <= 1e-6 and
        max(abs(s - 1.0) for s in obj.scale) <= 1e-6 for obj in [arm_obj] + parts),
          "armature + 6 parts have rotation=0, scale=1")
    finger_count = sum(1 for b in BONE_NAMES if b.startswith(("thumb_", "index_", "middle_", "ring_", "pinky_")))
    check("53-bone humanoid rig incl. 30 finger joints", len(BONE_NAMES) == 53 and finger_count == 30,
          f"bones={len(BONE_NAMES)}, finger_joints={finger_count}")
    check("consistent _l/_r lowercase production bone names", all(
        not any(tok.isupper() for tok in b) for b in BONE_NAMES),
          "all bone names lowercase")
    check("standard 15-body physics asset metadata", len(PHYSICS_BODY_SPECS) == 15 and
          all(arm_obj.pose.bones[spec[0]].get("physics") for spec in PHYSICS_BODY_SPECS),
          f"physics_bodies={len(PHYSICS_BODY_SPECS)}")
    sockets = [o for o in bpy.data.objects if o.name.startswith("SOCKET_")]
    check("11 bone-parented SOCKET_* nodes present", len(sockets) == 11 and all(
        o.parent == arm_obj and o.parent_type == "BONE" for o in sockets), f"sockets={len(sockets)}")

    passed = all(c["passed"] for c in checks)
    return {"passed": passed, "checks": checks, "metrics": metrics}


# ---------------------------------------------------------------------------
# Blender rigid-body proxy layout (saved in .blend for artist / physics reference)
# ---------------------------------------------------------------------------
def ragdoll_physics_metadata():
    proxies = []
    for bone, radius, length, mass, parent, swing, twist in PHYSICS_BODY_SPECS:
        proxies.append({
            "bone": bone,
            "collider": "capsule",
            "radius_m": radius,
            "length_m": length,
            "mass_kg": mass,
            "parent": parent,
            "constraint_type": "cone_limit" if parent else "none",
            "swing_limit_deg": list(swing) if swing else None,
            "twist_limit_deg": list(twist) if twist else None,
            "collision_group": "ragdoll_body",
            "disable_collision_with_parent": True,
        })
    return {
        "asset_name": "PHYS_Pedestrian",
        "total_mass_kg": round(sum(p[3] for p in PHYSICS_BODY_SPECS), 2),
        "body_count": len(proxies),
        "proxies": proxies,
        "notes": "Canonical 15-body physics asset contract. The same per-bone metadata is stored as glTF joint `extras.physics`; the .blend also includes a hidden PHYS_Pedestrian_Ragdoll collection with rigid-body capsule proxies and generic constraints (simulation disabled by default).",
    }


def _capsule_mesh(name, radius, length, mat):
    """Small low-poly capsule mesh aligned along local Z."""
    bm = bmesh.new()
    half = max(length * 0.5 - radius, 0.0)
    segs = 10
    # center rings + hemisphere-ish caps
    rings = []
    for z, rr in ((half + radius, 0.001), (half, radius), (-half, radius), (-half - radius, 0.001)):
        ring = []
        for i in range(segs):
            a = 2.0 * math.pi * i / segs
            ring.append(Vector((math.cos(a) * rr, math.sin(a) * rr, z)))
        rings.append(ring)
    add_loft(bm, rings, 0, cap_start=True, cap_end=True)
    bmesh.ops.recalc_face_normals(bm, faces=bm.faces[:])
    mesh = bpy.data.meshes.new(name)
    bm.to_mesh(mesh)
    bm.free()
    mesh.materials.append(mat)
    return mesh


def build_blend_ragdoll_proxies(arm_obj):
    """Create hidden rigid-body capsules + constrained joints in PHYS_Pedestrian_Ragdoll."""
    coll = ensure_collection("PHYS_Pedestrian_Ragdoll")
    coll.hide_render = True
    coll.hide_viewport = True
    if bpy.context.scene.rigidbody_world is None:
        bpy.ops.rigidbody.world_add()
    rbw = bpy.context.scene.rigidbody_world
    rbw.enabled = False
    rbw.substeps_per_frame = 10
    rbw.solver_iterations = 20
    proxy_objs = {}
    mat = make_material("_PHYS_Proxy_Mat", "#c2452d", roughness=0.8)
    for bone, radius, length, mass, parent, swing, twist in PHYSICS_BODY_SPECS:
        mesh = _capsule_mesh(f"PHYS_Ped_{bone}_Mesh", radius, length, mat)
        obj = bpy.data.objects.new(f"PHYS_Ped_{bone}", mesh)
        coll.objects.link(obj)
        rb_head = BONE_REST_HEAD[bone]
        rb_tail = BONE_REST_TAIL[bone]
        direction = rb_tail - rb_head
        obj.location = (rb_head + rb_tail) * 0.5
        obj.rotation_mode = "QUATERNION"
        obj.rotation_quaternion = Vector((0.0, 0.0, 1.0)).rotation_difference(direction.normalized())
        bpy.context.view_layer.objects.active = obj
        bpy.ops.object.select_all(action="DESELECT")
        obj.select_set(True)
        bpy.ops.rigidbody.object_add(type="ACTIVE")
        obj.rigid_body.mass = mass
        obj.rigid_body.collision_shape = "CAPSULE"
        obj.rigid_body.friction = 0.7
        obj.rigid_body.restitution = 0.05
        obj.rigid_body.linear_damping = 0.12
        obj.rigid_body.angular_damping = 0.25
        obj["physics_bone"] = bone
        obj["mass_kg"] = mass
        obj["radius_m"] = radius
        obj["length_m"] = length
        obj["parent_bone"] = parent or ""
        obj.select_set(False)
        proxy_objs[bone] = obj

    # Generic joint constraints between physics bodies (adjacent self-collision disabled).
    for bone, radius, length, mass, parent, swing, twist in PHYSICS_BODY_SPECS:
        if parent is None or parent not in proxy_objs:
            continue
        child_obj = proxy_objs[bone]
        parent_obj = proxy_objs[parent]
        bpy.ops.object.empty_add(location=(BONE_REST_HEAD[bone] + BONE_REST_TAIL[bone]) * 0.5)
        con = bpy.context.object
        con.name = f"PHYS_Con_{parent}_to_{bone}"
        move_to_collection(con, coll)
        con["joint_parent_bone"] = parent
        con["joint_child_bone"] = bone
        if swing:
            con["swing_limit_deg"] = list(swing)
        if twist:
            con["twist_limit_deg"] = list(twist)
        bpy.ops.object.select_all(action="DESELECT")
        con.select_set(True)
        bpy.context.view_layer.objects.active = con
        bpy.ops.rigidbody.constraint_add(type="GENERIC")
        rbc = con.rigid_body_constraint
        rbc.object1 = parent_obj
        rbc.object2 = child_obj
        rbc.disable_collisions = True
        rbc.use_limit_ang_x = True
        rbc.use_limit_ang_y = True
        rbc.use_limit_ang_z = True
        if swing:
            rbc.limit_ang_x_lower = math.radians(swing[0])
            rbc.limit_ang_x_upper = math.radians(swing[1])
        if twist:
            rbc.limit_ang_y_lower = math.radians(twist[0])
            rbc.limit_ang_y_upper = math.radians(twist[1])
            rbc.limit_ang_z_lower = math.radians(-10.0)
            rbc.limit_ang_z_upper = math.radians(10.0)
        con.select_set(False)
    for obj in coll.objects:
        obj.hide_render = True
        obj.hide_set(True)


# ---------------------------------------------------------------------------
# Export / previews
# ---------------------------------------------------------------------------
def reset_rest_pose(arm_obj):
    """Clear active action and restore exact rest pose before export / bind capture."""
    if arm_obj.animation_data is not None:
        arm_obj.animation_data.action = None
    for pb in arm_obj.pose.bones:
        pb.rotation_mode = "QUATERNION"
        pb.rotation_quaternion = (1.0, 0.0, 0.0, 0.0)
        pb.location = (0.0, 0.0, 0.0)
        pb.scale = (1.0, 1.0, 1.0)
    bpy.context.scene.frame_set(0)
    bpy.context.view_layer.update()


def export_glb(arm_obj, parts, sockets=None, path=None, include_animations=True):
    out_path = path or GLB_PATH
    os.makedirs(os.path.dirname(out_path), exist_ok=True)
    bpy.ops.object.select_all(action="DESELECT")
    arm_obj.select_set(True)
    for obj in parts:
        obj.select_set(True)
    for obj in sockets or []:
        obj.select_set(True)
    bpy.context.view_layer.objects.active = arm_obj
    bpy.ops.export_scene.gltf(
        filepath=out_path,
        export_format="GLB",
        use_selection=True,
        export_yup=True,
        export_apply=False,
        export_normals=True,
        export_texcoords=True,
        export_tangents=False,
        export_materials="EXPORT",
        export_image_format="AUTO",
        export_extras=True,
        export_animations=include_animations,
        export_animation_mode="ACTIONS",
        export_nla_strips_merged_animation_name="Animation",
        export_force_sampling=True,
        export_frame_range=False,
        export_anim_slide_to_zero=True,
        export_optimize_animation_size=True,
        export_optimize_animation_keep_anim_armature=False,
        export_reset_pose_bones=True,
        export_skins=True,
        export_def_bones=False,
        export_leaf_bone=False,
        export_anim_single_armature=True,
        export_bake_animation=False,
    )


LOD_DEFS = [
    (1, 0.46, "public/assets/characters/pedestrian_lod1.glb"),
    (2, 0.22, "public/assets/characters/pedestrian_lod2.glb"),
]


def enforce_weights(obj, max_influences=4):
    """Clamp a mesh to glTF's 4 influences/vertex and renormalize weights (for decimated LODs)."""
    groups = obj.vertex_groups
    verts = obj.data.vertices
    kept_per_vertex = []
    fallback_group = groups.find("pelvis")
    if fallback_group < 0 and len(groups):
        fallback_group = 0
    for v in verts:
        items = [(g.group, g.weight) for g in v.groups if g.weight > 1e-6]
        items.sort(key=lambda t: -t[1])
        items = items[:max_influences]
        total = sum(w for _, w in items)
        if total <= 1e-9:
            items = [(fallback_group, 1.0)] if fallback_group >= 0 else []
            total = 1.0
        kept_per_vertex.append([(gi, w / total) for gi, w in items])
    all_indices = list(range(len(verts)))
    for vg in groups:
        vg.remove(all_indices)
    for vi, items in enumerate(kept_per_vertex):
        for gi, w in items:
            groups[gi].add([vi], w, "REPLACE")


def decimate_part_copy(obj, arm_lod, lod_index, ratio, lod_coll):
    """Create a skinned LOD copy of one part using collapse decimation with preserved weights/UVs."""
    src_mesh = obj.data.copy()
    tmp = bpy.data.objects.new("_tmp_decimate_source", src_mesh)
    bpy.context.scene.collection.objects.link(tmp)
    dec = tmp.modifiers.new("Decimate", "DECIMATE")
    dec.decimate_type = "COLLAPSE"
    dec.ratio = ratio
    dec.use_collapse_triangulate = True
    bpy.context.view_layer.objects.active = tmp
    bpy.ops.object.select_all(action="DESELECT")
    tmp.select_set(True)
    bpy.ops.object.modifier_apply(modifier=dec.name)
    tmp.select_set(False)
    mesh = tmp.data
    bpy.data.objects.remove(tmp, do_unlink=True)

    new_name = obj.name.replace("_LOD0", f"_LOD{lod_index}")
    mesh.name = new_name + "_Mesh"
    new_obj = bpy.data.objects.new(new_name, mesh)
    lod_coll.objects.link(new_obj)
    new_obj.parent = arm_lod
    # Mesh copy preserves weight indices; rebuild matching vertex-group names on the new object.
    for vg in obj.vertex_groups:
        new_obj.vertex_groups.new(name=vg.name)
    new_obj["detachable"] = obj.get("detachable", False)
    if obj.get("detach_joint"):
        new_obj["detach_joint"] = obj.get("detach_joint")
    new_obj["part"] = new_name
    new_obj["asset_type"] = "SkeletalMesh"
    new_obj["lod"] = lod_index
    enforce_weights(new_obj, 4)
    mod = new_obj.modifiers.new(name="Armature", type="ARMATURE")
    mod.object = arm_lod
    mod.use_vertex_groups = True
    return new_obj


def _copy_physics_extras_to_armature(arm_lod):
    for bone_name, radius, length, mass, parent_bone, swing, twist in PHYSICS_BODY_SPECS:
        pb = arm_lod.pose.bones.get(bone_name)
        if pb is None:
            continue
        pb["physics"] = arm_obj_physics_extra(radius, length, mass, parent_bone, swing, twist)


def arm_obj_physics_extra(radius, length, mass, parent_bone, swing, twist):
    return {
        "collider": "capsule",
        "radius_m": radius,
        "length_m": length,
        "mass_kg": mass,
        "parent_bone": parent_bone,
        "constraint_type": "cone_limit" if parent_bone else "none",
        "swing_limit_deg": list(swing) if swing else None,
        "twist_limit_deg": list(twist) if twist else None,
        "collision_group": "ragdoll_body",
        "disable_collision_with_parent": True,
    }


def export_lod_assets(arm_obj, parts, sockets, actions):
    """Export LOD1 (~46%) and LOD2 (~22%) GLBs sharing the same skeleton, sockets, atlas & clips."""
    results = []
    orig_arm_name = arm_obj.name
    orig_socket_names = [(o, o.name) for o in sockets]
    for lod_index, ratio, rel_path in LOD_DEFS:
        lod_coll = ensure_collection(f"_LOD{lod_index}_BUILD")
        # Temporarily free production node names so the LOD file uses the exact same names.
        arm_obj.name = "_SRC_SKEL_Pedestrian"
        for i, (sock, _name) in enumerate(orig_socket_names):
            sock.name = f"_SRC_SOCKET_{i}"

        arm_lod = arm_obj.copy()
        arm_lod.data = arm_obj.data.copy()
        arm_lod.name = "SKEL_Pedestrian"
        arm_lod.data.name = "SKEL_Pedestrian_Data"
        lod_coll.objects.link(arm_lod)
        arm_lod.animation_data_clear()
        ad = arm_lod.animation_data_create()
        for action_name, _first, _last, _looped, _desc in ACTION_DEFS:
            act = actions[action_name]
            ad.action = act
            try:
                if len(act.slots):
                    ad.action_slot = act.slots[0]
            except Exception:
                pass
        _copy_physics_extras_to_armature(arm_lod)

        lod_parts = [decimate_part_copy(obj, arm_lod, lod_index, ratio, lod_coll) for obj in parts]

        lod_sockets = []
        for sock, orig_name in orig_socket_names:
            dup = sock.copy()
            dup.name = orig_name  # originals temporarily carry _SRC_ names, so exact SOCKET_* names are free
            lod_coll.objects.link(dup)
            dup.parent = arm_lod
            dup.parent_type = "BONE"
            dup.parent_bone = sock.parent_bone
            dup.matrix_world = sock.matrix_world.copy()
            lod_sockets.append(dup)

        reset_rest_pose(arm_lod)
        abs_path = os.path.join(ROOT_DIR, rel_path)
        export_glb(arm_lod, lod_parts, lod_sockets, abs_path, include_animations=True)

        tris = 0
        verts = 0
        for obj in lod_parts:
            obj.data.calc_loop_triangles()
            tris += len(obj.data.loop_triangles)
            verts += len(obj.data.vertices)
        results.append({
            "lod": lod_index,
            "file": rel_path,
            "ratio": ratio,
            "triangles": tris,
            "vertices": verts,
            "parts": [o.name for o in lod_parts],
            "animations": [a[0] for a in ACTION_DEFS],
        })

        # Cleanup temporary LOD build
        for obj in [arm_lod] + lod_parts + lod_sockets:
            bpy.data.objects.remove(obj, do_unlink=True)
        arm_obj.name = orig_arm_name
        for sock, name in orig_socket_names:
            sock.name = name
        # remove temp collection if empty
        if lod_coll.users == 0:
            bpy.data.collections.remove(lod_coll)
        else:
            for obj in list(lod_coll.objects):
                bpy.data.objects.remove(obj, do_unlink=True)
            bpy.data.collections.remove(lod_coll)
    return results


def setup_preview_studio():
    scene = bpy.context.scene
    scene.render.engine = "CYCLES"
    scene.cycles.device = "CPU"
    scene.cycles.samples = 18
    scene.cycles.use_denoising = False
    scene.cycles.max_bounces = 3
    scene.cycles.diffuse_bounces = 2
    scene.cycles.glossy_bounces = 2
    scene.render.resolution_x = 900
    scene.render.resolution_y = 900
    scene.render.resolution_percentage = 100
    scene.render.image_settings.file_format = "JPEG"
    scene.render.image_settings.quality = 90
    try:
        scene.view_settings.view_transform = "AgX"
    except Exception:
        pass
    scene.view_settings.exposure = 0.15

    world = bpy.data.worlds.new("_ped_preview_world")
    scene.world = world
    bg = world.node_tree.nodes.get("Background")
    if bg:
        bg.inputs["Color"].default_value = (0.12, 0.135, 0.16, 1.0)
        bg.inputs["Strength"].default_value = 0.9

    studio_objs = []
    bpy.ops.mesh.primitive_plane_add(size=20.0, location=(0.0, 0.0, 0.0))
    ground = bpy.context.active_object
    ground.name = "_ped_preview_ground"
    ground.data.materials.append(make_material("_ped_preview_ground_mat", "#3d4248", roughness=0.78))
    studio_objs.append(ground)

    lights = [
        ("_ped_key", (3.2, -4.2, 3.6), (1.0, 0.96, 0.90), 480.0, 3.0),
        ("_ped_fill", (-4.0, -2.6, 2.2), (0.80, 0.88, 1.0), 240.0, 4.0),
        ("_ped_rim", (-1.4, 4.2, 3.1), (0.95, 0.97, 1.0), 420.0, 3.5),
    ]
    for name, loc, color, energy, size in lights:
        ld = bpy.data.lights.new(name=name, type="AREA")
        ld.color = color
        ld.energy = energy
        ld.size = size
        lo = bpy.data.objects.new(name, ld)
        lo.location = loc
        direction = Vector((0.0, 0.0, 0.95)) - lo.location
        lo.rotation_euler = direction.to_track_quat("-Z", "Y").to_euler()
        scene.collection.objects.link(lo)
        studio_objs.append(lo)

    cam_data = bpy.data.cameras.new("_ped_preview_cam")
    cam_obj = bpy.data.objects.new("_ped_preview_cam", cam_data)
    scene.collection.objects.link(cam_obj)
    scene.camera = cam_obj
    return studio_objs, ground, cam_obj


def aim_camera(cam_obj, loc, target, lens=50.0, ortho=False, ortho_scale=2.2):
    cam_obj.location = Vector(loc)
    direction = Vector(target) - Vector(loc)
    cam_obj.rotation_euler = direction.to_track_quat("-Z", "Y").to_euler()
    if ortho:
        cam_obj.data.type = "ORTHO"
        cam_obj.data.ortho_scale = ortho_scale
    else:
        cam_obj.data.type = "PERSP"
        cam_obj.data.lens = lens


def hide_ragdoll_proxies_for_render():
    for obj in bpy.data.collections.get("PHYS_Pedestrian_Ragdoll", bpy.data.collections.new("_empty")).objects:
        obj.hide_render = True


def render_previews(arm_obj, parts, actions, mats):
    os.makedirs(PREVIEW_DIR, exist_ok=True)
    scene = bpy.context.scene
    # Remove any existing preview objects from prior render calls
    studio_objs, ground, cam_obj = setup_preview_studio()
    hide_ragdoll_proxies_for_render()
    ad = arm_obj.animation_data
    rendered = []

    def render_to(fname, loc, target, lens=50.0, ortho=False, ortho_scale=2.2, res=(900, 900)):
        scene.render.resolution_x, scene.render.resolution_y = res
        aim_camera(cam_obj, loc, target, lens=lens, ortho=ortho, ortho_scale=ortho_scale)
        scene.render.filepath = os.path.join(PREVIEW_DIR, fname)
        bpy.ops.render.render(write_still=True)
        rendered.append(fname)

    # 1. Standing turnaround (A-pose rest)
    reset_rest_pose(arm_obj)
    ground.location.z = 0.0
    render_to("01_standing_front_34.jpg", (1.85, -2.75, 1.48), (0.0, 0.0, 0.90), lens=50.0)
    render_to("02_standing_side.jpg", (3.7, 0.0, 1.15), (0.0, 0.0, 0.90), lens=54.0)
    render_to("03_head_closeup.jpg", (0.34, -0.78, 1.72), (0.0, -0.01, 1.66), lens=68.0, res=(900, 900))

    # 2. Removable parts exploded layout (A-pose rest, side/front 3/4)
    reset_rest_pose(arm_obj)
    explode_offsets = {
        "SK_Ped_Head_LOD0": Vector((0.0, 0.0, 0.46)),
        "SK_Ped_Arm_L_LOD0": Vector((0.42, 0.0, 0.12)),
        "SK_Ped_Arm_R_LOD0": Vector((-0.42, 0.0, 0.12)),
        "SK_Ped_Leg_L_LOD0": Vector((0.34, 0.0, 0.0)),
        "SK_Ped_Leg_R_LOD0": Vector((-0.34, 0.0, 0.0)),
    }
    saved_locs = {}
    for obj in parts:
        if obj.name in explode_offsets:
            saved_locs[obj.name] = obj.location.copy()
            obj.location = obj.location + explode_offsets[obj.name]
    render_to("04_detachable_parts_exploded.jpg", (1.2, -5.6, 2.15), (0.0, 0.0, 1.20), lens=45.0, res=(1200, 900))
    for obj in parts:
        if obj.name in saved_locs:
            obj.location = saved_locs[obj.name]

    # 3. Action contact sheet source renders
    action_frames = [
        ("Idle", 21, "Idle"),
        ("Walk", 9, "Walk"),
        ("Run", 6, "Run"),
        ("EnterCar", 43, "EnterCar"),
        ("SitCar", 1, "SitCar"),
        ("SteerCar", 19, "SteerCar"),
        ("SteerCar", 56, "SteerCar"),
        ("ExitCar", 25, "ExitCar"),
        ("Ragdoll", 34, "Ragdoll"),
    ]
    for idx, (act_name, frame, label) in enumerate(action_frames, start=1):
        set_action_frame(arm_obj, actions[act_name], frame)
        if act_name == "Ragdoll":
            ground.location.z = 0.0
        render_to(f"_tmp_action_{idx:02d}_{act_name}_{frame}.jpg", (1.6, -2.4, 1.45), (0.0, 0.0, 0.95), lens=48.0, res=(520, 640))

    # 4. Car-fit previews: load hero GLB, open driver door, place character in SitCar / SteerCar
    car_path = os.path.join(ROOT_DIR, "public", "assets", "cars", "sports_coupe_hero.glb")
    car_objs = []
    if os.path.exists(car_path):
        before = set(bpy.data.objects)
        bpy.ops.import_scene.gltf(filepath=car_path)
        car_objs = [o for o in bpy.data.objects if o not in before]
        # Blender's glTF importer converts to Z-up; align the car-local steering pivot exactly
        # with our character's car-local frame.
        sw_pivot = bpy.data.objects.get("steering_wheel_pivot")
        align_delta = Vector((0.0, 0.0, 0.0))
        if sw_pivot:
            expected = g2b(CAR_STEER_PIVOT)
            align_delta = sw_pivot.matrix_world.translation - expected
            for o in car_objs:
                if o.parent is None:
                    o.location = o.location - align_delta
        bpy.context.view_layer.update()
        # Instantiate the shared wheel/caliper templates at the 4 anchor empties for the preview
        wheel_tmpl = bpy.data.objects.get("wheel_spin_template")
        caliper_tmpl = bpy.data.objects.get("brake_caliper_template")
        if wheel_tmpl and caliper_tmpl:
            wheel_tmpl.hide_render = True
            caliper_tmpl.hide_render = True
            for anchor_name in ("wheel_anchor_FL", "wheel_anchor_FR", "wheel_anchor_RL", "wheel_anchor_RR"):
                anchor = bpy.data.objects.get(anchor_name)
                if not anchor:
                    continue
                pos = anchor.matrix_world.translation.copy()
                rot_z = math.pi if pos.x < 0.0 else 0.0
                for tmpl, label in ((wheel_tmpl, "wheel"), (caliper_tmpl, "caliper")):
                    copy = tmpl.copy()
                    copy.name = f"_preview_{label}_{anchor_name}"
                    copy.hide_render = False
                    scene.collection.objects.link(copy)
                    copy.matrix_world = Matrix.Translation(pos) @ Matrix.Rotation(rot_z, 4, "Z")
                    car_objs.append(copy)
        # Open driver-side door (asset door_L, -X side) around its world-space front hinge
        door = bpy.data.objects.get("door_L")
        if door:
            door_pivot = g2b((-0.86, 0.56, 0.72)) - align_delta
            door.matrix_world = (
                Matrix.Translation(door_pivot)
                @ Matrix.Rotation(math.radians(70.0), 4, "Z")
                @ Matrix.Translation(-door_pivot)
                @ door.matrix_world
            )
        # Hide the car's glass panes in Cycles preview captures so the interior fit is clearly visible
        # (and the opened frameless door glass does not project as a noisy pane above the roofline).
        for o in car_objs:
            if o.name.startswith("window_"):
                o.hide_render = True
        bpy.context.view_layer.update()
        ground.location.z = -0.002
        set_action_frame(arm_obj, actions["SitCar"], 1)
        render_to("05_sit_in_coupe_side.jpg", (-4.2, -1.1, 1.65), (-0.35, -0.15, 0.86), lens=52.0, res=(1200, 800))
        render_to("06_sit_in_coupe_three_quarter.jpg", (-3.1, -3.4, 1.8), (-0.35, -0.1, 0.82), lens=52.0, res=(1200, 800))
        set_action_frame(arm_obj, actions["SteerCar"], 19)
        render_to("07_steer_in_coupe.jpg", (-1.9, -2.4, 1.35), (-0.36, -0.45, 0.9), lens=62.0, res=(1200, 800))
        set_action_frame(arm_obj, actions["EnterCar"], 43)
        render_to("11_enter_car_door_open.jpg", (-3.2, 2.2, 1.75), (-0.45, -0.15, 0.82), lens=48.0, res=(1200, 800))
        set_action_frame(arm_obj, actions["ExitCar"], 25)
        render_to("12_exit_car_door_open.jpg", (-3.2, 2.2, 1.75), (-0.45, -0.15, 0.82), lens=48.0, res=(1200, 800))
        for o in car_objs:
            bpy.data.objects.remove(o, do_unlink=True)
        ground.location.z = 0.0

    # 5. Ragdoll lying preview
    set_action_frame(arm_obj, actions["Ragdoll"], 46)
    render_to("08_ragdoll_ground.jpg", (1.7, -2.8, 1.5), (0.0, 0.95, 0.2), lens=45.0, res=(1000, 700))

    # 6. LOD chain preview: LOD0 (left), LOD1 (center), LOD2 (right) in A-pose rest
    lod_imported = []
    try:
        reset_rest_pose(arm_obj)
        arm_obj.location.x = -1.55
        for lod_level, offset_x, rel in ((1, 0.0, "public/assets/characters/pedestrian_lod1.glb"),
                                         (2, 1.55, "public/assets/characters/pedestrian_lod2.glb")):
            before = set(bpy.data.objects)
            bpy.ops.import_scene.gltf(filepath=os.path.join(ROOT_DIR, rel))
            new_objs = [o for o in bpy.data.objects if o not in before]
            lod_imported.extend(new_objs)
            roots = [o for o in new_objs if o.parent is None]
            for r in roots:
                r.location.x = offset_x
            for o in new_objs:
                if o.type == "ARMATURE" and o.animation_data:
                    o.animation_data.action = None
                    for pb in o.pose.bones:
                        pb.rotation_mode = "QUATERNION"
                        pb.rotation_quaternion = (1.0, 0.0, 0.0, 0.0)
                        pb.location = (0.0, 0.0, 0.0)
        bpy.context.view_layer.update()
        render_to("10_lod_chain_rest.jpg", (0.25, -6.2, 1.75), (0.0, 0.0, 0.92), lens=45.0, res=(1500, 900))
    finally:
        arm_obj.location.x = 0.0
        for o in lod_imported:
            if o.name in bpy.data.objects:
                bpy.data.objects.remove(o, do_unlink=True)
        bpy.context.view_layer.update()

    # Cleanup preview-only objects
    ad.action = actions["SitCar"]
    set_action_frame(arm_obj, actions["SitCar"], 1)
    for o in studio_objs + [cam_obj]:
        bpy.data.objects.remove(o, do_unlink=True)
    if scene.world and scene.world.name == "_ped_preview_world":
        bpy.data.worlds.remove(scene.world)
    return rendered


ACTION_SHEET_LABELS = ["Idle (f21)", "Walk (f9)", "Run (f6)", "EnterCar (f43)",
                       "SitCar (f1)", "SteerCar (f19)", "SteerCar (f56)", "ExitCar (f25)", "Ragdoll (f34)"]


def _compose_sheet_with_pil(preview_dir, tmp_files, out_path):
    from PIL import Image, ImageDraw, ImageFont
    cols, rows = 3, 3
    cell_w, cell_h = 520, 640
    pad, header = 10, 42
    sheet = Image.new("RGB", (cols * cell_w + (cols + 1) * pad, rows * (cell_h + header) + (rows + 1) * pad), (24, 27, 32))
    draw = ImageDraw.Draw(sheet)
    try:
        font = ImageFont.truetype("/System/Library/Fonts/Supplemental/Arial.ttf", 24)
    except Exception:
        font = ImageFont.load_default()
    for idx, fname in enumerate(tmp_files[:cols * rows]):
        img = Image.open(os.path.join(preview_dir, fname)).convert("RGB").resize((cell_w, cell_h))
        r, c = divmod(idx, cols)
        x = pad + c * (cell_w + pad)
        y = pad + r * (cell_h + header + pad)
        sheet.paste(img, (x, y + header))
        draw.text((x + 10, y + 8), ACTION_SHEET_LABELS[idx] if idx < len(ACTION_SHEET_LABELS) else fname,
                  fill=(235, 238, 242), font=font)
    sheet.save(out_path, quality=90)
    return True


def combine_action_sheet():
    """Compose temporary action renders into a labeled contact sheet (Pillow, or external python3)."""
    tmp_files = sorted(f for f in os.listdir(PREVIEW_DIR) if f.startswith("_tmp_action_") and f.endswith(".jpg"))
    if not tmp_files:
        return False
    out_path = os.path.join(PREVIEW_DIR, "09_action_sheet.jpg")
    done = False
    try:
        done = _compose_sheet_with_pil(PREVIEW_DIR, tmp_files, out_path)
    except Exception:
        done = False
    if not done:
        # Blender's bundled Python normally has no Pillow; try the system python3 before giving up.
        try:
            import shutil
            import subprocess
            py = shutil.which("python3")
            if py:
                code = (
                    "import os,sys\n"
                    "from PIL import Image,ImageDraw,ImageFont\n"
                    "d=sys.argv[1]; files=sorted(f for f in os.listdir(d) if f.startswith('_tmp_action_') and f.endswith('.jpg'))\n"
                    "labels=" + repr(ACTION_SHEET_LABELS) + "\n"
                    "cols,rows=3,3; cw,ch,pad,hd=520,640,10,42\n"
                    "sheet=Image.new('RGB',(cols*cw+(cols+1)*pad,rows*(ch+hd)+(rows+1)*pad),(24,27,32)); dr=ImageDraw.Draw(sheet)\n"
                    "try: font=ImageFont.truetype('/System/Library/Fonts/Supplemental/Arial.ttf',24)\n"
                    "except Exception: font=ImageFont.load_default()\n"
                    "for i,f in enumerate(files[:cols*rows]):\n"
                    " im=Image.open(os.path.join(d,f)).convert('RGB').resize((cw,ch)); r,c=divmod(i,cols); x=pad+c*(cw+pad); y=pad+r*(ch+hd+pad)\n"
                    " sheet.paste(im,(x,y+hd)); dr.text((x+10,y+8),labels[i] if i<len(labels) else f,fill=(235,238,242),font=font)\n"
                    "sheet.save(os.path.join(d,'09_action_sheet.jpg'), quality=90)\n"
                )
                res = subprocess.run([py, "-c", code, PREVIEW_DIR], check=False)
                done = res.returncode == 0 and os.path.exists(out_path)
        except Exception:
            done = False
    if done:
        for fname in tmp_files:
            try:
                os.remove(os.path.join(PREVIEW_DIR, fname))
            except OSError:
                pass
    return done


# ---------------------------------------------------------------------------
# Main
# ---------------------------------------------------------------------------
def main():
    os.makedirs(CHAR_DIR, exist_ok=True)
    os.makedirs(OUTPUT_DIR, exist_ok=True)
    clear_scene()
    mats, mats_ordered = create_materials()
    arm_obj = build_armature()
    sockets = build_sockets(arm_obj)

    parts = [
        build_body(arm_obj, mats, mats_ordered),
        build_head(arm_obj, mats, mats_ordered),
        build_arm("L", arm_obj, mats, mats_ordered),
        build_arm("R", arm_obj, mats, mats_ordered),
        build_leg("L", arm_obj, mats, mats_ordered),
        build_leg("R", arm_obj, mats, mats_ordered),
    ]

    actions, action_diag = create_actions(arm_obj)
    validation = validate_asset(arm_obj, parts, actions, action_diag)
    for check in validation["checks"]:
        status = "PASS" if check["passed"] else "FAIL"
        print(f"[pedestrian] {status}: {check['name']} ({check['detail']})")

    # Export from exact rest pose (A-pose / bind pose); actions stay data-only.
    reset_rest_pose(arm_obj)
    export_glb(arm_obj, parts, sockets, GLB_PATH, include_animations=True)
    lod_meta = export_lod_assets(arm_obj, parts, sockets, actions)
    for lod in lod_meta:
        print(f"[pedestrian] LOD{lod['lod']}: {lod['file']} ({lod['triangles']} tris, {lod['vertices']} verts)")

    if SAVE_BLEND:
        build_blend_ragdoll_proxies(arm_obj)
        reset_rest_pose(arm_obj)
        bpy.ops.wm.save_as_mainfile(filepath=BLEND_PATH)
        # Hide proxy collection in saves after adding; hide state persists.
        # Re-save after hiding flags (blend save already includes them).
        print(f"[pedestrian] Saved editable Blender source: {BLEND_PATH}")

    if RENDER_PREVIEWS:
        render_previews(arm_obj, parts, actions, mats)
        combine_action_sheet()

    # Recompute validation metrics after previews reset state? Metrics already captured.
    metrics = validation["metrics"]
    used_materials = sorted({m.name for obj in parts for m in obj.data.materials if m is not None})
    action_meta = []
    for name, first, last, looped, desc in ACTION_DEFS:
        span = last - first
        action_meta.append({
            "name": name,
            "start_frame": first,
            "end_frame": last,
            "fps": FPS,
            "duration_s": round(span / FPS, 4),
            "loop": looped,
            "description": desc,
            "ik_clamped_frames": action_diag[name]["clamped_frame_count"],
        })

    bones_gltf = []
    for name in BONE_NAMES:
        bones_gltf.append({
            "name": name,
            "parent": BONE_PARENT[name],
            "head_gltf": [round(v, 4) for v in b2g(BONE_REST_HEAD[name])],
            "tail_gltf": [round(v, 4) for v in b2g(BONE_REST_TAIL[name])],
        })
    spec = {
        "asset": "pedestrian_gta4",
        "blender_version": bpy.app.version_string,
        "coordinate_system": {
            "source_blender": "-Y forward, +Z up, +X = character left",
            "exported_gltf": "+Z forward, +Y up, +X = character left; rig origin at feet, ground Y = 0",
            "car_local_space": "glTF car-local coordinates matching sports_coupe_hero.glb mesh space",
        },
        "files": {
            "glb": "public/assets/characters/pedestrian_hero.glb",
            "lod1_glb": "public/assets/characters/pedestrian_lod1.glb",
            "lod2_glb": "public/assets/characters/pedestrian_lod2.glb",
            "blend": "output/pedestrian_hero.blend",
            "spec": "output/pedestrian_spec.json",
            "textures": ["output/textures/T_Ped_Atlas_BC.png", "output/textures/T_Ped_Atlas_ORM.png"],
            "previews": "output/previews/pedestrian/",
        },
        "rig_conventions": {
            "rig_profile": RIG_PROFILE,
            "rest_pose": "A-pose",
            "rest_arm_abduction_deg": metrics.get("rest_abduction_deg"),
            "units": "meters",
            "up_axis": "+Y",
            "forward_axis": "+Z",
            "side_suffix": "_l/_r",
            "bone_naming": "UE5 Mannequin-compatible lowercase tokens (pelvis, spine_01..03, neck_01, head, clavicle_l, upperarm_l, lowerarm_l, hand_l, thigh_l, calf_l, foot_l, ball_l, 3-joint fingers)",
            "root_bone": "root at world origin with identity glTF rest transform; in-place locomotion",
            "deform_only_skeleton": True,
            "finger_joints_per_hand": 15,
            "physics_asset": "PHYS_Pedestrian",
            "material_slots": MATERIAL_SLOT_COUNT,
            "texture_atlas": "T_Ped_Atlas (4x4 swatch atlas; BC + ORM channel-packed)",
            "single_sided": True,
            "animation_fps": FPS,
            "lod_count": 1 + len(lod_meta),
        },
        "budgets": {
            "triangles": metrics["total_triangles"],
            "vertices": metrics["total_vertices"],
            "materials": MATERIAL_SLOT_COUNT,
            "material_channels": len(MAT_DEFS),
            "bones": len(BONE_NAMES),
            "max_triangles": 9000,
            "max_bones": 64,
            "max_lod1_triangle_ratio": 0.55,
            "max_lod2_triangle_ratio": 0.30,
        },
        "materials": used_materials,
        "atlas": {
            "material": MATERIAL_NAME,
            "grid": [ATLAS_GRID, ATLAS_GRID],
            "resolution": [ATLAS_SIZE, ATLAS_SIZE],
            "base_color": "output/textures/T_Ped_Atlas_BC.png",
            "orm": "output/textures/T_Ped_Atlas_ORM.png",
            "channel_packing": "ORM (R=AO/G=Roughness/B=Metallic)",
            "swatches": [{"channel": idx, "name": name, "srgb": hexc, "roughness": rough, "metallic": metal}
                         for idx, (name, hexc, rough, metal) in enumerate(MAT_DEFS)],
        },
        "sockets": [
            {"name": name, "bone": bone_name, "role": role,
             "rest_position_gltf": b2g_tuple(Vector(world_pos))}
            for name, bone_name, world_pos, role in SOCKET_SPECS
        ],
        "lod_assets": [
            {"lod": 0, "file": "public/assets/characters/pedestrian_hero.glb",
             "triangles": metrics["total_triangles"], "vertices": metrics["total_vertices"],
             "parts": [p["name"] for p in metrics["parts"]], "animations": [a[0] for a in ACTION_DEFS]},
        ] + lod_meta,
        "bones": bones_gltf,
        "parts": metrics["parts"],
        "actions": action_meta,
        "detachable_parts": [
            {"node": p["name"], "joint": p["detach_joint"]}
            for p in metrics["parts"] if p["detachable"]
        ],
        "driver_fit": {
            "source_asset": "public/assets/cars/sports_coupe_hero.glb",
            "steering_wheel_pivot_gltf": [round(v, 4) for v in CAR_STEER_PIVOT],
            "steering_wheel_radius_m": CAR_STEER_RADIUS,
            "steering_column_axis_gltf": [0.0, 0.3746, -0.9272],
            "steering_max_deg": STEER_MAX_DEG,
            "steering_hand_outward_clearance_m": STEER_HAND_OUTWARD_CLEARANCE,
            "steering_hand_palm_along_m": STEER_HAND_PALM_ALONG,
            "seat_cushion_top_y_m": CAR_SEAT_CUSHION_TOP_Y,
            "floor_top_y_m": CAR_FLOOR_TOP_Y,
            "roof_interior_min_y_m": CAR_ROOF_INTERIOR_MIN_Y,
            "driver_root_gltf": list(DRIVER_ROOT_GLTF),
            "outside_root_gltf": list(OUTSIDE_ROOT_GLTF),
            "outside_yaw_deg": OUTSIDE_YAW_DEG,
            "entry_door_side": "negative-X (asset door_L)",
            "door_handle_gltf": [round(v, 4) for v in CAR_DOOR_HANDLE],
            "seated_frame_1": metrics["sit_frame_1"],
            "steering_grip": metrics["steer_grip"],
            "transitions": metrics["transitions"],
            "ragdoll_end": metrics["ragdoll_end"],
        },
        "ragdoll_physics": ragdoll_physics_metadata(),
        "rest_bounds_gltf": metrics["rest_bounds_gltf"],
        "validation": {
            "passed": validation["passed"],
            "checks": validation["checks"],
            "ik_clamped_frame_count": metrics["ik_clamped_frame_count"],
        },
        "action_diagnostics": action_diag,
    }
    with open(SPEC_PATH, "w", encoding="utf-8") as f:
        json.dump(spec, f, indent=2)

    print(f"[pedestrian] GLB: {GLB_PATH} ({metrics['total_triangles']} tris, {metrics['total_vertices']} verts, {len(BONE_NAMES)} bones, {MATERIAL_SLOT_COUNT} material)")
    print(f"[pedestrian] Spec: {SPEC_PATH}")
    print(f"[pedestrian] Validation passed: {validation['passed']}")


if __name__ == "__main__":
    main()
