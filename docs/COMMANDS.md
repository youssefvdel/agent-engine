# BitDesk (`bk`) — Implemented Command Reference

> This document describes the **actual implemented CLI** in `src/cli.ts`, `src/cli_roles.ts`, `src/role_simple.ts`, `src/cli_workflow.ts`, and `src/cli_help.ts` (v0.0.1, schema v4).
> Legacy flat commands (`bk start`, `bk task`, `bk contract`, `bk project`, `bk research`, `bk work`, `bk check`) have been **removed** so there is **one canonical way** to run every action.

---

## Unified 3-Verb Workflow (`inbox` · `add` · `finish`)

Every role lane shares the exact same simple rhythm. Keys (`R1`, `S1`), task IDs, current review artifacts, offered-role `claim`, and `--if-version` are all **auto-generated or auto-resolved** when omitted:

| Role | `inbox` | `add` *(1 item or `--file` batch separated by `---`)* | `finish` |
| --- | --- | --- | --- |
| **`bk lead`** | waiting tasks (`draft`/`verified`) + unread | *(use `contract req/check` for multi-req)* | seals contract (if `draft`) or delivers (if `verified`) |
| **`bk explore`** | waiting tasks (`researching`) + unread | `bk explore add [--source S] [--req R] (--text D \| --file F)` | `bk explore finish --summary S` → `planning` |
| **`bk plan`** | waiting tasks (`planning`) + unread | `bk plan add [--title T] [--reqs K1,K2] (--text D \| --file F)` | `bk plan finish --summary S` → `plan_review` |
| **`bk build`** | waiting tasks (`building`/`verifying`) + unread | — | `bk build finish --summary S` *(submit + run all checks)* → `work_review` |
| **`bk review`** | waiting tasks (`plan_review`/`work_review`) + unread | `bk review add [--severity S] (--text D \| --file F)` | `bk review finish (--approve \| --reject) --note N` |

**Batch `--file` format (zero JSON):**
```md
source: src/auth.ts:10
req: REQ-1
Expiry checked here without skew tolerance.
---
source: tests/auth.test.ts
No test covers refresh within 30s of expiry.
```

---

## Quick Glossary (The Words That Confuse People Most)

| Word | Plain-English Meaning |
| --- | --- |
| **`inbox`** | Shows tasks currently waiting for that role (even if nobody claimed them yet) **plus** any unread direct/handoff messages for your `--session`. |
| **`next`** | Tells you in ≤4 lines: *"Here is your task, its current stage, and the single exact command you should run next."* |
| **`claim`** | Locks a task's role (`explorer`, `planner`, `builder`, `judge`, or `orchestrator`) to your session so two agents cannot accidentally work on the same role at the same time. |
| **`add`** (in `bk explore add`) | Saves **one** research note/finding (e.g., `"src/auth.ts:10-40 handles expiry"`) into a draft so you can stage notes incrementally before calling `submit`. |
| **`step add`** (in `bk plan step add`) | Saves **one** step of your plan, linked to the contract requirement(s) it solves (`--reqs REQ-1`). |
| **`submit`** | Freezes your draft (research, plan, or clean Git commit) and automatically hands the task off to the next role's inbox/queue. |
| **`finding add` / `finding resolve`** | `add` logs a bug/issue during review (`blocker`, `major`, `minor`). `resolve` marks that finding `fixed` (or `wontfix`) on a newer revision. |

> **Automatic tail notice:** Whenever any role runs a command under `bk lead`, `bk explore`, `bk plan`, `bk build`, or `bk review`, if that role has waiting tasks or unread messages, BitDesk appends one line at the bottom:
> ```text
> INBOX role=review waiting=1 unread=1 -> bk review inbox
> ```

---

## Full Canonical Command Tree

```mermaid
flowchart LR
  BK["bk"]

  BK --> LEAD["lead<br/>(draft, verified)"]
  BK --> EXP["explore<br/>(researching)"]
  BK --> PLAN["plan<br/>(planning)"]
  BK --> BUILD["build<br/>(building, verifying)"]
  BK --> REV["review<br/>(plan_review, work_review)"]
  BK --> SHARED["shared utilities"]

  LEAD --> L_BASE["inbox / next / claim"]
  LEAD --> L_START["start"]
  LEAD --> L_TASK["task"]
  L_TASK --> LT_OPS["new / list / assign / revoke<br/>pause / resume / cancel<br/>depend add|remove<br/>graph / deliver / release / heartbeat"]
  LEAD --> L_CON["contract"]
  L_CON --> LC_OPS["start / seal / show<br/>req add|remove<br/>check add|remove"]
  LEAD --> L_PROJ["project add|list"]

  EXP --> E_OPS["inbox / next / claim<br/>add / submit"]
  PLAN --> P_OPS["inbox / next / claim<br/>step add|list / submit"]

  BUILD --> B_OPS["inbox / next / claim / submit"]
  BUILD --> B_CHK["check"]
  B_CHK --> BC_OPS["run --all|--check<br/>list / recover"]

  REV --> R_OPS["inbox / next / claim / show<br/>finding add|resolve<br/>approve / reject"]

  SHARED --> S_CORE["status / next / show / log"]
  SHARED --> S_MSG["inbox / message send"]
  SHARED --> S_ID["agent / session"]
  SHARED --> S_WEB["web --host --port"]
  SHARED --> S_OPS["init / migrate / doctor<br/>backup / restore"]
  SHARED --> S_META["help / version"]
```

---

## Role-by-Role Reference

### 1. `bk lead` — Orchestrator Lane (`draft`, `verified`)

Creates repositories/tasks/contracts, assigns roles, tracks the wave schedule graph, and records final delivery.

| Command | What it does |
| --- | --- |
| `bk lead inbox [--project ID] [--session ID]` | Lists tasks waiting for `lead` (`draft` or `verified`) and unread messages. |
| `bk lead next [TASK] --session ID` | Prints the next allowed action for the orchestrator. |
| `bk lead claim [TASK] --session ID` | Claims the `orchestrator` role (auto-picks if exactly 1 claimable task). |
| `bk lead start [--path DIR] --title T --goal G [--lane patch\|feature] [--to S] [--role R] -- ARGV...` | **One-shot setup:** auto-initializes DB, registers/reuses Git repo, creates task, seals `REQ-1` + `ACC-1`, and optionally assigns a role. |
| `bk lead project add PATH --name NAME` | Registers a Git repository root. |
| `bk lead project list` | Lists registered repositories. |
| `bk lead task new --project P --title T --goal G [--lane patch\|feature]` | Creates a blank task in `draft` (for multi-requirement contracts). |
| `bk lead task list --project P` | Lists tasks in a project. |
| `bk lead task assign T --to S --role R --if-version N` | Offers a role (`orchestrator\|explorer\|planner\|builder\|judge`) to session `S`. |
| `bk lead task revoke T --role R --if-version N --reason TEXT` | Immediately revokes/fences a role assignment (e.g. crashed agent). |
| `bk lead task pause\|resume\|cancel T --if-version N --reason TEXT` | Pauses, resumes, or cancels a task. |
| `bk lead task depend (add\|remove) T --on DEP [--kind verified\|delivered] --if-version N` | Adds/removes a dependency edge (cycles and cross-project edges are blocked). |
| `bk lead task graph --project P` | Prints parallel/serial execution waves (`WAVE 1 [parallel]`, `WAVE 2 [serial]`). |
| `bk lead task deliver [T] --kind handoff\|merge\|deploy --ref REF --note N [--if-version N]` | Marks a `verified` task as `delivered` (records commit/branch ref). |
| `bk lead contract start T [--revise --if-version N] [--waive-research REASON]` | Starts a contract draft (or revises a sealed one). |
| `bk lead contract req add\|remove T --key K [--title T --text D] [--optional]` | Adds or removes a requirement on the draft. |
| `bk lead contract check add\|remove T --key K [--title T --reqs K1,K2 --timeout SEC] -- ARGV...` | Adds or removes an argv-based acceptance check (never shell-interpolated). |
| `bk lead contract seal [T] [--if-draft-version N] [--if-version M]` | Seals the contract and moves the task into `researching` (`feature`) or `building` (`patch`). |
| `bk lead contract show [T]` | Shows the active draft or sealed contract. |

---

### 2. `bk explore` — Explorer Lane (`researching`)

Used on the **`feature` lane** (unless `--waive-research` was passed) to gather verified facts about the codebase before planning.

| Command | What it does |
| --- | --- |
| `bk explore inbox [--project ID] [--session ID]` | Lists tasks waiting in `researching` + unread messages. |
| `bk explore next [TASK] --session ID` | Prints the next allowed action. |
| `bk explore claim [TASK] --session ID` | Claims the `explorer` role lease. |
| `bk explore add [TASK] --key K --source S --text D [--req R] --session ID` | Adds one research note tied to a source file/URL and optional requirement. |
| `bk explore submit [TASK] --summary S [--if-version N] --session ID` | Finalizes research, moves task to `planning`, and drops a `task_notice` in the planner's inbox. |

---

### 3. `bk plan` — Planner Lane (`planning`)

Used on the **`feature` lane** to turn research + contract requirements into concrete implementation steps.

| Command | What it does |
| --- | --- |
| `bk plan inbox [--project ID] [--session ID]` | Lists tasks waiting in `planning` + unread messages. |
| `bk plan next [TASK] --session ID` | Prints the next allowed action. |
| `bk plan claim [TASK] --session ID` | Claims the `planner` role lease. |
| `bk plan step add [TASK] --key K --title T --text D [--reqs K1,K2] --session ID` | Stages one step linked to requirement key(s). |
| `bk plan step list [TASK] [--session ID]` | Lists all staged steps on the current plan draft. |
| `bk plan submit [TASK] --summary S [--if-version N] --session ID` | Fails unless every mandatory `REQ-*` is covered; moves task to `plan_review` and notifies judge. |

---

### 4. `bk build` — Builder Lane (`building`, `verifying`)

Writes code, commits cleanly to Git, submits the snapshot, and runs isolated detached acceptance checks.

| Command | What it does |
| --- | --- |
| `bk build inbox [--project ID] [--session ID]` | Lists tasks waiting in `building`/`verifying` + unread messages. |
| `bk build next [TASK] --session ID` | Prints the next allowed action. |
| `bk build claim [TASK] --session ID` | Claims the `builder` role lease. |
| `bk build submit [TASK] --summary S [--if-version N] --session ID [--worktree PATH]` | Requires a **clean Git commit**; captures commit/tree snapshot and moves task to `verifying`. |
| `bk build check run [TASK] (--all \| --check KEY) [--session ID]` | Runs contract checks in a detached clean Git worktree with allowlisted env. Passing all mandatory checks moves task to `work_review` and notifies judge. |
| `bk build check list [TASK] [--work ID] [--session ID]` | Shows latest check run status, exit codes, and run IDs. |
| `bk build check recover [TASK]` | Marks stale crashed `running` checks as `RUNNER_CRASH` so they can be retried. |

---

### 5. `bk review` — Judge Lane (`plan_review`, `work_review`)

Independent reviewer lane. **Same agent cannot approve its own artifact.**

| Command | What it does |
| --- | --- |
| `bk review inbox [--project ID] [--session ID]` | Lists tasks waiting in `plan_review`/`work_review` + unread messages. |
| `bk review next [TASK] --session ID` | Prints the next allowed action. |
| `bk review claim [TASK] --session ID` | Claims the `judge` role lease. |
| `bk review show <PL-*\|W-*> [--session ID]` | Displays compact summary of a plan or work submission. |
| `bk review finding add <ID> --severity blocker\|major\|minor --text D [--req R] --session ID` | Records a structured issue against a plan or work artifact. |
| `bk review finding resolve --finding F-... --artifact NEW_ID --resolution fixed\|wontfix --text D` | Marks a finding resolved on a newer artifact revision. |
| `bk review approve <ID> --note N [--if-version N] --session ID` | Approves (`plan` → `building`, `work` → `verified`) and notifies the next role. Blocked if open `blocker`/`major` findings remain. |
| `bk review reject <ID> --note N [--if-version N] --session ID` | Rejects (`plan` → `planning`, `work` → `building`) and notifies the author role. |

---

## Shared Global Commands

| Command | What it does |
| --- | --- |
| `bk status [--session ID]` | Prints your session state, active task, and unread inbox count (≤4 lines). |
| `bk next [TASK] --session ID` | Role-agnostic next step for your active task. |
| `bk show <ID> [--lines N]` | Inspects any ID by prefix: `T-*` (task), `P-*` (project), `PL-*` (plan), `W-*` (work), `CR-*` (check run), `M-*` (message), or 64-hex `sha256` (redacted log excerpt). |
| `bk log [TASK] [--session ID] [--limit N]` | Shows immutable task event history. |
| `bk inbox [--session ID]` / `bk inbox ack M-... --session ID` | Reads and acknowledges direct messages for a session. |
| `bk message send --to S --text D --session ID [--task T]` | Sends a durable message directly to another session. |
| `bk agent register\|list\|enable\|disable` | Manages agent identities (temporary until adapter/MCP auto-registration replaces it). |
| `bk session start\|status\|close` | Manages session leases (`--external-ref` reuses matching active sessions). |
| `bk web [--host HOST] [--port N] [--home PATH]` | Starts the on-demand read-only web dashboard (default `127.0.0.1:4310`; `Ctrl+C` stops it). |
| `bk init \| migrate \| doctor \| backup \| restore` | Initializes, migrates, diagnoses, backs up, or restores `~/.local/state/bitdesk`. |
| `bk help [lane]` / `bk version` | Shows help or version (`bk v0.0.1 schema=4`). |

---

## Notes on Auto-Resolution & Safety
- **Omit `[TASK]` and `[--if-version N]`** on worker commands whenever your session (`--session` or `BITDESK_SESSION`) has **1 active task** — BitDesk resolves both automatically from SQLite.
- If your session has **0 or >1** active tasks, BitDesk fails loudly with `USAGE` instead of guessing.
- If you pass an explicit stale `--if-version`, BitDesk still rejects it with `VERSION_CONFLICT` to protect against race conditions.
