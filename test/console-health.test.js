// Studio Console Health section: routes and redirects, hostile parameters, the menu's status
// indicators (from cached results only), server-side filters, the in-place re-check (JSON), the
// framing rule for the design system gallery, and the client helpers in console-client.js.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { spawn } from "node:child_process";
import { chmodSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createServer } from "../dashboard/server.js";
import { createStatusBoard, countsOf, statusOfCounts, overallStatus, shortNames, cleanCounts } from "../dashboard/health-status.js";
import { navMenu, areaTitle, indicator } from "../dashboard/pages.js";
import { machinePage, overviewPage, overviewSentence } from "../dashboard/health-pages.js";
import { parseFilter as serverFilter, normaliseChecks, countChecks, summarySentence, catalogueEntry } from "../dashboard/health-ui.js";
import * as client from "../dashboard/console-client.js";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const reEsc = (t) => t.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&");
// A menu entry with its status (the design system's ob-nav__status: an icon with the status in words).
const NAV = (href, label, status, title, current = false) =>
  new RegExp(`<a class="ob-nav__link" href="${reEsc(href)}"${current ? ' aria-current="page"' : ""}>${label}<span class="ob-nav__status ob-nav__status--${status}" role="img" aria-label="${title}">`);
const REPO = "example-org/example-repo";
const DOCTOR = {
  version: "studio abc1234 (2026-01-01)",
  os: "linux",
  checks: [
    { id: "os", group: "machine", status: "info", title: "os: linux", detail: "", fix: "", manual: false },
    { id: "gh-auth", group: "github", status: "fail", title: "gh not authenticated", detail: "", fix: "gh auth login", manual: true },
    { id: "brew-bundle", group: "machine", status: "fail", title: "brew bundle not satisfied", detail: "", fix: "bin/studio update", manual: false },
    { id: "tailscale", group: "machine", status: "warn", title: "Tailscale not connected", detail: "", fix: "open Tailscale and sign in", manual: true },
    { id: "model-qwen3-coder-30b", group: "local-models", status: "pass", title: "model installed", detail: "", fix: "", manual: false },
  ],
};
const repoReport = () => ({ at: new Date().toISOString(), repos: [{ repo: REPO, kind: "product", status: "warn", counts: {}, checks: [{ id: "workflows-current", status: "warn", title: "Workflows behind", detail: "", fix: { steps: ["Update"] } }, { id: "access", status: "pass", title: "Access", detail: "", fix: { steps: [] } }] }] });

let dir, server, port, cookie;
const spawns = [];
const spy = (bin, args, opts) => {
  spawns.push(args.join(" "));
  return spawn(bin, args, opts);
};

function writeStub() {
  const stub = join(dir, "studio");
  writeFileSync(stub, `#!/usr/bin/env node
const fs = require("node:fs");
const s = JSON.parse(fs.readFileSync(${JSON.stringify(join(dir, "scenario.json"))}, "utf8"));
const a = process.argv.slice(2);
const out = (v, code = 0) => setTimeout(() => { process.stdout.write(typeof v === "string" ? v : JSON.stringify(v)); process.exitCode = code; }, s.slowMs || 0);
if (a[0] === "doctor") out(s.doctorBroken ? "nope" : s.doctor);
else if (a[0] === "repo" && a[1] === "fix") out(s.fix || { repo: a[2], actions: [{ repo: a[2], action: "opened", id: a[3], pr: { number: 31, url: "https://github.com/example-org/example-repo/pull/31" } }] });
else if (a[0] === "repo") out(s.repoBroken ? "nope" : s.repos);
else if (a[0] === "config" && a[1] === "list" && s.configBroken) out("nope", 1);
else if (a[0] === "config" && a[1] === "list") out([{ key: "STUDIO_REPOS", kind: "repos", value: s.managed, default: "", allowed: null, description: "Repos", cliOnly: true }]);
else if (a[0] === "questions") out([]);
else process.exit(9);
`);
  chmodSync(stub, 0o755);
  return stub;
}
const scenario = (extra = {}) => writeFileSync(join(dir, "scenario.json"), JSON.stringify({ doctor: DOCTOR, repos: repoReport(), managed: REPO, ...extra }));

function requester(p, ck) {
  return (path, { method = "GET", headers = {}, body } = {}) =>
    new Promise((resolve, reject) => {
      const all = { Host: `127.0.0.1:${p}`, Cookie: ck(), ...headers };
      for (const k of Object.keys(all)) if (all[k] === undefined) delete all[k];
      const req = http.request({ host: "127.0.0.1", port: p, path, method, headers: all }, (res) => {
        let data = "";
        res.setEncoding("utf8");
        res.on("data", (c) => (data += c));
        res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: data, raw: res.rawHeaders }));
      });
      req.on("error", reject);
      if (body !== undefined) req.write(body);
      req.end();
    });
}
let request;
// settle: until the server's background checks (health-refresh.js) have no run in progress.
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
async function settle(s) {
  await sleep(20);
  while (s.health.machine.snapshot().running || s.health.repos.snapshot().running) await sleep(10);
}
const origin = () => `http://127.0.0.1:${port}`;
const csrfOf = (html) => /name="csrf" value="([0-9a-f]{64})"/.exec(html)[1];
function postForm(req, path, fields, headers = {}, o = origin()) {
  const body = new URLSearchParams(fields).toString();
  return req(path, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded", "Content-Length": Buffer.byteLength(body), Origin: o, ...headers }, body });
}
async function startServer(opts = {}) {
  const s = createServer({ studioBin: join(dir, "studio"), harnessStatus: async () => ({ branch: "main", clean: true, commit: "abc1234", date: "2026-12-28", ahead: 0, behind: 0 }), spawnProcess: spy, repoCacheMs: 0, repoRecheckMs: 0, ...opts });
  await new Promise((r) => s.listen(0, "127.0.0.1", r));
  const p = s.address().port;
  let ck;
  const req = requester(p, () => ck);
  const login = await req(`/?k=${s.launchKey}`);
  ck = login.headers["set-cookie"][0].split(";")[0];
  return { s, p, req, login };
}

before(async () => {
  dir = mkdtempSync(join(tmpdir(), "studio-health-"));
  writeStub();
  scenario();
  const started = await startServer();
  server = started.s;
  port = started.p;
  request = started.req;
  cookie = started.login.headers["set-cookie"][0];
  // the results every page of the shared server renders from (the background checks are not started)
  await settle(server);
  await server.health.machine.refresh();
  await server.health.repos.refresh();
});
after(() => server.close());

// ---------- routes, redirects, parameters ----------

test("the launch link lands on Needs you (/); old addresses answer 308 to the new pages", async () => {
  assert.equal(cookie.split(";")[0].startsWith("studio_session="), true);
  // / is the home page now, not a redirect to Health.
  const home = await request("/");
  assert.equal(home.status, 200);
  assert.match(home.body, /<h1 class="studio-title">Needs you<\/h1>/);
  for (const [from, to] of [["/repos", "/health"], ["/design-system/", "/design-system"]]) {
    const r = await request(from);
    assert.equal(r.status, 308, from);
    assert.equal(r.headers.location, to, from);
  }
  for (const [from, to] of [["/recheck", "/health/machine/recheck"], ["/repos/recheck", "/health/repos/recheck"]]) {
    const r = await request(from, { method: "POST", headers: { Origin: origin() }, body: "" });
    assert.equal(r.status, 308, from);
    assert.equal(r.headers.location, to);
  }
  // A typed address or bookmark (Sec-Fetch-Site: none) and a link in the Console still follow.
  for (const site of ["none", "same-origin"]) assert.equal((await request("/repos", { headers: { "Sec-Fetch-Site": site } })).status, 308, site);
  assert.equal((await request("/repos", { headers: { "Sec-Fetch-Site": "cross-site" } })).status, 403, "never followed from another site");
  // Without a session the old addresses are refused like every other page.
  for (const p of ["/", "/repos", "/recheck", "/health", "/health/machine", `/health/repos/${REPO}`, "/design-system", "/design-system/gallery"]) {
    assert.equal((await request(p, { headers: { Cookie: undefined } })).status, 401, p);
  }
});

test("repository pages exist only for a managed repository, matched exactly", async () => {
  assert.equal((await request(`/health/repos/${REPO}`)).status, 200);
  const hostile = [
    "/health/repos/", "/health/repos/example-org", `/health/repos/${REPO}/`, `/health/repos/${REPO}/x`, "/health/repos/example-org%2Fexample-repo",
    "/health/repos/example-org/..%2f..%2fserver.js", "/health/repos/example-org/%2e%2e", "/health/repos/__proto__", "/health/repos/__proto__/x",
    "/health/repos/constructor/prototype", "/health/repos/%3Cscript%3Ealert(1)%3C%2Fscript%3E/x", "/health/repos/EXAMPLE-ORG/example-repo",
    `/health/repos/${REPO}%00`, `/health/repos/${REPO}%20`, "/health/repos/example-org/other", "/health/repos/x/../../server.js", "/health/repos//example-repo",
  ];
  for (const p of hostile) {
    const r = await request(p);
    assert.ok([404].includes(r.status), `${p}: ${r.status}`);
    assert.ok(!r.body.includes("<script>alert"), p);
    assert.ok(!/__proto__|constructor\/prototype|\.\.%2f/.test(r.body), `${p}: the address is never reflected`);
  }
  assert.equal((await request(`/health/repos/${REPO}`, { method: "DELETE" })).status, 405);
});

test("the status filter accepts only its fixed values; anything else shows every check and is never reflected", async () => {
  for (const v of ["%3Cb%3Ex%3C%2Fb%3E", "__proto__", "constructor", "toString", "FAIL", "fail%20", "", "pass%00", "manual%22onclick%3D"]) {
    const r = await request(`/health/machine?status=${v}`);
    assert.equal(r.status, 200, v);
    assert.ok(!r.body.includes('aria-pressed="true"'), v);
    assert.ok(!/<li data-status="[^>]* hidden>/.test(r.body), `${v}: nothing hidden`);
    assert.ok(!r.body.includes("<b>x") && !r.body.includes("onclick"), v);
  }
  assert.equal(serverFilter(["fail"]), "");
  assert.equal(serverFilter("manual"), "manual");
});

test("server-side filter per status: matching rows shown, the rest hidden, empty groups hidden, the card pressed", async () => {
  const expected = { pass: ["model installed"], warn: ["Tailscale not connected"], fail: ["gh not authenticated", "brew bundle not satisfied"], manual: ["gh not authenticated", "Tailscale not connected"] };
  for (const [status, titles] of Object.entries(expected)) {
    const b = (await request(`/health/machine?status=${status}`)).body;
    const rows = [...b.matchAll(/<li data-status="[^>]*?( hidden)?><details class="ob-check">\n {2}<summary[^]*?<span class="ob-check__title">([^<]*)</g)];
    assert.deepEqual(rows.filter((m) => !m[1]).map((m) => m[2]).sort(), [...titles].sort(), status);
    assert.equal(rows.length, 5, "every row is there, hidden or not, so the filter can change in place");
    assert.match(b, new RegExp(`name="status" value="" data-filter-value="${status}"[^>]* aria-pressed="true"`));
    assert.equal((b.match(/aria-pressed="true"/g) || []).length, 1);
    assert.match(b, /<div class="studio-filter-note" data-filter-note><p data-filter-text>Showing [^<]+ only\.<\/p><button type="submit" form="health-filter" name="status" value=""/);
    assert.match(b, new RegExp(`<input type="hidden" name="status" value="${status}">`), "re-check keeps the filter");
    if (status === "pass") assert.match(b, /<section class="ob-check-group" aria-labelledby="g-github" data-group hidden>/);
    assert.match(b, /<div data-filter-empty hidden>/);
  }
  const all = (await request("/health/machine")).body;
  assert.match(all, /<div class="studio-filter-note" data-filter-note hidden>/);
  for (const s of ["pass", "warn", "fail", "manual"]) assert.match(all, new RegExp(`name="status" value="${s}" data-filter-value="${s}"[^>]* aria-pressed="false"`));
  // No match: a short empty state.
  const none = machinePage({ checks: [{ id: "a", group: "machine", status: "fail", title: "f" }] }, { csrf: "c" }, {}, { filter: "pass" });
  assert.match(none, /<div data-filter-empty>[^]*No checks match/);
  assert.match(none, /<title>This machine: Passed - Studio Console<\/title>/);
});

// ---------- the menu's status indicators ----------

test("status board: fresh, stale, missing and failed results; needs you is amber; unknown is grey", () => {
  let t = 1_000_000;
  const board = createStatusBoard({ now: () => t, freshMs: 1000 });
  let v = board.view();
  assert.equal(v.areas.length, 1);
  assert.deepEqual([v.areas[0].state, v.areas[0].status], ["missing", "unknown"]);
  assert.equal(v.overall, "unknown");
  board.recordMachine(DOCTOR);
  v = board.view();
  assert.deepEqual([v.areas[0].state, v.areas[0].status], ["fresh", "fail"]);
  assert.deepEqual(v.areas[0].counts, { pass: 1, warn: 1, fail: 2, manual: 2, info: 1, confirmed: 0 });
  board.recordMachine({ checks: [{ status: "pass" }, { status: "info", manual: true }, { status: "warn", manual: true }].slice(0, 2) });
  assert.equal(board.view().areas[0].status, "pass");
  board.recordMachine({ checks: [{ status: "pass" }, { status: "needs-you" }] });
  assert.equal(board.view().areas[0].status, "warn", "needs you counts as amber");
  t += 1001;
  v = board.view();
  assert.deepEqual([v.areas[0].state, v.areas[0].status, v.areas[0].result], ["stale", "unknown", "warn"]);
  // a failed run keeps the last result, out of date (grey), with the error summary
  board.recordMachine(null, t, "The health check timed out.");
  v = board.view();
  assert.deepEqual([v.areas[0].state, v.areas[0].status, v.areas[0].error, v.areas[0].failedAt, v.areas[0].counts.manual], ["stale", "unknown", "The health check timed out.", t, 1]);
  board.recordMachine({ checks: [{ status: "pass" }] }, t);
  assert.deepEqual([board.view().areas[0].state, board.view().areas[0].error], ["fresh", undefined], "the next good run clears it");
  // no result yet: checking while the first run is active, an error once it failed
  const first = createStatusBoard({ now: () => t });
  first.setRunning("machine", true);
  first.setRunning("nonsense", true);
  assert.equal(first.view().areas[0].state, "checking");
  assert.equal(first.running("machine"), true);
  first.setRunning("machine", false);
  first.recordMachine(null, t);
  assert.deepEqual([first.view().areas[0].state, first.view().areas[0].error], ["error", "The check did not finish."]);
  first.setFresh("machine", -1);
  first.setFresh("bogus", 5);
  // repositories: the list comes from the settings; results from the checks
  board.setManaged(["a/b", "c/b", "bad name", "a/b", 7]);
  assert.deepEqual(board.managed(), ["a/b", "c/b"]);
  assert.ok(board.isManaged("a/b") && !board.isManaged("__proto__") && !board.isManaged(["a/b"]));
  board.recordRepos({ at: new Date(t).toISOString(), repos: [{ repo: "a/b", checks: [{ status: "pass" }] }, { repo: "<x>", checks: [] }, null, { repo: "c/b", counts: { fail: "2" } }] });
  v = board.view();
  assert.deepEqual(v.areas.map((a) => [a.key, a.label, a.status]), [["machine", "This machine", "pass"], ["repo:a/b", "a/b", "pass"], ["repo:c/b", "c/b", "fail"]], "same short name: the full name is shown");
  assert.equal(v.overall, "fail");
  board.recordRepos(null, t, "The repository check timed out.");
  assert.ok(board.view().areas.slice(1).every((a) => a.state === "stale" && a.error === "The repository check timed out." && a.counts), "results kept, marked out of date");
  const none = createStatusBoard({ now: () => t });
  none.setManaged(["a/b"]);
  none.recordRepos(null, t);
  assert.equal(none.view().areas[1].state, "error");
  board.recordRepos({ at: "junk", repos: [{ repo: "a/b", checks: [] }] });
  assert.equal(board.view().areas[1].status, "unknown", "no checks reported is unknown");
  // the slim cache that `studio repo check` writes seeds results only; it never defines the managed list
  const seeded = createStatusBoard({ now: () => t });
  seeded.seedRepos({ at: new Date(t - 5000).toISOString(), repos: [{ repo: "a/b", counts: { warn: 1 } }, { repo: "../x" }] });
  assert.deepEqual(seeded.managed(), []);
  assert.equal(seeded.known(), false);
  assert.equal(seeded.isManaged("a/b"), false);
  assert.equal(seeded.view().areas.length, 1, "no repository area before the settings were read");
  seeded.seedRepos(null);
  seeded.seedRepos({ at: "junk", repos: [] });
  seeded.setManaged(["a/b"]);
  assert.equal(seeded.known(), true);
  assert.equal(seeded.view().areas[1].status, "warn", "the seeded result shows once the settings list the repository");
  assert.equal(createStatusBoard().known(), false);
  // helpers
  assert.deepEqual(countsOf("nope"), { pass: 0, warn: 0, fail: 0, manual: 0, info: 0 });
  assert.equal(statusOfCounts({}), "unknown");
  assert.equal(overallStatus([]), "unknown");
  assert.equal(overallStatus([{ status: "pass" }, { status: "unknown" }]), "unknown");
  assert.equal(overallStatus([{ status: "pass" }, { status: "warn" }]), "warn");
  assert.equal(overallStatus([{ status: "pass" }]), "pass");
  assert.deepEqual(shortNames(["a/x", "b/y"]), { "a/x": "x", "b/y": "y" });
  assert.deepEqual(cleanCounts({ pass: -3, warn: "x", fail: 2.7 }), { pass: 0, warn: 0, fail: 2, manual: 0, info: 0 });
  // per-kind freshness: the Console sets twice each check's interval
  const per = createStatusBoard({ now: () => t });
  per.recordMachine({ checks: [{ status: "pass" }] }, t - 5000);
  per.setFresh("machine", 4000);
  assert.equal(per.view().areas[0].state, "stale");
  per.setFresh("machine", 6000);
  assert.equal(per.view().areas[0].state, "fresh");
});

test("menu indicators: the design system's nav status (icon and words with the age), sub-items, aria-current on the area", () => {
  const now = Date.parse("2026-12-29T12:00:00Z");
  const view = {
    now,
    overall: "warn",
    areas: [
      { key: "machine", label: "This machine", href: "/health/machine", state: "fresh", status: "fail", at: now - 120_000 },
      { key: "repo:a/b", repo: "a/b", label: "b", href: "/health/repos/a/b", state: "stale", status: "unknown", at: now - 7_200_000 },
      { key: "repo:a/c", repo: "a/c", label: "c", href: "/health/repos/a/c", state: "missing", status: "unknown", at: null },
      { key: "repo:a/d", repo: "a/d", label: "<d>", href: "/health/repos/a/d", state: "error", status: "unknown", at: now - 60_000 },
      // refused by the design system's safeHref: left out of the menu, never a broken page
      { key: "repo:x/y", repo: "x/y", label: "y", href: "javascript:alert(1)", state: "missing", status: "unknown", at: null },
      { key: "repo:x/z", repo: "x/z", label: "z", href: "/health/repos/x/../z", state: "missing", status: "unknown", at: null },
    ],
  };
  const html = navMenu("health:repo:a/b", view);
  assert.match(html, /^<nav aria-label="Console"><p class="ob-nav__heading">Work<\/p><ul class="ob-nav"><li><a class="ob-nav__link" href="\/"><svg class="ob-icon" aria-hidden="true"><use href="#ob-icon-user"\/><\/svg>Needs you<\/a><\/li><li><a class="ob-nav__link" href="\/products">[^]*?<\/a><\/li><li><a class="ob-nav__link" href="\/questions">[^]*?<\/a><\/li><li><a class="ob-nav__link" href="\/products">[^]*?<\/a><\/li><li><a class="ob-nav__link" href="\/questions">[^]*?<\/a><\/li><li class="ob-nav__item"><a class="ob-nav__link" href="\/health"><svg class="ob-icon" aria-hidden="true"><use href="#ob-icon-check"\/><\/svg>Health<span class="ob-nav__status ob-nav__status--warn" role="img" aria-label="Whole system: needs attention"><svg class="ob-icon" aria-hidden="true"><use href="#ob-icon-warn"\/><\/svg><\/span><\/a><ul class="ob-nav__sub">/);
  assert.match(html, NAV("/health/machine", "This machine", "fail", "Failing, checked 2 minutes ago"));
  assert.match(html, NAV("/health/repos/a/b", "b", "unknown", "Out of date: last checked 2 hours ago", true));
  assert.match(html, NAV("/health/repos/a/c", "c", "unknown", "Not checked yet"));
  assert.match(html, NAV("/health/repos/a/d", "&lt;d&gt;", "unknown", "The last check did not finish \\(1 minute ago\\)"));
  assert.ok(!html.includes("javascript:") && !html.includes("x/../z") && !html.includes(">y<") && !html.includes(">z<"), "unsafe links are left out");
  assert.equal((html.match(/aria-current="page"/g) || []).length, 1);
  assert.match(navMenu("health"), /href="\/health" aria-current="page">[^]*aria-label="Not checked yet"/);
  assert.match(navMenu("", { areas: "nope" }), /This machine/);
  assert.match(navMenu("", { areas: [] }), /<li><a class="ob-nav__link" href="\/health"><svg[^]*?<\/svg>Health<span class="ob-nav__status ob-nav__status--unknown"/, "no areas: Health without sub-items");
  assert.equal(areaTitle(null), "Not checked yet");
  assert.match(indicator("bogus", "t"), /class="ob-nav__status ob-nav__status--unknown" role="img" aria-label="t"/);
});

test("rendering pages never starts a process: the menu and the overview read the cached summary only", async () => {
  const { s, req } = await startServer();
  try {
    await new Promise((r) => setTimeout(r, 300)); // the start-up read of the managed list
    const page = await req("/health/machine"); // no result yet: starts the first doctor run and answers at once
    assert.equal(page.status, 200);
    assert.match(page.body, /<div class="ob-card ob-card__body studio-pending" data-health-pending="machine">/);
    assert.match(page.body, /Checking this machine…/);
    await settle(s);
    const before = spawns.length;
    for (let i = 0; i < 10; i++) {
      for (const p of ["/health", "/health/machine", "/architecture", "/design-system", "/design-system/gallery", "/nope", "/health/machine?status=fail"]) assert.ok([200, 404].includes((await req(p)).status), p);
    }
    assert.deepEqual(spawns.slice(before), [], "no process was spawned while rendering pages");
    const b = (await req("/architecture")).body;
    assert.match(b, NAV("/health/machine", "This machine", "fail", "Failing, checked just now"), "the menu shows the cached doctor result on every page");
    assert.match(b, NAV("/health/repos/example-org/example-repo", "example-repo", "unknown", "Not checked yet"));
    // The overview offers the check for areas never checked; it does not run one.
    const o = (await req("/health")).body;
    assert.match(o, /<form method="post" action="\/health\/repos\/recheck" data-busy="Checking"><input type="hidden" name="csrf" value="[0-9a-f]{64}"><input type="hidden" name="from" value="overview"><button type="submit" class="ob-button ob-button--secondary">Check now<\/button><\/form>/);
    assert.match(o, /Not checked yet\./);
    assert.deepEqual(spawns.slice(before), []);
  } finally {
    s.close();
  }
});

test("stale results show grey with their age; the start-up warmup runs doctor once", async () => {
  const { s, req } = await startServer({ statusFreshMs: 0 });
  try {
    await s.warmup();
    await new Promise((r) => setTimeout(r, 5));
    const b = (await req("/health")).body;
    assert.match(b, NAV("/health/machine", "This machine", "unknown", "Out of date: last checked just now"));
    assert.match(b, /<\/svg>Out of date<\/span>/);
    assert.match(b, /Nothing has a recent result yet/);
  } finally {
    s.close();
  }
});

test("overview: one sentence for the whole system and a card per area", () => {
  const fresh = (key, counts, extra = {}) => ({ key, label: key, href: "/x", state: "fresh", counts, status: statusOfCounts(counts), at: 1, ...extra });
  const view = (areas) => ({ areas, overall: overallStatus(areas), now: 2 });
  assert.equal(overviewSentence(view([fresh("machine", { pass: 3 })])), "Everything is healthy.");
  assert.equal(overviewSentence(view([fresh("machine", { pass: 3 }), { key: "repo:a/b", repo: "a/b", state: "missing", status: "unknown" }])), "Everything with a recent result is healthy. 1 area has no recent result.");
  assert.equal(overviewSentence(view([fresh("machine", { warn: 2 }), fresh("repo:a/b", { manual: 1 }, { repo: "a/b" })])), "2 areas need attention: machine (2 warnings), a/b (1 needs you).");
  const html = overviewPage(view([fresh("machine", { manual: 2 }), { key: "repo:a/b", repo: "a/b", label: "b", href: "/health/repos/a/b", state: "error", status: "unknown", at: 1 }]), { csrf: "c" });
  assert.match(html, /<\/svg>Needs you<\/span>/);
  assert.match(html, /Check did not finish/);
  assert.match(html, /<h1 class="studio-title">Health<\/h1>/);
  assert.ok(!html.includes("No repositories are managed yet"));
  assert.match(overviewPage(view([fresh("machine", { pass: 1 })]), {}), /No repositories are managed yet[^]*repo add example-org\/example-repo/);
});

// ---------- the in-place re-check ----------

const JSON_KEYS = ["list", "message", "nav", "notice", "ok", "summary"];

test("re-check JSON: same CSRF and origin rules, a fixed shape, the filter kept, the menu updated", async () => {
  const token = csrfOf((await request("/health/machine")).body);
  const json = (fields, headers) => postForm(request, "/health/machine/recheck", fields, { Accept: "application/json", ...headers });
  const r = await json({ csrf: token, status: "fail" });
  assert.equal(r.status, 200);
  assert.match(r.headers["content-type"], /^application\/json; charset=utf-8$/);
  assert.equal(r.headers["content-security-policy"], "default-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
  const data = JSON.parse(r.body);
  assert.deepEqual(Object.keys(data).sort(), JSON_KEYS);
  assert.equal(data.ok, true);
  assert.equal(data.message, "Checked again just now.");
  assert.match(data.summary, /name="status" value="" data-filter-value="fail"[^>]* aria-pressed="true"/);
  assert.match(data.list, /^<div class="studio-checklist" data-health-list>/);
  assert.match(data.nav, /^<nav aria-label="Console">/, "the whole menu, swapped in place");
  assert.match(data.nav, NAV("/health/machine", "This machine", "fail", "Failing, checked just now", true));
  assert.ok(!r.body.includes(token), "the answer never carries the CSRF token");
  assert.ok(client.readRecheck(data), "the client accepts the shape");
  // refused exactly like the form
  for (const [fields, headers] of [[{}, {}], [{ csrf: "0".repeat(64) }, {}], [{ csrf: token }, { Origin: "http://evil.example" }], [{ csrf: token }, { "Sec-Fetch-Site": "cross-site" }], [{ csrf: token }, { Origin: undefined }]]) {
    const bad = await json(fields, headers);
    assert.equal(bad.status, 403, JSON.stringify([fields, headers]));
    assert.match(bad.headers["content-type"], /^text\/html/);
  }
  assert.equal((await request("/health/machine/recheck", { headers: { Accept: "application/json" } })).status, 405, "no state change on GET");
  // without Accept: application/json the form still gets its redirect
  assert.equal((await postForm(request, "/health/machine/recheck", { csrf: token })).status, 303);
});

test("re-check JSON: errors are a short message, never a blank page; concurrent clicks start one run", async () => {
  const token = csrfOf((await request("/health/machine")).body);
  const json = (path, fields) => postForm(request, path, fields, { Accept: "application/json" });
  scenario({ doctorBroken: true });
  let r = await json("/health/machine/recheck", { csrf: token });
  assert.equal(r.status, 502);
  assert.deepEqual(JSON.parse(r.body), { ok: false, message: "The health check did not return a valid result." });
  scenario({ slowMs: 400 });
  const before = spawns.filter((a) => a === "doctor --json").length;
  const all = await Promise.all([1, 2, 3].map(() => json("/health/machine/recheck", { csrf: token })));
  assert.ok(all.every((x) => x.status === 200));
  assert.equal(spawns.filter((a) => a === "doctor --json").length - before, 1, "single flight");
  scenario();
  // repositories
  r = await json("/health/repos/recheck", { csrf: token });
  assert.equal(r.status, 400);
  assert.deepEqual(JSON.parse(r.body), { ok: false, message: "This repository is not managed." });
  assert.equal((await json("/health/repos/recheck", { csrf: token, repo: "__proto__" })).status, 400);
  r = await json("/health/repos/recheck", { csrf: token, repo: REPO, status: "warn" });
  assert.equal(r.status, 200);
  const data = JSON.parse(r.body);
  assert.deepEqual(Object.keys(data).sort(), JSON_KEYS);
  assert.match(data.summary, /data-filter-value="warn"[^>]* aria-pressed="true"/);
  assert.match(data.nav, NAV(`/health/repos/${REPO}`, "example-repo", "warn", "Needs attention, checked just now", true));
  scenario({ repos: { at: new Date().toISOString(), repos: [] } });
  r = await json("/health/repos/recheck", { csrf: token, repo: REPO });
  assert.equal(r.status, 409);
  scenario({ repoBroken: true });
  r = await json("/health/repos/recheck", { csrf: token, repo: REPO });
  assert.equal(r.status, 502);
  assert.equal(JSON.parse(r.body).ok, false);
  scenario();
  await server.health.repos.refresh(); // the next tests read a good result again
});

test("Fix now with the real one-per-minute limit: the re-check is throttled, the new pull request shows at once", async () => {
  scenario();
  const { s, req, p } = await startServer({ repoCacheMs: undefined, repoRecheckMs: undefined });
  try {
    await new Promise((r) => setTimeout(r, 300));
    const token = csrfOf((await req(`/health/repos/${REPO}`)).body); // starts the first check
    await settle(s);
    const before = spawns.length;
    const r = await postForm(req, "/health/repos/fix", { csrf: token, repo: REPO, check: "workflows-current" }, {}, `http://127.0.0.1:${p}`);
    assert.equal(r.headers.location, `/health/repos/${REPO}?done=checked`);
    assert.deepEqual(spawns.slice(before), [`repo fix ${REPO} workflows-current --json`], "no extra repository check inside the minute");
    const page = (await req(`/health/repos/${REPO}`)).body;
    assert.match(page, /the harness opened pull request #31 and merges it when the checks pass/);
    // plain Re-check keeps its limit
    const again = await postForm(req, "/health/repos/recheck", { csrf: token, repo: REPO }, { Accept: "application/json" }, `http://127.0.0.1:${p}`);
    assert.match(JSON.parse(again.body).notice, /less than a minute old/);
  } finally {
    s.close();
  }
});

test("re-check JSON with the real one-per-minute limit: a notice, or a short error when there is no result", async () => {
  const { s, req } = await startServer({ repoCacheMs: undefined, repoRecheckMs: undefined });
  try {
    await new Promise((r) => setTimeout(r, 300));
    const token = csrfOf((await req(`/health/repos/${REPO}`)).body); // starts the first check
    await settle(s);
    const r = await postForm(req, "/health/repos/recheck", { csrf: token, repo: REPO }, { Accept: "application/json" }, `http://127.0.0.1:${s.address().port}`);
    const data = JSON.parse(r.body);
    assert.equal(data.ok, true);
    assert.equal(data.message, "");
    assert.match(data.notice, /less than a minute old/);
  } finally {
    s.close();
  }
  scenario({ repoBroken: true });
  const second = await startServer({ repoCacheMs: undefined, repoRecheckMs: undefined });
  try {
    await new Promise((r) => setTimeout(r, 300));
    const token = csrfOf((await second.req("/health")).body);
    assert.equal((await second.req(`/health/repos/${REPO}`)).status, 200, "the first view starts the check and says it is checking");
    await settle(second.s);
    const page = await second.req(`/health/repos/${REPO}`);
    assert.equal(page.status, 502);
    assert.match(page.body, /Repository check failed[^]*did not return a valid result/);
    assert.match(page.body, /<form method="post" action="\/health\/repos\/recheck" data-busy="Checking">[^]*name="repo" value="example-org\/example-repo"><button type="submit" class="ob-button ob-button--primary">Check again<\/button>/);
    const r = await postForm(second.req, "/health/repos/recheck", { csrf: token, repo: REPO }, { Accept: "application/json" }, `http://127.0.0.1:${second.p}`);
    assert.equal(r.status, 429);
    assert.match(JSON.parse(r.body).message, /try again in a minute/);
    // a failed check is never repeated by a page view (no extra GitHub calls)
    const n = spawns.filter((x) => x === "repo check --json --autofix").length;
    assert.equal((await second.req(`/health/repos/${REPO}`)).status, 502);
    assert.equal(spawns.filter((x) => x === "repo check --json --autofix").length, n);
  } finally {
    second.s.close();
    scenario();
  }
});

// ---------- framing (item E) ----------

// The headers every response had before this change. Only the gallery's CSP differs now.
const BASE = {
  "content-security-policy": "default-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
  "x-content-type-options": "nosniff",
  "referrer-policy": "same-origin",
  "cache-control": "no-store",
};
const securityHeaders = (h) => Object.fromEntries(Object.keys(BASE).map((k) => [k, h[k]]));

test("framing: only the gallery document may be framed, only by this origin; every other response keeps its headers exactly", async () => {
  const gallery = await request("/design-system/gallery");
  assert.equal(gallery.status, 200);
  assert.deepEqual(securityHeaders(gallery.headers), { ...BASE, "content-security-policy": "default-src 'self'; frame-ancestors 'self'; base-uri 'none'; form-action 'self'" });
  assert.equal(gallery.headers["x-frame-options"], undefined);
  assert.equal(gallery.raw.filter((h, i) => i % 2 === 0 && h.toLowerCase() === "content-security-policy").length, 1, "one CSP header");
  const token = csrfOf((await request("/health/machine")).body);
  const others = [
    ["GET", "/health"], ["GET", "/health/machine"], ["GET", "/health/machine?status=fail"], ["GET", `/health/repos/${REPO}`], ["GET", "/design-system"], ["GET", "/settings"],
    ["GET", "/questions"], ["GET", "/architecture"], ["GET", "/nope"], ["GET", "/"], ["GET", "/repos"], ["GET", "/design-system/"], ["GET", "/design-system/gallery/"],
    ["GET", "/design-system/gallery?x=1"], ["GET", "/design-system/Gallery"], ["GET", "/design-system/gallery.js"], ["GET", "/app.js"], ["GET", "/console-client.js"], ["GET", "/vendor/design-system/icons.svg"],
    ["POST", "/health/machine"], ["GET", "/health/machine/recheck"],
  ];
  for (const [method, p] of others) {
    const r = await request(p, { method, headers: method === "POST" ? { Origin: origin() } : {}, body: method === "POST" ? "" : undefined });
    const expect = p === "/design-system/gallery?x=1" ? { ...BASE, "content-security-policy": gallery.headers["content-security-policy"] } : BASE;
    assert.deepEqual(securityHeaders(r.headers), expect, `${method} ${p}`);
    assert.equal(r.headers["x-frame-options"], undefined, `${method} ${p}: no X-Frame-Options, as before`);
  }
  const anon = await request("/design-system/gallery", { headers: { Cookie: undefined } });
  assert.equal(anon.status, 401, "the gallery still needs the session");
  assert.deepEqual(securityHeaders(anon.headers), BASE, "the sign-in page is not frameable");
  const cross = await request("/design-system/gallery", { headers: { "Sec-Fetch-Site": "cross-site" } });
  assert.equal(cross.status, 403);
  assert.deepEqual(securityHeaders(cross.headers), BASE);
  for (const r of [await postForm(request, "/health/machine/recheck", { csrf: token }), await postForm(request, "/health/machine/recheck", { csrf: token }, { Accept: "application/json" })]) assert.deepEqual(securityHeaders(r.headers), BASE);
  // The Console page that shows it is not frameable itself, and uses no sandbox escape hatch.
  const shell = await request("/design-system");
  assert.equal(shell.headers["content-security-policy"], BASE["content-security-policy"]);
  assert.match(shell.body, /<iframe class="studio-gallery" src="\/design-system\/gallery" title="Design system gallery" data-gallery><\/iframe>/);
});

// ---------- accessibility of the new pages ----------

test("Health pages: one h1, the active entry marked, pressed state on filters, labelled filter group, a live region", async () => {
  const pages = { "/health": "health", "/health/machine": "health:machine", [`/health/repos/${REPO}`]: `health:repo:${REPO}` };
  for (const [p] of Object.entries(pages)) {
    const b = (await request(p)).body;
    assert.equal((b.match(/<h1\b/g) || []).length, 1, p);
    assert.equal((b.match(/aria-current="page"/g) || []).length, p === "/health" ? 1 : 2, `${p}: the menu entry (and the breadcrumb on subpages)`);
    assert.match(b, new RegExp(`<a class="ob-nav__link[^"]*" href="${p.replace(/[.*+?^${}()|[\]\\/]/g, "\\$&")}" aria-current="page"`), p);
    assert.match(b, /<p class="ob-visually-hidden" aria-live="polite" data-announce><\/p>/, p);
    assert.match(b, /<li class="ob-nav__item"><a class="ob-nav__link" href="\/health"[^]*?<ul class="ob-nav__sub">/, p);
    if (p !== "/health") {
      assert.match(b, /<form class="studio-stats" method="get" action="[^"]+" id="health-filter" aria-label="Show only checks with this status" data-filter>/, p);
      assert.equal((b.match(/aria-pressed="(true|false)"/g) || []).length, p === "/health/machine" ? 4 : 5, `${p}: repository pages add Confirmed`);
      assert.match(b, /<nav class="ob-breadcrumb" aria-label="Breadcrumb">/);
    }
  }
});

// ---------- the client ----------

test("client: filter plan, URL and parsing", () => {
  const groups = [[{ status: "fail", needsYou: true }, { status: "pass" }], [{ status: "pass" }], []];
  assert.deepEqual(client.planFilter(groups, "fail"), { groups: [{ hidden: false, rows: [false, true] }, { hidden: true, rows: [true] }, { hidden: true, rows: [] }], shown: 1, total: 3, empty: false });
  assert.equal(client.planFilter(groups, "manual").shown, 1);
  assert.equal(client.planFilter(groups, "warn").empty, true);
  assert.equal(client.planFilter(groups, "").shown, 3);
  assert.equal(client.planFilter([], "warn").empty, false, "no checks at all is not a filter result");
  assert.equal(client.filterUrl("http://127.0.0.1:1/health/machine?done=checked#g-github", "fail"), "/health/machine?status=fail#g-github");
  assert.equal(client.filterUrl("http://127.0.0.1:1/health/machine?status=fail&notice=throttled", ""), "/health/machine");
  for (const v of ["__proto__", "<b>", 1, null]) assert.equal(client.parseFilter(v), "");
  assert.deepEqual(client.FILTERS, ["pass", "warn", "fail", "manual", "confirmed"]);
  // a confirmed check has its own filter and is not "passed"
  const conf = [[{ status: "pass", confirmed: true }, { status: "warn", confirmed: true }, { status: "pass" }]];
  assert.deepEqual(client.planFilter(conf, "confirmed").groups[0].rows, [false, false, true]);
  assert.deepEqual(client.planFilter(conf, "pass").groups[0].rows, [true, true, false]);
  assert.deepEqual(client.planFilter(conf, "warn").groups[0].rows, [true, false, true], "expiring soon is a warning");
  assert.equal(client.recheckError(401).includes("session"), true);
  assert.equal(client.recheckError(403).includes("refused"), true);
  assert.equal(client.recheckError(500).includes("did not answer as expected"), true);
});

test("client: the re-check answer must have its fixed shape", () => {
  const good = { ok: true, message: "m", notice: "", summary: "<section data-health-summary>", list: "<div data-health-list>", nav: "<ul>" };
  assert.deepEqual(client.readRecheck(good), good);
  assert.deepEqual(client.readRecheck({ ok: false, message: "" }), { ok: false, message: "The check did not finish." });
  for (const bad of [null, "x", { ok: "yes", message: "" }, { ok: true }, { ...good, nav: 1 }, { ...good, summary: "<p>" }, { ...good, list: "<p>" }]) assert.equal(client.readRecheck(bad), null);
  assert.equal(client.readRecheck({ ...good, extra: "<script>" }).extra, undefined, "unknown fields are dropped");
});


test("client: the in-place re-check is a protected same-origin POST that asks for JSON, one run at a time, with progress", () => {
  const app = readFileSync(join(ROOT, "dashboard", "app.js"), "utf8");
  const fn = /async function recheckInPlace\(form\) \{[^]*?\n\}\n/.exec(app)[0];
  assert.match(fn, /if \(rechecking\) return;\n {2}rechecking = true;/);
  assert.match(fn, /fetch\(form\.action, \{ method: "POST", body: new URLSearchParams\(new FormData\(form\)\), headers: \{ Accept: "application\/json" \}, credentials: "same-origin", redirect: "error", cache: "no-store" \}\)/);
  assert.match(fn, /btn\.disabled = true;\n {2}btn\.setAttribute\("aria-busy", "true"\);/);
  assert.match(fn, /className = "ob-spinner"/);
  assert.match(fn, /m\.readRecheck\(/);
  assert.match(fn, /notice\.replaceChildren\(calloutEl\("danger", "Could not check again", err\.message\)\)/, "errors show a callout");
  assert.match(fn, /rechecking = false;/);
  assert.match(fn, /open\.has\(li\.dataset\.key\)/, "open details stay open");
  assert.match(app, /if \(!\(form instanceof HTMLFormElement\) \|\| !form\.hasAttribute\("data-recheck"\) \|\| ev\.defaultPrevented \|\| typeof fetch !== "function"\) return;/);
  assert.ok(app.indexOf("recheckInPlace(form);") < app.indexOf("// ---------- Busy state for slow actions"), "runs before the full-page busy handler");
  // Messages are written as text, never as markup.
  assert.doesNotMatch(app.replace(/tpl\.innerHTML = html;|nav\.innerHTML = data\.nav;/g, ""), /innerHTML/);
});

test("health helpers: needs you, sentences, catalogue lookups", () => {
  const list = normaliseChecks([{ status: "warn", manual: true, group: "" }, { status: "manual" }, { status: "fail", manual: "yes" }, { status: "pass", group: 5 }], "machine");
  assert.deepEqual(list.map((c) => [c.status, c.needsYou, c.group]), [["warn", true, "other"], ["manual", true, "other"], ["fail", false, "other"], ["pass", false, "5"]]);
  assert.deepEqual(countChecks(list), { pass: 1, warn: 1, fail: 1, manual: 2, info: 0, confirmed: 0 });
  assert.equal(summarySentence({ pass: 0, warn: 0, fail: 0, manual: 1, info: 0 }, 1), "1 needs you. 0 passed.");
  assert.equal(summarySentence({}, 0), "No checks were reported.");
  assert.deepEqual(catalogueEntry({ a: "text" }, "a"), {});
  assert.deepEqual(catalogueEntry({ "a-*": null }, "a-b"), {});
  assert.deepEqual(catalogueEntry([], 7), {});
});

// ---------- closing round: hardening ----------

test("old addresses: a cross-site request is refused with 403 before any redirect", async () => {
  for (const p of ["/", "/repos", "/design-system/"]) {
    for (const site of ["cross-site", "same-site"]) {
      const r = await request(p, { headers: { "Sec-Fetch-Site": site } });
      assert.equal(r.status, 403, `${site} GET ${p}`);
      assert.equal(r.headers.location, undefined);
    }
  }
  for (const p of ["/recheck", "/repos/recheck"]) {
    for (const headers of [{ Origin: origin(), "Sec-Fetch-Site": "cross-site" }, { Origin: "http://evil.example" }, { Origin: undefined }]) {
      const r = await request(p, { method: "POST", headers, body: "" });
      assert.equal(r.status, 403, `POST ${p} ${JSON.stringify(headers)}`);
      assert.equal(r.headers.location, undefined);
    }
  }
});

test("repository re-check: 30 concurrent POSTs start one check and one config list; a throttled re-check reads no settings", async () => {
  const token = csrfOf((await request("/health/machine")).body);
  scenario({ slowMs: 300 });
  const count = (a) => spawns.filter((x) => x === a).length;
  const [lists, checks] = [count("config list --json"), count("repo check --json --autofix")];
  const all = await Promise.all(Array.from({ length: 30 }, () => postForm(request, "/health/repos/recheck", { csrf: token, repo: REPO }, { Accept: "application/json" })));
  assert.ok(all.every((r) => r.status === 200));
  assert.equal(count("repo check --json --autofix") - checks, 1, "one repository check");
  assert.equal(count("config list --json") - lists, 1, "one config list");
  scenario();
  // the real one-per-minute limit: the second re-check is throttled and reads nothing
  const { s, req, p } = await startServer({ repoCacheMs: undefined, repoRecheckMs: undefined });
  try {
    await new Promise((r) => setTimeout(r, 300));
    const t = csrfOf((await req(`/health/repos/${REPO}`)).body); // starts the one check this minute
    await settle(s);
    const before = spawns.length;
    const r = await postForm(req, "/health/repos/recheck", { csrf: t, repo: REPO }, { Accept: "application/json" }, `http://127.0.0.1:${p}`);
    assert.match(JSON.parse(r.body).notice, /less than a minute old/);
    assert.deepEqual(spawns.slice(before), [], "throttled: no check and no config list");
  } finally {
    s.close();
  }
});

test("a forged status file never defines the managed list; a failed start-up read recovers on the next re-check", async () => {
  const seed = join(dir, "forged.json");
  writeFileSync(seed, JSON.stringify({ at: new Date().toISOString(), repos: [{ repo: "evil-org/evil-repo", status: "pass", counts: { pass: 1 } }, { repo: REPO, status: "warn", counts: { warn: 1 } }] }));
  scenario({ configBroken: true });
  const { s, req, p } = await startServer({ repoStatusFile: seed });
  try {
    await new Promise((r) => setTimeout(r, 300)); // the start-up read fails
    for (const path of ["/health/repos/evil-org/evil-repo", `/health/repos/${REPO}`]) assert.equal((await req(path)).status, 404, path);
    const o = (await req("/health")).body;
    assert.ok(!o.includes("evil-repo") && !o.includes("/health/repos/"), "no repository areas while the list is unknown");
    const token = csrfOf(o);
    // still failing: the machine re-check tries again and the list stays unknown
    const before = spawns.filter((x) => x === "config list --json").length;
    let r = await postForm(req, "/health/machine/recheck", { csrf: token }, { Accept: "application/json" }, `http://127.0.0.1:${p}`);
    assert.equal(r.status, 200);
    assert.equal(spawns.filter((x) => x === "config list --json").length - before, 1, "a re-check retries the settings read");
    assert.equal((await req(`/health/repos/${REPO}`)).status, 404);
    // settings readable again: the next re-check of any kind recovers the list (the forged entry stays out)
    scenario();
    r = await postForm(req, "/health/machine/recheck", { csrf: token }, { Accept: "application/json" }, `http://127.0.0.1:${p}`);
    assert.match(JSON.parse(r.body).nav, NAV("/health/repos/example-org/example-repo", "example-repo", "warn", "Needs attention, checked [^\"]+"), "the seeded result shows for the managed repository");
    assert.equal((await req(`/health/repos/${REPO}`)).status, 200);
    assert.equal((await req("/health/repos/evil-org/evil-repo")).status, 404);
    assert.ok(!(await req("/health")).body.includes("evil-repo"));
    // once known, a machine re-check reads no settings (the repository page's first view started a check,
    // which reads them itself: let it end first)
    await settle(s);
    const known = spawns.filter((x) => x === "config list --json").length;
    await postForm(req, "/health/machine/recheck", { csrf: token }, { Accept: "application/json" }, `http://127.0.0.1:${p}`);
    assert.equal(spawns.filter((x) => x === "config list --json").length, known);
  } finally {
    s.close();
    scenario();
  }
});

test("a repository re-check form also recovers a failed start-up read", async () => {
  scenario({ configBroken: true });
  const { s, req, p } = await startServer({ repoCacheMs: undefined, repoRecheckMs: undefined });
  try {
    await new Promise((r) => setTimeout(r, 300));
    const token = csrfOf((await req("/health")).body);
    scenario();
    const r = await postForm(req, "/health/repos/recheck", { csrf: token, from: "overview" }, {}, `http://127.0.0.1:${p}`);
    assert.equal(r.status, 303);
    assert.equal((await req(`/health/repos/${REPO}`)).status, 200);
  } finally {
    s.close();
    scenario();
  }
});

test("client: after a Console colour change the gallery frame drops its own ?mode= and keeps its other choices", () => {
  assert.equal(client.galleryUrl("http://127.0.0.1:4391/design-system/gallery?character=calm&mode=dark&accent=teal&products=assigned#buttons"), "/design-system/gallery?character=calm&accent=teal&products=assigned#buttons");
  assert.equal(client.galleryUrl("http://127.0.0.1:4391/design-system/gallery?mode=light&mode=dark"), "/design-system/gallery", "every mode parameter goes");
  assert.equal(client.galleryUrl("http://127.0.0.1:4391/design-system/gallery"), "/design-system/gallery");
  for (const bad of ["", "about:blank", "http://127.0.0.1:4391/health?mode=dark", "http://evil.example/design-system/gallery?x=1", "javascript:alert(1)", "//evil.example/x", null, "http://[bad"]) {
    assert.ok(client.galleryUrl(bad).startsWith("/design-system/gallery"), String(bad));
    assert.ok(!client.galleryUrl(bad).includes("evil") && !client.galleryUrl(bad).includes("mode="), String(bad));
  }
  const app = readFileSync(join(ROOT, "dashboard", "app.js"), "utf8");
  assert.match(app, /gallery\.contentWindow\.location\.replace\(m\.galleryUrl\(href\)\)/);
  assert.doesNotMatch(app, /contentWindow\.location\.reload/, "a plain reload would keep the gallery's own ?mode=");
});

test("filter tiles: the design system's stat grid as filter buttons, with its pressed state and needs-you tile", async () => {
  const b = (await request("/health/machine?status=fail")).body;
  assert.match(b, /<form class="studio-stats" method="get" action="\/health\/machine" id="health-filter" aria-label="Show only checks with this status" data-filter><ul class="ob-stat-grid"><li><button type="submit" name="status" value="pass" data-filter-value="pass" data-filter-note="passed checks" class="ob-stat ob-stat--success" aria-pressed="false">/);
  assert.match(b, /<button type="submit" name="status" value="" data-filter-value="fail" data-filter-note="failing checks" class="ob-stat ob-stat--danger" aria-pressed="true"><span class="ob-stat__label"><svg class="ob-icon" aria-hidden="true"><use href="#ob-icon-fail"\/><\/svg>Failing<\/span><span class="ob-stat__value">2<\/span><\/button>/);
  assert.match(b, /class="ob-stat ob-stat--needs-you" aria-pressed="false"><span class="ob-stat__label"><svg class="ob-icon" aria-hidden="true"><use href="#ob-icon-user"\/><\/svg>Needs you<\/span>/);
  // The look is the design system's own: no tile styling in the Console, except the phone layout's compact
  // rows (inside the narrow container query only; console-mobile.test.js checks them).
  const css = readFileSync(join(ROOT, "dashboard", "console.css"), "utf8");
  const narrowAt = css.indexOf("@container (width < 760px) {", css.indexOf("Narrow content"));
  assert.ok(narrowAt > 0);
  assert.doesNotMatch(css.slice(0, narrowAt), /studio-stat\b|\.ob-stat/);
  const ds = readFileSync(join(ROOT, "dashboard", "vendor", "design-system", "design-system.css"), "utf8");
  assert.match(ds, /\.ob-stat\[aria-pressed="true"\], \.ob-stat\[aria-current="true"\]/);
});

test("self-fixing checks: Fix now on the repository page, Fixing itself with the pull request once it is open", async () => {
  await settle(server);
  const page = (await request(`/health/repos/${REPO}`)).body;
  const token = csrfOf(page);
  assert.match(page, new RegExp(`<form method="post" action="/health/repos/fix" class="ob-cluster studio-fix-form"><input type="hidden" name="csrf" value="${token}"><input type="hidden" name="repo" value="${reEsc(REPO)}"><input type="hidden" name="check" value="workflows-current"><button type="submit" class="ob-button ob-button--secondary">Fix now</button></form>`));
  assert.match(page, /This fixes itself: the harness opens a pull request/);
  const before = spawns.length;
  const r = await postForm(request, "/health/repos/fix", { csrf: token, repo: REPO, check: "workflows-current" });
  assert.equal(r.status, 303);
  assert.equal(r.headers.location, `/health/repos/${REPO}?done=checked`);
  assert.deepEqual(spawns.slice(before, before + 2), [`repo fix ${REPO} workflows-current --json`, "repo check --json --autofix"]);
  // the re-check result (which does not know the pull request yet) gets the fix folded in: shown at once
  const folded = (await request(`/health/repos/${REPO}`)).body;
  assert.match(folded, /the harness opened pull request #31 and merges it when the checks pass/);
  // the kept report never knows the pull request (the stub's report has none), so what the page shows comes
  // from the fold, whether the re-check ran or was throttled
  scenario({ repos: repoReport(), fix: { repo: REPO, actions: [{ repo: REPO, action: "opened", id: "workflows-current", pr: { number: 32, url: `https://github.com/${REPO}/pull/32` } }] } });
  await postForm(request, "/health/repos/fix", { csrf: token, repo: REPO, check: "workflows-current" });
  assert.match((await request(`/health/repos/${REPO}`)).body, /opened pull request #32/);
  // only a pull request of this repository with GitHub's own address is folded in
  scenario({ repos: repoReport(), fix: { repo: REPO, actions: [{ repo: REPO, action: "opened", id: "workflows-current", pr: { number: 33, url: "https://evil.example/pull/33" } }, { repo: "other/repo", action: "opened", id: "workflows-current", pr: { number: 34, url: "https://github.com/other/repo/pull/34" } }] } });
  await postForm(request, "/health/repos/fix", { csrf: token, repo: REPO, check: "workflows-current" });
  assert.doesNotMatch((await request(`/health/repos/${REPO}`)).body, /pull request #3[34]/);
  scenario();
  // refused before anything runs: a check that does not fix itself, an unmanaged repository, no CSRF token, another origin
  const n = spawns.length;
  assert.equal((await postForm(request, "/health/repos/fix", { csrf: token, repo: REPO, check: "main-runs" })).status, 400);
  assert.equal((await postForm(request, "/health/repos/fix", { csrf: token, repo: "other/repo", check: "deps-npmrc" })).status, 400);
  assert.equal((await postForm(request, "/health/repos/fix", { repo: REPO, check: "deps-npmrc" })).status, 403);
  assert.equal((await postForm(request, "/health/repos/fix", { csrf: token, repo: REPO, check: "deps-npmrc" }, {}, "http://evil.example")).status, 403);
  assert.equal((await request("/health/repos/fix")).status, 405);
  assert.equal(spawns.length, n, "nothing ran");
  // a failed fix says so
  scenario({ fix: { repo: REPO, actions: [{ action: "error", id: "deps-npmrc", reason: "x" }] } });
  const bad = await postForm(request, "/health/repos/fix", { csrf: token, repo: REPO, check: "deps-npmrc" });
  assert.equal(bad.headers.location, `/health/repos/${REPO}?notice=fix-error`);
  const shown = (await request(bad.headers.location)).body;
  assert.match(shown, /The fix could not run: GitHub did not answer or refused a request/);
  scenario({ fix: { repo: REPO, actions: [{ action: "deferred", id: "deps-npmrc", reason: "x" }] } });
  assert.equal((await postForm(request, "/health/repos/fix", { csrf: token, repo: REPO, check: "deps-npmrc" })).headers.location, `/health/repos/${REPO}?notice=fix-deferred`);
  // only fixed codes are shown; text in the address never reaches the page
  const forgedNotice = (await request(`/health/repos/${REPO}?notice=${encodeURIComponent("<script>x</script>")}`)).body;
  assert.doesNotMatch(forgedNotice, /<script>x|Not fixed/);
  // the open pull request: Fixing itself, info not a warning, with the link and no Fix now button
  const report = repoReport();
  report.repos[0].checks[0].fixing = { number: 31, url: "https://github.com/example-org/example-repo/pull/31" };
  scenario({ repos: report });
  await postForm(request, "/health/repos/recheck", { csrf: token, repo: REPO });
  await settle(server);
  const fixed = (await request(`/health/repos/${REPO}`)).body;
  assert.match(fixed, /Fixing itself/);
  assert.match(fixed, /the harness opened pull request #31 and merges it when the checks pass\. Nothing for you to do\./);
  assert.match(fixed, /href="https:\/\/github\.com\/example-org\/example-repo\/pull\/31"/);
  assert.doesNotMatch(fixed, /studio-fix-form/);
  // GitHub needs a person for the pull request: Needs you with the link, never "Nothing for you to do"
  const r2 = repoReport();
  r2.repos[0].checks[0].review = { number: 31, url: "https://github.com/example-org/example-repo/pull/31", reason: "the default branch requires a code owner's review; review and merge it" };
  r2.repos[0].checks[0].manual = true;
  r2.repos[0].checks[0].fixing = { number: 31, url: "https://github.com/example-org/example-repo/pull/31" };
  scenario({ repos: r2 });
  await sleep(1100);
  await postForm(request, "/health/repos/recheck", { csrf: token, repo: REPO });
  await settle(server);
  const rev = (await request(`/health/repos/${REPO}`)).body;
  assert.match(rev, /Review and merge pull request #31\. The harness opened it, but GitHub will not merge it without you: the default branch requires a code owner&#39;s review; review and merge it\./);
  assert.doesNotMatch(rev, /Nothing for you to do\.<\/p><p class="ob-cluster"><a[^>]*pull\/31/);
  const nr = normaliseChecks([r2.repos[0].checks[0]], "repo")[0];
  assert.equal(nr.needsYou, true);
  assert.equal(nr.fixing, null);
  assert.equal(nr.status, "warn");
  // a forged link is not shown as fixing
  const forged = normaliseChecks([{ id: "deps-npmrc", status: "warn", fixing: { number: 1, url: "javascript:alert(1)" } }], "repo");
  assert.equal(forged[0].fixing, null);
  assert.equal(forged[0].status, "warn");
  assert.equal(forged[0].fixable, true);
  const n2 = normaliseChecks([{ id: "deps-npmrc", status: "warn", fixing: { number: 2, url: "https://github.com/a/b/pull/2" } }, { id: "main-runs", status: "fail" }], "repo");
  assert.equal(n2[0].status, "info");
  assert.equal(n2[1].fixable, false, "never offered for checks that do not fix themselves");
  scenario();
});
