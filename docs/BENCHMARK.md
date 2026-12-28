# Meldrail Benchmark (Reproducible Measurement)

Last run: `2026-12-28T04:28:36.779Z` using `dist/meldrail` (`compiled`) on `linux/x64` with **Bun 1.5.0** (SQLite WAL on local Linux disk).

## 1. Reproducible command

```sh
~/.bun/bin/bun run build
~/.bun/bin/bun run scripts/benchmark.ts
# Optional flags:
# ~/.bun/bin/bun run scripts/benchmark.ts --json
# ~/.bun/bin/bun run scripts/benchmark.ts --write-doc
```

## 2. Methodology & token estimation

- **Token formula:** `est_tokens = Math.ceil(bytes / 4) for UTF-8 bytes (and Math.ceil(chars / 4) reported where distinct; ASCII CLI output has bytes === chars)`.
- **Baseline (read-only):** Reads `~/Projects/agent-design/task/*.yaml`, `~/Projects/agent-design/task/*.md`, and `~/.config/opencode/agents/{orchestrator,explorer,planner,builder,judge}.md` without modifying them or reading `service.json`/`cli.json`.
- **Meldrail live run:** Spawns the compiled `dist/meldrail` binary in an isolated temp `MELDRAIL_HOME` and fresh temp Git repository covering (a) full patch-lane lifecycle, (b) full feature-lane lifecycle with plan rejection + work rejection + finding resolution + repair, (c) 7 adversarial defect-gate tests, and (d) cold + 14 warm latency iterations per command.

## 3. Side-by-side comparison: Baseline YAML vs Meldrail CLI

| Metric | Baseline YAML (`agent-design`) | Meldrail Patch Lane | Meldrail Feature Lane (incl. 2 rejections) |
|---|---:|---:|---:|
| Coordination payload bytes | 112,523 B (7 core YAMLs) / 364,419 B (all task files) | 1,926 B (98.3% smaller vs 7-YAML) | 3,974 B (96.5% smaller vs 7-YAML) |
| Estimated payload tokens (`bytes/4`) | ~28,131 tok (core) / ~91,105 tok (all) | ~482 tok (22 CLI calls) | ~994 tok (38 CLI calls) |
| Prompt schema overhead (`evolve/handoff@1`) | 10,562 B (~2641 tok across 5 agent prompts; 37,337 B total) | 0 B YAML schema in CLI responses | 0 B YAML schema in CLI responses |
| `task next` max output | n/a (agents read full `contract.yaml` + YAML handoffs) | 4 lines / 290 B | 4 lines / 335 B |
| End-to-end CLI wall time | n/a (manual/LLM file writes) | 709.9 ms | 1263.9 ms |
| Enforced defect-gate rejection rate | 0% DB/engine gates (advisory YAML) | 8/8 (100%) | 8/8 (100%) |

### Baseline artifact breakdown (`~/Projects/agent-design/task/`)

| Artifact | Bytes | Lines | Est. tokens (`bytes/4`) |
|---|---:|---:|---:|
| `contract.yaml` | 3,240 | 68 | ~810 |
| `explorer.yaml` | 35,940 | 659 | ~8,985 |
| `plan.yaml` | 42,467 | 624 | ~10,617 |
| `risks.yaml` | 14,001 | 240 | ~3,501 |
| `review-plan.yaml` | 5,627 | 101 | ~1,407 |
| `build-report.yaml` | 4,910 | 119 | ~1,228 |
| `review-work.yaml` | 6,338 | 120 | ~1,585 |
| **Core 7-YAML subtotal** | **112,523** | **1931** | **~28,131** |
| All `task/*.yaml` + `task/*.md` (20 files) | 364,419 | — | ~91,105 |

### Baseline OpenCode agent prompts (`~/.config/opencode/agents/`)

| File | Bytes | Lines | Est. tokens (`bytes/4`) |
|---|---:|---:|---:|
| `orchestrator.md` | 14,438 | 247 | ~3,610 |
| `explorer.md` | 4,614 | 85 | ~1,154 |
| `planner.md` | 5,525 | 88 | ~1,382 |
| `builder.md` | 6,162 | 107 | ~1,541 |
| `judge.md` | 6,598 | 105 | ~1,650 |
| **5 agent prompts total** | **37,337** | — | **~9,335** |
| Embedded `evolve/handoff@1` schema instructions | 10,562 | 132 | ~2,641 |

## 4. Per-command latency (compiled CLI)

| Command | Cold (ms) | Warm median (ms) | Warm p95 (ms) | Warm max (ms) | Output bytes |
|---|---:|---:|---:|---:|---:|
| `meldrail version` | 18.3 | 21.3 | 23.8 | 23.8 | 24 B |
| `meldrail task show` | 25.5 | 23.0 | 26.2 | 26.2 | 150 B |
| `meldrail task next` | 24.4 | 24.4 | 27.1 | 27.1 | 101 B |
| `meldrail inbox` | 21.7 | 23.3 | 26.2 | 26.2 | 11 B |
| `meldrail doctor` | 30.3 | 29.0 | 31.1 | 31.1 | 74 B |

## 5. Enforced adversarial defect gates

Result: **8/8 (100%)** invalid mutations blocked cleanly with nonzero exit codes and zero partial writes.

| Adversarial check | Expected code | Result | Exit | CLI response |
|---|---|---|---:|---|
| wrong stage (work submit in draft) | `WRONG_STAGE` | BLOCKED | 4 | `ERR WRONG_STAGE Cannot submit work in stage draft` |
| unaddressed mandatory req on plan submit | `INVALID_INPUT` | BLOCKED | 2 | `ERR INVALID_INPUT Mandatory contract requirements not covered by plan: REQ-A2` |
| dirty repo work submit | `INVALID_INPUT` | BLOCKED | 2 | `ERR INVALID_INPUT Git working tree is dirty; commit or remove uncommitted/untracked changes` |
| missing checks before review approve (verifying) | `WRONG_STAGE` | BLOCKED | 4 | `ERR WRONG_STAGE Cannot approve work in stage verifying` |
| open blocker finding blocks approve (MISSING_EVIDENCE) | `MISSING_EVIDENCE` | BLOCKED | 4 | `ERR MISSING_EVIDENCE Cannot approve with 1 open blocker/major staged finding(s); use 'review reject'` |
| self-review same agent_id (different session) | `ROLE_DENIED` | BLOCKED | 6 | `ERR ROLE_DENIED Reviewer agent must be distinct from artifact author agent` |
| stale snapshot on review approve | `STALE_SNAPSHOT` | BLOCKED | 5 | `ERR STALE_SNAPSHOT Repository HEAD (c682178665cd4e4e250de33ef749f2422d1c9557) no longer matches snapshot fe5cadc5398147d3a5502b573b3cd0b47aeed366` |
| concurrent task assign race (2 processes) | `VERSION_CONFLICT|ROLE_TAKEN` | BLOCKED | 5 | `winners=1; loser=ERR VERSION_CONFLICT task=T-e127ae36955ab12cf0f1 expected=0 actual=1` |

## 6. Documented baseline failures vs Meldrail guarantees

- review-plan.yaml passed (verdict: pass) with 4 open findings including FIND-3 (weak keyword-grep ACC-4/ACC-5) and FIND-4 (grep -c >= 0 tautology).
- review-work.yaml passed (verdict: pass) with 4 open minor findings (stale journal commit hashes, PLAN-5 prose cap drift 30L/1500B vs 70L/8000B, unresolved CHECK-3 tautology) and no mandatory resolution gate.
- memory-curation.md recorded 27 rows with unredacted secrets/tokens/passwords in legacy unshaped memory exports.
- YAML-on-disk coordination has no optimistic version lock, no DB-enforced author!=reviewer agent_id check, no clean-Git snapshot binding, and no detached-worktree check isolation.

## 7. Honest limitations

- **Synthetic repo & commands:** The live workflows run inside a temporary Git repository with lightweight check commands (`grep`), so check execution time reflects Meldrail + Git worktree overhead rather than heavy project test suites.
- **CLI micro-latency vs LLM multi-turn token cost:** This benchmark measures exact CLI response bytes/tokens and deterministic state-gate enforcement, not live multi-turn LLM reasoning token spend across external model APIs.
- **Token count approximation:** Exact provider tokenizer counts vary by model family; `Math.ceil(bytes / 4)` is used consistently as an explicit estimator for both baseline YAML/Markdown and Meldrail ASCII plain-text outputs.
- **Cooperative local trust:** As documented in `README.md` and `docs/SECURITY_RECOVERY.md`, same-user OS processes share SQLite access until a protected daemon/sandbox exists.
