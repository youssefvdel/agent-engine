#!/usr/bin/env bun
import {
  HELP,
  actorSession,
  callerSession,
  chooseSubTask,
  chooseTask,
  formatHelp,
  getFlag,
  parseCliArgs,
  resolveTask,
  resolveTaskVersion,
  sanitizeMultiline,
  usage,
  verifyFlags,
} from "./cli_parser.ts";
import {
  extractRoleFlags,
  handleRoleDirect,
  rewriteRoleArgs,
  roleHelp,
} from "./cli_roles.ts";
import {
  dispatchWorkflowGroup,
  formatContractDetails,
  formatTaskNext,
} from "./cli_workflow.ts";
import { exportTaskBundle, importTaskBundle } from "./bundle.ts";
import {
  attachMessageFiles,
  buildBrief,
  collectFindings,
  exportObjectToFile,
  formatBriefText,
  resolveRoleRecipient,
} from "./handoff.ts";
import type { EventRow } from "./model.ts";
import { Store, homePath } from "./db.ts";
import { Engine } from "./engine.ts";
import { BitDeskError, classify } from "./errors.ts";
import { SCHEMA_VERSION } from "./migrations.ts";
import {
  categoryForStage,
  isRoleCategory,
  projectIdForCwd,
  resolveAutoRecipient,
  roleCategoryToInternal,
  roleInboxNotice,
} from "./role_queues.ts";
import {
  handleSimpleRoleAdd,
  handleSimpleRoleCommand,
  handleSimpleRoleEdit,
} from "./role_simple.ts";
import { MAX_EXCERPT_LINES } from "./objects.ts";
import { nonnegativeInteger, preview, resolveTextInput } from "./validation.ts";
import { startWebServer } from "./web_server.ts";

export { parseCliArgs } from "./cli_parser.ts";

function appendNoticeIfRole(
  output: string,
  category: string,
  args: string[],
  envHome?: string,
): string {
  if (!isRoleCategory(category)) return output;
  const dashIdx = args.indexOf("--");
  const headArgs = dashIdx === -1 ? args : args.slice(0, dashIdx);
  if (headArgs.includes("--json")) return output;
  const flags = extractRoleFlags(args);
  const home = envHome ?? flags.get("home");
  try {
    const store = new Store(home === undefined ? {} : { home });
    try {
      const session = flags.get("session") ?? process.env.BITDESK_SESSION;
      const notice = roleInboxNotice(store, category, session);
      return notice.text ? `${output}\n${notice.text}` : output;
    } finally {
      store.close();
    }
  } catch {
    return output;
  }
}

export function dispatch(args: string[], envHome?: string): string {
  return dispatchCore(args, envHome, false);
}

const LEGACY_REDIRECTS: Record<string, string> = {
  start: "bk lead start",
  task: "bk lead task",
  contract: "bk lead contract",
  project: "bk lead project",
  research: "bk explore",
  work: "bk build",
  check: "bk build check",
};

function dispatchCore(
  args: string[],
  envHome: string | undefined,
  skipRoleRewrite: boolean,
): string {
  const p = parseCliArgs(args);
  const [group, action] = p.words;
  if (!skipRoleRewrite && group && group in LEGACY_REDIRECTS) {
    throw new BitDeskError(
      "USAGE",
      `Command '${group}' was removed; use '${LEGACY_REDIRECTS[group]}'`,
      2,
    );
  }
  if (!skipRoleRewrite && group && isRoleCategory(group)) {
    if (
      !action ||
      action === "help" ||
      action === "inbox" ||
      action === "add" ||
      action === "edit" ||
      p.bools.has("help")
    ) {
      if (!action || action === "help" || p.bools.has("help")) {
        return roleHelp(group);
      }
      const home = envHome ?? p.flags.get("home");
      const store = new Store(home === undefined ? {} : { home });
      const engine = new Engine(store);
      try {
        if (action === "add") {
          const added = handleSimpleRoleAdd(group, p, engine);
          if (added !== null) return added;
        }
        if (action === "edit") {
          const edited = handleSimpleRoleEdit(group, p, engine);
          if (edited !== null) return edited;
        }
        const direct = handleRoleDirect(group, action, p, engine);
        if (direct !== null) return direct;
      } finally {
        store.close();
      }
    }
    const rewritten = rewriteRoleArgs(args);
    if (rewritten) {
      const out = dispatchCore(rewritten.targetArgs, envHome, true);
      return appendNoticeIfRole(out, rewritten.category, args, envHome);
    }
  }
  if (!group || group === "help") {
    if (action) {
      if (isRoleCategory(action)) return roleHelp(action);
      const topic = formatHelp(action);
      if (topic) return topic;
      throw new BitDeskError(
        "USAGE",
        `Unknown help topic '${action}'; run 'bk help'`,
        2,
      );
    }
    return HELP.trimEnd();
  }
  if (p.bools.has("help")) {
    const topic = formatHelp(group);
    return topic ?? HELP.trimEnd();
  }
  if (group === "version" && !action) {
    verifyFlags(p, [], 1);
    return `bk v0.1.2 schema=${SCHEMA_VERSION}`;
  }
  if (group === "web" && !action) {
    throw new BitDeskError("INTERNAL", "Use dispatchAsync for web", 9);
  }
  if (
    !skipRoleRewrite &&
    group &&
    isRoleCategory(group) &&
    action === "finish"
  ) {
    throw new BitDeskError("INTERNAL", "Use dispatchAsync for finish", 9);
  }

  const home = envHome ?? p.flags.get("home");
  if (group === "init" && !action) {
    verifyFlags(p, [], 1);
    const store = new Store({
      ...(home === undefined ? {} : { home }),
      initialize: true,
    });
    try {
      const engine = new Engine(store);
      return `OK install=${engine.installation()} schema=${SCHEMA_VERSION}`;
    } finally {
      store.close();
    }
  }
  if (group === "migrate" && !action) {
    verifyFlags(p, [], 1);
    const store = new Store({
      ...(home === undefined ? {} : { home }),
      migrate: true,
    });
    try {
      const res = store.lastMigration!;
      return res.applied === 0
        ? `OK schema=${res.to} applied=0`
        : `OK schema=${res.to} from=${res.from} applied=${res.applied}`;
    } finally {
      store.close();
    }
  }
  if (group === "restore") {
    verifyFlags(p, ["force"], 2);
    const res = Engine.restore(
      homePath(home),
      p.words[1]!,
      p.bools.has("force"),
    );
    return `OK restored=${res.home} schema=${res.schema} objects=${res.objectCount}`;
  }
  if (group === "start" && !action) {
    verifyFlags(
      p,
      [
        "path",
        "name",
        "title",
        "goal",
        "lane",
        "waive-research",
        "cwd",
        "timeout",
        "to",
        "role",
      ],
      1,
      true,
    );
    const store = new Store({
      ...(home === undefined ? {} : { home }),
      initialize: true,
    });
    const engine = new Engine(store);
    try {
      const repoPath = p.flags.get("path") ?? ".";
      const projectName = p.flags.get("name");
      const taskLane = p.flags.get("lane");
      const waive = p.flags.get("waive-research");
      const cwd = p.flags.get("cwd");
      const assignTo = p.flags.get("to");
      const assignRole = p.flags.get("role");
      const r = engine.startWorkflow({
        path: repoPath,
        ...(projectName === undefined ? {} : { projectName }),
        title: getFlag(p.flags, "title"),
        goal: getFlag(p.flags, "goal"),
        ...(taskLane === undefined ? {} : { lane: taskLane }),
        argv: p.passthrough,
        ...(cwd === undefined ? {} : { cwd }),
        ...(p.flags.has("timeout")
          ? {
              timeoutSec: nonnegativeInteger(
                getFlag(p.flags, "timeout"),
                "timeout",
              ),
            }
          : {}),
        ...(waive === undefined ? {} : { waiveResearchReason: waive }),
        ...(assignTo === undefined ? {} : { assignToSession: assignTo }),
        ...(assignRole === undefined ? {} : { assignRole }),
      });
      const assignedPart = r.assignment
        ? ` assigned=${r.assignment.session_id}:${r.assignment.role}`
        : "";
      return `OK task=${r.task.id} project=${r.project.id} contract=${r.contract.id} stage=${r.task.stage} version=${r.task.version}${assignedPart}`;
    } finally {
      store.close();
    }
  }

  const store = new Store(home === undefined ? {} : { home });
  const engine = new Engine(store);
  try {
    if (group === "backup" && !action) {
      verifyFlags(p, ["out"], 1);
      const res = engine.backup(p.flags.get("out"));
      return `OK backup=${res.dir} schema=${res.schema} objects=${res.objectCount}`;
    }
    if (group === "doctor" && !action) {
      verifyFlags(p, [], 1);
      const d = engine.doctorDetailed();
      if (d.integrity !== "ok" || d.foreignKeyErrors > 0) {
        throw new BitDeskError(
          "SCHEMA_MISMATCH",
          `schema=${d.schema} integrity=${d.integrity} fks=${d.foreignKeyErrors}`,
          9,
        );
      }
      if (d.objectsMissingOrCorrupt > 0) {
        throw new BitDeskError(
          "IO_FAILURE",
          `objects=${d.objectsValid}/${d.objectsTotal} missing_or_corrupt=${d.objectsMissingOrCorrupt}`,
          8,
        );
      }
      if (d.reposInvalid > 0) {
        throw new BitDeskError(
          "GIT_ERROR",
          `repos=${d.reposValid}/${d.reposTotal} invalid=${d.reposInvalid}`,
          8,
        );
      }
      const permsLabel = d.permsOk ? "ok" : "warn";
      const line1 = `OK schema=${d.schema} integrity=${d.integrity} fks=${d.foreignKeyErrors} objects=${d.objectsValid}/${d.objectsTotal} repos=${d.reposValid}/${d.reposTotal} perms=${permsLabel} stale_runs=${d.staleRuns}`;
      if (!d.permsOk || d.staleRuns > 0) {
        const issues: string[] = [];
        if (!d.permsOk) issues.push(`perms=${d.permIssues.join(",")}`);
        if (d.staleRuns > 0) issues.push(`stale_runs=${d.staleRuns}`);
        return `${line1}\nWARN ${issues.join(" ")}\nNEXT bk build check recover`;
      }
      return line1;
    }

    if (group === "project") {
      if (action === "add") {
        verifyFlags(p, ["name", "checks"], 3);
        const mode = p.flags.get("checks");
        const r = engine.registerProject({
          path: p.words[2]!,
          name: getFlag(p.flags, "name"),
          ...(mode === undefined
            ? {}
            : { checkMode: mode as "worktree" | "in-repo" }),
        });
        const actualMode = engine.projectCheckMode(r.project.id);
        return `OK project=${r.project.id} binding=${r.binding} checks=${actualMode}`;
      }
      if (action === "set") {
        verifyFlags(p, ["checks"], 3);
        const res = engine.setProjectCheckMode(
          p.words[2]!,
          getFlag(p.flags, "checks"),
        );
        return `OK project=${res.projectId} checks=${res.checkMode}`;
      }
      if (action === "list") {
        verifyFlags(p, ["limit", "cursor"], 2);
        const page = engine.listProjectsPage(
          p.flags.has("limit")
            ? nonnegativeInteger(getFlag(p.flags, "limit"), "limit", 20)
            : 5,
          p.flags.get("cursor"),
        );
        if (page.items.length === 0) return "EMPTY projects";
        const lines = page.items.map(
          (r) =>
            `PROJECT ${r.id} ${r.status} checks=${engine.projectCheckMode(r.id)} "${preview(r.name, 70)}"`,
        );
        if (page.nextCursor) lines.push(`MORE cursor=${page.nextCursor}`);
        return lines.join("\n");
      }
    }

    if (group === "agent") {
      if (action === "register") {
        verifyFlags(p, ["name", "provider", "model"], 2);
        const model = p.flags.get("model");
        const r = engine.registerAgent({
          name: getFlag(p.flags, "name"),
          provider: getFlag(p.flags, "provider"),
          ...(model === undefined ? {} : { model }),
        });
        return `OK agent=${r.id} provider=${preview(r.provider, 40)}`;
      }
      if (action === "enable" || action === "disable") {
        verifyFlags(p, [], 3);
        const r = engine.setAgentEnabled(p.words[2]!, action === "enable");
        return `OK agent=${r.id} enabled=${r.enabled}`;
      }
      if (action === "list") {
        verifyFlags(p, ["limit", "cursor"], 2);
        const page = engine.listAgentsPage(
          p.flags.has("limit")
            ? nonnegativeInteger(getFlag(p.flags, "limit"), "limit", 20)
            : 5,
          p.flags.get("cursor"),
        );
        if (page.items.length === 0) return "EMPTY agents";
        const lines = page.items.map(
          (r) =>
            `AGENT ${r.id} "${preview(r.display_name, 50)}" provider=${preview(r.provider, 50)} enabled=${r.enabled}`,
        );
        if (page.nextCursor) lines.push(`MORE cursor=${page.nextCursor}`);
        return lines.join("\n");
      }
    }

    if (group === "session") {
      if (action === "start") {
        verifyFlags(p, ["agent", "adapter", "external-ref"], 2);
        const adapter = p.flags.get("adapter");
        const externalRef = p.flags.get("external-ref");
        const input = {
          agent: getFlag(p.flags, "agent"),
          ...(adapter === undefined ? {} : { adapter }),
          ...(externalRef === undefined ? {} : { externalRef }),
        };
        const r =
          externalRef !== undefined
            ? engine.ensureSession(input)
            : engine.startSession(input);
        return `OK session=${r.id} agent=${r.agent_id}`;
      }
      if (action === "status") {
        verifyFlags(p, ["session"], 2);
        const r = engine.session(callerSession(p.flags));
        return `SESSION ${r.id} agent=${r.agent_id} state=${r.status}`;
      }
      if (action === "close") {
        verifyFlags(p, ["session", "reason"], 2);
        const r = engine.closeSession(
          callerSession(p.flags),
          p.flags.get("reason") ?? "closed by operator",
        );
        return `OK session=${r.id} state=${r.status}`;
      }
    }

    if (group === "next") {
      verifyFlags(p, ["task", "session", "role", "json"], [1, 2]);
      const caller = callerSession(p.flags);
      let targetTask = p.words[1] ?? p.flags.get("task");
      if (targetTask === undefined) {
        const active = engine.activeAssignmentsForSession(caller);
        if (active.length === 0) {
          return p.bools.has("json")
            ? JSON.stringify({
                status: "idle",
                unread: engine.inboxPage(caller, 1).items.length,
              })
            : "EMPTY assignments";
        }
        if (active.length > 1) {
          if (p.bools.has("json")) {
            return JSON.stringify({
              status: "multiple",
              active: active.map((a) => ({ taskId: a.task_id, role: a.role })),
            });
          }
          const list = active
            .slice(0, 3)
            .map((a) => `${a.task_id}:${a.role}`)
            .join(" ");
          return `MULTIPLE active=${active.length} ${list}\nDO pass task ID: bk next <TASK_ID> --session ${caller}`;
        }
        targetTask = active[0]!.task_id;
      }
      const r = engine.nextForCaller(targetTask, caller, p.flags.get("role"));
      if (p.bools.has("json")) {
        const ctx = engine.taskNextContext(r.task);
        return JSON.stringify({
          task: r.task,
          role: r.role,
          sessionId: r.sessionId,
          context: ctx,
          next: formatTaskNext(engine, r),
        });
      }
      return formatTaskNext(engine, r);
    }

    if (group === "brief") {
      verifyFlags(p, ["task", "session", "since"], [1, 2]);
      const sessionId = p.flags.get("session") ?? process.env.BITDESK_SESSION;
      const taskId = p.words[1] ?? resolveTask(engine, p.words, p.flags, 1);
      const brief = buildBrief(engine, {
        taskId,
        ...(sessionId === undefined ? {} : { sessionId }),
        ...(p.flags.has("since") ? { since: getFlag(p.flags, "since") } : {}),
      });
      return formatBriefText(brief);
    }

    if (group === "export") {
      verifyFlags(p, ["out"], 2);
      const res = exportTaskBundle(
        engine.store,
        p.words[1]!,
        getFlag(p.flags, "out"),
      );
      return `OK exported=${res.taskId} blobs=${res.blobs} bytes=${res.bytes} out=${res.outPath}`;
    }

    if (group === "import") {
      verifyFlags(p, [], 2);
      const res = importTaskBundle(engine.store, p.words[1]!);
      return `OK imported=${res.taskId} blobs=${res.blobs} events=${res.events}`;
    }

    if (group === "status" && !action) {
      verifyFlags(p, ["session", "json"], 1);
      const asJson = p.bools.has("json");
      const explicitSession =
        p.flags.get("session") ?? process.env.BITDESK_SESSION;
      if (!explicitSession) {
        const ov = engine.statusOverview();
        if (asJson) {
          return JSON.stringify({ mode: "operator", ...ov });
        }
        const stages = Object.entries(ov.stageCounts)
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([s, n]) => `${s}=${n}`)
          .join(" ");
        const lines = [
          `STATUS operator open=${ov.openTasks.length} ${stages || "none"}`,
        ];
        for (const t of ov.openTasks) {
          const rolePart = t.roles.length > 0 ? ` [${t.roles.join(",")}]` : "";
          const pausedPart = t.paused === 1 ? " PAUSED" : "";
          lines.push(
            `TASK ${t.id} stage=${t.stage}${pausedPart} "${preview(t.title, 50)}"${rolePart}`,
          );
        }
        const queues = Object.entries(ov.unreadByRole)
          .sort(([a], [b]) => a.localeCompare(b))
          .map(([r, n]) => `${r}=${n}`)
          .join(" ");
        lines.push(
          `INBOX unread=${ov.unreadTotal}${queues ? ` (${queues})` : ""}`,
        );
        if (ov.waitingTasks.length > 0) {
          lines.push(`WAITING ${ov.waitingTasks.join(", ")}`);
        }
        return lines.join("\n");
      }
      const session = engine.session(explicitSession);
      const active = engine.activeAssignmentsForSession(explicitSession);
      const unread = engine.inboxPage(explicitSession, 20).items;
      if (asJson) {
        return JSON.stringify({
          mode: "session",
          session,
          active: active.map((a) => ({
            ...a,
            task: engine.task(a.task_id),
          })),
          unreadCount: unread.length,
        });
      }
      const refPart = session.external_ref
        ? ` ref=${session.external_ref}`
        : "";
      const lines = [
        `SESSION ${session.id} agent=${session.agent_id} state=${session.status}${refPart}`,
      ];
      if (active.length === 0) {
        lines.push("ACTIVE none");
      } else {
        const first = active[0]!;
        const t = engine.task(first.task_id);
        const extra = active.length > 1 ? ` (+${active.length - 1} more)` : "";
        lines.push(
          `ACTIVE ${t.id} "${preview(t.title, 60)}" stage=${t.stage} role=${first.role} version=${t.version}${extra}`,
        );
      }
      lines.push(`INBOX ${unread.length} unread`);
      if (unread.length > 0) {
        lines.push(`NEXT bk inbox --session ${explicitSession}`);
      } else if (active.length > 0) {
        lines.push(
          `NEXT bk next ${active[0]!.task_id} --session ${explicitSession}`,
        );
      }
      return lines.join("\n");
    }

    if (group === "show") {
      verifyFlags(
        p,
        ["session", "step", "lines", "offset", "stdout", "stderr", "out"],
        2,
      );
      const targetId = p.words[1]!;
      const formatObjectExcerpt = (sha256: string): string => {
        const maxLines = p.flags.has("lines")
          ? nonnegativeInteger(
              getFlag(p.flags, "lines"),
              "lines",
              MAX_EXCERPT_LINES,
            )
          : 40;
        const offset = p.flags.has("offset")
          ? nonnegativeInteger(
              getFlag(p.flags, "offset"),
              "offset",
              Number.MAX_SAFE_INTEGER,
            )
          : 0;
        const res = engine.evidenceShow(sha256, maxLines, offset);
        const offsetPart = offset > 0 ? ` offset=${offset}` : "";
        const header = `OBJECT ${res.row.sha256.slice(0, 12)} bytes=${res.row.byte_size}${offsetPart} truncated=${res.truncated ? 1 : 0}`;
        return res.excerpt.length > 0
          ? `${header}\n${sanitizeMultiline(res.excerpt)}`
          : header;
      };
      if (targetId.startsWith("T-")) {
        const r = engine.task(targetId);
        const recent = engine.timelinePage(targetId, 5).items;
        const checks = r.current_contract_id
          ? engine.checkList({ task: targetId })
          : [];
        const lines = [
          `TASK ${r.id} stage=${r.stage} lane=${r.lane} paused=${r.paused} version=${r.version} project=${r.project_id}`,
          `LINKS contract=${r.current_contract_id ?? "-"} plan=${r.current_plan_id ?? "-"} work=${r.current_work_id ?? "-"}`,
          `TITLE ${sanitizeMultiline(r.title)}`,
          `GOAL ${sanitizeMultiline(r.goal)}`,
        ];
        if (r.current_work_id) {
          const wRow = engine.store.db
            .query<{ body_json: string }, [string]>(
              "SELECT body_json FROM artifacts WHERE id=?",
            )
            .get(r.current_work_id);
          if (wRow) {
            try {
              const body = JSON.parse(wRow.body_json) as {
                nextStep?: unknown;
              };
              if (typeof body.nextStep === "string" && body.nextStep.trim()) {
                lines.push(`NEXT_STEP ${sanitizeMultiline(body.nextStep)}`);
              }
            } catch {
              // Ignore malformed legacy body_json.
            }
          }
        }
        if (checks.length > 0) {
          const passed = checks.filter(
            (c) => c.latestRun?.status === "passed",
          ).length;
          const detail = checks
            .map((c) => `${c.check.check_key}:${c.latestRun?.status ?? "none"}`)
            .join(",");
          lines.push(`CHECKS ${passed}/${checks.length} (${detail})`);
        }
        if (recent.length > 0) {
          lines.push("EVENTS");
          for (const ev of recent) {
            lines.push(
              `  E-${ev.seq} ${ev.type} by=${ev.actor_session_id ?? "system"}`,
            );
          }
        }
        return lines.join("\n");
      }
      if (targetId.startsWith("P-")) {
        const r = engine.project(targetId);
        return `PROJECT ${r.id} state=${r.status} checks=${engine.projectCheckMode(r.id)} version=${r.version}\nNAME ${preview(r.name, 120)}`;
      }
      if (targetId.startsWith("RS-") || targetId.startsWith("RD-")) {
        const r = engine.researchShow(targetId);
        const lines: string[] = [];
        if (r.kind === "draft") {
          lines.push(
            `RESEARCH_DRAFT ${r.draft.id} status=${r.draft.status} version=${r.draft.version} task=${r.draft.task_id} contract=${r.draft.contract_id}`,
          );
        } else {
          lines.push(
            `RESEARCH ${r.artifact.id} rev=${r.artifact.revision} task=${r.artifact.task_id} contract=${r.artifact.contract_id}`,
          );
          lines.push(`SUMMARY ${sanitizeMultiline(r.summary)}`);
          if (r.nextStep) {
            lines.push(`NEXT_STEP ${sanitizeMultiline(r.nextStep)}`);
          }
        }
        lines.push(`ITEMS ${r.items.length}`);
        for (const item of r.items) {
          lines.push(
            `ITEM ${item.key} source=${sanitizeMultiline(item.source)} req=${item.reqKey ?? "-"}`,
          );
          lines.push(`  ${sanitizeMultiline(item.summary)}`);
        }
        return lines.join("\n");
      }
      if (targetId.startsWith("PL-")) {
        const stepKey = p.flags.get("step");
        const sessionId = p.flags.get("session");
        const plan = engine.planShow({
          id: targetId,
          ...(stepKey === undefined ? {} : { stepKey }),
        });
        if (plan.selectedStep) {
          return [
            `PLAN ${plan.plan.id} rev=${plan.plan.revision} task=${plan.plan.task_id} step=${plan.selectedStep.key} order=${plan.selectedStep.order}`,
            `TITLE ${sanitizeMultiline(plan.selectedStep.title)}`,
            `REQS ${plan.selectedStep.reqKeys.join(",") || "-"}`,
            `DETAIL ${sanitizeMultiline(plan.selectedStep.detail)}`,
          ].join("\n");
        }
        const lines: string[] = [];
        if (sessionId !== undefined) {
          const r = engine.reviewShow({ artifactId: targetId, sessionId });
          lines.push(
            `ARTIFACT ${r.artifact.id} kind=${r.artifact.kind} rev=${r.artifact.revision} task=${r.artifact.task_id} author=${r.authorAgentId}`,
            `CONTRACT ${r.artifact.contract_id} snapshot=${r.artifact.snapshot_id ?? "-"} checks=${r.passedMandatory}/${r.totalMandatory}`,
            `OPEN_FINDINGS ${r.openFindings}`,
          );
        } else {
          lines.push(
            `PLAN ${plan.plan.id} rev=${plan.plan.revision} task=${plan.plan.task_id} contract=${plan.plan.contract_id}`,
          );
        }
        let planSummary = plan.plan.summary;
        let planNextStep: string | null = null;
        try {
          const parsedBody = JSON.parse(plan.plan.body_json) as {
            summary?: unknown;
            nextStep?: unknown;
          };
          if (typeof parsedBody.summary === "string") {
            planSummary = parsedBody.summary;
          }
          if (typeof parsedBody.nextStep === "string") {
            planNextStep = parsedBody.nextStep;
          }
        } catch {
          // Fallback to column summary.
        }
        lines.push(
          `STEPS ${plan.steps.length} REQS ${plan.coveredReqs.join(",") || "-"}`,
          `SUMMARY ${sanitizeMultiline(planSummary)}`,
        );
        if (planNextStep) {
          lines.push(`NEXT_STEP ${sanitizeMultiline(planNextStep)}`);
        }
        for (const s of plan.steps) {
          lines.push(
            `STEP ${s.key} order=${s.order} reqs=${s.reqKeys.join(",") || "-"} title=${sanitizeMultiline(s.title)}`,
          );
        }
        return lines.join("\n");
      }
      if (targetId.startsWith("W-")) {
        const sessionId = p.flags.get("session") ?? process.env.BITDESK_SESSION;
        const r = engine.reviewShow({
          artifactId: targetId,
          ...(sessionId === undefined ? {} : { sessionId }),
        });
        const workFindings = collectFindings(engine.store, targetId).items;
        let workSummary = r.artifact.summary;
        let workNextStep: string | null = null;
        let bodyCommit: string | null = null;
        let bodyFiles: string[] = [];
        const bodyEvidence: Array<{
          path: string;
          sha256: string;
          byteSize: number;
        }> = [];
        try {
          const body = JSON.parse(r.artifact.body_json) as {
            summary?: unknown;
            nextStep?: unknown;
            commitOid?: unknown;
            changedFiles?: unknown;
            evidence?: unknown;
          };
          if (typeof body.summary === "string") workSummary = body.summary;
          if (typeof body.nextStep === "string") workNextStep = body.nextStep;
          if (typeof body.commitOid === "string") bodyCommit = body.commitOid;
          if (Array.isArray(body.changedFiles)) {
            bodyFiles = body.changedFiles.filter(
              (f): f is string => typeof f === "string",
            );
          }
          if (Array.isArray(body.evidence)) {
            for (const item of body.evidence) {
              if (!item || typeof item !== "object") continue;
              const rec = item as Record<string, unknown>;
              const ep = typeof rec.path === "string" ? rec.path : "";
              const es = typeof rec.sha256 === "string" ? rec.sha256 : "";
              const eb = typeof rec.byteSize === "number" ? rec.byteSize : 0;
              if (ep && es) {
                bodyEvidence.push({ path: ep, sha256: es, byteSize: eb });
              }
            }
          }
        } catch {
          // Ignore malformed legacy body_json.
        }
        const lines = [
          `ARTIFACT ${r.artifact.id} kind=${r.artifact.kind} rev=${r.artifact.revision} task=${r.artifact.task_id} author=${r.authorAgentId}`,
          `CONTRACT ${r.artifact.contract_id} snapshot=${r.artifact.snapshot_id ?? "-"} checks=${r.passedMandatory}/${r.totalMandatory}`,
          `OPEN_FINDINGS ${r.openFindings}`,
          `SUMMARY ${sanitizeMultiline(workSummary)}`,
        ];
        if (workNextStep) {
          lines.push(`NEXT_STEP ${sanitizeMultiline(workNextStep)}`);
        }
        if (bodyCommit) lines.push(`COMMIT ${bodyCommit}`);
        lines.push(
          `FILES ${bodyFiles.length > 0 ? bodyFiles.join(", ") : "-"}`,
        );
        for (const ev of bodyEvidence) {
          lines.push(
            `EVIDENCE ${ev.path} sha=${ev.sha256} bytes=${ev.byteSize}`,
          );
        }
        const openWorkFindings = workFindings.filter(
          (f) => f.status === "open",
        );
        for (const f of openWorkFindings) {
          lines.push(
            `FINDING ${f.id} [${f.severity}] status=${f.status}: ${sanitizeMultiline(f.text)}`,
          );
        }
        return lines.join("\n");
      }
      if (targetId.startsWith("C-") || targetId.startsWith("CD-")) {
        return formatContractDetails(engine.contractShowById(targetId));
      }
      if (targetId.startsWith("CR-")) {
        const wantStdout = p.bools.has("stdout");
        const wantStderr = p.bools.has("stderr");
        usage(
          !(wantStdout && wantStderr),
          "Pass either --stdout or --stderr, not both",
        );
        const { run, check } = engine.checkShow(targetId);
        if (wantStdout) {
          return run.stdout_sha256
            ? formatObjectExcerpt(run.stdout_sha256)
            : "EMPTY stdout";
        }
        if (wantStderr) {
          return run.stderr_sha256
            ? formatObjectExcerpt(run.stderr_sha256)
            : "EMPTY stderr";
        }
        return [
          `CHECK_RUN ${run.id} key=${check.check_key} status=${run.status} attempt=${run.attempt} exit=${run.exit_code ?? "-"} duration_ms=${run.duration_ms ?? "-"}`,
          `TASK ${run.task_id} work=${run.work_artifact_id} snapshot=${run.snapshot_id} error=${run.error_code ?? "-"}`,
          `OBJECTS stdout=${run.stdout_sha256 ?? "-"} stderr=${run.stderr_sha256 ?? "-"}`,
          `SUMMARY ${preview(run.summary ?? "-", 140)}`,
        ].join("\n");
      }
      if (targetId.startsWith("M-")) {
        const r = engine.message(callerSession(p.flags), targetId);
        const senderRef = engine.sessionExternalRef(r.sender_session_id);
        const refPart = senderRef ? ` (ref=${senderRef})` : "";
        return `MSG M-${r.id} from=${r.sender_session_id}${refPart} task=${r.task_id ?? "-"}\nTEXT ${sanitizeMultiline(r.body)}`;
      }
      if (/^[0-9a-f]{7,64}$/.test(targetId)) {
        const sha = engine.resolveObjectSha(targetId);
        if (p.flags.has("out")) {
          const exported = exportObjectToFile(
            engine.store,
            sha,
            getFlag(p.flags, "out"),
          );
          return `OK object=${exported.sha256.slice(0, 12)} bytes=${exported.byteSize} out=${exported.outPath}`;
        }
        return formatObjectExcerpt(sha);
      }
      throw new BitDeskError(
        "INVALID_INPUT",
        `Unrecognized ID prefix for 'bk show': ${targetId}`,
        2,
      );
    }

    if (group === "log") {
      verifyFlags(p, ["task", "session", "limit", "cursor", "json"], [1, 2]);
      let targetTask = p.words[1] ?? p.flags.get("task");
      if (targetTask === undefined) {
        const caller = callerSession(p.flags);
        const active = engine.activeAssignmentsForSession(caller);
        if (active.length === 0) {
          return p.bools.has("json")
            ? JSON.stringify({ items: [], nextCursor: null })
            : "EMPTY events";
        }
        if (active.length > 1) {
          throw new BitDeskError(
            "USAGE",
            "Multiple active tasks; pass task ID to 'bk log <TASK>'",
            2,
          );
        }
        targetTask = active[0]!.task_id;
      }
      const page = engine.timelinePage(
        targetTask,
        p.flags.has("limit")
          ? nonnegativeInteger(getFlag(p.flags, "limit"), "limit", 20)
          : 5,
        p.flags.get("cursor"),
      );
      if (p.bools.has("json")) return JSON.stringify(page);
      if (page.items.length === 0) return "EMPTY events";
      const lines = page.items.map(
        (r) =>
          `EVENT E-${r.seq} ${r.type} by=${r.actor_session_id ?? "system"}`,
      );
      if (page.nextCursor) lines.push(`MORE cursor=${page.nextCursor}`);
      return lines.join("\n");
    }

    if (group === "task") {
      if (action === "new") {
        verifyFlags(p, ["project", "title", "goal", "lane"], 2);
        const taskLane = p.flags.get("lane");
        const projectId =
          p.flags.get("project") ?? projectIdForCwd(engine.store);
        if (!projectId) {
          throw new BitDeskError(
            "USAGE",
            "Missing --project (or run inside a registered Git repo)",
            2,
          );
        }
        const r = engine.createTask({
          project: projectId,
          title: getFlag(p.flags, "title"),
          goal: getFlag(p.flags, "goal"),
          ...(taskLane === undefined ? {} : { lane: taskLane }),
        });
        return `OK task=${r.id} lane=${r.lane} state=${r.stage} version=${r.version}`;
      }
      if (action === "pause" || action === "resume") {
        verifyFlags(p, ["task", "if-version", "reason"], [2, 3]);
        const taskId = chooseTask(p.words, p.flags);
        const r = engine.setTaskPaused({
          task: taskId,
          paused: action === "pause",
          expectedVersion: resolveTaskVersion(engine, taskId, p.flags),
          reason: getFlag(p.flags, "reason"),
        });
        return `OK task=${r.id} paused=${r.paused} version=${r.version}`;
      }
      if (action === "list") {
        verifyFlags(p, ["project", "limit", "cursor"], 2);
        const projectId =
          p.flags.get("project") ?? projectIdForCwd(engine.store);
        if (!projectId) {
          throw new BitDeskError(
            "USAGE",
            "Missing --project (or run inside a registered Git repo)",
            2,
          );
        }
        const page = engine.listTasksPage(
          projectId,
          p.flags.has("limit")
            ? nonnegativeInteger(getFlag(p.flags, "limit"), "limit", 20)
            : 5,
          p.flags.get("cursor"),
        );
        if (page.items.length === 0) return "EMPTY tasks";
        const lines = page.items.map(
          (r) => `TASK ${r.id} ${r.stage} "${preview(r.title, 60)}"`,
        );
        if (page.nextCursor) lines.push(`MORE cursor=${page.nextCursor}`);
        return lines.join("\n");
      }
      if (action === "depend") {
        const sub = p.words[2];
        const taskArg = chooseSubTask(p.words, p.flags);
        usage(taskArg !== undefined, "Missing task ID");
        if (sub === "add") {
          verifyFlags(p, ["task", "on", "kind", "if-version"], [3, 4]);
          const kindFlag = p.flags.get("kind");
          const res = engine.addDependency({
            task: taskArg,
            dependsOn: getFlag(p.flags, "on"),
            ...(kindFlag === undefined ? {} : { kind: kindFlag }),
            expectedVersion: resolveTaskVersion(engine, taskArg, p.flags),
          });
          return `OK dep=${res.edge.task_id}->${res.edge.depends_on_task_id} kind=${res.edge.dependency_kind} version=${res.taskVersion}`;
        }
        if (sub === "remove") {
          verifyFlags(p, ["task", "on", "if-version"], [3, 4]);
          const res = engine.removeDependency({
            task: taskArg,
            dependsOn: getFlag(p.flags, "on"),
            expectedVersion: resolveTaskVersion(engine, taskArg, p.flags),
          });
          return `OK dep_removed=${taskArg}->${getFlag(p.flags, "on")} version=${res.taskVersion}`;
        }
      }
      if (action === "graph") {
        verifyFlags(p, ["project"], 2);
        const waves = engine.projectSchedule(getFlag(p.flags, "project"));
        if (waves.length === 0) return "EMPTY graph";
        const lines: string[] = [];
        for (const w of waves) {
          const mode = w.wave === 1 ? "parallel" : "serial";
          for (const item of w.tasks) {
            const deps =
              item.dependsOn.length > 0
                ? ` deps=${item.dependsOn.join(",")}`
                : "";
            lines.push(
              `WAVE ${w.wave} [${mode}] ${item.task.id} ${item.status} stage=${item.task.stage}${deps}`,
            );
          }
        }
        return lines.join("\n");
      }
      if (action === "assign") {
        verifyFlags(p, ["task", "to", "role", "if-version"], [2, 3]);
        const taskId = chooseTask(p.words, p.flags);
        let targetRole = p.flags.get("role");
        if (targetRole === undefined) {
          const cat = categoryForStage(engine.task(taskId).stage);
          if (!cat) {
            throw new BitDeskError(
              "USAGE",
              "Pass --role ROLE (cannot infer role for this task stage)",
              2,
            );
          }
          targetRole = roleCategoryToInternal(cat);
        }
        const r = engine.assign({
          task: taskId,
          session: getFlag(p.flags, "to"),
          role: targetRole,
          expectedVersion: resolveTaskVersion(engine, taskId, p.flags),
        });
        return `OK assignment=${r.id} role=${r.role} epoch=${r.lease_epoch} status=${r.status}`;
      }
      if (action === "revoke") {
        verifyFlags(p, ["task", "role", "if-version", "reason"], [2, 3]);
        const taskId = chooseTask(p.words, p.flags);
        const r = engine.revoke({
          task: taskId,
          role: getFlag(p.flags, "role"),
          expectedVersion: resolveTaskVersion(engine, taskId, p.flags),
          reason: getFlag(p.flags, "reason"),
        });
        return `OK assignment=${r.id} status=${r.status}`;
      }
      if (action === "cancel") {
        verifyFlags(p, ["task", "if-version", "reason"], [2, 3]);
        const taskId = chooseTask(p.words, p.flags);
        const r = engine.cancelTask({
          task: taskId,
          expectedVersion: resolveTaskVersion(engine, taskId, p.flags),
          reason: getFlag(p.flags, "reason"),
        });
        return `OK task=${r.id} state=${r.stage} version=${r.version}`;
      }
      if (action === "deliver") {
        verifyFlags(
          p,
          ["task", "kind", "ref", "note", "if-version", "key", "session"],
          [2, 3],
        );
        const key = p.flags.get("key");
        const taskId = resolveTask(engine, p.words, p.flags);
        const r = engine.deliverTask({
          task: taskId,
          kind: getFlag(p.flags, "kind"),
          ref: getFlag(p.flags, "ref"),
          note: getFlag(p.flags, "note"),
          expectedVersion: resolveTaskVersion(engine, taskId, p.flags),
          session: actorSession(p.flags),
          ...(key === undefined ? {} : { key }),
        });
        return r.outputText;
      }
      if (action === "claim" || action === "release") {
        verifyFlags(p, ["task", "role", "session"], [2, 3]);
        const input = {
          task:
            action === "release"
              ? resolveTask(engine, p.words, p.flags)
              : chooseTask(p.words, p.flags),
          session: callerSession(p.flags),
          role: getFlag(p.flags, "role"),
        };
        const r =
          action === "claim"
            ? engine.claim(input)
            : engine.releaseAssignment(input);
        return action === "claim"
          ? `OK assignment=${r.id} role=${r.role} epoch=${r.lease_epoch} status=${r.status}`
          : `OK assignment=${r.id} status=${r.status}`;
      }
      if (action === "heartbeat") {
        verifyFlags(p, ["task", "session", "role"], [2, 3]);
        const r = engine.heartbeat(
          resolveTask(engine, p.words, p.flags),
          callerSession(p.flags),
          p.flags.get("role"),
        );
        return `OK assignment=${r.id} lease=renewed`;
      }
    }

    const wfOut = dispatchWorkflowGroup(group, action, p, engine);
    if (wfOut !== null) return wfOut;

    if (group === "message" && action === "send") {
      verifyFlags(
        p,
        ["to", "text", "text-file", "file", "task", "key", "session"],
        2,
      );
      const from = callerSession(p.flags);
      let task = p.flags.get("task");
      let to = p.flags.get("to");
      if (to !== undefined && to.startsWith("role:")) {
        if (task === undefined) {
          const active = engine.activeAssignmentsForSession(from);
          if (active.length === 1) task = active[0]!.task_id;
          else {
            throw new BitDeskError(
              "USAGE",
              "Pass --task ID when using --to role:<ROLE>",
              2,
            );
          }
        }
        to = resolveRoleRecipient(engine.store, task, to);
      } else if (to === undefined) {
        if (task === undefined) {
          const active = engine.activeAssignmentsForSession(from);
          if (active.length === 1) {
            task = active[0]!.task_id;
          } else {
            throw new BitDeskError(
              "USAGE",
              "Pass --to SESSION (auto-routing requires 1 active task)",
              2,
            );
          }
        }
        const resolved = resolveAutoRecipient(engine.store, {
          taskId: task,
          senderSessionId: from,
        });
        if (!resolved) {
          throw new BitDeskError(
            "USAGE",
            `No target role assigned on ${task}; pass --to SESSION`,
            2,
          );
        }
        to = resolved;
      }
      const key = p.flags.get("key");
      let body = resolveTextInput(
        p.flags.get("text"),
        p.flags.get("text-file"),
        "message text",
        16000,
      );
      if (p.flags.has("file")) {
        const filePaths = getFlag(p.flags, "file")
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean);
        const attached = attachMessageFiles(engine.store, filePaths);
        const suffix = attached
          .map(
            (a) =>
              `\n[attachment:${a.name} sha=${a.sha256} bytes=${a.byteSize}]`,
          )
          .join("");
        body = `${body}${suffix}`;
      }
      const r = engine.send({
        from,
        to,
        body,
        ...(task === undefined ? {} : { task }),
        ...(key === undefined ? {} : { key }),
      });
      return `OK message=M-${r.id} to=${r.target_session_id} status=${r.acknowledged_at === null ? "queued" : "acked"}`;
    }

    if (group === "inbox") {
      if (action === "ack") {
        verifyFlags(p, ["session"], 3);
        const r = engine.acknowledge(callerSession(p.flags), p.words[2]!);
        return `OK message=M-${r.id} status=acked`;
      }
      if (!action) {
        verifyFlags(p, ["limit", "cursor", "session", "json"], 1);
        const max = p.flags.has("limit")
          ? nonnegativeInteger(getFlag(p.flags, "limit"), "limit", 20)
          : 5;
        const page = engine.inboxPage(
          callerSession(p.flags),
          max,
          p.flags.get("cursor"),
        );
        if (p.bools.has("json")) return JSON.stringify(page);
        if (page.items.length === 0) return "EMPTY inbox";
        const lines = page.items.map(
          (r) =>
            `MSG M-${r.id} task=${r.task_id ?? "-"} from=${r.sender_session_id} "${preview(r.body, 90)}"`,
        );
        if (page.nextCursor) lines.push(`MORE cursor=${page.nextCursor}`);
        return lines.join("\n");
      }
    }

    throw new BitDeskError("USAGE", "Unknown command; run 'bk help'", 2);
  } finally {
    store.close();
  }
}

export async function dispatchAsync(
  args: string[],
  envHome?: string,
): Promise<string> {
  const rewritten = rewriteRoleArgs(args);
  if (rewritten) {
    const out = await dispatchAsyncCore(rewritten.targetArgs, envHome, true);
    return appendNoticeIfRole(out, rewritten.category, args, envHome);
  }
  return dispatchAsyncCore(args, envHome, false);
}

async function dispatchAsyncCore(
  args: string[],
  envHome: string | undefined,
  skipRoleRewrite: boolean,
): Promise<string> {
  const p = parseCliArgs(args);
  const [group, action] = p.words;
  if (!skipRoleRewrite && group && group in LEGACY_REDIRECTS) {
    throw new BitDeskError(
      "USAGE",
      `Command '${group}' was removed; use '${LEGACY_REDIRECTS[group]}'`,
      2,
    );
  }
  if (
    !skipRoleRewrite &&
    group &&
    isRoleCategory(group) &&
    (action === "add" || action === "edit" || action === "finish")
  ) {
    const home = envHome ?? p.flags.get("home");
    const store = new Store(home === undefined ? {} : { home });
    const engine = new Engine(store);
    try {
      const res = await handleSimpleRoleCommand(group, action, p, engine);
      if (res !== null) return res;
    } finally {
      store.close();
    }
  }
  if (group === "check" && action === "run" && !p.bools.has("help")) {
    verifyFlags(
      p,
      ["task", "check", "all", "session", "in-repo", "detached"],
      [2, 3],
    );
    const hasCheck = p.flags.has("check");
    const hasAll = p.bools.has("all");
    const hasInRepo = p.bools.has("in-repo");
    const hasDetached = p.bools.has("detached");
    usage(
      !(hasInRepo && hasDetached),
      "Pass either --in-repo or --detached, not both",
    );
    const inRepoOpt = hasInRepo
      ? { inRepo: true }
      : hasDetached
        ? { inRepo: false }
        : {};
    usage(
      (hasCheck ? 1 : 0) + (hasAll ? 1 : 0) === 1,
      "Pass either --check KEY or --all",
    );
    const home = envHome ?? p.flags.get("home");
    const store = new Store(home === undefined ? {} : { home });
    const engine = new Engine(store);
    try {
      const taskId = resolveTask(engine, p.words, p.flags);
      const sessionId = actorSession(p.flags);
      if (hasAll) {
        const res = await engine.checkRun({
          task: taskId,
          all: true,
          session: sessionId,
          ...inRepoOpt,
        });
        if (res.mode !== "all") {
          throw new BitDeskError("INTERNAL", "Unexpected check result", 9);
        }
        return `OK checks=${res.total} passed=${res.passed} failed=${res.failed} stage=${res.task.stage}`;
      }
      const res = await engine.checkRun({
        task: taskId,
        checkKey: getFlag(p.flags, "check"),
        session: sessionId,
        ...inRepoOpt,
      });
      if (res.mode !== "single") {
        throw new BitDeskError("INTERNAL", "Unexpected check result", 9);
      }
      return `OK check=${res.run.id} key=${res.check.check_key} status=${res.run.status} exit=${res.run.exit_code ?? "-"} stage=${res.task.stage}`;
    } finally {
      store.close();
    }
  }
  if (group === "watch" && !p.bools.has("help")) {
    verifyFlags(p, ["task", "since", "timeout", "json"], [1, 2]);
    const home = envHome ?? p.flags.get("home");
    const taskFilter = p.words[1] ?? p.flags.get("task");
    const timeoutSec = p.flags.has("timeout")
      ? nonnegativeInteger(getFlag(p.flags, "timeout"), "timeout")
      : 30;
    const asJson = p.bools.has("json");
    const deadline =
      timeoutSec === 0 ? Infinity : Date.now() + timeoutSec * 1000;
    const store = new Store(home === undefined ? {} : { home });
    try {
      let lastSeq = p.flags.has("since")
        ? nonnegativeInteger(getFlag(p.flags, "since"), "since")
        : (store.db
            .query<{ max_seq: number | null }, []>(
              "SELECT MAX(seq) AS max_seq FROM events",
            )
            .get()?.max_seq ?? 0);
      const emitted: string[] = [];
      while (Date.now() <= deadline) {
        const rows = taskFilter
          ? store.db
              .query<EventRow, [string, number]>(
                "SELECT * FROM events WHERE task_id=? AND seq > ? ORDER BY seq ASC LIMIT 50",
              )
              .all(taskFilter, lastSeq)
          : store.db
              .query<EventRow, [number]>(
                "SELECT * FROM events WHERE seq > ? ORDER BY seq ASC LIMIT 50",
              )
              .all(lastSeq);
        if (rows.length > 0) {
          for (const ev of rows) {
            lastSeq = ev.seq;
            emitted.push(
              asJson
                ? JSON.stringify(ev)
                : `EVENT E-${ev.seq} task=${ev.task_id ?? "-"} ${ev.type} by=${ev.actor_session_id ?? "system"}`,
            );
          }
          return emitted.join("\n");
        }
        if (Date.now() >= deadline) break;
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
      return asJson ? JSON.stringify({ events: [], lastSeq }) : "EMPTY watch";
    } finally {
      store.close();
    }
  }
  if (
    group === "inbox" &&
    !action &&
    p.bools.has("wait") &&
    !p.bools.has("help")
  ) {
    verifyFlags(
      p,
      ["limit", "cursor", "session", "json", "wait", "timeout"],
      1,
    );
    const home = envHome ?? p.flags.get("home");
    const sessionId = callerSession(p.flags);
    const max = p.flags.has("limit")
      ? nonnegativeInteger(getFlag(p.flags, "limit"), "limit", 20)
      : 5;
    const timeoutSec = p.flags.has("timeout")
      ? nonnegativeInteger(getFlag(p.flags, "timeout"), "timeout")
      : 30;
    const deadline =
      timeoutSec === 0 ? Infinity : Date.now() + timeoutSec * 1000;
    const store = new Store(home === undefined ? {} : { home });
    const engine = new Engine(store);
    try {
      while (true) {
        const page = engine.inboxPage(sessionId, max, p.flags.get("cursor"));
        if (page.items.length > 0 || Date.now() >= deadline) {
          if (p.bools.has("json")) return JSON.stringify(page);
          if (page.items.length === 0) return "EMPTY inbox";
          const lines = page.items.map(
            (r) =>
              `MSG M-${r.id} task=${r.task_id ?? "-"} from=${r.sender_session_id} "${preview(r.body, 90)}"`,
          );
          if (page.nextCursor) lines.push(`MORE cursor=${page.nextCursor}`);
          return lines.join("\n");
        }
        await new Promise((resolve) => setTimeout(resolve, 250));
      }
    } finally {
      store.close();
    }
  }
  if (group === "web" && !action && !p.bools.has("help")) {
    verifyFlags(p, ["host", "port"], 1);
    const home = envHome ?? p.flags.get("home");
    const host = p.flags.has("host") ? getFlag(p.flags, "host") : "127.0.0.1";
    const port = p.flags.has("port")
      ? nonnegativeInteger(getFlag(p.flags, "port"), "port", 65535)
      : 4310;
    const server = startWebServer({
      ...(home === undefined ? {} : { home }),
      host,
      port,
    });
    console.log(`OK web url=${server.url} (Ctrl+C or close terminal to stop)`);
    await new Promise<void>((resolve) => {
      const shutdown = () => {
        process.off("SIGINT", shutdown);
        process.off("SIGTERM", shutdown);
        process.off("SIGHUP", shutdown);
        server.stop();
        resolve();
      };
      process.on("SIGINT", shutdown);
      process.on("SIGTERM", shutdown);
      process.on("SIGHUP", shutdown);
    });
    return "OK web stopped";
  }
  return dispatchCore(args, envHome, skipRoleRewrite);
}

if (import.meta.main) {
  try {
    console.log(await dispatchAsync(process.argv.slice(2)));
  } catch (error) {
    const failure = classify(error);
    console.error(`ERR ${failure.code} ${preview(failure.message, 180)}`);
    if (failure.next) console.error(`NEXT ${failure.next}`);
    if (process.env.BITDESK_DEBUG === "1") console.error(error);
    process.exitCode = failure.exitCode;
  }
}
