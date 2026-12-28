#!/usr/bin/env bun
import { Store, homePath } from "./db.ts";
import { Engine } from "./engine.ts";
import { BitDeskError, classify } from "./errors.ts";
import { SCHEMA_VERSION } from "./migrations.ts";
import { nonnegativeInteger, preview, resolveTextInput } from "./validation.ts";

function sanitizeMultiline(value: string): string {
  return Array.from(value, (char) => {
    const c = char.charCodeAt(0);
    return c === 127 || (c < 32 && c !== 9 && c !== 10 && c !== 13)
      ? " "
      : char;
  })
    .join("")
    .trimEnd();
}

const HELP = `bk (bitdesk) v0.0.1 — compact CLI-first agent collaboration
  bk init [--home PATH]
  bk migrate [--home PATH]
  bk start [--path DIR] --title TEXT --goal TEXT [--lane patch|feature] [--to SESSION] [--role ROLE] -- ARGV...
  bk next [TASK] --session ID [--role ROLE]
  bk backup [--out DIR] | restore DIR [--force]
  bk doctor | version
  bk project add PATH --name NAME
  bk project list [--limit N] [--cursor C] | project show ID
  bk agent register --name NAME --provider PROVIDER [--model MODEL]
  bk agent list [--limit N] [--cursor C] | agent enable ID | agent disable ID
  bk session start --agent ID [--adapter cli] [--external-ref REF]
  bk session ensure --agent ID [--adapter cli] [--external-ref REF]
  bk session status --session ID | session close --session ID [--reason TEXT]
  bk task new --project ID --title TEXT --goal TEXT [--lane patch|feature]
  bk task list --project ID [--limit N] [--cursor C] | task show ID
  bk task depend (add|remove) TASK --on DEP_TASK [--kind verified|delivered] --if-version N
  bk task graph --project ID
  bk task assign ID --to SESSION --role ROLE --if-version N
  bk task revoke ID --role ROLE --if-version N --reason TEXT
  bk task pause ID --if-version N --reason TEXT | task resume ID --if-version N --reason TEXT
  bk task cancel ID --if-version N --reason TEXT
  bk task deliver [ID] --kind handoff|merge|deploy --ref REF --note TEXT --if-version N [--key KEY]
  bk task claim ID --role ROLE --session ID
  bk task release ID --role ROLE --session ID
  bk task heartbeat ID --session ID [--role ROLE]
  bk task next ID --session ID [--role ROLE]
  bk task timeline ID [--limit N] [--cursor C]
  bk contract start ID [--revise --if-version N] [--session ID] [--waive-research REASON]
  bk contract show ID
  bk contract req add ID --key K --title T (--text D | --text-file F) [--optional] [--if-draft-version N] [--session ID]
  bk contract req remove ID --key K [--if-draft-version N] [--session ID]
  bk contract check add ID --key K --title T --reqs K1,K2 [--cwd REL] [--timeout SEC] [--optional] [--if-draft-version N] [--session ID] -- ARGV...
  bk contract check remove ID --key K [--if-draft-version N] [--session ID]
  bk contract seal ID --if-draft-version N --if-version M [--session ID]
  bk research add [TASK] --key K --source S (--text D | --text-file F) [--req R] [--if-draft-version N] [--session ID]
  bk research submit [TASK] --summary S --if-version N [--if-draft-version M] [--session ID] [--key KEY]
  bk plan step add [TASK] --key K --title T (--text D | --text-file F) [--reqs K1,K2] [--if-draft-version N] [--session ID]
  bk plan step list [TASK] | plan show ID [--step KEY]
  bk plan submit [TASK] --summary S --if-version N [--if-draft-version M] [--session ID] [--key KEY]
  bk work submit [TASK] --summary S --if-version N --session ID [--worktree PATH] [--key KEY]
  bk check list [TASK] [--work ID] | check show CR-... | check recover [TASK]
  bk check run [TASK] (--check KEY | --all) [--session ID]
  bk evidence show SHA256 [--lines N]
  bk review show ID [--session ID]
  bk review finding add ID --severity S (--text D | --text-file F) [--req R] --session ID
  bk review finding resolve --finding F-... --artifact ID --resolution R (--text D | --text-file F) [--session ID]
  bk review approve ID --note N --if-version N --session ID [--key KEY]
  bk review reject ID --note N --if-version N --session ID [--key KEY]
  bk message send --to SESSION (--text TEXT | --text-file F) --session ID [--task ID] [--key KEY]
  bk inbox --session ID [--limit N] [--cursor C]
  bk inbox show MESSAGE --session ID
  bk inbox ack MESSAGE --session ID
Default output is short plain text. No JSON or long logs.`;

const ALLOWED = new Set([
  "home",
  "session",
  "name",
  "provider",
  "model",
  "agent",
  "adapter",
  "external-ref",
  "project",
  "title",
  "goal",
  "lane",
  "role",
  "to",
  "if-version",
  "if-draft-version",
  "waive-research",
  "reqs",
  "cwd",
  "timeout",
  "task",
  "text",
  "text-file",
  "key",
  "limit",
  "cursor",
  "reason",
  "summary",
  "worktree",
  "work",
  "check",
  "lines",
  "severity",
  "req",
  "note",
  "kind",
  "ref",
  "source",
  "step",
  "finding",
  "artifact",
  "resolution",
  "out",
  "path",
  "on",
]);

const BOOLEAN_FLAGS = new Set(["optional", "all", "revise", "force"]);

type Parsed = {
  words: string[];
  flags: Map<string, string>;
  bools: Set<string>;
  passthrough: string[];
};

export function parseCliArgs(argv: string[]): Parsed {
  const words: string[] = [];
  const flags = new Map<string, string>();
  const bools = new Set<string>();
  const passthrough: string[] = [];
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === undefined) continue;
    if (arg === "--") {
      passthrough.push(...argv.slice(i + 1));
      break;
    }
    if (!arg.startsWith("--")) {
      words.push(arg);
      continue;
    }
    const flag = arg.slice(2);
    if (BOOLEAN_FLAGS.has(flag)) {
      if (bools.has(flag)) {
        throw new BitDeskError("USAGE", `Duplicate flag --${flag}`, 2);
      }
      bools.add(flag);
      continue;
    }
    if (!ALLOWED.has(flag) || flags.has(flag)) {
      throw new BitDeskError("USAGE", `Unknown or duplicate flag --${flag}`, 2);
    }
    const value = argv[i + 1];
    if (value === undefined || value.startsWith("--")) {
      throw new BitDeskError("USAGE", `Missing value for --${flag}`, 2);
    }
    flags.set(flag, value);
    i++;
  }
  return { words, flags, bools, passthrough };
}

function usage(condition: boolean, message: string): asserts condition {
  if (!condition) throw new BitDeskError("USAGE", message, 2);
}

function get(flags: Map<string, string>, name: string): string {
  const value = flags.get(name);
  if (value === undefined)
    throw new BitDeskError("USAGE", `Missing --${name}`, 2);
  return value;
}

function sid(flags: Map<string, string>): string {
  const id = flags.get("session") ?? process.env.BITDESK_SESSION;
  if (!id)
    throw new BitDeskError(
      "SESSION_REQUIRED",
      "Pass --session ID or BITDESK_SESSION",
      6,
    );
  return id;
}

function chooseTask(words: string[], flags: Map<string, string>): string {
  const positional = words[2];
  const named = flags.get("task");
  if (positional && named)
    throw new BitDeskError(
      "USAGE",
      "Provide task ID either as positional or --task, not both",
      2,
    );
  return positional ?? get(flags, "task");
}

function verifyFlags(
  parsed: Parsed,
  allowed: string[],
  count: number | [number, number],
  allowPassthrough = false,
): void {
  const [min, max] = typeof count === "number" ? [count, count] : count;
  usage(
    parsed.words.length >= min && parsed.words.length <= max,
    "Wrong number of command arguments",
  );
  const accepted = new Set(["home", ...allowed]);
  for (const key of parsed.flags.keys()) {
    usage(accepted.has(key), `Flag --${key} not used by this command`);
  }
  for (const key of parsed.bools) {
    usage(accepted.has(key), `Flag --${key} not used by this command`);
  }
  if (!allowPassthrough) {
    usage(
      parsed.passthrough.length === 0,
      "Unexpected arguments after -- for this command",
    );
  }
}

function actorSession(flags: Map<string, string>): string {
  return flags.get("session") ?? process.env.BITDESK_SESSION ?? "S-operator";
}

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
        title: get(p.flags, "title"),
        goal: get(p.flags, "goal"),
        ...(taskLane === undefined ? {} : { lane: taskLane }),
        argv: p.passthrough,
        ...(cwd === undefined ? {} : { cwd }),
        ...(p.flags.has("timeout")
          ? {
              timeoutSec: nonnegativeInteger(
                get(p.flags, "timeout"),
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
        return `${line1}\nWARN ${preview(issues.join(" "), 160)}\nNEXT bk check recover`;
      }
      return line1;
    }

    if (group === "project") {
      if (action === "add") {
        verifyFlags(p, ["name"], 3);
        const r = engine.registerProject({
          path: p.words[2]!,
          name: get(p.flags, "name"),
        });
        return `OK project=${r.project.id} binding=${r.binding}`;
      }
      if (action === "list") {
        verifyFlags(p, ["limit", "cursor"], 2);
        const page = engine.listProjectsPage(
          p.flags.has("limit")
            ? nonnegativeInteger(get(p.flags, "limit"), "limit", 20)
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
      if (action === "depend") {
        const sub = p.words[2];
        const positionalTask = p.words[3];
        const namedTask = p.flags.get("task");
        if (positionalTask && namedTask) {
          throw new BitDeskError(
            "USAGE",
            "Provide task ID either as positional or --task, not both",
            2,
          );
        }
        const taskArg = positionalTask ?? namedTask;
        usage(taskArg !== undefined, "Missing task ID");
        if (sub === "add") {
          verifyFlags(p, ["task", "on", "kind", "if-version"], [3, 4]);
          const kindFlag = p.flags.get("kind");
          const res = engine.addDependency({
            task: taskArg,
            dependsOn: get(p.flags, "on"),
            ...(kindFlag === undefined ? {} : { kind: kindFlag }),
            expectedVersion: nonnegativeInteger(
              get(p.flags, "if-version"),
              "if-version",
            ),
          });
          return `OK dep=${res.edge.task_id}->${res.edge.depends_on_task_id} kind=${res.edge.dependency_kind} version=${res.taskVersion}`;
        }
        if (sub === "remove") {
          verifyFlags(p, ["task", "on", "if-version"], [3, 4]);
          const res = engine.removeDependency({
            task: taskArg,
            dependsOn: get(p.flags, "on"),
            expectedVersion: nonnegativeInteger(
              get(p.flags, "if-version"),
              "if-version",
            ),
          });
          return `OK dep_removed=${taskArg}->${get(p.flags, "on")} version=${res.taskVersion}`;
        }
      }
      if (action === "graph") {
        verifyFlags(p, ["project"], 2);
        const waves = engine.projectSchedule(get(p.flags, "project"));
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
        const r = engine.project(p.words[2]!);
        return `PROJECT ${r.id} state=${r.status} version=${r.version}\nNAME ${preview(r.name, 120)}`;
      }
    }

    if (group === "agent") {
      if (action === "register") {
        verifyFlags(p, ["name", "provider", "model"], 2);
        const model = p.flags.get("model");
        const r = engine.registerAgent({
          name: get(p.flags, "name"),
          provider: get(p.flags, "provider"),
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
            ? nonnegativeInteger(get(p.flags, "limit"), "limit", 20)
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
        const r = engine.startSession({
          agent: get(p.flags, "agent"),
          ...(adapter === undefined ? {} : { adapter }),
          ...(externalRef === undefined ? {} : { externalRef }),
        });
        return `OK session=${r.id} agent=${r.agent_id}`;
      }
      if (action === "ensure") {
        verifyFlags(p, ["agent", "adapter", "external-ref"], 2);
        const adapter = p.flags.get("adapter");
        const externalRef = p.flags.get("external-ref");
        const r = engine.ensureSession({
          agent: get(p.flags, "agent"),
          ...(adapter === undefined ? {} : { adapter }),
          ...(externalRef === undefined ? {} : { externalRef }),
        });
        return `OK session=${r.id} agent=${r.agent_id}`;
      }
      if (action === "status") {
        verifyFlags(p, ["session"], 2);
        const r = engine.session(sid(p.flags));
        return `SESSION ${r.id} agent=${r.agent_id} state=${r.status}`;
      }
      if (action === "close") {
        verifyFlags(p, ["session", "reason"], 2);
        const r = engine.closeSession(
          sid(p.flags),
          p.flags.get("reason") ?? "closed by operator",
        );
        return `OK session=${r.id} state=${r.status}`;
      }
    }

    if (group === "next") {
      verifyFlags(p, ["task", "session", "role"], [1, 2]);
      const caller = sid(p.flags);
      const explicitTask = p.words[1] ?? p.flags.get("task");
      let targetTask = explicitTask;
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
      const head = `TASK ${r.task.id} stage=${r.task.stage} lane=${r.task.lane} role=${r.role} version=${r.task.version}`;
      if (r.task.stage === "delivered" || r.task.stage === "canceled") {
        return `${head}\nDONE task is ${r.task.stage}`;
      }
      if (
        r.task.stage === "building" &&
        (r.role === "builder" || r.role === "operator")
      ) {
        return `${head}\nREAD contract=${r.task.current_contract_id ?? "-"} plan=${r.task.current_plan_id ?? "-"}\nDO implement contract and commit clean Git changes\nNEXT bk work submit ${r.task.id} --summary "..." --if-version ${r.task.version} --session ${r.sessionId}`;
      }
      if (r.task.stage === "verifying") {
        return `${head}\nDO run approved checks on current work snapshot\nNEXT bk check run ${r.task.id} --all --session ${r.sessionId}`;
      }
      if (
        r.task.stage === "work_review" &&
        (r.role === "judge" || r.role === "operator")
      ) {
        const wid = r.task.current_work_id ?? "-";
        return `${head}\nREAD work=${wid} contract=${r.task.current_contract_id ?? "-"}\nNEXT bk review approve ${wid} --note "..." --if-version ${r.task.version} --session ${r.sessionId}`;
      }
      return `${head}\nNEXT bk task next ${r.task.id} --session ${r.sessionId}`;
    }

    if (group === "task") {
      if (action === "new") {
        verifyFlags(p, ["project", "title", "goal", "lane"], 2);
        const taskLane = p.flags.get("lane");
        const r = engine.createTask({
          project: get(p.flags, "project"),
          title: get(p.flags, "title"),
          goal: get(p.flags, "goal"),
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
            get(p.flags, "if-version"),
            "if-version",
          ),
          reason: get(p.flags, "reason"),
        });
        return `OK task=${r.id} paused=${r.paused} version=${r.version}`;
      }
      if (action === "list") {
        verifyFlags(p, ["project", "limit", "cursor"], 2);
        const page = engine.listTasksPage(
          get(p.flags, "project"),
          p.flags.has("limit")
            ? nonnegativeInteger(get(p.flags, "limit"), "limit", 20)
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
        const positionalTask = p.words[3];
        const namedTask = p.flags.get("task");
        if (positionalTask && namedTask) {
          throw new BitDeskError(
            "USAGE",
            "Provide task ID either as positional or --task, not both",
            2,
          );
        }
        const taskArg = positionalTask ?? namedTask;
        usage(taskArg !== undefined, "Missing task ID");
        if (sub === "add") {
          verifyFlags(p, ["task", "on", "kind", "if-version"], [3, 4]);
          const kindFlag = p.flags.get("kind");
          const res = engine.addDependency({
            task: taskArg,
            dependsOn: get(p.flags, "on"),
            ...(kindFlag === undefined ? {} : { kind: kindFlag }),
            expectedVersion: nonnegativeInteger(
              get(p.flags, "if-version"),
              "if-version",
            ),
          });
          return `OK dep=${res.edge.task_id}->${res.edge.depends_on_task_id} kind=${res.edge.dependency_kind} version=${res.taskVersion}`;
        }
        if (sub === "remove") {
          verifyFlags(p, ["task", "on", "if-version"], [3, 4]);
          const res = engine.removeDependency({
            task: taskArg,
            dependsOn: get(p.flags, "on"),
            expectedVersion: nonnegativeInteger(
              get(p.flags, "if-version"),
              "if-version",
            ),
          });
          return `OK dep_removed=${taskArg}->${get(p.flags, "on")} version=${res.taskVersion}`;
        }
      }
      if (action === "graph") {
        verifyFlags(p, ["project"], 2);
        const waves = engine.projectSchedule(get(p.flags, "project"));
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
          session: get(p.flags, "to"),
          role: get(p.flags, "role"),
          expectedVersion: nonnegativeInteger(
            get(p.flags, "if-version"),
            "if-version",
          ),
        });
        return `OK assignment=${r.id} role=${r.role} epoch=${r.lease_epoch} status=${r.status}`;
      }
      if (action === "revoke") {
        verifyFlags(p, ["task", "role", "if-version", "reason"], [2, 3]);
        const r = engine.revoke({
          task: chooseTask(p.words, p.flags),
          role: get(p.flags, "role"),
          expectedVersion: nonnegativeInteger(
            get(p.flags, "if-version"),
            "if-version",
          ),
          reason: get(p.flags, "reason"),
        });
        return `OK assignment=${r.id} status=${r.status}`;
      }
      if (action === "cancel") {
        verifyFlags(p, ["task", "if-version", "reason"], [2, 3]);
        const r = engine.cancelTask({
          task: chooseTask(p.words, p.flags),
          expectedVersion: nonnegativeInteger(
            get(p.flags, "if-version"),
            "if-version",
          ),
          reason: get(p.flags, "reason"),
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
          kind: get(p.flags, "kind"),
          ref: get(p.flags, "ref"),
          note: get(p.flags, "note"),
          expectedVersion: nonnegativeInteger(
            get(p.flags, "if-version"),
            "if-version",
          ),
          session: actorSession(p.flags),
          ...(key === undefined ? {} : { key }),
        });
        return r.outputText;
      }
      if (action === "claim") {
        verifyFlags(p, ["task", "role", "session"], [2, 3]);
        const r = engine.claim({
          task: chooseTask(p.words, p.flags),
          session: sid(p.flags),
          role: get(p.flags, "role"),
        });
        return `OK assignment=${r.id} role=${r.role} epoch=${r.lease_epoch} status=${r.status}`;
      }
      if (action === "release") {
        verifyFlags(p, ["task", "role", "session"], [2, 3]);
        const r = engine.releaseAssignment({
          task: chooseTask(p.words, p.flags),
          session: sid(p.flags),
          role: get(p.flags, "role"),
        });
        return `OK assignment=${r.id} status=${r.status}`;
      }
      if (action === "heartbeat") {
        verifyFlags(p, ["task", "session", "role"], [2, 3]);
        const r = engine.heartbeat(
          chooseTask(p.words, p.flags),
          sid(p.flags),
          p.flags.get("role"),
        );
        return `OK assignment=${r.id} lease=renewed`;
      }
      if (action === "next") {
        verifyFlags(p, ["task", "session", "role"], [2, 3]);
        const r = engine.nextForCaller(
          chooseTask(p.words, p.flags),
          sid(p.flags),
          p.flags.get("role"),
        );
        const ctx = engine.taskNextContext(r.task);
        const head = `TASK ${r.task.id} stage=${r.task.stage} lane=${r.task.lane} role=${r.role} version=${r.task.version}`;
        if (r.task.stage === "delivered" || r.task.stage === "canceled") {
          return `${head}\nDONE task is ${r.task.stage}`;
        }
        if (r.task.paused === 1) {
          if (r.role === "operator") {
            return `${head}\nWAIT task is paused\nNEXT bk task resume ${r.task.id} --if-version ${r.task.version} --reason "..."`;
          }
          return `${head}\nWAIT task is paused by operator\nDO wait for 'task resume'`;
        }
        if (r.task.stage !== "draft" && ctx.activeContractDraft !== null) {
          const d = ctx.activeContractDraft;
          if (
            r.role === "orchestrator" ||
            r.role === "planner" ||
            r.role === "operator"
          ) {
            return `${head}\nDRAFT contract=${d.id} version=${d.version} status=editing\nDO finish contract revision and seal\nNEXT bk contract seal ${r.task.id} --if-draft-version ${d.version} --if-version ${r.task.version} --session ${r.sessionId}`;
          }
          return `${head}\nDRAFT contract=${d.id} version=${d.version} status=editing\nWAIT for contract revision draft to be sealed`;
        }
        if (r.task.stage === "draft") {
          if (
            r.role === "orchestrator" ||
            r.role === "planner" ||
            r.role === "operator"
          ) {
            return `${head}\nDO start/edit contract draft, add reqs and checks, then seal\nNEXT bk contract show ${r.task.id}`;
          }
          return `${head}\nWAIT for sealed contract before work begins`;
        }
        if (r.task.stage === "researching") {
          if (r.role === "explorer" || r.role === "operator") {
            return `${head}\nCONTRACT ${r.task.current_contract_id ?? "-"} draft=${ctx.activeResearchDraft?.id ?? "none"}\nDO gather findings with 'research add' and submit\nNEXT bk research submit ${r.task.id} --summary "..." --if-version ${r.task.version} --session ${r.sessionId}`;
          }
          return `${head}\nCONTRACT ${r.task.current_contract_id ?? "-"}\nWAIT for explorer research submission`;
        }
        if (r.task.stage === "planning") {
          if (r.role === "planner" || r.role === "operator") {
            const line2 = `CONTRACT ${r.task.current_contract_id ?? "-"} research=${ctx.latestResearch?.id ?? "waived"} draft=${ctx.activePlanDraft?.id ?? "none"}`;
            const line3 = ctx.latestRejectPlanReview
              ? `FIX review=${ctx.latestRejectPlanReview.id} findings=${
                  ctx.unresolvedPlanFindings
                    .slice(0, 3)
                    .map((f) => f.id)
                    .join(",") || "-"
                }`
              : "DO add plan steps covering all mandatory reqs, then submit";
            return `${head}\n${line2}\n${line3}\nNEXT bk plan submit ${r.task.id} --summary "..." --if-version ${r.task.version} --session ${r.sessionId}`;
          }
          return `${head}\nCONTRACT ${r.task.current_contract_id ?? "-"}\nWAIT for planner plan submission`;
        }
        if (r.task.stage === "plan_review") {
          const planId = ctx.latestPlan?.id ?? "-";
          if (r.role === "judge" || r.role === "operator") {
            return `${head}\nREAD plan=${planId} contract=${r.task.current_contract_id ?? "-"}\nDO review plan and approve or reject\nNEXT bk review show ${planId} --session ${r.sessionId}`;
          }
          return `${head}\nREAD plan=${planId}\nWAIT for judge plan review`;
        }
        if (r.task.stage === "building") {
          if (r.role === "builder" || r.role === "operator") {
            const line2 = `READ contract=${r.task.current_contract_id ?? "-"} plan=${r.task.current_plan_id ?? "-"}`;
            if (ctx.failedRun) {
              const suffix =
                ctx.unresolvedWorkFindings.length > 0
                  ? ` findings=${ctx.unresolvedWorkFindings
                      .slice(0, 3)
                      .map((f) => f.id)
                      .join(",")}`
                  : "";
              return `${head}\n${line2}\nFIX check ${ctx.failedRun.check_key} (${ctx.failedRun.id}) status=${ctx.failedRun.status}${suffix}\nNEXT bk work submit ${r.task.id} --summary "..." --if-version ${r.task.version} --session ${r.sessionId}`;
            }
            if (ctx.latestRejectWorkReview) {
              const fids =
                ctx.unresolvedWorkFindings
                  .slice(0, 3)
                  .map((f) => f.id)
                  .join(",") || "-";
              return `${head}\n${line2}\nFIX review=${ctx.latestRejectWorkReview.id} findings=${fids}\nNEXT bk work submit ${r.task.id} --summary "..." --if-version ${r.task.version} --session ${r.sessionId}`;
            }
            return `${head}\n${line2}\nDO implement changes, commit clean tree, and submit work\nNEXT bk work submit ${r.task.id} --summary "..." --if-version ${r.task.version} --session ${r.sessionId}`;
          }
          return `${head}\nCONTRACT ${r.task.current_contract_id ?? "-"}\nWAIT for builder work submission`;
        }
        if (r.task.stage === "verifying") {
          const pending =
            ctx.pendingChecks
              .slice(0, 4)
              .map((c) => `${c.check_key}:${c.status}`)
              .join(",") || "-";
          if (
            r.role === "builder" ||
            r.role === "judge" ||
            r.role === "orchestrator" ||
            r.role === "operator"
          ) {
            if (ctx.staleRuns > 0) {
              return `${head}\nCHECK stale_runs=${ctx.staleRuns} pending=${pending}\nNEXT bk check recover ${r.task.id}`;
            }
            return `${head}\nCHECK mandatory=${ctx.mandatoryPassed}/${ctx.mandatoryTotal} pending=${pending}\nNEXT bk check run ${r.task.id} --all --session ${r.sessionId}`;
          }
          return `${head}\nCHECK mandatory=${ctx.mandatoryPassed}/${ctx.mandatoryTotal}\nWAIT for verification checks`;
        }
        if (r.task.stage === "work_review") {
          if (r.role === "judge" || r.role === "operator") {
            return `${head}\nREAD work=${r.task.current_work_id ?? "-"} checks=${ctx.mandatoryPassed}/${ctx.mandatoryTotal}\nDO review work and approve or reject\nNEXT bk review show ${r.task.current_work_id ?? ""} --session ${r.sessionId}`;
          }
          return `${head}\nREAD work=${r.task.current_work_id ?? "-"} checks=${ctx.mandatoryPassed}/${ctx.mandatoryTotal}\nWAIT for judge work review`;
        }
        if (r.task.stage === "verified") {
          if (r.role === "operator") {
            return `${head}\nDO deliver verified work=${r.task.current_work_id ?? "-"}\nNEXT bk task deliver ${r.task.id} --kind handoff --ref ... --note "..." --if-version ${r.task.version}`;
          }
          return `${head}\nWAIT for operator 'task deliver ${r.task.id} --kind handoff --ref ... --note ... --if-version ${r.task.version}'`;
        }
        return `${head}\nCONTRACT ${r.task.current_contract_id ?? "-"}\nWAIT stage ${r.task.stage} workflow`;
      }
      if (action === "timeline") {
        verifyFlags(p, ["task", "limit", "cursor"], [2, 3]);
        const page = engine.timelinePage(
          chooseTask(p.words, p.flags),
          p.flags.has("limit")
            ? nonnegativeInteger(get(p.flags, "limit"), "limit", 20)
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

    if (group === "contract") {
      if (action === "start") {
        verifyFlags(
          p,
          ["task", "session", "waive-research", "revise", "if-version"],
          [2, 3],
        );
        const revise = p.bools.has("revise");
        if (revise && !p.flags.has("if-version")) {
          throw new BitDeskError("USAGE", "--revise requires --if-version", 2);
        }
        if (!revise && p.flags.has("if-version")) {
          throw new BitDeskError("USAGE", "--if-version requires --revise", 2);
        }
        const waive = p.flags.get("waive-research");
        const r = engine.startContractDraft({
          task: chooseTask(p.words, p.flags),
          session: actorSession(p.flags),
          ...(waive === undefined ? {} : { waiveResearchReason: waive }),
          ...(revise
            ? {
                revise: true,
                expectedVersion: nonnegativeInteger(
                  get(p.flags, "if-version"),
                  "if-version",
                ),
              }
            : {}),
        });
        return `OK draft=${r.id} version=${r.version} status=${r.status}`;
      }
      if (action === "depend") {
        const sub = p.words[2];
        const positionalTask = p.words[3];
        const namedTask = p.flags.get("task");
        if (positionalTask && namedTask) {
          throw new BitDeskError(
            "USAGE",
            "Provide task ID either as positional or --task, not both",
            2,
          );
        }
        const taskArg = positionalTask ?? namedTask;
        usage(taskArg !== undefined, "Missing task ID");
        if (sub === "add") {
          verifyFlags(p, ["task", "on", "kind", "if-version"], [3, 4]);
          const kindFlag = p.flags.get("kind");
          const res = engine.addDependency({
            task: taskArg,
            dependsOn: get(p.flags, "on"),
            ...(kindFlag === undefined ? {} : { kind: kindFlag }),
            expectedVersion: nonnegativeInteger(
              get(p.flags, "if-version"),
              "if-version",
            ),
          });
          return `OK dep=${res.edge.task_id}->${res.edge.depends_on_task_id} kind=${res.edge.dependency_kind} version=${res.taskVersion}`;
        }
        if (sub === "remove") {
          verifyFlags(p, ["task", "on", "if-version"], [3, 4]);
          const res = engine.removeDependency({
            task: taskArg,
            dependsOn: get(p.flags, "on"),
            expectedVersion: nonnegativeInteger(
              get(p.flags, "if-version"),
              "if-version",
            ),
          });
          return `OK dep_removed=${taskArg}->${get(p.flags, "on")} version=${res.taskVersion}`;
        }
      }
      if (action === "graph") {
        verifyFlags(p, ["project"], 2);
        const waves = engine.projectSchedule(get(p.flags, "project"));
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
        verifyFlags(p, ["task"], [2, 3]);
        const s = engine.contractSummary(chooseTask(p.words, p.flags));
        if (s.mode === "none") return "EMPTY contract";
        if (s.mode === "draft") {
          const rk = s.reqs.map((r) => r.req_key).join(",") || "-";
          const ck = s.checks.map((c) => c.check_key).join(",") || "-";
          return `DRAFT ${s.draft.id} version=${s.draft.version} status=${s.draft.status}\nREQS ${s.reqs.length}: ${rk}\nCHECKS ${s.checks.length}: ${ck}`;
        }
        const rk = s.reqs.map((r) => r.req_key).join(",") || "-";
        const ck = s.checks.map((c) => c.check_key).join(",") || "-";
        return `CONTRACT ${s.contract.id} rev=${s.contract.revision} digest=${s.contract.digest.slice(0, 12)}\nREQS ${s.reqs.length}: ${rk}\nCHECKS ${s.checks.length}: ${ck}`;
      }
      if (action === "seal") {
        verifyFlags(
          p,
          ["task", "session", "if-draft-version", "if-version"],
          [2, 3],
        );
        const r = engine.sealContract({
          task: chooseTask(p.words, p.flags),
          session: actorSession(p.flags),
          expectedDraftVersion: nonnegativeInteger(
            get(p.flags, "if-draft-version"),
            "if-draft-version",
          ),
          expectedVersion: nonnegativeInteger(
            get(p.flags, "if-version"),
            "if-version",
          ),
        });
        return `OK contract=${r.contract.id} rev=${r.contract.revision} stage=${r.task.stage} version=${r.task.version}`;
      }
      const sub = p.words[2];
      const positionalTask = p.words[3];
      const namedTask = p.flags.get("task");
      if (positionalTask && namedTask) {
        throw new BitDeskError(
          "USAGE",
          "Provide task ID either as positional or --task, not both",
          2,
        );
      }
      const taskArg = positionalTask ?? namedTask;
      if (action === "req" && sub === "add") {
        verifyFlags(
          p,
          [
            "task",
            "session",
            "key",
            "title",
            "text",
            "text-file",
            "optional",
            "if-draft-version",
          ],
          [3, 4],
        );
        usage(taskArg !== undefined, "Missing task ID");
        const detail = resolveTextInput(
          p.flags.get("text"),
          p.flags.get("text-file"),
          "requirement detail",
          4000,
        );
        const r = engine.addContractRequirement({
          task: taskArg,
          session: actorSession(p.flags),
          key: get(p.flags, "key"),
          title: get(p.flags, "title"),
          detail,
          mandatory: !p.bools.has("optional"),
          ...(p.flags.has("if-draft-version")
            ? {
                expectedDraftVersion: nonnegativeInteger(
                  get(p.flags, "if-draft-version"),
                  "if-draft-version",
                ),
              }
            : {}),
        });
        return `OK draft=${r.id} version=${r.version}`;
      }
      if (action === "req" && sub === "remove") {
        verifyFlags(p, ["task", "session", "key", "if-draft-version"], [3, 4]);
        usage(taskArg !== undefined, "Missing task ID");
        const r = engine.removeContractRequirement({
          task: taskArg,
          session: actorSession(p.flags),
          key: get(p.flags, "key"),
          ...(p.flags.has("if-draft-version")
            ? {
                expectedDraftVersion: nonnegativeInteger(
                  get(p.flags, "if-draft-version"),
                  "if-draft-version",
                ),
              }
            : {}),
        });
        return `OK draft=${r.id} version=${r.version}`;
      }
      if (action === "check" && sub === "add") {
        verifyFlags(
          p,
          [
            "task",
            "session",
            "key",
            "title",
            "reqs",
            "cwd",
            "timeout",
            "optional",
            "if-draft-version",
          ],
          [3, 4],
          true,
        );
        usage(taskArg !== undefined, "Missing task ID");
        const reqKeys = get(p.flags, "reqs")
          .split(",")
          .map((s) => s.trim())
          .filter(Boolean);
        const r = engine.addContractCheck({
          task: taskArg,
          session: actorSession(p.flags),
          key: get(p.flags, "key"),
          title: get(p.flags, "title"),
          argv: p.passthrough,
          reqKeys,
          ...(p.flags.has("cwd") ? { cwd: get(p.flags, "cwd") } : {}),
          ...(p.flags.has("timeout")
            ? {
                timeoutSec: nonnegativeInteger(
                  get(p.flags, "timeout"),
                  "timeout",
                  600,
                ),
              }
            : {}),
          mandatory: !p.bools.has("optional"),
          ...(p.flags.has("if-draft-version")
            ? {
                expectedDraftVersion: nonnegativeInteger(
                  get(p.flags, "if-draft-version"),
                  "if-draft-version",
                ),
              }
            : {}),
        });
        return `OK draft=${r.id} version=${r.version}`;
      }
      if (action === "check" && sub === "remove") {
        verifyFlags(p, ["task", "session", "key", "if-draft-version"], [3, 4]);
        usage(taskArg !== undefined, "Missing task ID");
        const r = engine.removeContractCheck({
          task: taskArg,
          session: actorSession(p.flags),
          key: get(p.flags, "key"),
          ...(p.flags.has("if-draft-version")
            ? {
                expectedDraftVersion: nonnegativeInteger(
                  get(p.flags, "if-draft-version"),
                  "if-draft-version",
                ),
              }
            : {}),
        });
        return `OK draft=${r.id} version=${r.version}`;
      }
    }

    if (group === "research") {
      if (action === "add") {
        verifyFlags(
          p,
          [
            "task",
            "key",
            "source",
            "text",
            "text-file",
            "req",
            "if-draft-version",
            "session",
          ],
          [2, 3],
        );
        const text = resolveTextInput(
          p.flags.get("text"),
          p.flags.get("text-file"),
          "research summary",
          4000,
        );
        const reqKey = p.flags.get("req");
        const r = engine.researchAdd({
          task: chooseTask(p.words, p.flags),
          key: get(p.flags, "key"),
          source: get(p.flags, "source"),
          text,
          ...(reqKey === undefined ? {} : { reqKey }),
          ...(p.flags.has("if-draft-version")
            ? {
                expectedDraftVersion: nonnegativeInteger(
                  get(p.flags, "if-draft-version"),
                  "if-draft-version",
                ),
              }
            : {}),
          session: actorSession(p.flags),
        });
        return `OK draft=${r.id} version=${r.version}`;
      }
      if (action === "submit") {
        verifyFlags(
          p,
          [
            "task",
            "summary",
            "if-version",
            "if-draft-version",
            "session",
            "key",
          ],
          [2, 3],
        );
        const key = p.flags.get("key");
        const r = engine.researchSubmit({
          task: chooseTask(p.words, p.flags),
          summary: get(p.flags, "summary"),
          expectedVersion: nonnegativeInteger(
            get(p.flags, "if-version"),
            "if-version",
          ),
          ...(p.flags.has("if-draft-version")
            ? {
                expectedDraftVersion: nonnegativeInteger(
                  get(p.flags, "if-draft-version"),
                  "if-draft-version",
                ),
              }
            : {}),
          session: actorSession(p.flags),
          ...(key === undefined ? {} : { key }),
        });
        return r.outputText;
      }
    }

    if (group === "plan") {
      if (action === "submit") {
        verifyFlags(
          p,
          [
            "task",
            "summary",
            "if-version",
            "if-draft-version",
            "session",
            "key",
          ],
          [2, 3],
        );
        const key = p.flags.get("key");
        const r = engine.planSubmit({
          task: chooseTask(p.words, p.flags),
          summary: get(p.flags, "summary"),
          expectedVersion: nonnegativeInteger(
            get(p.flags, "if-version"),
            "if-version",
          ),
          ...(p.flags.has("if-draft-version")
            ? {
                expectedDraftVersion: nonnegativeInteger(
                  get(p.flags, "if-draft-version"),
                  "if-draft-version",
                ),
              }
            : {}),
          session: actorSession(p.flags),
          ...(key === undefined ? {} : { key }),
        });
        return r.outputText;
      }
      if (action === "depend") {
        const sub = p.words[2];
        const positionalTask = p.words[3];
        const namedTask = p.flags.get("task");
        if (positionalTask && namedTask) {
          throw new BitDeskError(
            "USAGE",
            "Provide task ID either as positional or --task, not both",
            2,
          );
        }
        const taskArg = positionalTask ?? namedTask;
        usage(taskArg !== undefined, "Missing task ID");
        if (sub === "add") {
          verifyFlags(p, ["task", "on", "kind", "if-version"], [3, 4]);
          const kindFlag = p.flags.get("kind");
          const res = engine.addDependency({
            task: taskArg,
            dependsOn: get(p.flags, "on"),
            ...(kindFlag === undefined ? {} : { kind: kindFlag }),
            expectedVersion: nonnegativeInteger(
              get(p.flags, "if-version"),
              "if-version",
            ),
          });
          return `OK dep=${res.edge.task_id}->${res.edge.depends_on_task_id} kind=${res.edge.dependency_kind} version=${res.taskVersion}`;
        }
        if (sub === "remove") {
          verifyFlags(p, ["task", "on", "if-version"], [3, 4]);
          const res = engine.removeDependency({
            task: taskArg,
            dependsOn: get(p.flags, "on"),
            expectedVersion: nonnegativeInteger(
              get(p.flags, "if-version"),
              "if-version",
            ),
          });
          return `OK dep_removed=${taskArg}->${get(p.flags, "on")} version=${res.taskVersion}`;
        }
      }
      if (action === "graph") {
        verifyFlags(p, ["project"], 2);
        const waves = engine.projectSchedule(get(p.flags, "project"));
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
        verifyFlags(p, ["step"], 3);
        const stepKey = p.flags.get("step");
        const r = engine.planShow({
          id: p.words[2]!,
          ...(stepKey === undefined ? {} : { stepKey }),
        });
        if (r.selectedStep) {
          return [
            `PLAN ${r.plan.id} rev=${r.plan.revision} task=${r.plan.task_id} step=${r.selectedStep.key} order=${r.selectedStep.order}`,
            `TITLE ${preview(r.selectedStep.title, 120)}`,
            `REQS ${r.selectedStep.reqKeys.join(",") || "-"}`,
            `DETAIL ${preview(r.selectedStep.detail, 240)}`,
          ].join("\n");
        }
        return [
          `PLAN ${r.plan.id} rev=${r.plan.revision} task=${r.plan.task_id} contract=${r.plan.contract_id}`,
          `STEPS ${r.steps.length} REQS ${r.coveredReqs.join(",") || "-"}`,
          `SUMMARY ${preview(r.plan.summary, 140)}`,
        ].join("\n");
      }
      if (action === "step") {
        const sub = p.words[2];
        const positionalTask = p.words[3];
        const namedTask = p.flags.get("task");
        if (positionalTask && namedTask) {
          throw new BitDeskError(
            "USAGE",
            "Provide task ID either as positional or --task, not both",
            2,
          );
        }
        const taskArg = positionalTask ?? namedTask;
        if (sub === "add") {
          verifyFlags(
            p,
            [
              "task",
              "key",
              "title",
              "text",
              "text-file",
              "reqs",
              "if-draft-version",
              "session",
            ],
            [3, 4],
          );
          usage(taskArg !== undefined, "Missing task ID");
          const detail = resolveTextInput(
            p.flags.get("text"),
            p.flags.get("text-file"),
            "plan step detail",
            4000,
          );
          const reqKeys = p.flags.has("reqs")
            ? get(p.flags, "reqs")
                .split(",")
                .map((s) => s.trim())
                .filter(Boolean)
            : [];
          const r = engine.planStepAdd({
            task: taskArg,
            key: get(p.flags, "key"),
            title: get(p.flags, "title"),
            text: detail,
            reqKeys,
            ...(p.flags.has("if-draft-version")
              ? {
                  expectedDraftVersion: nonnegativeInteger(
                    get(p.flags, "if-draft-version"),
                    "if-draft-version",
                  ),
                }
              : {}),
            session: actorSession(p.flags),
          });
          return `OK draft=${r.id} version=${r.version}`;
        }
        if (sub === "list") {
          verifyFlags(p, ["task"], [3, 4]);
          usage(taskArg !== undefined, "Missing task ID");
          const steps = engine.planStepList(taskArg);
          if (steps.length === 0) return "EMPTY steps";
          return steps
            .map(
              (s) =>
                `STEP ${s.key} "${preview(s.title, 60)}" reqs=${s.reqKeys.join(",") || "-"}`,
            )
            .join("\n");
        }
      }
    }

    if (group === "work" && action === "submit") {
      verifyFlags(
        p,
        ["task", "summary", "if-version", "session", "worktree", "key"],
        [2, 3],
      );
      const worktree = p.flags.get("worktree");
      const key = p.flags.get("key");
      const r = engine.workSubmit({
        task: chooseTask(p.words, p.flags),
        summary: get(p.flags, "summary"),
        expectedVersion: nonnegativeInteger(
          get(p.flags, "if-version"),
          "if-version",
        ),
        session: sid(p.flags),
        ...(worktree === undefined ? {} : { worktree }),
        ...(key === undefined ? {} : { key }),
      });
      return r.outputText;
    }

    if (group === "check") {
      if (action === "list") {
        verifyFlags(p, ["task", "work"], [2, 3]);
        const workId = p.flags.get("work");
        const rows = engine.checkList({
          task: chooseTask(p.words, p.flags),
          ...(workId === undefined ? {} : { workId }),
        });
        if (rows.length === 0) return "EMPTY checks";
        return rows
          .map(
            ({ check, latestRun }) =>
              `CHECK ${check.check_key} mandatory=${check.mandatory} status=${latestRun?.status ?? "none"} attempt=${latestRun?.attempt ?? 0} exit=${latestRun?.exit_code ?? "-"} run=${latestRun?.id ?? "-"}`,
          )
          .join("\n");
      }
      if (action === "depend") {
        const sub = p.words[2];
        const positionalTask = p.words[3];
        const namedTask = p.flags.get("task");
        if (positionalTask && namedTask) {
          throw new BitDeskError(
            "USAGE",
            "Provide task ID either as positional or --task, not both",
            2,
          );
        }
        const taskArg = positionalTask ?? namedTask;
        usage(taskArg !== undefined, "Missing task ID");
        if (sub === "add") {
          verifyFlags(p, ["task", "on", "kind", "if-version"], [3, 4]);
          const kindFlag = p.flags.get("kind");
          const res = engine.addDependency({
            task: taskArg,
            dependsOn: get(p.flags, "on"),
            ...(kindFlag === undefined ? {} : { kind: kindFlag }),
            expectedVersion: nonnegativeInteger(
              get(p.flags, "if-version"),
              "if-version",
            ),
          });
          return `OK dep=${res.edge.task_id}->${res.edge.depends_on_task_id} kind=${res.edge.dependency_kind} version=${res.taskVersion}`;
        }
        if (sub === "remove") {
          verifyFlags(p, ["task", "on", "if-version"], [3, 4]);
          const res = engine.removeDependency({
            task: taskArg,
            dependsOn: get(p.flags, "on"),
            expectedVersion: nonnegativeInteger(
              get(p.flags, "if-version"),
              "if-version",
            ),
          });
          return `OK dep_removed=${taskArg}->${get(p.flags, "on")} version=${res.taskVersion}`;
        }
      }
      if (action === "graph") {
        verifyFlags(p, ["project"], 2);
        const waves = engine.projectSchedule(get(p.flags, "project"));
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
        const { run, check } = engine.checkShow(p.words[2]!);
        return [
          `CHECK_RUN ${run.id} key=${check.check_key} status=${run.status} attempt=${run.attempt} exit=${run.exit_code ?? "-"} duration_ms=${run.duration_ms ?? "-"}`,
          `TASK ${run.task_id} work=${run.work_artifact_id} snapshot=${run.snapshot_id} error=${run.error_code ?? "-"}`,
          `OBJECTS stdout=${run.stdout_sha256 ? run.stdout_sha256.slice(0, 12) : "-"} stderr=${run.stderr_sha256 ? run.stderr_sha256.slice(0, 12) : "-"}`,
          `SUMMARY ${preview(run.summary ?? "-", 140)}`,
        ].join("\n");
      }
      if (action === "recover") {
        verifyFlags(p, ["task"], [2, 3]);
        const positional = p.words[2];
        const named = p.flags.get("task");
        usage(
          !(positional && named),
          "Provide task ID either as positional or --task, not both",
        );
        const count = engine.checkRecover(positional ?? named);
        return `OK recovered=${count}`;
      }
      if (action === "run") {
        throw new BitDeskError(
          "INTERNAL",
          "Use async CLI entrypoint for 'check run'",
          9,
        );
      }
    }

    if (group === "evidence" && action === "show") {
      verifyFlags(p, ["lines"], 3);
      const maxLines = p.flags.has("lines")
        ? nonnegativeInteger(get(p.flags, "lines"), "lines", 200)
        : 40;
      const res = engine.evidenceShow(p.words[2]!, maxLines);
      const header = `OBJECT ${res.row.sha256.slice(0, 12)} bytes=${res.row.byte_size} truncated=${res.truncated ? 1 : 0}`;
      return res.excerpt.length > 0
        ? `${header}\n${sanitizeMultiline(res.excerpt)}`
        : header;
    }

    if (group === "review") {
      if (action === "depend") {
        const sub = p.words[2];
        const positionalTask = p.words[3];
        const namedTask = p.flags.get("task");
        if (positionalTask && namedTask) {
          throw new BitDeskError(
            "USAGE",
            "Provide task ID either as positional or --task, not both",
            2,
          );
        }
        const taskArg = positionalTask ?? namedTask;
        usage(taskArg !== undefined, "Missing task ID");
        if (sub === "add") {
          verifyFlags(p, ["task", "on", "kind", "if-version"], [3, 4]);
          const kindFlag = p.flags.get("kind");
          const res = engine.addDependency({
            task: taskArg,
            dependsOn: get(p.flags, "on"),
            ...(kindFlag === undefined ? {} : { kind: kindFlag }),
            expectedVersion: nonnegativeInteger(
              get(p.flags, "if-version"),
              "if-version",
            ),
          });
          return `OK dep=${res.edge.task_id}->${res.edge.depends_on_task_id} kind=${res.edge.dependency_kind} version=${res.taskVersion}`;
        }
        if (sub === "remove") {
          verifyFlags(p, ["task", "on", "if-version"], [3, 4]);
          const res = engine.removeDependency({
            task: taskArg,
            dependsOn: get(p.flags, "on"),
            expectedVersion: nonnegativeInteger(
              get(p.flags, "if-version"),
              "if-version",
            ),
          });
          return `OK dep_removed=${taskArg}->${get(p.flags, "on")} version=${res.taskVersion}`;
        }
      }
      if (action === "graph") {
        verifyFlags(p, ["project"], 2);
        const waves = engine.projectSchedule(get(p.flags, "project"));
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
        verifyFlags(p, ["session"], 3);
        const sessionId = p.flags.get("session") ?? process.env.BITDESK_SESSION;
        const r = engine.reviewShow({
          artifactId: p.words[2]!,
          ...(sessionId === undefined ? {} : { sessionId }),
        });
        return [
          `ARTIFACT ${r.artifact.id} kind=${r.artifact.kind} rev=${r.artifact.revision} task=${r.artifact.task_id} author=${r.authorAgentId}`,
          `CONTRACT ${r.artifact.contract_id} snapshot=${r.artifact.snapshot_id ?? "-"} checks=${r.passedMandatory}/${r.totalMandatory}`,
          `OPEN_FINDINGS ${r.openFindings}`,
          `SUMMARY ${preview(r.artifact.summary, 140)}`,
        ].join("\n");
      }
      if (action === "finding" && p.words[2] === "add") {
        verifyFlags(p, ["severity", "text", "text-file", "req", "session"], 4);
        const text = resolveTextInput(
          p.flags.get("text"),
          p.flags.get("text-file"),
          "finding description",
          4000,
        );
        const reqKey = p.flags.get("req");
        const r = engine.reviewFindingAdd({
          artifactId: p.words[3]!,
          severity: get(p.flags, "severity"),
          text,
          ...(reqKey === undefined ? {} : { reqKey }),
          session: sid(p.flags),
        });
        return `OK finding=${r.id} artifact=${r.artifact_id} severity=${r.severity}`;
      }
      if (action === "finding" && p.words[2] === "resolve") {
        verifyFlags(
          p,
          ["finding", "artifact", "resolution", "text", "text-file", "session"],
          3,
        );
        const text = resolveTextInput(
          p.flags.get("text"),
          p.flags.get("text-file"),
          "resolution explanation",
          2000,
        );
        const r = engine.reviewFindingResolve({
          findingId: get(p.flags, "finding"),
          artifactId: get(p.flags, "artifact"),
          resolution: get(p.flags, "resolution"),
          text,
          session: actorSession(p.flags),
        });
        return `OK resolved=${r.finding_id} artifact=${r.resolving_artifact_id} resolution=${r.resolution}`;
      }
      if (action === "approve") {
        verifyFlags(p, ["note", "if-version", "session", "key"], 3);
        const key = p.flags.get("key");
        const r = engine.reviewApprove({
          artifactId: p.words[2]!,
          note: get(p.flags, "note"),
          expectedVersion: nonnegativeInteger(
            get(p.flags, "if-version"),
            "if-version",
          ),
          session: sid(p.flags),
          ...(key === undefined ? {} : { key }),
        });
        return r.outputText;
      }
      if (action === "reject") {
        verifyFlags(p, ["note", "if-version", "session", "key"], 3);
        const key = p.flags.get("key");
        const r = engine.reviewReject({
          artifactId: p.words[2]!,
          note: get(p.flags, "note"),
          expectedVersion: nonnegativeInteger(
            get(p.flags, "if-version"),
            "if-version",
          ),
          session: sid(p.flags),
          ...(key === undefined ? {} : { key }),
        });
        return r.outputText;
      }
    }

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
        from: sid(p.flags),
        to: get(p.flags, "to"),
        body,
        ...(task === undefined ? {} : { task }),
        ...(key === undefined ? {} : { key }),
      });
      return `OK message=M-${r.id} to=${r.target_session_id} status=${r.acknowledged_at === null ? "queued" : "acked"}`;
    }

    if (group === "inbox") {
      if (action === "depend") {
        const sub = p.words[2];
        const positionalTask = p.words[3];
        const namedTask = p.flags.get("task");
        if (positionalTask && namedTask) {
          throw new BitDeskError(
            "USAGE",
            "Provide task ID either as positional or --task, not both",
            2,
          );
        }
        const taskArg = positionalTask ?? namedTask;
        usage(taskArg !== undefined, "Missing task ID");
        if (sub === "add") {
          verifyFlags(p, ["task", "on", "kind", "if-version"], [3, 4]);
          const kindFlag = p.flags.get("kind");
          const res = engine.addDependency({
            task: taskArg,
            dependsOn: get(p.flags, "on"),
            ...(kindFlag === undefined ? {} : { kind: kindFlag }),
            expectedVersion: nonnegativeInteger(
              get(p.flags, "if-version"),
              "if-version",
            ),
          });
          return `OK dep=${res.edge.task_id}->${res.edge.depends_on_task_id} kind=${res.edge.dependency_kind} version=${res.taskVersion}`;
        }
        if (sub === "remove") {
          verifyFlags(p, ["task", "on", "if-version"], [3, 4]);
          const res = engine.removeDependency({
            task: taskArg,
            dependsOn: get(p.flags, "on"),
            expectedVersion: nonnegativeInteger(
              get(p.flags, "if-version"),
              "if-version",
            ),
          });
          return `OK dep_removed=${taskArg}->${get(p.flags, "on")} version=${res.taskVersion}`;
        }
      }
      if (action === "graph") {
        verifyFlags(p, ["project"], 2);
        const waves = engine.projectSchedule(get(p.flags, "project"));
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
        verifyFlags(p, ["session"], 3);
        const r = engine.message(sid(p.flags), p.words[2]!);
        return `MSG M-${r.id} from=${r.sender_session_id} task=${r.task_id ?? "-"}\nTEXT ${sanitizeMultiline(r.body)}`;
      }
      if (action === "ack") {
        verifyFlags(p, ["session"], 3);
        const r = engine.acknowledge(sid(p.flags), p.words[2]!);
        return `OK message=M-${r.id} status=acked`;
      }
      if (!action) {
        verifyFlags(p, ["limit", "cursor", "session"], 1);
        const max = p.flags.has("limit")
          ? nonnegativeInteger(get(p.flags, "limit"), "limit", 20)
          : 5;
        const page = engine.inboxPage(sid(p.flags), max, p.flags.get("cursor"));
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
        checkKey: get(p.flags, "check"),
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
