// The Console's Costs page (dashboard/costs-page.js): the sums per currency first, product cards and a category
// dropdown that filter (kept in the address and across Add, Edit and End), renewals, entries with their history, the
// Director's forms (same lib functions as studio costs, source console or console-remote), CSRF and Origin like every
// other POST, escaping, and a spend question's cost on its card; its Approve becomes one entry.
// A temporary state folder and a stub studio; never the real Console, its ports or state.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { appendFileSync, chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "../dashboard/server.js";
import { createStudioCommand } from "../dashboard/studio-command.js";
import { costsPage, parseCostFilter, costQuery } from "../dashboard/costs-page.js";
import { spendLine } from "../dashboard/pages.js";
import { writeRemote } from "../lib/console-remote.js";
import { ask, state } from "../lib/director.js";
import * as C from "../lib/costs.js";
import { CATEGORIES, CURRENCIES, CADENCES } from "../lib/spend.js";
import { PRODUCT, HARNESS } from "./repo-fixtures.js";
import { LOGIN, NAME, PHONE } from "./console-remote-fixtures.js";

const UNLINKED = createStudioCommand({ cwd: new URL("..", import.meta.url).pathname.replace(/\/$/, ""), env: { PATH: "" }, standardDirs: [] });
const DIRECTOR_CLI = new URL("../lib/director-cli.js", import.meta.url).pathname;
const HOSTILE = '<script>alert("x")</script>';
const T0 = Date.parse("2026-12-30T10:00:00.000Z");
const TODAY = C.localDay(new Date(T0));
const PRODUCTS = { ok: true, repo: "example-org/platform", products: [
  { name: "notes", location: "kickoff", branch: "product/notes-kickoff", status: "ok", current: "Spec and prototype", stages: [], unverified: 0, leftover: false },
  { name: "tally", location: "main", branch: null, status: "ok", current: "Build", stages: [], unverified: 0, leftover: false },
] };

let dir, stateDir, server, port, cookie, remoteCookie, csrf;

function writeStub() {
  const stub = join(dir, "studio");
  writeFileSync(stub, `#!/usr/bin/env node
const a = process.argv.slice(2);
if (a[0] === "questions") {
  const r = require("node:child_process").spawnSync(process.execPath, [${JSON.stringify(DIRECTOR_CLI)}, ...a], { env: { PATH: process.env.PATH, STUDIO_STATE_DIR: ${JSON.stringify(join(dir, "state"))} }, encoding: "utf8" });
  process.stdout.write(r.stdout); process.exit(r.status);
}
if (a[0] === "product" && a[1] === "list") { process.stdout.write(${JSON.stringify(JSON.stringify(PRODUCTS))}); process.exit(0); }
if (a[0] === "product" && a[1] === "sessions") { process.stdout.write('{"ok":true,"sessions":[]}'); process.exit(0); }
if (a[0] === "config" && a[1] === "list") { process.stdout.write(JSON.stringify([{ key: "STUDIO_REPOS", kind: "text", value: ${JSON.stringify(PRODUCT)}, default: "", description: "Repos", cliOnly: true }, { key: "STUDIO_CURRENCY", kind: "enum", value: "GBP", default: "EUR", description: "Currency", cliOnly: false }])); process.exit(0); }
process.exit(0);
`);
  chmodSync(stub, 0o755);
  return stub;
}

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
const origin = () => `http://127.0.0.1:${port}`;
function post(path, fields, headers = {}) {
  const body = new URLSearchParams({ csrf, ...fields }).toString();
  return request(path, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded", "Content-Length": Buffer.byteLength(body), Origin: origin(), "Sec-Fetch-Site": "same-origin", ...headers }, body });
}
const remote = (path, { headers = {}, ...o } = {}) => request(path, { ...o, headers: { Host: NAME, "Tailscale-User-Login": LOGIN, "X-Forwarded-For": PHONE.ips[0], "Sec-Fetch-Site": "same-origin", Cookie: remoteCookie, ...headers } });
function remotePost(path, fields, headers = {}) {
  const body = new URLSearchParams({ csrf, ...fields }).toString();
  return remote(path, { method: "POST", body, headers: { "Content-Type": "application/x-www-form-urlencoded", "Content-Length": Buffer.byteLength(body), Origin: `https://${NAME}`, ...headers } });
}
const NAV = { "Sec-Fetch-Site": "none", "Sec-Fetch-Mode": "navigate", "Sec-Fetch-Dest": "document" };
const cookieOf = (r) => ((r.headers["set-cookie"] ?? [])[0] ?? "").split(";")[0];
const VALID = { product: "tally", category: "hosting", what: "Web hosting", provider: "Provider X", amount: "12", currency: "EUR", cadence: "monthly", starts: "", renews: "2027-01-05", ends: "", approval: "", note: "" };
const ledger = () => C.readLedger(stateDir, { questions: state(stateDir) }).entries;
const reset = () => {
  rmSync(C.costPaths(stateDir).dir, { recursive: true, force: true });
  rmSync(join(stateDir, "director"), { recursive: true, force: true });
};

before(async () => {
  dir = mkdtempSync(join(tmpdir(), "studio-console-costs-"));
  chmodSync(dir, 0o700);
  stateDir = join(dir, "state");
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  server = createServer({ studioCommand: UNLINKED, studioBin: writeStub(), codexHome: join(dir, "no-codex"), harnessStatus: async () => HARNESS, stateDir, now: () => T0, remoteCacheMs: 0, liveStatus: async () => null });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  port = server.address().port;
  cookie = cookieOf(await request(`/?k=${server.launchKey}`, { headers: { Cookie: undefined } }));
  writeRemote(stateDir, { v: 1, name: NAME, login: LOGIN, port, devices: [PHONE], at: new Date(T0).toISOString() });
  remoteCookie = cookieOf(await remote("/", { headers: { Cookie: undefined, ...NAV } }));
  csrf = /name="csrf" value="([0-9a-f]+)"/.exec((await request("/costs")).body)[1];
});
after(() => {
  server.close();
  rmSync(dir, { recursive: true, force: true });
});

test("the menu lists Costs after Lessons in the Work group, with its own coin; an empty ledger explains how costs get here, with the commands to copy", async () => {
  reset();
  const r = await request("/costs");
  assert.equal(r.status, 200);
  assert.match(r.headers["content-security-policy"] ?? "", /default-src 'self'/);
  const links = [...r.body.matchAll(/<a class="ob-nav__link" href="([^"]+)"/g)].map((m) => m[1]).filter((h) => !h.startsWith("/health/"));
  assert.deepEqual(links.slice(0, 6), ["/", "/products", "/questions", "/health", "/lessons", "/costs"]);
  const work = r.body.slice(r.body.indexOf('<p class="ob-nav__heading">Work</p>'), r.body.indexOf('<div class="studio-nav__ref">'));
  assert.match(work, /<a class="ob-nav__link" href="\/costs" aria-current="page"><svg class="ob-icon" aria-hidden="true"><use href="#ob-icon-costs"\/><\/svg>Costs/);
  assert.match(r.body, /<h1 class="studio-title">Costs<\/h1>/);
  assert.match(r.body, /The Claude subscription is not counted here/);
  assert.match(r.body, /No costs yet/);
  assert.match(r.body, /costs add --product studio --category tools/);
  assert.match(r.body, /ask --project tally --action spend --amount 12/);
  assert.match(r.body, /class="ob-copy/, "commands come with the copy button");
  // Dropdowns for every known value; the default currency is STUDIO_CURRENCY from the settings.
  for (const v of [...CATEGORIES, ...CADENCES]) assert.match(r.body, new RegExp(`<option value="${v}"`));
  assert.match(r.body, /<select id="ca-currency" name="currency">(?:<option value="[A-Z]{3}"(?: selected)?>[A-Z]{3}<\/option>)+<\/select>/);
  assert.match(r.body, /<option value="GBP" selected>GBP<\/option>/);
  assert.equal([...r.body.matchAll(/<select id="ca-currency"[\s\S]*?<\/select>/g)][0][0].match(/<option/g).length, CURRENCIES.length);
  assert.match(r.body, /<select id="ca-product" name="product"><option value="studio" selected>Shared by the studio<\/option><option value="notes">notes<\/option><option value="tally">tally<\/option><\/select>/);
  assert.match(r.body, /inputmode="decimal"/);
});

test("add, edit and end from the Console: new revisions with source console, filters kept, toasts, history on the entry", async () => {
  reset();
  let r = await post("/costs/add", { ...VALID, "f-product": "tally" });
  assert.equal(r.status, 303);
  assert.equal(r.headers.location, "/costs?product=tally&entry=C-1&done=cost-added");
  r = await request(r.headers.location);
  assert.match(r.body, /Cost added\./);
  assert.match(r.body, /<section class="ob-card studio-cost-entry" id="cost-entry"/);
  assert.match(r.body, /<h2 class="ob-card__title" id="cost-entry-h"><code>C-1<\/code> Web hosting<\/h2>/);
  r = await post("/costs/edit", { ...VALID, id: "C-1", amount: "15.50", provider: "", "f-product": "tally", "f-entry": "C-1" });
  assert.equal(r.headers.location, "/costs?product=tally&entry=C-1&done=cost-saved");
  r = await post("/costs/end", { id: "C-1", on: "2027-01-31", note: "moved" });
  assert.equal(r.headers.location, "/costs?entry=C-1&done=cost-ended");
  const [e] = ledger();
  assert.deepEqual([e.rev, e.amountMinor, e.provider, e.status, e.ends, e.history.map((h) => h.source)], [3, 1550, undefined, "ended", "2027-01-31", ["console", "console", "console"]]);
  r = await request("/costs?entry=C-1");
  assert.match(r.body, /<th scope="row">Revision 3<\/th>/);
  assert.match(r.body, /Ended/);
  assert.doesNotMatch(r.body, /End this cost/, "an ended cost cannot be ended again");
  r = await post("/costs/end", { id: "C-1" });
  assert.equal(r.status, 422);
  assert.match(r.body, /Not ended/);
  assert.match(r.body, /already ended/);
});

test("a refusal shows the form again with what was typed and the reason, escaped; bad ids and unknown entries are refused", async () => {
  reset();
  let r = await post("/costs/add", { ...VALID, what: HOSTILE, amount: "12,50" });
  assert.equal(r.status, 422);
  assert.match(r.body, /<details class="ob-card studio-lesson-add" open>/);
  assert.match(r.body, /Not added/);
  assert.match(r.body, /dot for decimals/);
  assert.match(r.body, /value="12,50"/);
  assert.ok(!r.body.includes("<script>alert"), "nothing unescaped");
  assert.match(r.body, /value="&lt;script&gt;alert\(&quot;x&quot;\)&lt;\/script&gt;"/);
  r = await post("/costs/add", { ...VALID, what: HOSTILE });
  assert.match(r.body, /plain words/);
  r = await post("/costs/add", { ...VALID, product: "ghost" });
  assert.match(r.body, /unknown product ghost/);
  assert.equal(ledger().length, 0);
  r = await post("/costs/edit", { ...VALID, id: "nope" });
  assert.equal(r.status, 400);
  r = await post("/costs/edit", { ...VALID, id: "C-9" });
  assert.equal(r.status, 404);
  // An edit refusal reopens Edit on the entry.
  await post("/costs/add", VALID);
  r = await post("/costs/edit", { ...VALID, id: "C-1", amount: "0" });
  assert.equal(r.status, 422);
  assert.match(r.body, /<details class="studio-withdraw" open><summary>Edit this cost<\/summary>/);
  assert.match(r.body, /Not saved/);
});

test("CSRF and Origin are checked like every other POST; GET on a form route is refused", async () => {
  reset();
  assert.equal((await post("/costs/add", { ...VALID, csrf: "0".repeat(64) })).status, 403);
  assert.equal((await post("/costs/add", VALID, { Origin: "https://evil.example" })).status, 403);
  assert.equal((await post("/costs/add", VALID, { "Sec-Fetch-Site": "cross-site" })).status, 403);
  assert.equal((await request("/costs/add")).status, 405);
  assert.equal((await request("/costs", { headers: { "Sec-Fetch-Site": "cross-site" } })).status, 403);
  assert.equal(ledger().length, 0);
});

test("sums first, per currency and never converted; product cards and the category dropdown filter, kept in the address; renewals with a passed day marked", async () => {
  reset();
  const now = new Date(T0);
  const add = (o) => C.addCost(stateDir, { ...VALID, ...o }, { source: "console", known: ["tally", "notes"], now, today: TODAY });
  add({ renews: "2027-01-05" });
  add({ product: "notes", category: "domain", what: "Domain for notes", cadence: "yearly", amount: "12.99", currency: "USD", starts: "2025-12-01", renews: "2026-12-01" });
  add({ product: "studio", category: "tools", amount: "8", renews: "" });
  add({ product: "tally", category: "other", cadence: "one-off", amount: "100", renews: "" });
  let r = await request("/costs");
  const sums = r.body.indexOf('id="cost-sums-h"');
  assert.ok(sums > 0 && sums < r.body.indexOf('id="cost-entries-h"') && sums < r.body.indexOf("Upcoming renewals"), "the sums come first");
  assert.match(r.body, /<h3 class="studio-cost-total__cur">EUR<\/h3>\s*<dl class="studio-cost-total__list">\s*<div><dt>Monthly run-rate<\/dt><dd>€20\.00<\/dd><\/div>\s*<div><dt>Yearly projection<\/dt><dd>€240\.00<\/dd><\/div>\s*<div><dt>One-off this year<\/dt><dd>€100\.00<\/dd><\/div>/);
  assert.match(r.body, /<h3 class="studio-cost-total__cur">USD<\/h3>\s*<dl class="studio-cost-total__list">\s*<div><dt>Monthly run-rate<\/dt><dd>\$1\.08<\/dd><\/div>/);
  assert.match(r.body, /Rounded to the cent\./);
  // Product cards: All, studio first, then the products; submit buttons in a GET form, the category kept.
  assert.match(r.body, /<form class="studio-stats" method="get" action="\/costs"/);
  assert.match(r.body, /<button type="submit" name="product" value="" class="ob-stat" aria-pressed="true"><span class="ob-stat__label">All<\/span><span class="ob-stat__value">4<\/span><\/button>/);
  assert.match(r.body, /name="product" value="studio" class="ob-stat" aria-pressed="false"><span class="ob-stat__label">Shared \(studio\)<\/span><span class="ob-stat__value">1<\/span>/);
  // Renewals: the passed one first, marked.
  const renew = r.body.slice(r.body.indexOf('id="cost-renew-h"'), r.body.indexOf("</section>", r.body.indexOf('id="cost-renew-h"')));
  assert.ok(renew.indexOf("2026-12-01") < renew.indexOf("2027-01-05"));
  assert.match(renew, /<time datetime="2026-12-01">2026-12-01<\/time> <a class="ob-link" href="\/costs\?entry=C-2#cost-entry"><code>C-2<\/code><\/a> Domain[^<]*<span class="studio-cost-renewal__amount">\$12\.99 a year<\/span> <span class="ob-badge ob-badge--warning">[\s\S]*?Renewal day passed/);
  // Filtered by product, then by category too: the address carries both, the cards keep the category.
  r = await request("/costs?product=tally");
  assert.match(r.body, /What it costs: tally/);
  assert.match(r.body, /name="product" value="" class="ob-stat" aria-pressed="false"/);
  assert.match(r.body, /name="product" value="" class="ob-stat" aria-pressed="true"><span class="ob-stat__label">tally/, "the pressed card clears the filter");
  assert.doesNotMatch(r.body.slice(r.body.indexOf('id="cost-entries-h"')), /Domain/);
  r = await request("/costs?product=tally&category=other");
  assert.match(r.body, /What it costs: tally, other/);
  assert.match(r.body, /<form class="studio-stats" method="get" action="\/costs" aria-label="Show only one product's costs"><input type="hidden" name="category" value="other">/);
  assert.match(r.body, /<a class="ob-button ob-button--ghost" href="\/costs">Show all<\/a>/);
  // Unknown filter values are ignored.
  r = await request(`/costs?product=${encodeURIComponent(HOSTILE)}&category=rent&entry=L-1`);
  assert.equal(r.status, 200);
  assert.ok(!r.body.includes("<script>alert"));
  assert.match(r.body, /What it costs<\/h2>/);
  // The table: in its own labelled scroll box, cells labelled for the narrow layout, a row header per entry.
  assert.match(r.body, /<div class="studio-cost-wrap"><div class="ob-table-scroll" role="region" tabindex="0" aria-label="Cost entries"><table class="ob-table studio-cost-table">/);
  assert.match(r.body, /<th scope="row"><a class="ob-link" href="\/costs\?entry=C-1#cost-entry">C-1<\/a><\/th>\s*<td data-label="What"><span class="studio-cost-cell">Web hosting<br><span class="ob-text-secondary">Provider X<\/span><\/span><\/td>/);
});

test("a spend question shows its cost on the card; the Director's Approve in the Console records exactly one entry, linked to the question", async () => {
  reset();
  const q = ask(stateDir, { project: "tally", action: "spend", summary: "Approve hosting for tally?", spend: { amount: "12", cadence: "monthly", category: "hosting", what: "Web hosting", provider: "Provider X", product: "tally" } }, new Date(T0)).question;
  const plain = ask(stateDir, { project: "tally", action: "spend", summary: "Buy a domain?", options: ["yes", "no"] }, new Date(T0)).question;
  let r = await request("/questions");
  // The structured cost is the first thing in the card's body, labelled, above the agent's words.
  assert.match(r.body, /<div class="ob-card__body ob-stack">\n<div class="studio-spend"><p class="studio-spend__label">Approve records exactly this:<\/p><p class="studio-spend__cost">€12\.00 a month, hosting, Provider X, for tally — about €144\.00 a year<\/p><p class="ob-text-secondary">For: Web hosting\. This, not the summary, is what Approve records under Costs\.<\/p><\/div>/);
  assert.match(r.body, /<div class="studio-spend"><p class="studio-spend__label">Cost: no amount given<\/p>/);
  // The confirm step shows it too; the answer then records the cost once.
  r = await post("/questions/answer", { ref: q.ref, answer: "Approve" });
  assert.equal(r.status, 200);
  assert.match(r.body, /Confirm Approve/);
  assert.match(r.body, /<div class="ob-card__body ob-stack">\n<div class="studio-spend"><p class="studio-spend__label">Approve records exactly this:<\/p><p class="studio-spend__cost">€12\.00 a month, hosting/);
  r = await post("/questions/answer", { ref: q.ref, answer: "Approve", step: "confirm" });
  assert.equal(r.status, 303);
  assert.equal(ledger().length, 1);
  r = await post("/questions/answer", { ref: q.ref, answer: "Approve", step: "confirm" });
  assert.equal(r.status, 409);
  await request("/costs");
  await request("/costs");
  const list = ledger();
  assert.equal(list.length, 1);
  assert.deepEqual([list[0].origin, list[0].approval, Boolean(list[0].unbacked)], ["approval", q.ref, false]);
  r = await request("/costs");
  assert.match(r.body, new RegExp(`<td data-label="Question"><span class="studio-cost-cell">Approved in <a class="ob-link" href="/questions">${q.ref}</a></span></td>`));
  // Its edit form keeps the question that created it, and cannot change it.
  r = await request(`/costs?entry=${list[0].id}`);
  assert.match(r.body, new RegExp(`<input type="hidden" name="approval" value="${q.ref}"><p class="ob-text-secondary">Approved in <code>${q.ref}</code>, the question that created this cost; that reference cannot change\\.</p>`));
  assert.doesNotMatch(r.body, /id="cx-approval"/);
  r = await post("/costs/edit", { ...VALID, id: list[0].id, approval: "Q-99", what: "Web hosting" });
  assert.equal(r.status, 422);
  assert.match(r.body, /that reference cannot be changed or cleared/);
  r = await post("/costs/edit", { ...VALID, id: list[0].id, approval: q.ref, amount: "12", what: "Web hosting", category: "hosting", provider: "Provider X" });
  assert.equal(r.status, 303, "an edit that keeps the reference is fine");
  // A hand-added entry that names a question is only "linked" unless that question approved this very cost.
  C.addCost(stateDir, { ...VALID, approval: q.ref, amount: "99" }, { source: "console", known: ["tally"], now: new Date(T0), today: TODAY });
  C.addCost(stateDir, { ...VALID, approval: "Q-77" }, { source: "console", known: ["tally"], now: new Date(T0), today: TODAY });
  r = await request("/costs");
  assert.match(r.body, /<td data-label="Question"><span class="studio-cost-cell">Linked <code>Q-77<\/code><\/span><\/td>/);
  assert.match(r.body, new RegExp(`<td data-label="Question"><span class="studio-cost-cell">Linked <a class="ob-link" href="/questions">${q.ref}</a></span></td>`));
  r = await request("/costs?entry=C-3");
  assert.match(r.body, /<dt>Linked question<\/dt><dd><code>Q-77<\/code> <span class="ob-text-secondary">\(not confirmed as the approval of this cost\)<\/span>/);
  assert.ok(plain.ref);
});

test("an entry that claims an approval the store does not show is marked, listed, and left out of the sums; skipped lines are reported", async () => {
  reset();
  C.addCost(stateDir, VALID, { source: "console", known: ["tally"], now: new Date(T0), today: TODAY });
  appendFileSync(C.costPaths(stateDir).file, `${JSON.stringify({ v: 1, id: "C-5", rev: 1, ts: new Date(T0).toISOString(), source: "approval", approval: "Q-999", product: "tally", category: "hosting", what: "Forged", amountMinor: 999_999, currency: "EUR", cadence: "monthly", starts: TODAY, status: "active" })}\nnot json\n`);
  const r = await request("/costs?entry=C-5");
  assert.match(r.body, /1 entry not counted/);
  assert.match(r.body, /1 line in the ledger file are not valid entries/);
  assert.match(r.body, /Not backed by an approval/);
  assert.match(r.body, /<dt>Monthly run-rate<\/dt><dd>€12\.00<\/dd>/);
  assert.match(r.body, /Not counted/);
});

test("remote session: the page works over Tailscale, keeps checked filters on the session hop, and records source console-remote", async () => {
  reset();
  const page = await remote("/costs?product=tally");
  assert.equal(page.status, 200);
  assert.match(page.body, /<h1 class="studio-title">Costs<\/h1>/);
  const hop = await remote(`/costs?product=tally&category=hosting&entry=C-3&evil=1&done=cost-added`, { headers: { Cookie: undefined, ...NAV, "Sec-Fetch-Site": "cross-site" } });
  assert.equal(hop.status, 200);
  assert.match(hop.body, /<meta http-equiv="refresh" content="0;url=\/costs\?product=tally&amp;category=hosting&amp;entry=C-3">/);
  const r = await remotePost("/costs/add", VALID);
  assert.equal(r.status, 303);
  assert.equal(ledger()[0].source, "console-remote");
  assert.equal((await remotePost("/costs/add", VALID, { Origin: origin() })).status, 403, "the remote origin only");
  assert.match(readFileSync(C.costPaths(stateDir).file, "utf8"), /"source":"console-remote"/);
});

test("parseCostFilter and costQuery: known shapes only, a fixed order", () => {
  const get = (o) => (k) => o[k] ?? null;
  assert.deepEqual(parseCostFilter(get({ product: "tally", category: "domain", entry: "C-3" })), { product: "tally", category: "domain", entry: "C-3" });
  assert.deepEqual(parseCostFilter(get({ product: "studio" })), { product: "studio", category: "", entry: "" });
  assert.deepEqual(parseCostFilter(get({ product: "../x", category: "rent", entry: "C-0" })), { product: "", category: "", entry: "" });
  assert.equal(costQuery({ entry: "C-1", category: "domain", product: "tally" }), "product=tally&category=domain&entry=C-1");
  assert.equal(costQuery({}), "");
});

test("costsPage and spendLine escape every value; spendLine is empty for other questions", () => {
  const e = { id: "C-1", rev: 1, ts: new Date(T0).toISOString(), source: "console", product: "tally", category: "hosting", what: HOSTILE, provider: HOSTILE, amountMinor: 100, currency: "EUR", cadence: "monthly", starts: TODAY, status: "active", origin: "director", note: HOSTILE };
  e.history = [e];
  const view = C.costView([e], { today: TODAY });
  const html = costsPage(view, { csrf: "x" }, { all: 1, filter: { product: "", category: "", entry: "C-1" }, products: ["tally"] });
  assert.ok(!html.includes("<script>alert"));
  assert.equal(spendLine({ action: "deploy" }), "");
  assert.ok(!spendLine({ action: "spend", spend: { amountMinor: 100, currency: "EUR", cadence: "monthly", category: "hosting", product: "tally", what: HOSTILE } }).includes("<script>"));
});

test("an entry that starts later or whose last day has passed says so and counts in no sum; an unreadable question store gets its own callout", async () => {
  reset();
  const now = new Date(T0);
  const add = (o) => C.addCost(stateDir, { ...VALID, renews: "", ...o }, { source: "console", known: ["tally"], now, today: TODAY });
  add({ what: "Counted" });
  add({ what: "Later", starts: "2099-01-01" });
  add({ what: "Lapsed", starts: "2026-01-01", ends: "2026-01-31" });
  let r = await request("/costs");
  assert.match(r.body, /Starts 2099-01-01/);
  assert.match(r.body, /Ended 2026-01-31/);
  assert.match(r.body, /<dt>Monthly run-rate<\/dt><dd>€12\.00<\/dd>/);
  // An approval entry, then a question store that cannot be read: the callout says why it is not counted.
  const q = ask(stateDir, { project: "tally", action: "spend", summary: "Approve?", spend: { amount: "5", cadence: "monthly", category: "email", what: "Mail", product: "tally" } }, now).question;
  const { record } = await import("../lib/director.js");
  record(stateDir, { ref: q.ref, answer: "Approve", source: "console", by: "console", confirm: { method: "console", at: now.toISOString() } }, now);
  r = await request("/costs");
  assert.match(r.body, /<dt>Monthly run-rate<\/dt><dd>€17\.00<\/dd>/);
  const { paths } = await import("../lib/director.js");
  const qfile = paths(stateDir).questions;
  const saved = readFileSync(qfile);
  rmSync(qfile);
  mkdirSync(qfile);
  try {
    r = await request("/costs");
    assert.equal(r.status, 200);
    assert.match(r.body, /The question store could not be read/);
    assert.doesNotMatch(r.body, /entry not counted/);
    assert.match(r.body, /<dt>Monthly run-rate<\/dt><dd>€12\.00<\/dd>/);
  } finally {
    rmSync(qfile, { recursive: true });
    writeFileSync(qfile, saved);
  }
});

// ---------- the Products page: what each product costs (dashboard/product-costs.js) ----------

const cardOf = (body, name) => body.split('<li class="ob-card ob-card__body lc-product">').find((c) => c.includes(`<code>${name}</code></h3>`)) ?? "";
const treeOf = (d) => {
  const out = [];
  const walk = (p) => {
    for (const e of readdirSync(p, { withFileTypes: true })) {
      const f = join(p, e.name);
      if (e.isDirectory()) walk(f);
      else out.push(`${f}:${statSync(f).mtimeMs}:${statSync(f).size}`);
    }
  };
  walk(d);
  return out.sort();
};

test("Products page: a product with no costs says so, and links to its filtered Costs page", async () => {
  reset();
  const r = await request("/products");
  assert.equal(r.status, 200);
  assert.match(cardOf(r.body, "tally"), /<p class="lc-cost"><a class="ob-link ob-link--plain" href="\/costs\?product=tally">No costs recorded<svg[^>]*>.*?<\/svg><\/a><\/p>/);
});

test("Products page: one figure per currency joined with +, the monthly run-rate (yearly / 12), no renewal line when none is near", async () => {
  reset();
  const add = (o) => C.addCost(stateDir, { ...VALID, renews: "", ...o }, { source: "console", known: ["tally", "notes"], now: new Date(T0), today: TODAY });
  add({ what: "Hosting", amount: "12.50" });
  add({ what: "Domain", category: "domain", amount: "24", cadence: "yearly" });
  let r = await request("/products");
  let card = cardOf(r.body, "tally");
  assert.match(card, />Costs: €14\.50 a month<svg/);
  assert.doesNotMatch(card, /Renews/);
  assert.match(cardOf(r.body, "notes"), /No costs recorded/);
  add({ what: "Tool", category: "tools", amount: "9", currency: "USD" });
  add({ what: "Later", amount: "100", starts: "2099-01-01" });
  add({ what: "One", amount: "50", cadence: "one-off", starts: "2026-02-01" });
  r = await request("/products");
  card = cardOf(r.body, "tally");
  assert.match(card, />Costs: €14\.50 a month \+ \$9\.00 a month<svg/);
});

test("Products page: a renewal within 14 days is named; a farther or a passed one is not", async () => {
  reset();
  const add = (o) => C.addCost(stateDir, { ...VALID, ...o }, { source: "console", known: ["tally"], now: new Date(T0), today: TODAY });
  add({ what: "Web hosting", renews: "2027-01-05" });
  add({ what: "Far away", renews: "2027-06-01" });
  const r = await request("/products");
  const card = cardOf(r.body, "tally");
  assert.match(card, /<p class="lc-cost muted small">Renews 2027-01-05: Web hosting<\/p>/);
  assert.doesNotMatch(card, /Far away/);
});

test("Products page: an unreadable ledger shows Costs unavailable and the page still renders", async () => {
  reset();
  const f = C.costPaths(stateDir).file;
  mkdirSync(f, { recursive: true });
  try {
    const r = await request("/products");
    assert.equal(r.status, 200);
    assert.match(cardOf(r.body, "tally"), /Costs unavailable/);
    assert.match(cardOf(r.body, "notes"), /Costs unavailable/);
  } finally {
    rmSync(f, { recursive: true });
  }
});

test("Products page: viewing it writes nothing (no approval sync); an approved spend without an entry stays unwritten", async () => {
  reset();
  const now = new Date(T0);
  C.addCost(stateDir, { ...VALID, renews: "" }, { source: "console", known: ["tally"], now, today: TODAY });
  const q = ask(stateDir, { project: "tally", action: "spend", summary: "Approve?", spend: { amount: "5", cadence: "monthly", category: "email", what: "Mail", product: "tally" } }, now).question;
  const { record } = await import("../lib/director.js");
  record(stateDir, { ref: q.ref, answer: "Approve", source: "console", by: "console", confirm: { method: "console", at: now.toISOString() } }, now);
  const before = treeOf(stateDir);
  const ledgerBefore = readFileSync(C.costPaths(stateDir).file, "utf8");
  const r = await request("/products");
  assert.match(cardOf(r.body, "tally"), />Costs: €12\.00 a month<svg/, "the approval without an entry is not counted yet");
  assert.equal(readFileSync(C.costPaths(stateDir).file, "utf8"), ledgerBefore);
  assert.deepEqual(treeOf(stateDir).filter((x) => x.includes("cost")), before.filter((x) => x.includes("cost")));
});

test("Products page: ledger text is escaped on the card", async () => {
  reset();
  // The write path refuses markup, so a hand-edited ledger line stands in for hostile text.
  mkdirSync(C.costPaths(stateDir).dir, { recursive: true });
  appendFileSync(C.costPaths(stateDir).file, `${JSON.stringify({ v: 1, id: "C-1", rev: 1, ts: new Date(T0).toISOString(), source: "console", product: "tally", category: "hosting", what: HOSTILE, amountMinor: 100, currency: "EUR", cadence: "monthly", starts: TODAY, renews: "2027-01-05", status: "active" })}\n`);
  const r = await request("/products");
  const card = cardOf(r.body, "tally");
  assert.ok(!card.includes(HOSTILE));
  assert.match(card, /Renews 2027-01-05: &lt;script&gt;alert\(&quot;x&quot;\)&lt;\/script&gt;/);
});

test("Products page: only one-off costs say No recurring costs, still linking to the product's costs", async () => {
  reset();
  C.addCost(stateDir, { ...VALID, what: "Setup", cadence: "one-off", starts: "2026-02-01", renews: "" }, { source: "console", known: ["tally"], now: new Date(T0), today: TODAY });
  const r = await request("/products");
  assert.match(cardOf(r.body, "tally"), /href="\/costs\?product=tally">No recurring costs<svg[^>]*>.*?<\/svg><\/a>/);
  assert.match(cardOf(r.body, "notes"), /No costs recorded/);
});

test("Products page: an unreadable question store shows Costs unavailable, not a lower figure", async () => {
  reset();
  const now = new Date(T0);
  C.addCost(stateDir, { ...VALID, renews: "" }, { source: "console", known: ["tally"], now, today: TODAY });
  const { paths } = await import("../lib/director.js");
  const qfile = paths(stateDir).questions;
  mkdirSync(qfile, { recursive: true });
  try {
    const r = await request("/products");
    assert.equal(r.status, 200);
    assert.match(cardOf(r.body, "tally"), /Costs unavailable/);
    assert.doesNotMatch(cardOf(r.body, "tally"), /a month/);
  } finally {
    rmSync(qfile, { recursive: true, force: true });
  }
});
