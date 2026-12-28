import {
  actorSession,
  callerSession,
  parseCliArgs,
  resolveTask,
  verifyFlags,
  type Parsed,
} from "./cli_parser.ts";
import { formatTaskNext } from "./cli_workflow.ts";
import type { Engine } from "./engine.ts";
import { BitDeskError } from "./errors.ts";
import {
  formatRoleQueue,
  isRoleCategory,
  roleCategoryToInternal,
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
): string {
  const project = flags.get("project");
  const items = roleQueue(engine.store, category, project);
  const lines: string[] = [formatRoleQueue(category, items)];
  const session = flags.get("session") ?? process.env.BITDESK_SESSION;
  if (session) {
    const page = engine.inboxPage(session, 10);
    for (const m of page.items) {
      lines.push(
        `MSG M-${m.id} task=${m.task_id ?? "-"} from=${m.sender_session_id} "${preview(m.body, 80)}"`,
      );
    }
  }
  return lines.join("\n");
}

export function roleHelp(category: RoleCategory): string {
  switch (category) {
    case "lead":
      return `bk lead <command> (orchestrator lane)
  inbox [--project ID] [--session ID]
  next [TASK] --session ID | claim [TASK] --session ID
  start ... | task ... | contract ... | project ...`;
    case "explore":
      return `bk explore <command> (explorer lane)
  inbox [--project ID] [--session ID]
  next [TASK] --session ID | claim [TASK] --session ID
  add [TASK] --key K --source S --text D [--req R] [--session ID]
  submit [TASK] --summary S [--if-version N] [--session ID]`;
    case "plan":
      return `bk plan <command> (planner lane)
  inbox [--project ID] [--session ID]
  next [TASK] --session ID | claim [TASK] --session ID
  step add [TASK] --key K --title T --text D [--reqs K1,K2] [--session ID]
  step list [TASK] [--session ID]
  submit [TASK] --summary S [--if-version N] [--session ID]`;
    case "build":
      return `bk build <command> (builder lane)
  inbox [--project ID] [--session ID]
  next [TASK] --session ID | claim [TASK] --session ID
  submit [TASK] --summary S [--if-version N] --session ID [--worktree PATH]
  check run [TASK] (--check KEY | --all) [--session ID] | check list [TASK]`;
    case "review":
      return `bk review <command> (judge lane)
  inbox [--project ID] [--session ID]
  next [TASK] --session ID | claim [TASK] --session ID
  show <PL-*|W-*> [--session ID]
  finding add ID --severity blocker|major|minor --text D [--req R] --session ID
  finding resolve --finding F-... --artifact ID --resolution fixed|wontfix --text D
  approve|reject ID --note N [--if-version N] --session ID`;
  }
}

/**
 * Rewrites a role-scoped CLI command (`lead|explore|plan|build|review`) into
 * the canonical single Engine dispatch argv. Returns null when the command is
 * handled directly by `dispatchRoleCommand` (inbox/next/claim/help) or is not
 * a role-scoped invocation.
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
  const rest = [...prefix, ...args.slice(idx + 2)];
  if (!group || !isRoleCategory(group) || !action) return null;
  if (action === "inbox" || action === "next" || action === "help") return null;
  if (action === "claim") return null;
  if (group === "explore" && (action === "add" || action === "submit")) {
    return { category: group, targetArgs: ["research", action, ...rest] };
  }
  if (group === "plan" && (action === "step" || action === "submit")) {
    return { category: group, targetArgs: ["plan", action, ...rest] };
  }
  if (group === "build" && action === "submit") {
    return { category: group, targetArgs: ["work", "submit", ...rest] };
  }
  if (group === "build" && action === "check") {
    return { category: group, targetArgs: ["check", ...rest] };
  }
  if (group === "review") {
    if (action === "show") {
      return { category: group, targetArgs: ["show", ...rest] };
    }
    if (action === "finding" || action === "approve" || action === "reject") {
      return { category: group, targetArgs: ["review", action, ...rest] };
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
    verifyFlags(p, ["project", "session"], 2);
    return formatRoleInbox(engine, category, p.flags);
  }
  if (action === "next") {
    verifyFlags(p, ["task", "session"], [2, 3]);
    const taskId = resolveTask(engine, p.words, p.flags);
    const out = formatTaskNext(
      engine,
      engine.nextForCaller(
        taskId,
        actorSession(p.flags),
        roleCategoryToInternal(category),
      ),
    );
    return withRoleInboxNotice(engine, category, out, p.flags);
  }
  if (action === "claim") {
    verifyFlags(p, ["task", "session"], [2, 3]);
    const taskId = p.words[2] ?? p.flags.get("task");
    if (!taskId) {
      const queue = roleQueue(engine.store, category).filter(
        (q) => q.paused === 0 && q.unmetCount === 0,
      );
      if (queue.length !== 1) {
        throw new BitDeskError(
          "USAGE",
          `Pass task ID (found ${queue.length} claimable ${category} task(s))`,
          2,
        );
      }
      const r = engine.claim({
        task: queue[0]!.taskId,
        session: callerSession(p.flags),
        role: roleCategoryToInternal(category),
      });
      const out = `OK assignment=${r.id} task=${r.task_id} role=${r.role} epoch=${r.lease_epoch} status=${r.status}`;
      return withRoleInboxNotice(engine, category, out, p.flags);
    }
    const r = engine.claim({
      task: taskId,
      session: callerSession(p.flags),
      role: roleCategoryToInternal(category),
    });
    const out = `OK assignment=${r.id} task=${r.task_id} role=${r.role} epoch=${r.lease_epoch} status=${r.status}`;
    return withRoleInboxNotice(engine, category, out, p.flags);
  }
  return null;
}

export function extractRoleFlags(args: string[]): Map<string, string> {
  return parseCliArgs(args).flags;
}
