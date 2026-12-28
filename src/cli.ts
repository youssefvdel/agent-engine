#!/usr/bin/env bun
import { Store } from "./db.ts";
import { Engine } from "./engine.ts";
import { MeldrailError, classify } from "./errors.ts";
import { nonnegativeInteger, preview } from "./validation.ts";

const HELP = `meldrail v0.1 — compact CLI-first agent collaboration
  meldrail init [--home PATH]
  meldrail doctor | version
  meldrail project add PATH --name NAME
  meldrail project list | project show ID
  meldrail agent register --name NAME --provider PROVIDER [--model MODEL]
  meldrail agent list
  meldrail session start --agent ID [--adapter cli]
  meldrail session status --session ID
  meldrail task new --project ID --title TEXT --goal TEXT
  meldrail task list --project ID | task show ID
  meldrail task assign ID --to SESSION --role ROLE --if-version N
  meldrail task revoke ID --role ROLE --if-version N --reason TEXT
  meldrail task claim ID --role ROLE --session ID
  meldrail task heartbeat ID --session ID
  meldrail task next ID --session ID | task timeline ID
  meldrail message send --to SESSION --text TEXT --session ID [--task ID] [--key KEY]
  meldrail inbox --session ID [--limit N]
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
  "role",
  "to",
  "if-version",
  "task",
  "text",
  "key",
  "limit",
  "reason",
]);

type Parsed = {
  words: string[];
  flags: Map<string, string>;
};

export function parseCliArgs(argv: string[]): Parsed {
  const words: string[] = [];
  const flags = new Map<string, string>();
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === undefined) continue;
    if (!arg.startsWith("--")) {
      words.push(arg);
      continue;
    }
    const flag = arg.slice(2);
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
  return { words, flags };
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
}

export function dispatch(args: string[], envHome?: string): string {
  const p = parseCliArgs(args);
  const [group, action] = p.words;
  if (!group || group === "help" || group === "--help") return HELP.trimEnd();
  if (group === "version" && !action) {
    verifyFlags(p, [], 1);
    return "meldrail v0.1.0 schema=1";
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
      return `OK install=${engine.installation()} schema=1`;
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
        verifyFlags(p, ["limit"], 2);
        const rows = engine.listProjects(
          p.flags.has("limit")
            ? nonnegativeInteger(get(p.flags, "limit"), "limit", 20)
            : 5,
        );
        return rows.length
          ? rows
              .map(
                (r) => `PROJECT ${r.id} ${r.status} "${preview(r.name, 70)}"`,
              )
              .join("\n")
          : "EMPTY projects";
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
      if (action === "list") {
        verifyFlags(p, ["limit"], 2);
        const rows = engine.listAgents(
          p.flags.has("limit")
            ? nonnegativeInteger(get(p.flags, "limit"), "limit", 20)
            : 5,
        );
        return rows.length
          ? rows
              .map(
                (r) =>
                  `AGENT ${r.id} "${preview(r.display_name, 50)}" provider=${preview(r.provider, 50)}`,
              )
              .join("\n")
          : "EMPTY agents";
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
    }

    if (group === "task") {
      if (action === "new") {
        verifyFlags(p, ["project", "title", "goal"], 2);
        const r = engine.createTask({
          project: get(p.flags, "project"),
          title: get(p.flags, "title"),
          goal: get(p.flags, "goal"),
        });
        return `OK task=${r.id} state=${r.stage} version=${r.version}`;
      }
      if (action === "list") {
        verifyFlags(p, ["project", "limit"], 2);
        const rows = engine.listTasks(
          get(p.flags, "project"),
          p.flags.has("limit")
            ? nonnegativeInteger(get(p.flags, "limit"), "limit", 20)
            : 5,
        );
        return rows.length
          ? rows
              .map((r) => `TASK ${r.id} ${r.stage} "${preview(r.title, 60)}"`)
              .join("\n")
          : "EMPTY tasks";
      }
      if (action === "show") {
        verifyFlags(p, [], 3);
        const r = engine.task(p.words[2]!);
        return `TASK ${r.id} stage=${r.stage} version=${r.version} project=${r.project_id}\nGOAL ${preview(r.goal, 110)}`;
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
        return `OK assignment=${r.id} role=${r.role} status=${r.status}`;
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
      if (action === "claim") {
        verifyFlags(p, ["task", "role", "session"], [2, 3]);
        const r = engine.claim({
          task: chooseTask(p.words, p.flags),
          session: sid(p.flags),
          role: get(p.flags, "role"),
        });
        return `OK assignment=${r.id} role=${r.role} status=${r.status}`;
      }
      if (action === "heartbeat") {
        verifyFlags(p, ["task", "session"], [2, 3]);
        const r = engine.heartbeat(chooseTask(p.words, p.flags), sid(p.flags));
        return `OK assignment=${r.id} lease=renewed`;
      }
      if (action === "next") {
        verifyFlags(p, ["task", "session"], [2, 3]);
        const r = engine.next(chooseTask(p.words, p.flags), sid(p.flags));
        return `TASK ${r.task.id} stage=${r.task.stage} role=${r.assignment.role} version=${r.task.version}\nWAIT contract/plan workflow is specified but not implemented in v0.1\nDO use message send and inbox for coordination`;
      }
      if (action === "timeline") {
        verifyFlags(p, ["task", "limit"], [2, 3]);
        const rows = engine.timeline(
          chooseTask(p.words, p.flags),
          p.flags.has("limit")
            ? nonnegativeInteger(get(p.flags, "limit"), "limit", 20)
            : 5,
        );
        return rows.length
          ? rows
              .map(
                (r) =>
                  `EVENT E-${r.seq} ${r.type} by=${r.actor_session_id ?? "system"}`,
              )
              .join("\n")
          : "EMPTY events";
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
        return `MSG M-${r.id} from=${r.sender_session_id} task=${r.task_id ?? "-"}\nTEXT ${preview(r.body, 1000)}`;
      }
      if (action === "ack") {
        verifyFlags(p, ["session"], 3);
        const r = engine.acknowledge(sid(p.flags), p.words[2]!);
        return `OK message=M-${r.id} status=acked`;
      }
      if (!action) {
        verifyFlags(p, ["limit", "session"], 1);
        const max = p.flags.has("limit")
          ? nonnegativeInteger(get(p.flags, "limit"), "limit", 20)
          : 5;
        const rows = engine.inbox(sid(p.flags), max);
        return rows.length
          ? rows
              .map(
                (r) =>
                  `MSG M-${r.id} task=${r.task_id ?? "-"} from=${r.sender_session_id} "${preview(r.body, 90)}"`,
              )
              .join("\n")
          : "EMPTY inbox";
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
