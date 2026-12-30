// Headless Chrome against a fixture Console: the Director's note with an answer. The note typed on a question card
// is kept in the browser and comes back after a reload; choosing Changes without a note opens the page that asks
// what should change, which shares the card's draft; a recorded answer clears the draft. Without script the same
// flow works with plain forms. At 390 px: no sideways scroll, one vertical scrollbar, 44 px targets. Throwaway
// profile and home, random port (never the real Console's), temp state folder, a stub `studio`. Runs when Chrome is
// installed (CHROME_PATH, or the usual macOS and Linux locations); skipped otherwise. SHOTS_DIR=<folder> saves
// screenshots at 1440 and 390, light and dark. Every wait is on a condition in the page.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { ask, findQuestion, record } from "../lib/director.js";
import { createServer } from "../dashboard/server.js";

const CHROME = [process.env.CHROME_PATH, "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/usr/bin/google-chrome", "/usr/bin/google-chrome-stable", "/usr/bin/chromium"].find((p) => p && existsSync(p));
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
const SHOTS = process.env.SHOTS_DIR || "";

test("headless Chrome: the note with an answer: autosaved, the note page, no script, narrow layout", { skip: CHROME ? false : "Chrome is not installed", timeout: 240_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "studio-note-"));
  const home = join(dir, "home");
  mkdirSync(home);
  const stateDir = join(dir, "state");
  mkdirSync(join(stateDir, "director"), { recursive: true, mode: 0o700 });
  chmodSync(stateDir, 0o700);
  const q = (input) => ask(stateDir, { project: "example-project", action: "question", ...input }, new Date()).question.ref;
  const done = q({ summary: "Spec and prototype for example-project ready", options: ["approve", "changes"] });
  record(stateDir, { ref: done, answer: "changes", note: "Make the empty state friendlier.\nKeep the colours.", source: "cli", by: "cli:test" });
  const spec = q({ summary: "Spec and prototype for example-project ready (second round)", options: ["approve", "changes"] });
  const validation = q({ summary: "Validation for example-project: go, no-go or change direction?", options: ["go", "no-go", "change direction"] });
  const spend = q({ action: "spend", summary: "Buy the example-project domain for one year?", options: ["Approve", "Decline"] });
  const automate = q({ summary: "Automate the weekly export?", options: ["Build it", "Keep manual"] });
  const naming = q({ summary: "What should the product be called?" });
  const stub = join(dir, "studio");
  writeFileSync(stub, `#!/usr/bin/env node
const { spawnSync } = require("node:child_process");
const a = process.argv.slice(2);
if (a[0] === "questions") {
  const r = spawnSync(process.execPath, [${JSON.stringify(resolve("lib/director-cli.js"))}, ...a], { env: { PATH: process.env.PATH, STUDIO_STATE_DIR: ${JSON.stringify(stateDir)} }, encoding: "utf8" });
  process.stdout.write(r.stdout); process.exit(r.status);
}
if (a[0] === "config" && a[1] === "list") { process.stdout.write("[]"); process.exit(0); }
process.exit(9);
`);
  chmodSync(stub, 0o755);
  const server = createServer({ stateDir, keepSessions: true, studioBin: stub, studioCommand: () => "studio", harnessStatus: async () => ({ branch: "main", clean: true, commit: "abc1234", date: "2026-12-28", ahead: 0, behind: 0 }), repoCacheMs: 0, repoRecheckMs: 0 });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const port = server.address().port;
  assert.ok(port !== 4317 && port !== 4318);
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
    // call(fn, ...args): a fixed function run in the page, with the arguments passed as CDP values.
    const call = async (fn, ...args) => {
      const globalId = (await S("Runtime.evaluate", { expression: "globalThis" })).result.objectId;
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
    const until = (what, fn, ...args) => poll(() => call(fn, ...args), what);
    const loaded = (what, path) => until(what, (p) => location.pathname === p && document.readyState === "complete" && !!document.querySelector("main"), path);
    await S("Runtime.enable");
    await S("Log.enable");
    await S("Page.enable");
    const go = async (path) => {
      await S("Page.navigate", { url: `http://127.0.0.1:${port}${path}` });
      await loaded(`${path} loaded`, path.split("?")[0]);
    };
    const fill = (sel, text) => call((s, t) => { const el = document.querySelector(s); el.focus(); el.value = t; el.dispatchEvent(new Event("input", { bubbles: true })); return true; }, sel, text);
    const click = (sel, label) => call((s, l) => { const b = [...document.querySelectorAll(s)].find((x) => x.textContent.trim() === l); b.click(); return true; }, sel, label);
    const keyOf = (ref) => call((r) => `studio.draft.v1:${document.getElementById(`note-${r}`).form.dataset.draft}`, ref);
    const stored = (k) => call((key) => localStorage.getItem(key), k);

    await S("Page.navigate", { url: `http://127.0.0.1:${port}/?k=${server.launchKey}` });
    await loaded("signed in", "/");

    // ---- the card's note is a draft: saved while typing, back after a reload ----
    await go("/questions");
    const SK = await keyOf(spec);
    assert.match(SK, new RegExp(`^studio\\.draft\\.v1:question:${spec}:\\d{13}$`));
    await fill(`#note-${spec}`, "Swap the order of the first two screens.");
    await until("the note is saved", (k) => (localStorage.getItem(k) || "").includes("Swap the order"), SK);
    await S("Page.reload");
    await until("the note is back", (r) => document.getElementById(`note-${r}`)?.value === "Swap the order of the first two screens." && !!document.querySelector(".studio-draft"), spec);
    // Nothing moves when an option is chosen: the field is there before, and the buttons stay where they are.
    const before = await call((r) => document.querySelector(`#note-${r}`).closest("form").querySelector(".studio-answer__options").getBoundingClientRect().top, spec);
    await call((r) => document.querySelector(`#note-${r}`).closest("form").querySelector("button[value=changes]").focus(), spec);
    assert.equal(await call((r) => document.querySelector(`#note-${r}`).closest("form").querySelector(".studio-answer__options").getBoundingClientRect().top, spec), before);

    // ---- screenshots: the cards with a note typed, the history with a note ----
    const shot = async (name, ready, ...args) => {
      if (!SHOTS) return;
      mkdirSync(SHOTS, { recursive: true });
      for (const [w, h, mobile] of [[1440, 900, false], [390, 844, true]]) {
        await S("Emulation.setDeviceMetricsOverride", { width: w, height: h, deviceScaleFactor: 2, mobile });
        for (const theme of ["light", "dark"]) {
          await call((t) => { localStorage.setItem("ob-theme", t); document.documentElement.setAttribute("data-theme", t); }, theme);
          await call(ready, ...args);
          await until(`fonts and animations for ${name}`, () => document.fonts.status === "loaded" && document.getAnimations().length === 0 && !document.documentElement.matches(":active-view-transition"));
          const { data } = await S("Page.captureScreenshot", { format: "png", captureBeyondViewport: false });
          writeFileSync(join(SHOTS, `${name}-${w}-${theme}.png`), Buffer.from(data, "base64"));
        }
      }
      await S("Emulation.clearDeviceMetricsOverride");
      await call(() => { localStorage.removeItem("ob-theme"); document.documentElement.removeAttribute("data-theme"); });
    };
    await shot("card-note", () => document.querySelector(".studio-questions").scrollIntoView());
    await shot("history-note", () => document.getElementById("history").scrollIntoView());

    // ---- at 390: no sideways scroll, one vertical scrollbar (the page's), 44 px targets ----
    await S("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
    await until("narrow layout", () => window.innerWidth === 390);
    const narrow = await call(() => {
      const html = document.documentElement;
      const scrollers = [...document.querySelectorAll("body *")].filter((el) => {
        const s = getComputedStyle(el);
        return /(auto|scroll)/.test(s.overflowY) && el.scrollHeight > el.clientHeight + 1 && el.tagName !== "TEXTAREA" && !el.matches("pre, code, [popover]");
      }).map((el) => el.className || el.tagName);
      const small = [...document.querySelectorAll(".studio-answer button, .studio-note__text")].filter((el) => {
        const r = el.getBoundingClientRect();
        return r.height < 44 || r.width < 44;
      }).map((el) => el.textContent || el.id);
      return { sideways: html.scrollWidth > html.clientWidth, scrollers, small };
    });
    assert.deepEqual(narrow, { sideways: false, scrollers: [], small: [] });
    await S("Emulation.clearDeviceMetricsOverride");

    // ---- choosing Changes with the note: recorded at once, the draft is cleared ----
    await click(`form[aria-labelledby="q-${spec}-h"] button`, "Changes");
    await until("recorded", () => location.pathname === "/questions" && location.search === "?done=answered" && document.readyState === "complete");
    await until("the draft is cleared", (k) => localStorage.getItem(k) === null, SK);
    assert.deepEqual([findQuestion(stateDir, spec).answer.answer, findQuestion(stateDir, spec).answer.note], ["changes", "Swap the order of the first two screens."]);

    // ---- a note typed on the card, an option chosen, Cancel on the second page: the note is still in the card ----
    // (the dashboard-tier spend question: its confirm page shows the note; leaving it unchanged keeps the draft)
    const PK = await keyOf(spend);
    await fill(`#note-${spend}`, "Only if it renews under 20 EUR.");
    await until("the spend note is saved", (k) => (localStorage.getItem(k) || "").includes("under 20 EUR"), PK);
    await click(`form[aria-labelledby="q-${spend}-h"] button`, "Approve");
    await loaded("the confirm page", "/questions/answer");
    assert.equal(await call(() => document.getElementById("note-confirm").value), "Only if it renews under 20 EUR.");
    await click(".studio-confirm__actions a", "Cancel");
    await loaded("back on Questions", "/questions");
    await until("the note is still in the card", (r) => document.getElementById(`note-${r}`)?.value === "Only if it renews under 20 EUR.", spend);
    assert.ok((await stored(PK) || "").includes("under 20 EUR"), "the draft was kept");
    assert.equal(findQuestion(stateDir, spend).status, "open", "Cancel records nothing");
    await call((r) => { [...document.querySelectorAll(".studio-draft button")].find((b) => b.closest("form").querySelector(`#note-${r}`)).click(); return true; }, spend);
    await until("draft discarded for the next steps", (k) => localStorage.getItem(k) === null, PK);

    // ---- change direction without a note: the note page asks what should change, on the same draft ----
    const VK = await keyOf(validation);
    await click(`form[aria-labelledby="q-${validation}-h"] button`, "Change direction");
    await loaded("the note page", "/questions/answer");
    assert.equal(await call(() => document.querySelector("label[for=note-confirm]").textContent), "What should change?");
    assert.equal(await call(() => document.querySelector(".studio-confirm__actions button").textContent), "Send Change direction");
    assert.equal(findQuestion(stateDir, validation).status, "open", "nothing recorded yet");
    await fill("#note-confirm", "Aim at small offices instead of families.");
    await until("the note page saves the same draft", (k) => (localStorage.getItem(k) || "").includes("small offices"), VK);
    await shot("note-page", () => window.scrollTo(0, 0));
    await click(".studio-confirm__actions .ob-button--primary", "Send Change direction");
    await until("recorded from the note page", () => location.search === "?done=answered" && document.readyState === "complete");
    await until("its draft is cleared", (k) => localStorage.getItem(k) === null, VK);
    assert.deepEqual([findQuestion(stateDir, validation).answer.answer, findQuestion(stateDir, validation).answer.note], ["change direction", "Aim at small offices instead of families."]);

    // ---- without script: Decline on a dashboard-tier question, the confirm page asks why, Confirm records ----
    await S("Emulation.setScriptExecutionDisabled", { value: true });
    await go("/questions");
    await S("Runtime.evaluate", { expression: "0" }); // CDP evaluation still works with page script off
    await call((r) => { [...document.querySelector(`form[aria-labelledby="q-${r}-h"]`).querySelectorAll("button")].find((b) => b.textContent === "Decline").click(); return true; }, spend);
    await loaded("the confirm page without script", "/questions/answer");
    assert.equal(await call(() => document.querySelector("label[for=note-confirm]").textContent), "Why?");
    assert.equal(await call(() => !!document.querySelector(".studio-draft")), false, "no script: no draft note");
    await call(() => { document.getElementById("note-confirm").value = "Not before the name is final."; return true; });
    await shot("confirm-why", () => window.scrollTo(0, 0));
    await call(() => { document.querySelector(".studio-confirm__actions .ob-button--primary").click(); return true; });
    await until("recorded without script", () => location.search === "?done=answered" && document.readyState === "complete");
    await S("Emulation.setScriptExecutionDisabled", { value: false });
    const a = findQuestion(stateDir, spend).answer;
    assert.deepEqual([a.answer, a.note, a.source], ["Decline", "Not before the name is final.", "console"]);

    // ---- the Director's Changes without script: the note page needs the note, then records changes ----
    await S("Emulation.setScriptExecutionDisabled", { value: true });
    await go("/questions");
    assert.equal(await call((r) => [...document.querySelector(`form[aria-labelledby="q-${r}-h"]`).querySelectorAll("button")].map((b) => b.textContent).join("|"), automate), "Build it|Keep manual|Changes");
    assert.equal(await call((r) => !!document.querySelector(`form[aria-labelledby="q-${r}-h"] button[name=changes][formnovalidate]`), naming), true, "the free-text card has Changes too");
    await call((r) => { [...document.querySelector(`form[aria-labelledby="q-${r}-h"]`).querySelectorAll("button")].find((b) => b.textContent === "Changes").click(); return true; }, automate);
    await loaded("the Changes page", "/questions/answer");
    assert.equal(await call(() => document.getElementById("note-confirm").required), true);
    // The browser itself refuses an empty note: pressing Send stays on the page.
    assert.equal(await call(() => document.querySelector(".studio-confirm__form").checkValidity()), false);
    await call(() => { document.getElementById("note-confirm").value = "Neither: buy the export plugin instead."; return true; });
    await shot("changes-page", () => window.scrollTo(0, 0));
    await call(() => { document.querySelector(".studio-confirm__actions .ob-button--primary").click(); return true; });
    await until("Changes recorded without script", () => location.search === "?done=answered" && document.readyState === "complete");
    await S("Emulation.setScriptExecutionDisabled", { value: false });
    assert.deepEqual([findQuestion(stateDir, automate).answer.answer, findQuestion(stateDir, automate).answer.note], ["changes", "Neither: buy the export plugin instead."]);
    await go("/questions");
    await shot("changes-cards", (r) => document.querySelector(`#q-${r}-h`).scrollIntoView(), naming);

    // ---- no console error or CSP violation anywhere ----
    const bad = events.filter((e) => (e.method === "Log.entryAdded" && ["error", "warning"].includes(e.params.entry.level) && !/favicon/.test(e.params.entry.url ?? "")) || e.method === "Runtime.exceptionThrown")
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
