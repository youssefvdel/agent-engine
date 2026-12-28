export const TOP_HELP = `bk (bitdesk) v0.0.1 — local Git-like task, review & check desk for AI agents
usage: bk <command> [<args>] [--help]

Start & inspect:
  lead       Orchestrator lane: inbox, start, task, contract, graph, deliver
  explore    Explorer lane: inbox, next, claim, add, submit
  plan       Planner lane: inbox, next, claim, step add|list, submit
  build      Builder lane: inbox, next, claim, submit, check run|list
  review     Judge lane: inbox, next, claim, show, finding, approve, reject

Shared commands:
  start      Auto-init repo, create task + contract, optionally assign
  status     Show current session, active task, and unread inbox count
  next       Show the single next action for your active task
  show       Inspect any ID (T-*, P-*, PL-*, W-*, CR-*, M-*, or sha256)
  log        Show task event history
  web        Launch the local human monitoring dashboard on demand

Workflow & coordination:
  task       Manage tasks, roles, leases, dependencies, and schedule graph
  contract   Draft and seal requirements + argv acceptance checks
  research   Stage and submit verified research findings
  plan       Stage steps and submit plans
  work       Submit clean Git snapshots for verification
  check      Run detached-worktree checks, list, or recover stale runs
  review     Add/resolve findings, approve or reject artifacts
  inbox      List unread messages and ack ('message send' to reply)
  project    Register and list Git repositories
  agent      Register, list, enable, or disable agents
  session    Start (reuses matching --external-ref), check status, or close
  backup     Backup, restore, doctor, migrate, or init local state
  web        Launch the local human monitoring dashboard on demand

Run 'bk help <command>' or 'bk <command> --help' for flags and examples.`;

const TOPICS: Record<string, string> = {
  start: `bk start [--path DIR] --title TEXT --goal TEXT [--lane patch|feature] [--to SESSION] [--role ROLE] -- ARGV...
  Auto-initializes DB, registers/reuses Git repo, creates task, and seals REQ-1 + ACC-1.
  Example: bk start --title "Fix auth" --goal "Handle expiry" --to S-1 -- bun test`,

  status: `bk status [--session ID]
  Show active session state, assigned task, and unread inbox count (<=4 lines).
  Example: bk status --session S-1`,

  next: `bk next [TASK] --session ID [--role ROLE]
  Show the next permitted action for your role (auto-picks if 1 active task).
  Example: bk next --session S-1`,

  show: `bk show <ID> [--session ID] [--step KEY] [--lines N]
  Inspect any BitDesk ID by prefix: T-* (task), P-* (project), PL-* (plan, or review with --session),
  W-* (work review summary), CR-* (check run), M-* (inbox message), or 64-hex sha256 (evidence).`,

  log: `bk log [TASK] [--session ID] [--limit N] [--cursor C]
  Show recent immutable events for a task (auto-picks if 1 active task for --session).
  Example: bk log T-123 --limit 10`,

  task: `bk task <subcommand>
  new --project ID --title TEXT --goal TEXT [--lane patch|feature]
  list --project ID [--limit N] [--cursor C]
  assign ID --to SESSION --role ROLE --if-version N
  claim ID --role ROLE --session ID | release ID --role ROLE --session ID
  revoke ID --role ROLE --if-version N --reason TEXT
  pause|resume|cancel ID --if-version N --reason TEXT
  depend (add|remove) ID --on DEP_ID [--kind verified|delivered] --if-version N
  graph --project ID | heartbeat ID --session ID
  deliver [ID] --kind handoff|merge|deploy --ref REF --note TEXT --if-version N [--key KEY]`,

  contract: `bk contract <subcommand>
  start ID [--revise --if-version N] [--session ID] [--waive-research REASON]
  req (add|remove) ID --key K [--title T --text D|--text-file F] [--optional] [--if-draft-version N]
  check (add|remove) ID --key K [--title T --reqs K1,K2 --cwd REL --timeout SEC] -- ARGV...
  seal ID --if-draft-version N --if-version M [--session ID] | show ID`,

  research: `bk research <subcommand>
  add [TASK] --key K --source S (--text D | --text-file F) [--req R] [--if-draft-version N] [--session ID]
  submit [TASK] --summary S --if-version N [--if-draft-version M] [--session ID] [--key KEY]`,

  plan: `bk plan <subcommand>
  step add [TASK] --key K --title T (--text D | --text-file F) [--reqs K1,K2] [--if-draft-version N] [--session ID]
  step list [TASK]
  submit [TASK] --summary S --if-version N [--if-draft-version M] [--session ID] [--key KEY]`,

  work: `bk work submit [TASK] --summary S [--if-version N] --session ID [--worktree PATH] [--key KEY]
  Captures a clean Git commit/tree snapshot and queues contract acceptance checks.`,

  check: `bk check <subcommand>
  run [TASK] (--check KEY | --all) [--session ID]
  list [TASK] [--work ID] [--session ID] | recover [TASK]`,

  review: `bk review <subcommand>
  finding add ID --severity blocker|major|minor (--text D | --text-file F) [--req R] --session ID
  finding resolve --finding F-... --artifact ID --resolution fixed|wontfix (--text D | --text-file F)
  approve|reject ID --note N [--if-version N] --session ID [--key KEY]`,

  inbox: `bk inbox [--session ID] [--limit N] [--cursor C]
  bk inbox ack MESSAGE --session ID  (use 'bk show M-...' to read a message)`,

  message: `bk message send --to SESSION (--text TEXT | --text-file F) --session ID [--task ID] [--key KEY]`,

  project: `bk project add PATH --name NAME | list [--limit N] [--cursor C]`,

  agent: `bk agent register --name NAME --provider PROVIDER [--model MODEL] | list | enable ID | disable ID`,

  session: `bk session start --agent ID [--adapter cli] [--external-ref REF] | status --session ID | close --session ID`,

  backup: `bk backup [--out DIR] | bk restore DIR [--force] | bk doctor | bk migrate | bk init [--home PATH]`,

  web: `bk web [--host HOST] [--port N] [--home PATH]
  Launch the local read-only web dashboard (default 127.0.0.1:4310) showing all tracked repos.
  Stop the server at any time by pressing Ctrl+C or closing the terminal session.`,

  workflow: `Patch lane: start -> (build) -> work submit -> check run --all -> review approve -> task deliver
Feature lane: start --lane feature -> research -> plan -> review approve -> work submit -> check run -> review approve -> task deliver`,
};

export function formatHelp(topic?: string): string | null {
  if (!topic) return TOP_HELP;
  return TOPICS[topic] ?? null;
}
