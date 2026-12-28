# Meldrail requirement traceability + architecture audit checklist

Date: 2026-12-28. **Draft.** Authoritative architecture, DDL, CLI and state machines are cross-referenced below. No release until every requirement has an observable acceptance check. Green checks mean *design representation*, not implementation success.

## Product requirements → mechanism → tests

| Req | User need | Design element | Test family |
|---|---|---|---|
| REQ-01 | CLI usable by all terminal-capable agents | `CLI_PROTOCOL.md` compact command grammar | T-CLI-01..12 |
| REQ-02 | Minimal agent context | bounded default output, `task next`, targeted `show` | T-CLI-13..17 |
| REQ-03 | Projects in existing Git locations | projects + repository_bindings | T-PROJ-01..08 |
| REQ-04 | Task contract inputs without YAML | editable drafts + immutable contracts | T-CONTRACT-01..14 |
| REQ-05 | Requirements mapped to checks | requirements/checks/check_requirements | T-CONTRACT-15..20 |
| REQ-06 | Explorer/planner/builder/judge roles | assignments per task; session identity | T-ASSIGN-01..18 |
| REQ-07 | Direct messages between agents | messages + delivery receipts, inbox/ack | T-MSG-01..22 |
| REQ-08 | No lost or duplicated work | transactions, versions, idempotency, leases | T-CONC-01..20 |
| REQ-09 | Explicit plan review | plan artifact + judge verdict and findings | T-PLAN-01..19 |
| REQ-10 | Code author cannot self-approve | artifact author→agent and reviewer→agent policy | T-REVIEW-01..14 |
| REQ-11 | Judge checks actual committed code | Git snapshot+work artifact+check_runs | T-GIT-01..18 |
| REQ-12 | Engine gates task completion | state machine, required checks, policy | T-STATE-01..28 |
| REQ-13 | Proof survives session crashes | evidence store, append-only event journal | T-REC-01..20 |
| REQ-14 | Handle network and agent failure | message retries, leases, dead-letter | T-REC-21..32 |
| REQ-15 | Avoid Git interference | no auto-reset/push, isolated worktree option | T-GIT-19..26 |
| REQ-16 | Bun 1.5 strict types and style | bun check/lint/fmt/test gates | T-QUALITY-01..07 |
| REQ-17 | Can add dashboard without rewrite | independent domain services, shared TS DTOs | T-ARCH-01..08 |
| REQ-18 | No hidden permissions claim | explicit cooperative trust boundary | T-SEC-01..18 |
| REQ-19 | Windows+Linux experience | SSH command path, machine bindings | T-PORT-01..12 |
| REQ-20 | User controls release/cancellation | operator-only delivery/cancel/pause | T-OPER-01..13 |

## End-to-end acceptance scenarios

**E2E-01 Happy path:** init → project add → register 4 agents → open sessions → task create → requirements + checks → contract seal → explore+research → plan draft+submit → judge approves → builder changes code in test repo+commits → check runner passes in isolated snapshot → judge independent review → verified → operator delivery. Every step returns one compact response; every persisted mutation creates one event.

**E2E-02 Reject/repair:** judge rejects plan with finding; task returns to planning, new revision; judge approves; build check fails; builder repairs and commits new snapshot; check passes; judge rejects for semantic error; builder fixes and resubmits; final judge approves; no prior approval/check is misapplied.

**E2E-03 Concurrency:** two separate CLI processes claim same task/role concurrently; exactly one active assignment. Two plan submissions with same expected version: exactly one accepted. Duplicate message sends with same idempotency key: exactly one stored durable delivery.

**E2E-04 Crash recovery:** kill process (a) after output file flush (b) after database commit but before printing (c) while check runs (d) mid-inbox lease; verify no false success, no lost deliverable, no double-apply and consistent events.

**E2E-05 Stale snapshot:** commit A passes checks; commit B changes tracked code; old work review approval is blocked. A dirty untracked file before work submit is blocked. Newly generated ignored files from tests don't change canonical proof; runner always uses fresh worktree.

**E2E-06 Session renewal:** builder session crashes, lease expires; new session/assignment resumes, old session cannot submit even with old task version.

**E2E-07 Contract revision:** while building on contract R1, operator revises R2. Old plan/work approvals and checks fail closed; new plan required.

**E2E-08 Long/noisy logs:** acceptance runner emits 1,000,000 lines or secrets; default CLI response stays ≤4 lines and does not reveal secret-looking values; evidence size caps are enforced.

**E2E-09 Partial machine failure:** disk fills, SQLite busy, evidence store missing, Git invalid, expired lease; each action returns classified error without partial commit.

**E2E-10 Windows agent through SSH:** Windows terminal executes CLI on Linux over verified SSH, accesses same task state; SQLite file is never opened via Y: SMB; no local-path assumption leaks into Git commands.

## Property and invariant tests

- For every stage, generate all operations. Every disallowed edge returns failure, and database snapshot remains unchanged except explicit rejected-command security audits if policy requires.
- For every immutable table, UPDATE and DELETE attempts fail at the SQL level.
- For every foreign-key relationship, missing parent insertion fails.
- For every scoped relationship, intentionally cross-connect tasks/projects/contracts; app must refuse, and DB constraint/trigger should refuse where feasible.
- Generate dependency DAGs of up to N tasks; adding a back edge must fail, inserting legal independent edges must pass.
- For every revision, attempt stale expected-version mutation; must be rejected with correct current version.
- Replay idempotent operations N times and compare DB state/events: exactly one accepted effect.
- Every successful state mutation must have one matching event and durable outbox/notification where specified.
- For every approved review, verify `artifact.digest`, `artifact.author.agent_id != reviewer.agent_id`, active contract/plan and same Git snapshot.
- For every `verified` task, verify all mandatory acceptance checks passed on that exact snapshot with the current policy.
- A rejected task cannot become `verified` by reusing an old review.
- Close/revoke sessions and assignments under random message/check activity; no stale holder writes.
- Inject process terminations at database and filesystem boundaries; replay must be safe.
- Query output for secrets/overlong lines; default `next`, inbox, status must fit budgets.
- Fuzz all CLI arguments and Unicode/path inputs; parser must not panic, silently truncate identifiers, or shell-evaluate data.
- Verify UTC times and opaque IDs don't depend on local clocks for ordering; use DB integer sequence as authoritative order.
- Vary Git SHA-1 vs SHA-256 repositories, symlinks, submodules, detached HEAD, large trees, rename of repository and cross-host path differences.
- Crash during SQLite backup and migration; no database state is ambiguously migrated.

## Precise "ready to start coding" criteria

Architecture design review must demonstrate:
1. Every CLI command declares required+optional flags, actor capability, guard, transaction side effects and exact compact success/error output.
2. Every state transition has explicit error paths.
3. Every persistent field has an owner and lifecycle.
4. No circular dependency between service modules; no CLI parser in core.
5. No path permits self-review, stale verification or direct "done" from builder.
6. Documented security boundary is accurate (cooperative local CLI, not sandbox).
7. Storage backup, restore, migration, crash and concurrency procedures are specified.
8. All remaining open issues are recorded; **no known P0/P1 gap may be disguised as complete**.

## Implementation release gates

On Bun 1.5, each milestone MUST run:
```sh
~/.bun/bin/bun check --no-script
~/.bun/bin/bun lint --no-script --type-aware --max-warnings 0 src tests
~/.bun/bin/bun fmt --check src tests
~/.bun/bin/bun test
python3 tests/schema_audit.py
~/.bun/bin/bun run build
bash tests/cli_smoke.sh
```
Also execute schema `PRAGMA foreign_key_check` and `PRAGMA integrity_check`, and end-to-end CLI tests from a temporary test repo.

Each release candidate requires fresh evidence of Git state, exact command, exit code, duration, platform/version, number of tests, and artifact SHA-256. An informational report without successful executable checks is not a release.

## Performance and context efficiency budgets (hypotheses, verify later)

- `task next`: ≤4 lines, normally ≤300 bytes; no raw logs.
- `message send`: 1 line.
- `inbox`: default max 5 messages, opt-in max 20.
- No need for the AI to retain YAML schema instructions between calls.
- CLI startup + SQLite simple task query target <100 ms on Linux SSD after warmup; measured later.
- RAM target <50 MiB idle for a persistent future daemon; **not** a blocker for CLI-first architecture.
- No external network for local CLI operations by default.
- Agent collaboration benchmark must compare workflow cost, tokens, quality and repeated corrections versus existing OpenCode workflow; success is not guaranteed by adopting this architecture.

## Gaps found during reverse trace (must fix before shipping)

| Gap | Severity | Resolution |
|---|---|---|
| Initial scaffold has global role per agent | Resolved (v0.1) | Replaced by task-scoped assignments and sessions |
| Initial scaffold lacks project/session identity | Resolved (v0.1) | Implemented in migration 1 (`src/migrations.ts`) |
| Initial scaffold has no real CLI and cannot typecheck | Resolved (v0.1) | Compiled CLI + Bun 1.5 checks passing |
| Target DDL lacks mutable draft storage for incremental commands | Resolved (design) | Target DDL includes `drafts`; v0.2 uses typed contract draft tables |
| Some target SQL FKs permit cross-contract references | High | Add composite FKs/SQL triggers + app checks + adversarial tests |
| Check execution has no sandbox | High, for untrusted use | Restrict v0 to trusted repos; no security claim |
| Same OS account can spoof any CLI session | High, for hostile use | Explicit v0 limitation; daemon OS isolation later |
| Acceptance commands could be modified inside repo | High | Store immutable check commands, fresh checkout, protected test reference/independent reviewer |
| No direct automatic wake-up with CLI alone | Expected limitation | Judge polls inbox; future OpenCode plugin |
| Requiring standalone Git commit may affect user workflow | Medium | Document and consider isolated task worktrees by default |
| Lack of credential redaction in arbitrary stdout | High | Bound evidence, process allowlist, redact known patterns, warn operator |
| Repo SHA-256 and long paths not fully tested | Medium | Test matrix before stable release |
| No fallback for DB migration and file-store crash | High | Implement consistent backup/recovery |
| Product name only partially checked | Medium | Trademark/domain clearance before publication |

## Decision log and review audit

- DEC-01: TypeScript+Bun, one language for native OpenCode and future dashboard.
- DEC-02: CLI first; optional MCP/HTTP adapters later.
- DEC-03: Small plain-text summaries by default, not JSON outputs.
- DEC-04: SQLite WAL on Linux local disk; Windows via SSH command, not SMB DB writes.
- DEC-05: Stable project identity separate from machine-specific Git repo path.
- DEC-06: Task-scoped assignments/leases, not fixed agent roles.
- DEC-07: Immutable contracts/plans/work/reviews and exact Git snapshot evidence.
- DEC-08: Operator-controlled final delivery.
- DEC-09: Cooperative local trust only until a protected daemon/sandbox exists.
- DEC-10: Do not import or modify live OpenCode config until integration passes tests.
- DEC-11: Product name "Meldrail" is provisional, not trademark-checked.
- DEC-12: Build vertical slices only after design-level test assertions are concrete.
