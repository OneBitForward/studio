// studio product: start and track a product in the product monorepo, through the planner's stages.
//
//   new <name> [--character C] [--accent A] [--repo owner/name] [--checkout DIR] [--allow-shared-accent] [--dry-run]
//   list | status <name> | check <name> | preview <name> [--port N] [--screenshots DIR]
//   doctor-line                     (for studio doctor: one tab-separated line, read-only, no network)
//
// Node built-ins only. Git and npm run through execFile with argument arrays (never a shell of ours).
// `new` never commits or pushes and never changes the main checkout's branch: it adds a git worktree on a
// new branch under <checkout>/.claude/worktrees/ and writes the kickoff documents there.
//
// Where the checkout is: a managed repository owner/name (STUDIO_REPOS) is expected at
// <folder that holds the studio checkout>/<name>, or STUDIO_CHECKOUTS_DIR/<name> when that is set, or the
// folder given with --checkout. Its origin must be github.com/owner/name.
import { execFile, execFileSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { parseRepoList, isValidRepo } from "./repos.js";
import { NAME_RE, UNDECIDED, checkProduct, formatProblems, loadProduct, parseMap, parseStatus, safeDir, shown } from "./product-check.js";
import { findChrome, startPreview, screenshots, parsePort, realDir } from "./product-preview.js";

const HERE = dirname(fileURLToPath(import.meta.url));
export const HARNESS_ROOT = resolve(HERE, "..");
export const TEMPLATES = join(HARNESS_ROOT, "templates", "product");
export const DOCS = ["brief.md", "spec.md", "STATUS.md"];
export const RESERVED = new Set([
  "admin", "api", "app", "apps", "assets", "build", "check", "common", "console", "core", "design-system", "dist", "docs",
  "feedback", "harness", "help", "lib", "list", "new", "node-modules", "packages", "platform", "preview", "products",
  "public", "shared", "static", "status", "studio", "test", "tests", "tmp", "www",
]);
const ACCENT_RE = /^[a-z]{1,20}$/;
const GIT_ENV = { GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0" };

export class UsageError extends Error {}
export class Refusal extends Error {}

// ---------- validation ----------

/** validateName(name) -> null when fine, otherwise the reason. */
export function validateName(name) {
  if (typeof name !== "string" || !NAME_RE.test(name)) return "a product name is 2 to 32 characters: lowercase letters, digits and hyphens, starting and ending with a letter or digit";
  if (name.includes("--")) return "a product name has no double hyphens";
  if (RESERVED.has(name)) return `"${name}" is reserved`;
  return null;
}

/** shellQuote(s): one single-quoted word for a POSIX shell. */
export const shellQuote = (s) => `'${String(s).replaceAll("'", "'\\''")}'`;

export function parseArgs(argv, spec) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--")) {
      const key = a.slice(2);
      if (!Object.hasOwn(spec, key)) throw new UsageError(`unknown option ${shown(a, 40)}`);
      if (spec[key] === "flag") out[key] = true;
      else {
        if (i + 1 >= argv.length || argv[i + 1].startsWith("--")) throw new UsageError(`${a} needs a value`);
        if (Object.hasOwn(out, key)) throw new UsageError(`${a} given twice`);
        out[key] = argv[++i];
      }
    } else out._.push(a);
  }
  return out;
}

// ---------- git ----------

export function git(dir, args, { timeout = 30_000 } = {}) {
  return execFileSync("git", ["-C", dir, ...args], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, ...GIT_ENV }, timeout }).trim();
}
const gitOk = (dir, args) => {
  try {
    return git(dir, args);
  } catch {
    return null;
  }
};

/** originRepo(url) -> "owner/name" for a github.com https or ssh URL, else null. */
export function originRepo(url) {
  const m = /^(?:https:\/\/github\.com\/|git@github\.com:|ssh:\/\/git@github\.com\/)([A-Za-z0-9-]+\/[A-Za-z0-9_.-]+?)(?:\.git)?\/?$/.exec(String(url ?? ""));
  return m && isValidRepo(m[1]) ? m[1] : null;
}

/** checkoutsDir(env, harnessRoot): where product checkouts live. */
export function checkoutsDir(env = process.env, harnessRoot = HARNESS_ROOT) {
  if (env.STUDIO_CHECKOUTS_DIR) {
    if (!isAbsolute(env.STUDIO_CHECKOUTS_DIR)) throw new Refusal("STUDIO_CHECKOUTS_DIR must be an absolute path");
    return env.STUDIO_CHECKOUTS_DIR;
  }
  // From a worktree of the studio repo, the main checkout is the parent of the shared .git folder.
  const common = gitOk(harnessRoot, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
  const main = common && basename(common) === ".git" ? dirname(common) : harnessRoot;
  return dirname(main);
}

const isMonorepo = (dir) => existsSync(join(dir, "packages", "design-system", "components.manifest.json"));

/**
 * locateCheckout({ repos, repo, checkout, env }) -> { repo, dir }
 * Refuses with an exact fix when the checkout is missing, is not this repository, or is ambiguous.
 */
export function locateCheckout({ repos, repo, checkout, env = process.env, harnessRoot = HARNESS_ROOT }) {
  const { repos: managed } = parseRepoList(repos);
  if (repo !== undefined && !isValidRepo(repo)) throw new UsageError("--repo must be owner/name");
  if (repo !== undefined && !managed.includes(repo)) throw new Refusal(`${repo} is not a managed repository. Add it first: studio repo add ${repo}`);
  if (!managed.length) throw new Refusal("no managed repositories. Add the product monorepo first: studio repo add owner/name");
  let dir;
  let chosen = repo;
  if (checkout !== undefined) {
    if (!isAbsolute(checkout)) throw new UsageError("--checkout needs an absolute path");
    dir = checkout;
  } else {
    const base = checkoutsDir(env, harnessRoot);
    if (!chosen) {
      const found = managed.filter((r) => isMonorepo(join(base, r.split("/")[1])));
      if (found.length > 1) throw new Refusal(`several product monorepo checkouts: ${found.join(", ")}. Pick one with --repo owner/name`);
      if (!found.length) {
        const where = managed.map((r) => `${join(base, r.split("/")[1])} (${r})`).join(", ");
        throw new Refusal(`no product monorepo checkout found. Looked for: ${where}. Clone it with: gh repo clone owner/name ${join(base, "<name>")} (or set STUDIO_CHECKOUTS_DIR, or pass --checkout DIR)`);
      }
      chosen = found[0];
    }
    dir = join(base, chosen.split("/")[1]);
  }
  const st = lstatSync(dir, { throwIfNoEntry: false });
  if (!st) throw new Refusal(`the checkout ${dir} does not exist. Clone it with: gh repo clone ${chosen ?? "owner/name"} ${shellQuote(dir)}`);
  if (st.isSymbolicLink() || !st.isDirectory()) throw new Refusal(`${dir} must be a real folder (not a symbolic link)`);
  const top = gitOk(dir, ["rev-parse", "--show-toplevel"]);
  if (!top || realpathSync(top) !== realpathSync(dir)) throw new Refusal(`${dir} is not the top of a git checkout. Clone it with: gh repo clone ${chosen ?? "owner/name"} ${shellQuote(dir)}`);
  const common = gitOk(dir, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
  if (!common || realpathSync(common) !== realpathSync(join(dir, ".git"))) throw new Refusal(`${dir} is a worktree; point at the main checkout of the repository instead`);
  const origin = originRepo(gitOk(dir, ["config", "--get", "remote.origin.url"]));
  if (!origin) throw new Refusal(`${dir} has no GitHub origin. Set it: git -C ${shellQuote(dir)} remote set-url origin https://github.com/OWNER/NAME.git`);
  if (chosen && origin.toLowerCase() !== chosen.toLowerCase()) throw new Refusal(`${dir} is a checkout of ${origin}, not ${chosen}`);
  if (!managed.some((r) => r.toLowerCase() === origin.toLowerCase())) throw new Refusal(`${origin} (the origin of ${dir}) is not a managed repository. Add it first: studio repo add ${origin}`);
  if (!isMonorepo(dir)) throw new Refusal(`${dir} has no packages/design-system/components.manifest.json; it is not the product monorepo`);
  return { repo: origin, dir: realpathSync(dir) };
}

export function defaultBranch(dir) {
  const head = gitOk(dir, ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"]);
  if (head && head.startsWith("origin/")) return head.slice(7);
  for (const b of ["main", "master"]) if (gitOk(dir, ["rev-parse", "--verify", "--quiet", `refs/remotes/origin/${b}`])) return b;
  throw new Refusal(`cannot tell the default branch of ${dir}. Run: git -C ${shellQuote(dir)} remote set-head origin --auto`);
}

/** assertReady(dir, { fetch }): clean default branch, up to date with origin. Returns the branch. */
export function assertReady(dir, { fetch = true } = {}) {
  const branch = defaultBranch(dir);
  const q = shellQuote(dir);
  const current = gitOk(dir, ["rev-parse", "--abbrev-ref", "HEAD"]);
  if (current !== branch) throw new Refusal(`${dir} is on ${current ?? "no branch"}, not ${branch}. Run: git -C ${q} switch ${branch}`);
  const dirty = gitOk(dir, ["status", "--porcelain", "--untracked-files=no"]);
  if (dirty === null || dirty !== "") throw new Refusal(`${dir} has local changes. Commit or stash them first (git -C ${q} status)`);
  if (fetch) {
    try {
      git(dir, ["fetch", "--quiet", "--no-tags", "origin", branch], { timeout: 60_000 });
    } catch {
      throw new Refusal(`could not fetch origin for ${dir}. Check the network and GitHub login, then run: git -C ${q} fetch origin`);
    }
  }
  const local = gitOk(dir, ["rev-parse", "HEAD"]);
  const remote = gitOk(dir, ["rev-parse", `refs/remotes/origin/${branch}`]);
  if (!remote) throw new Refusal(`origin/${branch} is unknown in ${dir}. Run: git -C ${q} fetch origin`);
  if (local !== remote) {
    const behind = gitOk(dir, ["merge-base", "--is-ancestor", "HEAD", `refs/remotes/origin/${branch}`]) !== null;
    if (behind) throw new Refusal(`${dir} is behind origin/${branch}. Run: git -C ${q} pull --ff-only`);
    throw new Refusal(`${dir} has commits that are not on origin/${branch}. Push them through a pull request, or reset ${branch} to origin/${branch}`);
  }
  return branch;
}

/** kickoffWorktrees(dir) -> Map(name -> { path, branch }) for branches product/<name>-kickoff. */
export function kickoffWorktrees(dir) {
  const out = new Map();
  const text = gitOk(dir, ["worktree", "list", "--porcelain"]) ?? "";
  for (const block of text.split("\n\n")) {
    const path = /^worktree (.+)$/m.exec(block)?.[1];
    const branch = /^branch refs\/heads\/(product\/([a-z0-9-]+)-kickoff)$/m.exec(block);
    if (path && branch && !validateName(branch[2])) out.set(branch[2], { path, branch: branch[1] });
  }
  return out;
}

export const worktreePath = (dir, name) => join(dir, ".claude", "worktrees", `product-${name}`);
export const branchName = (name) => `product/${name}-kickoff`;

// ---------- design system ----------

/** designSystem(dir) -> { characters, accents, assignments: [{id, accent, character}] } from the manifest. */
export function designSystem(dir) {
  const file = join(dir, "packages", "design-system", "components.manifest.json");
  let m;
  try {
    m = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    throw new Refusal(`cannot read the design system manifest (${file})`);
  }
  const attrs = m?.root?.attributes ?? {};
  const words = (v) => (Array.isArray(v) ? v.filter((x) => typeof x === "string" && ACCENT_RE.test(x)) : []);
  const characters = words(attrs["data-character"]?.values);
  const accents = words(attrs["data-accent"]?.values);
  if (!characters.length || !accents.length) throw new Refusal(`the design system manifest lists no characters or accents (${file})`);
  const assignments = (Array.isArray(m.root.assignments) ? m.root.assignments : []).filter((a) => a && typeof a.id === "string" && typeof a.accent === "string");
  return { characters, accents, assignments };
}

/** productStatuses(dir, worktrees) -> Map(name -> { where, root, status|null, error }) */
export function productStatuses(dir, worktrees = kickoffWorktrees(dir)) {
  const out = new Map();
  const add = (name, root, where, branch) => {
    const file = join(root, "docs", "products", name, "STATUS.md");
    const st = safeDir(root, `docs/products/${name}`) ? lstatSync(file, { throwIfNoEntry: false }) : null;
    let status = null;
    if (st && st.isFile() && st.size <= 64 * 1024) status = parseStatus(readFileSync(file, "utf8"), name);
    out.set(name, { name, root, where, branch, status, hasStatus: Boolean(st && st.isFile()) });
  };
  if (safeDir(dir, "docs/products")) {
    for (const e of readdirSync(join(dir, "docs", "products"), { withFileTypes: true })) {
      if (e.isDirectory() && !validateName(e.name)) add(e.name, dir, "main checkout", null);
    }
  }
  for (const [name, wt] of worktrees) if (realDir(wt.path)) add(name, wt.path, wt.path, wt.branch);
  return out;
}

/** accentOwners(ds, statuses, name) -> Map(accent -> [owner]) for every product other than name. */
export function accentOwners(ds, statuses, name) {
  const owners = new Map();
  const add = (accent, who) => {
    if (!owners.has(accent)) owners.set(accent, []);
    if (!owners.get(accent).includes(who)) owners.get(accent).push(who);
  };
  for (const a of ds.assignments) if (a.id !== name) add(a.accent, `${a.product ?? a.id} (design system)`);
  for (const [n, p] of statuses) {
    const accent = p.status?.fields?.accent;
    if (n !== name && accent && accent !== UNDECIDED) add(accent, n);
  }
  return owners;
}

/** chooseLook({ ds, name, character, accent, owners, allowShared }) -> { character, accent, notes } */
export function chooseLook({ ds, name, character, accent, owners, allowShared = false }) {
  const notes = [];
  const own = ds.assignments.find((a) => a.id === name);
  let c = character ?? own?.character ?? UNDECIDED;
  let a = accent ?? own?.accent ?? UNDECIDED;
  if (character !== undefined && !ds.characters.includes(character)) throw new UsageError(`--character must be one of: ${ds.characters.join(", ")}`);
  if (accent !== undefined && !(ACCENT_RE.test(accent) && ds.accents.includes(accent))) throw new UsageError(`--accent must be one of the design system's accents: ${ds.accents.join(", ")}`);
  if (own && character === undefined) notes.push(`character ${c} from the design system's assignment for ${name}`);
  if (own && accent === undefined) notes.push(`accent ${a} from the design system's assignment for ${name}`);
  if (a !== UNDECIDED && owners.has(a)) {
    if (!allowShared) {
      const free = ds.accents.filter((x) => !owners.has(x));
      throw new Refusal(`accent ${a} is already used by ${owners.get(a).join(", ")}. One accent per product: pick another (${free.length ? `free: ${free.join(", ")}` : "none are free"}), or pass --allow-shared-accent after the Director agreed`);
    }
    notes.push(`accent ${a} is shared with ${owners.get(a).join(", ")} (--allow-shared-accent)`);
  }
  if (c === UNDECIDED || a === UNDECIDED) notes.push("character or accent is undecided: the planner asks the Director with the brief questions and records it in STATUS.md");
  return { character: c, accent: a, notes };
}

// ---------- documents ----------

export const titleOf = (name) => name.split("-").map((w) => w[0].toUpperCase() + w.slice(1)).join(" ");

export function today(now = new Date()) {
  const p = (n) => String(n).padStart(2, "0");
  return `${now.getFullYear()}-${p(now.getMonth() + 1)}-${p(now.getDate())}`;
}

/** render(template, values): replace {{key}} for known keys only. */
export function render(template, values) {
  return template.replace(/\{\{([a-z]+)\}\}/g, (all, k) => (Object.hasOwn(values, k) ? values[k] : all));
}

/**
 * ensureDir(root, rel): create each missing folder below root; refuse when any component is a symbolic link
 * or not a folder, so nothing is ever written outside root.
 */
export function ensureDir(root, rel) {
  let p = root;
  for (const seg of rel.split("/").filter(Boolean)) {
    p = join(p, seg);
    let st = lstatSync(p, { throwIfNoEntry: false });
    if (!st) {
      mkdirSync(p, { mode: 0o755 });
      st = lstatSync(p);
    }
    if (st.isSymbolicLink() || !st.isDirectory()) throw new Refusal(`${relative(root, p)} in the worktree is not a plain folder (symbolic link or file); refusing to write through it`);
  }
  const real = realpathSync(p);
  const realRoot = realpathSync(root);
  if (real !== realRoot && !real.startsWith(realRoot + sep)) throw new Refusal(`${rel} resolves outside the worktree`);
  return p;
}

/** writeDocs(root, name, values) -> [{ file, result: "created"|"kept" }]. Never overwrites. */
export function writeDocs(root, name, values, templates = TEMPLATES) {
  const rel = `docs/products/${name}`;
  const dir = ensureDir(root, rel);
  const results = [];
  for (const doc of DOCS) {
    const file = join(dir, doc);
    const st = lstatSync(file, { throwIfNoEntry: false });
    if (st && st.isSymbolicLink()) throw new Refusal(`${rel}/${doc} is a symbolic link; refusing to write through it`);
    if (st) {
      results.push({ file: `${rel}/${doc}`, result: "kept" });
      continue;
    }
    writeFileSync(file, render(readFileSync(join(templates, doc), "utf8"), values), { flag: "wx", mode: 0o644 });
    results.push({ file: `${rel}/${doc}`, result: "created" });
  }
  return results;
}

/** generatorScript(root) -> true when package.json has scripts["new:product"]. */
export function hasGenerator(root) {
  const file = join(root, "package.json");
  const st = lstatSync(file, { throwIfNoEntry: false });
  if (!st || !st.isFile() || st.size > 1024 * 1024) return false;
  try {
    const pkg = JSON.parse(readFileSync(file, "utf8"));
    return typeof pkg?.scripts?.["new:product"] === "string";
  } catch {
    return false;
  }
}

/**
 * runGenerator(root, name): `npm run new:product -- <name>` in the worktree, with install and pre/post
 * scripts off. Contract (platform monorepo): exit 0 created, 1 refused (for example the name), 2 usage; its
 * own message explains why. The name check here is only the cheap safety pre-check (validateName), so the
 * generator stays the authority on product names.
 * Trust: the script is the product repository's own merged code (the worktree is a fresh checkout of
 * origin's default branch), so it runs with the user's rights like any other repository script.
 */
export function runGenerator(root, name, { npm = "npm", timeout = 120_000 } = {}) {
  return new Promise((done) => {
    execFile(npm, ["run", "--ignore-scripts", "new:product", "--", name], { cwd: root, timeout, maxBuffer: 4 * 1024 * 1024, env: { ...process.env, npm_config_ignore_scripts: "true" } }, (err, stdout, stderr) => {
      const code = !err ? 0 : Number.isInteger(err.code) ? err.code : null;
      done({ ok: !err, code, output: `${stdout}${stderr}`.trim() });
    });
  });
}

export const nextStep = (wt, name) => `cd ${shellQuote(wt)} && claude ${shellQuote(`/product-planner ${name}`)}`;

// ---------- commands ----------

async function cmdNew(args, ctx) {
  const o = parseArgs(args, { character: "value", accent: "value", repo: "value", checkout: "value", "allow-shared-accent": "flag", "dry-run": "flag" });
  if (o._.length !== 1) throw new UsageError("usage: studio product new <name> [--character crisp|soft|editorial] [--accent ACCENT] [--repo owner/name] [--dry-run]");
  const name = o._[0];
  const bad = validateName(name);
  if (bad) throw new UsageError(`invalid product name: ${bad}`);
  if (o.accent !== undefined && !ACCENT_RE.test(o.accent)) throw new UsageError("--accent must be one lowercase word");
  if (o.character !== undefined && !ACCENT_RE.test(o.character)) throw new UsageError("--character must be one lowercase word");
  const dry = Boolean(o["dry-run"]);
  const { out } = ctx;
  const co = locateCheckout({ repos: ctx.env.STUDIO_REPOS, repo: o.repo, checkout: o.checkout, env: ctx.env });
  const wts = kickoffWorktrees(co.dir);
  const wtPath = worktreePath(co.dir, name);
  const branch = branchName(name);

  // Re-run: report the state and add only what is missing.
  if (wts.has(name)) {
    const wt = wts.get(name);
    out(`exists  worktree ${wt.path} on ${wt.branch}`);
    const statuses = productStatuses(co.dir, wts);
    const st = statuses.get(name)?.status;
    if (st) out(`stage   ${st.current}${st.ok ? "" : " (STATUS.md has problems: studio product status " + name + ")"}`);
    if (!dry) {
      const vals = { name, title: titleOf(name), date: today(ctx.now?.()), character: st?.fields?.character ?? UNDECIDED, accent: st?.fields?.accent ?? UNDECIDED, branch: wt.branch };
      for (const r of writeDocs(wt.path, name, vals, ctx.templates)) out(`${r.result === "created" ? "create " : "kept   "} ${r.file}`);
    }
    out("");
    out("Next: continue with the planner in that worktree:");
    out(`  ${nextStep(wt.path, name)}`);
    return 0;
  }
  const branchDefault = assertReady(co.dir, { fetch: !dry });
  // The documents go into docs/products/<name>: every folder on the way must be a real folder (a committed
  // symbolic link could point anywhere). The worktree has the same commit, so checking here is enough.
  for (const rel of ["docs", "docs/products", "products"]) {
    const st = lstatSync(join(co.dir, rel), { throwIfNoEntry: false });
    if (st && (st.isSymbolicLink() || !st.isDirectory())) throw new Refusal(`${rel} in ${co.repo} is not a plain folder (symbolic link or file); refusing to write through it`);
  }
  for (const rel of [`docs/products/${name}`, `products/${name}`]) {
    if (lstatSync(join(co.dir, rel), { throwIfNoEntry: false })) throw new Refusal(`${rel} already exists in ${co.repo}: the product exists. See: studio product status ${name}`);
  }
  if (lstatSync(wtPath, { throwIfNoEntry: false })) throw new Refusal(`${wtPath} already exists but is not the kickoff worktree. Move it away, or run: git -C ${shellQuote(co.dir)} worktree prune`);
  const branchExists = gitOk(co.dir, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`]) !== null;
  const ds = designSystem(co.dir);
  const statuses = productStatuses(co.dir, wts);
  const look = chooseLook({ ds, name, character: o.character, accent: o.accent, owners: accentOwners(ds, statuses, name), allowShared: Boolean(o["allow-shared-accent"]) });
  const vals = { name, title: titleOf(name), date: today(ctx.now?.()), character: look.character, accent: look.accent, branch };
  out(`product ${name} in ${co.repo} (${co.dir})`);
  for (const n of look.notes) out(`note    ${n}`);
  if (dry) {
    out(`[dry-run] git worktree add ${branchExists ? "" : `-b ${branch} `}${wtPath} ${branchExists ? branch : `origin/${branchDefault}`}`);
    out("[dry-run] npm run new:product, when the repository has that script");
    for (const d of DOCS) out(`[dry-run] create docs/products/${name}/${d}`);
    return 0;
  }
  ensureDir(co.dir, ".claude/worktrees");
  const addArgs = branchExists ? ["worktree", "add", wtPath, branch] : ["worktree", "add", "--no-track", "-b", branch, wtPath, `refs/remotes/origin/${branchDefault}`];
  try {
    git(co.dir, addArgs, { timeout: 120_000 });
  } catch (e) {
    throw new Refusal(`git worktree add failed: ${shown(String(e.stderr ?? e.message), 300)}`);
  }
  out(`create  worktree ${wtPath} on ${branch}${branchExists ? " (existing branch)" : ` from origin/${branchDefault}`}`);
  if (hasGenerator(wtPath)) {
    out(`run     npm run new:product -- ${name}`);
    const g = await (ctx.runGenerator ?? runGenerator)(wtPath, name);
    if (g.output) for (const l of g.output.split("\n").slice(-20)) out(`        ${shown(l, 200)}`);
    if (!g.ok) {
      // Undo this run's worktree (and the branch, when this run created it): nothing else was written yet.
      gitOk(co.dir, ["worktree", "remove", "--force", wtPath]);
      if (!branchExists) gitOk(co.dir, ["branch", "-D", branch]);
      const why = g.code === 1 ? "refused" : g.code === 2 ? "reported a usage error" : `failed${g.code === null ? " to run" : ` (exit ${g.code})`}`;
      throw new Refusal(`the product generator ${why} for ${name}; its message is above. The worktree was removed again`);
    }
  } else out("skip    no new:product script in package.json; only the kickoff documents are written (products/<name>/ comes with the build)");
  for (const r of writeDocs(wtPath, name, vals, ctx.templates)) out(`${r.result === "created" ? "create " : "kept   "} ${r.file}`);
  out("");
  out("Nothing was committed or pushed. Next: start the planner session in the worktree (one command):");
  out(`  ${nextStep(wtPath, name)}`);
  out("Or in two steps:");
  out(`  cd ${shellQuote(wtPath)}`);
  out(`  claude, then type: /product-planner ${name}`);
  return 0;
}

function productRoot(co, name, cwd) {
  const top = gitOk(cwd, ["rev-parse", "--show-toplevel"]);
  if (top) {
    const common = gitOk(top, ["rev-parse", "--path-format=absolute", "--git-common-dir"]);
    if (common && realpathSync(common) === realpathSync(join(co.dir, ".git")) && safeDir(top, `docs/products/${name}`)) return realpathSync(top);
  }
  const wt = kickoffWorktrees(co.dir).get(name);
  if (wt && safeDir(wt.path, `docs/products/${name}`)) return wt.path;
  if (safeDir(co.dir, `docs/products/${name}`)) return co.dir;
  throw new Refusal(`no product ${name} (no docs/products/${name} in ${co.dir} or its kickoff worktree). Start it with: studio product new ${name}`);
}

function cmdList(args, ctx) {
  const o = parseArgs(args, { repo: "value", checkout: "value" });
  if (o._.length) throw new UsageError("usage: studio product list");
  const co = locateCheckout({ repos: ctx.env.STUDIO_REPOS, repo: o.repo, checkout: o.checkout, env: ctx.env });
  const all = productStatuses(co.dir);
  if (!all.size) {
    ctx.out(`no products yet in ${co.repo}. Start one with: studio product new <name>`);
    return 0;
  }
  for (const p of [...all.values()].sort((a, b) => (a.name < b.name ? -1 : 1))) {
    const stage = !p.hasStatus ? "no STATUS.md" : p.status?.ok ? p.status.current : "STATUS.md malformed";
    ctx.out(`${p.name}\t${stage}\t${p.branch ? `${p.branch} at ${p.where}` : p.where}`);
  }
  return 0;
}

function cmdStatus(args, ctx) {
  const o = parseArgs(args, { repo: "value", checkout: "value" });
  if (o._.length !== 1 || validateName(o._[0])) throw new UsageError("usage: studio product status <name>");
  const name = o._[0];
  const co = locateCheckout({ repos: ctx.env.STUDIO_REPOS, repo: o.repo, checkout: o.checkout, env: ctx.env });
  const root = productRoot(co, name, ctx.cwd);
  const file = join(root, "docs", "products", name, "STATUS.md");
  const st = lstatSync(file, { throwIfNoEntry: false });
  ctx.out(`product ${name} at ${root}`);
  if (!st || !st.isFile()) {
    ctx.out(`STATUS.md is missing. Re-run: studio product new ${name}`);
    return 1;
  }
  const s = parseStatus(readFileSync(file, "utf8"), name);
  ctx.out(`look    character ${shown(s.fields.character ?? "?", 20)}, accent ${shown(s.fields.accent ?? "?", 20)}`);
  for (const x of s.stages) ctx.out(`stage   ${x.stage}: ${shown(x.state, 30)}${x.date ? `, ${shown(x.date, 12)}` : ""}${x.approval ? `, ${shown(x.approval, 12)}` : ""}`);
  ctx.out(`current ${s.current ?? "unknown"}`);
  for (const e of s.errors) ctx.out(`problem ${shown(e, 200)}`);
  return s.ok ? 0 : 1;
}

/** lookProblems(input, ds): STATUS.md's character and accent must be decided and exist in the design system. */
export function lookProblems(status, ds) {
  const out = [];
  if (!status) return out;
  const pairs = [["character", ds.characters], ["accent", ds.accents]];
  for (const [k, allowed] of pairs) {
    const v = status[k];
    if (!v || v === UNDECIDED) out.push({ code: "look-undecided", where: "STATUS.md", message: `the ${k} is undecided: ask the Director and record it in STATUS.md before the prototype is reviewed` });
    else if (!allowed.includes(v)) out.push({ code: "status-invalid", where: "STATUS.md", message: `${k} ${shown(v, 20)} is not in the design system (${allowed.join(", ")})` });
  }
  return out;
}

function cmdCheck(args, ctx) {
  const o = parseArgs(args, { repo: "value", checkout: "value" });
  if (o._.length !== 1 || validateName(o._[0])) throw new UsageError("usage: studio product check <name>");
  const name = o._[0];
  const co = locateCheckout({ repos: ctx.env.STUDIO_REPOS, repo: o.repo, checkout: o.checkout, env: ctx.env });
  const root = productRoot(co, name, ctx.cwd);
  const input = loadProduct(root, name);
  const problems = [...checkProduct(input), ...lookProblems(input.status, designSystem(root))];
  if (problems.length) {
    ctx.out(formatProblems(problems));
    ctx.out(`${problems.length} problem${problems.length === 1 ? "" : "s"} in ${name} (${root})`);
    return 1;
  }
  ctx.out(`ok      ${name}: spec and prototype agree (${input.files.size} prototype files)`);
  return 0;
}

/** shotPages(mapText, files): screen pages and state pages from map.json, else every top-level page. */
export function shotPages(mapText, files) {
  const pages = [];
  const seen = new Set();
  const add = (target, label) => {
    if (typeof target !== "string" || !/^[a-z0-9][a-z0-9-]{0,62}\.html(?:#[A-Za-z][A-Za-z0-9_-]{0,63})?$/.test(target) || seen.has(target)) return;
    seen.add(target);
    pages.push({ target, label });
  };
  const { map } = parseMap(mapText);
  if (map) {
    for (const [id, s] of map.screens) {
      if (!s || typeof s !== "object") continue;
      add(s.page, `${id} ${s.page}`);
      if (s.states && typeof s.states === "object") for (const [state, t] of Object.entries(s.states)) add(t, `${id} ${state}`);
    }
  }
  if (!pages.length) for (const f of files.keys()) if (!f.includes("/") && f.endsWith(".html")) add(f, f);
  return pages;
}

async function cmdPreview(args, ctx) {
  const o = parseArgs(args, { repo: "value", checkout: "value", port: "value", screenshots: "value" });
  if (o._.length !== 1 || validateName(o._[0])) throw new UsageError("usage: studio product preview <name> [--port N] [--screenshots DIR]");
  const name = o._[0];
  let port;
  try {
    port = parsePort(o.port);
  } catch (e) {
    throw new UsageError(e.message);
  }
  const co = locateCheckout({ repos: ctx.env.STUDIO_REPOS, repo: o.repo, checkout: o.checkout, env: ctx.env });
  const root = productRoot(co, name, ctx.cwd);
  const rel = `products/${name}/prototype`;
  if (!safeDir(root, rel)) throw new Refusal(`${rel} is missing in ${root} (or is a symbolic link). The planner writes it in the spec and prototype stage`);
  const dsRel = "packages/design-system/dist";
  if (!safeDir(root, dsRel)) throw new Refusal(`${dsRel} is missing in ${root}`);
  let chrome = null;
  let outDir = null;
  if (o.screenshots !== undefined) {
    outDir = resolve(ctx.cwd, o.screenshots);
    chrome = findChrome(ctx.env);
    if (!chrome) ctx.out("skip    screenshots: Chrome or Chromium is not installed (brew install --cask google-chrome), or STUDIO_CHROME is not an executable");
  }
  const p = await startPreview({ prototypeDir: join(root, rel), designSystemDir: join(root, dsRel), port });
  ctx.out(`Prototype of ${name}: ${p.url}`);
  ctx.out("Served on this machine only (127.0.0.1). Stop with Ctrl-C.");
  if (o.screenshots === undefined) return new Promise(() => {});
  try {
    if (!chrome) return 1;
    const input = loadProduct(root, name);
    const pages = shotPages(input.map, input.files);
    if (!pages.length) {
      ctx.out("skip    screenshots: the prototype has no pages");
      return 1;
    }
    const r = await screenshots({ baseUrl: `http://127.0.0.1:${p.port}`, pages, outDir, chrome, runner: ctx.chromeRunner, log: ctx.out });
    ctx.out(`wrote   ${r.shots.length} screenshots and index.md to ${outDir}${r.failed.length ? ` (${r.failed.length} could not be rendered)` : ""}`);
    return r.failed.length ? 1 : 0;
  } finally {
    await p.close();
  }
}

/** doctorLine(ctx) -> "status\ttitle\tdetail\tfix" (read-only, no network). */
export function doctorLine(ctx) {
  let co;
  try {
    co = locateCheckout({ repos: ctx.env.STUDIO_REPOS, env: ctx.env });
  } catch (e) {
    return `info\tproducts: no product monorepo checkout found\t${shown(e.message, 300)}\t`;
  }
  const all = [...productStatuses(co.dir).values()].sort((a, b) => (a.name < b.name ? -1 : 1));
  if (!all.length) return `info\tproducts: none yet in ${co.repo}\tStart one with studio product new <name>.\t`;
  const bad = all.filter((p) => p.hasStatus && !p.status?.ok);
  const list = all.map((p) => `${p.name} (${!p.hasStatus ? "no STATUS.md" : p.status?.ok ? p.status.current : "malformed"})`).join(", ");
  if (bad.length) return `warn\tproducts: STATUS.md malformed for ${bad.map((p) => p.name).join(", ")}\t${shown(list, 400)}\tstudio product status ${bad[0].name}`;
  return `pass\tproducts: ${shown(list, 400)}\t${co.repo}\t`;
}

export const USAGE = `usage: studio product new <name> [--character crisp|soft|editorial] [--accent ACCENT] [--repo owner/name] [--allow-shared-accent] [--dry-run]
       studio product list | status <name> | check <name> | preview <name> [--port N] [--screenshots DIR]
Every subcommand also takes --repo owner/name (several product monorepos) and --checkout DIR (an explicit checkout).`;

export async function main(argv, ctx = {}) {
  const c = { env: process.env, cwd: process.cwd(), out: (s) => process.stdout.write(`${s}\n`), err: (s) => process.stderr.write(`${s}\n`), ...ctx };
  const [sub, ...rest] = argv;
  try {
    switch (sub) {
      case "new":
        return await cmdNew(rest, c);
      case "list":
        return cmdList(rest, c);
      case "status":
        return cmdStatus(rest, c);
      case "check":
        return cmdCheck(rest, c);
      case "preview":
        return await cmdPreview(rest, c);
      case "doctor-line":
        c.out(doctorLine(c));
        return 0;
      default:
        c.err(USAGE);
        return 2;
    }
  } catch (e) {
    if (e instanceof UsageError) {
      c.err(e.message);
      return 2;
    }
    if (e instanceof Refusal) {
      c.err(`refused: ${e.message}`);
      return 1;
    }
    throw e;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
