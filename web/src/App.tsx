import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  BrandMark,
  CheckCircleIcon,
  ClockIcon,
  GitBranchIcon,
  InboxIcon,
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

type RepoTab = "tasks" | "waves" | "inbox" | "agents" | "activity";
type OpenFilter = "open" | "closed" | "all";
type LaneFilter = "all" | "patch" | "feature";

function TaskStatusIcon({ stage }: { stage: string }) {
  if (stage === "canceled") {
    return <TaskCancelledIcon className="h-4 w-4 shrink-0 text-[#f85149]" />;
  }
  if (stage === "delivered" || stage === "verified") {
    return <TaskDoneIcon className="h-4 w-4 shrink-0 text-[#a371f7]" />;
  }
  if (
    stage === "verifying" ||
    stage === "work_review" ||
    stage === "plan_review"
  ) {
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

interface Route {
  repoSlug: string | null;
  taskRef: string | null;
  tab: RepoTab;
}

function parseLocation(): Route {
  const parts = window.location.pathname
    .split("/")
    .filter(Boolean)
    .map((p) => decodeURIComponent(p));
  if (parts.length === 0) {
    return { repoSlug: null, taskRef: null, tab: "tasks" };
  }
  const repoSlug = parts[0]!;
  const section = parts[1];
  if (!section || section === "tasks") {
    if (parts[2]) {
      return { repoSlug, taskRef: parts[2], tab: "tasks" };
    }
    return { repoSlug, taskRef: null, tab: "tasks" };
  }
  if (
    section === "waves" ||
    section === "inbox" ||
    section === "agents" ||
    section === "activity"
  ) {
    return { repoSlug, taskRef: null, tab: section };
  }
  return { repoSlug, taskRef: null, tab: "tasks" };
}

function routePath(route: Route): string {
  if (!route.repoSlug) return "/";
  const r = encodeURIComponent(route.repoSlug);
  if (route.taskRef) return `/${r}/tasks/${encodeURIComponent(route.taskRef)}`;
  if (route.tab === "tasks") return `/${r}`;
  return `/${r}/${route.tab}`;
}

export function App() {
  const [route, setRoute] = useState<Route>(() => parseLocation());
  const [overview, setOverview] = useState<OverviewResponse | null>(null);
  const [projectDetail, setProjectDetail] =
    useState<ProjectDetailResponse | null>(null);
  const [openFilter, setOpenFilter] = useState<OpenFilter>("open");
  const [laneFilter, setLaneFilter] = useState<LaneFilter>("all");
  const [query, setQuery] = useState("");
  const [repoQuery, setRepoQuery] = useState("");
  const [autoRefresh, setAutoRefresh] = useState(true);
  const [syncing, setSyncing] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const searchRef = useRef<HTMLInputElement>(null);

  const navigate = useCallback((next: Route) => {
    const target = routePath(next);
    if (window.location.pathname !== target) {
      window.history.pushState(null, "", target);
    }
    setRoute(next);
    window.scrollTo({ top: 0 });
  }, []);

  useEffect(() => {
    const onPop = () => setRoute(parseLocation());
    window.addEventListener("popstate", onPop);
    return () => window.removeEventListener("popstate", onPop);
  }, []);

  const loadData = useCallback(async () => {
    setSyncing(true);
    try {
      const ovRes = await fetch("/api/overview");
      if (!ovRes.ok) throw new Error(`Overview HTTP ${ovRes.status}`);
      const ov = (await ovRes.json()) as OverviewResponse;
      setOverview(ov);
      setError(null);

      if (route.repoSlug) {
        const prRes = await fetch(
          `/api/projects/${encodeURIComponent(route.repoSlug)}`,
        );
        if (!prRes.ok) throw new Error(`Repository HTTP ${prRes.status}`);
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
  }, [route.repoSlug]);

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
    const onKey = (e: KeyboardEvent) => {
      if (
        e.key === "/" &&
        !route.taskRef &&
        document.activeElement?.tagName !== "INPUT" &&
        document.activeElement?.tagName !== "TEXTAREA"
      ) {
        e.preventDefault();
        searchRef.current?.focus();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [route.taskRef]);

  const agents = overview?.agents ?? [];
  const sessions = overview?.sessions ?? [];
  const projects = overview?.projects ?? [];

  const selectedOverview = useMemo(
    () =>
      projects.find(
        (p) => p.slug === route.repoSlug || p.id === route.repoSlug,
      ) ?? null,
    [projects, route.repoSlug],
  );

  const filteredRepos = useMemo(() => {
    const q = repoQuery.trim().toLowerCase();
    if (!q) return projects;
    return projects.filter(
      (p) =>
        p.name.toLowerCase().includes(q) ||
        (p.repoPath ?? "").toLowerCase().includes(q) ||
        p.slug.toLowerCase().includes(q),
    );
  }, [projects, repoQuery]);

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
      {
        wave: number;
        status: "done" | "ready" | "blocked";
        unmetNumbers: number[];
      }
    >();
    for (const w of projectDetail?.waves ?? []) {
      for (const item of w.tasks) {
        map.set(item.task.id, {
          wave: w.wave,
          status: item.status,
          unmetNumbers: item.unmetNumbers,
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
        `#${t.number}`.includes(q) ||
        t.stage.toLowerCase().includes(q) ||
        t.goal.toLowerCase().includes(q)
      );
    });
  }, [projectDetail, openFilter, laneFilter, query]);

  const totalOpenTasks = useMemo(
    () => projects.reduce((sum, p) => sum + p.counts.active, 0),
    [projects],
  );
  const activeSessionCount = useMemo(
    () => sessions.filter((s) => s.status === "active").length,
    [sessions],
  );

  const repoSlug = selectedOverview?.slug ?? route.repoSlug;

  return (
    <div className="flex min-h-screen flex-col bg-[#0d1117] text-[#e6edf3]">
      {/* Global Header */}
      <header className="bg-[#010409]">
        <div
          className={`mx-auto flex h-14 max-w-[1280px] items-center justify-between gap-4 px-4 sm:px-6 ${
            route.repoSlug ? "" : "border-b border-[#30363d]"
          }`}
        >
          <div className="flex min-w-0 items-center gap-2.5 text-sm">
            <a
              href="/"
              onClick={(e) => {
                e.preventDefault();
                navigate({ repoSlug: null, taskRef: null, tab: "tasks" });
              }}
              className="flex shrink-0 items-center gap-2 text-[#e6edf3] hover:text-white"
              title="All repositories"
            >
              <BrandMark className="h-6 w-6" />
              <span className="font-semibold tracking-tight">BitDesk</span>
            </a>

            {repoSlug && (
              <>
                <span className="text-[#484f58]">/</span>
                <a
                  href={`/${encodeURIComponent(repoSlug)}`}
                  onClick={(e) => {
                    e.preventDefault();
                    navigate({ repoSlug, taskRef: null, tab: "tasks" });
                  }}
                  className="truncate font-semibold text-[#e6edf3] hover:text-[#58a6ff]"
                >
                  {selectedOverview?.name ?? repoSlug}
                </a>
                {selectedOverview && (
                  <span className="hidden items-center gap-1 rounded-full border border-[#30363d] px-2 py-0.5 text-[11px] font-medium text-[#848d97] sm:inline-flex">
                    <GitBranchIcon className="h-3 w-3" />
                    {selectedOverview.status}
                  </span>
                )}
              </>
            )}
          </div>

          <div className="flex shrink-0 items-center gap-2">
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
              <RefreshIcon
                className={`h-3.5 w-3.5 ${syncing ? "animate-spin" : ""}`}
              />
              <span className="hidden sm:inline">Refresh</span>
            </button>
          </div>
        </div>

        {/* Repo-Scoped Tabs */}
        {repoSlug && (
          <div className="border-b border-[#30363d]">
            <nav
              className="mx-auto flex max-w-[1280px] gap-1 overflow-x-auto px-4 sm:px-6"
              aria-label="Repository sections"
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
                    key: "inbox",
                    label: "Inboxes",
                    icon: <InboxIcon className="h-4 w-4" />,
                    count: projectDetail?.unreadCount ?? 0,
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
                    count: projectDetail?.events.length ?? 0,
                  },
                ] as const
              ).map((tab) => {
                const active = !route.taskRef && route.tab === tab.key;
                const href = routePath({
                  repoSlug,
                  taskRef: null,
                  tab: tab.key,
                });
                return (
                  <a
                    key={tab.key}
                    href={href}
                    onClick={(e) => {
                      e.preventDefault();
                      navigate({ repoSlug, taskRef: null, tab: tab.key });
                    }}
                    className={`inline-flex shrink-0 items-center gap-2 border-b-2 px-3 py-2.5 text-sm font-medium transition-colors ${
                      active
                        ? "border-[#f78166] text-[#e6edf3]"
                        : "border-transparent text-[#848d97] hover:border-[#30363d] hover:text-[#e6edf3]"
                    }`}
                  >
                    <span
                      className={active ? "text-[#e6edf3]" : "text-[#848d97]"}
                    >
                      {tab.icon}
                    </span>
                    {tab.label}
                    <span className="rounded-full bg-[#21262d] px-2 py-0.5 text-xs font-medium tabular-nums text-[#c9d1d9]">
                      {tab.count}
                    </span>
                  </a>
                );
              })}
            </nav>
          </div>
        )}
      </header>

      {error && (
        <div className="mx-auto mt-4 w-full max-w-[1280px] px-4 sm:px-6">
          <div className="rounded-md border border-[#f85149]/40 bg-[#f85149]/10 px-4 py-2.5 text-sm text-[#ff7b72]">
            {error}
          </div>
        </div>
      )}

      <main className="flex-1">
        {!repoSlug ? (
          /* HOME: All Tracked Repositories */
          <div className="mx-auto max-w-[1280px] px-4 py-6 sm:px-6">
            <div className="mb-6 flex flex-wrap items-end justify-between gap-4 border-b border-[#21262d] pb-5">
              <div>
                <h1 className="text-2xl font-semibold tracking-tight text-[#e6edf3]">
                  Repositories
                </h1>
                <p className="mt-1 text-sm text-[#848d97]">
                  Every Git repository registered with BitDesk on this machine.
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-5 text-xs text-[#848d97]">
                <span>
                  <strong className="text-sm font-semibold tabular-nums text-[#e6edf3]">
                    {projects.length}
                  </strong>{" "}
                  repos
                </span>
                <span>
                  <strong className="text-sm font-semibold tabular-nums text-[#e6edf3]">
                    {totalOpenTasks}
                  </strong>{" "}
                  open tasks
                </span>
                <span>
                  <strong className="text-sm font-semibold tabular-nums text-[#e6edf3]">
                    {overview?.unreadTotal ?? 0}
                  </strong>{" "}
                  unread
                </span>
                <span>
                  <strong className="text-sm font-semibold tabular-nums text-[#e6edf3]">
                    {activeSessionCount}
                  </strong>{" "}
                  sessions
                </span>
              </div>
            </div>

            <div className="grid gap-8 lg:grid-cols-[minmax(0,1fr)_320px]">
              <div>
                <div className="relative mb-4">
                  <SearchIcon className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-[#6e7681]" />
                  <input
                    ref={searchRef}
                    type="search"
                    value={repoQuery}
                    onChange={(e) => setRepoQuery(e.target.value)}
                    placeholder="Find a repository... (press /)"
                    className="gh-input w-full pl-9"
                  />
                </div>

                <div className="overflow-hidden rounded-md border border-[#30363d]">
                  {!overview ? (
                    <div className="p-6 text-sm text-[#848d97]">
                      Loading repositories...
                    </div>
                  ) : filteredRepos.length === 0 ? (
                    <div className="px-6 py-12 text-center">
                      <RepoIcon className="mx-auto mb-3 h-8 w-8 text-[#6e7681]" />
                      <h2 className="text-base font-semibold text-[#e6edf3]">
                        No repositories found
                      </h2>
                      <p className="mt-1 text-sm text-[#848d97]">
                        Run{" "}
                        <code className="font-mono-data rounded bg-[#161b22] px-1.5 py-0.5 text-xs text-[#e6edf3]">
                          bk start
                        </code>{" "}
                        inside any Git repo to track it here.
                      </p>
                    </div>
                  ) : (
                    <ul className="divide-y divide-[#21262d]">
                      {filteredRepos.map((p) => (
                        <li
                          key={p.id}
                          className="px-4 py-4 transition-colors hover:bg-[#161b22]"
                        >
                          <div className="flex flex-wrap items-start justify-between gap-3">
                            <div className="min-w-0">
                              <div className="flex flex-wrap items-center gap-2">
                                <RepoIcon className="h-4 w-4 shrink-0 text-[#848d97]" />
                                <a
                                  href={`/${encodeURIComponent(p.slug)}`}
                                  onClick={(e) => {
                                    e.preventDefault();
                                    navigate({
                                      repoSlug: p.slug,
                                      taskRef: null,
                                      tab: "tasks",
                                    });
                                  }}
                                  className="text-base font-semibold text-[#58a6ff] hover:underline"
                                >
                                  {p.name}
                                </a>
                                <span className="rounded-full border border-[#30363d] px-2 py-0.5 text-[11px] font-medium text-[#848d97]">
                                  {p.status}
                                </span>
                              </div>
                              {p.repoPath && (
                                <div className="font-mono-data mt-1 truncate text-xs text-[#848d97]">
                                  {p.repoPath}
                                </div>
                              )}
                            </div>
                            <span className="tabular-nums text-xs text-[#6e7681]">
                              updated {relativeTime(p.updated_at)}
                            </span>
                          </div>

                          <div className="mt-3 flex flex-wrap items-center gap-4 text-xs text-[#848d97]">
                            <a
                              href={`/${encodeURIComponent(p.slug)}`}
                              onClick={(e) => {
                                e.preventDefault();
                                navigate({
                                  repoSlug: p.slug,
                                  taskRef: null,
                                  tab: "tasks",
                                });
                              }}
                              className="inline-flex items-center gap-1.5 hover:text-[#e6edf3]"
                            >
                              <TaskOpenIcon className="h-3.5 w-3.5 text-[#3fb950]" />
                              <strong className="tabular-nums text-[#e6edf3]">
                                {p.counts.active}
                              </strong>{" "}
                              open
                            </a>
                            <a
                              href={`/${encodeURIComponent(p.slug)}`}
                              onClick={(e) => {
                                e.preventDefault();
                                navigate({
                                  repoSlug: p.slug,
                                  taskRef: null,
                                  tab: "tasks",
                                });
                              }}
                              className="inline-flex items-center gap-1.5 hover:text-[#e6edf3]"
                            >
                              <TaskDoneIcon className="h-3.5 w-3.5 text-[#a371f7]" />
                              <strong className="tabular-nums text-[#e6edf3]">
                                {p.counts.delivered + p.counts.verified}
                              </strong>{" "}
                              done
                            </a>
                            <a
                              href={`/${encodeURIComponent(p.slug)}/inbox`}
                              onClick={(e) => {
                                e.preventDefault();
                                navigate({
                                  repoSlug: p.slug,
                                  taskRef: null,
                                  tab: "inbox",
                                });
                              }}
                              className="inline-flex items-center gap-1.5 hover:text-[#e6edf3]"
                            >
                              <InboxIcon
                                className={`h-3.5 w-3.5 ${
                                  p.unreadCount > 0
                                    ? "text-[#d29922]"
                                    : "text-[#6e7681]"
                                }`}
                              />
                              <strong className="tabular-nums text-[#e6edf3]">
                                {p.unreadCount}
                              </strong>{" "}
                              unread
                            </a>
                            <a
                              href={`/${encodeURIComponent(p.slug)}/agents`}
                              onClick={(e) => {
                                e.preventDefault();
                                navigate({
                                  repoSlug: p.slug,
                                  taskRef: null,
                                  tab: "agents",
                                });
                              }}
                              className="inline-flex items-center gap-1.5 hover:text-[#e6edf3]"
                            >
                              <PeopleIcon className="h-3.5 w-3.5 text-[#848d97]" />
                              <strong className="tabular-nums text-[#e6edf3]">
                                {p.assignedSessions}
                              </strong>{" "}
                              assigned
                            </a>
                          </div>
                        </li>
                      ))}
                    </ul>
                  )}
                </div>
              </div>

              <aside>
                <div className="overflow-hidden rounded-md border border-[#30363d]">
                  <div className="border-b border-[#30363d] bg-[#161b22] px-3.5 py-2 text-xs font-semibold text-[#e6edf3]">
                    Recent activity
                  </div>
                  <ul className="divide-y divide-[#21262d]">
                    {(overview?.recentEvents ?? []).slice(0, 10).map((ev) => (
                      <li key={ev.seq} className="px-3.5 py-2.5 text-xs">
                        <div className="text-[#c9d1d9]">
                          <strong className="font-semibold text-[#e6edf3]">
                            {sessionDisplayName(
                              ev.actor_session_id,
                              sessions,
                              agents,
                            )}
                          </strong>{" "}
                          {humanEvent(ev.type)}
                        </div>
                        <div className="mt-0.5 tabular-nums text-[11px] text-[#6e7681]">
                          {ev.project_slug && ev.task_number ? (
                            <a
                              href={`/${encodeURIComponent(ev.project_slug)}/tasks/${ev.task_number}`}
                              onClick={(e) => {
                                e.preventDefault();
                                navigate({
                                  repoSlug: ev.project_slug,
                                  taskRef: String(ev.task_number),
                                  tab: "tasks",
                                });
                              }}
                              className="text-[#58a6ff] hover:underline"
                            >
                              {ev.project_slug}#{ev.task_number}
                            </a>
                          ) : null}
                          {ev.project_slug && ev.task_number ? " · " : ""}
                          {relativeTime(ev.created_at)}
                        </div>
                      </li>
                    ))}
                  </ul>
                </div>
              </aside>
            </div>
          </div>
        ) : route.taskRef ? (
          <TaskDetail
            projectSlug={repoSlug}
            taskRef={route.taskRef}
            project={selectedOverview}
            agents={agents}
            sessions={sessions}
            onBack={() => navigate({ repoSlug, taskRef: null, tab: "tasks" })}
            onSelectTask={(num) =>
              navigate({ repoSlug, taskRef: String(num), tab: "tasks" })
            }
          />
        ) : route.tab === "tasks" ? (
          <div className="mx-auto max-w-[1280px] px-4 py-6 sm:px-6">
            <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
              <div className="relative min-w-[240px] max-w-xl flex-1">
                <SearchIcon className="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-[#6e7681]" />
                <input
                  ref={searchRef}
                  type="search"
                  value={query}
                  onChange={(e) => setQuery(e.target.value)}
                  placeholder="Filter tasks by title, stage, or #number (press /)"
                  className="gh-input w-full pl-9"
                />
              </div>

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

              {filteredTasks.length === 0 ? (
                <div className="px-6 py-12 text-center text-sm text-[#848d97]">
                  No tasks match the current filter.
                </div>
              ) : (
                <ul className="divide-y divide-[#21262d]">
                  {filteredTasks.map((task) => {
                    const roles = assignmentsByTask.get(task.id) ?? [];
                    const waveInfo = waveMetaByTask.get(task.id);
                    const href = `/${encodeURIComponent(repoSlug)}/tasks/${task.number}`;
                    return (
                      <li
                        key={task.id}
                        className="flex items-start justify-between gap-4 px-4 py-3 transition-colors hover:bg-[#161b22]"
                      >
                        <div className="flex min-w-0 flex-1 items-start gap-2.5">
                          <div className="mt-0.5">
                            <TaskStatusIcon stage={task.stage} />
                          </div>
                          <div className="min-w-0 flex-1">
                            <div className="flex flex-wrap items-center gap-2">
                              <a
                                href={href}
                                onClick={(e) => {
                                  e.preventDefault();
                                  navigate({
                                    repoSlug,
                                    taskRef: String(task.number),
                                    tab: "tasks",
                                  });
                                }}
                                className="text-left text-[15px] font-semibold text-[#e6edf3] hover:text-[#58a6ff]"
                              >
                                {task.title}
                              </a>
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
                                #{task.number}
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
                              {waveInfo && waveInfo.unmetNumbers.length > 0 && (
                                <span className="text-[#e3b341]">
                                  blocked by{" "}
                                  {waveInfo.unmetNumbers
                                    .map((n) => `#${n}`)
                                    .join(", ")}
                                </span>
                              )}
                            </div>
                          </div>
                        </div>

                        <div className="hidden shrink-0 pt-0.5 text-xs tabular-nums text-[#6e7681] sm:block">
                          v{task.version}
                        </div>
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>
          </div>
        ) : route.tab === "waves" ? (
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
            {(projectDetail?.waves ?? []).map((wave) => {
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
                          <a
                            href={`/${encodeURIComponent(repoSlug)}/tasks/${item.task.number}`}
                            onClick={(e) => {
                              e.preventDefault();
                              navigate({
                                repoSlug,
                                taskRef: String(item.task.number),
                                tab: "tasks",
                              });
                            }}
                            className="truncate text-sm font-semibold text-[#e6edf3] hover:text-[#58a6ff]"
                          >
                            {item.task.title}
                          </a>
                          <span className="font-mono-data text-xs text-[#6e7681]">
                            #{item.task.number}
                          </span>
                          <span
                            className={`inline-flex items-center rounded-full border px-2 py-0.5 text-[11px] font-medium ${labelStyle(item.task.stage)}`}
                          >
                            {humanStage(item.task.stage)}
                          </span>
                        </div>
                        <div className="text-xs">
                          {item.unmetNumbers.length > 0 ? (
                            <span className="text-[#e3b341]">
                              waiting on{" "}
                              {item.unmetNumbers.map((n) => `#${n}`).join(", ")}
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
            })}
          </div>
        ) : route.tab === "inbox" ? (
          <div className="mx-auto max-w-[1280px] px-4 py-6 sm:px-6">
            <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
              <div>
                <h1 className="text-xl font-semibold text-[#e6edf3]">
                  Repository inboxes
                </h1>
                <p className="mt-0.5 text-sm text-[#848d97]">
                  Messages exchanged between sessions for{" "}
                  {selectedOverview?.name ?? repoSlug}.
                </p>
              </div>
              <span className="tabular-nums text-xs text-[#848d97]">
                {projectDetail?.unreadCount ?? 0} unread
              </span>
            </div>

            <div className="overflow-hidden rounded-md border border-[#30363d]">
              {!projectDetail || projectDetail.messages.length === 0 ? (
                <div className="px-6 py-12 text-center text-sm text-[#848d97]">
                  No messages yet in this repository.
                </div>
              ) : (
                <ul className="divide-y divide-[#21262d]">
                  {projectDetail.messages.map((m) => {
                    const isPending = m.deliveries.some(
                      (d) => d.status === "pending",
                    );
                    return (
                      <li
                        key={m.id}
                        className={`px-4 py-3.5 ${
                          isPending ? "bg-[#161b22]/70" : ""
                        }`}
                      >
                        <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                          <div className="flex flex-wrap items-center gap-2">
                            <InboxIcon
                              className={`h-4 w-4 ${
                                isPending ? "text-[#d29922]" : "text-[#6e7681]"
                              }`}
                            />
                            <strong className="font-semibold text-[#e6edf3]">
                              {sessionDisplayName(
                                m.sender_session_id,
                                sessions,
                                agents,
                              )}
                            </strong>
                            <span className="text-[#6e7681]">to</span>
                            <strong className="font-medium text-[#c9d1d9]">
                              {m.deliveries
                                .map((d) =>
                                  sessionDisplayName(
                                    d.target_session_id,
                                    sessions,
                                    agents,
                                  ),
                                )
                                .join(", ")}
                            </strong>
                            {m.task_number && (
                              <a
                                href={`/${encodeURIComponent(repoSlug)}/tasks/${m.task_number}`}
                                onClick={(e) => {
                                  e.preventDefault();
                                  navigate({
                                    repoSlug,
                                    taskRef: String(m.task_number),
                                    tab: "tasks",
                                  });
                                }}
                                className="font-mono-data text-[#58a6ff] hover:underline"
                              >
                                #{m.task_number}
                              </a>
                            )}
                            <span
                              className={`rounded-full border px-2 py-0.5 text-[11px] font-medium ${
                                isPending
                                  ? "border-[#d29922]/50 bg-[#d29922]/15 text-[#e3b341]"
                                  : "border-[#30363d] bg-[#21262d] text-[#848d97]"
                              }`}
                            >
                              {isPending ? "unread" : "acked"}
                            </span>
                          </div>
                          <span
                            className="tabular-nums text-[#6e7681]"
                            title={exactTime(m.created_at)}
                          >
                            {relativeTime(m.created_at)}
                          </span>
                        </div>
                        <p className="mt-2 max-w-[85ch] whitespace-pre-wrap text-sm text-[#e6edf3]">
                          {m.body}
                        </p>
                      </li>
                    );
                  })}
                </ul>
              )}
            </div>
          </div>
        ) : route.tab === "agents" ? (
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
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </section>

            <section className="overflow-hidden rounded-md border border-[#30363d]">
              <div className="border-b border-[#30363d] bg-[#161b22] px-4 py-2.5 text-sm font-semibold text-[#e6edf3]">
                Active sessions ({sessions.length})
              </div>
              <div className="overflow-x-auto">
                <table className="w-full text-left text-sm">
                  <thead>
                    <tr className="border-b border-[#21262d] text-xs font-medium text-[#848d97]">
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
                          <td className="px-4 py-2.5 font-medium text-[#e6edf3]">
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
        ) : (
          <div className="mx-auto max-w-[1280px] px-4 py-6 sm:px-6">
            <h1 className="mb-4 text-xl font-semibold text-[#e6edf3]">
              Repository activity
            </h1>
            <div className="overflow-hidden rounded-md border border-[#30363d]">
              {!projectDetail || projectDetail.events.length === 0 ? (
                <div className="px-6 py-10 text-center text-sm text-[#848d97]">
                  No activity recorded yet.
                </div>
              ) : (
                <ul className="divide-y divide-[#21262d]">
                  {projectDetail.events.map((ev) => (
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
                        {ev.task_number && (
                          <a
                            href={`/${encodeURIComponent(repoSlug)}/tasks/${ev.task_number}`}
                            onClick={(e) => {
                              e.preventDefault();
                              navigate({
                                repoSlug,
                                taskRef: String(ev.task_number),
                                tab: "tasks",
                              });
                            }}
                            className="font-mono-data text-xs text-[#58a6ff] hover:underline"
                          >
                            #{ev.task_number}
                          </a>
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
        )}
      </main>
    </div>
  );
}
