# shellcheck shell=bash
# studio review: run the configured Code Reviewer(s) on a GitHub PR and post findings.
# Sourced by bin/studio. Needs REPO, say, have, config_effective, config_validate.
# Bash 3.2 compatible.
#
#   studio review <pr> [--no-post] [--sha FULL-SHA] [--prompt code|security] [--json-out FILE] [--confined]
#                      [--marker studio-review:<kind>:<sha>:<nonce>]
#     --marker    a hidden line (an HTML comment) in the posted review's body, so studio product pr can find a review
#                 it posted before a crash kept its id: fixed format only (the kind, the head, a 32-hex nonce)
#     --sha       review only when the PR head is exactly this commit (exit 5 otherwise; nothing is run or posted)
#     --prompt    code (review/prompt.md, the default) or security (review/security-prompt.md); same output format
#     --json-out  also write the result as JSON to FILE (studio product pr stores the findings by severity):
#                 {v: 1, pr, sha, prompt, confined, results: [{reviewer, model, ok, parsed, secret, posted, reviewId,
#                 counts, findings}]}
#     --confined  for code nobody here wrote (studio product pr): the Claude reviewer only, in a throwaway export of
#                 the reviewed tree (no .git, links as plain files), with file tools confined to it (claude
#                 --restricted, Read/Grep/Glob only, no MCP, no web) and, on macOS, under sandbox-exec, which denies
#                 every file read but the system, Claude Code's install, the tree and the login keychain
#                 (review_profile).
#                 Codex is never used here: its read-only sandbox still reads the whole disk and runs commands.
#
# Every reviewer's output goes through lib/review-guard.js before anything is posted or stored: only exactly one
# JSON array parses; findings are cleaned, bounded and defanged; a credential shape anywhere posts a fixed line only
# (exit 6). Unparsed output is never posted either: a fixed line says so.

REVIEW_TMP=""
REVIEW_TOP=""
REVIEW_TREE=""
REVIEW_UNCERTAIN=false
REVIEW_CONFINED_TREE=""

review_cleanup() {
  [ -n "$REVIEW_TREE" ] && rm -rf "$REVIEW_TREE"
  REVIEW_TREE=""
  [ -n "$REVIEW_TMP" ] || return 0
  if [ -n "$REVIEW_TOP" ] && [ -d "$REVIEW_TMP/wt" ]; then
    review_git "$REVIEW_TOP" worktree remove --force "$REVIEW_TMP/wt" >/dev/null 2>&1 || true
    review_git "$REVIEW_TOP" worktree prune >/dev/null 2>&1 || true
  fi
  rm -rf "$REVIEW_TMP"
  REVIEW_TMP=""
}

# review_valid_lines DIFF_FILE: print "path<TAB>line" for every new-file line in the diff.
review_valid_lines() {
  awk '
    o == 0 && n == 0 && /^\+\+\+ / { p = substr($0, 5); if (p == "/dev/null") p = ""; else sub(/^b\//, "", p); next }
    o == 0 && n == 0 && /^@@ / {
      h = $0; sub(/^@@ -/, "", h); split(h, parts, " ")
      old = parts[1]; nw = parts[2]; sub(/^\+/, "", nw)
      split(old, oa, ","); split(nw, na, ",")
      o = (oa[2] == "" ? 1 : oa[2] + 0); n = (na[2] == "" ? 1 : na[2] + 0); ln = na[1] + 0
      next
    }
    o > 0 || n > 0 {
      c = substr($0, 1, 1)
      if (c == " ") { print p "\t" ln; ln++; o--; n-- }
      else if (c == "+") { print p "\t" ln; ln++; n-- }
      else if (c == "-") { o-- }
    }
  ' "$1"
}

# review_prompt BASE_SHA [FILE]: print the reviewer prompt (review/prompt.md, or FILE) with the base filled in.
review_prompt() {
  local text
  text="$(cat "${2:-$REPO/review/prompt.md}")"
  printf '%s\n' "${text//\{\{BASE\}\}/$1}"
}

# The variables a reviewer never gets: API keys (the reviewers run on the Director's subscriptions, never a paid
# key) and GitHub tokens (a reviewer reads the checkout; it never needs the API).
REVIEW_UNSET=(-u ANTHROPIC_API_KEY -u ANTHROPIC_AUTH_TOKEN -u OPENAI_API_KEY -u CODEX_API_KEY -u GH_TOKEN -u GITHUB_TOKEN -u GH_ENTERPRISE_TOKEN -u GITHUB_ENTERPRISE_TOKEN)

# review_run LABEL WORKTREE PROMPT_FILE OUT_FILE: run one reviewer. Output text lands in OUT_FILE.
review_run() {
  local label="$1" wt="$2" prompt="$3" out="$4" model rc=0
  [ "$label" = claude ] && prompt="$REVIEW_TMP/prompt.claude.md"
  if [ "$label" = codex ]; then
    model="${STUDIO_CODEX_MODEL:-}"
    local args=(exec --sandbox read-only --ephemeral --color never -C "$wt" -o "$out")
    [ -n "$model" ] && args+=(-m "$model")
    args+=(-)
    # STUDIO_AGENT=1 marks the harness's own agent sessions: studio confirm and dashboard-tier answers refuse them.
    env "${REVIEW_UNSET[@]}" STUDIO_AGENT=1 codex "${args[@]}" <"$prompt" >"$out.log" 2>&1 || rc=$?
  else
    model="$(config_effective STUDIO_CLAUDE_REVIEW_MODEL)"
    # Subscription login only: drop any API credentials from the environment.
    # No shell tool: git diff and git log accept --output=<path>, which writes files.
    # The diff is handed over as a file inside the worktree instead.
    (cd "$wt" && env "${REVIEW_UNSET[@]}" STUDIO_AGENT=1 claude -p \
      --model "$model" \
      --tools "Read,Grep,Glob" \
      --allowedTools "Read,Grep,Glob" \
      --permission-mode dontAsk --no-session-persistence --strict-mcp-config \
      <"$prompt" >"$out" 2>"$out.log") || rc=$?
  fi
  return "$rc"
}

# review_profile TREE: the sandbox-exec profile of a confined review (macOS). File reads and writes are denied by
# default. Reads are allowed only for what the reviewer needs to run: the system (/System, /usr, /bin, /sbin, /dev,
# public TLS certificates, hosts, resolv.conf, localtime, time zones), Claude Code's own install folder, the
# throwaway tree (its exported files, its settings, its temp folder) and the one file of the home folder its login
# needs (the login keychain; without it Claude Code says "Not logged in"). Metadata only (that the folder exists,
# never its listing or files) for /, /private, /tmp, /etc, /var (without /var its requests to the model endpoint
# hang), the home folder, ~/Library and ~/Library/Keychains. Nothing else of the home folder (no
# ~/.claude: no transcripts, history or other settings), no other folder of /private/tmp or /var/folders, no
# /Users/Shared, no /Volumes. Writes: /dev and the tree's temp folder only. The network stays open (Claude's model
# endpoint): the reviewer has no network tool. Checked against Claude Code 2.1.352.
review_profile() {
  local tree="$1" home bin bindir p
  # The sandbox matches real paths (/tmp is /private/tmp on macOS): every path is resolved first.
  home="$(cd "$HOME" 2>/dev/null && pwd -P)" || return 1
  bin="$(command -v claude)" || return 1
  bin="$(realpath "$bin" 2>/dev/null || printf '%s' "$bin")"
  bindir="$(dirname "$bin")"
  for p in "$home" "$bindir" "$tree"; do
    case "$p" in *[!A-Za-z0-9_./@+-]*) return 1 ;; esac
  done
  # Claude Code's own install folder (a Homebrew cask's version folder, the native installer's versions folder). A
  # binary in a broad folder (a bin folder, the home folder or one just below it) gets only itself, not its neighbours.
  case "$bindir" in / | /usr | /usr/local | /usr/lib | /usr/share | /bin | /sbin | /opt | /opt/homebrew | /opt/homebrew/lib | */bin | */sbin | */lib | */node_modules | */Caskroom | "$home" | "$home"/.local | "$home"/.local/share) bindir="$bin" ;; esac
  case "${bindir#"$home"/}" in */*) ;; *) [ "$bindir" != "${bindir#"$home"/}" ] && bindir="$bin" ;; esac
  printf '(version 1)\n(allow default)\n(deny file-read* file-write*)\n'
  printf '(allow file-read* (literal "/") (subpath "/System") (subpath "/usr") (subpath "/bin") (subpath "/sbin") (subpath "/dev") (subpath "/private/etc/ssl") (literal "/private/etc/hosts") (literal "/private/etc/resolv.conf") (literal "/private/etc/localtime") (subpath "/private/var/db/timezone"))\n'
  printf '(allow file-read* (subpath "%s") (subpath "%s") (literal "%s/Library/Keychains/login.keychain-db"))\n' "$bindir" "$tree" "$home"
  printf '(allow file-read-metadata (literal "/private") (literal "/private/tmp") (literal "/tmp") (literal "/private/etc") (literal "/etc") (literal "/var") (literal "/private/var") (literal "%s") (literal "%s/Library") (literal "%s/Library/Keychains"))\n' "$home" "$home" "$home"
  printf '(allow file-write* (subpath "/dev") (subpath "%s/tmp"))\n' "$tree"
}

# review_git DIR ARGS...: git for everything that touches the reviewed commit outside a reviewer's sandbox. Only the
# repository's own config is read (no system or global file, so no filter driver installed for the user, such as
# Git LFS's, applies), no system attributes file and no core.attributesFile; no hooks, no fsmonitor. With
# review_git_config_ok, no config git reads here defines a filter, textconv or external diff driver, so attributes
# a commit carries (.gitattributes) name nothing that runs: no program runs while the commit is written out or diffed.
review_git() {
  local dir="$1"
  shift
  env -u GIT_CONFIG_PARAMETERS -u GIT_CONFIG_COUNT -u GIT_EXTERNAL_DIFF GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null GIT_ATTR_NOSYSTEM=1 \
    git -C "$dir" -c core.hooksPath=/dev/null -c core.fsmonitor= -c core.attributesFile=/dev/null -c core.symlinks=false \
    -c diff.external= "$@"
}

# review_git_config_ok: the reviewed repository's own config (with its includes) names nothing that runs a program
# on checkout or diff; otherwise the review is refused. Prints the first such name.
review_git_config_ok() {
  local bad
  # The repository's own files only (review_git's overrides would be listed too).
  bad="$(env -u GIT_CONFIG_PARAMETERS -u GIT_CONFIG_COUNT GIT_CONFIG_NOSYSTEM=1 GIT_CONFIG_GLOBAL=/dev/null git -C "$REVIEW_TOP" config --includes --name-only --list 2>/dev/null | grep -Ei '^(filter\..*|diff\..*\.(textconv|command)|merge\..*\.driver|core\.(fsmonitor|hookspath|attributesfile))$' | head -n 1)" || true
  [ -z "$bad" ] && return 0
  printf '%s\n' "$bad"
  return 1
}

# review_export TREE: the PR head's files, from the objects of that commit, into TREE/src (review_git, so no driver,
# hook or fsmonitor runs): no .git, no worktree, symbolic links as plain files holding their target text.
review_export() {
  local tree="$1" idx="$REVIEW_TMP/export.index"
  mkdir -p "$tree/src" "$tree/tmp" || return 1
  GIT_INDEX_FILE="$idx" review_git "$REVIEW_TOP" read-tree "$sha" || return 1
  GIT_INDEX_FILE="$idx" review_git "$REVIEW_TOP" checkout-index -a -f --prefix="$tree/src/" || return 1
}

# review_confined_prepare MODEL TREE PROFILE_FILE: everything a confined review runs with. TREE is resolved first
# (REVIEW_CONFINED_TREE; mktemp names /tmp/..., and the sandbox matches real paths, /private/tmp/... on macOS:
# with the name as given the reviewer could not even read its working folder). Writes the sandbox profile to
# PROFILE_FILE and the reviewer's settings into the tree (which the profile lets it read, outside src, its file
# tools' folder), and sets REVIEW_ARGV to the claude arguments. The prompt comes on stdin, so no positional follows
# --tools or --allowedTools (both take several values). studio selftest product-flow runs exactly this against the
# real binary.
REVIEW_CONFINED_SETTINGS='{"permissions":{"deny":["Read(~/**)","Bash","WebFetch","WebSearch","Edit","Write","NotebookEdit"]},"disableAllHooks":true}'
review_confined_prepare() {
  local model="$1" tree
  tree="$(cd "$2" 2>/dev/null && pwd -P)" || return 1
  REVIEW_CONFINED_TREE="$tree"
  review_profile "$tree" >"$3" || return 1
  printf '%s\n' "$REVIEW_CONFINED_SETTINGS" >"$tree/claude.settings.json" || return 1
  REVIEW_ARGV=(-p
    --model "$model" --restricted --safe-mode --strict-mcp-config
    --tools "Read,Grep,Glob" --allowedTools "Read,Grep,Glob"
    --settings "$tree/claude.settings.json"
    --permission-mode dontAsk --no-session-persistence)
}

# review_run_confined TREE PROMPT_FILE OUT_FILE: the Claude reviewer, confined to TREE/src (see the header).
review_run_confined() {
  local tree prompt="$2" out="$3" model bin rc=0
  model="$(config_effective STUDIO_CLAUDE_REVIEW_MODEL)"
  [ "$(uname -s)" = Darwin ] && [ -x /usr/bin/sandbox-exec ] || { say "a confined review needs macOS's sandbox-exec; this machine has none, so nothing was reviewed"; return 1; }
  review_confined_prepare "$model" "$1" "$REVIEW_TMP/claude.sb" || { say "could not write the review sandbox profile or the reviewer's settings"; return 1; }
  tree="$REVIEW_CONFINED_TREE"
  bin="$(command -v claude)"
  bin="$(realpath "$bin" 2>/dev/null || printf '%s' "$bin")"
  # CLAUDE_CODE_TMPDIR: Claude Code's own temp folder (by default /tmp/claude-<uid>, shared with other sessions).
  (cd "$tree/src" && env "${REVIEW_UNSET[@]}" -u ANTHROPIC_BASE_URL STUDIO_AGENT=1 TMPDIR="$tree/tmp" CLAUDE_CODE_TMPDIR="$tree/tmp" /usr/bin/sandbox-exec -f "$REVIEW_TMP/claude.sb" "$bin" "${REVIEW_ARGV[@]}" \
    <"$prompt" >"$out" 2>"$out.log") || rc=$?
  return "$rc"
}

# review_guard FILE: lib/review-guard.js on one reviewer's raw output: one JSON line
# {parsed, secret, kind, findings, counts}. Fails (status 1) when the guard cannot run: the caller posts nothing.
review_guard() {
  env -u NODE_OPTIONS node "$REPO/lib/review-guard.js" parse "$1"
}

# review_payload HEADER SHA FINDINGS VALID: print the review JSON payload.
review_payload() {
  jq -n --arg header "$1" --arg sha "$2" --argjson f "$3" --argjson valid "$4" '
    def fmt: "**[\(.severity)] \(.title)**\n\n\(.body)";
    def loc: if .line != null then "\(.path):\(.line)" else .path end;
    ($f | map(select(.line != null and ((.path + "\t" + (.line | tostring)) as $k | ($valid | index($k)) != null)))) as $inline
    | ($f - $inline) as $rest
    | {
        commit_id: $sha,
        event: "COMMENT",
        body: ($header
          + (if ($f | length) == 0 then "\n\nNo defects found."
             else "\n\nFindings: \($f | map(select(.severity == "high")) | length) high, \($f | map(select(.severity == "medium")) | length) medium, \($f | map(select(.severity == "low")) | length) low."
               + (if ($rest | length) > 0 then "\n\n### Findings not tied to changed lines\n\n" + ($rest | map("- **[\(.severity)] \(.title)** (`\(loc)`)\n  \(.body | gsub("\n"; "\n  "))") | join("\n")) else "" end)
             end)),
        comments: ($inline | map({path: .path, line: .line, side: "RIGHT", body: fmt}))
      }'
}

# review_payload_fixed HEADER SHA TEXT: a review with fixed text only (nothing a reviewer wrote).
review_payload_fixed() {
  jq -n --arg header "$1" --arg sha "$2" --arg text "$3" '{commit_id: $sha, event: "COMMENT", body: ($header + "\n\n" + $text), comments: []}'
}

# review_stamp FILE STATE FINDINGS: with --marker, append to the review body what the harness kept of this review, as
# one hidden fixed-format line: studio-findings:v1:<ok|secret|unparsed|omitted>:<base64 of the cleaned findings>, so
# studio product pr can read back exactly what was posted after a crash (never by running the reviewer again). A
# body that would pass GitHub's size limit carries "omitted" and no findings: the harness then fails closed.
review_stamp() {
  local file="$1" state="$2" f="$3"
  [ -n "$marker" ] || return 0
  jq --arg st "$state" --argjson f "$f" '
    ($f | tojson | @base64) as $b
    | if $st == "ok" and ((.body | length) + ($b | length)) > 60000 then .body += "\n<!-- studio-findings:v1:omitted: -->"
      elif $st == "ok" then .body += "\n<!-- studio-findings:v1:ok:\($b) -->"
      else .body += "\n<!-- studio-findings:v1:\($st): -->" end' "$file" >"$file.stamped" && mv "$file.stamped" "$file"
}

# review_head_still PR SHA: the pull request's head is still SHA, read again just before posting.
review_head_still() {
  local now
  now="$(gh pr view "$1" --json headRefOid 2>/dev/null | jq -r '.headRefOid // empty')" || return 1
  [ "$now" = "$2" ]
}

# review_post PR PAYLOAD_FILE FALLBACK_FILE: post one review. Only when GitHub rejects the
# inline positions (HTTP 422) retry once with the FALLBACK_FILE, which has every finding in the body.
# The new review's id lands in PAYLOAD_FILE.id (empty when GitHub did not say).
# A failure is definite only when GitHub answered with a 4xx (the review was refused); anything else (no answer, a
# timeout, a 5xx) may have landed, and REVIEW_UNCERTAIN says so in the result, so studio product pr looks for it on
# GitHub by its marker before posting again.
review_post() {
  local pr="$1" payload="$2" fallback="$3" resp url errf="$2.err"
  : >"$payload.id"
  REVIEW_UNCERTAIN=false
  if ! resp="$(gh api "repos/{owner}/{repo}/pulls/$pr/reviews" --method POST --input "$payload" 2>"$errf")"; then
    if ! grep -q 'HTTP 422' "$errf" 2>/dev/null; then
      grep -Eq 'HTTP 4[0-9][0-9]' "$errf" 2>/dev/null || REVIEW_UNCERTAIN=true
      return 1
    fi
    if ! resp="$(gh api "repos/{owner}/{repo}/pulls/$pr/reviews" --method POST --input "$fallback" 2>"$errf")"; then
      grep -Eq 'HTTP 4[0-9][0-9]' "$errf" 2>/dev/null || REVIEW_UNCERTAIN=true
      return 1
    fi
  fi
  url="$(printf '%s' "$resp" | jq -r '.html_url // empty' 2>/dev/null || true)"
  printf '%s' "$resp" | jq -r '(.id // empty) | select(type == "number") | floor' >"$payload.id" 2>/dev/null || : >"$payload.id"
  [ -s "$payload.id" ] || REVIEW_UNCERTAIN=true
  [ -n "$url" ] && say "posted  $url"
  return 0
}

# review_result LABEL MODEL OK PARSED POSTED ID FINDINGS [SECRET]: one result line for --json-out. An unknown
# severity counts as high.
review_result() {
  jq -nc --arg reviewer "$1" --arg model "$2" --argjson ok "$3" --argjson parsed "$4" --argjson posted "$5" --arg id "$6" --argjson f "$7" --argjson secret "${8:-false}" --argjson uncertain "${REVIEW_UNCERTAIN:-false}" '
    {reviewer: $reviewer, model: $model, ok: $ok, parsed: $parsed, secret: $secret, posted: $posted, uncertain: $uncertain,
     reviewId: (if $id == "" then null else ($id | tonumber) end),
     counts: {high: ($f | map(select(.severity == "high" or .severity == "unknown")) | length), medium: ($f | map(select(.severity == "medium")) | length), low: ($f | map(select(.severity == "low")) | length)},
     findings: $f}' >>"$REVIEW_TMP/results.jsonl"
}

cmd_review() {
  local pr="" post=1 a reviewer reason rc=0 info sha base basesha wt label model header want="" kind=code jsonout="" promptfile confined=0 tree="" marker=""
  local usage="usage: studio review <pr-number> [--no-post] [--sha FULL-SHA] [--prompt code|security] [--json-out FILE] [--confined] [--marker MARKER]"
  while [ $# -gt 0 ]; do
    a="$1"
    case "$a" in
      --no-post) post=0 ;;
      --confined) confined=1 ;;
      --sha | --prompt | --json-out | --marker)
        [ $# -ge 2 ] || { say "$usage"; return 2; }
        case "$a" in
          --marker) marker="$2" ;;
          --sha) want="$2" ;;
          --prompt) kind="$2" ;;
          --json-out) jsonout="$2" ;;
        esac
        shift
        ;;
      -*) say "unknown option: $a"; return 2 ;;
      *) [ -z "$pr" ] || { say "$usage"; return 2; }; pr="$a" ;;
    esac
    shift
  done
  case "$pr" in
    "" | *[!0-9]*) say "$usage"; return 2 ;;
  esac
  case "$want" in
    "") ;;
    *[!0-9a-f]*) say "--sha must be the full 40-character commit id"; return 2 ;;
    *) [ "${#want}" = 40 ] || { say "--sha must be the full 40-character commit id"; return 2; } ;;
  esac
  case "$kind" in
    code) promptfile="$REPO/review/prompt.md" ;;
    security) promptfile="$REPO/review/security-prompt.md" ;;
    *) say "--prompt is code or security"; return 2 ;;
  esac
  if [ -n "$marker" ] && ! printf '%s' "$marker" | grep -Eq '^studio-review:(code|security):[0-9a-f]{40}:[0-9a-f]{32}$'; then
    say "--marker is studio-review:<code|security>:<40-hex sha>:<32-hex nonce>"
    return 2
  fi
  case "$jsonout" in
    "" | /*) ;;
    *) say "--json-out needs an absolute path"; return 2 ;;
  esac
  reviewer="$(config_effective STUDIO_REVIEWER)"
  if ! reason="$(config_validate STUDIO_REVIEWER "$reviewer")"; then
    say "STUDIO_REVIEWER is invalid ($reviewer): $reason"
    return 2
  fi
  # A confined review is the Claude reviewer's alone (see the header), whatever STUDIO_REVIEWER says.
  [ "$confined" = 1 ] && reviewer=claude
  if [ "$reviewer" = none ]; then
    say "STUDIO_REVIEWER is none: no second review requested."
    return 0
  fi
  for a in git gh jq node; do
    have "$a" || { say "$a not on PATH. Install it with: brew install $a"; return 1; }
  done
  case "$reviewer" in codex | both) have codex || { say "codex not on PATH. Install it with: $(os_cli_install_hint codex)"; return 1; } ;; esac
  case "$reviewer" in claude | both) have claude || { say "claude not on PATH. Install it with: $(os_cli_install_hint claude-code)"; return 1; } ;; esac

  REVIEW_TOP="$(git rev-parse --show-toplevel 2>/dev/null)" || { say "not inside a git repository"; return 1; }
  info="$(gh pr view "$pr" --json headRefOid,baseRefName 2>/dev/null)" || { say "could not read PR #$pr with gh (is gh authenticated, and is this the right repository?)"; return 1; }
  sha="$(printf '%s' "$info" | jq -r '.headRefOid // empty')"
  base="$(printf '%s' "$info" | jq -r '.baseRefName // empty')"
  [ -n "$sha" ] && [ -n "$base" ] || { say "PR #$pr has no head or base information"; return 1; }

  REVIEW_TMP="$(mktemp -d "${TMPDIR:-/tmp}/studio-review.XXXXXX")" || return 1
  trap review_cleanup EXIT
  trap 'review_cleanup; exit 130' INT TERM

  if git -C "$REVIEW_TOP" fetch --quiet origin "refs/pull/$pr/head" 2>/dev/null; then
    sha="$(git -C "$REVIEW_TOP" rev-parse FETCH_HEAD)"
  elif ! git -C "$REVIEW_TOP" cat-file -e "$sha^{commit}" 2>/dev/null; then
    say "could not fetch the head of PR #$pr from origin"
    return 1
  fi
  if [ -n "$want" ] && [ "$sha" != "$want" ]; then
    say "the head of PR #$pr is $sha, not $want; nothing was reviewed"
    return 5
  fi
  git -C "$REVIEW_TOP" fetch --quiet origin "$base" 2>/dev/null || { say "could not fetch base branch $base from origin"; return 1; }
  basesha="$(git -C "$REVIEW_TOP" rev-parse FETCH_HEAD)"

  local valid bad
  if ! bad="$(review_git_config_ok)"; then
    say "refusing to review: this repository's own git config sets $bad, which could run a program on checkout or diff"
    return 1
  fi
  # The ordinary review: a worktree made without a checkout, its files written by review_git (no driver runs). A
  # confined review makes none: its tree is exported from the objects (review_export).
  wt=""
  if [ "$confined" != 1 ]; then
    wt="$REVIEW_TMP/wt"
    review_git "$REVIEW_TOP" worktree add --quiet --no-checkout --detach "$wt" "$sha" >/dev/null 2>&1 || { say "could not create a worktree for PR #$pr"; return 1; }
    if ! { review_git "$wt" read-tree "$sha" && review_git "$wt" checkout-index -a -f; }; then
      say "could not write the worktree for PR #$pr"
      return 1
    fi
  fi
  if ! review_git "$REVIEW_TOP" merge-base "$basesha" "$sha" >/dev/null 2>&1; then
    say "no merge base between the PR head and $base; refusing to review"
    return 1
  fi
  if ! review_git "$REVIEW_TOP" -c core.quotepath=false diff --no-color --no-ext-diff --no-textconv --unified=3 "$basesha...$sha" >"$REVIEW_TMP/pr.diff" 2>/dev/null; then
    say "git diff failed for PR #$pr; refusing to review"
    return 1
  fi
  valid="$(review_valid_lines "$REVIEW_TMP/pr.diff" | jq -R -s -c 'split("\n") | map(select(length > 0))')" || { say "could not read the PR diff"; return 1; }
  if [ "$confined" = 1 ]; then
    # Outside the home folder, which the sandbox denies (TMPDIR often lies inside it).
    tree="$(mktemp -d /tmp/studio-review-tree.XXXXXX)" || return 1
    REVIEW_TREE="$tree"
    tree="$(cd "$tree" && pwd -P)" || return 1
    review_export "$tree" || { say "could not export the PR head for a confined review"; return 1; }
    cp "$REVIEW_TMP/pr.diff" "$tree/src/.studio-pr.diff"
  fi
  review_prompt "$basesha" "$promptfile" >"$REVIEW_TMP/prompt.md"
  : >"$REVIEW_TMP/results.jsonl"

  case "$reviewer" in both) set -- codex claude ;; *) set -- "$reviewer" ;; esac
  for label in "$@"; do
    if [ "$label" = codex ]; then
      model="${STUDIO_CODEX_MODEL:-default}"
      header="Second review by Codex (model: $model) — automated, posted by studio review"
    else
      model="$(config_effective STUDIO_CLAUDE_REVIEW_MODEL)"
      header="Second review by Claude (model: $model) — automated, posted by studio review"
    fi
    [ "$kind" = security ] && header="${header/Second review/Security review}"
    [ -n "$marker" ] && header="$header"$'\n\n'"<!-- $marker -->"
    local out="$REVIEW_TMP/$label.out" payload="$REVIEW_TMP/$label.json" findings summary
    if [ "$label" = claude ]; then
      [ "$confined" = 1 ] || cp "$REVIEW_TMP/pr.diff" "$wt/.studio-pr.diff"
      { cat "$REVIEW_TMP/prompt.md"; printf '\nYou have no shell. The output of that git diff command is in the file .studio-pr.diff in the current directory. Read it, and read other files for context.\n'; } >"$REVIEW_TMP/prompt.claude.md"
    fi
    local parsed=true secret=false guard ran=0
    REVIEW_UNCERTAIN=false
    if [ "$confined" = 1 ]; then
      review_run_confined "$tree" "$REVIEW_TMP/prompt.claude.md" "$out" && ran=1
    else
      review_run "$label" "$wt" "$REVIEW_TMP/prompt.md" "$out" && ran=1
    fi
    if [ "$ran" = 0 ]; then
      say "FAIL    $label reviewer did not complete"
      review_result "$label" "$model" false false false "" "[]"
      rc=3
      continue
    fi
    if [ ! -s "$out" ]; then
      say "FAIL    $label reviewer produced no output"
      review_result "$label" "$model" false false false "" "[]"
      rc=3
      continue
    fi
    if ! guard="$(review_guard "$out")"; then
      say "FAIL    the $label reviewer's output could not be checked; nothing was posted"
      review_result "$label" "$model" false false false "" "[]"
      rc=3
      continue
    fi
    findings="$(printf '%s' "$guard" | jq -c '.findings')"
    if [ "$(printf '%s' "$guard" | jq -r '.secret')" = true ]; then
      review_payload_fixed "$header" "$sha" "The reviewer's output looked like it held a credential, so none of it is posted or kept. The Product Director decides what happens next." >"$payload"
      review_stamp "$payload" secret "[]" || return 1
      cp "$payload" "$payload.plain"
      summary="held: the output looked like it held a credential ($(printf '%s' "$guard" | jq -r '.kind'))"
      secret=true
      parsed=false
      findings="[]"
    elif [ "$(printf '%s' "$guard" | jq -r '.parsed')" = true ]; then
      review_payload "$header" "$sha" "$findings" "$valid" >"$payload"
      review_payload "$header" "$sha" "$findings" "[]" >"$payload.plain"
      review_stamp "$payload" ok "$findings" && review_stamp "$payload.plain" ok "$findings" || return 1
      summary="$(printf '%s' "$guard" | jq -r '"\(.counts.high) high, \(.counts.medium) medium, \(.counts.low) low"')"
    else
      review_payload_fixed "$header" "$sha" "**unparsed**: the reviewer's output was not exactly one JSON array of findings, so none of it is posted." >"$payload"
      review_stamp "$payload" unparsed "[]" || return 1
      cp "$payload" "$payload.plain"
      summary="unparsed output"
      parsed=false
      findings="[]"
    fi
    if [ "$post" = 0 ]; then
      say "would post to PR #$pr ($label):"
      jq . "$payload"
      say "review $label: $summary (not posted)"
      review_result "$label" "$model" true "$parsed" false "" "$findings" "$secret"
    elif ! review_head_still "$pr" "$sha"; then
      # The pull request moved on while the reviewer ran: a review of the old head is not posted.
      say "the head of PR #$pr moved while the $label reviewer ran; nothing was posted"
      review_result "$label" "$model" true "$parsed" false "" "$findings" "$secret"
      rc=5
    elif review_post "$pr" "$payload" "$payload.plain"; then
      say "review $label: $summary (posted to PR #$pr)"
      review_result "$label" "$model" true "$parsed" true "$(cat "$payload.id" 2>/dev/null)" "$findings" "$secret"
    else
      say "FAIL    could not post the $label review to PR #$pr"
      review_result "$label" "$model" true "$parsed" false "" "$findings" "$secret"
      rc=4
    fi
    [ "$secret" = true ] && [ "$rc" = 0 ] && rc=6
  done
  if [ -n "$jsonout" ]; then
    if ! { jq -s --argjson pr "$pr" --arg sha "$sha" --arg prompt "$kind" --argjson confined "$([ "$confined" = 1 ] && echo true || echo false)" '{v: 1, pr: $pr, sha: $sha, prompt: $prompt, confined: $confined, results: .}' "$REVIEW_TMP/results.jsonl" >"$jsonout.tmp" && mv "$jsonout.tmp" "$jsonout"; }; then
      say "FAIL    could not write $jsonout"
      rc=4
    fi
  fi
  review_cleanup
  return "$rc"
}
