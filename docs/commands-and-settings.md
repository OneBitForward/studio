# Commands and settings

## Commands

| Command | What it does |
| --- | --- |
| `bin/studio bootstrap` | First-time setup, then `doctor` |
| `bin/studio update` | `git pull --ff-only`, re-apply every step, then `doctor` |
| `bin/studio doctor` | Read-only health check. PASS, WARN or FAIL with a fix hint. Exits non-zero on FAIL |
| `bin/studio link [--dry-run]` | Link Claude config, add the harness deny rules to Claude Code's settings ([details](web-guidance.md#deny-rules-in-claude-codes-settings)), and put the `studio` command on PATH ([see setup](setup.md)) |
| `bin/studio config [list [--json] \| get KEY \| set KEY VALUE]` | Show or change per-machine settings |
| `bin/studio review <pr-number> [--no-post\|--dry-run]` | Run the configured Code Reviewer on a GitHub PR and post its findings |
| `bin/studio secrets status \| get NAME [--show] \| run -- COMMAND...` | Read agent secrets without showing or storing them ([see Secrets](secrets.md)) |
| `bin/studio ask --project P --action A [--kind K] [--tier T] "summary" [--option A ...] [--link URL]` | Ask the Director; prints the ref (`Q-n`) and pings Telegram ([see Director channel](director-channel.md)) |
| `bin/studio answer get REF [--wait SECONDS] \| set REF VALUE --source cli \| from-conversation REF VALUE [--note TEXT]` | Read the accepted answer (exit 3 when none yet, 8 when withdrawn), or answer from the terminal (the Director only; the Console's Questions page does the same). `from-conversation` is the Product Lead's alone, in a session started with Remote Control: it records what the Director typed in the conversation as the answer to that product's own routine question (`question`, `feedback`, `proposal-low-risk`; never an approval or a high-stakes action), marked "Answered in the Product Lead's conversation (recorded by the Product Lead)", with a notice to the Director |
| `bin/studio questions [--open \| --history N] [--json]` | List Director questions and their status (open, answered, withdrawn); `--history N` lists every open question and the newest N (1-200) answered or withdrawn ones |
| `bin/studio questions withdraw REF [--reason "text"]` | The Director only (terminal or Console): retire a question that is no longer needed |
| `bin/studio notify --project P --kind digest\|blocker\|ci\|info "summary" [--link URL]` | Send one message to the Director |
| `bin/studio channel install \| login \| start \| stop \| status \| logs \| attach` | Telegram concierge service (`install --dry-run` shows every generated file) |
| `bin/studio bench embed\|prose MODEL... \| concurrency A B \| list \| compare [files] [--json]` | Benchmark local models ([see Choosing local models](local-models.md)) |
| `bin/studio console` | Studio Console, the local web app: health of this machine and every managed repository, questions, settings, architecture and the design system gallery. `bin/studio dashboard` is the same command under its original name |
| `bin/studio console start \| restart \| status \| logs` | Studio Console as an always-on service (runs at login, restarts by itself); install, uninstall and stop are the Director's: `bin/studio console install \| uninstall \| stop` ([doctor-and-console.md](doctor-and-console.md#always-on-the-console-service)) |
| `bin/studio console remote on [--device NAME]... \| off \| status` | The Director only: Studio Console from your own phone over Tailscale, your login and a device list checked on every request ([console-remote.md](console-remote.md)) |
| `bin/studio web-guidance search "<query>" \| retrieve <id>[,<id>] \| list [--categories \| -c <category>] \| fetch` | Chrome's Modern Web Guidance at the pinned, reviewed version, offline and sandboxed (see [docs/web-guidance.md](web-guidance.md)) |
| `bin/studio product new <name> [--character C] [--accent A] [--repo owner/name] [--dry-run]` | Start a product in the product monorepo: a worktree on `product/<name>-kickoff`, the brief, spec and stage tracker, and the next step, `studio product start <name>` (see [docs/product-kickoff.md](product-kickoff.md)) |
| `bin/studio product list \| status <name> \| check <name> \| preview <name> [--port N] [--screenshots DIR]` | Products and their stages; the spec-to-prototype check; the prototype served on 127.0.0.1 with optional light and dark screenshots at 1440 and 390 pixels |
| `bin/studio product docs <name> [brief\|spec\|architecture\|launch\|status] [--repo owner/name] [--json]` | Print one of a product's documents (the brief by default) from the working copy that holds it, read-only: only those fixed files in `docs/products/<name>/`, never through a symbolic link, at most 256 KiB. At a terminal, control, escape, direction and invisible characters are removed. `--repo` picks the product repository when the studio manages more than one. A Product Lead session reads its own product's documents only. Studio Console's document view runs it with `--json` and shows the whole document. |
| `bin/studio product start <name> [--detach] [--remote \| --no-remote] \| attach <name> \| stop <name> \| sessions [--json]` | The Product Lead session of a product, in its own tmux session (socket `studio-products`) with the harness permission allowlist (`config/product-lead-permissions.json`), a scrubbed environment and a notice when it waits at its terminal; also Start the Product Lead and Stop on the Console's Products page (see [docs/product-kickoff.md](product-kickoff.md#product-lead-sessions)) |
| `bin/studio selftest product-flow \| research-live` | `product-flow`: the product flow end to end in a throwaway world against a local stand-in API ([details](product-kickoff.md#testing-the-product-flow)). `research-live`: the real Market Analyst with real web searches on a fixed generic topic (never a product's brief; it takes no arguments), in a throwaway folder, at most 5 search calls and 5 pages, 10 runs in 24 hours, with the research login. Agents may run both (`research-live` approved by the Director, Q-22, recorded in `config/research-live.json`) |
| `bin/studio version` | Short git SHA and date |

## Settings

Per-machine settings live in `machine.local.env` (gitignored, created from `machine.local.env.example`). Change them with `bin/studio config set KEY VALUE`, which validates the key and value, keeps other lines and comments, and writes atomically. Only the keys below are accepted, so secrets cannot be written there. `STUDIO_CONFIG_FILE` points the commands at another file.

Keys flagged `cli-only` in `config/schema.txt` (`STUDIO_REVIEWER`, `STUDIO_SECRETS`, `STUDIO_OP_VAULT`, `STUDIO_CLAUDE_HOME`, `STUDIO_DIRECTOR_TELEGRAM_ID`, `STUDIO_STATE_DIR`, `STUDIO_REPOS`, `STUDIO_PRODUCT_LEAD_LOCAL_PORTS`, `STUDIO_PRODUCT_LEAD_REMOTE_CONTROL`, `STUDIO_BUILD_COST`) mean: only the Director, at a terminal. Studio Console shows them read-only and refuses a change (403), and `studio config set` refuses them in an agent or CI session (the marker variables of `lib/agent-markers.js`, such as `CLAUDECODE`, `STUDIO_AGENT` or `CI`). That stops accidents, not a determined same-user process ([threat model](threat-model.md)). There is no `config unset` or reset command; `config set KEY ""` is the only way to clear a key, and it is refused the same way.

`bin/studio config list` prints one tab-separated line per key: key, effective value, default, allowed values, description. `--json` prints the same as a JSON array (needs `jq`). The schema is `config/schema.txt`. A setup UI can drive the harness through these commands.

| Key | Default | Allowed |
| --- | --- | --- |
| `STUDIO_REVIEWER` | `codex` | `codex`, `claude`, `both`, `none` |
| `STUDIO_CODEX_MODEL` | empty (Codex's own model) | free text |
| `STUDIO_CLAUDE_REVIEW_MODEL` | `opus` | `opus`, `sonnet` |
| `STUDIO_SECRETS` | `1password-service-account` | `1password-service-account`, `keychain` |
| `STUDIO_OP_VAULT` | `Studio` | letters, digits, `_ . -` (1Password vault for `studio secrets`) |
| `STUDIO_CHANNEL` | `telegram` | `telegram`, `none` |
| `STUDIO_SKIP_MODELS` | empty | empty, `1` (skip model pulls on small machines) |
| `STUDIO_CLAUDE_HOME` | `~/.claude` | absolute path or `~/...` |
| `STUDIO_DIRECTOR_TELEGRAM_ID` | empty | digits only (the Director's numeric Telegram user ID) |
| `STUDIO_DASHBOARD_PORT` | `4317` | digits only |
| `STUDIO_STATE_DIR` | `~/.local/state/studio` | absolute path or `~/...` (durable state: Director questions, channel files) |
| `STUDIO_QUIET_HOURS` | empty (none) | `HH:MM-HH:MM`, e.g. `22:00-08:00` |
| `STUDIO_TIMEZONE` | empty (system time zone) | IANA name this machine knows, e.g. `Europe/Bucharest` (checked by `config set`; an unknown zone at run time falls back to the system zone and doctor warns) |
| `STUDIO_PRODUCT_LEAD_MAX_SESSIONS` | `1` | `1` to `4` (Product Lead sessions at once) |
| `STUDIO_PRODUCT_LEAD_LOCAL_PORTS` | `off` | `off`, `on` (cli-only; local ports for a Product Lead's sandboxed commands) |
| `STUDIO_BUILD_COST` | empty (amount not given) | one line of at most 80 characters, e.g. `108 EUR a month` (cli-only; what the flat AI subscription that builds every product costs: the Market Analyst's prompt and the Product Lead count it as shared overhead, with no salaries or hired team; a value with other characters is ignored) |
| `STUDIO_PRODUCT_LEAD_REMOTE_CONTROL` | `on` | `on`, `off` (cli-only; Product Leads start with Claude Code's Remote Control unless `off`; a start without the setting goes ahead without it when something switches it off, [product-kickoff.md](product-kickoff.md#talking-to-a-product-lead-from-your-phone)) |

**Renamed keys.** The three `STUDIO_PRODUCT_LEAD_*` keys were called `STUDIO_PLANNER_*` before the planner was renamed the Product Lead. A settings file that still has an old name keeps working: the old line is read as the new key while the new one is not set, `config get` and `config set` take the old name too (and a cli-only key stays cli-only under it), `config set` writes the new name and drops the old line, and `config list` shows only the new names.

`doctor` prints the effective reviewer and fails when the CLI of a configured reviewer is not on PATH.
