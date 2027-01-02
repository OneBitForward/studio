// studio product: start and track a product in the product monorepo, through the Product Lead's stages.
//
//   new <name> [--character C] [--accent A] [--repo owner/name] [--checkout DIR] [--allow-shared-accent] [--brief-stdin] [--dry-run]
//   looks [--json]                  (the characters and free accents a new product may take, from origin's manifest)
//   list [--json] | status <name> | check <name> | preview <name> [--port N] [--screenshots DIR]
//   approval request <name> <gate> "summary" | approval status <name> [gate] [--json]   (lib/approvals.js)
//   doctor-line                     (for studio doctor: one tab-separated line, read-only, no network)
//
// Node built-ins only. Git and npm run through execFile with argument arrays (never a shell of ours).
// `new` never commits or pushes and never changes the main checkout's branch: it adds a git worktree on a
// new branch under <checkout>/.claude/worktrees/ and writes the kickoff documents there.
//
// Where the checkout is: a managed repository owner/name (STUDIO_REPOS) is expected at
// <folder that holds the studio checkout>/<name>, or STUDIO_CHECKOUTS_DIR/<name> when that is set, or the
// folder given with --checkout. Its origin must be github.com/owner/name.
import { DOC_IDS, DOC_MAX, docsPresent, readDoc, terminalText } from "./product-docs.js";
import { execFile, execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { homedir } from "node:os";
import { parseRepoList, isValidRepo } from "./repos.js";
import { findQuestion } from "./director.js";
import { LIMITS as CHECK_LIMITS, NAME_RE, PAGE_RE, STATE_FRAGMENT_RE, STOPPED, UNDECIDED, checkProduct, formatProblems, loadProduct, parseMap, parseStatus, safeDir, shown } from "./product-check.js";
import { findChrome, startPreview, screenshots, parsePort, realDir } from "./product-preview.js";
import { agentMarkers } from "./agent-markers.js";
import { leadRoot, skillLinkProblem } from "./product-lead-hook.js";
import { cleanLine as cleanResearchLine, RESEARCH_PROVENANCE, RESEARCH_SUBCOMMANDS, readStatus as readResearchStatus, researchProvenance, statusLine as researchStatusLine } from "./research-state.js";
import { PROMPT_NOTES } from "./research-guidance.js";
import { GIT_SAFE, Refusal, UsageError, git, gitEnv, homeAsTilde, parseArgs } from "./product-git.js";
import { APPROVAL_ACTIONS, GATE_DEFS, STAGE_GATE } from "./approval-record.js";
import * as approvals from "./approvals.js";

// The providers of the gates' provenance (GATE_DEFS provenance): this module composes them, approvals.js knows none.
approvals.registerProvenance(RESEARCH_PROVENANCE, researchProvenance);

export { GIT_SAFE, Refusal, UsageError, git, gitEnv, homeAsTilde, parseArgs, APPROVAL_ACTIONS };

const HERE = dirname(fileURLToPath(import.meta.url));
export const HARNESS_ROOT = resolve(HERE, "..");
export const TEMPLATES = join(HARNESS_ROOT, "templates", "product");
export const DOCS = ["brief.md", "spec.md", "STATUS.md"];
export const RESERVED = new Set([
  "admin", "api", "app", "apps", "assets", "build", "check", "common", "console", "core", "design-system", "dist", "docs",
  "feedback", "harness", "help", "lib", "list", "login", "new", "node-modules", "packages", "platform", "preview", "products",
  "notes", "public", "research", "shared", "show", "static", "status", "stop", "studio", "test", "tests", "tmp", "www",
]);
const ACCENT_RE = /^[a-z]{1,20}$/;

// CLI: the studio command printed for the Director, worked out by bin/studio's studio_cmd ("studio", or the
// path to this checkout's bin/studio) and passed as STUDIO_CLI; "studio" when run directly.
let CLI = "studio";
export const cliFrom = (v) => (typeof v === "string" && v.length > 0 && v.length <= 512 && !/[\u0000-\u001f\u007f]/.test(v) ? v : "studio");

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

// ---------- git ----------

const gitOk = (dir, args) => {
  try {
    return git(dir, args);
  } catch {
    return null;
  }
};

/**
 * riskyGitConfig(dir) -> [key]: settings in the checkout's own git config (local and worktree scope, includes
 * followed) that make git run a program or fetch from somewhere else: filters, ssh and askpass commands, a
 * proxy command, any credential helper (the global config's are trusted), URL rewrites, upload/receive-pack
 * programs, includes, HTTP proxies and TLS settings, remote proxies and helpers (vcs), and protocol rules. A cloned repository never has these; a tampered one may.
 */
export function riskyGitConfig(dir) {
  const text = git(dir, ["config", "--list", "-z", "--show-scope"]);
  const risky = [];
  const parts = text.split("\0");
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const scope = parts[i];
    const nl = parts[i + 1].indexOf("\n");
    const key = (nl < 0 ? parts[i + 1] : parts[i + 1].slice(0, nl)).toLowerCase();
    if (scope !== "local" && scope !== "worktree") continue;
    const bad =
      key.startsWith("filter.") ||
      ["core.sshcommand", "core.askpass", "core.gitproxy", "include.path"].includes(key) ||
      /^includeif\..*\.path$/.test(key) ||
      /^url\..*\.(push)?insteadof$/.test(key) ||
      /^remote\..*\.(uploadpack|receivepack|proxy|vcs)$/.test(key) ||
      /^https?\.(.*\.)?(proxy|sslverify|sslcainfo|sslcapath|sslbackend)$/.test(key) ||
      key.startsWith("protocol.") ||
      // Any helper: a bare name such as "evil" runs git-credential-evil from PATH. The global config is trusted.
      /^credential\.(.*\.)?helper$/.test(key);
    // Shown as section.variable (a URL or path in the middle says nothing useful and may be long).
    const shownKey = key.indexOf(".") === key.lastIndexOf(".") ? key : `${key.slice(0, key.indexOf("."))}.<...>${key.slice(key.lastIndexOf("."))}`;
    if (bad && !risky.includes(shownKey)) risky.push(shownKey);
  }
  return risky;
}

function assertSafeGitConfig(dir) {
  let risky;
  try {
    risky = riskyGitConfig(dir);
  } catch {
    throw new Refusal(`cannot read the git config of ${dir}`);
  }
  if (risky.length) {
    throw new Refusal(`${dir} has git settings that run programs or rewrite where git fetches from (${risky.join(", ")}). Remove them from .git/config (git -C ${shellQuote(dir)} config --local --unset <key>) and run again`);
  }
}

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
  if (repo !== undefined && !managed.includes(repo)) throw new Refusal(`${repo} is not a managed repository. Add it first: ${CLI} repo add ${repo}`);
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
      if (found.length > 1) throw new Refusal(`several product monorepo checkouts: ${found.join(", ")}. Pick one with --repo owner/name`, "several-repos");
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
  assertSafeGitConfig(dir);
  const origin = originRepo(gitOk(dir, ["config", "--get", "remote.origin.url"]));
  if (!origin) throw new Refusal(`${dir} has no GitHub origin. Set it: git -C ${shellQuote(dir)} remote set-url origin https://github.com/OWNER/NAME.git`);
  if (chosen && origin.toLowerCase() !== chosen.toLowerCase()) throw new Refusal(`${dir} is a checkout of ${origin}, not ${chosen}`);
  if (!managed.some((r) => r.toLowerCase() === origin.toLowerCase())) throw new Refusal(`${origin} (the origin of ${dir}) is not a managed repository. Add it first: ${CLI} repo add ${origin}`);
  if (!isMonorepo(dir)) throw new Refusal(`${dir} has no packages/design-system/components.manifest.json; it is not the product monorepo`);
  return { repo: origin, dir: realpathSync(dir) };
}

/**
 * nameHolders(name, repo, env) -> [{ repo, why }]: the OTHER managed repositories that already hold a product called
 * name. Product names must be unique across managed repositories, because the studio state folder keys a product by
 * its name alone (Product Lead sessions, questions and approvals, lessons, research). Looked at: each other managed
 * repository's checkout that locateCheckout accepts (docs/products/<name> in it or on origin's default branch, its
 * kickoff worktree, a kickoff branch here or on origin, a slice branch product/<name>/... of studio product pr on
 * origin; no fetch, nothing of the checkout runs), and the records in
 * the state folder (the Product Lead session's and the research run's repository).
 */
export function nameHolders(name, repo, env = process.env) {
  const same = (r) => typeof r === "string" && r.toLowerCase() === String(repo).toLowerCase();
  const out = [];
  const add = (r, why) => {
    if (!same(r) && !out.some((o) => o.repo.toLowerCase() === r.toLowerCase())) out.push({ repo: r, why });
  };
  const { repos: managed } = parseRepoList(env.STUDIO_REPOS);
  for (const r of managed) {
    if (same(r)) continue;
    let co;
    try {
      co = locateCheckout({ repos: env.STUDIO_REPOS, repo: r, env });
    } catch {
      continue; // no product monorepo checkout of r on this machine
    }
    const branch = branchName(name);
    if (lstatSync(join(co.dir, "docs", "products", name), { throwIfNoEntry: false })) add(co.repo, `docs/products/${name} is in its checkout`);
    else if (lstatSync(worktreePath(co.dir, name), { throwIfNoEntry: false })) add(co.repo, "its kickoff worktree exists");
    else if (gitOk(co.dir, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`]) !== null || gitOk(co.dir, ["rev-parse", "--verify", "--quiet", `refs/remotes/origin/${branch}`]) !== null) add(co.repo, `the branch ${branch} exists there`);
    // The slices studio product pr pushed for the product: product/<name>/<NN>-<slug> on origin.
    else if (gitOk(co.dir, ["for-each-ref", "--count=1", "--format=%(refname)", `refs/remotes/origin/product/${name}/`])) add(co.repo, `a branch product/${name}/... exists on its origin`);
    else if (gitOk(co.dir, ["cat-file", "-e", `refs/remotes/origin/HEAD:docs/products/${name}`]) !== null) add(co.repo, `docs/products/${name} is on its default branch`);
  }
  const stateDir = env.STUDIO_STATE_DIR;
  if (typeof stateDir === "string" && isAbsolute(stateDir)) {
    for (const read of [() => productLeadTarget(stateDir, name), () => readResearchStatus(stateDir, name)?.repo]) {
      let r = null;
      try {
        r = read();
      } catch {
        r = null; // an unreadable record names no repository
      }
      if (typeof r === "string" && isValidRepo(r)) add(r, "the studio state folder has its records");
    }
  }
  return out;
}

// productLeadTarget: the repository the Product Lead session of name was started for (lib/product-lead.js target.json), or null.
function productLeadTarget(stateDir, name) {
  const file = join(leadRoot(stateDir), name, "target.json");
  const st = lstatSync(file, { throwIfNoEntry: false });
  if (!st || !st.isFile() || st.size > 4096) return null;
  return JSON.parse(readFileSync(file, "utf8"))?.repo ?? null;
}

/** nameTaken(name, holders) -> the refusal text when another repository holds name. */
export const nameTaken = (name, holders) => `the product name ${name} is already used in ${holders.map((h) => `${h.repo} (${h.why})`).join(", ")}. Product names must be unique across the managed repositories, because the studio keys a product's state by its name; pick another name`;

/** validBranch(b): a plain branch name, safe as a git argument (no leading "-", no ref syntax tricks). */
export function validBranch(b) {
  return typeof b === "string" && /^[A-Za-z0-9][A-Za-z0-9._/-]{0,99}$/.test(b) && !/\.\.|\/\/|\/\.|@\{|\.lock$|\.lock\/|[/.]$/.test(b);
}

export function defaultBranch(dir) {
  const head = gitOk(dir, ["symbolic-ref", "--short", "refs/remotes/origin/HEAD"]);
  let branch = null;
  if (head && head.startsWith("origin/")) branch = head.slice(7);
  else for (const b of ["main", "master"]) if (!branch && gitOk(dir, ["rev-parse", "--verify", "--quiet", `refs/remotes/origin/${b}`])) branch = b;
  if (!branch) throw new Refusal(`cannot tell the default branch of ${dir}. Run: git -C ${shellQuote(dir)} remote set-head origin --auto`);
  if (!validBranch(branch)) throw new Refusal(`the default branch of ${dir} has an unusual name (${shown(branch, 60)}); refusing to use it`);
  return branch;
}

// ---------- the design system as committed on origin ----------

const DS_DIST = "packages/design-system/dist";

/**
 * originDesignSystem(dir, branch) -> { files: Set(path below dist), blobs: [{ oid, path }] }: the regular files
 * of packages/design-system/dist on refs/remotes/origin/<branch> (symbolic links and submodules left out).
 * The preview serves exactly these and the check validates /ds/ links against them, so a worktree's own
 * edits to the design system never reach the Director's browser.
 */
export function originDesignSystem(dir, branch) {
  const ref = `refs/remotes/origin/${branch}`;
  let listing;
  try {
    listing = git(dir, ["ls-tree", "-r", "-z", "--full-tree", ref, "--", DS_DIST]);
  } catch {
    throw new Refusal(`cannot read ${ref} in ${dir}. Run: git -C ${shellQuote(dir)} fetch origin`);
  }
  const files = new Set();
  const blobs = [];
  for (const entry of listing.split("\0")) {
    const m = /^(100644|100755) blob ([0-9a-f]{40,64})\t(.+)$/.exec(entry);
    if (!m || !m[3].startsWith(`${DS_DIST}/`)) continue;
    const rel = m[3].slice(DS_DIST.length + 1);
    if (rel.split("/").some((seg) => seg === "" || seg === "." || seg === ".." || seg.includes("\\"))) continue;
    files.add(rel);
    blobs.push({ oid: m[2], path: rel });
  }
  if (!files.size) throw new Refusal(`${DS_DIST} is not committed on origin/${branch}; the prototype's /ds/ files come from there. Build and merge the design system first`);
  return { files, blobs };
}

/**
 * readDesignSystem(dir, blobs) -> Map(path below dist -> Buffer): the files of origin's commit, read straight
 * from git into memory (nothing is written to disk). Each file is limited like a prototype image, and the total.
 */
export function readDesignSystem(dir, blobs, { maxFile = CHECK_LIMITS.binaryBytes, maxTotal = CHECK_LIMITS.totalBytes } = {}) {
  let batch;
  try {
    batch = git(dir, ["cat-file", "--batch"], { input: Buffer.from(blobs.map((b) => `${b.oid}\n`).join("")), encoding: "buffer", maxBuffer: maxTotal + blobs.length * 128 });
  } catch (e) {
    throw new Refusal(`could not read the design system from origin: ${shown(e.code === "ENOBUFS" ? `larger than ${maxTotal / (1024 * 1024)} MB` : e.message, 200)}`);
  }
  const files = new Map();
  let pos = 0;
  for (const b of blobs) {
    const nl = batch.indexOf(0x0a, pos);
    const m = nl < 0 ? null : /^([0-9a-f]{40,64}) blob (\d+)$/.exec(batch.subarray(pos, nl).toString("utf8"));
    if (!m || m[1] !== b.oid) throw new Refusal("could not read the design system from origin: git cat-file returned an unexpected object");
    const size = Number(m[2]);
    if (size > maxFile) throw new Refusal(`the design system file ${shown(b.path, 80)} is larger than ${maxFile / (1024 * 1024)} MB`);
    files.set(b.path, Buffer.from(batch.subarray(nl + 1, nl + 1 + size)));
    pos = nl + 1 + size + 1;
  }
  return files;
}

/**
 * assertReady(dir, { fetch, out }): clean default branch, up to date with origin. Returns the branch.
 * A checkout that is only behind (after a fetch) is fast-forwarded with `git merge --ff-only` of the fetched
 * ref (--no-overwrite-ignore): git itself refuses when that would overwrite a modified, untracked or ignored
 * file. Nothing is reset or discarded.
 */
export function assertReady(dir, { fetch = true, out = () => {} } = {}) {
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
    if (behind && fetch) {
      const count = gitOk(dir, ["rev-list", "--count", `HEAD..refs/remotes/origin/${branch}`]);
      try {
        git(dir, ["-c", "gc.auto=0", "-c", "maintenance.auto=false", "merge", "--ff-only", "--no-overwrite-ignore", "--quiet", `refs/remotes/origin/${branch}`], { timeout: 60_000 });
      } catch (e) {
        throw new Refusal(`${dir} is behind origin/${branch} and could not be fast-forwarded (${shown(String(e.stderr || e.message).trim().split("\n")[0], 160)}). Nothing was changed. Run: git -C ${q} pull --ff-only`);
      }
      out(`updated ${homeAsTilde(dir, homedir())} to origin/${branch} (${count} commit${count === "1" ? "" : "s"})`);
      return branch;
    }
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

/** parseManifest(text, where) -> { characters, accents, assignments: [{id, accent, character}] }. */
export function parseManifest(text, where) {
  let m;
  try {
    m = JSON.parse(text);
  } catch {
    throw new Refusal(`cannot read the design system manifest (${where})`);
  }
  const attrs = m?.root?.attributes ?? {};
  const words = (v) => (Array.isArray(v) ? v.filter((x) => typeof x === "string" && ACCENT_RE.test(x)) : []);
  const characters = words(attrs["data-character"]?.values);
  const accents = words(attrs["data-accent"]?.values);
  if (!characters.length || !accents.length) throw new Refusal(`the design system manifest lists no characters or accents (${where})`);
  const assignments = (Array.isArray(m.root.assignments) ? m.root.assignments : []).filter((a) => a && typeof a.id === "string" && typeof a.accent === "string");
  return { characters, accents, assignments };
}

const MANIFEST = "packages/design-system/components.manifest.json";

/** designSystem(dir) -> the manifest of the checkout's files (parseManifest). */
export function designSystem(dir) {
  const file = join(dir, ...MANIFEST.split("/"));
  let text = "";
  try {
    text = readFileSync(file, "utf8");
  } catch {
    // parseManifest refuses the empty text with the same message
  }
  return parseManifest(text, file);
}

/** originManifest(dir, branch) -> the manifest as committed on refs/remotes/origin/<branch> (parseManifest). */
export function originManifest(dir, branch) {
  let text;
  try {
    text = git(dir, ["show", `refs/remotes/origin/${branch}:${MANIFEST}`], { maxBuffer: CHECK_LIMITS.fileBytes });
  } catch {
    throw new Refusal(`cannot read ${MANIFEST} on origin/${branch} in ${dir}. Run: git -C ${shellQuote(dir)} fetch origin`);
  }
  return parseManifest(text, `${MANIFEST} on origin/${branch}`);
}

/**
 * productStatuses(dir, worktrees, holds) -> Map(name -> { where, root, status|null, hasStatus, leftover? }). ONE order
 * for which working copy holds a product's truth (the same as resolveProduct): its kickoff worktree whenever that
 * holds it (holds(name, wt) -> true; by default a real folder, and the commands that verify approvals pass the
 * kickoffWorktree check, kickoffHolds), else the main checkout. leftover: both hold it, so the main checkout's copy
 * (merged earlier) is not the one read; the note says how to remove the kickoff worktree.
 */
export function productStatuses(dir, worktrees = kickoffWorktrees(dir), holds = (name, wt) => Boolean(realDir(wt.path))) {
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
  // A valid kickoff worktree that holds the product is read in place of the main checkout's copy.
  for (const [name, wt] of worktrees) {
    if (!holds(name, wt)) continue;
    const main = out.get(name);
    add(name, wt.path, wt.path, wt.branch);
    if (main && main.where === "main checkout") out.get(name).leftover = { path: wt.path, branch: wt.branch };
  }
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
  if (c === UNDECIDED || a === UNDECIDED) notes.push("character or accent is undecided: the Product Lead asks the Director with the brief questions and records it in STATUS.md");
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

/**
 * writeDocs(root, name, values, templates, given) -> [{ file, result: "created"|"kept" }]. Never overwrites.
 * given: { doc: text } written instead of the rendered template; such a document that already exists is refused.
 */
export function writeDocs(root, name, values, templates = TEMPLATES, given = {}) {
  const rel = `docs/products/${name}`;
  const dir = ensureDir(root, rel);
  const results = [];
  for (const doc of DOCS) {
    const file = join(dir, doc);
    const st = lstatSync(file, { throwIfNoEntry: false });
    if (st && st.isSymbolicLink()) throw new Refusal(`${rel}/${doc} is a symbolic link; refusing to write through it`);
    if (st && Object.hasOwn(given, doc)) throw new Refusal(`${rel}/${doc} already exists in the worktree (the product generator wrote it?); refusing to replace it`);
    if (st) {
      results.push({ file: `${rel}/${doc}`, result: "kept" });
      continue;
    }
    writeFileSync(file, Object.hasOwn(given, doc) ? given[doc] : render(readFileSync(join(templates, doc), "utf8"), values), { flag: "wx", mode: 0o644 });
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
 * generatorEnv(env): the generator's whole environment. Only what npm and node need; no tokens, no
 * credentials, no user npm config (it can hold registry tokens), install scripts off.
 */
export function generatorEnv(env = process.env) {
  const out = { PATH: env.PATH ?? "/usr/bin:/bin", npm_config_ignore_scripts: "true", npm_config_userconfig: "/dev/null", npm_config_update_notifier: "false", npm_config_fund: "false", npm_config_audit: "false", NO_COLOR: "1" };
  for (const k of ["HOME", "TMPDIR", "LANG", "LC_ALL", "LC_CTYPE"]) if (typeof env[k] === "string") out[k] = env[k];
  return out;
}

/**
 * runGenerator(root, name): `npm run new:product -- <name>` in the worktree, with install and pre/post
 * scripts off. Contract (platform monorepo): exit 0 created, 1 refused (for example the name), 2 usage; its
 * own message explains why. The name check here is only the cheap safety pre-check (validateName), so the
 * generator stays the authority on product names.
 * Trust: the caller runs it only in a fresh worktree whose commit is origin's default branch and whose files
 * are untouched (generatorSafe), so it is the repository's own merged code with a minimal environment.
 */
export function runGenerator(root, name, { npm = "npm", timeout = 120_000, env = process.env } = {}) {
  return new Promise((done) => {
    execFile(npm, ["run", "--ignore-scripts", "new:product", "--", name], { cwd: root, timeout, maxBuffer: 4 * 1024 * 1024, env: generatorEnv(env) }, (err, stdout, stderr) => {
      const code = !err ? 0 : Number.isInteger(err.code) ? err.code : null;
      done({ ok: !err, code, output: `${stdout}${stderr}`.trim() });
    });
  });
}

// The generator's completion is recorded in the worktree's own git folder (<repo>/.git/worktrees/<id>/), not in
// a tracked file, so a branch cannot carry a forged marker and a retry knows whether to resume.
const MARKER = "studio-product-generated";
const markerFile = (wt) => join(git(wt, ["rev-parse", "--path-format=absolute", "--git-dir"]), MARKER);
export const generatorDone = (wt) => {
  try {
    return lstatSync(markerFile(wt), { throwIfNoEntry: false })?.isFile() === true;
  } catch {
    return false;
  }
};
const markGenerated = (wt) => writeFileSync(markerFile(wt), "ok\n", { mode: 0o600 });

/**
 * pristine(wt, ref) -> null when the worktree is exactly ref's commit with no changes (tracked, untracked or
 * ignored files), else the reason. Only then may the generator run there.
 */
export function pristine(wt, ref) {
  const head = gitOk(wt, ["rev-parse", "HEAD"]);
  const want = gitOk(wt, ["rev-parse", ref]);
  if (!head || !want) return "its commit cannot be read";
  if (head !== want) return gitOk(wt, ["merge-base", "--is-ancestor", head, ref]) === null ? "it has commits that are not on the default branch" : "it is behind the default branch";
  const st = gitOk(wt, ["status", "--porcelain", "--untracked-files=all", "--ignored=matching"]);
  if (st === null) return "its status cannot be read";
  if (st !== "") return "it has changed or extra files";
  return null;
}

export const nextStep = (wt, name) => `cd ${shellQuote(wt)} && claude ${shellQuote(`/product-lead ${name}`)}`;

// ---------- commands ----------

// runGeneratorStep(wt, name, ref, ctx): run the generator once, only on a pristine checkout of ref, then mark it.
async function runGeneratorStep(wt, name, ref, ctx) {
  if (!hasGenerator(wt)) {
    ctx.out("skip    no new:product script in package.json; only the kickoff documents are written (products/<name>/ comes with the build)");
    markGenerated(wt);
    return { ok: true };
  }
  assertSafeGitConfig(wt);
  const dirty = pristine(wt, ref);
  if (dirty) return { ok: false, message: `the worktree is not a clean copy of ${ref.replace("refs/remotes/", "")} (${dirty}), so the generator does not run there` };
  ctx.out(`run     npm run new:product -- ${name}`);
  const g = await (ctx.runGenerator ?? runGenerator)(wt, name, { env: ctx.env });
  if (g.output) for (const l of g.output.split("\n").slice(-20)) ctx.out(`        ${shown(l, 200)}`);
  if (!g.ok) {
    const why = g.code === 1 ? "refused" : g.code === 2 ? "reported a usage error" : `failed${g.code === null ? " to run" : ` (exit ${g.code})`}`;
    return { ok: false, generatorFailed: true, message: `the product generator ${why} for ${name}; its message is above` };
  }
  markGenerated(wt);
  return { ok: true };
}

// nextSteps WT NAME: the numbered steps after the documents exist, in order.
function nextSteps(wt, name, briefWritten = false) {
  return [
    briefWritten ? `  1) The brief is written (in the worktree): docs/products/${name}/brief.md` : `  1) Fill in the brief (in the worktree): docs/products/${name}/brief.md`,
    briefWritten ? "     Read it again or add to it there if you like." : "     Or use the New product form in Studio Console.",
    "  2) Start the Product Lead session (one command):",
    `     ${CLI} product start ${name}`,
    "     It runs in the worktree with the harness's permission allowlist; see docs/product-kickoff.md.",
  ];
}

function printNext(ctx, wt, name, briefWritten = false) {
  ctx.out("");
  ctx.out("Nothing was committed or pushed. Next steps, in order:");
  for (const l of nextSteps(wt, name, briefWritten)) ctx.out(l);
  skillNote(ctx);
}

// skillNote: studio product start refuses while the product-lead skill is not this checkout's; say so now.
function skillNote(ctx) {
  const why = skillLinkProblem(ctx.env);
  if (why) ctx.out(`warning the product-lead skill is not linked from this checkout (${why}). Run ${CLI} link before ${CLI} product start.`);
}

async function cmdNew(args, ctx) {
  const o = parseArgs(args, { character: "value", accent: "value", repo: "value", checkout: "value", "allow-shared-accent": "flag", "brief-stdin": "flag", "dry-run": "flag" });
  if (o._.length !== 1) throw new UsageError("usage: studio product new <name> [--character crisp|soft|editorial] [--accent ACCENT] [--repo owner/name] [--brief-stdin] [--dry-run]");
  const name = o._[0];
  const bad = validateName(name);
  if (bad) throw new UsageError(`invalid product name: ${bad}`);
  if (o.accent !== undefined && !ACCENT_RE.test(o.accent)) throw new UsageError("--accent must be one lowercase word");
  if (o.character !== undefined && !ACCENT_RE.test(o.character)) throw new UsageError("--character must be one lowercase word");
  const dry = Boolean(o["dry-run"]);
  const { out } = ctx;
  const date = today(ctx.now?.());
  // --brief-stdin: the brief is read, checked and rendered before anything else runs, so bad input changes nothing.
  let brief = null;
  if (o["brief-stdin"]) {
    const template = render(readFileSync(join(ctx.templates ?? TEMPLATES, "brief.md"), "utf8"), { name, title: titleOf(name), date });
    brief = briefFromInput(await readStdin(ctx.stdin ?? process.stdin), template);
  }
  const co = locateCheckout({ repos: ctx.env.STUDIO_REPOS, repo: o.repo, checkout: o.checkout, env: ctx.env });
  const holders = nameHolders(name, co.repo, ctx.env);
  if (holders.length) throw new Refusal(nameTaken(name, holders), "name-taken");
  const wts = kickoffWorktrees(co.dir);
  const wtPath = worktreePath(co.dir, name);
  const branch = branchName(name);
  const q = shellQuote(co.dir);

  // Re-run: this command's own kickoff worktree (same path, same branch). Documents are restored; the
  // generator is resumed only when it never finished and the worktree is still a clean copy of origin.
  if (wts.has(name)) {
    const wt = wts.get(name);
    if (brief) throw new Refusal(`the kickoff worktree of ${name} already exists (${wt.path}); --brief-stdin never replaces a brief. Edit docs/products/${name}/brief.md there, or see: ${CLI} product status ${name}`);
    if (!realDir(wt.path) || !realDir(wtPath) || realpathSync(wt.path) !== realpathSync(wtPath)) {
      throw new Refusal(`${branch} is checked out at ${wt.path}, not at ${wtPath}, so it was not made by studio product new. Remove that worktree or pick another name`);
    }
    out(`exists  worktree ${wt.path} on ${wt.branch}`);
    if (!generatorDone(wt.path)) {
      if (dry) {
        out("[dry-run] resume the product generator (it did not finish last time)");
        return 0;
      }
      const branchDefault = assertReady(co.dir, { fetch: true, out });
      out("resume  the product generator did not finish last time");
      const g = await runGeneratorStep(wt.path, name, `refs/remotes/origin/${branchDefault}`, ctx);
      if (!g.ok) throw new Refusal(`${g.message}. Nothing was removed. Inspect ${wt.path}; to start over: git -C ${q} worktree remove ${shellQuote(wt.path)} && git -C ${q} branch -D ${branch}`);
    }
    const statuses = productStatuses(co.dir, wts);
    const st = statuses.get(name)?.status;
    if (st) out(`stage   ${st.current}${st.ok ? "" : ` (STATUS.md has problems: ${CLI} product status ${name})`}`);
    if (!dry) {
      const vals = { name, title: titleOf(name), date: today(ctx.now?.()), character: st?.fields?.character ?? UNDECIDED, accent: st?.fields?.accent ?? UNDECIDED, branch: wt.branch };
      for (const r of writeDocs(wt.path, name, vals, ctx.templates)) out(`${r.result === "created" ? "create " : "kept   "} ${r.file}`);
    }
    out("");
    out("Next steps, in order:");
    for (const l of nextSteps(wt.path, name)) out(l);
    skillNote(ctx);
    return 0;
  }
  const branchDefault = assertReady(co.dir, { fetch: !dry, out });
  const originRef = `refs/remotes/origin/${branchDefault}`;
  // The documents go into docs/products/<name>: every folder on the way must be a real folder (a committed
  // symbolic link could point anywhere). The worktree has the same commit, so checking here is enough.
  for (const rel of ["docs", "docs/products", "products"]) {
    const st = lstatSync(join(co.dir, rel), { throwIfNoEntry: false });
    if (st && (st.isSymbolicLink() || !st.isDirectory())) throw new Refusal(`${rel} in ${co.repo} is not a plain folder (symbolic link or file); refusing to write through it`);
  }
  for (const rel of [`docs/products/${name}`, `products/${name}`]) {
    if (lstatSync(join(co.dir, rel), { throwIfNoEntry: false })) throw new Refusal(`${rel} already exists in ${co.repo}: the product exists. See: ${CLI} product status ${name}`);
  }
  if (lstatSync(wtPath, { throwIfNoEntry: false })) throw new Refusal(`${wtPath} already exists but is not the kickoff worktree. Move it away, or run: git -C ${q} worktree prune`);
  // An existing branch of that name may hold anyone's code: never check it out or run anything from it.
  if (gitOk(co.dir, ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`]) !== null) {
    throw new Refusal(`the branch ${branch} already exists in ${co.dir} without the kickoff worktree. Delete it if it is a leftover (git -C ${q} branch -D ${branch}), or pick another name`);
  }
  const remote = dry ? gitOk(co.dir, ["rev-parse", "--verify", "--quiet", `refs/remotes/origin/${branch}`]) : gitOk(co.dir, ["ls-remote", "--heads", "origin", `refs/heads/${branch}`]);
  if (remote) throw new Refusal(`the branch ${branch} already exists on origin. Pick another name, or delete that branch on GitHub after checking what it holds`);
  const ds = designSystem(co.dir);
  const statuses = productStatuses(co.dir, wts);
  const look = chooseLook({ ds, name, character: o.character, accent: o.accent, owners: accentOwners(ds, statuses, name), allowShared: Boolean(o["allow-shared-accent"]) });
  const vals = { name, title: titleOf(name), date, character: look.character, accent: look.accent, branch };
  out(`product ${name} in ${co.repo} (${co.dir})`);
  for (const n of look.notes) out(`note    ${n}`);
  if (dry) {
    out(`[dry-run] git worktree add -b ${branch} ${wtPath} origin/${branchDefault}`);
    out("[dry-run] npm run new:product, when the repository has that script");
    for (const d of DOCS) out(`[dry-run] create docs/products/${name}/${d}${d === "brief.md" && brief ? ` from stdin (${brief.sections} of ${Object.keys(BRIEF_FIELDS).length} sections)` : ""}`);
    return 0;
  }
  ensureDir(co.dir, ".claude/worktrees");
  try {
    git(co.dir, ["worktree", "add", "--no-track", "-b", branch, wtPath, originRef], { timeout: 120_000 });
  } catch (e) {
    throw new Refusal(`git worktree add failed: ${shown(String(e.stderr ?? e.message), 300)}`);
  }
  out(`create  worktree ${wtPath} on ${branch} from origin/${branchDefault}`);
  // Undo only what this run created (the worktree and branch checked absent above): nothing else was written
  // yet. The generator's cleaned output is printed first, by runGeneratorStep. A worktree this run did not
  // create (a re-run, above) is never removed.
  const undo = () => {
    gitOk(co.dir, ["worktree", "remove", "--force", wtPath]);
    gitOk(co.dir, ["branch", "-D", branch]);
  };
  let g;
  try {
    g = await runGeneratorStep(wtPath, name, originRef, ctx);
  } catch (e) {
    undo();
    throw e;
  }
  if (!g.ok) {
    undo();
    throw new Refusal(`${g.message}. The worktree was removed again`);
  }
  let written;
  try {
    written = (ctx.writeDocs ?? writeDocs)(wtPath, name, vals, ctx.templates, brief ? { "brief.md": brief.text } : {});
  } catch (e) {
    // Any failure (a refusal, a full disk, a permission error): nothing this run created stays behind
    // half-written, so running the command again starts clean.
    undo();
    const why = e instanceof Refusal ? e.message : `could not write the kickoff documents (${shown(e.code ?? e.message, 80)})`;
    throw new Refusal(`${why}. The worktree was removed again`);
  }
  for (const r of written) out(`${r.result === "created" ? "create " : "kept   "} ${r.file}${r.file.endsWith("/brief.md") && brief ? ` (from stdin: ${brief.sections} of ${Object.keys(BRIEF_FIELDS).length} sections)` : ""}`);
  printNext(ctx, wtPath, name, Boolean(brief));
  return 0;
}

/**
 * productLooks({ env, repo, checkout }) -> { repo, characters, accents, free }: what a new product may take,
 * from the design system manifest as committed on origin's default branch (no fetch). free leaves out every
 * accent the design system assigns or another product's STATUS.md records (chooseLook refuses those).
 */
export function productLooks({ env = process.env, repo, checkout } = {}) {
  const co = locateCheckout({ repos: env.STUDIO_REPOS, repo, checkout, env });
  const ds = originManifest(co.dir, defaultBranch(co.dir));
  const owners = accentOwners(ds, productStatuses(co.dir), null);
  return { repo: co.repo, characters: ds.characters, accents: ds.accents, free: ds.accents.filter((a) => !owners.has(a)) };
}

function cmdLooks(args, ctx) {
  const o = parseArgs(args, { repo: "value", checkout: "value", json: "flag" });
  if (o._.length) throw new UsageError("usage: studio product looks [--json]");
  if (o.json) {
    try {
      ctx.out(JSON.stringify({ ok: true, ...productLooks({ env: ctx.env, repo: o.repo, checkout: o.checkout }) }));
      return 0;
    } catch (e) {
      if (!(e instanceof Refusal)) throw e;
      ctx.out(JSON.stringify({ ok: false, ...(e.code ? { code: e.code } : {}), message: shown(homeAsTilde(e.message, ctx.env.HOME ?? homedir()), 500) }));
      return 1;
    }
  }
  const l = productLooks({ env: ctx.env, repo: o.repo, checkout: o.checkout });
  ctx.out(`characters ${l.characters.join(", ")}`);
  ctx.out(`accents    ${l.free.length ? `free: ${l.free.join(", ")}` : "none are free"}${l.free.length < l.accents.length ? `; taken: ${l.accents.filter((a) => !l.free.includes(a)).join(", ")}` : ""}`);
  return 0;
}

const leftoverNote = (dir, l) => `the main checkout also has this product (merged earlier), but its kickoff worktree at ${l.path} (${l.branch}) is what is read until it is removed: git -C ${shellQuote(dir)} worktree remove ${shellQuote(l.path)}`;

/**
 * kickoffHolds(dir) -> holds(name, wt): true when the kickoff worktree passes lib/product-lead-tools.js kickoffWorktree
 * (the checks of studio product commit) and holds the product. For productStatuses.
 */
async function kickoffHolds(dir) {
  const [t, lead] = await Promise.all([import("./product-lead-tools.js"), import("./product-lead.js")]);
  return (name, wt) => {
    try {
      const { wt: path } = t.kickoffWorktree(dir, name, lead);
      return path === realpathSync(wt.path) && Boolean(safeDir(path, `docs/products/${name}`));
    } catch {
      return false;
    }
  };
}

/**
 * productList({ env, repo, checkout }) -> { repo, products: [{ name, location, branch, status, current, stages, leftover }] }
 * The data behind `studio product list --json` (and Studio Console's Products page). No paths in the
 * products: location is "main" (read from the main checkout; branch is its checked-out branch when that is not the
 * default branch) or "kickoff" (its kickoff worktree and branch). Stages are verified (verifiedStages). A refusal's message can
 * name a folder; cmdList writes the home folder in it as ~. status is "ok", "missing" or "malformed";
 * current is the current stage (or "launched") only when STATUS.md is well formed. Refuses like `list`.
 * approvals: each product's gate approvals (lib/approvals.js approvalSummary), when the question store can be read.
 */
export async function productList({ env = process.env, repo, checkout } = {}) {
  const co = locateCheckout({ repos: env.STUDIO_REPOS, repo, checkout, env });
  const holds = await kickoffHolds(co.dir);
  // One read of git's safe config per working copy for the whole list (lib/approvals.js withGitCache).
  return approvals.withGitCache(() => listProducts(co, env, holds));
}

function listProducts(co, env, holds) {
  let loaded = null;
  try {
    loaded = approvals.loadApprovals(env.STUDIO_STATE_DIR);
  } catch {
    loaded = null;
  }
  const mainBranch = checkedOutBranch(co.dir);
  const products = [...productStatuses(co.dir, kickoffWorktrees(co.dir), holds).values()]
    .sort((a, b) => (a.name < b.name ? -1 : 1))
    .map((p) => {
      const ok = Boolean(p.hasStatus && p.status?.ok);
      const main = p.where === "main checkout";
      const v = ok ? verifiedStages(p.status, p.name, env.STUDIO_STATE_DIR, p.root, loaded) : { current: null, stages: [], unverified: 0 };
      return {
        name: p.name,
        location: main ? "main" : "kickoff",
        branch: main ? mainBranch : p.branch ?? null,
        status: !p.hasStatus ? "missing" : ok ? "ok" : "malformed",
        current: v.current,
        stages: v.stages,
        unverified: v.unverified,
        leftover: Boolean(p.leftover),
        docs: docsPresent(p.root, p.name),
        ...(loaded ? { approvals: approvals.approvalSummary(p.root, p.name, env.STUDIO_STATE_DIR, loaded) } : {}),
      };
    });
  return { repo: co.repo, products };
}

/**
 * checkedOutBranch(dir): the branch checked out in the main checkout when it is not the default branch, else
 * null (also null when either cannot be told). Reading from the main checkout never means "merged".
 */
function checkedOutBranch(dir) {
  const b = gitOk(dir, ["symbolic-ref", "--quiet", "--short", "HEAD"]);
  if (!validBranch(b)) return null;
  let def = null;
  try {
    def = defaultBranch(dir);
  } catch {
    def = null;
  }
  return b === def ? null : b;
}

/**
 * verifiedStages(status, name, stateDir, root, loaded) -> { current, stages, unverified }. The same approval check as
 * `studio product status` (approvalProblems: the local question store, the approval records and the files in root). Any stage whose ref has a
 * problem there is unverified, whatever its state, so the list is never cleaner than status. An unverified stage
 * is not counted as finished: current is the first one when it comes before STATUS.md's current stage.
 */
export function verifiedStages(status, name, stateDir, root = null, loaded = null) {
  const bad = new Set(approvalProblems(status.stages, name, stateDir, root, loaded).map((x) => x.where.replace(/^STATUS\.md stage /, "")));
  const stages = status.stages.map(({ stage, state, date, approval }) => ({ stage, state, date, approval, verified: !bad.has(stage) }));
  const at = stages.findIndex((x) => x.stage === status.current);
  const first = stages.findIndex((x) => !x.verified);
  const earlier = first >= 0 && (at < 0 || first < at);
  return { current: earlier ? stages[first].stage : status.current, stages, unverified: stages.filter((x) => !x.verified).length };
}

async function cmdList(args, ctx) {
  const o = parseArgs(args, { repo: "value", checkout: "value", json: "flag" });
  if (o._.length) throw new UsageError("usage: studio product list [--json]");
  if (o.json) {
    // One JSON document on stdout either way, so a reader never has to parse prose.
    try {
      ctx.out(JSON.stringify({ ok: true, ...(await productList({ env: ctx.env, repo: o.repo, checkout: o.checkout })) }));
      return 0;
    } catch (e) {
      if (!(e instanceof Refusal)) throw e;
      ctx.out(JSON.stringify({ ok: false, ...(e.code ? { code: e.code } : {}), message: shown(homeAsTilde(e.message, ctx.env.HOME ?? homedir()), 500) }));
      return 1;
    }
  }
  const co = locateCheckout({ repos: ctx.env.STUDIO_REPOS, repo: o.repo, checkout: o.checkout, env: ctx.env });
  const all = productStatuses(co.dir, kickoffWorktrees(co.dir), await kickoffHolds(co.dir));
  if (!all.size) {
    ctx.out(`no products yet in ${co.repo}. Start one with: ${CLI} product new <name>`);
    return 0;
  }
  for (const p of [...all.values()].sort((a, b) => (a.name < b.name ? -1 : 1))) {
    const stage = !p.hasStatus ? "no STATUS.md" : p.status?.ok ? p.status.current : "STATUS.md malformed";
    ctx.out(`${p.name}\t${stage}\t${p.branch ? `${p.branch} at ${p.where}` : p.where}`);
    if (p.leftover) ctx.out(`        ${leftoverNote(co.dir, p.leftover)}`);
  }
  return 0;
}

/**
 * approvalProblems(stages, name, stateDir, root, loaded) -> problems. STATUS.md is a pointer: a stage's approval ref
 * counts only when it is a question in the Director's question store that was asked for this product (--project
 * <name>) with the action the stage needs (APPROVAL_ACTIONS), offered "approve", and has the accepted answer exactly
 * "approve" (findQuestion's rule: a Telegram answer never counts for a dashboard-tier question; a withdrawn question
 * is never an approval); no other stage uses the same ref; AND it is that gate's fingerprinted approval
 * (lib/approvals.js refProblem): asked with studio product approval request, its approval record stands, and the
 * covered files in the working copy ROOT still match (code "approval-changed" when they do not). One source of
 * truth for `studio product status`, `check` and `list`. loaded: lib/approvals.js loadApprovals, read once.
 */
export function approvalProblems(stages, name, stateDir, root = null, loaded = null) {
  return approvals.withGitCache(() => refProblems(stages, name, stateDir, root, loaded));
}

// wordFor S: the answer a stage's ref must have: the gate's stop word for a stopped stage, else its approve word.
const wordFor = (s) => {
  const def = GATE_DEFS[STAGE_GATE[s.stage]];
  return s.state === STOPPED && def.stopWord ? def.stopWord : def.approveWord;
};

function refProblems(stages, name, stateDir, root, loaded) {
  const out = [];
  const refs = stages.filter((s) => /^Q-\d{1,9}$/.test(s.approval ?? ""));
  if (!refs.length) return out;
  const bad = (s, why, code = "approval-ref") => out.push({ code, where: `STATUS.md stage ${s.stage}`, message: `approval ref ${s.approval} ${why}` });
  const seen = new Map();
  for (const s of refs) {
    if (seen.has(s.approval)) bad(s, `is already the approval of ${seen.get(s.approval)}; every stage needs its own question`);
    else seen.set(s.approval, s.stage);
  }
  if (typeof stateDir !== "string" || !isAbsolute(stateDir)) {
    for (const s of refs) bad(s, "cannot be verified: the question store (STUDIO_STATE_DIR) is not set");
    return out;
  }
  let l = loaded;
  for (const s of refs) {
    const actions = APPROVAL_ACTIONS[s.stage];
    if (!actions) {
      bad(s, "is on a stage that takes no Director approval");
      continue;
    }
    let q = null;
    try {
      q = l ? l.questions.find((x) => x.ref === s.approval) ?? null : findQuestion(stateDir, s.approval);
    } catch {
      q = null;
    }
    if (!q) bad(s, "not found in the question store");
    else if (q.project !== name) bad(s, `belongs to another project (${shown(q.project, 40)}), not ${name}`);
    else if (!actions.includes(q.action)) bad(s, `was asked with --action ${shown(q.action ?? "none", 30)}; ${s.stage} needs --action ${actions.join(" or ")}`);
    else if (!(Array.isArray(q.options) && q.options.includes(GATE_DEFS[STAGE_GATE[s.stage]].approveWord))) bad(s, `did not offer "${GATE_DEFS[STAGE_GATE[s.stage]].approveWord}" as an option (ask with ${CLI} product approval request ${name} ${STAGE_GATE[s.stage]})`);
    else if (q.status === "withdrawn") bad(s, "was withdrawn by the Director, so it is not an approval; ask a new question");
    else if (q.status !== "answered" || !q.answer) bad(s, "is unanswered (or its answer does not count for its tier)");
    else if (q.answer.answer !== wordFor(s)) bad(s, `was answered "${shown(q.answer.answer, 40)}", not ${wordFor(s)}${s.state === STOPPED ? " (a stopped stage names the Director's stop)" : ""}`);
    else {
      let p;
      try {
        l ??= approvals.loadApprovals(stateDir);
        p = approvals.refProblem({ root, name, gate: STAGE_GATE[s.stage], ref: s.approval, loaded: l, cli: CLI, stopped: s.state === STOPPED });
      } catch (e) {
        p = { code: "approval-ref", message: `cannot be verified: ${shown(e instanceof Refusal ? e.message : e?.code ?? "error", 200)}` };
      }
      if (p) bad(s, p.message, p.code);
    }
  }
  return out;
}

/** briefSections(text): the bodies under each "## " heading, whitespace-normalised, keyed by heading. */
function briefSections(text) {
  const out = new Map();
  for (const part of String(text).split(/^## /m).slice(1)) {
    const nl = part.indexOf("\n");
    const head = (nl < 0 ? part : part.slice(0, nl)).trim();
    out.set(head, (nl < 0 ? "" : part.slice(nl)).replace(/\s+/g, " ").trim());
  }
  return out;
}

/**
 * briefState(brief, template) -> "template" | "filled": "filled" only when at least one Director section (every
 * heading of the template except "Assumptions (Product Lead)") has non-empty text that differs from the template's own
 * (whitespace aside). A section that is missing or empty is not content, so a cleared file is "template".
 */
export function briefState(brief, template) {
  const t = briefSections(template);
  const b = briefSections(brief);
  for (const [head, body] of t) {
    if (head.startsWith("Assumptions")) continue;
    const got = b.get(head);
    if (got && got !== body) return "filled";
  }
  return "template";
}

// ---------- the brief from structured input (--brief-stdin, the Console's New product form) ----------

/**
 * BRIEF_FIELDS: the input keys and the template headings they fill, in the template's order. Only the
 * Director's sections: the title and "Assumptions (Product Lead)" are never written from input.
 */
export const BRIEF_FIELDS = Object.freeze({
  what: "What it is",
  who: "Who it is for",
  job: "The job it does",
  launched: 'What "launched" means',
  constraints: "Constraints",
  questions: "Open questions",
});
/** BRIEF_LIMITS: code points per field after normalisation, and bytes of the whole JSON input on stdin (6 fields x 20,000 code points x 4 bytes = 480,000, plus JSON overhead: 1 MiB covers it). */
export const BRIEF_LIMITS = Object.freeze({ field: 20000, input: 1024 * 1024 });
/** BRIEF_LEAD: the fixed line before the Director's text in a section, so a reader can tell it is data. */
export const BRIEF_LEAD = "Director's text:";

// Removed from every field: C0 and C1 controls except LF (a tab becomes a space first), DEL, bidi
// controls and marks, zero-width characters and the byte order mark, the word joiner.
const BRIEF_STRIP = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u061c\u200b-\u200f\u202a-\u202e\u2060\u2066-\u2069\ufeff]/g;
const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g;

/**
 * normalizeBriefText(s) -> the text as it is written: lone surrogates dropped, CRLF, CR, U+2028 and U+2029
 * as LF, tabs as spaces, controls, bidi and zero-width characters removed, NFC, no trailing whitespace on
 * any line, no blank lines before or after.
 */
export function normalizeBriefText(s) {
  const text = String(s)
    .replace(LONE_SURROGATE, "")
    .replace(/\r\n?|[\u2028\u2029]/g, "\n")
    .replace(/\t/g, " ")
    .replace(BRIEF_STRIP, "")
    .normalize("NFC");
  // Linear: a regex for trailing blanks or newlines backtracks quadratically on a long run of them.
  return trimNewlines(text.split("\n").map(trimEndBlank).join("\n"));
}

const BLANK = /[^\S\n]/;
/** trimEndBlank(line): the line without trailing whitespace (anything \s but a line feed), in one pass from the end. */
function trimEndBlank(line) {
  let end = line.length;
  while (end > 0 && BLANK.test(line[end - 1])) end--;
  return end === line.length ? line : line.slice(0, end);
}
function trimNewlines(text) {
  let start = 0;
  let end = text.length;
  while (start < end && text[start] === "\n") start++;
  while (end > start && text[end - 1] === "\n") end--;
  return text.slice(start, end);
}
/** BRIEF_RAW_MAX: the longest raw field (UTF-16 units) that is normalised at all; longer is refused first, so no input makes the cleaning slow. */
export const BRIEF_RAW_MAX = 4 * BRIEF_LIMITS.field;

/**
 * escapeBriefLine(line): nothing in the Director's text can start Markdown structure. At the start of the
 * line (after any indentation and list markers) "#", ">", "|", "<", "[" (a link reference definition), a
 * code fence (``` or ~~~) or a setext underline (a run of "=" or "-") gets a backslash; so does "<" before a
 * letter, "!", "/" or "?" anywhere that is not already escaped (an even number of backslashes before it
 * leaves it live), so no inline HTML or comment. Markdown shows each escaped character as itself.
 */
export function escapeBriefLine(line) {
  // A whole line of "=" or "-" (a setext underline, also a list marker) first, before list markers are read.
  if (/^\s*(?:=+|-+)$/.test(line)) return line.replace(/^(\s*)/, "$1\\");
  const m = /^((?:\s*(?:[-+*]|\d{1,9}[.)])(?:\s+|$))*\s*)(.*)$/s.exec(line);
  let rest = m[2];
  if (/^(?:[#>|<[]|```|~~~)/.test(rest) || /^(?:=+|-+)$/.test(rest)) rest = `\\${rest}`;
  // A "<" after an even number of backslashes (none, or escaped backslashes) is live: escape it.
  return `${m[1]}${rest}`.replace(/(?<!\\)((?:\\\\)*)<(?=[A-Za-z!/?])/g, "$1\\<");
}

/**
 * checkBriefFields(input) -> { fields: { key: text }, errors: [{ key, message }] }. input must be a plain
 * object of BRIEF_FIELDS keys to strings; an unknown key, a value that is not a string or a field over
 * BRIEF_LIMITS.field code points (after normalisation) is an error. Missing keys are empty.
 */
export function checkBriefFields(input) {
  const errors = [];
  const fields = Object.fromEntries(Object.keys(BRIEF_FIELDS).map((k) => [k, ""]));
  if (!input || typeof input !== "object" || Array.isArray(input)) return { fields, errors: [{ key: null, message: "the brief must be one JSON object of section keys to text" }] };
  for (const key of Object.keys(input)) {
    if (!Object.hasOwn(BRIEF_FIELDS, key)) {
      errors.push({ key: null, message: `unknown brief key ${shown(key, 40)}; the keys are ${Object.keys(BRIEF_FIELDS).join(", ")}` });
      continue;
    }
    const v = input[key];
    if (typeof v !== "string") {
      errors.push({ key, message: `${BRIEF_FIELDS[key]}: the text must be a string` });
      continue;
    }
    if (v.length > BRIEF_RAW_MAX) {
      errors.push({ key, message: `${BRIEF_FIELDS[key]}: ${v.length.toLocaleString("en-US")} characters; at most ${BRIEF_LIMITS.field.toLocaleString("en-US")}` });
      continue;
    }
    const text = normalizeBriefText(v);
    const n = [...text].length;
    if (n > BRIEF_LIMITS.field) errors.push({ key, message: `${BRIEF_FIELDS[key]}: ${n} characters; at most ${BRIEF_LIMITS.field}` });
    else fields[key] = text;
  }
  return { fields, errors };
}

/** briefHeadings(text): every "## " heading in order, duplicates kept (briefSections' split). */
const briefHeadings = (text) => String(text).split(/^## /m).slice(1).map((part) => (part.indexOf("\n") < 0 ? part : part.slice(0, part.indexOf("\n"))).trim());
// atxLines: every line a Markdown reader takes as an ATX heading (up to three spaces, 1 to 6 "#"). CR is a
// line ending to Markdown, and U+2028/U+2029 to the section split, so all of them end a line here.
const atxLines = (text) => String(text).split(/\r\n?|[\n\u2028\u2029]/).filter((l) => /^ {0,3}#{1,6}(?:\s|$)/.test(l));

/**
 * renderBrief(template, fields) -> brief.md: the rendered template (title and date already filled) with each
 * non-empty field under its heading, after BRIEF_LEAD, line by line through escapeBriefLine. An empty field
 * keeps the template's own text. Refuses (nothing is written) unless the result has exactly the template's
 * headings in order, no other heading, is "filled" exactly when a field has text, and fits CHECK_LIMITS.fileBytes.
 */
export function renderBrief(template, fields) {
  const lines = String(template).split("\n");
  const heads = [...lines.keys()].filter((i) => lines[i].startsWith("## "));
  for (const head of Object.values(BRIEF_FIELDS)) {
    if (heads.filter((i) => lines[i].slice(3).trim() === head).length !== 1) throw new Refusal(`the brief template has no single "## ${head}" heading; it does not match this version of studio`);
  }
  const out = [];
  let skipTo = -1;
  for (let i = 0; i < lines.length; i++) {
    if (i < skipTo) continue;
    out.push(lines[i]);
    if (!lines[i].startsWith("## ")) continue;
    const key = Object.keys(BRIEF_FIELDS).find((k) => BRIEF_FIELDS[k] === lines[i].slice(3).trim());
    if (!key || !fields[key]) continue;
    skipTo = heads.find((h) => h > i) ?? lines.length;
    out.push("", BRIEF_LEAD, "", ...fields[key].split("\n").map(escapeBriefLine), "");
  }
  const text = out.join("\n");
  const want = briefHeadings(template);
  const got = briefHeadings(text);
  if (got.length !== want.length || got.some((h, i) => h !== want[i])) throw new Refusal("the brief would not have exactly the template's sections; nothing was written");
  const atx = atxLines(text);
  const atxWant = atxLines(template);
  if (atx.length !== atxWant.length || atx.some((l, i) => l !== atxWant[i])) throw new Refusal("the brief would have a heading of its own; nothing was written");
  const filled = Object.values(fields).some(Boolean);
  if (briefState(text, template) !== (filled ? "filled" : "template")) throw new Refusal("the brief's text did not come out as the Director's sections; nothing was written");
  if (Buffer.byteLength(text) >= CHECK_LIMITS.fileBytes) throw new Refusal(`the brief would be larger than ${CHECK_LIMITS.fileBytes} bytes`);
  return text;
}

/** readStdin(stream, max) -> the whole input as UTF-8; refuses more than max bytes, or a terminal. */
export async function readStdin(stream, max = BRIEF_LIMITS.input) {
  if (stream.isTTY) throw new UsageError(`--brief-stdin reads the brief as JSON from a pipe, not from the terminal (keys: ${Object.keys(BRIEF_FIELDS).join(", ")})`);
  const chunks = [];
  let size = 0;
  for await (const chunk of stream) {
    size += chunk.length;
    if (size > max) {
      stream.destroy?.();
      throw new Refusal(`the brief on stdin is larger than ${max} bytes`);
    }
    chunks.push(Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString("utf8");
}

/** briefFromInput(text, template) -> { text: brief.md, sections }: from the JSON on stdin; UsageError on bad input. */
export function briefFromInput(text, template) {
  let input;
  try {
    input = JSON.parse(text);
  } catch {
    throw new UsageError("--brief-stdin: the input is not JSON");
  }
  const { fields, errors } = checkBriefFields(input);
  if (errors.length) throw new UsageError(`--brief-stdin: ${errors.map((e) => e.message).join("; ")}`);
  if (!Object.values(fields).some(Boolean)) throw new UsageError("--brief-stdin: every section is empty; leave the flag out to start from the template");
  return { text: renderBrief(template, fields), sections: Object.values(fields).filter(Boolean).length };
}

/**
 * cmdDocs: studio product docs <name> [id] [--json]: one document of the product (the brief by default), read from the
 * working copy that holds it (resolveProduct) by lib/product-docs.js. --json: { ok, name, location, present, doc }
 * (doc: { id, file, label, text } or { ..., problem }) for Studio Console, which renders the text escaped.
 */
async function cmdDocs(args, ctx) {
  const o = parseArgs(args, { repo: "value", checkout: "value", json: "flag" });
  const [name, id = "brief", ...more] = o._;
  if (!name || validateName(name) || more.length || !DOC_IDS.includes(id)) throw new UsageError(`usage: studio product docs <name> [${DOC_IDS.join("|")}] [--repo owner/name] [--json]`);
  let r;
  try {
    // A Product Lead session reads its own product's documents only.
    const own = ctx.env.STUDIO_PRODUCT_LEAD_PRODUCT;
    if (typeof own === "string" && own !== "" && own !== name) throw new Refusal(`this Product Lead session works on ${shown(own, 40)}: it reads that product's documents only`, "other-product");
    const { co, root } = await resolveProduct(name, o, ctx);
    r = { ok: true, name, location: root === co.dir ? "main" : "kickoff", present: docsPresent(root, name), doc: readDoc(root, name, id) };
  } catch (e) {
    if (!o.json || !(e instanceof Refusal)) throw e;
    ctx.out(JSON.stringify({ ok: false, ...(e.code ? { code: e.code } : {}), message: shown(homeAsTilde(e.message, ctx.env.HOME ?? homedir()), 500) }));
    return 1;
  }
  if (o.json) {
    ctx.out(JSON.stringify(r));
    return r.doc.text === undefined ? 1 : 0;
  }
  if (r.doc.text === undefined) throw new Refusal(`${r.doc.file}: ${DOC_PROBLEMS[r.doc.problem]}`, r.doc.problem);
  // Agent-written text: no control, escape, bidi or invisible character reaches the terminal.
  ctx.out(terminalText(r.doc.text).replace(/\n$/, ""));
  return 0;
}
const DOC_PROBLEMS = { "unsafe-folder": "its folder is missing or reached through a symbolic link", missing: "it does not exist yet", "not-a-file": "it is not a regular file (a symbolic link is refused)", "too-large": `it is larger than ${DOC_MAX / 1024} KiB`, "not-utf8": "it is not UTF-8 text" };

async function cmdStatus(args, ctx) {
  const o = parseArgs(args, { repo: "value", checkout: "value" });
  if (o._.length !== 1 || validateName(o._[0])) throw new UsageError("usage: studio product status <name>");
  const name = o._[0];
  const { co, root } = await resolveProduct(name, o, ctx);
  const file = join(root, "docs", "products", name, "STATUS.md");
  const st = lstatSync(file, { throwIfNoEntry: false });
  // The working copy this command read and verified (resolveProduct), so a difference between a Product Lead session
  // and the Console (a leftover kickoff worktree) is visible.
  ctx.out(`product ${name} at ${homeAsTilde(root, ctx.env.HOME ?? homedir())}`);
  const leftover = root !== co.dir && safeDir(co.dir, `docs/products/${name}`) ? kickoffWorktrees(co.dir).get(name) : null;
  if (leftover) ctx.out(`note    ${leftoverNote(co.dir, leftover)}`);
  if (!st || !st.isFile()) {
    ctx.out(`STATUS.md is missing. Re-run: ${CLI} product new ${name}`);
    return 1;
  }
  const s = parseStatus(readFileSync(file, "utf8"), name);
  ctx.out(`look    character ${shown(s.fields.character ?? "?", 20)}, accent ${shown(s.fields.accent ?? "?", 20)}`);
  for (const x of s.stages) ctx.out(`stage   ${x.stage}: ${shown(x.state, 30)}${x.date ? `, ${shown(x.date, 12)}` : ""}${x.approval ? `, ${shown(x.approval, 12)}` : ""}`);
  ctx.out(`current ${s.current ?? "unknown"}`);
  const briefFile = join(root, "docs", "products", name, "brief.md");
  const bst = lstatSync(briefFile, { throwIfNoEntry: false });
  if (!bst || !bst.isFile()) ctx.out("brief   missing");
  else if (bst.size > CHECK_LIMITS.fileBytes) ctx.out("brief   too large");
  else ctx.out(`brief   ${briefState(readFileSync(briefFile, "utf8"), readFileSync(join(ctx.templates ?? TEMPLATES, "brief.md"), "utf8"))}`);
  // The Validation research (lib/research-state.js): what the Product Lead and the Director wait for at that stage.
  if (typeof ctx.env.STUDIO_STATE_DIR === "string" && isAbsolute(ctx.env.STUDIO_STATE_DIR)) {
    try {
      ctx.out(`research ${researchStatusLine(readResearchStatus(ctx.env.STUDIO_STATE_DIR, name))}`);
    } catch {
      ctx.out("research unknown (the research state cannot be read)");
    }
  }
  // The current slice of studio product pr (lib/product-pr-state.js; a damaged file says so, never throws).
  if (typeof ctx.env.STUDIO_STATE_DIR === "string" && isAbsolute(ctx.env.STUDIO_STATE_DIR)) {
    const { readSlices, statusLine } = await import("./product-pr-state.js");
    const line = statusLine(readSlices(ctx.env.STUDIO_STATE_DIR, name));
    if (line) ctx.out(`pr      ${line}`);
  }
  if (s.stopped) ctx.out("stopped the Director answered no-go at Validation: nothing after it starts until the Director decides again");
  // A Product Lead session started with Remote Control (lib/product-lead.js sets it in the pane): the Product Lead skill reads it here.
  if (ctx.env.STUDIO_PRODUCT_LEAD_REMOTE === "1") ctx.out("remote  requested: this Product Lead session was started with Remote Control (STUDIO_PRODUCT_LEAD_REMOTE=1)");
  for (const e of s.errors) ctx.out(`problem ${shown(e, 200)}`);
  const refs = approvalProblems(s.stages, name, ctx.env.STUDIO_STATE_DIR, root);
  for (const p of refs) ctx.out(`problem ${shown(p.message, 200)}`);
  return s.ok && !refs.length ? 0 : 1;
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

/**
 * runCheck(co, root, name, ctx) -> { input, problems, ds }: one root for everything (resolveProduct): the files are
 * read from it and the approvals verified against it.: the whole product check, with /ds/ links validated
 * against the design system as committed on origin's default branch (what the preview serves).
 */
function runCheck(co, root, name, ctx) {
  const branch = defaultBranch(co.dir);
  const ds = originDesignSystem(co.dir, branch);
  const input = loadProduct(root, name, { designSystemFiles: ds.files });
  const stages = parseStatus(readStatus(root, name), name).stages;
  const problems = [...checkProduct(input), ...lookProblems(input.status, designSystem(root)), ...approvalProblems(stages, name, ctx.env.STUDIO_STATE_DIR, root)];
  return { input, problems, ds };
}

function readStatus(root, name) {
  const file = join(root, "docs", "products", name, "STATUS.md");
  if (!safeDir(root, `docs/products/${name}`)) return null;
  const st = lstatSync(file, { throwIfNoEntry: false });
  return st && st.isFile() && st.size <= 64 * 1024 ? readFileSync(file, "utf8") : null;
}

async function cmdCheck(args, ctx) {
  const o = parseArgs(args, { repo: "value", checkout: "value" });
  if (o._.length !== 1 || validateName(o._[0])) throw new UsageError("usage: studio product check <name>");
  const name = o._[0];
  const { co, root } = await resolveProduct(name, o, ctx);
  const { input, problems } = runCheck(co, root, name, ctx);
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
    if (typeof target !== "string" || seen.has(target)) return;
    const [page, state, extra] = target.split("#");
    if (extra !== undefined || !PAGE_RE.test(page) || (state !== undefined && !STATE_FRAGMENT_RE.test(state))) return;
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

/**
 * agentShotsDir(root, name, outDir): in an agent session (a Product Lead too), screenshots go only into a folder below
 * docs/products/<name>/ of the product's own working copy, and no folder on the way there may be a symbolic link,
 * so a session cannot have the studio write files anywhere else on the machine.
 */
export function agentShotsDir(root, name, outDir) {
  const where = `docs/products/${name}/`;
  for (const r of new Set([root, realpathSync(root)])) {
    const rel = relative(join(r, "docs", "products", name), outDir);
    if (!rel || rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) continue;
    let p = r;
    for (const seg of relative(r, outDir).split(sep)) {
      p = join(p, seg);
      const st = lstatSync(p, { throwIfNoEntry: false });
      if (!st) break;
      if (st.isSymbolicLink() || !st.isDirectory()) throw new Refusal(`--screenshots: ${p} is not a plain folder; in an agent session screenshots go only into a folder below ${where} of the product`);
    }
    return;
  }
  throw new Refusal(`--screenshots: in an agent session screenshots go only into a folder below ${where} in ${root}, for example ${where}screenshots`);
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
  const { co, root } = await resolveProduct(name, o, ctx);
  const rel = `products/${name}/prototype`;
  if (!safeDir(root, rel)) throw new Refusal(`${rel} is missing in ${root} (or is a symbolic link). The Product Lead writes it in the spec and prototype stage`);
  // The check runs first: nothing is served (or rendered) unless the prototype passes it.
  const checked = runCheck(co, root, name, ctx);
  const { input, ds } = checked;
  // A lapsed approval, or one under review by a newer open request, does not stop the preview: showing the files is
  // how they get approved (again).
  const soft = new Set(["approval-changed", "approval-under-review"]);
  const problems = checked.problems.filter((p) => !soft.has(p.code));
  for (const p of checked.problems) if (soft.has(p.code)) ctx.err(`warning ${shown(p.where, 60)}: ${shown(p.message, 300)}${p.code === "approval-under-review" ? " (the earlier approval no longer counts)" : ""}`);
  if (problems.length) {
    ctx.out(formatProblems(problems));
    throw new Refusal(`${problems.length} problem${problems.length === 1 ? "" : "s"} in ${name}: the preview serves only a prototype that passes ${CLI} product check ${name}`);
  }
  let chrome = null;
  let outDir = null;
  if (o.screenshots !== undefined) {
    outDir = resolve(ctx.cwd, o.screenshots);
    if (agentMarkers(ctx.env).length) agentShotsDir(root, name, outDir);
    chrome = findChrome(ctx.env);
    if (!chrome) {
      ctx.out("skip    screenshots: Chrome or Chromium is not installed (brew install --cask google-chrome), or STUDIO_CHROME is not an executable");
      return 1;
    }
  }
  // Served from memory: the exact bytes the check validated, and origin's design system. The preview gets its own
  // copy of the bytes, which nothing else holds, so what it serves cannot change for the life of the process; the
  // match line below is computed from that same copy.
  const designSystem = readDesignSystem(co.dir, ds.blobs);
  const served = new Map([...input.snapshot].map(([k, b]) => [k, Buffer.from(b)]));
  // Fails closed: a comparison that cannot run refuses the preview.
  const match = approvals.previewLine(approvals.previewMatch({ root, name, snapshot: served, stateDir: ctx.env.STUDIO_STATE_DIR }));
  const p = await startPreview({ files: served, designSystem, port });
  ctx.out(`Prototype of ${name}: ${p.url}`);
  ctx.out(`Served on this machine only (127.0.0.1), with the design system as committed on origin/${defaultBranch(co.dir)}.`);
  ctx.out("It shows the prototype as it was when this command started and checked it; changes appear only after a restart. Stop with Ctrl-C.");
  ctx.out(match.text);
  if (match.warn) ctx.err(match.text);
  if (o.screenshots === undefined) {
    ctx.out("Press Ctrl-C to stop the preview.");
    ctx.onServe?.(p);
    return new Promise(() => {});
  }
  try {
    const pages = shotPages(input.map, input.files);
    if (!pages.length) {
      ctx.out("skip    screenshots: the prototype has no pages");
      return 1;
    }
    const r = await screenshots({ baseUrl: `http://127.0.0.1:${p.port}`, port: p.port, pages, outDir, chrome, runner: ctx.chromeRunner, log: ctx.out, note: match.text });
    if (r.blocked?.length) ctx.out(`blocked ${r.blocked.length} request${r.blocked.length === 1 ? "" : "s"} outside the preview while rendering (first: ${shown(r.blocked[0], 120)})`);
    for (const f of r.failed.slice(0, 5)) ctx.out(`failed  ${shown(f.target, 80)} ${f.mode} ${f.width}${f.error ? `: ${shown(f.error, 120)}` : ""}`);
    if (!r.replaced) {
      ctx.out(`kept    the previous screenshots in ${outDir}: ${r.failed.length} of ${r.failed.length + r.shots.length} could not be rendered${r.blocked?.length ? ", or a request was blocked" : ""}, so nothing was replaced`);
      return 1;
    }
    ctx.out(`wrote   ${r.shots.length} screenshots, index.md and shots.json to ${outDir}${r.removed?.length ? `; removed ${r.removed.length} from the previous set that are no longer screens` : ""}`);
    return 0;
  } finally {
    await p.close();
  }
}

// ---------- Product Lead sessions (lib/product-lead.js) ----------

// productLeadCommand(sub, args, ctx): start | attach | stop | sessions | accept-check-files. lib/product-lead.js is loaded
// only here, so the other subcommands never load it. Its refusals become this command's refusals (exit 1); with
// --json, start, sessions and accept-check-files print one JSON document ({ok, code?, message?}) for Studio Console.
const PRODUCT_LEAD_SPECS = {
  start: { repo: "value", checkout: "value", detach: "flag", json: "flag", source: "value", device: "value", remote: "flag", "no-remote": "flag" },
  stop: { source: "value", device: "value" },
  sessions: { json: "flag", pending: "flag" },
  "accept-check-files": { repo: "value", checkout: "value", json: "flag", source: "value", device: "value", expect: "value" },
};
const PRODUCT_LEAD_USAGE = { start: " <name> [--detach] [--json] [--remote | --no-remote]", sessions: " [--json [--pending]]", "accept-check-files": " <name> [--expect sha256:<digest>] [--json]" };
async function productLeadCommand(sub, args, ctx) {
  const p = await import("./product-lead.js");
  const o = parseArgs(args, PRODUCT_LEAD_SPECS[sub] ?? {});
  const usage = `usage: studio product ${sub}${PRODUCT_LEAD_USAGE[sub] ?? " <name>"}`;
  // --source is the Console's: console, or console-remote with --device <the allowlisted device's name> over
  // Tailscale; at a terminal it is cli. Nothing else is recorded. The Product Lead refuses all three in an agent session.
  if (o.source !== undefined && !p.ACCEPT_SOURCES.includes(o.source)) throw new UsageError(usage);
  if (o.source === "console-remote" ? !p.DEVICE_NAME_RE.test(o.device ?? "") : o.device !== undefined) throw new UsageError(usage);
  const source = { via: o.source ?? "cli", ...(o.device !== undefined ? { device: o.device } : {}) };
  if (o.expect !== undefined && !p.DIGEST_RE.test(o.expect)) throw new UsageError(usage);
  // --remote / --no-remote: this start only, over STUDIO_PRODUCT_LEAD_REMOTE_CONTROL; never both.
  if (o.remote && o["no-remote"]) throw new UsageError(usage);
  const remote = o.remote ? { remote: true } : o["no-remote"] ? { remote: false } : {};
  if (sub === "sessions" ? o._.length !== 0 : o._.length !== 1 || validateName(o._[0]) || !NAME_RE.test(o._[0])) throw new UsageError(usage);
  const name = o._[0];
  const fail = (e) => {
    if (e instanceof p.ProductLeadRefusal || e instanceof p.CatalogueError || e instanceof p.GuardError || e?.name === "PermissionsError") return new Refusal(e.message, e.code ?? null);
    return e;
  };
  if (o.json) {
    try {
      if (sub === "sessions") ctx.out(JSON.stringify({ ok: true, sessions: p.sessions(ctx, { pending: Boolean(o.pending) }) }));
      else if (sub === "accept-check-files" && o.expect === undefined) {
        ctx.out(JSON.stringify({ ok: true, accepted: false, ...p.pendingCheckFiles({ name, repo: o.repo, checkout: o.checkout }, ctx, productLeadDeps(ctx)) }));
      } else if (sub === "accept-check-files") {
        const r = await p.acceptCheckFiles({ name, repo: o.repo, checkout: o.checkout, ...source, expect: o.expect }, ctx, productLeadDeps(ctx));
        ctx.out(JSON.stringify({ ok: true, accepted: true, changed: r.changed.length, ...(r.old ? { old: r.old } : {}) }));
      } else {
        const r = await p.start({ name, repo: o.repo, checkout: o.checkout, ...source, ...remote }, ctx, productLeadDeps(ctx));
        ctx.out(JSON.stringify({ ok: true, session: r.session, remoteControl: r.remote ? "requested" : "off", remote: r.remote, ...(r.remoteNote ? { remoteNote: r.remoteNote } : {}) }));
      }
      return 0;
    } catch (e) {
      // Every failure answers in JSON with its message, an unexpected one too (code "error"): the Console shows the
      // message, so "run it in a terminal to see why" is never all it can say.
      const r = fail(e);
      const message = shown(homeAsTilde(String(r?.message ?? r), ctx.env.HOME ?? homedir()), 500);
      ctx.out(JSON.stringify({ ok: false, ...(r instanceof Refusal ? (r.code ? { code: r.code } : {}) : { code: "error" }), message }));
      return 1;
    }
  }
  try {
    if (sub === "sessions") {
      const list = p.sessions(ctx);
      if (!list.length) ctx.out(`no Product Lead sessions. Start one with: ${CLI} product start <name>`);
      for (const s of list) ctx.out(`${s.name}\tstarted ${s.started.slice(0, 16).replace("T", " ")} UTC\t${s.state}${s.remoteControl ? `\tremote control: ${s.remoteControl}` : ""}${s.guard ? `\tchecks ask: ${s.guard.files.length ? `it changed ${p.changedText(s.guard.files)}` : "the guard could not confirm a command"}` : ""}`);
      return 0;
    }
    if (sub === "stop") {
      p.stop(name, ctx, source);
      ctx.out(`stopped the Product Lead session for ${name}`);
      return 0;
    }
    if (sub === "attach") return p.attach(name, ctx);
    if (sub === "accept-check-files" && o.expect === undefined) {
      // No blind accept: show what changed, and the exact command that accepts that and nothing else.
      const v = p.pendingCheckFiles({ name, repo: o.repo, checkout: o.checkout }, ctx, productLeadDeps(ctx));
      if (!v.files.length && !v.more && !v.old) {
        ctx.out(`the check files of ${name} are as the checks guard's baseline has them: nothing to accept`);
        return 0;
      }
      if (v.old) ctx.out(`${p.OLD_TEXT[v.old]}, so accepting takes every check file as it is now.`);
      ctx.out(`the check files of ${name} that differ from the checks guard's baseline:`);
      for (const f of v.labels) ctx.out(`  ${f}`);
      ctx.out("If you agree with these changes, accept exactly them (nothing is accepted yet):");
      ctx.out(`  ${CLI} product accept-check-files ${name} --expect ${v.digest}`);
      return 0;
    }
    if (sub === "accept-check-files") {
      const r = await p.acceptCheckFiles({ name, repo: o.repo, checkout: o.checkout, ...source, expect: o.expect }, ctx, productLeadDeps(ctx));
      const shownList = r.changed.filter(p.validLabel);
      if (r.old) ctx.out(`${p.OLD_TEXT[r.old]}; accepted the check files of ${name} as they are now`);
      else ctx.out(r.changed.length ? `accepted the check files of ${name} as they are now; they had changed: ${p.changedText(shownList, r.changed.length - shownList.length)}` : `accepted the check files of ${name} as they are now (nothing had changed)`);
      ctx.out("The Product Lead's check commands run without asking again until these files change. A running Product Lead keeps running.");
      return 0;
    }
    const r = await p.start({ name, repo: o.repo, checkout: o.checkout, ...source, ...remote }, ctx, productLeadDeps(ctx));
    for (const n of r.notes) ctx.out(`note    ${n}`);
    ctx.out(`started the Product Lead for ${name} in ${r.worktree} (tmux session ${r.session})`);
    ctx.out("A fresh worktree first shows Claude Code's folder-trust prompt; answer it once at the terminal.");
    ctx.out(`Attach: ${CLI} product attach ${name}   (detach again with Ctrl-b d; it keeps running)`);
    ctx.out(`Stop:   ${CLI} product stop ${name}`);
    if (o.detach) return 0;
    return p.attach(name, ctx);
  } catch (e) {
    throw fail(e);
  }
}

/**
 * kickoffCheckout(name, env, lead) -> { repo, dir }: the checkout studio product commit and install act on. The
 * one the Product Lead session for <name> was started for (its record in the state folder), checked again as a managed
 * checkout. Without a record: refused in an agent session (a Product Lead always has one); the Director at a terminal
 * gets the usual resolution, which refuses when several product monorepos are configured.
 */
export function kickoffCheckout(name, env, lead) {
  let rec = null;
  if (lead.plainPath(env.STUDIO_STATE_DIR)) {
    try {
      rec = lead.readTarget(env.STUDIO_STATE_DIR, name);
    } catch (e) {
      throw new Refusal(e.message, e.code ?? null);
    }
  }
  if (!rec) {
    const m = agentMarkers(env);
    if (m.length) throw new Refusal(`no Product Lead session was started for ${name}, so there is no checkout to act on (an agent session: ${m.join(", ")} set). The Director starts one with ${CLI} product start ${name}`, "no-session");
    return locateCheckout({ repos: env.STUDIO_REPOS, env });
  }
  const co = locateCheckout({ repos: env.STUDIO_REPOS, repo: rec.repo, checkout: rec.checkout, env });
  if (co.dir !== rec.checkout || co.repo.toLowerCase() !== rec.repo.toLowerCase()) throw new Refusal(`the checkout recorded for the Product Lead of ${name} (${rec.checkout}) is no longer ${rec.repo}; start the Product Lead again`, "target");
  return co;
}

/**
 * resolveProduct(name, o, ctx) -> { co, root }: the ONE working copy a command reads the product from, verifies its
 * approvals against and fingerprints. Resolved once per command and passed down. One order, at a terminal, in the
 * Console (through studio product list) and in agent sessions alike: the product's kickoff worktree whenever it
 * exists, passes lib/product-lead-tools.js kickoffWorktree (the checks of studio product commit) and holds the product;
 * else the main checkout once the product is there; else refused (with the kickoff worktree's problem, if it had
 * one). The current folder never decides. Which checkout: --repo/--checkout or the configured one at a terminal; in
 * an agent session (agentMarkers) --repo and --checkout are refused and the checkout is the one the Product Lead session
 * was started for (its record; without one, the configured checkout).
 */
async function resolveProduct(name, o, ctx) {
  const m = agentMarkers(ctx.env);
  const [t, lead] = await Promise.all([import("./product-lead-tools.js"), import("./product-lead.js")]);
  let co;
  if (!m.length) co = locateCheckout({ repos: ctx.env.STUDIO_REPOS, repo: o.repo, checkout: o.checkout, env: ctx.env });
  else {
    if (o.repo !== undefined || o.checkout !== undefined) throw new Refusal(`--repo and --checkout are refused in an agent session (${m.join(", ")} set): the product is read from the checkout the Product Lead was started for`, "agent-path");
    try {
      co = kickoffCheckout(name, ctx.env, lead);
    } catch (e) {
      if (e?.code !== "no-session") throw e;
      co = locateCheckout({ repos: ctx.env.STUDIO_REPOS, env: ctx.env });
    }
  }
  let problem = null;
  if (lstatSync(worktreePath(co.dir, name), { throwIfNoEntry: false })) {
    try {
      const { wt } = t.kickoffWorktree(co.dir, name, lead);
      if (safeDir(wt, `docs/products/${name}`)) return { co, root: wt };
    } catch (e) {
      if (!(e instanceof Refusal)) throw e;
      problem = e;
    }
  }
  if (safeDir(co.dir, `docs/products/${name}`)) return { co, root: co.dir };
  if (problem) throw problem;
  throw new Refusal(`no product ${name} (no docs/products/${name} in its kickoff worktree or in ${co.dir}). Start it with: ${CLI} product new ${name}`, "no-product");
}

// kickoffCommand(sub, args, ctx): commit <name> -m <message> | install <name>, the Product Lead's way to commit and to
// install dependencies (lib/product-lead-tools.js). Exactly these arguments, no options: the Product Lead's allow rule is
// that shape, and nothing else reaches git or npm.
async function kickoffCommand(sub, args, ctx) {
  const usage = sub === "commit" ? "usage: studio product commit <name> -m <message>" : "usage: studio product install <name>";
  const name = args[0];
  if (sub === "commit" ? args.length !== 3 || args[1] !== "-m" : args.length !== 1) throw new UsageError(usage);
  if (typeof name !== "string" || validateName(name) || !NAME_RE.test(name)) throw new UsageError(usage);
  const [t, lead] = await Promise.all([import("./product-lead-tools.js"), import("./product-lead.js")]);
  const co = kickoffCheckout(name, ctx.env, lead);
  if (sub === "commit") {
    const r = t.commitKickoff({ co: co.dir, name, message: args[2], lead });
    ctx.out(r.nothing ? `nothing to commit on ${r.branch}: the worktree matches its last commit` : `committed ${r.sha} on ${r.branch} (not pushed)`);
    // A warning, never a refusal: the commit stands; the Product Lead asks for the lapsed approval again.
    if (!r.nothing && r.wt) for (const w of approvals.commitWarnings({ root: r.wt, name, stateDir: ctx.env.STUDIO_STATE_DIR, cli: CLI })) ctx.out(`warning ${w}`);
    return 0;
  }
  const r = await t.installKickoff({ co: co.dir, name, lead, env: ctx.env, npm: ctx.npm ?? "npm" });
  if (r.output) ctx.out(r.output.length > 4000 ? `[...]\n${r.output.slice(-4000)}` : r.output);
  if (r.code !== 0) throw new Refusal(`npm ci exited with ${r.code}; nothing else was run`, "install-failed");
  ctx.out(`installed the dependencies of ${co.repo} from package-lock.json (npm ci --ignore-scripts, registry https://registry.npmjs.org/, git off)`);
  return 0;
}

/**
 * researchCommand(args, ctx): studio product research <name> [--note TEXT | --note-file PATH|-] | status <name> |
 * notes <name> | show <name> | stop <name> | login (lib/research.js). The words status, notes, show, stop and login
 * are always the subcommands, so a product with one of those names cannot be researched (studio product new
 * reserves all five). --note and --note-file are the Director's guidance for the run (- reads it from stdin; the
 * Console sends it that way, with --source console); an agent session is refused them before anything is read.
 */
// studio product web-log <name> [--json] [--limit N]: what the Product Lead's web hook decided in its sessions
// (lib/product-lead-web.js), newest last. Read-only; the record is in the state folder, which the Product Lead
// cannot read, so this is the Director's view.
async function webLogCommand(args, ctx) {
  const usage = "usage: studio product web-log <name> [--json] [--limit N]";
  const o = parseArgs(args, { json: "flag", limit: "value" });
  if (o._.length !== 1 || validateName(o._[0]) || !NAME_RE.test(o._[0])) throw new UsageError(usage);
  if (o.limit !== undefined && !/^[1-9][0-9]{0,3}$/.test(o.limit)) throw new UsageError(usage);
  const limit = o.limit === undefined ? 50 : Number(o.limit);
  const name = o._[0];
  const stateDir = ctx.env.STUDIO_STATE_DIR;
  if (typeof stateDir !== "string" || !isAbsolute(stateDir)) throw new Refusal("STUDIO_STATE_DIR is not set");
  const w = await import("./product-lead-web.js");
  const dir = join(leadRoot(stateDir), name);
  const all = w.readWebLog(dir);
  const use = w.webUse(dir);
  const shownEntries = all.slice(-limit);
  if (o.json) {
    ctx.out(JSON.stringify({ ok: true, name, current: use, total: all.length, entries: shownEntries }));
    return 0;
  }
  if (!all.length) {
    ctx.out(`no web use recorded for ${name}`);
    return 0;
  }
  if (use) ctx.out(`current session: ${use.searches} searches, ${use.reads} page reads allowed, ${use.chars} characters, ${use.refused} refused${use.refusedCap ? " (its refusal limit is reached: every further web call is refused, and not logged)" : ""}`);
  if (all.length > shownEntries.length) ctx.out(`the last ${shownEntries.length} of ${all.length} entries (--limit N shows more)`);
  for (const line of w.formatWebLog(shownEntries)) ctx.out(line);
  return 0;
}

async function researchCommand(args, ctx) {
  const usage = "usage: studio product research <name> [--note TEXT | --note-file PATH|-] [--json] | research status <name> [--json] | research notes <name> [--json] | research show <name> | research stop <name> [--json] | research login";
  const r = await import("./research.js");
  const o = parseArgs(args, { repo: "value", checkout: "value", json: "flag", note: "value", "note-file": "value", source: "value" });
  const noted = o.note !== undefined || o["note-file"] !== undefined;
  if ((noted || o.source !== undefined) && RESEARCH_SUBCOMMANDS.includes(o._[0])) throw new UsageError(usage);
  // A product named like a subcommand (possible before the name was reserved) is refused with the reason.
  if (o._.length === 1 && ["notes", "show", "status", "stop"].includes(o._[0])) throw new UsageError(`${usage}\n"${o._[0]}" is a research subcommand and needs a product name (${CLI} product research ${o._[0]} <name>). A product named ${o._[0]} cannot be researched (the name is reserved for new products): give it another name to research it`);
  const [first, second] = o._;
  const isName = (n) => typeof n === "string" && !validateName(n) && NAME_RE.test(n);
  const fail = (e) => {
    if (!(e instanceof r.ResearchError)) throw e;
    if (o.json) {
      ctx.out(JSON.stringify({ ok: false, code: e.code, error: e.message }));
      return 1;
    }
    throw new Refusal(e.message, e.code);
  };
  try {
    if (first === "login") {
      if (o._.length !== 1 || o.json) throw new UsageError(usage);
      return r.login(ctx);
    }
    if (first === "show") {
      if (o._.length !== 2 || !isName(second) || o.json) throw new UsageError(usage);
      ctx.out(r.show(second, ctx).replace(/\n$/, ""));
      return 0;
    }
    if (first === "stop") {
      if (o._.length !== 2 || !isName(second)) throw new UsageError(usage);
      const res = await r.stop(second, ctx);
      if (o.json) ctx.out(JSON.stringify({ ok: true, status: res.status?.state ?? null, line: r.statusLine(res.status), signalled: res.signalled, requested: res.requested }));
      else {
        ctx.out(res.signalled ? `research ${second}: its worker was signalled to stop` : `research ${second}: no worker process to signal; a stop request was left, which the run honours if its worker starts`);
        ctx.out(`research ${second}: ${r.statusLine(res.status)}`);
      }
      return 0;
    }
    if (first === "notes") {
      if (o._.length !== 2 || !isName(second)) throw new UsageError(usage);
      const list = r.notes(second, ctx);
      if (o.json) ctx.out(JSON.stringify({ ok: true, name: second, notes: list.map(({ runId, at, source, text, sha }) => ({ runId, at, source, text, sha })) }));
      else if (!list.length) ctx.out(`research ${second}: no guidance given yet (add it: ${CLI} product research ${second} --note "...")`);
      else {
        ctx.out(`research ${second}: ${list.length} guidance note${list.length === 1 ? "" : "s"}, newest first (the newest ${PROMPT_NOTES} go to each run)`);
        for (const n of list) {
          ctx.out(`\n${n.at.slice(0, 16).replace("T", " ")} UTC, run ${n.runId}, from ${n.source === "console" ? "Studio Console" : "a terminal"}:`);
          for (const l of n.text.split("\n")) ctx.out(`  ${l}`);
        }
      }
      return 0;
    }
    if (first === "status") {
      if (o._.length !== 2 || !isName(second)) throw new UsageError(usage);
      const s = r.status(second, ctx, { briefSha: committedBriefSha(second, o, ctx, r) });
      if (o.json) ctx.out(JSON.stringify({ ok: true, ...s }));
      else {
        ctx.out(`research ${second}: ${s.line}`);
        if (s.status?.state === "done") ctx.out(`recommendation ${s.status.recommendation}; not in any repository; a Product Lead that reads it with Remote Control puts it in its stored conversation\nread it: ${CLI} product research show ${second}`);
        for (const n of Array.isArray(s.status?.notes) ? s.status.notes.slice(0, 3) : []) ctx.out(`noted at start (not a problem): ${cleanResearchLine(n).slice(0, 200)}`);
        if (s.guidance) ctx.out(s.guidance.given ? `guidance: yes${s.guidance.firstLine ? `: ${s.guidance.firstLine}` : ""}   (all of it: ${CLI} product research notes ${second})` : `guidance: none for this run${s.guidance.earlierNotes ? `; it carried ${s.guidance.earlierNotes} earlier note${s.guidance.earlierNotes === 1 ? "" : "s"}` : ""}`);
        if (s.lastAttempt) ctx.out(`last start ${s.lastAttempt.at} failed, so no run started: ${s.lastAttempt.message ?? s.lastAttempt.reason}`);
        ctx.out(`runs in the last 24 hours: ${s.runsToday} of ${s.dailyRuns}`);
      }
      return 0;
    }
    if (o._.length !== 1 || !isName(first)) throw new UsageError(usage);
    if (o.note !== undefined && o["note-file"] !== undefined) throw new UsageError(`${usage}\n--note and --note-file: one or the other`);
    if (o.source !== undefined && !["console", "cli"].includes(o.source)) throw new UsageError(usage);
    // Guidance is the Director's: an agent session is refused before any file or stdin is read.
    if (noted && agentMarkers(ctx.env).length) throw new r.ResearchError(r.GUIDANCE_REFUSAL, "agent");
    const note = o.note !== undefined ? o.note : o["note-file"] !== undefined ? await readNote(o["note-file"], ctx) : undefined;
    const res = r.start({ name: first, repo: o.repo, checkout: o.checkout, ...(note !== undefined ? { note } : {}), source: o.source ?? "cli" }, ctx, researchDeps(ctx));
    if (o.json) ctx.out(JSON.stringify({ ok: true, by: res.by, model: res.model, status: res.status?.state ?? null, guided: Boolean(res.status?.guided) }));
    else {
      if (res.status?.guided) ctx.out(`guidance: yes (kept with this run; see it with ${CLI} product research notes ${first})`);
      ctx.out(`research for ${first} started (${res.model}; no limit on search calls, pages or time; stopped only if it shows no activity for ${r.STALL_MINUTES} minutes). Search queries about the market go to Anthropic's web search; pages are fetched from this machine.`);
      ctx.out(`follow it: ${CLI} product research status ${first}   (the Director gets a notice when it ends)`);
    }
    return 0;
  } catch (e) {
    return fail(e);
  }
}

const NOTE_FILE_MAX = 64 * 1024;

/**
 * readNote(path, ctx) -> the guidance text of --note-file: a plain file (no link, no folder, no device) of at most
 * NOTE_FILE_MAX bytes, or "-" for stdin (a pipe, or typed at the terminal and ended with Ctrl-D). Its length and
 * characters are checked by lib/research-guidance.js checkGuidance, which refuses more than 4,000 characters.
 */
async function readNote(path, ctx) {
  const { ResearchError } = await import("./research-state.js");
  const tooLarge = () => new ResearchError(`the guidance is larger than ${NOTE_FILE_MAX / 1024} KB; at most 4,000 characters are allowed`, "guidance-too-long");
  if (path === "-") {
    const chunks = [];
    let size = 0;
    for await (const chunk of ctx.stdin ?? process.stdin) {
      size += chunk.length;
      if (size > NOTE_FILE_MAX) throw tooLarge();
      chunks.push(Buffer.from(chunk));
    }
    return Buffer.concat(chunks).toString("utf8");
  }
  const { readSmall } = await import("./research-state.js");
  const file = isAbsolute(path) ? path : join(ctx.cwd ?? process.cwd(), path);
  const st = lstatSync(file, { throwIfNoEntry: false });
  if (!st || !st.isFile()) throw new ResearchError(`--note-file ${shown(path, 120)} is not a plain file`, "guidance-invalid");
  if (st.size > NOTE_FILE_MAX) throw tooLarge();
  const text = readSmall(file, NOTE_FILE_MAX);
  if (text === null) throw new ResearchError(`--note-file ${shown(path, 120)} could not be read`, "guidance-invalid");
  return text;
}

// committedBriefSha: the sha256 of the brief committed on the kickoff branch now (to say the research is older than
// it), or undefined when it cannot be read.
function committedBriefSha(name, o, ctx, r) {
  try {
    const co = locateCheckout({ repos: ctx.env.STUDIO_REPOS, repo: o.repo, checkout: o.checkout, env: ctx.env });
    return createHash("sha256").update(r.committedBrief(co.dir, name, ctx.env).text, "utf8").digest("hex");
  } catch {
    return undefined;
  }
}

/**
 * prCommand(args, ctx): studio product pr ship | status | findings | next (lib/product-pr.js). Its refusals are this
 * command's (exit 1); a usage error exits 2.
 */
async function prCommand(args, ctx) {
  const [pr, t, lead, guard, hook] = await Promise.all([import("./product-pr.js"), import("./product-lead-tools.js"), import("./product-lead.js"), import("./product-lead-guard.js"), import("./product-lead-hook.js")]);
  const deps = { kickoffCheckout, kickoffWorktree: t.kickoffWorktree, defaultBranch, lead, approvals, guard, leadRoot: hook.leadRoot };
  try {
    return await pr.prCommand(args, ctx, deps);
  } catch (e) {
    if (e instanceof lead.ProductLeadRefusal) throw new Refusal(e.message, e.code ?? null);
    if (e instanceof Refusal || e instanceof UsageError) throw e;
    // A state folder that refuses (a lock held, a damaged file): a refusal with its message, never a stack trace.
    if (e && typeof e.message === "string" && !(e instanceof TypeError) && !(e instanceof ReferenceError)) throw new Refusal(shown(e.message, 400), "pr-state");
    throw e;
  }
}

const researchDeps = (ctx) => ({ locateCheckout, nameHolders, nameTaken, briefState, parseStatus, templates: ctx.templates ?? TEMPLATES, cli: CLI });

const productLeadDeps = (ctx) => ({ locateCheckout, kickoffWorktrees, worktreePath, briefState, templates: ctx.templates ?? TEMPLATES, cli: CLI, realDir });

/** doctorLine(ctx) -> "status\ttitle\tdetail\tfix" (read-only, no network). */
export function doctorLine(ctx) {
  CLI = cliFrom(ctx.env.STUDIO_CLI);
  let co;
  try {
    co = locateCheckout({ repos: ctx.env.STUDIO_REPOS, env: ctx.env });
  } catch (e) {
    return `info\tproducts: no product monorepo checkout found\t${shown(e.message, 300)}\t`;
  }
  const all = [...productStatuses(co.dir).values()].sort((a, b) => (a.name < b.name ? -1 : 1));
  if (!all.length) return `info\tproducts: none yet in ${co.repo}\tStart one with ${CLI} product new <name>.\t`;
  const bad = all.filter((p) => p.hasStatus && !p.status?.ok);
  const list = all.map((p) => `${p.name} (${!p.hasStatus ? "no STATUS.md" : p.status?.ok ? p.status.current : "malformed"})`).join(", ");
  if (bad.length) return `warn\tproducts: STATUS.md malformed for ${bad.map((p) => p.name).join(", ")}\t${shown(list, 400)}\tbin/studio product status ${bad[0].name}`;
  const left = all.filter((p) => p.leftover);
  if (left.length) return `warn\tproducts: kickoff worktree still there after the merge for ${left.map((p) => p.name).join(", ")}\t${shown(list, 300)}; the kickoff worktree's copy is read, not the main checkout's\tgit -C ${shellQuote(co.dir)} worktree remove ${shellQuote(left[0].leftover.path)}`;
  return `pass\tproducts: ${shown(list, 400)}\t${co.repo}\t`;
}

export const USAGE = `usage: studio product new <name> [--character crisp|soft|editorial] [--accent ACCENT] [--repo owner/name] [--allow-shared-accent] [--brief-stdin] [--dry-run]
       studio product looks [--json] | list [--json] | status <name> | check <name> | preview <name> [--port N] [--screenshots DIR]
       studio product docs <name> [brief|spec|architecture|launch|status] [--repo owner/name] [--json]   (read a product's documents)
       studio product start <name> [--detach] [--remote | --no-remote] | attach <name> | stop <name> | sessions [--json]
       studio product accept-check-files <name> [--expect sha256:<digest>]
       studio product commit <name> -m <message> | install <name>   (a Product Lead session's commit and install)
       studio product approval request <name> validation|spec|architecture|launch "summary" | approval status <name> [gate] [--json]
       studio product research <name> [--note TEXT | --note-file PATH|-] [--json] | research status|notes <name> [--json] | research show <name> | research stop <name> [--json] | research login
       studio product pr ship <name> --slug <slug> [--summary TEXT | --summary-stdin] | pr status <name> [--json] | pr findings <name> | pr next <name>
       studio product web-log <name> [--json] [--limit N]   (what a Product Lead searched and read on the web)
Every subcommand also takes --repo owner/name (several product monorepos) and --checkout DIR (an explicit checkout).`;

export async function main(argv, ctx = {}) {
  const c = { env: process.env, cwd: process.cwd(), out: (s) => process.stdout.write(`${s}\n`), err: (s) => process.stderr.write(`${s}\n`), ...ctx };
  CLI = cliFrom(c.env.STUDIO_CLI);
  const [sub, ...rest] = argv;
  try {
    switch (sub) {
      case "new":
        return await cmdNew(rest, c);
      case "list":
        return await cmdList(rest, c);
      case "looks":
        return cmdLooks(rest, c);
      case "status":
        return await cmdStatus(rest, c);
      case "docs":
        return await cmdDocs(rest, c);
      case "check":
        return await cmdCheck(rest, c);
      case "preview":
        return await cmdPreview(rest, c);
      case "start":
      case "attach":
      case "stop":
      case "sessions":
      case "accept-check-files":
        return await productLeadCommand(sub, rest, c);
      case "commit":
      case "install":
        return await kickoffCommand(sub, rest, c);
      case "research":
        return await researchCommand(rest, c);
      case "pr":
        return await prCommand(rest, c);
      case "web-log":
        return await webLogCommand(rest, c);
      case "approval":
        return await approvals.approvalCommand(rest, c, { cli: CLI, resolveRoot: async (name, o) => (await resolveProduct(name, o, c)).root, showPath: (p) => homeAsTilde(p, c.env.HOME ?? homedir()) });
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
