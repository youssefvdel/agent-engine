---
name: bk
description: Shared coordination rules for BitDesk (`bk`) multi-agent task workflows.
---

# BitDesk (`bk`) — Shared Agent Rules

Run `bk` inside the project's Git repo (any subfolder or worktree). It **auto-detects the project** from `cwd`.

## Setup (once per session)
```sh
bk session start --agent <A-ID> --external-ref <your-tab-id>
# Export it so you never repeat --session:
export BITDESK_SESSION=<S-ID>
```

## Core Rhythm (every role)
1. `bk <role> inbox` — see tasks waiting for your role + unread messages
2. `bk <role> add --text "..."` — add 1 item or multiple items separated by `---`
3. `bk <role> finish ...` — complete your step and hand off to the next role

Roles **auto-claim** on first `add` / `finish`. Task IDs, review artifact IDs, keys (`R1`, `S1`), and `--if-version` are all **auto-resolved**.

## Shared Commands
```sh
bk next                  # single next action for your active task (<=4 lines)
bk status                # session, active task, unread count
bk show <ID>             # inspect T-*, P-*, PL-*, W-*, CR-*, M-*, or sha256
bk log [TASK]            # recent events
bk inbox                 # unread messages
bk inbox ack M-<ID>      # mark message read
bk message send --text "..."   # auto-routes to the next role holder
```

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
- Output is always 1 line `OK ...` or `ERR <CODE> <msg>` (nonzero exit).
- `INBOX role=<r> waiting=N unread=M -> bk <r> inbox` at the end of a command means work is waiting.
