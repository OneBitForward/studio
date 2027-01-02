import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { inline, renderDocument } from "../dashboard/doc-render.js";
import { renderDocument as viaResearchView } from "../dashboard/research-view.js";

const R = (t) => renderDocument(t, { max: Infinity });

test("doc-render: research-view still exports the same renderer", () => {
  assert.equal(viaResearchView, renderDocument);
});

test("inline code: escaped, nothing formatted inside, double backticks", () => {
  assert.equal(inline("the `reminders` tracker"), "the <code>reminders</code> tracker");
  assert.equal(inline("`**a** <b> https://x.com`"), "<code>**a** &lt;b&gt; https://x.com</code>");
  assert.equal(inline("``a ` b``"), "<code>a ` b</code>");
  assert.equal(inline("`` `x` ``"), "<code>`x`</code>");
  assert.equal(inline("a ` b"), "a ` b", "an unclosed backtick stays text");
  assert.equal(inline("`a` and ``b``"), "<code>a</code> and <code>b</code>");
});

test("bold and emphasis; snake_case, placeholders and paths are not mangled", () => {
  assert.equal(inline("**b** and __c__"), "<strong>b</strong> and <strong>c</strong>");
  assert.equal(inline("*e* and _f_"), "<em>e</em> and <em>f</em>");
  assert.equal(inline("***x***"), "<em><strong>x</strong></em>");
  assert.equal(inline("**bold *and em* here**"), "<strong>bold <em>and em</em> here</strong>");
  assert.equal(inline("a snake_case_name and __init__py_x"), "a snake_case_name and __init__py_x");
  assert.equal(inline("run studio product check <name> now"), "run studio product check &lt;name&gt; now");
  assert.equal(inline("<product_name> and <a_b>"), "&lt;product_name&gt; and &lt;a_b&gt;");
  assert.equal(inline("see src/*.js and lib/*.js and **/*.md"), "see src/*.js and lib/*.js and **/*.md");
  assert.equal(inline("2 * 3 * 4"), "2 * 3 * 4");
  assert.equal(inline("a * b and c"), "a * b and c");
  assert.equal(inline("**`code` bold**"), "<strong><code>code</code> bold</strong>");
  assert.equal(inline("\\*not\\* em"), "*not* em");
  assert.equal(inline("*a _b* c_"), "<em>a _b</em> c_", "crossing pairs stay balanced");
  assert.equal(inline("**https://a.example.com/x**"), '<strong><a class="ob-link" href="https://a.example.com/x" rel="noopener noreferrer nofollow" target="_blank">https://a.example.com/x</a> <span class="muted small">(a.example.com)</span></strong>');
});

test("relative Markdown links show their label; other link forms stay text", () => {
  assert.equal(inline("[brief.md](brief.md)"), "brief.md");
  assert.equal(inline("[the **brief**](../a/brief.md)"), "the <strong>brief</strong>");
  assert.doesNotMatch(inline("[x](javascript:alert(1))"), /<a /);
  assert.doesNotMatch(inline("[x](//evil.example.com)"), /<a /);
  assert.doesNotMatch(inline("[x](data:text/html,<b>)"), /<a /);
});

test("headings 1-6, spacing classes live in CSS; paragraphs; rules", () => {
  const html = R("# One\nText right under.\n## Two\n### Three\n#### Four\n##### Five\n###### Six\n####### Seven\n#Nope\n---\n***\n_ _ _");
  assert.match(html, /<h2>One<\/h2>\n<p>Text right under\.<\/p>\n<h3>Two<\/h3>\n<h4>Three<\/h4>\n<h5>Four<\/h5>\n<h6>Five<\/h6>\n<h6>Six<\/h6>/);
  assert.match(html, /<p>####### Seven #Nope<\/p>/);
  assert.equal((html.match(/<hr>/g) ?? []).length, 3);
  assert.match(R("## Title ##"), /<h3>Title<\/h3>/);
  const css = readFileSync(new URL("../dashboard/lifecycle.css", import.meta.url), "utf8");
  assert.match(css, /\.lc-research__doc > :is\(h2, h3, h4, h5, h6\) \+ \* \{ margin-block-start: var\(--ob-space-2\)/, "a visible gap under every heading");
});

test("lists: bullets, numbers, nesting, wrapped lines, tasks", () => {
  const html = R("- one\n  wraps here\n- two\n  - nested a\n  - nested b\n- three\n\n1. first\n2. second\n\n3. third\n\n- [ ] todo\n- [x] done\n- [X] done too\n- [ ]not a task");
  assert.match(html, /<ul><li>one wraps here<\/li><li>two<ul><li>nested a<\/li><li>nested b<\/li><\/ul><\/li><li>three<\/li><\/ul>/);
  assert.match(html, /<ol><li>first<\/li><li>second<\/li><li>third<\/li><\/ol>/);
  assert.match(html, /<li class="lc-doc__task"><span class="lc-doc__box" aria-hidden="true">\u2610<\/span><span class="ob-visually-hidden">To do: <\/span>todo<\/li>/);
  assert.match(html, /\u2611<\/span><span class="ob-visually-hidden">Done: <\/span>done<\/li>/);
  assert.match(html, /<li>\[ \]not a task<\/li>/);
  assert.match(R("3. a\n4. b"), /<ol start="3">/);
  assert.match(R("* star\n+ plus"), /<ul><li>star<\/li><li>plus<\/li><\/ul>/);
  assert.match(R("text\n2027. not a list"), /<p>text 2027\. not a list<\/p>/);
  assert.match(R("text\n- interrupts"), /<p>text<\/p>\n<ul><li>interrupts/);
  assert.equal((R("- a\n - b\n  - c\n   - d\n    - e\n     - f").match(/<ul>/g) ?? []).length <= 6, true);
});

test("fenced code blocks: literal, scrollable inside the design system's code block, no formatting", () => {
  const html = R("Before\n\n```js\nconst a = `x` ** 2; <b>hi</b>\n\n  indented\n```\nAfter\n\n~~~\ntilde\n~~~\n\n```\nnever closed");
  assert.match(html, /<div class="ob-code lc-doc__code"><pre class="ob-code__pre" tabindex="0" role="region" aria-label="Code block"><code>const a = `x` \*\* 2; &lt;b&gt;hi&lt;\/b&gt;\n\n  indented<\/code><\/pre><\/div>/);
  assert.match(html, /<p>After<\/p>/);
  assert.match(html, /<code>tilde<\/code>/);
  assert.match(html, /<code>never closed<\/code>/);
  assert.doesNotMatch(R("```\n<!-- kept -->\n```"), /<!--/);
  assert.match(R("```\n<!-- kept -->\n```"), /&lt;!-- kept --&gt;/, "a comment inside code is shown as code");
});

test("tables: a real table in a scroll wrapper; alignment; pipes; short rows", () => {
  const html = R("| Field | Value | N |\n| --- | :---: | ---: |\n| a | `b\\|c` d | **3** |\n| short |\n\nafter");
  assert.match(html, /<div class="ob-table-scroll" role="region" tabindex="0" aria-label="Table"><table class="ob-table lc-doc__table"><thead><tr><th scope="col">Field<\/th><th scope="col" class="lc-doc__al-c">Value<\/th><th scope="col" class="lc-doc__al-r">N<\/th><\/tr><\/thead>/);
  assert.match(html, /<td>a<\/td><td class="lc-doc__al-c"><code>b\|c<\/code> d<\/td>/);
  assert.match(html, /<strong>3<\/strong>/);
  assert.match(html, /<td>short<\/td><td class="lc-doc__al-c"><\/td><td class="lc-doc__al-r"><\/td>/);
  assert.match(html, /<\/table><\/div>\n<p>after<\/p>/);
  assert.doesNotMatch(R("a | b\nnot a table"), /<table/);
  assert.doesNotMatch(R("| a | b |\n| --- |\n| 1 | 2 |"), /<table/, "column counts must agree");
  assert.match(R("| a |\n| --- |\n| x |"), /<table/);
});

test("blockquotes, HTML comments", () => {
  assert.match(R("> one\n> two\n>\n> - item\n> **b**"), /<blockquote class="lc-research__header"><p>one two<\/p><ul><li>item <strong>b<\/strong><\/li><\/ul><\/blockquote>/);
  const M = (n) => `<span class="muted small">Comment not shown \\(${n} characters\\)</span>`;
  assert.match(R("before <!-- hidden --> after"), new RegExp(`<p>before ${M(15)} after</p>`), "a comment is never hidden silently");
  assert.doesNotMatch(R("before <!-- hidden --> after"), /hidden/);
  const multi = R("a\n<!--\nmulti\nline\n-->\nb");
  assert.doesNotMatch(multi, /multi|&lt;!--/);
  assert.match(multi, new RegExp(M(19)));
  assert.match(R("<!-- only -->"), new RegExp(`^<p>${M(13)}</p>$`));
  assert.match(R("<!-- a --> x <!-- b -->"), /Comment not shown \(10 characters\)[^]*Comment not shown \(10 characters\)/, "one marker per comment");
  const far = R(`<!-- start\n${"x\n".repeat(250)}-->\nreal text`);
  assert.match(far, /&lt;!-- start/, "a comment not closed within 200 lines stays text");
  assert.match(far, /real text/);
  assert.equal(inline("\uE0005\uE001"), "\uE0005\uE001".replace(/^|$/g, ""), "inline() never makes a marker");
  assert.doesNotMatch(R("\uE000999\uE001 forged"), /Comment not shown/, "the source cannot forge a marker");
  assert.match(R("a <!-- never closed\nb"), /&lt;!-- never closed/, "an unclosed comment is text, not a way to hide the rest");
  assert.match(R("> > > > > > deep"), /&gt;/, "quote depth is bounded");
});

test("every piece of source markup comes out inert", () => {
  const evil = '<script>alert(1)</script> <img src=x onerror=alert(1)> javascript:alert(1)';
  const html = R(`# ${evil}\n\n\`${evil}\` **${evil}** *${evil}*\n\n| ${evil} | b |\n| --- | --- |\n| \`${evil}\` | **${evil}** |\n\n\`\`\`\n${evil}\n\`\`\`\n\n- ${evil}\n> ${evil}\n[${evil}](x.md)\n`);
  assert.doesNotMatch(html, /<script|<img|onerror=alert\(1\)>/i);
  assert.doesNotMatch(html, /href="javascript/i);
  assert.doesNotMatch(html.replace(/<(?:\/?(?:h\d|p|ul|ol|li|code|pre|div|table|thead|tbody|tr|th|td|strong|em|blockquote|hr|span|a)\b)[^>]*>/g, ""), /</, "only the renderer's own tags");
  // Attribute injection through a link address cannot close the attribute.
  assert.doesNotMatch(R('https://e.example.com/" onmouseover="x'), /" onmouseover/);
});

test("linear time on hostile lines", () => {
  const cases = ["`".repeat(50000), "*".repeat(50000), "_".repeat(50000), "`a".repeat(25000), "*a ".repeat(20000), "*a_".repeat(20000), "a* ".repeat(20000), "[".repeat(50000), "[a](".repeat(10000), "| a ".repeat(10000), "http://".repeat(7000), "https://a.example.com/" + "!".repeat(50000) + "x", "**a_".repeat(12000) + "*_".repeat(12000), "<!--".repeat(12000), "- ".repeat(25000), "> ".repeat(25000), "\\".repeat(50000), " ".repeat(50000) + "#", "#".repeat(50000), "`a``b```c````d".repeat(4000)];
  for (const c of cases) {
    const t0 = Date.now();
    R(`${c}\n${c}`);
    renderDocument(`${c}\n${c}`, { max: 100000 });
    assert.ok(Date.now() - t0 < 1500, `${c.slice(0, 12)}... took ${Date.now() - t0} ms`);
  }
  const many = Array.from({ length: 20000 }, (_, i) => `- item ${i} \`c\` **b**`).join("\n");
  const t0 = Date.now();
  R(many);
  assert.ok(Date.now() - t0 < 2000);
});

test("the product templates render with nothing left raw", () => {
  const dir = new URL("../templates/product/", import.meta.url);
  const vars = { title: "Reminders", name: "reminders", character: "calm", accent: "blue", branch: "kickoff/reminders", date: "2027-01-01" };
  for (const f of readdirSync(dir).filter((x) => x.endsWith(".md"))) {
    const src = readFileSync(new URL(f, dir), "utf8").replace(/\{\{(\w+)\}\}/g, (_, k) => vars[k] ?? "");
    const html = R(src);
    const prose = html.replace(/<pre[^]*?<\/pre>/g, "").replace(/<[^>]*>/g, " ");
    for (const raw of [/`/, /\*\*/, /\| ?---/, /^#{1,6} /m, /<!--|&lt;!--/, /\]\(/, /^\s*- /m]) assert.doesNotMatch(prose, raw, `${f}: ${raw} shown raw`);
    assert.match(html, /<h2>/, f);
    if (f === "STATUS.md") {
      assert.match(html, /The stage tracker for <code>reminders<\/code>\./);
      assert.match(html, /<table class="ob-table lc-doc__table">/);
      assert.equal((html.match(/<table/g) ?? []).length, 2);
      assert.match(html, /<h3>Decisions<\/h3>\n<p>/);
    }
    if (f === "spec.md") assert.match(html, /<div class="ob-code lc-doc__code">/);
    if (f === "brief.md") assert.match(html, /<a|STATUS\.md/);
  }
});

test("comment markers inside inline code stay code; escaped backticks are literal", () => {
  assert.equal(R("use `<!-- x -->` here"), "<p>use <code>&lt;!-- x --&gt;</code> here</p>");
  assert.equal(R("use ``<!-- x ``` -->`` here"), "<p>use <code>&lt;!-- x ``` --&gt;</code> here</p>");
  assert.match(R("`a` <!-- c --> `b`"), /<code>a<\/code> <span[^>]*>Comment not shown \(10 characters\)<\/span> <code>b<\/code>/);
  assert.equal(inline("a \\`b\\` c"), "a `b` c");
  assert.equal(inline("\\`x` y"), "`x` y");
  assert.equal(inline("`a\\` b"), "<code>a\\</code> b", "inside a span a backslash is just a character");
  assert.equal(inline("\\``` x"), "``` x");
});

test("tables are bounded; the output budget holds for every construct", () => {
  const t0 = Date.now();
  const bomb = "|" + "a|".repeat(1990) + "\n|" + "-|".repeat(1990) + "\n" + "|x\n".repeat(60000);
  const html = R(bomb);
  assert.ok(html.length < 2_100_000 && Date.now() - t0 < 3000, `${html.length} bytes, ${Date.now() - t0} ms`);
  assert.doesNotMatch(html, /<table/, "more than 30 columns is not a table");
  const wide = R(`|${"a|".repeat(30)}\n|${"-|".repeat(30)}\n${"|x\n".repeat(5000)}`);
  assert.equal((wide.match(/<tr>/g) ?? []).length, 1 + Math.floor(20000 / 30));
  assert.match(wide, /Table cut short: 4334 more rows not shown/);
  const small = "| a | b |\n| - | - |\n" + Array.from({ length: 20 }, (_, i) => `| r${i} | ${i} |`).join("\n");
  const sh = R(small);
  assert.equal((sh.match(/<tr>/g) ?? []).length, 21);
  assert.doesNotMatch(sh, /cut short/);
  // Other constructs: a tiny budget stops every kind of block with a visible note.
  for (const src of ["- a\n".repeat(3000), "> q\n>\n".repeat(3000), "# h\n\n".repeat(3000), "```\n" + "x\n".repeat(3000) + "```", "para\n\n".repeat(3000), "***\n".repeat(3000)]) {
    const out = renderDocument(src, { max: Infinity, budget: 5000 });
    assert.match(out, /Document cut short here\./);
    assert.ok(out.length < 80000, `${out.length}`);
  }
  assert.doesNotMatch(R("# small\n\ntext"), /cut short/);
  const big = R("- x `c` **b** *e* https://a.example.com/p\n".repeat(6000));
  assert.ok(big.length < 2_200_000);
});

test("a document at the reader's size limit is not cut short by the source limit", () => {
  const text = "A line of plain text in a long document.\n\n".repeat(Math.floor((600 * 1024) / 42));
  assert.ok(text.length > 500000);
  const html = renderDocument(text, { max: Infinity });
  assert.doesNotMatch(html, /cut short/);
  assert.equal((html.match(/<p>/g) ?? []).length, Math.floor((600 * 1024) / 42));
});

test("a renderer failure gives a plain note, not an exception", () => {
  const bad = { toString() { throw new Error("boom"); } };
  assert.match(renderDocument(bad), /could not be shown here/);
});

// Output bounded at the source: every repro stays within the budget plus a small fixed overhead, quickly, with valid tags.
const BUDGET = 2_000_000;
const balanced = (html) => {
  const stack = [];
  for (const m of html.matchAll(/<(\/?)([a-z0-9]+)\b[^>]*>/g)) {
    if (["hr", "br"].includes(m[2])) continue;
    if (m[1]) assert.equal(stack.pop(), m[2], `unbalanced near ${m[0]}`);
    else stack.push(m[2]);
  }
  assert.equal(stack.length, 0, `unclosed: ${stack.join(",")}`);
};
const REPROS = {
  "900k bare URLs": "http://a ".repeat(900000),
  "URL list items": ("- " + "http://a ".repeat(440) + "\n").repeat(1900),
  "URL quote lines": ("> " + "http://a ".repeat(440) + "\n").repeat(1900),
  "7M ampersands": "&".repeat(7e6),
  "247 KB of URLs": "https://a.example.com/x ".repeat(10300),
  "quotes in code": "<".repeat(600000),
  "nested list": Array.from({ length: 60000 }, (_, i) => `${" ".repeat(i % 8)}- \`c\` **b** http://a.example.com`).join("\n"),
  "deep quotes": ("> > > > " + "&<\"'".repeat(50) + "\n").repeat(2500),
  "code block": "```\n" + "&\"<\n".repeat(200000) + "```",
  "table cells": "|a|b|\n|-|-|\n" + "|&&&&&&&&&&&&&&&&&&&&&&&&&&&&|<<<<<<<<<<<<<<<<<<<<<<<<<<<|\n".repeat(9000),
  "task items": "- [x] a\n".repeat(60000),
  "quote wrappers": "> a\n\n".repeat(60000),
  "unclosed comments": ("<!-- x ".repeat(560) + "\n").repeat(2000),
};
test("the output is bounded by the budget while it is built, for every repro", () => {
  for (const [name, src] of Object.entries(REPROS)) {
    const t0 = Date.now();
    const html = renderDocument(src, { max: Infinity });
    const ms = Date.now() - t0;
    assert.ok(html.length <= BUDGET + 4096, `${name}: ${html.length} bytes`);
    assert.ok(ms < 3000, `${name}: ${ms} ms`);
    assert.doesNotMatch(html, /[\uE000\uE001]/, name);
    balanced(html);
    if (src.length > 1024 * 1024) assert.match(html, /Document cut short here\./, name);
  }
  // A small budget: blocks of every kind stop within it and close their tags.
  for (const [name, src] of Object.entries({ list: "- a `c` **b** http://a.example.com\n".repeat(2000), table: "|a|b|\n|-|-|\n" + "|x|y|\n".repeat(2000), quote: "> a\n> - b\n".repeat(2000), nested: "- a\n  - b\n    - c\n      - d\n".repeat(500), code: "```\n" + "line\n".repeat(5000) + "```", text: "word ".repeat(20000) })) {
    const html = renderDocument(src, { max: Infinity, budget: 3000 });
    assert.ok(html.length <= 3000 + 4096, `${name}: ${html.length}`);
    assert.match(html, /Document cut short here\./, name);
    balanced(html);
  }
});

test("links are capped per document; a link is never cut in half", () => {
  const html = R("https://a.example.com/x ".repeat(800));
  assert.equal((html.match(/<a /g) ?? []).length, 500);
  balanced(html);
});

test("comment scan is linear; a comment inside a code block in a quote is shown as code", () => {
  for (const src of [("<!-- x ".repeat(560) + "\n").repeat(2000), ("<!-- x\n").repeat(70000), "<!--\n".repeat(100000) + "x".repeat(200000) + "\n-->"]) {
    const t0 = Date.now();
    renderDocument(src, { max: Infinity });
    assert.ok(Date.now() - t0 < 1500, `${Date.now() - t0} ms`);
  }
  const html = R("> ```\n> <!-- kept -->\n> ```\n> <!-- gone -->\n\n```\n<!-- plain -->\n```\n\n`a\n<!-- across --> b`");
  assert.match(html, /<code>&lt;!-- kept --&gt;<\/code>/);
  assert.match(html, /<code>&lt;!-- plain --&gt;<\/code>/);
  assert.match(html, /Comment not shown \(13 characters\)/);
  assert.doesNotMatch(html, /[\uE000\uE001]/);
});

test("no private marker reaches the output, whatever the source holds", () => {
  const src = "\uE000 5\uE001 <!-- a --> `x <!-- b\nc --> y` [l](a<!--c-->b) https://a.example.com/<!-- q -->z\n| <!-- t --> | b |\n|-|-|\n| \uE0003\uE001 | <!-- c --> |\n- <!-- li -->\n# <!-- h -->\n```\n<!-- f -->\n\uE000\n```";
  assert.doesNotMatch(R(src), /[\uE000\uE001]/);
  assert.doesNotMatch(renderDocument(src, { max: 5 }), /[\uE000\uE001]/);
});

test("link labels are not autolinked; their output is counted", () => {
  const html = R("[https://a.example.com/x](rel/path.md) ".repeat(800));
  assert.equal((html.match(/<a /g) ?? []).length, 0);
  balanced(html);
  assert.match(html, /https:\/\/a\.example\.com\/x/, "the label text stays visible");
  const big = renderDocument("[**a** `b` https://a.example.com/x](p.md) ".repeat(20000), { max: Infinity });
  assert.ok(big.length <= 2_000_000 + 4096, `${big.length}`);
});
