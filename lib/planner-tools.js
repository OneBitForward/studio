// studio product commit | install: the two harness commands a planner session uses to change what lies outside
// its sandbox. The sandbox (lib/planner.js plannerSandbox) lets no sandboxed command write the checkout's .git or
// reach the network, so the planner commits and installs only through these, which Claude Code runs outside it
// (excludedCommands) and which check everything themselves first. Node built-ins only; git and npm run through
// execFile with argument arrays.
//
//   commit <name> -m <message>   git add -A and git commit in the product's kickoff worktree, on its kickoff
//                                branch only; no hooks, no filters, no signing, no push
//   install <name>               npm ci --ignore-scripts in the kickoff worktree, after the lockfile passed the
//                                product dependency policy (lib/product-deps.js); registry pinned, git off
import { execFile } from "node:child_process";
import { lstatSync, readdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { Refusal, branchName, generatorEnv, git, riskyGitConfig, worktreePath } from "./product.js";
import { checkPolicy, InputError, walkRepo } from "./product-deps.js";
import { REGISTRY } from "./npm-registry.js";
import { shown } from "./product-check.js";

export const MESSAGE_MAX = 4000;
const CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f]/;

/** messageProblem(m) -> why a commit message is refused, or null. One argument, never an option. */
export function messageProblem(m) {
  if (typeof m !== "string" || !m.trim()) return "the message is empty";
  if (Buffer.byteLength(m, "utf8") > MESSAGE_MAX) return `the message is longer than ${MESSAGE_MAX} bytes`;
  if (m.startsWith("-")) return "the message starts with -";
  if (CONTROL.test(m)) return "the message has control characters (only line breaks and tabs are allowed)";
  return null;
}

const isFile = (p) => lstatSync(p, { throwIfNoEntry: false })?.isFile() === true;
const readSmall = (p) => (isFile(p) && lstatSync(p).size < 4096 ? readFileSync(p, "utf8") : null);

// Every entry of a git folder is a real file or folder: a symbolic link there (a reflog, an index, HEAD) would
// make git write wherever it points.
function noLinks(dir, what, depth = 0) {
  for (const d of readdirSync(dir, { withFileTypes: true })) {
    const p = join(dir, d.name);
    if (d.isSymbolicLink()) throw new Refusal(`${p} is a symbolic link; ${what} must hold only real files and folders`, "worktree-git");
    if (d.isDirectory()) {
      if (depth > 12) throw new Refusal(`${what} is nested too deep`, "worktree-git");
      noLinks(p, what, depth + 1);
    } else if (!d.isFile()) throw new Refusal(`${p} is not a regular file`, "worktree-git");
  }
}

// realFolders(base, rel): each folder from base down to base/rel is a real folder (missing is fine).
function realFolders(base, rel) {
  let p = base;
  for (const part of rel.split("/")) {
    p = join(p, part);
    const st = lstatSync(p, { throwIfNoEntry: false });
    if (!st) return;
    if (st.isSymbolicLink() || !st.isDirectory()) throw new Refusal(`${p} is not a real folder`, "worktree-git");
  }
}

/**
 * kickoffWorktree(co, name, planner) -> { wt, common, admin, ref }: the product's kickoff worktree of checkout co,
 * checked from the files alone before git runs: a real folder at its usual place; its .git a file naming its own
 * folder in the checkout's .git/worktrees (gitPaths); that folder with no symbolic link anywhere, HEAD exactly
 * "ref: refs/heads/product/<name>-kickoff", commondir "../.."; the branch's ref and reflog, the objects folder and
 * the folders on the way real files and folders, and no objects/info/alternates. Then git must agree.
 */
export function kickoffWorktree(co, name, planner) {
  const wt = worktreePath(co, name);
  const st = lstatSync(wt, { throwIfNoEntry: false });
  if (!st || st.isSymbolicLink() || !st.isDirectory()) throw new Refusal(`${wt} is not the kickoff worktree of ${name} (start it with studio product new ${name})`, "no-worktree");
  if (realpathSync(wt) !== wt) throw new Refusal(`${wt} lies below a symbolic link`, "worktree-git");
  let g;
  try {
    g = planner.gitPaths(wt, co, name);
  } catch (e) {
    throw new Refusal(e.message, e.code ?? "worktree-git");
  }
  const { common, admin, ref } = g;
  const odd = (what) => {
    throw new Refusal(`${what}; refusing to commit or install. Look at the kickoff worktree's git folder (${admin}) before going on`, "worktree-git");
  };
  noLinks(admin, admin);
  if (readSmall(join(admin, "HEAD")) !== `ref: ${ref}\n`) odd(`the worktree's HEAD is not exactly ${ref}`);
  if (readSmall(join(admin, "commondir"))?.trim() !== "../..") odd("the worktree's commondir is not ../..");
  if (lstatSync(join(admin, "index.lock"), { throwIfNoEntry: false })) odd("index.lock exists (another git command is running, or one stopped half way)");
  for (const rel of [ref, `logs/${ref}`, "objects", "packed-refs"]) {
    const parts = rel.split("/");
    realFolders(common, parts.slice(0, -1).join("/"));
    const s = lstatSync(join(common, rel), { throwIfNoEntry: false });
    if (s && (s.isSymbolicLink() || (rel === "objects" ? !s.isDirectory() : !s.isFile()))) odd(`${join(common, rel)} is not a real ${rel === "objects" ? "folder" : "file"}`);
  }
  if (lstatSync(join(common, "objects", "info", "alternates"), { throwIfNoEntry: false })) odd("the checkout's objects/info/alternates exists (git would read objects from another repository)");
  const sym = git(wt, ["symbolic-ref", "-q", "HEAD"]);
  if (sym !== ref) odd(`git says HEAD is ${shown(sym, 80)}, not ${ref}`);
  const at = (a) => realpathSync(git(wt, ["rev-parse", "--path-format=absolute", a]));
  if (at("--git-dir") !== admin || at("--git-common-dir") !== common || at("--show-toplevel") !== wt) odd("git places this worktree somewhere else");
  const risky = riskyGitConfig(wt);
  if (risky.length) odd(`its git config has settings that run programs (${risky.join(", ")})`);
  return { wt, common, admin, ref };
}

/**
 * safeConfig(wt) -> the -c overrides of a commit, added to product.js GIT_SAFE (fsmonitor, hooks, attributes file and
 * diff.external off): every filter driver any git config defines gets empty clean, smudge and process commands
 * (a .gitattributes the planner writes could name one), no signing, no pager, no automatic gc or maintenance.
 */
export function safeConfig(wt) {
  let names = "";
  try {
    names = git(wt, ["config", "-z", "--name-only", "--get-regexp", "^filter\\."]);
  } catch {
    names = ""; // none set (git config exits 1)
  }
  const drivers = new Set();
  for (const n of names.split("\0").filter(Boolean)) {
    const d = n.slice("filter.".length, n.lastIndexOf("."));
    if (!/^[A-Za-z0-9_.-]{1,100}$/.test(d)) throw new Refusal(`a git filter has an unusual name (${shown(d, 60)}); refusing to commit with it configured`);
    drivers.add(d);
  }
  const out = ["-c", "commit.gpgSign=false", "-c", "core.pager=cat", "-c", "gc.auto=0", "-c", "maintenance.auto=false"];
  for (const d of [...drivers].sort()) for (const k of ["clean", "smudge", "process"]) out.push("-c", `filter.${d}.${k}=`);
  for (const d of [...drivers].sort()) out.push("-c", `filter.${d}.required=false`);
  return out;
}

// stillReal(wt): checked again right before git or npm runs: the worktree is still a real folder at its own path.
// What is left is the moment between this and the child starting (docs/product-kickoff.md, residuals).
function stillReal(wt) {
  const st = lstatSync(wt, { throwIfNoEntry: false });
  if (!st || st.isSymbolicLink() || !st.isDirectory() || realpathSync(wt) !== wt) throw new Refusal(`${wt} changed into a symbolic link or went away; nothing was run`, "worktree-git");
}

// linkedFolders(wt) -> [message]: a node_modules anywhere, or a folder on the way to a workspace the lockfile
// names, that is a symbolic link (npm ci would delete and write where it points).
export function linkedFolders(wt) {
  const out = [];
  walkRepo(wt, (path, d) => {
    if (d.name.toLowerCase() === "node_modules" && d.isSymbolicLink()) out.push(`${path}: is a symbolic link; npm ci would delete and write where it points`);
  });
  let keys = [];
  try {
    const lock = JSON.parse(readFileSync(join(wt, "package-lock.json"), "utf8"));
    keys = Object.keys(lock?.packages ?? {}).filter((k) => k && !k.split("/").includes("node_modules"));
  } catch {
    keys = [];
  }
  for (const k of keys) {
    let p = wt;
    for (const part of k.split("/")) {
      p = join(p, part);
      if (lstatSync(p, { throwIfNoEntry: false })?.isSymbolicLink()) {
        out.push(`${p.slice(wt.length + 1)}: is a symbolic link on the way to a workspace`);
        break;
      }
    }
  }
  return out;
}

/** commitKickoff({ co, name, message, planner }) -> { sha, nothing }: stage everything and commit. */
export function commitKickoff({ co, name, message, planner }) {
  const why = messageProblem(message);
  if (why) throw new Refusal(`${why}. Use: studio product commit ${name} -m "<message>"`);
  const { wt, ref } = kickoffWorktree(co, name, planner);
  const safe = safeConfig(wt);
  stillReal(wt);
  git(wt, [...safe, "add", "-A"], { timeout: 120_000 });
  try {
    git(wt, [...safe, "diff", "--cached", "--quiet", "--no-ext-diff"]);
    return { nothing: true, branch: branchName(name) };
  } catch {
    // something is staged
  }
  // Checked again just before writing: HEAD still names the kickoff branch.
  if (git(wt, ["symbolic-ref", "-q", "HEAD"]) !== ref) throw new Refusal(`HEAD moved off ${ref}; nothing was committed`, "worktree-git");
  stillReal(wt);
  git(wt, [...safe, "commit", "--quiet", "--no-verify", "--no-gpg-sign", "-m", message], { timeout: 120_000 });
  return { nothing: false, sha: git(wt, ["rev-parse", "--short", "HEAD"]), branch: branchName(name) };
}

/**
 * commitKickoffFile({ co, name, rel, text, message, planner }) -> { sha, nothing }: write one file the harness
 * produced (studio product research, for a private repository only) into the kickoff worktree and commit exactly
 * that path (git commit --only), with the same checks, overrides and branch rule as commitKickoff. Nothing else
 * the worktree has staged or changed is committed. rel must be docs/products/<name>/<file>.md.
 */
export function commitKickoffFile({ co, name, rel, text, message, planner }) {
  const why = messageProblem(message);
  if (why) throw new Refusal(why);
  if (typeof rel !== "string" || !new RegExp(`^docs/products/${name}/[a-z][a-z0-9-]{0,40}\\.md$`).test(rel)) throw new Refusal("not a product document path");
  if (typeof text !== "string" || Buffer.byteLength(text, "utf8") > 256 * 1024) throw new Refusal("the document is too large");
  const { wt, ref } = kickoffWorktree(co, name, planner);
  const safe = safeConfig(wt);
  realFolders(wt, `docs/products/${name}`);
  const file = join(wt, rel);
  const st = lstatSync(file, { throwIfNoEntry: false });
  if (st && (st.isSymbolicLink() || !st.isFile())) throw new Refusal(`${file} is not a plain file; nothing was written`, "worktree-git");
  stillReal(wt);
  writeFileSync(file, text, { mode: 0o644 });
  git(wt, [...safe, "add", "--", rel], { timeout: 120_000 });
  try {
    git(wt, [...safe, "diff", "--cached", "--quiet", "--no-ext-diff", "--", rel]);
    return { nothing: true, branch: branchName(name) };
  } catch {
    // the file changed
  }
  if (git(wt, ["symbolic-ref", "-q", "HEAD"]) !== ref) throw new Refusal(`HEAD moved off ${ref}; nothing was committed`, "worktree-git");
  stillReal(wt);
  git(wt, [...safe, "commit", "--quiet", "--no-verify", "--no-gpg-sign", "--only", "-m", message, "--", rel], { timeout: 120_000 });
  return { nothing: false, sha: git(wt, ["rev-parse", "--short", "HEAD"]), branch: branchName(name) };
}

/**
 * installProblems(wt) -> [message]: why `npm ci` would install something the policy did not read. The lockfile
 * must exist and pass the product dependency policy (every package from https://registry.npmjs.org/ at its
 * canonical tarball with a sha512 hash, links only to declared workspaces inside the worktree, no git, file,
 * http or other-host sources, a root .npmrc only in the policy's strict form, none below it); no other
 * package-lock.json or npm-shrinkwrap.json anywhere below the root, and no node_modules that is a symbolic link.
 */
export function installProblems(wt) {
  if (!isFile(join(wt, "package-lock.json"))) return ["package-lock.json is missing; installs are lockfile-only"];
  const problems = [];
  try {
    walkRepo(wt, (path, d, rel) => {
      const lower = d.name.toLowerCase();
      if (rel && (lower === "package-lock.json" || lower === "npm-shrinkwrap.json")) problems.push(`${path}: a lockfile below the root, which this check does not read; remove it`);
    });
    problems.push(...linkedFolders(wt));
    const r = checkPolicy(wt);
    for (const p of r.problems) problems.push(`${p.file}: ${p.message}`);
  } catch (e) {
    if (e instanceof InputError) return [e.message];
    throw e;
  }
  return problems;
}

export const NPM_CI_ARGS = Object.freeze(["ci", "--ignore-scripts", `--registry=${REGISTRY}`, "--git=false", "--no-audit", "--no-fund"]);

/** installKickoff({ co, name, planner, env, npm, timeout }) -> Promise<{ code, output }>. */
// afterCheck: tests only, to change the worktree between the policy check and the late re-check.
export function installKickoff({ co, name, planner, env = process.env, npm = "npm", timeout = 15 * 60_000, afterCheck = () => {} }) {
  const { wt } = kickoffWorktree(co, name, planner);
  const problems = installProblems(wt);
  if (problems.length) throw new Refusal(`not installing: ${problems.slice(0, 5).map((p) => shown(p, 300)).join("; ")}${problems.length > 5 ? `; and ${problems.length - 5} more` : ""}`, "install-policy");
  afterCheck(wt);
  // Checked again right before npm starts (a sandboxed background job could have swapped a folder meanwhile).
  stillReal(wt);
  const late = linkedFolders(wt);
  if (late.length) throw new Refusal(`not installing: ${late.slice(0, 5).map((p) => shown(p, 300)).join("; ")}`, "install-policy");
  return new Promise((done) => {
    // generatorEnv: no user npm config (registry tokens), install scripts off, no caller variables.
    execFile(npm, NPM_CI_ARGS, { cwd: wt, timeout, maxBuffer: 16 * 1024 * 1024, env: generatorEnv(env) }, (err, stdout, stderr) => {
      done({ code: !err ? 0 : Number.isInteger(err.code) ? err.code : 1, output: `${stdout}${stderr}`.trim() });
    });
  });
}

