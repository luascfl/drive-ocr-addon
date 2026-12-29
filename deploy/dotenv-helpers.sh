#!/usr/bin/env bash
# Shared dotenv, path, and OAuth audience helpers sourced by deploy/init-self-host.sh,
# deploy/push-addon.sh, deploy/setup.sh, and deploy/update.sh.

expand_tilde() {
  case "$1" in
    '~') printf '%s\n' "$HOME" ;;
    \~/*) printf '%s\n' "$HOME/${1#\~/}" ;;
    *) printf '%s\n' "$1" ;;
  esac
}

trim_whitespace() {
  local _val="${1:-}"
  _val="${_val#"${_val%%[![:space:]]*}"}"
  _val="${_val%"${_val##*[![:space:]]}"}"
  printf '%s' "$_val"
}

# Resolve a value from an environment variable or a required override file.
# Args: <out_var> <env_val> <file_path> <file_label> [resolved_file_var]
# Returns 2 with "missing <file_label> file: <path>" on stderr if the file is absent.
resolve_env_or_required_file() {
  local _out_var="$1" _env_val="$2" _file_path="$3" _label="$4" _resolved_var="${5:-}"
  local _resolved="" _val=""
  if [ -n "$_env_val" ]; then
    _val="$_env_val"
  elif [ -n "$_file_path" ]; then
    _resolved="$(expand_tilde "$_file_path")"
    if [ ! -f "$_resolved" ]; then
      echo "missing $_label file: $_resolved" >&2
      return 2
    fi
    _val="$(tr -d '[:space:]' < "$_resolved")"
  fi
  printf -v "$_out_var" '%s' "$_val"
  if [ -n "$_resolved_var" ]; then
    printf -v "$_resolved_var" '%s' "$_resolved"
  fi
}

# Resolve a value from an environment variable, an optional override file, or a default.
# Args: <out_var> <env_val> <file_path> [fallback_file] [default_val]
resolve_env_or_optional_file() {
  local _out_var="$1" _env_val="$2" _file_path="$3" _fallback_file="${4:-}" _default_val="${5:-}"
  local _resolved="" _val=""
  if [ -n "$_env_val" ]; then
    _val="$_env_val"
  else
    if [ -n "$_file_path" ]; then
      _resolved="$(expand_tilde "$_file_path")"
    elif [ -n "$_fallback_file" ]; then
      _resolved="$(expand_tilde "$_fallback_file")"
    fi
    if [ -n "$_resolved" ] && [ -f "$_resolved" ]; then
      _val="$(tr -d '[:space:]' < "$_resolved")"
    else
      _val="$_default_val"
    fi
  fi
  printf -v "$_out_var" '%s' "$_val"
}

_parse_dotenv_line() {
  local _line="$1" _key_var="$2" _val_var="$3"
  local _key _val
  _line="${_line%$'\r'}"
  _line="${_line#"${_line%%[![:space:]]*}"}"
  case "$_line" in ''|'#'*) return 1 ;; esac
  case "$_line" in
    export[[:space:]]*)
      _line="${_line#export}"
      _line="${_line#"${_line%%[![:space:]]*}"}"
      ;;
  esac
  case "$_line" in *=*) ;; *) return 1 ;; esac
  _key="${_line%%=*}"
  _val="${_line#*=}"
  _key="${_key%"${_key##*[![:space:]]}"}"
  [[ "$_key" =~ ^[A-Za-z_][A-Za-z0-9_]*$ ]] || return 1
  _val="${_val#"${_val%%[![:space:]]*}"}"
  _val="${_val%"${_val##*[![:space:]]}"}"
  if [[ "$_val" =~ ^\"(.*)\"$ ]]; then
    _val="${BASH_REMATCH[1]}"
  elif [[ "$_val" =~ ^\'(.*)\'$ ]]; then
    _val="${BASH_REMATCH[1]}"
  fi
  printf -v "$_key_var" '%s' "$_key"
  printf -v "$_val_var" '%s' "$_val"
}

load_dotenv() {
  local env_file="$1"
  [ -f "$env_file" ] || return 0
  local line key="" val=""
  while IFS= read -r line || [ -n "$line" ]; do
    _parse_dotenv_line "$line" key val || continue
    if [ -z "${!key:-}" ]; then
      printf -v "$key" '%s' "$val"
    fi
  done < "$env_file"
}

read_dotenv_value() {
  local env_file="$1" target_key="$2"
  [ -f "$env_file" ] || return 0
  local line key="" val="" result=""
  while IFS= read -r line || [ -n "$line" ]; do
    _parse_dotenv_line "$line" key val || continue
    [ "$key" = "$target_key" ] || continue
    if [ -z "$result" ]; then
      result="$val"
    fi
  done < "$env_file"
  printf '%s' "$result"
}

validate_allowed_aud() {
  local val="$1"
  [[ -n "$val" && "$val" =~ ^[A-Za-z0-9._-]+(,[A-Za-z0-9._-]+)*$ ]]
}

save_dotenv_values() {
  local env_file="$1"
  shift
  python3 - "$env_file" "$@" <<'PY'
import os
import pathlib
import re
import sys
import tempfile

env_path = pathlib.Path(sys.argv[1])
args = sys.argv[2:]
if len(args) % 2 != 0:
    raise SystemExit("internal error: save_dotenv_values expects KEY VALUE pairs")

updates = {}
order = []
for idx in range(0, len(args), 2):
    key, value = args[idx], args[idx + 1]
    if key not in updates:
        order.append(key)
    updates[key] = value


def format_val(value: str) -> str:
    if value == "" or any(ch.isspace() or ch in '#"\'$' for ch in value):
        escaped = value.replace("\\", "\\\\").replace('"', '\\"')
        return f'"{escaped}"'
    return value


lines = env_path.read_text(encoding="utf-8").splitlines() if env_path.exists() else []
seen = set()
key_re = re.compile(r"^(\s*(?:export\s+)?)([A-Za-z_][A-Za-z0-9_]*)\s*=")
new_lines = []
for line in lines:
    match = key_re.match(line)
    if match and match.group(2) in updates:
        prefix, key = match.group(1), match.group(2)
        if key not in seen:
            new_lines.append(f"{prefix}{key}={format_val(updates[key])}")
            seen.add(key)
        continue
    new_lines.append(line)

for key in order:
    if key not in seen:
        new_lines.append(f"{key}={format_val(updates[key])}")

env_path.parent.mkdir(parents=True, exist_ok=True)
fd, tmp_name = tempfile.mkstemp(prefix=".env.tmp.", dir=str(env_path.parent))
try:
    os.fchmod(fd, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as fh:
        if new_lines:
            fh.write("\n".join(new_lines) + "\n")
    os.replace(tmp_name, env_path)
    os.chmod(env_path, 0o600)
except Exception:
    if os.path.exists(tmp_name):
        os.unlink(tmp_name)
    raise
PY
}
