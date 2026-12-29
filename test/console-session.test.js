// Opening Studio Console signed in: the session-bootstrap file (modes, owner, symbolic links, stale
// processes), the identity challenge (the key never goes to another listener), one-time tickets, the
// OS-agnostic opener (no shell, no argument injection), auto-open rules and `studio console open`.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import net from "node:net";
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createServer } from "../dashboard/server.js";
import {
  stateDirOf, writeBootstrap, readBootstrap, removeBootstrap, validRecord, identifyProof, makeTicket, createTicketCheck, checkIdentity,
  signInLink, isWsl, shouldAutoOpen, pidAlive, openRunning, SessionError, TICKET_MS, writeLaunchFile, removeLaunchFile,
} from "../dashboard/console-session.js";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const KEY = "a1".repeat(24);
let base;
before(() => {
  base = mkdtempSync(join(tmpdir(), "studio-session-"));
});
after(() => rmSync(base, { recursive: true, force: true }));
let n = 0;
const fresh = () => join(base, `s${++n}`);
const mode = (p) => statSync(p).mode & 0o777;
const sessionFile = (d) => join(d, "console", "session.json");

// A free port that is not the Director's Console (4317/4318).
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

function listen(handler) {
  const seen = [];
  const s = http.createServer((req, res) => {
    seen.push({ url: req.url, headers: req.headers });
    handler(req, res);
  });
  return new Promise((resolve) => s.listen(0, "127.0.0.1", () => resolve({ s, port: s.address().port, seen })));
}

// ---------- the session file ----------

test("state directory: STUDIO_STATE_DIR when absolute, the schema default otherwise; relative paths refused", () => {
  assert.equal(stateDirOf({ STUDIO_STATE_DIR: "/x/state" }, "/home/u"), "/x/state");
  assert.equal(stateDirOf({}, "/home/u"), "/home/u/.local/state/studio");
  assert.throws(() => stateDirOf({ STUDIO_STATE_DIR: "relative/dir" }, "/home/u"), SessionError);
  assert.throws(() => stateDirOf({ STUDIO_STATE_DIR: "~/state" }, "/home/u"), /absolute/);
});

test("session file: written atomically as 0600 in 0700 folders, read back, removed only by the Console that wrote it", () => {
  const d = fresh();
  const file = writeBootstrap(d, { port: 4999, key: KEY, pid: 4242 });
  assert.equal(file, sessionFile(d));
  assert.equal(mode(d), 0o700);
  assert.equal(mode(join(d, "console")), 0o700);
  assert.equal(mode(file), 0o600);
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), { v: 1, port: 4999, key: KEY, pid: 4242 });
  assert.deepEqual(readdirSync(join(d, "console")), ["session.json"], "no temporary file left behind");
  assert.deepEqual(readBootstrap(d), { record: { v: 1, port: 4999, key: KEY, pid: 4242 } });
  // A second Console replaces it; the first one's exit does not remove the second one's file.
  writeBootstrap(d, { port: 5000, key: "b2".repeat(24), pid: 4243 });
  assert.equal(removeBootstrap(d, KEY), false);
  assert.ok(existsSync(file));
  assert.equal(removeBootstrap(d, "b2".repeat(24)), true);
  assert.ok(!existsSync(file));
  assert.equal(removeBootstrap(d, KEY), false, "nothing to remove");
  assert.deepEqual(readBootstrap(d), { missing: true });
  assert.deepEqual(readBootstrap(fresh()), { missing: true }, "no state directory yet");
  // An existing folder with loose permissions is tightened when the Console writes.
  const loose = fresh();
  mkdirSync(join(loose, "console"), { recursive: true, mode: 0o755 });
  chmodSync(loose, 0o755);
  chmodSync(join(loose, "console"), 0o755);
  writeBootstrap(loose, { port: 4999, key: KEY });
  assert.equal(mode(loose), 0o700);
  assert.equal(mode(join(loose, "console")), 0o700);
  assert.equal(readBootstrap(loose).record.pid, process.pid);
  assert.throws(() => writeBootstrap(fresh(), { port: 0, key: KEY }), /invalid session record/);
  assert.throws(() => writeBootstrap(fresh(), { port: 4999, key: "short" }), /invalid session record/);
});

test("session file: symbolic links, loose modes, other owners, odd files and malformed records are refused", () => {
  // the file is a symbolic link (to a valid-looking record elsewhere)
  const d = fresh();
  writeBootstrap(d, { port: 4999, key: KEY });
  const elsewhere = join(base, `elsewhere-${n}.json`);
  writeFileSync(elsewhere, JSON.stringify({ v: 1, port: 4999, key: KEY, pid: process.pid }), { mode: 0o600 });
  rmSync(sessionFile(d));
  symlinkSync(elsewhere, sessionFile(d));
  assert.throws(() => readBootstrap(d), /symbolic link/);
  assert.equal(removeBootstrap(d, KEY), false, "never follows or removes through a link");
  assert.ok(existsSync(elsewhere));
  // writing replaces the link itself (rename), never writes through it
  writeBootstrap(d, { port: 5001, key: KEY });
  assert.equal(JSON.parse(readFileSync(elsewhere, "utf8")).port, 4999, "the link target is untouched");
  assert.equal(readBootstrap(d).record.port, 5001);

  // the console folder or the state folder is a symbolic link
  const real = fresh();
  writeBootstrap(real, { port: 4999, key: KEY });
  const linked = fresh();
  mkdirSync(linked, { mode: 0o700 });
  symlinkSync(join(real, "console"), join(linked, "console"));
  assert.throws(() => readBootstrap(linked), /symbolic link is refused/);
  assert.throws(() => writeBootstrap(linked, { port: 4999, key: KEY }), /symbolic link is refused/);
  const linkedState = join(base, `linked-state-${n}`);
  symlinkSync(real, linkedState);
  assert.throws(() => readBootstrap(linkedState), /symbolic link is refused/);

  // readable by others
  const open = fresh();
  writeBootstrap(open, { port: 4999, key: KEY });
  chmodSync(sessionFile(open), 0o644);
  assert.throws(() => readBootstrap(open), /expected mode 600/);
  chmodSync(sessionFile(open), 0o600);
  chmodSync(join(open, "console"), 0o750);
  assert.throws(() => readBootstrap(open), /expected mode 700/);

  // owned by someone else (the uid this process sees is changed for the test)
  const other = fresh();
  writeBootstrap(other, { port: 4999, key: KEY });
  const saved = process.getuid;
  try {
    process.getuid = () => saved.call(process) + 1;
    assert.throws(() => readBootstrap(other), /not owned by this user/);
    assert.throws(() => writeBootstrap(other, { port: 4999, key: KEY }), /not owned by this user/);
  } finally {
    process.getuid = saved;
  }

  // not a regular file, too large, not JSON, the wrong shape
  const odd = fresh();
  writeBootstrap(odd, { port: 4999, key: KEY });
  rmSync(sessionFile(odd));
  execFileSync("mkfifo", ["-m", "600", sessionFile(odd)]);
  assert.throws(() => readBootstrap(odd), /not a regular file/, "a FIFO is refused without blocking");
  rmSync(sessionFile(odd));
  mkdirSync(sessionFile(odd), { mode: 0o700 });
  assert.throws(() => readBootstrap(odd), /not a regular file|cannot read/);
  rmSync(sessionFile(odd), { recursive: true });
  for (const [body, why] of [["x".repeat(2000), /too large/], ["not json", /not a Studio Console session file/], [JSON.stringify({ v: 1, port: 4999, key: KEY }), /not a Studio Console session file/], [JSON.stringify([1]), /not a Studio Console session file/]]) {
    writeFileSync(sessionFile(odd), body, { mode: 0o600 });
    assert.throws(() => readBootstrap(odd), why);
    rmSync(sessionFile(odd));
  }
  for (const bad of [null, [], { v: 2, port: 1, key: KEY, pid: 2 }, { v: 1, port: 70000, key: KEY, pid: 2 }, { v: 1, port: 1, key: KEY.toUpperCase(), pid: 2 }, { v: 1, port: 1, key: KEY, pid: 1 }, { v: 1, port: "1", key: KEY, pid: 2 }]) assert.equal(validRecord(bad), null, JSON.stringify(bad));
  assert.deepEqual(validRecord({ v: 1, port: 1, key: KEY, pid: 2, extra: "<x>" }), { v: 1, port: 1, key: KEY, pid: 2 }, "extra fields are dropped");
});

// ---------- tickets and the identity challenge ----------

test("tickets: accepted once, within a minute, only with the right key; malformed or forged ones fail", () => {
  let t = 1_800_000_000_000;
  const ok = createTicketCheck(KEY, { now: () => t });
  const ticket = makeTicket(KEY, t);
  assert.match(ticket, /^\d{13}\.[0-9a-f]{32}\.[0-9a-f]{64}$/);
  assert.ok(!ticket.includes(KEY), "the key itself is not in the ticket");
  assert.equal(ok(ticket), true);
  assert.equal(ok(ticket), false, "replay refused");
  assert.equal(ok(makeTicket("c3".repeat(24), t)), false, "another key");
  const [ts, nonce, mac] = makeTicket(KEY, t).split(".");
  assert.equal(ok(`${ts}.${nonce}.${mac.replace(/^./, (c) => (c === "0" ? "1" : "0"))}`), false, "tampered MAC");
  assert.equal(ok(`${Number(ts) + 1}.${nonce}.${mac}`), false, "tampered time");
  assert.equal(ok(makeTicket(KEY, t - TICKET_MS - 1)), false, "expired");
  assert.equal(ok(makeTicket(KEY, t + 10_000)), false, "from the future");
  assert.equal(ok(makeTicket(KEY, t + 4_000)), true, "small clock skew is fine");
  for (const bad of ["", "x", null, 5, `${ts}.${nonce}`, `${ts}.${nonce}.${mac}.x`, `${ts}.${nonce.toUpperCase()}.${mac}`]) assert.equal(ok(bad), false, String(bad));
  // used nonces expire with their tickets, and the store is bounded
  t += TICKET_MS + 10_000;
  const small = createTicketCheck(KEY, { now: () => t, max: 2 });
  assert.equal(small(makeTicket(KEY, t)), true);
  assert.equal(small(makeTicket(KEY, t)), true);
  assert.equal(small(makeTicket(KEY, t)), false, "full");
  t += TICKET_MS + 1;
  assert.equal(small(makeTicket(KEY, t)), true, "expired entries make room");
});

test("identity: only a server holding the key answers the challenge; the key is never sent anywhere", async () => {
  const proof = identifyProof(KEY, "0".repeat(32));
  assert.match(proof, /^[0-9a-f]{64}$/);
  assert.notEqual(proof, identifyProof(KEY, "1".repeat(32)));
  // a real Console
  const consoleServer = createServer({ studioBin: "/bin/false", harnessStatus: async () => null });
  await new Promise((r) => consoleServer.listen(0, "127.0.0.1", r));
  const cport = consoleServer.address().port;
  try {
    assert.equal(await checkIdentity(cport, consoleServer.launchKey), true);
    assert.equal(await checkIdentity(cport, KEY), false, "a Console with another key");
  } finally {
    consoleServer.close();
  }
  // impostors: echo anything, a fixed answer, a wrong content type, a huge body, no answer at all, nobody listening
  const cases = [
    (req, res) => { res.writeHead(200, { "Content-Type": "application/json" }); res.end(JSON.stringify({ proof: "0".repeat(64) })); },
    (req, res) => { res.writeHead(200, { "Content-Type": "application/json" }); res.end(JSON.stringify({ proof: new URL(req.url, "http://x").searchParams.get("nonce") })); },
    (req, res) => { res.writeHead(200, { "Content-Type": "text/html" }); res.end(JSON.stringify({ proof: "x" })); },
    (req, res) => { res.writeHead(200, { "Content-Type": "application/json" }); res.end("{"); },
    (req, res) => { res.writeHead(404); res.end(); },
    (req, res) => { res.writeHead(200, { "Content-Type": "application/json" }); res.end("x".repeat(5000)); },
  ];
  for (const handler of cases) {
    const { s, port, seen } = await listen(handler);
    try {
      assert.equal(await checkIdentity(port, KEY), false);
      assert.equal(seen.length, 1);
      assert.match(seen[0].url, /^\/console\/identify\?nonce=[0-9a-f]{32}$/);
      assert.ok(!JSON.stringify(seen).includes(KEY), "the key never left this process");
      assert.equal(seen[0].headers.host, `127.0.0.1:${port}`);
    } finally {
      s.close();
    }
  }
  const silent = await listen(() => {});
  try {
    assert.equal(await checkIdentity(silent.port, KEY, { timeoutMs: 100 }), false, "timeout");
  } finally {
    silent.s.closeAllConnections();
    silent.s.close();
  }
  assert.equal(await checkIdentity(await freePort(), KEY), false, "nothing listening");
});

test("the Console's side: /console/identify needs no session but refuses cross-site and bad nonces; a ticket signs in once", async () => {
  const server = createServer({ studioBin: "/bin/false", harnessStatus: async () => null });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const port = server.address().port;
  const get = (path, headers = {}, method = "GET") =>
    new Promise((resolve, reject) => {
      const req = http.request({ host: "127.0.0.1", port, path, method, headers: { Host: `127.0.0.1:${port}`, ...headers } }, (res) => {
        let body = "";
        res.setEncoding("utf8").on("data", (c) => (body += c)).on("end", () => resolve({ status: res.statusCode, headers: res.headers, body }));
      });
      req.on("error", reject);
      req.end();
    });
  try {
    const nonce = "ab".repeat(16);
    const r = await get(`/console/identify?nonce=${nonce}`);
    assert.equal(r.status, 200);
    assert.match(r.headers["content-type"], /^application\/json/);
    assert.equal(r.headers["cache-control"], "no-store");
    assert.deepEqual(JSON.parse(r.body), { proof: identifyProof(server.launchKey, nonce) });
    assert.ok(!r.body.includes(server.launchKey));
    for (const bad of ["", "?nonce=", "?nonce=zz", `?nonce=${nonce}0`, `?nonce=${nonce.toUpperCase()}`]) assert.equal((await get(`/console/identify${bad}`)).status, 400, bad);
    assert.equal((await get(`/console/identify?nonce=${nonce}`, { "Sec-Fetch-Site": "cross-site" })).status, 403);
    assert.equal((await get(`/console/identify?nonce=${nonce}`, { "Sec-Fetch-Site": "same-origin" })).status, 403, "no page needs it");
    assert.equal((await get(`/console/identify?nonce=${nonce}`, {}, "POST")).status, 403);
    assert.equal((await get(`/console/identify?nonce=${nonce}`, { Host: "evil.example" })).status, 421, "the Host check comes first");
    // one-time ticket
    const ticket = makeTicket(server.launchKey);
    const first = await get(`/settings?t=${ticket}`);
    assert.equal(first.status, 303);
    assert.equal(first.headers.location, "/console/signed-in?to=settings", "the ticket leaves the address at once");
    assert.match(first.headers["set-cookie"][0], /^studio_session=[0-9a-f]{64}; HttpOnly; SameSite=Strict; Path=\/$/);
    const replay = await get(`/?t=${ticket}`);
    assert.equal(replay.status, 401, "a ticket works once");
    assert.match(replay.body, /studio console open/);
    assert.equal((await get(`/?t=${makeTicket(KEY)}`)).status, 401, "a ticket from another key");
    assert.equal((await get("/?t=garbage")).status, 401);
    assert.equal((await get(`/?k=${server.launchKey}`)).status, 303, "the printed launch link still works");
    // Who may use a ticket (Sec-Fetch-*): a top-level page load from anywhere (the launch file is a
    // file: page, so cross-site), typed or same-origin; never another port on this host (same-site), never
    // a subresource or frame. A refused request does not use the ticket up.
    const nav = { "Sec-Fetch-Mode": "navigate", "Sec-Fetch-Dest": "document" };
    for (const [headers, status] of [
      [{ "Sec-Fetch-Site": "cross-site", ...nav }, 303],
      [{ "Sec-Fetch-Site": "none", ...nav }, 303],
      [{ "Sec-Fetch-Site": "same-origin", ...nav }, 303],
      [{}, 303],
      [{ "Sec-Fetch-Site": "same-site", ...nav }, 403],
      [{ "Sec-Fetch-Site": "cross-site", "Sec-Fetch-Mode": "no-cors", "Sec-Fetch-Dest": "image" }, 403],
      [{ "Sec-Fetch-Site": "cross-site", "Sec-Fetch-Mode": "navigate", "Sec-Fetch-Dest": "iframe" }, 403],
      [{ "Sec-Fetch-Site": "cross-site", "Sec-Fetch-Mode": "cors", "Sec-Fetch-Dest": "empty" }, 403],
      [{ "Sec-Fetch-Site": "cross-site" }, 403],
    ]) {
      const t = makeTicket(server.launchKey);
      const r = await get(`/?t=${t}`, headers);
      assert.equal(r.status, status, JSON.stringify(headers));
      if (status === 403) {
        assert.equal(r.headers["set-cookie"], undefined);
        assert.equal((await get(`/?t=${t}`)).status, 303, "a refused request did not use the ticket");
      }
    }
    // The Console deletes the launch file of a used ticket.
    const used = [];
    server.onTicketUsed = (nonceUsed) => used.push(nonceUsed);
    const t2 = makeTicket(server.launchKey);
    await get(`/?t=${t2}`);
    assert.deepEqual(used, [t2.split(".")[1]]);
    await get(`/?k=${server.launchKey}`);
    assert.equal(used.length, 1, "the key has no launch file");
  } finally {
    server.close();
  }
});

// ---------- the opener (more in console-launch.test.js) ----------

test("sign-in link: loopback only, a fixed character set", () => {
  const ticket = makeTicket(KEY, 1_800_000_000_000, "ab".repeat(16));
  assert.equal(signInLink(4999, ticket), `http://127.0.0.1:4999/?t=${ticket}`);
  for (const [port, t] of [[4999, `${ticket}&x=1`], [4999, "x y"], ["4999", ticket], [4999, KEY], [4999, `${ticket}"`], [0, ticket], [65536, ticket], [-1, ticket]]) assert.throws(() => signInLink(port, t), /unexpected link/, `${port} ${t}`);
  assert.equal(isWsl({ WSL_INTEROP: "/run/x" }), true);
  assert.equal(isWsl({}, () => "Linux version 5.15.90.1-microsoft-standard-WSL2"), true);
  assert.equal(isWsl({}, () => { throw new Error("no /proc"); }), false);
});

test("auto-open: only in an interactive terminal, unless --no-open, STUDIO_CONSOLE_OPEN=0, CI or the test runner", () => {
  assert.equal(shouldAutoOpen({ argv: [], env: {}, isTTY: true }), true);
  assert.equal(shouldAutoOpen({ argv: [], env: { STUDIO_CONSOLE_OPEN: "1" }, isTTY: true }), true);
  assert.equal(shouldAutoOpen({ argv: [], env: {}, isTTY: false }), false, "stdout is not a terminal");
  assert.equal(shouldAutoOpen({ argv: ["--no-open"], env: {}, isTTY: true }), false);
  assert.equal(shouldAutoOpen({ argv: [], env: { STUDIO_CONSOLE_OPEN: "0" }, isTTY: true }), false);
  assert.equal(shouldAutoOpen({ argv: [], env: { CI: "true" }, isTTY: true }), false);
  assert.equal(shouldAutoOpen({ argv: [], env: { NODE_TEST_CONTEXT: "child" }, isTTY: true }), false);
  assert.equal(shouldAutoOpen({ argv: [], env: { STUDIO_TEST_MODE: "1" }, isTTY: true }), false);
  assert.equal(shouldAutoOpen(), false, "under this test runner");
  assert.equal(pidAlive(process.pid), true);
  assert.equal(pidAlive(1.5), false);
  assert.equal(pidAlive(0), false);
  assert.equal(pidAlive(2 ** 22 + 12345), false);
});

// ---------- studio console open ----------

function io() {
  const o = { out: "", err: "" };
  return { o, out: (s) => (o.out += s), err: (s) => (o.err += s) };
}

test("console open: no Console, an unsafe file, a stopped Console, a port that is not the Console, success, no browser", async () => {
  let x = io();
  assert.equal(await openRunning({ stateDir: fresh(), ...x }), 1);
  assert.match(x.o.err, /No Studio Console is running for this user\. Start it with: studio console/);

  const unsafe = fresh();
  writeBootstrap(unsafe, { port: 4999, key: KEY });
  chmodSync(sessionFile(unsafe), 0o644);
  x = io();
  assert.equal(await openRunning({ stateDir: unsafe, ...x }), 1);
  assert.match(x.o.err, /expected mode 600/);

  // stale: the process is gone, so the file is removed and nothing is opened
  const stale = fresh();
  writeBootstrap(stale, { port: 4999, key: KEY, pid: 4242 });
  let opened = [];
  let identified = 0;
  x = io();
  assert.equal(await openRunning({ stateDir: stale, alive: () => false, identify: async () => (identified++, true), open: async (l) => (opened.push(l), { ok: true }), ...x }), 1);
  assert.match(x.o.err, /has stopped/);
  assert.ok(!existsSync(sessionFile(stale)));
  assert.equal(identified + opened.length, 0);

  // tampered port: the file points at another local server; it is asked the challenge, never given the key
  const { s, port, seen } = await listen((req, res) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ proof: "f".repeat(64) }));
  });
  const tampered = fresh();
  writeBootstrap(tampered, { port, key: KEY });
  x = io();
  opened = [];
  try {
    assert.equal(await openRunning({ stateDir: tampered, open: async (l) => (opened.push(l), { ok: true }), ...x }), 1);
  } finally {
    s.close();
  }
  assert.match(x.o.err, new RegExp(`Port ${port} does not answer as the running Studio Console`));
  assert.equal(opened.length, 0, "no browser was opened");
  assert.ok(!JSON.stringify(seen).includes(KEY), "the key was never sent to the impostor");

  // the real thing
  const server = createServer({ studioBin: "/bin/false", harnessStatus: async () => null });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const cport = server.address().port;
  const live = fresh();
  writeBootstrap(live, { port: cport, key: server.launchKey });
  try {
    x = io();
    opened = [];
    assert.equal(await openRunning({ stateDir: live, open: async (f) => (opened.push(f), { ok: true, command: "open" }), ...x }), 0);
    assert.match(x.o.out, new RegExp(`Opened Studio Console in your browser \\(http://127\\.0\\.0\\.1:${cport}\\)`));
    assert.equal(opened.length, 1);
    // The opener gets the launch file's path; the ticket is only inside the file.
    assert.match(opened[0], /\/console\/open-[0-9a-f]{32}\.html$/);
    assert.equal(opened[0], join(live, "console", opened[0].split("/").pop()));
    assert.doesNotMatch(opened[0], /\?t=|\d{13}\./);
    assert.equal(mode(opened[0]), 0o600);
    assert.equal(statSync(opened[0]).uid, process.getuid());
    const page = readFileSync(opened[0], "utf8");
    const link = new RegExp(`http://127\\.0\\.0\\.1:${cport}/\\?t=\\d{13}\\.[0-9a-f]{32}\\.[0-9a-f]{64}`).exec(page)[0];
    assert.ok(opened[0].endsWith(`open-${link.split("?t=")[1].split(".")[1]}.html`), "named after the ticket's nonce");
    assert.ok(!page.includes(server.launchKey) && !x.o.out.includes(server.launchKey) && !x.o.out.includes(link), "the key and the ticket are not printed");
    // the ticket signs in, once, and its launch file is deleted when it is used
    server.onTicketUsed = (nonceUsed) => removeLaunchFile(live, nonceUsed);
    const use = (path) => new Promise((resolve) => http.get({ host: "127.0.0.1", port: cport, path, headers: { Host: `127.0.0.1:${cport}` } }, (res) => { res.resume(); resolve(res.statusCode); }));
    const path = link.slice(`http://127.0.0.1:${cport}`.length);
    assert.equal(await use(path), 303);
    assert.ok(!existsSync(opened[0]), "deleted after the sign-in");
    assert.equal(await use(path), 401, "a second redemption fails");
    // no browser could be started: the link goes to an interactive terminal only, and the file is deleted
    x = io();
    opened = [];
    assert.equal(await openRunning({ stateDir: live, isTTY: true, open: async (f) => (opened.push(f), { ok: false, command: null }), ...x }), 0);
    assert.match(x.o.out, /Could not open a browser\. Open this one-time link within a minute:\nhttp:\/\/127\.0\.0\.1:\d+\/\?t=/);
    assert.ok(!existsSync(opened[0]));
    x = io();
    opened = [];
    assert.equal(await openRunning({ stateDir: live, isTTY: false, open: async (f) => (opened.push(f), { ok: false, command: null }), ...x }), 1);
    assert.doesNotMatch(x.o.out + x.o.err, /\?t=/, "never into a pipe or a log");
    assert.match(x.o.err, /Could not open a browser\. Run studio console open in an interactive terminal/);
    assert.ok(!existsSync(opened[0]));
    // a launch file cannot be written (the folder became unsafe after the check): nothing is opened
    chmodSync(join(live, "console"), 0o700);
    const saved = process.getuid;
    let calls = 0;
    x = io();
    try {
      assert.equal(await openRunning({ stateDir: live, alive: () => true, identify: async () => ((process.getuid = () => saved.call(process) + 1), true), open: async () => (calls++, { ok: true }), ...x }), 1);
    } finally {
      process.getuid = saved;
    }
    assert.equal(calls, 0);
    assert.match(x.o.err, /not owned by this user/);
  } finally {
    server.close();
  }
});

test("node dashboard/console-session.js: usage, a relative state dir, no Console running", () => {
  const run = (args, env = {}) => spawnSync(process.execPath, [join(ROOT, "dashboard", "console-session.js"), ...args], { encoding: "utf8", env: { PATH: process.env.PATH, HOME: base, ...env } });
  assert.equal(run([]).status, 2);
  assert.equal(run(["open", "extra"]).status, 2);
  const rel = run(["open"], { STUDIO_STATE_DIR: "relative" });
  assert.equal(rel.status, 1);
  assert.match(rel.stderr, /must be an absolute path/);
  const none = run(["open"], { STUDIO_STATE_DIR: fresh() });
  assert.equal(none.status, 1);
  assert.match(none.stderr, /No Studio Console is running/);
});

test("studio console open and --no-open through bin/studio", () => {
  const env = { PATH: process.env.PATH, HOME: base, STUDIO_CONFIG_FILE: join(base, "none.env"), STUDIO_STATE_DIR: fresh() };
  const studio = (args) => spawnSync(join(ROOT, "bin", "studio"), args, { encoding: "utf8", env });
  const none = studio(["console", "open"]);
  assert.equal(none.status, 1);
  assert.match(none.stdout + none.stderr, /No Studio Console is running for this user/);
  assert.equal(studio(["console", "open", "now"]).status, 2);
  const bad = studio(["console", "--bogus"]);
  assert.equal(bad.status, 2);
  assert.match(bad.stdout + bad.stderr, /usage: studio console \[--port N\] \[--no-open\] \| studio console open/);
  const help = studio(["help"]).stdout;
  assert.match(help, /console open: sign a browser in to the running Console/);
  const src = readFileSync(join(ROOT, "bin", "studio"), "utf8");
  assert.match(src, /--no-open\) open=0 ;;/);
  assert.match(src, /\[ "\$open" = 1 \] \|\| STUDIO_CONSOLE_OPEN=0/);
});

test("the Console process writes the session file when it listens and removes it when it stops", async () => {
  const state = fresh();
  writeLaunchFile(state, `http://127.0.0.1:1/?t=${makeTicket(KEY, Date.now(), "0".repeat(32))}`);
  const port = await freePort();
  const stub = join(base, `studio-stub-${n}`);
  writeFileSync(stub, "#!/bin/sh\nexit 0\n");
  chmodSync(stub, 0o755);
  const child = spawn(process.execPath, [join(ROOT, "dashboard", "server.js")], {
    env: { PATH: process.env.PATH, HOME: base, STUDIO_STATE_DIR: state, STUDIO_DASHBOARD_PORT: String(port), STUDIO_BIN: stub, STUDIO_CONFIG_FILE: join(base, "none.env") },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let out = "";
  child.stdout.setEncoding("utf8").on("data", (c) => (out += c));
  try {
    for (let i = 0; i < 100 && !out.includes("Press Ctrl-C"); i++) await new Promise((r) => setTimeout(r, 50));
    assert.match(out, new RegExp(`Studio Console: open http://127\\.0\\.0\\.1:${port}/\\?k=[0-9a-f]{48}`));
    assert.match(out, /To open it signed in from another terminal: studio console open/);
    const { record } = readBootstrap(state);
    assert.equal(record.port, port);
    assert.equal(record.pid, child.pid);
    assert.ok(out.includes(record.key), "the same key as the printed link");
    assert.equal(mode(sessionFile(state)), 0o600);
    const x = io();
    const opened = [];
    // A leftover launch file from an earlier run was removed at start.
    assert.ok(!existsSync(join(state, "console", `open-${"0".repeat(32)}.html`)));
    assert.equal(await openRunning({ stateDir: state, open: async (f) => (opened.push(f), { ok: true }), ...x }), 0);
    assert.equal(opened.length, 1);
    assert.ok(existsSync(opened[0]));
    assert.ok(!out.includes("Could not open a browser"), "stdout is not a terminal: no browser was started");
  } finally {
    const exited = new Promise((r) => child.on("exit", r));
    child.kill("SIGTERM");
    await exited;
  }
  assert.deepEqual(readBootstrap(state), { missing: true }, "removed on exit");
  assert.deepEqual(readdirSync(join(state, "console")), [], "launch files removed on exit");
});

test("a shadow studio_session cookie (set from another loopback port) does not sign the Director out", async () => {
  const server = createServer({ studioBin: "/bin/false", harnessStatus: async () => null });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const port = server.address().port;
  const get = (path, headers = {}) =>
    new Promise((resolve, reject) => {
      const req = http.request({ host: "127.0.0.1", port, path, headers: { Host: `127.0.0.1:${port}`, ...headers } }, (res) => {
        res.resume();
        res.on("end", () => resolve({ status: res.statusCode, headers: res.headers }));
      });
      req.on("error", reject);
      req.end();
    });
  try {
    const signIn = await get(`/?k=${server.launchKey}`);
    const valid = /^studio_session=([0-9a-f]{64});/.exec(signIn.headers["set-cookie"][0])[1];
    const shadow = "0".repeat(64);
    const status = async (cookie) => (await get("/settings", { Cookie: cookie })).status;
    const signedIn = async (cookie) => (await status(cookie)) !== 401;
    assert.equal(await status(""), 401, "no cookie: not signed in");
    assert.equal(await signedIn(`studio_session=${valid}`), true);
    assert.equal(await signedIn(`studio_session=${shadow}; studio_session=${valid}`), true, "the shadow first");
    assert.equal(await signedIn(`studio_session=${valid}; studio_session=${shadow}`), true, "the shadow last");
    assert.equal(await signedIn(`other=1; studio_session=; studio_session=${shadow}; studio_session=${valid}`), true, "empty values are skipped");
    assert.equal(await signedIn(`studio_session=${shadow}`), false, "only a shadow");
    assert.equal(await signedIn(`${Array.from({ length: 8 }, () => `studio_session=${shadow}`).join("; ")}; studio_session=${valid}`), false, "at most 8 values are tried");
  } finally {
    server.closeAllConnections?.();
    await new Promise((r) => server.close(r));
  }
});
