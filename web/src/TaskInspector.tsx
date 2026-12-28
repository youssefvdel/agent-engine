import { useEffect, useState } from "react";
import type { EvidenceResponse, TaskDetailResponse } from "./types.ts";

interface TaskInspectorProps {
  taskId: string;
  onClose: () => void;
}

type InspectorTab = "contract" | "work" | "timeline";

export function stageBadgeClass(stage: string): string {
  switch (stage) {
    case "delivered":
    case "verified":
      return "bg-emerald-500/15 text-emerald-300 border-emerald-500/30";
    case "verifying":
    case "reviewing":
    case "plan_review":
      return "bg-sky-500/15 text-sky-300 border-sky-500/30";
    case "building":
    case "planning":
    case "researching":
    case "contracting":
      return "bg-amber-500/15 text-amber-300 border-amber-500/30";
    case "cancelled":
      return "bg-rose-500/15 text-rose-300 border-rose-500/30";
    default:
      return "bg-zinc-800 text-zinc-300 border-zinc-700";
  }
}

export function statusBadgeClass(status: string): string {
  switch (status) {
    case "passed":
    case "approve":
    case "resolved":
    case "sealed":
    case "active":
      return "bg-emerald-500/15 text-emerald-300 border-emerald-500/30";
    case "failed":
    case "reject":
    case "blocker":
    case "cancelled":
      return "bg-rose-500/15 text-rose-300 border-rose-500/30";
    case "paused":
    case "major":
    case "open":
    case "draft":
      return "bg-amber-500/15 text-amber-300 border-amber-500/30";
    default:
      return "bg-zinc-800 text-zinc-300 border-zinc-700";
  }
}

function formatTime(iso: string | null): string {
  if (!iso) return "-";
  return iso.replace("T", " ").replace(/\.\d+Z$/, "Z");
}

function parseArgv(json: string): string {
  try {
    const arr = JSON.parse(json) as string[];
    return Array.isArray(arr) ? arr.join(" ") : json;
  } catch {
    return json;
  }
}

export function TaskInspector({ taskId, onClose }: TaskInspectorProps) {
  const [data, setData] = useState<TaskDetailResponse | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [tab, setTab] = useState<InspectorTab>("contract");
  const [evidence, setEvidence] = useState<EvidenceResponse | null>(null);
  const [evidenceLoading, setEvidenceLoading] = useState(false);

  useEffect(() => {
    let cancelled = false;
    setError(null);
    fetch(`/api/tasks/${encodeURIComponent(taskId)}`)
      .then(async (res) => {
        if (!res.ok) {
          const body = (await res.json().catch(() => ({}))) as {
            error?: string;
          };
          throw new Error(body.error ?? `HTTP ${res.status}`);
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
  }, [taskId]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        if (evidence) setEvidence(null);
        else onClose();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [evidence, onClose]);

  const loadEvidence = (sha256: string) => {
    setEvidenceLoading(true);
    fetch(`/api/evidence/${encodeURIComponent(sha256)}?lines=120`)
      .then(async (res) => {
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return (await res.json()) as EvidenceResponse;
      })
      .then((json) => {
        setEvidence(json);
      })
      .catch((err: unknown) => {
        setError(
          err instanceof Error ? err.message : "Failed to load evidence",
        );
      })
      .finally(() => {
        setEvidenceLoading(false);
      });
  };

  return (
    <div className="fixed inset-0 z-40 flex justify-end bg-black/60 backdrop-blur-[1px]">
      <div className="flex h-full w-full max-w-3xl flex-col border-l border-zinc-800 bg-zinc-950 shadow-2xl">
        <header className="flex items-start justify-between gap-4 border-b border-zinc-800 px-5 py-4">
          <div className="min-w-0">
            <div className="flex flex-wrap items-center gap-2">
              <span className="tabular-mono rounded border border-zinc-700 bg-zinc-900 px-2 py-0.5 text-xs text-zinc-200">
                {taskId}
              </span>
              {data && (
                <>
                  <span
                    className={`rounded border px-2 py-0.5 text-xs font-medium ${stageBadgeClass(data.task.stage)}`}
                  >
                    {data.task.stage}
                  </span>
                  <span
                    className={`rounded border px-2 py-0.5 text-xs ${statusBadgeClass(data.task.paused ? "paused" : "active")}`}
                  >
                    {data.task.paused ? "paused" : "active"}
                  </span>
                  <span className="tabular-mono text-xs text-zinc-400">
                    lane={data.task.lane} v{data.task.version}
                  </span>
                </>
              )}
            </div>
            <h2 className="mt-2 truncate text-base font-semibold text-zinc-100">
              {data ? data.task.title : "Loading task..."}
            </h2>
            {data && (
              <p className="mt-1 text-xs leading-relaxed text-zinc-400">
                {data.task.goal}
              </p>
            )}
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded border border-zinc-800 bg-zinc-900 px-2.5 py-1 text-xs text-zinc-300 hover:border-zinc-700 hover:text-zinc-100"
          >
            Esc
          </button>
        </header>

        {error && (
          <div className="border-b border-rose-900/60 bg-rose-950/40 px-5 py-2.5 text-xs text-rose-300">
            {error}
          </div>
        )}

        {data && (
          <>
            {(data.unmet.length > 0 || data.assignments.length > 0) && (
              <div className="flex flex-wrap gap-3 border-b border-zinc-800/80 bg-zinc-900/40 px-5 py-2.5 text-xs">
                {data.assignments
                  .filter((a) => a.status === "active")
                  .map((a) => (
                    <span
                      key={a.id}
                      className="tabular-mono inline-flex items-center gap-1.5 rounded border border-zinc-800 bg-zinc-900 px-2 py-0.5 text-zinc-300"
                    >
                      <span className="text-zinc-500">{a.role}:</span>
                      <span className="text-zinc-100">{a.session_id}</span>
                    </span>
                  ))}
                {data.unmet.map((u) => (
                  <span
                    key={`${u.dependsOnTaskId}:${u.kind}`}
                    className="tabular-mono inline-flex items-center gap-1.5 rounded border border-amber-500/30 bg-amber-500/10 px-2 py-0.5 text-amber-300"
                  >
                    blocked by {u.dependsOnTaskId} ({u.kind}; now{" "}
                    {u.currentStage})
                  </span>
                ))}
              </div>
            )}

            <nav className="flex gap-1 border-b border-zinc-800 px-5 pt-2">
              {(
                [
                  ["contract", "Contract & Checks"],
                  [
                    "work",
                    `Artifacts & Reviews (${data.artifacts.length}/${data.reviews.length})`,
                  ],
                  ["timeline", `Timeline (${data.events.length})`],
                ] as const
              ).map(([key, label]) => (
                <button
                  key={key}
                  type="button"
                  onClick={() => setTab(key)}
                  className={`border-b-2 px-3 py-2 text-xs font-medium transition-colors ${
                    tab === key
                      ? "border-sky-400 text-zinc-100"
                      : "border-transparent text-zinc-400 hover:text-zinc-200"
                  }`}
                >
                  {label}
                </button>
              ))}
            </nav>

            <div className="flex-1 overflow-y-auto p-5">
              {tab === "contract" && (
                <div className="space-y-6">
                  <section>
                    <div className="mb-2 flex items-center justify-between">
                      <h3 className="text-xs font-semibold uppercase tracking-wider text-zinc-400">
                        Contract
                      </h3>
                      {data.contract && (
                        <span
                          className={`rounded border px-2 py-0.5 text-[11px] ${statusBadgeClass(data.contract.contract.status)}`}
                        >
                          {data.contract.contract.status} · v
                          {data.contract.contract.contract_version} (draft{" "}
                          {data.contract.contract.draft_version})
                        </span>
                      )}
                    </div>
                    {!data.contract ? (
                      <p className="text-xs text-zinc-500">
                        No contract started yet.
                      </p>
                    ) : (
                      <div className="space-y-3">
                        {data.contract.requirements.map((req) => (
                          <div
                            key={req.id}
                            className="rounded border border-zinc-800 bg-zinc-900/50 p-3"
                          >
                            <div className="flex items-center gap-2">
                              <span className="tabular-mono text-xs font-semibold text-sky-300">
                                {req.req_key}
                              </span>
                              <span className="text-xs font-medium text-zinc-100">
                                {req.title}
                              </span>
                              {req.required === 0 && (
                                <span className="text-[11px] text-zinc-500">
                                  (optional)
                                </span>
                              )}
                            </div>
                            <p className="mt-1 text-xs text-zinc-400">
                              {req.description}
                            </p>
                          </div>
                        ))}
                        {data.contract.checks.length > 0 && (
                          <div className="space-y-2 pt-1">
                            <div className="text-[11px] font-medium uppercase tracking-wider text-zinc-500">
                              Acceptance Checks
                            </div>
                            {data.contract.checks.map((chk) => (
                              <div
                                key={chk.id}
                                className="rounded border border-zinc-800 bg-zinc-900/40 px-3 py-2 text-xs"
                              >
                                <div className="flex items-center justify-between gap-2">
                                  <span className="tabular-mono font-semibold text-zinc-200">
                                    {chk.check_key}
                                  </span>
                                  <span className="tabular-mono text-[11px] text-zinc-500">
                                    cwd={chk.cwd_rel} timeout={chk.timeout_sec}s
                                  </span>
                                </div>
                                <div className="tabular-mono mt-1 truncate text-[11px] text-emerald-300/90">
                                  $ {parseArgv(chk.argv_json)}
                                </div>
                              </div>
                            ))}
                          </div>
                        )}
                      </div>
                    )}
                  </section>

                  <section>
                    <h3 className="mb-2 text-xs font-semibold uppercase tracking-wider text-zinc-400">
                      Check Runs ({data.checkRuns.length})
                    </h3>
                    {data.checkRuns.length === 0 ? (
                      <p className="text-xs text-zinc-500">
                        No check runs recorded.
                      </p>
                    ) : (
                      <div className="divide-y divide-zinc-800/80 rounded border border-zinc-800 bg-zinc-900/40">
                        {data.checkRuns.map((cr) => (
                          <div
                            key={cr.id}
                            className="flex flex-wrap items-center justify-between gap-2 px-3 py-2.5 text-xs"
                          >
                            <div className="flex items-center gap-2">
                              <span className="tabular-mono text-zinc-400">
                                {cr.id}
                              </span>
                              <span className="tabular-mono font-medium text-zinc-100">
                                {cr.check_key}
                              </span>
                              <span
                                className={`rounded border px-1.5 py-0.5 text-[11px] ${statusBadgeClass(cr.status)}`}
                              >
                                {cr.status}
                              </span>
                              <span className="tabular-mono text-[11px] text-zinc-500">
                                exit={cr.exit_code ?? "-"}{" "}
                                {cr.duration_ms !== null
                                  ? `${cr.duration_ms}ms`
                                  : ""}
                              </span>
                            </div>
                            {cr.evidence_sha256 && (
                              <button
                                type="button"
                                disabled={evidenceLoading}
                                onClick={() =>
                                  loadEvidence(cr.evidence_sha256!)
                                }
                                className="tabular-mono rounded border border-zinc-700 bg-zinc-900 px-2 py-0.5 text-[11px] text-sky-300 hover:border-sky-500/50"
                              >
                                view evidence (
                                {cr.evidence_sha256.slice(0, 8)})
                              </button>
                            )}
                          </div>
                        ))}
                      </div>
                    )}
                  </section>
                </div>
              )}

              {tab === "work" && (
                <div className="space-y-6">
                  <section>
                    <h3 className="mb-2 text-xs font-semibold uppercase tracking-wider text-zinc-400">
                      Findings ({data.findings.length})
                    </h3>
                    {data.findings.length === 0 ? (
                      <p className="text-xs text-zinc-500">No findings.</p>
                    ) : (
                      <div className="space-y-2">
                        {data.findings.map((f) => (
                          <div
                            key={f.id}
                            className="rounded border border-zinc-800 bg-zinc-900/40 p-3 text-xs"
                          >
                            <div className="flex items-center gap-2">
                              <span className="tabular-mono text-zinc-300">
                                {f.id}
                              </span>
                              <span
                                className={`rounded border px-1.5 py-0.5 text-[11px] ${statusBadgeClass(f.severity)}`}
                              >
                                {f.severity}
                              </span>
                              <span
                                className={`rounded border px-1.5 py-0.5 text-[11px] ${statusBadgeClass(f.status)}`}
                              >
                                {f.status}
                              </span>
                              {f.requirement_key && (
                                <span className="tabular-mono text-[11px] text-zinc-500">
                                  {f.requirement_key}
                                </span>
                              )}
                            </div>
                            <p className="mt-1.5 text-zinc-200">
                              {f.description}
                            </p>
                            {f.resolution && (
                              <p className="mt-1 text-[11px] text-zinc-400">
                                Resolution ({f.resolution}):{" "}
                                {f.resolution_note}
                              </p>
                            )}
                          </div>
                        ))}
                      </div>
                    )}
                  </section>

                  <section>
                    <h3 className="mb-2 text-xs font-semibold uppercase tracking-wider text-zinc-400">
                      Artifacts ({data.artifacts.length})
                    </h3>
                    {data.artifacts.length === 0 ? (
                      <p className="text-xs text-zinc-500">
                        No submitted artifacts.
                      </p>
                    ) : (
                      <div className="space-y-2">
                        {data.artifacts.map((art) => (
                          <div
                            key={art.id}
                            className="rounded border border-zinc-800 bg-zinc-900/40 p-3 text-xs"
                          >
                            <div className="flex flex-wrap items-center justify-between gap-2">
                              <div className="flex items-center gap-2">
                                <span className="tabular-mono font-semibold text-zinc-200">
                                  {art.id}
                                </span>
                                <span className="rounded border border-zinc-700 bg-zinc-900 px-1.5 py-0.5 text-[11px] text-zinc-300">
                                  {art.kind}
                                </span>
                              </div>
                              <span className="tabular-mono text-[11px] text-zinc-500">
                                {formatTime(art.created_at)}
                              </span>
                            </div>
                            <p className="mt-1.5 text-zinc-300">
                              {art.summary}
                            </p>
                            {art.git_commit && (
                              <div className="tabular-mono mt-1 text-[11px] text-zinc-500">
                                commit={art.git_commit.slice(0, 12)} tree=
                                {art.git_tree?.slice(0, 12) ?? "-"}
                              </div>
                            )}
                          </div>
                        ))}
                      </div>
                    )}
                  </section>

                  <section>
                    <h3 className="mb-2 text-xs font-semibold uppercase tracking-wider text-zinc-400">
                      Reviews ({data.reviews.length})
                    </h3>
                    {data.reviews.length === 0 ? (
                      <p className="text-xs text-zinc-500">No reviews yet.</p>
                    ) : (
                      <div className="space-y-2">
                        {data.reviews.map((rev) => (
                          <div
                            key={rev.id}
                            className="rounded border border-zinc-800 bg-zinc-900/40 p-3 text-xs"
                          >
                            <div className="flex items-center justify-between gap-2">
                              <div className="flex items-center gap-2">
                                <span className="tabular-mono text-zinc-300">
                                  {rev.id}
                                </span>
                                <span
                                  className={`rounded border px-1.5 py-0.5 text-[11px] ${statusBadgeClass(rev.decision)}`}
                                >
                                  {rev.decision}
                                </span>
                                <span className="tabular-mono text-[11px] text-zinc-500">
                                  on {rev.artifact_id} by{" "}
                                  {rev.reviewer_session_id}
                                </span>
                              </div>
                              <span className="tabular-mono text-[11px] text-zinc-500">
                                {formatTime(rev.created_at)}
                              </span>
                            </div>
                            <p className="mt-1 text-zinc-300">{rev.note}</p>
                          </div>
                        ))}
                      </div>
                    )}
                  </section>
                </div>
              )}

              {tab === "timeline" && (
                <div className="divide-y divide-zinc-800/70 rounded border border-zinc-800 bg-zinc-900/30">
                  {data.events.map((ev) => (
                    <div key={ev.seq} className="px-3 py-2 text-xs">
                      <div className="flex items-center justify-between gap-2">
                        <div className="flex items-center gap-2">
                          <span className="tabular-mono text-[11px] text-zinc-500">
                            #{ev.seq}
                          </span>
                          <span className="tabular-mono font-medium text-zinc-200">
                            {ev.event_type}
                          </span>
                          <span className="tabular-mono text-[11px] text-zinc-500">
                            {ev.actor_type}:{ev.actor_id}
                          </span>
                        </div>
                        <span className="tabular-mono text-[11px] text-zinc-500">
                          {formatTime(ev.created_at)}
                        </span>
                      </div>
                    </div>
                  ))}
                </div>
              )}
            </div>
          </>
        )}

        {evidence && (
          <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-6">
            <div className="flex max-h-[85vh] w-full max-w-4xl flex-col rounded-lg border border-zinc-700 bg-zinc-950 shadow-2xl">
              <div className="flex items-center justify-between border-b border-zinc-800 px-4 py-3">
                <div className="tabular-mono text-xs text-zinc-300">
                  evidence {evidence.sha256.slice(0, 16)} · {evidence.byteSize}{" "}
                  bytes
                  {evidence.truncated ? " (truncated)" : ""}
                </div>
                <button
                  type="button"
                  onClick={() => setEvidence(null)}
                  className="rounded border border-zinc-700 bg-zinc-900 px-2.5 py-1 text-xs text-zinc-200 hover:bg-zinc-800"
                >
                  Close
                </button>
              </div>
              <pre className="tabular-mono flex-1 overflow-auto p-4 text-xs leading-relaxed text-zinc-200">
                {evidence.excerpt || "(empty output)"}
              </pre>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
