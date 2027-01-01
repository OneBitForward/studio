// The research session's state, in the studio state folder (never in a repository): Node built-ins only, small
// and synchronous, so `studio product status`, the Console and the hook can read it cheaply.
//
//   <state>/research/claude/            the research session's own Claude Code config folder (its login; nothing
//                                       of the Director's: no settings, hooks, plugins, CLAUDE.md or memory)
//   <state>/research/venv/              the two web MCP servers, installed from config/research-mcp (lib/research-mcp.js)
//   <state>/research/products/<name>/status.json  the last run: running | done | failed | stopped, why, counts, the sha256
//   <state>/research/products/<name>/runs.jsonl   one line per start (the daily cap)
//   <state>/research/products/<name>/validation.md  the last good document, sanitised, with its untrusted header
//   <state>/research/products/<name>/run/         the current run's private folder (the session's working folder:
//                                                 empty but for the hook's records)
// Products live one level down, so no product name (claude, venv, ...) can collide with the harness's folders.
// Folders are 0700 and files 0600, never symbolic links.
import { chmodSync, closeSync, constants as FS, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { join } from "node:path";
import { DOC_MAX, RUN_ID_RE, sha256 } from "./research-doc.js";
import { withLock } from "./web-hook-io.js";

import { NAME_RE } from "./product-check.js";

export { NAME_RE }; // the one product-name rule (lib/product-check.js)
// stopped: the Director ended the run (studio product research stop); no document was written.
export const RUN_STATES = ["running", "done", "failed", "stopped"];
// The words studio product research takes as subcommands: a product of one of these names cannot be researched
// (studio product new reserves them; an older product with such a name gets a clear refusal).
export const RESEARCH_SUBCOMMANDS = Object.freeze(["login", "notes", "show", "status", "stop"]);
// Starts per product in any 24 hours (the Director's and the Product Lead's together). Who started a run is
// stored as "director" or "product-lead"; "planner" (the old word) is read as "product-lead".
export const startedBy = (by) => (by === "planner" ? "product-lead" : by);
// 10, not a research limit: room for a normal day of re-runs (after a brief change, a usage-limit stop or a failed
// run), while a session that starts runs in a loop is still stopped within the day.
export const DAILY_RUNS = 10;
export const DAY_MS = 24 * 60 * 60 * 1000;
// The stall stop (lib/research.js runSession): minutes without any output from the session. Not a research
// limit: any tool call, tool result or model message starts the quiet period again.
// 60: the final document arrives as one output event, so a long, comprehensive answer must fit in the quiet period.
export const STALL_MINUTES = 60;

export class ResearchError extends Error {
  constructor(message, code = "refused") {
    super(message);
    this.code = code;
  }
}

const checkName = (name) => {
  if (typeof name !== "string" || !NAME_RE.test(name) || name.includes("--")) throw new ResearchError("not a product name", "usage");
};

/** privateDir(dir): a folder of this user, 0700, never a symbolic link (made when missing). */
export function privateDir(dir) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const st = lstatSync(dir);
  if (st.isSymbolicLink() || !st.isDirectory()) throw new ResearchError(`${dir} is not a plain folder`, "state");
  if (typeof process.getuid === "function" && st.uid !== process.getuid()) throw new ResearchError(`${dir} belongs to another user`, "state");
  if ((st.mode & 0o777) !== 0o700) chmodSync(dir, 0o700);
  return dir;
}

export const researchRoot = (stateDir) => join(stateDir, "research");
export const configDir = (stateDir) => join(stateDir, "research", "claude");
export const venvDir = (stateDir) => join(stateDir, "research", "venv");
export const productsRoot = (stateDir) => join(stateDir, "research", "products");
export function productDir(stateDir, name) {
  checkName(name);
  return join(productsRoot(stateDir), name);
}
export const runDir = (stateDir, name) => join(productDir(stateDir, name), "run");

/** ensureProductDir(stateDir, name): <state>/research/products/<name>, every level private. */
export function ensureProductDir(stateDir, name) {
  privateDir(stateDir);
  privateDir(researchRoot(stateDir));
  privateDir(productsRoot(stateDir));
  return privateDir(productDir(stateDir, name));
}

/** writePrivate(file, text): atomic, 0600, never through a link. */
export function writePrivate(file, text) {
  const tmp = `${file}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  writeFileSync(tmp, text, { mode: 0o600, flag: "wx" });
  chmodSync(tmp, 0o600);
  renameSync(tmp, file);
}

/** readSmall(file, max) -> text | null (missing). Not a plain file, or larger than max: null too. */
export function readSmall(file, max) {
  let fd;
  try {
    fd = openSync(file, FS.O_RDONLY | FS.O_NOFOLLOW | FS.O_NONBLOCK);
  } catch {
    return null;
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.size > max) return null;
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

const isPid = (p) => Number.isSafeInteger(p) && p > 1;
const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === "EPERM";
  }
};

/**
 * readStatus(stateDir, name) -> the last run's record, or null when research never ran. A record that says
 * running while its worker process is gone reads as failed ("worker-gone"), so nothing waits forever.
 */
export function readStatus(stateDir, name, { isAlive = alive } = {}) {
  const text = readSmall(join(productDir(stateDir, name), "status.json"), 16 * 1024);
  if (text === null) return null;
  let s;
  try {
    s = JSON.parse(text);
  } catch {
    return { state: "failed", reason: "status-unreadable", message: "the research status file is damaged; run the research again" };
  }
  if (!s || typeof s !== "object" || !RUN_STATES.includes(s.state)) return { state: "failed", reason: "status-unreadable", message: "the research status file is damaged; run the research again" };
  if (s.state === "running" && (!isPid(s.pid) || !isAlive(s.pid))) return { ...s, state: "failed", reason: "worker-gone", message: "the research run stopped without finishing (the machine slept or restarted, or it was killed); run it again" };
  // A done record that read no page was written before such runs were refused (no-sources): it is read as what it
  // is, a failed run without sources, everywhere (the card, the research page, status and show, and what the
  // Validation approval request accepts), never as done with a recommendation.
  if (s.state === "done" && s.fetches === 0) {
    const { recommendation, docSha, ...rest } = s;
    return { ...rest, state: "failed", reason: "no-sources", legacy: true, message: LEGACY_NO_SOURCES, ...(rest.by === undefined ? {} : { by: startedBy(rest.by) }) };
  }
  return s.by === undefined ? s : { ...s, by: startedBy(s.by) };
}

export const LEGACY_NO_SOURCES = "the research read no sources (it read no page), so it is not a validation; run it again";

/** writeStatus(stateDir, name, record) */
export function writeStatus(stateDir, name, record) {
  ensureProductDir(stateDir, name);
  writePrivate(join(productDir(stateDir, name), "status.json"), `${JSON.stringify({ v: 1, ...record })}\n`);
}

/**
 * updateStatus(stateDir, name, fn) -> the record written, or null: fn(current record, as stored) decides under the
 * product's status lock, so a check and its write are one step (a stop never overwrites a run that just finished,
 * and a finishing worker never overwrites a stop). fn returns the new record, or null to leave it as it is.
 */
export function updateStatus(stateDir, name, fn) {
  ensureProductDir(stateDir, name);
  return withLock(join(productDir(stateDir, name), "status.lock"), () => {
    const next = fn(readStatus(stateDir, name, { isAlive: () => true }));
    if (next) writeStatus(stateDir, name, next);
    return next ?? null;
  });
}

/**
 * The Director's stop request (studio product research stop): stop-request.json, bound to one run's token. The
 * worker refuses to launch the session while one is there for its run, and checks again right after launching it.
 */
export function writeStopRequest(stateDir, name, { token, runId }) {
  ensureProductDir(stateDir, name);
  writePrivate(join(productDir(stateDir, name), "stop-request.json"), `${JSON.stringify({ v: 1, token, runId, at: new Date().toISOString() })}\n`);
}
export function stopRequested(stateDir, name, token) {
  const text = readSmall(join(productDir(stateDir, name), "stop-request.json"), 4096);
  if (text === null) return false;
  try {
    return typeof token === "string" && JSON.parse(text)?.token === token;
  } catch {
    return false;
  }
}
export function clearStopRequest(stateDir, name) {
  rmSync(join(productDir(stateDir, name), "stop-request.json"), { force: true });
}

// A run the harness stopped before its session did anything (the launch check, or its start-up event) is taken
// back from the daily limit, at most TAKEBACKS_MAX times per product in 24 hours; after that such runs count too,
// so a launch that keeps failing still stops within the day.
export const TAKEBACKS_MAX = 5;

// startsInDay(text, now) -> the run records of the last 24 hours, counted or taken back.
function startsInDay(text, now) {
  const out = [];
  for (const line of text.split("\n")) {
    try {
      const r = JSON.parse(line);
      const t = Date.parse(r.ts);
      if (Number.isFinite(t) && now - t < DAY_MS && t <= now + 60_000) out.push(r);
    } catch {
      // not a record
    }
  }
  return out;
}

/** runsToday(stateDir, name, now) -> the number of starts in the last 24 hours that count (not taken back). */
export function runsToday(stateDir, name, now = Date.now()) {
  const text = readSmall(join(productDir(stateDir, name), "runs.jsonl"), 256 * 1024) ?? "";
  return startsInDay(text, now).filter((r) => r.uncounted !== true).length;
}

// runsFile: runs.jsonl, a plain file or none (a link or anything else refuses).
function runsFile(stateDir, name) {
  ensureProductDir(stateDir, name);
  const file = join(productDir(stateDir, name), "runs.jsonl");
  const st = lstatSync(file, { throwIfNoEntry: false });
  if (st && (!st.isFile() || st.isSymbolicLink())) throw new ResearchError(`${file} is not a plain file`, "state");
  return file;
}

/** recordStart(stateDir, name, by, now, runId): one run counted against the daily limit (runId lets it be taken back). */
export function recordStart(stateDir, name, by, now = Date.now(), runId) {
  const file = runsFile(stateDir, name);
  // Keep the last 50 lines: the cap only looks back one day (at most DAILY_RUNS counted and TAKEBACKS_MAX taken back).
  const old = (readSmall(file, 256 * 1024) ?? "").split("\n").filter(Boolean).slice(-49);
  writePrivate(file, [...old, JSON.stringify({ ts: new Date(now).toISOString(), by, ...(typeof runId === "string" ? { runId } : {}) })].join("\n") + "\n");
}

/** unrecordStart(stateDir, name, runId): takes back the run recorded for runId (a launch that failed is not counted). */
export function unrecordStart(stateDir, name, runId) {
  if (typeof runId !== "string" || !runId) return;
  const file = runsFile(stateDir, name);
  const lines = (readSmall(file, 256 * 1024) ?? "").split("\n").filter(Boolean);
  const keep = lines.filter((l) => {
    try {
      return JSON.parse(l).runId !== runId;
    } catch {
      return true;
    }
  });
  if (keep.length !== lines.length) writePrivate(file, keep.length ? `${keep.join("\n")}\n` : "");
}

/**
 * takeBackStart(stateDir, name, runId, now) -> true when the run recorded for runId is no longer counted against
 * the daily limit (marked uncounted), false when it stays counted: TAKEBACKS_MAX runs were taken back in the last
 * 24 hours already, or there is no such record.
 */
export function takeBackStart(stateDir, name, runId, now = Date.now()) {
  if (typeof runId !== "string" || !runId) return false;
  const file = runsFile(stateDir, name);
  const text = readSmall(file, 256 * 1024) ?? "";
  if (startsInDay(text, now).filter((r) => r.uncounted === true).length >= TAKEBACKS_MAX) return false;
  let found = false;
  const lines = text.split("\n").filter(Boolean).map((l) => {
    try {
      const r = JSON.parse(l);
      if (r.runId !== runId || r.uncounted === true) return l;
      found = true;
      return JSON.stringify({ ...r, uncounted: true });
    } catch {
      return l;
    }
  });
  if (found) writePrivate(file, `${lines.join("\n")}\n`);
  return found;
}

/**
 * writeAttempt / readAttempt: last-attempt.json, the start that never became a run (it could not be recorded or its
 * worker could not be launched). Kept apart from status.json, so a failed start never replaces the last run's status
 * (a done run, and the Validation approval bound to it, stay as they were).
 */
export function writeAttempt(stateDir, name, record) {
  ensureProductDir(stateDir, name);
  writePrivate(join(productDir(stateDir, name), "last-attempt.json"), `${JSON.stringify({ v: 1, ...record })}\n`);
}
export function readAttempt(stateDir, name) {
  const text = readSmall(join(productDir(stateDir, name), "last-attempt.json"), 16 * 1024);
  if (text === null) return null;
  try {
    const a = JSON.parse(text);
    return a && typeof a === "object" && a.state === "failed" && typeof a.reason === "string" && typeof a.at === "string" ? a : null;
  } catch {
    return null;
  }
}
export function clearAttempt(stateDir, name) {
  rmSync(join(productDir(stateDir, name), "last-attempt.json"), { force: true });
}

/** readDocument(stateDir, name) -> the stored validation.md, or null. */
export const readDocument = (stateDir, name) => readSmall(join(productDir(stateDir, name), "validation.md"), DOC_MAX);

/**
 * statusLine(s) -> one line for `studio product status` and the Console: "not run", "running since ...",
 * "done <date> (...)", "stopped by the Director <date> (...)" or "failed: <why>".
 */
export function statusLine(s) {
  if (!s) return "not run yet";
  const n = (v) => (Number.isSafeInteger(v) && v >= 0 ? v : 0);
  if (s.state === "running") return `running since ${cleanLine(s.startedAt ?? "?").slice(0, 16).replace("T", " ")} UTC`;
  const r = s.refused && Number.isSafeInteger(s.refused.count) && s.refused.count > 0 ? `; ${s.refused.count} call${s.refused.count === 1 ? "" : "s"} refused: ${(Array.isArray(s.refused.reasons) ? s.refused.reasons : []).map((x) => cleanLine(String(x)).slice(0, 160)).join("; ")}` : "";
  if (s.state === "done") return `done ${cleanLine(s.finishedAt ?? "?").slice(0, 10)} (${n(s.searches)} search calls${Number.isSafeInteger(s.searchesRun) && s.searchesRun >= 0 ? `, ${s.searchesRun} searches run by the service` : ""}, ${n(s.fetches)} pages)${s.briefChanged ? "; the brief changed since" : ""}${r}`;
  if (s.state === "stopped") return `stopped by the Director ${cleanLine(s.finishedAt ?? "?").slice(0, 16).replace("T", " ")} UTC (${n(s.searches)} search calls, ${n(s.fetches)} pages so far; no document written)${r}`;
  return `failed: ${cleanLine(s.message ?? s.reason ?? "unknown").slice(0, 400)}${r}`;
}

// Control (C0 and C1), line and paragraph separators, and the invisible and direction characters (Cf).
const UNSAFE = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u2028\u2029\p{Cf}]/gu;
/** cleanText(s): the text without control, invisible or direction characters (newlines and tabs stay). */
export const cleanText = (s) => String(s ?? "").replace(UNSAFE, "");
/** cleanLine(s): cleanText on one line (newlines and tabs become spaces). */
export const cleanLine = (s) => cleanText(String(s ?? "").replace(/[\t\n]+/g, " "));

// ---------- the "research-run" provenance (lib/approvals.js registerProvenance) ----------

export const RESEARCH_PROVENANCE = "research-run";

/**
 * researchProvenance: what a Validation approval binds about the research. bind refuses a request unless the latest
 * run is done, finished before now, wrote the document the request covers (its digest), and analysed the brief
 * the request covers (the brief at the covered commit hashes to the run's briefSha); it returns that run's
 * { id, finishedAt }. lapse: an approval holds only while that run is still the latest one, so a newer run lapses
 * it as soon as it starts, whether it ends done or failed.
 */
export const researchProvenance = Object.freeze({
  bind({ stateDir, name, cov, now, cli = "studio", committed }) {
    const no = (code, message) => ({ ok: false, code, message });
    const again = `run it again: ${cli} product research ${name}`;
    let s;
    try {
      s = readStatus(stateDir, name);
    } catch (e) {
      return no("no-research", `the research state of ${name} cannot be read (${cleanLine(e.message)})`);
    }
    if (!s) return no("no-research", `there is no research run for ${name} to approve; ${again}`);
    if (s.state !== "done") return no("research-not-done", `the latest research run of ${name} is ${s.state === "running" ? "still running; wait until it is done" : `not done (${cleanLine(s.reason ?? s.state).slice(0, 40)}); ${again}`}`);
    const done = Date.parse(s.finishedAt ?? "");
    if (Number.isNaN(done) || done >= now.getTime()) return no("research-not-done", "the latest research run has no finish time before now; ask again once it is done");
    const doc = cov.state.find((e) => e.path === `research/products/${name}/validation.md`);
    if (!doc || s.docSha !== doc.sha256) return no("research-mismatch", `the research document in the state folder is not the one the latest run wrote; ${again}`);
    if (typeof s.runId !== "string" || !RUN_ID_RE.test(s.runId)) return no("research-mismatch", `the latest research run has no run id (it ran before runs had one); ${again}`);
    // The research read the brief as text (research.js committedBrief), so its digest is of that text.
    const brief = committed(`docs/products/${name}/brief.md`);
    if (brief === null || typeof s.briefSha !== "string" || sha256(brief.toString("utf8")) !== s.briefSha) return no("research-mismatch", `the brief committed now is not the one the latest research run analysed; ${again}, then ask`);
    return { ok: true, run: { id: s.runId, finishedAt: new Date(done).toISOString() } };
  },
  lapse({ stateDir, name, binding }) {
    const id = binding?.run?.id;
    if (typeof id !== "string") return "the approval names no research run";
    let s;
    try {
      s = readStatus(stateDir, name);
    } catch {
      s = null;
    }
    if (!s) return "the research run the approval covers is no longer recorded";
    if (s.runId === id) return null;
    const what = s.state === "running" ? "started and is running" : s.state === "failed" ? "ran and failed" : s.state === "stopped" ? "started and was stopped" : "ran";
    return `a newer research run ${what} after this approval, so it no longer covers the latest research`;
  },
  hint: (name, cli = "studio") => `run the research first: ${cli} product research ${name}`,
});
