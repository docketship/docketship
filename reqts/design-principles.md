# Design principles for docketship and every new idea added to it

Status: live

Source: the owner, 2026-10-30; principle 0 added by the owner on 2026-11-08. Every spec in `reqts/` states which of these it applies and where it departs.

0. **Work scales with change, not with the size of the world.** A running system does work only for what changed: the subjects an event names and the subjects linked to them. Whole-world scans, fills, reads and re-derives (every repo, every issue, every row, every record) happen only on a fresh install, an explicit repair, or a slow safety check. Three things follow:
   - **Query efficiency.** Data lives in a store that answers "what changed since cursor N" and "what is linked to this" through indexes (the hub uses SQLite, per-item change cursors and an `edges` table). A design that has to load everything to find one thing has the wrong storage shape.
   - **Memory efficiency.** A process holds what it is working on, not a copy of the world. Derived results persist with their next deadline, so a restart resumes from a cursor instead of rebuilding. The hub stays light, so the machine's CPU and memory go to story threads.
   - **Event-driven, never clock-driven.** Work starts from an event or from a deadline that belongs to one item. A fixed-period tick that walks everything is a herd waiting to happen: loops with the same period fire together, and a restart lines them up again. A timer that must survive gets a random phase and jitter.

   Every design names its whole-world operations and says when each one runs. "Every pass" or "every tick" is a defect. Source: the hub at 75 to 100% CPU on 2026-11-08, from re-deriving 2,167 rows about once a second, rebuilding every repo's issue graph per read, and a backfill that rewrote 1,068 issues every pass.

1. **Tokens are expensive.** A design spends fewer LLM tokens before it adds a feature. Work a script can do (counting, diffing, grepping, timing) runs in a script, and the LLM reads the script's short output.
2. **Determinism beats stochasticism, most of all in tests.** A test with a fixed input, a fixed seed, and a fixed expected output is preferred over one that depends on a model's wording. A stochastic step (an LLM call) sits behind a recorded replay so a rerun gives the same result.
3. **Tests are expensive when they are slow or must run in parallel.** A design keeps the slow tests few and keeps machine load in mind (other threads share the machine; `vitest run --maxWorkers=2`).
4. **Cache everything that can be cached.** Test results, LLM outputs, and build output are cached under a key that names their inputs (git SHA, scenario id, seed, prompt hash). Prompts put their static prefix first so the provider's prompt cache hits.
5. **Modularity is required.** Each module has typed inputs and outputs (Zod at the boundary). A module's connection points are where the integration tests sit.
6. **Integration tests are the primary test.** An integration test at a module boundary lets the design assume the module works, with modest unit tests behind it. An end-to-end test runs only what a chain of module tests cannot model.
7. **UI tests are the exception.** They need screenshots and other expensive mechanisms, so they run only for the most complicated interfaces. When the front end is cleanly decoupled from the back end, a UI test runs against a mock server.
8. **Tooling that caches across runs is worth its cost.** pnpm's content-addressed store, and task runners with a cache (Nx, Turborepo), are in scope for adoption. Heavy per-run installs (a Python venv, a fresh `node_modules`) are a cost to remove.

State at 2026-10-30: the repo root has `pnpm-workspace.yaml` and `vitest.contract.config.ts` and has no `turbo.json` or `nx.json` (checked with `ls`). Whether to adopt a cached task runner is a separate story.
