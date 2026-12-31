// Checks still in progress on the default branch head (lib/repos.js carryInProgress): no new verdict, the
// harness's own last stored verdict instead, with its original commit and time. Injected time, fixtures, and
// temporary files only.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as R from "../lib/repos.js";
import * as F from "../lib/repo-fix.js";
import { SUITE_Q, SUITE_S, rules, catalogue, ok, err, fakeGh, healthyRoutes, SHA_B, HEAD, HARNESS, PRODUCT, runsPath, runsOf, crOf } from "./repo-fixtures.js";

const crPath = (repo) => `repos/${repo}/commits/${HEAD}/check-runs?per_page=100`;
const T = Date.parse("2026-12-31T12:00:00Z");
const H = 3_600_000;
const iso = (ms) => new Date(ms).toISOString();
const byId = (res, id) => res.checks.find((c) => c.id === id);
const go = (repo, kind, over, { stored = null, now = T, r = rules } = {}) => R.checkRepo(repo, { gh: fakeGh(healthyRoutes(repo, kind, over)), rules: r, catalogue, harness: HARNESS, now: () => now, stored });
const SHARED = ["workflows-present", "workflows-pinned", "workflows-current"];
const b7 = SHA_B.slice(0, 7);

// The head right after a merge: Tests finished, Security still running (its lint gate in progress).
const securityRunning = (extra = {}, lintExtra = {}) => ({
  [runsPath(PRODUCT)]: ok(runsOf(PRODUCT, [
    { name: "Tests", conclusion: "success", check_suite_id: SUITE_Q },
    { name: "Security", status: "in_progress", conclusion: null, check_suite_id: SUITE_S, run_started_at: iso(T - 5 * 60_000), ...extra },
  ])),
  [crPath(PRODUCT)]: ok(crOf(
    { name: "quality / coverage-check", check_suite: { id: SUITE_Q } },
    { name: "quality / test", check_suite: { id: SUITE_Q } },
    { name: "security / workflow-lint", status: "in_progress", conclusion: null, started_at: iso(T - 4 * 60_000), check_suite: { id: SUITE_S }, ...lintExtra },
  )),
});
// a stored carry as the cache keeps it: every check passed on an earlier commit, an hour ago
const storedAll = (status = "pass", at = T - H, branch = "main") => ({
  branch,
  verdicts: Object.fromEntries(R.CARRY_IDS.map((id) => [id, { status, detail: `${id} was ${status}.`, sha: SHA_B, at: iso(at) }])),
});

test("a check in progress with no stored verdict is info: first run in progress", async () => {
  const r = await go(PRODUCT, "product", securityRunning());
  for (const id of ["main-runs", "workflows-other-unpinned", ...SHARED]) {
    assert.equal(byId(r, id).status, "info", id);
    assert.match(byId(r, id).detail, /^First run in progress on ccccccc/, id);
    assert.equal(byId(r, id).inProgress, undefined, `${id}: the marker never leaves checkRepo`);
  }
  // the coverage check and its run are complete: that is a verdict of its own
  assert.equal(byId(r, "coverage").status, "pass");
  assert.equal(r.status === "warn" || r.status === "fail", false, "nothing warns because of a running run");
  // nothing is stored for a check that has no verdict yet; coverage is stored with this head and time
  assert.deepEqual(Object.keys(r.carry.verdicts).sort(), ["coverage"]);
  assert.deepEqual(r.carry.verdicts.coverage, { status: "pass", detail: "quality / coverage-check passed on ccccccc.", sha: HEAD, at: iso(T) });
});

test("a check in progress shows the stored verdict unchanged, as of its own commit, and keeps its age", async () => {
  const stored = storedAll("pass");
  const r = await go(PRODUCT, "product", securityRunning(), { stored });
  for (const id of ["main-runs", "workflows-other-unpinned", ...SHARED]) {
    const c = byId(r, id);
    assert.equal(c.status, "pass", id);
    assert.equal(c.detail, `${id} was pass. (As of ${b7}; a newer run is in progress on ccccccc.)`, id);
    assert.deepEqual(c.carried, { sha: SHA_B, at: iso(T - H) }, id);
    // stored again exactly as it was: the original commit and time, not this check's
    assert.deepEqual(r.carry.verdicts[id], stored.verdicts[id], id);
  }
  // repeated checks during a long run do not make it newer: two hours later it is still "as of" b7, an hour older
  const later = await go(PRODUCT, "product", securityRunning({ run_started_at: iso(T + 2 * H - 5 * 60_000) }, { started_at: iso(T + 2 * H - 60_000) }), { stored: r.carry, now: T + 2 * H });
  assert.equal(byId(later, "main-runs").status, "pass");
  assert.equal(later.carry.verdicts["main-runs"].at, iso(T - H));
  // and once it is older than the bound it is no longer shown
  const old = await go(PRODUCT, "product", securityRunning({ run_started_at: iso(T + 7 * 24 * H) }, { started_at: iso(T + 7 * 24 * H) }), { stored: later.carry, now: T + 7 * 24 * H + 1 });
  assert.equal(byId(old, "main-runs").status, "info");
  assert.match(byId(old, "main-runs").detail, /First run in progress/);
  assert.equal(old.carry.verdicts["main-runs"], undefined, "an expired verdict is dropped");
});

test("a stored warning or failure stays a warning or failure; it is carried, never upgraded", async () => {
  for (const status of ["warn", "fail", "info"]) {
    const r = await go(PRODUCT, "product", securityRunning(), { stored: storedAll(status) });
    for (const id of ["main-runs", "workflows-other-unpinned", ...SHARED]) assert.equal(byId(r, id).status, status, `${id} ${status}`);
    if (status !== "info") assert.ok(byId(r, "main-runs").fix.steps.length > 0, "a carried problem keeps its fix steps");
  }
});

test("a stored verdict for another branch, repository, or from the future or too long ago is not used", async () => {
  const first = (res) => byId(res, "main-runs").detail.startsWith("First run in progress");
  assert.ok(first(await go(PRODUCT, "product", securityRunning(), { stored: storedAll("pass", T - H, "develop") })), "other default branch");
  assert.ok(first(await go(PRODUCT, "product", securityRunning(), { stored: storedAll("pass", T + 60_000) })), "time in the future");
  assert.ok(first(await go(PRODUCT, "product", securityRunning(), { stored: storedAll("pass", T - R.CARRY_MAX_AGE_MS - 1) })), "older than the bound");
  assert.ok(!first(await go(PRODUCT, "product", securityRunning(), { stored: storedAll("pass", T - R.CARRY_MAX_AGE_MS) })), "exactly at the bound still counts");
  // the fixture repository has no id, so a stored one that names an id belongs to another repository
  assert.ok(first(await go(PRODUCT, "product", securityRunning(), { stored: { ...storedAll(), repoId: 42 } })), "another repository id");
});

test("a completed failure on the head fails at once, even while another run is in progress, and is stored", async () => {
  const over = securityRunning();
  over[runsPath(PRODUCT)] = ok(runsOf(PRODUCT, [
    { name: "Tests", conclusion: "failure", check_suite_id: SUITE_Q },
    { name: "Security", status: "in_progress", conclusion: null, check_suite_id: SUITE_S, run_started_at: iso(T - 60_000) },
  ]));
  const r = await go(PRODUCT, "product", over, { stored: storedAll("pass") });
  assert.equal(byId(r, "main-runs").status, "fail");
  assert.equal(byId(r, "main-runs").carried, undefined);
  assert.deepEqual(r.carry.verdicts["main-runs"], { status: "fail", detail: byId(r, "main-runs").detail, sha: HEAD, at: iso(T) });
  // a failed coverage check while the rest is running
  const cov = securityRunning();
  cov[crPath(PRODUCT)] = ok(crOf({ name: "quality / coverage-check", conclusion: "failure", check_suite: { id: SUITE_Q } }, { name: "quality / coverage-check", status: "in_progress", conclusion: null, check_suite: { id: SUITE_S } }));
  assert.equal(byId(await go(PRODUCT, "product", cov, { stored: storedAll("pass") }), "coverage").status, "fail");
  // a failed lint gate on the head
  const gate = await go(PRODUCT, "product", securityRunning({}, { status: "completed", conclusion: "failure" }), { stored: storedAll("pass") });
  assert.equal(byId(gate, "workflows-other-unpinned").status, "fail");
});

test("in progress for more than 60 minutes warns as stuck; an unknown age is not stuck", async () => {
  const stuck = await go(PRODUCT, "product", securityRunning({ run_started_at: iso(T - 61 * 60_000) }, { started_at: iso(T - 61 * 60_000) }), { stored: storedAll("pass") });
  assert.equal(byId(stuck, "main-runs").status, "warn");
  assert.match(byId(stuck, "main-runs").detail, /more than 60 minutes \(Security\), so it looks stuck/);
  assert.equal(byId(stuck, "workflows-other-unpinned").status, "warn");
  for (const id of SHARED) assert.equal(byId(stuck, id).status, "warn", id);
  // the run's created_at counts when it has no run_started_at
  const created = await go(PRODUCT, "product", securityRunning({ run_started_at: undefined, created_at: iso(T - 2 * H) }), { stored: storedAll("pass") });
  assert.equal(byId(created, "main-runs").status, "warn");
  // no age at all: still in progress
  const unknown = await go(PRODUCT, "product", securityRunning({ run_started_at: undefined }, { started_at: undefined }), { stored: storedAll("pass") });
  assert.equal(byId(unknown, "main-runs").status, "pass");
  assert.ok(byId(unknown, "main-runs").carried);
  // a queued gate (no started_at) takes the age of its run
  const queued = await go(PRODUCT, "product", securityRunning({ status: "queued", run_started_at: undefined, created_at: iso(T - 90 * 60_000) }, { status: "queued", started_at: undefined }), { stored: storedAll("pass") });
  assert.match(byId(queued, "workflows-other-unpinned").detail, /looks stuck/);
});

test("limits and provenance apply before anything counts as in progress", async () => {
  // a truncated run list
  const over = securityRunning();
  over[runsPath(PRODUCT)] = ok({ ...over[runsPath(PRODUCT)].data, total_count: 250 });
  const t = await go(PRODUCT, "product", over, { stored: storedAll("pass") });
  assert.equal(byId(t, "main-runs").status, "warn");
  assert.match(byId(t, "main-runs").detail, /run list is longer than one page/);
  for (const id of [...SHARED, "workflows-other-unpinned"]) assert.equal(byId(t, id).carried, undefined, id);
  assert.equal(byId(t, "workflows-other-unpinned").status, "warn");
  // a truncated check list
  const cl = securityRunning();
  cl[crPath(PRODUCT)] = ok({ ...cl[crPath(PRODUCT)].data, total_count: 300 });
  const c = await go(PRODUCT, "product", cl, { stored: storedAll("pass") });
  assert.equal(byId(c, "workflows-other-unpinned").status, "warn");
  assert.equal(byId(c, "coverage").status, "warn");
  // a running gate not reported by GitHub Actions
  const spoof = await go(PRODUCT, "product", securityRunning({}, { app: { id: 999 } }), { stored: storedAll("pass") });
  assert.match(byId(spoof, "workflows-other-unpinned").detail, /not reported by GitHub Actions/);
  assert.equal(byId(spoof, "workflows-other-unpinned").status, "warn");
  // a running gate in a run that does not call the harness reusable-security.yml
  const notSecurity = await go(PRODUCT, "product", { ...securityRunning(), [`repos/${PRODUCT}/actions/runs/101`]: ok({ id: 101, check_suite_id: SUITE_S, referenced_workflows: [] }) }, { stored: storedAll("pass") });
  assert.equal(byId(notSecurity, "workflows-other-unpinned").status, "warn");
  assert.match(byId(notSecurity, "workflows-other-unpinned").detail, /not trusted/);
  // ... or whose run cannot be read
  const unread = await go(PRODUCT, "product", { ...securityRunning(), [`repos/${PRODUCT}/actions/runs/101`]: err("error", 502) }, { stored: storedAll("pass") });
  assert.equal(byId(unread, "workflows-other-unpinned").status, "warn");
  // a running gate in a suite of a completed run, not a run in progress
  const elsewhere = await go(PRODUCT, "product", securityRunning({}, { check_suite: { id: SUITE_Q } }), { stored: storedAll("pass") });
  assert.equal(byId(elsewhere, "workflows-other-unpinned").status, "warn");
  // a running coverage check that does not belong to a run in progress
  const cov = securityRunning();
  cov[crPath(PRODUCT)] = ok(crOf({ name: "quality / coverage-check", status: "in_progress", conclusion: null, check_suite: { id: 9999 } }));
  assert.match(byId(await go(PRODUCT, "product", cov, { stored: storedAll("pass") }), "coverage").detail, /does not belong to a run in progress/);
  // a running coverage check of the running run is in progress: carried
  const tied = securityRunning();
  tied[crPath(PRODUCT)] = ok(crOf({ name: "quality / coverage-check", status: "in_progress", conclusion: null, check_suite: { id: SUITE_S } }));
  const tc = byId(await go(PRODUCT, "product", tied, { stored: storedAll("pass") }), "coverage");
  assert.equal(tc.status, "pass");
  assert.match(tc.detail, /As of bbbbbbb; a newer run is in progress on ccccccc/);
});

test("a warning that a run in progress cannot explain stays a warning; the pinning cap applies while the gate runs", async () => {
  // all runs that call the shared workflows are complete, an unrelated one is still going, and a jobs list is truncated
  const over = {
    [runsPath(PRODUCT)]: ok(runsOf(PRODUCT, [
      { name: "Tests", conclusion: "success", check_suite_id: SUITE_Q },
      { name: "Security", conclusion: "success", check_suite_id: SUITE_S },
      { name: "Slow", status: "in_progress", conclusion: null, workflow_id: 77, id: 150, run_started_at: iso(T - 60_000) },
    ])),
    [`repos/${PRODUCT}/actions/runs/100/jobs?per_page=100`]: ok({ total_count: 300, jobs: [{ name: "quality / coverage-check", id: 9000, status: "completed", conclusion: "success" }, { name: "quality / test", id: 9001, status: "completed", conclusion: "success" }] }),
  };
  const r = await go(PRODUCT, "product", over, { stored: storedAll("pass") });
  assert.equal(byId(r, "workflows-present").status, "warn");
  assert.match(byId(r, "workflows-present").detail, /more jobs than one page/);
  assert.equal(byId(r, "workflows-present").carried, undefined);
  // a failed comparison with the harness stays a warning too
  const cmp = await go(PRODUCT, "product", { ...over, [`repos/${PRODUCT}/actions/runs/100/jobs?per_page=100`]: undefined, [`repos/${HARNESS}/compare/${"a".repeat(40)}...main`]: err("error", 502) }, { stored: storedAll("pass") });
  assert.equal(byId(cmp, "workflows-current").status, "warn");
  assert.equal(byId(cmp, "workflows-current").carried, undefined);
  // with pinningVerifiable false the running gate is capped at a warning, never carried as a pass
  const capped = await go(PRODUCT, "product", securityRunning(), { stored: storedAll("pass"), r: { ...rules, pinningVerifiable: false } });
  assert.equal(byId(capped, "workflows-other-unpinned").status, "warn");
  assert.match(byId(capped, "workflows-other-unpinned").detail, /capped at a warning by pinningVerifiable/);
});

test("harness: the running gate must belong to its own security workflow (by path)", async () => {
  const h = (path) => ({
    [runsPath(HARNESS)]: ok(runsOf(HARNESS, [
      { name: "Tests", conclusion: "success", check_suite_id: SUITE_Q, path: ".github/workflows/tests.yml" },
      { name: "Security", status: "in_progress", conclusion: null, check_suite_id: SUITE_S, path, run_started_at: iso(T - 60_000) },
    ])),
    [crPath(HARNESS)]: ok(crOf({ name: "coverage-check", check_suite: { id: SUITE_Q } }, { name: "workflow-lint", status: "in_progress", conclusion: null, check_suite: { id: SUITE_S } })),
  });
  const good = await go(HARNESS, "harness", h(".github/workflows/security.yml"), { stored: storedAll("pass") });
  assert.equal(byId(good, "workflows-other-unpinned").status, "pass");
  assert.ok(byId(good, "workflows-other-unpinned").carried);
  const other = await go(HARNESS, "harness", h(".github/workflows/other.yml"), { stored: storedAll("pass") });
  assert.equal(byId(other, "workflows-other-unpinned").status, "warn");
});

test("a verdict proven complete on the head is stored as new, with this head and time", async () => {
  const r = await go(PRODUCT, "product", {}, { stored: storedAll("warn") });
  for (const id of R.CARRY_IDS) {
    assert.equal(byId(r, id).status, "pass", id);
    assert.equal(r.carry.verdicts[id].sha, HEAD, id);
    assert.equal(r.carry.verdicts[id].at, iso(T), id);
  }
  assert.equal(r.carry.branch, "main");
});

test("cache: the verdicts are kept with their commit and time, validated on read, and carried by main", async () => {
  const dir = mkdtempSync(join(tmpdir(), "repo-carry-"));
  const cache = join(dir, "repo-health.json");
  const env = { STUDIO_REPOS: PRODUCT, STUDIO_REPO_CACHE: cache, STUDIO_HARNESS_REPO: HARNESS };
  const io = { out: () => {}, err: () => {} };
  await R.main(["check", "--json"], env, { ...io, gh: fakeGh(healthyRoutes(PRODUCT, "product")), now: () => T - H });
  const kept = R.readCache(cache).repos[0].carry;
  assert.equal(kept.verdicts["main-runs"].at, iso(T - H));
  // the next check, while Security runs on a new head: carried from the cache, and the cache keeps the old time
  const out = [];
  await R.main(["check", "--json"], env, { out: (s) => out.push(s), err: () => {}, gh: fakeGh(healthyRoutes(PRODUCT, "product", securityRunning())), now: () => T });
  const report = JSON.parse(out.join(""));
  assert.equal(report.repos[0].checks.find((c) => c.id === "main-runs").status, "pass");
  assert.match(report.repos[0].checks.find((c) => c.id === "main-runs").detail, /As of ccccccc; a newer run is in progress on ccccccc/);
  assert.equal(R.readCache(cache).repos[0].carry.verdicts["main-runs"].at, iso(T - H));
  // anything malformed in the stored carry is dropped, entry by entry
  const raw = JSON.parse(readFileSync(cache, "utf8"));
  raw.repos[0].carry.verdicts["main-runs"] = { status: "pass", detail: "x", sha: "short", at: iso(T) };
  raw.repos[0].carry.verdicts.coverage = { status: "manual", detail: "x", sha: HEAD, at: iso(T) };
  raw.repos[0].carry.verdicts["not-a-check"] = { status: "pass", detail: "x", sha: HEAD, at: iso(T) };
  raw.repos[0].carry.verdicts["workflows-pinned"] = { status: "pass", detail: "x", sha: HEAD, at: "never" };
  writeFileSync(cache, JSON.stringify(raw));
  assert.deepEqual(Object.keys(R.readCache(cache).repos[0].carry.verdicts).sort(), ["workflows-current", "workflows-other-unpinned", "workflows-present"]);
  for (const bad of [null, "x", { branch: "", verdicts: {} }, { branch: "main" }, { branch: "main", verdicts: {} }]) {
    raw.repos[0].carry = bad;
    writeFileSync(cache, JSON.stringify(raw));
    assert.equal(R.readCache(cache).repos[0].carry, undefined, JSON.stringify(bad));
  }
});

test("carryInProgress: an unreadable head keeps what was stored; other checks pass through", () => {
  const mk = (id, status, detail) => ({ id, status, detail, fix: { steps: [] } });
  const stored = storedAll("pass");
  const same = R.carryInProgress([mk("main-runs", "warn", "x")], { mk, stored, branch: "main", sha: "", nowMs: T });
  assert.deepEqual(same.verdicts, stored.verdicts);
  const other = mk("deps-npmrc", "info", "y");
  other.inProgress = true;
  assert.equal(R.carryInProgress([other], { mk, stored, branch: "main", sha: HEAD, nowMs: T }).checks[0], other);
});

test("autofix starts no fix from a carried result", () => {
  const carried = { id: "workflows-current", status: "warn", carried: { sha: SHA_B, at: iso(T) } };
  assert.deepEqual(F.planFixes([carried]).todo, []);
  assert.deepEqual(F.planFixes([carried, { id: "deps-npmrc", status: "warn" }]).deferred.map((d) => d.id), ["deps-npmrc"], "it still holds back deps-npmrc");
});
