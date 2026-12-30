#!/usr/bin/env bash
# clean-exec.sh MODE CMD...: exec CMD under `/usr/bin/env -i` with only explicitly listed variables
# (and only values of a safe shape). Nothing else survives: no caller variables (GH_TOKEN, cloud
# keys), no exported shell functions. No secret is ever passed this way, so no secret is in argv;
# the bot token is added afterwards by `studio secrets run` in the `_claude` step.
#   tmux     the tmux server and its panes
#   session  `studio channel _claude`: studio settings to find the config and the secret store,
#            plus the telegram and Claude settings for the concierge
#   director `studio _director_token`: the token-holding sender of ask and notify (its Director
#            settings come from the settings file, not from the caller)
#   login    `studio channel login`: claude auth login and the one interactive first-run session.
#            The caller sets PATH with the system directories first, so the browser opens with
#            /usr/bin/open (or the desktop's opener), never a terminal app's shim; BROWSER, API keys
#            and studio settings do not pass.
#   product-lead  a Product Lead session's pane (`studio product start`, lib/product-lead.js): the base set, the
#            studio settings the Product Lead's studio commands need, the keyring variables and
#            CLAUDE_CONFIG_DIR (dropped when it is inside STUDIO_STATE_DIR: the concierge's login), plus
#            STUDIO_AGENT=1, STUDIO_PRODUCT_LEAD_REMOTE=1 (only when it is exactly 1: a session started with
#            Remote Control), STUDIO_PRODUCT_LEAD_PRODUCT (a product name only) and CLAUDE_CODE_SHELL
#            (/bin/zsh, or /bin/bash without it). No API keys or provider switches, no tokens, no SSH
#            agent, no GIT_*, npm or NODE_OPTIONS, no TMUX: a pane inherits the tmux server's
#            environment, so it is scrubbed here.
# Bash 3.2 compatible.
set -u
mode="${1:-}"
[ $# -ge 2 ] || { printf 'usage: clean-exec.sh tmux|session|director|login|product-lead CMD...\n' >&2; exit 2; }
shift

BASE="PATH HOME USER LOGNAME SHELL TMPDIR"
LOCALE="LANG LC_ALL LC_CTYPE LC_MESSAGES LC_COLLATE LC_NUMERIC LC_TIME LC_MONETARY"
STUDIO="STUDIO_CONFIG_FILE STUDIO_STATE_DIR STUDIO_SECRETS_MAP STUDIO_OS STUDIO_BIN_DIRS STUDIO_CLAUDE_HOME STUDIO_TEST_MODE STUDIO_CHANNEL_DEV_CHECKOUT STUDIO_CHANNEL_MAX_TICKS"
KEYRING="XDG_RUNTIME_DIR DBUS_SESSION_BUS_ADDRESS"
CONCIERGE="TELEGRAM_STATE_DIR TELEGRAM_ACCESS_MODE CLAUDE_CONFIG_DIR CLAUDE_CODE_DISABLE_AUTO_MEMORY ENABLE_CLAUDEAI_MCP_SERVERS"
# STUDIO_TELEGRAM_API_BASE is honoured only with the fixed test token and a loopback URL (lib/notify.js).
# The Director chat, channel and quiet hours are NOT passed: the token step reads them from the settings
# file itself (lib/director.sh director_token_step), so a caller cannot choose where a message goes.
DIRECTOR="STUDIO_TELEGRAM_API_BASE"
# The names that locate the desktop session (the same list as the Console's opener environment).
# Keep in step with PANE_STUDIO in lib/product-lead.js (a test compares them).
PRODUCT_LEAD="STUDIO_CONFIG_FILE STUDIO_STATE_DIR STUDIO_CHECKOUTS_DIR STUDIO_SECRETS_MAP STUDIO_CLAUDE_HOME STUDIO_OS STUDIO_TEST_MODE CLAUDE_CONFIG_DIR"
DESKTOP="DISPLAY WAYLAND_DISPLAY XAUTHORITY XDG_CURRENT_DESKTOP XDG_SESSION_TYPE XDG_DATA_DIRS XDG_CONFIG_DIRS XDG_CONFIG_HOME XDG_DATA_HOME DESKTOP_SESSION KDE_FULL_SESSION GNOME_DESKTOP_SESSION_ID WSL_DISTRO_NAME WSL_INTEROP"
case "$mode" in
  tmux) NAMES="$BASE $STUDIO $KEYRING" ;;
  director) NAMES="$BASE $STUDIO $KEYRING $DIRECTOR" ;;
  session) NAMES="$BASE $STUDIO $KEYRING $CONCIERGE" ;;
  login) NAMES="$BASE $KEYRING $CONCIERGE $DESKTOP" ;;
  product-lead) NAMES="$BASE $PRODUCT_LEAD $KEYRING" ;;
  *) printf 'clean-exec.sh: unknown mode %s\n' "$mode" >&2; exit 2 ;;
esac

pairs=()
add() {
  local name="$1" val
  eval "[ -n \"\${$name+x}\" ]" || return 0
  eval "val=\"\${$name}\""
  case "$val" in *[[:cntrl:]]*) return 0 ;; esac
  [ "${#val}" -le 4096 ] || return 0
  if [ "$mode" = product-lead ] && [ "$name" = CLAUDE_CONFIG_DIR ]; then
    case "${STUDIO_STATE_DIR:-}" in "") return 0 ;; esac
    case "${val%/}/" in "${STUDIO_STATE_DIR%/}/"*) return 0 ;; esac
  fi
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
[ "$mode" = login ] && add_word COLORTERM
if [ "$mode" = product-lead ]; then
  pairs+=("STUDIO_AGENT=1")
  # A session started with Remote Control (lib/product-lead.js paneEnv): only the exact value 1 passes.
  [ "${STUDIO_PRODUCT_LEAD_REMOTE:-}" = 1 ] && pairs+=("STUDIO_PRODUCT_LEAD_REMOTE=1")
  # The session's product (lib/product-lead.js paneEnv): only a product name passes (studio product research reads it).
  case "${STUDIO_PRODUCT_LEAD_PRODUCT:-}" in
    "" | *[!a-z0-9-]* | -* | *- | *--*) ;;
    *) [ "${#STUDIO_PRODUCT_LEAD_PRODUCT}" -le 32 ] && pairs+=("STUDIO_PRODUCT_LEAD_PRODUCT=$STUDIO_PRODUCT_LEAD_PRODUCT") ;;
  esac
  # Pin the shell Claude Code's Bash tool runs commands in (CLAUDE_CODE_SHELL, a bash or zsh path in Claude
  # Code 2.1.352): the Product Lead's checks guard reads commands the way bash and zsh read them.
  if [ -x /bin/zsh ]; then pairs+=("CLAUDE_CODE_SHELL=/bin/zsh"); else pairs+=("CLAUDE_CODE_SHELL=/bin/bash"); fi
fi
exec /usr/bin/env -i ${pairs[@]+"${pairs[@]}"} "$@"
