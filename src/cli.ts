#!/usr/bin/env bun
import { Store } from "./db.ts";
import { Engine } from "./engine.ts";
import { MeldrailError, classify } from "./errors.ts";
import { SCHEMA_VERSION } from "./migrations.ts";
import { nonnegativeInteger, preview } from "./validation.ts";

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

const HELP = `meldrail v0.1 — compact CLI-first agent collaboration
  meldrail init [--home PATH]
  meldrail migrate [--home PATH]
  meldrail doctor | version
  meldrail project add PATH --name NAME
  meldrail project list [--limit N] [--cursor C] | project show ID
  meldrail agent register --name NAME --provider PROVIDER [--model MODEL]
  meldrail agent list [--limit N] [--cursor C] | agent enable ID | agent disable ID
  meldrail session start --agent ID [--adapter cli] [--external-ref REF]
  meldrail session status --session ID | session close --session ID [--reason TEXT]
  meldrail task new --project ID --title TEXT --goal TEXT [--lane patch|feature]
  meldrail task list --project ID [--limit N] [--cursor C] | task show ID
  meldrail task assign ID --to SESSION --role ROLE --if-version N
  meldrail task revoke ID --role ROLE --if-version N --reason TEXT
  meldrail task pause ID --if-version N --reason TEXT | task resume ID --if-version N --reason TEXT
  meldrail task cancel ID --if-version N --reason TEXT
  meldrail task claim ID --role ROLE --session ID
  meldrail task release ID --role ROLE --session ID
  meldrail task heartbeat ID --session ID [--role ROLE]
  meldrail task next ID --session ID [--role ROLE]
  meldrail task timeline ID [--limit N] [--cursor C]
  meldrail contract start ID [--session ID] [--waive-research REASON]
  meldrail contract show ID
  meldrail contract req add ID --key K --title T --text D [--optional] [--if-draft-version N] [--session ID]
  meldrail contract req remove ID --key K [--if-draft-version N] [--session ID]
  meldrail contract check add ID --key K --title T --reqs K1,K2 [--cwd REL] [--timeout SEC] [--optional] [--if-draft-version N] [--session ID] -- ARGV...
  meldrail contract check remove ID --key K [--if-draft-version N] [--session ID]
  meldrail contract seal ID --if-draft-version N --if-version M [--session ID]
  meldrail message send --to SESSION --text TEXT --session ID [--task ID] [--key KEY]
  meldrail inbox --session ID [--limit N] [--cursor C]
  meldrail inbox show MESSAGE --session ID
  meldrail inbox ack MESSAGE --session ID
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
  "key",
  "limit",
  "cursor",
  "reason",
]);

const BOOLEAN_FLAGS = new Set(["optional"]);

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
        throw new MeldrailError("USAGE", `Duplicate flag --${flag}`, 2);
      }
      bools.add(flag);
      continue;
    }
    if (!ALLOWED.has(flag) || flags.has(flag)) {
      throw new MeldrailError(
        "USAGE",
        `Unknown or duplicate flag --${flag}`,
        2,
      );
    }
    const value = argv[i + 1];
    if (value === undefined || value.startsWith("--")) {
      throw new MeldrailError("USAGE", `Missing value for --${flag}`, 2);
    }
    flags.set(flag, value);
    i++;
  }
  return { words, flags, bools, passthrough };
}

function usage(condition: boolean, message: string): asserts condition {
  if (!condition) throw new MeldrailError("USAGE", message, 2);
}

function get(flags: Map<string, string>, name: string): string {
  const value = flags.get(name);
  if (value === undefined)
    throw new MeldrailError("USAGE", `Missing --${name}`, 2);
  return value;
}

function sid(flags: Map<string, string>): string {
  const id = flags.get("session") ?? process.env.MELDRAIL_SESSION;
  if (!id)
    throw new MeldrailError(
      "SESSION_REQUIRED",
      "Pass --session ID or MELDRAIL_SESSION",
      6,
    );
  return id;
}

function chooseTask(words: string[], flags: Map<string, string>): string {
  const positional = words[2];
  const named = flags.get("task");
  if (positional && named)
    throw new MeldrailError(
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
  return flags.get("session") ?? process.env.MELDRAIL_SESSION ?? "S-operator";
}

export function dispatch(args: string[], envHome?: string): string {
  const p = parseCliArgs(args);
  const [group, action] = p.words;
  if (!group || group === "help" || group === "--help") return HELP.trimEnd();
  if (group === "version" && !action) {
    verifyFlags(p, [], 1);
    return `meldrail v0.1.0 schema=${SCHEMA_VERSION}`;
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

  const store = new Store(home === undefined ? {} : { home });
  const engine = new Engine(store);
  try {
    if (group === "doctor" && !action) {
      verifyFlags(p, [], 1);
      const result = engine.doctor();
      return `OK schema=${result.schema} integrity=${result.integrity} fks=${result.foreignKeyErrors}`;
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
        const r = engine.next(
          chooseTask(p.words, p.flags),
          sid(p.flags),
          p.flags.get("role"),
        );
        const head = `TASK ${r.task.id} stage=${r.task.stage} lane=${r.task.lane} role=${r.assignment.role} version=${r.task.version}`;
        if (r.task.paused === 1) {
          return `${head}\nWAIT task is paused by operator\nDO wait for 'task resume'`;
        }
        if (r.task.stage === "draft") {
          return `${head}\nDO start/edit contract draft, add reqs and checks, then seal\nNEXT meldrail contract show ${r.task.id}`;
        }
        if (r.task.stage === "building") {
          return `${head}\nCONTRACT ${r.task.current_contract_id ?? "-"}\nWAIT work submit and check runner are the next slice (not yet implemented)\nDO use message send and inbox for coordination`;
        }
        return `${head}\nCONTRACT ${r.task.current_contract_id ?? "-"}\nWAIT downstream ${r.task.stage} slice is not yet implemented\nDO use message send and inbox for coordination`;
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
        verifyFlags(p, ["task", "session", "waive-research"], [2, 3]);
        const waive = p.flags.get("waive-research");
        const r = engine.startContractDraft({
          task: chooseTask(p.words, p.flags),
          session: actorSession(p.flags),
          ...(waive === undefined ? {} : { waiveResearchReason: waive }),
        });
        return `OK draft=${r.id} version=${r.version} status=${r.status}`;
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
        throw new MeldrailError(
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
            "optional",
            "if-draft-version",
          ],
          [3, 4],
        );
        usage(taskArg !== undefined, "Missing task ID");
        const r = engine.addContractRequirement({
          task: taskArg,
          session: actorSession(p.flags),
          key: get(p.flags, "key"),
          title: get(p.flags, "title"),
          detail: get(p.flags, "text"),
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

    if (group === "message" && action === "send") {
      verifyFlags(p, ["to", "text", "task", "key", "session"], 2);
      const task = p.flags.get("task");
      const key = p.flags.get("key");
      const r = engine.send({
        from: sid(p.flags),
        to: get(p.flags, "to"),
        body: get(p.flags, "text"),
        ...(task === undefined ? {} : { task }),
        ...(key === undefined ? {} : { key }),
      });
      return `OK message=M-${r.id} to=${r.target_session_id} status=${r.acknowledged_at === null ? "queued" : "acked"}`;
    }

    if (group === "inbox") {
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

    throw new MeldrailError("USAGE", "Unknown command; run 'meldrail help'", 2);
  } finally {
    store.close();
  }
}

if (import.meta.main) {
  try {
    console.log(dispatch(process.argv.slice(2)));
  } catch (error) {
    const failure = classify(error);
    console.error(`ERR ${failure.code} ${preview(failure.message, 180)}`);
    if (failure.next) console.error(`NEXT ${failure.next}`);
    if (process.env.MELDRAIL_DEBUG === "1") console.error(error);
    process.exitCode = failure.exitCode;
  }
}
