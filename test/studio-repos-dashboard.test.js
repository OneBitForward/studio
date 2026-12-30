// Repository health in Studio Console: one page per managed repository under /health/repos/<owner>/<name>,
// laid out like This machine (the one shared renderer), and a card per repository on the Health overview.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { mkdtempSync, writeFileSync, chmodSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "../dashboard/server.js";
import { createStudioCommand } from "../dashboard/studio-command.js";

// Commands print as the path to bin/studio, whatever studio is on this machine's PATH.
const UNLINKED = createStudioCommand({ cwd: new URL("..", import.meta.url).pathname.replace(/\/$/, ""), env: { PATH: "" }, standardDirs: [] });
import { settingsPage, layout, plural } from "../dashboard/pages.js";
import { repoPage, repoParts } from "../dashboard/health-pages.js";
import { relativeTime, checkRow, statusIcon, externalLink, STATUS_LABEL, normaliseChecks, repoGroup, REPO_GROUPS } from "../dashboard/health-ui.js";
import { repoCheckRun, loadRepoCatalogue } from "../dashboard/repos-route.js";
import { catalogue } from "./repo-fixtures.js";

const HOSTILE = '<script>alert("x")</script> & \'q\'';
const REPO = "example-org/example-repo";
const PAGE = `/health/repos/${REPO}`;
const chk = (id, status, extra = {}) => ({ id, title: `T ${id}`, status, detail: `d ${id}`, fix: { steps: ["Do this", `Hostile ${HOSTILE}`], url: "https://github.com/example-org/example-repo/settings/rules", ...extra.fix }, ...extra.top });
const REPORT = {
  at: new Date().toISOString(), // fresh, so the menu and the overview show its status (older results are grey)
  repos: [
    {
      repo: REPO, kind: "product", status: "fail", counts: { pass: 1, warn: 1, fail: 1, manual: 1, info: 1 },
      checks: [
        chk("secret-scanning", "manual"),
        chk("rules-required-checks", "fail", { fix: { copy: ["quality / test", "security / codeql"], command: "gh auth status" } }),
        chk("workflows-current", "warn", { fix: { links: [{ label: "Compare", url: "https://github.com/example-org/studio-example/compare/a...main" }, { label: "bad", url: "javascript:alert(1)" }] } }),
        chk("rules-no-deletion", "pass"),
        chk("access", "info"),
      ],
    },
    { repo: "example-org/<img src=x>", kind: "harness", status: "pass", counts: { pass: 2, warn: 0, fail: 0, manual: 0, info: 0 }, checks: [chk("rules-no-deletion", "pass")] },
    { repo: "example-org/studio-example", kind: "harness", status: "pass", counts: { pass: 1 }, checks: [chk("rules-no-deletion", "pass")] },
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
if (a[0] === "config" && a[1] === "list") { process.stdout.write(JSON.stringify([{ key: "STUDIO_REPOS", kind: "repos", value: s.managed ?? "", default: "", allowed: null, description: "Managed repos", cliOnly: true }])); process.exit(0); }
process.exit(9);
`);
  chmodSync(stub, 0o755);
  setScenario({ report: REPORT });
  server = createServer({ studioCommand: UNLINKED, studioBin: stub, repoCacheMs: 0, repoRecheckMs: 0, harnessStatus: async () => ({ branch: "main", clean: true, commit: "abc1234", date: "2026-01-01", ahead: 0, behind: 0 }) });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  port = server.address().port;
  const r = await request(`/?k=${server.launchKey}`, { headers: { Cookie: undefined } });
  cookie = r.headers["set-cookie"][0].split(";")[0];
  await server.health.repos.refresh(); // the result the pages render from (background checks are not started)
});
after(() => server.close());

function setScenario(s) {
  writeFileSync(join(dir, "scenario.json"), JSON.stringify({ managed: `${REPO},example-org/studio-example`, ...s }));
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
const origin = () => `http://127.0.0.1:${port}`;
const postRecheck = (fields, headers = {}) => {
  const body = new URLSearchParams(fields).toString();
  return request("/health/repos/recheck", { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded", "Content-Length": Buffer.byteLength(body), Origin: origin(), ...headers }, body });
};
const token = async () => /name="csrf" value="([0-9a-f]+)"/.exec((await request(PAGE)).body)[1];

test("repository pages need a session", async () => {
  assert.equal((await request(PAGE, { headers: { Cookie: undefined } })).status, 401);
  assert.equal((await request("/health/repos/recheck", { method: "POST", headers: { Cookie: undefined, Origin: origin() }, body: "" })).status, 401);
});

test("a repository page has the same layout as This machine: summary cards, groups, problems first, details", async () => {
  const r = await request(PAGE);
  assert.equal(r.status, 200);
  const b = r.body;
  assert.match(b, /<ul class="ob-nav__sub">[^]*<a class="ob-nav__link" href="\/health\/repos\/example-org\/example-repo" aria-current="page">example-repo<span class="ob-nav__status ob-nav__status--/);
  assert.match(b, /<h1 class="studio-title">example-org\/example-repo<\/h1>/);
  assert.match(b, /<nav class="ob-breadcrumb" aria-label="Breadcrumb">[^]*?<a href="\/health">Health<\/a>/);
  assert.match(b, /<section class="studio-summary" aria-labelledby="summary-h" data-health-summary>/);
  assert.match(b, /1 failing and 1 warning\. 1 needs you\. 1 passed, 1 for information\./);
  assert.match(b, /Checked <time datetime="[^"]+" title="[^"]+">just now<\/time>/);
  for (const [s, n] of [["pass", 1], ["warn", 1], ["fail", 1], ["manual", 1]]) {
    assert.match(b, new RegExp(`<button type="submit" name="status" value="${s}" data-filter-value="${s}"[^>]* aria-pressed="false">[^]*?<span class="ob-stat__value">${n}</span></button>`));
  }
  assert.match(b, /<form class="studio-stats" method="get" action="\/health\/repos\/example-org\/example-repo" id="health-filter"/);
  // groups in a fixed order, problems first inside a group
  assert.ok(b.indexOf('id="g-access"') < b.indexOf('id="g-rules"') && b.indexOf('id="g-rules"') < b.indexOf('id="g-workflows"') && b.indexOf('id="g-workflows"') < b.indexOf('id="g-security"'));
  const rules = b.slice(b.indexOf('id="g-rules"'), b.indexOf('id="g-workflows"'));
  assert.ok(rules.indexOf("T rules-required-checks") < rules.indexOf("T rules-no-deletion"));
  assert.match(b, /<h3 class="ob-check__heading">What this checks<\/h3>/);
  assert.match(b, /<ol class="studio-steps"><li>Do this<\/li>/);
  assert.match(b, /<li class="studio-name"><code>quality \/ test<\/code><span class="ob-copy ob-copy--tip-start"><button type="button" class="ob-copy__button ob-copy__button--icon ob-copy__button--sm" id="name-\d+" data-ob-copy-text="quality \/ test" aria-label="Copy quality \/ test"/);
  assert.match(b, /<code class="ob-command__code" id="cmd-\d+-code" data-ob-copy-source>gh auth status<\/code>/);
  assert.match(b, /target="_blank" rel="noopener noreferrer"/);
  assert.ok(!b.includes("javascript:alert"), "only github links are rendered");
  for (const label of ["Pass", "Warning", "Fail", "Needs you", "Info"]) assert.ok(b.includes(`</svg>${label}</span>`), label);
  assert.match(b, /<form method="post" action="\/health\/repos\/recheck" data-busy="Checking" data-recheck><input type="hidden" name="csrf" value="[0-9a-f]{64}"><input type="hidden" name="status" value=""><input type="hidden" name="repo" value="example-org\/example-repo">/);
  assert.match(b, /Product repository\./);
});

test("a repository page escapes every dynamic string; an invalid name in the report never becomes a page or a menu entry", async () => {
  const b = (await request(PAGE)).body;
  assert.ok(!b.includes("<script>alert"));
  assert.ok(b.includes("&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt; &amp; &#39;q&#39;"));
  const overview = (await request("/health")).body;
  assert.ok(!overview.includes("img src=x"), "invalid repository names are dropped");
  assert.equal((await request("/health/repos/example-org/%3Cimg%20src=x%3E")).status, 404);
});

test("the overview has a card per managed repository, with counts, the time it was checked, a link and the old anchor", async () => {
  const b = (await request("/health")).body;
  assert.match(b, /<section class="ob-card studio-area" id="r-example-org-example-repo" aria-labelledby="area-h-1" data-status="fail">/);
  assert.match(b, /<a class="ob-link" href="\/health\/repos\/example-org\/example-repo">example-org\/example-repo<\/a>/);
  assert.match(b, /<dl class="studio-counts"><div data-status="pass"><dt>Passed<\/dt><dd>1<\/dd><\/div><div data-status="warn"><dt>Warnings<\/dt><dd>1<\/dd><\/div><div data-status="fail"><dt>Failing<\/dt><dd>1<\/dd><\/div><div data-status="manual"><dt>Needs you<\/dt><dd>1<\/dd><\/div><\/dl>/);
  assert.match(b, /id="r-example-org-studio-example"/);
  assert.match(b, /1 area needs attention: example-org\/example-repo \(1 failing\)\./);
});

test("POST re-check runs a fresh check and returns to the page it came from, keeping a valid filter", async () => {
  const t = await token();
  const n = checkCalls().length;
  const done = await postRecheck({ csrf: t, repo: REPO, status: "fail" });
  assert.equal(done.status, 303);
  assert.equal(done.headers.location, `${PAGE}?done=checked&status=fail`);
  assert.equal(checkCalls().length, n + 1);
  assert.equal((await postRecheck({ csrf: t, from: "overview" })).headers.location, "/health?done=checked");
  assert.equal((await postRecheck({ csrf: t, repo: "example-org/not-managed", status: "<b>" })).headers.location, "/health?done=checked", "unknown repository and filter are dropped");
  await Promise.all([postRecheck({ csrf: t }), postRecheck({ csrf: t })]);
  assert.ok(checkCalls().length <= n + 5);
});

test("re-check needs CSRF, same origin and the right method", async () => {
  const t = await token();
  const n = checkCalls().length;
  assert.equal((await postRecheck({})).status, 403);
  assert.equal((await postRecheck({ csrf: "0".repeat(64) })).status, 403);
  assert.equal((await postRecheck({ csrf: t }, { Origin: "http://evil.example" })).status, 403);
  assert.equal((await postRecheck({ csrf: t }, { "Sec-Fetch-Site": "cross-site" })).status, 403);
  assert.equal(checkCalls().length, n);
  assert.equal((await request("/health/repos/recheck")).status, 405);
  assert.equal((await request(PAGE, { method: "POST", headers: { Origin: origin() }, body: "" })).status, 405);
  assert.equal((await request(PAGE, { headers: { "Sec-Fetch-Site": "cross-site" } })).status, 403);
});

test("empty, broken and missing results", async () => {
  const t = await token();
  setScenario({ report: { at: "x", repos: [] }, code: 0 });
  await postRecheck({ csrf: t });
  let r = await request(PAGE);
  assert.equal(r.status, 200, "a managed repository missing from the report is 'not checked yet', not an error");
  assert.match(r.body, /Not checked yet/);
  assert.match(r.body, /<code class="ob-command__code" id="cmd-\d+-code" data-ob-copy-source>[^<]*bin\/studio repo check example-org\/example-repo<\/code>/);
  setScenario({ raw: "not json", code: 3 });
  const failed = await postRecheck({ csrf: t, repo: REPO });
  assert.equal(failed.headers.location, PAGE, "no 'checked again' toast after a failed check");
  r = await request(PAGE);
  assert.equal(r.status, 200, "a failed check keeps the last result");
  assert.match(r.body, /<div data-recheck-notice><div class="ob-callout ob-callout--warning" role="status">[^]*Out of date<\/p>[^]*The last check did not finish \(just now\): The repository check did not return a valid result\. These results are from just now\./);
  assert.match((await request("/health")).body, /Out of date: the last check did not finish \(just now\): The repository check did not return a valid result\. Last result from <time/);
  setScenario({ report: REPORT });
  await postRecheck({ csrf: t });
  assert.equal((await request(PAGE)).status, 200);
});

test("helpers: timeout, catalogue, links, relative times, groups for every repository check id", async () => {
  const out = await repoCheckRun(async () => ({ code: -1, stdout: "", stderr: "", timedOut: true }))();
  assert.deepEqual(out, { value: null, error: "The repository check timed out.", timedOut: true });
  assert.deepEqual(await repoCheckRun(async () => ({ code: 1, stdout: "[]", stderr: "", timedOut: false }))(), { value: null, error: "The repository check did not return a valid result.", timedOut: false });
  assert.deepEqual(loadRepoCatalogue(join(dir, "missing.json")), {});
  writeFileSync(join(dir, "array.json"), "[1]");
  assert.deepEqual(loadRepoCatalogue(join(dir, "array.json")), {});
  assert.ok(loadRepoCatalogue().access.what);
  assert.match(statusIcon("nonsense"), /#ob-icon-info"/);
  assert.equal(externalLink("http://example.com", "x"), "");
  const ext = externalLink("https://github.com/example-org/example-repo/settings", "Open");
  assert.match(ext, /class="ob-link"[^>]*target="_blank" rel="noopener noreferrer">Open<svg class="ob-icon ob-icon--sm" aria-hidden="true"><use href="[^"]*#ob-icon-external"/);
  const t0 = Date.parse("2026-01-01T12:00:00Z");
  const rel = (iso) => (/>([^<]*)<\/(?:time|span)>$/.exec(relativeTime(iso, t0)) || [])[1];
  assert.equal(rel("2026-01-01T11:59:50Z"), "just now");
  assert.equal(rel("2026-01-01T11:58:00Z"), "2 minutes ago");
  assert.equal(rel("2026-01-01T11:00:00Z"), "1 hour ago");
  assert.equal(rel("2025-12-30T12:00:00Z"), "2 days ago");
  assert.equal(rel("2026-01-02T12:00:00Z"), "just now");
  assert.equal(rel("junk"), "at an unknown time");
  assert.equal(Object.keys(STATUS_LABEL).length, 5);
  for (const id of Object.keys(catalogue)) assert.notEqual(repoGroup(id), "other", `${id} has a named group`);
  assert.equal(repoGroup("brand-new"), "other");
  assert.equal(REPO_GROUPS.at(-1)[0], "other");
  const [c] = normaliseChecks([{ id: "x", status: "fail", title: "t", fix: null }], "repo");
  assert.match(checkRow(c), /^<li data-status="fail" data-key="x" id="check-x"><details class="ob-check">/);
  assert.match(checkRow(normaliseChecks([{ id: "y", status: "info", title: "t", fix: 5 }], "repo")[0]), /No further details/);
  const page = repoPage("a/b", { repo: "a/b", kind: "harness", checks: [] }, {}, {});
  assert.match(page, /Harness repository\./);
  assert.match(page, /No checks reported/);
  assert.match(repoParts(null, {}, {}, { repo: "a/b" }).list, /No checks reported/);
});

test("a throttled page notice; repoPage without a result", () => {
  assert.match(repoPage("a/b", null, {}, {}, { throttled: true }), /less than a minute old/);
});

test("with default timings the server answers a quick second re-check with a notice redirect", async () => {
  const s2 = createServer({ studioCommand: UNLINKED, studioBin: join(dir, "studio") });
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
    assert.equal(login.headers.location, "/console/signed-in?to=home");
    const ck = login.headers["set-cookie"][0].split(";")[0];
    const before = checkCalls().length;
    const page = await req2(PAGE, { cookie: ck });
    assert.match(page.body, /data-health-pending="repos"/, "no result yet: the first view starts the check and answers at once");
    await req2(PAGE, { cookie: ck });
    while (s2.health.repos.snapshot().running) await new Promise((r) => setTimeout(r, 10));
    await req2(PAGE, { cookie: ck });
    assert.equal(checkCalls().length, before + 1, "later views read the kept result; they never start a check");
    const t = /name="csrf" value="([0-9a-f]+)"/.exec(page.body)[1];
    const re = await req2("/health/repos/recheck", { method: "POST", cookie: ck, body: `csrf=${t}&repo=${encodeURIComponent(REPO)}` });
    assert.equal(re.status, 303);
    assert.equal(re.headers.location, `${PAGE}?notice=throttled`);
    assert.match((await req2(`${PAGE}?notice=throttled`, { cookie: ck })).body, /less than a minute old/);
    const fromOverview = await req2("/health/repos/recheck", { method: "POST", cookie: ck, body: `csrf=${t}&from=overview` });
    assert.equal(fromOverview.headers.location, "/health?notice=throttled");
    assert.match((await req2("/health?notice=throttled", { cookie: ck })).body, /Not checked again yet/);
  } finally {
    s2.close();
  }
});

test("Settings shows STUDIO_REPOS read-only with copyable repo commands", () => {
  const row = { key: "STUDIO_REPOS", kind: "repos", value: "a/b,c/d", default: "", allowed: null, description: "Managed repos", cliOnly: true };
  const html = settingsPage([row], { csrf: "t" });
  assert.ok(!html.includes('name="value"'), "no input");
  assert.match(html, /data-ob-copy-target="(cmd-\d+-code)"[^]*?<code class="ob-command__code" id="\1" data-ob-copy-source>bin\/studio repo add owner\/name<\/code>/);
  assert.match(html, /data-ob-copy-target="(cmd-\d+-code)"[^]*?<code class="ob-command__code" id="\1" data-ob-copy-source>bin\/studio repo remove owner\/name<\/code>/);
  assert.match(html, /<code>a\/b,c\/d<\/code>/);
});

test("one plural helper: 1 warning everywhere, never 1 warnings", () => {
  assert.equal(plural(1, "warning"), "1 warning");
  assert.equal(plural(2, "warning"), "2 warnings");
  assert.equal(plural(0, "warning"), "0 warnings");
  assert.equal(plural(1, "repository", "repositories"), "1 repository");
  const one = { repo: REPO, kind: "product", checks: [chk("workflows-current", "warn"), chk("rules-no-deletion", "pass")] };
  const page = repoPage(REPO, one, { csrf: "t" }, catalogue);
  assert.doesNotMatch(page, /\b1 warnings\b/);
  assert.match(page, /1 warning\. Nothing needs you\. 1 passed\./);
  assert.doesNotMatch(layout({ title: "x", current: "", body: "" }), /1 warnings/);
});

test("the navigation is the design system's sidebar (nav, nav item with sub-items, status), a top bar with a menu sheet on narrow screens (the design system's row is overridden), fixed while the page scrolls on wide ones", () => {
  const html = layout({ title: "x", current: "architecture", body: "" });
  assert.match(html, /<aside class="ob-sidebar">/);
  // Needs you (the home page) first, then Health with its areas.
  assert.match(html, /<nav aria-label="Console"><p class="ob-nav__heading">Work<\/p><ul class="ob-nav"><li><a class="ob-nav__link" href="\/"><svg class="ob-icon" aria-hidden="true"><use href="#ob-icon-user"\/><\/svg>Needs you<\/a><\/li><li><a class="ob-nav__link" href="\/products">[^]*<li class="ob-nav__item"><a class="ob-nav__link" href="\/health">[^]*<ul class="ob-nav__sub">/);
  for (const label of ["Needs you", "Health", "Questions", "Settings", "Architecture", "Design system"]) assert.match(html, new RegExp(`</svg>${label}(<span class="ob-nav__status|</a>)`));
  assert.ok(!html.includes(">Repositories<"), "Repositories is now part of Health");
  const css = readFileSync(new URL("../dashboard/vendor/design-system/design-system.css", import.meta.url), "utf8");
  assert.match(css, /@container \(width < 760px\) \{[^@]*\.ob-sidebar \.ob-nav \{ display: flex;[^}]*overflow-x: auto/);
  assert.match(css, /\.ob-sidebar \.ob-nav__item:has\(\[aria-current="page"\]\) > \.ob-nav__sub \{ display: contents; \}/, "on narrow screens the current section's sub-items join the row");
  // Director: the menu stays put while the page scrolls (wide screens only; the narrow top row scrolls away).
  const own = readFileSync(new URL("../dashboard/console.css", import.meta.url), "utf8");
  const sticky = /@container \(width >= 760px\) \{\n {4}\.studio-shell \.ob-sidebar \{([^}]*)\}\n {2}\}/.exec(own);
  assert.ok(sticky, "a sticky sidebar rule inside the wide container query");
  for (const decl of ["position: sticky;", "inset-block-start: 0;", "align-self: start;", "block-size: 100dvh;", "overflow-y: auto;"]) assert.ok(sticky[1].includes(decl), decl);
  // The Reference group is pinned to the bottom of the menu column (the space between the groups flexes).
  assert.match(own, /@container \(width >= 760px\) \{[^@]*nav\[aria-label="Console"\] \{ display: flex; flex-direction: column; flex: 1 0 auto;[^}]*\}\n\s*\.studio-nav__ref \{ margin-block-start: auto; \}/);
  // Narrow: the top bar is the only other pinned thing (sticky), and the open menu sheet (fixed, console-mobile.test.js).
  const rest = own.replace(sticky[0], "");
  assert.equal((rest.match(/position: sticky/g) || []).length, 1, "only the narrow top bar is sticky");
  assert.equal((rest.match(/position: fixed/g) || []).length, 1, "only the open menu sheet is fixed");
  // A check's detail line starts on the title's line: title-start exists only because the design
  // system's check row names a "title" area in both its wide and its narrow grid.
  assert.match(own, /\.studio-check__detail \{ grid-column: title-start \/ -1;/);
  assert.match(css, /\.ob-check__summary \{[^}]*grid-template-areas: "status title meta chevron";/);
  assert.match(css, /@container \(width < 30rem\) \{\n\s*\.ob-check__summary \{[^}]*grid-template-areas: "status meta chevron" "title title title";/);
});
