# gta_clone

Procedural infinite Manhattan cityscape and driving sandbox built with **Three.js**, **WebGL2**, **JoltPhysics.js (WASM)**, and **TypeScript / Vite**.

## Documentation

- [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) — Canonical verified overview of active rendering, look-and-feel, LOD, streaming, and optimization techniques
- [docs/STATUS.md](docs/STATUS.md) — Single authoritative **Current Snapshot** plus historical measurements
- [docs/TASKS.md](docs/TASKS.md) — Backlog, active tasks, and completed milestones
- [docs/CHARACTER_CONVENTIONS.md](docs/CHARACTER_CONVENTIONS.md) — Pedestrian character production audit, online references, and applied rig/LOD/material conventions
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

- **Source generator:** `scripts/generate_pedestrian.py` (headless Blender 5.3.1) builds a convention-compliant GTA IV–style low-poly NYC pedestrian:
  - **A-pose, 53-bone UE5 Mannequin-compatible skeleton** (lowercase `_l/_r`, `lowerarm`/`calf`/`ball`, 30 finger joints), root at origin, `40.9°` rest arm abduction.
  - **Single PBR atlas** (`M_Ped_Atlas`, embedded `512×512` BC + ORM textures, UV mapped, single-sided) — `5,372` tris LOD0, `6` primitives, `1` material.
  - **LOD chain:** `pedestrian_hero.glb` (LOD0), `pedestrian_lod1.glb` (`2,466` tris), `pedestrian_lod2.glb` (`1,178` tris); all share the skeleton, `SOCKET_*` nodes, physics extras, atlas, detachable-part extras, and all 8 clips.
  - **Six skinned parts** (`SK_Ped_*_LOD0`) with five removable regions (`head`, arms, legs), chain-isolated weights, and sealed body-side stump sockets.
  - **Eight actions:** `Idle`, `Walk`, `Run`, `EnterCar`, `SitCar`, `ExitCar`, `SteerCar`, `Ragdoll` (30 fps, no scale tracks, finger articulation, exact car hand-offs).
  - **Physics & sockets:** 11 bone-parented `SOCKET_*` empties and a 15-body / `72.2 kg` `PHYS_Pedestrian` capsule contract exported as joint `extras.physics` + hidden `.blend` rigid-body proxies.
- **Outputs:** `public/assets/characters/pedestrian_hero.glb`, `pedestrian_lod1.glb`, `pedestrian_lod2.glb`, `output/textures/T_Ped_Atlas_BC.png`, `output/textures/T_Ped_Atlas_ORM.png`, `output/pedestrian_hero.blend`, `output/pedestrian_spec.json`, and previews `output/previews/pedestrian/01..10_*.jpg`. Seated/steering poses fit `public/assets/cars/sports_coupe_hero.glb` (hips `0.05 m` above cushion, `0.0208 m` roof headroom, `0.0000 m` palm-to-rim error).
- **Regenerate:** `/Applications/Blender.app/Contents/MacOS/Blender --background --python scripts/generate_pedestrian.py` (add `-- --skip-previews` for validation/export only).
- **Shared contract & tests:** `src/characters/pedestrianSpec.ts` and `tests/pedestrianCharacter.test.ts`. See [docs/CHARACTER_CONVENTIONS.md](docs/CHARACTER_CONVENTIONS.md) for the online research references and before/after audit; the asset remains asset-only (not yet spawned in the live runtime).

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
