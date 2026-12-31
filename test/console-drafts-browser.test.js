// Headless Chrome against a fixture Console: what is typed into the New product form and into a question's
// answer box is kept in the browser (localStorage) and comes back after a reload and after the Console
// restarts; Discard and a successful create clear it; a failed create keeps it. Throwaway profile and home,
// random port (never the real Console's), temp state folder, a stub `studio`. Runs when Chrome is installed
// (CHROME_PATH, or the usual macOS and Linux locations); skipped otherwise. SHOTS_DIR=<folder> saves screenshots.
// Every wait is on a condition in the page, never a fixed sleep (the 100 ms in the loop is only the poll).
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { ask } from "../lib/director.js";
import { createServer } from "../dashboard/server.js";

const CHROME = [process.env.CHROME_PATH, "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/usr/bin/google-chrome", "/usr/bin/google-chrome-stable", "/usr/bin/chromium"].find((p) => p && existsSync(p));
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const SHOTS = process.env.SHOTS_DIR || "";
const LOOKS = { ok: true, repo: "example-org/platform", characters: ["crisp", "soft", "editorial"], accents: ["ember", "blue", "violet", "teal"], free: ["violet", "teal"] };
const KEY = "studio.draft.v1:/products/new";

test("headless Chrome: drafts survive a reload and a Console restart, Discard and a created product clear them", { skip: CHROME ? false : "Chrome is not installed", timeout: 240_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "studio-drafts-"));
  const home = join(dir, "home");
  mkdirSync(home);
  const stateDir = join(dir, "state");
  mkdirSync(join(stateDir, "director"), { recursive: true, mode: 0o700 });
  chmodSync(stateDir, 0o700);
  ask(stateDir, { project: "example-project", action: "question", summary: "What should the first product be called?", tier: "chat" }, new Date());
  const stub = join(dir, "studio");
  writeFileSync(stub, `#!/usr/bin/env node
const { spawnSync } = require("node:child_process");
const a = process.argv.slice(2);
const out = (v) => { process.stdout.write(typeof v === "string" ? v : JSON.stringify(v)); process.exit(0); };
if (a[0] === "questions") {
  const r = spawnSync(process.execPath, [${JSON.stringify(resolve("lib/director-cli.js"))}, ...a], { env: { PATH: process.env.PATH, STUDIO_STATE_DIR: ${JSON.stringify(stateDir)} }, encoding: "utf8" });
  process.stdout.write(r.stdout); process.exit(r.status);
}
if (a[0] === "config" && a[1] === "list") out([]);
if (a[0] === "product" && a[1] === "looks") out(${JSON.stringify(LOOKS)});
if (a[0] === "product" && a[1] === "list") out({ ok: true, repo: "example-org/platform", products: [] });
if (a[0] === "product" && a[1] === "new") {
  process.stdin.resume(); process.stdin.on("end", () => {
    if (a[2].startsWith("fail-")) { process.stderr.write("refused: the stub refuses this name\\n"); process.exit(1); }
    out("create  worktree /srv/checkouts/platform/.claude/worktrees/product-" + a[2] + " on product/" + a[2] + "-kickoff from origin/main\\n");
  });
} else process.exit(9);
`);
  chmodSync(stub, 0o755);
  const make = (port = 0) => {
    const s = createServer({ stateDir, keepSessions: true, studioBin: stub, studioCommand: () => "studio", harnessStatus: async () => ({ branch: "main", clean: true, commit: "abc1234", date: "2026-12-28", ahead: 0, behind: 0 }), repoCacheMs: 0, repoRecheckMs: 0 });
    return new Promise((r) => s.listen(port, "127.0.0.1", () => r(s)));
  };
  let server = await make();
  const port = server.address().port;
  assert.ok(port !== 4317 && port !== 4318);
  const launchKey = server.launchKey;
  const restart = async () => {
    await new Promise((r) => (server.closeAllConnections?.(), server.close(r)));
    server = await make(port);
  };
  const env = { PATH: process.env.PATH, HOME: home, CFFIXED_USER_HOME: home };
  const chrome = spawn(CHROME, ["--headless=new", "--use-mock-keychain", "--password-store=basic", "--remote-debugging-port=0", `--user-data-dir=${join(dir, "profile")}`, "--no-first-run", "--no-default-browser-check", "--disable-gpu", "--no-sandbox", "--window-size=1440,900", "about:blank"], { stdio: ["ignore", "ignore", "pipe"], env });
  try {
    const wsUrl = await new Promise((resolve_, reject) => {
      let buf = "";
      chrome.stderr.on("data", (d) => {
        buf += d;
        const m = /DevTools listening on (ws:\S+)/.exec(buf);
        if (m) resolve_(m[1]);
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
    const value = async (expr) => {
      const r = await S("Runtime.evaluate", { expression: expr, returnByValue: true, awaitPromise: true });
      if (r.exceptionDetails) throw new Error(`page script failed: ${r.exceptionDetails.exception?.description ?? r.exceptionDetails.text}`);
      return r.result?.value;
    };
    // call(fn, ...args): run a fixed function in the page with the arguments passed as CDP values, never spliced into code.
    const call = async (fn, ...args) => {
      const globalId = (await S("Runtime.evaluate", { expression: "globalThis" })).result.objectId; // fresh: a navigation ends the old one
      const r = await S("Runtime.callFunctionOn", { objectId: globalId, functionDeclaration: String(fn), arguments: args.map((value) => ({ value })), returnByValue: true, awaitPromise: true });
      if (r.exceptionDetails) throw new Error(`page script failed: ${r.exceptionDetails.exception?.description ?? r.exceptionDetails.text}`);
      return r.result?.value;
    };
    const poll = async (check, what, ms = 20_000) => {
      for (const end = Date.now() + ms; Date.now() < end; ) {
        if (await check().catch(() => false)) return true;
        await wait(100);
      }
      assert.fail(`timed out waiting for: ${what}`);
    };
    const settle = (expr, what, ms) => poll(() => value(expr), what, ms); // expr is fixed text, no values in it
    const waitCall = (what, fn, ...args) => poll(() => call(fn, ...args), what);
    const saved_ = (key, text) => waitCall(`${key} holds ${text}`, (k, t) => (localStorage.getItem(k) || "").includes(t), key, text);
    const removed_ = (key) => waitCall(`${key} is removed`, (k) => localStorage.getItem(k) === null, key);
    await S("Runtime.enable");
    await S("Log.enable");
    await S("Page.enable");
    const go = async (path) => {
      await S("Page.navigate", { url: `http://127.0.0.1:${port}${path}` });
      await waitCall(`${path} loaded`, (p) => location.pathname === p && document.readyState === "complete" && !!document.querySelector("main"), path.split("?")[0]);
    };
    const reload = async () => {
      await S("Page.reload");
      await settle(`document.readyState === "complete" && !!document.querySelector("main")`, "reloaded");
    };
    const stored = (k = KEY) => call((key) => localStorage.getItem(key), k);
    // fill: set a field's value the way typing does (an input event), after focusing it.
    const fill = (sel, text) => call((q, t) => { const el = document.querySelector(q); el.focus(); el.value = t; el.dispatchEvent(new Event("input", { bubbles: true })); return true; }, sel, text);
    const note = () => value(`document.querySelector(".studio-draft")?.textContent ?? null`);

    await S("Page.navigate", { url: `http://127.0.0.1:${port}/?k=${launchKey}` });
    await settle(`location.pathname === "/" && document.readyState === "complete"`, "signed in");

    // ---- New product: type, wait for the save, reload ----
    await go("/products/new");
    assert.equal(await note(), null, "a fresh form has no note");
    await value(`document.getElementById("f-name").focus()`);
    await S("Input.insertText", { text: "pantry" }); // real typing into the name
    await fill("#f-what", "A pantry tracker for two people.");
    await fill("#f-c_collect", "email addresses");
    await value(`(() => { document.getElementById("f-platform-web").click(); document.getElementById("f-platform-ios").click(); const c = document.getElementById("f-character"); c.value = "soft"; c.dispatchEvent(new Event("change", { bubbles: true })); const m = document.getElementById("f-c_currency"); m.value = "GBP"; m.dispatchEvent(new Event("change", { bubbles: true })); return true; })()`);
    await saved_(KEY, "pantry tracker");
    const saved = JSON.parse(await stored());
    assert.equal(saved.v, 1);
    assert.deepEqual(saved.f.platform, ["web", "ios"]);
    assert.equal(saved.f.character, "soft");
    assert.ok(!("csrf" in saved.f), "the CSRF token is never saved");
    assert.ok(!(await stored()).includes((await value(`document.querySelector('input[name=csrf]').value`))), "nor its value");

    const restoredForm = `(() => { const v = (id) => document.getElementById(id); return v("f-name").value === "pantry" && v("f-what").value === "A pantry tracker for two people." && v("f-c_collect").value === "email addresses" && v("f-platform-web").checked && v("f-platform-ios").checked && !v("f-platform-api").checked && v("f-character").value === "soft" && v("f-c_currency").value === "GBP"; })()`;
    await reload();
    await settle(`!!document.querySelector(".studio-draft")`, "the note after a reload");
    assert.match(await note(), /^Restored what you had written \(saved (just now|\d+ minutes? ago)\)\.Discard draft$/);
    assert.equal(await value(restoredForm), true, "every field is back");
    assert.equal(await value(`document.querySelector("form.studio-brief").firstElementChild.classList.contains("studio-draft")`), true, "the note is at the top of the form");

    // ---- screenshots of the restored note ----
    if (SHOTS) {
      mkdirSync(SHOTS, { recursive: true });
      const { writeFileSync: save } = await import("node:fs");
      for (const [w, h, mobile] of [[1440, 900, false], [390, 844, true]]) {
        await S("Emulation.setDeviceMetricsOverride", { width: w, height: h, deviceScaleFactor: 2, mobile });
        for (const theme of ["light", "dark"]) {
          await call((t) => { localStorage.setItem("ob-theme", t); document.documentElement.setAttribute("data-theme", t); window.scrollTo(0, 0); }, theme);
          await settle(`!!document.querySelector(".studio-draft") && document.fonts.status === "loaded" && document.getAnimations().length === 0 && !document.documentElement.matches(":active-view-transition")`, "fonts, animations and note for the screenshot");
          const { data } = await S("Page.captureScreenshot", { format: "png" });
          save(join(SHOTS, `restored-note-${w}-${theme}.png`), Buffer.from(data, "base64"));
        }
      }
      await S("Emulation.clearDeviceMetricsOverride");
      await value(`localStorage.removeItem("ob-theme"), document.documentElement.removeAttribute("data-theme")`);
    }

    // ---- the Console restarts: the draft is in the browser, so it is still there ----
    await restart();
    await reload();
    await settle(`!!document.querySelector(".studio-draft")`, "the note after the Console restarted");
    assert.equal(await value(restoredForm), true, "every field is back after a restart");

    // ---- Discard ----
    await value(`[...document.querySelectorAll(".studio-draft button")].find((b) => b.textContent === "Discard draft").click()`);
    await removed_(KEY);
    assert.equal(await note(), "Draft discarded.");
    assert.equal(await value(`document.getElementById("f-name").value === "" && document.getElementById("f-what").value === "" && !document.getElementById("f-platform-web").checked && document.getElementById("f-character").value === ""`), true, "the form is back to what the server rendered");
    await reload();
    await settle(`document.getElementById("f-name") && document.readyState === "complete"`, "form after discard");
    assert.equal(await note(), null, "nothing comes back after Discard");
    assert.equal(await value(`document.getElementById("f-name").value`), "");

    // ---- a failed create keeps the draft, and the server's values win over it ----
    await fill("#f-name", "fail-me");
    await fill("#f-what", "Server values win.");
    await saved_(KEY, "Server values win");
    await value(`document.querySelector("form.studio-brief button[type=submit]").click()`);
    await settle(`location.pathname === "/products/new" && !!document.querySelector(".ob-callout--danger") && document.readyState === "complete"`, "the refusal page");
    assert.equal(await value(`document.getElementById("f-name").value`), "fail-me");
    assert.equal(await note(), null, "the server's own values: no restore note");
    assert.ok((await stored()).includes("Server values win"), "the failed submit kept the draft");

    // ---- a created product clears it ----
    await fill("#f-name", "pantry");
    await saved_(KEY, '"pantry"');
    await value(`document.querySelector("form.studio-brief button[type=submit]").click()`);
    await settle(`location.pathname === "/products" && location.hash === "#product-pantry" && document.readyState === "complete"`, "the Products page after create");
    await removed_(KEY);

    // ---- the clear marker works once: a page left open cannot erase a newer draft ----
    await call(() => localStorage.setItem("studio.draft.v1:/products/new", JSON.stringify({ v: 1, at: Date.now(), f: { name: "newer-from-another-tab" } })));
    const survived = await call(async () => {
      document.body.append(document.createElement("div")); // a change of the page: the observer runs
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
      await new Promise((r) => setTimeout(r, 50));
      return localStorage.getItem("studio.draft.v1:/products/new") !== null;
    });
    assert.equal(survived, true, "a later change of the page does not clear a newer draft");
    await call(() => localStorage.removeItem("studio.draft.v1:/products/new"));

    // ---- a refused POST: the page says only what is true about the draft ----
    const refuse = () => call(() => { const f = document.querySelector("form.studio-brief"); f.querySelector("input[name=csrf]").value = "0".repeat(64); f.noValidate = true; f.submit(); return true; });
    await go("/products/new");
    await fill("#f-name", "typed-text");
    await saved_(KEY, "typed-text");
    await refuse();
    await settle(`document.readyState === "complete" && !!document.querySelector("[data-draft-refused]")`, "the refusal page");
    await settle(`document.querySelector("[data-draft-text]").textContent === "What you wrote is saved in this browser. Nothing was sent."`, "the note is upgraded when a draft is found");
    assert.equal(await value(`document.querySelector("[data-draft-back] a").getAttribute("href")`), "/products/new");
    await call(() => localStorage.removeItem("studio.draft.v1:/products/new"));
    await go("/products/new");
    await refuse();
    await settle(`document.readyState === "complete" && !!document.querySelector("[data-draft-refused]")`, "the second refusal page");
    await settle(`document.querySelector("[data-draft-text]").textContent === "Nothing was sent. Go back with the browser's Back button to keep what you typed."`, "with no draft: the Back button");
    assert.equal(await value(`!!document.querySelector("[data-draft-back]")`), false, "and no link that would lead to an empty form");

    // ---- a question's answer ----
    await go("/questions");
    await settle(`!!document.getElementById("answer-Q-1")`, "the answer box");
    // The key names the question and when it was asked, so a reused ref after a reset never gets old text.
    const AK = `studio.draft.v1:${await value(`document.getElementById("answer-Q-1").form.dataset.draft`)}`;
    assert.match(AK, /^studio\.draft\.v1:question:Q-1:\d{13}$/);
    await fill("#answer-Q-1", "Call it pantry.");
    await saved_(AK, "Call it pantry");
    await value(`localStorage.setItem("studio.draft.v1:question:Q-1:1000", JSON.stringify({ v: 1, at: Date.now(), f: { answer: "from before a state reset" } })), localStorage.setItem("studio.draft.v1:question:Q-99", JSON.stringify({ v: 1, at: Date.now(), f: { answer: "for a question that is gone" } })), localStorage.setItem("studio.draft.v1:/old", JSON.stringify({ v: 1, at: Date.now() - 31 * 86400000, f: { a: "old" } }))`);
    await reload();
    await settle(`document.getElementById("answer-Q-1")?.value === "Call it pantry." && !!document.querySelector(".studio-draft")`, "the answer is back");
    await waitCall("a draft of a question that is not open, one of a reused ref, and an old draft, are dropped", () => ["studio.draft.v1:question:Q-99", "studio.draft.v1:question:Q-1:1000", "studio.draft.v1:/old"].every((k) => localStorage.getItem(k) === null));
    assert.equal(await call(() => document.getElementById("answer-Q-1").value), "Call it pantry.", "and the reused ref's old text never reached the box");
    assert.ok(await stored(AK), "the open question's draft stays");
    await value(`document.querySelector("form.studio-answer button[type=submit]").click()`);
    await settle(`location.pathname === "/questions" && location.search === "?done=answered" && document.readyState === "complete"`, "the answer is recorded");
    await removed_(AK);

    // ---- the Lessons page's Add form ----
    const LK = "studio.draft.v1:/lessons/add";
    await go("/lessons");
    await value(`document.querySelector("details.studio-lesson-add").open = true`);
    await fill("#la-title", "Lesson drafts are kept");
    await fill("#la-what", "The text was typed and then the tab closed.");
    await saved_(LK, "the tab closed");
    await restart();
    await reload();
    await settle(`document.getElementById("la-what")?.value === "The text was typed and then the tab closed." && document.getElementById("la-title").value === "Lesson drafts are kept" && !!document.querySelector(".studio-draft")`, "the lesson draft is back after a restart");
    await fill("#la-fix", "Kept in the browser.");
    await saved_(LK, "Kept in the browser");
    await value(`document.querySelector("form.studio-lesson-add__form button[type=submit]").click()`);
    await settle(`location.pathname === "/lessons" && /done=lesson-added/.test(location.search) && document.readyState === "complete"`, "the lesson is recorded");
    await removed_(LK);
    assert.equal(await value(`document.querySelectorAll("li.studio-lesson").length`), 1);

    // ---- no console error or CSP violation anywhere ----
    const bad = events.filter((e) => (e.method === "Log.entryAdded" && ["error", "warning"].includes(e.params.entry.level) && !/favicon/.test(e.params.entry.url ?? "") && !/status of (422|403)/.test(e.params.entry.text)) || e.method === "Runtime.exceptionThrown") // a cross-document view transition the test's own quick reload or submit cut short is the browser's, not the page's
      .filter((e) => !/ViewTransition/.test(e.params.exceptionDetails?.exception?.description ?? ""));
    assert.deepEqual(bad.map((e) => e.params.entry?.text ?? JSON.stringify(e.params.exceptionDetails)), []);
    ws.close();
  } finally {
    chrome.kill();
    await wait(300);
    server.closeAllConnections?.();
    server.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  }
});
