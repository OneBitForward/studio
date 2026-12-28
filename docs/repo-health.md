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
- **Shared workflows (product repositories):** GitHub's own run records are the authority, not file text. `workflows-present` passes only when completed push runs of the repository itself (on the default branch head, or, if the head has no completed run yet, the most recent completed push run, reported as such) reference BOTH `<harness>/.github/workflows/reusable-quality.yml` and `reusable-security.yml` (read from `referenced_workflows` of each run, owner/repo compared case-insensitively), and the check runs `quality / test` and `security / workflow-lint` on that commit come from those runs (same `check_suite`, GitHub Actions app). `workflows-pinned` passes only when GitHub resolved each reference to a 40-character SHA that the caller named (no branch, tag or merge ref). `workflows-current` compares that resolved SHA with the harness `main`: `identical` passes; `ahead` (the pin is an ancestor of main) warns with the number of commits behind; anything else fails, because the commit is not on the harness main branch. A caller that exists but never runs (for example `if: false` or dispatch-only) therefore shows as "not verified by a run yet", never as a pass. When the harness repository cannot be determined (set `STUDIO_HARNESS_REPO`), these checks warn.
- **Other actions pinned:** the repository's own `security / workflow-lint` (product) or `workflow-lint` (harness) check run on the head commit, from GitHub Actions, is the authority: success passes ("verified by the workflow-lint gate"), failure fails. Without a completed gate run a conservative text scan runs; its best result is a warning, and clearly unpinned lines are a failure.
- **Default branch CI and coverage** are evaluated for the head commit of the default branch only (push runs of that repository). With no completed run yet the result is `info`. A check run counts only when GitHub Actions (app 15368) reported it.
- **Workflows:** every file in `.github/workflows` and every composite action under `.github/actions` is read. Files that cannot be read (over 100 files, over 1 MB, not base64, fetch error) and `uses` lines that cannot be classified (flow mappings, quoted keys, a value on the next line) produce a warning naming them; they never pass.
- **Open pull requests:** every returned pull request (up to 100) is inspected. A full page of 100 is a warning, since there may be more.
- **Rate limits:** `gh api rate_limit` (free) is read first; below 500 remaining calls the run stops with warnings. After the first rate-limit answer the remaining calls of the run are skipped and shown as warnings. In the dashboard a forced re-check is repeated at most once per minute.
