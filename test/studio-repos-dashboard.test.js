import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { mkdtempSync, writeFileSync, chmodSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "../dashboard/server.js";
import { settingsPage, layout, plural } from "../dashboard/pages.js";
import { reposPage } from "../dashboard/repos-page.js";
import { relativeTime, checkList, checkDetails, statusIcon, countsLine, externalLink, STATUS_LABEL } from "../dashboard/health-ui.js";
import { createRepoHealth } from "../dashboard/repos-route.js";
import { catalogue } from "./repo-fixtures.js";

const HOSTILE = '<script>alert("x")</script> & \'q\'';
const chk = (id, status, extra = {}) => ({ id, title: `T ${id}`, status, detail: `d ${id}`, fix: { steps: ["Do this", `Hostile ${HOSTILE}`], url: "https://github.com/example-org/example-repo/settings/rules", ...extra.fix }, ...extra.top });
const REPORT = {
  at: "2026-01-01T00:00:00.000Z",
  repos: [
    {
      repo: "example-org/example-repo", kind: "product", status: "fail", counts: { pass: 1, warn: 1, fail: 1, manual: 1, info: 1 },
      checks: [
        chk("secret-scanning", "manual"),
        chk("rules-required-checks", "fail", { fix: { copy: ["quality / test", "security / codeql"], command: "gh auth status" } }),
        chk("workflows-current", "warn", { fix: { links: [{ label: "Compare", url: "https://github.com/example-org/studio-example/compare/a...main" }, { label: "bad", url: "javascript:alert(1)" }] } }),
        chk("rules-no-deletion", "pass"),
        chk("access", "info"),
      ],
    },
    { repo: "example-org/<img src=x>", kind: "harness", status: "pass", counts: { pass: 2, warn: 0, fail: 0, manual: 0, info: 0 }, checks: [chk("rules-no-deletion", "pass")] },
  ],
};
REPORT.repos[0].checks[0].title = `T secret-scanning ${HOSTILE}`;

let dir, server, port, cookie;

before(async () => {
  dir = mkdtempSync(join(tmpdir(), "studio-repos-dash-"));
  const stub = join(dir, "studio");
  writeFileSync(stub, `#!/usr/bin/env node
const fs = require("node:fs");
const here = ${JSON.stringify(dir)};
fs.appendFileSync(here + "/calls.log", JSON.stringify(process.argv.slice(2)) + "\\n");
const s = JSON.parse(fs.readFileSync(here + "/scenario.json", "utf8"));
const a = process.argv.slice(2);
if (a[0] === "repo" && a[1] === "check") { process.stdout.write(s.raw ?? JSON.stringify(s.report)); process.exit(s.code ?? 1); }
process.exit(9);
`);
  chmodSync(stub, 0o755);
  setScenario({ report: REPORT });
  server = createServer({ studioBin: stub, repoCacheMs: 0, repoRecheckMs: 0, harnessStatus: async () => ({ branch: "main", clean: true, commit: "abc1234", date: "2026-01-01", ahead: 0, behind: 0 }) });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  port = server.address().port;
  const r = await request(`/?k=${server.launchKey}`, { headers: { Cookie: undefined } });
  cookie = r.headers["set-cookie"][0].split(";")[0];
});
after(() => server.close());

function setScenario(s) {
  writeFileSync(join(dir, "scenario.json"), JSON.stringify(s));
}
const checkCalls = () => (existsSync(join(dir, "calls.log")) ? readFileSync(join(dir, "calls.log"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)).filter((c) => c[0] === "repo") : []);

function request(path, { method = "GET", headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const all = { Host: `127.0.0.1:${port}`, Cookie: cookie, ...headers };
    for (const k of Object.keys(all)) if (all[k] === undefined) delete all[k];
    const req = http.request({ host: "127.0.0.1", port, path, method, headers: all }, (res) => {
      let data = "";
      res.setEncoding("utf8");
      res.on("data", (c) => (data += c));
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: data }));
    });
    req.on("error", reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}
function origin() {
  return `http://127.0.0.1:${port}`;
}
const postRecheck = (fields, headers = {}) => {
  const body = new URLSearchParams(fields).toString();
  return request("/repos/recheck", { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded", "Content-Length": Buffer.byteLength(body), Origin: origin(), ...headers }, body });
};

test("repos page needs a session", async () => {
  const r = await request("/repos", { headers: { Cookie: undefined } });
  assert.equal(r.status, 401);
  assert.equal((await request("/repos/recheck", { method: "POST", headers: { Cookie: undefined, Origin: origin() }, body: "" })).status, 401);
});

test("repos page layout: summary, cards, attention first, passed folded, details", async () => {
  const r = await request("/repos");
  assert.equal(r.status, 200);
  const b = r.body;
  assert.match(b, /<a class="ob-nav__link" href="\/repos" aria-current="page" data-slow>[^]*?Repositories<\/a>/);
  assert.match(b, /2 repositories &middot; 1 failing &middot; 1 warning &middot; 1 need you &middot; 3 passed/);
  assert.match(b, /class="ob-card ob-card__body studio-overall" data-status="fail"/); // the overall badge is the worst status
  assert.match(b, /Checked <time datetime="2026-01-01T00:00:00\.000Z" title="2026-01-01T00:00:00\.000Z">[^<]*ago<\/time>/);
  assert.equal((b.match(/class="ob-card ob-card--interactive studio-repo-card"/g) || []).length, 2);
  assert.match(b, /href="#r-example-org-example-repo">/);
  assert.match(b, /<h2 class="ob-card__title" id="r-example-org-example-repo">/);
  const sec = b.slice(b.indexOf('<section class="ob-card studio-repo"'), b.indexOf("</section>"));
  assert.ok(sec.indexOf("Needs attention") < sec.indexOf("1 check passed"));
  const attention = sec.slice(sec.indexOf("Needs attention"), sec.indexOf('<details class="studio-fold">'));
  assert.ok(!attention.includes("T access"), "info items are not under Needs attention");
  assert.match(sec, /<details class="studio-fold"><summary>[^]*?1 information item<\/summary>[^]*?T access/);
  assert.ok(sec.indexOf("T rules-required-checks") < sec.indexOf("T workflows-current") && sec.indexOf("T workflows-current") < sec.indexOf("T secret-scanning"), "fail, warn, manual order");
  assert.match(b, /<details class="studio-fold"><summary>.*1 check passed<\/summary>/s);
  assert.match(b, /<h4 class="studio-check__h">What this checks<\/h4>/);
  assert.match(b, /<ol class="studio-steps"><li>Do this<\/li>/);
  assert.match(b, /<code id="cmd-\d+">quality \/ test<\/code>/);
  assert.match(b, /<code id="cmd-\d+">gh auth status<\/code>/);
  assert.match(b, /target="_blank" rel="noopener noreferrer"/);
  assert.match(b, /https:\/\/github\.com\/example-org\/example-repo\/settings\/rules/);
  assert.ok(!b.includes("javascript:alert"), "only github links are rendered");
  for (const label of ["Pass", "Warning", "Fail", "Needs you", "Info"]) assert.ok(b.includes(`</svg>${label}</span>`), label);
  assert.equal((b.match(/aria-hidden="true"/g) || []).length > 5, true);
  assert.match(b, /action="\/repos\/recheck"/);
  assert.match(b, /href="\/console\.css"/);
});

test("repos page escapes every dynamic string", async () => {
  const b = (await request("/repos")).body;
  assert.ok(!b.includes("<script>alert"));
  assert.ok(!b.includes("<img src=x>"));
  assert.ok(b.includes("example-org/&lt;img src=x&gt;"));
  assert.ok(b.includes("&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt; &amp; &#39;q&#39;"));
});

test("static css is served; POST re-check runs a fresh check", async () => {
  assert.equal((await request("/console.css")).status, 200);
  const token = /name="csrf" value="([0-9a-f]+)"/.exec((await request("/repos")).body)[1];
  const n = checkCalls().length;
  const done = await postRecheck({ csrf: token });
  assert.equal(done.status, 303);
  assert.equal(done.headers.location, "/repos?done=checked");
  assert.equal(checkCalls().length, n + 1);
  await Promise.all([postRecheck({ csrf: token }), postRecheck({ csrf: token })]);
  assert.ok(checkCalls().length <= n + 3);
});

test("re-check needs CSRF, same origin and the right method", async () => {
  const token = /name="csrf" value="([0-9a-f]+)"/.exec((await request("/repos")).body)[1];
  const n = checkCalls().length;
  assert.equal((await postRecheck({})).status, 403);
  assert.equal((await postRecheck({ csrf: "0".repeat(64) })).status, 403);
  assert.equal((await postRecheck({ csrf: token }, { Origin: "http://evil.example" })).status, 403);
  assert.equal((await postRecheck({ csrf: token }, { "Sec-Fetch-Site": "cross-site" })).status, 403);
  assert.equal(checkCalls().length, n);
  assert.equal((await request("/repos/recheck")).status, 405);
  assert.equal((await request("/repos", { method: "POST", headers: { Origin: origin() }, body: "" })).status, 405);
  assert.equal((await request("/repos", { headers: { "Sec-Fetch-Site": "cross-site" } })).status, 403);
});

test("empty and broken results", async () => {
  const token = /name="csrf" value="([0-9a-f]+)"/.exec((await request("/repos")).body)[1];
  setScenario({ report: { at: "x", repos: [] }, code: 0 });
  await postRecheck({ csrf: token });
  let r = await request("/repos");
  assert.match(r.body, /No repositories are managed yet/);
  assert.match(r.body, /example-org\/example-repo/);
  setScenario({ raw: "not json", code: 3 });
  await postRecheck({ csrf: token });
  r = await request("/repos");
  assert.equal(r.status, 502);
  assert.match(r.body, /Repository check failed/);
  setScenario({ report: REPORT });
  await postRecheck({ csrf: token });
  assert.equal((await request("/repos")).status, 200);
});

test("timeout shows a timed-out message", async () => {
  const rh = createRepoHealth({ studio: async () => ({ code: -1, stdout: "", stderr: "", timedOut: true }) });
  let out;
  await rh.page((status, body) => (out = { status, body }));
  assert.equal(out.status, 502);
  assert.match(out.body, /timed out/);
});

test("helpers: unknown status, missing catalogue, counts, links", () => {
  assert.match(statusIcon("nonsense"), /<svg class="ob-icon" aria-hidden="true"><use href="\/vendor\/design-system\/icons\.svg#ob-icon-info"\/><\/svg>/);
  assert.equal(countsLine(), "0 passed, 0 warnings, 0 failed, 0 need you");
  assert.equal(externalLink("http://example.com", "x"), "");
  const ext = externalLink("https://github.com/example-org/example-repo/settings", "Open");
  assert.match(ext, /class="ob-link"[^>]*target="_blank" rel="noopener noreferrer">Open<svg class="ob-icon ob-icon--sm" aria-hidden="true"><use href="[^"]*#ob-icon-external"/);
  assert.match(ext, /\(opens in a new tab\)/);
  const t0 = Date.parse("2026-01-01T12:00:00Z");
  const rel = (iso) => (/>([^<]*)<\/(?:time|span)>$/.exec(relativeTime(iso, t0)) || [])[1];
  assert.equal(rel("2026-01-01T11:59:50Z"), "just now");
  assert.equal(rel("2026-01-01T11:58:00Z"), "2 minutes ago");
  assert.equal(rel("2026-01-01T11:30:00Z"), "30 minutes ago");
  assert.equal(rel("2026-01-01T11:00:00Z"), "1 hour ago");
  assert.equal(rel("2025-12-30T12:00:00Z"), "2 days ago");
  assert.equal(rel("2026-01-02T12:00:00Z"), "just now"); // future times do not go negative
  assert.equal(rel("junk"), "at an unknown time");
  assert.equal(Object.keys(STATUS_LABEL).length, 5);
  assert.match(checkDetails({ title: "t", status: "fail", fix: null }), /class="studio-check" data-status="fail"/);
  assert.match(checkDetails({ title: "t", status: "info" }, {}, { open: true }), /<details open>/);
  const html = checkList([chk("zzz-unknown", "fail"), chk("access", "info")], catalogue);
  assert.match(html, /Needs attention/);
  assert.match(checkList(undefined, null), /Nothing needs attention/);
  assert.match(checkList([chk("a", "pass"), chk("b", "pass")], {}), /2 checks passed/);
  const page = reposPage({ repos: [{ repo: "a/b", kind: "product", status: "weird", counts: null, checks: [] }] }, {}, "t");
  assert.match(page, /1 repository &middot;/);
  assert.match(reposPage({}, {}, "t"), /No repositories/);
});

test("forced re-check is allowed once per minute: cached result and a notice otherwise", async () => {
  let t = 1000;
  let n = 0;
  const studio = async () => ({ code: 1, stdout: JSON.stringify({ at: "x", repos: [{ repo: "a/b", kind: "product", status: "pass", counts: {}, checks: [] }] }), stderr: "", timedOut: false, n: ++n });
  const rh = createRepoHealth({ studio, now: () => t });
  assert.equal((await rh.get(true)).throttled, undefined);
  assert.equal(n, 1);
  t += 59_000;
  assert.equal((await rh.get(true)).throttled, true);
  assert.equal(n, 1);
  assert.equal((await rh.get(false)).report.repos.length, 1);
  t += 2_000;
  assert.equal((await rh.get(true)).throttled, undefined);
  assert.equal(n, 2);
  // a failed attempt counts too: no retry storm
  const bad = createRepoHealth({ studio: async () => ({ code: 3, stdout: "nope", stderr: "", timedOut: false }), now: () => t });
  assert.equal((await bad.get(true)).report, null);
  t += 5_000;
  const again = await bad.get(true);
  assert.equal(again.throttled, true);
  assert.equal(again.report, null);
  let out;
  await rh.page((status, body) => (out = body), {}, { throttled: true });
  assert.match(out, /less than a minute old/);
});

test("with default timings the server answers a quick second re-check with a notice redirect", async () => {
  const s2 = createServer({ studioBin: join(dir, "studio") });
  await new Promise((r) => s2.listen(0, "127.0.0.1", r));
  const p2 = s2.address().port;
  const req2 = (path, opts = {}) => new Promise((resolve, reject) => {
    const r = http.request({ host: "127.0.0.1", port: p2, path, method: opts.method || "GET", headers: { Host: `127.0.0.1:${p2}`, ...(opts.cookie ? { Cookie: opts.cookie } : {}), Origin: `http://127.0.0.1:${p2}`, "Content-Type": "application/x-www-form-urlencoded" } }, (res) => {
      let d = "";
      res.setEncoding("utf8").on("data", (c) => (d += c)).on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: d }));
    });
    r.on("error", reject);
    r.end(opts.body);
  });
  try {
    const login = await req2(`/?k=${s2.launchKey}`);
    const ck = login.headers["set-cookie"][0].split(";")[0];
    const before = checkCalls().length;
    const page = await req2("/repos", { cookie: ck });
    await req2("/repos", { cookie: ck });
    assert.equal(checkCalls().length, before + 1, "second view is served from the 60 s cache");
    const token = /name="csrf" value="([0-9a-f]+)"/.exec(page.body)[1];
    const re = await req2("/repos/recheck", { method: "POST", cookie: ck, body: `csrf=${token}` });
    assert.equal(re.status, 303);
    assert.equal(re.headers.location, "/repos?notice=throttled");
    assert.match((await req2("/repos?notice=throttled", { cookie: ck })).body, /less than a minute old/);
  } finally {
    s2.close();
  }
});

test("Settings shows STUDIO_REPOS read-only with copyable repo commands", () => {
  const row = { key: "STUDIO_REPOS", kind: "repos", value: "a/b,c/d", default: "", allowed: null, description: "Managed repos", cliOnly: true };
  const html = settingsPage([row], { csrf: "t" });
  assert.ok(!html.includes('name="value"'), "no input");
  assert.match(html, /data-copy="(cmd-\d+)"[^]*?<code id="\1">bin\/studio repo add owner\/name<\/code>/);
  assert.match(html, /data-copy="(cmd-\d+)"[^]*?<code id="\1">bin\/studio repo remove owner\/name<\/code>/);
  assert.match(html, /<code>a\/b,c\/d<\/code>/);
});

test("one plural helper: 1 warning everywhere, never 1 warnings", () => {
  assert.equal(plural(1, "warning"), "1 warning");
  assert.equal(plural(2, "warning"), "2 warnings");
  assert.equal(plural(0, "warning"), "0 warnings");
  assert.equal(plural(1, "repository", "repositories"), "1 repository");
  assert.equal(plural(3, "repository", "repositories"), "3 repositories");
  assert.equal(countsLine({ warn: 1 }), "0 passed, 1 warning, 0 failed, 0 need you");
  const one = { repo: "example-org/example-repo", kind: "product", status: "warn", counts: { pass: 2, warn: 1, fail: 0, manual: 0, info: 0 }, checks: [chk("workflows-current", "warn"), chk("rules-no-deletion", "pass")] };
  const page = reposPage({ at: REPORT.at, repos: [one] }, catalogue, "t");
  assert.doesNotMatch(page, /\b1 warnings\b/);
  assert.match(page, /1 repository &middot; 0 failing &middot; 1 warning &middot;/);
  assert.equal((page.match(/1 warning\b/g) || []).length >= 3, true); // summary, card and per-repo line
  assert.doesNotMatch(layout({ title: "x", current: "", body: "" }), /1 warnings/);
});

test("the navigation is the design system's sidebar, which becomes a scrolling row on narrow screens", () => {
  const html = layout({ title: "x", current: "architecture", body: "" });
  assert.match(html, /<aside class="ob-sidebar">/);
  assert.match(html, /<nav aria-label="Console">[^]*<ul class="ob-nav">/);
  for (const label of ["Health", "Repositories", "Questions", "Settings", "Architecture", "Design system"]) assert.match(html, new RegExp(`</svg>${label}</a>`));
  const css = readFileSync(new URL("../dashboard/vendor/design-system/design-system.css", import.meta.url), "utf8");
  assert.match(css, /@container \(width < 760px\) \{[^@]*\.ob-sidebar \.ob-nav \{ display: flex;[^}]*overflow-x: auto/);
});
