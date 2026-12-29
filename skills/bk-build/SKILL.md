---
name: bk-build
description: Commit clean changes, run acceptance checks, attach evidence, and hand off to review with `bk build`.
---

# `bk build`

```sh
# 1. Read task brief, contract, and any open findings
bk brief [TASK]
bk show C-<ID>          # full requirements + check argv (if needed)
bk build inbox

# 2. Implement changes and commit cleanly (dirty working trees are rejected)
git add -A && git commit -m "feat: implement task"

# 3. Submit snapshot + attach evidence + run checks -> work_review
# Uses project check_mode (worktree or in-repo); override with --in-repo or --detached.
# --summary up to 12000 chars or --summary-file FILE; optional --next-step / --next-step-file (up to 2000 chars).
bk build finish --summary "Implemented expiry guard and tests" [--next-step "Next slice: add refresh rotation"] [--evidence f1,f2]
```

If another active task touched the same file, output includes:
```text
CONFLICT files=src/auth.ts with=T-...
```

## Checks & Live Progress
```sh
bk build check list [TASK]                                    # shows elapsed_ms + last line
bk build check tail [TASK|CR-ID] [--lines N] [--stderr]       # live or stored stream tail
bk build check run [TASK] --all [--in-repo|--detached]
bk build check recover [TASK]                                 # clear stale crashed check runs
bk show CR-<ID> --stdout|--stderr [--lines N] [--offset M]    # inspect stored log (up to 5000 lines)
```

Keep check output on stdout (or `cmd > log 2>&1; rc=$?; tail -40 log; exit $rc`) so failed runs preserve their tail. Streams cap at 8 MiB (`[output truncated at 8MiB]`). Cargo repos share `CARGO_TARGET_DIR` automatically in detached worktree mode.

## After Work Rejection
```sh
bk review findings <T-ID|W-ID>
git add -A && git commit -m "fix: address review finding"
bk build finish --summary "Fixed null guard"
bk review resolve --finding <F-ID> --artifact <W-ID> --resolution fixed --text "Added null guard"
```
