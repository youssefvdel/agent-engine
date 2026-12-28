# Implementation handoff — resume here
Date: 2026-12-28. Project: `~/Projects/agent-engine` (`Y:\Projects\agent-engine`). Provisional name **Meldrail** (`bit` rejected due to `bit.dev` collision; final 3–4 letter CLI name pending collision check + user approval).

## Verified checkpoints
- **Baseline (`5585a59`):** Private GitHub repo `https://github.com/youssefvdel/agent-engine`, v0.1 CLI kernel.
- **Step 1 — Foundation hardening (`eaf4015`):**
  - Sequential migration runner (`MIGRATIONS[]`), checksum check across all applied migrations, `VACUUM INTO` backup before DDL, `meldrail migrate` command.
  - Fixed `classify()` (`UNIQUE`/`PRIMARY KEY` → `ALREADY_EXISTS`, FK/CHECK/trigger → `CONSTRAINT_VIOLATION`).
  - Monotonic `lease_epoch` per `(task_id, role)`; rejected multiple live roles per `(task_id, session_id)`; optional `--role` on `next`/`heartbeat`.
  - Terminal-stage guards on `claim()`/`revoke()`; `sessions.last_seen_at` updated on mutations; `heartbeat()` no longer spams `events`.
  - Persisted random `machine-id` and `--git-common-dir` canonical repo identity (detects linked Git worktrees).
  - Full-body `inbox show` (preserves newlines, strips forbidden control chars), keyset cursor pagination (`--cursor`, `MORE cursor=...`).
  - Lifecycle commands: `agent enable/disable`, `session close`, `task release`, `task cancel`.
  - Replay-before-auth ordering in `send()` so committed replays succeed after recipient close / lease expiry.
  - Fixed `AssignmentRow.lease_expires_at: string`.
  - Gates passed: `bun check`, `bun lint --type-aware --max-warnings 0`, `bun fmt --check`, **23 pass / 0 fail (101 assertions)**, `schema_audit.py` (35/35, 29 tables), compiled `dist/meldrail`, `cli_smoke.sh` (loser exit=5 on race + lifecycle).

## Approved architecture decisions (D1–D8)
- **D1:** 2 repos (`agent-engine` code + future adapter; `~/.config/opencode` live personal config kept separate); archive `agent-design` after migrating useful references. Never edit `~/.config/opencode` or `~/Projects/agent-design` without explicit authorization.
- **D2:** Two explicit task lanes (`patch` | `feature`). `patch` skips `researching`/`planning`/`plan_review`.
- **D3:** `src/cli.ts` grammar is canonical (`--to` target, `--session` caller, `task next`, `inbox show`, compact text default, opt-in `--format=json` later).
- **D4:** Single versioned migration runner (`MIGRATIONS[]`), incremental vertical slices only.
- **D5:** Slice 2 (Contracts) adds only `tasks.lane`/`tasks.paused` + typed `contract_drafts`, `contract_draft_reqs`, `contract_draft_checks`, `contracts`, `requirements`, `acceptance_checks`, `check_requirements`. Defer `outbox`, `policies`, `task_dependencies`, `objects`, `context`/`handoff` artifacts.
- **D6:** Keep `UNIQUE(task_id, role) WHERE status IN ('offered','active')`, `lease_expires_at NOT NULL`, monotonic `lease_epoch`, single live role per `(task_id, session_id)`.
- **D7:** Canonical `git_common_dir` + persisted `machine-id`; future check runner executes in detached clean temp worktree at `commit_oid`.
- **D8:** Lifecycle + cursor pagination + heartbeat event hygiene + full `inbox show`.

## Execution order
1. ~~Git init + baseline (`5585a59`) + foundation hardening (`eaf4015`)~~
2. ~~Doc sync to D1–D8~~
3. **Contract slice (Migration 2)** — *next*: typed contract drafts, requirements, argv acceptance checks, atomic seal, `tasks.lane` + `tasks.paused`, `task pause/resume`, `task next` guidance for contracts, migration v1→v2 upgrade test + `bun:sqlite` schema trigger audit.
4. Patch-lane vertical slice (Git snapshot + work submit + detached clean-worktree check runner + independent `agent_id` work review + verified + operator deliver).
5. Feature-lane vertical slice (research + plan + independent plan review).
6. OpenCode v2.6.7 native adapter (live-probed V2 API only: `default export {id, setup()}`; never touch tool messages; never inject dynamic timestamps into cached prefix).
7. Final CLI name selection (collision-check 3–4 letter shortlist) & rename.
8. Final end-to-end audit + benchmark vs baseline YAML workflow.

## Mandatory gates (Bun 1.5 at `~/.bun/bin/bun`)
- `~/.bun/bin/bun check --no-script`
- `~/.bun/bin/bun lint --no-script --type-aware --max-warnings 0 src tests`
- `~/.bun/bin/bun fmt --check src tests`
- `~/.bun/bin/bun test`
- `python3 tests/schema_audit.py`
- `PATH="$HOME/.bun/bin:$PATH" ~/.bun/bin/bun run build`
- `bash tests/cli_smoke.sh`
