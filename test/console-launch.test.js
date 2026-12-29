// Launch files and openers: the one-time sign-in link is a bearer credential, so it never appears in a
// program's arguments or environment (other local users can read those). It goes into a 0600 launch file
// in the private folder; the opener gets only that file's path, checked against a strict pattern.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { autoOpen, launchHtml, launchPathOk, makeTicket, openBrowser, openers, pruneLaunchFiles, removeLaunchFile, signInFile, signInLink, writeBootstrap, writeLaunchFile } from "../dashboard/console-session.js";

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
  assert.match(page, new RegExp(`<meta http-equiv="refresh" content="0;url=${link.replace(/[.?]/g, "\\$&")}">`));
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
  assert.deepEqual(openers(file, { stateDir: d, platform: "darwin", env: {} }), [["open", [file]]]);
  assert.deepEqual(openers(file, { stateDir: d, platform: "linux", env: {}, read: () => "Linux version 6.1" }), [["xdg-open", [file]]]);
  const win = "\\\\wsl.localhost\\Ubuntu\\home\\me\\.local\\state\\studio\\console\\open-" + "a".repeat(32) + ".html";
  assert.deepEqual(openers(file, { stateDir: d, platform: "linux", env: { WSL_DISTRO_NAME: "U" }, winPath: () => win }), [["wslview", [file]], ["cmd.exe", ["/c", "start", "", win]]]);
  assert.deepEqual(openers(file, { stateDir: d, platform: "linux", env: { WSL_DISTRO_NAME: "U" }, winPath: () => "\\\\wsl$\\U\\x\\open.html" })[1], ["cmd.exe", ["/c", "start", "", "\\\\wsl$\\U\\x\\open.html"]]);
  // A Windows path cmd.exe could misread is dropped: wslview (Linux path) is the only opener left.
  for (const w of [null, "", "C:\\Users\\me\\open.html", "\\\\wsl$\\U\\my dir\\open.html", "\\\\wsl$\\U\\a&calc\\o.html", "\\\\wsl$\\U\\a%PATH%\\o.html", "\\\\wsl$\\U\\a^b\\o.html", "\\\\wsl$\\U\\a\"b\\o.html", "\\\\wsl$\\U\\a|b\\o.html", "\\\\wsl$\\U\\x\\o.html\n", "\\\\evil\\share\\o.html", "\\\\wsl$\\U"]) {
    assert.deepEqual(openers(file, { stateDir: d, platform: "linux", env: { WSL_DISTRO_NAME: "U" }, winPath: () => w }), [["wslview", [file]]], JSON.stringify(w));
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
  assert.deepEqual(calls, [{ cmd: "open", args: [file], opts: { stdio: "ignore", detached: true, shell: false } }]);
  [r] = await run(["fail"], { platform: "darwin", env: {} });
  assert.deepEqual(r, { ok: false, command: null }, "open exited 1: not opened");
  [r] = await run(["ok"], { platform: "linux", env: {}, read: () => "Linux" });
  assert.deepEqual(r, { ok: true, command: "xdg-open" });
  [r, calls] = await run(["fail", "ok"], { platform: "linux", env: { WSL_DISTRO_NAME: "U" }, winPath: () => win });
  assert.deepEqual(r, { ok: true, command: "cmd.exe" }, "wslview failed: cmd.exe");
  assert.deepEqual(calls[1].args, ["/c", "start", "", win]);
  [r] = await run(["enoent", "throw"], { platform: "linux", env: { WSL_DISTRO_NAME: "U" }, winPath: () => win });
  assert.deepEqual(r, { ok: false, command: null });
  const t0 = Date.now();
  [r, calls] = await run(["hang"], { platform: "linux", env: {}, read: () => "Linux" });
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
    assert.equal(c.opts.env, undefined);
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
