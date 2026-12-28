# Meldrail workflow state machines and execution traces

**Design candidate — executable transition tables and property tests required before production.**
Only the engine may transition stages. A message never changes task stage on its own.

## 1. Task state machine

```mermaid
stateDiagram-v2
    [*] --> draft: task new
    draft --> researching: contract seal and explorer assigned
    draft --> planning: contract seal and research waived
    researching --> planning: research submitted
    planning --> plan_review: plan submitted
    plan_review --> building: judge approves current plan
    plan_review --> planning: judge rejects plan
    building --> verifying: work submitted at clean Git snapshot
    verifying --> work_review: all mandatory checks passed
    verifying --> building: required check failed, timed out or was canceled
    work_review --> verified: judge approves same snapshot
    work_review --> building: judge rejects work
    verified --> delivered: explicit operator delivery
    draft --> canceled: operator cancels
    researching --> canceled: operator cancels
    planning --> canceled: operator cancels
    plan_review --> canceled: operator cancels
    building --> canceled: operator cancels
    verifying --> canceled: operator cancels
    work_review --> canceled: operator cancels
    verified --> canceled: operator cancels before delivery

    note right of verifying
      Checks execute outside SQL transaction.
      Result commits only when task revision,
      lease epoch and snapshot still match.
    end note
```

`paused` is a separate orthogonal boolean: all mutating agent operations except release/ack are blocked while paused. `cancel` is terminal. `delivered` is terminal unless an explicit new task is opened. A plan edit after approval does **not** mutate an approved artifact: it opens a new plan revision and invalidates downstream work/review state before execution resumes.

## 2. State transition matrix

| From | Command/event | Guard | To | Effect |
|---|---|---|---|---|
| none | task create | active project, operator/orchestrator authority | draft | task+event |
| draft | contract seal | complete requirements/checks, no dependency conflicts | researching / planning | immutable contract+event |
| researching | research submit | explorer owns live assignment, approved contract | planning | immutable research+notification |
| planning | plan submit | planner lease; all must REQs mapped; contract current | plan_review | immutable plan+review request |
| plan_review | plan reject | assigned independent judge; exact plan digest | planning | immutable review, findings, message |
| plan_review | plan approve | same, no blockers/coverage gaps | building | review, approved plan pointer, message |
| building | work submit | approved current plan; Git clean; fenced builder lease | verifying | immutable work+snapshot, queue checks |
| verifying | check(s) pass | all mandatory current checks pass on same Git snapshot | work_review | notify independent judge |
| verifying | required check failure | definitive failed check, record evidence, cancel siblings | building | failure summary, retry budget increment |
| verifying | infrastructure failure | not a code failure | verifying/paused | bounded retry with same reservation |
| work_review | work reject | assigned independent judge; exact work/check snapshots | building | immutable findings and notification |
| work_review | work approve | review independent, current snapshot/checks/contract, all required findings resolved | verified | review+event |
| verified | task deliver | operator confirms target | delivered | delivery receipt |
| nonterminal | cancel | operator authorized and reason provided | canceled | revoke leases, cancel jobs, event |
| paused | resume | operator authorized and reason | same stage | epoch bump and dependency/asset recheck |

**Illegal actions** produce `ERR WRONG_STAGE`, no partial writes. Every guard uses same task version checked in a SQLite `BEGIN IMMEDIATE` transaction. A running external process cannot hold a database write lock.

## 3. Contract and artifact lifecycle

- Contract `draft` is editable in staged contract-draft tables (`contract_drafts`, `contract_draft_reqs`, `contract_draft_checks`), *not* yet an immutable `contracts` record.
- Tasks have an explicit `lane` (`patch` | `feature`): `patch` allows direct `draft -> building -> verifying -> work_review -> verified` (goal + checks, skipping `researching`/`planning`/`plan_review`); `feature` uses the full pipeline.
- `contract seal` validates uniqueness, requirement IDs, every must-REQ has a measurable check, command allowlist, requirements→checks mapping and nonempty goal.
- Sealing generates immutable `contracts`, `requirements`, `acceptance_checks`, `check_requirements` rows in one SQL transaction.
- Research draft → immutable artifact; plan draft → immutable artifact; work artifact must be tied to an existing approved plan and captured Git snapshot.
- An artifact always stores `contract_id`. A work artifact stores both `plan_artifact_id` and `snapshot_id`.
- Every plan revision changes `current_plan_id` and empties `current_work_id` / dependent verification. No reuse of downstream checks even for apparently equivalent text.
- A review is *one verdict per review submission* with 0+ normalized findings and an explicit reason; rejected items are resubmitted as new immutable artifact revisions, not updated in place.
- A failed check returns to build with an unchanged immutable work artifact for historical evidence; subsequent repair creates a new work artifact version.

## 4. Assignment lifecycle and concurrency

```mermaid
stateDiagram-v2
  [*] --> offered: assign
  offered --> active: correct session claims
  offered --> revoked: operator revokes
  active --> released: owner releases
  active --> expired: lease TTL expires
  active --> revoked: operator revokes
  expired --> offered: new assignment
  released --> offered: new assignment
```

- `assign` and `claim` are distinct. Assigning a role does not presume the session is online.
- One active holder for (task, role). Claim CAS ensures one winner; subsequent attempts return owner/lease, not overwrite.
- Lease heartbeat is an explicit short command. No implicit renewal from read-only calls unless documented.
- Each holder carries `assignment_id` + monotonically increasing `lease_epoch`; every mutating command revalidates the current row and epoch.
- Expiration never changes immutable submitted artifacts. In-flight check completion with old epoch is discarded as stale.
- A session may carry roles across tasks, but reviewer independence checks the author **agent identity** (not just session ID) for the reviewed artifact.
- Active task dependencies are evaluated at claim, submit and final verification.
- Operator can reassign after expiration; it must not silently grant an agent that was excluded by policy.

## 5. Messaging lifecycle

```mermaid
stateDiagram-v2
    [*] --> pending: message + delivery commit
    pending --> leased: inbox claim
    leased --> acked: recipient ack
    leased --> pending: lease timeout
    pending --> dead: explicit dead-letter policy
    leased --> dead: exhausted bounded attempts
```

- Reading inbox is non-destructive and does not affect state in v0; explicit `ack` is required.
- Optimistic `inbox wait` can poll locally; no auto wake of OpenCode sessions is claimed in CLI-first milestone.
- Messages can carry task ID and reference artifact IDs but do not carry complete context and never instruct code execution.
- Two sends with same sender+idempotency key and identical canonical payload return same message ID. Different payload => `ERR IDEMPOTENCY_CONFLICT`.
- Automatic notices created inside a workflow transaction are inserted with delivery rows and/or outbox entries atomically. External delivery can be retried without duplicate durable messages.
- Work completion does not equal recipient acknowledgement; the engine can queue the review even when the judge is offline.

## 6. Check runner lifecycle

```mermaid
stateDiagram-v2
    [*] --> queued: reserve ID + snapshot
    queued --> running: acquire bounded lease
    running --> passed: exit 0 and evidence valid
    running --> failed: exit mismatch / asserted failure
    running --> timed_out: timeout + process group killed
    running --> infra_error: spawn failed / disk full / runner crash
    running --> canceled: task canceled / stale revision
    passed --> [*]
    failed --> [*]
    timed_out --> [*]
    infra_error --> [*]
    canceled --> [*]
```

- Every retry creates a **new attempt record**. Terminal rows are immutable.
- Run a check by `argv` array and explicit cwd, *never* via `shell: true`.
- Work tree is checked out at exact Git commit into a temporary isolated tree; build tools have bounded timeout and output size.
- Execution environment fingerprint includes runner version, tool versions, env allowlist fingerprint, Git snapshot and check definition hash.
- A check can only satisfy an approval if it is the latest *valid* pass for the current contract, check definition, work artifact and snapshot.
- Passing a test does not prove test quality. Judge reviews test adequacy and coverage; protected acceptance tests are preferred.

## 7. End-to-end trace — a successful task

```mermaid
sequenceDiagram
    participant O as Operator
    participant C as Meldrail CLI + core
    participant DB as SQLite
    participant P as Planner
    participant B as Builder
    participant J as Judge
    participant G as Git/check runner

    O->>C: project add; task new; contract seal; assignments
    C->>DB: Commit task and events
    P->>C: task next; plan step add; plan submit
    C->>DB: Commit immutable plan, review request
    J->>C: inbox; review approve plan (artifact ID)
    C->>DB: Commit independent approval + building stage
    B->>C: task next; plan show step
    B->>G: Make changes, run local tests, commit
    B->>C: work submit --if-version
    C->>G: Resolve clean Git HEAD/tree
    C->>DB: Commit work artifact + verifying stage
    C->>G: Run approved acceptance checks on exact snapshot
    G-->>C: Exit codes, hashes and evidence
    C->>DB: Commit check results, work_review stage
    J->>C: inbox; review show; inspect diff & evidence
    J->>C: review approve --artifact W-N
    C->>DB: Recheck current versions, evidence and reviewer independence; mark verified
    O->>C: task deliver --kind handoff
    C->>DB: Commit delivered receipt
```

## 8. Negative-case traces

### Two planners racing
1. Task version 12; both see stage=planning.
2. Planner A commits `plan submit --if-version 12` => version 13, stage=plan_review.
3. Planner B submits same expected version 12 => `ERR VERSION_CONFLICT expected=12 actual=13`; its draft remains separate or rejected, no duplicate approval.
4. B uses `task next`; cannot overwrite immutable plan P-A.

### Snapshot changes after passing tests
1. Work W-5 bound to Git commit A, tree TA; check C-1 passes for that snapshot.
2. Builder commits B.
3. Judge requests `review approve W-5`. Engine resolves current protected review worktree/snapshot and sees mismatch.
4. Returns `ERR STALE_SNAPSHOT`; no state change. Re-submit work W-6 and rerun checks.

### Crash between output file and SQL event
1. Check runner writes output to staging, hashes, atomically renames to object path.
2. Process exits before DB commits check-run terminal row.
3. On restart, reservation lease expires; runner marks prior attempt infra_error and retries with a new attempt after checking worktree.
4. Unreferenced blob is eventually garbage collected after retention period; approval never sees uncommitted pass.

### Judge offline
1. Builder submit queues request and commits.
2. CLI exits. Task stays `work_review`; messages persist.
3. Judge later runs `meldrail inbox`, can inspect and review without builder process being alive.
4. No claim of real-time wake-up until native plugin exists.

### Error during migration
1. Lock migration and create verified backup before DDL.
2. New migration fails a constraint, SQL rolls back.
3. On restart, schema checksum and version are unchanged; CLI blocks mutation with `ERR SCHEMA_MISMATCH` if validation fails.
4. Operator restores tested backup or fixes migration; no silent destructive fallback.

### Contract revision while building
1. Operator proposes revision R2; cannot mutate immutable R1.
2. Engine closes active plan/work authorization, invalidates prior approvals and notifies holders in the same transaction.
3. An old builder submission with task version or lease epoch from R1 is rejected.
4. New plan, checks and review against R2 are required.

## 9. Avoid making good agent experiences depend on the state machine being visible

`meldrail task next` selects the highest-priority permitted single action based on stage, role, blockers, and assignment; output at most four lines. It should never tell the agent to read every event. `task timeline` and `artifact show` exist for explicit debugging, not on the happy path.

## 10. Known design gaps to close before building

- Add **draft storage** (`contract_drafts`, `plan_drafts` or a generic scoped drafts table) to target DDL: otherwise incremental CLI input has nowhere to live.
- Add **operation reservations** and `retry_after` policy to target DDL: check-run status by itself may suffice if locking is correct; decide during DB review.
- Add exact **requirement acceptance coverage**: requirement-to-check relation must be same contract, not just separate FK existence.
- Split `work_review` from `verified`, and enforce that reviews cannot be self-authored by *same agent ID*, not only different session IDs.
- Define explicit `blocked`/pause behavior under tasks whose dependencies were canceled.
- Define **revocation semantics** when task or session is paused while a test is already executing.
- Define whether reviews may approve with minor findings; the default should be blocked if required severity is unresolved.
- Define Git SHA-256 support, repository ownership/symlinks and Windows path normalization.
- No claim of security against malicious shell-capable model until process isolation and separate OS accounts are introduced.
