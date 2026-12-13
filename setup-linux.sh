#!/usr/bin/env bash
# Sets the bot up on Ubuntu/Debian (or another systemd Linux): Node.js, packages, Soloist,
# .env, and (optionally) the systemd service. Safe to run again.
#
#   sudo ./setup-linux.sh --packages-only   as an admin: apt packages only (PulseAudio, curl, ...)
#   ./setup-linux.sh                        as the bot's own user: everything else
#   sudo ./setup-linux.sh --install-service installs/enables the systemd service for the folder's owner
#
# Options: --non-interactive  never ask questions (fill in .env by hand afterwards)
#
# Secrets (Discord token, Soloist key) are typed with echo off and saved only to
# data/.discord-token and .env, both readable by this user only. They are never printed.
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
cd "$ROOT"
# shellcheck source=scripts/env.sh
. "$ROOT/scripts/env.sh"

PACKAGES_ONLY=0
INSTALL_SERVICE=0
INTERACTIVE=1
[ -t 0 ] || INTERACTIVE=0
for arg in "$@"; do
  case "$arg" in
    --packages-only) PACKAGES_ONLY=1 ;;
    --install-service) INSTALL_SERVICE=1 ;;
    --non-interactive) INTERACTIVE=0 ;;
    -h|--help) sed -n '2,13p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "unknown option: $arg" >&2; exit 2 ;;
  esac
done

say() { echo "==> $*"; }
APT_PACKAGES=(curl ca-certificates tar xz-utils pulseaudio pulseaudio-utils)

# --- Admin step: system packages -------------------------------------------------------------
if [ "$PACKAGES_ONLY" -eq 1 ]; then
  [ "$(id -u)" -eq 0 ] || { echo "Run this part with sudo: sudo ./setup-linux.sh --packages-only" >&2; exit 1; }
  command -v apt-get >/dev/null 2>&1 || { echo "apt-get not found. Install these with your package manager: ${APT_PACKAGES[*]}" >&2; exit 1; }
  say "Installing packages: ${APT_PACKAGES[*]}"
  DEBIAN_FRONTEND=noninteractive apt-get update -qq
  DEBIAN_FRONTEND=noninteractive apt-get install -y -qq "${APT_PACKAGES[@]}"
  say "Done. Now run ./setup-linux.sh as the user that will run the bot (not root)."
  exit 0
fi

# --- Service install (needs root) -------------------------------------------------------------
if [ "$INSTALL_SERVICE" -eq 1 ]; then
  [ "$(id -u)" -eq 0 ] || { echo "Run this part with sudo: sudo ./setup-linux.sh --install-service" >&2; exit 1; }
  owner="$(stat -c %U "$ROOT")"
  [ "$owner" != root ] || { echo "This folder belongs to root. Put the bot in a normal user's home and run setup as that user first." >&2; exit 1; }
  unit=/etc/systemd/system/discord-music-bot.service
  sed -e "s#__USER__#$owner#g" -e "s#__DIR__#$ROOT#g" "$ROOT/deploy/discord-music-bot.service" >"$unit"
  chmod 644 "$unit"
  systemctl daemon-reload
  systemctl enable discord-music-bot.service
  say "Installed $unit (runs as $owner). Start it with: sudo systemctl start discord-music-bot"
  say "Logs: journalctl -u discord-music-bot -f   and   tail -f $ROOT/bot.log"
  exit 0
fi

if [ "$(id -u)" -eq 0 ]; then
  echo "Do not run the main setup as root: PulseAudio refuses to run as root, and the bot should not need it." >&2
  echo "Create a user (sudo adduser --disabled-password --gecos '' dmbot), put the bot in its home, and run this as that user." >&2
  exit 1
fi

# --- 1. Required commands ----------------------------------------------------------------------
missing=()
for cmd in curl tar pulseaudio pactl parec; do
  command -v "$cmd" >/dev/null 2>&1 || missing+=("$cmd")
done
if [ "${#missing[@]}" -gt 0 ]; then
  echo "Missing: ${missing[*]}" >&2
  echo "Ask an admin to run:  sudo ./setup-linux.sh --packages-only" >&2
  exit 1
fi

# --- 2. Node.js 22.12 or newer ------------------------------------------------------------------
node_ok() {
  command -v node >/dev/null 2>&1 && node -e 'const [a,b]=process.versions.node.split(".").map(Number); process.exit(a>22||(a===22&&b>=12)?0:1)'
}
ensure_local_path
if node_ok; then
  say "Node.js $(node --version) is fine"
else
  case "$(uname -m)" in
    x86_64|amd64) NODE_ARCH=x64 ;;
    aarch64|arm64) NODE_ARCH=arm64 ;;
    armv7l) NODE_ARCH=armv7l ;;
    *) echo "unsupported CPU: $(uname -m)" >&2; exit 1 ;;
  esac
  command -v xz >/dev/null 2>&1 || { echo "xz is missing. Ask an admin to run: sudo ./setup-linux.sh --packages-only" >&2; exit 1; }
  say "Downloading a private Node.js 22 into tools/node (nothing system-wide is changed)"
  work="$(mktemp -d)"
  trap 'rm -rf "$work"' EXIT
  base="https://nodejs.org/dist/latest-v22.x"
  curl --fail --silent --show-error --location -o "$work/SHASUMS256.txt" "$base/SHASUMS256.txt"
  file="$(grep -oE "node-v22[0-9.]*-linux-$NODE_ARCH\.tar\.xz" "$work/SHASUMS256.txt" | head -n 1)"
  [ -n "$file" ] || { echo "could not find a Node.js 22 build for $NODE_ARCH" >&2; exit 1; }
  curl --fail --silent --show-error --location -o "$work/$file" "$base/$file"
  (cd "$work" && grep " $file\$" SHASUMS256.txt | sha256sum -c - >/dev/null) || { echo "Node.js download failed its checksum" >&2; exit 1; }
  rm -rf "$ROOT/tools/node"
  mkdir -p "$ROOT/tools/node"
  tar -xJf "$work/$file" -C "$ROOT/tools/node" --strip-components=1
  ensure_local_path
  node_ok || { echo "the downloaded Node.js does not run here" >&2; exit 1; }
  say "Installed Node.js $(node --version) in tools/node"
fi

# --- 3. Dependencies ---------------------------------------------------------------------------
say "Installing npm packages"
npm ci --no-audit --no-fund >/dev/null 2>&1 || npm install --no-audit --no-fund

# --- 4. Spotify Soloist --------------------------------------------------------------------------
say "Spotify Soloist"
bash "$ROOT/scripts/install-soloist.sh" --if-stale

# --- 5. Settings and secrets ----------------------------------------------------------------------
mkdir -p "$ROOT/data"
chmod 700 "$ROOT/data"
if [ ! -f "$ROOT/.env" ]; then
  cp "$ROOT/.env.example" "$ROOT/.env"
  chmod 600 "$ROOT/.env"
  say "Created .env from .env.example"
fi

ask_secret() { # ask_secret PROMPT -> sets REPLY_SECRET
  REPLY_SECRET=""
  read -r -s -p "$1: " REPLY_SECRET
  echo
}

if [ "$INTERACTIVE" -eq 1 ]; then
  if [ -z "$(dotenv_get SPOTIFY_SOLOIST_API_KEY)" ]; then
    echo "A Spotify Soloist API key is required (starts with spak_). Create one in the Spotify for"
    echo "Developers dashboard while logged in to your Spotify Premium account."
    ask_secret "Soloist API key (hidden, Enter to skip)"
    [ -n "$REPLY_SECRET" ] && dotenv_set SPOTIFY_SOLOIST_API_KEY "$REPLY_SECRET"
    REPLY_SECRET=""
  fi
  if [ ! -s "$ROOT/data/.discord-token" ]; then
    ask_secret "Discord user token for the account that plays music (hidden, Enter to skip)"
    if [ -n "$REPLY_SECRET" ]; then
      (umask 077; printf '%s' "$REPLY_SECRET" >"$ROOT/data/.discord-token")
    fi
    REPLY_SECRET=""
  fi
  if [ -z "$(dotenv_get ALLOWED_USER_IDS)" ]; then
    read -r -p "Discord user ID(s) allowed to control the bot (comma separated, Enter to skip): " ids
    [ -n "${ids:-}" ] && dotenv_set ALLOWED_USER_IDS "$ids"
  fi
fi

# --- 6. Remember which GitHub version this is ---------------------------------------------------------
if [ ! -d "$ROOT/.git" ] && [ ! -f "$ROOT/.version-installed" ]; then
  bash "$ROOT/scripts/update.sh" --mark-current || true
fi

echo
say "Setup finished. Still to do:"
[ -n "$(dotenv_get SPOTIFY_SOLOIST_API_KEY)" ] || echo "   - put your Soloist key in .env as SPOTIFY_SOLOIST_API_KEY="
[ -s "$ROOT/data/.discord-token" ] || echo "   - put the Discord user token in data/.discord-token (chmod 600)"
[ -n "$(dotenv_get ALLOWED_USER_IDS)" ] || echo "   - set ALLOWED_USER_IDS in .env"
echo "   - pair Spotify once (the VPS is not on your home network): see SETUP-LINUX.md, step 3"
echo "   - start it: ./start-bot.sh   or as a service: sudo ./setup-linux.sh --install-service"
