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
All keys (`REQ-1`, `REQ-2`, `ACC-1`), `--project`, `--title`, and `--reqs` are auto-generated when omitted.
```sh
bk lead task new --title "Auth v2" --goal "JWT + refresh" --lane feature
bk lead contract start <T-ID>
bk lead contract req add <T-ID> --text "Reject expired JWT tokens"
bk lead contract req add <T-ID> --text "Rotate refresh tokens"
bk lead contract check add <T-ID> -- bun test
bk lead finish <T-ID>   # seals contract -> researching/planning/building
```

## Deliver Verified Work
```sh
bk lead inbox
bk lead finish [TASK] --kind merge --ref main --note "Merged"
```

## Manage Tasks
```sh
bk lead task list
bk lead task assign <T-ID> --to <S-ID>   # --role inferred from stage
bk lead task revoke <T-ID> --role <role> --reason "session stuck"
bk lead task pause <T-ID> --reason "waiting on upstream"
bk lead task resume <T-ID> --reason "unblocked"
bk lead task cancel <T-ID> --reason "duplicate"
```
