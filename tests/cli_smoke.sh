#!/usr/bin/env bash
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
EXE="${1:-$ROOT/dist/meldrail}"
[[ -x "$EXE" ]] || { echo "missing compiled binary: $EXE" >&2; exit 1; }
TEMP="$(mktemp -d /tmp/meldrail-cli-e2e.XXXXXX)"
trap 'rm -rf "$TEMP"' EXIT
export MELDRAIL_HOME="$TEMP/state"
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
PROJECT="$(getfield "$("$EXE" project add "$TEMP/repo" --name "CLI smoke project")" project)"
AG1="$(getfield "$("$EXE" agent register --name Builder --provider opencode --model weak)" agent)"
AG2="$(getfield "$("$EXE" agent register --name Judge --provider cli --model strong)" agent)"
S1="$(getfield "$("$EXE" session start --agent "$AG1")" session)"
S2="$(getfield "$("$EXE" session start --agent "$AG2")" session)"
TASK="$(getfield "$("$EXE" task new --project "$PROJECT" --title "Fix auth" --goal "Handle expiry")" task)"
ASSIGN="$("$EXE" task assign "$TASK" --to "$S1" --role builder --if-version 0)"
[[ "$ASSIGN" == OK* ]]
[[ "$("$EXE" task claim "$TASK" --role builder --session "$S1")" == OK* ]]
[[ "$("$EXE" task next "$TASK" --session "$S1")" == TASK* ]]
MESSAGE="$("$EXE" message send --to "$S2" --session "$S1" --task "$TASK" --text "Review request: completed implementation" --key "task-review-v1")"
[[ "$MESSAGE" == *"status=queued"* ]]
MSG_ID="$(getfield "$MESSAGE" message)"
INBOX="$("$EXE" inbox --session "$S2")"
[[ "$INBOX" == *"$MSG_ID"* && "$INBOX" == *"Review request"* ]]
[[ "$("$EXE" inbox show "$MSG_ID" --session "$S2")" == *"Review request"* ]]
[[ "$("$EXE" inbox ack "$MSG_ID" --session "$S2")" == *"status=acked"* ]]
[[ "$("$EXE" inbox --session "$S2")" == "EMPTY inbox" ]]
REPLAY="$("$EXE" message send --to "$S2" --session "$S1" --task "$TASK" --text "Review request: completed implementation" --key "task-review-v1")"
[[ "$REPLAY" == *"message=$MSG_ID"* && "$REPLAY" == *"status=acked"* ]]
[[ "$("$EXE" doctor)" == *"integrity=ok fks=0"* ]]
echo "PASS compiled CLI: init, Git project, agents, sessions, task, assignment, message, inbox, ack, idempotency, doctor"

# Competing processes must not claim the same task+role with the same expected version.
TASK2="$(getfield "$("$EXE" task new --project "$PROJECT" --title "Race" --goal "Only one assignment wins")" task)"
("$EXE" task assign "$TASK2" --to "$S1" --role builder --if-version 0 > "$TEMP/one.out" 2> "$TEMP/one.err") &
P1=$!
("$EXE" task assign "$TASK2" --to "$S2" --role builder --if-version 0 > "$TEMP/two.out" 2> "$TEMP/two.err") &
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
[[ "$(sqlite3 "$MELDRAIL_HOME/meldrail.sqlite" "SELECT count(*) FROM assignments WHERE task_id='$TASK2' AND role='builder' AND status='offered';")" == 1 ]]
echo "PASS concurrency: exactly one assignment wins (loser exit=$LOSER_CODE)"

# Competing duplicate sends with the same key are a single durable message.
("$EXE" message send --to "$S2" --session "$S1" --text "exactly once storage" --key "race-key" > "$TEMP/a.out" 2> "$TEMP/a.err") &
P1=$!
("$EXE" message send --to "$S2" --session "$S1" --text "exactly once storage" --key "race-key" > "$TEMP/b.out" 2> "$TEMP/b.err") &
P2=$!
wait "$P1"
wait "$P2"
diff "$TEMP/a.out" "$TEMP/b.out"
[[ "$(sqlite3 "$MELDRAIL_HOME/meldrail.sqlite" "SELECT count(*) FROM messages WHERE idempotency_key='race-key';")" == 1 ]]
[[ "$(sqlite3 "$MELDRAIL_HOME/meldrail.sqlite" "SELECT count(*) FROM message_deliveries d JOIN messages m ON m.id=d.message_id WHERE m.idempotency_key='race-key';")" == 1 ]]
echo "PASS concurrency: duplicate sends produce one message and one delivery"

# Lifecycle and migrate commands via compiled binary.
[[ "$("$EXE" migrate)" == *"applied=0"* ]]
[[ "$("$EXE" task release "$TASK" --role builder --session "$S1")" == *"status=released"* ]]
[[ "$("$EXE" task cancel "$TASK2" --if-version 1 --reason "smoke cleanup")" == *"state=canceled"* ]]
[[ "$("$EXE" session close --session "$S1" --reason "done")" == *"state=closed"* ]]
[[ "$("$EXE" agent disable "$AG1")" == *"enabled=0"* ]]
[[ "$("$EXE" agent enable "$AG1")" == *"enabled=1"* ]]
echo "PASS lifecycle: migrate, release, cancel, session close, agent disable/enable"

# Contract slice via compiled binary (patch lane -> building).
TASK3="$(getfield "$("$EXE" task new --project "$PROJECT" --title "Patch" --goal "Small fix" --lane patch)" task)"
[[ "$("$EXE" contract start "$TASK3")" == *"version=0 status=editing"* ]]
[[ "$("$EXE" contract req add "$TASK3" --key REQ-1 --title "Fix bug" --text "Handle edge" --if-draft-version 0)" == *"version=1"* ]]
[[ "$("$EXE" contract check add "$TASK3" --key ACC-1 --title "Test" --reqs REQ-1 --timeout 30 --if-draft-version 1 -- bun test tests/edge.test.ts)" == *"version=2"* ]]
[[ "$("$EXE" contract show "$TASK3")" == *"DRAFT "* ]]
[[ "$("$EXE" contract seal "$TASK3" --if-draft-version 2 --if-version 0)" == *"stage=building version=1"* ]]
[[ "$("$EXE" contract show "$TASK3")" == *"CONTRACT "* ]]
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
