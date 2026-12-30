// Moving between Console pages: cross-document view transitions (CSS) and the menu's prefetch (speculation
// rules). Both are progressive enhancement, so these tests pin what must stay true without them: the CSP and
// cache headers, what a speculative request may and may not reach, and that the sign-in link is never spent.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createServer } from "../dashboard/server.js";
import { makeTicket } from "../dashboard/console-session.js";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const CSP = "default-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'";
const LISTED = ["/health", "/architecture", "/design-system"];

let dir, server, port, cookie;
const calls = () => readFileSync(join(dir, "calls.log"), "utf8").split("\n").filter(Boolean);

before(async () => {
  dir = mkdtempSync(join(tmpdir(), "studio-instant-unit-"));
  writeFileSync(join(dir, "calls.log"), "");
  const stub = join(dir, "studio");
  writeFileSync(stub, `#!/usr/bin/env node
require("node:fs").appendFileSync(${JSON.stringify(dir)} + "/calls.log", JSON.stringify(process.argv.slice(2)) + "\\n");
const a = process.argv.slice(2);
if (a[0] === "questions" || a[0] === "product" || (a[0] === "config" && a[1] === "list")) { process.stdout.write("[]"); process.exit(0); }
process.exit(9);
`);
  chmodSync(stub, 0o755);
  server = createServer({ studioBin: stub, harnessStatus: async () => null });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  port = server.address().port;
  cookie = (await request(`/?k=${server.launchKey}`, { cookie: false })).headers["set-cookie"][0].split(";")[0];
});
after(() => {
  server.close();
  rmSync(dir, { recursive: true, force: true });
});

function request(path, { method = "GET", headers = {}, cookie: withCookie = true } = {}) {
  return new Promise((resolve, reject) => {
    const all = { Host: `127.0.0.1:${port}`, ...(withCookie ? { Cookie: cookie } : {}), ...headers };
    const req = http.request({ host: "127.0.0.1", port, path, method, headers: all }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString("utf8") }));
    });
    req.on("error", reject);
    req.end();
  });
}

test("CSS: cross-document view transitions on, off for reduced motion, menu and heading named, 150 ms fade", () => {
  const css = readFileSync(join(ROOT, "dashboard", "console.css"), "utf8");
  // The opt-in has a stylesheet of its own (view-transitions.css, first in <head>; see the next test).
  const optIn = readFileSync(join(ROOT, "dashboard", "view-transitions.css"), "utf8");
  assert.match(optIn, /\n@view-transition \{ navigation: auto; \}/, "opted in at the top level of the stylesheet");
  assert.match(optIn, /@media \(prefers-reduced-motion: reduce\) \{\s*@view-transition \{ navigation: none; \}\s*\}/, "no transition for reduced motion");
  assert.equal(optIn.replace(/\/\*[\s\S]*?\*\//g, "").match(/[^{}\s][^{}]*\{/g).map((s) => s.trim()).join(" | "), "@view-transition { | @media (prefers-reduced-motion: reduce) { | @view-transition {", "the opt-in and nothing else");
  assert.ok(!/@view-transition/.test(css.replace(/\/\*[\s\S]*?\*\//g, "")), "console.css does not opt in a second time");
  assert.match(css, /\.studio-shell \.ob-sidebar \{ view-transition-name: studio-menu; \}/);
  assert.match(css, /\.studio-titlebar \{ view-transition-name: studio-header; \}/);
  assert.match(css, /::view-transition-old\(root\), ::view-transition-new\(root\) \{ animation-duration: 150ms; \}/);
  // The named parts do not animate: the new version is shown in place at once.
  assert.match(css, /::view-transition-group\(studio-menu\), ::view-transition-group\(studio-header\) \{ animation: none; \}/);
  assert.match(css, /::view-transition-old\(studio-menu\), ::view-transition-old\(studio-header\) \{ display: none; \}/);
  assert.ok(!/@view-transition[^}]*types/.test(css));
  // The in-place swaps (health parts, menu) never start a transition of their own: nothing in the page scripts does.
  for (const f of ["app.js", "console-client.js", "architecture-client.js", "lifecycle-client.js"]) assert.ok(!/startViewTransition/.test(readFileSync(join(ROOT, "dashboard", f), "utf8")), f);
});

test("every page waits for its main content before the transition starts, and names no element twice", async () => {
  for (const p of ["/health", "/questions", "/settings", "/architecture", "/lifecycle", "/products", "/design-system", "/", "/health/machine"]) {
    const { body } = await request(p);
    // The opt-in is the first stylesheet: a page whose other stylesheets arrive first would otherwise read as
    // not opted in and lose its transition (view-transitions.css says why).
    const sheets = [...body.matchAll(/<link rel="stylesheet" href="([^"]+)">/g)].map((m) => m[1]);
    assert.equal(sheets[0], "/view-transitions.css", `${p}: the opt-in is the first stylesheet (${sheets})`);
    assert.ok(body.indexOf('<link rel="stylesheet" href="/view-transitions.css">') < body.indexOf("<link rel=\"preload\""), `${p}: before the font preload and every other stylesheet`);
    assert.ok(body.includes('<link rel="expect" href="#main" blocking="render">'), p);
    assert.equal((body.match(/id="main"/g) || []).length, 1, p);
    assert.ok((body.match(/class="[^"]*\bstudio-titlebar\b/g) || []).length <= 1, `${p}: one heading at most`);
    assert.equal((body.match(/<aside class="ob-sidebar"/g) || []).length, 1, p);
  }
});

test("speculation rules: a public same-origin JSON file, prefetch only, moderate, menu links to the listed pages only", async () => {
  const r = await request("/speculation-rules.json", { cookie: false });
  assert.equal(r.status, 200);
  assert.equal(r.headers["content-type"], "application/speculationrules+json");
  assert.equal(r.headers["cache-control"], "no-store");
  assert.equal(r.headers["content-security-policy"], CSP);
  const rules = JSON.parse(r.body);
  assert.deepEqual(Object.keys(rules), ["prefetch"], "prefetch only: no prerender");
  assert.equal(rules.prefetch.length, 1);
  const [rule] = rules.prefetch;
  assert.equal(rule.eagerness, "moderate");
  assert.deepEqual(rule.where.and[0], { selector_matches: ".ob-sidebar a.ob-nav__link" }, "menu links only");
  assert.deepEqual(rule.where.and[1].href_matches, LISTED);
  assert.equal(rule.where.and.length, 2);
  assert.ok(!r.body.includes("/console") && !/[?]/.test(r.body), "no sign-in, no query");
  for (const left of ["/", "/questions", "/settings", "/lifecycle", "/products", "/health/machine", "/health/repos", "/products/new", "/health/status"]) assert.ok(!r.body.includes(`"${left}"`), left);
  assert.equal((await request("/speculation-rules.json", { method: "POST", cookie: false })).status, 401, "GET only: a POST is handled like any unsigned request");
});

test("speculation header: every signed-in page names the rules file; nothing else does", async () => {
  for (const p of ["/", "/health", "/questions", "/settings", "/architecture", "/lifecycle", "/products", "/design-system", "/health/machine", "/nope"]) {
    assert.equal((await request(p)).headers["speculation-rules"], '"/speculation-rules.json"', p);
  }
  for (const r of [await request("/health", { cookie: false }), await request("/design-system/gallery"), await request("/app.js", { cookie: false }), await request("/speculation-rules.json", { cookie: false }), await request("/console/signed-in", { cookie: false })]) {
    assert.equal(r.headers["speculation-rules"], undefined);
  }
});

test("CSP and the other headers are unchanged: exact string, no unsafe-inline, no-store, no inline script", async () => {
  for (const p of ["/health", "/questions", "/", "/nope", "/speculation-rules.json", "/console.css", "/view-transitions.css"]) {
    const r = await request(p);
    assert.equal(r.headers["content-security-policy"], CSP, p);
    assert.ok(!/unsafe-inline|inline-speculation-rules/.test(r.headers["content-security-policy"]), p);
    assert.equal(r.headers["cache-control"], "no-store", p);
    assert.equal(r.headers["x-content-type-options"], "nosniff", p);
    assert.ok(!/<script\b[^>]*type="speculationrules"/.test(r.body), `${p}: rules come from the header, not an inline script`);
  }
  const main = readFileSync(join(ROOT, "dashboard", "server.js"), "utf8");
  assert.ok(main.includes(`"Content-Security-Policy": "${CSP}"`));
});

test("a speculative request (Sec-Purpose or Purpose) gets the listed pages and nothing else, and runs nothing", async () => {
  const before = calls().length;
  for (const h of [{ "Sec-Purpose": "prefetch" }, { "Sec-Purpose": "prefetch;prerender" }, { Purpose: "prefetch" }]) {
    for (const p of LISTED) {
      const r = await request(p, { headers: { "Sec-Fetch-Site": "same-origin", ...h } });
      assert.equal(r.status, 200, `${p} ${JSON.stringify(h)}`);
    }
    for (const p of ["/", "/questions", "/lifecycle", "/products", "/settings", "/health/machine", "/health/repos/example-org/example-repo", "/health/status", "/products/new", "/products/created", "/design-system/gallery", "/health?notice=throttled", "/questions?done=checked", "/repos", "/design-system/"]) {
      const r = await request(p, { headers: { "Sec-Fetch-Site": "same-origin", ...h } });
      assert.equal(r.status, 503, `${p} ${JSON.stringify(h)}`);
      assert.equal(r.headers["set-cookie"], undefined);
      assert.equal(r.headers["cache-control"], "no-store");
      assert.equal(r.headers.location, undefined, `${p}: no redirect for a prefetch`);
    }
  }
  // Nothing ran for any of them: no sessions, questions, settings, products or doctor read, no check.
  assert.deepEqual(calls().slice(before), []);
  // A prefetch without the cookie reaches nothing either.
  assert.equal((await request("/health", { cookie: false, headers: { "Sec-Purpose": "prefetch" } })).status, 401);
});

test("a prefetch never mints or changes a session: the launch link stays refused, its key and ticket stay valid", async () => {
  const ticket = makeTicket(server.launchKey);
  for (const h of [{ "Sec-Purpose": "prefetch" }, { "Sec-Purpose": "prefetch;prerender" }, { Purpose: "prefetch" }]) {
    for (const q of [`/?t=${ticket}`, `/?k=${server.launchKey}`, `/health?k=${server.launchKey}`]) {
      for (const withCookie of [false, true]) {
        const r = await request(q, { cookie: withCookie, headers: h });
        assert.equal(r.status, 403, `${q} ${JSON.stringify(h)}`);
        assert.equal(r.headers["set-cookie"], undefined);
      }
    }
  }
  const used = await request(`/?t=${ticket}`, { cookie: false });
  assert.equal(used.status, 303, "the ticket was not spent by the refused requests");
  assert.ok(used.headers["set-cookie"]);
  // The listed pages never set a cookie, prefetched or not.
  for (const p of LISTED) assert.equal((await request(p, { headers: { "Sec-Purpose": "prefetch" } })).headers["set-cookie"], undefined, p);
});

test("a speculative request never changes state: POST and every non-GET stay as they were", async () => {
  const r = await request("/settings", { method: "POST", headers: { "Sec-Purpose": "prefetch" } });
  assert.ok([403, 405].includes(r.status), String(r.status));
  assert.ok(!calls().some((l) => JSON.parse(l)[1] === "set"));
});

test("stale prefetch: only an old (or future-dated) prefetched navigation reloads, once", async () => {
  const { prefetchIsStale, STALE_PREFETCH_MS } = await import("../dashboard/console-client.js");
  assert.equal(STALE_PREFETCH_MS, 20_000);
  const base = { type: "navigate", delivery: "navigational-prefetch", renderedAt: "1000000", now: 1_005_000 };
  assert.equal(prefetchIsStale(base), false, "fresh prefetch");
  assert.equal(prefetchIsStale({ ...base, now: 1_020_000 }), false, "exactly the bound");
  assert.equal(prefetchIsStale({ ...base, now: 1_020_001 }), true, "older than the bound");
  assert.equal(prefetchIsStale({ ...base, now: 999_000 }), true, "negative age is stale");
  assert.equal(prefetchIsStale({ ...base, now: 1_060_000, delivery: "" }), false, "a normal navigation never reloads");
  assert.equal(prefetchIsStale({ ...base, now: 1_060_000, type: "back_forward" }), false, "nor back and forward");
  assert.equal(prefetchIsStale({ ...base, now: 1_060_000, type: "reload" }), false);
  assert.equal(prefetchIsStale({ ...base, now: 1_060_000, reloaded: true }), false, "one-shot guard");
  assert.equal(prefetchIsStale({ ...base, now: 1_060_000, maxAgeMs: 120_000 }), false, "injectable bound");
  for (const renderedAt of [undefined, "", "x", "0", "-5"]) assert.equal(prefetchIsStale({ ...base, now: 1_060_000, renderedAt }), false, String(renderedAt));
  // Every page carries when it was rendered, and the page script (external, so the CSP is unchanged) uses it.
  const html = (await request("/health")).body;
  assert.match(html, /<main [^>]*id="main"[^>]*data-rendered-at="\d{13}"/);
  assert.match(readFileSync(join(ROOT, "dashboard", "app.js"), "utf8"), /prefetchIsStale/);
});
