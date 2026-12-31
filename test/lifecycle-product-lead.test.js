// Studio Console: Start planning and Stop on the Products page (a stub studio; nothing real starts).
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { readFileSync, mkdtempSync, writeFileSync, chmodSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { productsPage, readProducts, readSessions } from "../dashboard/lifecycle-page.js";
import { createServer } from "../dashboard/server.js";

const MODEL = JSON.parse(readFileSync(new URL("../lifecycle/model.json", import.meta.url), "utf8"));
const stagesOf = (states) => ["Brief", "Spec and prototype", "Architecture", "Build", "Launch"].map((stage, i) => ({ stage, state: states[i] ?? "not started" }));
const PRODUCT = (name, location = "kickoff") => ({ name, location, branch: `product/${name}-kickoff`, status: "ok", current: "Brief", stages: stagesOf(["in progress"]), leftover: false });
const ok = (products) => ({ code: 0, stdout: JSON.stringify({ ok: true, repo: "acme/platform", products }), timedOut: false });
const sess = (sessions) => ({ code: 0, stdout: JSON.stringify({ ok: true, sessions }), timedOut: false });

test("card: session state, the attach command to copy, Start planning and Stop", () => {
  const products = readProducts(ok([PRODUCT("pantry"), PRODUCT("meals"), PRODUCT("notes"), PRODUCT("old", "main"), PRODUCT("gone")]));
  const sessions = readSessions(sess([{ name: "pantry", started: "x", state: "waiting for input" }, { name: "meals", started: "x", state: "running" }, { name: "gone", state: "ended" }, { name: "<b>", state: "running" }, { name: "notes", state: "weird" }]));
  assert.deepEqual([...sessions.keys()], ["pantry", "meals", "gone"]);
  const html = productsPage(MODEL, products, { cli: "studio", csrf: "tok\"en" }, sessions);
  const card = (n) => new RegExp(`<div class="lc-product-lead" id="product-lead-${n}">[^]*?</div>(?=\\n</li>)`).exec(html)[0];
  assert.match(card("pantry"), /Product Lead session:<\/strong> waiting for input/);
  assert.match(card("pantry"), /Waiting at its terminal:/);
  assert.match(card("pantry"), /studio product attach pantry/);
  assert.match(card("pantry"), /action="\/products\/lead\/stop"[^]*name="csrf" value="tok&quot;en"[^]*name="name" value="pantry"[^]*>Stop</);
  assert.doesNotMatch(card("pantry"), /Start planning/);
  assert.match(card("meals"), /running[^]*studio product attach meals[^]*>Stop</);
  assert.match(card("notes"), /not running[^]*folder-trust[^]*action="\/products\/lead\/start"[^]*>Start planning</);
  assert.doesNotMatch(card("notes"), /product attach|>Stop</);
  assert.doesNotMatch(card("old"), /Start planning/, "a product in the main checkout has no kickoff copy to start in");
  assert.match(card("gone"), /ended[^]*Start planning[^]*>Stop</);
  assert.ok(!/<script(?! src="\/)/.test(html) && !/ on[a-z]+=/.test(html), "no inline script or handlers");
  const unknown = productsPage(MODEL, products, { cli: "studio", csrf: "t" }, null);
  assert.match(unknown, /Product Lead session: unknown/);
  assert.doesNotMatch(unknown, /\/products\/lead\//);
  for (const bad of [null, { timedOut: true }, { code: 1, stdout: "{}" }, { code: 0, stdout: "x" }, { code: 0, stdout: '{"ok":false}' }]) assert.equal(readSessions(bad), null);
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
if (a[0] === "product" && a[1] === "sessions") { process.stdout.write(JSON.stringify({ ok: true, sessions: [] })); process.exit(0); }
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
  assert.match(page.body, /Start planning/);
  csrf = /name="csrf" value="([0-9a-f]+)"/.exec(page.body)[1];
});
after(() => server.close());

test("start and stop: POST with the CSRF token runs the fixed command and answers 303 with a fixed toast", async () => {
  const cases = [
    [{ ok: true, session: "studio-product-pantry" }, "product-lead-started", /The Product Lead started/],
    [{ ok: false, code: "brief-template", message: "the brief is still the template: <script>" }, "product-lead-brief", /fill in the brief first/],
    [{ ok: false, code: "cap", message: "x" }, "product-lead-cap", /most Product Lead sessions allowed/],
    [{ ok: false, code: "running", message: "x" }, "product-lead-running", /already running/],
    [{ ok: false, code: "no-subscription", message: "x" }, "product-lead-login", /not signed in with a subscription/],
    [{ ok: false, code: "user-allow", message: "x" }, "product-lead-user-allow", /user settings allow tools beyond MCP/],
    [{ ok: false, code: "user-settings", message: "x" }, "product-lead-user-settings", /could not be read/],
    [{ ok: false, code: "hooks-off", message: "x" }, "product-lead-hooks-off", /hooks are switched off in your settings or by policy/],
    [{ ok: false, code: "agent", message: "x" }, "product-lead-failed", /did not succeed/],
    // Remote Control: the start follows the setting (no flag from the Console); the toast says what was requested.
    [{ ok: true, session: "studio-product-pantry", remoteControl: "requested" }, "product-lead-started-remote", /started with Remote Control requested: look for it in the Claude app as &lt;product&gt; Product Lead\. Its conversation is stored on Anthropic&#39;s servers while it is connected/],
    [{ ok: true, session: "studio-product-pantry", remoteControl: "off" }, "product-lead-started", /The Product Lead started\. Attach/],
    [{ ok: false, code: "remote-unavailable", message: "x" }, "product-lead-remote", /Remote Control was requested but your Claude Code settings would switch it off/],
    [{ ok: false, code: "remote-at-startup", message: "x" }, "product-lead-remote", /Run studio product start in a terminal to see which setting/],
  ];
  for (const [out, done, text] of cases) {
    writeFileSync(join(dir, "start.json"), JSON.stringify(out));
    const r = await request("/products/lead/start", { method: "POST", headers: origin(), body: `csrf=${csrf}&name=pantry` });
    assert.equal(r.status, 303, done);
    // A failure names the product, so its toast can carry what the command said.
    const failure = !out.ok && done !== "product-lead-running";
    assert.equal(r.headers.location, `/products?done=${done}${failure ? "&product=pantry" : ""}#product-lead-pantry`);
    const page = await request(r.headers.location.split("#")[0]);
    assert.match(page.body, text, done);
    assert.ok(!page.body.includes("<script>:"), "refusal text never reaches the page");
  }
  assert.deepEqual(calls().filter((c) => c[1] === "start").at(-1), ["product", "start", "pantry", "--detach", "--json", "--source", "console"]);
  writeFileSync(join(dir, "stop.code"), "0");
  let r = await request("/products/lead/stop", { method: "POST", headers: origin(), body: `csrf=${csrf}&name=pantry` });
  assert.equal(r.headers.location, "/products?done=product-lead-stopped#product-lead-pantry");
  assert.deepEqual(calls().at(-1), ["product", "stop", "pantry", "--source", "console"]);
  writeFileSync(join(dir, "stop.code"), "1");
  r = await request("/products/lead/stop", { method: "POST", headers: origin(), body: `csrf=${csrf}&name=pantry` });
  assert.equal(r.headers.location, "/products?done=product-lead-failed&product=pantry#product-lead-pantry");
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
  assert.equal(r.headers.location, "/products?done=product-lead-died&product=pantry#product-lead-pantry");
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
  assert.equal(u.headers.location, "/products?done=product-lead-failed&product=pantry#product-lead-pantry");
  const ut = toastOf((await request(u.headers.location.split("#")[0])).body);
  assert.equal(ut[1], "ob-toast");
  assert.match(ut[3], /^The Product Lead command did not succeed: tmux failed: duplicate session: studio-product-pantry x+$/);
  assert.ok(ut[3].length <= "The Product Lead command did not succeed: ".length + 200);
  assert.doesNotMatch(ut[3], /terminal to see why/);
  assert.match(ut[4], /^tmux failed: duplicate session/, "the unexpected error's line is the code part");
  // A refusal with a fixed toast gets its line after it.
  writeFileSync(join(dir, "start.json"), JSON.stringify({ ok: false, code: "cap", message: "1 Product Lead session is running and at most 1 may run at once" }));
  const c = await request("/products/lead/start", { method: "POST", headers: origin(), body: `csrf=${csrf}&name=pantry` });
  assert.match(toastOf((await request(c.headers.location.split("#")[0])).body)[3], /already running\. It said: 1 Product Lead session is running/);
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
  assert.equal(r.headers.location, "/products?done=product-lead-accepted#product-lead-pantry");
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
  assert.equal(r.headers.location, "/products?done=product-lead-accept-stale&product=pantry#product-lead-pantry");
  assert.match((await request("/products?done=product-lead-accept-stale")).body, /Nothing was accepted: the check files changed since the page was shown/);
  // Only accepted:true counts.
  writeFileSync(join(dir, "accept.json"), JSON.stringify({ ok: true, accepted: false }));
  r = await request("/products/lead/accept", { method: "POST", headers: origin(), body: body() });
  assert.equal(r.headers.location, "/products?done=product-lead-accept-failed&product=pantry#product-lead-pantry");
  writeFileSync(join(dir, "accept.json"), JSON.stringify({ ok: true, accepted: true, changed: 1 }));
  assert.match((await request("/products?done=product-lead-accepted")).body, /Accepted the check files as they are now/);
  r = await request("/products/lead/accept", { method: "POST", headers: origin(), body: body("&from=home") });
  assert.equal(r.headers.location, "/?done=product-lead-accepted");
  r = await request("/products/lead/accept", { method: "POST", headers: origin(), body: body("&from=elsewhere") });
  assert.equal(r.headers.location, "/products?done=product-lead-accepted#product-lead-pantry", "only home is another place to return to");
  for (const out of [JSON.stringify({ ok: false, code: "agent", message: "<script>" }), "not json"]) {
    writeFileSync(join(dir, "accept.json"), out);
    r = await request("/products/lead/accept", { method: "POST", headers: origin(), body: body() });
    assert.equal(r.headers.location, "/products?done=product-lead-accept-failed&product=pantry#product-lead-pantry");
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
    assert.equal(ok.headers.location, "/products?done=product-lead-stopped#product-lead-pantry");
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
