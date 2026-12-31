// The read-only GitHub token (lib/github-admin-read.js) and how studio repo check uses it. GitHub is a stub
// (fake gh routes and a fake fetch); no real secret store, state folder, network or Console is touched.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import * as A from "../lib/github-admin-read.js";
import * as R from "../lib/repos.js";
import { rules, catalogue, ok, err, fakeGh, healthyRoutes, HARNESS, PRODUCT, CLEAN_PINS } from "./repo-fixtures.js";

// Built at run time so no token-shaped literal is committed.
const TOKEN = `github_pat_${"Q7".repeat(20)}_${"z".repeat(30)}`;
const CLASSIC = `ghp_${"K9".repeat(18)}`;
const REPO_ID = 4242;
const SIX = A.ADMIN_CHECKS;

// GitHub as the automation account sees it: every one of the six is hidden.
function hiddenRoutes(repo = PRODUCT, over = {}) {
  return healthyRoutes(repo, "product", {
    [`repos/${repo}`]: ok({ id: REPO_ID, owner: { id: 7 }, default_branch: "main", visibility: "public", private: false, delete_branch_on_merge: true }),
    [`repos/${repo}/rulesets/1`]: ok({ id: 1, name: "main rules", enforcement: "active" }),
    [`repos/${repo}/actions/permissions/workflow`]: err("forbidden", 403, "Must have admin rights"),
    [`repos/${repo}/vulnerability-alerts`]: err("notfound", 404, "Not Found"),
    [`repos/${repo}/automated-security-fixes`]: err("notfound", 404, "Not Found"),
    ...over,
  });
}

const json = (status, body, headers = {}) => ({ status, body: body === undefined ? null : JSON.stringify(body), headers });
// GitHub as the token sees it: everything readable and set the way the harness wants.
function goodApi(repo = PRODUCT, over = {}) {
  return {
    [`repos/${repo}`]: json(200, { id: REPO_ID, full_name: repo, security_and_analysis: { secret_scanning: { status: "enabled" }, secret_scanning_push_protection: { status: "enabled" }, dependabot_security_updates: { status: "enabled" } } }),
    [`repos/${repo}/rulesets/1`]: json(200, { id: 1, name: "main rules", enforcement: "active", bypass_actors: [], current_user_can_bypass: "never" }),
    [`repos/${repo}/actions/permissions/workflow`]: json(200, { default_workflow_permissions: "read", can_approve_pull_request_reviews: false }),
    [`repos/${repo}/vulnerability-alerts`]: { status: 204, body: null, headers: {} },
    [`repos/${repo}/automated-security-fixes`]: json(200, { enabled: true, paused: false }),
    ...over,
  };
}

// fakeFetch ROUTES: answers by API path; records every call (url, method, auth header, redirect mode).
function fakeFetch(routes, { expiry = "2027-12-01 10:00:00 UTC", extraHeaders = {} } = {}) {
  const calls = [];
  const fn = async (url, init) => {
    calls.push({ url, method: init.method, auth: init.headers.Authorization, redirect: init.redirect });
    const path = url.replace(`${A.API_ORIGIN}/`, "");
    const hit = typeof routes[path] === "function" ? routes[path]() : routes[path] || json(404, { message: "Not Found" });
    const headers = { "content-type": "application/json", ...(expiry ? { "github-authentication-token-expiration": expiry } : {}), ...extraHeaders, ...hit.headers };
    return new Response(hit.status === 204 || (hit.status >= 300 && hit.status < 400) ? null : hit.body, { status: hit.status, headers });
  };
  fn.calls = calls;
  return fn;
}

const reader = (fetchImpl, { token = TOKEN, managed = [PRODUCT], env = {} } = {}) => A.makeAdminReader({ token, managed, fetchImpl, env });
const check = (routes, admin, repo = PRODUCT) => R.checkRepo(repo, { gh: fakeGh(routes), rules, catalogue, harness: HARNESS, loadPins: CLEAN_PINS, admin });
const byId = (res, id) => res.checks.find((c) => c.id === id);
const noToken = (label, ...texts) => {
  for (const t of texts) assert.ok(!String(t).includes(TOKEN) && !String(t).includes(CLASSIC), `${label} contains the token`);
};

test("token shapes: only a fine-grained token is usable", () => {
  assert.equal(A.tokenShape(TOKEN), "fine-grained");
  assert.equal(A.tokenShape(CLASSIC), "classic");
  assert.equal(A.tokenShape(`gho_${"a".repeat(36)}`), "classic");
  for (const bad of ["x", "github_pat_short", `github_pat_${"a".repeat(30)}\nX: y`, `Bearer ${TOKEN}`, `${TOKEN} `]) assert.equal(A.tokenShape(bad), "invalid", JSON.stringify(bad));
  for (const none of ["", undefined, null, 5]) assert.equal(A.tokenShape(none), "absent");
  assert.equal(A.makeAdminReader({ token: "" }), null);
});

test("allowlist: GET of five endpoint shapes for managed repositories only", () => {
  const m = [PRODUCT];
  for (const p of [`repos/${PRODUCT}`, `repos/${PRODUCT}/rulesets/12`, `repos/${PRODUCT}/actions/permissions/workflow`, `repos/${PRODUCT}/vulnerability-alerts`, `repos/${PRODUCT}/automated-security-fixes`]) {
    assert.ok(A.allowedAdminRequest("GET", p, m), p);
    for (const method of ["POST", "PUT", "PATCH", "DELETE", "HEAD", "get"]) assert.ok(!A.allowedAdminRequest(method, p, m), `${method} ${p}`);
  }
  for (const p of [
    `repos/${HARNESS}`, `repos/${PRODUCT}/rulesets`, `repos/${PRODUCT}/rulesets/0`, `repos/${PRODUCT}/rulesets/1/history`, `repos/${PRODUCT}/actions/secrets`,
    `repos/${PRODUCT}/contents/README.md`, `repos/${PRODUCT}?x=1`, `repos/${PRODUCT}/vulnerability-alerts?a`, `repos/${PRODUCT}#x`, "user", "user/repos", "orgs/example-org",
    `/repos/${PRODUCT}`, `https://api.github.com/repos/${PRODUCT}`, "repos/example-org/../example-repo", "repos/example-org/%2e%2e", `repos/${PRODUCT}/`, `repos/${PRODUCT.toUpperCase()}`, "", 5,
  ]) assert.ok(!A.allowedAdminRequest("GET", p, m), String(p));
  assert.ok(!A.allowedAdminRequest("GET", `repos/${PRODUCT}`, "example-org/example-repo"));
});

test("the reader refuses anything off the allowlist without sending, and sends only GET to api.github.com", async () => {
  const f = fakeFetch(goodApi());
  const r = reader(f);
  for (const [method, path] of [["POST", `repos/${PRODUCT}`], ["DELETE", `repos/${PRODUCT}/rulesets/1`], ["GET", "user"], ["GET", `repos/${HARNESS}`], ["GET", `repos/${PRODUCT}/hooks`]]) {
    const res = await r.request(method, path);
    assert.equal(res.kind, "refused", `${method} ${path}`);
    noToken("refusal", JSON.stringify(res));
  }
  assert.equal(f.calls.length, 0);
  const res = await r.read(`repos/${PRODUCT}/actions/permissions/workflow`);
  assert.equal(res.ok, true);
  assert.deepEqual(f.calls, [{ url: `https://api.github.com/repos/${PRODUCT}/actions/permissions/workflow`, method: "GET", auth: `Bearer ${TOKEN}`, redirect: "manual" }]);
  noToken("answer", JSON.stringify(res));
  assert.equal(r.state().expiresAt, "2027-12-01T10:00:00.000Z");
});

test("a classic token, OAuth scopes, or TLS verification off: the token is never used", async () => {
  const f = fakeFetch(goodApi());
  const classic = reader(f, { token: CLASSIC });
  assert.equal((await classic.read(`repos/${PRODUCT}`)).kind, "disabled");
  const invalid = reader(f, { token: "not-a-token-at-all" });
  assert.equal((await invalid.read(`repos/${PRODUCT}`)).kind, "disabled");
  const insecure = reader(f, { env: { NODE_TLS_REJECT_UNAUTHORIZED: "0" } });
  assert.equal((await insecure.read(`repos/${PRODUCT}`)).kind, "disabled");
  assert.equal(f.calls.length, 0);
  assert.equal(A.tokenHealth(A.slimToken(classic.state())).status, "fail");
  assert.equal(A.tokenHealth(A.slimToken(invalid.state())).status, "warn");
  assert.equal(A.tokenHealth(A.slimToken(insecure.state())).status, "fail");

  // A classic-looking answer (scopes reported) stops all further use, and its data is discarded.
  const scoped = fakeFetch(goodApi(), { extraHeaders: { "x-oauth-scopes": "repo, workflow" } });
  const s = reader(scoped);
  const first = await s.read(`repos/${PRODUCT}`);
  assert.equal(first.kind, "disabled");
  assert.equal(first.data, null);
  assert.equal((await s.read(`repos/${PRODUCT}/vulnerability-alerts`)).kind, "disabled");
  assert.equal(scoped.calls.length, 1);
  const h = A.tokenHealth(A.slimToken(s.state()));
  assert.equal(h.status, "fail");
  assert.match(h.title, /classic token, which can write/);
  // An empty scopes header is not a scope.
  const empty = reader(fakeFetch(goodApi(), { extraHeaders: { "x-oauth-scopes": "" } }));
  assert.equal((await empty.read(`repos/${PRODUCT}`)).ok, true);
});

test("token absent: exactly today's behaviour", async () => {
  const without = await check(hiddenRoutes(), null);
  for (const id of SIX) {
    assert.equal(byId(without, id).status, "manual", id);
    assert.ok(["admin-only", "admin-only-404"].includes(byId(without, id).reason), id);
  }
  assert.equal(byId(without, "admin-read-token"), undefined);
  const plain = await R.checkRepo(PRODUCT, { gh: fakeGh(hiddenRoutes()), rules, catalogue, harness: HARNESS, loadPins: CLEAN_PINS });
  // the stored verdicts carry the time of each check (carryInProgress); everything else is identical
  assert.deepEqual({ ...plain, carry: undefined }, { ...without, carry: undefined });
});

test("token works: all six become real checks that pass", async () => {
  const f = fakeFetch(goodApi());
  const res = await check(hiddenRoutes(), reader(f));
  for (const id of SIX) {
    const c = byId(res, id);
    assert.equal(c.status, "pass", id);
    assert.equal(c.via, "admin-token");
    assert.match(c.detail, /Read with the read-only GitHub token\./);
    assert.equal(c.reason, undefined);
  }
  assert.equal(byId(res, "admin-read-token"), undefined);
  assert.ok(f.calls.every((c) => c.method === "GET" && c.url.startsWith("https://api.github.com/repos/example-org/example-repo")));
  noToken("result", JSON.stringify(res));
});

test("token works: each of the six fails (or warns) on a bad value", async () => {
  const bad = goodApi(PRODUCT, {
    [`repos/${PRODUCT}`]: json(200, { id: REPO_ID, security_and_analysis: { secret_scanning: { status: "disabled" }, secret_scanning_push_protection: { status: "disabled" }, dependabot_security_updates: { status: "disabled" } } }),
    [`repos/${PRODUCT}/rulesets/1`]: json(200, { id: 1, name: "main rules", bypass_actors: [{ actor_type: "RepositoryRole", bypass_mode: "always" }] }),
    [`repos/${PRODUCT}/actions/permissions/workflow`]: json(200, { default_workflow_permissions: "write", can_approve_pull_request_reviews: true }),
    [`repos/${PRODUCT}/vulnerability-alerts`]: json(404, { message: "Vulnerability alerts are disabled." }),
    [`repos/${PRODUCT}/automated-security-fixes`]: json(200, { enabled: false, paused: false }),
  });
  const res = await check(hiddenRoutes(), reader(fakeFetch(bad)));
  for (const id of ["workflows-token-permissions", "secret-scanning", "push-protection", "dependabot-alerts", "dependabot-updates"]) assert.equal(byId(res, id).status, "fail", id);
  assert.match(byId(res, "workflows-token-permissions").detail, /can read and write; GitHub Actions may create and approve pull requests/);
  assert.equal(byId(res, "ruleset-bypass").status, "warn");
  assert.match(byId(res, "ruleset-bypass").detail, /RepositoryRole \(always\)/);
  // a failing value keeps the catalogue's fix steps (only an admin can change it)
  assert.ok(byId(res, "secret-scanning").fix.steps.length > 0);
  assert.equal(res.status, "fail");

  // Dependabot security updates from the endpoint when the repository answer leaves them out
  const noKey = (fixes) => goodApi(PRODUCT, {
    [`repos/${PRODUCT}`]: json(200, { id: REPO_ID, security_and_analysis: { secret_scanning: { status: "enabled" }, secret_scanning_push_protection: { status: "enabled" } } }),
    [`repos/${PRODUCT}/automated-security-fixes`]: fixes,
  });
  const st = async (fixes) => byId(await check(hiddenRoutes(), reader(fakeFetch(noKey(fixes)))), "dependabot-updates");
  assert.equal((await st(json(200, { enabled: true, paused: false }))).status, "pass");
  assert.equal((await st(json(200, { enabled: true, paused: true }))).status, "warn");
  assert.equal((await st(json(200, { enabled: false }))).status, "fail");
  const odd = await st(json(200, {}));
  assert.equal(odd.status, "manual");
  assert.equal((await st(json(404, {}))).status, "manual");
  // enabled in the settings but paused per the endpoint: paused warns
  const paused = await check(hiddenRoutes(), reader(fakeFetch(goodApi(PRODUCT, { [`repos/${PRODUCT}/automated-security-fixes`]: json(200, { enabled: true, paused: true }) }))));
  assert.equal(byId(paused, "dependabot-updates").status, "warn");
});

test("a read the token is refused falls back to the hand confirmation with one row; never a false pass", async () => {
  const cases = [
    { name: "401 everywhere", status: 401, kind: "warn", reason: /GitHub rejected the token/ },
    { name: "403 everywhere", status: 403, kind: "warn", reason: /HTTP 403: the token lacks the Administration read permission/ },
    { name: "404 everywhere", status: 404, kind: "warn", reason: /GitHub answered 404/ },
    { name: "500 everywhere", status: 500, kind: "warn", reason: /GitHub answered HTTP 500/ },
  ];
  for (const c of cases) {
    const routes = Object.fromEntries(Object.keys(goodApi()).map((k) => [k, json(c.status, { message: "nope" })]));
    const f = fakeFetch(routes);
    const res = await check(hiddenRoutes(), reader(f));
    for (const id of SIX) {
      assert.equal(byId(res, id).status, "manual", `${c.name} ${id}`);
      assert.equal(byId(res, id).confirmable, true, `${c.name} ${id}`);
    }
    const note = byId(res, "admin-read-token");
    assert.equal(note.status, c.kind, c.name);
    assert.match(note.detail, /^The read-only GitHub token could not read /);
    assert.match(note.detail, c.reason, c.name);
    assert.match(note.detail, /Fix the token or confirm by hand/);
    assert.equal(note.title, "Read-only GitHub token");
    assert.deepEqual(note.fix.links, [{ label: "Fine-grained tokens on GitHub", url: "https://github.com/settings/personal-access-tokens" }]);
    assert.equal(res.checks.filter((x) => x.id === "admin-read-token").length, 1);
    noToken(c.name, JSON.stringify(res));
    if (c.status === 401) assert.deepEqual(f.calls.map((x) => x.url), [`https://api.github.com/repos/${PRODUCT}`], "after the 401 probe nothing else is sent");
    if (c.status === 500) assert.ok(f.calls.length > 1, "a non-401 probe failure still lets the other reads run");
  }
});

test("refused per endpoint: only that check falls back", async () => {
  const paths = {
    "workflows-token-permissions": `repos/${PRODUCT}/actions/permissions/workflow`,
    "ruleset-bypass": `repos/${PRODUCT}/rulesets/1`,
    "dependabot-updates": `repos/${PRODUCT}/automated-security-fixes`,
  };
  for (const [id, path] of Object.entries(paths)) {
    // dependabot-updates reads the endpoint only when the repository answer has no value for it
    const base = id === "dependabot-updates"
      ? goodApi(PRODUCT, { [`repos/${PRODUCT}`]: json(200, { id: REPO_ID, security_and_analysis: { secret_scanning: { status: "enabled" }, secret_scanning_push_protection: { status: "enabled" } } }) })
      : goodApi();
    const res = await check(hiddenRoutes(), reader(fakeFetch({ ...base, [path]: json(403, { message: "Resource not accessible by personal access token" }) })));
    for (const other of SIX) assert.equal(byId(res, other).status, other === id ? "manual" : "pass", `${id}: ${other}`);
    assert.match(byId(res, "admin-read-token").detail, new RegExp(`could not read ${id === "ruleset-bypass" ? "the ruleset bypass list" : id === "dependabot-updates" ? "Dependabot security updates" : "the workflow token settings"}: GitHub refused it`));
  }
  // The repository answer refused: secret scanning and push protection fall back.
  const repo403 = await check(hiddenRoutes(), reader(fakeFetch(goodApi(PRODUCT, { [`repos/${PRODUCT}`]: json(403, {}) }))));
  for (const id of ["secret-scanning", "push-protection"]) assert.equal(byId(repo403, id).status, "manual", id);
  assert.equal(byId(repo403, "dependabot-updates").status, "pass"); // from the endpoint
  assert.equal(byId(repo403, "dependabot-alerts").status, "pass");
  assert.match(byId(repo403, "admin-read-token").detail, /secret scanning, push protection: GitHub refused it/);
});

test("values GitHub leaves out stay manual with an info row; 404 alerts count as off only with proof", async () => {
  // security_and_analysis missing, bypass_actors missing: soft (info), never pass
  const soft = goodApi(PRODUCT, {
    [`repos/${PRODUCT}`]: json(200, { id: REPO_ID }),
    [`repos/${PRODUCT}/rulesets/1`]: json(200, { id: 1, name: "main rules" }),
  });
  const res = await check(hiddenRoutes(), reader(fakeFetch(soft)));
  for (const id of ["secret-scanning", "push-protection", "ruleset-bypass"]) assert.equal(byId(res, id).status, "manual", id);
  assert.equal(byId(res, "workflows-token-permissions").status, "pass");
  assert.equal(byId(res, "admin-read-token").status, "info");
  assert.match(byId(res, "admin-read-token").detail, /GitHub did not show the token the bypass list/);
  assert.match(byId(res, "admin-read-token").detail, /did not include the security settings/);

  // vulnerability-alerts 404 while the token proved nothing (workflow settings refused, no security settings): not "off"
  const unproven = goodApi(PRODUCT, {
    [`repos/${PRODUCT}`]: json(200, { id: REPO_ID }),
    [`repos/${PRODUCT}/actions/permissions/workflow`]: json(403, {}),
    [`repos/${PRODUCT}/vulnerability-alerts`]: json(404, {}),
  });
  const u = await check(hiddenRoutes(), reader(fakeFetch(unproven)));
  assert.equal(byId(u, "dependabot-alerts").status, "manual");
  assert.match(byId(u, "admin-read-token").detail, /not treated as off/);

  // An answer about another repository (id mismatch) or another ruleset is not used.
  const other = goodApi(PRODUCT, { [`repos/${PRODUCT}`]: json(200, { id: 1, security_and_analysis: { secret_scanning: { status: "enabled" } } }), [`repos/${PRODUCT}/rulesets/1`]: json(200, { id: 2, bypass_actors: [] }) });
  const o = await check(hiddenRoutes(), reader(fakeFetch(other)));
  assert.equal(byId(o, "secret-scanning").status, "manual");
  assert.equal(byId(o, "ruleset-bypass").status, "manual");
  // incomplete workflow answer: manual, info
  const partial = await check(hiddenRoutes(), reader(fakeFetch(goodApi(PRODUCT, { [`repos/${PRODUCT}/actions/permissions/workflow`]: json(200, { default_workflow_permissions: "read" }) }))));
  assert.equal(byId(partial, "workflows-token-permissions").status, "manual");
  assert.equal(byId(partial, "admin-read-token").status, "info");
});

test("redirects, oversized answers, timeouts and network errors never pass and never leak", async () => {
  const kinds = [
    ["redirect", { status: 301, body: null, headers: { location: "https://evil.example/" } }, /redirect/],
    ["toolarge", json(200, { x: "y".repeat(1024 * 1024 + 10) }), /larger than allowed/],
    ["notjson", { status: 200, body: "<html>", headers: {} }, /the answer was not JSON/],
    ["ratelimit", json(403, {}, { "x-ratelimit-remaining": "0" }), /rate limit/],
  ];
  for (const [name, answer, reason] of kinds) {
    const routes = Object.fromEntries(Object.keys(goodApi()).map((k) => [k, answer]));
    const res = await check(hiddenRoutes(), reader(fakeFetch(routes)));
    for (const id of SIX) assert.equal(byId(res, id).status, "manual", `${name} ${id}`);
    assert.match(byId(res, "admin-read-token").detail, reason, name);
  }
  const boom = async () => { throw new Error(`connect failed with ${TOKEN}`); };
  const slow = async () => { const e = new Error("t"); e.name = "TimeoutError"; throw e; };
  for (const [name, f, reason] of [["error", boom, /GitHub could not be reached/], ["timeout", slow, /did not answer in time/]]) {
    const res = await check(hiddenRoutes(), reader(f));
    for (const id of SIX) assert.equal(byId(res, id).status, "manual", `${name} ${id}`);
    assert.match(byId(res, "admin-read-token").detail, reason);
    noToken(name, JSON.stringify(res));
  }
});

test("existing hand confirmations stay valid but are not needed while the token reads the setting", async () => {
  // Only manual items are ever confirmed (lib/confirmations.js); a token reading replaces the item, so the
  // record does nothing and the result is the API's. Simulate by checking the input the confirmation needs.
  const res = await check(hiddenRoutes(), reader(fakeFetch(goodApi())));
  for (const id of SIX) assert.equal(byId(res, id).confirmation, undefined);
  const fallback = await check(hiddenRoutes(), reader(fakeFetch({})));
  for (const id of SIX) assert.equal(byId(fallback, id).confirmable, true, id);
});

test("the token is used only for managed repositories", async () => {
  const f = fakeFetch(goodApi(HARNESS));
  const res = await check(hiddenRoutes(HARNESS), reader(f, { managed: [PRODUCT] }), HARNESS);
  assert.equal(f.calls.length, 0);
  for (const id of SIX) assert.equal(byId(res, id).status, "manual", id);
  assert.match(byId(res, "admin-read-token").detail, /not on the token's allowlist/);
});

test("expiry header, token health and doctor-token line", () => {
  assert.equal(A.parseExpiry("2027-01-31 10:00:00 UTC"), "2027-01-31T10:00:00.000Z");
  assert.equal(A.parseExpiry("2027-01-31 10:00:00 -0800"), "2027-01-31T18:00:00.000Z");
  assert.equal(A.parseExpiry("2027-01-31 10:00 +01:00"), "2027-01-31T09:00:00.000Z");
  for (const bad of ["", "soon", "2027-13-45 99:99:99 UTC", null]) assert.equal(A.parseExpiry(bad), "");
  const now = Date.parse("2027-01-01T00:00:00Z");
  const base = { present: true, shape: "fine-grained", used: true, ok: 5, refused: 0 };
  const h = (s) => A.tokenHealth(A.slimToken({ ...base, ...s }), now);
  assert.equal(h({ expiresAt: "2027-06-01T00:00:00Z" }).status, "pass");
  assert.match(h({ expiresAt: "2027-06-01T00:00:00Z" }).title, /expires 2027-06-01/);
  assert.match(h({}).title, /GitHub reported no expiry/);
  assert.equal(h({ expiresAt: "2027-01-10T00:00:00Z" }).status, "warn");
  assert.match(h({ expiresAt: "2027-01-10T00:00:00Z" }).title, /expires soon \(in 9 days/);
  assert.match(h({ expiresAt: "2026-12-01T00:00:00Z" }).title, /expired on 2026-12-01/);
  assert.equal(h({ rejected: true }).status, "warn");
  assert.equal(h({ ok: 0, refused: 3 }).status, "warn");
  assert.match(h({ refused: 2 }).title, /2 reads refused/);
  assert.equal(h({ used: false, ok: 0 }).status, "info");
  assert.equal(A.tokenHealth(undefined).status, "info");
  for (const s of [h({}), h({ shape: "classic" })]) assert.match(s.detail, /cannot prove it has no write access/);
  assert.equal(A.slimToken({ present: false }), undefined);
  assert.equal(A.slimToken({ present: true, shape: "weird", expiresAt: "nope" }).shape, "invalid");
});

test("main: token from stdin, used for managed repositories, never in output, cache or errors", async () => {
  const dir = mkdtempSync(join(tmpdir(), "studio-admin-read-"));
  const cache = join(dir, "repo-health.json");
  const env = { STUDIO_REPOS: PRODUCT, STUDIO_REPO_CACHE: cache, STUDIO_HARNESS_REPO: HARNESS };
  const outs = [];
  const errs = [];
  const f = fakeFetch(goodApi());
  const code = await R.main(["check", "--json", "--admin-token-stdin"], env, {
    gh: fakeGh(hiddenRoutes()), out: (s) => outs.push(s), err: (s) => errs.push(s), loadPins: CLEAN_PINS,
    readToken: async () => TOKEN, fetchImpl: f, now: () => Date.parse("2027-01-01T00:00:00Z"),
  });
  assert.equal(code, 0);
  const report = JSON.parse(outs.join(""));
  for (const id of SIX) assert.equal(report.repos[0].checks.find((c) => c.id === id).status, "pass", id);
  assert.equal(report.adminToken.shape, "fine-grained");
  assert.equal(report.adminToken.expiresAt, "2027-12-01T10:00:00.000Z");
  const cached = readFileSync(cache, "utf8");
  noToken("output/cache/errors", outs.join(""), errs.join(""), cached);
  assert.deepEqual(JSON.parse(cached).adminToken, report.adminToken);
  assert.ok(f.calls.length > 0);

  // doctor-token reads the cache only
  const line = [];
  await R.main(["doctor-token"], env, { out: (s) => line.push(s), now: () => Date.parse("2027-01-01T03:00:00Z") });
  const [status, title, detail] = line.join("").trimEnd().split("\t");
  assert.equal(status, "pass");
  assert.match(title, /github-admin-read reads the admin-only settings \(expires 2027-12-01\) \(checked 3h ago\)/);
  assert.match(detail, /Read-only/);
  noToken("doctor-token", line.join(""));

  // a tampered cache entry is coerced, never trusted as is
  writeFileSync(cache, JSON.stringify({ at: "2027-01-01T00:00:00Z", repos: [], adminToken: { shape: "fine-grained", used: true, ok: "lots", rejected: "yes", expiresAt: "x", token: TOKEN } }));
  assert.deepEqual(R.readCache(cache).adminToken, { shape: "fine-grained", used: true, rejected: false, scopes: false, insecure: false, ok: 0, refused: 0 });

  // single repository given on the command line that is not managed: the token is not used for it
  const f2 = fakeFetch(goodApi(HARNESS));
  const o2 = [];
  await R.main(["check", "--json", "--admin-token-stdin", HARNESS], env, { gh: fakeGh(hiddenRoutes(HARNESS)), out: (s) => o2.push(s), err: () => {}, loadPins: CLEAN_PINS, readToken: async () => TOKEN, fetchImpl: f2 });
  assert.equal(f2.calls.length, 0);
  noToken("unmanaged", o2.join(""));

  // no token on stdin: as before, no adminToken in the report
  const o3 = [];
  await R.main(["check", "--json", "--admin-token-stdin"], { ...env, STUDIO_REPO_CACHE: "" }, { gh: fakeGh(hiddenRoutes()), out: (s) => o3.push(s), err: () => {}, loadPins: CLEAN_PINS, readToken: async () => "" });
  const r3 = JSON.parse(o3.join(""));
  assert.equal(r3.adminToken, undefined);
  for (const id of SIX) assert.equal(r3.repos[0].checks.find((c) => c.id === id).status, "manual", id);
});

test("readTokenStream: trimmed value; empty on a terminal, too long, an error or no end", async () => {
  const feed = (chunks, end = true) => {
    const s = new PassThrough();
    setImmediate(() => { for (const c of chunks) s.write(c); if (end) s.end(); });
    return s;
  };
  assert.equal(await A.readTokenStream(feed([`${TOKEN}\n`])), TOKEN);
  assert.equal(await A.readTokenStream(feed([])), "");
  assert.equal(await A.readTokenStream(feed(["x".repeat(A.MAX_TOKEN_BYTES + 1)])), "");
  assert.equal(await A.readTokenStream(feed(["abc"], false), { timeoutMs: 20 }), "");
  assert.equal(await A.readTokenStream({ isTTY: true }), "");
  assert.equal(await A.readTokenStream(null), "");
  const broken = new PassThrough();
  setImmediate(() => broken.destroy(new Error("x")));
  assert.equal(await A.readTokenStream(broken), "");
});

test("the allowlist's repository rule agrees with isValidRepo", () => {
  for (const name of ["a/b", "Org-1/repo_name.x", "a/.hidden", "a/-x", "-a/b", "a_b/c", "a/..", "x".repeat(40) + "/r"]) {
    assert.equal(A.allowedAdminRequest("GET", `repos/${name}`, [name]), R.isValidRepo(name), name);
  }
});

test("review round: alerts pass only on 204, empty bypass lists need current_user_can_bypass never, used counts failures", async () => {
  // a 200 from vulnerability-alerts is not the documented "enabled" answer
  const a200 = await check(hiddenRoutes(), reader(fakeFetch(goodApi(PRODUCT, { [`repos/${PRODUCT}/vulnerability-alerts`]: json(200, {}) }))));
  assert.equal(byId(a200, "dependabot-alerts").status, "manual");
  assert.match(byId(a200, "admin-read-token").detail, /HTTP 200 instead of 204/);
  assert.equal(byId(a200, "admin-read-token").status, "info");

  // empty bypass list: without the marker, or with a marker that contradicts it, never a pass
  for (const marker of [undefined, "always", "pull_requests_only", null]) {
    const body = { id: 1, name: "main rules", bypass_actors: [] };
    if (marker !== undefined) body.current_user_can_bypass = marker;
    const res = await check(hiddenRoutes(), reader(fakeFetch(goodApi(PRODUCT, { [`repos/${PRODUCT}/rulesets/1`]: json(200, body) }))));
    assert.equal(byId(res, "ruleset-bypass").status, "manual", String(marker));
    assert.match(byId(res, "admin-read-token").detail, /empty list is not trusted/);
  }
  // two rulesets: both must say never
  const two = hiddenRoutes(PRODUCT, {
    [`repos/${PRODUCT}/rules/branches/main`]: ok([{ ruleset_id: 1, type: "deletion" }, { ruleset_id: 2, type: "non_fast_forward" }]),
    [`repos/${PRODUCT}/rulesets/2`]: ok({ id: 2, name: "more", enforcement: "active" }),
  });
  const mixed = await check(two, reader(fakeFetch(goodApi(PRODUCT, { [`repos/${PRODUCT}/rulesets/2`]: json(200, { id: 2, bypass_actors: [] }) }))));
  assert.equal(byId(mixed, "ruleset-bypass").status, "manual");
  const both = await check(two, reader(fakeFetch(goodApi(PRODUCT, { [`repos/${PRODUCT}/rulesets/2`]: json(200, { id: 2, bypass_actors: [], current_user_can_bypass: "never" }) }))));
  assert.equal(byId(both, "ruleset-bypass").status, "pass");
  // a non-empty list is a warning whatever the marker says
  const listed = await check(hiddenRoutes(), reader(fakeFetch(goodApi(PRODUCT, { [`repos/${PRODUCT}/rulesets/1`]: json(200, { id: 1, bypass_actors: [{ actor_type: "Team", bypass_mode: "always" }] }) }))));
  assert.equal(byId(listed, "ruleset-bypass").status, "warn");

  // every request fails at the network: the token was used and read nothing
  const r = reader(async () => { throw new Error("down"); });
  await check(hiddenRoutes(), r);
  const st = r.state();
  assert.equal(st.used, true);
  assert.equal(st.ok, 0);
  assert.match(A.tokenHealth(A.slimToken(st)).title, /could not read any setting/);
});
