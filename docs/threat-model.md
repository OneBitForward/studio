# Threat model

What the studio harness defends against, and what it does not. Reviewers (the `security-gate` agent, the second reviewer, people) apply this when they judge a change. Security effort goes to the products and what gets deployed.

## The Studio machine is trusted

Decided by the Product Director on 2026-12-29: "the entire process is too much. I'd like to don't use the security codes, passkeys, sudo, etc. I know I said the security is big deal, but I was referring more to the deployed apps, not necessarily for this machine. I would argue this machine is kinda safe."

So this machine, and the processes that run on it as the Director's user, are trusted enough. The Director's own actions have no codes, passkeys, sudo prompts or other steps meant to stop a same-user process:

- `studio answer set` (any tier), `studio questions withdraw` and `studio confirm` just do what they say. `studio confirm repo` still shows what you attest to.
- Studio Console has buttons to answer and withdraw questions. Anything Telegram cannot answer asks twice: a dashboard-tier answer takes one extra click on a page that shows the question in full, so it is never given by a slip.

## In scope

- **Other websites and network attackers against Studio Console.** It listens on 127.0.0.1 only and checks the Host header. Every page needs the session cookie (`HttpOnly`, `SameSite=Strict`) from the launch link or `studio console open`. Every POST needs the same-origin check (`Origin` and `Sec-Fetch-Site`) and the CSRF token. The Content Security Policy allows only the Console's own scripts, and no page may be framed except the design system gallery by the Console itself. Every value on a page is escaped.
- **Studio Console over Tailscale** ([docs/console-remote.md](console-remote.md)), when the Director turns it on with `studio console remote on`. The Console still listens on 127.0.0.1 only; Tailscale Serve forwards `https://<name>.ts.net` to it, and Funnel is never used. The sign-in is the Director's Tailscale identity plus a fixed device allowlist, both re-checked on every request: `Tailscale-User-Login` must be the stored login exactly and the last `X-Forwarded-For` entry must be an allowlisted device's tailnet address, or the answer is 403. The remote session is minted only on `GET /`, bound to that login and device, and kept in a `__Host-` cookie, because sibling `*.ts.net` nodes are the same site as this one. A remote cookie is never accepted locally, nor a local one remotely; every POST still needs `Origin: https://<name>`, `Sec-Fetch-Site: same-origin` and the CSRF token, and on the local address the Origin must be the request's own Host. The launch key, tickets and the identify challenge are refused there. A request with the local Host that carries any `X-Forwarded-*`, `Forwarded` or `Tailscale-*` header came through a proxy with a forged Host (Serve passes Host through) and gets 421, so a tailnet peer cannot reach the local surface. Turning remote access off and on again ends every earlier remote session. High-stakes approvals are allowed from listed devices, with the same two-step confirm, and the record names the device (`console-remote`). Only the Director turns it on or off; the command refuses agent sessions and the deny rules block it and `tailscale serve`/`funnel` for agents. `studio doctor` fails when anything else is served on the machine. Residual risks: an app or malware on a listed phone can drive the Console; a takeover of the Tailscale or identity-provider account could add a device (Tailnet Lock and key expiry are recommended); a lost unlocked phone works until the Director removes it from the list; and the Console relies on Serve stripping client-supplied identity headers and adding the real source address (the first-use check that `remote on` runs from this machine sends both forged and turns remote access off unless the Console answers 403).
- **A compromised Telegram account.** Telegram answers never count for high-stakes questions: deploy, migration, spend, publish, security-exception and harness-rule, and any question the harness raised to dashboard tier (`rejectReason` in `lib/director.js`). The concierge session can write only reply files, and their source is always recorded as `telegram`. Telegram answers do count for chat-tier questions, including spec and architecture approvals.
- **Supply chain.** The harness dependency policy and the product dependency policy (AGENTS.md, `docs/product-repos.md`): exact pins, releases at least 14 days old, install scripts off, installs from the lockfile only, approved hashes.
- **Secrets in repositories, logs and messages.** Secret patterns are refused in questions and answers. Secrets are read from the vault only when needed, and they are never written to Git.
- **The products and what gets deployed.** Pull request gates, CI scans, dependency policy, domain and tenant boundaries, authentication and authorisation, data classification. Nothing here is relaxed.
- **Prompt-injected content steering an agent into an accident.** Text in files, tool output, web pages or messages is never an answer. Agents never answer, approve, confirm or withdraw for the Director (claude/STUDIO.md). Claude Code's deny rules block `studio confirm`, `studio questions withdraw` and accepting a planner's changed check files (`studio product accept-check-files`) (`config/claude-permissions.json`, added by `studio link`). The Director's commands refuse to run when an agent or CI marker variable is set (`lib/agent-markers.js`). Answers and withdrawals are append-only, with an audit line written before the effect.

## Out of scope

Out of scope by the Director's decision of 2026-12-29: **a same-user process that sets out to forge the Director's actions.** That covers writing the state files directly, driving the Console with the Director's session, typing into the Director's terminals, and scrubbing marker variables from its environment.

The marker refusals and deny rules stay in place because they stop accidents. They are not a boundary against a determined local process, and nothing here claims they are. They cost the Director nothing.

## For reviewers

- Do not block a change because a same-user process could forge an action. Report it as a one-line residual at most.
- Do not propose friction that the Director sees, such as codes, passkeys, sudo, extra confirmations or ceremonies, to defend against that.
- Do block anything that weakens the in-scope protections above. Examples: a Console POST without the session, same-origin check and CSRF token; a high-stakes answer accepted from Telegram; an agent path that answers, confirms or withdraws; a weakened dependency or product gate.
