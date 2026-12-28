# Meldrail architecture audit — bottom-up and top-down passes

Date: 2026-12-28. Prepared from the proposed SQL, domain/CLI contracts, failure matrix and Git-based workflow. **This is an engineering review, not a claim of formal proof or production certification.**

## Top-down: user goal → system → concrete action

| User outcome | End-to-end path | Primary failure/guard |
|---|---|---|
| Open a repo without moving it | CLI project add → project ID + host binding → DB | missing/invalid Git, duplicate path |
| Agent finds its next step in minimal context | CLI next → assignment/role → stage-specific action → compact lines | no assignment, stale lease, blocked dependency |
| Agents message one another | CLI message send → DB + delivery → inbox → ack | duplicate send, offline reader, ACK owner |
| Create complete requirements/checks without YAML | req/check add → draft CAS → seal → immutable contract | missing check coverage, unsafe argv, stale draft |
| Submit a plan for independent review | plan step add → plan submit → immutable artifact → message | incomplete plan, stale contract, same agent review |
| Builder implements exactly the approved plan | approved plan → builder assignment → Git commit → work artifact | stale plan, dirty repo, changed contract |
| Judge refuses fake completion | check runs on captured snapshot + evidence → independent review | missing tests, stale snapshot, self-review |
| Task becomes done only after proof | review approve + checks + policy → verified; operator deliver | direct builder done forbidden |
| Every action explainable after crash | events + immutable artifacts + idempotency + leases | commit/print split, process crash |
| Dashboard later without porting logic | app services typed TS DTOs → future adapter | CLI-specific business logic in core |

All outcomes map to the domain model. The initial code written before architecture review does **not** satisfy this model; it must be replaced.

## Bottom-up: field ownership and database integrity

1. Opaque IDs and revision counters are generated solely by application services; SQLite uniqueness and FK guards reject duplicates/missing parents.
2. `projects` owns identity; `repository_bindings` owns local paths; a moved repo changes binding, not project ID.
3. `agents` own provider/model identity. `sessions` own one incarnation. `assignments` own task role, lease and epoch.
4. `drafts` own partial, bounded editable input; sealed contracts/artifacts are immutable and can be reproduced.
5. `tasks` own current pointers and stage; `contracts` own requirements/checks; `artifacts` own plan and work versions.
6. `snapshots` own commit/tree/environment context; `check_runs` own actual execution result; `reviews` own subjective verdict.
7. `messages` own content and `message_deliveries` own at-least-once reception/ACK. A read cannot delete.
8. `events` own audit order; `idempotency_records` own retry output; `outbox` owns later external notification.
9. `objects` own large byte blobs; DB only owns metadata and references, not megabyte logs.
10. `delivery_records` own operator-confirmed handoff/merge/deploy, distinct from verified.

Schema audit: executable SQLite DDL and 35 synthetic integrity/adversarial checks pass. Additional invariants still depend on application code and property tests.

## Contradictions discovered and design resolutions

| ID | Discovery | Decision |
|---|---|---|
| G-01 | Initial scaffold permanently assigns roles to agents | Replace with scoped assignments and sessions |
| G-02 | Initial scaffold allowed review based on mutable HEAD | Immutable artifact/snapshot/evidence references |
| G-03 | CLI default JSON would waste model context | Compact line protocol; JSON opt-in for integrations only |
| G-04 | CLI-only approach cannot wake idle OpenCode sessions | Durable polling inbox in v0; native plugin later |
| G-05 | Plan/contract incremental commands lacked draft storage | Added `drafts` table, CAS version, seal semantics |
| G-06 | Basic foreign keys allowed cross-project/contract references | Added cross-scope SQL triggers and adversarial tests |
| G-07 | Same agent could review using another session | Independent agent identity check (not only session inequality) |
| G-08 | Check result could be marked passed without termination | Terminal check-run status requires finished time and exit code |
| G-09 | Acceptance stdout may leak secrets | Bound, redact and restrict evidence; trusted repos only |
| G-10 | Running check and DB transaction could overlap | Reservation/external execution/commit sequence, no long SQL locks |
| G-11 | Git path on Y: is not a safe location for server SQLite | Linux local DB; Windows SSH/remote adapter only |
| G-12 | Initial project schema drifted from spec | Full target DDL separate from incremental real migrations |
| G-13 | Console output could contain long logs | Default ≤4 lines; evidence by explicit reference |
| G-14 | Same-user CLI sessions can be impersonated | Explicit cooperative trust limitation; future protected daemon |
| G-15 | Repeated automatic actions could duplicate side effects | Bounded retries; idempotency receipts; no implicit non-idempotent retry |
| G-16 | Rust/Go vs TypeScript decision changed | TypeScript+Bun consistent with native OpenCode plugin and dashboard |

## Explicit v0.1 scope freeze — first implementation

**Include** a smallest complete CLI foundation:
- `init`, `doctor`, `version`
- `project add/list/show`
- `agent register/list`
- `session start/status`
- `task new/list/show/next`
- `task assign/claim`
- `message send`, `inbox`, `inbox ack`
- Atomic audit events, idempotent message sends, cooperative role/assignment ownership.
- Strict typecheck, type-aware lint, format checks and tests.
- A synthetic two-agent end-to-end demonstration with no real user project modifications.

**Exclude from first implementation but retain in target design:** contract and plan editing/review, execution of acceptance commands, worktree management, real verification/delivery, crash-resumable check runner, MCP plugin, dashboard and remote API. These are further vertical slices and must not be claimed as implemented.

## Required v0.1 schema slice

The first production migration should include only: `installation`, `schema_migrations`, `projects`, `repository_bindings`, `agents`, `sessions`, `tasks`, `assignments`, `messages`, `message_deliveries`, `events`. Add `idempotency_records` if operation-level retries need them beyond the message unique index.

No contract/artifact/check tables until their complete command flow and invariants are implemented; the target 29-table schema stays a review document, not automatically migrated.

## Release decision matrix

| Gate | Design status | v0.1 implementation status |
|---|---|---|
| CLI-first compact protocol | Defined | Not yet built |
| Project path/ID separation | Defined | Not yet built |
| Role assignment versus agent ID | Defined | Not yet built |
| Durable messaging and ACK | Defined | Not yet built |
| Versioned mutations | Defined | Not yet built |
| Cross-scope relational constraints | Schema tests passing | Target schema only |
| Strict Bun type and lint gates | Verified available in Bun 1.5 | Scaffold fails missing type declarations |
| Trust boundary honest | Defined | Must be documented in README |
| Crash/retry behavior | Defined | Needs tests |
| CI/release command | Defined | Needs real test evidence |

**Decision:** Begin only the v0.1 CLI foundation after this architecture review. A release must not be announced until the actual executable passes its tests. Every later slice gets its own acceptance checklist and independent review.

## Remaining risks

- No proof that arbitrary malicious same-user agents cannot bypass the CLI (out of scope until daemon/sandbox).
- Full SQL target not fully exercised under realistic concurrency or fuzzing (do not deploy as-is).
- Brand/package name needs clearance before external publication.
- Automated Git checks on an untrusted repo are not safe without isolation.
- Review quality is a human/model judgement; deterministic gates cannot guarantee semantic correctness.
- OpenCode v2 native plugin compatibility has not yet been tested; CLI cannot automatically wake existing sessions.
- Model-context savings are hypothesized, not yet benchmarked against original YAML workflow.

Design improvements after v0.1 should be driven by measured failures, not speculative microframeworks.
