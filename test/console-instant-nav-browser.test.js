// Headless Chrome against a fixture Console: moving between pages with cross-document view transitions and
// the menu's prefetch. Throwaway profile and home, random port (never the real Console's), no real state.
// Runs when Chrome is installed (CHROME_PATH, or the usual macOS and Linux locations); skipped otherwise.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "../dashboard/server.js";

const CHROME = [process.env.CHROME_PATH, "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/usr/bin/google-chrome", "/usr/bin/google-chrome-stable", "/usr/bin/chromium"].find((p) => p && existsSync(p));
const wait = (ms) => new Promise((r) => setTimeout(r, ms));

test("headless Chrome: page changes use a view transition, the menu prefetches only listed pages, no CSP violation", { skip: CHROME ? false : "Chrome is not installed", timeout: 90_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "studio-instant-"));
  const home = join(dir, "home");
  mkdirSync(home);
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
  server.prependListener("request", (req) => seen.push({ path: req.url.split("?")[0], purpose: req.headers["sec-purpose"], dest: req.headers["sec-fetch-dest"], mode: req.headers["sec-fetch-mode"] }));
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const port = server.address().port;
  assert.ok(port !== 4317 && port !== 4318);
  const env = { PATH: process.env.PATH, HOME: home, CFFIXED_USER_HOME: home };
  const chrome = spawn(CHROME, ["--headless=new", "--use-mock-keychain", "--password-store=basic", "--remote-debugging-port=0", `--user-data-dir=${join(dir, "profile")}`, "--no-first-run", "--no-default-browser-check", "--disable-gpu", "--no-sandbox", "--window-size=1280,900", "about:blank"], { stdio: ["ignore", "ignore", "pipe"], env });
  try {
    const wsUrl = await new Promise((resolve, reject) => {
      let buf = "";
      chrome.stderr.on("data", (d) => {
        buf += d;
        const m = /DevTools listening on (ws:\S+)/.exec(buf);
        if (m) resolve(m[1]);
      });
      chrome.on("exit", () => reject(new Error("Chrome exited")));
    });
    const ws = new WebSocket(wsUrl);
    await new Promise((r) => ws.addEventListener("open", r));
    let id = 0;
    const pending = new Map();
    const events = [];
    ws.addEventListener("message", (ev) => {
      const m = JSON.parse(ev.data);
      if (m.id && pending.has(m.id)) {
        pending.get(m.id)(m);
        pending.delete(m.id);
      } else if (m.method) events.push(m);
    });
    const send = (method, params = {}, sessionId) => new Promise((r) => { const i = ++id; pending.set(i, (m) => r(m.result ?? {})); ws.send(JSON.stringify({ id: i, method, params, sessionId })); });
    const { targetId } = await send("Target.createTarget", { url: "about:blank" });
    const { sessionId } = await send("Target.attachToTarget", { targetId, flatten: true });
    const S = (m, p) => send(m, p, sessionId);
    const value = async (expr) => (await S("Runtime.evaluate", { expression: expr, returnByValue: true })).result?.value;
    const settle = async (expr) => {
      for (let i = 0; i < 60; i++) {
        if (await value(expr)) return true;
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
    // Sign in with the launch key, then wait for the home page the hop lands on.
    await S("Page.navigate", { url: `http://127.0.0.1:${port}/?k=${server.launchKey}` });
    assert.ok(await settle(`location.pathname === "/" && document.readyState === "complete"`));
    const vtLog = async () => JSON.parse((await value(`sessionStorage.getItem("vt") || "[]"`)) ?? "[]");
    const centre = (href) => value(`(() => { const a = document.querySelector('.ob-sidebar a.ob-nav__link[href="${href}"]'); const r = a.getBoundingClientRect(); return { x: r.x + r.width / 2, y: r.y + r.height / 2 }; })()`);
    const hover = async (href) => {
      const box = await centre(href);
      await S("Input.dispatchMouseEvent", { type: "mouseMoved", x: box.x, y: box.y });
      return box;
    };
    const click = async (href) => {
      const box = await hover(href);
      // moderate eagerness: a short hover starts the prefetch
      for (let i = 0; i < 30 && !seen.some((r) => r.path === href && r.purpose); i++) await wait(100);
      await S("Input.dispatchMouseEvent", { type: "mousePressed", x: box.x, y: box.y, button: "left", clickCount: 1 });
      await S("Input.dispatchMouseEvent", { type: "mouseReleased", x: box.x, y: box.y, button: "left", clickCount: 1 });
      assert.ok(await settle(`location.pathname === "${href}" && document.readyState === "complete"`), `arrived at ${href}`);
      await wait(500);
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
    for (const href of ["/", "/questions", "/settings", "/lifecycle"]) await hover(href).then(() => wait(700));
    const stillAt = await value("location.pathname");
    assert.deepEqual(seen.slice(quiet).filter((r) => r.dest === "document" || r.purpose), [], "hovering Needs you, Questions, Settings and Product lifecycle asks for no page");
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
    assert.ok(!seen.some((r) => r.purpose && ["/", "/questions", "/settings", "/lifecycle", "/health/machine"].includes(r.path)));
    // No console error, exception or CSP violation on any of the pages.
    const bad = events.filter((e) => (e.method === "Log.entryAdded" && ["error", "warning"].includes(e.params.entry.level) && !/favicon/.test(e.params.entry.url ?? "")) || e.method === "Runtime.exceptionThrown" || (e.method === "Runtime.consoleAPICalled" && e.params.type === "error"));
    assert.deepEqual(bad.map((e) => e.params.entry?.text ?? e.params.exceptionDetails?.text), [], "nothing in the console log");
    // Control: the log does record a CSP refusal, so the empty list above means something.
    await value(`fetch("http://127.0.0.1:9/").catch(() => {})`);
    await wait(500);
    assert.ok(events.some((e) => e.method === "Log.entryAdded" && /Content Security Policy/.test(e.params.entry.text)), "the control request is refused by the CSP and logged");
    ws.close();
  } finally {
    chrome.kill();
    await wait(300);
    server.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  }
});
