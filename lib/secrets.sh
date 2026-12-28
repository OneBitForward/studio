# shellcheck shell=bash
# studio secrets: read agent secrets without showing or storing them.
# Sourced by bin/studio. Needs REPO, say, have, os_name, config_effective.
# Secret values are never printed to logs or errors and never put in argv.
# Bash 3.2 compatible.

OP_TOKEN_ITEM="studio-op-service-account"
SECRETS_MAP="${STUDIO_SECRETS_MAP:-$REPO/config/secrets.map}"

# ---------- OS secret store ----------

# secret_store_tool: the CLI the OS secret store needs.
secret_store_tool() {
  if [ "$(os_name)" = macos ]; then printf 'security'; else printf 'secret-tool'; fi
}

# secret_store_available: true when the backend tool is installed.
secret_store_available() { have "$(secret_store_tool)"; }

secret_store_missing_msg() {
  if [ "$(os_name)" = macos ]; then
    say "the macOS 'security' tool is missing"
  else
    say "secret-tool (libsecret) is missing; install it, for example: sudo apt install libsecret-tools"
  fi
}

# secret_store_get NAME: print the stored value. Fails quietly when absent.
secret_store_get() {
  if ! secret_store_available; then secret_store_missing_msg >&2; return 127; fi
  if [ "$(os_name)" = macos ]; then
    security find-generic-password -s "$1" -w 2>/dev/null
  else
    secret-tool lookup service "$1" 2>/dev/null
  fi
}

# secret_store_has NAME: true when an item exists. Does not read the value on macOS.
secret_store_has() {
  secret_store_available || return 127
  if [ "$(os_name)" = macos ]; then
    security find-generic-password -s "$1" >/dev/null 2>&1
  else
    [ -n "$(secret-tool lookup service "$1" 2>/dev/null)" ]
  fi
}

# ---------- backend ----------

secrets_backend() { config_effective STUDIO_SECRETS; }

secrets_valid_name() {
  case "$1" in
    "" | *[!A-Za-z0-9._-]*) return 1 ;;
  esac
}

# op_token: print the service-account token (OS secret store, else the environment).
op_token() {
  if secret_store_has "$OP_TOKEN_ITEM"; then
    secret_store_get "$OP_TOKEN_ITEM"
  elif [ -n "${OP_SERVICE_ACCOUNT_TOKEN:-}" ]; then
    printf '%s' "$OP_SERVICE_ACCOUNT_TOKEN"
  else
    return 1
  fi
}

# secrets_state: print one word describing readiness for the configured backend.
#   ready | no-store-tool | no-token | no-op | rejected
secrets_state() {
  local tok
  if [ "$(secrets_backend)" = keychain ]; then
    if secret_store_available; then printf 'ready'; else printf 'no-store-tool'; fi
    return 0
  fi
  if ! have op; then printf 'no-op'; return 0; fi
  if ! secret_store_available && [ -z "${OP_SERVICE_ACCOUNT_TOKEN:-}" ]; then printf 'no-store-tool'; return 0; fi
  if ! tok="$(op_token)" || [ -z "$tok" ]; then printf 'no-token'; return 0; fi
  if OP_SERVICE_ACCOUNT_TOKEN="$tok" op whoami >/dev/null 2>&1; then printf 'ready'; else printf 'rejected'; fi
}

# secrets_fetch NAME: print the secret value to stdout (no trailing newline added by us).
secrets_fetch() {
  local name="$1" tok vault
  if ! secrets_valid_name "$name"; then
    say "invalid secret name (letters, digits, . _ - only)" >&2
    return 2
  fi
  if [ "$(secrets_backend)" = keychain ]; then
    if ! secret_store_available; then secret_store_missing_msg >&2; return 1; fi
    if ! secret_store_has "studio-$name"; then
      say "secret '$name' not found in the OS secret store (item studio-$name)" >&2
      return 1
    fi
    secret_store_get "studio-$name"
    return $?
  fi
  if ! have op; then
    say "1Password CLI (op) is not installed: $(os_brew_install_hint 1password-cli 1password-cli)" >&2
    return 1
  fi
  if ! tok="$(op_token)" || [ -z "$tok" ]; then
    say "no 1Password service-account token; store it in the OS secret store as '$OP_TOKEN_ITEM'. See: studio secrets status" >&2
    return 1
  fi
  vault="$(config_effective STUDIO_OP_VAULT)"
  OP_SERVICE_ACCOUNT_TOKEN="$tok" op read "op://$vault/$name/credential"
}

# ---------- commands ----------

secrets_status() {
  local backend state
  backend="$(secrets_backend)"
  say "os:       $(os_name)$(os_is_wsl && printf ' (WSL)')"
  say "backend:  $backend"
  if [ "$backend" = 1password-service-account ]; then
    say "vault:    $(config_effective STUDIO_OP_VAULT)"
  fi
  state="$(secrets_state)"
  case "$state" in
    ready)
      if [ "$backend" = keychain ]; then say "store:    $(secret_store_tool) available"; else say "token:    present; op authenticated"; fi
      ;;
    no-store-tool) say "store:    $(secret_store_missing_msg)" ;;
    no-op) say "op:       not installed ($(os_brew_install_hint 1password-cli 1password-cli))" ;;
    no-token) say "token:    missing (store it as '$OP_TOKEN_ITEM' in the OS secret store)" ;;
    rejected) say "token:    present, but op rejected it (rotate or re-store the token)" ;;
  esac
  [ "$state" = ready ]
}

secrets_get() {
  local show=0 name=""
  while [ $# -gt 0 ]; do
    case "$1" in
      --show) show=1 ;;
      *) if [ -z "$name" ]; then name="$1"; else say "usage: studio secrets get NAME [--show]" >&2; return 2; fi ;;
    esac
    shift
  done
  [ -n "$name" ] || { say "usage: studio secrets get NAME [--show]" >&2; return 2; }
  if [ "$show" = 0 ] && [ -t 1 ]; then
    say "refusing to print a secret to a terminal; use \$(studio secrets get $name) or pass --show" >&2
    return 2
  fi
  secrets_fetch "$name"
}

# secrets_run [--only VAR[,VAR...]] -- COMMAND...: with --only, only those variables are read and
# passed, so a new entry in the secrets map never reaches a command that does not need it.
secrets_run() {
  local only="" want
  if [ "${1:-}" = "--only" ]; then
    only="${2:-}"
    case "$only" in
      "" | *[!A-Za-z0-9_,]* | ,* | *, | *,,*) say "usage: studio secrets run [--only VAR[,VAR...]] -- COMMAND [ARGS...]" >&2; return 2 ;;
    esac
    shift 2
  fi
  if [ "${1:-}" != "--" ] || [ $# -lt 2 ]; then
    say "usage: studio secrets run [--only VAR[,VAR...]] -- COMMAND [ARGS...]" >&2
    return 2
  fi
  shift
  if [ ! -f "$SECRETS_MAP" ]; then say "secrets map not found: $SECRETS_MAP" >&2; return 1; fi
  local vars=() vals=() line var name val i
  while IFS= read -r line || [ -n "$line" ]; do
    line="${line%%#*}"
    case "$line" in *=*) ;; *) continue ;; esac
    var="${line%%=*}"
    name="${line#*=}"
    var="$(printf '%s' "$var" | tr -d '[:space:]')"
    name="$(printf '%s' "$name" | tr -d '[:space:]')"
    [ -n "$var" ] || continue
    case "$var" in
      [A-Za-z_]*) case "$var" in *[!A-Za-z0-9_]*) say "invalid variable name in secrets map: $var" >&2; return 1 ;; esac ;;
      *) say "invalid variable name in secrets map: $var" >&2; return 1 ;;
    esac
    if [ -n "$only" ]; then
      case ",$only," in *",$var,"*) ;; *) continue ;; esac
    fi
    if ! val="$(secrets_fetch "$name")"; then
      say "could not read secret '$name' for $var; command not started" >&2
      return 1
    fi
    vars+=("$var")
    vals+=("$val")
  done <"$SECRETS_MAP"
  if [ -n "$only" ]; then
    local found rest="$only,"
    while [ -n "$rest" ]; do
      want="${rest%%,*}"
      rest="${rest#*,}"
      found=0
      for var in ${vars[@]+"${vars[@]}"}; do [ "$var" = "$want" ] && found=1; done
      [ "$found" = 1 ] || { say "$want is not in the secrets map; command not started" >&2; return 1; }
    done
  fi
  # Subshell: variables exist only for the command. export is a builtin, so no values reach argv.
  (
    unset OP_SERVICE_ACCOUNT_TOKEN
    i=0
    while [ "$i" -lt "${#vars[@]}" ]; do
      export "${vars[$i]}=${vals[$i]}"
      i=$((i + 1))
    done
    exec "$@"
  )
}

cmd_secrets() {
  local sub="${1:-status}"
  [ $# -gt 0 ] && shift
  case "$sub" in
    status) secrets_status ;;
    get) secrets_get "$@" ;;
    run) secrets_run "$@" ;;
    *) say "usage: studio secrets status | get NAME [--show] | run [--only VAR[,VAR...]] -- COMMAND..." >&2; return 2 ;;
  esac
}
