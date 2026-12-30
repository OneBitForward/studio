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
  # start | attach | stop | sessions (lib/planner.js) also read the planner session cap and the local ports and Remote Control switches.
  STUDIO_CLI="$(studio_cmd)" STUDIO_REPOS="$(config_effective STUDIO_REPOS)" STUDIO_STATE_DIR="$(state_dir)" \
    STUDIO_PLANNER_MAX_SESSIONS="$(config_effective STUDIO_PLANNER_MAX_SESSIONS)" \
    STUDIO_PLANNER_LOCAL_PORTS="$(config_effective STUDIO_PLANNER_LOCAL_PORTS)" \
    STUDIO_PLANNER_REMOTE_CONTROL="$(config_effective STUDIO_PLANNER_REMOTE_CONTROL)" env -u NODE_OPTIONS node "$REPO/lib/product.js" "$@"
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
