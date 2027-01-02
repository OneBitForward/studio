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
  const more = (n) => /<details class="lc-more"><summary>(?:More|Terminal commands)<\/summary>[^]*<\/details>/.exec(card(n))[0];
  // Waiting at its terminal: the badge, since when, and the attach command is the one action.
  assert.match(lead("pantry"), /id="product-lead-pantry"><strong>Product Lead<\/strong> <span class="ob-badge ob-badge--info">[^]*Waiting for you<\/span><span class="muted small"> since 2025-12-31 10:05 UTC<\/span>/);
  assert.match(next("pantry"), /^<div class="lc-next"><div class="ob-command[^]*data-ob-copy-source>studio product attach pantry<\/code>/);
  assert.doesNotMatch(card("pantry"), /lead\/start/);
  assert.match(card("pantry"), /action="\/products\/lead\/stop"[^]*name="csrf" value="tok&quot;en"[^]*name="name" value="pantry"[^]*>Stop the Product Lead</);
  // Running: no action, a plain state line; attach and Stop are under More.
  assert.match(lead("meals"), /ob-badge--success[^]*Running<\/span><span class="muted small"> since 2025-12-31 10:00 UTC/);
  assert.equal(next("meals"), "");
  assert.match(card("meals"), /<p class="lc-waiting">The Product Lead is working on Brief\.<\/p>/);
  assert.match(more("meals"), /studio product attach meals/);
  assert.match(card("meals"), />Stop the Product Lead<\/button>/, "Stop is on the card, not behind More");
  assert.doesNotMatch(more("meals"), /Stop the Product Lead/);
  // Started, no hook yet: the folder-trust question, so the attach command leads.
  assert.match(lead("fresh"), /Waiting for you/);
  assert.match(card("fresh"), /Next: attach and answer Claude Code&#39;s folder-trust question\.[^]*<div class="lc-next">[^]*studio product attach fresh[^]*<summary>More info<\/summary>[^]*trust the folder/);
  // Just started (no hook yet, a few seconds ago): Starting, no folder-trust wording, attach under More.
  const justNow = productsPage(MODEL, readProducts(ok([PRODUCT("fresh")])), { cli: "studio", csrf: "t", now: Date.parse(T) + 5_000, leads: readLeads(sess([{ name: "fresh", started: T, state: "running", quiet: true }])) }, new Map([["fresh", "running"]]));
  assert.match(justNow, /<span class="ob-badge">[^]*Starting<\/span>/);
  assert.match(justNow, /<p class="lc-waiting">The Product Lead is starting\.<\/p>/);
  assert.doesNotMatch(justNow, /folder-trust question first/);
  assert.match(justNow, /<summary>(?:More|Terminal commands)<\/summary>[^]*studio product attach fresh/);
  // Ended at once: the terminal command is in view under Start again.
  assert.match(card("dead"), />Start the Product Lead again<\/button><\/form><div class="ob-command[^]*studio product start dead/);
  assert.doesNotMatch(card("gone"), />Start the Product Lead again<\/button><\/form><div class="ob-command/, "an ordinary exit keeps it under More info");
  // Not running: Start the Product Lead leads, the terminal command and the explanations are under More info.
  assert.match(lead("notes"), /<span class="ob-badge">[^]*Not running<\/span><\/p>/);
  assert.match(card("notes"), /<p class="lc-waiting is-you">Next: start the Product Lead\. It reviews your brief with you\.<\/p>/, "never says it works when no session runs");
  assert.equal((card("notes").match(/ob-button--primary/g) ?? []).length, 1, "exactly one primary button");
  assert.doesNotMatch(card("notes"), /Run research|What is sent|Market research|Validation: market research/, "no research action or line in stage 1 Brief");
  assert.match(next("notes"), /^<div class="lc-next"><form method="post" action="\/products\/lead\/start"[^]*>Start the Product Lead<\/button><\/form><details class="lc-more"><summary>More info<\/summary>[^]*folder-trust[^]*studio product start notes/);
  assert.doesNotMatch(card("notes"), /product attach|>Stop the Product Lead</);
  // In the main checkout there is no kickoff copy to start in.
  assert.doesNotMatch(card("old"), /lead\/start/);
  // Ended: start it again; when it ended before any hook fired, the line says it exited before it began.
  assert.match(lead("gone"), /ob-badge--danger[^]*Ended<\/span><span class="muted small"> started 2025-12-31 10:00 UTC/);
  assert.match(next("gone"), />Start the Product Lead again</);
  assert.match(card("gone"), /The Product Lead exited\./);
  assert.match(card("gone"), />Stop the Product Lead</);
  assert.doesNotMatch(more("gone"), /Stop the Product Lead|<form/);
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
if (a[0] === "product" && a[1] === "stop") { const c = Number(fs.readFileSync(d + "/stop.code", "utf8")); if (c) process.stderr.write("refused: no Product Lead session for pantry\\n"); process.exit(c); }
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
    [{ ok: false, code: "cap", message: "x" }, "product-lead-cap", /Only 1 Product Lead may run at a time and all of them are running[^]*href="\/settings#setting-STUDIO_PRODUCT_LEAD_MAX_SESSIONS"[^]*What studio printed/],
    [{ ok: false, code: "running", message: "x" }, "product-lead-running", /already running/],
    [{ ok: false, code: "no-subscription", message: "x" }, "product-lead-login", /not signed in with a subscription/],
    [{ ok: false, code: "user-allow", message: "x" }, "product-lead-user-allow", /user settings allow tools beyond MCP/],
    [{ ok: false, code: "user-settings", message: "x" }, "product-lead-user-settings", /could not be read/],
    [{ ok: false, code: "hooks-off", message: "x" }, "product-lead-hooks-off", /hooks are switched off in your settings or by policy/],
    [{ ok: false, code: "agent", message: "x" }, "product-lead-failed", /did not succeed/],
    // Remote Control: the start follows the setting (no flag from the Console); the toast says what was requested.
    [{ ok: true, session: "studio-product-pantry", remoteControl: "requested" }, "product-lead-started-remote", /Start requested, with Remote Control: look for it in the Claude app as &lt;product&gt; Product Lead\. Its conversation is stored on Anthropic&#39;s servers while it is connected/],
    [{ ok: true, session: "studio-product-pantry", remoteControl: "off" }, "product-lead-started", /Start requested\./],
    [{ ok: true, session: "studio-product-pantry", remoteControl: "off", remote: false, remoteNote: "the env block of ~/.claude/settings.json sets CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC, which switches it off in Claude Code" }, "product-lead-started-no-remote", /Start requested, without Remote Control[^]*Why:[^]*<code>the env block of ~\/\.claude\/settings\.json sets CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC, which switches it off in Claude Code<\/code>/],
    [{ ok: false, code: "remote-unavailable", message: "x" }, "product-lead-remote", /Remote Control was requested but your Claude Code settings would switch it off/],
    [{ ok: false, code: "remote-at-startup", message: "x" }, "product-lead-remote", /Run studio product start in a terminal to see which setting/],
  ];
  for (const [out, done, text] of cases) {
    writeFileSync(join(dir, "start.json"), JSON.stringify(out));
    const r = await request("/products/lead/start", { method: "POST", headers: origin(), body: `csrf=${csrf}&name=pantry` });
    assert.equal(r.status, 303, done);
    // A failure names the product, so its toast can carry what the command said.
    const failure = (!out.ok && done !== "product-lead-running") || done === "product-lead-started-no-remote";
    assert.equal(r.headers.location, `/products?done=${done}${failure ? "&product=pantry" : ""}#product-pantry`);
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
  assert.equal(r.headers.location, "/products?done=product-lead-failed&product=pantry#product-pantry");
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
    assert.match(page.body, /Next: attach and answer Claude Code&#39;s folder-trust question\.[^]*<p class="small">Choose Yes: Claude Code's cursor starts on No, exit\.<\/p>[^]*studio product attach pantry/);
    // It died at once: the card says so, and Start again is the action.
    writeFileSync(join(dir, "sessions.json"), JSON.stringify([{ name: "pantry", started: "2025-12-31T10:00:00.000Z", state: "ended", quiet: true }]));
    writeFileSync(join(dir, "start.json"), JSON.stringify({ ok: false, code: "died", message: "The Product Lead session ended at once: Error: bad flag <b>" }));
    await request("/products/lead/start", { method: "POST", headers: origin(), body: `csrf=${csrf}&name=pantry` });
    const dead = await request("/products");
    assert.match(dead.body, /Ended<\/span>[^]*The Product Lead exited before it began work\.[^]*<p class="small">It printed: <code>Error: bad flag &lt;b&gt;<\/code><\/p><form[^]*>Start the Product Lead again</);
  } finally {
    writeFileSync(join(dir, "sessions.json"), "[]");
  }
});

test("start: a session that ended at once is an error toast with its last line; a success toast stays a success", async () => {
  // [0] the toast, [1] its class, [2] role alert, [3] its text with the command's line after it, [4] that line alone.
const toastOf = (body) => {
  const m = /<div class="(ob-toast(?: ob-toast--success)?)"( role="alert")? data-toast(?:="error")?>[^]*?<span class="ob-toast__message">([^<]*)(?: <code>([^<]*)<\/code>)?<\/span>/.exec(body);
  return m && [m[0], m[1], m[2], m[4] === undefined ? m[3] : `${m[3]} ${m[4]}`, m[4]];
};
  writeFileSync(join(dir, "start.json"), JSON.stringify({ ok: false, code: "died", message: "The Product Lead session ended at once: Error: MCP config file not found: ~/x <b>" }));
  const r = await request("/products/lead/start", { method: "POST", headers: origin(), body: `csrf=${csrf}&name=pantry` });
  assert.equal(r.status, 303);
  assert.equal(r.headers.location, "/products?done=product-lead-died&product=pantry#product-pantry");
  const t = toastOf((await request(r.headers.location.split("#")[0])).body);
  // The design system has a success toast only: an error is the plain toast with the fail icon, announced at once.
  assert.equal(t[1], "ob-toast");
  assert.match(t[0], /data-toast="error"/);
  assert.equal(t[2], " role=\"alert\"");
  assert.equal(t[3], "The Product Lead did not start: its session ended as soon as it began. It printed: Error: MCP config file not found: ~/x &lt;b&gt;");
  // What the session printed is shown apart from the fixed sentence, as code, still escaped.
  assert.equal(t[4], "Error: MCP config file not found: ~/x &lt;b&gt;");
  // The line belongs to that product only; the fixed text alone otherwise, and for a name that is not one.
  assert.equal(toastOf((await request("/products?done=product-lead-died&product=meals")).body)[3], "The Product Lead did not start: its session ended as soon as it began.");
  assert.equal(toastOf((await request("/products?done=product-lead-died&product=..%2Fx")).body)[3], "The Product Lead did not start: its session ended as soon as it began.");
  // An unexpected failure: the command's own message, not "run it in a terminal".
  writeFileSync(join(dir, "start.json"), JSON.stringify({ ok: false, code: "error", message: `tmux failed: duplicate session: studio-product-pantry\n${"x".repeat(400)}` }));
  const u = await request("/products/lead/start", { method: "POST", headers: origin(), body: `csrf=${csrf}&name=pantry` });
  assert.equal(u.headers.location, "/products?done=product-lead-failed&product=pantry#product-pantry");
  const ut = toastOf((await request(u.headers.location.split("#")[0])).body);
  assert.equal(ut[1], "ob-toast");
  assert.match(ut[3], /^The Product Lead command did not succeed: tmux failed: duplicate session: studio-product-pantry x+$/);
  assert.ok(ut[3].length <= "The Product Lead command did not succeed: ".length + 200);
  assert.doesNotMatch(ut[3], /terminal to see why/);
  assert.match(ut[4], /^tmux failed: duplicate session/, "the unexpected error's line is the code part");
  // A refusal with a fixed toast gets its line after it.
  writeFileSync(join(dir, "start.json"), JSON.stringify({ ok: false, code: "cap", message: "1 Product Lead session is running and at most 1 may run at once" }));
  const c = await request("/products/lead/start", { method: "POST", headers: origin(), body: `csrf=${csrf}&name=pantry` });
  // The session limit is no toast: the card says what runs, links to it and to the setting, and keeps the output behind a disclosure.
  writeFileSync(join(dir, "sessions.json"), JSON.stringify([{ name: "reminders", started: "2025-12-31T10:00:00.000Z", state: "running" }]));
  const cp = (await request(c.headers.location.split("#")[0])).body;
  assert.doesNotMatch(cp, /ob-toast__message/);
  const note = /<div class="ob-callout ob-callout--warning"[^]*?<\/div><\/div>/.exec(cp)[0];
  assert.match(note, /Only 1 Product Lead may run at a time and <code>reminders<\/code> is running\./);
  assert.match(note, /<a class="ob-link" href="\/products#product-reminders">Open reminders to stop it<\/a>/);
  assert.match(note, /<a class="ob-link" href="\/settings#setting-STUDIO_PRODUCT_LEAD_MAX_SESSIONS">Raise the limit in Settings \(1 to 4\)<\/a>/);
  assert.match(note, /<summary>What studio printed<\/summary>[^]*1 Product Lead session is running and at most 1 may run at once/);
  assert.equal((/<li class="ob-card ob-card__body lc-product"[^]*?\n<\/li>/.exec(cp)[0].match(/ob-button--primary/g) ?? []).length, 1, "one primary button on the card");
  assert.doesNotMatch(note, /<form/, "no control stops another product's session");
  writeFileSync(join(dir, "sessions.json"), "[]");
  // The target card cannot be rendered (no such product in the list; the same branch as an unreadable list): the reason stays, as the toast.
  const g = await request("/products/lead/start", { method: "POST", headers: origin(), body: `csrf=${csrf}&name=ghost` });
  assert.equal(g.headers.location, "/products?done=product-lead-cap&product=ghost#product-ghost");
  const gp = (await request(g.headers.location.split("#")[0])).body;
  assert.match(toastOf(gp)[3], /already running\. It said: 1 Product Lead session is running/);
  assert.doesNotMatch(gp, /Raise the limit in Settings/);
  // Stop that fails: its last line of output (stderr).
  writeFileSync(join(dir, "stop.code"), "1");
  const st = await request("/products/lead/stop", { method: "POST", headers: origin(), body: `csrf=${csrf}&name=pantry` });
  assert.match(toastOf((await request(st.headers.location.split("#")[0])).body)[3], /^The Product Lead command did not succeed: /);
  // A line recorded for one toast code is not shown with another.
  assert.equal(toastOf((await request("/products?done=product-lead-login&product=pantry")).body)[3], "The Product Lead did not start: Claude Code is not signed in with a subscription (claude auth login).");
  // Other refusals are errors too; a start is a success.
  assert.equal(toastOf((await request("/products?done=product-lead-login")).body)[1], "ob-toast");
  assert.equal(toastOf((await request("/products?done=product-lead-started")).body)[1], "ob-toast ob-toast--success");
  assert.equal(toastOf((await request("/products?done=product-lead-started")).body)[2], undefined);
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
  assert.equal(r.headers.location, "/products?done=product-lead-accept-stale&product=pantry#product-pantry");
  assert.match((await request("/products?done=product-lead-accept-stale")).body, /Nothing was accepted: the check files changed since the page was shown/);
  // Only accepted:true counts.
  writeFileSync(join(dir, "accept.json"), JSON.stringify({ ok: true, accepted: false }));
  r = await request("/products/lead/accept", { method: "POST", headers: origin(), body: body() });
  assert.equal(r.headers.location, "/products?done=product-lead-accept-failed&product=pantry#product-pantry");
  writeFileSync(join(dir, "accept.json"), JSON.stringify({ ok: true, accepted: true, changed: 1 }));
  assert.match((await request("/products?done=product-lead-accepted")).body, /Accepted the check files as they are now/);
  r = await request("/products/lead/accept", { method: "POST", headers: origin(), body: body("&from=home") });
  assert.equal(r.headers.location, "/?done=product-lead-accepted");
  r = await request("/products/lead/accept", { method: "POST", headers: origin(), body: body("&from=elsewhere") });
  assert.equal(r.headers.location, "/products?done=product-lead-accepted#product-pantry", "only home is another place to return to");
  for (const out of [JSON.stringify({ ok: false, code: "agent", message: "<script>" }), "not json"]) {
    writeFileSync(join(dir, "accept.json"), out);
    r = await request("/products/lead/accept", { method: "POST", headers: origin(), body: body() });
    assert.equal(r.headers.location, "/products?done=product-lead-accept-failed&product=pantry#product-pantry");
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
