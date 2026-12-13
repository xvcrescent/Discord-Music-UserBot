#!/usr/bin/env bash
# Starts the Spotify-to-Discord music bot on Linux and keeps it running (the Linux twin of
# start-bot.ps1).
#   - checks GitHub for an update at launch (UPDATE_CHECK in .env: on | auto | off)
#   - refreshes Spotify Soloist when its 90-day build is getting old
#   - reads the Discord token from data/.discord-token on every start (never printed or logged)
#   - restarts the bot after a crash or self-heal exit, with growing delays between fast crashes
#   - gives up after 3 token rejections in a row (exit code 78) so Discord is not hammered
#
#   ./start-bot.sh               run in the foreground (Ctrl+C stops it)
#   ./start-bot.sh --no-update   skip the update check for this run
# For 24/7 use run it under systemd: see SETUP-LINUX.md and deploy/discord-music-bot.service.
set -u
ROOT="$(cd "$(dirname "$(readlink -f "${BASH_SOURCE[0]}")")" && pwd)"
cd "$ROOT" || exit 1
# shellcheck source=scripts/env.sh
. "$ROOT/scripts/env.sh"
ensure_local_path

LOG="$ROOT/bot.log"
TOKEN_FILE="$ROOT/data/.discord-token"
CHECK_UPDATES=1
for arg in "$@"; do
  case "$arg" in
    --no-update) CHECK_UPDATES=0 ;;
    -h|--help) sed -n '2,13p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; exit 0 ;;
  esac
done

mkdir -p "$ROOT/data"
chmod 700 "$ROOT/data" 2>/dev/null || true
log() {
  local line
  line="[supervisor] $(date '+%Y-%m-%d %H:%M:%S %Z') $*"
  printf '%s\n' "$line" >>"$LOG"
  printf '%s\n' "$line"
}

# Keep bot.log from growing forever (the journal has its own limits).
if [ -f "$LOG" ] && [ "$(stat -c %s "$LOG" 2>/dev/null || echo 0)" -gt $((20 * 1024 * 1024)) ]; then
  mv -f "$LOG" "$LOG.1"
fi

if ! command -v node >/dev/null 2>&1; then
  log "Node.js was not found. Run ./setup-linux.sh"
  exit 1
fi
if [ ! -d "$ROOT/node_modules" ]; then
  log "node_modules is missing. Run ./setup-linux.sh"
  exit 1
fi

# --- Updates -----------------------------------------------------------------------------
if [ "$CHECK_UPDATES" -eq 1 ] && ! setting_off UPDATE_CHECK; then
  before="$(cat "$ROOT/.version-installed" 2>/dev/null || true)"
  update_args=()
  [ "$(dotenv_get UPDATE_CHECK | tr '[:upper:]' '[:lower:]')" = auto ] && update_args+=(--yes)
  bash "$ROOT/scripts/update.sh" "${update_args[@]}" || true
  after="$(cat "$ROOT/.version-installed" 2>/dev/null || true)"
  if [ "$before" != "$after" ]; then
    # This script may have just been replaced. Start the new copy without another check.
    exec "$ROOT/start-bot.sh" --no-update
  fi
else
  echo "[update] Update check is off."
fi

# --- Spotify Soloist builds expire after 90 days -------------------------------------------
if [ -z "$(dotenv_get SOLOIST_PATH)" ]; then
  bash "$ROOT/scripts/install-soloist.sh" --if-stale || echo "[soloist] refresh failed; keeping the current build"
fi

child=0
stopping=0
on_stop() {
  stopping=1
  log "stop requested; signalling bot"
  if [ "$child" -gt 0 ]; then kill -TERM "$child" 2>/dev/null; fi
}
trap on_stop TERM INT
trap '[ "$child" -gt 0 ] && kill -TERM "$child" 2>/dev/null' EXIT

auth_failures=0
# DMBOT_RESTART_BASE_DELAY exists so the tests do not have to wait; leave it unset.
base_delay="${DMBOT_RESTART_BASE_DELAY:-3}"
delay="$base_delay"
while [ "$stopping" -eq 0 ]; do
  if [ ! -s "$TOKEN_FILE" ]; then
    log "no token in data/.discord-token; stopping"
    exit 78
  fi
  # A bot killed hard can leave Soloist behind; only this folder's copy is stopped.
  pkill -f "$ROOT/tools/soloist/soloist" 2>/dev/null || true
  started=$(date +%s)
  log "starting bot"
  DISCORD_TOKEN="$(tr -d '\r\n ' <"$TOKEN_FILE")" node --import tsx src/index.ts > >(tee -a "$LOG") 2>&1 &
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
      log "token rejected $auth_failures times in a row; giving up so Discord is not hammered. Put a fresh token in data/.discord-token and start again"
      exit 78
    fi
  else
    auth_failures=0
  fi

  if [ "$ran" -ge 120 ]; then delay="$base_delay"; else delay=$(( delay * 2 )); [ "$delay" -gt 120 ] && delay=120; fi
  log "restarting in ${delay}s"
  sleep "$delay" &
  wait $!
done
log "supervisor stopped"
exit 0
