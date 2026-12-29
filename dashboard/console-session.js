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
// Safety:
// - The directory is 0700 and the file 0600, both owned by this user and never symbolic links. The file
//   is written to a fresh temporary name (O_EXCL | O_NOFOLLOW) and renamed into place, read with
//   O_NOFOLLOW, and removed when the Console exits (only by the Console that wrote it).
// - The browser gets a one-time ticket (valid for a minute, accepted once), not the launch key, so the
//   link that briefly shows in the opener's process arguments is useless after the browser used it.
// - The opener runs without a shell, with one argument: a URL built only from digits, hex and fixed text.
// Residual: any process running as this user can read the file (as it could read the terminal's
// output); a ticket appears in the opener's arguments until the browser opens it (under a minute).
import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { spawn } from "node:child_process";
import { chmodSync, closeSync, constants, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, renameSync, unlinkSync, writeSync, fsyncSync } from "node:fs";
import { request as httpRequest } from "node:http";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const SESSION_FILE = "session.json";
export const TICKET_MS = 60_000;
const MAX_FILE = 1024;
const KEY = /^[0-9a-f]{48}$/;
const NONCE = /^[0-9a-f]{32}$/;
const TICKET = /^(\d{13})\.([0-9a-f]{32})\.([0-9a-f]{64})$/;
// Every link handed to a browser: loopback, a port, and a key or ticket of digits, hex and dots only.
const LINK = /^http:\/\/127\.0\.0\.1:\d{1,5}\/\?[kt]=[0-9a-f.]{1,200}$/;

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

// validRecord: the file's fixed shape, or null.
export function validRecord(r) {
  if (!r || typeof r !== "object" || Array.isArray(r)) return null;
  const ok = r.v === 1 && Number.isInteger(r.port) && r.port >= 1 && r.port <= 65535 && typeof r.key === "string" && KEY.test(r.key) && Number.isInteger(r.pid) && r.pid > 1;
  return ok ? { v: 1, port: r.port, key: r.key, pid: r.pid } : null;
}

// writeBootstrap: write the file atomically (fresh temporary file, then rename over the old one).
export function writeBootstrap(stateDir, { port, key, pid = process.pid }) {
  const record = validRecord({ v: 1, port, key, pid });
  if (!record) throw new SessionError("refusing to write an invalid session record");
  const dir = sessionDir(stateDir, true);
  const file = join(dir, SESSION_FILE);
  const tmp = join(dir, `.session-${randomBytes(8).toString("hex")}.tmp`);
  const fd = openSync(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try {
    writeSync(fd, `${JSON.stringify(record)}\n`);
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

// readBootstrap: { record } or { missing: true }; throws SessionError for anything unsafe or malformed.
export function readBootstrap(stateDir) {
  const dir = sessionDir(stateDir, false);
  if (!dir) return { missing: true };
  const file = join(dir, SESSION_FILE);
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
    if (st.size > MAX_FILE) throw new SessionError(`${file} is too large`);
    const buf = Buffer.alloc(MAX_FILE + 1);
    const n = readSync(fd, buf, 0, buf.length, 0);
    let parsed = null;
    try {
      parsed = JSON.parse(buf.subarray(0, n).toString("utf8"));
    } catch {
      parsed = null;
    }
    const record = validRecord(parsed);
    if (!record) throw new SessionError(`${file} is not a Studio Console session file`);
    return { record };
  } finally {
    closeSync(fd);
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
  if (!Number.isInteger(port) || !TICKET.test(ticket) || !LINK.test(link)) throw new SessionError("refusing to open an unexpected link");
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

// openers: the commands that open a URL in the default browser, in order of preference. Each is a
// program and an argument list, run without a shell. cmd.exe parses its command line itself, so the
// URL is checked against LINK (no spaces, quotes, &, |, ^, % or other characters it treats specially).
export function openers(url, { platform = process.platform, env = process.env, read } = {}) {
  if (!LINK.test(url)) throw new SessionError("refusing to open an unexpected link");
  if (platform === "darwin") return [["open", [url]]];
  if (platform === "linux") {
    if (isWsl(env, read)) return [["wslview", [url]], ["cmd.exe", ["/c", "start", "", url]]];
    return [["xdg-open", [url]]];
  }
  return [];
}

// openBrowser: try each opener until one starts. Never throws; resolves { ok, command }.
export async function openBrowser(url, { platform, env, read, spawnFn = spawn } = {}) {
  let list;
  try {
    list = openers(url, { platform, env, read });
  } catch {
    return { ok: false, command: null };
  }
  for (const [cmd, args] of list) {
    const started = await new Promise((done) => {
      let child;
      try {
        child = spawnFn(cmd, args, { stdio: "ignore", detached: true, shell: false });
      } catch {
        return done(false);
      }
      child.once("error", () => done(false));
      child.once("spawn", () => {
        child.unref();
        done(true);
      });
    });
    if (started) return { ok: true, command: cmd };
  }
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

// openRunning: `studio console open`. Returns the exit code; writes plain lines through out/err.
export async function openRunning({ stateDir, out = (s) => process.stdout.write(s), err = (s) => process.stderr.write(s), alive = pidAlive, identify = checkIdentity, open = openBrowser, now = Date.now } = {}) {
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
  const link = signInLink(port, makeTicket(key, now()));
  const opened = await open(link);
  if (opened.ok) {
    out(`Opened Studio Console in your browser (http://127.0.0.1:${port}).\n`);
    return 0;
  }
  // No browser could be started: the one-time link still works for a minute in this user's terminal.
  out(`Could not open a browser. Open this one-time link within a minute:\n${link}\n`);
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [cmd, ...rest] = process.argv.slice(2);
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
