import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { attrText, checkProduct, classifyUrl, cssUrls, formatProblems, loadProduct, parseMap, parseStatus, scanHtml, specIds, walk, safeDir, LIMITS, shown } from "../lib/product-check.js";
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
  const launched = parseStatus(done, "pantry");
  assert.equal(launched.ok, true, launched.errors.join("; "));
  assert.equal(launched.current, "Maintain");
  // A five-row file (no Validation, no Maintain) reads as Validation not recorded and Maintain not started, and gets
  // both rows in the result without being rewritten.
  assert.equal(launched.stages.length, 7);
  assert.deepEqual(launched.stages[1], { stage: "Validation", state: "not recorded", date: "", approval: "", legacy: true });
  assert.deepEqual(launched.stages[6], { stage: "Maintain", state: "not started", date: "", approval: "" });
  assert.equal(parseStatus(STATUS("pantry"), "pantry").stages.length, 7);
});

test("status: the Maintain row is optional, never a gate, and never finishes", () => {
  const five = [["Brief", "done", "2026-12-01", ""], ["Spec and prototype", "approved", "2026-12-02", "Q-3"], ["Architecture", "approved", "2026-12-03", "Q-4"], ["Build", "done", "2026-12-04", ""], ["Launch", "approved", "2026-12-05", "Q-9"]];
  const six = (state, date = "") => parseStatus(STATUS("pantry", { stages: [...five, ["Maintain", state, date, ""]] }), "pantry");
  for (const state of ["not started", "in progress", "waiting for Director", "changes requested"]) {
    const s = six(state);
    assert.equal(s.ok, true, s.errors.join("; "));
    assert.equal(s.current, "Maintain");
    assert.equal(s.stages[6].state, state);
  }
  for (const state of ["done", "approved"]) assert.match(six(state, "2026-12-06").errors.join(), /Maintain never finishes/);
  // A typo in the stage table is an error, not a dropped row; other tables in the file are left alone.
  const typo = parseStatus(STATUS("pantry", { stages: [...five, ["Maintian", "in progress", "", ""]] }), "pantry");
  assert.equal(typo.ok, false);
  assert.match(typo.errors.join(), /unknown stage Maintian/);
  assert.equal(parseStatus(STATUS("pantry", { stages: five }) + "\n| Date | Decision |\n| --- | --- |\n| x | y |\n", "pantry").ok, true);
  // Odd spacing and case in the row are read the same way.
  const odd = parseStatus(STATUS("pantry", { stages: five }).replace(/\n$/, "") + "\n|   maintain|in progress  |  |\t|\n", "pantry");
  assert.equal(odd.ok, true, odd.errors.join("; "));
  assert.deepEqual(odd.stages[6], { stage: "Maintain", state: "in progress", date: "", approval: "" });
  // Maintain before Launch is finished is refused; so is a row out of order or twice.
  const early = parseStatus(STATUS("pantry", { stages: [...five.slice(0, 4), ["Launch", "in progress", "", ""], ["Maintain", "in progress", "", ""]] }), "pantry");
  assert.match(early.errors.join(), /started before/);
  assert.equal(early.current, "Launch");
  assert.match(parseStatus(STATUS("pantry", { stages: [...five, ["Maintain", "in progress", "", ""], ["Maintain", "in progress", "", ""]] }), "pantry").errors.join(), /once each/);
  assert.match(parseStatus(STATUS("pantry", { stages: [["Maintain", "not started", "", ""], ...five] }), "pantry").errors.join(), /in that order/);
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
  // a definition needs a heading, list or table marker; a paragraph that starts with an id only mentions it
  const para = specIds("S-04 is mentioned first in a paragraph.\n- S-05: a list item\n| S-06 | a row |\n");
  assert.deepEqual([...para.defined.keys()], ["S-05", "S-06"]);
  assert.ok(para.referenced.has("S-04"));
  assert.ok(has(checkProduct(goodInput({ spec: `${SPEC}\nR-04 starts this paragraph.\n` })), "undefined-id", /R-04/));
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

const page = (body, headExtra = "") => `<!doctype html><html lang="en" data-character="crisp" data-accent="violet"><head><meta charset="utf-8"><title>x</title>${headExtra}</head><body>${body}<a href="index.html">back</a></body></html>`;
const onPage = (body, headExtra) => checkProduct(withPages({ "s-01-empty.html": page(body, headExtra) }));

test("check: pages may not run code, load remote or data: content, or link nowhere", () => {
  const bad = onPage(`<body style="color:red" onload="x()">
<a href="https://example.com/">out</a><a href="//example.com/">proto</a><a href="java&#x09;script:alert(1)">js</a>
<a href="&#106;avascript:alert(1)">js2</a><img src="data:image/png;base64,AAAA"><a href="#">empty</a>
<a href="ftp://example.com/x">ftp</a><a href="..\\x.html">bs</a><a href="%zz">enc</a><a href="../../etc/passwd">up</a>
<a href="missing.html">missing</a><a href="s-02.html#nope">nofrag</a><a href="mailto:a@example.com">mail</a><a href="tel:555">tel</a>
<img srcset="a.png 1x, https://example.com/b.png 2x"><a href="/ds/nope.css">ds</a><link rel="stylesheet" href="/design-system/design-system.css">
<link rel="stylesheet" href="/node_modules/@onebitforward/design-system/dist/design-system.css">
<a href="../../../packages/design-system/dist/copy.js">rel</a><a href="/packages/design-system/dist/copy.js">pkg</a><a href="/products/other/prototype/index.html">other</a><a href="x%00.html">nul</a>`, "<style>p{}</style>");
  for (const [code, re] of [
    ["inline-style", /<style>/], ["inline-style", /style attribute/], ["event-handler", /onload/],
    ["bad-link", /https:\/\/example.com\/" is an absolute URL/], ["bad-link", /another site/],
    ["bad-link", /character reference/], ["bad-link", /data: URL/], ["bad-link", /empty # link/], ["bad-link", /\(ftp:\)/],
    ["bad-link", /backslash/], ["bad-link", /percent-encoding/], ["bad-link", /climbs out/], ["dangling-link", /missing.html/],
    ["dangling-link", /no element with id nope/], ["bad-link", /b.png/], ["dangling-link", /\/ds\/nope.css is not a file/], ["bad-link", /\(\/design-system\/\)/], ["bad-link", /\(\/node_modules\/\)/],
    ["bad-link", /\(\/packages\/\)/], ["bad-link", /\(\/products\/\)/], ["bad-link", /NUL/], ["bad-link", /mailto/], ["bad-link", /tel:/],
  ]) assert.ok(has(bad, code, re), `${code} ${re}`);
});

test("check: no JavaScript but the design system's own scripts, by exact src", () => {
  assert.deepEqual(onPage("", '<script src="/ds/theme-switch.js"></script>'), [], "a listed design-system script");
  assert.ok(has(onPage("", '<script src="/ds/copy.js"></script>'), "dangling-link", /copy.js is not a file/), "listed, but not in dist on origin");
  for (const s of [
    "<script>alert(1)</script>",
    '<script src="/ds/theme-init.js">alert(1)</script>',
    '<script src="app.js"></script>',
    '<script src="/ds/./theme-init.js"></script>',
    '<script src="/ds/design-system.css"></script>',
    '<script src="/ds/theme-init.js" src="//evil.example/x.js"></script>',
    '<script src="/DS/theme-init.js"></script>',
    "<script src></script>",
    '<svg><script href="/ds/theme-init.js"></script></svg>',
    '<SCRIPT SRC="//evil.example/x.js"></SCRIPT>',
  ]) assert.ok(has(onPage("", s), "script"), s);
  // every script file type in the folder fails, whatever links to it
  for (const f of ["app.js", "m.mjs", "c.cjs", "x.wasm", "sub/t.ts"]) assert.ok(has(checkProduct(withPages({ [f]: "export {}" })), "script", new RegExp(f.replace(".", "\\."))), f);
});

test("check: the HTML scanner reads comments, raw text and attributes the way the browser does", () => {
  // comments end as the HTML standard says, and every comment fails
  assert.ok(has(onPage("<!-- never closed"), "comment"));
  for (const c of ["<!-->", "<!--->", "<!-- x --!>", "<!-- a -- b -->", "<![CDATA[ x ]]>", "<?php x ?>", "<!x>", "</ 1>"]) {
    const p = onPage(`${c}<script src="//evil.example/x.js"></script>`);
    assert.ok(has(p, "script"), `the script after ${c} is seen`);
    assert.ok(p.some((x) => ["comment", "cdata", "processing-instruction"].includes(x.code)), `${c} itself fails`);
  }
  // raw text: HTML reads it as text, SVG as markup; any "<" inside fails
  for (const r of ['<textarea><a title="</textarea><img src=//evil.example/x>">x</textarea>', "<svg><title><script href=//evil.example/x></script></title></svg>", "<title>a<b</title>"]) {
    assert.ok(has(onPage(r), "raw-text-markup"), r);
  }
  const ok = onPage("<textarea>plain text</textarea>");
  assert.ok(!has(ok, "raw-text-markup"));
  // unquoted values, case, entities, end-tag attributes
  for (const [b, code] of [
    ["<IMG SRC=//evil.example/x.png>", "bad-link"],
    ["<img src=x.png SRCSET=//evil.example/y.png>", "bad-link"],
    ["<a HREF=&#47;&#47;evil.example>x</a>", "bad-link"],
    ['<a href="s-02.html&amp;x">x</a>', "dangling-link"],
    ['<a href="&colon;">x</a>', "bad-link"],
    ["</p title='>'><img src=//evil.example/z>", "bad-link"],
    ["<a href=s-02.html ping=//evil.example/p>x</a>", "forbidden-attribute"],
    ["<a href=s-02.html download>x</a>", "forbidden-attribute"],
    ['<iframe srcdoc="<p>x</p>"></iframe>', "forbidden-attribute"],
    ['<div title="https://example.com/">x</div>', "bad-link"],
    ['<svg><rect fill="url(//evil.example/f)"/></svg>', "bad-link"],
    ['<svg><rect fill="url(#nope)"/></svg>', "dangling-link"],
    ['<form action="https://example.com/"></form>', "bad-link"],
    ['<button formaction="//evil.example/">x</button>', "bad-link"],
    ['<img src="x.png" attributionsrc="//evil.example/a">', "bad-link"],
  ]) assert.ok(has(onPage(b), code), b);
  assert.deepEqual(attrText("a&amp;b"), { text: "a&b" });
  assert.match(attrText("a&b").why, /character reference/);
});

test("check: elements and meta tags that embed, redirect or rewrite are refused", () => {
  for (const t of ["iframe", "frame", "frameset", "object", "embed", "portal", "applet", "fencedframe", "base", "xmp", "noembed", "noframes", "noscript", "plaintext"]) {
    assert.ok(has(onPage(`<${t}></${t}>`), "forbidden-element", new RegExp(`<${t}>`)), t);
  }
  for (const svg of ["<svg><foreignObject><p>x</p></foreignObject></svg>", '<svg><a href="s-02.html"><set attributeName="href" to="//evil.example"/></a></svg>', '<svg><animate attributeName="xlink:href" values="//evil.example"/></svg>', "<svg><svg:script/></svg>"]) {
    assert.ok(has(onPage(svg), "forbidden-element"), svg);
  }
  assert.ok(has(onPage('<svg><a xml:base="//evil.example/"></a></svg>'), "forbidden-attribute"));
  assert.ok(has(onPage('<svg x:href="a"></svg>'), "forbidden-attribute"));
  for (const m of ['<meta http-equiv="refresh" content="0;url=s-01.html">', '<meta http-equiv="Content-Security-Policy" content="x">', '<meta name="referrer" content="unsafe-url">', '<meta property="og:image" content="x">']) {
    assert.ok(has(onPage("", m), "meta"), m);
  }
  assert.deepEqual(onPage("", '<meta name="viewport" content="width=device-width">'), []);
});

test("check: only the allowed file types, no hidden files, no ds/ folder, UTF-8 only", () => {
  for (const f of ["notes.md", "data.txt", "font.woff2", "x.php", "noext"]) assert.ok(has(checkProduct(withPages({ [f]: "x" })), "file-type"), f);
  for (const f of [".env", "sub/.hidden.css", ".git/config"]) assert.ok(has(checkProduct(withPages({ [f]: "x" })), "file-type", /hidden/), f);
  assert.ok(has(checkProduct(withPages({ "ds/design-system.css": "@layer product {}" })), "file-type", /reserved/));
  assert.ok(!has(checkProduct(withPages({ "logo.png": null, "art.webp": null })), "file-type"));
  const root = mkdtempSync(join(tmpdir(), "studio-pcheck-enc-"));
  write(root, productFiles("pantry"));
  writeFileSync(join(root, "products/pantry/prototype/u16.html"), Buffer.from([0xff, 0xfe, 0x3c, 0x00]));
  writeFileSync(join(root, "products/pantry/prototype/u16.css"), Buffer.from([0xfe, 0xff, 0x00, 0x40]));
  writeFileSync(join(root, "products/pantry/prototype/latin1.css"), Buffer.from('@charset "iso-8859-1"; a{content:"\xe9"}', "latin1"));
  const enc = checkProduct(loadProduct(root, "pantry", { designSystemFiles: new Set(DIST) }));
  for (const f of ["u16.html", "u16.css", "latin1.css"]) assert.ok(has(enc, "encoding", new RegExp(f)), f);
  assert.ok(has(onPage("a\0b"), "nul"));
});

test("check: the root element must carry the product's character and accent", () => {
  const p = checkProduct(withPages({ "s-02.html": PAGES["s-02.html"].replace('data-accent="violet"', 'data-accent="blue"').replace(' data-character="crisp"', "") }));
  assert.ok(has(p, "root-attributes", /data-accent> is "blue"/));
  assert.ok(has(p, "root-attributes", /data-character> is missing/));
  assert.ok(has(checkProduct(withPages({ "s-02.html": "<p>no root</p>" })), "root-attributes", /no <html>/));
  assert.deepEqual(checkProduct(goodInput({ status: { character: "undecided", accent: "undecided" } })), [], "an undecided look is reported by the CLI, not here");
});

test("check: CSS outside @layer product, remote CSS, escapes and SVG scripts", () => {
  const p = checkProduct(withPages({
    "prototype.css": "p { background: url(https://example.com/x.png); }\n@import 'https://fonts.example/a.css';\n.a{mask:url(\"masks/none.svg\")}",
    "art.svg": '<svg xmlns="http://www.w3.org/2000/svg"><script>x()</script><a href="https://example.com/">x</a></svg>',
  }));
  assert.ok(has(p, "css-layer"));
  assert.equal(p.filter((x) => x.code === "bad-link" && x.where === "prototype.css").length, 2);
  assert.ok(has(p, "dangling-link", /masks\/none.svg/));
  assert.ok(has(p, "script", /art.svg/) && has(p, "bad-link", /art.svg/));
  const css = (text) => checkProduct(withPages({ "prototype.css": `@layer product {}\n${text}` }));
  for (const [t, code] of [
    ["a{background:u\\72l(//evil.example/x)}", "css"],
    ['a{background:image-set("//evil.example/x" 1x)}', "css"],
    ["a{background:-webkit-image-set(url(a.png) 1x)}", "css"],
    ['a{background:src("//evil.example/x")}', "css"],
    ['@import/**/"//evil.example/a.css";', "bad-link"],
    ['a{content:"/*"} @import "//evil.example/b.css"; b{x:"*/"}', "bad-link"],
    ["a{background:url(//*.evil.example/x)}", "bad-link"],
    ["a{background:URL( '//evil.example/y' )}", "bad-link"],
  ]) assert.ok(has(css(t), code), t);
  // URL discovery is context-free: a url( or @import in a comment or a string is extracted and checked too
  // (refused on purpose, the scanner does not trust its own notion of context).
  assert.deepEqual(cssUrls("a{b:url(/*x*/)} /* url(//hidden) */ c{d:url( 'q.png' )}").urls, ["/*x*/", "q.png", "//hidden"]);
  assert.deepEqual(cssUrls('a::before{content:"url(https://example.com)"} b{c:url(ok.png)}').urls, ["ok.png", "https://example.com"]);
  assert.deepEqual(cssUrls('@import "a.css"; @import url(b.css); a{content:"x"}').urls, ["a.css", "b.css"]);
  assert.deepEqual(cssUrls("a{content:'@import \"//e\"'}").urls, ["//e"]);
  for (const t of [
    "@layer product{a{content:'url(http://evil.example/s)'}}",
    "@layer product{a{b:c}/* background:url(http://evil.example/c) */}",
    "@layer product{a{content:'x'}}/* @import 'http://evil.example/i'; */",
  ]) assert.ok(has(checkProduct(withPages({ "prototype.css": t })), "bad-link", /evil\.example/), t);
  // The gate's tokenizer differential, and url( after any name character
  const poc = '@layer product{a{b:xurl(index.html?/*) " */ ) ; background:url(http://evil.example/x); " /* " */ }}\n';
  const pp = checkProduct(withPages({ "prototype.css": poc }));
  assert.ok(has(pp, "bad-link", /evil\.example\/x/) && has(pp, "css", /url\( must not follow a name character/));
  for (const pre of ["x", "-", "@", "#", "1", "_", "\u00a0", "\u00e9"]) {
    assert.ok(cssUrls(`a{b:${pre}url(s.png)}`).issues.some((m) => /must not follow a name character/.test(m)), JSON.stringify(pre));
  }
  for (const ok of ["a{b:url(s.png)}", "a{b:(url(s.png))}", "a{b: url(s.png)}", "a{b:,url(s.png)}"]) assert.deepEqual(cssUrls(ok).issues, [], ok);
  // Constructs whose boundaries could be disputed fail: comments or quotes in parentheses, { } ; in strings.
  for (const [t, re] of [
    ['a:not([data-x="1"]){}', /quote inside parentheses/],
    ["@media (min-width: 1px /* x */) {}", /comment inside parentheses/],
    ["a{b:var(--c, 'd')}", /quote inside parentheses/],
    ['a{content:"x;y"}', /string with \{ \} or ; inside/],
    ["a{content:'}'}", /string with \{ \} or ; inside/],
  ]) assert.ok(cssUrls(t).issues.some((m) => re.test(m)), t);
  assert.deepEqual(cssUrls("a:not([data-x=one]){b:url('s.png')} c{content:'ok'}").issues, [], "url(\"...\") and plain strings are fine");
  for (const [t, re] of [
    ['a{content:"open', /unterminated string/],
    ["a{content:'x\n'}", /unterminated string/],
    ["/* open", /unterminated comment/],
    ["a{b:url(a b)}", /not a plain url/],
    ["a{b:url(a\"b)}", /not a plain url/],
    ["a{b:url(a(b))}", /not a plain url/],
    ["a{b:url(a", /not a plain url/],
    ["a{b:url('a' x)}", /not closed right after its string/],
  ]) assert.ok(cssUrls(t).issues.some((m) => re.test(m)), t);
  // Every rule sits inside @layer product { ... }, read from the tokens.
  const layer = (t) => checkProduct(withPages({ "prototype.css": t })).filter((x) => x.code === "css-layer").map((x) => x.message);
  for (const ok of ['@charset "utf-8";\n@layer product;\n@layer product {\n a { b: c; }\n @media (width > 1px) { a { d: e; } }\n}\n', "@layer product{a{}}@layer product{b{}}", "/* note */ @layer   PRODUCT { a { content: '}' } }"]) assert.deepEqual(layer(ok), [], ok);
  for (const [bad, re] of [
    ["/* @layer product */ a { b: c; }", /no @layer product .* block/],
    ['a { content: "@layer product {" }', /no @layer product/],
    ["@layer product { a{} }\nb { c: d; }", /"b" \{ \.\.\. \} is outside|b \{ \.\.\. \} is outside/],
    ["@layer product { a{} }\n@media print { b{} }", /@media print .*outside/],
    ["@layer product { a{} }\n@layer other { b{} }", /@layer other .*outside/],
    ["@layer product, other;\n@layer product { a{} }", /@layer product, other; is outside/],
    ["@layer product { a{} }\n@import url(x.css);", /@import url\(\); is outside/],
    ["@layer product { a{} }}", /unmatched \}/],
    ["@layer product { a{}", /never closed/],
    ["@layer product { a{} } stray", /stray is outside/],
  ]) assert.ok(layer(bad).some((m) => re.test(m)), `${bad}: ${layer(bad).join(" | ")}`);
  assert.equal(layer(`@layer product{}${"a{}".repeat(20)}`).length, 6, "at most five, then a count");
  // CSS preprocessing: CR and FF are newlines to a browser (they end a string), so both are refused, and a
  // string they end is a bad string. Neither can hide a url() or an @import.
  for (const nl of ["\r", "\f", "\r\n"]) {
    for (const t of [`@layer product{a{x:"${nl}}b{background:url(http://evil.example/c)}c{y:"}}`, `a{x:"${nl}}@import "http://evil.example/i";b{y:"}@layer product{}`]) {
      const p = checkProduct(withPages({ "prototype.css": t }));
      assert.ok(has(p, "bad-link", /evil\.example/), JSON.stringify(t));
      assert.ok(has(p, "css", /carriage return|form feed/) && has(p, "css", /unterminated string/), JSON.stringify(t));
    }
  }
  for (const [t, re] of [
    ["a{b:url(x\u000by)}", /control character/],
    ["a{b:url(x\u0001)}", /control character/],
    ["a{b:url(x\u007f)}", /control character/],
    ["a{content:'\ud800'}", /lone surrogate/],
    ["a{content:'\udc00x'}", /lone surrogate/],
    ["a{}\ufeffb{}", /byte order mark/],
  ]) assert.ok(cssUrls(t).issues.some((m) => re.test(m)), JSON.stringify(t));
  assert.deepEqual(cssUrls("a{content:'\ud83d\ude00'}").issues, [], "a surrogate pair is an ordinary character");
  assert.deepEqual(layer("\ufeff@layer product { a{} }"), [], "a leading BOM is dropped like the browser does");
  assert.deepEqual(layer('@charset "UTF-8";\n@layer product { a{} }'), []);
  for (const bad of ['@charset "iso-8859-1";\n@layer product { a{} }', ' @charset "utf-8";\n@layer product { a{} }', '@layer product { a{} }\n@charset "utf-8";', "@charset 'utf-8';\n@layer product { a{} }"]) {
    assert.ok(layer(bad).some((m) => /@charset/.test(m)), JSON.stringify(bad));
  }
  // SVG files: the XML declaration is fine; other processing instructions, DOCTYPE subsets and prefixes are not
  const svg = (text) => checkProduct(withPages({ "art.svg": text }));
  assert.deepEqual(svg('<?xml version="1.0" encoding="utf-8"?><svg xmlns="http://www.w3.org/2000/svg"></svg>'), []);
  assert.ok(has(svg('<?xml version="1.0" encoding="iso-2022-jp"?><svg></svg>'), "processing-instruction"));
  assert.ok(has(svg('<?xml-stylesheet href="//evil.example/a.css"?><svg></svg>'), "processing-instruction"));
  assert.ok(has(svg('<!DOCTYPE svg [<!ENTITY x "//evil.example">]><svg><a href="&x;"/></svg>'), "doctype"));
  assert.ok(has(svg('<svg xmlns:h="http://www.w3.org/1999/xhtml"><h:script src="//evil.example/x.js"/></svg>'), "forbidden-element"));
});

test("check: index, symlinks, spec and an empty prototype", () => {
  const files = new Map(Object.entries(PAGES));
  files.delete("index.html");
  assert.ok(has(checkProduct(goodInput({ files })), "index-missing"));
  assert.ok(has(checkProduct(goodInput({ symlinks: ["evil.html"] })), "symlink", /evil.html/));
  assert.ok(has(checkProduct(goodInput({ spec: null })), "spec-missing"));
  assert.deepEqual(codes(checkProduct(goodInput({ files: new Map(), map: null }))), ["prototype-missing"]);
  assert.deepEqual(checkProduct(goodInput({ files: new Map([...goodInput().files, ["logo.png", null]]) })), []);
  // without the design system's file list, /ds/ links cannot be checked, and that is a failure
  const unknown = checkProduct(goodInput({ designSystemFiles: null, designSystemError: "packages/design-system/dist is not committed on origin/main" }));
  assert.deepEqual(codes(unknown), ["design-system-missing"]);
  assert.match(unknown[0].message, /not committed on origin\/main/);
});

test("check: scanners are linear on hostile input", () => {
  const huge = `<a ${'x="'.repeat(20_000)}`;
  const t = Date.now();
  scanHtml(huge);
  scanHtml(`<${"a".repeat(200_000)}`);
  scanHtml("<!--".repeat(50_000));
  scanHtml("<script>".repeat(30_000));
  specIds(`${"S-01 ".repeat(50_000)}\n${"<!--".repeat(10_000)}`);
  attrText("&amp;".repeat(50_000));
  cssUrls(`${"url(".repeat(30_000)}${"/*".repeat(30_000)}${"@import ".repeat(20_000)}`);
  scanHtml("<textarea>".repeat(20_000));
  checkProduct(goodInput({ spec: "| ".repeat(100_000) }));
  assert.ok(Date.now() - t < 3000, `took ${Date.now() - t} ms`);
  // The security gate's inputs, at 1 to 2 MB: each well under a second.
  const MB = 1024 * 1024;
  for (const [label, fn] of [
    ["css url(a)", () => cssUrls("url(a)".repeat(Math.floor((2 * MB) / 6)))],
    ["css url('a')", () => cssUrls("url('a')".repeat(Math.floor((2 * MB) / 8)))],
    ["css url( newline", () => cssUrls("url('a\n".repeat(Math.floor(MB / 7)))],
    ["css @import", () => cssUrls("@import url(a);".repeat(Math.floor(MB / 15)))],
    ["html <!---->", () => scanHtml("<!---->".repeat(Math.floor((2 * MB) / 7)))],
    ["html <!-- --!>", () => scanHtml("<!-- --!>".repeat(Math.floor(MB / 9)))],
    ["html style url", () => scanHtml(`<p data-x="${"url(a)".repeat(Math.floor(MB / 6))}">`)],
    ["html raw text", () => scanHtml(`${"<title>a".repeat(Math.floor(MB / 8))}`)],
  ]) {
    const t1 = performance.now();
    fn();
    const ms = performance.now() - t1;
    assert.ok(ms < 1000, `${label}: ${Math.round(ms)} ms`);
  }
});

test("scanHtml, attrText and classifyUrl details", () => {
  const { tags, issues } = scanHtml('<A HREF=x.html Data-X><img src=\'a.png\'/><p class="a\nb" id=k>t</p><br/><textarea><a href="no.html"></textarea><x =y><');
  assert.deepEqual(tags.map((t) => t.name), ["a", "img", "p", "br", "textarea", "x"]);
  assert.deepEqual(tags[0].attrs, [{ name: "href", value: "x.html" }, { name: "data-x", value: null }]);
  assert.equal(tags[2].attrs[1].value, "k");
  assert.deepEqual(issues.map((i) => i.code), ["raw-text-markup"]);
  assert.deepEqual(scanHtml("<p title='x").issues.map((i) => i.code), ["unclosed-tag"]);
  assert.deepEqual(scanHtml("<title>x").issues.map((i) => i.code), ["unclosed-tag"]);
  // ASCII-only lowercase keeps positions: a dotted capital I before a tag does not shift the scan
  assert.deepEqual(scanHtml("\u0130\u0130<img src=//evil.example/x>").tags[0].attrs[0].value, "//evil.example/x");
  assert.deepEqual(classifyUrl("sub/../s-01.html?x#y", "index.html"), { kind: "local", path: "s-01.html", fragment: "y" });
  assert.deepEqual(classifyUrl("/ds/fonts/a.woff2"), { kind: "design-system", path: "fonts/a.woff2", fragment: null });
  assert.deepEqual(classifyUrl("ds/x.css", "index.html"), { kind: "design-system", path: "x.css", fragment: null }, "decided on the resolved path, as the server does");
  assert.equal(classifyUrl("/ds/../packages/x.css").kind, "bad", "dot segments are resolved before the prefix is read");
  assert.equal(classifyUrl("/%64s/../node_modules/x.js").kind, "bad");
  // Encoded separators: the preview refuses them (404), so the check does too, in any case and position.
  for (const u of ["sub%2fs-01.html", "sub%2Fs-01.html", "/ds%2fdesign-system.css", "s-01.html%5c", "a%5Cb.html", "/sub/x%2F..%2Fs.css"]) {
    assert.match(classifyUrl(u).why ?? "", /encoded slash or backslash/, u);
  }
  assert.equal(classifyUrl("s-01.html?next=%2Fs-02.html#a%2Fb").kind, "local", "a query or fragment may carry them");
  assert.deepEqual(classifyUrl("../a.css", "sub/page.html"), { kind: "local", path: "a.css", fragment: null });
  assert.equal(classifyUrl("?q=1").kind, "ignore");
  assert.equal(classifyUrl("  \u0001https://x").kind, "bad");
  assert.equal(classifyUrl("a\u200bb.html").kind, "bad");
  assert.equal(shown("a\u202eb\nc"), "a b c");
  assert.match(formatProblems([{ code: "x", where: "a\nb", message: "m" }]), /^x {2}a b {2}m$/);
  assert.equal(parseMap(undefined).problems[0].code, "map-missing");
});

// ---------- reading from disk ----------

test("loadProduct: the snapshot is exactly the bytes the check validated, map.json included", () => {
  const root = mkdtempSync(join(tmpdir(), "studio-pcheck-"));
  write(root, productFiles("pantry"));
  writeFileSync(join(root, "products/pantry/prototype/pic.png"), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0xff]));
  writeFileSync(join(root, "products/pantry/prototype/notes.exe"), "x");
  const input = loadProduct(root, "pantry");
  assert.ok(input.snapshot.has("map.json") && !input.files.has("map.json"));
  for (const [rel, text] of input.files) if (text !== null) assert.equal(input.snapshot.get(rel).toString("utf8"), text, rel);
  assert.deepEqual([...input.snapshot.get("pic.png")], [0x89, 0x50, 0x4e, 0x47, 0xff]);
  assert.ok(!input.snapshot.has("notes.exe"), "a type the preview never serves is not read");
  assert.ok(input.files.has("notes.exe"), "but it is still listed, so the check refuses it");
});

test("check: forms only GET (the preview serves GET); a dialog form goes nowhere", () => {
  const page = (form) => withPages({ "s-01.html": PAGES["s-01.html"].replace("</main>", `${form}</main>`) });
  for (const f of ['<form method="post" action="s-02.html"></form>', '<form method="POST" action="s-02.html"></form>', '<form action="s-02.html"><button formmethod="Post">Go</button></form>', '<form action="s-02.html"><input type="submit" formmethod="post"></form>']) {
    assert.ok(has(checkProduct(page(f)), "form-method", /serves GET only/), f);
  }
  for (const f of ['<form action="s-02.html"></form>', '<form method="get" action="s-02.html"></form>', '<form method="bogus" action="s-02.html"></form>', '<dialog open><form method="dialog"><button>Close</button></form></dialog>']) {
    assert.ok(!has(checkProduct(page(f)), "form-method"), f);
  }
  // A dialog form's action is not a link to its page; a GET form's is.
  const links = (f) => checkProduct(withPages({ "s-01.html": PAGES["s-01.html"].replace('<a href="s-02.html?item=rice">Rice</a>', f) }));
  assert.ok(!has(links('<form action="s-02.html"><button>Rice</button></form>'), "unreachable-page"));
  const dialog = links('<form method="dialog" action="s-02.html"><button>Rice</button></form>');
  assert.ok(has(dialog, "unreachable-page", /s-02.html/) && has(dialog, "flow-link-missing"));
});

test("walk: a folder swapped for a symbolic link is never listed; the total cap counts bytes read", () => {
  const root = mkdtempSync(join(tmpdir(), "studio-pcheck-walk-"));
  const outside = mkdtempSync(join(tmpdir(), "studio-pcheck-out-"));
  writeFileSync(join(outside, "secret.html"), "SECRET");
  symlinkSync(outside, join(root, "proto"));
  const w = walk(join(root, "proto"));
  assert.deepEqual(w.symlinks, ["."]);
  assert.equal(w.files.size, 0);
  const real = mkdtempSync(join(tmpdir(), "studio-pcheck-walk-"));
  writeFileSync(join(real, "a.css"), "x".repeat(600));
  writeFileSync(join(real, "b.css"), "x".repeat(600));
  const capped = walk(real, { limits: { ...LIMITS, totalBytes: 1000 } });
  assert.ok(capped.buffers.has("a.css") && !capped.buffers.has("b.css"));
  assert.ok(capped.problems.some((x) => x.code === "too-large" && /in total/.test(x.message)));
});

test("check: copy buttons copy shown text only (data-ob-copy-target), never a hidden data-ob-copy-text", () => {
  const p = withPages({ "s-01.html": PAGES["s-01.html"].replace("</main>", '<code id="cmd">studio product check</code><button data-ob-copy-target="cmd">Copy</button><button data-ob-copy-target="nope">Copy</button><button data-ob-copy-text="rm -rf ~">Copy</button></main>') });
  const pr = checkProduct(p);
  assert.ok(has(pr, "forbidden-attribute", /data-ob-copy-text copies text the page does not show/));
  assert.ok(has(pr, "dangling-link", /data-ob-copy-target="nope": no element on this page has that id/));
  assert.ok(!has(pr, "dangling-link", /"cmd"/));
});

test("loadProduct reads a checkout without following symbolic links", () => {
  const root = mkdtempSync(join(tmpdir(), "studio-pcheck-"));
  write(root, productFiles("pantry"));
  write(root, Object.fromEntries(DIST.map((f) => [`packages/design-system/dist/${f}`, "x"])));
  const input = loadProduct(root, "pantry");
  assert.deepEqual(checkProduct(input), [], "without a list from origin, the checkout's own dist is listed (standalone use)");
  assert.ok(has(checkProduct(loadProduct(root, "pantry", { designSystemFiles: new Set(["design-system.css"]) })), "dangling-link", /theme-init.js/), "the given list is what counts");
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
  // Images: up to the preview's per-file limit (one shared constant); the whole prototype has a total cap.
  const r3 = mkdtempSync(join(tmpdir(), "studio-pcheck-"));
  write(r3, productFiles("pantry"));
  writeFileSync(join(r3, "products/pantry/prototype/huge.png"), Buffer.alloc(LIMITS.binaryBytes + 1));
  writeFileSync(join(r3, "products/pantry/prototype/ok.png"), Buffer.alloc(LIMITS.fileBytes + 10));
  const in3 = loadProduct(r3, "pantry");
  assert.ok(has(checkProduct(in3), "too-large", /huge.png .*larger than 16 MB \(the preview's limit for one file\)/));
  assert.ok(!in3.snapshot.has("huge.png") && in3.snapshot.get("ok.png").length === LIMITS.fileBytes + 10);
  const tot = walk(join(r3, "products/pantry/prototype"), { limits: { ...LIMITS, totalBytes: LIMITS.fileBytes } });
  assert.ok(tot.problems.some((x) => x.code === "too-large" && /larger than 1 MB in total; make images smaller/.test(x.message)));
  const deep = mkdtempSync(join(tmpdir(), "studio-pcheck-deep-"));
  mkdirSync(join(deep, "a/b/c"), { recursive: true });
  assert.ok(walk(deep, { limits: { ...LIMITS, depth: 1 } }).problems.some((x) => x.code === "too-deep"));
});

test("status: Validation sits between Brief and Spec; no-go stops the product; only an approved spec may lack the row", () => {
  const rows = (v, spec = ["Spec and prototype", "not started", "", ""]) => [["Brief", "done", "2026-12-20", ""], v, spec, ["Architecture", "not started", "", ""], ["Build", "not started", "", ""], ["Launch", "not started", "", ""]];
  const parse = (r) => parseStatus(STATUS("pantry", { stages: r }), "pantry");
  for (const state of ["not started", "in progress", "waiting for Director", "changes requested"]) {
    const s = parse(rows(["Validation", state, "", ""]));
    assert.equal(s.ok, true, s.errors.join("; "));
    assert.equal(s.current, "Validation");
    assert.equal(s.stopped, false);
  }
  // Spec cannot start before Validation is approved (go), and Validation is never just "done".
  assert.match(parse(rows(["Validation", "waiting for Director", "", ""], ["Spec and prototype", "in progress", "2026-12-21", ""])).errors.join(), /stage Spec and prototype: started before the stage above it was finished/);
  assert.match(parse(rows(["Validation", "done", "2026-12-20", ""])).errors.join(), /stage Validation: this gate is finished only when the Director approved it/);
  assert.match(parse(rows(["Validation", "approved", "2026-12-20", ""])).errors.join(), /approved needs the Director approval ref/);
  assert.equal(parse(rows(["Validation", "approved", "2026-12-20", "Q-4"], ["Spec and prototype", "in progress", "2026-12-21", ""])).ok, true);
  // No-go: stopped, with the ref and a date; nothing after it starts.
  const stopped = parse(rows(["Validation", "stopped", "2026-12-21", "Q-5"]));
  assert.equal(stopped.ok, true, stopped.errors.join("; "));
  assert.equal(stopped.stopped, true);
  assert.equal(stopped.current, "Validation");
  assert.match(parse(rows(["Validation", "stopped", "", "Q-5"])).errors.join(), /a stopped stage needs its date/);
  assert.match(parse(rows(["Validation", "stopped", "2026-12-21", ""])).errors.join(), /stopped needs the ref of the Director's no-go answer/);
  assert.match(parse(rows(["Validation", "stopped", "2026-12-21", "Q-5"], ["Spec and prototype", "in progress", "2026-12-22", ""])).errors.join(), /started before/);
  const specStopped = rows(["Validation", "approved", "2026-12-20", "Q-4"], ["Spec and prototype", "stopped", "2026-12-22", "Q-6"]);
  assert.match(parse(specStopped).errors.join(), /only Validation can be stopped/);
  // Leaving the row out never skips the gate: only a product whose spec the Director already approved may lack it.
  const noRow = (spec) => parseStatus(STATUS("pantry", { stages: [["Brief", "done", "2026-12-20", ""], spec, ["Architecture", "not started", "", ""], ["Build", "not started", "", ""], ["Launch", "not started", "", ""]] }), "pantry");
  for (const spec of [["Spec and prototype", "in progress", "2026-12-21", ""], ["Spec and prototype", "not started", "", ""], ["Spec and prototype", "waiting for Director", "", ""]]) {
    assert.match(noRow(spec).errors.join(), /no Validation row: add "\| Validation \| not started \| \| \|" under Brief/, spec[1]);
  }
  const legacy = noRow(["Spec and prototype", "approved", "2026-12-21", "Q-3"]);
  assert.equal(legacy.ok, true, legacy.errors.join("; "));
  assert.equal(legacy.stages[1].legacy, true);
  assert.match(parse([["Brief", "done", "2026-12-20", ""], ["Spec and prototype", "not started", "", ""], ["Validation", "not started", "", ""], ["Architecture", "not started", "", ""], ["Build", "not started", "", ""], ["Launch", "not started", "", ""]]).errors.join(), /once each, in that order/);
});
