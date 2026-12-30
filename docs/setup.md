# Setup

How to install the harness on a machine and what the setup steps do. The short version is in the [README](../README.md#install-and-first-run).

```sh
git clone <this repo> studio
cd studio
bin/studio bootstrap
```

`bootstrap` is idempotent. Homebrew is the dependency manager on macOS and Linux. It installs dependencies from the `Brewfile` (casks only on macOS; on Linux `bootstrap` installs the `claude` and `codex` CLIs with `npm install -g`, since Homebrew has them as casks only), installs the harness's own npm packages with `npm ci --ignore-scripts` (lockfile only, install scripts off), links the Claude Code configuration, fetches and verifies the pinned Modern Web Guidance package, starts Ollama, pulls the local models and runs `doctor`. If Homebrew is missing, it prints the official install command and stops.

**Linux and WSL2: the Product Lead sandbox.** A Product Lead session (`studio product start`) runs its commands in Claude Code's sandbox, which needs bubblewrap and socat from the system's packages (Homebrew does not provide them):

```sh
sudo apt install bubblewrap socat
```

`bin/studio doctor` shows a `product-lead-sandbox` warning until they work; macOS needs nothing extra. WSL1 has no sandbox.

**The research servers: Python 3.12 or newer.** `studio product research` (the Validation stage) runs two web MCP servers that `bootstrap` and `update` install with `uv` into a virtual environment of their own, using a Python already on the machine (uv never downloads one). The Brewfile installs `python@3.15` for that on macOS and Linux; on Linux and WSL2 a `python3.12` or newer from the system's packages works as well (`sudo apt install python3.12`, or newer). `bin/studio doctor` names what is missing (`uv`, `Python 3.12 or newer`) with the command to fix it. Once, the research session also needs its own sign-in: `studio product research login`.

Add `--dry-run` to any of `bootstrap` or `update` to see the actions without running them.

**Updating.** `bin/studio update` pulls this checkout (fast-forward only), applies the setup steps again with the updated script and runs doctor. Before it pulls, it lists the Product Lead sessions that are running: stop each one before the update (`studio product stop NAME`) and start it again after (`studio product start NAME`), because a running session keeps the rules, hooks and skill it started with. When the Console service is installed, `update` restarts it so it serves the updated code; it never installs, uninstalls or stops it. The first update that brings this change in is run by the previous script, which does not restart the Console yet, so restart it once afterwards (`studio console restart`).

**`studio` on PATH.** `bin/studio link` (also run by `bootstrap` and `update`) adds a symlink named `studio` to this checkout's `bin/studio`, so you can type `studio doctor` from any folder. It goes into Homebrew's `bin` when `brew` exists and that folder is on PATH, a real folder (not a link) that you own, and not world-writable (group-writable is fine: it is Homebrew's default), otherwise into `~/.local/bin` (created with mode 755; if that folder is not on PATH, `link` prints the one line to add to your shell profile and never edits a profile itself). When it installs into Homebrew's `bin`, an older `~/.local/bin/studio` link that points at this checkout is removed (nothing else there is touched). A link to a moved (gone) studio checkout is re-pointed, so after moving the checkout run `bin/studio link` from the new place once. A link to another studio checkout that exists is left alone with a warning: only `bin/studio link --force-cli` moves it, and it prints what it replaces. A checkout under `.claude/worktrees/` (an agent's worktree, with unmerged work and no machine settings) never links the command at all, `--force-cli` included. `STUDIO_BIN_DIR` (an absolute path) names the folder to link into instead; tests and manual checks set it to a temp folder, as they set `STUDIO_CLAUDE_HOME`, and then nothing outside the folders they name is touched. A regular file, or a link to anything else, is never replaced. `bin/studio` follows the link to find its real checkout, so service files, the concierge hook and printed commands always name the checkout itself, never the link. Doctor's `studio-on-path` passes when `studio` on PATH runs this checkout (or, in a worktree, another checkout) and warns when it is missing, broken or runs another checkout. Doctor's `studio-command-settings` warns when the `studio` command runs a checkout without the machine settings file (`machine.local.env`), since every `studio` typed at a terminal, and every service and hook that calls it, would then run without your settings. Commands that the CLI and the Console print for you start with `studio` only when the `studio` found on PATH runs this checkout and so does every `studio` in an install folder on PATH (Homebrew's bins, `~/.local/bin`); a folder that is not on PATH is never relied on. Otherwise they show the path to `bin/studio`, in single quotes when it has spaces or shell characters, so a copied command runs as shown. The Console works this out each time it renders (cached for 5 seconds) from the PATH it was started with, so it shows the short form right after `studio link` without a restart.

## Renamed roles

The roles were renamed: the planner is the Product Lead, `implementer-opus` the Senior Engineer (`senior-engineer`), `implementer-sonnet` the Engineer (`engineer`), `security-gate` the Security Reviewer (`security-reviewer`), `architecture-gate` the Architecture Reviewer (`architecture-reviewer`), and the `product-planner` skill is `product-lead`. Every old name that still works is an alias, listed here with where it lives. Each one is removed after 2027-03-31; a test (`test/role-names.test.js`) fails on any new use of an old name outside the files below.

| Old name | Works as | Where it lives | Remove after |
| --- | --- | --- | --- |
| `STUDIO_PLANNER_MAX_SESSIONS`, `STUDIO_PLANNER_LOCAL_PORTS`, `STUDIO_PLANNER_REMOTE_CONTROL` in a settings file or the environment | The `STUDIO_PRODUCT_LEAD_*` key of the same ending, while the new one is not set; `config set` writes the new name and drops the old line ([Renamed keys](commands-and-settings.md)) | `lib/config.sh` `CONFIG_ALIASES` | 2027-03-31 |
| `<state>/planner/` | The Product Lead sessions' folder, while it is the only one (a plain folder, never a link); doctor warns when both it and `<state>/product-lead/` exist | `lib/product-lead-hook.js` `leadRoot`, `validDir`; `lib/doctor.sh` | 2027-03-31 |
| Lesson source `planner` | `product-lead` | `lib/lessons.js` `ALIASES` | 2027-03-31 |
| Research run started by `planner` | `product-lead` | `lib/research-state.js` `startedBy` | 2027-03-31 |
| Console routes `/lifecycle/planner/*`, `/products/planner/*` | `/products/lead/*` (same handler, for a Console tab opened before an update) | `dashboard/lifecycle-page.js` `PRODUCT_LEAD_OLD` | 2027-03-31 |
| Console address `#planner-<name>` | `#product-lead-<name>` | `dashboard/app.js` | 2027-03-31 |
| Claude links `agents/implementer-opus.md`, `agents/implementer-sonnet.md`, `agents/security-gate.md`, `agents/architecture-gate.md`, `skills/product-planner` | Removed by `bin/studio link`, only a symbolic link under an old name that points at its old path in this checkout (a file, a folder or a link to anything else is never touched); until then doctor warns (`claude-link-stale-*`) | `bin/studio` `STALE_LINKS`; `lib/doctor.sh`; `config/health-checks.json` | 2027-03-31 |

There is no alias for a running session: a Product Lead started before the update keeps the rules, hooks and skill it started with, and the environment names it was started with (`STUDIO_PLANNER_REMOTE`, `STUDIO_PLANNER_PRODUCT`) are no longer read. `studio update` lists running Product Lead sessions: stop them before the update and start them again after. `studio product start` refuses while the `product-lead` skill Claude Code loads is not this checkout's, naming `studio link`. `studio update` also restarts the Console service when it is installed (restart only: install, uninstall and stop stay yours).

## Turborepo telemetry

If your products use Turborepo, turn its anonymous usage telemetry off once on this machine:

```sh
turbo telemetry disable
```

`bin/studio doctor` reports an `info` row ("Turborepo telemetry is enabled") with this command when `turbo` is on PATH and telemetry is on. It never warns or fails, and shows nothing when telemetry is already off. Setup does not run it for you: `turbo` is not a harness dependency.
