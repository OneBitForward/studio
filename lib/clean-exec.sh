#!/usr/bin/env bash
# clean-exec.sh MODE CMD...: run CMD with an allowlisted environment, everything else removed.
# An allowlist (not a list of names to unset) so variables the caller happens to have (GH_TOKEN,
# cloud keys, other agents' settings) never reach the concierge or the tmux server.
#   concierge  what claude and the telegram plugin need, plus the bot token
#   tmux       what the tmux server and `studio channel _session` need (studio settings, the
#              session bus for the Linux keyring); no tokens
# Bash 3.2 compatible.
set -u
mode="${1:-}"
[ $# -ge 2 ] || { printf 'usage: clean-exec.sh concierge|tmux CMD...\n' >&2; exit 2; }
shift

keep() {
  case "$1" in
    PATH | HOME | USER | LOGNAME | SHELL | LANG | TERM | TMPDIR | LC_*) return 0 ;;
  esac
  case "$mode" in
    concierge)
      case "$1" in
        TELEGRAM_STATE_DIR | TELEGRAM_ACCESS_MODE | TELEGRAM_BOT_TOKEN | CLAUDE_CONFIG_DIR | \
          CLAUDE_CODE_DISABLE_AUTO_MEMORY | ENABLE_CLAUDEAI_MCP_SERVERS) return 0 ;;
      esac
      ;;
    tmux)
      case "$1" in
        STUDIO_* | XDG_RUNTIME_DIR | DBUS_SESSION_BUS_ADDRESS) return 0 ;;
      esac
      ;;
    *)
      printf 'clean-exec.sh: unknown mode %s\n' "$mode" >&2
      exit 2
      ;;
  esac
  return 1
}

# Validate the mode before touching the environment.
keep PATH
for v in $(compgen -e); do
  keep "$v" && continue
  unset "$v" 2>/dev/null || { printf 'clean-exec.sh: cannot remove %s from the environment\n' "$v" >&2; exit 2; }
done
exec "$@"
