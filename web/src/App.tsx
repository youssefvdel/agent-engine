import { useCallback, useEffect, useMemo, useState } from "react";
import {
  TaskInspector,
  stageBadgeClass,
  statusBadgeClass,
} from "./TaskInspector.tsx";
import type { OverviewResponse, ProjectDetailResponse } from "./types.ts";

const STAGES = [
  "all",
  "draft",
  "contracting",
  "researching",
  "planning",
  "plan_review",
  "building",
  "verifying",
  "reviewing",
  "verified",
  "delivered",
  "cancelled",
] as const;

type ViewMode = "waves" | "table";

export function App() {
  const [overview, setOverview] = useState<OverviewResponse | null>(null);
  const [selectedProjectId, setSelectedProjectId] = useState<string | null>(
    null,
  );
  const [projectDetail, setProjectDetail] =
    useState<ProjectDetailResponse | null>(null);
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(null);
  const [stageFilter, setStageFilter] = useState<string>("all");
  const [viewMode, setViewMode] = useState<ViewMode>("waves");
  const [autoRefresh, setAutoRefresh] = useState(true);
  const [error, setError] = useState<string | null>(null);

  const loadData = useCallback(async () => {
    try {
      const ovRes = await fetch("/api/overview");
      if (!ovRes.ok) throw new Error(`Overview HTTP ${ovRes.status}`);
      const ov = (await ovRes.json()) as OverviewResponse;
      setOverview(ov);
      setError(null);

      const targetProjectId =
        selectedProjectId &&
        ov.projects.some((p) => p.id === selectedProjectId)
          ? selectedProjectId
          : (ov.projects[0]?.id ?? null);

      if (targetProjectId && targetProjectId !== selectedProjectId) {
        setSelectedProjectId(targetProjectId);
      }

      if (targetProjectId) {
        const prRes = await fetch(
          `/api/projects/${encodeURIComponent(targetProjectId)}`,
        );
        if (!prRes.ok) throw new Error(`Project HTTP ${prRes.status}`);
        const pr = (await prRes.json()) as ProjectDetailResponse;
        setProjectDetail(pr);
      } else {
        setProjectDetail(null);
      }
    } catch (err: unknown) {
      setError(err instanceof Error ? err.message : "Failed to fetch state");
    }
  }, [selectedProjectId]);

  useEffect(() => {
    void loadData();
  }, [loadData]);

  useEffect(() => {
    if (!autoRefresh) return;
    const id = window.setInterval(() => {
      void loadData();
    }, 5000);
    return () => window.clearInterval(id);
  }, [autoRefresh, loadData]);

  const assignmentsByTask = useMemo(() => {
    const map = new Map<string, Array<{ role: string; session_id: string }>>();
    for (const a of projectDetail?.liveAssignments ?? []) {
      const list = map.get(a.task_id) ?? [];
      list.push({ role: a.role, session_id: a.session_id });
      map.set(a.task_id, list);
    }
    return map;
  }, [projectDetail]);

  const filteredTasks = useMemo(() => {
    const all = projectDetail?.tasks ?? [];
    if (stageFilter === "all") return all;
    return all.filter((t) => t.stage === stageFilter);
  }, [projectDetail, stageFilter]);

  const activeSessions = useMemo(
    () => (overview?.sessions ?? []).filter((s) => s.status === "active"),
    [overview],
  );

  const selectedOverview = useMemo(
    () => overview?.projects.find((p) => p.id === selectedProjectId) ?? null,
    [overview, selectedProjectId],
  );

  return (
    <div className="flex h-screen w-screen overflow-hidden bg-zinc-950 text-zinc-100">
      <aside className="flex w-72 shrink-0 flex-col border-r border-zinc-800 bg-zinc-950">
        <div className="flex items-center justify-between border-b border-zinc-800 px-4 py-3">
          <div className="flex items-center gap-2">
            <span className="tabular-mono rounded border border-zinc-700 bg-zinc-900 px-1.5 py-0.5 text-xs font-semibold text-sky-300">
              bk
            </span>
            <span className="text-sm font-semibold tracking-tight text-zinc-100">
              BitDesk
            </span>
          </div>
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={() => setAutoRefresh((v) => !v)}
              className={`rounded border px-2 py-0.5 text-[11px] ${
                autoRefresh
                  ? "border-emerald-500/40 bg-emerald-500/10 text-emerald-300"
                  : "border-zinc-800 bg-zinc-900 text-zinc-400"
              }`}
              title="Toggle 5s polling"
            >
              {autoRefresh ? "Live 5s" : "Paused"}
            </button>
            <button
              type="button"
              onClick={() => void loadData()}
              className="rounded border border-zinc-800 bg-zinc-900 px-2 py-0.5 text-[11px] text-zinc-300 hover:border-zinc-700"
            >
              Sync
            </button>
          </div>
        </div>

        <div className="flex-1 overflow-y-auto p-3">
          <div className="mb-2 px-1 text-[11px] font-semibold uppercase tracking-wider text-zinc-500">
            Repositories ({overview?.projects.length ?? 0})
          </div>
          <div className="space-y-1">
            {(overview?.projects ?? []).map((proj) => {
              const selected = proj.id === selectedProjectId;
              return (
                <button
                  key={proj.id}
                  type="button"
                  onClick={() => {
                    setSelectedProjectId(proj.id);
                    setSelectedTaskId(null);
                  }}
                  className={`w-full rounded border px-3 py-2 text-left transition-colors ${
                    selected
                      ? "border-sky-500/40 bg-zinc-900"
                      : "border-transparent hover:border-zinc-800 hover:bg-zinc-900/50"
                  }`}
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="truncate text-xs font-semibold text-zinc-100">
                      {proj.name}
                    </span>
                    <span className="tabular-mono shrink-0 text-[11px] text-zinc-500">
                      {proj.id}
                    </span>
                  </div>
                  {proj.repoPath && (
                    <div className="tabular-mono mt-0.5 truncate text-[11px] text-zinc-500">
                      {proj.repoPath}
                    </div>
                  )}
                  <div className="tabular-mono mt-1.5 flex items-center gap-2 text-[11px] text-zinc-400">
                    <span>{proj.counts.active} active</span>
                    <span className="text-zinc-600">·</span>
                    <span>{proj.counts.total} total</span>
                  </div>
                </button>
              );
            })}
            {overview && overview.projects.length === 0 && (
              <div className="rounded border border-zinc-800/80 bg-zinc-900/30 p-3 text-xs text-zinc-500">
                No repositories registered yet. Run{" "}
                <code className="tabular-mono text-zinc-300">bk start</code> in
                a Git repo.
              </div>
            )}
          </div>

          <div className="mb-2 mt-6 px-1 text-[11px] font-semibold uppercase tracking-wider text-zinc-500">
            Active Sessions ({activeSessions.length})
          </div>
          <div className="space-y-1.5">
            {activeSessions.map((s) => {
              const agent = overview?.agents.find((a) => a.id === s.agent_id);
              return (
                <div
                  key={s.id}
                  className="rounded border border-zinc-800/80 bg-zinc-900/40 px-2.5 py-2 text-xs"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="tabular-mono font-medium text-zinc-200">
                      {s.id}
                    </span>
                    <span className="text-[11px] text-emerald-400">active</span>
                  </div>
                  <div className="mt-0.5 truncate text-[11px] text-zinc-400">
                    {agent?.name ?? s.agent_id}
                    {agent?.model ? ` · ${agent.model}` : ""}
                  </div>
                </div>
              );
            })}
            {activeSessions.length === 0 && (
              <p className="px-1 text-xs text-zinc-500">No active sessions.</p>
            )}
          </div>
        </div>
      </aside>

      <main className="flex min-w-0 flex-1 flex-col">
        {error && (
          <div className="border-b border-rose-900/60 bg-rose-950/40 px-6 py-2 text-xs text-rose-300">
            {error}
          </div>
        )}

        {!projectDetail ? (
          <div className="flex flex-1 items-center justify-center p-8 text-sm text-zinc-500">
            {overview
              ? "Select or register a repository to monitor its tasks."
              : "Connecting to BitDesk local store..."}
          </div>
        ) : (
          <>
            <header className="border-b border-zinc-800 px-6 py-4">
              <div className="flex flex-wrap items-start justify-between gap-4">
                <div className="min-w-0">
                  <div className="flex items-center gap-2.5">
                    <h1 className="text-lg font-semibold text-zinc-100">
                      {projectDetail.project.name}
                    </h1>
                    <span className="tabular-mono rounded border border-zinc-800 bg-zinc-900 px-2 py-0.5 text-xs text-zinc-400">
                      {projectDetail.project.id}
                    </span>
                    <span className="tabular-mono text-xs text-zinc-500">
                      branch:{projectDetail.project.default_branch}
                    </span>
                  </div>
                  {projectDetail.binding && (
                    <div className="tabular-mono mt-1 truncate text-xs text-zinc-400">
                      {projectDetail.binding.repo_root_path}
                    </div>
                  )}
                </div>

                {selectedOverview && (
                  <div className="tabular-mono flex items-center gap-4 text-xs">
                    <div className="rounded border border-zinc-800 bg-zinc-900/60 px-3 py-1.5">
                      <span className="text-zinc-500">Total </span>
                      <span className="font-semibold text-zinc-100">
                        {selectedOverview.counts.total}
                      </span>
                    </div>
                    <div className="rounded border border-zinc-800 bg-zinc-900/60 px-3 py-1.5">
                      <span className="text-zinc-500">Active </span>
                      <span className="font-semibold text-amber-300">
                        {selectedOverview.counts.active}
                      </span>
                    </div>
                    <div className="rounded border border-zinc-800 bg-zinc-900/60 px-3 py-1.5">
                      <span className="text-zinc-500">Verified </span>
                      <span className="font-semibold text-sky-300">
                        {selectedOverview.counts.verified}
                      </span>
                    </div>
                    <div className="rounded border border-zinc-800 bg-zinc-900/60 px-3 py-1.5">
                      <span className="text-zinc-500">Done </span>
                      <span className="font-semibold text-emerald-300">
                        {selectedOverview.counts.delivered}
                      </span>
                    </div>
                  </div>
                )}
              </div>

              <div className="mt-4 flex flex-wrap items-center justify-between gap-3">
                <div className="flex flex-wrap items-center gap-1">
                  {STAGES.map((stage) => (
                    <button
                      key={stage}
                      type="button"
                      onClick={() => setStageFilter(stage)}
                      className={`rounded border px-2 py-0.5 text-[11px] capitalize ${
                        stageFilter === stage
                          ? "border-sky-500/40 bg-sky-500/15 text-sky-200"
                          : "border-zinc-800 bg-zinc-900/60 text-zinc-400 hover:text-zinc-200"
                      }`}
                    >
                      {stage}
                    </button>
                  ))}
                </div>

                <div className="flex rounded border border-zinc-800 bg-zinc-900 p-0.5 text-xs">
                  {(["waves", "table"] as const).map((mode) => (
                    <button
                      key={mode}
                      type="button"
                      onClick={() => setViewMode(mode)}
                      className={`rounded px-2.5 py-0.5 text-[11px] capitalize ${
                        viewMode === mode
                          ? "bg-zinc-800 text-zinc-100"
                          : "text-zinc-400 hover:text-zinc-200"
                      }`}
                    >
                      {mode}
                    </button>
                  ))}
                </div>
              </div>
            </header>

            <div className="flex-1 overflow-y-auto p-6">
              {filteredTasks.length === 0 ? (
                <div className="rounded border border-zinc-800 bg-zinc-900/30 p-6 text-center text-xs text-zinc-500">
                  No tasks match the current filter.
                </div>
              ) : viewMode === "waves" ? (
                <div className="space-y-6">
                  {projectDetail.waves.map((wave) => {
                    const waveTasks = wave.tasks.filter(
                      (item) =>
                        stageFilter === "all" ||
                        item.task.stage === stageFilter,
                    );
                    if (waveTasks.length === 0) return null;
                    const mode = waveTasks.length > 1 ? "parallel" : "serial";
                    return (
                      <section key={wave.wave}>
                        <div className="mb-2.5 flex items-center gap-2">
                          <span className="tabular-mono text-xs font-semibold uppercase tracking-wider text-zinc-300">
                            Wave {wave.wave}
                          </span>
                          <span className="tabular-mono rounded border border-zinc-800 bg-zinc-900 px-1.5 py-0.5 text-[11px] text-zinc-400">
                            {mode}
                          </span>
                        </div>
                        <div className="grid gap-3 md:grid-cols-2 xl:grid-cols-3">
                          {waveTasks.map((item) => {
                            const { task } = item;
                            const roles = assignmentsByTask.get(task.id) ?? [];
                            return (
                              <button
                                key={task.id}
                                type="button"
                                onClick={() => setSelectedTaskId(task.id)}
                                className="flex flex-col rounded-md border border-zinc-800 bg-zinc-900/50 p-3.5 text-left transition-colors hover:border-zinc-600 hover:bg-zinc-900"
                              >
                                <div className="flex w-full items-center justify-between gap-2">
                                  <span className="tabular-mono text-xs font-semibold text-zinc-200">
                                    {task.id}
                                  </span>
                                  <div className="flex items-center gap-1.5">
                                    <span
                                      className={`rounded border px-1.5 py-0.5 text-[11px] ${stageBadgeClass(task.stage)}`}
                                    >
                                      {task.stage}
                                    </span>
                                    <span
                                      className={`rounded border px-1.5 py-0.5 text-[11px] ${statusBadgeClass(task.paused ? "paused" : item.status)}`}
                                    >
                                      {task.paused ? "paused" : item.status}
                                    </span>
                                  </div>
                                </div>
                                <div className="mt-2 line-clamp-1 text-sm font-medium text-zinc-100">
                                  {task.title}
                                </div>
                                <div className="mt-1 line-clamp-2 text-xs text-zinc-400">
                                  {task.goal}
                                </div>
                                {item.unmet.length > 0 && (
                                  <div className="tabular-mono mt-2 truncate text-[11px] text-amber-300">
                                    waiting: {item.unmet.join(", ")}
                                  </div>
                                )}
                                <div className="tabular-mono mt-3 flex w-full items-center justify-between gap-2 border-t border-zinc-800/80 pt-2 text-[11px] text-zinc-500">
                                  <span>
                                    {task.lane} · v{task.version}
                                  </span>
                                  <span className="truncate text-zinc-300">
                                    {roles.length > 0
                                      ? roles
                                          .map(
                                            (r) => `${r.role}:${r.session_id}`,
                                          )
                                          .join(", ")
                                      : "unassigned"}
                                  </span>
                                </div>
                              </button>
                            );
                          })}
                        </div>
                      </section>
                    );
                  })}
                </div>
              ) : (
                <div className="overflow-hidden rounded border border-zinc-800 bg-zinc-900/30">
                  <table className="w-full border-collapse text-left text-xs">
                    <thead>
                      <tr className="border-b border-zinc-800 bg-zinc-900/80 text-[11px] uppercase tracking-wider text-zinc-400">
                        <th className="px-3 py-2.5">Task</th>
                        <th className="px-3 py-2.5">Title</th>
                        <th className="px-3 py-2.5">Lane</th>
                        <th className="px-3 py-2.5">Stage</th>
                        <th className="px-3 py-2.5">Status</th>
                        <th className="px-3 py-2.5">Version</th>
                        <th className="px-3 py-2.5">Assigned</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-zinc-800/80">
                      {filteredTasks.map((task) => {
                        const roles = assignmentsByTask.get(task.id) ?? [];
                        return (
                          <tr
                            key={task.id}
                            onClick={() => setSelectedTaskId(task.id)}
                            className="cursor-pointer hover:bg-zinc-900/70"
                          >
                            <td className="tabular-mono px-3 py-2.5 font-medium text-zinc-200">
                              {task.id}
                            </td>
                            <td className="px-3 py-2.5 text-zinc-100">
                              {task.title}
                            </td>
                            <td className="tabular-mono px-3 py-2.5 text-zinc-400">
                              {task.lane}
                            </td>
                            <td className="px-3 py-2.5">
                              <span
                                className={`rounded border px-1.5 py-0.5 text-[11px] ${stageBadgeClass(task.stage)}`}
                              >
                                {task.stage}
                              </span>
                            </td>
                            <td className="px-3 py-2.5">
                              <span
                                className={`rounded border px-1.5 py-0.5 text-[11px] ${statusBadgeClass(task.paused ? "paused" : "active")}`}
                              >
                                {task.paused ? "paused" : "active"}
                              </span>
                            </td>
                            <td className="tabular-mono px-3 py-2.5 text-zinc-400">
                              v{task.version}
                            </td>
                            <td className="tabular-mono px-3 py-2.5 text-zinc-300">
                              {roles.length > 0
                                ? roles
                                    .map((r) => `${r.role}:${r.session_id}`)
                                    .join(", ")
                                : "-"}
                            </td>
                          </tr>
                        );
                      })}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          </>
        )}
      </main>

      {selectedTaskId && (
        <TaskInspector
          taskId={selectedTaskId}
          onClose={() => setSelectedTaskId(null)}
        />
      )}
    </div>
  );
}
