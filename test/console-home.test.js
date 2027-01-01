// The Console's home page, "Needs you" (GET /, dashboard/home-page.js): its sections and their order, the
// empty state, the Questions page's own forms returning home after a POST (a fixed `from` name, never an
// address), escaping, the health summary that never swaps <main>, and the menu's count.
// A real question store in a temporary state folder; a stub studio answers `product sessions --json` and
// `config list --json`, and logs every call, so the test sees that a view runs nothing else.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "../dashboard/server.js";
import { createStudioCommand } from "../dashboard/studio-command.js";
import { homePage, repoNeeds, areaLine, sinceTime, waitingProductLeads, HOME_HEALTH_ID } from "../dashboard/home-page.js";
import { navMenu, needsCount, returnFrom, RETURN_TO, layout } from "../dashboard/pages.js";
import { createStatusBoard, expiringCount, effectiveCounts } from "../dashboard/health-status.js";
import { readSessionList, readSessions } from "../dashboard/lifecycle-page.js";
import * as client from "../dashboard/console-client.js";
import { ask, findQuestion, paths, readLines } from "../lib/director.js";

const UNLINKED = createStudioCommand({ cwd: new URL("..", import.meta.url).pathname.replace(/\/$/, ""), env: { PATH: "" }, standardDirs: [] });
const HOSTILE = '<script>alert("x")</script> & \'q\'';
const REPO = "example-org/example-repo";
const OTHER = "example-org/other-repo";
const NOW = Date.parse("2026-12-29T12:00:00.000Z");
const DAY = 86_400_000;

// ---------- the renderer ----------

const fresh = (key, counts, extra = {}) => ({ key, label: key === "machine" ? "This machine" : key.split("/")[1], href: key === "machine" ? "/health/machine" : `/health/repos/${key}`, state: "fresh", status: "pass", at: NOW - 120_000, counts: { pass: 3, warn: 0, fail: 0, manual: 0, info: 0, confirmed: 0, ...counts }, ...(key === "machine" ? {} : { repo: key }), ...extra });
const view = (areas) => ({ areas, overall: "unknown", now: NOW });
const q = (over = {}) => ({ ref: "Q-7", status: "open", project: "notes", kind: "question", action: "question", tier: "chat", summary: "Pick a name", options: ["alpha", "beta"], ageSeconds: 300, ...over });
const ctx = { csrf: "c".repeat(64), cli: "studio" };
const sectionIds = (html) => [...html.matchAll(/<section class="studio-section studio-home__section" id="([a-z-]+)"/g)].map((m) => m[1]);

test("home page: every section, in order: questions, waiting Product Leads, repositories, then health", () => {
  const html = homePage({
    questions: [q()],
    sessions: [{ name: "pantry", state: "waiting for input", since: NOW - 15 * 60_000 }, { name: "meals", state: "running", since: null }],
    view: view([fresh("machine", { warn: 2 }), fresh(REPO, { manual: 2 }), fresh(OTHER, { fail: 1 })]),
  }, ctx);
  assert.deepEqual(sectionIds(html), ["home-questions", "home-product-leads", "home-repos", HOME_HEALTH_ID]);
  assert.match(html, /<title>Needs you - Studio Console<\/title>/);
  assert.match(html, /<h1 class="studio-title">Needs you<\/h1>/);
  assert.match(html, /<a class="ob-nav__link" href="\/" aria-current="page">/, "the menu marks Needs you as the current page");
  assert.ok(!html.includes("Nothing needs you right now."));
  // a. the Questions page's own card and form, with from=home; History is on the Questions page.
  assert.match(html, /<form method="post" action="\/questions\/answer" class="studio-answer" data-draft="question:Q-7:\d+" aria-labelledby="q-Q-7-h"><input type="hidden" name="csrf" value="c{64}"><input type="hidden" name="ref" value="Q-7"><input type="hidden" name="from" value="home">/);
  assert.match(html, /<form method="post" action="\/questions\/withdraw" class="studio-withdraw__form"><input type="hidden" name="csrf" value="c{64}"><input type="hidden" name="ref" value="Q-7"><input type="hidden" name="from" value="home">/);
  assert.match(html, /<a class="ob-link" href="\/questions#history">History<\/a>/);
  // b. only the waiting Product Lead: since when, the attach command with Copy, and a link to its card.
  assert.match(html, /<code>pantry<\/code>/);
  assert.ok(!html.includes("<code>meals</code>"), "a running Product Lead does not wait for you");
  assert.match(html, /Waiting for input since <time datetime="2026-12-29T11:45:00.000Z">11:45 UTC<\/time>\./);
  assert.match(html, /class="ob-command[^"]*"[^]*?studio product attach pantry/);
  assert.match(html, /data-ob-copy-target=/, "the command has the design system's Copy button");
  assert.match(html, /<a class="ob-link ob-link--plain" href="\/products#product-lead-pantry">/);
  // c. the repository with checks that need you, linked with the Needs-you filter; no Mark-as-checked here.
  const repos = html.slice(html.indexOf('id="home-repos"'), html.indexOf(`id="${HOME_HEALTH_ID}"`));
  assert.match(repos, new RegExp(`<a class="studio-pointer" href="/health/repos/${REPO}\\?status=manual">`));
  assert.match(repos, /2 checks need you/);
  assert.ok(!repos.includes(OTHER), "a failing repository without needs-you checks is Health's business");
  assert.ok(!html.includes("/repos/confirm") && !html.includes("Mark as checked"));
  // d. one line per area: icon and short text, when it was checked, linked to the page.
  const health = html.slice(html.indexOf(`id="${HOME_HEALTH_ID}"`));
  assert.match(health, /<a class="studio-pointer" href="\/health\/machine" data-status="warn"><span class="studio-pointer__name">This machine<\/span><span class="ob-badge ob-badge--warning">[^]*?2 warnings<\/span><span class="ob-text-secondary studio-pointer__when">Checked <time datetime="2026-12-29T11:58:00.000Z"/);
  assert.match(health, new RegExp(`href="/health/repos/${OTHER}" data-status="fail"><span class="studio-pointer__name">${OTHER}</span><span class="ob-badge ob-badge--danger">[^]*?1 failing</span>`));
  assert.match(health, /<a class="ob-link" href="\/health">Open Health<\/a>/);
});

test("home page: sections without anything are left out; when nothing waits, one calm empty state, and health still shows", () => {
  const html = homePage({ questions: [], sessions: [{ name: "meals", state: "running", since: null }], view: view([fresh("machine", {}), fresh(REPO, {})]) }, ctx);
  assert.deepEqual(sectionIds(html), [HOME_HEALTH_ID]);
  assert.equal(html.split("Nothing needs you right now.").length, 2, "exactly one empty state");
  assert.match(html, /<a class="ob-link ob-link--plain" href="\/questions#history">Past questions<\/a>/);
  assert.match(html, /All good<\/span>/);
  // Only one section has something: only that one is shown, and no empty state.
  const one = homePage({ questions: [], sessions: [], view: view([fresh("machine", {}), fresh(REPO, { manual: 1 })]) }, ctx);
  assert.deepEqual(sectionIds(one), ["home-repos", HOME_HEALTH_ID]);
  assert.match(one, /1 check needs you/);
  assert.ok(!one.includes("Nothing needs you right now."));
});

test("home page: questions or Product Lead sessions that cannot be read say so (never a false 'nothing needs you')", () => {
  const html = homePage({ questions: null, sessions: null, view: view([fresh("machine", {})]) }, ctx);
  assert.deepEqual(sectionIds(html), ["home-questions", "home-product-leads", HOME_HEALTH_ID]);
  assert.match(html, /The questions could not be read/);
  assert.match(html, /studio questions --open/);
  assert.match(html, /The Product Lead sessions could not be read/);
  assert.match(html, /studio product sessions/);
  assert.ok(!html.includes("Nothing needs you right now."));
});

test("home page: every value is escaped; hostile Product Lead names and areas with foreign links are left out", () => {
  const html = homePage({
    questions: [q({ summary: HOSTILE, project: HOSTILE, options: [HOSTILE, "b"] }), q({ ref: HOSTILE, summary: "bad ref" })],
    sessions: [{ name: "<b>x</b>", state: "waiting for input", since: NOW }, { name: "ok-name", state: "waiting for input", since: null }],
    view: view([
      fresh("machine", {}, { label: HOSTILE }),
      { ...fresh(REPO, { manual: 1 }), label: HOSTILE },
      { ...fresh("a/b", { manual: 1 }), href: "javascript:alert(1)" },
      { ...fresh("x/y", {}), repo: "../x", href: "/health/repos/../x" },
    ]),
  }, ctx);
  assert.ok(!html.includes("<script>alert"), "no raw markup");
  assert.ok(!html.includes("<b>x</b>"), "a hostile Product Lead name never reaches the page");
  assert.match(html, /&lt;script&gt;alert\(&quot;x&quot;\)&lt;\/script&gt; &amp; &#39;q&#39;/);
  assert.match(html, /<code>ok-name<\/code>[^]*?<p>Waiting for input\. Attach/, "no time: no 'since'");
  assert.ok(!html.includes("javascript:") && !html.includes("/health/repos/../x"), "only an area's own page is linked");
  assert.deepEqual(waitingProductLeads([{ name: "<b>", state: "waiting for input" }, null, { name: "a", state: "ended" }]), []);
});

test("home page: the health summary is the only part that waits for a first result, so app.js never swaps <main> there", () => {
  const waitingView = view([{ key: "machine", label: "This machine", href: "/health/machine", state: "checking", status: "unknown", at: null, counts: null }, { key: `repo:${REPO}`, repo: REPO, label: "example-repo", href: `/health/repos/${REPO}`, state: "missing", status: "unknown", at: null, counts: null }]);
  const html = homePage({ questions: [q({ options: [] })], sessions: [], view: waitingView, waiting: ["machine", "repos"] }, ctx);
  // Exactly one element carries data-health-pending: the health summary, which names itself as the part.
  assert.equal((html.match(/data-health-pending=/g) || []).length, 1);
  assert.match(html, new RegExp(`<section class="studio-section studio-home__section" id="${HOME_HEALTH_ID}" aria-labelledby="${HOME_HEALTH_ID}-h" data-health-pending="machine repos" data-pending-part="${HOME_HEALTH_ID}">`));
  assert.doesNotMatch(html, /<main[^>]*data-health-pending/);
  assert.match(html, /<textarea class="ob-textarea" id="answer-Q-7"/, "the page has a text box the swap must not touch");
  const textarea = html.indexOf("<textarea");
  const part = html.indexOf(`id="${HOME_HEALTH_ID}"`);
  assert.ok(textarea < part && !html.slice(part).includes("<textarea"), "the swapped part holds no form field");
  assert.match(html, /Checking now<\/span>/);
  assert.match(html, /Not checked yet<\/span>/);
  // Nothing waiting: no pending marker at all.
  assert.doesNotMatch(homePage({ questions: [], sessions: [], view: view([fresh("machine", {})]) }, ctx), /data-health-pending/);
  // A missing result that no first run is coming for (the repos run has a result or failed) does not wait.
  assert.doesNotMatch(homePage({ questions: [], sessions: [], view: waitingView, waiting: [] }, ctx).replace(/data-health-pending="machine"/, ""), /data-health-pending/);
});

test("client: pendingPart replaces <main> only for pages that ask for it, and a named part only by a plain id", () => {
  assert.deepEqual(client.pendingPart(undefined), { main: true, id: "" });
  assert.deepEqual(client.pendingPart(null), { main: true, id: "" });
  assert.deepEqual(client.pendingPart(HOME_HEALTH_ID), { main: false, id: HOME_HEALTH_ID });
  for (const bad of ["", "main\"", "#main", "x y", "<b>", "A", "a".repeat(41), "__proto__"]) assert.equal(client.pendingPart(bad), null, bad);
  // The browser side: a named part replaces only that element; <main> is replaced only without one.
  const app = readFileSync(new URL("../dashboard/app.js", import.meta.url), "utf8");
  const load = /async function loadInPlace\(part\) \{[^]*?\n\}\n/.exec(app)[0];
  const [mainBranch, partBranch] = load.split("} else {");
  assert.match(mainBranch, /if \(part\.main\) \{[^]*main\.replaceChildren\(\.\.\.fresh\.childNodes\)/);
  assert.match(partBranch, /document\.getElementById\(part\.id\)[^]*old\.replaceWith\(root\)/);
  assert.doesNotMatch(partBranch.slice(0, partBranch.indexOf("old.replaceWith")).replace(/\/\/.*$/gm, ""), /main/, "the part branch never touches <main>");
  assert.match(load, /if \(!part\) return unexpected\(\);/, "an id of another shape replaces nothing");
  assert.match(app, /waitForResult\(m, m\.pendingKinds\(pending\.dataset\.healthPending\), pending\.dataset\.pendingPart\)/);
});

test("pieces: area lines, since times, repository needs, expiring confirmations", () => {
  assert.deepEqual(areaLine({ state: "fresh", counts: { fail: 1, warn: 2, manual: 1 } }), ["fail", "1 failing, 2 warnings, 1 needs you"]);
  assert.deepEqual(areaLine({ state: "fresh", counts: { warn: 1 } }), ["warn", "1 warning"]);
  assert.deepEqual(areaLine({ state: "fresh", counts: { manual: 2 } }), ["manual", "2 need you"]);
  assert.deepEqual(areaLine({ state: "fresh", counts: { pass: 4 } }), ["pass", "All good"]);
  assert.deepEqual(areaLine({ state: "fresh", counts: { info: 2 } }), ["pass", "All good"]);
  // A result with no checks at all is not "All good" (statusOfCounts says unknown).
  assert.deepEqual(areaLine({ state: "fresh", counts: { pass: 0, warn: 0, fail: 0, manual: 0, info: 0 } }), ["info", "No checks yet"]);
  const none = homePage({ questions: [], sessions: [], view: view([fresh("machine", { pass: 0 })]) }, ctx);
  assert.match(none, /href="\/health\/machine" data-status="unknown"><span class="studio-pointer__name">This machine<\/span><span class="ob-badge">[^]*?No checks yet<\/span>/);
  assert.ok(!none.slice(none.indexOf(`id="${HOME_HEALTH_ID}"`)).includes("All good"));
  for (const [state, text] of [["checking", "Checking now"], ["missing", "Not checked yet"], ["error", "Check did not finish"], ["stale", "Out of date"]]) assert.deepEqual(areaLine({ state, counts: { fail: 3 } }), ["info", text]);
  assert.equal(sinceTime(NaN, NOW), "");
  assert.equal(sinceTime(Date.parse("2026-12-28T09:05:00Z"), NOW), '<time datetime="2026-12-28T09:05:00.000Z">28 Dec, 09:05 UTC</time>');
  assert.equal(sinceTime(Date.parse("2025-03-01T00:00:00Z"), NOW), '<time datetime="2025-03-01T00:00:00.000Z">1 Mar 2025, 00:00 UTC</time>');
  // Expiring confirmations alone open the repository page under Confirmed, where Renew is.
  const v = view([fresh(REPO, { manual: 1 }, { expiring: 2 }), { ...fresh(OTHER, {}, { expiring: 1 }), state: "stale" }, fresh("a/b", {})]);
  assert.deepEqual(repoNeeds(v).map((r) => [r.repo, r.manual, r.expiring, r.stale]), [[REPO, 1, 2, false], [OTHER, 0, 1, true]]);
  const html = homePage({ questions: [], sessions: [], view: v }, ctx);
  assert.match(html, /1 check needs you, 2 confirmations expire within 14 days/);
  assert.match(html, new RegExp(`href="/health/repos/${OTHER}\\?status=confirmed"[^]*?1 confirmation expires within 14 days<\\/span><span class="ob-text-secondary studio-pointer__when">Last checked`));
  assert.deepEqual(repoNeeds(null), []);
  // The board: a verified confirmation that expires within 14 days is counted once as expiring.
  const verify = () => true;
  const entry = { at: NOW, counts: { pass: 1, manual: 3 }, repoId: 9, confirmations: [{ checkId: "a", expiresAt: new Date(NOW + 5 * DAY).toISOString() }, { checkId: "b", expiresAt: new Date(NOW + 60 * DAY).toISOString() }] };
  assert.equal(expiringCount(entry, { verify, now: NOW }), 1);
  assert.deepEqual(effectiveCounts(entry, { verify, now: NOW }), { pass: 1, warn: 1, fail: 0, manual: 1, info: 0, confirmed: 2 });
  assert.equal(expiringCount(entry, { verify: () => false, now: NOW }), 0, "an unverified record is not counted");
  const board = createStatusBoard({ now: () => NOW, verify });
  board.setManaged([REPO]);
  board.seedRepos({ at: new Date(NOW).toISOString(), repos: [{ repo: REPO, ...entry }] });
  assert.equal(board.view().areas[1].expiring, 1);
  board.seedRepos({ at: new Date(NOW).toISOString(), repos: [] });
  const quiet = createStatusBoard({ now: () => NOW, verify });
  quiet.setManaged([REPO]);
  quiet.seedRepos({ at: new Date(NOW).toISOString(), repos: [{ repo: REPO, counts: { pass: 1 } }] });
  assert.equal(Object.hasOwn(quiet.view().areas[1], "expiring"), false, "no key when nothing expires");
});

test("menu: Needs you is first, with a count of open questions and waiting Product Leads only", () => {
  const v = view([fresh("machine", {})]);
  const html = navMenu("", v, { questions: 2, productLeads: 1 });
  assert.match(html, /^<nav aria-label="Console"><p class="ob-nav__heading">Work<\/p><ul class="ob-nav"><li><a class="ob-nav__link" href="\/"><svg class="ob-icon" aria-hidden="true"><use href="#ob-icon-user"\/><\/svg>Needs you<span class="ob-count" data-needs-count>3<span class="ob-visually-hidden"> waiting<\/span><\/span><\/a><\/li><li><a class="ob-nav__link" href="\/products">[^]*?<\/a><\/li><li><a class="ob-nav__link" href="\/questions">[^]*?<\/a><\/li><li class="ob-nav__item"><a class="ob-nav__link" href="\/health">/);
  assert.equal((html.match(/data-needs-count/g) || []).length, 1);
  for (const needs of [null, undefined, {}, { questions: 0, productLeads: 0 }, { questions: null, productLeads: null }, { questions: -2, productLeads: 1.5 }, { questions: "3" }]) {
    assert.doesNotMatch(navMenu("", v, needs), /data-needs-count/, JSON.stringify(needs));
  }
  assert.equal(needsCount({ questions: 4, productLeads: null }), 4);
  assert.equal(needsCount({ questions: null, productLeads: 2 }), 2);
  // Every page's menu carries it (layout passes ctx.needs).
  assert.match(layout({ title: "x", current: "settings", body: "", ctx: { needs: { questions: 1 } } }), /Needs you<span class="ob-count" data-needs-count>1</);
});

test("from: a fixed list of page names; anything else is the Questions page", () => {
  assert.deepEqual(RETURN_TO, { home: "/", questions: "/questions" });
  assert.equal(returnFrom("home"), "home");
  assert.equal(returnFrom("questions"), "questions");
  for (const bad of [undefined, null, "", "Home", "home ", "/", "https://evil.example", "//evil.example", "__proto__", "constructor", "toString", ["home"]]) assert.equal(returnFrom(bad), "questions", String(bad));
});

test("sessions: since is read only from a waiting session with an ISO time; the Lifecycle map is unchanged", () => {
  const out = (sessions) => ({ code: 0, stdout: JSON.stringify({ ok: true, sessions }) });
  const r = out([{ name: "alpha", state: "waiting for input", since: "2026-12-29T11:00:00.000Z" }, { name: "beta", state: "waiting for input", since: "yesterday" }, { name: "gamma", state: "running", since: "2026-12-29T11:00:00.000Z" }, { name: "<b>", state: "running" }]);
  assert.deepEqual(readSessionList(r), [{ name: "alpha", state: "waiting for input", since: Date.parse("2026-12-29T11:00:00Z") }, { name: "beta", state: "waiting for input", since: null }, { name: "gamma", state: "running", since: null }]);
  assert.deepEqual([...readSessions(r)], [["alpha", "waiting for input"], ["beta", "waiting for input"], ["gamma", "running"]]);
  assert.equal(readSessionList({ code: 1, stdout: "" }), null);
});

// ---------- the route ----------

let dir, stateDir, server, port, cookie, csrf;

function writeStub() {
  const stub = join(dir, "studio");
  writeFileSync(stub, `#!/usr/bin/env node
const fs = require("node:fs");
const here = ${JSON.stringify(dir)};
const a = process.argv.slice(2);
fs.appendFileSync(here + "/calls.log", JSON.stringify(a) + "\\n");
if (a[0] === "product" && a[1] === "sessions") {
  if (!fs.existsSync(here + "/sessions.json")) process.exit(1);
  const out = fs.readFileSync(here + "/sessions.json", "utf8");
  // slow-sessions: answer only once the file "release" exists (a first check can finish meanwhile)
  const wait = () => (!fs.existsSync(here + "/slow-sessions") || fs.existsSync(here + "/release") ? (process.stdout.write(out), process.exit(0)) : setTimeout(wait, 20));
  wait();
  return;
}
if (a[0] === "doctor") {
  process.stdout.write(JSON.stringify({ version: "t", os: "t", checks: [{ id: "node", group: "machine", status: "pass", title: "Node" }] }));
  process.exit(0);
}
if (a[0] === "config" && a[1] === "list") {
  process.stdout.write(JSON.stringify([{ key: "STUDIO_REPOS", kind: "text", value: ${JSON.stringify(REPO)}, default: "", description: "Repos", cliOnly: true }, { key: "STUDIO_CHANNEL", kind: "enum", value: "none", default: "telegram", description: "Channel", cliOnly: true }]));
  process.exit(0);
}
process.exit(0);
`);
  chmodSync(stub, 0o755);
  return stub;
}
const calls = () => (existsSync(join(dir, "calls.log")) ? readFileSync(join(dir, "calls.log"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);
const setSessions = (sessions) => (sessions === null ? rmSync(join(dir, "sessions.json"), { force: true }) : writeFileSync(join(dir, "sessions.json"), JSON.stringify({ ok: true, sessions })));

function request(path, { method = "GET", headers = {}, body } = {}) {
  return new Promise((done, fail) => {
    const all = { Host: `127.0.0.1:${port}`, Cookie: cookie, ...headers };
    for (const k of Object.keys(all)) if (all[k] === undefined) delete all[k];
    const req = http.request({ host: "127.0.0.1", port, path, method, headers: all }, (res) => {
      let data = "";
      res.setEncoding("utf8");
      res.on("data", (c) => (data += c));
      res.on("end", () => done({ status: res.statusCode, headers: res.headers, body: data }));
    });
    req.on("error", fail);
    if (body !== undefined) req.write(body);
    req.end();
  });
}
function post(path, fields, headers = {}) {
  const body = new URLSearchParams({ csrf, ...fields }).toString();
  return request(path, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded", "Content-Length": Buffer.byteLength(body), Origin: `http://127.0.0.1:${port}`, "Sec-Fetch-Site": "same-origin", ...headers }, body });
}
const askOne = (over) => ask(stateDir, { project: "notes", action: "question", summary: "A question", ...over }, new Date()).question.ref;

before(async () => {
  dir = mkdtempSync(join(tmpdir(), "studio-console-home-"));
  chmodSync(dir, 0o700);
  stateDir = join(dir, "state");
  mkdirSync(join(stateDir, "director"), { recursive: true, mode: 0o700 });
  chmodSync(stateDir, 0o700);
  // The last repository check, as `studio repo check` leaves it: two checks need you.
  const seed = join(dir, ".repo-health.json");
  writeFileSync(seed, JSON.stringify({ at: new Date().toISOString(), repos: [{ repo: REPO, kind: "product", status: "warn", counts: { pass: 10, manual: 2 } }] }), { mode: 0o600 });
  server = createServer({ studioCommand: UNLINKED, studioBin: writeStub(), codexHome: join(dir, "no-codex"), harnessStatus: async () => null, stateDir, repoStatusFile: seed, sessionsCacheMs: 0 });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  port = server.address().port;
  const r = await request(`/?k=${server.launchKey}`, { headers: { Cookie: undefined } });
  assert.equal(r.headers.location, "/console/signed-in?to=home", "the launch link lands on the home page");
  cookie = r.headers["set-cookie"][0].split(";")[0];
  csrf = /name="csrf" value="([0-9a-f]+)"/.exec((await request("/health")).body)[1]; // the overview offers Check now (no check runs on a view)
});
after(() => {
  server.close();
  rmSync(dir, { recursive: true, force: true });
});

test("GET /: signed in and same-origin like every page; GET only; reads the sessions once and starts no check", async () => {
  setSessions([]);
  assert.equal((await request("/", { headers: { Cookie: undefined } })).status, 401);
  assert.equal((await request("/", { headers: { "Sec-Fetch-Site": "cross-site" } })).status, 403);
  assert.equal((await request("/", { headers: { "Sec-Fetch-Site": "same-site" } })).status, 403);
  assert.equal((await request("/", { method: "POST", headers: { Origin: `http://127.0.0.1:${port}` } })).status, 405);
  assert.equal((await request("/", { headers: { Host: "evil.example" } })).status, 421);
  const before = calls().length;
  const page = await request("/");
  assert.equal(page.status, 200);
  assert.match(page.headers["content-security-policy"], /default-src 'self'; frame-ancestors 'none'/);
  assert.match(page.body, /<h1 class="studio-title">Needs you<\/h1>/);
  assert.deepEqual(calls().slice(before), [["product", "sessions", "--json", "--pending"]], "one session read and nothing else: no doctor, no repo check, no GitHub");
  assert.equal(server.health.machine.snapshot().attempted, false, "the home page never starts a check");
  assert.equal(server.health.repos.snapshot().attempted, false);
  // The seeded repository check: its needs-you checks are listed, linked with the Needs-you filter.
  assert.match(page.body, new RegExp(`<a class="studio-pointer" href="/health/repos/${REPO}\\?status=manual">[^]*?2 checks need you`));
  // This machine has no result and its first run is about to start: only the health part waits.
  assert.match(page.body, /data-health-pending="machine" data-pending-part="home-health"/);
  // The signed-in hop and the brand link go to the home page.
  assert.match((await request("/console/signed-in?to=home", { headers: { Cookie: undefined } })).body, /content="0;url=\/">/);
  assert.match(page.body, /<a class="ob-brand" href="\/">/);
});

test("GET /: questions and waiting Product Leads, and the menu count on every page", async () => {
  const a = askOne({ summary: `Ship ${HOSTILE}?`, options: ["yes", "no"], tier: "chat" });
  setSessions([{ name: "pantry", started: "2026-12-29T10:00:00.000Z", state: "waiting for input", since: "2026-12-29T10:30:00.000Z" }, { name: "meals", started: "2026-12-29T10:00:00.000Z", state: "running" }, { name: "<x>", state: "waiting for input" }]);
  const page = (await request("/")).body;
  assert.match(page, new RegExp(`<code>${a}</code> Ship &lt;script&gt;`));
  assert.ok(!page.includes("<script>alert"));
  assert.match(page, /<code>pantry<\/code>/);
  assert.match(page, /studio product attach pantry|bin\/studio product attach pantry/);
  const open = readLines(paths(stateDir).questions).filter((x) => findQuestion(stateDir, x.ref)?.status === "open").length;
  const count = (body) => Number((/data-needs-count>(\d+)</.exec(body) || [])[1] ?? 0);
  assert.equal(count(page), open + 1, "open questions + the one waiting Product Lead");
  // Other pages show the same count without reading the sessions again.
  const before = calls().length;
  assert.equal(count((await request("/settings")).body), open + 1);
  assert.ok(!calls().slice(before).some((c) => c[0] === "product"), "the menu never starts a process");
  // The Product Lead stopped waiting: the next home view updates the count.
  setSessions([{ name: "pantry", started: "2026-12-29T10:00:00.000Z", state: "running" }]);
  const later = (await request("/")).body;
  assert.equal(count(later), open);
  assert.ok(!later.includes('id="home-product-leads"'), "no waiting Product Lead: the section is left out");
  // The sessions cannot be read: the home page says so, the count keeps the last known value.
  setSessions(null);
  assert.match((await request("/")).body, /The Product Lead sessions could not be read/);
});

test("POST from the home page: the answer returns home (303 to /), with the toast", async () => {
  setSessions([]);
  const ref = askOne({ summary: "Pick one", options: ["alpha", "beta"], tier: "chat" });
  const home = (await request("/")).body;
  assert.match(home, new RegExp(`<input type="hidden" name="ref" value="${ref}"><input type="hidden" name="from" value="home">`));
  const r = await post("/questions/answer", { ref, answer: "alpha", from: "home" });
  assert.equal(r.status, 303, r.body);
  assert.equal(r.headers.location, "/?done=answered");
  assert.equal(findQuestion(stateDir, ref).answer.answer, "alpha");
  const back = (await request("/?done=answered")).body;
  assert.match(back, /Answer recorded\./);
  assert.ok(!back.includes(`<code>${ref}</code>`), "an answered question leaves the home page");
  // The Questions page still answers to itself.
  const other = askOne({ summary: "Another", options: ["x", "y"], tier: "chat" });
  assert.equal((await post("/questions/answer", { ref: other, answer: "x" })).headers.location, "/questions?done=answered");
});

test("POST from the home page: the confirm step of a dashboard-tier question keeps from=home; Cancel and the record return home", async () => {
  const ref = askOne({ action: "deploy", summary: "Deploy notes", options: ["approve", "hold"] });
  const step = await post("/questions/answer", { ref, answer: "approve", from: "home" });
  assert.equal(step.status, 200);
  assert.match(step.body, new RegExp(`<input type="hidden" name="answer" value="approve"><input type="hidden" name="step" value="confirm"><input type="hidden" name="from" value="home">`));
  assert.match(step.body, /<a class="ob-button ob-button--ghost" href="\/">Cancel<\/a>/);
  assert.equal(findQuestion(stateDir, ref).status, "open", "nothing recorded before the confirm step");
  const done = await post("/questions/answer", { ref, answer: "approve", step: "confirm", from: "home" });
  assert.equal(done.status, 303);
  assert.equal(done.headers.location, "/?done=answered");
  assert.equal(findQuestion(stateDir, ref).answer.answer, "approve");
  // From the Questions page the confirm step is unchanged.
  const other = askOne({ action: "deploy", summary: "Deploy pantry", options: ["approve", "hold"] });
  const page = (await post("/questions/answer", { ref: other, answer: "hold" })).body;
  assert.ok(!page.includes('name="from"'));
  assert.match(page, /href="\/questions">Cancel<\/a>/);
});

test("POST from the home page: Withdraw returns home; a refusal links back home", async () => {
  const ref = askOne({ summary: "Withdraw me" });
  const r = await post("/questions/withdraw", { ref, reason: "not needed", from: "home" });
  assert.equal(r.status, 303);
  assert.equal(r.headers.location, "/?done=withdrawn");
  assert.equal(findQuestion(stateDir, ref).status, "withdrawn");
  const again = await post("/questions/withdraw", { ref, from: "home" });
  assert.equal(again.status, 409);
  assert.match(again.body, /<a class="ob-link ob-link--plain" href="\/">Back to Needs you<\/a>/);
  const refused = await post("/questions/answer", { ref: "Q-999999", answer: "x", from: "home" });
  assert.equal(refused.status, 404);
  assert.match(refused.body, /href="\/">Back to Needs you</);
});

test("from tampering: an address or any other value returns to the Questions page, never elsewhere", async () => {
  for (const from of ["https://evil.example", "//evil.example", "/", "/health", "Home", "home ", "__proto__", "constructor", "home\r\nLocation: x", ""]) {
    const ref = askOne({ summary: "Tamper", options: ["a", "b"], tier: "chat" });
    const r = await post("/questions/answer", { ref, answer: "a", from });
    assert.equal(r.status, 303, from);
    assert.equal(r.headers.location, "/questions?done=answered", from);
  }
  const w = askOne({ summary: "Tamper withdraw" });
  assert.equal((await post("/questions/withdraw", { ref: w, from: "https://evil.example" })).headers.location, "/questions?done=withdrawn");
  // Two from fields: URLSearchParams takes the first; still only a name from the list.
  const ref = askOne({ summary: "Two", options: ["a", "b"], tier: "chat" });
  const body = `csrf=${csrf}&ref=${ref}&answer=a&from=https%3A%2F%2Fevil.example&from=home`;
  const r = await request("/questions/answer", { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded", "Content-Length": Buffer.byteLength(body), Origin: `http://127.0.0.1:${port}`, "Sec-Fetch-Site": "same-origin" }, body });
  assert.equal(r.headers.location, "/questions?done=answered");
});

test("the home page's forms keep every POST protection: no CSRF token, another origin or cross-site is refused, nothing recorded", async () => {
  const ref = askOne({ summary: "Protected", options: ["a", "b"], tier: "chat" });
  for (const [fields, headers] of [[{ csrf: "" }, {}], [{}, { Origin: "http://evil.example" }], [{}, { "Sec-Fetch-Site": "cross-site" }], [{}, { Origin: undefined }]]) {
    const r = await post("/questions/answer", { ref, answer: "a", from: "home", ...fields }, headers);
    assert.equal(r.status, 403, JSON.stringify([fields, headers]));
  }
  assert.equal(findQuestion(stateDir, ref).status, "open");
});

test("a Console without its state folder: the home page says the questions could not be read, and shows no count for them", async () => {
  const s = createServer({ studioCommand: UNLINKED, studioBin: join(dir, "studio"), codexHome: join(dir, "no-codex"), harnessStatus: async () => null });
  await new Promise((r) => s.listen(0, "127.0.0.1", r));
  const p = s.address().port;
  const get = (path, c) => new Promise((done, fail) => {
    const req = http.request({ host: "127.0.0.1", port: p, path, headers: { Host: `127.0.0.1:${p}`, ...(c ? { Cookie: c } : {}) } }, (res) => {
      let d = "";
      res.setEncoding("utf8").on("data", (x) => (d += x)).on("end", () => done({ status: res.statusCode, headers: res.headers, body: d }));
    });
    req.on("error", fail);
    req.end();
  });
  try {
    setSessions([]);
    const c = (await get(`/?k=${s.launchKey}`)).headers["set-cookie"][0].split(";")[0];
    const page = await get("/", c);
    assert.equal(page.status, 200);
    assert.match(page.body, /The questions could not be read/);
    assert.doesNotMatch(page.body, /data-needs-count/);
    assert.ok(!page.body.includes("Nothing needs you right now."));
  } finally {
    s.close();
  }
});

// ---------- review round ----------

test("the Products page's menu count is the one after its own session read", async () => {
  setSessions([]);
  await request("/"); // count: no waiting Product Lead
  setSessions([{ name: "pantry", started: "2026-12-29T10:00:00.000Z", state: "waiting for input" }]);
  const open = readLines(paths(stateDir).questions).filter((x) => findQuestion(stateDir, x.ref)?.status === "open").length;
  const page = await request("/products");
  assert.equal(page.status, 200);
  assert.equal(Number((/data-needs-count>(\d+)</.exec(page.body) || [])[1] ?? 0), open + 1);
  setSessions([]);
});

test("error pages lead back to Needs you", async () => {
  const nf = await request("/nope");
  assert.equal(nf.status, 404);
  assert.match(nf.body, /<a class="ob-link ob-link--plain" href="\/">Back to Needs you<\/a>/);
  assert.ok(!nf.body.includes("Back to Health"));
});

test("Product Lead sessions are read once for quick reloads (home and Products share it); Start and Stop clear it", async () => {
  const s = createServer({ studioCommand: UNLINKED, studioBin: join(dir, "studio"), codexHome: join(dir, "no-codex"), harnessStatus: async () => null, stateDir, sessionsCacheMs: 60_000 });
  await new Promise((r) => s.listen(0, "127.0.0.1", r));
  const p = s.address().port;
  const req = (path, { method = "GET", headers = {}, body } = {}) => new Promise((done, fail) => {
    const r = http.request({ host: "127.0.0.1", port: p, path, method, headers: { Host: `127.0.0.1:${p}`, ...headers } }, (res) => {
      let d = "";
      res.setEncoding("utf8").on("data", (x) => (d += x)).on("end", () => done({ status: res.statusCode, headers: res.headers, body: d }));
    });
    r.on("error", fail);
    if (body !== undefined) r.write(body);
    r.end();
  });
  const sessionReads = () => calls().filter((c) => c[0] === "product" && c[1] === "sessions").length;
  try {
    setSessions([{ name: "pantry", started: "2026-12-29T10:00:00.000Z", state: "waiting for input" }]);
    const c = (await req(`/?k=${s.launchKey}`)).headers["set-cookie"][0].split(";")[0];
    const token = /name="csrf" value="([0-9a-f]+)"/.exec((await req("/health", { headers: { Cookie: c } })).body)[1];
    const before = sessionReads();
    assert.match((await req("/", { headers: { Cookie: c } })).body, /<code>pantry<\/code>/);
    await req("/", { headers: { Cookie: c } });
    await req("/products", { headers: { Cookie: c } });
    assert.equal(sessionReads(), before + 1, "one read for three quick views");
    setSessions([]);
    assert.match((await req("/", { headers: { Cookie: c } })).body, /<code>pantry<\/code>/, "still the kept read");
    const form = new URLSearchParams({ csrf: token, name: "pantry" }).toString();
    const stop = await req("/products/lead/stop", { method: "POST", headers: { Cookie: c, Origin: `http://127.0.0.1:${p}`, "Sec-Fetch-Site": "same-origin", "Content-Type": "application/x-www-form-urlencoded", "Content-Length": Buffer.byteLength(form) }, body: form });
    assert.equal(stop.status, 303);
    const after = await req("/", { headers: { Cookie: c } });
    assert.ok(!after.body.includes("<code>pantry</code>"), "Stop cleared the kept read");
    assert.equal(sessionReads(), before + 2);
  } finally {
    s.close();
  }
});

test("a first health check that finishes during the session read: the page shows its result (one board snapshot, read after it)", async () => {
  setSessions([]);
  writeFileSync(join(dir, "slow-sessions"), "");
  rmSync(join(dir, "release"), { force: true });
  try {
    assert.equal(server.health.machine.snapshot().attempted, false);
    const page = request("/");
    // The session read is under way; the first doctor run starts and finishes before it answers.
    while (!calls().some((c) => c[0] === "product" && c[1] === "sessions" && existsSync(join(dir, "slow-sessions")))) await new Promise((r) => setTimeout(r, 10));
    await new Promise((r) => setTimeout(r, 50));
    await server.health.machine.refresh();
    assert.ok(server.health.machine.snapshot().result, "the first result is in");
    writeFileSync(join(dir, "release"), "");
    const body = (await page).body;
    const health = body.slice(body.indexOf(`id="${HOME_HEALTH_ID}"`));
    assert.match(health, /href="\/health\/machine" data-status="pass"><span class="studio-pointer__name">This machine<\/span>[^]*?All good<\/span><span class="ob-text-secondary studio-pointer__when">Checked /);
    assert.ok(!health.includes("Not checked yet"), "never the old 'missing' state left without a pending marker");
    assert.match(body, /<a class="ob-nav__link" href="\/health\/machine">This machine<span class="ob-nav__status ob-nav__status--ok"/, "the menu uses the same snapshot");
  } finally {
    rmSync(join(dir, "slow-sessions"), { force: true });
    rmSync(join(dir, "release"), { force: true });
  }
});
