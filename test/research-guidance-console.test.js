// Studio Console: the Start research page (the Director's guidance for the next run), the guidance sent to the
// start command on stdin, the research page showing the guidance its run was given, and the kept earlier versions.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "../dashboard/server.js";
import { GUIDANCE_SENT, newResearchPage, researchPage } from "../dashboard/research-view.js";
import { draftStorageKey } from "../dashboard/console-client.js";
import { appendGuidance, archiveDocument } from "../lib/research-guidance.js";
import { writePrivate, writeStatus } from "../lib/research-state.js";

const MODEL = JSON.parse(readFileSync(new URL("../lifecycle/model.json", import.meta.url), "utf8"));
const P = { name: "pantry", location: "kickoff", branch: "product/pantry-kickoff", status: "ok", current: "Validation", stages: [{ stage: "Brief", state: "done" }, { stage: "Validation", state: "in progress" }], leftover: false };
// A document with the harness's header as buildDocument writes it (its fifth line names the run).
const docAt = (written, run, rec = "go") => `# pantry: validation research\n\n> UNTRUSTED RESEARCH. x\n>\n> Product pantry. Written ${written}. Model opus. Brief sha256 ${"b".repeat(64)}. Search calls 1, pages read 1. Recommendation: ${rec}. Run ${run}.\n> Direction: x.\n\n## Recommendation\n${rec}\n`;
const HOSTILE = '<script>alert("x")</script><img src=x onerror=alert(1)>';
const RUN = (i) => i.toString(16).padStart(16, "0");
const primaries = (html) => (html.match(/ob-button--primary/g) ?? []).length;

test("page: one primary button, the guidance field with its limit and draft key, what is sent, earlier notes escaped and newest first", () => {
  const notes = [{ runId: RUN(1), at: "2026-12-29T09:00:00.000Z", source: "cli", text: `Older ${HOSTILE}` }, { runId: RUN(2), at: "2026-12-30T10:00:00.000Z", source: "console", text: "Newer\nsecond line" }];
  const html = newResearchPage("pantry", { state: "done", finishedAt: "2026-12-30T11:00:00.000Z", recommendation: "go", guided: true }, notes, { csrf: "tok", cli: "studio" });
  assert.equal(primaries(html), 1, "one primary button: Start research");
  assert.match(html, /<h1>Run research again: <code>pantry<\/code><\/h1>/);
  assert.match(html, /<strong>Last run:<\/strong> done 2026-12-30 11:00 UTC, recommendation <strong>go<\/strong>[^]*\(with your guidance\)/);
  assert.match(html, /<form method="post" action="\/products\/research\/start" class="lc-research-form" data-draft="\/products\/research\/new:pantry" data-busy="Starting">/);
  assert.ok(draftStorageKey("/products/research/new:pantry"), "a draft key of the shape the browser module accepts");
  assert.match(html, /name="csrf" value="tok"/);
  assert.match(html, /<label class="ob-field__label" for="rg-text">Guidance for this run \(optional\)<\/label>\n<textarea class="ob-textarea" id="rg-text" name="guidance" rows="6" maxlength="4000"/);
  assert.match(html, /At most 4,000 characters\./);
  assert.match(html, /Sends searches about the market to Anthropic\.<\/p><details class="lc-more"><summary>What is sent<\/summary>/);
  assert.ok(html.includes(GUIDANCE_SENT.replace(/'/g, "&#39;")));
  assert.match(GUIDANCE_SENT, /sent to Claude together with the brief/);
  assert.match(html, />Start research<\/button>/);
  // Several earlier notes: one disclosure, newest first, every value escaped.
  assert.match(html, /<details class="lc-more lc-guidance-list"><summary>Your earlier guidance \(2 notes, newest first\)<\/summary>/);
  assert.ok(html.indexOf("Newer") < html.indexOf("Older"));
  assert.match(html, /Newer<br>second line/);
  assert.ok(!html.includes("<script>") && !html.includes("<img"));
  assert.match(html, /Older &lt;script&gt;/);
  assert.doesNotMatch(html, /<details[^>]* open/, "collapsed");
  // One note: shown directly, no disclosure.
  const one = newResearchPage("pantry", null, notes.slice(1), { csrf: "t" });
  assert.match(one, /<h1>Run research: <code>pantry<\/code><\/h1>/);
  assert.match(one, /<strong>Your earlier guidance<\/strong>[^]*Newer<br>second line/);
  assert.doesNotMatch(one, /lc-guidance-list"><summary>/);
  assert.match(one, /not run yet/);
  // While a run runs: no form, the stop command instead.
  const running = newResearchPage("pantry", { state: "running", startedAt: "2026-12-31T10:00:00.000Z" }, [], {});
  assert.doesNotMatch(running, /<form method="post"/);
  assert.match(running, /Research is running[^]*studio product research stop pantry/);
  assert.equal(primaries(running), 0);
  // A refused submit: the reason and the text back, the browser draft left alone.
  const refused = newResearchPage("pantry", null, [], { csrf: "t" }, { error: "the guidance is 4,001 characters", value: `x${HOSTILE}` });
  assert.match(refused, /data-draft-server/);
  assert.match(refused, /role="alert"[^]*the guidance is 4,001 characters/);
  assert.match(refused, />x&lt;script&gt;/);
});

test("research page: the guidance its run was given, collapsed when long; Run again with feedback; previous versions", () => {
  const doc = docAt("2026-12-31T10:00:00.000Z", "0000000000000002");
  const short = researchPage("pantry", doc, { state: "done", finishedAt: "2026-12-31T10:00:00.000Z" }, { cli: "studio" }, { guidance: { at: "2026-12-31T09:00:00.000Z", source: "console", text: `Focus ${HOSTILE}` }, versions: [{ id: "20261230T100000Z-0123abcd", at: "2026-12-30 10:00 UTC" }] });
  assert.match(short, /<section class="lc-guidance" aria-label="Your guidance for this run"><p class="small"><strong>Your guidance for this run<\/strong><\/p><div class="lc-guidance__text"><p>Focus &lt;script&gt;/);
  assert.ok(!short.includes("<script>"));
  assert.match(short, /<a class="ob-button ob-button--primary" href="\/products\/research\/new\?name=pantry">Run again with feedback<\/a>/);
  assert.equal(primaries(short), 1);
  assert.ok(short.indexOf("Your guidance for this run") < short.indexOf("lc-research__doc"), "above the document");
  assert.match(short, /<summary>Previous versions \(1\)<\/summary>[^]*href="\/products\/research\?name=pantry&amp;version=20261230T100000Z-0123abcd">Written 2026-12-30 10:00 UTC</);
  const long = researchPage("pantry", doc, { state: "done" }, {}, { guidance: { at: "2026-12-31T09:00:00.000Z", source: "cli", text: "y ".repeat(300) } });
  assert.match(long, /<details class="lc-more lc-guidance"><summary>Your guidance for this run<\/summary>/);
  const running = researchPage("pantry", doc, { state: "running", startedAt: "2026-12-31T11:00:00.000Z" }, {});
  assert.doesNotMatch(running, /Run again with feedback/, "not while a run runs");
  // Standalone links (the only content of their line) are plain; links inside sentences keep the underline.
  assert.match(short, /<li><a class="ob-link ob-link--plain" href="\/products\/research\?name=pantry&amp;version=/);
  assert.match(short, /<p><a class="ob-link ob-link--plain" href="\/products#research-pantry">Back to Products<\/a><\/p>/);
  assert.doesNotMatch(short, /<a class="ob-link" href="\/products/);
  const old = researchPage("pantry", doc, { state: "done" }, {}, { version: "20261230T100000Z-0123abcd" });
  assert.match(old, /<p><a class="ob-link ob-link--plain" href="\/products\/research\?name=pantry">Read the current research<\/a><\/p>/);
  assert.match(old, /An earlier version/);
  assert.doesNotMatch(old, /Run again with feedback|Document digest/);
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
// Only research commands count: the Console may refresh the product list in the background at any time.
const researchCalls = () => calls().filter((c) => c.args[0] === "product" && c.args[1] === "research").length;
const form = (o) => new URLSearchParams(o).toString();

before(async () => {
  dir = mkdtempSync(join(tmpdir(), "studio-rgc-"));
  st = join(dir, "state");
  mkdirSync(st, { mode: 0o700 });
  writeFileSync(join(dir, "model.json"), JSON.stringify(MODEL));
  writeFileSync(join(dir, "calls.log"), "");
  writeFileSync(join(dir, "research.json"), JSON.stringify({ ok: true, by: "director", model: "opus", status: "running", guided: true }));
  const stub = join(dir, "studio");
  // The stub records its arguments and what came on stdin (the guidance), never through a shell.
  writeFileSync(stub, `#!/usr/bin/env node
const fs = require("node:fs");
const a = process.argv.slice(2);
const d = ${JSON.stringify(dir)};
let input = "";
process.stdin.on("data", (c) => (input += c));
process.stdin.on("end", () => {
  fs.appendFileSync(d + "/calls.log", JSON.stringify({ args: a, input }) + "\\n");
  if (a[0] === "product" && a[1] === "list") { process.stdout.write(JSON.stringify({ ok: true, repo: "acme/platform", products: [${JSON.stringify(P)}] })); process.exit(0); }
  if (a[0] === "product" && a[1] === "sessions") { process.stdout.write(JSON.stringify({ ok: true, sessions: [] })); process.exit(0); }
  if (a[0] === "product" && a[1] === "research") { const t = fs.readFileSync(d + "/research.json", "utf8"); process.stdout.write(t); process.exit(t.includes('"ok":true') ? 0 : 1); }
  process.exit(9);
});
process.stdin.resume();
`);
  chmodSync(stub, 0o755);
  server = createServer({ studioBin: stub, studioCommand: () => "studio", lifecycleFile: join(dir, "model.json"), harnessStatus: async () => null, stateDir: st });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  port = server.address().port;
  const r = await request(`/?k=${server.launchKey}`, { headers: { Cookie: undefined } });
  cookie = r.headers["set-cookie"][0].split(";")[0];
  const page = await request("/products/research/new?name=pantry");
  csrf = /name="csrf" value="([0-9a-f]+)"/.exec(page.body)[1];
});
after(() => server.close());

test("route: the Start research page needs a session and the same site, refuses a bad name, is read-only", async () => {
  appendGuidance(st, "pantry", { runId: RUN(1), at: "2026-12-30T10:00:00.000Z", source: "cli", text: `Earlier ${HOSTILE}` });
  const n = researchCalls();
  const r = await request("/products/research/new?name=pantry");
  assert.equal(r.status, 200);
  assert.equal(r.headers["content-security-policy"], "default-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
  assert.match(r.body, /Earlier &lt;script&gt;/);
  assert.ok(!r.body.includes(HOSTILE));
  assert.equal(researchCalls(), n, "the page runs no research command");
  assert.equal((await request("/products/research/new?name=pantry", { headers: { Cookie: undefined } })).status, 401);
  assert.equal((await request("/products/research/new?name=pantry", { headers: { "Sec-Fetch-Site": "cross-site" } })).status, 403);
  for (const bad of ["..%2Fx", "a--b", "Pantry", ""]) assert.equal((await request(`/products/research/new?name=${bad}`)).status, 400, bad);
  assert.equal((await request("/products/research/new?name=pantry", { method: "POST", headers: origin(), body: "" })).status, 405);
  // A product named like a research subcommand: refused with the reason, nothing run.
  assert.equal((await request("/products/research/new?name=notes")).status, 409);
  assert.equal((await request("/products/research/start", { method: "POST", headers: origin(), body: form({ csrf, name: "notes" }) })).status, 409);
  assert.equal(researchCalls(), n);
  // The card's Run research goes to it.
  const products = await request("/products");
  assert.match(products.body, /href="\/products\/research\/new\?name=pantry">Run research/);
});

test("route: Start research sends the guidance on stdin, never in an argument or the address; CSRF and same origin required", async () => {
  const text = `Look at dental practices.\r\nAssume 108 EUR a month. ${HOSTILE}`;
  const r = await request("/products/research/start", { method: "POST", headers: origin(), body: form({ csrf, name: "pantry", guidance: text }) });
  assert.equal(r.status, 303);
  assert.equal(r.headers.location, "/products?done=research-started&product=pantry#product-pantry");
  const c = calls().at(-1);
  assert.deepEqual(c.args, ["product", "research", "pantry", "--json", "--note-file", "-", "--source", "console"]);
  assert.equal(c.input, `Look at dental practices.\nAssume 108 EUR a month. ${HOSTILE}`);
  assert.ok(!r.headers.location.includes("dental"));
  // The card after the start clears that product's draft in this browser, and no other.
  const page = await request(r.headers.location.replace(/#.*$/, ""));
  assert.match(page.body, /<span data-draft-clear="\/products\/research\/new:pantry" hidden><\/span>/);
  assert.ok(!page.body.includes("dental"));
  assert.doesNotMatch((await request("/products?done=research-started&product=..%2Fx")).body, /data-draft-clear="\/products\/research/);
  assert.doesNotMatch((await request("/products?done=research-failed&product=pantry")).body, /data-draft-clear="\/products\/research/);
  // No guidance: the command as before.
  await request("/products/research/start", { method: "POST", headers: origin(), body: form({ csrf, name: "pantry", guidance: "  \r\n " }) });
  assert.deepEqual(calls().at(-1).args, ["product", "research", "pantry", "--json"]);
  assert.equal(calls().at(-1).input, "");
  // Refused requests run nothing.
  const n = researchCalls();
  assert.equal((await request("/products/research/start", { method: "POST", headers: origin(), body: form({ csrf: "wrong", name: "pantry", guidance: "x" }) })).status, 403);
  assert.equal((await request("/products/research/start", { method: "POST", headers: { Origin: "https://evil.example", "Sec-Fetch-Site": "cross-site" }, body: form({ csrf, name: "pantry", guidance: "x" }) })).status, 403);
  assert.equal((await request("/products/research/start", { method: "POST", headers: origin(), body: form({ name: "pantry", guidance: "x" }) })).status, 403);
  // Too long: the page again, with the reason and the text, nothing run.
  const long = await request("/products/research/start", { method: "POST", headers: origin(), body: form({ csrf, name: "pantry", guidance: `${"z".repeat(4001)}${HOSTILE}` }) });
  assert.equal(long.status, 400);
  assert.match(long.body, /role="alert"[^]*at most 4,000 are allowed/);
  assert.match(long.body, /data-draft-server/);
  assert.ok(!long.body.includes(HOSTILE));
  assert.match(long.body, /z{4001}&lt;script&gt;/);
  // A body past the form limit is refused as too large.
  assert.equal((await request("/products/research/start", { method: "POST", headers: origin(), body: form({ csrf, name: "pantry", guidance: "é".repeat(20_000) }) })).status, 413);
  // The browser's maxlength and the server count the same units (UTF-16): 2,001 emoji are 4,002 of them, refused
  // here exactly as the textarea would stop them.
  assert.match((await request("/products/research/new?name=pantry")).body, /name="guidance" rows="6" maxlength="4000"/);
  const emoji = await request("/products/research/start", { method: "POST", headers: origin(), body: form({ csrf, name: "pantry", guidance: "😀".repeat(2001) }) });
  assert.equal(emoji.status, 400);
  assert.match(emoji.body, /4,002 characters; at most 4,000/);
  assert.equal(researchCalls(), n);
  // The command's own refusal of the guidance: a fixed error toast.
  writeFileSync(join(dir, "research.json"), JSON.stringify({ ok: false, code: "guidance-too-long", error: "x" }));
  const refused = await request("/products/research/start", { method: "POST", headers: origin(), body: form({ csrf, name: "pantry", guidance: "ok" }) });
  assert.equal(refused.headers.location, "/products?done=research-guidance#product-pantry");
  assert.match((await request("/products?done=research-guidance")).body, /the guidance was not accepted/);
  writeFileSync(join(dir, "research.json"), JSON.stringify({ ok: true, by: "director", model: "opus", status: "running", guided: true }));
});

test("route: the research page shows its run's guidance and the kept versions; an unknown version is 404", async () => {
  const old = docAt("2026-12-29T10:00:00.000Z", "0000000000000001", "no-go");
  archiveDocument(st, "pantry", old);
  appendGuidance(st, "pantry", { runId: RUN(2), at: "2026-12-31T09:00:00.000Z", source: "console", text: `This run: ${HOSTILE}` });
  writeStatus(st, "pantry", { state: "done", runId: RUN(2), guided: true, finishedAt: "2026-12-31T10:00:00.000Z", recommendation: "go", fetches: 1 });
  writePrivate(join(st, "research", "products", "pantry", "validation.md"), docAt("2026-12-31T10:00:00.000Z", "0000000000000002"));
  const r = await request("/products/research?name=pantry");
  assert.equal(r.status, 200);
  assert.match(r.body, /Your guidance for this run[^]*This run: &lt;script&gt;/);
  assert.ok(!r.body.includes(HOSTILE));
  assert.match(r.body, /Run again with feedback/);
  const id = archiveDocument(st, "pantry", old);
  assert.match(id, /^20261229T100000Z-[0-9a-f]{8}$/);
  assert.match(r.body, new RegExp(`Previous versions \\(1\\)[^]*version=${id}`));
  const v = await request(`/products/research?name=pantry&version=${id}`);
  assert.equal(v.status, 200);
  assert.match(v.body, /An earlier version/);
  assert.match(v.body, /Earlier &lt;script&gt;|no-go/);
  assert.equal((await request("/products/research?name=pantry&version=20200101T000000Z-00000000")).status, 404);
  assert.equal((await request("/products/research?name=pantry&version=20261229T100000Z")).status, 404, "the old id shape is not a version");
  assert.equal((await request("/products/research?name=pantry&version=..%2Fvalidation")).status, 404);
});
