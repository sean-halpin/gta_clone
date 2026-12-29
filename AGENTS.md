# AGENTS.md

Instructions and working agreements for AI agents contributing to `gta_clone`, a game built with **Three.js**.

## Core Rules

1. **Commit and push whenever tests pass.**
   - After making changes and confirming the test suite passes, stage your changes, write a clear commit message, commit, and push to the remote repository.
   - Do not push broken code or failing tests.
   - Do not skip tests to get a commit pushed.

2. **Keep project documentation up to date.**
   - Every meaningful change should update the relevant doc(s) below so future agents have accurate context.
   - Record:
     - **Tasks** in [docs/TASKS.md](docs/TASKS.md)
     - **Status** in [docs/STATUS.md](docs/STATUS.md)
     - **Experiments** in [docs/EXPERIMENTS.md](docs/EXPERIMENTS.md)
     - **What to avoid** in [docs/AVOID.md](docs/AVOID.md)
     - **Conventions** in [docs/CONVENTIONS.md](docs/CONVENTIONS.md)

## Workflow

1. **Before starting:** Read [docs/STATUS.md](docs/STATUS.md), [docs/TASKS.md](docs/TASKS.md), and [docs/AVOID.md](docs/AVOID.md) to understand current state, priorities, and known pitfalls. Check [docs/CONVENTIONS.md](docs/CONVENTIONS.md) before writing code.
2. **During work:** Claim or update your task in [docs/TASKS.md](docs/TASKS.md). Log any technical spike or experiment (whether it succeeded or failed) in [docs/EXPERIMENTS.md](docs/EXPERIMENTS.md).
3. **When something goes wrong or surprises you:** Add a concise entry to [docs/AVOID.md](docs/AVOID.md) so it is not repeated.
4. **Before finishing:**
   - Run the full test suite (and build/typecheck once configured).
   - Update [docs/STATUS.md](docs/STATUS.md) and [docs/TASKS.md](docs/TASKS.md).
   - Once tests pass, **commit and push**.

## Skyline Hierarchy & Art Deco Crown Rules

- **No Universal Spires:** Never attach needle spires to every Art Deco building. Spires must be strictly height-gated (`floorCount >= 28`) and probability-gated (`<= 15%` of qualifying tall Art Deco towers) so landmark towers stand out naturally.
- **Crown Diversity:** Require at least three distinct Art Deco roof terminations:
  1. Flat roof with decorative stepped parapet wall and recessed mechanical bulkhead (`~75%`).
  2. Stepped ziggurat / low-pitched pyramidal crown cap with 1–2 decreasing tiers (`~15%`).
  3. Height-gated landmark needle spire (`8.0m–22.0m`, `1–2` octagonal/square lantern tiers, proportional tapered radius).
- **Performance:** Reuse shared geometries and materials for rooftop bulkheads, parapet fins, ziggurat tiers, lantern tiers, and spire needles across buildings.

## Lighting & Shadow Standards

- **Never Use Flat `AmbientLight` Alone:** Always pair a shadow-casting low-angle `DirectionalLight` (warm tint, tight snapped orthographic frustum, `shadow.bias = -0.0005`, `shadow.normalBias = 0.02` to prevent shadow acne) with a `HemisphereLight` (cool blue sky fill + dark warm ground bounce) and a procedural `scene.environment` reflection map baked via `PMREMGenerator`.
- **No Per-Frame Shadow Re-Renders:** Always set `renderer.shadowMap.autoUpdate = false` and trigger `renderer.shadowMap.needsUpdate = true` only on initial load, when chunks stream in/out, or when the directional light's snapped target moves.
- **Shadow Caster Budget:** Only primary building massing meshes (`baseCore`, `core`, `roof`, `corner`, `crown`, `roof-bulkhead`, ziggurat/lantern/spire) may set `castShadow = true`. All small architectural trim, mullions, piers, belt courses, instanced windows, water-tower legs, and breakup props must set `castShadow = false` (with `receiveShadow = true`).
- **Fill-Rate Cap:** Clamp `renderer.setPixelRatio(Math.min(window.devicePixelRatio, 1.5))` (never above `2`) and cap shadow maps at `2048x2048` using `THREE.PCFShadowMap` to maintain 120 FPS.
- **No Unscaled Daytime Reflections at Night:** Whenever sky/fog presets change, `HemisphereLight` colors/intensity, `PMREM` environment reflections (`scene.environment` re-bake + `envMapIntensity`), and custom window shader `uSkyColor` reflections must all update together so night scenes never retain daytime ambient bounce.
- **Dynamic Window Light Ratio:** Changing `litRatioUpper` or `litRatioStorefront` in `CITY_CONFIG` must update the shared room-occupancy uniforms in real time without rebuilding geometry. Blueprint room keys remain fixed while their occupancy thresholds change.
- **No Crushed Black Shadows (`#000000`):** Night presets must always pair cool twilight `HemisphereLight` sky fill (`#2d4d7c`) with warm amber urban ground bounce (`#52351a`, `hemiIntensity >= 0.45`) and moonlight (`>= 0.40`) so architectural masonry and normal maps stay readable.
- **Non-Emissive Road Markings:** Road paint materials must never use emissive colors or pure `#ffffff` albedo; use lit `MeshStandardMaterial` with diffuse albedo `<= #b8bec4` so markings darken naturally at night.
- **Adaptive Glass Fresnel (`uFresnelStrength` & `uNightFactor`):** Suppress Fresnel sky reflections (`<= 0.10`, `#050a14`) and unlit ambient (`~0.03`) via `uNightFactor` at night so unlit glass looks genuinely dark and never brighter than surrounding masonry.
- **Canyon Ambient Floor at Night:** Night presets must include a twilight `AmbientLight` fill (`#364f78`) alongside `HemisphereLight` so shadowed skyscraper canyons never crush to `#000000`.
- **Verified Night Preset Baseline:** The canonical `Dusk / Night` preset (`NIGHT_PRESET` in `src/config/cityConfig.ts`) locks in `sunElevation: 85`, `sunColor: '#8e650b'`, `sunIntensity: 2.3`, `ambientIntensity: 1.5`, `hemiIntensity: 1.34`, `envMapIntensity: 1.4`, `exposure: 1.62`, `litWindowBrightness: 0.75`, and `bloom: { strength: 0.94, threshold: 0.94, radius: 0.94 }`.
- **Shadow Map Refresh on Preset Change:** Whenever a mood preset or live control modifies `sunAzimuth`, `sunElevation`, or `shadowsEnabled`, flag `renderer.shadowMap.needsUpdate = true` once so building canyon shadows update to the new light angle without enabling per-frame `autoUpdate`.

## Procedural Materials & Vertex AO Standards

- **Shared Texture Cache:** All procedural `CanvasTexture` maps (albedo, bump, roughness) must be generated once per architectural style (`createStyleSurfaceMaps(style)` in `src/world/manhattan/surfaceMaps.ts`) with mipmaps enabled (`RepeatWrapping`, `LinearMipmapLinearFilter`) and cached globally—never created per building or chunk.
- **Metric UV Mapping:** Scale wall and pier UVs in metric world units (`1 repeat = 2.0m`) via `applyMetricBoxUVs` so masonry grain and mortar lines never stretch on varying bay sizes.
- **Baked Vertex AO:** Enable `vertexColors: true` on primary masonry/trim/metal materials and bake ground-contact grime (`0.0m–3.5m`), overhang contact shadows, and window recess shading into vertex colors at geometry creation time (`applyBuildingVertexAO`) for zero per-frame GPU cost.

## Streetscape & Ground-Level Standards

- **Elevation Hierarchy:** Roadbed sits at `y = 0.0m`, road markings overlay sits at `y = 0.01m` (with `polygonOffset = true` to prevent Z-fighting), and raised chamfered sidewalks / building bases sit at `y = 0.15m`.
- **Intersection Clearance:** Double yellow centerlines and dashed white lane lines must terminate cleanly at the white stop bar (`1.5m` before each crosswalk) and never cross crosswalks or intersections.
- **Streetlamp Orientation & Light Pools:** Lamps sit `0.45m` inward from the curb (`>= 2.0m` behind crosswalk ramps) with sleek cobra-head hoods and mast arms pointing outward over the roadway, paired with instanced additive radial-gradient light-pool decals (`4.5m × 4.5m`, `AdditiveBlending`, `depthWrite: false`) instead of `THREE.PointLight` objects.
- **Traffic Signal Exclusivity:** Only one signal lens (Red, Amber, or Green at `emissiveIntensity: 2.5`) may be lit per signal head at any time; inactive lenses stay dark (`emissiveIntensity: 0.05`).
- **Ground-Floor Realism:** Ground-floor retail bays must use fog-synced interior parallax shaders (never flat solid quads) with solid 3D pitched wedge awnings (`height >= 0.45m`, `projection = 1.1m`, closed side cheeks/valances), varied awning presence (`~55%` coverage), and classic NYC fabric colors.
- **Grounded Vehicle Silhouettes:** Instanced vehicles must include sloped glass windshields, grounded rubber tires (`y = 0.0m`), and emissive head/taillights (plus glowing roof signs on yellow cabs)—never bare rectangular boxes.
- **Right-Hand Traffic & Curb Spacing Rules:** Parked vehicles must always orient with right-hand traffic flow, sit `0.35m` from the curb, and maintain `>= 6.0m` center-to-center longitudinal spacing.
- **Prop-to-Awning Clearance (`>= 5.0m`):** Street trees must maintain at least `5.0m` clearance from building awnings, entrance canopies, and projecting signs to prevent foliage clipping.
- Sample the atmospheric Sky-View LUT at zero elevation for directional city fog. Use `scene.fog.color` as the fallback when the LUT or directional coupling is disabled.
- **Sidewalk & Curb Contrast:** Sidewalks must use weathered mid-grey concrete (`#7d8187`, `roughness >= 0.85`) with darker vertical curbs (`#5a5e63`)—never near-white materials that over-reflect hemisphere sky light.
- **Grounded Prop Bases:** Street trees must always sit inside a sunken soil/iron tree-pit grate (`y = 0.155m`), and intersection signs must use readable `CanvasTexture` typography.
- **High-Threshold Selective Bloom:** Any post-processing bloom pass must use a luminance threshold `>= 0.85` and half-resolution render targets so daylight masonry stays crisp while emissive lights glow cleanly at `120 FPS`.
- **Prop Performance Budget:** All street furniture (lamps, pools, hydrants, traffic signals, street signs, manholes, grates, trash bins, parked cars/taxis, tree pits, trunks, and multi-cluster canopies) must use shared `InstancedMesh` batches with `castShadow = false` (and `receiveShadow = true`).
- **Alpha-Card Street Trees & Tree Impostors:** Street and park/plaza trees must share one procedural `1024²` RGBA atlas (`src/world/trees.ts`: two leaf-cluster card tiles, a bark tile, and a full-tree silhouette impostor), one merged instanced geometry (`aTreeImpostor` / `aTreeFoliage` attributes) and one material/batch (`getStreetTreeAssets()`), never `transparent: true` foliage or per-tree meshes. Use `alphaTest` (`0.42` default), `DoubleSide`, `alphaToCoverage`, explicit vertex/leaf shading, and sealed bark/leaf UV regions. Detail card trees are used near the camera; crossed silhouette planes take over across `trees.impostorDistance ± impostorTransition/2` via a per-instance Bayer 4×4 cross-dissolve in `injectAnalyticNightLighting` (`treeFoliage: true`, `TREE_FOLIAGE_UNIFORMS`). Park trees must instantiate the same geometry/material so they merge into the same global batch. Geometry/scale knobs (`canopyScale`, `leafCardCount`, `leafCardSize`) require `rebuildTreeGeometry()` in `CityCellBuilder.rebuildCaches()`, while `alphaTest`, `alphaToCoverage`, `leafTint`, `leafBrightness`, and impostor LOD uniforms must stay live via `CITY_CONFIG.trees` and the Debug Menu "Street Trees & Impostors" section.

## Zero Z-Fighting & Corner Joinery Standards

- **Minimum Separation Offset (`>= 0.01m`):** Two distinct surfaces must never share the exact same world plane (`0.0m` offset). Any trim, jamb reveal, decal, or attachment must be offset by at least `0.01m` (1 cm) along its surface normal or recessed cleanly without overlapping backing geometry.
- **Dedicated Corner Ownership:** Building corners must be owned by a single unified 90-degree corner module/column (`createCornerModule`). Never allow adjacent perpendicular wall panels or quoins to cross through each other at corners.
- **Closed Corner Ledges:** All projecting belt courses, setback parapets, and overhanging cornices must wrap continuously around 90-degree corners with closed corner cap/miter blocks (`createBeltCornerCap`, `createSetbackCornerCap`, `createCrownCornerCap`) with no hollow corner notches.
- **Exclusive Grid Slots:** Every `(tier, face, bayIndex)` grid cell may hold only **one** primary structural module (entrance, storefront, rusticated wall, window bay, or solid pier). Never layer an entrance frame over an un-cut solid wall bay; track slots with `SlotOccupancyTracker`.
- **Mandatory Overlap Verification:** Whenever modifying building facade, corner, or entrance geometry, run `detectOverlappingGeometry()` (`src/debug/overlapDetector.ts`, or `window.checkBuildingOverlaps()` in dev mode) to confirm zero coplanar triangle collisions (`< 2mm` plane distance) and catch unexpected 3D bounding-box volume intersections (`> 5mm` penetration).

## Debug Menu & Configuration Standards

- **Single Source of Truth (`CITY_CONFIG`):** Every new architectural feature, shader effect, lighting/weather preset, or density parameter added to the project **must** register its enable toggle and tunable parameters inside `CITY_CONFIG` (`src/config/cityConfig.ts`), expose a corresponding control in `src/debug/debugMenu.ts`, and serialize cleanly via **Dump JSON**.
- **Input Isolation & Scrollable Layout:** The RHS debug drawer must use a `flex-direction: column; height: 100vh; overflow: hidden;` shell with a `flex: 1 1 auto; min-height: 0; overflow-y: auto; overscroll-behavior: contain;` scrollable body, pinned header/footer, and `stopPropagation()` on pointer/wheel/keyboard events so expanding multiple sections never clips controls or zooms the camera.
- **Zero Overhead When Closed:** Do not run per-frame DOM updates inside `requestAnimationFrame` when the debug drawer is collapsed.
- **Live Slider Reactivity:** Every lighting, atmosphere, bloom, and window-shader parameter in `CITY_CONFIG` must bind directly to live Three.js uniforms or properties on slider `input` with zero city geometry rebuild required.
- **JSON Round-Trip Parity:** **Dump JSON** export and **Load JSON** import (`loadCityConfigFromJson`) must preserve and restore the full `CITY_CONFIG` schema while synchronizing every visible debug drawer control.
- **Debug UI Maintenance Rule:** Whenever a feature, uniform, or rendering pass is added, changed, or removed, its debug UI control, badge (`LIVE` / `REPACK` / `REBUILD`), preset sync, parent disable rule, and doc entry must be updated or pruned in the same pass.
- **No Flex-Shrink on Accordion Sections:** Every section card in `.dd-body` must set `flex-shrink: 0` (with `flex: 1 1 0%; min-height: 0; overflow-y: auto;` on the scroll container) so expanding multiple panels never crushes sibling headers.
- **Accurate Scene Render Telemetry:** When `EffectComposer` post-processing is active, record `renderer.info.render` immediately after the main 3D `RenderPass` rather than after fullscreen post-processing quads.

## Performance Budgets & Repeatable Profiling Standards

- **Strict Draw Call Cap (`<= 150` total calls):** Total `renderer.info.render.calls` for the entire visible city must stay at or below `150`. Never create individual `THREE.Mesh` objects inside loops for props, decals, windows, or building bays—always collapse repeated elements into global `THREE.InstancedMesh` batches (`src/world/cityBatcher.ts`) or `mergeBufferGeometries()`.
- **Triangle Budget (`<= 1.0M` active tris):** Keep total rendered scene triangles (`renderer.info.render.triangles`) at or below `1,000,000` (`1.0M`) to guarantee locked `120 FPS`.
- **Outer-Chunk Architectural LOD (`outerDetailRadius`):** Only secondary facade breakup meshes (`window-*`, `roof-water-tower-*`, `roof-hvac-*`, `facade-*`) are excluded beyond `outerDetailRadius` (`72m`) while keeping macro silhouettes (`crown-*`, `setback-cap-*`, `belt-*`, `pier-*`, `corner-*`) and parallax `interior-windows-*` visible out to `chunkLoadRadius` (`320m`).
- **Silhouette Invariance Across LODs:** Low-LOD and High-LOD buildings must share **100% identical macro silhouettes**—cornice slabs + solid frieze backing walls, setback terrace parapets, full-height vertical pier columns, silhouette-matched corners, and full-width belt courses (`12` tris per box) must always live permanently in the building shell (never distance-culled).
- **Albedo & Spandrel Color Invariance:** Low-LOD and High-LOD facades across all three styles (`art-deco`, `beaux-arts`, `international`) must never differ in surface albedo or spandrel color. Contrasting spandrel bands must be built as continuous single-box vertical backing strips (`createSpandrelColumn`, `12` tris per bay column) inside the permanent base building shell—never distance-culled per floor.
- **CPU Cutoff Outside Shader Fade Band (`outerDetailPadding >= 60m`):** Because `rebuildGlobalBatches()` triggers on `38m` cell boundaries (adding up to `~27m` diagonal travel slack on top of the `~27m` chunk bounding radius), both `outerDetailRadius` and `streetDetailRadius` CPU cutoffs must be padded to at least `detailFadeFar + 60m` (`~235m`) via `CITY_CONFIG.streaming.outerDetailPadding`, and every culled detail material (`window-*`, `facade-*`, `roof-hvac-*`, `roof-water-tower-*`, `prop-*`, `storefront-*`) must route through `ensureDistanceFadeMaterial()` so it is 100% dithered out before mounting/unmounting.
- Blend directional PCF shadows into the shared horizon shadow-height sample over `CITY_CONFIG.lighting.shadowFadeStart` to `shadowFadeEnd` (default `60–90m`), measured in world XZ from the snapped shadow target at ground level. Cap the end inside the `±95m` orthographic extent and retain the projected outer `22%` feather for tall facades and oblique sunlight. Keep caster unload beyond the shadow camera's upstream reach.
- **No Repeated Micro-Cube Trim Arrays:** Never generate arrays of tiny 3D cubes (`< 0.4m`) for cornice dentils, brick courses, or pier rustication blocks. Always represent fine repeating architectural teeth/courses via single continuous trim strips (`<= 12` tris) paired with shared procedural `normalMap` + albedo shadow bands (`createDentilStripMaps` in `surfaceMaps.ts`).
- **Shader-First Micro-Detail:** Fine repeating facade grid details (`< 0.15m` wide, such as window frames, muntins, mullions, and directional `0.2m` window recess cast-shadows) must be rendered via `fwidth()`-antialiased procedural math inside the window shader (`CITY_CONFIG.streaming.shaderWindowTrim`) rather than 3D sub-meshes—eliminating both triangle bloat and LOD pop-in.
- **No Hard `.visible` Snapping Inside View:** Any 3D facade attachment or street-prop batch culled by distance (`outerDetailRadius` / `streetDetailRadius`) must dissolve smoothly across a `>= 40m` camera-distance band (`detailFadeNear: 150m` -> `detailFadeFar: 195m`) using `4×4` Bayer dithering (`smoothDetailDither`) before `.visible` / chunk culling hides it outside the fade range.
- **Top-Consumer Mesh Audit:** `auditScenePerformance()` must always report the top 8 triangle-consuming meshes/batches (`trisPerInstance × instanceCount`) to catch polygon bloat immediately.
- **Street-Detail Distance Culling (`<= 180m`):** Street-level micro-props (`prop-*`: cars, trees, streetlamps, light pools, curb clutter) must be excluded beyond `streetDetailRadius` (`180m`) so outer skyline chunks only render macro building geometry.
- **Instanced Prop Polygon Cap:** Shared geometries used inside `InstancedMesh` batches must stay `<= 500` triangles per instance (warn at `> 600` in `auditScenePerformance`).
- **Chunk Frustum Culling:** Every chunk must maintain a world-space `THREE.Box3` and test `.intersectsBox()` against the camera's `THREE.Frustum` each frame (with a `1.2 × chunkSize` immediate safety radius around the camera).
- **Mandatory `computeBoundingSphere()`:** Every `InstancedMesh` must call `computeBoundingSphere()` immediately after populating instance matrices so Three.js frustum culling works accurately.
- **No Unnecessary `transparent: true`:** Keep all primary building, road, and interior-window materials opaque (`transparent: false`) with `renderer.sortObjects = true` so GPU Early-Z depth rejection culls hidden background pixels behind foreground skyscrapers.
- **Shadow Caster Restriction:** Only primary building massing shells may have `castShadow = true`, and `renderer.shadowMap.autoUpdate` must remain `false` unless lighting or chunks change.
- **Benchmark Warm-Up Rule:** Any automated FPS profiler (`src/debug/perfProfiler.ts`) must flush `2` frames, discard at least `15` warm-up frames after rebuilds/shader changes, measure `60` steady-state frames, and isolate outlier spikes (`> 50ms`) into `stallMs` so rebuild stalls never skew steady-state FPS.
- **Mandatory Post-Feature FPS Audit:** Whenever adding a new visual feature or mesh generator, run the Debug Drawer's **"Run FPS Audit"** and **"Audit Scene Meshes"** tools to verify `Δ Frame Time` stays within budget (`< 8.33ms` total for 120 FPS) before committing changes.

## Photorealistic Material & Shader Standards

- **Pre-Computed Tangent-Space Normal Maps:** Prefer tangent-space `normalMap` textures (`heightCanvasToNormalTexture` / `heightBufferToNormalBuffer` in `src/world/manhattan/surfaceMaps.ts`) over runtime `bumpMap` derivatives for crisp masonry, sidewalk, and asphalt relief at zero extra fragment cost.
- **Grounded Vehicle Contact Shadows:** All grounded vehicles and large street props must include a zero-cost dark radial contact-shadow plane (`y = 0.008m`, `transparent: true`, `depthWrite: false`) instead of enabling dynamic `castShadow`.
- **Architectural Glass Variation & Single-Sheet Glass Bowing:** Window shaders must use half-wave pillow/tilt curvature (`sin(uv * PI)`, amplitude `<= 0.015`) rather than multi-cycle sine waves that create visible swirl bands, paired with an urban canyon reflection gradient below the horizon.
- **3-Layer Parallax Window Stack:** Procedural shader windows (`createInteriorWindowMaterial`) must maintain distinct depth layers along `-vViewDirTangent` (raycast exterior jamb reveal -> beveled normal-shaded PBR mullions & glass -> parallax-offset 3D slatted blinds behind glass -> interior room box). Never render mullions as flat unlit 2D colors or return from the blind branch before compositing exterior glass Fresnel reflections.

## Real and Impostor Building Sync Contract

Real 3D buildings and horizon impostors must stay in sync. Update both render paths when either changes.

- Share the building blueprint for footprints, tier and podium heights, crowns, spires, bulkheads, and rooftop footprints.
- Share masonry, spandrel, and trim colors, `floorHeight`, `bayWidth`, exact window width and height ratios, and the face-indexed `(buildingSeed, floorIndex, bayIndex)` room key. Keep hashing and occupancy thresholds identical in both shaders.
- Sync window palettes, emissive intensity and peak HDR limits, selective bloom thresholds, open-glass attenuation, crown flags and intensity, and street-canyon/podium bounce.
- Sync PCF-to-macro shadows, parapet and HVAC shadows, cloud shadows, vertex and analytic AO, `uEnvAmbientLift`, sun/hemisphere contrast multipliers (`sunContrastScale`, `ambientFillScale`, `shadowDarkness`), decoupled 2-stage aerial fog (`fogStart`, `fogDensity`, `heightFogFalloff`, `maxMidFogOpacity`, `outerHorizonFadeStart → outerHorizonFadeEnd`), and the scene-linear to ACES pipeline.
- Drive height zoning, hero-tower uplift, and park/plaza block cutouts from `src/world/skylineZoning.ts` so `cityLayout.ts`, `cityBuilder.ts`, `horizonImpostors.ts`, `horizonShadowSweep.ts`, and `infiniteGround.ts` stay aligned.
- Sync rooftop weathering/clutter density (`rooftopWeathering`, `rooftopClutterDensity`), glass Fresnel reflectivity and per-pane normal warp (`paneWarpStrength`), and close-up masonry weathering (`masonryWeathering`) via `CITY_CONFIG` and `src/debug/debugMenu.ts`.
- When building, lighting, or shader code changes, run **Seam Calibration Mode** under **Crisp Morning**, **Golden Hour**, **Dusk / Night**, and **Overcast Rainy**. Inspect neighbors or compare the same facade across the frozen handoff. Check silhouettes, room occupancy, color and luminance in the raw view, then restore fog and bloom and check the transition again.

## Atmospheric Sky and Weather

- Draw the sky after opaque buildings and impostors using `gl_Position = pos.xyww` with `LessEqualDepth`, depth testing, and depth writes disabled. Keep sky radiance in the linear HDR scene until ACES output, with final IGN dithering on the visible sky.
- Reuse the `192 × 108` half-float Sky-View LUT. Share its zero-elevation row with directional fog. Bake only when sun, atmosphere, or weather inputs change.
- Double-buffer the `512 × 512` world-direction cloud layer and publish complete snapshots. Freeze wind and sun inputs across the scissor slices in a snapshot. Skip the volumetric slice and sample at zero coverage.
- Use one weather texture lookup for drifting city cloud shadows. Capture the sky and clouds for PMREM after weather or time-of-day selection, on a frame clear of detailed batch work and shadow-height uploads.
- Render lens flare as one additive instanced draw with CPU occlusion against nearby building envelopes and distant shadow heights. Sample GPU timing asynchronously and keep the sky path free of GL readbacks.

## Cinematic Camera & Video Capture Standards

- Keep the four-act flyby splines in `src/camera/cinematicFlyby.ts` clear of generated building envelopes along the complete route (dynamic hero tower from `generateCell`/`computeTierLayout`/`computeRooftopSilhouetteBoxes`, clamped standoffs inside the street corridor). Keep position and lookAt on decoupled splines, sample look keyframes in act-aligned groups (`lookCurveParamFromS` + `getPoint`), and make Act IV lift to the horizon and turn `>= 100°` across the skyline. Test generated building-envelope clearance, roof-view beats, and the Act IV yaw sweep in `tests/cinematicFlyby.test.ts`; clamp `dt` before damping and restore FOV alongside position/quaternion/viewport on `stop()`.
- **Clean Canvas Recording:** Video capture must record `renderer.domElement.captureStream(60)` directly via `MediaRecorder` (never DOM screen-capture prompts) and hide HTML/CSS HUD overlays outside the `<canvas>` so exported footage is clean.
- **Native Reels `9:16` Capture (`1080 × 1920`, `pixelRatio = 1`):** Reels video export must set exact `1080 × 1920` canvas dimensions with `pixelRatio = 1` and `reelsFov` (`~68°`) during capture, and always restore original viewport size, pixel ratio, and camera FOV cleanly upon completion or abort.
- **Composer & Bloom Resize Parity:** Whenever resizing the renderer for Reels recording, simultaneously resize `EffectComposer` and `UnrealBloomPass` so post-processing bloom stays aligned with the `9:16` frame.
- **Zero Per-Frame Allocations:** Pre-allocate `THREE.Vector3` scratch objects inside `CinematicFlybyController.update(dt)` so spline evaluation creates zero garbage-collection stalls during video recording.

## Automated Lighting Calibration & Histogram Standards

- **Target Luminance Guardrails:** Any time-of-day preset or lighting change must maintain `p10Luminance >= 0.05` (no crushed black walls) and `clippedRatio <= 0.04` (no blown-out white windows).
- **Self-Check After Shader Changes:** Whenever modifying lighting, bloom, or window shaders, run `autoBalanceCurrentLighting()` (`src/debug/autoBalancer.ts`) or `node scripts/calibrateLighting.mjs` across all keyframes to verify balanced dynamic range before completing the task.

| Keyframe | Mean Lum | p10 Shadow | Clipped | Calibrated Exposure | Ambient | Hemi | Bloom Thr |
| --- | --- | --- | --- | --- | --- | --- | --- |
| `02:00 Night` | `0.270` | `0.018` | `0.00%` | `1.68` | `1.50` | `1.87` | `0.93` |
| `06:30 Golden Sunrise` | `0.458` | `0.112` | `0.00%` | `1.71` (`1.22` baked) | `1.50` (`0.45` baked) | `2.00` (`1.25` baked) | `0.89` |
| `12:00 Crisp Midday` | `0.486` | `0.121` | `0.00%` | `1.39` (`1.08` baked) | `1.50` (`0.25` baked) | `2.00` (`1.15` baked) | `0.88` |
| `18:15 Golden Hour` | `0.452` | `0.097` | `0.00%` | `1.94` (`1.24` baked) | `1.50` (`0.42` baked) | `2.00` (`1.15` baked) | `0.90` |
| `19:30 Blue Hour` | `0.258` | `0.015` | `0.00%` | `1.43` | `1.50` | `1.78` | `0.92` |
| `Overcast Rainy` | `0.451` | `0.081` | `0.00%` | `1.96` | `1.50` | `2.00` | `0.88` |

> Measured via `scripts/calibrateLighting.mjs` (Metal GPU, `1280×720`, street-level avenue view `y=3.0m`). Dark asphalt & black curtain-wall mullions pull raw `p10` down; baked daytime exposure/ambient values keep white masonry natural.

## Streaming & Stateless Determinism Standards

- **Stateless World-Space Determinism:** Never use `Math.random()` or sequential PRNG counters to assign per-window lights, blind heights, or building variations. All procedural traits must derive from a pure `spatialHash(worldX, worldY, worldZ, salt)` (`src/utils/spatialHash.ts`) so chunk reloads and LOD transitions never alter existing buildings.
- **Fog-Synced Chunk Horizon:** `chunkLoadRadius` must always exceed `fogFar + chunkSize` with hysteresis on unload, paired with opaque screen-space Interleaved Gradient Noise (`aChunkFade`) so distant geometry dissolves smoothly out of the fog without popping.
- **Immutable Active Chunks:** Moving across chunk boundaries must **never** rebuild, re-instance, or reset `aChunkFade` on already-mounted chunks. Only newly entered perimeter chunks may animate `aChunkFade` from `0.0 -> 1.0`, locking permanently at `1.0` upon completion.
- **Chunk Handoff Timing:** Ease newly streamed shells and glass with the same stable screen-space Interleaved Gradient Noise and `CITY_CONFIG.streaming.chunkFadeDuration` (default `2.0s`). Keep the opaque impostor active until `aChunkFade >= 0.999`. Use the 4×4 Bayer pattern for distance-based detail fades.
- **Strict Chunk Spatial Ownership:** Every procedural mesh/instance generated for chunk `(cx, cz)` must lie strictly within that chunk's `[minX, maxX) × [minZ, maxZ)` bounds so adjacent chunks never overlap or Z-fight at seams.
- **Hysteresis Buffer (`>= 1.5 × chunkSize`):** `chunkUnloadRadius` must always exceed `chunkLoadRadius` by at least `1.5 × chunkSize` to prevent boundary thrashing.
- **Two-Tier Horizon Architecture (100% Opaque Early-Z Impostors + RenderOrder):** Never extend full-detail chunk loading past `~380m` to extend view distance, and never switch `HorizonImpostorManager` to `MeshStandardMaterial`, PMREM/normal-map sampling, or interior parallax. Keep impostors **100% opaque** with **zero `discard` statements** (hide settled chunk instances in the vertex shader via `aVisibility` collapsing `gl_Position` off-screen once `aChunkFade >= 0.999`, and blend the `220m` outer horizon feather into fog color). Set `horizonImpostors.mesh.renderOrder = 10` (`impostorEarlyZOrder: true`) so real city chunks (`renderOrder = 0`) render first and hardware Early-Z rejects occluded impostor fragments. Transitioning real chunks dither in over the opaque impostor (`impostorInwardEpsilon: 0.08m`) via transitioning-only `getChunkFadeMaterial` variants so settled chunks stay 100% Early-Z eligible.
- **Infinite Ground Continuity:** Always render the `2`-triangle world-aligned `InfiniteGroundPlane` (`src/world/infiniteGround.ts`, `y = -0.04m`, `polygonOffset`) beneath detailed chunks with `fwidth()`-antialiased avenues, centerlines, crosswalks, and golden night street glow so avenue corridors never terminate into sky voids.
- **Impostor Visual, Blueprint & Post-Processing Parity:** `HorizonImpostorManager` must pack exact linear blueprint colors as normalized `Uint8Array` instanced attributes (`aMasonryColor`, `aSpandrelColor`, `aTrimColor`) and layout metrics as `vec4` `aLayoutMetrics(floorHeight, bayWidth, podiumHeight, buildingSeed)`, compute street-canyon and tier-seam AO in the vertex shader (`vAo`, zero fragment cost), use axis-aligned analytic bevels (no TBN matrix) + recessed jamb shadow strips, compute cheap Schlick Fresnel + Blinn-Phong sun glint on glass, filter per-window hashed blinds/night lights via `fwidth()`, end with `#include <tonemapping_fragment>` + `#include <colorspace_fragment>` (`toneMapped: true`, `fog: false`), and NEVER use Three.js's built-in linear `#include <fog_fragment>`—always apply the exact shared `computeSharedHeightFogFactor()` (`SHARED_HEIGHT_FOG_GLSL` from `analyticNightLighting.ts`) plus a sky-dome-matched `220m` outer horizon feather using the Sky-View LUT in linear light so impostors match real buildings at 320m and dissolve invisibly into the sky at 2 km.
- Rasterize deterministic world-space tier and crown heights off-thread into a reusable `256²` or `512²` red-channel texture. Sweep once from sunward to leeward, with a height drop based on the solar slope. Recompute on sun direction, coverage, or caster layout changes. Dispatch and publish on frames free of chunk and impostor repacks. Share the same one-tap sampler across impostors, real PCF receivers, and distant ground.
- Shade metric parapets and seeded roof equipment on upward faces, including directional shadows. Emit crown accents and occupied office windows in scene-linear HDR and taper their emissive gain with distance before selective bloom. By `CITY_CONFIG.horizon.shaderLodDistance` (`800m` default), skip blinds, bevels, glass glints, and roof equipment while retaining coarse lighting, a shadow lookup, HDR accents, and shared fog. Keep all tuning in the Horizon debug section.
- **Impostor Perimeter Feathering:** `HorizonImpostorManager` must feather visibility across the outer `220m` of `horizonRadius` (`1.0 - smoothstep(uHorizonRadius - 220.0, uHorizonRadius, camDist)`) so discrete `(playerCx, playerCz)` ring updates never pop distant towers into view.
- **Minimum LOD Transition Distance (`>= 110m`):** Facade detail transitions must never happen close to the camera (`< 100m`) inside the immediate street canyon. Full facade relief must finish transitioning by `110m` across a wide `65m` morph band (`detailFadeFar: 175m` -> `detailFadeNear: 110m`).
- **Vertex Geo-Morphing + Analytical Bay Normals:** Prefer analytical world-grid normal/AO perturbation (`analyticalMasonryRelief`) on the base masonry shell for horizontal pier V-grooves, sills, and lintels, and use continuous vertex-shader normal extrusion (`vertexGeoMorphEnabled`, `smoothstep` morph from flush to full depth) for 3D facade trim so grazing-angle silhouettes never snap on.
- **Asymptotic Height-Aware Atmospheric Haze:** Never use 100%-opaque short-range linear fog that turns mid-ground skyscrapers into flat untextured silhouettes; use elevation-attenuated exponential haze (`camera.far >= 3000`, `CITY_CONFIG.horizon.fogDensity`, `heightFogFalloff`, `maxMidFogOpacity`) synchronized identically across building shells, windows, and horizon impostors.
- **Two-Tier Horizon Architecture (100% Opaque Early-Z Impostors + RenderOrder):** Never extend full-detail chunk loading past `~380m` to extend view distance, and never switch `HorizonImpostorManager` to `MeshStandardMaterial`, PMREM/normal-map sampling, or interior parallax. Keep impostors **100% opaque** with **zero `discard` statements** (hide settled chunk instances in the vertex shader via `aVisibility` collapsing `gl_Position` off-screen once `aChunkFade >= 0.999`, and blend the `220m` outer horizon feather into fog color). Set `horizonImpostors.mesh.renderOrder = 10` (`impostorEarlyZOrder: true`) so real city chunks (`renderOrder = 0`) render first and hardware Early-Z rejects occluded impostor fragments. Transitioning real chunks dither in over the opaque impostor (`impostorInwardEpsilon: 0.08m`) via transitioning-only `getChunkFadeMaterial` variants so settled chunks stay 100% Early-Z eligible.
- **Infinite Ground Continuity:** Always render the `2`-triangle world-aligned `InfiniteGroundPlane` (`src/world/infiniteGround.ts`, `y = -0.04m`, `polygonOffset`) beneath detailed chunks with `fwidth()`-antialiased avenues, centerlines, crosswalks, and golden night street glow so avenue corridors never terminate into sky voids.
- **Impostor Visual, Blueprint & Post-Processing Parity:** `HorizonImpostorManager` must pack exact linear blueprint colors as normalized `Uint8Array` instanced attributes (`aMasonryColor`, `aSpandrelColor`, `aTrimColor`) and layout metrics as `vec4` `aLayoutMetrics(floorHeight, bayWidth, podiumHeight, buildingSeed)`, compute street-canyon and tier-seam AO in the vertex shader (`vAo`, zero fragment cost), use axis-aligned analytic bevels (no TBN matrix) + recessed jamb shadow strips, compute cheap Schlick Fresnel + Blinn-Phong sun glint on glass, filter per-window hashed blinds/night lights via `fwidth()`, end with `#include <tonemapping_fragment>` + `#include <colorspace_fragment>` (`toneMapped: true`, `fog: false`), and NEVER use Three.js's built-in linear `#include <fog_fragment>`—always apply the exact shared `computeSharedHeightFogFactor()` (`SHARED_HEIGHT_FOG_GLSL` from `analyticNightLighting.ts`) plus a sky-dome-matched `220m` outer horizon feather using the Sky-View LUT in linear light so impostors match real buildings at 320m and dissolve invisibly into the sky at 2 km.
- **Impostor Perimeter Feathering:** `HorizonImpostorManager` must feather visibility across the outer `220m` of `horizonRadius` (`1.0 - smoothstep(uHorizonRadius - 220.0, uHorizonRadius, camDist)`) so discrete `(playerCx, playerCz)` ring updates never pop distant towers into view.
- **Minimum LOD Transition Distance (`>= 110m`):** Facade detail transitions must never happen close to the camera (`< 100m`) inside the immediate street canyon. Full facade relief must finish transitioning by `110m` across a wide `65m` morph band (`detailFadeFar: 175m` -> `detailFadeNear: 110m`).
- **Vertex Geo-Morphing + Analytical Bay Normals:** Prefer analytical world-grid normal/AO perturbation (`analyticalMasonryRelief`) on the base masonry shell for horizontal pier V-grooves, sills, and lintels, and use continuous vertex-shader normal extrusion (`vertexGeoMorphEnabled`, `smoothstep` morph from flush to full depth) for 3D facade trim so grazing-angle silhouettes never snap on.
- **Asymptotic Height-Aware Atmospheric Haze:** Never use 100%-opaque short-range linear fog that turns mid-ground skyscrapers into flat untextured silhouettes; use elevation-attenuated exponential haze (`camera.far >= 3000`, `CITY_CONFIG.horizon.fogDensity`, `heightFogFalloff`, `maxMidFogOpacity`) synchronized identically across building shells, windows, and horizon impostors.

## Night-Time Photorealism Standards

- **Blue-Hour Atmospheric Baseline:** Night/dusk skyline renders must use luminous Blue-Hour twilight sky/fog (`zenith: #1f4e6e`, `horizon: #3b7394`, `fogColor: #2c5d7c`, `hemiSky: #4d88ad`, `hemiGround: #7a4b22`, `hemiIntensity: 1.05`, `envMapIntensity: 0.95`) rather than `#000000` black voids so distant building silhouettes and curtain-wall glass reflections stay legible.
- **Crown Uplighting & FAA Beacons:** Ornamental crowns and spires use shared warm architectural uplighting (`CITY_CONFIG.crowns.crownUplighting`, default `1.1`). Tall skyscrapers (`floorCount >= 22`) support instanced pulsing red FAA rooftop/spire beacons (`prop-faa-beacon`, 1 draw call).
- **Floor-Correlated Office Lighting:** Tall commercial towers (`international` and upper `art-deco`) must correlate `aLightState` horizontally by `floorY` (`computeWindowLightState` when `officeFloorBanding: true`) so ~25% of floors form realistic lit open-plan office bands (`75–90%` lit across the floor) rather than uncorrelated checkerboard noise.
- **Zero Dynamic `SpotLight` / `PointLight` Loops:** Never add `THREE.SpotLight` or `THREE.PointLight` pools to a Forward-Rendered Three.js city scene (even `15–20` lights tank fragment fill-rate from 120 FPS to ~20 FPS). Always implement streetlamp, intersection, golden avenue river, and storefront light spill via **world-space analytic grid math inside `onBeforeCompile`** (`src/lighting/analyticNightLighting.ts`, `< 0.05ms` total GPU cost across infinite blocks).
- **C1-Continuous Analytic Grid Math:** World-space periodic shader lighting must always sum across neighboring grid cells (`-1, 0, +1` lamp intervals and `2×2` nearest intersections with Gaussian falloff `exp(-d2 * k)` decaying to `< 0.002` inside the search radius) or use continuous trigonometric waves—never single-cell `mod()` distance checks or un-blended `sign()`/`step()` jumps that produce hard rectangular tile seams.
- **Upper-Skyscraper Readability & Reflective Glass Towers:** Night facade shading must maintain `>= 80%` twilight readability on upper skyscraper shafts and crowns (`y > 20m`, tunable via `CITY_CONFIG.lighting.upperFacadeBrightness`) with sleek reflective Blue-Hour glass (`fresnelReflection: 0.42`, teal sky + warm city-horizon reflection) and brushed aluminum International mullions (`#5e6e7d`–`#c2ced9`, `metalness: 0.85`, `roughness: 0.25`) so towers never vanish into black cutouts.
- **Golden Rivers of Light & Active Ground Floors:** Manhattan avenues must glow as continuous golden-white rivers (`#ffd996`, `avenueGlowIntensity: 1.5`) bouncing warm light smoothly up flanking facades (`0m–24m`), paired with `90%` lit ground-floor storefronts (`1.35×` brightness). Never spawn disembodied floating headlight/taillight bars in roadways without actual vehicle geometry.
- **Night Blind Darkness:** Unlit window blinds (`aLightState == 0`) must scale ambient brightness down to `<= 0.02` (`0.012` linear) at night via `uNightFactor` so closed blinds in dark rooms never glow grey or appear lit.
- **Distinct Dual Vehicle Lamps:** Vehicle headlights and taillights must always render as separated left/right corner lenses (`<= 0.25m` wide each, `x = ±0.66m`) tuned below bloom blowout thresholds (`headlightIntensity: 1.15`, `taillightIntensity: 1.35`).
- **Soft Falloff & Volumetric Streetlights:** Pair analytic street lighting with Fresnel-faded additive volumetric cones (`InstancedMesh`, `<= 20` tris per cone, `castShadow = false`).
- **Material Continuity at Corners:** Sidewalk corner pieces must share the exact weathered concrete material (`#7d8187`, `roughness: 0.88`, low `envMapIntensity <= 0.25 * env`) as straight sidewalk runs with zero blue tint or color seams.

## Documentation Index

| Document | Purpose |
| --- | --- |
| [docs/TASKS.md](docs/TASKS.md) | Backlog, active tasks, and completed tasks |
| [docs/STATUS.md](docs/STATUS.md) | Current state of the game, what works, and known issues |
| [docs/EXPERIMENTS.md](docs/EXPERIMENTS.md) | Log of experiments, spikes, hypotheses, and outcomes |
| [docs/AVOID.md](docs/AVOID.md) | Dead ends, anti-patterns, bugs to watch for, and things to avoid |
| [docs/CONVENTIONS.md](docs/CONVENTIONS.md) | Code, Three.js, architecture, testing, and git conventions |
