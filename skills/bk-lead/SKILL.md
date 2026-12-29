---
name: bk-lead
description: Create tasks, define contracts, manage stuck sessions, and deliver verified work with `bk lead`.
---

# `bk lead`

## Fast Path (single requirement + check)
```sh
# Patch task (goes straight to building)
bk lead start --title "Fix auth" --goal "Reject expired tokens" -- bun test tests/auth.test.ts

# Feature task (explore -> plan -> review -> build -> review)
bk lead start --lane feature --title "Rate limiter" --goal "Per-IP sliding window" -- bun test
```

## Custom Multi-Requirement Contract
All keys (`REQ-1`, `REQ-2`, `ACC-1`), `--project`, `--title`, and `--reqs` are auto-generated when omitted. Check `--timeout SEC` defaults to `0` (unlimited, no cap).
```sh
bk lead task new --title "Auth v2" --goal "JWT + refresh" --lane feature
bk lead contract start <T-ID> [--revise --if-version N]
bk lead contract req add <T-ID> --text "Reject expired JWT tokens"
bk lead contract req edit <T-ID> --key REQ-1 (--text "..." | --old "..." --new "...")
bk lead contract check add <T-ID> [--cwd REL] [--timeout SEC] -- bun test
bk lead contract show <T-ID> [--full]   # or bk show C-<ID> / CD-<ID>
bk lead finish <T-ID>                   # seals contract draft (works from any stage on --revise)
```

## Project Check Mode
```sh
bk lead project add <PATH> --name <NAME> [--checks worktree|in-repo]
bk lead project set <P-ID> --checks in-repo   # default for repos with gitignored fixtures
```

## Deliver Verified Work (auto-backs up DB + objects, keeps last 5)
```sh
bk status                               # operator overview (no session needed)
bk brief <T-ID>                         # <=40-line handoff state
bk lead inbox
bk lead finish [TASK] --kind merge --ref main --note "Merged"

# Evidence/decode-only slice (only from work_review when all mandatory checks pass):
bk lead finish <T-ID> --waive-review --reason "decode-only evidence slice"
```

## Cross-Machine Bundles & Task Management
```sh
bk export <T-ID> --out task.bundle.json
bk import task.bundle.json
bk lead task list
bk lead task assign <T-ID> --to <S-ID>   # --role inferred; offered leases never expire
bk lead task revoke <T-ID> --role <role> --reason "session stuck"
bk lead task pause|resume|cancel <T-ID> --reason "..."
```
