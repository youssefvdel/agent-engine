---
name: bk
description: Shared coordination rules for BitDesk (`bk`) multi-agent task workflows.
---

# BitDesk (`bk`) — Shared Agent Rules

Run `bk` inside the project's Git repo (any subfolder or worktree). It **auto-detects the project** from `cwd`. Default output is compact plain `key=value` text.

## Setup (once per session)
```sh
bk session start --agent <A-ID> --external-ref <your-tab-id>
export BITDESK_SESSION=<S-ID>
```

## Core Rhythm (every role)
1. `bk brief [TASK]` — one-call handoff brief (<=40 lines: stage, role, goal, reqs, checks, open findings, unread msgs, summary, evidence, last 3 events, `NEXT`)
2. `bk <role> inbox` — tasks waiting for your role + unread messages
3. `bk <role> add --text "..."` — add 1 or more items separated by `---`
4. `bk <role> finish ...` — complete your step and hand off to the next role

Roles **auto-claim** on first `add`/`edit`/`finish` (offered assignments never expire until claimed; active 30m leases auto-refresh on activity and every 10m during checks).

## Shared Commands
```sh
bk brief [TASK] [--since <seq|iso>]          # <=40-line catch-up / handoff brief
bk next [TASK]                               # single next action (<=4 lines)
bk status [--session ID]                     # operator overview or session status (shows external_ref)
bk show <ID>                                 # T-*, P-*, C-*, CD-*, RS-*, RD-*, PL-*, W-*, CR-*, M-*, sha/prefix
bk show CR-<ID> --stdout|--stderr [--lines N] [--offset M]
bk show <sha-or-prefix> --out <FILE>         # extract stored attachment/evidence blob
bk log [TASK]                                # recent events
bk watch [TASK] [--since N] [--timeout SEC]  # wait for new events (opt-in --json NDJSON)
bk inbox [--wait --timeout SEC]              # unread messages
bk inbox ack M-<ID>                          # mark message read
bk message send [--to SESSION|role:ROLE] [--file f1,f2] --text "..."
bk export <T-ID> --out <FILE>                # portable self-contained task bundle
bk import <FILE>                             # import task bundle into current DB
```

Opt-in minified single-line `--json` is available on `next`, `status`, `inbox`, `log`, `check list`, `check tail`, `review findings`, and `<role> inbox`. Never default to JSON; `brief` and `show` are plain text only.

## Batch Format (`--text` only — no temp files)
Recognized headers: `key:`, `source:`, `req:`, `reqs:`, `title:`, `severity:`.
```sh
bk <role> add --text "source: src/a.ts:10
req: REQ-1
First item body.
---
source: src/b.ts:20
Second item body."
```

## Errors
- Output is 1 line `OK ...` or `ERR <CODE> <msg>` (nonzero exit).
- `INBOX role=<r> waiting=N unread=M -> bk <r> inbox` at the end means work is waiting (suppressed on `--json`).
