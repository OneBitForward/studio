// A product's documents for the Director: lib/product-docs.js (fixed files only, no symbolic links, size cap,
// UTF-8), the Console's read-only view and its route (a stub studio; never the real command or state), the card's
// links and "Read the brief" on open questions.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DOC_MAX, docsPresent, readDoc } from "../lib/product-docs.js";
import { docHref, docsRequest, productDocsPage, readDocsResult } from "../dashboard/product-docs-view.js";
import { productsPage, readProducts } from "../dashboard/lifecycle-page.js";
import { questionsPage } from "../dashboard/pages.js";
import { createServer } from "../dashboard/server.js";

const MODEL = JSON.parse(readFileSync(new URL("../lifecycle/model.json", import.meta.url), "utf8"));
const HOSTILE = '<script>alert("x")</script><img src="https://evil.example/x.png">';
const dir = mkdtempSync(join(tmpdir(), "studio-product-docs-"));
after(() => rmSync(dir, { recursive: true, force: true }));

function product(root, name, files) {
  const d = join(root, "docs", "products", name);
  mkdirSync(d, { recursive: true });
  for (const [f, t] of Object.entries(files)) writeFileSync(join(d, f), t);
  return d;
}

test("lib: only the fixed files, regular and UTF-8, at most 256 KiB; symbolic links refused, also a linked folder", () => {
  const root = join(dir, "repo");
  const d = product(root, "pantry", { "brief.md": "# Brief\n\nA pantry tracker.\n", "STATUS.md": "x", "notes.md": "not a product document" });
  assert.deepEqual(docsPresent(root, "pantry"), ["brief", "status"]);
  assert.deepEqual(readDoc(root, "pantry", "brief"), { id: "brief", file: "docs/products/pantry/brief.md", label: "Brief", text: "# Brief\n\nA pantry tracker.\n" });
  assert.equal(readDoc(root, "pantry", "spec").problem, "missing");
  assert.throws(() => readDoc(root, "pantry", "../../etc/passwd"), /unknown document/);
  writeFileSync(join(dir, "secret.txt"), "secret");
  symlinkSync(join(dir, "secret.txt"), join(d, "spec.md"));
  assert.equal(readDoc(root, "pantry", "spec").problem, "not-a-file", "a symbolic link is never followed");
  assert.ok(!docsPresent(root, "pantry").includes("spec"));
  writeFileSync(join(d, "architecture.md"), "x".repeat(DOC_MAX + 1));
  assert.equal(readDoc(root, "pantry", "architecture").problem, "too-large");
  writeFileSync(join(d, "launch.md"), Buffer.from([0xff, 0xfe, 0x00]));
  assert.equal(readDoc(root, "pantry", "launch").problem, "not-utf8");
  // A products folder reached through a symbolic link: nothing is read.
  const other = join(dir, "other");
  product(other, "meals", { "brief.md": "elsewhere" });
  mkdirSync(join(root, "docs", "products-real"), { recursive: true });
  symlinkSync(join(other, "docs", "products", "meals"), join(root, "docs", "products", "meals"));
  assert.equal(readDoc(root, "meals", "brief").problem, "unsafe-folder");
  assert.deepEqual(docsPresent(root, "meals"), []);
});

test("view: the text escaped (no HTML, no remote image), links to the other documents, a problem said plainly", () => {
  const ok = readDocsResult({ code: 0, stdout: JSON.stringify({ ok: true, name: "pantry", location: "kickoff", present: ["brief", "spec", "evil"], doc: { id: "brief", text: `# Brief\n\n## Assumptions\n- ${HOSTILE}\n- see https://example.com/a` } }) });
  assert.deepEqual(ok.present, ["brief", "spec"]);
  const html = productDocsPage("pantry", "brief", ok, { cli: "studio" });
  assert.ok(!html.includes("<script>alert") && !html.includes('<img src="https://evil'), "never raw");
  assert.match(html, /&lt;img src=&quot;/, "the tag is shown as text");
  assert.doesNotMatch(html, /<img/);
  assert.match(html, /<h3>Assumptions<\/h3>/);
  assert.match(html, /<a class="ob-link" href="https:\/\/example\.com\/a" rel="noopener noreferrer nofollow" target="_blank">https:\/\/example\.com\/a<\/a> <span class="muted small">\(example\.com\)<\/span>/);
  assert.match(html, /<nav class="lc-doc-nav" aria-label="Documents of pantry"><ul class="lc-doc-links"><li><a class="ob-link" href="\/products\/docs\?name=pantry" aria-current="page"><strong>Brief<\/strong><\/a><\/li><li><a class="ob-link" href="\/products\/docs\?name=pantry&amp;doc=spec">Spec<\/a><\/li><\/ul><\/nav>/);
  assert.match(html, /From its kickoff working copy, as it is now \(it may not be committed yet\)\. Written by agents/);
  assert.match(html, /data-ob-copy-source>studio product docs pantry brief<\/code>/);
  assert.match(html, /<a class="ob-link" href="\/products#product-pantry">Back to Products<\/a>/);
  const missing = productDocsPage("pantry", "spec", readDocsResult({ code: 1, stdout: JSON.stringify({ ok: true, location: "main", present: ["brief"], doc: { id: "spec", problem: "missing" } }) }), {});
  assert.match(missing, /This document does not exist yet\./);
  const refused = productDocsPage("pantry", "brief", readDocsResult({ code: 1, stdout: JSON.stringify({ ok: false, message: HOSTILE }) }), {});
  assert.ok(!refused.includes("<script>alert"));
  assert.match(refused, /The document could not be read/);
  for (const bad of [null, { timedOut: true }, { stdout: "x" }, { stdout: '{"ok":true,"doc":{"id":"x"}}' }]) assert.equal(readDocsResult(bad).ok, false);
  const req = (q) => docsRequest(new URL(`http://h/products/docs?${q}`));
  assert.deepEqual(req("name=pantry"), { name: "pantry", id: "brief" });
  assert.deepEqual(req("name=pantry&doc=status"), { name: "pantry", id: "status" });
  for (const q of ["name=../x", "name=a--b", "name=pantry&doc=notes", "doc=brief", "name=Pantry"]) assert.equal(req(q), null, q);
  assert.equal(docHref("pantry", "spec"), "/products/docs?name=pantry&doc=spec");
});

test("card: compact links to the documents that exist; questions of a known product link to its brief", () => {
  const list = { code: 0, stdout: JSON.stringify({ ok: true, repo: "acme/platform", products: [{ name: "pantry", location: "kickoff", branch: "product/pantry-kickoff", status: "ok", current: "Brief", stages: [{ stage: "Brief", state: "in progress" }], leftover: false, docs: ["status", "brief", "<b>"] }] }) };
  const p = readProducts(list);
  assert.deepEqual(p.products[0].docs, ["brief", "status"], "known ids only, in order");
  const html = productsPage(MODEL, p, { cli: "studio" }, new Map());
  assert.match(html, /<p class="small lc-docs"><strong>Documents:<\/strong> <a class="ob-link" href="\/products\/docs\?name=pantry">Brief<\/a> &middot; <a class="ob-link" href="\/products\/docs\?name=pantry&amp;doc=status">Status<\/a><\/p>/);
  const q = { ref: "Q-18", project: "pantry", kind: "question", action: "question", tier: "chat", summary: "Brief for pantry (1/3, scope)", status: "open", ageSeconds: 30 };
  assert.match(questionsPage([q], { csrf: "t", products: ["pantry"] }), /<a class="ob-link" href="\/products\/docs\?name=pantry">Read the brief<\/a>/);
  assert.doesNotMatch(questionsPage([{ ...q, project: "example-project" }], { csrf: "t", products: ["pantry"] }), /Read the brief/);
  assert.doesNotMatch(questionsPage([q], { csrf: "t" }), /Read the brief/);
});

test("route: GET only, same origin, a strict name and document; runs the read-only command with an argument list", async () => {
  const log = join(dir, "calls.log");
  writeFileSync(log, "");
  const stub = join(dir, "studio");
  writeFileSync(stub, `#!/usr/bin/env node
const fs = require("node:fs");
const a = process.argv.slice(2);
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify(a) + "\\n");
if (a[0] === "product" && a[1] === "docs") { process.stdout.write(JSON.stringify({ ok: true, name: a[2], location: "kickoff", present: ["brief"], doc: { id: a[3], text: "# Brief\\n\\n" + ${JSON.stringify(HOSTILE)} } })); process.exit(0); }
process.exit(9);
`);
  chmodSync(stub, 0o755);
  const server = createServer({ studioBin: stub, studioCommand: () => "studio", harnessStatus: async () => null });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const port = server.address().port;
  assert.ok(port !== 4317 && port !== 4318);
  const request = (path, { method = "GET", headers = {}, cookie } = {}) => new Promise((resolve, reject) => {
    const r = http.request({ host: "127.0.0.1", port, path, method, headers: { Host: `127.0.0.1:${port}`, ...(cookie ? { Cookie: cookie } : {}), ...headers } }, (res) => {
      let data = "";
      res.setEncoding("utf8").on("data", (c) => (data += c)).on("end", () => resolve({ status: res.statusCode, body: data }));
    });
    r.on("error", reject);
    r.end();
  });
  try {
    const cookie = await new Promise((resolve) => http.get({ host: "127.0.0.1", port, path: `/?k=${server.launchKey}`, headers: { Host: `127.0.0.1:${port}` } }, (res) => { res.resume(); resolve(res.headers["set-cookie"][0].split(";")[0]); }));
    const page = await request("/products/docs?name=pantry", { cookie });
    assert.equal(page.status, 200);
    assert.match(page.body, /<h1 class="studio-title">pantry: Brief<\/h1>/);
    assert.ok(!page.body.includes("<script>alert"));
    assert.deepEqual(readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l)).filter((a) => a[1] === "docs"), [["product", "docs", "pantry", "brief", "--json"]]);
    assert.equal((await request("/products/docs?name=pantry&doc=notes", { cookie })).status, 400);
    assert.equal((await request("/products/docs?name=..%2Fx", { cookie })).status, 400);
    assert.equal((await request("/products/docs?name=pantry", { cookie, headers: { "Sec-Fetch-Site": "cross-site" } })).status, 403);
    assert.equal((await request("/products/docs?name=pantry", { cookie, method: "POST" })).status, 405);
    assert.notEqual((await request("/products/docs?name=pantry")).status, 200, "a signed-in session only");
  } finally {
    server.close();
  }
});
