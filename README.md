# gta_clone

Procedural infinite Manhattan cityscape and driving sandbox built with **Three.js**, **WebGL2**, **JoltPhysics.js (WASM)**, and **TypeScript / Vite**.

## Documentation

- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) — Canonical verified overview of active rendering, look-and-feel, LOD, streaming, and optimization techniques
- [docs/STATUS.md](docs/STATUS.md) — Single authoritative **Current Snapshot** plus historical measurements
- [docs/TASKS.md](docs/TASKS.md) — Backlog, active tasks, and completed milestones
- [AGENTS.md](AGENTS.md) — Engineering contracts, documentation sync policy, commit discipline, and push-on-green gate

## Quick Start

```bash
npm install
npm run dev
```

## Controls & URL Parameters

| Key | Action |
| --- | --- |
| `V` | Toggle Drive Mode (`WASD`/Arrows, `Space` handbrake, `R` reset, `B`/`-` cycle camera, `F`/`L3` horn, `M` mute) |
| `C` | Toggle Cinematic Flyby (or Driver/Chase camera while driving) |
| `L` | Toggle `lodFadeMode` (`aaa-rigid` ↔ `legacy-warp`) |
| `K` | Toggle `shadowMode` (`aaa-extended` ↔ `legacy`) |
| `H` | Toggle Debug Drawer |
| `Shift+H` | Toggle on-screen HUD |
| `Esc` | Release pointer lock / abort Flyby / abort On-Rails Cruise |

Useful URL query parameters: `?lodFade=aaa|legacy`, `?shadowMode=aaa|legacy`, `?bench=400kmh`, `?audit=lookdev`, `?visualConfig=<json>`.

## Pedestrian Character Asset

- **Source generator:** `scripts/generate_pedestrian.py` (headless Blender 5.3.1) builds a GTA IV–style low-poly NYC pedestrian: `5,252` triangles, `23` bones, `9` PBR materials, six skinned mesh regions (`ped_body`, `ped_head`, `ped_arm_L/R`, `ped_leg_L/R`) with five removable limbs/head, and seven actions (`Walk`, `Run`, `EnterCar`, `SitCar`, `ExitCar`, `SteerCar`, `Ragdoll`).
- **Outputs:** `public/assets/characters/pedestrian_hero.glb`, `output/pedestrian_hero.blend`, `output/pedestrian_spec.json`, and previews in `output/previews/pedestrian/`. Seated/steering poses fit `public/assets/cars/sports_coupe_hero.glb` (hips `0.05 m` above cushion, `0.0208 m` roof headroom, `0.0000 m` palm-to-rim error).
- **Regenerate:** `/Applications/Blender.app/Contents/MacOS/Blender --background --python scripts/generate_pedestrian.py` (add `-- --skip-previews` for validation/export only).
- **Shared contract & tests:** `src/characters/pedestrianSpec.ts` and `tests/pedestrianCharacter.test.ts`. The asset is currently asset-only (not yet spawned in the live runtime); see [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for the fit, actions, and ragdoll metadata.

## Verification Commands

```bash
npm run typecheck          # Strict TypeScript check
npm test                   # Full Vitest suite
npm run build              # Typecheck + production Vite build
npm run audit:motion       # Street-drive & rooftop-flyover motion/streaming audit
npm run audit:visual       # Real-GPU visual capture + NVIDIA FLIP scorecard
npm run audit:lod-silhouette
npm run audit:impostor
```
