# Tasks

Track planned, active, and completed work here. Keep items short, specific, and linked to relevant files or experiments when helpful.

## In Progress

- _None currently._

## Backlog

- [ ] Add street markings, sidewalks, and crosswalks between blocks.
- [ ] Add collision detection when moving to ground-level gameplay.
- [ ] Add player/vehicle movement and follow camera.
- [ ] Add optional Playwright smoke test for WebGL rendering and FPS check.

## Blocked

- _None currently._

## Done

- [x] Initialize `.gitignore`, `AGENTS.md`, and agent documentation under `docs/`.
- [x] Set up Vite + TypeScript + Three.js + Vitest toolchain.
- [x] Implement deterministic procedural city grid generator (`src/world/rng.ts`, `src/world/cityLayout.ts`, `src/world/config.ts`).
- [x] Implement bounded cell streaming with shared geometries/materials (`src/world/cityBuilder.ts`, `src/world/cityStreamer.ts`).
- [x] Implement lit blue-sky scene with matching distance fog (`src/scene/environment.ts`).
- [x] Implement collision-free free-fly camera with auto mouse focus and `Esc` release (`src/controls/flyCamera.ts`).
- [x] Add FPS readout in top-left corner (`index.html`, `src/main.ts`).
- [x] Record Procedural Manhattan Modular Facade constraints in `docs/CONVENTIONS.md`.
- [x] Build procedural Manhattan modular facade system for Art Deco, Beaux-Arts, and International styles (`src/world/manhattan/`).
- [x] Add unit tests for city layout, metric tier setbacks, all modular facade factories, and `ManhattanBuildingGenerator` (`tests/`).
- [x] Apply Art Deco / Beaux-Arts / International critique improvements (vertical piers + recessed dark spandrels, stepped Art Deco crown lantern/spire with no water tower, deeper Beaux-Arts overhanging cornice, asymmetric setbacks, floor-to-ceiling glass curtain wall, spaced non-overlapping roof props).
- [x] Implement GLSL parallax interior mapping, procedural per-style room atlases, and city-wide `StyleWindowBatch` (one `InstancedMesh` draw call per style with `aBlindHeight`, `aLightState`, and Fresnel sky reflection).
- [x] Refine Art Deco roof crowns and skyline hierarchy (flat parapet + bulkhead ~75%, stepped ziggurat cap ~15%, height-gated `>= 28` floors rare `<= 15%` varied-height needle spire, documented in `AGENTS.md`).
- [x] Upgrade lighting, soft shadows (`PCFSoftShadowMap`), snapped directional sun frustum, hemisphere sky/ground bounce, and procedural `PMREMGenerator` environment reflections (`src/scene/environment.ts`, documented in `AGENTS.md`).
- [x] Optimize shadow map rendering for 120 FPS (on-demand `autoUpdate = false`, `PCFShadowMap`, tight `±95m` frustum snapped to `16m`, DPR cap `1.5`, selective primary-massing casters only).
- [x] Add procedural once-per-style masonry/brushed-metal surface maps (`albedo`, `bump`, `roughness`), metric `2.0m` UV scaling, and baked vertex AO (ground grime, overhang contact shadows, window recesses).
- [x] Add street-level grounding (`src/world/streetscape.ts`): asphalt grain, `y=0.01m` road markings with `polygonOffset` (crosswalks, stop bars, centerlines, lane dividers), raised chamfered `y=0.15m` sidewalks, instanced streetlamps/hydrants/signals/trees (`castShadow = false`, no `PointLight`s), buildings seated at `y=0.15m`, and warm illuminated ground-floor storefronts (~75% lit).
- [x] Streetscape realism & polish pass: lane lines terminate cleanly at stop bars, exclusive traffic signal states, curb-oriented streetlamps (`0.45m`) with additive light-pool decals, parallax retail storefront interiors with varied fabric awnings (~55%), multi-cluster vertex-shaded trees, subtle charcoal asphalt with tire wear tracks, street name signs, manholes/grates, trash bins, and instanced parked sedans/yellow cabs.
- [x] Fix entrance bay doorway reveal coplanarity and flanking wall sconce placement; add reusable `detectOverlappingGeometry()` and `SlotOccupancyTracker` (`src/debug/overlapDetector.ts`, `window.checkBuildingOverlaps()` in dev mode).
- [x] Add closed 90-degree corner miter/cap blocks for belt courses, setback parapets, and overhanging cornices (`createBeltCornerCap`, `createSetbackCornerCap`, `createCrownCornerCap`), and upgrade `detectOverlappingGeometry()` with shrunk AABB 3D volume intersection testing.
- [x] Build zero-dependency slide-out RHS Debug Menu (`src/debug/debugMenu.ts`, hotkey `H`) backed by centralized `CITY_CONFIG` (`src/config/cityConfig.ts`), with live uniform updates, debounced city rebuild, overlap check button, and one-click Dump JSON / Download / Reset footer.
- [x] Wire 100% of `CITY_CONFIG` parameters into generators/materials/streetscape (`crowns`, `interiors`, `materials` textures & vertex AO grime, `streetscape` sidewalk height & lamp spacing, `diagnostics.unifiedCorners`) and upgrade Debug Menu with responsive width, search filter, `LIVE`/`REBUILD` badges, default-on debounced auto-rebuild, and rebuild timing status.
- [x] Add automated feature FPS profiler, live 250ms telemetry header (FPS, calls, tris, geo/tex, shadow mode & caster count), and `auditScenePerformance()` mesh/shadow inspector (`src/debug/perfProfiler.ts`), plus budgets in `AGENTS.md`.
- [x] Fix FPS audit warm-up/flush timing (2 flush + 15 warm-up + 60 steady-state frames, >50ms spikes tracked in `stallMs`) and collapse city draw calls from ~1,700+ to `< 150` via `buildGlobalInstancedBatches()` (`src/world/cityBatcher.ts`).
- [x] Upgrade instanced sedans/yellow cabs (windshields, bumpers, grounded tires, headlights, taillights, taxi sign), cobra-head streetlamps with recessed underside lens & crosswalk clearance, >= 4.0m tree/canopy clearance, solid 3D pitched wedge awnings, and horizon-matched gradient sky dome shader (`CITY_CONFIG.skyDome`).
- [x] Streetscape micro-realism pass: readable NYC green/white street name blade `CanvasTexture`s (`5 AVE`, `W 42 ST`), oncoming-facing traffic signals (`emissiveIntensity: 3.0`), radial cast-iron tree grates, weathered `#7d8187` concrete sidewalks with `#5a5e63` curbs, brighter storefront parallax glow (`litRatioStorefront: 0.85`), and half-resolution selective `UnrealBloomPass` (`CITY_CONFIG.bloom`).
- [x] Ultra-realism rendering upgrade: pre-computed tangent-space `normalMap` generator (`surfaceMaps.ts`), wet/worn `512×512` specular asphalt with `envMapIntensity`, per-pane glass oil-canning & urban canyon reflection gradients, beveled extruded car bodies with undercarriage contact shadows (`y=0.008m`), right-hand parked car heading fix, and `CITY_CONFIG.ultraRealism`.
- [x] Polish parked car alignment (`0.35m` curb, `>= 6.0m` spacing, right-hand flow), softer asphalt tire-track sheen & `markingWear` speckles, `>= 5.0m` tree-to-awning clearance, 4 one-click Mood Presets (`Crisp Morning`, `Golden Hour`, `Dusk / Night`, `Overcast Rainy`), and granular sliders (`sunColor`, `exposure`, `carsPerBlock`, `taxiRatio`, `headlightIntensity`, `tireTrackContrast`, `markingWear`).
- [x] Fix bright night lighting leaks: sync `HemisphereLight` colors/intensity, re-bake `PMREM` `scene.environment` & scale `envMapIntensity`, sync window shader `uSkyColor` to horizon/night sky, and update `aLightState` live without geometry rebuilds.
- [x] Add spline-based Cinematic Rooftop-to-Street Flyby Camera & native `MediaRecorder` video capture (`src/camera/cinematicFlyby.ts`, hotkey `C`, `CITY_CONFIG.flyby`, clean HUD-free recording pill & auto-download), plus standards in `AGENTS.md`.
- [x] Balance `Dusk / Night` lighting (cool twilight sky `#2d4d7c` + warm amber street bounce `#52351a` at `hemiIntensity: 0.5`, moonlight `0.45`, non-emissive `#b4bac2` road markings, dark midnight glass Fresnel `0.18`, `6.0m × 6.0m` warm amber light pools at `1.45` intensity & `3.5` cobra-head diffuser emissive).
- [x] Fix Debug Drawer flexbox scrolling (`min-height: 0`, `overflow-y: auto`, `overscroll-behavior: contain`, pinned header/footer), add twilight `AmbientLight` canyon fill (`0.28`, `#364f78`), add `uNightFactor` dark night glass (`<= 0.10` Fresnel, `#050a14`), and eliminate streetlamp light-pool curb clipping (split road/sidewalk pools + quadratic radial falloff).
- [x] Expose full live lighting/window controls in Debug Menu (`hemiSkyColor`, `hemiGroundColor`, `litWindowBrightness`, `unlitWindowBrightness`, `glassReflection`, updated ranges, warmer `#ffe8c8` International window tint), add `Load JSON` round-trip import (`loadCityConfigFromJson`), and document Live Slider Reactivity & JSON Round-Trip Parity in `AGENTS.md`.
- [x] Fix crushed accordion flexbox layout in Debug Menu (`flex-shrink: 0` on `.dd-section`/headers, `flex: 1 1 0%` scroll container), compact 2-line slider / 26px inline rows, fix `EffectComposer` telemetry overwrite via `StatsCapturePass`, and update `AGENTS.md`.
- [x] Lock in user-tuned `NIGHT_PRESET` as the official `Dusk / Night` preset (`src/config/cityConfig.ts`), trigger one-shot `renderer.shadowMap.needsUpdate = true` on preset/sun-angle changes, restore full lighting/bloom/fog/window values across daytime presets, and document baseline in `AGENTS.md`.
- [x] Add `9:16` vertical Instagram Reels video recording mode (`1080×1920`, `pixelRatio = 1`, `reelsFov: 68`, `60 FPS`, `16 Mbps`) with centered preview styling, `EffectComposer`/`UnrealBloomPass` resize parity, guaranteed viewport restoration, Debug Menu format selector, and rules in `AGENTS.md`.
- [x] Add continuous 24-hour `timeOfDay` solar & atmosphere curve (`src/lighting/timeOfDayRig.ts`, anchored to `NIGHT_PRESET`), closed-loop 64×64 luminance histogram auto-balancer (`src/debug/autoBalancer.ts`), Debug Menu controls, unit tests, and calibration standards in `AGENTS.md`.
- [x] Fix changing window lights/blinds via stateless world-coordinate hashing (`src/utils/spatialHash.ts`), add horizon-locked chunk loading with hysteresis, add opaque `4×4` Bayer dithered chunk fade-in (`uChunkFade`), expose `CITY_CONFIG.streaming` controls in Debug Menu, and document rules in `AGENTS.md`.
- [x] Add automated headless Chrome (Metal/SwiftShader) calibration script (`scripts/calibrateLighting.mjs`), dev hook `window.__calibration`, fix synchronous WebGL buffer sampling in `autoBalancer.ts`, run across all 6 keyframes, inspect screenshots, bake tuned values into `timeOfDayRig.ts`, and record metrics table in `AGENTS.md`.
- [x] Fix building pulsating/re-fading during movement by switching Bayer dither fade from global `uChunkFade` uniform to per-instance `aChunkFade` attribute (locked permanently at `1.0` for mounted chunks), snap shadow camera target to exact shadow-map texel multiples, and document rules in `AGENTS.md`.
- [x] Optimize triangle count & culling: distance-cull `prop-*` micro-props beyond `streetDetailRadius` (`180m`), cap tree/vehicle polygon counts (`SphereGeometry(r,6,4)`, `bevelSegments:1`), calibrate `fogNear: 75` / `fogFar: 320` / `chunkLoadRadius: 380`, add chunk-level `THREE.Frustum` + `Box3` culling (`Visible Chunks: X / Y`), enforce `renderer.sortObjects = true`, add prop triangle check (`> 600`) to `auditScenePerformance()`, and update `AGENTS.md`.
- [x] Pinpoint and cut 7.15M triangle bottleneck down to ~900k (87% reduction) by adding Top 8 Triangle Consumers breakdown to `auditScenePerformance()`, lowering `wheel` segments (`8`) & tree canopy clusters (`IcosahedronGeometry(r,0)`), adding outer-chunk architectural relief LOD (`outerDetailRadius: 72m`, `streetDetailRadius: 120m`, `fogFar: 280m`, `chunkLoadRadius: 320m`), and updating `AGENTS.md`.
- [x] Night scene ultra-realism pass: per-window `aWindowSeed` Kelvin color temperature & brightness variation, cubic/exponential sodium-vapor light pools + instanced Fresnel-faded volumetric streetlamp cones (`20` tris), traffic signal green/red asphalt spill decals, brighter `1.25×` golden storefront glow, restrained sidewalk `envMapIntensity` to prevent blue night corners, Debug Menu toggles, and `AGENTS.md` rules.
- [x] Overhaul night realism: replace fake polka-dot floor decals (`lightPoolsEnabled: false`) with 12-light shadowless `StreetLightPool` (`src/lighting/streetLightPool.ts`), lower night `ambientIntensity` to neutral `#1e2430` (`0.22`) & `litRatioUpper` to `0.28` with dark `#070a10` unlit glass and clamped 4-band Kelvin colors, fix solid brick cars by protruding dark reflective glass cabin outside body shell, and update `AGENTS.md`.
- [x] Polish night lighting continuity: expand `StreetLightPool` to 20 wide overlapping shadowless `SpotLight`s (`distance: 44`, `angle: Math.PI/2.05`, `penumbra: 0.92`, `decay: 1.35`) with intersection corner prioritization, add distance-gated (`45m–65m`) distant avenue glow decals, lift `Dusk / Night` twilight fill (`ambient: 0.36 #252c38`, `hemi: 0.46 #2a3d5c/#3d2816`, `sun: 0.25`), darken unlit night blinds (`0.035` via `uNightFactor`), split car headlights into crisp dual corner lenses (`0.22m×0.12m`, `headlightIntensity: 1.15`), merge hydrant/tree draw calls (`149` calls total), and update `AGENTS.md`.
