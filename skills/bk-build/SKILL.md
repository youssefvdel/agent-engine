---
name: bk-build
description: Commit clean changes, run detached acceptance checks, and hand off to review with `bk build`.
---

# `bk build`

```sh
# 1. Check waiting build tasks + any review rejection messages
bk build inbox

# 2. Implement changes and commit cleanly (dirty working trees are rejected)
git add -A && git commit -m "feat: implement task"

# 3. Submit snapshot + detect Git file overlaps + run all checks -> work_review
bk build finish --summary "Implemented expiry guard and tests"
```

If another active task touched the same file, output includes:
```text
CONFLICT files=src/auth.ts with=T-...
```

## Checks & Recovery
```sh
bk build check list [TASK]
bk build check run [TASK] --all
bk build check recover [TASK]   # clear stale crashed check runs
```

## After Work Rejection
```sh
git add -A && git commit -m "fix: address review finding"
bk build finish --summary "Fixed null guard"
bk review resolve --finding <F-ID> --artifact <W-ID> --resolution fixed --text "Added null guard"
```
