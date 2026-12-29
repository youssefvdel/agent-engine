import {
  actorSession,
  callerSession,
  getFlag,
  resolveContractDraftVersion,
  resolveTask,
  resolveTaskVersion,
  verifyFlags,
  type Parsed,
} from "./cli_parser.ts";
import { OPERATOR_SESSION } from "./db.ts";
import type { Engine } from "./engine.ts";
import { BitDeskError } from "./errors.ts";
import {
  projectIdForCwd,
  roleCategoryToInternal,
  roleInboxNotice,
  roleQueue,
  stagesForCategory,
  type RoleCategory,
  type TaskStage,
} from "./role_queues.ts";
import { preview, resolveTextInput } from "./validation.ts";
import { attachMessageFiles, MAX_SUMMARY_LENGTH } from "./handoff.ts";

export type ParsedBlock = {
  headers: Map<string, string>;
  body: string;
};

const BLOCK_HEADER_KEYS = new Set([
  "key",
  "source",
  "req",
  "reqs",
  "title",
  "severity",
]);

/**
 * Parses 1 or more plain-text blocks separated by a line containing only `---`.
 * Only recognized leading `header: value` lines are parsed as headers; all
 * remaining lines form the body.
 */
export function parseAddBlocks(raw: string): ParsedBlock[] {
  const normalized = raw.replace(/\r\n/g, "\n");
  const chunks = normalized
    .split(/\n---+\s*\n|^---+\s*\n|\n---+\s*$/m)
    .map((c) => c.trim())
    .filter(Boolean);
  if (chunks.length === 0) {
    throw new BitDeskError("INVALID_INPUT", "Input contains no items", 2);
  }
  return chunks.map((chunk, idx) => {
    const lines = chunk.split("\n");
    const headers = new Map<string, string>();
    let i = 0;
    while (i < lines.length) {
      const m = /^([a-z][a-z_-]*):\s*(.+)$/.exec(lines[i]!);
      if (!m || !BLOCK_HEADER_KEYS.has(m[1]!.toLowerCase())) break;
      headers.set(m[1]!.toLowerCase(), m[2]!.trim());
      i++;
    }
    const body = lines.slice(i).join("\n").trim();
    if (!body) {
      throw new BitDeskError(
        "INVALID_INPUT",
        `Block #${idx + 1} is missing body text`,
        2,
      );
    }
    return { headers, body };
  });
}

function nextSeqKey(existing: Set<string>, prefix: string): string {
  let n = 1;
  while (existing.has(`${prefix}${n}`)) n++;
  const key = `${prefix}${n}`;
  existing.add(key);
  return key;
}

function existingResearchKeys(engine: Engine, taskId: string): Set<string> {
  const rows = engine.store.db
    .query<{ item_key: string }, [string]>(
      `SELECT ri.item_key FROM research_draft_items ri
       JOIN research_drafts rd ON rd.id = ri.draft_id
       WHERE rd.task_id=? AND rd.status='editing'`,
    )
    .all(taskId);
  return new Set(rows.map((r) => r.item_key));
}

function existingPlanKeys(engine: Engine, taskId: string): Set<string> {
  return new Set(engine.planStepList(taskId).map((s) => s.key));
}

function currentReviewArtifactId(engine: Engine, taskId: string): string {
  const task = engine.task(taskId);
  if (task.stage === "plan_review") {
    const row = engine.store.db
      .query<{ id: string }, [string]>(
        "SELECT id FROM artifacts WHERE task_id=? AND kind='plan' ORDER BY revision DESC LIMIT 1",
      )
      .get(taskId);
    if (row) return row.id;
  }
  if (task.stage === "work_review") {
    if (task.current_work_id) return task.current_work_id;
    const row = engine.store.db
      .query<{ id: string }, [string]>(
        "SELECT id FROM artifacts WHERE task_id=? AND kind='work' ORDER BY revision DESC LIMIT 1",
      )
      .get(taskId);
    if (row) return row.id;
  }
  throw new BitDeskError(
    "WRONG_STAGE",
    `No artifact awaiting review in stage ${task.stage}`,
    4,
  );
}

/**
 * Promotes an offered `orchestrator` assignment or self-claims an unassigned
 * one for `sessionId` on `taskId`. Safe no-op for `S-operator` or when the
 * caller already holds another active role (e.g. `planner`) on the task.
 */
export function ensureOrchestratorClaimed(
  engine: Engine,
  taskId: string,
  sessionId: string,
): void {
  if (sessionId === OPERATOR_SESSION) return;
  const existing = engine.store.db
    .query<{ status: string; session_id: string }, [string]>(
      `SELECT status, session_id FROM assignments
       WHERE task_id=? AND role='orchestrator' AND status IN ('active','offered')
       ORDER BY CASE status WHEN 'active' THEN 0 ELSE 1 END, updated_at DESC
       LIMIT 1`,
    )
    .get(taskId);
  if (existing?.status === "offered" && existing.session_id === sessionId) {
    engine.claim({ task: taskId, session: sessionId, role: "orchestrator" });
    return;
  }
  if (!existing) {
    const otherLive = engine.store.db
      .query<{ role: string }, [string, string]>(
        `SELECT role FROM assignments
         WHERE task_id=? AND session_id=? AND role<>'orchestrator' AND status IN ('active','offered')
         LIMIT 1`,
      )
      .get(taskId, sessionId);
    if (!otherLive) {
      engine.claimOrSelfAssign({
        task: taskId,
        session: sessionId,
        role: "orchestrator",
      });
    }
  }
}

/**
 * Automatically claims an offered role, or self-assigns an unassigned role when
 * the task is currently in a stage belonging to `category`. Never overrides
 * another active/offered session's lock.
 */
function ensureRoleClaimed(
  engine: Engine,
  taskId: string,
  category: RoleCategory,
  sessionId: string,
): void {
  const role = roleCategoryToInternal(category);
  const existing = engine.store.db
    .query<{ status: string; session_id: string }, [string, string]>(
      `SELECT status, session_id FROM assignments
       WHERE task_id=? AND role=? AND status IN ('active','offered')
       ORDER BY CASE status WHEN 'active' THEN 0 ELSE 1 END, updated_at DESC
       LIMIT 1`,
    )
    .get(taskId, role);
  if (existing?.status === "offered" && existing.session_id === sessionId) {
    engine.claim({ task: taskId, session: sessionId, role });
    return;
  }
  if (!existing) {
    const task = engine.task(taskId);
    if (stagesForCategory(category).includes(task.stage)) {
      engine.claimOrSelfAssign({ task: taskId, session: sessionId, role });
    }
  }
}

function resolveTaskForRole(
  engine: Engine,
  category: RoleCategory,
  words: string[],
  flags: Map<string, string>,
): string {
  const explicit = words[2] ?? flags.get("task");
  if (explicit) return explicit;
  const stages = stagesForCategory(category);
  const cwdProject = projectIdForCwd(engine.store) ?? undefined;
  const caller = flags.get("session") ?? process.env.BITDESK_SESSION;
  if (caller) {
    const role = roleCategoryToInternal(category);
    const active = engine.activeAssignmentsForSession(caller);
    const activeForStage = active.filter((a) => {
      const t = engine.task(a.task_id);
      return (
        a.role === role &&
        stages.includes(t.stage) &&
        (cwdProject === undefined || t.project_id === cwdProject)
      );
    });
    if (activeForStage.length === 1) return activeForStage[0]!.task_id;
    const offered = engine.store.db
      .query<
        { task_id: string; stage: TaskStage; project_id: string },
        [string, string]
      >(
        `SELECT a.task_id, t.stage, t.project_id FROM assignments a
         JOIN tasks t ON t.id = a.task_id
         WHERE a.session_id=? AND a.role=? AND a.status='offered'
           AND t.stage NOT IN ('canceled','delivered')
         ORDER BY a.updated_at DESC`,
      )
      .all(caller, role);
    const offeredForStage = offered.filter(
      (o) =>
        stages.includes(o.stage) &&
        (cwdProject === undefined || o.project_id === cwdProject),
    );
    if (offeredForStage.length === 1) return offeredForStage[0]!.task_id;
  }
  const queue = roleQueue(engine.store, category, cwdProject).filter(
    (item) => item.paused === 0 && item.unmetCount === 0,
  );
  if (queue.length === 1) return queue[0]!.taskId;
  if (caller) {
    const active = engine.activeAssignmentsForSession(caller).filter((a) => {
      if (cwdProject === undefined) return true;
      return engine.task(a.task_id).project_id === cwdProject;
    });
    if (active.length === 1) return active[0]!.task_id;
  }
  return resolveTask(engine, words, flags);
}

function withNotice(
  engine: Engine,
  category: RoleCategory,
  output: string,
  flags: Map<string, string>,
): string {
  const session = flags.get("session") ?? process.env.BITDESK_SESSION;
  const notice = roleInboxNotice(engine.store, category, session);
  return notice.text ? `${output}\n${notice.text}` : output;
}

export function handleSimpleRoleAdd(
  category: RoleCategory,
  p: Parsed,
  engine: Engine,
): string | null {
  // --- EXPLORE ---
  if (category === "explore") {
    verifyFlags(
      p,
      ["task", "key", "source", "req", "text", "session", "if-draft-version"],
      [2, 3],
    );
    const taskId = resolveTaskForRole(engine, category, p.words, p.flags);
    const session = actorSession(p.flags);
    ensureRoleClaimed(engine, taskId, category, session);
    const keys = existingResearchKeys(engine, taskId);
    const expectedDraftVersion = p.flags.has("if-draft-version")
      ? Number(getFlag(p.flags, "if-draft-version"))
      : undefined;
    const rawText = getFlag(p.flags, "text");
    const blocks = parseAddBlocks(rawText);
    const explicitKey = p.flags.get("key");
    const addedKeys: string[] = [];
    let lastDraftId = "";
    let lastVersion = 0;
    for (const b of blocks) {
      const key =
        b.headers.get("key") ??
        (blocks.length === 1 && explicitKey !== undefined
          ? explicitKey
          : nextSeqKey(keys, "R"));
      const source = b.headers.get("source") ?? p.flags.get("source") ?? "-";
      const reqKey = b.headers.get("req") ?? p.flags.get("req");
      const r = engine.researchAdd({
        task: taskId,
        key,
        source,
        text: b.body,
        ...(reqKey === undefined ? {} : { reqKey }),
        ...(blocks.length === 1 && expectedDraftVersion !== undefined
          ? { expectedDraftVersion }
          : {}),
        session,
      });
      addedKeys.push(key);
      lastDraftId = r.id;
      lastVersion = r.version;
    }
    const line =
      blocks.length === 1
        ? `OK draft=${lastDraftId} key=${addedKeys[0]} version=${lastVersion}`
        : `OK added=${blocks.length} keys=${addedKeys.join(",")} draft=${lastDraftId} version=${lastVersion}`;
    return withNotice(engine, category, line, p.flags);
  }

  // --- PLAN ---
  if (category === "plan") {
    verifyFlags(p, ["task", "key", "title", "reqs", "text", "session"], [2, 3]);
    const taskId = resolveTaskForRole(engine, category, p.words, p.flags);
    const session = actorSession(p.flags);
    ensureRoleClaimed(engine, taskId, category, session);
    const keys = existingPlanKeys(engine, taskId);
    const blocks = parseAddBlocks(getFlag(p.flags, "text"));
    const explicitKey = p.flags.get("key");
    const addedKeys: string[] = [];
    let lastDraftId = "";
    let lastVersion = 0;
    for (const b of blocks) {
      const key =
        b.headers.get("key") ??
        (blocks.length === 1 && explicitKey !== undefined
          ? explicitKey
          : nextSeqKey(keys, "S"));
      const title =
        b.headers.get("title") ??
        (blocks.length === 1 ? p.flags.get("title") : undefined) ??
        b.body.split("\n")[0]!.slice(0, 80);
      const reqRaw = b.headers.get("reqs") ?? p.flags.get("reqs") ?? "";
      const reqKeys = reqRaw
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      const r = engine.planStepAdd({
        task: taskId,
        key,
        title,
        text: b.body,
        reqKeys,
        session,
      });
      addedKeys.push(key);
      lastDraftId = r.id;
      lastVersion = r.version;
    }
    const line =
      blocks.length === 1
        ? `OK added=1 key=${addedKeys[0]} draft=${lastDraftId} version=${lastVersion}`
        : `OK added=${blocks.length} keys=${addedKeys.join(",")} draft=${lastDraftId} version=${lastVersion}`;
    return withNotice(engine, category, line, p.flags);
  }

  // --- REVIEW ---
  if (category === "review") {
    verifyFlags(
      p,
      ["task", "severity", "req", "text", "file", "session"],
      [2, 3],
    );
    const session = callerSession(p.flags);
    const rawTarget = p.words[2];
    let artifactId: string;
    if (
      rawTarget &&
      (rawTarget.startsWith("PL-") || rawTarget.startsWith("W-"))
    ) {
      artifactId = rawTarget;
      const art = engine.store.db
        .query<{ task_id: string }, [string]>(
          "SELECT task_id FROM artifacts WHERE id=?",
        )
        .get(artifactId);
      if (art) ensureRoleClaimed(engine, art.task_id, category, session);
    } else {
      const taskId = resolveTaskForRole(engine, category, p.words, p.flags);
      ensureRoleClaimed(engine, taskId, category, session);
      artifactId = currentReviewArtifactId(engine, taskId);
    }
    let attSuffix = "";
    if (p.flags.has("file")) {
      const filePaths = getFlag(p.flags, "file")
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);
      const attached = attachMessageFiles(engine.store, filePaths);
      attSuffix = attached
        .map(
          (a) => `\n[attachment:${a.name} sha=${a.sha256} bytes=${a.byteSize}]`,
        )
        .join("");
    }
    const blocks = parseAddBlocks(getFlag(p.flags, "text"));
    const findingIds: string[] = [];
    let lastSeverity = "";
    for (let i = 0; i < blocks.length; i++) {
      const b = blocks[i]!;
      const severity =
        b.headers.get("severity") ?? p.flags.get("severity") ?? "major";
      const reqKey = b.headers.get("req") ?? p.flags.get("req");
      const text = i === blocks.length - 1 ? `${b.body}${attSuffix}` : b.body;
      const r = engine.reviewFindingAdd({
        artifactId,
        severity,
        text,
        ...(reqKey === undefined ? {} : { reqKey }),
        session,
      });
      findingIds.push(r.id);
      lastSeverity = r.severity;
    }
    const line =
      blocks.length === 1
        ? `OK finding=${findingIds[0]} artifact=${artifactId} severity=${lastSeverity}`
        : `OK added=${blocks.length} findings=${findingIds.join(",")} artifact=${artifactId}`;
    return withNotice(engine, category, line, p.flags);
  }

  return null;
}

export function handleSimpleRoleEdit(
  category: RoleCategory,
  p: Parsed,
  engine: Engine,
): string | null {
  if (category === "explore") {
    verifyFlags(
      p,
      ["task", "source", "req", "text", "old", "new", "session"],
      3,
    );
    const key = p.words[2]!;
    const taskId = resolveTaskForRole(
      engine,
      category,
      [p.words[0]!, p.words[1]!],
      p.flags,
    );
    const session = actorSession(p.flags);
    ensureRoleClaimed(engine, taskId, category, session);
    const source = p.flags.get("source");
    const reqKey = p.flags.get("req");
    const text = p.flags.get("text");
    const oldText = p.flags.get("old");
    const newText = p.flags.get("new");
    const r = engine.researchEdit({
      task: taskId,
      key,
      session,
      ...(source === undefined ? {} : { source }),
      ...(reqKey === undefined ? {} : { reqKey }),
      ...(text === undefined ? {} : { text }),
      ...(oldText === undefined ? {} : { oldText }),
      ...(newText === undefined ? {} : { newText }),
    });
    return withNotice(
      engine,
      category,
      `OK edited key=${key} draft=${r.id} version=${r.version}`,
      p.flags,
    );
  }

  if (category === "plan") {
    verifyFlags(
      p,
      ["task", "title", "reqs", "text", "old", "new", "session"],
      3,
    );
    const key = p.words[2]!;
    const taskId = resolveTaskForRole(
      engine,
      category,
      [p.words[0]!, p.words[1]!],
      p.flags,
    );
    const session = actorSession(p.flags);
    ensureRoleClaimed(engine, taskId, category, session);
    const title = p.flags.get("title");
    const text = p.flags.get("text");
    const oldText = p.flags.get("old");
    const newText = p.flags.get("new");
    const reqKeys = p.flags.has("reqs")
      ? getFlag(p.flags, "reqs")
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean)
      : undefined;
    const r = engine.planStepEdit({
      task: taskId,
      key,
      session,
      ...(title === undefined ? {} : { title }),
      ...(reqKeys === undefined ? {} : { reqKeys }),
      ...(text === undefined ? {} : { text }),
      ...(oldText === undefined ? {} : { oldText }),
      ...(newText === undefined ? {} : { newText }),
    });
    return withNotice(
      engine,
      category,
      `OK edited key=${key} draft=${r.id} version=${r.version}`,
      p.flags,
    );
  }

  if (category === "review") {
    verifyFlags(p, ["severity", "req", "text", "old", "new", "session"], 3);
    const findingId = p.words[2]!;
    const session = callerSession(p.flags);
    const severity = p.flags.get("severity");
    const reqKey = p.flags.get("req");
    const text = p.flags.get("text");
    const oldText = p.flags.get("old");
    const newText = p.flags.get("new");
    const r = engine.reviewFindingEdit({
      findingId,
      session,
      ...(severity === undefined ? {} : { severity }),
      ...(reqKey === undefined ? {} : { reqKey }),
      ...(text === undefined ? {} : { text }),
      ...(oldText === undefined ? {} : { oldText }),
      ...(newText === undefined ? {} : { newText }),
    });
    return withNotice(
      engine,
      category,
      `OK edited finding=${r.id} artifact=${r.artifact_id} severity=${r.severity}`,
      p.flags,
    );
  }

  return null;
}

export async function handleSimpleRoleCommand(
  category: RoleCategory,
  action: string,
  p: Parsed,
  engine: Engine,
): Promise<string | null> {
  if (action === "add") {
    return handleSimpleRoleAdd(category, p, engine);
  }
  if (action === "edit") {
    return handleSimpleRoleEdit(category, p, engine);
  }
  if (action !== "finish") return null;

  if (category === "explore" && action === "finish") {
    verifyFlags(
      p,
      [
        "task",
        "summary",
        "summary-file",
        "next-step",
        "next-step-file",
        "if-version",
        "session",
        "key",
      ],
      [2, 3],
    );
    const taskId = resolveTaskForRole(engine, category, p.words, p.flags);
    const session = actorSession(p.flags);
    ensureRoleClaimed(engine, taskId, category, session);
    const summary = resolveTextInput(
      p.flags.get("summary"),
      p.flags.get("summary-file"),
      "research summary",
      MAX_SUMMARY_LENGTH,
    );
    const nextStep =
      p.flags.has("next-step") || p.flags.has("next-step-file")
        ? resolveTextInput(
            p.flags.get("next-step"),
            p.flags.get("next-step-file"),
            "next-step",
            2000,
          )
        : undefined;
    const key = p.flags.get("key");
    const r = engine.researchSubmit({
      task: taskId,
      summary,
      expectedVersion: resolveTaskVersion(engine, taskId, p.flags),
      session,
      ...(key === undefined ? {} : { key }),
      ...(nextStep === undefined ? {} : { nextStep }),
    });
    return withNotice(engine, category, r.outputText, p.flags);
  }

  if (category === "plan" && action === "finish") {
    verifyFlags(
      p,
      [
        "task",
        "summary",
        "summary-file",
        "next-step",
        "next-step-file",
        "if-version",
        "session",
        "key",
      ],
      [2, 3],
    );
    const taskId = resolveTaskForRole(engine, category, p.words, p.flags);
    const session = actorSession(p.flags);
    ensureRoleClaimed(engine, taskId, category, session);
    const summary = resolveTextInput(
      p.flags.get("summary"),
      p.flags.get("summary-file"),
      "plan summary",
      MAX_SUMMARY_LENGTH,
    );
    const nextStep =
      p.flags.has("next-step") || p.flags.has("next-step-file")
        ? resolveTextInput(
            p.flags.get("next-step"),
            p.flags.get("next-step-file"),
            "next-step",
            2000,
          )
        : undefined;
    const key = p.flags.get("key");
    const r = engine.planSubmit({
      task: taskId,
      summary,
      expectedVersion: resolveTaskVersion(engine, taskId, p.flags),
      session,
      ...(key === undefined ? {} : { key }),
      ...(nextStep === undefined ? {} : { nextStep }),
    });
    return withNotice(engine, category, r.outputText, p.flags);
  }

  // --- BUILD ---
  if (category === "build" && action === "finish") {
    verifyFlags(
      p,
      [
        "task",
        "summary",
        "summary-file",
        "next-step",
        "next-step-file",
        "if-version",
        "worktree",
        "session",
        "key",
        "evidence",
        "in-repo",
        "detached",
      ],
      [2, 3],
    );
    const hasInRepo = p.bools.has("in-repo");
    const hasDetached = p.bools.has("detached");
    if (hasInRepo && hasDetached) {
      throw new BitDeskError(
        "USAGE",
        "Pass either --in-repo or --detached, not both",
        2,
      );
    }
    const taskId = resolveTaskForRole(engine, category, p.words, p.flags);
    const session = callerSession(p.flags);
    ensureRoleClaimed(engine, taskId, category, session);
    const summary = resolveTextInput(
      p.flags.get("summary"),
      p.flags.get("summary-file"),
      "work summary",
      MAX_SUMMARY_LENGTH,
    );
    const nextStep =
      p.flags.has("next-step") || p.flags.has("next-step-file")
        ? resolveTextInput(
            p.flags.get("next-step"),
            p.flags.get("next-step-file"),
            "next-step",
            2000,
          )
        : undefined;
    const worktree = p.flags.get("worktree");
    const key = p.flags.get("key");
    const evidencePaths = p.flags.has("evidence")
      ? getFlag(p.flags, "evidence")
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean)
      : undefined;
    const inRepoOpt = hasInRepo
      ? { inRepo: true }
      : hasDetached
        ? { inRepo: false }
        : {};
    const submitted = engine.workSubmit({
      task: taskId,
      summary,
      expectedVersion: resolveTaskVersion(engine, taskId, p.flags),
      session,
      ...(worktree === undefined ? {} : { worktree }),
      ...(key === undefined ? {} : { key }),
      ...(evidencePaths === undefined ? {} : { evidencePaths }),
      ...(nextStep === undefined ? {} : { nextStep }),
    });
    if (submitted.replayed && submitted.task.stage !== "verifying") {
      return withNotice(engine, category, submitted.outputText, p.flags);
    }
    const checked = await engine.checkRun({
      task: taskId,
      all: true,
      session,
      ...inRepoOpt,
    });
    if (checked.mode !== "all") {
      throw new BitDeskError("INTERNAL", "Unexpected check result", 9);
    }
    const line = `${submitted.outputText}\nOK checks=${checked.total} passed=${checked.passed} failed=${checked.failed} stage=${checked.task.stage}`;
    return withNotice(engine, category, line, p.flags);
  }

  if (category === "review" && action === "finish") {
    verifyFlags(
      p,
      ["task", "approve", "reject", "note", "if-version", "session", "key"],
      [2, 3],
    );
    const hasApprove = p.bools.has("approve");
    const hasReject = p.bools.has("reject");
    if (hasApprove === hasReject) {
      throw new BitDeskError("USAGE", "Pass either --approve or --reject", 2);
    }
    const session = callerSession(p.flags);
    const rawTarget = p.words[2];
    let artifactId: string;
    let taskId: string;
    if (
      rawTarget &&
      (rawTarget.startsWith("PL-") || rawTarget.startsWith("W-"))
    ) {
      artifactId = rawTarget;
      const row = engine.store.db
        .query<{ task_id: string }, [string]>(
          "SELECT task_id FROM artifacts WHERE id=?",
        )
        .get(artifactId);
      if (!row) {
        throw new BitDeskError(
          "NOT_FOUND",
          `Artifact ${artifactId} not found`,
          3,
        );
      }
      taskId = row.task_id;
      ensureRoleClaimed(engine, taskId, category, session);
    } else {
      taskId = resolveTaskForRole(engine, category, p.words, p.flags);
      ensureRoleClaimed(engine, taskId, category, session);
      artifactId = currentReviewArtifactId(engine, taskId);
    }
    const key = p.flags.get("key");
    const input = {
      artifactId,
      note: getFlag(p.flags, "note"),
      expectedVersion: resolveTaskVersion(engine, taskId, p.flags),
      session,
      ...(key === undefined ? {} : { key }),
    };
    const r = hasApprove
      ? engine.reviewApprove(input)
      : engine.reviewReject(input);
    return withNotice(engine, category, r.outputText, p.flags);
  }

  // --- LEAD ---
  if (category === "lead" && action === "finish") {
    verifyFlags(
      p,
      [
        "task",
        "kind",
        "ref",
        "note",
        "reason",
        "waive-review",
        "if-version",
        "if-draft-version",
        "session",
        "key",
      ],
      [2, 3],
    );
    const taskId = resolveTaskForRole(engine, category, p.words, p.flags);
    const task = engine.task(taskId);
    const session = actorSession(p.flags);
    const waiveReview = p.bools.has("waive-review");
    if (waiveReview) {
      const reason = getFlag(p.flags, "reason");
      const verified = engine.waiveReview({
        task: taskId,
        reason,
        expectedVersion: resolveTaskVersion(engine, taskId, p.flags),
        session,
      });
      const key = p.flags.get("key");
      const delivered = engine.deliverTask({
        task: taskId,
        kind: p.flags.get("kind") ?? "handoff",
        ref: p.flags.get("ref") ?? "HEAD",
        note: p.flags.get("note") ?? `Review waived: ${reason}`,
        expectedVersion: verified.version,
        session,
        ...(key === undefined ? {} : { key }),
      });
      return withNotice(
        engine,
        category,
        `OK waived=${taskId} reason="${preview(reason, 80)}"\n${delivered.outputText}`,
        p.flags,
      );
    }
    const summary = engine.contractSummary(taskId);
    if (task.stage === "draft" || summary.mode === "draft") {
      ensureOrchestratorClaimed(engine, taskId, session);
      const r = engine.sealContract({
        task: taskId,
        session,
        expectedDraftVersion: resolveContractDraftVersion(
          engine,
          taskId,
          p.flags,
        ),
        expectedVersion: resolveTaskVersion(engine, taskId, p.flags),
      });
      return withNotice(
        engine,
        category,
        `OK contract=${r.contract.id} rev=${r.contract.revision} stage=${r.task.stage} version=${r.task.version}`,
        p.flags,
      );
    }
    if (task.stage === "verified" || task.stage === "delivered") {
      const key = p.flags.get("key");
      const r = engine.deliverTask({
        task: taskId,
        kind: p.flags.get("kind") ?? "handoff",
        ref: p.flags.get("ref") ?? "HEAD",
        note: p.flags.get("note") ?? "Delivered via bk lead finish",
        expectedVersion: resolveTaskVersion(engine, taskId, p.flags),
        session,
        ...(key === undefined ? {} : { key }),
      });
      return withNotice(engine, category, r.outputText, p.flags);
    }
    throw new BitDeskError(
      "WRONG_STAGE",
      `Cannot finish lead step in stage ${task.stage} (expected draft or verified)`,
      4,
    );
  }

  return null;
}
