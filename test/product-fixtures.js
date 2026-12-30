// Fixtures for the product kickoff tests: a temporary product monorepo with a bare "origin", and a good
// spec + prototype. Never the real platform checkout; no real people, names or addresses.
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { createHash } from "node:crypto";
import { record } from "../lib/director.js";
import { requestApproval } from "../lib/approvals.js";
import "../lib/product.js"; // registers the gates' provenance providers
import { ensureProductDir, productDir, writePrivate, writeStatus } from "../lib/research-state.js";
import { dirname, join } from "node:path";

const GIT_ENV = { ...process.env, GIT_AUTHOR_NAME: "Test", GIT_AUTHOR_EMAIL: "test@example.com", GIT_COMMITTER_NAME: "Test", GIT_COMMITTER_EMAIL: "test@example.com", GIT_CONFIG_NOSYSTEM: "1" };
// Each fixture's "github.com" URL is rewritten to its own bare repository by a global config file of its own
// (studio refuses URL rewrites in a checkout's local config). g() picks the file by the folder it runs in.
const GLOBALS = new Map(); // fixture root -> its global git config file
const globalFor = (dir) => {
  for (const [root, file] of GLOBALS) if (dir === root || dir.startsWith(`${root}/`)) return file;
  return process.env.GIT_CONFIG_GLOBAL ?? "/dev/null";
};
export const g = (dir, ...args) => execFileSync("git", ["-C", dir, ...args], { encoding: "utf8", env: { ...GIT_ENV, GIT_CONFIG_GLOBAL: globalFor(dir) }, stdio: ["ignore", "pipe", "pipe"] }).trim();
/**
 * use(m): in-process studio code runs git with an allowlisted environment (no GIT_* of the caller), so its global
 * config is $HOME/.gitconfig: point HOME (and XDG_CONFIG_HOME) at this fixture.
 */
export const use = (m) => {
  process.env.HOME = m.root;
  process.env.XDG_CONFIG_HOME = join(m.root, ".config");
  return m;
};

export function write(root, files) {
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(dirname(join(root, rel)), { recursive: true });
    writeFileSync(join(root, rel), text);
  }
}

export const MANIFEST = {
  schemaVersion: 1,
  root: {
    attributes: {
      "data-character": { values: ["crisp", "soft", "editorial"] },
      "data-accent": { values: ["ember", "blue", "violet", "teal", "green", "pink", "amber", "graphite"] },
    },
    assignments: [
      { id: "console", product: "Console", character: "crisp", accent: "graphite" },
      { id: "reminders", product: "Reminders", character: "crisp", accent: "blue" },
      { id: "meals", product: "Meals", character: "soft", accent: "ember" },
    ],
  },
};

export const DIST = ["design-system.css", "theme-init.js", "theme-switch.js", "fonts-inter.css", "fonts/inter-latin.woff2", "masks/chevron.svg"];

/**
 * monorepo({ packageJson }) -> { root, checkouts, dir, bare, env, commit(files), validate(at) }. When the files hold
 * pantry's brief, env.STUDIO_STATE_DIR is set and holds Q-1, pantry's Validation go (approveValidation); validate()
 * sets it up later for files written afterwards.
 * A checkout of "acme/platform" at <root>/checkouts/platform whose origin URL is the GitHub form, rewritten to
 * a local bare repository so fetch works offline.
 */
export function monorepo({ packageJson = { name: "fixture", private: true, scripts: { test: "true" } }, extra = {} } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "studio-product-")));
  const checkouts = join(root, "checkouts");
  const dir = join(checkouts, "platform");
  const bare = join(root, "origin.git");
  const gitconfig = join(root, ".gitconfig");
  writeFileSync(gitconfig, `[url "${bare}"]\n\tinsteadOf = https://github.com/acme/platform.git\n[user]\n\tname = Test\n\temail = test@example.com\n`);
  GLOBALS.set(root, gitconfig);
  mkdirSync(dir, { recursive: true });
  execFileSync("git", ["init", "--quiet", "--bare", "--initial-branch=main", bare], { env: GIT_ENV });
  g(dir, "init", "--quiet", "--initial-branch=main");
  const files = {
    "package.json": `${JSON.stringify(packageJson, null, 2)}\n`,
    "packages/design-system/components.manifest.json": JSON.stringify(MANIFEST),
    "docs/products/reminders/README.md": "# Reminders\n",
    ...Object.fromEntries(DIST.map((f) => [`packages/design-system/dist/${f}`, `/* ${f} */\n`])),
    ...extra,
  };
  write(dir, files);
  g(dir, "add", "-A");
  g(dir, "commit", "--quiet", "-m", "init");
  g(dir, "config", "remote.origin.url", "https://github.com/acme/platform.git");
  g(dir, "config", "remote.origin.fetch", "+refs/heads/*:refs/remotes/origin/*");
  g(dir, "push", "--quiet", "origin", "main");
  g(dir, "fetch", "--quiet", "origin");
  g(dir, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
  g(dir, "branch", "--quiet", "--set-upstream-to=origin/main", "main");
  // A question store. When the files hold pantry's brief, Q-1 is its real Validation approval (the default STATUS()
  // names it): the research document and a done run in the state folder, the fingerprinted request, the go.
  const state = join(root, "fixture-state");
  mkdirSync(state, { mode: 0o700 });
  const withState = files["docs/products/pantry/brief.md"] !== undefined;
  if (withState) approveValidation(state, dir, "pantry");
  const env = { PATH: process.env.PATH, HOME: root, STUDIO_REPOS: "acme/platform", STUDIO_CHECKOUTS_DIR: checkouts, GIT_CONFIG_GLOBAL: gitconfig, GIT_CONFIG_NOSYSTEM: "1", ...(withState ? { STUDIO_STATE_DIR: state } : {}) };
  const commit = (more, message = "change") => {
    write(dir, more);
    g(dir, "add", "-A");
    g(dir, "commit", "--quiet", "-m", message);
    g(dir, "push", "--quiet", "origin", "main");
  };
  // validate(at): pantry's real Validation go in this store, for the brief at the working copy AT (committed there
  // first when it is not yet); in a fresh store it is Q-1, the ref the default STATUS() names.
  const validate = (at = dir, name = "pantry") => {
    env.STUDIO_STATE_DIR = state;
    return approveValidation(state, at, name, { commitBrief: true });
  };
  return use({ root, checkouts, dir, bare, env, commit, validate });
}

export const STATUS = (name, { character = "crisp", accent = "violet", stages } = {}) => `# ${name}: status

| Field | Value |
| --- | --- |
| Product | ${name} |
| Character | ${character} |
| Accent | ${accent} |
| Branch | product/${name}-kickoff |

| Stage | State | Date | Director approval |
| --- | --- | --- | --- |
${(stages ?? [["Brief", "done", "2026-12-20", ""], ["Validation", "approved", "2026-12-20", "Q-1"], ["Spec and prototype", "in progress", "2026-12-21", ""], ["Architecture", "not started", "", ""], ["Build", "not started", "", ""], ["Launch", "not started", "", ""]]).map((r) => `| ${r.join(" | ")} |`).join("\n")}
`;

export const SPEC = `# Pantry: specification

Example, not a definition: \`S-09\`.

\`\`\`text
### S-07 Example in a code block
\`\`\`

<!-- R-08 in a comment -->

## Screens

### S-01 Shelf
### S-02 Item

## Flows

### F-01 Check an item
S-01, then S-02.

## Requirements

- R-01: The shelf lists items, soonest expiry first.
- R-02: An empty shelf says how to add the first item.
- **R-03**: Expiry reminders are sent once per item.
`;

const head = (title, { character = "crisp", accent = "violet" } = {}) => `<!doctype html>
<html lang="en" data-character="${character}" data-accent="${accent}">
<head>
<meta charset="utf-8">
<title>${title}</title>
<script src="/ds/theme-init.js"></script>
<link rel="stylesheet" href="/ds/design-system.css">
<link rel="stylesheet" href="prototype.css">
</head>
<body>`;

export const PAGES = {
  "index.html": `${head("Pantry")}<a class="ob-link" href="s-01.html">Open the shelf</a></body></html>`,
  "s-01.html": `${head("S-01 Shelf")}<main><a href="s-02.html?item=rice">Rice</a> <a href="s-01-empty.html">Empty shelf</a> <a href="#list">Skip</a><ul id="list"></ul><svg class="ob-icon" aria-hidden="true"><use href="/ds/masks/chevron.svg"/></svg></main></body></html>`,
  "s-01-empty.html": `${head("S-01 Shelf, empty")}<p>Nothing here yet. <a href="index.html">Back</a></p></body></html>`,
  "s-02.html": `${head("S-02 Item")}<p>Rice, best before 2027-02-01.</p><form method="get" action="s-01.html"><button class="ob-button">Back</button></form><div id="error" role="alert">Could not save.</div></body></html>`,
  "prototype.css": "@layer product {\n  .pantry-shelf { gap: var(--ob-space-2); }\n}\n",
};

export const MAP = {
  product: "pantry",
  screens: {
    "S-01": { page: "s-01.html", states: { empty: "s-01-empty.html" }, requirements: ["R-01", "R-02"] },
    "S-02": { page: "s-02.html", states: { error: "s-02.html#error" }, requirements: ["R-01"] },
  },
  flows: { "F-01": ["S-01", "S-02"] },
  requirements: {
    "R-01": { shownBy: ["S-01", "S-02"] },
    "R-02": { shownBy: ["S-01:empty"] },
    "R-03": { notShown: "Sending happens on the server; there is nothing to click." },
  },
};

/** goodInput(): checkProduct input for a passing product named pantry. */
export function goodInput(over = {}) {
  const files = new Map(Object.entries(PAGES));
  return {
    name: "pantry",
    spec: SPEC,
    map: JSON.stringify(MAP),
    status: { product: "pantry", character: "crisp", accent: "violet" },
    files,
    symlinks: [],
    designSystemFiles: new Set(DIST),
    loadProblems: [],
    ...over,
  };
}

/** productFiles(name): the files of a good product on disk, relative to the repository root. */
export const BRIEF_TEXT = (name) => `# ${name}: brief\n\nFamilies waste food because nobody knows what is in the fridge.\n`;

/**
 * approveValidation(state, root, name) -> ref: a real Validation approval in the question store STATE for the brief
 * committed at ROOT's HEAD: a research document and a done run in the state folder, studio product approval request
 * (the harness's binding), then the Director's go. In a fresh store it is Q-1. commitBrief: commit the brief at
 * ROOT first when it differs from HEAD.
 */
export function approveValidation(state, root, name = "pantry", { commitBrief = false } = {}) {
  if (commitBrief) {
    const rel = `docs/products/${name}/brief.md`;
    g(root, "add", "--", rel);
    if (g(root, "diff", "--cached", "--name-only", "--", rel)) g(root, "commit", "--quiet", "-m", "brief", "--", rel);
  }
  const doc = `# ${name}: validation research\n\nA fixture document.\n`;
  ensureProductDir(state, name);
  writePrivate(join(productDir(state, name), "validation.md"), doc);
  const finishedAt = new Date(Date.now() - 60_000).toISOString();
  // The run analysed the brief committed at HEAD (as the research reads it: the blob's text).
  const brief = execFileSync("git", ["-C", root, "cat-file", "blob", `HEAD:docs/products/${name}/brief.md`], { encoding: "utf8", env: { ...GIT_ENV, GIT_CONFIG_GLOBAL: globalFor(root) } });
  writeStatus(state, name, { state: "done", runId: "0123456789abcdef", by: "director", startedAt: finishedAt, finishedAt, recommendation: "go", docSha: createHash("sha256").update(doc).digest("hex"), briefSha: createHash("sha256").update(brief).digest("hex"), searches: 1, fetches: 1 });
  const r = requestApproval({ stateDir: state, root, name, gate: "validation", summary: `Validation for ${name}` });
  record(state, { ref: r.question.ref, answer: "go", source: "cli", by: "cli:test" });
  return r.question.ref;
}

export function productFiles(name = "pantry", look = {}) {
  const files = { [`docs/products/${name}/brief.md`]: BRIEF_TEXT(name), [`docs/products/${name}/spec.md`]: SPEC, [`docs/products/${name}/STATUS.md`]: STATUS(name, look) };
  for (const [f, t] of Object.entries(PAGES)) files[`products/${name}/prototype/${f}`] = t;
  files[`products/${name}/prototype/map.json`] = JSON.stringify({ ...MAP, product: name });
  return files;
}
