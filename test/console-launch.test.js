// Launch files and openers: the one-time sign-in link is a bearer credential, so it never appears in a
// program's arguments or environment (other local users can read those). It goes into a 0600 launch file
// in the private folder; the opener gets only that file's path, checked against a strict pattern.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { EventEmitter } from "node:events";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
const CMD = "/mnt/c/Windows/System32/cmd.exe";
import { autoOpen, launchHtml, launchPathOk, makeTicket, localDirTrusted, openBrowser, openerEnv, openers, runOpener, pruneLaunchFiles, removeLaunchFile, signInFile, signInLink, writeBootstrap, writeLaunchFile } from "../dashboard/console-session.js";

const st = (o) => ({ isDirectory: () => !!o.dir, isFile: () => !o.dir && !o.link, isSymbolicLink: () => !!o.link, uid: 0, mode: 0o755, ...o });
const ROOT_OK = () => st({ dir: true });
const KEY = "a1".repeat(24);
let base;
before(() => {
  base = mkdtempSync(join(tmpdir(), "studio-launch-"));
});
after(() => rmSync(base, { recursive: true, force: true }));
let n = 0;
const fresh = () => join(base, `s${++n}`);
const mode = (p) => statSync(p).mode & 0o777;
const SECRET = /\d{13}\.[0-9a-f]{32}\.[0-9a-f]{64}|\?t=|[0-9a-f]{48}/;

test("launch file: 0600 in the private folder, named after the ticket's nonce, a meta refresh and nothing else", () => {
  const d = fresh();
  const ticket = makeTicket(KEY, 1_800_000_000_000, "cd".repeat(16));
  const link = signInLink(4999, ticket);
  const file = writeLaunchFile(d, link);
  assert.equal(file, join(d, "console", `open-${"cd".repeat(16)}.html`));
  assert.equal(mode(file), 0o600);
  assert.equal(mode(join(d, "console")), 0o700);
  assert.equal(statSync(file).uid, process.getuid());
  const page = readFileSync(file, "utf8");
  assert.equal(page, launchHtml(link));
  assert.ok(page.includes(`<meta http-equiv="refresh" content="0;url=${link}">`));
  assert.match(page, /<meta name="referrer" content="no-referrer">/);
  assert.match(page, /<a href="http:\/\/127\.0\.0\.1:4999\/\?t=[^"]+" rel="noreferrer">Open Studio Console<\/a>/);
  assert.doesNotMatch(page, /<script|\sstyle=|\son[a-z]+=/i, "no script, no style");
  assert.ok(!page.includes(KEY));
  // exclusive: never over an existing file, never through a symbolic link
  assert.throws(() => writeLaunchFile(d, link), /EEXIST/);
  rmSync(file);
  const target = join(base, `target-${n}`);
  writeFileSync(target, "keep");
  symlinkSync(target, file);
  assert.throws(() => writeLaunchFile(d, link), /EEXIST|ELOOP/);
  assert.equal(readFileSync(target, "utf8"), "keep");
  // only sign-in links with a ticket; never the key, never another host
  for (const bad of [`http://127.0.0.1:4999/?k=${KEY}`, `http://evil.example/?t=${ticket}`, `${link}&x`, "javascript:alert(1)"]) {
    assert.throws(() => writeLaunchFile(fresh(), bad), /unexpected link/, bad);
  }
  assert.throws(() => writeLaunchFile(fresh(), "http://127.0.0.1:4999/?t=abc"), /unexpected link/, "not a ticket");
  // unsafe folders are refused as for the session file
  const unsafe = fresh();
  mkdirSync(unsafe, { mode: 0o700 });
  symlinkSync(base, join(unsafe, "console"));
  assert.throws(() => writeLaunchFile(unsafe, signInLink(4999, makeTicket(KEY))), /symbolic link is refused/);
  const { file: f2, link: l2, nonce } = signInFile(fresh(), 5000, KEY);
  assert.ok(f2.endsWith(`open-${nonce}.html`));
  assert.ok(readFileSync(f2, "utf8").includes(l2));
});

test("launch files are deleted when used, after a minute, and all of them at start and exit; nothing else is touched", () => {
  const d = fresh();
  writeBootstrap(d, { port: 4999, key: KEY });
  const old = writeLaunchFile(d, signInLink(4999, makeTicket(KEY, Date.now(), "1".repeat(32))));
  const recent = writeLaunchFile(d, signInLink(4999, makeTicket(KEY, Date.now(), "2".repeat(32))));
  const past = (Date.now() - 120_000) / 1000;
  utimesSync(old, past, past);
  writeFileSync(join(d, "console", "notes.html"), "mine", { mode: 0o600 });
  mkdirSync(join(d, "console", `open-${"3".repeat(32)}.html`));
  assert.equal(pruneLaunchFiles(d), 1, "only the one older than a minute");
  assert.ok(!existsSync(old) && existsSync(recent));
  assert.equal(removeLaunchFile(d, "2".repeat(32)), true);
  assert.ok(!existsSync(recent));
  assert.equal(removeLaunchFile(d, "2".repeat(32)), false, "already gone");
  for (const bad of ["../session", "", null, "2".repeat(31), `${"2".repeat(32)}/x`]) assert.equal(removeLaunchFile(d, bad), false, String(bad));
  writeLaunchFile(d, signInLink(4999, makeTicket(KEY, Date.now(), "4".repeat(32))));
  symlinkSync(join(d, "console", "notes.html"), join(d, "console", `open-${"5".repeat(32)}.html`));
  assert.equal(pruneLaunchFiles(d, { maxAgeMs: 0 }), 2, "all launch files (a link itself, not its target)");
  assert.deepEqual(readdirSync(join(d, "console")).sort(), ["notes.html", `open-${"3".repeat(32)}.html`, "session.json"]);
  assert.equal(readFileSync(join(d, "console", "notes.html"), "utf8"), "mine");
  // an unsafe or missing folder is left alone
  assert.equal(pruneLaunchFiles(fresh()), 0);
  chmodSync(join(d, "console"), 0o755);
  writeFileSync(join(d, "console", `open-${"6".repeat(32)}.html`), "x");
  assert.equal(pruneLaunchFiles(d, { maxAgeMs: 0 }), 0);
});

test("openers: the launch file's path only, the right program per OS, nothing that could be read as an option", () => {
  const d = fresh();
  const { file } = signInFile(d, 4999, KEY);
  assert.equal(launchPathOk(d, file), true);
  assert.deepEqual(openers(file, { stateDir: d, platform: "darwin", env: {} }), [["/usr/bin/open", [file]]]);
  assert.deepEqual(openers(file, { stateDir: d, platform: "linux", env: {}, read: () => "Linux version 6.1", exists: () => true }), [["/usr/bin/xdg-open", [file]]]);
  const win = "\\\\wsl.localhost\\Ubuntu\\home\\me\\.local\\state\\studio\\console\\open-" + "a".repeat(32) + ".html";
  assert.deepEqual(openers(file, { stateDir: d, platform: "linux", env: { WSL_DISTRO_NAME: "U" }, winPath: () => win, exists: () => true }), [["/usr/bin/wslview", [file]], [CMD, ["/c", "start", "", win]]]);
  assert.deepEqual(openers(file, { stateDir: d, platform: "linux", env: { WSL_DISTRO_NAME: "U" }, winPath: () => "\\\\wsl$\\U\\x\\open.html", exists: () => true })[1], [CMD, ["/c", "start", "", "\\\\wsl$\\U\\x\\open.html"]]);
  // A Windows path cmd.exe could misread is dropped: wslview (Linux path) is the only opener left.
  for (const w of [null, "", "C:\\Users\\me\\open.html", "\\\\wsl$\\U\\my dir\\open.html", "\\\\wsl$\\U\\a&calc\\o.html", "\\\\wsl$\\U\\a%PATH%\\o.html", "\\\\wsl$\\U\\a^b\\o.html", "\\\\wsl$\\U\\a\"b\\o.html", "\\\\wsl$\\U\\a|b\\o.html", "\\\\wsl$\\U\\x\\o.html\n", "\\\\evil\\share\\o.html", "\\\\wsl$\\U"]) {
    assert.deepEqual(openers(file, { stateDir: d, platform: "linux", env: { WSL_DISTRO_NAME: "U" }, winPath: () => w, exists: () => true }), [["/usr/bin/wslview", [file]]], JSON.stringify(w));
  }
  assert.deepEqual(openers(file, { stateDir: d, platform: "win32", env: {} }), []);
  // Anything but <stateDir>/console/open-<32 hex>.html is refused before a program is chosen.
  const other = fresh();
  for (const bad of [
    `${file}x`, file.replace("open-", "-open-"), join(d, "console", "session.json"), `${d}/console/../console/${file.split("/").pop()}`, `${d}//console/${file.split("/").pop()}`,
    join(d, "open-" + "a".repeat(32) + ".html"), join(other, "console", file.split("/").pop()), `-a${file}`, "--args", "open-" + "a".repeat(32) + ".html",
    `http://127.0.0.1:4999/?t=${makeTicket(KEY)}`, `${file}\n`, null,
  ]) {
    assert.throws(() => openers(bad, { stateDir: d, platform: "darwin" }), /unexpected file/, String(bad));
  }
  assert.throws(() => openers(file, { stateDir: "relative", platform: "darwin" }), /unexpected file/);
  assert.throws(() => openers(file, { platform: "darwin" }), /unexpected file/, "no state directory");
});

// fakeSpawn: records every call; each result is "ok" (exit 0), "fail" (exit 1), "enoent" (cannot start),
// "throw" (spawn throws) or "hang" (never exits).
function fakeSpawn(results) {
  const calls = [];
  const fn = (cmd, args, opts) => {
    calls.push({ cmd, args, opts });
    const r = results.shift();
    if (r === "throw") throw new Error("spawn failed");
    const child = new EventEmitter();
    child.unref = () => (child.unrefed = true);
    setImmediate(() => {
      if (r === "enoent") return child.emit("error", Object.assign(new Error("ENOENT"), { code: "ENOENT" }));
      child.emit("spawn");
      if (r === "ok") child.emit("exit", 0, null);
      if (r === "fail") child.emit("exit", 1, null);
    });
    return child;
  };
  return { fn, calls };
}

test("openBrowser: waits for the exit status, tries the next opener on failure; no ticket or key in any argument or environment", async () => {
  const d = fresh();
  const { file } = signInFile(d, 4999, KEY);
  const win = "\\\\wsl.localhost\\U\\s\\console\\open-" + "b".repeat(32) + ".html";
  const all = [];
  const run = async (results, opts) => {
    const f = fakeSpawn(results);
    const r = await openBrowser(file, { stateDir: d, spawnFn: f.fn, waitMs: 200, ...opts });
    all.push(...f.calls);
    return [r, f.calls];
  };
  let [r, calls] = await run(["ok"], { platform: "darwin", env: {} });
  assert.deepEqual(r, { ok: true, command: "open" });
  assert.deepEqual(calls, [{ cmd: "/usr/bin/open", args: [file], opts: { stdio: "ignore", detached: true, shell: false, env: { PATH: "/usr/bin:/bin" } } }]);
  [r] = await run(["fail"], { platform: "darwin", env: {} });
  assert.deepEqual(r, { ok: false, command: null }, "open exited 1: not opened");
  [r] = await run(["ok"], { platform: "linux", env: {}, read: () => "Linux", exists: () => true });
  assert.deepEqual(r, { ok: true, command: "xdg-open" });
  [r, calls] = await run(["fail", "ok"], { platform: "linux", env: { WSL_DISTRO_NAME: "U" }, winPath: () => win, exists: () => true });
  assert.deepEqual(r, { ok: true, command: "cmd.exe" }, "wslview failed: cmd.exe");
  assert.equal(calls[1].cmd, CMD);
  assert.deepEqual(calls[1].args, ["/c", "start", "", win]);
  [r] = await run(["enoent", "throw"], { platform: "linux", env: { WSL_DISTRO_NAME: "U" }, winPath: () => win, exists: () => true });
  assert.deepEqual(r, { ok: false, command: null });
  const t0 = Date.now();
  [r, calls] = await run(["hang"], { platform: "linux", env: {}, read: () => "Linux", exists: () => true });
  assert.deepEqual(r, { ok: true, command: "xdg-open" }, "still running after the wait: the browser itself");
  assert.ok(Date.now() - t0 >= 150);
  const bad = fakeSpawn([]);
  assert.deepEqual(await openBrowser(`${file}x`, { stateDir: d, platform: "darwin", spawnFn: bad.fn }), { ok: false, command: null });
  assert.deepEqual(await openBrowser(file, { stateDir: d, platform: "aix", env: {}, spawnFn: bad.fn }), { ok: false, command: null });
  assert.equal(bad.calls.length, 0, "a refused path never reaches a program");
  // On every platform branch: no argument holds the ticket or the key, and no environment is passed
  // (the child inherits this process's, which holds neither).
  assert.ok(all.length >= 7);
  for (const c of all) {
    for (const a of [c.cmd, ...c.args]) assert.doesNotMatch(a, SECRET, a);
    assert.equal(JSON.stringify(c.opts.env).includes(KEY), false);
    assert.ok(c.opts.env.PATH && !("BROWSER" in c.opts.env));
    assert.equal(c.opts.shell, false);
  }
  assert.doesNotMatch(JSON.stringify(process.env), SECRET);
});

test("auto-open on start: through a launch file; nothing opened and nothing left without a state folder or a browser", async () => {
  const d = fresh();
  const seen = [];
  assert.equal(await autoOpen({ stateDir: d, port: 4999, key: KEY, open: async (f) => (seen.push(f), { ok: true }) }), true);
  assert.equal(launchPathOk(d, seen[0]), true);
  assert.ok(existsSync(seen[0]), "kept until the ticket is used or a minute passes");
  assert.equal(await autoOpen({ stateDir: d, port: 4999, key: KEY, open: async (f) => (seen.push(f), { ok: false }) }), false);
  assert.ok(!existsSync(seen[1]), "removed when no browser opened");
  assert.equal(await autoOpen({ stateDir: null, port: 4999, key: KEY, open: async () => assert.fail("no opener without a state folder") }), false);
  assert.equal(await autoOpen({ stateDir: d, port: 0, key: KEY, open: async () => assert.fail("bad port") }), false);
  const real = fakeSpawn(["ok"]);
  // The default opener path, with the platform's real program replaced: only the file path is passed.
  const out = await openBrowser((await (async () => signInFile(d, 4999, KEY).file)()), { stateDir: d, platform: "darwin", env: {}, spawnFn: real.fn });
  assert.equal(out.ok, true);
  assert.doesNotMatch(real.calls[0].args.join(" "), SECRET);
});

test("openers: absolute system paths only; a hostile PATH or BROWSER is never used; a missing opener falls through", async () => {
  const d = fresh();
  const { file } = signInFile(d, 4999, KEY);
  // A fake opener first on PATH, and BROWSER set: neither is consulted (no program is looked up by name).
  const bin = mkdtempSync(join(tmpdir(), "fakebin-"));
  const marker = join(bin, "ran");
  for (const name of ["open", "xdg-open", "wslview", "cmd.exe"]) {
    writeFileSync(join(bin, name), `#!/bin/sh\ntouch ${marker}\n`, { mode: 0o755 });
  }
  const saved = { PATH: process.env.PATH, BROWSER: process.env.BROWSER };
  process.env.PATH = `${bin}:${saved.PATH}`;
  process.env.BROWSER = join(bin, "open");
  try {
    const hostile = { PATH: process.env.PATH, BROWSER: process.env.BROWSER, WSL_DISTRO_NAME: "U" };
    const win = "\\\\wsl.localhost\\U\\s\\console\\open-" + "c".repeat(32) + ".html";
    const seen = [];
    const spy = (cmd, args, opts) => {
      seen.push(cmd);
      return fakeSpawn(["ok"]).fn(cmd, args, opts);
    };
    for (const o of [
      { platform: "darwin", env: hostile },
      { platform: "linux", env: { ...hostile, WSL_DISTRO_NAME: undefined }, read: () => "Linux", exists: (p) => p === "/usr/bin/xdg-open" },
      { platform: "linux", env: hostile, winPath: () => win, exists: () => true },
    ]) {
      for (const [cmd] of openers(file, { stateDir: d, ...o })) assert.match(cmd, /^\/(usr|bin|mnt)\//, cmd);
      assert.equal((await openBrowser(file, { stateDir: d, spawnFn: spy, waitMs: 200, ...o })).ok, true);
    }
    assert.ok(seen.length >= 3 && seen.every((c) => c.startsWith("/") && !c.startsWith(bin)), seen.join());
    assert.equal(existsSync(marker), false, "the fake opener on PATH never ran");
  } finally {
    for (const [k, v] of Object.entries(saved)) if (v === undefined) delete process.env[k]; else process.env[k] = v;
    rmSync(bin, { recursive: true, force: true });
  }
  // No system opener installed: nothing to run, a graceful "could not open" (no spawn at all).
  const none = () => false;
  assert.deepEqual(openers(file, { stateDir: d, platform: "linux", env: {}, read: () => "Linux", exists: none }), []);
  assert.deepEqual(openers(file, { stateDir: d, platform: "linux", env: { WSL_DISTRO_NAME: "U" }, winPath: () => "\\\\wsl$\\U\\x\\o.html", exists: none }), []);
  // wslview in /usr/local/bin only, cmd.exe missing from its mount path.
  assert.deepEqual(
    openers(file, { stateDir: d, platform: "linux", env: { WSL_DISTRO_NAME: "U" }, winPath: () => "\\\\wsl$\\U\\x\\o.html", exists: (p) => p === "/usr/local/bin/wslview", stat: (p) => (p.endsWith("wslview") ? st({}) : st({ dir: true })) }),
    [["/usr/local/bin/wslview", [file]]],
  );
  const bad = fakeSpawn([]);
  assert.deepEqual(await openBrowser(file, { stateDir: d, platform: "linux", env: {}, read: () => "Linux", exists: none, spawnFn: bad.fn }), { ok: false, command: null });
  assert.equal(bad.calls.length, 0);
});

test("openerEnv: exactly the allowlist with a fixed PATH; BROWSER, the caller's PATH and loader or shell hooks never pass", () => {
  const hostile = { PATH: "/evil", BROWSER: "/evil/b", DEFAULT_BROWSER: "x", LD_PRELOAD: "x", LD_LIBRARY_PATH: "x", DYLD_INSERT_LIBRARIES: "x", NODE_OPTIONS: "--require x", BASH_ENV: "x", ENV: "x", WSLENV: "x", SECRET: "s" };
  assert.deepEqual(openerEnv(hostile, "darwin"), { PATH: "/usr/bin:/bin" });
  assert.deepEqual(openerEnv(hostile, "linux", { stat: ROOT_OK }), { PATH: "/usr/bin:/bin:/usr/local/bin" });
  const names = ["HOME", "USER", "LOGNAME", "LANG", "LC_ALL", "DISPLAY", "WAYLAND_DISPLAY", "XAUTHORITY", "XDG_RUNTIME_DIR", "XDG_CURRENT_DESKTOP", "XDG_SESSION_TYPE", "XDG_DATA_DIRS", "XDG_CONFIG_DIRS", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "DBUS_SESSION_BUS_ADDRESS", "DESKTOP_SESSION", "KDE_FULL_SESSION", "GNOME_DESKTOP_SESSION_ID", "WSL_DISTRO_NAME", "WSL_INTEROP"];
  const all = Object.fromEntries(names.map((n) => [n, `v-${n}`]));
  assert.deepEqual(openerEnv({ ...hostile, ...all }, "linux", { stat: ROOT_OK }), { PATH: "/usr/bin:/bin:/usr/local/bin", ...all });
  // Non-strings and values with NUL or a line break are dropped.
  assert.deepEqual(openerEnv({ HOME: "a\nb", USER: "a\0b", LANG: "x\ry", DISPLAY: 5, LC_ALL: undefined, LOGNAME: "ok" }, "linux", { stat: ROOT_OK }), { PATH: "/usr/bin:/bin:/usr/local/bin", LOGNAME: "ok" });
  assert.equal(openerEnv(undefined, "linux", { stat: ROOT_OK }).PATH, "/usr/bin:/bin:/usr/local/bin");
});

test("runOpener: a real stand-in opener sees only the minimal environment", async () => {
  const dir = mkdtempSync(join(tmpdir(), "standin-"));
  try {
    const out = join(dir, "env.txt");
    const script = join(dir, "opener.sh");
    writeFileSync(script, `#!/bin/sh\n/usr/bin/env > "${out}"\n`, { mode: 0o755 });
    const env = openerEnv({ PATH: "/evil", BROWSER: "/evil/b", LD_PRELOAD: "x", NODE_OPTIONS: "--x", HOME: "/h" }, process.platform);
    assert.equal(await runOpener(spawn, script, [], 5000, env), true);
    const lines = readFileSync(out, "utf8").split("\n").filter((l) => l && !l.startsWith("_=") && !l.startsWith("PWD=") && !l.startsWith("SHLVL=") && !l.startsWith("NODE_V8_COVERAGE="));
    assert.deepEqual(lines.sort(), ["HOME=/h", `PATH=${env.PATH}`]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("xdg-open for real (Linux, when installed): a BROWSER script and a hostile PATH are never run", { skip: process.platform !== "linux" || !existsSync("/usr/bin/xdg-open") }, async () => {
  const dir = mkdtempSync(join(tmpdir(), "xdg-"));
  try {
    const marker = join(dir, "ran");
    const evil = join(dir, "evil");
    writeFileSync(evil, `#!/bin/sh\ntouch "${marker}"\n`, { mode: 0o755 });
    for (const n of ["xdg-mime", "xdg-settings", "gio", "firefox", "chromium", "google-chrome", "sensible-browser", "x-www-browser"]) writeFileSync(join(dir, n), `#!/bin/sh\ntouch "${marker}"\n`, { mode: 0o755 });
    const home = join(dir, "home");
    mkdirSync(home);
    const env = openerEnv({ HOME: home, XDG_DATA_HOME: home, XDG_CONFIG_HOME: home, XDG_DATA_DIRS: home, XDG_CONFIG_DIRS: home, BROWSER: evil, PATH: `${dir}:/usr/bin` }, "linux");
    const r = spawnSync("/usr/bin/xdg-open", [join(dir, "nothing.html")], { env, stdio: "ignore", timeout: 10000 });
    assert.ok(r.status !== undefined);
    assert.equal(existsSync(marker), false, "nothing from BROWSER or the caller's PATH ran");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("/usr/local/bin: an opener or helper there needs a root-owned, not group- or world-writable file and directory", async () => {
  const d = fresh();
  const { file } = signInFile(d, 4999, KEY);
  const only = (p) => (q) => q === p;
  const win = "\\\\wsl$\\U\\x\\o.html";
  const wsl = { WSL_DISTRO_NAME: "U" };
  const run = (stat, extra = {}) => openers(file, { stateDir: d, platform: "linux", env: {}, read: () => "Linux", exists: only("/usr/local/bin/xdg-open"), stat, ...extra });
  const x = [["/usr/local/bin/xdg-open", [file]]];
  assert.deepEqual(run(() => st({ dir: true, isFile: () => true })), x);
  assert.deepEqual(run((p) => (p.endsWith("xdg-open") ? st({}) : st({ dir: true }))), x);
  // another owner, or group- or world-writable: the file, or the directory
  assert.deepEqual(run((p) => (p.endsWith("xdg-open") ? st({ uid: 1000 }) : st({ dir: true }))), []);
  assert.deepEqual(run((p) => (p.endsWith("xdg-open") ? st({ mode: 0o775 }) : st({ dir: true }))), []);
  assert.deepEqual(run((p) => (p.endsWith("xdg-open") ? st({ mode: 0o757 }) : st({ dir: true }))), []);
  assert.deepEqual(run((p) => (p.endsWith("xdg-open") ? st({}) : st({ dir: true, uid: 501 }))), []);
  assert.deepEqual(run((p) => (p.endsWith("xdg-open") ? st({}) : st({ dir: true, mode: 0o777 }))), []);
  assert.deepEqual(run(() => { throw new Error("ENOENT"); }), []);
  // a symbolic link counts only when its target (and the target's directory) passes the same test
  const link = (target, targetStat, dirStat) => (p) => (p === "/usr/local/bin/xdg-open" ? st({ link: true }) : p === target ? targetStat : p === "/opt/x" ? dirStat : st({ dir: true }));
  assert.deepEqual(run(link("/opt/x/xdg-open", st({}), st({ dir: true })), { real: () => "/opt/x/xdg-open" }), x);
  assert.deepEqual(run(link("/opt/x/xdg-open", st({ uid: 1000 }), st({ dir: true })), { real: () => "/opt/x/xdg-open" }), []);
  assert.deepEqual(run(link("/opt/x/xdg-open", st({}), st({ dir: true, mode: 0o777 })), { real: () => "/opt/x/xdg-open" }), []);
  assert.deepEqual(run(link("/opt/x/xdg-open", st({}), st({ dir: true })), { real: () => { throw new Error("loop"); } }), []);
  // /usr/bin wins over /usr/local/bin, and is not ownership-checked
  assert.deepEqual(run(() => { throw new Error("no stat"); }, { exists: () => true }), [["/usr/bin/xdg-open", [file]]]);
  // the child PATH drops /usr/local/bin when the directory fails the test
  assert.equal(localDirTrusted(ROOT_OK), true);
  assert.equal(localDirTrusted(() => st({ dir: true, uid: 501 })), false);
  assert.equal(localDirTrusted(() => st({})), false, "not a directory");
  assert.equal(localDirTrusted(() => { throw new Error("x"); }), false);
  assert.equal(openerEnv({}, "linux", { stat: () => st({ dir: true, mode: 0o777 }) }).PATH, "/usr/bin:/bin");
  assert.equal(openerEnv({}, "darwin", { stat: ROOT_OK }).PATH, "/usr/bin:/bin");
  const sp = fakeSpawn(["ok"]);
  await openBrowser(file, { stateDir: d, platform: "linux", env: {}, read: () => "Linux", exists: () => true, stat: () => st({ dir: true, uid: 501 }), spawnFn: sp.fn, waitMs: 100 });
  assert.equal(sp.calls[0].opts.env.PATH, "/usr/bin:/bin");
  // WSL: wslpath is resolved from the system directories only; without it there is no cmd.exe opener
  const wslCtx = { stateDir: d, platform: "linux", env: wsl, stat: ROOT_OK };
  assert.deepEqual(openers(file, { ...wslCtx, exists: (p) => p === "/mnt/c/Windows/System32/cmd.exe", winPath: () => win }), [[CMD, ["/c", "start", "", win]]]);
  assert.deepEqual(openers(file, { ...wslCtx, exists: (p) => p === "/mnt/c/Windows/System32/cmd.exe" }), [], "wslpath missing: no cmd.exe opener");
});

test("windowsPath (WSL): a fake wslpath first on PATH is never run; the real one is called by absolute path with the minimal environment", { skip: process.platform === "win32" }, () => {
  const d = fresh();
  const { file } = signInFile(d, 4999, KEY);
  const bin = mkdtempSync(join(tmpdir(), "wslpath-"));
  try {
    const marker = join(bin, "ran");
    writeFileSync(join(bin, "wslpath"), `#!/bin/sh\ntouch "${marker}"\necho '\\\\wsl$\\U\\evil\\o.html'\n`, { mode: 0o755 });
    const saved = process.env.PATH;
    process.env.PATH = `${bin}:${saved}`;
    try {
      // nothing in the system directories: no wslpath, so no Windows path, and the shim is not run
      const none = openers(file, { stateDir: d, platform: "linux", env: { WSL_DISTRO_NAME: "U", PATH: process.env.PATH }, exists: (p) => p === "/mnt/c/Windows/System32/cmd.exe" });
      assert.deepEqual(none, []);
      assert.equal(existsSync(marker), false, "the wslpath shim on PATH never ran");
    } finally {
      process.env.PATH = saved;
    }
  } finally {
    rmSync(bin, { recursive: true, force: true });
  }
});
