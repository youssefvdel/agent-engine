---
name: bk-review
description: Independently review plans and finished work with `bk review`.
---

# `bk review`

You must use a **different `agent_id`** from the author (enforced by SQLite triggers).

```sh
# 1. Read waiting reviews and handoff brief
bk review inbox
bk brief [TASK]

# 2. Inspect artifact (full summary, commit, files, evidence, open findings) & check logs
bk show <PL-ID|W-ID>
bk show CR-<ID> --stdout|--stderr [--lines N] [--offset M]
bk show <sha-or-prefix> --out <FILE>
bk review findings <T-ID|PL-ID|W-ID>

# 3. Optional: add 1 or more findings in 1 call (attach logs/traces with --file)
bk review add [--file f1,f2] --text "severity: major
req: REQ-1
Missing null check when token header is empty."

# 4. Edit an open finding in place (before finish)
bk review edit <RF-ID> --old "old text" --new "new text"   # or --severity/--text

# 5. Approve (minor findings allowed) OR reject (blocker/major findings required)
bk review finish --approve --note "Checks pass and diff matches REQ-1"
bk review finish --reject --note "Fix empty-header crash before approving"
```
