# shellcheck shell=bash
# shellcheck disable=SC2153 # REPO is set by bin/studio
# studio product: start and track products in the product monorepo (lib/product.js does the work).
# Sourced by bin/studio. Needs REPO, DRY_RUN, say, have, config_effective and the doctor helpers. Bash 3.2 compatible.

# cmd_product ARGS...: every argument goes to lib/product.js as one argv entry; nothing is evaluated here.
cmd_product() {
  have node || { say "node is required: brew install node"; return 1; }
  # --dry-run is swallowed by the dispatcher; only "new" uses it.
  if [ "$DRY_RUN" = 1 ]; then
    [ "${1:-}" = new ] || { say "--dry-run applies to: studio product new"; return 2; }
    set -- "$@" --dry-run
  fi
  # STUDIO_CLI: the studio command the messages print (studio_cmd: "studio" or this checkout's bin/studio).
  # start | attach | stop | sessions (lib/product-lead.js) also read the Product Lead session cap and the local ports and Remote Control switches.
  STUDIO_CLI="$(studio_cmd)" STUDIO_REPOS="$(config_effective STUDIO_REPOS)" STUDIO_STATE_DIR="$(state_dir)" \
    STUDIO_PRODUCT_LEAD_MAX_SESSIONS="$(config_effective STUDIO_PRODUCT_LEAD_MAX_SESSIONS)" \
    STUDIO_PRODUCT_LEAD_LOCAL_PORTS="$(config_effective STUDIO_PRODUCT_LEAD_LOCAL_PORTS)" \
    STUDIO_PRODUCT_LEAD_REMOTE_CONTROL="$(config_effective STUDIO_PRODUCT_LEAD_REMOTE_CONTROL)" \
    STUDIO_RESEARCH_MODEL="$(config_effective STUDIO_RESEARCH_MODEL)" STUDIO_BUILD_COST="$(config_effective STUDIO_BUILD_COST)" \
    env -u NODE_OPTIONS node "$REPO/lib/product.js" "$@"
}

# step_research_mcp: install the two web MCP servers (the Product Lead's web tools) from config/research-mcp/requirements.txt
# into the state folder (hash-locked, wheels only; lib/research-mcp.js). Skipped when they already match.
step_research_mcp() {
  if [ "$DRY_RUN" = 1 ]; then
    say "[dry-run] install the research MCP servers from config/research-mcp/requirements.txt"
    return 0
  fi
  # A missing prerequisite (node, uv, Python) only warns: studio doctor carries the warning. Only a real install
  # failure fails the update.
  have node || { say "warn    node missing; cannot install the research MCP servers (studio doctor says what to do)"; return 0; }
  state_dir_safe || return 1
  local rc=0
  STUDIO_STATE_DIR="$(state_dir)" env -u NODE_OPTIONS node "$REPO/lib/research-mcp.js" install || rc=$?
  case "$rc" in
    0) return 0 ;;
    3) say "warn    the research MCP servers are not installed: a prerequisite is missing (above; studio doctor shows it too)"; return 0 ;;
    *) say "warn    the web MCP servers could not be installed (offline?); the Product Lead's web tools need them"; return 1 ;;
  esac
}

# doctor_research: the research session's own Claude Code login is a subscription one, then the locked MCP servers
# (the Product Lead's web tools) match their lockfile (lib/research.js doctor; read-only, no network).
doctor_research() {
  if ! have node; then
    info research agents "research session not checked: node is not installed"
    return 0
  fi
  local out status title fix detail
  out="$(STUDIO_STATE_DIR="$(state_dir)" STUDIO_RESEARCH_MODEL="$(config_effective STUDIO_RESEARCH_MODEL)" env -u NODE_OPTIONS node "$REPO/lib/research.js" doctor 2>/dev/null)" || {
    warn research agents "research session could not be checked" "bin/studio doctor"
    return 0
  }
  status="$(printf '%s\n' "$out" | sed -n 's/^status //p')"
  title="$(printf '%s\n' "$out" | sed -n 's/^title //p')"
  fix="$(printf '%s\n' "$out" | sed -n 's/^fix //p')"
  detail="$(printf '%s\n' "$out" | sed -n 's/^detail //p')"
  case "$status" in
    pass) pass research agents "$title" "$detail" ;;
    info) info research agents "$title" "$detail" "$fix" ;;
    *) warn research agents "${title:-research session could not be checked}" "$fix" false "$detail" ;;
  esac
}

# doctor_products: one line listing the products and any whose STATUS.md is malformed (read-only, no network).
doctor_products() {
  have node || return 0
  local line st title detail fix
  line="$(STUDIO_CLI="$(studio_cmd)" STUDIO_REPOS="$(config_effective STUDIO_REPOS)" env -u NODE_OPTIONS node "$REPO/lib/product.js" doctor-line 2>/dev/null)" || return 0
  IFS="$(printf '\t')" read -r st title detail fix <<EOF_PRODUCTS
$line
EOF_PRODUCTS
  case "$st" in
    pass) pass products github "$title" "$detail" ;;
    warn) warn products github "$title" "$fix" false "$detail" ;;
    *) info products github "${title:-products not summarised}" "$detail" ;;
  esac
}
