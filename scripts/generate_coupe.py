"""
Procedural GTA IV-era Sports Coupe Generator (BMW E92 M3 / Sentinel proportions)
Runs headlessly in Blender 4.x / 5.x:
    /Applications/Blender.app/Contents/MacOS/Blender --background --python scripts/generate_coupe.py

Outputs:
    output/sports_coupe_hero.glb   (~12k-18k tris, separate wheel/caliper templates + anchors)
    output/sports_coupe_lod.glb    (~1.5k-2.2k tris, merged static wheels, closed underbody)
    output/car_spec.json           (bounds, vertex/tri counts, materials, anchors)
    output/previews/01..08_*.png   (8 studio inspection renders, 1280x720)

Coordinate Contract:
    Model space (Blender): -Y forward, +Z up, X symmetric around 0, tyres touch Z = 0.
    glTF export (export_yup=True): +Z forward, +Y up, X symmetric around 0, tyres touch Y = 0.
    Anchor convention (documented in car_spec.json):
        FL: (-0.78, 0.34, +1.38) in glTF  -> (-0.78, -1.38, 0.34) in Blender
        FR: (+0.78, 0.34, +1.38) in glTF  -> (+0.78, -1.38, 0.34) in Blender
        RL: (-0.78, 0.34, -1.38) in glTF  -> (-0.78, +1.38, 0.34) in Blender
        RR: (+0.78, 0.34, -1.38) in glTF  -> (+0.78, +1.38, 0.34) in Blender
"""

import json
import math
import os
import sys

import bmesh
import bpy
from mathutils import Euler, Matrix, Vector

# ---------------------------------------------------------------------------
# Paths & exact vehicle constants (meters)
# ---------------------------------------------------------------------------
SCRIPT_DIR = os.path.dirname(os.path.abspath(__file__))
PROJECT_ROOT = os.path.abspath(os.path.join(SCRIPT_DIR, ".."))
OUTPUT_DIR = os.path.join(PROJECT_ROOT, "output")
PREVIEW_DIR = os.path.join(OUTPUT_DIR, "previews")

CAR_LENGTH = 4.62          # Y from -2.31 (front) to +2.31 (rear)
HALF_LEN = CAR_LENGTH * 0.5
CAR_WIDTH = 1.86           # X from -0.93 to +0.93 (excl. mirrors)
HALF_WID = CAR_WIDTH * 0.5
CAR_HEIGHT = 1.38          # Z from 0.00 to 1.38

WHEELBASE = 2.76
FRONT_AXLE_Y = -1.38       # Blender -Y forward
REAR_AXLE_Y = 1.38
TRACK_HALF = 0.78          # X = +-0.78 (1.56 m track width)

TYRE_RADIUS = 0.34         # 0.68 m diameter
TYRE_WIDTH = 0.25          # 0.25 m wide
RIM_RADIUS = 0.24          # 0.48 m (~19-inch alloy)
ROTOR_RADIUS = 0.175
WHEEL_CENTER_Z = TYRE_RADIUS
ARCH_CLEARANCE = 0.06
ARCH_RADIUS = TYRE_RADIUS + ARCH_CLEARANCE  # 0.40 m

GROUND_CLEARANCE = 0.165   # sill / floorpan bottom above Z = 0

WHEEL_ANCHORS_BLENDER = {
    "wheel_anchor_FL": (-TRACK_HALF, FRONT_AXLE_Y, WHEEL_CENTER_Z),
    "wheel_anchor_FR": (TRACK_HALF, FRONT_AXLE_Y, WHEEL_CENTER_Z),
    "wheel_anchor_RL": (-TRACK_HALF, REAR_AXLE_Y, WHEEL_CENTER_Z),
    "wheel_anchor_RR": (TRACK_HALF, REAR_AXLE_Y, WHEEL_CENTER_Z),
}

ALLOWED_MATERIALS = [
    "body_paint",
    "glass_tinted",
    "glass_clear_lens",
    "interior_dark",
    "dark_trim",
    "chrome_metal",
    "underbody_matte",
    "headlight_FL",
    "headlight_FR",
    "taillight_RL",
    "taillight_RR",
    "tyre_rubber",
    "alloy_rim",
    "brake_rotor",
    "brake_caliper",
    "mirror_glass",
]

RENDER_PREVIEWS = "--no-previews" not in sys.argv


# ---------------------------------------------------------------------------
# Math / interpolation helpers
# ---------------------------------------------------------------------------
def clamp(v, lo, hi):
    return max(lo, min(hi, v))


def lerp(a, b, t):
    return a + (b - a) * t


def smoothstep(edge0, edge1, x):
    if edge1 == edge0:
        return 0.0
    t = clamp((x - edge0) / (edge1 - edge0), 0.0, 1.0)
    return t * t * (3.0 - 2.0 * t)


def catmull_eval(pts, x):
    """Smooth piecewise Catmull-Rom interpolation over sorted (x, y) control points."""
    if x <= pts[0][0]:
        return pts[0][1]
    if x >= pts[-1][0]:
        return pts[-1][1]
    for i in range(len(pts) - 1):
        x0, y0 = pts[i]
        x1, y1 = pts[i + 1]
        if x0 <= x <= x1:
            t = (x - x0) / max(x1 - x0, 1e-8)
            p_m1 = pts[max(i - 1, 0)][1]
            p_p2 = pts[min(i + 2, len(pts) - 1)][1]
            t2 = t * t
            t3 = t2 * t
            return 0.5 * (
                (2.0 * y0)
                + (-p_m1 + y1) * t
                + (2.0 * p_m1 - 5.0 * y0 + 4.0 * y1 - p_p2) * t2
                + (-p_m1 + 3.0 * y0 - 3.0 * y1 + p_p2) * t3
            )
    return pts[-1][1]


def arch_cutout_z(y):
    """Returns circular wheel-arch bottom height if y lies inside front or rear arch."""
    for ay in (FRONT_AXLE_Y, REAR_AXLE_Y):
        dy = y - ay
        if abs(dy) < ARCH_RADIUS:
            return WHEEL_CENTER_Z + math.sqrt(max(ARCH_RADIUS * ARCH_RADIUS - dy * dy, 0.0))
    return None


def fender_flare_x(y):
    """Muscular E92 M3 flared fender bulge extruded ~0.04m outward around all 4 wheel arches."""
    flare = 0.0
    for ay, amp, span in ((FRONT_AXLE_Y, 0.055, 0.56), (REAR_AXLE_Y, 0.068, 0.62)):
        d = abs(y - ay)
        if d < span:
            t = 1.0 - d / span
            flare = max(flare, amp * (t * t * (3.0 - 2.0 * t)))
    return flare


# ---------------------------------------------------------------------------
# Body profile control curves (Blender Y: -2.29..+2.29 main body, trim/lips to ±2.31)
# ---------------------------------------------------------------------------
PLAN_WIDTH_PTS = [
    (-2.29, 0.62),
    (-2.20, 0.74),
    (-2.05, 0.84),
    (-1.82, 0.88),
    (-1.38, 0.882),
    (-0.90, 0.875),
    (-0.35, 0.872),
    (0.35, 0.875),
    (0.90, 0.880),
    (1.38, 0.886),
    (1.88, 0.865),
    (2.12, 0.805),
    (2.24, 0.71),
    (2.29, 0.58),
]

BELT_Z_PTS = [
    (-2.29, 0.56),
    (-2.16, 0.64),
    (-1.94, 0.735),
    (-1.60, 0.812),
    (-1.20, 0.855),
    (-0.80, 0.885),
    (-0.20, 0.905),
    (0.60, 0.935),
    (1.30, 0.965),
    (1.82, 0.958),
    (2.10, 0.925),
    (2.24, 0.845),
    (2.29, 0.74),
]

CENTER_DECK_Z_PTS = [
    (-2.29, 0.555),
    (-2.18, 0.645),
    (-1.96, 0.745),
    (-1.64, 0.828),
    (-1.25, 0.876),
    (-0.82, 0.905),
    (-0.70, 0.905),
    (1.52, 0.965),
    (1.78, 0.975),
    (2.06, 0.962),
    (2.20, 0.940),  # integrated M lip spoiler kick
    (2.26, 0.865),
    (2.29, 0.755),
]

ROOF_CENTER_Z_PTS = [
    (-0.79, 0.902),
    (-0.62, 1.015),
    (-0.36, 1.195),
    (-0.10, 1.325),
    (0.16, 1.372),
    (0.42, 1.380),  # exact 1.38m crown
    (0.68, 1.365),
    (0.94, 1.318),
    (1.18, 1.225),
    (1.42, 1.100),
    (1.64, 0.975),
]

ROOF_HALF_W_PTS = [
    (-0.79, 0.772),
    (-0.55, 0.718),
    (-0.22, 0.655),
    (0.12, 0.622),
    (0.46, 0.618),
    (0.82, 0.630),
    (1.14, 0.665),
    (1.42, 0.715),
    (1.64, 0.750),
]

BOTTOM_Z_PTS = [
    (-2.29, 0.175),
    (-2.12, 0.170),
    (-1.85, 0.168),
    (-0.90, 0.165),
    (0.00, 0.165),
    (0.90, 0.165),
    (1.85, 0.172),
    (2.15, 0.215),
    (2.29, 0.255),
]


def body_half_width(y):
    base_w = catmull_eval(PLAN_WIDTH_PTS, y)
    # Smoothly flared wheel-arch lips without hard clamping crease.
    return base_w + fender_flare_x(y)


def body_belt_z(y):
    return catmull_eval(BELT_Z_PTS, y)


def body_center_z(y):
    z = catmull_eval(CENTER_DECK_Z_PTS, y)
    if -1.96 < y < -0.84:
        t = smoothstep(-1.96, -1.62, y) * (1.0 - smoothstep(-1.12, -0.84, y))
        z += 0.024 * t
    return z


def body_bottom_z(y):
    return catmull_eval(BOTTOM_Z_PTS, y)


def roof_center_z(y):
    return catmull_eval(ROOF_CENTER_Z_PTS, y)


def roof_half_width(y):
    return catmull_eval(ROOF_HALF_W_PTS, y)


def hood_slope_pitch(x, y):
    dy = 0.05
    z0 = hood_surface_z(x, y - dy)
    z1 = hood_surface_z(x, y + dy)
    return math.atan2(z1 - z0, 2.0 * dy)


def hood_surface_z(x, y):
    w = max(body_half_width(y) - 0.115, 0.1)
    u = clamp(abs(x) / w, 0.0, 1.0)
    zc = body_center_z(y)
    zb = body_belt_z(y)
    z = lerp(zc, zb, u * u)
    if -1.96 < y < -0.84 and abs(x) < 0.34:
        ty = smoothstep(-1.96, -1.62, y) * (1.0 - smoothstep(-1.12, -0.84, y))
        tx = 1.0 - smoothstep(0.14, 0.34, abs(x))
        z += 0.018 * ty * tx
    return z


def front_fascia_y(x, z):
    """Exact front bumper Y surface coordinate at (x, z), extruded ~0.048m for bold GTA IV depth."""
    w = max(body_half_width(-2.29), 0.2)
    xf = clamp(abs(x) / w, 0.0, 1.0)
    y_base = -2.338 + 0.16 * xf * xf
    z_frac = clamp((z - 0.175) / (0.56 - 0.175), 0.0, 1.0)
    y_bulge = -0.020 * math.sin(z_frac * math.pi)
    return y_base + y_bulge


def rear_fascia_y(x, z):
    """Exact rear bumper Y surface coordinate at (x, z), extruded ~0.048m for bold GTA IV depth."""
    w = max(body_half_width(2.29), 0.2)
    xf = clamp(abs(x) / w, 0.0, 1.0)
    y_base = 2.338 - 0.14 * xf * xf
    z_frac = clamp((z - 0.255) / (0.74 - 0.255), 0.0, 1.0)
    y_bulge = 0.020 * math.sin(z_frac * math.pi)
    return y_base + y_bulge


# ---------------------------------------------------------------------------
# Scene & Material setup
# ---------------------------------------------------------------------------
def clear_scene():
    bpy.ops.wm.read_factory_settings(use_empty=True)


def make_material(name, base_color, metallic=0.0, roughness=0.5,
                  coat_weight=0.0, coat_roughness=0.08,
                  alpha=1.0, ior=1.45, emission=None, emission_strength=0.0):
    mat = bpy.data.materials.new(name=name)
    nt = mat.node_tree
    nt.nodes.clear()
    out = nt.nodes.new("ShaderNodeOutputMaterial")
    bsdf = nt.nodes.new("ShaderNodeBsdfPrincipled")
    bsdf.inputs["Base Color"].default_value = (*base_color, 1.0)
    bsdf.inputs["Metallic"].default_value = metallic
    bsdf.inputs["Roughness"].default_value = roughness
    bsdf.inputs["IOR"].default_value = ior
    bsdf.inputs["Alpha"].default_value = alpha
    if "Coat Weight" in bsdf.inputs:
        bsdf.inputs["Coat Weight"].default_value = coat_weight
        bsdf.inputs["Coat Roughness"].default_value = coat_roughness
    if emission is not None and "Emission Color" in bsdf.inputs:
        bsdf.inputs["Emission Color"].default_value = (*emission, 1.0)
        bsdf.inputs["Emission Strength"].default_value = emission_strength
    nt.links.new(bsdf.outputs["BSDF"], out.inputs["Surface"])
    return mat


def create_materials():
    return {
        "body_paint": make_material(
            "body_paint", (0.042, 0.140, 0.375),
            metallic=0.65, roughness=0.22, coat_weight=1.0, coat_roughness=0.06, ior=1.52,
        ),
        "glass_tinted": make_material(
            "glass_tinted", (0.022, 0.028, 0.038),
            metallic=0.12, roughness=0.05, coat_weight=0.85, coat_roughness=0.03,
            alpha=0.58, ior=1.52,
        ),
        "glass_clear_lens": make_material(
            "glass_clear_lens", (0.90, 0.94, 0.98),
            metallic=0.0, roughness=0.04, coat_weight=1.0, coat_roughness=0.02,
            alpha=0.14, ior=1.52,
        ),
        "interior_dark": make_material(
            "interior_dark", (0.055, 0.058, 0.066),
            metallic=0.0, roughness=0.85,
        ),
        "dark_trim": make_material(
            "dark_trim", (0.038, 0.040, 0.046),
            metallic=0.10, roughness=0.45,
        ),
        "chrome_metal": make_material(
            "chrome_metal", (0.88, 0.90, 0.94),
            metallic=0.95, roughness=0.18,
        ),
        "underbody_matte": make_material(
            "underbody_matte", (0.038, 0.040, 0.045),
            metallic=0.05, roughness=0.88,
        ),
        "headlight_FL": make_material(
            "headlight_FL", (1.0, 0.95, 0.85),
            metallic=0.0, roughness=0.10,
            emission=(1.0, 0.94, 0.80), emission_strength=9.0,
        ),
        "headlight_FR": make_material(
            "headlight_FR", (1.0, 0.95, 0.85),
            metallic=0.0, roughness=0.10,
            emission=(1.0, 0.94, 0.80), emission_strength=9.0,
        ),
        "taillight_RL": make_material(
            "taillight_RL", (0.88, 0.05, 0.04),
            metallic=0.0, roughness=0.16,
            emission=(1.0, 0.08, 0.05), emission_strength=6.5,
        ),
        "taillight_RR": make_material(
            "taillight_RR", (0.88, 0.05, 0.04),
            metallic=0.0, roughness=0.16,
            emission=(1.0, 0.08, 0.05), emission_strength=6.5,
        ),
        "tyre_rubber": make_material(
            "tyre_rubber", (0.036, 0.038, 0.042),
            metallic=0.0, roughness=0.82,
        ),
        "alloy_rim": make_material(
            "alloy_rim", (0.74, 0.77, 0.81),
            metallic=0.85, roughness=0.25,
        ),
        "brake_rotor": make_material(
            "brake_rotor", (0.54, 0.56, 0.58),
            metallic=0.90, roughness=0.35,
        ),
        "brake_caliper": make_material(
            "brake_caliper", (0.80, 0.05, 0.06),
            metallic=0.25, roughness=0.25, coat_weight=0.9, coat_roughness=0.08,
        ),
        "mirror_glass": make_material(
            "mirror_glass", (0.847, 0.878, 0.910),
            metallic=1.0, roughness=0.05,
        ),
    }


# ---------------------------------------------------------------------------
# Mesh / BMesh creation utilities
# ---------------------------------------------------------------------------
def finish_object(bm, name, mat, parent=None, smooth=True, sharp_angle_deg=38.0, ensure_outward=True, pivot=None):
    bmesh.ops.remove_doubles(bm, verts=bm.verts, dist=0.0004)
    if ensure_outward:
        bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
    if sharp_angle_deg is not None and smooth:
        sharp_rad = math.radians(sharp_angle_deg)
        sharp_edges = [e for e in bm.edges if len(e.link_faces) == 2 and e.calc_face_angle(0.0) > sharp_rad]
        if sharp_edges:
            bmesh.ops.split_edges(bm, edges=sharp_edges)
    if pivot is not None:
        pv = Vector(pivot)
        for v in bm.verts:
            v.co -= pv
    mesh = bpy.data.meshes.new(name)
    bm.to_mesh(mesh)
    bm.free()
    if smooth:
        mesh.polygons.foreach_set("use_smooth", [True] * len(mesh.polygons))
    mesh.update()
    obj = bpy.data.objects.new(name, mesh)
    obj.data.materials.append(mat)
    if pivot is not None:
        obj.location = pivot
    bpy.context.collection.objects.link(obj)
    if parent is not None:
        obj.parent = parent
    return obj


def add_helical_spring(bm, p0, p1, radius=0.044, wire_r=0.0075, turns=6.5, segs_per_turn=12):
    """Creates a real 3D coiled helical coilover spring tube between p0 and p1."""
    v0 = Vector(p0)
    v1 = Vector(p1)
    axis = v1 - v0
    length = axis.length
    if length < 1e-4:
        return
    z_dir = axis.normalized()
    ref = Vector((0.0, 1.0, 0.0)) if abs(z_dir.y) < 0.9 else Vector((1.0, 0.0, 0.0))
    x_dir = z_dir.cross(ref).normalized()
    y_dir = z_dir.cross(x_dir).normalized()
    total_steps = max(8, int(turns * segs_per_turn))
    pts = []
    for k in range(total_steps + 1):
        t = k / total_steps
        ang = t * turns * 2.0 * math.pi
        pos = v0 + z_dir * (t * length) + (x_dir * math.cos(ang) + y_dir * math.sin(ang)) * radius
        pts.append(pos)
    for k in range(total_steps):
        add_cylinder_tube(bm, pts[k], pts[k + 1], wire_r, wire_r, segs=6, cap=False)


def add_box(bm, center, size, rot_euler=None):
    mat = Matrix.Translation(center)
    if rot_euler is not None:
        mat = mat @ Euler(rot_euler, "XYZ").to_matrix().to_4x4()
    mat = mat @ Matrix.Diagonal((size[0], size[1], size[2], 1.0))
    bmesh.ops.create_cube(bm, size=1.0, matrix=mat)


def add_rounded_box(bm, center, size, rot_euler=None, bevel_offset=0.018, segments=1):
    """Creates a softly beveled/rounded box for plush automotive cushions, dash & trim."""
    mat = Matrix.Translation(center)
    if rot_euler is not None:
        mat = mat @ Euler(rot_euler, "XYZ").to_matrix().to_4x4()
    mat = mat @ Matrix.Diagonal((size[0], size[1], size[2], 1.0))
    res = bmesh.ops.create_cube(bm, size=1.0, matrix=mat)
    verts = res["verts"]
    edges = [e for e in bm.edges if e.verts[0] in verts and e.verts[1] in verts]
    max_off = min(size) * 0.42
    off = min(bevel_offset, max_off)
    if off > 1e-4 and edges:
        bmesh.ops.bevel(bm, geom=edges, offset=off, segments=segments,
                        profile=0.5, affect="EDGES", clamp_overlap=True)


def add_lofted_grid(bm, rings, close_u=False, close_v=False, flip=False):
    n_u = len(rings)
    n_v = len(rings[0])
    vgrid = [[bm.verts.new(p) for p in ring] for ring in rings]
    u_lim = n_u if close_u else n_u - 1
    v_lim = n_v if close_v else n_v - 1
    for i in range(u_lim):
        i2 = (i + 1) % n_u
        for j in range(v_lim):
            j2 = (j + 1) % n_v
            verts = (vgrid[i][j], vgrid[i2][j], vgrid[i2][j2], vgrid[i][j2])
            if flip:
                verts = (vgrid[i][j], vgrid[i][j2], vgrid[i2][j2], vgrid[i2][j])
            try:
                bm.faces.new(verts)
            except ValueError:
                pass
    return vgrid


def mirror_bm_x(bm):
    geom = list(bm.verts) + list(bm.edges) + list(bm.faces)
    res = bmesh.ops.duplicate(bm, geom=geom)
    dup_verts = [e for e in res["geom"] if isinstance(e, bmesh.types.BMVert)]
    for v in dup_verts:
        v.co.x = -v.co.x
    bmesh.ops.reverse_faces(bm, faces=[e for e in res["geom"] if isinstance(e, bmesh.types.BMFace)])
    bmesh.ops.remove_doubles(bm, verts=bm.verts, dist=0.0005)
    bmesh.ops.recalc_face_normals(bm, faces=bm.faces)


def add_cylinder_tube(bm, p0, p1, r0, r1=None, segs=12, cap=True):
    if r1 is None:
        r1 = r0
    v0 = Vector(p0)
    v1 = Vector(p1)
    axis = v1 - v0
    if axis.length < 1e-6:
        return
    z_dir = axis.normalized()
    ref = Vector((0.0, 0.0, 1.0)) if abs(z_dir.z) < 0.9 else Vector((1.0, 0.0, 0.0))
    x_dir = z_dir.cross(ref).normalized()
    y_dir = z_dir.cross(x_dir).normalized()
    ring0, ring1 = [], []
    for k in range(segs):
        ang = (2.0 * math.pi * k) / segs
        off = x_dir * math.cos(ang) + y_dir * math.sin(ang)
        ring0.append(bm.verts.new(v0 + off * r0))
        ring1.append(bm.verts.new(v1 + off * r1))
    for k in range(segs):
        k2 = (k + 1) % segs
        bm.faces.new((ring0[k], ring0[k2], ring1[k2], ring1[k]))
    if cap:
        bm.faces.new(list(reversed(ring0)))
        bm.faces.new(ring1)


# ---------------------------------------------------------------------------
# HERO Body Shell Builder (Dense Smooth Arches + Uniform Topology)
# ---------------------------------------------------------------------------
def hero_y_stations():
    pts = [
        -2.29, -2.25, -2.19, -2.11, -2.02, -1.92, -1.83,
    ]
    # Dense circular sampling over front wheel arch (-1.78..-0.98)
    for k in range(21):
        pts.append(round(-1.78 + 0.80 * (k / 20.0), 4))
    pts.extend([-0.90, -0.79, -0.72, -0.66, -0.52, -0.36, -0.18, 0.0, 0.18, 0.36, 0.54, 0.62, 0.72, 0.88])
    # Dense circular sampling over rear wheel arch (0.98..1.78)
    for k in range(21):
        pts.append(round(0.98 + 0.80 * (k / 20.0), 4))
    pts.extend([1.84, 1.94, 2.04, 2.13, 2.21, 2.26, 2.29])
    return pts


def add_panel_lip(bm, inset_y=0.0, thickness=0.015):
    """Extrudes open boundary edges slightly inward to give detached panels ~1.5cm solid edge thickness."""
    boundary_edges = [e for e in bm.edges if len(e.link_faces) == 1]
    if not boundary_edges:
        return
    res = bmesh.ops.extrude_edge_only(bm, edges=boundary_edges)
    verts = [g for g in res["geom"] if isinstance(g, bmesh.types.BMVert)]
    if not verts:
        return
    cx = sum(v.co.x for v in verts) / len(verts)
    cy = sum(v.co.y for v in verts) / len(verts)
    cz = sum(v.co.z for v in verts) / len(verts)
    center = Vector((cx, cy + inset_y, cz))
    for v in verts:
        d = center - v.co
        ln = d.length
        if ln > 1e-4:
            # Pull mainly inward toward car center (X=0, Z slightly down) by ~thickness.
            inward = Vector((-math.copysign(min(abs(v.co.x), 1.0), v.co.x) * 0.85,
                             0.25 if v.co.y < -1.2 else (-0.25 if v.co.y > 1.2 else 0.0),
                             -0.15))
            if inward.length > 1e-4:
                inward.normalize()
                v.co += inward * thickness


def build_body_shell(bm, y_stations):
    """
    Builds the main unibody rocker/lip shell AND splits the 6 detachable body panels
    (bumper_front, bumper_rear, fender_FL/FR, quarter_RL/RR) into separate bmeshes
    with thin solid edge lips (~1.5cm) so detached/exploded panels look solid.
    """
    panels = {
        "bumper_front": bmesh.new(),
        "bumper_rear": bmesh.new(),
        "fender_FL": bmesh.new(),
        "fender_FR": bmesh.new(),
        "quarter_RL": bmesh.new(),
        "quarter_RR": bmesh.new(),
    }
    side_rings = []
    lip_rings = []
    hood_rings = []
    boot_rings = []

    for y in y_stations:
        w = body_half_width(y)
        zb = body_belt_z(y)
        zc = body_center_z(y)
        z_bot = body_bottom_z(y)
        az = arch_cutout_z(y)
        z_low = max(z_bot, min(az, zb - 0.14)) if az is not None else z_bot

        nose_t = clamp(((-2.02) - y) / 0.27, 0.0, 1.0)
        tail_t = clamp((y - 2.02) / 0.27, 0.0, 1.0)
        bumper_round = max(nose_t, tail_t)
        rocker_tuck = 0.052 if az is None else 0.020
        mid_h = max(zb - z_low, 0.14)

        def y_wrap(x_frac):
            return y + (nose_t * (0.16 * x_frac * x_frac - 0.048)) - (tail_t * (0.14 * x_frac * x_frac - 0.048))

        skirt_flare = 0.018 if (-0.96 < y < 0.96) else 0.0

        p0 = (w - rocker_tuck - 0.045 * bumper_round, y_wrap(0.70), z_low)
        p1 = (w + skirt_flare - 0.025 * bumper_round, y_wrap(0.82), z_low + 0.045 * (1.0 - 0.6 * (1.0 if az else 0.0)))
        p2 = (w - 0.005, y_wrap(0.95), z_low + 0.26 * mid_h)
        p3 = (w, y_wrap(1.00), z_low + 0.56 * mid_h)
        p4 = (w - 0.010, y_wrap(0.99), z_low + 0.78 * mid_h)
        p5 = (w - 0.020, y_wrap(0.97), z_low + 0.89 * mid_h)
        p6 = (w - 0.072, y_wrap(0.90), zb - 0.014)

        side_rings.append([p0, p1, p2, p3, p4, p5, p6])
        lip_rings.append([p0, (p0[0] - 0.048, p0[1], p0[2] + (0.006 if az is not None else 0.0))])

        top_w = w - 0.112
        if y <= -0.785:
            p7 = (top_w * 0.82, y_wrap(0.74), lerp(zb, zc, 0.22))
            p8 = (top_w * 0.60, y_wrap(0.55), lerp(zb, zc, 0.52))
            p9 = (top_w * 0.36, y_wrap(0.32), lerp(zb, zc, 0.78))
            p10 = (top_w * 0.16, y_wrap(0.14), lerp(zb, zc, 0.94))
            p11 = (0.0, y_wrap(0.0), zc)
            if -1.96 < y < -0.84:
                ty = smoothstep(-1.96, -1.62, y) * (1.0 - smoothstep(-1.12, -0.84, y))
                p9 = (p9[0], p9[1], p9[2] + 0.014 * ty)
                p10 = (p10[0], p10[1], p10[2] + 0.024 * ty)
                p11 = (p11[0], p11[1], p11[2] + 0.024 * ty)
            hood_rings.append([p6, p7, p8, p9, p10, p11])

        if y >= 1.615:
            p7 = (top_w * 0.82, y_wrap(0.74), lerp(zb, zc, 0.22))
            p8 = (top_w * 0.60, y_wrap(0.55), lerp(zb, zc, 0.52))
            p9 = (top_w * 0.36, y_wrap(0.32), lerp(zb, zc, 0.78))
            p10 = (top_w * 0.16, y_wrap(0.14), lerp(zb, zc, 0.94))
            p11 = (0.0, y_wrap(0.0), zc)
            if 2.04 < y <= 2.25:
                tl = smoothstep(2.04, 2.20, y) * (1.0 - smoothstep(2.20, 2.26, y))
                p7 = (p7[0], p7[1], p7[2] + 0.016 * tl)
                p8 = (p8[0], p8[1], p8[2] + 0.024 * tl)
                p9 = (p9[0], p9[1], p9[2] + 0.028 * tl)
                p10 = (p10[0], p10[1], p10[2] + 0.028 * tl)
                p11 = (p11[0], p11[1], p11[2] + 0.028 * tl)
            boot_rings.append([p6, p7, p8, p9, p10, p11])

    def mirror_pair(pair, flip_val):
        return [[(-p[0], p[1], p[2]) for p in ring] for ring in pair], (not flip_val)

    # Remove tiny dark arch-edge overlap check: bump y_mid strict check matches exact -0.72 / 0.62 stations
    for i in range(len(y_stations) - 1):
        y_mid = 0.5 * (y_stations[i] + y_stations[i + 1])
        pair = [side_rings[i], side_rings[i + 1]]
        if -0.72 <= y_mid <= 0.62:
            # Lower rocker sill strip stays on chassis_core
            add_lofted_grid(bm, [[p[0], p[1]] for p in pair], flip=True)
        elif y_mid < -0.72:
            target = "bumper_front" if y_mid < -2.02 else "fender_FR"
            add_lofted_grid(panels[target], pair, flip=True)
            mp, mf = mirror_pair(pair, True)
            add_lofted_grid(panels["bumper_front" if y_mid < -2.02 else "fender_FL"], mp, flip=mf)
        else:
            target = "bumper_rear" if y_mid > 2.02 else "quarter_RR"
            add_lofted_grid(panels[target], pair, flip=True)
            mp, mf = mirror_pair(pair, True)
            add_lofted_grid(panels["bumper_rear" if y_mid > 2.02 else "quarter_RL"], mp, flip=mf)

    # Rolled rocker/arch lip stays on chassis_core (mirror both sides)
    add_lofted_grid(bm, lip_rings, flip=False)
    mirror_bm_x(bm)

    # Front fender shoulders & rear haunch shoulders attached to their matching detachable panels
    if len(hood_rings) >= 2:
        for i in range(len(hood_rings) - 1):
            y_mid = 0.5 * (hood_rings[i][0][1] + hood_rings[i + 1][0][1])
            pair = [[hood_rings[i][0], hood_rings[i][1]], [hood_rings[i + 1][0], hood_rings[i + 1][1]]]
            is_bp = y_mid < -2.02
            add_lofted_grid(panels["bumper_front" if is_bp else "fender_FR"], pair, flip=True)
            mp, mf = mirror_pair(pair, True)
            add_lofted_grid(panels["bumper_front" if is_bp else "fender_FL"], mp, flip=mf)
    if len(boot_rings) >= 2:
        for i in range(len(boot_rings) - 1):
            y_mid = 0.5 * (boot_rings[i][0][1] + boot_rings[i + 1][0][1])
            pair = [[boot_rings[i][0], boot_rings[i][1]], [boot_rings[i + 1][0], boot_rings[i + 1][1]]]
            is_bp = y_mid > 2.02
            add_lofted_grid(panels["bumper_rear" if is_bp else "quarter_RR"], pair, flip=True)
            mp, mf = mirror_pair(pair, True)
            add_lofted_grid(panels["bumper_rear" if is_bp else "quarter_RL"], mp, flip=mf)

    # Front bumper fascia (extruded forward ~0.048m with pronounced shelf/chin depth)
    front_ring = side_rings[0] + hood_rings[0][1:]
    nose_cols = []
    for z_frac in (1.0, 0.78, 0.54, 0.30, 0.0):
        col = []
        for pt in reversed(front_ring):
            z = lerp(0.175, pt[2], z_frac)
            y_bulge = -0.020 * math.sin(z_frac * math.pi)
            col.append((pt[0], pt[1] + y_bulge, z))
        nose_cols.append(col)
    add_lofted_grid(panels["bumper_front"], nose_cols, flip=False)
    mirror_bm_x(panels["bumper_front"])

    # Rear bumper fascia (extruded rearward ~0.048m with pronounced step/diffuser depth)
    rear_ring = side_rings[-1] + boot_rings[-1][1:]
    rear_cols = []
    for z_frac in (1.0, 0.76, 0.52, 0.28, 0.0):
        col = []
        for pt in reversed(rear_ring):
            z = lerp(0.255, pt[2], z_frac)
            y_bulge = 0.020 * math.sin(z_frac * math.pi)
            col.append((pt[0], pt[1] + y_bulge, z))
        rear_cols.append(col)
    add_lofted_grid(panels["bumper_rear"], rear_cols, flip=True)
    mirror_bm_x(panels["bumper_rear"])

    for pbm in panels.values():
        add_panel_lip(pbm, thickness=0.015)

    return panels


def build_separated_hood_boot_doors(mats, chassis_root, bm_trim, bm_glass_dummy=None):
    """
    Creates cleanly separated hinged panels parented to chassis_root:
      - hood_panel   (pivot at rear cowl hinge: 0, -0.79, 0.905)
      - boot_lid     (pivot at front deck hinge: 0, +1.62, 0.965)
      - door_L / R   (pivot at front A-pillar hinge: ±0.86, -0.72, 0.56)
      - window_door_L / R (parented directly to door_L / door_R!)
    """
    y_all = hero_y_stations()

    # 1. HOOD PANEL (y from -2.29 to -0.79, across inner fender seams)
    bm_hood = bmesh.new()
    hood_y = [y for y in y_all if y <= -0.785]
    h_rings = []
    for y in hood_y:
        w = body_half_width(y)
        zb = body_belt_z(y)
        zc = body_center_z(y)
        nose_t = clamp(((-2.02) - y) / 0.27, 0.0, 1.0)
        top_w = w - 0.112
        def yw(xf):
            return y + (nose_t * 0.15 * xf * xf)
        p7 = (top_w * 0.82, yw(0.74), lerp(zb, zc, 0.22))
        p8 = (top_w * 0.60, yw(0.55), lerp(zb, zc, 0.52))
        p9 = (top_w * 0.36, yw(0.32), lerp(zb, zc, 0.78))
        p10 = (top_w * 0.16, yw(0.14), lerp(zb, zc, 0.94))
        p11 = (0.0, yw(0.0), zc)
        if -1.96 < y < -0.84:
            ty = smoothstep(-1.96, -1.62, y) * (1.0 - smoothstep(-1.12, -0.84, y))
            p9 = (p9[0], p9[1], p9[2] + 0.014 * ty)
            p10 = (p10[0], p10[1], p10[2] + 0.024 * ty)
            p11 = (p11[0], p11[1], p11[2] + 0.024 * ty)
        h_rings.append([p7, p8, p9, p10, p11])
    add_lofted_grid(bm_hood, h_rings, flip=True)
    mirror_bm_x(bm_hood)
    add_panel_lip(bm_hood, thickness=0.015)
    hood_obj = finish_object(bm_hood, "panel_hood", mats["body_paint"], parent=chassis_root,
                             sharp_angle_deg=36.0, pivot=(0.0, -0.79, 0.905))

    # 2. BOOT / TRUNK LID (y from 1.62 to 2.29, includes M-style lip spoiler)
    bm_boot = bmesh.new()
    boot_y = [y for y in y_all if y >= 1.615]
    b_rings = []
    for y in boot_y:
        w = body_half_width(y)
        zb = body_belt_z(y)
        zc = body_center_z(y)
        tail_t = clamp((y - 2.02) / 0.27, 0.0, 1.0)
        top_w = w - 0.112
        def yw(xf):
            return y - (tail_t * 0.13 * xf * xf)
        p7 = (top_w * 0.82, yw(0.74), lerp(zb, zc, 0.22))
        p8 = (top_w * 0.60, yw(0.55), lerp(zb, zc, 0.52))
        p9 = (top_w * 0.36, yw(0.32), lerp(zb, zc, 0.78))
        p10 = (top_w * 0.16, yw(0.14), lerp(zb, zc, 0.94))
        p11 = (0.0, yw(0.0), zc)
        if 2.04 < y <= 2.25:
            tl = smoothstep(2.04, 2.20, y) * (1.0 - smoothstep(2.20, 2.26, y))
            p7 = (p7[0], p7[1], p7[2] + 0.016 * tl)
            p8 = (p8[0], p8[1], p8[2] + 0.024 * tl)
            p9 = (p9[0], p9[1], p9[2] + 0.028 * tl)
            p10 = (p10[0], p10[1], p10[2] + 0.028 * tl)
            p11 = (p11[0], p11[1], p11[2] + 0.028 * tl)
        b_rings.append([p7, p8, p9, p10, p11])
    add_lofted_grid(bm_boot, b_rings, flip=True)
    mirror_bm_x(bm_boot)
    boot_obj = finish_object(bm_boot, "boot_lid", mats["body_paint"], parent=chassis_root,
                             sharp_angle_deg=36.0, pivot=(0.0, 1.62, 0.965))

    # 3. LEFT & RIGHT DOORS (with handles + sculpted mirrors + door glass children)
    door_y = [y for y in y_all if -0.73 <= y <= 0.63]
    if door_y[0] > -0.72:
        door_y.insert(0, -0.72)
    if door_y[-1] < 0.62:
        door_y.append(0.62)

    door_objs = {}
    for side, suffix in ((-1.0, "L"), (1.0, "R")):
        bm_door = bmesh.new()
        d_rings = []
        for y in door_y:
            w = body_half_width(y)
            zb = body_belt_z(y)
            z_low = body_bottom_z(y)
            mid_h = max(zb - z_low, 0.14)
            p1 = (side * (w + 0.018), y, z_low + 0.045)
            p2 = (side * (w - 0.005), y, z_low + 0.26 * mid_h)
            p3 = (side * w, y, z_low + 0.56 * mid_h)
            p4 = (side * (w - 0.010), y, z_low + 0.78 * mid_h)
            p5 = (side * (w - 0.020), y, z_low + 0.89 * mid_h)
            p6 = (side * (w - 0.072), y, zb - 0.014)
            d_rings.append([p1, p2, p3, p4, p5, p6])
        add_lofted_grid(bm_door, d_rings, flip=(side > 0))

        # Door handle integrated onto door panel
        hx = side * (body_half_width(0.46) - 0.008)
        hz = body_belt_z(0.46) - 0.115
        add_box(bm_door, (hx + side * 0.004, 0.46, hz), (0.018, 0.155, 0.022))

        pivot = (side * 0.86, -0.72, 0.56)
        door_obj = finish_object(bm_door, f"door_{suffix}", mats["body_paint"], parent=chassis_root,
                                 sharp_angle_deg=38.0, pivot=pivot)

        # Frameless door window parented to door, matched to continuous A-pillar/cant-rail underside
        bm_dg = bmesh.new()
        dg_y = [-0.66, -0.46, -0.26, -0.10, 0.05, 0.20]
        dg_rings = []
        for y in dg_y:
            z_bot = body_belt_z(y) - 0.010
            x_bot = body_half_width(y) - 0.072
            if y <= -0.10:
                t = (y - (-0.79)) / ((-0.10) - (-0.79))
                zc = lerp(body_center_z(-0.79), roof_center_z(-0.10), t) + 0.022 * math.sin(t * math.pi)
                w = lerp(body_half_width(-0.79) - 0.125, roof_half_width(-0.10) - 0.032, t)
                ez = zc - 0.024
                ex = w
            else:
                ez = roof_center_z(y) - 0.024
                ex = roof_half_width(y) - 0.032
            z_top = ez - 0.022
            x_top = ex + 0.016
            z_mid = lerp(z_bot, z_top, 0.52)
            x_mid = lerp(x_bot, x_top, 0.44) + 0.016
            dg_rings.append([
                (side * x_bot, y, z_bot),
                (side * x_mid, y, z_mid),
                (side * x_top, y, z_top),
            ])
        add_lofted_grid(bm_dg, dg_rings, flip=(side < 0))
        win_door = finish_object(bm_dg, f"window_door_{suffix}", mats["glass_tinted"],
                                 parent=door_obj, sharp_angle_deg=42.0, pivot=pivot)
        # Offset relative to door parent is (0, 0, 0) since both share exact hinge pivot!
        win_door.location = (0.0, 0.0, 0.0)

        door_objs[suffix] = door_obj

    # 4. Detailed BMW engine bay (sculpted engine cover, diagonal strut braces, slam panel)
    #    & hollow open-top carpeted boot/trunk cavity (5 internal walls + loading scuff plate)
    #    NOTE: passed via build_engine_and_boot() so materials stay cleanly separated!
    return hood_obj, boot_obj, door_objs


def build_engine_and_boot(bm_int, bm_trim, bm_chrome, bm_under):
    # --- A. BMW ENGINE BAY UNDER HOOD (y: -2.18..-0.84) ---
    # Recessed lower engine bay floor + firewall bulkhead + side inner fender aprons
    add_box(bm_under, (0.0, -1.48, 0.30), (1.04, 1.18, 0.08))
    add_box(bm_under, (0.0, -0.88, 0.56), (1.16, 0.10, 0.48))
    # Front radiator core support / slam panel (tucked cleanly beneath closed hood nose)
    add_box(bm_trim, (0.0, -2.08, 0.45), (1.06, 0.14, 0.14))
    add_box(bm_trim, (0.0, -2.06, 0.525), (0.98, 0.08, 0.026))
    # Twin side strut-tower domes
    for side in (-1.0, 1.0):
        add_cylinder_tube(bm_under, (side * 0.50, -1.38, 0.34), (side * 0.50, -1.38, 0.62), 0.115, 0.095, segs=10)
        add_cylinder_tube(bm_chrome, (side * 0.50, -1.38, 0.62), (side * 0.50, -1.38, 0.64), 0.042, 0.042, segs=8)
        # Diagonal chrome BMW strut-tower braces sweeping forward to slam panel
        add_cylinder_tube(bm_chrome, (side * 0.48, -1.38, 0.615), (side * 0.18, -2.02, 0.525), 0.014, 0.014, segs=6)
        # Airbox / coolant expansion tanks flanking engine cover
        add_box(bm_trim, (side * 0.36, -1.72, 0.49), (0.20, 0.34, 0.18))
        add_cylinder_tube(bm_chrome, (side * 0.36, -1.72, 0.585), (side * 0.36, -1.72, 0.605), 0.028, 0.028, segs=10)

    # Sculpted BMW TwinPower engine cover (centered, low sleek profile with metallic ribs & oil cap)
    add_box(bm_int, (0.0, -1.46, 0.52), (0.48, 0.66, 0.14))
    add_box(bm_trim, (0.0, -1.46, 0.605), (0.42, 0.58, 0.045))
    # Rounded front/rear edges on engine cover
    add_cylinder_tube(bm_trim, (-0.21, -1.75, 0.60), (0.21, -1.75, 0.60), 0.026, 0.026, segs=10)
    add_cylinder_tube(bm_trim, (-0.21, -1.17, 0.60), (0.21, -1.17, 0.60), 0.026, 0.026, segs=10)
    # 4 longitudinal metallic trim ribs across top of engine cover
    for rx in (-0.12, -0.04, 0.04, 0.12):
        add_box(bm_chrome, (rx, -1.46, 0.632), (0.012, 0.46, 0.010))
    # Engine oil filler cap
    add_cylinder_tube(bm_trim, (-0.14, -1.66, 0.625), (-0.14, -1.66, 0.652), 0.032, 0.030, segs=12)

    # --- B. HOLLOW CARPETED BOOT / TRUNK CAVITY (y: 1.56..2.22) ---
    # Flat recessed trunk floor (open top so you can look right inside!)
    add_box(bm_int, (0.0, 1.88, 0.43), (0.94, 0.62, 0.04))
    # Forward bulkhead separating trunk from rear bench
    add_box(bm_int, (0.0, 1.56, 0.62), (1.02, 0.06, 0.40))
    # Left & right carpeted wheel-arch humps / side walls
    for side in (-1.0, 1.0):
        add_box(bm_int, (side * 0.48, 1.86, 0.60), (0.08, 0.60, 0.36))
        # Subtle flat upper side ledges matching reference boot shape
        add_box(bm_trim, (side * 0.50, 1.86, 0.785), (0.12, 0.58, 0.035))
        # Inner wheel-arch bulge inside boot floor
        add_box(bm_int, (side * 0.40, 1.72, 0.52), (0.12, 0.28, 0.18))
    # Rear lower inner apron wall (tucked cleanly inside curved rear bumper)
    add_box(bm_int, (0.0, 2.16, 0.57), (0.86, 0.05, 0.28))
    # Brushed metallic boot-sill loading scuff plate + center latch striker
    add_box(bm_chrome, (0.0, 2.14, 0.715), (0.76, 0.09, 0.016))
    add_box(bm_trim, (0.0, 2.14, 0.728), (0.06, 0.045, 0.018))


# ---------------------------------------------------------------------------
# Greenhouse: Roof ONLY over cabin (-0.12..+0.68), Clear Tinted Windshield & Backlight
# ---------------------------------------------------------------------------
def build_greenhouse(bm_paint, bm_ws, bm_rb, bm_ql, bm_qr, bm_trim):
    """
    Builds a seamlessly joined coupe greenhouse where the A-pillar, cant rail
    (roof side rail), and fastback C-pillar are lofted as ONE CONTINUOUS ARCH
    sharing exact edge coordinates with the windshield, roof panel, and rear backlight.
    Zero floating tubes, zero notches, zero triangular gaps!
    """
    ws_y = [-0.79, -0.68, -0.56, -0.44, -0.32, -0.21, -0.10]
    roof_y = [-0.10, 0.05, 0.20, 0.35, 0.50, 0.66]
    rb_y = [0.66, 0.82, 0.98, 1.15, 1.32, 1.48, 1.62]

    # Exact shared edge helper for windshield / roof / backlight so EVERY panel meets cleanly
    def ws_point(y, u):
        t = (y - ws_y[0]) / (ws_y[-1] - ws_y[0])
        zc = lerp(body_center_z(-0.79), roof_center_z(-0.10), t) + 0.022 * math.sin(t * math.pi)
        w = lerp(body_half_width(-0.79) - 0.125, roof_half_width(-0.10) - 0.032, t)
        return (w * u, y + 0.068 * u * u, zc - 0.024 * u * u)

    def roof_point(y, u):
        zc = roof_center_z(y)
        w = roof_half_width(y) - 0.032
        # Match windshield & backlight wrap smoothly across roof edge
        t = (y - roof_y[0]) / (roof_y[-1] - roof_y[0])
        y_off = lerp(0.068, -0.052, t) * u * u
        return (w * u, y + y_off, zc - 0.024 * u * u)

    def rb_point(y, u):
        t = (y - rb_y[0]) / (rb_y[-1] - rb_y[0])
        zc = lerp(roof_center_z(0.66), body_center_z(1.62), t) + 0.018 * math.sin(t * math.pi)
        w = lerp(roof_half_width(0.66) - 0.032, body_half_width(1.62) - 0.16, t)
        return (w * u, y - 0.052 * u * u, zc - 0.022 * u * u)

    u_vals = (-1.0, -0.72, -0.42, -0.18, 0.0, 0.18, 0.42, 0.72, 1.0)

    # 1. Front Windshield (window_windshield)
    ws_rings = [[ws_point(y, u) for u in u_vals] for y in ws_y]
    add_lofted_grid(bm_ws, ws_rings, flip=False)

    # 2. Painted Roof Panel (exact shared seam at y = -0.10 and y = 0.66!)
    roof_rings = [[roof_point(y, u) for u in u_vals] for y in roof_y]
    add_lofted_grid(bm_paint, roof_rings, flip=False)

    # 3. Rear Backlight (window_rear)
    rb_rings = [[rb_point(y, u) for u in u_vals] for y in rb_y]
    add_lofted_grid(bm_rb, rb_rings, flip=False)

    # 4. ONE CONTINUOUS SEAMLESS PILLAR ARCH (A-pillar -> Cant Rail -> C-pillar) on each side
    arch_samples = []
    for i, y in enumerate(ws_y):
        arch_samples.append((ws_point(y, 1.0), 0.052, 0.040, "A"))
    for i, y in enumerate(roof_y[1:-1]):
        arch_samples.append((roof_point(y, 1.0), 0.056, 0.040, "R"))
    for i, y in enumerate(rb_y):
        t = i / (len(rb_y) - 1)
        arch_samples.append((rb_point(y, 1.0), lerp(0.060, 0.118, t), lerp(0.042, 0.058, t), "C"))

    for side in (-1.0, 1.0):
        pillar_rings = []
        for (px, py, pz), out_w, depth_z, kind in arch_samples:
            ax = abs(px)
            # Inward overlap slightly seals against glass & roof edge with zero gap
            in_x = ax - 0.012
            out_x = ax + out_w
            # Slight downward thickness follows pillar slope smoothly
            dy_back = 0.014 if kind == "A" else (0.0 if kind == "R" else -0.018)
            pillar_rings.append([
                (side * in_x, py, pz + 0.006),
                (side * out_x, py + dy_back * 0.3, pz - 0.006),
                (side * out_x, py + dy_back, pz - depth_z),
                (side * in_x, py + dy_back * 0.5, pz - depth_z + 0.008),
            ])
        add_lofted_grid(bm_paint, pillar_rings, close_v=True, flip=(side < 0))

        # Subtle flush dark rain-channel seal nestled tight on top outer corner (zero floating!)
        gasket_pts = []
        for (px, py, pz), out_w, _, _ in arch_samples:
            gasket_pts.append((side * (abs(px) + 0.002), py, pz + 0.005))
        for i in range(len(gasket_pts) - 1):
            add_cylinder_tube(bm_trim, gasket_pts[i], gasket_pts[i + 1], 0.006, 0.006, segs=6, cap=False)

    # 5. Fixed Rear Quarter Windows (window_quarter_L / R) matched to continuous arch bottom
    sw_y = [-0.66, -0.46, -0.24, -0.02, 0.22, 0.46, 0.68, 0.88, 1.04, 1.15]
    q_y = [0.20, 0.46, 0.66, 0.86, 1.04, 1.18]
    for side, bm_q in ((-1.0, bm_ql), (1.0, bm_qr)):
        sg_rings = []
        for y in q_y:
            z_bot = body_belt_z(y) - 0.010
            x_bot = body_half_width(y) - 0.072
            if y <= 0.66:
                ex, ey, ez = roof_point(y, 1.0)
            else:
                ex, ey, ez = rb_point(y, 1.0)
            z_top = ez - 0.022
            x_top = ex + 0.016
            if y > 0.88:
                tk = smoothstep(0.88, 1.18, y)
                z_bot += 0.072 * tk * tk
            z_mid = lerp(z_bot, z_top, 0.52)
            x_mid = lerp(x_bot, x_top, 0.44) + 0.016
            sg_rings.append([
                (side * x_bot, y, z_bot),
                (side * x_mid, y, z_mid),
                (side * x_top, y, z_top),
            ])
        add_lofted_grid(bm_q, sg_rings, flip=(side < 0))

        # Rear-quarter beltline trim ONLY (y >= 0.20) so ZERO bar crosses the open doorway!
        trim_bot = [(side * (body_half_width(y) - 0.068), y, body_belt_z(y) - 0.010) for y in q_y]
        for i in range(len(trim_bot) - 1):
            add_cylinder_tube(bm_trim, trim_bot[i], trim_bot[i + 1], 0.011, 0.011, segs=6, cap=True)

        # Slim B-pillar divider connecting beltline directly into cant rail underside
        y_b = 0.20
        ex, ey, ez = roof_point(y_b, 1.0)
        add_cylinder_tube(
            bm_trim,
            (side * (body_half_width(y_b) - 0.072), y_b, body_belt_z(y_b) - 0.010),
            (side * (ex + 0.014), y_b, ez - 0.024),
            0.020, 0.018, segs=8,
        )

    add_box(bm_trim, (0.0, -0.78, body_center_z(-0.79) + 0.002), (1.30, 0.045, 0.020))


# ---------------------------------------------------------------------------
# Closed Wheel Wells & Full Mechanical Underbody (Zero Protruding Tabs)
# ---------------------------------------------------------------------------
def build_wheel_wells_and_underbody(bm_under, bm_chrome, bm_alloy, bm_trim):
    tub_segs = 24
    for ay in (FRONT_AXLE_Y, REAR_AXLE_Y):
        for side in (-1.0, 1.0):
            x_out = side * (body_half_width(ay) - 0.024)
            x_in = side * 0.56
            ring_out, ring_in = [], []
            for k in range(tub_segs + 1):
                ang = math.pi * (k / tub_segs)
                y = ay + math.cos(ang) * ARCH_RADIUS
                z = max(GROUND_CLEARANCE + 0.015, WHEEL_CENTER_Z + math.sin(ang) * ARCH_RADIUS)
                ring_out.append(bm_under.verts.new((x_out, y, z)))
                ring_in.append(bm_under.verts.new((x_in, y, z)))
            for k in range(tub_segs):
                if side > 0:
                    bm_under.faces.new((ring_out[k], ring_in[k], ring_in[k + 1], ring_out[k + 1]))
                else:
                    bm_under.faces.new((ring_in[k], ring_out[k], ring_out[k + 1], ring_in[k + 1]))
            try:
                bm_under.faces.new(ring_in if side > 0 else list(reversed(ring_in)))
            except ValueError:
                pass
            # Internal wheel-arch closing bulkheads (tucked strictly INSIDE body shell!)
            add_box(bm_under, (side * 0.69, ay + ARCH_RADIUS + 0.015, 0.255), (0.26, 0.05, 0.14))
            add_box(bm_under, (side * 0.69, ay - ARCH_RADIUS - 0.015, 0.255), (0.26, 0.05, 0.14))

    floor_y = [-2.26, -1.85, -1.38, -0.92, -0.30, 0.30, 0.92, 1.38, 1.85, 2.24]
    floor_rings = []
    for y in floor_y:
        z_bot = body_bottom_z(y)
        az = arch_cutout_z(y)
        hw = 0.56 if az is not None else (body_half_width(y) - 0.058)
        tunnel_h = 0.075 if -1.25 < y < 1.30 else 0.025
        floor_rings.append([
            (-hw, y, z_bot),
            (-hw * 0.45, y, z_bot),
            (-0.14, y, z_bot),
            (-0.08, y, z_bot + tunnel_h),
            (0.08, y, z_bot + tunnel_h),
            (0.14, y, z_bot),
            (hw * 0.45, y, z_bot),
            (hw, y, z_bot),
        ])
    add_lofted_grid(bm_under, floor_rings, flip=True)

    for y_end, z_top in ((-2.26, 0.26), (2.24, 0.30)):
        hw = body_half_width(y_end) - 0.065
        add_box(bm_under, (0.0, y_end, (body_bottom_z(y_end) + z_top) * 0.5),
                (hw * 2.0, 0.06, z_top - body_bottom_z(y_end)))

    # Front aluminum engine skid plate / oil sump
    add_box(bm_alloy, (0.0, -1.48, 0.163), (0.62, 0.72, 0.020))

    # Rear differential housing & half-shafts
    add_box(bm_trim, (0.0, REAR_AXLE_Y, 0.22), (0.28, 0.30, 0.16))
    for side in (-1.0, 1.0):
        add_cylinder_tube(bm_under, (side * 0.12, REAR_AXLE_Y, 0.25),
                          (side * 0.58, REAR_AXLE_Y, WHEEL_CENTER_Z - 0.02), 0.026, 0.026, segs=10)

    # Dual metallic exhaust pipes + twin rear mufflers
    for side in (-1.0, 1.0):
        ex = side * 0.075
        add_cylinder_tube(bm_chrome, (ex, -1.08, 0.175), (ex, 0.65, 0.175), 0.028, 0.028, segs=10)
        add_cylinder_tube(bm_chrome, (ex, 0.65, 0.175), (side * 0.28, 1.65, 0.185), 0.028, 0.028, segs=10)
        add_box(bm_chrome, (side * 0.34, 1.88, 0.235), (0.26, 0.36, 0.115))

    # Full 4-corner suspension: MacPherson front / multi-link rear coilovers,
    # helical springs, upper/lower wishbones, steering knuckles, and sway bars!
    for ay, is_front in ((FRONT_AXLE_Y, True), (REAR_AXLE_Y, False)):
        # Subframe cross-member
        add_box(bm_under, (0.0, ay, 0.205), (0.94, 0.24, 0.044))
        # Anti-roll / sway bar spanning left to right
        sb_y = ay + (0.16 if is_front else -0.16)
        add_cylinder_tube(bm_trim, (-0.60, sb_y, 0.235), (0.60, sb_y, 0.235), 0.014, 0.014, segs=8)
        for side in (-1.0, 1.0):
            # Lower A-arm / wishbone
            add_cylinder_tube(bm_under, (side * 0.40, ay - 0.11, 0.20),
                              (side * 0.65, ay, 0.265), 0.018, 0.015, segs=8)
            add_cylinder_tube(bm_under, (side * 0.40, ay + 0.11, 0.20),
                              (side * 0.65, ay, 0.265), 0.018, 0.015, segs=8)
            # Upper wishbone / camber link
            add_cylinder_tube(bm_under, (side * 0.46, ay - 0.09, 0.415),
                              (side * 0.65, ay, 0.415), 0.014, 0.012, segs=8)
            add_cylinder_tube(bm_under, (side * 0.46, ay + 0.09, 0.415),
                              (side * 0.65, ay, 0.415), 0.014, 0.012, segs=8)
            # Sway-bar end link connecting to lower arm
            add_cylinder_tube(bm_trim, (side * 0.60, sb_y, 0.235),
                              (side * 0.61, ay, 0.265), 0.008, 0.008, segs=6)
            # Steering knuckle / upright hub carrier
            add_box(bm_under, (side * 0.66, ay, WHEEL_CENTER_Z), (0.065, 0.11, 0.175))
            # Coilover shock absorber body + chrome piston rod
            p_bot = (side * 0.635, ay, WHEEL_CENTER_Z + 0.05)
            p_top = (side * 0.565, ay, 0.695)
            add_cylinder_tube(bm_alloy, p_bot, (side * 0.605, ay, 0.50), 0.024, 0.024, segs=12)
            add_cylinder_tube(bm_chrome, (side * 0.605, ay, 0.50), p_top, 0.011, 0.011, segs=10)
            # Top/bottom spring perch collars
            add_cylinder_tube(bm_trim, (side * 0.625, ay, 0.43), (side * 0.618, ay, 0.45), 0.052, 0.052, segs=12)
            add_cylinder_tube(bm_trim, (side * 0.578, ay, 0.64), (side * 0.572, ay, 0.66), 0.052, 0.052, segs=12)
            # Real 3D helical coilover spring around the damper (trimmed for GTA IV tri budget)
            add_helical_spring(bm_alloy, (side * 0.620, ay, 0.445), (side * 0.576, ay, 0.645),
                               radius=0.045, wire_r=0.0075, turns=3.0, segs_per_turn=5)


# ---------------------------------------------------------------------------
# Exterior Details (Flush Outside Exact Fascia Surfaces, Exact ±2.31m Bounds)
# ---------------------------------------------------------------------------
def add_planar_mirror_quad(obj_name, center, width, height, normal_y_sign, mat, parent, yaw_rad=0.0, superellipse_p=None, segs=16):
    """Creates a flat mirror glass mesh (rect or rounded superellipse) with right-side-up planar [0..1] UVs."""
    bm = bmesh.new()
    uv_layer = bm.loops.layers.uv.verify()
    hw = width * 0.5
    hh = height * 0.5
    # Facing rearward (+Y in Blender -> -Z in glTF) when normal_y_sign > 0.
    if superellipse_p is not None:
        verts = []
        for k in range(segs):
            ang = (2.0 * math.pi * k) / segs
            c, s = math.cos(ang), math.sin(ang)
            lx = math.copysign(abs(c) ** (2.0 / superellipse_p), c) * hw
            lz = math.copysign(abs(s) ** (2.0 / superellipse_p), s) * hh
            verts.append(bm.verts.new((lx, 0.0, lz)))
        f = bm.faces.new(verts if normal_y_sign > 0 else list(reversed(verts)))
        for loop in f.loops:
            co = loop.vert.co
            u = (co.x / max(width, 1e-5)) + 0.5
            v = (co.z / max(height, 1e-5)) + 0.5
            loop[uv_layer].uv = (u if normal_y_sign > 0 else 1.0 - u, v)
    else:
        v0 = bm.verts.new((-hw, 0.0, -hh))
        v1 = bm.verts.new((hw, 0.0, -hh))
        v2 = bm.verts.new((hw, 0.0, hh))
        v3 = bm.verts.new((-hw, 0.0, hh))
        f = bm.faces.new((v0, v1, v2, v3) if normal_y_sign > 0 else (v3, v2, v1, v0))
        uvs = [(0.0, 0.0), (1.0, 0.0), (1.0, 1.0), (0.0, 1.0)] if normal_y_sign > 0 else [(0.0, 1.0), (1.0, 1.0), (1.0, 0.0), (0.0, 0.0)]
        for loop, uv in zip(f.loops, uvs):
            loop[uv_layer].uv = uv
    mesh = bpy.data.meshes.new(obj_name)
    bm.to_mesh(mesh)
    bm.free()
    mesh.materials.append(mat)
    mesh.update()
    obj = bpy.data.objects.new(obj_name, mesh)
    obj.location = Vector(center)
    if yaw_rad != 0.0:
        obj.rotation_euler = (0.0, 0.0, yaw_rad)
    bpy.context.collection.objects.link(obj)
    if parent is not None:
        obj.parent = parent
    return obj


def build_sculpted_mirror(bm_paint, bm_trim, bm_glass_unused, side):
    """
    Sculpted, fully closed BMW E92-style body-mounted wing mirror:
      1. Sleek closed triangular sail-panel mount tucked flush to the A-pillar corner.
      2. Wide sculpted swept-wing neck blending seamlessly into the lower-inner mirror cap.
      3. Smooth superellipse aero cap with strictly coplanar rear bezel & flush mirror glass.
    """
    # Exact exterior A-pillar / beltline corner
    bx = side * (body_half_width(-0.56) - 0.068)
    bz = body_belt_z(-0.56) - 0.008
    # Tighter, sportier OEM stance (no lollipop stalk!)
    mx = side * (HALF_WID + 0.036)
    my = -0.512
    mz = bz + 0.064
    yaw = side * math.radians(-10.0)  # subtle inward cant toward driver

    def rot_pt(lx, ly, lz):
        ca, sa = math.cos(yaw), math.sin(yaw)
        return (mx + lx * ca - ly * sa, my + lx * sa + ly * ca, mz + lz)

    # 1. Sleek closed triangular sail-panel base flush against exterior A-pillar slope
    sp_in = [
        (bx - side * 0.002, -0.655, bz - 0.010),
        (bx - side * 0.002, -0.498, bz - 0.010),
        (bx - side * 0.006, -0.518, bz + 0.094),
    ]
    sp_out = [
        (bx + side * 0.018, -0.635, bz - 0.004),
        (bx + side * 0.024, -0.506, bz - 0.002),
        (bx + side * 0.016, -0.520, bz + 0.084),
    ]
    sail_in_v = [bm_trim.verts.new(p) for p in sp_in]
    sail_out_v = [bm_trim.verts.new(p) for p in sp_out]
    for i in range(3):
        j = (i + 1) % 3
        bm_trim.faces.new((sail_in_v[i], sail_in_v[j], sail_out_v[j], sail_out_v[i]) if side > 0
                          else (sail_out_v[i], sail_out_v[j], sail_in_v[j], sail_in_v[i]))
    bm_trim.faces.new(sail_out_v if side > 0 else list(reversed(sail_out_v)))
    bm_trim.faces.new(list(reversed(sail_in_v)) if side > 0 else sail_in_v)

    # 2. Short, wide, sculpted swept-wing arm bridging sail panel seamlessly into mirror cap
    arm_stations = [
        (bx + side * 0.018, -0.548, bz + 0.032, 0.044, 0.030),
        (lerp(bx + side * 0.018, mx - side * 0.040, 0.55), -0.530, lerp(bz + 0.032, mz - 0.010, 0.55), 0.038, 0.026),
        (mx - side * 0.036, my - 0.012, mz - 0.008, 0.036, 0.028),
    ]
    arm_rings = []
    for ax, ay, az, ry, rz in arm_stations:
        ring = []
        for k in range(10):
            ang = (2.0 * math.pi * k) / 10.0
            ring.append((ax, ay + math.cos(ang) * ry, az + math.sin(ang) * rz))
        arm_rings.append(ring)
    arm_vg = add_lofted_grid(bm_trim, arm_rings, close_v=True, flip=(side < 0))
    bm_trim.faces.new(list(reversed(arm_vg[0])) if side > 0 else arm_vg[0])
    bm_trim.faces.new(arm_vg[-1] if side > 0 else list(reversed(arm_vg[-1])))

    # 3. Smooth closed aerodynamic mirror cap (local X width, -Y dome nose, +Y flat coplanar bezel)
    def superellipse(hw, hh, ang, p=2.6):
        c, s = math.cos(ang), math.sin(ang)
        sx = math.copysign(abs(c) ** (2.0 / p), c) * hw
        sz = math.copysign(abs(s) ** (2.0 / p), s) * hh
        return sx, sz

    segs = 20
    # Rear rim (ly = +0.030) is STRICTLY planar (no y_sweep) so bezel & glass never intersect!
    slices = [
        (+0.030, 0.080, 0.050, 0.000, 0.000),   # strictly planar rear bezel lip
        (+0.020, 0.082, 0.052, 0.000, 0.002),   # smooth shoulder roll
        (+0.002, 0.081, 0.051, -0.002, 0.004),  # crown peak
        (-0.018, 0.074, 0.045, -0.005, 0.004),  # mid taper
        (-0.038, 0.058, 0.033, -0.009, 0.003),  # front aero slope
        (-0.052, 0.032, 0.016, -0.013, 0.001),  # rounded nose collar
    ]
    cap_rings = []
    for ly, hw, hh, dx, dz in slices:
        ring = []
        for k in range(segs):
            ang = (2.0 * math.pi * k) / segs
            lx, lz = superellipse(hw, hh, ang)
            # Only curve the forward nose slices; keep the rear bezel slice strictly flat!
            y_curve = 0.0 if ly >= +0.029 else (-0.008 * (lx * side / 0.082) * clamp((0.030 - ly) / 0.060, 0.0, 1.0))
            ring.append(rot_pt(lx + dx * side, ly + y_curve, lz + dz))
        cap_rings.append(ring)
    cap_vg = add_lofted_grid(bm_paint, cap_rings, close_v=True, flip=False)
    nose_tip = bm_paint.verts.new(rot_pt(-0.015 * side, -0.058, 0.000))
    for k in range(segs):
        k2 = (k + 1) % segs
        bm_paint.faces.new((cap_vg[-1][k], nose_tip, cap_vg[-1][k2]))

    # 4. Strictly coplanar dark matte rear bezel frame + recessed backing plane
    bezel_outer = []
    bezel_inner = []
    for k in range(segs):
        ang = (2.0 * math.pi * k) / segs
        lx_o, lz_o = superellipse(0.080, 0.050, ang)
        lx_i, lz_i = superellipse(0.072, 0.043, ang)
        bezel_outer.append(bm_trim.verts.new(rot_pt(lx_o, +0.030, lz_o)))
        bezel_inner.append(bm_trim.verts.new(rot_pt(lx_i, +0.025, lz_i)))
    for k in range(segs):
        k2 = (k + 1) % segs
        bm_trim.faces.new((bezel_outer[k], bezel_outer[k2], bezel_inner[k2], bezel_inner[k]))
    bm_trim.faces.new(list(reversed(bezel_inner)))

    # Return strictly coplanar superellipse mirror glass (3.5mm in front of backing, 1.5mm recessed inside lip)
    glass_center = rot_pt(0.0, +0.0285, 0.0)
    return glass_center, (0.140, 0.082), yaw


def build_exterior_details(bm_paint, bm_trim, bm_chrome, bm_clear,
                           bm_hl_fl, bm_hl_fr, bm_tl_rl, bm_tl_rr, bm_glass):
    # 1. Twin Kidney Front Grilles (seated cleanly at exact front_fascia_y)
    for side in (-1.0, 1.0):
        cx = side * 0.195
        cz = 0.492
        fy = front_fascia_y(cx, cz)
        yaw = side * math.radians(6)
        rot = (math.radians(6), 0.0, yaw)
        add_box(bm_trim, (cx, fy + 0.004, cz), (0.292, 0.024, 0.138), rot_euler=rot)
        w, h, t = 0.150, 0.072, 0.016
        add_box(bm_chrome, (cx, fy - 0.010, cz + h), (w * 2.0 + t, 0.018, t), rot_euler=rot)
        add_box(bm_chrome, (cx, fy - 0.010, cz - h), (w * 2.0 + t, 0.018, t), rot_euler=rot)
        add_box(bm_chrome, (cx - w, fy - 0.010, cz), (t, 0.018, h * 2.0 + t), rot_euler=rot)
        add_box(bm_chrome, (cx + w, fy - 0.010, cz), (t, 0.018, h * 2.0 + t), rot_euler=rot)
        for s in range(9):
            sx = cx - 0.118 + s * (0.236 / 8.0)
            add_box(bm_trim, (sx, fy - 0.004, cz), (0.008, 0.020, 0.128), rot_euler=rot)

    # 2. Wide lower front bumper air dam + chin splitter tucked flush to bumper curve
    add_box(bm_trim, (0.0, -2.346, 0.285), (0.64, 0.032, 0.130))
    # Chin splitter lip aligned snugly along extruded front bumper lower edge
    add_box(bm_trim, (0.0, -2.330, 0.184), (0.76, 0.048, 0.020))
    # Front & rear dark matte horizontal crash beams (visible when bumpers detach!)
    add_box(bm_trim, (0.0, -2.14, 0.42), (1.14, 0.12, 0.14))
    add_box(bm_trim, (0.0, 2.14, 0.46), (1.18, 0.12, 0.14))
    for side in (-1.0, 1.0):
        fx, fz = side * 0.56, 0.292
        fy = front_fascia_y(fx, fz)
        yaw = side * math.radians(20)
        add_box(bm_trim, (fx, fy - 0.004, fz), (0.24, 0.024, 0.118), rot_euler=(0.0, 0.0, yaw))
        add_cylinder_tube(bm_chrome, (fx, fy - 0.020, fz), (fx, fy - 0.004, fz), 0.036, 0.036, segs=16)

    # 3. Recessed hood vent slats (aligned flush to hood surface slope)
    for side in (-1.0, 1.0):
        vx, vy = side * 0.28, -1.44
        vz = hood_surface_z(vx, vy) + 0.004
        pitch = hood_slope_pitch(vx, vy)
        add_box(bm_trim, (vx, vy, vz), (0.12, 0.24, 0.008), rot_euler=(pitch, 0.0, side * math.radians(-8)))

    # 4. Headlights with GTA IV depth: dark housing + dual glowing angel-eye halo rings + clear lens
    for side, bm_hl in ((-1.0, bm_hl_fl), (1.0, bm_hl_fr)):
        hx, hz = side * 0.54, 0.535
        hy = front_fascia_y(hx, hz) - 0.012
        yaw = side * math.radians(24)
        rot = (math.radians(8), 0.0, yaw)
        add_box(bm_trim, (hx, hy + 0.012, hz), (0.31, 0.032, 0.105), rot_euler=rot)
        for off in (-0.072, 0.068):
            px = hx + off * math.cos(yaw)
            py = hy + off * math.sin(yaw) - 0.004
            pz = hz + (0.005 if off > 0 else -0.004)
            r_halo = 0.036
            ring_pts = []
            for k in range(14):
                a = (2.0 * math.pi * k) / 14.0
                lx = math.cos(a) * r_halo
                lz = math.sin(a) * r_halo
                ring_pts.append((px + lx * math.cos(yaw), py + lx * math.sin(yaw), pz + lz))
            for k in range(14):
                add_cylinder_tube(bm_hl, ring_pts[k], ring_pts[(k + 1) % 14], 0.006, 0.006, segs=4, cap=False)
            add_cylinder_tube(bm_hl, (px, py - 0.002, pz), (px, py + 0.008, pz), 0.017, 0.019, segs=10)
        # Flush transparent clear lens cover in front of halos
        add_box(bm_clear, (hx, hy - 0.012, hz), (0.318, 0.010, 0.108), rot_euler=rot)

    # 5. Taillights: wraparound L-shaped recessed housings + glowing red light bars + clear lens
    for side, bm_tl in ((-1.0, bm_tl_rl), (1.0, bm_tl_rr)):
        tx, tz = side * 0.52, 0.725
        ty = rear_fascia_y(tx, tz) + 0.012
        yaw = side * math.radians(-20)
        rot = (math.radians(-4), 0.0, yaw)
        add_box(bm_trim, (tx, ty - 0.010, tz), (0.34, 0.030, 0.132), rot_euler=rot)
        add_box(bm_tl, (tx, ty + 0.006, tz - 0.032), (0.30, 0.014, 0.028), rot_euler=rot)
        add_box(bm_tl, (tx, ty + 0.006, tz + 0.024), (0.25, 0.014, 0.022), rot_euler=rot)
        add_box(bm_tl, (tx + side * 0.125, ty - 0.026, tz), (0.036, 0.058, 0.095),
                rot_euler=(0.0, 0.0, side * math.radians(-42)))
        add_box(bm_clear, (tx, ty + 0.014, tz), (0.348, 0.010, 0.136), rot_euler=rot)

    # 6. Rear license plate pocket + dark multi-fin diffuser tucked flush to rear bumper curve
    ly = rear_fascia_y(0.0, 0.61)
    add_box(bm_trim, (0.0, ly - 0.002, 0.61), (0.42, 0.022, 0.115))
    dy = rear_fascia_y(0.0, 0.295) - 0.008
    add_box(bm_trim, (0.0, dy, 0.295), (0.64, 0.034, 0.105))
    for fx in (-0.16, -0.05, 0.05, 0.16):
        add_box(bm_trim, (fx, dy + 0.018, 0.278), (0.012, 0.024, 0.088))
    for side in (-1.0, 1.0):
        for dx in (-0.052, 0.052):
            ex = side * 0.34 + dx
            add_cylinder_tube(bm_chrome, (ex, 2.04, 0.245), (ex, 2.310, 0.245), 0.037, 0.037, segs=14, cap=False)
            add_cylinder_tube(bm_trim, (ex, 2.06, 0.245), (ex, 2.306, 0.245), 0.029, 0.029, segs=14, cap=True)

    # 7. Recessed door-handle finger pockets (BMW sail-panel mirrors built separately!)
    for side in (-1.0, 1.0):
        hx = side * (body_half_width(0.46) - 0.008)
        hz = body_belt_z(0.46) - 0.115
        add_box(bm_trim, (hx - side * 0.008, 0.46, hz), (0.018, 0.175, 0.044))

    # 9. Shark-fin roof antenna (cleanly seated on rear roof)
    fin_y, fin_z = 0.56, roof_center_z(0.56)
    fin_pts = [
        [(-0.020, fin_y - 0.09, fin_z - 0.004), (0.0, fin_y - 0.08, fin_z + 0.004), (0.020, fin_y - 0.09, fin_z - 0.004)],
        [(-0.016, fin_y + 0.02, fin_z - 0.006), (0.0, fin_y + 0.04, fin_z + 0.064), (0.016, fin_y + 0.02, fin_z - 0.006)],
        [(-0.008, fin_y + 0.09, fin_z - 0.012), (0.0, fin_y + 0.09, fin_z + 0.054), (0.008, fin_y + 0.09, fin_z - 0.012)],
    ]
    add_lofted_grid(bm_paint, fin_pts, flip=False)

    # 10. Subtle inset panel shut-lines
    for side in (-1.0, 1.0):
        pts = []
        for y in (-2.00, -1.70, -1.35, -1.00, -0.80):
            x = side * (body_half_width(y) - 0.24)
            z = hood_surface_z(x, y) + 0.003
            pts.append((x, y, z))
        for i in range(len(pts) - 1):
            add_cylinder_tube(bm_trim, pts[i], pts[i + 1], 0.0035, 0.0035, segs=6)
        for yd in (-0.72, 0.62):
            xw = body_half_width(yd) - 0.003
            add_cylinder_tube(bm_trim, (side * xw, yd, body_bottom_z(yd) + 0.08),
                              (side * (xw - 0.03), yd, body_belt_z(yd) - 0.02), 0.0035, 0.0035, segs=6)
        tpts = []
        for y in (1.66, 1.88, 2.08, 2.22):
            x = side * (body_half_width(y) - 0.22)
            z = body_belt_z(y) + (body_center_z(y) - body_belt_z(y)) * 0.26 + 0.003
            tpts.append((x, y, z))
        for i in range(len(tpts) - 1):
            add_cylinder_tube(bm_trim, tpts[i], tpts[i + 1], 0.0035, 0.0035, segs=6)


# ---------------------------------------------------------------------------
# BMW Sport Cabin Interior (Sculpted Seats, Exact Aligned Headrests, Console)
# ---------------------------------------------------------------------------
def add_sculpted_seat(bm_int, bm_trim, bm_chrome, sx, base_y, base_z,
                      width=0.46, pan_len=0.48, back_h=0.56, recline_deg=16.0,
                      hr_w=0.25, hr_h=0.19, hr_d=0.12, is_front=True):
    """
    Builds a contoured BMW-style sport seat where the backrest, twin chrome
    headrest posts, and sculpted headrest share ONE exact recline axis vector
    so headrests stay 100% aligned with the seatback (zero offset/gap).
    """
    rec = math.radians(recline_deg)
    # In Blender (-Y forward, +Z up), reclining top (+Z) toward rear (+Y) is rotation -rec around +X
    rot_back = (-rec, 0.0, 0.0)
    up_dir = Vector((0.0, math.sin(rec), math.cos(rec)))
    fwd_dir = Vector((0.0, -math.cos(rec), math.sin(rec)))

    if is_front:
        # Side seat base trim + power adjustment bezel
        add_rounded_box(bm_trim, (sx, base_y - 0.16, base_z - 0.075), (width * 0.94, pan_len * 0.88, 0.095), bevel_offset=0.014, segments=1)
        # Center seat cushion pan + rounded thigh support
        add_rounded_box(bm_int, (sx, base_y - 0.18, base_z), (width * 0.64, pan_len, 0.110), bevel_offset=0.028, segments=2)
        # Sculpted angled thigh side bolsters
        for bside in (-1.0, 1.0):
            bx = sx + bside * (width * 0.37)
            add_rounded_box(bm_int, (bx, base_y - 0.18, base_z + 0.030), (width * 0.24, pan_len * 0.95, 0.120),
                            rot_euler=(0.0, bside * math.radians(-14), 0.0), bevel_offset=0.028, segments=2)
        # Inboard seatbelt buckle latch
        inboard = -1.0 if sx > 0 else 1.0
        add_rounded_box(bm_trim, (sx + inboard * (width * 0.54), base_y - 0.02, base_z + 0.065), (0.032, 0.065, 0.085), bevel_offset=0.008, segments=1)

    # Backrest base hinge point
    hinge = Vector((sx, base_y + 0.05, base_z + 0.01))
    back_center = hinge + up_dir * (back_h * 0.50)
    # Contoured rounded central backrest panel
    add_rounded_box(bm_int, back_center, (width * 0.68, 0.125, back_h), rot_euler=rot_back, bevel_offset=0.034, segments=2)
    shoulder = hinge + up_dir * back_h
    # Sculpted rounded side torso bolsters flanking backrest along exact recline axis
    for bside in (-1.0, 1.0):
        bx_off = Vector((bside * width * 0.37, 0.0, 0.0))
        b_center = back_center + bx_off + fwd_dir * 0.028
        add_rounded_box(bm_int, b_center, (width * 0.22, 0.140, back_h * 0.88),
                        rot_euler=(-rec, bside * math.radians(-12), 0.0), bevel_offset=0.032, segments=2)

    # Twin chrome headrest posts rising STRICTLY along up_dir from backrest top
    post_len = 0.095 if is_front else 0.070
    for pside in (-1.0, 1.0):
        p0 = shoulder + Vector((pside * 0.068, 0.0, 0.0)) - up_dir * 0.025
        p1 = p0 + up_dir * (post_len + 0.055)
        add_cylinder_tube(bm_chrome, p0, p1, 0.0085, 0.0085, segs=8)

    # Plush rounded BMW headrest centered strictly along up_dir above the posts
    hr_center = shoulder + up_dir * (post_len + hr_h * 0.38) + fwd_dir * 0.012
    add_rounded_box(bm_int, hr_center, (hr_w, hr_d, hr_h), rot_euler=rot_back, bevel_offset=0.036, segments=2)


def build_steering_wheel_rig(mats, chassis_root):
    """
    Separate turnable LHD steering wheel rig:
      - steering_wheel_pivot (Empty at hub center, tilted 22 deg up toward driver so local +Z is column spin axis)
      - steering_wheel_mesh  (child at (0,0,0), rim strictly in local X-Y plane, 100% matte interior_dark)
    """
    sw_pos = (-0.36, -0.31, 0.785)
    # In Blender (-Y forward, +Z up): local +Z initially points straight up (0,0,1).
    # Rotating by -(90 - 22) = -68 deg around +X tilts local +Z rearward (+Y, toward driver) pitched 22 deg up.
    sw_pitch_deg = 22.0
    sw_rot_euler = (math.radians(-(90.0 - sw_pitch_deg)), 0.0, 0.0)

    pivot = bpy.data.objects.new("steering_wheel_pivot", None)
    pivot.empty_display_type = "ARROWS"
    pivot.empty_display_size = 0.12
    pivot.location = Vector(sw_pos)
    pivot.rotation_euler = Euler(sw_rot_euler, "XYZ")
    bpy.context.collection.objects.link(pivot)
    pivot.parent = chassis_root

    bm = bmesh.new()
    sw_r = 0.172
    tube_r = 0.019
    segs = 28
    ring_segs = 10
    torus_rings = []
    for k in range(segs):
        theta = 2.0 * math.pi * k / segs
        ct, st = math.cos(theta), math.sin(theta)
        ring = []
        for j in range(ring_segs):
            phi = 2.0 * math.pi * j / ring_segs
            r_maj = sw_r + tube_r * math.cos(phi)
            ring.append((r_maj * ct, r_maj * st, tube_r * math.sin(phi)))
        torus_rings.append(ring)
    add_lofted_grid(bm, torus_rings, close_u=True, close_v=True, flip=False)
    # Matte airbag boss & hub strictly centered at (0,0,0) in local X-Y plane
    add_cylinder_tube(bm, (0.0, 0.0, -0.045), (0.0, 0.0, 0.022), 0.056, 0.048, segs=12)
    # 3 matte spokes (left, right, bottom) — ZERO chrome or metallic parts!
    for ang in (0.0, math.pi, -math.pi * 0.5):
        sp = (math.cos(ang) * sw_r, math.sin(ang) * sw_r, 0.0)
        add_cylinder_tube(bm, (0.0, 0.0, 0.0), sp, 0.017, 0.013, segs=6)

    wheel_mesh = finish_object(bm, "steering_wheel_mesh", mats["interior_dark"],
                               parent=pivot, sharp_angle_deg=45.0)
    wheel_mesh.location = (0.0, 0.0, 0.0)
    wheel_mesh.rotation_euler = (0.0, 0.0, 0.0)

    return pivot, wheel_mesh, {
        "pivot_blender": [round(v, 4) for v in sw_pos],
        "pivot_gltf": [round(sw_pos[0], 4), round(sw_pos[2], 4), round(-sw_pos[1], 4)],
        "column_pitch_deg": sw_pitch_deg,
        "pivot_rotation_euler_deg_blender": [round(math.degrees(a), 3) for a in sw_rot_euler],
        "spin_axis": "local Z",
    }


def build_interior(bm_int, bm_trim, bm_chrome, bm_under):
    # Sealed cabin floor + continuous footwell extending far forward under the dash
    add_box(bm_int, (0.0, 0.14, 0.25), (1.42, 1.98, 0.06))
    # Full-width sealed interior firewall bulkhead closing engine bay completely (y = -0.80, z: 0.22..0.90)
    add_box(bm_int, (0.0, -0.82, 0.56), (1.48, 0.10, 0.72))
    # Angled toe-board / footwell slope bridging floorpan smoothly into firewall
    add_box(bm_int, (0.0, -0.74, 0.36), (1.42, 0.28, 0.08), rot_euler=(math.radians(-32), 0.0, 0.0))
    # Lower dashboard under-cowl & windshield-cowl seal closing gap above pedals/column
    add_box(bm_int, (0.0, -0.66, 0.58), (1.44, 0.36, 0.06))
    add_box(bm_under, (0.0, -0.80, 0.87), (1.46, 0.22, 0.08))
    # Side kick-panel bulkheads sealing left/right A-pillar footwell corners
    for side in (-1.0, 1.0):
        add_box(bm_int, (side * 0.69, -0.66, 0.54), (0.08, 0.42, 0.62))

    # Rear quarter interior side panels ONLY behind B-pillar (y >= 0.22) so open doorways are 100% clear!
    # Plus brushed metallic BMW door-sill scuff plates along the rocker entry!
    for side in (-1.0, 1.0):
        add_box(bm_int, (side * 0.67, 0.62, 0.50), (0.075, 0.72, 0.42))
        add_box(bm_chrome, (side * 0.72, -0.18, 0.285), (0.075, 0.68, 0.016))

    # Sweeping rounded BMW driver-focused dashboard (no sharp brick edges!)
    add_rounded_box(bm_int, (0.0, -0.59, 0.71), (1.38, 0.42, 0.25), bevel_offset=0.052, segments=2)
    # Lower softly curved glovebox / knee bolster sweep
    add_rounded_box(bm_int, (0.34, -0.60, 0.56), (0.64, 0.30, 0.19), rot_euler=(math.radians(16), 0.0, 0.0), bevel_offset=0.036, segments=1)
    # Driver-side knee bolster closing gap under column
    add_rounded_box(bm_int, (-0.36, -0.60, 0.56), (0.62, 0.30, 0.19), rot_euler=(math.radians(16), 0.0, 0.0), bevel_offset=0.032, segments=1)
    # Instrument binnacle hood on FL driver side (-X = -0.36)
    add_rounded_box(bm_trim, (-0.36, -0.52, 0.855), (0.34, 0.24, 0.105), bevel_offset=0.034, segments=2)
    # Sleek thin-bezel center iDrive infotainment screen & angled climate stack
    add_rounded_box(bm_trim, (0.0, -0.52, 0.865), (0.25, 0.032, 0.125), rot_euler=(math.radians(-6), 0.0, math.radians(-5)), bevel_offset=0.008, segments=1)
    add_rounded_box(bm_trim, (0.0, -0.44, 0.675), (0.25, 0.14, 0.24), rot_euler=(math.radians(-18), 0.0, 0.0), bevel_offset=0.022, segments=1)

    # Rounded center console tunnel flowing cleanly between front seats
    add_rounded_box(bm_int, (0.0, -0.02, 0.41), (0.28, 1.18, 0.28), bevel_offset=0.032, segments=1)
    add_rounded_box(bm_trim, (0.0, -0.18, 0.555), (0.23, 0.64, 0.042), bevel_offset=0.012, segments=1)
    # Gear shifter stalk & sculpted rounded knob
    add_cylinder_tube(bm_trim, (-0.02, -0.26, 0.56), (-0.02, -0.24, 0.675), 0.016, 0.022, segs=10)
    add_rounded_box(bm_chrome, (-0.02, -0.24, 0.688), (0.038, 0.056, 0.028), bevel_offset=0.010, segments=1)
    # BMW iDrive rotary controller dial
    add_cylinder_tube(bm_chrome, (0.02, -0.08, 0.575), (0.02, -0.08, 0.602), 0.032, 0.030, segs=16)
    # Plush rounded center armrest lid
    add_rounded_box(bm_int, (0.0, 0.26, 0.598), (0.23, 0.40, 0.082), bevel_offset=0.024, segments=2)

    # Static matte steering column shroud (wheel itself lives in steering_wheel_pivot rig!)
    add_cylinder_tube(bm_int, (-0.36, -0.35, 0.77), (-0.36, -0.58, 0.675), 0.044, 0.052, segs=10)

    # Interior rear-view mirror suspended from upper windshield header
    add_cylinder_tube(bm_trim, (0.0, -0.18, 1.29), (0.0, -0.18, 1.225), 0.012, 0.010, segs=6)
    add_rounded_box(bm_trim, (0.0, -0.18, 1.215), (0.21, 0.045, 0.068), bevel_offset=0.014, segments=1)

    # Front sculpted BMW sport bucket seats (exact recline-aligned headrests!)
    for side in (-1.0, 1.0):
        add_sculpted_seat(bm_int, bm_trim, bm_chrome, sx=side * 0.36,
                          base_y=0.22, base_z=0.39, width=0.47, pan_len=0.49,
                          back_h=0.56, recline_deg=17.0, hr_w=0.25, hr_h=0.19, hr_d=0.12, is_front=True)

    # Rear bench seat cushion + two contoured rear backrests with exact aligned headrests
    add_box(bm_int, (0.0, 0.88, 0.40), (1.22, 0.44, 0.15))
    add_cylinder_tube(bm_int, (-0.60, 0.66, 0.415), (0.60, 0.66, 0.415), 0.065, 0.065, segs=10)
    for side in (-1.0, 1.0):
        add_sculpted_seat(bm_int, bm_trim, bm_chrome, sx=side * 0.34,
                          base_y=1.08, base_z=0.45, width=0.52, pan_len=0.40,
                          back_h=0.46, recline_deg=20.0, hr_w=0.23, hr_h=0.15, hr_d=0.10, is_front=False)
    # Rear parcel shelf meeting rear backlight base cleanly
    add_box(bm_int, (0.0, 1.40, 0.90), (1.22, 0.44, 0.06))
    # Return center & size of interior rear-view mirror glass face (rearward = +Y in Blender)
    return (0.0, -0.155, 1.215), (0.186, 0.050)


# ---------------------------------------------------------------------------
# Hero Standalone Wheel & Brake Caliper Templates (Higher smoothness for close-up)
# ---------------------------------------------------------------------------
def build_hero_wheel_and_caliper(mats):
    bm_tyre = bmesh.new()
    bm_rim = bmesh.new()
    bm_rotor = bmesh.new()
    bm_chrome = bmesh.new()

    segs = 32
    hw = TYRE_WIDTH * 0.5
    tyre_profile = [
        (-hw + 0.012, RIM_RADIUS),
        (-hw, RIM_RADIUS + 0.032),
        (-hw + 0.004, TYRE_RADIUS - 0.022),
        (-hw + 0.024, TYRE_RADIUS - 0.003),
        (-hw * 0.45, TYRE_RADIUS),
        (-hw * 0.36, TYRE_RADIUS - 0.005),
        (-hw * 0.27, TYRE_RADIUS),
        (hw * 0.27, TYRE_RADIUS),
        (hw * 0.36, TYRE_RADIUS - 0.005),
        (hw * 0.45, TYRE_RADIUS),
        (hw - 0.024, TYRE_RADIUS - 0.003),
        (hw - 0.004, TYRE_RADIUS - 0.022),
        (hw, RIM_RADIUS + 0.032),
        (hw - 0.012, RIM_RADIUS),
    ]
    rings = []
    for k in range(segs):
        ang = (2.0 * math.pi * k) / segs
        ca, sa = math.cos(ang), math.sin(ang)
        rings.append([(px, ca * pr, sa * pr) for (px, pr) in tyre_profile])
    add_lofted_grid(bm_tyre, rings, close_u=True, close_v=True, flip=False)

    rim_profile = [
        (-hw + 0.022, RIM_RADIUS - 0.018),
        (-hw + 0.022, RIM_RADIUS + 0.003),
        (hw - 0.010, RIM_RADIUS + 0.003),
        (hw - 0.004, RIM_RADIUS - 0.012),
        (hw - 0.026, RIM_RADIUS - 0.020),
        (-hw + 0.026, RIM_RADIUS - 0.022),
    ]
    rim_rings = []
    for k in range(segs):
        ang = (2.0 * math.pi * k) / segs
        ca, sa = math.cos(ang), math.sin(ang)
        rim_rings.append([(px, ca * pr, sa * pr) for (px, pr) in rim_profile])
    add_lofted_grid(bm_rim, rim_rings, close_u=True, close_v=True, flip=True)

    add_cylinder_tube(bm_rim, (hw - 0.088, 0.0, 0.0), (hw - 0.056, 0.0, 0.0), 0.072, 0.068, segs=24)
    add_cylinder_tube(bm_chrome, (hw - 0.056, 0.0, 0.0), (hw - 0.050, 0.0, 0.0), 0.032, 0.030, segs=16)

    for i in range(5):
        base_ang = (2.0 * math.pi * i) / 5.0
        for sub_off in (-0.125, 0.125):
            a = base_ang + sub_off
            p_in = (hw - 0.066, math.cos(a) * 0.062, math.sin(a) * 0.062)
            p_out = (hw - 0.020, math.cos(a) * (RIM_RADIUS - 0.016), math.sin(a) * (RIM_RADIUS - 0.016))
            add_cylinder_tube(bm_rim, p_in, p_out, 0.015, 0.012, segs=8)
        la = base_ang + math.pi / 5.0
        add_cylinder_tube(bm_chrome, (hw - 0.062, math.cos(la) * 0.048, math.sin(la) * 0.048),
                          (hw - 0.048, math.cos(la) * 0.048, math.sin(la) * 0.048), 0.008, 0.007, segs=8)

    add_cylinder_tube(bm_rotor, (hw - 0.105, 0.0, 0.0), (hw - 0.082, 0.0, 0.0), ROTOR_RADIUS, ROTOR_RADIUS, segs=32)
    add_cylinder_tube(bm_rotor, (hw - 0.082, 0.0, 0.0), (hw - 0.068, 0.0, 0.0), 0.088, 0.082, segs=20)

    wheel_obj = merge_bmesh_materials([
        (bm_tyre, mats["tyre_rubber"]),
        (bm_rim, mats["alloy_rim"]),
        (bm_rotor, mats["brake_rotor"]),
        (bm_chrome, mats["chrome_metal"]),
    ], "wheel_spin_template", sharp_angle_deg=42.0)

    bm_cal = bmesh.new()
    cal_segs = 10
    r_in, r_out = ROTOR_RADIUS - 0.032, ROTOR_RADIUS + 0.026
    x_in, x_out = hw - 0.122, hw - 0.062
    ang0, ang1 = math.radians(112), math.radians(176)
    cal_rings = []
    for k in range(cal_segs + 1):
        a = lerp(ang0, ang1, k / cal_segs)
        ca, sa = math.cos(a), math.sin(a)
        cal_rings.append([
            (x_in, ca * r_in, sa * r_in),
            (x_out, ca * r_in, sa * r_in),
            (x_out, ca * r_out, sa * r_out),
            (x_in, ca * r_out, sa * r_out),
        ])
    add_lofted_grid(bm_cal, cal_rings, close_v=True, flip=False)
    cal_obj = finish_object(bm_cal, "brake_caliper_template", mats["brake_caliper"], sharp_angle_deg=45.0)
    return wheel_obj, cal_obj


def merge_bmesh_materials(parts, obj_name, parent=None, sharp_angle_deg=38.0):
    merged_bm = bmesh.new()
    mat_list = []
    for idx, (bm, mat) in enumerate(parts):
        mat_list.append(mat)
        bmesh.ops.remove_doubles(bm, verts=bm.verts, dist=0.0004)
        bmesh.ops.recalc_face_normals(bm, faces=bm.faces)
        if sharp_angle_deg is not None:
            sharp_rad = math.radians(sharp_angle_deg)
            sharp_edges = [e for e in bm.edges if len(e.link_faces) == 2 and e.calc_face_angle(0.0) > sharp_rad]
            if sharp_edges:
                bmesh.ops.split_edges(bm, edges=sharp_edges)
        vert_map = {v.index: merged_bm.verts.new(v.co) for v in bm.verts}
        for f in bm.faces:
            try:
                nf = merged_bm.faces.new([vert_map[v.index] for v in f.verts])
                nf.material_index = idx
                nf.smooth = True
            except ValueError:
                pass
        bm.free()
    mesh = bpy.data.meshes.new(obj_name)
    merged_bm.to_mesh(mesh)
    merged_bm.free()
    for mat in mat_list:
        mesh.materials.append(mat)
    mesh.update()
    obj = bpy.data.objects.new(obj_name, mesh)
    bpy.context.collection.objects.link(obj)
    if parent is not None:
        obj.parent = parent
    return obj


# ---------------------------------------------------------------------------
# Hero Vehicle Assembly
# ---------------------------------------------------------------------------
def compute_bm_center(bm):
    if not bm.verts:
        return (0.0, 0.0, 0.0)
    n = len(bm.verts)
    return (
        sum(v.co.x for v in bm.verts) / n,
        sum(v.co.y for v in bm.verts) / n,
        sum(v.co.z for v in bm.verts) / n,
    )


def build_hero_vehicle(mats):
    chassis_root = bpy.data.objects.new("chassis_root", None)
    bpy.context.collection.objects.link(chassis_root)

    bm_paint = bmesh.new()
    bm_ws = bmesh.new()
    bm_rb = bmesh.new()
    bm_ql = bmesh.new()
    bm_qr = bmesh.new()
    bm_clear = bmesh.new()
    bm_int = bmesh.new()
    bm_trim = bmesh.new()
    bm_chrome = bmesh.new()
    bm_under = bmesh.new()
    bm_alloy = bmesh.new()
    bm_hl_fl = bmesh.new()
    bm_hl_fr = bmesh.new()
    bm_tl_rl = bmesh.new()
    bm_tl_rr = bmesh.new()

    panels = build_body_shell(bm_paint, hero_y_stations())
    build_separated_hood_boot_doors(mats, chassis_root, bm_trim)
    build_engine_and_boot(bm_int, bm_trim, bm_chrome, bm_under)
    build_greenhouse(bm_paint, bm_ws, bm_rb, bm_ql, bm_qr, bm_trim)
    build_wheel_wells_and_underbody(bm_under, bm_chrome, bm_alloy, bm_trim)
    build_exterior_details(bm_paint, bm_trim, bm_chrome, bm_clear,
                           bm_hl_fl, bm_hl_fr, bm_tl_rl, bm_tl_rr, bm_ws)
    int_mirror_center, int_mirror_size = build_interior(bm_int, bm_trim, bm_chrome, bm_under)

    # BMW-style sail-panel side mirrors mounted directly onto the body (flush at A-pillar corner)
    m_l_center, m_l_size, m_l_yaw = build_sculpted_mirror(bm_paint, bm_trim, None, -1.0)
    m_r_center, m_r_size, m_r_yaw = build_sculpted_mirror(bm_paint, bm_trim, None, 1.0)
    add_planar_mirror_quad("mirror_glass_L", m_l_center, m_l_size[0], m_l_size[1], 1.0, mats["mirror_glass"], chassis_root, yaw_rad=m_l_yaw, superellipse_p=2.6, segs=20)
    add_planar_mirror_quad("mirror_glass_R", m_r_center, m_r_size[0], m_r_size[1], 1.0, mats["mirror_glass"], chassis_root, yaw_rad=m_r_yaw, superellipse_p=2.6, segs=20)
    add_planar_mirror_quad("mirror_glass_interior", int_mirror_center, int_mirror_size[0], int_mirror_size[1], 1.0, mats["mirror_glass"], chassis_root)

    # Separate turnable matte steering wheel rig
    _sw_pivot, _sw_mesh, sw_spec = build_steering_wheel_rig(mats, chassis_root)

    # Extra lightweight dark inner backing behind bumpers & wheel aprons (part of chassis_core)
    add_box(bm_under, (0.0, -2.08, 0.41), (1.04, 0.08, 0.22))  # radiator backing (below hood nose)
    add_box(bm_under, (0.0, 2.08, 0.52), (1.16, 0.08, 0.32))   # trunk rear wall backing

    # Emit the 6 detachable body panels with centered pivots (panel_hood has rear hinge pivot)
    panel_pivots = {
        "bumper_front": (0.0, -2.20, 0.38),
        "bumper_rear": (0.0, 2.20, 0.48),
    }
    for pname, pbm in panels.items():
        piv = panel_pivots.get(pname) or compute_bm_center(pbm)
        finish_object(pbm, f"panel_{pname}", mats["body_paint"], parent=chassis_root,
                      sharp_angle_deg=36.0, pivot=piv)

    finish_object(bm_paint, "chassis_core", mats["body_paint"], parent=chassis_root, sharp_angle_deg=36.0)
    finish_object(bm_ws, "window_windshield", mats["glass_tinted"], parent=chassis_root, sharp_angle_deg=42.0)
    finish_object(bm_rb, "window_rear", mats["glass_tinted"], parent=chassis_root, sharp_angle_deg=42.0)
    finish_object(bm_ql, "window_quarter_L", mats["glass_tinted"], parent=chassis_root, sharp_angle_deg=42.0)
    finish_object(bm_qr, "window_quarter_R", mats["glass_tinted"], parent=chassis_root, sharp_angle_deg=42.0)
    finish_object(bm_clear, "chassis_glass_clear_lens", mats["glass_clear_lens"], parent=chassis_root, sharp_angle_deg=45.0)
    finish_object(bm_int, "chassis_interior_dark", mats["interior_dark"], parent=chassis_root, sharp_angle_deg=45.0)
    finish_object(bm_trim, "chassis_dark_trim", mats["dark_trim"], parent=chassis_root, sharp_angle_deg=45.0)
    finish_object(bm_chrome, "chassis_chrome_metal", mats["chrome_metal"], parent=chassis_root, sharp_angle_deg=40.0)
    finish_object(bm_under, "chassis_underbody_matte", mats["underbody_matte"], parent=chassis_root, sharp_angle_deg=50.0)
    finish_object(bm_alloy, "chassis_alloy_rim", mats["alloy_rim"], parent=chassis_root, sharp_angle_deg=45.0)
    finish_object(bm_hl_fl, "headlight_FL", mats["headlight_FL"], parent=chassis_root, sharp_angle_deg=45.0)
    finish_object(bm_hl_fr, "headlight_FR", mats["headlight_FR"], parent=chassis_root, sharp_angle_deg=45.0)
    finish_object(bm_tl_rl, "taillight_RL", mats["taillight_RL"], parent=chassis_root, sharp_angle_deg=45.0)
    finish_object(bm_tl_rr, "taillight_RR", mats["taillight_RR"], parent=chassis_root, sharp_angle_deg=45.0)

    wheel_obj, cal_obj = build_hero_wheel_and_caliper(mats)

    anchors = {}
    for name, pos in WHEEL_ANCHORS_BLENDER.items():
        emp = bpy.data.objects.new(name, None)
        emp.empty_display_type = "PLAIN_AXES"
        emp.empty_display_size = 0.16
        emp.location = pos
        bpy.context.collection.objects.link(emp)
        anchors[name] = emp

    return chassis_root, wheel_obj, cal_obj, anchors, sw_spec


# ---------------------------------------------------------------------------
# Optimized Traffic / Parked-Car LOD (~1,500 - 2,200 tris)
# ---------------------------------------------------------------------------
def build_lod_vehicle(mats):
    bm_paint = bmesh.new()
    bm_glass = bmesh.new()
    bm_trim = bmesh.new()
    bm_chrome = bmesh.new()
    bm_under = bmesh.new()
    bm_hl_fl = bmesh.new()
    bm_hl_fr = bmesh.new()
    bm_tl_rl = bmesh.new()
    bm_tl_rr = bmesh.new()
    bm_tyre = bmesh.new()
    bm_rim = bmesh.new()

    lod_y = [
        -2.29, -2.18, -2.02, -1.82, -1.70, -1.56, -1.38, -1.20, -1.04, -0.82,
        -0.52, -0.18, 0.20, 0.58, 0.92, 1.08, 1.22, 1.38, 1.54, 1.70, 1.88, 2.08, 2.22, 2.29,
    ]
    rings = []
    for y in lod_y:
        w = body_half_width(y)
        zb = body_belt_z(y)
        zc = body_center_z(y)
        az = arch_cutout_z(y)
        z_low = max(body_bottom_z(y), min(az, zb - 0.16)) if az is not None else body_bottom_z(y)
        rings.append([
            (w - 0.04, y, z_low),
            (w, y, lerp(z_low, zb, 0.36)),
            (w - 0.008, y, lerp(z_low, zb, 0.72)),
            (w - 0.06, y, zb),
            (w * 0.48, y, lerp(zb, zc, 0.68)),
            (0.0, y, zc),
        ])
    add_lofted_grid(bm_paint, rings, flip=True)
    for idx, flip_f, z_b in ((0, False, 0.175), (-1, True, 0.255)):
        r = rings[idx]
        cols = [list(reversed(r)), [(p[0], p[1], z_b) for p in reversed(r)]]
        add_lofted_grid(bm_paint, cols, flip=flip_f)
    mirror_bm_x(bm_paint)

    gh_y = [-0.78, -0.46, -0.12, 0.28, 0.68, 1.06, 1.42, 1.62]
    gh_rings = []
    for y in gh_y:
        rw = roof_half_width(y)
        zc = roof_center_z(y)
        bw = body_half_width(y) - 0.11
        bz = body_belt_z(y) - 0.01
        gh_rings.append([
            (-bw, y, bz),
            (-rw, y, zc - 0.03),
            (0.0, y, zc),
            (rw, y, zc - 0.03),
            (bw, y, bz),
        ])
    add_lofted_grid(bm_glass, gh_rings, flip=False)
    roof_pts = [
        [(-roof_half_width(y), y, roof_center_z(y) - 0.026),
         (-roof_half_width(y) * 0.5, y, roof_center_z(y) - 0.005),
         (0.0, y, roof_center_z(y) + 0.004),
         (roof_half_width(y) * 0.5, y, roof_center_z(y) - 0.005),
         (roof_half_width(y), y, roof_center_z(y) - 0.026)]
        for y in (-0.12, 0.16, 0.44, 0.68)
    ]
    add_lofted_grid(bm_paint, roof_pts, flip=False)

    # Closed underbody slab
    add_box(bm_under, (0.0, 0.0, 0.20), (1.66, 4.46, 0.07))

    # Simplified fascia trim / lights / exhausts
    for side in (-1.0, 1.0):
        fy = front_fascia_y(side * 0.19, 0.49)
        add_box(bm_trim, (side * 0.19, fy - 0.005, 0.49), (0.28, 0.025, 0.13))
        add_cylinder_tube(bm_chrome, (side * 0.34, 2.16, 0.25), (side * 0.34, 2.31, 0.25), 0.036, 0.036, segs=10)
        add_box(bm_paint, (side * (HALF_WID + 0.065), -0.49, 0.96), (0.14, 0.10, 0.080))
    add_box(bm_trim, (0.0, -2.295, 0.28), (1.06, 0.030, 0.13))
    add_box(bm_trim, (0.0, 2.292, 0.29), (1.12, 0.030, 0.12))
    add_box(bm_hl_fl, (-0.54, front_fascia_y(-0.54, 0.535) - 0.008, 0.535), (0.30, 0.024, 0.10), rot_euler=(0.0, 0.0, math.radians(-22)))
    add_box(bm_hl_fr, (0.54, front_fascia_y(0.54, 0.535) - 0.008, 0.535), (0.30, 0.024, 0.10), rot_euler=(0.0, 0.0, math.radians(22)))
    add_box(bm_tl_rl, (-0.52, rear_fascia_y(-0.52, 0.725) + 0.008, 0.725), (0.34, 0.024, 0.12), rot_euler=(0.0, 0.0, math.radians(18)))
    add_box(bm_tl_rr, (0.52, rear_fascia_y(0.52, 0.725) + 0.008, 0.725), (0.34, 0.024, 0.12), rot_euler=(0.0, 0.0, math.radians(-18)))

    # 4 merged static wheels (24-seg tyres + 20-seg rim discs with concave hub)
    for _, pos in WHEEL_ANCHORS_BLENDER.items():
        wx, wy, wz = pos
        out_s = 1.0 if wx > 0 else -1.0
        add_cylinder_tube(bm_tyre, (wx - TYRE_WIDTH * 0.5, wy, wz),
                          (wx + TYRE_WIDTH * 0.5, wy, wz), TYRE_RADIUS, TYRE_RADIUS, segs=24, cap=True)
        add_cylinder_tube(bm_rim, (wx + out_s * 0.118, wy, wz),
                          (wx + out_s * 0.130, wy, wz), RIM_RADIUS, RIM_RADIUS, segs=20, cap=True)
        add_cylinder_tube(bm_rim, (wx + out_s * 0.126, wy, wz),
                          (wx + out_s * 0.136, wy, wz), 0.075, 0.065, segs=12, cap=True)

    return merge_bmesh_materials([
        (bm_paint, mats["body_paint"]),
        (bm_glass, mats["glass_tinted"]),
        (bm_trim, mats["dark_trim"]),
        (bm_chrome, mats["chrome_metal"]),
        (bm_under, mats["underbody_matte"]),
        (bm_hl_fl, mats["headlight_FL"]),
        (bm_hl_fr, mats["headlight_FR"]),
        (bm_tl_rl, mats["taillight_RL"]),
        (bm_tl_rr, mats["taillight_RR"]),
        (bm_tyre, mats["tyre_rubber"]),
        (bm_rim, mats["alloy_rim"]),
    ], "sports_coupe_lod", sharp_angle_deg=42.0)


# ---------------------------------------------------------------------------
# Export helpers & Spec Manifest
# ---------------------------------------------------------------------------
def get_object_stats(obj):
    mesh = obj.data
    mesh.calc_loop_triangles()
    return {
        "name": obj.name,
        "vertices": len(mesh.vertices),
        "triangles": len(mesh.loop_triangles),
        "materials": [m.name for m in mesh.materials if m],
    }


def compute_world_bounds_gltf(objects):
    xs, ys, zs = [], [], []
    for obj in objects:
        if obj.type != "MESH":
            continue
        mw = obj.matrix_world
        for v in obj.data.vertices:
            wp = mw @ v.co
            xs.append(wp.x)
            ys.append(wp.z)
            zs.append(-wp.y)
    return {
        "min": [round(min(xs), 4), round(min(ys), 4), round(min(zs), 4)],
        "max": [round(max(xs), 4), round(max(ys), 4), round(max(zs), 4)],
        "size": [
            round(max(xs) - min(xs), 4),
            round(max(ys) - min(ys), 4),
            round(max(zs) - min(zs), 4),
        ],
    }


def select_only(objs):
    bpy.ops.object.select_all(action="DESELECT")
    for o in objs:
        o.select_set(True)
    if objs:
        bpy.context.view_layer.objects.active = objs[0]


def export_glb(objs, path):
    select_only(objs)
    bpy.ops.export_scene.gltf(
        filepath=path,
        export_format="GLB",
        use_selection=True,
        export_yup=True,
        export_apply=True,
        export_normals=True,
        export_materials="EXPORT",
    )


# ---------------------------------------------------------------------------
# Studio Lighting & 8-View Headless Preview Render Pass
# ---------------------------------------------------------------------------
def setup_studio(scene):
    scene.render.engine = "CYCLES"
    scene.cycles.device = "CPU"
    scene.cycles.samples = 24
    scene.cycles.use_denoising = False
    scene.cycles.max_bounces = 4
    scene.cycles.diffuse_bounces = 2
    scene.cycles.glossy_bounces = 2
    scene.cycles.transmission_bounces = 2
    scene.cycles.transparent_max_bounces = 4
    scene.render.resolution_x = 1280
    scene.render.resolution_y = 720
    scene.render.resolution_percentage = 100
    scene.render.image_settings.file_format = "PNG"
    scene.view_settings.view_transform = "AgX" if "AgX" in [i.identifier for i in scene.view_settings.bl_rna.properties["view_transform"].enum_items] else "Filmic"
    scene.view_settings.exposure = 0.25

    world = bpy.data.worlds.new("StudioWorld")
    scene.world = world
    bg = world.node_tree.nodes.get("Background")
    if bg:
        bg.inputs["Color"].default_value = (0.14, 0.16, 0.19, 1.0)
        bg.inputs["Strength"].default_value = 0.85

    bpy.ops.mesh.primitive_plane_add(size=24.0, location=(0.0, 0.0, 0.0))
    ground = bpy.context.active_object
    ground.name = "_preview_ground"
    ground.data.materials.append(make_material("_preview_ground_mat", (0.20, 0.22, 0.25), roughness=0.72))

    lights = [
        ("KeyLight", (4.5, -5.5, 4.2), (1.0, 0.96, 0.90), 580.0, 4.0),
        ("FillLight", (-5.2, -3.5, 2.8), (0.80, 0.88, 1.0), 320.0, 5.0),
        ("RimLight", (-1.5, 5.8, 3.6), (0.95, 0.97, 1.0), 460.0, 4.5),
        ("TopStrip", (0.0, 0.0, 4.8), (1.0, 1.0, 1.0), 260.0, 3.5),
    ]
    light_objs = [ground]
    for name, loc, color, energy, size in lights:
        ld = bpy.data.lights.new(name=name, type="AREA")
        ld.color = color
        ld.energy = energy
        ld.size = size
        lo = bpy.data.objects.new(name, ld)
        lo.location = loc
        direction = Vector((0.0, 0.0, 0.65)) - lo.location
        lo.rotation_euler = direction.to_track_quat("-Z", "Y").to_euler()
        bpy.context.collection.objects.link(lo)
        light_objs.append(lo)
    return light_objs


def aim_camera(cam_obj, loc, target, ortho=False, ortho_scale=5.4, lens=50.0, up_axis="Y"):
    cam_obj.location = Vector(loc)
    direction = Vector(target) - Vector(loc)
    cam_obj.rotation_euler = direction.to_track_quat("-Z", up_axis).to_euler()
    if ortho:
        cam_obj.data.type = "ORTHO"
        cam_obj.data.ortho_scale = ortho_scale
    else:
        cam_obj.data.type = "PERSP"
        cam_obj.data.lens = lens


def render_previews(wheel_obj, cal_obj):
    os.makedirs(PREVIEW_DIR, exist_ok=True)
    scene = bpy.context.scene
    studio_objs = setup_studio(scene)

    wheel_obj.hide_render = True
    cal_obj.hide_render = True
    preview_copies = []
    for _, pos in WHEEL_ANCHORS_BLENDER.items():
        w_copy = wheel_obj.copy()
        w_copy.location = pos
        w_copy.rotation_euler = (0.0, 0.0, 0.0 if pos[0] > 0 else math.pi)
        w_copy.hide_render = False
        bpy.context.collection.objects.link(w_copy)
        preview_copies.append(w_copy)

        c_copy = cal_obj.copy()
        c_copy.location = pos
        c_copy.rotation_euler = (0.0, 0.0, 0.0 if pos[0] > 0 else math.pi)
        c_copy.hide_render = False
        bpy.context.collection.objects.link(c_copy)
        preview_copies.append(c_copy)

    cam_data = bpy.data.cameras.new("PreviewCam")
    cam_obj = bpy.data.objects.new("PreviewCam", cam_data)
    bpy.context.collection.objects.link(cam_obj)
    scene.camera = cam_obj

    views = [
        ("01_front_34_revised.png", (3.8, -4.7, 1.55), (0.0, -0.05, 0.62), False, 5.4, 46.0, "Y"),
        ("02_rear_34_revised.png", (-3.8, 4.7, 1.65), (0.0, 0.05, 0.62), False, 5.4, 46.0, "Y"),
        ("03_driver_cockpit_view.png", (-0.36, 0.27, 1.139), (-0.36, -1.60, 0.72), False, 2.0, 22.0, "Y"),
        ("04_exploded_panels.png", (4.1, -4.5, 2.10), (0.0, -0.05, 0.65), False, 5.4, 42.0, "Y"),
        ("05_steering_wheel_rotated.png", (-0.36, 0.27, 1.10), (-0.36, -0.35, 0.77), False, 1.0, 32.0, "Y"),
        ("06_mirror_front.png", (-1.12, -1.18, 0.98), (-0.94, -0.52, 0.97), False, 1.0, 50.0, "Y"),
        ("07_mirror_rear.png", (-1.08, 0.16, 1.00), (-0.95, -0.50, 0.97), False, 1.0, 50.0, "Y"),
        ("08_mirror_side.png", (-1.85, -0.52, 0.98), (-0.88, -0.52, 0.96), False, 1.0, 50.0, "Y"),
    ]

    ground = studio_objs[0]
    for fname, loc, target, ortho, oscale, lens, up in views:
        ground.hide_render = False
        saved = []
        if fname == "04_exploded_panels.png":
            offsets = {
                "panel_bumper_front": (0.0, -0.38, 0.0),
                "panel_bumper_rear": (0.0, 0.38, 0.0),
                "panel_fender_FL": (-0.36, 0.0, 0.06),
                "panel_fender_FR": (0.36, 0.0, 0.06),
                "panel_quarter_RL": (-0.36, 0.0, 0.06),
                "panel_quarter_RR": (0.36, 0.0, 0.06),
            }
            for n, off in offsets.items():
                obj = bpy.data.objects.get(n)
                if obj:
                    saved.append((obj, tuple(obj.location), tuple(obj.rotation_euler)))
                    obj.location = (obj.location.x + off[0], obj.location.y + off[1], obj.location.z + off[2])
            hood = bpy.data.objects.get("panel_hood")
            if hood:
                saved.append((hood, tuple(hood.location), tuple(hood.rotation_euler)))
                hood.location = (hood.location.x, hood.location.y, hood.location.z + 0.08)
                hood.rotation_euler = (math.radians(-35.0), 0.0, 0.0)
        elif fname == "05_steering_wheel_rotated.png":
            sw_p = bpy.data.objects.get("steering_wheel_pivot")
            if sw_p:
                saved.append((sw_p, tuple(sw_p.location), tuple(sw_p.rotation_euler)))
                # Rotate +90 deg around pivot's LOCAL Z axis (column spin axis)
                sw_p.rotation_euler = (sw_p.rotation_euler.to_matrix() @ Matrix.Rotation(math.radians(90.0), 3, "Z")).to_euler("XYZ")

        aim_camera(cam_obj, loc, target, ortho=ortho, ortho_scale=oscale, lens=lens, up_axis=up)
        scene.render.filepath = os.path.join(PREVIEW_DIR, fname)
        bpy.ops.render.render(write_still=True)
        for obj, orig_loc, orig_rot in saved:
            obj.location = orig_loc
            obj.rotation_euler = orig_rot

    wheel_obj.hide_render = False
    cal_obj.hide_render = False
    for o in preview_copies + studio_objs + [cam_obj]:
        bpy.data.objects.remove(o, do_unlink=True)


# ---------------------------------------------------------------------------
# Main
# ---------------------------------------------------------------------------
def main():
    os.makedirs(OUTPUT_DIR, exist_ok=True)
    clear_scene()
    mats = create_materials()

    chassis_root, wheel_obj, cal_obj, anchors, sw_spec = build_hero_vehicle(mats)
    chassis_meshes = [o for o in chassis_root.children_recursive if o.type == "MESH"]
    chassis_empties = [o for o in chassis_root.children_recursive if o.type == "EMPTY"]
    hero_export_objs = [chassis_root] + chassis_empties + chassis_meshes + [wheel_obj, cal_obj] + list(anchors.values())

    hero_glb_path = os.path.join(OUTPUT_DIR, "sports_coupe_hero.glb")
    export_glb(hero_export_objs, hero_glb_path)

    hero_mesh_stats = [get_object_stats(o) for o in chassis_meshes + [wheel_obj, cal_obj]]
    hero_tris = sum(s["triangles"] for s in hero_mesh_stats)
    hero_verts = sum(s["vertices"] for s in hero_mesh_stats)

    if RENDER_PREVIEWS:
        render_previews(wheel_obj, cal_obj)

    lod_obj = build_lod_vehicle(mats)
    lod_glb_path = os.path.join(OUTPUT_DIR, "sports_coupe_lod.glb")
    export_glb([lod_obj], lod_glb_path)
    lod_stats = get_object_stats(lod_obj)

    wheel_dummy_objs = []
    for pos in WHEEL_ANCHORS_BLENDER.values():
        wc = wheel_obj.copy()
        wc.location = pos
        bpy.context.collection.objects.link(wc)
        wheel_dummy_objs.append(wc)
    bpy.context.view_layer.update()
    hero_bounds = compute_world_bounds_gltf(chassis_meshes + wheel_dummy_objs)
    for wc in wheel_dummy_objs:
        bpy.data.objects.remove(wc, do_unlink=True)
    lod_bounds = compute_world_bounds_gltf([lod_obj])

    used_materials = sorted({m for s in hero_mesh_stats for m in s["materials"]})
    anchors_gltf = {
        k: [round(v[0], 4), round(v[2], 4), round(-v[1], 4)]
        for k, v in WHEEL_ANCHORS_BLENDER.items()
    }

    spec = {
        "asset": "sports_coupe_gta4",
        "blender_version": bpy.app.version_string,
        "coordinate_system": {
            "source_blender": "-Y forward, +Z up, X symmetric",
            "exported_gltf": "+Z forward, +Y up, X symmetric, tyres touch Y = 0",
            "left_side_x": "negative X (FL/RL at X = -0.78, steering wheel LHD at X = -0.36)",
        },
        "target_dimensions_m": {
            "length": CAR_LENGTH,
            "width": CAR_WIDTH,
            "height": CAR_HEIGHT,
            "wheelbase": WHEELBASE,
            "track_width": TRACK_HALF * 2.0,
            "tyre_radius": TYRE_RADIUS,
            "tyre_width": TYRE_WIDTH,
            "rim_diameter": RIM_RADIUS * 2.0,
            "ground_clearance": GROUND_CLEARANCE,
        },
        "hero": {
            "file": "output/sports_coupe_hero.glb",
            "total_vertices": hero_verts,
            "total_triangles": hero_tris,
            "bounds_gltf_m": hero_bounds,
            "nodes": ["chassis_root", "steering_wheel_pivot", "wheel_spin_template", "brake_caliper_template"] + list(anchors_gltf.keys()),
            "detachable_panels": [
                "panel_bumper_front",
                "panel_bumper_rear",
                "panel_hood",
                "panel_fender_FL",
                "panel_fender_FR",
                "panel_quarter_RL",
                "panel_quarter_RR",
            ],
            "mirror_glass_nodes": [
                "mirror_glass_L",
                "mirror_glass_R",
                "mirror_glass_interior",
            ],
            "light_nodes": [
                "headlight_FL",
                "headlight_FR",
                "taillight_RL",
                "taillight_RR",
            ],
            "steering_wheel_rig": sw_spec,
            "meshes": hero_mesh_stats,
        },
        "lod": {
            "file": "output/sports_coupe_lod.glb",
            "total_vertices": lod_stats["vertices"],
            "total_triangles": lod_stats["triangles"],
            "bounds_gltf_m": lod_bounds,
            "materials": lod_stats["materials"],
        },
        "wheel_anchors_gltf": anchors_gltf,
        "materials": used_materials,
        "allowed_materials_match": set(used_materials).issubset(set(ALLOWED_MATERIALS)),
    }

    spec_path = os.path.join(OUTPUT_DIR, "car_spec.json")
    with open(spec_path, "w", encoding="utf-8") as f:
        json.dump(spec, f, indent=2)

    print(f"[generate_coupe] HERO: {hero_tris} tris, {hero_verts} verts, bounds={hero_bounds['size']}")
    print(f"[generate_coupe] LOD:  {lod_stats['triangles']} tris, {lod_stats['vertices']} verts, bounds={lod_bounds['size']}")
    print(f"[generate_coupe] Materials ({len(used_materials)}): {used_materials}")
    print(f"[generate_coupe] Spec written to {spec_path}")


if __name__ == "__main__":
    main()
