// The Product Lead session's Claude Code hook (Notification, UserPromptSubmit, PostToolUse; settings written by
// lib/product-lead.js). It records only whether the Product Lead is waiting at its terminal:
//
//   node lib/product-lead-hook.js <state>/product-lead/<name> <name> notify|working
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
import { chmodSync, closeSync, constants, lstatSync, openSync, readFileSync, readSync, realpathSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { NAME_RE } from "./product-check.js"; // Node built-ins only too

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const WAIT_FILE = "wait.json";
export const NOTIFIED_FILE = "notified.json";
export const NOTIFY_EVERY_MS = 60 * 60 * 1000;
export const WAITING_TYPES = Object.freeze(["permission_prompt", "idle_prompt", "elicitation_dialog"]);
const DIR_RE = /^\/[A-Za-z0-9_.\/+@:-]+$/;
const MAX_INPUT = 256 * 1024;

export const waitingText = (name) => `Product Lead for ${name} is waiting at its terminal: studio product attach ${name}`;

// The Product Lead sessions' folder in the state folder. Before the role was renamed it was <state>/planner; a
// machine that has only that one keeps using it (read and written as before), so nothing is moved or lost.
export const LEAD_DIR = "product-lead";
export const OLD_LEAD_DIR = "planner";

/** leadRoot(stateDir): <state>/product-lead, or <state>/planner while only that (a plain folder) exists. */
export function leadRoot(stateDir) {
  const now = join(stateDir, LEAD_DIR);
  if (lstatSync(now, { throwIfNoEntry: false })) return now;
  const old = join(stateDir, OLD_LEAD_DIR);
  const st = lstatSync(old, { throwIfNoEntry: false });
  return st && st.isDirectory() && !st.isSymbolicLink() ? old : now;
}

// The product-lead skill in this checkout, which studio link links into the Claude config folder.
export const SKILL_SOURCE = resolve(dirname(fileURLToPath(import.meta.url)), "..", "claude", "skills", "product-lead");

/**
 * skillLinkProblem(env, source) -> null, or why the product-lead skill Claude Code would load is not this
 * checkout's: <CLAUDE_CONFIG_DIR or ~/.claude>/skills/product-lead must resolve to SOURCE (a link made by
 * studio link). A missing link, one into another checkout, or one from before the rename all count.
 */
export function skillLinkProblem(env, source = SKILL_SOURCE) {
  const dir = env.CLAUDE_CONFIG_DIR || (env.HOME ? join(env.HOME, ".claude") : "");
  if (!dir || !isAbsolute(dir)) return "there is no Claude config folder (HOME is not an absolute path)";
  const link = join(dir, "skills", "product-lead");
  let real;
  try {
    real = realpathSync(link);
  } catch {
    return `${link} does not exist`;
  }
  let want;
  try {
    want = realpathSync(source);
  } catch {
    return `this checkout has no ${source}`;
  }
  return real === want ? null : `${link} leads to ${real}, not to this checkout's ${want}`;
}

/** validDir(dir, name): <...>/product-lead/<name> (or the older <...>/planner/<name>), a plain folder of this user, mode 0700. */
export function validDir(dir, name) {
  if (typeof dir !== "string" || !DIR_RE.test(dir) || typeof name !== "string" || !NAME_RE.test(name) || name.includes("--")) return false;
  if (basename(dir) !== name || ![LEAD_DIR, OLD_LEAD_DIR].includes(basename(dirname(dir)))) return false;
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
