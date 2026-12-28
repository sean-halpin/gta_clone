# AGENTS.md

Instructions and working agreements for AI agents contributing to `gta_clone`, a game built with **Three.js**.

## Core Rules

1. **Commit and push whenever tests pass.**
   - After making changes and confirming the test suite passes, stage your changes, write a clear commit message, commit, and push to the remote repository.
   - Do not push broken code or failing tests.
   - Do not skip tests to get a commit pushed.

2. **Keep project documentation up to date.**
   - Every meaningful change should update the relevant doc(s) below so future agents have accurate context.
   - Record:
     - **Tasks** in [docs/TASKS.md](docs/TASKS.md)
     - **Status** in [docs/STATUS.md](docs/STATUS.md)
     - **Experiments** in [docs/EXPERIMENTS.md](docs/EXPERIMENTS.md)
     - **What to avoid** in [docs/AVOID.md](docs/AVOID.md)
     - **Conventions** in [docs/CONVENTIONS.md](docs/CONVENTIONS.md)

## Workflow

1. **Before starting:** Read [docs/STATUS.md](docs/STATUS.md), [docs/TASKS.md](docs/TASKS.md), and [docs/AVOID.md](docs/AVOID.md) to understand current state, priorities, and known pitfalls. Check [docs/CONVENTIONS.md](docs/CONVENTIONS.md) before writing code.
2. **During work:** Claim or update your task in [docs/TASKS.md](docs/TASKS.md). Log any technical spike or experiment (whether it succeeded or failed) in [docs/EXPERIMENTS.md](docs/EXPERIMENTS.md).
3. **When something goes wrong or surprises you:** Add a concise entry to [docs/AVOID.md](docs/AVOID.md) so it is not repeated.
4. **Before finishing:**
   - Run the full test suite (and build/typecheck once configured).
   - Update [docs/STATUS.md](docs/STATUS.md) and [docs/TASKS.md](docs/TASKS.md).
   - Once tests pass, **commit and push**.

## Documentation Index

| Document | Purpose |
| --- | --- |
| [docs/TASKS.md](docs/TASKS.md) | Backlog, active tasks, and completed tasks |
| [docs/STATUS.md](docs/STATUS.md) | Current state of the game, what works, and known issues |
| [docs/EXPERIMENTS.md](docs/EXPERIMENTS.md) | Log of experiments, spikes, hypotheses, and outcomes |
| [docs/AVOID.md](docs/AVOID.md) | Dead ends, anti-patterns, bugs to watch for, and things to avoid |
| [docs/CONVENTIONS.md](docs/CONVENTIONS.md) | Code, Three.js, architecture, testing, and git conventions |
