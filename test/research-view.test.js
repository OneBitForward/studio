// The Console's Validation research: the card block, the escaped document view and the Run research action.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { inline, PRIVACY, readResearch, renderDocument, researchBlock, researchPage, researchView } from "../dashboard/research-view.js";
import { productsPage, readProducts } from "../dashboard/lifecycle-page.js";
import { createServer } from "../dashboard/server.js";
import { writePrivate, writeStatus } from "../lib/research-state.js";

const MODEL = JSON.parse(readFileSync(new URL("../lifecycle/model.json", import.meta.url), "utf8"));
const P = { name: "pantry", location: "kickoff", branch: "product/pantry-kickoff", status: "ok", current: "Validation", stages: [{ stage: "Brief", state: "done" }, { stage: "Validation", state: "in progress" }], leftover: false };
const HOSTILE = '<script>alert("x")</script>';

test("renderer: every character escaped; only headings, lists, quotes, paragraphs, bold and http(s) links", () => {
  const html = renderDocument(`# T ${HOSTILE}\n\n> UNTRUSTED RESEARCH. <b>x</b>\n>\n> Line two\n\n## Who has the problem\nFamilies **who cook** & more <img src=x onerror=alert(1)>\n- item https://shop.example.com/pricing.\n- javascript:alert(1) and [x](javascript:alert(1))\n1. numbered\n\nSee https://evil.example.com/" onmouseover="alert(1) now`);
  assert.ok(!/<script|<img|<b>/i.test(html), html);
  assert.match(html, /<h2>T &lt;script&gt;alert\(&quot;x&quot;\)&lt;\/script&gt;<\/h2>/);
  assert.match(html, /<blockquote class="lc-research__header"><p>UNTRUSTED RESEARCH\. &lt;b&gt;x&lt;\/b&gt;<\/p><p>Line two<\/p><\/blockquote>/);
  assert.match(html, /<h3>Who has the problem<\/h3>/);
  assert.match(html, /Families <strong>who cook<\/strong> &amp; more &lt;img/);
  assert.match(html, /<li>item <a class="ob-link" href="https:\/\/shop\.example\.com\/pricing" rel="noopener noreferrer nofollow" target="_blank">https:\/\/shop\.example\.com\/pricing<\/a> <span class="muted small">\(shop\.example\.com\)<\/span>\.<\/li>/);
  assert.doesNotMatch(html, /href="javascript/);
  assert.match(html, /<li>numbered<\/li>/);
  // The quote breaks the address: the attribute cannot be closed.
  assert.match(html, /href="https:\/\/evil\.example\.com\/"[^>]*>https:\/\/evil\.example\.com\/<\/a> <span class="muted small">\(evil\.example\.com\)<\/span>&quot; onmouseover=&quot;alert\(1\) now/);
  for (const [a, re] of [["https://user:pw@x.example.com/", /^https:\/\/user:pw@x\.example\.com\/$/], ["http://x.example.com:8080/", /^http:\/\/x\.example\.com:8080\/$/]]) assert.match(inline(a), re, "not a safe address: stays text");
  assert.match(inline("https://xn--80ak6aa92e.com/"), /\(xn--80ak6aa92e\.com\)/, "the host as the browser will see it");
});

test("card: running, done (with the view link), failed, never run; the button with the privacy note and the command", () => {
  const ctx = { cli: "studio", csrf: 'c"s' };
  assert.equal(researchBlock(P, undefined, ctx), "", "no state folder: no block");
  const none = researchBlock(P, null, ctx);
  assert.match(none, /Market Analyst research:<\/strong> not run yet/);
  assert.match(none, /action="\/products\/research\/start"[^]*name="csrf" value="c&quot;s"[^]*name="name" value="pantry"[^]*>Run research</);
  assert.ok(none.includes(PRIVACY.replace(/'/g, "&#39;")));
  assert.match(PRIVACY, /DuckDuckGo/);
  assert.match(PRIVACY, /cannot recognise every name/, "no promise the harness cannot keep");
  assert.doesNotMatch(PRIVACY, /No names/);
  assert.match(none, /studio product research pantry/);
  const running = researchBlock(P, { state: "running", startedAt: "2026-12-30T10:00:00.000Z" }, ctx);
  assert.match(running, /running since 2026-12-30 10:00 UTC/);
  assert.doesNotMatch(running, /<form/, "no second start while one runs");
  const done = researchBlock(P, { state: "done", finishedAt: "2026-12-30T10:20:00.000Z", recommendation: "no-go" }, ctx);
  assert.match(done, /recommendation <strong>no-go<\/strong>/);
  assert.match(done, /href="\/products\/research\?name=pantry">View research</);
  assert.match(done, />Run research again</);
  assert.doesNotMatch(researchBlock(P, { state: "done", recommendation: "<b>go</b>" }, ctx), /<b>|recommendation/);
  assert.match(researchBlock(P, { state: "failed", message: HOSTILE }, ctx), /failed: &lt;script&gt;/);
  assert.doesNotMatch(researchBlock({ ...P, location: "main" }, null, ctx), /<form/, "a product in the main checkout has no kickoff branch to research");
  // On the Products page, through ctx.research; waiting text for the Validation states.
  const page = productsPage(MODEL, readProducts({ code: 0, stdout: JSON.stringify({ ok: true, repo: "acme/platform", products: [P] }), timedOut: false }), { cli: "studio", csrf: "t", research: new Map([["pantry", null]]) });
  assert.match(page, /id="research-pantry"/);
  assert.match(page, /The Market Analyst is researching the market, or the Product Lead is summarising it/);
});

test("view: the stored document under an untrusted-research note; a bad name or no state folder refused", () => {
  const st = mkdtempSync(join(tmpdir(), "studio-rv-"));
  assert.equal(researchView(st, "../etc", {}).code, 400);
  assert.equal(researchView(st, "a--b", {}).code, 400);
  assert.equal(researchView(null, "pantry", {}).code, 503);
  const empty = researchView(st, "pantry", { cli: "studio" });
  assert.equal(empty.code, 200);
  assert.match(empty.html, /No research yet/);
  writeStatus(st, "pantry", { state: "done", finishedAt: "2026-12-30T10:00:00Z" });
  writePrivate(join(st, "research", "products", "pantry", "validation.md"), `# pantry: validation research\n\n> UNTRUSTED RESEARCH. x\n\n## Recommendation\ngo ${HOSTILE}\n`);
  const r = researchView(st, "pantry", { cli: "studio" });
  assert.match(r.html, /Untrusted research/);
  assert.match(r.html, /go &lt;script&gt;/);
  assert.ok(!r.html.includes(HOSTILE));
  assert.match(r.html, /studio product research show pantry/);
  assert.deepEqual([...readResearch(st, ["pantry", "Bad", "larder"]).entries()].map(([k, v]) => [k, v?.state ?? null]), [["pantry", "done"], ["larder", null]]);
  assert.equal(readResearch("relative", ["pantry"]).size, 0);
  assert.match(researchPage("pantry", null, { state: "running" }, {}), /The research is running/);
});

// ---------- through the real server ----------

let server, port, cookie, dir, st, csrf;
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
const origin = () => ({ Origin: `http://127.0.0.1:${port}`, "Sec-Fetch-Site": "same-origin" });
const calls = () => readFileSync(join(dir, "calls.log"), "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l));

before(async () => {
  dir = mkdtempSync(join(tmpdir(), "studio-rv-route-"));
  st = join(dir, "state");
  mkdirSync(st, { mode: 0o700 });
  writeFileSync(join(dir, "model.json"), JSON.stringify(MODEL));
  writeFileSync(join(dir, "calls.log"), "");
  writeFileSync(join(dir, "research.json"), JSON.stringify({ ok: true, by: "director", model: "opus", status: "running" }));
  const stub = join(dir, "studio");
  writeFileSync(stub, `#!/usr/bin/env node
const fs = require("node:fs");
const a = process.argv.slice(2);
const d = ${JSON.stringify(dir)};
fs.appendFileSync(d + "/calls.log", JSON.stringify(a) + "\\n");
if (a[0] === "product" && a[1] === "list") { process.stdout.write(JSON.stringify({ ok: true, repo: "acme/platform", products: [${JSON.stringify(P)}] })); process.exit(0); }
if (a[0] === "product" && a[1] === "sessions") { process.stdout.write(JSON.stringify({ ok: true, sessions: [] })); process.exit(0); }
if (a[0] === "product" && a[1] === "research") { const t = fs.readFileSync(d + "/research.json", "utf8"); process.stdout.write(t); process.exit(t.includes('"ok":true') ? 0 : 1); }
process.exit(9);
`);
  chmodSync(stub, 0o755);
  server = createServer({ studioBin: stub, studioCommand: () => "studio", lifecycleFile: join(dir, "model.json"), harnessStatus: async () => null, stateDir: st });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  port = server.address().port;
  const r = await request(`/?k=${server.launchKey}`, { headers: { Cookie: undefined } });
  cookie = r.headers["set-cookie"][0].split(";")[0];
  const page = await request("/products");
  assert.match(page.body, />Run research</);
  csrf = /action="\/products\/research\/start"[^]*?name="csrf" value="([0-9a-f]+)"/.exec(page.body)[1];
});
after(() => server.close());

test("route: Run research needs POST, the same origin and the CSRF token, and runs the fixed command", async () => {
  const cases = [
    [{ ok: true, by: "director", model: "opus", status: "running" }, "research-started", /The research started/],
    [{ ok: false, code: "running", error: "x" }, "research-running", /already running/],
    [{ ok: false, code: "daily-cap", error: "x" }, "research-daily-cap", /10 times/],
    [{ ok: false, code: "stopped-by-director", error: "x" }, "research-stopped-by-director", /you stopped the last run, and only you start it again/],
    [{ ok: false, code: "stalled-twice", error: "x" }, "research-stalled-twice", /its last two runs stalled/],
    [{ ok: false, code: "not-logged-in", error: "x" }, "research-login", /studio product research login/],
    [{ ok: false, code: "mcp-missing", error: "x" }, "research-mcp", /studio update/],
    [{ ok: false, code: "brief-uncommitted", error: "x" }, "research-brief", /brief is not committed/],
    [{ ok: false, code: "agent", error: "<script>" }, "research-failed", /did not start\. Run studio product research/],
  ];
  for (const [out, done, text] of cases) {
    writeFileSync(join(dir, "research.json"), JSON.stringify(out));
    const r = await request("/products/research/start", { method: "POST", headers: origin(), body: `csrf=${csrf}&name=pantry` });
    assert.equal(r.status, 303, done);
    assert.equal(r.headers.location, `/products?done=${done}#research-pantry`);
    assert.deepEqual(calls().at(-1), ["product", "research", "pantry", "--json"]);
    const page = await request(r.headers.location.replace(/#.*$/, ""));
    assert.match(page.body, text, done);
    assert.ok(!page.body.includes("<script>"));
  }
  const n = calls().length;
  assert.equal((await request("/products/research/start")).status, 405);
  assert.equal((await request("/products/research/start", { method: "POST", headers: origin(), body: "csrf=wrong&name=pantry" })).status, 403);
  assert.equal((await request("/products/research/start", { method: "POST", headers: { Origin: "https://evil.example", "Sec-Fetch-Site": "cross-site" }, body: `csrf=${csrf}&name=pantry` })).status, 403);
  for (const name of ["Pantry", "../x", "a--b", "pantry%20--repo%20x", ""]) {
    assert.equal((await request("/products/research/start", { method: "POST", headers: origin(), body: `csrf=${csrf}&name=${name}` })).status, 400, name);
  }
  assert.equal(calls().length, n, "nothing ran for a refused request");
});

test("route: the research view needs a session, renders escaped, refuses a bad name", async () => {
  assert.equal((await request("/products/research?name=pantry", { headers: { Cookie: undefined } })).status, 401);
  writeStatus(st, "pantry", { state: "done", finishedAt: "2026-12-30T10:00:00Z", recommendation: "go" });
  writePrivate(join(st, "research", "products", "pantry", "validation.md"), `# pantry: validation research\n\n## Sources\nPricing — https://shop.example.com/pricing ${HOSTILE}\n`);
  const r = await request("/products/research?name=pantry");
  assert.equal(r.status, 200);
  assert.equal(r.headers["content-security-policy"], "default-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
  assert.match(r.body, /rel="noopener noreferrer nofollow"/);
  assert.match(r.body, /\(shop\.example\.com\)/);
  assert.ok(!r.body.includes(HOSTILE));
  assert.equal((await request("/products/research?name=..%2Fx")).status, 400);
  assert.equal((await request("/products/research", { method: "POST", headers: origin(), body: "" })).status, 405);
  assert.equal((await request("/products/research?name=pantry", { headers: { "Sec-Fetch-Site": "cross-site" } })).status, 403);
  const page = await request("/products");
  assert.match(page.body, /href="\/products\/research\?name=pantry">View research</);
});

test("stale: after a failed or running rerun, the stored document is marked as the previous research everywhere", async () => {
  const st2 = mkdtempSync(join(tmpdir(), "studio-rv-stale-"));
  writeStatus(st2, "pantry", { state: "failed", reason: "timeout", message: "took too long" });
  assert.equal(readResearch(st2, ["pantry"]).get("pantry").hasDocument, false);
  assert.doesNotMatch(researchBlock(P, readResearch(st2, ["pantry"]).get("pantry"), { csrf: "t" }), /View/);
  writePrivate(join(st2, "research", "products", "pantry", "validation.md"), "# pantry: validation research\n\n## Recommendation\ngo\n");
  const s = readResearch(st2, ["pantry"]).get("pantry");
  assert.equal(s.hasDocument, true);
  assert.match(researchBlock(P, s, { csrf: "t" }), />View the previous research<\/a> \(not from the latest run\)/);
  const page = researchView(st2, "pantry", {}).html;
  assert.match(page, /Not from the latest run[^]*The latest run failed \(took too long\)\. This is the previous research/);
  writeStatus(st2, "pantry", { state: "running", pid: process.pid, startedAt: "2026-12-30T10:00:00Z" });
  assert.match(researchView(st2, "pantry", {}).html, /A new research run is under way\. This is the previous research/);
  writeStatus(st2, "pantry", { state: "done", finishedAt: "2026-12-30T10:00:00Z" });
  assert.doesNotMatch(researchView(st2, "pantry", {}).html, /Not from the latest run/);
  const { show } = await import("../lib/research.js");
  assert.match(show("pantry", { env: { STUDIO_STATE_DIR: st2 } }), /^# pantry/);
  writeStatus(st2, "pantry", { state: "failed", message: "took too long" });
  assert.match(show("pantry", { env: { STUDIO_STATE_DIR: st2 } }), /^NOTE FROM THE HARNESS: this is the previous research, not from the latest run \(failed: took too long\)\.[^]*\n\n# pantry/);
});

test("research page: the document's short digest, as a Validation question names it", async () => {
  const { createHash } = await import("node:crypto");
  const doc = "# pantry: validation research\n\nText.\n";
  const html = researchPage("pantry", doc, { state: "done", finishedAt: "2026-12-30T10:00:00.000Z" }, {});
  const d = createHash("sha256").update(doc).digest("hex").slice(0, 7);
  assert.match(html, new RegExp(`Document digest <code class="studio-coverage__fp">${d}</code>, from the run that finished 2026-12-30 10:00 UTC\\. A Validation question names the same digest`));
  assert.match(researchPage("pantry", doc, { state: "failed", message: "x" }, {}), new RegExp(`Document digest <code class="studio-coverage__fp">${d}</code>\\. `), "no run date when the latest run did not write it");
});

test("Console: a long document with hundreds of sources renders whole; the privacy note states no volume limit", () => {
  const lines = ["# pantry: validation research", "", "## Sources", ""];
  for (let i = 0; i < 6000; i++) lines.push(`- Source ${i} — https://s${i}.example.com/pricing`);
  const html = renderDocument(lines.join("\n"));
  assert.equal((html.match(/<li>/g) ?? []).length, 6000, "past the old 4000-line view limit");
  assert.match(html, /s5999\.example\.com/);
  assert.match(PRIVACY, /no limit on searches, pages or time/);
  assert.match(PRIVACY, /no activity for 60 minutes/);
  assert.match(PRIVACY, /At most 10 runs a day/);
  assert.doesNotMatch(PRIVACY, /15 minutes|20 searches|30 pages/);
});

test("Console: while a run is running the stop command is shown to copy; a stopped run says so", () => {
  const p = { name: "pantry", location: "kickoff" };
  const running = { state: "running", startedAt: "2026-12-31T10:00:00.000Z" };
  const card = researchBlock(p, running, { cli: "studio" });
  assert.match(card, /studio product research stop pantry/);
  assert.match(card, /Stop it at a terminal/);
  assert.doesNotMatch(card, /<form[^>]*stop/i, "no new button: a command to copy");
  for (const s of [null, { state: "done", finishedAt: "2026-12-31T11:00:00.000Z", recommendation: "go" }, { state: "failed", message: "x" }]) {
    assert.doesNotMatch(researchBlock(p, s, {}), /research stop/, JSON.stringify(s));
  }
  const stopped = researchBlock(p, { state: "stopped", finishedAt: "2026-12-31T11:00:00.000Z", hasDocument: true }, {});
  assert.match(stopped, /stopped by you 2026-12-31 11:00 UTC; no document was written/);
  assert.match(stopped, /Research stopped/);
  assert.match(stopped, /View the previous research/);
  assert.match(stopped, /Run research again/);
  const page = researchPage("pantry", "# doc\n", running, {});
  assert.match(page, /studio product research stop pantry/);
  assert.match(researchPage("pantry", null, running, {}), /studio product research stop pantry/);
  assert.match(researchPage("pantry", "# doc\n", { state: "stopped" }, {}), /You stopped the latest run, so it wrote no document/);
  assert.doesNotMatch(researchPage("pantry", "# doc\n", { state: "done" }, {}), /research stop/);
});
