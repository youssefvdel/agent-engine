---
name: bk-plan
description: Turn research into contract-covering implementation steps with `bk plan`.
---

# `bk plan`

```sh
# 1. Read brief, sealed research, contract, and any rejection findings
bk brief [TASK]
bk show RS-<ID>         # full research summary + all items
bk show C-<ID>          # full contract requirements & check argv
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

# 4. Hand off to judge (--summary up to 12000 chars or --summary-file FILE; optional --next-step / --next-step-file)
bk plan finish --summary "Two-step expiry fix and test plan" [--next-step "Next: ..."]
```

## After Plan Rejection
```sh
bk review findings <T-ID|PL-ID>
bk plan add --text "title: Revised step
reqs: REQ-1
Address finding F-..."
bk plan finish --summary "Revised plan"
bk review resolve --finding <F-ID> --artifact <PL-ID> --resolution fixed --text "Added rollback handling"
```
