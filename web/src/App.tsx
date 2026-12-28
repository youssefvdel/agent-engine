import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  BrandMark,
  CheckCircleIcon,
  ClockIcon,
  GitBranchIcon,
  LayersIcon,
  PeopleIcon,
  PulseIcon,
  RefreshIcon,
  RepoIcon,
  SearchIcon,
  TaskCancelledIcon,
  TaskDoneIcon,
  TaskOpenIcon,
} from "./Icons.tsx";
import { TaskDetail } from "./TaskDetail.tsx";
import {
  exactTime,
  humanEvent,
  humanStage,
  isClosedStage,
  labelStyle,
  relativeTime,
  shortId,
} from "./format.ts";
import type {
  AgentRow,
  OverviewResponse,
  ProjectDetailResponse,
  SessionRow,
} from "./types.ts";

type MainTab = "tasks" | "waves" | "agents" | "activity" | "repos";
type OpenFilter = "open" | "closed" | "all";
type LaneFilter = "all" | "patch" | "feature";

function TaskStatusIcon({ stage }: { stage: string }) {
  if (stage === "cancelled") {
    return <TaskCancelledIcon className="h-4 w-4 shrink-0 text-[#f85149]" />;
  }
  if (stage === "delivered" || stage === "verified") {
    return <TaskDoneIcon className="h-4 w-4 shrink-0 text-[#a371f7]" />;
  }
  if (stage === "verifying" || stage === "reviewing" || stage === "plan_review") {
    return <ClockIcon className="h-4 w-4 shrink-0 text-[#58a6ff]" />;
  }
  return <TaskOpenIcon className="h-4 w-4 shrink-0 text-[#3fb950]" />;
}

function sessionDisplayName(
  sessionId: string,
  sessions: SessionRow[],
  agents: AgentRow[],
): string {
  const s = sessions.find((row) => row.id === sessionId);
  if (!s) return shortId(sessionId);
  const a = agents.find((row) => row.id === s.agent_id);
  return a ? a.display_name : shortId(sessionId);
}

export function App() {
  const [overview, setOverview] = useState<OverviewResponse | null>(null);
  const [selectedProjectId, setSelectedProjectId] = useState<string | null>(
    null,
  );
  const [projectDetail, setProjectDetail] =
    useState<ProjectDetailResponse | null>(null);
  const [activeTab, setActiveTab] = useState<MainTab>("tasks");
  const [selectedTaskId, setSelectedTaskId] = useState<string | null>(null);
  const [openFilter, setOpenFilter] = useState<OpenFilter>("open");
  const [laneFilter, setLaneFilter] = useState<LaneFilter>("all");
  const [query, setQuery] = useState("");
  const [autoRefresh, setAutoRefresh] = useState(true);
  const [syncing, setSyncing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const searchRef = useRef<HTMLInputElement>(null);

  const loadData = useCallback(async () => {
    setSyncing(true);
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
      setError(err instanceof Error ? err.message : "Failed to load state");
    } finally {
      setSyncing(false);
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

  useEffect(() => {
    const syncFromHash = () => {
      const h = window.location.hash;
      if (h.startsWith("#/task/")) {
        setSelectedTaskId(decodeURIComponent(h.slice("#/task/".length)));
      } else {
        setSelectedTaskId(null);
      }
    };
    syncFromHash();
    window.addEventListener("hashchange", syncFromHash);
    return () => window.removeEventListener("hashchange", syncFromHash);
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (
        e.key === "/" &&
        !selectedTaskId &&
        activeTab === "tasks" &&
        document.activeElement?.tagName !== "INPUT" &&
        document.activeElement?.tagName !== "TEXTAREA"
      ) {
        e.preventDefault();
        searchRef.current?.focus();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [activeTab, selectedTaskId]);

  const openTask = (taskId: string) => {
    window.location.hash = `#/task/${encodeURIComponent(taskId)}`;
    setSelectedTaskId(taskId);
  };

  const closeTask = () => {
    window.location.hash = "#/";
    setSelectedTaskId(null);
  };

  const selectedOverview = useMemo(
    () => overview?.projects.find((p) => p.id === selectedProjectId) ?? null,
    [overview, selectedProjectId],
  );

  const assignmentsByTask = useMemo(() => {
    const map = new Map<string, Array<{ role: string; session_id: string }>>();
    for (const a of projectDetail?.liveAssignments ?? []) {
      const list = map.get(a.task_id) ?? [];
      list.push({ role: a.role, session_id: a.session_id });
      map.set(a.task_id, list);
    }
    return map;
  }, [projectDetail]);

  const waveMetaByTask = useMemo(() => {
    const map = new Map<
      string,
      { wave: number; status: "done" | "ready" | "blocked"; unmet: string[] }
    >();
    for (const w of projectDetail?.waves ?? []) {
      for (const item of w.tasks) {
        map.set(item.task.id, {
          wave: w.wave,
          status: item.status,
          unmet: item.unmet,
        });
      }
    }
    return map;
  }, [projectDetail]);

  const openCount = useMemo(
    () =>
      (projectDetail?.tasks ?? []).filter((t) => !isClosedStage(t.stage))
        .length,
    [projectDetail],
  );
  const closedCount = useMemo(
    () =>
      (projectDetail?.tasks ?? []).filter((t) => isClosedStage(t.stage)).length,
    [projectDetail],
  );

  const filteredTasks = useMemo(() => {
    const q = query.trim().toLowerCase();
    return (projectDetail?.tasks ?? []).filter((t) => {
      const closed = isClosedStage(t.stage);
      if (openFilter === "open" && closed) return false;
      if (openFilter === "closed" && !closed) return false;
      if (laneFilter !== "all" && t.lane !== laneFilter) return false;
      if (!q) return true;
      return (
        t.title.toLowerCase().includes(q) ||
        t.id.toLowerCase().includes(q) ||
        t.stage.toLowerCase().includes(q) ||
        t.goal.toLowerCase().includes(q)
      );
    });
  }, [projectDetail, openFilter, laneFilter, query]);

  const agents = overview?.agents ?? [];
  const sessions = overview?.sessions ?? [];
  const activeSessionCount = useMemo(
    () => sessions.filter((s) => s.status === "active").length,
    [sessions],
  );

  return (
    <div className="flex min-h-screen flex-col bg-[#0d1117] text-[#e6edf3]">
      {/* Global GitHub-style Header */}
      <header className="bg-[#010409]">
        <div className="mx-auto flex h-14 max-w-[1280px] items-center justify-between gap-4 px-4 sm:px-6">
          <div className="flex min-w-0 items-center gap-2.5 text-sm">
            <button
              type="button"
              onClick={() => {
                closeTask();
                setActiveTab("repos");
              }}
              className="flex shrink-0 items-center gap-2 text-[#e6edf3] hover:text-white"
              title="All repositories"
            >
              <BrandMark className="h-6 w-6" />
              <span className="hidden font-semibold tracking-tight sm:inline">
                BitDesk
              </span>
            </button>

            {selectedOverview && (
              <>
                <span className="text-[#484f58]">/</span>
                <button
                  type="button"
                  onClick={() => {
                    closeTask();
                    setActiveTab("tasks");
                  }}
                  className="truncate font-semibold text-[#e6edf3] hover:text-[#58a6ff]"
                >
                  {selectedOverview.name}
                </button>
                <span className="hidden items-center gap-1 rounded-full border border-[#30363d] px-2 py-0.5 text-[11px] font-medium text-[#848d97] sm:inline-flex">
                  <GitBranchIcon className="h-3 w-3" />
                  {selectedOverview.status}
                </span>
              </>
            )}
          </div>

          <div className="flex shrink-0 items-center gap-2">
            {overview && overview.projects.length > 1 && (
              <select
                aria-label="Switch repository"
                value={selectedProjectId ?? ""}
                onChange={(e) => {
                  setSelectedProjectId(e.target.value);
                  closeTask();
                }}
                className="gh-input py-1 text-xs"
              >
                {overview.projects.map((p) => (
                  <option key={p.id} value={p.id}>
                    {p.name}
                  </option>
                ))}
              </select>
            )}
            <button
              type="button"
              onClick={() => setAutoRefresh((v) => !v)}
              className="gh-btn"
              title="Toggle automatic 5s refresh"
            >
              <span
                className={`h-2 w-2 rounded-full ${
                  autoRefresh ? "bg-[#3fb950]" : "bg-[#6e7681]"
                }`}
              />
              {autoRefresh ? "Live" : "Paused"}
            </button>
            <button
              type="button"
              onClick={() => void loadData()}
              className="gh-btn"
              aria-label="Refresh"
              disabled={syncing}
            >
              <RefreshIcon className={`h-3.5 w-3.5 ${syncing ? "animate-spin" : ""}`} />
              <span className="hidden sm:inline">Refresh</span>
            </button>
          </div>
        </div>

        {/* Repository Underline Navigation Tabs */}
        <div className="border-b border-[#30363d]">
          <nav
            className="mx-auto flex max-w-[1280px] gap-1 overflow-x-auto px-4 sm:px-6"
            aria-label="Primary"
          >
            {(
              [
                {
                  key: "tasks",
                  label: "Tasks",
                  icon: <TaskOpenIcon className="h-4 w-4" />,
                  count: openCount,
                },
                {
                  key: "waves",
                  label: "Waves",
                  icon: <LayersIcon className="h-4 w-4" />,
                  count: projectDetail?.waves.length ?? 0,
                },
                {
                  key: "agents",
                  label: "Agents",
                  icon: <PeopleIcon className="h-4 w-4" />,
                  count: activeSessionCount,
                },
                {
                  key: "activity",
                  label: "Activity",
                  icon: <PulseIcon className="h-4 w-4" />,
                  count: overview?.recentEvents.length ?? 0,
                },
                {
                  key: "repos",
                  label: "Repositories",
                  icon: <RepoIcon className="h-4 w-4" />,
                  count: overview?.projects.length ?? 0,
                },
              ] as const
            ).map((tab) => {
              const active = !selectedTaskId && activeTab === tab.key;
              return (
                <button
                  key={tab.key}
                  type="button"
                  onClick={() => {
                    closeTask();
                    setActiveTab(tab.key);
                  }}
                  className={`inline-flex shrink-0 items-center gap-2 border-b-2 px-3 py-2.5 text-sm font-medium transition-colors ${
                    active
                      ? "border-[#f78166] text-[#e6edf3]"
                      : "border-transparent text-[#848d97] hover:border-[#30363d] hover:text-[#e6edf3]"
                  }`}
                >
                  <span className={active ? "text-[#e6edf3]" : "text-[#848d97]"}>
                    {tab.icon}
                  </span>
                  {tab.label}
                  <span className="rounded-full bg-[#21262d] px-2 py-0.5 text-xs font-medium tabular-nums text-[#c9d1d9]">
                    {tab.count}
                  </span>
                </button>
              );
            })}
          </nav>
        </div>
      </header>

      {error && (
        <div className="mx-auto mt-4 w-full max-w-[1280px] px-4 sm:px-6">
          <div className="rounded-md border border-[#f85149]/40 bg-[#f85149]/10 px-4 py-2.5 text-sm text-[#ff7b72]">
            {error}
          </div>
        </div>
      )}

      {/* Main Content Area */}
      <main className="flex-1">
        {selectedTaskId ? (
          <TaskDetail
            taskId={selectedTaskId}
            project={selectedOverview}
            agents={agents}
            sessions={sessions}
            onBack={closeTask}
            onSelectTask={openTask}
          />
        ) : activeTab === "tasks" ? (
          <div className="mx-auto max-w-[1280px] px-4 py-6 sm:px-6">
            {/* Search + Lane Toolbar */}
            <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
              <div className="relative min-w-[240px] flex-1 max-w-xl">
                <SearchIcon className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-[#6e7681]" />
                <input
                  ref={searchRef}
                  type="search"
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  placeholder="Filter tasks by title, stage, or ID (press /)"
                  className="gh-input w-full pl-9"
                />
              </div>

              <div className="flex items-center gap-2">
                <select
                  aria-label="Filter by lane"
                  value={laneFilter}
                  onChange={(e) => setLaneFilter(e.target.value as LaneFilter)}
                  className="gh-input py-1.5 text-xs"
                >
                  <option value="all">Lane: All</option>
                  <option value="patch">Lane: Patch</option>
                  <option value="feature">Lane: Feature</option>
                </select>
              </div>
            </div>

            {/* GitHub Issues Box */}
            <div className="overflow-hidden rounded-md border border-[#30363d]">
              <div className="flex flex-wrap items-center justify-between gap-3 border-b border-[#30363d] bg-[#161b22] px-4 py-3 text-sm">
                <div className="flex items-center gap-4">
                  <button
                    type="button"
                    onClick={() => setOpenFilter("open")}
                    className={`inline-flex items-center gap-1.5 ${
                      openFilter === "open"
                        ? "font-semibold text-[#e6edf3]"
                        : "text-[#848d97] hover:text-[#e6edf3]"
                    }`}
                  >
                    <TaskOpenIcon className="h-4 w-4" />
                    <span className="tabular-nums">{openCount}</span> Open
                  </button>
                  <button
                    type="button"
                    onClick={() => setOpenFilter("closed")}
                    className={`inline-flex items-center gap-1.5 ${
                      openFilter === "closed"
                        ? "font-semibold text-[#e6edf3]"
                        : "text-[#848d97] hover:text-[#e6edf3]"
                    }`}
                  >
                    <CheckCircleIcon className="h-4 w-4" />
                    <span className="tabular-nums">{closedCount}</span> Closed
                  </button>
                  <button
                    type="button"
                    onClick={() => setOpenFilter("all")}
                    className={
                      openFilter === "all"
                        ? "font-semibold text-[#e6edf3]"
                        : "text-[#848d97] hover:text-[#e6edf3]"
                    }
                  >
                    All
                  </button>
                </div>

                {selectedOverview?.repoPath && (
                  <span className="font-mono-data hidden truncate text-xs text-[#6e7681] md:inline">
                    {selectedOverview.repoPath}
                  </span>
                )}
              </div>

              {!projectDetail ? (
                <div className="px-6 py-12 text-center">
                  <RepoIcon className="mx-auto mb-3 h-8 w-8 text-[#6e7681]" />
                  <h2 className="text-base font-semibold text-[#e6edf3]">
                    No repositories registered yet
                  </h2>
                  <p className="mt-1 text-sm text-[#848d97]">
                    Start a task inside any Git repository with{" "}
                    <code className="font-mono-data rounded bg-[#161b22] px-1.5 py-0.5 text-xs text-[#e6edf3]">
                      bk start
                    </code>{" "}
                    and it will appear here automatically.
                  </p>
                </div>
              ) : filteredTasks.length === 0 ? (
                <div className="px-6 py-12 text-center">
                  <TaskOpenIcon className="mx-auto mb-3 h-8 w-8 text-[#6e7681]" />
                  <h2 className="text-base font-semibold text-[#e6edf3]">
                    No matching tasks
                  </h2>
                  <p className="mt-1 text-sm text-[#848d97]">
                    Try switching the Open/Closed filter or clearing your search.
                  </p>
                </div>
              ) : (
                <ul className="divide-y divide-[#21262d]">
                  {filteredTasks.map((task) => {
                    const roles = assignmentsByTask.get(task.id) ?? [];
                    const waveInfo = waveMetaByTask.get(task.id);
                    return (
                      <li
                        key={task.id}
                        className="group flex items-start justify-between gap-4 px-4 py-3 transition-colors hover:bg-[#161b22]"
                      >
                        <div className="flex min-w-0 flex-1 items-start gap-2.5">
                          <div className="mt-0.5">
                            <TaskStatusIcon stage={task.stage} />
                          </div>
                          <div className="min-w-0 flex-1">
                            <div className="flex flex-wrap items-center gap-2">
                              <button
                                type="button"
                                onClick={() => openTask(task.id)}
                                className="text-left text-[15px] font-semibold text-[#e6edf3] hover:text-[#58a6ff]"
                              >
                                {task.title}
                              </button>
                              <span
                                className={`inline-flex items-center rounded-full border px-2 py-0.5 text-[11px] font-medium ${labelStyle(task.stage)}`}
                              >
                                {humanStage(task.stage)}
                              </span>
                              <span className="inline-flex items-center rounded-full border border-[#30363d] bg-[#21262d] px-2 py-0.5 text-[11px] font-medium text-[#848d97]">
                                {task.lane}
                              </span>
                              {waveInfo && (
                                <span className="inline-flex items-center rounded-full border border-[#30363d] px-2 py-0.5 text-[11px] tabular-nums text-[#848d97]">
                                  wave {waveInfo.wave}
                                </span>
                              )}
                            </div>

                            <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-[#848d97]">
                              <span className="font-mono-data">
                                {shortId(task.id)}
                              </span>
                              <span>
                                updated {relativeTime(task.updated_at)}
                              </span>
                              {roles.length > 0 && (
                                <span>
                                  assigned to{" "}
                                  <strong className="font-medium text-[#c9d1d9]">
                                    {roles
                                      .map(
                                        (r) =>
                                          `${sessionDisplayName(r.session_id, sessions, agents)} (${r.role})`,
                                      )
                                      .join(", ")}
                                  </strong>
                                </span>
                              )}
                              {waveInfo && waveInfo.unmet.length > 0 && (
                                <span className="text-[#e3b341]">
                                  blocked by{" "}
                                  {waveInfo.unmet
                                    .map((id) => shortId(id))
                                    .join(", ")}
                                </span>
                              )}
                            </div>
                          </div>
                        </div>

                        <div className="hidden shrink-0 items-center gap-2 pt-0.5 text-xs tabular-nums text-[#6e7681] sm:flex">
                          <span>v{task.version}</span>
                        </div>
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>
          </div>
        ) : activeTab === "waves" ? (
          <div className="mx-auto max-w-[1280px] space-y-6 px-4 py-6 sm:px-6">
            <div>
              <h1 className="text-xl font-semibold text-[#e6edf3]">
                Execution waves
              </h1>
              <p className="mt-1 text-sm text-[#848d97]">
                Tasks in the same wave can run in parallel. Later waves wait for
                their declared dependencies.
              </p>
            </div>

            {!projectDetail || projectDetail.waves.length === 0 ? (
              <div className="rounded-md border border-[#30363d] px-6 py-10 text-center text-sm text-[#848d97]">
                No tasks scheduled yet.
              </div>
            ) : (
              projectDetail.waves.map((wave) => {
                const mode = wave.tasks.length > 1 ? "parallel" : "serial";
                return (
                  <section
                    key={wave.wave}
                    className="overflow-hidden rounded-md border border-[#30363d]"
                  >
                    <div className="flex items-center justify-between border-b border-[#30363d] bg-[#161b22] px-4 py-2.5">
                      <div className="flex items-center gap-2">
                        <LayersIcon className="h-4 w-4 text-[#848d97]" />
                        <h2 className="text-sm font-semibold text-[#e6edf3]">
                          Wave {wave.wave}
                        </h2>
                        <span className="rounded-full border border-[#30363d] bg-[#0d1117] px-2 py-0.5 text-[11px] font-medium text-[#848d97]">
                          {mode}
                        </span>
                      </div>
                      <span className="tabular-nums text-xs text-[#848d97]">
                        {wave.tasks.length}{" "}
                        {wave.tasks.length === 1 ? "task" : "tasks"}
                      </span>
                    </div>

                    <ul className="divide-y divide-[#21262d]">
                      {wave.tasks.map((item) => (
                        <li
                          key={item.task.id}
                          className="flex flex-wrap items-center justify-between gap-3 px-4 py-3 hover:bg-[#161b22]"
                        >
                          <div className="flex min-w-0 items-center gap-2.5">
                            <TaskStatusIcon stage={item.task.stage} />
                            <button
                              type="button"
                              onClick={() => openTask(item.task.id)}
                              className="truncate text-sm font-semibold text-[#e6edf3] hover:text-[#58a6ff]"
                            >
                              {item.task.title}
                            </button>
                            <span className="font-mono-data text-xs text-[#6e7681]">
                              {shortId(item.task.id)}
                            </span>
                            <span
                              className={`inline-flex items-center rounded-full border px-2 py-0.5 text-[11px] font-medium ${labelStyle(item.task.stage)}`}
                            >
                              {humanStage(item.task.stage)}
                            </span>
                          </div>

                          <div className="flex items-center gap-3 text-xs">
                            {item.unmet.length > 0 ? (
                              <span className="text-[#e3b341]">
                                waiting on{" "}
                                {item.unmet.map((id) => shortId(id)).join(", ")}
                              </span>
                            ) : (
                              <span
                                className={
                                  item.status === "done"
                                    ? "text-[#a371f7]"
                                    : "text-[#3fb950]"
                                }
                              >
                                {item.status}
                              </span>
                            )}
                          </div>
                        </li>
                      ))}
                    </ul>
                  </section>
                );
              })
            )}
          </div>
        ) : activeTab === "agents" ? (
          <div className="mx-auto max-w-[1280px] space-y-6 px-4 py-6 sm:px-6">
            <section className="overflow-hidden rounded-md border border-[#30363d]">
              <div className="border-b border-[#30363d] bg-[#161b22] px-4 py-2.5 text-sm font-semibold text-[#e6edf3]">
                Registered agents ({agents.length})
              </div>
              <div className="overflow-x-auto">
                <table className="w-full text-left text-sm">
                  <thead>
                    <tr className="border-b border-[#21262d] text-xs font-medium text-[#848d97]">
                      <th className="px-4 py-2.5">Name</th>
                      <th className="px-4 py-2.5">Provider</th>
                      <th className="px-4 py-2.5">Model</th>
                      <th className="px-4 py-2.5">Status</th>
                      <th className="px-4 py-2.5">ID</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#21262d]">
                    {agents.map((a) => (
                      <tr key={a.id} className="hover:bg-[#161b22]/60">
                        <td className="px-4 py-2.5 font-medium text-[#e6edf3]">
                          {a.display_name}
                        </td>
                        <td className="px-4 py-2.5 text-[#c9d1d9]">
                          {a.provider}
                        </td>
                        <td className="font-mono-data px-4 py-2.5 text-xs text-[#848d97]">
                          {a.model ?? "—"}
                        </td>
                        <td className="px-4 py-2.5">
                          <span
                            className={`inline-flex rounded-full border px-2 py-0.5 text-[11px] font-medium ${
                              a.enabled
                                ? "border-[#2ea043]/50 bg-[#2ea043]/15 text-[#56d364]"
                                : "border-[#30363d] bg-[#21262d] text-[#848d97]"
                            }`}
                          >
                            {a.enabled ? "enabled" : "disabled"}
                          </span>
                        </td>
                        <td className="font-mono-data px-4 py-2.5 text-xs text-[#6e7681]">
                          {shortId(a.id)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </section>

            <section className="overflow-hidden rounded-md border border-[#30363d]">
              <div className="border-b border-[#30363d] bg-[#161b22] px-4 py-2.5 text-sm font-semibold text-[#e6edf3]">
                Sessions ({sessions.length})
              </div>
              <div className="overflow-x-auto">
                <table className="w-full text-left text-sm">
                  <thead>
                    <tr className="border-b border-[#21262d] text-xs font-medium text-[#848d97]">
                      <th className="px-4 py-2.5">Session</th>
                      <th className="px-4 py-2.5">Agent</th>
                      <th className="px-4 py-2.5">Adapter</th>
                      <th className="px-4 py-2.5">Status</th>
                      <th className="px-4 py-2.5">Started</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[#21262d]">
                    {sessions.map((s) => {
                      const agent = agents.find((a) => a.id === s.agent_id);
                      return (
                        <tr key={s.id} className="hover:bg-[#161b22]/60">
                          <td className="font-mono-data px-4 py-2.5 text-xs text-[#e6edf3]">
                            {s.id === "S-operator" ? s.id : shortId(s.id)}
                          </td>
                          <td className="px-4 py-2.5 text-[#c9d1d9]">
                            {agent?.display_name ?? shortId(s.agent_id)}
                          </td>
                          <td className="px-4 py-2.5 text-[#848d97]">
                            {s.adapter}
                          </td>
                          <td className="px-4 py-2.5">
                            <span
                              className={`inline-flex rounded-full border px-2 py-0.5 text-[11px] font-medium ${
                                s.status === "active"
                                  ? "border-[#2ea043]/50 bg-[#2ea043]/15 text-[#56d364]"
                                  : "border-[#30363d] bg-[#21262d] text-[#848d97]"
                              }`}
                            >
                              {s.status}
                            </span>
                          </td>
                          <td
                            className="tabular-nums px-4 py-2.5 text-xs text-[#848d97]"
                            title={exactTime(s.created_at)}
                          >
                            {relativeTime(s.created_at)}
                          </td>
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </section>
          </div>
        ) : activeTab === "activity" ? (
          <div className="mx-auto max-w-[1280px] px-4 py-6 sm:px-6">
            <h1 className="mb-4 text-xl font-semibold text-[#e6edf3]">
              Recent activity
            </h1>
            <div className="overflow-hidden rounded-md border border-[#30363d]">
              {!overview || overview.recentEvents.length === 0 ? (
                <div className="px-6 py-10 text-center text-sm text-[#848d97]">
                  No activity recorded yet.
                </div>
              ) : (
                <ul className="divide-y divide-[#21262d]">
                  {overview.recentEvents.map((ev) => (
                    <li
                      key={ev.seq}
                      className="flex flex-wrap items-center justify-between gap-2 px-4 py-3 text-sm hover:bg-[#161b22]/60"
                    >
                      <div className="flex min-w-0 items-center gap-2.5">
                        <PulseIcon className="h-4 w-4 shrink-0 text-[#848d97]" />
                        <span className="truncate text-[#c9d1d9]">
                          <strong className="font-semibold text-[#e6edf3]">
                            {sessionDisplayName(
                              ev.actor_session_id,
                              sessions,
                              agents,
                            )}
                          </strong>{" "}
                          {humanEvent(ev.type)}
                        </span>
                        {ev.task_id && (
                          <button
                            type="button"
                            onClick={() => openTask(ev.task_id!)}
                            className="font-mono-data text-xs text-[#58a6ff] hover:underline"
                          >
                            {shortId(ev.task_id)}
                          </button>
                        )}
                      </div>
                      <span
                        className="tabular-nums text-xs text-[#6e7681]"
                        title={exactTime(ev.created_at)}
                      >
                        {relativeTime(ev.created_at)}
                      </span>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          </div>
        ) : (
          <div className="mx-auto max-w-[1280px] px-4 py-6 sm:px-6">
            <h1 className="mb-4 text-xl font-semibold text-[#e6edf3]">
              Tracked repositories
            </h1>
            <div className="overflow-hidden rounded-md border border-[#30363d]">
              {!overview || overview.projects.length === 0 ? (
                <div className="px-6 py-12 text-center">
                  <RepoIcon className="mx-auto mb-3 h-8 w-8 text-[#6e7681]" />
                  <p className="text-sm text-[#848d97]">
                    No repositories registered yet. Run{" "}
                    <code className="font-mono-data rounded bg-[#161b22] px-1.5 py-0.5 text-xs text-[#e6edf3]">
                      bk start
                    </code>{" "}
                    inside any Git repository on this machine.
                  </p>
                </div>
              ) : (
                <ul className="divide-y divide-[#21262d]">
                  {overview.projects.map((p) => {
                    const selected = p.id === selectedProjectId;
                    return (
                      <li
                        key={p.id}
                        className="flex flex-wrap items-center justify-between gap-4 px-4 py-4 hover:bg-[#161b22]"
                      >
                        <div className="min-w-0">
                          <div className="flex flex-wrap items-center gap-2">
                            <button
                              type="button"
                              onClick={() => {
                                setSelectedProjectId(p.id);
                                setActiveTab("tasks");
                              }}
                              className="text-base font-semibold text-[#58a6ff] hover:underline"
                            >
                              {p.name}
                            </button>
                            <span className="inline-flex items-center gap-1 rounded-full border border-[#30363d] px-2 py-0.5 text-[11px] text-[#848d97]">
                              <GitBranchIcon className="h-3 w-3" />
                              {p.status}
                            </span>
                            {selected && (
                              <span className="rounded-full border border-[#1f6feb]/50 bg-[#1f6feb]/15 px-2 py-0.5 text-[11px] text-[#58a6ff]">
                                selected
                              </span>
                            )}
                          </div>
                          {p.repoPath && (
                            <div className="font-mono-data mt-1 truncate text-xs text-[#848d97]">
                              {p.repoPath}
                            </div>
                          )}
                        </div>

                        <div className="flex items-center gap-4 text-xs tabular-nums text-[#848d97]">
                          <span>
                            <strong className="text-[#e6edf3]">
                              {p.counts.active}
                            </strong>{" "}
                            open
                          </span>
                          <span>
                            <strong className="text-[#e6edf3]">
                              {p.counts.delivered}
                            </strong>{" "}
                            done
                          </span>
                          <span>
                            <strong className="text-[#e6edf3]">
                              {p.counts.total}
                            </strong>{" "}
                            total
                          </span>
                        </div>
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>
          </div>
        )}
      </main>
    </div>
  );
}
