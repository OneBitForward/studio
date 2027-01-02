// Headless Chrome at 320 and 390 px against a fixture Console: a question with long answer labels, a 100-character
// label with no spaces and a title with a long unbroken token must not widen the page. The labels wrap inside
// full-width buttons. Throwaway profile and home, random port (never the real Console's), temp state folder, a stub
// `studio`. Runs when Chrome is installed (CHROME_PATH or the usual locations); skipped otherwise.
// SHOTS_DIR=<folder> also saves dark screenshots.
import { test } from "node:test";
import assert from "node:assert/strict";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ask, state as questionState } from "../lib/director.js";
import { createServer } from "../dashboard/server.js";
import { CHROME, launchBrowser, wait } from "./browser-fixtures.js";
const SHOTS = process.env.SHOTS_DIR || "";

test("headless Chrome at 320 and 390 px: long answer labels wrap, the page never scrolls sideways", { skip: CHROME ? false : "Chrome is not installed", timeout: 180_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "studio-qoverflow-"));
  const stateDir = join(dir, "state");
  mkdirSync(join(stateDir, "director"), { recursive: true, mode: 0o700 });
  chmodSync(stateDir, 0o700);
  const options = ["Book on sale on all chosen stores + website live", "Website live with email sign-up; book on sale later", "Book on sale + website + social pages posting weekly", "x".repeat(100)];
  ask(stateDir, { project: "example-project", action: "question", summary: `Meals brief, question 3 of 5 (what launched means): that section of the brief is empty. Which of these should count as launched for version 1? ${"y".repeat(90)}`, options, tier: "chat" }, new Date());
  const stub = join(dir, "studio");
  writeFileSync(stub, `#!/usr/bin/env node
const a = process.argv.slice(2);
if (a[0] === "questions") { process.stdout.write(${JSON.stringify(JSON.stringify(questionState(stateDir, new Date())))}); process.exit(0); }
if (a[0] === "config" && a[1] === "list") { process.stdout.write("[]"); process.exit(0); }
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
    const S = await browser.page();
    const value = async (expr) => { const r = await S("Runtime.evaluate", { expression: expr, returnByValue: true, awaitPromise: true }); if (r.exceptionDetails) throw new Error(`page script failed: ${r.exceptionDetails.exception?.description ?? r.exceptionDetails.text}`); return r.result?.value; };
    await S("Runtime.enable");
    await S("Page.enable");
    let first = true;
    for (const w of [390, 320, 1280]) {
      await S("Emulation.setDeviceMetricsOverride", { width: w, height: 844, deviceScaleFactor: 2, mobile: w < 700 });
      await S("Page.navigate", { url: `http://127.0.0.1:${port}/${first ? `?k=${server.launchKey}` : ""}` });
      first = false;
      for (const end = Date.now() + 20_000; Date.now() < end && !(await value(`document.readyState === "complete" && !!document.querySelector(".studio-answer__options")`)); ) await wait(100);
      await value(`localStorage.setItem("ob-theme", "dark"), document.documentElement.setAttribute("data-theme", "dark")`);
      await wait(200);
      const m = await value(`(() => {
        const root = document.documentElement, card = document.querySelector(".studio-question") ?? document.querySelector(".studio-answer").closest(".ob-card");
        const c = card.getBoundingClientRect();
        const inside = (el) => { const r = el.getBoundingClientRect(); return r.left >= c.left - 1 && r.right <= c.right + 1; };
        const btns = [...document.querySelectorAll(".studio-answer__options .ob-button")];
        return { scroll: root.scrollWidth, client: root.clientWidth, buttonsInside: btns.every(inside), textareaInside: [...card.querySelectorAll("textarea")].every(inside),
          fullWidth: btns.every((b) => Math.abs(b.getBoundingClientRect().width - btns[0].getBoundingClientRect().width) < 1),
          minHeight: Math.min(...btns.map((b) => b.getBoundingClientRect().height)), firstHeight: btns[0].getBoundingClientRect().height };
      })()`);
      if (SHOTS) { mkdirSync(SHOTS, { recursive: true }); const { data } = await S("Page.captureScreenshot", { format: "png" }); writeFileSync(join(SHOTS, `question-${w}.png`), Buffer.from(data, "base64")); }
      assert.ok(m.scroll <= m.client, `${w}px: page scrolls sideways (${m.scroll} > ${m.client})`);
      assert.ok(m.buttonsInside && m.textareaInside, `${w}px: buttons and note stay inside the card`);
      if (w < 700) assert.ok(m.minHeight >= 44, `${w}px: buttons keep a touch-sized height`);
      if (w < 700) { assert.ok(m.fullWidth, `${w}px: buttons share the card's full width`); assert.ok(m.firstHeight > 44, `${w}px: a long label wraps onto several lines`); }
    }
  } finally {
    await browser?.close();
    await new Promise((r) => server.close(r));
    rmSync(dir, { recursive: true, force: true });
  }
});
