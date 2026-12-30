// Opening Studio Console signed in, without copying its link out of the terminal.
//
//   node dashboard/console-session.js open     (studio console open)
//
// The running Console writes a session-bootstrap file in the private state directory
// (STUDIO_STATE_DIR/console/session.json: port, launch key, pid). `studio console open`, run by the
// same user, reads it, checks that the process is alive and that the port answers as that Console
// (a challenge only the holder of the key can answer, so the key is never sent to another listener),
// then opens the default browser on a one-time sign-in link to 127.0.0.1.
//
// The link holds a one-time ticket, a bearer credential until it is used, so it never goes into a
// program's arguments or environment (other local users can read those with ps or /proc). Instead it
// goes into a launch file: a tiny HTML page (0600, random name, in the same private folder) whose only
// action is a meta refresh to the link. The opener gets that file's path. The Console deletes the file
// when the ticket is used, after a minute, when it starts and when it exits.
//
// Safety:
// - The directory is 0700 and the file 0600, both owned by this user and never symbolic links. The file
//   is written to a fresh temporary name (O_EXCL | O_NOFOLLOW) and renamed into place, read with
//   O_NOFOLLOW, and removed when the Console exits (only by the Console that wrote it).
// - The browser gets a one-time ticket (valid for a minute, accepted once), not the launch key.
// - The opener runs without a shell, with one argument: the launch file's path, which must be inside the
//   private folder and match the generated name (on WSL, a Windows path of a fixed character set).
// Residual: any process running as this user can read these files (as it could read the terminal's
// output).
import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { execFileSync, spawn } from "node:child_process";
import { chmodSync, closeSync, constants, existsSync, fstatSync, lstatSync, realpathSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, renameSync, unlinkSync, writeSync, fsyncSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { homedir } from "node:os";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const SESSION_FILE = "session.json";
export const TICKET_MS = 60_000;
const MAX_FILE = 1024;
const KEY = /^[0-9a-f]{48}$/;
const NONCE = /^[0-9a-f]{32}$/;
const TICKET = /^(\d{13})\.([0-9a-f]{32})\.([0-9a-f]{64})$/;
// Every link handed to a browser: loopback, a port, and a key or ticket of digits, hex and dots only.
const LINK = /^http:\/\/127\.0\.0\.1:\d{1,5}\/\?[kt]=[0-9a-f.]{1,200}$/;
// Launch files: open-<the ticket's nonce>.html, so the Console can delete the one whose ticket was used.
const LAUNCH_NAME = /^open-([0-9a-f]{32})\.html$/;
// A Windows path from `wslpath -w` that cmd.exe cannot misread: \\wsl$\ or \\wsl.localhost\, then
// letters, digits, dot, dash and underscore only (no spaces, quotes, &, |, ^, % or < >).
const WIN_PATH = /^\\\\wsl(?:\.localhost|\$)\\[A-Za-z0-9._-]{1,64}(?:\\[A-Za-z0-9._-]{1,255}){1,64}$/;
const OPENER_WAIT_MS = 5_000;

export class SessionError extends Error {}

const uid = () => (typeof process.getuid === "function" ? process.getuid() : null);

// stateDirOf: STUDIO_STATE_DIR (absolute; bin/studio expands ~/), or the schema default.
export function stateDirOf(env = process.env, home = homedir()) {
  const d = env.STUDIO_STATE_DIR || join(home, ".local", "state", "studio");
  if (typeof d !== "string" || !d.startsWith("/")) throw new SessionError("STUDIO_STATE_DIR must be an absolute path");
  return d;
}

// privateDir: a directory that is ours alone (not a symbolic link, owned by this user, 0700).
function privateDir(dir, { create }) {
  if (create) mkdirSync(dir, { recursive: true, mode: 0o700 });
  const st = lstatSync(dir, { throwIfNoEntry: false });
  if (!st) return null;
  if (st.isSymbolicLink() || !st.isDirectory()) throw new SessionError(`${dir} is not a directory (a symbolic link is refused)`);
  if (uid() !== null && st.uid !== uid()) throw new SessionError(`${dir} is not owned by this user`);
  if ((st.mode & 0o077) !== 0) {
    if (!create) throw new SessionError(`${dir} can be read by other users; expected mode 700`);
    chmodSync(dir, 0o700);
  }
  return dir;
}

const sessionDir = (stateDir, create) => {
  if (!privateDir(stateDir, { create })) return null;
  return privateDir(join(stateDir, "console"), { create });
};

// validRecord: the file's fixed shape, or null. The Console service (studio console install) also records
// service: true, the checkout's HEAD it started from and when it started (studio doctor compares them).
const HEAD = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
export function validRecord(r) {
  if (!r || typeof r !== "object" || Array.isArray(r)) return null;
  const ok = r.v === 1 && Number.isInteger(r.port) && r.port >= 1 && r.port <= 65535 && typeof r.key === "string" && KEY.test(r.key) && Number.isInteger(r.pid) && r.pid > 1;
  if (!ok) return null;
  if (r.service !== undefined && r.service !== true) return null;
  if (r.head !== undefined && !(typeof r.head === "string" && HEAD.test(r.head))) return null;
  if (r.started !== undefined && !(Number.isInteger(r.started) && r.started > 0)) return null;
  const extra = { ...(r.service ? { service: true } : {}), ...(r.head ? { head: r.head } : {}), ...(r.started ? { started: r.started } : {}) };
  return { v: 1, port: r.port, key: r.key, pid: r.pid, ...extra };
}

// writePrivate STATE NAME TEXT: write console/NAME atomically (a fresh 0600 temporary file, O_EXCL |
// O_NOFOLLOW, then renamed over the old one) in the private folder.
function writePrivate(stateDir, name, text) {
  const dir = sessionDir(stateDir, true);
  const file = join(dir, name);
  const tmp = join(dir, `.session-${randomBytes(8).toString("hex")}.tmp`);
  const fd = openSync(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try {
    writeSync(fd, text);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  try {
    renameSync(tmp, file);
  } catch (e) {
    try { unlinkSync(tmp); } catch { /* already gone */ }
    throw e;
  }
  return file;
}

// readPrivate STATE NAME MAX: { parsed } (the JSON, or null when it does not parse) or { missing: true };
// throws SessionError for a symbolic link, another owner, a loose mode, a non-file or a file over MAX bytes.
function readPrivate(stateDir, name, max) {
  const dir = sessionDir(stateDir, false);
  if (!dir) return { missing: true };
  const file = join(dir, name);
  let fd;
  try {
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch (e) {
    if (e.code === "ENOENT") return { missing: true };
    if (e.code === "ELOOP" || e.code === "EMLINK") throw new SessionError(`${file} is a symbolic link; refusing it`);
    throw new SessionError(`cannot read ${file}`);
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) throw new SessionError(`${file} is not a regular file`);
    if (uid() !== null && st.uid !== uid()) throw new SessionError(`${file} is not owned by this user`);
    if ((st.mode & 0o077) !== 0) throw new SessionError(`${file} can be read by other users; expected mode 600`);
    if (st.size > max) throw new SessionError(`${file} is too large`);
    const buf = Buffer.alloc(max + 1);
    const n = readSync(fd, buf, 0, buf.length, 0);
    try {
      return { parsed: JSON.parse(buf.subarray(0, n).toString("utf8")), file };
    } catch {
      return { parsed: null, file };
    }
  } finally {
    closeSync(fd);
  }
}

// writeBootstrap: write the session file (writePrivate).
export function writeBootstrap(stateDir, { port, key, pid = process.pid, service, head, started }) {
  const record = validRecord({ v: 1, port, key, pid, service, head, started });
  if (!record) throw new SessionError("refusing to write an invalid session record");
  return writePrivate(stateDir, SESSION_FILE, `${JSON.stringify(record)}\n`);
}

// readBootstrap: { record } or { missing: true }; throws SessionError for anything unsafe or malformed.
export function readBootstrap(stateDir) {
  const r = readPrivate(stateDir, SESSION_FILE, MAX_FILE);
  if (r.missing) return r;
  const record = validRecord(r.parsed);
  if (!record) throw new SessionError(`${r.file} is not a Studio Console session file`);
  return { record };
}

// ---------- signed-in sessions that survive a restart of the Console service ----------
// Only the service keeps them (console/sessions.json, 0600 in the 0700 folder, never a symbolic link): a
// foreground Console keeps them in memory only, as before. The file holds the CSRF token and, per session,
// only the SHA-256 of its cookie value (the cookie itself is never written), its absolute expiry (it is not
// extended by a restart or by use) and, for a remote session, the Tailscale login, device ID and the
// `remote on` time it is bound to. Anything unreadable or out of shape is ignored: the Console then starts
// with no sessions and a new CSRF token (everyone signs in again), never with a partial store.
export const SESSIONS_FILE = "sessions.json";
export const SESSION_MS = 7 * 24 * 60 * 60_000;
export const MAX_STORED = 50;
const MAX_STORE = 64 * 1024;
const HEX64 = /^[0-9a-f]{64}$/;
export const sessionHash = (sid) => createHash("sha256").update(String(sid)).digest("hex");
const plain = (v, max) => typeof v === "string" && v.length > 0 && v.length <= max && !/[\u0000-\u001f\u007f]/.test(v);

// validStore R NOW: { csrf, local: [{h, exp}], remote: [{h, exp, login, id, at}] } with expired entries
// dropped (and any expiry further away than SESSION_MS refused), or null.
export function validStore(r, now = Date.now()) {
  if (!r || typeof r !== "object" || Array.isArray(r) || r.v !== 1 || typeof r.csrf !== "string" || !HEX64.test(r.csrf)) return null;
  if (!Array.isArray(r.local) || !Array.isArray(r.remote) || r.local.length > MAX_STORED || r.remote.length > MAX_STORED) return null;
  const live = (s) => s && typeof s === "object" && typeof s.h === "string" && HEX64.test(s.h) && Number.isInteger(s.exp) && s.exp <= now + SESSION_MS;
  if (!r.local.every(live) || !r.remote.every((s) => live(s) && plain(s.login, 320) && plain(s.id, 128) && plain(s.at, 64))) return null;
  return {
    csrf: r.csrf,
    local: r.local.filter((s) => s.exp > now).map(({ h, exp }) => ({ h, exp })),
    remote: r.remote.filter((s) => s.exp > now).map(({ h, exp, login, id, at }) => ({ h, exp, login, id, at })),
  };
}

// saveSessions STATE STORE: write the store (expired entries dropped). Throws on an unsafe folder.
export function saveSessions(stateDir, { csrf, local, remote }, now = Date.now()) {
  const keep = (list) => list.filter((s) => s.exp > now).slice(-MAX_STORED);
  const store = validStore({ v: 1, csrf, local: keep(local), remote: keep(remote) }, now);
  if (!store) throw new SessionError("refusing to write an invalid session store");
  return writePrivate(stateDir, SESSIONS_FILE, `${JSON.stringify({ v: 1, ...store })}\n`);
}

// loadSessions STATE: the stored sessions, or null (none, unsafe or malformed). Never throws.
export function loadSessions(stateDir, now = Date.now()) {
  try {
    const r = readPrivate(stateDir, SESSIONS_FILE, MAX_STORE);
    return r.missing ? null : validStore(r.parsed, now);
  } catch {
    return null;
  }
}

// removeBootstrap: remove the file, but only when it is still the one this Console wrote (same key).
export function removeBootstrap(stateDir, key) {
  try {
    const { record } = readBootstrap(stateDir);
    if (record && record.key === key) unlinkSync(join(stateDir, "console", SESSION_FILE));
    return Boolean(record && record.key === key);
  } catch {
    return false;
  }
}

// launchHtml: the launch file's page. Its only action is a meta refresh to the sign-in link (no script);
// it sends no referrer, and has a plain link for a browser that ignores the refresh.
export function launchHtml(link) {
  if (!LINK.test(link) || !link.includes("/?t=")) throw new SessionError("refusing to write an unexpected link");
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta name="referrer" content="no-referrer">
<meta http-equiv="refresh" content="0;url=${link}">
<title>Opening Studio Console</title>
</head>
<body>
<p><a href="${link}" rel="noreferrer">Open Studio Console</a></p>
</body>
</html>
`;
}

// writeLaunchFile: the launch file for a sign-in link, 0600 in the private folder, created exclusively
// (O_EXCL | O_NOFOLLOW: never through a link, never over another file). Returns its path.
export function writeLaunchFile(stateDir, link) {
  const body = launchHtml(link);
  const nonce = TICKET.exec(link.slice(link.indexOf("?t=") + 3))?.[2];
  if (!nonce) throw new SessionError("refusing to write an unexpected link");
  const dir = sessionDir(stateDir, true);
  const file = join(dir, `open-${nonce}.html`);
  const fd = openSync(file, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try {
    writeSync(fd, body);
  } finally {
    closeSync(fd);
  }
  return file;
}

// launchPathOk: a path the opener may be given: exactly <stateDir>/console/open-<32 hex>.html.
export function launchPathOk(stateDir, file) {
  if (typeof stateDir !== "string" || typeof file !== "string" || !stateDir.startsWith("/")) return false;
  return LAUNCH_NAME.test(basename(file)) && file === join(stateDir, "console", basename(file)) && file.startsWith("/");
}

// removeLaunchFile: delete the launch file of a used ticket (by its nonce). Never throws.
export function removeLaunchFile(stateDir, nonce) {
  if (!isNonce(nonce)) return false;
  try {
    unlinkSync(join(stateDir, "console", `open-${nonce}.html`));
    return true;
  } catch {
    return false;
  }
}

// pruneLaunchFiles: delete launch files older than maxAgeMs (0: all of them). Only in a safe private
// folder; never throws. Returns how many were removed.
export function pruneLaunchFiles(stateDir, { maxAgeMs = TICKET_MS, now = Date.now() } = {}) {
  let removed = 0;
  try {
    const dir = sessionDir(stateDir, false);
    if (!dir) return 0;
    for (const name of readdirSync(dir)) {
      if (!LAUNCH_NAME.test(name)) continue;
      const file = join(dir, name);
      const st = lstatSync(file, { throwIfNoEntry: false });
      if (!st || !(st.isFile() || st.isSymbolicLink())) continue;
      if (maxAgeMs > 0 && now - st.mtimeMs <= maxAgeMs) continue;
      try {
        unlinkSync(file);
        removed++;
      } catch { /* gone already */ }
    }
  } catch { /* an unsafe or unreadable folder is left alone */ }
  return removed;
}

const hmac = (key, label, text) => createHmac("sha256", key).update(`${label}\n${text}`).digest("hex");
const sameHex = (a, b) => typeof a === "string" && typeof b === "string" && a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

// identifyProof: what the Console answers to a challenge; only the holder of the key can compute it.
export const identifyProof = (key, nonce) => hmac(key, "studio-console-identify", nonce);

// ticket: a one-time sign-in token for the browser, derived from the key (the key itself is not in it).
export function makeTicket(key, now = Date.now(), nonce = randomBytes(16).toString("hex")) {
  return `${now}.${nonce}.${hmac(key, "studio-console-ticket", `${now}.${nonce}`)}`;
}

// createTicketCheck: the server's side. A ticket is accepted once, within TICKET_MS of being made.
export function createTicketCheck(key, { now = Date.now, max = 1000 } = {}) {
  const used = new Map(); // nonce -> expiry
  return (ticket) => {
    const m = TICKET.exec(typeof ticket === "string" ? ticket : "");
    if (!m) return false;
    const t = Number(m[1]);
    const at = now();
    for (const [n, exp] of used) if (exp < at) used.delete(n);
    if (t > at + 5_000 || at - t > TICKET_MS || used.has(m[2]) || used.size >= max) return false;
    if (!sameHex(m[3], hmac(key, "studio-console-ticket", `${m[1]}.${m[2]}`))) return false;
    used.set(m[2], t + TICKET_MS);
    return true;
  };
}

// checkIdentity: does 127.0.0.1:port answer the challenge as the Console that holds `key`? The key
// never leaves this process: only a random nonce goes out, and the answer is compared here.
export function checkIdentity(port, key, { timeoutMs = 2000, nonce = randomBytes(16).toString("hex") } = {}) {
  return new Promise((done) => {
    let settled = false;
    const finish = (v) => {
      if (!settled) {
        settled = true;
        done(v);
      }
    };
    const req = httpRequest({ host: "127.0.0.1", port, path: `/console/identify?nonce=${nonce}`, method: "GET", headers: { Host: `127.0.0.1:${port}`, Accept: "application/json" }, timeout: timeoutMs }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (c) => {
        body += c;
        if (body.length > MAX_FILE) {
          req.destroy();
          finish(false);
        }
      });
      res.on("end", () => {
        if (res.statusCode !== 200 || !String(res.headers["content-type"] ?? "").startsWith("application/json")) return finish(false);
        try {
          finish(sameHex(JSON.parse(body).proof, identifyProof(key, nonce)));
        } catch {
          finish(false);
        }
      });
      res.on("error", () => finish(false));
    });
    req.on("timeout", () => {
      req.destroy();
      finish(false);
    });
    req.on("error", () => finish(false));
    req.end();
  });
}

export const isNonce = (n) => typeof n === "string" && NONCE.test(n);

// signInLink: the one-time link the browser opens. Throws for anything but the fixed shape.
export function signInLink(port, ticket) {
  const link = `http://127.0.0.1:${port}/?t=${ticket}`;
  if (!Number.isInteger(port) || port < 1 || port > 65535 || !TICKET.test(ticket) || !LINK.test(link)) throw new SessionError("refusing to open an unexpected link");
  return link;
}

// isWsl: Linux under Windows Subsystem for Linux.
export function isWsl(env = process.env, read = (p) => readFileSync(p, "utf8")) {
  if (env.WSL_DISTRO_NAME || env.WSL_INTEROP) return true;
  try {
    return /microsoft/i.test(read("/proc/version"));
  } catch {
    return false;
  }
}

// windowsPath: `wslpath -w <file>` (no shell), or null when it fails. wslpath is an absolute system path
// (never found through PATH) and runs with the minimal opener environment, so no shim can receive the
// private launch-file path; its output is bounded and the caller still checks it against WIN_PATH.
function windowsPath(file, { env = process.env, exists = existsSync, stat = lstatSync, real = realpathSync } = {}) {
  const wslpath = systemOpener("wslpath", { exists, stat, real });
  if (!wslpath) return null;
  try {
    return execFileSync(wslpath, ["-w", file], { encoding: "utf8", timeout: 2000, maxBuffer: 4096, env: openerEnv(env, "linux", { stat }), stdio: ["ignore", "pipe", "ignore"] }).trim();
  } catch {
    return null;
  }
}

// openers: the commands that open the launch file in the default browser, in order of preference. Each
// is an absolute program path and an argument list, run without a shell; the only argument that varies is the launch
// file's path (checked by launchPathOk; it starts with "/", so it is never read as an option). Neither
// the ticket nor the key is in any argument. cmd.exe parses its command line itself, so on WSL it only
// gets a Windows path that matches WIN_PATH; wslview takes the Linux path.
// Openers are absolute paths, never looked up through PATH (a terminal app can put its own shim first,
// and PATH is not trusted) and never redirected by BROWSER or any other environment variable.
const MAC_OPEN = "/usr/bin/open";
const LINUX_DIRS = ["/usr/bin", "/bin", "/usr/local/bin"];
const WSL_CMD = "/mnt/c/Windows/System32/cmd.exe";

// A program or directory in /usr/local/bin counts only when it is root-owned and not group- or
// world-writable (the file and its directory); a symbolic link counts only when its target passes the
// same test. /usr/bin and /bin are the operating system's own and are not checked.
const LOCAL_BIN = "/usr/local/bin";
function rootOnly(st) {
  return Boolean(st) && st.uid === 0 && (st.mode & 0o022) === 0;
}
export function localDirTrusted(stat = lstatSync) {
  try {
    const st = stat(LOCAL_BIN);
    return st.isDirectory() && rootOnly(st);
  } catch {
    return false;
  }
}
function localFileTrusted(path, { stat, real }) {
  try {
    let target = path;
    let st = stat(path);
    if (st.isSymbolicLink()) {
      target = real(path);
      st = stat(target);
    }
    return st.isFile() && rootOnly(st) && rootOnly(stat(dirname(target)));
  } catch {
    return false;
  }
}

// systemOpener: the absolute path of `name` in the first fixed system directory that has it (and, in
// /usr/local/bin, passes the ownership test), else null.
function systemOpener(name, { exists = existsSync, stat = lstatSync, real = realpathSync } = {}) {
  for (const dir of LINUX_DIRS) {
    const path = `${dir}/${name}`;
    if (!exists(path)) continue;
    if (dir === LOCAL_BIN && !(localDirTrusted(stat) && localFileTrusted(path, { stat, real }))) continue;
    return path;
  }
  return null;
}

export function openers(file, { stateDir, platform = process.platform, env = process.env, read, winPath = windowsPath, exists = existsSync, stat = lstatSync, real = realpathSync } = {}) {
  const sys = { exists, stat, real };
  if (!launchPathOk(stateDir, file)) throw new SessionError("refusing to open an unexpected file");
  if (platform === "darwin") return [[MAC_OPEN, [file]]];
  if (platform === "linux") {
    const list = [];
    if (!isWsl(env, read)) {
      const xdg = systemOpener("xdg-open", sys);
      if (xdg) list.push([xdg, [file]]);
      return list;
    }
    const view = systemOpener("wslview", sys);
    if (view) list.push([view, [file]]);
    const w = winPath(file, { env, ...sys });
    if (typeof w === "string" && WIN_PATH.test(w) && exists(WSL_CMD)) list.push([WSL_CMD, ["/c", "start", "", w]]);
    return list;
  }
  return [];
}

// openerEnv: the environment an opener runs with, built from scratch. xdg-open is a shell script that
// honours BROWSER and finds its helpers through PATH, so neither the caller's PATH nor BROWSER (nor
// LD_*, DYLD_*, NODE_OPTIONS, BASH_ENV, ENV) may reach it. Only the names that locate the desktop
// session are copied, and only plain strings. WSL_DISTRO_NAME and WSL_INTEROP let wslview and cmd.exe
// reach Windows; WSLENV is not needed for that, so it is not passed. /usr/local/bin stays on the PATH
// only while that directory is root-owned and not group- or world-writable.
// Residual (accepted): the desktop's handler lookup on Linux follows the user's XDG_*, DBUS and HOME
// settings, which are kept (dropping them breaks Flatpak and NixOS desktops). A process running as the
// same user that rewrites them can choose the handler; it could already run anything as that user.
// macOS resolves the handler by user id and is unaffected.
const OPENER_ENV = [
  "HOME", "USER", "LOGNAME", "LANG", "LC_ALL", "DISPLAY", "WAYLAND_DISPLAY", "XAUTHORITY", "XDG_RUNTIME_DIR", "XDG_CURRENT_DESKTOP",
  "XDG_SESSION_TYPE", "XDG_DATA_DIRS", "XDG_CONFIG_DIRS", "XDG_CONFIG_HOME", "XDG_DATA_HOME", "DBUS_SESSION_BUS_ADDRESS",
  "DESKTOP_SESSION", "KDE_FULL_SESSION", "GNOME_DESKTOP_SESSION_ID", "WSL_DISTRO_NAME", "WSL_INTEROP",
];
export function openerEnv(env = process.env, platform = process.platform, { stat = lstatSync } = {}) {
  const local = platform !== "darwin" && localDirTrusted(stat);
  const out = { PATH: local ? "/usr/bin:/bin:/usr/local/bin" : "/usr/bin:/bin" };
  for (const k of OPENER_ENV) {
    const v = env[k];
    if (typeof v === "string" && !/[\0\r\n]/.test(v)) out[k] = v;
  }
  return out;
}

// runOpener: start one opener and wait for its exit status (open, xdg-open, wslview and start return
// quickly). Exit 0: opened. A failure to start or another status: not opened. Still running after
// waitMs: it is the browser itself in the foreground (some xdg-open fallbacks), so it counts as opened.
export function runOpener(spawnFn, cmd, args, waitMs, env) {
  return new Promise((done) => {
    let child;
    try {
      child = spawnFn(cmd, args, { stdio: "ignore", detached: true, shell: false, env });
    } catch {
      return done(false);
    }
    const timer = setTimeout(() => {
      child.unref?.();
      done(true);
    }, waitMs);
    timer.unref?.();
    child.once("error", () => {
      clearTimeout(timer);
      done(false);
    });
    child.once("exit", (code) => {
      clearTimeout(timer);
      done(code === 0);
    });
  });
}

// openBrowser: try each opener until one succeeds. Never throws; resolves { ok, command }.
export async function openBrowser(file, { stateDir, platform = process.platform, env = process.env, read, winPath, exists, stat, real, spawnFn = spawn, waitMs = OPENER_WAIT_MS } = {}) {
  let list;
  try {
    list = openers(file, { stateDir, platform, env, read, winPath, exists, stat, real });
  } catch {
    return { ok: false, command: null };
  }
  const childEnv = openerEnv(env, platform, stat ? { stat } : undefined);
  for (const [cmd, args] of list) if (await runOpener(spawnFn, cmd, args, waitMs, childEnv)) return { ok: true, command: basename(cmd) };
  return { ok: false, command: null };
}

// shouldAutoOpen: `studio console` opens the browser only in an interactive terminal, unless turned off
// (--no-open or STUDIO_CONSOLE_OPEN=0), and never in CI or under the test runner.
export function shouldAutoOpen({ argv = process.argv.slice(2), env = process.env, isTTY = Boolean(process.stdout.isTTY) } = {}) {
  if (argv.includes("--no-open") || env.STUDIO_CONSOLE_OPEN === "0") return false;
  if (env.CI || env.NODE_TEST_CONTEXT || env.STUDIO_TEST_MODE) return false;
  return isTTY;
}

export function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === "EPERM";
  }
}

const START = "studio console";

// signInFile: a fresh ticket for the Console on `port`, written to a launch file. Returns { file, link, nonce }.
export function signInFile(stateDir, port, key, now = Date.now()) {
  const ticket = makeTicket(key, now);
  const link = signInLink(port, ticket);
  return { file: writeLaunchFile(stateDir, link), link, nonce: ticket.split(".")[1] };
}

// autoOpen: `studio console` opening the browser on start. True when a browser opened; without a state
// directory (no launch file possible) or when no opener works, false (and no launch file is left).
export async function autoOpen({ stateDir, port, key, open = (file) => openBrowser(file, { stateDir }) }) {
  if (!stateDir) return false;
  let launch;
  try {
    launch = signInFile(stateDir, port, key);
  } catch {
    return false;
  }
  if ((await open(launch.file)).ok) return true;
  removeLaunchFile(stateDir, launch.nonce);
  return false;
}

// openRunning: `studio console open`. Returns the exit code; writes plain lines through out/err.
// When no browser opens, the one-time link is printed only to an interactive terminal (never into a
// log or a pipe).
export async function openRunning({ stateDir, out = (s) => process.stdout.write(s), err = (s) => process.stderr.write(s), alive = pidAlive, identify = checkIdentity, open = (file) => openBrowser(file, { stateDir }), now = Date.now, isTTY = Boolean(process.stdout.isTTY) } = {}) {
  let found;
  try {
    found = readBootstrap(stateDir);
  } catch (e) {
    err(`studio console open: ${e instanceof SessionError ? e.message : "cannot read the session file"}\n`);
    return 1;
  }
  if (found.missing) {
    err(`No Studio Console is running for this user. Start it with: ${START}\n`);
    return 1;
  }
  const { port, key, pid } = found.record;
  if (!alive(pid)) {
    removeBootstrap(stateDir, key);
    err(`The Studio Console that was running has stopped. Start it again with: ${START}\n`);
    return 1;
  }
  if (!(await identify(port, key))) {
    err(`Port ${port} does not answer as the running Studio Console, so nothing was opened. Restart it with: ${START}\n`);
    return 1;
  }
  let launch;
  try {
    launch = signInFile(stateDir, port, key, now());
  } catch (e) {
    err(`studio console open: ${e instanceof SessionError ? e.message : "cannot write the launch file"}\n`);
    return 1;
  }
  const opened = await open(launch.file);
  if (opened.ok) {
    out(`Opened Studio Console in your browser (http://127.0.0.1:${port}).\n`);
    return 0;
  }
  removeLaunchFile(stateDir, launch.nonce);
  if (isTTY) {
    // This user's terminal only: the link works once, within a minute.
    out(`Could not open a browser. Open this one-time link within a minute:\n${launch.link}\n`);
    return 0;
  }
  err(`Could not open a browser. Run studio console open in an interactive terminal, or open the link printed where the Console is running.\n`);
  return 1;
}

// foregroundConsole STATE: the record of a Console started in a terminal (not the service) that is running
// for this user: its process is alive and its port answers the identity challenge (a stale file whose pid
// was reused never counts). Null otherwise; never throws.
export async function foregroundConsole(stateDir, { alive = pidAlive, identify = checkIdentity } = {}) {
  let record;
  try {
    ({ record } = readBootstrap(stateDir));
  } catch {
    return null;
  }
  if (!record || record.service || !alive(record.pid)) return null;
  return (await identify(record.port, record.key)) ? record : null;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [cmd, ...rest] = process.argv.slice(2);
  // foreground: exit 0 and print the port when a Console runs in a terminal (studio console install|start|restart refuse then).
  if (cmd === "foreground" && !rest.length) {
    let found = null;
    try {
      found = await foregroundConsole(stateDirOf());
    } catch {
      found = null;
    }
    if (found) console.log(found.port);
    process.exit(found ? 0 : 1);
  }
  if (cmd !== "open" || rest.length) {
    console.error("usage: studio console open");
    process.exit(2);
  }
  let stateDir;
  try {
    stateDir = stateDirOf();
  } catch (e) {
    console.error(`studio console open: ${e.message}`);
    process.exit(1);
  }
  process.exitCode = await openRunning({ stateDir });
}
