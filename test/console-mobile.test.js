// The narrow (phone) layout, as markup and stylesheet: top bar, menu sheet, safe areas, touch rules.
// The real rendering at phone sizes is in console-mobile-browser.test.js.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { layout, navMenu } from "../dashboard/pages.js";

const css = readFileSync(new URL("../dashboard/console.css", import.meta.url), "utf8");
const app = readFileSync(new URL("../dashboard/app.js", import.meta.url), "utf8");
const page = (over = {}) => layout({ title: "Health", current: "health", body: "", ctx: { needs: { questions: 2, productLeads: 1 } }, ...over });

test("the sidebar holds a top bar (brand, page name, Menu button) and the menu as a popover sheet", () => {
  const html = page();
  assert.match(html, /<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">/);
  assert.match(html, /<div class="studio-bar">\n<a class="ob-brand" href="\/"><span class="ob-brand__mark">[^]*<\/span>Studio Console<span class="studio-bar__page" title="Health" aria-hidden="true">Health<\/span><\/a>/);
  assert.match(html, /<button type="button" class="ob-button ob-button--secondary studio-bar__menu" popovertarget="studio-menu" aria-controls="studio-menu">/);
  assert.match(html, /<div class="studio-menu" id="studio-menu" popover>\n<button type="button" [^>]*studio-menu__close" popovertarget="studio-menu" popovertargetaction="hide" autofocus>/);
  // The sheet holds the one navigation landmark, the theme switch and the version, in that order.
  const sheet = html.slice(html.indexOf('id="studio-menu"'), html.indexOf("</aside>"));
  assert.equal((html.match(/<nav aria-label="Console">/g) || []).length, 1);
  assert.ok(sheet.indexOf("<nav ") < sheet.indexOf('id="studio-theme"') && sheet.indexOf('id="studio-theme"') < sheet.indexOf("ob-sidebar__footer"));
  assert.match(sheet, /aria-current="page"/);
  // The count is on the Menu button as well as in the menu: the same number, once each.
  assert.match(html, /Menu<span class="ob-count" data-bar-count>3<span class="ob-visually-hidden"> waiting<\/span><\/span><\/button>/);
  assert.equal((html.match(/data-needs-count/g) || []).length, 1);
  assert.match(page({ ctx: {} }), /<span class="ob-count" data-bar-count hidden>0</, "always in the markup, hidden at 0, so an in-place update can show it");
  assert.doesNotMatch(html, /aria-expanded/, "no fixed expanded state without script: the popover invoker supplies it");
  assert.ok(!/ style=|<style|onclick=|<script>/i.test(html));
});

test("a page without the menu (sign-in) has no Menu button", () => {
  const html = layout({ title: "Sign in needed", current: "", body: "", nav: false });
  assert.doesNotMatch(html, /studio-bar__menu|popover/);
});

test("narrow CSS: sticky bar, safe areas, dvh sheet that scrolls inside itself, names kept for view transitions", () => {
  const start = css.indexOf("@container (width < 760px) {");
  const narrow = css.slice(start, css.indexOf(".studio-bare {", start));
  assert.match(narrow, /\.studio-shell \.ob-sidebar \{\n\s*position: sticky;/);
  assert.match(narrow, /\.studio-menu:popover-open \{[^}]*block-size: 100dvh;[^}]*overflow-y: auto;[^}]*overscroll-behavior: contain;/);
  for (const side of ["top", "bottom", "left", "right"]) assert.match(narrow, new RegExp(`env\\(safe-area-inset-${side}`), side);
  assert.doesNotMatch(narrow, /\b\d+vh\b/, "dvh, never vh, for sizes in the narrow layout");
  assert.match(css, /html\.studio-menu-open \{ overflow: hidden; \}/);
  assert.doesNotMatch(css, /html:has/);
  // Wide: the wrappers disappear, the Menu button and Close are not shown.
  assert.match(css, /\.studio-bar, \.studio-menu \{ display: contents; \}/);
  assert.match(css, /\.studio-bar__page, \.studio-bar__menu, \.studio-menu__close \{ display: none; \}/);
  assert.match(css, /\.studio-shell \.ob-sidebar \{ view-transition-name: studio-menu; \}/);
  assert.match(css, /\.studio-titlebar \{ view-transition-name: studio-header; \}/);
  assert.match(readFileSync(new URL("../dashboard/view-transitions.css", import.meta.url), "utf8"), /@media \(prefers-reduced-motion: reduce\) \{\s*@view-transition \{ navigation: none; \}/);
  assert.doesNotMatch(narrow, /\b(transition|animation):/, "the sheet adds no motion of its own");
  // Commands scroll in their own box; forms stack their buttons; inputs keep the design system's 16 px.
  assert.match(css, /\.ob-command--wrap \.ob-command__pre[^{]*\{ white-space: pre;/);
  assert.match(css, /\.studio-answer__options[^{]*\{ display: flex; flex-direction: column;/);
});

test("app.js: the menu sheet keeps the page behind inert, announces a dialog, closes on a link and when the wide layout returns", () => {
  assert.match(app, /sheet\.addEventListener\("beforetoggle"/);
  assert.match(app, /toggleAttribute\("inert", open\)/);
  assert.match(app, /sheet\.setAttribute\("aria-modal", "true"\)/);
  assert.match(app, /sheet\.hidePopover\(\)/);
  assert.match(app, /classList\.toggle\("studio-menu-open", open\)/);
  assert.match(app, /addEventListener\("pageshow", \(ev\) => \{\n {4}if \(!ev\.persisted\) return;\n {4}closeIfOpen\(\);\n {4}if \(!sheet\.matches\(":popover-open"\)\) setOpen\(false\);/, "pageshow clears the open state");
  assert.match(app, /bar\.hidden = !\(Number\(n\) > 0\)/);
  assert.match(app, /matchMedia\("\(width >= 760px\)"\)/);
  
});

test("the filter tiles are compact rows in two columns, an odd last tile spans both; the breadcrumb drops its current item", () => {
  assert.match(css, /\.studio-stats \.ob-stat-grid > li:last-child:nth-child\(odd\) \{ grid-column: 1 \/ -1; \}/);
  assert.match(css, /\.studio-stats \.ob-stat-grid \{ grid-template-columns: repeat\(2, minmax\(0, 1fr\)\);/);
  assert.match(css, /\.studio-main \.ob-breadcrumb__item\[aria-current="page"\] \{ display: none; \}/);
});

test("the menu markup still comes from one place: navMenu", () => {
  assert.match(navMenu("settings"), /<a class="ob-nav__link" href="\/settings" aria-current="page">/);
});
