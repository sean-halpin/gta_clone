# Conventions

## Pedestrian Character Asset Contract

- **Research-Backed Setup:** Follow [CHARACTER_CONVENTIONS.md](CHARACTER_CONVENTIONS.md): glTF `+Y` up / `+Z` forward / meters, feet at origin, A-pose rest, UE5 Mannequin-compatible lowercase `_l/_r` bone names, three-joint fingers, 15-bone finger budget, normalized ≤4 influences, single-sided PBR atlas with UVs, bone-parented `SOCKET_*` nodes, physics extras, and LOD0/1/2 files sharing skeleton/clips.
- **Single Generator:** `scripts/generate_pedestrian.py` is the source of truth for `SKEL_Pedestrian`; run it headless with `/Applications/Blender.app/Contents/MacOS/Blender --background --python scripts/generate_pedestrian.py` (`-- --skip-previews` for validation/export only). Keep generation deterministic (no `Math.random`) and commit the resulting `public/assets/characters/pedestrian_hero.glb`, `pedestrian_lod1.glb`, `pedestrian_lod2.glb`, `output/pedestrian_spec.json`, `output/textures/T_Ped_Atlas_{BC,ORM}.png`, `output/pedestrian_hero.blend`, and `output/previews/pedestrian/*.jpg` together with source changes.
- **Naming & Organization:** Use `SKEL_Pedestrian`, `SK_Ped_<Part>_LOD{0,1,2}`, `SOCKET_<Name>`, `PHYS_Ped_<bone>`, `M_Ped_Atlas`, `T_Ped_Atlas_BC/ORM`. Keep `CHARACTER`, `Sockets`, and hidden `PHYS_Pedestrian_Ragdoll` collections. Armature/part transforms stay identity; root stays at origin with identity glTF rest transform.
- **Reconcile With `src/characters/pedestrianSpec.ts`:** Action names/durations (`Idle`, `Walk`, `Run`, `EnterCar`, `SitCar`, `ExitCar`, `SteerCar`, `Ragdoll`), part/bone lists (53 bones / 30 finger joints), LOD budgets, socket list, 15-body physics contract, driver/seat/steering anchors, and the steering helpers (`computePedestrianSteeringGrip()` rim centerline, `computePedestrianSteeringPalmCenter()` outer palm surface with `0.06 m` radial clearance) must stay synchronized with the generator and `output/pedestrian_spec.json`. If the hero coupe's `steering_wheel_pivot`, seat, floor, dashboard, footwell, or door geometry changes, update the shared spec + generator + `output/car_spec.json` + `tests/pedestrianCharacter.test.ts`/`tests/heroCar.test.ts` in the same change. Interior cockpit revisions are allowed when needed to fit the driver (keep exterior body/glass/wheel bounds and material slots unchanged); never distort the character's proportions to hide a cramped cockpit.
- **Removal & Skinning Invariants:** `SK_Ped_Head_LOD0`, `SK_Ped_Arm_L/R_LOD0`, and `SK_Ped_Leg_L/R_LOD0` remain separate skinned nodes with `detachable`/`detach_joint` extras and chain-isolated, normalized weights. `SK_Ped_Body_LOD0` stays free of head/limb/finger bone weights and keeps dark sealed neck/shoulder/hip stump sockets. Do not merge all parts into one mesh; keep one atlas material/UV map and one primitive per part.
- **Animation Hand-Off Invariants:** `Idle`/`Walk`/`Run` are in-place loops; `EnterCar` ends and `ExitCar` starts exactly at `SitCar` frame 1; `EnterCar`/`ExitCar` assume the driver door is already open (no handle grasp), start/end at `(-1.28, 0, -0.40)` facing `+Z`, and must stay free of roof/pillar/glass/door/wheel/dash/console intersections across all frames (validate by Blender BVH scan against the car with the door open; only hidden seat compression contact is acceptable); `SteerCar` tracks the coupe rim across `±28°` with the palm center radially outside the rim centerline (`0.06 m`) and fingers curled into a grip whenever holding the rim; `Ragdoll` keeps authored collapse + 15-body capsule/limit metadata (`output/pedestrian_spec.json`, glTF joint `extras.physics`, hidden `.blend` `PHYS_Pedestrian_Ragdoll`). Export from rest pose, 30 fps, rotation + root-translation channels only (no scale tracks), and keep `ik_clamped_frames === 0`, seated bounds inside the cabin, and all LODs in pose parity.
- **Runtime Boundary:** Pedestrian NPCs are integrated in `src/characters/pedestrianSystem.ts` (`CITY_CONFIG.pedestrians`, LOD0/1/2 merging `6→1` skinned draw call per pedestrian, shared `M_Ped_Atlas` program); keep new pedestrian work inside that system and its budgets, do not import the GLBs separately in unrelated tests/changes, and keep `Programs`/draw-call limits in mind. Preview captures may open `door_L` (`70°`) and hide car glass trim for interior inspection only; collision audits must include all glass panes and the open door.

## Lossless Occluded-Face Removal

- Remove a face only when its coverage by adjacent opaque geometry is guaranteed by generator dimensions for every supported tier. Keep any exposed terrace, roof, or setback surface. Add a geometry-level regression test that checks both omitted and retained face directions plus the overlap margin.
- Shaft and base-core internal caps may be omitted only while the generated adjacent tier encloses the same footprint; keep visible terrace slabs, roof decks, and setback surfaces. Tests must inspect face normals and preserve bounding extents.

## Stage 1.5 Streaming and Shadow Budget

- Keep `MAX_PENDING_VISUAL_CHUNKS` bounded at 12. Finish the nearest urgent core payload before starting a farther one; after completion, pack remaining urgent bytes into the next nearest eligible payload, always under the shared 312 KiB/frame city+horizon cap.
- Gate drive activation on `CityStreamer.isCoreShellCorridorReady(..., 120)` plus drained visual work so the spawn disk is committed before the car starts moving.
- Keep directional shadow target motion texel-aligned (`223` texels, ~23.97m for the current 110m half-extent); keep the continuous shadow fade anchor independent from the snapped camera target.
- Horizon recentering should update the entering perimeter and LOD seam annulus only, cache each queued item's estimated/generated payload, and change instance visibility by committed-cell state rather than scanning all horizon slots.
- Include exact maximum horizon update time in benchmark telemetry (`maxImpostorMs`) alongside the complete city+horizon uploaded-byte total.

## Structural HLOD Stability Audits

- Keep opaque enclosing wall slices (`pier-wall`, `storefront-baseWall`, and equivalent shell backing) in the same persistent tier as `interior-windows-*` panes. Shared global city pools must use `frustumCulled = false` unless they receive a correct per-frame world bound.
- Use actual camera position for shell retention and distance hysteresis. Smooth velocity-shifted points over roughly 0.5 seconds for enqueue priority only; keep the derived stream speed estimate consistent with the smoothed lead length.
- Before hiding an opaque LOD1 proxy, require the LOD0 shell to be fully uploaded, committed, and active. Uncommit/removal must restore the opaque proxy in the same visibility sync.
- Run `npm run audit:motion` after streaming/tier changes. It exports street-drive and rooftop-flyover PNG contact sheets plus JSON tier/hole/window and frame-luminance metrics under `output/motion-audit/`; review red-marked temporal outliers in context because camera motion itself changes frame-wide luminance.
- Keep forward-ring regeneration and horizon culling invariants in deterministic tests and motion audits: walk through multiple recenter boundaries, require newly entering forward cells to retain a visible representation, fail below 90% visible-instance retention, and sample the conservative frustum cull percentage at multiple points along each route (target >=65%).

## Live Render Inventory Audits

- Use the Performance drawer's **Export Live Render Inventory** action for in-browser program and pool snapshots. Keep renderer last-frame counters separate from CPU traversal estimates; label shadow calls as estimates for a rebake unless a GPU capture identifies per-object submissions.
- Preserve complete compiled program cache keys, `usedTimes`, and all discovered material users in the JSON export. Do not silently truncate the pool or program inventory in downloaded reports.

Shared conventions for code, architecture, Three.js usage, testing, and git in `gta_clone`. Update this file as the project settles on new standards.

## Tech Stack

- **Rendering:** Three.js
- **Language / Tooling:** TypeScript + Vite + Vitest

## Architecture

### Three-Tier HLOD Telemetry
- Use the LOD0 / LOD1 / LOD2 radii from `CITY_CONFIG` (`200m / 420m / 2500m`) as the source for the live streamer, proxy ring, debug menu, and audits. LOD1→LOD0 fades use shared depth-prepass and equal-depth alpha passes for committed proxies, with a 0.30s time ramp covering late commits. LOD2, LOD1, and LOD0 share identical macro shaft/setback/crown/spire geometry; LOD2↔LOD1 is a binary ownership switch with no shape morph, growth, or telescoping. Neither proxy seam uses screen-door discard.
- Proxy visibility is owned by lifecycle commitment, not by whether a full city chunk has been allocated or is staging. Audit reports should include visible tier cell counts and both seam radii.
- The benchmark's uploaded-byte sample is the sum of actual city and horizon attribute flushes in that rendered frame. Keep the aggregate, not each subsystem separately, under the configured upload budget.

- Separate **simulation/state** (movement, physics, collision, input state, rules) from **rendering** (Three.js scene graph, meshes, materials, cameras, lights).
- Use a fixed timestep (or clamped delta time) for simulation updates.
- Keep modules small and focused by responsibility.
- Vehicle steering input uses one persistent, allocation-free filter inside the fixed Jolt step. Sample real `dt` seconds, keep raw keyboard/gamepad input upstream, and derive visual front-wheel angles from the simulated Jolt wheels. Preset changes and live controls update the same `CITY_CONFIG.driving` values.

## Three.js Guidelines

- Use consistent world units (`1 unit = 1 meter`) and right-handed Y-up coordinates (Three.js default).
- Dispose of `BufferGeometry`, `Material`, `Texture`, and `WebGLRenderTarget` instances when they are no longer needed.
- Handle viewport resize cleanly (update camera aspect, projection matrix, and renderer size/pixel ratio).
- Reuse geometries and materials across repeated world objects (e.g. buildings, road segments, props) or use `InstancedMesh` where appropriate.

- Anchor radial shadow fading to the cached light target in world XZ. Retain projected edge feathering where the light-space frustum crosses roofs and upper facades.
- Share the screen-space IGN threshold across shell and glass shaders for chunk handoffs so both reveal the same pixels.

- Publish horizon texture pixels with their world-space sampling transform in the same frame. Keep the texture linear and reuse the per-resolution arrays.
- Keep distant and nearby impostor branches on the same scene-linear lighting and height-fog path. The far branch removes fine features while retaining the broad silhouette and window/crown glow.

- Keep opaque draw order in `RENDER_ORDER` (`src/rendering/renderOrder.ts`): city batches `0`, horizon impostors `10`, infinite ground `20`, sky `1000`, transparent overlays `1001`. Strip hidden bottom faces from new solid building/roof/impostor boxes, omit unused vertex attributes on analytic shader meshes, set `.count` to active instances, and use `distanceShrink` for tiny props so they avoid fragment `discard`. Offscreen targets stay `HalfFloatType` with unused depth/stencil/MSAA disabled; anisotropy goes through `registerAnisotropyTexture` (`materials.anisotropyCap`, default 4× hero / 2× minor); bloom stays half-res by default; adaptive DPR lives in `lighting.adaptiveDpr/Min/Max` with manual `pixelRatioCap`; `cameraNear` stays clamped `0.1–1.0m`; freeze static matrices and hoist per-frame GLSL invariants to uniforms. Debug HUD updates are capped at ~4.5 Hz (`220ms`) and skipped while collapsed/hidden; new diagnostics belong in `auditScenePerformance()` / the audit panel.

- Build street and park trees from the shared `src/world/trees.ts` alpha-card atlas + merged detail/impostor geometry via `getStreetTreeAssets()`. Keep texture cutouts `alphaTest`ed, `DoubleSide`, and in one instanced batch; park blocks must reuse the same geometry/material. Tree LOD blends toward shared fog color in the opaque shader and keeps `depthWrite: true`, preserving foreground occlusion with zero MSAA targets. Live tree knobs go through `CITY_CONFIG.trees` → `TREE_FOLIAGE_UNIFORMS`, while geometry/scale rebuild knobs call `rebuildTreeGeometry()` in `CityCellBuilder.rebuildCaches()`.

- Build the flyby route from shared `generateCell` / `computeTierLayout` / `computeRooftopSilhouetteBoxes` data with decoupled centripetal `CatmullRomCurve3` position and lookAt splines; clamp storefront/window-climb standoffs inside the street corridor, clamp `dt` in `update()` (`MAX_DT_CLAMP = 0.05`) before damping, and pre-warm chunks at the camera position. Map look spline keyframes in act-aligned groups via `lookCurveParamFromS(s)` (`getPoint`, not arc-length `getPointAt`) so wide Act IV skyline pans cannot skew earlier gaze beats; Act IV must lift from the roof to the horizon and turn `>= 100°` across the skyline. Check the interpolated route against generated building bounds and restore camera FOV (alongside position/quaternion/viewport) on `stop()`.

- Blend directional atmosphere and fog in scene-linear space before output tone mapping. Keep directional texture coordinates and the horizon texel-center mapping shared between producers and receivers.
- Query GPU sky and cloud timings asynchronously and report unavailable samples as such. Poll infrequent bake timers (`lutTimer`, `cloudTimer`) each frame via `SkyTimer.poll()` so results stay fresh without re-baking, and label `Sky (frame)` vs `Sky LUT (bake)` distinctly with 3-decimal ms precision.
- Keep uniform-only options (`streetScale`, `storefrontScale`, `isBuildingFacade`, `vertexMorph`) out of `customProgramCacheKey`. Call `environment.sky?.bakeInitialEnvironment()` and target `composer.renderTarget1` (`srgb-linear`) during startup `renderer.compile(scene, camera)` so total programs stay within `PROGRAM_COUNT_BUDGET` (`<= 50`, ~20 fixed post/sky/shadow + ~26 deduped PBR variants) with `ΔProg = 0` during flyby.
- Track flyby frame spikes `> 16.7 ms` (`SPIKE_FRAME_MS`) in `stallMs` and `SpikeEvent` tables with per-pass CPU timings (`chunkGenMs`, `batchRebuildMs`, `fadeUpdateMs`, `impostorUpdateMs`, `shadowBakeMs`, `shadowSweepMs`, `pmremMs`, `skyLutMs`, `renderMs`, `gcDeltaBytes`) and `programsDelta`. CPU submission and GPU execution times describe different costs.

## Real and Impostor Parity

The Debug Menu impostor audit must sample program count after disposing temporary archetype materials; draw calls must still refer to the audit scene frame. A successful atomic commit edge counts as one transition frame even without an RMSE spike. Isolated 256px telephoto tiles grade silhouette, luma, and color temperature; sigma-6px alpha-clamped FLIP remains diagnostic for the 280m box-swap crops. Rooftop FLIP is diagnostic while Pass 3 replaces that swap with the 3D HLOD proxy; handoff coverage, atomicity, and temporal continuity remain hard gates. Preserve original pixels outside the geometric mask and normalize blur by blurred mask weight inside it. The shared horizon shadow map stores raw R16F building heights; real and impostor receivers use the same sun-direction raymarch and map domain. At 512², keep a 2km square domain (4m texels). Worker rasterization/publication and texture disposal must stay off the frame hot path and be covered by cleanup.

For city upload telemetry, classify a frame that flushes the last queued VBO range as active visual work even if that flush makes the pending queue zero before the sample is recorded. Keep the final buffer name and byte count in the one-shot idle trace; only frames with no queued work and no upload count as idle. Do not impose a hard pending-chunk cap without verifying the dead-ahead hero cells still complete before the 130m seam.

City batch dirty ranges must align to each pooled attribute element (3 position floats, 4 normal bytes, 2 half-float UVs, 4 color bytes, one slot float; 28 bytes total per merged vertex), 16 floats per instance matrix, and 3 indices per triangle. Keep disjoint ranges separate regardless of count. Flush every vertex slice for a chunk before its associated index slice. Evicted slot storage remains quarantined until its zero-index or zero-matrix upload has been rendered; clear writes must retain their chunk owner so urgent scheduling can drain them.

Keep footprints, tier and podium heights, crowns, spires, bulkheads, rooftop footprints, and facade colors in a shared blueprint. A room key comprises the building seed, floor index, and face-indexed bay index. Both render paths use the shared window dimensions, room occupancy and palette, emissive limits, selective bloom, glass area, crown flags and uplighting, and podium bounce. Update shadow handoff, rooftop and cloud shadows, AO, environment ambient lift, sun and hemisphere light, directional elevation fog, and the linear-to-ACES pipeline together.

Changes to buildings, lighting, or shaders require a **Seam Calibration Mode** pass in **Crisp Morning**, **Golden Hour**, **Dusk / Night**, and **Overcast Rainy**. Check the raw comparison with the stream frozen, then restore fog and bloom and verify the handoff in the normal view.

### Keeping Impostors & Real Buildings in Sync (Checklist)

- **Color Space & Tone Mapping:** Keep impostor palette bytes converted sRGB → Linear (`new THREE.Color(hex)`) and end `horizonImpostors.ts` with `#include <tonemapping_fragment>`, `#include <colorspace_fragment>`, and the shared `computeSharedHeightFogFactor()`.
- **PBR Lighting Parity (No Per-Preset Hacks):** Drive all 4 presets from live scene uniforms (`uSun*`, `uHemi*`, `uAmbient*`, `uEnvMapIntensity`, `uEnvAmbientLift`, `uNightFactor`, `uSkyZenithColor`/`uSkyHorizonColor`, and shared `uCanyonBounceIntensity`/`uCanyonBounceColor` over `2..26m`). Apply vertex AO **only** to `indirectDiff` (matching real `0..4m` ground grime), never to `directDiff`.
- **Material-Matched Glass Reflections:** `international` metallic curtain walls must reflect cool upper zenith sky (`uSkyZenithColor`) rather than warm ground/horizon bounce so they never drift orange/brown at Golden Hour or Dusk/Night.
- **Silhouette Envelope & Atomic Handoff:** Keep `impostorInwardEpsilon: 0.0` with the `+0.24m` projecting pier/corner pad matching real modules, and keep `cityStreamer.getActiveCellKeys()` atomic when `!chunkShellDitherEnabled` (100% opaque Early-Z, zero `discard`, zero `DOUBLE_RENDER`/`SWAP_BLINK`).
- **One Shader Program:** Keep all 5 archetypes and all 4 times of day inside the single `HorizonImpostorManager` `ShaderMaterial` via instance attributes and uniforms (`Programs <= 50`).
- **Mandatory Regression Audit:** Whenever modifying `ManhattanBuildingGenerator.ts`, `facadeFactories.ts`, `interiorWindows.ts`, `materials.ts`, `horizonImpostors.ts`, or `MOOD_PRESETS`, run `npm run audit:impostor` (or `?audit=impostor` / `Run Impostor Pop Audit` in **Performance**) and inspect:
  - `output/impostor-audit/impostor-archetype-montage.png` (5 archetypes × `1.0×`/`1.5×`/`2.5×`)
  - `output/impostor-audit/impostor-time-of-day-montage.png` (4 presets × 5 archetypes @ `1.0×`)
  - `output/impostor-audit/impostor-approach-strip.png` (live swap `blink=false`, `double=false`)
  - `output/impostor-audit/impostor-audit-report.json` (`silhouetteMismatchPct`, `meanLumaDelta`, `meanRgbRmse`, `meanColorTempShift`, `A–F` grades).

## Decoupled Fog, Macro Zoning & Material Breakup

- Use the 2-stage `computeSharedHeightFogFactor()` in every scene shader (real walls, parallax windows, impostors, and `infiniteGround.ts`): foreground clear zone (`max(0, fogDepth - fogStart)`) + street-hugging aerial haze (`fogDensity`, `heightFogFalloff`, `maxMidFogOpacity`), combined with a dedicated outer horizon ramp (`outerHorizonFadeStart → outerHorizonFadeEnd`).
- Drive building height envelopes, standout hero towers, and park/plaza block cutouts exclusively from `src/world/skylineZoning.ts` so `cityLayout.ts`, `cityBuilder.ts`, `horizonImpostors.ts`, `horizonShadowSweep.ts`, and `infiniteGround.ts` stay aligned.
- Keep rooftop weathering/clutter density (`rooftopWeathering`, `rooftopClutterDensity`), lighting contrast multipliers (`sunContrastScale`, `ambientFillScale`, `shadowDarkness`), per-pane optical warp (`paneWarpStrength`), and close-up masonry weathering (`masonryWeathering`) backed by `CITY_CONFIG` and exposed in `src/debug/debugMenu.ts`.
- Whenever a feature, uniform, or rendering pass is added, changed, or removed, update or prune its debug UI control, badge (`LIVE` / `REPACK` / `REBUILD`), preset sync, and doc entry in the same pass.
- **Keep HUD Hints & Debug UI Up to Date & Functional:** Whenever a hotkey, camera/drive mode, or interactive control is added, changed, or removed, update both the on-screen HUD hints (`index.html` / dynamic mode hints in `src/main.ts`) and the corresponding `src/debug/debugMenu.ts` buttons/readouts in the same pass. Never leave declared callbacks unwired or keybinding hints stale.

## Testing

- Write unit tests for simulation, math, collision, and state transitions.
- Tests must be runnable from the command line without manual interaction.
- Run tests before committing.

## Git Workflow

- **Commit and push whenever tests pass.**
- Make small, focused commits with clear, imperative commit messages (e.g. `Add fixed-timestep game loop`).
- Keep documentation updates (`docs/TASKS.md`, `docs/STATUS.md`, `docs/EXPERIMENTS.md`, `docs/AVOID.md`, `docs/CONVENTIONS.md`) in the same commit as the change they describe when practical.

## Documentation

- Keep docs concise and factual.
- Record **decisions** and **why**, not just what changed.

## Procedural Manhattan Modular Facade Constraints (active until changed)

- **Metric Grid Standardization:**
  - `1 Three.js unit = 1 meter`.
  - Standard bay width (`bayWidth`): `4.0m` (or `2.0m` for narrow infill bays).
  - Standard floor height (`floorHeight`): `3.5m` (shaft) and `5.0m` (base/ground floor).
  - Facade relief depth (`reliefDepth`): `0.15m` to `0.6m` for window recesses, pilasters, and cornices.
- **Coordinate System & Pivot Origin:**
  - Right-handed Y-up (`X` = width, `Y` = height, `Z` = outward depth).
  - Modular factory functions place local origin `(0, 0, 0)` at the **bottom-center** (or bottom-left-back) of their grid cell so modules snap via `(x * bayWidth, y * floorHeight, z * bayWidth)` offsets without Z-fighting.
- **Tripartite Vertical Composition:**
  - **Base (`y = 0`):** `5.0m` double-height tier with recessed entryways, storefronts, and rusticated stonework.
  - **Shaft (`y = 1..N-1`):** Repeating `3.5m` floors of tileable window bays and vertical piers.
  - **Crown (`y = N`):** Overhanging cornice with dentils (`beaux-arts`), stepped setbacks/fins (`art-deco`), or flat parapet/mechanical penthouse (`international`).
- **Performance Optimization:**
  - Reuse `THREE.BufferGeometry` and `THREE.Material` instances across buildings.
  - Use `THREE.InstancedMesh` for repeating elements (window bays, mullions, spandrels, piers, corners, fire escapes, AC units, roof props).
- **Required Modular Factory Functions (`src/world/manhattan/facadeFactories.ts`):**
  1. Structural & Wall Bays: `createWindowBay(style, variant)`, `createSolidPier(style)`, `createCornerModule(style, isInner)`
  2. Base & Entryway Modules: `createEntranceBay(style)`, `createStorefrontBay(style)`, `createRusticatedWall(style)`
  3. Transitions, Setbacks & Roofline: `createBeltCourse(style)`, `createSetbackCap(style)`, `createCrownModule(style)`
  4. Secondary Breakup Props: `createFacadeProps(style)`, `createRoofProps(style)`
- **Materials & Variation:**
  - Use `MeshStandardMaterial` / `MeshPhysicalMaterial` with procedural `DataTexture` or `CanvasTexture` bump/roughness maps (no external asset dependencies).
  - Support `style`: `'art-deco' | 'beaux-arts' | 'international'`.
  - Use seeded pseudo-random variation per bay (blind heights, lit/unlit emissive panes, prop placement).
- **Generator Config:** `{ widthBays, depthBays, floorCount, setbackSteps, style, seed }`.

## Player Hero Vehicle (GLB)

- **Single Spec Source:** `src/vehicle/playerCarSpec.ts` owns the player wheel hardpoints (`FR/FL/RR/RL` in Jolt order, `x = ±0.78`, `y = -0.02`, `z = ±1.38`, radius `0.34`, width `0.25`, rest suspension `0.473m`) consumed by both `joltWorld.ts` and `driveController.ts`.
- **Coordinate Mapping:** Hero GLB labels (`wheel_anchor_FL`, `headlight_FL`, `taillight_RL`) sit on the negative-X (car right in engine convention); map them by coordinate/sign, never raw name. Visual GLB mesh offset is `-0.833m` (anchor `0.34` + rest suspension `-0.493`); soft-body impact coordinates add `meshOffsetAbs`.
- **Wheel Hierarchy & Mirroring:** Mount `wheelHub_{slot}` (steer/suspension) -> `wheelSpin_{slot}` (continuous `+X` spin, positive rolls top toward `+Z`); place a `wheelSpinWrap_{slot}`/`wheelCaliperWrap_{slot}` child with `rotation.y = Math.PI` on the `-X` side rather than negative scale. Calipers remain children of `wheelHub` so they do not spin.
- **Shared Materials & Programs:** All opaque hero slots use `sport-coupe-v3` `aCarPart` IDs; glass slots share one `hero-car-glass-v1` transparent RGBA material with `forceSinglePass = true`. Render opaque player meshes through 1-instance `InstancedMesh` with white `instanceColor` to reuse the parked-car instanced program (`Programs <= 50` on Drive Mode entry).
- **Soft-Body Binding:** Merge all `chassis_root` sub-meshes into opaque + glass geometries and pass both to `CarSoftBody` with the same mesh offset; wheels/calipers stay outside the cage. Node/headless tests use `loadHeroCarModel()`'s procedural fallback.
- **Cabin Interior Backing:** `body_paint` triangles whose normals already face the cabin are remapped to `SPORT_COUPE_PART.INTERIOR`, and outward shell triangles get reversed inward-normal dark backing copies (`carModelLoader.ts`). Trim/chrome/interior also get shared reversed dark backing. Never set the whole hero opaque material `DoubleSide` (adds a program variant); keep glass `forceSinglePass` RGBA transparency.
- **Widened Stance Sync:** Wheel hardpoints live in `playerCarSpec.ts` as `base ±0.78 + 0.5*width = ±0.905m`; Jolt `WheelSettingsWV`, visual hubs/calipers, soft-body `SOFT_BODY_WHEEL_REST_CENTERS`, and the Jolt hull envelope (`±1.06m`, wider than tyre outer faces `±1.03m`) must all stay derived from that source.
- **Cockpit Driver Camera:** `DriverViewController` reads carGroup-local `metrics.driverEyeLocal`, uses alpha-interpolated chassis `carPos`/`carQuat`, keeps yaw `±driverLookYawLimitDeg`, pitch `driverLookPitchMinDeg..MaxDeg`, near `driverNear` (`0.065m`, restore chase near on exit), mouse drag via canvas pointer events (fly-cam suspended while driving), R3 override, and auto-recenter only when `vMag >= 1.5`, forward speed, not reversing/look-back and after `cameraAutoCenterDelay`; spring is critically damped and velocity-capped. Restore near/FOV in `exit()`.
- **Handling Balance:** Presets encode `frontGrip`/`rearGrip` and `applyHandlingPreset` converts them into `tireGripScale`/`rearGripScale` so custom sliders recover exact values. Planted road presets keep rear lateral grip > front with smooth high-slip curves; baseline front ARBs (`2700`) stiffer than rear (`1800`), forward CoM `+0.055m`, linear combined-slip coupling for throttle slides; keep Drift Spec / NFS B2D loose.

- **Driver View Tuning:** New cockpit parameters (`driverFov`, `driverNear`, `driverLookYawLimitDeg`, `driverLookPitchMinDeg`, `driverLookPitchMaxDeg`) live in `CITY_CONFIG.driving` and Driving & Physics UI (`Camera Mode` selector includes Driver Cockpit); `stickDeadzone` default `0.10` applies to the right-stick radial deadzone.

- **Handling Grip Sliders:** Debug `Tire Grip Scale` (`0.5–1.8`) / `Rear Grip Scale` (`0.5–1.5`) stay live-synced with handling presets; editing sets preset to `Custom`; curves in `joltWorld.ts` derive from `1.12 × 1.08 × tireGripScale` (front) and `1.12 × tireGripScale × rearGripScale` (rear).

## Dynamic Prop Colliders & Single-Owner Rendering (Zero Duplication)

### Making Street Props & Parked BMWs Collidable
- **Single Placement Source (`computeCellStreetProps` & `computeParkLayout`):** Both visual `InstancedMesh` batches (`src/world/streetscape.ts`, `src/world/cityBuilder.ts`) and the sliding `3×3` Jolt collider window (`src/physics/joltWorld.ts`) call `computeCellStreetProps(cell.building.seed, sidewalkExtent)` and `computeParkLayout(buildingSize, seed)` (which includes `computeParkFurnishings()`) so lamps, signals/signs, hydrants, trash bins, park walls/piers/fountain/trees, park benches, park lamps, street trees, and parked BMWs never drift between render and physics.
- **Park Surface & Planting Hierarchy:** Keep `park-lawn` strictly at `top y = 0.11 m` (no extra mesh Y-offset, outside `r = 4.35 m` plaza hub and `±1.72 m` curbs), `park-paver` as a single unified extruded hub+walkway at `top y = 0.14 m`, mulch beds at `0.126–0.174 m` with dark-granite edging (`0.148 m`), and granite curbs at `0.19 m`. Both lawn and paver textures use `repeat(1, 1)` with world-aligned metric UVs; keep hedges, shrubs, mulch beds, and edging merged inside `park-detail` (`0` extra draw calls).
- **Movable Parked BMWs (Sleeping Dynamic Bodies):** Each parked car is created as an `EMotionType_Dynamic` body (`LAYER_MOVING`, `1,650 kg`, lowered `OffsetCenterOfMassShape` `-0.18m`, friction `0.98`, damping `0.72` / `0.92 × parkedCarDrag`, `mAllowSleeping = true`) with **`EActivation_DontActivate`**. It costs near-zero CPU while asleep and wakes automatically on impact.
- **Breakaway Street & Park Props (Post-Step Queue, Trees Excluded):** Intact lamp posts (`110 kg`, cap `16`, `1.0×` threshold, `16%` bleed), hydrants (`70 kg`, cap `12`, `1.0×`, `22%`), traffic signals w/ mounted street signs (`160 kg`, cap `12`, `1.25×`, `20%`), trash bins — street & park sharing one batch (`22 kg`, cap `24`, `0.65×`, `6%`), park benches (`48 kg`, box collider, cap `16`, `0.75×`, `10%`), and park globe lamps (`65 kg`, cap `16`, `0.85×`, `12%`) start as `NON_MOVING` static bodies driven by `BREAKABLE_PROP_SPECS`. **All street and park trees remain strictly unbreakable.** `ContactListenerJS` implements **all 4 Emscripten virtuals** inside a `try/catch` guard and **never mutates bodies inside `OnContactAdded`** — it only enqueues hit metadata into a pre-allocated queue (`breakQueue`, cap `24`). Immediately *after* `joltInterface.Step()`, `drainBreakQueue()` removes the static body, spawns a dynamic tumbling body inside its capped ring pool, bleeds player momentum from the pre-step velocity snapshot, and applies a topple/launch kick.
- **Decoupled Ground-Projected Contact Shadows:** `src/effects/contactShadows.ts` renders yaw-only, flat horizontal feathered shadows (`y = groundY + 0.018`, height fade/expand `0→2.5m`, `abs(up.y)` rollover narrowing) for the player car and moved parked BMWs so shadows never pitch, roll, or flip with the chassis.

### Preventing Object Duplication (Single-Owner `InstancedMesh`)
- **No Separate Dynamic Clone Pools:** Never pair a static batch with a separate dynamic clone `InstancedMesh` for the same prop. All movable/breakable assets (`prop-parked-car-coupe`, `prop-car-contact-shadow`, `prop-lamp-post`, `prop-lamp-lens`, `prop-lamp-pool`, `prop-lamp-cone`, `prop-hydrant-red`, `prop-signal-pole`, `prop-signal-green-ave`, `prop-signal-red-cross`, `prop-signal-spill`, `prop-street-sign-ave`, `prop-street-sign-cross`, `prop-trash-bin`, `prop-park-bench`, `prop-park-lamp`, `prop-park-lamp-globe`, `prop-park-lamp-pool`) belong to `DYNAMIC_PROP_NAMES` in `src/world/cityBatcher.ts` and `src/world/cityBatchPool.ts`. Overlay/light meshes (`ZERO_ON_DISPLACE_NAMES`: `prop-car-contact-shadow`, `prop-lamp-pool`, `prop-park-lamp-pool`, `prop-lamp-cone`, `prop-signal-spill`) zero-scale cleanly when their parent prop moves or breaks.
- **Excluded from Static Merge & Quadrant Split:** `DYNAMIC_PROP_NAMES` buckets are never baked into merged world `BufferGeometry` and never split into quadrants. Each stays in **one unified `InstancedMesh`** with `frustumCulled = false` (`userData.isDynamicProp = true`) so displaced instances never vanish when chunk bounds or the origin leave the frustum.
- **Deterministic Shared `propUid`:** `streetscape.ts`, `cityBuilder.ts`, and `joltWorld.ts` all construct the exact same `propUid` from `cell.building.seed` (`${seed}:lamp:${i}`, `${seed}:hydrant:${i}`, `${seed}:signal:${i}`, `${seed}:trash:${i}`, `${seed}:parkBench:${i}`, `${seed}:parkLamp:${i}`, `${seed}:parkTrash:${i}`, `${seed}:car:${i}`), storing `mesh.userData.propUids` alongside matrices.
- **Live Slot Map & Repack Persistence:** During batch builds, `cityBatcher.ts` / `cityBatchPool.ts` populate `propSlotMap: Map<string, PropSlotRef[]>` linking each `propUid` to **all** of its sub-mesh slots (e.g., pole + lamp lens + cone + pool, signal pole + lens + street signs + spill, car + static shadow). On wake/breakaway, `DriveModeController` calls `cityStreamer.updateDynamicProp(propUid, matrix)` to move those exact original slots in place (zero-scaling light/shadow overlays) and caches the matrix in `displacedProps` so chunk repacks never reset moved/broken props to their blueprint rest transform. Missing `propUid` lookups log an explicit `console.error`.

## Interior Mapping & Visibility Synchronization Rules (non-negotiable)

- **Parallax Raycast Shader:** Never build physical 3D room boxes behind windows. Use a single flat `THREE.PlaneGeometry` quad per window bay with a custom GLSL `ShaderMaterial` raycasting a virtual room box (`[-1, 1]` in tangent space, depth `uRoomDepth`). Keep raycasting branch-light (skip room lookup/intersection when `fromTop < vBlindHeight`).
- **Mandatory Scene Fog Parity:** Every custom window `ShaderMaterial` must set `fog: true`, merge `THREE.UniformsLib.fog` via `THREE.UniformsUtils.merge()`, include `#include <fog_pars_vertex>` + `#include <fog_vertex>` (with `mvPosition`), and include `#include <fog_pars_fragment>` + `#include <fog_fragment>` at the end of `main()`.
- **Per-Chunk Atomic Visibility:** Do not batch windows globally across streamed chunks. Mount one `InstancedMesh` per architectural style inside each chunk's `THREE.Group` in the same synchronous frame as the building shell.
- **Frustum Culling & Bounding Spheres:** Always call `computeBoundingSphere()` and keep `frustumCulled = true` on chunk window batches to match parent building shells.
- **Shared Resources & Clean Disposal:** Reuse one base `PlaneGeometry`, one `ShaderMaterial`, and one procedural room `CanvasTexture` per style across all chunks (`SharedWindowStyleAssets`). On chunk unload, dispose only chunk-specific `InstancedMesh` instance buffers.
- **Per-Window Instanced Attributes:** Pass `aBlindHeight` (`0.0–1.0`) and `aLightState` (`0.0` dim / `1.0` lit + backlit blinds) as `InstancedBufferAttribute`s, blending a subtle Fresnel sky reflection over the room.

## Intersection Stress Benchmark

- `?bench=400kmh` and the Performance drawer's `Run 400 km/h On-Rails Audit` run the same 24-cell deterministic rail path with Jolt stepping, streaming, camera/audio, impostors, shadows, and rendering active. Escape and manual drive input abort; the completed result is exposed as `window.__lastIntersectionBench` and through Copy Audit Report.
- The 4096-frame typed-array recorder must remain allocation-free while recording. Expand scalar buffers for new per-frame telemetry and allocate report arrays only when stopping. Preserve the worst-five frame dump and `T-1..T+4` boundary buckets.
- Forward visual/Jolt prefetch is speed-derived and must preserve the near-car safety region. Report missed-ahead crossings and pending queue maxima; do not report the optimization as successful unless the measured missed count is zero.
- Use `rafDeltaMs - cpuWorkMs` only as GPU/compositor residual. It is not a hardware GPU timer. Include browser renderer and viewport in reports, and do not use SwiftShader measurements to claim native Metal performance.
- Distances are derived from `getCellSize(config)`: with 38m cells, 24 cell crossings are 912m. Keep `HorizonImpostorManager` opaque and preserve real/impostor parity and cleanup invariants while profiling.
- Visual parity reports must record a controlled starting mood preset, swap boundary, viewport, DPR, and whether every baked atlas loaded. Browser/headless comparisons are only valid when those fields match.
- GPU upload telemetry must count dirty bytes actually flushed to attributes, not CPU bytes queued for later frames. Split large ranges at the configured per-frame budget and prioritize atomic urgent-chunk uploads before background work; still report missed-ahead commits independently.

- **Window Pane GLSL Parity:** Shared room occupancy/emission lives in `facadeLighting.ts`; pane reflection/mullion and parallax-room helpers in `windowPaneLighting.ts` currently serve `interiorWindows.ts`. Do not claim horizon parity until `HorizonImpostorManager` consumes those helpers with matching room keys, per-style depths/Fresnel, window blueprint ratios, atlas UV orientation, pane tangent basis, and tone-map/output handling, and `npm run audit:visual` passes under identical preset/boundary/viewport/DPR.
- **400 km/h Upload Cap:** Count actual flushed bytes across city batcher and horizon uploads. Urgent atomic chunk uploads precede background work. Do not raise a flush cap while dirty ranges can fragment-write VBO ranges already being drawn; use staged or inactive chunk slots and require zero missed-ahead commits in the full-skyline benchmark.
- **City Buffer Integrity:** Dirty ranges must align to the full interleaved attribute element or triangle index group, and remain disjoint across unrelated chunk slots. Upload all matching vertex slices before exposing indices; evicted index slots must be excluded/zeroed before recycling and slot reuse waits for the clear upload/render. Keep pending visual/upload chunks at or below 24 and preserve the narrow velocity corridor and depth-first cell completion.
- **Merged Pool Index-Hole Culling:** Preserve live allocation index ranges and only group contiguous active spans in selected high-waste merged pools. Three.js honors `BufferGeometry.groups` only with a material array, so use `[sharedMaterial]` to preserve the same shader program. Bound additional groups by a measured renderer-call budget, and never recycle a retired span before its zero-index upload is rendered.
- **Radial Horizon Face Culling:** Horizon instances are viewed from inside the ring. Sector box geometry may omit back-facing walls only when radial sector assignment guarantees the retained faces face inward; axis-centered sectors must keep both neighboring side orientations. Derive triangle telemetry from each sector geometry's actual index count, not a fixed triangles-per-box assumption, and verify skyline/LOD silhouettes with the visual audit.
## Shadow and LOD Audit Invariants

- Keep directional shadow-map camera snapping separate from the radial shadow-feather center: the camera target may be texel-aligned, while the feather center tracks continuous player world XZ. Keep feather end + maximum snap displacement inside the orthographic half-extent.
- GLSL `smoothstep` edges must be ascending. For an inverse ramp, use `1.0 - smoothstep(low, high, x)`.
- Locked rooftop A/B captures must record and render exclusive states: Pre is solid LOD1 with LOD0 hidden; Post is LOD0 with the matching LOD1 proxy hidden. Record a changed-pixel count inside the geometric mask and reject a zero count.
- Parked-car contact shadows must finish their smooth distance shrink before their existing CPU tier removal radius.

## Vehicle Damage, Steering Wheel & Contact Shadows

- Keep the cockpit steering wheel and road-wheel hubs on one steering source: `DriveModeController` reads `jolt.wheelSkid[0].steerAngle` for both, and the wheel spins about its pivot-local **Y** axis (`baseQuaternion × Ry(steerAngle × CITY_CONFIG.driving.steeringWheelRatio)`). The GLB steering-wheel rim lies in the pivot-local X-Z plane (Blender local Z becomes glTF local Y), so local Y is the column spin axis. Do not layer an independent visual steering lerp on the cockpit wheel.
- Track bodywork damage through `VehicleDamageSystem` (`src/vehicle/vehicleParts.ts`) for both player and parked cars: one panel per impact, first qualifying impact bends, a later impact on that bent panel at `>= partDetachSpeedKmh` detaches it once (geometry removed from `CarSoftBody`, Jolt debris body spawned, visual hidden). `repairAll()` restores geometry, re-binds detached panels, removes debris bodies/visuals, and clears manual node edits.
- Manual crash-cage edits go through `CarSoftBody.applyManualNodeOffset()` / `moveSelectedDebugNode()`, which apply skinning immediately and mark nodes so lattice/dent clamps skip them until `repair()`. While `showCageDebug` is on and a node is selected, WASD/arrows and gamepad D-pad edit the node (A/Left `+X`, D/Right `-X`, W/Up `+Y`, S/Down `-Y`, Q/E Z) and driving inputs are zeroed; pointer clicks on the canvas raycast cage nodes before starting driver mouse-look.
- Detached-part visuals are 1-instance `InstancedMesh` clones using the shared `sport-coupe-v3` material (glass uses `hero-car-glass-v1`) and are driven from Jolt body transforms; prune visuals when Jolt evicts a body and dispose owned clone geometries on repair/reset/chunk unload/dispose.
- Parked cars use the same tapered coupe hull, CoM offset, `PARKED_CAR_BODY_CENTER_Y` origin, contact-event extraction, and soft-body cage as the player. A damaged parked car lazily clones the procedural split geometry (`createProceduralParkedParts()`), hides its original instanced slot, and is cleaned up when its chunk unloads or street props reset.
- Ground contact shadows are decoupled yaw-only feathered quads; opacity/scale come from `CITY_CONFIG.ultraRealism.carContactShadowOpacity` / `carContactShadowScale` (player + moved/damaged parked cars) and static parked shadow material opacity syncs in `streetscape.applyLiveConfig()`. Never enable per-frame directional shadow-map updates for vehicle shadows.
- Persistent LOD0 shell and detail streaming are separate: the shell radius is 200m with 50m unload hysteresis; detail pools stage to 165m on the forward avenue (or 120m elsewhere while moving) and blend lit color into shared fog from 165→115m while remaining opaque with depth writes enabled. Small clutter uses base-pivot scale from 165→125m; full-size parked cars and streetlights are not scaled. Shell readiness is tracked independently from later detail uploads. LOD1/LOD0 uses the configured 200→165m seam; LOD2/LOD1 changes exclusive ownership at the 420m proxy radius with identical macro geometry.
- Merged city vertices use a 28-byte packed layout: float32 position (12B), normalized int8 normal (4B), float16 UV (4B), normalized uint8 color (4B), float32 chunk slot (4B). Core and detail uploads have separate readiness counters so detail tails cannot hold an otherwise complete core shell hidden.
- Directional shadows may lead the car along horizontal velocity, but the feather center follows the continuous forward-shifted anchor while only the shadow camera target is snapped. Refresh the shadow map in the same frame as each snapped target move; never use a delayed rebake for high-speed driving.
- Highway streaming reports must measure the full visible forward avenue, including center and both adjacent sides through 160m, rather than a single centerline chunk. Record coverage percentage and active pool-slot high-water mark with the 200/400km/h runs.

## GTA V Handling, Smashable Glass & Camera Modes

- Keep the default GTA V handling preset research-aligned: `brakeBiasFront` in `0.55–0.70`, `lateralPeakSlipDeg` around `10–12°` with `lateralHighSlipGrip >= 0.80`, base downforce `~0.20` (≈0.14G at top speed), rear grip slightly above front, and the moderate speed-sensitive lock curve (`0.68 @ 60`, `0.46 @ 120`, `0.30 @ 200 km/h`). Expose new handling knobs in `CITY_CONFIG.driving`, `handlingPresets.ts`, `joltWorld.syncLiveTuning()`, and the Debug Menu; editing them switches the preset to `Custom`.
- Vehicle camera views are `close-chase`, `far-chase`, `driver`, and `hood`; the drive-mode `cinematic` orbit view is removed (the separate `C`/flyby drone camera remains). Sanitize persisted/JSON-loaded `cameraView` values to `close-chase`.
- All player/parked panel damage goes through `VehicleDamageSystem` (`src/vehicle/vehicleParts.ts`), including the Debug Menu Fire Impact tester. Procedural coupe splitting must preserve localized per-panel bounds; second-hit detachment prefers a nearby already-bent panel when the contact shifts slightly.
- Glass panes are owned by `VehicleGlassSystem` (`src/vehicle/vehicleGlass.ts`): GLB panes use dedicated transparent meshes (door glass reuses the part mesh); damaged parked clones collapse glass vertices in place and re-apply collapse after cage skinning. A pane smashes on direct impact above `glassSmashMinSpeedKmh` or when its 3 nearest pillar/roof/belt cage supports deform past `glassBreakDeformation`; shards use the pooled `GlassShardSystem` (`glassShardCount` per pane) and repair/reset restores panes.

## Procedural Crash & Glass Audio

- Keep impact audio offline-synthesized into a small stereo variant bank (`src/audio/impactSynthesis.ts` → `buildImpactVariantBank`) at AudioContext startup; one-shot playback only creates `BufferSource → optional distance low-pass → gain → StereoPanner → compressor`. Never synthesize large buffers on the render loop.
- Crash layers: falling low thump, low body noise, dual decorrelated band-pass crunch, short high crack, 8 inharmonic metal modes, delayed bounce panel, settling rattles, short street-canyon reflections. Glass layers: high-pass crack/snap, car-window pop thump, >2.5kHz fast-decay glass modes, crackles, randomized stereo shard pings, scatter tail. Normalize peaks `<= 0.92`, remove DC, and fade edges to zero.
- Mix knobs live in `CITY_CONFIG.audio.impactMix` / `glassMix` and Debug Menu; status counters (`impactsPlayed`, `glassSmashesPlayed`) stay on `VehicleAudioStatus`. Play glass spatially from the pane's world center relative to the camera (pan + distance attenuation/low-pass).
- Crash-cage node editing: WASD/arrows/D-pad move X/Y; holding Shift repurposes W/S/Up/Down onto Z; Q/E always map to Z; Escape deselects the active node and restores normal driving input.
# Vehicle Pool / Wake Parity

- Static parked coupes and wake-on-impact meshes share `createSportCoupeMaterial()` and the same complete `createSportCoupeGeometry()` attribute contract (`position`, `normal`, `uv`, `color`, `aCarPart`). Parked coupe geometry stays in `InstancedPool`, outside the Stage 1 packed merged-vertex encoding. Preserve the material's coupe-owned 120–160m smooth distance fade; do not apply a generic distance-fade clone.

## HLOD Macro Silhouette Audit

- `buildHlodMacroMassingBoxes()` is the shared source for horizon LOD2 and proxy LOD1 shaft tiers, setback ledges, crowns, and spires. Keep its output aligned with `computeTierLayout()` and `computeRooftopSilhouetteBoxes()` used by LOD0.
- Do not add a LOD2↔LOD1 vertex morph. The seam changes which opaque tier owns the cell at the configured proxy radius; a geometry shape or total-height change is a regression.
- Run `npm run audit:lod-silhouette` after changing building massing or HLOD geometry. It writes `output/lod-silhouette-audit/latest/{lod-silhouette-montage.png,lod-approach-strip.png,live-lod-approach-strip.png,report.json}`. The pairwise silhouette montage uses normalized Canvas2D projections of canonical massing boxes; the separate live approach strip is captured from the game renderer while approaching a deterministic Art Deco ziggurat/spire from 460m to 380m.

# Pool Visibility and Render Resolution

- Shared merged/instanced pool meshes must be hidden when they have no live allocations and re-shown on insertion, so empty pools do not enter color or shadow submission. Keep that state tied to live allocations, not allocator high-water marks.
- Bound drawing-buffer resolution by both the DPR cap and a physical-pixel budget at startup and resize; benchmark with a wide CSS viewport and DPR > 1, and report actual drawing-buffer dimensions.
- Chunk LOD dissolve thresholds are world-anchored and deterministic. Avoid screen-space noise for camera-moving transitions; it swims over stationary facades and props.
- When recentering the incremental horizon ring, enqueue cells in the new circular coverage but outside the old circle, not merely outside the old square. Keep unprocessed entrants if a second recenter occurs before the upload queue drains, then recompute their distance/LOD state around the latest anchor.
- Opaque distance-faded details must bind every fragment uniform used by the fade hook, fade toward sampled local diffuse albedo by default (not bright global sky/fog), and apply any radiance attenuation through the shared `CITY_CONFIG.streaming.detailFadeBrightnessFloor` uniform. Use the Debug Audit panel's Prop Visibility & Fade export plus a live motion capture to check populated hidden pools and missing fade hooks.
- The isolated archetype and time-of-day silhouette gates use the same geometric magenta mask with fog and tone mapping disabled. Do not use sky-color subtraction for limestone/bright facade silhouettes.

## Engine Audio & Cornering Grip/Stability

- Keep the AudioWorklet engine layered by role: physics RPM/idle lope → per-cylinder firing envelopes + sub body → I6 harmonic stack with load waveshaping → dual-scroll exhaust waveguide/growl/rasp/overrun → intake airbox + turbo → close-mic valvetrain/injector/belt mechanical bed → stereo canyon tail. Preserve tanh limiting at `0.85` and k-rate parameter smoothing; verify with the offline `tests/engineAudio.test.ts` worklet harness (no clipping, audible idle RMS, stereo width, idle block energy variation).
- Keep cornering grip and high-speed stability paired: GTA V preset uses rear-biased lateral grip (`frontGrip 1.66 / rearGrip 1.84`), broad `lateralPeakSlipDeg 12` with `lateralHighSlipGrip 0.92`, live `downforceScale` (~0.46), 2.25Hz/0.74/1.45 suspension/ARB, and speed-gated MDM intervention (13°→9° slip gate). New handling knobs live in `CITY_CONFIG.driving`, `handlingPresets.ts`, `joltWorld.syncLiveTuning()`, and Debug Menu; verify with `tests/handlingGripStability.test.ts` (≥1.25g @80, ≥1.36g @140, ≤14° slip at 165 km/h lane change, no spin).

## Crash Impact Audio

- Keep crash one-shots severity-tiered (`lightCrashes` for <0.36 intensity bumps, `crashes` for heavy impacts), pre-rendered incrementally per macrotask at AudioContext startup. Heavy crashes need contact crack, dual-stage sub thump, crunch/panel noise, granular crumple, dual modal clusters, stress creaks, delayed bounces, debris rattle tail, and outdoor tail; light taps stay shorter/brighter with fewer layers.
- Play crash/glass SFX through the master compressor with a brief engine-bus duck (`engineDuckGain`) and contact-X pan; keep peak normalization ≤0.94 and fade edges to zero. Update `tests/impactAudio.test.ts` when changing synth layers or bank counts.

## Chase Camera Pivot

- Anchor the chase/orbit pivot horizontally to the rigid rotated car CoM (`PLAYER_BODY_COM_LOCAL` passed as `VehicleCameraInputs.carCoMLocal`), never to a horizontal low-pass of `carPos`; only damp vertical bump motion. Keep look-ahead offsets out of the orbit look target while the user is orbiting.
## Close-Range Streaming Priority

- Cells within 80m of the real camera must preempt speculative admission/build work and detail upload locks held by cells beyond 100m. Use the immediate camera/car forward vector for turn changes; keep the damped forward anchor only for look-ahead distance. Preserve retained pending admissions across replans. For cells inside 80m, replace LOD1 as soon as the complete watertight CORE_SHELL payload is resident; DETAIL pools are additive and must not gate shell visibility. Keep the existing per-frame GPU byte budget unchanged. Noclip streaming uses active camera XZ, the fly controller's current planar velocity for look-ahead distance, and the camera's immediate horizontal view direction for turn-sensitive corridor admission. Streaming distance checks are horizontal XZ only.

- Horizon shader changes must count the full vertex-attribute footprint, including `position`, `normal`, all custom instanced attributes, and the four `instanceMatrix` columns. Pack style/seed or other small scalar metadata when needed; validate shader linkage and visible output in Chrome after compile-only checks.

## Horizon LOD Submission

- Preserve the eight radial horizon sectors and their conservative fine bounds. The primary horizon pass owns the ring depth; the seam alpha overlay must use `LessEqualDepth` and compact per-sector buffers for committed LOD1 boxes instead of submitting all horizon slots a second time. Reset compact slot ownership/counts on full ring rebuild and remove a cell's overlay slots before recycling its horizon slots.
- Art Deco LOD0 upper walls must stay full 3D (piers, spandrels, trims, and window bays); the analytic single-quad upper-wall experiment is retired. Verify both building geometry and live horizon ring after generator/shader changes.
- Lossless building-face removal requires geometric coverage proof at the generated module bounds. For setback parapets, remove only the backing wall's top/bottom faces covered by the coping and roof slab; preserve the coping's exposed underside and all exterior walls. Add deterministic triangle-count coverage to the facade-factory tests.
- Merged-pool frustum draw groups share one global extra-call budget. Allocate that budget per omitted index gap (largest triangle savings first), not all-or-nothing per pool, and keep the motion audit ceiling synchronized with the currently requested 112 total calls.

## Procedural Street-Level Lights Convention

Reference implementation: park globe lamps (`prop-park-lamp`, `prop-park-lamp-globe`, `prop-park-lamp-pool`) alongside cobra-head streetlamps (`prop-lamp-post`, `prop-lamp-lens`, `prop-lamp-pool`, `prop-lamp-cone`). Shared state lives in `src/lighting/streetFixtureLighting.ts`.

### Required Fixture Anatomy
1. **Structural housing (`InstancedMesh`):** Opaque post/bracket/base geometry (`castShadow = false`, `receiveShadow = true`) using an existing shared structural material.
2. **Emissive lens or globe (`InstancedMesh`):** Separate geometry (never baked into a non-emissive vertex-colored post!) reusing `StreetscapeLibrary.getLampLensMaterial()` so all street-level fixtures share one `lampLensTaper: true` shader program (`0` extra programs, `70–130 m` anti-flicker distance taper).
3. **Ground light pool (`InstancedMesh`, where appropriate):** When a fixture illuminates surfaces outside the analytic street-grid shader (e.g. park interiors, plazas, alleys), emit a soft radial additive decal sharing `StreetscapeLibrary.getParkLampPoolAssets()` (`lightPoolGeometry`, `uDistantOnly = 0.0`, identical GLSL program to `prop-lamp-pool`, `fog: true`, `transparent: true`, `depthWrite: false`, `AdditiveBlending`, `polygonOffset: true`). Size diameter roughly `~1.8–2.0×` mount height (`PARK_LAMP_POOL_SCALE = 0.58` → `5.8 m` pool for the `3.1 m` park globe lamp) and lift `+0.008 m` above the local paved surface (`PARK_LAMP_POOL_Y_OFFSET`). Do **not** attach per-fixture `THREE.PointLight`/`SpotLight` objects.

### Time-of-Day Preset On-State Contract
All fixtures evaluate `evaluateStreetFixtureLightState()` (`computeStreetFixtureOnFactor()`) continuously from `CITY_CONFIG.lighting.timeOfDay`, `skyDome.cloudCoverage`, `computeNightFactor()`, and `streetscape.streetLightIntensity`:

| Preset | `onFactor` | Lens / Globe Read | Emissive Intensity | Ground Light Pool |
| --- | --- | --- | --- | --- |
| `crisp-morning` | `0.00` | Unlit frosted glass (`#cfd4da`) | `0.00` (off, zero bloom) | Off (`alpha = 0`) |
| `overcast-rainy` | `~0.28` | Soft warm practical glow (`#ffd394`) | `~0.71` (below `0.95` bloom threshold) | Subtle warm pool |
| `golden-hour` (dusk) | `~0.55` | Clearly warm amber lit (`#ffd394`) | `~1.25` (gentle restrained bloom) | Visible warm pool |
| `dusk-night` | `1.00` | Bright warm incandescent (`#ffe4bd`) | `~2.53` (`<= 2.8` ceiling, tapered `70–130 m`) | Full soft warm pool |

### Live Updates, Breakaway & Parity Checklist
- **Zero rebuilds on preset change:** `applyLiveConfig()` calls `applyStreetFixtureMaterial()` and updates `parkLampPoolMaterial` / `lampConeMaterial` uniforms in place; geometry is never rebuilt.
- **Disabling `lighting.enabled` or `streetscape.enabled`:** Forces `onFactor = 0.0`, `emissiveIntensity = 0.0`, and hides pool overlays.
- **Single-owner dynamic prop sync:** Bind the structural post, emissive globe, and ground pool with the exact same `propUid` (e.g. `${seed}:parkLamp:${i}`). List all three in `DYNAMIC_PROP_NAMES` and list the pool overlay in `ZERO_ON_DISPLACE_NAMES` and `LIVE_TOGGLE_NAMES` (`cityBatcher.ts`, `cityBatchPool.ts`) so breaking a fixture moves post + globe together and zero-scales the ground pool.
- **Budgets & Parity:** Zero dynamic `PointLight`/`SpotLight`, zero new shader programs (`Programs <= 53`), `castShadow = false`, fog-synced additive pools, and peak draw calls kept `<= 112` (offset pool additions inside `maxMergedGroupExtraCalls` when needed).
- **Regression tests:** Cover preset progression, live uniform sync without rebuilds, shared material/shader program reuse, zero lights, and breakaway sync in `tests/streetFixtureLighting.test.ts`.
