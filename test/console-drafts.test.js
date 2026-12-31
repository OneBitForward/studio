// Form drafts: the rules in dashboard/console-client.js (what is saved, what is dropped), the markup that opts a
// form in, and what a refused POST says (the text is saved, a way back), including after the Console restarts
// between loading the form and pressing Create. Temp folders and free ports only, never 4317 or 4318.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DRAFT_MAX_AGE_MS, DRAFT_MAX_CHARS, DRAFT_PREFIX, draftAge, draftStorageKey, draftable, encodeDraft, parseDraft, staleDraftKeys } from "../dashboard/console-client.js";
import { createServer } from "../dashboard/server.js";

const NOW = Date.parse("2026-12-30T10:00:00Z");

test("draftable: never the CSRF token, hidden, password or file inputs, or anything marked data-draft-skip", () => {
  assert.equal(draftable({ name: "what", type: "textarea" }), true);
  assert.equal(draftable({ name: "character", type: "select-one" }), true);
  assert.equal(draftable({ name: "platform", type: "checkbox" }), true);
  for (const type of ["hidden", "password", "file", "submit", "button"]) assert.equal(draftable({ name: "x", type }), false, type);
  assert.equal(draftable({ name: "csrf", type: "text" }), false);
  assert.equal(draftable({ name: "what", type: "text", skip: true }), false);
  assert.equal(draftable({ name: "", type: "text" }), false);
  assert.equal(draftable({ name: "a b", type: "text" }), false);
});

test("draftStorageKey: one versioned key per form, only for keys of a known shape", () => {
  assert.equal(draftStorageKey("/products/new"), "studio.draft.v1:/products/new");
  assert.equal(draftStorageKey("question:Q-12"), "studio.draft.v1:question:Q-12");
  for (const bad of ["", undefined, "a b", "x".repeat(81), "<script>"]) assert.equal(draftStorageKey(bad), null);
});

test("encodeDraft and parseDraft: round trip, 200 KB cap, 30 days, unknown shapes, never throw", () => {
  const text = encodeDraft({ name: "pantry", platform: ["web", "ios"], bad: 5, "bad name": "x" }, NOW);
  assert.deepEqual(parseDraft(text, NOW + 1000), { at: NOW, fields: { name: "pantry", platform: ["web", "ios"] } });
  assert.equal(encodeDraft({ what: "x".repeat(DRAFT_MAX_CHARS) }, NOW), null, "too large to keep");
  assert.equal(encodeDraft({}, NOW), null);
  assert.equal(encodeDraft(null, NOW), null);
  assert.equal(parseDraft(text, NOW + DRAFT_MAX_AGE_MS + 1), null, "older than 30 days");
  assert.ok(parseDraft(text, NOW + DRAFT_MAX_AGE_MS - 1));
  assert.equal(parseDraft(text, NOW - 120_000), null, "from the future");
  for (const raw of [null, undefined, "", "{", "[]", "null", '{"v":2,"at":1,"f":{"a":"b"}}', `{"v":1,"at":${NOW},"f":[]}`, `{"v":1,"at":${NOW},"f":{"a":1}}`, "x".repeat(DRAFT_MAX_CHARS + 1)]) assert.equal(parseDraft(raw, NOW), null, String(raw).slice(0, 20));
});

test("draftAge", () => {
  assert.equal(draftAge(NOW, NOW), "just now");
  assert.equal(draftAge(NOW - 60_000, NOW), "1 minute ago");
  assert.equal(draftAge(NOW - 5 * 60_000, NOW), "5 minutes ago");
  assert.equal(draftAge(NOW - 3 * 3_600_000, NOW), "3 hours ago");
  assert.equal(draftAge(NOW - 2 * 86_400_000, NOW), "2 days ago");
});

test("staleDraftKeys: old and broken drafts go, and answers of questions the page no longer lists; other keys are left alone", () => {
  const ok = (extra = {}) => encodeDraft({ a: "x" }, NOW - 1000 + (extra.at ?? 0));
  const entries = [
    [`${DRAFT_PREFIX}/products/new`, ok()],
    [`${DRAFT_PREFIX}/old`, encodeDraft({ a: "x" }, NOW - DRAFT_MAX_AGE_MS - 5000)],
    [`${DRAFT_PREFIX}broken`, "{"],
    [`${DRAFT_PREFIX}question:Q-1`, ok()],
    [`${DRAFT_PREFIX}question:Q-2`, ok()],
    ["ob-theme", "dark"],
  ];
  const scopes = [{ prefix: "question:", keep: new Set(["question:Q-1"]) }];
  assert.deepEqual(staleDraftKeys(entries, NOW, scopes), [`${DRAFT_PREFIX}/old`, `${DRAFT_PREFIX}broken`, `${DRAFT_PREFIX}question:Q-2`]);
  assert.deepEqual(staleDraftKeys(entries, NOW), [`${DRAFT_PREFIX}/old`, `${DRAFT_PREFIX}broken`], "a page with no scope drops no answers");
});

// ---------- the server: markup and refusals ----------

const dir = mkdtempSync(join(tmpdir(), "studio-drafts-"));
chmodSync(dir, 0o700);
after(() => rmSync(dir, { recursive: true, force: true }));
const stub = join(dir, "studio");
writeFileSync(stub, `#!/usr/bin/env node
const a = process.argv.slice(2);
const out = (v) => { process.stdout.write(JSON.stringify(v)); process.exit(0); };
if (a[0] === "questions") out([]);
if (a[0] === "config") out([]);
if (a[0] === "product" && a[1] === "looks") out({ ok: true, repo: "o/p", characters: ["soft"], accents: ["teal"], free: ["teal"] });
if (a[0] === "product" && a[1] === "new") { process.stdin.resume(); process.stdin.on("end", () => { process.stdout.write("create  worktree /srv/c/.claude/worktrees/product-" + a[2] + " on product/" + a[2] + "-kickoff from origin/main\\n"); }); }
else process.exit(9);
`);
chmodSync(stub, 0o755);
const state = join(dir, "state");
mkdirSync(state, { mode: 0o700 });
const open = [];
after(() => open.forEach((s) => (s.closeAllConnections?.(), s.close())));
async function listen(opts, port = 0) {
  const s = createServer({ studioBin: stub, studioCommand: () => "studio", harnessStatus: async () => null, ...opts });
  await new Promise((r) => s.listen(port, "127.0.0.1", r));
  open.push(s);
  return s;
}
const close = (s) => new Promise((r) => (s.closeAllConnections?.(), s.close(r)));
function req(port, path, { method = "GET", cookie, form } = {}) {
  return new Promise((resolve, reject) => {
    const body = form ? new URLSearchParams(form).toString() : undefined;
    const headers = { Host: `127.0.0.1:${port}`, ...(cookie ? { Cookie: cookie } : {}), ...(body ? { "Content-Type": "application/x-www-form-urlencoded", "Content-Length": Buffer.byteLength(body), Origin: `http://127.0.0.1:${port}` } : {}) };
    const r = http.request({ host: "127.0.0.1", port, path, method, headers }, (res) => {
      let data = "";
      res.setEncoding("utf8").on("data", (c) => (data += c)).on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: data }));
    });
    r.on("error", reject);
    if (body) r.write(body);
    r.end();
  });
}
const FIELDS = { name: "pantry", what: "A pantry tracker.", c_currency: "EUR", character: "", accent: "" };

test("the New product form opts in with data-draft; a page rendered with the Director's values says so; the Products page after a create clears the draft", async () => {
  const s = await listen({});
  const port = s.address().port;
  const cookie = (await req(port, `/?k=${s.launchKey}`)).headers["set-cookie"][0].split(";")[0];
  const page = await req(port, "/products/new", { cookie });
  assert.match(page.body, /<form class="studio-brief"[^>]* data-draft="\/products\/new"/);
  assert.ok(!/data-draft-server/.test(page.body));
  const csrf = /name="csrf" value="([0-9a-f]+)"/.exec(page.body)[1];
  const bad = await req(port, "/products/new", { method: "POST", cookie, form: { csrf, ...FIELDS, name: "x" } });
  assert.match(bad.body, /data-draft="\/products\/new" data-draft-server/, "the server's values win over a draft");
  const made = await req(port, "/products/new", { method: "POST", cookie, form: { csrf, ...FIELDS } });
  assert.equal(made.status, 303);
  const created = await req(port, made.headers.location, { cookie });
  assert.match(created.body, /<span data-draft-clear="\/products\/new" hidden><\/span>/);
});

test("a restart between loading the form and pressing Create: the service keeps the session and token, so Create works", async () => {
  let s = await listen({ stateDir: state, keepSessions: true });
  const port = s.address().port;
  const cookie = (await req(port, `/?k=${s.launchKey}`)).headers["set-cookie"][0].split(";")[0];
  const csrf = /name="csrf" value="([0-9a-f]+)"/.exec((await req(port, "/products/new", { cookie })).body)[1];
  await close(s);
  s = await listen({ stateDir: state, keepSessions: true }, port);
  const r = await req(port, "/products/new", { method: "POST", cookie, form: { csrf, ...FIELDS } });
  assert.equal(r.status, 303, "the same session and CSRF token are still valid");
});

test("a restart of a Console that keeps nothing (a terminal Console): the POST is refused and the page says the text is saved, with a way back", async () => {
  let s = await listen({});
  const port = s.address().port;
  const cookie = (await req(port, `/?k=${s.launchKey}`)).headers["set-cookie"][0].split(";")[0];
  const csrf = /name="csrf" value="([0-9a-f]+)"/.exec((await req(port, "/products/new", { cookie })).body)[1];
  await close(s);
  s = await listen({}, port);
  const r = await req(port, "/products/new", { method: "POST", cookie, form: { csrf, ...FIELDS } });
  assert.equal(r.status, 401);
  assert.match(r.body, /<div data-draft-refused="\/products\/new"><p data-draft-text>Nothing was sent\. Go back to the form &mdash; if this browser saved a draft, it is restored there\.<\/p>/, "without script: only what is certain");
  assert.ok(!r.body.includes("What you wrote is saved"), "the server never claims a saved draft");
  assert.match(r.body, /<p data-draft-back><a class="ob-button ob-button--secondary" href="\/products\/new">Go back to the form/);
  assert.ok(!r.body.includes("A pantry tracker"), "nothing of the request is echoed");
  // An answer POST goes back to the Questions page; a page that keeps no draft says nothing of it.
  const a = await req(port, "/questions/answer", { method: "POST", cookie, form: { csrf, ref: "Q-1", answer: "x" } });
  assert.match(a.body, /data-draft-refused="question:"[\s\S]*href="\/questions">Go back to the form/);
  assert.ok(!(await req(port, "/settings", { method: "POST", cookie, form: { csrf } })).body.includes("data-draft-refused"));
  assert.ok(!(await req(port, "/products/new", { cookie })).body.includes("data-draft-refused"), "a GET gets the plain sign-in page");
});

test("a wrong CSRF token on a signed-in session: refused with the same note", async () => {
  const s = await listen({});
  const port = s.address().port;
  const cookie = (await req(port, `/?k=${s.launchKey}`)).headers["set-cookie"][0].split(";")[0];
  const r = await req(port, "/products/new", { method: "POST", cookie, form: { csrf: "0".repeat(64), ...FIELDS } });
  assert.equal(r.status, 403);
  assert.match(r.body, /data-draft-refused="\/products\/new"/);
  assert.match(r.body, /href="\/products\/new"/);
});
