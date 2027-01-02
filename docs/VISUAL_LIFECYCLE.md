# Visual Lifecycle Convention

This document establishes the repository-wide convention governing entity **spawning**, **despawning**, **streaming**, and **LOD transitions** across NPCs, vehicles, props, trees, and environmental objects.

## Core Principles

1. **Zero Visible Morphing, Stretching, or Scaling**
   - In the default `aaa-rigid` mode (`CITY_CONFIG.streaming.lodFadeMode`), entities **never** grow out of the ground, shrink to zero, stretch, or flatten depth during spawn, despawn, or LOD swaps.
   - `slot.root.scale` on pedestrian NPCs is locked at `(1, 1, 1)`.
   - Small street props, parked vehicles, and facade trim stay at full rigid geometry proportions across their fade bands.
   - Drifting street litter and soaring rooftop birds maintain full silhouette/orbit geometry across their fade bands instead of collapsing to a pivot point.

2. **Prefer Off-Screen, Behind-Occlusion, or Beyond-Distance Transitions**
   - Spawn, despawn, and LOD-switch entities outside the camera's horizontal view cone (`isPointInHorizontalFrustum` in [`src/world/visualLifecycle.ts`](../src/world/visualLifecycle.ts)) or beyond visible distance thresholds wherever possible.
   - When an entity spawns off-frustum, it starts immediately solid (`fade = 1.0`) with zero dissolve cost.
   - When an entity despawns off-frustum, it is reclaimed immediately.
   - When a pedestrian switches LOD outside the camera frustum, it switches instantaneously with zero crossfade cost.

3. **GPU-Driven Dithered Opacity Fades When Visible**
   - When a transition occurs inside the camera frustum (e.g., outer-ring NPC refill after a turn, in-frustum despawn/ragdoll expiry, parked cars/props approaching fade distance, tree card ↔ impostor swap), use **GPU-driven dithered opacity fades** keeping `transparent: false` and `depthWrite: true`.
   - Zero per-entity materials, zero transparency sorting, zero depth-buffer holes, and normal PBR lighting/shadows throughout.
   - **Shared GLSL source of truth:** [`VISUAL_LIFECYCLE_GLSL`](../src/world/visualLifecycle.ts):
     - `vlWorldThreshold(vec3 worldPos)`: quantized 0.1 m world-space threshold for **static geometry** (props, facade details, trees distance fade, parked cars) so dithering never swims or shimmers as the camera pans/rotates.
     - `vlInterleavedGradientNoise(vec2 fragCoord)`: stable screen-space IGN for **moving/skinned meshes & complementary LOD cross-dissolves** (pedestrians, tree card ↔ impostor, litter, birds).
     - `vlShouldDiscard(float alpha, float threshold)`: early-outs when `alpha >= 0.999` so fully visible entities pay near-zero fragment cost.
     - `vlShouldDiscardComplement(float blend, float threshold, float isIncoming)`: complementary zero-gap, zero-double-overlap crossfade between outgoing (`isIncoming < 0.5`) and incoming (`isIncoming > 0.5`) LOD meshes.

4. **Simulation Bubble Integration & Hysteresis**
   - Distance tiers (`near` / `mid` / `far` / `dormant`) and update-frequency throttling live in [`src/simulation/simulationBubble.ts`](../src/simulation/simulationBubble.ts) with symmetric hysteresis around every boundary (`hysteresisM`).
   - Discrete 3-tier LOD selection uses [`chooseLodTierWithHysteresis()`](../src/world/visualLifecycle.ts) (`LOD_HYSTERESIS_M = 4.0 m` for pedestrians) so entities hovering near a boundary never oscillate.

5. **Zero Per-Frame Allocations & Minimal Shader Variants**
   - Reuse shared shader programs (`customProgramCacheKey`) and per-draw/instanced attributes/uniforms; avoid allocating vectors, arrays, or materials inside the render loop.

## Per-Subsystem Summary

| Subsystem | Source | Transition Strategy | Dither Space |
| --- | --- | --- | --- |
| **City Shells & Facade Trim** | `analyticNightLighting.ts` | `uChunkSlotVisible` atomic commit; `vDetailArrival` + `uDetailFadeNear..Far` dither in `aaa-rigid` | Quantized world-space (`vlWorldThreshold`) |
| **Street Props (hydrants, lamps, signs, trash)** | `analyticNightLighting.ts` | Locked `1.0` scale in `aaa-rigid`; `125–165 m` dither fade + `vDetailArrival` | Quantized world-space (`vlWorldThreshold`) |
| **Parked Vehicles** | `sportCoupe.ts` | Locked `1.0` scale in `aaa-rigid`; `uCarFadeDistance - 40..uCarFadeDistance` dither fade | Quantized world-space (`vlWorldThreshold`) |
| **Street & Park Trees** | `analyticNightLighting.ts`, `trees.ts` | Complementary card ↔ crossed-impostor crossfade; `340–420 m` outer fade + `vDetailArrival` | Screen-space IGN (crossfade) / World-space (outer fade) |
| **Environmental Motion (litter, birds, flags, awnings, fans, steam)** | `environmentalMotion.ts` | Flags/awnings/fans taper motion amplitude; litter/birds keep rigid geometry + dither fade; steam fades alpha by `uFarRadius` | Screen-space IGN (`vlInterleavedGradientNoise`) |
| **Pedestrian NPCs** | `pedestrianSimulation.ts`, `pedestrianSystem.ts` | Off-frustum 2-pass spawn/despawn preference; rigid `(1, 1, 1)` scale; `0.45 s` spawn / `0.40 s` despawn dither; `0.28 s` complementary LOD0↔1↔2 crossfade; `4.0 m` hysteresis | Screen-space IGN (`vlInterleavedGradientNoise`) |

## Verification

- Pure unit tests: [`tests/visualLifecycle.test.ts`](../tests/visualLifecycle.test.ts)
- Motion & streaming audit: `npm run audit:motion`
- Required gates: `npm run typecheck`, `npm test`, `npm run build`
