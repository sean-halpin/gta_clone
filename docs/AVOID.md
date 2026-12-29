# Things to Avoid

Record anti-patterns, dead ends, subtle bugs, and rejected approaches here. Check this file before starting major work so we don't repeat mistakes.

## Known Pitfalls & Rules

- **Do not push failing tests.** Always verify tests pass before committing and pushing.
- **Do not commit build artifacts, `node_modules/`, `.env` files, or raw large source assets** (e.g., `.blend1`, `.psd`). Keep `.gitignore` updated if new tooling generates untracked output.
- **Do not tie physics/simulation directly to frame rate.** Always use a fixed timestep or clamped `dt` so behavior stays consistent across refresh rates.
- **Do not leak GPU resources in Three.js.** Dispose geometries, materials, textures, and render targets when removing objects or tearing down scenes.
- **Do not mix pure game logic with WebGL rendering** when it can be separated; keep simulation code testable in Node without a browser/WebGL context.

- **Camera-relative fading on a cached shadow map.** The player can move within one snapped cell while the map stays fixed. Use the snapped directional-light target to keep the fade aligned to the map.
- **Reversed GLSL `smoothstep` edges.** GLSL leaves the result undefined when the lower edge is greater than or equal to the upper edge. Use ascending edges and invert the result for a falloff.
- **4×4 Bayer thresholds for slow chunk handoffs.** Sixteen coverage levels create visible steps. Use the shared stable IGN threshold for the shell and glass.

- **Shadow texture uploads during a city batch rebuild.** Dispatch the height sweep to its worker and publish the finished texture and transform together on a quiet frame.
- **Full-strength HDR across every impostor tier.** Concentrate crown glow on the upper tiers of tall silhouettes, use varied window output, and attenuate both before distant bloom.

- **Unbounded fade upload ranges for culled batches.** Reuse one pending range per attribute so repeated offscreen fades accumulate coverage within the existing range.

- Publishing partially updated volumetric clouds creates visible strip seams. Render into the staging direction buffer and swap only after the final strip.
- Baking the reflection map during a chunk upload or shadow-height sweep compounds frame spikes. Wait for a quiet frame and a completed weather snapshot.

- Letting optional telemetry rows change the pinned debug header height moves controls under the pointer. Reserve each row and prevent values from wrapping.

- Shader-local room hashes and independent impostor emissive gains make lit rooms jump across the seam. Use the same blueprint keys, thresholds, palettes, and peak cap in both render paths.
- Ordinary flat roofs have no illuminated crown flag. Keep the shared crown wash on the actual ornamental tiers and spires.

- **World-space merging materials with local-space vertex shaders (`vertexMorph`).** `analyticNightLighting.ts` scales `transformed.z` by `mix(0.12, 1.0, anMorph)` when `uAnalyticVertexMorph > 0.5 && transformed.z > 0.02`. Baking `wall`/`trim` geometry into world space turns `transformed.z` into world Z coordinates (`+200m+`), stretching/collapsing buildings toward `Z = 0`. Always exclude `opts.vertexMorph` (along with `distanceShrink`, `illuminatedCrown`, `treeFoliage`) from `canStaticMerge` in `cityBatcher.ts`.
- **Baking `customProgramCacheKey` with uniform values or calling `renderer.compile()` before `scene.environment` / composer target setup.** Including uniform parameters (`streetScale`, `storefrontScale`, `isBuildingFacade`, `vertexMorph`) in `customProgramCacheKey` multiplies shader programs unnecessarily. Calling `renderer.compile(scene, camera)` targeting `null` (`srgb`) before `EffectComposer` (`srgb-linear`) and before `bakeInitialEnvironment()` compiles 3× copies of every PBR shader.
- **Assuming `EXT_disjoint_timer_query_webgl2` inside `onBeforeRender` isolates a single pass on TBDR GPUs.** On Apple Silicon (Metal via ANGLE), `TIME_ELAPSED_EXT` around the final sky draw frequently captures queued opaque render-pass work; always poll infrequent bake timers (`SkyTimer.poll()`) outside the bake path and interpret in-pass sky GPU readings with TBDR queuing in mind.
- **Unclamped `dt` in flyby damping / missing FOV restore.** A tab-switch spike makes exponential damping and roll snap if `dt` is not clamped to `MAX_DT_CLAMP` (`0.05s`). FOV breathing mutates `camera.fov`, so `stop()` must restore the saved FOV and call `updateProjectionMatrix()` alongside position/quaternion/viewport.
- **Hard-coded flyby hero cells or route heights.** Route heights, standoff positions, and the hero tower must derive from the live `cityConfig`/`generateCell`/`computeTierLayout` outputs (and react to `CITY_CONFIG.flyby` rebuild keys), otherwise zoning/park changes put the camera inside geometry.
- **Per-frame allocations or `discard` on tiny props.** Do not add `distanceFade: true` to a tiny prop that should collapse in the vertex shader (`distanceShrink: true` avoids fragment discard); do not allocate `Color`/`Vector3`/result objects inside `animate()` (hoist scratch state / reuse result objects). Adaptive DPR must suspend during flyby/recording and skip streaming/>60 ms hitch frames, otherwise a mid-shot `composer.setPixelRatio` resize can add 100–800 ms hitches. Debug HUD telemetry must early-return when closed/hidden.
- **Leaving park/plaza trees on separate primitive meshes/materials.** Duplicate `park-tree-trunk`/`park-tree-canopy` materials fragment batches and visually diverge from street trees. Instantiate `streetscape.getStreetTreeAssets()` so park and street trees share geometry/material/atlas and merge into one global batch.
- **`transparent: true` tree foliage or huge leaf cards.** Blended foliage writes no depth, sorts per tree, and multiplies overdraw. Use `alphaTest` cutout cards with tight atlas outlines, `alphaToCoverage`, baked vertex shading, and a per-instance distance impostor cross-dissolve. When adding tree geometry/scale config fields, remember `rebuildTreeGeometry()` must run from `rebuildCaches()` and park trees must read `canopyScale` too.

- **Sampling a wide-pan lookAt spline with `getPointAt(s)`.** Arc-length parameterization lets long Act IV skyline targets consume spline length and shift Acts I–III gaze timing. Use uniform `getPoint` with act-aligned keyframe groups (`lookCurveParamFromS`) and regression-test roof look + Act IV yaw sweep (`>= 100°`).

## Dead Ends / Rejected Approaches

- **Coplanar `Z = 0` back faces in modular facade parts.** Relief elements (Art Deco crown fins, gold trim bands, dentils, spandrel bars) that share `Z = 0` with a parapet/wall back face Z-fight badly when viewed from rooftops. Either place trim strictly in front of the wall plane (`z >= wallDepth`) or make vertical fins slightly thicker than the wall on both sides (`z < 0` to `z > wallDepth`).
- **Stacking `setbackCap` and `crownModule` on the same tier.** Only emit `setbackCap` on lower setback tiers and `crownModule` on the top tier; keep `setbackCap` as a compact perimeter coping ledge (`depth <= 0.6m`), never a full `bayWidth × bayWidth` slab centered at `Z = 0`.
- **Un-fogged custom `ShaderMaterial` or global window batches across streamed chunks.** Always merge `THREE.UniformsLib.fog` with `fog: true` and fog shader chunks so windows fade identically with buildings. Mount per-chunk `InstancedMesh` window batches with `frustumCulled = true` and `computeBoundingSphere()` inside the chunk's `THREE.Group` so visibility and unloading stay atomic.
- **Disembodied floating traffic light streaks in driving lanes (`prop-traffic-lights`).** Placing emissive headlight/taillight bars in the middle of roads without vehicle bodies looks like phantom floating lights up close. Keep headlights/taillights attached strictly to actual vehicle meshes.
- **Destroying Jolt `ShapeSettings` before `CreateBody()` or tucking wheels inside the chassis box.** Calling `Jolt.destroy(comShapeSettings)` / `Jolt.destroy(hullBoxSettings)` before `bodyInterface.CreateBody(carSettings)` frees the shape ref early and crashes with `RuntimeError: memory access out of bounds`. Destroy `comShapeSettings` only *after* `CreateBody()` (and do not double-destroy `hullBoxSettings`). Also keep `WheelSettingsWV.mPosition.y - mSuspensionMaxLength - mRadius` well below the chassis box bottom (`-0.46m` half-height vs `-0.18m` attach -> `-0.795m` max droop) so wheels contact the road instead of spinning at `0 km/h` inside the hull.
- **Inverted Jolt `SetDriverInput` steering & RH Y-up `+Z`-forward right vector.** Jolt's `SetDriverInput(forward, right, brake, handBrake)` expects `+1` = steer **right**, `-1` = steer **left** (matching `pad.axes[0]` directly with no negation). In right-handed Y-up coordinates with `+Z` forward, true car-right is `(-1, 0, 0)`, not `(+1, 0, 0)`.
- **Unlatched reverse threshold (`speedKmh < 2.2`).** Checking only `speedKmh < 2.2` without latching `wasReversing` causes holding `S`/`ZL` to slam the brakes every time reverse exceeds `2.2 km/h`. Latch reverse while `brake > 0.1 && throttle < 0.05`. Also pair `tireGripScale` directly with `WheelSettingsWV.mLongitudinalFriction`/`mLateralFriction` and use rear-biased M xDrive (`25/75`) so 1st gear launches cleanly without excessive wheelspin.
- **Mutating Jolt bodies inside `ContactListenerJS.OnContactAdded`.** Adding/removing bodies or calling `SetLinearVelocity` inside `OnContactAdded` crashes or deadlocks Jolt. Always enqueue breakaway/impact events into a pre-allocated array and drain them immediately *after* `joltInterface.Step()`.
- **Omitting `OnContactPersisted` / `OnContactRemoved` on `ContactListenerJS`.** Emscripten's `JSImplementation` throws immediately when a sustained contact occurs (`you forgot ContactListenerJS::OnContactPersisted`). Always implement all 4 virtuals (`OnContactValidate`, `OnContactAdded`, `OnContactPersisted`, `OnContactRemoved`) and wrap callbacks in `try/catch`.
- **Caching Jolt `Shape` instances without `AddRef()`.** When the last body using a cached `BoxShape`/`CylinderShape` is destroyed on chunk eviction, Jolt frees the shape at `refCount == 0`, causing `RuntimeError: null function` on the next `CreateBody()`. Always call `shape.AddRef()` on cache insert and `shape.Release()` only inside `dispose()`.
