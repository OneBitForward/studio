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
const rb = (...a) => { const r = researchBlock(...a); return r.line + r.view + r.viewNote + r.controls; };
const HOSTILE = '<script>alert("x")</script>';

// The card's research part as one string (its status line and its controls).
const blk = (...a) => {
  const b = researchBlock(...a);
  return `${b.line}${b.view}${b.viewNote}${b.controls}${b.stop}`;
};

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
  // The state line and the controls (which the card puts under More) together.
  const parts = researchBlock(P, null, ctx);
  assert.doesNotMatch(parts.line, /<form|DuckDuckGo/, "the line is only the state");
  assert.match(parts.controls, /<a class="ob-button ob-button--secondary" href="\/products\/research\/new\?name=pantry">Run research<\/a>[^]*Sends searches about the market to Anthropic[^]*Anthropic&#39;s web search[^]*Or at a terminal/);
  assert.deepEqual(researchBlock(P, undefined, ctx), { line: "", controls: "", button: "", note: "", command: "", stop: "", view: "", viewNote: "" }, "no state folder: no block");
  const none = rb(P, null, ctx);
  assert.match(none, /<p class="small lc-research-line" id="research-pantry"><strong>Validation: market research<\/strong><br> not run yet/);
  assert.match(none, /href="\/products\/research\/new\?name=pantry">Run research</, "Run research leads to the Start research page (guidance first)");
  assert.doesNotMatch(none, /<form/, "the card itself starts nothing");
  assert.ok(none.includes(PRIVACY.replace(/'/g, "&#39;")));
  assert.match(PRIVACY, /Anthropic's web search/);
  assert.doesNotMatch(PRIVACY, /DuckDuckGo/);
  assert.match(PRIVACY, /cannot recognise every name/, "no promise the harness cannot keep");
  assert.doesNotMatch(PRIVACY, /No names/);
  assert.match(none, /studio product research pantry/);
  const running = rb(P, { state: "running", startedAt: "2026-12-30T10:00:00.000Z" }, ctx);
  assert.match(running, /running since 2026-12-30 10:00 UTC/);
  assert.doesNotMatch(running, /research\/new/, "no second start while one runs");
  const done = rb(P, { state: "done", finishedAt: "2026-12-30T10:20:00.000Z", recommendation: "no-go" }, ctx);
  assert.match(done, /recommendation <strong>no-go<\/strong>/);
  assert.match(done, /href="\/products\/research\?name=pantry">View research</);
  assert.match(done, /<a class="ob-button ob-button--primary" href/, "View research is the prominent button");
  assert.doesNotMatch(researchBlock(P, { state: "done", finishedAt: "2026-12-30T10:20:00.000Z" }, ctx).line, /View research|ob-link/, "not inline in the status line");
  assert.match(done, />Run research again</);
  assert.doesNotMatch(rb(P, { state: "done", recommendation: "<b>go</b>" }, ctx), /<b>|recommendation/);
  assert.match(rb(P, { state: "failed", message: HOSTILE }, ctx), /failed: &lt;script&gt;/);
  assert.doesNotMatch(rb({ ...P, location: "main" }, null, ctx), /research\/new/, "a product in the main checkout has no kickoff branch to research");
  // On the Products page, through ctx.research; waiting text for the Validation states.
  const page = productsPage(MODEL, readProducts({ code: 0, stdout: JSON.stringify({ ok: true, repo: "acme/platform", products: [P] }), timedOut: false }), { cli: "studio", csrf: "t", research: new Map([["pantry", null]]) }, new Map([["pantry", "running"]]));
  assert.match(page, /id="research-pantry"/);
  assert.match(page, /The Market Analyst is researching the market, or the Product Lead is summarising it/);
  // The Director's own Run research is a visible secondary button with one short privacy line; the full text and
  // the terminal command are behind More info and the card's disclosure.
  assert.match(page, /lc-actions"><div class="lc-research"><a class="ob-button ob-button--secondary" href="\/products\/research\/new\?name=pantry">Run research<\/a><p class="muted small">Sends searches about the market to Anthropic\.<\/p><details class="lc-more"><summary>What is sent<\/summary>[^]*Anthropic&#39;s web search/);
  assert.match(page, /<summary>(?:More|Terminal commands)<\/summary>[^]*studio product research pantry/);
  assert.doesNotMatch(page, /<details class="lc-more" open/);
  assert.doesNotMatch(page, /ob-button--primary[^"]*">Run research/);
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
  const start = await request("/products/research/new?name=pantry");
  csrf = /action="\/products\/research\/start"[^]*?name="csrf" value="([0-9a-f]+)"/.exec(start.body)[1];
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
    assert.equal(r.headers.location, `/products?done=${done}${done === "research-started" ? "&product=pantry" : ""}#product-pantry`);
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
  assert.doesNotMatch(rb(P, readResearch(st2, ["pantry"]).get("pantry"), { csrf: "t" }), /View/);
  writePrivate(join(st2, "research", "products", "pantry", "validation.md"), "# pantry: validation research\n\n## Recommendation\ngo\n");
  const s = readResearch(st2, ["pantry"]).get("pantry");
  assert.equal(s.hasDocument, true);
  assert.match(rb(P, s, { csrf: "t" }), />View the previous research<\/a><p class="muted small">\(not from the latest run\)<\/p>/);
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
  const html = renderDocument(lines.join("\n"), { max: Infinity });
  assert.equal((html.match(/<li>/g) ?? []).length, 6000, "past the old 4000-line view limit (the research page renders whole)");
  assert.match(html, /s5999\.example\.com/);
  assert.match(PRIVACY, /no limit on search calls \(Anthropic's web search may run up to 8 searches for one\), pages or time/);
  assert.match(PRIVACY, /no activity for 60 minutes/);
  assert.match(PRIVACY, /At most 10 runs a day/);
  assert.doesNotMatch(PRIVACY, /15 minutes|20 searches|30 pages/);
});

test("Console: while a run is running the stop command is shown to copy; a stopped run says so", () => {
  const p = { name: "pantry", location: "kickoff" };
  const running = { state: "running", startedAt: "2026-12-31T10:00:00.000Z" };
  const card = blk(p, running, { cli: "studio" });
  assert.match(card, /studio product research stop pantry/);
  assert.match(card, /Stop it at a terminal/);
  assert.doesNotMatch(card, /<form[^>]*stop/i, "no new button: a command to copy");
  for (const s of [null, { state: "done", finishedAt: "2026-12-31T11:00:00.000Z", recommendation: "go" }, { state: "failed", message: "x" }]) {
    assert.doesNotMatch(blk(p, s, {}), /research stop/, JSON.stringify(s));
  }
  const stopped = blk(p, { state: "stopped", finishedAt: "2026-12-31T11:00:00.000Z", hasDocument: true }, {});
  assert.match(stopped, /stopped by you 2026-12-31 11:00 UTC; no document was written/);
  assert.match(stopped, /Research failed/, "a stopped run left no document: the badge says failed");
  assert.match(stopped, /View the previous research/);
  assert.match(stopped, /Run research again/);
  const page = researchPage("pantry", "# doc\n", running, {});
  assert.match(page, /studio product research stop pantry/);
  assert.match(researchPage("pantry", null, running, {}), /studio product research stop pantry/);
  assert.match(researchPage("pantry", "# doc\n", { state: "stopped" }, {}), /You stopped the latest run, so it wrote no document/);
  assert.doesNotMatch(researchPage("pantry", "# doc\n", { state: "done" }, {}), /research stop/);
});


test("researchBlock: the card shows the calls the hook refused, and a no-sources failure with its message", async () => {
  const { FAILURES } = await import("../lib/research.js");
  const P = { name: "pantry", location: "kickoff" };
  const failed = researchBlock(P, { state: "failed", reason: "no-sources", message: FAILURES["no-sources"], refused: { count: 2, reasons: ["the web search takes query and mode only (refused: <b>)", "only https addresses can be read"] } }).line;
  assert.match(failed, /failed: the Market Analyst read no pages/);
  assert.match(failed, /; 2 calls refused: the web search takes query and mode only \(refused: &lt;b&gt;\); only https addresses can be read/);
  assert.ok(!failed.includes("<b>"));
  const done = researchBlock(P, { state: "done", finishedAt: "2026-12-31T10:00:00Z", recommendation: "go", refused: { count: 1, reasons: [] } }).line;
  assert.match(done, /recommendation <strong>go<\/strong>; 1 call refused /);
  assert.doesNotMatch(researchBlock(P, { state: "done", finishedAt: "2026-12-31T10:00:00Z", recommendation: "go" }).line, /refused/);
});

test("Products card: a failed research run makes Run research again the one main action, out of More; the badge says failed", async () => {
  const { readStatus } = await import("../lib/research-state.js");
  const prod = { name: "pantry", location: "kickoff", branch: "product/pantry-kickoff", status: "ok", current: "Validation", stages: [{ stage: "Brief", state: "done" }, { stage: "Validation", state: "in progress" }], unverified: 0, leftover: false };
  const card = (research, sessions = new Map([["pantry", "running"]])) => productsPage(MODEL, readProducts({ code: 0, stdout: JSON.stringify({ ok: true, repo: "acme/platform", products: [prod] }), timedOut: false }), { cli: "studio", csrf: "t", research: new Map([["pantry", research]]) }, sessions);
  // The legacy record: done, but no page read (written before no-sources existed), read through readStatus.
  const st = mkdtempSync(join(tmpdir(), "studio-rv-legacy-"));
  writeStatus(st, "pantry", { state: "done", finishedAt: "2026-12-31T10:00:00.000Z", recommendation: "change direction", docSha: "a".repeat(64), searches: 0, searchesRun: 0, fetches: 0, runId: "r".repeat(16) });
  const legacy = readStatus(st, "pantry");
  assert.deepEqual([legacy.state, legacy.reason, legacy.recommendation, legacy.docSha, legacy.legacy], ["failed", "no-sources", undefined, undefined, true]);
  for (const r of [{ state: "failed", reason: "no-sources", message: "the Market Analyst read no pages" }, { state: "stopped", finishedAt: "2026-12-31T10:00:00.000Z" }, { state: "failed", reason: "stalled", message: "no activity" }, legacy]) {
    const page = card(r);
    const more = page.slice(page.search(/<details class="lc-more"><summary>(?:More|Terminal commands)<\/summary>/));
    const main = page.slice(0, page.search(/<details class="lc-more"><summary>(?:More|Terminal commands)<\/summary>/));
    assert.match(main, /<div class="lc-next"><div class="lc-research"><a class="ob-button ob-button--primary" href="\/products\/research\/new\?name=pantry">Run research again</, JSON.stringify(r));
    assert.doesNotMatch(more, /href="\/products\/research\/new\?name=pantry"/, "not also under More");
    assert.equal((page.match(/href="\/products\/research\/new\?name=pantry"/g) ?? []).length, 1, "once on the card");
    assert.match(main, /Research failed/);
    assert.doesNotMatch(main, /Research done|recommendation <strong>/);
    assert.match(main, /Next: run the market research again \(Validation\)\. The last run did not finish\./);
  }
  assert.match(card(legacy), /failed: the research read no sources/);
  // With no session running either, research still leads (not Start the Product Lead).
  assert.match(card(legacy, new Map()), /<div class="lc-next"><div class="lc-research">/);
  // A good run: Run research again stays a secondary action under More.
  const ok = card({ state: "done", finishedAt: "2026-12-31T10:00:00.000Z", recommendation: "go", fetches: 3 });
  assert.match(ok, /Research done/);
  assert.doesNotMatch(ok, /ob-button--primary" href="\/products\/research\/new[^"]*">Run research/);
  assert.match(ok.slice(0, ok.search(/<summary>(?:More|Terminal commands)<\/summary>/)), /lc-actions[^]*ob-button--secondary" href="\/products\/research\/new\?name=pantry">Run research again</);
  assert.doesNotMatch(ok.slice(ok.search(/<summary>(?:More|Terminal commands)<\/summary>/)), /href="\/products\/research\/new\?name=pantry"/);
  // View research: a button-styled link before Run research again, in the same row, and the prominent one.
  assert.match(ok, /lc-actions"><div class="lc-research"><div class="ob-cluster"><a class="ob-button ob-button--primary" href="\/products\/research\?name=pantry">View research<\/a><a class="ob-button ob-button--secondary" href="\/products\/research\/new\?name=pantry">Run research again</);
  assert.doesNotMatch(ok, /class="ob-link[^"]*" href="\/products\/research/);
  // When Run research again leads, the view link is secondary.
  const failedWithDoc = card({ state: "stopped", finishedAt: "2026-12-31T10:00:00.000Z", hasDocument: true });
  assert.match(failedWithDoc, /ob-button--secondary" href="\/products\/research\?name=pantry">View the previous research<\/a><p class="muted small">\(not from the latest run\)/);
  assert.match(failedWithDoc, /ob-button--primary" href="\/products\/research\/new\?name=pantry">Run research again</);
});

test("Products card: never more than one primary button, whatever the research and Product Lead state", async () => {
  const prod = { name: "pantry", location: "kickoff", branch: "product/pantry-kickoff", status: "ok", current: "Validation", stages: [{ stage: "Brief", state: "done" }, { stage: "Validation", state: "in progress" }], unverified: 0, leftover: false };
  const page = (research, sessions) => productsPage(MODEL, readProducts({ code: 0, stdout: JSON.stringify({ ok: true, repo: "acme/platform", products: [prod] }), timedOut: false }), { cli: "studio", csrf: "t", research: new Map([["pantry", research]]) }, sessions);
  const done = { state: "done", finishedAt: "2026-12-31T10:00:00.000Z", recommendation: "go", fetches: 3 };
  const stoppedDoc = { state: "stopped", finishedAt: "2026-12-31T10:00:00.000Z", hasDocument: true };
  const failedDoc = { state: "failed", reason: "timeout", message: "x", hasDocument: true };
  for (const [name, r, s] of [["done, no lead", done, new Map()], ["done, lead running", done, new Map([["pantry", "running"]])], ["stopped with document", stoppedDoc, new Map([["pantry", "running"]])], ["stopped with document, no lead", stoppedDoc, new Map()], ["failed with document", failedDoc, new Map()], ["never run", null, new Map()], ["never run, lead running", null, new Map([["pantry", "running"]])]]) {
    const html = page(r, s);
    // The whole product card: from its opening element to its own closing tag (alone on a line, unlike the stage items inside).
    const start = html.indexOf('<li class="ob-card ob-card__body lc-product" id="product-pantry"');
    const card = html.slice(start, html.indexOf("\n</li>", start));
    assert.ok(start >= 0 && card.includes("lc-actions") && card.includes("<summary>"), `${name}: the slice is the whole card`);
    assert.match(card, r ? /View (?:the previous )?research<\/a>/ : /Run research</, `${name}: the expected buttons are in the slice`);
    assert.ok((card.match(/ob-button--primary/g) ?? []).length <= 1, `${name}: at most one primary button`);
  }
  const html = page(done, new Map());
  assert.match(html, /ob-button--secondary" href="\/products\/research\?name=pantry">View research</, "another lead action: View research is secondary");
});

test("Products card: failed research while the Product Lead waits keeps one secondary Run research again outside More", async () => {
  const prod = { name: "pantry", location: "kickoff", branch: "product/pantry-kickoff", status: "ok", current: "Validation", stages: [{ stage: "Brief", state: "done" }, { stage: "Validation", state: "in progress" }], unverified: 0, leftover: false };
  const card = (research, state = "waiting for input", location = "kickoff") => productsPage(MODEL, readProducts({ code: 0, stdout: JSON.stringify({ ok: true, repo: "acme/platform", products: [{ ...prod, location }] }), timedOut: false }), { cli: "studio", csrf: "t", research: new Map([["pantry", research]]), leads: new Map([["pantry", { state, started: 1 }]]) }, new Map([["pantry", state]]));
  const count = (t) => (t.match(/href="\/products\/research\/new\?name=pantry"/g) ?? []).length;
  for (const r of [{ state: "failed", reason: "stalled", message: "no activity" }, { state: "stopped", finishedAt: "2026-12-31T10:00:00.000Z" }, { state: "done", finishedAt: "2026-12-31T10:00:00.000Z", fetches: 0 }]) {
    const page = card(r);
    const at = page.search(/<details class="lc-more"><summary>(?:More|Terminal commands)<\/summary>/);
    const main = page.slice(0, at);
    const more = page.slice(at);
    assert.match(main, /Next: attach to the Product Lead\. It is waiting for you\./);
    assert.equal(count(page), 1, "once on the card");
    assert.equal(count(main), 1, "outside More");
    assert.match(main, /Validation: market research[^]*<a class="ob-button ob-button--secondary" href="\/products\/research\/new\?name=pantry">Run research again</);
    assert.doesNotMatch(page, /ob-button--primary" href="\/products\/research\/new[^"]*">Run research/);
    const acts = /<div class="lc-actions">[^]*?<\/div>\n/.exec(main)?.[0] ?? main;
    assert.ok(main.indexOf("Sends searches") < main.indexOf('<div class="lc-stop">'), "Stop is after the research button and its privacy line, on its own line");
    assert.ok(main.indexOf("What is sent") < main.indexOf("lead/stop"), "What is sent stays with the research button");
    assert.equal((main.match(/<summary>More info<\/summary>/g) ?? []).length, 1, "no second disclosure called More info");
    assert.ok(acts);
    assert.match(more, /studio product research pantry/, "the terminal command stays in More");
    assert.match(main, /studio product attach pantry/, "the attach command stays the lead action");
  }
  // Running state of the research, done research, and a product outside kickoff: no button under the line.
  assert.equal(count(card({ state: "running", startedAt: "2026-12-31T10:00:00.000Z" })), 0);
  const ok = card({ state: "done", finishedAt: "2026-12-31T10:00:00.000Z", recommendation: "go", fetches: 3 });
  // Completed research: the button is a visible secondary one, outside the card's last disclosure (More or Terminal commands).
  const last = ok.search(/<details class="lc-more"><summary>(?:More|Terminal commands)<\/summary>/);
  assert.ok(last > 0, "the card's final disclosure exists");
  assert.equal(count(ok.slice(0, last)), 1, "the button is on the card, once");
  assert.equal(count(ok.slice(last)), 0, "and not inside the final disclosure");
  assert.match(ok.slice(0, last), /ob-button--secondary" href="\/products\/research\/new\?name=pantry">Run research again</);
  assert.equal(count(card({ state: "failed", reason: "stalled", message: "x" }, "waiting for input", "main")), 0);
});

test("the legacy done record with no page read: status, show and the Validation approval treat it as failed", async () => {
  const R = await import("../lib/research.js");
  const S = await import("../lib/research-state.js");
  const st = mkdtempSync(join(tmpdir(), "studio-rv-legacy2-"));
  S.writeStatus(st, "pantry", { state: "done", finishedAt: "2026-12-30T10:00:00.000Z", recommendation: "go", docSha: "a".repeat(64), searches: 0, fetches: 0, runId: "r".repeat(16), briefSha: "b".repeat(64) });
  writePrivate(join(st, "research", "products", "pantry", "validation.md"), "# old\n");
  const s = R.status("pantry", { env: { STUDIO_STATE_DIR: st } });
  assert.match(s.line, /^failed: the research read no sources/);
  assert.doesNotMatch(s.line, /done|recommendation/);
  const b = S.researchProvenance.bind({ stateDir: st, name: "pantry", cov: { state: [{ path: "research/products/pantry/validation.md", sha256: "a".repeat(64) }] }, now: new Date(), committed: () => null });
  assert.deepEqual([b.ok, b.code], [false, "research-not-done"]);
  assert.match(b.message, /not done \(no-sources\)/);
  const page = researchPage("pantry", "# old\n", S.readStatus(st, "pantry"), {});
  assert.match(page, /Not from the latest run/);
  // A done record that read pages is unchanged.
  S.writeStatus(st, "pantry", { state: "done", recommendation: "go", fetches: 2 });
  assert.equal(S.readStatus(st, "pantry").state, "done");
});

test("Products card in stage 1 Brief: no research button, note, disclosure or line; an existing result and View research stay", () => {
  const brief = { ...P, current: "Brief", stages: [{ stage: "Brief", state: "in progress" }, { stage: "Validation", state: "not started" }] };
  const ctx = { cli: "studio", csrf: "t" };
  const card = (research, p = brief) => {
    const html = productsPage(MODEL, readProducts({ code: 0, stdout: JSON.stringify({ ok: true, repo: "acme/platform", products: [p] }), timedOut: false }), { ...ctx, research: new Map([["pantry", research]]) }, new Map());
    const start = html.indexOf('<li class="ob-card ob-card__body lc-product" id="product-pantry"');
    return html.slice(start, html.indexOf("\n</li>", start));
  };
  const never = card(null);
  assert.doesNotMatch(never, /Run research|Sends searches|What is sent|Market research|market research|research\/new|Usually run after/);
  assert.equal((never.match(/ob-button--primary/g) ?? []).length, 1, "exactly one primary button: Start the Product Lead");
  assert.match(never, />Start the Product Lead</);
  assert.match(never, /studio product research pantry/, "the terminal command stays");
  // Research that exists already (run earlier or from the terminal): the result and View research, no run button.
  const had = card({ state: "done", finishedAt: "2026-12-31T10:00:00.000Z", recommendation: "go", fetches: 3 });
  assert.match(had, /Validation: market research<\/strong><br> done 2026-12-31 10:00 UTC, recommendation <strong>go<\/strong>/);
  assert.match(had, /href="\/products\/research\?name=pantry">View research</);
  assert.doesNotMatch(had, /research\/new|Run research|Sends searches|What is sent/);
  assert.equal((had.match(/ob-button--primary/g) ?? []).length, 1, "Start stays the one primary; View research is secondary");
  // Stage 2 Validation, never run: research is the next step, labelled Validation, with the one primary button.
  const validation = card(null, { ...brief, current: "Validation", stages: [{ stage: "Brief", state: "done" }, { stage: "Validation", state: "in progress" }] });
  assert.match(validation, /Next: run the market research\. It is the first step of Validation\.[^]*<a class="ob-button ob-button--primary" href="\/products\/research\/new\?name=pantry">Run research<\/a>/);
  assert.match(validation, /Validation: market research<\/strong><br> not run yet/);
  assert.equal((validation.match(/ob-button--primary/g) ?? []).length, 1);
  assert.match(validation, /What is sent/);
  // Research done in Validation, a question waiting: one primary (the question), research secondary.
  const done = card({ state: "done", finishedAt: "2026-12-31T10:00:00.000Z", recommendation: "go", fetches: 3 }, { ...brief, current: "Validation", stages: [{ stage: "Brief", state: "done" }, { stage: "Validation", state: "waiting for Director" }], approvals: { validation: { state: "not-approved", open: [{ ref: "Q-7", drifted: false }] } } });
  assert.match(done, /Next: read the research and answer go, no-go or change direction on the Questions page\./);
  assert.equal((done.match(/ob-button--primary/g) ?? []).length, 1);
  assert.match(done, /ob-button--primary" href="\/questions#q-Q-7-h">Answer Q-7</);
  assert.match(done, /ob-button--secondary" href="\/products\/research\?name=pantry">View research</);
});

test("Products card in stage 1 Brief with failed or stopped research: the line is the Product Lead's state and one primary button exists", () => {
  const brief = { ...P, current: "Brief", stages: [{ stage: "Brief", state: "in progress" }, { stage: "Validation", state: "not started" }] };
  const card = (research, sessions) => {
    const html = productsPage(MODEL, readProducts({ code: 0, stdout: JSON.stringify({ ok: true, repo: "acme/platform", products: [brief] }), timedOut: false }), { cli: "studio", csrf: "t", research: new Map([["pantry", research]]), leads: sessions }, sessions ? new Map([["pantry", "running"]]) : new Map());
    const start = html.indexOf('<li class="ob-card ob-card__body lc-product" id="product-pantry"');
    return html.slice(start, html.indexOf("\n</li>", start));
  };
  for (const r of [{ state: "failed", reason: "stalled", message: "no activity" }, { state: "stopped", finishedAt: "2026-12-31T10:00:00.000Z" }]) {
    const idle = card(r);
    assert.match(idle, /Next: start the Product Lead\. It reviews your brief with you\./);
    assert.doesNotMatch(idle, /run the market research|research\/new|Run research/);
    assert.equal((idle.match(/ob-button--primary/g) ?? []).length, 1);
    assert.match(idle, /ob-button--primary">Start the Product Lead</);
    assert.match(idle, /Research failed/, "the failed result is still shown as information");
  }
});
