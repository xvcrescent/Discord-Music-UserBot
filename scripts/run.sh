#!/usr/bin/env bash
# Supervisor for the DM music player.
#   - restarts the bot whenever it exits (crash, self-heal exit 75, or `kill <node pid>`)
#   - reads the token from data/.discord-token on every start (never printed or logged)
#   - exponential backoff between fast crashes
#   - stops after 3 token rejections in a row (exit code 78) so Discord is not hammered
# Start:   setsid nohup scripts/run.sh >/dev/null 2>&1 &
# Restart: kill the node child (the supervisor starts a new one); it writes data/resume.json on SIGTERM.
# Stop:    kill $(cat data/supervisor.pid)
set -u
cd "$(dirname "$0")/.."
ROOT="$(pwd)"
LOG="$ROOT/bot.log"
PIDFILE="$ROOT/data/supervisor.pid"
TOKEN_FILE="$ROOT/data/.discord-token"

log() { printf '[supervisor] %s %s\n' "$(date '+%Y-%m-%d %H:%M:%S %Z')" "$*" >>"$LOG"; }

if [ -f "$PIDFILE" ] && kill -0 "$(cat "$PIDFILE" 2>/dev/null)" 2>/dev/null; then
  echo "supervisor already running (pid $(cat "$PIDFILE"))" >&2
  exit 1
fi
echo $$ >"$PIDFILE"

# Voice websockets use ports like 2087/8443/2096. This box only reaches them through the
# egress proxy, which the voice library uses when this variable is set.
export SAND_EGRESS_TUNNEL_PROXY_ADDR="${SAND_EGRESS_TUNNEL_PROXY_ADDR:-127.0.0.1:8791}"

child=0
stopping=0
on_stop() {
  stopping=1
  log "stop requested; signalling bot"
  if [ "$child" -gt 0 ]; then kill -TERM "$child" 2>/dev/null; fi
}
trap on_stop TERM INT
trap 'rm -f "$PIDFILE"' EXIT

auth_failures=0
delay=3
while [ "$stopping" -eq 0 ]; do
  if [ ! -s "$TOKEN_FILE" ]; then
    log "no token in data/.discord-token; stopping"
    exit 78
  fi
  started=$(date +%s)
  log "starting bot"
  DISCORD_TOKEN="$(tr -d '\r\n ' <"$TOKEN_FILE")" node --import tsx src/index.ts >>"$LOG" 2>&1 &
  child=$!
  wait "$child"
  code=$?
  # `wait` returns early (>128) when a trapped signal arrives; wait again for the child itself.
  while kill -0 "$child" 2>/dev/null; do wait "$child"; code=$?; done
  child=0
  ran=$(( $(date +%s) - started ))
  log "bot exited code=$code after ${ran}s"
  [ "$stopping" -eq 1 ] && break
  if [ "$code" -eq 78 ]; then
    auth_failures=$((auth_failures + 1))
    if [ "$auth_failures" -ge 3 ]; then
      log "token rejected $auth_failures times in a row; giving up so Discord is not hammered. Put a fresh token in data/.discord-token and run scripts/run.sh again"
      exit 78
    fi
  else
    auth_failures=0
  fi
  if [ "$ran" -ge 120 ]; then delay=3; else delay=$(( delay * 2 )); [ "$delay" -gt 120 ] && delay=120; fi
  log "restarting in ${delay}s"
  # sleep in the background so a stop request interrupts it
  sleep "$delay" &
  wait $!
done
log "supervisor stopped"
