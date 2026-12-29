import { useEffect, useState } from "react";
import {
  AlertIcon,
  CheckCircleIcon,
  ChecklistIcon,
  ChevronLeftIcon,
  ClockIcon,
  CopyIcon,
  FileDiffIcon,
  GitBranchIcon,
  GitCommitIcon,
  InboxIcon,
  PulseIcon,
  RepoIcon,
  TaskCancelledIcon,
  TaskDoneIcon,
  TaskOpenIcon,
  TerminalIcon,
  XCircleIcon,
} from "./Icons.tsx";
import {
  exactTime,
  humanEvent,
  humanStage,
  isClosedStage,
  labelStyle,
  parseArgv,
  relativeTime,
  shortId,
} from "./format.ts";
import type {
  AgentRow,
  EvidenceResponse,
  ProjectOverview,
  SessionRow,
  TaskDetailResponse,
} from "./types.ts";

interface TaskDetailProps {
  projectSlug: string;
  taskRef: string;
  project: ProjectOverview | null;
  agents: AgentRow[];
  sessions: SessionRow[];
  onBack: () => void;
  onSelectTask: (taskNumber: number) => void;
}

type DetailTab = "overview" | "checks" | "artifacts";

function stageCliHint(stage: string): string {
  switch (stage) {
    case "draft":
      return "bk lead finish";
    case "researching":
      return 'bk explore add --file notes.md && bk explore finish --summary "..."';
    case "planning":
      return 'bk plan add --file plan.md && bk plan finish --summary "..."';
    case "plan_review":
    case "work_review":
      return 'bk review finish --approve --note "..."';
    case "building":
    case "verifying":
      return 'bk build finish --summary "..."';
    case "verified":
      return 'bk lead finish --kind merge --ref main --note "..."';
    default:
      return "bk status";
  }
}

function StatusPill({ stage, paused }: { stage: string; paused: number }) {
  if (stage === "canceled") {
    return (
      <span className="inline-flex items-center gap-1.5 rounded-full bg-[#da3633] px-3 py-1 text-xs font-semibold text-white">
        <TaskCancelledIcon className="h-3.5 w-3.5" />
        Canceled
      </span>
    );
  }
  if (stage === "delivered" || stage === "verified") {
    return (
      <span className="inline-flex items-center gap-1.5 rounded-full bg-[#8957e5] px-3 py-1 text-xs font-semibold text-white">
        <TaskDoneIcon className="h-3.5 w-3.5" />
        {stage === "delivered" ? "Delivered" : "Verified"}
      </span>
    );
  }
  if (paused) {
    return (
      <span className="inline-flex items-center gap-1.5 rounded-full bg-[#9e6a03] px-3 py-1 text-xs font-semibold text-white">
        <ClockIcon className="h-3.5 w-3.5" />
        Paused
      </span>
    );
  }
  return (
    <span className="inline-flex items-center gap-1.5 rounded-full bg-[#238636] px-3 py-1 text-xs font-semibold text-white">
      <TaskOpenIcon className="h-3.5 w-3.5" />
      Open
    </span>
  );
}

function sessionLabel(
  sessionId: string,
  sessions: SessionRow[],
  agents: AgentRow[],
): string {
  const s = sessions.find((row) => row.id === sessionId);
  if (!s) return shortId(sessionId);
  const a = agents.find((row) => row.id === s.agent_id);
  return a ? a.display_name : shortId(sessionId);
}

export function TaskDetail({
  projectSlug,
  taskRef,
  project,
  agents,
  sessions,
  onBack,
  onSelectTask,
}: TaskDetailProps) {
  const [data, setData] = useState<TaskDetailResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [tab, setTab] = useState<DetailTab>("overview");
  const [copied, setCopied] = useState(false);
  const [openLog, setOpenLog] = useState<{
    sha: string;
    label: string;
  } | null>(null);
  const [evidenceMap, setEvidenceMap] = useState<
    Record<string, EvidenceResponse>
  >({});
  const [evidenceError, setEvidenceError] = useState<string | null>(null);

  useEffect(() => {
    let cancelled = false;
    setError(null);
    setData(null);
    setOpenLog(null);
    setTab("overview");
    fetch(
      `/api/projects/${encodeURIComponent(projectSlug)}/tasks/${encodeURIComponent(taskRef)}`,
    )
      .then(async (res) => {
        if (!res.ok) {
          const body = (await res.json().catch(() => ({}))) as {
            error?: string;
            message?: string;
          };
          throw new Error(body.message ?? body.error ?? `HTTP ${res.status}`);
        }
        return (await res.json()) as TaskDetailResponse;
      })
      .then((json) => {
        if (!cancelled) setData(json);
      })
      .catch((err: unknown) => {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : "Failed to load task");
        }
      });
    return () => {
      cancelled = true;
    };
  }, [projectSlug, taskRef]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") onBack();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onBack]);

  const toggleEvidence = (sha: string, label: string) => {
    if (openLog?.sha === sha && openLog.label === label) {
      setOpenLog(null);
      return;
    }
    setOpenLog({ sha, label });
    if (evidenceMap[sha]) return;
    setEvidenceError(null);
    fetch(`/api/evidence/${encodeURIComponent(sha)}?lines=150`)
      .then(async (res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return (await res.json()) as EvidenceResponse;
      })
      .then((json) => {
        setEvidenceMap((prev) => ({ ...prev, [sha]: json }));
      })
      .catch((err: unknown) => {
        setEvidenceError(
          err instanceof Error ? err.message : "Could not load check output",
        );
      });
  };

  const copyId = async (value: string) => {
    try {
      await navigator.clipboard.writeText(value);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1400);
    } catch {
      // clipboard unavailable
    }
  };

  if (error) {
    return (
      <div className="mx-auto max-w-[1280px] px-4 py-8 sm:px-6">
        <button type="button" onClick={onBack} className="gh-btn mb-4">
          <ChevronLeftIcon />
          Back to tasks
        </button>
        <div className="rounded-md border border-[#f85149]/40 bg-[#f85149]/10 p-4 text-sm text-[#ff7b72]">
          {error}
        </div>
      </div>
    );
  }

  if (!data) {
    return (
      <div className="mx-auto max-w-[1280px] px-4 py-8 sm:px-6">
        <div className="mb-4 h-7 w-28 animate-pulse rounded-md bg-[#161b22]" />
        <div className="mb-3 h-8 w-2/3 animate-pulse rounded-md bg-[#161b22]" />
        <div className="h-5 w-1/3 animate-pulse rounded-md bg-[#161b22]" />
      </div>
    );
  }

  const activeRoles = data.assignments.filter(
    (a) => a.status === "active" || a.status === "offered",
  );
  const contractReqs = data.contract?.reqs ?? [];
  const contractChecks = data.contract?.checks ?? [];
  const contractVersion =
    data.contract?.contract.revision ??
    data.contract?.contract.draft_version ??
    1;
  const unresolvedFindings = data.findings.filter((f) => !f.resolution);

  return (
    <div className="mx-auto max-w-[1280px] px-4 py-6 sm:px-6">
      <div className="mb-4">
        <button
          type="button"
          onClick={onBack}
          className="inline-flex items-center gap-1 text-xs font-medium text-[#848d97] hover:text-[#58a6ff]"
        >
          <ChevronLeftIcon className="h-3.5 w-3.5" />
          Back to {project?.name ?? "tasks"}
        </button>
      </div>

      {/* Header */}
      <div className="border-b border-[#21262d] pb-4">
        <div className="flex flex-wrap items-start justify-between gap-3">
          <h1 className="min-w-0 break-words text-[26px] font-semibold leading-tight tracking-tight text-[#e6edf3]">
            {data.task.title}{" "}
            <span className="font-light text-[#848d97]">
              #{data.task.number}
            </span>
          </h1>
          <button
            type="button"
            onClick={() => void copyId(data.task.id)}
            className="gh-btn shrink-0"
            title={data.task.id}
          >
            <CopyIcon />
            {copied ? "Copied ID" : "Copy ID"}
          </button>
        </div>

        <div className="mt-3 flex flex-wrap items-center gap-2.5 text-sm text-[#848d97]">
          <StatusPill stage={data.task.stage} paused={data.task.paused} />
          <span>
            <strong className="font-semibold text-[#e6edf3]">
              {data.task.lane} lane
            </strong>{" "}
            in stage{" "}
            <span
              className={`inline-flex items-center rounded-full border px-2 py-0.5 text-xs font-medium ${labelStyle(data.task.stage)}`}
            >
              {humanStage(data.task.stage)}
            </span>
          </span>
          <span className="text-[#30363d]">|</span>
          <span className="tabular-nums text-xs">rev v{data.task.version}</span>
          <span className="text-[#30363d]">|</span>
          <span className="text-xs" title={exactTime(data.task.updated_at)}>
            updated {relativeTime(data.task.updated_at)}
          </span>
        </div>
      </div>

      {/* Sub-tabs */}
      <nav
        className="mt-4 flex gap-1 overflow-x-auto border-b border-[#30363d]"
        aria-label="Task sections"
      >
        {(
          [
            {
              key: "overview",
              label: "Overview",
              icon: <ChecklistIcon className="h-4 w-4" />,
              count: contractReqs.length,
            },
            {
              key: "checks",
              label: "Checks",
              icon: <TerminalIcon className="h-4 w-4" />,
              count: data.checkRuns.length,
            },
            {
              key: "artifacts",
              label: "Artifacts & Reviews",
              icon: <FileDiffIcon className="h-4 w-4" />,
              count: data.artifacts.length + data.reviews.length,
            },
          ] as const
        ).map((item) => {
          const active = tab === item.key;
          return (
            <button
              key={item.key}
              type="button"
              onClick={() => setTab(item.key)}
              className={`inline-flex shrink-0 items-center gap-2 border-b-2 px-3 py-2 text-sm font-medium transition-colors ${
                active
                  ? "border-[#f78166] text-[#e6edf3]"
                  : "border-transparent text-[#848d97] hover:border-[#30363d] hover:text-[#e6edf3]"
              }`}
            >
              <span className={active ? "text-[#e6edf3]" : "text-[#848d97]"}>
                {item.icon}
              </span>
              {item.label}
              <span className="rounded-full bg-[#21262d] px-2 py-0.5 text-xs font-medium tabular-nums text-[#c9d1d9]">
                {item.count}
              </span>
            </button>
          );
        })}
      </nav>

      {/* Main Column + Sidebar */}
      <div className="mt-6 grid gap-8 lg:grid-cols-[minmax(0,1fr)_280px]">
        <div className="min-w-0 space-y-6">
          {tab === "overview" && (
            <>
              <div className="overflow-hidden rounded-md border border-[#30363d]">
                <div className="flex items-center justify-between border-b border-[#30363d] bg-[#161b22] px-4 py-2 text-xs text-[#848d97]">
                  <div>
                    <strong className="font-semibold text-[#e6edf3]">
                      Task specification
                    </strong>{" "}
                    opened {relativeTime(data.task.created_at)}
                  </div>
                  <span className="font-mono-data text-[11px] text-[#6e7681]">
                    {data.task.id}
                  </span>
                </div>
                <div className="bg-[#0d1117] px-4 py-4">
                  <p className="max-w-[75ch] whitespace-pre-wrap text-sm leading-relaxed text-[#e6edf3]">
                    {data.task.goal}
                  </p>
                </div>
              </div>

              <section className="overflow-hidden rounded-md border border-[#30363d]">
                <div className="flex items-center justify-between border-b border-[#30363d] bg-[#161b22] px-4 py-2.5">
                  <h2 className="text-sm font-semibold text-[#e6edf3]">
                    Contract requirements
                  </h2>
                  {data.contract ? (
                    <span className="rounded-full border border-[#30363d] bg-[#0d1117] px-2.5 py-0.5 text-xs text-[#c9d1d9]">
                      {data.contract.mode} v{contractVersion}
                    </span>
                  ) : (
                    <span className="text-xs text-[#848d97]">Not started</span>
                  )}
                </div>
                {!data.contract || contractReqs.length === 0 ? (
                  <div className="px-4 py-6 text-center text-sm text-[#848d97]">
                    No contract requirements defined yet.
                  </div>
                ) : (
                  <ul className="divide-y divide-[#21262d]">
                    {contractReqs.map((req) => (
                      <li
                        key={req.id}
                        className="flex items-start gap-3 px-4 py-3"
                      >
                        <CheckCircleIcon className="mt-0.5 h-4 w-4 shrink-0 text-[#3fb950]" />
                        <div className="min-w-0 flex-1">
                          <div className="flex flex-wrap items-center gap-2">
                            <span className="font-mono-data text-xs font-semibold text-[#58a6ff]">
                              {req.req_key}
                            </span>
                            <span className="text-sm font-medium text-[#e6edf3]">
                              {req.title}
                            </span>
                            {req.mandatory === 0 && (
                              <span className="rounded-full border border-[#30363d] px-2 py-0.5 text-[11px] text-[#848d97]">
                                optional
                              </span>
                            )}
                          </div>
                          <p className="mt-1 text-xs leading-relaxed text-[#848d97]">
                            {req.detail}
                          </p>
                        </div>
                      </li>
                    ))}
                  </ul>
                )}
              </section>

              {data.findings.length > 0 && (
                <section className="overflow-hidden rounded-md border border-[#30363d]">
                  <div className="flex items-center justify-between border-b border-[#30363d] bg-[#161b22] px-4 py-2.5">
                    <h2 className="text-sm font-semibold text-[#e6edf3]">
                      Review findings
                    </h2>
                    <span className="text-xs text-[#848d97]">
                      {unresolvedFindings.length} open of {data.findings.length}
                    </span>
                  </div>
                  <ul className="divide-y divide-[#21262d]">
                    {data.findings.map((f) => (
                      <li key={f.id} className="px-4 py-3">
                        <div className="flex flex-wrap items-center gap-2">
                          <AlertIcon
                            className={`h-4 w-4 ${
                              f.resolution
                                ? "text-[#3fb950]"
                                : f.severity === "blocker"
                                  ? "text-[#f85149]"
                                  : "text-[#d29922]"
                            }`}
                          />
                          <span className="font-mono-data text-xs text-[#848d97]">
                            {shortId(f.id)}
                          </span>
                          <span
                            className={`rounded-full border px-2 py-0.5 text-[11px] font-medium ${
                              f.severity === "blocker"
                                ? "border-[#f85149]/50 bg-[#f85149]/15 text-[#ff7b72]"
                                : f.severity === "major"
                                  ? "border-[#d29922]/50 bg-[#d29922]/15 text-[#e3b341]"
                                  : "border-[#30363d] bg-[#21262d] text-[#c9d1d9]"
                            }`}
                          >
                            {f.severity}
                          </span>
                          {f.requirement_key && (
                            <span className="font-mono-data text-[11px] text-[#58a6ff]">
                              {f.requirement_key}
                            </span>
                          )}
                          <span className="text-xs text-[#848d97]">
                            {f.resolution ? "resolved" : "open"}
                          </span>
                        </div>
                        <p className="mt-1.5 text-sm text-[#e6edf3]">
                          {f.description}
                        </p>
                        {f.resolution && (
                          <p className="mt-1 text-xs text-[#848d97]">
                            Resolved as{" "}
                            <strong className="text-[#e6edf3]">
                              {f.resolution}
                            </strong>
                            : {f.resolution_note}
                          </p>
                        )}
                      </li>
                    ))}
                  </ul>
                </section>
              )}

              {data.messages.length > 0 && (
                <section className="overflow-hidden rounded-md border border-[#30363d]">
                  <div className="flex items-center justify-between border-b border-[#30363d] bg-[#161b22] px-4 py-2.5">
                    <h2 className="inline-flex items-center gap-2 text-sm font-semibold text-[#e6edf3]">
                      <InboxIcon className="h-4 w-4 text-[#848d97]" />
                      Messages ({data.messages.length})
                    </h2>
                  </div>
                  <ul className="divide-y divide-[#21262d]">
                    {data.messages.map((m) => (
                      <li key={m.id} className="px-4 py-3">
                        <div className="flex flex-wrap items-center justify-between gap-2 text-xs text-[#848d97]">
                          <div className="flex flex-wrap items-center gap-2">
                            <strong className="font-semibold text-[#e6edf3]">
                              {sessionLabel(
                                m.sender_session_id,
                                sessions,
                                agents,
                              )}
                            </strong>
                            <span>to</span>
                            <strong className="font-medium text-[#c9d1d9]">
                              {m.deliveries
                                .map((d) =>
                                  sessionLabel(
                                    d.target_session_id,
                                    sessions,
                                    agents,
                                  ),
                                )
                                .join(", ")}
                            </strong>
                            <span className="rounded-full border border-[#30363d] bg-[#21262d] px-2 py-0.5 text-[11px]">
                              {m.deliveries.some((d) => d.status === "pending")
                                ? "unread"
                                : "acked"}
                            </span>
                          </div>
                          <span className="tabular-nums text-[#6e7681]">
                            {relativeTime(m.created_at)}
                          </span>
                        </div>
                        <p className="mt-1.5 whitespace-pre-wrap text-sm text-[#e6edf3]">
                          {m.body}
                        </p>
                      </li>
                    ))}
                  </ul>
                </section>
              )}

              <section className="pt-2">
                <h2 className="mb-3 text-sm font-semibold text-[#e6edf3]">
                  Timeline
                </h2>
                <ol className="relative ml-3 border-l-2 border-[#21262d] pl-6">
                  {data.events.map((ev) => (
                    <li key={ev.seq} className="relative pb-4 last:pb-0">
                      <span className="absolute -left-[33px] top-0.5 flex h-5 w-5 items-center justify-center rounded-full border border-[#30363d] bg-[#161b22] text-[#848d97]">
                        <PulseIcon className="h-3 w-3" />
                      </span>
                      <div className="flex flex-wrap items-baseline justify-between gap-2 text-xs">
                        <div className="text-[#848d97]">
                          <strong className="font-semibold text-[#e6edf3]">
                            {sessionLabel(
                              ev.actor_session_id,
                              sessions,
                              agents,
                            )}
                          </strong>{" "}
                          {humanEvent(ev.type)}
                        </div>
                        <span
                          className="tabular-nums text-[#6e7681]"
                          title={exactTime(ev.created_at)}
                        >
                          {relativeTime(ev.created_at)}
                        </span>
                      </div>
                    </li>
                  ))}
                </ol>
              </section>
            </>
          )}

          {tab === "checks" && (
            <div className="space-y-6">
              <section className="overflow-hidden rounded-md border border-[#30363d]">
                <div className="border-b border-[#30363d] bg-[#161b22] px-4 py-2.5 text-sm font-semibold text-[#e6edf3]">
                  Configured checks
                </div>
                {!data.contract || contractChecks.length === 0 ? (
                  <div className="px-4 py-6 text-center text-sm text-[#848d97]">
                    No acceptance checks configured.
                  </div>
                ) : (
                  <ul className="divide-y divide-[#21262d]">
                    {contractChecks.map((chk) => (
                      <li key={chk.id} className="px-4 py-3">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="flex items-center gap-2">
                            <TerminalIcon className="h-4 w-4 text-[#848d97]" />
                            <span className="font-mono-data text-xs font-semibold text-[#e6edf3]">
                              {chk.check_key}
                            </span>
                            <span className="text-xs text-[#848d97]">
                              {chk.title}
                            </span>
                          </div>
                          <span className="tabular-nums text-xs text-[#6e7681]">
                            timeout {chk.timeout_sec}s
                          </span>
                        </div>
                        <pre className="font-mono-data mt-2 overflow-x-auto rounded-md border border-[#21262d] bg-[#010409] px-3 py-2 text-xs text-[#c9d1d9]">
                          {parseArgv(chk.argv_json)}
                        </pre>
                      </li>
                    ))}
                  </ul>
                )}
              </section>

              <section className="overflow-hidden rounded-md border border-[#30363d]">
                <div className="border-b border-[#30363d] bg-[#161b22] px-4 py-2.5 text-sm font-semibold text-[#e6edf3]">
                  Run history
                </div>
                {data.checkRuns.length === 0 ? (
                  <div className="px-4 py-6 text-center text-sm text-[#848d97]">
                    No checks have been run yet. Run{" "}
                    <code className="font-mono-data rounded bg-[#161b22] px-1.5 py-0.5 text-xs text-[#e6edf3]">
                      bk build check run {data.task.id} --all
                    </code>
                  </div>
                ) : (
                  <ul className="divide-y divide-[#21262d]">
                    {data.checkRuns.map((cr) => {
                      const outOpen =
                        openLog?.sha === cr.stdout_sha256 &&
                        openLog.label === "stdout";
                      const errOpen =
                        openLog?.sha === cr.stderr_sha256 &&
                        openLog.label === "stderr";
                      const activeSha = outOpen
                        ? cr.stdout_sha256
                        : errOpen
                          ? cr.stderr_sha256
                          : null;
                      const ev = activeSha ? evidenceMap[activeSha] : undefined;
                      return (
                        <li key={cr.id}>
                          <div className="flex flex-wrap items-center justify-between gap-3 px-4 py-3 hover:bg-[#161b22]/60">
                            <div className="flex flex-wrap items-center gap-2.5">
                              {cr.status === "passed" ? (
                                <CheckCircleIcon className="h-4 w-4 text-[#3fb950]" />
                              ) : cr.status === "failed" ? (
                                <XCircleIcon className="h-4 w-4 text-[#f85149]" />
                              ) : (
                                <ClockIcon className="h-4 w-4 text-[#d29922]" />
                              )}
                              <span className="font-mono-data text-xs font-semibold text-[#e6edf3]">
                                {cr.check_key}
                              </span>
                              <span className="text-xs text-[#848d97]">
                                {cr.status} (attempt {cr.attempt})
                              </span>
                              <span className="font-mono-data text-xs text-[#6e7681]">
                                exit {cr.exit_code ?? "—"}
                              </span>
                              {cr.duration_ms !== null && (
                                <span className="tabular-nums text-xs text-[#6e7681]">
                                  {cr.duration_ms}ms
                                </span>
                              )}
                            </div>
                            <div className="flex items-center gap-2">
                              {cr.stdout_sha256 && (
                                <button
                                  type="button"
                                  onClick={() =>
                                    toggleEvidence(cr.stdout_sha256!, "stdout")
                                  }
                                  className="gh-btn"
                                >
                                  {outOpen ? "Hide stdout" : "View stdout"}
                                </button>
                              )}
                              {cr.stderr_sha256 && (
                                <button
                                  type="button"
                                  onClick={() =>
                                    toggleEvidence(cr.stderr_sha256!, "stderr")
                                  }
                                  className="gh-btn"
                                >
                                  {errOpen ? "Hide stderr" : "View stderr"}
                                </button>
                              )}
                            </div>
                          </div>
                          {activeSha && (
                            <div className="border-t border-[#21262d] bg-[#010409] px-4 py-3">
                              {evidenceError ? (
                                <div className="text-xs text-[#ff7b72]">
                                  {evidenceError}
                                </div>
                              ) : !ev ? (
                                <div className="text-xs text-[#848d97]">
                                  Loading redacted output...
                                </div>
                              ) : (
                                <>
                                  <div className="mb-2 flex items-center justify-between text-[11px] text-[#6e7681]">
                                    <span className="font-mono-data">
                                      {openLog?.label} · {activeSha.slice(0, 16)}
                                    </span>
                                    <span className="tabular-nums">
                                      {ev.byteSize} bytes
                                      {ev.truncated ? " (truncated)" : ""}
                                    </span>
                                  </div>
                                  <pre className="font-mono-data max-h-96 overflow-auto rounded border border-[#21262d] bg-[#0d1117] p-3 text-xs leading-relaxed text-[#e6edf3]">
                                    {ev.excerpt || "(empty output)"}
                                  </pre>
                                </>
                              )}
                            </div>
                          )}
                        </li>
                      );
                    })}
                  </ul>
                )}
              </section>
            </div>
          )}

          {tab === "artifacts" && (
            <div className="space-y-6">
              <section className="overflow-hidden rounded-md border border-[#30363d]">
                <div className="border-b border-[#30363d] bg-[#161b22] px-4 py-2.5 text-sm font-semibold text-[#e6edf3]">
                  Submitted artifacts
                </div>
                {data.artifacts.length === 0 ? (
                  <div className="px-4 py-6 text-center text-sm text-[#848d97]">
                    No artifacts submitted yet.
                  </div>
                ) : (
                  <ul className="divide-y divide-[#21262d]">
                    {data.artifacts.map((art) => (
                      <li key={art.id} className="px-4 py-3">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="flex items-center gap-2">
                            <GitCommitIcon className="h-4 w-4 text-[#848d97]" />
                            <span className="font-mono-data text-xs font-semibold text-[#e6edf3]">
                              {shortId(art.id)}
                            </span>
                            <span className="rounded-full border border-[#30363d] bg-[#21262d] px-2 py-0.5 text-[11px] text-[#c9d1d9]">
                              {art.kind} rev {art.revision}
                            </span>
                            <span className="text-xs text-[#848d97]">
                              by{" "}
                              {sessionLabel(
                                art.created_by_session_id,
                                sessions,
                                agents,
                              )}
                            </span>
                          </div>
                          <span className="tabular-nums text-xs text-[#6e7681]">
                            {relativeTime(art.created_at)}
                          </span>
                        </div>
                        <p className="mt-1.5 text-sm text-[#e6edf3]">
                          {art.summary}
                        </p>
                        {art.git_commit && (
                          <div className="font-mono-data mt-1.5 text-xs text-[#848d97]">
                            commit {art.git_commit.slice(0, 10)}
                            {art.git_tree
                              ? ` tree ${art.git_tree.slice(0, 10)}`
                              : ""}
                          </div>
                        )}
                      </li>
                    ))}
                  </ul>
                )}
              </section>

              <section className="overflow-hidden rounded-md border border-[#30363d]">
                <div className="border-b border-[#30363d] bg-[#161b22] px-4 py-2.5 text-sm font-semibold text-[#e6edf3]">
                  Reviews
                </div>
                {data.reviews.length === 0 ? (
                  <div className="px-4 py-6 text-center text-sm text-[#848d97]">
                    No reviews recorded yet.
                  </div>
                ) : (
                  <ul className="divide-y divide-[#21262d]">
                    {data.reviews.map((rev) => (
                      <li key={rev.id} className="px-4 py-3">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="flex items-center gap-2">
                            {rev.verdict === "approve" ? (
                              <CheckCircleIcon className="h-4 w-4 text-[#3fb950]" />
                            ) : (
                              <XCircleIcon className="h-4 w-4 text-[#f85149]" />
                            )}
                            <strong className="text-xs font-semibold text-[#e6edf3]">
                              {sessionLabel(
                                rev.reviewer_session_id,
                                sessions,
                                agents,
                              )}
                            </strong>
                            <span className="text-xs text-[#848d97]">
                              {rev.verdict === "approve"
                                ? "approved"
                                : "rejected"}{" "}
                              <span className="font-mono-data">
                                {shortId(rev.artifact_id)}
                              </span>
                            </span>
                          </div>
                          <span className="tabular-nums text-xs text-[#6e7681]">
                            {relativeTime(rev.created_at)}
                          </span>
                        </div>
                        <p className="mt-1.5 text-sm text-[#c9d1d9]">
                          {rev.note}
                        </p>
                      </li>
                    ))}
                  </ul>
                )}
              </section>
            </div>
          )}
        </div>

        {/* Right Metadata Sidebar */}
        <aside className="space-y-5 text-xs">
          <div className="border-b border-[#21262d] pb-4">
            <h3 className="mb-2 font-semibold text-[#848d97]">
              Assignees & roles
            </h3>
            {activeRoles.length === 0 ? (
              <p className="text-[#6e7681]">No active role holder</p>
            ) : (
              <ul className="space-y-2">
                {activeRoles.map((a) => (
                  <li
                    key={a.id}
                    className="flex items-center justify-between gap-2 text-[#e6edf3]"
                  >
                    <span className="font-medium">
                      {sessionLabel(a.session_id, sessions, agents)}
                    </span>
                    <span className="rounded-full border border-[#30363d] bg-[#161b22] px-2 py-0.5 text-[11px] text-[#848d97]">
                      {a.role} ({a.status})
                    </span>
                  </li>
                ))}
              </ul>
            )}
          </div>

          <div className="border-b border-[#21262d] pb-4">
            <h3 className="mb-2 font-semibold text-[#848d97]">Contract</h3>
            {data.contract ? (
              <div className="space-y-1 text-[#c9d1d9]">
                <div>
                  Status:{" "}
                  <strong className="text-[#e6edf3]">
                    {data.contract.mode}
                  </strong>
                </div>
                <div className="tabular-nums">Revision: v{contractVersion}</div>
                <div>
                  {contractReqs.length}{" "}
                  {contractReqs.length === 1 ? "requirement" : "requirements"},{" "}
                  {contractChecks.length}{" "}
                  {contractChecks.length === 1 ? "check" : "checks"}
                </div>
              </div>
            ) : (
              <p className="text-[#6e7681]">None started</p>
            )}
          </div>

          <div className="border-b border-[#21262d] pb-4">
            <h3 className="mb-2 font-semibold text-[#848d97]">Dependencies</h3>
            {data.unmet.length === 0 ? (
              <p className="text-[#6e7681]">No unmet blockers</p>
            ) : (
              <ul className="space-y-1.5">
                {data.unmet.map((u) => (
                  <li key={`${u.dependsOnTaskId}:${u.requiredKind}`}>
                    <button
                      type="button"
                      onClick={() => onSelectTask(u.dependsOnNumber)}
                      className="inline-flex items-center gap-1.5 text-left text-[#58a6ff] hover:underline"
                    >
                      {isClosedStage(u.actualStage) ? (
                        <TaskDoneIcon className="h-3.5 w-3.5 text-[#a371f7]" />
                      ) : (
                        <TaskOpenIcon className="h-3.5 w-3.5 text-[#d29922]" />
                      )}
                      <span className="font-mono-data">
                        #{u.dependsOnNumber}
                      </span>
                      <span className="text-[#848d97]">
                        needs {u.requiredKind} ({humanStage(u.actualStage)})
                      </span>
                    </button>
                  </li>
                ))}
              </ul>
            )}
          </div>

          {data.conflicts.length > 0 && (
            <div className="border-b border-[#21262d] pb-4">
              <h3 className="mb-2 font-semibold text-[#ff7b72]">
                File conflicts (auto-detected)
              </h3>
              <ul className="space-y-2">
                {data.conflicts.map((c) => (
                  <li key={c.otherTaskId} className="space-y-0.5">
                    <button
                      type="button"
                      onClick={() => onSelectTask(c.otherNumber)}
                      className="inline-flex items-center gap-1.5 text-left text-[#ff7b72] hover:underline"
                    >
                      <AlertIcon className="h-3.5 w-3.5 shrink-0" />
                      <span className="font-mono-data">#{c.otherNumber}</span>
                      <span className="text-[#c9d1d9]">{c.otherTitle}</span>
                    </button>
                    <div className="font-mono-data truncate text-[11px] text-[#848d97]">
                      {c.files.join(", ")}
                    </div>
                  </li>
                ))}
              </ul>
            </div>
          )}

          <div className="border-b border-[#21262d] pb-4">
            <h3 className="mb-2 font-semibold text-[#848d97]">CLI command</h3>
            <pre className="font-mono-data overflow-x-auto rounded-md border border-[#21262d] bg-[#010409] px-2.5 py-2 text-[11px] text-[#c9d1d9]">
              {stageCliHint(data.task.stage)}
            </pre>
          </div>

          {project && (
            <div>
              <h3 className="mb-2 font-semibold text-[#848d97]">Repository</h3>
              <div className="space-y-1 text-[#c9d1d9]">
                <div className="flex items-center gap-1.5 font-medium text-[#e6edf3]">
                  <RepoIcon className="h-3.5 w-3.5 text-[#848d97]" />
                  {project.name}
                </div>
                <div className="flex items-center gap-1.5 text-[#848d97]">
                  <GitBranchIcon className="h-3.5 w-3.5" />
                  {project.status}
                </div>
                {project.repoPath && (
                  <div className="font-mono-data break-all text-[11px] text-[#6e7681]">
                    {project.repoPath}
                  </div>
                )}
              </div>
            </div>
          )}
        </aside>
      </div>
    </div>
  );
}
