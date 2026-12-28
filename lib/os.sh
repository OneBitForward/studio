# shellcheck shell=bash
# OS layer: one place for macOS and Linux differences (Windows runs through WSL2, which is Linux).
# Sourced by bin/studio. Needs say, have. Bash 3.2 compatible.
# STUDIO_OS=macos|linux overrides detection (tests).

# os_name: print macos or linux.
os_name() {
  case "${STUDIO_OS:-}" in
    macos | linux) printf '%s' "$STUDIO_OS"; return 0 ;;
  esac
  case "$(uname -s 2>/dev/null)" in
    Darwin) printf 'macos' ;;
    *) printf 'linux' ;;
  esac
}

os_is_macos() { [ "$(os_name)" = macos ]; }

# os_is_wsl: true on Linux running inside WSL.
os_is_wsl() {
  [ "$(os_name)" = linux ] || return 1
  [ -n "${WSL_DISTRO_NAME:-}" ] && return 0
  grep -qi microsoft /proc/version 2>/dev/null
}

# os_brew_install_hint FORMULA [CASK]: the install command that fits this OS (casks exist on macOS only).
os_brew_install_hint() {
  if os_is_macos && [ -n "${2:-}" ]; then
    printf 'brew install --cask %s' "$2"
  else
    printf 'brew install %s' "$1"
  fi
}

# os_file_mode FILE: octal permission bits, for BSD and GNU stat.
# GNU stat accepts -f with another meaning, so the output is checked, not just the exit code.
os_file_mode() {
  local m flag first=-c second=-f
  os_is_macos && { first=-f; second=-c; }
  for flag in "$first" "$second"; do
    if [ "$flag" = -f ]; then m="$(stat -f '%Lp' "$1" 2>/dev/null)"; else m="$(stat -c '%a' "$1" 2>/dev/null)"; fi
    case "$m" in "" | *[!0-7]*) continue ;; esac
    printf '%s\n' "$m"
    return 0
  done
  return 1
}

# os_listeners PORT: print the local address of every TCP listener on PORT, one per line.
# Uses lsof when present, else ss. Returns 1 when neither exists, the tool fails,
# or no listener is found (the caller cannot tell "safe" from "not inspected").
os_listeners() {
  local port="$1" raw out
  if have lsof; then
    raw="$(lsof -nP -iTCP:"$port" -sTCP:LISTEN 2>/dev/null)" || return 1
    out="$(printf '%s\n' "$raw" | awk 'NR>1 {print $9}')"
  elif have ss; then
    raw="$(ss -ltn 2>/dev/null)" || return 1
    out="$(printf '%s\n' "$raw" | awk -v p=":$port" 'NR>1 && substr($4, length($4) - length(p) + 1) == p {print $4}')"
  else
    return 1
  fi
  [ -n "$out" ] || return 1
  printf '%s\n' "$out"
}

# os_cli_install_hint NAME: how bootstrap installs the claude or codex CLI on this OS.
os_cli_install_hint() {
  if os_is_macos; then
    printf 'brew install --cask %s' "$1"
    return
  fi
  case "$1" in
    claude-code) printf 'npm install -g @anthropic-ai/claude-code' ;;
    codex) printf 'npm install -g @openai/codex' ;;
  esac
}

# os_tailscale_cli: print the Tailscale CLI path, or nothing when it is not installed.
os_tailscale_cli() {
  if have tailscale; then
    printf 'tailscale'
  elif os_is_macos && [ -x /Applications/Tailscale.app/Contents/MacOS/Tailscale ]; then
    printf '/Applications/Tailscale.app/Contents/MacOS/Tailscale'
  fi
}
