# Architecture

Canonical technical overview of **active runtime code** in `gta_clone`. Every value, flag, and path below is verified directly against `src/`. Opt-in or disabled-by-default features are explicitly labeled **(disabled by default)**.

For current metrics and historical notes see [STATUS.md](STATUS.md). For workflow rules and contracts see [AGENTS.md](../AGENTS.md).

---

## 1. Runtime Baseline & Active Guardrails

| Setting / Budget | Active Value | Source |
| --- | --- | --- |
| Renderer | WebGL2 `THREE.WebGLRenderer({ antialias: true, stencil: false, preserveDrawingBuffer: false })` | `src/main.ts` |
| Color Space / Tone Mapping | Linear HDR scene targets (`HalfFloatType`) → `ACESFilmicToneMapping` + sRGB OETF + `32³` 3D LUT in single final pass | `src/main.ts`, `src/rendering/colorGrading.ts` |
| DPR & Pixel Budget | `MAX_PIXEL_RATIO = 1.5`, `MAX_RENDER_PIXEL_BUDGET = 2,500,000` physical px; `adaptiveDpr: true` (`1.0–1.5`, smoothed hysteresis, suspended during flyby/recording) | `src/rendering/pixelBudget.ts`, `src/config/cityConfig.ts` |
| Scene-Only MSAA | Dedicated `SceneMsaaTarget` (`HalfFloatType`, `depthBuffer: true`, `stencilBuffer: false`, up to `4×` MSAA on WebGL2) blitted into `samples: 0` composer buffer before bloom | `src/main.ts` |
| Adaptive Camera `near` | Base `0.5 m` (clamped `0.1–1.0 m`, Driver View `0.065 m`); smoothly lifts to `3.0 m` between `40–280 m` altitude for 24-bit depth precision | `src/camera/cameraNear.ts` |
| Shader Program Budget | `PROGRAM_COUNT_BUDGET = 50` (recent verified runs: `45–47`) | `src/debug/perfProfiler.ts` |
| Draw Call Cap | Target `<= 150` total scene calls (recent verified runs: `82–110` peak) | `AGENTS.md`, `src/debug/perfProfiler.ts` |
| Triangle Budget | Target `<= 1.0M` active tris (`renderer.info.render.triangles` snapshotted immediately after `SceneMsaaRenderPass`; see [STATUS.md](STATUS.md) for current route status) | `AGENTS.md`, `src/main.ts` |
| Streaming Upload Cap | `315 KiB/frame` combined (`MAX_COMBINED_STREAM_UPLOAD_BYTES`), `300 KiB/frame` urgent city slice budget, `0 B` idle uploads | `src/main.ts`, `src/world/cityStreamer.ts` |
| Vertex Attribute Limit | `<= 16` WebGL2 attributes; packed `MergedPool` uses 5 attributes (`28 B/v`) | `src/world/cityBatchPool.ts` |
| Opaque Render Order | `CITY_OPAQUE = 0` → `HORIZON_IMPOSTORS = 10` → `INFINITE_GROUND = 20` → `SKY_DOME = 1000` → `TRANSPARENT_OVERLAY = 1001` | `src/rendering/renderOrder.ts` |
| Texture Anisotropy | Hero `4×` / minor `2×` capped via `CITY_CONFIG.materials.anisotropyCap: '4'` | `src/world/textureQuality.ts` |

---

## 2. Look & Feel (Visual Pipeline)

### Lighting & Time-of-Day
- **3-Light Rig + Dynamic PMREM (`src/scene/environment.ts`):** Shadow-casting `DirectionalLight`, cool/warm `HemisphereLight`, restrained `AmbientLight` floor, and `PMREMGenerator`-baked `scene.environment` updated with sky/preset changes.
- **Shared Analytic Night & Street-Canyon GLSL (`src/lighting/analyticNightLighting.ts`):** World-space C1-continuous Manhattan street-grid lighting (zero dynamic `PointLight`/`SpotLight` loops), street-canyon bounce fill (`y < 26 m`), ambient shadow floor, Golden Hour/Dusk storefront sidewalk spill, and shared height-stratified aerial perspective.
- **Zero-Recompile Toggle Hygiene:** `bloom.enabled` toggles `bloomPass.enabled` inside an always-active `EffectComposer` (except explicit dev `seamCalibrationMode`), `fogSync.enabled` pushes `scene.fog.near/far` far out instead of setting `scene.fog = null`, `lighting.enabled` / `lighting.shadowsEnabled` zero light/shadow intensities instead of flipping `visible` / `castShadow` / `shadowMap.enabled`, `ultraRealism.normalMaps` scales `normalScale` to `(0, 0)`, `materials.bakedVertexAO` mixes via `uBakedVertexAoStrength` on building facades, and `skyDome.cloudCoverage` pre-warms its cloud slice shader in `bakeInitialEnvironment()`. The `chunkShellDitherEnabled` Early-Z discard path is removed.
- **24-Hour Keyframe Rig (`src/lighting/timeOfDayRig.ts`):** Continuous time-of-day interpolation plus canonical presets (`Crisp Morning`, `Golden Hour`, `Dusk / Night`, `Overcast Rainy`) and live slider reactivity.

### Shadows
- **Snapped On-Demand PCF Shadow Map (`renderer.shadowMap.autoUpdate = false`):** Re-baked only on initial load, chunk changes, preset/sun edits, or texel-snapped target movement.
  | Mode (`lighting.shadowMode`) | Map Size | Half-Extent / Span | Snap Step | Fade Band | Forward Lead |
  | --- | --- | --- | --- | --- | --- |
  | `aaa-extended` *(default)* | `4096×4096` (capped by hardware) | `±165 m` (`330 m` span) | `~28 m` texel-exact | `155–215 m` | `45 m` free-fly (`45–110 m` driving) |
  | `legacy` *(URL `?shadowMode=legacy` / `K`)* | `2048×2048` | `±110 m` (`220 m` span) | `223` texels (`~23.97 m`) | `60–90 m` | `0 m` free-fly (`0–65 m` driving) |
- **Skyline Heightmap Raymarch (`src/lighting/horizonShadow.ts`, `src/world/horizonShadow.worker.ts`):** Centered `2 km × 2 km` `R16F` heightmap (`512×512` default = `4 m/texel`, optional `256×256` = `8 m/texel`) rasterized off-thread and shared across real building receivers, horizon impostors, and `infiniteGround.ts` using a deterministic bilinear 9-step raymarch (`worldJitterHash` removed to prevent sub-pixel shadow shimmer).
  - `aaa-extended` uses **9 exponential steps** (`[10, 20, 34, 54, 86, 134, 208, 324, 512] m`).
  - `legacy` uses **8 uniform steps** (`64 m` spacing to `512 m`).
- **Caster / Receiver Split:** Only primary massing shells cast shadows (`castShadow = true`); trim, piers, mullions, windows, water-tower legs, props, thin slabs, and the player hero vehicle (`player-hero-coupe` and all sub-parts/wheels) stay `castShadow = false, receiveShadow = true` on the cached city shadow map.
- **Dedicated `1024×1024` Per-Frame Hero Vehicle Shadow Pass (`src/lighting/heroVehicleShadow.ts`):**
  - Renders the player coupe every frame into a standalone `1024×1024` `THREE.WebGLRenderTarget` with `THREE.DepthTexture` (`DepthFormat`, `UnsignedIntType`, `NearestFilter`, `generateMipmaps = false`) and an internal texel-snapped `THREE.OrthographicCamera` (`±7.5 m` half-extent = `15 m` span → **`1.465 cm/texel`**, shifted down-sun along the ground plane at low Golden Hour elevations, `near = 2 m` / `far = 30 m`) — **zero extra Three.js `DirectionalLight`s** (preserves `NUM_DIR_LIGHTS` and program budget).
  - Consolidated into strictly **`2` draw calls** sharing **one** `MeshDepthMaterial` (`BasicDepthPacking`, `colorWrite: false`, `USE_INSTANCING` on both): (1) a 1-instance position-only `InstancedMesh` merging chassis + attached detachable body panels (synced on soft-body deformation or panel detach/reattach with zero per-frame allocations) and (2) a 4-instance `InstancedMesh` for all 4 wheels synced to live Jolt suspension/steering/spin.
  - Zero-cost idle gate skips the pass (`0` draw calls, `uHeroShadowStrength = 0.0`) whenever the player vehicle is inactive/hidden, lighting or shadows are disabled, `shadowDarkness <= 0`, or sun elevation/intensity `<= 0`. Saves/restores `renderer.shadowMap.needsUpdate` so the static city shadow map is never triggered or cleared.
  - Sampled via `uHeroShadowMap` / `uHeroShadowMatrix` / `uHeroShadowTexelSize` / `uHeroShadowStrength` with a zero-`discard` 9-tap Poisson PCF kernel, slope-scaled bias, and smooth 5% UV border fade in `src/world/infiniteGround.ts` and non-facade receivers in `src/lighting/analyticNightLighting.ts` (`uAnalyticIsBuilding < 0.5`), composited via `min(cityShadow, heroCarShadow)` before lighting multiplication so overlapping building shadows never double-darken. `sport-coupe-v3` does not self-shadow with `uHeroShadowMap`.
- **Behind-Camera Shadow Decoupling (`src/lighting/analyticNightLighting.ts`, `src/world/cityBatchPool.ts`, `src/scene/environment.ts`):**
  - All pooled shadow casters (`castShadow === true`) keep `mesh.frustumCulled = false`, stay on a **single contiguous active index range** (zero main-camera frustum or interior-hole splits in `MergedPool`), and attach a shared `customDepthMaterial` (`getChunkVisibilityDepthMaterial()`) that checks **only** `uChunkSlotVisible` (upload/commit state) and **never** `uChunkSlotFrustumVisible`.
  - Sun camera distance is `360 m` with `near = 10 m` / `far = 760 m` (`680 m` in `legacy`), keeping `180 m` tall towers `40–100 m` behind the camera inside `[near, far]` and the ortho frustum across all sun elevations (`15°–85°`). Stationary/free-fly `aaa-extended` forward lead is `45 m` (leaving `96–120 m` of rear shadow margin including snap hysteresis) and ramps smoothly to `110 m` while driving.

### Materials, Textures & Shaders
- **Procedural Style Surface Maps (`src/world/manhattan/surfaceMaps.ts`):** Globally cached once-per-style tileable albedo, tangent-space normal, and roughness maps with metric UVs (`1 repeat = 2.0 m`).
- **Baked Vertex AO (`src/world/manhattan/geometryUtils.ts`):** Ground grime (`0–3.5 m`), overhang contact shadows, and window recess shading baked into vertex colors at build time.
- **3-Layer Interior Parallax Windows (`src/world/manhattan/interiorWindows.ts`):** Raycast exterior jamb reveal → beveled mullions & glass (`fwidth()`-antialiased under `shaderWindowTrim: true`) → parallax-offset slatted blinds → fog-synced interior room box with deterministic world-space room keys and floor-correlated office bands.
- **Baked Orthographic Impostor Atlases (`public/assets/impostors/`, `src/debug/impostorAtlasBaker.ts`):** `2048×1024` unlit G-buffer atlases (albedo/AO, normal/ORM, window mask) baked from `ManhattanBuildingGenerator` for distant building parity.
- **Alpha-Card Street & Park Trees (`src/world/trees.ts`):** Single shared `1024²` RGBA atlas (two `512²` leaf cards, bark, and full-tree impostor silhouette) in one instanced geometry/material batch with `alphaTest: 0.42`, `alphaToCoverage: true`, `DoubleSide`, and per-instance distance blend between cards and 3 crossed impostor planes (`impostorDistance: 82 m ± 14 m`).
- **Infinite Ground (`src/world/infiniteGround.ts`):** `2`-triangle world-aligned procedural avenue/park ground plane (`y = -0.04 m`, `renderOrder = 20`, zero `discard`) synced to `skylineZoning.ts` park layouts, weathered charcoal-slate asphalt with high-frequency aggregate grain, rectangular utility-cut tar patches, meandering tar-sealed crack seams, deterministic iron manhole covers and curb-side storm grates, `~0.35 m` curb-gutter soot/AO strips, broken tire-rut roughness, night street glow, exact `fwidth`-integrated `filteredBox`/`filteredPulseWave` road markings (worn thermoplastic crosswalks with tire-track erosion, double-yellow centerlines, white stop bars, dashed lanes, curb edges), concrete sidewalk speckle/expansion joints, bright yellow tactile ADA curb-ramp bump pads at crosswalk corners, distance marking fade (`150–320 m`), and grazing-angle roughness widening & sky-sheen suppression (`100–350 m`).
- **NYC Street-Level Realism & Cross-Tier Parity (`AGENTS.md`, `streetscape.ts`, `sportCoupe.ts`, `interiorWindows.ts`, `ManhattanBuildingGenerator.ts`):** Cross-tier silhouette, lighting, shadow tint, ground/park layout, and impostor atlas sync rules are codified in `AGENTS.md`. Ambient/hemi/twilight shadow fills are tuned to cool-neutral concrete slate across `timeOfDayRig.ts`, `analyticNightLighting.ts`, `infiniteGround.ts`, and `horizonImpostors.ts` (`vec3(0.095, 0.125, 0.155)`). Ground-floor cast-iron/metal piers clamp a `>= 0.05` linear floor with subtle Fresnel edge rim. Storefront interiors pack **4 deterministic archetypes** into a `4×1` horizontal `1024×256` atlas (6000K fluorescent bodega, 2700K diner/cafe, dim steel-blue bank lobby, closed rolled security gate), paired with backlit NYC storefront fascia signboxes (`storefront-fascia-signs`, 1 `InstancedMesh` draw call, 0 extra programs). Street cues include `~24%` NYC yellow cabs (`#F7B731`) with roof medallion glow in `sport-coupe-v3` (0 extra draw calls), NYC school-bus yellow hooded traffic signal housings with pedestrian countdown boxes, and DOT dark-green `5TH AVE`/`W 42 ST` blades with black-and-white `ONE WAY →` plaques.

### Atmosphere & Post-Processing
Exact `EffectComposer` pass order (`src/main.ts`):
1. **`SceneMsaaRenderPass`** — renders full 3D scene into `SceneMsaaTarget` (up to `4×` MSAA, `HalfFloatType`) and blits color directly to `samples: 0` `readBuffer` while recording `sceneRenderStats`.
2. **`UnrealBloomPass`** — half-resolution (`bloom.halfResolution: true`, restrained preset thresholds `0.94–0.96` / strengths `0.24–0.34`), with all 5 separable blur passes collapsed into a single `KERNEL_RADIUS = 11` shader program (zero-padded weights) to save 4 programs. Its existing high-pass filter applies a 4-tap Karis-weighted average and soft-knee luminance clamp (`min(v, 3.6)`) to suppress single-pixel HDR fireflies with zero extra passes or programs.
3. **`ColorGradingPass`** — merged final fullscreen pass executing `ACESFilmicToneMapping` + exposure, sRGB OETF transfer, and display-domain `32³` `Data3DTexture` LUT grading (parametric Lift/Gamma/Gain/OKLab fallback or `.cube` override).
- **Atmospheric Sky & Clouds (`src/scene/atmosphericSky.ts`):** Reusable `192×108` half-float Sky-View LUT (zero-elevation row drives directional city fog) + double-buffered `512×512` volumetric cloud layer rendered across `cloudSliceDivisor: '16'` slices per snapshot. Sky dome draws last among opaque geometry (`renderOrder = 1000`, `depthWrite: false`, `LessEqualDepth`) with additive instanced lens flare at `1001`.

### Procedural World & Assets
- **Modular Manhattan Grid (`src/world/config.ts`, `src/world/cityLayout.ts`):** `38 m` cell size (`24 m` building footprint + `14 m` street corridor). Deterministic layout shared across real buildings, impostors, heightmap, and streetscape.
- **3 Architectural Archetypes & Roof Terminations:** `art-deco`, `beaux-arts`, and `international` facades with tripartite Base → Shaft → Setbacks → Crown, height/probability-gated Art Deco spires (`floorCount >= 28`, `<= 15%`), ziggurat caps, and flat stepped parapets with bulkheads.
- **Streetscape & Parks (`src/world/streetscape.ts`, `src/world/skylineZoning.ts`, `src/world/cityBuilder.ts`):** Shared `computeCellStreetProps()`, `TACTILE_PAD_LAYOUT` / `getTactilePadRects()`, and `computeParkLayout()` (including `computeParkFurnishings()`) feed both visuals and Jolt colliders; parks/plazas are cut out identically across `cityLayout.ts`, `cityBuilder.ts`, `horizonImpostors.ts`, `horizonShadowSweep.ts`, and `infiniteGround.ts`. Park plazas use a single unified extruded bluestone paver hub+walkway (`y = 0.14 m`, world-aligned UVs `2.4 m/tile`), four hub-cutout quadrant lawns (`y = 0.11 m`, seamless integer-cycle periodic texture, world-aligned UVs `6.0 m/tile`, edge contact AO), mounded bark-mulch corner beds framed by granite landscape edging, non-overlapping L-shaped perimeter beds, and smooth-normal multi-lobe organic hedges/shrubs/perennial tufts inside `park-detail` (`0` extra draw calls). Street signs split textured vertical faces (`12` indices each) from solid vertex-colored edge caps merged into `signalPoleGeometry`. Eligible props (`lampPost`, `hydrant`, `trafficSignal` + street signs, `trashBin` — street & park sharing one batch, `parkBench`, `parkLamp`) break into pooled Jolt dynamic bodies with single-owner `InstancedMesh` sync and zero-scaled light overlays (`ZERO_ON_DISPLACE_NAMES`); **all trees remain strictly unbreakable.**
- **Vehicles (`src/world/sportCoupe.ts`, `src/effects/contactShadows.ts`):** Parked cars use the single indexed procedural `src/world/sportCoupe.ts` (`1,592` tris, `aCarPart` shader, max `1` per street at `carSpawnChance: 0.72`). Drive Mode loads the hero GLB `public/assets/cars/sports_coupe_hero.glb` (16 PBR slots, 10 detachable panels, turnable steering wheel, smashable glass panes, soft-body crash cage). `sport-coupe-v3` clamps machined alloy rim albedo (`vec3(0.32, 0.34, 0.37)` linear, `metalness: 0.88`, `roughness: 0.28`, non-emitter bloom-firefly shoulder) to eliminate white bloom halos, applies a dual-lobe metallic clearcoat reflection band (`uCarPaintGloss` live uniform, `0.76` basecoat lift, lower-rocker/arch/door/hood/trunk crevice AO), procedural tire sidewall/tread-groove and concentric brake-rotor wear bands (zero extra textures/calls), renders a procedural NYC Empire Gold rear license plate (`evalNycLicensePlate`), and pairs with `hero_car_glass` (`hero-car-glass-v1` single-pass Fresnel tinted glass driven by live `uCarGlassOpacity`, ramping to `0.88` at grazing angles). `VehicleContactShadowSystem` and static parked-car contact shadows both use a rounded-box underbody SDF matching the coupe corners plus 4 tight tire contact cores, and `HERO_SHADOW_UNIFORMS` (`uHeroTailPos`/`uHeroTailDir`) drives a zero-`discard`, distance-clamped warm-red rear taillight bounce across `infiniteGround.ts` and LOD0 road/curb meshes (`0` extra draw calls, `0` extra programs).

### Pedestrian Character Asset (Blender GLB, Asset-Only)
- **Reproducible Blender Source (`scripts/generate_pedestrian.py`):** Headless Blender 5.3.1 generator for a GTA IV-era low-poly NYC pedestrian (`1.798 m` standing height, A-pose rest with `40.9°` arm abduction, single PBR atlas material). Outputs `public/assets/characters/pedestrian_hero.glb` (LOD0), `pedestrian_lod1.glb` (~`46%` tris), `pedestrian_lod2.glb` (~`22%` tris), `output/pedestrian_spec.json`, editable `output/pedestrian_hero.blend`, source textures `output/textures/T_Ped_Atlas_BC.png` / `T_Ped_Atlas_ORM.png`, and `output/previews/pedestrian/01..10_*.jpg`. It is deterministic, uses baked sharp-edge splits instead of runtime modifiers, and follows the production conventions audited in [CHARACTER_CONVENTIONS.md](CHARACTER_CONVENTIONS.md).
- **Scene Graph, Naming & Collections:** Armature object `SKEL_Pedestrian` (data `SKEL_Pedestrian_Data`) at identity transform with root at `(0,0,0)` and identity glTF rest transform; six skinned parts `SK_Ped_Body_LOD0`, `SK_Ped_Head_LOD0`, `SK_Ped_Arm_L_LOD0`, `SK_Ped_Arm_R_LOD0`, `SK_Ped_Leg_L_LOD0`, `SK_Ped_Leg_R_LOD0` nested on LOD files as `_LOD1` / `_LOD2`; hidden physics collection `PHYS_Pedestrian_Ragdoll`; collections `CHARACTER` and `Sockets`. glTF axes are `+Y` up / `+Z` forward / `+X` character left, 1 unit = 1 m, feet at ground `Y = 0`.
- **Skeleton (53 bones):** UE5 Mannequin-compatible lowercase `_l`/`_r` naming with consistent bone rolls: `root → pelvis → spine_01 → spine_02 → spine_03 → neck_01 → head`; bilateral `clavicle`, `upperarm`, `lowerarm`, `hand`, `thigh`, `calf`, `foot`, `ball`; **three-joint fingers** on each hand (`thumb/index/middle/ring/pinky_01..03`, 30 finger joints). All weights are normalized, ≤4 influences/vertex, and chain-restricted. Five detachable regions carry glTF node extras `detachable: true` + `detach_joint` (`neck_01`, `shoulder_l/r`, `hip_l/r`); `SK_Ped_Body_LOD0` excludes head/limb/finger weights and has dark sealed neck/shoulder/hip stump sockets hidden under attached limbs.
- **Material, UV & Texture Atlas:** One single-sided PBR material `M_Ped_Atlas` and one `UVMap` per part. All 9 visual channels (skin, hair, olive field jacket, trim, grey hoodie, indigo denim, leather boots, dark accent, eye white) are packed into a `4×4`, `512×512` swatch atlas with embedded PNGs `T_Ped_Atlas_BC` (base color) and `T_Ped_Atlas_ORM` (R neutral AO / G roughness / B metallic); every primitive uses material 0, so the attached character is 6 primitives/draw calls instead of 24. Budget: **`5,372` triangles** (`4,672` Blender verts / `4,772` glTF verts), `1` material slot, `9` channels, `53` bones.
- **LOD Chain:** `pedestrian_hero.glb` (LOD0, `5,372` tris), `pedestrian_lod1.glb` (LOD1, `2,466` tris / `45.9%`), and `pedestrian_lod2.glb` (LOD2, `1,178` tris / `21.9%`) are collapse-decimated copies with preserved UVs and re-normalized ≤4-influence weights. Every LOD carries the identical 53-bone rest hierarchy, 11 sockets, physics extras, atlas/material, part/detach extras, and all eight animation clips sampled from the same action data.
- **Sockets & Ragdoll Physics Asset:** 11 bone-parented empties export as glTF nodes with `extras.socket`/`socket_bone`/`socket_role`: `SOCKET_Head`, `SOCKET_Neck`, `SOCKET_Shoulder_L/R`, `SOCKET_Hip_L/R`, `SOCKET_Hand_L/R`, `SOCKET_Foot_L/R`, and `SOCKET_Back`. The `PHYS_Pedestrian` contract defines `15` capsule bodies totaling `72.2 kg` (pelvis, spine_02, head, upper/lower arms, hands, thighs, calves, feet) with parent links, cone/twist limits, `collision_group: "ragdoll_body"`, and parent-child self-collision disabled. Identical metadata lives on glTF joint `extras.physics` and in the hidden `.blend` collection as capsule meshes + constrained rigid bodies (simulation disabled by default).
- **Actions (`30 fps`, exported as glTF `ACTIONS` starting at `t = 0`, `54` channels each = 53 rotations + 1 root translation, zero scale tracks):**
  | Action | Duration | Mode / Notes |
  | --- | --- | --- |
  | `Idle` | `2.0 s` loop | In-place relaxed A-pose-standing breathing/weight shift for the standard locomotion state; planted feet via leg IK, subtle arm/finger motion. |
  | `Walk` | `1.0 s` loop | In-place IK-grounded walk, `~1.31 m/s` authored stride; opposite arm swing, pelvis/chest counter-rotation. |
  | `Run` | `0.7 s` loop | In-place run with flight phases, `~4.08 m/s` authored stride, forward lean, bent arm pump. |
  | `EnterCar` | `2.0 s` | Negative-X driver-door handle reach → step-in → settle; ends exactly at `SitCar` frame 1. |
  | `SitCar` | `2.0 s` loop | Seated breathing idle, hands on thighs, boots on cabin floor; shared hand-off pose. |
  | `ExitCar` | `2.0 s` | Starts exactly at `SitCar` frame 1, reverses boarding path to ground outside the driver door. |
  | `SteerCar` | `2.4 s` loop | Seated driving with palms tracking the coupe steering rim across `±28°` and fingers curled around the rim. |
  | `Ragdoll` | `1.5 s` | Authored limp backward collapse fallback for the Jolt physics ragdoll. |
  All authored IK targets are reachable (`0` clamped frames). `EnterCar` end / `ExitCar` start deltas against `SitCar` frame 1 are `0.00000 m`; loop endpoints match.
- **Coupe Fit Contract (`src/characters/pedestrianSpec.ts`, `output/pedestrian_spec.json`):** Reconciled to `sports_coupe_hero.glb` (`steering_wheel_pivot` at `(-0.36, 0.785, 0.31)`, `-68°` column pitch about `+X`, rim radius `0.172 m`) and the coupe seat/floor (`seat cushion top Y = 0.445 m`, cabin floor `Y = 0.28 m`, conservative interior roof limit `1.36 m`). Seated root `(-0.36, -0.445, -0.13)`, torso reclined `19°`, hips `0.05 m` above cushion; seated mesh bounds `[-0.6968, 0.2804, -0.3944] → [-0.0259, 1.3392, 0.7517] m` (boots meet floor, headroom `0.0208 m`). Steering palm-to-rim error is `0.0000 m` across the sampled `±28°` loop. Boarding starts/ends outside the negative-X `door_L` at `(-1.28, 0, -0.40)`, yaw `90°`. The shared helper `computePedestrianSteeringGrip()` mirrors the coupe's local-Y column spin axis.
- **Runtime Status & Verification:** Live runtime integration lives in `src/characters/pedestrianSimulation.ts` (pure deterministic sidewalk/crosswalk/clearance/impact simulation), `src/characters/pedestrianRagdoll.ts` (`15`-body `72.2 kg` `PHYS_Pedestrian` contract), and `src/characters/pedestrianSystem.ts` (async LOD0/1/2 GLB loader merging `6→1` `SkinnedMesh` per LOD sharing `M_Ped_Atlas` textures/program, hysteresis LOD switching, `SimulationBubbleManager` mixer throttling, `CITY_CONFIG.pedestrians` live config & Debug Menu section). `JoltPhysicsWorld` creates bounded `SwingTwist`-constrained ragdolls with parent-child `GroupFilterTable` self-collision disabled and routes high-speed ragdoll impacts into the shared `spawnBrokenProp` breakable-prop pool. Verified by `tests/pedestrianCharacter.test.ts` (`11` GLB tests) and `tests/pedestrianSystem.test.ts` (`8` simulation + Jolt WASM ragdoll/prop-break/cleanup tests). Regenerate assets with `/Applications/Blender.app/Contents/MacOS/Blender --background --python scripts/generate_pedestrian.py` (add `-- --skip-previews` for validation/export only; preview captures open `door_L` and hide car glass trim for interior inspection only).
---

## 3. Performance & Optimization Techniques

### Batching & Vertex Packing
- **Persistent `CityBatchPool` (`src/world/cityBatchPool.ts`):** `MergedPool` (static same-material buckets merged into 1-instance `InstancedMesh` wrappers sharing `USE_INSTANCING` variants) + `InstancedPool` (dynamic props, parked cars, trees, street furniture).
- **28 B/v Packed Vertex Layout (`MergedPool`):**
  - `position`: `Float32 × 3` (`12 B`)
  - `normal`: normalized `Int8 × 4` interleaved (`4 B`)
  - `uv`: `Float16 × 2` (`4 B`)
  - `color`: normalized `Uint8 × 4` interleaved (`4 B`)
  - `aChunkSlot`: `Float32 × 1` (`4 B`)
- **Hidden-Face Stripping & Early-Z:** `-Y` faces stripped from building cores, rooftop bulkheads/HVAC boxes, and horizon impostor boxes; hidden shaft/base-core top caps covered by wider roof slabs removed; opaque `CORE_SHELL` stays `discard`-free and `transparent: false` for hardware Early-Z.
- **Horizon Impostor Packing (`src/world/horizonImpostors.ts`):** Compact instanced attributes (`aMasonryColor`, `aSpandrelColor`, `aTrimColor` as normalized `Uint8Array`, `aLayoutMetrics` as `vec4`) with vertex-stage `aVisibility` hiding (zero fragment `discard`).

### LOD Hierarchy & Transitions
| Tier | Active Radius | Representation & Notes |
| --- | --- | --- |
| `LOD0` (`CORE_SHELL`) | `0–200 m` (`+50 m` shell hysteresis) | Full 3D buildings, windows, and corners; retained radially from actual camera position |
| `LOD0` (`DETAIL` / `PROPS`) | `<= 165 m` (`+20 m` padding; fade `115–165 m`) | Secondary facade trim, rooftop props, street furniture, parked cars (`parkedCarRenderRadius: 165 m`) |
| `LOD1` | `200–420 m` (`165–200 m` swap band) | Detailed stepped 3D proxy boxes sharing `HorizonImpostorManager` geometry; compact per-sector seam buffer |
| `LOD2` | `420–2500 m` | Simplified horizon skyline silhouette ring (binary ownership switch at `420 m`; `shaderLodDistance: 800 m` skips blinds/bevels/roof clutter) |

- **`lodFadeMode` (`src/world/lodTransitions.ts`):**
  - `aaa-rigid` *(default)*: locks prop scale and facade trim extrusion at `1.0` (zero vertex warp/shrinking), pairs world/IGN screen-door dissolves with `0.30 s` arrival time ramps (`LOD1_SWAP_TIME_SECONDS`).
  - `legacy-warp` *(URL `?lodFade=legacy` / `L`)*: shrinks small clutter (`125–165 m`) and morphs 3D trim (`115–165 m`).
- **Opt-in / Disabled-by-Default Flags:**
  - `streaming.chunkShellDitherEnabled: false` **(disabled by default)** — avoids ~15 lazily compiled dither shader programs mid-drive.
  - `crowns.faaBeaconsEnabled: false` **(disabled by default)**.
  - `streetscape.lightPoolsEnabled: false` **(disabled by default)** — analytic street-grid lighting replaces ground light-pool decals.

### Spatial & Frustum Culling
- **8-Sector Horizon Ring (`src/world/horizonImpostors.ts`):** `HORIZON_SECTOR_COUNT = 8`, subdivided into `4` angular × `8` radial divisions (`256` sub-AABBs per ring) with vertex-shader early-out and inward-facing wall face selection (`6` or `8` tris per box by sector).
- **`MergedPool` Index Draw Groups & `aChunkSlot` Mask:** `MAX_CHUNK_SLOTS = 256` packed into `uniform vec4 uChunkSlotVisible[64]` and `uChunkSlotFrustumVisible[64]` for atomic lifecycle visibility and chunk frustum culling without rebuilding vertex buffers; non-casting merged pool draw groups omit off-frustum spans and allocator holes, while shadow-casting pools remain on one contiguous active range.

### Streaming, Workers & Upload Hygiene
- **Velocity / Look-Lead Priority Streaming (`src/world/cityStreamer.ts`):** Two-phase `EMPTY → STAGING → READY → COMMITTED` lifecycle (`CORE_SHELL` commits independently of `DETAIL` upload tails), speed-scaled look-ahead lead (`38–60 m`), forward-cone priority, and `18 m` hysteresis.
- **FIFO `DirtyUploadQueue` (`src/world/cityBatchPool.ts`):** Disjoint aligned ranges, **vertex-before-index** upload ordering, per-slice overlap-checked retired-slice quarantine (never all-or-nothing) with `flushReclamations()` priority queueing (`isReclamation` flag) under sustained pending clears (`>= 128`), disposed-buffer detachment on pool growth, streaming backpressure (`3 MiB` pending / `128` quarantined slices pausing speculative background staging), `315 KiB/frame` combined cap, and `0 B` idle uploads.
- **Web Worker Usage:** `src/world/horizonShadow.worker.ts` rasterizes the `512×512 R16F` skyline heightmap off-thread using transferable `Uint16Array` buffers. City mesh generation, Jolt physics stepping, and batch packing run on the main thread.

### Physics & Frame-Loop Hygiene
- **JoltPhysics WASM (`src/physics/joltWorld.ts`):** Fixed `1/120 s` accumulator (`dt <= 0.05 s`, max 3 substeps) with interpolated chassis pose, sliding `3×3` chunk collider window synced 1:1 with `computeCellStreetProps()`, reusable scratch math, and strict `Jolt.destroy(...)` cleanup.
- **Wake-on-Impact Parked Cars (`src/world/parkedCarVisualContract.ts`):** Sleeping parked-car colliders exist only while their static pooled coupe slot is ready and uploaded; awake/moved cars hand off cleanly to dynamic damage visuals.
- **Zero-Allocation Hot Loops:** Module-scoped `Vector3`/`Matrix4`/`Color`/quaternion scratches across streaming, camera, flyby, and rendering; static matrices frozen (`matrixAutoUpdate = false`).

---

## 4. Live Debug Controls, URL Params & Verification Commands

### Active Hotkeys (`src/main.ts`)
| Key | Action |
| --- | --- |
| `V` | Toggle Drive Mode (`WASD`/Arrows, `Space` handbrake, `R` reset, `B`/`-` cycle camera, `F`/`L3` horn, `M` mute) |
| `C` | Toggle Cinematic Flyby (or Driver/Chase camera while driving) |
| `O` | Toggle Detached No-Clip Inspector / Frustum View (`WASD`/Arrows, `E`/`Space` up, `Q`/`Ctrl` down, `Shift` fast, mouse drag look, scroll speed) |
| `L` | Toggle `lodFadeMode` (`aaa-rigid` ↔ `legacy-warp`) |
| `K` | Toggle `shadowMode` (`aaa-extended` ↔ `legacy`) |
| `H` | Toggle Debug Drawer |
| `Shift+H` | Toggle on-screen HUD |
| `Esc` | Release pointer lock / abort Flyby / abort On-Rails Cruise |

### URL Query Parameters (`src/main.ts`)
- `?inspector=1` — start in Detached No-Clip Inspector / Frustum View (all culling, LOD, streaming, shadows, and shader distances remain locked to `gameplayCamera` via `GAMEPLAY_CAMERA_UNIFORMS`)
- `?lodFade=aaa` / `?lodFade=aaa-rigid` | `?lodFade=legacy` / `?lodFade=legacy-warp`
- `?shadowMode=aaa` / `?shadowMode=aaa-extended` | `?shadowMode=legacy`
- `?visualConfig=<json>` — override live `CITY_CONFIG` values for automated audits
- `?audit=lookdev` — launch Look-Dev calibration triad
- `?bench=400kmh` — run deterministic 24-cell (`912 m`) intersection stress benchmark

### Debug Menu Tooltips & Detached Inspector Camera
- **Debug Menu Tooltips (`src/debug/debugMenu.ts`, `tests/debugTooltips.test.ts`):** Every registered `ControlDef` in `DEBUG_MENU_SECTIONS` (287 controls across 20 sections) requires a plain-English `tooltip` field enforced by TypeScript and Vitest (`length >= 15`). Hovering or focusing any control renders an instant viewport-clamped popover (`#debug-tooltip-popover` on `document.body`, `aria-describedby` + `title` fallback). Section toggles, mood presets, toolbar controls, audit buttons, and footer actions also carry tooltips.
- **Distant Avenue Temporal Stabilization & Street-Level Light Fixtures:** Shared fixture state lives in `src/lighting/streetFixtureLighting.ts` (park globe lamps `prop-park-lamp` / `prop-park-lamp-globe` / `prop-park-lamp-pool` are the reference case alongside cobra-head streetlamps). All luminaires share `StreetscapeLibrary.getLampLensMaterial()` (`0` extra programs, `70–130 m` `lampLensTaper: true` anti-flicker taper, preset-synced `0.00` day → `~0.71` overcast → `~1.25` dusk → `~2.53` night, clamped `<= 2.8`), and park lamp ground pools share the exact `prop-lamp-pool` GLSL program with `uDistantOnly = 0.0` (`5.8 m` warm additive pool, fog-synced, `depthWrite: false`, zero-scaled on breakaway). `DETAIL_SPECULAR_AA_FRAGMENT` applies `dFdx`/`dFdy` normal-variance and grazing `dot(N, V)` roughness clamping on all building facades and dissolving trims; `horizonImpostors.ts` applies `impSpecularAa + impGrazingFloor` across all surfaces (not just glass); road markings and street signs use `LinearMipmapLinearFilter` with `'hero'` (`4×`) anisotropy.
- **Simulation Bubble & GPU Environmental Movement (`src/simulation/simulationBubble.ts`, `src/world/environmentalMotion.ts`, [SIMULATION_BUBBLE.md](SIMULATION_BUBBLE.md)):** Reusable hysteresis-gated distance-tier scheduler (`near: 0–30 m`, `mid: 30–100 m`, `far: 100–300 m`, `dormant: 300 m+`, `5 m` hysteresis, zero allocations in `update()`). Environmental motion adds `+2` draw calls / `+2` programs (`env-motion-opaque` unifying static mounts, fluttering flags/wall banners, bracketed swaying storefront banners, GPU-rotated rooftop exhaust fans, drifting street litter, and soaring birds; `env-motion-steam` pooled GPU billboard plumes from curb grates and rooftop stacks), plus `0`-cost tree canopy sway and ballast streetlamp flicker hooks in `analyticNightLighting.ts`. All live knobs live in `CITY_CONFIG.environmentMotion` and the **Environmental Motion** Debug Menu section.
- **Detached No-Clip Inspector Camera (`src/camera/inspectorCamera.ts`, `src/camera/gameplayCameraUniforms.ts`):** Separates `gameplayCamera` from `renderCamera`. All CPU systems (`CityStreamer`, `CityBatchPool.updateFrustum`, `HorizonImpostorManager`, `environment.updateShadowTarget`, `shadowHeights`, `infiniteGround`, `cameraNear`) and GPU LOD/dither/fog/tree-swap/frustum-early-out shaders (`uGameplayCameraPos`, `uGameplayView`, `uGameplayProj`, `uGameplayViewProj`) stay locked to `gameplayCamera`. `GameplayFrustumGizmo` adds `0` draw calls when OFF and `2` draw calls (`LineBasicMaterial` + translucent `MeshBasicMaterial` cone with `depthWrite: false`, `frustumCulled: false`) when ON. Dev hooks: `window.__setInspectorMode(bool)`, `window.__getInspectorMode()`, `window.__getInspectorState()`, `window.__setInspectorPose(x, y, z, tx, ty, tz)`.

### `npm` Scripts (`package.json`)
| Script | Purpose |
| --- | --- |
| `npm run typecheck` | Strict TypeScript check (`tsc --noEmit`) |
| `npm test` | Full Vitest unit/regression suite (`vitest run`) |
| `npm run build` | Typecheck + production Vite bundle (`tsc --noEmit && vite build`) |
| `npm run audit:motion` | Playwright street-drive & rooftop-flyover motion/streaming audit |
| `npm run audit:visual` | Real-GPU visual capture + NVIDIA FLIP scorecard (`--gate`) |
| `npm run audit:lod-silhouette` | Archetype/crown silhouette parity check across HLOD tiers |
| `npm run audit:impostor` | Impostor-vs-real approach filmstrip & seam audit |
| `npm run bake:impostors` | Regenerate `public/assets/impostors/` G-buffer atlases |
