import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { main, validateName, originRepo, shellQuote, render, titleOf, today, parseArgs, checkoutsDir, nextStep, ensureDir, shotPages, lookProblems, chooseLook, Refusal } from "../lib/product.js";
import { parseStatus } from "../lib/product-check.js";
import { monorepo, g, write, productFiles, MAP } from "./product-fixtures.js";

const studio = resolve("bin/studio");

async function run(m, argv, extra = {}) {
  const lines = [];
  const errs = [];
  const code = await main(argv, { env: m.env, cwd: m.root, out: (s) => lines.push(s), err: (s) => errs.push(s), ...extra });
  return { code, out: lines.join("\n"), err: errs.join("\n") };
}

const wtOf = (m, name) => join(m.dir, ".claude", "worktrees", `product-${name}`);

// ---------- names ----------

test("names: strict validation; injection attempts and reserved names are refused before anything runs", async () => {
  for (const ok of ["pantry", "ab", "meal-plan", "x1", "a".repeat(32)]) assert.equal(validateName(ok), null, ok);
  for (const bad of ["a", "a".repeat(33), "-pantry", "pantry-", "Pantry", "pan_try", "pan try", "a--b", "pantry;rm -rf ~", "$(id)", "`id`", "../x", "x/y", "p\u0000", "pantry\n", "", "café"]) {
    assert.notEqual(validateName(bad), null, JSON.stringify(bad));
  }
  for (const r of ["console", "studio", "design-system", "packages", "feedback"]) assert.match(validateName(r), /reserved/);
  const m = monorepo();
  for (const bad of ["$(touch pwned)", "x;y", "Console", "console"]) {
    const r = await run(m, ["new", bad]);
    assert.equal(r.code, 2, bad);
    assert.match(r.err, /invalid product name/);
  }
  assert.equal(existsSync(join(m.dir, ".claude")), false);
  assert.equal(existsSync(join(m.root, "pwned")), false);
  for (const argv of [["new"], ["new", "a1", "b2"], ["new", "pantry", "--accent"], ["new", "pantry", "--bogus"], ["new", "pantry", "--accent", "a;b"], ["new", "pantry", "--character", "X"], ["new", "pantry", "--repo", "bad repo"], ["status"], ["check", "../x"], ["preview", "pantry", "--port", "4318"], ["preview", "pantry", "--port", "$(id)"], ["nope"], [], ["list", "extra"], ["new", "pantry", "--accent", "violet", "--accent", "teal"]]) {
    assert.equal((await run(m, argv)).code, 2, argv.join(" "));
  }
});

// ---------- new ----------

test("new: creates the worktree and branch from origin, writes the documents, never commits or changes the main checkout", async () => {
  const m = monorepo();
  const before = g(m.dir, "rev-parse", "HEAD");
  const r = await run(m, ["new", "pantry", "--character", "soft", "--accent", "violet"], { now: () => new Date(2026, 11, 29) });
  assert.equal(r.code, 0, r.err);
  const wt = wtOf(m, "pantry");
  assert.equal(g(m.dir, "rev-parse", "--abbrev-ref", "HEAD"), "main");
  assert.equal(g(m.dir, "rev-parse", "HEAD"), before);
  assert.equal(g(m.dir, "status", "--porcelain", "--untracked-files=no"), "");
  assert.equal(g(wt, "rev-parse", "--abbrev-ref", "HEAD"), "product/pantry-kickoff");
  assert.equal(g(wt, "rev-parse", "HEAD"), before, "nothing committed");
  assert.equal(g(m.dir, "ls-remote", "--heads", "origin", "product/pantry-kickoff"), "", "nothing pushed");
  assert.match(g(wt, "status", "--porcelain"), /\?\? docs\/products\/pantry\//);
  for (const d of ["brief.md", "spec.md", "STATUS.md"]) {
    const text = readFileSync(join(wt, "docs/products/pantry", d), "utf8");
    assert.ok(!/\{\{[a-z]+\}\}/.test(text), `${d} has no unrendered placeholders`);
    assert.match(text, /Pantry/);
  }
  const status = parseStatus(readFileSync(join(wt, "docs/products/pantry/STATUS.md"), "utf8"), "pantry");
  assert.equal(status.ok, true, status.errors.join("; "));
  assert.deepEqual([status.fields.character, status.fields.accent, status.fields.branch, status.current], ["soft", "violet", "product/pantry-kickoff", "Brief"]);
  assert.equal(status.stages[0].date, "2026-12-29");
  assert.match(r.out, /skip {4}no new:product script/);
  assert.match(r.out, /Nothing was committed or pushed/);
  assert.ok(r.out.includes(`cd ${shellQuote(wt)} && claude '/product-planner pantry'`));
});

test("new: re-running reports the state, keeps edits and only restores missing documents", async () => {
  const m = monorepo();
  assert.equal((await run(m, ["new", "pantry", "--accent", "violet"])).code, 0);
  const wt = wtOf(m, "pantry");
  writeFileSync(join(wt, "docs/products/pantry/brief.md"), "# my brief\n");
  unlinkSync(join(wt, "docs/products/pantry/spec.md"));
  const r = await run(m, ["new", "pantry", "--accent", "teal"]);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /exists {2}worktree/);
  assert.match(r.out, /stage {3}Brief/);
  assert.match(r.out, /kept {4}docs\/products\/pantry\/brief.md/);
  assert.match(r.out, /create {2}docs\/products\/pantry\/spec.md/);
  assert.equal(readFileSync(join(wt, "docs/products/pantry/brief.md"), "utf8"), "# my brief\n");
  assert.match(readFileSync(join(wt, "docs/products/pantry/STATUS.md"), "utf8"), /\| Accent \| violet \|/, "the accent is not overwritten");
  const dry = await run(m, ["new", "pantry", "--dry-run"]);
  assert.equal(dry.code, 0);
  assert.doesNotMatch(dry.out, /create|kept/);
  // A broken tracker is reported, not overwritten.
  writeFileSync(join(wt, "docs/products/pantry/STATUS.md"), "| Product | pantry |\n");
  assert.match((await run(m, ["new", "pantry"])).out, /STATUS.md has problems/);
});

test("new: --dry-run changes nothing and fetches nothing", async () => {
  const m = monorepo();
  const r = await run(m, ["new", "pantry", "--accent", "violet", "--dry-run"]);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /\[dry-run\] git worktree add -b product\/pantry-kickoff/);
  assert.equal(existsSync(join(m.dir, ".claude")), false);
  assert.equal(g(m.dir, "branch", "--list", "product/*"), "");
});

test("new: accents are one per product, from the design system's list", async () => {
  const m = monorepo();
  let r = await run(m, ["new", "pantry", "--accent", "blue"]);
  assert.equal(r.code, 1);
  assert.match(r.err, /accent blue is already used by Reminders \(design system\).*free: violet, teal, green, pink, amber/);
  r = await run(m, ["new", "pantry", "--accent", "purple"]);
  assert.equal(r.code, 2);
  assert.match(r.err, /one of the design system's accents: ember, blue/);
  assert.equal((await run(m, ["new", "pantry", "--character", "bold"])).code, 2);
  r = await run(m, ["new", "pantry", "--accent", "teal"]);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /character or accent is undecided/);
  // another kickoff's STATUS.md owns teal now
  r = await run(m, ["new", "larder", "--accent", "teal"]);
  assert.equal(r.code, 1);
  assert.match(r.err, /teal is already used by pantry/);
  r = await run(m, ["new", "larder", "--accent", "teal", "--allow-shared-accent"]);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /shared with pantry/);
  // a product the design system already assigned keeps its own look
  r = await run(m, ["new", "meals"]);
  assert.equal(r.code, 0, r.err);
  assert.match(readFileSync(join(wtOf(m, "meals"), "docs/products/meals/STATUS.md"), "utf8"), /\| Character \| soft \|\n\| Accent \| ember \|/);
  const ds = { characters: ["crisp"], accents: ["ember", "blue"], assignments: [] };
  assert.equal(chooseLook({ ds, name: "x", owners: new Map([["ember", ["a"]], ["blue", ["b"]]]), accent: "blue", allowShared: true }).accent, "blue");
  assert.throws(() => chooseLook({ ds, name: "x", owners: new Map([["ember", ["a"]], ["blue", ["b"]]]), accent: "blue" }), /none are free/);
});

test("new: refusals say exactly how to fix them", async (t) => {
  const refuse = async (m, argv, re, env = m.env) => {
    const r = await run(m, argv, { env });
    assert.equal(r.code, 1, `${argv.join(" ")}: ${r.out}${r.err}`);
    assert.match(r.err, re);
  };
  await t.test("repositories and checkouts", async () => {
    const m = monorepo();
    await refuse(m, ["new", "pantry"], /no managed repositories/, { ...m.env, STUDIO_REPOS: "" });
    await refuse(m, ["new", "pantry", "--repo", "acme/other"], /not a managed repository. Add it first: studio repo add acme\/other/);
    await refuse(m, ["new", "pantry"], /no product monorepo checkout found.*gh repo clone/, { ...m.env, STUDIO_CHECKOUTS_DIR: join(m.root, "nowhere") });
    await refuse(m, ["new", "pantry"], /must be an absolute path/, { ...m.env, STUDIO_CHECKOUTS_DIR: "relative" });
    await refuse(m, ["new", "pantry", "--repo", "acme/platform", "--checkout", join(m.root, "missing")], /does not exist. Clone it with: gh repo clone acme\/platform/);
    assert.equal((await run(m, ["new", "pantry", "--checkout", "relative/dir"])).code, 2);
    const plain = join(m.root, "plain");
    mkdirSync(plain);
    await refuse(m, ["new", "pantry", "--checkout", plain], /not the top of a git checkout/);
    symlinkSync(m.dir, join(m.root, "link"));
    await refuse(m, ["new", "pantry", "--checkout", join(m.root, "link")], /must be a real folder/);
    // several product monorepos need --repo
    const env2 = { ...m.env, STUDIO_REPOS: "acme/platform,acme/platform2" };
    write(join(m.checkouts, "platform2"), { "packages/design-system/components.manifest.json": "{}" });
    await refuse(m, ["new", "pantry"], /several product monorepo checkouts: acme\/platform, acme\/platform2. Pick one with --repo/, env2);
    await refuse(m, ["new", "pantry", "--repo", "acme/platform2"], /not the top of a git checkout/, env2);
    // the origin must be the managed repository
    g(m.dir, "config", "remote.origin.url", "https://github.com/acme/elsewhere.git");
    await refuse(m, ["new", "pantry"], /is a checkout of acme\/elsewhere, not acme\/platform/);
    await refuse(m, ["new", "pantry", "--checkout", m.dir], /acme\/elsewhere \(the origin of .*\) is not a managed repository/);
    g(m.dir, "config", "remote.origin.url", "/some/local/path");
    await refuse(m, ["new", "pantry"], /has no GitHub origin/);
  });
  await t.test("a worktree, or not the monorepo", async () => {
    const m = monorepo();
    g(m.dir, "worktree", "add", "--quiet", join(m.root, "wt"), "-b", "side");
    await refuse(m, ["new", "pantry", "--checkout", join(m.root, "wt")], /is a worktree; point at the main checkout/);
    rmSync(join(m.dir, "packages"), { recursive: true });
    await refuse(m, ["new", "pantry", "--checkout", m.dir], /not the product monorepo/);
  });
  await t.test("the main checkout must be a clean, current default branch", async () => {
    const m = monorepo();
    g(m.dir, "switch", "--quiet", "-c", "feature");
    await refuse(m, ["new", "pantry", "--accent", "violet"], /is on feature, not main. Run: git -C '.*' switch main/);
    g(m.dir, "switch", "--quiet", "main");
    writeFileSync(join(m.dir, "package.json"), "{}\n");
    await refuse(m, ["new", "pantry", "--accent", "violet"], /has local changes/);
    g(m.dir, "checkout", "--quiet", "--", "package.json");
    // origin moves ahead: behind
    const other = join(m.root, "other");
    g(m.root, "clone", "--quiet", m.bare, other);
    write(other, { "x.txt": "x" });
    g(other, "add", "-A");
    g(other, "-c", "user.name=T", "-c", "user.email=t@example.com", "commit", "--quiet", "-m", "x");
    g(other, "push", "--quiet", "origin", "main");
    await refuse(m, ["new", "pantry", "--accent", "violet"], /is behind origin\/main. Run: git -C '.*' pull --ff-only/);
    g(m.dir, "pull", "--quiet", "--ff-only");
    write(m.dir, { "y.txt": "y" });
    g(m.dir, "add", "-A");
    g(m.dir, "-c", "user.name=T", "-c", "user.email=t@example.com", "commit", "--quiet", "-m", "y");
    await refuse(m, ["new", "pantry", "--accent", "violet"], /has commits that are not on origin\/main/);
    g(m.dir, "reset", "--quiet", "--hard", "origin/main");
    g(m.dir, "config", "--unset", `url.${m.bare}.insteadOf`);
    g(m.dir, "config", `url.${join(m.root, "gone.git")}.insteadOf`, "https://github.com/acme/platform.git");
    await refuse(m, ["new", "pantry", "--accent", "violet"], /could not fetch origin/);
  });
  await t.test("existing products, leftovers and symbolic links", async () => {
    const m = monorepo();
    await refuse(m, ["new", "reminders"], /docs\/products\/reminders already exists in acme\/platform/);
    mkdirSync(join(m.dir, ".claude", "worktrees", "product-pantry"), { recursive: true });
    await refuse(m, ["new", "pantry", "--accent", "violet"], /already exists but is not the kickoff worktree/);
    rmSync(join(m.dir, ".claude"), { recursive: true });
    const outside = mkdtempSync(join(tmpdir(), "studio-outside-"));
    rmSync(join(m.dir, "docs", "products"), { recursive: true });
    symlinkSync(outside, join(m.dir, "docs", "products"));
    m.commit({}, "symlinked docs");
    await refuse(m, ["new", "pantry", "--accent", "violet"], /docs\/products in acme\/platform is not a plain folder/);
    assert.deepEqual(readdirSync(outside), [], "nothing written through the link");
    assert.equal(existsSync(wtOf(m, "pantry")), false, "refused before the worktree was made");
  });
});

test("new: an existing kickoff branch without a worktree is reused", async () => {
  const m = monorepo();
  g(m.dir, "branch", "product/pantry-kickoff");
  const r = await run(m, ["new", "pantry", "--accent", "violet"]);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /\(existing branch\)/);
});

test("new: runs the monorepo's product generator, and undoes the worktree when it refuses", async () => {
  const gen = 'node -e "const n=process.argv[1];require(\'fs\').mkdirSync(\'products/\'+n,{recursive:true});require(\'fs\').writeFileSync(\'products/\'+n+\'/README.md\',\'# \'+n)"';
  const m = monorepo({ packageJson: { name: "fixture", private: true, scripts: { "new:product": gen } } });
  const r = await run(m, ["new", "pantry", "--accent", "violet"]);
  assert.equal(r.code, 0, r.err);
  assert.match(r.out, /run {5}npm run new:product -- pantry/);
  assert.equal(readFileSync(join(wtOf(m, "pantry"), "products/pantry/README.md"), "utf8"), "# pantry");
  for (const [code, re] of [[1, /refused for larder/], [2, /usage error/], [null, /failed to run/], [7, /exit 7/]]) {
    const failing = async () => ({ ok: false, code, output: "Name larder is taken by a draft.\nsecond line" });
    const f = await run(m, ["new", "larder", "--accent", "teal"], { runGenerator: failing });
    assert.equal(f.code, 1);
    assert.match(f.err, re);
    assert.match(f.err, /The worktree was removed again/);
    assert.match(f.out, / {8}Name larder is taken by a draft\./, "the generator's own message is shown");
    assert.equal(existsSync(wtOf(m, "larder")), false);
    assert.equal(g(m.dir, "branch", "--list", "product/larder-kickoff"), "");
  }
});

test("new: a hostile generator output cannot rewrite the terminal", async () => {
  const m = monorepo({ packageJson: { name: "fixture", scripts: { "new:product": "true" } } });
  const r = await run(m, ["new", "pantry", "--accent", "violet"], { runGenerator: async () => ({ ok: true, code: 0, output: "ok\u001b[2Jcleared\u202eevil" }) });
  assert.equal(r.code, 0);
  assert.ok(!r.out.includes("\u001b") && !r.out.includes("\u202e"));
});

test("new: documents are never written through a symbolic link inside the worktree", () => {
  const root = mkdtempSync(join(tmpdir(), "studio-ensure-"));
  const outside = mkdtempSync(join(tmpdir(), "studio-outside-"));
  mkdirSync(join(root, "docs"));
  symlinkSync(outside, join(root, "docs", "products"));
  assert.throws(() => ensureDir(root, "docs/products/pantry"), Refusal);
  writeFileSync(join(root, "file"), "x");
  assert.throws(() => ensureDir(root, "file/x"), /not a plain folder/);
  assert.deepEqual(readdirSync(outside), []);
});

// ---------- list, status, check, preview, doctor ----------

test("list and status read STATUS.md from the main checkout and the kickoff worktrees", async () => {
  const m = monorepo();
  let r = await run(m, ["list"]);
  assert.match(r.out, /^reminders\tno STATUS.md\tmain checkout$/m);
  await run(m, ["new", "pantry", "--accent", "violet"]);
  r = await run(m, ["list"]);
  assert.match(r.out, /^pantry\tBrief\tproduct\/pantry-kickoff at .*product-pantry$/m);
  r = await run(m, ["status", "pantry"]);
  assert.equal(r.code, 0);
  assert.match(r.out, /current Brief/);
  assert.match(r.out, /look {4}character undecided, accent violet/);
  writeFileSync(join(wtOf(m, "pantry"), "docs/products/pantry/STATUS.md"), "| Product | pantry |\n| Brief | soon | | |\n");
  r = await run(m, ["status", "pantry"]);
  assert.equal(r.code, 1);
  assert.match(r.out, /problem stage Brief: state must be one of/);
  assert.match((await run(m, ["list"])).out, /^pantry\tSTATUS.md malformed/m);
  r = await run(m, ["status", "reminders"]);
  assert.equal(r.code, 1);
  assert.match(r.out, /STATUS.md is missing/);
  r = await run(m, ["status", "nothing"]);
  assert.equal(r.code, 1);
  assert.match(r.err, /no product nothing.*studio product new nothing/);
  const empty = monorepo();
  rmSync(join(empty.dir, "docs"), { recursive: true });
  assert.match((await run(empty, ["list"])).out, /no products yet in acme\/platform/);
});

test("check: passes for a good product, fails for problems and an undecided look; prefers the worktree it runs in", async () => {
  const m = monorepo();
  await run(m, ["new", "pantry", "--accent", "violet"]);
  const wt = wtOf(m, "pantry");
  let r = await run(m, ["check", "pantry"]);
  assert.equal(r.code, 1);
  assert.match(r.out, /prototype-missing/);
  assert.match(r.out, /look-undecided {2}STATUS.md {2}the character is undecided/);
  write(wt, productFiles("pantry"));
  r = await run(m, ["check", "pantry"]);
  assert.equal(r.code, 0, r.out);
  assert.match(r.out, /ok {6}pantry: spec and prototype agree/);
  // another worktree of the same repository, used as the current folder, wins
  const side = join(m.root, "side");
  g(m.dir, "worktree", "add", "--quiet", "-b", "side", side);
  write(side, productFiles("pantry", { accent: "pink" }));
  write(side, { "products/pantry/prototype/map.json": "{" });
  r = await run(m, ["check", "pantry"], { cwd: side });
  assert.equal(r.code, 1);
  assert.match(r.out, /map-invalid/);
  assert.match(r.out, /in pantry \(.*side\)/);
  assert.deepEqual(lookProblems({ character: "crisp", accent: "purple" }, { characters: ["crisp"], accents: ["blue"] }).map((p) => p.code), ["status-invalid"]);
  assert.deepEqual(lookProblems(null, {}), []);
});

test("preview --screenshots renders every screen and state through the loopback server", async () => {
  const m = monorepo();
  await run(m, ["new", "pantry", "--accent", "violet"]);
  const wt = wtOf(m, "pantry");
  let r = await run(m, ["preview", "pantry"]);
  assert.equal(r.code, 1);
  assert.match(r.err, /products\/pantry\/prototype is missing/);
  write(wt, productFiles("pantry"));
  const out = join(m.root, "shots");
  const seen = [];
  const chromeRunner = async (bin, args) => {
    const url = args.at(-1);
    const res = await fetch(url);
    seen.push([new URL(url).pathname + new URL(url).hash, res.status, res.headers.get("content-security-policy")]);
    writeFileSync(args.find((a) => a.startsWith("--screenshot=")).slice(13), "png");
    return res.ok;
  };
  r = await run(m, ["preview", "pantry", "--screenshots", out], { env: { ...m.env, STUDIO_CHROME: process.execPath }, chromeRunner });
  assert.equal(r.code, 0, r.out + r.err);
  assert.match(r.out, /Prototype of pantry: http:\/\/127\.0\.0\.1:\d+\/index.html/);
  assert.match(r.out, /wrote {3}16 screenshots and index.md/);
  assert.deepEqual([...new Set(seen.map((s) => s[0]))].sort(), ["/s-01-empty.html", "/s-01.html", "/s-02.html", "/s-02.html#error"]);
  assert.ok(seen.every((s) => s[1] === 200 && /^default-src 'self'/.test(s[2])));
  assert.ok(existsSync(join(out, "s-02--error-dark-390.png")));
  assert.ok(existsSync(join(out, "s-01-empty-light-1440.png")));
  r = await run(m, ["preview", "pantry", "--screenshots", out], { env: { ...m.env, STUDIO_CHROME: join(m.root, "no-chrome") } });
  assert.equal(r.code, 1);
  assert.match(r.out, /skip {4}screenshots: Chrome or Chromium is not installed/);
});

test("shotPages and small helpers", () => {
  assert.deepEqual(shotPages(JSON.stringify(MAP), new Map()).map((p) => p.target), ["s-01.html", "s-01-empty.html", "s-02.html", "s-02.html#error"]);
  assert.deepEqual(shotPages("{", new Map([["a.html", ""], ["sub/b.html", ""], ["c.css", ""]])).map((p) => p.target), ["a.html"]);
  assert.deepEqual(shotPages(JSON.stringify({ screens: { "S-01": { page: "../x.html", states: { a: "https://x" } }, "S-02": 3 }, flows: {}, requirements: {} }), new Map()), []);
  assert.equal(originRepo("git@github.com:acme/platform.git"), "acme/platform");
  assert.equal(originRepo("https://github.com/acme/platform"), "acme/platform");
  assert.equal(originRepo("https://github.com.evil/acme/platform.git"), null);
  assert.equal(originRepo("https://github.com/acme/platform.git/../x"), null);
  assert.equal(shellQuote("it's"), "'it'\\''s'");
  assert.equal(nextStep("/a b", "pantry"), "cd '/a b' && claude '/product-planner pantry'");
  assert.equal(render("{{name}} {{other}}", { name: "x" }), "x {{other}}");
  assert.equal(titleOf("meal-plan"), "Meal Plan");
  assert.equal(today(new Date(2026, 0, 5)), "2026-01-05");
  assert.deepEqual(parseArgs(["a", "--f"], { f: "flag" }), { _: ["a"], f: true });
  assert.equal(checkoutsDir({ STUDIO_CHECKOUTS_DIR: "/x" }), "/x");
  assert.equal(typeof checkoutsDir({}), "string");
  assert.equal(checkoutsDir({}, mkdtempSync(join(tmpdir(), "nogit-"))).startsWith(tmpdir().slice(0, 5)), true);
});

test("doctor-line: one line with the products and any malformed tracker", async () => {
  const m = monorepo();
  const line = async (env = m.env) => (await run(m, ["doctor-line"], { env })).out;
  assert.match(await line({ ...m.env, STUDIO_REPOS: "" }), /^info\tproducts: no product monorepo checkout found/);
  assert.match(await line(), /^pass\tproducts: reminders \(no STATUS.md\)\tacme\/platform/);
  await run(m, ["new", "pantry", "--accent", "violet"]);
  assert.match(await line(), /^pass\tproducts: pantry \(Brief\), reminders/);
  writeFileSync(join(wtOf(m, "pantry"), "docs/products/pantry/STATUS.md"), "broken\n");
  assert.match(await line(), /^warn\tproducts: STATUS.md malformed for pantry\t.*\tstudio product status pantry$/);
  rmSync(join(m.dir, "docs"), { recursive: true });
  g(m.dir, "worktree", "remove", "--force", wtOf(m, "pantry"));
  assert.match(await line(), /^info\tproducts: none yet in acme\/platform/);
});

// ---------- through bin/studio ----------

const studioEnv = (home, extra = {}) => ({ ...process.env, STUDIO_CLAUDE_HOME: home, STUDIO_CONFIG_FILE: join(home, "none.env"), ...extra });

test("bin/studio: help lists product; the command passes arguments through unchanged", () => {
  const home = mkdtempSync(join(tmpdir(), "studio-home-"));
  const help = spawnSync(studio, ["help"], { env: studioEnv(home), encoding: "utf8" });
  assert.match(help.stdout, /^ {2}product {5}Start and track a product/m);
  assert.match(help.stdout, /STUDIO_CHECKOUTS_DIR/);
  const m = monorepo();
  const r = spawnSync(studio, ["product", "new", "pantry", "--accent", "violet", "--dry-run"], { env: studioEnv(home, m.env), encoding: "utf8" });
  assert.equal(r.status, 0, r.stderr);
  assert.match(r.stdout, /\[dry-run\] git worktree add/);
  const bad = spawnSync(studio, ["product", "list", "--dry-run"], { env: studioEnv(home, m.env), encoding: "utf8" });
  assert.equal(bad.status, 2);
  assert.match(bad.stdout, /--dry-run applies to: studio product new/);
  const inj = spawnSync(studio, ["product", "new", "$(touch x)"], { env: studioEnv(home, m.env), encoding: "utf8", cwd: m.root });
  assert.equal(inj.status, 2);
  assert.equal(existsSync(join(m.root, "x")), false);
  assert.equal(spawnSync(studio, ["product"], { env: studioEnv(home, m.env), encoding: "utf8" }).status, 2);
});

test("bin/studio link links every skill folder, and doctor checks each one", { skip: spawnSync("sh", ["-c", "command -v jq"]).status !== 0 }, () => {
  const home = mkdtempSync(join(tmpdir(), "studio-home-"));
  const skills = readdirSync(resolve("claude/skills")).filter((d) => existsSync(resolve("claude/skills", d, "SKILL.md")));
  assert.ok(skills.includes("product-planner") && skills.includes("modern-web-guidance"));
  const doctor = () => JSON.parse(spawnSync(studio, ["doctor", "--json"], { env: studioEnv(home, { STUDIO_SKIP_NETWORK_CHECK: "1", STUDIO_REPOS: "" }), encoding: "utf8" }).stdout).checks;
  for (const s of skills) assert.equal(doctor().find((c) => c.id === `claude-link-skills-${s}`)?.status, "fail", s);
  spawnSync(studio, ["link"], { env: studioEnv(home), encoding: "utf8" });
  for (const s of skills) {
    const dest = join(home, "skills", s);
    assert.ok(lstatSync(dest).isSymbolicLink());
    assert.equal(readlinkSync(dest), resolve("claude/skills", s));
  }
  const checks = doctor();
  assert.equal(checks.filter((c) => c.id.startsWith("claude-link-skills-")).length, 0);
  assert.equal(checks.find((c) => c.id === "claude-config-linked")?.status, "pass");
  assert.equal(checks.find((c) => c.id === "products")?.status, "info");
});
