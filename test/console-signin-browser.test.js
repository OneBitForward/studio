// End to end in headless Chrome: the launch file (a file: page) signs the browser in, the ticket is gone
// from the address and the history, the launch file is deleted, and the same ticket does not work twice.
// Runs when Chrome is installed (CHROME_PATH, or the usual macOS and Linux locations); skipped otherwise.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "../dashboard/server.js";
import { removeLaunchFile, signInFile } from "../dashboard/console-session.js";
import { CHROME, launchBrowser } from "./browser-fixtures.js";

test("headless Chrome: the launch file signs in once, and no ticket stays in the address or the history", { skip: CHROME ? false : "Chrome is not installed", timeout: 60_000 }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "studio-signin-"));
  const state = join(dir, "state");
  const seen = [];
  const server = createServer({ studioBin: "/bin/false", harnessStatus: async () => null });
  server.prependListener("request", (req) => seen.push({ path: req.url.split("?")[0], site: req.headers["sec-fetch-site"], mode: req.headers["sec-fetch-mode"], dest: req.headers["sec-fetch-dest"], cookie: Boolean(req.headers.cookie) }));
  server.onTicketUsed = (nonce) => removeLaunchFile(state, nonce);
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const port = server.address().port;
  const launch = signInFile(state, port, server.launchKey);
  let browser;
  try {
    browser = await launchBrowser(dir);
    const { send } = browser;
    const S = await browser.page();
    const value = async (expr) => (await S("Runtime.evaluate", { expression: expr, returnByValue: true })).result?.value;
    const settle = async (want) => {
      for (let i = 0; i < 50; i++) {
        if (await value(want)) return;
        await new Promise((r) => setTimeout(r, 100));
      }
    };
    // As the opener does: the browser opens the file.
    await S("Page.navigate", { url: `file://${launch.file}` });
    // The launch link lands on the home page, Needs you (/).
    await settle(`location.pathname === "/" && !location.search && document.readyState === "complete"`);
    assert.equal(await value("location.href"), `http://127.0.0.1:${port}/`);
    assert.match(await value("document.title"), /^Needs you/);
    assert.equal(await value(`Boolean(document.querySelector('nav[aria-label="Console"]'))`), true, "signed in");
    const history = (await S("Page.getNavigationHistory")).entries.map((e) => e.url);
    assert.ok(!history.some((u) => /[?&][tk]=/.test(u)), history.join(" "));
    assert.ok(!existsSync(launch.file), "the launch file is deleted once its ticket is used");
    // What the navigation from the file: page carried, and that the hop is what brings the cookie.
    const [signIn, ...after] = seen.filter((r) => r.path === "/");
    assert.deepEqual(signIn, { path: "/", site: "cross-site", mode: "navigate", dest: "document", cookie: false });
    assert.ok(after.length >= 1, "the hop moved on to the home page");
    assert.equal(after[0].site, "same-origin");
    assert.equal(after[0].cookie, true);
    // The same ticket again, in a fresh browser context: refused.
    const { browserContextId } = await send("Target.createBrowserContext");
    const t2 = await send("Target.createTarget", { url: "about:blank", browserContextId });
    const s2 = (await send("Target.attachToTarget", { targetId: t2.targetId, flatten: true })).sessionId;
    await send("Page.navigate", { url: launch.link }, s2);
    for (let i = 0; i < 50 && !(await send("Runtime.evaluate", { expression: "document.readyState === 'complete' && document.title", returnByValue: true }, s2)).result?.value; i++) await new Promise((r) => setTimeout(r, 100));
    const title = (await send("Runtime.evaluate", { expression: "document.title", returnByValue: true }, s2)).result.value;
    assert.match(title, /^Sign in needed/);
  } finally {
    await browser?.close();
    server.close();
    rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
  }
});
