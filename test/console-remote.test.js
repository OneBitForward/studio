// Studio Console over Tailscale, end to end through loopback: requests with the stored ts.net Host, as Serve
// would forward them (Tailscale-User-Login, X-Forwarded-For), against a real question store and confirmation
// records in a temporary state folder. The identity on every request, the separate __Host- session (minted
// on a top-level page load), the own-Host Origin rule, what the ts.net address never offers (key, ticket, identify),
// the audit provenance, the Settings row, and what stays as it was on 127.0.0.1.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer, REMOTE_COOKIE } from "../dashboard/server.js";
import { createStudioCommand } from "../dashboard/studio-command.js";
import { ask, directorConfirmed, findQuestion, paths, readLines } from "../lib/director.js";
import { removeRemote, writeRemote } from "../lib/console-remote.js";
import { makeTicket } from "../dashboard/console-session.js";
import { remoteSessionPage } from "../dashboard/pages.js";
import { checkAll } from "../lib/repos.js";
import { confirmRepoCheck, confirmRepoChecks } from "../lib/confirm-cli.js";
import * as C from "../lib/confirmations.js";
import { rules, catalogue, fakeGh, healthyRoutes, ok, PRODUCT, HARNESS } from "./repo-fixtures.js";
import { LOGIN, NAME, PHONE, SERVER, TABLET, peer, status } from "./console-remote-fixtures.js";

// reEscape S: S as a literal inside a regular expression.
const reEscape = (s) => s.replace(/[\\^$.*+?()[\]{}|/-]/g, "\\$&");

const UNLINKED = createStudioCommand({ cwd: new URL("..", import.meta.url).pathname.replace(/\/$/, ""), env: { PATH: "" }, standardDirs: [] });
const T0 = Date.parse("2026-12-29T10:00:00.000Z");
const ORIGIN = `https://${NAME}`;

let dir, stateDir, server, port, localCookie, remoteCookie, csrf;
let liveJson = null; // what the fake `tailscale status --json` answers (null: unreadable)
const info = (over = {}) => ok({ id: 4242, owner: { id: 77 }, default_branch: "main", visibility: "public", private: false, security_and_analysis: null, delete_branch_on_merge: true, ...over });

function writeStub() {
  const stub = join(dir, "studio");
  writeFileSync(stub, `#!/usr/bin/env node
const fs = require("node:fs");
const here = ${JSON.stringify(dir)};
const a = process.argv.slice(2);
fs.appendFileSync(here + "/calls.log", JSON.stringify(a) + "\\n");
if (a[0] === "questions") { process.stdout.write("[]"); process.exit(0); }
if (a[0] === "repo" && a[1] === "check") { process.stdout.write(fs.existsSync(here + "/report.json") ? fs.readFileSync(here + "/report.json", "utf8") : "x"); process.exit(0); }
if (a[0] === "config" && a[1] === "list") {
  process.stdout.write(JSON.stringify([{ key: "STUDIO_REPOS", kind: "text", value: ${JSON.stringify(PRODUCT)}, default: "", description: "Repos", cliOnly: true }, { key: "STUDIO_CHANNEL", kind: "enum", value: "none", default: "telegram", description: "Channel", cliOnly: true }]));
  process.exit(0);
}
process.exit(0);
`);
  chmodSync(stub, 0o755);
  return stub;
}

// request PATH {headers}: a request as the Console's loopback port receives it.
function request(path, { method = "GET", headers = {}, body } = {}) {
  return new Promise((done, fail) => {
    const all = { ...headers };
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
// remote: what Serve forwards from the phone (its login and address), with the remote session cookie.
const remote = (path, { headers = {}, ...o } = {}) =>
  request(path, { ...o, headers: { Host: NAME, "Tailscale-User-Login": LOGIN, "X-Forwarded-For": PHONE.ips[0], "Sec-Fetch-Site": "same-origin", Cookie: remoteCookie, ...headers } });
const local = (path, { headers = {}, ...o } = {}) => request(path, { ...o, headers: { Host: `127.0.0.1:${port}`, Cookie: localCookie, ...headers } });
const form = (fields) => new URLSearchParams(Object.entries({ csrf, ...fields }).flatMap(([k, v]) => (Array.isArray(v) ? v.map((x) => [k, x]) : [[k, v]]))).toString();
function remotePost(path, fields, headers = {}) {
  const body = form(fields);
  return remote(path, { method: "POST", body, headers: { "Content-Type": "application/x-www-form-urlencoded", "Content-Length": Buffer.byteLength(body), Origin: ORIGIN, ...headers } });
}
function localPost(path, fields, headers = {}) {
  const body = form(fields);
  return local(path, { method: "POST", body, headers: { "Content-Type": "application/x-www-form-urlencoded", "Content-Length": Buffer.byteLength(body), Origin: `http://127.0.0.1:${port}`, "Sec-Fetch-Site": "same-origin", ...headers } });
}
const store = (devices = [PHONE, TABLET], over = {}) => writeRemote(stateDir, { v: 1, name: NAME, login: LOGIN, port, devices, at: new Date(T0).toISOString(), ...over });
const askOne = (q) => ask(stateDir, { project: "reminders", action: "question", ...q }, new Date(T0)).question.ref;
// NAV: what a browser sends with a typed or bookmarked page load.
const NAV = { "Sec-Fetch-Site": "none", "Sec-Fetch-Mode": "navigate", "Sec-Fetch-Dest": "document" };
const cookieOf = (r) => (r.headers["set-cookie"] ?? [])[0] ?? "";

before(async () => {
  dir = mkdtempSync(join(tmpdir(), "studio-console-remote-"));
  chmodSync(dir, 0o700);
  stateDir = join(dir, "state");
  mkdirSync(join(stateDir, "director"), { recursive: true, mode: 0o700 });
  chmodSync(stateDir, 0o700);
  server = createServer({
    studioCommand: UNLINKED, studioBin: writeStub(), codexHome: join(dir, "no-codex"), harnessStatus: async () => HARNESS, stateDir, now: () => T0,
    remoteCacheMs: 0, liveStatus: async () => liveJson,
    repoConfirm: (args) => confirmRepoCheck({ ...args, gh: fakeGh(healthyRoutes(PRODUCT, "product", { [`repos/${PRODUCT}`]: info() })), rules, catalogue, harness: HARNESS }),
    repoConfirmMany: (args) => confirmRepoChecks({ ...args, gh: fakeGh(healthyRoutes(PRODUCT, "product", { [`repos/${PRODUCT}`]: info() })), rules, catalogue, harness: HARNESS }),
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  port = server.address().port;
  localCookie = cookieOf(await request(`/?k=${server.launchKey}`, { headers: { Host: `127.0.0.1:${port}` } })).split(";")[0];
  store();
  askOne({ summary: "Open at the start", options: ["yes", "no"] }); // so Needs you has a form with the token
  const first = await remote("/", { headers: { Cookie: undefined, ...NAV } });
  remoteCookie = cookieOf(first).split(";")[0];
  csrf = /name="csrf" value="([0-9a-f]+)"/.exec(first.body)[1];
});
after(() => {
  server.close();
  rmSync(dir, { recursive: true, force: true });
});

test("every ts.net request needs the Director's login and an allowlisted device's address, static files included", async () => {
  for (const path of ["/", "/settings", "/console.css", "/vendor/design-system/icons.svg"]) assert.equal((await remote(path)).status, 200, path);
  const refused = [
    [{ "Tailscale-User-Login": undefined }, "no identity header"],
    [{ "Tailscale-User-Login": "Director@example.com" }, "another login (case-sensitive)"],
    [{ "Tailscale-User-Login": "someone@example.org" }, "another user"],
    [{ "X-Forwarded-For": undefined }, "no source address"],
    [{ "X-Forwarded-For": SERVER.ips[0] }, "the Director's own device, but not on the list"],
    [{ "X-Forwarded-For": `${PHONE.ips[0]}, ${SERVER.ips[0]}` }, "a forged FIRST entry naming the phone"],
    [{ "X-Forwarded-For": "100.64.0.10:4444" }, "not an address"],
  ];
  for (const [headers, why] of refused) {
    for (const path of ["/", "/console.css", "/questions"]) {
      const r = await remote(path, { headers });
      assert.equal(r.status, 403, `${why} ${path}`);
      assert.ok(!r.headers["set-cookie"], "no session");
      if (path === "/") {
        assert.match(r.body, /This device may not use Studio Console/);
        assert.ok(!r.body.includes("someone@example.org") && !r.body.includes(SERVER.ips[0]), "nothing from the request on the page");
        assert.doesNotMatch(r.body, /name="csrf"/);
      }
    }
  }
  // The last entry decides: a client value in front of Serve's own is ignored.
  assert.equal((await remote("/", { headers: { "X-Forwarded-For": `203.0.113.7, ${PHONE.ips[0]}` } })).status, 200);
  // Both addresses of a listed device; Host with :443 and in capitals (as Serve may forward it).
  assert.equal((await remote("/", { headers: { "X-Forwarded-For": PHONE.ips[1] } })).status, 200);
  assert.equal((await remote("/", { headers: { Host: `${NAME}:443` } })).status, 200);
  assert.equal((await remote("/", { headers: { Host: NAME.toUpperCase() } })).status, 200);
  // X-Forwarded-Host and X-Forwarded-Proto are never trusted.
  assert.equal((await remote("/", { headers: { Host: `other.example-tailnet.ts.net`, "X-Forwarded-Host": NAME, "X-Forwarded-Proto": "https" } })).status, 421);
});

const COOKIE_RE = new RegExp(`^${REMOTE_COOKIE}=[0-9a-f]{64}; Secure; HttpOnly; SameSite=Strict; Path=/$`);
const HOP = (to) => new RegExp(`<meta http-equiv="refresh" content="0;url=${reEscape(to.replace(/&/g, "&amp;"))}">`);
const fresh = { Cookie: undefined };
// renewPhone: these tests start many phone sessions (at most 10 are kept per device); the later tests use a fresh one.
const renewPhone = async () => {
  remoteCookie = cookieOf(await remote("/", { headers: { ...fresh, ...NAV } })).split(";")[0];
};
// SERVED: the page itself (This machine and a repository page answer 502 while their check has no result here).
const SERVED = [200, 502];

test("the remote session starts on any top-level page load: typed or from this Console, served at once with the __Host- cookie", async () => {
  for (const site of ["none", "same-origin"]) {
    for (const path of ["/", "/settings", "/questions", "/health", "/health/machine?status=fail", `/health/repos/${PRODUCT}`, "/design-system", "/lifecycle", "/products", "/architecture?tour=1"]) {
      const r = await remote(path, { headers: { ...fresh, ...NAV, "Sec-Fetch-Site": site } });
      assert.ok(SERVED.includes(r.status), `${path} ${site}: ${r.status}`);
      assert.match(cookieOf(r), COOKIE_RE, "no Domain, Secure, HttpOnly, Strict");
      assert.doesNotMatch(r.body, /http-equiv="refresh"/, `${path}: the page itself, no hop`);
      assert.doesNotMatch(r.body, /needs a session/);
      // The new cookie is a working session.
      assert.equal((await remote("/settings", { headers: { Cookie: cookieOf(r).split(";")[0] } })).status, 200);
    }
  }
  // A valid session: no new cookie on the next request, even on a page load.
  await renewPhone();
  assert.ok(!(await remote("/")).headers["set-cookie"]);
  assert.ok(!(await remote("/settings", { headers: NAV })).headers["set-cookie"]);
});

test("sessions of 16 listed devices at their cap all stay valid while one device keeps starting new ones; dead sessions are dropped first", async () => {
  const devices = Array.from({ length: 16 }, (_, i) => ({ id: `nDEV${String(i).padStart(2, "0")}CNTRL`, name: `dev-${i}`, ips: [`100.64.1.${i + 1}`, `fd7a:115c:a1e0::1:${(i + 1).toString(16)}`] }));
  const later = new Date(T0 + 900_000).toISOString();
  store(devices, { at: later }); // a new `remote on`: every earlier session is dead and goes first
  const as = (d) => ({ "X-Forwarded-For": d.ips[0] });
  const kept = [];
  for (const d of devices) {
    for (let i = 0; i < 3; i++) kept.push([d, cookieOf(await remote("/", { headers: { ...fresh, ...NAV, ...as(d) } })).split(";")[0]]);
  }
  // 48 valid sessions; the first device keeps loading pages from links (cross-site, so never with its cookie).
  for (let i = 0; i < 30; i++) await remote("/settings", { headers: { ...fresh, ...NAV, ...as(devices[0]), "Sec-Fetch-Site": "cross-site" } });
  for (const [d, c] of kept.slice(3)) assert.equal((await remote("/settings", { headers: { ...as(d), Cookie: c } })).status, 200, `${d.name} stays signed in`);
  for (const [d, c] of kept.slice(0, 3)) assert.equal((await remote("/settings", { headers: { ...as(d), Cookie: c } })).status, 401, "the minting device's own oldest went");
  // A device removed from the list: its sessions are dropped at the next mint and never count again.
  store(devices.slice(1), { at: later });
  await remote("/", { headers: { ...fresh, ...NAV, ...as(devices[1]) } });
  store(devices, { at: later });
  assert.equal((await remote("/settings", { headers: { ...as(devices[0]), Cookie: kept[2][1] } })).status, 401);
  store();
  await renewPhone();
});

test("many page loads without the cookie on one device never sign another device out (at most 3 sessions a device)", async () => {
  const tablet = { "X-Forwarded-For": TABLET.ips[0] };
  const tabletCookie = cookieOf(await remote("/", { headers: { ...fresh, ...NAV, ...tablet } })).split(";")[0];
  const first = cookieOf(await remote("/", { headers: { ...fresh, ...NAV } })).split(";")[0];
  for (let i = 0; i < 60; i++) await remote("/settings", { headers: { ...fresh, ...NAV, "Sec-Fetch-Site": "cross-site" } });
  assert.equal((await remote("/settings", { headers: { ...tablet, Cookie: tabletCookie } })).status, 200, "the tablet stays signed in");
  assert.equal((await remote("/settings", { headers: { Cookie: first } })).status, 401, "the phone's oldest session went first");
  await renewPhone();
});

test("a cross-site or same-site page load (a link in another app or site, a reopened tab) starts the session on a hop page with no Console content", async () => {
  for (const site of ["cross-site", "same-site"]) {
    const cases = [
      ["/settings", "/settings"],
      ["/", "/"],
      ["/health/machine?status=fail&done=checked", "/health/machine?status=fail"],
      [`/health/repos/${PRODUCT}?status=confirmed&notice=throttled`, `/health/repos/${PRODUCT}?status=confirmed`],
      ["/health/machine?status=confirmed", "/health/machine"], // a repository-only filter
      ["/health/machine?status=%3Cscript%3E", "/health/machine"],
      ["/architecture?tour=1&x=2", "/architecture?tour=1"],
      ["/?done=answered", "/"], // a one-shot notice is never carried: no fake "answer recorded"
      ["/products/created?r=" + "a".repeat(32), "/"],
      // A product's research and documents keep the product (and document, repository) they show, validated.
      ["/products/research?name=pantry&done=x", "/products/research?name=pantry"],
      ["/products/research?name=%3Cb%3E", "/products"],
      ["/products/docs?name=pantry", "/products/docs?name=pantry"],
      ["/products/docs?name=pantry&doc=spec&repo=acme/platform&x=1", "/products/docs?name=pantry&doc=spec&repo=acme%2Fplatform"],
      ["/products/docs?name=pantry&doc=..%2Fx", "/products"],
      ["/products/docs?name=pantry&repo=-x/y", "/products"],
      ["/health/status", "/"], // JSON, not a page
      ["/no-such-page", "/"],
      ["//evil.example/x", "/"],
      ["/health/repos/someone/else", "/"], // not a managed repository
      ["/repos", "/"], // an old address
      ["/console.css/", "/"],
    ];
    for (const [path, to] of cases) {
      const r = await remote(path, { headers: { ...fresh, ...NAV, "Sec-Fetch-Site": site } });
      assert.equal(r.status, 200, `${path} ${site}`);
      assert.match(cookieOf(r), COOKIE_RE, `${path} ${site}`);
      assert.match(r.body, HOP(to), `${path} ${site} -> ${to}`);
      assert.doesNotMatch(r.body, /name="csrf"|console-menu|Needs you<\/h1>/, `${path}: no Console content next to the cookie`);
      assert.ok(!r.headers["speculation-rules"], "not a signed-in page");
      assert.ok(!r.headers.location, "no redirect: the Strict cookie would not come back along it");
      // The browser follows the hop from this origin's own page: same-origin, with the cookie.
      const next = await remote(to, { headers: { ...NAV, "Sec-Fetch-Site": "same-origin", Cookie: cookieOf(r).split(";")[0] } });
      assert.ok(SERVED.includes(next.status), `${to} after the hop: ${next.status}`);
      assert.ok(!next.headers["set-cookie"], "no second session");
    }
  }
  // Typed, from this Console or from a browser without fetch metadata: served at once only when the address is
  // exactly the rebuilt one; a dropped notice or key sends the hop instead.
  const HTML_ACCEPT = { "Sec-Fetch-Site": undefined, Accept: "text/html,*/*;q=0.8" };
  for (const [path, headers, to] of [
    ["/questions?done=checked", HTML_ACCEPT, "/questions"],
    ["/?done=answered", NAV, "/"],
    ["/?done=answered", { ...NAV, "Sec-Fetch-Site": "same-origin" }, "/"],
    ["/settings?x=1", NAV, "/settings"],
    ["/health/machine?status=fail&notice=throttled", HTML_ACCEPT, "/health/machine?status=fail"],
  ]) {
    const r = await remote(path, { headers: { ...fresh, ...headers } });
    assert.equal(r.status, 200, path);
    assert.match(cookieOf(r), COOKIE_RE, path);
    assert.match(r.body, HOP(to), `${path} -> ${to}`);
    const unstamped = (b) => b.replace(/ data-rendered-at="\d+"/, ""); // the render time differs by a millisecond or so
    assert.equal(unstamped(r.body), unstamped(remoteSessionPage(to)), `${path}: the hop page only, no page and no notice`);
  }
  // A typed address that is not a known page goes to the home page the same way.
  const typed = await remote("/no-such-page?x=1", { headers: { ...fresh, ...NAV } });
  assert.match(typed.body, HOP("/"));
  assert.match(cookieOf(typed), COOKIE_RE);
  await renewPhone();
});

test("the hop page only ever names a validated path on this origin", async () => {
  for (const bad of ["//evil.example", "https://evil.example/", "/\\evil.example", "/x?y=<b>", "javascript:alert(1)", "/a b", "/x#y", "", null, "/%2F%2Fevil", "/x?a=1;url=//evil", "/x?a=%2", "/x?a=%zz", "/x?a=1%3Burl=//evil"]) {
    assert.match(remoteSessionPage(bad), HOP("/"), String(bad));
  }
  assert.match(remoteSessionPage("/health/machine?status=fail"), HOP("/health/machine?status=fail"));
  assert.match(remoteSessionPage(`/health/repos/${PRODUCT}`), HOP(`/health/repos/${PRODUCT}`));
});

test("no session from a prefetch, a subresource, a POST or a static file; a browser without fetch metadata only on a page asked for as HTML", async () => {
  const HTML = "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8";
  const refused = [
    ["/", { ...NAV, "Sec-Purpose": "prefetch" }],
    ["/", { ...NAV, "Sec-Purpose": "prefetch;prerender" }],
    ["/settings", { ...NAV, Purpose: "prefetch" }],
    ["/design-system", { ...NAV, "Sec-Fetch-Site": "cross-site", "Sec-Purpose": "prefetch" }],
    ["/settings", { "Sec-Fetch-Site": "same-origin", "Sec-Fetch-Mode": "cors", "Sec-Fetch-Dest": "empty" }], // fetch()
    ["/health/status", { "Sec-Fetch-Site": "same-origin", "Sec-Fetch-Mode": "cors", "Sec-Fetch-Dest": "empty" }],
    ["/settings", { "Sec-Fetch-Site": "cross-site", "Sec-Fetch-Mode": "no-cors", "Sec-Fetch-Dest": "image" }],
    ["/", { "Sec-Fetch-Site": "cross-site", "Sec-Fetch-Mode": "navigate", "Sec-Fetch-Dest": "iframe" }],
    ["/", { "Sec-Fetch-Site": "cross-site", "Sec-Fetch-Mode": "navigate" }], // one of the two missing
    ["/", { "Sec-Fetch-Site": "none", "Sec-Fetch-Dest": "document" }],
    ["/", { "Sec-Fetch-Site": "none" }], // Site alone is not a navigation
    // No fetch metadata (an older browser): JSON, unknown addresses, no HTML Accept.
    ["/health/status", { "Sec-Fetch-Site": undefined, Accept: HTML }],
    ["/no-such-page", { "Sec-Fetch-Site": undefined, Accept: HTML }],
    ["/settings", { "Sec-Fetch-Site": undefined, Accept: "*/*" }],
    ["/settings", { "Sec-Fetch-Site": undefined, Accept: "image/avif,image/webp,*/*" }],
    ["/settings", { "Sec-Fetch-Site": undefined }],
    ["/settings", { "Sec-Fetch-Site": undefined, Accept: "application/xtext/html" }],
  ];
  for (const [path, headers] of refused) {
    const r = await remote(path, { headers: { ...fresh, ...headers } });
    assert.equal(r.status, 401, `${path} ${JSON.stringify(headers)}`);
    assert.ok(!r.headers["set-cookie"], `${path} ${JSON.stringify(headers)}: no session`);
    assert.match(r.body, /Open the Console&#39;s home page on this device/);
    assert.match(r.body, /href="\/">Open Needs you<\/a>/);
  }
  // Static files and the rules file are public to an identified device and never start a session.
  for (const path of ["/console.css", "/speculation-rules.json"]) {
    for (const headers of [NAV, { ...NAV, "Sec-Fetch-Site": "cross-site" }, { "Sec-Fetch-Site": undefined, Accept: HTML }]) {
      const r = await remote(path, { headers: { ...fresh, ...headers } });
      assert.equal(r.status, 200, path);
      assert.ok(!r.headers["set-cookie"], `${path}: no session`);
    }
  }
  // An older browser loading a page as HTML: served at once, with the session.
  for (const path of ["/", "/settings", `/health/repos/${PRODUCT}`]) {
    const r = await remote(path, { headers: { ...fresh, "Sec-Fetch-Site": undefined, Accept: HTML } });
    assert.ok(SERVED.includes(r.status), `${path}: ${r.status}`);
    assert.match(cookieOf(r), COOKIE_RE, path);
  }
  // A POST without a session is refused exactly as before (no session, no change), even as a navigation.
  const q = askOne({ summary: "No session POST", options: ["yes", "no"] });
  for (const headers of [{}, { "Sec-Fetch-Mode": "navigate", "Sec-Fetch-Dest": "document" }]) {
    const post = await remotePost("/questions/answer", { ref: q, answer: "yes" }, { ...fresh, ...headers });
    assert.equal(post.status, 401);
    assert.ok(!post.headers["set-cookie"]);
  }
  assert.equal(findQuestion(stateDir, q).status, "open");
  // The launch key and tickets stay refused on the ts.net address, even as a cross-site page load.
  const t = await remote(`/settings?k=${server.launchKey}`, { headers: { ...fresh, ...NAV, "Sec-Fetch-Site": "cross-site" } });
  assert.equal(t.status, 403);
  assert.ok(!t.headers["set-cookie"]);
  await renewPhone();
});

test("cookies never cross: a local session is refused on the ts.net Host and a remote one on 127.0.0.1", async () => {
  const localValue = localCookie.split("=")[1];
  const remoteValue = remoteCookie.split("=")[1];
  assert.equal((await remote("/settings", { headers: { Cookie: localCookie } })).status, 401);
  assert.equal((await remote("/settings", { headers: { Cookie: `${REMOTE_COOKIE}=${localValue}` } })).status, 401, "a local value under the remote name");
  assert.equal((await local("/settings", { headers: { Cookie: remoteCookie } })).status, 401);
  assert.equal((await local("/settings", { headers: { Cookie: `studio_session=${remoteValue}` } })).status, 401, "a remote value under the local name");
  assert.equal((await local("/settings")).status, 200);
  assert.equal((await remote("/settings")).status, 200);
  // Bound to the device it was minted for: the same cookie from the tablet (also listed) does not count.
  assert.equal((await remote("/settings", { headers: { "X-Forwarded-For": TABLET.ips[0] } })).status, 401);
});

test("every later request is checked again: a shorter list, another port, a broken file or remote off cut access at once", async () => {
  assert.equal((await remote("/settings")).status, 200);
  store([TABLET]);
  assert.equal((await remote("/settings")).status, 403, "the phone was removed from the list");
  store([PHONE, TABLET], { login: "other@example.com" });
  assert.equal((await remote("/settings")).status, 403, "another login stored");
  store([PHONE, TABLET], { port: port + 1 });
  assert.equal((await remote("/settings")).status, 421, "set up for another Console");
  writeFileSync(join(stateDir, "console", "remote.json"), "{}");
  assert.equal((await remote("/settings")).status, 421, "an unusable file is off");
  removeRemote(stateDir);
  for (const path of ["/", "/console.css", "/console/identify"]) assert.equal((await remote(path)).status, 421, `off: ${path}, the same as any unknown Host`);
  // On again (a new `remote on`, so a new stored time): every earlier remote session is over.
  const later = new Date(T0 + 60_000).toISOString();
  store([PHONE, TABLET], { at: later });
  for (const path of ["/settings", "/questions", "/health/status"]) assert.equal((await remote(path)).status, 401, `a session from before off: ${path}`);
  const fresh = await remote("/", { headers: { Cookie: undefined, ...NAV } });
  assert.equal(fresh.status, 200);
  const freshCookie = cookieOf(fresh).split(";")[0];
  assert.equal((await remote("/settings", { headers: { Cookie: freshCookie } })).status, 200, "a session minted after on");
  store([PHONE, TABLET], { at: new Date(T0 + 120_000).toISOString() });
  assert.equal((await remote("/settings", { headers: { Cookie: freshCookie } })).status, 401, "and that one ends with the next on");
  // The settings the other tests use. Sessions from an earlier `remote on` were dropped for good when the later
  // one minted (the stored time only moves forward in real use), so the phone starts a new one.
  store();
  assert.equal((await remote("/settings")).status, 401, "a dropped session is not revived");
  await renewPhone();
  assert.equal((await remote("/settings")).status, 200);
  assert.equal((await remote("/settings", { headers: { Host: "evil.example-tailnet.ts.net" } })).status, 421, "a sibling node's name");
});

test("the live check: a listed device that left the tailnet, or whose address now belongs to another node, is refused", async () => {
  liveJson = status();
  await server.remoteLive.refresh();
  assert.equal((await remote("/settings")).status, 200);
  liveJson = status({ peers: [peer(TABLET)] });
  await server.remoteLive.refresh();
  assert.equal((await remote("/settings")).status, 403, "the phone is gone");
  liveJson = status({ peers: [peer({ ...SERVER, ips: [PHONE.ips[0], "fd7a:115c:a1e0::f"] }), peer(TABLET)] });
  await server.remoteLive.refresh();
  assert.equal((await remote("/settings")).status, 403, "its address belongs to another node now");
  liveJson = null;
  await server.remoteLive.refresh();
  assert.equal((await remote("/settings")).status, 403, "an unreadable status keeps the last view");
  liveJson = status();
  await server.remoteLive.refresh();
  assert.equal((await remote("/settings")).status, 200);
  removeRemote(stateDir);
  assert.equal(await server.remoteLive.refresh(), null, "off: nothing is read");
  store();
  // A status reader that throws is ignored.
  liveJson = status();
});

test("POST on the ts.net Host needs Origin exactly https://<name>, Sec-Fetch-Site same-origin and the CSRF token", async () => {
  const ref = () => askOne({ summary: "Pick one", options: ["yes", "no"] });
  const refused = [
    [{ Origin: `http://${NAME}` }, "http origin"],
    [{ Origin: `${ORIGIN}:443` }, "not the exact origin"],
    [{ Origin: `https://evil.example-tailnet.ts.net` }, "a sibling node (same-site)"],
    [{ Origin: `http://127.0.0.1:${port}` }, "the local origin"],
    [{ Origin: undefined }, "no Origin"],
    [{ "Sec-Fetch-Site": undefined }, "no Sec-Fetch-Site (required remotely)"],
    [{ "Sec-Fetch-Site": "same-site" }, "same-site"],
    [{ "Sec-Fetch-Site": "cross-site" }, "cross-site"],
    [{ "Tailscale-User-Login": LOGIN, Cookie: undefined }, "the header never replaces the cookie"],
  ];
  for (const [headers, why] of refused) {
    const r = ref();
    const res = await remotePost("/questions/answer", { ref: r, answer: "yes", from: "home" }, headers);
    assert.ok([401, 403].includes(res.status), `${why}: ${res.status}`);
    assert.equal(findQuestion(stateDir, r).status, "open", why);
  }
  const r = ref();
  assert.equal((await remotePost("/questions/answer", { ref: r, answer: "yes", csrf: "0".repeat(64) })).status, 403, "wrong CSRF token");
  assert.equal((await remotePost("/settings", { key: "STUDIO_CHANNEL", value: "none" }, { Origin: `http://${NAME}` })).status, 403);
  assert.equal((await remotePost("/health/machine/recheck", {}, { "Sec-Fetch-Site": undefined })).status, 403);
  assert.equal((await remotePost("/repos/recheck", {}, { Origin: `http://${NAME}` })).status, 403, "an old address too");
  assert.equal((await remotePost("/products/lead/start", { name: "x" }, { Origin: `http://${NAME}` })).status, 403, "Product Lead actions too");
  const okRes = await remotePost("/questions/answer", { ref: r, answer: "yes", from: "home" });
  assert.equal(okRes.status, 303);
  assert.equal(okRes.headers.location, "/?done=answered");
});

test("a note with an answer from the phone: the note page, then the answer with its note and the device's provenance; refused origins record nothing", async () => {
  const r = askOne({ summary: "Spec for notes ready", options: ["approve", "changes"] });
  // Changes without a note: the second page asks what should change; nothing is recorded yet.
  const page = await remotePost("/questions/answer", { ref: r, answer: "changes", from: "home" });
  assert.equal(page.status, 200);
  assert.match(page.body, /<label class="ob-field__label" for="note-confirm">What should change\?<\/label>/);
  assert.match(page.body, /<input type="hidden" name="answer" value="changes"><input type="hidden" name="step" value="confirm"><input type="hidden" name="from" value="home">/);
  assert.equal(findQuestion(stateDir, r).status, "open");
  // Cross-origin with a note: refused, nothing recorded.
  assert.equal((await remotePost("/questions/answer", { ref: r, answer: "changes", note: "x", step: "confirm" }, { Origin: `http://${NAME}` })).status, 403);
  assert.equal(findQuestion(stateDir, r).status, "open");
  const done = await remotePost("/questions/answer", { ref: r, answer: "changes", note: "Bigger buttons <b>please</b>", step: "confirm", from: "home" });
  assert.equal(done.status, 303);
  const a = readLines(paths(stateDir).answers).find((x) => x.ref === r);
  assert.deepEqual([a.answer, a.note, a.confirm.method, a.by], ["changes", "Bigger buttons <b>please</b>", "console-remote", "console-remote"]);
});

test("the Director's Changes from the phone: the note page, a note is needed, then recorded with the device's provenance", async () => {
  const r = askOne({ summary: "Automate the export?", options: ["Build it", "Keep manual"] });
  const page = await remotePost("/questions/answer", { ref: r, answer: "changes", from: "home" });
  assert.equal(page.status, 200);
  assert.match(page.body, /What should change\?<\/label>\n<textarea[^>]*required/);
  assert.equal((await remotePost("/questions/answer", { ref: r, answer: "changes", step: "confirm", from: "home" })).status, 400);
  assert.equal((await remotePost("/questions/answer", { ref: r, answer: "changes", note: "x", step: "confirm" }, { "Sec-Fetch-Site": "cross-site" })).status, 403);
  assert.equal(findQuestion(stateDir, r).status, "open");
  assert.equal((await remotePost("/questions/answer", { ref: r, answer: "changes", note: "Neither: ask the vendor.", step: "confirm", from: "home" })).status, 303);
  const a = readLines(paths(stateDir).answers).find((x) => x.ref === r);
  assert.deepEqual([a.answer, a.note, a.confirm.method], ["changes", "Neither: ask the vendor.", "console-remote"]);
});

test("the ts.net Host refuses the launch key, tickets, /console/identify and the file: ticket exception", async () => {
  const ticket = makeTicket(server.launchKey, Date.now());
  for (const [path, headers] of [
    [`/?k=${server.launchKey}`, { "Sec-Fetch-Site": "none" }],
    [`/?t=${ticket}`, { "Sec-Fetch-Site": "cross-site", "Sec-Fetch-Mode": "navigate", "Sec-Fetch-Dest": "document" }],
    [`/settings?k=${server.launchKey}`, {}],
    ["/console/identify?nonce=" + "a".repeat(32), { "Sec-Fetch-Site": "none" }],
  ]) {
    const r = await remote(path, { headers: { Cookie: undefined, ...headers } });
    assert.equal(r.status, 403, path);
    assert.ok(!r.headers["set-cookie"], path);
  }
  // The ticket was not used up: it still works on 127.0.0.1.
  assert.equal((await request(`/?t=${ticket}`, { headers: { Host: `127.0.0.1:${port}`, "Sec-Fetch-Site": "none" } })).status, 303);
});

test("a local Host with any forwarding or Tailscale header came through a proxy: 421 on every path, cookie or not", async () => {
  const ticket = makeTicket(server.launchKey, Date.now());
  const targets = ["/", "/settings", "/console.css", "/vendor/design-system/icons.svg", "/speculation-rules.json", "/design-system", `/?k=${server.launchKey}`, `/?t=${ticket}`, "/console/identify?nonce=" + "a".repeat(32), "/no-such-page"];
  const proxied = [
    { "X-Forwarded-For": PHONE.ips[0] },
    { "x-forwarded-for": "127.0.0.1" },
    { "X-Forwarded-Host": NAME },
    { "X-Forwarded-Proto": "https" },
    { Forwarded: "for=100.64.0.10" },
    { "Tailscale-User-Login": LOGIN },
    { "Tailscale-User-Name": "Director" },
    { "Tailscale-Headers-Info": "x" },
  ];
  for (const host of [`127.0.0.1:${port}`, `localhost:${port}`]) {
    for (const headers of proxied) {
      for (const path of targets) {
        for (const cookie of [undefined, localCookie]) {
          const r = await local(path, { headers: { Host: host, Cookie: cookie, "Sec-Fetch-Site": "none", ...headers } });
          assert.equal(r.status, 421, `${host} ${path} ${JSON.stringify(headers)} cookie=${Boolean(cookie)}`);
          assert.match(r.body, /^Misdirected request/);
          assert.ok(!r.headers["set-cookie"], "no session");
          assert.ok(!r.headers["speculation-rules"], "no speculation rules");
          assert.ok(!r.body.includes(server.launchKey), "nothing local on the page");
        }
      }
    }
  }
  // A prefetch through a proxy is refused the same way, before the speculative guard or the rules file.
  for (const path of ["/speculation-rules.json", "/design-system", "/settings"]) {
    const r = await local(path, { headers: { "Sec-Purpose": "prefetch", "X-Forwarded-For": PHONE.ips[0] } });
    assert.equal(r.status, 421, path);
    assert.ok(!r.headers["speculation-rules"] && !r.headers["set-cookie"], path);
  }
  // A POST through a proxy changes nothing, even with the local cookie, Origin and token.
  const q = askOne({ summary: "Through a proxy", options: ["yes", "no"] });
  assert.equal((await localPost("/questions/answer", { ref: q, answer: "yes" }, { "X-Forwarded-For": PHONE.ips[0] })).status, 421);
  assert.equal(findQuestion(stateDir, q).status, "open");
  // The ticket was not used up, and the same requests without those headers work as before.
  assert.equal((await request(`/?t=${ticket}`, { headers: { Host: `127.0.0.1:${port}`, "Sec-Fetch-Site": "none" } })).status, 303);
  assert.equal((await local("/settings", { headers: { Cookie: undefined } })).status, 401);
  assert.equal((await local("/settings")).status, 200);
  assert.equal((await local("/console.css", { headers: { Cookie: undefined } })).status, 200);
  assert.equal((await localPost("/questions/answer", { ref: q, answer: "yes" })).status, 303);
  const a = readLines(paths(stateDir).answers).find((x) => x.ref === q);
  assert.deepEqual([a.by, a.confirm.method, a.confirm.device], ["console", "console", undefined]);
  // A remote Origin is not the local one.
  const r2 = askOne({ summary: "Local two", options: ["yes", "no"] });
  assert.equal((await localPost("/questions/answer", { ref: r2, answer: "yes" }, { Origin: ORIGIN })).status, 403);
});

test("instant navigation over the ts.net Host: identity first, rules header only when signed in, a prefetch never mints, renews or rotates a session", async () => {
  const SPEC = { "Sec-Purpose": "prefetch" };
  const RULES = "\"/speculation-rules.json\"";
  // Signed in remotely: every page names the rules; the rules file is served like the other static files.
  for (const path of ["/", "/settings", "/design-system", "/no-such-page"]) {
    const r = await remote(path);
    assert.equal(r.headers["speculation-rules"], RULES, path);
    assert.ok(!r.headers["set-cookie"], `${path}: the session is not renewed`);
  }
  const rules = await remote("/speculation-rules.json", { headers: { Cookie: undefined } });
  assert.equal(rules.status, 200);
  assert.match(rules.headers["content-type"], /^application\/speculationrules\+json/);
  assert.ok(!rules.headers["set-cookie"]);
  // The GET / that mints a session is a signed-in page too.
  const minted = await remote("/", { headers: { Cookie: undefined, ...NAV } });
  assert.ok(cookieOf(minted));
  assert.equal(minted.headers["speculation-rules"], RULES);
  // Not signed in: the sign-in page names no rules.
  const out = await remote("/settings", { headers: { Cookie: undefined } });
  assert.equal(out.status, 401);
  assert.ok(!out.headers["speculation-rules"]);

  // A refused identity is refused before the rules file and the speculative guard: the same 403, nothing served.
  const refused = [{ "Tailscale-User-Login": "someone@example.org" }, { "X-Forwarded-For": SERVER.ips[0] }, { "Tailscale-User-Login": undefined }];
  for (const headers of refused) {
    for (const path of ["/speculation-rules.json", "/design-system", "/health", "/settings", "/"]) {
      for (const spec of [{}, SPEC]) {
        const r = await remote(path, { headers: { ...headers, ...spec } });
        assert.equal(r.status, 403, `${path} ${JSON.stringify({ ...headers, ...spec })}`);
        assert.ok(!r.headers["set-cookie"] && !r.headers["speculation-rules"], path);
        assert.doesNotMatch(r.body, /prefetch|console-menu/, `${path}: not the rules`);
      }
    }
  }

  // With a session: a listed page is served to a prefetch, anything else gets 503; never a cookie either way.
  for (const spec of [SPEC, { "Sec-Purpose": "prefetch;prerender" }, { Purpose: "prefetch" }]) {
    const ok = await remote("/design-system", { headers: spec });
    assert.equal(ok.status, 200, JSON.stringify(spec));
    assert.ok(!ok.headers["set-cookie"]);
    for (const path of ["/", "/settings", "/questions", "/design-system?x=1", "/lifecycle", "/products"]) {
      const r = await remote(path, { headers: spec });
      assert.equal(r.status, 503, `${path} ${JSON.stringify(spec)}`);
      assert.ok(!r.headers["set-cookie"], path);
    }
  }
  // Without a session a prefetch starts none, on GET / or a listed page.
  for (const path of ["/", "/design-system", "/health"]) {
    for (const site of ["none", "same-origin"]) {
      const r = await remote(path, { headers: { Cookie: undefined, "Sec-Fetch-Site": site, ...SPEC } });
      assert.equal(r.status, 401, `${path} ${site}`);
      assert.ok(!r.headers["set-cookie"] && !r.headers["speculation-rules"], `${path} ${site}`);
    }
  }
  // A session from before the last `remote on` is not revived by a prefetch.
  store([PHONE, TABLET], { at: new Date(T0 + 300_000).toISOString() });
  const stale = await remote("/design-system", { headers: SPEC });
  assert.equal(stale.status, 401);
  assert.ok(!stale.headers["set-cookie"]);
  store();
  // The session the prefetches carried is unchanged and still works (not rotated).
  assert.equal((await remote("/settings")).status, 200);
  // Remote off: the rules file and a prefetch get the same 421 as any unknown Host.
  removeRemote(stateDir);
  for (const path of ["/speculation-rules.json", "/design-system"]) assert.equal((await remote(path, { headers: SPEC })).status, 421, path);
  store();
  assert.equal((await remote("/settings")).status, 200);
});

test("local Origin is bound to the request's own Host: a page on localhost cannot post to 127.0.0.1 and the other way round", async () => {
  const r = askOne({ summary: "Origin check", options: ["yes", "no"] });
  assert.equal((await localPost("/questions/answer", { ref: r, answer: "yes" }, { Origin: `http://localhost:${port}` })).status, 403);
  assert.equal((await localPost("/questions/answer", { ref: r, answer: "yes" }, { Host: `localhost:${port}`, Origin: `http://127.0.0.1:${port}` })).status, 403);
  assert.equal(findQuestion(stateDir, r).status, "open");
  assert.equal((await localPost("/questions/answer", { ref: r, answer: "yes" }, { Host: `localhost:${port}`, Origin: `http://localhost:${port}` })).status, 303);
  assert.equal((await localPost("/questions/answer", { ref: askOne({ summary: "No fetch metadata", options: ["a", "b"] }), answer: "a" }, { "Sec-Fetch-Site": undefined })).status, 303, "an older browser without Sec-Fetch-Site still works locally");
});

test("audit: answers, withdrawals and confirmations over the ts.net Host record console-remote and the device name", async () => {
  // A dashboard-tier question: the two-step confirm, then the record.
  const hi = ask(stateDir, { project: "reminders", action: "deploy", summary: "Deploy reminders to production" }, new Date(T0)).question.ref;
  const step1 = await remotePost("/questions/answer", { ref: hi, answer: "Approved", from: "questions" });
  assert.equal(step1.status, 200);
  assert.match(step1.body, /name="step" value="confirm"/);
  assert.equal(findQuestion(stateDir, hi).status, "open", "the first step records nothing");
  const step2 = await remotePost("/questions/answer", { ref: hi, answer: "Approved", from: "questions", step: "confirm" });
  assert.equal(step2.status, 303);
  const a = readLines(paths(stateDir).answers).find((x) => x.ref === hi);
  assert.deepEqual(a.confirm, { method: "console-remote", device: "phone", at: new Date(T0).toISOString() });
  assert.equal(a.source, "console");
  assert.equal(a.by, "console-remote");
  assert.ok(directorConfirmed(a.confirm));
  assert.equal(findQuestion(stateDir, hi).status, "answered", "it counts like a Console answer");
  // Withdraw.
  const w = askOne({ summary: "Throwaway" });
  assert.equal((await remotePost("/questions/withdraw", { ref: w, reason: "not needed" })).status, 303);
  const line = readLines(paths(stateDir).withdrawals).find((x) => x.ref === w && x.confirm);
  assert.deepEqual([line.by, line.confirm.method, line.confirm.device], ["console-remote", "console-remote", "phone"]);
  assert.equal(findQuestion(stateDir, w).status, "withdrawn");
  // Mark as checked on a repository page.
  const gh = fakeGh(healthyRoutes(PRODUCT, "product", { [`repos/${PRODUCT}`]: info() }));
  writeFileSync(join(dir, "report.json"), JSON.stringify(await checkAll([PRODUCT], { gh, rules, catalogue, harness: HARNESS, now: () => new Date(T0) })));
  await server.health.repos.refresh();
  const page = await remote(`/health/repos/${PRODUCT}`);
  assert.equal(page.status, 200);
  assert.match(page.body, /Mark as checked/);
  const c = await remotePost("/repos/confirm", { repo: PRODUCT, check: "secret-scanning" });
  assert.equal(c.status, 303, c.body);
  const audit = JSON.parse(readFileSync(C.confirmationPaths(stateDir).audit, "utf8").trim().split("\n").at(-1));
  assert.deepEqual([audit.action, audit.via, audit.device], ["confirm", "console-remote", "phone"]);
  // Mark all on a settings-page group: each check is audited on its own with the phone as the device.
  const before = readFileSync(C.confirmationPaths(stateDir).audit, "utf8").trim().split("\n").length;
  const g = await remotePost("/repos/confirm-group", { repo: PRODUCT, page: "/settings/security_analysis", check: ["push-protection", "secret-scanning"] });
  assert.equal(g.status, 409, "secret-scanning was just confirmed for 90 days: the whole request is refused");
  assert.equal(readFileSync(C.confirmationPaths(stateDir).audit, "utf8").trim().split("\n").length, before, "nothing written");
  C.clearRecord(stateDir, C.loadValid(stateDir, T0)[0].id, T0);
  const g2 = await remotePost("/repos/confirm-group", { repo: PRODUCT, page: "/settings/security_analysis", check: ["push-protection", "secret-scanning"] });
  assert.equal(g2.status, 303, g2.body);
  const lines = readFileSync(C.confirmationPaths(stateDir).audit, "utf8").trim().split("\n").map((l) => JSON.parse(l)).slice(-2);
  assert.deepEqual(lines.map((a) => [a.action, a.via, a.device]), [["confirm", "console-remote", "phone"], ["confirm", "console-remote", "phone"]]);
  assert.deepEqual(lines.map((a) => a.checkId).sort(), ["push-protection", "secret-scanning"]);
});

test("Product Lead Start, Stop and Accept from a listed device record console-remote and the device name; on this machine console", async () => {
  const calls = () => readFileSync(join(dir, "calls.log"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
  const lastProduct = () => calls().filter((c) => c[0] === "product").at(-1);
  const expect = `sha256:${"0".repeat(64)}`;
  const cases = [
    ["/products/lead/start", {}, ["product", "start", "pantry", "--detach", "--json"]],
    ["/products/lead/stop", {}, ["product", "stop", "pantry"]],
    ["/products/lead/accept", { expect }, ["product", "accept-check-files", "pantry", "--json"]],
  ];
  for (const [path, extra, head] of cases) {
    assert.equal((await remotePost(path, { name: "pantry", ...extra })).status, 303, path);
    const r = lastProduct();
    assert.deepEqual(r.slice(0, head.length), head, path);
    assert.deepEqual(r.slice(head.length, head.length + 4), ["--source", "console-remote", "--device", PHONE.name], `${path}: from the phone`);
    assert.equal((await localPost(path, { name: "pantry", ...extra })).status, 303, path);
    const l = lastProduct();
    assert.deepEqual(l.slice(head.length, head.length + 2), ["--source", "console"], `${path}: on this machine`);
    assert.ok(!l.includes("--device"), path);
  }
  // A refused request runs nothing.
  const before = calls().length;
  assert.equal((await remotePost("/products/lead/stop", { name: "pantry" }, { "X-Forwarded-For": SERVER.ips[0] })).status, 403);
  assert.equal((await remotePost("/products/lead/stop", { name: "pantry" }, { Origin: `http://${NAME}` })).status, 403);
  assert.equal(calls().length, before);
});

test("Settings: a read-only Remote access row with the address, the devices and the commands; no web control", async () => {
  const on = (await local("/settings")).body;
  const row = /<li class="ob-card studio-locked">\n<header class="ob-card__header"><h3 class="ob-card__title">Remote access<\/h3>[^]*?<\/li>/.exec(on)[0];
  assert.match(row, /<\/svg>On<\/span>/);
  assert.match(row, new RegExp(`<a class="ob-link" href="https://${reEscape(NAME)}/">`));
  assert.match(row, /<code>phone<\/code>, <code>tablet<\/code>/);
  assert.match(row, /data-ob-copy-source>[^<]*studio console remote off<\/code>/);
  assert.match(row, /studio console remote status<\/code>/);
  assert.doesNotMatch(row, /<form|<input|<button type="submit"/);
  removeRemote(stateDir);
  const off = (await local("/settings")).body;
  assert.match(off, /Remote access<\/h3><span class="ob-badge"><svg[^]*?<\/svg>Off<\/span>/);
  assert.match(off, /studio console remote on<\/code>/);
  writeFileSync(join(stateDir, "console", "remote.json"), "{}", { mode: 0o600 });
  assert.match((await local("/settings")).body, /Refused<\/span>[^]*?not usable/);
  store();
  // Over the ts.net Host the row is the same, read-only.
  assert.match((await remote("/settings")).body, /Remote access<\/h3>/);
  assert.ok(existsSync(join(stateDir, "console", "remote.json")));
});

test("without a state folder a ts.net Host is unknown (421), and no page shows the row", async () => {
  const s = createServer({ studioBin: "/bin/false", harnessStatus: async () => null, stateDir: null });
  await new Promise((r) => s.listen(0, "127.0.0.1", r));
  const p = s.address().port;
  const r = await new Promise((done) => {
    http.get({ host: "127.0.0.1", port: p, path: "/", headers: { Host: NAME, "Tailscale-User-Login": LOGIN, "X-Forwarded-For": PHONE.ips[0] } }, (res) => {
      res.resume();
      res.on("end", () => done(res.statusCode));
    });
  });
  assert.equal(r, 421);
  s.close();
});
