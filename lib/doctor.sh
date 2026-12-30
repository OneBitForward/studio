# shellcheck shell=bash
# studio doctor: read-only health check. Each check is recorded once and rendered as text or JSON.
# Sourced by bin/studio. Needs REPO, CONFIG_FILE, CLAUDE_HOME, OLLAMA_HOME, IMPORT_LINE, say, have, claude_settings_file and
# the helpers from os.sh, config.sh, secrets.sh. Never prints secret values. Bash 3.2 compatible.
#
# Record (one tab-separated line): status id group title detail fix manual
#   status: pass | warn | fail | info     group: machine agents local-models secrets channel github settings costs
#   manual: true when only the human can do the step.

DOCTOR_FILE=""

# rec STATUS ID GROUP TITLE DETAIL FIX MANUAL
rec() {
  local f s out="" sep=""
  for f in "$@"; do
    s="${f//$'\n'/ }"
    s="${s//$'\t'/ }"
    out="$out$sep$s"
    sep=$'\t'
  done
  printf '%s\n' "$out" >>"$DOCTOR_FILE"
}

# pass ID GROUP TITLE [DETAIL]
pass() { rec pass "$1" "$2" "$3" "${4:-}" "" false; }
# warn|fail ID GROUP TITLE FIX [MANUAL] [DETAIL]
warn() { rec warn "$1" "$2" "$3" "${6:-}" "$4" "${5:-false}"; }
fail() { rec fail "$1" "$2" "$3" "${6:-}" "$4" "${5:-false}"; }
# info ID GROUP TITLE [DETAIL] [FIX] [MANUAL]
info() { rec info "$1" "$2" "$3" "${4:-}" "${5:-}" "${6:-false}"; }
# pointer STATUS ID GROUP TITLE MANUAL HREF CHECKED_AT DETAILS: a summary that points at results kept
# elsewhere (a managed repository's own checks). It has no fix; DETAILS is the command that shows them
# and HREF the Console page. JSON: kind "pointer", href, checkedAt, details.
pointer() { rec "$1" "$2" "$3" "$4" "" "" "$5" pointer "$6" "$7" "$8"; }

# check_cmd ID GROUP CMD FIX
check_cmd() {
  if have "$3"; then pass "$1" "$2" "$3 on PATH"; else fail "$1" "$2" "$3 not on PATH" "$4"; fi
}

# slug TEXT: lowercase kebab-case for ids.
slug() { printf '%s' "$1" | tr '[:upper:]' '[:lower:]' | sed -e 's/[^a-z0-9]\{1,\}/-/g' -e 's/^-//' -e 's/-$//'; }

doctor_ollama() {
  if ! ollama_up; then
    fail ollama-reachable local-models "Ollama not reachable on 127.0.0.1:11434" "brew services start ollama"
    return
  fi
  pass ollama-reachable local-models "Ollama reachable on 127.0.0.1:11434"
  local bad
  if bad="$(os_listeners 11434)"; then
    bad="$(printf '%s\n' "$bad" | grep -v -e '^$' -e '^127\.0\.0\.1:' -e '^\[::1\]:' -e '^localhost:' || true)"
    if [ -n "$bad" ]; then
      fail ollama-loopback local-models "Ollama listens beyond loopback ($(printf '%s' "$bad" | tr '\n' ' '))" "unset OLLAMA_HOST or set it to 127.0.0.1:11434, then restart Ollama"
    else
      pass ollama-loopback local-models "Ollama listens on loopback only"
    fi
  else
    warn ollama-loopback local-models "could not inspect listeners on 11434 (lsof or ss missing, failed, or found none)" "install lsof or iproute2, then run doctor again"
  fi
}

doctor_ollama_cloud() {
  # Only server.json counts: an env var in this shell does not reach a brew service.
  local cfg="$OLLAMA_HOME/server.json"
  if [ -f "$cfg" ] && ! have jq; then
    warn ollama-cloud local-models "cannot read $cfg without jq" "brew install jq"
  elif [ -f "$cfg" ] && [ "$(jq -r '.disable_ollama_cloud // false' "$cfg" 2>/dev/null)" = true ]; then
    pass ollama-cloud local-models "Ollama cloud disabled (server.json)"
  elif [ "${OLLAMA_NO_CLOUD:-}" = 1 ] || [ "${OLLAMA_NO_CLOUD:-}" = true ]; then
    warn ollama-cloud local-models "OLLAMA_NO_CLOUD is set in this shell only; it does not reach the brew service" "bin/studio update (writes server.json)"
  else
    warn ollama-cloud local-models "Ollama cloud not confirmed disabled" "bin/studio update (writes server.json)"
  fi
}

doctor_models() {
  if [ -n "${STUDIO_SKIP_MODELS:-}" ]; then
    info models-skipped local-models "models skipped (STUDIO_SKIP_MODELS is set)"
    return
  fi
  if ! ollama_up; then
    warn models-check local-models "model check skipped, Ollama is not running" "start Ollama first"
    return
  fi
  local installed m
  installed="$(ollama list 2>/dev/null | awk 'NR>1 {print $1}')"
  while IFS= read -r m; do
    if printf '%s\n' "$installed" | grep -qxF "$m"; then
      pass "model-$(slug "$m")" local-models "model $m installed"
    else
      fail "model-$(slug "$m")" local-models "model $m missing" "bin/studio update"
    fi
  done < <(manifest_models; printf '%s\n' "$DERIVED_MODEL")
}

doctor_links() {
  local sub f dest bad=0
  for sub in agents output-styles; do
    for f in "$REPO/claude/$sub"/*.md; do
      [ -f "$f" ] || continue
      dest="$CLAUDE_HOME/$sub/$(basename "$f")"
      if [ ! -L "$dest" ] || [ "$(readlink "$dest")" != "$f" ]; then
        bad=1
        fail "claude-link-$(slug "$sub-$(basename "$f" .md)")" agents "Claude config not linked: $dest" "bin/studio link"
      fi
    done
  done
  # Every skill folder in claude/skills is linked as a whole (studio link).
  for f in "$REPO/claude/skills"/*; do
    [ -f "$f/SKILL.md" ] || continue
    dest="$CLAUDE_HOME/skills/$(basename "$f")"
    if [ ! -L "$dest" ] || [ "$(readlink "$dest")" != "$f" ]; then
      bad=1
      fail "claude-link-$(slug "skills-$(basename "$f")")" agents "Claude skill not linked: $dest" "bin/studio link"
    fi
  done
  # A link to an agent or skill under its name from before the roles were renamed (bin/studio STALE_LINKS).
  local rel
  for rel in $STALE_LINKS; do
    if stale_link "$rel"; then
      bad=1
      warn "claude-link-stale-$(slug "$rel")" agents "Old Claude link left from before the roles were renamed: $CLAUDE_HOME/$rel" "bin/studio link"
    fi
  done
  dest="$CLAUDE_HOME/STUDIO.md"
  if [ ! -L "$dest" ] || [ "$(readlink "$dest")" != "$REPO/claude/STUDIO.md" ]; then
    bad=1
    fail claude-link-studio-md agents "Claude config not linked: $dest" "bin/studio link"
  fi
  if ! grep -qxF "$IMPORT_LINE" "$CLAUDE_HOME/CLAUDE.md" 2>/dev/null; then
    bad=1
    fail claude-md-import agents "CLAUDE.md does not import STUDIO.md" "bin/studio link"
  fi
  [ "$bad" = 0 ] && pass claude-config-linked agents "Claude config linked into this repo"
  return 0
}

# doctor_token_shape: a stored service-account token that is far too short was truncated on entry.
doctor_token_shape() {
  [ "$(secrets_backend)" = 1password-service-account ] || return 0
  local tok
  tok="$(op_token 2>/dev/null)" || return 0
  [ -n "$tok" ] || return 0
  if [ "${#tok}" -lt 200 ]; then
    local fix detail
    detail="The stored token looks truncated (interactive 'security ... -w' prompts cut input at 128 characters)."
    if os_is_macos; then
      # shellcheck disable=SC2016 # the command is printed for the user, not expanded
      fix='printf '"'"'add-generic-password -U -s studio-op-service-account -a %s -w %s\n'"'"' "$USER" "$(pbpaste)" | security -i; pbcopy </dev/null'
      detail="$detail Copy this command and paste it into a terminal without pressing Enter. Then copy the token from 1Password and press Enter. The token goes through stdin, not the command line, and the clipboard is cleared afterwards."
    else
      fix='secret-tool store --label=studio-op-service-account service studio-op-service-account'
      detail="$detail Run this command, paste the token at the prompt and press Enter. The token is read from stdin."
    fi
    fail op-token-shape secrets "1Password service-account token is too short" "$fix" true "$detail"
  else
    pass op-token-shape secrets "1Password service-account token has a plausible length"
  fi
  tok=""
}

doctor_secrets() {
  local backend
  backend="$(secrets_backend)"
  if [ "$backend" = 1password-service-account ]; then
    if have op; then
      pass op-cli secrets "1Password CLI present"
    else
      warn op-cli secrets "1Password CLI (op) not on PATH" "$(os_brew_install_hint 1password-cli 1password-cli)"
    fi
  fi
  if [ "$backend" = keychain ] || have op; then
    case "$(secrets_state)" in
      ready) pass secrets-backend secrets "secrets backend $backend ready" ;;
      no-store-tool) warn secrets-backend secrets "OS secret store tool $(secret_store_tool) not found" "$(secret_store_missing_msg)" ;;
      no-token) warn secrets-backend secrets "no 1Password service-account token found" "store one in the OS secret store under $OP_TOKEN_ITEM (studio secrets status)" true ;;
      rejected) fail secrets-backend secrets "1Password rejected the service-account token" "store a valid token under $OP_TOKEN_ITEM (studio secrets status)" true ;;
      no-op) warn secrets-backend secrets "1Password CLI (op) not on PATH" "$(os_brew_install_hint 1password-cli 1password-cli)" ;;
    esac
  fi
  doctor_token_shape
  if [ "$(config_effective STUDIO_CHANNEL)" = telegram ]; then
    if secrets_fetch telegram-bot-token >/dev/null 2>&1; then
      pass telegram-bot-token secrets "telegram-bot-token readable through $backend"
    else
      warn telegram-bot-token secrets "telegram-bot-token not readable through $backend" \
        "create an item named telegram-bot-token with a credential field in the $(config_effective STUDIO_OP_VAULT) vault (keychain backend: item studio-telegram-bot-token)" true \
        "The Telegram channel needs the bot token. Only its presence is checked; the value is never shown."
    fi
  fi
}

doctor_config() {
  local bad reviewer line key
  bad="$(config_invalid)"
  if [ -n "$bad" ]; then
    while IFS= read -r line; do
      key="${line%%=*}"
      fail "setting-invalid-$(slug "$key")" settings "invalid setting $line" "bin/studio config set KEY VALUE"
    done <<EOF_BAD
$bad
EOF_BAD
  else
    pass settings-valid settings "settings valid"
  fi
  reviewer="$(config_effective STUDIO_REVIEWER)"
  info reviewer agents "reviewer: $reviewer"
  case "$reviewer" in codex | both) check_cmd reviewer-cli-codex agents codex "$(os_cli_install_hint codex)" ;; esac
  case "$reviewer" in claude | both) check_cmd reviewer-cli-claude agents claude "$(os_cli_install_hint claude-code)" ;; esac
}

# doctor_logins: read-only login checks. `claude auth status` and `codex login status` exit non-zero when logged out.
doctor_logins() {
  if have claude; then
    if claude auth status >/dev/null 2>&1; then
      pass claude-login agents "Claude Code logged in" "" 
    else
      warn claude-login agents "Claude Code not logged in" "run: claude auth login" true "Login is done by you, in a browser."
    fi
  else
    info claude-login agents "Claude Code login not checked (claude not installed)" "" "" true
  fi
  if have codex; then
    if codex login status >/dev/null 2>&1; then
      pass codex-login agents "Codex logged in"
    else
      warn codex-login agents "Codex not logged in" "run: codex login" true "Login is done by you, in a browser."
    fi
  else
    info codex-login agents "Codex login not checked (codex not installed)" "" "" true
  fi
}

doctor_channel() {
  [ "$(config_effective STUDIO_CHANNEL)" = telegram ] || { info channel-disabled channel "channel is off (STUDIO_CHANNEL=none)"; return 0; }
  if [ -n "$(config_effective STUDIO_DIRECTOR_TELEGRAM_ID)" ]; then
    pass director-telegram-id channel "STUDIO_DIRECTOR_TELEGRAM_ID is set"
  else
    warn director-telegram-id channel "STUDIO_DIRECTOR_TELEGRAM_ID is not set" \
      "bin/studio config set STUDIO_DIRECTOR_TELEGRAM_ID <your numeric Telegram user ID>" true \
      "The harness needs your numeric Telegram user ID to know who may command it."
  fi
  if have bun; then
    pass bun channel "bun on PATH"
  else
    warn bun channel "bun not on PATH" "brew install bun" false "The Telegram channel plugin runs on bun."
  fi
  local p real=""
  for p in $(type -ap tmux 2>/dev/null); do
    case "$p" in *cmux*) ;; *) real="$p"; break ;; esac
  done
  if [ -n "$real" ]; then
    pass tmux channel "tmux on PATH"
  else
    warn tmux channel "tmux not on PATH (a cmux shim does not count)" "brew install tmux" false "Long-running sessions need a real tmux."
  fi
  doctor_channel_runtime
}

# doctor_mode_ok PATH MAX: true when PATH grants nothing beyond MAX (octal, e.g. 700 or 600).
doctor_mode_ok() {
  local m
  m="$(os_file_mode "$1" 2>/dev/null)" || return 1
  [ $((8#$m & ~8#$2 & 8#777)) -eq 0 ]
}

# doctor_channel_runtime: plugin, state files, access policy, no plaintext token, service, session.
doctor_channel_runtime() {
  channel_paths
  local envs id bad="" f n tmuxbin prot st
  if os_is_macos; then
    if prot="$(channel_protected_folder)"; then
      warn checkout-location channel "the studio checkout is inside $prot, where the channel service cannot run" \
        "move the checkout out of $prot (for example to ~/work), then run bin/studio channel install" true \
        "$CHANNEL_PROTECTED_WHY channel install refuses to install from there."
    else
      pass checkout-location channel "the studio checkout is outside the folders macOS protects from background services"
    fi
  fi
  if real_bin claude >/dev/null && [ -d "$CH_CLAUDE_CONFIG" ]; then
    if channel_plugin_installed; then
      pass channel-plugin channel "Telegram channel plugin installed for the concierge"
    else
      warn channel-plugin channel "Telegram channel plugin not installed for the concierge" "bin/studio channel install" false \
        "The concierge has its own Claude config directory ($CH_CLAUDE_CONFIG) holding only this plugin."
    fi
    # API-key variables unset: the result must show a claude.ai subscription login, nothing else.
    if channel_subscription_ok; then
      pass channel-login channel "concierge signed in with your Claude subscription"
    else
      fail channel-login channel "concierge is not signed in with a Claude subscription" "bin/studio channel login" true \
        "The concierge uses its own config directory, so it needs its own sign-in to your Claude subscription (done once, in a browser). An API key or another provider is refused: spend stays inside the subscription. The session refuses to start without it."
    fi
  fi

  if [ -d "$CH_CLAUDE_CONFIG" ] && [ -d "$CH_CONCIERGE" ]; then
    if channel_onboarded; then
      pass channel-first-run channel "the concierge's first-run screens and folder trust are done"
    else
      fail channel-first-run channel "the concierge's first run is not done ($CH_ONBOARD_MISSING)" "bin/studio channel login" true \
        "A new concierge config shows a theme picker, security notes and a folder trust prompt, and a session waiting there never reads Telegram. channel login runs that first session once at your terminal, where you answer them; the channel refuses to start until then. The harness never answers the trust prompt for you."
    fi
  fi

  envs="$(channel_env_files)"
  if [ -n "$envs" ]; then
    fail channel-no-env-file channel "plaintext bot token file found: $(printf '%s' "$envs" | tr '\n' ' ')" \
      "delete the file, then rotate the bot token with BotFather and update telegram-bot-token in 1Password" true \
      "The token must come only from studio secrets run. Never use /telegram:configure."
  else
    pass channel-no-env-file channel "no plaintext bot token file"
  fi

  if [ ! -d "$CH_STATE" ]; then
    warn channel-state channel "channel state not set up ($CH_STATE)" "bin/studio channel install"
    return 0
  fi
  for f in "$CH_STATE" "$CH_DIRECTOR" "$CH_TELEGRAM" "$CH_CONCIERGE" "$CH_REPLIES" "$CH_RUNDIR" "$CH_CLAUDE_CONFIG"; do
    if [ -L "$f" ]; then bad="$bad $f(symlink)"; continue; fi
    [ -d "$f" ] || continue
    doctor_mode_ok "$f" 700 || bad="$bad $f"
  done
  for f in "$CH_DIRECTOR"/*.jsonl "$CH_DIRECTOR/sent.json" "$CH_TELEGRAM/access.json" "$CH_SETTINGS"; do
    [ -e "$f" ] || continue
    doctor_mode_ok "$f" 600 || bad="$bad $f"
  done
  if [ -n "$bad" ]; then
    fail channel-state channel "channel state readable by others:$bad" "chmod 700 on the directories and 600 on the files, or run bin/studio channel install"
  else
    pass channel-state channel "channel state is private (700/600)"
  fi

  id="$(config_effective STUDIO_DIRECTOR_TELEGRAM_ID)"
  f="$CH_TELEGRAM/access.json"
  if [ ! -f "$f" ]; then
    warn channel-access channel "access.json missing" "bin/studio channel install"
  elif ! have jq; then
    warn channel-access channel "cannot check access.json without jq" "brew install jq"
  elif channel_access_valid "$f" "$id"; then
    if [ -w "$f" ]; then
      warn channel-access channel "access.json is writable" "chmod 400 $f"
    else
      pass channel-access channel "access.json allows only the Director, no groups"
    fi
  else
    fail channel-access channel "access.json is not exactly: allowlist, the current Director ID, no groups, no pairing" "bin/studio channel install" false \
      "The channel refuses to start, and the supervisor stops the concierge, until access.json matches STUDIO_DIRECTOR_TELEGRAM_ID."
  fi

  if [ -f "$CH_SETTINGS" ] && have jq; then
    local hookcmd hooknode
    hookcmd="$(jq -r '.hooks.PreToolUse[0].hooks[0].command // empty' "$CH_SETTINGS" 2>/dev/null)"
    hooknode="${hookcmd#\'}"
    hooknode="${hooknode%%\'*}"
    if channel_settings_match "$id"; then
      pass channel-settings channel "concierge settings are exactly what install generated"
    else
      fail channel-settings channel "concierge settings differ from what install generated" "bin/studio channel install" false \
        "The settings are compared byte for byte with what install generates from its record (node path, Director ID). Any change (hooks disabled, another matcher, more allow rules, another permission mode) stops the concierge."
    fi
    if channel_concierge_md_match; then
      pass channel-instructions channel "concierge CLAUDE.md is exactly channel/concierge.md"
    else
      fail channel-instructions channel "concierge CLAUDE.md differs from channel/concierge.md" "bin/studio channel install" false \
        "The concierge's instructions are compared byte for byte with the reviewed channel/concierge.md, and a symlink is refused. Any difference stops the concierge."
    fi
    if channel_no_mcp; then
      pass channel-mcp channel "the concierge loads no MCP servers"
    else
      fail channel-mcp channel "the concierge would load MCP servers" "remove mcpServers from $CH_CLAUDE_CONFIG/.claude.json and any $CH_CONCIERGE/.mcp.json" false \
        "The concierge may only use the Telegram plugin. An MCP server in its config or working directory would give it tools the hook was not designed for, so the channel refuses to start."
    fi
    if channel_hook_works "$id"; then
      pass channel-hook channel "concierge tool hook blocks a reply with files and allows a plain reply"
    else
      fail channel-hook channel "concierge tool hook does not work" "bin/studio channel install" false \
        "The hook blocks file uploads and every other tool in the concierge. The channel refuses to start while it fails."
    fi
    case "$hooknode" in
      */.nvm/* | */nvm/versions/*)
        warn channel-hook-node channel "the concierge hook uses an nvm node ($hooknode)" "brew install node, then bin/studio channel install" false \
          "Switching or removing that nvm version breaks the hook, and the channel then refuses to start. A Homebrew node path does not change." ;;
    esac
  fi

  local ob
  if have jq && ob="$(director_exec outbox-status 2>/dev/null)"; then
    local queued parked brk urgentq cap total limit refu stale
    queued="$(printf '%s' "$ob" | jq -r '.queued' 2>/dev/null)"
    parked="$(printf '%s' "$ob" | jq -r '.parked' 2>/dev/null)"
    brk="$(printf '%s' "$ob" | jq -r '.broken.status // empty' 2>/dev/null)"
    urgentq="$(printf '%s' "$ob" | jq -r '.byClass.urgent' 2>/dev/null)"
    cap="$(printf '%s' "$ob" | jq -r '.capsFull | map(select(. == "urgent sends")) | length' 2>/dev/null)"
    total="$(printf '%s' "$ob" | jq -r '.total' 2>/dev/null)"
    limit="$(printf '%s' "$ob" | jq -r '.limit' 2>/dev/null)"
    refu="$(printf '%s' "$ob" | jq -r '.refusedLastHour.urgent' 2>/dev/null)"
    stale="$(printf '%s' "$ob" | jq -r '.oldestUrgentSeconds' 2>/dev/null)"
    case "$brk" in
      401) warn channel-telegram-auth channel "Telegram rejects the bot token" \
        "replace TELEGRAM_BOT_TOKEN in the secret store (BotFather: /token), then run: bin/studio notify --retry" false \
        "Telegram answered 401 to a send, so the token is wrong or revoked. Direct sends are queued instead; the channel retries with backoff, and any successful send clears this." ;;
      403) warn channel-telegram-auth channel "the Director has blocked the bot" \
        "open the bot chat in Telegram and press Start (unblock it), then run: bin/studio notify --retry" false \
        "Telegram answered 403 to a send, so it will not deliver to this chat. Direct sends are queued instead; the channel retries with backoff, and any successful send clears this." ;;
    esac
    if [ "${urgentq:-0}" -gt 0 ] 2>/dev/null && [ "${cap:-0}" -gt 0 ] 2>/dev/null; then
      warn channel-urgent-waiting channel "$urgentq urgent Director message(s) are waiting behind the hourly send limit" \
        "wait for the next hour; if this keeps happening, find the project that is sending too many blockers (studio questions --open)" false \
        "At most 20 blockers and approvals are sent an hour across all projects, so a flood cannot be used against the channel. They stay queued and go out when the hour turns."
    fi
    if [ "${stale:-0}" -gt 1800 ] 2>/dev/null; then
      warn channel-urgent-stale channel "a blocker or approval has been waiting $((stale / 60)) minutes to be sent" \
        "run bin/studio doctor for the cause (rejected bot, hourly limit, no token), fix it, then run: bin/studio notify --retry" false \
        "Blockers and approvals should go out at once. One waiting more than 30 minutes means the channel is not delivering."
    fi
    if [ "${limit:-0}" -gt 0 ] 2>/dev/null && [ $((${total:-0} * 100)) -gt $((limit * 80)) ] 2>/dev/null; then
      warn channel-outbox-full channel "the Director outbox is above 80% ($total of $limit messages)" \
        "find out why messages are not being delivered (bin/studio channel logs), fix it, then run: bin/studio notify --retry" false \
        "When the outbox is full, new routine messages are refused with an error."
    fi
    if [ "${refu:-0}" -gt 0 ] 2>/dev/null; then
      warn channel-urgent-refused channel "$refu urgent Director message(s) were refused in the last hour" \
        "check the outbox and the hourly limits above; the questions are still in studio questions --open" false \
        "A refused message is not sent, but a question it was about is still recorded and shown in the dashboard."
    fi
    if [ "${parked:-0}" -gt 0 ] 2>/dev/null; then
      warn channel-outbox channel "$parked Director message(s) could not be sent and are parked" \
        "check bin/studio channel logs, fix the cause, then run: bin/studio notify --retry" false \
        "A message is parked after repeated send failures, so it is not retried forever."
    elif [ "${queued:-0}" -gt 0 ] 2>/dev/null; then
      info channel-outbox channel "$queued Director message(s) queued (quiet hours or retry)"
    fi
  fi

  if [ -f "$CH_SERVICE_FILE" ]; then
    if [ "${STUDIO_CHANNEL_DEV_CHECKOUT:-}" = 1 ]; then
      warn channel-checkout channel "channel checkout check skipped (STUDIO_CHANNEL_DEV_CHECKOUT=1)" "unset STUDIO_CHANNEL_DEV_CHECKOUT" false \
        "This override is for development only. The supervisor ignores it outside tests."
    elif channel_checkout_clean; then
      pass channel-checkout channel "the channel runs the merged main it last fetched"
    else
      fail channel-checkout channel "the channel will not run from this checkout: HEAD is not origin/main as last fetched, or there are local changes" "cd $REPO && git switch main && bin/studio update" false \
        "The concierge runs the code in this checkout, so it only runs the merged main it last fetched. channel start and the supervisor refuse until HEAD equals origin/main with no local changes."
    fi
  fi

  if [ ! -f "$CH_SERVICE_FILE" ]; then
    warn channel-service channel "channel service not installed" "bin/studio channel install"
  elif st="$(channel_service_last_exit)" && [ -n "$st" ]; then
    # shellcheck disable=SC2034 # read by channel_status (lib/channel.sh) to print the service log
    CHANNEL_SERVICE_EXIT="$st"
    warn channel-service channel "channel service keeps failing (last exit status $st)" \
      "read the service log (bin/studio channel status shows its end), fix the cause, then run bin/studio channel start" false \
      "The service is loaded but its last run exited with status $st and it is not running. Status 126 with \"Operation not permitted\" in the log means macOS blocks the service from reading the checkout: move it out of Documents, Desktop, Downloads or iCloud Drive (for example to ~/work), then run bin/studio channel install and bin/studio channel start."
  elif channel_service_loaded; then
    pass channel-service channel "channel service loaded"
  else
    warn channel-service channel "channel service installed but not running" "bin/studio channel start"
  fi
  if ! os_is_macos && have loginctl; then
    if [ "$(loginctl show-user "${USER:-$(id -un)}" --property=Linger --value 2>/dev/null)" = yes ]; then
      pass channel-linger channel "user services keep running after logout (linger)"
    else
      warn channel-linger channel "user services stop when you log out" "sudo loginctl enable-linger \$USER" true
    fi
  fi

  if tmuxbin="$(real_bin tmux)"; then
    if channel_tmux "$tmuxbin" has-session -t "=$CHANNEL_SESSION" 2>/dev/null; then
      pass channel-session channel "concierge session running"
      doctor_channel_listening "$tmuxbin"
    else
      warn channel-session channel "concierge session not running" "bin/studio channel start (then bin/studio channel logs)"
    fi
  fi
  doctor_channel_denied "$tmuxbin"

  if have jq && n="$(director_exec questions --open --json 2>/dev/null | jq 'length' 2>/dev/null)" && [ -n "$n" ]; then
    info director-open-questions channel "open questions for the Director: $n"
  fi
}

# doctor_channel_listening TMUX: a running session is not necessarily listening. The screen is read
# now (a first-run or trust prompt); the plugin's process is what the supervisor last found
# (channel/health, rewritten on every change).
doctor_channel_listening() {
  local screen health=""
  screen="$(channel_screen_state "$(channel_capture "$1")")"
  if [ -f "$CH_RUNDIR/health" ] && [ ! -L "$CH_RUNDIR/health" ]; then health="$(head -n 1 "$CH_RUNDIR/health" 2>/dev/null)"; fi
  if [ "$screen" = prompt ] || [ "$health" = prompt ]; then
    warn channel-listening channel "the concierge is waiting at a first-run or folder-trust screen and is not listening" \
      "bin/studio channel stop, then bin/studio channel login (answer every prompt), then bin/studio channel start" true \
      "A fresh concierge config shows a theme picker, security notes and a folder trust prompt. channel login runs them once at your terminal; until then messages are not read."
  elif [ "$health" = not-listening ]; then
    warn channel-listening channel "the concierge session runs but the Telegram plugin's process does not, so it is not listening" \
      "bin/studio channel logs (the concierge screen shows why), then bin/studio channel stop and bin/studio channel start" false \
      "The supervisor looks for the plugin's server (a bun process) under the session a minute after it starts."
  elif [ "$health" = ok ]; then
    pass channel-listening channel "the concierge is listening (Telegram plugin running)"
  fi
}

# doctor_channel_denied TMUX: tool calls the concierge's permission rules refused, on its screen now
# or logged by the supervisor since the session last started. A denied Write means an answer was
# not recorded.
doctor_channel_denied() {
  local tools="" screen logged=""
  if [ -n "${1:-}" ] && channel_tmux "$1" has-session -t "=$CHANNEL_SESSION" 2>/dev/null; then
    screen="$(channel_screen_state "$(channel_capture "$1")")"
    case "$screen" in denied:*) tools="${screen#denied:}" ;; esac
  fi
  if [ -f "$CH_LOG" ] && [ ! -L "$CH_LOG" ]; then
    logged="$(awk '/ starting concierge session$/ { t = "" } / concierge tool call denied by its permission rules: / { s = $0; sub(/.*permission rules: /, "", s); sub(/ .*/, "", s); t = s } END { print t }' "$CH_LOG" 2>/dev/null)"
    case "$logged" in *[!A-Za-z0-9_,]*) logged="" ;; esac
  fi
  [ -n "$tools" ] || tools="$logged"
  [ -n "$tools" ] || return 0
  warn channel-denied channel "the concierge's permission rules refused: $tools" \
    "bin/studio update, then bin/studio channel install and bin/studio channel start; if it happens again, send bin/studio channel logs to the harness maintainers" false \
    "Claude Code refused a tool call the concierge needs (for Write: an answer was not recorded). The settings are generated by channel install; an older install allowed Write with a rule Claude Code does not apply to the Write tool."
}

# doctor_github: repository in the current directory, when it is a GitHub repo and gh is logged in.
doctor_github() {
  have gh && gh auth status >/dev/null 2>&1 || return 0
  local view nwo vis branch rules
  if ! have jq; then
    info repo-visibility github "GitHub repository not checked (jq missing)"
    return 0
  fi
  view="$(gh repo view --json nameWithOwner,visibility,defaultBranchRef 2>/dev/null \
    | jq -r '[.nameWithOwner, .visibility, .defaultBranchRef.name] | @tsv' 2>/dev/null)" || view=""
  [ -n "$view" ] || return 0
  nwo="$(printf '%s' "$view" | cut -f1)"
  vis="$(printf '%s' "$view" | cut -f2 | tr '[:upper:]' '[:lower:]')"
  branch="$(printf '%s' "$view" | cut -f3)"
  info repo-visibility github "repository $nwo is $vis"
  case "$branch" in
    "" | *[!A-Za-z0-9._/-]*) info branch-required-checks github "could not check required status checks (unusual default branch name)"; return 0 ;;
  esac
  # Required checks can come from a ruleset or from classic branch protection; either counts.
  local rn="" cn=""
  if rules="$(gh api "repos/$nwo/rules/branches/$branch" 2>/dev/null)"; then
    rn="$(printf '%s' "$rules" | jq '[.[] | select(.type == "required_status_checks") | (.parameters.required_status_checks // []) | length] | add // 0' 2>/dev/null)" || rn=""
  fi
  if [ "${rn:-0}" -gt 0 ] 2>/dev/null; then
    pass branch-required-checks github "default branch $branch requires status checks"
    return 0
  fi
  # 404 (no classic protection) and 403 are normal here, so errors only mean "no answer".
  if rules="$(gh api "repos/$nwo/branches/$branch/protection/required_status_checks" 2>/dev/null)"; then
    cn="$(printf '%s' "$rules" | jq '[(.contexts // [] | length), (.checks // [] | length)] | max' 2>/dev/null)" || cn=""
  fi
  if [ "${cn:-0}" -gt 0 ] 2>/dev/null; then
    pass branch-required-checks github "default branch $branch requires status checks (branch protection)"
  elif [ -n "$rn" ]; then
    warn branch-required-checks github "default branch $branch does not require a status check" \
      "a repository admin adds the test check as required in the branch ruleset for $branch" true \
      "Pull requests can be merged without CI passing."
  else
    info branch-required-checks github "could not check required status checks"
  fi
}

# pmset_value KEY: the number on the `pmset -g` line that starts with KEY (macOS). A suffix such as
# "(sleep prevented by caffeinate)" is dropped: a temporary assertion does not change the setting.
pmset_value() {
  pmset -g 2>/dev/null | awk -v k="$1" '$1 == k && $2 ~ /^[0-9]+$/ {print $2; exit}'
}

# doctor_machine_sleep: an always-on studio must not sleep when idle.
doctor_machine_sleep() {
  local t="machine does not sleep when idle"
  if os_is_macos && have pmset; then
    local s d
    s="$(pmset_value sleep)"
    d="$(pmset_value disksleep)"
    if [ "$s" = 0 ] && [ "$d" = 0 ]; then
      pass machine-sleep machine "$t"
    else
      warn machine-sleep machine "machine may sleep when idle (sleep ${s:-unknown}, disksleep ${d:-unknown})" \
        "sudo pmset -a sleep 0 disksleep 0" true \
        "A sleeping machine stops the dashboard, the channel and the agents. Run the command yourself; studio never runs sudo. A temporary caffeinate does not count."
    fi
  elif os_is_macos || os_is_wsl || ! have systemctl; then
    info machine-sleep machine "sleep settings not checked on this system"
  else
    local t1 t2
    t1="$(systemctl is-enabled sleep.target 2>/dev/null || true)"
    t2="$(systemctl is-enabled suspend.target 2>/dev/null || true)"
    if [ "$t1" = masked ] && [ "$t2" = masked ]; then
      pass machine-sleep machine "$t"
    else
      info machine-sleep machine "sleep and suspend are not masked" \
        "If this machine is meant to run all the time, mask them so it never sleeps." \
        "sudo systemctl mask sleep.target suspend.target hibernate.target hybrid-sleep.target" true
    fi
  fi
}

# doctor_machine_power: restart by itself after a power failure (macOS).
doctor_machine_power() {
  if ! { os_is_macos && have pmset; }; then
    info machine-power machine "restart after power failure not checked on this system"
    return 0
  fi
  local a
  a="$(pmset_value autorestart)"
  case "$a" in
    1) pass machine-power machine "machine restarts after a power failure" ;;
    0) warn machine-power machine "machine stays off after a power failure" "sudo pmset -a autorestart 1" true \
      "After an outage the studio stays down until someone presses the power button. Run the command yourself; studio never runs sudo." ;;
    *) info machine-power machine "restart after power failure is not reported by this machine" ;;
  esac
}

# doctor_network: outbound HTTPS to the services the harness itself needs. Fixed URLs only.
# STUDIO_SKIP_NETWORK_CHECK=1 skips it (tests, offline CI).
doctor_network() {
  if [ "${STUDIO_SKIP_NETWORK_CHECK:-}" = 1 ]; then
    info network-online machine "network check skipped (STUDIO_SKIP_NETWORK_CHECK=1)"
    return 0
  fi
  if ! have curl; then
    info network-online machine "network not checked: curl is not installed"
    return 0
  fi
  local failed="" u h
  for u in https://api.github.com/zen https://api.telegram.org/; do
    h="${u#https://}"
    h="${h%%/*}"
    curl -q --proto '=https' --connect-timeout 3 --max-time 5 --silent --output /dev/null "$u" >/dev/null 2>&1 || failed="$failed${failed:+, }$h"
  done
  if [ -z "$failed" ]; then
    pass network-online machine "outbound HTTPS works (api.github.com, api.telegram.org)"
  else
    warn network-online machine "cannot reach $failed over HTTPS" "check this machine's internet connection, DNS and firewall" false \
      "The studio needs GitHub and Telegram to review pull requests and reach the Director."
  fi
}

# doctor_agent_web_tools: agents browse only through the duckduckgo and fetch MCP servers.
# Only exact, known start commands count as pinned; anything else is reported as not verifiable.
doctor_agent_web_tools() {
  local f out
  local files=()
  for f in "$HOME/.claude.json" "$HOME/.claude/settings.json"; do
    [ -f "$f" ] && files+=("$f")
  done
  if [ "${#files[@]}" -eq 0 ]; then
    info agent-web-tools agents "no Claude Code settings found, so web tools not checked"
    return 0
  fi
  if ! have node; then
    info agent-web-tools agents "web tools not checked: node is not installed"
    return 0
  fi
  out="$(node "$REPO/lib/agent-web-tools.js" "${files[@]}" 2>/dev/null)" || {
    info agent-web-tools agents "web tools not checked: could not read the settings"
    return 0
  }
  if [ "$(printf '%s\n' "$out" | sed -n 's/^files //p')" = 0 ]; then
    info agent-web-tools agents "no readable Claude Code settings, so web tools not checked"
    return 0
  fi
  local missing="" unpinned="" unverified="" n
  for n in duckduckgo fetch; do
    if ! printf '%s\n' "$out" | grep -qx "has $n"; then
      missing="$missing${missing:+, }$n"
    elif printf '%s\n' "$out" | grep -qx "state $n unverified"; then
      unverified="$unverified${unverified:+, }$n"
    elif printf '%s\n' "$out" | grep -qx "state $n unpinned"; then
      unpinned="$unpinned${unpinned:+, }$n"
    elif ! printf '%s\n' "$out" | grep -qx "state $n pinned"; then
      unverified="$unverified${unverified:+, }$n"
    fi
  done
  if [ -n "$missing" ]; then
    warn agent-web-tools agents "web tool servers missing from Claude Code: $missing" \
      "add the $missing MCP server(s) with claude mcp add --scope user" false \
      "Agents browse the web only through the duckduckgo and fetch MCP servers."
  elif [ -n "$unverified" ]; then
    warn agent-web-tools agents "could not verify how $unverified is started" \
      "start each server with uvx name==x.y.z or npx name@x.y.z and nothing else (no env, cwd or extra settings)" false \
      "Only those exact forms can be checked. Other launchers, extra flags, URLs, remote servers, and any env, cwd or extra settings on the entry are not verified."
  elif [ -n "$unpinned" ]; then
    warn agent-web-tools agents "web tool servers run an unpinned package: $unpinned" \
      "pin the package to an exact version (name@x.y.z for npx, name==x.y.z for uvx)" false \
      "An unpinned runner downloads whatever is newest each time it starts."
  else
    pass agent-web-tools agents "duckduckgo and fetch MCP servers are configured and pinned"
  fi
}

# doctor_costs: a warning when an active recurring cost renews within 14 days or its renewal day has passed (lib/costs.js
# doctor-line, read-only); information otherwise. Never a FAIL and never "needs you": the Director decides what to do.
doctor_costs() {
  if ! have node; then
    info cost-renewals costs "costs not checked: node is not installed"
    return 0
  fi
  local line st title detail fix
  line="$(STUDIO_STATE_DIR="$(state_dir)" env -u NODE_OPTIONS node "$REPO/lib/costs.js" doctor-line 2>/dev/null)" || {
    info cost-renewals costs "costs not checked: the cost ledger could not be read"
    return 0
  }
  IFS="$(printf '\t')" read -r st title detail fix <<EOF_COSTS
$line
EOF_COSTS
  case "$st" in
    warn) warn cost-renewals costs "$title" "$fix" false "$detail" ;;
    *) info cost-renewals costs "${title:-costs not checked}" "$detail" ;;
  esac
}

# doctor_web_guidance: the pinned Modern Web Guidance skill is linked, its cached package matches the sha512 in
# config/agent-tools.json, and no upstream auto-updating install sits next to it. Read-only (lib/web-guidance.js check).
doctor_web_guidance() {
  if ! have node; then
    info web-guidance agents "Modern Web Guidance not checked: node is not installed"
    return 0
  fi
  local out st title fix manual detail
  out="$(STUDIO_STATE_DIR="$(state_dir)" env -u NODE_OPTIONS node "$REPO/lib/web-guidance.js" check "$CLAUDE_HOME" 2>/dev/null)" || {
    warn web-guidance agents "Modern Web Guidance could not be checked" "bin/studio web-guidance fetch"
    return 0
  }
  st="$(printf '%s\n' "$out" | sed -n 's/^status //p')"
  title="$(printf '%s\n' "$out" | sed -n 's/^title //p')"
  fix="$(printf '%s\n' "$out" | sed -n 's/^fix //p')"
  manual="$(printf '%s\n' "$out" | sed -n 's/^manual //p')"
  detail="$(printf '%s\n' "$out" | sed -n 's/^detail //p')"
  [ "$manual" = true ] || manual=false
  case "$st" in
    pass) pass web-guidance agents "$title" "$detail" ;;
    warn) warn web-guidance agents "$title" "$fix" "$manual" "$detail" ;;
    fail) fail web-guidance agents "$title" "$fix" "$manual" "$detail" ;;
    *) warn web-guidance agents "Modern Web Guidance could not be checked" "bin/studio web-guidance fetch" ;;
  esac
}

# doctor_claude_deny_rules: every harness-managed deny rule (config/claude-permissions.json) is in
# permissions.deny of the Claude settings. Read-only (lib/claude-permissions.js check).
doctor_claude_deny_rules() {
  if ! have node; then
    info claude-deny-rules agents "harness deny rules not checked: node is not installed"
    return 0
  fi
  local out status title fix manual detail
  out="$(env -u NODE_OPTIONS node "$REPO/lib/claude-permissions.js" check "$(claude_settings_file)" 2>/dev/null)" || {
    fail claude-deny-rules agents "harness deny rules could not be checked" "bin/studio link"
    return 0
  }
  status="$(printf '%s\n' "$out" | sed -n 's/^status //p')"
  title="$(printf '%s\n' "$out" | sed -n 's/^title //p')"
  fix="$(printf '%s\n' "$out" | sed -n 's/^fix //p')"
  manual="$(printf '%s\n' "$out" | sed -n 's/^manual //p')"
  detail="$(printf '%s\n' "$out" | sed -n 's/^detail //p')"
  [ "$manual" = true ] || manual=false
  case "$status" in
    pass) pass claude-deny-rules agents "$title" "$detail" ;;
    *) fail claude-deny-rules agents "${title:-harness deny rules could not be checked}" "${fix:-bin/studio link}" "$manual" "$detail" ;;
  esac
}

# doctor_product_lead_sandbox: Claude Code's sandbox can start here (studio product start refuses otherwise), and the
# Claude Code version is the one the Product Lead's sandbox settings were verified with (information when not).
# Read-only (lib/product-lead.js sandbox-doctor).
doctor_product_lead_sandbox() {
  if ! have node; then
    info product-lead-sandbox agents "Product Lead sandbox not checked: node is not installed"
    return 0
  fi
  local out status title fix detail
  out="$(env -u NODE_OPTIONS node "$REPO/lib/product-lead.js" sandbox-doctor 2>/dev/null)" || {
    warn product-lead-sandbox agents "Product Lead sandbox could not be checked" "bin/studio doctor"
    return 0
  }
  status="$(printf '%s\n' "$out" | sed -n 's/^status //p')"
  title="$(printf '%s\n' "$out" | sed -n 's/^title //p')"
  fix="$(printf '%s\n' "$out" | sed -n 's/^fix //p')"
  detail="$(printf '%s\n' "$out" | sed -n 's/^detail //p')"
  case "$status" in
    pass) pass product-lead-sandbox agents "$title" "$detail" ;;
    info) info product-lead-sandbox agents "$title" "$detail" "$fix" ;;
    *) warn product-lead-sandbox agents "${title:-Product Lead sandbox could not be checked}" "$fix" false "$detail" ;;
  esac
}

# doctor_product_lead_state: the Product Lead sessions' folder is <state>/product-lead, or <state>/planner while only
# that one exists (lib/product-lead-hook.js leadRoot). With both, the new one wins, so a <state>/product-lead that
# appeared on its own would silently start every session's checks guard baseline and audit afresh.
doctor_product_lead_state() {
  local st
  st="$(state_dir)"
  { [ -e "$st/planner" ] || [ -L "$st/planner" ]; } || return 0
  { [ -e "$st/product-lead" ] || [ -L "$st/product-lead" ]; } || return 0
  warn product-lead-state agents "Two Product Lead folders in the state folder: $st/planner (from before the rename) and $st/product-lead; only product-lead is used" \
    "stop the Product Lead sessions, check that you made $st/product-lead, then keep one folder (move each session folder you keep from planner into product-lead)"
}

# doctor_fonttools: fonttools (pyftsubset) prepares the design system's fonts. Needed only on a machine that
# prepares them, so missing is a warning.
doctor_fonttools() {
  if have pyftsubset; then
    pass fonttools machine "fonttools (pyftsubset) on PATH" "The design system's font preparation checks the exact version it needs."
  else
    warn fonttools machine "fonttools not on PATH (needed only to prepare design system fonts)" "brew install fonttools" false \
      "Only a machine that re-subsets the design system's fonts needs it; the Console and CI do not."
  fi
}

# doctor_turbo_telemetry: Turborepo sends anonymous usage telemetry unless it is switched off. Only a machine
# that has turbo on PATH is asked; the answer is information (never a warning or failure), and nothing is
# shown when it is already off.
doctor_turbo_telemetry() {
  have turbo || return 0
  local out pid i=0 text=""
  out="$(mktemp "${TMPDIR:-/tmp}/studio-turbo.XXXXXX")" || return 0
  # Run from / (no project turbo.json is read), with turbo's own update check off, and give up after 5 seconds
  # (macOS has no timeout command). Any failure stays silent.
  (cd / && TURBO_NO_UPDATE_NOTIFIER=1 turbo telemetry status </dev/null >"$out" 2>&1) &
  pid=$!
  while kill -0 "$pid" 2>/dev/null && [ "$i" -lt 50 ]; do
    sleep 0.1
    i=$((i + 1))
  done
  if kill -0 "$pid" 2>/dev/null; then
    kill "$pid" 2>/dev/null
    wait "$pid" 2>/dev/null
  else
    wait "$pid" 2>/dev/null && text="$(head -c 2000 "$out")"
  fi
  rm -f "$out"
  if printf '%s\n' "$text" | grep -Eiq 'status:[[:space:]]*enabled'; then
    info turbo-telemetry machine "Turborepo telemetry is enabled" "Turborepo sends anonymous usage data unless it is turned off." "turbo telemetry disable" true
  fi
}

doctor_machine_autologin() {
  os_is_macos && have defaults || return 0
  if defaults read /Library/Preferences/com.apple.loginwindow autoLoginUser >/dev/null 2>&1; then
    info auto-login machine "automatic login is on" "Studio services start after login, and automatic login makes that happen after a reboot." "" true
  else
    info auto-login machine "automatic login is off" "Studio services only start after someone logs in. After a reboot the studio stays down until then." \
      "if this machine should recover alone after a reboot, enable automatic login in System Settings" true
  fi
}

# doctor_checkout: the dashboard and the channel service run from this checkout, so it should be
# a clean main that `bin/studio update` keeps current.
doctor_checkout() {
  have git || return 0
  local branch dirty
  branch="$(git -C "$REPO" rev-parse --abbrev-ref HEAD 2>/dev/null)" || return 0
  dirty="$(git -C "$REPO" status --porcelain --untracked-files=no 2>/dev/null)"
  if [ "$branch" = main ] && [ -z "$dirty" ]; then
    pass harness-checkout machine "harness checkout is a clean main"
  else
    warn harness-checkout machine "harness checkout is on ${branch:-unknown}$([ -n "$dirty" ] && printf ' with local changes')" \
      "cd $REPO && git switch main && bin/studio update" false \
      "The dashboard and the channel service run the code in this checkout. On another branch or with local changes they run code that has not been reviewed and merged. Develop in a separate worktree."
  fi
}

# doctor_harness_deps: the harness's npm packages (the YAML parser of the pin check) match package-lock.json
# by name and version, and the running Node meets package.json engines.
doctor_harness_deps() {
  [ -f "$REPO/package-lock.json" ] && have node || return 0
  local out
  if out="$(node "$REPO/lib/harness-deps.js" "$REPO" 2>&1)"; then
    pass harness-deps machine "harness dependencies installed from the lockfile" "$out"
  else
    fail harness-deps machine "harness dependencies do not match the lockfile" "cd $REPO && npm ci" false \
      "The pinned-actions check parses workflows with the packages in package-lock.json, installed with npm ci (exact versions, integrity hashes checked at install, install scripts off). This check compares package names and versions, not file contents. Found: $out"
  fi
  if out="$(node "$REPO/lib/harness-deps.js" --node "$REPO" 2>&1)"; then
    pass node-version machine "$out"
  else
    warn node-version machine "$out" "brew upgrade node" false \
      "The harness is tested on the Node versions in package.json engines; an older Node may fail in ways the tests do not cover."
  fi
}

# doctor_test_overrides: test-only switches must never come from machine.local.env.
doctor_test_overrides() {
  [ -f "$CONFIG_FILE" ] || return 0
  local found="" k
  for k in $TEST_ONLY_VARS; do
    # Set by the file itself (bin/studio saw it appear while sourcing), or written in it anywhere.
    case " ${TEST_ONLY_IGNORED:-} " in
      *" $k "*) found="$found$k "; continue ;;
    esac
    grep -qE "(^|[[:space:];&|])(export[[:space:]]+)?$k=" "$CONFIG_FILE" 2>/dev/null && found="$found$k "
  done
  if [ -n "$found" ]; then
    fail test-overrides machine "test-only settings in $(basename "$CONFIG_FILE"): $found" "remove those lines from $CONFIG_FILE" false \
      "These switches exist only for the test suite. In the settings file they would weaken the channel's checks, so studio ignores them there."
  fi
}

# doctor_timezone: an unknown STUDIO_TIMEZONE falls back to the system zone for quiet hours.
doctor_timezone() {
  local tz
  tz="$(config_effective STUDIO_TIMEZONE)"
  [ -n "$tz" ] && have node || return 0
  if ! config_timezone_known "$tz"; then
    warn timezone machine "STUDIO_TIMEZONE '$tz' is not a time zone this machine knows; quiet hours use the system time zone" \
      "bin/studio config set STUDIO_TIMEZONE Europe/Bucharest (an IANA name)" false \
      "Quiet hours still apply, in the system time zone, until the setting is fixed."
  fi
}

# doctor_studio_on_path: `studio` on PATH runs this checkout (real paths compared).
doctor_studio_on_path() {
  local p real
  p="$(studio_on_path)"
  if [ -z "$p" ]; then
    warn studio-on-path machine "the studio command is not on PATH" "bin/studio link" false \
      "studio link puts a link to this checkout's bin/studio in Homebrew's bin (or ~/.local/bin), so you can type studio instead of bin/studio."
  elif ! real="$(resolve_link "$p")"; then
    warn studio-on-path machine "the studio command on PATH ($p) is a broken link" "bin/studio link" false \
      "It points to a checkout that was moved or removed. studio link points it at this checkout."
  elif [ "$real" = "$REPO/bin/studio" ]; then
    pass studio-on-path machine "the studio command on PATH runs this checkout"
  elif is_studio_script "$real" && repo_is_worktree; then
    # A worktree holds unmerged work: the command should keep running the checkout it runs.
    pass studio-on-path machine "the studio command on PATH runs $(dirname "$(dirname "$real")"), not this worktree (as it should)"
  elif is_studio_script "$real"; then
    warn studio-on-path machine "the studio command on PATH runs another checkout ($(dirname "$(dirname "$real")"))" "bin/studio link --force-cli" false \
      "Typing studio runs that other checkout, not this one. If this checkout is the machine's, run bin/studio link --force-cli here to point the command at it."
  else
    warn studio-on-path machine "the studio command on PATH ($p) is not OneBit Studio" "remove $p, then bin/studio link" false
  fi
}

# doctor_studio_command_settings: the studio command on PATH must run the checkout that holds the machine settings
# file (machine.local.env), or every studio typed at a terminal, and every service and hook that calls it, runs
# without the machine's settings (a worktree has none).
doctor_studio_command_settings() {
  local p real co
  p="$(studio_on_path)"
  [ -n "$p" ] && real="$(resolve_link "$p")" && is_studio_script "$real" || return 0
  co="$(dirname "$(dirname "$real")")"
  if [ -f "$co/machine.local.env" ]; then
    pass studio-command-settings machine "the studio command runs the checkout that holds the machine settings file"
  elif [ -f "$REPO/machine.local.env" ] && [ "$co" != "$REPO" ]; then
    warn studio-command-settings machine "the studio command runs $co, which has no machine settings file; this checkout ($REPO) holds it" "bin/studio link --force-cli" false \
      "Typing studio runs that checkout without your settings. Run the fix from $REPO to point the command back here."
  else
    warn studio-command-settings machine "the studio command runs $co, which has no machine settings file (machine.local.env)" "studio link --force-cli, from the checkout that holds machine.local.env" false \
      "Typing studio runs without the machine's settings."
  fi
}

# doctor_console_remote: remote access over Tailscale (lib/console-remote.js doctor, which reads only
# `tailscale status --json` and `tailscale serve status --json`). On: the node's whole serve config must be
# exactly the Console's one handler; listed
# devices that are gone or changed, are warnings. Off: nothing may forward to the Console's port.
doctor_console_remote() {
  if ! have node; then
    info console-remote machine "remote access not checked: node is not installed"
    return 0
  fi
  local out kind st name title fix detail
  out="$(STUDIO_STATE_DIR="$(state_dir)" STUDIO_DASHBOARD_PORT="$(config_effective STUDIO_DASHBOARD_PORT)" env -u NODE_OPTIONS node "$REPO/lib/console-remote.js" doctor 2>/dev/null)" || {
    warn console-remote machine "remote access could not be checked" "bin/studio console remote status"
    return 0
  }
  # Fields are separated by the unit separator (0x1f), not a tab: a tab is whitespace to read, which would
  # merge an empty field into the next one.
  while IFS=$'\x1f' read -r kind st name title fix detail; do
    case "$kind:$st" in
      main:pass) pass console-remote machine "$title" "$detail" ;;
      main:info) info console-remote machine "$title" "$detail" ;;
      main:fail) fail console-remote machine "$title" "$fix" true "$detail" ;;
      main:warn) warn console-remote machine "$title" "$fix" true "$detail" ;;
      unlisted:info) info console-remote-unlisted machine "$title" ;;
      stale:warn) warn "console-remote-stale-$(slug "$name")" machine "$title" "$fix" true "$detail" ;;
      selfcheck:warn) warn console-remote-selfcheck machine "$title" "$fix" true "$detail" ;;
      *) ;;
    esac
  done <<REMOTE
$out
REMOTE
}

# doctor_console_service: the Console service (studio console install): installed, running, and on the
# checkout's code (the service records the HEAD it started from; after a merge it runs the old code until
# it restarts). With phone access on, a Console that runs only while a terminal runs it is a warning.
doctor_console_service() {
  local st head remote=0
  console_paths
  if [ -f "$CS_DIR/remote.json" ] && [ ! -L "$CS_DIR/remote.json" ]; then remote=1; fi
  if ! console_installed; then
    if [ "$remote" = 1 ]; then
      warn console-service machine "phone access is on, but the Console only runs while a terminal runs it" "bin/studio console install" true \
        "Your phone reaches the Console only while it runs. The Console service runs it at login and restarts it by itself."
    else
      info console-service machine "Console service not installed: the Console runs only while studio console runs in a terminal" "" "bin/studio console install" true
    fi
    return 0
  fi
  if st="$(service_last_exit "$CONSOLE_LABEL" "$CONSOLE_UNIT")" && [ -n "$st" ]; then
    # shellcheck disable=SC2034 # read by console_status (lib/console-service.sh) to print the service log
    CONSOLE_SERVICE_EXIT="$st"
    warn console-service machine "Console service keeps failing (last exit status $st)" "bin/studio console logs" false \
      "The service is loaded but its last run exited with status $st and it is not running. A Console started in a terminal on the same port stops it from starting (stop that one); status 126 with \"Operation not permitted\" means the checkout is in a folder macOS keeps background services out of."
    return 0
  fi
  if ! console_loaded; then
    warn console-service machine "Console service installed but not running" "bin/studio console start"
    return 0
  fi
  if ! console_record; then
    if [ -f "$CS_LOG" ] && tail -n 3 "$CS_LOG" 2>/dev/null | grep -q "runs in a terminal (port [0-9]*); the service waits"; then
      warn console-service machine "the Console service waits: a Console runs in a terminal" "stop the Console running in a terminal (Ctrl-C there)" true \
        "The service starts by itself once that Console stops."
      return 0
    fi
    warn console-service machine "Console service loaded but not answering yet" "bin/studio console logs" false \
      "It may still be starting. If this stays, its log says why."
    return 0
  fi
  head="$(git -C "$REPO" rev-parse --verify -q HEAD 2>/dev/null)" || head=""
  if [ -z "$CS_REC_HEAD" ] || [ -z "$head" ]; then
    info console-service machine "Console service running on port $CS_REC_PORT (code version unknown)"
  elif [ "$CS_REC_HEAD" != "$head" ]; then
    warn console-service machine "the Console service runs older code than this checkout: restart to pick up changes" "bin/studio console restart" false \
      "It started from ${CS_REC_HEAD:0:12}; the checkout is now at ${head:0:12}."
  else
    pass console-service machine "Console service running on port $CS_REC_PORT, on this checkout's code" "Started from ${head:0:12}$( [ -n "$(console_uptime)" ] && printf ', running for %s' "$(console_uptime)")."
  fi
}

doctor_collect() {
  info os machine "os: $(os_name)$(os_is_wsl && printf ' (WSL2)')"
  doctor_checkout
  doctor_studio_on_path
  doctor_studio_command_settings
  doctor_harness_deps
  doctor_test_overrides
  doctor_timezone
  doctor_turbo_telemetry
  doctor_machine_autologin
  doctor_machine_sleep
  doctor_machine_power
  doctor_network
  doctor_agent_web_tools
  if have brew; then
    pass homebrew machine "Homebrew present"
    if brew bundle check --file "$REPO/Brewfile" >/dev/null 2>&1; then
      pass brew-bundle machine "brew bundle satisfied"
    else
      fail brew-bundle machine "brew bundle not satisfied" "bin/studio update"
    fi
  else
    fail homebrew machine "Homebrew missing" "install from https://brew.sh"
  fi
  check_cmd cmd-node machine node "brew install node"
  check_cmd cmd-gh github gh "brew install gh"
  check_cmd cmd-uv machine uv "brew install uv"
  doctor_fonttools
  check_cmd cmd-ollama local-models ollama "brew install ollama"
  check_cmd cmd-claude agents claude "$(os_cli_install_hint claude-code)"
  if have gh; then
    if gh auth status >/dev/null 2>&1; then pass gh-auth github "gh authenticated"; else fail gh-auth github "gh not authenticated" "gh auth login" true; fi
  fi
  if have ollama; then
    doctor_ollama
    doctor_ollama_cloud
    doctor_models
  fi
  doctor_links
  doctor_web_guidance
  doctor_claude_deny_rules
  doctor_product_lead_sandbox
  doctor_product_lead_state
  doctor_research
  if [ -f "$CONFIG_FILE" ]; then
    pass machine-local-env settings "machine.local.env present"
  else
    fail machine-local-env settings "machine.local.env missing" "bin/studio update"
  fi
  doctor_config
  doctor_logins
  doctor_channel
  local ts
  ts="$(os_tailscale_cli)"
  if [ -n "$ts" ]; then
    if "$ts" status >/dev/null 2>&1; then pass tailscale machine "Tailscale connected"; else warn tailscale machine "Tailscale installed but not connected" "open Tailscale and sign in" true; fi
  else
    warn tailscale machine "Tailscale not installed" "$(os_brew_install_hint tailscale tailscale-app)"
  fi
  doctor_console_remote
  doctor_console_service
  doctor_secrets
  doctor_github
  doctor_repos
  doctor_admin_token
  doctor_products
  doctor_costs
  if [ -n "${NVM_DIR:-}" ] || [ -d "$HOME/.nvm" ]; then
    info nvm machine "nvm present (allowed for per-project Node versions)"
  fi
}

doctor_render_text() {
  # Fix hints are recorded as "bin/studio ..."; shown as the command that works from any folder
  # ("studio" once studio link points at this checkout). --json keeps them as recorded.
  # Passed through the environment, not awk -v, which would turn the backslash of a quoted path's
  # '\'' into an escape.
  STUDIO_CLI="$(studio_cmd)" awk -F'\t' 'BEGIN { cli = ENVIRON["STUDIO_CLI"] } {
    s = toupper($1)
    fix = $6
    out = ""
    while ((i = index(fix, "bin/studio")) > 0) {
      pre = substr(fix, 1, i - 1)
      if (i == 1 || substr(fix, i - 1, 1) == " ") out = out pre cli
      else out = out pre "bin/studio"
      fix = substr(fix, i + 10)
    }
    fix = out fix
    if ($8 == "pointer") {
      d = $11
      if (index(d, "studio ") == 1) d = cli substr(d, 7)
      printf "%s  %s  -> details: %s\n", s, $4, d
    } else if (s == "WARN" || s == "FAIL") printf "%s  %s  -> %s\n", s, $4, fix
    else printf "%s  %s\n", s, $4
  }' "$DOCTOR_FILE"
}

cmd_doctor() {
  local json=0 a
  for a in "$@"; do
    case "$a" in
      --json) json=1 ;;
      *) say "usage: studio doctor [--json]" >&2; return 2 ;;
    esac
  done
  if [ "$json" = 1 ] && ! have jq; then
    say "jq is required for --json. Install it with: brew install jq" >&2
    return 1
  fi
  DOCTOR_FILE="$(mktemp "${TMPDIR:-/tmp}/studio-doctor.XXXXXX")" || return 1
  # Remove the temp file however doctor ends (exit, Ctrl-C, SIGTERM from a timeout).
  trap 'rm -f "$DOCTOR_FILE"' EXIT
  trap 'exit 130' INT
  trap 'exit 143' TERM HUP
  doctor_collect
  FAILS="$(grep -c '^fail	' "$DOCTOR_FILE")"
  if [ "$json" = 1 ]; then
    jq -R -s --arg version "$(version_string)" --arg os "$(os_name)" '
      split("\n") | map(select(length > 0) | split("\t") |
        {id: .[1], group: .[2], status: .[0], title: .[3], detail: .[4], fix: .[5], manual: (.[6] == "true")}
          + (if .[7] == "pointer" then {kind: "pointer", href: .[8], checkedAt: (if (.[9] // "") == "" then null else .[9] end), details: .[10]} else {} end)) |
      {version: $version, os: $os, checks: .}' "$DOCTOR_FILE"
  else
    say "Studio doctor ($(version_string))"
    doctor_render_text
    if [ "$FAILS" -gt 0 ]; then say "Result: $FAILS FAIL"; else say "Result: no FAIL"; fi
  fi
  rm -f "$DOCTOR_FILE"
  trap - EXIT INT TERM HUP
  [ "$FAILS" -eq 0 ]
}
