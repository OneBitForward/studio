# Product repositories

The harness imposes its CI gates on every product repo it manages (first:
`OneBitForward/platform`). The standards are defined once in this repository as
reusable workflows. A product repo's CI is two small caller files that cannot
switch a gate off.

## What a product repo gets

| Reusable workflow | Jobs |
| --- | --- |
| `.github/workflows/reusable-quality.yml` | `test`, `coverage-check`, `coverage-report`, `coverage-comment` |
| `.github/workflows/reusable-security.yml` | `secret-scan`, `dependency-review`, `codeql`, `workflow-lint`, `dependency-policy` |

Rules in force (same as studio's own): total lines 90%, branches 80%, functions
85%, per-file lines 75%, changed lines 90%; gitleaks over the PR commits;
dependency review failing on high severity; CodeQL; actionlint plus the check
that every `uses:` is pinned to a 40-character commit SHA; the npm dependency
policy below.

## Dependency policy (`security / dependency-policy`)

Decided by the Product Director on 2026-12-28, after the Nx "s1ngularity"
supply-chain attack (a compromised release whose install script stole
credentials): install scripts are off by default with a short allowlist, a new
package version must be public for 14 days (security fixes can be let in
earlier, case by case), and agents and CI install from the lockfile only.
Product repos have hundreds of packages, so unlike the harness they do not list
every package by name; the rules below hold for all of them.

`lib/product-deps.js` checks the product checkout as data. The job runs no npm,
installs nothing and runs no product code; Node is a fixed version, not the
product's `.nvmrc`. On every run (`--policy`) it fails when:

- a locked package (top-level, nested, optional, peer, dev, inside a workspace)
  is not resolved from `https://registry.npmjs.org/` at exactly the canonical
  tarball URL for its real name and version (git, http, file and other
  registries all fail), has no single sha512 integrity hash, or has no exact
  version (at most 256 characters). An alias (`string-width-cjs` installing
  `string-width`, common deep in real trees) is checked under its real name and
  noted. A bundled dependency is covered by its parent's hash and noted; an
  entry marked as bundled must sit below an installed package whose
  `bundleDependencies` (as npm records it) lists the name directly below it
  (`true` covers only names in that package's own dependencies), otherwise it
  fails;
- a package has only a sha1 (or other non-sha512) integrity hash. This stays a
  hard failure: sha1 is broken for collision resistance, so it cannot prove the
  tarball is the one that was reviewed. Packages published before about 2017
  sometimes have nothing else. The remedy is to upgrade or replace the
  dependency (or the package that pulls it in) with a release that has a sha512
  hash; there is no exception list for this;
- a link (`link: true`) or a local folder is anything but a declared workspace,
  or a symbolic link lies anywhere on a workspace's path (workspaces must be
  real folders);
- a package declares install scripts (`hasInstallScript`) and its exact name and
  version are not in `.studio/dependencies.json` `allowInstallScripts`. An entry
  that no locked package uses any more fails too, so the list stays short.
  The root and workspace packages' own lifecycle scripts are product code and
  are not listed; `ignore-scripts=true` keeps them from running on install too;
- the root `.npmrc` is not in the strict form below, or does not set
  `ignore-scripts=true` and `min-release-age=14` (a larger number is fine);
- an `.npmrc` in any spelling (`.NPMRC`, `.Npmrc`) exists in a workspace or any
  other folder below the root (npm can read it when it runs there), or a root
  file other than exactly `.npmrc` is spelled that way (on a case-insensitive
  disk it is the same file). The check walks the checkout without
  following symbolic links, skipping `node_modules`, `.git` and the studio
  scripts' own `.studio-ci` folder at the root (which the CI job refuses in a
  product repository); more than 200,000 entries or 40 levels is an input error;
- `npm-shrinkwrap.json` exists at the root or in a workspace (npm would install
  from it instead of the lockfile);
- files of another package manager or runtime exist at the root or in a
  workspace: `yarn.lock`, `.yarnrc`, `.yarnrc.yml`, `.yarn/`, `.pnp.cjs`,
  `.pnp.loader.mjs`, `yarn.config.cjs`, `pnpm-lock.yaml`, `pnpm-workspace.yaml`,
  `.pnpmfile.cjs`, `bun.lock`, `bun.lockb`, `bunfig.toml`, `deno.json`,
  `deno.jsonc`, `deno.lock`; a `package.json` (root or workspace) has a `pnpm`
  or `resolutions` field; or a `packageManager` field is anything but
  `npm@<exact version>`;
- a `package.json` (root or workspace) has a `dependencies`,
  `devDependencies` or `optionalDependencies` spec that is not an exact version
  (`1.2.3`, `1.2.3-rc.1`) or `*` for a sibling workspace. A `*` must resolve
  in the lockfile to the link to the declared workspace of that name; a
  registry package of the same name fails. No ranges, tags, URLs,
  git, `file:` or `npm:` aliases. `peerDependencies` may be semver ranges (they
  are constraints for whoever installs the package) but never tags, URLs or
  aliases. Root `overrides` may only hold exact versions or `$name` of a root
  dependency;
- a `package.json` and the lockfile disagree: the dependency maps of the root
  and every workspace must equal what `package-lock.json` records for them, every
  workspace on disk must be in the lockfile, and every exact dependency must
  resolve to a lockfile entry of that version (not to an alias or another
  version). That includes `optionalDependencies`: npm 11 writes an entry for
  every platform variant (marked `optional: true` with its `os` and `cpu`) even
  on machines where it is not installed, so a missing entry fails;
- `.studio/dependencies.json` has an unknown key, a malformed entry, or an
  entry that nothing uses: an `allowInstallScripts` entry for no locked package
  with install scripts, or an `ageExceptions` entry whose name and version are
  not in the lockfile;
- `package-lock.json` is not `lockfileVersion` 3, or is missing while
  `package.json` declares dependencies, workspaces or overrides. A repository
  with neither a lockfile nor declared dependencies is reported as skipped.

Workspace patterns may be folders with at most one `*` per segment
(`packages/*`, `apps/web-*`), at most 100 patterns of at most 200 characters;
`**`, a second `*` in a segment, negations and other glob syntax (`?`, `[]`,
`{}`, `()`, `|`, `+`, backslashes) fail. Matching
is a prefix and suffix comparison, linear in the length of the name.

### `.npmrc` format

The root `.npmrc` is not read the way npm's ini parser reads it: quotes,
escapes, `${ENV}` expansion, `[sections]`, spaces and key spelling variants all
let a file say something other than what a reviewer sees. Instead it must be in
one strict form:

- empty lines, and comment lines starting with `#` or `;` in the first column;
- every other line matches `key=value` with a lower-case key (`a-z` and `-`) and
  a value of letters, digits and `. _ : / @ -` only. No leading spaces, quotes,
  `$`, backslashes or brackets. A malformed line is reported by its line number,
  never its content (it could hold a credential);
- each key appears once;
- keys come from this allowlist: `ignore-scripts` (must be `true`),
  `min-release-age` (whole days, at least 14), `update-notifier` (`true` or
  `false`; see below), `save-exact`, `engine-strict`,
  `fund`, `audit` (`true` or `false`), `package-lock` (must be `true`),
  `lockfile-version` (must be `3`), and `registry` (only
  `https://registry.npmjs.org/`).

`update-notifier=false` is recommended: without it npm checks for a new npm
version after every command. A root `.npmrc` that does not have that line is a
warning, never a failure: the check prints `warning: update-notifier=false is
missing ...` and Repositories health shows `deps-npmrc` as a warning with the
line to copy, so existing repositories keep passing.

Every other key fails, among them explicitly: `before`,
`min-release-age-exclude`, `allow-scripts`, `dangerously-allow-all-scripts`,
`replace-registry-host`, `userconfig`, `globalconfig`, `node-options`, `ca`,
`cafile`, `strict-ssl`, `script-shell`, scoped registries (`@scope:registry`)
and every credential (`_auth`, `_authToken`, `_password`). The same rules drive
the `deps-npmrc` row of Repositories health.

On pull requests (`--age`) it also compares the lockfile with the one at the
base commit and looks up each newly added name and version on the registry
(`https://registry.npmjs.org/<name>`, `time[<version>]`). It fails when a version
was published less than 14 days ago, unless that exact name and version is in
`.studio/dependencies.json` `ageExceptions`. Every lookup failure fails closed:
an HTTP error, a redirect (never followed), a timeout (30 s per request, 10
minutes in total), a document over 64 MB or more than 1 GB in total, an answer
for another package, a publish time that is not a full ISO-8601 UTC timestamp
(`2026-12-29T12:00:00.000Z`) or lies more than a day in the future, an
unpublished package. A base lockfile over 64 MB or one git cannot read is an
input error (exit 2, which fails the job). More than 500 new
versions in one pull request fail with a request to split the change. Only
validated package names are put into the fixed registry URL.

Output is one `file: message` line per problem, with text from the repository
cleaned of control and direction characters. Exit 0 pass or skipped, 1 a rule
failed, 2 the input could not be read (invalid JSON, a symbolic link, a file
outside the repository).

Run it locally before pushing, from a studio checkout:

```sh
node <studio>/lib/product-deps.js --policy .
node <studio>/lib/product-deps.js --age . --base origin/main
```

The shared quality workflow installs with `npm ci --ignore-scripts --no-audit
--no-fund` by default and sets `npm_config_ignore_scripts=true` for the install
step whatever `install-command` says. A package that is approved for install
scripts is rebuilt explicitly in `install-command`, for example
`npm ci --ignore-scripts && npm rebuild --ignore-scripts=false <name>`.

What this policy does not cover:

- `install-command` and `test-command` are chosen by the product and run
  product code by design (in the read-only `test` and `coverage-report` jobs).
  The policy cannot stop a product from writing `npm install` there; that is
  caught in review, and the `ignore_scripts` environment still applies to it.
- The release-age lookup runs on pull requests only. A version that was
  already on the default branch before this version of the check is not
  re-checked; npm's own `min-release-age` covers new resolutions locally.
- `hasInstallScript` is data in the lockfile, so a hand-edited lockfile can
  leave it out. The allowlist decides which packages are deliberately rebuilt;
  the real protection is that scripts are off everywhere (`.npmrc`, every CI
  install).
- The `security / dependency-policy` and `quality / test` jobs are in
  different workflows, so the product's install can start before the policy
  result is known; scripts being off covers that window.
- `npm_config_*` variables in a product workflow's own `env:` (for example
  `npm_config_ignore_scripts: "false"` on a job that runs `npm ci` itself) are
  outside this gate: it reads files, not workflow environments. The shared
  quality workflow sets its own value for its install step; anything else is
  caught in review.
- The resolve check proves the pinned studio commit is on studio `main`, not
  that it is recent. An old commit, even one whose change was later reverted,
  can still be pinned; Repositories health reports a pin that is behind.
- Corepack is not enabled by the shared workflows, so a `packageManager` field
  does not switch the npm version they use; the field is checked only so it
  cannot name another package manager.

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

Coverage comparison: the PR comment shows each metric against the base commit.
A push run (the default branch) saves its lcov in the Actions cache under
`coverage-base-<settings hash>-<commit sha>` (the hash covers the test and install commands, the lcov path and the Node version file; in studio's own workflow, the workflow file, `package.json` and `.nvmrc`; the PR job computes it from its own checkout, so a PR that changes them misses); `coverage-report` restores the entry for the PR's
base commit (read-only, `actions/cache/restore`) and does not run the base
tests. Whenever there is no usable stored file (no entry, evicted, the base commit had no push
run, or the file fails the checks) it check out and measure the base commit as before. Caches saved on
the default branch are readable from PR runs, and PR runs cannot write into
that scope. The restored file is data: it goes through the same strict lcov
parser as the PR's own lcov, with file names sanitised, so it can add nothing
to the comment that the PR's own lcov could not. The saving shows from the first
PR after the change reaches the default branch.

## Onboarding

Once per machine, if you use Turborepo: run `turbo telemetry disable`. Turborepo
sends anonymous usage data unless it is turned off. `bin/studio doctor` shows an
`info` row ("Turborepo telemetry is enabled") with that command when `turbo` is
on PATH and telemetry is on; it never warns or fails, and shows nothing when
telemetry is already off. Setup does not run it for you: `turbo` is not a
harness dependency and installs per product.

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
security / dependency-policy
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
- Require the seven status checks above, with "Require branches to be up to date".
- Block force pushes and deletions.
- Require code owner review for `.github/` with a `CODEOWNERS` entry for the
  Director, so the callers (the only place a gate could be dropped) cannot
  change unreviewed. Removing a caller makes its required checks never report,
  which blocks merging.
- Actions settings as in [github-setup.md](github-setup.md): read-only default
  token, approval for outside contributors, no self-hosted runners.

## What a product may configure

Only things that make the gate stricter or describe the project:

- `.studio/dependencies.json`: the approved exceptions (`allowInstallScripts`,
  `ageExceptions`), each with exact `name` and `version`, a `reason`,
  `approvedBy: "Product Director"` and the `approved` date. The check verifies
  the shape, not who approved; the approval itself is given in the pull request.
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
in studio and let the bump reach each product repo. The harness merges Dependabot's bump by itself once
every required check is green, or opens its own `studio-fix/workflows-current` pull request when the pin is
behind and no bump is open (see [repo-health.md](repo-health.md#checks-that-fix-themselves)). A product repo keeps the old standard until that PR merges, so a security
fix in the standards should be followed by a manual check that every product
bumped. gitleaks and actionlint versions are pinned inside the reusable
workflows (and duplicated in studio's own `security.yml`); bump them in both
places together.

## Upgrading to this harness version

### Dependency policy (2026-12-29)

This version adds the required check `security / dependency-policy`. The
harness's Repositories page lists it as required for product repos, but while
a repository's default branch does not produce it yet (the caller still pins an
older studio commit) the required-checks row is a warning with this note, not a
failure. Once it runs on the default branch it must be required. In the product
repo, in one pull request:

1. Add or update the root `.npmrc` (the template is
   `templates/product-repo/npmrc`; it is stored without the dot because the
   studio repository itself may only have a root `.npmrc`, so copy it as
   `.npmrc`):

   ```ini
   ignore-scripts=true
   min-release-age=14
   update-notifier=false
   ```

   Every other line must follow the strict format in ".npmrc format" above:
   remove scoped registries, `strict-ssl`, credentials (use a CI secret or a
   user-level `~/.npmrc`, never the repository) and any key not on the
   allowlist, and delete `.npmrc` files in workspaces and other folders. Remove
   `yarn.lock`, pnpm or bun files and set `packageManager` to
   `npm@<exact version>` or drop it.
2. Add `.studio/dependencies.json` (template:
   `templates/product-repo/.studio/dependencies.json`):

   ```json
   {
     "allowInstallScripts": [],
     "ageExceptions": []
   }
   ```

   Run `node <studio>/lib/product-deps.js --policy .` with the new studio
   commit. For each package it reports as having install scripts, decide with
   the Director whether it really needs them (many native packages ship
   prebuilt binaries and work without); list the ones that do, for example
   `{ "name": "esbuild", "version": "0.25.0", "reason": "Installs its platform binary", "approvedBy": "Product Director", "approved": "2026-12-29" }`,
   and rebuild them in `install-command`.
3. Pin every dependency spec in every `package.json` to an exact version (`npm
   pkg set` or edit by hand, then regenerate the lockfile once with npm 11 and
   `--ignore-scripts`).
4. Set `install-command` to `npm ci --ignore-scripts --no-audit --no-fund` (plus
   any approved rebuilds), add the npm `cooldown: default-days: 14` to
   `.github/dependabot.yml` (see the template), and bump the caller pins.
5. After the pull request has run `security / dependency-policy` once, the
   Director adds it to the ruleset's required checks.

### Pinned-actions parser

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

The `resolve` job of both reusable workflows runs only on `pull_request`,
`push`, `merge_group`, `workflow_dispatch` and `schedule` events; any other
event fails before anything is read (`pull_request_target`, `workflow_run`,
`issue_comment` and similar run with the base repository's privileges on code or
input from someone else, and a new event type is refused until it is reviewed). It also
checks that the studio commit the caller pinned is on studio's `main` history:
GitHub's compare API for `<sha>...main` must answer `ahead` (the commit is an
ancestor of main) or `identical`; any other answer, an error or a timeout (60
seconds) fails the job, with the job's own read-only token. **Products must pin
commits that are on studio `main`**, never a branch or pull request commit. The
only exception is studio's own self-test: when the calling repository is
`OneBitForward/studio` itself, the workflow may come from the run's own commit
(`github.sha`: the push, dispatch or pull request merge commit) or the pull
request head, because those are not on main yet. A product repository never
matches that condition (`github.repository` is the caller), so it cannot use
it.

Required jobs that depend on others (`coverage-check`, `workflow-lint`, `dependency-policy`) run with
`if: !cancelled()` and fail unless every needed job succeeded, so a failed
`resolve` never produces a skipped or passing check. The studio repository is
hard-coded (`OneBitForward/studio`) and the commit must be exactly 40
lower-case hex characters, matched against the whole value (`[[ $sha =~ ... ]]`,
not a line-by-line `grep`);
the scripts are never taken from the caller. `.github/scripts/check-required-guards.mjs`
enforces the guard on both reusable workflows.

## Self-test

`.github/workflows/selftest-reusable.yml` calls the reusable workflows through
local references against `.github/fixtures/sample-product/` whenever the
reusable files, scripts, fixtures or templates change. Its checks are named
`selftest-quality / ...` and `selftest-security / ...` and are not required.
`test/reusable-resolve.test.js` runs the `resolve` script of both workflows
with a fake `gh` to prove the refused events, the main-history check and the
self-test exception. `selftest-dependency-policy` runs the policy over `.github/fixtures/dependency-policy/`:
`pass` must pass and every `fail-*` case must fail with exit 1 (the fixtures use
a made-up `@studio-fixture` scope). The step runs with `set -euo pipefail` and
fails when a fixture has no `npmrc` file to rename.
Studio's own `tests.yml` and `security.yml` are intentionally not rewritten to
call the reusable workflows: that would rename the required checks.
