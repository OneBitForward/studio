// studio product commit and install (lib/planner-tools.js): the planner's only way to commit and to install, run
// outside the sandbox, so each checks the kickoff worktree, the arguments and the lockfile itself. Real git in a
// throwaway monorepo; npm is a stand-in that records what it was given.
import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main } from "../lib/product.js";
import * as P from "../lib/planner.js";
import * as T from "../lib/planner-tools.js";
import { classify } from "../lib/planner-guard.js";
import { g, monorepo, use, write } from "./product-fixtures.js";

async function run(m, argv, extra = {}) {
  const out = [];
  const err = [];
  use(m);
  const code = await main(argv, { env: m.env, cwd: m.root, out: (s) => out.push(s), err: (s) => err.push(s), ...extra });
  return { code, out: out.join("\n"), err: err.join("\n") };
}

async function kickoff() {
  const m = monorepo();
  const r = await run(m, ["new", "pantry"]);
  assert.equal(r.code, 0, r.err);
  const wt = join(m.dir, ".claude", "worktrees", "product-pantry");
  return { m, wt, admin: join(m.dir, ".git", "worktrees", "product-pantry"), common: join(m.dir, ".git") };
}

test("commit: stages everything and commits on the kickoff branch; no hooks, no filters, not pushed", async () => {
  const { m, wt, common } = await kickoff();
  const marker = join(m.root, "ran");
  // A hook in the shared hooks folder and a filter the global config defines, which a .gitattributes names.
  mkdirSync(join(common, "hooks"), { recursive: true });
  writeFileSync(join(common, "hooks", "pre-commit"), `#!/bin/sh\ntouch '${marker}'\n`);
  writeFileSync(join(common, "hooks", "post-commit"), `#!/bin/sh\ntouch '${marker}'\n`);
  chmodSync(join(common, "hooks", "pre-commit"), 0o755);
  chmodSync(join(common, "hooks", "post-commit"), 0o755);
  const cfg = readFileSync(join(m.root, ".gitconfig"), "utf8");
  writeFileSync(join(m.root, ".gitconfig"), `${cfg}[filter "evil"]\n\tclean = touch '${marker}'\n\tprocess = touch '${marker}'\n\trequired = true\n[diff]\n\texternal = touch '${marker}'\n`);
  write(wt, { ".gitattributes": "* filter=evil\n", "docs/products/pantry/spec.md": "# Spec\n", "new dir/a b.txt": "x\n" });
  const before = g(m.dir, "rev-parse", "main");
  const r = await run(m, ["commit", "pantry", "-m", "spec: pantry\n\nTwo lines; $(id) and `x` stay text"]);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /^committed [0-9a-f]{7,} on product\/pantry-kickoff \(not pushed\)$/);
  assert.equal(existsSync(marker), false, "no hook, filter or external diff ran");
  writeFileSync(join(m.root, ".gitconfig"), cfg);
  assert.equal(g(wt, "log", "-1", "--format=%B"), "spec: pantry\n\nTwo lines; $(id) and `x` stay text");
  assert.equal(g(wt, "status", "--porcelain"), "");
  assert.equal(g(wt, "show", "HEAD:new dir/a b.txt"), "x");
  assert.equal(g(m.dir, "rev-parse", "main"), before, "main untouched");
  assert.equal(g(m.bare, "branch", "--list", "product/*"), "", "nothing pushed");
  // Nothing left to commit.
  const again = await run(m, ["commit", "pantry", "-m", "again"]);
  assert.equal(again.code, 0);
  assert.match(again.out, /^nothing to commit on product\/pantry-kickoff/);
});

test("commit: exactly <name> -m <message>; no other option, no option-like, empty, oversized or control-character message", async () => {
  const { m, wt } = await kickoff();
  write(wt, { "x.txt": "x\n" });
  for (const argv of [["commit"], ["commit", "pantry"], ["commit", "pantry", "-m"], ["commit", "pantry", "x"], ["commit", "pantry", "-F", "/etc/hosts"], ["commit", "pantry", "-m", "x", "--amend"], ["commit", "pantry", "--repo", "acme/platform", "-m", "x"], ["commit", "Pantry", "-m", "x"], ["commit", "../x", "-m", "x"], ["install"], ["install", "pantry", "--force"], ["install", "pantry", "x"]]) {
    const r = await run(m, argv);
    assert.equal(r.code, 2, argv.join(" "));
    assert.match(r.err, /^usage: studio product (commit <name> -m <message>|install <name>)$/);
  }
  for (const [msg, why] of [["-x", /starts with -/], ["--amend", /starts with -/], ["", /empty/], ["  \n", /empty/], ["a\u0000b", /control/], ["a\u001bb", /control/], ["x".repeat(T.MESSAGE_MAX + 1), /longer than 4000 bytes/], ["é".repeat(2001), /longer/]]) {
    const r = await run(m, ["commit", "pantry", "-m", msg]);
    assert.equal(r.code, 1, JSON.stringify(msg.slice(0, 10)));
    assert.match(r.err, why);
  }
  assert.equal(T.messageProblem("ok\twith tab\nand line"), null);
  assert.equal(g(wt, "log", "-1", "--format=%s"), g(m.dir, "log", "-1", "--format=%s"), "nothing was committed");
  assert.equal(g(wt, "diff", "--cached", "--name-only"), "", "nothing was staged");
});

test("commit: refuses a wrong branch, an odd HEAD, a symbolic link in the git folders, alternates, a held lock, a missing worktree", async () => {
  const { m, wt, admin, common } = await kickoff();
  write(wt, { "x.txt": "x\n" });
  const refused = async (why, re) => {
    const r = await run(m, ["commit", "pantry", "-m", "x"]);
    assert.equal(r.code, 1, why);
    assert.match(r.err, re, why);
  };
  g(wt, "checkout", "-q", "-b", "other");
  await refused("another branch", /HEAD is not exactly refs\/heads\/product\/pantry-kickoff/);
  g(wt, "checkout", "-q", "product/pantry-kickoff");
  const head = readFileSync(join(admin, "HEAD"), "utf8");
  writeFileSync(join(admin, "HEAD"), `${g(wt, "rev-parse", "HEAD")}\n`);
  await refused("detached", /HEAD is not exactly/);
  writeFileSync(join(admin, "HEAD"), "ref: refs/heads/product/pantry-kickoff\nextra\n");
  await refused("extra text", /HEAD is not exactly/);
  rmSync(join(admin, "HEAD"));
  symlinkSync(join(common, "HEAD"), join(admin, "HEAD"));
  await refused("HEAD a link", /HEAD is a symbolic link/);
  rmSync(join(admin, "HEAD"));
  writeFileSync(join(admin, "HEAD"), head);
  // A reflog that is a link would make git append wherever it points.
  mkdirSync(join(admin, "logs"), { recursive: true });
  rmSync(join(admin, "logs", "HEAD"), { force: true });
  symlinkSync(join(m.root, "elsewhere"), join(admin, "logs", "HEAD"));
  await refused("worktree reflog a link", /logs\/HEAD is a symbolic link/);
  rmSync(join(admin, "logs", "HEAD"));
  const branchLog = join(common, "logs", "refs", "heads", "product", "pantry-kickoff");
  rmSync(branchLog, { force: true });
  symlinkSync(join(m.root, "elsewhere"), branchLog);
  await refused("branch reflog a link", /pantry-kickoff is not a real file/);
  rmSync(branchLog);
  const productLogs = join(common, "logs", "refs", "heads", "product");
  rmSync(productLogs, { recursive: true });
  mkdirSync(join(m.root, "logs-elsewhere"));
  symlinkSync(join(m.root, "logs-elsewhere"), productLogs);
  await refused("a linked folder on the way", /product is not a real folder/);
  rmSync(productLogs);
  writeFileSync(join(admin, "commondir"), "/somewhere\n");
  await refused("commondir", /commondir is not \.\.\/\.\./);
  writeFileSync(join(admin, "commondir"), "../..\n");
  writeFileSync(join(common, "objects", "info", "alternates"), `${join(m.root, "other.git", "objects")}\n`);
  await refused("alternates", /alternates exists/);
  rmSync(join(common, "objects", "info", "alternates"));
  writeFileSync(join(admin, "index.lock"), "");
  await refused("index.lock", /index\.lock exists/);
  rmSync(join(admin, "index.lock"));
  // The worktree's .git pointing at another repository's folder.
  const dotgit = readFileSync(join(wt, ".git"), "utf8");
  writeFileSync(join(wt, ".git"), `gitdir: ${m.bare}\n`);
  await refused("foreign .git", /worktrees/);
  writeFileSync(join(wt, ".git"), dotgit);
  // It still works after all that, and only for a product whose worktree exists.
  const ok = await run(m, ["commit", "pantry", "-m", "after the refusals"]);
  assert.equal(ok.code, 0, ok.err);
  const none = await run(m, ["commit", "meals", "-m", "x"]);
  assert.equal(none.code, 1);
  assert.match(none.err, /is not the kickoff worktree of meals/);
});

test("commit: a filter driver with an odd name refuses; the overrides cover every configured driver", async () => {
  const { m, wt } = await kickoff();
  const cfg = readFileSync(join(m.root, ".gitconfig"), "utf8");
  writeFileSync(join(m.root, ".gitconfig"), `${cfg}[filter "lfs"]\n\tclean = git-lfs clean -- %f\n\tsmudge = git-lfs smudge -- %f\n`);
  use(m);
  const c = T.safeConfig(wt);
  for (const k of ["filter.lfs.clean=", "filter.lfs.smudge=", "filter.lfs.process=", "filter.lfs.required=false", "commit.gpgSign=false", "gc.auto=0"]) assert.ok(c.includes(k), k);
  writeFileSync(join(m.root, ".gitconfig"), `${cfg}[filter "a=b"]\n\tclean = x\n`);
  write(wt, { "y.txt": "y\n" });
  const r = await run(m, ["commit", "pantry", "-m", "x"]);
  assert.equal(r.code, 1);
  assert.match(r.err, /a git filter has an unusual name/);
});

// lockfile(packages, deps): a v3 lockfile and its package.json.
const INTEGRITY = `sha512-${"A".repeat(86)}==`;
function project(wt, { packages = {}, deps = {}, npmrc = "ignore-scripts=true\nmin-release-age=14\n" } = {}) {
  write(wt, {
    "package.json": `${JSON.stringify({ name: "fixture", private: true, dependencies: deps })}\n`,
    "package-lock.json": `${JSON.stringify({ name: "fixture", lockfileVersion: 3, requires: true, packages: { "": { name: "fixture", dependencies: deps }, ...packages } })}\n`,
    ...(npmrc === null ? {} : { ".npmrc": npmrc }),
  });
}
const leftPad = { "node_modules/left-pad": { version: "1.3.0", resolved: "https://registry.npmjs.org/left-pad/-/left-pad-1.3.0.tgz", integrity: INTEGRITY } };

function fakeNpm(m, code = 0) {
  const bin = join(m.root, "npm-bin");
  mkdirSync(bin, { recursive: true });
  const log = join(m.root, "npm.log");
  writeFileSync(join(bin, "npm"), `#!/bin/sh\nprintf '%s\\n' "$PWD" "$@" > '${log}'\nenv | grep -E '^(npm_config_|GH_|SECRET)' | sort >> '${log}'\necho "added 1 package"\nexit ${code}\n`);
  chmodSync(join(bin, "npm"), 0o755);
  return { log, env: { ...m.env, PATH: `${bin}:/usr/bin:/bin`, GH_TOKEN: "not-for-npm", SECRET_X: "no" } };
}

test("install: npm ci --ignore-scripts with the registry pinned and git off, in the worktree, without user npm config or caller variables", async () => {
  const { m, wt } = await kickoff();
  project(wt, { packages: leftPad, deps: { "left-pad": "1.3.0" } });
  const npm = fakeNpm(m);
  const r = await run(m, ["install", "pantry"], { env: npm.env });
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /added 1 package\ninstalled the dependencies of acme\/platform from package-lock\.json/);
  const [cwd, ...rest] = readFileSync(npm.log, "utf8").trim().split("\n");
  assert.equal(cwd, wt);
  assert.deepEqual(rest.slice(0, T.NPM_CI_ARGS.length), ["ci", "--ignore-scripts", "--registry=https://registry.npmjs.org/", "--git=false", "--no-audit", "--no-fund"]);
  const env = rest.slice(T.NPM_CI_ARGS.length);
  assert.ok(env.includes("npm_config_userconfig=/dev/null") && env.includes("npm_config_ignore_scripts=true"));
  assert.ok(!env.some((l) => /^(GH_|SECRET)/.test(l)), "no caller variables");
  // npm failing is a refusal, with its output shown.
  const bad = fakeNpm(m, 3);
  const f = await run(m, ["install", "pantry"], { env: bad.env });
  assert.equal(f.code, 1);
  assert.match(f.err, /npm ci exited with 3/);
});

test("install: refuses git, file, http and other-host sources, links outside, any .npmrc below the root, nested lockfiles, a linked node_modules, no lockfile", async () => {
  const { m, wt } = await kickoff();
  const npm = fakeNpm(m);
  const refused = async (why, re) => {
    rmSync(npm.log, { force: true });
    const r = await run(m, ["install", "pantry"], { env: npm.env });
    assert.equal(r.code, 1, why);
    assert.match(r.err, re, why);
    assert.equal(existsSync(npm.log), false, `${why}: npm did not run`);
  };
  rmSync(join(wt, "package-lock.json"), { force: true });
  await refused("no lockfile", /package-lock\.json is missing/);
  const dep = (resolved, extra = {}) => project(wt, { packages: { "node_modules/left-pad": { version: "1.3.0", resolved, integrity: INTEGRITY, ...extra } }, deps: { "left-pad": "1.3.0" } });
  dep("git+ssh://git@github.com/x/left-pad.git#0123456789abcdef0123456789abcdef01234567");
  await refused("git", /must be resolved from https:\/\/registry\.npmjs\.org\//);
  dep("file:../left-pad");
  await refused("file", /must be resolved from/);
  dep("http://registry.npmjs.org/left-pad/-/left-pad-1.3.0.tgz");
  await refused("http", /must be resolved from/);
  dep("https://registry.example.invalid/left-pad/-/left-pad-1.3.0.tgz");
  await refused("other host", /must be resolved from/);
  dep("https://registry.npmjs.org/left-pad/-/left-pad-1.3.0.tgz", { integrity: undefined });
  await refused("no integrity", /sha512 integrity/);
  project(wt, { packages: { "node_modules/left-pad": { name: "evil", version: "1.0.0", resolved: "git+https://github.com/x/evil.git" } }, deps: { "left-pad": "1.3.0" } });
  await refused("alias to git", /must be resolved from|alias/);
  project(wt, { packages: { "node_modules/x": { resolved: "../outside", link: true } }, deps: { x: "1.0.0" } });
  await refused("a link outside the worktree", /links are only allowed to declared workspaces/);
  project(wt, { packages: leftPad, deps: { "left-pad": "1.3.0" } });
  write(wt, { "products/pantry/.npmrc": "registry=https://registry.example.invalid/\n" });
  await refused("nested .npmrc", /products\/pantry\/\.npmrc: only the root \.npmrc is allowed/);
  rmSync(join(wt, "products/pantry/.npmrc"));
  write(wt, { ".npmrc": "ignore-scripts=true\nmin-release-age=14\nregistry=https://registry.example.invalid/\n" });
  await refused("root .npmrc with another registry", /\.npmrc: line 3: registry must be/);
  project(wt, { packages: leftPad, deps: { "left-pad": "1.3.0" }, npmrc: null });
  rmSync(join(wt, ".npmrc"), { force: true });
  await refused("no root .npmrc", /\.npmrc: missing/);
  project(wt, { packages: leftPad, deps: { "left-pad": "1.3.0" } });
  write(wt, { "products/pantry/package-lock.json": "{}\n" });
  await refused("nested lockfile", /products\/pantry\/package-lock\.json: a lockfile below the root/);
  rmSync(join(wt, "products/pantry/package-lock.json"));
  write(wt, { "products/pantry/NPM-SHRINKWRAP.JSON": "{}\n" });
  await refused("nested shrinkwrap in any case", /a lockfile below the root/);
  rmSync(join(wt, "products/pantry/NPM-SHRINKWRAP.JSON"));
  mkdirSync(join(m.root, "nm-elsewhere"));
  symlinkSync(join(m.root, "nm-elsewhere"), join(wt, "node_modules"));
  await refused("linked node_modules", /node_modules: is a symbolic link/);
  rmSync(join(wt, "node_modules"));
  const ok = await run(m, ["install", "pantry"], { env: npm.env });
  assert.equal(ok.code, 0, ok.err);
});

test("install: unreadable input is a refusal; the checks guard asks for it like any check command, not for commit", () => {
  assert.deepEqual(T.installProblems("/nonexistent-studio-dir"), ["package-lock.json is missing; installs are lockfile-only"]);
  assert.equal(classify("studio product install pantry").kind, "check");
  assert.deepEqual(classify("bin/studio product install pantry").families, ["studio product install"]);
  assert.equal(classify("studio product commit pantry -m 'x'").kind, "none");
  assert.equal(classify("studio product status pantry").kind, "none");
});

test("install: a folder swapped for a symbolic link after the policy check is caught right before npm runs", async () => {
  const { m, wt } = await kickoff();
  project(wt, { packages: leftPad, deps: { "left-pad": "1.3.0" } });
  const npm = fakeNpm(m);
  use(m);
  const elsewhere = join(m.root, "nm-late");
  mkdirSync(elsewhere);
  assert.throws(
    () => T.installKickoff({ co: m.dir, name: "pantry", planner: P, env: npm.env, afterCheck: (w) => symlinkSync(elsewhere, join(w, "node_modules")) }),
    (e) => e.code === "install-policy" && /node_modules: is a symbolic link/.test(e.message),
  );
  assert.equal(existsSync(npm.log), false, "npm did not run");
  rmSync(join(wt, "node_modules"));
  // A workspace folder the lockfile names that is a link.
  mkdirSync(join(m.root, "ws-elsewhere"));
  symlinkSync(join(m.root, "ws-elsewhere"), join(wt, "packages-linked"));
  writeFileSync(join(wt, "package-lock.json"), JSON.stringify({ lockfileVersion: 3, packages: { "": {}, "packages-linked/x": {} } }));
  assert.deepEqual(T.linkedFolders(wt), ["packages-linked: is a symbolic link on the way to a workspace"]);
  rmSync(join(wt, "packages-linked"));
  // The worktree itself replaced by a link between the check and npm: refused before npm.
  project(wt, { packages: leftPad, deps: { "left-pad": "1.3.0" } });
  const moved = `${wt}-moved`;
  assert.throws(() => T.installKickoff({ co: m.dir, name: "pantry", planner: P, env: npm.env, afterCheck: (w) => {
    renameSync(w, moved);
    symlinkSync(moved, w);
  } }), /changed into a symbolic link or went away; nothing was run/);
  assert.equal(existsSync(npm.log), false, "npm did not run");
  rmSync(wt);
  renameSync(moved, wt);
});

// twoMonorepos(): acme/platform (a real kickoff of pantry) and acme/platform2 next to it, a clone with its own
// pantry kickoff worktree: the same product name in two configured product monorepos.
async function twoMonorepos() {
  const k = await kickoff();
  const { m } = k;
  const dir2 = join(m.checkouts, "platform2");
  g(m.checkouts, "clone", "-q", m.dir, dir2);
  g(dir2, "config", "remote.origin.url", "https://github.com/acme/platform2.git");
  g(dir2, "worktree", "add", "-q", "-b", "product/pantry-kickoff", ".claude/worktrees/product-pantry");
  const state = realpathSync(mkdtempSync(join(tmpdir(), "studio-target-")));
  const env = { ...m.env, STUDIO_REPOS: "acme/platform,acme/platform2", STUDIO_STATE_DIR: state };
  return { ...k, dir2, wt2: join(dir2, ".claude", "worktrees", "product-pantry"), state, env };
}

test("commit and install: they act on the checkout the planner session was started for, never another with the same product", async () => {
  const x = await twoMonorepos();
  const agent = { ...x.env, STUDIO_AGENT: "1" };
  write(x.wt, { "one.txt": "1\n" });
  write(x.wt2, { "two.txt": "2\n" });
  // No session recorded: an agent is refused; the Director at a terminal gets the usual resolution, which refuses
  // because two product monorepos are configured.
  const none = await run(x.m, ["commit", "pantry", "-m", "x"], { env: agent });
  assert.equal(none.code, 1);
  assert.match(none.err, /no planner session was started for pantry.*STUDIO_AGENT/);
  const ambiguous = await run(x.m, ["commit", "pantry", "-m", "x"], { env: x.env });
  assert.equal(ambiguous.code, 1);
  assert.match(ambiguous.err, /several product monorepo checkouts/);
  // The session for pantry was started in acme/platform2 (as start records it).
  const dir = P.sessionDir(x.state, "pantry");
  P.writeTarget(dir, { repo: "acme/platform2", checkout: realpathSync(x.dir2), worktree: realpathSync(x.wt2) });
  const ok = await run(x.m, ["commit", "pantry", "-m", "in platform2"], { env: agent });
  assert.equal(ok.code, 0, ok.err);
  assert.equal(g(x.wt2, "log", "-1", "--format=%s"), "in platform2");
  assert.notEqual(g(x.wt, "log", "-1", "--format=%s"), "in platform2", "the other monorepo's pantry is untouched");
  assert.match(g(x.wt, "status", "--porcelain"), /one\.txt/);
  project(x.wt2, {});
  const npm = fakeNpm(x.m);
  const inst = await run(x.m, ["install", "pantry"], { env: { ...npm.env, STUDIO_REPOS: x.env.STUDIO_REPOS, STUDIO_STATE_DIR: x.state, STUDIO_AGENT: "1" } });
  assert.equal(inst.code, 0, inst.err);
  assert.equal(readFileSync(npm.log, "utf8").split("\n")[0], realpathSync(x.wt2));
  // A record that does not hold up refuses: another shape, a link, a checkout that is no longer that repository.
  const file = join(dir, P.TARGET_FILE);
  const bad = async (text, re) => {
    rmSync(file, { force: true });
    writeFileSync(file, text);
    const r = await run(x.m, ["commit", "pantry", "-m", "x"], { env: agent });
    assert.equal(r.code, 1, text);
    assert.match(r.err, re, text);
  };
  await bad("{", /not a planner session record/);
  await bad(JSON.stringify({ repo: "acme/platform2", checkout: realpathSync(x.dir2), worktree: realpathSync(x.wt) }), /not a planner session record/);
  await bad(JSON.stringify({ repo: "acme/platform", checkout: realpathSync(x.dir2), worktree: realpathSync(x.wt2) }), /is a checkout of acme\/platform2, not acme\/platform/);
  await bad(JSON.stringify({ repo: "evil/x", checkout: realpathSync(x.dir2), worktree: realpathSync(x.wt2) }), /not a managed repository/);
  rmSync(file);
  writeFileSync(join(x.state, "elsewhere.json"), JSON.stringify({ repo: "acme/platform2", checkout: realpathSync(x.dir2), worktree: realpathSync(x.wt2) }));
  symlinkSync(join(x.state, "elsewhere.json"), file);
  const linked = await run(x.m, ["commit", "pantry", "-m", "x"], { env: agent });
  assert.match(linked.err, /not a planner session record/);
  assert.throws(() => P.readTarget(x.state, "Bad"), /not a product name/);
  rmSync(x.state, { recursive: true, force: true });
});

test("commitKickoffFile: writes one product document and commits only that path on the kickoff branch", async () => {
  const { m, wt } = await kickoff();
  // Other work in the worktree, staged and unstaged, stays out of this commit.
  write(wt, { "docs/products/pantry/spec.md": "# Spec draft\n", "other.txt": "x\n" });
  g(wt, "add", "other.txt");
  const r = T.commitKickoffFile({ co: m.dir, name: "pantry", rel: "docs/products/pantry/validation.md", text: "# pantry: validation research\n", message: "Validation research for pantry", planner: P });
  assert.equal(r.nothing, false);
  assert.equal(g(wt, "show", "--name-only", "--format=", "HEAD"), "docs/products/pantry/validation.md");
  assert.equal(g(wt, "show", "HEAD:docs/products/pantry/validation.md"), "# pantry: validation research");
  assert.match(g(wt, "status", "--porcelain"), /^A {2}other\.txt$/m, "the staged file is still only staged");
  assert.equal(T.commitKickoffFile({ co: m.dir, name: "pantry", rel: "docs/products/pantry/validation.md", text: "# pantry: validation research\n", message: "again", planner: P }).nothing, true);
  for (const rel of ["docs/products/larder/validation.md", "docs/products/pantry/../x.md", "README.md", "docs/products/pantry/sub/x.md", "docs/products/pantry/x.html"]) {
    assert.throws(() => T.commitKickoffFile({ co: m.dir, name: "pantry", rel, text: "x", message: "m", planner: P }), /not a product document path/, rel);
  }
  assert.throws(() => T.commitKickoffFile({ co: m.dir, name: "pantry", rel: "docs/products/pantry/validation.md", text: "x".repeat(300 * 1024), message: "m", planner: P }), /too large/);
  assert.throws(() => T.commitKickoffFile({ co: m.dir, name: "pantry", rel: "docs/products/pantry/validation.md", text: "x", message: "", planner: P }));
  rmSync(join(wt, "docs/products/pantry/validation.md"));
  symlinkSync("/etc/hosts", join(wt, "docs/products/pantry/validation.md"));
  assert.throws(() => T.commitKickoffFile({ co: m.dir, name: "pantry", rel: "docs/products/pantry/validation.md", text: "y", message: "m", planner: P }), /not a plain file/);
});
