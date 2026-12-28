# GitHub repository setup (admin checklist)

These settings live in GitHub, not in the repo. A repository admin has to switch
them on once. The workflows in `.github/workflows/` assume they are in place.

## Security features (Settings > Advanced Security)

- [ ] Dependency graph: enabled. The `dependency-review` job fails with 403 until
      this is on, so enable it first and add `dependency-review` to the required
      checks only after you have seen it pass on a PR.
- [ ] Dependabot alerts: enabled.
- [ ] Dependabot security updates: enabled.
- [ ] Secret scanning: enabled.
- [ ] Push protection for secret scanning: enabled.
- [ ] Private vulnerability reporting: enabled.
- [ ] Code scanning: leave on "default setup" off. The `codeql` job in
      `security.yml` uploads the results (advanced setup).

## Actions settings (Settings > Actions > General)

- [ ] Workflow permissions: "Read repository contents and packages permissions".
- [ ] Fork pull request workflows: require approval for first-time contributors
      (or all outside collaborators).
- [ ] Allow actions: restrict to GitHub-owned actions. The workflows only use
      `actions/*` and `github/codeql-action/*`; everything else is a pinned,
      checksum-verified release binary.
- [ ] Do not attach self-hosted runners to this repository. It is public, and a
      pull request from a fork could run arbitrary code on the runner host.
      Use GitHub-hosted runners only.

## Branch ruleset for `main` (Settings > Rules > Rulesets)

- [ ] Require a pull request before merging.
- [ ] Require conversation resolution before merging.
- [ ] Require status checks to pass, with "Require branches to be up to date
      before merging" ticked, and these checks added (exact job names):
  - [ ] `test` (Tests workflow: unit tests and shellcheck)
  - [ ] `coverage-check` (Tests workflow: coverage rules from `.github/coverage-thresholds.json`: total lines 90%, branches 80%, functions 85%, per-file lines 75%, changed lines 90%)
  - [ ] `secret-scan` (Security workflow: gitleaks over the PR commits)
  - [ ] `dependency-review` (Security workflow: fails on high severity). Add it
        last, only after the dependency graph is on and the check has passed once.
  - [ ] `codeql` (Security workflow: JavaScript/TypeScript and Actions analysis)
  - [ ] `workflow-lint` (Security workflow: actionlint and SHA-pinning check)
- [ ] Block force pushes and deletions.

## Maintenance

- Dependabot opens weekly grouped PRs for `github-actions` and `npm`. Pinned
  action SHAs are updated by Dependabot together with the version comment.
- gitleaks and actionlint are pinned by version and SHA-256 in
  `security.yml`; bump them by hand (version and checksum together).
- Do not switch any workflow to `pull_request_target`.
