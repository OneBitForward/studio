// Studio Console background health checks (dashboard/health-refresh.js) and Director confirmations on the
// Health pages (dashboard/health-confirmations.js): the scheduler with fake timers, single flight, a failed
// run keeping the last result, the authenticated status endpoint, and confirmed, expiring, unverified,
// forged, expired and cleared confirmations with their counts. Every state folder is a temporary one.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { chmodSync, mkdtempSync, writeFileSync, readFileSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "../dashboard/server.js";
import { createRefresher, intervalMinutes, BOUNDS, DEFAULT_ERROR } from "../dashboard/health-refresh.js";
import { createConfirmationReader, confirmationOf, confirmableOf, summaryConfirmations, held } from "../dashboard/health-confirmations.js";
import { createStatusBoard, effectiveCounts } from "../dashboard/health-status.js";
import { repoPage, repoParts, overviewPage, overviewSentence, pointerList, countsSummary, machinePending, machineFailed, repoPending, repoFailed, staleNotice } from "../dashboard/health-pages.js";
import { normaliseChecks, countChecks, summarySentence, matches, parseFilter, REPO_FILTERS } from "../dashboard/health-ui.js";
import { navMenu } from "../dashboard/pages.js";
import * as client from "../dashboard/console-client.js";
import * as C from "../lib/confirmations.js";
import { catalogue } from "./repo-fixtures.js";

const DAY = 86_400_000;
const REPO = "example-org/example-repo";
const REPO_ID = 4242;
const OWNER_ID = 77;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------- the scheduler, with fake timers ----------

function fakeClock(start = 1_000_000) {
  let t = start;
  const timers = new Map();
  let id = 0;
  return {
    now: () => t,
    setTimer(fn, ms) {
      const h = { id: ++id, at: t + ms, fn, unrefd: false, unref() { this.unrefd = true; } };
      timers.set(h.id, h);
      return h;
    },
    clearTimer(h) {
      if (h) timers.delete(h.id);
    },
    count: () => timers.size,
    all: () => [...timers.values()],
    // advance: move time on and fire every timer that is due (in order).
    async advance(ms) {
      const end = t + ms;
      for (;;) {
        const due = [...timers.values()].filter((h) => h.at <= end).sort((a, b) => a.at - b.at)[0];
        if (!due) break;
        t = due.at;
        timers.delete(due.id);
        due.fn();
        await sleep(0);
      }
      t = end;
      await sleep(0);
    },
  };
}

// a run that resolves when the test says so
function controlledRun() {
  const calls = [];
  const run = () =>
    new Promise((resolve) => {
      calls.push(resolve);
    });
  return { run, calls };
}

test("scheduler: first run after the delay, the next one interval after it ends; one unref'd timer, never overlapping", async () => {
  const clock = fakeClock();
  const { run, calls } = controlledRun();
  const finished = [];
  const r = createRefresher({ run, intervalMs: 30_000, firstDelayMs: 1_000, now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer, onFinish: (s) => finished.push(s) });
  assert.deepEqual(r.snapshot(), { result: null, at: null, failure: null, running: false, attempted: false });
  r.start();
  r.start(); // twice changes nothing
  assert.equal(clock.count(), 1);
  assert.ok(clock.all()[0].unrefd, "the timer never keeps the process alive");
  await clock.advance(999);
  assert.equal(calls.length, 0);
  await clock.advance(1);
  assert.equal(calls.length, 1, "the first run, shortly after start");
  assert.equal(r.snapshot().running, true);
  assert.equal(clock.count(), 0, "no timer while a run is active");
  // a run that takes longer than the interval: no second run, no timer
  await clock.advance(90_000);
  assert.equal(calls.length, 1, "never overlapping");
  calls[0]({ value: { n: 1 } });
  await sleep(0);
  assert.deepEqual([r.snapshot().result, r.snapshot().at, r.snapshot().running], [{ n: 1 }, clock.now(), false]);
  assert.equal(finished.length, 1);
  assert.equal(clock.count(), 1, "the next run is scheduled when this one ends");
  await clock.advance(29_999);
  assert.equal(calls.length, 1);
  await clock.advance(1);
  assert.equal(calls.length, 2, "interval after the end of the last run");
  calls[1]({ value: { n: 2 } });
  await sleep(0);
  r.stop();
  assert.equal(clock.count(), 0, "stop clears the timer");
  await clock.advance(10 * 30_000);
  assert.equal(calls.length, 2);
});

test("scheduler: single flight; a manual run joins the background one and pushes the next one back", async () => {
  const clock = fakeClock();
  const { run, calls } = controlledRun();
  const r = createRefresher({ run, intervalMs: 60_000, firstDelayMs: 0, now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer });
  r.start();
  await clock.advance(0);
  assert.equal(calls.length, 1);
  const joined = [r.refresh({ manual: true }), r.refresh(), r.refresh({ manual: true })];
  assert.equal(calls.length, 1, "joins the run in progress");
  calls[0]({ value: "a", timedOut: false });
  const answers = await Promise.all(joined);
  assert.ok(answers.every((a) => a.result === "a" && a.throttled === false));
  // a manual run 30 s later: the background run moves to 60 s after it
  await clock.advance(30_000);
  const manual = r.refresh({ manual: true });
  assert.equal(calls.length, 2);
  assert.equal(clock.count(), 0);
  calls[1]({ value: "b" });
  await manual;
  await clock.advance(59_999);
  assert.equal(calls.length, 2, "no background run right after a manual one");
  await clock.advance(1);
  assert.equal(calls.length, 3);
  calls[2]({ value: "c" });
  await sleep(0);
  r.stop();
});

test("scheduler: a failed run keeps the last result with the error; a throwing run is a failure; the next good run clears it", async () => {
  const clock = fakeClock();
  const outs = [{ value: "good" }, { value: null, error: "The health check timed out.", timedOut: true }, "throw", { value: null }, { value: "again" }];
  const run = async () => {
    const o = outs.shift();
    if (o === "throw") throw new Error("boom");
    return o;
  };
  const r = createRefresher({ run, intervalMs: 1000, now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer, onStart: () => { throw new Error("hook"); }, onFinish: () => { throw new Error("hook"); } });
  assert.equal((await r.refresh()).result, "good", "a throwing status hook never breaks a check");
  const t1 = clock.now();
  await clock.advance(10);
  const failed = await r.refresh();
  assert.deepEqual([failed.result, failed.at, failed.failure, failed.timedOut], ["good", t1, { at: clock.now(), error: "The health check timed out." }, true]);
  assert.equal((await r.refresh()).failure.error, DEFAULT_ERROR, "a run that throws");
  assert.equal((await r.refresh()).failure.error, DEFAULT_ERROR, "no error text: the default");
  assert.equal(r.snapshot().result, "good");
  const ok = await r.refresh();
  assert.deepEqual([ok.result, ok.failure], ["again", null]);
  assert.equal(clock.count(), 0, "never started: no timers");
});

test("scheduler: manual re-checks at most once per minGap; background runs are not limited; setInterval and bounds", async () => {
  const clock = fakeClock();
  let n = 0;
  const r = createRefresher({ run: async () => ({ value: ++n }), intervalMs: 3_600_000, firstDelayMs: 5, minGapMs: 60_000, now: clock.now, setTimer: clock.setTimer, clearTimer: clock.clearTimer });
  assert.equal((await r.refresh({ manual: true })).throttled, false);
  await clock.advance(59_000);
  const t = await r.refresh({ manual: true });
  assert.deepEqual([t.throttled, t.result, n], [true, 1, 1], "throttled: the kept result, no run");
  assert.equal((await r.refresh()).result, 2, "a background (non-manual) run is not throttled");
  await clock.advance(61_000);
  assert.equal((await r.refresh({ manual: true })).result, 3);
  // start after a run: the first background run is one interval after it
  r.start();
  assert.equal(clock.all()[0].at, clock.now() + 3_600_000);
  r.setInterval(600_000);
  assert.equal(clock.count(), 1, "still one timer");
  assert.equal(clock.all()[0].at, clock.now() + 600_000, "a new interval applies from the last run");
  for (const bad of [0, -5, Number.NaN, 600_000]) r.setInterval(bad);
  assert.equal(r.interval(), 600_000);
  assert.equal(r.pending(), true);
  r.stop();
  assert.equal(r.pending(), false);
  // bounds of the settings
  assert.equal(intervalMinutes("machine", "30"), 30);
  assert.equal(intervalMinutes("machine", "4"), BOUNDS.machine[2], "below the bound: the default");
  assert.equal(intervalMinutes("repos", "10"), 180, "GitHub: never more often than every 30 minutes");
  assert.equal(intervalMinutes("repos", "1440"), 1440);
  for (const bad of ["", "abc", "1e3", " 60", "99999", undefined, 60]) assert.equal(intervalMinutes("repos", bad), 180, String(bad));
});

// ---------- confirmations: reading and counting ----------

const stateDir = () => {
  const d = mkdtempSync(join(tmpdir(), "studio-console-confirm-"));
  chmodSync(d, 0o700);
  return d;
};
const record = (checkId, confirmedAt, days = 90, reason = "admin-only") =>
  C.buildRecord({ repo: REPO, ownerId: OWNER_ID, repoId: REPO_ID, checkId, reason, defaultBranch: "main", catalogue, confirmedAt: new Date(confirmedAt), days });
const confirmedCheck = (rec, over = {}) => ({ id: rec.checkId, title: catalogue[rec.checkId].title, status: "manual", reason: rec.reason, confirmable: true, detail: "Checked by hand", fix: { steps: ["Open it"], url: `https://github.com/${REPO}/settings/security_analysis` }, confirmation: { confirmedAt: rec.confirmedAt, expiresAt: rec.expiresAt }, ...over });

test("confirmations: only a valid record for the same repository id, check and dates counts; anything else needs you", () => {
  const now = Date.now();
  const dir = stateDir();
  const good = record("secret-scanning", now - DAY);
  const soon = record("push-protection", now - 80 * DAY); // 10 days left
  C.writeRecord(dir, good, now);
  C.writeRecord(dir, soon, now);
  const verify = createConfirmationReader({ stateDir: dir });
  assert.equal(verify(REPO_ID, "secret-scanning", good.expiresAt, good.confirmedAt), true);
  assert.equal(verify(REPO_ID, "secret-scanning", good.expiresAt), true, "the slim summary has no confirmedAt");
  assert.equal(verify(REPO_ID + 1, "secret-scanning", good.expiresAt), false, "another repository id");
  assert.equal(verify(REPO_ID, "secret-scanning", soon.expiresAt), false, "other dates");
  assert.equal(verify(REPO_ID, "secret-scanning", good.expiresAt, soon.confirmedAt), false);
  for (const bad of [[0, "x", "y"], ["4242", "secret-scanning", good.expiresAt], [REPO_ID, 5, good.expiresAt], [REPO_ID, "secret-scanning", null]]) assert.equal(verify(...bad), false);
  assert.equal(createConfirmationReader({ stateDir: null })(REPO_ID, "secret-scanning", good.expiresAt), false, "no state folder: nothing is confirmed");
  assert.equal(createConfirmationReader({ stateDir: "relative/dir" })(REPO_ID, "secret-scanning", good.expiresAt), false);
  assert.equal(createConfirmationReader({ stateDir: dir, load: () => { throw new Error("x"); } })(REPO_ID, "secret-scanning", good.expiresAt), false, "a reader error confirms nothing");

  const c = confirmationOf(confirmedCheck(good), { repoId: REPO_ID, verify, now });
  assert.deepEqual(c, { confirmedAt: good.confirmedAt, expiresAt: good.expiresAt, daysLeft: 89, soon: false });
  assert.equal(confirmationOf(confirmedCheck(soon), { repoId: REPO_ID, verify, now }).soon, true);
  // the result's claim alone never counts
  const claims = [
    confirmedCheck(good, { status: "warn" }),
    confirmedCheck(good, { reason: "read-failed" }),
    confirmedCheck(good, { confirmation: null }),
    confirmedCheck(good, { confirmation: { confirmedAt: good.confirmedAt, expiresAt: "soon" } }),
    confirmedCheck(good, { confirmation: { confirmedAt: good.expiresAt, expiresAt: good.confirmedAt } }),
    confirmedCheck(good, { id: "push-protection" }),
  ];
  for (const x of claims) assert.equal(confirmationOf(x, { repoId: REPO_ID, verify, now }), null, JSON.stringify(x).slice(0, 90));
  assert.equal(confirmationOf(confirmedCheck(good), { repoId: REPO_ID, verify, now: Date.parse(good.expiresAt) }), null, "expired by now");
  assert.equal(confirmationOf(confirmedCheck(good), { repoId: REPO_ID, verify: null, now }), null);
  assert.equal(confirmationOf(null), null);
  assert.equal(confirmableOf({ status: "manual", confirmable: true, reason: "admin-only-404" }), true);
  assert.equal(confirmableOf({ status: "manual", confirmable: true, reason: "read-failed" }), false);
  assert.equal(confirmableOf({ status: "manual", confirmable: "yes", reason: "admin-only" }), false);

  // forged: a record with a broken fingerprint, and a good one with the wrong mode, are ignored by the reader
  const forged = { ...record("dependabot-alerts", now - DAY, 90, "admin-only-404"), fingerprint: "0".repeat(64) };
  writeFileSync(join(dir, "director", "confirmations", `${forged.id}.json`), JSON.stringify(forged), { mode: 0o600 });
  const loose = record("ruleset-bypass", now - DAY);
  writeFileSync(join(dir, "director", "confirmations", `${loose.id}.json`), JSON.stringify(loose), { mode: 0o644 });
  chmodSync(join(dir, "director", "confirmations", `${loose.id}.json`), 0o644);
  const fresh = createConfirmationReader({ stateDir: dir });
  assert.equal(fresh(REPO_ID, "dependabot-alerts", forged.expiresAt), false, "forged fingerprint");
  assert.equal(fresh(REPO_ID, "ruleset-bypass", loose.expiresAt), false, "mode 644");
  assert.equal(fresh(REPO_ID, "secret-scanning", good.expiresAt), true);

  // cleared after the check: gone once the short read cache has passed
  let t = now;
  const timed = createConfirmationReader({ stateDir: dir, now: () => t, ttlMs: 1000 });
  assert.equal(timed(REPO_ID, "secret-scanning", good.expiresAt), true);
  C.clearRecord(dir, good.id, now);
  assert.equal(timed(REPO_ID, "secret-scanning", good.expiresAt), true, "read at most once a second");
  t += 1000;
  assert.equal(timed(REPO_ID, "secret-scanning", good.expiresAt), false, "a cleared confirmation needs you again");
});

test("counts: confirmed leaves needs you, expiring soon is also a warning; the board recomputes as time passes", () => {
  const now = Date.now();
  const dir = stateDir();
  const good = record("secret-scanning", now - DAY);
  const soon = record("push-protection", now - 80 * DAY);
  C.writeRecord(dir, good, now);
  C.writeRecord(dir, soon, now);
  const verify = createConfirmationReader({ stateDir: dir, ttlMs: 0 });
  const forgedClaim = confirmedCheck(record("dependabot-alerts", now - DAY, 90, "admin-only-404")); // no record on disk
  const checks = [confirmedCheck(good), confirmedCheck(soon), forgedClaim, { id: "access", status: "pass", title: "Access" }, { id: "main-runs", status: "manual", reason: "read-failed", title: "PRs" }];
  const list = normaliseChecks(checks, "repo", { confirmedOf: (c) => confirmationOf(c, { repoId: REPO_ID, verify, now }), confirmableOf });
  assert.deepEqual(list.map((c) => [c.id, c.status, c.needsYou, Boolean(c.confirmed), c.confirmable]), [
    ["secret-scanning", "pass", false, true, false],
    ["push-protection", "warn", false, true, false],
    ["dependabot-alerts", "manual", true, false, true],
    ["access", "pass", false, false, false],
    ["main-runs", "manual", true, false, false],
  ]);
  const counts = countChecks(list);
  assert.deepEqual(counts, { pass: 1, warn: 1, fail: 0, manual: 2, info: 0, confirmed: 2 });
  assert.equal(summarySentence(counts, list.length), "1 warning. 2 need you. 1 passed, 2 confirmed by you.");
  assert.equal(summarySentence({ pass: 3, warn: 0, fail: 0, manual: 0, info: 0, confirmed: 2 }, 5), "All 3 checks passed and 2 confirmed by you. Nothing needs you.");
  assert.deepEqual(list.filter((c) => matches(c, "confirmed")).map((c) => c.id), ["secret-scanning", "push-protection"]);
  assert.deepEqual(list.filter((c) => matches(c, "pass")).map((c) => c.id), ["access"]);
  assert.deepEqual(list.filter((c) => matches(c, "warn")).map((c) => c.id), ["push-protection"]);
  assert.equal(parseFilter("confirmed"), "", "This machine has no Confirmed filter");
  assert.equal(parseFilter("confirmed", REPO_FILTERS), "confirmed");
  assert.equal(normaliseChecks([confirmedCheck(good)], "machine", { confirmedOf: () => ({ soon: false }) })[0].confirmed, null, "never on This machine");

  // the board: from the full report and from the slim summary
  let t = now;
  const board = createStatusBoard({ now: () => t, verify });
  board.setManaged([REPO, "example-org/other"]);
  board.recordRepos({ at: new Date(now).toISOString(), repos: [{ repo: REPO, repoId: REPO_ID, checks }] }, now);
  let area = board.view().areas[1];
  assert.deepEqual(area.counts, { pass: 1, warn: 1, fail: 0, manual: 2, info: 0, confirmed: 2 });
  assert.equal(area.status, "warn");
  assert.deepEqual(summaryConfirmations(checks).map((x) => x.checkId), ["secret-scanning", "push-protection", "dependabot-alerts"], "kept, but only counted when verified");
  // the expiring one expires: it needs you again (and is no longer a warning for expiring)
  t = Date.parse(soon.expiresAt);
  area = board.view().areas[1];
  assert.deepEqual([area.counts.manual, area.counts.confirmed, area.counts.warn], [3, 1, 0]);
  // only confirmed and passing: green
  const green = createStatusBoard({ now: () => now, verify });
  green.setManaged([REPO]);
  green.seedRepos({ at: new Date(now).toISOString(), repos: [{ repo: REPO, repoId: REPO_ID, counts: { pass: 3, manual: 1, confirmed: 1 }, confirmations: [{ checkId: "secret-scanning", expiresAt: good.expiresAt }] }] });
  assert.equal(green.view().areas[1].status, "pass", "a confirmed check is not needs you");
  assert.equal(green.view().areas[1].counts.confirmed, 1);
  // the slim summary's claim without a record: needs you
  const seeded = createStatusBoard({ now: () => now, verify });
  seeded.setManaged([REPO]);
  seeded.seedRepos({ at: new Date(now).toISOString(), repos: [{ repo: REPO, repoId: REPO_ID, counts: { pass: 3, manual: 1 }, confirmations: [{ checkId: "dependabot-alerts", expiresAt: good.expiresAt }] }] });
  assert.equal(seeded.view().areas[1].status, "warn");
  assert.deepEqual(effectiveCounts({ counts: { manual: 0 }, confirmations: [{ checkId: "secret-scanning", expiresAt: good.expiresAt }], repoId: REPO_ID }, { verify, now }).confirmed, 0, "never more confirmed than manual");
  assert.deepEqual(held({ checkId: "x", expiresAt: "junk" }, { repoId: REPO_ID, verify, now }), { counted: false, soon: false });
  assert.deepEqual(held({ checkId: "secret-scanning", expiresAt: good.expiresAt }, { repoId: REPO_ID, verify: null, now }), { counted: false, soon: false });
});

test("rendering: Confirmed by the Director with dates; expires soon with Renew; unconfirmed with Mark as checked; hostile text escaped", () => {
  // One row at a time: the catalogue without page names, so nothing is grouped (grouping has its own tests).
  const flat = Object.fromEntries(Object.entries(catalogue).map(([k, v]) => [k, Object.fromEntries(Object.entries(v).filter(([f]) => f !== "page"))]));
  const now = Date.now();
  const dir = stateDir();
  const good = record("secret-scanning", now - DAY);
  const soon = record("push-protection", now - 80 * DAY);
  C.writeRecord(dir, good, now);
  C.writeRecord(dir, soon, now);
  const verify = createConfirmationReader({ stateDir: dir });
  const forged = confirmedCheck(record("dependabot-alerts", now - DAY, 90, "admin-only-404"), { title: '<img src=x onerror="1">' });
  const entry = { repo: REPO, kind: "product", repoId: REPO_ID, checks: [confirmedCheck(good), confirmedCheck(soon), forged, { id: "access", status: "pass", title: "Access", fix: { steps: [] } }] };
  const ctx = { csrf: "c".repeat(64), cli: "studio" };
  const html = repoPage(REPO, entry, ctx, flat, { at: now, now, verify });
  const row = (id) => new RegExp(`<li data-status="[^"]*"[^>]* data-key="${id}" id="check-${id}">[^]*?</details></li>`).exec(html)[0];
  // confirmed: the check badge "Confirmed", the Director mark (the design system's person icon), the dates
  const g = row("secret-scanning");
  assert.match(g, /^<li data-status="pass" data-confirmed data-key="secret-scanning" id="check-secret-scanning">/);
  assert.match(g, /<span class="ob-badge ob-badge--success"><svg class="ob-icon" aria-hidden="true"><use href="#ob-icon-pass"\/><\/svg>Confirmed<\/span>/);
  assert.match(g, /<span class="ob-check__meta"><span class="ob-badge ob-badge--info"><svg class="ob-icon" aria-hidden="true"><use href="#ob-icon-user"\/><\/svg>Confirmed by the Director<\/span><\/span>/);
  assert.match(g, new RegExp(`<h3 class="ob-check__heading">Confirmed by the Director</h3><p class="studio-confirmed">Confirmed on <time datetime="${good.confirmedAt}">[^<]+</time>, expires <time datetime="${good.expiresAt}">[^<]+</time>\\.</p>`));
  assert.doesNotMatch(g, /Renew|confirm repo|How to fix it/, "nothing to do while it holds");
  assert.match(g, /Open the GitHub settings page/);
  // expiring within 14 days: a warning, "Expires soon", and the renew command with Copy
  const s = row("push-protection");
  assert.match(s, /^<li data-status="warn" data-confirmed data-key="push-protection" id="check-push-protection">/);
  assert.match(s, /<\/svg>Expires soon<\/span>/);
  assert.match(s, /That is in 10 days: check it again on GitHub and renew it\./);
  const form = (id, label) => new RegExp(`<p>Check it on GitHub first, then mark it here\\. It counts for 90 days\\.</p>\\n<form method="post" action="/repos/confirm" class="ob-cluster studio-confirm-form"><input type="hidden" name="csrf" value="${"c".repeat(64)}"><input type="hidden" name="repo" value="example-org/example-repo"><input type="hidden" name="check" value="${id}"><input type="hidden" name="status" value=""><button type="submit" class="ob-button ob-button--primary">${label}</button><a class="ob-link" href="https://github\\.com/[^"]+"[^>]*>Open the GitHub settings page`);
  assert.match(s, form("push-protection", "Renew"));
  assert.equal(s.split("Open the GitHub settings page").length, 2, "the link once, next to the button");
  // no valid record: needs you, with the command to confirm it
  const f = row("dependabot-alerts");
  assert.match(f, /^<li data-status="manual" data-needs-you data-key="dependabot-alerts" id="check-dependabot-alerts">/);
  assert.match(f, /<h3 class="ob-check__heading">Checked it yourself\?<\/h3>/);
  assert.match(f, form("dependabot-alerts", "Mark as checked"));
  assert.equal(f.split("Open the GitHub settings page").length, 2);
  assert.doesNotMatch(f, /Confirmed by the Director/);
  assert.ok(!html.includes("<img src=x") && html.includes("&lt;img src=x onerror=&quot;1&quot;&gt;"));
  // the tiles: five, with Confirmed; the sentence
  assert.match(html, /data-filter-value="confirmed" data-filter-note="checks you confirmed" class="ob-stat" aria-pressed="false"><span class="ob-stat__label">Confirmed<\/span><span class="ob-stat__value">2<\/span>/);
  assert.match(html, /data-filter-value="manual"[^>]*>[^]*?<span class="ob-stat__value">1<\/span>/);
  assert.match(html, /1 warning\. 1 needs you\. 1 passed, 2 confirmed by you\./);
  // the Confirmed filter, server side
  const filtered = repoParts(entry, ctx, flat, { repo: REPO, filter: "confirmed", now, verify }).list;
  assert.match(filtered, /<li data-status="manual" data-needs-you data-key="dependabot-alerts" id="check-dependabot-alerts" hidden>/);
  assert.match(filtered, /<li data-status="pass" data-confirmed data-key="secret-scanning" id="check-secret-scanning">/);
  assert.match(filtered, /Showing checks you confirmed only\./);
  // without a CSRF token there is no form (only the settings link); without a state folder nothing is confirmed
  const bare = repoPage(REPO, entry, {}, flat, { now });
  assert.doesNotMatch(bare, /action="\/repos\/confirm"/);
  assert.match(bare, /Open the GitHub settings page/);
  assert.doesNotMatch(repoPage(REPO, entry, ctx, flat, { now }), /data-confirmed/, "no verify: nothing confirmed");
  // the Console offers Mark as checked and Renew, never Clear
  assert.equal(html.match(/<form method="post" action="\/repos\/confirm"/g).length, 2);
  assert.doesNotMatch(html, /Clear/);
});

test("overview, pointer rows and the menu count confirmed checks apart from needs you", () => {
  const now = Date.parse("2026-12-29T12:00:00Z");
  const view = {
    now,
    overall: "pass",
    areas: [
      { key: "machine", label: "This machine", href: "/health/machine", state: "checking", status: "unknown", counts: null, at: null },
      { key: `repo:${REPO}`, repo: REPO, label: "example-repo", href: `/health/repos/${REPO}`, state: "fresh", status: "pass", at: now - 60_000, counts: { pass: 20, warn: 0, fail: 0, manual: 0, info: 1, confirmed: 2 } },
      { key: "repo:a/b", repo: "a/b", label: "b", href: "/health/repos/a/b", state: "stale", status: "unknown", at: now - 3_600_000, failedAt: now - 60_000, error: "The repository check timed out.", counts: { pass: 1, warn: 0, fail: 0, manual: 1, info: 0, confirmed: 0 } },
    ],
  };
  const html = overviewPage(view, { csrf: "c" });
  assert.match(html, /<dl class="studio-counts">[^]*<div data-status="manual"><dt>Needs you<\/dt><dd>0<\/dd><\/div><\/dl><p class="ob-text-secondary studio-counts__confirmed" data-status="confirmed">2 confirmed by you<\/p>/);
  assert.match(html, /<ul class="studio-area-cards" data-health-pending="machine">/, "the overview waits for the area being checked");
  assert.match(html, /<\/svg>Checking<\/span>[^]*The first check since the Console started is running\./);
  assert.match(html, /Out of date: the last check did not finish \(1 minute ago\): The repository check timed out\. Last result from <time datetime="2026-12-29T11:00:00.000Z"/);
  // right after start: "Not checked yet" areas of a kind whose first run is about to start wait for it too
  const early = { ...view, areas: [{ ...view.areas[0], state: "missing" }, { ...view.areas[1], state: "missing", counts: null }, view.areas[2]] };
  assert.match(overviewPage(early, { csrf: "c" }, { waiting: ["machine", "repos"] }), /<ul class="studio-area-cards" data-health-pending="machine repos">/);
  assert.match(overviewPage(early, { csrf: "c" }, { waiting: ["machine"] }), /<ul class="studio-area-cards" data-health-pending="machine">/);
  assert.match(overviewPage(early, { csrf: "c" }), /<ul class="studio-area-cards">/, "a kind that already has a result never waits (a repository missing from it stays not checked)");
  assert.equal(overviewSentence(view), "Everything with a recent result is healthy. 2 areas have no recent result.");
  const nav = navMenu("health", view);
  assert.match(nav, /This machine<span class="ob-nav__status ob-nav__status--unknown" role="img" aria-label="Checking now">/);
  assert.match(nav, /example-repo<span class="ob-nav__status ob-nav__status--ok" role="img" aria-label="All good, checked 1 minute ago">/);
  assert.match(nav, />b<span class="ob-nav__status ob-nav__status--unknown" role="img" aria-label="Out of date: the last check did not finish, last result 1 hour ago">/);
  // This machine's pointer rows use the Console's own (verified) result over doctor's summary line
  const pointers = [{ kind: "pointer", href: `/health/repos/${REPO}`, status: "warn", manual: true, title: `repository ${REPO}: 2 need you`, checkedAt: new Date(now - 7_200_000).toISOString() }];
  const rows = pointerList(pointers, { now, freshMs: 3_600_000, areas: view.areas });
  assert.match(rows, /<\/svg>All good<\/span><span class="studio-pointer__counts">all 20 pass, 2 confirmed by you<\/span>/);
  assert.match(pointerList(pointers, { now, freshMs: 3 * 3_600_000 }), /Needs you[^]*2 need you/, "no Console result: doctor's line");
  assert.equal(countsSummary({ fail: 1, warn: 2, manual: 1, pass: 3, confirmed: 1 }), "1 failing, 2 warnings, 1 needs you, 1 confirmed by you");
  assert.equal(countsSummary({ manual: 2 }), "2 need you");
});

test("pending and failed pages before the first result", () => {
  const ctx = { csrf: "c".repeat(64), cli: "studio" };
  const p = machinePending(ctx);
  assert.match(p, /<div class="ob-card ob-card__body studio-pending" data-health-pending="machine">\n<p class="studio-pending__title"><span class="ob-spinner" role="status" aria-label="Checking"><\/span>Checking this machine…<\/p>/);
  assert.match(p, /<a class="ob-link ob-link--plain" href="\/health\/machine" data-pending-reload>Reload<\/a>/, "without script: a link that reloads");
  assert.match(p, /action="\/health\/machine\/recheck"/);
  assert.match(repoPending(REPO, ctx), /data-health-pending="repos"[^]*href="\/health\/repos\/example-org\/example-repo" data-pending-reload/);
  const f = machineFailed("The health check timed out.", ctx);
  assert.match(f, /<div class="ob-callout ob-callout--danger" role="alert">[^]*Health check failed[^]*The health check timed out\.[^]*studio doctor/);
  assert.match(f, />Check again<\/button>/);
  assert.match(repoFailed(REPO, "<b>x</b>", ctx), /&lt;b&gt;x&lt;\/b&gt;[^]*studio repo check example-org\/example-repo/);
  assert.equal(staleNotice(null, 1), "");
  assert.match(staleNotice({ at: 2000, error: "<i>" }, 1000, 3000), /did not finish \(just now\): &lt;i&gt; These results are from just now\./);
});

test("client: the status answer has a fixed shape; pending kinds; when the wait is over", () => {
  const good = { machine: { state: "ready", running: false, checkedAt: "x", failedAt: null }, repos: { state: "checking", running: true, checkedAt: null, failedAt: null } };
  assert.deepEqual(client.readStatus(good), { machine: { state: "ready", running: false }, repos: { state: "checking", running: true } });
  for (const bad of [null, "x", {}, { machine: good.machine }, { ...good, repos: { state: "odd", running: false } }, { ...good, repos: { state: "ready", running: "no" } }]) assert.equal(client.readStatus(bad), null);
  assert.deepEqual(client.pendingKinds("machine  repos machine <x> __proto__"), ["machine", "repos"]);
  assert.deepEqual(client.pendingKinds(undefined), []);
  const st = client.readStatus(good);
  assert.equal(client.pendingDone(st, ["machine"]), true);
  assert.equal(client.pendingDone(st, ["machine", "repos"]), false);
  assert.equal(client.pendingDone({ machine: { state: "waiting", running: false } }, ["machine"]), false);
  assert.equal(client.pendingDone({ machine: { state: "failed", running: false } }, ["machine"]), true, "a failed first run also ends the wait (the page shows why)");
  assert.equal(client.pendingDone(null, ["machine"]), false);
  assert.equal(client.pendingDone(st, []), false);
  // the browser side: polls at low priority, only the status endpoint, then loads the same page without a reload
  const app = readFileSync(new URL("../dashboard/app.js", import.meta.url), "utf8");
  const wait = /async function waitForResult\(m, kinds, part\) \{[^]*?\n\}\n/.exec(app)[0];
  assert.match(wait, /fetch\("\/health\/status", \{ headers: \{ Accept: "application\/json" \}, credentials: "same-origin", redirect: "error", cache: "no-store", priority: "low" \}\)/);
  assert.match(wait, /document\.visibilityState !== "hidden"/, "no polling while the tab is hidden");
  const load = /async function loadInPlace\(part\) \{[^]*?\n\}\n/.exec(app)[0];
  assert.match(load, /new DOMParser\(\)\.parseFromString\(await res\.text\(\), "text\/html"\)/);
  assert.match(load, /main\.replaceChildren\(\.\.\.fresh\.childNodes\)/);
  assert.doesNotMatch(app, /location\.reload\(\);\n\s*\}\n\s*async function waitForResult/, "no full reload");
});

// ---------- the server: status endpoint, background start, confirmations end to end ----------

let dir, server, port, cookie, confirmations;
const now0 = Date.now();
const good0 = record("secret-scanning", now0 - DAY);
const soon0 = record("push-protection", now0 - 80 * DAY);
const forged0 = record("dependabot-alerts", now0 - DAY, 90, "admin-only-404");

function writeStub() {
  const stub = join(dir, "studio");
  writeFileSync(stub, `#!/usr/bin/env node
const fs = require("node:fs");
const s = JSON.parse(fs.readFileSync(${JSON.stringify(join(dir, "scenario.json"))}, "utf8"));
const a = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(join(dir, "calls.log"))}, a.join(" ") + "\\n");
const out = (v) => setTimeout(() => process.stdout.write(typeof v === "string" ? v : JSON.stringify(v)), s.slowMs || 0);
if (a[0] === "doctor") out(s.doctorBroken ? "nope" : { version: "v", os: "linux", checks: [{ id: "os", group: "machine", status: "pass", title: "ok" }] });
else if (a[0] === "repo") out(s.repos);
else if (a[0] === "config" && a[1] === "list") out([
  { key: "STUDIO_REPOS", kind: "repos", value: ${JSON.stringify(REPO)}, default: "", allowed: null, description: "Repos", cliOnly: true },
  { key: "STUDIO_HEALTH_MACHINE_MINUTES", kind: "enum", value: s.machineMinutes || "30", default: "30", allowed: ["15", "30"], description: "m", cliOnly: false },
  { key: "STUDIO_HEALTH_REPOS_MINUTES", kind: "enum", value: s.reposMinutes || "180", default: "180", allowed: ["60", "180"], description: "r", cliOnly: false },
]);
else process.exit(9);
`);
  chmodSync(stub, 0o755);
}
const report = () => ({
  at: new Date().toISOString(),
  repos: [{ repo: REPO, kind: "product", repoId: REPO_ID, ownerId: OWNER_ID, defaultBranch: "main", status: "pass", counts: {}, checks: [confirmedCheck(good0), confirmedCheck(soon0), confirmedCheck(forged0), { id: "access", status: "pass", title: "Access", fix: { steps: [] } }] }],
});
const scenario = (extra = {}) => writeFileSync(join(dir, "scenario.json"), JSON.stringify({ repos: report(), ...extra }));
const calls = () => readFileSync(join(dir, "calls.log"), "utf8").split("\n").filter(Boolean);

function request(path, { method = "GET", headers = {}, p = port } = {}) {
  return new Promise((resolve, reject) => {
    const all = { Host: `127.0.0.1:${p}`, Cookie: cookie, ...headers };
    for (const k of Object.keys(all)) if (all[k] === undefined) delete all[k];
    const req = http.request({ host: "127.0.0.1", port: p, path, method, headers: all }, (res) => {
      let data = "";
      res.setEncoding("utf8");
      res.on("data", (c) => (data += c));
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: data }));
    });
    req.on("error", reject);
    req.end();
  });
}
const harnessStatus = async () => ({ branch: "main", clean: true, commit: "abc1234", date: "2026-12-28", ahead: 0, behind: 0 });

before(async () => {
  dir = mkdtempSync(join(tmpdir(), "studio-console-bg-"));
  confirmations = stateDir();
  C.writeRecord(confirmations, good0, now0);
  C.writeRecord(confirmations, soon0, now0);
  // a forged record for the third check: a valid shape with a fingerprint that does not match its payload
  mkdirSync(join(confirmations, "director", "confirmations"), { recursive: true });
  writeFileSync(join(confirmations, "director", "confirmations", `${forged0.id}.json`), JSON.stringify({ ...forged0, fingerprint: "f".repeat(64) }), { mode: 0o600 });
  writeStub();
  scenario();
  server = createServer({ studioBin: join(dir, "studio"), harnessStatus, stateDir: confirmations, studioCommand: () => "studio", repoRecheckMs: 0 });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  port = server.address().port;
  const login = await request(`/?k=${server.launchKey}`, { headers: { Cookie: undefined } });
  cookie = login.headers["set-cookie"][0].split(";")[0];
});
after(() => server.close());

test("status endpoint: GET with the session only, same-origin, states and times only", async () => {
  assert.equal((await request("/health/status", { headers: { Cookie: undefined } })).status, 401, "needs the session");
  for (const site of ["cross-site", "same-site"]) assert.equal((await request("/health/status", { headers: { "Sec-Fetch-Site": site } })).status, 403, site);
  assert.equal((await request("/health/status", { method: "POST", headers: { Origin: `http://127.0.0.1:${port}` } })).status, 405);
  assert.equal((await request("/health/status", { headers: { Host: "evil.example" } })).status, 421);
  let r = await request("/health/status", { headers: { "Sec-Fetch-Site": "same-origin" } });
  assert.equal(r.status, 200);
  assert.match(r.headers["content-type"], /^application\/json/);
  assert.equal(r.headers["cache-control"], "no-store");
  assert.deepEqual(JSON.parse(r.body), { machine: { state: "waiting", running: false, checkedAt: null, failedAt: null }, repos: { state: "waiting", running: false, checkedAt: null, failedAt: null } });
  const n = calls().length;
  for (let i = 0; i < 5; i++) await request("/health/status");
  assert.equal(calls().length, n, "asking never starts a check");
  // the overview right after start: both first runs are about to start, so it waits for them
  assert.match((await request("/health")).body, /<ul class="studio-area-cards" data-health-pending="machine repos">/);
  scenario({ slowMs: 300 });
  const page = await request(`/health/repos/${REPO}`); // the first view starts the check
  assert.match(page.body, /data-health-pending="repos"/);
  r = JSON.parse((await request("/health/status")).body);
  assert.deepEqual(r.repos, { state: "checking", running: true, checkedAt: null, failedAt: null });
  while (server.health.repos.snapshot().running) await sleep(10);
  r = JSON.parse((await request("/health/status")).body);
  assert.equal(r.repos.state, "ready");
  assert.match(r.repos.checkedAt, /^\d{4}-\d{2}-\d{2}T/);
  const text = JSON.stringify(r);
  assert.ok(!text.includes(dir) && !text.includes(confirmations) && !text.includes("/Users") && !text.includes("example-org"), "no paths, names or results");
  assert.deepEqual(Object.keys(r.repos).sort(), ["checkedAt", "failedAt", "running", "state"]);
  scenario();
});

test("confirmations end to end: repository page, menu and overview; forged and missing records stay needs you", async () => {
  await server.health.repos.refresh();
  const b = (await request(`/health/repos/${REPO}`)).body;
  assert.match(b, /<li class="studio-page-check" data-status="pass" data-confirmed data-key="secret-scanning" id="check-secret-scanning">[^]*?Confirmed by the Director<\/span>/);
  assert.match(b, /<li class="studio-page-check" data-status="warn" data-confirmed data-key="push-protection" id="check-push-protection">[^]*?Expires soon[^]*?name="check" value="push-protection"><input type="hidden" name="status" value=""><button type="submit" class="ob-button ob-button--primary">Renew<\/button>/);
  assert.match(b, /<li class="studio-page-check" data-status="manual" data-needs-you data-key="dependabot-alerts" id="check-dependabot-alerts">/, "a forged record is ignored");
  assert.match(b, /1 warning\. 1 needs you\. 1 passed, 2 confirmed by you\./);
  // the menu: amber (one needs you, one expiring); the overview card counts it apart
  assert.match(b, /example-repo<span class="ob-nav__status ob-nav__status--warn" role="img" aria-label="Needs attention, checked just now">/);
  const o = (await request("/health")).body;
  assert.match(o, /<div data-status="manual"><dt>Needs you<\/dt><dd>1<\/dd><\/div><\/dl><p class="ob-text-secondary studio-counts__confirmed" data-status="confirmed">2 confirmed by you<\/p>/);
  // the record of the expiring check is cleared by the Director: it needs you again on the next page view
  C.clearRecord(confirmations, soon0.id, Date.now());
  await sleep(2100); // the reader reads the records at most every 2 seconds
  const after2 = (await request(`/health/repos/${REPO}`)).body;
  assert.match(after2, /<li class="studio-page-check" data-status="manual" data-needs-you data-key="push-protection" id="check-push-protection">/);
  assert.match(after2, /2 need you\. 1 passed, 1 confirmed by you\./);
  C.writeRecord(confirmations, soon0, now0);
});

test("background: startBackground runs both checks shortly after start, reads the intervals from Settings, close stops the timers", async () => {
  const s = createServer({ studioBin: join(dir, "studio"), harnessStatus, studioCommand: () => "studio", firstDelays: { machine: 10, repos: 20 } });
  scenario({ machineMinutes: "15", reposMinutes: "60" });
  try {
    await new Promise((r) => s.listen(0, "127.0.0.1", r));
    await sleep(200); // the settings are read when it starts listening
    assert.equal(s.health.machine.interval(), 15 * 60_000, "from STUDIO_HEALTH_MACHINE_MINUTES");
    assert.equal(s.health.repos.interval(), 60 * 60_000);
    s.startBackground();
    for (let i = 0; i < 200 && !(s.health.machine.snapshot().result && s.health.repos.snapshot().result); i++) await sleep(10);
    assert.ok(s.health.machine.snapshot().result, "machine checked in the background");
    assert.ok(s.health.repos.snapshot().result, "repositories checked in the background");
    assert.ok(s.health.machine.pending() && s.health.repos.pending(), "the next runs are scheduled");
  } finally {
    await new Promise((r) => s.close(r));
    scenario();
  }
  assert.equal(s.health.machine.pending() || s.health.repos.pending(), false, "closing stops the timers");
});

test("a failed first doctor run: the page says why and offers Check again; a page view never repeats it", async () => {
  scenario({ doctorBroken: true });
  const s = createServer({ studioBin: join(dir, "studio"), harnessStatus, studioCommand: () => "studio" });
  try {
    await new Promise((r) => s.listen(0, "127.0.0.1", r));
    const p = s.address().port;
    const login = await request(`/?k=${s.launchKey}`, { headers: { Cookie: undefined }, p });
    const ck = login.headers["set-cookie"][0].split(";")[0];
    const first = await request("/health/machine", { headers: { Cookie: ck }, p });
    assert.match(first.body, /data-health-pending="machine"/);
    while (s.health.machine.snapshot().running) await sleep(10);
    const n = calls().filter((c) => c === "doctor --json").length;
    const failed = await request("/health/machine", { headers: { Cookie: ck }, p });
    assert.equal(failed.status, 502);
    assert.match(failed.body, /Health check failed[^]*The health check did not return a valid result\./);
    assert.equal(calls().filter((c) => c === "doctor --json").length, n);
    assert.match((await request("/health/status", { headers: { Cookie: ck }, p })).body, /"machine":\{"state":"failed","running":false,"checkedAt":null,"failedAt":"/);
  } finally {
    s.close();
    scenario();
  }
});
