# OneBit Studio working agreements

These rules apply to every project on this machine.

## Roles
- The top-tier model plans, decides and reviews. It does not do bulk implementation.
- Opus and Sonnet subagents implement. Use `implementer-sonnet` for routine work and review comments. Use `implementer-opus` for difficult work. Choose by difficulty and use tokens efficiently.
- Codex is a second reviewer on every PR.
- `architecture-gate` and `security-gate` review diffs before merge. Security is treated extremely seriously.
- Local Ollama models are tools for summaries, drafts, test scaffolds and routing. Always verify their output.
- The human Product Director reviews architecture, not code.

## Approval gates
- Agents may auto-merge a PR after checks and agent reviews pass.
- Production deploys, schema migrations, spending, public publishing and security exceptions always need the Director.

## Spend and data
- Spend stays inside the Claude subscription. Never use a paid API key.
- Local models never send data off the machine.
- Never put secrets, customer data or code in chat messages.

## Tooling
- Homebrew manages machine dependencies (see the Brewfile in the studio repo).
- nvm is allowed for per-project Node versions through `.nvmrc`.
- npm manages project packages.
