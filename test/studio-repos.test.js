import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, writeFileSync, chmodSync, readFileSync, statSync, symlinkSync, mkdirSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as R from "../lib/repos.js";
import { LOADED_FILES } from "../lib/workflow-pins-loader.js";
import { SUITE_Q, SUITE_S, refOf, rules, catalogue, ok, err, ruleSet, fakeGh, healthyRoutes, file, callerText, LOOSE_OTHER, PINNED_OTHER, SHA_A, SHA_B, HEAD, HARNESS, PRODUCT, ACTIONS, SCANNING, runsPath, runsOf, crOf, jobsOf, treeRoutes } from "./repo-fixtures.js";

const run = (repo, routes, harness = HARNESS) => R.checkRepo(repo, { gh: fakeGh(routes), rules, catalogue, harness });
const byId = (res, id) => res.checks.find((c) => c.id === id);

test("name validation", () => {
  for (const good of ["a/b", "Org-1/repo_name.x", "example-org/example-repo"]) assert.ok(R.isValidRepo(good), good);
  for (const bad of ["", "a", "a/b/c", "a b/c", "a/b;ls", "../x", "a/..", "a/.", "a/.hidden", "a/-x", "-a/b", "a_b/c", "a.b/c", "a/b\n", "a/$(id)", "-", 5, null, "a/" + "x".repeat(101), "x".repeat(40) + "/r"]) assert.ok(!R.isValidRepo(bad), String(bad));
  for (const good of ["x".repeat(39) + "/" + "y".repeat(100), "a-b/_x", "a/b..c", "A/b.-_"]) assert.ok(R.isValidRepo(good), good);
  assert.deepEqual(R.parseRepoList("a/b,c/d,a/b,bad,;x/y,a/..,,\u0020e/f, g/h "), { repos: ["a/b", "c/d"], invalid: ["bad", ";x/y", "a/..", "", " e/f", " g/h "] });
  assert.deepEqual(R.parseRepoList(undefined), { repos: [], invalid: [] });
});

test("healthy harness repo passes every rule", async () => {
  const res = await run(HARNESS, healthyRoutes(HARNESS, "harness"));
  assert.equal(res.kind, "harness");
  assert.equal(byId(res, "rules-required-checks").status, "pass");
  assert.equal(res.counts.fail, 0);
  // the parsed scan and the lint gate agree, so nothing warns
  assert.deepEqual(res.checks.filter((c) => c.status === "warn").map((c) => c.id), []);
  assert.equal(byId(res, "workflows-other-unpinned").status, "pass");
  // Settings the account cannot read are manual, never pass.
  for (const id of ["secret-scanning", "push-protection"]) assert.equal(byId(res, id).status, "manual");
  assert.equal(res.status, "manual");
  assert.equal(byId(res, "workflows-present"), undefined);
});

test("healthy product repo passes, with current pin", async () => {
  const res = await run(PRODUCT, healthyRoutes(PRODUCT, "product"));
  assert.equal(res.kind, "product");
  for (const id of ["workflows-present", "workflows-pinned", "workflows-current", "main-runs", "coverage", "dependency-graph"]) {
    assert.equal(byId(res, id).status, "pass", id);
  }
  assert.match(byId(res, "workflows-current").detail, /is the current main/);
  // the lint gate and the YAML-parsed scan of the head agree
  assert.equal(byId(res, "workflows-other-unpinned").status, "pass");
  assert.match(byId(res, "workflows-other-unpinned").detail, /gate passed on ccccccc in the security workflow run\. A YAML-parsed scan of ccccccc read 2 files and found all 3 references pinned/);
  assert.equal(byId(res, "workflows-token-permissions").status, "pass");
  assert.match(byId(res, "access").detail, /public/);
});

test("missing and extra required checks are listed exactly", async () => {
  const have = ["quality / test", "security / codeql", "some / extra"];
  const res = await run(PRODUCT, healthyRoutes(PRODUCT, "product", { [`repos/${PRODUCT}/rules/branches/main`]: ok(ruleSet(have)) }));
  const c = byId(res, "rules-required-checks");
  assert.equal(c.status, "fail");
  assert.deepEqual(c.fix.copy, ["quality / coverage-check", "security / secret-scan", "security / dependency-review", "security / workflow-lint", "security / dependency-policy"]);
  assert.match(c.detail, /Not running on the default branch yet \(new in a later harness version\): security \/ dependency-policy: Added with the product dependency policy/);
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
  assert.equal(rules.kinds.product.requiredChecks.length, 7);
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
  const routes = healthyRoutes(PRODUCT, "product", { ...TEXT, ...listAll(wf) });
  const res = await run(PRODUCT, routes);
  // without a run, the caller text alone is never proof
  assert.equal(byId(res, "workflows-present").status, "warn");
  assert.match(byId(res, "workflows-present").detail, /Not verified by a run yet/);
  assert.equal(byId(res, "workflows-pinned").status, "warn");
  assert.equal(byId(res, "workflows-current").status, "warn");
  const other = byId(res, "workflows-other-unpinned");
  assert.equal(other.status, "fail");
  assert.match(other.detail, /found 5 unpinned or unclear references/);
  assert.match(other.detail, /\.github\/workflows\/old\.yml:5 \[unpinned\] pinned to a tag or branch/);
  assert.match(other.detail, /studio-quality\.yml:3 \[unpinned\]/);
  const none = await run(PRODUCT, healthyRoutes(PRODUCT, "product", { ...TEXT, [`repos/${PRODUCT}/contents/.github/workflows?ref=main`]: err("notfound", 404) }));
  assert.equal(byId(none, "workflows-present").status, "fail");
  assert.equal(byId(none, "workflows-pinned").status, "warn");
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
  assert.deepEqual(R.overall(report), { pass: 0, warn: 0, fail: 1, manual: 1, info: 0 }); // healthy, apart from settings only admins see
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
  // generous timeout for ordinary calls: a loaded machine can take over 400 ms to spawn a shell (the cause of a rare flake)
  const gh = R.makeGh({ bin, timeoutMs: 8000 });
  assert.deepEqual((await gh("ok;touch pwned")).data, { a: 1 });
  assert.equal(readFileSync(`${bin}.args`, "utf8"), "api|--method|GET|ok;touch pwned|");
  assert.equal((await gh("empty")).status, 204);
  assert.equal((await gh("nf")).kind, "notfound");
  assert.equal((await gh("rl")).kind, "ratelimit");
  assert.equal((await gh("fb")).kind, "forbidden");
  assert.equal((await gh("au")).kind, "noauth");
  assert.equal((await R.makeGh({ bin, timeoutMs: 300 })("slow")).kind, "timeout");
  assert.equal((await gh("junk")).data, null);
  const other = await gh("zzz");
  assert.equal(other.kind, "error");
  assert.equal((await R.makeGh({ bin: join(dir, "missing") })("x")).kind, "nogh");
  // a per-call buffer cap: an answer larger than allowed is "toolarge", not a timeout, and ok answers report their size
  assert.equal((await gh("ok")).bytes, 7);
  const big = await gh("ok", { maxBuffer: 3 });
  assert.equal(big.kind, "toolarge");
  assert.equal(big.ok, false);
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
  assert.match(lines[0], /^warn\texample-org\/example-repo\t\d+ failing, \d+ warnings?, \d+ needs? you\t\d+h ago\t\d{4}-/);
  assert.equal(lines[1], "info\texample-org/new\tnot checked yet\t\t");
  const zero = { pass: 4, warn: 0, fail: 0, manual: 0, info: 0 };
  assert.match(R.doctorLines([PRODUCT], { at: report.at, repos: [{ ...res, status: "pass", counts: zero }] })[0], /^pass\t[^\t]+\tall 4 pass\t/);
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

// The text scan only matters when GitHub's own records (runs, lint gate) do not decide: take those away.
const TEXT = { [`repos/${PRODUCT}/commits/${HEAD}/check-runs?per_page=100`]: ok(crOf({ name: "quality / coverage-check", check_suite: { id: 5001 } })), [runsPath(PRODUCT)]: ok({ workflow_runs: [] }) };
const cmpPath = (sha = SHA_A) => `repos/${HARNESS}/compare/${sha}...main`;

test("pin currency: identical passes; ahead is behind main; diverged or not on main fails", async () => {
  const cur = async (cmp) => byId(await run(PRODUCT, healthyRoutes(PRODUCT, "product", { [cmpPath()]: cmp })), "workflows-current");
  assert.equal((await cur(ok({ status: "identical", ahead_by: 0, behind_by: 0, merge_base_commit: { sha: SHA_A } }))).status, "pass");
  // no merge base reported: never a pass
  for (const status of ["identical", "ahead"]) {
    const c = await cur(ok({ status, ahead_by: 1 }));
    assert.equal(c.status, "warn", status);
    assert.match(c.detail, /did not report the merge base/);
  }
  assert.equal((await cur(ok({ status: "identical", merge_base_commit: { sha: SHA_B } }))).status, "fail");
  const behind = await cur(ok({ status: "ahead", ahead_by: 3, behind_by: 0, merge_base_commit: { sha: SHA_A } }));
  assert.equal(behind.status, "warn");
  assert.match(behind.detail, /3 commits behind main/);
  assert.equal(behind.fix.links[0].url, `https://github.com/${HARNESS}/compare/${SHA_A}...main`);
  assert.match((await cur(ok({ status: "ahead", ahead_by: 1, merge_base_commit: { sha: SHA_A } }))).detail, /1 commit behind/);
  for (const status of ["diverged", "behind"]) {
    const c = await cur(ok({ status, ahead_by: 0, behind_by: 2 }));
    assert.equal(c.status, "fail", status);
    assert.match(c.detail, /not on the main branch/);
  }
  // ahead but the merge base is another commit: not an ancestor of main
  assert.equal((await cur(ok({ status: "ahead", ahead_by: 2, merge_base_commit: { sha: SHA_B } }))).status, "fail");
  assert.equal((await cur(err("notfound", 404))).status, "fail");
  assert.equal((await cur(err("ratelimit", 403))).status, "warn");
});

test("unknown harness repo: callers are warnings, never a pass, and uses owner is never trusted", async () => {
  const calls = [];
  const res = await R.checkRepo(PRODUCT, { gh: fakeGh(healthyRoutes(PRODUCT, "product"), calls), rules, catalogue, harness: "" });
  for (const id of ["workflows-present", "workflows-pinned", "workflows-current"]) assert.equal(byId(res, id).status, "warn", id);
  assert.match(byId(res, "workflows-present").detail, /harness repository is unknown/);
  assert.ok(!calls.some((c) => c.includes("/compare/")));
});

test("harness name is compared case-insensitively and the uses owner must equal it", async () => {
  const upper = HARNESS.toUpperCase();
  const res = await run(PRODUCT, healthyRoutes(PRODUCT, "product"), upper);
  assert.equal(byId(res, "workflows-present").status, "pass");
  assert.equal((await run(upper, healthyRoutes(upper, "harness"), HARNESS)).kind, "harness");
  const alien = file("studio-quality.yml", callerText(SHA_B, "other-org/elsewhere"));
  const r2 = await run(PRODUCT, healthyRoutes(PRODUCT, "product", { ...TEXT,
    [`repos/${PRODUCT}/contents/.github/workflows?ref=main`]: ok([{ type: "file", path: alien.path }]),
    [`repos/${PRODUCT}/contents/${alien.path}?ref=main`]: ok(alien),
  }));
  assert.equal(byId(r2, "workflows-present").status, "warn"); // a mention of a shared path that is not a harness caller is unclear
  assert.equal(byId(r2, "workflows-other-unpinned").status, "warn"); // nothing unpinned, but the lint gate has not confirmed
});

test("workflow scan: unscanned files and unclassifiable lines are warnings", async () => {
  const listing = (files, extra = {}) => ({ [`repos/${PRODUCT}/contents/.github/workflows?ref=main`]: ok(files.map((f) => ({ type: "file", path: f.path, size: f.size }))), ...extra });
  const good = file("studio-quality.yml", callerText(SHA_A, HARNESS));
  const sec = file("studio-security.yml", callerText(SHA_A, HARNESS).replace("quality", "security"));
  const base = [good, sec];
  const fetchOf = (f) => ({ [`repos/${PRODUCT}/contents/${f.path}?ref=main`]: ok(f) });
  const all = Object.assign({}, ...base.map(fetchOf));
  // wrong encoding
  let r = await run(PRODUCT, healthyRoutes(PRODUCT, "product", { ...TEXT, ...listing([...base, { path: ".github/workflows/enc.yml" }]), ...all, [`repos/${PRODUCT}/contents/.github/workflows/enc.yml?ref=main`]: ok({ name: "enc.yml", encoding: "none", content: "" }) }));
  assert.equal(byId(r, "workflows-present").status, "warn");
  // fetch error
  r = await run(PRODUCT, healthyRoutes(PRODUCT, "product", { ...TEXT, ...listing([...base, { path: ".github/workflows/bad.yml" }]), ...all, [`repos/${PRODUCT}/contents/.github/workflows/bad.yml?ref=main`]: err("error", 500) }));
  assert.equal(byId(r, "workflows-present").status, "warn");
  // too large
  r = await run(PRODUCT, healthyRoutes(PRODUCT, "product", { ...TEXT, ...listing([...base, { path: ".github/workflows/big.yml", size: 5_000_000 }]), ...all }));
  assert.equal(byId(r, "workflows-present").status, "warn");
  // more than 100 files: all beyond the cap are named, and a missing caller is only a warning
  const many = Array.from({ length: 105 }, (_, i) => ({ path: `.github/workflows/w${i}.yml` }));
  const manyRoutes = {};
  for (const f of many) manyRoutes[`repos/${PRODUCT}/contents/${f.path}?ref=main`] = ok(file(f.path.split("/").pop(), PINNED_OTHER));
  r = await run(PRODUCT, healthyRoutes(PRODUCT, "product", { ...TEXT, ...listing(many), ...manyRoutes }));
  assert.equal(byId(r, "workflows-present").status, "warn"); // callers missing, but not everything was read
  // lines the parser cannot classify
  const odd = file("odd.yml", `steps:\n  - {uses: actions/checkout@v4, with: {a: 1}}\n  - "uses": actions/x@v1\n  - uses:\n      actions/y@v1\n  # uses: ignored@main\n`);
  r = await run(PRODUCT, healthyRoutes(PRODUCT, "product", { ...TEXT, ...listing([...base, odd]), ...all, ...fetchOf(odd) }));
  assert.equal(byId(r, "workflows-present").status, "warn");
  assert.equal(R.scanWorkflow("steps:\n  - uses: 'actions/a@v1'  # tag\n", "f", [], "").unpinned, 1);
});

test("composite actions are scanned too", async () => {
  const act = `runs:\n  using: composite\n  steps:\n    - uses: actions/checkout@v4\n`;
  const files = { ".github/workflows/a.yml": PINNED_OTHER, ".github/actions/setup/action.yml": act, ".github/actions/setup/readme.md": "x" };
  const c = byId(await run(PRODUCT, healthyRoutes(PRODUCT, "product", treeRoutes(PRODUCT, files))), "workflows-other-unpinned");
  assert.equal(c.status, "fail");
  assert.match(c.detail, /\.github\/actions\/setup\/action\.yml:4 \[unpinned\]/);
  // a directory listing that fails mid-scan is "could not verify", never a pass
  const tr = treeRoutes(PRODUCT, { ".github/workflows/a.yml": PINNED_OTHER, ".github/actions/setup/action.yml": act.replace("@v4", `@${SHA_A}`) });
  const setupTree = Object.keys(tr).find((k) => k.includes("/git/trees/") && tr[k].data.tree.some((e) => e.path === "action.yml"));
  const failList = await run(PRODUCT, healthyRoutes(PRODUCT, "product", { ...tr, [setupTree]: err("error", 500) }));
  assert.equal(byId(failList, "workflows-other-unpinned").status, "warn");
  assert.match(byId(failList, "workflows-other-unpinned").detail, /\.github\/actions\/setup directory cannot be read \(HTTP 500\)/);
});

test("workflow reading failures and odd entries", async () => {
  const rl = await run(PRODUCT, healthyRoutes(PRODUCT, "product", { ...TEXT, [`repos/${PRODUCT}/contents/.github/workflows?ref=main`]: err("ratelimit", 429) }));
  assert.equal(byId(rl, "workflows-present").status, "warn");
  const weird = await run(PRODUCT, healthyRoutes(PRODUCT, "product", { ...TEXT,
    [`repos/${PRODUCT}/contents/.github/workflows?ref=main`]: ok([{ type: "dir", path: ".github/workflows/x.yml" }, { type: "file", path: "../../etc/passwd.yml" }, null]),
  }));
  assert.equal(byId(weird, "workflows-present").status, "warn");
  const text = R.scanWorkflow('uses: "actions/x@' + SHA_A + '"\n  uses: docker://img@sha256:' + "0".repeat(64) + "\n", "f.yml", [], "");
  assert.equal(text.unpinned, 0);
});

test("default branch runs are those of the branch head only", async () => {
  const P = PRODUCT;
  const withRuns = (list, extra = {}) => run(P, healthyRoutes(P, "product", { [runsPath(P)]: ok(runsOf(P, list)), ...extra }));
  const failing = await withRuns([
    { name: "Tests", conclusion: "failure", html_url: `https://github.com/${P}/actions/runs/9` },
    { name: "Tests", conclusion: "success" },
    { name: "Fork", conclusion: "success", head_repository: { full_name: "someone/else" } },
    { name: "Old", conclusion: "success", head_sha: SHA_B },
    { name: "PR", conclusion: "success", event: "pull_request" },
  ]);
  const c = byId(failing, "main-runs");
  assert.equal(c.status, "fail");
  assert.match(c.detail, /Tests: failure/);
  assert.doesNotMatch(c.detail, /Old|Fork|PR:/);
  assert.equal(c.fix.links[0].url, `https://github.com/${P}/actions/runs/9`);
  assert.equal(byId(await withRuns([{ name: "T", conclusion: "cancelled", html_url: "javascript:alert(1)" }]), "main-runs").status, "warn");
  // newer commit with no completed run yet: the older commit's success is not used
  const fresh = await withRuns([], {});
  assert.equal(byId(fresh, "main-runs").status, "info");
  assert.match(byId(fresh, "main-runs").detail, /No completed push run for the default branch head cccccc/);
  assert.notEqual(byId(fresh, "main-runs").status, "pass");
  const calls = [];
  await R.checkRepo(P, { gh: fakeGh(healthyRoutes(P, "product"), calls), rules, catalogue, harness: HARNESS });
  assert.ok(calls.includes(runsPath(P)));
  assert.ok(calls.includes(`repos/${P}/commits/${HEAD}/check-runs?per_page=100`));
  assert.equal(byId(await run(P, healthyRoutes(P, "product", { [runsPath(P)]: err("ratelimit", 403) })), "main-runs").status, "warn");
  // head unreadable or malformed
  assert.equal(byId(await run(P, healthyRoutes(P, "product", { [`repos/${P}/branches/main`]: err("timeout") })), "coverage").status, "warn");
  assert.match(byId(await run(P, healthyRoutes(P, "product", { [`repos/${P}/branches/main`]: ok({ commit: { sha: "../x" } }) })), "main-runs").detail, /could not be read/);
});

test("coverage: only GitHub Actions check runs count", async () => {
  const path = `repos/${PRODUCT}/commits/${HEAD}/check-runs?per_page=100`;
  const cov = (v) => run(PRODUCT, healthyRoutes(PRODUCT, "product", { [path]: v }));
  const N = "quality / coverage-check";
  assert.equal(byId(await cov(ok(crOf({ name: N, conclusion: "failure" }))), "coverage").status, "fail");
  // a running coverage check that no run in progress owns is not trusted
  assert.equal(byId(await cov(ok(crOf({ name: N, status: "in_progress", conclusion: null, started_at: new Date().toISOString() }))), "coverage").status, "warn");
  assert.equal(byId(await cov(ok(crOf())), "coverage").status, "info");
  assert.equal(byId(await cov(ok({ total_count: 150, check_runs: [] })), "coverage").status, "warn");
  assert.equal(byId(await cov(err("timeout")), "coverage").status, "warn");
  const spoof = byId(await cov(ok(crOf({ name: N, app: { id: 999 } }))), "coverage");
  assert.equal(spoof.status, "warn");
  assert.match(spoof.detail, /not reported by GitHub Actions/);
  assert.equal(byId(await cov(ok(crOf({ name: N, app: null }))), "coverage").status, "warn");
});

test("rulesets: must be active, bypass list, integrations", async () => {
  const rs = (extra = {}) => ({ [`repos/${PRODUCT}/rulesets/1`]: ok({ name: "main rules", enforcement: "active", bypass_actors: [], ...extra }) });
  const go = (routes) => run(PRODUCT, healthyRoutes(PRODUCT, "product", routes));
  let r = await go(rs());
  assert.equal(byId(r, "ruleset-enforcement").status, "pass");
  assert.equal(byId(r, "ruleset-bypass").status, "pass");
  r = await go(rs({ enforcement: "evaluate" }));
  assert.equal(byId(r, "ruleset-enforcement").status, "fail");
  assert.match(byId(r, "ruleset-enforcement").detail, /main rules is evaluate/);
  assert.equal(byId(r, "rules-pull-request").status, "fail"); // rules of an inactive ruleset do not count
  assert.equal(byId(r, "rules-required-checks").status, "fail");
  r = await go(rs({ bypass_actors: [{ actor_type: "RepositoryRole", actor_id: 5, bypass_mode: "always" }] }));
  assert.equal(byId(r, "ruleset-bypass").status, "warn");
  assert.match(byId(r, "ruleset-bypass").detail, /RepositoryRole \(always\)/);
  r = await go(rs({ bypass_actors: undefined }));
  assert.equal(byId(r, "ruleset-bypass").status, "manual"); // GitHub hides the list from non-admins
  assert.equal(byId(r, "ruleset-enforcement").status, "pass");
  r = await go({ [`repos/${PRODUCT}/rulesets/1`]: err("forbidden", 403) });
  assert.equal(byId(r, "ruleset-enforcement").status, "manual");
  assert.equal(byId(r, "ruleset-bypass").status, "manual");
  r = await go({ [`repos/${PRODUCT}/rulesets/1`]: err("ratelimit", 403) });
  assert.equal(byId(r, "ruleset-enforcement").status, "warn");
  r = await go({ [`repos/${PRODUCT}/rules/branches/main`]: ok(ruleSet(rules.kinds.product.requiredChecks).map((x) => ({ ...x, ruleset_id: undefined }))) });
  assert.equal(byId(r, "ruleset-enforcement").status, "warn");
  // integration ids
  const req = rules.kinds.product.requiredChecks;
  r = await go({ [`repos/${PRODUCT}/rules/branches/main`]: ok(ruleSet(req, { integration: null })) });
  assert.equal(byId(r, "rules-required-checks").status, "warn");
  assert.match(byId(r, "rules-required-checks").detail, /quality \/ test \(any app\)/);
  r = await go({ [`repos/${PRODUCT}/rules/branches/main`]: ok(ruleSet(req, { integration: 999 })) });
  assert.match(byId(r, "rules-required-checks").detail, /app 999/);
  // the code scanning check CodeQL legitimately comes from its own app (57789); other names do not
  const h = rules.kinds.harness.requiredChecks;
  const hr = await run(HARNESS, healthyRoutes(HARNESS, "harness"));
  assert.equal(byId(hr, "rules-required-checks").status, "pass");
  assert.match(byId(hr, "rules-required-checks").detail, /code scanning for its own check/);
  const wrong = ruleSet(h).map((x) => (x.type === "required_status_checks" ? { ...x, parameters: { required_status_checks: h.map((context) => ({ context, integration_id: SCANNING })) } } : x));
  assert.equal(byId(await run(HARNESS, healthyRoutes(HARNESS, "harness", { [`repos/${HARNESS}/rules/branches/main`]: ok(wrong) })), "rules-required-checks").status, "warn");
  assert.equal(ACTIONS, rules.actionsIntegrationId);
});

test("rate limits: skip the rest of a run, and stop below the floor", async () => {
  const calls = [];
  const base = { ...healthyRoutes("example-org/two", "product"), ...healthyRoutes("example-org/three", "product"), ...healthyRoutes(PRODUCT, "product", { [`repos/${PRODUCT}/dependency-graph/sbom`]: err("ratelimit", 403, "API rate limit exceeded") }) };
  const gh = async (p) => { calls.push(p); return fakeGh(base)(p); };
  const report = await R.checkAll([PRODUCT, "example-org/two", "example-org/three"], { gh, rules, catalogue, harness: HARNESS, concurrency: 1 });
  const total = calls.length;
  assert.ok(report.repos.every((r) => r.status !== "pass"));
  assert.ok(report.repos[2].checks.some((c) => c.status === "warn" && /rate limit/.test(c.detail)));
  assert.equal(byId(report.repos[0], "dependency-graph").status, "warn");
  const skipped = report.repos[2].checks.find((c) => c.status === "warn");
  assert.ok(skipped);
  // a low budget stops everything before the first repository call
  const low = [];
  const lowGh = async (p) => { low.push(p); return p === "rate_limit" ? ok({ resources: { core: { remaining: 12, limit: 5000 } } }) : fakeGh(healthyRoutes(PRODUCT, "product"))(p); };
  const rep2 = await R.checkAll([PRODUCT], { gh: lowGh, rules, catalogue, harness: HARNESS });
  assert.equal(low.length, 1, "only the rate_limit call was made");
  assert.equal(rep2.repos[0].checks[0].status, "warn");
  assert.match(rep2.repos[0].checks[0].detail, /rate limit/);
  assert.ok(total > 0);
  const okGh = async (p) => (p === "rate_limit" ? ok({ resources: { core: { remaining: 4000 } } }) : fakeGh(healthyRoutes(PRODUCT, "product"))(p));
  assert.equal((await R.checkAll([PRODUCT], { gh: okGh, rules, catalogue, harness: HARNESS })).repos[0].counts.fail, 0);
});

test("clean strips C0, C1, bidi and zero-width characters", () => {
  const dirty = "a\u0000b\u0085c\u009fd\u200be\u200ff\u202eg\u2066h\u2069i\u202aj\ufeffk\nl";
  assert.equal(R.clean(dirty), "a b c d e f g h i j k l");
  assert.equal(R.clean(undefined), "");
  assert.equal(R.clean("x".repeat(500), 10).length, 10);
});

test("cache is validated, coerced and written exclusively", () => {
  const dir = mkdtempSync(join(tmpdir(), "studio-cache2-"));
  const f = join(dir, "c.json");
  writeFileSync(f, JSON.stringify({
    at: "not a date",
    repos: [
      { repo: "a/b", kind: "weird", status: "warn", counts: { pass: "3", warn: -2, fail: "x", manual: 1.9 } },
      { repo: "bad name", status: "pass" },
      { repo: "c/d", status: "evil" },
      { repo: "e/f", status: "fail" },
      null,
    ],
  }));
  const c = R.readCache(f);
  assert.equal(c.at, "");
  assert.equal(c.repos.length, 2);
  assert.deepEqual(c.repos[0], { repo: "a/b", kind: "product", status: "warn", counts: { pass: 3, warn: 0, fail: 0, manual: 1, info: 0, confirmed: 0 } });
  assert.deepEqual(c.repos[1].counts, { pass: 0, warn: 0, fail: 0, manual: 0, info: 0, confirmed: 0 });
  assert.equal(R.doctorLines(["a/b"], c)[0], "warn\ta/b\t1 needs you\tat an unknown time\t");
  writeFileSync(f, JSON.stringify({ at: "2026-01-01T00:00:00Z", repos: "x" }));
  assert.equal(R.readCache(f), null);
  // written file is slim and mode 0600; never overwrites a planted temp file (exclusive create)
  const report = { at: "2026-01-01T00:00:00.000Z", repos: [{ repo: "a/b", kind: "product", status: "pass", counts: { pass: 1 }, checks: [{ detail: "secret" }] }] };
  R.writeCache(f, report);
  const text = readFileSync(f, "utf8");
  assert.doesNotMatch(text, /secret|checks/);
  assert.equal(statSync(f).mode & 0o777, 0o600);
});

test("main refuses more than 20 repositories", async () => {
  const list = Array.from({ length: 21 }, (_, i) => `example-org/r${i}`).join(",");
  let e = "";
  assert.equal(await R.main(["check"], { STUDIO_REPOS: list }, { out() {}, err: (s) => (e += s) }), 2);
  assert.match(e, /limit is 20/);
});

const wfRoutes = (extra) => healthyRoutes(PRODUCT, "product", extra);
const base2 = [file("studio-quality.yml", callerText(SHA_A, HARNESS)), file("studio-security.yml", callerText(SHA_A, HARNESS).replace("quality", "security"))];
// The same files through the contents API (shared-workflow text) and the git data API (parsed pin scan).
const listAll = (files) => ({
  [`repos/${PRODUCT}/contents/.github/workflows?ref=main`]: ok(files.map((f) => ({ type: "file", path: f.path }))),
  ...Object.fromEntries(files.map((f) => [`repos/${PRODUCT}/contents/${f.path}?ref=main`, ok(f)])),
  ...treeRoutes(PRODUCT, Object.fromEntries(files.map((f) => [f.path, Buffer.from(f.content, "base64")]))),
});

test("scanner: line endings, case, escapes and explicit keys are never clean", () => {
  const sc = (t) => R.scanWorkflow(t, "workflows/x.yml", [], "");
  for (const nl of ["\r\n", "\r", "\u0085", "\u2028", "\u2029"]) {
    assert.equal(sc(`a: 1${nl}  - uses: actions/x@v1`).unpinned, 1, JSON.stringify(nl));
  }
  // keys in any case, and whitespace before the colon, are classified (and judged) like a plain uses key
  for (const k of ["USES", "Uses", "uses ", "uses  "]) assert.deepEqual([sc(`  - ${k}: actions/x@v1`).unpinned, sc(`  - ${k}: actions/x@v1`).unclear], [1, 0], k);
  assert.deepEqual([sc("  - Uses : actions/x@" + SHA_A).unpinned, sc("  - Uses : actions/x@" + SHA_A).unclear], [0, 0]);
  assert.equal(sc('  - "us\\u0065s": actions/x@v1').unclear, 1);
  assert.equal(sc("  - 'uses\\x': a").unclear, 1);
  assert.equal(sc("  ? uses\n  : actions/x@v1").unclear, 1);
  assert.equal(sc("  - uses: actions/x@v1 # c").unpinned, 1);
  assert.deepEqual([sc("  - uses: actions/x@" + SHA_A).unpinned, sc("  - uses: actions/x@" + SHA_A).unclear], [0, 0]);
});

test("shared references count only as job-level uses in workflow files", () => {
  const text = callerText(SHA_A, HARNESS);
  const wf = R.scanWorkflow(text, "workflows/a.yml", rules.sharedWorkflowFiles, HARNESS);
  assert.equal(wf.shared.length, 2);
  const act = R.scanWorkflow(text, "actions/setup/action.yml", rules.sharedWorkflowFiles, HARNESS);
  assert.equal(act.shared.length, 0);
  const step = R.scanWorkflow(`jobs:\n  a:\n    steps:\n      - uses: ${HARNESS}/.github/workflows/reusable-quality.yml@${SHA_A}\n`, "workflows/a.yml", rules.sharedWorkflowFiles, HARNESS);
  assert.equal(step.shared.length, 0);
});

test("a composite action that mentions the reusable workflows is not a caller", async () => {
  const act = file("action.yml", callerText(SHA_A, HARNESS));
  const routes = wfRoutes({ ...TEXT,
    [`repos/${PRODUCT}/contents/.github/workflows?ref=main`]: ok([{ type: "file", path: ".github/workflows/other.yml" }]),
    [`repos/${PRODUCT}/contents/.github/workflows/other.yml?ref=main`]: ok(file("other.yml", PINNED_OTHER)),
    [`repos/${PRODUCT}/contents/.github/actions?ref=main`]: ok([{ type: "dir", path: ".github/actions/setup" }]),
    [`repos/${PRODUCT}/contents/.github/actions/setup?ref=main`]: ok([{ type: "file", path: ".github/actions/setup/action.yml" }]),
    [`repos/${PRODUCT}/contents/.github/actions/setup/action.yml?ref=main`]: ok(act),
  });
  const res = await run(PRODUCT, routes);
  assert.equal(byId(res, "workflows-present").status, "warn"); // never proven by text, and the mention is unclear
  assert.notEqual(byId(res, "workflows-present").status, "pass");
});

test("shared-workflow text hints: deep or odd action directories and local references never break the run proof", async () => {
  const chain = {};
  let path = ".github/actions/a";
  chain[`repos/${PRODUCT}/contents/.github/actions?ref=main`] = ok([{ type: "dir", path }, { type: "file", path: ".github/actions/action.yml" }]);
  for (let i = 0; i < 6; i++) {
    const next = `${path}/d${i}`;
    chain[`repos/${PRODUCT}/contents/${path}?ref=main`] = ok([{ type: "dir", path: next }]);
    path = next;
  }
  const r = await run(PRODUCT, wfRoutes(chain));
  assert.equal(byId(r, "workflows-present").status, "pass");
  assert.deepEqual(R.scanWorkflow("steps:\n  - uses: ./tools/x\n", "workflows/a.yml", [], "").locals, ["./tools/x"]);
});

test("clean strips the extra invisible characters", () => {
  assert.equal(R.clean("a\u2028b\u2029c\u00add\u061ce\u180ef\u2060g\u2064h"), "a b c d e f g h");
});

test("no completed run on the head: warn when old, info when recent", async () => {
  const P = PRODUCT;
  const go = (date, now) => R.checkRepo(P, { gh: fakeGh(wfRoutes({ [runsPath(P)]: ok({ workflow_runs: [] }), [`repos/${P}/branches/main`]: ok({ commit: { sha: HEAD, commit: { committer: { date } } } }) })), rules, catalogue, harness: HARNESS, now });
  const t0 = Date.parse("2026-01-01T12:00:00Z");
  assert.equal(byId(await go("2026-01-01T11:45:00Z", () => t0), "main-runs").status, "info");
  const old = byId(await go("2026-01-01T11:00:00Z", () => t0), "main-runs");
  assert.equal(old.status, "warn");
  assert.match(old.detail, /more than 30 minutes old/);
  assert.equal(byId(await go("garbage", () => t0), "main-runs").status, "warn");
});

test("auto-delete-branches reads delete_branch_on_merge", async () => {
  const go = (v) => run(PRODUCT, wfRoutes({ [`repos/${PRODUCT}`]: ok({ default_branch: "main", visibility: "public", delete_branch_on_merge: v }) }));
  assert.equal(byId(await go(true), "auto-delete-branches").status, "pass");
  const off = byId(await go(false), "auto-delete-branches");
  assert.equal(off.status, "warn");
  assert.equal(off.fix.url, `https://github.com/${PRODUCT}/settings`);
  assert.ok(off.fix.steps.length >= 2);
  assert.equal(byId(await go(undefined), "auto-delete-branches").status, "manual");
});

test("main sets the exit code and never calls process.exit", () => {
  const src = readFileSync(fileURLToPath(new URL("../lib/repos.js", import.meta.url)), "utf8");
  assert.doesNotMatch(src, /process\.exit\(/);
  assert.match(src, /process\.exitCode = code/);
});

const runDetail = (repo, id, suite, refs) => ({ [`repos/${repo}/actions/runs/${id}`]: ok({ id, check_suite_id: suite, referenced_workflows: refs }) });
const crPath = (repo, sha = HEAD) => `repos/${repo}/commits/${sha}/check-runs?per_page=100`;
const goP = (extra) => run(PRODUCT, healthyRoutes(PRODUCT, "product", extra));
const goPAt = (extra, at) => R.checkRepo(PRODUCT, { gh: fakeGh(healthyRoutes(PRODUCT, "product", extra)), rules, catalogue, harness: HARNESS, now: () => at });

test("shared workflows are proven by completed runs, not by file text", async () => {
  let r = await goP({});
  assert.equal(byId(r, "workflows-present").status, "pass");
  assert.match(byId(r, "workflows-present").detail, /A run that references the shared workflow produced these checks on the default branch head cccccc/);
  assert.equal(byId(r, "workflows-pinned").status, "pass");
  assert.equal(byId(r, "workflows-current").status, "pass");
  // owner/repo is compared case-insensitively
  r = await goP({ ...runDetail(PRODUCT, 100, SUITE_Q, [{ path: `${HARNESS.toUpperCase()}/.github/workflows/reusable-quality.yml@${SHA_A}`, sha: SHA_A }]) });
  assert.equal(byId(r, "workflows-present").status, "pass");
  // a run that does not reference one of the shared workflows
  r = await goP({ ...runDetail(PRODUCT, 101, SUITE_S, []) });
  assert.equal(byId(r, "workflows-present").status, "warn");
  assert.match(byId(r, "workflows-present").detail, /do not reference: reusable-security\.yml/);
  assert.equal(byId(r, "workflows-pinned").status, "warn");
  // another repository's reusable workflow does not count
  r = await goP({ ...runDetail(PRODUCT, 100, SUITE_Q, [{ path: `other-org/elsewhere/.github/workflows/reusable-quality.yml@${SHA_A}`, sha: SHA_A }]) });
  assert.equal(byId(r, "workflows-present").status, "warn");
  // check runs that do not come from those runs
  r = await goP({ [crPath(PRODUCT)]: ok(crOf({ name: "quality / coverage-check", check_suite: { id: SUITE_Q } }, { name: "quality / test", check_suite: { id: 999 } }, { name: "security / workflow-lint", check_suite: { id: SUITE_S } })) });
  assert.equal(byId(r, "workflows-present").status, "warn");
  assert.match(byId(r, "workflows-present").detail, /could not be tied to them: quality \/ test \(no check from that run\)/);
  r = await goP({ [crPath(PRODUCT)]: ok(crOf({ name: "quality / test", check_suite: { id: SUITE_Q }, app: { id: 999 } }, { name: "security / workflow-lint", check_suite: { id: SUITE_S } }, { name: "quality / coverage-check", check_suite: { id: SUITE_Q } })) });
  assert.match(byId(r, "workflows-present").detail, /quality \/ test/);
});

test("pinned means GitHub resolved a 40-hex SHA that the caller named", async () => {
  for (const w of [
    { path: `${HARNESS}/.github/workflows/reusable-quality.yml@main`, sha: SHA_A, ref: "refs/heads/main" },
    { path: `${HARNESS}/.github/workflows/reusable-quality.yml@v1`, sha: SHA_A },
    { path: `${HARNESS}/.github/workflows/reusable-quality.yml@${SHA_A}`, sha: SHA_A, ref: "refs/pull/1/merge" },
    { path: `${HARNESS}/.github/workflows/reusable-quality.yml@${SHA_A}`, sha: "short" },
  ]) {
    const r = await goP({ ...runDetail(PRODUCT, 100, SUITE_Q, [w]) });
    assert.equal(byId(r, "workflows-pinned").status, "fail", JSON.stringify(w));
  }
  const r = await goP({ ...runDetail(PRODUCT, 100, SUITE_Q, [{ ...refOf("reusable-quality.yml", SHA_B), path: `${HARNESS}/.github/workflows/reusable-quality.yml@${SHA_B}` }]), [cmpPath(SHA_B)]: ok({ status: "diverged", merge_base_commit: { sha: SHA_A } }) });
  assert.equal(byId(r, "workflows-pinned").status, "pass");
  assert.equal(byId(r, "workflows-current").status, "fail"); // the resolved sha feeds the compare
});

test("no completed run on the head: the latest completed push run is used and reported as such", async () => {
  const OLD = "e".repeat(40);
  const listPath = `repos/${PRODUCT}/actions/runs?branch=main&event=push&status=completed&per_page=30`;
  const r = await goP({
    [runsPath(PRODUCT)]: ok({ workflow_runs: [] }),
    [listPath]: ok(runsOf(PRODUCT, [{ head_sha: OLD, name: "Studio quality" }, { head_sha: OLD, name: "Studio security" }, { head_sha: "f".repeat(40), name: "older" }])),
    [crPath(PRODUCT, OLD)]: ok(crOf({ name: "quality / test", check_suite: { id: SUITE_Q } }, { name: "security / workflow-lint", check_suite: { id: SUITE_S } })),
  });
  // evidence from an older commit never passes: capped at warn
  for (const id of ["workflows-present", "workflows-pinned", "workflows-current"]) assert.equal(byId(r, id).status, "warn", id);
  assert.match(byId(r, "workflows-present").detail, /Last verified on eeeeeee, head ccccccc not verified by a run/);
  assert.equal(byId(r, "main-runs").status, "info");
  // nothing completed anywhere: not verified, never a pass
  const none = await goP({ [runsPath(PRODUCT)]: ok({ workflow_runs: [] }), [listPath]: ok({ workflow_runs: [] }) });
  assert.equal(byId(none, "workflows-present").status, "warn");
  const unread = await goP({ [runsPath(PRODUCT)]: ok({ workflow_runs: [] }), [listPath]: err("ratelimit", 403) });
  assert.match(byId(unread, "workflows-present").detail, /could not be read/);
});

test("the lint gate decides whether other actions are pinned", async () => {
  const lint = (extra) => ({ [crPath(PRODUCT)]: ok(crOf({ name: "quality / test", check_suite: { id: SUITE_Q } }, { name: "security / workflow-lint", check_suite: { id: SUITE_S }, ...extra })) });
  let r = await goP(lint({}));
  assert.equal(byId(r, "workflows-other-unpinned").status, "pass");
  r = await goP(lint({ conclusion: "failure" }));
  assert.equal(byId(r, "workflows-other-unpinned").status, "fail");
  r = await goP(lint({ conclusion: "cancelled" }));
  assert.equal(byId(r, "workflows-other-unpinned").status, "fail");
  r = await goP(lint({ app: { id: 999 } }));
  assert.equal(byId(r, "workflows-other-unpinned").status, "warn"); // not from GitHub Actions: fall back to the text scan
  // a gate still in progress does not change the passing scan of the head; it is only mentioned
  const T = Date.parse("2026-06-01T12:00:00Z");
  const secRun = (extra = {}) => ({ [runsPath(PRODUCT)]: ok(runsOf(PRODUCT, [{ name: "Tests", conclusion: "success", check_suite_id: SUITE_Q }, { name: "Security", status: "in_progress", conclusion: null, check_suite_id: SUITE_S, created_at: new Date(T - 5 * 60_000).toISOString(), path: ".github/workflows/security.yml", ...extra }])) });
  const going = (mins, over = {}) => ({ ...secRun(), ...lint({ status: "in_progress", conclusion: null, started_at: new Date(T - mins * 60_000).toISOString(), ...over }) });
  r = await goPAt(going(5), T);
  assert.equal(byId(r, "workflows-other-unpinned").status, "pass");
  assert.match(byId(r, "workflows-other-unpinned").detail, /still running/);
  // stuck for more than 60 minutes: warn
  r = await goPAt(going(61), T);
  assert.equal(byId(r, "workflows-other-unpinned").status, "warn");
  assert.match(byId(r, "workflows-other-unpinned").detail, /more than 60 minutes/);
  r = await goPAt(going(59), T);
  assert.equal(byId(r, "workflows-other-unpinned").status, "pass");
  // provenance comes first: a running check from a suite no run in progress owns, from a run that does not call the
  // shared security workflow, or from another app is not trusted
  r = await goPAt(going(5, { check_suite: { id: 7777 } }), T);
  assert.equal(byId(r, "workflows-other-unpinned").status, "warn");
  assert.match(byId(r, "workflows-other-unpinned").detail, /did not come from a run in progress/);
  r = await goPAt({ ...going(5), [`repos/${PRODUCT}/actions/runs/101`]: ok({ id: 101, check_suite_id: SUITE_S, referenced_workflows: [{ path: "other-org/elsewhere/.github/workflows/reusable-security.yml@" + SHA_A, sha: SHA_A }] }) }, T);
  assert.equal(byId(r, "workflows-other-unpinned").status, "warn");
  assert.match(byId(r, "workflows-other-unpinned").detail, /could not be tied to the security workflow run/);
  r = await goPAt(going(5, { app: { id: 999 } }), T);
  assert.equal(byId(r, "workflows-other-unpinned").status, "warn");
  // a queued gate has no started_at: its age comes from its run; with no age at all it is not called stuck
  r = await goPAt({ ...secRun({ created_at: new Date(T - 61 * 60_000).toISOString() }), ...lint({ status: "queued", conclusion: null }) }, T);
  assert.match(byId(r, "workflows-other-unpinned").detail, /more than 60 minutes/);
  r = await goPAt({ ...secRun({ created_at: undefined }), ...lint({ status: "queued", conclusion: null }) }, T);
  assert.equal(byId(r, "workflows-other-unpinned").status, "pass");
  // a completed gate that fails still fails
  r = await goPAt(lint({ conclusion: "failure", started_at: new Date(T - 5 * 60_000).toISOString() }), T);
  assert.equal(byId(r, "workflows-other-unpinned").status, "fail");
  // scan findings stay a failure when the gate has not run
  const bad = file("old.yml", LOOSE_OTHER);
  r = await goP({ ...TEXT, ...listAll([...base2, bad]) });
  assert.equal(byId(r, "workflows-other-unpinned").status, "fail");
  // harness uses its own check name
  const h = await run(HARNESS, healthyRoutes(HARNESS, "harness"));
  assert.match(byId(h, "workflows-other-unpinned").detail, /workflow-lint gate/);
  assert.equal(byId(h, "workflows-other-unpinned").status, "pass");
  // the cap is one rule: with pinningVerifiable false the best result is a warning, and findings still fail
  const capped = await R.checkRepo(HARNESS, { gh: fakeGh(healthyRoutes(HARNESS, "harness")), rules: { ...rules, pinningVerifiable: false }, catalogue, harness: HARNESS });
  assert.equal(byId(capped, "workflows-other-unpinned").status, "warn");
  assert.match(byId(capped, "workflows-other-unpinned").detail, /capped at a warning by pinningVerifiable/);
  const cappedBad = await R.checkRepo(PRODUCT, { gh: fakeGh(healthyRoutes(PRODUCT, "product", listAll([...base2, bad]))), rules: { ...rules, pinningVerifiable: false }, catalogue, harness: HARNESS });
  assert.equal(byId(cappedBad, "workflows-other-unpinned").status, "fail");
});

test("runs are evaluated per workflow id, so a same-named failing run cannot be hidden", async () => {
  const r = await goP({ [runsPath(PRODUCT)]: ok(runsOf(PRODUCT, [{ name: "CI", workflow_id: 1, id: 100, conclusion: "success" }, { name: "CI", workflow_id: 2, id: 101, conclusion: "failure" }])) });
  assert.equal(byId(r, "main-runs").status, "fail");
  assert.match(byId(r, "main-runs").detail, /CI: success, CI: failure/);
});

test("rules from a ruleset whose enforcement could not be read never count toward a pass", async () => {
  const unread = await goP({ [`repos/${PRODUCT}/rulesets/1`]: err("forbidden", 403) });
  for (const id of ["rules-pull-request", "rules-required-checks", "rules-thread-resolution", "rules-no-force-push", "rules-no-deletion"]) {
    assert.equal(byId(unread, id).status, "manual", id);
  }
  assert.match(byId(unread, "rules-required-checks").detail, /enforcement is not verified/);
  // two rulesets: one readable and active, one unreadable: the readable rules still pass, the rest are not verified
  const mixed = [...ruleSet(rules.kinds.product.requiredChecks, { id: 1, nff: false, del: false }), { ruleset_id: 2, type: "non_fast_forward" }, { ruleset_id: 2, type: "deletion" }];
  const r = await goP({ [`repos/${PRODUCT}/rules/branches/main`]: ok(mixed), [`repos/${PRODUCT}/rulesets/2`]: err("error", 500) });
  assert.equal(byId(r, "rules-pull-request").status, "pass");
  assert.equal(byId(r, "rules-no-force-push").status, "manual");
  assert.equal(byId(r, "rules-no-deletion").status, "manual");
  // a rule with no ruleset id cannot be verified either
  const noId = await goP({ [`repos/${PRODUCT}/rules/branches/main`]: ok(ruleSet(rules.kinds.product.requiredChecks).map((x) => ({ ...x, ruleset_id: undefined }))) });
  assert.equal(byId(noId, "rules-pull-request").status, "manual");
});

test("any active pull request rule that requires thread resolution satisfies it", async () => {
  const req = rules.kinds.product.requiredChecks;
  const two = [...ruleSet(req, { id: 1, threads: false }), { ruleset_id: 2, type: "pull_request", parameters: { required_review_thread_resolution: true } }];
  const r = await goP({ [`repos/${PRODUCT}/rules/branches/main`]: ok(two), [`repos/${PRODUCT}/rulesets/2`]: ok({ name: "second", enforcement: "active", bypass_actors: [] }) });
  assert.equal(byId(r, "rules-thread-resolution").status, "pass");
  const inactive = await goP({ [`repos/${PRODUCT}/rules/branches/main`]: ok(two), [`repos/${PRODUCT}/rulesets/2`]: ok({ name: "second", enforcement: "evaluate" }) });
  assert.equal(byId(inactive, "rules-thread-resolution").status, "fail");
});

test("any valid branch name is URL-encoded and never skips the other checks", async () => {
  const calls = [];
  const name = "release+x/1.0";
  const routes = {};
  const base = healthyRoutes(PRODUCT, "product");
  for (const [k, v] of Object.entries(base)) routes[k.replaceAll("main", name === "" ? "main" : encodeURIComponent(name)).replace(`ref=${encodeURIComponent(name)}`, `ref=${encodeURIComponent(name)}`)] = v;
  routes[`repos/${PRODUCT}`] = ok({ default_branch: name, visibility: "public", delete_branch_on_merge: true });
  const res = await R.checkRepo(PRODUCT, { gh: fakeGh(routes, calls), rules, catalogue, harness: HARNESS });
  assert.ok(calls.some((c) => c.includes("rules/branches/release%2Bx%2F1.0")), calls.join("\n"));
  assert.ok(calls.some((c) => c.includes("dependency-graph/sbom")));
  assert.ok(res.checks.length > 12);
  const odd = await R.checkRepo(PRODUCT, { gh: fakeGh({ [`repos/${PRODUCT}`]: ok({ default_branch: "bad\nname", visibility: "public" }) }), rules, catalogue, harness: HARNESS });
  assert.ok(odd.checks.some((c) => /control characters/.test(c.detail)));
  assert.ok(odd.checks.length > 3, "other checks still run");
  const missing = await R.checkRepo(PRODUCT, { gh: fakeGh({ [`repos/${PRODUCT}`]: ok({ visibility: "public" }) }), rules, catalogue, harness: HARNESS });
  assert.match(missing.checks[1].detail, /did not report a default branch/);
});

test("scanner: hiding cases and fake callers are unclear, block scalars are skipped", () => {
  const sc = (t, f = "workflows/x.yml") => R.scanWorkflow(t, f, rules.sharedWorkflowFiles, HARNESS);
  // hiding cases
  assert.equal(sc("jobs:\n  a:\n    ? uses\n    : actions/x@v1\n").unclear, 1);
  assert.equal(sc("base: &b\n  steps: []\n*b : x\n").unclear, 1);
  assert.equal(sc("jobs: {a: {steps: [{uses: actions/x@v1}]}}\n").unclear, 1);
  assert.equal(sc("steps:\n  - run: |\n      echo hi\n      uses: actions/x@v1\n").unpinned, 0, "block scalar content is not a uses line");
  assert.equal(sc("steps:\n  - run: |\n      echo hi\n    uses: actions/x@v1\n").unpinned, 1, "dedent ends the block");
  // fake callers: a shared-workflow path that is not a job-level uses
  assert.equal(sc(`steps:\n  - run: echo ${HARNESS}/.github/workflows/reusable-quality.yml@${SHA_A}\n`).unclear, 1);
  assert.equal(sc(`name: ${HARNESS}/.github/workflows/reusable-security.yml@${SHA_A}\n`).shared.length, 0);
  assert.equal(sc(`name: ${HARNESS}/.github/workflows/reusable-security.yml@${SHA_A}\n`).unclear, 1);
  assert.equal(sc(`jobs:\n  a:\n    uses: ${HARNESS}/.github/workflows/reusable-quality.yml@${SHA_A}\n`).unclear, 0);
});

// ---- round 4: a pass needs every available signal to agree ----

const OTHER = byId;
const LOOSE_ALIAS = "k: &u uses\njobs:\n  a:\n    steps:\n      - *u : actions/checkout@v4\n";

test("fallback to an older run never passes: head with no runs and the caller deleted", async () => {
  const OLD = "d".repeat(40);
  const r = await goP({
    [runsPath(PRODUCT)]: ok({ workflow_runs: [] }),
    [`repos/${PRODUCT}/contents/.github/workflows?ref=main`]: err("notfound", 404),
    [`repos/${PRODUCT}/actions/runs?branch=main&event=push&status=completed&per_page=30`]: ok({ workflow_runs: [
      { id: 100, workflow_id: 10, event: "push", head_sha: OLD, head_repository: { full_name: PRODUCT } },
      { id: 101, workflow_id: 11, event: "push", head_sha: OLD, head_repository: { full_name: PRODUCT } }] }),
    [crPath(PRODUCT, OLD)]: ok(crOf({ name: "quality / test", check_suite: { id: SUITE_Q } }, { name: "security / workflow-lint", check_suite: { id: SUITE_S } })),
  });
  for (const id of ["workflows-present", "workflows-pinned", "workflows-current"]) {
    assert.equal(OTHER(r, id).status, "warn", id);
    assert.match(OTHER(r, id).detail, /Last verified on ddddddd, head ccccccc not verified by a run/);
  }
  assert.notEqual(OTHER(r, "workflows-other-unpinned").status, "pass");
});

test("lint provenance: a decoy success next to a real failure fails; running warns; foreign suite warns", async () => {
  const mkRuns = (...extra) => ({ [crPath(PRODUCT)]: ok(crOf({ name: "quality / test", check_suite: { id: SUITE_Q } }, { name: "security / workflow-lint", check_suite: { id: SUITE_S } }, ...extra)) });
  let r = await goP(mkRuns({ name: "security / workflow-lint", check_suite: { id: SUITE_S }, conclusion: "failure", id: 777 }));
  assert.equal(OTHER(r, "workflows-other-unpinned").status, "fail");
  r = await goP(mkRuns({ name: "security / workflow-lint", check_suite: { id: 6000 }, status: "in_progress", conclusion: null, id: 778 }));
  assert.equal(OTHER(r, "workflows-other-unpinned").status, "warn");
  // the only success comes from some other suite
  r = await goP({ [crPath(PRODUCT)]: ok(crOf({ name: "quality / test", check_suite: { id: SUITE_Q } }, { name: "security / workflow-lint", check_suite: { id: 6000 } })) });
  assert.equal(OTHER(r, "workflows-other-unpinned").status, "warn");
  assert.match(OTHER(r, "workflows-other-unpinned").detail, /did not come from the security workflow run/);
  // harness: identified by workflow path, so a differently named run in another suite does not count
  const h = await run(HARNESS, healthyRoutes(HARNESS, "harness", { [crPath(HARNESS)]: ok(crOf({ name: "coverage-check" }, { name: "workflow-lint", check_suite: { id: 6000 } })) }));
  assert.equal(OTHER(h, "workflows-other-unpinned").status, "warn");
  const h2 = await run(HARNESS, healthyRoutes(HARNESS, "harness", { [runsPath(HARNESS)]: ok(runsOf(HARNESS, [{ name: "Security", path: ".github/workflows/other.yml", check_suite_id: SUITE_S }])) }));
  assert.equal(OTHER(h2, "workflows-other-unpinned").status, "warn");
});

test("a passing lint gate does not short-circuit the text scan", async () => {
  const withFile = (name, text) => listAll([...base2, file(name, text)]);
  const files = (name, text) => ({ ...healthyRoutes(PRODUCT, "product"), ...listAll([file("studio-quality.yml", callerText(SHA_A, HARNESS)), file(name, text)]) });
  let r = await run(PRODUCT, files("x.yml", LOOSE_OTHER));
  assert.equal(OTHER(r, "workflows-other-unpinned").status, "fail");
  assert.match(OTHER(r, "workflows-other-unpinned").detail, /found 3 unpinned or unclear references/);
  // the parser resolves the alias key to `uses`, so the hidden tag is found
  r = await run(PRODUCT, files("x.yml", LOOSE_ALIAS));
  assert.equal(OTHER(r, "workflows-other-unpinned").status, "fail");
  assert.match(OTHER(r, "workflows-other-unpinned").detail, /x\.yml:5 \[unpinned\]/);
  // a composite action under .github/actions is scanned too
  const composite = { ...healthyRoutes(PRODUCT, "product"), ...listAll([file("studio-quality.yml", callerText(SHA_A, HARNESS)), file("o.yml", PINNED_OTHER), { ...file("action.yml", LOOSE_OTHER), name: "actions/x/action.yml", path: ".github/actions/x/action.yml" }]) };
  r = await run(PRODUCT, composite);
  assert.equal(OTHER(r, "workflows-other-unpinned").status, "fail");
  assert.ok(withFile);
});

test("matched checks must be one completed successful job of the referencing run", async () => {
  const jobs101 = (list) => ({ [`repos/${PRODUCT}/actions/runs/101/jobs?per_page=100`]: ok(jobsOf(...list)) });
  // two jobs share the required name
  let r = await goP(jobs101([{ name: "security / workflow-lint", id: 9002 }, { name: "security / workflow-lint", id: 4242 }]));
  assert.equal(OTHER(r, "workflows-present").status, "warn");
  assert.match(OTHER(r, "workflows-present").detail, /2 jobs in the run have that name/);
  // the job is not the check run
  r = await goP(jobs101([{ name: "security / workflow-lint", id: 1 }]));
  assert.match(OTHER(r, "workflows-present").detail, /not that job/);
  // the job did not succeed
  r = await goP(jobs101([{ name: "security / workflow-lint", id: 9002, conclusion: "skipped" }]));
  assert.equal(OTHER(r, "workflows-present").status, "warn");
  // jobs unreadable or truncated
  r = await goP({ [`repos/${PRODUCT}/actions/runs/101/jobs?per_page=100`]: err("error", 500) });
  assert.match(OTHER(r, "workflows-present").detail, /jobs could not be read/);
  r = await goP({ [`repos/${PRODUCT}/actions/runs/101/jobs?per_page=100`]: ok({ total_count: 150, jobs: [{ id: 9002, name: "security / workflow-lint", status: "completed", conclusion: "success" }] }) });
  assert.match(OTHER(r, "workflows-present").detail, /more jobs than one page/);
  // a plain job without the caller / job name form
  r = await goP({ ...jobs101([{ name: "lint", id: 9002 }]), [crPath(PRODUCT)]: ok(crOf({ name: "quality / test", check_suite: { id: SUITE_Q } }, { name: "security / workflow-lint", check_suite: { id: SUITE_S } })) });
  assert.equal(OTHER(r, "workflows-present").status, "warn");
  // a check that is not success
  r = await goP({ [crPath(PRODUCT)]: ok(crOf({ name: "quality / test", check_suite: { id: SUITE_Q }, conclusion: "failure" }, { name: "security / workflow-lint", check_suite: { id: SUITE_S } })) });
  assert.equal(OTHER(r, "workflows-present").status, "warn");
  assert.match(OTHER(r, "workflows-present").detail, /quality \/ test \(it is failure\)/);
  r = await goP({ [crPath(PRODUCT)]: ok(crOf({ name: "quality / test", check_suite: { id: SUITE_Q }, status: "in_progress", conclusion: null }, { name: "security / workflow-lint", check_suite: { id: SUITE_S } })) });
  assert.match(OTHER(r, "workflows-present").detail, /not completed/);
  r = await goP({ [crPath(PRODUCT)]: ok(crOf({ name: "quality / test", check_suite: { id: SUITE_Q } }, { name: "quality / test", check_suite: { id: SUITE_Q } }, { name: "security / workflow-lint", check_suite: { id: SUITE_S } })) });
  assert.match(OTHER(r, "workflows-present").detail, /more than one check run/);
});

test("workflows-current is always reported", async () => {
  const unpinned = { ...runDetail(PRODUCT, 100, SUITE_Q, [{ path: `${HARNESS}/.github/workflows/reusable-quality.yml@main`, sha: SHA_A, ref: "refs/heads/main" }]), ...runDetail(PRODUCT, 101, SUITE_S, [{ path: `${HARNESS}/.github/workflows/reusable-security.yml@main`, sha: SHA_A, ref: "refs/heads/main" }]) };
  const r = await goP(unpinned);
  assert.equal(OTHER(r, "workflows-current").status, "warn");
  assert.match(OTHER(r, "workflows-current").detail, /could not be verified/);
  const none = await goP({ ...runDetail(PRODUCT, 100, SUITE_Q, []), ...runDetail(PRODUCT, 101, SUITE_S, []) });
  assert.ok(OTHER(none, "workflows-current"));
});

test("the harness may name its own shared workflow paths (a paths filter) without that being unclear", () => {
  const text = "on:\n  pull_request:\n    paths:\n      - .github/workflows/reusable-*.yml\n";
  assert.equal(R.scanWorkflow(text, "workflows/selftest.yml", rules.sharedWorkflowFiles, HARNESS).unclear, 1);
  assert.equal(R.scanWorkflow(text, "workflows/selftest.yml", rules.sharedWorkflowFiles, HARNESS, true).unclear, 0);
});

// ---- round 5: no text scan proves pinning; every reference, pending run and truncation counts ----

const goH = (extra) => run(HARNESS, healthyRoutes(HARNESS, "harness", extra));

test("a second, unpinned caller of a shared workflow makes workflows-pinned fail and currency uses every sha", async () => {
  const r = await goP({
    [runsPath(PRODUCT)]: ok(runsOf(PRODUCT, [
      { name: "Tests", path: ".github/workflows/studio-quality.yml", check_suite_id: SUITE_Q },
      { name: "Security", path: ".github/workflows/security.yml", check_suite_id: SUITE_S },
      { name: "X", path: ".github/workflows/x.yml", check_suite_id: 5003 }])),
    [`repos/${PRODUCT}/actions/runs/102`]: ok({ id: 102, check_suite_id: 5003, referenced_workflows: [{ path: `${HARNESS}/.github/workflows/reusable-quality.yml@main`, sha: SHA_B, ref: "refs/heads/main" }] }),
    [`repos/${PRODUCT}/actions/runs/102/jobs?per_page=100`]: ok(jobsOf({ name: "q2 / test", id: 9300 })),
  });
  assert.equal(byId(r, "workflows-pinned").status, "fail");
  assert.match(byId(r, "workflows-pinned").detail, /reusable-quality\.yml@main/);
  // two pinned callers at different commits: both are compared
  const two = await goP({
    [runsPath(PRODUCT)]: ok(runsOf(PRODUCT, [{ name: "A" }, { name: "B" }, { name: "C" }])),
    [`repos/${PRODUCT}/actions/runs/102`]: ok({ id: 102, check_suite_id: 5003, referenced_workflows: [refOf("reusable-quality.yml", SHA_B)] }),
    [`repos/${PRODUCT}/actions/runs/102/jobs?per_page=100`]: ok(jobsOf({ name: "q2 / test", id: 9300 })),
    [cmpPath(SHA_B)]: ok({ status: "diverged", merge_base_commit: { sha: SHA_A } }),
  });
  assert.equal(byId(two, "workflows-pinned").status, "pass");
  assert.equal(byId(two, "workflows-current").status, "fail");
});

test("runs still running on the head: the last completed result stays, a newer run is only mentioned", async () => {
  const T = Date.parse("2026-06-01T12:00:00Z");
  const mins = (m) => new Date(T - m * 60_000).toISOString();
  const PREV = "d".repeat(40);
  const prevPath = `repos/${PRODUCT}/actions/runs?branch=main&event=push&status=completed&per_page=30`;
  const prevRuns = (list) => ({ [prevPath]: ok({ workflow_runs: list.map((r, i) => ({ id: 50 + i, event: "push", status: "completed", head_sha: PREV, head_repository: { full_name: PRODUCT }, ...r })) }) });
  const slow = (extra = {}) => ({ name: "Slow", status: "in_progress", conclusion: null, workflow_id: 77, id: 150, created_at: mins(5), ...extra });
  const head = (...extra) => ({ [runsPath(PRODUCT)]: ok(runsOf(PRODUCT, [{ name: "Tests", conclusion: "success", check_suite_id: SUITE_Q }, { name: "Security", conclusion: "success", check_suite_id: SUITE_S }, ...extra])) });
  // the workflow still running on the head had a good result on the previous commit: pass, with a short clause
  let r = await goPAt({ ...head(slow()), ...prevRuns([{ name: "Slow", workflow_id: 77, conclusion: "success" }]) }, T);
  assert.equal(byId(r, "main-runs").status, "pass");
  assert.match(byId(r, "main-runs").detail, /Slow: success \(on ddddddd\)/);
  assert.match(byId(r, "main-runs").detail, /A newer run is in progress on ccccccc \(Slow\)/);
  assert.deepEqual(r.checks.filter((c) => c.status === "warn").map((c) => `${c.id}: ${c.detail}`), []);
  // the previous result was a failure: it still fails
  r = await goPAt({ ...head(slow()), ...prevRuns([{ name: "Slow", workflow_id: 77, conclusion: "failure" }]) }, T);
  assert.equal(byId(r, "main-runs").status, "fail");
  // a completed run on the head that failed fails at once
  r = await goPAt({ [runsPath(PRODUCT)]: ok(runsOf(PRODUCT, [{ name: "Tests", conclusion: "failure" }, slow()])), ...prevRuns([]) }, T);
  assert.equal(byId(r, "main-runs").status, "fail");
  // nothing completed yet and no earlier result: info, never a warning
  r = await goPAt({ [runsPath(PRODUCT)]: ok(runsOf(PRODUCT, [slow({ status: "queued" })])), ...prevRuns([]) }, T);
  assert.equal(byId(r, "main-runs").status, "info");
  assert.match(byId(r, "main-runs").detail, /First run in progress/);
  // running for more than 60 minutes: warn
  r = await goPAt({ [runsPath(PRODUCT)]: ok(runsOf(PRODUCT, [slow({ created_at: mins(61) })])) }, T);
  assert.equal(byId(r, "main-runs").status, "warn");
  assert.match(byId(r, "main-runs").detail, /more than 60 minutes/);
  r = await goPAt({ ...head(slow({ created_at: mins(61) })), ...prevRuns([{ name: "Slow", workflow_id: 77, conclusion: "success" }]) }, T);
  assert.equal(byId(r, "main-runs").status, "warn");
});

test("coverage-check still running: the last completed result stays; first run is info; stuck warns", async () => {
  const T = Date.parse("2026-06-01T12:00:00Z");
  const PREV = "d".repeat(40);
  const prevPath = `repos/${PRODUCT}/actions/runs?branch=main&event=push&status=completed&per_page=30`;
  const prevCr = `repos/${PRODUCT}/commits/${PREV}/check-runs?per_page=100`;
  const slow = { name: "Slow", status: "in_progress", conclusion: null, workflow_id: 77, id: 150, check_suite_id: SUITE_Q, created_at: new Date(T - 5 * 60_000).toISOString() };
  const runs = { [runsPath(PRODUCT)]: ok(runsOf(PRODUCT, [{ name: "Tests", conclusion: "success", check_suite_id: SUITE_Q }, slow])) };
  const prev = (conclusion) => ({ [prevPath]: ok({ workflow_runs: [{ id: 50, event: "push", status: "completed", conclusion: "success", workflow_id: 77, name: "Slow", head_sha: PREV, check_suite_id: 6001, head_repository: { full_name: PRODUCT } }] }), [prevCr]: ok(crOf({ name: "quality / coverage-check", conclusion, check_suite: { id: 6001 } })) });
  const going = (mins) => ({ [`repos/${PRODUCT}/commits/${HEAD}/check-runs?per_page=100`]: ok(crOf({ name: "quality / coverage-check", status: "in_progress", conclusion: null, started_at: new Date(T - mins * 60_000).toISOString(), check_suite: { id: SUITE_Q } }, { name: "security / workflow-lint", check_suite: { id: SUITE_S } })) });
  let r = await goPAt({ ...runs, ...going(5), ...prev("success") }, T);
  assert.equal(byId(r, "coverage").status, "pass");
  assert.match(byId(r, "coverage").detail, /passed on ddddddd; a newer run is in progress on ccccccc/);
  r = await goPAt({ ...runs, ...going(5), ...prev("failure") }, T);
  assert.equal(byId(r, "coverage").status, "fail");
  r = await goPAt({ ...runs, ...going(5), [prevPath]: ok({ workflow_runs: [] }) }, T);
  assert.equal(byId(r, "coverage").status, "info");
  assert.match(byId(r, "coverage").detail, /First .* run in progress/);
  r = await goPAt({ ...runs, ...going(61), ...prev("success") }, T);
  assert.equal(byId(r, "coverage").status, "warn");
  assert.match(byId(r, "coverage").detail, /more than 60 minutes/);
});

test("review round: earlier results stand in only for the same thing in progress, and never skip failures", async () => {
  const T = Date.parse("2026-06-01T12:00:00Z");
  const mins = (m) => new Date(T - m * 60_000).toISOString();
  const PREV = "d".repeat(40);
  const prevPath = `repos/${PRODUCT}/actions/runs?branch=main&event=push&status=completed&per_page=30`;
  const prevRun = (i, wf, extra = {}) => ({ id: 100 + i, workflow_id: wf, name: wf === 10 ? "Tests" : "Security", event: "push", status: "completed", conclusion: "success", head_sha: PREV, check_suite_id: i ? SUITE_S : SUITE_Q, head_repository: { full_name: PRODUCT }, ...extra });
  const prevRoutes = { [prevPath]: ok({ workflow_runs: [prevRun(0, 10), prevRun(1, 11)] }), [crPath(PRODUCT, PREV)]: ok(crOf({ name: "quality / test", check_suite: { id: SUITE_Q } }, { name: "security / workflow-lint", check_suite: { id: SUITE_S } })) };
  const headRuns = (...list) => ({ [runsPath(PRODUCT)]: ok(runsOf(PRODUCT, list)) });
  const pendingWf = (wf, extra = {}) => ({ name: wf === 10 ? "Tests" : wf === 11 ? "Security" : "Other", workflow_id: wf, id: 200 + wf, status: "in_progress", conclusion: null, created_at: mins(5), ...extra });
  // 2: the shared-workflow checks keep the earlier pass only when the workflows that verified them are in progress
  let r = await goPAt({ ...prevRoutes, ...headRuns(pendingWf(10), pendingWf(11)) }, T);
  for (const id of ["workflows-present", "workflows-pinned"]) {
    assert.equal(byId(r, id).status, "pass", id);
    assert.match(byId(r, id).detail, /a newer run is in progress/);
  }
  r = await goPAt({ ...prevRoutes, ...headRuns(pendingWf(99)) }, T);
  for (const id of ["workflows-present", "workflows-pinned"]) assert.equal(byId(r, id).status, "warn", id);
  r = await goPAt({ ...prevRoutes, ...headRuns(pendingWf(10)) }, T); // only one of the two verifying workflows is running
  assert.equal(byId(r, "workflows-present").status, "warn");
  // 3: a completed coverage failure on the head fails at once, while another coverage check is running
  const N = "quality / coverage-check";
  const covRuns = { ...prevRoutes, ...headRuns({ name: "Tests", conclusion: "success", check_suite_id: SUITE_Q }, pendingWf(11, { check_suite_id: SUITE_S })) };
  r = await goPAt({ ...covRuns, [crPath(PRODUCT)]: ok(crOf({ name: N, conclusion: "failure", check_suite: { id: SUITE_Q } }, { name: N, status: "in_progress", conclusion: null, started_at: mins(5), check_suite: { id: SUITE_S } })) }, T);
  assert.equal(byId(r, "coverage").status, "fail");
  // 4: a queued coverage check has no started_at: the run's creation time gives the age; no age is not stuck
  const queued = (created) => ({ ...prevRoutes, ...headRuns({ name: "Tests", conclusion: "success", check_suite_id: SUITE_Q }, pendingWf(11, { status: "queued", check_suite_id: SUITE_S, created_at: created })), [crPath(PRODUCT)]: ok(crOf({ name: N, status: "queued", conclusion: null, check_suite: { id: SUITE_S } })) });
  r = await goPAt(queued(mins(61)), T);
  assert.match(byId(r, "coverage").detail, /more than 60 minutes/);
  r = await goPAt(queued(undefined), T);
  assert.notEqual(byId(r, "coverage").status, "warn");
  // 5: a failed lookup of the earlier runs is a warning, not a first run
  const failedPrev = { [prevPath]: err("timeout") };
  r = await goPAt({ ...failedPrev, ...headRuns(pendingWf(11)) }, T);
  assert.equal(byId(r, "main-runs").status, "warn");
  assert.match(byId(r, "main-runs").detail, /could not be read/);
  r = await goPAt({ ...failedPrev, ...headRuns({ name: "Tests", conclusion: "success", check_suite_id: SUITE_Q }, pendingWf(11, { check_suite_id: SUITE_S })), [crPath(PRODUCT)]: ok(crOf({ name: N, status: "in_progress", conclusion: null, started_at: mins(5), check_suite: { id: SUITE_S } })) }, T);
  assert.equal(byId(r, "main-runs").status, "warn");
  assert.equal(byId(r, "coverage").status, "warn");
  assert.match(byId(r, "coverage").detail, /could not be read/);
  // 6: an earlier check list longer than one page caps coverage at warn
  const goingCov = { [crPath(PRODUCT)]: ok(crOf({ name: N, status: "in_progress", conclusion: null, started_at: mins(5), check_suite: { id: SUITE_S } })) };
  const heads = headRuns({ name: "Tests", conclusion: "success", check_suite_id: SUITE_Q }, pendingWf(11, { check_suite_id: SUITE_S }));
  r = await goPAt({ ...prevRoutes, ...heads, ...goingCov, [crPath(PRODUCT, PREV)]: ok({ ...crOf({ name: N, check_suite: { id: SUITE_Q } }), total_count: 250 }) }, T);
  assert.equal(byId(r, "coverage").status, "warn");
  assert.match(byId(r, "coverage").detail, /longer than one page/);
  r = await goPAt({ ...prevRoutes, ...heads, ...goingCov, [crPath(PRODUCT, PREV)]: ok(crOf({ name: N, check_suite: { id: SUITE_Q } })) }, T);
  assert.equal(byId(r, "coverage").status, "pass");
});

test("truncated lists (runs, check runs, jobs) never pass", async () => {
  let r = await goP({ [runsPath(PRODUCT)]: ok({ ...runsOf(PRODUCT, [{ name: "Tests" }, { name: "Security" }]), total_count: 250 }) });
  assert.equal(byId(r, "main-runs").status, "warn");
  assert.equal(byId(r, "workflows-present").status, "warn");
  assert.match(byId(r, "workflows-present").detail, /run list is longer than one page/);
  r = await goP({ [crPath(PRODUCT)]: ok({ ...crOf({ name: "quality / coverage-check", check_suite: { id: SUITE_Q } }, { name: "quality / test", check_suite: { id: SUITE_Q } }, { name: "security / workflow-lint", check_suite: { id: SUITE_S } }), total_count: 300 }) });
  assert.match(byId(r, "workflows-present").detail, /check list is longer than one page/);
  assert.equal(byId(r, "workflows-present").status, "warn");
  const many = Array.from({ length: 21 }, (_, i) => ({ name: `W${i}`, conclusion: "success" }));
  r = await goP({ [runsPath(PRODUCT)]: ok(runsOf(PRODUCT, many)) });
  assert.match(byId(r, "workflows-present").detail, /more than 20 runs/);
});

test("Dependabot security updates pass only when enabled and not paused", async () => {
  const st = async (data) => byId(await goP({ [`repos/${PRODUCT}/automated-security-fixes`]: ok(data) }), "dependabot-updates");
  assert.equal((await st({ enabled: true, paused: false })).status, "pass");
  assert.equal((await st({ enabled: true })).status, "pass");
  assert.equal((await st({ enabled: true, paused: true })).status, "warn");
  assert.equal((await st({ enabled: false, paused: false })).status, "fail");
  assert.equal((await st({})).status, "warn");
  assert.equal((await st(null)).status, "warn");
  const off = byId(await goP({ [`repos/${PRODUCT}/automated-security-fixes`]: err("notfound", 404) }), "dependabot-updates");
  assert.equal(off.status, "manual");
});

test("scanner round 5: [ prefix, comments before block scalars, ambiguous # lines", () => {
  const sc = (t) => R.scanWorkflow(t, "workflows/x.yml", rules.sharedWorkflowFiles, HARNESS);
  // a comment that looks like a block indicator no longer hides the steps below it
  const hidden = "on: push\njobs:\n  a:\n    steps: # note: >\n      - uses: actions/checkout@v4\n      - uses: evil/act@main\n";
  assert.equal(sc(hidden).unpinned, 2);
  assert.equal(sc("jobs:\n  a: # x: |\n    steps:\n      - uses: a/b@v1\n").unpinned, 1);
  // a real block scalar with a trailing comment is still skipped
  assert.equal(sc("    run: | # script\n      uses: not a key\n    other: x\n").unclear, 0);
  assert.equal(sc("    run: | # script\n      - uses: a/b@v1\n    other: x\n").unpinned, 0);
  // a # that may sit inside a quote next to an indicator cannot be told apart
  assert.equal(sc("    name: \"a # b: |\"\n").unclear, 1); // quote and # next to an indicator: ambiguous, so unclear
  assert.equal(sc("    name: \"a #: |\n      - uses: a/b@v1\n").unclear >= 1, true);
  // flow sequence with a uses pair
  assert.ok(sc("      - [uses: a/b@v1]\n").unclear >= 1);
});

test("files with NUL or a UTF-16 BOM, and non-array listings, are unscanned", async () => {
  const bin = (name, buf) => ({ name, path: `.github/workflows/${name}`, type: "file", encoding: "base64", content: buf.toString("base64") });
  const mkFiles = (...fs) => ({
    [`repos/${PRODUCT}/contents/.github/workflows?ref=main`]: ok(fs.map((f) => ({ type: "file", path: f.path }))),
    ...Object.fromEntries(fs.map((f) => [`repos/${PRODUCT}/contents/${f.path}?ref=main`, ok(f)])),
  });
  for (const buf of [Buffer.from("a: b\0\n"), Buffer.concat([Buffer.from([0xff, 0xfe]), Buffer.from("u\0s\0", "binary")])]) {
    const files = [file("studio-quality.yml", callerText(SHA_A, HARNESS)), bin("w.yml", buf)];
    const r = await goP({ ...mkFiles(...files), ...listAll(files) });
    assert.equal(byId(r, "workflows-present").status, "pass"); // runs prove it; the text is only a hint
    assert.equal(byId(r, "workflows-other-unpinned").status, "fail");
    assert.match(byId(r, "workflows-other-unpinned").detail, /w\.yml \[(nul-byte|bad-encoding)\]/);
  }
  const r = await goP({ [`repos/${PRODUCT}/contents/.github/workflows?ref=main`]: ok({ message: "not a list" }) });
  assert.equal(byId(r, "workflows-other-unpinned").status, "pass"); // the contents listing no longer feeds the pin check
});

test("harness uses the same cap", async () => {
  assert.equal(byId(await goH({}), "workflows-other-unpinned").status, "pass");
  assert.equal(byId(await R.checkRepo(HARNESS, { gh: fakeGh(healthyRoutes(HARNESS, "harness")), rules: { ...rules, pinningVerifiable: false }, catalogue, harness: HARNESS }), "workflows-other-unpinned").status, "warn");
});

// ---- round 6 ----

test("a failed run-detail read caps the shared-workflow checks at warn", async () => {
  const runs3 = runsOf(PRODUCT, [{ name: "Tests", conclusion: "success", check_suite_id: SUITE_Q }, { name: "Security", conclusion: "success", check_suite_id: SUITE_S }, { name: "X", conclusion: "success", check_suite_id: 5003 }]);
  const r = await goP({ [runsPath(PRODUCT)]: ok(runs3), [`repos/${PRODUCT}/actions/runs/102`]: err("error", 502, "bad gateway") });
  for (const id of ["workflows-present", "workflows-pinned", "workflows-current"]) {
    assert.equal(byId(r, id).status, "warn", id);
    assert.match(byId(r, id).detail, /run 102 details could not be read/);
  }
});

test("two runs of the same workflow on the head are both inspected", async () => {
  const runs = runsOf(PRODUCT, [{ name: "Tests", conclusion: "success", check_suite_id: SUITE_Q }, { name: "Security", conclusion: "success", check_suite_id: SUITE_S }, { name: "Tests", workflow_id: 10, conclusion: "success", check_suite_id: 5004 }]);
  const r = await goP({
    [runsPath(PRODUCT)]: ok(runs),
    [`repos/${PRODUCT}/actions/runs/102`]: ok({ id: 102, check_suite_id: 5004, referenced_workflows: [{ path: `${HARNESS}/.github/workflows/reusable-quality.yml@main`, sha: SHA_B, ref: "refs/heads/main" }] }),
  });
  assert.equal(byId(r, "workflows-pinned").status, "fail");
});

test("coverage: limits cap it, and it must belong to a completed push run on the head", async () => {
  const cov = (extra) => goP(extra).then((r) => byId(r, "coverage"));
  assert.equal((await cov({})).status, "pass");
  const base = crOf({ name: "quality / coverage-check", check_suite: { id: SUITE_Q } }, { name: "quality / test", check_suite: { id: SUITE_Q } }, { name: "security / workflow-lint", check_suite: { id: SUITE_S } });
  assert.equal((await cov({ [crPath(PRODUCT)]: ok({ ...base, total_count: 250 }) })).status, "warn");
  const pend = await cov({ [runsPath(PRODUCT)]: ok(runsOf(PRODUCT, [{ name: "Tests", conclusion: "success", check_suite_id: SUITE_Q }, { name: "Security", conclusion: "success", check_suite_id: SUITE_S }, { name: "Later", status: "in_progress", conclusion: null }])) });
  assert.equal(pend.status, "pass"); // an unrelated run in progress does not change a completed, tied result
  // a same-named check from another event or run (a suite that no completed push run owns)
  const other = await cov({ [crPath(PRODUCT)]: ok(crOf({ name: "quality / coverage-check", check_suite: { id: 7777 } }, { name: "quality / test", check_suite: { id: SUITE_Q } }, { name: "security / workflow-lint", check_suite: { id: SUITE_S } })) });
  assert.equal(other.status, "warn");
  assert.match(other.detail, /does not belong to a completed push run/);
});

test("main-runs: skipped or neutral runs are not success", async () => {
  const mix = (...c) => goP({ [runsPath(PRODUCT)]: ok(runsOf(PRODUCT, c.map((conclusion, i) => ({ name: `W${i}`, conclusion })))) }).then((r) => byId(r, "main-runs"));
  const allSkipped = await mix("skipped", "neutral");
  assert.equal(allSkipped.status, "warn");
  assert.match(allSkipped.detail, /No CI completed on this commit/);
  assert.equal((await mix("success", "skipped")).status, "pass");
  assert.equal((await mix("success", "failure")).status, "fail");
});

test("tree has no merge leftovers and ignores them", () => {
  const ignore = readFileSync(new URL("../.gitignore", import.meta.url), "utf8");
  assert.match(ignore, /^\*\.orig$/m);
  assert.match(ignore, /^\*\.rej$/m);
});

test("readCache: only a small regular file is read; a FIFO, symbolic link, directory or huge file is refused without blocking", () => {
  const dir = mkdtempSync(join(tmpdir(), "studio-cache-safe-"));
  const good = join(dir, "good.json");
  writeFileSync(good, JSON.stringify({ at: "2026-01-01T00:00:00Z", repos: [{ repo: "a/b", status: "pass", counts: { pass: 1 } }] }));
  assert.equal(R.readCache(good).repos.length, 1);
  // a FIFO with no writer: a blocking open would hang this test forever
  const fifo = join(dir, "fifo.json");
  execFileSync("mkfifo", [fifo]);
  const started = Date.now();
  assert.equal(R.readCache(fifo), null);
  assert.ok(Date.now() - started < 1000);
  // a symbolic link to a valid cache is refused
  const link = join(dir, "link.json");
  symlinkSync(good, link);
  assert.equal(R.readCache(link), null);
  // a directory, and a file over the size cap
  mkdirSync(join(dir, "d.json"));
  assert.equal(R.readCache(join(dir, "d.json")), null);
  const big = join(dir, "big.json");
  writeFileSync(big, `{"at":"2026-01-01T00:00:00Z","repos":[],"pad":"${"x".repeat(R.MAX_CACHE_BYTES)}"}`);
  assert.equal(R.readCache(big), null);
  assert.equal(R.readCache(""), null);
});

test("main --autofix: the self-fix hook runs over the report before it is cached, only when STUDIO_REPO_AUTOFIX is not off", async () => {
  const gh = fakeGh(healthyRoutes(PRODUCT, "product"));
  const dir = mkdtempSync(join(tmpdir(), "studio-autofix-"));
  const env = { STUDIO_HARNESS_REPO: HARNESS, STUDIO_REPOS: PRODUCT, STUDIO_REPO_CACHE: join(dir, "c.json") };
  const seen = [];
  const autofix = async (report, opts) => {
    seen.push(opts.gh === gh);
    const c = report.repos[0].checks.find((x) => x.status === "pass");
    c.status = "warn";
    c.fixing = { number: 4, url: `https://github.com/${PRODUCT}/pull/4` };
    Object.assign(report.repos[0], R.summarise(report.repos[0].checks));
  };
  let out = "";
  const io = { gh, autofix, out: (s) => (out += s), err: () => {} };
  await R.main(["check", "--json", "--autofix"], env, io);
  assert.deepEqual(seen, [true]);
  assert.equal(JSON.parse(out).repos[0].counts.fixing, 1);
  const cached = R.readCache(env.STUDIO_REPO_CACHE).repos[0];
  assert.equal(cached.counts.warn, JSON.parse(out).repos[0].counts.warn, "the cached summary does not count the fixing check as a warning");
  assert.equal(cached.status, JSON.parse(out).repos[0].status);
  await R.main(["check", "--json"], env, io);
  await R.main(["check", "--json", "--autofix"], { ...env, STUDIO_REPO_AUTOFIX: "off" }, io);
  assert.equal(seen.length, 1, "no hook without --autofix or with the setting off");
  let err = "";
  await R.main(["check", "--json", "--autofix"], env, { ...io, autofix: async () => { throw new Error("boom\nx"); }, err: (s) => (err += s) });
  assert.match(err, /self-fix did not run: boom x/);
});

test("summarise: a warning or failure with an open self-fix pull request counts as info and in counts.fixing", () => {
  const url = `https://github.com/${PRODUCT}/pull/4`;
  const s = R.summarise([{ status: "pass" }, { status: "warn", fixing: { number: 4, url } }, { status: "fail", fixing: { number: 5, url } }]);
  assert.equal(s.status, "pass");
  assert.equal(s.counts.fixing, 2);
  assert.equal(s.counts.info, 2);
  assert.equal(s.counts.warn, 0);
  // a forged or incomplete marker changes nothing
  for (const fixing of [{ number: 4, url: "http://evil.example" }, { number: "4", url }, {}]) assert.equal(R.summarise([{ status: "warn", fixing }]).status, "warn");
  assert.equal(R.summarise([{ status: "pass", fixing: { number: 4, url } }]).counts.pass, 1);
});

test("pin currency judges the shared paths only", async () => {
  const f = (filename, extra = {}) => ({ filename, ...extra });
  const base = { status: "ahead", ahead_by: 13, behind_by: 0, merge_base_commit: { sha: SHA_A, commit: { committer: { date: "2026-12-01T00:00:00Z" } } } };
  const calls = [];
  const cur = async (cmp, extra = {}) => byId(await R.checkRepo(PRODUCT, { gh: fakeGh(healthyRoutes(PRODUCT, "product", { [cmpPath()]: ok(cmp), ...extra }), calls), rules, catalogue, harness: HARNESS }), "workflows-current");
  const same = await cur({ ...base, files: [f("dashboard/server.js"), f("docs/x.md")] });
  assert.equal(same.status, "pass");
  assert.match(same.detail, /^The shared checks are unchanged since the pinned commit \(.{7}, 13 commits behind main overall\)/);
  assert.equal(same.fix.links[0].url, `https://github.com/${HARNESS}/compare/${SHA_A}...main`);
  // changed: a warning that counts commits (not the pin itself) and lists at most 5 files
  const C1 = "1".repeat(40), C2 = "2".repeat(40);
  const names = [".github/scripts/a.mjs", ".github/scripts/b.mjs", "lib/text.js", "config/dependencies.json", "package-lock.json", ".github/workflows/reusable-security.yml", "docs/x.md"];
  const listing = (n) => `repos/${HARNESS}/commits?path=${encodeURIComponent(n)}&sha=main&since=${encodeURIComponent("2026-12-01T00:00:00Z")}&per_page=100`;
  const routes = {};
  names.slice(0, 6).forEach((n, i) => { routes[listing(n)] = ok([{ sha: i % 2 ? C1 : C2 }, { sha: SHA_A }]); });
  const changed = await cur({ ...base, files: names.map((n) => f(n)) }, routes);
  assert.equal(changed.status, "warn");
  assert.match(changed.detail, /2 commits changed the shared checks since/);
  assert.match(changed.detail, /\.github\/scripts\/a\.mjs, \.github\/scripts\/b\.mjs, lib\/text\.js, config\/dependencies\.json, package-lock\.json, and 1 more/);
  assert.ok(!/docs\/x\.md/.test(changed.detail));
  assert.equal(changed.fix.links[0].url, `https://github.com/${HARNESS}/compare/${SHA_A}...main`);
  // a rename away from a shared path counts; a failed listing still warns, without a count
  const renamed = await cur({ ...base, files: [f("old/x.js", { previous_filename: "lib/text.js" })] });
  assert.equal(renamed.status, "warn");
  assert.match(renamed.detail, /the shared checks changed since/);
  // truncated compare: cannot rule out
  const big = await cur({ ...base, files: Array.from({ length: 300 }, (_, i) => f(`docs/${i}.md`)) });
  assert.equal(big.status, "warn");
  assert.match(big.detail, /at most 300 changed files/);
  // not an ancestor, unknown commit, API failure: as before
  assert.equal((await cur({ ...base, status: "diverged", files: [] })).status, "fail");
  assert.equal((await cur({ ...base, merge_base_commit: { sha: SHA_B }, files: [] })).status, "fail");
});

test("shared path list covers everything the reusable workflows load from the studio checkout", () => {
  const root = fileURLToPath(new URL("..", import.meta.url));
  const seen = new Set();
  const queue = ["package.json"];
  for (const wf of ["reusable-quality.yml", "reusable-security.yml"]) {
    const text = readFileSync(join(root, ".github/workflows", wf), "utf8");
    assert.ok(R.isSharedPath(`.github/workflows/${wf}`), wf);
    for (const m of text.matchAll(/\.studio-ci\/([A-Za-z0-9_./-]+)/g)) queue.push(m[1].replace(/[.]+$/, ""));
  }
  // modules the scripts load by a built path are declared by the loader, not guessed from the text
  for (const f of LOADED_FILES) queue.push(f);
  assert.ok(queue.length > 5);
  while (queue.length) {
    const p = queue.pop();
    if (seen.has(p) || p === "node_modules" || p === "") continue;
    seen.add(p);
    if (/\/$/.test(p)) continue;
    assert.ok(R.isSharedPath(p), `${p} is loaded by a reusable workflow but is not in the shared path list`);
    if (!/\.(m?js)$/.test(p)) continue;
    const src = readFileSync(join(root, p), "utf8");
    // any import() whose argument is not a string literal must be the loader's declared one
    const dyn = [...src.matchAll(/\bimport\(\s*(?!["'])/g)].length;
    assert.equal(dyn, p === "lib/workflow-pins-loader.js" ? 1 : 0, `${p} loads a module by a built path that the guard cannot follow`);
    if (p !== "lib/workflow-pins-loader.js") assert.ok(!/\b(createRequire|require)\(/.test(src), `${p} loads a module through require`);
    const dir = p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : "";
    for (const m of src.matchAll(/(?:from\s+|import\s*\(\s*|new URL\()["'](\.{1,2}\/[^"']+)["']/g)) {
      const parts = (dir ? `${dir}/${m[1]}` : m[1]).split("/");
      const out = [];
      for (const x of parts) { if (x === "..") out.pop(); else if (x !== ".") out.push(x); }
      queue.push(out.join("/"));
    }
  }
  for (const f of ["lib/text.js", "lib/workflow-pins.js", "package.json"]) assert.ok(seen.has(f), f);
});
