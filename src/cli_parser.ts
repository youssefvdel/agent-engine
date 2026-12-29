import type { Engine } from "./engine.ts";
import { BitDeskError } from "./errors.ts";
import { nonnegativeInteger } from "./validation.ts";

export { TOP_HELP as HELP, formatHelp } from "./cli_help.ts";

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
  "offset",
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
  "host",
  "port",
  "file",
  "on",
  "old",
  "new",
  "checks",
  "evidence",
  "summary-file",
  "next-step",
  "next-step-file",
  "since",
]);

const BOOLEAN_FLAGS = new Set([
  "optional",
  "all",
  "revise",
  "force",
  "approve",
  "reject",
  "in-repo",
  "detached",
  "waive-review",
  "full",
  "stdout",
  "stderr",
  "json",
  "wait",
  "help",
]);

export type Parsed = {
  words: string[];
  flags: Map<string, string>;
  bools: Set<string>;
  passthrough: string[];
};

export function sanitizeMultiline(value: string): string {
  return Array.from(value, (char) => {
    const c = char.charCodeAt(0);
    return c === 127 || (c < 32 && c !== 9 && c !== 10 && c !== 13)
      ? " "
      : char;
  })
    .join("")
    .trimEnd();
}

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
    if (arg === "-h") {
      bools.add("help");
      continue;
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

export function usage(condition: boolean, message: string): asserts condition {
  if (!condition) throw new BitDeskError("USAGE", message, 2);
}

export function getFlag(flags: Map<string, string>, name: string): string {
  const value = flags.get(name);
  if (value === undefined)
    throw new BitDeskError("USAGE", `Missing --${name}`, 2);
  return value;
}

export function callerSession(flags: Map<string, string>): string {
  const id = flags.get("session") ?? process.env.BITDESK_SESSION;
  if (!id)
    throw new BitDeskError(
      "SESSION_REQUIRED",
      "Pass --session ID or BITDESK_SESSION",
      6,
    );
  return id;
}

export function actorSession(flags: Map<string, string>): string {
  return flags.get("session") ?? process.env.BITDESK_SESSION ?? "S-operator";
}

export function chooseTask(
  words: string[],
  flags: Map<string, string>,
): string {
  const positional = words[2];
  const named = flags.get("task");
  if (positional && named)
    throw new BitDeskError(
      "USAGE",
      "Provide task ID either as positional or --task, not both",
      2,
    );
  return positional ?? getFlag(flags, "task");
}

export function chooseSubTask(
  words: string[],
  flags: Map<string, string>,
): string | undefined {
  const positional = words[3];
  const named = flags.get("task");
  if (positional && named) {
    throw new BitDeskError(
      "USAGE",
      "Provide task ID either as positional or --task, not both",
      2,
    );
  }
  return positional ?? named;
}

export function resolveTask(
  engine: Engine,
  words: string[],
  flags: Map<string, string>,
  index = 2,
): string {
  const positional = words[index];
  const named = flags.get("task");
  if (positional && named) {
    throw new BitDeskError(
      "USAGE",
      "Provide task ID either as positional or --task, not both",
      2,
    );
  }
  const explicit = positional ?? named;
  if (explicit) return explicit;
  const caller = flags.get("session") ?? process.env.BITDESK_SESSION;
  if (!caller) {
    throw new BitDeskError(
      "USAGE",
      "Missing task ID (pass task ID or set --session / BITDESK_SESSION)",
      2,
    );
  }
  const active = engine.activeAssignmentsForSession(caller);
  if (active.length === 1) return active[0]!.task_id;
  if (active.length === 0) {
    throw new BitDeskError(
      "USAGE",
      `No active task for session ${caller}; pass task ID explicitly`,
      2,
    );
  }
  throw new BitDeskError(
    "USAGE",
    `Multiple active tasks for session ${caller}; pass task ID explicitly`,
    2,
  );
}

export function resolveTaskVersion(
  engine: Engine,
  taskId: string,
  flags: Map<string, string>,
): number {
  if (flags.has("if-version")) {
    return nonnegativeInteger(getFlag(flags, "if-version"), "if-version");
  }
  return engine.task(taskId).version;
}

export function resolveContractDraftVersion(
  engine: Engine,
  taskId: string,
  flags: Map<string, string>,
): number {
  if (flags.has("if-draft-version")) {
    return nonnegativeInteger(
      getFlag(flags, "if-draft-version"),
      "if-draft-version",
    );
  }
  const summary = engine.contractSummary(taskId);
  if (summary.mode !== "draft") {
    throw new BitDeskError(
      "NOT_FOUND",
      `No active contract draft for task ${taskId}`,
      3,
    );
  }
  return summary.draft.version;
}

export function verifyFlags(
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
