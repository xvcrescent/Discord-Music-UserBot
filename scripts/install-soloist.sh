#!/usr/bin/env bash
# Downloads Spotify's official Soloist build for this CPU into tools/soloist/soloist.
# Soloist builds stop working 90 days after they are built, so start-bot.sh calls this with
# --if-stale on every start and it only downloads when the installed build is over 60 days old.
#
#   scripts/install-soloist.sh [--if-stale] [--force]
#
# The download comes straight from Spotify (soloist-builds.spotifycdn.com) onto this machine.
# This repository does not contain or redistribute Soloist.
set -euo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
DIR="$ROOT/tools/soloist"
BIN="$DIR/soloist"
STALE_DAYS="${SOLOIST_REFRESH_DAYS:-60}"
IF_STALE=0
FORCE=0
for arg in "$@"; do
  case "$arg" in
    --if-stale) IF_STALE=1 ;;
    --force) FORCE=1 ;;
    -h|--help) sed -n '2,9p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "unknown option: $arg" >&2; exit 2 ;;
  esac
done

say() { echo "[soloist] $*"; }

arch_name() {
  case "$(uname -m)" in
    x86_64|amd64) echo x86_64 ;;
    aarch64|arm64) echo arm64 ;;
    armv7l|armv7) echo arm32 ;;
    *) echo "unsupported CPU: $(uname -m)" >&2; return 1 ;;
  esac
}

# build_age_days FILE: days since the build date Soloist prints in --version, e.g. "(20261211)".
build_age_days() {
  local out ymd built now
  out="$("$1" --version 2>/dev/null | head -n 1 || true)"
  ymd="$(printf '%s' "$out" | grep -oE '\([0-9]{8}\)' | head -n 1 | tr -d '()')"
  [ -n "$ymd" ] || return 1
  built="$(date -u -d "${ymd:0:4}-${ymd:4:2}-${ymd:6:2}" +%s 2>/dev/null)" || return 1
  now="$(date -u +%s)"
  echo $(( (now - built) / 86400 ))
}

if [ "$FORCE" -eq 0 ] && [ -x "$BIN" ]; then
  if age="$(build_age_days "$BIN")"; then
    if [ "$age" -lt "$STALE_DAYS" ]; then
      say "installed build is $age days old; fine for now"
      exit 0
    fi
    say "installed build is $age days old (builds stop working after 90); downloading the newest"
  elif [ "$IF_STALE" -eq 1 ]; then
    say "installed build did not report a date (it may have expired); downloading the newest"
  fi
elif [ ! -x "$BIN" ]; then
  say "not installed yet; downloading"
fi

ARCH="$(arch_name)"
URL="${DMBOT_SOLOIST_URL:-https://soloist-builds.spotifycdn.com/soloist_release_$ARCH.tar.gz}"
WORK="$(mktemp -d "${TMPDIR:-/tmp}/dmbot-soloist.XXXXXX")"
trap 'rm -rf "$WORK"' EXIT
curl --fail --silent --show-error --location --max-time 300 -o "$WORK/soloist.tar.gz" "$URL"
mkdir "$WORK/x"
tar -xzf "$WORK/soloist.tar.gz" -C "$WORK/x"
NEW="$(find "$WORK/x" -type f -name soloist | head -n 1)"
[ -n "$NEW" ] || { echo "the download did not contain a soloist file" >&2; exit 1; }
chmod 755 "$NEW"
if ! "$NEW" --version >/dev/null 2>&1; then
  echo "the downloaded Soloist does not run on this machine; keeping the current one" >&2
  exit 1
fi
mkdir -p "$DIR"
# Replace by rename so a running Soloist keeps its old file until it restarts.
cp "$NEW" "$BIN.new"
mv -f "$BIN.new" "$BIN"
for extra in THIRD_PARTY_LICENSES.txt CHANGELOG.md; do
  found="$(find "$WORK/x" -type f -name "$extra" | head -n 1)"
  [ -n "$found" ] && cp "$found" "$DIR/$extra"
done
say "installed: $("$BIN" --version | head -n 1)"
