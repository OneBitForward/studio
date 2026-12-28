# Repository health

`studio repo check` and the dashboard page **Repositories** show, for every managed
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

Read-only: it only sends `GET` requests through `gh api`. Exit code 1 when any check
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
| Workflow files, runs, check runs, pull requests | contents, actions, pulls | readable |
| Secret scanning, push protection | `security_and_analysis` | not shown, so `manual` |
| Dependabot alerts, security updates | `vulnerability-alerts`, `automated-security-fixes` | 404 means off or hidden, so `manual` |
| Review-thread state of open pull requests | GraphQL only | not checked |

`studio doctor` adds one line per managed repository from the result of the last
`studio repo check` (no network access of its own).

The dashboard page is rendered by `dashboard/health-ui.js`, which is meant to be reused by
other health screens.

## What counts as a pass

A check passes only when everything it covers was read and understood:

- **Required checks** must be listed by exact name and tied to GitHub Actions (integration id 15368). The code scanning check `CodeQL` is the one exception: GitHub reports it from the Advanced Security app (id 57789), which is what the studio ruleset records. A required check with no integration id, or from another app, is a warning.
- **Principle:** a pass needs every available signal to agree. Anything less is a warning.
- **Shared workflows (product repositories):** GitHub's own run records are the authority, not file text. `workflows-present` passes only when completed push runs of the repository on the default branch head reference BOTH `<harness>/.github/workflows/reusable-quality.yml` and `reusable-security.yml` (read from `referenced_workflows` of each run, owner/repo compared case-insensitively), and the required checks `quality / test` and `security / workflow-lint` are each ONE job of that referencing run (`actions/runs/{id}/jobs`): same `check_suite`, same job and check run id, status `completed` and conclusion `success`, GitHub Actions app, name in the `caller / job` form of a called workflow. A name produced by more than one job, or by a job that is not that call, is a warning. `workflows-pinned` passes only when GitHub resolved each reference to a 40-character SHA that the caller named (no branch, tag or merge ref). `workflows-current` compares that resolved SHA with the harness `main`: `identical` passes; `ahead` (the pin is an ancestor of main) warns with the number of commits behind; anything else fails. It is always reported: when no pinned reference exists it warns that currency could not be verified.
- **Older evidence never passes.** If the head commit has no completed run, the most recent completed push run is used only as a hint: `workflows-present`, `workflows-pinned` and `workflows-current` are capped at warn ("last verified on abc1234, head def5678 not verified by a run"). A caller that was deleted or never runs (for example `if: false`) therefore never shows as a pass.
- **Residual limits.** Check names are not unique within a run (a plain job can be named like a called one), which is why the job count, the `caller / job` name and the job id are all compared. A caller job can be skipped by `if:`; the skipped job then does not have a successful check, which warns. Whether GitHub still lists a skipped call in `referenced_workflows` has not been verified against real data, so the result does not depend on it.
- **Other actions pinned (`workflows-other-unpinned`) can no longer pass.** Text scanning cannot prove pinning, so the best result is a warning: "The workflow-lint gate passed on <sha> and a quick scan found nothing, but pinning is not fully verified until the gate uses a YAML parser." Nothing is required from the Director for that warning. It is a failure when the lint gate failed or the scan sees a clearly unpinned action; anything unclear or unscanned is a warning. The cap is one rule, `pinningVerifiable` in `config/repo-rules.json` (currently `false`); a later change can set it to `true` once the gate parses YAML. When it is `true`, a pass needs a verified gate and a clean scan as described next. The gate (`security / workflow-lint` for a product, `workflow-lint` for the harness) counts only when its check run comes from the same check suite as the run that references `reusable-security.yml` (product) or from the harness's own security workflow run (identified by its workflow path, `lintWorkflowPath`). Every Actions check run with that name on the head is considered: any failure fails, any not completed warns. The text scan covers every workflow and every composite action under `.github/actions`. A file with a NUL byte or a UTF-16 byte order mark, a listing that is not a list, and a line where a `#` and a block scalar indicator cannot be told apart are unscanned or unclear, so never clean.
- **Every reference counts.** `workflows-pinned` and `workflows-current` evaluate all references to each shared workflow across all runs on the head: any reference with a `ref` or a non-40-hex SHA is not pinned, and every distinct pinned SHA is compared with the harness.
- **Unfinished runs and truncation.** All runs on the head are read, not only the completed ones. While any run is unfinished, `main-runs` and the run-based checks are at most warn ("still running"). Wherever a list is fetched with `per_page=100` (runs, check runs, jobs), it is compared with `total_count`; a longer list, or more than 20 workflows on the commit, means the dependent checks cannot pass.
- **Run detail reads.** Every completed run on the head is read (up to 20), not one per workflow. If reading a run's details fails, the shared-workflow checks are capped at warn ("run N details could not be read").
- **Default branch CI.** `main-runs` passes only with at least one successful completed push run and none failed; if every run was skipped or neutral it warns "no CI completed on this commit". `coverage` must belong to a check suite of a completed push run on the head, and is capped at warn by the same unfinished-run and truncation limits.
- **Dependabot security updates** pass only when the endpoint returns `enabled: true` and `paused` is not `true`; paused warns, `enabled: false` fails, and a 404 stays "needs you". A 204 or empty answer cannot be confirmed as enabled (GitHub documents 200 with `{enabled, paused}`; both real repositories answer 404), so it warns "could not be verified".
- **Open pull request checks use the head commit, not the merge commit.** Checked on a real pull request: its `head.sha` carried the 9 check runs GitHub shows on the PR, while `merge_commit_sha` carried none, so reading the head commit is correct.
- **Default branch CI and coverage** are evaluated for the head commit of the default branch only (push runs of that repository). With no completed run yet the result is `info`. A check run counts only when GitHub Actions (app 15368) reported it.
- **Workflows:** every file in `.github/workflows` and every composite action under `.github/actions` is read. Files that cannot be read (over 100 files, over 1 MB, not base64, fetch error) and `uses` lines that cannot be classified (flow mappings, quoted keys, a value on the next line) produce a warning naming them; they never pass.
- **Open pull requests:** every returned pull request (up to 100) is inspected. A full page of 100 is a warning, since there may be more.
- **Rate limits:** `gh api rate_limit` (free) is read first; below 500 remaining calls the run stops with warnings. After the first rate-limit answer the remaining calls of the run are skipped and shown as warnings. In the dashboard a forced re-check is repeated at most once per minute.
