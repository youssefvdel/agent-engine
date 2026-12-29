import { OPERATOR_SESSION, utc, type Store } from "./db.ts";
import { unmetDependencies } from "./dependencies.ts";
import { checkedRepository, git, readProjectMarker } from "./git.ts";
import type { TaskRow } from "./model.ts";
import type { Role } from "./validation.ts";

/**
 * If `repo` carries a local `.git/config` marker (`bitdesk.project`) matching
 * this machine, atomically rebinds the stored path/git_dir after a folder move
 * or rename. Returns the rebound project ID, or null if no match.
 */
export function autoRebindProjectFromMarker(
  store: Store,
  repo: { path: string; gitDir: string; format: "sha1" | "sha256" },
): string | null {
  const marker = readProjectMarker(repo.path);
  if (!marker) return null;
  const machine = store.machineId();
  if (marker.machineId !== null && marker.machineId !== machine) return null;
  const existing = store.db
    .query<{ id: string; project_id: string }, [string, string]>(
      "SELECT id, project_id FROM repository_bindings WHERE machine_id=? AND project_id=?",
    )
    .get(machine, marker.projectId);
  if (!existing) return null;
  return store.write(() => {
    const stamp = utc();
    store.db
      .query(
        "UPDATE repository_bindings SET absolute_path=?, git_dir=?, object_format=?, verified_at=? WHERE id=?",
      )
      .run(repo.path, repo.gitDir, repo.format, stamp, existing.id);
    store.db
      .query(
        "INSERT INTO events(task_id,actor_session_id,type,payload_json,created_at) VALUES (NULL,?,'project.rebound',?,?)",
      )
      .run(
        OPERATOR_SESSION,
        JSON.stringify({
          projectId: existing.project_id,
          bindingId: existing.id,
          path: repo.path,
        }),
        stamp,
      );
    return existing.project_id;
  });
}

/**
 * Resolves the registered project ID matching `cwd` (works from any subdir,
 * linked Git worktree, or moved/renamed repo folder).
 */
export function projectIdForCwd(
  store: Store,
  cwd = process.cwd(),
): string | null {
  try {
    const toplevel = git(cwd, "rev-parse", "--show-toplevel");
    const repo = checkedRepository(toplevel);
    const row = store.db
      .query<{ project_id: string }, [string, string]>(
        "SELECT project_id FROM repository_bindings WHERE machine_id=? AND git_dir=?",
      )
      .get(store.machineId(), repo.gitDir);
    if (row) return row.project_id;
    return autoRebindProjectFromMarker(store, repo);
  } catch {
    return null;
  }
}

export type TaskStage = TaskRow["stage"];

export const ROLE_CATEGORIES = [
  "lead",
  "explore",
  "plan",
  "build",
  "review",
] as const;

export type RoleCategory = (typeof ROLE_CATEGORIES)[number];

export function isRoleCategory(value: string): value is RoleCategory {
  return (ROLE_CATEGORIES as readonly string[]).includes(value);
}

export function roleCategoryToInternal(category: RoleCategory): Role {
  switch (category) {
    case "lead":
      return "orchestrator";
    case "explore":
      return "explorer";
    case "plan":
      return "planner";
    case "build":
      return "builder";
    case "review":
      return "judge";
  }
}

export function stagesForCategory(
  category: RoleCategory,
): readonly TaskStage[] {
  switch (category) {
    case "lead":
      return ["draft", "verified"];
    case "explore":
      return ["researching"];
    case "plan":
      return ["planning"];
    case "build":
      return ["building", "verifying"];
    case "review":
      return ["plan_review", "work_review"];
  }
}

export function categoryForStage(stage: TaskStage): RoleCategory | null {
  switch (stage) {
    case "draft":
    case "verified":
      return "lead";
    case "researching":
      return "explore";
    case "planning":
      return "plan";
    case "building":
    case "verifying":
      return "build";
    case "plan_review":
    case "work_review":
      return "review";
    case "delivered":
    case "canceled":
      return null;
  }
  return null;
}

export type RoleQueueItem = {
  taskId: string;
  projectId: string;
  title: string;
  stage: TaskStage;
  lane: string;
  paused: number;
  version: number;
  updatedAt: string;
  unmetCount: number;
  assignedSessionId: string | null;
  assignmentStatus: string | null;
};

export function roleQueue(
  store: Store,
  category: RoleCategory,
  projectId?: string,
): RoleQueueItem[] {
  const stages = stagesForCategory(category);
  const internalRole = roleCategoryToInternal(category);
  const placeholders = stages.map(() => "?").join(",");
  const rows =
    projectId === undefined
      ? store.db
          .query<TaskRow, string[]>(
            `SELECT * FROM tasks WHERE stage IN (${placeholders}) ORDER BY updated_at ASC, created_at ASC`,
          )
          .all(...stages)
      : store.db
          .query<TaskRow, string[]>(
            `SELECT * FROM tasks WHERE project_id=? AND stage IN (${placeholders}) ORDER BY updated_at ASC, created_at ASC`,
          )
          .all(projectId, ...stages);

  const assignmentStmt = store.db.query<
    { session_id: string; status: string },
    [string, string]
  >(
    `SELECT session_id, status FROM assignments
     WHERE task_id=? AND role=? AND status IN ('active','offered')
     ORDER BY CASE status WHEN 'active' THEN 0 ELSE 1 END, updated_at DESC
     LIMIT 1`,
  );

  return rows.map((t) => {
    const a = assignmentStmt.get(t.id, internalRole);
    const unmet = unmetDependencies(store, t.id);
    return {
      taskId: t.id,
      projectId: t.project_id,
      title: t.title,
      stage: t.stage,
      lane: t.lane,
      paused: t.paused,
      version: t.version,
      updatedAt: t.updated_at,
      unmetCount: unmet.length,
      assignedSessionId: a?.session_id ?? null,
      assignmentStatus: a?.status ?? null,
    };
  });
}

export function allRoleQueues(
  store: Store,
  projectId?: string,
): Record<RoleCategory, RoleQueueItem[]> {
  return {
    lead: roleQueue(store, "lead", projectId),
    explore: roleQueue(store, "explore", projectId),
    plan: roleQueue(store, "plan", projectId),
    build: roleQueue(store, "build", projectId),
    review: roleQueue(store, "review", projectId),
  };
}

export function unreadCountForSession(store: Store, sessionId: string): number {
  const row = store.db
    .query<{ cnt: number }, [string]>(
      "SELECT COUNT(*) AS cnt FROM message_deliveries WHERE target_session_id=? AND status='pending'",
    )
    .get(sessionId);
  return row?.cnt ?? 0;
}

export function roleInboxNotice(
  store: Store,
  category: RoleCategory,
  sessionId?: string,
): { waiting: number; unread: number; text: string | null } {
  const waiting = roleQueue(store, category).filter(
    (item) => item.paused === 0 && item.unmetCount === 0,
  ).length;
  const unread =
    sessionId === undefined ? 0 : unreadCountForSession(store, sessionId);
  if (waiting === 0 && unread === 0) {
    return { waiting: 0, unread: 0, text: null };
  }
  const parts = [`role=${category}`];
  if (waiting > 0) parts.push(`waiting=${waiting}`);
  if (unread > 0) parts.push(`unread=${unread}`);
  return {
    waiting,
    unread,
    text: `INBOX ${parts.join(" ")} -> bk ${category} inbox`,
  };
}

export function formatRoleQueue(
  category: RoleCategory,
  items: RoleQueueItem[],
): string {
  if (items.length === 0) return `EMPTY ${category} inbox`;
  return items
    .map((item) => {
      const blocked = item.unmetCount > 0 ? ` blocked=${item.unmetCount}` : "";
      const holder =
        item.assignedSessionId !== null
          ? ` assigned=${item.assignedSessionId}(${item.assignmentStatus})`
          : " unassigned";
      const paused = item.paused === 1 ? " paused" : "";
      return `QUEUE ${item.taskId} stage=${item.stage} lane=${item.lane}${paused}${blocked}${holder} "${item.title}"`;
    })
    .join("\n");
}

/**
 * Drops a compact durable `task_notice` into the next role holder's inbox
 * inside the caller's active SQLite transaction. Safe no-op if the next role
 * is unassigned or is the same session that triggered the transition.
 */
export function queueRoleHandoffNotice(
  store: Store,
  input: {
    taskId: string;
    fromSessionId: string;
    nextStage: TaskStage;
    body: string;
    now?: string;
  },
): void {
  const category = categoryForStage(input.nextStage);
  if (category === null) return;
  const targetRole = roleCategoryToInternal(category);
  const holder = store.db
    .query<{ session_id: string }, [string, string]>(
      `SELECT session_id FROM assignments
       WHERE task_id=? AND role=? AND status IN ('active','offered')
       ORDER BY CASE status WHEN 'active' THEN 0 ELSE 1 END, updated_at DESC
       LIMIT 1`,
    )
    .get(input.taskId, targetRole);
  if (!holder || holder.session_id === input.fromSessionId) return;
  const ts = input.now ?? utc();
  const inserted = store.db
    .query<{ id: number }, [string, string, string, string]>(
      `INSERT INTO messages(sender_session_id,task_id,body,kind,idempotency_key,created_at)
       VALUES (?,?,?,'task_notice',NULL,?) RETURNING id`,
    )
    .get(input.fromSessionId, input.taskId, input.body, ts);
  if (!inserted) return;
  store.db
    .query(
      "INSERT INTO message_deliveries(message_id,target_session_id,status) VALUES (?,?,'pending')",
    )
    .run(inserted.id, holder.session_id);
}

/**
 * Resolves the natural recipient session for a task-linked message when `--to`
 * is omitted. Returns null if no unambiguous other role holder exists.
 */
export function resolveAutoRecipient(
  store: Store,
  input: { taskId: string; senderSessionId: string },
): string | null {
  const task = store.db
    .query<{ stage: TaskStage }, [string]>("SELECT stage FROM tasks WHERE id=?")
    .get(input.taskId);
  if (!task) return null;

  const callerAssignment = store.db
    .query<{ role: Role }, [string, string]>(
      `SELECT role FROM assignments
       WHERE task_id=? AND session_id=? AND status='active'
       ORDER BY updated_at DESC LIMIT 1`,
    )
    .get(input.taskId, input.senderSessionId);

  let preferredRoles: Role[];
  switch (callerAssignment?.role) {
    case "explorer":
      preferredRoles = ["planner", "orchestrator"];
      break;
    case "planner":
      preferredRoles = ["judge", "orchestrator"];
      break;
    case "builder":
      preferredRoles = ["judge", "orchestrator"];
      break;
    case "judge":
      preferredRoles =
        task.stage === "planning" || task.stage === "plan_review"
          ? ["planner", "orchestrator"]
          : ["builder", "orchestrator"];
      break;
    case "orchestrator": {
      const cat = categoryForStage(task.stage);
      preferredRoles = cat
        ? [
            roleCategoryToInternal(cat),
            "builder",
            "judge",
            "planner",
            "explorer",
          ]
        : ["builder", "judge", "planner", "explorer"];
      break;
    }
    default:
      return null;
  }

  const findHolder = store.db.query<{ session_id: string }, [string, string]>(
    `SELECT session_id FROM assignments
     WHERE task_id=? AND role=? AND status IN ('active','offered')
     ORDER BY CASE status WHEN 'active' THEN 0 ELSE 1 END, updated_at DESC
     LIMIT 1`,
  );
  for (const r of preferredRoles) {
    const hit = findHolder.get(input.taskId, r);
    if (hit && hit.session_id !== input.senderSessionId) {
      return hit.session_id;
    }
  }
  return null;
}
