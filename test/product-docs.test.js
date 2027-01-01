// A product's documents for the Director: lib/product-docs.js (fixed files only, no symbolic links, size cap,
// UTF-8), the Console's read-only view and its route (a stub studio; never the real command or state), the card's
// links and "Read the brief" on open questions.
import { test, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { chmodSync, closeSync, fstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DOC_MAX, docsPresent, openedInside, readDoc, terminalText } from "../lib/product-docs.js";
import { docHref, docsRequest, productDocsPage, readDocsResult } from "../dashboard/product-docs-view.js";
import { productsPage, readProducts } from "../dashboard/lifecycle-page.js";
import { questionsPage } from "../dashboard/pages.js";
import { createServer } from "../dashboard/server.js";
import { ask } from "../lib/director.js";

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
  assert.match(html, /<a class="ob-link ob-link--plain" href="\/products#product-pantry">Back to Products<\/a>/);
  const missing = productDocsPage("pantry", "spec", readDocsResult({ code: 1, stdout: JSON.stringify({ ok: true, location: "main", present: ["brief"], doc: { id: "spec", problem: "missing" } }) }), {});
  assert.match(missing, /This document does not exist yet\./);
  const refused = productDocsPage("pantry", "brief", readDocsResult({ code: 1, stdout: JSON.stringify({ ok: false, message: HOSTILE }) }), {});
  assert.ok(!refused.includes("<script>alert"));
  assert.match(refused, /The document could not be read/);
  for (const bad of [null, { timedOut: true }, { stdout: "x" }, { stdout: '{"ok":true,"doc":{"id":"x"}}' }]) assert.equal(readDocsResult(bad).ok, false);
  const req = (q) => docsRequest(new URL(`http://h/products/docs?${q}`));
  assert.deepEqual(req("name=pantry"), { name: "pantry", id: "brief", repo: "" });
  assert.deepEqual(req("name=pantry&doc=status"), { name: "pantry", id: "status", repo: "" });
  assert.deepEqual(req("name=pantry&repo=acme/platform.js"), { name: "pantry", id: "brief", repo: "acme/platform.js" });
  for (const q of ["name=../x", "name=a--b", "name=pantry&doc=notes", "doc=brief", "name=Pantry", "name=pantry&repo=-x/y", "name=pantry&repo=acme", "name=pantry&repo=a/b/c", "name=pantry&repo=a/--x%20y"]) assert.equal(req(q), null, q);
  assert.equal(docHref("pantry", "spec"), "/products/docs?name=pantry&doc=spec");
  assert.equal(docHref("pantry", "brief", "acme/platform"), "/products/docs?name=pantry&repo=acme%2Fplatform");
  assert.equal(docHref("pantry", "brief", "not a repo"), "/products/docs?name=pantry", "an invalid repository is never carried");
  // Several product repositories: the repository goes into the links and the terminal command.
  const two = productDocsPage("pantry", "brief", ok, { cli: "studio" }, "acme/platform");
  assert.match(two, /href="\/products\/docs\?name=pantry&amp;doc=spec&amp;repo=acme%2Fplatform">Spec/);
  assert.match(two, /data-ob-copy-source>studio product docs pantry brief --repo acme\/platform<\/code>/);
});

test("view: the whole accepted document, no line or length cut", () => {
  const long = "w".repeat(9000);
  const lines = Array.from({ length: 6000 }, (_, i) => `line ${i + 1}`).join("\n\n");
  const text = `# Spec\n\n${long}end-of-long\n\n${lines}`;
  assert.ok(Buffer.byteLength(text) <= DOC_MAX);
  const html = productDocsPage("pantry", "spec", readDocsResult({ code: 0, stdout: JSON.stringify({ ok: true, location: "main", present: ["spec"], doc: { id: "spec", text } }) }), {});
  assert.match(html, /w{9000}end-of-long/);
  assert.match(html, /<p>line 6000<\/p>/);
});

test("lib: terminalText strips escape sequences, C1, bidi and invisible characters, keeps LF and tab", () => {
  assert.equal(terminalText("a\x1b]52;c;eA==\x07b\x1b[2Jc\r\nd\re\tf\u0085g\u202eh\u2066i\u200bj\ufeffk\u2028l"), "a]52;c;eA==b[2Jc\nd\ne\tfghijkl");
});

test("lib: after the open, the descriptor must be the file at the real path, inside the product's real docs folder", () => {
  const root = join(dir, "race");
  const d = product(root, "pantry", { "brief.md": "real" });
  const elsewhere = join(dir, "race-elsewhere");
  product(elsewhere, "pantry", { "brief.md": "elsewhere" });
  const path = join(d, "brief.md");
  const opened = (p) => {
    const fd = openSync(p, "r");
    try {
      return fstatSync(fd);
    } finally {
      closeSync(fd);
    }
  };
  assert.equal(openedInside(opened(path), path, root, "pantry"), true);
  // The open reached a file elsewhere (a folder on the way was a link at that moment): refused.
  assert.equal(openedInside(opened(join(elsewhere, "docs", "products", "pantry", "brief.md")), path, root, "pantry"), false);
  // The file was replaced after the open (another inode at the path now): refused.
  // (Moved aside, not deleted: Linux reuses a freed inode at once.)
  const before = opened(path);
  renameSync(path, join(d, "brief.old"));
  writeFileSync(path, "new");
  assert.equal(openedInside(before, path, root, "pantry"), false);
  // The products folder is now a link elsewhere: the real path is outside the product's real docs folder.
  rmSync(join(root, "docs", "products"), { recursive: true });
  symlinkSync(join(elsewhere, "docs", "products"), join(root, "docs", "products"));
  const there = join(root, "docs", "products", "pantry", "brief.md");
  assert.equal(openedInside(opened(there), there, root, "pantry"), false);
  assert.equal(readDoc(root, "pantry", "brief").problem, "unsafe-folder");
});

test("card: compact links to the documents that exist; questions of a known product link to its brief", () => {
  const list = { code: 0, stdout: JSON.stringify({ ok: true, repo: "acme/platform", products: [{ name: "pantry", location: "kickoff", branch: "product/pantry-kickoff", status: "ok", current: "Brief", stages: [{ stage: "Brief", state: "in progress" }], leftover: false, docs: ["status", "brief", "<b>"] }] }) };
  const p = readProducts(list);
  assert.deepEqual(p.products[0].docs, ["brief", "status"], "known ids only, in order");
  const html = productsPage(MODEL, p, { cli: "studio" }, new Map());
  assert.match(html, /<p class="small lc-docs"><strong>Documents:<\/strong> <a class="ob-link" href="\/products\/docs\?name=pantry&amp;repo=acme%2Fplatform">Brief<\/a> &middot; <a class="ob-link" href="\/products\/docs\?name=pantry&amp;doc=status&amp;repo=acme%2Fplatform">Status<\/a><\/p>/);
  const q = { ref: "Q-18", project: "pantry", kind: "question", action: "question", tier: "chat", summary: "Brief for pantry (1/3, scope)", status: "open", ageSeconds: 30 };
  assert.match(questionsPage([q], { csrf: "t", products: new Map([["pantry", ""]]) }), /<a class="ob-link" href="\/products\/docs\?name=pantry">Read the brief<\/a>/);
  assert.match(questionsPage([q], { csrf: "t", products: new Map([["pantry", "acme/platform"]]) }), /<a class="ob-link" href="\/products\/docs\?name=pantry&amp;repo=acme%2Fplatform">Read the brief<\/a>/);
  assert.doesNotMatch(questionsPage([{ ...q, project: "example-project" }], { csrf: "t", products: new Map([["pantry", ""]]) }), /Read the brief/);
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
    // Several product repositories: the validated repository goes on as --repo; a bad one is refused before any run.
    const two = await request("/products/docs?name=pantry&doc=spec&repo=acme%2Fplatform", { cookie });
    assert.equal(two.status, 200);
    assert.match(two.body, /studio product docs pantry spec --repo acme\/platform/);
    assert.deepEqual(readFileSync(log, "utf8").trim().split("\n").map((l) => JSON.parse(l)).filter((a) => a[1] === "docs").at(-1), ["product", "docs", "pantry", "spec", "--repo", "acme/platform", "--json"]);
    assert.equal((await request("/products/docs?name=pantry&repo=--checkout%2Fx", { cookie })).status, 400);
    assert.equal((await request("/products/docs?name=pantry&doc=notes", { cookie })).status, 400);
    assert.equal((await request("/products/docs?name=..%2Fx", { cookie })).status, 400);
    assert.equal((await request("/products/docs?name=pantry", { cookie, headers: { "Sec-Fetch-Site": "cross-site" } })).status, 403);
    assert.equal((await request("/products/docs?name=pantry", { cookie, method: "POST" })).status, 405);
    assert.notEqual((await request("/products/docs?name=pantry")).status, 200, "a signed-in session only");
  } finally {
    server.close();
  }
});

test("questions page: a product with a Product Lead record links to its brief in its repository; no product list runs for it", async () => {
  const stateDir = mkdtempSync(join(tmpdir(), "studio-product-docs-state-"));
  try {
    const checkout = join(stateDir, "checkouts", "platform");
    mkdirSync(join(stateDir, "product-lead", "pantry"), { recursive: true });
    writeFileSync(join(stateDir, "product-lead", "pantry", "target.json"), JSON.stringify({ repo: "acme/platform", checkout, worktree: join(checkout, ".claude", "worktrees", "product-pantry") }));
    ask(stateDir, { project: "pantry", action: "question", tier: "chat", summary: "Brief for pantry (1/3, scope)" });
    ask(stateDir, { project: "meals", action: "question", tier: "chat", summary: "Brief for meals (1/3, scope)" });
    const log = join(stateDir, "calls.log");
    writeFileSync(log, "");
    const stub = join(stateDir, "studio");
    const cli = new URL("../lib/director-cli.js", import.meta.url).pathname;
    writeFileSync(stub, `#!/usr/bin/env node
const a = process.argv.slice(2);
require("node:fs").appendFileSync(${JSON.stringify(log)}, JSON.stringify(a) + "\\n");
if (a[0] === "questions") { const r = require("node:child_process").spawnSync(process.execPath, [${JSON.stringify(cli)}, ...a], { env: { PATH: process.env.PATH, STUDIO_STATE_DIR: ${JSON.stringify(stateDir)} }, encoding: "utf8" }); process.stdout.write(r.stdout); process.exit(r.status); }
process.exit(9);
`);
    chmodSync(stub, 0o755);
    const server = createServer({ stateDir, studioBin: stub, studioCommand: () => "studio", harnessStatus: async () => null });
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    const port = server.address().port;
    assert.ok(port !== 4317 && port !== 4318);
    try {
      const get = (path, cookie) => new Promise((resolve) => http.get({ host: "127.0.0.1", port, path, headers: { Host: `127.0.0.1:${port}`, ...(cookie ? { Cookie: cookie } : {}) } }, (res) => {
        let data = "";
        res.setEncoding("utf8").on("data", (c) => (data += c)).on("end", () => resolve({ headers: res.headers, body: data }));
      }));
      const cookie = (await get(`/?k=${server.launchKey}`)).headers["set-cookie"][0].split(";")[0];
      const page = (await get("/questions", cookie)).body;
      assert.match(page, /<a class="ob-link" href="\/products\/docs\?name=pantry&amp;repo=acme%2Fplatform">Read the brief<\/a>/);
      assert.equal((page.match(/Read the brief/g) ?? []).length, 1, "meals has no Product Lead record and no approval question: no product list runs, so no link");
      assert.ok(!readFileSync(log, "utf8").includes('["product","list"'), "no product list for the links");
    } finally {
      server.close();
    }
  } finally {
    rmSync(stateDir, { recursive: true, force: true });
  }
});
