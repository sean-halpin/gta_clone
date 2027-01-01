# Pedestrian Character Conventions

Production checklist for the Blender-authored GTA IV–style pedestrian (`SKEL_Pedestrian` / `SK_Pedestrian`). It records the online references used to audit the original asset and the concrete changes applied to `scripts/generate_pedestrian.py`.

## Research Sources (Checked 2027-01-02)

| Source | Key guidance applied |
| --- | --- |
| [Khronos glTF 2.0 Specification](https://registry.khronos.org/glTF/specs/2.0/glTF-2.0.html) | Right-handed Y-up (`+Y` up, `+Z` forward), meters, triangles only, metallic-roughness PBR, roughness in G / metallic in B. |
| [Khronos 3D Commerce Real-time Asset Creation Guidelines 2.0](https://github.com/KhronosGroup/3DC-Asset-Creation/blob/main/asset-creation-guidelines/RealtimeAssetCreationGuidelines.md) | 1 unit = 1 m, bottom-center origin, single `.glb` preferred, lowercase `a-z/_/-` naming, one UV map in `0..1`, texture atlasing/channel packing (ORM = R AO / G Roughness / B Metallic), loop start/end matching, remove unused animation data. |
| [Vulkan glTF Character Pipeline — Blender Workflow](https://docs.vulkan.org/tutorial/latest/Advanced_glTF/Tooling_Production_Pipeline/02_blender_workflow.html) | Enforce a naming contract; normalize weights; ≤4 influences per vertex; remove zero-weight groups; export from rest/bind pose; store physics metadata in glTF `extras`; export selected mesh/armature, no leaf bones. |
| [Epic — Recommended Asset Naming Conventions](https://dev.epicgames.com/documentation/en-us/unreal-engine/recommended-asset-naming-conventions-in-unreal-engine-projects) | `SK_` skeletal mesh, `SKEL_` skeleton, `PHYS_` physics asset, `M_` material, `T_` texture prefixes, `[Prefix]_[Name]_[Descriptor]`. |
| [Epic — Skeletal Mesh LODs](https://dev.epicgames.com/documentation/en-us/unreal-engine/skeletal-mesh-lods-in-unreal-engine) | Generate LOD variants at reduced triangle percentages, preserve bones/weights, support `Max Bone Influence = 4`, keep LODs on the same skeleton. |
| [MoCap Online — Character Rigging for Games](https://mocaponline.com/blogs/mocap-news/character-rigging-game-dev-guide) | A-pose rest alignment (~45° arms from horizontal); lowercase `_l`/`_r` UE5 Mannequin-style bone names (`pelvis`, `spine_01..03`, `neck_01`, `head`, `clavicle_l`, `upperarm_l`, `lowerarm_l`, `hand_l`, `thigh_l`, `calf_l`, `foot_l`, `ball_l`); consistent bone roll; root at world origin; no non-uniform scale; control rig separate from FK-only game deform skeleton. |
| [CGTyphoon — Human Rig Bone Names & Standard Hierarchy](https://cgtyphoon.com/rigging/bones-naming-in-the-human-character-rig/) | Three bones per finger (`thumb_01_l` … `pinky_03_l`); humanoid hierarchy `root → pelvis → spine_01..03 → neck_01 → head`; humanoid slots allow Unity/VRM/Unreal retargeting. |
| [Kemorig — Blender Best Practices for Building Characters](https://www.kemorig.com/documentation/blendercharacterbestpractices/) | Separate control rig from exported deform bones; root bone at the floor/origin; apply modifiers before export; keep export pieces organized. |
| [Moonjump — Level of Detail (LOD)](https://moonjump.com/game-dev-mechanics-level-of-detail-lod-how-it-works/) | Typical character LOD ratios of ~100% / ~50% / ~25% (and lower), silhouette preservation, hysteresis/screen-space switching in runtime. |

## Applied Audit: Before → After

| Area | Before | Applied Convention |
| --- | --- | --- |
| Coordinate & units | glTF `+Y` up / `+Z` forward, meters, feet at origin | Kept; documented in spec and armature extras; all object transforms identity (`rotation = 0`, `scale = 1`), no negative scale. |
| Rest pose | Arms nearly vertical (~9°), 23-bone mixed-case rig (`forearm_L`, `shin_L`, `toe_L`, `neck`). | **A-pose** with `40.9°` upper-arm abduction; **53-bone UE5 Mannequin-compatible rig**: lowercase `_l/_r` suffixes, `lowerarm`/`calf`/`ball` naming, `neck_01`, and **three-joint fingers** per hand (`thumb/index/middle/ring/pinky_01..03`, 30 finger joints total). Consistent bone rolls via `align_roll`; root at `(0,0,0)` with identity glTF rest transform. |
| Materials, UVs & textures | 9 separate flat PBR materials; no UVs; up to 24 primitives. | **Single PBR atlas material** `M_Ped_Atlas` with `UVMap` and embedded `512×512` textures `T_Ped_Atlas_BC` (base color) + `T_Ped_Atlas_ORM` (R neutral AO, G roughness, B metallic). One primitive per part = **6 draw calls** when attached. Single-sided (`use_backface_culling=True`). |
| Asset / node naming | `ped_rig`, `ped_body`, `ped_head`, `ped_arm_L`, `ped_materials`. | `SKEL_Pedestrian`, `SK_Ped_*_LOD{0,1,2}`, `SKEL_Pedestrian_Data`, `PHYS_Pedestrian`, `PHYS_Ped_<bone>`, `M_Ped_Atlas`, `T_Ped_Atlas_*`. Collections: `CHARACTER`, `Sockets`, `PHYS_Pedestrian_Ragdoll`. |
| Sockets / attachment | None. | **11 bone-parented `SOCKET_*` empties** exporting as glTF nodes with `extras.socket`: `SOCKET_Head`, `SOCKET_Neck`, `SOCKET_Shoulder_L/R`, `SOCKET_Hip_L/R`, `SOCKET_Hand_L/R`, `SOCKET_Foot_L/R`, `SOCKET_Back`. |
| Physics / ragdoll | Authored fallback action + 11 capsule metadata entries (66.8 kg), generic hidden proxies. | **`PHYS_Pedestrian` 15-body capsule contract (72.2 kg)** covering pelvis, spine_02, head, upper/lower arms, hands, thighs, calves, feet with parent links, cone/twist limits and adjacent self-collision disabled. Same data exported as glTF joint `extras.physics`; hidden `.blend` collection holds capsule meshes + constrained rigid bodies (`simulation disabled by default`). |
| Animation set | 7 clips (`Walk`, `Run`, `EnterCar`, `SitCar`, `ExitCar`, `SteerCar`, `Ragdoll`), 69 channels/clip including constant scale tracks; no finger articulation. | **8 clips** adding standard `Idle` (2.0 s loop). 30 fps; optimized to **54 channels/clip** (53 rotations + 1 root translation) with **zero scale tracks**. All loop endpoints match; `EnterCar` end / `ExitCar` start equal `SitCar` frame 1; fingers curl individually in relaxed, grip, handle-reach and ragdoll poses. |
| LODs | Single 5,252-triangle mesh. | **Three GLBs sharing skeleton, sockets, atlas, physics metadata and all 8 clips**: LOD0 `5,372` tris (104.5% of prior due articulated fingers/A-pose), LOD1 `2,466` tris (`45.9%`), LOD2 `1,178` tris (`21.9%`). Decimation preserves UVs, restricts ≤4 normalized influences, and retains per-part detach/chain restrictions. |
| Export hygiene | Exported from posed state; scale tracks kept; single material unbaked. | Exported from exact rest pose; selected armature + parts + sockets only; no leaf bones; extras enabled; embedded textures; `export_optimize_animation_keep_anim_armature=False` removes constant channels. |
| Validation | Blender-side checks + 9 GLB tests (single LOD, old names). | Generator runs **27/27 checks**; `tests/pedestrianCharacter.test.ts` now has **11 tests** independently parsing all three GLBs (material/UV/texture/PNG dimensions, sockets, physics extras, A-pose, 53 bones/weights across LODs, 8 clips/no scale tracks, Idle/Walk/Run loops, finger curl delta, seated/steering fit, transitions, ragdoll, LOD pose parity). |

## Deliberate Trade-offs / Remaining Limits

- **GTA IV-era low-poly budget:** The asset remains ~5.4k triangles / one 512² atlas. The 53-bone rig adds fingers for grip quality; it is within the 64-bone budget and humanoid mapping conventions, while still cheap enough for an NPC crowd if future runtime instancing is added.
- **Deform-only FK skeleton:** Following the control-rig vs game-rig separation, the exported rig has no IK/control bones. The Blender source is generated procedurally from `scripts/generate_pedestrian.py`; a separate artist control rig is not included.
- **Swatch atlas:** The 4×4 palette atlas intentionally reuses swatch regions instead of a unique baked AO unwrap, which is appropriate for a flat-shaded low-poly NPC and keeps texture size tiny (2 × ~160 KB). Add a unique unwrap/normal map only if a higher-detail hero variant is desired.
- **No facial/jaw/twist bones:** GTA IV-era NPC scope favors a rigid low-poly head and separate rigid detachable limbs; twist bones/facial shape keys are unnecessary at this poly count.
- **Separate LOD GLBs:** glTF 2.0 core has no skeletal LOD container and Three.js does not implement `MSFT_lod`; separate `pedestrian_lod1.glb` / `pedestrian_lod2.glb` files with identical skeleton/clips are portable and testable. Runtime `THREE.LOD`/hysteresis wiring remains future integration work.
- **Asset-only status:** `src/characters/pedestrianSpec.ts` documents the contract and helpers; the character is not yet spawned in the live game loop, so draw calls/programs remain unchanged.

## Regeneration & Verification

```bash
/Applications/Blender.app/Contents/MacOS/Blender --background --python scripts/generate_pedestrian.py
# fast export + validation only:
/Applications/Blender.app/Contents/MacOS/Blender --background --python scripts/generate_pedestrian.py -- --skip-previews
npm run typecheck
npx vitest run tests/pedestrianCharacter.test.ts
```

Preview renders (`output/previews/pedestrian/01..10_*.jpg`) include A-pose turnaround, head close-up, exploded removable parts, 3×3 action sheet (`Idle` through `Ragdoll`), seated/steering coupe fit, ragdoll, and LOD0/LOD1/LOD2 rest comparison.
