# Implementation handoff — resume here
Date: 2026-12-28. Project: `~/Projects/agent-engine` (`Y:\Projects\agent-engine`). Provisional name **Meldrail** (`bit` rejected due to `bit.dev` collision; collision-checked 3–4 letter shortlist in `docs/CLI_NAMING.md`; no rename applied pending user approval).

## Verified checkpoints
- **Baseline (`5585a59`):** Private GitHub repo `https://github.com/youssefvdel/agent-engine`, v0.1 CLI kernel.
- **Step 1 — Foundation hardening (`eaf4015`):**
  - Sequential migration runner (`MIGRATIONS[]`), checksum check, `VACUUM INTO` backup before DDL, `meldrail migrate`.
  - Monotonic `lease_epoch`, single live role per `(task_id, session_id)`, lifecycle commands, keyset cursor pagination, replay-before-auth `send()`, persisted `machine-id`, canonical `--git-common-dir`.
- **Step 2 — Contract slice (`4d1529b`, Migration 2):**
  - `tasks.lane` (`patch` | `feature`), `tasks.paused`, `task pause/resume`, typed `contract_drafts`, immutable `contracts` / `requirements` / `acceptance_checks` / `check_requirements`, `contract start/req/check/seal/show`, `--revise`, `task next` contract guidance.
- **Step 3 — Patch lane, detached check runner, & recovery (`src/patch_workflow.ts`, `src/checks.ts`, `src/git.ts`, `src/objects.ts`, `src/recovery.ts`, Migration 3):**
  - Clean-Git commit/tree `snapshots`, `work submit`, detached clean-worktree `check run` (argv-only, env allowlist, PGID timeout kill, secret redaction, content-addressed `objects/`), `check list/show/recover`, `evidence show`.
  - Independent `agent_id` `review show/finding add/finding resolve/approve/reject` with SQLite triggers blocking self-review and stale snapshots, plus `task deliver`.
  - `backup` (`VACUUM INTO` + manifest), `restore --force` (verifies DB + objects + cleans stale WAL/SHM), `doctor` (integrity, FKs, objects, repos, perms, stale runs).
- **Step 4 — Feature lane (`src/feature_workflow.ts`):**
  - `research add/submit`, `plan step add/list/submit/show`, mandatory requirement coverage enforcement, plan/work rejection & finding resolution repair loops, contract revision invalidation.
- **Step 5 — OpenCode v2.6.7 adapter (`adapters/opencode/index.ts`, `adapters/opencode/shaping.ts`):**
  - Live V2 plugin (`default export { id, setup() }`) registering 7 `meldrail_*` tools + `execute.after` CR collapse/secret redaction/1+2 third spill shaping + read-only tool/cached-prefix guards.
  - Verified against isolated `opencode serve` v2.6.7 without touching `~/.config/opencode`.
- **Step 6 — Benchmark, naming shortlist, & doc sync:**
  - `scripts/benchmark.ts` + `docs/BENCHMARK.md`: measured 98.3% (patch) / 96.5% (feature) payload byte reduction vs baseline 7-YAML set (`112,523 B`), 21–29 ms warm CLI median latency, `task next` <=4 lines / <=335 B, and 8/8 (100%) adversarial defect gates blocked.
  - `docs/CLI_NAMING.md`: collision-checked 6-candidate shortlist (`taut`, `kord`, `vow`, `weld`, `keel`, `cask`; rejected `takt`, `moor`, `rail`, `bit`).
  - Doc sync across `README.md`, `docs/NEXT.md`, `docs/TRACEABILITY.md`.

## Approved architecture decisions (D1–D8)
- **D1:** 2 repos (`agent-engine` code + adapter; `~/.config/opencode` live personal config kept separate); never edit `~/.config/opencode` or `~/Projects/agent-design` without explicit authorization.
- **D2:** Two explicit task lanes (`patch` | `feature`). `patch` skips `researching`/`planning`/`plan_review`.
- **D3:** `src/cli.ts` grammar is canonical (`--to` target, `--session` caller, `task next`, `inbox show`, compact text default).
- **D4:** Single versioned migration runner (`MIGRATIONS[]`), incremental vertical slices only.
- **D5:** Migrations 1–3 implemented (`installation` through `idempotency_records`). Deferred: `outbox`, `policies`, `task_dependencies`, persistent daemon, HTTP/MCP adapters, dashboard.
- **D6:** `UNIQUE(task_id, role) WHERE status IN ('offered','active')`, `lease_expires_at NOT NULL`, monotonic `lease_epoch`, single live role per `(task_id, session_id)`.
- **D7:** Canonical `git_common_dir` + persisted `machine-id`; check runner executes in detached clean temp worktree at `commit_oid`.
- **D8:** Lifecycle + cursor pagination + heartbeat event hygiene + full `inbox show`.

## Next decisions / deferred backlog
1. **User CLI name selection:** Choose from [`docs/CLI_NAMING.md`](CLI_NAMING.md) (`taut`, `kord`, `vow`, etc.) and run dedicated rename pass if approved.
2. **Deferred features (only after user sign-off):** `task_dependencies`, `policies`, `outbox` delivery worker, optional `--format=json`, persistent daemon / OS-account isolation, MCP server, dashboard, and live `~/.config/opencode` plugin wiring.

## Mandatory gates (Bun 1.5 at `~/.bun/bin/bun`)
- `~/.bun/bin/bun check --no-script`
- `~/.bun/bin/bun lint --no-script --type-aware --max-warnings 0 src tests scripts/benchmark.ts`
- `~/.bun/bin/bun fmt --check src tests scripts/benchmark.ts`
- `~/.bun/bin/bun test`
- `python3 tests/schema_audit.py`
- `PATH="$HOME/.bun/bin:$PATH" ~/.bun/bin/bun run build`
- `bash tests/cli_smoke.sh`
- `~/.bun/bin/bun run scripts/benchmark.ts`
