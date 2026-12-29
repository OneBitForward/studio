# shellcheck shell=bash
# shellcheck disable=SC2153 # REPO is set by bin/studio
# studio repo: managed GitHub repositories (STUDIO_REPOS) and their health.
# Sourced by bin/studio. Needs REPO, CONFIG_FILE, say, have and lib/config.sh. Bash 3.2 compatible.

repo_cache_file() { printf '%s/.repo-health.json' "$(dirname "$CONFIG_FILE")"; }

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
  local sub="${1:-}" name cur item next reason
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
      STUDIO_REPOS="$(config_effective STUDIO_REPOS)" STUDIO_REPO_CACHE="$(repo_cache_file)" STUDIO_STATE_DIR="$(state_dir)" \
        node "$REPO/lib/repos.js" check "$@"
      ;;
    *)
      say "usage: studio repo list | add owner/name | remove owner/name | check [owner/name] [--json]"
      return 2
      ;;
  esac
}

# cmd_confirm ARGS...: studio confirm (lib/confirm-cli.js), the Director's record that a setting GitHub shows to
# admins only was checked by hand. The Director only: agents never run it (claude/STUDIO.md, and the
# studio-confirm deny rules), and confirming needs a code typed on /dev/tty. There is no dry run.
cmd_confirm() {
  [ "$DRY_RUN" = 1 ] && { say "studio confirm has no --dry-run; use studio confirm --list to see the records" >&2; return 2; }
  have node || { say "node is required: brew install node" >&2; return 1; }
  state_dir_safe || return 1
  STUDIO_REPOS="$(config_effective STUDIO_REPOS)" STUDIO_REPO_CACHE="$(repo_cache_file)" STUDIO_STATE_DIR="$(state_dir)" \
    env -u NODE_OPTIONS node "$REPO/lib/confirm-cli.js" "$@"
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
