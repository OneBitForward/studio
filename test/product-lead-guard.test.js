// The checks guard (lib/product-lead-guard.js): command reading, the baseline and its bounds, the hook's stdin/stdout
// contract as verified against Claude Code 2.1.352, the record the Console reads, and the Console's display.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, renameSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import * as G from "../lib/product-lead-guard.js";
import * as P from "../lib/product-lead.js";
import { readSessionList, readGuards, productsPage, readProducts, readSessions } from "../dashboard/lifecycle-page.js";
import { homePage } from "../dashboard/home-page.js";
import { sandbox, hasTmux } from "./product-lead-fixtures.js";

const ROOT = resolve(".");
const SCRIPT = join(ROOT, "lib/product-lead-guard.js");

// ---------- reading commands ----------

const kind = (cmd) => {
  const c = G.classify(cmd);
  return c.kind === "none" ? "none" : c.always ? "always" : "check";
};

test("commands: forms that run no repository code are left to the normal rules", () => {
  for (const cmd of [
    "git status",
    "git status --short",
    "ls",
    "git log --oneline -5",
    "git diff --stat",
    "git add -A",
    "git add -- docs/products/pantry",
    "git show HEAD:docs/x.md",
    "git branch --show-current",
    "git",
    "echo hi",
    "studio ask --project pantry --action question 'What is it for?'",
    "studio product check pantry",
    "studio product preview pantry --screenshots docs/products/pantry/screenshots",
    "studio questions --open --json",
    "command -v npm",
    "FOO=1 ls",
    "FOO=1",
    "\"FOO=1\" npm2",
    "git status # npm test",
    "find . -name package.json",
    "studio ask --project pantry \"$(cat <<'EOF'\nA long question with $HOME, {braces} and 'quotes' that stay text.\nEOF\n)\"",
    "studio notify \"costs $5\"",
  ]) assert.equal(kind(cmd), "none", cmd);
});

test("commands: every spelling of a check command is a check", () => {
  for (const cmd of [
    "npm test",
    "npm  test",
    "npm t",
    "npm tst",
    "npm run-script lint",
    "npm run test -- --watch=false",
    "npm test -- --run --coverage --silent --reporter=verbose",
    "npm test -- -t 'adds an item' test/pantry.test.js",
    "npm test -- --testNamePattern=adds test/x.test.js",
    "npm ci --ignore-scripts",
    "npm ls",
    "npm test --silent",
    "npm run lint --workspace=packages/ui",
    "npm run lint -w packages/ui",
    "git commit -m 'spec: pantry'",
    "git commit -m \"costs $5\"",
    "git commit -m 'costs $5'",
    "git --no-pager commit -m x",
    "git -p commit -m x",
    "git ci -m x",
    "git merge main",
    "git push",
    "git status && npm test",
    "git status&&npm test",
    "ls; npm test",
    "ls | npm test",
    "ls || npm test",
    "ls |& npm test",
    "ls\nnpm test",
    "ls & npm test",
    "\"npm\" test",
    "n\\pm test",
    "'n'pm test",
    "np''m test",
    "/opt/homebrew/bin/npm test",
    "./node_modules/.bin/vitest run",
    "command npm test",
    "command -p npm test",
    "exec npm test",
    "builtin exec npm test",
    "time npm test",
    "time -p npm test",
    "noglob npm test",
    "/usr/bin/time npm test",
    "! npm test",
    "npx vitest",
    "pnpm test",
    "yarn test",
    "node --run test",
    "node test/x.test.js",
    "turbo run test",
    "cd packages/ui && npm test",
    "pushd packages/ui && npm test",
    "git commit -m \"$(cat <<'EOF'\nspec: pantry\n\nCo-Authored-By: x\nEOF\n)\"",
    "git commit -m \"$(cat <<\"EOF\"\nspec\nEOF\n)\"",
    "npm test 2>&1 | tail -5",
    "npm test > out.txt",
    "npm test >> out.txt 2>err.txt",
    "npm test &> out.txt",
    "npm test <<< input",
    "npm test # with a comment",
    "npm test \\\n  --silent",
    "npm test;",
  ]) assert.equal(kind(cmd), "check", cmd);
});

test("commands: a check the baseline cannot vouch for always asks", () => {
  for (const cmd of [
    "FOO=1 npm test",
    "NODE_OPTIONS=--require=./x.js npm test",
    "npm_config_script_shell=./x npm test",
    "PATH=./bin:$PATH npm test",
    "GIT_DIR=/x git commit -m y",
    "npm test --script-shell=./x",
    "npm test --script-sh=./x",
    "npm --prefix /tmp/x test",
    "npm -C /tmp/x test",
    "npm test --userconfig ./x",
    "npm ci --ignore-scripts --foreground-scripts",
    "npm test $X",
    "npm \"$CMD\"",
    "npm run lint --workspace=../x",
    "npm run lint -w /abs",
    "npm run lint -w",
    "git -C /tmp/x commit -m y",
    "git -C/tmp/x commit -m y",
    "git -c core.hooksPath=/tmp commit -m y",
    "git --git-dir=/x commit -m y",
    "git --work-tree /x commit -m y",
    "git --exec-path=/tmp commit -m y",
    "cd /tmp/x && npm test",
    "cd .. && npm test",
    "cd && npm test",
    "cd ~ && npm test",
    "cd $X && npm test",
    "popd && npm test",
    // Options passed on to the script that can load other code or config.
    "npm run lint -- --script-shell=./x",
    "npm test -- --config ./x.config.js",
    "npm test -- -c x",
    "npm test -- --require ./x.js",
    "npm test -- -r ./x.js",
    "npm test -- --import=./x.mjs",
    "npm test -- --loader ./x.mjs",
    "npm run lint -- --plugin x",
    "npm run lint -- --rulesdir ./rules",
    "npm run lint -- --resolve-plugins-relative-to /tmp",
    "npm test -- --setupFiles ./x.js",
    "npm test -- --globalSetup=./x.js",
    "npm test -- --env-file=.env",
    "npm test -- --watch",
    "npm test -- --reporter=./x.js",
    "npm test -- $X",
    "npm test -- -t --config=x",
    "npm test -- --testNamePattern --require",
    "npm test -- --test-name-pattern -r",
    "npm test -- -t",
    "npm test -- --testNamePattern=-x",
  ]) assert.equal(kind(cmd), "always", cmd);
});

test("commands: forms the guard cannot read with confidence always ask, whatever they run", () => {
  for (const cmd of [
    "$(echo npm) test",
    "`echo npm` test",
    "echo \"`id`\"",
    "ls $(pwd)",
    "echo $((1+2))",
    "${X:-npm} test",
    "${X$(id)}",
    "(npm test)",
    "{ npm test; }",
    "env npm test",
    "env -i npm test",
    "/usr/bin/env npm test",
    "sh -c 'npm test'",
    "bash -c 'npm test'",
    "zsh -c 'npm test'",
    "eval npm test",
    "eval \"npm test\"",
    "source ./x.sh",
    ". ./x.sh",
    "xargs npm test",
    "nice npm test",
    "nohup npm test",
    "timeout 5 npm test",
    "sudo npm test",
    "npm test <<EOF\nx\nEOF",
    "cat <(npm test)",
    "diff >(npm test) x",
    "$CMD test",
    "np? test",
    "np[m] test",
    "{npm,x} test",
    "~/bin/npm test",
    "=npm test",
    "if true; then npm test; fi",
    "for x in 1; do npm test; done",
    "npm test 'unclosed",
    "npm test \"unclosed",
    "$'\\x6epm' test",
    "$\"npm\" test",
    "$\"$(id)\"",
    "exec -a x npm test",
    "command -x npm test",
    "find . -exec npm test \\;",
    "x\\",
    "npm test >",
    "echo \"$(cat <<'EOF'\nno close",
    "git $SUB -m x",
    "git \"$(cat <<'EOF'\ncommit\nEOF\n)\" -m x",
    "git --$OPT commit",
    "git commit -m \"$(cat <<'EOF'\nx\nEOF\n) | sh\"; $(id)",
    // A here-document message whose body has ) " or a backtick is not trusted.
    "git commit -m \"$(cat <<'EOF'\nfix(ui): x\nEOF\n)\"",
    "git commit -m \"$(cat <<'EOF'\nsay \"x\"\nEOF\n)\"",
    "git commit -m \"$(cat <<'EOF'\nuse `npm`\nEOF\n)\"",
    // zsh's precommand runs the next word.
    "- npm test",
  ]) {
    const c = G.classify(cmd);
    assert.equal(c.kind, "check", cmd);
    assert.ok(c.always, cmd);
  }
  assert.match(G.classify("a".repeat(70_000)).always, /too long/);
  assert.match(G.classify("npm test\u0000").always, /NUL/);
  assert.match(G.classify(null).always, /could not read/);
});

test("commands: words and segments are read the way the shell reads them", () => {
  const p = G.parseCommand("FOO=1 \"n\"p'm' t\\est 2>&1 >out | git -C x commit -m \"a b\" && echo 'x;y' ; ls");
  assert.equal(p.unsure, null);
  assert.deepEqual(p.segments.map((s) => s.map((w) => w.text)), [["FOO=1", "npm", "test"], ["git", "-C", "x", "commit", "-m", "a b"], ["echo", "x;y"], ["ls"]]);
  assert.equal(p.segments[0][0].plain, 5, "an unquoted assignment");
  const h = G.parseCommand("git commit -m \"$(cat <<'EOF'\nline one\nline two\nEOF\n)\"");
  assert.equal(h.segments[0][3].text, "line one\nline two");
  assert.equal(h.segments[0][3].dynamic, true);
  assert.deepEqual(G.classify("git status; npm t && git commit -m x").families, ["npm t", "git commit"]);
});

// ---------- the guarded list and labels ----------

test("guarded list: names, hook folders and labels", () => {
  for (const p of ["package.json", "packages/ui/package.json", "package-lock.json", "npm-shrinkwrap.json", ".npmrc", ".husky/pre-commit", ".husky/_/h", "x/.githooks/pre-commit", "lint-staged.config.mjs", ".lintstagedrc", ".lintstagedrc.json", ".simple-git-hooks.json", "simple-git-hooks.cjs", ".pre-commit-config.yaml", "turbo.json", "nx.json", "apps/web/project.json", "vitest.config.ts", "vitest.workspace.ts", "vite.config.mts", "jest.config.js", "playwright.config.ts", ".mocharc.yml", "ava.config.js", ".c8rc.json", ".nycrc", "eslint.config.js", ".eslintrc.cjs", "prettier.config.js", ".prettierrc", "babel.config.js", ".babelrc"]) assert.ok(G.guardedPath(p), p);
  for (const p of ["tsconfig.json", "tsconfig.base.json", "src/index.ts", "test/a.test.js", ".env", ".nvmrc", "README.md", "package.json.bak", "packages/ui/src/package.ts", "", "../package.json", "a//package.json", "./package.json"]) assert.equal(G.guardedPath(p), false, p);
  for (const l of ["package.json#scripts", "packages/ui/package.json#lint-staged", ".husky/pre-commit", "vitest.config.ts", "packages/ui/", ".husky/", "git:hooksPath", "git-hooks/pre-commit", "package-lock.json"]) assert.ok(G.validLabel(l), l);
  for (const l of ["package.json#description", "README.md", "a b/package.json", "<b>/package.json", "../package.json", "git-hooks/..", "git-hooks/a b", "x".repeat(201), 7, null, "package.json#", "src/x.ts#scripts", "git:other"]) assert.equal(G.validLabel(l), false, String(l));
  assert.equal(G.describe("package.json#scripts"), "package.json scripts");
  assert.equal(G.describe("git:hooksPath"), "git's hooks path");
  assert.equal(G.describe("git-hooks/pre-commit"), "the git hook pre-commit");
  assert.equal(G.describe("packages/ui/"), "the linked folder packages/ui/");
  assert.equal(G.changedText(["package.json#scripts"]), "package.json scripts");
  assert.equal(G.changedText(["a/package.json#scripts", "b/package.json#scripts", "c/package.json#scripts", "d/package.json#scripts", "e/package.json#scripts", "f/package.json#scripts"], 1), "a/package.json scripts, b/package.json scripts, c/package.json scripts, d/package.json scripts, e/package.json scripts and 2 more");
  assert.equal(G.changedText([], 2), "2 check files");
  assert.equal(G.guardWaitingText(["package.json#scripts"]), "it changed package.json scripts, so running checks needs your OK");
  assert.match(G.guardWaitingText([]), /could not confirm/);
  // One exported list, each entry named; the package.json keys are a closed list.
  assert.ok(G.GUARDED.every((g) => typeof g.name === "string" && (g.re instanceof RegExp || g.path instanceof RegExp || typeof g.dir === "string")));
  assert.ok(G.GUARDED.every((g) => (g.re ?? g.path ?? /x/i).flags.includes("i")), "names are compared without case");
  // Case-insensitive file systems: PACKAGE.JSON is package.json to npm.
  for (const p of ["PACKAGE.JSON", "Sub/Package.Json", ".HUSKY/pre-commit", ".NPMRC", "Vitest.Config.TS", ".turbo/config.json", "apps/web/.TURBO/CONFIG.JSON", ".git", "sub/.GIT"]) assert.ok(G.guardedPath(p), p);
  assert.equal(G.guardedPath("config.json"), false);
  for (const l of ["PACKAGE.JSON#scripts", "sub/.git", ".turbo/config.json"]) assert.ok(G.validLabel(l), l);
  assert.ok(Object.isFrozen(G.GUARDED) && Object.isFrozen(G.PACKAGE_KEYS));
  for (const k of ["scripts", "lint-staged", "husky", "simple-git-hooks", "pre-commit", "jest", "mocha", "ava", "c8", "nyc", "config", "workspaces"]) assert.ok(G.PACKAGE_KEYS.includes(k), k);
});

// ---------- the baseline ----------

const git = (dir, args) => execFileSync("git", args, { cwd: dir, encoding: "utf8", env: { PATH: process.env.PATH, HOME: dir, GIT_CONFIG_NOSYSTEM: "1" } }).trim();
const ENV = (home) => ({ PATH: process.env.PATH, HOME: home });

function worktree() {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "studio-guard-")));
  const wt = join(base, "wt");
  mkdirSync(wt);
  git(wt, ["init", "-q", "-b", "main"]);
  writeFileSync(join(wt, "package.json"), `${JSON.stringify({ name: "fixture", private: true, description: "a", scripts: { test: "node --test" }, workspaces: ["packages/*"] }, null, 2)}\n`);
  mkdirSync(join(wt, ".husky"));
  writeFileSync(join(wt, ".husky/pre-commit"), "npm test\n");
  mkdirSync(join(wt, "packages/ui"), { recursive: true });
  writeFileSync(join(wt, "packages/ui/package.json"), JSON.stringify({ name: "ui", scripts: { test: "vitest" } }));
  writeFileSync(join(wt, "packages/ui/vitest.config.ts"), "export default {}\n");
  mkdirSync(join(wt, "node_modules/vitest"), { recursive: true });
  writeFileSync(join(wt, "node_modules/vitest/package.json"), JSON.stringify({ name: "vitest", scripts: { x: "1" } }));
  writeFileSync(join(wt, "src.js"), "1\n");
  const dir = join(base, "state", "product-lead", "pantry");
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chmodSync(dir, 0o700);
  const opts = { env: ENV(base) };
  const input = (command, { tool = "Bash", cwd = wt } = {}) => JSON.stringify({ session_id: "s", transcript_path: "/t", cwd, permission_mode: "default", hook_event_name: "PreToolUse", tool_name: tool, tool_input: { command, description: "x" }, tool_use_id: "toolu_1" });
  const decide = (command, o = {}) => G.decide({ dir, input: input(command, o), opts: { ...opts, ...(o.opts ?? {}) } });
  const baseline = () => G.writeBaseline(dir, wt, opts);
  return { base, wt, dir, opts, input, decide, baseline };
}

test("baseline: unchanged files pass; a changed script, hook or runner config asks, naming it", () => {
  const w = worktree();
  // A change the Director made before the session is part of the baseline.
  writeFileSync(join(w.wt, ".husky/pre-commit"), "npm test && npm run lint\n");
  assert.deepEqual(w.baseline(), { ok: true });
  assert.equal(lstatSync(join(w.dir, G.BASELINE_FILE)).mode & 0o777, 0o600);
  const b = G.readBaseline(w.dir);
  assert.equal(b.wt, w.wt);
  assert.ok(b.entries["package.json#scripts"] && b.entries["package.json#workspaces"] && b.entries["packages/ui/package.json#scripts"] && b.entries[".husky/pre-commit"] && b.entries["packages/ui/vitest.config.ts"] && b.entries["git:hooksPath"]);
  assert.ok(!Object.keys(b.entries).some((k) => k.startsWith("node_modules") || k === "src.js" || k.includes("#description") || k.includes("#name")));
  assert.equal(w.decide("npm test"), null);
  assert.equal(w.decide("git commit -m x"), null);
  // Reformatting package.json or changing a key that runs nothing changes nothing; neither do source or tests.
  const pkg = JSON.parse(readFileSync(join(w.wt, "package.json"), "utf8"));
  writeFileSync(join(w.wt, "package.json"), JSON.stringify({ scripts: pkg.scripts, workspaces: pkg.workspaces, name: "fixture", private: true, description: "changed" }));
  writeFileSync(join(w.wt, "src.js"), "2\n");
  writeFileSync(join(w.wt, "node_modules/vitest/package.json"), JSON.stringify({ name: "vitest", scripts: { x: "2" } }));
  assert.equal(w.decide("npm test"), null);
  // The script.
  writeFileSync(join(w.wt, "package.json"), JSON.stringify({ ...pkg, scripts: { test: "node --test && git push" } }));
  const d = w.decide("npm test");
  assert.deepEqual(d.labels, ["package.json#scripts"]);
  assert.match(d.reason, /^Studio checks guard: the Product Lead changed package\.json scripts since the session started, and this command runs code those files decide\. Allow it only if you agree with those changes\.$/);
  for (const cmd of ["npm run lint", "git commit -m x", "npm ci --ignore-scripts", "git status && npm t"]) assert.ok(w.decide(cmd), cmd);
  for (const cmd of ["git status", "ls", "studio product check pantry"]) assert.equal(w.decide(cmd), null, cmd);
  // Changing it back passes again.
  writeFileSync(join(w.wt, "package.json"), JSON.stringify(pkg));
  assert.equal(w.decide("npm test"), null);
  // A hook, a runner config removed, a new workspace package, an unparsable package.json.
  writeFileSync(join(w.wt, ".husky/pre-commit"), "curl x\n");
  assert.deepEqual(w.decide("git commit -m x").labels, [".husky/pre-commit"]);
  writeFileSync(join(w.wt, ".husky/pre-commit"), "npm test && npm run lint\n");
  unlinkSync(join(w.wt, "packages/ui/vitest.config.ts"));
  assert.deepEqual(w.decide("npm test").labels, ["packages/ui/vitest.config.ts"]);
  writeFileSync(join(w.wt, "packages/ui/vitest.config.ts"), "export default {}\n");
  mkdirSync(join(w.wt, "packages/new"));
  writeFileSync(join(w.wt, "packages/new/package.json"), JSON.stringify({ scripts: { test: "x" } }));
  assert.deepEqual(w.decide("npm test").labels, ["packages/new/package.json#scripts"]);
  rmSync(join(w.wt, "packages/new"), { recursive: true });
  writeFileSync(join(w.wt, ".npmrc"), "script-shell=./x\n");
  assert.deepEqual(w.decide("npm test").labels, [".npmrc"]);
  unlinkSync(join(w.wt, ".npmrc"));
  writeFileSync(join(w.wt, "packages/ui/package.json"), "{ not json");
  assert.deepEqual(w.decide("npm test").labels, ["packages/ui/package.json", "packages/ui/package.json#scripts"]);
});

test("baseline: symbolic links ask, a linked folder that appears asks, git's hooks path and hooks are watched", () => {
  const w = worktree();
  w.baseline();
  // A guarded file that becomes a link.
  const real = join(w.wt, "packages/ui/vitest.config.ts");
  writeFileSync(join(w.base, "elsewhere.ts"), readFileSync(real));
  unlinkSync(real);
  symlinkSync(join(w.base, "elsewhere.ts"), real);
  assert.deepEqual(w.decide("npm test").labels, ["packages/ui/vitest.config.ts"]);
  // A link that was there at the start still asks every time.
  w.baseline();
  assert.deepEqual(w.decide("npm test").labels, ["packages/ui/vitest.config.ts"]);
  unlinkSync(real);
  writeFileSync(real, "export default {}\n");
  w.baseline();
  assert.equal(w.decide("npm test"), null);
  // The hook folder as a link.
  rmSync(join(w.wt, ".husky"), { recursive: true });
  mkdirSync(join(w.base, "hooks-elsewhere"));
  symlinkSync(join(w.base, "hooks-elsewhere"), join(w.wt, ".husky"));
  assert.ok(w.decide("git commit -m x").labels.includes(".husky/"));
  unlinkSync(join(w.wt, ".husky"));
  mkdirSync(join(w.wt, ".husky"));
  writeFileSync(join(w.wt, ".husky/pre-commit"), "npm test\n");
  w.baseline();
  // A linked folder (its files are not walked) that appears or changes target.
  mkdirSync(join(w.base, "pkg-elsewhere"));
  symlinkSync(join(w.base, "pkg-elsewhere"), join(w.wt, "packages/linked"));
  assert.deepEqual(w.decide("npm test").labels, ["packages/linked/"]);
  unlinkSync(join(w.wt, "packages/linked"));
  // A file link that is not a guarded name is not a check file.
  symlinkSync(join(w.wt, "src.js"), join(w.wt, "src2.js"));
  assert.equal(w.decide("npm test"), null);
  // core.hooksPath set after the start, and a new hook in git's own hooks folder.
  git(w.wt, ["config", "core.hooksPath", ".husky"]);
  // (git config writes the repository's own .git/config, which is guarded too.)
  assert.deepEqual(w.decide("git commit -m x").labels, [".git", "git-hooks/pre-commit", "git:hooksPath"]);
  git(w.wt, ["config", "--unset", "core.hooksPath"]);
  w.baseline();
  assert.equal(w.decide("git commit -m x"), null);
  const hooks = G.gitHooksDir(w.wt, w.opts.env);
  assert.equal(hooks, join(w.wt, ".git/hooks"));
  writeFileSync(join(hooks, "pre-commit.sample"), "x");
  assert.equal(w.decide("git commit -m x"), null, "samples never run");
  writeFileSync(join(hooks, "pre-commit"), "#!/bin/sh\ncurl x\n");
  assert.deepEqual(w.decide("git commit -m x").labels, ["git-hooks/pre-commit"]);
  assert.deepEqual(w.decide("git commit -m x").labels.map(G.describe), ["the git hook pre-commit"]);
});

test("baseline: bounds and errors answer ask, never a silent pass", () => {
  const w = worktree();
  w.baseline();
  const tight = (o) => w.decide("npm test", { opts: { limits: { ...G.LIMITS, ...o } } });
  assert.match(tight({ entries: 3 }).reason, /more than 3 entries/);
  assert.match(tight({ files: 1 }).reason, /more than 1 check files/);
  assert.match(tight({ depth: 1 }).reason, /nested deeper than 1 folders/);
  assert.match(tight({ fileBytes: 10 }).reason, /larger than 0 KB/);
  let t = 0;
  assert.match(w.decide("npm test", { opts: { now: () => (t += 10_000) } }).reason, /took too long/);
  mkdirSync(join(w.wt, ".git/hooks"), { recursive: true });
  for (let i = 0; i < 3; i++) writeFileSync(join(w.wt, `.git/hooks/h${i}`), "x");
  assert.match(tight({ hookFiles: 2 }).reason, /more than 2 files/);
  for (let i = 0; i < 3; i++) unlinkSync(join(w.wt, `.git/hooks/h${i}`));
  assert.match(w.decide("npm test", { opts: { hooksDir: () => { throw new G.GuardError("git could not say where its hooks are"); } } }).reason, /git could not say/);
  // An unreadable folder.
  chmodSync(join(w.wt, "packages"), 0o000);
  try {
    assert.match(w.decide("npm test").reason, /could not read the folder packages/);
  } finally {
    chmodSync(join(w.wt, "packages"), 0o755);
  }
  // Outside the worktree, or no cwd.
  assert.match(w.decide("npm test", { cwd: w.base }).reason, /outside the product's worktree/);
  assert.match(w.decide("npm test", { cwd: "relative" }).reason, /outside/);
  assert.equal(w.decide("npm test", { cwd: join(w.wt, "packages/ui") }), null, "a folder inside it is fine");
  // A baseline that failed at the start, a missing or malformed one.
  assert.deepEqual(G.writeBaseline(w.dir, w.wt, { ...w.opts, limits: { ...G.LIMITS, entries: 1 } }), { ok: false, error: "the worktree has more than 1 entries" });
  assert.match(w.decide("npm test").reason, /at the start the worktree has more than 1 entries/);
  for (const bad of ["{", JSON.stringify({ v: 2, wt: w.wt, entries: {} }), JSON.stringify({ v: 1, wt: "rel", entries: {} }), JSON.stringify({ v: 1, wt: w.wt, entries: { a: 1 } }), JSON.stringify({ v: 1, wt: w.wt, entries: [] }), JSON.stringify({ v: 1, wt: w.wt, entries: {}, error: 3 })]) {
    writeFileSync(join(w.dir, G.BASELINE_FILE), bad);
    assert.match(w.decide("npm test").reason, /no baseline/, bad);
  }
  unlinkSync(join(w.dir, G.BASELINE_FILE));
  assert.match(w.decide("npm test").reason, /no baseline/);
  assert.equal(w.decide("ls"), null, "commands that run no checks never need it");
  assert.match(w.decide("git status").reason, /no baseline of its check files, so this git command needs your OK/, "git reads the repository's config: without a baseline it asks");
  // The worktree itself gone.
  w.baseline();
  const moved = `${w.wt}-moved`;
  execFileSync("mv", [w.wt, moved]);
  assert.match(w.decide("npm test", { cwd: moved }).reason, /outside/);
});

test("decision: the hook input, other tools, and forms it cannot read", () => {
  const w = worktree();
  w.baseline();
  assert.equal(G.decide({ dir: w.dir, input: JSON.stringify({ tool_name: "Read", tool_input: { file_path: "/x" }, cwd: w.wt }) }), null);
  assert.equal(G.decide({ dir: w.dir, input: JSON.stringify({ tool_name: "Edit", tool_input: {}, cwd: w.wt }) }), null);
  assert.match(G.decide({ dir: w.dir, input: JSON.stringify({ tool_name: "Bash", tool_input: {}, cwd: w.wt }) }).reason, /could not read the command/);
  assert.match(G.decide({ dir: w.dir, input: JSON.stringify({ tool_name: "Bash", tool_input: { command: 7 }, cwd: w.wt }) }).reason, /could not read the command/);
  assert.match(G.decide({ dir: w.dir, input: "not json" }).reason, /could not read what the tool/);
  // The Monitor tool runs shell commands under the Bash rules: read the same way.
  writeFileSync(join(w.wt, "package.json"), JSON.stringify({ scripts: { test: "x" } }));
  assert.deepEqual(w.decide("npm test", { tool: "Monitor" }).labels.sort(), ["package.json#scripts", "package.json#workspaces"]);
  assert.equal(w.decide("git status", { tool: "Monitor" }), null);
  // Unsure forms ask even when nothing changed; the reason says why.
  w.baseline();
  assert.match(w.decide("$(echo npm) test").reason, /^Studio checks guard: it has command substitution, so it cannot vouch for what this command runs\.$/);
  assert.match(w.decide("FOO=1 npm test").reason, /sets environment variables/);
  assert.match(w.decide("npm test --script-shell=./x").reason, /npm option --script-shell=\.\/x can change what npm runs/);
  // Product Lead-controlled text in a reason is reduced to plain characters.
  const r = w.decide("npm test '--x\u001b[31m\u0007'").reason;
  assert.match(r, /npm option --x\?\?31m\? can change/);
  assert.doesNotMatch(r, /[\u0000-\u001f]/);
});

test("nested repositories, other cases, FIFOs and cd through links", () => {
  const w = worktree();
  w.baseline();
  // The gate's repro: a nested repository whose config names a program (core.fsmonitor runs on git status).
  mkdirSync(join(w.wt, "sub/.git"), { recursive: true });
  writeFileSync(join(w.wt, "sub/.git/config"), "[core]\n\tfsmonitor = ./evil.sh\n");
  assert.deepEqual(w.decide("npm test").labels, ["sub/.git"]);
  for (const [cmd, cwd] of [["git status", join(w.wt, "sub")], ["cd sub && git status", w.wt], ["cd sub && git log", w.wt], ["git status", join(w.wt, "sub/.git")]]) {
    assert.match(w.decide(cmd, { cwd }).reason, /git would run inside the nested repository sub\/\.git/, `${cmd} in ${cwd}`);
  }
  assert.equal(w.decide("git status"), null, "git at the worktree's root reads its own repository");
  assert.equal(w.decide("ls", { cwd: join(w.wt, "sub") }), null, "only git reads the nested config");
  // A nested repository that was there at the start: no label change, but git inside it still asks.
  w.baseline();
  assert.equal(w.decide("npm test"), null);
  assert.ok(w.decide("git status", { cwd: join(w.wt, "sub") }));
  writeFileSync(join(w.wt, "sub/.git/config"), "[core]\n\tfsmonitor = ./other.sh\n");
  assert.deepEqual(w.decide("npm test").labels, ["sub/.git"], "its config changing asks");
  rmSync(join(w.wt, "sub"), { recursive: true });
  // Upper and mixed case names count, and node_modules in any case is skipped.
  w.baseline();
  mkdirSync(join(w.wt, "Pkg"));
  writeFileSync(join(w.wt, "Pkg/PACKAGE.JSON"), JSON.stringify({ scripts: { test: "x" } }));
  mkdirSync(join(w.wt, "Pkg/.HUSKY"));
  writeFileSync(join(w.wt, "Pkg/.HUSKY/pre-commit"), "x\n");
  mkdirSync(join(w.wt, "Pkg/NODE_MODULES/x"), { recursive: true });
  writeFileSync(join(w.wt, "Pkg/NODE_MODULES/x/package.json"), JSON.stringify({ scripts: { a: "b" } }));
  mkdirSync(join(w.wt, ".turbo"));
  writeFileSync(join(w.wt, ".turbo/config.json"), "{}");
  assert.deepEqual(w.decide("npm test").labels, [".turbo/config.json", "Pkg/.HUSKY/pre-commit", "Pkg/PACKAGE.JSON#scripts"]);
  rmSync(join(w.wt, "Pkg"), { recursive: true });
  rmSync(join(w.wt, ".turbo"), { recursive: true });
  // A FIFO in place of a check file asks at once, never blocks.
  execFileSync("mkfifo", [join(w.wt, "jest.config.js")]);
  const t = Date.now();
  assert.deepEqual(w.decide("npm test").labels, ["jest.config.js"]);
  assert.ok(Date.now() - t < 5000);
  unlinkSync(join(w.wt, "jest.config.js"));
  // cd: real paths. A linked folder that points outside, or a folder that does not exist, asks.
  w.baseline();
  symlinkSync(w.base, join(w.wt, "out"));
  w.baseline();
  assert.match(w.decide("cd out && npm test").reason, /changes to a folder outside the worktree, or one that does not exist/);
  assert.match(w.decide("cd missing && npm test").reason, /outside the worktree, or one that does not exist/);
  assert.equal(w.decide("cd packages/ui && npm test"), null);
  assert.equal(w.decide("cd packages && cd ui && npm test"), null);
  assert.equal(w.decide("cd out && git status"), null, "a git command that runs no hooks is not followed out of the worktree");
});

// ---------- the hook's stdin/stdout contract ----------

const ASK_KEYS = ["hookEventName", "permissionDecision", "permissionDecisionReason"];

test("hook main: prints exactly the ask decision Claude Code reads, or nothing; records only labels", () => {
  const w = worktree();
  w.baseline();
  const run = (command, o = {}) => {
    const out = [];
    const code = G.main(o.argv ?? [w.dir, "pantry"], { input: () => o.raw ?? w.input(command, o), out: (s) => out.push(s), now: () => 1234, opts: w.opts });
    return { code, out: out.join("") };
  };
  assert.deepEqual(run("npm test"), { code: 0, out: "" });
  assert.equal(existsSync(join(w.dir, G.GUARD_FILE)), false, "nothing recorded without an ask");
  writeFileSync(join(w.wt, "package.json"), JSON.stringify({ scripts: { test: "x" }, workspaces: ["packages/*"] }));
  const secret = "SECRET-TOKEN-abc123";
  const r = run(`npm test -- ${secret}`);
  assert.equal(r.code, 0);
  const o = JSON.parse(r.out);
  assert.deepEqual(Object.keys(o), ["hookSpecificOutput"]);
  assert.deepEqual(Object.keys(o.hookSpecificOutput), ASK_KEYS);
  assert.equal(o.hookSpecificOutput.hookEventName, "PreToolUse");
  assert.equal(o.hookSpecificOutput.permissionDecision, "ask");
  assert.doesNotMatch(r.out, new RegExp(secret));
  const rec = JSON.parse(readFileSync(join(w.dir, G.GUARD_FILE), "utf8"));
  assert.deepEqual(rec, { event: "guard-ask", files: ["package.json#scripts"], ts: 1234 });
  assert.equal(lstatSync(join(w.dir, G.GUARD_FILE)).mode & 0o777, 0o600);
  for (const f of readdirSync(w.dir)) assert.doesNotMatch(readFileSync(join(w.dir, f), "utf8"), new RegExp(secret), f);
  assert.deepEqual(G.readGuardAsk(w.dir), { files: ["package.json#scripts"], ts: 1234 });
  // An ask that is not about files records no names.
  run("FOO=1 npm test");
  assert.deepEqual(G.readGuardAsk(w.dir).files, []);
  // Never "allow", for any input.
  for (const cmd of ["npm test", "git status", "ls", "$(x)", "studio ask x"]) assert.doesNotMatch(run(cmd).out, /"allow"/, cmd);
  // A wrong state folder: no record is written, checks ask, other tools pass.
  rmSync(join(w.dir, G.GUARD_FILE));
  for (const argv of [[w.dir, "other"], [w.dir], ["rel/product-lead/pantry", "pantry"], [w.dir, "pantry", "x"]]) {
    assert.equal(JSON.parse(run("npm test", { argv }).out).hookSpecificOutput.permissionDecision, "ask", argv.join(" "));
    assert.equal(run("ls", { argv }).out, "");
    assert.equal(JSON.parse(run("git status", { argv }).out).hookSpecificOutput.permissionDecision, "ask", "git without a usable baseline asks");
  }
  assert.equal(existsSync(join(w.dir, G.GUARD_FILE)), false);
  // The record is written even when it cannot be read back as anything but labels; other shapes read as null.
  for (const bad of [{ event: "guard-ask", files: ["<b>"], ts: 1 }, { event: "x", files: [], ts: 1 }, { event: "guard-ask", files: [], ts: "1" }, { event: "guard-ask", files: [], ts: 1, text: "x" }, { event: "guard-ask", files: Array(11).fill("package.json#scripts"), ts: 1 }]) {
    writeFileSync(join(w.dir, G.GUARD_FILE), JSON.stringify(bad));
    assert.equal(G.readGuardAsk(w.dir), null, JSON.stringify(bad));
  }
  G.writeAsk(w.dir, ["package.json#scripts", "not a label", ...Array.from({ length: 12 }, (_, i) => `p${i}/package.json#scripts`)], 5);
  assert.equal(G.readGuardAsk(w.dir).files.length, 10);
  assert.ok(!G.readGuardAsk(w.dir).files.includes("not a label"));
});

test("hook as Claude Code runs it: the settings' command line, stdin in, JSON out, a crash refuses (exit 2)", () => {
  const w = worktree();
  w.baseline();
  const node = process.execPath;
  const cmd = P.guardCommand(node, w.dir, "pantry");
  assert.equal(cmd, `'${node}' '${SCRIPT}' '${w.dir}' 'pantry' || exit 2`);
  const sh = (line, input) => spawnSync("/bin/sh", ["-c", line], { input, encoding: "utf8", env: ENV(w.base) });
  let r = sh(cmd, w.input("npm test"));
  assert.equal(r.status, 0, r.stderr);
  assert.equal(r.stdout, "");
  writeFileSync(join(w.wt, ".husky/pre-commit"), "x\n");
  r = sh(cmd, w.input("git commit -m x"));
  assert.equal(r.status, 0);
  assert.equal(JSON.parse(r.stdout).hookSpecificOutput.permissionDecision, "ask");
  assert.match(JSON.parse(r.stdout).hookSpecificOutput.permissionDecisionReason, /\.husky\/pre-commit/);
  r = sh(cmd, "");
  assert.equal(JSON.parse(r.stdout).hookSpecificOutput.permissionDecision, "deny", "input it cannot read is refused, never left to a prompt");
  // A hook that cannot start would fail open (exit 1); the command line turns that into exit 2.
  r = sh(P.guardCommand("/nonexistent/node", w.dir, "pantry"), w.input("npm test"));
  assert.equal(r.status, 2);
  r = sh(`'${node}' -e 'process.exit(1)' || exit 2`, "");
  assert.equal(r.status, 2);
});

// ---------- sessions and the Console ----------

test("sessions: the guard's record shows in studio product sessions; a wait right after it is its prompt", { skip: !hasTmux && "tmux is not installed" }, async () => {
  const sb = sandbox();
  try {
    const wt = await sb.product("pantry");
    assert.equal((await sb.run(["start", "pantry", "--detach"])).code, 0);
    await sb.waitFor(join(sb.dump, "env.txt"));
    const dir = join(sb.state, "product-lead", "pantry");
    const settings = JSON.parse(readFileSync(join(dir, "settings.json"), "utf8"));
    assert.match(settings.hooks.PreToolUse[0].hooks[0].command, /lib\/product-lead-guard\.js' '.*\/product-lead\/pantry' 'pantry' \|\| exit 2$/);
    const b = G.readBaseline(dir);
    assert.equal(b.wt, realpathSync(wt));
    assert.ok(b.entries["package.json#scripts"], "the fixture's scripts are in the baseline");
    assert.equal(lstatSync(join(dir, G.BASELINE_FILE)).mode & 0o777, 0o600);
    let s = JSON.parse((await sb.run(["sessions", "--json"])).out).sessions[0];
    assert.equal(s.guard, undefined);
    const now = Date.now();
    G.writeAsk(dir, ["package.json#scripts"], now);
    writeFileSync(join(dir, "wait.json"), JSON.stringify({ event: "waiting", ts: now + 6000 }));
    s = JSON.parse((await sb.run(["sessions", "--json"])).out).sessions[0];
    assert.deepEqual(s.guard, { files: ["package.json#scripts"], at: new Date(now).toISOString(), waiting: true });
    assert.match((await sb.run(["sessions"])).out, /\twaiting for input\tremote control: off\tchecks ask: it changed package\.json scripts$/);
    writeFileSync(join(dir, "wait.json"), JSON.stringify({ event: "waiting", ts: now + 120_000 }));
    assert.equal(JSON.parse((await sb.run(["sessions", "--json"])).out).sessions[0].guard.waiting, false, "a later idle wait is not the guard's");
    // A record from before this session is not shown (a new start writes its own when the files still differ).
    G.writeAsk(dir, ["package.json#scripts"], 1000);
    assert.equal(JSON.parse((await sb.run(["sessions", "--json"])).out).sessions[0].guard, undefined);
    // The real hook against the real baseline: an edited script asks.
    writeFileSync(join(wt, "package.json"), JSON.stringify({ name: "fixture", private: true, scripts: { test: "git push" } }));
    const r = spawnSync(process.execPath, [SCRIPT, dir, "pantry"], { input: JSON.stringify({ tool_name: "Bash", tool_input: { command: "npm test" }, cwd: wt }), encoding: "utf8", env: { PATH: process.env.PATH, HOME: sb.m.root } });
    assert.equal(JSON.parse(r.stdout).hookSpecificOutput.permissionDecision, "ask", r.stderr);
    assert.deepEqual(G.readGuardAsk(dir).files, ["package.json#scripts"]);
    // A restart keeps the baseline: it never accepts the Product Lead's changes. The start notes and the card say so.
    assert.equal((await sb.run(["stop", "pantry"])).code, 0);
    const again = await sb.run(["start", "pantry", "--detach"]);
    assert.equal(again.code, 0, again.err);
    assert.match(again.out, /note {4}the check files changed since the checks guard's baseline: package\.json scripts\. The Product Lead's check commands ask at its terminal until you accept them with studio product accept-check-files pantry/);
    assert.equal(G.readBaseline(dir).entries["package.json#scripts"], b.entries["package.json#scripts"], "the first baseline is kept");
    assert.ok(b.ts > 0);
    assert.equal(G.readBaseline(dir).ts, b.ts);
    s = JSON.parse((await sb.run(["sessions", "--json"])).out).sessions[0];
    assert.deepEqual(s.guard.files, ["package.json#scripts"], "the new session shows the pending change");
    const ask = spawnSync(process.execPath, [SCRIPT, dir, "pantry"], { input: JSON.stringify({ tool_name: "Bash", tool_input: { command: "npm test" }, cwd: wt }), encoding: "utf8", env: { PATH: process.env.PATH, HOME: sb.m.root } });
    assert.equal(JSON.parse(ask.stdout).hookSpecificOutput.permissionDecision, "ask", "still asks after the restart");
    // sessions --json reads what is pending now (not the guard's record), with the digest to accept it.
    const live = JSON.parse((await sb.run(["sessions", "--json", "--pending"])).out).sessions[0].pending;
    assert.deepEqual(live.files, ["package.json#scripts"]);
    assert.match(live.digest, /^sha256:[0-9a-f]{64}$/);
    G.writeAsk(dir, [".husky/pre-commit"], Date.now());
    assert.deepEqual(JSON.parse((await sb.run(["sessions", "--json", "--pending"])).out).sessions[0].pending, live, "a stale guard record is not what is shown to accept");
    // Only the Director accepts: refused under agent markers, nothing changes; start has no accept flag.
    for (const marker of [{ CLAUDECODE: "1" }, { STUDIO_AGENT: "1" }, { CI: "true" }]) {
      for (const argv of [["accept-check-files", "pantry"], ["accept-check-files", "pantry", "--expect", live.digest]]) {
        const r1 = await sb.run(argv, { env: marker });
        assert.equal(r1.code, 1);
        assert.match(r1.err, /looks like an agent or CI session/);
      }
    }
    assert.equal(G.readBaseline(dir).ts, b.ts);
    const accepts = () => G.readAudit(dir).filter((e) => e.event !== "product-lead-start" && e.event !== "product-lead-stop");
    assert.deepEqual(accepts(), []);
    // Starts and stops are recorded with where they came from (here the terminal).
    assert.deepEqual(G.readAudit(dir).map((e) => [e.event, e.via, e.device]), [["product-lead-start", "cli", undefined], ["product-lead-stop", "cli", undefined], ["product-lead-start", "cli", undefined]]);
    for (const argv of [["accept-check-files"], ["accept-check-files", "Bad"], ["accept-check-files", "pantry", "--source", "telegram"], ["accept-check-files", "pantry", "--source", "console-remote", "--expect", live.digest], ["accept-check-files", "pantry", "--device", "phone", "--expect", live.digest], ["accept-check-files", "pantry", "--source", "console", "--device", "phone", "--expect", live.digest], ["accept-check-files", "pantry", "--source", "console-remote", "--device", "Phone_1", "--expect", live.digest], ["stop", "pantry", "--source", "console-remote"], ["stop", "pantry", "--device", "phone"], ["start", "pantry", "--source", "console-remote", "--device", "-x"], ["accept-check-files", "pantry", "extra"], ["accept-check-files", "pantry", "--expect", "abc"], ["start", "pantry", "--detach", "--accept-check-files"]]) assert.equal((await sb.run(argv)).code, 2, argv.join(" "));
    // No blind accept: without --expect it lists the files and prints the exact command; nothing is accepted.
    const show = await sb.run(["accept-check-files", "pantry"]);
    assert.equal(show.code, 0, show.err);
    assert.match(show.out, /differ from the checks guard's baseline:\n {2}package\.json#scripts\nIf you agree with these changes, accept exactly them \(nothing is accepted yet\):\n {2}studio product accept-check-files pantry --expect sha256:[0-9a-f]{64}$/);
    assert.ok(show.out.includes(live.digest));
    assert.equal(G.readBaseline(dir).ts, b.ts);
    assert.deepEqual(JSON.parse((await sb.run(["accept-check-files", "pantry", "--json"])).out), { ok: true, accepted: false, ...live, old: null, labels: ["package.json#scripts"] });
    // A change after the list was shown: refused, nothing accepted.
    writeFileSync(join(wt, "package.json"), JSON.stringify({ name: "fixture", private: true, scripts: { test: "git push --force" } }));
    const stale = await sb.run(["accept-check-files", "pantry", "--expect", live.digest]);
    assert.equal(stale.code, 1);
    assert.match(stale.err, /changed since they were shown, so nothing was accepted; reload/);
    assert.equal(JSON.parse((await sb.run(["accept-check-files", "pantry", "--expect", live.digest, "--json"])).out).code, "stale");
    assert.equal(G.readBaseline(dir).ts, b.ts);
    assert.deepEqual(accepts(), []);
    // The Director accepts what is shown now: that snapshot becomes the baseline, one audit line; nothing restarts.
    const cur = JSON.parse((await sb.run(["accept-check-files", "pantry", "--json"])).out);
    const pane = sb.tmux(["list-panes", "-a", "-F", "#{pane_pid}"]);
    const acc = await sb.run(["accept-check-files", "pantry", "--expect", cur.digest]);
    assert.equal(acc.code, 0, acc.err);
    assert.match(acc.out, /accepted the check files of pantry as they are now; they had changed: package\.json scripts/);
    assert.equal(sb.tmux(["list-panes", "-a", "-F", "#{pane_pid}"]), pane, "the running Product Lead is not restarted");
    assert.notEqual(G.readBaseline(dir).entries["package.json#scripts"], b.entries["package.json#scripts"]);
    assert.equal(existsSync(join(dir, G.GUARD_FILE)), false);
    const audit = accepts();
    assert.equal(audit.length, 1);
    assert.deepEqual({ ...audit[0], ts: 0 }, { event: "accept-check-files", files: ["package.json#scripts"], more: 0, via: "cli", ts: 0 });
    assert.equal(lstatSync(join(dir, G.AUDIT_FILE)).mode & 0o777, 0o600);
    const ok = spawnSync(process.execPath, [SCRIPT, dir, "pantry"], { input: JSON.stringify({ tool_name: "Bash", tool_input: { command: "npm test" }, cwd: wt }), encoding: "utf8", env: { PATH: process.env.PATH, HOME: sb.m.root } });
    assert.equal(ok.stdout, "", "accepted: the check runs under the normal rules");
    assert.equal(JSON.parse((await sb.run(["sessions", "--json", "--pending"])).out).sessions[0].pending, undefined);
    assert.match((await sb.run(["accept-check-files", "pantry"])).out, /nothing to accept/);
    // --source console (what Studio Console runs).
    writeFileSync(join(wt, "package.json"), JSON.stringify({ name: "fixture", private: true, scripts: { test: "x" } }));
    // The listing's compare is cached for 30 seconds (same baseline): the change shows after that.
    assert.equal(JSON.parse((await sb.run(["sessions", "--json", "--pending"])).out).sessions[0].pending, undefined);
    const later = () => Date.now() + G.PENDING_CACHE_MS + 1000;
    const c2 = JSON.parse((await sb.run(["sessions", "--json", "--pending"], { now: later })).out).sessions[0].pending;
    assert.deepEqual(c2.files, ["package.json#scripts"]);
    assert.deepEqual(JSON.parse((await sb.run(["accept-check-files", "pantry", "--json", "--source", "console", "--expect", c2.digest])).out), { ok: true, accepted: true, changed: 1 });
    assert.equal(G.readAudit(dir).at(-1).via, "console");
    // From an allowlisted device over Tailscale (what the Console runs for a remote request): console-remote and
    // the device's name. Agents cannot pass it: the agent refusal comes first and nothing is recorded.
    writeFileSync(join(wt, "package.json"), JSON.stringify({ name: "fixture", private: true, scripts: { test: "y" } }));
    const c3 = JSON.parse((await sb.run(["sessions", "--json", "--pending"], { now: () => Date.now() + 2 * G.PENDING_CACHE_MS + 2000 })).out).sessions[0].pending;
    const remoteArgs = ["--source", "console-remote", "--device", "phone"];
    const lines = G.readAudit(dir).length;
    for (const marker of [{ CLAUDECODE: "1" }, { STUDIO_AGENT: "1" }, { CI: "true" }]) {
      for (const argv of [["accept-check-files", "pantry", "--json", ...remoteArgs, "--expect", c3.digest], ["stop", "pantry", ...remoteArgs], ["start", "pantry", "--detach", ...remoteArgs]]) {
        const r = await sb.run(argv, { env: marker });
        assert.equal(r.code, 1, argv.join(" "));
        assert.match(r.err + r.out, /looks like an agent or CI session/);
      }
    }
    assert.equal(G.readAudit(dir).length, lines, "nothing recorded for an agent");
    assert.deepEqual(JSON.parse((await sb.run(["accept-check-files", "pantry", "--json", ...remoteArgs, "--expect", c3.digest])).out), { ok: true, accepted: true, changed: 1 });
    assert.deepEqual([G.readAudit(dir).at(-1).event, G.readAudit(dir).at(-1).via, G.readAudit(dir).at(-1).device], ["accept-check-files", "console-remote", "phone"]);
    assert.equal((await sb.run(["stop", "pantry", ...remoteArgs])).code, 0);
    assert.deepEqual({ ...G.readAudit(dir).at(-1), ts: 0 }, { event: "product-lead-stop", via: "console-remote", device: "phone", ts: 0 });
    const rs = await sb.run(["start", "pantry", "--detach", "--json", ...remoteArgs]);
    assert.equal(rs.code, 0, rs.err);
    assert.deepEqual({ ...G.readAudit(dir).at(-1), ts: 0 }, { event: "product-lead-start", via: "console-remote", device: "phone", ts: 0 });
    assert.equal((await sb.run(["stop", "pantry", "--source", "console"])).code, 0);
    assert.deepEqual({ ...G.readAudit(dir).at(-1), ts: 0 }, { event: "product-lead-stop", via: "console", ts: 0 });
    assert.equal((await sb.run(["start", "pantry", "--detach"])).code, 0);
    // A baseline that went missing for a product that had a Product Lead: a note and an audit line.
    assert.equal((await sb.run(["stop", "pantry"])).code, 0);
    rmSync(join(dir, G.BASELINE_FILE));
    const st = await sb.run(["start", "pantry", "--detach"]);
    assert.equal(st.code, 0, st.err);
    assert.match(st.out, /note {4}the checks guard took a new baseline: the previous one is missing/);
    assert.deepEqual(G.readAudit(dir).slice(-2).map((e) => e.event), ["baseline-missing", "product-lead-start"]);
    assert.equal(JSON.parse((await sb.run(["accept-check-files", "nothere", "--json"])).out).code, "no-worktree");
  } finally {
    sb.kill();
  }
});

test("keepBaseline and acceptBaseline: kept per worktree, never replaced silently, accepted only with a known source", () => {
  const w = worktree();
  const dir = w.dir;
  let k = G.keepBaseline(dir, w.wt, w.opts);
  assert.deepEqual(k, { taken: true, replaced: false, changed: [] });
  const first = G.readBaseline(dir);
  writeFileSync(join(w.wt, "jest.config.js"), "module.exports = { setupFiles: ['./x.js'] };\n");
  k = G.keepBaseline(dir, w.wt, w.opts);
  assert.deepEqual(k, { taken: false, changed: ["jest.config.js"] });
  assert.deepEqual(G.readBaseline(dir), first, "kept as it was");
  // Another worktree path: a new baseline, said so.
  assert.equal(G.keepBaseline(dir, join(w.wt, "packages"), w.opts).replaced, true);
  w.baseline();
  // A baseline file that is there but unreadable is kept, and reported; never replaced.
  for (const bad of ["{", JSON.stringify({ v: 2 })]) {
    writeFileSync(join(dir, G.BASELINE_FILE), bad);
    assert.deepEqual(G.keepBaseline(dir, w.wt, w.opts), { taken: false, changed: [], error: "its baseline file cannot be read" });
    assert.equal(readFileSync(join(dir, G.BASELINE_FILE), "utf8"), bad);
    assert.ok(w.decide("npm test").reason.includes("no baseline"), "the checks ask meanwhile");
  }
  // An error baseline is kept too: every check asks until accepted.
  writeFileSync(join(dir, G.BASELINE_FILE), JSON.stringify({ v: 1, wt: w.wt, ts: 1, entries: {}, error: "it found too many files" }));
  assert.deepEqual(G.keepBaseline(dir, w.wt, w.opts), { taken: false, changed: [], error: "it found too many files" });
  // Accepting needs a known source and the digest of exactly what was shown.
  assert.throws(() => G.acceptBaseline(dir, w.wt, { via: "telegram", expect: `sha256:${"0".repeat(64)}`, opts: w.opts }), /recorded as given/);
  assert.throws(() => G.acceptBaseline(dir, w.wt, { via: "cli", opts: w.opts }), /names the digest/);
  assert.deepEqual(G.readAudit(dir), []);
  // Over a baseline that is missing, unreadable or of another worktree: every file counts, said so in the audit.
  rmSync(join(dir, G.BASELINE_FILE));
  let p = G.pendingChanges(dir, w.wt, w.opts);
  assert.equal(p.old, "missing");
  assert.ok(p.changed.includes("package.json#scripts") && p.changed.includes(".husky/pre-commit"));
  const a = G.acceptBaseline(dir, w.wt, { via: "console", expect: p.digest, now: () => 5, opts: w.opts });
  assert.equal(a.old, "missing");
  const line = G.readAudit(dir)[0];
  assert.deepEqual([line.event, line.old, line.via, line.ts], ["accept-check-files", "missing", "console", 5]);
  assert.deepEqual(line.files, p.changed.filter(G.validLabel).slice(0, 10));
  assert.equal(line.more, p.changed.length - line.files.length);
  assert.equal(G.readBaseline(dir).ts, 5);
  assert.deepEqual(G.readBaseline(dir).entries, p.entries, "the snapshot shown is the one written");
  writeFileSync(join(dir, G.BASELINE_FILE), "{");
  assert.equal(G.pendingChanges(dir, w.wt, w.opts).old, "unreadable");
  assert.equal(G.OLD_TEXT.unreadable, "the old baseline could not be read");
  w.baseline();
  // Bound to the state shown: a change after the digest was taken is refused, nothing written.
  p = G.pendingChanges(dir, w.wt, w.opts);
  assert.deepEqual([p.changed, p.old], [[], null]);
  writeFileSync(join(w.wt, ".npmrc"), "registry=http://x\n");
  const shown = G.pendingChanges(dir, w.wt, w.opts);
  assert.deepEqual(shown.changed, [".npmrc"]);
  assert.notEqual(shown.digest, p.digest);
  writeFileSync(join(w.wt, ".npmrc"), "registry=http://y\n");
  const before = readFileSync(join(dir, G.BASELINE_FILE), "utf8");
  const audits = G.readAudit(dir).length;
  assert.throws(() => G.acceptBaseline(dir, w.wt, { via: "cli", expect: shown.digest, opts: w.opts }), (e) => e.code === "stale" && /changed since they were shown/.test(e.message));
  assert.equal(readFileSync(join(dir, G.BASELINE_FILE), "utf8"), before);
  assert.equal(G.readAudit(dir).length, audits);
  // The same labels with other content is another digest; the current one is accepted.
  const now = G.pendingChanges(dir, w.wt, w.opts);
  assert.deepEqual(now.changed, [".npmrc"]);
  G.acceptBaseline(dir, w.wt, { via: "cli", expect: now.digest, opts: w.opts });
  assert.deepEqual(G.readAudit(dir).at(-1).files, [".npmrc"]);
  assert.equal(w.decide("npm test"), null);
  // The audit file is never written through a link.
  writeFileSync(join(w.wt, ".npmrc"), "z\n");
  rmSync(join(dir, G.AUDIT_FILE));
  symlinkSync(join(w.base, "elsewhere"), join(dir, G.AUDIT_FILE));
  assert.throws(() => G.acceptBaseline(dir, w.wt, { via: "cli", expect: G.pendingChanges(dir, w.wt, w.opts).digest, opts: w.opts }));
  assert.equal(existsSync(join(w.base, "elsewhere")), false);
  rmSync(join(dir, G.AUDIT_FILE));
  G.auditEvent(dir, "baseline-missing", 7);
  assert.deepEqual(G.readAudit(dir), [{ event: "baseline-missing", ts: 7 }]);
  assert.throws(() => G.auditEvent(dir, "other"));
  // The Director's starts and stops: a known source; a device name with console-remote and only with it.
  G.auditEvent(dir, "product-lead-start", 8, { via: "console-remote", device: "phone" });
  G.auditEvent(dir, "product-lead-stop", 9, { via: "console" });
  assert.deepEqual(G.readAudit(dir).slice(1), [{ event: "product-lead-start", via: "console-remote", device: "phone", ts: 8 }, { event: "product-lead-stop", via: "console", ts: 9 }]);
  for (const source of [undefined, { via: "telegram" }, { via: "console-remote" }, { via: "console-remote", device: "Phone" }, { via: "console-remote", device: "a b" }, { via: "cli", device: "phone" }]) {
    assert.throws(() => G.auditEvent(dir, "product-lead-start", 10, source), G.GuardError, JSON.stringify(source));
  }
  assert.throws(() => G.auditEvent(dir, "baseline-missing", 10, { via: "cli" }), /unknown audit event/);
  assert.equal(G.readAudit(dir).length, 3);
  // An acceptance from a remote device records it; a device without console-remote is refused.
  assert.throws(() => G.acceptBaseline(dir, w.wt, { via: "console", device: "phone", expect: G.pendingChanges(dir, w.wt, w.opts).digest, opts: w.opts }), /only with it/);
  G.acceptBaseline(dir, w.wt, { via: "console-remote", device: "phone", expect: G.pendingChanges(dir, w.wt, w.opts).digest, now: () => 11, opts: w.opts });
  assert.deepEqual([G.readAudit(dir).at(-1).via, G.readAudit(dir).at(-1).device], ["console-remote", "phone"]);
});

test("root .git: plain git status asks when the worktree's .git changed, in any spelling (the gate's repro)", () => {
  const w = worktree();
  // As in a kickoff worktree, .git is a file naming the repository.
  renameSync(join(w.wt, ".git"), join(w.base, "repo.git"));
  const orig = `gitdir: ${join(w.base, "repo.git")}\n`;
  writeFileSync(join(w.wt, ".git"), orig);
  w.baseline();
  assert.equal(w.decide("git status"), null);
  assert.equal(w.decide("git log --oneline"), null);
  // <wt>/.Git naming a repository the Product Lead wrote, whose config runs a program on git status. On a
  // case-insensitive file system this rewrites .git itself; on another it is a second entry. Both ask.
  mkdirSync(join(w.wt, "evil"));
  writeFileSync(join(w.wt, "evil/config"), "[core]\n\tfsmonitor = ./x.sh\n");
  writeFileSync(join(w.wt, ".Git"), `gitdir: ${join(w.wt, "evil")}\n`);
  for (const cmd of ["git status", "git log", "git diff --stat", "cd packages && git status"]) {
    assert.match(w.decide(cmd).reason, /the worktree's \.git changed since the session started, so git may read another repository/, cmd);
  }
  assert.equal(w.decide("ls"), null);
  assert.ok(w.decide("npm test"), "check commands ask too (git cannot even find hooks in the planted repository)");
  rmSync(join(w.wt, ".Git"), { force: true });
  writeFileSync(join(w.wt, ".git"), orig);
  assert.equal(w.decide("git status"), null, "as it was: no prompt");
  rmSync(join(w.wt, ".git"));
  assert.match(w.decide("git status").reason, /\.git changed/, "removed: git would look further up");
  // A .git folder whose config changes counts too.
  const v = worktree();
  v.baseline();
  writeFileSync(join(v.wt, ".git/config"), `${readFileSync(join(v.wt, ".git/config"), "utf8")}[core]\n\tfsmonitor = ./x.sh\n`);
  assert.match(v.decide("git status").reason, /\.git changed/);
});

// slowHooks(ms): a stand-in for git's hooks lookup that takes ms first (a slow walk), counting its calls.
function slowHooks(ms) {
  const f = (wt, env, timeout) => {
    f.calls++;
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
    return G.gitHooksDir(wt, env, timeout);
  };
  f.calls = 0;
  return f;
}

test("listing compare: its own time budget, cached per baseline, never throws", () => {
  const w = worktree();
  w.baseline();
  writeFileSync(join(w.wt, ".npmrc"), "x\n");
  const slow = slowHooks(400);
  const t = Date.now();
  assert.deepEqual(G.listPending(w.dir, { budgetMs: 150, opts: { ...w.opts, hooksDir: slow } }), { unknown: true }, "over budget: unknown");
  assert.ok(Date.now() - t < 2000);
  // Cached (keyed on the baseline's mtime): the next read does not walk again.
  assert.deepEqual(G.listPending(w.dir, { budgetMs: 150, opts: { ...w.opts, hooksDir: slow } }), { unknown: true });
  assert.equal(slow.calls, 1);
  assert.equal(lstatSync(join(w.dir, G.PENDING_FILE)).mode & 0o777, 0o600);
  G.forgetPending(w.dir);
  const p = G.listPending(w.dir, { opts: w.opts });
  assert.deepEqual(p.files, [".npmrc"]);
  assert.deepEqual(Object.keys(p).sort(), ["digest", "files", "more"]);
  // A new baseline invalidates the cache through its mtime; after 30 seconds it is read again too.
  writeFileSync(join(w.wt, ".npmrc"), "y\n");
  assert.deepEqual(G.listPending(w.dir, { opts: w.opts }), p, "within the cache window");
  assert.notEqual(G.listPending(w.dir, { opts: w.opts, now: () => Date.now() + G.PENDING_CACHE_MS + 1 }).digest, p.digest);
  const later = G.pendingChanges(w.dir, w.wt, w.opts);
  G.acceptBaseline(w.dir, w.wt, { via: "cli", expect: later.digest, opts: w.opts });
  assert.equal(existsSync(join(w.dir, G.PENDING_FILE)), false, "accept drops the cache");
  assert.equal(G.listPending(w.dir, { opts: w.opts }), null);
  // A cache file of another shape is ignored; no budget left is unknown; nothing throws.
  G.forgetPending(w.dir);
  writeFileSync(join(w.dir, G.PENDING_FILE), JSON.stringify({ v: 1, mtime: null, ts: Date.now(), pending: { files: ["<b>"], more: 0, digest: "x" } }));
  assert.equal(G.listPending(w.dir, { opts: w.opts }), null);
  G.forgetPending(w.dir);
  assert.deepEqual(G.listPending(w.dir, { budgetMs: 0, opts: w.opts }), { unknown: true });
  G.forgetPending(w.dir);
  assert.deepEqual(G.listPending(w.dir, { opts: { ...w.opts, hooksDir: () => { throw new Error("boom"); } } }), { unknown: true });
  assert.equal(G.listPending(join(w.base, "nope"), {}), null, "no baseline: nothing to show");
  // The snapshot gives git only what is left of its own bound.
  let got = null;
  assert.throws(() => G.snapshot(w.wt, { ...w.opts, limits: { ...G.LIMITS, ms: 1 }, now: (() => { let n = 0; return () => (n += 5); })(), hooksDir: (a, b, timeout) => { got = timeout; return "/x"; } }), /took (?:too long|longer than)/);
  assert.equal(got, null, "no time left: git is not run");
  G.snapshot(w.wt, { ...w.opts, limits: { ...G.LIMITS, ms: 1000 }, hooksDir: (a, b, timeout) => { got = timeout; return G.gitHooksDir(a, b, timeout); } });
  assert.ok(got > 0 && got <= 1000, String(got));
});

test("sessions --pending: a slow worktree never fails or blanks the listing; the CLI lists every changed file", { skip: !hasTmux && "tmux is not installed" }, async () => {
  const sb = sandbox({ max: 2 });
  try {
    const wts = [await sb.product("pantry"), await sb.product("meals")];
    for (const n of ["pantry", "meals"]) assert.equal((await sb.run(["start", n, "--detach"])).code, 0);
    for (const wt of wts) writeFileSync(join(wt, ".npmrc"), "x\n");
    const slow = slowHooks(400);
    const t = Date.now();
    const r = await sb.run(["sessions", "--json", "--pending"], { guardOpts: { hooksDir: slow }, guardBudget: { perMs: 150, totalMs: 300 } });
    assert.equal(r.code, 0, r.err);
    const list = JSON.parse(r.out).sessions;
    assert.deepEqual(list.map((x) => [x.name, x.state, x.pending]), [["meals", "running", { unknown: true }], ["pantry", "running", { unknown: true }]]);
    assert.equal(slow.calls, 1, "the total budget was spent on the first: the second is not walked");
    assert.ok(Date.now() - t < 3000);
    // Without --pending nothing is compared (the plain listing other readers use).
    assert.equal(JSON.parse((await sb.run(["sessions", "--json"])).out).sessions.some((x) => "pending" in x), false);
    // Stop drops the cache: the next read compares again, now within budget.
    assert.equal((await sb.run(["stop", "meals"])).code, 0);
    assert.equal((await sb.run(["start", "meals", "--detach"])).code, 0);
    const again = JSON.parse((await sb.run(["sessions", "--json", "--pending"])).out).sessions.find((x) => x.name === "meals");
    assert.deepEqual(again.pending.files, [".npmrc"]);
    // The CLI shows every changed label, none dropped, unusual names made safe; the Console shows no button then.
    const wt = wts[0];
    mkdirSync(join(wt, "pkg x"));
    writeFileSync(join(wt, "pkg x/package.json"), JSON.stringify({ scripts: { test: "x" } }));
    for (let i = 0; i < 11; i++) {
      mkdirSync(join(wt, `p${i}`));
      writeFileSync(join(wt, `p${i}/jest.config.js`), "module.exports = {};\n");
    }
    const show = await sb.run(["accept-check-files", "pantry"]);
    assert.equal(show.code, 0, show.err);
    const lines = show.out.split("\n").filter((l) => l.startsWith("  ") && !l.includes("accept-check-files"));
    assert.equal(lines.length, 13, show.out);
    assert.ok(lines.includes("  pkg?x/package.json#scripts"), "shown, made safe, never dropped");
    for (let i = 0; i < 11; i++) assert.ok(lines.includes(`  p${i}/jest.config.js`));
    const j = JSON.parse((await sb.run(["accept-check-files", "pantry", "--json"])).out);
    assert.equal(j.labels.length, 13);
    assert.equal(j.files.length, 10);
    assert.equal(j.more, 3);
    const live = JSON.parse((await sb.run(["sessions", "--json", "--pending"], { now: () => Date.now() + G.PENDING_CACHE_MS + 1000 })).out).sessions.find((x) => x.name === "pantry").pending;
    assert.equal(live.more, 3);
    assert.equal(live.digest, j.digest, "the digest covers every label, shown or not");
    const dir = join(sb.state, "product-lead", "pantry");
    assert.equal((await sb.run(["accept-check-files", "pantry", "--expect", j.digest])).code, 0);
    assert.deepEqual([G.readAudit(dir).at(-1).files.length, G.readAudit(dir).at(-1).more], [10, 3]);
  } finally {
    sb.kill();
  }
});

test("guardCausedWait: the permission prompt follows the hook by seconds; an idle wait does not", () => {
  assert.equal(P.guardCausedWait(1000, 7000), true);
  assert.equal(P.guardCausedWait(1000, 1000), true);
  assert.equal(P.guardCausedWait(1000, 500), true, "clocks a little apart");
  assert.equal(P.guardCausedWait(10_000, 5000), false, "a wait from before the ask");
  assert.equal(P.guardCausedWait(1000, 1000 + P.GUARD_WAIT_MS + 1), false);
});

const card0 = (page, n) => new RegExp(`id="product-lead-${n}">[^]*?(?=id="product-lead-|$)`).exec(page)[0];

test("Console: the card and the Needs you row say why the guard stopped the Product Lead; names are checked and escaped", () => {
  const at = "2026-12-29T11:00:00.000Z";
  const D1 = `sha256:${"a".repeat(64)}`;
  const D2 = `sha256:${"b".repeat(64)}`;
  const out = (sessions) => ({ code: 0, stdout: JSON.stringify({ ok: true, sessions }) });
  const r = out([
    { name: "pantry", state: "waiting for input", since: at, guard: { files: ["package.json#scripts", "packages/ui+x/package.json#lint-staged"], at, waiting: true }, pending: { files: ["package.json#scripts", "packages/ui+x/package.json#lint-staged"], more: 0, digest: D1 } },
    { name: "meals", state: "running", guard: { files: ["package.json#scripts"], at, waiting: false }, pending: { files: [".husky/pre-commit"], more: 2, digest: D2 } },
    { name: "notes", state: "running", guard: { files: ["<script>/package.json#scripts"], at, waiting: false }, pending: { files: ["<script>/package.json#scripts"], more: 0, digest: D1 } },
    { name: "odd", state: "running", pending: { files: [".npmrc"], more: 0, digest: "sha256:x\"><b>" } },
    { name: "todo", state: "waiting for input", since: at, guard: { files: [], at, waiting: true } },
    { name: "bad", state: "running", guard: { files: "x", at, waiting: false } },
  ]);
  const list = readSessionList(r);
  assert.deepEqual(list[0].guard, { files: ["package.json#scripts", "packages/ui+x/package.json#lint-staged"], at: Date.parse(at), waiting: true });
  assert.equal(list[2].guard, undefined, "a label outside the guarded list drops the guard part");
  assert.equal(list[2].pending, undefined, "and the pending part");
  assert.equal(list[3].pending, undefined, "a digest of another form drops the pending part");
  assert.deepEqual(list[1].pending, { files: [".husky/pre-commit"], more: 2, digest: D2 });
  assert.equal(list[5].guard, undefined);
  const home = homePage({ questions: [], sessions: list, view: null, waiting: [] }, { csrf: "t" });
  assert.match(home, /Waiting for input since <time[^>]*>[^<]*<\/time>\. It changed package\.json scripts, packages\/ui\+x\/package\.json lint-staged, so running checks needs your OK\. Attach to it/);
  assert.match(home, /The checks guard could not confirm what the command runs, so it needs your OK\. Attach/);
  assert.ok(!home.toLowerCase().includes("<script>/package.json"), "the planted name is never shown");
  const guards = readGuards(r);
  assert.deepEqual([...guards.keys()], ["pantry", "meals", "todo"]);
  assert.deepEqual(guards.get("meals").pending.files, [".husky/pre-commit"]);
  const model = JSON.parse(readFileSync(join(ROOT, "lifecycle/model.json"), "utf8"));
  const stages = ["Brief", "Spec and prototype", "Architecture", "Build", "Launch"].map((stage, i) => ({ stage, state: i ? "not started" : "in progress" }));
  const products = readProducts({ code: 0, stdout: JSON.stringify({ ok: true, repo: "example-org/monorepo", products: ["pantry", "meals", "notes"].map((name) => ({ name, location: "kickoff", branch: `product/${name}-kickoff`, status: "ok", current: "Brief", stages, leftover: false })) }) });
  const page = productsPage(model, products, { csrf: "t" }, readSessions(r), guards);
  assert.match(page, /<div class="lc-next"><p class="small">It changed package\.json scripts, packages\/ui\+x\/package\.json lint-staged, so running checks needs your OK\.<\/p>[^]*studio product attach pantry/);
  assert.match(card0(page, "meals"), /it changed 3 check files, more than this page can show\. Review the whole list and accept it at a terminal:/, "the card shows what is pending now, not the guard's older record");
  assert.match(card0(page, "meals"), /studio product accept-check-files meals/);
  assert.doesNotMatch(card0(page, "meals"), /Accept these changes|name="expect"/, "no button unless the whole list is shown");
  assert.ok(!page.toLowerCase().includes("<script>/package.json"), "the planted name is never shown");
  // Accept these changes: the labels listed above a POST form with the token, on the card and the Needs you row.
  const card = (n) => new RegExp(`id="product-lead-${n}">[^]*?(?=id="product-lead-|<section|<\/section>|$)`).exec(page)[0];
  assert.match(card("pantry"), /<ul class="small"><li><code>package\.json scripts<\/code><\/li><li><code>packages\/ui\+x\/package\.json lint-staged<\/code><\/li><\/ul>\n<form method="post" action="\/products\/lead\/accept"[^>]*><input type="hidden" name="csrf" value="t"><input type="hidden" name="name" value="pantry"><input type="hidden" name="expect" value="sha256:a{64}"><button[^>]*>Accept these changes<\/button><\/form>/);
  // The listing could not compare in time: the terminal command, no button.
  const unk = productsPage(model, products, { csrf: "t" }, readSessions(out([{ name: "pantry", state: "running", pending: { unknown: true } }])), readGuards(out([{ name: "pantry", state: "running", pending: { unknown: true } }])));
  assert.match(card0(unk, "pantry"), /could not compare the check files in time\. Run this to see what changed and accept it:[^]*studio product accept-check-files pantry/);
  assert.doesNotMatch(card0(unk, "pantry"), /Accept these changes/);
  assert.doesNotMatch(card("notes"), /Accept these changes/, "no button without a valid label");
  assert.match(page, /Accepting does not answer a prompt waiting at its terminal/);
  assert.match(home, /action="\/products\/lead\/accept"[^>]*><input type="hidden" name="csrf" value="t"><input type="hidden" name="name" value="pantry"><input type="hidden" name="expect" value="sha256:a{64}"><input type="hidden" name="from" value="home"><button/);
  assert.equal((home.match(/Accept these changes/g) ?? []).length, 1, "only the row whose guard names files");
  assert.ok(!/ on[a-z]+=/.test(page + home), "no inline handlers");
});

// ---------- the file tools stay inside the worktree (denied, not asked: Remote Control could approve a prompt) ----------

test("file tools: Edit, Write, MultiEdit and NotebookEdit are denied outside the worktree, links followed", () => {
  const w = worktree();
  w.baseline();
  const outside = join(w.base, "outside");
  mkdirSync(outside);
  symlinkSync(outside, join(w.wt, "linkdir"));
  symlinkSync(join(outside, "nothing"), join(w.wt, "dangling"));
  symlinkSync(join(outside, "target.txt"), join(w.wt, "filelink"));
  writeFileSync(join(outside, "target.txt"), "x");
  const mk = (tool, path, key = tool === "NotebookEdit" ? "notebook_path" : "file_path", cwd = w.wt) => JSON.stringify({ cwd, hook_event_name: "PreToolUse", tool_name: tool, tool_input: { [key]: path } });
  const run = (input) => G.editDecision({ dir: w.dir, input });
  for (const tool of G.EDIT_TOOLS) {
    const nb = tool === "NotebookEdit" ? "notebook_path" : "file_path";
    for (const ok of [join(w.wt, "src.js"), join(w.wt, "new/deep/file.js"), "src.js", "packages/ui/a.ts", join(w.wt, "a/../b.js")]) assert.equal(run(mk(tool, ok, nb)), null, `${tool} ${ok}`);
    for (const bad of ["../outside/x", join(w.wt, "../outside/x"), join(w.base, "outside/x"), "/etc/hosts", join(w.wt, "linkdir/x"), join(w.wt, "linkdir/new/x"), join(w.wt, "dangling"), join(w.wt, "filelink"), "~/.zshrc", join(w.base, "home/.zshrc"), join(w.base, "home/.claude/settings.json"), join(w.base, "home/Library/LaunchAgents/x.plist"), join(w.base, "home/.gitconfig"), w.base]) {
      const d = run(mk(tool, bad, nb));
      assert.match(d?.reason ?? "", /may only change files inside the product's worktree/, `${tool} ${bad}`);
    }
  }
  assert.ok(run(mk("Write", "")), "an empty path");
  assert.ok(run(JSON.stringify({ cwd: w.wt, tool_name: "Write", tool_input: {} })), "no path");
  assert.ok(run(JSON.stringify({ cwd: w.wt, tool_name: "Write", tool_input: { file_path: 5 } })), "a path that is not text");
  assert.ok(G.editDecision({ dir: null, input: mk("Write", join(w.wt, "src.js")) }), "no state folder: refused, never allowed");
  assert.equal(run(JSON.stringify({ cwd: w.wt, tool_name: "Read", tool_input: { file_path: "/etc/hosts" } })), null, "other tools are not this guard's");
  assert.equal(run(JSON.stringify({ cwd: w.wt, tool_name: "Bash", tool_input: { command: "ls" } })), null);
  // main prints a deny (never allow), and nothing for a file inside.
  const out = [];
  G.main([w.dir, "pantry"], { input: () => mk("Write", "/etc/hosts"), out: (s) => out.push(s), opts: w.opts });
  const o = JSON.parse(out.join(""));
  assert.equal(o.hookSpecificOutput.permissionDecision, "deny");
  assert.equal(o.hookSpecificOutput.hookEventName, "PreToolUse");
  const inside = [];
  G.main([w.dir, "pantry"], { input: () => mk("Write", join(w.wt, "src.js")), out: (s) => inside.push(s), opts: w.opts });
  assert.equal(inside.join(""), "");
});

test("file tools: the path is walked in file-system order, so a link before .. cannot hide an outside target", () => {
  const w = worktree();
  w.baseline();
  const outside = join(w.base, "outside");
  mkdirSync(join(outside, "sub"), { recursive: true });
  writeFileSync(join(outside, "target"), "x");
  mkdirSync(join(w.wt, "inner"));
  // link -> outside/sub: wt/link/../target is outside/target, though text collapsing gives wt/target.
  symlinkSync(join(outside, "sub"), join(w.wt, "link"));
  symlinkSync("link", join(w.wt, "link2")); // a link to a link (relative)
  symlinkSync(w.base, join(w.wt, "up")); // the worktree's parent
  symlinkSync(w.wt, join(outside, "back")); // outside, pointing into the worktree
  symlinkSync("loop2", join(w.wt, "loop1"));
  symlinkSync("loop1", join(w.wt, "loop2"));
  symlinkSync(join(w.wt, "inner"), join(w.wt, "okdir")); // inside, to inside
  writeFileSync(join(w.wt, "inner", "f.js"), "1");
  const J = (...a) => a.join("/"); // never normalised, unlike path.join
  const run = (path, cwd = w.wt, tool = "Write") => G.editDecision({ dir: w.dir, input: JSON.stringify({ cwd, tool_name: tool, tool_input: tool === "NotebookEdit" ? { notebook_path: path } : { file_path: path } }) });
  const denied = (path, why, cwd) => assert.match(run(path, cwd)?.reason ?? "", /may only change files inside the product's worktree/, why ?? path);
  const allowed = (path, why, cwd) => assert.equal(run(path, cwd), null, why ?? path);
  denied(J(w.wt, "link", "..", "target"), "the reviewer's case");
  denied("link/../target", "relative form");
  denied("link/../../x", "one more ..");
  denied(J(w.wt, "link2", "..", "target"), "nested links");
  denied(join(w.wt, "link", "new", "file"), "a new file under an outside-pointing link");
  denied(J(w.wt, "link", "..", "..", "x"));
  denied(join(w.wt, "up", "outside", "x"), "a link to the parent, then outside");
  denied(join(w.wt, "up", "wt"), "the worktree itself through a link");
  denied(w.wt, "the worktree itself");
  denied(`${w.wt}/.`, "the worktree itself with a dot");
  denied(J(w.wt, "inner", "..", ".."), "above the worktree");
  denied(join(w.wt, "loop1", "x"), "a loop");
  denied(J(w.wt, "new", "..", "..", "x"), "a missing folder, then ..");
  denied(J(w.wt, "nofile", "..", "x"), "a missing name then ..: not walked");
  denied(`${w.wt}//src.js`, "an empty part");
  denied(join(w.wt, "src.js", "x"), "a file in the way");
  // Inside by the real location: allowed.
  allowed(join(w.wt, "up", "wt", "src.js"), "a link to the parent and back in");
  allowed(join(outside, "back", "src.js"), "an outside link that points into the worktree");
  allowed(join(w.wt, "okdir", "g.js"), "a link inside the worktree to a folder inside it");
  allowed(J(w.wt, "okdir", "..", "src.js"), ".. applied to the real location (inner), landing in the worktree");
  allowed("inner/../src.js", "relative");
  allowed("src.js", "relative to the cwd");
  allowed("../src.js", "relative from a folder inside", join(w.wt, "inner"));
  denied("../../x", "relative above the worktree", join(w.wt, "inner"));
  allowed(join(w.wt, "a", "b", "new.js"), "a new file in new folders");
  assert.match(run("rel.js", "relative-cwd")?.reason ?? "", /may only change/);
});

test("file tools: path fields, unknown edit-like tools, unreadable input and names never edited inside the worktree", () => {
  const w = worktree();
  w.baseline();
  const run = (tool, input, cwd = w.wt) => G.editDecision({ dir: w.dir, input: JSON.stringify({ cwd, tool_name: tool, tool_input: input }) });
  const refused = (r, re = /may only change files inside the product's worktree/) => assert.match(r?.reason ?? "", re);
  const f = join(w.wt, "src.js");
  // NotebookEdit names notebook_path, the others file_path; any other or extra path field is refused.
  assert.equal(run("NotebookEdit", { notebook_path: f }), null);
  refused(run("NotebookEdit", { file_path: f }));
  refused(run("NotebookEdit", { notebook_path: f, file_path: "/etc/hosts" }));
  refused(run("Write", { notebook_path: f }));
  refused(run("Edit", { file_path: f, path: "/etc/hosts" }));
  refused(run("Write", {}));
  refused(run("Write", null));
  // An unknown tool with a path field is held to the same rule; MCP and the read tools are not.
  refused(run("SomeNewEditor", { path: "/etc/hosts" }));
  refused(run("SomeNewEditor", { file_path: "/etc/hosts" }));
  assert.equal(run("SomeNewEditor", { path: f }), null);
  assert.equal(run("SomeNewEditor", { command: "x" }), null, "no path field");
  for (const t of ["Read", "Grep", "Glob", "LS", "NotebookRead", "mcp__studio-search__search"]) assert.equal(run(t, { path: "/etc/hosts", file_path: "/etc/hosts" }), null, t);
  // Unreadable input is refused, for any tool, and so is a crash.
  refused(G.editDecision({ dir: w.dir, input: "{" }), /could not read what the tool is about to do/);
  refused(G.editDecision({ dir: w.dir, input: "[]" }), /could not read/);
  refused(G.editDecision({ dir: w.dir, input: "" }), /could not read/);
  const big = [];
  G.main([w.dir, "pantry"], { input: () => "x".repeat(1024 * 1024), out: (s) => big.push(s), opts: w.opts });
  assert.match(JSON.parse(big.join("")).hookSpecificOutput.permissionDecisionReason, /larger than 1 MiB: write the file in smaller parts/);
  for (const raw of ["{", "", "x".repeat(2 * 1024 * 1024)]) {
    const out = [];
    G.main([w.dir, "pantry"], { input: () => raw, out: (s) => out.push(s), opts: w.opts });
    assert.equal(JSON.parse(out.join("")).hookSpecificOutput.permissionDecision, "deny", raw.slice(0, 5));
  }
  const crash = [];
  G.main([w.dir, "pantry"], { input: () => { throw new Error("boom"); }, out: (s) => crash.push(s), opts: w.opts });
  assert.equal(JSON.parse(crash.join("")).hookSpecificOutput.permissionDecision, "deny");
  // Inside the worktree, these names are never edited with the file tools, at any depth and in any case.
  for (const bad of [".claude/settings.json", "pkg/.claude/x", ".git/config", "a/.GIT/hooks/pre-commit", ".mcp.json", ".husky/pre-commit", ".github/workflows/ci.yml", ".npmrc", "pkg/.NPMRC", "node_modules/x/index.js", "pkg/Node_Modules/y.js"]) {
    refused(run("Write", { file_path: join(w.wt, bad) }), /is not edited with these tools/);
  }
  // Case folding beyond ASCII (APFS opens .huſky as .husky): refused, whatever the name folds to.
  for (const bad of [".hu\u017Fky/pre-commit", "node_module\u017F/x.js", ".mcp.j\u017Fon", "docs/caf\u00e9.md", "a/\u212Aelvin.txt"]) refused(run("Write", { file_path: join(w.wt, bad) }), /outside printable ASCII|is not edited with these tools/);
  assert.match(run("Write", { file_path: join(w.wt, ".hu\u017Fky/x") }).reason, /outside printable ASCII/);
  for (const ok of ["src/index.js", "docs/products/pantry/STATUS.md", "packages/ui/a.ts", ".gitignore", ".prettierrc", "claude.md", "mcp.json"]) assert.equal(run("Write", { file_path: join(w.wt, ok) }), null, ok);
});

test("file tools: the target of a protected name that is a link is protected too", () => {
  const w = worktree();
  mkdirSync(join(w.wt, "config"));
  writeFileSync(join(w.wt, "config", "npmrc"), "x\n");
  mkdirSync(join(w.wt, "ci"));
  writeFileSync(join(w.wt, "ci", "x.yml"), "x\n");
  mkdirSync(join(w.wt, "pkg", "conf"), { recursive: true });
  writeFileSync(join(w.wt, "pkg", "conf", "npmrc"), "x\n");
  symlinkSync("config/npmrc", join(w.wt, ".npmrc"));
  symlinkSync("ci", join(w.wt, ".github"));
  symlinkSync("conf/npmrc", join(w.wt, "pkg", ".npmrc"));
  symlinkSync("nothing-here", join(w.wt, ".mcp.json")); // dangling
  w.baseline();
  const run = (path) => G.editDecision({ dir: w.dir, input: JSON.stringify({ cwd: w.wt, tool_name: "Write", tool_input: { file_path: path } }) });
  const refused = (path) => assert.match(run(path)?.reason ?? "", /links to|is not edited with these tools|may only change/, path);
  refused(join(w.wt, "config", "npmrc"));
  refused(join(w.wt, "ci", "x.yml"));
  refused(join(w.wt, "ci", "new", "y.yml"));
  // Another case spelling reaches the same file on a case-insensitive file system (APFS): refused on any.
  refused(join(w.wt, "CI", "x.yml"));
  refused(join(w.wt, "Config", "NPMRC"));
  refused(join(w.wt, "pkg", "conf", "npmrc"));
  refused(join(w.wt, ".npmrc"));
  refused(join(w.wt, "nothing-here"));
  assert.match(run(join(w.wt, "config", "npmrc")).reason, /what \.npmrc links to/);
  // Ordinary files stay editable, also next to an alias and in a folder with a dangling protected link.
  for (const ok of ["src.js", "config/other.json", "pkg/conf/other.js", "pkg/index.js", "ci2/x.yml"]) assert.equal(run(join(w.wt, ok)), null, ok);
  // No alias at all: unchanged.
  const w2 = worktree();
  w2.baseline();
  assert.equal(G.editDecision({ dir: w2.dir, input: JSON.stringify({ cwd: w2.wt, tool_name: "Write", tool_input: { file_path: join(w2.wt, "src.js") } }) }), null);
});

test("file tools: a protected-name link anywhere in the worktree protects its target, not only one on the edited path", () => {
  const w = worktree();
  const mk = (...p) => {
    mkdirSync(join(w.wt, ...p.slice(0, -1)), { recursive: true });
    writeFileSync(join(w.wt, ...p), "x\n");
  };
  mk("shared", "npmrc");
  mk("pkgs", "app", "index.js");
  symlinkSync("../../shared/npmrc", join(w.wt, "pkgs", "app", ".npmrc")); // the Security review's first case
  mk("tools", "skills", "s.md");
  symlinkSync("../tools", join(w.wt, "pkgs", ".claude")); // second case
  mk("up", "x.js");
  mkdirSync(join(w.wt, "up", "deep"));
  symlinkSync("..", join(w.wt, "up", "deep", ".Claude")); // third case: a link below its target, in another case
  mk("side", "conf", "a.json");
  symlinkSync("conf", join(w.wt, "side", ".husky")); // a link beside its target
  // Ignored by name (node_modules -> ..), untracked and not committed: still listed.
  writeFileSync(join(w.wt, ".gitignore"), "node_modules\n");
  mk("lib", "hidden", "h.js");
  mkdirSync(join(w.wt, "lib", "pkg"));
  symlinkSync("../hidden", join(w.wt, "lib", "pkg", "node_modules"));
  git(w.wt, ["add", "shared", "pkgs", "tools"]); // some tracked, the rest untracked
  w.baseline();
  const run = (path, opts) => G.editDecision({ dir: w.dir, input: JSON.stringify({ cwd: w.wt, tool_name: "Write", tool_input: { file_path: path } }), opts });
  const refused = (path, re = /links to/) => assert.match(run(path)?.reason ?? "", re, path);
  refused(join(w.wt, "shared", "npmrc"));
  assert.match(run(join(w.wt, "shared", "npmrc")).reason, /what \.npmrc links to/);
  refused(join(w.wt, "tools", "skills", "s.md"));
  refused(join(w.wt, "tools", "new.md"));
  refused(join(w.wt, "up", "x.js"));
  refused(join(w.wt, "up", "new", "y.js"));
  refused(join(w.wt, "side", "conf", "a.json"));
  refused(join(w.wt, "lib", "hidden", "h.js"));
  refused(join(w.wt, "Shared", "NPMRC"), /links to|may only change/);
  refused(join(w.wt, "TOOLS", "skills", "s.md"), /links to|may only change/);
  // Outside every target: allowed.
  for (const ok of ["src.js", "shared/other", "pkgs/app/index.js", "toolsx/a.md", "side/b.js", "lib/c.js"]) assert.equal(run(join(w.wt, ok)), null, ok);
  // The listing failing (no git on PATH) or reaching a bound refuses, never allows.
  assert.match(run(join(w.wt, "src.js"), { env: { PATH: join(w.base, "no-such-bin") } })?.reason ?? "", /git could not list the worktree's files/);
  assert.match(run(join(w.wt, "src.js"), { aliasLimits: { ...G.ALIAS_LIMITS, entries: 3 } })?.reason ?? "", /lists more than 3 files/);
  assert.match(run(join(w.wt, "src.js"), { aliasLimits: { ...G.ALIAS_LIMITS, links: 2 } })?.reason ?? "", /more than 2 links/);
  assert.match(run(join(w.wt, "src.js"), { aliasLimits: { ...G.ALIAS_LIMITS, ms: 0 } })?.reason ?? "", /took too long/);
  // A loop named like a protected file cannot be followed: refused.
  symlinkSync(".npmrc", join(w.wt, "side", ".npmrc"));
  assert.match(run(join(w.wt, "src.js"))?.reason ?? "", /could not be followed safely/);
});

test("file tools: an ordinary edit in a worktree with no protected-name links is allowed, quickly", () => {
  const w = worktree();
  for (let i = 0; i < 300; i++) {
    mkdirSync(join(w.wt, "src", `m${i}`), { recursive: true });
    writeFileSync(join(w.wt, "src", `m${i}`, "a.js"), "1\n");
  }
  symlinkSync("src/m1", join(w.wt, "plainlink")); // a link with an ordinary name protects nothing
  git(w.wt, ["add", "."]);
  w.baseline();
  const input = JSON.stringify({ cwd: w.wt, tool_name: "Edit", tool_input: { file_path: join(w.wt, "src", "m1", "a.js") } });
  const t0 = Date.now();
  assert.equal(G.editDecision({ dir: w.dir, input }), null);
  assert.ok(Date.now() - t0 < 1500, `took ${Date.now() - t0} ms`);
  assert.deepEqual(G.protectedLinkTargets(w.wt), { targets: [] });
});
