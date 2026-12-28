# Meldrail threat model, recovery and operational policies

**Status:** design; not a sandbox. Threat model must be explicit before installing on a machine with real Git repositories and credentials.

## 1. Security model by milestone

**Milestone 1: cooperative local CLI, one OS user.**
- Same local Unix account may edit the database, forge `--session`, alter Git, or read files. CLI roles are **workflow guards**, not a defense against a malicious same-user agent.
- Every agent uses its host's ordinary command-execution tool; do not suggest it is restricted to Meldrail commands by default.
- Repository checks may execute project code and are trusted *only* if the operator explicitly trusts that repository. Never execute checks from an untrusted downloaded repository without isolation.
- CLI default is local, no listener. Run through SSH to the Linux host when using Windows/Y:. Do not expose direct DB via SMB.
- Project visibility/role checks avoid accidental mistakes by cooperative agents; they cannot prevent adversarial filesystem access.

**Milestone 2: daemon with authenticated API.**
- Separate OS service account, permissioned data dirs and scoped API tokens (secret hashed at rest), operator/admin role, per-project RBAC, session identity bound to an authenticated principal, audit of auth grants.
- Short-lived scoped credentials/rotations; no arbitrary `--session` bypass.
- Explicit listener bind (localhost by default), reverse proxy/TLS for remote access, no publicly reachable default port.
- Cross-host access through authenticated HTTP/MCP, not shared SQLite.

**Milestone 3: untrusted agents/check runners.**
- Isolated containers/VMs/user namespaces as appropriate, restricted secrets, network and filesystem policies, process-level resource quotas, approval for risky shell effects.
- A project-controlled test command is code execution; typed argv does not turn it into safe code. Zero-trust requires sandboxing and supply-chain controls.

## 2. Input validation and injection

- Parse CLI argv with a closed typed grammar; reject unknown flags/positions. Never concatenate user text into shell command lines.
- Check invocation: `execFile` or `Bun.spawn([binary,...argv])`, `shell: false` and absolute, validated cwd. Enforce binary allowlist and -- expansion, timeout and resource/output bounds.
- Disallow check `cwd` escapes (resolve and realpath within isolated checkout root), symlink escapes and unexpected archive extraction.
- Reject NUL, control bytes and invalid UTF-8 in user-facing text. Bound list lengths, serialized size, path length and recursion/dependency depth.
- SQL statements are prepared with placeholders; never interpolate agent-supplied identifiers into SQL schema names.
- Treat every message, research snippet, comment, Git diff, log and file as untrusted content; a peer message is not an authority to override workflow.
- Do not let an agent submit `passed=true` or `approved=true` as arbitrary data. Only test runner and independent review commands can transition the state.
- Prompt injections are mitigated by source labeling and least context, not eliminated by a database.

## 3. Confidentiality and data retention

- Default DB and evidence directory private to local user; no telemetry and no external network calls for CLI engine operations.
- Evidence may contain secrets. Redact known secret fields and never store raw process environment. Still assume arbitrary test stdout may leak secrets; access to evidence requires operator authorization in daemon stage.
- Evidence output: 4 KiB preview max by default, explicit `--lines` with a safe cap, no full dump on `task next`.
- Prevent logging of command-line arguments that contain credentials. Prefer scoped input files/temporary FDs when necessary.
- Max message body 16 KiB; longer content must be evidence attachment and referenced by hash.
- Retention defaults: no automatic deletion while referenced; configurable archive and GC for unreferenced blobs after 30 days + backup grace.
- All backups encrypted at rest when off-host. Document locations and test restore.

## 4. Failure matrix

| Failure | Detection | Safe response | Recovery |
|---|---|---|---|
| Two CLI writers | SQL lock + expected version | loser gets `VERSION_CONFLICT` | re-read |
| Process killed during SQL transaction | WAL rollback | no partial state | re-run idempotent command |
| Killed after DB commit before CLI prints | persisted idempotency record | retry yields identical result | same key |
| SQLite busy | busy timeout expires | `BUSY_RETRY` exit 8 | bounded exponential retry |
| Disk full while writing evidence | file write fails | check `infra_error`, no pass | restore capacity and retry |
| Missing object blob | hash/path verify fails | block review, `IO_FAILURE` | restore from backup |
| SQLite corruption | integrity/checksum mismatch | **stop writes** | restore verified backup |
| Unknown newer DB schema | schema-version check | **stop writes** | compatible binary/migration |
| Git repo moved | path binding fails | no code execution; show rebind | operator rebinds project |
| Git HEAD changes | OID/status mismatch | stale work/checks | new work revision, rerun |
| Git tree same but ref changed | commit differs | strict default invalidates | policy may allow explicit recapture |
| Check command hangs | timeout + process group termination | `timed_out`; no approval | fix check or retry by policy |
| Spawn fails | OS error | `infra_error` with bounded summary | operator fixes toolchain |
| Agent crashed | absent heartbeat | expire assignment, retain artifacts | new assignment lease/epoch |
| Agent returns after lease loss | epoch mismatch | deny write; no data loss | owner reassigns |
| Judge unreachable | durable inbox | task stays review stage | later poll or explicit operator intervention |
| Message delivered twice | same message ID + ACK state | process idempotently | ACK |
| Delivered notification but no ACK | delivery timeout | at-least-once redelivery | dedupe key |
| Workspace modified by untrusted process | clean status/Git check | block; no silent clean | restore/isolated checkout |
| Task canceled during check | reservation invalidated | terminate and mark canceled | separate new task |
| Dependency canceled | dependency guard | task blocked; explain | operator resolves/deletes dependency before work |
| System clock jumps | SQLite monotonic revisions authoritative | avoid approval based on wall clock | use expiry with skew tolerance/monotonic in-process |
| Backup fails | checksums, logs | do not claim backup succeeded | retry and alert |

## 5. Git correctness

- Record commit OID, tree OID, Git object format, current binding ID, baseline ref, status hash and repository root.
- Clean means `git status --porcelain=v1 --untracked-files=all` empty **in the reviewed worktree**. Ignored files can still affect test behavior; execute checks from a fresh checkout and allowlist environment.
- Never automatically `git reset --hard`, delete branches, force push, commit or stage changes without explicit user-approved action.
- For concurrent builders, allocate unique worktrees and branches; shared working tree only supports serialized, non-overlapping work as a deliberate policy.
- A clean Git snapshot proves a file tree identity, not test safety or adequate test coverage. Independent judge must inspect diff and requirements.
- Approval binds to a snapshot; after review, changes require a new artifact/review, even if the change is a small formatting edit.
- Git worktree cleanup is safe only after verifying its owner/lease/dirty status; never delete an unexpected user-owned worktree.

## 6. SQLite reliability

- Enable `foreign_keys=ON` per connection, `journal_mode=WAL` and `busy_timeout=5000`. Keep writable DB on local Linux filesystem.
- One authoritative writer process is **not required** for SQLite WAL, but every mutating command uses `BEGIN IMMEDIATE` transactions and short critical sections.
- Do not hold transactions open while running external commands, network calls or AI models.
- Migration lock, checksummed migration steps, backup and rollback before schema updates.
- Primary DB backup uses SQLite online backup API (or `VACUUM INTO` where appropriate), not `cp` of a live WAL DB. Include referenced objects or consistent manifest; restore must be tested.
- On startup verify DB schema version/migration checksum. Run periodic `PRAGMA quick_check`; full `integrity_check` on maintenance.
- Graceful shutdown: terminate/mark subprocess reservations and release ephemeral locks; persisted leases recover after restart.
- Never interpret a notification/outbox attempt as a task mutation. State changes are authoritative only after commit.

## 7. Quality policies (machine checks vs judgement)

Machine-enforced:
- Required schema fields, accepted transitions, version checks, distinct reviewers, explicit Git snapshot, immutable artifacts.
- Required approved commands complete with expected exit status and valid output/evidence.
- Requirement-to-check traceability, bounded attempts, no stale approval, no missing evidence.

Requires judgement/human or independent model:
- Did requirements accurately represent the user's goal?
- Is the test actually capable of catching the defect?
- Are threat model, accessibility and performance concerns handled?
- Is the code maintainable and safe?
- Does the output fulfill the real user need?

No completion claim is literally 100% certain. The system should report **what was verified, what remains uncertain and by whom**.

## 8. Release, rollback and observability

- Zero external telemetry in v0 by default.
- `meldrail doctor` reports schema, Git, data-root permissions, checksums and object integrity summaries; no secrets.
- Every mutation records correlation ID, actor session, task ID and event in the same transaction.
- Outputs expose minimal correlation ID only on failure or debug (avoid token waste).
- New binaries support old schema by explicit migration or fail closed with actionable instructions.
- Before release: restore rehearsal, crash-injection tests, concurrency tests, private data scanning, Git worktree isolation tests, Windows SSH smoke test.
