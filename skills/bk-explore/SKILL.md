---
name: bk-explore
description: Research a feature task and hand findings to the planner with `bk explore`.
---

# `bk explore`

```sh
# 1. Read task brief & waiting research queue (auto-scoped to current repo)
bk brief [TASK]
bk explore inbox

# 2. Record 1 or more findings in 1 call (auto-claims task & generates R1, R2...)
bk explore add --text "source: src/auth.ts:10
req: REQ-1
Expiry checked without clock skew tolerance.
---
source: tests/auth.test.ts
No test covers refresh within 30s of expiry."

# 3. Edit an existing finding in place (before finish)
bk explore edit R1 --old "old text" --new "new text"   # or --text "full replacement"

# 4. Hand off to planner (--summary up to 12000 chars or --summary-file FILE; optional --next-step / --next-step-file)
bk explore finish --summary "Mapped auth entry points and test gaps" [--next-step "Next: ..."]
```
Inspect research drafts/artifacts anytime with `bk show RD-<ID>` or `bk show RS-<ID>`.
