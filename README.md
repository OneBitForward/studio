# OneBit Studio

OneBit Studio is an autonomous product studio harness for macOS and Linux. Windows is supported through WSL2, which is Linux. Agents plan, build, review and ship products. The human is the Product Director: they set direction, review architecture and approve the gates that matter (production deploys, schema migrations, spending, public publishing, security exceptions).

The same harness installs on any supported machine with one command and stays in sync with `update`.

## Architecture

New here? Start with the picture of how the studio is built: every part, who talks to whom, what never leaves the machine and which decisions need the Director. Read it in [docs/architecture.md](docs/architecture.md), or open the dashboard's **Architecture** page (`bin/studio dashboard`, then `/architecture`; `/architecture?tour=1` starts a short guided tour). Both come from one file, [`architecture/model.json`](architecture/model.json), and tests fail when the harness changes without it.

## Quick start (new machine)

```sh
git clone <this repo> studio
cd studio
bin/studio bootstrap
```

`bootstrap` is idempotent. Homebrew is the dependency manager on macOS and Linux. It installs dependencies from the `Brewfile` (casks only on macOS; on Linux `bootstrap` installs the `claude` and `codex` CLIs with `npm install -g`, since Homebrew has them as casks only), links the Claude Code configuration, starts Ollama, pulls the local models and runs `doctor`. If Homebrew is missing, it prints the official install command and stops.

Add `--dry-run` to any of `bootstrap` or `update` to see the actions without running them.

## Commands

| Command | What it does |
| --- | --- |
| `bin/studio bootstrap` | First-time setup, then `doctor` |
| `bin/studio update` | `git pull --ff-only`, re-apply every step, then `doctor` |
| `bin/studio doctor` | Read-only health check. PASS, WARN or FAIL with a fix hint. Exits non-zero on FAIL |
| `bin/studio link` | Link Claude config only |
| `bin/studio config [list [--json] \| get KEY \| set KEY VALUE]` | Show or change per-machine settings |
| `bin/studio review <pr-number> [--no-post\|--dry-run]` | Run the configured second reviewer on a GitHub PR and post its findings |
| `bin/studio secrets status \| get NAME [--show] \| run -- COMMAND...` | Read agent secrets without showing or storing them (see Secrets) |
| `bin/studio dashboard` | Local dashboard: health checks and settings |
| `bin/studio version` | Short git SHA and date |

## Settings

Per-machine settings live in `machine.local.env` (gitignored, created from `machine.local.env.example`). Change them with `bin/studio config set KEY VALUE`, which validates the key and value, keeps other lines and comments, and writes atomically. Only the keys below are accepted, so secrets cannot be written there. `STUDIO_CONFIG_FILE` points the commands at another file.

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

`doctor` prints the effective reviewer and fails when the CLI of a configured reviewer is not on PATH.

## Doctor and dashboard

`bin/studio doctor` is read-only. Every check is one record, shown as text (`PASS`/`WARN`/`FAIL`/`INFO` lines, non-zero exit on `FAIL`) or, with `--json` (needs `jq`), as `{"version", "os", "checks": [...]}`. Each check is `{id, group, status, title, detail, fix, manual}`: `id` is a stable kebab-case string, `group` is one of `machine`, `agents`, `local-models`, `secrets`, `channel`, `github`, `settings`, `status` is `pass`, `warn`, `fail` or `info`, and `manual` is true when only a human can do the step (log in, create a 1Password item, change a branch ruleset). Secret values are never printed. Login checks use `claude auth status` and `codex login status`, which exit non-zero when logged out.

## Dashboard

`bin/studio dashboard [--port N]` starts a local web app in the foreground (default port `STUDIO_DASHBOARD_PORT`, 4317). It binds to `127.0.0.1` only and uses Node built-ins only: no dependencies, no build step.

- **Launch link.** On start it prints `http://127.0.0.1:<port>/?k=<key>` with a random key, to the terminal only. Opening that link sets a session cookie (`HttpOnly; SameSite=Strict`) and redirects to the page without the key. Every other request without a valid cookie gets a 401 page (only the CSS and JS assets are public). A new key is generated on every start.
- `/` Health: every doctor check grouped by area, with status, detail, a copyable fix hint and a "Needs you" label on manual steps. Hints that use the clipboard have no Copy button. The doctor run is shared and cached for 60 seconds. "Re-check" is a POST that runs it again.
- `/settings`: every key from `studio config list --json` with a form that runs `studio config set KEY VALUE`. Keys must come from the schema, and a short validation error from `studio` is shown.
- **CLI-only keys.** Keys flagged `cli-only` in `config/schema.txt` (`STUDIO_DIRECTOR_TELEGRAM_ID`, `STUDIO_REVIEWER`, `STUDIO_SECRETS`, `STUDIO_OP_VAULT`, `STUDIO_CLAUDE_HOME`) are shown read-only with "Change with: studio config set KEY VALUE", and the server refuses a POST for them (403). They stay that way until remote access with identity exists. `config list --json` has a `cliOnly` field.

It is a local admin surface: exact `Host` check (421 otherwise), authenticated GET and POST, same-origin check on page loads (`Sec-Fetch-Site`), POST only for changes with a per-process CSRF token and a same-origin `Origin`, an 8 KiB body limit with short request timeouts, a strict Content-Security-Policy and no shell (commands run as argv arrays in their own process group, killed on timeout). `STUDIO_BIN` points the server at another `studio` script (tests).

## Secrets

The only secret the harness keeps is the 1Password service-account token. It lives in the OS secret store under the item `studio-op-service-account`: macOS Keychain (`security`) or libsecret on Linux and WSL2 (`secret-tool`, package `libsecret-tools`). Every other secret is read from 1Password at the moment it is needed.

- `studio secrets status` shows the backend (`STUDIO_SECRETS`), the vault, whether the token is present and whether `op whoami` accepts it. It prints no secret values.
- `studio secrets get NAME` prints one secret for command substitution. With `1password-service-account` it runs `op read "op://<STUDIO_OP_VAULT>/NAME/credential"` with the token set only in that child process. With `keychain` it reads `studio-NAME` from the OS store. It refuses to print to a terminal unless you pass `--show`.
- `studio secrets run -- COMMAND...` starts the command with the secrets in `config/secrets.map` (`ENV_VAR=secret-name`) as environment variables. Values are never written to disk or put in argv. The command does not start if any secret cannot be read.
- `doctor` warns when the token is missing and fails when `op` rejects it.

`STUDIO_OS=macos|linux` overrides OS detection (used by tests).

## Second review

`bin/studio review 42` reviews PR 42 of the repository in the current directory, so it also works from product repositories. It fetches the PR head from `origin`, checks it out in a temporary detached worktree (your working tree is never touched, and the worktree is always removed), runs the reviewer with the prompt in `review/prompt.md`, and posts one review with `event=COMMENT` through `gh api`. Findings on changed lines become inline comments. Other findings are listed in the review body. It never approves or requests changes.

- Codex: `codex exec --sandbox read-only --ephemeral`, plus `-m "$STUDIO_CODEX_MODEL"` when set.
- Claude: `claude -p` with the model from `STUDIO_CLAUDE_REVIEW_MODEL`, read-only tools and `git diff/log/show` only. It uses the logged-in subscription. `ANTHROPIC_API_KEY` is removed from its environment.
- `--no-post` (or `--dry-run`) prints the review and posts nothing. `STUDIO_REVIEWER=both` posts one review per reviewer. `none` exits 0.
- Exit code 0 means the review ran, whatever it found. Non-zero means it could not run or could not post.

## Layout

- `bin/studio`: the setup, update, doctor, config, secrets and review script (bash 3.2, shellchecked with `shellcheck -x -P SCRIPTDIR bin/studio lib/*.sh`)
- `lib/`: `os.sh`, `config.sh`, `secrets.sh`, `review.sh` and `doctor.sh`, sourced by `bin/studio`, and `notification-policy.js` (quiet-hours rules)
- `dashboard/`: the local dashboard (`server.js`, `pages.js`, `styles.css`, `app.js`)
- `config/schema.txt`: the supported settings, their defaults and allowed values
- `config/secrets.map`: environment variable to secret name mapping for `studio secrets run`
- `review/prompt.md`: the versioned prompt for the second reviewer
- `Brewfile`: machine-level dependencies. Homebrew is the single mechanism
- `claude/`: versioned Claude Code config, symlinked per file into `~/.claude`
  - `STUDIO.md`: working agreements, imported from `~/.claude/CLAUDE.md`
  - `agents/`: implementer and review-gate subagents
  - `output-styles/ste.md`: Simplified Technical English for agent prose
- `models/`: Ollama model manifest and Modelfile
- `architecture/model.json`: the architecture model behind the dashboard's Architecture page and `docs/architecture.md`. `lib/architecture.js` validates it against the repository (`npm run architecture:check`) and regenerates the doc (`npm run architecture:docs`)
- `test/`: tests (`npm test`)

`bin/studio link` never overwrites `~/.claude/settings.json`. It backs up any existing file it would replace and appends one import line to `~/.claude/CLAUDE.md`.
