// The pure rules and the state file of studio product pr (lib/product-pr-rules.js, lib/product-pr-state.js).
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, mkdirSync, writeFileSync, realpathSync, statSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as R from "../lib/product-pr-rules.js";
import * as S from "../lib/product-pr-state.js";

test("pathRules: the product's own folders only; the lockfile is reported; everything else refused with a reason", () => {
  const r = R.pathRules("pantry", [
    { path: "docs/products/pantry/spec.md", mode: "100644" },
    { path: "products/pantry/src/a.js", mode: "100755" },
    { path: "products/pantry/gone.js", mode: "000000" },
    { path: "package-lock.json", mode: "100644" },
  ]);
  assert.deepEqual(r.refused, []);
  assert.equal(r.lockfile, true);
  assert.equal(r.rootPackageJson, false);
  const bad = (path, mode = "100644") => R.pathRules("pantry", [{ path, mode }]).refused[0]?.why ?? null;
  assert.match(bad("package.json"), /repository root/);
  assert.equal(R.pathRules("pantry", [{ path: "package.json" }]).rootPackageJson, true);
  assert.match(bad("packages/ui/a.css"), /shared package/);
  assert.match(bad(".github/workflows/ci.yml"), /CI configuration/);
  assert.match(bad("docs/products/meals/a.md"), /another product/);
  assert.match(bad("products/pantryx/a.md"), /another product/);
  assert.match(bad("scripts/a.sh"), /outside/);
  for (const p of ["products/pantry/.npmrc", "products/pantry/.GitHub/x", "products/pantry/.gitattributes", "products/pantry/.claude/settings.json", "products/pantry/.husky/pre-commit", "products/pantry/package-lock.json", "products/pantry/.mcp.json"]) assert.match(bad(p), /which a slice never changes/, p);
  assert.match(bad("products/pantry/link", "120000"), /symbolic link/);
  assert.match(bad("products/pantry/sub", "160000"), /submodule/);
  assert.match(bad("products/pantry/x", "100600"), /file mode/);
  for (const p of ["", "/etc/x", "products/pantry/../x", "products/pantry//x", "products/pantry/./x", "products/pantry/a\u202eb", "products/pantry/a\\b", "x".repeat(301)]) assert.match(bad(p), /plain repository path/, JSON.stringify(p.slice(0, 20)));
});

test("directorPaths, newDependencies and isPackageJson: what waits for the Director", () => {
  const d = R.directorPaths(["products/p/db/migrations/001.js", "products/p/schema.prisma", "products/p/q.SQL", "products/p/drizzle/x.ts", "products/p/Dockerfile", "products/p/Dockerfile.dev", "products/p/compose.yaml", "products/p/vercel.json", "products/p/fly.toml", "products/p/wrangler.jsonc", "products/p/deploy/x", "products/p/src/a.js"]);
  assert.deepEqual(d.migration, ["products/p/db/migrations/001.js", "products/p/schema.prisma", "products/p/q.SQL", "products/p/drizzle/x.ts"]);
  assert.equal(d.deploy.length, 7);
  assert.deepEqual(R.newDependencies(null, JSON.stringify({ dependencies: { a: "1" }, devDependencies: { b: "1" } })), ["a", "b"]);
  assert.deepEqual(R.newDependencies(JSON.stringify({ dependencies: { a: "1" } }), JSON.stringify({ dependencies: { a: "2" } })), []);
  assert.deepEqual(R.newDependencies(JSON.stringify({ dependencies: { a: "1" } }), "not json"), ["?"]);
  assert.deepEqual(R.newDependencies("not json", JSON.stringify({ peerDependencies: { c: "1" } })), ["c"]);
  assert.deepEqual(R.newDependencies(null, JSON.stringify({ dependencies: ["x"] })), []);
  assert.equal(R.isPackageJson("p", "products/p/package.json"), true);
  assert.equal(R.isPackageJson("p", "products/p/sub/package.json"), true);
  assert.equal(R.isPackageJson("p", "package.json"), false);
});

test("sizeProblem, slugs and branch names", () => {
  assert.equal(R.sizeProblem([{ path: "package-lock.json", added: 99999, removed: 0 }, { path: "a", added: 10, removed: 5 }]), null);
  assert.match(R.sizeProblem([{ path: "a", added: 1501, removed: 0 }]), /Split it/);
  assert.match(R.sizeProblem(Array.from({ length: 41 }, (_, i) => ({ path: `f${i}`, added: null, removed: null }))), /41 files/);
  assert.equal(R.slugProblem("first-screen"), null);
  assert.equal(R.slugProblem("a"), null);
  assert.match(R.slugProblem(7), /--slug/);
  assert.equal(R.sliceBranch("pantry", 3, "x"), "product/pantry/03-x");
  assert.deepEqual(R.parseSliceBranch("product/pantry/03-x"), { name: "pantry", n: 3, slug: "x" });
  assert.equal(R.parseSliceBranch("product/pantry-kickoff"), null);
  assert.equal(R.parseSliceBranch(undefined), null);
});

test("addedSecrets: added lines only, with file and line, never the text; lockfile integrity lines are not secrets", () => {
  const key = `${"AKIA"}${"ABCDEFGHIJKLMNOP"}`;
  const diff = [
    "diff --git a/x.js b/x.js",
    "--- a/x.js",
    "+++ b/x.js",
    "@@ -1,0 +3,2 @@",
    "+const a = 1;",
    `+const k = "${key}";`,
    `-const old = "${key}";`,
    "--- a/package-lock.json",
    "+++ b/package-lock.json",
    "@@ -0,0 +10 @@",
    '+      "integrity": "sha512-AbCdEfGhIjKlMnOpQrStUvWxYz0123456789AbCdEfGhIjKlMnOpQrStUvWxYz0123456789AbCdEfGhIjKl==",',
    "--- a/gone.js",
    "+++ /dev/null",
  ].join("\n");
  const hits = R.addedSecrets(diff);
  assert.equal(hits.length, 1);
  assert.equal(hits[0].path, "x.js");
  assert.equal(hits[0].line, 4);
  assert.ok(!JSON.stringify(hits).includes(key));
});

test("cleanSummary and the PR texts: plain text only, nobody mentioned, nothing that links", () => {
  assert.equal(R.cleanSummary(" \r\nLine one\t\u200bstill\r\nLine two  \n\n"), "Line one still\nLine two");
  assert.equal(R.cleanSummary("ask @someone"), "ask \uff20someone");
  assert.equal(R.cleanSummary(undefined), "");
  for (const bad of ["http://x", "ftp://x", "www.x.org", "[a](b)", "<img>", "mailto:x", "javascript:alert(1)", "data:text/html,x"]) assert.throws(() => R.cleanSummary(bad), R.TextRefused, bad);
  assert.equal(R.defang("<b>@x</b>"), "\u2039b\u203a\uff20x\u2039/b\u203a");
  assert.equal(R.prTitle("pantry", 2, "first-screen"), "pantry: 02 first screen");
  const body = R.prBody({ name: "pantry", n: 2, slug: "first-screen", summary: "", accepted: [{ kind: "code", title: "Ask @x <b>", path: "a.js", line: 3 }, { kind: "security", title: "y", path: "", line: null }] });
  assert.match(body, /\(none given\)/);
  assert.match(body, /### Accepted low findings/);
  assert.match(body, /- code: Ask \uff20x \u2039b\u203a \(a\.js:3\)/);
  assert.match(body, /- security: y$/m);
  assert.match(R.mergeMessage({ name: "pantry", n: 2, slug: "first-screen" }), /^Slice 02 of pantry \(first screen\)/);
  const f = R.cleanFinding({ severity: "medium", path: "a\nb", line: -1, title: "", body: "x\u0000y\n".repeat(30) });
  assert.deepEqual([f.severity, f.path, f.line, f.title], ["medium", "a b", null, "(untitled)"]);
  assert.ok(f.body.split("\n").length <= 20);
  assert.equal(R.cleanFinding(null).severity, "high");
});

test("state: 0600 file in 0700 folders, damaged files read as problems, never as slices; the lock", async () => {
  const state = realpathSync(mkdtempSync(join(tmpdir(), "studio-pr-state-")));
  assert.deepEqual(S.readSlices(state, "pantry"), { ok: true, slices: [], missing: true });
  assert.equal(S.readSlices(state, "../x").ok, false);
  assert.throws(() => S.productPrDir(state, "../x"));
  assert.equal(S.statusLine(S.readSlices(state, "pantry")), null);
  const s = S.newSlice(1, "x", "product/pantry/01-x");
  s.pushedSha = "a".repeat(40);
  S.writeSlices(state, "pantry", [s]);
  assert.equal(statSync(join(state, "product-pr", "pantry", "slices.json")).mode & 0o777, 0o600);
  assert.equal(statSync(join(state, "product-pr")).mode & 0o777, 0o700);
  assert.equal(S.readSlices(state, "pantry").slices.length, 1);
  for (const st of S.STATES) {
    s.state = st;
    s.pr = { number: 4 };
    s.question = { ref: "Q-3" };
    S.writeSlices(state, "pantry", [s]);
    assert.match(S.statusLine(S.readSlices(state, "pantry")), /^slice 01 \(x\) PR #4: /, st);
  }
  const file = join(state, "product-pr", "pantry", "slices.json");
  for (const [text, re] of [["[]", /expected shape/], [JSON.stringify({ v: 1, product: "other", slices: [] }), /expected shape/], [JSON.stringify({ v: 1, product: "pantry", slices: [{ ...s, state: "odd" }] }), /unknown state/], [JSON.stringify({ v: 1, product: "pantry", slices: [{ ...s, pushedSha: "x" }] }), /bad pushed commit/], [JSON.stringify({ v: 1, product: "pantry", slices: [{ ...s, n: 0 }] }), /bad slice number/], [JSON.stringify({ v: 1, product: "pantry", slices: [{ ...s, slug: "A" }] }), /bad slug/], [JSON.stringify({ v: 1, product: "pantry", slices: [{ ...s, branch: "main" }] }), /bad branch/], [JSON.stringify({ v: 1, product: "pantry", slices: [{ ...s, pr: { number: "1" } }] }), /bad pull request/], [JSON.stringify({ v: 1, product: "pantry", slices: [{ ...s, round: -1 }] }), /bad round/], [JSON.stringify({ v: 1, product: "pantry", slices: [{ ...s, reviewIds: ["x"] }] }), /bad review ids/], [JSON.stringify({ v: 1, product: "pantry", slices: [{ ...s, reviews: null }] }), /bad reviews/]]) {
    writeFileSync(file, text);
    const r = S.readSlices(state, "pantry");
    assert.equal(r.ok, false);
    assert.match(r.problem, re);
    assert.match(S.statusLine(r), /^unknown/);
  }
  await assert.rejects(S.update(state, "pantry", () => {}), /damaged/);
  // A stale lock (its process gone) is taken over; a live one is waited for, then refused.
  const lock = join(state, "product-pr", "pantry", "lock");
  writeFileSync(lock, `999999 ${Date.now()} ${"a".repeat(24)}\n`);
  S.writeSlices(state, "pantry", []);
  await S.update(state, "pantry", (sl) => void sl.push(S.newSlice(1, "y", "product/pantry/01-y")));
  writeFileSync(lock, `${process.pid} ${Date.now()} ${"b".repeat(24)}\n`);
  await assert.rejects(S.withLock(state, "pantry", async () => 1, { waitMs: 100 }), /holds the lock/);
  writeFileSync(lock, "garbage");
  assert.equal(await S.withLock(state, "pantry", async () => 2), 2);
  assert.equal(S.alive(1), false);
  assert.equal(S.alive(process.pid), true);
  // A folder that is a link is refused.
  const other = realpathSync(mkdtempSync(join(tmpdir(), "studio-pr-state-")));
  mkdirSync(join(other, "elsewhere"));
  symlinkSync(join(other, "elsewhere"), join(other, "product-pr"));
  assert.throws(() => S.ensureDirs(other, "pantry"), /not a plain folder/);
  // An oversized file.
  writeFileSync(file, "x".repeat(1024 * 1024 + 1));
  assert.match(S.readSlices(state, "pantry").problem, /at most 1 MB/);
});
