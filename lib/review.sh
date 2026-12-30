# shellcheck shell=bash
# studio review: run the configured Code Reviewer(s) on a GitHub PR and post findings.
# Sourced by bin/studio. Needs REPO, say, have, config_effective, config_validate.
# Bash 3.2 compatible.
#
#   studio review <pr> [--no-post] [--sha FULL-SHA] [--prompt code|security] [--json-out FILE]
#     --sha       review only when the PR head is exactly this commit (exit 5 otherwise; nothing is run or posted)
#     --prompt    code (review/prompt.md, the default) or security (review/security-prompt.md); same output format
#     --json-out  also write the result as JSON to FILE (studio product pr stores the findings by severity):
#                 {v: 1, pr, sha, prompt, results: [{reviewer, model, ok, parsed, posted, reviewId, counts, findings}]}

REVIEW_TMP=""
REVIEW_TOP=""

review_cleanup() {
  [ -n "$REVIEW_TMP" ] || return 0
  if [ -n "$REVIEW_TOP" ] && [ -d "$REVIEW_TMP/wt" ]; then
    git -C "$REVIEW_TOP" worktree remove --force "$REVIEW_TMP/wt" >/dev/null 2>&1 || true
    git -C "$REVIEW_TOP" worktree prune >/dev/null 2>&1 || true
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

# review_slice TEXT: from the first [ to the last ].
review_slice() {
  local s="$1"
  case "$s" in *\[*) ;; *) return 1 ;; esac
  case "$s" in *\]*) ;; *) return 1 ;; esac
  s="[${s#*\[}"
  printf '%s' "${s%\]*}]"
}

# review_parse FILE: print normalized findings JSON (compact array). Return 1 when unparsable.
review_parse() {
  local raw cand ok='type == "array" and (length == 0 or any(.[]; type == "object"))'
  raw="$(cat "$1")"
  for cand in "$raw" "$(review_slice "$raw" 2>/dev/null || true)"; do
    [ -n "$cand" ] || continue
    if printf '%s' "$cand" | jq -e "$ok" >/dev/null 2>&1; then
      printf '%s' "$cand" | jq -c '
        [ .[] | select(type == "object") | {
            path: ((.path // "") | tostring),
            line: ((.line // null) | if type == "number" then floor elif type == "string" then (tonumber? // null) else null end),
            severity: ((.severity // "low") | tostring | ascii_downcase | if . == "high" or . == "medium" or . == "low" then . else "low" end),
            title: ((.title // "(untitled)") | tostring),
            body: ((.body // "") | tostring) } ]
        | sort_by(if .severity == "high" then 0 elif .severity == "medium" then 1 else 2 end)
        | .[:10]'
      return 0
    fi
  done
  return 1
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

# review_payload_unparsed HEADER SHA RAW_FILE
review_payload_unparsed() {
  jq -n --arg header "$1" --arg sha "$2" --rawfile raw "$3" '
    {commit_id: $sha, event: "COMMENT",
     body: ($header + "\n\n**unparsed**: the reviewer output was not a JSON array. Raw output:\n\n````\n" + $raw[:60000] + "\n````"),
     comments: []}'
}

# review_post PR PAYLOAD_FILE FALLBACK_FILE: post one review. Only when GitHub rejects the
# inline positions (HTTP 422) retry once with the FALLBACK_FILE, which has every finding in the body.
# The new review's id lands in PAYLOAD_FILE.id (empty when GitHub did not say).
review_post() {
  local pr="$1" payload="$2" fallback="$3" resp url errf="$2.err"
  : >"$payload.id"
  if ! resp="$(gh api "repos/{owner}/{repo}/pulls/$pr/reviews" --method POST --input "$payload" 2>"$errf")"; then
    grep -q 'HTTP 422' "$errf" 2>/dev/null || return 1
    resp="$(gh api "repos/{owner}/{repo}/pulls/$pr/reviews" --method POST --input "$fallback" 2>/dev/null)" || return 1
  fi
  url="$(printf '%s' "$resp" | jq -r '.html_url // empty' 2>/dev/null || true)"
  printf '%s' "$resp" | jq -r '(.id // empty) | select(type == "number") | floor' >"$payload.id" 2>/dev/null || : >"$payload.id"
  [ -n "$url" ] && say "posted  $url"
  return 0
}

# review_result LABEL MODEL OK PARSED POSTED ID FINDINGS: one result line for --json-out.
review_result() {
  jq -nc --arg reviewer "$1" --arg model "$2" --argjson ok "$3" --argjson parsed "$4" --argjson posted "$5" --arg id "$6" --argjson f "$7" '
    {reviewer: $reviewer, model: $model, ok: $ok, parsed: $parsed, posted: $posted,
     reviewId: (if $id == "" then null else ($id | tonumber) end),
     counts: {high: ($f | map(select(.severity == "high")) | length), medium: ($f | map(select(.severity == "medium")) | length), low: ($f | map(select(.severity == "low")) | length)},
     findings: $f}' >>"$REVIEW_TMP/results.jsonl"
}

cmd_review() {
  local pr="" post=1 a reviewer reason rc=0 info sha base basesha wt label model header want="" kind=code jsonout="" promptfile
  local usage="usage: studio review <pr-number> [--no-post] [--sha FULL-SHA] [--prompt code|security] [--json-out FILE]"
  while [ $# -gt 0 ]; do
    a="$1"
    case "$a" in
      --no-post) post=0 ;;
      --sha | --prompt | --json-out)
        [ $# -ge 2 ] || { say "$usage"; return 2; }
        case "$a" in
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
  case "$jsonout" in
    "" | /*) ;;
    *) say "--json-out needs an absolute path"; return 2 ;;
  esac
  reviewer="$(config_effective STUDIO_REVIEWER)"
  if ! reason="$(config_validate STUDIO_REVIEWER "$reviewer")"; then
    say "STUDIO_REVIEWER is invalid ($reviewer): $reason"
    return 2
  fi
  if [ "$reviewer" = none ]; then
    say "STUDIO_REVIEWER is none: no second review requested."
    return 0
  fi
  for a in git gh jq; do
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

  wt="$REVIEW_TMP/wt"
  # No hooks or fsmonitor of the reviewed repository run while its worktree is made.
  git -C "$REVIEW_TOP" -c core.hooksPath=/dev/null -c core.fsmonitor= worktree add --quiet --detach "$wt" "$sha" || { say "could not create a worktree for PR #$pr"; return 1; }

  local valid
  if ! git -C "$wt" merge-base "$basesha" "$sha" >/dev/null 2>&1; then
    say "no merge base between the PR head and $base; refusing to review"
    return 1
  fi
  if ! git -C "$wt" -c core.quotepath=false diff --no-color --unified=3 "$basesha...HEAD" >"$REVIEW_TMP/pr.diff" 2>/dev/null; then
    say "git diff failed for PR #$pr; refusing to review"
    return 1
  fi
  valid="$(review_valid_lines "$REVIEW_TMP/pr.diff" | jq -R -s -c 'split("\n") | map(select(length > 0))')" || { say "could not read the PR diff"; return 1; }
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
    local out="$REVIEW_TMP/$label.out" payload="$REVIEW_TMP/$label.json" findings summary
    if [ "$label" = claude ]; then
      cp "$REVIEW_TMP/pr.diff" "$wt/.studio-pr.diff"
      { cat "$REVIEW_TMP/prompt.md"; printf '\nYou have no shell. The output of that git diff command is in the file .studio-pr.diff in the current directory. Read it, and read other files for context.\n'; } >"$REVIEW_TMP/prompt.claude.md"
    fi
    local parsed=true
    if ! review_run "$label" "$wt" "$REVIEW_TMP/prompt.md" "$out"; then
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
    if findings="$(review_parse "$out")"; then
      review_payload "$header" "$sha" "$findings" "$valid" >"$payload"
      review_payload "$header" "$sha" "$findings" "[]" >"$payload.plain"
      summary="$(printf '%s' "$findings" | jq -r '"\(map(select(.severity == "high")) | length) high, \(map(select(.severity == "medium")) | length) medium, \(map(select(.severity == "low")) | length) low"')"
    else
      review_payload_unparsed "$header" "$sha" "$out" >"$payload"
      cp "$payload" "$payload.plain"
      summary="unparsed output"
      parsed=false
      findings="[]"
    fi
    if [ "$post" = 0 ]; then
      say "would post to PR #$pr ($label):"
      jq . "$payload"
      say "review $label: $summary (not posted)"
      review_result "$label" "$model" true "$parsed" false "" "$findings"
    elif review_post "$pr" "$payload" "$payload.plain"; then
      say "review $label: $summary (posted to PR #$pr)"
      review_result "$label" "$model" true "$parsed" true "$(cat "$payload.id" 2>/dev/null)" "$findings"
    else
      say "FAIL    could not post the $label review to PR #$pr"
      review_result "$label" "$model" true "$parsed" false "" "$findings"
      rc=4
    fi
  done
  if [ -n "$jsonout" ]; then
    if ! { jq -s --argjson pr "$pr" --arg sha "$sha" --arg prompt "$kind" '{v: 1, pr: $pr, sha: $sha, prompt: $prompt, results: .}' "$REVIEW_TMP/results.jsonl" >"$jsonout.tmp" && mv "$jsonout.tmp" "$jsonout"; }; then
      say "FAIL    could not write $jsonout"
      rc=4
    fi
  fi
  review_cleanup
  return "$rc"
}
