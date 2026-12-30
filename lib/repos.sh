# shellcheck shell=bash
# shellcheck disable=SC2153 # REPO is set by bin/studio
# studio repo: managed GitHub repositories (STUDIO_REPOS) and their health.
# Sourced by bin/studio. Needs REPO, CONFIG_FILE, say, have and lib/config.sh. Bash 3.2 compatible.

repo_cache_file() { printf '%s/.repo-health.json' "$(dirname "$CONFIG_FILE")"; }

# repo_admin_token: print the read-only GitHub token (secret github-admin-read) for the pipe to `repo check`, or
# nothing when there are no managed repositories or it cannot be read. Errors are not shown: no token means the
# check behaves as without one. Never print this to a terminal or a log.
repo_admin_token() {
  [ -n "$(repo_list)" ] || return 0
  secrets_fetch github-admin-read 2>/dev/null || true
}

# repo_list: one owner/name per line.
repo_list() {
  local v
  v="$(config_effective STUDIO_REPOS)"
  [ -n "$v" ] || return 0
  printf '%s\n' "$v" | tr ',' '\n' | grep -v -e '^[[:space:]]*$'
}

# repo_join LIST...: the comma-separated value.
repo_join() {
  local joined="" item
  for item in "$@"; do joined="${joined:+$joined,}$item"; done
  printf '%s' "$joined"
}

repo_set() {
  # repo_set LIST...: validate and write the comma-separated value.
  local joined
  joined="$(repo_join "$@")"
  config_validate STUDIO_REPOS "$joined" >/dev/null || { say "invalid repository list"; return 2; }
  config_write STUDIO_REPOS "$joined" || { say "could not write $CONFIG_FILE"; return 1; }
}

cmd_repo() {
  local sub="${1:-}" name cur item next reason tok="" status=0
  [ "$#" -gt 0 ] && shift
  case "$sub" in
    list)
      [ "$#" -eq 0 ] || { say "usage: studio repo list"; return 2; }
      repo_list
      ;;
    add | remove)
      [ "$#" -eq 1 ] || { say "usage: studio repo $sub owner/name"; return 2; }
      name="$1"
      if [ -z "$name" ] || ! config_validate STUDIO_REPOS "$name" >/dev/null; then
        say "invalid repository name: use owner/name (letters, digits, _ . -)"
        return 2
      fi
      case "$name" in *,*) say "invalid repository name: use owner/name (letters, digits, _ . -)"; return 2 ;; esac
      cur="$(repo_list)"
      next=()
      for item in $cur; do
        [ "$item" = "$name" ] || next+=("$item")
      done
      if [ "$sub" = add ]; then
        if printf '%s\n' "$cur" | grep -qxF -- "$name"; then say "already managed: $name"; return 0; fi
        next+=("$name")
        if ! reason="$(config_validate STUDIO_REPOS "$(repo_join "${next[@]}")")"; then say "$reason"; return 2; fi
        repo_set "${next[@]}" || return 1
        say "added $name"
      else
        if ! printf '%s\n' "$cur" | grep -qxF -- "$name"; then say "not managed: $name"; return 0; fi
        repo_set ${next[@]+"${next[@]}"} || return 1
        say "removed $name"
        say "$name is no longer monitored: its health is not checked and it no longer appears in the dashboard."
      fi
      ;;
    check)
      have node || { say "node is required: brew install node"; return 1; }
      # The state dir holds the Director confirmations (studio confirm) the check applies.
      # --autofix (the Console's periodic check) also runs the self-fixing checks unless STUDIO_REPO_AUTOFIX=off.
      # The read-only GitHub token (docs/repo-health.md), when stored, goes through a pipe to node's stdin only
      # (printf is a builtin, so it is never in argv or the environment): gh, git and anything else node starts
      # never get it. Only then are the Node, OpenSSL, certificate and proxy switches that could load code into,
      # or redirect, the process that holds it removed. Without a token the check runs exactly as before.
      tok="$(repo_admin_token)"
      if [ -n "$tok" ]; then
        printf '%s' "$tok" | STUDIO_REPOS="$(config_effective STUDIO_REPOS)" STUDIO_REPO_CACHE="$(repo_cache_file)" STUDIO_STATE_DIR="$(state_dir)" \
          STUDIO_REPO_AUTOFIX="$(config_effective STUDIO_REPO_AUTOFIX)" \
          env -u NODE_OPTIONS -u NODE_EXTRA_CA_CERTS -u NODE_USE_ENV_PROXY -u NODE_TLS_REJECT_UNAUTHORIZED \
          -u OPENSSL_CONF -u SSL_CERT_FILE -u SSL_CERT_DIR -u HTTP_PROXY -u HTTPS_PROXY -u ALL_PROXY -u NO_PROXY \
          -u http_proxy -u https_proxy -u all_proxy -u no_proxy \
          node "$REPO/lib/repos.js" check --admin-token-stdin "$@"
        status=$?
        tok=""
        return "$status"
      fi
      STUDIO_REPOS="$(config_effective STUDIO_REPOS)" STUDIO_REPO_CACHE="$(repo_cache_file)" STUDIO_STATE_DIR="$(state_dir)" \
        STUDIO_REPO_AUTOFIX="$(config_effective STUDIO_REPO_AUTOFIX)" \
        node "$REPO/lib/repos.js" check "$@"
      ;;
    fix)
      # Self-fixing checks (lib/repo-fix.js): opens or updates studio-fix/<check-id> pull requests, and with
      # --merge-ready merges the ones that qualify. The global --dry-run is passed on.
      have node || { say "node is required: brew install node"; return 1; }
      [ "$DRY_RUN" = 1 ] && set -- "$@" --dry-run
      STUDIO_REPOS="$(config_effective STUDIO_REPOS)" STUDIO_STATE_DIR="$(state_dir)" \
        node "$REPO/lib/repo-fix.js" "$@"
      ;;
    *)
      say "usage: studio repo list | add owner/name | remove owner/name | check [owner/name] [--json] [--autofix] | fix owner/name [check-id] [--dry-run] [--json] | fix --merge-ready owner/name"
      return 2
      ;;
  esac
}

# cmd_confirm ARGS...: studio confirm (lib/confirm-cli.js), the Director's record that a setting GitHub shows to
# admins only was checked by hand. The Director only: agents never run it (claude/STUDIO.md, and the
# studio-confirm deny rules), and it refuses in an agent or CI session. There is no dry run.
cmd_confirm() {
  [ "$DRY_RUN" = 1 ] && { say "studio confirm has no --dry-run; use studio confirm --list to see the records" >&2; return 2; }
  have node || { say "node is required: brew install node" >&2; return 1; }
  state_dir_safe || return 1
  STUDIO_REPOS="$(config_effective STUDIO_REPOS)" STUDIO_REPO_CACHE="$(repo_cache_file)" STUDIO_STATE_DIR="$(state_dir)" \
    env -u NODE_OPTIONS node "$REPO/lib/confirm-cli.js" "$@"
}

# doctor_admin_token: the read-only GitHub token (github-admin-read). Only whether it is stored is read here
# (the value is discarded); its health (kind, expiry, refusals) comes from the last `studio repo check`.
doctor_admin_token() {
  [ -n "$(repo_list)" ] || return 0
  have node || return 0
  local backend status title detail fix
  backend="$(secrets_backend)"
  if ! secrets_fetch github-admin-read >/dev/null 2>&1; then
    info github-admin-read secrets "no read-only GitHub token (github-admin-read): settings GitHub shows to admins only are confirmed by hand" \
      "Optional. With a fine-grained token that has Administration: Read-only, studio repo check reads them itself (docs/repo-health.md, The read-only GitHub token)." \
      "create an item named github-admin-read with a credential field in the $(config_effective STUDIO_OP_VAULT) vault (keychain backend: item studio-github-admin-read)" true
    return 0
  fi
  IFS="$(printf '\t')" read -r status title detail fix <<EOF_TOKEN
$(STUDIO_REPOS="$(config_effective STUDIO_REPOS)" STUDIO_REPO_CACHE="$(repo_cache_file)" node "$REPO/lib/repos.js" doctor-token 2>/dev/null)
EOF_TOKEN
  case "$status" in
    pass) pass github-admin-read secrets "$title" "$detail" ;;
    warn) warn github-admin-read secrets "$title" "$fix" true "$detail" ;;
    fail) fail github-admin-read secrets "$title" "$fix" true "$detail" ;;
    *) info github-admin-read secrets "${title:-github-admin-read is stored (readable through $backend)}" "$detail" ;;
  esac
}

# doctor_repos: one line per managed repository, from the last "studio repo check" (no network).
# Each is a pointer to that repository's results (kind pointer, href its Console page), not a check
# with a fix: the details are `studio repo check <repo>`. Exit codes are unchanged (never a FAIL).
doctor_repos() {
  local list status repo summary age at title
  list="$(repo_list)"
  if [ -z "$list" ]; then
    info repos github "no managed repositories (studio repo add owner/name)"
    return 0
  fi
  have node || { info repos github "managed repositories not summarised (node missing)"; return 0; }
  while IFS="$(printf '\t')" read -r status repo summary age at; do
    [ -n "$repo" ] || continue
    title="repository $repo: $summary${age:+ (checked $age)}"
    case "$status" in
      pass) pointer pass "repo-$(slug "$repo")" github "$title" false "/health/repos/$repo" "$at" "studio repo check $repo" ;;
      warn) pointer warn "repo-$(slug "$repo")" github "$title" false "/health/repos/$repo" "$at" "studio repo check $repo" ;;
      manual) pointer warn "repo-$(slug "$repo")" github "$title" true "/health/repos/$repo" "$at" "studio repo check $repo" ;;
      *) pointer info "repo-$(slug "$repo")" github "$title" false "/health/repos/$repo" "$at" "studio repo check $repo" ;;
    esac
  done <<EOF_REPOS
$(STUDIO_REPOS="$(config_effective STUDIO_REPOS)" STUDIO_REPO_CACHE="$(repo_cache_file)" node "$REPO/lib/repos.js" doctor-lines 2>/dev/null)
EOF_REPOS
}
