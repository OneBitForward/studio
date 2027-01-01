# shellcheck shell=bash
# studio config: list, get and set per-machine settings.
# Sourced by bin/studio. Needs REPO, CONFIG_FILE, say, have.
# Bash 3.2 compatible.

SCHEMA_FILE="$REPO/config/schema.txt"

schema_keys() { grep -v -e '^#' -e '^[[:space:]]*$' "$SCHEMA_FILE" | cut -d';' -f1; }

schema_has() { schema_keys | grep -qxF "$1"; }

# schema_field KEY N: field N of the schema row (2 kind, 3 default, 4 allowed, 5 description, 6 flags).
schema_field() {
  awk -F';' -v k="$1" -v n="$2" '$1 == k { print $n; exit }' "$SCHEMA_FILE"
}

# config_timezone_known ZONE: true when the JavaScript runtime knows ZONE (the same check quiet
# hours use at run time). ZONE goes in as an argument, never into code.
config_timezone_known() {
  node -e 'try { new Intl.DateTimeFormat("en-GB", { timeZone: process.argv[1] }); } catch { process.exit(1); }' "$1" 2>/dev/null
}

# Keys renamed with the roles (the planner became the Product Lead), NEW=OLD. A settings file or environment may
# still hold the old name: it is read as the new key when the new one is not set, studio config get and set take
# the old name as a hidden alias of the new one, and a set writes the new name and drops the old line.
CONFIG_ALIASES="STUDIO_PRODUCT_LEAD_MAX_SESSIONS=STUDIO_PLANNER_MAX_SESSIONS STUDIO_PRODUCT_LEAD_LOCAL_PORTS=STUDIO_PLANNER_LOCAL_PORTS STUDIO_PRODUCT_LEAD_REMOTE_CONTROL=STUDIO_PLANNER_REMOTE_CONTROL"

# config_old_name KEY: the old name of a renamed KEY (nothing, return 1, when it has none).
config_old_name() {
  local p
  for p in $CONFIG_ALIASES; do
    if [ "${p%%=*}" = "$1" ]; then printf '%s' "${p#*=}"; return 0; fi
  done
  return 1
}

# config_canonical KEY: the current name of KEY (an old name becomes its new one; any other key is unchanged).
config_canonical() {
  local p
  for p in $CONFIG_ALIASES; do
    if [ "${p#*=}" = "$1" ]; then printf '%s' "${p%%=*}"; return 0; fi
  done
  printf '%s' "$1"
}

# config_effective KEY: environment value (after machine.local.env), else the value under KEY's old name, else
# the default.
config_effective() {
  local v="${!1:-}" old
  if [ -z "$v" ] && old="$(config_old_name "$1")"; then v="${!old:-}"; fi
  [ -n "$v" ] || v="$(schema_field "$1" 3)"
  printf '%s' "$v"
}

# config_explicit KEY: like config_effective, but empty when neither KEY nor its old name is set (no default), for
# a setting whose code must tell "left at its default" from a choice.
config_explicit() {
  local v="${!1:-}" old
  if [ -z "$v" ] && old="$(config_old_name "$1")"; then v="${!old:-}"; fi
  printf '%s' "$v"
}

# config_file_value KEY: the value the settings file itself gives KEY (nothing inherited from the
# environment), or empty.
config_file_value() {
  [ -f "$CONFIG_FILE" ] || return 0
  # shellcheck disable=SC2016 # the script is single-quoted on purpose: the inner shell expands it
  env -i HOME="$HOME" PATH="$PATH" bash -c 'set -a; . "$1" >/dev/null 2>&1; printf "%s" "${!2-}"' _ "$CONFIG_FILE" "$1"
}

# config_validate KEY VALUE: print a reason and return 1 when VALUE is not allowed.
config_validate() {
  local key="$1" val="$2" kind allowed
  kind="$(schema_field "$key" 2)"
  allowed="$(schema_field "$key" 4)"
  case "$val" in
    *"'"*) say "value must not contain a single quote"; return 1 ;;
    *$'\n'*) say "value must not contain newlines"; return 1 ;;
  esac
  if printf '%s' "$val" | LC_ALL=C grep -q '[[:cntrl:]]'; then
    say "value must not contain control characters or newlines"
    return 1
  fi
  case "$kind" in
    enum)
      case "$val" in *"|"*) say "must be one of: $(config_allowed_display "$allowed")"; return 1 ;; esac
      case "|$allowed|" in
        *"|$val|"*) ;;
        *) say "must be one of: $(config_allowed_display "$allowed")"; return 1 ;;
      esac
      ;;
    digits)
      case "$val" in
        *[!0-9]*) say "may only contain digits"; return 1 ;;
      esac
      ;;
    ident)
      case "$val" in
        "" | *[!A-Za-z0-9_.-]*) say "may only contain letters, digits and _ . -"; return 1 ;;
      esac
      ;;
    timerange)
      [ -z "$val" ] && return 0
      case "$val" in
        [0-2][0-9]:[0-5][0-9]-[0-2][0-9]:[0-5][0-9]) ;;
        *) say "must look like 22:00-08:00 (24-hour HH:MM-HH:MM)"; return 1 ;;
      esac
      case "${val%%:*}" in 2[4-9]) say "hours must be 00-23"; return 1 ;; esac
      local end="${val#*-}"
      case "${end%%:*}" in 2[4-9]) say "hours must be 00-23"; return 1 ;; esac
      [ "${val%%-*}" != "${val#*-}" ] || { say "start and end must differ"; return 1; }
      ;;
    timezone)
      [ -z "$val" ] && return 0
      case "$val" in
        *[!A-Za-z0-9_+/-]* | /* | */ | *..*) say "must be an IANA time zone name such as Europe/Bucharest"; return 1 ;;
      esac
      if have node && ! config_timezone_known "$val"; then
        say "is not a time zone this machine knows (try an IANA name such as Europe/Bucharest)"
        return 1
      fi
      ;;
    repos)
      config_validate_repos "$val" || return 1
      ;;
    path)
      # shellcheck disable=SC2088 # a literal "~/" prefix is what we accept
      case "$val" in
        /* | "~/"*) ;;
        *) say "must be an absolute path or start with ~/"; return 1 ;;
      esac
      case "$val" in
        *[!A-Za-z0-9_./~+@:-]*) say "path may only contain letters, digits and _ . / ~ + @ : -"; return 1 ;;
      esac
      ;;
  esac
  return 0
}

# One rule for repository names, mirrored in lib/repos.js: owner 1-39 chars (letters, digits, -; not
# starting with -), name 1-100 chars (letters, digits, _ . -; not starting with - or .).
REPO_NAME_RE='^[A-Za-z0-9][A-Za-z0-9-]{0,38}/[A-Za-z0-9_][A-Za-z0-9._-]{0,99}$'
REPO_MAX=20

# config_validate_repos VALUE: comma-separated owner/name list, at most REPO_MAX (empty is valid).
# The whole value is checked before it is split: anything that could break out of the quoting used by
# config_write (newline, CR, quotes, backslash, $, backtick, any space or control character) rejects it.
# Each entry must match the full pattern; bash regex matching sees the whole string, not line by line.
config_validate_repos() {
  local rest="$1" item n=0
  [ -n "$rest" ] || return 0
  case "$rest" in
    *[[:space:]]* | *[[:cntrl:]]* | *"'"* | *'"'* | *\\* | *'$'* | *'`'*)
      say "value must not contain spaces, quotes, backslashes, \$, backticks or control characters"
      return 1
      ;;
  esac
  while :; do
    item="${rest%%,*}"
    if ! (LC_ALL=C; [[ $item =~ $REPO_NAME_RE ]]); then
      say "each entry must be owner/name (letters, digits, _ . -), comma-separated"
      return 1
    fi
    n=$((n + 1))
    case "$rest" in *,*) rest="${rest#*,}" ;; *) break ;; esac
  done
  if [ "$n" -gt "$REPO_MAX" ]; then
    say "at most $REPO_MAX repositories can be managed"
    return 1
  fi
  return 0
}

# config_allowed_display ALLOWED: show an empty item as "".
config_allowed_display() {
  printf '%s' "$1" | awk -F'|' -v OFS='|' '{ for (i = 1; i <= NF; i++) if ($i == "") $i = "\"\""; print }'
}

# config_write KEY VALUE: replace or append KEY in CONFIG_FILE atomically.
config_write() {
  local key="$1" val="$2" dir tmp lit src old nl=$'\n'
  old="$(config_old_name "$key")" || old=""
  # Defence in depth: a value that could break out of its single quotes is refused, not escaped.
  case "$val" in
    *"'"* | *"$nl"* | *$'\r'*) return 1 ;;
  esac
  if printf '%s' "$val" | LC_ALL=C grep -q '[[:cntrl:]]'; then return 1; fi
  case "$val" in
    *[!A-Za-z0-9_./:@+~-]*) lit="'$val'" ;;
    *) lit="$val" ;;
  esac
  dir="$(dirname "$CONFIG_FILE")"
  mkdir -p "$dir" || return 1
  tmp="$(mktemp "$dir/.machine.local.env.XXXXXX")" || return 1
  src="$CONFIG_FILE"
  [ -f "$src" ] || src=/dev/null
  # The old name of a renamed key is dropped, so the file never holds both.
  if ! KEY="$key" LIT="$lit" OLD="$old" awk '
    BEGIN { k = ENVIRON["KEY"]; l = ENVIRON["LIT"]; o = ENVIRON["OLD"]; pat = "^[ \t]*(export[ \t]+)?" k "="; opat = "^[ \t]*(export[ \t]+)?" o "=" }
    o != "" && $0 ~ opat { next }
    $0 ~ pat { print k "=" l; done = 1; next }
    { print }
    END { if (!done) print k "=" l }
  ' "$src" >"$tmp"; then
    rm -f "$tmp"
    return 1
  fi
  if [ -f "$CONFIG_FILE" ]; then chmod "$(os_file_mode "$CONFIG_FILE")" "$tmp" 2>/dev/null || true; else chmod 644 "$tmp"; fi
  mv "$tmp" "$CONFIG_FILE"
}

config_list_plain() {
  local key
  for key in $(schema_keys); do
    printf '%s\t%s\t%s\t%s\t%s\n' "$key" "$(config_effective "$key")" "$(schema_field "$key" 3)" \
      "$(config_allowed_for_list "$key")" "$(schema_field "$key" 5)"
  done
}

config_allowed_for_list() {
  case "$(schema_field "$1" 2)" in
    enum) config_allowed_display "$(schema_field "$1" 4)" ;;
    path) printf '<path>' ;;
    ident) printf '<name>' ;;
    digits) printf '<digits>' ;;
    timerange) printf '<HH:MM-HH:MM>' ;;
    timezone) printf '<time zone>' ;;
    *) printf '<text>' ;;
  esac
}

config_list_json() {
  if ! have jq; then
    say "jq is required for --json. Install it with: brew install jq"
    return 1
  fi
  local key
  for key in $(schema_keys); do
    printf '%s\t%s\t%s\t%s\t%s\t%s\t%s\n' "$key" "$(schema_field "$key" 2)" "$(config_effective "$key")" \
      "$(schema_field "$key" 3)" "$(schema_field "$key" 4)" "$(schema_field "$key" 5)" "$(schema_field "$key" 6)"
  done | jq -R -s '
    split("\n") | map(select(length > 0) | split("\t")) |
    map({key: .[0], kind: .[1], value: .[2], default: .[3],
         allowed: (if .[1] == "enum" then (.[4] | split("|")) else null end),
         description: .[5], cliOnly: (.[6] == "cli-only")})'
}

# config_invalid: print "KEY=value (reason)" for every effective value that fails validation.
config_invalid() {
  local key val reason
  for key in $(schema_keys); do
    val="$(config_effective "$key")"
    if ! reason="$(config_validate "$key" "$val")"; then
      printf '%s=%s (%s)\n' "$key" "$val" "$reason"
    fi
  done
}

# config_agent_markers: the agent or CI marker variables set in this environment, space separated (empty when
# none). Keep in step with AGENT_MARKERS and AGENT_MARKER_PREFIXES in lib/agent-markers.js (a test compares them).
CONFIG_AGENT_MARKERS="CLAUDECODE CLAUDE_CODE_ENTRYPOINT AI_AGENT STUDIO_AGENT CI GITHUB_ACTIONS"
CONFIG_AGENT_PREFIXES="CODEX_ CLAUDE_CODE_"
config_agent_markers() {
  local n m p found=""
  for n in $(compgen -e); do
    for m in $CONFIG_AGENT_MARKERS; do [ "$n" = "$m" ] && found="$found $n"; done
    for p in $CONFIG_AGENT_PREFIXES; do case "$n" in "$p"*) case " $found " in *" $n "*) ;; *) found="$found $n" ;; esac ;; esac; done
  done
  printf '%s' "${found# }"
}

cmd_config() {
  local sub="${1:-list}" key val reason json=0 a rest=()
  [ "$#" -gt 0 ] && shift
  for a in "$@"; do
    if [ "$a" = "--json" ]; then json=1; else rest+=("$a"); fi
  done
  case "$sub" in
    --json) sub=list; json=1 ;;
  esac
  case "$sub" in
    list)
      if [ "$json" = 1 ]; then config_list_json; else config_list_plain; fi
      ;;
    get)
      key="${rest[0]:-}"
      [ -n "$key" ] || { say "usage: studio config get KEY"; return 2; }
      key="$(config_canonical "$key")"
      schema_has "$key" || { say "unknown key: $key"; return 2; }
      config_effective "$key"
      printf '\n'
      ;;
    set)
      if [ "${#rest[@]}" -ne 2 ]; then say "usage: studio config set KEY VALUE (use \"\" for an empty value)"; return 2; fi
      key="$(config_canonical "${rest[0]}")"
      val="${rest[1]}"
      schema_has "$key" || { say "unknown key: $key (see: studio config list)"; return 2; }
      # A cli-only key is the Director's, at a terminal: never from an agent or CI session (accident protection,
      # lib/agent-markers.js; the Console refuses these keys with 403 already).
      if [ "$(schema_field "$key" 6)" = cli-only ]; then
        local markers
        markers="$(config_agent_markers)"
        if [ -n "$markers" ]; then
          say "studio config set $key refused: this looks like an agent or CI session (${markers// /, } set). $key is cli-only: only the Director sets it, at a terminal."
          return 1
        fi
      fi
      if ! reason="$(config_validate "$key" "$val")"; then
        say "invalid value for $key: $reason"
        return 2
      fi
      config_write "$key" "$val" || { say "could not write $CONFIG_FILE"; return 1; }
      say "set $key"
      ;;
    *)
      say "usage: studio config [list [--json] | get KEY | set KEY VALUE]"
      return 2
      ;;
  esac
}
