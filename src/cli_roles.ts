import { parseCliArgs, verifyFlags, type Parsed } from "./cli_parser.ts";
import type { Engine } from "./engine.ts";
import { BitDeskError } from "./errors.ts";
import {
  formatRoleQueue,
  isRoleCategory,
  projectIdForCwd,
  roleInboxNotice,
  roleQueue,
  type RoleCategory,
} from "./role_queues.ts";
import { preview } from "./validation.ts";

export function withRoleInboxNotice(
  engine: Engine,
  category: RoleCategory,
  output: string,
  flags: Map<string, string>,
): string {
  const session = flags.get("session") ?? process.env.BITDESK_SESSION;
  const notice = roleInboxNotice(engine.store, category, session);
  return notice.text ? `${output}\n${notice.text}` : output;
}

export function formatRoleInbox(
  engine: Engine,
  category: RoleCategory,
  flags: Map<string, string>,
  asJson = false,
): string {
  const project =
    flags.get("project") ?? projectIdForCwd(engine.store) ?? undefined;
  const items = roleQueue(engine.store, category, project);
  const session = flags.get("session") ?? process.env.BITDESK_SESSION;
  const messages = session ? engine.inboxPage(session, 10).items : [];
  if (asJson) {
    return JSON.stringify({
      role: category,
      project: project ?? null,
      queue: items,
      messages: messages.map((m) => ({
        id: `M-${m.id}`,
        taskId: m.task_id,
        from: m.sender_session_id,
        body: m.body,
      })),
    });
  }
  const lines: string[] = [formatRoleQueue(category, items)];
  for (const m of messages) {
    lines.push(
      `MSG M-${m.id} task=${m.task_id ?? "-"} from=${m.sender_session_id} "${preview(m.body, 80)}"`,
    );
  }
  return lines.join("\n");
}

export function roleHelp(category: RoleCategory): string {
  switch (category) {
    case "lead":
      return `bk lead <command> (starts & finishes tasks)
  start --title T --goal G [--lane patch|feature] -- CHECK_ARGV...
  inbox [--project ID]
  finish [TASK] [--kind merge|handoff|deploy] [--ref REF] [--note N]  (seals draft or delivers verified)
  task (new | list | assign | revoke | pause | resume | cancel)
  contract (start | show | req add|edit|remove | check add|edit|remove)
  project (add | list)`;
    case "explore":
      return `bk explore <command> (researches codebase before planning)
  inbox [--project ID]
  add [TASK] [--source S] [--req R] --text TEXT [--session ID]  (separate multiple items with ---)
  edit <KEY> [--source S] [--req R] (--text NEW | --old OLD --new NEW) [--session ID]
  finish [TASK] --summary S [--session ID]  (hands off to plan)`;
    case "plan":
      return `bk plan <command> (turns research into steps)
  inbox [--project ID]
  add [TASK] [--title T] [--reqs K1,K2] --text TEXT [--session ID]  (separate multiple items with ---)
  edit <KEY> [--title T] [--reqs K1,K2] (--text NEW | --old OLD --new NEW) [--session ID]
  finish [TASK] --summary S [--session ID]  (hands off to review)`;
    case "build":
      return `bk build <command> (commits work & runs checks)
  inbox [--project ID]
  finish [TASK] --summary S [--worktree PATH] [--in-repo] --session ID  (submits + runs all checks)
  check (run [--in-repo] | list | recover)`;
    case "review":
      return `bk review <command> (reviews plan or finished work)
  inbox [--project ID]
  show <PL-*|W-*> [--session ID]
  add [ID] [--severity blocker|major|minor] --text TEXT [--session ID]  (separate multiple items with ---)
  edit <RF-ID> [--severity S] [--req R] (--text NEW | --old OLD --new NEW) [--session ID]
  resolve --finding F-... --artifact ID --resolution fixed|wontfix --text D [--session ID]
  finish [ID] (--approve | --reject) --note N --session ID`;
  }
}

const REMOVED_ROLE_REDIRECTS: Record<string, string> = {
  "lead:claim": "bk lead task assign",
  "lead:next": "bk next",
  "lead:contract:seal": "bk lead finish",
  "lead:task:deliver": "bk lead finish",
  "lead:task:claim": "automatic on add/finish",
  "lead:task:release": "bk lead task revoke",
  "lead:task:heartbeat": "automatic (leases auto-expire)",
  "lead:task:graph":
    "removed (file conflicts are auto-detected on build finish)",
  "lead:task:depend":
    "removed (file conflicts are auto-detected on build finish)",
  "explore:next": "bk next",
  "explore:claim": "automatic on bk explore add/finish",
  "explore:submit": "bk explore finish",
  "plan:next": "bk next",
  "plan:claim": "automatic on bk plan add/finish",
  "plan:step": "bk plan add (or bk show PL-*)",
  "plan:submit": "bk plan finish",
  "build:next": "bk next",
  "build:claim": "automatic on bk build finish",
  "build:submit": "bk build finish",
  "review:next": "bk next",
  "review:claim": "automatic on bk review add/finish",
  "review:approve": "bk review finish --approve",
  "review:reject": "bk review finish --reject",
  "review:finding:add": "bk review add",
  "review:finding:resolve": "bk review resolve",
};

/**
 * Rewrites a role-scoped CLI command (`lead|explore|plan|build|review`) into
 * the canonical single Engine dispatch argv. Rejects removed redundant verbs
 * with a direct 1-line replacement hint.
 */
export function rewriteRoleArgs(args: string[]): {
  category: RoleCategory;
  targetArgs: string[];
} | null {
  const prefix: string[] = [];
  let idx = 0;
  while (idx < args.length) {
    const cur = args[idx]!;
    if (cur === "--") break;
    if (cur.startsWith("--")) {
      prefix.push(cur);
      idx++;
      if (
        !cur.includes("=") &&
        idx < args.length &&
        !args[idx]!.startsWith("--")
      ) {
        prefix.push(args[idx]!);
        idx++;
      }
      continue;
    }
    break;
  }
  const group = args[idx];
  const action = args[idx + 1];
  const sub = args[idx + 2];
  const rest = [...prefix, ...args.slice(idx + 2)];
  if (!group || !isRoleCategory(group) || !action) return null;
  if (action === "inbox" || action === "help") return null;
  if (action === "add" || action === "edit" || action === "finish") return null;

  const twoKey = `${group}:${action}`;
  const threeKey = sub ? `${group}:${action}:${sub}` : "";
  const redirect =
    REMOVED_ROLE_REDIRECTS[threeKey] ?? REMOVED_ROLE_REDIRECTS[twoKey];
  if (redirect) {
    throw new BitDeskError(
      "USAGE",
      `'bk ${group} ${action}${threeKey && REMOVED_ROLE_REDIRECTS[threeKey] ? ` ${sub}` : ""}' was removed; use '${redirect}'`,
      2,
    );
  }

  if (group === "build" && action === "check") {
    return { category: group, targetArgs: ["check", ...rest] };
  }
  if (group === "review") {
    if (action === "show") {
      return { category: group, targetArgs: ["show", ...rest] };
    }
    if (action === "findings") {
      return { category: group, targetArgs: ["review", "findings", ...rest] };
    }
    if (action === "resolve") {
      return {
        category: group,
        targetArgs: ["review", "finding", "resolve", ...rest],
      };
    }
  }
  if (group === "lead") {
    if (
      action === "start" ||
      action === "task" ||
      action === "contract" ||
      action === "project"
    ) {
      return { category: group, targetArgs: [action, ...rest] };
    }
  }
  return null;
}

export function handleRoleDirect(
  category: RoleCategory,
  action: string | undefined,
  p: Parsed,
  engine: Engine,
): string | null {
  if (!action || action === "help" || p.bools.has("help")) {
    return roleHelp(category);
  }
  if (action === "inbox") {
    verifyFlags(p, ["project", "session", "json"], 2);
    return formatRoleInbox(engine, category, p.flags, p.bools.has("json"));
  }
  return null;
}

export function extractRoleFlags(args: string[]): Map<string, string> {
  return parseCliArgs(args).flags;
}
