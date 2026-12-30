// The Console as a service (dashboard/server.js with STUDIO_CONSOLE_SERVICE=1): headless, no launch link in
// its log, a session record that says service and which code it runs, a Console in a terminal that refuses to
// start next to it, and signed-in sessions that survive a restart (hashes only, absolute expiry, remote
// sessions still bound to login, device and `remote on`). Free high ports only, never 4317 or 4318; temp
// state folders only.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import { spawn } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { capLog, createServer, heldBy, heldMessage, LOG_MAX } from "../dashboard/server.js";
import { foregroundConsole, loadSessions, openRunning, readBootstrap, saveSessions, sessionHash, SESSION_MS, validStore, writeBootstrap, SESSIONS_FILE } from "../dashboard/console-session.js";
import { writeRemote } from "../lib/console-remote.js";
import { LOGIN, NAME, PHONE, TABLET } from "./console-remote-fixtures.js";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const KEY = "c3".repeat(24);
const HEAD = "ab".repeat(20);
let base;
before(() => {
  base = mkdtempSync(join(tmpdir(), "studio-console-svc-"));
  chmodSync(base, 0o700);
});
after(() => rmSync(base, { recursive: true, force: true }));
let n = 0;
const fresh = () => {
  const d = join(base, `s${++n}`);
  mkdirSync(d, { mode: 0o700 });
  return d;
};

async function freePort() {
  for (;;) {
    const port = await new Promise((resolve) => {
      const s = net.createServer().listen(0, "127.0.0.1", () => {
        const p = s.address().port;
        s.close(() => resolve(p));
      });
    });
    if (port !== 4317 && port !== 4318) return port;
  }
}

function startConsole(state, port, env = {}) {
  const stub = join(base, `studio-stub-${++n}`);
  writeFileSync(stub, "#!/bin/sh\nexit 0\n");
  chmodSync(stub, 0o755);
  const child = spawn(process.execPath, [join(ROOT, "dashboard", "server.js")], {
    env: { PATH: process.env.PATH, HOME: base, STUDIO_STATE_DIR: state, STUDIO_DASHBOARD_PORT: String(port), STUDIO_BIN: stub, STUDIO_CONFIG_FILE: join(base, "none.env"), ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let out = "";
  child.stdout.setEncoding("utf8").on("data", (c) => (out += c));
  child.stderr.setEncoding("utf8").on("data", (c) => (out += c));
  const exited = new Promise((r) => child.on("exit", (code) => r(code)));
  return { child, out: () => out, exited, stop: async () => (child.kill("SIGTERM"), exited) };
}
const waitFor = async (fn) => {
  for (let i = 0; i < 200 && !fn(); i++) await new Promise((r) => setTimeout(r, 25));
};

test("service mode: headless, no launch link in its output, the record says service, HEAD and start time; open signs in to it; a terminal Console refuses next to it", async () => {
  const state = fresh();
  const port = await freePort();
  const svc = startConsole(state, port, { STUDIO_CONSOLE_SERVICE: "1", STUDIO_CONSOLE_HEAD: HEAD });
  try {
    await waitFor(() => svc.out().includes("studio console open"));
    assert.match(svc.out(), new RegExp(`^Studio Console service listening on http://127\\.0\\.0\\.1:${port} \\(code ${HEAD.slice(0, 12)}\\)\\nTo open it signed in: studio console open\\n$`));
    const { record } = readBootstrap(state);
    assert.equal(record.service, true);
    assert.equal(record.head, HEAD);
    assert.ok(Math.abs(record.started - Date.now()) < 60_000);
    assert.equal(record.pid, svc.child.pid);
    assert.ok(!svc.out().includes(record.key) && !/\?k=/.test(svc.out()), "the launch key is never in the log");
    const opened = [];
    assert.equal(await openRunning({ stateDir: state, open: async (f) => (opened.push(f), { ok: true }), out: () => {}, err: () => {} }), 0, "studio console open works against the service");
    assert.equal(opened.length, 1);
    // A Console started in a terminal, on the same port or another one, does not start next to the service.
    for (const p of [port, await freePort()]) {
      const fg = startConsole(state, p);
      const code = await fg.exited;
      assert.equal(code, 3, fg.out());
      assert.match(fg.out(), new RegExp(`Studio Console already runs as a background service \\(port ${port}\\), so this one does not start\\.\\nOpen it signed in with: studio console open\\nTo run it in this terminal instead, stop the service first: studio console stop`));
    }
    assert.equal(readBootstrap(state).record.key, record.key, "the service's session file is untouched");
  } finally {
    await svc.stop();
  }
});

test("a terminal Console: refuses a port another terminal Console holds, says so for a port another program holds", async () => {
  const state = fresh();
  const port = await freePort();
  const first = startConsole(state, port);
  try {
    await waitFor(() => first.out().includes("Press Ctrl-C"));
    const second = startConsole(state, port);
    assert.equal(await second.exited, 3);
    assert.match(second.out(), new RegExp(`Studio Console already runs on port ${port} \\(started in another terminal\\), so this one does not start\\.\\nOpen it signed in with: studio console open`));
    // Another port is fine next to a terminal Console (only the service blocks every port).
    assert.equal(await heldBy(state, await freePort()), null);
  } finally {
    await first.stop();
  }
  const other = net.createServer().listen(0, "127.0.0.1");
  await new Promise((r) => other.once("listening", r));
  try {
    const busy = other.address().port;
    const c = startConsole(fresh(), busy);
    assert.equal(await c.exited, 1);
    assert.match(c.out(), new RegExp(`Studio Console could not start: port ${busy} is already in use by another program\\. Choose another with --port N, or change STUDIO_DASHBOARD_PORT\\.`));
  } finally {
    other.close();
  }
});

test("heldBy: only a live process that answers the identity challenge counts", async () => {
  const state = fresh();
  assert.equal(await heldBy(state, 49990), null, "no record");
  writeBootstrap(state, { port: 49990, key: KEY, pid: process.pid });
  const yes = async () => true;
  assert.equal((await heldBy(state, 49990, { alive: () => true, identify: yes })).port, 49990);
  assert.equal(await heldBy(state, 49991, { alive: () => true, identify: yes }), null, "a terminal Console on another port");
  assert.equal(await heldBy(state, 49990, { alive: () => false, identify: yes }), null, "a dead process");
  assert.equal(await heldBy(state, 49990, { alive: () => true, identify: async () => false }), null, "a port that is not that Console");
  writeBootstrap(state, { port: 49990, key: KEY, pid: process.pid, service: true });
  assert.equal((await heldBy(state, 49991, { alive: () => true, identify: yes })).service, true, "the service blocks any port");
  chmodSync(join(state, "console", "session.json"), 0o644);
  assert.equal(await heldBy(state, 49990, { alive: () => true, identify: yes }), null, "an unsafe record is ignored");
  assert.match(heldMessage({ port: 1, service: true }), /background service/);
});

// ---------- sessions across a restart ----------

function get(port, path, headers = {}, { method = "GET", body } = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({ host: "127.0.0.1", port, path, method, headers: { Host: `127.0.0.1:${port}`, ...headers } }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (c) => (body += c));
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body }));
    });
    req.on("error", reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}
// post: a same-origin form POST from the Console's own page.
const post = (port, path, fields, cookieHeader) => {
  const body = new URLSearchParams(fields).toString();
  return get(port, path, { Cookie: cookieHeader, Origin: `http://127.0.0.1:${port}`, "Sec-Fetch-Site": "same-origin", "Content-Type": "application/x-www-form-urlencoded", "Content-Length": Buffer.byteLength(body) }, { method: "POST", body });
};
let stubStudio = null;
function studioStub() {
  if (stubStudio) return stubStudio;
  stubStudio = join(base, "studio-config-stub");
  writeFileSync(stubStudio, `#!/bin/sh\ncase "$1 $2" in "config list") echo '[]' ;; esac\nexit 0\n`);
  chmodSync(stubStudio, 0o755);
  return stubStudio;
}
async function listen(opts, port = 0) {
  const s = createServer({ studioBin: studioStub(), harnessStatus: async () => null, remoteCacheMs: 0, liveStatus: async () => null, ...opts });
  await new Promise((r) => s.listen(port, "127.0.0.1", r));
  return s;
}
const close = (s) => new Promise((r) => (s.closeAllConnections?.(), s.close(r)));
const cookie = (r, name) => new RegExp(`${name}=([0-9a-f]{64});`).exec((r.headers["set-cookie"] ?? [])[0] ?? "")?.[1];

test("the service keeps local and remote sessions and the CSRF token across a restart; a terminal Console does not", async () => {
  const state = fresh();
  let s = await listen({ stateDir: state, keepSessions: true });
  const port = s.address().port;
  const at = "2026-12-29T10:00:00.000Z";
  writeRemote(state, { v: 1, name: NAME, login: LOGIN, port, devices: [PHONE, TABLET], at });
  const phone = { Host: NAME, "Tailscale-User-Login": LOGIN, "X-Forwarded-For": PHONE.ips[0], "Sec-Fetch-Site": "none" };
  const local = cookie(await get(port, `/?k=${s.launchKey}`), "studio_session");
  const remoteFirst = await get(port, "/", { ...phone, "Sec-Fetch-Mode": "navigate", "Sec-Fetch-Dest": "document" });
  const remote = cookie(remoteFirst, "__Host-studio_session");
  assert.ok(local && remote);
  // The file: 0600, the hashes only, never a cookie value.
  const file = join(state, "console", SESSIONS_FILE);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  const text = readFileSync(file, "utf8");
  assert.ok(!text.includes(local) && !text.includes(remote), "no cookie value is written");
  assert.ok(text.includes(sessionHash(local)) && text.includes(sessionHash(remote)));
  const stored = JSON.parse(text);
  assert.equal(stored.remote[0].login, LOGIN);
  assert.equal(stored.remote[0].id, PHONE.id);
  assert.equal(stored.remote[0].at, at);
  const exp = stored.local[0].exp;
  const csrfBefore = stored.csrf;
  assert.equal((await post(port, "/settings", { csrf: csrfBefore, key: "NO_SUCH_KEY" }, `studio_session=${local}`)).status, 400, "the stored token is the one in use");
  assert.ok(exp > Date.now() + SESSION_MS - 60_000 && exp <= Date.now() + SESSION_MS);
  await close(s);

  s = await listen({ stateDir: state, keepSessions: true }, port);
  try {
    const page = await get(port, "/settings", { Cookie: `studio_session=${local}` });
    assert.equal(page.status, 200, "still signed in after the restart");
    assert.equal((await post(port, "/settings", { csrf: csrfBefore, key: "NO_SUCH_KEY" }, `studio_session=${local}`)).status, 400, "the same CSRF token, so open pages still post");
    assert.equal((await post(port, "/settings", { csrf: "0".repeat(64), key: "NO_SUCH_KEY" }, `studio_session=${local}`)).status, 403, "and only that one");
    assert.equal((await get(port, "/settings", { ...phone, "Sec-Fetch-Site": "same-origin", Cookie: `__Host-studio_session=${remote}` })).status, 200, "the phone too");
    assert.equal(JSON.parse(readFileSync(file, "utf8")).local[0].exp, exp, "the expiry is not extended by a restart");
    // Still bound: another listed device with the phone's cookie, or a new `remote on`, gets no session.
    const tablet = { ...phone, "X-Forwarded-For": TABLET.ips[0], "Sec-Fetch-Site": "same-origin", Cookie: `__Host-studio_session=${remote}` };
    assert.equal((await get(port, "/settings", tablet)).status, 401);
    writeRemote(state, { v: 1, name: NAME, login: LOGIN, port, devices: [PHONE, TABLET], at: "2026-12-30T10:00:00.000Z" });
    assert.equal((await get(port, "/settings", { ...phone, "Sec-Fetch-Site": "same-origin", Cookie: `__Host-studio_session=${remote}` })).status, 401);
    // A local cookie is still never accepted remotely, nor the other way round.
    assert.equal((await get(port, "/settings", { Cookie: `studio_session=${remote}` })).status, 401);
  } finally {
    await close(s);
  }

  // A terminal Console (keepSessions off) neither reads nor writes the store.
  const t = await listen({ stateDir: state }, port);
  try {
    assert.equal((await get(port, "/settings", { Cookie: `studio_session=${local}` })).status, 401);
    const before = readFileSync(file, "utf8");
    await get(port, `/?k=${t.launchKey}`);
    assert.equal(readFileSync(file, "utf8"), before);
  } finally {
    await close(t);
  }
});

test("sessions expire at their absolute time; an unsafe or out-of-shape store is ignored as a whole", async () => {
  const state = fresh();
  const now = Date.now();
  const csrf = "d4".repeat(32);
  const h = (x) => sessionHash(x);
  saveSessions(state, { csrf, local: [{ h: h("old"), exp: now - 1 }, { h: h("new"), exp: now + 1000 }], remote: [] }, now);
  assert.deepEqual(loadSessions(state, now), { csrf, local: [{ h: h("new"), exp: now + 1000 }], remote: [] }, "expired entries are dropped when saved");
  assert.deepEqual(loadSessions(state, now + 2000).local, [], "and when read after their expiry");
  // A stored session works until its expiry, then not (also without a restart).
  const sid = "e".repeat(64);
  saveSessions(state, { csrf, local: [{ h: h(sid), exp: Date.now() + 400 }], remote: [] });
  const s = await listen({ stateDir: state, keepSessions: true });
  try {
    const port = s.address().port;
    assert.notEqual((await get(port, "/settings", { Cookie: `studio_session=${sid}` })).status, 401);
    await new Promise((r) => setTimeout(r, 500));
    assert.equal((await get(port, "/settings", { Cookie: `studio_session=${sid}` })).status, 401);
  } finally {
    await close(s);
  }
  const bad = [
    { v: 1, csrf, local: [{ h: h("x"), exp: now + SESSION_MS + 60_000 }], remote: [] },
    { v: 1, csrf: "short", local: [], remote: [] },
    { v: 2, csrf, local: [], remote: [] },
    { v: 1, csrf, local: [{ h: "zz", exp: now + 1 }], remote: [] },
    { v: 1, csrf, local: [], remote: [{ h: h("r"), exp: now + 1, login: LOGIN, id: PHONE.id }] },
    { v: 1, csrf, local: [], remote: [{ h: h("r"), exp: now + 1, login: "a\nb", id: PHONE.id, at: "x" }] },
    { v: 1, csrf, local: Array.from({ length: 51 }, () => ({ h: h("y"), exp: now + 1 })), remote: [] },
    [],
    null,
  ];
  for (const b of bad) assert.equal(validStore(b, now), null, JSON.stringify(b)?.slice(0, 80));
  const file = join(state, "console", SESSIONS_FILE);
  writeFileSync(file, "{not json", { mode: 0o600 });
  assert.equal(loadSessions(state), null);
  saveSessions(state, { csrf, local: [{ h: h("new"), exp: now + 60_000 }], remote: [] });
  chmodSync(file, 0o644);
  assert.equal(loadSessions(state), null, "readable by others");
  rmSync(file);
  const target = join(base, `target-${n}.json`);
  writeFileSync(target, JSON.stringify({ v: 1, csrf, local: [{ h: h("new"), exp: now + 60_000 }], remote: [] }), { mode: 0o600 });
  symlinkSync(target, file);
  assert.equal(loadSessions(state), null, "a symbolic link");
  assert.throws(() => saveSessions(state, { csrf: "bad", local: [], remote: [] }), /invalid session store/);
  // A server that cannot read the store starts empty with a fresh CSRF token.
  const s2 = await listen({ stateDir: state, keepSessions: true });
  try {
    assert.equal((await get(s2.address().port, "/settings", { Cookie: "studio_session=new" })).status, 401);
  } finally {
    await close(s2);
  }
});

test("the service waits beside a Console in a terminal: one line, no session file change, no exit", async () => {
  const state = fresh();
  const fg = startConsole(state, await freePort());
  try {
    await waitFor(() => fg.out().includes("Press Ctrl-C"));
    const before = readFileSync(join(state, "console", "session.json"), "utf8");
    assert.ok(await foregroundConsole(state));
    const svcPort = await freePort();
    const svc = startConsole(state, svcPort, { STUDIO_CONSOLE_SERVICE: "1" });
    try {
      await waitFor(() => svc.out().includes("the service waits"));
      await new Promise((r) => setTimeout(r, 300));
      assert.match(svc.out(), /^A Studio Console runs in a terminal \(port \d+\); the service waits until it stops \(Ctrl-C in that terminal\)\.\n$/, "exactly one line");
      assert.equal(readFileSync(join(state, "console", "session.json"), "utf8"), before, "the terminal Console's session file is untouched");
      assert.equal(svc.child.exitCode, null, "still running: no restart loop");
      await assert.rejects(get(svcPort, "/"), "not listening while it waits");
    } finally {
      await svc.stop();
    }
  } finally {
    await fg.stop();
  }
  assert.equal(await foregroundConsole(state), null, "gone once it stops");
  writeBootstrap(state, { port: 49990, key: KEY, pid: process.pid, service: true });
  assert.equal(await foregroundConsole(state, { identify: async () => true }), null, "the service's own record is not a terminal Console");
  writeBootstrap(state, { port: 49990, key: KEY, pid: process.pid });
  assert.equal(await foregroundConsole(state, { identify: async () => false }), null, "a port that does not answer");
  assert.equal((await foregroundConsole(state, { identify: async () => true })).port, 49990);
});

test("the stored CSRF token is reused only while a stored session is still live", async () => {
  const state = fresh();
  const csrf = "e5".repeat(32);
  const tokenOf = async (s) => {
    const port = s.address().port;
    const c = cookie(await get(port, `/?k=${s.launchKey}`), "studio_session");
    return { c, csrf: JSON.parse(readFileSync(join(state, "console", SESSIONS_FILE), "utf8")).csrf };
  };
  saveSessions(state, { csrf, local: [{ h: sessionHash("x"), exp: Date.now() + 60_000 }], remote: [] });
  let s = await listen({ stateDir: state, keepSessions: true });
  try {
    assert.equal((await tokenOf(s)).csrf, csrf, "a live session: the same token");
  } finally {
    await close(s);
  }
  saveSessions(state, { csrf, local: [], remote: [] });
  s = await listen({ stateDir: state, keepSessions: true });
  try {
    const t = await tokenOf(s);
    assert.notEqual(t.csrf, csrf, "no live session: a fresh token");
    assert.match(t.csrf, /^[0-9a-f]{64}$/);
  } finally {
    await close(s);
  }
});

test("capLog: a log over the cap is kept once as .1 and emptied in place; links and small files are left alone", () => {
  const d = fresh();
  const log = join(d, "service.log");
  writeFileSync(log, "small\n");
  assert.equal(capLog(log), false);
  writeFileSync(log, "y".repeat(LOG_MAX + 1));
  assert.equal(capLog(log), true);
  assert.equal(statSync(log).size, 0);
  assert.equal(statSync(`${log}.1`).size, LOG_MAX + 1);
  const target = join(d, "target");
  writeFileSync(target, "z".repeat(50));
  const link = join(d, "link.log");
  symlinkSync(target, link);
  assert.equal(capLog(link, 10), false);
  assert.equal(statSync(target).size, 50, "the link's target is untouched");
  assert.equal(capLog(join(d, "missing.log")), false);
  assert.ok(!existsSync(join(d, "missing.log.1")));
});
