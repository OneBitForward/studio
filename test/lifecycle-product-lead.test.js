// Studio Console: the Product Lead's status, Start and Stop on the Products page (a stub studio; nothing real starts).
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { readFileSync, mkdtempSync, writeFileSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { productsPage, readLeads, readProducts, readSessions } from "../dashboard/lifecycle-page.js";
import { createServer } from "../dashboard/server.js";

const MODEL = JSON.parse(readFileSync(new URL("../lifecycle/model.json", import.meta.url), "utf8"));
const stagesOf = (states) => ["Brief", "Spec and prototype", "Architecture", "Build", "Launch"].map((stage, i) => ({ stage, state: states[i] ?? "not started" }));
const PRODUCT = (name, location = "kickoff") => ({ name, location, branch: `product/${name}-kickoff`, status: "ok", current: "Brief", stages: stagesOf(["in progress"]), leftover: false });
const ok = (products) => ({ code: 0, stdout: JSON.stringify({ ok: true, repo: "acme/platform", products }), timedOut: false });
const sess = (sessions) => ({ code: 0, stdout: JSON.stringify({ ok: true, sessions }), timedOut: false });

test("card: the session's status badge, one next action from its state, the secondary actions under More", () => {
  const products = readProducts(ok([PRODUCT("pantry"), PRODUCT("meals"), PRODUCT("notes"), PRODUCT("old", "main"), PRODUCT("gone"), PRODUCT("fresh"), PRODUCT("dead")]));
  const T = "2025-12-31T10:00:00.000Z";
  const list = sess([{ name: "pantry", started: T, state: "waiting for input", since: "2025-12-31T10:05:00.000Z" }, { name: "meals", started: T, state: "running" }, { name: "gone", started: T, state: "ended" }, { name: "fresh", started: T, state: "running", quiet: true }, { name: "dead", started: T, state: "ended", quiet: true }, { name: "<b>", state: "running" }, { name: "notes", state: "weird" }]);
  const sessions = readSessions(list);
  assert.deepEqual([...sessions.keys()], ["pantry", "meals", "gone", "fresh", "dead"]);
  const html = productsPage(MODEL, products, { cli: "studio", csrf: "tok\"en", leads: readLeads(list) }, sessions);
  const card = (n) => new RegExp(`<li class="ob-card ob-card__body lc-product" id="product-${n}"[^]*?</details>\n</li>`).exec(html)[0];
  const lead = (n) => /<p class="lc-lead"[^]*?<\/p>/.exec(card(n))[0];
  const next = (n) => /<div class="lc-next">[^]*?(?=\n<p class="lc-cost|\n\n|\n<details)/.exec(card(n))?.[0] ?? "";
  const more = (n) => /<details class="lc-more"><summary>More<\/summary>[^]*<\/details>/.exec(card(n))[0];
  // Waiting at its terminal: the badge, since when, and the attach command is the one action.
  assert.match(lead("pantry"), /id="product-lead-pantry"><strong>Product Lead<\/strong> <span class="ob-badge ob-badge--info">[^]*Waiting for you<\/span><span class="muted small"> since 2025-12-31 10:05 UTC<\/span>/);
  assert.match(next("pantry"), /^<div class="lc-next"><div class="ob-command[^]*data-ob-copy-source>studio product attach pantry<\/code>/);
  assert.doesNotMatch(card("pantry"), /lead\/start/);
  assert.match(more("pantry"), /action="\/products\/lead\/stop"[^]*name="csrf" value="tok&quot;en"[^]*name="name" value="pantry"[^]*>Stop the Product Lead</);
  // Running: no action, a plain state line; attach and Stop are under More.
  assert.match(lead("meals"), /ob-badge--success[^]*Running<\/span><span class="muted small"> since 2025-12-31 10:00 UTC/);
  assert.equal(next("meals"), "");
  assert.match(card("meals"), /<p class="lc-waiting">The Product Lead is working on Brief\.<\/p>/);
  assert.match(more("meals"), /studio product attach meals[^]*>Stop the Product Lead</);
  // Started, no hook yet: the folder-trust question, so the attach command leads.
  assert.match(lead("fresh"), /Waiting for you/);
  assert.match(card("fresh"), /folder-trust question first[^]*<div class="lc-next">[^]*studio product attach fresh[^]*<summary>More info<\/summary>[^]*trust the folder/);
  // Just started (no hook yet, a few seconds ago): Starting, no folder-trust wording, attach under More.
  const justNow = productsPage(MODEL, readProducts(ok([PRODUCT("fresh")])), { cli: "studio", csrf: "t", now: Date.parse(T) + 5_000, leads: readLeads(sess([{ name: "fresh", started: T, state: "running", quiet: true }])) }, new Map([["fresh", "running"]]));
  assert.match(justNow, /<span class="ob-badge">[^]*Starting<\/span>/);
  assert.match(justNow, /<p class="lc-waiting">The Product Lead is starting\.<\/p>/);
  assert.doesNotMatch(justNow, /folder-trust question first/);
  assert.match(justNow, /<summary>More<\/summary>[^]*studio product attach fresh/);
  // Ended at once: the terminal command is in view under Start again.
  assert.match(card("dead"), />Start the Product Lead again<\/button><\/form><div class="ob-command[^]*studio product start dead/);
  assert.doesNotMatch(card("gone"), />Start the Product Lead again<\/button><\/form><div class="ob-command/, "an ordinary exit keeps it under More info");
  // Not running: Start the Product Lead leads, the terminal command and the explanations are under More info.
  assert.match(lead("notes"), /<span class="ob-badge">[^]*Not running<\/span><\/p>/);
  assert.match(card("notes"), /<p class="lc-waiting is-you">Brief is in progress\. No Product Lead is running\.<\/p>/, "never says it works when no session runs");
  assert.match(next("notes"), /^<div class="lc-next"><form method="post" action="\/products\/lead\/start"[^]*>Start the Product Lead<\/button><\/form><details class="lc-more"><summary>More info<\/summary>[^]*folder-trust[^]*studio product start notes/);
  assert.doesNotMatch(card("notes"), /product attach|>Stop the Product Lead</);
  // In the main checkout there is no kickoff copy to start in.
  assert.doesNotMatch(card("old"), /lead\/start/);
  // Ended: start it again; when it ended before any hook fired, the line says it exited before it began.
  assert.match(lead("gone"), /ob-badge--danger[^]*Ended<\/span><span class="muted small"> started 2025-12-31 10:00 UTC/);
  assert.match(next("gone"), />Start the Product Lead again</);
  assert.match(card("gone"), /The Product Lead exited\./);
  assert.match(more("gone"), />Stop the Product Lead</);
  assert.match(card("dead"), /The Product Lead exited before it began work\./);
  // Exactly one primary button per card at most.
  for (const n of ["pantry", "meals", "notes", "old", "gone", "fresh", "dead"]) assert.ok((card(n).match(/ob-button--primary/g) ?? []).length <= 1, n);
  assert.ok(!/<script(?! src="\/)/.test(html) && !/ on[a-z]+=/.test(html), "no inline script or handlers");
  const unknown = productsPage(MODEL, products, { cli: "studio", csrf: "t" }, null);
  assert.match(unknown, /Session unknown/);
  assert.match(unknown, /Its Product Lead session could not be read\./);
  // Unreadable: Start is offered with the terminal command in view (Codex review), never Stop (nothing known to stop).
  const notes = new RegExp('<li class="ob-card ob-card__body lc-product" id="product-notes"[^]*?</details>\\n</li>').exec(unknown)[0];
  assert.match(notes, /<div class="lc-next"><form method="post" action="\/products\/lead\/start"[^]*>Start the Product Lead<\/button><\/form><div class="ob-command[^]*Or at a terminal[^]*data-ob-copy-source>studio product start notes<\/code>/);
  assert.doesNotMatch(unknown, /\/products\/lead\/stop/);
  for (const bad of [null, { timedOut: true }, { code: 1, stdout: "{}" }, { code: 0, stdout: "x" }, { code: 0, stdout: '{"ok":false}' }]) assert.equal(readSessions(bad), null);
});

test("card: Check again is a plain GET of the card's own place (works without script), marked for the in-place refresh", () => {
  const html = productsPage(MODEL, readProducts(ok([PRODUCT("pantry")])), { cli: "studio", csrf: "t" }, new Map());
  assert.match(html, /<form method="get" action="\/products#product-pantry" class="lc-refresh" data-busy="Checking" data-refresh-card="product-pantry"><input type="hidden" name="card" value="pantry"><button type="submit" class="ob-button ob-button--ghost ob-button--sm">Check again<\/button><\/form>/);
});

let server, port, cookie, dir;
function request(path, { method = "GET", headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const all = { Host: `127.0.0.1:${port}`, Cookie: cookie, ...headers };
    if (body !== undefined) all["Content-Type"] = "application/x-www-form-urlencoded";
    for (const k of Object.keys(all)) if (all[k] === undefined) delete all[k];
    const req = http.request({ host: "127.0.0.1", port, path, method, headers: all }, (res) => {
      let data = "";
      res.setEncoding("utf8");
      res.on("data", (c) => (data += c));
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: data }));
    });
    req.on("error", reject);
    req.end(body);
  });
}
const calls = () => readFileSync(join(dir, "calls.log"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
const origin = () => ({ Origin: `http://127.0.0.1:${port}`, "Sec-Fetch-Site": "same-origin" });
let csrf;

before(async () => {
  dir = mkdtempSync(join(tmpdir(), "studio-lc-product-lead-"));
  writeFileSync(join(dir, "model.json"), JSON.stringify(MODEL));
  writeFileSync(join(dir, "calls.log"), "");
  const stub = join(dir, "studio");
  writeFileSync(stub, `#!/usr/bin/env node
const fs = require("node:fs");
const a = process.argv.slice(2);
const d = ${JSON.stringify(dir)};
fs.appendFileSync(d + "/calls.log", JSON.stringify(a) + "\\n");
if (a[0] === "product" && a[1] === "list") { process.stdout.write(JSON.stringify({ ok: true, repo: "acme/platform", products: [${JSON.stringify(PRODUCT("pantry"))}] })); process.exit(0); }
if (a[0] === "product" && a[1] === "sessions") { process.stdout.write(JSON.stringify({ ok: true, sessions: fs.existsSync(d + "/sessions.json") ? JSON.parse(fs.readFileSync(d + "/sessions.json", "utf8")) : [] })); process.exit(0); }
if (a[0] === "product" && a[1] === "start") { const t = fs.readFileSync(d + "/start.json", "utf8"); process.stdout.write(t); process.exit(JSON.parse(t).ok ? 0 : 1); }
if (a[0] === "product" && a[1] === "stop") process.exit(Number(fs.readFileSync(d + "/stop.code", "utf8")));
if (a[0] === "product" && a[1] === "accept-check-files") { const t = fs.readFileSync(d + "/accept.json", "utf8"); process.stdout.write(t); process.exit(t.includes('"ok":true') ? 0 : 1); }
process.exit(9);
`);
  chmodSync(stub, 0o755);
  server = createServer({ studioBin: stub, studioCommand: () => "studio", lifecycleFile: join(dir, "model.json"), harnessStatus: async () => null });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  port = server.address().port;
  const r = await request(`/?k=${server.launchKey}`, { headers: { Cookie: undefined } });
  cookie = r.headers["set-cookie"][0].split(";")[0];
  const page = await request("/products");
  assert.match(page.body, />Start the Product Lead</);
  csrf = /name="csrf" value="([0-9a-f]+)"/.exec(page.body)[1];
});
after(() => server.close());

test("start and stop: POST with the CSRF token runs the fixed command and answers 303 with a fixed toast", async () => {
  const cases = [
    [{ ok: true, session: "studio-product-pantry" }, "product-lead-started", /Start requested\. The product&#39;s card shows what the Product Lead is doing now\./],
    [{ ok: false, code: "brief-template", message: "the brief is still the template: <script>" }, "product-lead-brief", /fill in the brief first/],
    [{ ok: false, code: "cap", message: "x" }, "product-lead-cap", /most Product Lead sessions allowed/],
    [{ ok: false, code: "running", message: "x" }, "product-lead-running", /already running/],
    [{ ok: false, code: "no-subscription", message: "x" }, "product-lead-login", /not signed in with a subscription/],
    [{ ok: false, code: "user-allow", message: "x" }, "product-lead-user-allow", /user settings allow tools beyond MCP/],
    [{ ok: false, code: "user-settings", message: "x" }, "product-lead-user-settings", /could not be read/],
    [{ ok: false, code: "hooks-off", message: "x" }, "product-lead-hooks-off", /hooks are switched off in your settings or by policy/],
    [{ ok: false, code: "agent", message: "x" }, "product-lead-failed", /did not succeed/],
    // Remote Control: the start follows the setting (no flag from the Console); the toast says what was requested.
    [{ ok: true, session: "studio-product-pantry", remoteControl: "requested" }, "product-lead-started-remote", /Start requested, with Remote Control: look for it in the Claude app as &lt;product&gt; Product Lead\. Its conversation is stored on Anthropic&#39;s servers while it is connected/],
    [{ ok: true, session: "studio-product-pantry", remoteControl: "off" }, "product-lead-started", /Start requested\./],
    [{ ok: false, code: "remote-unavailable", message: "x" }, "product-lead-remote", /Remote Control was requested but your Claude Code settings would switch it off/],
    [{ ok: false, code: "remote-at-startup", message: "x" }, "product-lead-remote", /Run studio product start in a terminal to see which setting/],
  ];
  for (const [out, done, text] of cases) {
    writeFileSync(join(dir, "start.json"), JSON.stringify(out));
    const r = await request("/products/lead/start", { method: "POST", headers: origin(), body: `csrf=${csrf}&name=pantry` });
    assert.equal(r.status, 303, done);
    assert.equal(r.headers.location, `/products?done=${done}#product-pantry`);
    const page = await request(r.headers.location.split("#")[0]);
    assert.match(page.body, text, done);
    assert.ok(!page.body.includes("<script>:"), "refusal text never reaches the page");
  }
  assert.deepEqual(calls().filter((c) => c[1] === "start").at(-1), ["product", "start", "pantry", "--detach", "--json", "--source", "console"]);
  writeFileSync(join(dir, "stop.code"), "0");
  let r = await request("/products/lead/stop", { method: "POST", headers: origin(), body: `csrf=${csrf}&name=pantry` });
  assert.equal(r.headers.location, "/products?done=product-lead-stopped#product-pantry");
  assert.deepEqual(calls().at(-1), ["product", "stop", "pantry", "--source", "console"]);
  writeFileSync(join(dir, "stop.code"), "1");
  r = await request("/products/lead/stop", { method: "POST", headers: origin(), body: `csrf=${csrf}&name=pantry` });
  assert.equal(r.headers.location, "/products?done=product-lead-failed#product-pantry");
});

test("start: the redirect lands on the card, which shows the session as it is now (read again, not cached)", async () => {
  writeFileSync(join(dir, "start.json"), JSON.stringify({ ok: true, session: "studio-product-pantry" }));
  writeFileSync(join(dir, "sessions.json"), JSON.stringify([{ name: "pantry", started: "2025-12-31T10:00:00.000Z", state: "running", quiet: true }]));
  try {
    const r = await request("/products/lead/start", { method: "POST", headers: origin(), body: `csrf=${csrf}&name=pantry` });
    assert.equal(r.headers.location, "/products?done=product-lead-started#product-pantry");
    const page = await request(r.headers.location.split("#")[0]);
    assert.match(page.body, /id="product-pantry"/);
    assert.match(page.body, /Waiting for you<\/span><span class="muted small"> since 2025-12-31 10:00 UTC/);
    assert.match(page.body, /folder-trust question first: attach and answer it\.[^]*studio product attach pantry/);
    // It died at once: the card says so, and Start again is the action.
    writeFileSync(join(dir, "sessions.json"), JSON.stringify([{ name: "pantry", started: "2025-12-31T10:00:00.000Z", state: "ended", quiet: true }]));
    await request("/products/lead/start", { method: "POST", headers: origin(), body: `csrf=${csrf}&name=pantry` });
    const dead = await request("/products");
    assert.match(dead.body, /Ended<\/span>[^]*The Product Lead exited before it began work\.[^]*>Start the Product Lead again</);
  } finally {
    writeFileSync(join(dir, "sessions.json"), "[]");
  }
});

test("start and stop: refused without a session, cross-site, without the token, as GET or with a bad name", async () => {
  const before = calls().length;
  const post = (path, { headers = origin(), body = `csrf=${csrf}&name=pantry` } = {}) => request(path, { method: "POST", headers, body });
  assert.equal((await post("/products/lead/start", { headers: { ...origin(), Cookie: undefined } })).status, 401);
  assert.equal((await post("/products/lead/start", { headers: { Origin: "http://evil.example", "Sec-Fetch-Site": "cross-site" } })).status, 403);
  assert.equal((await post("/products/lead/start", { headers: { "Sec-Fetch-Site": "same-origin" } })).status, 403, "no Origin");
  assert.equal((await post("/products/lead/start", { body: "csrf=wrong&name=pantry" })).status, 403);
  assert.equal((await post("/products/lead/stop", { body: "name=pantry" })).status, 403);
  for (const name of ["", "Pantry", "a--b", "x;y", "../x", "%24(id)", "a".repeat(33)]) assert.equal((await post("/products/lead/start", { body: `csrf=${csrf}&name=${name}` })).status, 400, name);
  for (const [headers, status] of [[{ ...origin(), Cookie: undefined }, 401], [{ Origin: "http://evil.example", "Sec-Fetch-Site": "cross-site" }, 403], [{ "Sec-Fetch-Site": "same-origin" }, 403]]) assert.equal((await post("/products/lead/accept", { headers })).status, status);
  assert.equal((await post("/products/lead/accept", { body: "csrf=wrong&name=pantry" })).status, 403);
  assert.equal((await post("/products/lead/accept", { body: "name=pantry" })).status, 403);
  assert.equal((await post("/products/lead/accept", { body: `csrf=${csrf}&name=x;y` })).status, 400);
  assert.equal((await request("/products/lead/accept")).status, 405);
  const g = await request("/products/lead/start");
  assert.equal(g.status, 405);
  assert.equal(g.headers.allow, "POST");
  assert.equal(calls().length, before, "nothing ran");
});

test("Accept these changes: POST with the CSRF token runs accept-check-files from the Console, a fixed toast, back to where it came from", async () => {
  const D = `sha256:${"c".repeat(64)}`;
  const body = (extra = "") => `csrf=${csrf}&name=pantry&expect=${D}${extra}`;
  writeFileSync(join(dir, "accept.json"), JSON.stringify({ ok: true, accepted: true, changed: 1 }));
  let r = await request("/products/lead/accept", { method: "POST", headers: origin(), body: body() });
  assert.equal(r.status, 303);
  assert.equal(r.headers.location, "/products?done=product-lead-accepted#product-pantry");
  assert.deepEqual(calls().at(-1), ["product", "accept-check-files", "pantry", "--json", "--source", "console", "--expect", D], "the digest the page showed is what it accepts");
  // Without the digest, or with one of another form, nothing runs.
  const n = calls().length;
  for (const bad of ["", "&expect=", "&expect=sha256:abc", `&expect=${D}%20--x`, "&expect=--json"]) {
    const x = await request("/products/lead/accept", { method: "POST", headers: origin(), body: `csrf=${csrf}&name=pantry${bad}` });
    assert.equal(x.status, 400, bad);
  }
  assert.equal(calls().length, n);
  // The files changed since the page was shown: a fixed toast saying so.
  writeFileSync(join(dir, "accept.json"), JSON.stringify({ ok: false, code: "stale", message: "x" }));
  r = await request("/products/lead/accept", { method: "POST", headers: origin(), body: body() });
  assert.equal(r.headers.location, "/products?done=product-lead-accept-stale#product-pantry");
  assert.match((await request("/products?done=product-lead-accept-stale")).body, /Nothing was accepted: the check files changed since the page was shown/);
  // Only accepted:true counts.
  writeFileSync(join(dir, "accept.json"), JSON.stringify({ ok: true, accepted: false }));
  r = await request("/products/lead/accept", { method: "POST", headers: origin(), body: body() });
  assert.equal(r.headers.location, "/products?done=product-lead-accept-failed#product-pantry");
  writeFileSync(join(dir, "accept.json"), JSON.stringify({ ok: true, accepted: true, changed: 1 }));
  assert.match((await request("/products?done=product-lead-accepted")).body, /Accepted the check files as they are now/);
  r = await request("/products/lead/accept", { method: "POST", headers: origin(), body: body("&from=home") });
  assert.equal(r.headers.location, "/?done=product-lead-accepted");
  r = await request("/products/lead/accept", { method: "POST", headers: origin(), body: body("&from=elsewhere") });
  assert.equal(r.headers.location, "/products?done=product-lead-accepted#product-pantry", "only home is another place to return to");
  for (const out of [JSON.stringify({ ok: false, code: "agent", message: "<script>" }), "not json"]) {
    writeFileSync(join(dir, "accept.json"), out);
    r = await request("/products/lead/accept", { method: "POST", headers: origin(), body: body() });
    assert.equal(r.headers.location, "/products?done=product-lead-accept-failed#product-pantry");
    const page = await request("/products?done=product-lead-accept-failed");
    assert.match(page.body, /The check files were not accepted/);
    assert.ok(!page.body.includes("<script>"), "the refusal text never reaches the page");
  }
});

test("the old /lifecycle/planner/* and /products/planner/* names are the same routes: same action, same refusals", async () => {
  const post = (path, { headers = origin(), body = `csrf=${csrf}&name=pantry` } = {}) => request(path, { method: "POST", headers, body });
  writeFileSync(join(dir, "stop.code"), "0");
  for (const old of ["/lifecycle/planner/stop", "/products/planner/stop"]) {
    const ok = await post(old);
    assert.equal(ok.status, 303, old);
    assert.equal(ok.headers.location, "/products?done=product-lead-stopped#product-pantry");
    assert.deepEqual(calls().at(-1), ["product", "stop", "pantry", "--source", "console"]);
  }
  const before = calls().length;
  for (const p of ["start", "stop", "accept"].flatMap((name) => [`/lifecycle/planner/${name}`, `/products/planner/${name}`])) {
    assert.equal((await post(p, { headers: { ...origin(), Cookie: undefined } })).status, 401, p);
    assert.equal((await post(p, { headers: { Origin: "http://evil.example", "Sec-Fetch-Site": "cross-site" } })).status, 403, p);
    assert.equal((await post(p, { headers: { "Sec-Fetch-Site": "same-origin" } })).status, 403, `${p}: no Origin`);
    assert.equal((await post(p, { body: "csrf=wrong&name=pantry" })).status, 403, p);
    assert.equal((await post(p, { body: "name=pantry" })).status, 403, `${p}: no token`);
    assert.equal((await post(p, { body: `csrf=${csrf}&name=x;y` })).status, 400, p);
    assert.equal((await request(p)).status, 405, `${p}: GET`);
  }
  assert.equal(calls().length, before, "no refusal ran anything");
});
