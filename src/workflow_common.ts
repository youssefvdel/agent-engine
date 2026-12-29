import { OPERATOR_SESSION, digest, utc, type Store } from "./db.ts";
import { BitDeskError, ensure } from "./errors.ts";
import type {
  AssignmentRow,
  IdempotencyRecordRow,
  SessionRow,
  TaskRow,
} from "./model.ts";
import { identifier, type Role } from "./validation.ts";

/** Check if an idempotent workflow mutation was already committed. */
export function checkIdempotencyReplay(
  store: Store,
  input: {
    sessionId: string;
    operation: string;
    key: string | undefined;
    payload: unknown;
  },
):
  | { hit: true; outputText: string; inputSha: string }
  | { hit: false; inputSha: string } {
  const inputSha = digest(JSON.stringify(input.payload));
  if (input.key === undefined) return { hit: false, inputSha };
  const key = identifier(input.key, "idempotency key");
  const existing = store.db
    .query<IdempotencyRecordRow, [string, string, string]>(
      "SELECT * FROM idempotency_records WHERE session_id=? AND operation=? AND idempotency_key=?",
    )
    .get(input.sessionId, input.operation, key);
  if (!existing) return { hit: false, inputSha };
  if (existing.input_sha256 !== inputSha) {
    throw new BitDeskError(
      "IDEMPOTENCY_CONFLICT",
      `Idempotency key ${key} already used with different inputs`,
      5,
    );
  }
  return { hit: true, outputText: existing.output_text, inputSha };
}

/** Persist an idempotency receipt inside the same SQLite write transaction. */
export function saveIdempotencyRecord(
  store: Store,
  input: {
    sessionId: string;
    operation: string;
    key: string | undefined;
    inputSha: string;
    outputText: string;
    createdAt: string;
  },
): void {
  if (input.key === undefined) return;
  const key = identifier(input.key, "idempotency key");
  store.db
    .query(
      "INSERT INTO idempotency_records(session_id,operation,idempotency_key,input_sha256,output_text,created_at) VALUES (?,?,?,?,?,?)",
    )
    .run(
      input.sessionId,
      input.operation,
      key,
      input.inputSha,
      input.outputText,
      input.createdAt,
    );
}

/** Validate and load an active session whose owning agent is enabled. */
export function getSessionChecked(store: Store, sessionId: string): SessionRow {
  const id = identifier(sessionId, "session");
  const s = store.db
    .query<SessionRow, [string]>("SELECT * FROM sessions WHERE id=?")
    .get(id);
  ensure(s, "NOT_FOUND", `Session ${id} not found`, 3);
  ensure(s.status === "active", "ROLE_DENIED", "Session not active", 6);
  const a = store.db
    .query<{ enabled: number }, [string]>(
      "SELECT enabled FROM agents WHERE id=?",
    )
    .get(s.agent_id);
  ensure(a && a.enabled === 1, "ROLE_DENIED", "Agent disabled", 6);
  return s;
}

/** Validate and load a task by ID. */
export function getTaskChecked(store: Store, taskId: string): TaskRow {
  const id = identifier(taskId, "task");
  const t = store.db
    .query<TaskRow, [string]>("SELECT * FROM tasks WHERE id=?")
    .get(id);
  ensure(t, "NOT_FOUND", `Task ${id} not found`, 3);
  return t;
}

/** Require an active, non-expired assignment for a specific role on a task. */
export function requireActiveRole(
  store: Store,
  taskId: string,
  sessionId: string,
  expectedRole: Role,
): AssignmentRow {
  const row = store.db
    .query<AssignmentRow, [string, string, string]>(
      "SELECT * FROM assignments WHERE task_id=? AND session_id=? AND role=? AND status='active'",
    )
    .get(taskId, sessionId, expectedRole);
  ensure(
    row,
    "ROLE_DENIED",
    `Session has no active ${expectedRole} assignment on task`,
    6,
  );
  ensure(
    row.lease_expires_at > utc(),
    "LEASE_EXPIRED",
    "Assignment expired; request reassignment",
    6,
  );
  return row;
}

/** Require an unambiguous active, non-expired assignment on a task. */
export function requireAnyActiveAssignment(
  store: Store,
  taskId: string,
  sessionId: string,
): AssignmentRow {
  const rows = store.db
    .query<AssignmentRow, [string, string]>(
      "SELECT * FROM assignments WHERE task_id=? AND session_id=? AND status='active'",
    )
    .all(taskId, sessionId);
  ensure(
    rows.length > 0,
    "ROLE_DENIED",
    "Session has no active assignment on task",
    6,
  );
  ensure(
    rows.length === 1,
    "INVALID_INPUT",
    "Session holds multiple active roles on task; pass --role",
    2,
  );
  const row = rows[0]!;
  ensure(
    row.lease_expires_at > utc(),
    "LEASE_EXPIRED",
    "Assignment expired; request reassignment",
    6,
  );
  return row;
}

export const ASSIGNMENT_LEASE_MINUTES = 30;

/** Update session last_seen_at and extend active, non-expired assignment leases. */
export function touchSession(
  store: Store,
  sessionId: string,
  stamp: string,
): void {
  if (sessionId === OPERATOR_SESSION) return;
  store.db
    .query("UPDATE sessions SET last_seen_at=? WHERE id=?")
    .run(stamp, sessionId);
  const extended = new Date(
    Date.parse(stamp) + ASSIGNMENT_LEASE_MINUTES * 60_000,
  ).toISOString();
  store.db
    .query(
      "UPDATE assignments SET lease_expires_at=?,updated_at=? WHERE session_id=? AND status='active' AND lease_expires_at > ?",
    )
    .run(extended, stamp, sessionId, stamp);
}

/** Append an immutable audit event inside the current write transaction. */
export function appendEvent(
  store: Store,
  taskId: string | null,
  actorSessionId: string,
  type: string,
  payload: object,
  stamp: string,
): void {
  store.db
    .query(
      "INSERT INTO events(task_id,actor_session_id,type,payload_json,created_at) VALUES (?,?,?,?,?)",
    )
    .run(taskId, actorSessionId, type, JSON.stringify(payload), stamp);
}

/** Extract a key=value token from compact single-line CLI output. */
export function extractField(outputText: string, key: string): string | null {
  const match = new RegExp(`(?:^|\\s)${key}=([^\\s]+)`).exec(outputText);
  return match?.[1] ?? null;
}
