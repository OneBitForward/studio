# Repository health

`studio repo check` and Studio Console's **Health** section (one page per repository, under
`/health/repos/<owner>/<name>`) show, for every managed
GitHub repository, whether it meets the harness rules, and what the Product Director
has to fix by hand.

## Managed repositories

Per machine, not in Git: the setting `STUDIO_REPOS` (comma-separated `owner/name`).

```
studio repo add example-org/example-repo
studio repo remove example-org/example-repo
studio repo list
```

The setting is command-line only (the dashboard Settings page shows it read-only with these commands): removing a repository hides it from monitoring, so it needs the command line until approvals are tied to an identity. At most 20 repositories. Names follow GitHub's rules: owner 1 to 39 characters (letters, digits, `-`, not starting with `-`), name 1 to 100 characters (letters, digits, `_ . -`, not starting with `-` or `.`). `add` rejects exactly what `check` would skip.

## Check

```
studio repo check [owner/name] [--json]
```

Read-only: it only sends `GET` requests through `gh api`, plus, when the optional read-only GitHub token is stored,
a fixed list of `GET` requests with that token ([below](#the-read-only-github-token)). Exit code 1 when any check
fails, 0 otherwise. A repository whose name matches this checkout's `origin` is kind
`harness`; every other repository is kind `product`. The rules live in
`config/repo-rules.json`; the explanations (what, why, steps) in
`config/repo-checks.json`, keyed by check id.

Statuses: `pass`, `warn`, `fail`, `info`, and `manual` ("needs you"): a setting this
account is not allowed to read is never reported as passing.

What can and cannot be read with a non-admin account:

| Check | Source | Without admin rights |
| --- | --- | --- |
| Branch rules, required checks | `rules/branches/<default>` | readable |
| Ruleset enforcement | `rulesets/<id>` for each ruleset behind the rules | readable (`active` required, otherwise its rules do not count) |
| Ruleset bypass list | `bypass_actors` of the ruleset | hidden from non-admins, so `manual`; non-empty is a warning |
| Dependency graph | `dependency-graph/sbom` (200 on, 404 off) | readable |
| Workflow files, runs, check runs, pull requests | contents, git trees and blobs, actions, pulls | readable |
| Workflow token permissions | `actions/permissions/workflow` | admins only, so `manual` |
| Secret scanning, push protection | `security_and_analysis` | not shown, so `manual` |
| Dependabot alerts, security updates | `vulnerability-alerts`, `automated-security-fixes` | 404 means off or hidden, so `manual` |
| Review-thread state of open pull requests | GraphQL only | not checked |

With the [read-only GitHub token](#the-read-only-github-token) stored, the six admin-only rows (bypass list,
workflow token, secret scanning, push protection, Dependabot alerts and security updates) are read with it
instead and pass or fail on their own.

`studio doctor` adds one line per managed repository from the result of the last
`studio repo check` (no network access of its own). Each line is a pointer to that
repository's results, not a check with a fix: `WARN  repository owner/name: 1 failing,
2 warnings, 6 need you (checked 5h ago)  -> details: studio repo check owner/name`. In
`doctor --json` these entries have `kind: "pointer"`, `href` (the Console page), `checkedAt` and
`details` (the command), and an empty `fix`. The exit code is unchanged (they never fail doctor).
On the Console's This machine page they are compact rows under "Repositories" that link to each
repository's page, with no fix block; a result older than an hour gets the neutral "Out of date"
badge and "last checked", not a warning. They do not count towards This machine's numbers or
its menu status: each repository has its own menu entry with its own status.

The Console renders each repository page with `dashboard/health-ui.js`, the same renderer as
the This machine page: summary cards that filter the list, checks grouped by area (access,
branch rules, workflows and CI, security features, upkeep), problems first. One `studio repo
check` covers every managed repository. The Console runs it in the background every 3 hours
(`STUDIO_HEALTH_REPOS_MINUTES`, 60 to 1440 minutes in Settings), keeps the last result in memory and
renders every page from it; a manual re-check runs at most once a minute and joins a check that is
already running, because GitHub's rate limit is shared. Opening the Health overview or any other
page never starts a check (only the very first view of a page before any check started): the
menu's status comes from the last result (grey when there is none, the last check failed, or it is
older than two intervals). When the Console starts it reads the summary `studio repo check`
last wrote (`.repo-health.json` next to the settings file), so the menu has a status at once.
That file only supplies results: which repositories are managed always comes from the settings
(`STUDIO_REPOS`). Until the settings were read, the Console shows no repository areas and every
repository page answers 404; a failed read is retried with the next re-check. The file is read
only when it is a small regular file (no symbolic link, FIFO or device).

## Checks that fix themselves

Four checks fix themselves: `deps-npmrc`, `workflows-pinned`, `workflows-current` and `workflows-present`.
The list is fixed in code (`FIXABLE` in `lib/repo-fix.js`), not in the catalogue. Nothing else is ever
fixed this way: not a rule that would get looser, not an unclear pin finding, not `main-runs`, `coverage`,
pull requests, STATUS.md approvals or GitHub settings.

```
studio repo fix owner/name [check-id] [--dry-run] [--json]
studio repo fix --merge-ready owner/name [--dry-run] [--json]
```

**Fix.** For each of the four checks that warns or fails on a product repository, a fixer turns the
default branch's files into edits of its own paths only: `deps-npmrc` adds the missing
`ignore-scripts=true`, `min-release-age=14` and `update-notifier=false` lines to the root `.npmrc` (or creates it) and changes nothing
else. A line outside the allowed list, or a value that would have to change, is left to you. The pin
fixers move studio reusable-workflow pins to studio `main` (a branch or tag becomes the SHA, an old SHA the
current one, with the comment `studio #N (main)`). `workflows-present` adds the caller templates that are missing,
and never overwrites a file. The harness writes one commit through GitHub's API (no clone, no local
checkout) on the branch `studio-fix/<check-id>` and opens one pull request, or reuses the open one. When the
fix has changed (studio moved on), it adds a commit on top that also brings in the base, so the branch only
moves forward: no force push. If you close the pull request, the harness leaves the check to you until you
delete the branch.

A branch is only rewritten when its content differs from the fixer's output for the current studio `main`
(an open pin pull request with an older target is brought up to date; the merge step runs first in every run,
so a pull request that is already green merges before it would be rewritten). `workflows-present` renders the
templates with the configured harness repository and the product's own default branch. A failed read (a 5xx answer,
for example) or any other refusal leaves the pull request as it is until the next run.
`workflows-current` is fixed only when the check warns or fails, so the fixer uses the check's judgement:
a studio commit that changes none of the shared paths does not open a pin pull request.

**Trust.** Whatever lands on studio `main` reaches each product's checks without a further human step.
Studio `main`'s protections (required checks, reviews, branch rules) are therefore what protects the products.

**Order.** The shared checks of the pinned studio commit judge every fix, so the pin goes first. While
a pin check is a problem, or a Dependabot pin update is open, `deps-npmrc` waits. An older pin can reject
what the current rules ask for (an `.npmrc` key the old dependency policy does not know yet). If
Dependabot already has a pin update open, `workflows-current` uses that pull request and does not open its own.

**Merge.** `--merge-ready` looks at every open pull request and merges only two kinds:

- a `studio-fix/<check-id>` pull request opened by this machine's `gh` account, whose files, read again from
  the API, are exactly what that fixer produces for the current default branch. For the pin fixers the
  studio commit is the one the changed lines introduce (each line compared with its own file on the default
  branch, so a line copied within the file does not count and the same pin in another file does not hide it). It must be on studio `main`, the same as or newer
  than every pin already on the default branch, and the same as or newer than the studio commit the harness
  used when it wrote the branch (kept in `repo-fix/written.json` in the state folder; without that record only the current
  studio `main` counts). So a pushed older commit is never merged, also when the base pins a branch or has
  no caller yet, and the next run puts the branch back with a commit on top. A pull request the harness
  wrote stays mergeable while studio moves on, so it cannot be chased forever;
- a Dependabot pull request (login, numeric id and type checked) whose only changed lines are studio pin
  lines, all moved to one commit that is on studio `main` and newer than each old pin.

Every decision reads the single pull request (`pulls/<n>`; the list leaves fields out), and every changed
file must be plain added or modified with tree mode `100644` (no symbolic link, executable or submodule).
It merges (squash) only when every required check of the default branch is green on the head commit (only
the latest run of each check, by name, app and check suite, so a failure that was re-run green counts as
green, a same-named job in another workflow is judged on its own, and a run not finished yet makes it wait; for commit statuses, the latest one per context), no other check failed, no review thread is unresolved and no
reviewer's latest review asks for changes. A full page of rules or reviews cannot be judged, so it waits.
When the rules require an approving review or a code owner's review that is not there, it does not try;
when GitHub refuses the merge (anything but "the head moved"), it does not retry silently. Either way the
check shows "Needs you: review and merge" with the link, and you get the one notice per head. The merge names that head commit, so GitHub refuses
if it moved. Branch rules still apply. The only branch it deletes is its own merged `studio-fix/*` (and then its record in `written.json`). A red
check or an open thread sends you one notice (`studio notify`, with the link) per pull request head. A head
is remembered only once the notice went out (`repo-fix/escalations.json` in the state folder), so a failed send is tried again. If a new head fails
again, the harness asks you (`studio ask --action question`). A fix pull request that is refused for a reason
a rewrite does not repair (a file turned into a symbolic link, a read that keeps failing) gets the same one
notice per head once it was refused on two runs in a row.

**When it runs.** The Console's background repository check runs `studio repo check --json --autofix`. With
the setting `STUDIO_REPO_AUTOFIX` on (the default; `off` only reports), that runs the merge step and then the
fixers for every managed product repository. A check whose pull request is open shows as "Fixing itself"
with the link, and counts as information, not as a warning. Each such check without an open pull request has a
"Fix now" button (a protected POST to `/health/repos/fix`, like Re-check) that runs `studio repo fix` for
that check and shows the new pull request at once (the plain Re-check keeps its one-a-minute limit); if nothing was fixed, the page says why with one of a few fixed messages. If a fixer could not run, the check says why ("Not fixed by itself yet"). Agents may run
`studio repo fix`. The studio repository itself is never fixed this way.

## What counts as a pass

A check passes only when everything it covers was read and understood:

- **Required checks** must be listed by exact name and tied to GitHub Actions (integration id 15368). The code scanning check `CodeQL` is the one exception: GitHub reports it from the Advanced Security app (id 57789), which is what the studio ruleset records. A required check with no integration id, or from another app, is a warning.
- **Principle:** a pass needs every available signal to agree. Anything less is a warning.
- **Shared workflows (product repositories):** GitHub's own run records are the authority, not file text. `workflows-present` passes only when completed push runs of the repository on the default branch head reference BOTH `<harness>/.github/workflows/reusable-quality.yml` and `reusable-security.yml` (read from `referenced_workflows` of each run, owner/repo compared case-insensitively), and the required checks `quality / test` and `security / workflow-lint` are each ONE job of that referencing run (`actions/runs/{id}/jobs`): same `check_suite`, same job and check run id, status `completed` and conclusion `success`, GitHub Actions app, name in the `caller / job` form of a called workflow. A name produced by more than one job, or by a job that is not that call, is a warning. `workflows-pinned` passes only when GitHub resolved each reference to a 40-character SHA that the caller named (no branch, tag or merge ref). `workflows-current` compares that resolved SHA with the harness `main`: `identical` passes; `ahead` (the pin is an ancestor of main) is judged by what the pin actually carries. Only the paths a product can consume through the pin count (`SHARED_PATH_FILES` and `SHARED_PATH_PREFIXES` in `lib/repos.js`: the two reusable workflows and what they load from the studio checkout, such as `.github/scripts/`, `config/dependencies.json`, the lockfile and the `lib/` files the scripts import; a test fails when a reusable workflow reaches a path that is not listed). If none of them changed, the check passes and says how many commits behind main the pin is overall. If some changed, it warns, says how many commits changed them (one commit listing per changed file, at most 10 files) and lists up to 5 changed files. If GitHub's compare lists 300 files (its cap), it warns because changes cannot be ruled out. A pin that is not an ancestor of main, an unknown commit or an API failure behave as before (fail, fail, warn). It is always reported: when no pinned reference exists it warns that currency could not be verified.
- **Older evidence never passes.** If the head commit has no completed run and none in progress, the most recent completed push run is used only as a hint: `workflows-present`, `workflows-pinned` and `workflows-current` are capped at warn ("last verified on abc1234, head def5678 not verified by a run"). A caller that was deleted or never runs (for example `if: false`) therefore never shows as a pass.
- **Residual limits.** Check names are not unique within a run (a plain job can be named like a called one), which is why the job count, the `caller / job` name and the job id are all compared. A caller job can be skipped by `if:`; the skipped job then does not have a successful check, which warns. Whether GitHub still lists a skipped call in `referenced_workflows` has not been verified against real data, so the result does not depend on it.
- **Other actions pinned (`workflows-other-unpinned`)** needs two signals to pass: the workflow-lint gate on the head commit, and a YAML-parsed scan of that same commit. The scan uses `scanTree` from `lib/workflow-pins.js` (the parser the CI gate uses, loaded through `lib/workflow-pins-loader.js`) over a GitHub adapter in `lib/repos.js`. The adapter resolves the head commit SHA once (the one `main-runs` reads) and then reads only git objects addressed by SHA: `git/commits/<sha>`, one `git/trees/<sha>` per directory it needs, and `git/blobs/<sha>` per file. Each blob is checked against its git hash, so the scan sees one consistent snapshot. It reads `.github/workflows` (nested too), every `action.yml` under `.github/actions` and every local `./` action or reusable workflow a file reaches, bounded by 200 requests, 8 MB of answers in total (commit, trees and blobs all count; one answer may be at most 2 MB, so the most ever read is 10 MB), 1 MB per file, 5000 entries per directory ("directory too large") and 60 seconds per repository ("scan timed out"; checked before each request, and one request may take up to the 20-second gh timeout), plus the scanner's own `LIMITS`. The first timeout or rate-limit answer stops all further requests of the scan. Only parsed directory listings that were read successfully are kept in memory, and they were paid for from the byte budget. Results:
  - **pass**: the gate passed in the security workflow run, the scan read everything and found zero problems, and `pinningVerifiable` in `config/repo-rules.json` is `true`.
  - **fail**: the gate failed, or the scan found an unpinned or unclear reference (tag or branch, short SHA, expression, `uses` where GitHub does not read it, symbolic link, submodule, local target that is missing or unsafe, Dockerfile action, YAML error, more than one document, NUL byte or other encoding problem), or two names in a listed directory that collide when case and character width are ignored (`name-collision`; a case-insensitive checkout keeps only one, so the scanned file may not be the one that runs). The detail lists file, line, code and message, at most 10, then "and N more".
  - **warn**: anything could not be read (failed request, rate limit, timeout, truncated tree, unexpected answer, hash mismatch, file over 1 MB, out of request or byte budget, no `.github`), the gate has not confirmed a clean scan, or the harness dependencies are missing or not the locked copy (`HARNESS_DEPS_MISSING`, `HARNESS_DEPS_FOREIGN`, `HARNESS_DEPS_MISMATCH`: run `studio update`).
  - With `pinningVerifiable` set to `false` the best result is capped at warn again; failures still fail.
  The gate (`security / workflow-lint` for a product, `workflow-lint` for the harness) counts only when its check run comes from the same check suite as the run that references `reusable-security.yml` (product) or from the harness's own security workflow run (identified by its workflow path, `lintWorkflowPath`). Every Actions check run with that name on the head is considered: any failure fails. One still running is in progress (see "Checks still in progress" below) only when it proves itself first: reported by GitHub Actions, in the check suite of a run in progress on the head that is the security workflow (the harness's `lintWorkflowPath`, or for a product a run whose `referenced_workflows` names the harness `reusable-security.yml`, one read of that run), not stuck and with no list limit; otherwise it warns.
- **What a pass of `workflows-other-unpinned` does not cover.** Pinning is not transitive: a pinned action or reusable workflow from another repository can itself use unpinned actions or download code when it runs, and the scan does not follow it. The result is for the named commit only (the default branch head when the check ran); a later push or another branch is not covered until the next check.
- **npm install settings (`deps-npmrc`)** reads the root `.npmrc` from the same head snapshot as the pin scan (git objects addressed by SHA, so no extra commit lookup). It passes when the file sets `ignore-scripts=true` and `min-release-age` of at least 14 and nothing outside the allowlist (the same check as `lib/product-deps.js`, so the CI gate and this row agree; credential values are never shown). A missing `.npmrc`, a symbolic link or a file over 64 KB fails, and the fix lists the two lines to copy. A correct file without `update-notifier=false` is a warning (never a failure) with that line to copy. The file must be in the strict one-key-per-line form described in [product-repos.md](product-repos.md#npmrc-format). When the root file is correct, one recursive listing of the same commit (`git/trees/<sha>?recursive=1`, at most 16 MB) looks for an `.npmrc` in any spelling (`.NPMRC` too) in any folder below the root (outside `node_modules`), or a case variant of the name at the root, which fails; a truncated or failed listing warns. A repository without a root `package.json` is `info`. Anything that cannot be read is a warning.
- **Rollout of a new required check.** `rolloutChecks` in `config/repo-rules.json` names required checks that a newer harness version introduced, with an upgrade note. If such a check is missing from the ruleset and GitHub Actions has not reported it on the default branch head, `rules-required-checks` warns with the note (the repository still pins an older studio commit, so requiring it would block every merge). Once it runs on the head, a missing entry fails like any other. Currently: `security / dependency-policy` (see [product-repos.md](product-repos.md#upgrading-to-this-harness-version)).
- **Workflow token (`workflows-token-permissions`)** reads `actions/permissions/workflow`. It passes when `default_workflow_permissions` is `read` and `can_approve_pull_request_reviews` is `false`; `write`, or approval allowed, fails. GitHub shows this setting to admins only, so 403 or 404 is "needs you" with a link to the Actions settings. An answer without both values warns. It covers the repository default only: a workflow or job that asks for more with its own `permissions:` key still gets it, and an organization setting can restrict but is not read here.
- **Every reference counts.** `workflows-pinned` and `workflows-current` evaluate all references to each shared workflow across all runs on the head: any reference with a `ref` or a non-40-hex SHA is not pinned, and every distinct pinned SHA is compared with the harness.
- **Checks still in progress.** A run in progress on the head is not a result, and right after a merge it is never shown as a warning. `main-runs`, `coverage`, `workflows-present`, `workflows-pinned`, `workflows-current` and `workflows-other-unpinned` are evaluated with all the rules here first: a completed failure on the head fails at once, a run or check in progress for more than 60 minutes warns as stuck (its age is the check's `started_at`, else its run's `run_started_at` or `created_at`; with no age at all it is not stuck), and every limit, truncation and provenance rule applies. Only what is left counts as in progress: for `main-runs` a run on the head still going; for `coverage` a coverage check still running in the suite of a run in progress on the head (or none yet while a run is still going); for the shared-workflow checks a pass, or a result whose only gap is that no run has shown the shared workflows yet, while any run is still going on the head (it may call them too; any other warning, such as a truncated job list or a failed comparison, stays a warning); for `workflows-other-unpinned` a passing scan with the gate still running, proven as above (with `pinningVerifiable` false it stays capped at warn). An unrelated run in progress does not touch a check whose own evidence is complete (a finished coverage check passes). A check in progress gives no new verdict: one place (`carryInProgress` in `lib/repos.js`) shows the harness's own last stored verdict for that check, repository and default branch, unchanged in state, with "(As of abc1234; a newer run is in progress on def5678.)". A stored warning or failure stays one. With no stored verdict, one for another default branch or repository, or one older than 7 days, it is `info` "first run in progress". No earlier commit is read from GitHub for this. The stored verdicts live in the summary `studio repo check` writes (`.repo-health.json`, `carry`: per check its state, detail, commit and time); a carried verdict is written back with its original commit and time, so repeated checks during a long run never make it look newer, and it expires 7 days after it was made. A check of one named repository reads them but does not write the file. The self-fix (`lib/repo-fix.js`) starts no fix from a carried result.
- **Truncation.** All runs on the head are read, not only the completed ones. Wherever a list is fetched with `per_page=100` (runs, check runs, jobs), it is compared with `total_count`; a longer list, or more than 20 workflows on the commit, means the dependent checks cannot pass.
- **Run detail reads.** Every completed run on the head is read (up to 20), not one per workflow. If reading a run's details fails, the shared-workflow checks are capped at warn ("run N details could not be read").
- **Default branch CI.** `main-runs` passes only with at least one successful completed push run and none failed; if every run was skipped or neutral it warns "no CI completed on this commit". `coverage` must belong to a check suite of a completed push run on the head, and is capped at warn by the same stuck-run and truncation limits.
- **Dependabot security updates** pass only when the endpoint returns `enabled: true` and `paused` is not `true`; paused warns, `enabled: false` fails, and a 404 stays "needs you". A 204 or empty answer cannot be confirmed as enabled (GitHub documents 200 with `{enabled, paused}`; both real repositories answer 404), so it warns "could not be verified".
- **Default branch CI and coverage** are evaluated for the head commit of the default branch only (push runs of that repository). With no completed run yet the result is `info`. A check run counts only when GitHub Actions (app 15368) reported it.
- **Shared-workflow text hints:** for product repositories the files in `.github/workflows` and `.github/actions` are also read through the contents API and scanned line by line, only to tell "no caller file at all" (fail) from "not verified by a run yet" (warn) in `workflows-present`. That text never makes anything pass.
- **Rate limits:** `gh api rate_limit` (free) is read first; below 500 remaining calls the run stops with warnings. After the first rate-limit answer the remaining calls of the run are skipped and shown as warnings. In the dashboard a forced re-check is repeated at most once per minute.

## The read-only GitHub token

The machine's `gh` account has the push role, not admin, so six settings GitHub shows to admins only stay
"needs you" and must be confirmed by hand every 90 days. One fine-grained personal access token from the
Director's own (admin) account, with read-only permissions, lets `studio repo check` read them itself.

**Permissions (no write permission of any kind).** Repository permissions: **Administration: Read-only**
(Metadata: Read-only is added by GitHub automatically). Nothing else: not Contents, not Dependabot alerts, not
Secret scanning alerts (those read the alerts themselves, which these checks do not need). What each read uses:

| Check | Request with the token | Permission (GitHub's REST documentation) |
| --- | --- | --- |
| `workflows-token-permissions` | `GET /repos/{o}/{r}/actions/permissions/workflow` | Administration: read |
| `dependabot-alerts` | `GET /repos/{o}/{r}/vulnerability-alerts` (204 on, 404 off) | Administration: read |
| `dependabot-updates` | `GET /repos/{o}/{r}/automated-security-fixes`, or `security_and_analysis` below | Administration: read |
| `secret-scanning`, `push-protection` | `security_and_analysis` of `GET /repos/{o}/{r}` | Metadata: read for the request; the block is shown to admins (see "Not verified") |
| `ruleset-bypass` | `bypass_actors` of `GET /repos/{o}/{r}/rulesets/{id}` | Metadata: read for the request; the list is shown only to callers who can edit the ruleset (see "Not verified") |

**Not verified against GitHub.** These permission notes come from GitHub's endpoint documentation as known to
the Engineer; no web reader was available when this was written, and no real token was tried. Two points are
open: whether `security_and_analysis` appears for a fine-grained token with Administration: Read-only, and whether
`bypass_actors` appears at all for a read-only token (GitHub documents it only for callers with write access to
the ruleset). The harness handles both safely: a value GitHub leaves out stays "needs you" with an info row, and
it never asks for a write permission to get it. After the first check with the token, the "Read-only GitHub
token" row of each repository shows which settings it could not read.

**Creating it (the Director, once a year).**

1. On GitHub open your avatar, **Settings**, **Developer settings**, **Personal access tokens**, **Fine-grained
   tokens**, then **Generate new token**.
2. Token name: `studio github-admin-read`. Description: "Read-only: repository settings for studio repo check".
3. **Resource owner**: the organisation that owns the managed repositories (it has to allow fine-grained tokens;
   if it requires approval, an organisation owner approves the request under the organisation's **Settings**,
   **Personal access tokens**, **Pending requests**).
4. **Expiration**: a custom date at most one year ahead, or the organisation's maximum if that is shorter.
5. **Repository access**: **Only select repositories**, and select exactly the managed repositories
   (`studio repo list`).
6. **Permissions**, **Repository permissions**: set **Administration** to **Read-only**. Leave every other
   permission at **No access** (Metadata: Read-only is added and cannot be removed). Set no account permissions.
7. **Generate token** and copy it (it starts with `github_pat_`). Do not paste it anywhere else.
8. Store it where the harness reads secrets, like the Telegram bot token:
   - 1Password backend (default): in the vault `STUDIO_OP_VAULT` (default `Studio`) create an item named exactly
     `github-admin-read` with the token in its `credential` field (an API Credential item has this field). The
     harness reads `op://<vault>/github-admin-read/credential`.
   - Keychain backend (`STUDIO_SECRETS=keychain`): store it in the OS secret store as `studio-github-admin-read`
     (on macOS:
     `printf 'add-generic-password -U -s studio-github-admin-read -a %s -w %s\n' "$USER" "$(pbpaste)" | security -i; pbcopy </dev/null`,
     pasted into a terminal while the token is on the clipboard, so it goes through stdin and not the command line).
9. Run `studio repo check`, or **Check again** on a repository page in the Console. The six settings now pass or
   fail on their own; `studio doctor` shows `github-admin-read` with the expiry date.

**When it expires or stops working.** `studio doctor` (and the Console's This machine page) warns 14 days before
the expiry GitHub reports, and again once GitHub rejects the token. Until it is replaced the six settings simply
need hand confirmation again (your existing confirmations still count). To renew: on the token's GitHub page use
**Regenerate token** (same permissions) or create a new one as above, replace the `credential` value of the
`github-admin-read` item, and run `studio repo check`. When you add a managed repository, add it to the token's
repository list too; until then its six settings need you, with a row saying GitHub refused the read. To stop using
the token, delete the item; nothing else changes.

**How the harness uses it.**

- `studio repo check` reads `github-admin-read` through `studio secrets` and, when it is stored, pipes it to the check's stdin. It is
  never in the environment, argv, a file, a log, the repository health cache, an error message or the Console,
  and the programs the check starts (`gh`, `git`) never get it. It is read only when repositories are managed.
  Agents do not get it in their environment: it is not in `config/secrets.map`, so `studio secrets run` never
  passes it. (An agent that runs `studio repo check` gets the results, not the token.)
- Requests with the token are `GET` only, to `https://api.github.com` only, for the five endpoint shapes in the
  table and only for repositories in `STUDIO_REPOS` (`ADMIN_PATHS` in `lib/github-admin-read.js`; anything else is
  refused before it is sent). Redirects are never followed. The repository read goes first as a probe; after a 401
  no other request is sent. `NODE_OPTIONS`, `NODE_EXTRA_CA_CERTS`, `NODE_USE_ENV_PROXY`,
  `NODE_TLS_REJECT_UNAUTHORIZED`, `OPENSSL_CONF`, `SSL_CERT_FILE`, `SSL_CERT_DIR` and the proxy variables
  (`HTTP_PROXY`, `HTTPS_PROXY`, `ALL_PROXY`, `NO_PROXY`, also lowercase) are removed from the check's environment
  only when a token is stored and piped in (`gh` in that check then runs without a proxy too); without a token
  the check's environment is unchanged, so a machine that needs a proxy keeps working. With TLS verification
  switched off the token is not sent.
- Only a fine-grained token (`github_pat_...`) is used. A classic token (`ghp_...`), or any answer that reports
  OAuth scopes (only classic tokens have them), stops its use and `studio doctor` fails `github-admin-read`: a
  classic token with the `repo` scope can write everywhere. GitHub does not let a fine-grained token read its own
  permissions, and the `permissions` object of a repository answer reflects the account's role (admin for the
  Director), not the token's, so neither can prove the token is read-only; the harness never tests by trying a
  write. Check on the token's GitHub page that every permission says Read-only.
- A check is replaced by the token's reading only while it is "needs you" for an admin-only reason, and only when
  the answer is conclusive: the same expected values as the hand confirmation (bypass list empty, otherwise a
  warning; workflow token `read` and approval off; secret scanning, push protection and Dependabot security
  updates `enabled`, paused is a warning; Dependabot alerts exactly 204, any other success status is not
  conclusive). An empty bypass list passes only when every ruleset answer also carries
  `current_user_can_bypass: "never"`, so the same answer confirms that nobody, the caller included, can bypass;
  without that field, or with any other value, the empty list is not trusted and the item stays "needs you". A failing value is a FAIL with the usual fix,
  which only an admin can make. A 404 for Dependabot alerts counts as off only when the token showed in the same
  check that it may read the repository's settings (the workflow settings or `security_and_analysis` answered);
  otherwise it is not conclusive.
- A read that is refused (401, 403, 404, expired, a missing permission, an organisation that blocks fine-grained
  tokens or has not approved this one), fails (timeout, redirect, rate limit, unexpected answer) or leaves the value
  out keeps the hand-confirmation item, so its confirmation still counts, and adds one row per repository,
  `admin-read-token` ("Read-only GitHub token", under Access): "The read-only GitHub token could not read *setting*:
  *reason*. Fix the token or confirm by hand." It is a warning, or info when GitHub only left a value out. It is
  never a pass. After a 401 the token is not sent again in that check.
- Confirmations are unchanged: one recorded by hand keeps its record and audit lines, and simply has no effect
  while the token reads that setting (the item is no longer "needs you"). `studio confirm` itself does not use
  the token.
- `studio repo check --json` adds `adminToken` (`shape`, `used`, `rejected`, `scopes`, `insecure`, `ok`,
  `refused`, `expiresAt` from the `github-authentication-token-expiration` header) when a token was stored, and
  the cache keeps the same facts for `studio doctor`; checks read with the token carry `via: "admin-token"`.

## Confirming what GitHub hides

Some settings GitHub shows to admins only (the ruleset bypass list, the workflow token permissions, secret scanning, push protection, Dependabot), so with the non-admin automation account they stay `manual` ("needs you"). You can check such a setting by hand on GitHub and record that, with an expiry, so it stops counting as needing you. Only you can do this, on the Studio machine's terminal:

```
studio confirm repo <owner/name> <check-id> [--days N]
studio confirm --list [--json]
studio confirm --clear <id>
studio confirm --prune
```

**What `confirm repo` does.** It re-checks that one repository live (never the cache) and goes on only when the check is `manual` now with a reason that means GitHub hides it. It shows the check's what and why, its GitHub settings link and the sentence you attest to: "I checked on GitHub on *date* that *setting* holds for *repo*, and I will re-check by *expiry*." The expiry is 90 days by default; `--days` takes 1 to 180 (dates are UTC). Then it records the confirmation; there is no code to type (the Director's decision of 2026-12-29, [threat-model.md](threat-model.md)). It refuses in an agent or CI session (`CLAUDECODE`, `CLAUDE_CODE_*`, `CODEX_*`, `AI_AGENT`, `STUDIO_AGENT` (which the harness sets for the Code Reviewer it starts), `CI` or `GITHUB_ACTIONS` set; `lib/agent-markers.js`, shared with `studio answer set` and `studio questions withdraw`). `--clear` removes one record at once. `--prune` removes expired and invalid records and any other stray file in the confirmations folder (never a folder).

**From the Console.** `POST /repos/confirm` (fields `repo`, `check`, optional `days`, default 90) records the same confirmation through the same function as the CLI (`confirmRepoCheck` in `lib/confirm-cli.js`): a live re-check, then the record only when the check needs you for an allowlisted reason. Like every Console POST it needs the session, the same-origin check and the CSRF token. Each repository page offers it as "Mark as checked" (or "Renew" within 14 days of the expiry) next to the check's GitHub settings link. After recording, the Console adds the confirmation to the result it keeps, so the page shows it at once without a new repository check (the one-a-minute limit on manual re-checks does not apply). **Grouped by settings page.** Checks you confirm by hand that send you to the same GitHub settings page (two or more) render as one group on the repository page, headed by the page name (`page` in `config/repo-checks.json`, a fixed name next to each `settings` path, never derived from the URL; it is not part of the fingerprint). The group has one "Open the settings page" link, each check as a compact line with what to look for and its own button, and "Mark all N as checked": `POST /repos/confirm-group` (fields `repo`, `page`, repeated `check`, optional `status` filter, optional `days`). The server requires every id to be in the catalogue with that page, then does one live re-check and refuses the whole request unless every check needs you, is confirmable and is unconfirmed or within 14 days of its expiry (`confirmRepoChecks`: all or nothing). Each check is recorded and audited on its own with the same `via` and `device` as a single confirm. Count cards and filters still count single checks. There is no Clear button: `studio confirm --clear` stays in the terminal.

**Reason codes.** Every `manual` item in `studio repo check --json` has a `reason`. Only `admin-only` (GitHub shows the setting to admins only) and `admin-only-404` (GitHub answers 404 both when it is off and when the account may not see it) can be confirmed, and only for checks whose entry in `config/repo-checks.json` lists that reason with `"confirmable": true` and an `attest` text. Both lists must agree: the allowlist is in code (`CONFIRMABLE_REASONS` in `lib/confirmations.js`), so a catalogue edit alone cannot widen it. These never can: `read-forbidden` (the account was refused while reading), `read-failed` (a read failed: timeout, network or an unexpected answer), `enforcement-unverified` (a ruleset's enforcement could not be read) and `not-reported` (GitHub left the setting out although it reported the others, for example one key missing from `security_and_analysis`, or the branch cleanup setting the automation account can normally read). Fix their cause instead.

**When a confirmation counts.** The record is bound to the repository's numeric GitHub id, its owner's numeric id, its default branch, the check, its reason and the exact catalogue text of the check (a sha256 fingerprint of that canonical JSON). It counts only while it has not expired, the check is still `manual` with that reason, and the fingerprint recomputed from the current live result matches. So renaming the repository keeps it, while a transfer to another owner, a changed default branch, a different reason or a change to the check's text in the catalogue makes the item need you again. A setting that becomes readable passes or fails on its own; the confirmation then does nothing.

**What changes in the results.** A confirmed item keeps `status: "manual"` and gains `confirmation: {confirmedAt, expiresAt}`. Every manual item has `reason`, and `confirmable: true` when you could confirm it. Each repository gains `repoId`, `ownerId` and `defaultBranch`, and `counts.confirmed` (confirmed items are also counted in `counts.manual`; "needs you" is `manual - confirmed`). The repository's `status` is computed as if confirmed items passed. The text output says "N need you, M confirmed by you", labels the item `CONFIRMED` with "confirmed by you until *date*", and adds "confirmation expires in N days" within 14 days of the expiry. `studio doctor` drops the "needs you" warning for a repository whose only manual items are confirmed, from the last check's summary. The summary keeps each confirmed check's id and expiry, so each confirmation stops counting on its own expiry date, and `--clear` and `--prune` remove theirs from the summary at once. Exit codes are unchanged. The Console shows a confirmed item as "Confirmed by the Director" with its dates, outside "needs you", and as "Expires soon" (a warning, with the renew command) within 14 days of the expiry; it counts one only while the confirmations reader (`loadValid`) still has that record with the same dates, so a cleared, expired or forged one needs you again at once.

**Storage.** `STUDIO_STATE_DIR/director/confirmations/r<repoId>-<checkId>.json` (folder 700, file 600, written atomically under the director lock): `{v: 1, id, scope: "repo", repo, repoId, checkId, reason, defaultBranch, fingerprint, confirmedAt, expiresAt, payload, sig: null}`. `payload` is the exact canonical JSON that was fingerprinted, `["studio-confirm/v2", scope, checkId, reason, ownerId, repoId, defaultBranch, sha256(canonical catalogue entry)]`; `sig` is reserved and must be `null`. Reads fail closed: a record with the wrong owner or mode, a symbolic link, a file over 8 KB, invalid JSON, an unknown version, a missing or extra field, or a fingerprint that does not match its payload is ignored, and `studio confirm --list` shows it as invalid with the reason. A confirmations folder that other users can use, or a link in its place, makes no record count. Every confirm, clear and prune first appends a line to `director/confirmations-audit.jsonl` (`ts`, `action`, `id`, `repo`, `checkId`, `expiresAt`, and for a confirm `via`: `cli` from `studio confirm repo`, `console` from Mark as checked) under the lock, and only then changes the record: if that line cannot be written nothing changes, and if the change then fails a second line `confirm-failed`, `clear-failed` or `prune-failed` says so and sends you an info notice through `studio notify` ("*repo*: *check* confirmed by the Director until *date*"; queued when the channel is down, and never a reason for the command to fail). The machine scope (`studio confirm machine`) is reserved and refused.

**Agents.** Agents never set, extend or clear a confirmation and never run `studio confirm` (`claude/STUDIO.md`). The deny rules of the `studio-confirm` family in `config/claude-permissions.json` block the whole command for Claude Code agents, `--list` included; agents read the state through `studio repo check --json`. The rules are anchored at the start of the command and cover `studio confirm`, `bin/studio confirm`, `./bin/studio confirm` and an absolute, `~/` or `../` path ending in `/bin/studio confirm`; they do not match commands that only mention it (`git commit -m "studio confirm"`, `grep -r "studio confirm" .`). `studio link` adds them and `studio doctor` (`claude-deny-rules`) checks them. The `studio-questions-withdraw` family does the same for `studio questions withdraw`, which only the Director runs.

**What this is, honestly.** The agent markers and the deny rules stop accidents, not a determined process: one that scrubs its environment, runs the command in a form the rules do not match, or writes the record files directly (it can compute the fingerprint too). By the Director's decision such a same-user process is out of scope ([threat-model.md](threat-model.md)); the rule that agents never do this is what holds. The audit line and the Telegram notice make a confirmation visible; a record written directly to disk sends neither, and shows only in `studio confirm --list`.
