# OneBit Studio

OneBit Studio is a harness for running a small product studio with AI agents. A Product Director sets direction and answers questions. Agents plan, build and review the products, and the harness holds the workflow around them: a six-stage product lifecycle, a second review on every pull request, approval gates for the decisions that matter, a local web app (Studio Console) and an optional Telegram channel. It runs on your own machine, with your Claude subscription.

The harness is the workflow, the reviews and the Console. How your products repository is built is your choice; a monorepo is optional.

## Status and support

Published as is, for whoever finds it useful. There is no support promise. The harness is opinionated: it uses 1Password for its one secret by default and Telegram for the Director's chat, and says so rather than hiding it.

## What you get

- **A workflow.** A product goes from brief to spec and clickable prototype, architecture, build, launch and maintenance, with a fresh Product Lead session for each product. See [product lifecycle](docs/product-lifecycle.md) and [starting a product](docs/product-kickoff.md).
- **Reviews and gates.** A Code Reviewer (Codex by default, or Claude) reviews every pull request, Architecture and Security Reviewers review diffs, and reusable CI workflows hold product repositories to the same coverage, security and dependency rules. Production deploys, schema migrations, spending, public publishing and security exceptions always need the Director. See [second review](docs/second-review.md), [product repositories](docs/product-repos.md) and [repository health](docs/repo-health.md).
- **Studio Console.** A local web app on 127.0.0.1: what needs you, health of this machine and every managed repository, questions, settings, the architecture map, the product lifecycle and the design system gallery. See [doctor and Studio Console](docs/doctor-and-console.md).
- **A Telegram channel.** Agents ask the Director through `studio ask`; routine questions can be answered from the chat, and high-stakes ones only in the Console or at the terminal. See [Director channel](docs/director-channel.md).
- **Local models.** Ollama models for summaries, drafts, classification and embeddings, benchmarked with `studio bench`. Their output is always verified, and nothing is sent off the machine. See [local models](docs/local-models.md).

## Requirements

- macOS today. Linux and Windows through WSL2 are written for but not verified yet.
- [Homebrew](https://brew.sh), which installs the rest from the `Brewfile`: git, gh, node (24 or later), tmux, jq, bun, uv, ollama and shellcheck, plus fonttools.
- A Claude subscription and Claude Code (never an API key).
- Optional: Codex (the default Code Reviewer; `STUDIO_REVIEWER=claude` uses Claude instead), Ollama models, a Telegram bot for the channel, Chrome for prototype screenshots, Tailscale. On macOS the `Brewfile` also installs 1Password with its CLI: the harness reads its one secret from it by default (an opinionated choice; `STUDIO_SECRETS=keychain` uses the OS store instead).

## Install and first run

```sh
git clone https://github.com/OneBitForward/studio.git
cd studio
bin/studio bootstrap
```

`bootstrap` is safe to run again. It installs the dependencies, links the Claude Code configuration, starts Ollama, pulls the local models and runs `doctor`. `--dry-run` shows the steps without running them. More in [setup](docs/setup.md).

```sh
bin/studio doctor    # read-only health check: PASS, WARN or FAIL, each with a fix
bin/studio console   # open Studio Console in your browser
bin/studio update    # pull the latest harness and re-apply every step
```

`bin/studio link` (run by `bootstrap` and `update`) puts a `studio` command on your PATH. `bin/studio help` lists every command; [commands and settings](docs/commands-and-settings.md) explains them and the per-machine settings.

## Daily use

Open Studio Console and fill in the new product form on the Product lifecycle page. The Console opens the product's card: choose Start the Product Lead there, and it starts working. Then answer on the Needs you page, which is where the Console opens: questions, and Product Leads waiting for you. The same flow works from the terminal:

```sh
studio product new <name>        # a worktree, the brief, the spec and the stage tracker
studio product start <name>      # the Product Lead session (then: attach, stop, sessions)
studio product check <name>      # the spec-to-prototype check
studio product preview <name>    # the prototype on 127.0.0.1, with optional screenshots
studio product list              # your products and their stages
studio questions --open          # what is waiting for the Director
studio review <pr-number>        # the second review of a pull request
```

## Security stance

Security effort goes to the products and what gets deployed: pull request gates, CI scans, a dependency policy (exact pins, releases at least 14 days old, install scripts off, installs from the lockfile), secrets kept out of Git, logs and messages, and approvals that agents can never give for the Director. Studio Console listens on 127.0.0.1 only, and an answer from Telegram never counts for a high-stakes question.

This machine, and the processes that run on it as your user, are trusted. The harness does not try to stop a local process of yours that sets out to forge your actions, and it says so. Read what it does and does not defend against in the [threat model](docs/threat-model.md).

## Docs

- [How the studio is built](docs/architecture.md): every part, who talks to whom, and which decisions need the Director
- [Product lifecycle](docs/product-lifecycle.md): the six stages, who does what, and where your answer counts
- [Starting a product](docs/product-kickoff.md): kickoff, Product Lead sessions, brief, spec and prototype
- [Product repositories](docs/product-repos.md): the CI gates and the dependency policy for every product repository
- [Repository health](docs/repo-health.md): what Repositories health checks and how to confirm what GitHub hides
- [GitHub repository setup](docs/github-setup.md): the admin checklist
- [Threat model](docs/threat-model.md): what the harness defends against and what it does not
- [Studio Console from your phone](docs/console-remote.md): remote access over Tailscale, its checks and the live verification checklist
- [Modern Web Guidance](docs/web-guidance.md): the pinned, offline browser guidance and its deny rules
- [Setup](docs/setup.md): installing, the `studio` command on PATH, Turborepo telemetry
- [Commands and settings](docs/commands-and-settings.md): every command and every per-machine setting
- [Doctor and Studio Console](docs/doctor-and-console.md): the health checks and the Console in detail
- [Director channel](docs/director-channel.md): questions, answers, approval tiers, the Telegram concierge
- [Secrets](docs/secrets.md): how secrets are read and never stored
- [Second review](docs/second-review.md): how `studio review` works
- [Choosing local models](docs/local-models.md): benchmarking Ollama models
- [Repository layout](docs/layout.md): what is where in this repository

Working agreements for agents are in [AGENTS.md](AGENTS.md) and [claude/STUDIO.md](claude/STUDIO.md).

## License

[MIT](LICENSE). Copyright (c) 2026 OneBit Forward.
