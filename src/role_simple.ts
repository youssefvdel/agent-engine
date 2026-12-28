import { readFileSync } from "node:fs";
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
import type { Engine } from "./engine.ts";
import { BitDeskError } from "./errors.ts";
import {
  roleCategoryToInternal,
  roleInboxNotice,
  roleQueue,
  type RoleCategory,
} from "./role_queues.ts";
import { resolveTextInput } from "./validation.ts";

export type ParsedBlock = {
  headers: Map<string, string>;
  body: string;
};

/**
 * Parses 1 or more plain-text blocks separated by a line containing only `---`.
 * Optional leading `key: value` lines become headers; remaining lines form body.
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
      if (!m) break;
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
 * Automatically claims the role if it is currently offered to `sessionId`.
 * Never overrides another active session's lock.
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
  const caller = flags.get("session") ?? process.env.BITDESK_SESSION;
  if (caller) {
    const active = engine.activeAssignmentsForSession(caller);
    if (active.length === 1) return active[0]!.task_id;
    const offered = engine.store.db
      .query<{ task_id: string }, [string, string]>(
        `SELECT a.task_id FROM assignments a
         JOIN tasks t ON t.id = a.task_id
         WHERE a.session_id=? AND a.role=? AND a.status='offered'
           AND t.stage NOT IN ('canceled','delivered')
         ORDER BY a.updated_at DESC`,
      )
      .all(caller, roleCategoryToInternal(category));
    if (offered.length === 1) return offered[0]!.task_id;
  }
  const queue = roleQueue(engine.store, category).filter(
    (item) => item.paused === 0 && item.unmetCount === 0,
  );
  if (queue.length === 1) return queue[0]!.taskId;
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
      [
        "task",
        "key",
        "source",
        "req",
        "text",
        "text-file",
        "file",
        "session",
        "if-draft-version",
      ],
      [2, 3],
    );
    const taskId = resolveTaskForRole(engine, category, p.words, p.flags);
    const session = actorSession(p.flags);
    ensureRoleClaimed(engine, taskId, category, session);
    const keys = existingResearchKeys(engine, taskId);
    const expectedDraftVersion = p.flags.has("if-draft-version")
      ? Number(getFlag(p.flags, "if-draft-version"))
      : undefined;

    if (p.flags.has("file")) {
      const blocks = parseAddBlocks(
        readFileSync(getFlag(p.flags, "file"), "utf8"),
      );
      let lastDraftId = "";
      let lastVersion = 0;
      for (const b of blocks) {
        const key = b.headers.get("key") ?? nextSeqKey(keys, "R");
        const source = b.headers.get("source") ?? p.flags.get("source") ?? "-";
        const reqKey = b.headers.get("req") ?? p.flags.get("req");
        const r = engine.researchAdd({
          task: taskId,
          key,
          source,
          text: b.body,
          ...(reqKey === undefined ? {} : { reqKey }),
          session,
        });
        lastDraftId = r.id;
        lastVersion = r.version;
      }
      return withNotice(
        engine,
        category,
        `OK added=${blocks.length} draft=${lastDraftId} version=${lastVersion}`,
        p.flags,
      );
    }

    const text = resolveTextInput(
      p.flags.get("text"),
      p.flags.get("text-file"),
      "research note",
      4000,
    );
    const key = p.flags.get("key") ?? nextSeqKey(keys, "R");
    const source = p.flags.get("source") ?? "-";
    const reqKey = p.flags.get("req");
    const r = engine.researchAdd({
      task: taskId,
      key,
      source,
      text,
      ...(reqKey === undefined ? {} : { reqKey }),
      ...(expectedDraftVersion === undefined ? {} : { expectedDraftVersion }),
      session,
    });
    return withNotice(
      engine,
      category,
      `OK draft=${r.id} version=${r.version}`,
      p.flags,
    );
  }

  // --- PLAN ---
  if (category === "plan") {
    verifyFlags(
      p,
      ["task", "key", "title", "reqs", "text", "text-file", "file", "session"],
      [2, 3],
    );
    const taskId = resolveTaskForRole(engine, category, p.words, p.flags);
    const session = actorSession(p.flags);
    ensureRoleClaimed(engine, taskId, category, session);
    const keys = existingPlanKeys(engine, taskId);

    if (p.flags.has("file")) {
      const blocks = parseAddBlocks(
        readFileSync(getFlag(p.flags, "file"), "utf8"),
      );
      let lastDraftId = "";
      let lastVersion = 0;
      for (const b of blocks) {
        const key = b.headers.get("key") ?? nextSeqKey(keys, "S");
        const title =
          b.headers.get("title") ?? b.body.split("\n")[0]!.slice(0, 80);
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
        lastDraftId = r.id;
        lastVersion = r.version;
      }
      return withNotice(
        engine,
        category,
        `OK added=${blocks.length} draft=${lastDraftId} version=${lastVersion}`,
        p.flags,
      );
    }

    const detail = resolveTextInput(
      p.flags.get("text"),
      p.flags.get("text-file"),
      "plan step detail",
      4000,
    );
    const key = p.flags.get("key") ?? nextSeqKey(keys, "S");
    const title = p.flags.get("title") ?? detail.split("\n")[0]!.slice(0, 80);
    const reqKeys = (p.flags.get("reqs") ?? "")
      .split(",")
      .map((s) => s.trim())
      .filter(Boolean);
    const r = engine.planStepAdd({
      task: taskId,
      key,
      title,
      text: detail,
      reqKeys,
      session,
    });
    return withNotice(
      engine,
      category,
      `OK added=1 key=${key} draft=${r.id} version=${r.version}`,
      p.flags,
    );
  }

  // --- REVIEW ---
  if (category === "review") {
    verifyFlags(
      p,
      ["task", "severity", "req", "text", "text-file", "file", "session"],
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
    } else {
      const taskId = resolveTaskForRole(engine, category, p.words, p.flags);
      ensureRoleClaimed(engine, taskId, category, session);
      artifactId = currentReviewArtifactId(engine, taskId);
    }

    if (p.flags.has("file")) {
      const blocks = parseAddBlocks(
        readFileSync(getFlag(p.flags, "file"), "utf8"),
      );
      for (const b of blocks) {
        const severity =
          b.headers.get("severity") ?? p.flags.get("severity") ?? "major";
        const reqKey = b.headers.get("req") ?? p.flags.get("req");
        engine.reviewFindingAdd({
          artifactId,
          severity,
          text: b.body,
          ...(reqKey === undefined ? {} : { reqKey }),
          session,
        });
      }
      return withNotice(
        engine,
        category,
        `OK findings=${blocks.length} artifact=${artifactId}`,
        p.flags,
      );
    }

    const text = resolveTextInput(
      p.flags.get("text"),
      p.flags.get("text-file"),
      "finding description",
      4000,
    );
    const reqKey = p.flags.get("req");
    const r = engine.reviewFindingAdd({
      artifactId,
      severity: p.flags.get("severity") ?? "major",
      text,
      ...(reqKey === undefined ? {} : { reqKey }),
      session,
    });
    return withNotice(
      engine,
      category,
      `OK finding=${r.id} artifact=${r.artifact_id} severity=${r.severity}`,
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
  if (action !== "finish") return null;

  if (category === "explore" && action === "finish") {
    verifyFlags(p, ["task", "summary", "if-version", "session", "key"], [2, 3]);
    const taskId = resolveTaskForRole(engine, category, p.words, p.flags);
    const session = actorSession(p.flags);
    ensureRoleClaimed(engine, taskId, category, session);
    const key = p.flags.get("key");
    const r = engine.researchSubmit({
      task: taskId,
      summary: getFlag(p.flags, "summary"),
      expectedVersion: resolveTaskVersion(engine, taskId, p.flags),
      session,
      ...(key === undefined ? {} : { key }),
    });
    return withNotice(engine, category, r.outputText, p.flags);
  }

  if (category === "plan" && action === "finish") {
    verifyFlags(p, ["task", "summary", "if-version", "session", "key"], [2, 3]);
    const taskId = resolveTaskForRole(engine, category, p.words, p.flags);
    const session = actorSession(p.flags);
    ensureRoleClaimed(engine, taskId, category, session);
    const key = p.flags.get("key");
    const r = engine.planSubmit({
      task: taskId,
      summary: getFlag(p.flags, "summary"),
      expectedVersion: resolveTaskVersion(engine, taskId, p.flags),
      session,
      ...(key === undefined ? {} : { key }),
    });
    return withNotice(engine, category, r.outputText, p.flags);
  }

  // --- BUILD ---
  if (category === "build" && action === "finish") {
    verifyFlags(
      p,
      ["task", "summary", "if-version", "worktree", "session", "key"],
      [2, 3],
    );
    const taskId = resolveTaskForRole(engine, category, p.words, p.flags);
    const session = callerSession(p.flags);
    ensureRoleClaimed(engine, taskId, category, session);
    const worktree = p.flags.get("worktree");
    const key = p.flags.get("key");
    const submitted = engine.workSubmit({
      task: taskId,
      summary: getFlag(p.flags, "summary"),
      expectedVersion: resolveTaskVersion(engine, taskId, p.flags),
      session,
      ...(worktree === undefined ? {} : { worktree }),
      ...(key === undefined ? {} : { key }),
    });
    const checked = await engine.checkRun({
      task: taskId,
      all: true,
      session,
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
    if (task.stage === "draft") {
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
    if (task.stage === "verified") {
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
