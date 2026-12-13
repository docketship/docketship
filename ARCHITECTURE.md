# Docketship Architecture

Docketship is an autonomous software-delivery control plane on top of GitHub and coding-agent harnesses. Humans file stories with `## Done when` checklists; Docketship schedules work, monitors execution and checks, auto-merges policy-approved PRs, and surfaces only judgment calls in the **Needs you** inbox.

## Runtime Topology

```text
GitHub (issues, PRs, checks)
  ▲  HTTPS reads/writes        │ webhooks (optional)
  │                            ▼
  │                    Cloudflare Relay (relay/)
  │                            │ WebSocket events
  │                            ▼
Browser / UI  ──HTTPS + WS──▶ Hub (packages/hub) ──▶ SQLite (hub.sqlite + hub-state.sqlite)
                               ▲
                               │ WebSocket /agent-link (@docketship/contracts)
                               ▼
                         Agent (packages/agent)   [one per worker machine]
                               │
                               ▼
                     Agent Harness (T3 Code primary; pluggable SessionHarness)
                               │
                               ▼
                     Coding Agent (Claude Code in isolated git worktrees)
```

## Module Boundaries & Dependency Direction

Target layering is strictly acyclic (lower layers never import higher layers):

1. **`packages/contracts/` (`@docketship/contracts`):** Zod wire schemas and AsyncAPI specs for `/agent-link`. Zero internal dependencies.
2. **`packages/core/` & `src/core/`:** Pure domain models, deterministic row derivation, state tables, priority/budget rules, and attention/needs logic. **Zero I/O.**
3. **`src/ports/` & `src/adapters/`:** Explicit port interfaces (`Clock`, `Env`, `GitHubPort`, `GitPort`, `StatePort`, `T3Port`) and their real Node/SQLite/browser implementations. `scripts/lint-io.ts` enforces that direct I/O stays in adapters.
4. **Domain Infrastructure:**
   - `src/config/`, `src/state/`, `src/policy/`: Config/registry resolution, SQLite & JSON `StateStore` persistence, layered `.github/docketship.yml` policy.
   - `src/github-mirror/`, `src/github-app/`, `src/github-writes/`, `src/producer/`: GitHub polling/webhooks, mirror storage, GitHub App token broker, write/merge operations, and issue/PR graph parsers.
   - `src/harness/`, `src/t3/`, `src/launch/`, `src/templates/`, `src/done-check/`: Harness-agnostic `SessionHarness` contract (`src/harness/t3/` primary, plus an early `src/harness/claude-code/` adapter), worktree/launch execution, markdown brief templates, and `done-check`.
   - `src/readiness/`: the one readiness check list (`READINESS_CHECKS`) that `docketship doctor`, `health`, `setup`, `join` and the hub (`GET /api/system/readiness`, hourly) all run; a check whose probes a caller omits reads `n/a`.
   - `src/host/`, `src/util/`: Loopback/tailnet/appearance helpers and shared pure utilities.
5. **Runtime Services & UI:**
   - `packages/hub/`: Feathers 5 + Express HTTP API (`/api/*`, OpenAPI 3.1), Socket.IO live updates, `/agent-link` server, auth/passkeys/API tokens, row service, and automation loops. Makes zero direct calls to T3 Code.
   - `packages/agent/`: Connects to Hub over `/agent-link`, observes local harness threads (single read-only SQLite open per pass with delta descriptor caching), and executes hub commands.
   - `src/page/`: React SPA (`src/page/v2/`) built via Vite into `dist/page/`.
   - `src/cli.ts`, `src/cli/`, `src/cli/commands/`: Thin CLI entrypoint bundled via `tsup` into `dist/cli.js` (`src/` root stays capped at 5 entry/build files by `scripts/lint-boundaries.ts`).
6. **Optional Side Tools:** `relay/` (Cloudflare Worker webhook relay), `src/frame/` (wall kiosk), `src/design/` (visual design loop), `src/sandbox/` (local sandbox), `src/verify/` & `src/raptor/` (verification harnesses).

## Testing Strategy

- **Boundary-first integration tests:** Test Hub services over HTTP/WS via `tests/helpers/hub-rig.ts` (`tests/integration/hub/`), Agent behavior over fake harness/WS ports (`tests/integration/agent/`), and UI layouts in real Chromium via `tests/helpers/browser-harness.ts` (`tests/browser/`).
- **Fast pure unit tests:** `vitest.config.ts` runs side-effect-free pure unit tests in `unit-fast` (`isolate: false`, ~14s for ~595 files). Keep unit tests focused on pure parsers, math, and state-table transitions.
- **No live network or real external binaries:** All tests inject fakes through ports or harnesses.

## Quick Local Boot

```bash
pnpm install
pnpm build
pnpm dev:sandbox  # local sandbox hub + UI with fake GitHub/agent state
pnpm check        # typecheck + lint (I/O, boundaries, knip) + affected tests
pnpm test:unit    # ~595 fast unit tests in ~14s
```
