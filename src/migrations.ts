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

export const MIGRATIONS: readonly Migration[] = [
  { version: 1, name: "foundation", sql: INITIAL_SCHEMA },
  { version: 2, name: "contracts", sql: MIGRATION_2_CONTRACTS },
];

export const SCHEMA_VERSION: number =
  MIGRATIONS[MIGRATIONS.length - 1]!.version;
