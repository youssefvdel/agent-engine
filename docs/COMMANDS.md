# BitDesk (`bk`) — Implemented Command Reference

> Single source of truth for the **actual implemented CLI** in `src/cli.ts`, `src/cli_roles.ts`, `src/role_simple.ts`, `src/cli_workflow.ts`, and `src/cli_help.ts` (v0.0.1, schema v4).
> Legacy flat commands (`bk start`, `bk task`, `bk contract`, `bk project`, `bk research`, `bk work`, `bk check`) and duplicate `bk lead graph|assign|deliver` shortcuts are **removed** and return `ERR USAGE`.

---

## 1. Unified 3-Verb Workflow (`inbox` · `add` · `finish`)

Every role lane shares the exact same simple rhythm. When omitted, BitDesk **automatically**:
- Resolves `<T>` from the caller's single active/offered task (or the single ready task in that role's queue).
- Claims an offered role on first `add` / `finish`.
- Generates sequential keys (`R1`, `R2`, `S1`, `S2`) for research notes and plan steps.
- Resolves the current review artifact (`PL-*` / `W-*`) on `plan_review` / `work_review`.
- Reads the current `--if-version` / `--if-draft-version` from SQLite (explicit stale versions still fail with `VERSION_CONFLICT`).
- Detects **Git file-overlap conflicts** at `bk build finish` against other active tasks in the same repo (prints `CONFLICT files=... with=...` and surfaces them in `bk web` without forcing agents to manually declare waves).
- Auto-routes `bk message send` to the next role holder on the active task when `--to` is omitted.

| Role | `inbox` | `add` *(1 item or `--file` batch separated by `---`)* | `finish` |
| --- | --- | --- | --- |
| **`bk lead`** | waiting tasks (`draft`/`verified`) + unread | *(use `lead contract req\|check` for multi-req contracts)* | seals contract (`draft`) **or** delivers task (`verified`) |
| **`bk explore`** | waiting tasks (`researching`) + unread | `bk explore add [--source S] [--req R] (--text D \| --file F)` | `bk explore finish --summary S` → `planning` |
| **`bk plan`** | waiting tasks (`planning`) + unread | `bk plan add [--title T] [--reqs K1,K2] (--text D \| --file F)` | `bk plan finish --summary S` → `plan_review` |
| **`bk build`** | waiting tasks (`building`/`verifying`) + unread | — | `bk build finish --summary S [--worktree PATH]` *(submit + run all checks)* → `work_review` |
| **`bk review`** | waiting tasks (`plan_review`/`work_review`) + unread | `bk review add [--severity S] (--text D \| --file F)` | `bk review finish (--approve \| --reject) --note N` |

**Automatic tail notice:** Whenever any role runs a command under `lead`, `explore`, `plan`, `build`, or `review`, if waiting tasks or unread messages exist for that role, BitDesk appends one line:
```text
INBOX role=review waiting=1 unread=1 -> bk review inbox
```

**Batch `--file` format (plain text, zero JSON):**
```md
source: src/auth.ts:10
req: REQ-1
Expiry is checked here without skew tolerance.
---
source: tests/auth.test.ts
No test covers refresh within 30s of expiry.
```

*(Supported block headers: `key:`, `source:`, `req:`, `reqs:`, `title:`, `severity:`.)*

---

## 2. Canonical Command Tree

```mermaid
flowchart LR
  BK["bk"]

  BK --> LEAD["lead<br/>(draft, verified)"]
  BK --> EXP["explore<br/>(researching)"]
  BK --> PLAN["plan<br/>(planning)"]
  BK --> BUILD["build<br/>(building, verifying)"]
  BK --> REV["review<br/>(plan_review, work_review)"]
  BK --> SHARED["shared"]

  LEAD --> L_BASE["inbox / finish / next / claim"]
  LEAD --> L_START["start"]
  LEAD --> L_TASK["task (new / list / assign / revoke<br/>pause / resume / cancel / depend<br/>graph / deliver / release / heartbeat)"]
  LEAD --> L_CON["contract (start / seal / show<br/>req add|remove / check add|remove)"]
  LEAD --> L_PROJ["project (add / list)"]

  EXP --> E_OPS["inbox / add / finish<br/>(adv: next / claim / submit)"]
  PLAN --> P_OPS["inbox / add / finish<br/>(adv: next / claim / step / submit)"]
  BUILD --> B_OPS["inbox / finish<br/>check (run / list / recover)<br/>(adv: next / claim / submit)"]
  REV --> R_OPS["inbox / add / finish / show<br/>(adv: next / claim / finding add|resolve)"]

  SHARED --> S_CORE["status / next / show / log"]
  SHARED --> S_MSG["inbox / message send"]
  SHARED --> S_ID["agent / session"]
  SHARED --> S_WEB["web --host --port"]
  SHARED --> S_OPS["init / migrate / doctor<br/>backup / restore / help / version"]
```

---

## 3. End-to-End Examples

### Patch Lane (3 steps after `start`)
```sh
bk lead start --title "Fix auth" --goal "Handle expiry" --to <S_BUILD> --role builder -- bun test
bk build finish --summary "Added expiry guard" --session <S_BUILD>
bk review finish --approve --note "Checks pass" --session <S_JUDGE>
bk lead finish --kind merge --ref main --note "Merged"
```

### Feature Lane (Batch `--file`, zero manual keys/claims/versions)
```sh
bk lead start --lane feature --title "Rate limiter" --goal "Per-IP limits" -- bun test
bk explore add --file notes.md --session <S_EXP>
bk explore finish --summary "Mapped auth routes" --session <S_EXP>
bk plan add --file plan.md --session <S_PLAN>
bk plan finish --summary "Two-step sliding window" --session <S_PLAN>
bk review finish --approve --note "Plan covers REQ-1" --session <S_JUDGE>
bk build finish --summary "Implemented limiter" --session <S_BUILD>
bk review add --severity minor --text "Add follow-up comment" --session <S_JUDGE>
bk review finish --approve --note "All checks pass" --session <S_JUDGE>
bk lead finish --kind merge --ref main --note "Shipped"
```

---

## 4. Glossary

| Term | Meaning |
| --- | --- |
| **`inbox`** | Live queue of tasks waiting for that role (even if unassigned) + unread messages for `--session`. |
| **`add`** | Stages 1 item (`--text`) or multiple `---`-separated items (`--file`) with auto-generated keys. |
| **`finish`** | Completes the role's current step, runs required checks (for `build`), and hands off to the next role's inbox. |
| **`next`** | Prints ≤4 lines showing your task, current stage, and exact next command. |
| **`claim`** | Explicitly locks a role to your session (usually automatic on `add`/`finish`). |
| **`show <ID>`** | Inspects any ID by prefix: `T-*`, `P-*`, `PL-*`, `W-*`, `CR-*`, `M-*`, or 64-hex `sha256`. |
| **`web`** | Launches the on-demand read-only dashboard (`bk web [--host 127.0.0.1] [--port 4310]`). |

---

## 5. Dashboard (`bk web`) Alignment
- Landing page `/` lists all tracked repositories with **open**, **done**, and **unread** counts.
- Per-repo routes match clean paths: `/{repo}`, `/{repo}/tasks/{num}`, `/{repo}/inbox`, `/{repo}/activity`.
- No separate `Waves` tab or `wave N` pills — task rows show **`blocked by #N`** (declared blockers) and **`file overlap with #N`** (auto-detected Git conflicts) directly inline.
- `/{repo}/inbox` displays **live role queues** (`bk lead inbox`, `bk explore inbox`, `bk plan inbox`, `bk build inbox`, `bk review inbox`) above messages.
- `/{repo}/tasks/{num}` shows the exact **CLI command** for the task's current stage and any auto-detected file conflicts in the right sidebar.
