# Simulation Bubble Convention & Environmental Movement

## Purpose

The **Simulation Bubble** (`src/simulation/simulationBubble.ts`) is the repository's reusable, zero-allocation distance-tier scheduler and lifecycle manager. It keeps the city feeling alive while preventing distant work from consuming CPU or GPU budgets.

Use it for all distance-scaled world systems: environmental movement (active), future pedestrians, traffic AI, spatial audio emitters, and dynamic particle pools.

## Distance Tiers & Hysteresis

Default thresholds live in `CITY_CONFIG.environmentMotion.bubble` (`src/config/cityConfig.ts`):

| Tier | Default Radius | Update Interval | Behavior |
| --- | --- | --- | --- |
| **Near** | `0 – 30 m` | `0 s` (every frame) | Full-detail animation, multi-harmonic waves, tumbling litter, full wing flaps. |
| **Mid** | `30 – 100 m` | `0.05 s` (~20 Hz) | Simplified single-wave cloth/sway, reduced update frequency, gentle detail taper. |
| **Far** | `100 – 300 m` | `0.25 s` (~4 Hz) | Cheap silhouette motion / distant impostor effects; micro-litter smoothly collapses (`scale = 0`, zero `discard`). |
| **Dormant** | `300 m+` | Disabled | Zero active CPU ticks, zero GPU animation work. |

### Hysteresis (`hysteresisM = 5 m`)
- Exiting a closer tier outward requires `distance > threshold + hysteresis`.
- Re-entering a closer tier inward requires `distance <= threshold - hysteresis`.
- Prevents rapid oscillation/popping when standing near a tier boundary.

### Lifecycle Hooks
`SimulationBubbleManager` provides four optional callbacks:
- `onActivate(entity)` — fired when leaving `dormant`.
- `onDeactivate(entity)` — fired when entering `dormant`, on `unregister()`, or on `clear()`.
- `onTierChange(entity, prevTier, nextTier)` — fired on any hysteresis-gated tier transition.
- `onUpdate(entity, stepDt)` — fired only when a non-dormant entity's staggered schedule is due (`due === true`).

`update(camX, camY, camZ, dtSec)` performs **zero heap allocations** and uses swap-remove `O(1)` unregistration. Initial schedules are deterministically staggered via entity ID hash so Mid/Far updates spread evenly across frames.

---

## Environmental Movement System

Implemented in `src/world/environmentalMotion.ts` with zero-cost shared shader hooks in `src/lighting/analyticNightLighting.ts`.

### Rendering Architecture (Budget Summary)
| Category | Mechanism | Extra Draw Calls | Extra Programs |
| --- | --- | --- | --- |
| Tree canopy sway | GPU vertex shader in existing `trees.ts` / `analyticNightLighting.ts` material | `0` | `0` |
| Ballast streetlamp flicker | Deterministic hash + pulse inside `LAMP_LENS_TAPER_FRAGMENT` | `0` | `0` |
| Flagpoles, wall brackets, fan shrouds, exhaust stacks | `ENV_ANIM_KIND.STATIC` inside `env-motion-opaque` | *(shared)* | *(shared)* |
| Fluttering flags & wall banners | GPU multi-harmonic wave pinned at mast (`ENV_ANIM_KIND.FLAG`) | *(shared)* | *(shared)* |
| Swaying storefront awning valances | Subtle wind ripple on bottom edge (`ENV_ANIM_KIND.AWNING`) | *(shared)* | *(shared)* |
| Rotating rooftop ventilation fans | GPU local-axis rotation inside shrouds (`ENV_ANIM_KIND.FAN_BLADE`) | *(shared)* | *(shared)* |
| Drifting street litter | GPU eddy curl + tumble near curbs (`ENV_ANIM_KIND.LITTER`) | *(shared)* | *(shared)* |
| Soaring rooftop birds | GPU elliptical orbit + flap/glide (`ENV_ANIM_KIND.BIRD`) | `1` total (`env-motion-opaque`) | `1` total |
| Rising steam plumes | Pooled camera-facing GPU billboards (`env-motion-steam`) | `1` (`env-motion-steam`) | `1` |
| **Total Overhead** | **100% GPU-driven, 0 B idle CPU uploads** | **`+2` draw calls** | **`+2` programs** |

### Grounding & Placement Rules
- Every cell is generated deterministically from `cell.building.seed` (`buildCellEnvironmentalChunk`).
- Rooftop exhaust fans, stacks, and flagpoles derive exact `roofY` from `computeTierLayout(cell.building).totalHeight + 0.02`.
- Street-level steam vents sit cleanly at `STREET_ELEVATION.roadY + 0.06` (`0.85 m` outside curb edge).
- Drifting litter curls above `STREET_ELEVATION.sidewalkHeight + 0.08` along the curb corridor.
- Awning valances align with retail bay projections (`halfBldg + 1.11`, `y = 3.05 m`).
- All animation uniforms (`windStrength`, `windDirectionDeg`, per-feature toggles, density sliders) live in `CITY_CONFIG.environmentMotion` and expose `LIVE` controls in the **Environmental Motion** Debug Menu section with JSON round-trip persistence.

### How to Add Future Environmental Systems
1. Register cell or entity coordinates with a `SimulationBubbleManager` instance (`register(id, x, y, z, radius)`).
2. Drive continuous motion on the GPU using `uTime`, `uWindStrength`, `uWindDir`, and distance falloff derived from `CITY_CONFIG.environmentMotion.bubble` (`nearRadiusM`, `midRadiusM`, `farRadiusM`).
3. Keep `unregister()` / `dispose()` wired to chunk eviction and teardown so GPU buffers and entity maps never leak.
