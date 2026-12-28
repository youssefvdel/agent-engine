import { OPERATOR_SESSION, type Store, utc } from "./db.ts";
import { BitDeskError, ensure } from "./errors.ts";
import type { TaskDependencyRow, TaskRow } from "./model.ts";
import { identifier, nonnegativeInteger } from "./validation.ts";

export type DependencyKind = "verified" | "delivered";

export type UnmetDependency = {
  dependsOnTaskId: string;
  requiredKind: DependencyKind;
  actualStage: string;
  title: string;
};

export type ScheduleWave = {
  wave: number;
  tasks: Array<{
    task: TaskRow;
    status: "done" | "ready" | "blocked";
    dependsOn: string[];
    unmet: string[];
  }>;
};

export function dependencyKind(value: unknown): DependencyKind {
  if (value === undefined) return "verified";
  if (value === "verified" || value === "delivered") return value;
  throw new BitDeskError(
    "INVALID_INPUT",
    "dependency kind must be verified or delivered",
    2,
  );
}

function isSatisfied(stage: string, kind: DependencyKind): boolean {
  if (kind === "delivered") return stage === "delivered";
  return stage === "verified" || stage === "delivered";
}

export function unmetDependencies(
  store: Store,
  taskId: string,
): UnmetDependency[] {
  const id = identifier(taskId, "task");
  const rows = store.db
    .query<
      {
        depends_on_task_id: string;
        dependency_kind: DependencyKind;
        stage: string;
        title: string;
      },
      [string]
    >(
      `SELECT d.depends_on_task_id, d.dependency_kind, t.stage, t.title
       FROM task_dependencies d
       JOIN tasks t ON t.id = d.depends_on_task_id
       WHERE d.task_id = ?
       ORDER BY d.created_at, d.depends_on_task_id`,
    )
    .all(id);
  const unmet: UnmetDependency[] = [];
  for (const r of rows) {
    if (!isSatisfied(r.stage, r.dependency_kind)) {
      unmet.push({
        dependsOnTaskId: r.depends_on_task_id,
        requiredKind: r.dependency_kind,
        actualStage: r.stage,
        title: r.title,
      });
    }
  }
  return unmet;
}

export function assertDependenciesSatisfied(
  store: Store,
  taskId: string,
  action: string,
): void {
  const unmet = unmetDependencies(store, taskId);
  if (unmet.length === 0) return;
  const summary = unmet
    .slice(0, 3)
    .map((u) => `${u.dependsOnTaskId}(${u.actualStage})`)
    .join(", ");
  throw new BitDeskError(
    "BLOCKED_DEPENDENCY",
    `Cannot ${action}: waiting on ${summary}`,
    4,
    `Complete upstream dependencies before ${action}`,
  );
}

function createsCycle(
  store: Store,
  taskId: string,
  dependsOnTaskId: string,
): boolean {
  const hit = store.db
    .query<{ found: number }, [string, string]>(
      `WITH RECURSIVE ancestors(id) AS (
         SELECT ?
         UNION
         SELECT d.depends_on_task_id FROM task_dependencies d JOIN ancestors a ON d.task_id = a.id
       )
       SELECT 1 AS found FROM ancestors WHERE id = ? LIMIT 1`,
    )
    .get(dependsOnTaskId, taskId);
  return hit !== null;
}

export function addTaskDependency(
  store: Store,
  input: {
    task: string;
    dependsOn: string;
    kind?: string;
    expectedVersion: number;
  },
): { edge: TaskDependencyRow; taskVersion: number } {
  const taskId = identifier(input.task, "task");
  const depId = identifier(input.dependsOn, "depends-on task");
  const kind = dependencyKind(input.kind);
  const expected = nonnegativeInteger(input.expectedVersion, "if-version");
  ensure(taskId !== depId, "INVALID_INPUT", "Task cannot depend on itself", 2);
  return store.write(() => {
    const task = store.db
      .query<TaskRow, [string]>("SELECT * FROM tasks WHERE id=?")
      .get(taskId);
    ensure(task, "NOT_FOUND", `Task ${taskId} not found`, 3);
    if (task.version !== expected) {
      throw new BitDeskError(
        "VERSION_CONFLICT",
        `task=${task.id} expected=${expected} actual=${task.version}`,
        5,
      );
    }
    ensure(
      !["verified", "delivered", "canceled"].includes(task.stage),
      "WRONG_STAGE",
      `Cannot add dependency in stage ${task.stage}`,
      4,
    );
    const dep = store.db
      .query<TaskRow, [string]>("SELECT * FROM tasks WHERE id=?")
      .get(depId);
    ensure(dep, "NOT_FOUND", `Dependency task ${depId} not found`, 3);
    ensure(
      task.project_id === dep.project_id,
      "INVALID_INPUT",
      "Dependencies must belong to the same project",
      2,
    );
    ensure(
      dep.stage !== "canceled",
      "WRONG_STAGE",
      `Dependency task ${depId} is canceled`,
      4,
    );
    const existing = store.db
      .query<TaskDependencyRow, [string, string]>(
        "SELECT * FROM task_dependencies WHERE task_id=? AND depends_on_task_id=?",
      )
      .get(taskId, depId);
    if (existing) {
      throw new BitDeskError(
        "ALREADY_EXISTS",
        `${taskId} already depends on ${depId}`,
        4,
      );
    }
    if (createsCycle(store, taskId, depId)) {
      throw new BitDeskError(
        "INVALID_INPUT",
        `Dependency ${taskId} -> ${depId} creates a cycle`,
        2,
      );
    }
    const stamp = utc();
    store.db
      .query(
        "INSERT INTO task_dependencies(task_id,depends_on_task_id,dependency_kind,created_at) VALUES (?,?,?,?)",
      )
      .run(taskId, depId, kind, stamp);
    store.db
      .query("UPDATE tasks SET version=version+1,updated_at=? WHERE id=?")
      .run(stamp, taskId);
    store.db
      .query(
        "INSERT INTO events(task_id,actor_session_id,type,payload_json,created_at) VALUES (?,?,?,?,?)",
      )
      .run(
        taskId,
        OPERATOR_SESSION,
        "task.dependency_added",
        JSON.stringify({ dependsOnTaskId: depId, kind }),
        stamp,
      );
    const edge = store.db
      .query<TaskDependencyRow, [string, string]>(
        "SELECT * FROM task_dependencies WHERE task_id=? AND depends_on_task_id=?",
      )
      .get(taskId, depId)!;
    return { edge, taskVersion: task.version + 1 };
  });
}

export function removeTaskDependency(
  store: Store,
  input: { task: string; dependsOn: string; expectedVersion: number },
): { taskVersion: number } {
  const taskId = identifier(input.task, "task");
  const depId = identifier(input.dependsOn, "depends-on task");
  const expected = nonnegativeInteger(input.expectedVersion, "if-version");
  return store.write(() => {
    const task = store.db
      .query<TaskRow, [string]>("SELECT * FROM tasks WHERE id=?")
      .get(taskId);
    ensure(task, "NOT_FOUND", `Task ${taskId} not found`, 3);
    if (task.version !== expected) {
      throw new BitDeskError(
        "VERSION_CONFLICT",
        `task=${task.id} expected=${expected} actual=${task.version}`,
        5,
      );
    }
    const deleted = store.db
      .query(
        "DELETE FROM task_dependencies WHERE task_id=? AND depends_on_task_id=?",
      )
      .run(taskId, depId);
    ensure(
      deleted.changes > 0,
      "NOT_FOUND",
      `Dependency ${taskId} -> ${depId} not found`,
      3,
    );
    const stamp = utc();
    store.db
      .query("UPDATE tasks SET version=version+1,updated_at=? WHERE id=?")
      .run(stamp, taskId);
    store.db
      .query(
        "INSERT INTO events(task_id,actor_session_id,type,payload_json,created_at) VALUES (?,?,?,?,?)",
      )
      .run(
        taskId,
        OPERATOR_SESSION,
        "task.dependency_removed",
        JSON.stringify({ dependsOnTaskId: depId }),
        stamp,
      );
    return { taskVersion: task.version + 1 };
  });
}

/**
 * Compute topological execution waves (Kahn's algorithm) for a project's tasks:
 * Wave 1 has tasks with no dependencies (can run in parallel),
 * Wave K has tasks whose upstream dependencies all sit in waves < K.
 */
export function computeProjectSchedule(
  store: Store,
  projectId: string,
): ScheduleWave[] {
  const id = identifier(projectId, "project");
  const tasks = store.db
    .query<TaskRow, [string]>(
      "SELECT * FROM tasks WHERE project_id=? AND stage<>'canceled' ORDER BY created_at, id",
    )
    .all(id);
  if (tasks.length === 0) return [];
  const taskMap = new Map(tasks.map((t) => [t.id, t]));
  const edges = store.db
    .query<TaskDependencyRow, [string]>(
      `SELECT d.* FROM task_dependencies d
       JOIN tasks t ON t.id = d.task_id
       WHERE t.project_id=? AND t.stage<>'canceled'
       ORDER BY d.created_at, d.depends_on_task_id`,
    )
    .all(id);

  const depsOf = new Map<string, TaskDependencyRow[]>();
  const childrenOf = new Map<string, string[]>();
  const inDegree = new Map<string, number>();
  for (const t of tasks) {
    depsOf.set(t.id, []);
    childrenOf.set(t.id, []);
    inDegree.set(t.id, 0);
  }
  for (const e of edges) {
    if (!taskMap.has(e.depends_on_task_id)) continue;
    depsOf.get(e.task_id)!.push(e);
    childrenOf.get(e.depends_on_task_id)!.push(e.task_id);
    inDegree.set(e.task_id, (inDegree.get(e.task_id) ?? 0) + 1);
  }

  const waves: ScheduleWave[] = [];
  let frontier = tasks
    .filter((t) => (inDegree.get(t.id) ?? 0) === 0)
    .map((t) => t.id);
  let waveNum = 1;

  while (frontier.length > 0) {
    const nextFrontier: string[] = [];
    const waveTasks: ScheduleWave["tasks"] = [];
    for (const tid of frontier) {
      const task = taskMap.get(tid)!;
      const deps = depsOf.get(tid) ?? [];
      const unmet = deps
        .filter((d) => {
          const up = taskMap.get(d.depends_on_task_id);
          return !up || !isSatisfied(up.stage, d.dependency_kind);
        })
        .map((d) => d.depends_on_task_id);
      const isDone = task.stage === "verified" || task.stage === "delivered";
      const status: "done" | "ready" | "blocked" = isDone
        ? "done"
        : unmet.length === 0
          ? "ready"
          : "blocked";
      waveTasks.push({
        task,
        status,
        dependsOn: deps.map((d) => d.depends_on_task_id),
        unmet,
      });
      for (const childId of childrenOf.get(tid) ?? []) {
        const rem = (inDegree.get(childId) ?? 0) - 1;
        inDegree.set(childId, rem);
        if (rem === 0) nextFrontier.push(childId);
      }
    }
    waves.push({ wave: waveNum, tasks: waveTasks });
    frontier = nextFrontier;
    waveNum++;
  }
  return waves;
}
