#!/usr/bin/env bash
# clean-exec.sh MODE CMD...: exec CMD under `/usr/bin/env -i` with only explicitly listed variables
# (and only values of a safe shape). Nothing else survives: no caller variables (GH_TOKEN, cloud
# keys), no exported shell functions. No secret is ever passed this way, so no secret is in argv;
# the bot token is added afterwards by `studio secrets run` in the `_claude` step.
#   tmux     the tmux server and its panes
#   session  `studio channel _claude`: studio settings to find the config and the secret store,
#            plus the telegram and Claude settings for the concierge
# Bash 3.2 compatible.
set -u
mode="${1:-}"
[ $# -ge 2 ] || { printf 'usage: clean-exec.sh tmux|session CMD...\n' >&2; exit 2; }
shift

BASE="PATH HOME USER LOGNAME SHELL TMPDIR"
LOCALE="LANG LC_ALL LC_CTYPE LC_MESSAGES LC_COLLATE LC_NUMERIC LC_TIME LC_MONETARY"
STUDIO="STUDIO_CONFIG_FILE STUDIO_STATE_DIR STUDIO_SECRETS_MAP STUDIO_OS STUDIO_BIN_DIRS STUDIO_CLAUDE_HOME STUDIO_TEST_MODE STUDIO_CHANNEL_DEV_CHECKOUT STUDIO_CHANNEL_MAX_TICKS"
KEYRING="XDG_RUNTIME_DIR DBUS_SESSION_BUS_ADDRESS"
CONCIERGE="TELEGRAM_STATE_DIR TELEGRAM_ACCESS_MODE CLAUDE_CONFIG_DIR CLAUDE_CODE_DISABLE_AUTO_MEMORY ENABLE_CLAUDEAI_MCP_SERVERS"
case "$mode" in
  tmux) NAMES="$BASE $STUDIO $KEYRING" ;;
  session) NAMES="$BASE $STUDIO $KEYRING $CONCIERGE" ;;
  *) printf 'clean-exec.sh: unknown mode %s\n' "$mode" >&2; exit 2 ;;
esac

pairs=()
add() {
  local name="$1" val
  eval "[ -n \"\${$name+x}\" ]" || return 0
  eval "val=\"\${$name}\""
  case "$val" in *[[:cntrl:]]*) return 0 ;; esac
  [ "${#val}" -le 4096 ] || return 0
  pairs+=("$name=$val")
}
# Locale and terminal names: short, plain values only.
add_word() {
  local name="$1" val
  eval "[ -n \"\${$name+x}\" ]" || return 0
  eval "val=\"\${$name}\""
  case "$val" in "" | *[!A-Za-z0-9_.@+-]*) return 0 ;; esac
  [ "${#val}" -le 64 ] || return 0
  pairs+=("$name=$val")
}
for n in $NAMES; do add "$n"; done
for n in $LOCALE TERM; do add_word "$n"; done
exec /usr/bin/env -i ${pairs[@]+"${pairs[@]}"} "$@"
