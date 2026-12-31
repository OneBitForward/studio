// What the web hooks share (lib/research-hook.js for the Market Analyst, lib/product-lead-web-hook.js for the
// Product Lead): bounded reads and appends that never follow a link and never wait on a named pipe or device
// (every open is O_NOFOLLOW | O_NONBLOCK and must find a regular file), records counted under a lock, the
// PreToolUse answer, the argument checks of the search and page-reader tools, and the runner that fails closed:
// with a deadline, the decision runs in a child process and this one answers deny when the child has not
// answered in time, whatever the child is stuck on. Node built-ins only; the policy itself is lib/web-policy.js.
import { spawn } from "node:child_process";
import { closeSync, constants as FS, fstatSync, lstatSync, openSync, readSync, realpathSync, statSync, unlinkSync, writeSync } from "node:fs";
import { fileURLToPath } from "node:url";

export const FETCH_MAX_LENGTH = 20000;
export const SEARCH_MAX_RESULTS = 20;
export const INPUT_MAX = 16 * 1024 * 1024;
export const RECORD_MAX = 4 * 1024 * 1024;
const OUTPUT_MAX = 1024 * 1024;

/** readFileCapped(file, max) -> its text; refuses a link, anything but a regular file, or one over max bytes. */
export function readFileCapped(file, max) {
  // O_NONBLOCK: opening a named pipe never waits for a writer; fstat then refuses it.
  const fd = openSync(file, FS.O_RDONLY | FS.O_NOFOLLOW | FS.O_NONBLOCK);
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.size > max) throw new Error(`${file} is not a plain file of at most ${max} bytes`);
    const buf = Buffer.alloc(st.size);
    let off = 0;
    while (off < st.size) {
      const n = readSync(fd, buf, off, st.size - off, off);
      if (n <= 0) break;
      off += n;
    }
    return buf.subarray(0, off).toString("utf8");
  } finally {
    closeSync(fd);
  }
}

/** appendText(file, text): append to a regular file (created 0600); refuses a link, a pipe or a device. */
export function appendText(file, text) {
  let fd;
  try {
    fd = openSync(file, FS.O_WRONLY | FS.O_APPEND | FS.O_CREAT | FS.O_NOFOLLOW | FS.O_NONBLOCK, 0o600);
  } catch (e) {
    // A folder (EISDIR), a link (ELOOP) or a pipe with no reader (ENXIO) in its place.
    if (["EISDIR", "ELOOP", "ENXIO", "EMLINK"].includes(e.code)) throw new Error(`${file} is not a plain file`);
    throw e;
  }
  try {
    if (!fstatSync(fd).isFile()) throw new Error(`${file} is not a plain file`);
    writeSync(fd, text);
  } finally {
    closeSync(fd);
  }
}

/** readRecords(file) -> the JSON objects of a JSON-lines record (a torn line skipped); a missing file is []. */
export function readRecords(file) {
  if (!lstatSync(file, { throwIfNoEntry: false })) return [];
  const out = [];
  for (const line of readFileCapped(file, RECORD_MAX).split("\n")) {
    if (!line) continue;
    try {
      out.push(JSON.parse(line));
    } catch {
      // a torn last line
    }
  }
  return out;
}

/** countLines(file) -> how many records the file holds (0 when missing). */
export function countLines(file) {
  if (!lstatSync(file, { throwIfNoEntry: false })) return 0;
  return readFileCapped(file, RECORD_MAX).split("\n").filter(Boolean).length;
}

/**
 * countAfterAppend(file, record) -> how many records the file holds once this one is appended. Two calls at once
 * can only both be refused at a cap, never both let through.
 */
export function countAfterAppend(file, record) {
  appendText(file, `${JSON.stringify(record)}\n`);
  return countLines(file);
}

export const LOCK_WAIT_MS = 2000;
export const LOCK_STALE_MS = 10_000;
const pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);

/**
 * withLock(file, fn) -> fn(): fn runs while this process holds the lock file (created exclusively, removed after).
 * A lock older than LOCK_STALE_MS (a hook killed while holding it) is taken over; waiting longer than
 * LOCK_WAIT_MS is an error, so the call is refused.
 */
export function withLock(file, fn, { waitMs = LOCK_WAIT_MS, now = Date.now } = {}) {
  const until = now() + waitMs;
  let fd = null;
  for (;;) {
    try {
      fd = openSync(file, FS.O_WRONLY | FS.O_CREAT | FS.O_EXCL | FS.O_NOFOLLOW, 0o600);
      break;
    } catch (e) {
      if (e.code !== "EEXIST") throw e;
      const st = lstatSync(file, { throwIfNoEntry: false });
      if (st && now() - st.mtimeMs > LOCK_STALE_MS) {
        try {
          unlinkSync(file);
        } catch {
          // another process took it over first
        }
        continue;
      }
      if (now() > until) throw new Error("the web quota is busy");
      pause(15);
    }
  }
  try {
    writeSync(fd, String(process.pid));
    return fn();
  } finally {
    closeSync(fd);
    try {
      if (statSync(file).isFile()) unlinkSync(file);
    } catch {
      // gone already
    }
  }
}

// updatedInput (allow only) replaces the tool's input: the page reader gets the normalised address, so the string
// the hook checked is the string fetched (verified with Claude Code 2.1.352 in test/research-e2e.test.js).
export const decide = (decision, reason, updatedInput) => ({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: decision, permissionDecisionReason: reason, ...(updatedInput ? { updatedInput } : {}) } });

/** searchInputProblem(input) -> null when the search's arguments are the known ones in range, else why not. */
export function searchInputProblem(input) {
  if (Object.keys(input).some((k) => !["query", "max_results", "region"].includes(k))) return "the search takes query, max_results and region only";
  if (input.max_results !== undefined && !(Number.isSafeInteger(input.max_results) && input.max_results >= 1 && input.max_results <= SEARCH_MAX_RESULTS)) return `max_results is 1 to ${SEARCH_MAX_RESULTS}`;
  if (input.region !== undefined && !(typeof input.region === "string" && /^(?:[a-z]{2}-[a-z]{2})?$/.test(input.region))) return 'region is a code such as "us-en", or empty';
  return null;
}

/** fetchInputProblem(input, maxLength) -> null when the page reader's arguments are the known ones in range. */
export function fetchInputProblem(input, maxLength = FETCH_MAX_LENGTH) {
  if (Object.keys(input).some((k) => !["url", "max_length", "start_index", "raw"].includes(k))) return "the page reader takes url, max_length, start_index and raw only";
  if (input.max_length !== undefined && !(Number.isSafeInteger(input.max_length) && input.max_length >= 1 && input.max_length <= maxLength)) return `max_length is 1 to ${maxLength}`;
  if (input.start_index !== undefined && !(Number.isSafeInteger(input.start_index) && input.start_index >= 0 && input.start_index <= 10_000_000)) return "start_index is a character position";
  if (input.raw !== undefined && typeof input.raw !== "boolean") return "raw is true or false";
  return null;
}

/** toolInput(ev) -> the event's tool_input when it is a plain object, else null. */
export const toolInput = (ev) => (ev?.tool_input && typeof ev.tool_input === "object" && !Array.isArray(ev.tool_input) ? ev.tool_input : null);

/** readHookEvent(stream) -> the hook's JSON input, at most INPUT_MAX bytes. */
export async function readHookEvent(stream = process.stdin) {
  const chunks = [];
  let size = 0;
  for await (const c of stream) {
    size += c.length;
    if (size > INPUT_MAX) throw new Error("hook input too large");
    chunks.push(c);
  }
  return JSON.parse(Buffer.concat(chunks).toString("utf8"));
}

/**
 * runHook(metaUrl, label, handle, { deadlineMs }): when the file at metaUrl is the program being run, read the
 * event, call handle(event) -> an answer object or null, print it, exit 0. Any error exits 2 (the settings add
 * `|| exit 2`: a block).
 *
 * deadlineMs > 0: this process only reads the event (asynchronously) and supervises; the decision runs in a child
 * (the same program with "--decide" after its arguments). When the child has not answered within deadlineMs of
 * the start, whatever it is stuck on (a read, a lock, a slow disk), it is killed and a PreToolUse event is
 * answered "deny" (any other event exits 2). A child that fails, or prints anything but one answer object,
 * exits 2. So the hook never reaches the timeout in the settings.
 */
export function runHook(metaUrl, label, handle, { deadlineMs = 0 } = {}) {
  if (!process.argv[1] || realpathSync(process.argv[1]) !== fileURLToPath(metaUrl)) return;
  const fail = (e) => {
    process.stderr.write(`${label}: ${String(e?.message ?? e).slice(0, 200)}\n`);
    process.exit(2);
  };
  const worker = process.argv.at(-1) === "--decide";
  if (deadlineMs <= 0 || worker) {
    readHookEvent()
      .then((ev) => handle(ev))
      .then((answer) => {
        if (answer) process.stdout.write(JSON.stringify(answer));
        process.exit(0);
      }, fail);
    return;
  }
  let event = null;
  let child = null;
  const deny = () => {
    if (child) child.kill("SIGKILL");
    if (event && event.hook_event_name !== "PreToolUse") process.exit(2);
    process.stdout.write(JSON.stringify(decide("deny", `the ${label} took too long to decide, so the call is refused`)));
    process.exit(0);
  };
  const timer = setTimeout(deny, deadlineMs);
  readHookEvent()
    .then((ev) => {
      event = ev;
      child = spawn(process.execPath, [process.argv[1], ...process.argv.slice(2), "--decide"], { stdio: ["pipe", "pipe", "pipe"] });
      let out = "";
      let err = "";
      child.stdout.on("data", (d) => {
        out += d;
        if (out.length > OUTPUT_MAX) deny();
      });
      child.stderr.on("data", (d) => {
        if (err.length < 4096) err += d;
      });
      child.on("error", fail);
      // "close", not "exit": the answer is whole only once the child's output has closed.
      child.on("close", (code) => {
        clearTimeout(timer);
        if (code !== 0) fail(err.trim() || `the decision exited ${code}`);
        if (out === "") {
          if (ev?.hook_event_name === "PreToolUse") fail("the decision gave no answer");
          process.exit(0);
        }
        let answer;
        try {
          answer = JSON.parse(out);
        } catch {
          fail("the decision's answer is not JSON");
        }
        if (!answer || typeof answer.hookSpecificOutput !== "object") fail("the decision's answer is not a hook answer");
        process.stdout.write(JSON.stringify(answer));
        process.exit(0);
      });
      child.stdin.on("error", () => {});
      child.stdin.end(JSON.stringify(ev));
    })
    .catch(fail);
}
