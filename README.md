# OneBit Studio

OneBit Studio is an autonomous product studio harness for macOS (Apple Silicon). Agents plan, build, review and ship products. The human is the Product Director: they set direction, review architecture and approve the gates that matter (production deploys, schema migrations, spending, public publishing, security exceptions).

The same harness installs on any Mac with one command and stays in sync with `update`.

## Quick start (new Mac)

```sh
git clone <this repo> studio
cd studio
bin/studio bootstrap
```

`bootstrap` is idempotent. It installs Homebrew dependencies from the `Brewfile`, links the Claude Code configuration, starts Ollama, pulls the local models and runs `doctor`. If Homebrew is missing, it prints the official install command and stops.

Add `--dry-run` to any of `bootstrap` or `update` to see the actions without running them.

## Commands

| Command | What it does |
| --- | --- |
| `bin/studio bootstrap` | First-time setup, then `doctor` |
| `bin/studio update` | `git pull --ff-only`, re-apply every step, then `doctor` |
| `bin/studio doctor` | Read-only health check. PASS, WARN or FAIL with a fix hint. Exits non-zero on FAIL |
| `bin/studio link` | Link Claude config only |
| `bin/studio version` | Short git SHA and date |

Per-machine settings go in `machine.local.env` (gitignored, created from `machine.local.env.example`). Set `STUDIO_SKIP_MODELS` to skip model pulls on small machines. Set `STUDIO_CLAUDE_HOME` to link into a directory other than `~/.claude`.

## Layout

- `bin/studio`: the setup, update and doctor script (bash 3.2, shellchecked)
- `Brewfile`: machine-level dependencies. Homebrew is the single mechanism
- `claude/`: versioned Claude Code config, symlinked per file into `~/.claude`
  - `STUDIO.md`: working agreements, imported from `~/.claude/CLAUDE.md`
  - `agents/`: implementer and review-gate subagents
  - `output-styles/ste.md`: Simplified Technical English for agent prose
- `models/`: Ollama model manifest and Modelfile
- `test/`: tests (`npm test`)

`bin/studio link` never overwrites `~/.claude/settings.json`. It backs up any existing file it would replace and appends one import line to `~/.claude/CLAUDE.md`.

## Legacy

`src/`, `docs/` and parts of `test/` still hold the earlier Forward Loop pilot (evidence store, Telegram bridge, review dashboard). A later change prunes them. The old README is kept in `docs/legacy-forward-loop-readme.md`.
