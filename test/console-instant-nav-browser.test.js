// Headless Chrome against a fixture Console: moving between pages with cross-document view transitions and
// the menu's prefetch. Throwaway profile and home, random port (never the real Console's), no real state.
// Runs when Chrome is installed (CHROME_PATH, or the usual macOS and Linux locations); skipped otherwise.
import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "../dashboard/server.js";
import { CHROME, consoleProblems, launchBrowser, wait } from "./browser-fixtures.js";

test("headless Chrome: page changes use a view transition, the menu prefetches only listed pages, no CSP violation", { skip: CHROME ? false : "Chrome is not installed", timeout: 180_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "studio-instant-"));
  const seen = [];
  // A stub `studio` that answers the reads the pages make with empty, valid results, so every page is a 200.
  const stub = join(dir, "studio");
  writeFileSync(stub, `#!/usr/bin/env node
const a = process.argv.slice(2);
if (a[0] === "questions") { process.stdout.write("[]"); process.exit(0); }
if (a[0] === "config" && a[1] === "list") { process.stdout.write("[]"); process.exit(0); }
if (a[0] === "product") { process.stdout.write("[]"); process.exit(0); }
process.exit(9);
`);
  chmodSync(stub, 0o755);
  const server = createServer({ studioBin: stub, harnessStatus: async () => null });
  // done: the response was sent in full (a prefetch that is ready makes the click's navigation instant).
  server.prependListener("request", (req, res) => {
    const r = { path: req.url.split("?")[0], purpose: req.headers["sec-purpose"], dest: req.headers["sec-fetch-dest"], mode: req.headers["sec-fetch-mode"] };
    seen.push(r);
    res.on("finish", () => Object.defineProperty(r, "done", { value: true, enumerable: false }));
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const port = server.address().port;
  assert.ok(port !== 4317 && port !== 4318);
  let browser;
  try {
    browser = await launchBrowser(dir, ["--window-size=1280,900"]);
    const { events } = browser;
    const S = await browser.page();
    const value = async (expr) => (await S("Runtime.evaluate", { expression: expr, returnByValue: true })).result?.value;
    // settle EXPR [ms]: wait until EXPR is true in the page, up to a generous deadline (a busy machine, such as
    // the full suite running in parallel, is slow; a real failure still fails, just later).
    const settle = async (expr, ms = 20_000) => {
      for (const end = Date.now() + ms; Date.now() < end; ) {
        if (await value(expr)) return true;
        await wait(100);
      }
      return false;
    };
    const until = async (fn, ms = 20_000) => {
      for (const end = Date.now() + ms; Date.now() < end; ) {
        if (await fn()) return true;
        await wait(100);
      }
      return false;
    };
    await S("Runtime.enable");
    await S("Log.enable");
    await S("Page.enable");
    // Record, on every page, what the browser did on arrival: the view transition and how we got here.
    await S("Page.addScriptToEvaluateOnNewDocument", {
      source: `addEventListener("pagereveal", (e) => {
        const rec = { path: location.pathname, vt: Boolean(e.viewTransition), type: navigation.activation && navigation.activation.navigationType, from: navigation.activation && navigation.activation.from ? new URL(navigation.activation.from.url).pathname : null, ready: null, finished: null, names: [...document.querySelectorAll("*")].filter((n) => getComputedStyle(n).viewTransitionName !== "none").map((n) => getComputedStyle(n).viewTransitionName) };
        const log = JSON.parse(sessionStorage.getItem("vt") || "[]");
        log.push(rec);
        sessionStorage.setItem("vt", JSON.stringify(log));
        if (e.viewTransition) {
          const save = () => sessionStorage.setItem("vt", JSON.stringify(log));
          e.viewTransition.ready.then(() => { rec.ready = true; save(); }, (err) => { rec.ready = String(err && err.name); save(); });
          e.viewTransition.finished.then(() => { rec.finished = true; save(); }, (err) => { rec.finished = String(err && err.name); save(); });
        }
      });`,
    });
    const vtLog = async () => JSON.parse((await value(`sessionStorage.getItem("vt") || "[]"`)) ?? "[]");
    // Sign in with the launch key, then wait for the home page the hop lands on.
    await S("Page.navigate", { url: `http://127.0.0.1:${port}/?k=${server.launchKey}` });
    assert.ok(await settle(`location.pathname === "/" && document.readyState === "complete"`));
    // The home page's own arrival (a replace from the sign-in hop) has settled before the first click.
    assert.ok(await until(async () => { const l = (await vtLog()).at(-1); return l && l.path === "/" && (!l.vt || l.finished !== null); }));
    const centre = (href) => value(`(() => { const a = document.querySelector('.ob-sidebar a.ob-nav__link[href="${href}"]'); const r = a.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
    const hover = async (href) => {
      const box = await centre(href);
      await S("Input.dispatchMouseEvent", { type: "mouseMoved", x: box.x, y: box.y });
      return box;
    };
    const click = async (href) => {
      const from = seen.length;
      const box = await hover(href);
      // moderate eagerness: a short hover starts the prefetch. Wait until it has been answered in full, so the
      // click below does not race it (an unanswered prefetch can make the navigation miss the transition).
      await until(() => seen.slice(from).some((r) => r.path === href && r.purpose && r.done), 10_000);
      const arrivals = (await vtLog()).length;
      await S("Input.dispatchMouseEvent", { type: "mousePressed", x: box.x, y: box.y, button: "left", clickCount: 1 });
      await S("Input.dispatchMouseEvent", { type: "mouseReleased", x: box.x, y: box.y, button: "left", clickCount: 1 });
      assert.ok(await settle(`location.pathname === "${href}" && document.readyState === "complete"`), `arrived at ${href}`);
      // The arrival is recorded, and its transition (if any) has settled, before the next click.
      assert.ok(await until(async () => {
        const log = await vtLog();
        const last = log.at(-1);
        return log.length > arrivals && last.path === href && (!last.vt || last.finished !== null);
      }), `${href}: the arrival and its transition settled ${JSON.stringify(await vtLog())}`);
    };
    const before = seen.length;
    await click("/architecture");
    await click("/health");
    await click("/design-system");
    // One vertical scrollbar: the page itself does not scroll here, the gallery frame does.
    assert.equal(await value("document.documentElement.scrollHeight <= innerHeight"), true, "the design system page does not scroll as a whole");
    await click("/health");
    // Pages that are not listed are never speculated: hovering them asks the server for nothing.
    const quiet = seen.length;
    for (const href of ["/", "/products", "/questions", "/settings", "/lifecycle"]) await hover(href).then(() => wait(700));
    const stillAt = await value("location.pathname");
    assert.deepEqual(seen.slice(quiet).filter((r) => r.dest === "document" || r.purpose), [], "hovering Needs you, Products, Questions, Settings and Product lifecycle asks for no page");
    assert.equal(stillAt, "/health");
    const requests = seen.slice(before);
    const log = await vtLog();
    const arrivals = log.filter((r) => ["/architecture", "/health", "/design-system"].includes(r.path)).slice(0, 3);
    process.stderr.write(`# pagereveal ${JSON.stringify(log)}\n# prefetches ${JSON.stringify(requests.filter((r) => r.purpose))}\n`);
    assert.equal(arrivals.length, 3);
    for (const a of arrivals) {
      assert.equal(a.type, "push", `${a.path}: a link click is a push navigation`);
      assert.ok(a.vt, `${a.path}: arrived with a view transition`);
      assert.ok(a.names.includes("studio-menu"), `${a.path}: the menu is named (${a.names})`);
      assert.equal(new Set(a.names).size, a.names.length, `${a.path}: no name twice (a duplicate cancels the transition)`);
      assert.equal(a.finished, true, `${a.path}: the transition ran to its end`);
    }
    assert.deepEqual(arrivals.map((a) => a.from), ["/", "/architecture", "/health"]);
    // Speculation: only listed pages are ever asked for with a purpose header, and the menu did ask.
    const speculative = requests.filter((r) => r.purpose);
    assert.ok(speculative.length >= 1, "the menu prefetched at least one page");
    for (const r of speculative) assert.ok(["/health", "/architecture", "/design-system"].includes(r.path), `speculated ${r.path}`);
    assert.ok(!seen.some((r) => r.purpose && ["/", "/products", "/questions", "/settings", "/lifecycle", "/health/machine"].includes(r.path)));
    // A page whose stylesheets arrive late and out of order (the product stylesheets held for a moment, as on
    // a busy machine) still arrives with its transition: the opt-in is the first stylesheet, so Chrome never
    // reads it as off (view-transitions.css). Before that fix this step lost the transition every time.
    browser.on("Fetch.requestPaused", ({ requestId }, sid) => setTimeout(() => browser.send("Fetch.continueRequest", { requestId }, sid), 300));
    await S("Fetch.enable", { patterns: [{ urlPattern: "*/design-system.css" }, { urlPattern: "*/console.css" }, { urlPattern: "*/architecture.css" }] });
    await click("/architecture");
    await S("Fetch.disable");
    const late = (await vtLog()).at(-1);
    assert.equal(late.path, "/architecture");
    assert.ok(late.vt && late.finished === true, `a late stylesheet does not cost the transition: ${JSON.stringify(late)}`);
    // No console error, exception or CSP violation on any of the pages.
    assert.deepEqual(consoleProblems(events), [], "nothing in the console log");
    // Control: the log does record a CSP refusal, so the empty list above means something.
    await value(`fetch("http://127.0.0.1:9/").catch(() => {})`);
    await wait(500);
    assert.ok(events.some((e) => e.method === "Log.entryAdded" && /Content Security Policy/.test(e.params.entry.text)), "the control request is refused by the CSP and logged");
  } finally {
    await browser?.close();
    server.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  }
});
