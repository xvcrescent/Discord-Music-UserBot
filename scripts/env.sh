# Shared helpers for the Linux scripts. Source this file; do not run it.
# Reads and writes simple KEY=value lines in .env without ever printing the values.

# dotenv_get NAME [FILE]: prints the value from the environment, else from .env (empty if unset).
dotenv_get() {
  local name="$1" file="${2:-${ROOT:?}/.env}" value
  value="$(printenv "$name" 2>/dev/null || true)"
  if [ -n "$value" ]; then printf '%s' "$value"; return 0; fi
  [ -f "$file" ] || return 0
  value="$(grep -E "^[[:space:]]*$name[[:space:]]*=" "$file" | tail -n 1 | sed -E "s/^[[:space:]]*$name[[:space:]]*=[[:space:]]*//" || true)"
  value="${value%$'\r'}"
  case "$value" in
    \"*\") value="${value#\"}"; value="${value%\"}" ;;
    \'*\') value="${value#\'}"; value="${value%\'}" ;;
    *) value="$(printf '%s' "$value" | sed -E 's/[[:space:]]+#.*$//; s/[[:space:]]+$//')" ;;
  esac
  printf '%s' "$value"
}

# dotenv_set NAME VALUE [FILE]: sets or appends NAME=VALUE. The value travels through the
# environment (not argv), so it never shows up in a process list.
dotenv_set() {
  local name="$1" file="${3:-${ROOT:?}/.env}"
  local tmp
  tmp="$(mktemp "$file.XXXXXX")"
  touch "$file"
  DOTENV_VALUE="$2" awk -v name="$name" '
    BEGIN { done = 0 }
    $0 ~ "^[ \t]*" name "[ \t]*=" { if (!done) { print name "=" ENVIRON["DOTENV_VALUE"]; done = 1 } ; next }
    { print }
    END { if (!done) print name "=" ENVIRON["DOTENV_VALUE"] }
  ' "$file" >"$tmp"
  chmod 600 "$tmp"
  mv "$tmp" "$file"
}

# setting_off NAME: true when the setting is off/0/false/no.
setting_off() {
  local v
  v="$(dotenv_get "$1" | tr '[:upper:]' '[:lower:]')"
  case "$v" in off|0|false|no) return 0 ;; *) return 1 ;; esac
}

# ensure_local_path: puts tools/node/bin and tools/ first on PATH when they exist.
ensure_local_path() {
  local dir
  for dir in "${ROOT:?}/tools" "$ROOT/tools/node/bin"; do
    [ -d "$dir" ] && case ":$PATH:" in *":$dir:"*) ;; *) PATH="$dir:$PATH" ;; esac
  done
  export PATH
}
