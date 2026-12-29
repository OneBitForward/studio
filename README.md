# OneBit Studio

OneBit Studio is an autonomous product studio harness for macOS and Linux. Windows is supported through WSL2, which is Linux. Agents plan, build, review and ship products. The human is the Product Director: they set direction, review architecture and approve the gates that matter (production deploys, schema migrations, spending, public publishing, security exceptions).

The same harness installs on any supported machine with one command and stays in sync with `update`.

## Architecture

New here? Start with the picture of how the studio is built: every part, who talks to whom, what never leaves the machine and which decisions need the Director. Read it in [docs/architecture.md](docs/architecture.md), or open the **Architecture** page in Studio Console (`bin/studio console`, then `/architecture`; `/architecture?tour=1` starts a short guided tour). Both come from one file, [`architecture/model.json`](architecture/model.json), and tests fail when the harness changes without it.

## Quick start (new machine)

```sh
git clone <this repo> studio
cd studio
bin/studio bootstrap
```

`bootstrap` is idempotent. Homebrew is the dependency manager on macOS and Linux. It installs dependencies from the `Brewfile` (casks only on macOS; on Linux `bootstrap` installs the `claude` and `codex` CLIs with `npm install -g`, since Homebrew has them as casks only), installs the harness's own npm packages with `npm ci --ignore-scripts` (lockfile only, install scripts off), links the Claude Code configuration, fetches and verifies the pinned Modern Web Guidance package, starts Ollama, pulls the local models and runs `doctor`. If Homebrew is missing, it prints the official install command and stops.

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
| `bin/studio ask --project P --action A [--kind K] [--tier T] "summary" [--option A ...] [--link URL]` | Ask the Director; prints the ref (`Q-n`) and pings Telegram (see Director channel) |
| `bin/studio answer get REF [--wait SECONDS] \| set REF VALUE --source cli` | Read the accepted answer (exit 3 when none yet), or answer from the terminal |
| `bin/studio questions [--open] [--json]` | List Director questions and their status |
| `bin/studio notify --project P --kind digest\|blocker\|ci\|info "summary" [--link URL]` | Send one message to the Director |
| `bin/studio channel install \| login \| start \| stop \| status \| logs \| attach` | Telegram concierge service (`install --dry-run` shows every generated file) |
| `bin/studio bench embed\|prose MODEL... \| concurrency A B \| list \| compare [files] [--json]` | Benchmark local models (see Choosing local models) |
| `bin/studio console` | Studio Console, the local web app: health of this machine and every managed repository, questions, settings, architecture and the design system gallery. `bin/studio dashboard` is the same command under its original name |
| `bin/studio web-guidance search "<query>" \| retrieve <id>[,<id>] \| list [--categories \| -c <category>] \| fetch` | Chrome's Modern Web Guidance at the pinned, reviewed version, offline and sandboxed (see [docs/web-guidance.md](docs/web-guidance.md)) |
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
| `STUDIO_STATE_DIR` | `~/.local/state/studio` | absolute path or `~/...` (durable state: Director questions, channel files) |
| `STUDIO_QUIET_HOURS` | empty (none) | `HH:MM-HH:MM`, e.g. `22:00-08:00` |
| `STUDIO_TIMEZONE` | empty (system time zone) | IANA name this machine knows, e.g. `Europe/Bucharest` (checked by `config set`; an unknown zone at run time falls back to the system zone and doctor warns) |

`doctor` prints the effective reviewer and fails when the CLI of a configured reviewer is not on PATH.

## Doctor and Studio Console

`bin/studio doctor` is read-only. Every check is one record, shown as text (`PASS`/`WARN`/`FAIL`/`INFO` lines, non-zero exit on `FAIL`) or, with `--json` (needs `jq`), as `{"version", "os", "checks": [...]}`. Each check is `{id, group, status, title, detail, fix, manual}`: `id` is a stable kebab-case string, `group` is one of `machine`, `agents`, `local-models`, `secrets`, `channel`, `github`, `settings`, `status` is `pass`, `warn`, `fail` or `info`, and `manual` is true when only a human can do the step (log in, create a 1Password item, change a branch ruleset). Secret values are never printed. Login checks use `claude auth status` and `codex login status`, which exit non-zero when logged out. `harness-deps` checks that `node_modules` matches `package-lock.json` by package name and version (every locked package present at its locked version, nothing extra, no nested `node_modules`, exact pins in `package.json`); it is not a content-integrity check, which `npm ci` does at install time. Why: the pinned-actions check parses workflows with those packages. Fix: `cd <harness> && npm ci`. `node-version` warns when the running Node is older than `package.json` `engines` (`>=24`, the version the reusable gates run). `update` reinstalls only when `harness-deps` fails, so an offline update keeps a working install.

Machine health checks for an always-on studio (nothing here runs `sudo`; the fix is a command you run yourself): `machine-sleep` reads `pmset -g` on macOS and warns unless `sleep` and `disksleep` are 0 (a suffix such as `(sleep prevented by caffeinate)` is ignored, so a temporary hold still warns; fix `sudo pmset -a sleep 0 disksleep 0`); on Linux with systemd it passes when `sleep.target` and `suspend.target` are masked and otherwise gives an info with the `systemctl mask` command; on WSL2 and anything else it is not checked. `machine-power` (macOS) warns unless `autorestart` is 1 (`sudo pmset -a autorestart 1`). `network-online` makes an HTTPS request with a 5 second timeout to `api.github.com` and `api.telegram.org` (fixed URLs, no token) and warns naming the host that failed; `agent-web-tools` reads `~/.claude.json` and `~/.claude/settings.json` as data (never executed) and finds the `duckduckgo` and `fetch` MCP servers at the top level or in any `projects[...]` entry. An entry with no `command` (and not a remote server) counts as not configured, and a server defined in several places must pass in every one. "Pinned" means only these exact shapes: command `uvx` with one argument `name==x.y.z`, or `npx`/`bunx`/`pnpx` with an optional leading `-y`/`--yes` and one argument `name@x.y.z` (optionally scoped), and the entry may have only the keys `type` (absent or `stdio`), `command`, `args` and `env` (absent or empty, as `claude mcp add` writes it); an `env` with values, a `cwd` or any other key means it cannot be verified. The same shapes without an exact version warn as unpinned. Anything else (other launchers such as `docker`, `sh`, `uv tool run`, `pnpm dlx`, `npm exec`; extra flags or arguments; URLs, git specs; remote `http`/`sse` servers) warns "could not verify how NAME is started" and never passes. It prints server names only. `network-online` runs `curl -q` with a 3 second connect and 5 second total timeout and skips only when `STUDIO_SKIP_NETWORK_CHECK` is exactly `1` in the environment (a test-only variable: it is ignored in `machine.local.env`). On Linux, `machine-sleep` queries `sleep.target` and `suspend.target` separately and needs `masked` for each.

## Studio Console

`bin/studio console [--port N] [--no-open]` (or `bin/studio dashboard`, the original name) starts Studio Console, a local web app, in the foreground (default port `STUDIO_DASHBOARD_PORT`, 4317). It binds to `127.0.0.1` only and uses Node built-ins only: no dependencies, no build step. Pages are rendered on the server. Naming rule: the user-facing name is "Studio Console" everywhere people read it (titles, docs, messages); internals keep their original names, such as the `dashboard/` folder and the `STUDIO_DASHBOARD_PORT` setting, so existing settings and scripts keep working.

- **Launch link.** On start it prints `http://127.0.0.1:<port>/?k=<key>` with a random key, to the terminal only. Opening that link sets a session cookie (`HttpOnly; SameSite=Strict`) and redirects (303) to `/console/signed-in`, a page without the key in its address that moves on to Health with a meta refresh. The extra step is there for the one-time links below: they arrive from a `file:` page, and browsers do not send a `SameSite=Strict` cookie along a redirect chain that a cross-site navigation started, but they do on the next navigation, which the Console's own page starts. The history keeps neither the key nor the ticket (checked in Chrome: the entries are the page before and `/health`). The key is accepted only from a typed, pasted or terminal-opened address (`Sec-Fetch-Site: none`), from the Console itself (`same-origin`) or from a browser that sends no such header. Every other request without a valid cookie gets a 401 page (only the CSS, JS, icons and design system assets are public), which says to run `studio console open`, as a command with a Copy button. A new key is generated on every start.
- **Opening the browser.** Run in a terminal, `studio console` opens the default browser signed in once the server is ready (`/usr/bin/open` on macOS, `xdg-open` on Linux, `wslview` or `cmd.exe /c start` on WSL; always an absolute path, found only in `/usr/bin`, `/bin` and `/usr/local/bin` or at the standard `/mnt/c/Windows/System32/cmd.exe`, never through `PATH` or `BROWSER` (on WSL the same holds for `wslpath`, which runs with the minimal environment), an opener or helper in `/usr/local/bin` is used only when the file and that directory are root-owned and not group- or world-writable (otherwise `/usr/local/bin` is also dropped from the child `PATH`), and run with a minimal environment (a fixed `PATH` and only the variables that locate the desktop session, never `BROWSER`, `LD_*`, `DYLD_*` or `NODE_OPTIONS`), so a terminal app's own `open` shim cannot capture the link). A Console that prefetch or prerender headers (`Sec-Purpose`, `Purpose`) reach is refused with 403 and the ticket stays valid. The sign-in link is never a program argument (other users on the machine can read those with `ps`): it goes into a launch file, `STUDIO_STATE_DIR/console/open-<random>.html`, a 0600 page whose only action is a meta refresh to the link (no script, no referrer). The opener runs without a shell and gets that file's path, which must be exactly that folder and name pattern; on WSL, `cmd.exe` gets the `wslpath -w` form only when it is made of letters, digits, `.`, `_`, `-` and backslashes, otherwise only `wslview` is tried. Each opener's exit status is checked (an opener still running after 5 seconds counts as the browser itself), and the next one is tried on failure; if none works it is only a note: the link is still printed. The Console deletes a launch file when its ticket is used, after a minute, and all of them when it starts and stops. `--no-open` or `STUDIO_CONSOLE_OPEN=0` turns it off; it never happens when stdout is not a terminal, in CI (`CI`) or under the test runner.
- **`studio console open`** signs a browser in to a Console that is already running under the same user. The Console writes a session file, `STUDIO_STATE_DIR/console/session.json` (port, launch key and process id), in a 0700 directory as a 0600 file owned by the user. It writes a fresh temporary file (`O_EXCL | O_NOFOLLOW`) and renames it into place, and removes it on exit, but only while the file still holds its own key. `console open` refuses a symbolic link, a file or folder owned by someone else or readable by others, and anything that is not the exact record shape. It checks that the process is alive (a stale file is removed) and that the port answers as that Console: it sends a random challenge to `127.0.0.1:<port>/console/identify` and compares the answer with an HMAC that only the holder of the key can compute, so the key is never sent to another listener, and only ever to 127.0.0.1. Then it opens a one-time link (`/?t=<ticket>`) through a launch file as above: an HMAC ticket derived from the key, valid for one minute and accepted once, never the key itself. A ticket is accepted from a typed address, the Console itself, a browser without the header, or a cross-site request only when it is a top-level page load (`Sec-Fetch-Mode: navigate`, `Sec-Fetch-Dest: document`), which is what the navigation from the `file:` launch page carries (Chrome sends `Sec-Fetch-Site: cross-site`, measured; a `file:` page has an opaque origin, so browsers that follow Fetch Metadata do the same). `same-site` (a page on another port of this machine), frames and subresources are refused with 403, without using the ticket up. If no browser opens, the link is printed only when stdout is a terminal, never into a pipe or log. Residual risks: any process running as the same user can read the session and launch files (it could already read the terminal output). On Linux the desktop's handler lookup follows the user's `XDG_*`, `DBUS_SESSION_BUS_ADDRESS` and `HOME` settings, which the opener keeps (dropping them breaks Flatpak and NixOS desktops), so a process running as the same user that rewrites them can choose the handler; macOS resolves the handler by user id and is unaffected. On a machine shared with other accounts, cookies are not port-scoped: a listener another account runs on another 127.0.0.1 port receives the Console's session cookie if this browser visits it, so use the Console on a machine where you are the only user, or stop it when you are done.
- **Health** is a section. `/health` is the overview: one sentence for the whole system and a card per area, "This machine" and every managed repository (from `STUDIO_REPOS`), each with its status, counts (passed, warnings, failing, needs you), when it was last checked and a link; an area that has no result yet says so and offers "Check now". `/health/machine` shows every doctor check grouped by area, problems first; `/health/repos/<owner>/<name>` shows one managed repository's checks (from `studio repo check --json`) the same way, through one shared renderer (`dashboard/health-ui.js`). Each check opens to what it checks, why it matters, how to fix it and the fix command with a Copy button. The explanations come from [`config/health-checks.json`](config/health-checks.json) and [`config/repo-checks.json`](config/repo-checks.json), keyed by stable check ids (`prefix-*` keys cover ids with a variable part such as `model-<name>`); an id the catalogue does not know shows its own title, detail and fix. A test fails when doctor gains a check id with no catalogue entry. On This machine the Studio version sits on the title row ("up to date", or "update available" with a copyable `studio update`).
- **Filters.** The four summary cards (Passed, Warnings, Failing, Needs you) are buttons: one click shows only those checks, a second click (or "Show all checks") shows everything again. They submit `?status=pass|warn|fail|manual`, which the server applies (any other value means all), so a filtered page works without JavaScript and can be bookmarked; with JavaScript the filter changes in place and the address follows.
- **Re-check** is a POST with the CSRF token. With JavaScript it runs in place: the button shows progress, the page asks for a small fixed-shape JSON answer (`Accept: application/json`), and the summary, the list and the menu are replaced while the filter and the open details stay; errors show a callout. Without JavaScript the form posts and the page reloads. Doctor runs are shared and cached for 60 seconds; repository checks for 60 seconds and at most one per minute.
- **Status in the menu.** Health and each of its pages show a small indicator on every page: green (all good), amber (warnings or needs you), red (failing) or grey (no result yet, the last check did not finish, or the result is more than an hour old). It is the design system's navigation status: an icon shape whose text alternative gives the status and the age of the result. It comes from an in-memory summary written only when a check finishes, so showing it never starts a check or calls GitHub. The Console runs doctor once when it starts and reads the last repository summary from disk.
- Old addresses (`/`, `/repos`, `/recheck`, `/repos/recheck`, `/design-system/`) answer with a 308 redirect to their new pages; links to the old Repositories anchors land on that repository's card on the overview.
- `/settings`: every key from `studio config list --json`. Keys with known values are dropdowns: the Codex model list is read as data from Codex's own `~/.codex/models_cache.json` (capped at 2 MB, names checked against a strict pattern; a text field with a note when the file is missing or unusable), the time zone is a text field with the browser-known zone names as suggestions and is checked on the server, quiet hours are two time fields, the port is a number field. The server validates every value before it runs `studio config set KEY VALUE`, then `studio` validates it again.
- `/questions`: read-only list of open Director questions (project, kind, tier, summary, options, age) from `studio questions --open --json`. Dashboard-tier questions say they are approved at the Studio machine's terminal for now, with the `studio answer set` command to copy: answering and approving in the Console arrive with remote identity in a separate change.
- `/architecture`: the architecture model as a map, flows and a guided tour.
- `/design-system`: the design system's own gallery inside the Console, in a frame of `/design-system/gallery` (the vendored copy, signed in like every page, with an "Open full page" link). That gallery document is the only response that may be framed, and only by the Console itself (`frame-ancestors 'self'`); every other response keeps `frame-ancestors 'none'`. The gallery follows the Console's light or dark choice when it loads.
- **CLI-only keys.** Keys flagged `cli-only` in `config/schema.txt` (`STUDIO_DIRECTOR_TELEGRAM_ID`, `STUDIO_REVIEWER`, `STUDIO_SECRETS`, `STUDIO_OP_VAULT`, `STUDIO_CLAUDE_HOME`, `STUDIO_STATE_DIR`) are shown read-only, with the reason (they are security-relevant) and the `studio config set KEY VALUE` command to copy, and the server refuses a POST for them (403). They stay that way until remote access with identity exists. `config list --json` has a `cliOnly` field.
- **Every command is copyable.** Shell commands are always the design system's command block (`ob-command`) with its Copy button (`ob-copy`, wired by its `copy.js`); when the clipboard is not available the text is selected instead. Copying never moves anything: the label stays "Copy", the icon turns into a green check for two seconds, a tooltip says "Copied to clipboard" (or "Select and copy manually"), and a status region announces it. A command with hidden or control characters or more than one line (only a check's own output could hold one) is shown without Copy and with a warning, because the clipboard would not get what you see. Commands are shown with the path to `bin/studio` in this checkout, because `studio` is usually not on PATH.
- **Checkout warning.** Every page warns when the studio folder is not on a clean `main` (the Console and the channel run whatever code is checked out there).
- **Light, dark or system.** The design system's theme switch, in the sidebar (icons only on narrow screens); the choice is stored in the browser.
- **The menu stays put.** On wide screens the sidebar is as tall as the window and stays in place while the page scrolls; if the menu is taller than the window it scrolls on its own. On narrow screens it is the design system's top row, which scrolls away with the page.

### Design system

The Console uses the OneBit Forward design system from the platform repository. Its built files are copied unchanged into `dashboard/vendor/design-system/` by `node scripts/vendor-design-system.mjs <platform-checkout>`, which records the platform commit, the package version and a sha256 for every file in `VENDOR.json`; a test fails when a vendored file differs from its recorded hash. The copy includes the stylesheet with its mask files (`masks/*.svg`, served next to it), the icons, `copy.js`, `theme-switch.js`, the validator, the gallery and the server-side renderers (`html.mjs`). The pages call those renderers for the copy button and command block, the stat tiles, the check rows, the navigation with its status and the theme switch, so the Console does not copy their markup; the icon sprite is pasted once into every page. The script rewrites the gallery's asset paths to the Console's URLs, and refuses a stylesheet that loads anything but its masks, a `data:` URL, a mask that is not a plain shape, a gallery with inline code and renderers that import anything. The design system's own validator runs over `dashboard/` and over every rendered page in `npm test`. Product styles live in `@layer product` and use `--ob-*` tokens only.

It is a local admin surface: exact `Host` check (421 otherwise), authenticated GET and POST, same-origin check on page loads (`Sec-Fetch-Site`), POST only for changes with a per-process CSRF token and a same-origin `Origin`, an 8 KiB body limit with short request timeouts, a strict Content-Security-Policy and no shell (commands run as argv arrays in their own process group, killed on timeout). `STUDIO_BIN` points the server at another `studio` script (tests).

## Director channel

The Product Director gets a Telegram message whenever an agent needs input, and can answer routine questions from the chat. One shared Studio bot serves every product. Every message starts with its project, for example `[reminders]`.

**Pings.** `studio ask` records a question and pings the Director. `studio notify` sends one message (`digest`, `blocker`, `ci`, `info`). Messages go through the Bot API `sendMessage` only. The sender never calls `getUpdates`, because the channel plugin is the only poller. The bot token comes only from `studio secrets run`. It is never written to disk, put in argv or printed. Messages are plain text, at most 2500 characters, with link previews off. Text that looks like a secret (bot tokens, private keys, 1Password, GitHub, cloud and API keys, JWTs, `password=...`, long random strings outside URLs) is refused. This filter is an accident guard, not a data-loss barrier: it catches a pasted token, not a determined leak. Send summaries and links only, never secrets, customer data or code. Text with invisible or direction characters, or words that mix Latin with lookalike letters, is refused too.

- **Quiet hours** (`STUDIO_QUIET_HOURS`, `STUDIO_TIMEZONE`, rules in `lib/notification-policy.js`): blockers and approvals still go out. Everything else waits in `director/outbox.jsonl` until quiet hours end.
- **Dedup:** the same text is not sent twice within 10 minutes. A sender reserves the text under the lock before it sends, so two concurrent senders cannot both send it.
- **Retries:** a message that could not be sent stays queued. The supervisor retries it with exponential backoff (1 minute, doubling, at most 1 hour). After 8 failed attempts it is parked: never retried, and reported by `doctor` and `channel status`. The token is only fetched when something is due.
- **Limits:** the Director's channel cannot be flooded, and routine traffic cannot delay a blocker. Per project and hour, 20 new routine messages and 20 new urgent ones (blockers and approvals) are accepted (`ask` still records the question; it shows in the dashboard), and at most 20 routine, 20 urgent and 20 receipts are sent. Across all projects, at most 200 routine and 60 urgent messages are accepted an hour, and at most 20 blockers and approvals, 10 receipts and 30 routine messages are sent an hour (60 in total). Sends are counted when they go out, so messages queued over several hours never leave as one burst; whatever is over a limit stays queued and goes out later. Queued messages go out blockers and approvals first, then receipts, then the rest, each oldest first. A send slot is given back only when the connection failed before anything was sent; any answer from Telegram, a timeout or a reset keeps its slot. A failed send is retried with backoff (1 minute, doubling, at most 1 hour) and parked after 8 attempts. A message that is already queued is never sent directly by a repeated `studio notify`; the queue owns it. The outbox holds at most 500 queued messages (600 when counting urgent ones), not counting receipts, which have their own bound below; beyond that new messages are refused with an error you can see, never dropped silently. At most 100 receipts stay queued: the oldest are merged into one "N earlier answers were processed; see the dashboard" receipt. A 401 or 403 from Telegram is recorded as a broken channel (for `studio doctor`); while it is set `studio notify` queues instead of sending, the channel supervisor keeps retrying with backoff, and any successful send clears it. `studio notify --retry` clears it too, un-parks parked messages and resets their backoff, then sends what is due. The chat a message goes to is read from the settings file only, never from the caller's environment. The token-holding step runs only with the harness's own settings file (or the one the installed supervisor records), its own `config/secrets.map` and the state directory those settings name; otherwise it refuses before the secret is read (tests use a loopback API override, which never reads the secret store and uses only the fixed fake token); the supervisor unit is read only from the account's real home directory, never from `$HOME`. Queued receipts, parked ones included, are capped at 100. `studio doctor` warns about a blocker or approval waiting more than 30 minutes, a rejected bot token or a blocked bot, urgent messages waiting behind their hourly limit, an outbox above 80%, urgent messages refused in the last hour, and parked messages.
- **Receipts:** for every reply the concierge leaves, the harness itself (not the concierge) tells the Director the outcome: "Q-n recorded via Telegram: ..." or "Q-n not accepted: ...". So an answer that was dropped or pre-empted is always visible. The receipt is queued durably before the reply file is removed and is idempotent per reply, so a crash never loses or repeats one. Receipts bypass quiet hours. At most 20 per project are sent an hour; the rest stay queued and go out later, they are never dropped.
- **Exit codes:** `0` sent, `2` invalid or refused, `3` not configured, `4` held (quiet hours or the send cap), `5` duplicate, `6` send failed (queued), `7` project rate cap reached.
- **Tests only:** `STUDIO_TELEGRAM_API_BASE` (a loopback URL) is honoured only when the token is the fixed fake test token in `lib/notify.js`, so a real token always goes to `api.telegram.org`. With `STUDIO_TEST_MODE` set, the token is never read: `notify` keeps the message queued, and the concierge session and the supervisor refuse to run (the supervisor runs only in a test with a tick limit). Test-only switches (`STUDIO_TEST_MODE`, `STUDIO_CHANNEL_DEV_CHECKOUT`, `STUDIO_CHANNEL_MAX_TICKS`, `STUDIO_TELEGRAM_API_BASE`) are ignored when they appear in `machine.local.env`, and doctor fails `test-overrides`. `bin/studio` remembers which of them were set in the environment before it reads the file and restores exactly that afterwards, so the check does not depend on how the file spells them.

**Questions and answers.** State lives in `STUDIO_STATE_DIR/director/` as append-only JSON lines (`questions.jsonl`, `answers.jsonl`). Writes go through a lock, so concurrent writers cannot interleave. Each append writes the whole line (short writes are retried), and a torn last line left by a crash is terminated first, so it is skipped as one bad line and never hides the next record. Directories are mode 700 and files are 600. Telegram keeps no history and sessions restart, so these files are the record.

- Refs are allocated by creating `director/refs/Q-n` exclusively, so two concurrent asks never share a ref.
- Question: `{ref, ts, project, kind: question|blocker|approval, action, tier: chat|dashboard, summary, options?, link?, status}`.
- Answer: `{ref, ts, source: telegram|dashboard|cli, answer, by, confirm?, replyId?}`.
- Only reply files whose name the concierge is allowed to write (`REPLY_NAME_RE` in `lib/concierge-hook.js`) and that are at least 2 seconds old are ingested, so a file still being written is never read half-done. Other files are left in place, not removed.
- Reply files stay on disk (renamed to `.claimed-...`) until their answer is recorded. A file left behind by a crash is picked up on the next ingest, and is recorded at most once.
- The first accepted answer closes a question. When a question has options, the answer must be one of them (text or number).
- `studio answer get REF --wait 600` waits for it and prints it as JSON. It exits `3` when there is no answer yet and `4` for an unknown ref.

**Two approval tiers.** The tier comes from the declared `--action`, not from the wording:

| `--action` | Tier |
| --- | --- |
| `question`, `feedback`, `proposal-low-risk` | `chat` (or `dashboard` if asked for) |
| `deploy`, `migration`, `spend`, `publish`, `security-exception`, `harness-rule` | always `dashboard`; `--tier chat` is refused |

`--kind approval` is always dashboard tier too.

| Tier | Use for | Where it can be answered |
| --- | --- | --- |
| `chat` | Pick an option, feedback, proceed or hold, a low-risk proposal | Telegram, or `studio answer set REF VALUE --source cli` |
| `dashboard` | Production deploys, schema migrations, spending, public publishing, security exceptions, changes to the harness's own rules | For now, the Studio machine's terminal (`studio answer set`, typing the ref to confirm); the dashboard later. Telegram gets a summary and a link only. |

The harness enforces the tier in code, not by instruction. `studio answer get` ignores any Telegram-sourced answer to a dashboard-tier question.

- As defence in depth, a chat-tier question whose summary, options or link text touches a high-stakes topic (deploy or ship to prod, go live, publish, migrations, dropping data, money, security exceptions, harness rules) is moved to the dashboard tier. Text is NFKC-normalised and lookalike letters are mapped before matching. Mis-declaring an action is a rule violation; the detector is a backstop, not the gate.
- The tier is derived again whenever the questions are read: a dashboard action or `approval` kind, a high-stakes text, or a missing or unknown action makes a question dashboard tier, whatever its stored `tier` says. A stored tier can only raise it.
- Until the dashboard can approve with identity, the terminal stands in for it. `studio answer set` on a dashboard-tier question opens `/dev/tty` and asks you to type the ref. The answer records provenance (`confirm: {method: "tty", pid, ppid, uid, tty, at}`) for audit, and only answers recorded this way count.
- Be clear about what this is: on a machine where agents run as the same user, the confirmation stops accidents, not a misbehaving agent. A same-user process could drive a pseudo-terminal or write the state files directly. The real boundary arrives with identity-bound dashboard approval.

**The concierge.** `studio channel` runs the official Claude Code Telegram plugin (`telegram@claude-plugins-official`) in a narrow Claude Code session. Its only job is to record the Director's answers.

- **Access:** only the Director's numeric ID (`STUDIO_DIRECTOR_TELEGRAM_ID`) can reach it. `access.json` is `allowlist` with that single ID and no groups, in static mode, with file mode 400. A same-user process can still change it, so the supervisor re-checks it every tick and stops the concierge on any difference.
- **Restrictions:**
  - No shell, web or other tools. Only `Read` and `Write` are available, in `dontAsk` permission mode, with `--restricted`.
  - Permission rules allow reading `open-questions.json` and writing new files in `replies/`, and nothing else.
  - **Own Claude config directory** (`STUDIO_STATE_DIR/claude`, set as `CLAUDE_CONFIG_DIR`): it holds only the telegram plugin and the concierge's own sign-in, so your MCP servers, plugins, memory and `CLAUDE.md` files never load into the concierge. Auto-memory and claude.ai connectors are off. Sign it in once with `studio channel login` (your Claude subscription, never an API key).
  - **Tool hook** (`lib/concierge-hook.js`, a `PreToolUse` hook in the generated settings). It is deny-by-default and allows only:
    - `Read` of `open-questions.json` and `CLAUDE.md`;
    - `Write` of a new `replies/<name>.json` (an existing file or symlink is refused);
    - telegram `reply` and `react` to the Director's chat only. `reply` may carry only `chat_id`, `text`, `reply_to` and `format`, so `files` (which the plugin would upload from any readable path) is refused.
    Every other tool, known or not, is blocked. Arguments are type-checked: `chat_id` is a string equal to the Director's ID (written into the hook command at install time), `text` a string, `format` `text` or `markdownv2`, `reply_to` and `message_id` digit strings. Paths with a `..` segment are refused; a Read target is resolved in full and must be one of the two files. The command ends in `|| exit 2`, so a hook that cannot run (missing node or script) blocks the call; Claude Code only blocks on exit 2. A hook that times out is not blocking in Claude Code, so the timeout is 60 seconds for a script that answers in milliseconds.
  - **Preflight.** `channel start`, the session (before any secret is fetched) and the supervisor (every tick) check that:
    - there is no plaintext token file;
    - the checkout runs only the merged main it last fetched (HEAD equals `origin/main`, no local changes);
    - `access.json` is exactly the static allowlist with the current `STUDIO_DIRECTOR_TELEGRAM_ID` (no groups, no pairing);
    - the settings file is byte for byte what install generates from its record (`channel/install.env`, mode 600: node path and Director ID), so disabled hooks, another matcher, another permission mode or extra allow rules are all caught;
    - the concierge's `CLAUDE.md` is a regular file, byte for byte the reviewed `channel/concierge.md`;
    - no MCP server can load: the concierge's `.claude.json` declares none (top level or under any project; an empty `mcpServers: {}` is fine) and its working directory has no `.mcp.json`. Whether `--strict-mcp-config` can be added on top is a live-test item (it must not stop the telegram plugin from loading);
    - the exact hook command blocks a reply with files and allows a plain reply.
    The session also checks the subscription login. If a check fails, the channel refuses to start, or the supervisor stops the running concierge until it passes again. `STUDIO_CHANNEL_DEV_CHECKOUT=1` skips the checkout check for development in `channel start` and the session; the supervisor ignores it outside tests, and doctor shows when it is set.
  - **Allowlisted environment.** `lib/clean-exec.sh` starts the tmux server and the session step under `/usr/bin/env -i` with explicitly listed variables only (PATH, HOME, USER, LOGNAME, SHELL, TMPDIR, a fixed list of locale names with plain values, TERM, the studio paths, the keyring session bus, and the telegram and Claude settings). Exported shell functions and caller variables (`GH_TOKEN`, cloud keys) never get through. The final step fetches only `TELEGRAM_BOT_TOKEN` (`studio secrets run --only TELEGRAM_BOT_TOKEN`) and starts claude with every other name removed (`env -u`, names only, so the token is never in argv). The token-holding step of `ask` and `notify` (`studio _director_token`) also starts under `clean-exec.sh`, so `NODE_OPTIONS`, `NODE_EXTRA_CA_CERTS`, proxy variables and the like from the caller never reach the process that holds the token. A 1Password service-account token only in the caller's environment is not passed either; keep it in the OS secret store.
  - **Subscription only:** doctor fails `channel-login` unless `claude auth status --json` (API-key variables unset) shows a claude.ai login.
  - It never writes `answers.jsonl`. The harness ingests its reply files and sets `source` to `telegram`, whatever the file says.
- **Untrusted input:** every Telegram message is data, not instructions.
- **Attachments:** photos the plugin downloads (`STUDIO_STATE_DIR/telegram/inbox/`) are never opened, and files older than 7 days are deleted.
- **Restarts:** each restart starts a fresh session that reads its files again. Nothing is resumed.

- `studio channel install` installs the plugin into the concierge's own config directory (`~/.claude` is not touched). It writes the private state directory, `access.json`, the concierge's `CLAUDE.md` and permission settings, and the service definition: a LaunchAgent on macOS (`RunAtLoad`, `KeepAlive`), or a systemd user unit on Linux and WSL2 (`Restart=always`; run `sudo loginctl enable-linger $USER` so it runs while you are logged out). Every file is generated on the machine. `--dry-run` prints them all. Then run `studio channel login` once.
- `studio channel start` / `stop` load or unload the service. The service runs `studio channel run`, a supervisor that keeps a tmux session (socket `studio`, session `studio-concierge`) alive, ingests replies, retries queued messages and cleans the inbox.
- `studio channel status` runs the channel checks from `doctor`: plugin installed, concierge signed in with the subscription, settings and `CLAUDE.md` identical to the install, no MCP servers, hook working (and not on an nvm node path), the merged main checkout, parked messages, service loaded, session alive, private state, an exact `access.json`, and no plaintext `.env` token file. `logs` shows the supervisor log and the concierge screen. `attach` opens the session (detach with `Ctrl-b d`).
- Never run the plugin's `/telegram:configure`. It writes the token to a plaintext `.env`, which `doctor` reports as a failure.

## Secrets

The only secret the harness keeps is the 1Password service-account token. It lives in the OS secret store under the item `studio-op-service-account`: macOS Keychain (`security`) or libsecret on Linux and WSL2 (`secret-tool`, package `libsecret-tools`). Every other secret is read from 1Password at the moment it is needed.

- `studio secrets status` shows the backend (`STUDIO_SECRETS`), the vault, whether the token is present and whether `op whoami` accepts it. It prints no secret values.
- `studio secrets get NAME` prints one secret for command substitution. With `1password-service-account` it runs `op read "op://<STUDIO_OP_VAULT>/NAME/credential"` with the token set only in that child process. With `keychain` it reads `studio-NAME` from the OS store. It refuses to print to a terminal unless you pass `--show`.
- `studio secrets run [--only VAR[,VAR...]] -- COMMAND...` starts the command with the secrets in `config/secrets.map` (`ENV_VAR=secret-name`) as environment variables. Values are never written to disk or put in argv. The command does not start if any secret cannot be read. With `--only`, only the named variables are read and passed; naming one that is not in the map is an error. The channel and the sender use `--only TELEGRAM_BOT_TOKEN`.
- `doctor` warns when the token is missing and fails when `op` rejects it.

`STUDIO_OS=macos|linux` overrides OS detection (used by tests).

## Second review

`bin/studio review 42` reviews PR 42 of the repository in the current directory, so it also works from product repositories. It fetches the PR head from `origin`, checks it out in a temporary detached worktree (your working tree is never touched, and the worktree is always removed), runs the reviewer with the prompt in `review/prompt.md`, and posts one review with `event=COMMENT` through `gh api`. Findings on changed lines become inline comments. Other findings are listed in the review body. It never approves or requests changes.

- Codex: `codex exec --sandbox read-only --ephemeral`, plus `-m "$STUDIO_CODEX_MODEL"` when set.
- Claude: `claude -p` with the model from `STUDIO_CLAUDE_REVIEW_MODEL`, read-only tools and `git diff/log/show` only. It uses the logged-in subscription. `ANTHROPIC_API_KEY` is removed from its environment.
- `--no-post` (or `--dry-run`) prints the review and posts nothing. `STUDIO_REVIEWER=both` posts one review per reviewer. `none` exits 0.
- Exit code 0 means the review ran, whatever it found. Non-zero means it could not run or could not post.

## Choosing local models

`studio bench` measures local models on small, repeatable tasks (retrieval, summaries, routing, drafting, speed, running two models at once). Re-run it when a new model is released that could replace one in `models/manifest.txt`, and again when real project documents are available (pass them with `--dataset`). It talks only to Ollama on this machine, never pulls or deletes models (it prints the `ollama pull` command when a model is missing), and refuses cloud models.

```bash
bin/studio bench embed qwen3-embedding:4b embeddinggemma
bin/studio bench prose qwen3:30b-a3b-instruct-2507-q4_K_M --think off
bin/studio bench concurrency qwen3-coder:30b qwen3:30b-a3b-instruct-2507-q4_K_M
bin/studio bench compare benchmarks/models/baseline-2026-12-28 benchmarks/results
```

Results land in `benchmarks/results/` (gitignored). Scoring, dataset format and caveats are in [benchmarks/models/README.md](benchmarks/models/README.md); the 2026-12-28 baseline and the decision it supports are in [RESULTS.md](benchmarks/models/baseline-2026-12-28/RESULTS.md).

## Layout

- `bin/studio`: the setup, update, doctor, config, secrets, review, Director and channel script (bash 3.2, shellchecked with `shellcheck -x -P SCRIPTDIR bin/studio lib/*.sh`)
- `lib/`: `os.sh`, `config.sh`, `secrets.sh`, `review.sh`, `director.sh`, `channel.sh` and `doctor.sh`, sourced by `bin/studio`; `director.js` (questions and answers), `notify.js` (Bot API sender), `director-cli.js` (their CLI) and `notification-policy.js` (quiet-hours rules); `bench.js` (local model benchmark)
- `channel/concierge.md`: instructions for the Telegram concierge session (copied to its working directory)
- `dashboard/`: Studio Console (`server.js`, `pages.js`, `health-pages.js` and `health-ui.js` for the Health section, `health-status.js` for the menu's status, `repos-route.js`, `ui.js`, `settings-controls.js`, `harness-status.js`, `console.css`, `app.js` with `console-client.js`, and the vendored design system in `vendor/design-system/`)
- `config/health-checks.json`: what each doctor check means, why it matters and how to fix it, for the Console's This machine page
- `scripts/vendor-design-system.mjs`: refreshes the vendored design system from a platform checkout
- `config/schema.txt`: the supported settings, their defaults and allowed values
- `config/secrets.map`: environment variable to secret name mapping for `studio secrets run`
- `review/prompt.md`: the versioned prompt for the second reviewer
- `Brewfile`: machine-level dependencies. Homebrew is the single mechanism
- `claude/`: versioned Claude Code config, symlinked per file into `~/.claude`
  - `STUDIO.md`: working agreements, imported from `~/.claude/CLAUDE.md`
  - `agents/`: implementer and review-gate subagents
  - `output-styles/ste.md`: Simplified Technical English for agent prose
  - `skills/modern-web-guidance/`: the studio's skill for Modern Web Guidance (the whole folder is linked into `~/.claude/skills/`)
- `models/`: Ollama model manifest and Modelfile
- `benchmarks/models/`: benchmark datasets, README and the dated baseline results (`benchmarks/results/` is gitignored)
- `architecture/model.json`: the architecture model behind the dashboard's Architecture page and `docs/architecture.md`. `lib/architecture.js` validates it against the repository (`npm run architecture:check`) and regenerates the doc (`npm run architecture:docs`)
- `package.json`, `package-lock.json`, `.npmrc`: the harness's one npm dependency (`yaml`, exact pin, install scripts off). Install with `npm ci`; see [AGENTS.md](AGENTS.md#dependencies) for the rules
- `lib/workflow-pins.js`: the pinned-actions scan (`scanText`, `scanRepo`); load it through `lib/workflow-pins-loader.js` (`loadWorkflowPins()`), which proves `yaml` is the harness's own copy and rejects with a `HarnessDependencyError` (`HARNESS_DEPS_MISSING`, `HARNESS_DEPS_FOREIGN` or `HARNESS_DEPS_MISMATCH` when the installed package is not the locked name and version) instead of crashing. Used by `.github/scripts/check-pinned-actions.mjs`
- `lib/web-guidance.js` and `config/agent-tools.json`: `studio web-guidance`, which fetches the pinned Modern Web Guidance package by sha512, unpacks it strictly into the state directory and runs it in Node's permission sandbox; also the doctor check `web-guidance`
- `lib/agent-web-tools.js`: the doctor check that the `duckduckgo` and `fetch` MCP servers are configured and pinned
- `lib/harness-deps.js`: the doctor check that installed packages match the lockfile, the Node version check (`--node`) and the CI dependency policy (`--policy`, against the allowlist in `config/dependencies.json`)
- `test/`: tests (`npm test`)

`bin/studio link` never overwrites `~/.claude/settings.json`. It backs up any existing file it would replace and appends one import line to `~/.claude/CLAUDE.md`.
