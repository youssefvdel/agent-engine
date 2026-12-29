# BitDesk (provisional name)

A **CLI-first** coordination kernel for AI engineering agents. TypeScript + Bun 1.5 + local SQLite (schema v6). Check `--timeout` defaults to `0` (unlimited, no upper cap).

**Status:** Core CLI workflow kernel (Migrations 1–3) and isolated OpenCode v2.6.7 adapter are implemented and tested. It is **not** a network daemon, dashboard, or multi-user security sandbox.

## What is implemented (Migrations 1–3)

- **Foundation (Migration 1):** Canonical Git repository bindings (`--git-common-dir`, worktree-aware) + persisted `machine-id`, agent registry (`register`/`enable`/`disable`/`list`), sessions (`start`/`status`/`close`), task-scoped role assignments (`assign`/`claim`/`release`/`revoke`/`heartbeat`, monotonic `lease_epoch`), durable messages & inbox (`send`/`inbox`/`show`/`ack`, idempotency keys, cursor pagination), append-only `events`, and `task next` / `task timeline`.
- **Contracts & lanes (Migration 2):** Explicit `patch` and `feature` task lanes, `task pause`/`resume`, versioned `contract_drafts`, requirements (`contract req add/remove`), argv-only acceptance checks (`contract check add/remove`), and atomic `contract seal` / `--revise` (which invalidates downstream plans/work/checks on revision).
- **Patch & feature workflows (Migration 3):**
  - Feature-lane `research add`/`submit` (or explicit `--waive-research`), `plan step add`/`list`/`submit`/`show`, and requirement coverage enforcement (`plan submit` blocks unaddressed mandatory requirements).
  - Clean-Git commit/tree `snapshots`, `work submit`, and detached clean-worktree check execution (`check run --all|--check`, argv-only, stripped env allowlist, PGID timeout kill, secret redaction, content-addressed `objects/`, `evidence show`, `check recover`).
  - Independent `agent_id` reviews (`review show`, `review finding add`, `review finding resolve`, `review approve`, `review reject`) enforced by both domain logic and SQLite triggers (blocking self-review across sessions, stale Git snapshots, and unresolved findings).
  - Explicit operator delivery (`task deliver --kind handoff|merge|deploy`) requiring `verified` stage, plus `backup` (`VACUUM INTO` + object manifest), `restore --force`, and `doctor`.
- **OpenCode V2 adapter (`adapters/opencode/`):** `default export { id, setup() }` plugin registering `bk_next`, `bk_inbox`, `bk_inbox_ack`, `bk_message_send`, `bk_work_submit`, `bk_check_run`, and `bk_review_show`, with `execute.after` CR collapse, secret redaction, and `1/3 + 2/3` head/tail spill shaping. Verified against isolated OpenCode v2.6.7 without touching `~/.config/opencode`.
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
./dist/bk version
```

## Example two-agent patch & feature flow

```sh
# Inside any Git repo (auto-inits DB, auto-detects repo, auto-gens short IDs T-1, A-1, S-1):
bk agent register --name "OpenCode builder" --provider opencode --model weak-model
bk agent register --name "External judge" --provider external --model strong-model
bk session start --agent A-1
bk session start --agent A-2

# Fast patch lane (1 command to create + seal REQ-1 & ACC-1):
bk lead start --title "Fix authentication" --goal "Handle expired credentials" -- bun test tests/auth.test.ts

# Builder commits clean Git changes, submits snapshot + runs checks (auto-claims builder role):
bk build finish --summary "Reject expired tokens" --session S-1

# Independent judge (distinct agent_id) approves, and lead delivers (auto-claims judge role):
bk review finish --approve --note "Verified checks and diff" --session S-2
bk lead finish --kind merge --ref main --note "Shipped"
```

*(See [docs/COMMANDS.md](docs/COMMANDS.md) for the full minimal CLI and `bk lead contract` multi-requirement workflows. Roles auto-claim on first `add`/`edit`/`finish`; `--role` accepts both `orchestrator`/`explorer`/`planner`/`builder`/`judge` and short aliases `lead`/`explore`/`plan`/`build`/`review`.)*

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
- Default DB `~/.local/state/bitdesk/bitdesk.sqlite` (SQLite WAL).
- Default evidence/backup root `~/.local/state/bitdesk/` (`objects/sha256/`, `backups/`, `worktrees/`).
- Override for tests via `BITDESK_HOME=/path/to/private-dir` or `--home`.
- Source repositories stay at their existing Git roots. Registering a project does not modify its repository; `check run` executes in a temporary detached Git worktree (or pass `--in-repo` / `BITDESK_CHECK_USE_REPO=1` for clean HEAD when gitignored fixtures are needed).
- **Check output & failure evidence:** Capture is capped at 8 MiB per stream (appends `[output truncated at 8MiB]` when exceeded). Avoid silently redirecting check output to a file (`OBJECTS stdout=- stderr=-`); use `cmd > log 2>&1; rc=$?; tail -40 log; exit $rc` so failed `CR-*` runs retain their failure tail. Inspect blobs with `bk show <sha64> --lines N --offset M` (up to 5000 lines).
- **Backups:** `bk backup` includes `bitdesk.sqlite` (`VACUUM INTO`), `machine-id`, and all `objects/` blobs verified against `manifest.json` on `bk restore`. Run `bk backup` before risky operations or manual schema changes; automatic pre-migration backups are kept under `~/.local/state/bitdesk/backups/v<N>/` (no automatic pruning).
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
