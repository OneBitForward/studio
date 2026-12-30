// Remote access over Tailscale, the pure parts and the commands (lib/console-remote.js): the stored settings,
// what a request must carry, `tailscale status --json` and `tailscale serve status --json` (fixtures with
// anonymised values), the doctor findings, and `studio console remote on|off|status` against a stub tailscale
// binary. No test runs the real tailscale or touches the real state folder.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  NAME_RE, REMOTE_FILE, SEP, TAILSCALE_PATHS, consoleHandlers, createRemoteReader, doctorFindings, doctorLine, findTailscale, isRemoteHost, liveCheck, main, normIp,
  othersOn443, ourHandler, parseStatus, readRemote, remoteFile, remoteIdentity, removeRemote, serveEmpty, serveProblems, sourceAddress, validRemote, writeRemote,
} from "../lib/console-remote.js";
import { LOGIN, NAME, PHONE, PORT, SERVER, TABLET, ours, peer, settings, status, stubTailscale } from "./console-remote-fixtures.js";

// reEscape S: S as a literal inside a regular expression.
const reEscape = (s) => s.replace(/[\\^$.*+?()[\]{}|/-]/g, "\\$&");

const STUDIO = resolve("bin/studio");
let base;
before(() => {
  base = mkdtempSync(join(tmpdir(), "studio-remote-cli-"));
  chmodSync(base, 0o700);
});
after(() => rmSync(base, { recursive: true, force: true }));
let n = 0;
const freshState = () => {
  const d = join(base, `s${++n}`);
  mkdirSync(d, { mode: 0o700 });
  return d;
};
const mode = (p) => statSync(p).mode & 0o777;

// ---------- the stored settings ----------

test("validRemote: the fixed shape only; names, logins, IDs and addresses are checked", () => {
  assert.deepEqual(validRemote(settings()), settings());
  for (const bad of [
    null, [], {}, settings({ v: 2 }), settings({ name: "studio-mac.example.com" }), settings({ name: "Studio-Mac.example-tailnet.ts.net" }), settings({ name: `x.${"a".repeat(64)}.ts.net` }),
    settings({ login: "" }), settings({ login: "a b@example.com" }), settings({ login: "a,b@example.com" }), settings({ login: "dírector@example.com" }), settings({ port: 0 }), settings({ port: "4317" }),
    settings({ at: "yesterday" }), settings({ devices: [] }), settings({ devices: Array.from({ length: 17 }, (_, i) => ({ ...PHONE, id: `n${i}`, name: `d${i}`, ips: [`100.64.1.${i}`] })) }),
    settings({ devices: [{ ...PHONE, id: "n-1" }] }), settings({ devices: [{ ...PHONE, name: "My Phone" }] }), settings({ devices: [{ ...PHONE, name: "<b>" }] }),
    settings({ devices: [{ ...PHONE, ips: [] }] }), settings({ devices: [{ ...PHONE, ips: ["100.64.0.300"] }] }), settings({ devices: [{ ...PHONE, ips: ["FD7A:115C:A1E0::A"] }] }),
    settings({ devices: [PHONE, PHONE] }), settings({ devices: [PHONE, { ...TABLET, ips: PHONE.ips }] }), settings({ devices: [PHONE, { ...TABLET, name: "phone" }] }),
  ]) assert.equal(validRemote(bad), null, JSON.stringify(bad));
  assert.ok(NAME_RE.test(NAME));
});

test("stored settings: 0600 in a 0700 folder, atomically; unsafe files are refused, never trusted", () => {
  const d = freshState();
  assert.deepEqual(readRemote(d), { missing: true });
  writeRemote(d, settings());
  assert.equal(mode(remoteFile(d)), 0o600);
  assert.equal(mode(join(d, "console")), 0o700);
  assert.deepEqual(readRemote(d), { settings: settings() });
  assert.throws(() => writeRemote(d, { ...settings(), port: -1 }), /invalid remote settings/);
  writeFileSync(remoteFile(d), "{ not json");
  assert.match(readRemote(d).invalid, /expected shape/);
  writeFileSync(remoteFile(d), JSON.stringify(settings()));
  chmodSync(remoteFile(d), 0o644);
  assert.match(readRemote(d).invalid, /other users can read it/);
  rmSync(remoteFile(d));
  symlinkSync(join(d, "elsewhere.json"), remoteFile(d));
  assert.match(readRemote(d).invalid, /symbolic link/);
  rmSync(remoteFile(d));
  mkdirSync(remoteFile(d));
  assert.match(readRemote(d).invalid, /regular file|cannot be read/);
  rmSync(remoteFile(d), { recursive: true });
  writeFileSync(remoteFile(d), "x".repeat(20_000), { mode: 0o600 });
  assert.match(readRemote(d).invalid, /too large/);
  assert.equal(removeRemote(d), true);
  assert.equal(removeRemote(d), false);
  const open = join(base, `open${++n}`);
  mkdirSync(join(open, "console"), { recursive: true });
  chmodSync(open, 0o755);
  assert.match(readRemote(open).invalid, /expected mode 700/);
  assert.match(readRemote("relative").invalid, /absolute/);
  assert.equal(createRemoteReader(null)(), null);
});

test("createRemoteReader: re-reads after at most two seconds, so off and a shorter list apply at once", () => {
  const d = freshState();
  let t = 1000;
  const read = createRemoteReader(d, { cacheMs: 60_000, now: () => t });
  assert.equal(read(), null);
  writeRemote(d, settings());
  assert.equal(read(), null, "cached");
  t += 2000;
  assert.deepEqual(read(), settings(), "a cache longer than two seconds is cut to two");
  removeRemote(d);
  t += 2000;
  assert.equal(read(), null);
  t -= 10_000;
  writeRemote(d, settings());
  assert.deepEqual(read(), settings(), "a clock that went back reads again");
});

// ---------- what a request carries ----------

test("isRemoteHost: the stored name with or without :443, nothing else", () => {
  assert.ok(isRemoteHost(NAME, NAME));
  assert.ok(isRemoteHost(`${NAME}:443`, NAME));
  assert.ok(isRemoteHost(NAME.toUpperCase(), NAME), "Host names are case-insensitive");
  for (const h of [`${NAME}:8443`, `${NAME}.`, `evil.${NAME}`, `other.example-tailnet.ts.net`, "studio-mac", "127.0.0.1:4317", "", undefined, `${NAME} `]) assert.ok(!isRemoteHost(h, NAME), String(h));
  assert.ok(!isRemoteHost(NAME, "not a name"));
});

test("sourceAddress: the LAST X-Forwarded-For entry (Serve's own), never the first", () => {
  assert.equal(sourceAddress("100.64.0.10"), "100.64.0.10");
  assert.equal(sourceAddress("203.0.113.9, 100.64.0.10"), "100.64.0.10");
  assert.equal(sourceAddress("100.64.0.10, 203.0.113.9"), "203.0.113.9");
  assert.equal(sourceAddress("FD7A:115C:A1E0::A"), "fd7a:115c:a1e0::a");
  assert.equal(sourceAddress("::ffff:100.64.0.10"), "100.64.0.10");
  for (const x of [undefined, "", "unknown", "100.64.0.10, ", "100.64.0.10:5000", ["100.64.0.10"], "1".repeat(2000)]) assert.equal(sourceAddress(x), null, String(x));
  assert.equal(normIp(42), null);
});

test("normIp: every spelling of one address is one string (RFC 5952 for IPv6, mapped IPv4 as IPv4, no zone)", () => {
  const same = {
    "fd7a:115c:a1e0::a": ["fd7a:115c:a1e0::a", "FD7A:115C:A1E0::A", "fd7a:115c:a1e0:0:0:0:0:a", "fd7a:115c:a1e0:0000:0000:0000:0000:000a", "fd7a:115c:a1e0::0:a", "fd7a:115c:a1e0:0::a", "[fd7a:115c:a1e0::a]", " fd7a:115c:a1e0::a ", "fd7a:115c:a1e0::a%utun4"],
    "100.64.0.10": ["100.64.0.10", "::ffff:100.64.0.10", "::FFFF:100.64.0.10", "0:0:0:0:0:ffff:100.64.0.10", "::ffff:6440:a", "0000:0000:0000:0000:0000:FFFF:6440:000A"],
    "1:0:0:1::1": ["1:0:0:1:0:0:0:1", "1::1:0:0:0:1"],
    "1::2:0:0:3:4": ["1:0:0:2:0:0:3:4"],
    "1:2:3:4:5:6:7:8": ["1:2:3:4:5:6:7:8", "01:02:03:04:05:06:07:08"],
    "1:0:2:3:4:5:6:7": ["1:0:2:3:4:5:6:7", "1::2:3:4:5:6:7"],
    "::": ["::", "0:0:0:0:0:0:0:0"],
    "::1": ["::1", "0:0:0:0:0:0:0:1"],
    "1::": ["1:0:0:0:0:0:0:0"],
    "::102:304": ["::1.2.3.4"],
    "64:ff9b::6440:a": ["64:ff9b::100.64.0.10"],
  };
  for (const [want, spellings] of Object.entries(same)) for (const x of spellings) assert.equal(normIp(x), want, x);
  for (const x of ["", "1::2::3", "1:2:3:4:5:6:7:8:9", "12345::1", "::ffff:256.1.1.1", "100.64.0.010", "100.64.0", "fd7a::g", "[fd7a::1", "%en0", null]) assert.equal(normIp(x), null, String(x));
  // The stored form must be the canonical one, and a request in another spelling matches it.
  assert.equal(validRemote(settings({ devices: [{ ...PHONE, ips: ["FD7A:115C:A1E0::A"] }] })), null);
  assert.equal(validRemote(settings({ devices: [{ ...PHONE, ips: ["::ffff:100.64.0.10"] }] })), null);
  const s = validRemote(settings({ devices: [{ ...PHONE, ips: ["fd7a:115c:a1e0::a"] }] }));
  for (const xff of ["fd7a:115c:a1e0:0:0:0:0:a", "FD7A:115C:A1E0::000A", "fd7a:115c:a1e0::a%utun4"]) assert.equal(remoteIdentity({ "tailscale-user-login": LOGIN, "x-forwarded-for": xff }, s)?.device.name, "phone", xff);
  assert.equal(remoteIdentity({ "tailscale-user-login": LOGIN, "x-forwarded-for": "fd7a:115c:a1e0::b" }, s), null);
  // parseStatus stores what Tailscale reports in the same canonical form.
  const st = parseStatus(status({ peers: [peer({ ...PHONE, ips: ["100.64.0.10", "FD7A:115C:A1E0:0:0:0:0:A"] })] }));
  assert.deepEqual(st.devices.find((d) => d.name === "phone").ips, ["100.64.0.10", "fd7a:115c:a1e0::a"]);
});

test("remoteIdentity: the exact login AND an allowlisted device's address; the live check can veto", () => {
  const s = settings({ devices: [PHONE, TABLET] });
  const h = (login, xff) => ({ "tailscale-user-login": login, "x-forwarded-for": xff });
  assert.deepEqual(remoteIdentity(h(LOGIN, PHONE.ips[0]), s), { login: LOGIN, device: { id: PHONE.id, name: "phone" }, ip: PHONE.ips[0] });
  assert.equal(remoteIdentity(h(LOGIN, TABLET.ips[1]), s).device.name, "tablet", "IPv6 too");
  assert.equal(remoteIdentity(h(LOGIN.toUpperCase(), PHONE.ips[0]), s), null, "case-sensitive");
  assert.equal(remoteIdentity(h(`${LOGIN}, ${LOGIN}`, PHONE.ips[0]), s), null, "a repeated header");
  assert.equal(remoteIdentity(h(undefined, PHONE.ips[0]), s), null);
  assert.equal(remoteIdentity(h(LOGIN, SERVER.ips[0]), s), null, "not on the list");
  assert.equal(remoteIdentity(h(LOGIN, `${PHONE.ips[0]}, ${SERVER.ips[0]}`), s), null, "a forged first entry is ignored");
  assert.equal(remoteIdentity(h(LOGIN, undefined), s), null);
  assert.equal(remoteIdentity(h(LOGIN, PHONE.ips[0]), null), null);
  assert.equal(remoteIdentity(null, s), null);
  assert.equal(remoteIdentity(h(LOGIN, PHONE.ips[0]), s, { allowed: () => false }), null);
});

// ---------- tailscale status --json ----------

test("parseStatus: the Director's untagged devices only; tagged nodes and other users are not candidates", () => {
  const st = parseStatus(status());
  assert.equal(st.running, true);
  assert.equal(st.name, NAME);
  assert.equal(st.login, LOGIN);
  assert.equal(st.selfTagged, false);
  assert.deepEqual(st.devices.map((d) => d.name), ["phone", "tablet", "build-server"]);
  assert.deepEqual(st.devices[0], { id: PHONE.id, name: "phone", os: "iOS", online: true, ips: PHONE.ips, tagged: false, mine: true });
  assert.ok(st.peers.find((p) => p.name === "ci-runner").tagged);
  assert.equal(st.peers.find((p) => p.name === "guest-laptop").mine, false);
  assert.equal(parseStatus(status({ backend: "Stopped" })).running, false);
  assert.equal(parseStatus(status({ selfTags: ["tag:server"] })).selfTagged, true);
  assert.equal(parseStatus(null), null);
  assert.equal(parseStatus({}), null);
  const odd = parseStatus({ Self: { DNSName: "x.example.com." }, Peer: { a: null, b: { ID: "bad id!", DNSName: 3, TailscaleIPs: ["nope"] } } });
  assert.equal(odd.name, null);
  assert.equal(odd.login, null);
  assert.deepEqual(odd.devices, []);
});

test("liveCheck: a stored device is let in only while it exists, is still the Director's and keeps its addresses", () => {
  const s = settings({ devices: [PHONE, TABLET] });
  const ok = liveCheck(s, parseStatus(status()));
  assert.equal(ok({ id: PHONE.id }, PHONE.ips[0]), true);
  const gone = liveCheck(s, parseStatus(status({ peers: [peer(TABLET)] })));
  assert.equal(gone({ id: PHONE.id }, PHONE.ips[0]), false, "removed from the tailnet");
  const reused = liveCheck(s, parseStatus(status({ peers: [peer({ ...SERVER, ips: [PHONE.ips[0], "fd7a:115c:a1e0::f"] })] })));
  assert.equal(reused({ id: PHONE.id }, PHONE.ips[0]), false, "its address now belongs to another node");
  const moved = liveCheck(s, parseStatus(status({ peers: [peer({ ...PHONE, ips: [PHONE.ips[0], "fd7a:115c:a1e0::99"] })] })));
  assert.equal(moved({ id: PHONE.id }, PHONE.ips[0]), false, "changed addresses");
  const someoneElse = liveCheck(s, parseStatus(status({ peers: [peer(PHONE, { userId: 3003 })] })));
  assert.equal(someoneElse({ id: PHONE.id }, PHONE.ips[0]), false, "now another user's");
  assert.equal(liveCheck(null, {}), null);
});

// ---------- tailscale serve status --json ----------

test("serveProblems: exactly one handler <name>:443 / -> the Console on 127.0.0.1; everything else is named", () => {
  assert.deepEqual(serveProblems(ours(), { name: NAME, port: PORT }), []);
  assert.deepEqual(serveProblems({ ...ours(), AllowFunnel: {}, Services: {}, Foreground: {} }, { name: NAME, port: PORT }), [], "empty sections are fine");
  const cases = [
    [{ ...ours(), TCP: { 443: { HTTPS: true }, 22: { TCPForward: "127.0.0.1:22" } } }, /a listener on port 22/],
    [{ ...ours(), TCP: { 443: { HTTPS: true, TCPForward: "127.0.0.1:4317" } } }, /port 443 also has TCPForward set/],
    [{ ...ours(), TCP: { 443: { HTTPS: true, TerminateTLS: NAME } } }, /TerminateTLS/],
    [{ ...ours(), TCP: { 443: { HTTP: true } } }, /not an HTTPS listener/],
    [{ ...ours(), TCP: { 443: { HTTPS: true }, 80: { HTTP: true } } }, /a listener on port 80/],
    [{ ...ours(), Web: { ...ours().Web, [`${NAME}:8443`]: { Handlers: { "/": { Proxy: "http://127.0.0.1:3000" } } } } }, /a web handler for .*:8443/],
    [{ ...ours(), Web: { [`${NAME}:443`]: { Handlers: { "/": { Proxy: `http://127.0.0.1:${PORT}` }, "/files": { Path: "/tmp" } } } } }, /a handler at path \/files/],
    [{ ...ours(), Web: { [`${NAME}:443`]: { Handlers: { "/": { Proxy: "http://127.0.0.1:3000" } } } } }, /does not forward to http:\/\/127\.0\.0\.1:49999/],
    [{ ...ours(), Web: { [`${NAME}:443`]: { Handlers: { "/": { Proxy: `http://127.0.0.1:${PORT}`, AcceptAppCaps: ["example.com/cap/x"] } } } } }, /AcceptAppCaps set \(app capabilities\)/],
    [{ ...ours(), Web: { [`${NAME}:443`]: { Handlers: { "/": { Text: "hi" } } } } }, /does not forward/],
    [{ ...ours(), Web: { [`${NAME}:443`]: { Handlers: {} } } }, /no handler at \//],
    [{ ...ours(), AllowFunnel: { [`${NAME}:443`]: true } }, /Funnel \(public internet access\) is on/],
    [{ ...ours(), Services: { "svc:web": { TCP: {} } } }, /Tailscale Services are configured \(svc:web\)/],
    [{ ...ours(), Foreground: { abc: ours() } }, /a foreground serve session/],
    [{ ...ours(), Future: { x: 1 } }, /an unknown serve setting \(Future\)/],
    [{}, /no HTTPS listener on port 443/],
    [{ TCP: "x", Web: 3 }, /unreadable TCP section/],
    [null, /could not be read/],
    [ours(PORT, "other.example-tailnet.ts.net"), /a web handler for other\.example-tailnet\.ts\.net:443/],
  ];
  for (const [cfg, want] of cases) assert.match(serveProblems(cfg, { name: NAME, port: PORT }).join("; "), want, JSON.stringify(cfg));
  assert.ok(serveEmpty({}));
  assert.ok(serveEmpty({ TCP: {}, Web: null }));
  assert.ok(!serveEmpty(ours()));
  assert.ok(ourHandler(ours(), NAME, PORT));
  assert.ok(!ourHandler(ours(3000), NAME, PORT));
  assert.ok(!ourHandler({}, NAME, PORT));
});

test("consoleHandlers: anything anywhere that forwards to the Console's port", () => {
  assert.deepEqual(consoleHandlers(ours(), PORT), [`Web ${NAME}:443 Handlers /`]);
  assert.deepEqual(consoleHandlers(ours(3000), PORT), []);
  assert.deepEqual(consoleHandlers({ TCP: { 9000: { TCPForward: `localhost:${PORT}` } } }, PORT), ["TCP 9000"]);
  assert.deepEqual(consoleHandlers({ Services: { "svc:x": { Web: { "x:443": { Handlers: { "/": { Proxy: String(PORT) } } } } } } }, PORT), ["Services svc:x Web x:443 Handlers /"]);
  assert.deepEqual(consoleHandlers({ Foreground: { s: { Web: { [`${NAME}:8443`]: { Handlers: { "/a": { Proxy: `https+insecure://127.0.0.1:${PORT}/a` } } } } } } }, PORT).length, 1);
  assert.deepEqual(consoleHandlers({ Web: { "x:443": { Handlers: { "/": { Proxy: `http://example.com:${PORT}` } } } } }, PORT), [], "another host is not the Console");
  assert.deepEqual(consoleHandlers(null, PORT), []);
});

// ---------- doctor ----------

const find = (fs, kind) => fs.filter((f) => f.kind === kind);
test("doctor: remote on needs exactly the Console's handler, Tailscale running and the same name; devices are warned about", () => {
  const st = parseStatus(status());
  const on = { stored: { settings: settings() }, port: PORT, bin: "/x/tailscale", status: st, serve: ours() };
  let f = doctorFindings(on);
  assert.deepEqual(find(f, "main").map((x) => [x.status, x.title]), [["pass", `remote access is on: https://${NAME}/ for phone`]]);
  assert.deepEqual(find(f, "unlisted").map((x) => [x.status, x.title]), [["info", "2 other devices of yours are not allowed to use the Console (this is the safe default): tablet, build-server. To allow one, run studio console remote on again."]], "one combined information line for the untagged devices of the Director that are not listed; tagged and other users' nodes are not");
  assert.doesNotMatch(find(f, "unlisted")[0].title, /tag servers/);
  assert.deepEqual(find(f, "stale"), []);
  f = doctorFindings({ ...on, serve: { ...ours(), AllowFunnel: { [`${NAME}:443`]: true } } });
  assert.equal(find(f, "main")[0].status, "fail");
  assert.match(find(f, "main")[0].title, /not exactly the Console's one handler: Funnel/);
  assert.match(doctorFindings({ ...on, serve: null })[0].title, /could not be read/);
  assert.match(doctorFindings({ ...on, status: parseStatus(status({ selfName: "renamed.example-tailnet.ts.net" })) })[0].title, /name is now renamed\.example-tailnet\.ts\.net, not the stored/);
  assert.match(doctorFindings({ ...on, port: 4999 })[0].title, /set up for port 49999, but the Console's port is 4999/);
  assert.deepEqual(doctorFindings({ ...on, status: parseStatus(status({ backend: "Stopped" })) }).map((x) => [x.status, x.title]), [["fail", "remote access is on, but Tailscale is not running"]]);
  assert.deepEqual(doctorFindings({ ...on, status: null }).map((x) => x.status), ["fail"]);
  assert.deepEqual(doctorFindings({ ...on, bin: null }).map((x) => x.title), ["remote access is on, but Tailscale is not installed"]);
  // A listed device that is gone, or changed its addresses: a warning (and the Console refuses it).
  const two = { ...on, stored: { settings: settings({ devices: [PHONE, TABLET] }) } };
  f = doctorFindings({ ...two, status: parseStatus(status({ peers: [peer({ ...PHONE, ips: ["100.64.0.99", PHONE.ips[1]] })] })) });
  assert.deepEqual(find(f, "stale").map((x) => [x.name, x.title]), [
    ["phone", "the allowed device phone has other tailnet addresses than when it was chosen"],
    ["tablet", "the allowed device tablet no longer exists as your device on this tailnet"],
  ]);
});

test("doctor: remote off fails when any serve handler points at the Console's port; an unusable file fails", () => {
  const off = { stored: { missing: true }, port: PORT, bin: "/x/tailscale", status: parseStatus(status()), serve: {} };
  assert.deepEqual(doctorFindings(off).map((x) => [x.kind, x.status]), [["main", "pass"]]);
  assert.match(doctorFindings({ ...off, serve: ours() })[0].title, /remote access is off, but Tailscale serve forwards to the Console's port 49999/);
  assert.equal(doctorFindings({ ...off, serve: ours() })[0].status, "fail");
  const other = doctorFindings({ ...off, serve: ours(3000) });
  assert.deepEqual(other.map((x) => [x.kind, x.status]), [["main", "warn"]], "another port is not the Console, but something is shared");
  assert.match(other[0].title, new RegExp(`remote access is off, but this machine shares something else over Tailscale: a listener on port 443; a web handler for ${reEscape(NAME)}:443`));
  const funnel = doctorFindings({ ...off, serve: { AllowFunnel: { [`${NAME}:8443`]: true } } });
  assert.equal(funnel[0].status, "warn");
  assert.match(funnel[0].title, /shares something else over Tailscale: Funnel \(public internet access\) is on for .*:8443/);
  assert.equal(doctorFindings({ ...off, serve: { AllowFunnel: { [`${NAME}:443`]: false }, TCP: {}, Web: {} } })[0].status, "pass", "an empty or false setting shares nothing");
  for (const [serve, what] of [[{ Services: { "svc:x": {} } }, /Tailscale Services/], [{ Foreground: { s1: { TCP: { 8443: {} } } } }, /a foreground serve session/], [{ Future: { x: 1 } }, /an unknown serve setting \(Future\)/]]) {
    const f = doctorFindings({ ...off, serve });
    assert.equal(f[0].status, "warn", what.source);
    assert.match(f[0].title, what);
  }
  // The fail for the Console's port also names what else is shared, Funnel first.
  const both = doctorFindings({ ...off, serve: { ...ours(), AllowFunnel: { [`${NAME}:443`]: true } } });
  assert.deepEqual(both.map((x) => x.status), ["fail"]);
  assert.match(both[0].detail, /This machine also shares: Funnel \(public internet access\) is on for/);
  assert.equal(doctorFindings({ ...off, bin: null })[0].status, "info");
  assert.equal(doctorFindings({ ...off, serve: null })[0].status, "info");
  assert.deepEqual(doctorFindings({ ...off, stored: { invalid: "it is a symbolic link" } }).map((x) => [x.status, x.fix]), [["fail", "bin/studio console remote off"]]);
  const line = doctorLine({ kind: "main", status: "pass", name: "", title: `a\tb${SEP}c\nd`, fix: "", detail: "" });
  assert.deepEqual(line.split(SEP), ["main", "pass", "", "a b c d", "", ""], "one line, separator and control characters in values become spaces");
});

// ---------- the tailscale binary ----------

test("findTailscale: tailscale on an absolute PATH entry first, then the fixed app and package paths; never a setting", () => {
  const seen = [];
  const isExec = (p) => (seen.push(p), p === "/b/tailscale" || p === TAILSCALE_PATHS[1]);
  assert.equal(findTailscale({ env: { PATH: "rel:/a:/b", STUDIO_TAILSCALE: "/evil" }, isExec }), "/b/tailscale");
  assert.deepEqual(seen, ["/a/tailscale", "/b/tailscale"], "relative PATH entries are skipped");
  assert.equal(findTailscale({ env: { PATH: "/a" }, isExec }), "/usr/bin/tailscale");
  assert.equal(findTailscale({ env: {}, isExec: () => false }), null);
  assert.deepEqual(TAILSCALE_PATHS, ["/Applications/Tailscale.app/Contents/MacOS/Tailscale", "/usr/bin/tailscale"]);
  const d = freshState();
  const bin = stubTailscale(d);
  assert.equal(findTailscale({ env: { PATH: d } }), bin, "a real executable on PATH");
  assert.equal(findTailscale({ env: { PATH: join(d, "nothing") }, isExec: (p) => p === bin }), null, "only PATH and the fixed paths are looked at");
});

// ---------- the commands, against a stub tailscale ----------

const CLEAN_ENV = Object.fromEntries(Object.entries(process.env).filter(([k]) => !/^(CLAUDECODE|CLAUDE_CODE_|CODEX_|AI_AGENT|STUDIO_AGENT|CI$|GITHUB_ACTIONS)/.test(k)));
function world({ st = status(), serve = {}, extra = {} } = {}) {
  const dir = freshState();
  const stateDir = join(dir, "state");
  mkdirSync(stateDir, { mode: 0o700 });
  writeFileSync(join(dir, "ts.json"), JSON.stringify({ status: st, serve, ...extra }));
  const bin = stubTailscale(dir);
  const out = [];
  const err = [];
  // The first-use check's outside calls: by default a running Console that refuses the forged requests (403).
  const fetched = [];
  const run = (argv, { env, ...opts } = {}) => main(argv, {
    env: { ...CLEAN_ENV, STUDIO_STATE_DIR: stateDir, STUDIO_DASHBOARD_PORT: String(PORT), ...env }, out: (s) => out.push(s), err: (s) => err.push(s), tailscale: bin, now: () => Date.parse("2026-12-29T10:00:00Z"), isTTY: false,
    fetch: async (url, headers) => (fetched.push({ url, headers }), 403), consoleUp: async () => true, ...opts,
  });
  const ts = () => JSON.parse(readFileSync(join(dir, "ts.json"), "utf8"));
  const calls = () => (existsSync(join(dir, "ts-calls.log")) ? readFileSync(join(dir, "ts-calls.log"), "utf8").trim().split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);
  return { dir, stateDir, bin, run, ts, calls, fetched, out: () => out.join(""), err: () => err.join("") };
}
const writes = (calls) => calls.filter((c) => !(c[0] === "status" || (c[0] === "serve" && c[1] === "status")));

test("remote on/off refuse in an agent or CI session before anything is read", async () => {
  for (const marker of ["CLAUDECODE", "CODEX_SANDBOX", "CI", "STUDIO_AGENT"]) {
    for (const cmd of [["on", "--device", "phone"], ["off"]]) {
      const w = world();
      assert.equal(await w.run(cmd, { env: { [marker]: "1" } }), 2, `${marker} ${cmd[0]}`);
      assert.match(w.err(), /refused: this looks like an agent or CI session/);
      assert.deepEqual(w.calls(), [], "tailscale was not even read");
      assert.ok(!existsSync(remoteFile(w.stateDir)));
    }
  }
});

test("remote on --device: stores the Director's login, the machine's name and each chosen device; then exactly one serve handler", async () => {
  const w = world();
  assert.equal(await w.run(["on", "--device", "phone", "--device", "build-server", "--device", "phone"]), 0, w.err());
  assert.deepEqual(readRemote(w.stateDir).settings, settings({ devices: [PHONE, SERVER], selfCheck: { ok: true, at: "2026-12-29T10:00:00.000Z" } }));
  assert.deepEqual(writes(w.calls()), [["serve", "--bg", "--https=443", `http://127.0.0.1:${PORT}`]], "--https on 443 only, never funnel, never --http");
  assert.deepEqual(serveProblems(w.ts().serve, { name: NAME, port: PORT }), []);
  assert.match(w.out(), new RegExp(`Remote access is on: https://${reEscape(NAME)}/\\nAllowed devices: phone, build-server`));
  // Again with another list: the handler is already exactly ours, so only the list changes.
  assert.equal(await w.run(["on", "--device", "tablet"]), 0, w.err());
  assert.deepEqual(readRemote(w.stateDir).settings.devices, [TABLET]);
  assert.equal(writes(w.calls()).length, 1, "serve was not run again");
});

test("remote on: the device pick is required; on a terminal it is a numbered list, with no default", async () => {
  const w = world();
  assert.equal(await w.run(["on"]), 2);
  assert.match(w.err(), /choose the devices that may use the Console with --device NAME .* phone, tablet, build-server/);
  assert.equal(await w.run(["on", "--device", "ci-runner"]), 2, "a tagged node is not a choice");
  assert.equal(await w.run(["on", "--device", "guest-laptop"]), 2, "another user's device is not a choice");
  assert.match(w.err(), /guest-laptop is not one of your untagged devices/);
  assert.equal(await w.run(["on", "--device"]), 2);
  assert.equal(await w.run(["on", "phone"]), 2);
  const prompts = [];
  for (const [answer, code] of [["", 2], ["all", 2], ["9", 2], ["0", 2]]) {
    assert.equal(await w.run(["on"], { isTTY: true, ask: async (p) => (prompts.push(p), answer) }), code, answer);
  }
  assert.ok(!existsSync(remoteFile(w.stateDir)), "nothing stored for a cancel or a bad answer");
  assert.deepEqual(writes(w.calls()), []);
  assert.equal(await w.run(["on"], { isTTY: true, ask: async () => "1, 2" }), 0, w.err());
  assert.match(w.out(), /1\. phone {2}\(iOS, online\)\n {2}2\. tablet {2}\(iOS, offline\)\n {2}3\. build-server {2}\(linux, online\)/);
  assert.match(prompts[0], /Type their numbers/);
  assert.deepEqual(readRemote(w.stateDir).settings.devices.map((d) => d.name), ["phone", "tablet"]);
});

test("remote on: refuses when the node has any other serve or funnel config, and says what to remove", async () => {
  for (const [serve, what] of [
    [{ TCP: { 8443: { HTTPS: true } }, Web: { [`${NAME}:8443`]: { Handlers: { "/": { Proxy: "http://127.0.0.1:3000" } } } } }, /a listener on port 8443; a web handler for .*:8443/],
    [{ ...ours(), AllowFunnel: { [`${NAME}:443`]: true } }, /Funnel/],
    [{ ...ours(3000) }, /does not forward to/],
    [{ TCP: { 22: { TCPForward: "127.0.0.1:22" } } }, /a listener on port 22/],
  ]) {
    const w = world({ serve });
    assert.equal(await w.run(["on", "--device", "phone"]), 2);
    assert.match(w.err(), what);
    assert.match(w.err(), /Remove them \(for example tailscale serve --https=<port> off, or tailscale serve reset/);
    assert.ok(!existsSync(remoteFile(w.stateDir)));
    assert.deepEqual(writes(w.calls()), [], "nothing was changed");
  }
});

test("remote on: Tailscale not running, tagged, unreadable or without other devices refuses; a failed apply rolls back", async () => {
  for (const [opts, want] of [
    [{ st: status({ backend: "NeedsLogin" }) }, /not running or not signed in/],
    [{ st: status({ selfTags: ["tag:server"] }) }, /this machine is tagged/],
    [{ st: status({ peers: [peer({ id: "nTAGGED1CNTRL", name: "ci", ips: ["100.64.0.20"] }, { tags: ["tag:ci"] })] }) }, /no other untagged device/],
    [{ extra: { statusFails: true } }, /status --json could not be read/],
    [{ extra: { serveFails: true } }, /serve status --json could not be read/],
    [{ st: { ...status(), User: {} } }, /login could not be read/],
    [{ st: status({ selfName: "studio-mac.example.com" }) }, /no ts\.net name/],
  ]) {
    const w = world(opts);
    assert.notEqual(await w.run(["on", "--device", "phone"]), 0);
    assert.match(w.err(), want);
    assert.ok(!existsSync(remoteFile(w.stateDir)));
  }
  const failed = world({ extra: { applyFails: true } });
  assert.equal(await failed.run(["on", "--device", "phone"]), 1);
  assert.match(failed.err(), /remote access stays off/);
  assert.ok(!existsSync(remoteFile(failed.stateDir)), "the stored settings were removed again");
  // serve applied something other than exactly the Console's handler: stored settings and the handler go.
  const odd = world({ extra: { applyShape: { TCP: { 443: { HTTPS: true } }, Web: { [`${NAME}:443`]: { Handlers: { "/": { Proxy: `http://127.0.0.1:${PORT}`, AcceptAppCaps: ["x"] } } } } } } });
  assert.equal(await odd.run(["on", "--device", "phone"]), 1);
  assert.match(odd.err(), /AcceptAppCaps/);
  assert.ok(!existsSync(remoteFile(odd.stateDir)));
  assert.deepEqual(writes(odd.calls()).at(-1), ["serve", "--https=443", "off"]);
  const noBin = world();
  assert.equal(await noBin.run(["on", "--device", "phone"], { find: () => null }), 1);
  assert.match(noBin.err(), /Tailscale is not installed/);
  const badPort = world();
  assert.equal(await badPort.run(["on", "--device", "phone"], { env: { STUDIO_DASHBOARD_PORT: "4317x" } }), 2);
  assert.equal(await badPort.run(["sideways"]), 2);
  assert.match(badPort.err(), /usage: studio console remote on/);
});

test("remote off: removes the stored settings first and exactly its own handler; other serve settings stay", async () => {
  const other = { [`${NAME}:8443`]: { Handlers: { "/": { Proxy: "http://127.0.0.1:3000" } } } };
  const w = world();
  assert.equal(await w.run(["on", "--device", "phone"]), 0, w.err());
  // Something else is added later (doctor fails on it); off must not take it away.
  const s = w.ts();
  s.serve.TCP["8443"] = { HTTPS: true };
  s.serve.Web = { ...s.serve.Web, ...other };
  writeFileSync(join(w.dir, "ts.json"), JSON.stringify(s));
  assert.equal(await w.run(["off"]), 0, w.err());
  assert.ok(!existsSync(remoteFile(w.stateDir)));
  assert.deepEqual(w.ts().serve, { TCP: { 8443: { HTTPS: true } }, Web: other }, "only the Console's handler was removed");
  assert.deepEqual(writes(w.calls()).at(-1), ["serve", "--https=443", "off"]);
  assert.match(w.out(), /no longer answers its ts\.net address/);
  // Again: nothing on, nothing to remove.
  const before = writes(w.calls()).length;
  assert.equal(await w.run(["off"]), 0);
  assert.match(w.out(), /Remote access was not on/);
  assert.equal(writes(w.calls()).length, before);
  // A 443 handler that is not the Console's is left as is.
  const foreign = world({ serve: ours(3000) });
  writeRemote(foreign.stateDir, settings());
  assert.equal(await foreign.run(["off"]), 0);
  assert.deepEqual(foreign.ts().serve, ours(3000));
  // A handler to the Console's port elsewhere (another port): off says so and fails.
  const elsewhere = world({ serve: { TCP: { 9000: { TCPForward: `127.0.0.1:${PORT}` } } } });
  assert.equal(await elsewhere.run(["off"]), 1);
  assert.match(elsewhere.err(), /still forwards to the Console's port \(49999\): TCP 9000/);
  const unreadable = world({ extra: { serveFails: true } });
  writeRemote(unreadable.stateDir, settings());
  assert.equal(await unreadable.run(["off"]), 1);
  assert.ok(!existsSync(remoteFile(unreadable.stateDir)), "the stored settings are removed even then");
  assert.equal(await unreadable.run(["off", "now"]), 2);
  const noBin = world();
  writeRemote(noBin.stateDir, settings());
  assert.equal(await noBin.run(["off"], { find: () => null }), 0);
  assert.ok(!existsSync(remoteFile(noBin.stateDir)));
});

test("remote off: finds the handler under the stored port and name; fails with \"still forwards\" when one remains", async () => {
  // The Console's port changed after on: the handler to the stored port is still removed.
  const moved = world();
  assert.equal(await moved.run(["on", "--device", "phone"]), 0, moved.err());
  assert.equal(await moved.run(["off"], { env: { STUDIO_DASHBOARD_PORT: String(PORT + 1) } }), 0, moved.err());
  assert.deepEqual(moved.ts().serve, { TCP: {}, Web: {} }, "the stored port's handler is gone");
  assert.match(moved.out(), new RegExp(`remove the serve handler https://${reEscape(NAME)}/ -> http://127\\.0\\.0\\.1:${PORT}`));
  assert.ok(!existsSync(remoteFile(moved.stateDir)));
  // The machine was renamed after on: the handler still sits under the stored name. off asks Tailscale to
  // remove it; if it is still there afterwards (the stub, like a real rename, keeps the old key), off fails
  // and says so, with the settings already gone so the Console answers 421.
  const renamed = world();
  assert.equal(await renamed.run(["on", "--device", "phone"]), 0, renamed.err());
  const s = renamed.ts();
  s.status = status({ selfName: "renamed.example-tailnet.ts.net" });
  writeFileSync(join(renamed.dir, "ts.json"), JSON.stringify(s));
  assert.equal(await renamed.run(["off"]), 1);
  assert.deepEqual(writes(renamed.calls()).at(-1), ["serve", "--https=443", "off"], "it tried");
  assert.match(renamed.err(), new RegExp(`Tailscale serve still forwards to the Console's port \\(${PORT}\\): Web ${reEscape(NAME)}:443 Handlers /`));
  assert.match(renamed.err(), /The Console already refuses those requests \(421\)/);
  assert.ok(!existsSync(remoteFile(renamed.stateDir)), "the settings stay removed");
  // Both changed, and the handler is left on the stored port: both ports are checked after.
  const both = world();
  assert.equal(await both.run(["on", "--device", "phone"]), 0, both.err());
  const b = both.ts();
  b.status = status({ selfName: "renamed.example-tailnet.ts.net" });
  writeFileSync(join(both.dir, "ts.json"), JSON.stringify(b));
  assert.equal(await both.run(["off"], { env: { STUDIO_DASHBOARD_PORT: String(PORT + 1) } }), 1);
  assert.match(both.err(), new RegExp(`still forwards to the Console's port \\(${PORT} or ${PORT + 1}\\)`));
  // serve --https=443 off itself fails: reported, and the handler that remains fails off.
  const stuck = world();
  assert.equal(await stuck.run(["on", "--device", "phone"]), 0, stuck.err());
  writeFileSync(join(stuck.dir, "ts.json"), JSON.stringify({ ...stuck.ts(), offFails: true }));
  assert.equal(await stuck.run(["off"]), 1);
  assert.match(stuck.err(), /tailscale serve --https=443 off failed \(exit 1\)/);
  assert.match(stuck.err(), /still forwards/);
  assert.ok(!existsSync(remoteFile(stuck.stateDir)));
});

// ---------- the first-use check ----------

const AT = "2026-12-29T10:00:00.000Z";
const connErr = (code) => Object.assign(new TypeError("fetch failed"), { cause: { code } });

test("first-use check: on sends two forged requests from this machine; both 403 is a pass, recorded", async () => {
  const w = world();
  assert.equal(await w.run(["on", "--device", "phone"]), 0, w.err());
  assert.deepEqual(w.fetched, [
    { url: `https://${NAME}/health`, headers: { "X-Forwarded-For": PHONE.ips[0] } },
    { url: `https://${NAME}/health`, headers: { "X-Forwarded-For": PHONE.ips[0], "Tailscale-User-Login": LOGIN } },
  ], "a forged address alone, then with a forged login; no cookie");
  assert.match(w.out(), /Checked: a forged device address is refused\.\nRemote access is on:/, "said before success is reported");
  assert.deepEqual(readRemote(w.stateDir).settings.selfCheck, { ok: true, at: AT });
  assert.ok(!(w.out() + w.err()).includes(PHONE.ips[0]), "no address in the output");
  assert.equal(await w.run(["status"]), 0);
  assert.match(w.out(), /First-use check: passed 2026-12-29: a forged device address is refused/);
});

test("first-use check: any answer but 403 turns remote access off at once and fails on", async () => {
  for (const answers of [[200, 403], [401, 403], [403, 200], [403, 401], [302, 403], [421, 421], [500, 403], [403, 404]]) {
    const w = world();
    const queue = [...answers];
    assert.equal(await w.run(["on", "--device", "phone"], { fetch: async () => queue.shift() }), 1, String(answers));
    assert.match(w.err(), new RegExp(`First-use check FAILED: .* answered ${answers.join(" and ")}, not 403\\. Tailscale passed a client-supplied address through to the Console, so remote access is being turned off now`));
    assert.match(w.err(), /Remote access is off\. Do not turn it on again/);
    assert.ok(!existsSync(remoteFile(w.stateDir)), "the settings are gone");
    assert.deepEqual(writes(w.calls()), [["serve", "--bg", "--https=443", `http://127.0.0.1:${PORT}`], ["serve", "--https=443", "off"]], "the same cleanup as off");
    assert.deepEqual(w.ts().serve, { TCP: {}, Web: {} });
    assert.doesNotMatch(w.out(), /Remote access is on/);
  }
});

test("first-use check: no connection, TLS, a timeout, no Console or this machine on the list leave it on with a warning", async () => {
  const cases = [
    [{ fetch: async () => { throw connErr("ECONNREFUSED"); } }, /could not be reached from this machine \(ECONNREFUSED\)/],
    [{ fetch: async () => { throw connErr("UNABLE_TO_VERIFY_LEAF_SIGNATURE"); } }, /\(UNABLE_TO_VERIFY_LEAF_SIGNATURE\)/],
    [{ fetch: async () => { throw Object.assign(new Error("timed out"), { name: "TimeoutError" }); } }, /\(TimeoutError\)/],
    [{ consoleUp: async () => false }, new RegExp(`the Console is not running on port ${PORT} \\(start it with studio console\\)`)],
  ];
  for (const [opts, why] of cases) {
    const w = world();
    assert.equal(await w.run(["on", "--device", "phone"], opts), 0, w.err());
    assert.match(w.err(), /Warning: the first-use check could not run: /);
    assert.match(w.err(), why);
    assert.match(w.err(), /Remote access stays on; run studio console remote status --check/);
    assert.deepEqual(readRemote(w.stateDir).settings.selfCheck, { ok: null, at: AT });
    assert.deepEqual(serveProblems(w.ts().serve, { name: NAME, port: PORT }), [], "the handler stays");
    assert.match(w.out(), /Remote access is on/);
    assert.equal(await w.run(["status"]), 0);
    assert.match(w.out(), /First-use check: could not run \(2026-12-29\); studio console remote status --check repeats it/);
    assert.match(w.out(), /WARN {2}remote access is on, but its first-use check has not passed \(it could not run\)/);
  }
  // A 403 and a failure to connect: not a pass, not a failure.
  const mixed = world();
  const q = [403, "x"];
  assert.equal(await mixed.run(["on", "--device", "phone"], { fetch: async () => { const v = q.shift(); if (v === "x") throw connErr("ECONNRESET"); return v; } }), 0);
  assert.equal(readRemote(mixed.stateDir).settings.selfCheck.ok, null);
  // This machine is itself on the list (its own address): skipped as could not run, nothing sent.
  const st = status();
  st.Self.TailscaleIPs = [PHONE.ips[0], ...st.Self.TailscaleIPs];
  const self = world({ st });
  assert.equal(await self.run(["on", "--device", "phone"]), 0, self.err());
  assert.match(self.err(), /could not run: this machine is itself on the device list/);
  assert.deepEqual(self.fetched, []);
  assert.equal(readRemote(self.stateDir).settings.selfCheck.ok, null);
  // No Console: nothing is sent either. The default check finds none without a session file.
  const none = world();
  assert.equal(await none.run(["on", "--device", "phone"], { consoleUp: undefined }), 0, none.err());
  assert.match(none.err(), /the Console is not running on port/);
  assert.deepEqual(none.fetched, []);
  // Turned off while the check ran: its result is not written, so nothing is revived.
  const gone = world();
  assert.equal(await gone.run(["on", "--device", "phone"], { consoleUp: async () => (removeRemote(gone.stateDir), true) }), 0);
  assert.ok(!existsSync(remoteFile(gone.stateDir)));
});

test("first-use check: status --check repeats it (the Director's: refused for agents), records it, and a failure turns it off", async () => {
  const w = world();
  assert.equal(await w.run(["status", "--check"]), 1);
  assert.match(w.err(), /remote access is not on, so there is nothing to check/);
  assert.equal(await w.run(["on", "--device", "phone"], { consoleUp: async () => false }), 0);
  assert.equal(readRemote(w.stateDir).settings.selfCheck.ok, null);
  const at = readRemote(w.stateDir).settings.at;
  for (const marker of ["CLAUDECODE", "STUDIO_AGENT", "CI"]) {
    const sent = w.fetched.length;
    assert.equal(await w.run(["status", "--check"], { env: { [marker]: "1" } }), 2);
    assert.match(w.err(), /The first-use check refused: this looks like an agent or CI session/);
    assert.equal(w.fetched.length, sent);
  }
  assert.equal(readRemote(w.stateDir).settings.selfCheck.ok, null);
  assert.equal(await w.run(["status", "--check"], { now: () => Date.parse("2026-12-30T08:00:00Z") }), 0, w.err());
  assert.deepEqual(readRemote(w.stateDir).settings.selfCheck, { ok: true, at: "2026-12-30T08:00:00.000Z" });
  assert.equal(readRemote(w.stateDir).settings.at, at, "the same remote on: its sessions stay valid");
  assert.match(w.out(), /First-use check: passed 2026-12-30/);
  assert.equal(await w.run(["status", "--check", "x"]), 2);
  assert.equal(await w.run(["status", "--check"], { fetch: async () => 200 }), 1);
  assert.match(w.err(), /First-use check FAILED/);
  assert.ok(!existsSync(remoteFile(w.stateDir)));
  assert.deepEqual(writes(w.calls()).at(-1), ["serve", "--https=443", "off"]);
  // Settings stored without a check (as before this check existed) say so.
  const old = world({ serve: ours() });
  writeRemote(old.stateDir, settings());
  await old.run(["status"]);
  assert.match(old.out(), /First-use check: not run yet \(studio console remote status --check\)/);
  assert.equal(validRemote(settings({ selfCheck: { ok: false, at: AT } })), null, "a failure is never stored");
  assert.equal(validRemote(settings({ selfCheck: { ok: true } })), null);
  assert.equal(validRemote(settings({ selfCheck: { ok: true, at: AT, extra: 1 } })).selfCheck.extra, undefined);
});

test("first-use check: the default Console probe answers only for the Console that holds the session file's key", async () => {
  const { createServer } = await import("../dashboard/server.js");
  const { writeBootstrap } = await import("../dashboard/console-session.js");
  const w = world();
  const server = createServer({ studioBin: "/nonexistent", harnessStatus: async () => null });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  const port = server.address().port;
  assert.ok(port !== 4317 && port !== 4318);
  try {
    writeRemote(w.stateDir, settings({ port }));
    mkdirSync(join(w.stateDir, "console"), { recursive: true, mode: 0o700 });
    writeBootstrap(w.stateDir, { port, key: "0".repeat(server.launchKey.length) });
    assert.equal(await w.run(["status", "--check"], { consoleUp: undefined }), 1);
    assert.match(w.err(), /could not run: the Console is not running on port/, "another key: not this Console");
    assert.deepEqual(w.fetched, []);
    writeBootstrap(w.stateDir, { port, key: server.launchKey });
    await w.run(["status", "--check"], { consoleUp: undefined });
    assert.equal(w.fetched.length, 2, "the Console answered its challenge");
    assert.equal(readRemote(w.stateDir).settings.selfCheck.ok, true);
  } finally {
    server.close();
  }
});

test("remote off: works whatever STUDIO_DASHBOARD_PORT says; leaves port 443 alone when it carries other handlers", async () => {
  for (const bad of ["abc", "", "0", "70000"]) {
    const w = world();
    assert.equal(await w.run(["on", "--device", "phone"]), 0, w.err());
    assert.equal(await w.run(["off"], { env: { STUDIO_DASHBOARD_PORT: bad } }), 0, `${JSON.stringify(bad)}: ${w.err()}`);
    assert.ok(!existsSync(remoteFile(w.stateDir)));
    assert.deepEqual(w.ts().serve, { TCP: {}, Web: {} }, "found under the stored port");
  }
  // No stored settings and no valid port: nothing to look for, said so.
  const blind = world({ serve: ours() });
  assert.equal(await blind.run(["off"], { env: { STUDIO_DASHBOARD_PORT: "abc" } }), 1);
  assert.match(blind.err(), /The Console's port is not known/);
  assert.deepEqual(writes(blind.calls()), []);
  // Other handlers on 443 (added after on): the listener is left, the settings are gone (421), the command named.
  for (const [extra, what] of [
    [(s) => { s.serve.Web["other.example-tailnet.ts.net:443"] = { Handlers: { "/": { Proxy: "http://127.0.0.1:3000" } } }; }, /a web handler for other\.example-tailnet\.ts\.net:443/],
    [(s) => { s.serve.Web[`${NAME}:443`].Handlers["/files"] = { Path: "/srv" }; }, /a handler at path \/files on /],
    [(s) => { s.serve.TCP["443"].TCPForward = "127.0.0.1:22"; }, /TCPForward on port 443/],
  ]) {
    const w = world();
    assert.equal(await w.run(["on", "--device", "phone"]), 0, w.err());
    const s = w.ts();
    extra(s);
    writeFileSync(join(w.dir, "ts.json"), JSON.stringify(s));
    const before = writes(w.calls()).length;
    assert.equal(await w.run(["off"]), 1);
    assert.ok(!existsSync(remoteFile(w.stateDir)), "off: the Console refuses remote requests");
    assert.equal(writes(w.calls()).length, before, "the 443 listener was not removed");
    assert.deepEqual(w.ts().serve, s.serve);
    assert.match(w.err(), what);
    assert.match(w.err(), /so the Console's handler \(https:\/\/.* -> http:\/\/127\.0\.0\.1:49999\) was left in place/);
    assert.match(w.err(), /The Console already refuses it \(421\)/);
    assert.match(w.err(), /To remove the handler, run: tailscale serve --https=443 off\n/);
  }
  // A handler for 8443 alone is not on 443: off removes its own as before (the earlier test).
  assert.deepEqual(othersOn443({ ...ours(), TCP: { 443: { HTTPS: true }, 8443: { HTTPS: true } }, Web: { ...ours().Web, [`${NAME}:8443`]: { Handlers: { "/": {} } } } }, [NAME]), []);
});

test("remote status and doctor: read-only, the state and the findings", async () => {
  const w = world();
  assert.equal(await w.run(["status"]), 0);
  assert.match(w.out(), /Remote access: off\nChecks:\n {2}PASS {2}remote access is off and nothing forwards to the Console/);
  await w.run(["on", "--device", "phone"]);
  const calls = writes(w.calls()).length;
  const code = await w.run(["status"], { env: { CLAUDECODE: "1" } });
  assert.equal(code, 0, w.out() + w.err());
  assert.match(w.out(), new RegExp(`Remote access: on\\nAddress: https://${reEscape(NAME)}/\\nTailscale login: ${reEscape(LOGIN)}\\nAllowed devices: phone`));
  assert.match(w.out(), /INFO {2}2 other devices of yours are not allowed to use the Console \(this is the safe default\): tablet, build-server/);
  assert.doesNotMatch(w.out(), /WARN {2}your device/);
  assert.equal(await w.run(["doctor"]), 0);
  const lines = w.out().split("\n").filter((l) => l.includes(SEP)).map((l) => l.split(SEP));
  assert.deepEqual(lines.map((l) => [l[0], l[1], l[2]]), [["main", "pass", ""], ["unlisted", "info", ""]]);
  assert.equal(writes(w.calls()).length, calls, "status and doctor change nothing");
  writeFileSync(join(w.dir, "ts.json"), JSON.stringify({ ...w.ts(), serve: { ...w.ts().serve, AllowFunnel: { [`${NAME}:443`]: true } } }));
  assert.equal(await w.run(["status"]), 1, "a failing check fails status");
  assert.equal(await w.run(["status", "x"]), 2);
  assert.equal(await w.run(["doctor", "x"]), 2);
});

test("bin/studio console remote: refuses in an agent session, has no dry run, and passes the state folder and port", () => {
  const d = freshState();
  const cfg = join(d, "machine.local.env");
  writeFileSync(cfg, `STUDIO_STATE_DIR=${join(d, "state")}\nSTUDIO_DASHBOARD_PORT=${PORT}\n`);
  const env = { ...CLEAN_ENV, STUDIO_CONFIG_FILE: cfg, PATH: `${join(d, "none")}:${process.env.PATH}` };
  const agent = spawnSync(STUDIO, ["console", "remote", "on", "--device", "phone"], { env: { ...env, CLAUDECODE: "1" }, encoding: "utf8" });
  assert.equal(agent.status, 2);
  assert.match(agent.stderr, /Turning on remote access refused: this looks like an agent or CI session \(CLAUDECODE set\)/);
  const alias = spawnSync(STUDIO, ["dashboard", "remote", "off"], { env: { ...env, STUDIO_AGENT: "1" }, encoding: "utf8" });
  assert.equal(alias.status, 2);
  assert.match(alias.stderr, /refused/);
  const dry = spawnSync(STUDIO, ["console", "remote", "on", "--dry-run"], { env, encoding: "utf8" });
  assert.equal(dry.status, 2);
  assert.match(dry.stdout + dry.stderr, /has no --dry-run/);
  // status with a stub tailscale first on PATH: the settings file's state folder and port reach the command.
  const tsDir = join(d, "ts");
  mkdirSync(tsDir);
  writeFileSync(join(tsDir, "ts.json"), JSON.stringify({ status: status(), serve: ours() }));
  stubTailscale(tsDir);
  const st = spawnSync(STUDIO, ["console", "remote", "status"], { env: { ...env, PATH: `${tsDir}:${process.env.PATH}` }, encoding: "utf8" });
  assert.match(st.stdout, /Remote access: off/);
  assert.match(st.stdout, /FAIL {2}remote access is off, but Tailscale serve forwards to the Console's port 49999/);
  assert.equal(st.status, 1);
  assert.ok(existsSync(join(d, "state")) === false || !existsSync(join(d, "state", "console", REMOTE_FILE)));
  // An invalid port setting refuses on and status, never off (off looks for the stored port first).
  const badCfg = join(d, "bad.local.env");
  writeFileSync(badCfg, `STUDIO_STATE_DIR=${join(d, "state")}\nSTUDIO_DASHBOARD_PORT=43x7\n`);
  const badEnv = { ...env, STUDIO_CONFIG_FILE: badCfg, PATH: `${tsDir}:${process.env.PATH}` };
  for (const cmd of [["status"], ["on", "--device", "phone"]]) {
    const r = spawnSync(STUDIO, ["console", "remote", ...cmd], { env: badEnv, encoding: "utf8" });
    assert.equal(r.status, 2, cmd.join(" "));
    assert.match(r.stdout + r.stderr, /STUDIO_DASHBOARD_PORT must be a number/);
  }
  const offBad = spawnSync(STUDIO, ["console", "remote", "off"], { env: badEnv, encoding: "utf8" });
  assert.doesNotMatch(offBad.stdout + offBad.stderr, /must be a number/);
  assert.match(offBad.stdout, /Remote access was not on/);
  assert.match(offBad.stderr, /The Console's port is not known/, "nothing stored and no valid port: said so");
  const help = spawnSync(STUDIO, ["help"], { env, encoding: "utf8" });
  assert.match(help.stdout, /The Director only: console remote on \[--device NAME\]\.\.\. \| off \| status/);
});

test("studio doctor: the console-remote records, from a stub tailscale on PATH (read-only calls only)", { skip: spawnSync("sh", ["-c", "command -v jq"]).status !== 0 ? "jq is not installed" : false }, () => {
  const d = freshState();
  const bin = join(d, "bin");
  mkdirSync(bin);
  for (const t of ["bash", "env", "sh", "awk", "grep", "sed", "cut", "tr", "cat", "dirname", "basename", "git", "mktemp", "rm", "uname", "tail", "head", "readlink", "stat", "date", "mv", "cp", "mkdir", "chmod", "jq", "node", "ln"]) {
    const p = spawnSync("sh", ["-c", `command -v ${t}`], { encoding: "utf8" }).stdout.trim();
    if (p) symlinkSync(p, join(bin, t));
  }
  const st = join(d, "state");
  mkdirSync(st, { mode: 0o700 });
  writeFileSync(join(d, "ts.json"), JSON.stringify({ status: status(), serve: ours() }));
  symlinkSync(stubTailscale(d), join(bin, "tailscale"));
  const cfg = join(d, "machine.local.env");
  writeFileSync(cfg, `STUDIO_STATE_DIR=${st}\nSTUDIO_DASHBOARD_PORT=${PORT}\nSTUDIO_CHANNEL=none\n`);
  const env = { PATH: bin, HOME: d, STUDIO_CONFIG_FILE: cfg, STUDIO_CLAUDE_HOME: join(d, "claude"), STUDIO_OS: "linux", STUDIO_BIN_DIRS: "", STUDIO_SKIP_NETWORK_CHECK: "1" };
  const doctor = () => JSON.parse(spawnSync(STUDIO, ["doctor", "--json"], { env, encoding: "utf8" }).stdout).checks.filter((c) => c.id.startsWith("console-remote"));
  assert.deepEqual(doctor().map((c) => [c.id, c.status]), [["console-remote", "fail"]], "off, but serve forwards to the Console's port");
  writeFileSync(join(d, "ts.json"), JSON.stringify({ status: status(), serve: { ...ours(3000), AllowFunnel: { [`${NAME}:443`]: true } } }));
  const shared = doctor();
  assert.deepEqual(shared.map((c) => [c.id, c.status, c.manual]), [["console-remote", "warn", true]], "off, and something else is shared");
  assert.match(shared[0].title, /shares something else over Tailscale: Funnel/);
  assert.equal(shared[0].fix, "tailscale serve status (remove what you did not mean to share)");
  writeFileSync(join(d, "ts.json"), JSON.stringify({ status: status(), serve: ours() }));
  writeRemote(st, settings());
  // Until the first-use check has passed, a warning row says so.
  const unchecked = doctor();
  assert.deepEqual(unchecked.at(-1).id, "console-remote-selfcheck");
  assert.deepEqual([unchecked.at(-1).status, unchecked.at(-1).fix], ["warn", "bin/studio console remote status --check"]);
  assert.match(unchecked.at(-1).title, /first-use check has not passed \(it has not run\)/);
  writeRemote(st, settings({ selfCheck: { ok: null, at: "2026-12-29T10:00:00.000Z" } }));
  assert.match(doctor().at(-1).title, /first-use check has not passed \(it could not run\)/);
  writeRemote(st, settings({ selfCheck: { ok: true, at: "2026-12-29T10:00:00.000Z" } }));
  const on = doctor();
  assert.deepEqual(on.map((c) => [c.id, c.status, c.manual]), [
    ["console-remote", "pass", false],
    ["console-remote-unlisted", "info", false],
  ]);
  assert.equal(on[1].title, "2 other devices of yours are not allowed to use the Console (this is the safe default): tablet, build-server. To allow one, run studio console remote on again.");
  assert.equal(on[1].fix, "");
  writeFileSync(join(d, "ts.json"), JSON.stringify({ status: status({ peers: [peer(TABLET)] }), serve: { ...ours(), Services: { "svc:x": {} } } }));
  const broken = doctor();
  assert.deepEqual(broken.map((c) => [c.id, c.status]), [["console-remote", "fail"], ["console-remote-unlisted", "info"], ["console-remote-stale-phone", "warn"]]);
  assert.match(broken[0].title, /Tailscale Services are configured/);
  assert.deepEqual(readFileSync(join(d, "ts-calls.log"), "utf8").trim().split("\n").map((l) => JSON.parse(l)).filter((c) => !(c[0] === "status" || (c[0] === "serve" && c[1] === "status"))), [], "doctor only reads");
});

test("director provenance: console-remote counts exactly like console, for Console answers only; nothing else is new", async () => {
  const { CONFIRM_METHODS, directorConfirmed, rejectReason } = await import("../lib/director.js");
  assert.deepEqual(CONFIRM_METHODS, ["tty", "cli", "console", "console-remote"]);
  const at = "2026-12-29T10:00:00.000Z";
  assert.ok(directorConfirmed({ method: "console-remote", at }));
  assert.ok(directorConfirmed({ method: "console-remote", device: "phone", at }));
  assert.ok(!directorConfirmed({ method: "console-remote" }), "needs its time like console");
  assert.ok(!directorConfirmed({ method: "remote", at }));
  assert.ok(!directorConfirmed({ method: "telegram", at }));
  const q = { ref: "Q-1", tier: "dashboard" };
  assert.equal(rejectReason(q, { source: "console", answer: "yes", confirm: { method: "console-remote", device: "phone", at } }), null);
  assert.match(rejectReason(q, { source: "cli", answer: "yes", confirm: { method: "console-remote", at } }), /dashboard-tier/, "a terminal answer never claims the Console");
  assert.match(rejectReason(q, { source: "telegram", answer: "yes", confirm: { method: "console-remote", at } }), /cannot be answered from Telegram/, "Telegram rules unchanged");
});

test("serve-header-echo: prints every header as sent and marks a repeated name, so two identity headers show as two", async () => {
  const { echoServer, listen } = await import("../scripts/serve-header-echo.mjs");
  const logged = [];
  const server = echoServer((s) => logged.push(s));
  const port = await listen(server);
  assert.ok(port !== 4317 && port !== 4318);
  const { connect } = await import("node:net");
  const reply = await new Promise((done, fail) => {
    let data = "";
    const sock = connect(port, "127.0.0.1", () => {
      sock.write("GET /x HTTP/1.1\r\nHost: a.example-tailnet.ts.net\r\nTailscale-User-Login: one@example.com\r\ntailscale-user-login: two@example.com\r\nX-Forwarded-For: 100.64.0.10\r\nConnection: close\r\n\r\n");
    });
    sock.setEncoding("utf8");
    sock.on("data", (c) => (data += c));
    sock.on("end", () => done(data));
    sock.on("error", fail);
  });
  await new Promise((r) => server.close(r));
  assert.match(reply, /^HTTP\/1\.1 200/);
  const lines = logged.join("").split("\n");
  assert.equal(lines[0], "--- request 1: GET /x");
  assert.deepEqual(lines.slice(1, 5), ['Host: "a.example-tailnet.ts.net"', 'Tailscale-User-Login: "one@example.com"', '(repeat) tailscale-user-login: "two@example.com"', 'X-Forwarded-For: "100.64.0.10"']);
});

test("askLine: returns the typed line, and nothing when the input ends first", async () => {
  const { askLine } = await import("../lib/console-remote.js");
  const { PassThrough } = await import("node:stream");
  const typed = new PassThrough();
  const p1 = askLine("? ", { input: typed, output: new PassThrough() });
  typed.write("2\n");
  assert.equal(await p1, "2");
  const ended = new PassThrough();
  const p2 = askLine("? ", { input: ended, output: new PassThrough() });
  ended.end();
  assert.equal(await p2, "");
});
