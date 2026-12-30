// The Console on the design system's renderers (html.mjs): hostile text through check titles, details,
// fixes, names and repository names; commands the copy button must refuse; and the guards that notice
// an upstream markup change instead of producing broken pages.
import { test } from "node:test";
import assert from "node:assert/strict";
import { codeBlock, copyName, icon, badge, SPRITE_HTML, ds } from "../dashboard/ui.js";
import { checkHtml, checkRow, filterTiles, normaliseChecks, checkGroups, REPO_GROUPS } from "../dashboard/health-ui.js";
import { navMenu, unauthorizedPage, layout } from "../dashboard/pages.js";
import { machinePage, repoPage } from "../dashboard/health-pages.js";

const HOSTILE = `"><script>alert(1)</script><img src=x onerror=alert(2)>'&`;
const ESCAPED = "&quot;&gt;&lt;script&gt;alert(1)&lt;/script&gt;&lt;img src=x onerror=alert(2)&gt;&#39;&amp;";
// No raw markup from the hostile text: no script or img element, no event handler attribute in any tag.
// (Attribute values are blanked first: an escaped value cannot end its quotes, so text inside is inert.)
const clean = (html) => !/<script(?! src="\/(?:vendor\/design-system\/[a-z-]+|app)\.js")|<img/i.test(html) && !/<[^>]*\son[a-z]+=/i.test(html.replace(/="[^"]*"/g, '=""'));

test("check rows: hostile titles, details, catalogue text, fixes, steps, names and links are escaped by the renderers", () => {
  const [c] = normaliseChecks([{ id: HOSTILE, group: HOSTILE, status: "fail", title: HOSTILE, detail: HOSTILE, fix: `chmod 600 ${HOSTILE}`, manual: true }]);
  const html = checkRow(c, { what: HOSTILE, why: HOSTILE, how: HOSTILE }, { cli: "~/s/bin/studio" });
  assert.ok(clean(html), html);
  assert.ok(html.includes(`<span class="ob-check__title">${ESCAPED}</span><span class="studio-check__detail">${ESCAPED}</span>`));
  assert.ok(html.includes(`data-key="${ESCAPED}"`));
  assert.equal((html.match(/<span class="ob-check__title">/g) || []).length, 1, "a title that looks like markup cannot forge an anchor");
  const repo = normaliseChecks([{ id: "x", status: "warn", title: "t", fix: { steps: [HOSTILE], copy: [HOSTILE, "ok-name"], command: `gh ${HOSTILE}`, url: `https://github.com/a/b"><script>`, links: [{ url: "javascript:alert(1)", label: HOSTILE }, { url: "https://github.com/a/b", label: HOSTILE }] } }], "repo")[0];
  const r = checkRow(repo, {}, {});
  assert.ok(clean(r), r);
  assert.ok(r.includes(`<ol class="studio-steps"><li>${ESCAPED}</li></ol>`));
  assert.ok(!r.includes("javascript:"));
  assert.match(r, /aria-label="Copy ok-name"/);
  // groups with hostile names
  const groups = checkGroups(normaliseChecks([{ id: "a", group: HOSTILE, status: "pass", title: "t" }]));
  assert.ok(clean(groups));
  assert.match(groups, /<h2 class="ob-check-group__title" id="g-[A-Za-z0-9_-]+">/);
  // a whole page with hostile repository data
  const page = repoPage(HOSTILE, { repo: HOSTILE, kind: "product", checks: [{ id: HOSTILE, status: "fail", title: HOSTILE, detail: HOSTILE, fix: { steps: ["s"], command: HOSTILE } }] }, { csrf: "t" }, {}, { at: 1 });
  assert.ok(clean(page));
  const machine = machinePage({ version: HOSTILE, os: HOSTILE, checks: [{ id: "a", group: "machine", status: "warn", title: HOSTILE, detail: HOSTILE, fix: HOSTILE }] }, { csrf: "t" });
  assert.ok(clean(machine));
});

test("check rows: every status, the trailing Needs you badge, and a fix with no catalogue text", () => {
  for (const [status, badgeClass, word] of [["pass", "success", "Pass"], ["warn", "warning", "Warning"], ["fail", "danger", "Fail"], ["needs-you", "info", "Needs you"], ["info", "", "Info"], ["weird", "", "Info"]]) {
    const [c] = normaliseChecks([{ id: "a", status, title: "t" }]);
    const html = checkHtml(c);
    assert.match(html, new RegExp(`<summary class="ob-check__summary"><span class="ob-badge${badgeClass ? ` ob-badge--${badgeClass}` : ""}"><svg class="ob-icon" aria-hidden="true"><use href="#ob-icon-[a-z]+"/></svg>${word}</span>`), status);
    assert.match(html, /No further details\./);
  }
  const [manual] = normaliseChecks([{ id: "a", status: "warn", title: "t", manual: true }]);
  assert.match(checkHtml(manual), /<span class="ob-check__meta"><span class="ob-badge ob-badge--info">[^]*Needs you/);
  const [needs] = normaliseChecks([{ id: "a", status: "needs-you", title: "t" }]);
  assert.doesNotMatch(checkHtml(needs), /ob-check__meta/, "no second Needs you badge");
  // A fix without catalogue text replaces "No further details" with the fix section.
  const [fixOnly] = normaliseChecks([{ id: "a", status: "fail", title: "t", fix: "run: gh auth login" }]);
  const html = checkHtml(fixOnly, {}, {});
  assert.doesNotMatch(html, /No further details/);
  assert.match(html, /<div class="ob-check__section"><h3 class="ob-check__heading">How to fix it<\/h3><div class="ob-command ob-command--wrap">/);
  assert.match(html, /\n {2}<\/div>\n<\/details>$/);
  const [info] = normaliseChecks([{ id: "a", status: "info", title: "t", fix: "studio doctor" }]);
  assert.match(checkHtml(info), /What you can do/);
  const [linksOnly] = normaliseChecks([{ id: "a", status: "pass", title: "t", fix: { url: "https://github.com/a/b/settings" } }], "repo");
  assert.match(checkHtml(linksOnly), /<div class="ob-check__section"><p class="ob-cluster"><a class="ob-link" href="https:\/\/github\.com\/a\/b\/settings"/);
});

test("commands the copy button would not copy faithfully are shown without Copy, with a warning", () => {
  for (const bad of ["gh auth login\u202e", "rm -rf /\u200b", "echo a\nrm -rf ~", "echo a\n", "a\u0007b", "x\u2800"]) {
    const html = codeBlock(bad, { label: "Fix" });
    assert.doesNotMatch(html, /ob-copy|data-ob-copy/, JSON.stringify(bad));
    assert.match(html, /^<div class="ob-code ob-code--wrap studio-uncopyable">/);
    assert.match(html, /has hidden characters or more than one line, so it has no Copy button/);
  }
  assert.match(codeBlock("studio doctor", { note: HOSTILE }), new RegExp(`<p class="studio-code__note">${ESCAPED.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}</p></div>$`));
  assert.match(codeBlock(undefined), /data-ob-copy-source><\/code>/, "an empty command still renders");
  // names: refused text keeps the name visible, without the button
  assert.doesNotMatch(copyName("name\u202e"), /ob-copy/);
  assert.match(copyName("name\u202e"), /<li class="studio-name"><code>name\u202e<\/code><\/li>/);
  assert.match(copyName(HOSTILE), new RegExp(`data-ob-copy-text="${ESCAPED.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}"`));
  assert.match(copyName(null), /<code><\/code>/);
});

test("ids: every copy button, tooltip and code element on a page has a unique id the scripts accept", () => {
  const html = machinePage({ checks: [1, 2, 3, 4].map((i) => ({ id: `c${i}`, group: "machine", status: "fail", title: "t", fix: "gh auth login, then studio doctor" })) }, { csrf: "t" });
  const ids = [...html.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]);
  assert.equal(new Set(ids).size, ids.length, "no duplicate id");
  for (const m of html.matchAll(/data-ob-copy-target="([^"]+)"/g)) assert.ok(ids.includes(m[1]), m[1]);
  for (const id of ids.filter((i) => i.startsWith("cmd-"))) assert.match(id, /^cmd-\d+-(copy|copy-tip|code)$/);
});

test("guards: an upstream change to the stat grid or check markup fails loudly instead of rendering a broken page", () => {
  assert.match(filterTiles({ pass: 1, warn: 2, fail: 3, manual: 4 }, "warn"), /value="" data-filter-value="warn"[^>]* aria-pressed="true"/);
  assert.match(filterTiles({}, ""), /<span class="ob-stat__value">0<\/span>/, "missing counts are 0");
  assert.throws(() => filterTiles({}, "", () => '<ul class="ob-stat-grid"><li><button class="ob-stat" type="button"></button></li></ul>'), /stat grid markup changed/);
  const [c] = normaliseChecks([{ id: "a", status: "fail", title: "t", detail: "d", fix: "gh auth login" }]);
  assert.throws(() => checkHtml(c, {}, {}, () => "<details><summary>t</summary></details>"), /check markup changed/, "no title anchor for the detail");
  const [noDetail] = normaliseChecks([{ id: "a", status: "fail", title: "t", fix: "gh auth login" }]);
  assert.throws(() => checkHtml(noDetail, {}, {}, () => '<details class="ob-check"><div class="ob-check__body"></div></details>'), /check markup changed/, "no body end for the fix");
  const twice = '<span class="ob-check__title">t</span><span class="ob-check__title">t</span>';
  assert.throws(() => checkHtml(c, {}, {}, () => twice), /check markup changed/, "an anchor must be unique");
  assert.equal(checkHtml(normaliseChecks([{ id: "a", status: "pass", title: "t" }])[0], {}, {}, () => "<x>"), "<x>", "nothing to add: the renderer's output as it is");
});

test("menu, sprite, icons and the sign-in page", () => {
  assert.equal((SPRITE_HTML.match(/<symbol id="ob-icon-/g) || []).length, ds.ICONS.length + 2, "the design system's icons and the Console's own box for Products and coin for Costs");
  assert.match(SPRITE_HTML, /<symbol id="ob-icon-products"/);
  assert.match(SPRITE_HTML, /<symbol id="ob-icon-costs"/);
  assert.doesNotMatch(SPRITE_HTML, /<script|style=|on[a-z]+=|href=/i, "markup only");
  assert.match(icon("user"), /#ob-icon-user/);
  assert.match(icon("nope", "sm"), /class="ob-icon ob-icon--sm"[^>]*><use href="#ob-icon-info"/);
  assert.match(badge("manual"), /ob-badge--info"><svg class="ob-icon" aria-hidden="true"><use href="#ob-icon-user"\/><\/svg>Needs you/);
  const hostileArea = { areas: [{ key: "repo:a/b", repo: "a/b", label: HOSTILE, href: "/health/repos/a/b", state: "fresh", status: "pass", at: 1 }, { key: "repo:c/d", label: "", href: "/health/repos/c/d", state: "fresh", status: "pass", at: 1 }], overall: HOSTILE, now: 2 };
  const nav = navMenu("", hostileArea);
  assert.ok(clean(nav));
  assert.ok(nav.includes(`>${ESCAPED}<span class="ob-nav__status ob-nav__status--ok"`));
  assert.ok(!nav.includes("/health/repos/c/d"), "an area without a label is left out");
  assert.match(nav, /Health<span class="ob-nav__status ob-nav__status--unknown" role="img" aria-label="Whole system: status unknown">/);
  const page = unauthorizedPage({ cli: "~/s/bin/studio" });
  assert.match(page, /<h1 class="studio-title">Sign in to Studio Console<\/h1>/);
  assert.match(page, /run studio console open\./);
  assert.match(page, /<span class="ob-command__label">Open Studio Console<\/span>[^]*<code class="ob-command__code" id="cmd-\d+-code" data-ob-copy-source>~\/s\/bin\/studio console open<\/code>/);
  assert.match(page, /<code class="ob-command__code" id="cmd-\d+-code" data-ob-copy-source>~\/s\/bin\/studio console<\/code>/);
  assert.doesNotMatch(page, /<nav aria-label="Console"/, "no menu before sign-in");
  assert.match(layout({ title: "x", current: "", body: "" }), /<body>\n<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg" width="0" height="0" aria-hidden="true" focusable="false">/);
  assert.ok(REPO_GROUPS.length > 0);
});
