# Meldrail requirement traceability + architecture audit checklist

Date: 2026-12-28. **Updated for Migrations 1–3 + OpenCode V2 Adapter + M5 Benchmark.**
Executable checks live in `tests/*.test.ts`, `tests/cli_smoke.sh`, `tests/schema_audit.py`, and `scripts/benchmark.ts`. Features marked **Deferred** below are explicitly not implemented yet.

## Product requirements → mechanism → implementation status & tests

| Req | User need | Implemented mechanism | Status | Test coverage |
|---|---|---|---|---|
| REQ-01 | CLI usable by all terminal-capable agents | `src/cli.ts` compact flag/argv grammar, `dist/meldrail` compiled binary | **Implemented** | `tests/engine.test.ts`, `tests/cli_smoke.sh` |
| REQ-02 | Minimal agent context | `<=4`-line `task next`, 1-line writes, bounded `inbox`, `objects/` excerpting | **Implemented** | `tests/engine.test.ts`, `tests/feature_lane.test.ts`, `scripts/benchmark.ts` |
| REQ-03 | Projects in existing Git locations | `projects` + `repository_bindings` via `--git-common-dir` + `machine-id` | **Implemented** | `tests/engine.test.ts`, `tests/patch_lane.test.ts` |
| REQ-04 | Task contract inputs without YAML | `contract_drafts`, `contract start/req/check/seal/show`, `--revise` | **Implemented** | `tests/engine.test.ts`, `tests/feature_lane.test.ts` |
| REQ-05 | Requirements mapped to checks | `requirements`, `acceptance_checks`, `check_requirements` (same-contract FK) | **Implemented** | `tests/engine.test.ts`, `tests/schema_audit.py` |
| REQ-06 | Explorer/planner/builder/judge roles | Task-scoped `assignments`, `lease_epoch`, `sessions`, role fencing | **Implemented** | `tests/engine.test.ts`, `tests/feature_lane.test.ts` |
| REQ-07 | Direct messages between agents | `messages` + `message_deliveries`, `inbox/show/ack`, cursor pagination | **Implemented** | `tests/engine.test.ts`, `tests/cli_smoke.sh` |
| REQ-08 | No lost or duplicated work | `BEGIN IMMEDIATE`, optimistic `version`, `idempotency_records`, `lease_epoch` | **Implemented** | `tests/engine.test.ts`, `tests/recovery.test.ts`, `tests/cli_smoke.sh` |
| REQ-09 | Explicit plan review | `plan_drafts`, immutable `artifacts` (`plan`), `plan submit` req coverage, `reviews` | **Implemented** | `tests/feature_lane.test.ts` |
| REQ-10 | Code author cannot self-approve | `author.agent_id != reviewer.agent_id` in engine + `guard_review_scope` SQL trigger | **Implemented** | `tests/patch_lane.test.ts`, `tests/feature_lane.test.ts`, `scripts/benchmark.ts` |
| REQ-11 | Judge checks actual committed code | `snapshots` (commit/tree/status SHA-256) + detached-worktree `check_runs` | **Implemented** | `tests/patch_lane.test.ts` |
| REQ-12 | Engine gates task completion | Stage machine + mandatory checks + `finding_resolutions` (`policies` table deferred) | **Implemented (core)** | `tests/patch_lane.test.ts`, `tests/feature_lane.test.ts` |
| REQ-13 | Proof survives session crashes | `objects/` SHA-256 store, append-only `events`, `check recover`, `backup`/`restore`/`doctor` | **Implemented** | `tests/recovery.test.ts`, `tests/cli_smoke.sh` |
| REQ-14 | Handle network and agent failure | Idempotent replays, assignment lease expiry/revoke, stale `check_runs` recovery (`outbox` deferred) | **Partial** | `tests/engine.test.ts`, `tests/recovery.test.ts` |
| REQ-15 | Avoid Git interference | Argv-only `git`, no auto-reset/push, detached clean temp worktrees | **Implemented** | `tests/patch_lane.test.ts` |
| REQ-16 | Bun 1.5 strict types and style | `bun check`, `bun lint --type-aware --max-warnings 0`, `bun fmt --check`, `bun test` | **Implemented** | CI / local gate commands |
| REQ-17 | Can add adapters without rewrite | Core services in `src/*.ts` independent of `src/cli.ts`; `adapters/opencode/` V2 plugin verified | **Implemented** | `tests/opencode_adapter.test.ts` |
| REQ-18 | No hidden permissions claim | Explicit cooperative local-user trust boundary documented | **Implemented** | `README.md`, `docs/SECURITY_RECOVERY.md` |
| REQ-19 | Windows+Linux experience | Linux local SQLite WAL + `machine-id` bindings; live Windows SSH matrix not yet run | **Partial** | Linux tested; Windows SSH pending |
| REQ-20 | User controls release/cancellation | Operator-only `task deliver`, `task cancel`, `task pause`/`resume`, `task revoke` | **Implemented** | `tests/engine.test.ts`, `tests/patch_lane.test.ts`, `tests/feature_lane.test.ts` |

## End-to-end acceptance scenarios

- **E2E-01 Happy path (patch & feature):** Implemented and passing via `tests/patch_lane.test.ts`, `tests/feature_lane.test.ts`, `tests/cli_smoke.sh`, and `scripts/benchmark.ts`.
- **E2E-02 Reject/repair:** Implemented and passing (both plan rejection/repair and check failure/work rejection/finding resolution loops) in `tests/feature_lane.test.ts`, `tests/cli_smoke.sh`, and `scripts/benchmark.ts`.
- **E2E-03 Concurrency:** Parallel `task assign` race and duplicate `message send` idempotency verified in `tests/cli_smoke.sh` and `scripts/benchmark.ts`.
- **E2E-04 Crash recovery:** Stale running checks (`RUNNER_CRASH` recovery), `VACUUM INTO` `backup`, `restore --force` (WAL/SHM cleanup + object/DB integrity checks), and `doctor` verified in `tests/recovery.test.ts` and `tests/cli_smoke.sh`.
- **E2E-05 Stale snapshot & dirty tree:** Verified in `tests/patch_lane.test.ts` and `scripts/benchmark.ts` (dirty untracked file blocked, post-check commit triggers `ERR STALE_SNAPSHOT`, linked worktrees supported).
- **E2E-06 Session renewal / revocation:** Verified in `tests/engine.test.ts` and `tests/patch_lane.test.ts` (`lease_epoch` fencing, `task revoke`, Tx B stale epoch discard).
- **E2E-07 Contract revision:** Verified in `tests/feature_lane.test.ts` (`contract start --revise` + `seal` rev>=2 invalidates prior plan/work, abandons active drafts, cancels live check runs).
- **E2E-08 Long/noisy logs & secret redaction:** Verified in `tests/recovery.test.ts`, `tests/patch_lane.test.ts`, and `tests/opencode_adapter.test.ts` (env allowlist stripping, 1/3+2/3 truncation, secret redaction before spill/storage).
- **E2E-09 Partial machine failure / corruption:** Tampered/missing objects, tampered DB, missing repo paths, and `check recover` verified in `tests/recovery.test.ts`.
- **E2E-10 Windows agent through SSH:** Design documented (`machine-id` per host binding); live Windows-to-Linux SSH test run remains open.

## Release gates (Bun 1.5)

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

## Performance and context efficiency budgets (measured in `docs/BENCHMARK.md`)

- `task next`: `<=4` lines, measured max **290 B** (patch) / **335 B** (feature across all stages).
- `message send`: `1` line.
- `inbox`: default max 5 messages, opt-in max 20.
- Warm CLI latency (`dist/meldrail` on Linux local disk): **21–29 ms** median (`version` 21.3 ms, `task next` 24.4 ms, `doctor` 29.0 ms), well under the `<100 ms` budget.
- Coordination payload vs baseline 7-YAML set (`112,523 B`): **1,926 B** (`98.3%` smaller) for patch lane; **3,974 B** (`96.5%` smaller) for full feature lane with two rejection cycles.
- Adversarial defect rejection rate: **8/8 (100%)** blocked.
- Daemon RAM `<50 MiB`: deferred (no persistent daemon in CLI-first release).

## Gap register (status after Migrations 1–3)

| Gap | Severity | Status / Resolution |
|---|---|---|
| Global role per agent / missing project & session identity | Resolved (M1) | Replaced by task-scoped assignments, projects, bindings, and sessions in `src/migrations.ts` |
| Cross-contract / cross-task / self-review SQL constraints | Resolved (M2–M3) | Composite FKs + SQLite scope/immutability triggers (`guard_review_scope`, `guard_check_run_scope`, `guard_resolution_scope`, etc.) + `tests/schema_audit.py` |
| Backup, restore, and DB/object integrity diagnostics | Resolved (M3) | `backup`, `restore --force`, `doctor`, `check recover` implemented and tested in `tests/recovery.test.ts` |
| Secret redaction & bounded output in checks / adapter | Resolved (M3–M4) | Env allowlist + secret pattern redaction + head/tail truncation + `0700`/`0600` spill/object perms |
| OpenCode live plugin wake-up | Resolved (M4) | Isolated OpenCode v2.6.7 `adapters/opencode/` V2 plugin verified; live `~/.config/opencode` untouched |
| Product name clearance | Shortlisted (M5) | 6-candidate shortlist (`taut`, `kord`, `vow`, `weld`, `keel`, `cask`) collision-checked in `docs/CLI_NAMING.md`; trademark search & final rename pending user approval |
| Check execution OS sandbox / same-OS-account spoofing | High (deferred) | Cooperative local-user trust boundary documented; untrusted repos / OS isolation require future daemon/sandbox |
| Deferred tables (`task_dependencies`, `outbox`, `policies`) | Medium (deferred) | Intentionally deferred from Migrations 1–3 to avoid unused schema overhead |
| Git SHA-256 & live Windows SSH test matrix | Medium (open) | Schema supports `sha256` OIDs; live SHA-256 repo + Windows SSH run not yet executed |

## Decision log (summary)

- DEC-01..DEC-12 remain active: Bun 1.5 + TypeScript CLI-first core, SQLite WAL on local Linux disk, compact plain-text outputs, task-scoped assignments, immutable contracts/artifacts/reviews/snapshots, operator-only delivery, cooperative local trust boundary, and isolated OpenCode testing until user approves live wiring or final rename.
