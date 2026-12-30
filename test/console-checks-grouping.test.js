// Checks the Director confirms by hand, grouped by the GitHub settings page: the group on the repository page
// and "Mark all N as checked" (POST /repos/confirm-group).
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { createServer } from "../dashboard/server.js";
import { createStudioCommand } from "../dashboard/studio-command.js";
import { checkAll } from "../lib/repos.js";
import { confirmRepoCheck, confirmRepoChecks } from "../lib/confirm-cli.js";
import * as C from "../lib/confirmations.js";
import { rules, catalogue, fakeGh, healthyRoutes, ok, err, PRODUCT, HARNESS } from "./repo-fixtures.js";

const UNLINKED = createStudioCommand({ cwd: new URL("..", import.meta.url).pathname.replace(/\/$/, ""), env: { PATH: "" }, standardDirs: [] });
const HOSTILE = '<script>alert("x")</script> & \'q\'';
const T0 = Date.parse("2026-12-29T10:00:00.000Z");
const DAY = 86_400_000;
const DIRECTOR_CLI = resolve("lib/director-cli.js");

let dir, stateDir, server, port, cookie, csrf;
let confirmRoutes = null; // GitHub as the confirm route's live re-check sees it (null: healthy)
const info = (over = {}) => ok({ id: 4242, owner: { id: 77 }, default_branch: "main", visibility: "public", private: false, security_and_analysis: null, delete_branch_on_merge: true, ...over });

function writeStub() {
  const stub = join(dir, "studio");
  writeFileSync(stub, `#!/usr/bin/env node
const fs = require("node:fs");
const { spawnSync } = require("node:child_process");
const here = ${JSON.stringify(dir)};
const a = process.argv.slice(2);
fs.appendFileSync(here + "/calls.log", JSON.stringify(a) + "\\n");
if (a[0] === "questions") {
  const r = spawnSync(process.execPath, [${JSON.stringify(DIRECTOR_CLI)}, ...a], { env: { PATH: process.env.PATH, STUDIO_STATE_DIR: ${JSON.stringify(join(dir, "state"))} }, encoding: "utf8" });
  process.stdout.write(r.stdout); process.exit(r.status);
}
if (a[0] === "repo" && a[1] === "check") { process.stdout.write(fs.existsSync(here + "/report.json") ? fs.readFileSync(here + "/report.json", "utf8") : "x"); process.exit(0); }
if (a[0] === "config" && a[1] === "list") {
  const channel = fs.existsSync(here + "/channel") ? fs.readFileSync(here + "/channel", "utf8") : "none";
  process.stdout.write(JSON.stringify([{ key: "STUDIO_REPOS", kind: "text", value: ${JSON.stringify(PRODUCT)}, default: "", description: "Repos", cliOnly: true }, { key: "STUDIO_CHANNEL", kind: "enum", value: channel, default: "telegram", description: "Channel", cliOnly: true }]));
  process.exit(0);
}
process.exit(0);
`);
  chmodSync(stub, 0o755);
  return stub;
}
const calls = () => (existsSync(join(dir, "calls.log")) ? readFileSync(join(dir, "calls.log"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);

function request(path, { method = "GET", headers = {}, body } = {}) {
  return new Promise((done, fail) => {
    const all = { Host: `127.0.0.1:${port}`, Cookie: cookie, ...headers };
    for (const k of Object.keys(all)) if (all[k] === undefined) delete all[k];
    const req = http.request({ host: "127.0.0.1", port, path, method, headers: all }, (res) => {
      let data = "";
      res.setEncoding("utf8");
      res.on("data", (c) => (data += c));
      res.on("end", () => done({ status: res.statusCode, headers: res.headers, body: data }));
    });
    req.on("error", fail);
    if (body !== undefined) req.write(body);
    req.end();
  });
}
const origin = () => `http://127.0.0.1:${port}`;
function post(path, fields, headers = {}) {
  const body = new URLSearchParams({ csrf, ...fields }).toString();
  return request(path, { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded", "Content-Length": Buffer.byteLength(body), Origin: origin(), "Sec-Fetch-Site": "same-origin", ...headers }, body });
}


before(async () => {
  dir = mkdtempSync(join(tmpdir(), "studio-console-group-"));
  chmodSync(dir, 0o700);
  stateDir = join(dir, "state");
  mkdirSync(join(stateDir, "director"), { recursive: true, mode: 0o700 });
  chmodSync(stateDir, 0o700);
  const gh = () => fakeGh(confirmRoutes ?? healthyRoutes(PRODUCT, "product", { [`repos/${PRODUCT}`]: info() }));
  server = createServer({
    studioCommand: UNLINKED, studioBin: writeStub(), codexHome: join(dir, "no-codex"), harnessStatus: async () => HARNESS,
    stateDir, now: () => T0,
    repoConfirm: (args) => confirmRepoCheck({ ...args, gh: gh(), rules, catalogue, harness: HARNESS }),
    repoConfirmMany: (args) => confirmRepoChecks({ ...args, gh: gh(), rules, catalogue, harness: HARNESS }),
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  port = server.address().port;
  const r = await request(`/?k=${server.launchKey}`, { headers: { Cookie: undefined } });
  cookie = r.headers["set-cookie"][0].split(";")[0];
  const g = fakeGh(healthyRoutes(PRODUCT, "product", { [`repos/${PRODUCT}`]: info() }));
  writeFileSync(join(dir, "report.json"), JSON.stringify(await checkAll([PRODUCT], { gh: g, rules, catalogue, harness: HARNESS, now: () => new Date(T0) })));
  await server.health.repos.refresh();
  csrf = /name="csrf" value="([0-9a-f]+)"/.exec((await request(`/health/repos/${PRODUCT}`)).body)[1];
});
after(() => server.close());

const PAGE = `/health/repos/${PRODUCT}`;
const IDS = ["secret-scanning", "push-protection"];
const group = (html) => /<section class="ob-check-group studio-page-group"[^]*?<\/section>/.exec(html)?.[0] ?? "";
const auditLines = () => (existsSync(C.confirmationPaths(stateDir).audit) ? readFileSync(C.confirmationPaths(stateDir).audit, "utf8").trim().split("\n").map((l) => JSON.parse(l)) : []);

test("a repository page puts the checks that share a GitHub settings page into one group", async () => {
  const html = (await request(PAGE)).body;
  const g = group(html);
  assert.match(g, /<h2 class="ob-check-group__title" id="g-page--settings-security_analysis">Code security settings<\/h2>/);
  assert.equal(html.split('class="ob-check-group studio-page-group"').length - 1, 1, "one group");
  assert.equal(g.split("Open the settings page").length, 2, "one link for the page");
  assert.match(g, /href="https:\/\/github.com\/example-org\/example-repo\/settings\/security_analysis" target="_blank"/);
  for (const id of IDS) {
    assert.match(g, new RegExp(`<li class="studio-page-check" data-status="manual" data-needs-you data-key="${id}" id="check-${id}">`));
    assert.match(g, new RegExp(`name="check" value="${id}"><input type="hidden" name="status" value=""><button type="submit" class="ob-button ob-button--primary">Mark as checked</button></form>`));
  }
  assert.match(g, /<p class="studio-page-check__look">Check that secret scanning is enabled\.<\/p>/);
  assert.doesNotMatch(g, /Check it on GitHub first/, "the per-check paragraph and link are replaced by the group's");
  // The heading row holds the name, the count, the link and the button; the button's ids are the visible checks.
  assert.match(g, /<div class="ob-check-group__header studio-page-group__header"><h2[^]*?<\/h2><span class="ob-count">2[^]*?<\/span><a class="ob-link"[^]*?<form method="post" action="\/repos\/confirm-group" class="ob-cluster studio-confirm-form studio-page-group__all" data-confirm-group><input type="hidden" name="csrf" value="[0-9a-f]{64}"><input type="hidden" name="repo" value="example-org\/example-repo"><input type="hidden" name="page" value="\/settings\/security_analysis"><input type="hidden" name="check" value="secret-scanning" data-check="secret-scanning"><input type="hidden" name="check" value="push-protection" data-check="push-protection"><input type="hidden" name="status" value=""><button type="submit" class="ob-button ob-button--primary"><span>Mark all <span data-count>2<\/span> as checked<\/span><\/button>/);
  assert.match(g, /<div class="studio-page-check__act"><p class="studio-page-check__look">Check that secret scanning is enabled\.<\/p><form[^]*?<\/form><\/div><\/li>/, "the sentence and the button are inside the check's card");
  // The cards still count single checks, and the rows are not repeated outside the group.
  assert.match(html, /2 need you\./);
  assert.equal(html.split('data-key="secret-scanning"').length, 2);
  // On a filtered page the group's forms carry the filter.
  const filtered = group((await request(`${PAGE}?status=manual`)).body);
  assert.equal(filtered.split('name="status" value="manual"').length - 1, 3);
  // Mark all N covers only what is shown: under a filter that shows one of the two, the button is hidden, and
  // the other check's id is disabled so a filter change in the page can enable it again.
  const none = group((await request(`${PAGE}?status=confirmed`)).body);
  assert.match(none, /data-confirm-group hidden>/);
  assert.equal(none.split(" disabled>").length - 1, 2, "no check is shown under Confirmed");
});

test("Mark all: records every listed check on its own, keeps the filter, one notice; the audit has one line per check", async () => {
  const before = auditLines().length;
  const r = await post("/repos/confirm-group", { repo: PRODUCT, page: "/settings/security_analysis", status: "manual" }, {});
  assert.equal(r.status, 400, "no checks named");
  const body = new URLSearchParams({ csrf, repo: PRODUCT, page: "/settings/security_analysis", status: "manual" });
  for (const id of IDS) body.append("check", id);
  const text = body.toString();
  const ok1 = await request("/repos/confirm-group", { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded", "Content-Length": Buffer.byteLength(text), Origin: origin(), "Sec-Fetch-Site": "same-origin" }, body: text });
  assert.equal(ok1.status, 303, ok1.body);
  assert.equal(ok1.headers.location, `${PAGE}?done=confirmed&status=manual`);
  const recs = C.loadValid(stateDir, T0);
  assert.deepEqual(recs.map((x) => x.checkId).sort(), [...IDS].sort());
  const lines = auditLines().slice(before);
  assert.equal(lines.length, 2);
  for (const l of lines) assert.deepEqual([l.action, l.via], ["confirm", "console"]);
  await new Promise((d) => setTimeout(d, 200));
  assert.equal(calls().filter((x) => x[0] === "notify" && /2 checks confirmed by the Director in the Console/.test(x.at(-1))).length, 1);
  // Under the Needs you filter nothing is left: the empty state with Show all checks, not the whole list.
  const page = (await request(`${PAGE}?status=manual&done=confirmed`)).body;
  assert.match(page, /<div data-filter-empty>/);
  assert.match(page, /aria-pressed="true"/);
  assert.doesNotMatch(page, /Mark all/, "nothing left to mark: no group button");
  // An invalid filter value is dropped.
  const again = new URLSearchParams({ csrf, repo: PRODUCT, page: "/settings/security_analysis", status: "bogus<x>" });
  for (const id of IDS) again.append("check", id);
  const t2 = again.toString();
  const r2 = await request("/repos/confirm-group", { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded", "Content-Length": Buffer.byteLength(t2), Origin: origin(), "Sec-Fetch-Site": "same-origin" }, body: t2 });
  assert.equal(r2.status, 409, "both are confirmed for 90 days: nothing to do");
  assert.match(r2.body, /already confirmed/);
});

const groupPost = (fields, repeated = [], csrfToken = csrf) => {
  const body = new URLSearchParams({ csrf: csrfToken, ...fields });
  for (const id of repeated) body.append("check", id);
  const text = body.toString();
  return request("/repos/confirm-group", { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded", "Content-Length": Buffer.byteLength(text), Origin: origin(), "Sec-Fetch-Site": "same-origin" }, body: text });
};

test("Mark all refusals: another page, unknown, duplicate, one check, not managed, wrong token; and all or nothing", async () => {
  for (const f of C.loadValid(stateDir, T0)) C.clearRecord(stateDir, f.id, T0);
  const pg = "/settings/security_analysis";
  for (const [fields, ids, status, re] of [
    [{ repo: PRODUCT, page: pg }, ["secret-scanning", "access"], 400, /not all on one settings page/],
    [{ repo: PRODUCT, page: "/settings/rules" }, IDS, 400, /not all on one settings page/],
    [{ repo: PRODUCT, page: pg }, ["secret-scanning", `nope${HOSTILE}`], 400, /not all on one settings page/],
    [{ repo: PRODUCT, page: pg }, ["secret-scanning", "secret-scanning"], 400, /not all on one settings page/],
    [{ repo: PRODUCT, page: pg }, ["secret-scanning"], 400, /not all on one settings page/],
    [{ repo: PRODUCT, page: `${pg}${HOSTILE}` }, IDS, 400, /not all on one settings page/],
    [{ repo: "example-org/other", page: pg }, IDS, 400, /not managed/],
  ]) {
    const x = await groupPost(fields, ids);
    assert.equal(x.status, status, JSON.stringify([fields, ids]));
    assert.match(x.body, re);
    assert.ok(!x.body.includes("<script>alert"));
  }
  assert.equal((await groupPost({ repo: PRODUCT, page: pg }, IDS, "0".repeat(64))).status, 403);
  assert.equal(C.loadValid(stateDir, T0).length, 0, "nothing written");
  // One of the two does not need you now (GitHub shows the setting): the whole request is refused, nothing is written.
  confirmRoutes = healthyRoutes(PRODUCT, "product", { [`repos/${PRODUCT}`]: info({ security_and_analysis: { secret_scanning: { status: "enabled" }, secret_scanning_push_protection: { status: "disabled" } } }) });
  const mixed = await groupPost({ repo: PRODUCT, page: pg }, IDS);
  confirmRoutes = null;
  assert.ok([409, 400].includes(mixed.status), `${mixed.status}`);
  assert.equal(C.loadValid(stateDir, T0).length, 0, "all or nothing");
});

test("the group route refuses another website: foreign Origin or cross-site fetch is 403 and nothing is written", async () => {
  for (const c of C.loadValid(stateDir, T0)) C.clearRecord(stateDir, c.id, T0);
  const body = new URLSearchParams({ csrf, repo: PRODUCT, page: "/settings/security_analysis" });
  for (const id of IDS) body.append("check", id);
  const text = body.toString();
  const base = { "Content-Type": "application/x-www-form-urlencoded", "Content-Length": Buffer.byteLength(text) };
  assert.equal((await request("/repos/confirm-group", { method: "POST", headers: { ...base, Origin: "https://evil.example", "Sec-Fetch-Site": "cross-site" }, body: text })).status, 403);
  assert.equal((await request("/repos/confirm-group", { method: "POST", headers: { ...base, Origin: "https://evil.example" }, body: text })).status, 403);
  assert.equal((await request("/repos/confirm-group", { method: "POST", headers: { ...base, Origin: origin(), "Sec-Fetch-Site": "cross-site" }, body: text })).status, 403);
  assert.equal((await request("/repos/confirm-group", { method: "POST", headers: { ...base, Cookie: undefined, Origin: origin() }, body: text })).status, 401);
  assert.equal((await request("/repos/confirm-group")).status, 405);
  assert.equal(C.loadValid(stateDir, T0).length, 0);
});
