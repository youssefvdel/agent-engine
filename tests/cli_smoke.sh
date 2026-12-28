#!/usr/bin/env bash
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
EXE="${1:-$ROOT/dist/bk}"
[[ -x "$EXE" ]] || { echo "missing compiled binary: $EXE" >&2; exit 1; }
TEMP="$(mktemp -d /tmp/bitdesk-cli-e2e.XXXXXX)"
trap 'rm -rf "$TEMP"' EXIT
export BITDESK_HOME="$TEMP/state"
mkdir "$TEMP/repo"
git init -q "$TEMP/repo"
git -C "$TEMP/repo" config user.name "CLI Test"
git -C "$TEMP/repo" config user.email "cli@example.invalid"
printf 'sample\n' > "$TEMP/repo/README.md"
git -C "$TEMP/repo" add README.md
git -C "$TEMP/repo" commit -qm "initial"
getfield() {
  local line="$1" key="$2"
  local v
  v="$(sed -n "s/.*${key}=\\([^ ]*\\).*/\\1/p" <<< "$line")"
  [[ -n "$v" ]] || { echo "missing field $key in: $line" >&2; exit 1; }
  printf '%s' "$v"
}
INIT="$("$EXE" init)"
[[ "$INIT" == OK* ]]
PROJECT="$(getfield "$("$EXE" lead project add "$TEMP/repo" --name "CLI smoke project")" project)"
AG1="$(getfield "$("$EXE" agent register --name Builder --provider opencode --model weak)" agent)"
AG2="$(getfield "$("$EXE" agent register --name Judge --provider cli --model strong)" agent)"
S1="$(getfield "$("$EXE" session start --agent "$AG1")" session)"
S2="$(getfield "$("$EXE" session start --agent "$AG2")" session)"
TASK="$(getfield "$("$EXE" lead task new --project "$PROJECT" --title "Fix auth" --goal "Handle expiry")" task)"
ASSIGN="$("$EXE" lead task assign "$TASK" --to "$S1" --role builder --if-version 0)"
[[ "$ASSIGN" == OK* ]]
[[ "$("$EXE" lead task claim "$TASK" --role builder --session "$S1")" == OK* ]]
[[ "$("$EXE" next "$TASK" --session "$S1")" == TASK* ]]
MESSAGE="$("$EXE" message send --to "$S2" --session "$S1" --task "$TASK" --text "Review request: completed implementation" --key "task-review-v1")"
[[ "$MESSAGE" == *"status=queued"* ]]
MSG_ID="$(getfield "$MESSAGE" message)"
INBOX="$("$EXE" inbox --session "$S2")"
[[ "$INBOX" == *"$MSG_ID"* && "$INBOX" == *"Review request"* ]]
[[ "$("$EXE" show "$MSG_ID" --session "$S2")" == *"Review request"* ]]
[[ "$("$EXE" inbox ack "$MSG_ID" --session "$S2")" == *"status=acked"* ]]
[[ "$("$EXE" inbox --session "$S2")" == "EMPTY inbox" ]]
REPLAY="$("$EXE" message send --to "$S2" --session "$S1" --task "$TASK" --text "Review request: completed implementation" --key "task-review-v1")"
[[ "$REPLAY" == *"message=$MSG_ID"* && "$REPLAY" == *"status=acked"* ]]
[[ "$("$EXE" doctor)" == *"integrity=ok fks=0"* ]]
echo "PASS compiled CLI: init, Git project, agents, sessions, task, assignment, message, inbox, ack, idempotency, doctor"

# Competing processes must not claim the same task+role with the same expected version.
TASK2="$(getfield "$("$EXE" lead task new --project "$PROJECT" --title "Race" --goal "Only one assignment wins")" task)"
("$EXE" lead task assign "$TASK2" --to "$S1" --role builder --if-version 0 > "$TEMP/one.out" 2> "$TEMP/one.err") &
P1=$!
("$EXE" lead task assign "$TASK2" --to "$S2" --role builder --if-version 0 > "$TEMP/two.out" 2> "$TEMP/two.err") &
P2=$!
if wait "$P1"; then C1=0; else C1=$?; fi
if wait "$P2"; then C2=0; else C2=$?; fi
[[ "$(( (C1 == 0) + (C2 == 0) ))" -eq 1 ]] || {
  echo "failed role race test: exit codes $C1 $C2" >&2
  cat "$TEMP/"{one,two}.{out,err} >&2
  exit 1
}
LOSER_CODE="$(( C1 == 0 ? C2 : C1 ))"
[[ "$LOSER_CODE" == "4" || "$LOSER_CODE" == "5" ]] || {
  echo "unexpected loser exit code: $LOSER_CODE" >&2
  cat "$TEMP/"{one,two}.{out,err} >&2
  exit 1
}
[[ "$(sqlite3 "$BITDESK_HOME/bitdesk.sqlite" "SELECT count(*) FROM assignments WHERE task_id='$TASK2' AND role='builder' AND status='offered';")" == 1 ]]
echo "PASS concurrency: exactly one assignment wins (loser exit=$LOSER_CODE)"

# Competing duplicate sends with the same key are a single durable message.
("$EXE" message send --to "$S2" --session "$S1" --text "exactly once storage" --key "race-key" > "$TEMP/a.out" 2> "$TEMP/a.err") &
P1=$!
("$EXE" message send --to "$S2" --session "$S1" --text "exactly once storage" --key "race-key" > "$TEMP/b.out" 2> "$TEMP/b.err") &
P2=$!
wait "$P1"
wait "$P2"
diff "$TEMP/a.out" "$TEMP/b.out"
[[ "$(sqlite3 "$BITDESK_HOME/bitdesk.sqlite" "SELECT count(*) FROM messages WHERE idempotency_key='race-key';")" == 1 ]]
[[ "$(sqlite3 "$BITDESK_HOME/bitdesk.sqlite" "SELECT count(*) FROM message_deliveries d JOIN messages m ON m.id=d.message_id WHERE m.idempotency_key='race-key';")" == 1 ]]
echo "PASS concurrency: duplicate sends produce one message and one delivery"

# Lifecycle and migrate commands via compiled binary.
[[ "$("$EXE" migrate)" == *"applied=0"* ]]
[[ "$("$EXE" lead task release "$TASK" --role builder --session "$S1")" == *"status=released"* ]]
[[ "$("$EXE" lead task cancel "$TASK2" --if-version 1 --reason "smoke cleanup")" == *"state=canceled"* ]]
[[ "$("$EXE" session close --session "$S1" --reason "done")" == *"state=closed"* ]]
[[ "$("$EXE" agent disable "$AG1")" == *"enabled=0"* ]]
[[ "$("$EXE" agent enable "$AG1")" == *"enabled=1"* ]]
echo "PASS lifecycle: migrate, release, cancel, session close, agent disable/enable"

# Contract slice via compiled binary (patch lane -> building).
TASK3="$(getfield "$("$EXE" lead task new --project "$PROJECT" --title "Patch" --goal "Small fix" --lane patch)" task)"
[[ "$("$EXE" lead contract start "$TASK3")" == *"version=0 status=editing"* ]]
[[ "$("$EXE" lead contract req add "$TASK3" --key REQ-1 --title "Fix bug" --text "Handle edge" --if-draft-version 0)" == *"version=1"* ]]
[[ "$("$EXE" lead contract check add "$TASK3" --key ACC-1 --title "Test" --reqs REQ-1 --timeout 30 --if-draft-version 1 -- bun test tests/edge.test.ts)" == *"version=2"* ]]
[[ "$("$EXE" lead contract show "$TASK3")" == *"DRAFT "* ]]
[[ "$("$EXE" lead contract seal "$TASK3" --if-draft-version 2 --if-version 0)" == *"stage=building version=1"* ]]
[[ "$("$EXE" lead contract show "$TASK3")" == *"CONTRACT "* ]]
echo "PASS contract slice: start, req add, check add (-- argv), show, seal"

# Parser and output-level safety.
if "$EXE" inbox --session "$S2" --limit 0 > "$TEMP/invalid.out" 2>&1; then
  echo "unexpected success for --limit 0" >&2; exit 1
fi
if "$EXE" inbox --session "$S2" --fake flag > "$TEMP/invalid.out" 2>&1; then
  echo "unexpected success for unknown flag" >&2; exit 1
fi
[[ "$("$EXE" inbox --session "$S2" | wc -l)" -le 5 ]]
echo "PASS invalid flags and bounded default inbox"

# Patch lane end-to-end via compiled binary.
SB="$(getfield "$("$EXE" session start --agent "$AG1")" session)"
SJ="$(getfield "$("$EXE" session start --agent "$AG2")" session)"
TASK_PATCH="$(getfield "$("$EXE" lead task new --project "$PROJECT" --title "Patch E2E" --goal "End-to-end patch delivery" --lane patch)" task)"
[[ "$("$EXE" lead contract start "$TASK_PATCH")" == *"version=0 status=editing"* ]]
[[ "$("$EXE" lead contract req add "$TASK_PATCH" --key REQ-1 --title "Readme check" --text "Keep README intact" --if-draft-version 0)" == *"version=1"* ]]
[[ "$("$EXE" lead contract check add "$TASK_PATCH" --key ACC-1 --title "Check README" --reqs REQ-1 --if-draft-version 1 -- test -f README.md)" == *"version=2"* ]]
[[ "$("$EXE" lead contract seal "$TASK_PATCH" --if-draft-version 2 --if-version 0)" == *"stage=building version=1"* ]]
[[ "$("$EXE" lead task assign "$TASK_PATCH" --to "$SB" --role builder --if-version 1)" == OK* ]]
[[ "$("$EXE" lead task claim "$TASK_PATCH" --role builder --session "$SB")" == OK* ]]
[[ "$("$EXE" lead task assign "$TASK_PATCH" --to "$SJ" --role judge --if-version 3)" == OK* ]]
[[ "$("$EXE" lead task claim "$TASK_PATCH" --role judge --session "$SJ")" == OK* ]]
printf 'patched\n' >> "$TEMP/repo/README.md"
git -C "$TEMP/repo" add README.md
git -C "$TEMP/repo" commit -qm "patch fix"
WORK_PATCH="$(getfield "$("$EXE" build submit "$TASK_PATCH" --summary "Patch fix" --if-version 5 --session "$SB")" work)"
[[ "$("$EXE" build check run "$TASK_PATCH" --all --session "$SB")" == *"passed=1 failed=0 stage=work_review"* ]]
[[ "$("$EXE" review approve "$WORK_PATCH" --note "Clean patch" --if-version 7 --session "$SJ")" == *"stage=verified"* ]]
[[ "$("$EXE" lead task deliver "$TASK_PATCH" --kind handoff --ref main --note "Delivered patch" --if-version 8)" == *"stage=delivered"* ]]
echo "PASS patch lane E2E: work submit -> check run -> review approve -> deliver"

# Feature lane end-to-end (research -> plan -> plan_review -> work -> reject -> resolve -> resubmit -> approve -> deliver).
AG_EXP="$(getfield "$("$EXE" agent register --name Explorer --provider opencode)" agent)"
AG_PLAN="$(getfield "$("$EXE" agent register --name Planner --provider opencode)" agent)"
SE="$(getfield "$("$EXE" session start --agent "$AG_EXP")" session)"
SP="$(getfield "$("$EXE" session start --agent "$AG_PLAN")" session)"
TASK_FEAT="$(getfield "$("$EXE" lead task new --project "$PROJECT" --title "Feature E2E" --goal "Full feature workflow" --lane feature)" task)"
[[ "$("$EXE" lead contract start "$TASK_FEAT")" == *"version=0 status=editing"* ]]
[[ "$("$EXE" lead contract req add "$TASK_FEAT" --key REQ-1 --title "Feature file" --text "Add feature.txt" --if-draft-version 0)" == *"version=1"* ]]
[[ "$("$EXE" lead contract check add "$TASK_FEAT" --key ACC-1 --title "Feature file exists" --reqs REQ-1 --if-draft-version 1 -- test -f feature.txt)" == *"version=2"* ]]
[[ "$("$EXE" lead contract seal "$TASK_FEAT" --if-draft-version 2 --if-version 0)" == *"stage=researching version=1"* ]]
[[ "$("$EXE" lead task assign "$TASK_FEAT" --to "$SE" --role explorer --if-version 1)" == OK* ]]
[[ "$("$EXE" lead task claim "$TASK_FEAT" --role explorer --session "$SE")" == OK* ]]
[[ "$("$EXE" lead task assign "$TASK_FEAT" --to "$SP" --role planner --if-version 3)" == OK* ]]
[[ "$("$EXE" lead task claim "$TASK_FEAT" --role planner --session "$SP")" == OK* ]]
[[ "$("$EXE" lead task assign "$TASK_FEAT" --to "$SB" --role builder --if-version 5)" == OK* ]]
[[ "$("$EXE" lead task claim "$TASK_FEAT" --role builder --session "$SB")" == OK* ]]
[[ "$("$EXE" lead task assign "$TASK_FEAT" --to "$SJ" --role judge --if-version 7)" == OK* ]]
[[ "$("$EXE" lead task claim "$TASK_FEAT" --role judge --session "$SJ")" == OK* ]]
[[ "$("$EXE" next "$TASK_FEAT" --session "$SE" | wc -l)" -le 4 ]]
[[ "$("$EXE" explore add "$TASK_FEAT" --key R-1 --source README.md --text "Reviewed repo" --req REQ-1 --session "$SE")" == *"version=1"* ]]
[[ "$("$EXE" explore submit "$TASK_FEAT" --summary "Research done" --if-version 9 --if-draft-version 1 --session "$SE")" == *"stage=planning version=10"* ]]
[[ "$("$EXE" plan step add "$TASK_FEAT" --key P-1 --title "Add feature.txt" --text "Create feature.txt and commit" --reqs REQ-1 --session "$SP")" == *"version=1"* ]]
PLAN_ID="$(getfield "$("$EXE" plan submit "$TASK_FEAT" --summary "Plan v1" --if-version 10 --if-draft-version 1 --session "$SP")" plan)"
[[ "$("$EXE" review approve "$PLAN_ID" --note "Plan approved" --if-version 11 --session "$SJ")" == *"stage=building version=12"* ]]
printf 'v1\n' > "$TEMP/repo/feature.txt"
git -C "$TEMP/repo" add feature.txt
git -C "$TEMP/repo" commit -qm "feature v1"
WORK_F1="$(getfield "$("$EXE" build submit "$TASK_FEAT" --summary "Feature v1" --if-version 12 --session "$SB")" work)"
[[ "$("$EXE" build check run "$TASK_FEAT" --all --session "$SB")" == *"stage=work_review"* ]]
[[ "$("$EXE" review finding add "$WORK_F1" --severity major --text "Needs v2 content" --req REQ-1 --session "$SJ")" == OK* ]]
[[ "$("$EXE" review reject "$WORK_F1" --note "Address major finding" --if-version 14 --session "$SJ")" == *"stage=building version=15"* ]]
NEXT_BUILD="$("$EXE" next "$TASK_FEAT" --session "$SB")"
[[ "$(printf '%s\n' "$NEXT_BUILD" | wc -l)" -le 4 ]]
FINDING_ID="$(getfield "$NEXT_BUILD" findings)"
printf 'v2\n' > "$TEMP/repo/feature.txt"
git -C "$TEMP/repo" add feature.txt
git -C "$TEMP/repo" commit -qm "feature v2"
WORK_F2="$(getfield "$("$EXE" build submit "$TASK_FEAT" --summary "Feature v2" --if-version 15 --session "$SB")" work)"
[[ "$("$EXE" review finding resolve --finding "$FINDING_ID" --artifact "$WORK_F2" --resolution fixed --text "Updated feature.txt to v2" --session "$SB")" == *"resolution=fixed"* ]]
[[ "$("$EXE" build check run "$TASK_FEAT" --all --session "$SB")" == *"stage=work_review"* ]]
[[ "$("$EXE" review approve "$WORK_F2" --note "Verified v2" --if-version 17 --session "$SJ")" == *"stage=verified version=18"* ]]
[[ "$("$EXE" lead task deliver "$TASK_FEAT" --kind merge --ref main --note "Shipped feature" --if-version 18)" == *"stage=delivered version=19"* ]]
echo "PASS feature lane E2E: research -> plan -> reject -> resolve -> approve -> deliver"

# Backup, restore --force, and doctor verification via compiled binary.
DOC_ORIG="$("$EXE" doctor)"
[[ "$DOC_ORIG" == *"integrity=ok fks=0"* && "$DOC_ORIG" == *"repos=1/1 perms=ok stale_runs=0"* ]]
BACKUP_OUT="$("$EXE" backup --out "$TEMP/backup-smoke")"
[[ "$BACKUP_OUT" == *"OK backup=$TEMP/backup-smoke schema=4"* ]]
RESTORE_HOME="$TEMP/restored-home"
[[ "$("$EXE" init --home "$RESTORE_HOME")" == OK* ]]
printf 'stale-wal' > "$RESTORE_HOME/bitdesk.sqlite-wal"
printf 'stale-shm' > "$RESTORE_HOME/bitdesk.sqlite-shm"
if "$EXE" restore "$TEMP/backup-smoke" --home "$RESTORE_HOME" > "$TEMP/restore-fail.out" 2>&1; then
  echo "unexpected success for unforced restore over existing DB" >&2; exit 1
fi
[[ "$("$EXE" restore "$TEMP/backup-smoke" --force --home "$RESTORE_HOME")" == "OK restored=$RESTORE_HOME schema=4"* ]]
[[ ! -e "$RESTORE_HOME/bitdesk.sqlite-wal" && ! -e "$RESTORE_HOME/bitdesk.sqlite-shm" ]]
DOC_RESTORED="$("$EXE" doctor --home "$RESTORE_HOME")"
[[ "$DOC_RESTORED" == "$DOC_ORIG" ]]
[[ "$("$EXE" show "$TASK_FEAT" --home "$RESTORE_HOME")" == *"stage=delivered"* ]]
echo "PASS backup, restore --force, and doctor verification"

# Both 'bk' and 'bitdesk' binary names work + 'bk start' + 'bk next' auto-discovery.
BITDESK_EXE="$ROOT/dist/bitdesk"
[[ -x "$BITDESK_EXE" ]] || { echo "missing bitdesk symlink: $BITDESK_EXE" >&2; exit 1; }
[[ "$("$BITDESK_EXE" version)" == "bk v0.0.1"* ]]
AUTO_HOME="$TEMP/auto-home"
[[ "$("$BITDESK_EXE" init --home "$AUTO_HOME")" == OK* ]]
AG_AUTO="$(getfield "$("$BITDESK_EXE" --home "$AUTO_HOME" agent register --name AutoB --provider cli)" agent)"
S_AUTO="$(getfield "$("$BITDESK_EXE" --home "$AUTO_HOME" session start --agent "$AG_AUTO" --external-ref auto-tab)" session)"
START_OK="$("$BITDESK_EXE" lead start --home "$AUTO_HOME" --path "$TEMP/repo" --title "Auto" --goal "One-shot" --to "$S_AUTO" -- true)"
[[ "$START_OK" == *"stage=building version=3 assigned=$S_AUTO:builder"* ]]
[[ "$("$BITDESK_EXE" --home "$AUTO_HOME" next --session "$S_AUTO")" == *"NEXT bk work submit"* ]]
TASK_AUTO="$(getfield "$START_OK" task)"
PROJ_AUTO="$(getfield "$START_OK" project)"
T_DEP="$(getfield "$("$BITDESK_EXE" --home "$AUTO_HOME" lead start --path "$TEMP/repo" --title "Downstream" --goal "After Auto" -- true)" task)"
[[ "$("$BITDESK_EXE" --home "$AUTO_HOME" lead task depend add "$T_DEP" --on "$TASK_AUTO" --if-version 1)" == *"OK dep=$T_DEP->$TASK_AUTO"* ]]
GRAPH_OUT="$("$BITDESK_EXE" --home "$AUTO_HOME" lead task graph --project "$PROJ_AUTO")"
[[ "$GRAPH_OUT" == *"WAVE 1 [parallel] $TASK_AUTO"* && "$GRAPH_OUT" == *"WAVE 2 [serial] $T_DEP blocked"* ]]
[[ "$("$BITDESK_EXE" help lead)" == *"bk lead <command>"* ]]
[[ "$("$BITDESK_EXE" --home "$AUTO_HOME" status --session "$S_AUTO")" == *"ACTIVE $TASK_AUTO"* ]]
[[ "$("$BITDESK_EXE" --home "$AUTO_HOME" show "$TASK_AUTO")" == *"TASK $TASK_AUTO"* ]]
[[ "$("$BITDESK_EXE" --home "$AUTO_HOME" log --session "$S_AUTO")" == *"EVENT E-"* ]]
echo "PASS bitdesk alias, bk start, session ensure, bk next, task graph, and git-style status/show/log/help"
