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
    const settle = async (expr, what, ms = 20_000) => {
      for (const end = Date.now() + ms; Date.now() < end; ) {
        if (await value(expr).catch(() => false)) return true;
        await wait(100);
      }
      assert.fail(`timed out waiting for: ${what}`);
    };
    await S("Runtime.enable");
    await S("Log.enable");
    await S("Page.enable");
    const go = async (path) => {
      await S("Page.navigate", { url: `http://127.0.0.1:${port}${path}` });
      await settle(`location.pathname === ${JSON.stringify(path.split("?")[0])} && document.readyState === "complete" && !!document.querySelector("main")`, `${path} loaded`);
    };
    const reload = async () => {
      await S("Page.reload");
      await settle(`document.readyState === "complete" && !!document.querySelector("main")`, "reloaded");
    };
    const stored = (k = KEY) => value(`localStorage.getItem(${JSON.stringify(k)})`);
    // fill: set a field's value the way typing does (an input event), after focusing it.
    const fill = (sel, text) => value(`(() => { const el = document.querySelector(${JSON.stringify(sel)}); el.focus(); el.value = ${JSON.stringify(text)}; el.dispatchEvent(new Event("input", { bubbles: true })); return true; })()`);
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
    await settle(`(localStorage.getItem(${JSON.stringify(KEY)}) || "").includes("pantry tracker")`, "the draft is saved");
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
          await value(`localStorage.setItem("ob-theme", ${JSON.stringify(theme)}), document.documentElement.setAttribute("data-theme", ${JSON.stringify(theme)}), window.scrollTo(0, 0)`);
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
    await settle(`localStorage.getItem(${JSON.stringify(KEY)}) === null`, "the draft is removed");
    assert.equal(await note(), "Draft discarded.");
    assert.equal(await value(`document.getElementById("f-name").value === "" && document.getElementById("f-what").value === "" && !document.getElementById("f-platform-web").checked && document.getElementById("f-character").value === ""`), true, "the form is back to what the server rendered");
    await reload();
    await settle(`document.getElementById("f-name") && document.readyState === "complete"`, "form after discard");
    assert.equal(await note(), null, "nothing comes back after Discard");
    assert.equal(await value(`document.getElementById("f-name").value`), "");

    // ---- a failed create keeps the draft, and the server's values win over it ----
    await fill("#f-name", "fail-me");
    await fill("#f-what", "Server values win.");
    await settle(`(localStorage.getItem(${JSON.stringify(KEY)}) || "").includes("Server values win")`, "saved before the submit");
    await value(`document.querySelector("form.studio-brief button[type=submit]").click()`);
    await settle(`location.pathname === "/products/new" && !!document.querySelector(".ob-callout--danger") && document.readyState === "complete"`, "the refusal page");
    assert.equal(await value(`document.getElementById("f-name").value`), "fail-me");
    assert.equal(await note(), null, "the server's own values: no restore note");
    assert.ok((await stored()).includes("Server values win"), "the failed submit kept the draft");

    // ---- a created product clears it ----
    await fill("#f-name", "pantry");
    await settle(`(localStorage.getItem(${JSON.stringify(KEY)}) || "").includes('"pantry"')`, "saved again");
    await value(`document.querySelector("form.studio-brief button[type=submit]").click()`);
    await settle(`location.pathname === "/products/created" && document.readyState === "complete"`, "the created page");
    await settle(`localStorage.getItem(${JSON.stringify(KEY)}) === null`, "the draft is cleared once the product exists");

    // ---- a question's answer ----
    await go("/questions");
    const AK = "studio.draft.v1:question:Q-1";
    await settle(`!!document.getElementById("answer-Q-1")`, "the answer box");
    await fill("#answer-Q-1", "Call it pantry.");
    await settle(`(localStorage.getItem(${JSON.stringify(AK)}) || "").includes("Call it pantry")`, "the answer is saved");
    await value(`localStorage.setItem("studio.draft.v1:question:Q-99", JSON.stringify({ v: 1, at: Date.now(), f: { answer: "for a question that is gone" } })), localStorage.setItem("studio.draft.v1:/old", JSON.stringify({ v: 1, at: Date.now() - 31 * 86400000, f: { a: "old" } }))`);
    await reload();
    await settle(`document.getElementById("answer-Q-1")?.value === "Call it pantry." && !!document.querySelector(".studio-draft")`, "the answer is back");
    await settle(`localStorage.getItem("studio.draft.v1:question:Q-99") === null && localStorage.getItem("studio.draft.v1:/old") === null`, "a draft of a question that is not open, and an old draft, are dropped");
    assert.ok(await stored(AK), "the open question's draft stays");
    await value(`document.querySelector("form.studio-answer button[type=submit]").click()`);
    await settle(`location.pathname === "/questions" && location.search === "?done=answered" && document.readyState === "complete"`, "the answer is recorded");
    await settle(`localStorage.getItem(${JSON.stringify(AK)}) === null`, "the answered question's draft is dropped");

    // ---- no console error or CSP violation anywhere ----
    const bad = events.filter((e) => (e.method === "Log.entryAdded" && ["error", "warning"].includes(e.params.entry.level) && !/favicon/.test(e.params.entry.url ?? "") && !/status of 422/.test(e.params.entry.text)) || e.method === "Runtime.exceptionThrown");
    assert.deepEqual(bad.map((e) => e.params.entry?.text ?? e.params.exceptionDetails?.text), []);
    ws.close();
  } finally {
    chrome.kill();
    await wait(300);
    server.closeAllConnections?.();
    server.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
  }
});
