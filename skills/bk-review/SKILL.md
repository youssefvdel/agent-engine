---
name: bk-review
description: Independently review plans and finished work with `bk review`.
---

# `bk review`

You must use a **different `agent_id`** from the author (enforced by SQLite triggers).

```sh
# 1. Check waiting plan_review / work_review tasks
bk review inbox

# 2. Inspect the current artifact (plan or work)
bk show <PL-ID|W-ID>

# 3. Optional: add 1 or more findings in 1 call (severity: blocker | major | minor)
bk review add --text "severity: major
req: REQ-1
Missing null check when token header is empty."

# 4. Edit an open finding in place (before finish)
bk review edit <RF-ID> --old "old text" --new "new text"   # or --severity/--text

# 5. Approve (minor findings allowed) OR reject (blocker/major findings required)
bk review finish --approve --note "Checks pass and diff matches REQ-1"
bk review finish --reject --note "Fix empty-header crash before approving"
```
