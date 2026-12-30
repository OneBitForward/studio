// The planner session's Claude Code hook (Notification, UserPromptSubmit, PostToolUse; settings written by
// lib/planner.js). It records only whether the planner is waiting at its terminal:
//
//   node lib/planner-hook.js <state>/planner/<name> <name> notify|working
//
// <dir>/wait.json      {event: "waiting" | "working", ts}   (0600)
// <dir>/notified.json  {ts}                                  (0600): when the Director was last told
//
// Nothing else is ever written: no message text, no tool input, no screen content. For "notify" the hook reads
// its input only to learn notification_type (a fixed word), and counts it as waiting for permission_prompt,
// idle_prompt and elicitation_dialog (or when Claude Code sends no type). A new waiting episode sends ONE
// `studio notify --kind info` with a fixed text naming only the product, at most once an hour per product.
// The hook always exits 0, so it never blocks the session. Node built-ins only (and lib/product-check.js, which is too).
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, closeSync, constants, lstatSync, openSync, readFileSync, readSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { NAME_RE } from "./product-check.js"; // Node built-ins only too

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const WAIT_FILE = "wait.json";
export const NOTIFIED_FILE = "notified.json";
export const NOTIFY_EVERY_MS = 60 * 60 * 1000;
export const WAITING_TYPES = Object.freeze(["permission_prompt", "idle_prompt", "elicitation_dialog"]);
const DIR_RE = /^\/[A-Za-z0-9_.\/+@:-]+$/;
const MAX_INPUT = 256 * 1024;

export const waitingText = (name) => `Planner for ${name} is waiting at its terminal: studio product attach ${name}`;

/** validDir(dir, name): <...>/planner/<name>, a plain folder of this user, mode 0700. */
export function validDir(dir, name) {
  if (typeof dir !== "string" || !DIR_RE.test(dir) || typeof name !== "string" || !NAME_RE.test(name) || name.includes("--")) return false;
  if (basename(dir) !== name || basename(dirname(dir)) !== "planner") return false;
  const st = lstatSync(dir, { throwIfNoEntry: false });
  return Boolean(st && st.isDirectory() && !st.isSymbolicLink() && (typeof process.getuid !== "function" || st.uid === process.getuid()) && (st.mode & 0o777) === 0o700);
}

function readSmallJson(file) {
  try {
    const st = lstatSync(file, { throwIfNoEntry: false });
    if (!st || !st.isFile() || st.size > 256) return null;
    return JSON.parse(readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

/** readWait(dir) -> {event, ts} | null (anything of another shape is null). */
export function readWait(dir) {
  const w = readSmallJson(join(dir, WAIT_FILE));
  return w && (w.event === "waiting" || w.event === "working") && Number.isFinite(w.ts) && Object.keys(w).length === 2 ? { event: w.event, ts: w.ts } : null;
}

function write(file, obj) {
  const tmp = `${file}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(obj)}\n`, { mode: 0o600, flag: "wx" });
  chmodSync(tmp, 0o600);
  renameSync(tmp, file);
}

/** isWaiting(input): from the hook input, only notification_type is looked at. */
export function isWaiting(input) {
  let type;
  try {
    type = JSON.parse(input)?.notification_type;
  } catch {
    type = undefined;
  }
  return type === undefined || type === null || WAITING_TYPES.includes(type);
}

// lock: a short O_EXCL lock so two hooks firing together cannot both start an episode. A lock older than 10 s
// is a leftover of a killed hook.
function lock(dir) {
  const file = join(dir, "hook.lock");
  for (let i = 0; i < 40; i++) {
    try {
      closeSync(openSync(file, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600));
      return () => {
        try {
          unlinkSync(file);
        } catch {
          // gone
        }
      };
    } catch (e) {
      if (e.code !== "EEXIST") return null;
      try {
        if (Date.now() - lstatSync(file).mtimeMs > 10_000) unlinkSync(file);
      } catch {
        // gone meanwhile
      }
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    }
  }
  return null;
}

/**
 * recordEvent({ dir, name, event: "waiting"|"working", now, notify }) -> { wrote, notified }.
 * A waiting episode starts when the state moves to waiting; notify(name) runs once for it, unless the Director
 * was told less than an hour ago.
 */
export function recordEvent({ dir, name, event, now = Date.now(), notify = sendNotice }) {
  const unlock = lock(dir);
  if (!unlock) return { wrote: false, notified: false };
  try {
    const cur = readWait(dir);
    if (cur && cur.event === event) return { wrote: false, notified: false };
    write(join(dir, WAIT_FILE), { event, ts: now });
    if (event !== "waiting") return { wrote: true, notified: false };
    const last = readSmallJson(join(dir, NOTIFIED_FILE));
    if (last && Number.isFinite(last.ts) && now - last.ts < NOTIFY_EVERY_MS && last.ts <= now) return { wrote: true, notified: false };
    write(join(dir, NOTIFIED_FILE), { ts: now });
    notify(name);
    return { wrote: true, notified: true };
  } finally {
    unlock();
  }
}

/** sendNotice(name): `studio notify` in the background, so the hook returns at once. */
export function sendNotice(name, { spawnImpl = spawn } = {}) {
  try {
    spawnImpl(join(ROOT, "bin", "studio"), ["notify", "--project", name, "--kind", "info", waitingText(name)], { detached: true, stdio: "ignore" }).unref();
  } catch {
    // the state is recorded either way; studio product sessions shows it
  }
}

function readInput(fd = 0) {
  const buf = Buffer.alloc(MAX_INPUT);
  let n = 0;
  try {
    for (let r; n < MAX_INPUT && (r = readSync(fd, buf, n, MAX_INPUT - n, null)) > 0; ) n += r;
  } catch {
    // no input
  }
  return buf.subarray(0, n).toString("utf8");
}

export function main(argv, { input = () => readInput(), notify, now } = {}) {
  const [dir, name, kind] = argv;
  if (argv.length !== 3 || !["notify", "working"].includes(kind) || !validDir(dir, name)) return 0;
  if (kind === "notify" && !isWaiting(input())) return 0;
  try {
    recordEvent({ dir, name, event: kind === "notify" ? "waiting" : "working", now, notify });
  } catch {
    // never block the session
  }
  return 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = main(process.argv.slice(2));
