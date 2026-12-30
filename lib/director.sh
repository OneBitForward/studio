# shellcheck shell=bash
# studio ask | answer | questions | notify: the Director channel commands.
# Sourced by bin/studio. Needs REPO, say, have, config_effective, secrets_run. Bash 3.2 compatible.
# The work is done by lib/director-cli.js; this file passes settings to it as environment variables
# and runs the sender under `studio secrets run` only when a message is ready to go out.

# state_dir: STUDIO_STATE_DIR with ~/ expanded.
state_dir() {
  local v
  v="$(config_effective STUDIO_STATE_DIR)"
  # shellcheck disable=SC2088 # a literal "~/" prefix is what we expand
  case "$v" in "~/"*) v="$HOME/${v#\~/}" ;; esac
  printf '%s' "$v"
}

# state_dir_safe: the state dir appears in permission rules, plists and units, so keep its characters plain.
state_dir_safe() {
  local d
  d="$(state_dir)"
  case "$d" in
    /*) ;;
    *) say "STUDIO_STATE_DIR must be an absolute path (got: $d)" >&2; return 1 ;;
  esac
  case "$d" in
    *[!A-Za-z0-9_./+@:-]*) say "STUDIO_STATE_DIR may only contain letters, digits and _ . / + @ : - (got: $d)" >&2; return 1 ;;
  esac
}

# director_exec ARGS...: run the director CLI with settings in its environment and no bot token.
director_exec() {
  have node || { say "node is required: brew install node" >&2; return 1; }
  (
    # secrets_run strips OP_SERVICE_ACCOUNT_TOKEN itself; it may need it as a fallback source.
    unset TELEGRAM_BOT_TOKEN
    [ "${DIRECTOR_WITH_TOKEN:-0}" = 1 ] || unset OP_SERVICE_ACCOUNT_TOKEN
    STUDIO_STATE_DIR="$(state_dir)"
    export STUDIO_STATE_DIR
    if [ "${DIRECTOR_WITH_TOKEN:-0}" != 1 ]; then
      STUDIO_DIRECTOR_TELEGRAM_ID="$(config_effective STUDIO_DIRECTOR_TELEGRAM_ID)"
      STUDIO_QUIET_HOURS="$(config_effective STUDIO_QUIET_HOURS)"
      STUDIO_TIMEZONE="$(config_effective STUDIO_TIMEZONE)"
      STUDIO_CHANNEL="$(config_effective STUDIO_CHANNEL)"
      # ask --action spend --amount ...: the default currency, and the product list (STUDIO_REPOS) for --product.
      STUDIO_CURRENCY="$(config_effective STUDIO_CURRENCY)"
      STUDIO_REPOS="$(config_effective STUDIO_REPOS)"
      export STUDIO_DIRECTOR_TELEGRAM_ID STUDIO_QUIET_HOURS STUDIO_TIMEZONE STUDIO_CHANNEL STUDIO_CURRENCY STUDIO_REPOS
    fi
    if [ "${DIRECTOR_WITH_TOKEN:-0}" = 1 ]; then
      # The token-holding step starts from an empty environment with only listed variables, so
      # NODE_OPTIONS, NODE_EXTRA_CA_CERTS, proxy variables and the like from the caller never reach
      # the process that holds the token. "--" keeps message text such as --dry-run out of bin/studio's
      # own option parsing.
      exec "$REPO/lib/clean-exec.sh" director "$REPO/bin/studio" _director_token -- "$@"
    else
      # studio answer: no NODE_OPTIONS from the caller (a --require could change what the Director's command does).
      if [ "${DIRECTOR_CLEAN_NODE:-0}" = 1 ]; then exec env -u NODE_OPTIONS node "$REPO/lib/director-cli.js" "$@"; fi
      exec node "$REPO/lib/director-cli.js" "$@"
    fi
  )
}

# dir_real_path PATH: PATH with its directory resolved (no symlinks in the directory part).
dir_real_path() {
  local d
  d="$(cd "$(dirname "$1")" 2>/dev/null && pwd -P)" || return 1
  printf '%s/%s' "$d" "$(basename "$1")"
}

# account_home: the real home directory of the current account, from the system, never from $HOME
# (the caller controls that). Prints nothing when it cannot be determined.
account_home() {
  local me h=""
  me="$(id -un 2>/dev/null)" || return 0
  if os_is_macos; then
    h="$(dscl . -read "/Users/$me" NFSHomeDirectory 2>/dev/null | awk '/^NFSHomeDirectory:/ { print $2; exit }')"
  else
    h="$(getent passwd "$me" 2>/dev/null | cut -d: -f6)"
  fi
  case "$h" in /*) printf '%s' "$h" ;; esac
}

# director_recorded_config: the config path recorded in the installed supervisor unit, if any. The unit
# is read only from the account's real home; if that cannot be found, nothing is trusted.
director_recorded_config() {
  local home svc
  home="$(account_home)"
  [ -n "$home" ] || return 0
  if os_is_macos; then
    svc="$home/Library/LaunchAgents/$CHANNEL_LABEL.plist"
    [ -f "$svc" ] || return 0
    sed -n 's|.*<key>STUDIO_CONFIG_FILE</key><string>\(.*\)</string>.*|\1|p' "$svc" | head -n 1
  else
    svc="$home/.config/systemd/user/$CHANNEL_UNIT"
    [ -f "$svc" ] || return 0
    sed -n 's/^Environment=STUDIO_CONFIG_FILE=//p' "$svc" | head -n 1
  fi
}

# director_pinned: true when the token step runs with the harness's own settings file (or the one the
# installed supervisor records), its own secrets map and the state directory those settings name. The
# caller's environment cannot redirect where the real bot token goes. Tests are the one exception, and
# only with the fixed fake token: see STUDIO_PIN_RELAXED in lib/notify.js.
director_pinned() {
  local cfg rec want got
  cfg="$(dir_real_path "$CONFIG_FILE")" || return 1
  if [ "$cfg" != "$(dir_real_path "$REPO/machine.local.env")" ]; then
    rec="$(director_recorded_config)"
    [ -n "$rec" ] && [ "$cfg" = "$(dir_real_path "$rec")" ] || return 1
  fi
  [ "$(dir_real_path "$SECRETS_MAP")" = "$(dir_real_path "$REPO/config/secrets.map")" ] || return 1
  want="$(config_file_value STUDIO_STATE_DIR)"
  [ -n "$want" ] || want="$(schema_field STUDIO_STATE_DIR 3)"
  # shellcheck disable=SC2088
  case "$want" in "~/"*) want="$HOME/${want#\~/}" ;; esac
  got="$(state_dir)"
  [ "$got" = "$want" ]
}

# director_token_step -- ARGS...: `studio _director_token`, run only by director_exec through
# lib/clean-exec.sh. Adds the bot token (never in argv) and runs the sender.
director_token_step() {
  [ "${1:-}" = "--" ] && shift
  [ -z "${STUDIO_TEST_MODE:-}" ] || { say "refusing: STUDIO_TEST_MODE is set; the bot token is not read" >&2; return 6; }
  have node || { say "node is required: brew install node" >&2; return 1; }
  unset STUDIO_PIN_RELAXED
  if ! director_pinned; then
    # Only a test (loopback API override) may use other settings. It never touches the secret store:
    # director-cli.js runs with the fixed fake token, and lib/notify.js refuses anything else.
    # Anything else is refused before the secret is read.
    if [ -z "${STUDIO_TELEGRAM_API_BASE:-}" ]; then
      say "refusing: the settings file, secrets map or state directory is not the harness's own; the bot token is not read" >&2
      return 6
    fi
    export STUDIO_PIN_RELAXED=1
  fi
  # Where the message goes comes from the settings file only: this step starts from an empty
  # environment (clean-exec.sh), so nothing inherited from the caller can pick the chat or the channel.
  STUDIO_DIRECTOR_TELEGRAM_ID="$(config_effective STUDIO_DIRECTOR_TELEGRAM_ID)"
  STUDIO_QUIET_HOURS="$(config_effective STUDIO_QUIET_HOURS)"
  STUDIO_TIMEZONE="$(config_effective STUDIO_TIMEZONE)"
  STUDIO_CHANNEL="$(config_effective STUDIO_CHANNEL)"
  export STUDIO_DIRECTOR_TELEGRAM_ID STUDIO_QUIET_HOURS STUDIO_TIMEZONE STUDIO_CHANNEL
  if [ "${STUDIO_PIN_RELAXED:-}" = 1 ]; then exec node "$REPO/lib/director-cli.js" "$@"; fi
  secrets_run --only TELEGRAM_BOT_TOKEN -- node "$REPO/lib/director-cli.js" "$@"
}

# director_send ARGS...: first without the token (validation, dedup, quiet hours, queueing);
# exit 10 means the message is ready, so run again with the token from `studio secrets run`.
director_send() {
  local rc=0
  director_exec "$@" || rc=$?
  [ "$rc" = 10 ] || return "$rc"
  # Test mode never touches the real token (tests use a fake one through the stub secret store).
  if [ -n "${STUDIO_TEST_MODE:-}" ]; then
    say "STUDIO_TEST_MODE is set: the bot token is not read; the message stays queued" >&2
    return 6
  fi
  rc=0
  DIRECTOR_WITH_TOKEN=1 director_exec "$@" || rc=$?
  if [ "$rc" = 10 ]; then
    say "TELEGRAM_BOT_TOKEN is empty; the message stays queued" >&2
    return 6
  fi
  return "$rc"
}

cmd_ask() {
  local ref rc=0
  ref="$(director_exec ask "$@")" || return $?
  printf '%s\n' "$ref"
  # The ref is the result. The ping goes to stderr so callers can capture the ref alone.
  director_send notify-question "$ref" >&2 || rc=$?
  case "$rc" in
    0 | 4 | 5) ;;
    3) say "note: $ref recorded; the Director was not pinged (channel not configured)" >&2 ;;
    7) say "note: $ref recorded; the Director was not pinged (project message limit reached; it shows in the dashboard)" >&2 ;;
    *) say "note: $ref recorded; the ping is queued and will be retried by the channel supervisor" >&2 ;;
  esac
  return 0
}

cmd_answer() { DIRECTOR_CLEAN_NODE=1 director_exec answer "$@"; }

# questions withdraw: the Director's command, so no NODE_OPTIONS from the caller (as for answer).
cmd_questions() { DIRECTOR_CLEAN_NODE=1 director_exec questions "$@"; }

# notify --retry: after fixing the cause of a rejected bot (see doctor), clear the channel-broken mark,
# give parked messages a fresh start and send what is due.
cmd_notify() {
  if [ "${1:-}" = "--retry" ] && [ "$#" = 1 ]; then director_send flush --retry; else director_send notify "$@"; fi
}
