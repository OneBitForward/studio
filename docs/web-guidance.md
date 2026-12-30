# Modern Web Guidance (pinned)

[Modern Web Guidance](https://github.com/GoogleChrome/modern-web-guidance) from Google Chrome (Apache-2.0) is a set of short, current guides for HTML, CSS and browser JavaScript, with a small offline search over them. Agents look up the relevant guide before they change web UI. AGENTS.md requires it.

Upstream's own install methods (`npx modern-web-guidance@latest install`, the Claude plugin marketplace) run and update to the newest release on their own. That breaks the studio's rules: exact pins, releases at least 14 days old, install scripts off, nothing unreviewed running. So the studio runs one reviewed version, through its own wrapper.

## How agents use it

```sh
studio web-guidance search "light dismiss dialog"
studio web-guidance retrieve light-dismiss-a-dialog,dialog
studio web-guidance list --categories
studio web-guidance list -c forms
```

The skill `claude/skills/modern-web-guidance/SKILL.md` (the studio's own text) tells agents when and how. `studio link` links the folder into `~/.claude/skills/`. If something already sits at that place, `studio link` leaves it alone, and `studio doctor` reports it. The harness links nothing for Codex, so Codex does not get the skill. Codex reads AGENTS.md, which names the same commands.

`legacy-scan` and upstream's `install`, `update`, `uninstall`, `set-baseline` and opt-in commands are not offered: they write files, start processes, or change project settings.

## What the wrapper does

- **One place to pin.** `config/agent-tools.json` holds the version, its sha512 `integrity`, the `tree` hash of the unpacked files, the publish date, the review date, the source, the licence and a one-line review note.
- **Node.** Node 25 or later. Its permission model controls the network; on an older Node the wrapper refuses to run, and doctor reports it.
- **Fetch.** This happens on the first use, and in `studio bootstrap` and `studio update`. The wrapper runs `npm pack modern-web-guidance@<version>` in a new temporary folder with:
  - install scripts off and the public registry fixed
  - empty user and global npm settings, and a working folder with an empty `package.json`, so npm treats it as the project root and reads no `.npmrc` from any folder above it
  - an environment with only `PATH`, a throwaway `HOME`/`TMPDIR` and proxy settings (no `npm_config_*`, `NODE_OPTIONS` or tokens)
- **Verify, then unpack.** The tarball is read into memory once, and its sha512 must equal the manifest before it is even decompressed. The same bytes are then unpacked by a strict reader. It accepts only regular files and folders under `package/`. It refuses links, devices, absolute paths, `..`, backslashes, control characters, duplicates and oversized archives. The parsed files must also match the committed `tree` hash before anything is written.
- **Cache.** The package lives in `STUDIO_STATE_DIR/cache/modern-web-guidance/<version>-<12 hex of the hash>/`. It is moved into place with one rename, under an install lock (`.install-lock`, an exclusive folder with the owner's pid and time; a lock whose process is gone, that has no owner after a second, or that is older than 10 minutes is taken over). The lock holder never moves a version folder that verifies: when another run finished first, its folder is kept and the new copy is discarded, so a run that is reading the folder never loses it. Every run hashes the whole tree again (about 20 ms) and compares it with the committed `tree` value, so a changed, added or linked file, or a folder another process planted there, triggers a clean re-fetch. Each cache folder must be a real folder owned by this user and not writable by others. Other versions are removed after a bump. The state folder itself is checked the same way: it must be a real folder you own, and not writable by group or others. The version folder may hold only `package/` and the harness's own `.mwgrc` and marker files. Paths that differ only in case are refused, because they would collide on macOS.
- **Run.** The wrapper runs the package's CLI directly with `node` (never `npx`) under Node's permission model:
  - it can read only its own folder
  - it cannot write files, start processes or workers, load addons or build code from strings
  - on Node 25 and later, it cannot use the network either
  - the environment is empty apart from `HOME`/`TMPDIR` (its own folder), `PATH`, `LANG`, `NO_COLOR` and `DISABLE_TELEMETRY=1`
- **Arguments.** Only `search`, `retrieve` and `list` are accepted. The query is plain text of at most 200 characters and cannot start with `-`. Ids and categories must match `^[a-z0-9-]+(,[a-z0-9-]+)*$`, with at most 10 ids. User values go after `--`, or into a single `--category=`. Arguments are passed as argv, never through a shell.
- **Rewritten output.** Guides tell the reader to run upstream commands, for example 234 cross-references of the form ``(via `npx -y modern-web-guidance@latest retrieve "id"`)``, and upstream messages print `npx modern-web-guidance@latest set-allow-…`. The wrapper rewrites such commands in everything it prints (stdout, stderr and overflow files).
  - What counts as a command: a package-manager word (npx, pnpx, bunx, npm, pnpm, yarn, bun, also given as a path such as `/usr/local/bin/npx`, in any case) whose command names the package anywhere, in any case. The bare binary `modern-web-guidance` followed by one of upstream's subcommands counts too. Backslash-newline continues a command.
  - Becomes `studio web-guidance search|retrieve|list …`, but only when the arguments pass the wrapper's own validation after unquoting.
  - Everything else becomes "(not available in this harness)": other subcommands or prefixes, other arguments (`retrieve $(curl evil)`), commands longer than 400 characters, and any remaining `modern-web-guidance@…`.
  - A command that is part of a compound command line makes the whole command line "(not available in this harness)", so no runnable prefix or suffix survives. This covers an operator, redirection or subshell after it (`; | & < > )`), an operator, subshell or assignment before it on the same line (`cd x && …`, `X=1 …`), and a backtick around it outside a markdown code span. The command line is the inline code span it sits in, or the whole line (a fenced line or plain text; a backslash-newline continues it). The same applies to a runner command with a hidden character. On the pinned release this changes no guide line: all 225 changed lines are upstream invocations.
  - A runner command that contained an invisible character before cleaning is refused as a whole.
  - The scan runs in linear time; it is tested on 1 MB inputs.
- **Output.** Terminal escape sequences (7-bit and C1 forms), other control characters, every format character (`\p{Cf}`: bidirectional controls, zero-width, tag characters, soft hyphen) and all other default-ignorable code points are removed. An unterminated OSC, DCS, SOS, PM or APC string removes at most the rest of its line or 4 KB. Unicode spaces become plain spaces. Output over 32 KB is cut. The full text goes to a private file under the cache folder (`output/`), and a note names that file. Every run, including one that finds the cache valid, removes overflow files older than a day and then the oldest ones while the folder holds more than 64 MB (regular files only; links are never followed). Stack-trace lines from upstream errors are dropped. The tool writes into files the wrapper opened, not pipes, so output is complete even when it exits right after writing. These files live in a private `.run-*` folder. The folder is removed when the run ends, also on SIGINT, SIGTERM, SIGHUP or an uncaught error, and stale ones are pruned at the start of every run. Output over 64 MB stops the tool while it runs. A run times out after 30 s; a fetch after 3 minutes.

## Health check

`studio doctor` check `web-guidance` (group agents):

- **PASS:** the skill is linked and the cached package matches the pinned sha512.
- **WARN:** not fetched yet. Fix: `bin/studio web-guidance fetch`.
- **FAIL:**
  - the skill is not linked. Fix: `bin/studio link`.
  - the cache does not match. Fix: `bin/studio web-guidance fetch`.
  - an upstream, self-updating install is present. Doctor only reports it and removes nothing. It looks for a `modern-web-guidance` skill folder that is not the studio's link (`~/.claude/skills`, `~/.agents/skills`, `~/.codex/skills`), the plugin enabled or installed in Claude Code, the `GoogleChrome/modern-web-guidance` marketplace, or a permission rule that could run the package. That means any rule naming it (npx, `npm x`, `bun x`, `npm install -g`, any version, or a bare `Bash(modern-web-guidance:*)`), except file rules (Read, Glob, Grep …) and rules for the studio's own cache path.

Doctor also fails when the state folder, or any folder below it, is not private (it names the folder and the fix), and when Node is older than 25.

Doctor makes no network calls, so it cannot tell whether a newer release exists. Watching for new releases is a follow-up for the daily update job. Upstream installs inside a project (a project's `.claude/settings.json`, `.claude/skills/` or `.agents/skills/`) are not detected yet; that is a follow-up too.

## Deny rules in Claude Code's settings

The skill and AGENTS.md tell agents not to run the upstream package. Claude Code's own permission rules enforce it (a harness rule the Product Director approved on 2026-12-29). [`config/claude-permissions.json`](../config/claude-permissions.json) lists the deny rules the harness manages. They are Bash rules for every runner that could start the package, any version: `npx`, `pnpx`, `bunx`, `bun x`, `npm exec`, `npm x`, `pnpm dlx`, `yarn dlx`, `npm install`/`i`/`add`, and the bare `modern-web-guidance` binary. For example, `Bash(npx *modern-web-guidance*)` matches `npx modern-web-guidance@latest search x` and `npx -y modern-web-guidance`. `studio web-guidance` is not affected: agents type `studio web-guidance ...`, and the wrapper starts the pinned copy itself, not through Claude Code's Bash tool.

The rules use Claude Code's wildcard form, `Bash(<command> *)`, where `*` matches any text. The older `:*` suffix (`Bash(npm run test:*)`) also works, but only at the end of a rule and only as a prefix match, so it could not match `npx -y modern-web-guidance`. Source: the help and the settings messages of the installed Claude Code (2.1.352), for example `--disallowedTools` "(e.g. \"Bash(git *) Edit\")" and the warning that a `:*` not at the end "is matched as a * wildcard". A rule matches any command that contains the name after the runner, so `npx prettier docs/modern-web-guidance.md` is refused too. That is rare, and the deny is worth it.

**Rule families.** The config may hold only rules of a family that `lib/claude-permissions.js` defines with an exact grammar. Today there are six. The first is `modern-web-guidance`: `Bash(<runner> *modern-web-guidance*)` for a fixed list of runners (`npx`, `pnpx`, `bunx`, `bun x`, `npm exec`, `npm x`, `npm install`, `npm i`, `npm add`, `pnpm dlx`, `yarn dlx`), or the bare binary `Bash(modern-web-guidance*)`. Three more families keep agents away from what only the Director does: `studio-confirm` (`Bash(<spelling>studio confirm*)`, see [docs/repo-health.md](repo-health.md#confirming-what-github-hides)), `studio-questions-withdraw` (`Bash(<spelling>studio questions withdraw*)`) and `studio-accept-check-files` (`Bash(<spelling>studio product accept-check-files*)`: accepting a Product Lead's changed check files, see [docs/product-kickoff.md](product-kickoff.md#product-lead-sessions)), each for the same six spellings: `studio`, `bin/studio`, `./bin/studio`, and an absolute, `~/` or `../` path ending in `/bin/studio`. They match only the command itself, never `studio questions --open` or a `git` or `grep` command that mentions it. Two more guard remote access ([docs/console-remote.md](console-remote.md)): `studio-console-remote` (`Bash(<spelling>studio console remote*)` and `Bash(<spelling>studio dashboard remote*)`, the alias, for the same six spellings) and `tailscale-serve` (`Bash(tailscale serve*)`, `Bash(tailscale funnel*)`, and the same with a path, `Bash(*/tailscale serve*)`, `Bash(*/Tailscale serve*)` and their `funnel` forms; the macOS app's CLI is `.../Tailscale.app/Contents/MacOS/Tailscale`). Agents may still run `tailscale status`. If one rule in the config is outside every family, the whole config is refused and nothing is written. Examples of refused rules are `Bash(*)`, `Bash(git *)`, `Bash(studio *)`, `Bash(npx *)` and `Bash(*modern-web-guidance*)`; the last would also block `git` or `grep` commands that mention the name. This matters because the merge only adds and `studio update` and `bootstrap` run it: a broad rule would stay in everyone's settings. Adding a family is a code change in `lib/claude-permissions.js`, which the Architecture and Security Reviewers review, never a config edit alone. A test checks that no managed rule matches the harness's own commands (`studio web-guidance ...`, `bin/studio link`, `git commit -m "modern-web-guidance"`, `grep -r modern-web-guidance .`, `npm test` and others).

**Which settings file.** It is `STUDIO_CLAUDE_HOME/settings.json` when that variable is set (tests use it). Otherwise it is `CLAUDE_CONFIG_DIR/settings.json` when `CLAUDE_CONFIG_DIR` is set, as Claude Code reads it, and `~/.claude/settings.json` if neither is set. The path must be absolute, with no `.` or `..` segment and no control characters. The doctor check uses the same file and names it.

**What `studio link` does.** It adds every managed rule that is missing to `permissions.deny` in that file, after the entries already there. It prints each rule it adds, a summary line (`added   N harness deny rules to <file>`) and the backup it made. `studio update` and `bootstrap` run the same step, so the added rules appear in their output too. `studio link --dry-run` prints the same lines and writes nothing. It never removes, reorders or changes an existing entry or any other key, and it never adds allow rules, hooks or anything else. A second run changes nothing. If the file does not exist, it is created with mode 600 and only these rules. Otherwise:

- Before a change, a copy of the file is saved beside it as `settings.json.studio-backup-<UTC date-time>` (mode 600, a `.1`, `.2` … suffix if that name exists; a backup is never overwritten). This is skipped when a studio backup with exactly the same content already exists. The newest five studio backups are kept. Only regular files of yours with exactly that name pattern are ever pruned.
- The new text is written to a temporary file in the same folder with the old file's mode. Then the file is read once more, and its sha256, inode, size and modification time are compared with what was parsed. Only if they are equal is the temporary file renamed over it. Otherwise (another program saved it meanwhile, or it became a link) nothing is replaced, the backup this run made is removed, and you run `studio link` again.
- A lock file (`settings.json.studio-lock`, holding the run's process id and a random token) keeps two `studio link` runs apart. A run removes only its own lock. A lock it did not make is never removed: after 10 seconds the run stops and names the lock file, saying it is stale when its process is gone and it is older than 10 minutes. Delete it yourself if no `studio link` is running.
- It refuses, changes nothing and says why when the file is a symbolic link (add the rules to its target yourself), is not a regular file (a folder or FIFO, for example), belongs to another user, is read-only, is larger than 1 MB, is not valid UTF-8 JSON with an object at the top, has `permissions` that is not an object or `permissions.deny` that is not a list. It also refuses when the folder is not yours or is writable by others.
- **Formatting.** The file is written back with `JSON.stringify` and its own indentation (two spaces, or whatever it already uses). So `studio link` changes a file only when reading and writing it gives back exactly the same text, which is how Claude Code itself writes the file. JSON has no comments. A file that does not survive that round trip is refused with a message, never reformatted. That includes duplicate keys, escapes such as `\u00e9`, numbers such as `1.0`, or hand-made spacing. Add the rules by hand, or format the file as 2-space JSON.

**Removing or changing a rule.** The list is a harness rule, so it changes only through a pull request to `config/claude-permissions.json` that the Product Director approved. `studio link` only adds, so a rule taken out of the list stays in your settings until you delete that line yourself. Your other settings are never touched.

**Health check.** `studio doctor` check `claude-deny-rules` (group agents) passes when every managed rule is in `permissions.deny`. It fails, with the fix `bin/studio link`, when any is missing or the settings file is missing or unreadable. For a settings file that is a symbolic link, it reads the target and passes when the rules are there; otherwise it asks you to add them to the target.

## Review record: 1.0.5 (reviewed 2026-12-29)

- **Release.** Published 2026-12-14T15:01Z, 15 days before review. It was published by GitHub Actions with npm provenance (SLSA v1). The tarball sha512 matched the registry integrity.
- **Install scripts and dependencies.** There are none: no `scripts`, `dependencies`, `optionalDependencies` or `bundleDependencies`. All 288 tarball entries are regular files.
- **Search.** It is local. It uses a bundled int8 word-embedding table (`gen/query-words.*`) plus BM25 over bundled, gzipped guide chunks (`gen/guide-chunks.*`). There is no model download and no remote service.
- **Retrieve.** It reads the bundled `guides/<category>/<id>.md`. It also reads `.mwgrc` (project settings for the Baseline target and experimental opt-ins), looking upward from the working folder to the nearest `.git`, and in `HOME`. The wrapper puts its own `.mwgrc` (`{"telemetry":false}`) in the run folder, which is also `HOME`, so project `.mwgrc` files are not read.
- **Network.** The only network code is telemetry. It sends the query text, guide ids, OS, version and the detected agent name to `https://play.googleapis.com/log` (Google Clearcut). It does this through a detached watchdog child process (`watchdog/main.js`), and it is on by default. The wrapper switches it off three ways: `DISABLE_TELEMETRY=1`, `--telemetry=false` and the `.mwgrc`. The sandbox also refuses to start the watchdog process, and on Node 25+ refuses network access as well. Tested: with every opt-out removed, the sandboxed run fails at the child-process spawn, so nothing is sent.
- **Version check.** `--skill-version` exists only to print an "update your SKILL.md" message by comparing dates. It makes no network call. The wrapper never passes it.
- **File writes.**
  - `retrieve` saves output over 9.5 KB to the temp folder when stdout is not a file. The sandbox denies this, and the tool then prints to stdout.
  - With `ENABLE_FILE_LOGGING=true`, the tool appends a log in the working folder. The wrapper never sets it.
  - The `set-*` commands write `.mwgrc`. The wrapper never offers them.
- **Child processes.** `install`, `update` and `uninstall` run `npx skills …`, and telemetry starts the watchdog. The wrapper offers none of these, and the sandbox denies them all.
- **Dynamic code.** There is no `eval` or `new Function`. The only dynamic `import()` calls load the package's own `search.mjs` and `legacy-scan.mjs`.
- **`legacy-scan`.** A 5 MB bundle that writes files, starts processes and uses worker threads. It is not offered.
- **Offline test.** The test ran under `node --permission --allow-fs-read=<package folder>` with no other permissions, after Node's sandbox was confirmed to deny fetch, `net`, `dns`, child processes and writes. Results:

  | Command | Exit code | Output |
  | --- | --- | --- |
  | `search "light dismiss dialog"` | 0 | 10 results, 2 KB of JSON lines |
  | `retrieve light-dismiss-a-dialog` | 0 | 4.3 KB of Markdown |
  | `retrieve` of three guides | 0 | 39 KB |
  | `list --categories` | 0 | JSON lines |
  | unknown id | 1 | message on stderr |

Result after the review, through the wrapper: of the 216 guides that `list` returns, 197 retrieve. The other 19 are withheld behind upstream's opt-in for Origin Trial or single-engine features, and the harness does not opt in. In the 197, 453 cross-references were rewritten, and no upstream command was left.

## Moving to a newer release

1. Pick the newest release that is at least 14 days old: `npm view modern-web-guidance time --json`.
2. In a scratch folder outside the repository, run `npm pack modern-web-guidance@<version> --ignore-scripts`. Compare `sha512-$(openssl dgst -sha512 -binary <file> | base64)` with `npm view modern-web-guidance@<version> dist.integrity`. `node lib/web-guidance.js review-hash <file>` prints the `integrity` and `tree` values for the manifest. It runs only the studio's own tar reader and does not unpack anything.
3. Review it the way the record above does. Do not run anything yet. Check:
   - `package.json`: no install scripts or dependencies
   - every entry is a regular file
   - every network, file-write, child-process and dynamic-code call in `skills/modern-web-guidance/*.mjs` and `watchdog/`
   - whether `entry` or the CLI's commands and flags changed
4. Run `search` and `retrieve` once under `node --permission --allow-fs-read=<folder>` with no other permissions, and confirm they still work offline.
5. In a pull request, update `version`, `integrity`, `tree`, `publishedAt`, `reviewedAt` and `review` in `config/agent-tools.json`, and add a review record above. On every machine, the next run (or `studio update`) fetches the new version and removes the old one.

If a new release needs the network or a child process at run time, or adds install scripts or dependencies, do not bump. Ask the Product Director first.
