# Meldrail — Architecture Decision Record (DRAFT)

Date: 2026-12-28. Project: `agent-engine` (directory stays generic until name is approved). Product name: **Meldrail (provisional)**.

**Status:** Design baseline. Do not confuse the target model with implemented functionality.
**Primary interface:** CLI. MCP/OpenCode adapters and a dashboard are later clients, not dependencies of the core.
**Runtime:** Bun 1.5, strict TypeScript, SQLite on the Linux host, Git via argv-based subprocess.
**Initial trust model:** cooperative, same-user local CLI. This is **not** a security boundary against agents with unrestricted shell access.

## 1. The goal

Agents (including weak models) should make progress on real Git repositories with concise, guided commands. The engine, not the prompt, checks stage transitions, data formats, revisions, evidence and review requirements. It must be possible to resume after crashes and explain every accepted completion.

Non-goals for first release: autonomous chat model hosting, model selection, universal session wake-up, cross-host distributed databases, deployment automation, cloud accounts, billing, semantic code quality by software alone, hard isolation of a hostile agent, GUI.

## 2. Architecture diagram

```mermaid
flowchart TB
    Human["Operator / human"]
    Agents["OpenCode agent sessions\nExplorer • Planner • Builder • Judge"]
    Other["Other terminal-capable agents"]
    CLI["meldrail CLI\ncompact | JSON, stdin JSON"]
    Domain["Application commands\nvalidation → permission → transaction"]
    Policy["Deterministic policy / state machine"]
    Repo["Git adapter\nargv only, no shell interpolation"]
    DB[("SQLite WAL\nlocal Linux disk")]
    FS[("Content-addressed evidence\nlocal filesystem")]
    Ev["Event journal + durable inbox"]
    Later["Later: HTTP/MCP adapter\nOpenCode plugin, dashboard"]
    Human --> CLI
    Agents -->|shell tool| CLI
    Other -->|shell tool| CLI
    CLI --> Domain
    Domain --> Policy
    Domain --> Repo
    Domain --> DB
    Domain --> FS
    Domain --> Ev
    Ev --> DB
    Later -.->|same application commands| Domain
```

Data/control plane:
- Source code is owned by Git repositories, never duplicated as canonical DB rows.
- SQLite owns projects, tasks, contract/plan/work versions, assignments, approvals, messages and events.
- Object store owns long stdout/stderr and other large attachments, addressed by SHA-256.
- Future adapters call the *same* command services. The CLI is a presentation layer, not another implementation.

## 3. Components and ownership

| Component | Owns | Must not own |
|---|---|---|
| CLI parser | flags, stdin input, output formatting, exit codes | workflow decisions, SQL |
| Domain commands | invariants, actor/assignment checks, orchestration | terminal escape codes |
| Workflow reducer | legal transitions and guards | subprocess execution, presentation |
| SQLite repositories | typed queries, schema, transactions, migrations | network/shell |
| Git adapter | canonical root, baseline, commit/tree, dirty checks, worktrees | user prompts |
| Evidence runner | approved commands, timeouts, exit status, logs | arbitrary judge verdicts |
| Object store | staging, SHA-256, atomic rename, verification, GC | task state transitions |
| Inbox | durable messages, delivery leases, acknowledgments | model inference |
| Audit | events + cross-entity correlation | claims of semantic correctness |
| Future session adapters | route/wake real external sessions | duplicate task engine |

No cyclic imports; composition root creates adapters and injects interfaces into application services.

## 4. Stable identity vs role

- `agent`: installed/tool identity (name, provider, model); never a permanent role.
- `session`: one incarnation/external conversation of an agent. A restarted session is a new row with optional resume relationship.
- `assignment`: authorizes a session to act as `orchestrator`, `explorer`, `planner`, `builder`, or `judge` **for one task** and has an epoch/lease.
- `task`: stable intent, including project, contract revisions and lifecycle.
- `artifact`: immutable research/plan/work revision; links to exact contract, plan and Git snapshot.
- `review`: append-only verdict against an artifact ID and its digest.
- `check_run`: proof for an approved check against a captured Git snapshot.

An agent may hold different roles on unrelated tasks. For the same task, a reviewer cannot be the author of the artifact being reviewed. Policy may optionally require distinct model/provider identities as well.

## 5. Storage and topology

```text
/home/youssefvdel/Projects/<existing-repo>  source of truth for code
/home/youssefvdel/.local/state/meldrail/
  meldrail.sqlite                          authoritative state
  meldrail.sqlite-wal / -shm              managed by SQLite
/home/youssefvdel/.local/share/meldrail/
  objects/sha256/<aa>/<remaining-digest> immutable evidence blobs
  tmp/                                    staged writes and check captures
  worktrees/<task-id>/<attempt-id>/       isolated task worktrees (later)
  backups/                                verified SQLite backups
```

- SQLite WAL is local to one host. Do not open WAL over Samba/Y: or other network filesystems.
- CLI on Windows initially runs a command on Linux via SSH or uses its own independent local installation; it must not share the Linux DB over SMB. A future authenticated remote API can offer multi-device access.
- Repo path registrations are per machine. The same project can have separate Linux and Windows path bindings; Git remotes are not trusted unique identifiers.
- State directory 0700 and DB 0600 where supported; files under evidence may contain secrets and have retention/redaction policy.

## 6. Transaction boundaries and external effects

**One domain mutation = one SQLite transaction**, including canonical state changes, event append, idempotency result, queue/outbox insert. Use `BEGIN IMMEDIATE` for competing writers and a bounded `busy_timeout`. Never keep DB transactions open while running Git, tests, network requests or waiting on models.

Two-phase external effect pattern:
1. Transaction A reserves a work/check operation, records its idempotency key and a lease.
2. Execute Git/check process outside transaction in an isolated path.
3. Hash and fsync evidence outside transaction; stage blob atomically.
4. Transaction B verifies reservation epoch + unchanged task/contract/plan/snapshot revision, commits check result + event.
5. Expired/abandoned work remains visible as `infra_error` or resumable; never inferred to have passed.

A crash after content-addressed object rename but before DB commit leaves a harmless orphan for garbage collection. DB may never point to a blob that was not verified and durable.

## 7. Invariants — the rules every path must preserve

I01 Project IDs do not change when a path or remote URL changes.
I02 Every task references exactly one project; every task mutation has a monotonically increasing `version`.
I03 Contract versions are immutable once submitted. Changes create a revision and invalidate dependent approvals/evidence.
I04 Plan revisions reference a specific contract revision. Only an approved current plan can authorize building.
I05 Work submissions reference the current approved plan AND exact Git commit/tree.
I06 A reviewer cannot approve its own artifact; assigned reviewer session is checked at submission time.
I07 Reviews are immutable and reference exact artifact IDs/digests, not mutable task pointers.
I08 A successful check references a specific snapshot, check definition, command/tool environment and output record.
I09 A task is `verified` only after mandatory checks pass against the current snapshot AND independent review approves that snapshot.
I10 `delivered` is distinct from `verified`; delivery requires an operator action/record.
I11 Duplicate client requests with the same idempotency key return the same stored result; different payloads with the same key conflict.
I12 Messages are not lost on read; acknowledgement requires the intended recipient and is idempotent.
I13 An assignment lease epoch is fenced on write, preventing a former holder from submitting after reassignment.
I14 A failed, canceled or expired operation cannot silently transition to success.
I15 One committed event explains every state mutation; state and event commit atomically.
I16 Evidence blobs are immutable, size-limited, hashed and referenced by ID.
I17 No agent-provided string is passed to a shell interpreter as executable code by the engine.
I18 The same shared OS account can tamper with local DB and Git; therefore v0.1 is cooperative automation, **not** hostile-agent security.
I19 No hidden automatic retries of non-idempotent operations.
I20 Every error leaves a reproducible code, meaningful next action and a nonzero CLI exit status.
I21 Tools provide only authorized, bounded, relevant context unless explicitly requested.
I22 Schema migrations are checksum-verified and upgrades stop on unexpected versions.
I23 Task dependencies are same-project, acyclic, and a task cannot proceed while a required dependency is unverified.
I24 A rejected or canceled branch of work never becomes implicitly approved after later code changes.

## 8. Errors and domain guarantees

- Input validation: closed runtime schemas, length limits, enum limits, integer bounds, exact protocol versions.
- Concurrency: optimistic `--if-version` on mutable task operations + SQL unique/partial indexes and immediate transactions.
- Acknowledge at-least-once delivery; do not promise exactly-once across subprocesses or network.
- Structured failures (canonical codes in `src/errors.ts`): `USAGE`, `INVALID_INPUT`, `NOT_INITIALIZED`, `NOT_FOUND`, `ALREADY_EXISTS`, `WRONG_STAGE`, `ROLE_TAKEN`, `VERSION_CONFLICT`, `STALE_DRAFT`, `STALE_ARTIFACT`, `STALE_SNAPSHOT`, `MISSING_EVIDENCE`, `LEASE_EXPIRED`, `ROLE_DENIED`, `SESSION_REQUIRED`, `IDEMPOTENCY_CONFLICT`, `RECIPIENT_DENIED`, `CHECK_FAILED`, `GIT_ERROR`, `SCHEMA_MISMATCH`, `CONSTRAINT_VIOLATION`, `DB_BUSY`, `IO_FAILURE`, `INTERNAL`.
- For operator-driven task edits, return the resulting exact revision/next step; never silently override another writer.

## 9. Why a CLI first, not MCP first?

A terminal-capable agent executes compact plain-text commands directly (matching `src/cli.ts` — no default JSON or YAML):
```bash
meldrail task next T-42 --session S-1
meldrail message send --session S-1 --to S-2 --task T-42 --text "Implementation ready" --key k1
meldrail contract show T-42
```
Future `--format=json` is opt-in for integrations only. A future MCP adapter maps these actions to typed tools without changing the core.

## 10. Architecture review outcome

**Accepted (updated 2026-12-28, decisions D1–D8):**
- 2-repo topology: `agent-engine` (code + future adapter) separate from `~/.config/opencode` (live personal config); `agent-design` archived after migrating useful references.
- Two explicit task lanes (`patch` and `feature`) so small fixes do not run through unnecessary research/plan bureaucracy.
- CLI-first compact plain text (`--to` for target, `--session` / `MELDRAIL_SESSION` exclusively for caller), local SQLite/WAL, append-only events, immutable revisions, monotonic `lease_epoch`, single live role per `(task, session)`, persisted `machine-id`, and `git_common_dir` repository identity.
- Incremental vertical-slice migrations (never deploying all 29 target tables upfront).

**Unresolved, blocked from production release:**
- Final product and package name, domain/trademark clearance.
- Hard multi-user identity and secrets isolation (requires privileged daemon/OS boundaries).
- Cross-machine authenticated API (out of first release).
- Secure execution of untrusted repository tests (requires sandbox; first release accepts only trusted local repos).
- Supply-chain review of runtime dependencies and future native integrations.

Related documents: `DATA_MODEL.md`, `CLI_PROTOCOL.md`, `WORKFLOWS.md`, `SECURITY_RECOVERY.md`, `TRACEABILITY.md`, `ARCHITECTURE_REVIEW.md`, and `../db/schema-target.sql`.
