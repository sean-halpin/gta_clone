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
