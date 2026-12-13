#!/usr/bin/env bash
# Updates this folder from GitHub (the repo and branch come from update.json).
#
#   scripts/update.sh            check; on a TTY ask Y/N, otherwise just report
#   scripts/update.sh --yes      install without asking
#   scripts/update.sh --check    only report (exit 3 when an update is available)
#   scripts/update.sh --mark-current   record the newest GitHub commit as the installed version
#
# Updates never touch .env, data/, tools/, node_modules/ or any file that is not part of the
# repository. A file is removed only when an earlier update installed it (it is listed in
# .installed-files) and the new version no longer has it.
set -uo pipefail
ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
# shellcheck source=env.sh
. "$ROOT/scripts/env.sh"
ensure_local_path

VERSION_FILE="$ROOT/.version-installed"
MANIFEST="$ROOT/.installed-files"
MODE=ask
for arg in "$@"; do
  case "$arg" in
    --yes|-y) MODE=yes ;;
    --check) MODE=check ;;
    --mark-current) MODE=mark ;;
    -h|--help) sed -n '2,12p' "${BASH_SOURCE[0]}" | sed 's/^# \{0,1\}//'; exit 0 ;;
    *) echo "unknown option: $arg" >&2; exit 2 ;;
  esac
done

say() { echo "[update] $*"; }

read_update_json() {
  node -e '
    const fs = require("fs");
    let j; try { j = JSON.parse(fs.readFileSync(process.argv[1], "utf8")); } catch { process.exit(1); }
    const repo = String(j.repo || "").trim(); const branch = String(j.branch || "main").trim() || "main";
    if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(repo) || repo.toUpperCase() === "OWNER/REPO") process.exit(1);
    if (!/^[A-Za-z0-9_.\/-]+$/.test(branch)) process.exit(1);
    console.log(repo + " " + branch);
  ' "$ROOT/update.json" 2>/dev/null
}

if ! cfg="$(read_update_json)" || [ -z "$cfg" ]; then
  say "skipped (update.json has no repository set, or node is missing)"
  exit 0
fi
REPO="${cfg%% *}"
BRANCH="${cfg##* }"

API_URL="${DMBOT_UPDATE_SHA_URL:-https://api.github.com/repos/$REPO/commits/$BRANCH}"
if ! SHA="$(curl --fail --silent --location --max-time 15 -H 'Accept: application/vnd.github.sha' -H 'User-Agent: discord-music-userbot-updater' "$API_URL" 2>/dev/null)"; then
  say "skipped (could not reach GitHub, or $REPO/$BRANCH was not found)"
  exit 0
fi
SHA="$(printf '%s' "$SHA" | tr -d '[:space:]' | tr '[:upper:]' '[:lower:]')"
if ! printf '%s' "$SHA" | grep -Eq '^[0-9a-f]{40}$'; then
  say "skipped (GitHub sent an unexpected answer)"
  exit 0
fi

if [ "$MODE" = mark ]; then
  printf '%s' "$SHA" >"$VERSION_FILE"
  say "recorded ${SHA:0:7} as the installed version"
  exit 0
fi

INSTALLED=""
[ -f "$VERSION_FILE" ] && INSTALLED="$(tr -d '[:space:]' <"$VERSION_FILE" | tr '[:upper:]' '[:lower:]')"
if [ "$INSTALLED" = "$SHA" ]; then
  say "Up to date (${SHA:0:7})."
  exit 0
fi

echo
echo "New version on GitHub: ${SHA:0:7} ($REPO, branch $BRANCH)"
if [ -d "$ROOT/.git" ]; then
  say "This folder is a git clone. Update it with:  git pull --ff-only  (then: npm ci)"
  [ "$MODE" = check ] && exit 3
  exit 0
fi
if [ "$MODE" = check ]; then exit 3; fi
if [ "$MODE" = ask ]; then
  if [ -t 0 ]; then
    printf 'An update is available. Install it now? (Y/N, 60s) '
    answer=""
    read -r -t 60 -n 1 answer || true
    echo
    case "$answer" in y|Y) ;; *) say "Keeping the current version."; exit 0 ;; esac
  else
    say "An update is available. Run scripts/update.sh --yes (or set UPDATE_CHECK=auto in .env)."
    exit 0
  fi
fi

install_update() {
  local downloads="$ROOT/tools/downloads" stage="$ROOT/tools/downloads/upd" tarball
  tarball="$downloads/update-${SHA:0:7}.tar.gz"
  mkdir -p "$downloads"
  rm -rf "$stage" "$tarball"
  mkdir -p "$stage"
  say "Downloading update..."
  local url="${DMBOT_UPDATE_TARBALL_URL:-https://codeload.github.com/$REPO/tar.gz/$SHA}"
  curl --fail --silent --show-error --location --max-time 180 -H 'User-Agent: discord-music-userbot-updater' -o "$tarball" "$url" || return 1
  tar -xzf "$tarball" -C "$stage" --strip-components=1 || return 1
  [ -f "$stage/package.json" ] || { echo "the downloaded update has no package.json" >&2; return 1; }

  local new_modules=""
  if ! cmp -s "$ROOT/package.json" "$stage/package.json" || ! cmp -s "$ROOT/package-lock.json" "$stage/package-lock.json" || [ ! -d "$ROOT/node_modules" ]; then
    command -v npm >/dev/null 2>&1 || { echo "npm was not found. Run ./setup-linux.sh first." >&2; return 1; }
    say "Dependencies changed. Running npm (this can take a minute)..."
    local npm_cmd=ci
    [ -f "$stage/package-lock.json" ] || npm_cmd=install
    # Install into the staging folder first, so a failed install changes nothing here.
    (cd "$stage" && npm "$npm_cmd" --no-audit --no-fund >/dev/null 2>&1) || { echo "npm $npm_cmd failed" >&2; return 1; }
    [ -d "$stage/node_modules" ] || { echo "npm did not create node_modules" >&2; return 1; }
    new_modules="$stage/node_modules"
  fi

  # What the new version contains, minus the places updates never touch.
  local new_list="$downloads/upd-files.txt"
  (cd "$stage" && find . -type f \
    ! -path './data/*' ! -path './tools/*' ! -path './node_modules/*' ! -path './.git/*' \
    ! -name '.env' ! -name 'bot.log*' ! -name '*.bak-*' ! -name '.version-installed' ! -name '.installed-files' ! -name 'API.log*' \
    | sed 's#^\./##' | LC_ALL=C sort) >"$new_list"

  say "Installing files..."
  # GNU tar replaces a file by unlinking it first, so a running script keeps its old copy.
  (cd "$stage" && tar -cf - --files-from="$new_list") | tar -C "$ROOT" -xf - || return 1

  # Remove only files an earlier update installed that this version dropped.
  if [ -f "$MANIFEST" ]; then
    while IFS= read -r old; do
      [ -n "$old" ] || continue
      case "$old" in /*|*..*|data/*|tools/*|node_modules/*|.git/*|.env) continue ;; esac
      grep -qxF -- "$old" "$new_list" && continue
      [ -f "$ROOT/$old" ] && rm -f -- "$ROOT/$old"
    done <"$MANIFEST"
  fi
  cp "$new_list" "$MANIFEST"

  if [ -n "$new_modules" ]; then
    local backup="$ROOT/node_modules.bak-$(date +%Y%m%d%H%M%S)"
    local had_old=0
    if [ -d "$ROOT/node_modules" ]; then had_old=1; mv "$ROOT/node_modules" "$backup" || return 1; fi
    if ! mv "$new_modules" "$ROOT/node_modules"; then
      [ "$had_old" -eq 1 ] && mv "$backup" "$ROOT/node_modules"
      return 1
    fi
    [ "$had_old" -eq 1 ] && rm -rf "$backup"
  fi

  printf '%s' "$SHA" >"$VERSION_FILE"
  rm -rf "$stage" "$tarball" "$new_list"
  return 0
}

if install_update; then
  say "Updated to ${SHA:0:7}."
  exit 0
fi
say "Update failed. Keeping the version already installed."
exit 1
