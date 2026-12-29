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

5. **Architecture, build, launch.** Architecture is reviewed by the gates and then the Director. The build is small reviewed pull requests. Production deploys, migrations, spend and publishing each need their own Director approval.

Each stage and every approval (`Q-n`) is recorded in `STATUS.md`, so the next session knows where the product stands. `studio product list`, `studio product status <name>` and `studio doctor` read it.

## The commands

| Command | What it does |
| --- | --- |
| `studio product new <name> [--character C] [--accent A] [--repo owner/name] [--allow-shared-accent] [--dry-run]` | The kickoff above. `--repo` picks the monorepo when several are managed; `--checkout DIR` names a checkout explicitly. |
| `studio product list` | Every product, its stage and where it lives (main checkout or kickoff worktree). |
| `studio product status <name>` | The stage table, the current stage and any problem in `STATUS.md`. Exits 1 when it is malformed. |
| `studio product check <name>` | The spec-to-prototype check. Exits 1 on any problem. Uses the worktree you run it from when that worktree has the product. |
| `studio product preview <name> [--port N]` | Serves the prototype at `http://127.0.0.1:<port>/` and the design system at `/ds/`. A random free port by default; 4317 and 4318 are refused. Stop with Ctrl-C. |
| `studio product preview <name> --screenshots DIR` | Instead of serving until stopped, renders every screen and state in light and dark at 1440 and 390 pixels with headless Chrome, writes the PNGs and an `index.md` to DIR, and exits. |

## The check

`lib/product-check.js` uses Node built-ins only and never touches the network, so a product repository can copy it and run `checkProduct(loadProduct(root, name))` in its own tests. Its rules are listed in `claude/skills/product-planner/prototype.md`. In short: every id in the spec has a page or a mapping and the reverse; ids are defined once; requirements are shown or explained; both directions of the map agree; every flow step links to the next; no orphan or unreachable pages; no inline scripts or styles; no remote, `data:` or cross-project URLs (the design system only through `/ds/`); every page carries the product's character and accent; `STATUS.md` is well formed.

## Safety

- **Names.** Product names are 2 to 32 lowercase letters, digits and hyphens; reserved names are refused. The name is checked before any git, npm or file operation, and every program runs with an argument list, never through a shell of the studio's.
- **Writes.** Documents are written only inside the new worktree. Every folder on the way is checked to be a real folder, never a symbolic link, and files are created without overwriting.
- **The generator.** `npm run new:product` is the product repository's own merged code (the worktree is a fresh checkout of the default branch), so it runs with your rights like any other script in that repository; pre and post scripts are off. Its exit codes are 0 created, 1 refused, 2 usage. On a refusal the new worktree and branch are removed again and its message is shown.
- **Preview.** 127.0.0.1 only; the `Host` header must name the server (stops DNS rebinding); GET and HEAD only; no directory listings, dotfiles or unknown file types; symbolic links are never followed; every response carries `Content-Security-Policy: default-src 'self'; connect-src 'none'; …`, `nosniff`, `no-referrer` and `no-store`.
- **Screenshots.** Chrome runs headless with a fresh temporary profile and no background networking; every host name except 127.0.0.1 resolves to nothing and every other request (IP addresses included) goes to a proxy on a closed loopback port, so a page cannot load remote content even if the policy were missing. Files are written into DIR without following symbolic links.
