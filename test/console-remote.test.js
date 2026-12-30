// Studio Console over Tailscale, end to end through loopback: requests with the stored ts.net Host, as Serve
// would forward them (Tailscale-User-Login, X-Forwarded-For), against a real question store and confirmation
// records in a temporary state folder. The identity on every request, the separate __Host- session (minted
// only on GET /), the own-Host Origin rule, what the ts.net address never offers (key, ticket, identify),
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
  const first = await remote("/", { headers: { Cookie: undefined, "Sec-Fetch-Site": "none" } });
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

test("the remote session: minted only on GET / with an allowed Sec-Fetch-Site; never on a prefetch; __Host- cookie flags", async () => {
  const fresh = { Cookie: undefined };
  for (const site of ["none", "same-origin", undefined]) {
    const r = await remote("/", { headers: { ...fresh, "Sec-Fetch-Site": site } });
    assert.equal(r.status, 200, String(site));
    const c = cookieOf(r);
    assert.match(c, new RegExp(`^${REMOTE_COOKIE}=[0-9a-f]{64}; Secure; HttpOnly; SameSite=Strict; Path=/$`), "no Domain, Secure, HttpOnly, Strict");
  }
  const none = [
    ["/", { "Sec-Fetch-Site": "cross-site" }],
    ["/", { "Sec-Fetch-Site": "same-site" }],
    ["/", { "Sec-Fetch-Site": "none", "Sec-Purpose": "prefetch" }],
    ["/", { "Sec-Fetch-Site": "none", "Sec-Purpose": "prefetch;prerender" }],
    ["/", { "Sec-Fetch-Site": "none", Purpose: "prefetch" }],
    ["/settings", { "Sec-Fetch-Site": "none" }],
    ["/questions", { "Sec-Fetch-Site": "same-origin" }],
    ["/health/status", { "Sec-Fetch-Site": "same-origin" }],
  ];
  for (const [path, headers] of none) {
    const r = await remote(path, { headers: { ...fresh, ...headers } });
    assert.equal(r.status, 401, `${path} ${JSON.stringify(headers)}`);
    assert.ok(!r.headers["set-cookie"], `${path} ${JSON.stringify(headers)}: no session`);
    assert.match(r.body, /Open the Console&#39;s home page on this device/);
  }
  const post = await remote("/", { method: "POST", headers: { ...fresh, Origin: ORIGIN } });
  assert.ok(!post.headers["set-cookie"]);
  // A valid session: no new cookie on the next request.
  assert.ok(!(await remote("/")).headers["set-cookie"]);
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
  const fresh = await remote("/", { headers: { Cookie: undefined, "Sec-Fetch-Site": "none" } });
  assert.equal(fresh.status, 200);
  const freshCookie = cookieOf(fresh).split(";")[0];
  assert.equal((await remote("/settings", { headers: { Cookie: freshCookie } })).status, 200, "a session minted after on");
  store([PHONE, TABLET], { at: new Date(T0 + 120_000).toISOString() });
  assert.equal((await remote("/settings", { headers: { Cookie: freshCookie } })).status, 401, "and that one ends with the next on");
  store(); // the settings the other tests use (the stored time their session was minted under)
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
  assert.equal((await remotePost("/lifecycle/planner/start", { name: "x" }, { Origin: `http://${NAME}` })).status, 403, "planner actions too");
  const okRes = await remotePost("/questions/answer", { ref: r, answer: "yes", from: "home" });
  assert.equal(okRes.status, 303);
  assert.equal(okRes.headers.location, "/?done=answered");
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
  const minted = await remote("/", { headers: { Cookie: undefined, "Sec-Fetch-Site": "none" } });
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
    for (const path of ["/", "/settings", "/questions", "/design-system?x=1", "/lifecycle"]) {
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

test("planner Start, Stop and Accept from a listed device record console-remote and the device name; on this machine console", async () => {
  const calls = () => readFileSync(join(dir, "calls.log"), "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l));
  const lastProduct = () => calls().filter((c) => c[0] === "product").at(-1);
  const expect = `sha256:${"0".repeat(64)}`;
  const cases = [
    ["/lifecycle/planner/start", {}, ["product", "start", "pantry", "--detach", "--json"]],
    ["/lifecycle/planner/stop", {}, ["product", "stop", "pantry"]],
    ["/lifecycle/planner/accept", { expect }, ["product", "accept-check-files", "pantry", "--json"]],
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
  assert.equal((await remotePost("/lifecycle/planner/stop", { name: "pantry" }, { "X-Forwarded-For": SERVER.ips[0] })).status, 403);
  assert.equal((await remotePost("/lifecycle/planner/stop", { name: "pantry" }, { Origin: `http://${NAME}` })).status, 403);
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
