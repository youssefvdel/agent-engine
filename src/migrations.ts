/** Migration 1: the smallest complete CLI-first, two-agent collaboration kernel.
 * The 29-table target design in db/schema-target.sql is NOT installed here.
 */
export type Migration = {
  readonly version: number;
  readonly name: string;
  readonly sql: string;
};
export const INITIAL_SCHEMA = `
CREATE TABLE installation (
  singleton INTEGER NOT NULL PRIMARY KEY CHECK(singleton=1),
  id TEXT NOT NULL UNIQUE,
  created_at TEXT NOT NULL
) STRICT;
CREATE TABLE schema_migrations (
  version INTEGER NOT NULL PRIMARY KEY,
  checksum TEXT NOT NULL CHECK(length(checksum)=64),
  installed_at TEXT NOT NULL
) STRICT;
CREATE TABLE projects (
  id TEXT NOT NULL PRIMARY KEY,
  name TEXT NOT NULL CHECK(length(name) BETWEEN 1 AND 150),
  status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','archived')),
  version INTEGER NOT NULL DEFAULT 0 CHECK(version>=0),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
) STRICT;
CREATE TABLE repository_bindings (
  id TEXT NOT NULL PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE RESTRICT,
  machine_id TEXT NOT NULL,
  absolute_path TEXT NOT NULL,
  git_dir TEXT NOT NULL,
  object_format TEXT NOT NULL CHECK(object_format IN ('sha1','sha256')),
  verified_at TEXT NOT NULL,
  UNIQUE(machine_id,absolute_path),
  UNIQUE(project_id,machine_id,git_dir)
) STRICT;
CREATE TABLE agents (
  id TEXT NOT NULL PRIMARY KEY,
  display_name TEXT NOT NULL CHECK(length(display_name) BETWEEN 1 AND 120),
  provider TEXT NOT NULL,
  model TEXT,
  enabled INTEGER NOT NULL DEFAULT 1 CHECK(enabled IN (0,1)),
  created_at TEXT NOT NULL
) STRICT;
CREATE TABLE sessions (
  id TEXT NOT NULL PRIMARY KEY,
  agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE RESTRICT,
  adapter TEXT NOT NULL CHECK(adapter IN ('cli','opencode','mcp','external')),
  external_ref TEXT,
  status TEXT NOT NULL CHECK(status IN ('active','closed')),
  created_at TEXT NOT NULL,
  last_seen_at TEXT NOT NULL
) STRICT;
CREATE UNIQUE INDEX ux_external_session ON sessions(agent_id,adapter,external_ref)
 WHERE external_ref IS NOT NULL;
CREATE TABLE tasks (
  id TEXT NOT NULL PRIMARY KEY,
  project_id TEXT NOT NULL REFERENCES projects(id) ON DELETE RESTRICT,
  title TEXT NOT NULL CHECK(length(title) BETWEEN 1 AND 200),
  goal TEXT NOT NULL CHECK(length(goal) BETWEEN 1 AND 16000),
  stage TEXT NOT NULL DEFAULT 'draft' CHECK(stage IN
    ('draft','researching','planning','plan_review','building','verifying',
     'work_review','verified','delivered','canceled')),
  version INTEGER NOT NULL DEFAULT 0 CHECK(version>=0),
  created_by_session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE RESTRICT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
) STRICT;
CREATE INDEX ix_tasks_by_project ON tasks(project_id,created_at,id);
CREATE TABLE assignments (
  id TEXT NOT NULL PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE RESTRICT,
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE RESTRICT,
  role TEXT NOT NULL CHECK(role IN ('orchestrator','explorer','planner','builder','judge')),
  status TEXT NOT NULL CHECK(status IN ('offered','active','released','expired','revoked')),
  lease_epoch INTEGER NOT NULL DEFAULT 1 CHECK(lease_epoch>0),
  lease_expires_at TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
) STRICT;
CREATE UNIQUE INDEX ux_live_assignment ON assignments(task_id,role)
 WHERE status IN ('offered','active');
CREATE INDEX ix_assignment_session ON assignments(session_id,status);
CREATE TABLE messages (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  sender_session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE RESTRICT,
  task_id TEXT REFERENCES tasks(id) ON DELETE RESTRICT,
  body TEXT NOT NULL CHECK(length(body) BETWEEN 1 AND 16000),
  kind TEXT NOT NULL CHECK(kind IN ('plain','task_notice','review_request','review_result','system')),
  idempotency_key TEXT,
  created_at TEXT NOT NULL
) STRICT;
CREATE UNIQUE INDEX ux_message_dedupe ON messages(sender_session_id,idempotency_key)
 WHERE idempotency_key IS NOT NULL;
CREATE TABLE message_deliveries (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  message_id INTEGER NOT NULL REFERENCES messages(id) ON DELETE RESTRICT,
  target_session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE RESTRICT,
  status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','acked')),
  acknowledged_at TEXT,
  UNIQUE(message_id,target_session_id),
  CHECK((status='acked' AND acknowledged_at IS NOT NULL) OR
        (status='pending' AND acknowledged_at IS NULL))
) STRICT;
CREATE INDEX ix_inbox ON message_deliveries(target_session_id,status,id);
CREATE TABLE events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  task_id TEXT REFERENCES tasks(id) ON DELETE RESTRICT,
  actor_session_id TEXT REFERENCES sessions(id) ON DELETE RESTRICT,
  type TEXT NOT NULL,
  payload_json TEXT NOT NULL CHECK(json_valid(payload_json)),
  created_at TEXT NOT NULL
) STRICT;
CREATE INDEX ix_event_task ON events(task_id,seq);
CREATE TRIGGER immutable_event_update BEFORE UPDATE ON events BEGIN SELECT RAISE(ABORT,'immutable event'); END;
CREATE TRIGGER immutable_event_delete BEFORE DELETE ON events BEGIN SELECT RAISE(ABORT,'immutable event'); END;
CREATE TRIGGER immutable_message_update BEFORE UPDATE ON messages BEGIN SELECT RAISE(ABORT,'immutable message'); END;
CREATE TRIGGER immutable_message_delete BEFORE DELETE ON messages BEGIN SELECT RAISE(ABORT,'immutable message'); END;
CREATE TRIGGER immutable_project_identity BEFORE UPDATE OF id ON projects BEGIN SELECT RAISE(ABORT,'immutable project ID'); END;
CREATE TRIGGER immutable_task_identity BEFORE UPDATE OF id,project_id ON tasks BEGIN SELECT RAISE(ABORT,'immutable task identity'); END;
CREATE TRIGGER immutable_agent_identity BEFORE UPDATE OF id,provider,model ON agents BEGIN SELECT RAISE(ABORT,'immutable agent identity'); END;
CREATE TRIGGER immutable_session_identity BEFORE UPDATE OF id,agent_id ON sessions BEGIN SELECT RAISE(ABORT,'immutable session identity'); END;
CREATE TRIGGER immutable_binding_owner BEFORE UPDATE OF project_id ON repository_bindings BEGIN SELECT RAISE(ABORT,'immutable binding owner'); END;
`;

/** Migration 2: typed contract drafts, immutable sealed contracts,
 * requirements, argv acceptance checks, task lanes/pause, and assignment guards.
 */
export const MIGRATION_2_CONTRACTS = `
ALTER TABLE tasks ADD COLUMN lane TEXT NOT NULL DEFAULT 'feature' CHECK(lane IN ('patch','feature'));
ALTER TABLE tasks ADD COLUMN paused INTEGER NOT NULL DEFAULT 0 CHECK(paused IN (0,1));

CREATE TABLE contracts (
  id TEXT NOT NULL PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE RESTRICT,
  revision INTEGER NOT NULL CHECK(revision>0),
  goal TEXT NOT NULL CHECK(length(goal) BETWEEN 1 AND 16000),
  research_waived INTEGER NOT NULL DEFAULT 0 CHECK(research_waived IN (0,1)),
  waiver_reason TEXT,
  digest TEXT NOT NULL CHECK(length(digest)=64),
  sealed_by_session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE RESTRICT,
  sealed_at TEXT NOT NULL,
  UNIQUE(task_id,revision),
  CHECK((research_waived=0 AND waiver_reason IS NULL) OR
        (research_waived=1 AND waiver_reason IS NOT NULL AND length(waiver_reason) BETWEEN 1 AND 500))
) STRICT;

ALTER TABLE tasks ADD COLUMN current_contract_id TEXT REFERENCES contracts(id) ON DELETE RESTRICT;

CREATE TABLE contract_drafts (
  id TEXT NOT NULL PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE RESTRICT,
  owner_session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE RESTRICT,
  status TEXT NOT NULL DEFAULT 'editing' CHECK(status IN ('editing','sealed','abandoned')),
  version INTEGER NOT NULL DEFAULT 0 CHECK(version>=0),
  goal TEXT NOT NULL CHECK(length(goal) BETWEEN 1 AND 16000),
  research_waived INTEGER NOT NULL DEFAULT 0 CHECK(research_waived IN (0,1)),
  waiver_reason TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  CHECK((research_waived=0 AND waiver_reason IS NULL) OR
        (research_waived=1 AND waiver_reason IS NOT NULL AND length(waiver_reason) BETWEEN 1 AND 500))
) STRICT;
CREATE UNIQUE INDEX ux_one_active_contract_draft ON contract_drafts(task_id)
 WHERE status='editing';

CREATE TABLE contract_draft_reqs (
  draft_id TEXT NOT NULL REFERENCES contract_drafts(id) ON DELETE CASCADE,
  req_key TEXT NOT NULL CHECK(length(req_key) BETWEEN 1 AND 40),
  title TEXT NOT NULL CHECK(length(title) BETWEEN 1 AND 200),
  detail TEXT NOT NULL CHECK(length(detail) BETWEEN 1 AND 4000),
  mandatory INTEGER NOT NULL DEFAULT 1 CHECK(mandatory IN (0,1)),
  PRIMARY KEY(draft_id,req_key)
) STRICT;

CREATE TABLE contract_draft_checks (
  draft_id TEXT NOT NULL REFERENCES contract_drafts(id) ON DELETE CASCADE,
  check_key TEXT NOT NULL CHECK(length(check_key) BETWEEN 1 AND 40),
  title TEXT NOT NULL CHECK(length(title) BETWEEN 1 AND 200),
  argv_json TEXT NOT NULL CHECK(json_valid(argv_json) AND json_type(argv_json)='array' AND json_array_length(argv_json)>0 AND length(argv_json)<=4096),
  cwd_rel TEXT NOT NULL DEFAULT '.' CHECK(length(cwd_rel) BETWEEN 1 AND 500),
  timeout_sec INTEGER NOT NULL DEFAULT 60 CHECK(timeout_sec BETWEEN 1 AND 600),
  mandatory INTEGER NOT NULL DEFAULT 1 CHECK(mandatory IN (0,1)),
  req_keys_json TEXT NOT NULL CHECK(json_valid(req_keys_json) AND json_type(req_keys_json)='array' AND length(req_keys_json)<=2048),
  PRIMARY KEY(draft_id,check_key)
) STRICT;

CREATE TABLE requirements (
  id TEXT NOT NULL PRIMARY KEY,
  contract_id TEXT NOT NULL REFERENCES contracts(id) ON DELETE RESTRICT,
  req_key TEXT NOT NULL CHECK(length(req_key) BETWEEN 1 AND 40),
  title TEXT NOT NULL CHECK(length(title) BETWEEN 1 AND 200),
  detail TEXT NOT NULL CHECK(length(detail) BETWEEN 1 AND 4000),
  mandatory INTEGER NOT NULL CHECK(mandatory IN (0,1)),
  UNIQUE(contract_id,req_key),
  UNIQUE(contract_id,id)
) STRICT;

CREATE TABLE acceptance_checks (
  id TEXT NOT NULL PRIMARY KEY,
  contract_id TEXT NOT NULL REFERENCES contracts(id) ON DELETE RESTRICT,
  check_key TEXT NOT NULL CHECK(length(check_key) BETWEEN 1 AND 40),
  title TEXT NOT NULL CHECK(length(title) BETWEEN 1 AND 200),
  argv_json TEXT NOT NULL CHECK(json_valid(argv_json) AND json_type(argv_json)='array' AND json_array_length(argv_json)>0 AND length(argv_json)<=4096),
  cwd_rel TEXT NOT NULL CHECK(length(cwd_rel) BETWEEN 1 AND 500),
  timeout_sec INTEGER NOT NULL CHECK(timeout_sec BETWEEN 1 AND 600),
  mandatory INTEGER NOT NULL CHECK(mandatory IN (0,1)),
  definition_sha256 TEXT NOT NULL CHECK(length(definition_sha256)=64),
  UNIQUE(contract_id,check_key),
  UNIQUE(contract_id,id)
) STRICT;

CREATE TABLE check_requirements (
  contract_id TEXT NOT NULL,
  check_id TEXT NOT NULL,
  requirement_id TEXT NOT NULL,
  PRIMARY KEY(check_id,requirement_id),
  FOREIGN KEY(contract_id,check_id) REFERENCES acceptance_checks(contract_id,id) ON DELETE RESTRICT,
  FOREIGN KEY(contract_id,requirement_id) REFERENCES requirements(contract_id,id) ON DELETE RESTRICT
) STRICT;

CREATE TRIGGER immutable_contract_update BEFORE UPDATE ON contracts BEGIN SELECT RAISE(ABORT,'immutable contract'); END;
CREATE TRIGGER immutable_contract_delete BEFORE DELETE ON contracts BEGIN SELECT RAISE(ABORT,'immutable contract'); END;
CREATE TRIGGER immutable_requirement_update BEFORE UPDATE ON requirements BEGIN SELECT RAISE(ABORT,'immutable requirement'); END;
CREATE TRIGGER immutable_requirement_delete BEFORE DELETE ON requirements BEGIN SELECT RAISE(ABORT,'immutable requirement'); END;
CREATE TRIGGER immutable_check_update BEFORE UPDATE ON acceptance_checks BEGIN SELECT RAISE(ABORT,'immutable check'); END;
CREATE TRIGGER immutable_check_delete BEFORE DELETE ON acceptance_checks BEGIN SELECT RAISE(ABORT,'immutable check'); END;
CREATE TRIGGER immutable_check_req_update BEFORE UPDATE ON check_requirements BEGIN SELECT RAISE(ABORT,'immutable check link'); END;
CREATE TRIGGER immutable_check_req_delete BEFORE DELETE ON check_requirements BEGIN SELECT RAISE(ABORT,'immutable check link'); END;

CREATE TRIGGER guard_contract_draft_update BEFORE UPDATE ON contract_drafts
BEGIN
  SELECT RAISE(ABORT,'sealed or abandoned draft is immutable') WHERE OLD.status IN ('sealed','abandoned');
  SELECT RAISE(ABORT,'immutable draft identity') WHERE NEW.id<>OLD.id OR NEW.task_id<>OLD.task_id OR NEW.owner_session_id<>OLD.owner_session_id;
END;
CREATE TRIGGER guard_contract_draft_req_insert BEFORE INSERT ON contract_draft_reqs
WHEN (SELECT status FROM contract_drafts WHERE id=NEW.draft_id)<>'editing'
BEGIN SELECT RAISE(ABORT,'draft not editable'); END;
CREATE TRIGGER guard_contract_draft_req_update BEFORE UPDATE ON contract_draft_reqs
WHEN (SELECT status FROM contract_drafts WHERE id=OLD.draft_id)<>'editing'
BEGIN SELECT RAISE(ABORT,'draft not editable'); END;
CREATE TRIGGER guard_contract_draft_req_delete BEFORE DELETE ON contract_draft_reqs
WHEN (SELECT status FROM contract_drafts WHERE id=OLD.draft_id)<>'editing'
BEGIN SELECT RAISE(ABORT,'draft not editable'); END;
CREATE TRIGGER guard_contract_draft_check_insert BEFORE INSERT ON contract_draft_checks
WHEN (SELECT status FROM contract_drafts WHERE id=NEW.draft_id)<>'editing'
BEGIN SELECT RAISE(ABORT,'draft not editable'); END;
CREATE TRIGGER guard_contract_draft_check_update BEFORE UPDATE ON contract_draft_checks
WHEN (SELECT status FROM contract_drafts WHERE id=OLD.draft_id)<>'editing'
BEGIN SELECT RAISE(ABORT,'draft not editable'); END;
CREATE TRIGGER guard_contract_draft_check_delete BEFORE DELETE ON contract_draft_checks
WHEN (SELECT status FROM contract_drafts WHERE id=OLD.draft_id)<>'editing'
BEGIN SELECT RAISE(ABORT,'draft not editable'); END;

CREATE TRIGGER guard_task_contract_scope BEFORE UPDATE OF current_contract_id ON tasks
WHEN NEW.current_contract_id IS NOT NULL
 AND NOT EXISTS (SELECT 1 FROM contracts WHERE id=NEW.current_contract_id AND task_id=NEW.id)
BEGIN SELECT RAISE(ABORT,'contract does not belong to task'); END;

CREATE TRIGGER guard_assignment_identity_and_transition BEFORE UPDATE ON assignments
BEGIN
  SELECT RAISE(ABORT,'immutable assignment identity')
   WHERE NEW.id<>OLD.id OR NEW.task_id<>OLD.task_id OR NEW.session_id<>OLD.session_id OR NEW.role<>OLD.role OR NEW.lease_epoch<>OLD.lease_epoch;
  SELECT RAISE(ABORT,'terminal assignment cannot transition')
   WHERE OLD.status IN ('released','expired','revoked') AND NEW.status<>OLD.status;
  SELECT RAISE(ABORT,'active assignment cannot revert to offered')
   WHERE OLD.status='active' AND NEW.status='offered';
END;
`;

export const MIGRATION_3_WORKFLOW = `
CREATE TABLE snapshots (
  id TEXT NOT NULL PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE RESTRICT,
  repository_binding_id TEXT NOT NULL REFERENCES repository_bindings(id) ON DELETE RESTRICT,
  commit_oid TEXT NOT NULL,
  tree_oid TEXT NOT NULL,
  object_format TEXT NOT NULL CHECK(object_format IN ('sha1','sha256')),
  source_ref TEXT,
  git_status_sha256 TEXT NOT NULL CHECK(length(git_status_sha256)=64),
  captured_at TEXT NOT NULL,
  UNIQUE(task_id, id),
  CHECK((object_format='sha1' AND length(commit_oid)=40 AND length(tree_oid)=40) OR
        (object_format='sha256' AND length(commit_oid)=64 AND length(tree_oid)=64))
) STRICT;
CREATE INDEX ix_snapshots_task_commit ON snapshots(task_id, commit_oid);

CREATE TABLE artifacts (
  id TEXT NOT NULL PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE RESTRICT,
  kind TEXT NOT NULL CHECK(kind IN ('research','plan','work')),
  revision INTEGER NOT NULL CHECK(revision>=1),
  contract_id TEXT NOT NULL REFERENCES contracts(id) ON DELETE RESTRICT,
  plan_artifact_id TEXT REFERENCES artifacts(id) ON DELETE RESTRICT,
  snapshot_id TEXT REFERENCES snapshots(id) ON DELETE RESTRICT,
  created_by_session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE RESTRICT,
  summary TEXT NOT NULL CHECK(length(summary) BETWEEN 1 AND 2000),
  body_json TEXT NOT NULL CHECK(json_valid(body_json) AND json_type(body_json)='object'),
  body_sha256 TEXT NOT NULL CHECK(length(body_sha256)=64),
  created_at TEXT NOT NULL,
  UNIQUE(task_id, kind, revision),
  UNIQUE(task_id, id),
  FOREIGN KEY(task_id, plan_artifact_id) REFERENCES artifacts(task_id, id) ON DELETE RESTRICT,
  FOREIGN KEY(task_id, snapshot_id) REFERENCES snapshots(task_id, id) ON DELETE RESTRICT,
  CHECK((kind='work' AND snapshot_id IS NOT NULL) OR
        (kind<>'work' AND snapshot_id IS NULL AND plan_artifact_id IS NULL))
) STRICT;
CREATE INDEX ix_artifacts_task_kind_rev ON artifacts(task_id, kind, revision DESC);

ALTER TABLE tasks ADD COLUMN current_plan_id TEXT REFERENCES artifacts(id) ON DELETE RESTRICT;
ALTER TABLE tasks ADD COLUMN current_work_id TEXT REFERENCES artifacts(id) ON DELETE RESTRICT;

CREATE TABLE research_drafts (
  id TEXT NOT NULL PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE RESTRICT,
  owner_session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE RESTRICT,
  contract_id TEXT NOT NULL REFERENCES contracts(id) ON DELETE RESTRICT,
  status TEXT NOT NULL DEFAULT 'editing' CHECK(status IN ('editing','sealed','abandoned')),
  version INTEGER NOT NULL DEFAULT 0 CHECK(version>=0),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
) STRICT;
CREATE UNIQUE INDEX ux_one_active_research_draft ON research_drafts(task_id)
 WHERE status='editing';

CREATE TABLE research_draft_items (
  draft_id TEXT NOT NULL REFERENCES research_drafts(id) ON DELETE CASCADE,
  item_key TEXT NOT NULL CHECK(length(item_key) BETWEEN 1 AND 40),
  source TEXT NOT NULL CHECK(length(source) BETWEEN 1 AND 500),
  summary TEXT NOT NULL CHECK(length(summary) BETWEEN 1 AND 4000),
  req_key TEXT CHECK(req_key IS NULL OR length(req_key) BETWEEN 1 AND 40),
  PRIMARY KEY(draft_id, item_key)
) STRICT;

CREATE TABLE plan_drafts (
  id TEXT NOT NULL PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE RESTRICT,
  owner_session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE RESTRICT,
  contract_id TEXT NOT NULL REFERENCES contracts(id) ON DELETE RESTRICT,
  status TEXT NOT NULL DEFAULT 'editing' CHECK(status IN ('editing','sealed','abandoned')),
  version INTEGER NOT NULL DEFAULT 0 CHECK(version>=0),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
) STRICT;
CREATE UNIQUE INDEX ux_one_active_plan_draft ON plan_drafts(task_id)
 WHERE status='editing';

CREATE TABLE plan_draft_steps (
  draft_id TEXT NOT NULL REFERENCES plan_drafts(id) ON DELETE CASCADE,
  step_key TEXT NOT NULL CHECK(length(step_key) BETWEEN 1 AND 40),
  sort_order INTEGER NOT NULL CHECK(sort_order>=1),
  title TEXT NOT NULL CHECK(length(title) BETWEEN 1 AND 200),
  detail TEXT NOT NULL CHECK(length(detail) BETWEEN 1 AND 4000),
  req_keys_json TEXT NOT NULL CHECK(json_valid(req_keys_json) AND json_type(req_keys_json)='array' AND length(req_keys_json)<=2048),
  PRIMARY KEY(draft_id, step_key)
) STRICT;

CREATE TABLE artifact_requirements (
  artifact_id TEXT NOT NULL REFERENCES artifacts(id) ON DELETE RESTRICT,
  requirement_id TEXT NOT NULL REFERENCES requirements(id) ON DELETE RESTRICT,
  relation TEXT NOT NULL CHECK(relation IN ('addresses','implements','evidences')),
  PRIMARY KEY(artifact_id, requirement_id, relation)
) STRICT;

CREATE TABLE objects (
  sha256 TEXT NOT NULL PRIMARY KEY CHECK(length(sha256)=64),
  byte_size INTEGER NOT NULL CHECK(byte_size>=0),
  media_type TEXT NOT NULL CHECK(length(media_type) BETWEEN 1 AND 100),
  logical_relative_path TEXT NOT NULL UNIQUE,
  redacted INTEGER NOT NULL DEFAULT 1 CHECK(redacted IN (0,1)),
  created_at TEXT NOT NULL
) STRICT;

CREATE TABLE check_runs (
  id TEXT NOT NULL PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE RESTRICT,
  work_artifact_id TEXT NOT NULL REFERENCES artifacts(id) ON DELETE RESTRICT,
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
  duration_ms INTEGER CHECK(duration_ms IS NULL OR duration_ms>=0),
  stdout_sha256 TEXT REFERENCES objects(sha256) ON DELETE RESTRICT,
  stderr_sha256 TEXT REFERENCES objects(sha256) ON DELETE RESTRICT,
  error_code TEXT,
  summary TEXT,
  created_at TEXT NOT NULL,
  started_at TEXT,
  finished_at TEXT,
  UNIQUE(work_artifact_id, check_id, attempt),
  CHECK(status<>'running' OR (started_at IS NOT NULL AND lease_expires_at IS NOT NULL)),
  CHECK(status NOT IN ('passed','failed') OR (exit_code IS NOT NULL AND finished_at IS NOT NULL)),
  CHECK(status IN ('queued','running') OR finished_at IS NOT NULL),
  FOREIGN KEY(task_id, snapshot_id) REFERENCES snapshots(task_id, id) ON DELETE RESTRICT,
  FOREIGN KEY(task_id, work_artifact_id) REFERENCES artifacts(task_id, id) ON DELETE RESTRICT
) STRICT;
CREATE INDEX ix_check_runs_work_check ON check_runs(work_artifact_id, check_id, attempt DESC);
CREATE INDEX ix_check_runs_snapshot_status ON check_runs(snapshot_id, status, check_id);

CREATE TABLE review_draft_findings (
  id TEXT NOT NULL PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE RESTRICT,
  artifact_id TEXT NOT NULL REFERENCES artifacts(id) ON DELETE RESTRICT,
  reviewer_session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE RESTRICT,
  severity TEXT NOT NULL CHECK(severity IN ('blocker','major','minor','info')),
  requirement_id TEXT REFERENCES requirements(id) ON DELETE RESTRICT,
  description TEXT NOT NULL CHECK(length(description) BETWEEN 1 AND 4000),
  status TEXT NOT NULL DEFAULT 'open' CHECK(status IN ('open','committed','discarded')),
  created_at TEXT NOT NULL,
  FOREIGN KEY(task_id, artifact_id) REFERENCES artifacts(task_id, id) ON DELETE RESTRICT
) STRICT;

CREATE TABLE reviews (
  id TEXT NOT NULL PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE RESTRICT,
  artifact_id TEXT NOT NULL REFERENCES artifacts(id) ON DELETE RESTRICT,
  reviewer_session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE RESTRICT,
  reviewer_agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE RESTRICT,
  verdict TEXT NOT NULL CHECK(verdict IN ('approve','reject')),
  note TEXT NOT NULL CHECK(length(note) BETWEEN 1 AND 4000),
  artifact_sha256 TEXT NOT NULL CHECK(length(artifact_sha256)=64),
  snapshot_id TEXT REFERENCES snapshots(id) ON DELETE RESTRICT,
  created_at TEXT NOT NULL,
  UNIQUE(artifact_id, reviewer_agent_id),
  FOREIGN KEY(task_id, artifact_id) REFERENCES artifacts(task_id, id) ON DELETE RESTRICT
) STRICT;

CREATE TABLE findings (
  id TEXT NOT NULL PRIMARY KEY,
  review_id TEXT NOT NULL REFERENCES reviews(id) ON DELETE RESTRICT,
  severity TEXT NOT NULL CHECK(severity IN ('blocker','major','minor','info')),
  requirement_id TEXT REFERENCES requirements(id) ON DELETE RESTRICT,
  description TEXT NOT NULL CHECK(length(description) BETWEEN 1 AND 4000),
  created_at TEXT NOT NULL
) STRICT;

CREATE TABLE finding_resolutions (
  finding_id TEXT NOT NULL REFERENCES findings(id) ON DELETE RESTRICT,
  resolving_artifact_id TEXT NOT NULL REFERENCES artifacts(id) ON DELETE RESTRICT,
  resolution TEXT NOT NULL CHECK(resolution IN ('fixed','not_reproducible','accepted_risk')),
  explanation TEXT NOT NULL CHECK(length(explanation) BETWEEN 1 AND 2000),
  resolved_by_session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE RESTRICT,
  created_at TEXT NOT NULL,
  PRIMARY KEY(finding_id, resolving_artifact_id)
) STRICT;

CREATE TABLE delivery_records (
  id TEXT NOT NULL PRIMARY KEY,
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE RESTRICT,
  work_artifact_id TEXT REFERENCES artifacts(id) ON DELETE RESTRICT,
  delivered_by_session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE RESTRICT,
  kind TEXT NOT NULL CHECK(kind IN ('handoff','merge','deploy')),
  target_ref TEXT NOT NULL CHECK(length(target_ref) BETWEEN 1 AND 500),
  commit_oid TEXT CHECK(commit_oid IS NULL OR length(commit_oid) IN (40,64)),
  note TEXT NOT NULL CHECK(length(note) BETWEEN 1 AND 2000),
  created_at TEXT NOT NULL
) STRICT;

CREATE TABLE idempotency_records (
  session_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE RESTRICT,
  operation TEXT NOT NULL CHECK(length(operation) BETWEEN 1 AND 80),
  idempotency_key TEXT NOT NULL CHECK(length(idempotency_key) BETWEEN 1 AND 120),
  input_sha256 TEXT NOT NULL CHECK(length(input_sha256)=64),
  output_text TEXT NOT NULL CHECK(length(output_text)<=16000),
  created_at TEXT NOT NULL,
  PRIMARY KEY(session_id, operation, idempotency_key)
) STRICT;

-- Scope triggers
CREATE TRIGGER guard_snapshot_project_scope BEFORE INSERT ON snapshots
WHEN (SELECT project_id FROM repository_bindings WHERE id=NEW.repository_binding_id)
     IS NOT (SELECT project_id FROM tasks WHERE id=NEW.task_id)
BEGIN SELECT RAISE(ABORT,'snapshot binding belongs to different project'); END;

CREATE TRIGGER guard_artifact_contract_scope BEFORE INSERT ON artifacts
WHEN (SELECT task_id FROM contracts WHERE id=NEW.contract_id) IS NOT NEW.task_id
BEGIN SELECT RAISE(ABORT,'artifact contract belongs to different task'); END;

CREATE TRIGGER guard_artifact_plan_kind BEFORE INSERT ON artifacts
WHEN NEW.plan_artifact_id IS NOT NULL
 AND NOT EXISTS (
   SELECT 1 FROM artifacts
   WHERE id=NEW.plan_artifact_id AND task_id=NEW.task_id AND contract_id=NEW.contract_id AND kind='plan'
 )
BEGIN SELECT RAISE(ABORT,'plan_artifact_id must reference a plan on the same task and contract'); END;

CREATE TRIGGER guard_work_requires_plan_for_feature BEFORE INSERT ON artifacts
WHEN NEW.kind='work' AND NEW.plan_artifact_id IS NULL
 AND (SELECT lane FROM tasks WHERE id=NEW.task_id) IS NOT 'patch'
BEGIN SELECT RAISE(ABORT,'feature-lane work artifact requires plan_artifact_id'); END;

CREATE TRIGGER guard_task_insert_plan_scope BEFORE INSERT ON tasks
WHEN NEW.current_plan_id IS NOT NULL
 AND NOT EXISTS (SELECT 1 FROM artifacts WHERE id=NEW.current_plan_id AND task_id=NEW.id AND kind='plan')
BEGIN SELECT RAISE(ABORT,'current_plan_id must reference a plan artifact for this task'); END;

CREATE TRIGGER guard_task_plan_scope BEFORE UPDATE OF current_plan_id ON tasks
WHEN NEW.current_plan_id IS NOT NULL
 AND NOT EXISTS (SELECT 1 FROM artifacts WHERE id=NEW.current_plan_id AND task_id=NEW.id AND kind='plan')
BEGIN SELECT RAISE(ABORT,'current_plan_id must reference a plan artifact for this task'); END;

CREATE TRIGGER guard_task_insert_work_scope BEFORE INSERT ON tasks
WHEN NEW.current_work_id IS NOT NULL
 AND NOT EXISTS (SELECT 1 FROM artifacts WHERE id=NEW.current_work_id AND task_id=NEW.id AND kind='work')
BEGIN SELECT RAISE(ABORT,'current_work_id must reference a work artifact for this task'); END;

CREATE TRIGGER guard_task_work_scope BEFORE UPDATE OF current_work_id ON tasks
WHEN NEW.current_work_id IS NOT NULL
 AND NOT EXISTS (SELECT 1 FROM artifacts WHERE id=NEW.current_work_id AND task_id=NEW.id AND kind='work')
BEGIN SELECT RAISE(ABORT,'current_work_id must reference a work artifact for this task'); END;

CREATE TRIGGER guard_research_draft_scope BEFORE INSERT ON research_drafts
WHEN (SELECT task_id FROM contracts WHERE id=NEW.contract_id) IS NOT NEW.task_id
BEGIN SELECT RAISE(ABORT,'research draft contract belongs to different task'); END;

CREATE TRIGGER guard_plan_draft_scope BEFORE INSERT ON plan_drafts
WHEN (SELECT task_id FROM contracts WHERE id=NEW.contract_id) IS NOT NEW.task_id
BEGIN SELECT RAISE(ABORT,'plan draft contract belongs to different task'); END;

CREATE TRIGGER guard_artifact_req_same_contract BEFORE INSERT ON artifact_requirements
WHEN (SELECT contract_id FROM artifacts WHERE id=NEW.artifact_id)
     IS NOT (SELECT contract_id FROM requirements WHERE id=NEW.requirement_id)
BEGIN SELECT RAISE(ABORT,'artifact requirement belongs to different contract'); END;

CREATE TRIGGER guard_check_run_scope BEFORE INSERT ON check_runs
WHEN NOT EXISTS (
  SELECT 1 FROM acceptance_checks ac
  JOIN artifacts a ON a.id=NEW.work_artifact_id
  WHERE ac.id=NEW.check_id
    AND ac.contract_id=NEW.contract_id
    AND a.task_id=NEW.task_id
    AND a.kind='work'
    AND a.contract_id=NEW.contract_id
    AND a.snapshot_id=NEW.snapshot_id
)
BEGIN SELECT RAISE(ABORT,'check_run scope mismatch across task, contract, work, or snapshot'); END;

CREATE TRIGGER guard_review_scope BEFORE INSERT ON reviews
WHEN NEW.artifact_sha256 IS NOT (SELECT body_sha256 FROM artifacts WHERE id=NEW.artifact_id)
  OR NEW.snapshot_id IS NOT (SELECT snapshot_id FROM artifacts WHERE id=NEW.artifact_id)
  OR (SELECT agent_id FROM sessions WHERE id=NEW.reviewer_session_id) IS NOT NEW.reviewer_agent_id
  OR NEW.reviewer_agent_id IS (SELECT agent_id FROM sessions WHERE id=(SELECT created_by_session_id FROM artifacts WHERE id=NEW.artifact_id))
BEGIN SELECT RAISE(ABORT,'invalid review hash, snapshot, session agent, or self-review'); END;

CREATE TRIGGER guard_finding_req_scope BEFORE INSERT ON findings
WHEN NEW.requirement_id IS NOT NULL
 AND (SELECT contract_id FROM requirements WHERE id=NEW.requirement_id)
     IS NOT (SELECT a.contract_id FROM reviews r JOIN artifacts a ON a.id=r.artifact_id WHERE r.id=NEW.review_id)
BEGIN SELECT RAISE(ABORT,'finding requirement belongs to different contract'); END;

CREATE TRIGGER guard_review_draft_finding_req_scope BEFORE INSERT ON review_draft_findings
WHEN NEW.requirement_id IS NOT NULL
 AND (SELECT contract_id FROM requirements WHERE id=NEW.requirement_id)
     IS NOT (SELECT contract_id FROM artifacts WHERE id=NEW.artifact_id)
BEGIN SELECT RAISE(ABORT,'draft finding requirement belongs to different contract'); END;

CREATE TRIGGER guard_resolution_scope BEFORE INSERT ON finding_resolutions
WHEN NOT EXISTS (
  SELECT 1
  FROM findings f
  JOIN reviews r ON r.id=f.review_id
  JOIN artifacts old_a ON old_a.id=r.artifact_id
  JOIN artifacts new_a ON new_a.id=NEW.resolving_artifact_id
  WHERE f.id=NEW.finding_id
    AND new_a.task_id=old_a.task_id
    AND new_a.kind=old_a.kind
    AND new_a.contract_id=old_a.contract_id
    AND new_a.revision > old_a.revision
)
BEGIN SELECT RAISE(ABORT,'resolving artifact must be a newer revision on same task, kind, and contract'); END;

CREATE TRIGGER guard_delivery_verified_task BEFORE INSERT ON delivery_records
WHEN (SELECT stage FROM tasks WHERE id=NEW.task_id) IS NOT 'verified'
  OR (NEW.work_artifact_id IS NOT NULL AND NEW.work_artifact_id IS NOT (SELECT current_work_id FROM tasks WHERE id=NEW.task_id))
BEGIN SELECT RAISE(ABORT,'delivery requires verified task and matching current_work_id'); END;

-- Draft & state-transition triggers
CREATE TRIGGER guard_research_draft_update BEFORE UPDATE ON research_drafts
BEGIN
  SELECT RAISE(ABORT,'sealed or abandoned draft is immutable') WHERE OLD.status IN ('sealed','abandoned');
  SELECT RAISE(ABORT,'immutable draft identity') WHERE NEW.id<>OLD.id OR NEW.task_id<>OLD.task_id OR NEW.owner_session_id<>OLD.owner_session_id OR NEW.contract_id<>OLD.contract_id;
END;
CREATE TRIGGER guard_research_draft_item_insert BEFORE INSERT ON research_draft_items
WHEN (SELECT status FROM research_drafts WHERE id=NEW.draft_id)<>'editing'
BEGIN SELECT RAISE(ABORT,'draft not editable'); END;
CREATE TRIGGER guard_research_draft_item_update BEFORE UPDATE ON research_draft_items
WHEN (SELECT status FROM research_drafts WHERE id=OLD.draft_id)<>'editing'
BEGIN SELECT RAISE(ABORT,'draft not editable'); END;
CREATE TRIGGER guard_research_draft_item_delete BEFORE DELETE ON research_draft_items
WHEN (SELECT status FROM research_drafts WHERE id=OLD.draft_id)<>'editing'
BEGIN SELECT RAISE(ABORT,'draft not editable'); END;

CREATE TRIGGER guard_plan_draft_update BEFORE UPDATE ON plan_drafts
BEGIN
  SELECT RAISE(ABORT,'sealed or abandoned draft is immutable') WHERE OLD.status IN ('sealed','abandoned');
  SELECT RAISE(ABORT,'immutable draft identity') WHERE NEW.id<>OLD.id OR NEW.task_id<>OLD.task_id OR NEW.owner_session_id<>OLD.owner_session_id OR NEW.contract_id<>OLD.contract_id;
END;
CREATE TRIGGER guard_plan_draft_step_insert BEFORE INSERT ON plan_draft_steps
WHEN (SELECT status FROM plan_drafts WHERE id=NEW.draft_id)<>'editing'
BEGIN SELECT RAISE(ABORT,'draft not editable'); END;
CREATE TRIGGER guard_plan_draft_step_update BEFORE UPDATE ON plan_draft_steps
WHEN (SELECT status FROM plan_drafts WHERE id=OLD.draft_id)<>'editing'
BEGIN SELECT RAISE(ABORT,'draft not editable'); END;
CREATE TRIGGER guard_plan_draft_step_delete BEFORE DELETE ON plan_draft_steps
WHEN (SELECT status FROM plan_drafts WHERE id=OLD.draft_id)<>'editing'
BEGIN SELECT RAISE(ABORT,'draft not editable'); END;

CREATE TRIGGER guard_review_draft_finding_update BEFORE UPDATE ON review_draft_findings
BEGIN
  SELECT RAISE(ABORT,'committed or discarded draft finding is immutable') WHERE OLD.status IN ('committed','discarded');
  SELECT RAISE(ABORT,'immutable draft finding identity') WHERE NEW.id<>OLD.id OR NEW.task_id<>OLD.task_id OR NEW.artifact_id<>OLD.artifact_id OR NEW.reviewer_session_id<>OLD.reviewer_session_id;
END;

CREATE TRIGGER guard_check_run_transition BEFORE UPDATE ON check_runs
BEGIN
  SELECT RAISE(ABORT,'terminal check_run is immutable')
   WHERE OLD.status IN ('passed','failed','timed_out','infra_error','canceled');
  SELECT RAISE(ABORT,'running check_run cannot revert to queued')
   WHERE OLD.status='running' AND NEW.status='queued';
  SELECT RAISE(ABORT,'immutable check_run identity')
   WHERE NEW.id<>OLD.id OR NEW.task_id<>OLD.task_id OR NEW.work_artifact_id<>OLD.work_artifact_id
      OR NEW.check_id<>OLD.check_id OR NEW.contract_id<>OLD.contract_id OR NEW.snapshot_id<>OLD.snapshot_id
      OR NEW.attempt<>OLD.attempt OR NEW.command_sha256<>OLD.command_sha256
      OR (OLD.status<>'queued' AND NEW.environment_sha256<>OLD.environment_sha256);
END;

-- Immutability triggers
CREATE TRIGGER immutable_snapshot_update BEFORE UPDATE ON snapshots BEGIN SELECT RAISE(ABORT,'immutable snapshot'); END;
CREATE TRIGGER immutable_snapshot_delete BEFORE DELETE ON snapshots BEGIN SELECT RAISE(ABORT,'immutable snapshot'); END;
CREATE TRIGGER immutable_artifact_update BEFORE UPDATE ON artifacts BEGIN SELECT RAISE(ABORT,'immutable artifact'); END;
CREATE TRIGGER immutable_artifact_delete BEFORE DELETE ON artifacts BEGIN SELECT RAISE(ABORT,'immutable artifact'); END;
CREATE TRIGGER immutable_artifact_req_update BEFORE UPDATE ON artifact_requirements BEGIN SELECT RAISE(ABORT,'immutable artifact requirement'); END;
CREATE TRIGGER immutable_artifact_req_delete BEFORE DELETE ON artifact_requirements BEGIN SELECT RAISE(ABORT,'immutable artifact requirement'); END;
CREATE TRIGGER immutable_object_update BEFORE UPDATE ON objects BEGIN SELECT RAISE(ABORT,'immutable object'); END;
CREATE TRIGGER immutable_object_delete BEFORE DELETE ON objects BEGIN SELECT RAISE(ABORT,'immutable object'); END;
CREATE TRIGGER immutable_check_run_delete BEFORE DELETE ON check_runs BEGIN SELECT RAISE(ABORT,'immutable check run'); END;
CREATE TRIGGER immutable_review_update BEFORE UPDATE ON reviews BEGIN SELECT RAISE(ABORT,'immutable review'); END;
CREATE TRIGGER immutable_review_delete BEFORE DELETE ON reviews BEGIN SELECT RAISE(ABORT,'immutable review'); END;
CREATE TRIGGER immutable_finding_update BEFORE UPDATE ON findings BEGIN SELECT RAISE(ABORT,'immutable finding'); END;
CREATE TRIGGER immutable_finding_delete BEFORE DELETE ON findings BEGIN SELECT RAISE(ABORT,'immutable finding'); END;
CREATE TRIGGER immutable_resolution_update BEFORE UPDATE ON finding_resolutions BEGIN SELECT RAISE(ABORT,'immutable finding resolution'); END;
CREATE TRIGGER immutable_resolution_delete BEFORE DELETE ON finding_resolutions BEGIN SELECT RAISE(ABORT,'immutable finding resolution'); END;
CREATE TRIGGER immutable_delivery_update BEFORE UPDATE ON delivery_records BEGIN SELECT RAISE(ABORT,'immutable delivery record'); END;
CREATE TRIGGER immutable_delivery_delete BEFORE DELETE ON delivery_records BEGIN SELECT RAISE(ABORT,'immutable delivery record'); END;
CREATE TRIGGER immutable_idempotency_update BEFORE UPDATE ON idempotency_records BEGIN SELECT RAISE(ABORT,'immutable idempotency record'); END;
CREATE TRIGGER immutable_idempotency_delete BEFORE DELETE ON idempotency_records BEGIN SELECT RAISE(ABORT,'immutable idempotency record'); END;
`;

/** Migration 4: task dependency DAG for serial/parallel work scheduling. */
export const MIGRATION_4_DEPENDENCIES = `
CREATE TABLE task_dependencies (
  task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE RESTRICT,
  depends_on_task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE RESTRICT,
  dependency_kind TEXT NOT NULL DEFAULT 'verified' CHECK(dependency_kind IN ('verified','delivered')),
  created_at TEXT NOT NULL,
  PRIMARY KEY(task_id,depends_on_task_id),
  CHECK(task_id <> depends_on_task_id)
) STRICT;
CREATE INDEX ix_task_deps_reverse ON task_dependencies(depends_on_task_id,task_id);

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

CREATE TRIGGER immutable_dependency_update BEFORE UPDATE ON task_dependencies
BEGIN
  SELECT RAISE(ABORT,'immutable dependency edge; remove and re-add');
END;
`;

/** Migration 5: raise check timeout cap from 600s to 3600s for large suites (e.g. cargo test). */
export const MIGRATION_5_TIMEOUT = `
CREATE TABLE contract_draft_checks_v5 (
  draft_id TEXT NOT NULL REFERENCES contract_drafts(id) ON DELETE CASCADE,
  check_key TEXT NOT NULL CHECK(length(check_key) BETWEEN 1 AND 40),
  title TEXT NOT NULL CHECK(length(title) BETWEEN 1 AND 200),
  argv_json TEXT NOT NULL CHECK(json_valid(argv_json) AND json_type(argv_json)='array' AND json_array_length(argv_json)>0 AND length(argv_json)<=4096),
  cwd_rel TEXT NOT NULL DEFAULT '.' CHECK(length(cwd_rel) BETWEEN 1 AND 500),
  timeout_sec INTEGER NOT NULL DEFAULT 60 CHECK(timeout_sec BETWEEN 1 AND 3600),
  mandatory INTEGER NOT NULL DEFAULT 1 CHECK(mandatory IN (0,1)),
  req_keys_json TEXT NOT NULL CHECK(json_valid(req_keys_json) AND json_type(req_keys_json)='array' AND length(req_keys_json)<=2048),
  PRIMARY KEY(draft_id,check_key)
) STRICT;
INSERT INTO contract_draft_checks_v5(draft_id,check_key,title,argv_json,cwd_rel,timeout_sec,mandatory,req_keys_json)
  SELECT draft_id,check_key,title,argv_json,cwd_rel,timeout_sec,mandatory,req_keys_json FROM contract_draft_checks;
DROP TABLE contract_draft_checks;
ALTER TABLE contract_draft_checks_v5 RENAME TO contract_draft_checks;

CREATE TRIGGER guard_contract_draft_check_insert BEFORE INSERT ON contract_draft_checks
WHEN (SELECT status FROM contract_drafts WHERE id=NEW.draft_id)<>'editing'
BEGIN SELECT RAISE(ABORT,'draft not editable'); END;
CREATE TRIGGER guard_contract_draft_check_update BEFORE UPDATE ON contract_draft_checks
WHEN (SELECT status FROM contract_drafts WHERE id=OLD.draft_id)<>'editing'
BEGIN SELECT RAISE(ABORT,'draft not editable'); END;
CREATE TRIGGER guard_contract_draft_check_delete BEFORE DELETE ON contract_draft_checks
WHEN (SELECT status FROM contract_drafts WHERE id=OLD.draft_id)<>'editing'
BEGIN SELECT RAISE(ABORT,'draft not editable'); END;

CREATE TABLE acceptance_checks_v5 (
  id TEXT NOT NULL PRIMARY KEY,
  contract_id TEXT NOT NULL REFERENCES contracts(id) ON DELETE RESTRICT,
  check_key TEXT NOT NULL CHECK(length(check_key) BETWEEN 1 AND 40),
  title TEXT NOT NULL CHECK(length(title) BETWEEN 1 AND 200),
  argv_json TEXT NOT NULL CHECK(json_valid(argv_json) AND json_type(argv_json)='array' AND json_array_length(argv_json)>0 AND length(argv_json)<=4096),
  cwd_rel TEXT NOT NULL DEFAULT '.' CHECK(length(cwd_rel) BETWEEN 1 AND 500),
  timeout_sec INTEGER NOT NULL CHECK(timeout_sec BETWEEN 1 AND 3600),
  mandatory INTEGER NOT NULL CHECK(mandatory IN (0,1)),
  definition_sha256 TEXT NOT NULL CHECK(length(definition_sha256)=64),
  UNIQUE(contract_id,check_key),
  UNIQUE(contract_id,id)
) STRICT;
INSERT INTO acceptance_checks_v5(id,contract_id,check_key,title,argv_json,cwd_rel,timeout_sec,mandatory,definition_sha256)
  SELECT id,contract_id,check_key,title,argv_json,cwd_rel,timeout_sec,mandatory,definition_sha256 FROM acceptance_checks;
DROP TRIGGER guard_check_run_scope;
DROP TABLE acceptance_checks;
ALTER TABLE acceptance_checks_v5 RENAME TO acceptance_checks;

CREATE TRIGGER immutable_check_update BEFORE UPDATE ON acceptance_checks BEGIN SELECT RAISE(ABORT,'immutable check'); END;
CREATE TRIGGER immutable_check_delete BEFORE DELETE ON acceptance_checks BEGIN SELECT RAISE(ABORT,'immutable check'); END;
CREATE TRIGGER guard_check_run_scope BEFORE INSERT ON check_runs
WHEN NOT EXISTS (
  SELECT 1 FROM acceptance_checks ac
  JOIN artifacts a ON a.id=NEW.work_artifact_id
  WHERE ac.id=NEW.check_id
    AND ac.contract_id=NEW.contract_id
    AND a.task_id=NEW.task_id
    AND a.kind='work'
    AND a.contract_id=NEW.contract_id
    AND a.snapshot_id=NEW.snapshot_id
)
BEGIN SELECT RAISE(ABORT,'check_run scope mismatch across task, contract, work, or snapshot'); END;
`;

/** Migration 6: remove check timeout upper cap and default to 0 (unlimited). */
export const MIGRATION_6_UNLIMITED_TIMEOUT = `
CREATE TABLE contract_draft_checks_v6 (
  draft_id TEXT NOT NULL REFERENCES contract_drafts(id) ON DELETE CASCADE,
  check_key TEXT NOT NULL CHECK(length(check_key) BETWEEN 1 AND 40),
  title TEXT NOT NULL CHECK(length(title) BETWEEN 1 AND 200),
  argv_json TEXT NOT NULL CHECK(json_valid(argv_json) AND json_type(argv_json)='array' AND json_array_length(argv_json)>0 AND length(argv_json)<=4096),
  cwd_rel TEXT NOT NULL DEFAULT '.' CHECK(length(cwd_rel) BETWEEN 1 AND 500),
  timeout_sec INTEGER NOT NULL DEFAULT 0 CHECK(timeout_sec >= 0),
  mandatory INTEGER NOT NULL DEFAULT 1 CHECK(mandatory IN (0,1)),
  req_keys_json TEXT NOT NULL CHECK(json_valid(req_keys_json) AND json_type(req_keys_json)='array' AND length(req_keys_json)<=2048),
  PRIMARY KEY(draft_id,check_key)
) STRICT;
INSERT INTO contract_draft_checks_v6(draft_id,check_key,title,argv_json,cwd_rel,timeout_sec,mandatory,req_keys_json)
  SELECT draft_id,check_key,title,argv_json,cwd_rel,timeout_sec,mandatory,req_keys_json FROM contract_draft_checks;
DROP TABLE contract_draft_checks;
ALTER TABLE contract_draft_checks_v6 RENAME TO contract_draft_checks;

CREATE TRIGGER guard_contract_draft_check_insert BEFORE INSERT ON contract_draft_checks
WHEN (SELECT status FROM contract_drafts WHERE id=NEW.draft_id)<>'editing'
BEGIN SELECT RAISE(ABORT,'draft not editable'); END;
CREATE TRIGGER guard_contract_draft_check_update BEFORE UPDATE ON contract_draft_checks
WHEN (SELECT status FROM contract_drafts WHERE id=OLD.draft_id)<>'editing'
BEGIN SELECT RAISE(ABORT,'draft not editable'); END;
CREATE TRIGGER guard_contract_draft_check_delete BEFORE DELETE ON contract_draft_checks
WHEN (SELECT status FROM contract_drafts WHERE id=OLD.draft_id)<>'editing'
BEGIN SELECT RAISE(ABORT,'draft not editable'); END;

CREATE TABLE acceptance_checks_v6 (
  id TEXT NOT NULL PRIMARY KEY,
  contract_id TEXT NOT NULL REFERENCES contracts(id) ON DELETE RESTRICT,
  check_key TEXT NOT NULL CHECK(length(check_key) BETWEEN 1 AND 40),
  title TEXT NOT NULL CHECK(length(title) BETWEEN 1 AND 200),
  argv_json TEXT NOT NULL CHECK(json_valid(argv_json) AND json_type(argv_json)='array' AND json_array_length(argv_json)>0 AND length(argv_json)<=4096),
  cwd_rel TEXT NOT NULL DEFAULT '.' CHECK(length(cwd_rel) BETWEEN 1 AND 500),
  timeout_sec INTEGER NOT NULL DEFAULT 0 CHECK(timeout_sec >= 0),
  mandatory INTEGER NOT NULL CHECK(mandatory IN (0,1)),
  definition_sha256 TEXT NOT NULL CHECK(length(definition_sha256)=64),
  UNIQUE(contract_id,check_key),
  UNIQUE(contract_id,id)
) STRICT;
INSERT INTO acceptance_checks_v6(id,contract_id,check_key,title,argv_json,cwd_rel,timeout_sec,mandatory,definition_sha256)
  SELECT id,contract_id,check_key,title,argv_json,cwd_rel,timeout_sec,mandatory,definition_sha256 FROM acceptance_checks;
DROP TRIGGER guard_check_run_scope;
DROP TABLE acceptance_checks;
ALTER TABLE acceptance_checks_v6 RENAME TO acceptance_checks;

CREATE TRIGGER immutable_check_update BEFORE UPDATE ON acceptance_checks BEGIN SELECT RAISE(ABORT,'immutable check'); END;
CREATE TRIGGER immutable_check_delete BEFORE DELETE ON acceptance_checks BEGIN SELECT RAISE(ABORT,'immutable check'); END;
CREATE TRIGGER guard_check_run_scope BEFORE INSERT ON check_runs
WHEN NOT EXISTS (
  SELECT 1 FROM acceptance_checks ac
  JOIN artifacts a ON a.id=NEW.work_artifact_id
  WHERE ac.id=NEW.check_id
    AND ac.contract_id=NEW.contract_id
    AND a.task_id=NEW.task_id
    AND a.kind='work'
    AND a.contract_id=NEW.contract_id
    AND a.snapshot_id=NEW.snapshot_id
)
BEGIN SELECT RAISE(ABORT,'check_run scope mismatch across task, contract, work, or snapshot'); END;
`;

/** Migration 7: project-level check execution mode (worktree vs in-repo). */
export const MIGRATION_7_CHECK_MODE = `
ALTER TABLE repository_bindings
  ADD COLUMN check_mode TEXT NOT NULL DEFAULT 'worktree'
  CHECK(check_mode IN ('worktree','in-repo'));
`;

export const MIGRATIONS: readonly Migration[] = [
  { version: 1, name: "foundation", sql: INITIAL_SCHEMA },
  { version: 2, name: "contracts", sql: MIGRATION_2_CONTRACTS },
  { version: 3, name: "workflow", sql: MIGRATION_3_WORKFLOW },
  { version: 4, name: "dependencies", sql: MIGRATION_4_DEPENDENCIES },
  { version: 5, name: "timeout_cap_3600", sql: MIGRATION_5_TIMEOUT },
  { version: 6, name: "timeout_unlimited", sql: MIGRATION_6_UNLIMITED_TIMEOUT },
  { version: 7, name: "project_check_mode", sql: MIGRATION_7_CHECK_MODE },
];

export const SCHEMA_VERSION: number =
  MIGRATIONS[MIGRATIONS.length - 1]!.version;
