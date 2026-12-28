import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, chmodSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as R from "../lib/repos.js";
import { rules, catalogue, ok, err, ruleSet, fakeGh, healthyRoutes, file, callerText, LOOSE_OTHER, PINNED_OTHER, SHA_A, SHA_B, HEAD, HARNESS, PRODUCT } from "./repo-fixtures.js";

const run = (repo, routes, harness = HARNESS) => R.checkRepo(repo, { gh: fakeGh(routes), rules, catalogue, harness });
const byId = (res, id) => res.checks.find((c) => c.id === id);

test("name validation", () => {
  for (const good of ["a/b", "Org-1/repo_name.x", "example-org/example-repo"]) assert.ok(R.isValidRepo(good), good);
  for (const bad of ["", "a", "a/b/c", "a b/c", "a/b;ls", "../x", "a/..", "a/b\n", "a/$(id)", "-", 5, null, "a/" + "x".repeat(200)]) assert.ok(!R.isValidRepo(bad), String(bad));
  assert.deepEqual(R.parseRepoList("a/b, c/d,a/b,bad,;x/y"), { repos: ["a/b", "c/d"], invalid: ["bad", ";x/y"] });
  assert.deepEqual(R.parseRepoList(undefined), { repos: [], invalid: [] });
});

test("healthy harness repo passes every rule", async () => {
  const res = await run(HARNESS, healthyRoutes(HARNESS, "harness"));
  assert.equal(res.kind, "harness");
  assert.equal(byId(res, "rules-required-checks").status, "pass");
  assert.equal(res.counts.fail, 0);
  assert.equal(res.counts.warn, 0);
  // Settings the account cannot read are manual, never pass.
  for (const id of ["secret-scanning", "push-protection"]) assert.equal(byId(res, id).status, "manual");
  assert.equal(res.status, "manual");
  assert.equal(byId(res, "workflows-present"), undefined);
});

test("healthy product repo passes, with current pin", async () => {
  const res = await run(PRODUCT, healthyRoutes(PRODUCT, "product"));
  assert.equal(res.kind, "product");
  for (const id of ["workflows-present", "workflows-pinned", "workflows-current", "workflows-other-unpinned", "main-runs", "coverage", "dependency-graph", "open-prs"]) {
    assert.equal(byId(res, id).status, "pass", id);
  }
  assert.match(byId(res, "workflows-current").detail, /is the current main/);
  assert.match(byId(res, "access").detail, /public/);
});

test("missing and extra required checks are listed exactly", async () => {
  const have = ["quality / test", "security / codeql", "some / extra"];
  const res = await run(PRODUCT, healthyRoutes(PRODUCT, "product", { [`repos/${PRODUCT}/rules/branches/main`]: ok(ruleSet(have)) }));
  const c = byId(res, "rules-required-checks");
  assert.equal(c.status, "fail");
  assert.deepEqual(c.fix.copy, ["quality / coverage-check", "security / secret-scan", "security / dependency-review", "security / workflow-lint"]);
  assert.match(c.detail, /Also required but not in the harness list: some \/ extra/);
  assert.equal(c.fix.url, `https://github.com/${PRODUCT}/settings/rules`);
  assert.ok(c.fix.steps.length > 0);
  assert.equal(res.status, "fail");
  // All present plus an extra is informational only.
  const all = [...rules.kinds.product.requiredChecks, "zzz"];
  const ok2 = await run(PRODUCT, healthyRoutes(PRODUCT, "product", { [`repos/${PRODUCT}/rules/branches/main`]: ok(ruleSet(all)) }));
  assert.equal(byId(ok2, "rules-required-checks").status, "info");
});

test("harness list includes both codeql spellings", () => {
  assert.deepEqual(rules.kinds.harness.requiredChecks, ["test", "coverage-check", "secret-scan", "dependency-review", "workflow-lint", "codeql", "CodeQL"]);
  assert.equal(rules.kinds.product.requiredChecks.length, 6);
});

test("no rules at all fails every rule check", async () => {
  const res = await run(PRODUCT, healthyRoutes(PRODUCT, "product", { [`repos/${PRODUCT}/rules/branches/main`]: ok([]) }));
  for (const id of ["rules-pull-request", "rules-required-checks", "rules-thread-resolution", "rules-no-force-push", "rules-no-deletion"]) assert.equal(byId(res, id).status, "fail", id);
  const noThreads = await run(PRODUCT, healthyRoutes(PRODUCT, "product", { [`repos/${PRODUCT}/rules/branches/main`]: ok(ruleSet(rules.kinds.product.requiredChecks, { threads: false })) }));
  assert.equal(byId(noThreads, "rules-thread-resolution").status, "fail");
  assert.equal(byId(noThreads, "rules-pull-request").status, "pass");
});

test("unreadable rules: rate limit is a warning, forbidden needs you", async () => {
  const rl = await run(PRODUCT, healthyRoutes(PRODUCT, "product", { [`repos/${PRODUCT}/rules/branches/main`]: err("ratelimit", 403, "API rate limit exceeded") }));
  assert.equal(byId(rl, "rules-required-checks").status, "warn");
  assert.match(byId(rl, "rules-required-checks").detail, /rate limit/);
  const fb = await run(PRODUCT, healthyRoutes(PRODUCT, "product", { [`repos/${PRODUCT}/rules/branches/main`]: err("forbidden", 403) }));
  assert.equal(byId(fb, "rules-no-deletion").status, "manual");
  const to = await run(PRODUCT, healthyRoutes(PRODUCT, "product", { [`repos/${PRODUCT}/rules/branches/main`]: err("timeout") }));
  assert.match(byId(to, "rules-no-deletion").detail, /did not answer/);
  const odd = await run(PRODUCT, healthyRoutes(PRODUCT, "product", { [`repos/${PRODUCT}/rules/branches/main`]: err("error", 500) }));
  assert.match(byId(odd, "rules-no-deletion").detail, /HTTP 500/);
});

test("unpinned shared workflows, unpinned others, no callers", async () => {
  const wf = [file("studio-quality.yml", callerText("main", HARNESS)), file("old.yml", LOOSE_OTHER)];
  const routes = healthyRoutes(PRODUCT, "product", {
    [`repos/${PRODUCT}/contents/.github/workflows?ref=main`]: ok(wf.map((f) => ({ type: "file", path: f.path }))),
    [`repos/${PRODUCT}/contents/.github/workflows/studio-quality.yml?ref=main`]: ok(wf[0]),
    [`repos/${PRODUCT}/contents/.github/workflows/old.yml?ref=main`]: ok(wf[1]),
  });
  const res = await run(PRODUCT, routes);
  assert.equal(byId(res, "workflows-present").status, "pass");
  const pinned = byId(res, "workflows-pinned");
  assert.equal(pinned.status, "fail");
  assert.match(pinned.detail, /studio-quality\.yml line 3 \(@main\)/);
  assert.equal(byId(res, "workflows-current"), undefined);
  const other = byId(res, "workflows-other-unpinned");
  assert.equal(other.status, "fail");
  assert.match(other.detail, /old\.yml \(3\)/);
  assert.doesNotMatch(other.detail, /checkout@v4/); // file and count only, never content
  const none = await run(PRODUCT, healthyRoutes(PRODUCT, "product", { [`repos/${PRODUCT}/contents/.github/workflows?ref=main`]: err("notfound", 404) }));
  assert.equal(byId(none, "workflows-present").status, "fail");
  assert.equal(byId(none, "workflows-pinned"), undefined);
});

test("pinned SHA behind studio main, unknown, or not comparable", async () => {
  const behind = await run(PRODUCT, healthyRoutes(PRODUCT, "product", { [`repos/${HARNESS}/compare/${SHA_A}...main`]: ok({ ahead_by: 3 }) }));
  const c = byId(behind, "workflows-current");
  assert.equal(c.status, "warn");
  assert.match(c.detail, /3 commits behind main/);
  assert.equal(c.fix.links[0].url, `https://github.com/${HARNESS}/compare/${SHA_A}...main`);
  const one = await run(PRODUCT, healthyRoutes(PRODUCT, "product", { [`repos/${HARNESS}/compare/${SHA_A}...main`]: ok({ ahead_by: 1 }) }));
  assert.match(byId(one, "workflows-current").detail, /1 commit behind/);
  const gone = await run(PRODUCT, healthyRoutes(PRODUCT, "product", { [`repos/${HARNESS}/compare/${SHA_A}...main`]: err("notfound", 404) }));
  assert.equal(byId(gone, "workflows-current").status, "fail");
  const rl = await run(PRODUCT, healthyRoutes(PRODUCT, "product", { [`repos/${HARNESS}/compare/${SHA_A}...main`]: err("ratelimit", 403) }));
  assert.equal(byId(rl, "workflows-current").status, "warn");
  // Without a detected harness the compare uses the repository named in the uses line.
  const calls = [];
  await R.checkRepo(PRODUCT, { gh: fakeGh(healthyRoutes(PRODUCT, "product"), calls), rules, catalogue, harness: "" });
  assert.ok(calls.includes(`repos/${HARNESS}/compare/${SHA_A}...main`));
  // A reference to some other repository's reusable workflow is not a harness caller.
  const alien = file("studio-quality.yml", callerText(SHA_B, "other-org/elsewhere"));
  const res = await run(PRODUCT, healthyRoutes(PRODUCT, "product", {
    [`repos/${PRODUCT}/contents/.github/workflows?ref=main`]: ok([{ type: "file", path: alien.path }]),
    [`repos/${PRODUCT}/contents/${alien.path}?ref=main`]: ok(alien),
  }));
  assert.equal(byId(res, "workflows-present").status, "fail");
});

test("workflow reading failures and odd entries", async () => {
  const rl = await run(PRODUCT, healthyRoutes(PRODUCT, "product", { [`repos/${PRODUCT}/contents/.github/workflows?ref=main`]: err("ratelimit", 429) }));
  assert.equal(byId(rl, "workflows-present").status, "warn");
  const bad = await run(PRODUCT, healthyRoutes(PRODUCT, "product", { [`repos/${PRODUCT}/contents/.github/workflows/studio-quality.yml?ref=main`]: err("error", 500) }));
  assert.equal(byId(bad, "workflows-other-unpinned").status, "warn");
  const weird = await run(PRODUCT, healthyRoutes(PRODUCT, "product", {
    [`repos/${PRODUCT}/contents/.github/workflows?ref=main`]: ok([{ type: "dir", path: ".github/workflows/x" }, { type: "file", path: "../../etc/passwd.yml" }, null, { type: "file", path: ".github/workflows/e.yml" }]),
    [`repos/${PRODUCT}/contents/.github/workflows/e.yml?ref=main`]: ok({ name: "e.yml", encoding: "none" }),
  }));
  assert.equal(byId(weird, "workflows-other-unpinned").status, "pass");
  const text = R.scanWorkflow('uses: "actions/x@' + SHA_A + '"\n  uses: docker://img@sha256:' + "0".repeat(64) + "\n", "f.yml", [], "");
  assert.equal(text.unpinned, 0);
});

test("default branch runs: failing, odd, empty, unreadable", async () => {
  const runsPath = `repos/${PRODUCT}/actions/runs?branch=main&status=completed&per_page=30`;
  const failing = await run(PRODUCT, healthyRoutes(PRODUCT, "product", {
    [runsPath]: ok({ workflow_runs: [
      { name: "Tests", conclusion: "failure", head_sha: HEAD, html_url: `https://github.com/${PRODUCT}/actions/runs/9` },
      { name: "Tests", conclusion: "success", head_sha: HEAD },
      { name: "Old", conclusion: "success", head_sha: SHA_B },
    ] }),
  }));
  const c = byId(failing, "main-runs");
  assert.equal(c.status, "fail");
  assert.match(c.detail, /Tests: failure/);
  assert.doesNotMatch(c.detail, /Old/);
  assert.equal(c.fix.links[0].url, `https://github.com/${PRODUCT}/actions/runs/9`);
  const cancelled = await run(PRODUCT, healthyRoutes(PRODUCT, "product", { [runsPath]: ok({ workflow_runs: [{ name: "T", conclusion: "cancelled", head_sha: HEAD, html_url: "javascript:alert(1)" }] }) }));
  assert.equal(byId(cancelled, "main-runs").status, "warn");
  const empty = await run(PRODUCT, healthyRoutes(PRODUCT, "product", { [runsPath]: ok({ workflow_runs: [] }) }));
  assert.equal(byId(empty, "main-runs").status, "info");
  assert.equal(byId(empty, "coverage").status, "info");
  const un = await run(PRODUCT, healthyRoutes(PRODUCT, "product", { [runsPath]: err("ratelimit", 403) }));
  assert.equal(byId(un, "main-runs").status, "warn");
  assert.equal(byId(un, "coverage").status, "warn");
});

test("coverage outcomes", async () => {
  const path = `repos/${PRODUCT}/commits/${HEAD}/check-runs?per_page=100`;
  const cov = (extra) => run(PRODUCT, healthyRoutes(PRODUCT, "product", { [path]: extra }));
  assert.equal(byId(await cov(ok({ check_runs: [{ name: "quality / coverage-check", status: "completed", conclusion: "failure" }] })), "coverage").status, "fail");
  assert.equal(byId(await cov(ok({ check_runs: [{ name: "quality / coverage-check", status: "in_progress" }] })), "coverage").status, "info");
  assert.equal(byId(await cov(ok({ check_runs: [] })), "coverage").status, "info");
  assert.equal(byId(await cov(err("timeout")), "coverage").status, "warn");
});

test("dependency graph: 200 pass, 404 fail, 403 manual", async () => {
  const p = `repos/${PRODUCT}/dependency-graph/sbom`;
  assert.equal(byId(await run(PRODUCT, healthyRoutes(PRODUCT, "product", { [p]: err("notfound", 404) })), "dependency-graph").status, "fail");
  assert.equal(byId(await run(PRODUCT, healthyRoutes(PRODUCT, "product", { [p]: err("forbidden", 403) })), "dependency-graph").status, "manual");
});

test("security settings: readable when the account is admin, manual when not", async () => {
  const sa = { secret_scanning: { status: "enabled" }, secret_scanning_push_protection: { status: "disabled" }, dependabot_security_updates: { status: "enabled" } };
  const info = ok({ default_branch: "main", visibility: "private", private: true, security_and_analysis: sa });
  const res = await run(PRODUCT, healthyRoutes(PRODUCT, "product", { [`repos/${PRODUCT}`]: info, [`repos/${PRODUCT}/vulnerability-alerts`]: err("notfound", 404) }));
  assert.equal(byId(res, "secret-scanning").status, "pass");
  assert.equal(byId(res, "push-protection").status, "fail");
  assert.equal(byId(res, "dependabot-updates").status, "pass");
  assert.equal(byId(res, "dependabot-alerts").status, "fail"); // admin sees 404 as "off"
  assert.match(byId(res, "access").detail, /private/);
  const plain = await run(PRODUCT, healthyRoutes(PRODUCT, "product", { [`repos/${PRODUCT}/vulnerability-alerts`]: err("notfound", 404) }));
  assert.equal(byId(plain, "dependabot-alerts").status, "manual");
  assert.equal(byId(plain, "dependabot-updates").status, "pass");
  assert.equal(byId(plain, "secret-scanning").fix.url, `https://github.com/${PRODUCT}/settings/security_analysis`);
  const rl = await run(PRODUCT, healthyRoutes(PRODUCT, "product", { [`repos/${PRODUCT}/vulnerability-alerts`]: err("ratelimit", 403) }));
  assert.equal(byId(rl, "dependabot-alerts").status, "warn");
});

test("open pull requests: failing, pending, unreadable, clean", async () => {
  const listPath = `repos/${PRODUCT}/pulls?state=open&per_page=20`;
  const req = rules.kinds.product.requiredChecks;
  const prs = [1, 2, 3, 4].map((n) => ({ number: n, title: `Title ${n} <b>\u0007`, head: { sha: String(n).repeat(40) } }));
  const crp = (n) => `repos/${PRODUCT}/commits/${String(n).repeat(40)}/check-runs?per_page=100`;
  const allGood = req.map((name) => ({ name, status: "completed", conclusion: "success" }));
  const routes = {
    [listPath]: ok(prs),
    [crp(1)]: ok({ check_runs: allGood }),
    [crp(2)]: ok({ check_runs: [{ name: req[0], status: "completed", conclusion: "failure" }, ...allGood.slice(1)] }),
    [crp(3)]: ok({ check_runs: allGood.slice(1) }),
    [crp(4)]: err("error", 500),
  };
  const res = await run(PRODUCT, healthyRoutes(PRODUCT, "product", routes));
  const c = byId(res, "open-prs");
  assert.equal(c.status, "warn");
  assert.match(c.detail, /#2 Title 2 <b> : failing 1/);
  assert.match(c.detail, /#3 .*: 1 pending/);
  assert.match(c.detail, /#4 .*checks unreadable/);
  assert.doesNotMatch(c.detail, /#1 /);
  assert.equal(byId(await run(PRODUCT, healthyRoutes(PRODUCT, "product", { [listPath]: ok([prs[0]]), [crp(1)]: ok({ check_runs: allGood }) })), "open-prs").status, "pass");
  assert.equal(byId(await run(PRODUCT, healthyRoutes(PRODUCT, "product", { [listPath]: err("ratelimit", 403) })), "open-prs").status, "warn");
  const many = Array.from({ length: 20 }, (_, i) => ({ number: i + 1, title: "t", head: { sha: String(i % 9 + 1).repeat(40) } }));
  const big = await run(PRODUCT, healthyRoutes(PRODUCT, "product", { [listPath]: ok(many) }));
  assert.match(byId(big, "open-prs").detail, /^20\+ open/);
});

test("access failures: no gh, not signed in, not found, rate limit", async () => {
  const one = async (res) => (await run(PRODUCT, { [`repos/${PRODUCT}`]: res })).checks;
  const nogh = await one(err("nogh"));
  assert.equal(nogh[0].id, "gh");
  assert.equal(nogh[0].fix.command, "brew install gh");
  const noauth = await one(err("noauth", 401));
  assert.equal(noauth[0].fix.command, "gh auth login");
  const nf = await one(err("notfound", 404));
  assert.equal(nf[0].id, "access");
  assert.equal(nf[0].status, "fail");
  const rl = await one(err("ratelimit", 403, "rate limit"));
  assert.equal(rl[0].status, "warn");
  const weird = await run(PRODUCT, healthyRoutes(PRODUCT, "product", { [`repos/${PRODUCT}`]: ok({ default_branch: "bad branch;x" }) }));
  assert.equal(byId(weird, "rules-required-checks").status, "warn");
});

test("every produced check id has a catalogue entry", async () => {
  const seen = new Set();
  for (const kind of ["product", "harness"]) {
    const repo = kind === "product" ? PRODUCT : HARNESS;
    const res = await run(repo, healthyRoutes(repo, kind));
    for (const c of res.checks) seen.add(c.id);
  }
  for (const id of [...R.CHECK_IDS, ...seen]) {
    const e = catalogue[id];
    assert.ok(e, `catalogue entry for ${id}`);
    for (const k of ["title", "what", "why"]) assert.ok(typeof e[k] === "string" && e[k].length > 2, `${id}.${k}`);
    assert.ok(Array.isArray(e.steps) && e.steps.length > 0, `${id}.steps`);
    assert.equal(typeof e.settings, "string");
  }
  for (const id of Object.keys(catalogue)) assert.ok(R.CHECK_IDS.includes(id), `unknown catalogue id ${id}`);
});

test("checkAll bounds concurrency and overall counts", async () => {
  let active = 0;
  let peak = 0;
  const base = fakeGh(healthyRoutes(PRODUCT, "product"));
  const gh = async (p) => {
    active++;
    peak = Math.max(peak, active);
    await new Promise((r) => setTimeout(r, 2));
    active--;
    return base(p);
  };
  const report = await R.checkAll([PRODUCT, "example-org/other"], { gh, rules, catalogue, harness: HARNESS, concurrency: 3, now: () => new Date(0) });
  assert.ok(peak <= 3, `peak ${peak}`);
  assert.equal(report.at, "1970-01-01T00:00:00.000Z");
  assert.equal(report.repos[1].status, "fail"); // unknown repo answers 404
  assert.deepEqual(R.overall(report), { pass: 0, warn: 0, fail: 1, manual: 1, info: 0 });
  // A rejected call becomes an error result, not a crash.
  const lim = R.limited(async () => { throw new Error("boom\n"); }, 1);
  assert.equal((await lim("x")).kind, "error");
});

test("summarise ranks fail over warn over manual over pass over info", () => {
  const s = (...st) => R.summarise(st.map((status) => ({ status }))).status;
  assert.equal(s("info"), "info");
  assert.equal(s("info", "pass"), "pass");
  assert.equal(s("pass", "manual"), "manual");
  assert.equal(s("manual", "warn"), "warn");
  assert.equal(s("warn", "fail", "pass"), "fail");
});

// ---- gh runner against a fake executable ----

function fakeGhBin(script) {
  const dir = mkdtempSync(join(tmpdir(), "studio-gh-"));
  const bin = join(dir, "gh");
  writeFileSync(bin, `#!/bin/sh\n${script}\n`);
  chmodSync(bin, 0o755);
  return { bin, dir };
}

test("makeGh passes argv without a shell and classifies errors", async () => {
  const { bin, dir } = fakeGhBin(`printf '%s|' "$@" > "$0.args"
case "$4" in
  ok*) printf '{"a":1}' ;;
  empty*) ;;
  nf*) printf '{"message":"Not Found","status":"404"}'; echo "gh: Not Found (HTTP 404)" >&2; exit 1 ;;
  rl*) printf '{"message":"API rate limit exceeded"}'; echo "gh: API rate limit exceeded (HTTP 403)" >&2; exit 1 ;;
  fb*) echo "gh: Forbidden (HTTP 403)" >&2; exit 1 ;;
  au*) echo "To get started with GitHub CLI, please run:  gh auth login" >&2; exit 1 ;;
  slow*) sleep 5 ;;
  junk*) printf 'not json' ;;
  *) echo boom >&2; exit 1 ;;
esac`);
  const gh = R.makeGh({ bin, timeoutMs: 400 });
  assert.deepEqual((await gh("ok;touch pwned")).data, { a: 1 });
  assert.equal(readFileSync(`${bin}.args`, "utf8"), "api|--method|GET|ok;touch pwned|");
  assert.equal((await gh("empty")).status, 204);
  assert.equal((await gh("nf")).kind, "notfound");
  assert.equal((await gh("rl")).kind, "ratelimit");
  assert.equal((await gh("fb")).kind, "forbidden");
  assert.equal((await gh("au")).kind, "noauth");
  assert.equal((await gh("slow")).kind, "timeout");
  assert.equal((await gh("junk")).data, null);
  const other = await gh("zzz");
  assert.equal(other.kind, "error");
  assert.equal((await R.makeGh({ bin: join(dir, "missing") })("x")).kind, "nogh");
});

test("detectHarness reads env then git origin", async () => {
  assert.equal(await R.detectHarness({ STUDIO_HARNESS_REPO: "a/b" }), "a/b");
  const r = await R.detectHarness({}, "/nonexistent-dir-for-test");
  assert.equal(r, "");
  assert.match(await R.detectHarness({ STUDIO_HARNESS_REPO: "bad name" }), /^$|\//);
});

test("text rendering, cache and doctor lines", async () => {
  const res = await run(PRODUCT, healthyRoutes(PRODUCT, "product", { [`repos/${PRODUCT}/rules/branches/main`]: ok([]) }));
  const report = { at: new Date().toISOString(), repos: [res] };
  const text = R.renderText(report);
  assert.match(text, /example-org\/example-repo \(product\): FAIL/);
  assert.match(text, /exact names: quality \/ test \|/);
  assert.match(text, /NEEDS YOU/);
  const dir = mkdtempSync(join(tmpdir(), "studio-cache-"));
  const file1 = join(dir, "c.json");
  R.writeCache(file1, report);
  R.writeCache("", report);
  R.writeCache(join(dir, "no/such/dir/c.json"), report);
  assert.equal(R.readCache(file1).repos.length, 1);
  assert.equal(R.readCache(join(dir, "none")), null);
  writeFileSync(file1, "{broken");
  assert.equal(R.readCache(file1), null);
  const lines = R.doctorLines([PRODUCT, "example-org/new"], report);
  assert.match(lines[0], /^warn\texample-org\/example-repo\tfails rules; /);
  assert.match(lines[1], /^info\texample-org\/new\tnot checked yet/);
  assert.match(R.doctorLines([PRODUCT], { at: report.at, repos: [{ ...res, status: "manual" }] })[0], /^manual\t/);
  assert.match(R.doctorLines([PRODUCT], { at: report.at, repos: [{ ...res, status: "pass" }] })[0], /^pass\t/);
  assert.match(R.doctorLines([PRODUCT], null)[0], /^info\t/);
});

test("main: usage, validation, empty, json and exit codes", async () => {
  const cap = () => { const o = { out: "", err: "" }; return [o, { out: (s) => (o.out += s), err: (s) => (o.err += s) }]; };
  const env = { STUDIO_HARNESS_REPO: HARNESS };
  let [o, io] = cap();
  assert.equal(await R.main(["bogus"], env, io), 2);
  [o, io] = cap();
  assert.equal(await R.main(["check", "a/b", "c/d"], env, io), 2);
  assert.equal(await R.main(["check", "--nope"], env, io), 2);
  assert.equal(await R.main(["check", "bad name"], env, io), 2);
  assert.match(o.err, /usage|not a valid/);
  [o, io] = cap();
  assert.equal(await R.main(["check", "--json"], { STUDIO_REPOS: "" }, io), 0);
  assert.match(o.err, /no managed repositories/);
  assert.deepEqual(JSON.parse(o.out).repos, []);
  const dir = mkdtempSync(join(tmpdir(), "studio-main-"));
  const cacheFile = join(dir, "cache.json");
  const gh = fakeGh(healthyRoutes(PRODUCT, "product", { [`repos/${PRODUCT}/rules/branches/main`]: ok([]) }));
  [o, io] = cap();
  assert.equal(await R.main(["check", "--json"], { ...env, STUDIO_REPOS: `${PRODUCT},bad`, STUDIO_REPO_CACHE: cacheFile }, { ...io, gh }), 1);
  assert.match(o.err, /ignoring invalid/);
  assert.equal(JSON.parse(o.out).repos[0].repo, PRODUCT);
  assert.equal(R.readCache(cacheFile).repos.length, 1);
  [o, io] = cap();
  assert.equal(await R.main(["check", PRODUCT], { ...env, STUDIO_REPO_CACHE: join(dir, "single.json") }, { ...io, gh }), 1);
  assert.match(o.out, /FAIL/);
  assert.equal(R.readCache(join(dir, "single.json")), null); // a single-repo run does not replace the full cache
  [o, io] = cap();
  assert.equal(await R.main(["doctor-lines"], { STUDIO_REPOS: PRODUCT, STUDIO_REPO_CACHE: cacheFile }, io), 0);
  assert.match(o.out, /^warn\t/);
});
