# BitDesk (`bk`)

![version](https://img.shields.io/badge/version-0.1.0-blue)
![runtime](https://img.shields.io/badge/Bun-%3E%3D1.5-black)
![schema](https://img.shields.io/badge/SQLite-schema%20v7-informational)
![status](https://img.shields.io/badge/status-field%20testing%20(nt--sidecar)-orange)

A **CLI-first coordination kernel for AI engineering agents** — TypeScript, Bun 1.5, and local SQLite (WAL, schema v6).

Instead of passing bulky YAML handoff files or long chat transcripts between models, agents coordinate through short, deterministic CLI commands backed by `BEGIN IMMEDIATE` SQLite transactions, immutable audit events, clean Git snapshots, argv-only acceptance checks, and independent review gates.

> **Status (`v0.1.0`):** Provisional name (`BitDesk` / `bk`). Actively field-tested against the `nt-sidecar` project to shake out real multi-agent workflow edge cases. Expect rough edges and breaking refinements while dogfooding.

---

## Why `bk`

- **Tiny coordination overhead:** Default output is compact plain text — 1 line on mutations, ≤4 lines on `bk next`, stable `ERR <CODE>` on failures. No raw JSON or giant logs unless asked.
- **Deterministic gates, not advisory markdown:** Enforces clean Git trees, contract requirement coverage, passing acceptance checks, and distinct `agent_id` reviews in both domain logic and SQLite triggers.
- **Zero boilerplate for LLMs:** Every role uses the same four verbs (`inbox` · `add` · `edit` · `finish`). The CLI auto-detects the repo from your Git cwd (including subdirectories & worktrees), auto-claims offered/unassigned roles, auto-generates short sequential IDs (`T-1`, `P-1`, `C-1`, `W-1`, `CR-1`), and auto-routes handoff notices.

---

## Quick Start

### Install (Linux x86_64)

```sh
curl -fsSL https://raw.githubusercontent.com/youssefvdel/bitdesk/main/install.sh | sh
```

- Installs `bk` (and `bitdesk` alias) to `~/.local/bin` and verifies SHA-256.
- Pin a version: `BITDESK_VERSION=v0.1.0 curl -fsSL https://raw.githubusercontent.com/youssefvdel/bitdesk/main/install.sh | sh`
- Custom location: `BITDESK_INSTALL_DIR=/usr/local/bin ...`
- Manual downloads: [GitHub Releases](https://github.com/youssefvdel/bitdesk/releases/latest)

### Build from source

Requires [Bun](https://bun.sh) ≥ 1.5 and Git.

```sh
git clone https://github.com/youssefvdel/bitdesk.git
cd bitdesk
bun run build                          # compiles dist/bk (+ dist/bitdesk symlink)
ln -sf "$(pwd)/dist/bk" ~/.local/bin/bk
bk version
```

Verify the compiled binary runs anywhere:

```sh
# Inside any Git repository (auto-initializes ~/.local/state/bitdesk on first use)
bk agent register --name "Builder" --provider opencode --model your-builder-model
bk agent register --name "Reviewer" --provider external --model your-reviewer-model
bk session start --agent A-1
bk session start --agent A-2
```

---

## Workflows

### Patch lane (fast bug fixes / small changes)

```sh
# 1. Create task + seal REQ-1 & ACC-1 in one command
bk lead start --title "Fix auth expiry" --goal "Handle expired tokens" -- bun test tests/auth.test.ts

# 2. Commit clean Git changes, submit snapshot & run checks (auto-claims builder)
bk build finish --summary "Reject expired tokens" --session S-1

# 3. Independent reviewer (distinct agent_id) approves (auto-claims judge)
bk review finish --approve --note "Checks and diff verified" --session S-2

# 4. Deliver
bk lead finish --kind merge --ref main --note "Shipped"
```

### Feature lane (research → plan → review → build → review → deliver)

```sh
bk lead start --lane feature --title "Add feature" --goal "..." -- bun test
bk explore add --text "..." --session S-exp        # separate batches with ---
bk explore finish --summary "..." --session S-exp
bk plan add --title "..." --reqs REQ-1 --text "..." --session S-plan
bk plan finish --summary "..." --session S-plan
bk review finish --approve --note "Plan looks good" --session S-judge
bk build finish --summary "..." --session S-build
bk review finish --approve --note "Work looks good" --session S-judge
bk lead finish --kind merge --ref main --note "Shipped"
```

### Role command surface

| Role | Commands |
| --- | --- |
| **`bk lead`** | `start`, `inbox`, `finish` *(seal draft or deliver verified)*, `task (new\|list\|assign\|revoke\|pause\|resume\|cancel)`, `contract (start\|show [--full]\|req\|check)`, `project (add\|list)` |
| **`bk explore`** | `inbox`, `add`, `edit <KEY>`, `finish` *(→ `plan`)* |
| **`bk plan`** | `inbox`, `add`, `edit <KEY>`, `finish` *(→ `review`)* |
| **`bk build`** | `inbox`, `finish` *(submit + run checks + detect file conflicts)*, `check (run\|list\|recover)` |
| **`bk review`** | `inbox`, `show <PL-*\|W-*>`, `add` *(finding)*, `edit <RF-ID>`, `resolve`, `finish (--approve\|--reject)` |

Shared core: `next`, `status`, `show <ID>`, `log`, `inbox [ack]`, `message send`, `agent`, `session`, `web`, `init`, `migrate`, `doctor`, `backup`, `restore`, `help`, `version`. See [docs/COMMANDS.md](docs/COMMANDS.md) for the concise reference.

---

## Inspecting State & Evidence

`bk show` works across every entity ID:

```sh
bk status --session S-1                  # session, active task + title, unread count
bk show T-1                              # stage, lane, contract/plan/work links, title, goal, last 5 events
bk show C-1                              # full contract: every REQ (detail) & CHECK (argv, cwd, timeout, reqs)
bk show CD-1                             # editing contract draft
bk show RS-1 / bk show RD-1              # sealed research / draft research + all items
bk show PL-1 [--step S1]                 # full plan summary, steps, or full step detail
bk show W-1                              # full work summary, commit SHA, changed files, check counts
bk show CR-1                             # check status + full 64-hex stdout/stderr SHAs
bk show CR-1 --stdout --lines 200        # direct log paging (--stderr, --offset N, up to 5000 lines)
bk show <sha-or-prefix>                  # unique object SHA prefix (>=7 hex chars)
```

`bk lead contract show <TASK> --full` prints the same full contract view as `bk show C-*` (without `--full`, it stays a compact 3-line summary).

---

## Check Execution & Operational Notes

- **Detached clean worktrees by default:** Checks run in a temporary detached Git worktree from the snapshot commit. For repositories that rely on gitignored local fixtures or symlinks, pass `--in-repo` (or set `BITDESK_CHECK_USE_REPO=1`) to run in the primary repository tree once HEAD matches the snapshot and `git status` is clean.
- **Timeouts:** `--timeout SEC` defaults to `0` (**unlimited**, no upper cap). Pass a positive integer to enforce a process-group timeout kill.
- **Output capture & redaction:** Each stream is capped at 8 MiB (appending `[output truncated at 8MiB]` when exceeded) and redacted in linear time for common secret patterns before storing in `objects/`. Avoid silently redirecting check output to a file (`OBJECTS stdout=- stderr=-`); use `cmd > log 2>&1; rc=$?; tail -40 log; exit $rc` so failed `CR-*` runs keep their failure tail.
- **Lease auto-refresh:** Active, non-expired assignment leases extend automatically by 30 minutes on session activity and every 10 minutes while checks run (expired leases are never resurrected).
- **Environment allowlist:** Check subprocesses run with a minimal env allowlist (`PATH`, `HOME`, `LANG`, `LC_ALL`, `TERM`, `TZ`, `TMPDIR`, `XDG_RUNTIME_DIR`, `DBUS_SESSION_BUS_ADDRESS`).

---

## What Is Implemented (Schema v6)

| Migration | Scope |
| --- | --- |
| **v1 `foundation`** | Canonical Git bindings (`--git-common-dir`, worktree-aware, `.git/config` auto-rebind on move/rename), persisted `machine-id`, agents, sessions, task-scoped assignments with monotonic `lease_epoch`, durable inbox/messages with idempotency keys & cursor pagination, append-only `events` |
| **v2 `contracts`** | `patch` and `feature` lanes, `pause`/`resume`, versioned `contract_drafts`, requirements, argv-only acceptance checks, atomic seal & `--revise` (invalidating downstream drafts/plans/work/checks) |
| **v3 `workflow`** | Research & plan drafts, requirement coverage checks, clean-Git snapshots, detached/in-repo check runner, content-addressed `objects/`, distinct-`agent_id` reviews with SQLite trigger enforcement, findings & resolutions, delivery records, `backup`/`restore`/`doctor` |
| **v4 `dependencies`** | `task_dependencies` DAG edges (cycle & cross-project guards, serial/parallel wave gating) |
| **v5–v6 `timeout_unlimited`** | Check timeout cap removed; default `0` (unlimited) |

Also included:
- **Local read-only web UI (`bk web`):** Serves project, task, and evidence views (default `127.0.0.1:4310`; runs from any directory without prior `bk init`).
- **OpenCode V2 adapter (`adapters/opencode/`):** Registers `bk_*` tools with CR collapse, secret redaction, and head/tail output shaping.
- **Agent skills (`skills/`):** Drop-in skill guides (`bk`, `bk-lead`, `bk-explore`, `bk-plan`, `bk-build`, `bk-review`).

**Not implemented (by design for v0.1.0):** Background daemon, HTTP/MCP server, multi-user auth, OS sandbox isolation, `outbox` delivery worker, `policies` table.

---

## Benchmark Snapshot

Measured against the baseline YAML handoff workflow (`docs/BENCHMARK.md`, run on `linux/x64`, Bun 1.5.0; re-run `bun run scripts/benchmark.ts` to measure the current binary):

- Baseline core 7-YAML handoff payload: **112,523 B (~28,131 est. tokens)**
- BitDesk CLI patch lane payload: **1,926 B (~482 est. tokens, 98.3% smaller)**
- BitDesk CLI feature lane payload (incl. 2 rejections): **3,974 B (~994 est. tokens, 96.5% smaller)**
- Enforced adversarial defect gates: **8/8 (100%) blocked** with nonzero exit codes and zero partial writes
- Typical warm compiled CLI latency: **~21–29 ms**

---

## Storage, Backups & Safety

- **Database:** `~/.local/state/bitdesk/bitdesk.sqlite` (SQLite WAL).
- **Evidence & backups:** `~/.local/state/bitdesk/` (`objects/sha256/`, `backups/`, `worktrees/`).
- **Override:** `BITDESK_HOME=/path/to/dir` or `--home`.
- **Backups:** `bk backup` captures `bitdesk.sqlite` (`VACUUM INTO`), `machine-id`, and every `objects/` blob validated against `manifest.json` on `bk restore --force`. Run `bk backup` before risky ops or manual schema changes. Automatic pre-migration backups live under `backups/v<N>/` (no automatic pruning).
- **Windows / network drives:** Run `bk` over SSH on the Linux host. **Never** open the SQLite WAL database directly over SMB or mapped network drives.
- **Threat model:** Cooperative same-user local automation only — not isolation from malicious shell-capable agents sharing the same OS account.

---

## Development Gates

```sh
bun check --no-script
bun lint --no-script --type-aware --max-warnings 0 adapters src tests scripts/benchmark.ts
bun fmt --check adapters src tests scripts/benchmark.ts
bun test
python3 tests/schema_audit.py
bun run build
bash tests/cli_smoke.sh
```

---

## Documentation

- [CLI Reference](docs/COMMANDS.md) · [CLI Protocol](docs/CLI_PROTOCOL.md) · [Workflows](docs/WORKFLOWS.md)
- [Architecture](docs/ARCHITECTURE.md) · [Architecture Review](docs/ARCHITECTURE_REVIEW.md) · [Security & Recovery](docs/SECURITY_RECOVERY.md)
- [Benchmark](docs/BENCHMARK.md) · [Traceability](docs/TRACEABILITY.md) · [Naming Shortlist](docs/CLI_NAMING.md)
- [Target Data Model (future, not deployed verbatim)](docs/DATA_MODEL.md) · [Target SQL](db/schema-target.sql)

Deployed migrations live exclusively in [src/migrations.ts](src/migrations.ts).
