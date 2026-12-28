import { execFileSync } from "node:child_process";
import { hostname } from "node:os";
import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { Store, OPERATOR_SESSION, makeId, utc } from "./db.ts";
import { MeldrailError, ensure } from "./errors.ts";
import type {
  AgentRow,
  AssignmentRow,
  EventRow,
  InboxRow,
  ProjectRow,
  SessionRow,
  TaskRow,
} from "./model.ts";
import {
  identifier,
  limit,
  nonempty,
  nonnegativeInteger,
  role,
  type Role,
} from "./validation.ts";

function git(path: string, ...args: string[]): string {
  try {
    return execFileSync("git", ["-C", path, ...args], {
      encoding: "utf8",
      timeout: 8000,
      maxBuffer: 1024 * 1024,
      stdio: ["ignore", "pipe", "pipe"],
    }).trim();
  } catch {
    throw new MeldrailError(
      "GIT_ERROR",
      "Git command failed; verify repository and permissions",
      8,
    );
  }
}

function checkedRepository(inputPath: string): {
  path: string;
  gitDir: string;
  format: string;
} {
  const path = realpathSync(
    resolve(nonempty(inputPath, "repository path", 2048)),
  );
  const toplevel = realpathSync(git(path, "rev-parse", "--show-toplevel"));
  if (toplevel !== path) {
    throw new MeldrailError(
      "GIT_ERROR",
      "Register the Git repository root, not a subdirectory",
      2,
    );
  }
  const gitDir = realpathSync(git(path, "rev-parse", "--absolute-git-dir"));
  const format = git(path, "rev-parse", "--show-object-format");
  if (format !== "sha1" && format !== "sha256") {
    throw new MeldrailError("GIT_ERROR", "Unsupported Git object format", 8);
  }
  return { path, gitDir, format };
}

function expiresAfter(minutes: number): string {
  return new Date(Date.now() + minutes * 60_000).toISOString();
}

export class Engine {
  constructor(readonly store: Store) {}

  close(): void {
    this.store.close();
  }

  private agent(agentId: string): AgentRow {
    const result = this.store.db
      .query<AgentRow, [string]>("SELECT * FROM agents WHERE id=?")
      .get(identifier(agentId, "agent"));
    ensure(result, "NOT_FOUND", `Agent ${agentId} not found`, 3);
    ensure(result.enabled === 1, "ROLE_DENIED", "Agent disabled", 6);
    return result;
  }

  session(sessionId: string): SessionRow {
    const result = this.store.db
      .query<SessionRow, [string]>("SELECT * FROM sessions WHERE id=?")
      .get(identifier(sessionId, "session"));
    ensure(result, "NOT_FOUND", `Session ${sessionId} not found`, 3);
    ensure(result.status === "active", "ROLE_DENIED", "Session not active", 6);
    this.agent(result.agent_id);
    return result;
  }

  project(projectId: string): ProjectRow {
    const result = this.store.db
      .query<ProjectRow, [string]>("SELECT * FROM projects WHERE id=?")
      .get(identifier(projectId, "project"));
    ensure(result, "NOT_FOUND", `Project ${projectId} not found`, 3);
    return result;
  }

  task(taskId: string): TaskRow {
    const result = this.store.db
      .query<TaskRow, [string]>("SELECT * FROM tasks WHERE id=?")
      .get(identifier(taskId, "task"));
    ensure(result, "NOT_FOUND", `Task ${taskId} not found`, 3);
    return result;
  }

  private event(
    taskId: string | null,
    actor: string,
    eventType: string,
    payload: object,
  ): void {
    this.store.db
      .query(
        "INSERT INTO events(task_id,actor_session_id,type,payload_json,created_at) VALUES (?,?,?,?,?)",
      )
      .run(taskId, actor, eventType, JSON.stringify(payload), utc());
  }

  installation(): string {
    const result = this.store.db
      .query<{ id: string }, []>(
        "SELECT id FROM installation WHERE singleton=1",
      )
      .get();
    ensure(result, "SCHEMA_MISMATCH", "Installation ID missing", 9);
    return result.id;
  }

  doctor(): { schema: number; integrity: string; foreignKeyErrors: number } {
    return this.store.integrity();
  }

  registerProject(input: { path: string; name: string }): {
    project: ProjectRow;
    binding: string;
  } {
    const name = nonempty(input.name, "project name", 150);
    const repo = checkedRepository(input.path);
    return this.store.write(() => {
      const machine = hostname();
      const prior = this.store.db
        .query<{ project_id: string }, [string, string]>(
          "SELECT project_id FROM repository_bindings WHERE machine_id=? AND absolute_path=?",
        )
        .get(machine, repo.path);
      if (prior)
        throw new MeldrailError(
          "ALREADY_EXISTS",
          `Repository already registered as ${prior.project_id}`,
          4,
        );
      const projectId = makeId("P");
      const bindingId = makeId("B");
      const stamp = utc();
      this.store.db
        .query(
          "INSERT INTO projects(id,name,status,version,created_at,updated_at) VALUES (?,?,'active',0,?,?)",
        )
        .run(projectId, name, stamp, stamp);
      this.store.db
        .query(
          "INSERT INTO repository_bindings(id,project_id,machine_id,absolute_path,git_dir,object_format,verified_at) VALUES (?,?,?,?,?,?,?)",
        )
        .run(
          bindingId,
          projectId,
          machine,
          repo.path,
          repo.gitDir,
          repo.format,
          stamp,
        );
      this.event(null, OPERATOR_SESSION, "project.registered", {
        projectId,
        bindingId,
      });
      return { project: this.project(projectId), binding: bindingId };
    });
  }

  listProjects(max = 5): ProjectRow[] {
    return this.store.db
      .query<ProjectRow, [number]>(
        "SELECT * FROM projects ORDER BY created_at DESC,id DESC LIMIT ?",
      )
      .all(limit(max));
  }

  registerAgent(input: {
    name: string;
    provider: string;
    model?: string;
  }): AgentRow {
    const name = nonempty(input.name, "agent name", 120);
    const provider = nonempty(input.provider, "provider", 100);
    const model =
      input.model === undefined ? null : nonempty(input.model, "model", 150);
    return this.store.write(() => {
      const agentId = makeId("A");
      const stamp = utc();
      this.store.db
        .query(
          "INSERT INTO agents(id,display_name,provider,model,created_at) VALUES (?,?,?,?,?)",
        )
        .run(agentId, name, provider, model, stamp);
      this.event(null, OPERATOR_SESSION, "agent.registered", { agentId });
      return this.agent(agentId);
    });
  }

  listAgents(max = 5): AgentRow[] {
    return this.store.db
      .query<AgentRow, [number]>(
        "SELECT * FROM agents ORDER BY created_at DESC,id DESC LIMIT ?",
      )
      .all(limit(max));
  }

  startSession(input: {
    agent: string;
    adapter?: string;
    externalRef?: string;
  }): SessionRow {
    this.agent(input.agent);
    const adapter = input.adapter ?? "cli";
    if (!["cli", "opencode", "mcp", "external"].includes(adapter)) {
      throw new MeldrailError("INVALID_INPUT", "Invalid session adapter", 2);
    }
    const external =
      input.externalRef === undefined
        ? null
        : nonempty(input.externalRef, "external reference", 200);
    return this.store.write(() => {
      if (external !== null) {
        const old = this.store.db
          .query<SessionRow, [string, string, string]>(
            "SELECT * FROM sessions WHERE agent_id=? AND adapter=? AND external_ref=?",
          )
          .get(input.agent, adapter, external);
        if (old)
          throw new MeldrailError(
            "ALREADY_EXISTS",
            `External session already registered as ${old.id}`,
            4,
          );
      }
      const stamp = utc();
      const sessionId = makeId("S");
      this.store.db
        .query(
          "INSERT INTO sessions(id,agent_id,adapter,external_ref,status,created_at,last_seen_at) VALUES (?,?,?,?,'active',?,?)",
        )
        .run(sessionId, input.agent, adapter, external, stamp, stamp);
      this.event(null, OPERATOR_SESSION, "session.started", {
        sessionId,
        agentId: input.agent,
      });
      return this.session(sessionId);
    });
  }

  createTask(input: { project: string; title: string; goal: string }): TaskRow {
    const project = this.project(input.project);
    ensure(
      project.status === "active",
      "WRONG_STAGE",
      "Project is archived",
      4,
    );
    const title = nonempty(input.title, "task title", 200);
    const goal = nonempty(input.goal, "task goal", 16000);
    return this.store.write(() => {
      const taskId = makeId("T");
      const stamp = utc();
      this.store.db
        .query(
          "INSERT INTO tasks(id,project_id,title,goal,stage,version,created_by_session_id,created_at,updated_at) VALUES (?,?,?,?,'draft',0,?,?,?)",
        )
        .run(taskId, project.id, title, goal, OPERATOR_SESSION, stamp, stamp);
      this.event(taskId, OPERATOR_SESSION, "task.created", {
        projectId: project.id,
        title,
      });
      return this.task(taskId);
    });
  }

  listTasks(projectId: string, max = 5): TaskRow[] {
    this.project(projectId);
    return this.store.db
      .query<TaskRow, [string, number]>(
        "SELECT * FROM tasks WHERE project_id=? ORDER BY created_at DESC,id DESC LIMIT ?",
      )
      .all(projectId, limit(max));
  }

  private expectedVersion(task: TaskRow, expected: number): void {
    if (task.version !== expected) {
      throw new MeldrailError(
        "VERSION_CONFLICT",
        `task=${task.id} expected=${expected} actual=${task.version}`,
        5,
      );
    }
  }

  private liveAssignment(
    taskId: string,
    targetRole: Role,
  ): AssignmentRow | null {
    return this.store.db
      .query<AssignmentRow, [string, string]>(
        "SELECT * FROM assignments WHERE task_id=? AND role=? AND status IN ('offered','active')",
      )
      .get(taskId, targetRole);
  }

  private expireStaleAssignment(taskId: string, targetRole: Role): void {
    const old = this.liveAssignment(taskId, targetRole);
    if (!old || old.lease_expires_at! > utc()) return;
    this.store.db
      .query("UPDATE assignments SET status='expired',updated_at=? WHERE id=?")
      .run(utc(), old.id);
    this.event(taskId, OPERATOR_SESSION, "assignment.expired", {
      assignmentId: old.id,
    });
  }

  assign(input: {
    task: string;
    session: string;
    role: string;
    expectedVersion: number;
  }): AssignmentRow {
    const targetRole = role(input.role);
    this.session(input.session);
    const expected = nonnegativeInteger(input.expectedVersion, "if-version");
    return this.store.write(() => {
      const task = this.task(input.task);
      this.expectedVersion(task, expected);
      ensure(
        !["canceled", "delivered"].includes(task.stage),
        "WRONG_STAGE",
        "Task is terminal",
        4,
      );
      this.expireStaleAssignment(task.id, targetRole);
      if (this.liveAssignment(task.id, targetRole)) {
        throw new MeldrailError(
          "ROLE_TAKEN",
          `Task ${task.id} already has an offered/active ${targetRole}`,
          4,
        );
      }
      const assignmentId = makeId("AS");
      const stamp = utc();
      this.store.db
        .query(
          "INSERT INTO assignments(id,task_id,session_id,role,status,lease_epoch,lease_expires_at,created_at,updated_at) VALUES (?,?,?,?,'offered',1,?,?,?)",
        )
        .run(
          assignmentId,
          task.id,
          input.session,
          targetRole,
          expiresAfter(15),
          stamp,
          stamp,
        );
      this.store.db
        .query("UPDATE tasks SET version=version+1,updated_at=? WHERE id=?")
        .run(stamp, task.id);
      this.event(task.id, OPERATOR_SESSION, "assignment.offered", {
        assignmentId,
        sessionId: input.session,
        role: targetRole,
      });
      return this.assignment(assignmentId);
    });
  }

  private assignment(id: string): AssignmentRow {
    const value = this.store.db
      .query<AssignmentRow, [string]>("SELECT * FROM assignments WHERE id=?")
      .get(id);
    ensure(value, "NOT_FOUND", `Assignment ${id} not found`, 3);
    return value;
  }

  claim(input: { task: string; session: string; role: string }): AssignmentRow {
    const session = this.session(input.session);
    const targetRole = role(input.role);
    return this.store.write(() => {
      const task = this.task(input.task);
      const item = this.liveAssignment(task.id, targetRole);
      ensure(
        item,
        "NOT_FOUND",
        "No offered assignment for this task and role",
        3,
      );
      ensure(
        item.session_id === session.id,
        "ROLE_DENIED",
        "Assignment belongs to another session",
        6,
      );
      ensure(
        item.lease_expires_at! > utc(),
        "LEASE_EXPIRED",
        "Assignment lease expired; ask operator to reassign",
        6,
      );
      if (item.status === "active") return item; // Idempotent claim.
      ensure(
        item.status === "offered",
        "WRONG_STAGE",
        "Assignment cannot be claimed",
        4,
      );
      const stamp = utc();
      this.store.db
        .query(
          "UPDATE assignments SET status='active',lease_expires_at=?,updated_at=? WHERE id=?",
        )
        .run(expiresAfter(30), stamp, item.id);
      this.store.db
        .query("UPDATE tasks SET version=version+1,updated_at=? WHERE id=?")
        .run(stamp, task.id);
      this.event(task.id, session.id, "assignment.claimed", {
        assignmentId: item.id,
        role: targetRole,
      });
      return this.assignment(item.id);
    });
  }

  revoke(input: {
    task: string;
    role: string;
    expectedVersion: number;
    reason: string;
  }): AssignmentRow {
    const targetRole = role(input.role);
    const expected = nonnegativeInteger(input.expectedVersion, "if-version");
    const reason = nonempty(input.reason, "revocation reason", 500);
    return this.store.write(() => {
      const task = this.task(input.task);
      this.expectedVersion(task, expected);
      const item = this.liveAssignment(task.id, targetRole);
      ensure(item, "NOT_FOUND", "No live role assignment to revoke", 3);
      const stamp = utc();
      this.store.db
        .query(
          "UPDATE assignments SET status='revoked',updated_at=? WHERE id=?",
        )
        .run(stamp, item.id);
      this.store.db
        .query("UPDATE tasks SET version=version+1,updated_at=? WHERE id=?")
        .run(stamp, task.id);
      this.event(task.id, OPERATOR_SESSION, "assignment.revoked", {
        assignmentId: item.id,
        reason,
      });
      return this.assignment(item.id);
    });
  }

  private requireActiveAssignment(
    taskId: string,
    sessionId: string,
  ): AssignmentRow {
    this.session(sessionId);
    const row = this.store.db
      .query<AssignmentRow, [string, string]>(
        "SELECT * FROM assignments WHERE task_id=? AND session_id=? AND status='active' ORDER BY updated_at DESC LIMIT 1",
      )
      .get(taskId, sessionId);
    ensure(row, "ROLE_DENIED", "Session has no active assignment on task", 6);
    ensure(
      row.lease_expires_at! > utc(),
      "LEASE_EXPIRED",
      "Assignment expired; request reassignment",
      6,
    );
    return row;
  }

  heartbeat(taskId: string, sessionId: string): AssignmentRow {
    return this.store.write(() => {
      const assignment = this.requireActiveAssignment(taskId, sessionId);
      this.store.db
        .query(
          "UPDATE assignments SET lease_expires_at=?,updated_at=? WHERE id=?",
        )
        .run(expiresAfter(30), utc(), assignment.id);
      this.event(taskId, sessionId, "assignment.heartbeat", {
        assignmentId: assignment.id,
      });
      return this.assignment(assignment.id);
    });
  }

  next(
    taskId: string,
    sessionId: string,
  ): { task: TaskRow; assignment: AssignmentRow } {
    const task = this.task(taskId);
    const assignment = this.requireActiveAssignment(taskId, sessionId);
    return { task, assignment };
  }

  send(input: {
    from: string;
    to: string;
    body: string;
    task?: string;
    key?: string;
  }): InboxRow {
    const sender = this.session(input.from);
    const recipient = this.session(input.to);
    const body = nonempty(input.body, "message text", 16000);
    const task = input.task === undefined ? null : this.task(input.task).id;
    const key =
      input.key === undefined ? null : identifier(input.key, "idempotency key");
    return this.store.write(() => {
      if (key !== null) {
        const old = this.store.db
          .query<
            InboxRow & { idempotency_key: string | null },
            [string, string]
          >(
            `SELECT m.id,m.sender_session_id,d.target_session_id,m.task_id,m.kind,m.body,
                  d.acknowledged_at,m.idempotency_key
           FROM messages m JOIN message_deliveries d ON d.message_id=m.id
           WHERE m.sender_session_id=? AND m.idempotency_key=?`,
          )
          .get(sender.id, key);
        if (old) {
          if (
            old.body !== body ||
            old.task_id !== task ||
            old.target_session_id !== recipient.id ||
            old.kind !== "plain"
          ) {
            throw new MeldrailError(
              "IDEMPOTENCY_CONFLICT",
              "Key already used for different message content",
              5,
            );
          }
          return old;
        }
      }
      // Replayed committed sends may succeed after the task lease has expired.
      // New messages still require the current active assignment.
      if (task) this.requireActiveAssignment(task, sender.id);
      const result = this.store.db
        .query(
          "INSERT INTO messages(sender_session_id,task_id,body,kind,idempotency_key,created_at) VALUES (?,?,?,'plain',?,?)",
        )
        .run(sender.id, task, body, key, utc());
      const id = Number(result.lastInsertRowid);
      this.store.db
        .query(
          "INSERT INTO message_deliveries(message_id,target_session_id,status) VALUES (?,?,'pending')",
        )
        .run(id, recipient.id);
      this.event(task, sender.id, "message.sent", {
        messageId: id,
        recipient: recipient.id,
      });
      return this.messageForRecipient(id, recipient.id);
    });
  }

  private messageForRecipient(messageId: number, sessionId: string): InboxRow {
    const item = this.store.db
      .query<InboxRow, [number, string]>(
        `SELECT m.id,m.sender_session_id,d.target_session_id,m.task_id,m.kind,m.body,d.acknowledged_at
       FROM messages m JOIN message_deliveries d ON d.message_id=m.id
       WHERE m.id=? AND d.target_session_id=?`,
      )
      .get(messageId, sessionId);
    ensure(
      item,
      "NOT_FOUND",
      `Message M-${messageId} not found for this session`,
      3,
    );
    return item;
  }

  inbox(sessionId: string, max = 5): InboxRow[] {
    this.session(sessionId);
    return this.store.db
      .query<InboxRow, [string, number]>(
        `SELECT m.id,m.sender_session_id,d.target_session_id,m.task_id,m.kind,m.body,d.acknowledged_at
       FROM messages m JOIN message_deliveries d ON d.message_id=m.id
       WHERE d.target_session_id=? AND d.status='pending'
       ORDER BY m.id LIMIT ?`,
      )
      .all(sessionId, limit(max));
  }

  message(sessionId: string, value: string): InboxRow {
    this.session(sessionId);
    const match = /^M-([1-9][0-9]*)$/.exec(value);
    ensure(match, "INVALID_INPUT", "Message ID must look like M-12", 2);
    const id = nonnegativeInteger(match[1], "message ID");
    return this.messageForRecipient(id, sessionId);
  }

  acknowledge(sessionId: string, value: string): InboxRow {
    const message = this.message(sessionId, value);
    return this.store.write(() => {
      const current = this.messageForRecipient(message.id, sessionId);
      if (current.acknowledged_at !== null) return current;
      this.store.db
        .query(
          "UPDATE message_deliveries SET status='acked',acknowledged_at=? WHERE message_id=? AND target_session_id=?",
        )
        .run(utc(), message.id, sessionId);
      this.event(current.task_id, sessionId, "message.acknowledged", {
        messageId: message.id,
      });
      return this.messageForRecipient(message.id, sessionId);
    });
  }

  timeline(taskId: string, max = 5): EventRow[] {
    this.task(taskId);
    return this.store.db
      .query<EventRow, [string, number]>(
        "SELECT * FROM events WHERE task_id=? ORDER BY seq DESC LIMIT ?",
      )
      .all(taskId, limit(max));
  }
}
