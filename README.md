# Meldrail (provisional name)

A **CLI-first** coordination kernel for AI engineering agents. TypeScript + Bun 1.5 + local SQLite.

**Pre-alpha, v0.1 foundation — not a finished autonomous coding system.**
Today it registers Git projects, agent sessions and task-scoped roles; it stores durable messages and compact inboxes, supports ACK, assignment revocation/release, task cancel/pause/resume, cursor pagination, versioned contract drafts with argv checks and atomic sealing (`patch` and `feature` lanes), sequential migrations with `VACUUM INTO` backups, events and duplicate-safe sends.

The remaining future workflow slices (research/plan submission, independent plan/work reviews, detached-worktree check runner, and verified/delivered gates) are documented but **not implemented**.

## Why this exists

Instead of writing enormous YAML documents or forwarding chat messages between models, agents can call concise terminal commands through their existing shell tool. Outputs are small plain-text records by default, **never raw JSON unless a later adapter explicitly requests it**.

## Current CLI

```sh
# From the repository root on the Linux server:
~/.bun/bin/bun src/cli.ts version
~/.bun/bin/bun src/cli.ts help

# Compile to a standalone CLI, requiring no Bun installation at runtime:
~/.bun/bin/bun run build
./dist/meldrail version
```

## A real two-agent exchange

These are runnable example commands; copy the returned IDs as appropriate.

```sh
meldrail init
meldrail project add . --name "My application"

meldrail agent register --name "OpenCode builder" --provider opencode --model weak-model
meldrail agent register --name "External judge" --provider external --model strong-model
meldrail session start --agent A-<builder-id>
meldrail session start --agent A-<judge-id>

meldrail task new --project P-<project-id> --title "Fix authentication" --goal "Handle expired credentials"
meldrail task assign T-<task-id> --to S-<builder-session> --role builder --if-version 0
meldrail task claim T-<task-id> --role builder --session S-<builder-session>
meldrail message send --session S-<builder-session> --to S-<judge-session> --task T-<task-id> --text "Ready for review" --key "auth-review-1"

meldrail inbox --session S-<judge-session>
meldrail inbox show M-1 --session S-<judge-session>
meldrail inbox ack M-1 --session S-<judge-session>
```

The operator can revoke an abandoned role without waiting for its lease:

```sh
meldrail task show T-<task-id>
meldrail task revoke T-<task-id> --role builder --if-version <latest-version> --reason "Session exited"
```

**Important:** A message saying "Ready for review" is not a verified build. Independent code review and quality gates are only designed at this stage, not executable.

### Compact protocol

```text
OK task=T-... state=draft version=0
OK assignment=AS-... role=builder status=offered
OK message=M-1 to=S-... status=queued
MSG M-1 task=T-... from=S-... "Ready for review"
OK message=M-1 status=acked
EMPTY inbox
```

A normal success mutation returns one line. An error returns a stable error code and nonzero exit status, not a stack trace.

## Runtime/storage

Local Linux server:
- Default DB `~/.local/state/meldrail/meldrail.sqlite` (SQLite WAL).
- Override for tests via `MELDRAIL_HOME=/path/to/private-dir` or `--home`.
- Source repositories stay at their existing Git roots. Registering a project does not modify its repository.
- Windows clients can run commands over SSH. **Never** open this WAL database directly through the SMB/Y: network drive.

This is **cooperative local automation**, not isolation from malicious same-user agents. An unrestricted shell-capable agent could bypass workflow role checks by touching files directly. A protected service and subprocess sandbox are future security work.

## Development gates

```sh
~/.bun/bin/bun check --no-script
~/.bun/bin/bun lint --no-script --type-aware --max-warnings 0 src tests
~/.bun/bin/bun fmt --check src tests
~/.bun/bin/bun test
python3 tests/schema_audit.py
~/.bun/bin/bun run build
bash tests/cli_smoke.sh
```

We also tested an optional smaller executable with `bun compile --trim src/cli.ts --outfile /tmp/meldrail-aot`; AOT is experimental and is not our default release build.

## Architecture documentation

- [High-level architecture](docs/ARCHITECTURE.md)
- [Complete 29-table target database design](docs/DATA_MODEL.md)
- [Full target SQL DDL](db/schema-target.sql) — *NOT* applied as a live migration
- [Agent CLI tool inputs and compact outputs](docs/CLI_PROTOCOL.md)
- [Task/review/check/message state machines and traces](docs/WORKFLOWS.md)
- [Threat model, crash recovery, Git rules](docs/SECURITY_RECOVERY.md)
- [Requirements ↔ tests, gap register](docs/TRACEABILITY.md)
- [Top-down / bottom-up design audit](docs/ARCHITECTURE_REVIEW.md)

The actual deployed migrations are smaller and embedded in [src/migrations.ts](src/migrations.ts) (v1 foundation + v2 contracts); adding unused target tables prematurely would be architectural overhead.

## Next engineering slices

1. Versioned contract drafts, requirements and check definitions via small CLI inputs.
2. Immutable plans and independent judge review.
3. Git commit/tree snapshots, sandboxed trusted-repo check runner, evidence references.
4. Immutable work review and verified/delivered gate.
5. Native OpenCode plugin, MCP, and a dashboard **after** the CLI workflow is proven.

No plugin installed, no changes to your existing OpenCode configuration, and no automatic push/deploy.
