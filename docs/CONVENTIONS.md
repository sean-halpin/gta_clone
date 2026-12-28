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
