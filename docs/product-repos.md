# Product repositories

The harness imposes its CI gates on every product repo it manages (first:
`OneBitForward/platform`). The standards are defined once in this repository as
reusable workflows. A product repo's CI is two small caller files that cannot
switch a gate off.

## What a product repo gets

| Reusable workflow | Jobs |
| --- | --- |
| `.github/workflows/reusable-quality.yml` | `test`, `coverage-check`, `coverage-report`, `coverage-comment` |
| `.github/workflows/reusable-security.yml` | `secret-scan`, `dependency-review`, `codeql`, `workflow-lint` |

Rules in force (same as studio's own): total lines 90%, branches 80%, functions
85%, per-file lines 75%, changed lines 90%; gitleaks over the PR commits;
dependency review failing on high severity; CodeQL; actionlint plus the check
that every `uses:` is pinned to a 40-character commit SHA.

The pin check parses YAML with a real parser (aliases, merge keys, tags, flow
collections and every document in a file are resolved) and fails on anything
it cannot classify for certain. It scans `.github/workflows/**` (nested files
too), every `action.yml` under `.github/actions`, and every local `./` action a
workflow reaches. Pinned means `owner/repo[/path]@<40 lowercase hex>`,
`docker://...@sha256:<64 hex>`, or a local `./path` inside the repository whose
`action.yml` exists, is not reached through a symbolic link and is itself
clean. Job `container` and `services` images must be pinned to a digest too.
In a Docker action, `runs.image` must be `docker://<image>@sha256:<64 hex>`
(lowercase prefix). Local actions that build from a Dockerfile are refused
(code `dockerfile-action`), and so is `runs.using: docker` without an image.
Proving what a Dockerfile pulls would take a second parser for its own grammar
(build stages, heredocs, mounts, frontends), which is the same trap the old
text check fell into. Build and publish the image instead, then pin it by
digest.
The check covers references only: a pinned action or image can still download
other code when it runs.

It fails on: tags, branches, short or uppercase SHAs, expressions in `uses`, a
`uses` key anywhere GitHub does not read it, symbolic links, files that are not
plain UTF-8 text (NUL bytes, UTF-16/32, invalid UTF-8, line breaks other than
LF and CRLF), files over 1 MB, more than one YAML document, and any YAML error
or warning.

The check needs the studio's one npm package (`yaml`). `workflow-lint`
installs exactly what the studio lockfile lists into `.studio-ci/node_modules`:
each tarball is downloaded from its exact canonical npm registry URL for the
locked name and version, must match the lockfile's sha512 integrity hash, and
its `package.json` must name that package and version; nothing is executed (so
no install scripts). A
failed download or a mismatch fails the job, and the check refuses to start if
`yaml` resolves to any copy outside `.studio-ci`.

Trust separation: product code runs only in `test` and `coverage-report`, with a
read-only token and no secrets. The scripts that judge coverage and lint come
from this repository at the same commit as the called workflow (checked out
into `.studio-ci`, never from the product repo). `coverage-comment` is the only
job with a write token and runs no repository code. All inputs reach shell
through `env`, never interpolated into `run:`.

## Onboarding

1. Copy `templates/product-repo/` into the product repo (a future
   `studio repo init` does this). Replace `__STUDIO_SHA__` with the 40-character
   commit SHA of the studio release and `__STUDIO_VERSION__` with its tag.
   Until replaced, the pin check (and GitHub) rejects the files on purpose.
2. Set the inputs in `studio-quality.yml`: `test-command` must write an lcov
   file to `lcov-path`. Keep the caller job ids `quality` and `security`: they
   are part of the required check names.
3. Merge the PR. The checks must run once before they can be marked required.
4. The Director applies the settings below.

The callers must keep the `permissions` shown in the templates. A reusable
workflow cannot get more than its caller grants, and `codeql` needs
`security-events: write`; both callers also grant `actions: read` so the job
`resolve` can read which studio commit the run loaded (the `job` context does not
expose it; the run's `referenced_workflows` does).

Prerequisites on the product repo: Actions enabled; dependency graph on (for
`dependency-review`); the studio repo must be readable by the product repo's
workflows (it is public; if it ever becomes private, set Settings > Actions >
General > Access on studio to allow the organisation's repositories). On
private repos, CodeQL and dependency review need GitHub Advanced Security.

## Required status checks

GitHub names a called job `<caller job id> / <called job id>`. With the template
caller job ids the exact names are:

```
quality / test
quality / coverage-check
security / secret-scan
security / dependency-review
security / codeql
security / workflow-lint
```

`quality / resolve`, `security / resolve`, `quality / coverage-report` and `quality / coverage-comment` are optional and
must not be required (the comment job is skipped for forks and Dependabot).
Add `security / dependency-review` last, after it has passed once. Studio's own
required names (`test`, `coverage-check`, ...) are unchanged and apply only to
this repository.

## Branch rules the Director applies by hand

The bot account is not an admin, so these are set in the product repo's
Settings > Rules > Rulesets, for `main`:

- Require a pull request; require conversation resolution.
- Require the six status checks above, with "Require branches to be up to date".
- Block force pushes and deletions.
- Require code owner review for `.github/` with a `CODEOWNERS` entry for the
  Director, so the callers (the only place a gate could be dropped) cannot
  change unreviewed. Removing a caller makes its required checks never report,
  which blocks merging.
- Actions settings as in [github-setup.md](github-setup.md): read-only default
  token, approval for outside contributors, no self-hosted runners.

## What a product may configure

Only things that make the gate stricter or describe the project:

- `node-version-file`, `install-command`, `test-command`, `lcov-path`,
  `codeql-languages`: describe the project. `test-command` is the product's own
  code and runs in the read-only job; if it does not produce a non-empty lcov
  file the gate fails.
- `thresholds-file`: JSON with any of `lines`, `branches`, `functions`,
  `perFileLines`, `changedLines`. A value below the studio default, an unknown
  key or a value above 100 fails the job. Raising is allowed.

No input disables a job or lowers a gate. `codeql-languages` must include
`actions` and every language present in the repo. The job fails on a list without
`actions` or with an unknown identifier (`actions`, `c-cpp`, `csharp`, `go`,
`java-kotlin`, `javascript-typescript`, `python`, `ruby`, `rust`, `swift`). The
gate cannot detect a language you leave out, so keep the list complete.

## Updating

The callers pin `OneBitForward/studio/.github/workflows/<file>@<40-char SHA> # <version>`.
The template `dependabot.yml` covers `github-actions`, so Dependabot opens a PR
that bumps the SHA and the version comment. Rolling out a new gate is: merge it
in studio, tag it, let Dependabot open the bump in each product repo, review and
merge. A product repo keeps the old standard until that PR merges, so a security
fix in the standards should be followed by a manual check that every product
bumped. gitleaks and actionlint versions are pinned inside the reusable
workflows (and duplicated in studio's own `security.yml`); bump them in both
places together.

## Upgrading to this harness version

This version replaces the line-based pin check with a YAML parser. Moving the
caller pin to it can make `security / workflow-lint` fail on files the old
check passed:

- Composite and other actions under `.github/actions/**` are scanned, and so
  are workflow files in subdirectories of `.github/workflows` (reported with a
  note, since GitHub does not run them).
- A local `./path` in `uses` must stay inside the repository, must exist, must
  not pass through a symbolic link, and its `action.yml` is checked too. A
  local reusable workflow must be a file directly in `.github/workflows`.
  `./.studio-ci/...` is refused (that folder is reserved for the studio
  scripts, and a repository that contains `.studio-ci` fails the job).
- Job `container` and `services` images must be pinned to a digest, whether
  written as a string or as `image:`. For example
  `image: postgres:16@sha256:<64 hex>` instead of `image: postgres:16`. Find the
  digest with `docker buildx imagetools inspect postgres:16`.
- Local Docker actions that build from a Dockerfile (`runs.image: Dockerfile`,
  or `runs.using: docker` without an image) are refused. Publish the image to
  a registry and set `runs.image: docker://<image>@sha256:<64 hex>`.
- A key that reads as `jobs`, `steps`, `container`, `services`, `image`,
  `runs`, `uses` or `using` but is spelled differently (`Container:`,
  `Image:`, fullwidth letters) fails. Free-form maps such as `env` and `with`
  are exempt, except for `uses`.
- `jobs`, a job, `steps`, a step, `services`, a service and `container` must be
  written as mappings or lists; an expression in their place (for example
  `services: ${{ fromJSON(vars.S) }}`) fails.
- Two names in one directory that are the same when case and character width
  are ignored (`tools/Foo` and `tools/foo`, `key` with the Kelvin sign
  U+212A in place of `k`,
  fullwidth letters, or the same name twice) fail with code `name-collision`.
  A macOS or Windows runner checks the repository out case-insensitively and
  keeps only one of them, so the scanned file may not be the one that runs.
  Every directory the check lists counts: the repository root, `.github`,
  `.github/workflows`, `.github/actions`, and every directory on the path to a
  local action or reusable workflow. Rename or remove one of the two.

Dry-run the check before bumping the pin. Check out the studio at the new
commit, install its dependency and point the check at the product repository:

```sh
git clone https://github.com/OneBitForward/studio /tmp/studio-next
git -C /tmp/studio-next checkout <new-sha>
(cd /tmp/studio-next && npm ci --ignore-scripts)
cd <product-repo> && node /tmp/studio-next/.github/scripts/check-pinned-actions.mjs .github/workflows
```

It prints `file:line: reason` for every problem and exits 1 if there is any.

## Fail-closed rules

Required jobs that depend on others (`coverage-check`, `workflow-lint`) run with
`if: !cancelled()` and fail unless every needed job succeeded, so a failed
`resolve` never produces a skipped or passing check. The studio repository is
hard-coded (`OneBitForward/studio`) and the commit must be 40 hex characters;
the scripts are never taken from the caller. `.github/scripts/check-required-guards.mjs`
enforces the guard on both reusable workflows.

## Self-test

`.github/workflows/selftest-reusable.yml` calls the reusable workflows through
local references against `.github/fixtures/sample-product/` whenever the
reusable files, scripts, fixtures or templates change. Its checks are named
`selftest-quality / ...` and `selftest-security / ...` and are not required.
Studio's own `tests.yml` and `security.yml` are intentionally not rewritten to
call the reusable workflows: that would rename the required checks.
