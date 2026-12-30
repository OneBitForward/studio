# How the studio is built

<!-- Generated from architecture/model.json by `npm run architecture:docs`. Do not edit by hand. -->

OneBit Studio is a team of AI agents that runs on one computer, the Studio machine. You set direction and approve the decisions that matter. The agents plan, build, review and ship. This page shows every part, who talks to whom, and what never leaves the machine.

The same model drives the Architecture page of Studio Console (`bin/studio console`, then Architecture). Tests fail when the harness gains or loses a command, module, workflow, setting, page or agent and this model is not updated.

Status: **Live** is in the repository now. **In review** is in an open pull request. **Planned** is agreed but not built.

Enforcement: **Enforced in code** means the harness itself refuses otherwise. **Enforced by GitHub** means branch rules and required checks. **By working agreement** means agents are instructed to follow the rule; nothing technical stops them.

## System map

```mermaid
flowchart TB
  subgraph zone_you["You"]
    subgraph layer_people["You"]
      director_phone["You, on your phone"]
      director_desk["You, at the machine"]
    end
  end
  subgraph zone_internet["Internet"]
    subgraph layer_services["Online services"]
      telegram["Telegram"]
      onepassword["1Password vault"]
      ai_services["Claude and Codex"]
      remote_access["Remote access"]
    end
  end
  subgraph zone_machine["The Studio machine (stays local)"]
    subgraph layer_doors["Ways in"]
      front_desk["Telegram front desk"]
      dashboard["Studio Console"]
      studio_cli["studio command"]
      product_kickoff["Product kickoff"]
    end
    subgraph layer_foundations["Foundations"]
      director_inbox["Questions for you"]
      health_check["Health check"]
      settings["Machine settings"]
      secrets["Secrets on demand"]
      lessons["Lessons"]
      costs["Costs"]
      local_models["Local models"]
      harness_checkout["Installed harness"]
    end
    subgraph layer_team["Agent team"]
      security_reviewer["Security Reviewer"]
      architecture_reviewer["Architecture Reviewer"]
      code_reviewer["Code Reviewer"]
      brain["Lead agent"]
      engineers["Engineers"]
      web_guidance["Web guidance"]
    end
  end
  subgraph zone_github["GitHub"]
    subgraph layer_repos["Code and shared checks"]
      shared_workflows["Shared checks"]
      product_repos["Product repos"]
      branch_rules["Branch rules, merge"]
      ci_gates["Automatic checks"]
      harness_repo["Studio repository"]
      repo_health["Repository health"]
    end
  end
  subgraph zone_next["Coming next"]
    subgraph layer_planned["Planned"]
      setup_wizard["Setup wizard (Planned)"]
      learning_loop["The Loop (Planned)"]
    end
  end
  director_phone <-->|"you read pings and reply"| telegram
  telegram <-->|"your replies reach the front desk"| front_desk
  front_desk -->|"writes your answer as a reply file"| director_inbox
  director_desk -->|"you open Studio Console in a browser"| dashboard
  director_desk -->|"you answer high-stakes questions in the Console or at the terminal"| studio_cli
  dashboard -->|"every page calls the studio command"| studio_cli
  brain -->|"asks you, runs reviews, reads secrets"| studio_cli
  brain -->|"hands out tasks"| engineers
  brain -->|"asks for a second review of each pull request"| code_reviewer
  brain -->|"asks for an architecture review"| architecture_reviewer
  brain -->|"asks for a security review"| security_reviewer
  brain -->|"agents think on the Claude and Codex subscriptions"| ai_services
  studio_cli -->|"studio doctor"| health_check
  studio_cli -->|"studio config"| settings
  studio_cli -->|"studio secrets"| secrets
  studio_cli -->|"studio ask and answer"| director_inbox
  secrets -->|"reads one secret when needed"| onepassword
  engineers -->|"routine drafts and summaries"| local_models
  harness_checkout -->|"bootstrap and update fetch the pinned package"| web_guidance
  engineers -->|"open pull requests"| product_repos
  engineers -->|"open pull requests"| harness_repo
  harness_repo -->|"studio update pulls main"| harness_checkout
  ci_gates -->|"check every pull request"| harness_repo
  branch_rules -->|"make the checks required"| ci_gates
  product_repos -->|"call the shared gates"| shared_workflows
  repo_health -->|"reports on"| product_repos
  brain -->|"follows the Product Lead's stages"| product_kickoff
  remote_access -->|"forwards only your login, from the devices you chose"| dashboard
  lessons -->|"lessons feed the planned Loop"| learning_loop
  classDef inreview stroke-dasharray: 6 3
  classDef planned stroke-dasharray: 2 3,opacity:0.8
  classDef group0 stroke-width:3px
  class security_reviewer,architecture_reviewer,code_reviewer,engineers,branch_rules,ci_gates group0
  class setup_wizard,learning_loop planned
```

## Parts, layer by layer

### You

The Product Director: on a phone, or at the Studio machine.

| Part | What it does | Status |
| --- | --- | --- |
| You, on your phone | You get pings and answer routine questions in Telegram. | Live |
| You, at the Studio machine | You check health, change settings and approve high-stakes decisions. | Live |

### Online services

Services on the internet that the studio uses.

| Part | What it does | Status |
| --- | --- | --- |
| Telegram | The chat app that carries short messages between you and the studio. | Live |
| 1Password vault | Holds the secrets the agents need, such as bot tokens. | Live |
| Claude and Codex subscriptions | The AI services the agents think with, paid by subscription only. | Live |
| Remote access (Tailscale) | Open Studio Console from your own phone over Tailscale, with no sign-in step. | Live |

### Ways in

How you and the agents reach the harness.

| Part | What it does | Status |
| --- | --- | --- |
| Telegram front desk | A narrow Claude session whose only job is to record your Telegram answers. | Live |
| Studio Console | A private web app on the machine that opens on what needs you, with health, questions, settings, this map and the product lifecycle. | Live |
| The studio command | One command line tool that does every harness job. | Live |
| Product kickoff and Product Lead | The entry point for a new product: a fresh planning session works through brief, spec with a clickable prototype, architecture, build and launch. | Live |

### Foundations

What the agents stand on: settings, secrets, health checks, local models.

| Part | What it does | Status |
| --- | --- | --- |
| Questions for you | The record of every question an agent asks you and every answer you give. | Live |
| Health check (doctor) | A read-only check of everything the studio needs, with a fix for each problem. | Live |
| Machine settings | A small list of per-machine choices, such as which reviewer to use. | Live |
| Secrets on demand | Hands a secret to one program for one run, without showing or saving it. | Live |
| Lessons | What went wrong and what fixed it, recorded each time so the studio can learn from it. | Live |
| Costs | What the studio and its products cost in money, so every recurring cost stays visible. | Live |
| Local models (Ollama) | Small AI models that run on the machine for summaries, drafts, classification, routing and search. | Live |
| Installed harness | This repository on the machine, kept current with one command. | Live |

### Agent team

The lead agent that plans, decides and reviews, the engineers and reviewers of the Software Factory, and what they build on.

| Part | What it does | Status |
| --- | --- | --- |
| Security Reviewer | A read-only reviewer that looks for security problems before every merge. | Live |
| Architecture Reviewer | A read-only reviewer that checks structure before merge. | Live |
| Code Reviewer | A different AI model that reviews every pull request. | Live |
| Lead agent | The top-tier session that plans, decides and reviews. | Live |
| Senior Engineer and Engineer | Agents that write the code, chosen by how hard the task is. | Live |
| Web guidance (pinned) | Current HTML, CSS and browser JavaScript practice that agents look up before they change web UI. | Live |

### Code and shared checks

Where the code lives, and the shared checks every product repository calls.

| Part | What it does | Status |
| --- | --- | --- |
| Shared checks and templates | The studio's checks, packaged so every product repo uses the same standard. | Live |
| Product repositories | Where the products themselves are built, starting with the platform monorepo. | Live |
| Branch rules and auto-merge | GitHub settings that make the checks mandatory before anything reaches main, so agents may merge on their own once everything passes. | Live |
| Automatic checks (CI) | Tests, coverage and security scans that run on every pull request. | Live |
| Studio repository | The public GitHub repository that defines the harness itself. | Live |
| Repository health | A report, in the terminal and on a Console page per repository, of whether each managed repository follows the harness rules. | Live |

### Planned

Agreed pieces that are not built yet.

| Part | What it does | Status |
| --- | --- | --- |
| Setup wizard | A guided first-time setup in Studio Console, starting with this tour. | Planned |
| The Loop | The studio learns from each correction so the same mistake does not repeat. | Planned |

## Groups across layers

A group gathers parts that work together but live in different places. On the map its parts have a thick outline.

### Software Factory

The build machinery that turns a planned slice into merged code. Its agents (the Senior Engineer, the Engineer and the three reviewers) run on the Studio machine; its automatic checks and branch rules run on GitHub.

- Security Reviewer (Agent team)
- Architecture Reviewer (Agent team)
- Code Reviewer (Agent team)
- Senior Engineer and Engineer (Agent team)
- Branch rules and auto-merge (Code and shared checks)
- Automatic checks (CI) (Code and shared checks)

## What leaves the machine

### The machine boundary

Studio Console, settings, local models, the vault key and the record of your questions stay on the machine. The Console listens on the machine only, with a one-time link and a session cookie (code); when you turn remote access on, Tailscale forwards your own chosen devices to it, and nothing else (code). What agents put in messages and pull requests is governed by working agreements. _Enforced in code and by working agreement._

Stays on the machine:

- Prompts to the local models, while the health check confirms Ollama's cloud features are off.
- The key to the 1Password vault, in the OS secret store.
- Secret values passed by studio secrets run: never written to disk or put on the command line.
- Machine settings (machine.local.env is never committed).
- Studio Console: it listens on 127.0.0.1 only.

Leaves the machine:

- Code and task text, to the Claude and Codex subscriptions the agents run on.
- Commits, pull requests and review comments, to GitHub.
- Short summaries and links, to you in Telegram. By working agreement never secrets, customer data or code; a secret filter in code is an accident guard.
- Requests for one secret at a time, to 1Password.

### Decisions that need you

Agents may merge a pull request on their own once every required check passes and the agent reviews are addressed. Production deploys, schema migrations, spending, public publishing, security exceptions and changes to the harness's own rules always need you. The working agreement is backed by refusals in code: high-stakes questions only accept an answer you recorded in Studio Console or at the terminal, never a Telegram one, and the commands refuse in agent and CI sessions. Those refusals stop accidents; a program running as your user that sets out to forge your actions is out of scope by your decision of 2026-12-29 (docs/threat-model.md), so the agreement that agents never answer is what holds. _Enforced in code and by working agreement._

### Third-party code in the harness

The harness has one npm package: the yaml parser the pin check uses. Installs read only package-lock.json, at exact versions whose sha512 integrity hashes are checked when they are installed (npm ci, or the reusable gate's own installer), and never run install scripts. The pin check refuses to start if the parser it finds is not the harness's own copy, so a product repository cannot slip in its own. Adding a package means editing the allowlist in config/dependencies.json, which CI enforces, and npm refuses releases younger than 14 days. Who approved an entry is recorded as text, not verified; your approval, the stated reason and no unreviewed packages underneath it are a working agreement. _Enforced in code and by working agreement._

Stays on the machine:

- Only the packages listed in package-lock.json and approved in config/dependencies.json, at exact versions with sha512 integrity hashes checked at install.
- No install scripts: switched off in .npmrc and on every npm ci command line; the policy check refuses packages that declare them.

## Decisions and where they are made

| Decision | Who | Where | How it is enforced | Status |
| --- | --- | --- | --- | --- |
| Merging a reviewed pull request | Agents | GitHub, after the required checks pass | Enforced by GitHub and by working agreement | Live |
| Routine choices and feedback | You | Telegram, Studio Console, or the terminal | Enforced in code | Live |
| Deploys, migrations, spending, publishing, security exceptions, harness rules | You | Wherever you answer the question | By working agreement | Live |
| Telegram answers never count for high-stakes questions | You | Studio Console or the machine's terminal | Enforced in code | Live |
| GitHub branch rules and admin settings | You | GitHub repository settings | Enforced by GitHub | Live |
| Confirming a repository setting GitHub hides from the automation account | You | Studio Console's repository pages, or the Studio machine's terminal | Enforced in code and by working agreement | Live |
| Adding a harness dependency | You, on an agent's proposal | The pull request that adds the package | By working agreement and enforced in code | Live |
| Install scripts and new releases in product repos | You, on an agent's proposal | The pull request that changes the product's lockfile or .studio/dependencies.json | Enforced in code and by working agreement | Live |

## Flows

### How a change gets built and merged

From your direction to merged, checked code.

1. You give direction. The lead agent turns it into a task and hands it to the Software Factory, picking the Senior Engineer or the Engineer by difficulty. _(You, at the Studio machine, Lead agent)_
2. The engineer works in its own copy of the code and may use the local models for routine drafts. _(Lead agent, Senior Engineer and Engineer, Local models (Ollama))_
3. The engineer opens a pull request on GitHub. _(Senior Engineer and Engineer, Studio repository, Product repositories)_
4. The automatic checks run: tests, coverage and security scans. The branch rules make them mandatory. **Enforced by GitHub.** _(Automatic checks (CI), Branch rules and auto-merge, Studio repository)_
5. The Code Reviewer posts findings; the Architecture and Security Reviewers review the change too. **By working agreement.** _(Code Reviewer, Architecture Reviewer, Security Reviewer, Studio repository)_
6. The lead agent addresses the findings and merges when the required checks are green. Deploys and other high-stakes steps still wait for you. **Enforced by GitHub and by working agreement.** _(Lead agent, Studio repository)_
7. Each machine picks up the merged harness with studio update. _(Studio repository, Installed harness)_

### How a question reaches you and how your answer comes back

Agents ask only through the studio.

1. An agent runs studio ask with a short summary, and says what the question is about. **By working agreement.** _(Lead agent, The studio command, Questions for you)_
2. The question is recorded with a reference such as Q-12 and a tier: chat or dashboard. **Enforced in code.** _(Questions for you)_
3. The studio fetches the bot token for that one send and pings you in Telegram. **Enforced in code.** _(Secrets on demand, 1Password vault, Telegram, You, on your phone)_
4. Routine question: you reply in Telegram. The front desk writes your answer as a reply file. **Enforced in code.** _(You, on your phone, Telegram, Telegram front desk, Questions for you)_
5. High-stakes question: the harness does not accept a Telegram answer. You answer on the Console's Questions page (anything Telegram cannot answer asks twice: your answer, then Confirm) or at the machine's terminal. **Enforced in code.** _(You, at the Studio machine, Studio Console, The studio command, Questions for you)_
6. The harness checks the answer, records it and sends you a receipt. **Enforced in code.** _(Questions for you, Telegram, You, on your phone)_
7. The waiting agent reads the answer with studio answer get and carries on. _(The studio command, Lead agent)_

### How a secret is used

A secret is used once and never stored or shown.

1. A program needs a secret, for example the Telegram bot token. It is started through studio secrets run. _(Lead agent, The studio command, Secrets on demand)_
2. The studio reads the vault key from the machine's OS secret store. **Enforced in code.** _(Secrets on demand)_
3. With that key, only the named secret is read from the 1Password vault. **Enforced in code.** _(Secrets on demand, 1Password vault)_
4. The program gets the secret as an environment variable, for that run only. Nothing is written to disk, the command line or chat. **Enforced in code.** _(Secrets on demand)_
5. The health check confirms the vault key works, without printing any value. _(Health check (doctor), Secrets on demand)_

### How a new machine is set up

One command installs the same harness on any supported machine.

1. Clone the studio repository onto the machine. _(Studio repository, Installed harness)_
2. Run bin/studio bootstrap. It installs the Homebrew packages and links the Claude configuration, so every agent follows the same rules. _(Installed harness, Lead agent, Senior Engineer and Engineer)_
3. It starts Ollama with cloud features off and pulls the local models. _(Local models (Ollama))_
4. It creates the machine settings file from the example. _(Machine settings)_
5. It runs the health check. Steps only you can do, such as signing in, are marked Needs you. _(Health check (doctor), Claude and Codex subscriptions, 1Password vault)_
6. Open Studio Console to see the results, then take the Start here tour of this page. _(You, at the Studio machine, Studio Console)_

### How a product repo is governed

Every product repo gets the same gates, and cannot weaken them.

1. Copy the product repo templates. They call the studio's shared gates, pinned to an exact version, and offer no input that lowers a gate. **Enforced in code.** _(Shared checks and templates, Product repositories)_
2. Every pull request in the product repo runs the shared tests, coverage and security checks. **Enforced in code.** _(Product repositories, Shared checks and templates)_
3. You set the branch rules in GitHub so those checks are required and workflow files need your review. **Enforced by GitHub.** _(You, at the Studio machine, Branch rules and auto-merge, Product repositories)_
4. When the studio improves a gate, Dependabot proposes the upgrade in each product repo as a pull request. _(Studio repository, Shared checks and templates, Product repositories)_
5. Repository health reads each managed repository from GitHub and lists what is off, with the steps for you to fix it. _(Repository health, Product repositories, Branch rules and auto-merge)_
