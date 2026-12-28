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
- **Shared workflow pin:** `identical` with the harness `main` passes. `ahead` (the pin is an ancestor of main) is a warning that says how many commits behind. Anything else (`diverged`, `behind`, not found) fails: the commit is not on the harness main branch. When the harness repository cannot be determined from the checkout's origin (set `STUDIO_HARNESS_REPO` to override), these three checks warn and never pass. The `uses:` owner/name must equal the harness, compared case-insensitively.
- **Default branch CI and coverage** are evaluated for the head commit of the default branch only (push runs of that repository). With no completed run yet the result is `info`. A check run counts only when GitHub Actions (app 15368) reported it.
- **Workflows:** every file in `.github/workflows` and every composite action under `.github/actions` is read. Files that cannot be read (over 100 files, over 1 MB, not base64, fetch error) and `uses` lines that cannot be classified (flow mappings, quoted keys, a value on the next line) produce a warning naming them; they never pass.
- **Open pull requests:** every returned pull request (up to 100) is inspected. A full page of 100 is a warning, since there may be more.
- **Rate limits:** `gh api rate_limit` (free) is read first; below 500 remaining calls the run stops with warnings. After the first rate-limit answer the remaining calls of the run are skipped and shown as warnings. In the dashboard a forced re-check is repeated at most once per minute.
