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
  assert.deepEqual([f.severity, f.path, f.line, f.title], ["medium", "a_b", null, "(untitled)"]);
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
  // A pushed slice without its repository, base branch or checkout is damaged, never "repos/undefined".
  for (const k of ["repo", "base", "checkout"]) {
    const d = { ...s, repo: "acme/platform", base: "main", checkout: "/x/platform", [k]: undefined };
    assert.match(S.sliceProblem(d), /bad (repository|base branch|checkout)/, k);
  }
  Object.assign(s, { repo: "acme/platform", base: "main", checkout: "/x/platform" });
  assert.equal(S.sliceProblem(s), null);
  S.writeSlices(state, "pantry", [s]);
  assert.equal(statSync(join(state, "product-pr", "pantry", "slices.json")).mode & 0o777, 0o600);
  assert.equal(statSync(join(state, "product-pr")).mode & 0o777, 0o700);
  assert.equal(S.readSlices(state, "pantry").slices.length, 1);
  for (const st of S.STATES) {
    s.state = st;
    s.pr = { number: 4 };
    s.question = { ref: "Q-3", key: "director:x", reason: "director" };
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

test("cleanSummary and defang: no protocol-relative link, no reference definition, nothing that closes an issue or mentions anyone", () => {
  for (const bad of ["see //evil.example/x", "go (//evil.example)", "[a]: /x", "  [ref]: https://x", "[x][ref]"]) assert.throws(() => R.cleanSummary(bad), R.TextRefused, bad);
  assert.equal(R.cleanSummary("Fixes #12, closes GH-3 and thanks @someone"), "Fixes \uff0312, closes GH\u20113 and thanks \uff20someone");
  assert.equal(R.cleanSummary("paths like products/pantry/a//b stay"), "paths like products/pantry/a//b stay");
  const body = R.prBody({ name: "pantry", n: 1, slug: "x", summary: "", accepted: [{ kind: "code", title: "resolves #4 <b>", path: "products/pantry/a.js", line: 2 }] });
  assert.doesNotMatch(body, /#4|<b>/);
  assert.doesNotMatch(R.mergeMessage({ name: "pantry", n: 1, slug: "x" }), /#\d/);
});

test("packageJsonChanges and lockfileChanges: what in a dependency change needs the Director", () => {
  const j = (o) => JSON.stringify(o);
  assert.deepEqual(R.packageJsonChanges(j({ dependencies: { a: "1.0.0" } }), j({ dependencies: { a: "1.0.1" } })), [], "a plain version change is the dependency policy's");
  assert.deepEqual(R.packageJsonChanges(j({ dependencies: { a: "1.0.0" } }), j({ dependencies: { a: "npm:b@1.0.0" } })), ["a now from npm:b@1.0.0"]);
  assert.deepEqual(R.packageJsonChanges(j({}), j({ devDependencies: { c: "git+https://x/y.git" } })), ["new dependency c"]);
  assert.deepEqual(R.packageJsonChanges(j({ dependencies: { c: "1.0.0" } }), j({ devDependencies: { c: "file:../c" } })), ["c from file:../c"]);
  assert.deepEqual(R.packageJsonChanges(j({ dependencies: { d: "1.0.0" } }), j({ dependencies: { d: "x/y" } })), ["d now from x/y"]);
  assert.deepEqual(R.packageJsonChanges(j({ scripts: { a: "1" } }), j({ scripts: { a: "2" } })), ["changed scripts"]);
  assert.deepEqual(R.packageJsonChanges(j({ scripts: { a: "1", b: "2" } }), j({ scripts: { b: "2", a: "1" } })), [], "key order is no change");
  assert.deepEqual(R.packageJsonChanges(null, "[]"), ["a package.json that is not a JSON object"]);
  assert.deepEqual(R.packageJsonChanges(null, j({ overrides: { e: "1.0.0" } })), ["new dependency e"]);
  const lock = (pk) => j({ lockfileVersion: 3, packages: { "": {}, ...pk } });
  const reg = (n, v) => ({ version: v, resolved: `https://registry.npmjs.org/${n}/-/${n}-${v}.tgz` });
  assert.deepEqual(R.lockfileChanges(lock({ "node_modules/a": reg("a", "1.0.0") }), lock({ "node_modules/a": reg("a", "1.0.1") })), []);
  assert.deepEqual(R.lockfileChanges(lock({}), lock({ "node_modules/a": reg("a", "1.0.0"), "node_modules/a/node_modules/b": reg("b", "1.0.0") })), ["new package a", "new package b"]);
  assert.deepEqual(R.lockfileChanges(lock({ "node_modules/a": reg("a", "1.0.0") }), lock({ "node_modules/a": { ...reg("evil", "1.0.0"), name: "evil" } })), ["alias a for evil", "new package evil"]);
  assert.deepEqual(R.lockfileChanges(lock({ "node_modules/a": reg("a", "1.0.0") }), lock({ "node_modules/a": { version: "1.0.0", resolved: "git+ssh://git@github.com/x/a.git#abc" } })), ["a from outside the npm registry"]);
  assert.deepEqual(R.lockfileChanges(null, "{}"), ["a package-lock.json that is not a v2 or v3 lockfile"]);
});

test("the migration and deploy file names the threat model lists", () => {
  const d = R.directorPaths(["products/p/db/migrate/1.rb", "products/p/prisma/schema.prisma", "products/p/src/db/schema.ts", "products/p/infra/main.tf", "products/p/terraform/x.json", "products/p/serverless.yml", "products/p/railway.json", "products/p/k8s/deploy.yaml", "products/p/Procfile", "products/p/netlify.toml", "products/p/render.yaml", "products/p/src/app.ts"]);
  assert.deepEqual(d.migration, ["products/p/db/migrate/1.rb", "products/p/prisma/schema.prisma", "products/p/src/db/schema.ts"]);
  assert.deepEqual(d.deploy, ["products/p/infra/main.tf", "products/p/terraform/x.json", "products/p/serverless.yml", "products/p/railway.json", "products/p/k8s/deploy.yaml", "products/p/Procfile", "products/p/netlify.toml", "products/p/render.yaml"]);
});

test("review-guard: exactly one JSON array; unknown severity; credential shapes fail closed", async () => {
  const G = await import("../lib/review-guard.js");
  assert.deepEqual(G.parseReviewOutput("[]"), []);
  assert.deepEqual(G.parseReviewOutput("```json\n[]\n```"), []);
  for (const bad of ["prose [] prose", "[] trailing", "```\n[]\n```\nmore", "[1]", "[[]]", "{}", ""]) assert.equal(G.parseReviewOutput(bad), null, bad);
  const r = G.guardReview(JSON.stringify([{ severity: "critical", title: "x", body: "y", path: "a" }]));
  assert.equal(r.findings[0].severity, "unknown");
  assert.deepEqual(r.counts, { high: 1, medium: 0, low: 0 });
  const k = ["AKIA", "ABCDEFGHIJKLMNOP"].join("");
  for (const raw of [`no json ${k}`, JSON.stringify([{ severity: "low", title: k, body: "" }])]) {
    const s = G.guardReview(raw);
    assert.equal(s.secret, true);
    assert.deepEqual(s.findings, []);
  }
});

test("addedSecrets: an added line that starts with ++ or -- is content, read by the hunk's own counts", () => {
  const key = `${"AKIA"}${"ABCDEFGHIJKLMNOP"}`;
  const diff = ["diff --git a/x.md b/x.md", "--- a/x.md", "+++ b/x.md", "@@ -1 +1,3 @@", "-old", `+++ ${key}`, `+-- b/${key}`, "+ok", "\\ No newline at end of file", "diff --git a/y.md b/y.md", "--- a/y.md", "+++ b/y.md", "@@ -2,2 +2 @@", "-a", "-b", `+${key}`].join("\n");
  const hits = R.addedSecrets(diff);
  assert.deepEqual(hits.map((h) => `${h.path}:${h.line}`), ["x.md:1", "x.md:2", "y.md:2"]);
});

test("review findings are safe for GitHub Markdown: no link, image, autolink, address, mention, reference or HTML; a safe path", async () => {
  const { cleanReviewFindings } = await import("../lib/review-guard.js");
  const evil = "See [here](https://evil.example/x) and [ref][1]\n[1]: https://evil.example\n![img](https://evil.example/i.png) <https://evil.example> https://evil.example/y www.evil.example @someone #12 GH-3 <b>x</b>";
  const [f] = cleanReviewFindings([{ path: "src/a b`](https://x)/c.js", line: 2, severity: "high", title: evil.split("\n")[0], body: evil }]);
  for (const text of [f.title, f.body]) {
    for (const bad of ["](", "][", "[", "]", "://", "www.", "<", ">", "@", "#", "GH-3"]) assert.ok(!text.includes(bad), `${bad} in ${text}`);
  }
  assert.match(f.path, /^[A-Za-z0-9._/+-]+$/);
  assert.equal(R.cleanFinding({ path: "a`b", title: "[x](https://y)", body: "www.z" }).path, "a_b");
  assert.equal(R.cleanFinding({ title: "[x](https://y)" }).title.includes("]("), false);
  assert.equal(R.mdSafe(R.mdSafe("[a] https://b")), R.mdSafe("[a] https://b"), "idempotent");
});
