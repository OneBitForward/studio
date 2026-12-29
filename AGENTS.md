# Working on OneBit Studio

The human Product Director approves scope and reviews outcomes. Roles follow [claude/STUDIO.md](claude/STUDIO.md): the top-tier model plans and decides, Opus and Sonnet subagents implement by difficulty, and the configured second reviewer (Codex by default, run with `bin/studio review <pr-number>`) reviews every PR. Start with the [README](README.md). Keep real credentials, production data and local databases outside Git.

This repository owns harness implementation. The platform monorepo owns product code and the shared design system.

Develop on a feature branch and open a PR against `main`. Have the architecture and security gates and the second reviewer review the diff, address actionable findings, and verify checks. Agents may auto-merge after checks and reviews pass. Production deploys, schema migrations, spending, public publishing and security exceptions need the Product Director.

Work through the agreed backlog in dependency order. Start the next ready task while capacity is available. Pause for decisions that need the Product Director and continue independent work where possible.

Use lower-cost agents for well-scoped work when delegation saves tokens without sacrificing quality. If a rate limit blocks active work, record the branch, last verified step and next action in a local checkpoint. Wait until the reset, then retry and continue. If the session ends, read the checkpoint when work resumes.

Use local Qwen3 Coder 30B for bounded routine tasks when it can meet the same quality, security, maintainability and efficiency standards. Verify its output before using it. The official Telegram channel plugin for Claude Code carries the Product Director's conversation with the studio.

Agents and reviewers can open Chrome to test local changes.

Capture durable instructions and decisions from the Product Director when they are given. Update this file for working agreements and the relevant plan, specification or backlog for product decisions. When a correction exposes a recurring failure, record the rule that prevents it and add a regression check when the behavior can be tested. Replace superseded guidance and leave private details and conversation transcripts out of Git.

## Dependencies

The harness has one npm dependency, the `yaml` parser used by the pinned-actions check. A new dependency needs the Product Director's approval and a stated reason in the PR, zero transitive dependencies or ones that were each reviewed, an exact version pin, a release that has been public for at least 14 days, install scripts off (`.npmrc` and `--ignore-scripts`) and lockfile-only installs (`npm ci`, never `npm install` in CI or docs). Commit `package-lock.json` with its integrity hashes, and add the package to `config/dependencies.json` (name, exact version, its sha512 `integrity` from the lockfile, reason, `approvedBy: "Product Director"`, date): CI (`node lib/harness-deps.js --policy`) fails on any locked package that is not listed there, is nested, is not resolved from the exact registry tarball URL for its name and version, has a sha512 hash other than the approved one, or has install scripts. `.npmrc` sets `min-release-age=14` (days), so npm itself refuses to resolve a release younger than 14 days when the lockfile is created or changed; this is the enforced form of the 14-day rule, and Dependabot's npm cooldown matches it. `approvedBy` in `config/dependencies.json` is only a string: the check enforces that every package is added explicitly and reviewed in a PR, not who approved it, so the Director's approval itself remains a working agreement. Dependabot updates follow the same rules: check the age and the transitive dependencies before merging.

Product repositories follow the dependency policy in [docs/product-repos.md](docs/product-repos.md#dependency-policy-security--dependency-policy), enforced by the required check `security / dependency-policy` (`lib/product-deps.js`): install scripts off (`.npmrc` `ignore-scripts=true` and `npm ci --ignore-scripts`), a short allowlist of packages that may run them in `.studio/dependencies.json` `allowInstallScripts` (exact name and version, reason, Product Director's approval), every locked package from the public registry at its exact tarball with a sha512 hash, exact versions in every `package.json`, and releases at least 14 days old (`min-release-age=14`, plus a publish-date lookup for every version a pull request adds; a security fix that cannot wait goes in `ageExceptions` with the Director's approval). Agents install from the lockfile only and never add an allowlist or age exception without the Director's approval in that pull request.

## Keeping the architecture current

`architecture/model.json` is the single source of truth for the dashboard's Architecture page and `docs/architecture.md`. A change that adds or removes a `studio` command, a `lib/` module, a workflow, a config key in `config/schema.txt`, a dashboard page or an agent under `claude/agents` updates the model in the same PR, then runs `npm run architecture:docs`. When planned or in-review work lands, move its `wouldBe` entries to `evidence` and set it to `live`. Tests fail otherwise. Write the model in plain language for the Product Director.

## Browser development

Use [Chrome for Developers Modern Web Guidance](https://developer.chrome.com/docs/modern-web-guidance) when changing HTML, CSS or browser behavior. Search for the relevant use case and retrieve the guide before choosing the implementation: `studio web-guidance search "<2-5 word query>"`, then `studio web-guidance retrieve <id>[,<id>]` (the `modern-web-guidance` skill, linked by `studio link`, says how). The wrapper runs the version pinned in `config/agent-tools.json`, offline and sandboxed. Never run `npx modern-web-guidance@latest`, its `install` command or the upstream Claude plugin: they run the newest release without review. To move to a newer release, review it the way [docs/web-guidance.md](docs/web-guidance.md) describes (at least 14 days old, no install scripts or dependencies, still offline) and change the pin in a pull request.

This project's browser target is Baseline 2024. Use progressive enhancement for newer capabilities and verify that the underlying controls still work. Check keyboard navigation, narrow layouts and both color modes in Chrome for affected screens.
