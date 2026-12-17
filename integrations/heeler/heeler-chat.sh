#!/bin/bash
# Bind only the foreground Codex that owns this session. Never block startup on Heeler.
export LC_ALL=C TZ=UTC
terminal=${HC_TERMINAL_ID:-}
hc="$HOME/.local/bin/hc"
[[ -n "$terminal" && -x "$hc" ]] || exit 0
session=$(/usr/bin/jq -er 'select(.hook_event_name == "SessionStart" and .agent_id == null)
  | .session_id | select(test("^[0-9a-f]{8}(-[0-9a-f]{4}){3}-[0-9a-f]{12}$"))') || exit 0

# Herdr may still be sampling the launcher when the session starts.
for delay in 0 0.15 0.35 0.6; do
  [[ "$delay" == 0 ]] || /bin/sleep "$delay"
  pid=$("$hc" get --json "$terminal" | /usr/bin/jq -er '
    .foreground | select(.name == "codex" and (.argv | index("--no-daemon"))) | .pid') || continue
  /usr/sbin/lsof -nP -p "$pid" -Fn | /usr/bin/grep -Fqx "n$HOME/.codex-dashboard/thread-writer-locks/$session.lock" || continue
  start=$(/bin/ps -o lstart= -p "$pid" | /usr/bin/sed 's/ *$//')
  [[ -n "$start" ]] || exit 0
  hint=$(/usr/bin/jq -cn --arg session "$session" --argjson pid "$pid" --arg start "$start" '{session:$session,pid:$pid,start:$start}') || exit 0
  "$hc" label "$terminal" "heeler.chat=$hint" >/dev/null
  exit 0
done
exit 0
