// Studio Console's New product form: GET/POST /products/new and the redirect to the product's card, against a stub studio in a
// temporary folder. Never ports 4317/4318 (listen(0)), never the real studio command or state.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { mkdtempSync, writeFileSync, chmodSync, readFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "../dashboard/server.js";
import { createStudioCommand } from "../dashboard/studio-command.js";
import { CONSTRAINT_LIMITS, OUTPUT_LIMIT, composeConstraints, createdFrom, failureFrom, readLooks, checkForm, formValues, newArgs, failureCommands, newProductPage } from "../dashboard/brief-form.js";
import { BRIEF_FIELDS, BRIEF_LIMITS } from "../lib/product.js";

const UNLINKED = createStudioCommand({ cwd: new URL("..", import.meta.url).pathname.replace(/\/$/, ""), env: { PATH: "" }, standardDirs: [] });
const HARNESS = { branch: "main", clean: true, commit: "abc1234", date: "2026-01-01", ahead: 0, behind: 0 };
const LOOKS = { ok: true, repo: "acme/platform", characters: ["crisp", "soft", "editorial"], accents: ["ember", "blue", "violet", "teal"], free: ["violet", "teal"] };
const WT = "/srv/checkouts/platform/.claude/worktrees/product-pantry";
const PANTRY = { name: "pantry", location: "kickoff", branch: "product/pantry-kickoff", status: "ok", current: "Brief", stages: [{ stage: "Brief", state: "in progress" }], leftover: false };

const dir = mkdtempSync(join(tmpdir(), "studio-brief-form-"));
after(() => rmSync(dir, { recursive: true, force: true }));
const log = join(dir, "calls.log");

// The stub studio: logs argv and stdin, answers from scenario.json.
const stub = join(dir, "studio");
writeFileSync(
  stub,
  `#!/usr/bin/env node
const fs = require("node:fs");
const here = ${JSON.stringify(dir)};
const a = process.argv.slice(2);
const s = JSON.parse(fs.readFileSync(here + "/scenario.json", "utf8"));
const finish = (input) => {
  fs.appendFileSync(here + "/calls.log", JSON.stringify({ args: a, input }) + "\\n");
  if (a[0] === "product" && a[1] === "looks") { process.stdout.write(typeof s.looks === "string" ? s.looks : JSON.stringify(s.looks)); process.exit(s.looks.ok === false ? 1 : 0); }
  if (a[0] === "product" && a[1] === "list") { process.stdout.write(JSON.stringify({ ok: true, repo: "acme/platform", products: s.products ?? [] })); process.exit(0); }
  if (a[0] === "product" && a[1] === "sessions") { process.stdout.write(JSON.stringify({ ok: true, sessions: [] })); process.exit(0); }
  if (a[0] === "product" && a[1] === "new") {
    setTimeout(() => {
      if (s.newErr) { process.stderr.write(s.newErr); process.exit(1); }
      process.stdout.write("product " + a[2] + " in acme/platform\\ncreate  worktree " + (s.wt ?? ${JSON.stringify(WT)}).replace("pantry", a[2]) + " on product/" + a[2] + "-kickoff from origin/main\\n");
      process.exit(0);
    }, s.newDelay ?? 0);
    return;
  }
  process.exit(9);
};
if (a[1] === "new") { let d = ""; process.stdin.setEncoding("utf8"); process.stdin.on("data", (c) => (d += c)); process.stdin.on("end", () => finish(d)); }
else finish(null);
`,
);
chmodSync(stub, 0o755);

const setScenario = (s) => writeFileSync(join(dir, "scenario.json"), JSON.stringify({ looks: LOOKS, ...s }));
const calls = () => (existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);
const news = () => calls().filter((c) => c.args[1] === "new");
const clearCalls = () => writeFileSync(log, "");

// start(opts): a fresh Console (its own single-flight and cooldown) with a signed-in cookie.
async function start(opts = {}) {
  const server = createServer({ studioCommand: UNLINKED, studioBin: stub, codexHome: join(dir, "no-codex"), harnessStatus: async () => HARNESS, ...opts });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const port = server.address().port;
  assert.ok(port !== 4317 && port !== 4318);
  const c = { server, port, cookie: "" };
  const r = await request(c, `/?k=${server.launchKey}`, { headers: { Cookie: undefined } });
  c.cookie = r.headers["set-cookie"][0].split(";")[0];
  return c;
}
const servers = [];
after(() => servers.forEach((s) => s.server.close()));
const console_ = async (opts) => {
  const c = await start(opts);
  servers.push(c);
  return c;
};

function request(c, path, { method = "GET", headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const all = { Host: `127.0.0.1:${c.port}`, Cookie: c.cookie, ...headers };
    for (const k of Object.keys(all)) if (all[k] === undefined) delete all[k];
    const req = http.request({ host: "127.0.0.1", port: c.port, path, method, headers: all }, (res) => {
      let data = "";
      res.setEncoding("utf8");
      res.on("data", (x) => (data += x));
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: data }));
    });
    req.on("error", reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

const csrfOf = async (c) => /name="csrf" value="([0-9a-f]+)"/.exec((await request(c, "/products/new")).body)[1];
const GOOD = { name: "pantry", what: "A pantry tracker.", who: "People at home.", job: "", launched: "", questions: "", c_time: "6 weeks", c_spend: "50", c_currency: "EUR", c_collect: "", c_never: "location", c_other: "", c_ruled: "", character: "soft", accent: "teal" };
function post(c, fields, { headers = {}, csrf, platforms = [] } = {}) {
  const p = new URLSearchParams({ ...(csrf === null ? {} : { csrf }), ...fields });
  for (const x of platforms) p.append("platform", x);
  const body = p.toString();
  return request(c, "/products/new", { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded", "Content-Length": Buffer.byteLength(body), Origin: `http://127.0.0.1:${c.port}`, ...headers }, body });
}

// ---------- the form ----------

test("GET /products/new: the form, with labels, hints, limits, the free accents and no inline script or style", async () => {
  setScenario({});
  const c = await console_();
  const r = await request(c, "/products/new");
  assert.equal(r.status, 200);
  assert.match(r.headers["content-security-policy"], /default-src 'self'/);
  const b = r.body;
  assert.match(b, /<form class="studio-brief" method="post" action="\/products\/new" data-draft="\/products\/new" data-busy="Creating"/);
  assert.match(b, /<input type="hidden" name="csrf" value="[0-9a-f]{64}">/);
  assert.match(b, /<label class="ob-field__label" for="f-name">Product name<\/label>\n<input class="ob-input" type="text" id="f-name" name="name" value="" required minlength="2" maxlength="32" pattern="[^"]+" autocomplete="off" autocapitalize="none" autocorrect="off" spellcheck="false" aria-describedby="f-name-hint">/);
  assert.match(b, /id="f-name-hint">2 to 32 characters: lowercase letters, digits and single hyphens/);
  for (const k of ["what", "who", "job", "launched", "questions"]) {
    assert.match(b, new RegExp(`<textarea class="ob-textarea" id="f-${k}" name="${k}" rows="\\d" autocomplete="off"( required)? aria-describedby="f-${k}-hint">`), k);
    assert.match(b, new RegExp(`id="f-${k}-hint">[^<]+ Up to 20,000 characters\\.</p>`), k);
    assert.ok(b.includes(`for="f-${k}">${BRIEF_FIELDS[k].replace(/"/g, "&quot;")}`), k);
  }
  assert.match(b, /id="f-what" name="what" rows="4" autocomplete="off" required/);
  assert.ok(!/<textarea[^>]*maxlength/.test(b), "no maxlength on textareas: it counts UTF-16 units, the server counts code points");
  assert.match(b, /The studio prepares its own working copy with it\. Then you start the Product Lead from its card\./);
  assert.match(b, /<input class="ob-input studio-brief__short" type="text" id="f-c_time"/);
  for (const [k, max] of Object.entries(CONSTRAINT_LIMITS)) assert.match(b, new RegExp(`id="f-${k}" name="${k}" value="" maxlength="${max}"`), k);
  assert.match(b, /<span class="ob-select"><select id="f-c_currency" name="c_currency"[^>]*><option value="EUR" selected>EUR<\/option><option value="USD">/);
  for (const p of ["web", "ios", "android", "desktop", "api", "other"]) assert.match(b, new RegExp(`<label class="ob-checkbox"><input type="checkbox" id="f-platform-${p}" name="platform" value="${p}">`));
  // The look: dropdowns in the system's wrapper; only free accents; "Let the Product Lead suggest" first.
  assert.match(b, /<span class="ob-select"><select id="f-character" name="character" aria-describedby="f-character-hint"><option value="" selected>Let the Product Lead suggest<\/option><option value="crisp">crisp<\/option><option value="soft">soft<\/option><option value="editorial">editorial<\/option><\/select><\/span>/);
  assert.match(b, /<select id="f-accent" name="accent" aria-describedby="f-accent-hint"><option value="" selected>Let the Product Lead suggest<\/option><option value="violet">violet<\/option><option value="teal">teal<\/option><\/select>/);
  assert.ok(!/value="blue"|value="ember"/.test(b), "taken accents are not offered");
  assert.ok(!/<script(?![^>]*src=)/.test(b) && !/ style=| on[a-z]+=/.test(b), "no inline script, style or handler");
  assert.ok(!/Start planning/i.test(b));
  assert.deepEqual(calls().filter((x) => x.args[1] === "looks").at(-1).args, ["product", "looks", "--json"]);
});

test("background checks (#74): the form pages never carry data-health-pending, so app.js never swaps their content", async () => {
  setScenario({});
  // The first machine and repository checks are still pending for the whole test.
  const c = await console_({ firstDelays: { machine: 60_000, repos: 60_000 } });
  const health = await request(c, "/health");
  assert.match(health.body, /data-health-pending=/, "the Health overview waits for the first result");
  const csrf = await csrfOf(c);
  const pages = [await request(c, "/products/new"), await post(c, { ...GOOD, name: "Bad Name" }, { csrf }), await request(c, `/products/created?r=${"0".repeat(32)}`)];
  for (const r of pages) {
    assert.ok(!r.body.includes("data-health-pending"), "no pending marker in the menu or the page");
    assert.ok(!r.body.includes("data-health-summary") && !r.body.includes("data-health-list"), "no other swap target");
  }
  // app.js replaces <main> only from loadInPlace, which runs only when a [data-health-pending] element exists.
  const app = readFileSync(new URL("../dashboard/app.js", import.meta.url), "utf8");
  assert.match(app, /const pending = document\.querySelector\("\[data-health-pending\]"\);\nif \(pending &&/);
  assert.equal((app.match(/main\.replaceChildren\(\.\.\.fresh\.childNodes\)/g) ?? []).length, 1, "one in-place swap, in loadInPlace");
});

test("GET /products/new: needs a session and a same-origin navigation; looks that cannot be read give a hint", async () => {
  setScenario({});
  const c = await console_();
  assert.equal((await request(c, "/products/new", { headers: { Cookie: undefined } })).status, 401);
  assert.equal((await request(c, "/products/new", { headers: { "Sec-Fetch-Site": "cross-site" } })).status, 403);
  assert.equal((await request(c, "/products/new", { method: "PUT" })).status, 405);
  setScenario({ looks: { ok: false, message: "no product monorepo checkout found. Looked for: <b>x</b>" } });
  const bad = await request(c, "/products/new");
  assert.equal(bad.status, 502);
  assert.match(bad.body, /The product repository could not be read/);
  assert.match(bad.body, /no product monorepo checkout found\. Looked for: &lt;b&gt;x&lt;\/b&gt;/);
  assert.match(bad.body, /data-ob-copy-source>[^<]*studio product looks<\/code>/);
  assert.ok(!bad.body.includes("<form class=\"studio-brief\""));
  setScenario({ looks: "not json" });
  assert.equal((await request(c, "/products/new")).status, 502);
  setScenario({ looks: { ok: false, code: "several-repos", message: "x" } });
  const several = await request(c, "/products/new");
  assert.equal(several.status, 200);
  assert.match(several.body, /More than one product repository is managed/);
  assert.match(several.body, /product new NAME --repo OWNER\/NAME<\/code>/);
});

// ---------- POST: origin, CSRF, size ----------

test("POST /products/new: missing or foreign Origin, cross-site fetch metadata or a missing CSRF token is 403; nothing runs", async () => {
  setScenario({});
  const c = await console_();
  const csrf = await csrfOf(c);
  clearCalls();
  for (const headers of [{ Origin: undefined }, { Origin: "http://evil.example" }, { Origin: `http://127.0.0.1:${c.port + 1}` }, { "Sec-Fetch-Site": "cross-site" }, { "Sec-Fetch-Site": "same-site" }]) {
    assert.equal((await post(c, GOOD, { csrf, headers })).status, 403, JSON.stringify(headers));
  }
  assert.equal((await post(c, GOOD, { csrf: null })).status, 403, "no token");
  assert.equal((await post(c, GOOD, { csrf: "0".repeat(64) })).status, 403, "wrong token");
  assert.equal((await post(c, GOOD, { csrf, headers: { Cookie: undefined } })).status, 401, "no session");
  assert.deepEqual(news(), []);
});

test("POST /products/new: the body limit is raised for this route only; larger is 413", async () => {
  setScenario({});
  const c = await console_();
  const csrf = await csrfOf(c);
  clearCalls();
  // A full form well over the general 8 KB limit is read (here refused for its length, not its size).
  const big = await post(c, { ...GOOD, what: "é".repeat(BRIEF_LIMITS.field + 1) }, { csrf });
  assert.equal(big.status, 422);
  assert.match(big.body, /What it is has 20,001 characters\. Shorten it to 20,000 or fewer\./);
  // Over the cap by its Content-Length: refused from the header alone, before any body is read (none is sent here).
  const cap = 2 * 1024 * 1024;
  const huge = await request(c, "/products/new", { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded", "Content-Length": cap + 1, Origin: `http://127.0.0.1:${c.port}` } });
  assert.equal(huge.status, 413);
  // The chunked form, with no Content-Length: the server stops reading at the cap and answers 413, or the
  // connection is closed on the client while it is still writing; either way nothing is created.
  const body = new URLSearchParams({ csrf, ...GOOD, what: "x".repeat(cap + 1) }).toString();
  const chunked = await request(c, "/products/new", { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded", "Transfer-Encoding": "chunked", Origin: `http://127.0.0.1:${c.port}` }, body }).catch((e) => ({ status: e.code }));
  assert.ok(chunked.status === 413 || chunked.status === "EPIPE" || chunked.status === "ECONNRESET", String(chunked.status));
  // Other routes keep 8 KB.
  const settings = new URLSearchParams({ csrf, key: "STUDIO_CODEX_MODEL", value: "x".repeat(9000) }).toString();
  assert.equal((await request(c, "/settings", { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded", "Content-Length": Buffer.byteLength(settings), Origin: `http://127.0.0.1:${c.port}` }, body: settings })).status, 413);
  assert.deepEqual(news(), []);
});

// ---------- validation ----------

const PROBES = ['"><script>alert(1)</script>', "</textarea><img src=x onerror=alert(1)>", "' onmouseover='alert(1)", "<!-- x --><svg onload=alert(1)>"];

test("validation: every error is listed in a summary linked to its field; the values come back escaped (XSS probes in every field)", async () => {
  setScenario({});
  const c = await console_();
  const csrf = await csrfOf(c);
  clearCalls();
  for (const probe of PROBES) {
    const fields = Object.fromEntries(Object.keys(GOOD).map((k) => [k, probe]));
    const r = await post(c, fields, { csrf, platforms: ["web", probe] });
    assert.equal(r.status, 422, probe);
    for (const bad of ["<script>alert(1)", "<img src=x", "<svg onload", "' onmouseover='", "<!-- x -->"]) assert.ok(!r.body.includes(bad), `${probe}: ${bad}`);
    const e = probe.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
    for (const k of ["what", "who", "job", "launched", "questions"]) assert.ok(r.body.includes(`name="${k}" rows=`) && r.body.includes(`>\n${e}</textarea>`), `${k} re-rendered`);
    for (const k of ["name", "c_time", "c_spend", "c_collect", "c_never", "c_other", "c_ruled"]) assert.ok(r.body.includes(`name="${k}" value="${e}"`), `${k} re-rendered escaped`);
    assert.match(r.body, /id="error-summary" autofocus/);
    for (const k of ["name", "c_spend", "c_currency", "character", "accent"]) {
      assert.match(r.body, new RegExp(`<li><a class="ob-link" href="#f-${k}">`), k);
      assert.match(r.body, new RegExp(`id="f-${k}"[^>]*aria-describedby="[^"]*f-${k}-error"[^>]*aria-invalid="true"`), k);
      assert.match(r.body, new RegExp(`<p class="ob-field__error" id="f-${k}-error">`), k);
    }
    assert.match(r.body, /<option value="EUR">EUR<\/option>/, "an unknown currency selects nothing");
    assert.match(r.body, /id="f-platform-web" name="platform" value="web" checked>/);
  }
  assert.deepEqual(news(), [], "studio product new never ran");
});

test("validation: name rule, required first section, field limits, spend, other platform, character and taken accent", async () => {
  setScenario({});
  const c = await console_();
  const csrf = await csrfOf(c);
  clearCalls();
  const cases = [
    [{ name: "" }, /Enter a name for the product\./],
    [{ name: "Pantry" }, /The name is not allowed: a product name is 2 to 32 characters/],
    [{ name: "console" }, /The name is not allowed: &quot;console&quot; is reserved/],
    [{ name: "a--b" }, /no double hyphens/],
    [{ what: " \u200b\n " }, /Write what the product is, in a sentence or two\./],
    [{ who: "\u{1f600}".repeat(20001) }, /Who it is for has 20,001 characters/],
    [{ c_time: "t".repeat(CONSTRAINT_LIMITS.c_time + 1) }, /Time has 151 characters\. Shorten it to 150 or fewer\./],
    [{ c_spend: "lots" }, /Enter the monthly spend limit as a number/],
    [{ c_spend: "1.234" }, /as a number/],
    [{ c_currency: "BTC" }, /Choose a currency from the list\./],
    [{ character: "bold" }, /Choose a character from the list/],
    [{ accent: "blue" }, /Choose a free accent from the list/],
    [{ accent: "Teal" }, /Choose a free accent/],
  ];
  for (const [over, re] of cases) {
    const r = await post(c, { ...GOOD, ...over }, { csrf });
    assert.equal(r.status, 422, JSON.stringify(over).slice(0, 80));
    assert.match(r.body, re);
    assert.match(r.body, /<title>Problem: New product - Studio Console<\/title>/);
  }
  const other = await post(c, GOOD, { csrf, platforms: ["other"] });
  assert.match(other.body, /Name the other platform, or untick Other\./);
  assert.deepEqual(news(), []);
});

// ---------- creating ----------

test("create: runs studio product new with an argument list and the brief on stdin; 303 to the product's card, which says so once", async () => {
  setScenario({ products: [PANTRY] });
  const c = await console_();
  const csrf = await csrfOf(c);
  clearCalls();
  const r = await post(c, { ...GOOD, what: "A pantry tracker.\r\n## Not a heading", c_other: "smart TV\nwith a newline" }, { csrf, platforms: ["web", "ios", "other"] });
  assert.equal(r.status, 303, r.body);
  const token = /^\/products\?created=([0-9a-f]{32})#product-pantry$/.exec(r.headers.location)?.[1];
  assert.ok(token, r.headers.location);
  const [call] = news();
  assert.deepEqual(call.args, ["product", "new", "pantry", "--character", "soft", "--accent", "teal", "--brief-stdin"]);
  const brief = JSON.parse(call.input);
  assert.deepEqual(Object.keys(brief).sort(), ["constraints", "what", "who"]);
  assert.ok(Object.keys(brief).every((k) => Object.hasOwn(BRIEF_FIELDS, k)));
  assert.equal(brief.what, "A pantry tracker.\n## Not a heading", "normalised here; escaped by the lib");
  assert.equal(brief.constraints, "- Time: 6 weeks\n- Monthly spend limit: 50 EUR\n- Data that must not be collected: location\n- Platforms: Web, iOS, other (smart TV with a newline)");
  const page = await request(c, r.headers.location);
  assert.equal(page.status, 200);
  // The Products page, with the card in view: a short announced notice on it, the draft cleared, one next action.
  const card = /<li class="ob-card ob-card__body lc-product" id="product-pantry" tabindex="-1" aria-labelledby="product-pantry-h" data-created>[^]*?<\/details>\n<\/li>/.exec(page.body)?.[0];
  assert.ok(card, "the created card, marked for focus");
  assert.match(card, /<div class="ob-callout ob-callout--success" role="status">[^]*Product created/);
  assert.match(page.body, /<span data-draft-clear="\/products\/new" hidden><\/span>/);
  assert.match(card, /action="\/products\/lead\/start"[^]*name="csrf" value="[0-9a-f]{64}"[^]*>Start the Product Lead</);
  assert.match(card, /data-ob-copy-source>[^<]*studio product start pantry<\/code>/);
  // The token works once: a reload shows the page without the notice (and clears no newer draft).
  const again = await request(c, r.headers.location);
  assert.doesNotMatch(again.body, /Product created|data-draft-clear/);
  // The old result page's address goes on to Products.
  for (const old of [`/products/created?r=${token}`, `/products/created?r=${"0".repeat(32)}`, "/products/created?r=<script>"]) {
    const gone = await request(c, old);
    assert.equal(gone.status, 303);
    assert.equal(gone.headers.location, "/products");
  }
});

test("create: 5,000 and 20,000 character fields go through to studio; 20,001 is refused; every field at the limit, worst encoding, fits", async () => {
  setScenario({ products: [PANTRY] });
  const emoji = "\u{1f600}";
  const cases = [
    [{ what: "a".repeat(5000) }, (b) => assert.equal(b.what.length, 5000)],
    [{ what: "b".repeat(20000) }, (b) => assert.equal(b.what.length, 20000)],
    // All five fields at the limit in the widest encoding: percent-encoded 12 bytes a code point, 4 in the JSON.
    [Object.fromEntries(["what", "who", "job", "launched", "questions"].map((k) => [k, emoji.repeat(BRIEF_LIMITS.field)])), (b, input) => {
      assert.equal([...b.questions].length, 20000);
      assert.ok(Buffer.byteLength(input) < BRIEF_LIMITS.input, "the JSON fits the stdin limit");
    }],
  ];
  for (const [fields, check] of cases) {
    const c = await console_(); // a fresh Console: no single-flight or cooldown from the last create
    const csrf = await csrfOf(c);
    clearCalls();
    const r = await post(c, { ...GOOD, ...fields }, { csrf });
    assert.equal(r.status, 303, r.body.slice(0, 300));
    const [call] = news();
    check(JSON.parse(call.input), call.input);
  }
  const c = await console_();
  const csrf = await csrfOf(c);
  clearCalls();
  const over = await post(c, { ...GOOD, what: "b".repeat(20001) }, { csrf });
  assert.equal(over.status, 422);
  assert.match(over.body, /What it is has 20,001 characters\. Shorten it to 20,000 or fewer\./);
  assert.deepEqual(news(), []);
});

test("create: a raw field over four times the limit is refused quickly, before it is cleaned", async () => {
  setScenario({});
  const c = await console_();
  const csrf = await csrfOf(c);
  clearCalls();
  const t = Date.now();
  const r = await post(c, { ...GOOD, what: " ".repeat(BRIEF_LIMITS.field * 4 + 1000) + "x", c_time: " ".repeat(5000) + "x" }, { csrf });
  assert.equal(r.status, 422);
  assert.match(r.body, /What it is has 81,001 characters\. Shorten it to 20,000 or fewer\./);
  assert.match(r.body, /Time has 5001 characters\. Shorten it to 150 or fewer\./);
  assert.ok(Date.now() - t < 2000);
  assert.deepEqual(news(), []);
});

test("create: defaults leave the look to the Product Lead (no --character, no --accent)", async () => {
  setScenario({});
  const c = await console_();
  const csrf = await csrfOf(c);
  clearCalls();
  const r = await post(c, { ...GOOD, character: "", accent: "", c_time: "", c_spend: "", c_never: "" }, { csrf });
  assert.equal(r.status, 303);
  assert.deepEqual(news()[0].args, ["product", "new", "pantry", "--brief-stdin"]);
  assert.deepEqual(JSON.parse(news()[0].input), { what: "A pantry tracker.", who: "People at home." });
});

test("create: one at a time across the server (409), then a 30-second cooldown (429)", async () => {
  setScenario({ newDelay: 600 });
  const c = await console_();
  const csrf = await csrfOf(c);
  clearCalls();
  const [a, b] = await Promise.all([post(c, GOOD, { csrf }), new Promise((r) => setTimeout(r, 150)).then(() => post(c, { ...GOOD, name: "other" }, { csrf }))]);
  assert.equal(a.status, 303);
  assert.equal(b.status, 409);
  assert.match(b.body, /Another product is being created right now/);
  assert.ok(b.body.includes('name="name" value="other"'), "the second form keeps its values");
  const again = await post(c, { ...GOOD, name: "third" }, { csrf });
  assert.equal(again.status, 429);
  assert.match(again.headers["retry-after"], /^(29|30)$/);
  assert.match(again.body, /A product was created a moment ago\. Wait \d+ seconds/);
  assert.deepEqual(news().map((x) => x.args[2]), ["pantry"]);
});

test("create: a refusal shows studio's reason escaped, the values, and the terminal command; no cooldown", async () => {
  setScenario({ newErr: "refused: accent teal is already used by <b>meals</b>\u001b[31m. One accent per product\n" });
  const c = await console_();
  const csrf = await csrfOf(c);
  const r = await post(c, GOOD, { csrf });
  assert.equal(r.status, 422);
  assert.match(r.body, /The product was not created/);
  assert.match(r.body, /studio product new said: accent teal is already used by &lt;b&gt;meals&lt;\/b&gt;\[31m\. One accent per product/);
  assert.ok(!r.body.includes("\u001b"));
  assert.match(r.body, /data-ob-copy-source>[^<]*studio product new pantry --character soft --accent teal<\/code>/);
  assert.ok(r.body.includes('name="name" value="pantry"') && r.body.includes(">\nA pantry tracker.</textarea>"));
  assert.match(r.body, /<details class="studio-brief__output"><summary>What studio printed<\/summary>/);
  setScenario({});
  assert.equal((await post(c, GOOD, { csrf })).status, 303, "a refusal starts no cooldown");
});

test("create: a timeout stops studio, says so, shows the status command, and starts the cooldown", async () => {
  setScenario({ newDelay: 5000 });
  const c = await console_({ newProductTimeoutMs: 300 });
  const csrf = await csrfOf(c);
  clearCalls();
  const t0 = Date.now();
  const r = await post(c, GOOD, { csrf });
  assert.ok(Date.now() - t0 < 4000, "the request does not wait for studio");
  assert.equal(r.status, 504);
  assert.match(r.body, /Creating the product took too long and was stopped\. It may have been created in part\./);
  assert.match(r.body, /data-ob-copy-source>[^<]*studio product status pantry<\/code>/);
  assert.ok(r.body.includes(">\nA pantry tracker.</textarea>"));
  assert.equal((await post(c, GOOD, { csrf })).status, 429);
});

test("Products page: New product is the primary action, in the heading and the empty list; breadcrumbs lead to Products", async () => {
  setScenario({});
  const c = await console_();
  const r = await request(c, "/products");
  assert.equal(r.status, 200);
  assert.match(r.body, /No products yet[\s\S]*<a class="ob-button ob-button--primary" href="\/products\/new">/);
  const form = await request(c, "/products/new");
  assert.match(form.body, /<li class="ob-breadcrumb__item"><a href="\/products">Products<\/a><\/li>/);
  assert.match(form.body, /<a class="ob-nav__link" href="\/products" aria-current="page">/);
  assert.match(form.body, /<a class="ob-button ob-button--secondary" href="\/products">Cancel<\/a>/);
  const lc = await request(c, "/lifecycle");
  assert.ok(!lc.body.includes('href="/products/new"'), "the lifecycle page has no New product button any more");
});

// ---------- the module ----------

test("brief-form helpers: looks, constraints, created path, failure text and the Product Lead command", () => {
  assert.equal(readLooks(null).state, "error");
  assert.equal(readLooks({ timedOut: true }).state, "error");
  assert.equal(readLooks({ code: 0, stdout: "[]" }).state, "error");
  assert.equal(readLooks({ code: 1, stdout: JSON.stringify({ ok: false }) }).message, "The design system's characters and accents could not be read.");
  assert.equal(readLooks({ code: 1, stdout: JSON.stringify({ ok: true, characters: ["crisp"] }) }).state, "error", "exit code counts");
  assert.deepEqual(readLooks({ code: 0, stdout: JSON.stringify({ ...LOOKS, characters: ["crisp", "<b>", "Soft", 3], free: ["teal", "a b"] }) }), { state: "ok", repo: "acme/platform", characters: ["crisp"], free: ["teal"] });
  assert.equal(readLooks({ code: 0, stdout: JSON.stringify({ ok: true, characters: [] }) }).state, "error");
  const v = (o) => ({ c_time: "", c_spend: "", c_currency: "EUR", c_collect: "", c_never: "", c_other: "", c_ruled: "", platforms: [], ...o });
  assert.equal(composeConstraints(v({})), "");
  assert.equal(composeConstraints(v({ c_collect: "emails", c_ruled: "ads\r\nand tracking", platforms: ["api", "other"] })), "- Data that may be collected: emails\n- Platforms: API, other\n- Ruled out: ads and tracking");
  assert.equal(composeConstraints(v({ c_other: "TV" })), "- Platforms: other (TV)", "a named platform counts without the box");
  assert.equal(createdFrom("pantry", `create  worktree ${WT} on product/pantry-kickoff from origin/main`), WT);
  for (const bad of ["create  worktree relative/product-pantry on product/pantry-kickoff from origin/main", `create  worktree /x/product-other on product/pantry-kickoff from origin/main`, `create  worktree /a\u001b/.claude/worktrees/product-pantry on product/pantry-kickoff from origin/main`, `note    worktree ${WT} on product/pantry-kickoff from origin/main`]) assert.equal(createdFrom("pantry", bad), null, bad);
  assert.equal(createdFrom("../x", `create  worktree ${WT} on product/../x-kickoff from origin/main`), null);
  const long = failureFrom({ code: 1, stdout: "x".repeat(5000), stderr: "" });
  assert.equal(long.output.length, OUTPUT_LIMIT + 1);
  assert.match(long.message, /did not finish \(exit 1\)/);
  assert.match(failureFrom({ code: 2, stdout: "", stderr: "--brief-stdin: unknown brief key x\n" }).message, /said: --brief-stdin: unknown brief key x/);
  assert.match(failureFrom({ code: null, stdout: "", stderr: "" }).message, /exit unknown/);
  const ctx = { cli: "studio" };
  assert.deepEqual(newArgs({ name: "x1", character: "soft" }), ["product", "new", "x1", "--character", "soft", "--brief-stdin"]);
  assert.equal(failureCommands(ctx, { name: "x1" }, false).length, 1);
  const looks = readLooks({ code: 0, stdout: JSON.stringify(LOOKS) });
  const form = new URLSearchParams({ ...GOOD });
  const checked = checkForm(formValues(form), looks);
  assert.deepEqual(checked.errors, []);
  assert.match(newProductPage(ctx, { looks: { ...looks, free: [] } }), /No accent is free; the Product Lead asks you\./);
});
