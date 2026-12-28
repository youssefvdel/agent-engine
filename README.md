# Meldrail (provisional name)

A **CLI-first** coordination kernel for AI engineering agents. TypeScript + Bun 1.5 + local SQLite (schema v3).

**Status:** Core CLI workflow kernel (Migrations 1–3) and isolated OpenCode v2.6.7 adapter are implemented and tested. It is **not** a network daemon, dashboard, or multi-user security sandbox.

## What is implemented (Migrations 1–3)

- **Foundation (Migration 1):** Canonical Git repository bindings (`--git-common-dir`, worktree-aware) + persisted `machine-id`, agent registry (`register`/`enable`/`disable`/`list`), sessions (`start`/`status`/`close`), task-scoped role assignments (`assign`/`claim`/`release`/`revoke`/`heartbeat`, monotonic `lease_epoch`), durable messages & inbox (`send`/`inbox`/`show`/`ack`, idempotency keys, cursor pagination), append-only `events`, and `task next` / `task timeline`.
- **Contracts & lanes (Migration 2):** Explicit `patch` and `feature` task lanes, `task pause`/`resume`, versioned `contract_drafts`, requirements (`contract req add/remove`), argv-only acceptance checks (`contract check add/remove`), and atomic `contract seal` / `--revise` (which invalidates downstream plans/work/checks on revision).
- **Patch & feature workflows (Migration 3):**
  - Feature-lane `research add`/`submit` (or explicit `--waive-research`), `plan step add`/`list`/`submit`/`show`, and requirement coverage enforcement (`plan submit` blocks unaddressed mandatory requirements).
  - Clean-Git commit/tree `snapshots`, `work submit`, and detached clean-worktree check execution (`check run --all|--check`, argv-only, stripped env allowlist, PGID timeout kill, secret redaction, content-addressed `objects/`, `evidence show`, `check recover`).
  - Independent `agent_id` reviews (`review show`, `review finding add`, `review finding resolve`, `review approve`, `review reject`) enforced by both domain logic and SQLite triggers (blocking self-review across sessions, stale Git snapshots, and unresolved findings).
  - Explicit operator delivery (`task deliver --kind handoff|merge|deploy`) requiring `verified` stage, plus `backup` (`VACUUM INTO` + object manifest), `restore --force`, and `doctor`.
- **OpenCode V2 adapter (`adapters/opencode/`):** `default export { id, setup() }` plugin registering `meldrail_next`, `meldrail_inbox`, `meldrail_inbox_ack`, `meldrail_message_send`, `meldrail_work_submit`, `meldrail_check_run`, and `meldrail_review_show`, with `execute.after` CR collapse, secret redaction, and `1/3 + 2/3` head/tail spill shaping. Verified against isolated OpenCode v2.6.7 without touching `~/.config/opencode`.
- **Benchmark & naming shortlist:** Reproducible CLI vs baseline YAML benchmark ([`scripts/benchmark.ts`](scripts/benchmark.ts), [`docs/BENCHMARK.md`](docs/BENCHMARK.md)) and collision-checked 3–4 letter CLI naming shortlist ([`docs/CLI_NAMING.md`](docs/CLI_NAMING.md)).

### Deferred (not implemented)

- `task_dependencies` DAG edges, `outbox` delivery worker, `policies` table, persistent background daemon, HTTP/MCP adapters, web dashboard, and OS-level multi-user sandbox isolation.

## Why this exists

Instead of writing large YAML handoff documents (`~112 KB` / `~28k` tokens for one core task set in the baseline workflow) or forwarding chat transcripts between models, agents invoke concise CLI commands. Default outputs are bounded plain text: `1` line on mutations, `<=4` lines on `task next`, and `ERR CODE` with nonzero exit codes on failures. See [`docs/BENCHMARK.md`](docs/BENCHMARK.md) for reproducible numbers.

## Current CLI

```sh
# From the repository root on the Linux server:
~/.bun/bin/bun src/cli.ts version
~/.bun/bin/bun src/cli.ts help

# Compile to a standalone CLI, requiring no Bun installation at runtime:
~/.bun/bin/bun run build
./dist/meldrail version
```

## Example two-agent patch & feature flow

```sh
meldrail init
meldrail project add . --name "My application"

meldrail agent register --name "OpenCode builder" --provider opencode --model weak-model
meldrail agent register --name "External judge" --provider external --model strong-model
meldrail session start --agent A-<builder-id>
meldrail session start --agent A-<judge-id>

meldrail task new --project P-<project-id> --title "Fix authentication" --goal "Handle expired credentials" --lane patch
meldrail contract start T-<task-id>
meldrail contract req add T-<task-id> --key REQ-1 --title "Handle expiry" --text "Reject expired tokens" --if-draft-version 0
meldrail contract check add T-<task-id> --key ACC-1 --title "Auth tests" --reqs REQ-1 --if-draft-version 1 -- bun test tests/auth.test.ts
meldrail contract seal T-<task-id> --if-draft-version 2 --if-version 0

meldrail task assign T-<task-id> --to S-<builder-session> --role builder --if-version 1
meldrail task claim T-<task-id> --role builder --session S-<builder-session>
meldrail task assign T-<task-id> --to S-<judge-session> --role judge --if-version 3
meldrail task claim T-<task-id> --role judge --session S-<judge-session>

# Builder commits clean Git changes, submits work, and runs checks in a detached worktree:
meldrail work submit T-<task-id> --summary "Reject expired tokens" --if-version 5 --session S-<builder-session>
meldrail check run T-<task-id> --all --session S-<builder-session>

# Independent judge (distinct agent_id) approves, and operator delivers:
meldrail review approve W-<work-id> --note "Verified checks and diff" --if-version 7 --session S-<judge-session>
meldrail task deliver T-<task-id> --kind handoff --ref main --note "Shipped" --if-version 8
```

### Compact protocol

```text
OK task=T-... lane=patch state=draft version=0
OK contract=C-... rev=1 stage=building version=1
OK work=W-... snapshot=G-... rev=1 stage=verifying checks=1
OK checks=1 passed=1 failed=0 stage=work_review
OK review=V-... task=T-... stage=verified version=8
OK delivery=DL-... task=T-... stage=delivered version=9
```

A normal success mutation returns one line. An error returns a stable `ERR <CODE>` and nonzero exit status, never a stack trace.

## Runtime/storage

Local Linux server:
- Default DB `~/.local/state/meldrail/meldrail.sqlite` (SQLite WAL).
- Default evidence/backup root `~/.local/state/meldrail/` (`objects/sha256/`, `backups/`, `worktrees/`).
- Override for tests via `MELDRAIL_HOME=/path/to/private-dir` or `--home`.
- Source repositories stay at their existing Git roots. Registering a project does not modify its repository; `check run` executes in a temporary detached Git worktree.
- Windows clients can run commands over SSH. **Never** open this WAL database directly through the SMB/Y: network drive.

This is **cooperative local automation**, not isolation from malicious same-user agents. An unrestricted shell-capable agent could bypass workflow role checks by touching files or SQLite directly. Protected daemon/OS account isolation is future security work.

## Development gates

```sh
~/.bun/bin/bun check --no-script
~/.bun/bin/bun lint --no-script --type-aware --max-warnings 0 src tests scripts/benchmark.ts
~/.bun/bin/bun fmt --check src tests scripts/benchmark.ts
~/.bun/bin/bun test
python3 tests/schema_audit.py
~/.bun/bin/bun run build
bash tests/cli_smoke.sh
~/.bun/bin/bun run scripts/benchmark.ts
```

## Architecture & reference documentation

- [High-level architecture](docs/ARCHITECTURE.md)
- [Complete 29-table target database design](docs/DATA_MODEL.md)
- [Full target SQL DDL](db/schema-target.sql) — *future target reference, NOT deployed verbatim*
- [Agent CLI tool inputs and compact outputs](docs/CLI_PROTOCOL.md)
- [Task/review/check/message state machines and traces](docs/WORKFLOWS.md)
- [Threat model, crash recovery, Git rules](docs/SECURITY_RECOVERY.md)
- [Requirements ↔ tests, gap register](docs/TRACEABILITY.md)
- [Top-down / bottom-up design audit](docs/ARCHITECTURE_REVIEW.md)
- [Reproducible benchmark vs baseline YAML](docs/BENCHMARK.md)
- [Collision-checked CLI naming shortlist](docs/CLI_NAMING.md)

The actually deployed migrations are embedded in [src/migrations.ts](src/migrations.ts) (v1 foundation, v2 contracts, v3 workflow); unimplemented target tables (`outbox`, `policies`, `task_dependencies`) remain deferred.

No changes are made to live `~/.config/opencode` or `~/Projects/agent-design`, and no automatic push/deploy or CLI rename is applied without explicit user approval.
