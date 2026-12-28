#!/usr/bin/env bun
import {
  HELP,
  actorSession,
  callerSession,
  chooseSubTask,
  chooseTask,
  getFlag,
  parseCliArgs,
  sanitizeMultiline,
  usage,
  verifyFlags,
} from "./cli_parser.ts";
import { dispatchWorkflowGroup, formatTaskNext } from "./cli_workflow.ts";
import { Store, homePath } from "./db.ts";
import { Engine } from "./engine.ts";
import { BitDeskError, classify } from "./errors.ts";
import { SCHEMA_VERSION } from "./migrations.ts";
import { nonnegativeInteger, preview, resolveTextInput } from "./validation.ts";

export { parseCliArgs } from "./cli_parser.ts";

export function dispatch(args: string[], envHome?: string): string {
  const p = parseCliArgs(args);
  const [group, action] = p.words;
  if (!group || group === "help" || group === "--help") return HELP.trimEnd();
  if (group === "version" && !action) {
    verifyFlags(p, [], 1);
    return `bk v0.0.1 schema=${SCHEMA_VERSION}`;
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
                600,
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
        return `${line1}\nWARN ${issues.join(" ")}\nNEXT bk check recover`;
      }
      return line1;
    }

    if (group === "project") {
      if (action === "add") {
        verifyFlags(p, ["name"], 3);
        const r = engine.registerProject({
          path: p.words[2]!,
          name: getFlag(p.flags, "name"),
        });
        return `OK project=${r.project.id} binding=${r.binding}`;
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
          (r) => `PROJECT ${r.id} ${r.status} "${preview(r.name, 70)}"`,
        );
        if (page.nextCursor) lines.push(`MORE cursor=${page.nextCursor}`);
        return lines.join("\n");
      }
      if (action === "show") {
        verifyFlags(p, [], 3);
        const r = engine.project(p.words[2]!);
        return `PROJECT ${r.id} state=${r.status} version=${r.version}\nNAME ${preview(r.name, 120)}`;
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
      if (action === "start" || action === "ensure") {
        verifyFlags(p, ["agent", "adapter", "external-ref"], 2);
        const adapter = p.flags.get("adapter");
        const externalRef = p.flags.get("external-ref");
        const input = {
          agent: getFlag(p.flags, "agent"),
          ...(adapter === undefined ? {} : { adapter }),
          ...(externalRef === undefined ? {} : { externalRef }),
        };
        const r =
          action === "ensure"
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
      verifyFlags(p, ["task", "session", "role"], [1, 2]);
      const caller = callerSession(p.flags);
      let targetTask = p.words[1] ?? p.flags.get("task");
      if (targetTask === undefined) {
        const active = engine.activeAssignmentsForSession(caller);
        if (active.length === 0) return "EMPTY assignments";
        if (active.length > 1) {
          const list = active
            .slice(0, 3)
            .map((a) => `${a.task_id}:${a.role}`)
            .join(" ");
          return `MULTIPLE active=${active.length} ${list}\nDO pass task ID: bk next <TASK_ID> --session ${caller}`;
        }
        targetTask = active[0]!.task_id;
      }
      const r = engine.nextForCaller(targetTask, caller, p.flags.get("role"));
      return formatTaskNext(engine, r);
    }

    if (group === "task") {
      if (action === "new") {
        verifyFlags(p, ["project", "title", "goal", "lane"], 2);
        const taskLane = p.flags.get("lane");
        const r = engine.createTask({
          project: getFlag(p.flags, "project"),
          title: getFlag(p.flags, "title"),
          goal: getFlag(p.flags, "goal"),
          ...(taskLane === undefined ? {} : { lane: taskLane }),
        });
        return `OK task=${r.id} lane=${r.lane} state=${r.stage} version=${r.version}`;
      }
      if (action === "pause" || action === "resume") {
        verifyFlags(p, ["task", "if-version", "reason"], [2, 3]);
        const r = engine.setTaskPaused({
          task: chooseTask(p.words, p.flags),
          paused: action === "pause",
          expectedVersion: nonnegativeInteger(
            getFlag(p.flags, "if-version"),
            "if-version",
          ),
          reason: getFlag(p.flags, "reason"),
        });
        return `OK task=${r.id} paused=${r.paused} version=${r.version}`;
      }
      if (action === "list") {
        verifyFlags(p, ["project", "limit", "cursor"], 2);
        const page = engine.listTasksPage(
          getFlag(p.flags, "project"),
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
            expectedVersion: nonnegativeInteger(
              getFlag(p.flags, "if-version"),
              "if-version",
            ),
          });
          return `OK dep=${res.edge.task_id}->${res.edge.depends_on_task_id} kind=${res.edge.dependency_kind} version=${res.taskVersion}`;
        }
        if (sub === "remove") {
          verifyFlags(p, ["task", "on", "if-version"], [3, 4]);
          const res = engine.removeDependency({
            task: taskArg,
            dependsOn: getFlag(p.flags, "on"),
            expectedVersion: nonnegativeInteger(
              getFlag(p.flags, "if-version"),
              "if-version",
            ),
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
      if (action === "show") {
        verifyFlags(p, [], 3);
        const r = engine.task(p.words[2]!);
        return `TASK ${r.id} stage=${r.stage} lane=${r.lane} paused=${r.paused} version=${r.version} project=${r.project_id}\nGOAL ${preview(r.goal, 110)}`;
      }
      if (action === "assign") {
        verifyFlags(p, ["task", "to", "role", "if-version"], [2, 3]);
        const r = engine.assign({
          task: chooseTask(p.words, p.flags),
          session: getFlag(p.flags, "to"),
          role: getFlag(p.flags, "role"),
          expectedVersion: nonnegativeInteger(
            getFlag(p.flags, "if-version"),
            "if-version",
          ),
        });
        return `OK assignment=${r.id} role=${r.role} epoch=${r.lease_epoch} status=${r.status}`;
      }
      if (action === "revoke") {
        verifyFlags(p, ["task", "role", "if-version", "reason"], [2, 3]);
        const r = engine.revoke({
          task: chooseTask(p.words, p.flags),
          role: getFlag(p.flags, "role"),
          expectedVersion: nonnegativeInteger(
            getFlag(p.flags, "if-version"),
            "if-version",
          ),
          reason: getFlag(p.flags, "reason"),
        });
        return `OK assignment=${r.id} status=${r.status}`;
      }
      if (action === "cancel") {
        verifyFlags(p, ["task", "if-version", "reason"], [2, 3]);
        const r = engine.cancelTask({
          task: chooseTask(p.words, p.flags),
          expectedVersion: nonnegativeInteger(
            getFlag(p.flags, "if-version"),
            "if-version",
          ),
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
        const r = engine.deliverTask({
          task: chooseTask(p.words, p.flags),
          kind: getFlag(p.flags, "kind"),
          ref: getFlag(p.flags, "ref"),
          note: getFlag(p.flags, "note"),
          expectedVersion: nonnegativeInteger(
            getFlag(p.flags, "if-version"),
            "if-version",
          ),
          session: actorSession(p.flags),
          ...(key === undefined ? {} : { key }),
        });
        return r.outputText;
      }
      if (action === "claim" || action === "release") {
        verifyFlags(p, ["task", "role", "session"], [2, 3]);
        const input = {
          task: chooseTask(p.words, p.flags),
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
          chooseTask(p.words, p.flags),
          callerSession(p.flags),
          p.flags.get("role"),
        );
        return `OK assignment=${r.id} lease=renewed`;
      }
      if (action === "next") {
        verifyFlags(p, ["task", "session", "role"], [2, 3]);
        const r = engine.nextForCaller(
          chooseTask(p.words, p.flags),
          callerSession(p.flags),
          p.flags.get("role"),
        );
        return formatTaskNext(engine, r);
      }
      if (action === "timeline") {
        verifyFlags(p, ["task", "limit", "cursor"], [2, 3]);
        const page = engine.timelinePage(
          chooseTask(p.words, p.flags),
          p.flags.has("limit")
            ? nonnegativeInteger(getFlag(p.flags, "limit"), "limit", 20)
            : 5,
          p.flags.get("cursor"),
        );
        if (page.items.length === 0) return "EMPTY events";
        const lines = page.items.map(
          (r) =>
            `EVENT E-${r.seq} ${r.type} by=${r.actor_session_id ?? "system"}`,
        );
        if (page.nextCursor) lines.push(`MORE cursor=${page.nextCursor}`);
        return lines.join("\n");
      }
    }

    const wfOut = dispatchWorkflowGroup(group, action, p, engine);
    if (wfOut !== null) return wfOut;

    if (group === "message" && action === "send") {
      verifyFlags(p, ["to", "text", "text-file", "task", "key", "session"], 2);
      const task = p.flags.get("task");
      const key = p.flags.get("key");
      const body = resolveTextInput(
        p.flags.get("text"),
        p.flags.get("text-file"),
        "message text",
        16000,
      );
      const r = engine.send({
        from: callerSession(p.flags),
        to: getFlag(p.flags, "to"),
        body,
        ...(task === undefined ? {} : { task }),
        ...(key === undefined ? {} : { key }),
      });
      return `OK message=M-${r.id} to=${r.target_session_id} status=${r.acknowledged_at === null ? "queued" : "acked"}`;
    }

    if (group === "inbox") {
      if (action === "show") {
        verifyFlags(p, ["session"], 3);
        const r = engine.message(callerSession(p.flags), p.words[2]!);
        return `MSG M-${r.id} from=${r.sender_session_id} task=${r.task_id ?? "-"}\nTEXT ${sanitizeMultiline(r.body)}`;
      }
      if (action === "ack") {
        verifyFlags(p, ["session"], 3);
        const r = engine.acknowledge(callerSession(p.flags), p.words[2]!);
        return `OK message=M-${r.id} status=acked`;
      }
      if (!action) {
        verifyFlags(p, ["limit", "cursor", "session"], 1);
        const max = p.flags.has("limit")
          ? nonnegativeInteger(getFlag(p.flags, "limit"), "limit", 20)
          : 5;
        const page = engine.inboxPage(
          callerSession(p.flags),
          max,
          p.flags.get("cursor"),
        );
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
  const p = parseCliArgs(args);
  const [group, action] = p.words;
  if (group === "check" && action === "run") {
    verifyFlags(p, ["task", "check", "all", "session"], [2, 3]);
    const hasCheck = p.flags.has("check");
    const hasAll = p.bools.has("all");
    usage(
      (hasCheck ? 1 : 0) + (hasAll ? 1 : 0) === 1,
      "Pass either --check KEY or --all",
    );
    const home = envHome ?? p.flags.get("home");
    const store = new Store(home === undefined ? {} : { home });
    const engine = new Engine(store);
    try {
      const taskId = chooseTask(p.words, p.flags);
      const sessionId = actorSession(p.flags);
      if (hasAll) {
        const res = await engine.checkRun({
          task: taskId,
          all: true,
          session: sessionId,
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
      });
      if (res.mode !== "single") {
        throw new BitDeskError("INTERNAL", "Unexpected check result", 9);
      }
      return `OK check=${res.run.id} key=${res.check.check_key} status=${res.run.status} exit=${res.run.exit_code ?? "-"} stage=${res.task.stage}`;
    } finally {
      store.close();
    }
  }
  return dispatch(args, envHome);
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
