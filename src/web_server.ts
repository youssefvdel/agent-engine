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

  const agents = store.db
    .query<AgentRow, []>("SELECT * FROM agents ORDER BY created_at DESC")
    .all();
  const sessions = store.db
    .query<SessionRow, []>(
      "SELECT * FROM sessions ORDER BY last_seen_at DESC LIMIT 50",
    )
    .all();
  const recentEvents = store.db
    .query<EventRow, []>("SELECT * FROM events ORDER BY seq DESC LIMIT 25")
    .all();

  return {
    projects: projects.map((p) => ({
      ...p,
      repoPath: bindingByProject.get(p.id)?.absolute_path ?? null,
      counts: countsByProject.get(p.id) ?? {
        total: 0,
        active: 0,
        verified: 0,
        delivered: 0,
      },
    })),
    agents,
    sessions,
    recentEvents,
  };
}

function getProjectDetail(store: Store, projectId: string) {
  const id = identifier(projectId, "project");
  const project = store.db
    .query<ProjectRow, [string]>("SELECT * FROM projects WHERE id=?")
    .get(id);
  if (!project) {
    throw new BitDeskError("NOT_FOUND", `Project ${id} not found`, 3);
  }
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
  const waves = computeProjectSchedule(store, id);
  const liveAssignments = store.db
    .query<AssignmentRow, [string]>(
      `SELECT a.* FROM assignments a
       JOIN tasks t ON t.id = a.task_id
       WHERE t.project_id=? AND a.status IN ('offered','active')`,
    )
    .all(id);

  return {
    project,
    binding: binding ?? null,
    tasks,
    waves,
    liveAssignments,
  };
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
    .query<ArtifactRow, [string]>(
      "SELECT * FROM artifacts WHERE task_id=? ORDER BY created_at DESC",
    )
    .all(id);
  const checkRuns = store.db
    .query<CheckRunRow, [string]>(
      "SELECT * FROM check_runs WHERE task_id=? ORDER BY created_at DESC, attempt DESC",
    )
    .all(id);
  const reviews = store.db
    .query<ReviewRow, [string]>(
      "SELECT * FROM reviews WHERE task_id=? ORDER BY created_at DESC",
    )
    .all(id);
  const findings = store.db
    .query<FindingRow, [string]>(
      `SELECT f.* FROM findings f
       JOIN reviews r ON r.id = f.review_id
       WHERE r.task_id=? ORDER BY f.created_at DESC`,
    )
    .all(id);
  const events = store.db
    .query<EventRow, [string]>(
      "SELECT * FROM events WHERE task_id=? ORDER BY seq DESC LIMIT 50",
    )
    .all(id);
  const unmet = unmetDependencies(store, id);

  return {
    task,
    contract,
    assignments,
    artifacts,
    checkRuns,
    reviews,
    findings,
    events,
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
      const id = decodeURIComponent(path.slice("/api/projects/".length));
      return jsonResponse(getProjectDetail(store, id));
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
  const store = new Store(
    options.home === undefined ? {} : { home: options.home },
  );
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
