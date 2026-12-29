# Status

Current snapshot of `gta_clone`. Update this whenever a milestone lands, behavior changes, or a new known issue is found.

- **Last updated:** 2026-12-29
- **Stage:** Infinite grid cityscape with procedural Manhattan modular facades
- **Build / Tests:** Passing (`npm test`: 60 passed, `npm run typecheck`: clean, `npm run build`: clean)

## What Exists

- **City streaming (`src/world/`):**
  - `streetscape.ts` — Subtle charcoal asphalt with tire-wear tracks (`y=0.0m`), road markings overlay (`y=0.01m`, `polygonOffset`, lane lines stopping at stop bars), raised chamfered concrete sidewalks (`y=0.15m`), curb-oriented streetlamps (`0.45m`) lit by zero-cost analytic Manhattan street-grid & storefront spill shaders (`src/lighting/analyticNightLighting.ts`, `0` dynamic `SpotLight`/`PointLight`s), exclusive traffic signal heads + `#1c5e3a` street name signs, vertex-colored hydrants & alpha-card street trees, manholes/grates, trash bins, and instanced parked sedans/yellow cabs with distinct dual corner headlamps (`castShadow = false`).
  - `trees.ts` — Shared procedural `1024²` street-tree atlas (two 512² leaf-cluster card tiles, 512² bark tile, 512² full-tree impostor silhouette) and one merged instanced geometry combining a tapered 7-sided trunk + 3 limbs + radial alpha-tested leaf cards + top cap with 3 crossed distant impostor planes (`aTreeImpostor`/`aTreeFoliage`). Material uses `alphaTest: 0.42`, `DoubleSide`, `alphaToCoverage`, no transparency, and live `injectAnalyticNightLighting(..., { treeFoliage: true })` per-instance distance cross-dissolve (`impostorDistance: 82m ± 7m` default, Bayer 4×4) plus leaf tint/brightness uniforms. Park/plaza blocks reuse the exact same geometry/material (`park-tree-canopy`) so they batch with street trees.
  - `config.ts` — Metric grid (`buildingSize: 24m` = 6 × 4.0m bays, `streetWidth: 14m`, `viewRadius: 4` -> `9 × 9 = 81` active buildings).
  - `cityLayout.ts` — Deterministic style/floor/setback/seed assignment per cell, with all three hero styles (`art-deco`, `beaux-arts`, `international`) placed near origin.
  - `cityBuilder.ts` & `cityStreamer.ts` — Reuses shared streetscape geometry/material and `ManhattanBuildingGenerator`; collapses all 81 active cells into global `InstancedMesh` batches via `cityBatcher.ts` (`<= 150` draw calls total), using transitioning-only `getChunkFadeMaterial` variants for a two-second, smoothstep-eased IGN dissolve of shells and glass. Opaque impostors remain active until `aChunkFade >= 0.999`. Settled shell batches retain hardware Early-Z. Fade updates write contiguous ranges for transitioning chunks and coalesce deferred uploads. `ensureDistanceFadeMaterial` and `outerDetailPadding` (`60m`) handle detail LOD.
  - `horizonImpostors.ts` & `infiniteGround.ts` — 1-draw-call 100% opaque Early-Z far-horizon skyscraper impostor ring (`renderOrder = 10`, zero `discard`, vertex-shader `aVisibility` hiding, normalized `Uint8Array` linear blueprint colors, `vec4` `aLayoutMetrics`, vertex-shader `vAo`, axis-aligned analytic bevels, Schlick Fresnel + Blinn-Phong glass glint, `fwidth()`-filtered hashed blinds/night lights, `<tonemapping_fragment>` + `<colorspace_fragment>` + exact shared `computeSharedHeightFogFactor()` + sky-dome-matched `220m` outer horizon feather) paired with a 2-triangle infinite procedural avenue ground plane.
  - A worker rasterizes the same deterministic tiers and crowns into a single-channel shadow-height texture and sweeps along the sun direction. The default `256²` map covers about `4.5km` square and recenters every `~250m`. Real PCF receivers, impostors, and infinite ground share one lookup; the `60–90m` PCF feather blends into that lookup. Publication and the coarse impostor matrix repack are scheduled separately from detailed batch rebuilds.
  - The real and impostor shaders share facade-room keys, occupancy, pane dimensions, palettes, emissive limits, and ornamental crown lighting. The impostor adds calibrated open-glass attenuation and an analytic PMREM ambient lift. **Seam Calibration Mode** in Diagnostics freezes chunks and bypasses fog, bloom, and ACES for a direct lighting comparison.
  - Decoupled aerial perspective fog (`fogStart` clear zone + thinner street-hugging haze + dedicated `outerHorizonFadeStart → outerHorizonFadeEnd` ramp) runs identically across real buildings, parallax windows, impostors, and `infiniteGround.ts`.
  - `src/world/skylineZoning.ts` provides a deterministic ~560m macro density field, hero-tower uplift, and park/plaza block cutouts shared by `cityLayout.ts`, `cityBuilder.ts`, `horizonImpostors.ts`, `horizonShadowSweep.ts`, and `infiniteGround.ts`.
  - Rooftops combine gravel/tar-seam weathering, parapet grime rings, and denser instanced/procedural HVAC/penthouse/skylight clutter synced between real roofs and impostors. Close-up real facades add world-space masonry weathering and `±1–2°` per-pane glass normal warp.
  - Metric parapets and seeded rooftop equipment cast procedural roof shadows. Office floor bands, warm podium bounce, and HDR crown/window accents share the existing fog and selective bloom pipeline. The final `100m` before the `800m` shader LOD threshold blends into a cheaper facade and roof shader. The Horizon debug section exposes map resolution, softness, strength, handoff, roof effects, lighting, and the LOD threshold. The FPS audit displays the last height sweep time.
- **Procedural Manhattan Modular Facade Generator (`src/world/manhattan/`):**
  - `types.ts` — Metric constants (`4.0m` bay, `5.0m` base, `3.5m` shaft), style palettes, `createSeededRandom`.
  - `geometryUtils.ts` — Geometry part builders and `mergeBufferGeometries`.
  - `materials.ts` — Shared `MeshStandardMaterial`/`MeshPhysicalMaterial` sets per style wired with `surfaceMaps.ts` (tileable mipmapped albedo/bump/roughness maps), `vertexColors: true`, brushed brass Art Deco accents, and brushed anodized aluminum International mullions.
  - `surfaceMaps.ts` — Procedural once-per-style tileable `CanvasTexture` (with `DataTexture` fallback for Node) albedo, bump, and roughness maps.
  - `geometryUtils.ts` — `applyMetricBoxUVs` (`1 repeat = 2.0m`), `applyBuildingVertexAO` (ground grime `0–3.5m`, overhang shadows, window recess shading), `ensureVertexColors`, and color-preserving `mergeBufferGeometries`.
  - `facadeFactories.ts` — All 11 required factory functions (`createWindowBay`, `createSolidPier`, `createCornerModule`, `createEntranceBay`, `createStorefrontBay`, `createRusticatedWall`, `createBeltCourse`, `createSetbackCap`, `createCrownModule`, `createFacadeProps`, `createRoofProps`).
  - `ManhattanBuildingGenerator.ts` — Tripartite Base → Shaft → Setbacks → Crown layout with `THREE.InstancedMesh` rendering for repeating modules, facade props, and roof props.
  - `interiorWindows.ts` — Procedural perspective room atlas (`createStyleInteriorTexture`), fog-synced GLSL tangent-space parallax interior raycast shader (`createInteriorWindowMaterial` with `fog: true`, `UniformsLib.fog`, and fog shader chunks), and chunk-local `StyleWindowBatch` reusing `SharedWindowStyleAssets` (`frustumCulled = true`, `computeBoundingSphere()`, `castShadow = false`, `receiveShadow = true`).
- **Lighting & Shadows (`src/scene/environment.ts`, `src/main.ts`):**
  - On-demand `PCFShadowMap` (`autoUpdate = false`, updates only on load/chunk change/snapped light move) + `ACESFilmicToneMapping` (`exposure: 1.05`) + DPR cap `1.5`.
  - Low-angle warm `DirectionalLight` (`0xfff2dc`, intensity `2.5`, 2048×2048 shadow map, tight `±95m` frustum snapped to `16m`, `bias: -0.0005`, `normalBias: 0.02`) + cool/warm `HemisphereLight` (`0x87b8de` / `0x2b2927`, intensity `0.8`).
  - Real buildings and detailed ground blend directional shadows into the horizon shadow-height map over `60–90m` in world XZ from the snapped light target, with projected frustum feathering for tall facades. Lighting controls tune the fade range and Streaming controls tune the chunk dissolve duration.
  - The far-depth sky draws after the opaque skyline. A reusable `192 × 108` half-float Sky-View LUT holds Rayleigh, Mie, and ozone scattering and supplies the directional horizon fog for real geometry, impostors, and infinite ground.
  - The sky adds an HDR sun, phased moon, stars, amber city glow, and a single additive instanced flare. Flare occlusion uses nearby building envelopes and the CPU-resident horizon shadow heights.
  - Curved cirrus and a double-buffered `512 × 512` low-cloud raymarch support No Clouds, Light High, Thick Fluffy, and Dark Stormy. The sky updates one strip per frame, publishes complete cloud snapshots, and skips volumetrics at zero coverage. The city shares the weather map for drifting shadows.
  - PMREM captures the same sky and clouds on a quiet frame after weather or time-of-day selection. The Atmospheric Sky & Weather drawer exposes blending, celestial, cloud, slice, and shadow controls along with CPU and asynchronous GPU timings.
  - `castShadow = true` restricted to primary building massing (`baseCore`, `core`, `roof`, `corner`, `crown`, `roof-bulkhead`, ziggurat/lantern/spire).
- **HUD & Controls:**
  - Debug drawer telemetry reserves a fixed row for every reading, with placeholders for pending samples and its own scroll area on short viewports.
  - Top-left live FPS readout (`index.html`, `src/main.ts`).
  - Press `C` to play/pause the four-act single-take drone flyby (`32s` default, `CITY_CONFIG.flyby`): Act I `Street / Storefronts`, Act II `Window Climb`, Act III `Rooftop Crest`, Act IV `Skyline +100m`. The route dynamically picks a tall non-park hero tower (`heroSeedOffset`, default `1` -> the second-ranked tower near origin, distinct from the old origin pick) via `generateCell`/`computeTierLayout` and `computeRooftopSilhouetteBoxes`, uses decoupled centripetal `CatmullRomCurve3` position/lookAt splines with weighted pacing (`paceProgress`), act-aligned look keyframe groups (`lookCurveParamFromS`), critically damped smoothing (clamped `dt`), FOV breathing, curvature-capped roll that eases to `0°` in Act IV, subtle low-altitude gimbal drift, looping, and pre-warms chunks at the camera position. Acts I–III preserve the storefront/window/roof beats; Act IV lifts from the roof crest out to the horizon and pans a cinematic `~178°` skyline turn (yaw `-148° → +30°`). Debug drawer Flyby section exposes Play/Pause, Restart, Record, a scrubber, act jump buttons, live act/percent readout, and all route tunables (`durationSeconds`, `skylineHeightAboveRoofs`, `streetAltitude`, `storefrontStandoff`, `windowClimbStandoff`, `fovBreathing`, `fovBreathAmount`, `maxBankDeg`, `cameraDamping`, `gimbalDrift`, `loop`, `heroSeedOffset`). `stop()` restores position, quaternion, FOV, and viewport.
  - Free-fly camera (`src/controls/flyCamera.ts`) with automatic mouse focus (turns without clicking), `Esc` to release focus, click to refocus.
  - Debug drawer **Street Trees & Impostors** section exposes `canopyScale`, `leafCardCount`, `leafCardSize` (REBUILD), live `alphaTest`, `alphaToCoverage`, `leafTint`, `leafBrightness`, `impostorEnabled`, `impostorDistance`, and `impostorTransition` controls backed by `CITY_CONFIG.trees`.
- **Tests:** `tests/cityLayout.test.ts`, `tests/manhattan.test.ts`, `tests/interiorWindows.test.ts`, `tests/surfaceMaps.test.ts`, `tests/streetscape.test.ts`, `tests/overlapDetector.test.ts`, `tests/debugConfig.test.ts`, `tests/perfProfiler.test.ts`, and `tests/cinematicFlyby.test.ts`.

## What Works

- Three distinct Manhattan styles (**Art Deco**, **Beaux-Arts**, **International / Modernism**) generated procedurally with metric proportions and instanced draw calls.
- Bounded infinite streaming around the camera with GPU resource reuse and disposal.
- Live FPS readout in top-left corner and no-click mouse look with `Esc` release.
- Tests, typecheck, and build all pass.

## Known Issues

- The atmospheric sky exceeds its `0.45ms` target in some views. The final Chrome storm sample measured `0.82ms` in the sky pass and `3.89ms` for one cloud slice.

- Detailed chunk streaming still spikes during fast movement. The horizon flight measured up to `40.30ms` in the detailed streamer and exceeded the scene draw and triangle budgets during chunk transitions.

- Browsers may require a single user click inside the viewport before granting true pointer lock; hover mouse-look works immediately before clicking, and `Esc` releases focus.

## Next Milestone

Add street-level details (sidewalks, road markings) or tune lighting/performance based on in-browser FPS measurements.
