---
name: bk-plan
description: Turn research into contract-covering implementation steps with `bk plan`.
---

# `bk plan`

```sh
# 1. Check waiting planning tasks + any review rejection messages
bk plan inbox

# 2. Add 1 or more steps in 1 call (every mandatory REQ must be covered by reqs:)
bk plan add --text "title: Add skew guard
reqs: REQ-1
Check token expiry with 30s skew in src/auth.ts.
---
title: Add refresh tests
Cover near-expiry refresh in tests/auth.test.ts."

# 3. Edit an existing step in place (before finish)
bk plan edit S1 --old "old text" --new "new text"   # or --title/--reqs/--text

# 4. Hand off to judge (plan_review)
bk plan finish --summary "Two-step expiry fix and test plan"
```

## After Plan Rejection
```sh
bk plan add --text "title: Revised step
reqs: REQ-1
Address finding F-..."
bk plan finish --summary "Revised plan"
bk review resolve --finding <F-ID> --artifact <PL-ID> --resolution fixed --text "Added rollback handling"
```
