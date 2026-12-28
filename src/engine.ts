import { basename } from "node:path";
import {
  recoverStaleCheckRuns,
  runAllChecks,
  runSingleCheck,
} from "./checks.ts";
import {
  addTaskDependency,
  assertDependenciesSatisfied,
  computeProjectSchedule,
  removeTaskDependency,
  unmetDependencies,
  type ScheduleWave,
  type UnmetDependency,
} from "./dependencies.ts";
import { Store, OPERATOR_SESSION, digest, makeId, utc } from "./db.ts";
import { BitDeskError, ensure } from "./errors.ts";
import {
  getTaskNextContext,
  planShow,
  planStepAdd,
  planStepList,
  planSubmit,
  researchAdd,
  researchSubmit,
  reviewFindingResolve,
  type PlanSubmitResult,
  type ResearchSubmitResult,
  type TaskNextContext,
} from "./feature_workflow.ts";
import { checkedRepository } from "./git.ts";
import type {
  AcceptanceCheckRow,
  AgentRow,
  AssignmentRow,
  CheckRunRow,
  ContractDraftCheckRow,
  ContractDraftReqRow,
  ContractDraftRow,
  ContractRow,
  DeliveryRecordRow,
  EventRow,
  FindingResolutionRow,
  InboxRow,
  Page,
  PlanDraftRow,
  ProjectRow,
  RequirementRow,
  ResearchDraftRow,
  ReviewDraftFindingRow,
  ReviewRow,
  SessionRow,
  SnapshotRow,
  TaskRow,
} from "./model.ts";
import {
  checkList,
  checkShow,
  deliverTask,
  evidenceShow,
  getTaskPatchNextContext,
  reviewApprove,
  reviewFindingAdd,
  reviewReject,
  reviewShow,
  workSubmit,
  type DeliverTaskResult,
  type ReviewSubmitResult,
  type WorkSubmitResult,
} from "./patch_workflow.ts";
import {
  backupStore,
  doctorDetailed,
  restoreStore,
  type BackupResult,
  type DoctorDetailedResult,
  type RestoreResult,
} from "./recovery.ts";
import {
  checkArgv,
  identifier,
  keyName,
  lane,
  limit,
  nonempty,
  nonnegativeInteger,
  relativeCwd,
  role,
  type Lane,
  type Role,
} from "./validation.ts";

function parseNumericCursor(cursor: string | undefined, label: string): number {
  if (cursor === undefined) return 0;
  if (!/^[1-9][0-9]*$/.test(cursor)) {
    throw new BitDeskError("INVALID_INPUT", `Invalid ${label} cursor`, 2);
  }
  return nonnegativeInteger(cursor, `${label} cursor`);
}

function parseCompositeCursor(
  cursor: string | undefined,
  label: string,
): { createdAt: string; id: string } | null {
  if (cursor === undefined) return null;
  const idx = cursor.indexOf("|");
  if (idx <= 0 || idx === cursor.length - 1) {
    throw new BitDeskError("INVALID_INPUT", `Invalid ${label} cursor`, 2);
  }
  const createdAt = cursor.slice(0, idx);
  const id = cursor.slice(idx + 1);
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(createdAt)) {
    throw new BitDeskError("INVALID_INPUT", `Invalid ${label} cursor`, 2);
  }
  return { createdAt, id: identifier(id, `${label} cursor id`) };
}

function expiresAfter(minutes: number): string {
  return new Date(Date.now() + minutes * 60_000).toISOString();
}

const TERMINAL_TASK_STAGES = new Set(["canceled", "delivered"]);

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

  doctorDetailed(): DoctorDetailedResult {
    return doctorDetailed(this.store);
  }

  backup(outDir?: string): BackupResult {
    return backupStore(this.store, outDir);
  }

  static restore(
    homeDir: string,
    backupDir: string,
    force = false,
  ): RestoreResult {
    return restoreStore(homeDir, backupDir, force);
  }

  private touchSession(sessionId: string): void {
    this.store.db
      .query("UPDATE sessions SET last_seen_at=? WHERE id=?")
      .run(utc(), sessionId);
  }

  private discardJudgeDraftFindings(
    taskId: string,
    sessionId: string,
    roleName: string,
  ): void {
    if (roleName !== "judge") return;
    this.store.db
      .query(
        "UPDATE review_draft_findings SET status='discarded' WHERE task_id=? AND reviewer_session_id=? AND status='open'",
      )
      .run(taskId, sessionId);
  }

  private expireStaleForSession(taskId: string, sessionId: string): void {
    const rows = this.store.db
      .query<AssignmentRow, [string, string]>(
        "SELECT * FROM assignments WHERE task_id=? AND session_id=? AND status IN ('offered','active')",
      )
      .all(taskId, sessionId);
    const now = utc();
    for (const item of rows) {
      if (item.lease_expires_at > now) continue;
      this.store.db
        .query(
          "UPDATE assignments SET status='expired',updated_at=? WHERE id=?",
        )
        .run(now, item.id);
      this.discardJudgeDraftFindings(taskId, item.session_id, item.role);
      this.event(taskId, OPERATOR_SESSION, "assignment.expired", {
        assignmentId: item.id,
      });
    }
  }

  registerProject(input: { path: string; name: string }): {
    project: ProjectRow;
    binding: string;
  } {
    const name = nonempty(input.name, "project name", 150);
    const repo = checkedRepository(input.path);
    return this.store.write(() => {
      const machine = this.store.machineId();
      const prior = this.store.db
        .query<{ project_id: string }, [string, string]>(
          "SELECT project_id FROM repository_bindings WHERE machine_id=? AND absolute_path=?",
        )
        .get(machine, repo.path);
      if (prior)
        throw new BitDeskError(
          "ALREADY_EXISTS",
          `Repository already registered as ${prior.project_id}`,
          4,
        );
      const priorGit = this.store.db
        .query<{ project_id: string }, [string, string]>(
          "SELECT project_id FROM repository_bindings WHERE machine_id=? AND git_dir=?",
        )
        .get(machine, repo.gitDir);
      if (priorGit)
        throw new BitDeskError(
          "ALREADY_EXISTS",
          `Git repository already registered as ${priorGit.project_id}`,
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
    return this.listProjectsPage(max).items;
  }

  listProjectsPage(max = 5, cursor?: string): Page<ProjectRow> {
    const size = limit(max);
    const parsed = parseCompositeCursor(cursor, "projects");
    const rows = parsed
      ? this.store.db
          .query<ProjectRow, [string, string, string, number]>(
            "SELECT * FROM projects WHERE (created_at < ?) OR (created_at = ? AND id < ?) ORDER BY created_at DESC,id DESC LIMIT ?",
          )
          .all(parsed.createdAt, parsed.createdAt, parsed.id, size + 1)
      : this.store.db
          .query<ProjectRow, [number]>(
            "SELECT * FROM projects ORDER BY created_at DESC,id DESC LIMIT ?",
          )
          .all(size + 1);
    const hasMore = rows.length > size;
    const items = hasMore ? rows.slice(0, size) : rows;
    const last = items[items.length - 1];
    return {
      items,
      nextCursor: hasMore && last ? `${last.created_at}|${last.id}` : null,
    };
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

  setAgentEnabled(agentId: string, enabled: boolean): AgentRow {
    const id = identifier(agentId, "agent");
    ensure(
      id !== "A-operator" || enabled,
      "ROLE_DENIED",
      "Cannot disable local operator agent",
      6,
    );
    return this.store.write(() => {
      const row = this.store.db
        .query<AgentRow, [string]>("SELECT * FROM agents WHERE id=?")
        .get(id);
      ensure(row, "NOT_FOUND", `Agent ${id} not found`, 3);
      const flag = enabled ? 1 : 0;
      if (row.enabled === flag) return row;
      this.store.db
        .query("UPDATE agents SET enabled=? WHERE id=?")
        .run(flag, id);
      if (!enabled) {
        const activeSessions = this.store.db
          .query<SessionRow, [string]>(
            "SELECT * FROM sessions WHERE agent_id=? AND status='active'",
          )
          .all(id);
        for (const s of activeSessions) {
          this.closeSessionInTx(s.id, "agent disabled");
        }
      }
      this.event(
        null,
        OPERATOR_SESSION,
        enabled ? "agent.enabled" : "agent.disabled",
        { agentId: id },
      );
      const updated = this.store.db
        .query<AgentRow, [string]>("SELECT * FROM agents WHERE id=?")
        .get(id);
      ensure(updated, "NOT_FOUND", `Agent ${id} not found`, 3);
      return updated;
    });
  }

  listAgents(max = 5): AgentRow[] {
    return this.listAgentsPage(max).items;
  }

  listAgentsPage(max = 5, cursor?: string): Page<AgentRow> {
    const size = limit(max);
    const parsed = parseCompositeCursor(cursor, "agents");
    const rows = parsed
      ? this.store.db
          .query<AgentRow, [string, string, string, number]>(
            "SELECT * FROM agents WHERE (created_at < ?) OR (created_at = ? AND id < ?) ORDER BY created_at DESC,id DESC LIMIT ?",
          )
          .all(parsed.createdAt, parsed.createdAt, parsed.id, size + 1)
      : this.store.db
          .query<AgentRow, [number]>(
            "SELECT * FROM agents ORDER BY created_at DESC,id DESC LIMIT ?",
          )
          .all(size + 1);
    const hasMore = rows.length > size;
    const items = hasMore ? rows.slice(0, size) : rows;
    const last = items[items.length - 1];
    return {
      items,
      nextCursor: hasMore && last ? `${last.created_at}|${last.id}` : null,
    };
  }

  private closeSessionInTx(sessionId: string, reason: string): SessionRow {
    const row = this.store.db
      .query<SessionRow, [string]>("SELECT * FROM sessions WHERE id=?")
      .get(sessionId);
    ensure(row, "NOT_FOUND", `Session ${sessionId} not found`, 3);
    if (row.status === "closed") return row;
    const stamp = utc();
    this.store.db
      .query("UPDATE sessions SET status='closed',last_seen_at=? WHERE id=?")
      .run(stamp, sessionId);
    const live = this.store.db
      .query<AssignmentRow, [string]>(
        "SELECT * FROM assignments WHERE session_id=? AND status IN ('offered','active')",
      )
      .all(sessionId);
    for (const item of live) {
      this.store.db
        .query(
          "UPDATE assignments SET status='released',updated_at=? WHERE id=?",
        )
        .run(stamp, item.id);
      this.discardJudgeDraftFindings(item.task_id, item.session_id, item.role);
      this.store.db
        .query("UPDATE tasks SET version=version+1,updated_at=? WHERE id=?")
        .run(stamp, item.task_id);
      this.event(item.task_id, OPERATOR_SESSION, "assignment.released", {
        assignmentId: item.id,
        role: item.role,
        reason,
      });
    }
    this.event(null, OPERATOR_SESSION, "session.closed", { sessionId, reason });
    const closed = this.store.db
      .query<SessionRow, [string]>("SELECT * FROM sessions WHERE id=?")
      .get(sessionId);
    ensure(closed, "NOT_FOUND", `Session ${sessionId} not found`, 3);
    return closed;
  }

  closeSession(sessionId: string, reason = "closed by operator"): SessionRow {
    const id = identifier(sessionId, "session");
    ensure(
      id !== OPERATOR_SESSION,
      "ROLE_DENIED",
      "Cannot close local operator session",
      6,
    );
    const cleanReason = nonempty(reason, "close reason", 500);
    return this.store.write(() => this.closeSessionInTx(id, cleanReason));
  }

  startSession(input: {
    agent: string;
    adapter?: string;
    externalRef?: string;
  }): SessionRow {
    this.agent(input.agent);
    const adapter = input.adapter ?? "cli";
    if (!["cli", "opencode", "mcp", "external"].includes(adapter)) {
      throw new BitDeskError("INVALID_INPUT", "Invalid session adapter", 2);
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
          throw new BitDeskError(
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

  createTask(input: {
    project: string;
    title: string;
    goal: string;
    lane?: string;
  }): TaskRow {
    const project = this.project(input.project);
    ensure(
      project.status === "active",
      "WRONG_STAGE",
      "Project is archived",
      4,
    );
    const title = nonempty(input.title, "task title", 200);
    const goal = nonempty(input.goal, "task goal", 16000);
    const taskLane: Lane =
      input.lane === undefined ? "feature" : lane(input.lane);
    return this.store.write(() => {
      const taskId = makeId("T");
      const stamp = utc();
      this.store.db
        .query(
          "INSERT INTO tasks(id,project_id,title,goal,stage,lane,paused,version,created_by_session_id,created_at,updated_at) VALUES (?,?,?,?,'draft',?,0,0,?,?,?)",
        )
        .run(
          taskId,
          project.id,
          title,
          goal,
          taskLane,
          OPERATOR_SESSION,
          stamp,
          stamp,
        );
      this.event(taskId, OPERATOR_SESSION, "task.created", {
        projectId: project.id,
        title,
        lane: taskLane,
      });
      return this.task(taskId);
    });
  }

  setTaskPaused(input: {
    task: string;
    paused: boolean;
    expectedVersion: number;
    reason: string;
  }): TaskRow {
    const expected = nonnegativeInteger(input.expectedVersion, "if-version");
    const reason = nonempty(input.reason, "reason", 500);
    return this.store.write(() => {
      const task = this.task(input.task);
      this.expectedVersion(task, expected);
      ensure(
        !TERMINAL_TASK_STAGES.has(task.stage),
        "WRONG_STAGE",
        "Task is already terminal",
        4,
      );
      const flag = input.paused ? 1 : 0;
      if (task.paused === flag) return task;
      const stamp = utc();
      this.store.db
        .query(
          "UPDATE tasks SET paused=?,version=version+1,updated_at=? WHERE id=?",
        )
        .run(flag, stamp, task.id);
      this.event(
        task.id,
        OPERATOR_SESSION,
        input.paused ? "task.paused" : "task.resumed",
        { reason },
      );
      return this.task(task.id);
    });
  }

  private requireContractEditor(taskId: string, sessionId: string): SessionRow {
    const s = this.session(sessionId);
    if (s.id === OPERATOR_SESSION) return s;
    const assignment = this.requireActiveAssignment(taskId, s.id);
    ensure(
      assignment.role === "orchestrator" || assignment.role === "planner",
      "ROLE_DENIED",
      "Only operator, orchestrator, or planner can edit contracts",
      6,
    );
    return s;
  }

  private activeContractDraft(taskId: string): ContractDraftRow | null {
    return this.store.db
      .query<ContractDraftRow, [string]>(
        "SELECT * FROM contract_drafts WHERE task_id=? AND status='editing'",
      )
      .get(taskId);
  }

  private requireEditableDraft(
    taskId: string,
    expectedDraftVersion?: number,
  ): ContractDraftRow {
    const draft = this.activeContractDraft(taskId);
    ensure(
      draft,
      "NOT_FOUND",
      `No active contract draft for task ${taskId}; run 'contract start'`,
      3,
    );
    if (expectedDraftVersion !== undefined) {
      const expected = nonnegativeInteger(
        expectedDraftVersion,
        "if-draft-version",
      );
      if (draft.version !== expected) {
        throw new BitDeskError(
          "STALE_DRAFT",
          `draft=${draft.id} expected=${expected} actual=${draft.version}`,
          5,
        );
      }
    }
    return draft;
  }

  startContractDraft(input: {
    task: string;
    session: string;
    waiveResearchReason?: string;
    revise?: boolean;
    expectedVersion?: number;
  }): ContractDraftRow {
    const taskId = identifier(input.task, "task");
    const sessionId = identifier(input.session, "session");
    const waiver =
      input.waiveResearchReason === undefined
        ? null
        : nonempty(input.waiveResearchReason, "waive-research reason", 500);
    const revise = input.revise === true;
    const expectedTaskVer = revise
      ? (() => {
          ensure(
            input.expectedVersion !== undefined,
            "USAGE",
            "--revise requires --if-version",
            2,
          );
          return nonnegativeInteger(input.expectedVersion, "if-version");
        })()
      : undefined;

    return this.store.write(() => {
      const task = this.task(taskId);
      let session: SessionRow;
      if (revise) {
        session = this.session(sessionId);
        if (session.id !== OPERATOR_SESSION) {
          this.requireActiveAssignment(taskId, session.id, "orchestrator");
        }
        this.expectedVersion(task, expectedTaskVer!);
        ensure(task.paused === 0, "WRONG_STAGE", "Task is paused", 4);
        ensure(
          !TERMINAL_TASK_STAGES.has(task.stage),
          "WRONG_STAGE",
          `Cannot revise contract in terminal stage ${task.stage}`,
          4,
        );
        ensure(
          task.stage !== "draft" && task.current_contract_id !== null,
          "WRONG_STAGE",
          "Cannot revise contract before initial contract is sealed",
          4,
        );
      } else {
        session = this.requireContractEditor(taskId, sessionId);
        ensure(task.paused === 0, "WRONG_STAGE", "Task is paused", 4);
        ensure(
          task.stage === "draft",
          "WRONG_STAGE",
          `Cannot start contract draft in stage ${task.stage}`,
          4,
        );
      }
      ensure(
        !this.activeContractDraft(task.id),
        "ALREADY_EXISTS",
        `Task ${task.id} already has an editing contract draft`,
        4,
      );
      const draftId = makeId("CD");
      const stamp = utc();
      this.store.db
        .query(
          "INSERT INTO contract_drafts(id,task_id,owner_session_id,status,version,goal,research_waived,waiver_reason,created_at,updated_at) VALUES (?,?,?,'editing',0,?,?,?,?,?)",
        )
        .run(
          draftId,
          task.id,
          session.id,
          task.goal,
          waiver ? 1 : 0,
          waiver,
          stamp,
          stamp,
        );
      if (revise) {
        this.store.db
          .query("UPDATE tasks SET version=version+1,updated_at=? WHERE id=?")
          .run(stamp, task.id);
      }
      if (session.id !== OPERATOR_SESSION) this.touchSession(session.id);
      this.event(
        task.id,
        session.id,
        revise ? "contract.revision_started" : "contract.draft_started",
        {
          draftId,
          revise,
          researchWaived: waiver !== null,
        },
      );
      return this.activeContractDraft(task.id)!;
    });
  }

  addContractRequirement(input: {
    task: string;
    session: string;
    key: string;
    title: string;
    detail: string;
    mandatory?: boolean;
    expectedDraftVersion?: number;
  }): ContractDraftRow {
    const taskId = identifier(input.task, "task");
    const sessionId = identifier(input.session, "session");
    const reqKey = keyName(input.key, "requirement key");
    const title = nonempty(input.title, "requirement title", 200);
    const detail = nonempty(input.detail, "requirement detail", 4000);
    const mandatory = input.mandatory === false ? 0 : 1;
    return this.store.write(() => {
      const session = this.requireContractEditor(taskId, sessionId);
      const task = this.task(taskId);
      ensure(task.paused === 0, "WRONG_STAGE", "Task is paused", 4);
      const draft = this.requireEditableDraft(
        task.id,
        input.expectedDraftVersion,
      );
      const existing = this.store.db
        .query<{ req_key: string }, [string, string]>(
          "SELECT req_key FROM contract_draft_reqs WHERE draft_id=? AND req_key=?",
        )
        .get(draft.id, reqKey);
      if (existing) {
        throw new BitDeskError(
          "ALREADY_EXISTS",
          `Requirement ${reqKey} already exists in draft ${draft.id}`,
          4,
        );
      }
      this.store.db
        .query(
          "INSERT INTO contract_draft_reqs(draft_id,req_key,title,detail,mandatory) VALUES (?,?,?,?,?)",
        )
        .run(draft.id, reqKey, title, detail, mandatory);
      this.store.db
        .query(
          "UPDATE contract_drafts SET version=version+1,updated_at=? WHERE id=?",
        )
        .run(utc(), draft.id);
      if (session.id !== OPERATOR_SESSION) this.touchSession(session.id);
      this.event(task.id, session.id, "contract.req_added", {
        draftId: draft.id,
        reqKey,
        mandatory: mandatory === 1,
      });
      return this.activeContractDraft(task.id)!;
    });
  }

  removeContractRequirement(input: {
    task: string;
    session: string;
    key: string;
    expectedDraftVersion?: number;
  }): ContractDraftRow {
    const taskId = identifier(input.task, "task");
    const sessionId = identifier(input.session, "session");
    const reqKey = keyName(input.key, "requirement key");
    return this.store.write(() => {
      const session = this.requireContractEditor(taskId, sessionId);
      const task = this.task(taskId);
      ensure(task.paused === 0, "WRONG_STAGE", "Task is paused", 4);
      const draft = this.requireEditableDraft(
        task.id,
        input.expectedDraftVersion,
      );
      const removed = this.store.db
        .query("DELETE FROM contract_draft_reqs WHERE draft_id=? AND req_key=?")
        .run(draft.id, reqKey);
      ensure(
        removed.changes > 0,
        "NOT_FOUND",
        `Requirement ${reqKey} not found in draft ${draft.id}`,
        3,
      );
      this.store.db
        .query(
          "UPDATE contract_drafts SET version=version+1,updated_at=? WHERE id=?",
        )
        .run(utc(), draft.id);
      if (session.id !== OPERATOR_SESSION) this.touchSession(session.id);
      this.event(task.id, session.id, "contract.req_removed", {
        draftId: draft.id,
        reqKey,
      });
      return this.activeContractDraft(task.id)!;
    });
  }

  addContractCheck(input: {
    task: string;
    session: string;
    key: string;
    title: string;
    argv: string[];
    reqKeys: string[];
    cwd?: string;
    timeoutSec?: number;
    mandatory?: boolean;
    expectedDraftVersion?: number;
  }): ContractDraftRow {
    const taskId = identifier(input.task, "task");
    const sessionId = identifier(input.session, "session");
    const checkKey = keyName(input.key, "check key");
    const title = nonempty(input.title, "check title", 200);
    const argv = checkArgv(input.argv);
    const cwd = relativeCwd(input.cwd);
    const timeoutSec =
      input.timeoutSec === undefined
        ? 60
        : nonnegativeInteger(input.timeoutSec, "timeout", 600);
    ensure(
      timeoutSec >= 1,
      "INVALID_INPUT",
      "timeout must be between 1 and 600 seconds",
      2,
    );
    const reqKeys = Array.from(
      new Set(input.reqKeys.map((k) => keyName(k, "requirement key"))),
    ).sort();
    ensure(
      reqKeys.length > 0,
      "INVALID_INPUT",
      "check must link at least one requirement via --reqs",
      2,
    );
    const mandatory = input.mandatory === false ? 0 : 1;
    return this.store.write(() => {
      const session = this.requireContractEditor(taskId, sessionId);
      const task = this.task(taskId);
      ensure(task.paused === 0, "WRONG_STAGE", "Task is paused", 4);
      const draft = this.requireEditableDraft(
        task.id,
        input.expectedDraftVersion,
      );
      const existing = this.store.db
        .query<{ check_key: string }, [string, string]>(
          "SELECT check_key FROM contract_draft_checks WHERE draft_id=? AND check_key=?",
        )
        .get(draft.id, checkKey);
      if (existing) {
        throw new BitDeskError(
          "ALREADY_EXISTS",
          `Check ${checkKey} already exists in draft ${draft.id}`,
          4,
        );
      }
      const reqRows = this.store.db
        .query<{ req_key: string }, [string]>(
          "SELECT req_key FROM contract_draft_reqs WHERE draft_id=?",
        )
        .all(draft.id);
      const knownReqs = new Set(reqRows.map((r) => r.req_key));
      for (const rk of reqKeys) {
        if (!knownReqs.has(rk)) {
          throw new BitDeskError(
            "NOT_FOUND",
            `Unknown requirement key ${rk} in draft ${draft.id}`,
            3,
          );
        }
      }
      this.store.db
        .query(
          "INSERT INTO contract_draft_checks(draft_id,check_key,title,argv_json,cwd_rel,timeout_sec,mandatory,req_keys_json) VALUES (?,?,?,?,?,?,?,?)",
        )
        .run(
          draft.id,
          checkKey,
          title,
          JSON.stringify(argv),
          cwd,
          timeoutSec,
          mandatory,
          JSON.stringify(reqKeys),
        );
      this.store.db
        .query(
          "UPDATE contract_drafts SET version=version+1,updated_at=? WHERE id=?",
        )
        .run(utc(), draft.id);
      if (session.id !== OPERATOR_SESSION) this.touchSession(session.id);
      this.event(task.id, session.id, "contract.check_added", {
        draftId: draft.id,
        checkKey,
        reqKeys,
        mandatory: mandatory === 1,
      });
      return this.activeContractDraft(task.id)!;
    });
  }

  removeContractCheck(input: {
    task: string;
    session: string;
    key: string;
    expectedDraftVersion?: number;
  }): ContractDraftRow {
    const taskId = identifier(input.task, "task");
    const sessionId = identifier(input.session, "session");
    const checkKey = keyName(input.key, "check key");
    return this.store.write(() => {
      const session = this.requireContractEditor(taskId, sessionId);
      const task = this.task(taskId);
      ensure(task.paused === 0, "WRONG_STAGE", "Task is paused", 4);
      const draft = this.requireEditableDraft(
        task.id,
        input.expectedDraftVersion,
      );
      const removed = this.store.db
        .query(
          "DELETE FROM contract_draft_checks WHERE draft_id=? AND check_key=?",
        )
        .run(draft.id, checkKey);
      ensure(
        removed.changes > 0,
        "NOT_FOUND",
        `Check ${checkKey} not found in draft ${draft.id}`,
        3,
      );
      this.store.db
        .query(
          "UPDATE contract_drafts SET version=version+1,updated_at=? WHERE id=?",
        )
        .run(utc(), draft.id);
      if (session.id !== OPERATOR_SESSION) this.touchSession(session.id);
      this.event(task.id, session.id, "contract.check_removed", {
        draftId: draft.id,
        checkKey,
      });
      return this.activeContractDraft(task.id)!;
    });
  }

  sealContract(input: {
    task: string;
    session: string;
    expectedDraftVersion: number;
    expectedVersion: number;
  }): { contract: ContractRow; task: TaskRow } {
    const taskId = identifier(input.task, "task");
    const sessionId = identifier(input.session, "session");
    const expectedTaskVer = nonnegativeInteger(
      input.expectedVersion,
      "if-version",
    );
    return this.store.write(() => {
      const session = this.requireContractEditor(taskId, sessionId);
      const task = this.task(taskId);
      this.expectedVersion(task, expectedTaskVer);
      ensure(task.paused === 0, "WRONG_STAGE", "Task is paused", 4);
      ensure(
        !TERMINAL_TASK_STAGES.has(task.stage),
        "WRONG_STAGE",
        `Cannot seal contract in terminal stage ${task.stage}`,
        4,
      );
      ensure(
        task.stage === "draft" || task.current_contract_id !== null,
        "WRONG_STAGE",
        `Cannot seal contract in stage ${task.stage}`,
        4,
      );
      const draft = this.requireEditableDraft(
        task.id,
        input.expectedDraftVersion,
      );
      const reqs = this.store.db
        .query<ContractDraftReqRow, [string]>(
          "SELECT * FROM contract_draft_reqs WHERE draft_id=? ORDER BY req_key",
        )
        .all(draft.id);
      ensure(
        reqs.length > 0,
        "INVALID_INPUT",
        "Contract must define at least one requirement before sealing",
        2,
      );
      const checks = this.store.db
        .query<ContractDraftCheckRow, [string]>(
          "SELECT * FROM contract_draft_checks WHERE draft_id=? ORDER BY check_key",
        )
        .all(draft.id);
      const reqKeySet = new Set(reqs.map((r) => r.req_key));
      const coveredMandatory = new Set<string>();
      const parsedChecks = checks.map((c) => {
        const rawArgv: unknown = JSON.parse(c.argv_json);
        if (
          !Array.isArray(rawArgv) ||
          !rawArgv.every((item): item is string => typeof item === "string")
        ) {
          throw new BitDeskError(
            "INVALID_INPUT",
            `Check ${c.check_key} argv must be an array of strings`,
            2,
          );
        }
        const argv = checkArgv(rawArgv);
        const linkedRaw = JSON.parse(c.req_keys_json) as unknown;
        if (!Array.isArray(linkedRaw) || linkedRaw.length === 0) {
          throw new BitDeskError(
            "INVALID_INPUT",
            `Check ${c.check_key} has no linked requirements`,
            2,
          );
        }
        const linked = Array.from(
          new Set(linkedRaw.map((x) => keyName(x, "requirement key"))),
        ).sort();
        for (const rk of linked) {
          if (!reqKeySet.has(rk)) {
            throw new BitDeskError(
              "INVALID_INPUT",
              `Check ${c.check_key} links unknown requirement ${rk}`,
              2,
            );
          }
          if (c.mandatory === 1) coveredMandatory.add(rk);
        }
        const defSha = digest(
          JSON.stringify({
            argv,
            cwd: c.cwd_rel,
            timeoutSec: c.timeout_sec,
            mandatory: c.mandatory === 1,
          }),
        );
        return { row: c, argv, linked, defSha };
      });
      const uncovered = reqs
        .filter((r) => r.mandatory === 1 && !coveredMandatory.has(r.req_key))
        .map((r) => r.req_key);
      if (uncovered.length > 0) {
        throw new BitDeskError(
          "INVALID_INPUT",
          `Mandatory requirements lack mandatory checks: ${uncovered.join(", ")}`,
          2,
        );
      }

      const revRow = this.store.db
        .query<{ next_rev: number }, [string]>(
          "SELECT COALESCE(MAX(revision),0)+1 AS next_rev FROM contracts WHERE task_id=?",
        )
        .get(task.id);
      const revision = revRow?.next_rev ?? 1;
      const contractId = makeId("C");
      const stamp = utc();
      const contractDigest = digest(
        JSON.stringify({
          goal: draft.goal,
          researchWaived: draft.research_waived === 1,
          waiverReason: draft.waiver_reason,
          reqs: reqs.map((r) => ({
            key: r.req_key,
            title: r.title,
            detail: r.detail,
            mandatory: r.mandatory === 1,
          })),
          checks: parsedChecks.map((c) => ({
            key: c.row.check_key,
            title: c.row.title,
            defSha: c.defSha,
            reqs: c.linked,
          })),
        }),
      );

      this.store.db
        .query(
          "INSERT INTO contracts(id,task_id,revision,goal,research_waived,waiver_reason,digest,sealed_by_session_id,sealed_at) VALUES (?,?,?,?,?,?,?,?,?)",
        )
        .run(
          contractId,
          task.id,
          revision,
          draft.goal,
          draft.research_waived,
          draft.waiver_reason,
          contractDigest,
          session.id,
          stamp,
        );

      const reqIds = new Map<string, string>();
      for (const r of reqs) {
        const rid = makeId("R");
        reqIds.set(r.req_key, rid);
        this.store.db
          .query(
            "INSERT INTO requirements(id,contract_id,req_key,title,detail,mandatory) VALUES (?,?,?,?,?,?)",
          )
          .run(rid, contractId, r.req_key, r.title, r.detail, r.mandatory);
      }
      for (const c of parsedChecks) {
        const cid = makeId("CK");
        this.store.db
          .query(
            "INSERT INTO acceptance_checks(id,contract_id,check_key,title,argv_json,cwd_rel,timeout_sec,mandatory,definition_sha256) VALUES (?,?,?,?,?,?,?,?,?)",
          )
          .run(
            cid,
            contractId,
            c.row.check_key,
            c.row.title,
            JSON.stringify(c.argv),
            c.row.cwd_rel,
            c.row.timeout_sec,
            c.row.mandatory,
            c.defSha,
          );
        for (const rk of c.linked) {
          this.store.db
            .query(
              "INSERT INTO check_requirements(contract_id,check_id,requirement_id) VALUES (?,?,?)",
            )
            .run(contractId, cid, reqIds.get(rk)!);
        }
      }

      this.store.db
        .query(
          "UPDATE contract_drafts SET status='sealed',version=version+1,updated_at=? WHERE id=?",
        )
        .run(stamp, draft.id);

      const nextStage =
        task.lane === "patch"
          ? "building"
          : draft.research_waived === 1
            ? "planning"
            : "researching";

      if (revision >= 2) {
        this.store.db
          .query(
            "UPDATE check_runs SET status='canceled',error_code='CONTRACT_REVISED',summary='Canceled by contract revision',finished_at=? WHERE task_id=? AND status IN ('queued','running')",
          )
          .run(stamp, task.id);
        this.store.db
          .query(
            "UPDATE research_drafts SET status='abandoned',version=version+1,updated_at=? WHERE task_id=? AND status='editing'",
          )
          .run(stamp, task.id);
        this.store.db
          .query(
            "UPDATE plan_drafts SET status='abandoned',version=version+1,updated_at=? WHERE task_id=? AND status='editing'",
          )
          .run(stamp, task.id);
        this.store.db
          .query(
            "UPDATE review_draft_findings SET status='discarded' WHERE task_id=? AND status='open'",
          )
          .run(task.id);
      }

      this.store.db
        .query(
          "UPDATE tasks SET current_contract_id=?,current_plan_id=NULL,current_work_id=NULL,stage=?,version=version+1,updated_at=? WHERE id=?",
        )
        .run(contractId, nextStage, stamp, task.id);
      if (session.id !== OPERATOR_SESSION) this.touchSession(session.id);
      this.event(task.id, session.id, "contract.sealed", {
        contractId,
        revision,
        digest: contractDigest,
        nextStage,
      });

      const sealed = this.store.db
        .query<ContractRow, [string]>("SELECT * FROM contracts WHERE id=?")
        .get(contractId)!;
      return { contract: sealed, task: this.task(task.id) };
    });
  }

  contractSummary(taskId: string):
    | {
        mode: "sealed";
        contract: ContractRow;
        reqs: RequirementRow[];
        checks: AcceptanceCheckRow[];
      }
    | {
        mode: "draft";
        draft: ContractDraftRow;
        reqs: ContractDraftReqRow[];
        checks: ContractDraftCheckRow[];
      }
    | { mode: "none" } {
    const task = this.task(taskId);
    const draft = this.activeContractDraft(task.id);
    if (draft) {
      const reqs = this.store.db
        .query<ContractDraftReqRow, [string]>(
          "SELECT * FROM contract_draft_reqs WHERE draft_id=? ORDER BY req_key",
        )
        .all(draft.id);
      const checks = this.store.db
        .query<ContractDraftCheckRow, [string]>(
          "SELECT * FROM contract_draft_checks WHERE draft_id=? ORDER BY check_key",
        )
        .all(draft.id);
      return { mode: "draft", draft, reqs, checks };
    }
    if (task.current_contract_id) {
      const contract = this.store.db
        .query<ContractRow, [string]>("SELECT * FROM contracts WHERE id=?")
        .get(task.current_contract_id);
      if (contract) {
        const reqs = this.store.db
          .query<RequirementRow, [string]>(
            "SELECT * FROM requirements WHERE contract_id=? ORDER BY req_key",
          )
          .all(contract.id);
        const checks = this.store.db
          .query<AcceptanceCheckRow, [string]>(
            "SELECT * FROM acceptance_checks WHERE contract_id=? ORDER BY check_key",
          )
          .all(contract.id);
        return { mode: "sealed", contract, reqs, checks };
      }
    }
    return { mode: "none" };
  }

  listTasks(projectId: string, max = 5): TaskRow[] {
    return this.listTasksPage(projectId, max).items;
  }

  listTasksPage(projectId: string, max = 5, cursor?: string): Page<TaskRow> {
    this.project(projectId);
    const size = limit(max);
    const parsed = parseCompositeCursor(cursor, "tasks");
    const rows = parsed
      ? this.store.db
          .query<TaskRow, [string, string, string, string, number]>(
            "SELECT * FROM tasks WHERE project_id=? AND ((created_at < ?) OR (created_at = ? AND id < ?)) ORDER BY created_at DESC,id DESC LIMIT ?",
          )
          .all(
            projectId,
            parsed.createdAt,
            parsed.createdAt,
            parsed.id,
            size + 1,
          )
      : this.store.db
          .query<TaskRow, [string, number]>(
            "SELECT * FROM tasks WHERE project_id=? ORDER BY created_at DESC,id DESC LIMIT ?",
          )
          .all(projectId, size + 1);
    const hasMore = rows.length > size;
    const items = hasMore ? rows.slice(0, size) : rows;
    const last = items[items.length - 1];
    return {
      items,
      nextCursor: hasMore && last ? `${last.created_at}|${last.id}` : null,
    };
  }

  cancelTask(input: {
    task: string;
    expectedVersion: number;
    reason: string;
  }): TaskRow {
    const expected = nonnegativeInteger(input.expectedVersion, "if-version");
    const reason = nonempty(input.reason, "cancel reason", 500);
    return this.store.write(() => {
      const task = this.task(input.task);
      this.expectedVersion(task, expected);
      ensure(
        !TERMINAL_TASK_STAGES.has(task.stage),
        "WRONG_STAGE",
        "Task is already terminal",
        4,
      );
      const stamp = utc();
      const live = this.store.db
        .query<AssignmentRow, [string]>(
          "SELECT * FROM assignments WHERE task_id=? AND status IN ('offered','active')",
        )
        .all(task.id);
      for (const item of live) {
        this.store.db
          .query(
            "UPDATE assignments SET status='released',updated_at=? WHERE id=?",
          )
          .run(stamp, item.id);
        this.discardJudgeDraftFindings(task.id, item.session_id, item.role);
        this.event(task.id, OPERATOR_SESSION, "assignment.released", {
          assignmentId: item.id,
          role: item.role,
          reason: "task canceled",
        });
      }
      this.store.db
        .query(
          "UPDATE check_runs SET status='canceled',error_code='TASK_CANCELED',summary='Task canceled',finished_at=? WHERE task_id=? AND status IN ('queued','running')",
        )
        .run(stamp, task.id);
      for (const table of [
        "contract_drafts",
        "research_drafts",
        "plan_drafts",
      ] as const) {
        this.store.db
          .query(
            `UPDATE ${table} SET status='abandoned',version=version+1,updated_at=? WHERE task_id=? AND status='editing'`,
          )
          .run(stamp, task.id);
      }
      this.store.db
        .query(
          "UPDATE review_draft_findings SET status='discarded' WHERE task_id=? AND status='open'",
        )
        .run(task.id);
      this.store.db
        .query(
          "UPDATE tasks SET stage='canceled',version=version+1,updated_at=? WHERE id=?",
        )
        .run(stamp, task.id);
      this.event(task.id, OPERATOR_SESSION, "task.canceled", { reason });
      return this.task(task.id);
    });
  }

  private expectedVersion(task: TaskRow, expected: number): void {
    if (task.version !== expected) {
      throw new BitDeskError(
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
    if (!old || old.lease_expires_at > utc()) return;
    this.store.db
      .query("UPDATE assignments SET status='expired',updated_at=? WHERE id=?")
      .run(utc(), old.id);
    this.discardJudgeDraftFindings(taskId, old.session_id, old.role);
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
        !TERMINAL_TASK_STAGES.has(task.stage),
        "WRONG_STAGE",
        "Task is terminal",
        4,
      );
      this.expireStaleAssignment(task.id, targetRole);
      this.expireStaleForSession(task.id, input.session);
      if (this.liveAssignment(task.id, targetRole)) {
        throw new BitDeskError(
          "ROLE_TAKEN",
          `Task ${task.id} already has an offered/active ${targetRole}`,
          4,
        );
      }
      const otherRole = this.store.db
        .query<AssignmentRow, [string, string, string]>(
          "SELECT * FROM assignments WHERE task_id=? AND session_id=? AND role<>? AND status IN ('offered','active')",
        )
        .get(task.id, input.session, targetRole);
      if (otherRole) {
        throw new BitDeskError(
          "ROLE_DENIED",
          `Session already holds live role ${otherRole.role} on task ${task.id}; start a separate session`,
          6,
        );
      }
      const epochRow = this.store.db
        .query<{ next_epoch: number }, [string, string]>(
          "SELECT COALESCE(MAX(lease_epoch),0)+1 AS next_epoch FROM assignments WHERE task_id=? AND role=?",
        )
        .get(task.id, targetRole);
      const nextEpoch = epochRow?.next_epoch ?? 1;
      const assignmentId = makeId("AS");
      const stamp = utc();
      this.store.db
        .query(
          "INSERT INTO assignments(id,task_id,session_id,role,status,lease_epoch,lease_expires_at,created_at,updated_at) VALUES (?,?,?,?,'offered',?,?,?,?)",
        )
        .run(
          assignmentId,
          task.id,
          input.session,
          targetRole,
          nextEpoch,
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
        leaseEpoch: nextEpoch,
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
      ensure(
        !TERMINAL_TASK_STAGES.has(task.stage),
        "WRONG_STAGE",
        "Task is terminal",
        4,
      );
      assertDependenciesSatisfied(this.store, task.id, "claim role");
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
      if (item.lease_expires_at <= utc()) {
        this.store.db
          .query(
            "UPDATE assignments SET status='expired',updated_at=? WHERE id=?",
          )
          .run(utc(), item.id);
        this.discardJudgeDraftFindings(task.id, item.session_id, item.role);
        this.event(task.id, OPERATOR_SESSION, "assignment.expired", {
          assignmentId: item.id,
        });
        throw new BitDeskError(
          "LEASE_EXPIRED",
          "Assignment lease expired; ask operator to reassign",
          6,
        );
      }
      if (item.status === "active") {
        this.touchSession(session.id);
        return item; // Idempotent claim.
      }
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
      this.touchSession(session.id);
      this.event(task.id, session.id, "assignment.claimed", {
        assignmentId: item.id,
        role: targetRole,
        leaseEpoch: item.lease_epoch,
      });
      return this.assignment(item.id);
    });
  }

  releaseAssignment(input: {
    task: string;
    session: string;
    role: string;
  }): AssignmentRow {
    const session = this.session(input.session);
    const targetRole = role(input.role);
    return this.store.write(() => {
      const task = this.task(input.task);
      const item = this.liveAssignment(task.id, targetRole);
      ensure(item, "NOT_FOUND", "No live assignment for this task and role", 3);
      ensure(
        item.session_id === session.id,
        "ROLE_DENIED",
        "Assignment belongs to another session",
        6,
      );
      const stamp = utc();
      this.store.db
        .query(
          "UPDATE assignments SET status='released',updated_at=? WHERE id=?",
        )
        .run(stamp, item.id);
      this.discardJudgeDraftFindings(task.id, item.session_id, item.role);
      this.store.db
        .query("UPDATE tasks SET version=version+1,updated_at=? WHERE id=?")
        .run(stamp, task.id);
      this.touchSession(session.id);
      this.event(task.id, session.id, "assignment.released", {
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
      ensure(
        !TERMINAL_TASK_STAGES.has(task.stage),
        "WRONG_STAGE",
        "Task is terminal",
        4,
      );
      assertDependenciesSatisfied(this.store, task.id, "claim role");
      const item = this.liveAssignment(task.id, targetRole);
      ensure(item, "NOT_FOUND", "No live role assignment to revoke", 3);
      const stamp = utc();
      this.store.db
        .query(
          "UPDATE assignments SET status='revoked',updated_at=? WHERE id=?",
        )
        .run(stamp, item.id);
      this.discardJudgeDraftFindings(task.id, item.session_id, item.role);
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
    expectedRole?: Role,
  ): AssignmentRow {
    this.session(sessionId);
    const rows = expectedRole
      ? this.store.db
          .query<AssignmentRow, [string, string, string]>(
            "SELECT * FROM assignments WHERE task_id=? AND session_id=? AND role=? AND status='active'",
          )
          .all(taskId, sessionId, expectedRole)
      : this.store.db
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

  heartbeat(
    taskId: string,
    sessionId: string,
    expectedRole?: string,
  ): AssignmentRow {
    const r = expectedRole === undefined ? undefined : role(expectedRole);
    return this.store.write(() => {
      const assignment = this.requireActiveAssignment(taskId, sessionId, r);
      const stamp = utc();
      this.store.db
        .query(
          "UPDATE assignments SET lease_expires_at=?,updated_at=? WHERE id=?",
        )
        .run(expiresAfter(30), stamp, assignment.id);
      this.touchSession(sessionId);
      // Do not append an immutable event per heartbeat to avoid journal bloat.
      return this.assignment(assignment.id);
    });
  }

  next(
    taskId: string,
    sessionId: string,
    expectedRole?: string,
  ): { task: TaskRow; assignment: AssignmentRow } {
    const r = expectedRole === undefined ? undefined : role(expectedRole);
    const task = this.task(taskId);
    const assignment = this.requireActiveAssignment(taskId, sessionId, r);
    return { task, assignment };
  }

  nextForCaller(
    taskId: string,
    sessionId: string,
    expectedRole?: string,
  ): { task: TaskRow; role: Role | "operator"; sessionId: string } {
    const cleanSid = identifier(sessionId, "session");
    if (cleanSid === OPERATOR_SESSION) {
      const task = this.task(taskId);
      if (expectedRole === undefined) {
        return { task, role: "operator", sessionId: OPERATOR_SESSION };
      }
      const assignment = this.requireActiveAssignment(
        taskId,
        cleanSid,
        role(expectedRole),
      );
      return { task, role: assignment.role, sessionId: assignment.session_id };
    }
    const res = this.next(taskId, cleanSid, expectedRole);
    return {
      task: res.task,
      role: res.assignment.role,
      sessionId: res.assignment.session_id,
    };
  }

  send(input: {
    from: string;
    to: string;
    body: string;
    task?: string;
    key?: string;
  }): InboxRow {
    const fromId = identifier(input.from, "sender session");
    const toId = identifier(input.to, "recipient session");
    const body = nonempty(input.body, "message text", 16000);
    const taskId =
      input.task === undefined ? null : identifier(input.task, "task");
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
          .get(fromId, key);
        if (old) {
          if (
            old.body !== body ||
            old.task_id !== taskId ||
            old.target_session_id !== toId ||
            old.kind !== "plain"
          ) {
            throw new BitDeskError(
              "IDEMPOTENCY_CONFLICT",
              "Key already used for different message content",
              5,
            );
          }
          // Committed replay succeeds even if recipient later closed or lease expired.
          return old;
        }
      }
      const sender = this.session(fromId);
      const recipient = this.session(toId);
      const task = taskId === null ? null : this.task(taskId).id;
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
      this.touchSession(sender.id);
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
    return this.inboxPage(sessionId, max).items;
  }

  inboxPage(sessionId: string, max = 5, cursor?: string): Page<InboxRow> {
    this.session(sessionId);
    const size = limit(max);
    const afterId = parseNumericCursor(cursor, "inbox");
    const rows = this.store.db
      .query<InboxRow, [string, number, number]>(
        `SELECT m.id,m.sender_session_id,d.target_session_id,m.task_id,m.kind,m.body,d.acknowledged_at
       FROM messages m JOIN message_deliveries d ON d.message_id=m.id
       WHERE d.target_session_id=? AND d.status='pending' AND m.id>?
       ORDER BY m.id LIMIT ?`,
      )
      .all(sessionId, afterId, size + 1);
    const hasMore = rows.length > size;
    const items = hasMore ? rows.slice(0, size) : rows;
    const last = items[items.length - 1];
    return {
      items,
      nextCursor: hasMore && last ? String(last.id) : null,
    };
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
      const stamp = utc();
      this.store.db
        .query(
          "UPDATE message_deliveries SET status='acked',acknowledged_at=? WHERE message_id=? AND target_session_id=?",
        )
        .run(stamp, message.id, sessionId);
      this.touchSession(sessionId);
      this.event(current.task_id, sessionId, "message.acknowledged", {
        messageId: message.id,
      });
      return this.messageForRecipient(message.id, sessionId);
    });
  }

  timeline(taskId: string, max = 5): EventRow[] {
    return this.timelinePage(taskId, max).items;
  }

  timelinePage(taskId: string, max = 5, cursor?: string): Page<EventRow> {
    this.task(taskId);
    const size = limit(max);
    const rows =
      cursor === undefined
        ? this.store.db
            .query<EventRow, [string, number]>(
              "SELECT * FROM events WHERE task_id=? ORDER BY seq DESC LIMIT ?",
            )
            .all(taskId, size + 1)
        : this.store.db
            .query<EventRow, [string, number, number]>(
              "SELECT * FROM events WHERE task_id=? AND seq<? ORDER BY seq DESC LIMIT ?",
            )
            .all(taskId, parseNumericCursor(cursor, "timeline"), size + 1);
    const hasMore = rows.length > size;
    const items = hasMore ? rows.slice(0, size) : rows;
    const last = items[items.length - 1];
    return {
      items,
      nextCursor: hasMore && last ? String(last.seq) : null,
    };
  }

  // Helper seams for workflow modules (M2/M3).
  requireAssignment(
    taskId: string,
    sessionId: string,
    expectedRole?: Role,
  ): AssignmentRow {
    return this.requireActiveAssignment(taskId, sessionId, expectedRole);
  }

  recordEvent(
    taskId: string | null,
    actorSessionId: string,
    eventType: string,
    payload: object,
  ): void {
    this.event(taskId, actorSessionId, eventType, payload);
  }

  assertTaskVersion(task: TaskRow, expected: number): void {
    this.expectedVersion(task, expected);
  }

  // Patch-lane workflow methods (M1).
  workSubmit(input: {
    task: string;
    summary: string;
    expectedVersion: number;
    session: string;
    worktree?: string;
    key?: string;
  }): WorkSubmitResult {
    return workSubmit(this.store, input);
  }

  checkList(input: {
    task: string;
    workId?: string;
  }): Array<{ check: AcceptanceCheckRow; latestRun: CheckRunRow | null }> {
    return checkList(this.store, {
      taskId: input.task,
      ...(input.workId === undefined ? {} : { workId: input.workId }),
    });
  }

  async checkRun(input: {
    task: string;
    checkKey?: string;
    all?: boolean;
    session: string;
  }): Promise<
    | {
        mode: "single";
        check: AcceptanceCheckRow;
        run: CheckRunRow;
        task: TaskRow;
      }
    | {
        mode: "all";
        total: number;
        passed: number;
        failed: number;
        task: TaskRow;
        runs: CheckRunRow[];
      }
  > {
    if (input.all) {
      const res = await runAllChecks(this.store, {
        taskId: input.task,
        sessionId: input.session,
      });
      return { mode: "all", ...res };
    }
    ensure(
      input.checkKey !== undefined,
      "USAGE",
      "Pass --check KEY or --all",
      2,
    );
    const res = await runSingleCheck(this.store, {
      taskId: input.task,
      checkKey: input.checkKey,
      sessionId: input.session,
    });
    return { mode: "single", ...res };
  }

  checkShow(runId: string): { run: CheckRunRow; check: AcceptanceCheckRow } {
    return checkShow(this.store, runId);
  }

  checkRecover(taskId?: string): number {
    return recoverStaleCheckRuns(this.store, taskId);
  }

  evidenceShow(sha256: string, maxLines = 40) {
    return evidenceShow(this.store, sha256, maxLines);
  }

  reviewShow(input: { artifactId: string; sessionId?: string }) {
    return reviewShow(this.store, input);
  }

  reviewFindingAdd(input: {
    artifactId: string;
    severity: string;
    text: string;
    reqKey?: string;
    session: string;
  }): ReviewDraftFindingRow {
    return reviewFindingAdd(this.store, input);
  }

  reviewApprove(input: {
    artifactId: string;
    note: string;
    expectedVersion: number;
    session: string;
    key?: string;
  }): ReviewSubmitResult {
    return reviewApprove(this.store, input);
  }

  reviewReject(input: {
    artifactId: string;
    note: string;
    expectedVersion: number;
    session: string;
    key?: string;
  }): ReviewSubmitResult {
    return reviewReject(this.store, input);
  }

  deliverTask(input: {
    task: string;
    kind: string;
    ref: string;
    note: string;
    expectedVersion: number;
    session?: string;
    key?: string;
  }): DeliverTaskResult {
    return deliverTask(this.store, input);
  }

  taskPatchNextContext(task: TaskRow) {
    return getTaskPatchNextContext(this.store, task);
  }

  // Feature-lane workflow methods (M2).
  researchAdd(input: {
    task: string;
    key: string;
    source: string;
    text: string;
    reqKey?: string;
    expectedDraftVersion?: number;
    session: string;
  }): ResearchDraftRow {
    return researchAdd(this.store, input);
  }

  researchSubmit(input: {
    task: string;
    summary: string;
    expectedVersion: number;
    expectedDraftVersion?: number;
    session: string;
    key?: string;
  }): ResearchSubmitResult {
    return researchSubmit(this.store, input);
  }

  planStepAdd(input: {
    task: string;
    key: string;
    title: string;
    text: string;
    reqKeys: string[];
    expectedDraftVersion?: number;
    session: string;
  }): PlanDraftRow {
    return planStepAdd(this.store, input);
  }

  planStepList(
    taskId: string,
  ): Array<{ key: string; order: number; title: string; reqKeys: string[] }> {
    return planStepList(this.store, taskId);
  }

  planSubmit(input: {
    task: string;
    summary: string;
    expectedVersion: number;
    expectedDraftVersion?: number;
    session: string;
    key?: string;
  }): PlanSubmitResult {
    return planSubmit(this.store, input);
  }

  planShow(input: { id: string; stepKey?: string }) {
    return planShow(this.store, input);
  }

  reviewFindingResolve(input: {
    findingId: string;
    artifactId: string;
    resolution: string;
    text: string;
    session: string;
  }): FindingResolutionRow {
    return reviewFindingResolve(this.store, input);
  }

  taskNextContext(task: TaskRow): TaskNextContext {
    return getTaskNextContext(this.store, task);
  }

  snapshot(snapshotId: string): SnapshotRow {
    const id = identifier(snapshotId, "snapshot");
    const row = this.store.db
      .query<SnapshotRow, [string]>("SELECT * FROM snapshots WHERE id=?")
      .get(id);
    ensure(row, "NOT_FOUND", `Snapshot ${id} not found`, 3);
    return row;
  }

  latestReview(artifactId: string): ReviewRow | null {
    return this.store.db
      .query<ReviewRow, [string]>(
        "SELECT * FROM reviews WHERE artifact_id=? ORDER BY created_at DESC LIMIT 1",
      )
      .get(identifier(artifactId, "artifact"));
  }

  latestDelivery(taskId: string): DeliveryRecordRow | null {
    return this.store.db
      .query<DeliveryRecordRow, [string]>(
        "SELECT * FROM delivery_records WHERE task_id=? ORDER BY created_at DESC LIMIT 1",
      )
      .get(identifier(taskId, "task"));
  }

  addDependency(input: {
    task: string;
    dependsOn: string;
    kind?: string;
    expectedVersion: number;
  }) {
    return addTaskDependency(this.store, input);
  }

  removeDependency(input: {
    task: string;
    dependsOn: string;
    expectedVersion: number;
  }) {
    return removeTaskDependency(this.store, input);
  }

  unmetDependencies(taskId: string): UnmetDependency[] {
    return unmetDependencies(this.store, taskId);
  }

  projectSchedule(projectId: string): ScheduleWave[] {
    this.project(projectId);
    return computeProjectSchedule(this.store, projectId);
  }

  ensureProject(input: { path: string; name?: string }): ProjectRow {
    const repo = checkedRepository(input.path);
    const machine = this.store.machineId();
    const prior =
      this.store.db
        .query<{ project_id: string }, [string, string]>(
          "SELECT project_id FROM repository_bindings WHERE machine_id=? AND absolute_path=?",
        )
        .get(machine, repo.path) ??
      this.store.db
        .query<{ project_id: string }, [string, string]>(
          "SELECT project_id FROM repository_bindings WHERE machine_id=? AND git_dir=?",
        )
        .get(machine, repo.gitDir);
    if (prior) return this.project(prior.project_id);
    const fallbackName = basename(repo.path) || "repo";
    return this.registerProject({
      path: repo.path,
      name: input.name ?? fallbackName,
    }).project;
  }

  ensureSession(input: {
    agent: string;
    adapter?: string;
    externalRef?: string;
  }): SessionRow {
    this.agent(input.agent);
    const adapter = input.adapter ?? "cli";
    if (!["cli", "opencode", "mcp", "external"].includes(adapter)) {
      throw new BitDeskError("INVALID_INPUT", "Invalid session adapter", 2);
    }
    if (input.externalRef !== undefined) {
      const ext = nonempty(input.externalRef, "external reference", 200);
      const existing = this.store.db
        .query<SessionRow, [string, string, string]>(
          "SELECT * FROM sessions WHERE agent_id=? AND adapter=? AND external_ref=?",
        )
        .get(input.agent, adapter, ext);
      if (existing) {
        ensure(
          existing.status === "active",
          "ROLE_DENIED",
          `Session ${existing.id} is closed`,
          6,
        );
        return existing;
      }
      return this.startSession({
        agent: input.agent,
        adapter,
        externalRef: ext,
      });
    }
    const active = this.store.db
      .query<SessionRow, [string, string]>(
        "SELECT * FROM sessions WHERE agent_id=? AND adapter=? AND status='active' ORDER BY last_seen_at DESC, created_at DESC LIMIT 1",
      )
      .get(input.agent, adapter);
    if (active) return active;
    return this.startSession({ agent: input.agent, adapter });
  }

  activeAssignmentsForSession(sessionId: string): AssignmentRow[] {
    this.session(sessionId);
    const now = utc();
    return this.store.db
      .query<AssignmentRow, [string, string]>(
        `SELECT a.* FROM assignments a
         JOIN tasks t ON t.id=a.task_id
         WHERE a.session_id=? AND a.status='active' AND a.lease_expires_at>?
           AND t.stage NOT IN ('canceled','delivered')
         ORDER BY a.updated_at DESC`,
      )
      .all(sessionId, now);
  }

  startWorkflow(input: {
    path: string;
    projectName?: string;
    title: string;
    goal: string;
    lane?: string;
    argv: string[];
    cwd?: string;
    timeoutSec?: number;
    waiveResearchReason?: string;
    assignToSession?: string;
    assignRole?: string;
  }): {
    project: ProjectRow;
    task: TaskRow;
    contract: ContractRow;
    assignment: AssignmentRow | null;
  } {
    const project = this.ensureProject({
      path: input.path,
      ...(input.projectName === undefined ? {} : { name: input.projectName }),
    });
    const created = this.createTask({
      project: project.id,
      title: input.title,
      goal: input.goal,
      lane: input.lane ?? "patch",
    });
    this.startContractDraft({
      task: created.id,
      session: OPERATOR_SESSION,
      ...(input.waiveResearchReason === undefined
        ? {}
        : { waiveResearchReason: input.waiveResearchReason }),
    });
    this.addContractRequirement({
      task: created.id,
      session: OPERATOR_SESSION,
      key: "REQ-1",
      title: input.title,
      detail: input.goal,
      expectedDraftVersion: 0,
    });
    this.addContractCheck({
      task: created.id,
      session: OPERATOR_SESSION,
      key: "ACC-1",
      title: "Acceptance check",
      argv: input.argv,
      reqKeys: ["REQ-1"],
      ...(input.cwd === undefined ? {} : { cwd: input.cwd }),
      ...(input.timeoutSec === undefined
        ? {}
        : { timeoutSec: input.timeoutSec }),
      expectedDraftVersion: 1,
    });
    const sealed = this.sealContract({
      task: created.id,
      session: OPERATOR_SESSION,
      expectedDraftVersion: 2,
      expectedVersion: created.version,
    });
    let assignment: AssignmentRow | null = null;
    let finalTask = sealed.task;
    if (input.assignToSession !== undefined) {
      const targetRole =
        input.assignRole ??
        (finalTask.lane === "patch"
          ? "builder"
          : finalTask.stage === "researching"
            ? "explorer"
            : "planner");
      this.assign({
        task: finalTask.id,
        session: input.assignToSession,
        role: targetRole,
        expectedVersion: finalTask.version,
      });
      assignment = this.claim({
        task: finalTask.id,
        session: input.assignToSession,
        role: targetRole,
      });
      finalTask = this.task(finalTask.id);
    }
    return {
      project,
      task: finalTask,
      contract: sealed.contract,
      assignment,
    };
  }
}
