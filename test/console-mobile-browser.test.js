// Headless Chrome at phone sizes against a fixture Console: the narrow layout (top bar, menu sheet, content)
// on every main page. Throwaway profile and home, random port (never the real Console's), a stub `studio`
// with fixture answers, no real state, no network beyond 127.0.0.1. Runs when Chrome is installed (CHROME_PATH,
// or the usual macOS and Linux locations); skipped otherwise. SHOTS_DIR=<folder> also saves screenshots.
import { test } from "node:test";
import assert from "node:assert/strict";
import { ask, state as questionState } from "../lib/director.js";
import { addLesson } from "../lib/lessons.js";
import { addCost, localDay } from "../lib/costs.js";
import { addDays } from "../lib/spend.js";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "../dashboard/server.js";
import { writePrivate, writeStatus } from "../lib/research-state.js";
import { CHROME, consoleProblems, launchBrowser, wait } from "./browser-fixtures.js";
const SHOTS = process.env.SHOTS_DIR || "";

const PAGES = [
  ["needs-you", "/"],
  ["health", "/health"],
  ["machine", "/health/machine"],
  ["repository", "/health/repos/example-org/example-repo-with-a-very-long-name-that-must-wrap-on-a-phone"],
  ["products", "/products"],
  ["questions", "/questions"],
  ["lessons", "/lessons"],
  ["costs", "/costs"],
  ["settings", "/settings"],
  ["architecture", "/architecture"],
  ["brief-form", "/products/new"],
  ["lifecycle", "/lifecycle"],
  ["design-system", "/design-system"],
  ["research", "/products/research?name=pantry"],
];
const SIZES = [[390, 844], [360, 740], [430, 932]];

const LONG = "example-org/example-repo-with-a-very-long-name-that-must-wrap-on-a-phone";
const LOOKS = { ok: true, repo: "example-org/platform", characters: ["crisp", "soft", "editorial"], accents: ["ember", "blue", "violet", "teal"], free: ["violet", "teal"] };
const DOCTOR = {
  version: "studio abc1234 (2026-01-01)",
  os: "linux",
  checks: [
    { id: "os", group: "machine", status: "info", title: "os: linux", detail: "", fix: "", manual: false },
    { id: "gh-auth", group: "github", status: "fail", title: "gh not authenticated", detail: "", fix: "gh auth login", manual: true },
    { id: "brew-bundle", group: "machine", status: "fail", title: "brew bundle not satisfied", detail: "", fix: "bin/studio update", manual: false },
    { id: "tailscale", group: "machine", status: "warn", title: "Tailscale installed but not connected", detail: "", fix: "open Tailscale and sign in", manual: true },
    { id: "model-qwen3-coder-30b", group: "local-models", status: "pass", title: "model qwen3 installed", detail: "", fix: "", manual: false },
  ],
};
const CONFIG = [
  { key: "STUDIO_CODEX_MODEL", kind: "text", value: "", default: "", allowed: null, description: "Codex model", cliOnly: false },
  { key: "STUDIO_CHANNEL", kind: "enum", value: "telegram", default: "telegram", allowed: ["telegram", "none"], description: "Channel", cliOnly: false },
  { key: "STUDIO_QUIET_HOURS", kind: "timerange", value: "22:00-08:00", default: "", allowed: null, description: "Quiet hours", cliOnly: false },
  { key: "STUDIO_REPOS", kind: "repos", value: `${LONG},example-org/example-repo`, default: "", allowed: null, description: "Repos", cliOnly: true },
];
const REPOS = {
  at: "2026-01-01T00:00:00Z",
  repos: [
    { repo: LONG, kind: "product", status: "warn", counts: { pass: 1, warn: 1 }, checks: [{ id: "x", status: "warn", title: "A check with a fairly long title that has to wrap", fix: { steps: ["Do it"], command: "gh auth status" } }, { id: "y", status: "pass", title: "Another", fix: null }] },
    { repo: "example-org/example-repo", kind: "product", status: "pass", counts: { pass: 2 }, checks: [{ id: "z", status: "pass", title: "Fine", fix: null }] },
  ],
};

test("headless Chrome at phone widths: no sideways scroll, one vertical scroller, a working menu sheet, touch-sized controls", { skip: CHROME ? false : "Chrome is not installed", timeout: 570_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "studio-mobile-"));
  const stub = join(dir, "studio");
  // One open question in a throwaway state folder (never the real one).
  const stateDir = join(dir, "state");
  mkdirSync(join(stateDir, "director"), { recursive: true, mode: 0o700 });
  chmodSync(stateDir, 0o700);
  ask(stateDir, { project: "example-project", action: "question", summary: "Which database should the first product use, and why?", options: ["SQLite", "Postgres"], tier: "chat" }, new Date());
  // Two lessons, one with a long unbroken title, so the Lessons page is checked with real cards.
  addLesson(stateDir, { stage: "build", kind: "review", title: "A gate sent the page back: a value was printed without escaping", what: "The title was printed raw.\nThe gate caught it.", fix: "Every value goes through esc().", ref: "#12" }, { source: "product-lead" });
  addLesson(stateDir, { stage: "harness", kind: "failure", title: `Lock-timeout-in-a-very-long-unbroken-word-${"x".repeat(40)}`, what: "w", fix: "f" }, { source: "agent" });
  // Costs in two currencies, one renewing soon and one with a long unbroken provider, so the Costs page's sums,
  // renewals and its table (stacked into cards on a phone) are checked with real rows.
  const today = localDay(new Date());
  const cost = (o) => addCost(stateDir, { product: "studio", category: "hosting", what: "Web hosting for the API", amount: "12", cadence: "monthly", starts: addDays(today, -30), ...o }, { source: "console", known: [] });
  cost({ renews: addDays(today, 5), provider: "Provider X" });
  cost({ category: "domain", what: "Studio domain", amount: "15.99", currency: "USD", cadence: "yearly", renews: addDays(today, 40), provider: `Registrar-with-a-very-long-unbroken-name-${"y".repeat(18)}` });
  cost({ category: "tools", what: "Design tool, paid once", amount: "49", cadence: "one-off" });
  // A research document with a source link in a sentence (inline, underlined) and the page's standalone "Back to Products" link (plain).
  writeStatus(stateDir, "pantry", { state: "done", finishedAt: "2026-12-30T10:00:00Z" });
  writePrivate(join(stateDir, "research", "products", "pantry", "validation.md"), "# pantry: validation research\n\n## Recommendation\nGo, as the pricing shown at https://shop.example.com/pricing is low.\n\n## Sources\n- Pricing, https://shop.example.com/pricing\n");
  writeFileSync(stub, `#!/usr/bin/env node
const a = process.argv.slice(2);
const out = (v) => { process.stdout.write(JSON.stringify(v)); process.exit(0); };
if (a[0] === "doctor") out(${JSON.stringify(DOCTOR)});
if (a[0] === "questions") out(${JSON.stringify(questionState(stateDir, new Date()))});
if (a[0] === "repo") out(${JSON.stringify(REPOS)});
if (a[0] === "config" && a[1] === "list") out(${JSON.stringify(CONFIG)});
if (a[0] === "product" && a[1] === "looks") out(${JSON.stringify(LOOKS)});
if (a[0] === "product" && a[1] === "list") out({ ok: true, repo: "example-org/platform", products: [] });
process.exit(9);
`);
  chmodSync(stub, 0o755);
  const server = createServer({ stateDir, studioBin: stub, studioCommand: () => "studio", harnessStatus: async () => ({ branch: "main", clean: true, commit: "abc1234", date: "2026-12-28", ahead: 0, behind: 0 }), repoCacheMs: 0, repoRecheckMs: 0 });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const port = server.address().port;
  assert.ok(port !== 4317 && port !== 4318);
  let browser;
  try {
    browser = await launchBrowser(dir, ["--window-size=1280,900"]);
    const { events } = browser;
    const S = await browser.page();
    const value = async (expr) => { const r = await S("Runtime.evaluate", { expression: expr, returnByValue: true, awaitPromise: true }); if (r.exceptionDetails) throw new Error(`page script failed: ${r.exceptionDetails.exception?.description ?? r.exceptionDetails.text}`); return r.result?.value; };
    const settle = async (expr, ms = 20_000) => {
      for (const end = Date.now() + ms; Date.now() < end; ) {
        if (await value(expr)) return true;
        await wait(100);
      }
      return false;
    };
    await S("Runtime.enable");
    await S("Log.enable");
    await S("Page.enable");
    const phone = (w, h) => S("Emulation.setDeviceMetricsOverride", { width: w, height: h, deviceScaleFactor: 2, mobile: true });
    const open = async (path, theme = "light") => {
      await S("Page.navigate", { url: `http://127.0.0.1:${port}${path}` });
      assert.ok(await settle(`location.pathname === ${JSON.stringify(path.split("?")[0])} && document.readyState === "complete"`), `loaded ${path}`);
      await value(`localStorage.setItem("ob-theme", ${JSON.stringify(theme)}), document.documentElement.setAttribute("data-theme", ${JSON.stringify(theme)})`);
      await wait(150);
    };
    await phone(390, 844);
    await S("Page.navigate", { url: `http://127.0.0.1:${port}/?k=${server.launchKey}` });
    assert.ok(await settle(`location.pathname === "/" && document.readyState === "complete"`));

    // In the page: elements that scroll vertically on their own (the page itself counts once if it scrolls).
    const SCROLLERS = `(() => {
      const out = [];
      const root = document.scrollingElement;
      if (root.scrollHeight > innerHeight + 1 && getComputedStyle(document.documentElement).overflowY !== "hidden") out.push("document");
      for (const el of document.querySelectorAll("body *")) {
        if (el.closest("[hidden]")) continue;
        const cs = getComputedStyle(el);
        if (!/(auto|scroll)/.test(cs.overflowY) || cs.display === "none") continue;
        if (el.scrollHeight > el.clientHeight + 1 && el.clientHeight > 0) out.push(el.tagName.toLowerCase() + (el.className ? "." + String(el.className).split(" ")[0] : ""));
      }
      return out;
    })()`;
    // Controls that are smaller than 44 px (links inside a sentence are exempt, as in WCAG 2.5.5).
    const SMALL = `(() => {
      const bad = [];
      const sel = 'a[href], button, input:not([type=hidden]), select, textarea, summary, [role=button], [tabindex="0"]';
      for (const el of document.querySelectorAll(sel)) {
        if (el.closest("[hidden], .ob-visually-hidden, .studio-skip") || el.matches(".studio-skip")) continue;
        let box = el;
        if (el.matches("input[type=radio], input[type=checkbox]")) box = el.closest("label") || el;
        if (el.matches("input[type=radio]") && el.closest(".ob-segmented")) box = el.closest("label") || el.parentElement;
        const r = box.getBoundingClientRect();
        const cs = getComputedStyle(box);
        if (cs.visibility === "hidden" || cs.display === "none" || (r.width === 0 && r.height === 0)) continue;
        if (el.matches('[role=region][tabindex="0"]')) continue; // a scroll container, not a control
        if (el.matches("a")) {
          const p = el.closest("p, li, dd, td, label, span.ob-field__hint, .ob-callout__text");
          const rest = p ? p.textContent.replace(el.textContent, "").replace(/\\s+/g, " ").trim() : "";
          if (rest.length > 3 && !el.matches(".ob-nav__link, .ob-brand, .studio-pointer")) continue;
        }
        if (r.width < 43.5 || r.height < 43.5) bad.push((el.tagName.toLowerCase() + "." + String(el.className).split(" ")[0] + " " + (el.textContent || el.getAttribute("aria-label") || el.name || "").trim().slice(0, 30)) + " " + Math.round(r.width) + "x" + Math.round(r.height));
      }
      return bad;
    })()`;
    const press = async (key, code) => {
      await S("Input.dispatchKeyEvent", { type: "keyDown", key, code, windowsVirtualKeyCode: key === "Escape" ? 27 : 9 });
      await S("Input.dispatchKeyEvent", { type: "keyUp", key, code, windowsVirtualKeyCode: key === "Escape" ? 27 : 9 });
    };
    const tap = async (selector) => {
      const doc = await S("Runtime.evaluate", { expression: "document" });
      const { result } = await S("Runtime.callFunctionOn", { objectId: doc.result.objectId, functionDeclaration: "function (sel) { const r = this.querySelector(sel).getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; }", arguments: [{ value: selector }], returnByValue: true });
      const box = result.value;
      await S("Input.dispatchMouseEvent", { type: "mousePressed", x: box.x, y: box.y, button: "left", clickCount: 1 });
      await S("Input.dispatchMouseEvent", { type: "mouseReleased", x: box.x, y: box.y, button: "left", clickCount: 1 });
    };
    const shot = async (name, full = true) => {
      if (!SHOTS) return;
      mkdirSync(SHOTS, { recursive: true });
      const m = await S("Page.getLayoutMetrics");
      const h = Math.min(Math.ceil(m.cssContentSize.height), 3200);
      const args = full ? { format: "png", captureBeyondViewport: true, clip: { x: 0, y: 0, width: m.cssLayoutViewport.clientWidth, height: Math.max(h, m.cssLayoutViewport.clientHeight), scale: 1 } } : { format: "png" };
      const { data } = await S("Page.captureScreenshot", args);
      writeFileSync(join(SHOTS, `${name}.png`), Buffer.from(data, "base64"));
    };

    const problems = [];
    for (const [w, h] of SIZES) {
      await phone(w, h);
      for (const [name, path] of PAGES) {
        const at = `${name} at ${w}x${h}`;
        await open(path);
        if ((await value("innerWidth")) !== w) problems.push(`${at}: the layout viewport grew to ${await value("innerWidth")} (something is wider than the screen)`);
        if (!(await value("document.documentElement.scrollWidth <= innerWidth"))) problems.push(`${at}: sideways page scroll, scrollWidth ${await value("document.documentElement.scrollWidth")}`);
        const wide = await value(`[...document.querySelectorAll("main *")].filter((e) => { const r = e.getBoundingClientRect(); return r.right > (innerWidth > ${w} ? ${w} : innerWidth) + 1 && r.width > 0 && !e.closest(".ob-table-scroll, .ob-command__pre, .ob-code__pre, .arch-scroll, [data-scroll-box], pre"); }).slice(0, 3).map((e) => { const c = []; for (let n = e; n && n.id !== "main"; n = n.parentElement) c.push(n.tagName.toLowerCase() + "." + String(n.className).split(" ")[0] + ":" + Math.round(n.getBoundingClientRect().width)); return c.join(" < ") + " main:" + Math.round(document.getElementById("main").getBoundingClientRect().width) + " left:" + Math.round(e.getBoundingClientRect().left) + " doc:" + document.documentElement.scrollWidth; })`);
        if (wide.length) problems.push(`${at}: wider than the screen: ${wide.join("; ")}`);
        const scrollers = await value(SCROLLERS);
        if (scrollers.length > 1) problems.push(`${at}: more than one vertical scroller ${JSON.stringify(scrollers)}`);
        if (name === "questions") {
          const stacked = await value(`(() => { const g = document.querySelector(".studio-answer__options"); const b = [...g.querySelectorAll("button")].map((x) => x.getBoundingClientRect()); return b.length > 1 && b.every((r) => Math.abs(r.width - g.getBoundingClientRect().width) < 1) && b[1].top >= b[0].bottom + 8; })()`);
          if (!stacked) problems.push(`${at}: answer buttons are not full width and stacked`);
        }
        if (name === "repository") {
          assert.ok(await settle(`!!document.querySelector(".studio-stats .ob-stat-grid")`), `${at}: the repository result loads in place`);
          const tiles = await value(`(() => { const g = document.querySelector(".studio-stats .ob-stat-grid"); const gw = g.getBoundingClientRect().width; const t = [...g.children].map((x) => x.getBoundingClientRect()); return { n: t.length, minH: Math.min(...t.map((r) => r.height)), cols: getComputedStyle(g).gridTemplateColumns.split(" ").length, lastFull: t.length % 2 === 0 || Math.abs(t.at(-1).width - gw) < 1, rows: new Set(t.map((r) => Math.round(r.top))).size, crumb: getComputedStyle(document.querySelector('.ob-breadcrumb__item[aria-current]')).display, back: !!document.querySelector(".ob-breadcrumb__item a").getBoundingClientRect().width }; })()`);
          if (tiles.n !== 5 || tiles.cols !== 2 || tiles.minH < 43.5 || !tiles.lastFull || tiles.rows !== 3) problems.push(`${at}: filter tiles are not compact 2-column rows with the last one full width ${JSON.stringify(tiles)}`);
          if (tiles.crumb !== "none" || !tiles.back) problems.push(`${at}: breadcrumb shows the current page or loses the way back`);
        }
        for (const bad of await value(SMALL)) problems.push(`${at}: ${bad}`);
        // The top bar: brand, page name, Menu button, and the sheet is closed.
        assert.equal(await value(`getComputedStyle(document.querySelector(".studio-bar__menu")).display !== "none" && getComputedStyle(document.getElementById("studio-menu")).display === "none"`), true, `${at}: Menu button shown, sheet closed`);
        assert.equal(await value(`document.querySelector(".ob-sidebar").getBoundingClientRect().height < 90`), true, `${at}: the bar is compact`);
        assert.equal(await value(`getComputedStyle(document.querySelector(".ob-sidebar")).position`), "sticky", at);
        assert.equal(await value(`[...document.querySelectorAll("input, select, textarea")].filter((e) => e.type !== "hidden" && e.type !== "radio" && e.type !== "checkbox" && parseFloat(getComputedStyle(e).fontSize) < 16).length`), 0, `${at}: form fields are 16 px or larger`);
        if (name === "needs-you") assert.equal(await value(`document.querySelector("[data-bar-count]")?.firstChild.textContent`), "1", `${at}: the count is on the Menu button`);
        if (w === 390) {
          await shot(`${name}-light`);
          await open(path, "dark");
          await shot(`${name}-dark`);
          await open(path, "light");
        }
      }
    }

    assert.deepEqual([...new Set(problems)], [], "controls smaller than 44 px");

    // The menu sheet, at the two main sizes.
    for (const [w, h] of SIZES) {
      await phone(w, h);
      await open("/health/repos/example-org/example-repo");
      await tap(".studio-bar__menu");
      assert.ok(await settle(`document.getElementById("studio-menu").matches(":popover-open")`), "the Menu button opens the sheet");
      assert.equal(await value(`document.querySelector(".studio-bar__menu").getAttribute("aria-expanded")`), "true");
      assert.equal(await value(`document.getElementById("studio-menu").contains(document.activeElement)`), true, "focus moved into the sheet");
      assert.equal(await value(`document.getElementById("main").inert`), true, "the page behind is inert");
      const sheet = await value(`(() => { const m = document.getElementById("studio-menu"); const r = m.getBoundingClientRect(); const links = [...m.querySelectorAll("a.ob-nav__link")]; return { w: r.width, h: r.height, labels: links.map((a) => a.textContent.trim()), visible: links.every((a) => { const b = a.getBoundingClientRect(); return b.width > 0 && b.height > 0 && b.right <= innerWidth + 0.5 && b.left >= -0.5; }), current: m.querySelectorAll('[aria-current="page"]').length, theme: m.querySelectorAll(".ob-theme-switch input").length, footer: !!m.querySelector(".ob-sidebar__footer") && m.querySelector(".ob-sidebar__footer").getBoundingClientRect().width > 0, count: m.querySelector("[data-needs-count]")?.textContent, overscroll: getComputedStyle(m).overscrollBehaviorY, noX: m.scrollWidth <= m.clientWidth }; })()`);
      assert.equal(sheet.w, w, "the sheet is full width");
      assert.equal(sheet.h, h, "the sheet is full height (dvh)");
      for (const label of ["Needs you", "Products", "Health", "This machine", "example-repo", "Questions", "Settings", "Architecture", "Product lifecycle", "Design system"]) assert.ok(sheet.labels.some((l) => l.startsWith(label)), `the menu lists ${label}: ${JSON.stringify(sheet.labels)}`);
      const order = ["Needs you", "Products", "Questions", "Health", "Product lifecycle", "Architecture", "Design system", "Settings"].map((l) => sheet.labels.findIndex((x) => x.startsWith(l)));
      assert.deepEqual(order, [...order].sort((a, b) => a - b), `the sheet lists Work, then Reference, in order: ${JSON.stringify(sheet.labels)}`);
      assert.ok(order.every((i) => i >= 0));
      assert.equal(sheet.visible, true, "every entry is inside the screen");
      assert.equal(sheet.current, 1, "aria-current on the current page only");
      assert.equal(sheet.theme, 3, "light, dark and system");
      assert.equal(sheet.footer, true);
      assert.match(sheet.count, /^1/);
      assert.equal(sheet.overscroll, "contain");
      assert.equal(sheet.noX, true, "no sideways scroll inside the sheet");
      assert.deepEqual(await value(SMALL), [], `menu at ${w}: controls smaller than 44 px`);
      assert.ok((await value(SCROLLERS)).every((x) => x === "div.studio-menu"), "only the sheet can scroll while it is open");
      if (w === 390) await shot("menu-open-light", false);
      // Escape closes it and focus goes back to the button.
      await press("Escape", "Escape");
      assert.ok(await settle(`!document.getElementById("studio-menu").matches(":popover-open")`), "Escape closes the sheet");
      assert.equal(await value(`document.activeElement === document.querySelector(".studio-bar__menu")`), true, "focus returned to the Menu button");
      assert.equal(await value(`document.getElementById("main").inert`), false, "the page is usable again");
      // Close button; then a link closes it and navigates.
      await tap(".studio-bar__menu");
      assert.ok(await settle(`document.getElementById("studio-menu").matches(":popover-open")`));
      await tap(".studio-menu__close");
      assert.ok(await settle(`!document.getElementById("studio-menu").matches(":popover-open")`), "Close menu closes the sheet");
      await tap(".studio-bar__menu");
      assert.ok(await settle(`document.getElementById("studio-menu").matches(":popover-open")`));
      await tap('#studio-menu a.ob-nav__link[href="/questions"]');
      assert.ok(await settle(`location.pathname === "/questions" && document.readyState === "complete"`), "a menu link navigates");
      assert.equal(await value(`document.getElementById("studio-menu").matches(":popover-open")`), false, "the new page starts with the menu closed");
      assert.equal(await value(`document.querySelector('#studio-menu [aria-current="page"]').textContent.trim()`), "Questions");
    }
    // The bar's count follows an in-place menu update in both directions; a bfcache restore clears the open state.
    await phone(390, 844);
    await open("/");
    assert.equal(await value(`(() => { const nav = document.querySelector("[data-needs-count]"); const bar = document.querySelector("[data-bar-count]"); const hold = nav.cloneNode(true); const at = nav.parentElement; nav.remove(); syncBarCount(); const hiddenAtZero = bar.hidden && getComputedStyle(bar).display === "none"; hold.firstChild.textContent = "4"; at.append(hold); syncBarCount(); return hiddenAtZero && !bar.hidden && getComputedStyle(bar).display !== "none" && bar.firstChild.textContent === "4"; })()`), true, "the bar count hides at 0 and shows again when the menu gets a count");
    await tap(".studio-bar__menu");
    assert.ok(await settle(`document.getElementById("studio-menu").matches(":popover-open")`));
    assert.equal(await value(`document.documentElement.classList.contains("studio-menu-open")`), true, "the page is locked while the sheet is open");
    await value(`document.getElementById("studio-menu").hidePopover()`);
    await value(`(() => { document.getElementById("main").inert = true; document.getElementById("studio-menu").setAttribute("role", "dialog"); document.documentElement.classList.add("studio-menu-open"); dispatchEvent(new PageTransitionEvent("pageshow", { persisted: true })); })()`);
    assert.equal(await value(`!document.getElementById("main").inert && !document.getElementById("studio-menu").hasAttribute("role") && !document.documentElement.classList.contains("studio-menu-open")`), true, "pageshow from the cache clears inert, the dialog role and the lock");
    // Dark theme: the sheet too.
    await phone(390, 844);
    await open("/", "dark");
    await tap(".studio-bar__menu");
    assert.ok(await settle(`document.getElementById("studio-menu").matches(":popover-open")`));
    await shot("menu-open-dark", false);
    // Growing the window to the wide layout closes the sheet and shows the sidebar as before.
    await S("Emulation.setDeviceMetricsOverride", { width: 1280, height: 800, deviceScaleFactor: 1, mobile: false });
    assert.ok(await settle(`!document.getElementById("studio-menu").matches(":popover-open")`), "the wide layout closes the sheet");
    assert.equal(await value(`(() => { const s = document.querySelector(".ob-sidebar"); return getComputedStyle(document.querySelector(".studio-bar__menu")).display === "none" && s.getBoundingClientRect().width === 228 && document.querySelector('.ob-sidebar a.ob-nav__link').getBoundingClientRect().width > 100; })()`), true, "the wide sidebar is intact");

    // Nothing in the console log on any page.
    assert.deepEqual(consoleProblems(events), [], "nothing in the console log");
  } finally {
    await browser?.close();
    server.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  }
});
