# Conventions

Shared conventions for code, architecture, Three.js usage, testing, and git in `gta_clone`. Update this file as the project settles on new standards.

## Tech Stack

- **Rendering:** Three.js
- **Language / Tooling:** TypeScript + Vite + Vitest

## Architecture

- Separate **simulation/state** (movement, physics, collision, input state, rules) from **rendering** (Three.js scene graph, meshes, materials, cameras, lights).
- Use a fixed timestep (or clamped delta time) for simulation updates.
- Keep modules small and focused by responsibility.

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

- Build street and park trees from the shared `src/world/trees.ts` alpha-card atlas + merged detail/impostor geometry via `getStreetTreeAssets()`. Keep foliage opaque (`alphaTest`, never `transparent: true`), `DoubleSide`, `alphaToCoverage`, and one instanced batch; park blocks must reuse the same geometry/material. Live tree knobs go through `CITY_CONFIG.trees` → `TREE_FOLIAGE_UNIFORMS`, while geometry/scale rebuild knobs call `rebuildTreeGeometry()` in `CityCellBuilder.rebuildCaches()`.

- Build the flyby route from shared `generateCell` / `computeTierLayout` / `computeRooftopSilhouetteBoxes` data with decoupled centripetal `CatmullRomCurve3` position and lookAt splines; clamp storefront/window-climb standoffs inside the street corridor, clamp `dt` in `update()` (`MAX_DT_CLAMP = 0.05`) before damping, and pre-warm chunks at the camera position. Map look spline keyframes in act-aligned groups via `lookCurveParamFromS(s)` (`getPoint`, not arc-length `getPointAt`) so wide Act IV skyline pans cannot skew earlier gaze beats; Act IV must lift from the roof to the horizon and turn `>= 100°` across the skyline. Check the interpolated route against generated building bounds and restore camera FOV (alongside position/quaternion/viewport) on `stop()`.

- Blend directional atmosphere and fog in scene-linear space before output tone mapping. Keep directional texture coordinates and the horizon texel-center mapping shared between producers and receivers.
- Query GPU sky and cloud timings asynchronously and report unavailable samples as such. Poll infrequent bake timers (`lutTimer`, `cloudTimer`) each frame via `SkyTimer.poll()` so results stay fresh without re-baking, and label `Sky (frame)` vs `Sky LUT (bake)` distinctly with 3-decimal ms precision.
- Keep uniform-only options (`streetScale`, `storefrontScale`, `isBuildingFacade`, `vertexMorph`) out of `customProgramCacheKey`. Call `environment.sky?.bakeInitialEnvironment()` and target `composer.renderTarget1` (`srgb-linear`) during startup `renderer.compile(scene, camera)` so total programs stay within `PROGRAM_COUNT_BUDGET` (`<= 50`, ~20 fixed post/sky/shadow + ~26 deduped PBR variants) with `ΔProg = 0` during flyby.
- Track flyby frame spikes `> 16.7 ms` (`SPIKE_FRAME_MS`) in `stallMs` and `SpikeEvent` tables with per-pass CPU timings (`chunkGenMs`, `batchRebuildMs`, `fadeUpdateMs`, `impostorUpdateMs`, `shadowBakeMs`, `shadowSweepMs`, `pmremMs`, `skyLutMs`, `renderMs`, `gcDeltaBytes`) and `programsDelta`. CPU submission and GPU execution times describe different costs.

## Real and Impostor Parity

Keep footprints, tier and podium heights, crowns, spires, bulkheads, rooftop footprints, and facade colors in a shared blueprint. A room key comprises the building seed, floor index, and face-indexed bay index. Both render paths use the shared window dimensions, room occupancy and palette, emissive limits, selective bloom, glass area, crown flags and uplighting, and podium bounce. Update shadow handoff, rooftop and cloud shadows, AO, environment ambient lift, sun and hemisphere light, directional elevation fog, and the linear-to-ACES pipeline together.

Changes to buildings, lighting, or shaders require a **Seam Calibration Mode** pass in **Crisp Morning**, **Golden Hour**, **Dusk / Night**, and **Overcast Rainy**. Check the raw comparison with the stream frozen, then restore fog and bloom and verify the handoff in the normal view.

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

## Interior Mapping & Visibility Synchronization Rules (non-negotiable)

- **Parallax Raycast Shader:** Never build physical 3D room boxes behind windows. Use a single flat `THREE.PlaneGeometry` quad per window bay with a custom GLSL `ShaderMaterial` raycasting a virtual room box (`[-1, 1]` in tangent space, depth `uRoomDepth`). Keep raycasting branch-light (skip room lookup/intersection when `fromTop < vBlindHeight`).
- **Mandatory Scene Fog Parity:** Every custom window `ShaderMaterial` must set `fog: true`, merge `THREE.UniformsLib.fog` via `THREE.UniformsUtils.merge()`, include `#include <fog_pars_vertex>` + `#include <fog_vertex>` (with `mvPosition`), and include `#include <fog_pars_fragment>` + `#include <fog_fragment>` at the end of `main()`.
- **Per-Chunk Atomic Visibility:** Do not batch windows globally across streamed chunks. Mount one `InstancedMesh` per architectural style inside each chunk's `THREE.Group` in the same synchronous frame as the building shell.
- **Frustum Culling & Bounding Spheres:** Always call `computeBoundingSphere()` and keep `frustumCulled = true` on chunk window batches to match parent building shells.
- **Shared Resources & Clean Disposal:** Reuse one base `PlaneGeometry`, one `ShaderMaterial`, and one procedural room `CanvasTexture` per style across all chunks (`SharedWindowStyleAssets`). On chunk unload, dispose only chunk-specific `InstancedMesh` instance buffers.
- **Per-Window Instanced Attributes:** Pass `aBlindHeight` (`0.0–1.0`) and `aLightState` (`0.0` dim / `1.0` lit + backlit blinds) as `InstancedBufferAttribute`s, blending a subtle Fresnel sky reflection over the room.
