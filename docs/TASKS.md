# Tasks

Track planned, active, and completed work here. Keep items short, specific, and linked to relevant files or experiments when helpful.

## In Progress

- _None currently._

## Backlog

- [ ] Add optional collision detection when moving to ground-level gameplay.
- [ ] Add visual variety (windows, sidewalks, road markings, rooftops) while keeping rendering fast.
- [ ] Add player/vehicle movement and follow camera.
- [ ] Add optional Playwright smoke test for WebGL rendering.

## Blocked

- _None currently._

## Done

- [x] Initialize `.gitignore`, `AGENTS.md`, and agent documentation under `docs/`.
- [x] Set up Vite + TypeScript + Three.js + Vitest toolchain.
- [x] Implement deterministic procedural city grid generator (`src/world/rng.ts`, `src/world/cityLayout.ts`, `src/world/config.ts`).
- [x] Implement bounded cell streaming with shared geometries/materials (`src/world/cityBuilder.ts`, `src/world/cityStreamer.ts`).
- [x] Implement lit blue-sky scene with matching distance fog (`src/scene/environment.ts`).
- [x] Implement collision-free free-fly camera controller (`src/controls/flyCamera.ts`).
- [x] Add unit tests for procedural generation, window bounds, and cell diffing (`tests/cityLayout.test.ts`).
