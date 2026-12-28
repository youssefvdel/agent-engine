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

export const MIGRATIONS: readonly Migration[] = [
  { version: 1, name: "foundation", sql: INITIAL_SCHEMA },
];

export const SCHEMA_VERSION: number =
  MIGRATIONS[MIGRATIONS.length - 1]!.version;
