import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { checkProduct, classifyUrl, decodeEntities, formatProblems, loadProduct, parseMap, parseStatus, scanHtml, specIds, walk, safeDir, LIMITS, shown } from "../lib/product-check.js";
import { goodInput, MAP, PAGES, SPEC, STATUS, productFiles, write, DIST } from "./product-fixtures.js";

const codes = (problems) => problems.map((p) => p.code).sort();
const withMap = (edit) => {
  const m = structuredClone(MAP);
  edit(m);
  return goodInput({ map: JSON.stringify(m) });
};
const withPages = (pages) => goodInput({ files: new Map(Object.entries({ ...PAGES, ...pages })) });
const has = (problems, code, re) => problems.some((p) => p.code === code && (!re || re.test(`${p.where} ${p.message}`)));

// ---------- STATUS.md ----------

test("status: the template shape parses, and the current stage is the first unfinished one", () => {
  const s = parseStatus(STATUS("pantry"), "pantry");
  assert.equal(s.ok, true, s.errors.join("; "));
  assert.equal(s.current, "Spec and prototype");
  assert.deepEqual(s.fields, { product: "pantry", character: "crisp", accent: "violet", branch: "product/pantry-kickoff" });
  const done = STATUS("pantry", { stages: [["Brief", "done", "2026-12-01", ""], ["Spec and prototype", "approved", "2026-12-02", "Q-3"], ["Architecture", "approved", "2026-12-03", "Q-4"], ["Build", "done", "2026-12-04", ""], ["Launch", "approved", "2026-12-05", "Q-9"]] });
  assert.equal(parseStatus(done, "pantry").current, "launched");
});

test("status: malformed trackers are reported, each with its reason", () => {
  const bad = (stages, re, look) => {
    const s = parseStatus(STATUS("pantry", { ...look, stages }), "pantry");
    assert.equal(s.ok, false);
    assert.ok(s.errors.some((e) => re.test(e)), `${re} in ${s.errors.join("; ")}`);
  };
  const rest = [["Architecture", "not started", "", ""], ["Build", "not started", "", ""], ["Launch", "not started", "", ""]];
  bad([["Brief", "finished", "", ""], ["Spec and prototype", "not started", "", ""], ...rest], /state must be one of/);
  bad([["Brief", "done", "2026-02-30", ""], ["Spec and prototype", "not started", "", ""], ...rest], /YYYY-MM-DD/);
  bad([["Brief", "done", "", ""], ["Spec and prototype", "not started", "", ""], ...rest], /needs its date/);
  bad([["Brief", "done", "2026-12-01", ""], ["Spec and prototype", "approved", "2026-12-02", ""], ...rest], /approval ref/);
  bad([["Brief", "done", "2026-12-01", ""], ["Spec and prototype", "approved", "2026-12-02", "yes"], ...rest], /studio ask ref/);
  bad([["Brief", "done", "2026-12-01", ""], ["Spec and prototype", "done", "2026-12-02", ""], ...rest], /only when the Director approved/);
  bad([["Brief", "in progress", "2026-12-01", ""], ["Spec and prototype", "in progress", "", ""], ...rest], /started before/);
  bad([["Spec and prototype", "not started", "", ""], ["Brief", "in progress", "", ""], ...rest], /in that order/);
  bad([["Brief", "in progress", "", ""], ...rest], /once each/);
  bad(undefined, /Accent is missing/, { accent: "" });
  bad(undefined, /one lowercase word/, { character: "Crisp<b>" });
  assert.match(parseStatus(STATUS("other"), "pantry").errors.join(), /Product must be pantry/);
  assert.match(parseStatus("| Brief | done | x |\n", "pantry").errors.join(), /four columns/);
  assert.match(parseStatus(`${STATUS("pantry")}| Accent | blue |\n`, "pantry").errors.join(), /appears twice/);
  assert.deepEqual(parseStatus(null).errors, ["STATUS.md is missing"]);
  assert.match(parseStatus("x".repeat(70_000)).errors[0], /64 KB/);
});

// ---------- the good fixture and every rule ----------

test("check: the good fixture passes", () => {
  assert.deepEqual(checkProduct(goodInput()), []);
});

test("check: spec ids in code blocks, comments and inline code do not count; duplicates and undefined ids do", () => {
  const { defined, referenced } = specIds(SPEC);
  assert.deepEqual([...defined.keys()].sort(), ["F-01", "R-01", "R-02", "R-03", "S-01", "S-02"]);
  assert.ok(!referenced.has("S-07") && !referenced.has("R-08") && !referenced.has("S-09"));
  const dup = checkProduct(goodInput({ spec: `${SPEC}\n### S-01 Shelf again\n` }));
  assert.ok(has(dup, "duplicate-id", /S-01 is defined more than once/));
  const undef = checkProduct(goodInput({ spec: `${SPEC}\nSee R-42 later.\n` }));
  assert.ok(has(undef, "undefined-id", /R-42/));
  // an unclosed comment runs on to the next lines
  const multi = specIds("<!-- start\n### S-05 hidden\n-->\n### S-06 shown <!-- x --> tail\n");
  assert.deepEqual([...multi.defined.keys()], ["S-06"]);
});

test("check: a screen missing from the map, a missing page and an orphan page", () => {
  const missing = checkProduct(withMap((m) => delete m.screens["S-02"]));
  assert.ok(has(missing, "screen-not-in-map", /S-02/));
  const extra = checkProduct(withMap((m) => (m.screens["S-03"] = { page: "s-03.html" })));
  assert.ok(has(extra, "screen-not-in-spec", /S-03/));
  assert.ok(has(extra, "page-missing", /s-03.html/));
  const orphan = checkProduct(withPages({ "s-09.html": PAGES["s-01-empty.html"] }));
  assert.ok(has(orphan, "orphan-page", /s-09.html/));
  assert.ok(has(orphan, "unreachable-page", /s-09.html/));
  const noFragment = checkProduct(withMap((m) => (m.screens["S-02"].states.error = "s-02.html#nope")));
  assert.ok(has(noFragment, "page-missing", /no element with id nope/));
});

test("check: requirements must be shown or explained, and both directions must agree", () => {
  assert.ok(has(checkProduct(withMap((m) => delete m.requirements["R-03"])), "requirement-unmapped", /R-03/));
  assert.ok(has(checkProduct(withMap((m) => (m.requirements["R-03"] = { notShown: "n/a" }))), "requirement-unmapped"));
  assert.ok(has(checkProduct(withMap((m) => (m.requirements["R-03"] = { notShown: "a long enough reason", shownBy: ["S-01"] }))), "requirement-unmapped"));
  assert.ok(has(checkProduct(withMap((m) => (m.requirements["R-09"] = { notShown: "a long enough reason" }))), "requirement-not-in-spec", /R-09/));
  assert.ok(has(checkProduct(withMap((m) => m.requirements["R-01"].shownBy.push("S-08"))), "unknown-screen", /S-08/));
  assert.ok(has(checkProduct(withMap((m) => m.requirements["R-02"].shownBy.push("S-01:loading"))), "unknown-state", /loading/));
  assert.ok(has(checkProduct(withMap((m) => m.requirements["R-02"].shownBy.push("S-01:a:b"))), "map-invalid"));
  // screen lists a requirement whose shownBy does not name it
  assert.ok(has(checkProduct(withMap((m) => m.screens["S-02"].requirements.push("R-02"))), "coverage-mismatch", /does not name S-02/));
  // shownBy names a screen that does not list the requirement
  assert.ok(has(checkProduct(withMap((m) => (m.screens["S-02"].requirements = []))), "coverage-mismatch", /does not list R-01/));
  assert.ok(has(checkProduct(withMap((m) => m.screens["S-01"].requirements.push("R-03"))), "coverage-mismatch", /notShown/));
  assert.ok(has(checkProduct(withMap((m) => m.screens["S-01"].requirements.push("R-77"))), "coverage-mismatch", /R-77/));
});

test("check: flows need every step linked to the next", () => {
  const dangling = checkProduct(withMap((m) => (m.flows["F-01"] = ["S-02", "S-01", "S-02"])));
  assert.equal(dangling.filter((p) => p.code === "flow-link-missing").length, 0, "S-02 links back to S-01 by its form");
  const broken = checkProduct(withPages({ "s-01.html": PAGES["s-01.html"].replace('href="s-02.html?item=rice"', 'href="s-01-empty.html"') }));
  assert.ok(has(broken, "flow-link-missing", /S-01 links to a page of S-02/));
  assert.ok(has(checkProduct(withMap((m) => delete m.flows["F-01"])), "flow-not-in-map", /F-01/));
  assert.ok(has(checkProduct(withMap((m) => (m.flows["F-02"] = ["S-01"]))), "flow-not-in-spec", /F-02/));
  assert.ok(has(checkProduct(withMap((m) => (m.flows["F-01"] = ["S-01", "S-05"]))), "unknown-screen", /S-05/));
  assert.ok(has(checkProduct(withMap((m) => (m.flows["F-01"] = "S-01"))), "map-invalid", /list of screen ids/));
});

test("check: map.json malformed in every way is a problem, never a crash", () => {
  for (const text of ["{", "[]", "null", JSON.stringify({ screens: [], flows: {}, requirements: {} }), "x".repeat(LIMITS.mapBytes + 1)]) {
    const p = checkProduct(goodInput({ map: text }));
    assert.ok(has(p, "map-invalid"), text.slice(0, 20));
  }
  assert.ok(has(checkProduct(goodInput({ map: null })), "map-missing"));
  const weird = withMap((m) => {
    m.screens["../etc"] = { page: "x.html" };
    m.screens["S-1"] = {};
    m.flows["R-01"] = [];
    m.requirements["__proto__x"] = {};
  });
  const p = checkProduct(weird);
  assert.ok(has(p, "map-invalid", /"\.\.\/etc" is not a screen id/));
  assert.ok(has(p, "map-invalid", /"S-1"/));
  assert.ok(has(p, "map-invalid", /"R-01" is not a flow id/));
  const shapes = checkProduct(withMap((m) => {
    m.product = "other";
    m.screens["S-01"].states = "empty";
    m.screens["S-02"] = "s-02.html";
    m.screens["S-01"].requirements = "R-01";
    m.requirements["R-03"] = "not shown";
  }));
  for (const re of [/"product" is "other"/, /states must be an object/, /must be an object with page/, /requirements must be a list/, /"shownBy" or "notShown"/]) assert.ok(has(shapes, "map-invalid", re), re);
  assert.ok(has(checkProduct(withMap((m) => (m.screens["S-01"].states = { "Bad State": "s-01.html" }))), "map-invalid", /state name/));
});

test("check: path tricks in page names and ids are refused", () => {
  for (const page of ["../s-01.html", "/s-01.html", "sub/s-01.html", "s-01.html#a#b", "S-01.HTML", "s-01.html#<x>", "%2e%2e/s.html", 42]) {
    const p = checkProduct(withMap((m) => (m.screens["S-01"].page = page)));
    assert.ok(has(p, "bad-page"), String(page));
  }
  const p = checkProduct(withMap((m) => (m.requirements["R-01"].shownBy = ["S-01/../S-02", 7])));
  assert.equal(p.filter((x) => x.code === "map-invalid").length, 2);
});

test("check: pages may not run inline code, load remote or data: content, or link nowhere", () => {
  const bad = checkProduct(withPages({
    "s-01-empty.html": `<!doctype html><html lang="en" data-character="crisp" data-accent="violet"><head>
<script>alert(1)</script><style>p{}</style><base href="/x/"><meta http-equiv="Refresh" content="0;url=s-01.html">
</head><body style="color:red" onload="x()">
<a href="https://example.com/">out</a><a href="//example.com/">proto</a><a href="java&#x09;script:alert(1)">js</a>
<a href="&#106;avascript:alert(1)">js2</a><img src="data:image/png;base64,AAAA"><a href="#">empty</a>
<a href="ftp://example.com/x">ftp</a><a href="..\\x.html">bs</a><a href="%zz">enc</a><a href="../../etc/passwd">up</a>
<a href="missing.html">missing</a><a href="s-02.html#nope">nofrag</a><a href="mailto:a@example.com">mail</a><a href="tel:555">tel</a>
<img srcset="a.png 1x, https://example.com/b.png 2x"><a href="/ds/nope.css">ds</a><link rel="stylesheet" href="/design-system/design-system.css">
<link rel="stylesheet" href="/node_modules/@onebitforward/design-system/dist/design-system.css"><script src="/packages/design-system/dist/copy.js"></script>
<a href="../../../packages/design-system/dist/copy.js">rel</a><a href="/products/other/prototype/index.html">other</a><a href="x%00.html">nul</a>
<a href="index.html">back</a></body></html>`,
  }));
  for (const [code, re] of [
    ["inline-script", /inline <script>/], ["inline-style", /<style>/], ["inline-style", /style attribute/], ["event-handler", /onload/],
    ["base-element"], ["meta-refresh"], ["bad-link", /https:\/\/example.com\/" points outside/], ["bad-link", /another site/],
    ["bad-link", /java\tscript|javascript: URL/], ["bad-link", /data: URL/], ["bad-link", /empty # link/], ["bad-link", /\(ftp:\)/],
    ["bad-link", /backslash/], ["bad-link", /percent-encoding/], ["bad-link", /climbs out/], ["dangling-link", /missing.html/],
    ["dangling-link", /no element with id nope/], ["bad-link", /b.png/], ["dangling-link", /\/ds\/nope.css is not a file/], ["bad-link", /another path; use \/ds\//], ["bad-link", /\(\/node_modules\/\)/],
    ["bad-link", /\(\/packages\/\)/], ["bad-link", /\(\/products\/\)/], ["bad-link", /NUL/],
  ]) assert.ok(has(bad, code, re), `${code} ${re}`);
  assert.equal(bad.filter((p) => /mail|tel/.test(p.message)).length, 0, "mailto: and tel: are allowed");
  assert.equal(bad.filter((p) => p.code === "bad-link" && /javascript/.test(p.message)).length, 2);
});

test("check: the root element must carry the product's character and accent", () => {
  const p = checkProduct(withPages({ "s-02.html": PAGES["s-02.html"].replace('data-accent="violet"', 'data-accent="blue"').replace(' data-character="crisp"', "") }));
  assert.ok(has(p, "root-attributes", /data-accent> is "blue"/));
  assert.ok(has(p, "root-attributes", /data-character> is missing/));
  assert.ok(has(checkProduct(withPages({ "s-02.html": "<p>no root</p>" })), "root-attributes", /no <html>/));
  assert.deepEqual(checkProduct(goodInput({ status: { character: "undecided", accent: "undecided" } })), [], "an undecided look is reported by the CLI, not here");
});

test("check: CSS outside @layer product, remote CSS, network JS and SVG scripts", () => {
  const p = checkProduct(withPages({
    "prototype.css": "p { background: url(https://example.com/x.png); }\n@import 'https://fonts.example/a.css';\n.a{mask:url(\"masks/none.svg\")}",
    "app.js": "fetch('/x'); new WebSocket('ws://x'); import('./y.js');",
    "art.svg": '<svg xmlns="http://www.w3.org/2000/svg"><script>x()</script><a href="https://example.com/">x</a></svg>',
  }));
  assert.ok(has(p, "css-layer"));
  assert.equal(p.filter((x) => x.code === "bad-link" && x.where === "prototype.css").length, 2);
  assert.ok(has(p, "dangling-link", /masks\/none.svg/));
  for (const re of [/fetch/, /WebSocket/, /import/]) assert.ok(has(p, "network", re), re);
  assert.ok(has(p, "inline-script", /art.svg/) && has(p, "bad-link", /art.svg/));
});

test("check: index, symlinks, spec and an empty prototype", () => {
  const files = new Map(Object.entries(PAGES));
  files.delete("index.html");
  assert.ok(has(checkProduct(goodInput({ files })), "index-missing"));
  assert.ok(has(checkProduct(goodInput({ symlinks: ["evil.html"] })), "symlink", /evil.html/));
  assert.ok(has(checkProduct(goodInput({ spec: null })), "spec-missing"));
  assert.deepEqual(codes(checkProduct(goodInput({ files: new Map(), map: null }))), ["prototype-missing"]);
  assert.deepEqual(checkProduct(goodInput({ designSystemFiles: null, files: new Map([...goodInput().files, ["logo.png", null]]) })), []);
});

test("check: scanners are linear on hostile input", () => {
  const huge = `<a ${'x="'.repeat(20_000)}`;
  const t = Date.now();
  scanHtml(huge);
  scanHtml(`<${"a".repeat(200_000)}`);
  scanHtml("<!--".repeat(50_000));
  scanHtml("<script>".repeat(30_000));
  specIds(`${"S-01 ".repeat(50_000)}\n${"<!--".repeat(10_000)}`);
  decodeEntities("&#".repeat(50_000) + "&amp".repeat(50_000));
  checkProduct(goodInput({ spec: "| ".repeat(100_000) }));
  assert.ok(Date.now() - t < 3000, `took ${Date.now() - t} ms`);
});

test("scanHtml, decodeEntities and classifyUrl details", () => {
  const { tags } = scanHtml('<A HREF=x.html Data-X><img src=\'a.png\'/><p class="a\nb" id=k>t</p><br/><textarea><a href="no.html"></textarea><x =y><');
  assert.deepEqual(tags.map((t) => t.name), ["a", "img", "p", "br", "textarea", "x"]);
  assert.deepEqual(tags[0].attrs, [{ name: "href", value: "x.html" }, { name: "data-x", value: null }]);
  assert.equal(tags[2].attrs[1].value, "k");
  assert.equal(decodeEntities("&lt;&#x41;&#66;&colon;&unknown;&#0;&"), "<AB:&unknown;\ufffd&");
  assert.deepEqual(classifyUrl("sub/../s-01.html?x#y", "index.html"), { kind: "local", path: "s-01.html", fragment: "y" });
  assert.deepEqual(classifyUrl("/ds/fonts/a.woff2"), { kind: "design-system", path: "fonts/a.woff2", fragment: null });
  assert.equal(classifyUrl("/ds/../packages/x.css").kind, "bad", "dot segments are resolved before the prefix is read");
  assert.equal(classifyUrl("/%64s/../node_modules/x.js").kind, "bad");
  assert.deepEqual(classifyUrl("../a.css", "sub/page.html"), { kind: "local", path: "a.css", fragment: null });
  assert.equal(classifyUrl("?q=1").kind, "ignore");
  assert.equal(classifyUrl("  \u0001https://x").kind, "bad");
  assert.equal(classifyUrl("a\u200bb.html").kind, "bad");
  assert.equal(shown("a\u202eb\nc"), "a b c");
  assert.match(formatProblems([{ code: "x", where: "a\nb", message: "m" }]), /^x {2}a b {2}m$/);
  assert.equal(parseMap(undefined).problems[0].code, "map-missing");
});

// ---------- reading from disk ----------

test("loadProduct reads a checkout without following symbolic links", () => {
  const root = mkdtempSync(join(tmpdir(), "studio-pcheck-"));
  write(root, productFiles("pantry"));
  write(root, Object.fromEntries(DIST.map((f) => [`packages/design-system/dist/${f}`, "x"])));
  const input = loadProduct(root, "pantry");
  assert.deepEqual(checkProduct(input), []);
  assert.equal(input.status.accent, "violet");
  assert.ok(input.designSystemFiles.has("fonts/inter-latin.woff2"));
  // a symlinked page and a symlinked folder inside the prototype
  const outside = mkdtempSync(join(tmpdir(), "studio-pcheck-out-"));
  writeFileSync(join(outside, "secret.html"), "<html></html>");
  symlinkSync(join(outside, "secret.html"), join(root, "products/pantry/prototype/evil.html"));
  symlinkSync(outside, join(root, "products/pantry/prototype/dir"));
  const p = checkProduct(loadProduct(root, "pantry"));
  assert.deepEqual(p.filter((x) => x.code === "symlink").map((x) => x.where).sort(), ["dir", "evil.html"]);
  assert.throws(() => loadProduct(root, "../x"), /invalid product name/);
});

test("loadProduct: symlinked docs or prototype folders, a missing STATUS.md, oversized files", () => {
  const root = mkdtempSync(join(tmpdir(), "studio-pcheck-"));
  const elsewhere = mkdtempSync(join(tmpdir(), "studio-pcheck-else-"));
  write(elsewhere, productFiles("pantry"));
  mkdirSync(join(root, "docs/products"), { recursive: true });
  mkdirSync(join(root, "products/pantry"), { recursive: true });
  symlinkSync(join(elsewhere, "docs/products/pantry"), join(root, "docs/products/pantry"));
  symlinkSync(join(elsewhere, "products/pantry/prototype"), join(root, "products/pantry/prototype"));
  const p = checkProduct(loadProduct(root, "pantry"));
  assert.ok(has(p, "spec-missing", /symbolic link/));
  assert.ok(has(p, "symlink", /real folder/));
  assert.equal(safeDir(root, "docs/products/pantry"), false);

  const r2 = mkdtempSync(join(tmpdir(), "studio-pcheck-"));
  write(r2, productFiles("pantry"));
  write(r2, { "docs/products/pantry/STATUS.md": "" });
  write(r2, { "products/pantry/prototype/big.css": "x".repeat(LIMITS.fileBytes + 1) });
  const p2 = checkProduct(loadProduct(r2, "pantry"));
  assert.ok(has(p2, "status-invalid"));
  assert.ok(has(p2, "too-large", /big.css/));
  const w = walk(join(r2, "products/pantry/prototype"), { limits: { ...LIMITS, files: 2 } });
  assert.ok(w.problems.some((x) => x.code === "too-many-files"));
  const deep = mkdtempSync(join(tmpdir(), "studio-pcheck-deep-"));
  mkdirSync(join(deep, "a/b/c"), { recursive: true });
  assert.ok(walk(deep, { limits: { ...LIMITS, depth: 1 } }).problems.some((x) => x.code === "too-deep"));
});
