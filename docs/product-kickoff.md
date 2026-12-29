# Starting a product

A product is planned and built by a fresh Claude session, the planner, working through the harness. It is not built by the session that built the harness. Decided by the Product Director on 2026-12-29, with one more rule: every product spec comes with a clickable prototype built from design-system components, and the Director reviews the spec and the prototype together before architecture and build.

## The flow

1. **Kickoff.** On the Studio machine:

   ```sh
   studio product new <name> --character crisp --accent violet
   ```

   The command finds the product monorepo checkout (a managed repository, next to the studio checkout or in `STUDIO_CHECKOUTS_DIR`), checks that it is a clean default branch up to date with GitHub, and adds a git worktree on the branch `product/<name>-kickoff` under the checkout's `.claude/worktrees/`. The main checkout's branch never changes. In the worktree it runs the monorepo's product generator (`npm run new:product -- <name>`) when there is one, and writes `docs/products/<name>/brief.md`, `spec.md` and `STATUS.md` from `templates/product/`. It commits and pushes nothing. Running it again reports the state and only restores missing documents.

   The character and accent come from the design system's manifest. One accent per product: an accent another product already uses is refused unless `--allow-shared-accent` is given after the Director agreed. Without `--character` or `--accent` they stay `undecided` and the planner asks.

2. **Planner session.** The command prints the next step:

   ```sh
   cd '<checkout>/.claude/worktrees/product-<name>' && claude '/product-planner <name>'
   ```

   `claude "<prompt>"` starts an interactive session with that first prompt (`claude --help`), and `/product-planner` invokes the skill linked by `studio link`. The skill is `claude/skills/product-planner/SKILL.md`; it is the working method.

3. **Brief.** The planner reads the brief and sends the Director one batch of clarifying questions through `studio ask`. Assumptions are written down, never silently turned into requirements.

4. **Spec and prototype.** The planner writes the spec (screens `S-01`, flows `F-01`, requirements `R-01`) and a static prototype in `products/<name>/prototype/`, with `map.json` linking each requirement to the screens that show it. Before asking the Director it runs:

   ```sh
   studio product check <name>
   node packages/design-system/validate.mjs products/<name>/prototype
   studio product preview <name> --screenshots ~/studio-previews/<name>
   ```

   The Director gets one question: approve or changes, with the preview command and the screenshot folder. Spec and prototype always change together.

   **When the answer is changes** (here, for the architecture or for the launch), the planner at once asks one follow-up question with no options: "What should change in the spec and prototype (the architecture, the launch plan) for <name>? Answer in your own words." The Director answers in free text (at most 1000 characters, in Telegram or at the terminal). The planner applies it and then asks for approval again with a new question. A free-text answer never counts as an approval.

5. **Architecture, build, launch.** Architecture is reviewed by the gates and then the Director. The build is small reviewed pull requests. Production deploys, migrations, spend and publishing each need their own Director approval.

Each stage and every approval (`Q-n`) is recorded in `STATUS.md`, so the next session knows where the product stands. `studio product list`, `studio product status <name>` and `studio doctor` read it.

## The commands

| Command | What it does |
| --- | --- |
| `studio product new <name> [--character C] [--accent A] [--repo owner/name] [--allow-shared-accent] [--dry-run]` | The kickoff above. `--repo` picks the monorepo when several are managed; `--checkout DIR` names a checkout explicitly. |
| `studio product list` | Every product, its stage and where it lives (main checkout or kickoff worktree). |
| `studio product status <name>` | The stage table, the current stage and any problem in `STATUS.md`, including approval refs that are not this product's answered questions. Exits 1 on any problem. |
| `studio product check <name>` | The spec-to-prototype check. Exits 1 on any problem. Uses the worktree you run it from when that worktree has the product. |
| `studio product preview <name> [--port N]` | Runs the check first and refuses when it fails. Then serves, from memory, the prototype exactly as the check read it at `http://127.0.0.1:<port>/` and the design system, as committed on origin's default branch, at `/ds/`. A random free port by default; 4317 and 4318 are refused. Changes made while it runs are not shown: restart it to check and see them. Stop with Ctrl-C. |
| `studio product preview <name> --screenshots DIR` | Instead of serving until stopped, renders every screen and state in light and dark at 1440 and 390 pixels with headless Chrome, writes the PNGs and an `index.md` to DIR, and exits. The set in DIR is replaced only when every shot rendered and nothing was blocked; otherwise the previous set stays. |

## The check

`lib/product-check.js` uses Node built-ins only and never touches the network, so a product repository can copy it and run `checkProduct(loadProduct(root, name))` in its own tests. Its rules are listed in `claude/skills/product-planner/prototype.md`. In short: every id in the spec has a page or a mapping and the reverse; ids are defined once; requirements are shown or explained; both directions of the map agree; every flow step links to the next; no orphan or unreachable pages; no JavaScript of the prototype's own (the only scripts are the design system's `theme-init.js`, `theme-switch.js` and `copy.js`, by exact `src`); only the allowed file types; no comments, frames, embeds, `<base>`, `http-equiv`, `srcdoc`, `ping` or `download`; forms only GET; no absolute, remote, `data:` or cross-project URL in any attribute or stylesheet (the design system only through `/ds/`, checked against `dist/` as committed on origin); every page carries the product's character and accent; `STATUS.md` is well formed and each approval ref is its own question of this product, offering approve, answered approve under the rule of `studio answer get` (a question the Director withdrew is never an approval), and asked with the action its stage needs.

The HTML scanner follows the HTML standard where it decides what is a tag (comment endings, end tags, quoted values), and fails on anything a browser could read in more than one way: comments, CDATA, processing instructions, markup inside `<title>` or `<textarea>`, character references in links, CSS escapes, and in CSS also CR, form feed, other control characters, lone surrogates and a byte order mark after the start (CSS preprocessing turns those into other characters), and a `@charset` other than `"utf-8"` as the first bytes. URL discovery in CSS does not trust the tokenizer: every `url(` and `@import` of the raw text is checked too, even inside a comment or a string, and anything whose string or comment boundaries a browser could read differently fails (a comment or quote inside parentheses, `{ } ;` inside a string, `url(` right after a name character). A check that only looked for bad words could be talked around; this one refuses what it cannot read exactly. The preview's policy and the screenshot browser's containment are further layers, not a replacement.

## Safety

- **Names.** Product names are 2 to 32 lowercase letters, digits and hyphens; reserved names are refused. The name is checked before any git, npm or file operation, and every program runs with an argument list, never through a shell of the studio's.
- **Writes.** Documents are written only inside the new worktree. Every folder on the way is checked to be a real folder, never a symbolic link, and files are created without overwriting.
- **Branches.** `new` only creates a fresh `product/<name>-kickoff` branch from origin's default branch. When a branch of that name already exists, locally or on origin, it refuses: such a branch may hold anyone's code. A re-run is accepted only for this command's own kickoff worktree (same path, same branch).
- **The generator.** `npm run new:product` runs only in a worktree whose commit is origin's default branch and whose files are untouched (no changed, extra or ignored files), so it is always the repository's merged code. Its environment is minimal: `PATH`, `HOME`, `TMPDIR`, the locale, install scripts off, and no user npm config, so no tokens or credentials reach it. Its exit codes are 0 created, 1 refused, 2 usage. On a refusal the new worktree and branch are removed again and its message is shown. Its completion is recorded in the worktree's own git folder (`.git/worktrees/<id>/`, never a tracked file). If it was interrupted, the next `new` resumes it, but only on a still-untouched worktree; otherwise it refuses and removes nothing.
- **Git.** Every git command runs with `core.fsmonitor`, `core.hooksPath` and `core.attributesFile` switched off, without the system config (`GIT_CONFIG_NOSYSTEM`) and without prompts. Its environment is an allowlist: `PATH`, `HOME` and `XDG_CONFIG_HOME` (the user's global config, which is trusted and holds the credential helper an https fetch uses), `TMPDIR`, the locale and `SSH_AUTH_SOCK`; no `GIT_*` variable, proxy variable or `SSL_CERT_*` of the caller reaches git. The checkout's and the worktree's own config is read first (`git config --list -z --show-scope`), and studio refuses, naming the setting, when it holds anything that runs a program or changes where git fetches from: `filter.*`, `core.sshCommand`, `core.askpass`, `core.gitProxy`, any `credential.helper` (a bare name runs `git-credential-<name>` from PATH; the user's global config is trusted), `url.*.insteadOf` or `pushInsteadOf`, `remote.*.uploadpack`, `receivepack`, `proxy` or `vcs`, HTTP proxies and TLS settings (`http.*proxy`, `sslVerify`, `sslCAInfo`, `sslCAPath`, `sslBackend`), `protocol.*`, and includes. The default branch name is validated before use.
- **Preview.** It runs the check first and serves nothing when it fails. 127.0.0.1 only; the `Host` header must be exactly `127.0.0.1:<port>` (stops DNS rebinding); GET and HEAD only; no directory listings, dotfiles or other file types than the prototype's allowed ones (one list, shared with the check); symbolic links are never followed (each folder is checked again right before it is listed). It serves only from memory: every prototype file the check read (images included, read once, never through a link) and the design system's files from origin's commit. A file changed, added or removed after the start makes no difference until the preview is started again; any other path is a 404. Header, request and keep-alive timeouts are short (5 s, 10 s, 2 s), with a connection cap. `/ds/` comes from the design system as committed on origin's default branch, read from git into memory. Every response carries a `Content-Security-Policy` built for its port: `default-src 'none'`, `script-src` naming exactly the three design-system scripts on that origin, `style-src`, `img-src` and `font-src 'self'`, and `connect-src`, `frame-src`, `worker-src`, `manifest-src`, `media-src` and `object-src` `'none'`. It also carries `nosniff`, `no-referrer` and `no-store`.
- **Screenshots.** Chrome runs headless, driven over its DevTools pipe (no debugging port). It gets a throwaway profile and HOME, and a mock keychain (`--use-mock-keychain`, `--password-store=basic`), so macOS never shows a keychain dialog. Downloads are denied (`Browser.setDownloadBehavior`), and the profile's own settings block them too. Every request of every page, frame, popup and worker is intercepted, and only the preview's own `http://127.0.0.1:<port>/` passes. WebRTC may not use UDP. Background networking and component updates are off. Every host name except 127.0.0.1 resolves to nothing, and all other traffic, other loopback ports included, goes to a proxy on a closed port. A request that was blocked while rendering fails the run. A page is rendered after its load event, or once the frame its navigation returned stops loading after that navigation (a page cannot stall the run by aborting its own load). A state shot (`page.html#state`) after its page is a same-document navigation, so it waits for that navigation and two painted frames, not for a load. Shots are rendered into a private folder inside DIR and moved into place, one rename each, only when all of them succeeded, so a failed run keeps the previous set and nothing is written through a symbolic link. The set is listed in `shots.json`: a successful run removes the PNGs the previous `shots.json` listed that are no longer screens (regular files only, never a link), and never touches a file it did not list. Chrome's work folder is removed at the end, on Ctrl-C and on a kill; a run also removes this user's `studio-chrome-*` work folders older than a day left by a run that could not clean up.
- **Harness rules.** The planner's skill (`claude/skills/**`) is part of the harness's own rules: changing it changes how every product is planned, so it is reviewed like the harness code, by the gates and the second reviewer.
