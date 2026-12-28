# Things to Avoid

Record anti-patterns, dead ends, subtle bugs, and rejected approaches here. Check this file before starting major work so we don't repeat mistakes.

## Known Pitfalls & Rules

- **Do not push failing tests.** Always verify tests pass before committing and pushing.
- **Do not commit build artifacts, `node_modules/`, `.env` files, or raw large source assets** (e.g., `.blend1`, `.psd`). Keep `.gitignore` updated if new tooling generates untracked output.
- **Do not tie physics/simulation directly to frame rate.** Always use a fixed timestep or clamped `dt` so behavior stays consistent across refresh rates.
- **Do not leak GPU resources in Three.js.** Dispose geometries, materials, textures, and render targets when removing objects or tearing down scenes.
- **Do not mix pure game logic with WebGL rendering** when it can be separated; keep simulation code testable in Node without a browser/WebGL context.

## Dead Ends / Rejected Approaches

- _None recorded yet._
