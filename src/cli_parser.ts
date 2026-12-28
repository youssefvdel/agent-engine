import { BitDeskError } from "./errors.ts";

export const HELP = `bk (bitdesk) v0.0.1 — compact CLI-first agent collaboration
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
