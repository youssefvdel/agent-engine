# BitDesk (`bk`) — Minimal Self-Describing CLI Reference

> Single source of truth for the implemented CLI in `src/cli.ts`, `src/cli_roles.ts`, `src/role_simple.ts`, and `src/cli_help.ts` (v0.1.2, schema v7).
> Removed redundant verbs (`seal`, `deliver`, `submit`, `step`, `approve`, `reject`, `finding add`, `<role> next`, `<role> claim`, `task claim|release|heartbeat|graph|depend`) return `ERR USAGE` with a 1-line replacement hint.

## Roles (every role uses `inbox` · `add` · `edit` · `finish`)

| Role | Commands |
| --- | --- |
| **`bk lead`** | `start`, `inbox`, `finish` *(seal draft, deliver verified, or `--waive-review --reason` from `work_review`)*, `task (new\|list\|assign\|revoke\|pause\|resume\|cancel)`, `contract (start\|show [--full]\|req add\|edit\|remove\|check add\|edit\|remove)`, `project (add\|set\|list)` |
| **`bk explore`** | `inbox`, `add` *(`--text`; separate multiple with `---`)*, `edit <KEY>` *(`--text` or `--old`/`--new`)*, `finish` *(→ `plan`)* |
| **`bk plan`** | `inbox`, `add` *(`--text`; separate multiple with `---`)*, `edit <KEY>` *(`--text` or `--old`/`--new`)*, `finish` *(→ `review`)* |
| **`bk build`** | `inbox`, `finish` *(submit + run checks + `--evidence f1,f2` + `--next-step`\|`--next-step-file` + `--in-repo`\|`--detached`)*, `check (run\|list\|tail\|recover)` |
| **`bk review`** | `inbox`, `show <PL-*\|W-*>`, `findings <T-*\|W-*>`, `add` *(finding)*, `edit <RF-ID>` *(`--text` or `--old`/`--new`)*, `resolve`, `finish (--approve\|--reject)` |

## Shared Core

`brief [TASK]` *(`<=40 lines`, plain text, `--since`)* · `status` · `next` · `show <ID>` *(`T-`, `P-`, `C-`, `CD-`, `RS-`, `RD-`, `PL-`, `W-`, `CR- [--stdout|--stderr]`, `M-`, `sha/prefix` with `--lines`/`--offset`/`--out`)* · `export <T-*> --out <FILE>` · `import <FILE>` · `log` · `watch [TASK]` *(`--since`, `--timeout`, `--json` NDJSON)* · `inbox [ack]` *(`--wait`, `--timeout`)* · `message send` *(`--to` auto-routes or `role:ROLE`, `--file f1,f2`)* · `agent (register\|list)` · `session (start\|status\|close)` · `web` · ops (`init`, `migrate`, `doctor`, `backup`, `restore`, `help`, `version`). Opt-in `--json` (minified single-line) on `next`, `status`, `inbox`, `log`, `check list`, `check tail`, `review findings`, and role `inbox`.

## Automatic Behavior (zero extra LLM steps)

- Auto-detects the project from your current Git directory (including subfolders & linked worktrees) for `inbox`, `add`, `finish`, and `lead task list`.
- Auto-claims offered **or unassigned** roles on first `add` / `edit` / `finish` (including `orchestrator` on `bk lead contract` / `bk lead finish`).
- Check `--timeout SEC` defaults to `0` (**unlimited**, no upper cap); explicit positive `N` enforces an `N`-second kill timer.
- Auto-resolves `<TASK>`, `<PL-*|W-*>`, `--if-version`, `--if-draft-version`, and `--role` on `assign`.
- Auto-generates sequential keys (`R1`, `R2`, `S1`, `S2`).
- Auto-detects overlapping Git files on `bk build finish` (`CONFLICT files=... with=...`).
- Auto-delivers handoff notices on every stage transition (including `contract seal` and `build finish`), with finding previews on rejections.
- Auto-routes `bk message send` to the next role holder when `--to` is omitted.
