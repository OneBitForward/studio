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

It can also be edited in the dashboard under Settings.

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
| Dependency graph | `dependency-graph/sbom` (200 on, 404 off) | readable |
| Workflow files, runs, check runs, pull requests | contents, actions, pulls | readable |
| Secret scanning, push protection | `security_and_analysis` | not shown, so `manual` |
| Dependabot alerts, security updates | `vulnerability-alerts`, `automated-security-fixes` | 404 means off or hidden, so `manual` |
| Review-thread state of open pull requests | GraphQL only | not checked |

`studio doctor` adds one line per managed repository from the result of the last
`studio repo check` (no network access of its own).

The dashboard page is rendered by `dashboard/health-ui.js`, which is meant to be reused by
other health screens.
