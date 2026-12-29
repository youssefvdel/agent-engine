import { existsSync, realpathSync, statSync } from "node:fs";
import { dirname, extname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { contractSummary } from "./contracts.ts";
import { Store } from "./db.ts";
import { computeProjectSchedule, unmetDependencies } from "./dependencies.ts";
import { BitDeskError } from "./errors.ts";
import type {
  AgentRow,
  ArtifactRow,
  AssignmentRow,
  CheckRunRow,
  EventRow,
  FindingRow,
  ProjectRow,
  RepositoryBindingRow,
  ReviewRow,
  SessionRow,
  TaskRow,
} from "./model.ts";
import { readObjectExcerpt } from "./objects.ts";
import { findActiveFileConflicts } from "./patch_workflow.ts";
import { allRoleQueues } from "./role_queues.ts";
import { identifier, nonnegativeInteger } from "./validation.ts";

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".svg": "image/svg+xml",
  ".json": "application/json; charset=utf-8",
  ".png": "image/png",
  ".ico": "image/x-icon",
};

function jsonResponse(data: unknown, status = 200): Response {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      "Cache-Control": "no-store",
    },
  });
}

function errorJson(error: unknown): Response {
  if (error instanceof BitDeskError) {
    const status =
      error.code === "NOT_FOUND"
        ? 404
        : error.code === "INVALID_INPUT" || error.code === "USAGE"
          ? 400
          : 500;
    return jsonResponse({ error: error.code, message: error.message }, status);
  }
  return jsonResponse({ error: "INTERNAL", message: "Unexpected error" }, 500);
}

export function defaultWebDir(): string {
  const candidates: string[] = [];
  const dir = dirname(fileURLToPath(import.meta.url));
  candidates.push(resolve(dir, "../dist/web"));
  try {
    const execDir = dirname(realpathSync(process.execPath));
    candidates.push(join(execDir, "web"));
    candidates.push(resolve(execDir, "../dist/web"));
  } catch {
    // ignore execPath resolution fallback
  }
  candidates.push(resolve(process.cwd(), "dist/web"));
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return candidates[0]!;
}

function slugifyProject(name: string): string {
  return (
    name
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "") || "repo"
  );
}

function buildTaskNumberMap(
  store: Store,
  projectId?: string,
): Map<string, number> {
  const rows =
    projectId === undefined
      ? store.db
          .query<{ id: string; project_id: string }, []>(
            "SELECT id, project_id FROM tasks ORDER BY project_id ASC, created_at ASC, id ASC",
          )
          .all()
      : store.db
          .query<{ id: string; project_id: string }, [string]>(
            "SELECT id, project_id FROM tasks WHERE project_id=? ORDER BY created_at ASC, id ASC",
          )
          .all(projectId);
  const counters = new Map<string, number>();
  const map = new Map<string, number>();
  for (const r of rows) {
    const next = (counters.get(r.project_id) ?? 0) + 1;
    counters.set(r.project_id, next);
    map.set(r.id, next);
  }
  return map;
}

function resolveProject(store: Store, ref: string): ProjectRow {
  const raw = ref.trim();
  if (!raw) {
    throw new BitDeskError("INVALID_INPUT", "Invalid project reference", 2);
  }
  const byId = store.db
    .query<ProjectRow, [string]>("SELECT * FROM projects WHERE id=?")
    .get(raw);
  if (byId) return byId;
  const targetSlug = slugifyProject(raw);
  const all = store.db.query<ProjectRow, []>("SELECT * FROM projects").all();
  const byName = all.find(
    (p) =>
      p.name.toLowerCase() === raw.toLowerCase() ||
      slugifyProject(p.name) === targetSlug,
  );
  if (byName) return byName;
  throw new BitDeskError("NOT_FOUND", `Project ${raw} not found`, 3);
}

type MessageDeliveryView = {
  target_session_id: string;
  status: string;
  acknowledged_at: string | null;
};

type MessageView = {
  id: number;
  sender_session_id: string;
  task_id: string | null;
  body: string;
  kind: string;
  created_at: string;
  deliveries: MessageDeliveryView[];
};

function loadMessages(
  store: Store,
  rows: Array<{
    id: number;
    sender_session_id: string;
    task_id: string | null;
    body: string;
    kind: string;
    created_at: string;
  }>,
): MessageView[] {
  if (rows.length === 0) return [];
  const stmt = store.db.query<MessageDeliveryView, [number]>(
    "SELECT target_session_id, status, acknowledged_at FROM message_deliveries WHERE message_id=? ORDER BY id ASC",
  );
  return rows.map((m) => ({
    ...m,
    deliveries: stmt.all(m.id),
  }));
}

function getOverview(store: Store) {
  const projects = store.db
    .query<ProjectRow, []>(
      "SELECT * FROM projects ORDER BY updated_at DESC, id DESC",
    )
    .all();
  const bindings = store.db
    .query<RepositoryBindingRow, []>("SELECT * FROM repository_bindings")
    .all();
  const bindingByProject = new Map(bindings.map((b) => [b.project_id, b]));
  const tasks = store.db
    .query<TaskRow, []>("SELECT * FROM tasks ORDER BY updated_at DESC")
    .all();

  const countsByProject = new Map<
    string,
    { total: number; active: number; verified: number; delivered: number }
  >();
  for (const t of tasks) {
    const c = countsByProject.get(t.project_id) ?? {
      total: 0,
      active: 0,
      verified: 0,
      delivered: 0,
    };
    c.total++;
    if (t.stage === "verified") c.verified++;
    else if (t.stage === "delivered") c.delivered++;
    else if (t.stage !== "canceled") c.active++;
    countsByProject.set(t.project_id, c);
  }

  const unreadByProjectRows = store.db
    .query<{ project_id: string; cnt: number }, []>(
      `SELECT t.project_id AS project_id, COUNT(*) AS cnt
       FROM message_deliveries d
       JOIN messages m ON m.id = d.message_id
       JOIN tasks t ON t.id = m.task_id
       WHERE d.status='pending'
       GROUP BY t.project_id`,
    )
    .all();
  const unreadByProject = new Map(
    unreadByProjectRows.map((r) => [r.project_id, r.cnt]),
  );

  const liveByProjectRows = store.db
    .query<{ project_id: string; cnt: number }, []>(
      `SELECT t.project_id AS project_id, COUNT(DISTINCT a.session_id) AS cnt
       FROM assignments a
       JOIN tasks t ON t.id = a.task_id
       WHERE a.status IN ('offered','active')
       GROUP BY t.project_id`,
    )
    .all();
  const liveByProject = new Map(
    liveByProjectRows.map((r) => [r.project_id, r.cnt]),
  );

  const unreadTotalRow = store.db
    .query<{ cnt: number }, []>(
      "SELECT COUNT(*) AS cnt FROM message_deliveries WHERE status='pending'",
    )
    .get();

  const agents = store.db
    .query<AgentRow, []>("SELECT * FROM agents ORDER BY created_at DESC")
    .all();
  const sessions = store.db
    .query<SessionRow, []>(
      "SELECT * FROM sessions ORDER BY last_seen_at DESC LIMIT 50",
    )
    .all();
  const recentEvents = store.db
    .query<EventRow, []>("SELECT * FROM events ORDER BY seq DESC LIMIT 30")
    .all();

  const taskNumbers = buildTaskNumberMap(store);
  const projectSlugByTask = new Map<string, string>();
  const slugByProject = new Map<string, string>();
  for (const p of projects) slugByProject.set(p.id, slugifyProject(p.name));
  for (const t of tasks) {
    const s = slugByProject.get(t.project_id);
    if (s) projectSlugByTask.set(t.id, s);
  }

  return {
    projects: projects.map((p) => ({
      ...p,
      slug: slugByProject.get(p.id) ?? slugifyProject(p.name),
      repoPath: bindingByProject.get(p.id)?.absolute_path ?? null,
      counts: countsByProject.get(p.id) ?? {
        total: 0,
        active: 0,
        verified: 0,
        delivered: 0,
      },
      unreadCount: unreadByProject.get(p.id) ?? 0,
      assignedSessions: liveByProject.get(p.id) ?? 0,
    })),
    unreadTotal: unreadTotalRow?.cnt ?? 0,
    agents,
    sessions,
    recentEvents: recentEvents.map((ev) => ({
      ...ev,
      task_number: ev.task_id ? (taskNumbers.get(ev.task_id) ?? null) : null,
      project_slug: ev.task_id
        ? (projectSlugByTask.get(ev.task_id) ?? null)
        : null,
    })),
  };
}

function getProjectDetail(store: Store, projectRef: string) {
  const project = resolveProject(store, projectRef);
  const id = project.id;
  const slug = slugifyProject(project.name);
  const binding = store.db
    .query<RepositoryBindingRow, [string]>(
      "SELECT * FROM repository_bindings WHERE project_id=? LIMIT 1",
    )
    .get(id);
  const tasks = store.db
    .query<TaskRow, [string]>(
      "SELECT * FROM tasks WHERE project_id=? ORDER BY created_at DESC, id DESC",
    )
    .all(id);
  const taskNumbers = buildTaskNumberMap(store, id);
  const rawWaves = computeProjectSchedule(store, id);
  const waves = rawWaves.map((w) => ({
    wave: w.wave,
    tasks: w.tasks.map((item) => ({
      ...item,
      task: {
        ...item.task,
        number: taskNumbers.get(item.task.id) ?? 0,
      },
      dependsOnNumbers: item.dependsOn.map((tid) => taskNumbers.get(tid) ?? 0),
      unmetNumbers: item.unmet.map((tid) => taskNumbers.get(tid) ?? 0),
    })),
  }));
  const liveAssignments = store.db
    .query<AssignmentRow, [string]>(
      `SELECT a.* FROM assignments a
       JOIN tasks t ON t.id = a.task_id
       WHERE t.project_id=? AND a.status IN ('offered','active')`,
    )
    .all(id);
  const messageRows = store.db
    .query<
      {
        id: number;
        sender_session_id: string;
        task_id: string | null;
        body: string;
        kind: string;
        created_at: string;
      },
      [string]
    >(
      `SELECT m.id, m.sender_session_id, m.task_id, m.body, m.kind, m.created_at
       FROM messages m
       JOIN tasks t ON t.id = m.task_id
       WHERE t.project_id=?
       ORDER BY m.id DESC LIMIT 100`,
    )
    .all(id);
  const messages = loadMessages(store, messageRows).map((m) => ({
    ...m,
    task_number: m.task_id ? (taskNumbers.get(m.task_id) ?? null) : null,
  }));
  const events = store.db
    .query<EventRow, [string]>(
      `SELECT e.* FROM events e
       JOIN tasks t ON t.id = e.task_id
       WHERE t.project_id=?
       ORDER BY e.seq DESC LIMIT 60`,
    )
    .all(id)
    .map((ev) => ({
      ...ev,
      task_number: ev.task_id ? (taskNumbers.get(ev.task_id) ?? null) : null,
      project_slug: slug,
    }));

  let unreadCount = 0;
  for (const m of messages) {
    for (const d of m.deliveries) {
      if (d.status === "pending") unreadCount++;
    }
  }

  const rawQueues = allRoleQueues(store, id);
  const enrichQueue = (items: typeof rawQueues.lead) =>
    items.map((item) => ({
      ...item,
      taskNumber: taskNumbers.get(item.taskId) ?? 0,
    }));

  const conflictsByTask: Record<
    string,
    Array<{ otherTaskId: string; otherNumber: number; files: string[] }>
  > = {};
  for (const t of tasks) {
    if (
      !t.current_work_id ||
      !["building", "verifying", "work_review", "verified"].includes(t.stage)
    ) {
      continue;
    }
    const art = store.db
      .query<{ body_json: string }, [string]>(
        "SELECT body_json FROM artifacts WHERE id=?",
      )
      .get(t.current_work_id);
    if (!art) continue;
    let changedFiles: string[] = [];
    try {
      const parsed = JSON.parse(art.body_json) as { changedFiles?: unknown };
      if (Array.isArray(parsed.changedFiles)) {
        changedFiles = parsed.changedFiles.filter(
          (f): f is string => typeof f === "string",
        );
      }
    } catch {
      changedFiles = [];
    }
    const found = findActiveFileConflicts(store, {
      projectId: id,
      taskId: t.id,
      changedFiles,
    });
    if (found.length > 0) {
      conflictsByTask[t.id] = found.map((c) => ({
        otherTaskId: c.otherTaskId,
        otherNumber: taskNumbers.get(c.otherTaskId) ?? 0,
        files: c.files,
      }));
    }
  }

  return {
    project: {
      ...project,
      slug,
    },
    binding: binding ?? null,
    tasks: tasks.map((t) => ({
      ...t,
      number: taskNumbers.get(t.id) ?? 0,
    })),
    waves,
    conflictsByTask,
    liveAssignments,
    roleQueues: {
      lead: enrichQueue(rawQueues.lead),
      explore: enrichQueue(rawQueues.explore),
      plan: enrichQueue(rawQueues.plan),
      build: enrichQueue(rawQueues.build),
      review: enrichQueue(rawQueues.review),
    },
    messages,
    events,
    unreadCount,
  };
}

function getTaskDetailByProjectAndRef(
  store: Store,
  projectRef: string,
  taskRef: string,
) {
  const project = resolveProject(store, projectRef);
  if (/^\d+$/.test(taskRef)) {
    const targetNum = Number(taskRef);
    const numMap = buildTaskNumberMap(store, project.id);
    for (const [tid, num] of numMap.entries()) {
      if (num === targetNum) {
        return getTaskDetail(store, tid);
      }
    }
    throw new BitDeskError(
      "NOT_FOUND",
      `Task #${targetNum} not found in ${project.name}`,
      3,
    );
  }
  return getTaskDetail(store, taskRef);
}

function getTaskDetail(store: Store, taskId: string) {
  const id = identifier(taskId, "task");
  const task = store.db
    .query<TaskRow, [string]>("SELECT * FROM tasks WHERE id=?")
    .get(id);
  if (!task) {
    throw new BitDeskError("NOT_FOUND", `Task ${id} not found`, 3);
  }
  const contract = contractSummary(store, id);
  const assignments = store.db
    .query<AssignmentRow, [string]>(
      "SELECT * FROM assignments WHERE task_id=? ORDER BY created_at DESC",
    )
    .all(id);
  const artifacts = store.db
    .query<
      ArtifactRow & { git_commit: string | null; git_tree: string | null },
      [string]
    >(
      `SELECT a.*, s.commit_oid AS git_commit, s.tree_oid AS git_tree
       FROM artifacts a
       LEFT JOIN snapshots s ON s.id = a.snapshot_id
       WHERE a.task_id=? ORDER BY a.created_at DESC`,
    )
    .all(id);
  const checkRuns = store.db
    .query<CheckRunRow & { check_key: string }, [string]>(
      `SELECT c.*, ac.check_key AS check_key
       FROM check_runs c
       JOIN acceptance_checks ac ON ac.id = c.check_id
       WHERE c.task_id=? ORDER BY c.created_at DESC, c.attempt DESC`,
    )
    .all(id);
  const reviews = store.db
    .query<ReviewRow, [string]>(
      "SELECT * FROM reviews WHERE task_id=? ORDER BY created_at DESC",
    )
    .all(id);
  const findings = store.db
    .query<
      FindingRow & {
        requirement_key: string | null;
        resolution: string | null;
        resolution_note: string | null;
        resolved_at: string | null;
      },
      [string]
    >(
      `SELECT f.*, req.req_key AS requirement_key,
              fr.resolution AS resolution,
              fr.explanation AS resolution_note,
              fr.created_at AS resolved_at
       FROM findings f
       JOIN reviews r ON r.id = f.review_id
       LEFT JOIN requirements req ON req.id = f.requirement_id
       LEFT JOIN finding_resolutions fr ON fr.finding_id = f.id
       WHERE r.task_id=? ORDER BY f.created_at DESC`,
    )
    .all(id);
  const messageRows = store.db
    .query<
      {
        id: number;
        sender_session_id: string;
        task_id: string | null;
        body: string;
        kind: string;
        created_at: string;
      },
      [string]
    >(
      `SELECT id, sender_session_id, task_id, body, kind, created_at
       FROM messages WHERE task_id=? ORDER BY id DESC LIMIT 50`,
    )
    .all(id);
  const messages = loadMessages(store, messageRows);
  const events = store.db
    .query<EventRow, [string]>(
      "SELECT * FROM events WHERE task_id=? ORDER BY seq DESC LIMIT 60",
    )
    .all(id);
  const taskNumbers = buildTaskNumberMap(store, task.project_id);
  const project = store.db
    .query<ProjectRow, [string]>("SELECT * FROM projects WHERE id=?")
    .get(task.project_id);
  const projectSlug = project ? slugifyProject(project.name) : task.project_id;
  const unmet = unmetDependencies(store, id).map((u) => ({
    ...u,
    dependsOnNumber: taskNumbers.get(u.dependsOnTaskId) ?? 0,
  }));

  let conflicts: Array<{
    otherTaskId: string;
    otherNumber: number;
    otherTitle: string;
    otherStage: string;
    files: string[];
  }> = [];
  if (
    task.current_work_id &&
    ["building", "verifying", "work_review", "verified"].includes(task.stage)
  ) {
    const curArt = artifacts.find((a) => a.id === task.current_work_id);
    if (curArt) {
      try {
        const parsed = JSON.parse(curArt.body_json) as {
          changedFiles?: unknown;
        };
        const changedFiles = Array.isArray(parsed.changedFiles)
          ? parsed.changedFiles.filter(
              (f): f is string => typeof f === "string",
            )
          : [];
        conflicts = findActiveFileConflicts(store, {
          projectId: task.project_id,
          taskId: task.id,
          changedFiles,
        }).map((c) => ({
          ...c,
          otherNumber: taskNumbers.get(c.otherTaskId) ?? 0,
        }));
      } catch {
        conflicts = [];
      }
    }
  }

  return {
    task: {
      ...task,
      number: taskNumbers.get(task.id) ?? 0,
      project_slug: projectSlug,
    },
    contract,
    assignments,
    artifacts,
    checkRuns,
    reviews,
    findings,
    conflicts,
    messages: messages.map((m) => ({
      ...m,
      task_number: m.task_id ? (taskNumbers.get(m.task_id) ?? null) : null,
    })),
    events: events.map((ev) => ({
      ...ev,
      task_number: ev.task_id ? (taskNumbers.get(ev.task_id) ?? null) : null,
      project_slug: projectSlug,
    })),
    unmet,
  };
}

function serveStatic(webDir: string, pathname: string): Response {
  const root = resolve(webDir);
  if (!existsSync(root)) {
    return new Response(
      "BitDesk web bundle not built. Run 'bun run build:web' first.",
      { status: 503, headers: { "Content-Type": "text/plain; charset=utf-8" } },
    );
  }
  const rel = pathname === "/" ? "index.html" : pathname.replace(/^\/+/, "");
  const candidate = resolve(root, rel);
  if (candidate !== root && !candidate.startsWith(root + sep)) {
    return new Response("Forbidden", { status: 403 });
  }
  const target =
    existsSync(candidate) && statSync(candidate).isFile()
      ? candidate
      : join(root, "index.html");
  if (!existsSync(target)) {
    return new Response("Not Found", { status: 404 });
  }
  const ext = extname(target);
  return new Response(Bun.file(target), {
    headers: {
      "Content-Type": MIME[ext] ?? "application/octet-stream",
    },
  });
}

export function handleWebRequest(
  store: Store,
  webDir: string,
  req: Request,
): Response {
  if (req.method !== "GET" && req.method !== "HEAD") {
    return jsonResponse({ error: "METHOD_NOT_ALLOWED" }, 405);
  }
  const url = new URL(req.url);
  const path = url.pathname;
  try {
    if (path === "/api/overview") {
      return jsonResponse(getOverview(store));
    }
    if (path.startsWith("/api/projects/")) {
      const rest = path
        .slice("/api/projects/".length)
        .split("/")
        .filter(Boolean);
      if (rest.length === 1) {
        return jsonResponse(
          getProjectDetail(store, decodeURIComponent(rest[0]!)),
        );
      }
      if (rest.length === 3 && rest[1] === "tasks") {
        return jsonResponse(
          getTaskDetailByProjectAndRef(
            store,
            decodeURIComponent(rest[0]!),
            decodeURIComponent(rest[2]!),
          ),
        );
      }
      return jsonResponse({ error: "NOT_FOUND" }, 404);
    }
    if (path.startsWith("/api/tasks/")) {
      const id = decodeURIComponent(path.slice("/api/tasks/".length));
      return jsonResponse(getTaskDetail(store, id));
    }
    if (path.startsWith("/api/evidence/")) {
      const sha = decodeURIComponent(path.slice("/api/evidence/".length));
      const linesParam = url.searchParams.get("lines");
      const maxLines =
        linesParam === null ? 80 : nonnegativeInteger(linesParam, "lines", 500);
      const res = readObjectExcerpt(store, sha, maxLines);
      return jsonResponse({
        sha256: res.row.sha256,
        byteSize: res.row.byte_size,
        truncated: res.truncated,
        excerpt: res.excerpt,
      });
    }
    if (path.startsWith("/api/")) {
      return jsonResponse({ error: "NOT_FOUND" }, 404);
    }
    return serveStatic(webDir, path);
  } catch (error) {
    return errorJson(error);
  }
}

export function startWebServer(
  options: {
    home?: string;
    host?: string;
    port?: number;
    webDir?: string;
  } = {},
): { url: string; host: string; port: number; stop: () => void } {
  const host = (options.host ?? "127.0.0.1").trim();
  if (!host || /\s/.test(host)) {
    throw new BitDeskError("INVALID_INPUT", "Invalid --host value", 2);
  }
  const port =
    options.port === undefined
      ? 4310
      : nonnegativeInteger(options.port, "port", 65535);
  const store = new Store({
    ...(options.home === undefined ? {} : { home: options.home }),
    initialize: true,
  });
  const webDir = options.webDir ?? defaultWebDir();
  const server = Bun.serve({
    hostname: host,
    port,
    fetch: (req) => handleWebRequest(store, webDir, req),
  });
  const actualPort = server.port ?? port;
  const formattedHost = host.includes(":") ? `[${host}]` : host;
  return {
    url: `http://${formattedHost}:${actualPort}`,
    host,
    port: actualPort,
    stop: () => {
      void server.stop(true);
      store.close();
    },
  };
}
