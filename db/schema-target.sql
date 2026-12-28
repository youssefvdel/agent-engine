-- Meldrail target physical model — reviewed design candidate, NOT deployed.
-- SQLite >=3.46; run on local Linux disk only.
-- No user-facing code should open a DB without PRAGMA foreign_keys=ON.
PRAGMA foreign_keys = ON;
PRAGMA journal_mode = WAL;
PRAGMA busy_timeout = 5000;

CREATE TABLE schema_migrations (
  version INTEGER PRIMARY KEY NOT NULL CHECK(version >= 1),
  name TEXT NOT NULL,
  sha256 TEXT NOT NULL CHECK(length(sha256) = 64),
  applied_at TEXT NOT NULL
) STRICT;

CREATE TABLE installation (
  singleton INTEGER PRIMARY KEY NOT NULL DEFAULT 1 CHECK(singleton=1),
  id TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL
) STRICT;

CREATE TABLE projects (
  id TEXT PRIMARY KEY NOT NULL,
  name TEXT NOT NULL CHECK(length(name) BETWEEN 1 AND 150),
  status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','archived')),
  active_policy_id TEXT REFERENCES policies(id) ON DELETE RESTRICT,
  version INTEGER NOT NULL DEFAULT 0 CHECK(version>=0),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
) STRICT;

CREATE TABLE repository_bindings (
  id TEXT PRIMARY KEY NOT NULL,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE RESTRICT,
  machine_id TEXT NOT NULL,
  absolute_path TEXT NOT NULL,
  canonical_git_dir TEXT NOT NULL,
  detected_object_format TEXT NOT NULL CHECK(detected_object_format IN ('sha1','sha256')),
  verified_at TEXT NOT NULL,
  UNIQUE(machine_id,absolute_path),
  UNIQUE(project_id,machine_id,canonical_git_dir)
) STRICT;

CREATE TABLE agents (
  id TEXT PRIMARY KEY NOT NULL,
  display_name TEXT NOT NULL CHECK(length(display_name) BETWEEN 1 AND 120),
  provider TEXT NOT NULL,
  model TEXT,
  enabled INTEGER NOT NULL DEFAULT 1 CHECK(enabled IN (0,1)),
  registered_at TEXT NOT NULL
) STRICT;

CREATE TABLE sessions (
  id TEXT PRIMARY KEY NOT NULL,
  agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE RESTRICT,
  adapter TEXT NOT NULL CHECK(adapter IN ('cli','opencode','mcp','external')),
  external_session_ref TEXT,
  status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','stale','closed')),
  resumed_from_session_id TEXT REFERENCES sessions(id) ON DELETE RESTRICT,
  created_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL,
  closed_at TEXT,
  CHECK((status='closed' AND closed_at IS NOT NULL) OR (status<>'closed' AND closed_at IS NULL))
) STRICT;
CREATE UNIQUE INDEX ux_sessions_external_ref
  ON sessions(agent_id,adapter,external_session_ref)
  WHERE external_session_ref IS NOT NULL;

CREATE TABLE policies (
  id TEXT PRIMARY KEY NOT NULL,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE RESTRICT,
  revision INTEGER NOT NULL CHECK(revision>=1),
  policy_json TEXT NOT NULL CHECK(json_valid(policy_json)),
  content_sha256 TEXT NOT NULL CHECK(length(content_sha256)=64),
  approved_by_session_id TEXT REFERENCES sessions(id) ON DELETE RESTRICT,
  created_at TEXT NOT NULL,
  UNIQUE(project_id,revision)
) STRICT;

CREATE TABLE tasks (
  id TEXT PRIMARY KEY NOT NULL,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE RESTRICT,
  human_key TEXT NOT NULL UNIQUE,
  title TEXT NOT NULL CHECK(length(title) BETWEEN 1 AND 200),
  goal TEXT NOT NULL CHECK(length(goal) BETWEEN 1 AND 16000),
  stage TEXT NOT NULL DEFAULT 'draft' CHECK(stage IN
    ('draft','researching','planning','plan_review','building','verifying',
     'work_review','verified','delivered','canceled')),
  paused INTEGER NOT NULL DEFAULT 0 CHECK(paused IN (0,1)),
  priority INTEGER NOT NULL DEFAULT 50 CHECK(priority BETWEEN 0 AND 100),
  current_contract_id TEXT REFERENCES contracts(id) ON DELETE RESTRICT,
  current_plan_id TEXT REFERENCES artifacts(id) ON DELETE RESTRICT,
  current_work_id TEXT REFERENCES artifacts(id) ON DELETE RESTRICT,
  baseline_snapshot_id TEXT REFERENCES snapshots(id) ON DELETE RESTRICT,
  active_policy_id TEXT REFERENCES policies(id) ON DELETE RESTRICT,
  version INTEGER NOT NULL DEFAULT 0 CHECK(version >= 0),
  created_by_session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE RESTRICT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  canceled_reason TEXT,
  CHECK((stage='canceled' AND canceled_reason IS NOT NULL) OR
        (stage<>'canceled' AND canceled_reason IS NULL))
) STRICT;
CREATE INDEX ix_tasks_project_stage ON tasks(project_id,stage,updated_at);
CREATE INDEX ix_tasks_created_by ON tasks(created_by_session_id,created_at);

CREATE TABLE task_dependencies (
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE RESTRICT,
  depends_on_task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE RESTRICT,
  dependency_kind TEXT NOT NULL DEFAULT 'verified' CHECK(dependency_kind IN ('verified','delivered')),
  created_at TEXT NOT NULL,
  PRIMARY KEY(task_id,depends_on_task_id),
  CHECK(task_id <> depends_on_task_id)
) STRICT;

CREATE TRIGGER trg_dependencies_same_project BEFORE INSERT ON task_dependencies
BEGIN
  SELECT RAISE(ABORT,'dependency must be same-project')
   WHERE (SELECT project_id FROM tasks WHERE id=NEW.task_id) <>
         (SELECT project_id FROM tasks WHERE id=NEW.depends_on_task_id);
END;

CREATE TRIGGER trg_dependencies_no_cycle BEFORE INSERT ON task_dependencies
BEGIN
  SELECT RAISE(ABORT,'dependency cycle')
  WHERE EXISTS (
    WITH RECURSIVE ancestors(id) AS (
      SELECT NEW.depends_on_task_id
      UNION
      SELECT d.depends_on_task_id FROM task_dependencies d JOIN ancestors a ON d.task_id=a.id
    )
    SELECT 1 FROM ancestors WHERE id=NEW.task_id
  );
END;

CREATE TABLE assignments (
  id TEXT PRIMARY KEY NOT NULL,
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE RESTRICT,
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE RESTRICT,
  role TEXT NOT NULL CHECK(role IN ('orchestrator','explorer','planner','builder','judge')),
  status TEXT NOT NULL CHECK(status IN ('offered','active','released','expired','revoked')),
  lease_epoch INTEGER NOT NULL DEFAULT 1 CHECK(lease_epoch >= 1),
  lease_expires_at TEXT,
  assigned_by_session_id TEXT REFERENCES sessions(id) ON DELETE RESTRICT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
) STRICT;
CREATE UNIQUE INDEX ux_assignments_active_role
 ON assignments(task_id,role) WHERE status='active';
CREATE INDEX ix_assignments_session_status ON assignments(session_id,status);

-- Temporary, mutable draft payloads; accepted submissions are stored separately.
-- A draft is versioned and scoped to one session and task. Review drafts target an artifact.
CREATE TABLE drafts (
  id TEXT PRIMARY KEY NOT NULL,
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE RESTRICT,
  owner_session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE RESTRICT,
  kind TEXT NOT NULL CHECK(kind IN ('contract','research','plan','review')),
  target_artifact_id TEXT REFERENCES artifacts(id) ON DELETE RESTRICT,
  base_contract_id TEXT REFERENCES contracts(id) ON DELETE RESTRICT,
  body_json TEXT NOT NULL DEFAULT '{}' CHECK(json_valid(body_json) AND json_type(body_json)='object'),
  version INTEGER NOT NULL DEFAULT 0 CHECK(version>=0),
  status TEXT NOT NULL DEFAULT 'editing' CHECK(status IN ('editing','sealed','abandoned')),
  updated_at TEXT NOT NULL,
  CHECK((kind='review' AND target_artifact_id IS NOT NULL) OR
        (kind<>'review' AND target_artifact_id IS NULL)),
  FOREIGN KEY(task_id,target_artifact_id) REFERENCES artifacts(task_id,id) ON DELETE RESTRICT,
  FOREIGN KEY(task_id,base_contract_id) REFERENCES contracts(task_id,id) ON DELETE RESTRICT
) STRICT;
CREATE UNIQUE INDEX ux_active_nonreview_draft ON drafts(task_id,kind,owner_session_id)
  WHERE status='editing' AND target_artifact_id IS NULL;
CREATE UNIQUE INDEX ux_active_review_draft ON drafts(target_artifact_id,owner_session_id)
  WHERE status='editing' AND kind='review';

CREATE TABLE contracts (
  id TEXT PRIMARY KEY NOT NULL,
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE RESTRICT,
  revision INTEGER NOT NULL CHECK(revision >= 1),
  body_json TEXT NOT NULL CHECK(json_valid(body_json)),
  content_sha256 TEXT NOT NULL CHECK(length(content_sha256)=64),
  submitted_by_session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE RESTRICT,
  created_at TEXT NOT NULL,
  UNIQUE(task_id,revision),
  UNIQUE(task_id,id)
) STRICT;

CREATE TABLE requirements (
  id TEXT PRIMARY KEY NOT NULL,
  contract_id TEXT NOT NULL REFERENCES contracts(id) ON DELETE RESTRICT,
  requirement_key TEXT NOT NULL,
  description TEXT NOT NULL CHECK(length(description)>0),
  priority TEXT NOT NULL CHECK(priority IN ('must','should','could')),
  UNIQUE(contract_id,requirement_key)
) STRICT;

CREATE TABLE acceptance_checks (
  id TEXT PRIMARY KEY NOT NULL,
  contract_id TEXT NOT NULL REFERENCES contracts(id) ON DELETE RESTRICT,
  check_key TEXT NOT NULL,
  description TEXT NOT NULL,
  argv_json TEXT NOT NULL CHECK(json_valid(argv_json) AND json_type(argv_json)='array'),
  cwd_relative TEXT NOT NULL DEFAULT '.',
  environment_json TEXT NOT NULL DEFAULT '{}' CHECK(json_valid(environment_json)),
  expected_exit INTEGER NOT NULL DEFAULT 0,
  timeout_ms INTEGER NOT NULL CHECK(timeout_ms BETWEEN 100 AND 600000),
  required INTEGER NOT NULL DEFAULT 1 CHECK(required IN (0,1)),
  UNIQUE(contract_id,check_key)
) STRICT;

CREATE TABLE check_requirements (
  check_id TEXT NOT NULL REFERENCES acceptance_checks(id) ON DELETE RESTRICT,
  requirement_id TEXT NOT NULL REFERENCES requirements(id) ON DELETE RESTRICT,
  PRIMARY KEY(check_id,requirement_id)
) STRICT;

CREATE TABLE snapshots (
  id TEXT PRIMARY KEY NOT NULL,
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE RESTRICT,
  repository_binding_id TEXT NOT NULL REFERENCES repository_bindings(id) ON DELETE RESTRICT,
  commit_oid TEXT NOT NULL CHECK(length(commit_oid) IN (40,64)),
  tree_oid TEXT NOT NULL CHECK(length(tree_oid) IN (40,64)),
  object_format TEXT NOT NULL CHECK(object_format IN ('sha1','sha256')),
  source_ref TEXT,
  git_status_sha256 TEXT NOT NULL CHECK(length(git_status_sha256)=64),
  captured_at TEXT NOT NULL,
  UNIQUE(task_id,id)
) STRICT;
CREATE INDEX ix_snapshots_task_commit ON snapshots(task_id,commit_oid);

CREATE TABLE artifacts (
  id TEXT PRIMARY KEY NOT NULL,
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE RESTRICT,
  kind TEXT NOT NULL CHECK(kind IN ('research','plan','work','context','handoff')),
  revision INTEGER NOT NULL CHECK(revision>=1),
  contract_id TEXT NOT NULL REFERENCES contracts(id) ON DELETE RESTRICT,
  plan_artifact_id TEXT REFERENCES artifacts(id) ON DELETE RESTRICT,
  snapshot_id TEXT REFERENCES snapshots(id) ON DELETE RESTRICT,
  created_by_session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE RESTRICT,
  body_json TEXT NOT NULL CHECK(json_valid(body_json)),
  body_sha256 TEXT NOT NULL CHECK(length(body_sha256)=64),
  created_at TEXT NOT NULL,
  UNIQUE(task_id,kind,revision),
  UNIQUE(task_id,id),
  FOREIGN KEY(task_id,plan_artifact_id) REFERENCES artifacts(task_id,id) ON DELETE RESTRICT,
  FOREIGN KEY(task_id,snapshot_id) REFERENCES snapshots(task_id,id) ON DELETE RESTRICT,
  FOREIGN KEY(task_id,contract_id) REFERENCES contracts(task_id,id) ON DELETE RESTRICT,
  CHECK(
    (kind='work' AND plan_artifact_id IS NOT NULL AND snapshot_id IS NOT NULL)
    OR (kind<>'work' AND snapshot_id IS NULL AND plan_artifact_id IS NULL)
  )
) STRICT;
CREATE INDEX ix_artifacts_task_kind_revision ON artifacts(task_id,kind,revision DESC);

CREATE TABLE artifact_requirements (
  artifact_id TEXT NOT NULL REFERENCES artifacts(id) ON DELETE RESTRICT,
  requirement_id TEXT NOT NULL REFERENCES requirements(id) ON DELETE RESTRICT,
  relation TEXT NOT NULL CHECK(relation IN ('addresses','implements','evidences')),
  PRIMARY KEY(artifact_id,requirement_id,relation)
) STRICT;

CREATE TABLE reviews (
  id TEXT PRIMARY KEY NOT NULL,
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE RESTRICT,
  artifact_id TEXT NOT NULL REFERENCES artifacts(id) ON DELETE RESTRICT,
  reviewer_session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE RESTRICT,
  verdict TEXT NOT NULL CHECK(verdict IN ('approve','reject')),
  note TEXT NOT NULL,
  artifact_sha256 TEXT NOT NULL CHECK(length(artifact_sha256)=64),
  snapshot_id TEXT REFERENCES snapshots(id) ON DELETE RESTRICT,
  policy_id TEXT REFERENCES policies(id) ON DELETE RESTRICT,
  created_at TEXT NOT NULL,
  UNIQUE(artifact_id,reviewer_session_id),
  FOREIGN KEY(task_id,artifact_id) REFERENCES artifacts(task_id,id) ON DELETE RESTRICT
) STRICT;
CREATE INDEX ix_reviews_artifact ON reviews(artifact_id,created_at);

CREATE TABLE findings (
  id TEXT PRIMARY KEY NOT NULL,
  review_id TEXT NOT NULL REFERENCES reviews(id) ON DELETE RESTRICT,
  severity TEXT NOT NULL CHECK(severity IN ('blocker','major','minor','info')),
  requirement_id TEXT REFERENCES requirements(id) ON DELETE RESTRICT,
  description TEXT NOT NULL CHECK(length(description)>0),
  reproduction_object_sha256 TEXT REFERENCES objects(sha256) ON DELETE RESTRICT,
  created_at TEXT NOT NULL
) STRICT;
CREATE INDEX ix_findings_review ON findings(review_id);

CREATE TABLE finding_resolutions (
  finding_id TEXT NOT NULL REFERENCES findings(id) ON DELETE RESTRICT,
  resolving_artifact_id TEXT NOT NULL REFERENCES artifacts(id) ON DELETE RESTRICT,
  resolution TEXT NOT NULL CHECK(resolution IN ('fixed','not_reproducible','accepted_risk')),
  explanation TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY(finding_id,resolving_artifact_id)
) STRICT;

CREATE TABLE objects (
  sha256 TEXT PRIMARY KEY NOT NULL CHECK(length(sha256)=64),
  byte_size INTEGER NOT NULL CHECK(byte_size>=0),
  media_type TEXT NOT NULL,
  logical_relative_path TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL
) STRICT;

CREATE TABLE check_runs (
  id TEXT PRIMARY KEY NOT NULL,
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE RESTRICT,
  check_id TEXT NOT NULL REFERENCES acceptance_checks(id) ON DELETE RESTRICT,
  contract_id TEXT NOT NULL REFERENCES contracts(id) ON DELETE RESTRICT,
  snapshot_id TEXT NOT NULL REFERENCES snapshots(id) ON DELETE RESTRICT,
  initiated_by_session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE RESTRICT,
  status TEXT NOT NULL CHECK(status IN ('queued','running','passed','failed','timed_out','infra_error','canceled')),
  attempt INTEGER NOT NULL CHECK(attempt>=1),
  lease_epoch INTEGER NOT NULL DEFAULT 1 CHECK(lease_epoch>=1),
  lease_expires_at TEXT,
  command_sha256 TEXT NOT NULL CHECK(length(command_sha256)=64),
  environment_sha256 TEXT NOT NULL CHECK(length(environment_sha256)=64),
  exit_code INTEGER,
  stdout_sha256 TEXT REFERENCES objects(sha256) ON DELETE RESTRICT,
  stderr_sha256 TEXT REFERENCES objects(sha256) ON DELETE RESTRICT,
  error_code TEXT,
  created_at TEXT NOT NULL,
  started_at TEXT,
  finished_at TEXT,
  CHECK((status NOT IN ('passed','failed') OR (exit_code IS NOT NULL AND finished_at IS NOT NULL))),
  CHECK((status IN ('queued','running') OR finished_at IS NOT NULL)),
  FOREIGN KEY(task_id,snapshot_id) REFERENCES snapshots(task_id,id) ON DELETE RESTRICT,
  FOREIGN KEY(task_id,contract_id) REFERENCES contracts(task_id,id) ON DELETE RESTRICT
) STRICT;
CREATE INDEX ix_checks_snapshot_status ON check_runs(snapshot_id,status,check_id);
CREATE TRIGGER trg_check_runs_terminal_immutable BEFORE UPDATE ON check_runs
WHEN OLD.status IN ('passed','failed','timed_out','infra_error','canceled')
BEGIN SELECT RAISE(ABORT,'terminal check run is immutable'); END;

CREATE TABLE messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  sender_session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE RESTRICT,
  task_id TEXT REFERENCES tasks(id) ON DELETE RESTRICT,
  kind TEXT NOT NULL CHECK(kind IN ('plain','task_notice','review_request','review_result','system')),
  body TEXT NOT NULL CHECK(length(body) BETWEEN 1 AND 16000),
  idempotency_key TEXT,
  created_at TEXT NOT NULL
) STRICT;
CREATE UNIQUE INDEX ux_messages_idempotent
 ON messages(sender_session_id,idempotency_key) WHERE idempotency_key IS NOT NULL;
CREATE INDEX ix_messages_task_id ON messages(task_id,id);

CREATE TABLE message_deliveries (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  message_id INTEGER NOT NULL REFERENCES messages(id) ON DELETE RESTRICT,
  target_session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE RESTRICT,
  status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','leased','acked','dead')),
  lease_epoch INTEGER NOT NULL DEFAULT 0 CHECK(lease_epoch>=0),
  lease_expires_at TEXT,
  next_attempt_at TEXT,
  attempt_count INTEGER NOT NULL DEFAULT 0 CHECK(attempt_count>=0),
  acknowledged_at TEXT,
  UNIQUE(message_id,target_session_id),
  CHECK((status='acked' AND acknowledged_at IS NOT NULL) OR
        (status<>'acked' AND acknowledged_at IS NULL))
) STRICT;
CREATE INDEX ix_deliveries_pending ON message_deliveries(target_session_id,status,id);

CREATE TABLE events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id TEXT REFERENCES tasks(id) ON DELETE RESTRICT,
  actor_session_id TEXT REFERENCES sessions(id) ON DELETE RESTRICT,
  type TEXT NOT NULL,
  payload_json TEXT NOT NULL CHECK(json_valid(payload_json)),
  correlation_id TEXT NOT NULL,
  created_at TEXT NOT NULL
) STRICT;
CREATE INDEX ix_events_task ON events(task_id,seq);
CREATE TRIGGER trg_events_immutable_update BEFORE UPDATE ON events
BEGIN SELECT RAISE(ABORT,'events are append-only'); END;
CREATE TRIGGER trg_events_immutable_delete BEFORE DELETE ON events
BEGIN SELECT RAISE(ABORT,'events are append-only'); END;

CREATE TABLE idempotency_records (
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE RESTRICT,
  operation TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  input_sha256 TEXT NOT NULL CHECK(length(input_sha256)=64),
  output_json TEXT NOT NULL CHECK(json_valid(output_json)),
  created_at TEXT NOT NULL,
  PRIMARY KEY(session_id,operation,idempotency_key)
) STRICT;

CREATE TABLE outbox (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  event_seq INTEGER NOT NULL REFERENCES events(seq) ON DELETE RESTRICT,
  channel TEXT NOT NULL,
  payload_json TEXT NOT NULL CHECK(json_valid(payload_json)),
  attempts INTEGER NOT NULL DEFAULT 0 CHECK(attempts>=0),
  next_attempt_at TEXT,
  delivered_at TEXT,
  UNIQUE(event_seq,channel)
) STRICT;
CREATE INDEX ix_outbox_ready ON outbox(delivered_at,next_attempt_at,id);

CREATE TABLE delivery_records (
  id TEXT PRIMARY KEY NOT NULL,
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE RESTRICT,
  delivered_by_session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE RESTRICT,
  kind TEXT NOT NULL CHECK(kind IN ('handoff','merge','deploy')),
  target_ref TEXT,
  commit_oid TEXT CHECK(commit_oid IS NULL OR length(commit_oid) IN (40,64)),
  metadata_json TEXT NOT NULL CHECK(json_valid(metadata_json)),
  created_at TEXT NOT NULL
) STRICT;

-- Validate that task active artifact pointers are never cross-task.
CREATE TRIGGER trg_task_active_plan_scope BEFORE UPDATE OF current_plan_id ON tasks
WHEN NEW.current_plan_id IS NOT NULL
BEGIN
 SELECT RAISE(ABORT,'active plan belongs to another task')
 WHERE NOT EXISTS(SELECT 1 FROM artifacts WHERE id=NEW.current_plan_id AND task_id=NEW.id AND kind='plan');
END;
CREATE TRIGGER trg_task_active_work_scope BEFORE UPDATE OF current_work_id ON tasks
WHEN NEW.current_work_id IS NOT NULL
BEGIN
 SELECT RAISE(ABORT,'active work belongs to another task')
 WHERE NOT EXISTS(SELECT 1 FROM artifacts WHERE id=NEW.current_work_id AND task_id=NEW.id AND kind='work');
END;
CREATE TRIGGER trg_task_active_contract_scope BEFORE UPDATE OF current_contract_id ON tasks
WHEN NEW.current_contract_id IS NOT NULL
BEGIN
 SELECT RAISE(ABORT,'active contract belongs to another task')
 WHERE NOT EXISTS(SELECT 1 FROM contracts WHERE id=NEW.current_contract_id AND task_id=NEW.id);
END;

-- Immutable source-of-truth documents. Never mutate prior revisions.
CREATE TRIGGER trg_contracts_immutable_update BEFORE UPDATE ON contracts BEGIN SELECT RAISE(ABORT,'immutable contract'); END;
CREATE TRIGGER trg_contracts_immutable_delete BEFORE DELETE ON contracts BEGIN SELECT RAISE(ABORT,'immutable contract'); END;
CREATE TRIGGER trg_artifacts_immutable_update BEFORE UPDATE ON artifacts BEGIN SELECT RAISE(ABORT,'immutable artifact'); END;
CREATE TRIGGER trg_artifacts_immutable_delete BEFORE DELETE ON artifacts BEGIN SELECT RAISE(ABORT,'immutable artifact'); END;
CREATE TRIGGER trg_reviews_immutable_update BEFORE UPDATE ON reviews BEGIN SELECT RAISE(ABORT,'immutable review'); END;
CREATE TRIGGER trg_reviews_immutable_delete BEFORE DELETE ON reviews BEGIN SELECT RAISE(ABORT,'immutable review'); END;
CREATE TRIGGER trg_objects_immutable_update BEFORE UPDATE ON objects BEGIN SELECT RAISE(ABORT,'immutable evidence'); END;
CREATE TRIGGER trg_objects_immutable_delete BEFORE DELETE ON objects BEGIN SELECT RAISE(ABORT,'immutable evidence'); END;

-- Cross-scope consistency. These complement, but cannot replace, application guards.
CREATE TRIGGER trg_check_requirement_same_contract BEFORE INSERT ON check_requirements
BEGIN
  SELECT RAISE(ABORT,'check requirement must share contract')
  WHERE (SELECT contract_id FROM acceptance_checks WHERE id=NEW.check_id) IS NOT
        (SELECT contract_id FROM requirements WHERE id=NEW.requirement_id);
END;
CREATE TRIGGER trg_artifact_requirement_same_contract BEFORE INSERT ON artifact_requirements
BEGIN
  SELECT RAISE(ABORT,'artifact requirement must share contract')
  WHERE (SELECT contract_id FROM artifacts WHERE id=NEW.artifact_id) IS NOT
        (SELECT contract_id FROM requirements WHERE id=NEW.requirement_id);
END;
CREATE TRIGGER trg_snapshot_project_scope BEFORE INSERT ON snapshots
BEGIN
  SELECT RAISE(ABORT,'snapshot binding must belong to task project')
  WHERE (SELECT project_id FROM tasks WHERE id=NEW.task_id) IS NOT
        (SELECT project_id FROM repository_bindings WHERE id=NEW.repository_binding_id);
END;
CREATE TRIGGER trg_policy_project_scope BEFORE UPDATE OF active_policy_id ON projects
WHEN NEW.active_policy_id IS NOT NULL
BEGIN
  SELECT RAISE(ABORT,'active policy must belong to project')
  WHERE NOT EXISTS(SELECT 1 FROM policies WHERE id=NEW.active_policy_id AND project_id=NEW.id);
END;
CREATE TRIGGER trg_task_policy_project_scope BEFORE UPDATE OF active_policy_id ON tasks
WHEN NEW.active_policy_id IS NOT NULL
BEGIN
  SELECT RAISE(ABORT,'task policy must belong to project')
  WHERE NOT EXISTS(SELECT 1 FROM policies WHERE id=NEW.active_policy_id AND project_id=NEW.project_id);
END;
CREATE TRIGGER trg_artifact_plan_correct_kind BEFORE INSERT ON artifacts
WHEN NEW.plan_artifact_id IS NOT NULL
BEGIN
  SELECT RAISE(ABORT,'work must reference plan artifact')
  WHERE NOT EXISTS(SELECT 1 FROM artifacts WHERE id=NEW.plan_artifact_id AND kind='plan' AND task_id=NEW.task_id AND contract_id=NEW.contract_id);
END;
CREATE TRIGGER trg_review_scope BEFORE INSERT ON reviews
BEGIN
  SELECT RAISE(ABORT,'review hash or snapshot mismatch')
  WHERE NEW.artifact_sha256 IS NOT (SELECT body_sha256 FROM artifacts WHERE id=NEW.artifact_id)
  OR NEW.snapshot_id IS NOT (SELECT snapshot_id FROM artifacts WHERE id=NEW.artifact_id);
  SELECT RAISE(ABORT,'reviewer cannot be artifact author')
  WHERE (SELECT agent_id FROM sessions WHERE id=NEW.reviewer_session_id) IS
        (SELECT agent_id FROM sessions WHERE id=(SELECT created_by_session_id FROM artifacts WHERE id=NEW.artifact_id));
END;
CREATE TRIGGER trg_review_policy_scope BEFORE INSERT ON reviews
WHEN NEW.policy_id IS NOT NULL
BEGIN
  SELECT RAISE(ABORT,'review policy belongs to another project')
  WHERE (SELECT project_id FROM policies WHERE id=NEW.policy_id) IS NOT
        (SELECT project_id FROM tasks WHERE id=NEW.task_id);
END;
CREATE TRIGGER trg_check_run_scope BEFORE INSERT ON check_runs
BEGIN
  SELECT RAISE(ABORT,'check run must match contract and task')
  WHERE (SELECT contract_id FROM acceptance_checks WHERE id=NEW.check_id) IS NOT NEW.contract_id
  OR (SELECT task_id FROM contracts WHERE id=NEW.contract_id) IS NOT NEW.task_id
  OR (SELECT task_id FROM snapshots WHERE id=NEW.snapshot_id) IS NOT NEW.task_id;
END;
CREATE TRIGGER trg_finding_requirement_scope BEFORE INSERT ON findings
WHEN NEW.requirement_id IS NOT NULL
BEGIN
  SELECT RAISE(ABORT,'finding requirement must match review contract')
  WHERE (SELECT contract_id FROM requirements WHERE id=NEW.requirement_id) IS NOT
        (SELECT contract_id FROM artifacts WHERE id=(SELECT artifact_id FROM reviews WHERE id=NEW.review_id));
END;
CREATE TRIGGER trg_resolution_same_task BEFORE INSERT ON finding_resolutions
BEGIN
  SELECT RAISE(ABORT,'resolving artifact must belong to same task')
  WHERE (SELECT task_id FROM artifacts WHERE id=NEW.resolving_artifact_id) IS NOT
        (SELECT task_id FROM reviews WHERE id=(SELECT review_id FROM findings WHERE id=NEW.finding_id));
END;
CREATE TRIGGER trg_session_resume_same_agent BEFORE INSERT ON sessions
WHEN NEW.resumed_from_session_id IS NOT NULL
BEGIN
  SELECT RAISE(ABORT,'resumed session must belong to same agent')
  WHERE (SELECT agent_id FROM sessions WHERE id=NEW.resumed_from_session_id) IS NOT NEW.agent_id;
END;
CREATE TRIGGER trg_review_draft_target BEFORE INSERT ON drafts
WHEN NEW.kind='review'
BEGIN
  SELECT RAISE(ABORT,'review draft must target task artifact')
  WHERE (SELECT task_id FROM artifacts WHERE id=NEW.target_artifact_id) IS NOT NEW.task_id;
END;
CREATE TRIGGER trg_dependency_updates_forbidden BEFORE UPDATE ON task_dependencies
BEGIN SELECT RAISE(ABORT,'dependencies cannot be updated; remove and re-add with a cycle check'); END;
CREATE TRIGGER trg_dependency_parent_change_forbidden BEFORE UPDATE OF project_id ON tasks
BEGIN SELECT RAISE(ABORT,'project ownership of a task is immutable'); END;

-- Freeze source-of-truth rows. Drafts, task pointers and delivery status stay mutable.
CREATE TRIGGER trg_policies_immutable_update BEFORE UPDATE ON policies BEGIN SELECT RAISE(ABORT,'immutable policy'); END;
CREATE TRIGGER trg_policies_immutable_delete BEFORE DELETE ON policies BEGIN SELECT RAISE(ABORT,'immutable policy'); END;
CREATE TRIGGER trg_requirements_immutable_update BEFORE UPDATE ON requirements BEGIN SELECT RAISE(ABORT,'immutable requirement'); END;
CREATE TRIGGER trg_requirements_immutable_delete BEFORE DELETE ON requirements BEGIN SELECT RAISE(ABORT,'immutable requirement'); END;
CREATE TRIGGER trg_acceptance_checks_immutable_update BEFORE UPDATE ON acceptance_checks BEGIN SELECT RAISE(ABORT,'immutable check definition'); END;
CREATE TRIGGER trg_acceptance_checks_immutable_delete BEFORE DELETE ON acceptance_checks BEGIN SELECT RAISE(ABORT,'immutable check definition'); END;
CREATE TRIGGER trg_snapshots_immutable_update BEFORE UPDATE ON snapshots BEGIN SELECT RAISE(ABORT,'immutable snapshot'); END;
CREATE TRIGGER trg_snapshots_immutable_delete BEFORE DELETE ON snapshots BEGIN SELECT RAISE(ABORT,'immutable snapshot'); END;
CREATE TRIGGER trg_findings_immutable_update BEFORE UPDATE ON findings BEGIN SELECT RAISE(ABORT,'immutable finding'); END;
CREATE TRIGGER trg_findings_immutable_delete BEFORE DELETE ON findings BEGIN SELECT RAISE(ABORT,'immutable finding'); END;
CREATE TRIGGER trg_finding_resolutions_immutable_update BEFORE UPDATE ON finding_resolutions BEGIN SELECT RAISE(ABORT,'immutable resolution'); END;
CREATE TRIGGER trg_finding_resolutions_immutable_delete BEFORE DELETE ON finding_resolutions BEGIN SELECT RAISE(ABORT,'immutable resolution'); END;
CREATE TRIGGER trg_messages_immutable_update BEFORE UPDATE ON messages BEGIN SELECT RAISE(ABORT,'immutable message'); END;
CREATE TRIGGER trg_messages_immutable_delete BEFORE DELETE ON messages BEGIN SELECT RAISE(ABORT,'immutable message'); END;
CREATE TRIGGER trg_deliveries_immutable_update BEFORE UPDATE ON delivery_records BEGIN SELECT RAISE(ABORT,'immutable delivery receipt'); END;
CREATE TRIGGER trg_deliveries_immutable_delete BEFORE DELETE ON delivery_records BEGIN SELECT RAISE(ABORT,'immutable delivery receipt'); END;

-- Freeze relation rows that define immutable, revision-specific mappings.
CREATE TRIGGER trg_check_requirements_immutable_update BEFORE UPDATE ON check_requirements BEGIN SELECT RAISE(ABORT,'immutable check mapping'); END;
CREATE TRIGGER trg_check_requirements_immutable_delete BEFORE DELETE ON check_requirements BEGIN SELECT RAISE(ABORT,'immutable check mapping'); END;
CREATE TRIGGER trg_artifact_requirements_immutable_update BEFORE UPDATE ON artifact_requirements BEGIN SELECT RAISE(ABORT,'immutable artifact mapping'); END;
CREATE TRIGGER trg_artifact_requirements_immutable_delete BEFORE DELETE ON artifact_requirements BEGIN SELECT RAISE(ABORT,'immutable artifact mapping'); END;
CREATE TRIGGER trg_installation_immutable_update BEFORE UPDATE ON installation BEGIN SELECT RAISE(ABORT,'immutable installation identity'); END;
CREATE TRIGGER trg_installation_immutable_delete BEFORE DELETE ON installation BEGIN SELECT RAISE(ABORT,'immutable installation identity'); END;
CREATE TRIGGER trg_migration_immutable_update BEFORE UPDATE ON schema_migrations BEGIN SELECT RAISE(ABORT,'immutable migration history'); END;
CREATE TRIGGER trg_migration_immutable_delete BEFORE DELETE ON schema_migrations BEGIN SELECT RAISE(ABORT,'immutable migration history'); END;
CREATE TRIGGER trg_idempotency_immutable_update BEFORE UPDATE ON idempotency_records BEGIN SELECT RAISE(ABORT,'immutable idempotency receipt'); END;
CREATE TRIGGER trg_idempotency_immutable_delete BEFORE DELETE ON idempotency_records BEGIN SELECT RAISE(ABORT,'immutable idempotency receipt'); END;
CREATE TRIGGER trg_session_agent_immutable BEFORE UPDATE OF agent_id ON sessions BEGIN SELECT RAISE(ABORT,'session agent identity cannot change'); END;
CREATE TRIGGER trg_binding_owner_immutable BEFORE UPDATE OF project_id ON repository_bindings BEGIN SELECT RAISE(ABORT,'repository binding project immutable'); END;
CREATE TRIGGER trg_agents_provider_immutable BEFORE UPDATE OF provider,model ON agents BEGIN SELECT RAISE(ABORT,'agent provider/model immutable'); END;
CREATE TRIGGER trg_task_owner_immutable BEFORE UPDATE OF created_by_session_id ON tasks BEGIN SELECT RAISE(ABORT,'task creator immutable'); END;
CREATE TRIGGER trg_task_id_immutable BEFORE UPDATE OF id ON tasks BEGIN SELECT RAISE(ABORT,'task ID immutable'); END;
CREATE TRIGGER trg_session_id_immutable BEFORE UPDATE OF id ON sessions BEGIN SELECT RAISE(ABORT,'session ID immutable'); END;
CREATE TRIGGER trg_agent_id_immutable BEFORE UPDATE OF id ON agents BEGIN SELECT RAISE(ABORT,'agent ID immutable'); END;
CREATE TRIGGER trg_project_id_immutable BEFORE UPDATE OF id ON projects BEGIN SELECT RAISE(ABORT,'project ID immutable'); END;

-- Remaining application guards: actor/session authorization, lease fencing,
-- current-revision/transition proof, unique accepted result and exactly-matching
-- acceptance-check execution environment.
