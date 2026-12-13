#!/usr/bin/env bash
# One-time Spotify pairing for Soloist.
#
# Soloist logs in through Spotify Connect: you pick the device in the Spotify app, and the
# app finds it by local-network discovery (mDNS). A VPS is not on your home network, so the
# Spotify app cannot see it. Pair on any Linux/macOS/Windows machine that IS on the same
# network as your Spotify app, then copy the data/soloist folder to the VPS (see SETUP-LINUX.md).
#
# On a Linux machine on your home network:
#   ./setup-linux.sh                # or just: scripts/install-soloist.sh
#   scripts/pair-soloist.sh         # then pick "Discord Music Bot" in the Spotify app
#   scp -r data/soloist you@vps:~/Discord-Music-UserBot/data/
#
# It uses the same folder the bot uses (data/soloist), the key from .env, and exits once paired.
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
# shellcheck source=env.sh
. "$ROOT/scripts/env.sh"
ensure_local_path

BIN="${SOLOIST_PATH:-}"
[ -n "$BIN" ] || BIN="$(dotenv_get SOLOIST_PATH)"
[ -n "$BIN" ] || BIN="$ROOT/tools/soloist/soloist"
[ -x "$BIN" ] || { echo "Soloist is not installed. Run scripts/install-soloist.sh first." >&2; exit 1; }

DATA="$ROOT/data/soloist"
CACHE="$ROOT/data/soloist-cache"
NAME="$(dotenv_get SOLOIST_DEVICE_NAME)"
[ -n "$NAME" ] || NAME="Discord Music Bot"
mkdir -p "$DATA" "$CACHE"
chmod 700 "$DATA" "$CACHE" "$ROOT/data" 2>/dev/null || true

KEY="$(dotenv_get SPOTIFY_SOLOIST_API_KEY)"
if [ -n "$KEY" ]; then
  # The key goes in on stdin, never on a command line.
  printf '%s\n' "$KEY" | "$BIN" setup-api-key --data-dir "$DATA" >/dev/null
  echo "[pair] API key saved to the Soloist data folder."
else
  echo "[pair] SPOTIFY_SOLOIST_API_KEY is not set in .env; using the key already saved in $DATA, if any."
fi

echo "[pair] Open the Spotify app on the same network and pick \"$NAME\" in the device list."
echo "[pair] Soloist exits by itself once it is paired. Press Ctrl+C to cancel."
exec "$BIN" --device-name "$NAME" --data-dir "$DATA" --cache-dir "$CACHE" --pair
