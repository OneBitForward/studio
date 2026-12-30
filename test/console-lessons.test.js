// The Console's Lessons page (dashboard/lessons-page.js): the list newest first, filters by product, stage and kind
// kept across Add and Remove, the Director's Add and Remove (same lib functions as studio lesson, source console or
// console-remote), CSRF and Origin like every other POST, escaping, and refs linked only when they are safe.
// A temporary state folder and a stub studio; never the real Console, its ports or state.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "../dashboard/server.js";
import { createStudioCommand } from "../dashboard/studio-command.js";
import { refHtml, parseLessonFilter, filterQuery, lessonsPage } from "../dashboard/lessons-page.js";
import { writeRemote } from "../lib/console-remote.js";
import { ask } from "../lib/director.js";
import * as L from "../lib/lessons.js";
import { PRODUCT, HARNESS } from "./repo-fixtures.js";
import { LOGIN, NAME, PHONE } from "./console-remote-fixtures.js";
import { FAKE } from "./fake-secrets.js";

const UNLINKED = createStudioCommand({ cwd: new URL("..", import.meta.url).pathname.replace(/\/$/, ""), env: { PATH: "" }, standardDirs: [] });
const HOSTILE = '<script>alert("x")</script> & \'q\'';
const T0 = Date.parse("2026-12-30T10:00:00.000Z");
const PRODUCTS = { ok: true, repo: "example-org/platform", products: [
  { name: "notes", location: "kickoff", branch: "product/notes-kickoff", status: "ok", current: "Spec and prototype", stages: [], unverified: 0, leftover: false },
  { name: "pantry", location: "main", branch: null, status: "ok", current: "Build", stages: [], unverified: 0, leftover: false },
] };

let dir, stateDir, server, port, cookie, remoteCookie, csrf;

function writeStub() {
  const stub = join(dir, "studio");
  writeFileSync(stub, `#!/usr/bin/env node
const a = process.argv.slice(2);
if (a[0] === "product" && a[1] === "list") { process.stdout.write(${JSON.stringify(JSON.stringify(PRODUCTS))}); process.exit(0); }
if (a[0] === "product" && a[1] === "sessions") { process.stdout.write('{"ok":true,"sessions":[]}'); process.exit(0); }
if (a[0] === "config" && a[1] === "list") { process.stdout.write(JSON.stringify([{ key: "STUDIO_REPOS", kind: "text", value: ${JSON.stringify(PRODUCT)}, default: "", description: "Repos", cliOnly: true }])); process.exit(0); }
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
const add = (input, source = "agent") => L.addLesson(stateDir, { stage: "build", kind: "review", what: "w", fix: "f", ...input }, { source, known: ["notes", "pantry"], now: new Date(T0) }).id;
const VALID = { stage: "spec", kind: "correction", product: "notes", title: "Misread the brief", what: "The spec had two screens too many.", fix: "Asked one batch of questions first.", ref: "Q-1" };

before(async () => {
  dir = mkdtempSync(join(tmpdir(), "studio-console-lessons-"));
  chmodSync(dir, 0o700);
  stateDir = join(dir, "state");
  mkdirSync(stateDir, { recursive: true, mode: 0o700 });
  server = createServer({ studioCommand: UNLINKED, studioBin: writeStub(), codexHome: join(dir, "no-codex"), harnessStatus: async () => HARNESS, stateDir, now: () => T0, remoteCacheMs: 0, liveStatus: async () => null, lessonLockMs: 150 });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  port = server.address().port;
  cookie = cookieOf(await request(`/?k=${server.launchKey}`, { headers: { Cookie: undefined } }));
  writeRemote(stateDir, { v: 1, name: NAME, login: LOGIN, port, devices: [PHONE], at: new Date(T0).toISOString() });
  remoteCookie = cookieOf(await remote("/", { headers: { Cookie: undefined, ...NAV } }));
  ask(stateDir, { project: "notes", action: "question", summary: "A question" }, new Date(T0));
  csrf = /name="csrf" value="([0-9a-f]+)"/.exec((await request("/lessons")).body)[1];
});
after(() => {
  server.close();
  rmSync(dir, { recursive: true, force: true });
});

test("the menu lists Lessons last in the Work group, after Health, with its own icon; an empty store shows what will appear and the Add form", async () => {
  const r = await request("/lessons");
  assert.equal(r.status, 200);
  assert.match(r.headers["content-security-policy"] ?? "", /default-src 'self'/);
  const links = [...r.body.matchAll(/<a class="ob-nav__link" href="([^"]+)"/g)].map((m) => m[1]);
  // Health's sub-entries (machine, repositories) sit between Health and Lessons.
  assert.deepEqual(links.filter((h) => !h.startsWith("/health/")).slice(0, 5), ["/", "/products", "/questions", "/health", "/lessons"]);
  const work = r.body.slice(r.body.indexOf('<p class="ob-nav__heading">Work</p>'), r.body.indexOf('<div class="studio-nav__ref">'));
  assert.match(work, /<a class="ob-nav__link" href="\/lessons" aria-current="page"><svg class="ob-icon" aria-hidden="true"><use href="#ob-icon-search"\/><\/svg>/);
  const icons = [...r.body.slice(r.body.indexOf("<nav"), r.body.indexOf("</nav>")).matchAll(/class="ob-nav__link" href="[^"]+"[^>]*><svg class="ob-icon" aria-hidden="true"><use href="#(ob-icon-[a-z-]+)"/g)].map((m) => m[1]);
  assert.equal(icons.filter((i) => i === "ob-icon-search").length, 1, "no other menu entry uses the Lessons icon");
  assert.match(r.body, /No lessons yet/);
  assert.match(r.body, /<summary class="studio-lesson-add__summary"><svg[^>]*><use href="#ob-icon-plus"\/><\/svg>Add a lesson<\/summary>/);
  // Dropdowns for the known values: every stage and kind, the products from studio product list.
  for (const v of L.STAGES) assert.match(r.body, new RegExp(`<option value="${v}"`));
  for (const v of L.KINDS) assert.match(r.body, new RegExp(`<option value="${v}"`));
  assert.match(r.body, /<select id="la-product" name="product"><option value="" selected>None \(the studio itself\)<\/option><option value="notes">notes<\/option><option value="pantry">pantry<\/option><\/select>/);
  assert.match(r.body, /No secrets, customer data or code/);
});

test("list: newest first, each expandable to what, fix and ref; everything escaped; refs linked only when safe", async () => {
  const a = add({ title: `First ${HOSTILE}`, what: `line one\nline two ${HOSTILE}`, fix: `fixed ${HOSTILE}`, product: "notes", ref: `https://github.com/${PRODUCT}/pull/12` });
  const b = add({ title: "Second", ref: "https://github.com/someone-else/repo/pull/3", stage: "launch", kind: "failure" });
  const c = add({ title: "Third", ref: "Q-1", kind: "idea" });
  const d = add({ title: "Fourth", ref: "Q-77" });
  const r = await request("/lessons");
  assert.equal(r.status, 200);
  const order = [...r.body.matchAll(/<li class="ob-card studio-lesson" id="lesson-(L-\d+)">/g)].map((m) => m[1]);
  assert.deepEqual(order.slice(0, 4), [d, c, b, a]);
  assert.ok(!r.body.includes("<script>alert"), "nothing unescaped");
  assert.match(r.body, /First &lt;script&gt;alert\(&quot;x&quot;\)&lt;\/script&gt; &amp; &#39;q&#39;/);
  assert.match(r.body, /<p class="studio-lesson__text">line one\nline two &lt;script&gt;/);
  const card = (id) => r.body.slice(r.body.indexOf(`id="lesson-${id}"`), r.body.indexOf("</li>", r.body.indexOf(`id="lesson-${id}"`)));
  // A managed repository's pull request: an external link. Another repository's: plain text.
  assert.match(card(a), new RegExp(`<a class="ob-link" href="https://github.com/${PRODUCT}/pull/12" target="_blank" rel="noopener noreferrer">`));
  assert.doesNotMatch(card(b), /<a class="ob-link" href="https:\/\/github.com\/someone-else/);
  assert.match(card(b), /<code>https:\/\/github.com\/someone-else\/repo\/pull\/3<\/code>/);
  // A known question links to Questions; an unknown one is plain text.
  assert.match(card(c), /<a class="ob-link" href="\/questions">Q-1<\/a>/);
  assert.match(card(d), /<dd><code>Q-77<\/code><\/dd>/);
  assert.match(card(a), /from an agent session/);
  // refHtml on its own: never a link for anything else.
  for (const ref of ["javascript:alert(1)", "https://github.com/x/y/pull/1/files", "#3"]) assert.doesNotMatch(refHtml(ref, { isManaged: () => true, knownQuestion: () => true }), /<a /, ref);
});

test("filters: dropdowns of known values in a GET form; unknown values mean all; the count says what is shown", async () => {
  add({ title: "Pantry lesson", product: "pantry", stage: "maintain", kind: "correction" });
  const r = await request("/lessons?product=pantry&stage=maintain");
  assert.equal(r.status, 200);
  assert.match(r.body, /<form class="studio-lesson-filter" method="get" action="\/lessons"/);
  assert.match(r.body, /<option value="pantry" selected>pantry<\/option>/);
  assert.match(r.body, /<option value="maintain" selected>Maintain<\/option>/);
  const ids = [...r.body.matchAll(/id="lesson-(L-\d+)"/g)].map((m) => m[1]);
  assert.equal(ids.length, 1);
  assert.match(r.body, /Showing 1 of \d+ lessons\./);
  assert.match(r.body, /<a class="ob-button ob-button--ghost" href="\/lessons">Show all<\/a>/);
  // Hidden filter fields in the forms keep the filter across Add and Remove.
  assert.match(r.body, /<input type="hidden" name="f-product" value="pantry"><input type="hidden" name="f-stage" value="maintain">/);
  const none = await request("/lessons?product=pantry&kind=idea");
  assert.match(none.body, /No lessons match/);
  const hostile = await request(`/lessons?product=${encodeURIComponent(HOSTILE)}&stage=__proto__&kind=x`);
  assert.equal(hostile.status, 200);
  assert.ok(!hostile.body.includes("<script>alert"));
  assert.doesNotMatch(hostile.body, /name="f-/);
  assert.deepEqual(parseLessonFilter((k) => ({ product: "notes", stage: "nope", kind: "idea" })[k]), { product: "notes", stage: "", kind: "idea" });
  assert.equal(filterQuery({ product: "", stage: "build", kind: "idea" }), "stage=build&kind=idea");
});

test("add: recorded with source console and the studio commit; back to the same filters with a toast", async () => {
  const r = await post("/lessons/add", { ...VALID, "f-stage": "spec", "f-kind": "correction" });
  assert.equal(r.status, 303, r.body);
  assert.equal(r.headers.location, "/lessons?stage=spec&kind=correction&done=lesson-added");
  const l = L.listLessons(stateDir)[0];
  assert.deepEqual({ ...l, id: undefined }, { id: undefined, ts: new Date(T0).toISOString(), stage: "spec", kind: "correction", product: "notes", title: VALID.title, what: VALID.what, fix: VALID.fix, ref: "Q-1", source: "console", commit: HARNESS.commit && /^[0-9a-f]{7,40}$/.test(HARNESS.commit) ? HARNESS.commit : "unknown" });
  const page = await request(r.headers.location);
  assert.match(page.body, /Lesson recorded\./);
  assert.match(page.body, /<span data-draft-clear="\/lessons\/add" hidden><\/span>/, "the recorded lesson's draft is cleared");
  assert.doesNotMatch((await request("/lessons")).body, /data-draft-clear/);
  assert.match((await request("/lessons")).body, /<form method="post" action="\/lessons\/add" class="studio-lesson-add__form" data-draft="\/lessons\/add">/);
  assert.match(page.body, new RegExp(`id="lesson-${l.id}"`));
  // CRLF from a text box is stored as LF; no product and no ref are fine.
  assert.equal((await post("/lessons/add", { ...VALID, product: "", ref: "", what: "a\r\nb" })).status, 303);
  const m = L.listLessons(stateDir)[0];
  assert.deepEqual([m.what, m.product, m.ref], ["a\nb", undefined, undefined]);
});

test("add refusals: the form comes back with what was typed and the reason; nothing written", async () => {
  const before = L.listLessons(stateDir).length;
  for (const [fields, re] of [
    [{ title: "" }, /title must not be empty/],
    [{ stage: "deploy" }, /--stage must be one of/],
    [{ kind: "nit" }, /--kind must be one of/],
    [{ product: "nope" }, /unknown product nope; known products: notes, pantry/],
    [{ what: `the token was ${FAKE.gh}` }, /looks like it contains a secret \(GitHub token\)/],
    [{ fix: "mail jane.doe@example.com" }, /email address/],
    [{ title: "x".repeat(121) }, /title is too long/],
    [{ ref: "javascript:alert(1)" }, /ref must be/],
    [{ title: HOSTILE, what: "" }, /--what must not be empty/],
  ]) {
    const r = await post("/lessons/add", { ...VALID, ...fields, "f-kind": "correction" });
    assert.equal(r.status, 422, JSON.stringify(fields));
    assert.match(r.body, re, JSON.stringify(fields));
    assert.match(r.body, /<details class="ob-card studio-lesson-add" open>/);
    assert.match(r.body, /data-draft="\/lessons\/add" data-draft-server>/, "the server's values win over a saved draft");
    assert.match(r.body, /<input type="hidden" name="f-kind" value="correction">/, "the filter stays");
    assert.ok(!r.body.includes("<script>alert"));
    if (fields.title === HOSTILE) assert.match(r.body, /value="&lt;script&gt;alert\(&quot;x&quot;\)&lt;\/script&gt; &amp; &#39;q&#39;"/);
  }
  assert.equal(L.listLessons(stateDir).length, before);
  // A body over the lessons limit is refused as too large.
  const big = await post("/lessons/add", { ...VALID, what: "é".repeat(30_000) });
  assert.equal(big.status, 413);
});

test("CSRF and Origin: a POST without the token, from another origin or cross-site is refused and changes nothing", async () => {
  const before = L.listLessons(stateDir).length;
  const id = L.listLessons(stateDir)[0].id;
  for (const [path, fields, headers] of [
    ["/lessons/add", { ...VALID, csrf: "0".repeat(64) }, {}],
    ["/lessons/add", VALID, { Origin: "http://evil.example" }],
    ["/lessons/add", VALID, { "Sec-Fetch-Site": "cross-site" }],
    ["/lessons/add", VALID, { Origin: `http://localhost:${port}` }],
    ["/lessons/remove", { id, csrf: "" }, {}],
    ["/lessons/remove", { id }, { Origin: "http://evil.example" }],
  ]) {
    const r = await post(path, fields, headers);
    assert.equal(r.status, 403, `${path} ${JSON.stringify(headers)}`);
  }
  assert.equal(L.listLessons(stateDir).length, before);
  // A refused Add says the draft is kept and links back to the page.
  const refused = await post("/lessons/add", { ...VALID, csrf: "0".repeat(64) });
  assert.match(refused.body, /<div data-draft-refused="\/lessons\/add">[\s\S]*href="\/lessons"/);
  assert.equal((await request("/lessons/add")).status, 405, "GET is not a way to add");
  assert.equal((await request("/lessons", { method: "POST", headers: { Origin: origin() } })).status, 405);
  assert.equal((await request("/lessons", { headers: { Cookie: undefined } })).status, 401, "a session is needed");
  assert.equal((await request("/lessons", { headers: { "Sec-Fetch-Site": "cross-site" } })).status, 403);
});

test("remove: the Director's, from the Console; the text leaves the store, the audit keeps it; filters come back", async () => {
  const id = add({ title: "To be removed", what: "remove-me-text", product: "pantry" });
  const page = await request("/lessons?product=pantry");
  assert.match(page.body, new RegExp(`<form method="post" action="/lessons/remove" class="studio-withdraw__form"><input type="hidden" name="csrf" value="${csrf}"><input type="hidden" name="id" value="${id}"><input type="hidden" name="f-product" value="pantry">`));
  const r = await post("/lessons/remove", { id, "f-product": "pantry" });
  assert.equal(r.status, 303);
  assert.equal(r.headers.location, "/lessons?product=pantry&done=lesson-removed");
  assert.equal(L.findLesson(stateDir, id), null);
  const audit = (await import("node:fs")).readFileSync(L.lessonPaths(stateDir).audit, "utf8");
  assert.match(audit, new RegExp(`"action":"remove","id":"${id}","source":"console"`));
  assert.doesNotMatch(audit, /remove-me-text/);
  assert.match((await request(r.headers.location)).body, /Lesson removed\./);
  for (const [fields, status, re] of [[{ id }, 404, /there is no lesson/], [{ id: `L-1${HOSTILE}` }, 400, /not a lesson id/], [{}, 400, /not a lesson id/]]) {
    const x = await post("/lessons/remove", fields);
    assert.equal(x.status, status);
    assert.match(x.body, re);
    assert.ok(!x.body.includes("<script>alert"));
  }
});

test("remote session: the page works over Tailscale, keeps checked filters on the session hop, and records source console-remote", async () => {
  const page = await remote("/lessons?stage=build&kind=review");
  assert.equal(page.status, 200);
  assert.match(page.body, /<h1 class="studio-title">Lessons<\/h1>/);
  // A fresh device session on the page itself (cross-site): the hop keeps only the validated filters.
  const hop = await remote(`/lessons?stage=build&kind=review&product=${encodeURIComponent("<x>")}&done=lesson-added`, { headers: { Cookie: undefined, ...NAV, "Sec-Fetch-Site": "cross-site" } });
  assert.equal(hop.status, 200);
  assert.match(hop.body, /<meta http-equiv="refresh" content="0;url=\/lessons\?stage=build&amp;kind=review">/);
  const r = await remotePost("/lessons/add", { ...VALID, title: "From the phone" });
  assert.equal(r.status, 303, r.body);
  const l = L.listLessons(stateDir)[0];
  assert.deepEqual([l.title, l.source], ["From the phone", "console-remote"]);
  assert.equal((await remotePost("/lessons/add", { ...VALID }, { Origin: origin() })).status, 403, "the remote origin only");
  assert.equal((await remotePost("/lessons/add", { ...VALID }, { "Sec-Fetch-Site": undefined })).status, 403, "remotely Sec-Fetch-Site must be there");
  const rm = await remotePost("/lessons/remove", { id: l.id });
  assert.equal(rm.status, 303);
  assert.match((await import("node:fs")).readFileSync(L.lessonPaths(stateDir).audit, "utf8"), new RegExp(`"action":"remove","id":"${l.id}","source":"console-remote"`));
});

test("without a state folder the page and its actions say so instead of failing", async () => {
  const s = createServer({ studioCommand: UNLINKED, studioBin: join(dir, "studio"), codexHome: join(dir, "no-codex"), harnessStatus: async () => HARNESS, stateDir: null });
  await new Promise((r) => s.listen(0, "127.0.0.1", r));
  try {
    const p = s.address().port;
    const get = (path, headers = {}) => new Promise((done) => http.get({ host: "127.0.0.1", port: p, path, headers: { Host: `127.0.0.1:${p}`, ...headers } }, (res) => {
      let b = "";
      res.on("data", (c) => (b += c));
      res.on("end", () => done({ status: res.statusCode, headers: res.headers, body: b }));
    }));
    const c = cookieOf(await get(`/?k=${s.launchKey}`));
    const r = await get("/lessons", { Cookie: c });
    assert.equal(r.status, 503);
    assert.match(r.body, /Lessons unavailable/);
  } finally {
    s.close();
  }
  // The renderer on its own: an empty list and no products.
  assert.match(lessonsPage([], { csrf: "x" }), /No lessons yet/);
});

test("old values: a lesson stored with a stage, kind or source no list has today still renders, as it is and escaped; planner reads as a product-lead session", async () => {
  const { appendFileSync } = await import("node:fs");
  add({ title: "Seed" });
  appendFileSync(L.lessonPaths(stateDir).file, `${JSON.stringify({ id: "L-500", ts: "2026-11-01T10:00:00.000Z", stage: "discovery", kind: "toString", product: "notes", title: "Old Product Lead lesson", what: "old what", fix: "old fix", source: "planner", commit: "abcdef1" })}\n${JSON.stringify({ id: "L-501", ts: "2026-11-01T11:00:00.000Z", stage: "<b>x</b>", kind: "constructor", title: "Odd values", what: "w", fix: "f", source: "__proto__", commit: "abcdef1" })}\n`);
  const r = await request("/lessons");
  assert.equal(r.status, 200);
  const card = (id) => r.body.slice(r.body.indexOf(`id="lesson-${id}"`), r.body.indexOf("</li>", r.body.indexOf(`id="lesson-${id}"`)));
  assert.match(card("L-500"), /Old Product Lead lesson/);
  assert.match(card("L-500"), /<span class="ob-badge">discovery<\/span>/);
  assert.match(card("L-500"), />toString</);
  assert.match(card("L-500"), /from a product-lead session/);
  assert.match(card("L-501"), /&lt;b&gt;x&lt;\/b&gt;/);
  assert.match(card("L-501"), />constructor</);
  assert.match(card("L-501"), /from __proto__/);
  assert.doesNotMatch(r.body, /function |\[native code\]|<b>x<\/b>/);
});

test("held lock: Add and Remove show the refusal message (503), never a 500, and write nothing", async () => {
  const id = add({ title: "Locked one" });
  const p = L.lessonPaths(stateDir);
  mkdirSync(p.lock, { mode: 0o700 });
  writeFileSync(join(p.lock, "owner"), `${process.pid} held-by-test`, { mode: 0o600 });
  try {
    const before = L.listLessons(stateDir).length;
    const a = await post("/lessons/add", VALID);
    assert.equal(a.status, 503);
    assert.match(a.body, /Not recorded[\s\S]*the lesson store is busy \(another process holds its lock\); try again in a moment/);
    assert.match(a.body, /value="Misread the brief"/, "what was typed comes back");
    const r = await post("/lessons/remove", { id });
    assert.equal(r.status, 503);
    assert.match(r.body, /Not removed[\s\S]*the lesson store is busy/);
    assert.equal(L.listLessons(stateDir).length, before);
  } finally {
    rmSync(p.lock, { recursive: true, force: true });
  }
});

test("known products: the Console uses the CLI's rule (the product list plus Product Lead records): a product with only a Product Lead record is offered and accepted", async () => {
  const P = await import("../lib/product-lead.js");
  const sd = P.sessionDir(stateDir, "orchard");
  P.writeTarget(sd, { repo: "example-org/platform", checkout: join(dir, "co"), worktree: join(dir, "co", ".claude", "worktrees", "product-orchard") });
  try {
    assert.deepEqual(L.knownProductNames(PRODUCTS.products.map((p) => p.name), stateDir), ["notes", "orchard", "pantry"]);
    const page = await request("/lessons");
    assert.match(page.body, /<select id="la-product" name="product"><option value="" selected>None \(the studio itself\)<\/option><option value="notes">notes<\/option><option value="orchard">orchard<\/option><option value="pantry">pantry<\/option><\/select>/);
    const r = await post("/lessons/add", { ...VALID, product: "orchard", title: "Product Lead-only product" });
    assert.equal(r.status, 303, r.body);
    assert.equal(L.listLessons(stateDir, { product: "orchard" })[0].title, "Product Lead-only product");
    const bad = await post("/lessons/add", { ...VALID, product: "nowhere" });
    assert.equal(bad.status, 422);
    assert.match(bad.body, /unknown product nowhere; known products: notes, orchard, pantry/);
  } finally {
    rmSync(join(stateDir, "product-lead"), { recursive: true, force: true });
  }
});
