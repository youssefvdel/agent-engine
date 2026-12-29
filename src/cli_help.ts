export const TOP_HELP = `bk (bitdesk) v0.1.2 — minimal task desk for AI agents
usage: bk <role|command> [<args>] [--help]

Roles (every role uses: inbox · add · edit · finish):
  lead     start | inbox | finish (seal or deliver) | task | contract | project
  explore  inbox | add | edit | finish (-> plan)
  plan     inbox | add | edit | finish (-> review)
  build    inbox | finish (submit + run checks) | check
  review   inbox | add | edit | resolve | finish (--approve|--reject) | show

Core:
  brief [TASK]   One-command plain-text handoff brief (<=40 lines, --since <seq|iso>)
  next [TASK]    Show your single next action (--json minified)
  status         Operator overview or session status (--json minified)
  show <ID>      Inspect any ID (T-*, P-*, C-*, CD-*, RS-*, RD-*, PL-*, W-*, CR-*, M-*, sha)
  export <TASK>  Export self-contained task bundle (--out FILE)
  import <FILE>  Import task bundle into current DB
  log [TASK]     Show task event history (--json minified)
  watch [TASK]   Wait for new events (--since N, --timeout SEC, --json NDJSON)
  inbox [ack]    Read (--wait, --timeout SEC, --json minified) or ack messages
  message send   Message session or role:ROLE (--file f1,f2)
  agent          register | list
  session        start | status | close
  web            Local read-only dashboard
  ops            init | migrate | doctor | backup | restore | version

Run 'bk help <role>' or 'bk <role> --help' for flags.`;

const TOPICS: Record<string, string> = {
  start: `bk lead start [--path DIR] --title TEXT --goal TEXT [--lane patch|feature] [--to SESSION] -- CHECK_ARGV...
  Creates DB (if needed), registers repo, creates task, seals REQ-1 + ACC-1.`,

  status: `bk status [--session ID]
  Without --session: operator overview (open tasks by stage, role holders, unread queues, waiting).
  With --session: session (incl. external_ref), active task, and unread inbox count.`,

  next: `bk next [TASK] --session ID [--role ROLE]
  Show the exact next command for your role.`,

  show: `bk show <ID> [--session ID] [--step KEY] [--lines N] [--offset N] [--stdout|--stderr] [--out FILE]
  Inspect T-* (task), P-* (project), C-*/CD-* (contract), RS-*/RD-* (research), PL-* (plan), W-* (work + open findings), CR-* (check, --stdout/--stderr), M-* (msg), or object sha/prefix (>=7 hex; --out writes blob).`,

  log: `bk log [TASK] [--session ID] [--limit N] [--cursor C]
  Show recent events for a task.`,

  task: `bk lead task <new|list|assign|revoke|pause|resume|cancel>
  new --project ID --title TEXT --goal TEXT [--lane patch|feature]
  list --project ID [--limit N] [--cursor C]
  assign ID --to SESSION [--role ROLE] [--if-version N]
  revoke ID --role ROLE [--if-version N] --reason TEXT
  pause|resume|cancel ID [--if-version N] --reason TEXT`,

  contract: `bk lead contract <start|show|req|check>
  start ID [--revise --if-version N] [--waive-research REASON]
  req (add|remove) ID --key K [--title T --text D|--text-file F] [--optional]
  check (add|edit|remove) ID --key K [--title T --reqs K1,K2 --cwd REL --timeout SEC] -- ARGV...  (default timeout: 0 = unlimited, no cap)
  show ID [--full]  (use 'bk lead finish' to seal; or 'bk show C-*' for full details)`,

  inbox: `bk inbox [--session ID] [--limit N] [--cursor C]
  bk inbox ack MESSAGE --session ID`,

  message: `bk message send [--to SESSION|role:ROLE] (--text TEXT | --text-file F) [--file f1,f2] --session ID [--task ID] [--key KEY]
  Omitting --to auto-routes to the next role holder; --to role:builder|judge|... resolves active/offered holder.`,

  project: `bk lead project add PATH --name NAME [--checks worktree|in-repo] | set ID --checks worktree|in-repo | list [--limit N] [--cursor C]`,

  agent: `bk agent register --name NAME --provider PROVIDER [--model MODEL] | list`,

  session: `bk session start --agent ID [--adapter cli] [--external-ref REF] | status --session ID | close --session ID`,

  backup: `bk backup [--out DIR] | bk restore DIR [--force] | bk doctor | bk migrate | bk init [--home PATH]`,

  web: `bk web [--host HOST] [--port N] [--home PATH]
  Launch the local read-only dashboard (default 127.0.0.1:4310).`,

  workflow: `Patch:   bk lead start -> bk build finish -> bk review finish --approve -> bk lead finish
Feature: bk lead start --lane feature -> bk explore add/finish -> bk plan add/finish -> bk review finish --approve -> bk build finish -> bk review finish --approve -> bk lead finish`,
};

export function formatHelp(topic?: string): string | null {
  if (!topic) return TOP_HELP;
  return TOPICS[topic] ?? null;
}
