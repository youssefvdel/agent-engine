# Meldrail target relational model (design, not deployed)

**Date:** 2026-12-28. Full SQLite DDL: `../db/schema-target.sql`. **29 application tables**, with SQLite-owned `sqlite_sequence` as an additional internal table. All times in UTC ISO-8601 text, all generated public IDs opaque prefixed strings, all hashes lowercase hexadecimal SHA-256 unless Git OIDs. Rows in immutable tables must be append-only; current pointers are maintained on `tasks`.

**IMPORTANT:** This is the *full target domain model*, **not** a mandate to implement 29 tables in milestone 1. Phase 1 must only migrate the smallest coherent subset. The target schema needs additional scope triggers and domain tests before becoming executable production migrations.

## Entity-relationship diagram A: identities and projects

```mermaid
erDiagram
    projects ||--o{ repository_bindings : binds
    projects ||--o{ policies : configures
    projects ||--o{ tasks : contains
    agents ||--o{ sessions : runs
    sessions ||--o{ assignments : receives
    tasks ||--o{ assignments : offers
    tasks ||--o{ task_dependencies : depends
    tasks ||--o{ delivery_records : releases

    projects {
      text id PK
      text name
      text status
      text active_policy_id FK
      int version
    }
    repository_bindings {
      text id PK
      text project_id FK
      text machine_id
      text absolute_path
      text canonical_git_dir
    }
    agents {
      text id PK
      text display_name
      text provider
      text model
      int enabled
    }
    sessions {
      text id PK
      text agent_id FK
      text adapter
      text status
      text external_session_ref
    }
    assignments {
      text id PK
      text task_id FK
      text session_id FK
      text role
      text status
      int lease_epoch
      text lease_expires_at
    }
    tasks {
      text id PK
      text project_id FK
      text human_key UK
      text stage
      int version
      text current_contract_id FK
      text current_plan_id FK
      text current_work_id FK
    }
    task_dependencies {
      text task_id PK,FK
      text depends_on_task_id PK,FK
      text dependency_kind
    }
    policies {
      text id PK
      text project_id FK
      int revision
      text policy_json
    }
    delivery_records {
      text id PK
      text task_id FK
      text delivered_by_session_id FK
      text kind
    }
```

**Key design correction:** Roles attach to `assignments`, not `agents`. An agent is a model/tool identity; a session is one running incarnation; an assignment is task-scoped authority subject to a lease and fencing epoch.

## Entity-relationship diagram B: immutable work and verification

```mermaid
erDiagram
    tasks ||--o{ drafts : edits
    sessions ||--o{ drafts : owns
    tasks ||--o{ contracts : versions
    contracts ||--o{ requirements : defines
    contracts ||--o{ acceptance_checks : defines
    requirements ||--o{ check_requirements : covered
    acceptance_checks ||--o{ check_requirements : covers
    tasks ||--o{ artifacts : submits
    contracts ||--o{ artifacts : pins
    artifacts ||--o{ artifact_requirements : maps
    requirements ||--o{ artifact_requirements : addressed
    tasks ||--o{ snapshots : captures
    repository_bindings ||--o{ snapshots : resolves
    artifacts ||--o{ reviews : reviewed
    reviews ||--o{ findings : finds
    findings ||--o{ finding_resolutions : resolved
    artifacts ||--o{ finding_resolutions : explains
    acceptance_checks ||--o{ check_runs : runs
    snapshots ||--o{ check_runs : tested
    objects ||--o{ check_runs : logs

    drafts {
      text id PK
      text task_id FK
      text owner_session_id FK
      text kind
      text target_artifact_id FK
      int version
      json body_json
    }
    contracts {
      text id PK
      text task_id FK
      int revision
      text content_sha256
    }
    requirements {
      text id PK
      text contract_id FK
      text requirement_key UK
      text description
    }
    acceptance_checks {
      text id PK
      text contract_id FK
      text check_key UK
      json argv_json
      text cwd_relative
      int timeout_ms
    }
    check_requirements {
      text check_id PK,FK
      text requirement_id PK,FK
    }
    artifacts {
      text id PK
      text task_id FK
      text kind
      int revision
      text contract_id FK
      text plan_artifact_id FK
      text snapshot_id FK
      text body_sha256
    }
    artifact_requirements {
      text artifact_id PK,FK
      text requirement_id PK,FK
      text relation PK
    }
    snapshots {
      text id PK
      text task_id FK
      text commit_oid
      text tree_oid
      text git_status_sha256
    }
    reviews {
      text id PK
      text artifact_id FK
      text reviewer_session_id FK
      text verdict
      text artifact_sha256
    }
    findings {
      text id PK
      text review_id FK
      text severity
      text requirement_id FK
    }
    finding_resolutions {
      text finding_id PK,FK
      text resolving_artifact_id PK,FK
      text resolution
    }
    check_runs {
      text id PK
      text check_id FK
      text snapshot_id FK
      text status
      text stdout_sha256 FK
    }
    objects {
      text sha256 PK
      int byte_size
      text logical_relative_path UK
    }
```

Reviews and evidence bind to immutable artifact and snapshot IDs. Work approvals are not transferable to another Git commit, tree or contract revision.

## Entity-relationship diagram C: messages, events, recovery

```mermaid
erDiagram
    sessions ||--o{ messages : sends
    tasks o|--o{ messages : concerns
    messages ||--o{ message_deliveries : delivered
    sessions ||--o{ message_deliveries : receives
    tasks o|--o{ events : records
    events ||--o{ outbox : publishes
    sessions ||--o{ idempotency_records : owns

    messages {
      int id PK
      text sender_session_id FK
      text task_id FK
      text kind
      text body
      text idempotency_key UK
    }
    message_deliveries {
      int id PK
      int message_id FK
      text target_session_id FK
      text status
      int lease_epoch
      text acknowledged_at
    }
    events {
      int seq PK
      text task_id FK
      text actor_session_id FK
      text type
      text correlation_id
      json payload_json
    }
    outbox {
      int id PK
      int event_seq FK
      text channel
      int attempts
      text delivered_at
    }
    idempotency_records {
      text session_id PK,FK
      text operation PK
      text idempotency_key PK
      text input_sha256
    }
```

Messages and delivery receipts are separated: reading does not remove an item, duplicate deliveries are harmless, and explicit acknowledgement is idempotent.

## All 29 tables: ownership and mutation policy

| Table | Parent/identity | Primary purpose | Allowed mutation |
|---|---|---|---|
| `schema_migrations` | installation | Checksummed migration history | append |
| `installation` | singleton | Install ID, DB identity | create once |
| `projects` | own ID | Stable project across paths and remotes | versioned settings |
| `repository_bindings` | project, machine | OS-specific canonical root/Git dir | reverify, version |
| `agents` | own ID | Model/tool identity and enabled state | controlled |
| `sessions` | agent | Concrete agent process/conversation | heartbeat, close |
| `policies` | project | Immutable enforcement policy revision | append |
| `tasks` | project | State, current pointers, optimistic version | state-machine only |
| `task_dependencies` | two tasks | Preconditions to start/verify | pre-start only |
| `assignments` | task, session | Role, lease and fencing epoch | controlled lease transitions |
| `drafts` | task, session, kind, target artifact? | Editable small structured plan, research, review or contract draft | CAS, seal or abandon |
| `contracts` | task, revision | Immutable goal/requirements version | append |
| `requirements` | contract | Requirement key and priority | immutable |
| `acceptance_checks` | contract | Approved command policy | immutable |
| `check_requirements` | check, requirement | Coverage traceability | immutable |
| `snapshots` | task, Git binding | Exact commit/tree/status | append |
| `artifacts` | task, contract, plan | Immutable research/plan/work payload | append |
| `artifact_requirements` | artifact, requirement | Requirement coverage | immutable |
| `reviews` | artifact | Independent signed verdict | append |
| `findings` | review | Distinct severity findings | append |
| `finding_resolutions` | finding, artifact | Fix/waiver explanation | append |
| `objects` | SHA-256 | Metadata for content-addressed blobs | append, GC only |
| `check_runs` | check, snapshot | Concrete process execution result | queued→terminal |
| `messages` | sender session | Immutable short message | append |
| `message_deliveries` | message, target session | Lease, retry and acknowledgement | controlled delivery |
| `events` | actor, optional task | Audit journal | append |
| `idempotency_records` | session, operation, key | Retry response replay | append, retention |
| `outbox` | event | Reliable external notification queue | retry, ack |
| `delivery_records` | task, session | Handoff, merge, deployment receipt | append |

## Scope and reference correctness: before migrating this schema

SQLite foreign keys alone cannot prove all business references are from the *same task or same contract*. Domain service and DB triggers must enforce:
1. `tasks.current_contract_id` / `current_plan_id` / `current_work_id` point to rows for that task and the correct kind.
2. `contracts`, `requirements`, `acceptance_checks`, `artifacts`, `snapshots`, `reviews`, `check_runs`, `findings` all agree on task+contract.
3. `check_requirements` links a check and requirement under one contract.
4. `artifact_requirements` links a requirement from the artifact's contract.
5. `finding_resolutions` cannot reference a resolving artifact from a different task.
6. `projects.active_policy_id` and `tasks.active_policy_id` select a policy from the same project.
7. `snapshots.repository_binding_id` belongs to the task's project.
8. A review's `artifact_sha256` equals the referenced immutable artifact's content digest; review's snapshot equals work artifact's snapshot.
9. `sessions.resumed_from_session_id` stays within one agent.
10. `reviewer_session_id` is not the authoring session **or same actor identity**, under configured independence policy.
11. `assignments.status='active'` requires a future lease if leases are enabled; stale assignment epochs cannot mutate tasks.
12. New dependency rows cannot make a cycle; SQL insert trigger checks this, and updates are forbidden.
13. A check that passes on *one* worktree is not proof for *another* worktree until Git snapshot and execution environment match.
14. Do not store secrets in event JSON/receipts. Redact environment before hashing/reporting.

**Migrations:** apply sequentially in an exclusive migration lock and transaction; verify checksum, `PRAGMA foreign_key_check`, integrity, rollback and backup restoration. Fail closed on unknown newer schema. Use an ordinary schema version, not a source-code SHA.

**Indexes:** task project/stage, agent inbox pending, artifact task/kind/revision, check snapshot/status, events task/sequence, assignment active role, idempotency keys; measure `EXPLAIN QUERY PLAN` with realistic populations.

**Retention:** no deletion of contracts/artifacts/reviews while referenced. Redact before persistence. The database may be archived as a whole; deliberate GC only deletes unreferenced blob files after a retention grace period and verified backup.
