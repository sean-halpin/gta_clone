# Status

Current snapshot of `gta_clone`. Update this whenever a milestone lands, behavior changes, or a new known issue is found.

- **Last updated:** 2026-12-28
- **Stage:** Initial playable infinite grid cityscape
- **Build / Tests:** Passing (`npm test`: 7 passed, `npm run typecheck`: clean, `npm run build`: clean)

## What Exists

- `.gitignore`, `AGENTS.md`, and supporting docs in `docs/`.
- Vite + TypeScript + Three.js + Vitest setup (`package.json`, `tsconfig.json`, `vite.config.ts`, `index.html`).
- Modular world generation under `src/world/`:
  - `config.ts` — Grid dimensions, building heights, palette, view radius, sky color.
  - `rng.ts` — Deterministic integer hash for infinite consistent cells.
  - `cityLayout.ts` — Pure simulation logic (coordinate mapping, cell generation, visible window, diffing).
  - `cityBuilder.ts` — Shared Three.js geometries and palette materials for flat street tiles and square-base cuboid skyscrapers.
  - `cityStreamer.ts` — Streams only the bounded `15 × 15` (`viewRadius = 7`) grid of cells around the camera.
- Environment setup (`src/scene/environment.ts`) with blue sky background, matching distance fog, hemisphere light, and directional sunlight.
- Collision-free free-fly camera (`src/controls/flyCamera.ts`) with WASD/Arrow keys, Space/E up, C/Q down, Shift sprint, click-drag or double-click pointer lock look.
- Unit tests in `tests/cityLayout.test.ts`.

## What Works

- Infinite deterministic grid of flat streets and square-base cuboid skyscrapers.
- Bounded cell streaming around the camera with GPU resource reuse.
- Lit scene with blue sky and matching horizon fog.
- Free-fly camera with no collisions.
- Automated tests, TypeScript typecheck, and production build all pass.

## Known Issues

- None yet. (No collision detection by design for this milestone.)

## Next Milestone

Decide on the next gameplay layer (e.g., street markings/sidewalks, rooftop/facade detail, or ground-level player/vehicle movement with collisions).
