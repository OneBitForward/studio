# Working on OneBit Studio

The human Product Director approves scope and reviews outcomes. Roles follow [claude/STUDIO.md](claude/STUDIO.md): the top-tier model plans and decides, Opus and Sonnet subagents implement by difficulty, and the configured second reviewer (Codex by default, run with `bin/studio review <pr-number>`) reviews every PR. Start with the [README](README.md); the earlier pilot walkthrough is in [docs/legacy-forward-loop-readme.md](docs/legacy-forward-loop-readme.md). Build the first milestone with synthetic local inputs. Keep real credentials, production data and local databases outside Git.

This repository owns harness implementation. The platform monorepo owns product code and the shared design system.

Develop on a feature branch and open a PR against `main`. Have the architecture and security gates and the second reviewer review the diff, address actionable findings, and verify checks. Agents may auto-merge after checks and reviews pass. Production deploys, schema migrations, spending, public publishing and security exceptions need the Product Director.

Work through the agreed backlog in dependency order. Start the next ready task while capacity is available. Pause for decisions that need the Product Director and continue independent work where possible.

Use lower-cost agents for well-scoped work when delegation saves tokens without sacrificing quality. If a rate limit blocks active work, record the branch, last verified step and next action in a local checkpoint. Wait until the reset, then retry and continue. If the session ends, read the checkpoint when work resumes.

Use local Qwen3 Coder 30B for bounded routine tasks when it can meet the same quality, security, maintainability and efficiency standards. Verify its output before using it. Telegram carries the Product Director's conversation with the studio.

Agents and reviewers can open Chrome to test local changes.

Capture durable instructions and decisions from the Product Director when they are given. Update this file for working agreements and the relevant plan, specification or backlog for product decisions. When a correction exposes a recurring failure, record the rule that prevents it and add a regression check when the behavior can be tested. Replace superseded guidance and leave private details and conversation transcripts out of Git. Update [work context](docs/work-context.md) when a milestone or durable decision changes what the paired Telegram bot should know.

## Browser development

Use [Chrome for Developers Modern Web Guidance](https://developer.chrome.com/docs/modern-web-guidance) when changing HTML, CSS or browser behavior. Search for the relevant use case and retrieve the guide before choosing the implementation.

This project's browser target is Baseline 2024. Use progressive enhancement for newer capabilities and verify that the underlying controls still work. Check keyboard navigation, narrow layouts and both color modes in Chrome for affected screens.
