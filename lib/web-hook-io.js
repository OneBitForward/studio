// What the web hooks share (lib/research-hook.js for the Market Analyst, lib/product-lead-web-hook.js for the
// Product Lead): bounded reads that never follow a link, append-then-count records, the PreToolUse answer, the
// argument checks of the search and page-reader tools, and the stdin-to-stdout runner that fails closed. Node
// built-ins only; the policy itself is lib/web-policy.js.
import { appendFileSync, closeSync, constants as FS, fstatSync, lstatSync, openSync, readSync, realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";

export const FETCH_MAX_LENGTH = 20000;
export const SEARCH_MAX_RESULTS = 20;
export const INPUT_MAX = 16 * 1024 * 1024;
export const RECORD_MAX = 4 * 1024 * 1024;

/** readFileCapped(file, max) -> its text; refuses a link, a non-file or one larger than max bytes. */
export function readFileCapped(file, max) {
  const fd = openSync(file, FS.O_RDONLY | FS.O_NOFOLLOW);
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

/** readRecords(file) -> the JSON objects of a JSON-lines record (a torn line skipped); a missing file is []. */
export function readRecords(file) {
  const st = lstatSync(file, { throwIfNoEntry: false });
  if (!st) return [];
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
  const st = lstatSync(file, { throwIfNoEntry: false });
  if (!st) return 0;
  if (!st.isFile() || st.isSymbolicLink()) throw new Error(`${file} is not a plain file`);
  return readFileCapped(file, RECORD_MAX).split("\n").filter(Boolean).length;
}

/**
 * countAfterAppend(file, record) -> how many records the file holds once this one is appended. Two calls at once
 * can only both be refused at a cap, never both let through.
 */
export function countAfterAppend(file, record) {
  const st = lstatSync(file, { throwIfNoEntry: false });
  if (st && (!st.isFile() || st.isSymbolicLink())) throw new Error(`${file} is not a plain file`);
  appendFileSync(file, `${JSON.stringify(record)}\n`, { mode: 0o600, flag: "a" });
  return countLines(file);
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
 * `|| exit 2`: a block). deadlineMs: a PreToolUse event still unanswered by then is answered "deny" and the
 * process exits, so the hook never reaches the timeout in the settings (a hook that times out leaves the call to
 * the permission rules).
 */
export function runHook(metaUrl, label, handle, { deadlineMs = 0 } = {}) {
  if (!process.argv[1] || realpathSync(process.argv[1]) !== fileURLToPath(metaUrl)) return;
  let timer = null;
  let event = null;
  if (deadlineMs > 0) {
    timer = setTimeout(() => {
      if (event?.hook_event_name === "PostToolUse") process.exit(2);
      process.stdout.write(JSON.stringify(decide("deny", `the ${label} took too long to decide, so the call is refused`)));
      process.exit(0);
    }, deadlineMs);
  }
  readHookEvent()
    .then((ev) => {
      event = ev;
      return handle(ev);
    })
    .then(
      (answer) => {
        if (timer) clearTimeout(timer);
        if (answer) process.stdout.write(JSON.stringify(answer));
        process.exit(0);
      },
      (e) => {
        if (timer) clearTimeout(timer);
        process.stderr.write(`${label}: ${String(e?.message ?? e).slice(0, 200)}\n`);
        process.exit(2);
      },
    );
}
