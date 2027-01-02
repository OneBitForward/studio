// Studio Console on the design system: vendored files, the validator, every page's markup
// (no inline script or style, accessibility basics) and one test per Director UI rule.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { createHash } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, utimesSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createServer } from "../dashboard/server.js";
import { createStudioCommand } from "../dashboard/studio-command.js";
// The Console as on a machine where `studio link` has not run: commands show the checkout's path.
const UNLINKED = createStudioCommand({ cwd: new URL("..", import.meta.url).pathname.replace(/\/$/, ""), env: { PATH: "" }, standardDirs: [] });
import { makeTicket } from "../dashboard/console-session.js";
import { fixParts, renderFix, catalogueEntry, checkoutBanner, versionCard, versionUpdate, settingsPage, shellQuote, layout } from "../dashboard/pages.js";
import { machinePage } from "../dashboard/health-pages.js";
import { codexModels, timezones, knownTimezone, readValue, control, readBounded, MAX_MODELS_FILE, confirmText } from "../dashboard/settings-controls.js";
import { readStatus, createHarnessStatus, onCleanMain, friendlyDate, runGit } from "../dashboard/harness-status.js";
import { icon, badge, codeBlock, callout, toast, select, externalLink, emptyState } from "../dashboard/ui.js";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const VENDOR_DIR = join(ROOT, "dashboard", "vendor", "design-system");
const RECORD = JSON.parse(readFileSync(join(VENDOR_DIR, "VENDOR.json"), "utf8"));
const CATALOGUE = JSON.parse(readFileSync(join(ROOT, "config", "health-checks.json"), "utf8"));
const HOSTILE = '<script>alert("x")</script> & \'q\'';
const sha = (buf) => createHash("sha256").update(buf).digest("hex");
// A command block from the design system's command(): the Copy button copies the code element by id.
const CMD = (text) => new RegExp(`data-ob-copy-target="(cmd-\\d+-code)"[^]*?<code class="ob-command__code" id="\\1" data-ob-copy-source>${text}</code>`);

// ---------- the server, with a stub studio ----------

const DOCTOR = {
  version: "studio abc1234 (2026-01-01)",
  os: "linux",
  checks: [
    { id: "os", group: "machine", status: "info", title: "os: linux", detail: "", fix: "", manual: false },
    { id: "gh-auth", group: "github", status: "fail", title: "gh not authenticated", detail: "", fix: "gh auth login", manual: true },
    { id: "brew-bundle", group: "machine", status: "fail", title: "brew bundle not satisfied", detail: "", fix: "bin/studio update", manual: false },
    { id: "tailscale", group: "machine", status: "warn", title: "Tailscale installed but not connected", detail: "", fix: "open Tailscale and sign in", manual: true },
    { id: "model-qwen3-coder-30b", group: "local-models", status: "pass", title: "model qwen3 installed", detail: "", fix: "", manual: false },
    { id: "brand-new-check", group: "machine", status: "warn", title: `Unknown ${HOSTILE}`, detail: `Own detail ${HOSTILE}`, fix: `chmod 600 ${HOSTILE}`, manual: false },
  ],
};
const CONFIG = [
  { key: "STUDIO_CODEX_MODEL", kind: "text", value: "", default: "", allowed: null, description: "Codex model", cliOnly: false },
  { key: "STUDIO_CLAUDE_REVIEW_MODEL", kind: "enum", value: "opus", default: "opus", allowed: ["opus", "sonnet"], description: "Claude model", cliOnly: false },
  { key: "STUDIO_CHANNEL", kind: "enum", value: "telegram", default: "telegram", allowed: ["telegram", "none"], description: "Channel", cliOnly: false },
  { key: "STUDIO_SKIP_MODELS", kind: "enum", value: "", default: "", allowed: ["", "1"], description: "Skip models", cliOnly: false },
  { key: "STUDIO_DASHBOARD_PORT", kind: "digits", value: "4317", default: "4317", allowed: null, description: "Port", cliOnly: false },
  { key: "STUDIO_QUIET_HOURS", kind: "timerange", value: "22:00-08:00", default: "", allowed: null, description: "Quiet hours", cliOnly: false },
  { key: "STUDIO_TIMEZONE", kind: "timezone", value: "Europe/Bucharest", default: "", allowed: null, description: "Time zone", cliOnly: false },
  { key: "STUDIO_SECRETS", kind: "enum", value: "keychain", default: "keychain", allowed: ["keychain"], description: "Secrets", cliOnly: true },
  { key: "STUDIO_REPOS", kind: "repos", value: "example-org/example-repo", default: "", allowed: null, description: "Repos", cliOnly: true },
];
const QUESTIONS = [
  { ref: "Q-1", project: "p", kind: "question", tier: "chat", summary: "Pick", options: ["a"], status: "open", ageSeconds: 300 },
  { ref: "Q-2", project: "p", kind: "approval", tier: "dashboard", summary: "Ship", status: "open", ageSeconds: 30 },
];
const REPOS = { at: "2026-01-01T00:00:00Z", repos: [{ repo: "example-org/example-repo", kind: "product", status: "warn", counts: { pass: 1, warn: 1 }, checks: [{ id: "x", status: "warn", title: "t", fix: { steps: ["Do it"], command: "gh auth status" } }] }] };

let dir, server, port, cookie, codexHome, harness;
const MODEL_CACHE = { models: [{ slug: "gpt-6.3-astra", display_name: "GPT-6.3-Astra", visibility: "list" }, { slug: "gpt-hidden", visibility: "hide" }, { slug: "gpt-6-luna", display_name: "GPT-6-Luna", visibility: "list" }] };

function writeStub() {
  const stub = join(dir, "studio");
  writeFileSync(stub, `#!/usr/bin/env node
const fs = require("node:fs");
const here = ${JSON.stringify(dir)};
fs.appendFileSync(here + "/calls.log", JSON.stringify(process.argv.slice(2)) + "\\n");
const s = JSON.parse(fs.readFileSync(here + "/scenario.json", "utf8"));
const a = process.argv.slice(2);
if (a[0] === "doctor") { process.stdout.write(JSON.stringify(s.doctor)); process.exit(0); }
if (a[0] === "questions") { process.stdout.write(JSON.stringify(s.questions)); process.exit(0); }
if (a[0] === "repo") { process.stdout.write(JSON.stringify(s.repos)); process.exit(0); }
if (a[0] === "config" && a[1] === "list") { process.stdout.write(JSON.stringify(s.config)); process.exit(0); }
if (a[0] === "config" && a[1] === "set") { process.exit(0); }
process.exit(9);
`);
  chmodSync(stub, 0o755);
  return stub;
}
const sets = () => readFileSync(join(dir, "calls.log"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)).filter((c) => c[1] === "set");

before(async () => {
  dir = mkdtempSync(join(tmpdir(), "studio-console-"));
  writeFileSync(join(dir, "calls.log"), "");
  writeFileSync(join(dir, "scenario.json"), JSON.stringify({ doctor: DOCTOR, config: CONFIG, questions: QUESTIONS, repos: REPOS }));
  codexHome = join(dir, "codex");
  mkdirSync(codexHome);
  writeFileSync(join(codexHome, "models_cache.json"), JSON.stringify(MODEL_CACHE));
  harness = { branch: "main", clean: true, commit: "abc1234", date: "2026-12-28", ahead: 0, behind: 0 };
  server = createServer({ studioCommand: UNLINKED, studioBin: writeStub(), codexHome, harnessStatus: async () => harness, repoCacheMs: 0, repoRecheckMs: 0 });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  port = server.address().port;
  const r = await request(`/?k=${server.launchKey}`, { headers: { Cookie: undefined } });
  cookie = r.headers["set-cookie"][0].split(";")[0];
});
after(() => server.close());

function request(path, { method = "GET", headers = {}, body, raw = false } = {}) {
  return new Promise((resolve, reject) => {
    const all = { Host: `127.0.0.1:${port}`, Cookie: cookie, ...headers };
    for (const k of Object.keys(all)) if (all[k] === undefined) delete all[k];
    const req = http.request({ host: "127.0.0.1", port, path, method, headers: all, insecureHTTPParser: false }, (res) => {
      const chunks = [];
      res.on("data", (c) => chunks.push(c));
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: raw ? Buffer.concat(chunks) : Buffer.concat(chunks).toString("utf8") }));
    });
    req.on("error", reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}
const origin = () => `http://127.0.0.1:${port}`;
async function post(path, fields) {
  const csrf = /name="csrf" value="([0-9a-f]+)"/.exec((await request("/settings")).body)[1];
  const body = new URLSearchParams({ csrf, ...fields }).toString();
  return request(path, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded", "Content-Length": Buffer.byteLength(body), Origin: origin() }, body });
}

const PAGES = ["/health", "/health/machine", "/health/machine?status=fail", "/health/repos/example-org/example-repo", "/health/repos/example-org/example-repo?status=warn", "/questions", "/settings", "/architecture", "/lifecycle", "/products", "/design-system", "/nope"];
async function renderAll() {
  const out = {};
  for (const p of PAGES) out[p] = (await request(p)).body;
  out["/design-system/gallery"] = (await request("/design-system/gallery")).body;
  out["401"] = (await request("/health", { headers: { Cookie: undefined } })).body;
  out["403"] = (await request("/health", { headers: { "Sec-Fetch-Site": "cross-site" } })).body;
  out["502"] = (await request("/questions-broken-is-404")).body;
  return out;
}
const consolePages = (all) => Object.entries(all).filter(([k]) => k !== "/design-system/gallery");

// ---------- security of every rendered page ----------

test("every page: no inline script, no style attribute, no <style>, no event handler attribute", async () => {
  for (const [p, html] of Object.entries(await renderAll())) {
    for (const tag of html.match(/<script\b[^>]*>/gi) || []) assert.match(tag, /\ssrc="(?![a-z][a-z0-9+.-]*:|\/\/)[^"]+"/i, `${p}: ${tag}`);
    assert.ok(!/<script\b[^>]*>[^<]+<\/script>/i.test(html), `${p}: script with content`);
    assert.ok(!/\sstyle\s*=/i.test(html), `${p}: style attribute`);
    assert.ok(!/<style\b/i.test(html), `${p}: <style>`);
    assert.ok(!/\son[a-z]+\s*=/i.test(html.replace(/<code[^>]*>[^<]*<\/code>/g, "")), `${p}: event handler`);
  }
});

test("every page is served with the unchanged CSP and nosniff; every POST form carries the CSRF token", async () => {
  for (const p of [...PAGES, "/vendor/design-system/icons.svg", "/vendor/design-system/masks/check.svg"]) {
    const r = await request(p);
    assert.equal(r.headers["content-security-policy"], "default-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'", p);
    assert.equal(r.headers["x-content-type-options"], "nosniff", p);
    assert.equal(r.headers["referrer-policy"], "same-origin", p);
  }
  const csrf = /name="csrf" value="([0-9a-f]{64})"/.exec((await request("/health/machine")).body)[1];
  for (const [p, html] of Object.entries(await renderAll())) {
    for (const form of html.match(/<form\b[^>]*method="post"[^>]*>[^]*?<\/form>/gi) || []) {
      assert.ok(form.includes(`<input type="hidden" name="csrf" value="${csrf}">`), `${p}: form without CSRF token`);
    }
  }
  assert.ok(!(await request("/health", { headers: { Cookie: undefined } })).body.includes(csrf), "the 401 page never carries the token");
});

// ---------- accessibility basics ----------

test("every page: one h1, landmarks, labelled controls, named buttons, tables with headers, the product root", async () => {
  for (const [p, html] of consolePages(await renderAll())) {
    assert.equal((html.match(/<h1\b/g) || []).length, 1, `${p}: one h1`);
    assert.match(html, /<html lang="en" data-character="crisp" data-accent="graphite">/, p);
    assert.match(html, /<main\b[^>]*id="main"/, `${p}: main landmark`);
    if (p !== "401") assert.match(html, /<nav aria-label="Console"><p class="ob-nav__heading">Work<\/p>/, `${p}: navigation landmark`);
    assert.equal((html.match(/<symbol id="ob-icon-/g) || []).length, 22, `${p}: the icon sprite, once`);
    assert.match(html, /<script src="\/vendor\/design-system\/theme-init.js"><\/script>\n<link rel="preload" href="\/vendor\/design-system\/fonts\/inter-latin.woff2" as="font" type="font\/woff2" crossorigin>\n<link rel="stylesheet" href="\/vendor\/design-system\/fonts-inter.css">\n<link rel="stylesheet" href="\/vendor\/design-system\/design-system.css">/, `${p}: theme before first paint, then the one Inter preload and the crisp fonts`);
    // Crisp: Inter only. The gallery's every-family stylesheet and the heading faces never load on a Console page.
    assert.ok(!/fonts\.css"|fraunces|plus-jakarta|fonts-soft|fonts-editorial/.test(html), `${p}: only fonts-inter.css`);
    assert.equal((html.match(/rel="preload"/g) || []).length, 1, `${p}: exactly one preload`);
    const ids = new Set([...html.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]));
    for (const m of html.matchAll(/<(input|select|textarea)\b([^>]*)>/g)) {
      const attrs = m[2];
      if (/type="hidden"/.test(attrs)) continue;
      const id = /\sid="([^"]+)"/.exec(attrs)?.[1];
      const labelled = /aria-label="[^"]+"/.test(attrs) || /aria-labelledby="/.test(attrs) || (id && html.includes(`for="${id}"`));
      const wrapped = /<label class="ob-segmented__option"><input/.test(html.slice(Math.max(0, m.index - 40), m.index + 6));
      assert.ok(labelled || wrapped, `${p}: unlabelled ${m[1]} ${attrs}`);
    }
    for (const m of html.matchAll(/<button\b([^>]*)>([^]*?)<\/button>/g)) {
      // Visible text: some character outside a tag (a text node), or an aria-label.
      const hasText = /(?:^|>)[^<]*[^<\s]/.test(m[2]);
      assert.ok(hasText || /aria-label="[^"]+"/.test(m[1]), `${p}: button without a name ${m[0].slice(0, 120)}`);
      assert.match(m[1], /\stype="(button|submit)"/, `${p}: button without type`);
    }
    for (const t of html.match(/<table\b[^]*?<\/table>/g) || []) assert.match(t, /<th scope="col">/, `${p}: table without headers`);
    for (const ref of html.matchAll(/aria-(?:describedby|labelledby)="([^"]+)"/g)) for (const id of ref[1].split(" ")) assert.ok(ids.has(id), `${p}: missing id ${id}`);
  }
});

// ---------- the validator ----------

test("the vendored design system validator passes on dashboard/ and on every rendered page", async () => {
  const out = mkdtempSync(join(tmpdir(), "studio-rendered-"));
  for (const [p, html] of Object.entries(await renderAll())) writeFileSync(join(out, `${p.replace(/[^a-z0-9]+/gi, "_") || "root"}.html`), html);
  const r = spawnSync(process.execPath, [join(VENDOR_DIR, "validate.mjs"), join(ROOT, "dashboard"), out], { encoding: "utf8" });
  const checked = Number((/Checked (\d+) files?\./.exec(r.stdout) || [])[1]);
  assert.ok(checked > 10, `checked ${checked} files:\n${r.stdout}${r.stderr}`);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /Design system check passed\./);
  rmSync(out, { recursive: true, force: true });
});

// ---------- static files and the gallery route ----------

test("static files: exact allowlist with types; no traversal, no listing, no unlisted vendored file", async () => {
  const types = {
    "/vendor/design-system/design-system.css": /^text\/css/,
    "/vendor/design-system/theme-init.js": /^text\/javascript/,
    "/vendor/design-system/theme-switch.js": /^text\/javascript/,
    "/vendor/design-system/copy.js": /^text\/javascript/,
    "/vendor/design-system/icons.svg": /^image\/svg\+xml$/,
    "/vendor/design-system/masks/chevron.svg": /^image\/svg\+xml$/,
    "/vendor/design-system/masks/check.svg": /^image\/svg\+xml$/,
    "/vendor/design-system/masks/separator.svg": /^image\/svg\+xml$/,
    "/design-system/gallery.js": /^text\/javascript/,
    "/design-system/gallery.css": /^text\/css/,
    "/design-system/foundations.css": /^text\/css/,
    "/favicon.svg": /^image\/svg\+xml$/,
    "/vendor/design-system/fonts-inter.css": /^text\/css/,
    "/vendor/design-system/fonts.css": /^text\/css/,
    ...Object.fromEntries(Object.keys(RECORD.files).filter((f) => f.endsWith(".woff2")).map((f) => [`/vendor/design-system/${f}`, /^font\/woff2$/])),
    ...Object.fromEntries(Object.keys(RECORD.files).filter((f) => /^fonts\/OFL-[A-Za-z]+\.txt$/.test(f)).map((f) => [`/vendor/design-system/${f}`, /^text\/plain; charset=utf-8$/])),
  };
  assert.equal(Object.keys(types).filter((p) => p.endsWith(".woff2")).length, 10, "every vendored font is served");
  assert.equal(Object.keys(types).filter((p) => p.endsWith(".txt")).length, 3, "every licence is served");
  for (const [p, type] of Object.entries(types)) {
    const r = await request(p, { headers: { Cookie: undefined }, raw: true });
    assert.equal(r.status, 200, p);
    assert.match(r.headers["content-type"], type, p);
    assert.equal(r.headers["x-content-type-options"], "nosniff", p);
    assert.equal(r.headers["cache-control"], "no-store", `${p}: the Console's cache policy (the URLs carry no version)`);
    if (p.endsWith(".woff2")) {
      assert.equal(r.headers["cross-origin-resource-policy"], "same-origin", p);
      assert.equal(sha(r.body), RECORD.files[p.slice("/vendor/design-system/".length)], `${p}: the vendored bytes`);
      assert.equal(r.body.subarray(0, 4).toString("latin1"), "wOF2", p);
    }
  }
  // A Range request still gets the whole file (no partial answers), and a HEAD or POST is not a static request.
  const ranged = await request("/vendor/design-system/fonts/inter-latin.woff2", { headers: { Cookie: undefined, Range: "bytes=0-3" }, raw: true });
  assert.equal(ranged.status, 200);
  assert.equal(ranged.headers["content-range"], undefined);
  assert.equal(sha(ranged.body), RECORD.files["fonts/inter-latin.woff2"]);
  for (const method of ["HEAD", "POST"]) assert.equal((await request("/vendor/design-system/fonts/inter-latin.woff2", { method, headers: { Cookie: undefined } })).status, 401, method);
  // Same bytes as the vendored file.
  assert.equal(sha((await request("/vendor/design-system/icons.svg", { raw: true })).body), RECORD.files["icons.svg"]);
  const refused = [
    "/vendor/design-system/", "/vendor/design-system", "/vendor/", "/vendor/design-system/validate.mjs", "/vendor/design-system/VENDOR.json",
    "/vendor/design-system/validate-rules.json", "/vendor/design-system/gallery/index.html", "/vendor/design-system/masks/",
    "/vendor/design-system/masks/99.svg", "/vendor/design-system/masks/1.svg", "/vendor/design-system/csp-masks.css", "/vendor/design-system/html.mjs", "/vendor/design-system/theme.mjs", "/vendor/design-system/..%2f..%2fserver.js", "/vendor/design-system/%2e%2e/%2e%2e/server.js",
    "/vendor/design-system/%252e%252e/server.js", "/design-system/..%2fserver.js", "/design-system/index.html", "/server.js", "/pages.js",
    "/vendor/design-system/icons.svg/", "/vendor/design-system/icons.svg%00.js", "/VENDOR/design-system/icons.svg",
    // Fonts: only the exact vendored names; no folder, no other face, no traversal or encoded names.
    "/vendor/design-system/fonts/", "/vendor/design-system/fonts", "/vendor/design-system/fonts/SOURCES.json", "/vendor/design-system/fonts/inter.woff2",
    "/vendor/design-system/fonts/inter-latin.ttf", "/vendor/design-system/fonts/inter-latin.woff", "/vendor/design-system/fonts/inter-latin.woff2/",
    "/vendor/design-system/fonts/inter-latin.woff2%00", "/vendor/design-system/fonts/%69nter-latin.woff2", "/vendor/design-system/fonts/INTER-LATIN.woff2",
    "/vendor/design-system/fonts/..%2f..%2fserver.js", "/vendor/design-system/fonts/%2e%2e/%2e%2e/server.js", "/vendor/design-system/fonts%2finter-latin.woff2",
    "/vendor/design-system/fonts-soft.css", "/vendor/design-system/fonts-editorial.css", "/vendor/design-system/fonts/OFL.txt", "/fonts/inter-latin.woff2",
    "/design-system/fonts/inter-latin.woff2", "/vendor/design-system/fonts/__proto__", "/vendor/design-system/fonts/constructor",
  ];
  for (const p of refused) {
    const r = await request(p, { headers: { Cookie: undefined } });
    assert.equal(r.status, 401, `${p} must not be served without a session`);
    const signed = await request(p);
    assert.ok([404, 308].includes(signed.status), `${p}: ${signed.status}`);
    assert.ok(!/createServer|export function|"files"/.test(signed.body), `${p} leaked a file`);
  }
  // Dot segments that normalise to an allowed file only ever reach that same allowed file.
  const dots = await request("/vendor/x/../design-system/icons.svg", { raw: true });
  assert.equal(sha(dots.body), RECORD.files["icons.svg"]);
});

test("the gallery is a signed-in document at /design-system/gallery, shown inside the Console's Design system page", async () => {
  assert.equal((await request("/design-system/gallery", { headers: { Cookie: undefined } })).status, 401);
  const r = await request("/design-system/gallery");
  assert.equal(r.status, 200);
  assert.match(r.headers["content-type"], /^text\/html/);
  assert.match(r.body, /platform commit <code>[0-9a-f]{12}<\/code>/);
  const redirect = await request("/design-system/");
  assert.equal(redirect.status, 308);
  assert.equal(redirect.headers.location, "/design-system");
  assert.equal((await request("/design-system/gallery", { headers: { "Sec-Fetch-Site": "cross-site" } })).status, 403);
  assert.equal((await request("/design-system/gallery", { method: "POST", headers: { Origin: origin() } })).status, 405);
  const shell = await request("/design-system");
  assert.equal(shell.status, 200);
  assert.match(shell.body, /<a class="ob-nav__link" href="\/design-system" aria-current="page">/);
  assert.match(shell.body, /<h1 class="studio-title">Design system<\/h1>/);
  assert.match(shell.body, new RegExp(`shows platform commit <code>${RECORD.commit.slice(0, 12)}</code>`));
  assert.match(shell.body, /<iframe class="studio-gallery" src="\/design-system\/gallery" title="Design system gallery" data-gallery><\/iframe>/);
  assert.match(shell.body, /<a class="ob-button ob-button--secondary" href="\/design-system\/gallery">Open full page<\/a>/);
  // The gallery follows the Console's colour mode on load: both read the same saved choice.
  assert.match(readFileSync(join(VENDOR_DIR, "gallery", "gallery.js"), "utf8"), /var THEME = 'ob-theme';[^]*mode: pick\(allowed\.mode, params\.get\('mode'\) \|\| read\(THEME\)/);
});

// ---------- rule (a): every command is copyable ----------

// The studio command is shown as ~/…/bin/studio when the checkout is under HOME, otherwise as an
// absolute (possibly quoted) path; both count, so the test does not depend on where HOME is.
const COMMAND = /^(?:~\/\S+ |\/\S+ |'\/[^']+' |bin\/studio |studio |git |npm |brew |gh |cd |chmod |sudo )/;
test("rule (a): every shell command on every page is a command block with a Copy button", async () => {
  let blocks = 0;
  for (const [p, html] of consolePages(await renderAll())) {
    for (const m of html.matchAll(/<code([^>]*)>([^<]*)<\/code>/g)) {
      const text = m[2].replace(/&amp;/g, "&").trim();
      if (!COMMAND.test(text)) continue;
      const id = /id="([^"]+)"/.exec(m[1])?.[1];
      assert.ok(id, `${p}: command without a Copy button: ${text}`);
      assert.match(m[1], /^ class="ob-command__code" id="cmd-\d+-code" data-ob-copy-source$/, `${p}: ${text} is not a copy source`);
      assert.ok(html.includes(`data-ob-copy-target="${id}"`), `${p}: no Copy button for ${text}`);
      assert.match(html.slice(Math.max(0, m.index - 1200), m.index), /<div class="ob-command ob-command--wrap">\n {2}<div class="ob-command__header">[^]*<span class="ob-copy ob-copy--tip-end"><button type="button" class="ob-copy__button ob-copy__button--sm" id="cmd-\d+-copy" data-ob-copy-target="cmd-\d+-code" aria-describedby="cmd-\d+-copy-tip"><span class="ob-copy__glyph">[^]*#ob-icon-copy[^]*#ob-icon-check[^]*<span class="ob-copy__label">Copy<\/span>/, `${p}: ${text} is not in a command block`);
      blocks++;
    }
    // Copy is the design system's copy.js on every page that shows a command.
    assert.ok(html.includes('<script src="/vendor/design-system/copy.js" defer></script>'), `${p}: copy.js`);
  }
  assert.ok(blocks > 20, `found ${blocks} command blocks`);
  // The behaviour is the design system's: clipboard write inside the click handler, select as the fallback,
  // a green check by data-state and fixed tooltip texts; the button's content never changes.
  const copy = readFileSync(join(VENDOR_DIR, "copy.js"), "utf8");
  assert.match(copy, /clipboard\.writeText\(text\)/);
  assert.match(copy, /selectText\(target\); show\(button, 'failed', MANUAL\)/);
  assert.match(copy, /var COPIED = 'Copied to clipboard';/);
  assert.match(copy, /button\.setAttribute\('data-state', state\)/);
  const app = readFileSync(join(ROOT, "dashboard", "app.js"), "utf8");
  assert.doesNotMatch(app, /clipboard|data-copy/, "the Console has no copy code of its own");
  const client = readFileSync(join(ROOT, "dashboard", "console-client.js"), "utf8");
  assert.doesNotMatch(client, /applyCopyState|COPY_STATES/);
});

test("rule (a): commands keep their Copy button when the checkout is not under HOME", async () => {
  const saved = process.env.HOME;
  process.env.HOME = join(tmpdir(), "not-a-prefix-home");
  let other;
  try {
    other = createServer({ studioCommand: createStudioCommand({ cwd: ROOT, env: { PATH: "" }, standardDirs: [] }), studioBin: join(dir, "studio"), codexHome, harnessStatus: async () => ({ ...harness, branch: "feat/x", clean: false }) });
  } finally {
    process.env.HOME = saved;
  }
  await new Promise((r) => other.listen(0, "127.0.0.1", r));
  try {
    const p = other.address().port;
    const get = (path, ck) => new Promise((resolve, reject) => {
      http.get({ host: "127.0.0.1", port: p, path, headers: { Host: `127.0.0.1:${p}`, ...(ck ? { Cookie: ck } : {}) } }, (res) => {
        let d = "";
        res.setEncoding("utf8").on("data", (c) => (d += c)).on("end", () => resolve({ headers: res.headers, body: d }));
      }).on("error", reject);
    });
    const ck = (await get(`/?k=${other.launchKey}`)).headers["set-cookie"][0].split(";")[0];
    const html = (await get("/settings", ck)).body;
    const abs = join(ROOT, "bin", "studio");
    const shown = /^[A-Za-z0-9._/~-]+$/.test(abs) ? abs : `'${abs}'`;
    const m = new RegExp(`<code class="ob-command__code" id="(cmd-\\d+-code)" data-ob-copy-source>${shown.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} config set STUDIO_SECRETS VALUE</code>`).exec(html);
    assert.ok(m, "absolute studio path in the command");
    assert.ok(html.includes(`data-ob-copy-target="${m[1]}"`));
    assert.ok(COMMAND.test(`${shown} doctor`));
    assert.ok(!html.includes("~/"), "no ~ when HOME is not a prefix");
  } finally {
    other.close();
  }
});

test("rule (a): fix hints become commands with Copy, advice stays text", () => {
  const ctx = { cli: "~/studio/bin/studio" };
  assert.deepEqual(fixParts("run: claude auth login"), [{ type: "command", text: "claude auth login", note: "" }]);
  assert.deepEqual(fixParts("brew install node, then bin/studio channel install", ctx).map((p) => p.text), ["brew install node", "~/studio/bin/studio channel install"]);
  assert.deepEqual(fixParts("bin/studio channel start (then bin/studio channel logs)", ctx).map((p) => p.text), ["~/studio/bin/studio channel start", "~/studio/bin/studio channel logs"]);
  assert.deepEqual(fixParts("store a token under X (studio secrets status)", ctx), [{ type: "text", text: "store a token under X" }, { type: "command", text: "~/studio/bin/studio secrets status" }]);
  assert.deepEqual(fixParts("bin/studio update (writes server.json)"), [{ type: "command", text: "bin/studio update", note: "writes server.json" }]);
  assert.deepEqual(fixParts("open Tailscale and sign in"), [{ type: "text", text: "open Tailscale and sign in" }]);
  assert.deepEqual(fixParts(""), []);
  assert.match(renderFix("open Tailscale and sign in"), /<p>Open Tailscale and sign in\.<\/p>/);
  assert.match(renderFix('printf x "$(pbpaste)" | security -i'), /This command reads your clipboard/);
  assert.match(renderFix("bin/studio update (writes server.json)"), /<\/div>\n<p class="studio-code__note">writes server.json<\/p><\/div>$/);
  assert.equal(shellQuote("/a b/'c"), "'/a b/'\\''c'");
  assert.equal(shellQuote("~/x/bin/studio"), "~/x/bin/studio");
});

// ---------- rule (b): known values are dropdowns, typed controls, validated server-side ----------

test("rule (b): the Codex model list comes from Codex's cache, as data, size-capped and validated", () => {
  assert.deepEqual(codexModels(codexHome), [{ value: "gpt-6.3-astra", label: "GPT-6.3-Astra (gpt-6.3-astra)" }, { value: "gpt-6-luna", label: "GPT-6-Luna (gpt-6-luna)" }]);
  const d = mkdtempSync(join(tmpdir(), "studio-codex-"));
  const write = (v) => writeFileSync(join(d, "models_cache.json"), typeof v === "string" ? v : JSON.stringify(v));
  assert.equal(codexModels(join(d, "missing")), null);
  write("not json");
  assert.equal(codexModels(d), null);
  write({ models: "nope" });
  assert.equal(codexModels(d), null);
  write({ models: [{ slug: '<img src=x onerror=alert(1)>' }, { slug: "a b" }, { slug: "-flag" }, { slug: "x".repeat(65) }, { slug: 7 }, null, "s"] });
  assert.equal(codexModels(d), null, "no entry passes the pattern");
  write([{ slug: "ok-model", display_name: "<b>bold</b>" }, { slug: "ok-model" }]);
  assert.deepEqual(codexModels(d), [{ value: "ok-model", label: "ok-model" }], "bad display names fall back to the slug; duplicates dropped");
  write(`{"models":[${'{"slug":"m"},'.repeat(10)}{"slug":"m"}],"pad":"${"x".repeat(MAX_MODELS_FILE)}"}`);
  assert.equal(codexModels(d), null, "files over the cap are not read");
  rmSync(join(d, "models_cache.json"));
  mkdirSync(join(d, "models_cache.json"));
  assert.equal(codexModels(d), null, "a directory is not read");
  assert.equal(readBounded("/dev/zero", 10), null, "a device is refused before reading");
  rmSync(d, { recursive: true, force: true });
});

test("rule (b): a FIFO or a symbolic link at models_cache.json is refused at once (text-field fallback)", async () => {
  const d = mkdtempSync(join(tmpdir(), "studio-codex-fifo-"));
  const cache = join(d, "models_cache.json");
  execFileSync("mkfifo", [cache]);
  // In a child process, so a regression (a blocking open) fails on the timeout instead of hanging the suite.
  // The module URL and paths go in as arguments, never spliced into the code string.
  const probe = `import(process.argv[1]).then((m) => { console.log(JSON.stringify([m.codexModels(process.argv[2]), m.readBounded(process.argv[3], 10)])); })`;
  const t0 = Date.now();
  const r = spawnSync(process.execPath, ["-e", probe, new URL("../dashboard/settings-controls.js", import.meta.url).href, d, cache], { encoding: "utf8", timeout: 1000 });
  assert.equal(r.status, 0, `FIFO read did not return within 1 s (${r.signal || r.stderr})`);
  assert.deepEqual(JSON.parse(r.stdout), [null, null]);
  assert.ok(Date.now() - t0 < 1000);
  rmSync(cache);
  // A symbolic link, even to a valid cache file, is not followed.
  const real = join(d, "real.json");
  writeFileSync(real, JSON.stringify(MODEL_CACHE));
  symlinkSync(real, cache);
  assert.equal(codexModels(d), null);
  assert.equal(readBounded(cache, MAX_MODELS_FILE), null);
  const html = settingsPage([CONFIG[0]], { csrf: "t" }, null, { models: codexModels(d) });
  assert.match(html, /id="v-STUDIO_CODEX_MODEL" name="value" type="text"/);
  rmSync(d, { recursive: true, force: true });
});

test("rule (b): the parsed model list is cached for a few seconds per file, keyed on mtime and size", () => {
  const d = mkdtempSync(join(tmpdir(), "studio-codex-cache-"));
  const cache = join(d, "models_cache.json");
  writeFileSync(cache, JSON.stringify(MODEL_CACHE));
  const fixed = 1_700_000_000; // whole seconds, so the mtime survives a round trip exactly
  utimesSync(cache, fixed, fixed);
  const t = 1_000_000;
  const first = codexModels(d, t);
  assert.equal(first.length, 2);
  assert.equal(codexModels(d, t + 1000), first, "same object: not parsed again");
  // Same size and mtime but new content is not seen until the cache expires.
  const same = JSON.stringify(MODEL_CACHE).replace("gpt-6-luna", "gpt-6-lunb");
  writeFileSync(cache, same);
  utimesSync(cache, fixed, fixed);
  assert.equal(codexModels(d, t + 2000), first);
  assert.equal(codexModels(d, t + 6000)[1].value, "gpt-6-lunb", "expired: read again");
  // A different size is read again at once.
  writeFileSync(cache, JSON.stringify({ models: [{ slug: "only-one" }] }));
  assert.deepEqual(codexModels(d, t + 6001), [{ value: "only-one", label: "only-one" }]);
  rmSync(cache);
  assert.equal(codexModels(d, t + 6002), null, "a removed file is not served from the cache");
  rmSync(d, { recursive: true, force: true });
});

test("rule (b): settings render typed controls in the system's wrappers", async () => {
  const html = (await request("/settings")).body;
  assert.match(html, /<span class="ob-select"><select id="v-STUDIO_CODEX_MODEL" name="value"[^>]*><option value="" selected>Codex&#39;s own configured model<\/option><option value="gpt-6.3-astra">GPT-6.3-Astra \(gpt-6.3-astra\)<\/option><option value="gpt-6-luna">/);
  assert.ok(!html.includes("gpt-hidden"), "hidden models are not offered");
  assert.match(html, /<input class="ob-input" id="v-STUDIO_TIMEZONE" name="value" type="text" list="tz-list" value="Europe\/Bucharest"/);
  assert.match(html, /<datalist id="tz-list">[^]*<option value="Europe\/Bucharest"><\/option>/);
  assert.equal((html.match(/<datalist id="tz-list">([^]*?)<\/datalist>/)[1].match(/<option /g) || []).length, timezones().length);
  assert.match(html, /id="v-STUDIO_QUIET_HOURS-start" name="start" type="time" value="22:00"/);
  assert.match(html, /id="v-STUDIO_QUIET_HOURS-end" name="end" type="time" value="08:00"/);
  assert.match(html, /id="v-STUDIO_DASHBOARD_PORT" name="value" type="number" inputmode="numeric" min="1024" max="65535"/);
  assert.match(html, /<span class="ob-select"><select id="v-STUDIO_SKIP_MODELS"[^>]*><option value="" selected>No, pull the local models<\/option><option value="1">Yes, skip model pulls<\/option>/);
  assert.match(html, /data-confirm="Changing the channel/);
  assert.match(html, /<dialog class="ob-dialog" id="confirm-dialog" aria-labelledby="confirm-title"/);
});

test("rule (b): the server validates every typed control before studio runs, and composes quiet hours", async () => {
  const before = sets().length;
  const bad = [
    { key: "STUDIO_CODEX_MODEL", value: "gpt-not-in-list" },
    { key: "STUDIO_CODEX_MODEL", value: '<script>alert(1)</script>' },
    { key: "STUDIO_CLAUDE_REVIEW_MODEL", value: "haiku" },
    { key: "STUDIO_TIMEZONE", value: "Mars/Olympus_Mons" },
    { key: "STUDIO_TIMEZONE", value: "../../etc/passwd" },
    { key: "STUDIO_TIMEZONE", value: `Europe/Bucharest${HOSTILE}` },
    { key: "STUDIO_QUIET_HOURS", start: "22:00", end: "" },
    { key: "STUDIO_QUIET_HOURS", start: "25:00", end: "08:00" },
    { key: "STUDIO_QUIET_HOURS", start: "08:00", end: "08:00" },
    { key: "STUDIO_QUIET_HOURS", start: "22:00-01:00;x", end: "08:00" },
    { key: "STUDIO_DASHBOARD_PORT", value: "80" },
    { key: "STUDIO_DASHBOARD_PORT", value: "70000" },
    { key: "STUDIO_DASHBOARD_PORT", value: "4317; rm" },
    { key: "STUDIO_SKIP_MODELS", value: "yes" },
  ];
  for (const f of bad) {
    const r = await post("/settings", f);
    assert.equal(r.status, 422, JSON.stringify(f));
    assert.match(r.body, /class="ob-callout ob-callout--danger" role="alert"/);
    assert.ok(!r.body.includes("<script>alert"), "nothing reflected unescaped");
  }
  assert.equal(sets().length, before, "studio was never called");
  for (const [f, value] of [
    [{ key: "STUDIO_CODEX_MODEL", value: "gpt-6-luna" }, "gpt-6-luna"],
    [{ key: "STUDIO_CODEX_MODEL", value: "" }, ""],
    [{ key: "STUDIO_TIMEZONE", value: "America/New_York" }, "America/New_York"],
    [{ key: "STUDIO_TIMEZONE", value: "" }, ""],
    [{ key: "STUDIO_QUIET_HOURS", start: "23:30", end: "07:00" }, "23:30-07:00"],
    [{ key: "STUDIO_QUIET_HOURS", start: "", end: "" }, ""],
    [{ key: "STUDIO_DASHBOARD_PORT", value: "04400" }, "4400"],
    [{ key: "STUDIO_SKIP_MODELS", value: "1" }, "1"],
  ]) {
    const r = await post("/settings", f);
    assert.equal(r.status, 200, JSON.stringify(f));
    assert.deepEqual(sets().at(-1), ["config", "set", f.key, value]);
    assert.match(r.body, new RegExp(`<span class="ob-toast__message">Saved ${f.key}\\.</span>`), "a toast confirms the save");
  }
});

test("rule (b): timezone, model and fallback helpers", () => {
  assert.ok(knownTimezone("Europe/Bucharest"));
  assert.ok(knownTimezone("UTC"));
  assert.ok(knownTimezone("Europe/Kiev"), "aliases Intl accepts");
  assert.ok(!knownTimezone("Europe/Nowhere"));
  assert.ok(!knownTimezone("Europe/../x"));
  const text = control({ key: "STUDIO_CODEX_MODEL", value: "x", allowed: null }, {});
  assert.match(text, /type="text"[^>]*maxlength="64"/);
  assert.deepEqual(readValue({ key: "STUDIO_CODEX_MODEL", value: "" }, new URLSearchParams("value=gpt-x")), { value: "gpt-x" });
  assert.match(readValue({ key: "STUDIO_CODEX_MODEL", value: "" }, new URLSearchParams("value=a%20b")).error, /letters, digits/);
  const kept = control({ key: "STUDIO_CODEX_MODEL", value: "old-model", allowed: null }, { models: [{ value: "m", label: "m" }] });
  assert.match(kept, /<option value="old-model" selected>old-model \(current, not in Codex&#39;s list\)<\/option>/);
  assert.deepEqual(readValue({ key: "STUDIO_CODEX_MODEL", value: "old-model" }, new URLSearchParams("value=old-model"), { models: [{ value: "m" }] }), { value: "old-model" });
  assert.deepEqual(readValue({ key: "X", kind: "text", value: "" }, new URLSearchParams("value=free")), { value: "free" });
  assert.match(readValue({ key: "X", kind: "text", value: "" }, new URLSearchParams(`value=${"x".repeat(501)}`)).error, /too long/);
  assert.match(control({ key: "STUDIO_QUIET_HOURS", kind: "timerange", value: "junk" }), /name="start" type="time" value=""/);
  assert.equal(confirmText({ key: "STUDIO_CLAUDE_REVIEW_MODEL" }), "");
  assert.match(confirmText({ key: "STUDIO_DASHBOARD_PORT" }), /next time/);
});

test("rule (b): without Codex's cache the model is a text field with a note", () => {
  const html = settingsPage([CONFIG[0]], { csrf: "t" }, null, { models: null });
  assert.match(html, /id="v-STUDIO_CODEX_MODEL" name="value" type="text"/);
  assert.match(html, /model list was not found on this machine/);
});

// ---------- rule (c): no hand-made dropdown arrows ----------

test("rule (c): every select sits directly in the system's ob-select wrapper; no product CSS styles a select", async () => {
  let n = 0;
  for (const [p, html] of consolePages(await renderAll())) {
    for (const m of html.matchAll(/<select\b/g)) {
      assert.ok(html.slice(Math.max(0, m.index - 26), m.index).endsWith('<span class="ob-select">'), `${p}: select outside the wrapper`);
      n++;
    }
  }
  assert.ok(n >= 5);
  for (const f of ["console.css", "architecture.css"]) {
    const css = readFileSync(join(ROOT, "dashboard", f), "utf8").replace(/\/\*[^]*?\*\//g, "");
    assert.doesNotMatch(css, /appearance/, f);
    assert.doesNotMatch(css, /(^|[\s,>+~(])select\b[^{}]*\{|ob-select[^{}]*::?(after|before)/m, f);
  }
  assert.match(select({ id: "i", name: "n", value: "b", options: [{ value: "a", label: "A" }, { value: "b", label: "B" }], label: "L" }), /^<span class="ob-select"><select id="i" name="n" aria-label="L"><option value="a">A<\/option><option value="b" selected>B<\/option><\/select><\/span>$/);
});

// ---------- rule (d): Health summary and explained checks ----------

test("rule (d): Health starts with the status summary, then grouped checks with explanations from the catalogue", async () => {
  const html = (await request("/health/machine")).body;
  const summary = html.indexOf('class="studio-summary"');
  assert.ok(summary > 0 && summary < html.indexOf('class="ob-check-group"'));
  assert.match(html, /2 failing and 2 warnings\. 2 need you\. 1 passed, 1 for information\./);
  for (const [status, tile, label, n] of [["pass", "success", "Passed", 1], ["warn", "warning", "Warnings", 2], ["fail", "danger", "Failing", 2], ["manual", "needs-you", "Needs you", 2]]) {
    assert.match(html, new RegExp(`data-filter-value="${status}" data-filter-note="[^"]+" class="ob-stat ob-stat--${tile}" aria-pressed="false"><span class="ob-stat__label"><svg class="ob-icon" aria-hidden="true"><use href="#ob-icon-[a-z]+"/></svg>${label}</span><span class="ob-stat__value">${n}</span></button>`));
  }
  const items = html.split('<li data-status="').slice(1).map((li) => li.slice(0, li.indexOf("</li>")));
  const gh = items.find((li) => li.includes("gh not authenticated"));
  assert.match(gh, /What this checks<\/h3><p>That the GitHub command is signed in\.<\/p>/);
  assert.match(gh, /Why it matters<\/h3>/);
  assert.match(gh, /How to fix it<\/h3><p>Sign in to GitHub/);
  assert.match(gh, CMD("gh auth login"));
  assert.match(gh, /<span class="ob-check__meta"><span class="ob-badge ob-badge--info"><svg class="ob-icon" aria-hidden="true"><use href="#ob-icon-user"\/><\/svg>Needs you<\/span><\/span>/, "the trailing Needs you badge");
  assert.match(html, /model qwen3 installed[^]*?That one local model/, "prefix entries cover ids with a variable part");
  // An id the catalogue does not know renders its own text, escaped.
  const unknown = items.find((li) => li.includes("Unknown &lt;script&gt;"));
  assert.match(unknown, /^warn" data-key="brand-new-check" id="check-brand-new-check"><details class="ob-check">/);
  assert.match(unknown, /<span class="ob-check__title">Unknown &lt;script&gt;[^<]*<\/span><span class="studio-check__detail">Own detail &lt;script&gt;/);
  assert.match(unknown, /chmod 600 &lt;script&gt;/);
  assert.ok(!unknown.includes("What this checks"));
  // Groups keep the doctor's group order and put problems first.
  assert.ok(html.indexOf('id="g-machine"') < html.indexOf('id="g-local-models"'));
  const machine = html.slice(html.indexOf('id="g-machine"'), html.indexOf('id="g-local-models"'));
  assert.ok(machine.indexOf("brew bundle not satisfied") < machine.indexOf("os: linux"));
});

test("rule (d): the catalogue explains every check id doctor can emit", () => {
  const doctor = readFileSync(join(ROOT, "lib", "doctor.sh"), "utf8").replace(/^\s*#.*$/gm, "");
  const ids = new Set();
  for (const m of doctor.matchAll(/(?:^|[;(&|]|then|else|\|\||&&)\s*(?:pass|warn|fail|info|check_cmd) +("?)([a-z][a-z0-9]*(?:-[a-z0-9]+)*)(-\$\(slug)?/gm)) ids.add(m[3] ? `${m[2]}-*` : m[2]);
  for (const id of ["os", "harness-checkout", "gh-auth", "model-*", "claude-link-*", "setting-invalid-*"]) assert.ok(ids.has(id), `parser found ${id}`);
  for (const id of ids) {
    const e = catalogueEntry(CATALOGUE, id.endsWith("-*") ? `${id.slice(0, -1)}example` : id);
    assert.ok(e.what && e.why, `config/health-checks.json has no entry for ${id}`);
  }
  for (const [id, e] of Object.entries(CATALOGUE)) {
    assert.match(id, /^[a-z][a-z0-9-]*(-\*)?$/);
    for (const k of Object.keys(e)) assert.ok(["what", "why", "how"].includes(k), `${id}.${k}`);
  }
  assert.deepEqual(catalogueEntry(CATALOGUE, "no-such-id"), {});
  assert.deepEqual(catalogueEntry(null, "x"), {});
});

test("rule (d): Health renders without a catalogue, with no checks, and with odd input", () => {
  const html = machinePage({ version: "v", os: "o", checks: [null, { id: 3, group: "x", status: "weird", title: "t" }] }, { csrf: "c" }, null);
  assert.match(html, /No further details\./);
  assert.match(machinePage({ checks: [{ id: "a", group: "machine", status: "pass" }] }, {}), /<span class="ob-check__title">Unnamed check<\/span>/, "a check without a title still renders");
  assert.match(html, /<h2 class="ob-check-group__title" id="g-x">x<\/h2><span class="ob-count">1<span class="ob-visually-hidden"> check<\/span><\/span>/);
  assert.match(machinePage({ checks: [] }, { csrf: "c" }), /No checks reported/);
  assert.match(machinePage({ checks: [{ id: "a", group: "machine", status: "pass", title: "ok" }] }, { csrf: "c" }), /All 1 check passed\. Nothing needs you\./);
  assert.match(machinePage({ checks: "nope" }, {}), /No checks reported/);
});

// ---------- rule (e): warning when the checkout is not a clean main ----------

test("rule (e): every signed-in page warns when the harness checkout is not a clean main", async () => {
  for (const p of PAGES) assert.ok(!(await request(p)).body.includes("The studio folder is not on a clean main"), `${p}: no banner on a clean main`);
  harness = { ...harness, branch: "feat/x", clean: false };
  try {
    for (const p of PAGES) {
      const html = (await request(p)).body;
      assert.match(html, /<div class="ob-callout ob-callout--warning" role="status">[^]*The studio folder is not on a clean main/, p);
      assert.match(html, /It is on branch feat\/x with local changes\./, p);
      assert.match(html, CMD("cd [^<]+ &amp;&amp; git switch main &amp;&amp; bin\\/studio update"), p);
    }
    assert.ok(!(await request("/", { headers: { Cookie: undefined } })).body.includes("clean main"), "not before sign-in");
  } finally {
    harness = { ...harness, branch: "main", clean: true };
  }
  assert.equal(checkoutBanner(null), "");
  assert.match(checkoutBanner({ branch: null, clean: null }), /an unknown branch \(local changes unknown\)/);
  assert.match(checkoutBanner({ branch: "main", clean: false }, { cli: "/x/bin/studio" }), /git switch main &amp;&amp; \/x\/bin\/studio update/);
});

test("rule (e): harness status reads git safely and validates what it gets", async () => {
  const fake = (answers) => async (_cwd, args) => answers[args[0]] ?? null;
  assert.deepEqual(await readStatus("/x", fake({ "rev-parse": "main", status: "", log: "abc1234\t2026-12-28", "rev-list": "0\t3" })), { branch: "main", clean: true, commit: "abc1234", date: "2026-12-28", ahead: 0, behind: 3 });
  assert.deepEqual(await readStatus("/x", fake({ "rev-parse": "<b>", status: " M x", log: "zz\tnope", "rev-list": "x" })), { branch: null, clean: false, commit: null, date: null, ahead: null, behind: null });
  assert.equal((await readStatus("/x", fake({}))).clean, null);
  let runs = 0;
  let t = 0;
  const get = createHarnessStatus({ cwd: "/x", git: async () => (runs++, ""), now: () => t });
  await Promise.all([get(), get()]);
  await get();
  assert.equal(runs, 4, "one snapshot (4 git calls), joined and cached");
  t += 31_000;
  await get();
  assert.equal(runs, 8);
  assert.ok(onCleanMain({ branch: "main", clean: true }));
  assert.ok(!onCleanMain({ branch: "main", clean: null }));
  assert.equal(friendlyDate("2026-12-28"), "28 Dec 2026");
  assert.equal(friendlyDate("2026-13-01"), "an unknown date");
  // Against a real repository: a clean main, then a branch with changes.
  const repo = mkdtempSync(join(tmpdir(), "studio-git-"));
  const g = (...a) => execFileSync("git", ["-C", repo, "-c", "user.email=t@example.invalid", "-c", "user.name=t", ...a], { stdio: "ignore" });
  g("init", "-q", "-b", "main");
  writeFileSync(join(repo, "f"), "1");
  g("add", "f");
  g("commit", "-qm", "one");
  const clean = await readStatus(repo);
  assert.equal(clean.branch, "main");
  assert.equal(clean.clean, true);
  assert.match(clean.commit, /^[0-9a-f]{4,}$/);
  assert.equal(clean.behind, null, "no origin/main: update state unknown");
  // Ignored files do not count; an untracked file does (it is code the Console may now run).
  writeFileSync(join(repo, ".gitignore"), "*.log\n");
  g("add", ".gitignore");
  g("commit", "-qm", "ignore logs");
  writeFileSync(join(repo, "debug.log"), "x");
  assert.equal((await readStatus(repo)).clean, true, "ignored files keep it clean");
  writeFileSync(join(repo, "new.js"), "x");
  assert.equal((await readStatus(repo)).clean, false, "an untracked file makes it not clean");
  rmSync(join(repo, "new.js"));
  g("switch", "-qc", "feature");
  writeFileSync(join(repo, "f"), "2");
  const dirty = await readStatus(repo);
  assert.equal(dirty.branch, "feature");
  assert.equal(dirty.clean, false);
  assert.equal(await runGit(join(repo, "missing"), ["status"]), null);
  rmSync(repo, { recursive: true, force: true });
});

// ---------- rule (f): a friendly version line ----------

test("rule (f): version line says up to date, or how to update with a copyable command", async () => {
  const up = versionCard({ commit: "abc1234", date: "2026-12-28", behind: 0 });
  assert.match(up, /Version abc1234, 28 Dec 2026/);
  assert.match(up, /<\/svg>Up to date<\/span>/);
  // The card stays one line in every state: the version, a badge, and when behind a small "How to update".
  const h = { commit: "abc1234", date: "2026-12-28", behind: 3 };
  const behind = versionCard(h);
  assert.match(behind, /<p class="studio-version__line">Version abc1234, 28 Dec 2026<\/p><span class="ob-badge[^"]*"[^>]*>[^]*?<\/svg>Update available<\/span><a class="ob-button ob-button--ghost ob-button--sm studio-version__how" href="#studio-update" aria-controls="studio-update" data-disclose>How to update<\/a>\n<\/section>$/);
  for (const card of [up, behind, versionCard(null)]) {
    assert.doesNotMatch(card, /<pre|<code|ob-copy|newer commit/, "no command or explanation inside the card");
    assert.equal((card.match(/<p\b/g) || []).length, 1, "one line");
  }
  assert.equal(versionUpdate({ ...h, behind: 0 }), "");
  assert.equal(versionUpdate(null), "");
  assert.equal(versionUpdate({ ...h, behind: "3" }), "", "only a number counts");
  const update = versionUpdate(h, { cli: "~/s/bin/studio" });
  assert.match(update, /^<section class="ob-card ob-card__body ob-stack studio-update" id="studio-update" aria-labelledby="studio-update-h" data-update>/);
  assert.match(update, /<p>3 newer commits on main, as of the last fetch\. Run:<\/p>/);
  assert.match(update, CMD("~\\/s\\/bin\\/studio update"));
  assert.match(versionCard(null), /Version unknown[^]*Update status unknown/);
  // closed until opened: hidden unless it is the :target (no script) or opened by the button (script)
  const css = readFileSync(join(ROOT, "dashboard", "console.css"), "utf8");
  assert.match(css, /\.studio-update:not\(:target, \.studio-update--open\), \.studio-update--js:not\(\.studio-update--open\) \{ display: none; \}/);
  const app = readFileSync(join(ROOT, "dashboard", "app.js"), "utf8");
  assert.match(app, /ctl\.setAttribute\("role", "button"\);\n {4}ctl\.setAttribute\("aria-expanded", String\(open\)\);/);
  harness = { ...harness, behind: 1 };
  try {
    const html = (await request("/health/machine")).body;
    assert.match(html, /1 newer commit on main/);
    // The compact card sits on the title row, then Re-check; the command opens below the title row.
    assert.match(html, /<div class="ob-cluster studio-titlebar__actions"><section class="ob-card studio-version"[^]*?<\/section><form method="post" action="\/health\/machine\/recheck"[^]*?<\/form><\/div><\/div>\n<section class="ob-card ob-card__body ob-stack studio-update" id="studio-update"/);
    assert.match(html, /<p class="ob-sidebar__footer">Version abc1234, 28 Dec 2026<\/p>/);
  } finally {
    harness = { ...harness, behind: 0 };
  }
});

// ---------- rule (g): why a setting is not editable ----------

test("rule (g): every read-only setting says why, next to it, with the terminal command", async () => {
  const html = (await request("/settings")).body;
  for (const key of ["STUDIO_SECRETS", "STUDIO_REPOS"]) {
    const card = new RegExp(`<li class="ob-card studio-locked" id="setting-${key}">\\n<header class="ob-card__header"><h3 class="ob-card__title"><code>${key}</code></h3>[^]*?</li>`).exec(html)[0];
    assert.match(card, /Not editable here because it is security-relevant/);
    assert.match(card, CMD("[^<]*bin\\/studio (config set STUDIO_SECRETS VALUE|repo add owner\\/name)"));
    assert.ok(!card.includes('name="value"'));
  }
});

// ---------- toasts, theme, small helpers ----------

test("toasts show only fixed messages; request text is never reflected", async () => {
  const ok = (await request("/health/machine?done=checked")).body;
  assert.match(ok, /<div class="ob-toast-region" role="status"><div class="ob-toast ob-toast--success" data-toast>[^]*Checked again just now\./);
  for (const q of ["/health?done=%3Cscript%3Ealert(1)%3C/script%3E", "/health/machine?done=__proto__", "/health?done=constructor", "/health/repos/example-org/example-repo?done=toString"]) {
    const html = (await request(q)).body;
    assert.ok(!html.includes("<script>alert"), q);
    assert.match(html, /<div class="ob-toast-region" role="status"><\/div>/, q);
  }
  assert.equal(toast(""), "");
});

test("light, dark and system: the design system's theme switch in the sidebar only, the saved choice applied before first paint; character and accent fixed", async () => {
  const html = (await request("/settings")).body;
  assert.equal((html.match(/<fieldset class="ob-segmented ob-segmented--compact ob-theme-switch" id="studio-theme">/g) || []).length, 1, "sidebar only, one unique id");
  assert.ok(html.indexOf('id="studio-theme"') > html.indexOf('<aside class="ob-sidebar">') && html.indexOf('id="studio-theme"') < html.indexOf("</aside>"));
  assert.ok(!html.includes("Appearance"), "no Appearance section on Settings");
  for (const v of ["light", "dark", "system"]) assert.match(html, new RegExp(`<input type="radio" name="studio-theme" value="${v}"`));
  assert.ok(!/data-theme="/.test(html), "the server never sets a theme");
  assert.ok(!/name="(character|accent)"/.test(html), "no character or accent switch");
  assert.match(html, /<script src="\/vendor\/design-system\/theme-switch\.js" defer><\/script>\n<script src="\/app\.js" defer><\/script>/, "theme-switch.js before app.js, so the gallery reload sees the saved choice");
  const app = readFileSync(join(ROOT, "dashboard", "app.js"), "utf8");
  assert.doesNotMatch(app, /theme\.mjs|setThemePreference|data-theme-control/, "no theme code of its own");
  assert.match(app, /input\.closest\("\.ob-theme-switch"\)/, "only the gallery frame follows a change");
  assert.match(readFileSync(join(VENDOR_DIR, "theme-init.js"), "utf8"), /localStorage\.getItem\("ob-theme"\)/);
  assert.match(readFileSync(join(VENDOR_DIR, "theme-switch.js"), "utf8"), /K="ob-theme"/);
});

test("ui helpers escape and fall back safely", () => {
  assert.match(icon("nope"), /#ob-icon-info"/);
  assert.match(icon("pass", "lg"), /class="ob-icon ob-icon--lg"/);
  assert.match(badge("needs-you"), /ob-badge--info[^]*Needs you/);
  assert.match(badge("pass", HOSTILE), /&lt;script&gt;/);
  assert.match(codeBlock(HOSTILE), CMD("&lt;script&gt;alert\\(&quot;x&quot;\\)&lt;\\/script&gt; &amp; &#39;q&#39;"));
  assert.match(callout("bogus", "T", "x", { role: "evil" }), /^<div class="ob-callout ob-callout--info">/);
  assert.equal(externalLink("javascript:alert(1)", "x"), "");
  assert.match(emptyState("T", "x"), /ob-empty-state__title">T</);
  assert.match(layout({ title: HOSTILE, current: "", body: "" }), /<title>&lt;script&gt;/);
});

test("studio console and studio dashboard start the same app", () => {
  const studio = readFileSync(join(ROOT, "bin", "studio"), "utf8");
  assert.match(studio, /\n {2}console \| dashboard\) cmd_dashboard /);
  assert.match(studio, /\n {2}console {5}Studio Console/);
  assert.ok(existsSync(join(ROOT, "dashboard", "favicon.svg")));
});

test("sign-in: a prefetch or prerender request (Sec-Purpose or Purpose) is refused with 403 and leaves the ticket valid", async () => {
  const ticket = makeTicket(server.launchKey);
  for (const h of [{ "Sec-Purpose": "prefetch" }, { "Sec-Purpose": "prefetch;prerender" }, { Purpose: "prefetch" }]) {
    for (const q of [`/?t=${ticket}`, `/?k=${server.launchKey}`]) {
      const r = await request(q, { headers: { Cookie: undefined, ...h } });
      assert.equal(r.status, 403, `${q} ${JSON.stringify(h)}`);
      assert.equal(r.headers["set-cookie"], undefined);
    }
  }
  const r = await request(`/?t=${ticket}`, { headers: { Cookie: undefined } });
  assert.equal(r.status, 303, "the ticket was not consumed by the refused requests");
  assert.ok(r.headers["set-cookie"]);
  assert.equal((await request(`/?t=${ticket}`, { headers: { Cookie: undefined } })).status, 401, "and it still works only once");
});
