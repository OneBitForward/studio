// studio product pr: the harness-written state of a product's slices, <state>/product-pr/<name>/slices.json (0600 in
// a 0700 folder), and the one lock per product every writer takes. Node built-ins and leaf modules only, so studio
// product status and the Console can read it without loading the rest.
//
//   { v: 1, product, slices: [slice, ...] }   the last slice is the current one
//   slice: { v: 1, n, slug, branch, state, pushedSha, baseSha, pushedAt, pr: { number, url } | null, round,
//            roundLimit, checks, reviews, reviewIds, acceptedLows, question, approved, ackForeign, directorNote,
//            worker: { pid, token, startedAt } | null, lastError, mergedSha, mergedAt, nextDone, updatedAt }
//
// A reader never throws (readSlices): a file that is missing, too large, not JSON or not of this shape reads as
// { ok: false, problem } with no slices. The harness re-derives what it can from GitHub (the open pull request of the
// slice's branch, its head) instead of trusting a damaged file.
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, closeSync, constants, lstatSync, mkdirSync, openSync, readFileSync, renameSync, unlinkSync, writeFileSync, writeSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { NAME_RE } from "./product-check.js";

export const STATE_VERSION = 1;
export const STATES = Object.freeze(["pushed", "open", "ci-failed", "reviewing", "changes-needed", "needs-director", "merging", "merged", "closed", "stalled", "error"]);
// The states a worker leaves for the session or the Director (nothing runs until one of them acts).
export const WAITING = Object.freeze(["ci-failed", "changes-needed", "needs-director", "merged", "closed", "stalled", "error"]);
const SHA = /^[0-9a-f]{40}$/;
const REPO_RE = /^[A-Za-z0-9](?:[A-Za-z0-9-]{0,38})\/[A-Za-z0-9._-]{1,100}$/;
const BRANCH_RE = /^[A-Za-z0-9][A-Za-z0-9._\/-]{0,99}$/;
const REF_RE = /^Q-\d{1,9}$/;
const MAX_BYTES = 1024 * 1024;
const LOCK_STALE_MS = 10 * 60 * 1000;

export const prRoot = (stateDir) => join(stateDir, "product-pr");
export function productPrDir(stateDir, name) {
  if (!NAME_RE.test(String(name)) || String(name).includes("--")) throw new Error("not a product name");
  return join(prRoot(stateDir), name);
}
const slicesFile = (stateDir, name) => join(productPrDir(stateDir, name), "slices.json");

function privateDir(dir) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const st = lstatSync(dir);
  if (st.isSymbolicLink() || !st.isDirectory()) throw new Error(`${dir} is not a plain folder`);
  if (typeof process.getuid === "function" && st.uid !== process.getuid()) throw new Error(`${dir} belongs to another user`);
  if ((st.mode & 0o777) !== 0o700) chmodSync(dir, 0o700);
  return dir;
}

/** ensureDirs(stateDir, name): <state>/product-pr/<name>, each 0700, never a symbolic link. */
export function ensureDirs(stateDir, name) {
  privateDir(stateDir);
  privateDir(prRoot(stateDir));
  return privateDir(productPrDir(stateDir, name));
}

const isObj = (v) => v && typeof v === "object" && !Array.isArray(v);
const intOk = (v) => Number.isSafeInteger(v) && v >= 0;

const shaOrNull = (v) => v === null || v === undefined || SHA.test(String(v));
const strOrNull = (v, max = 2000) => v === null || v === undefined || (typeof v === "string" && v.length <= max);
const reviewOk = (r) => isObj(r) && SHA.test(String(r.sha)) && ["high", "medium", "low"].every((k) => intOk(r[k])) && Array.isArray(r.findings) && r.findings.length <= 50 && r.findings.every((f) => isObj(f) && typeof f.severity === "string" && typeof f.title === "string" && typeof f.body === "string" && typeof f.path === "string");

/**
 * sliceProblem(s) -> why a stored slice is not one, or null. Every field the worker and the readers rely on: a record
 * without its repository, base branch or checkout is damaged (never "repos/undefined").
 */
export function sliceProblem(s) {
  if (!isObj(s) || s.v !== STATE_VERSION) return "not a slice record of this version";
  if (!Number.isSafeInteger(s.n) || s.n < 1 || s.n > 999) return "bad slice number";
  if (typeof s.slug !== "string" || !/^[a-z0-9-]{1,60}$/.test(s.slug)) return "bad slug";
  if (typeof s.branch !== "string" || !s.branch.startsWith("product/") || !BRANCH_RE.test(s.branch)) return "bad branch";
  if (!STATES.includes(s.state)) return "unknown state";
  if (s.pushedSha !== null && !SHA.test(String(s.pushedSha))) return "bad pushed commit";
  if (s.pushedSha !== null && (typeof s.repo !== "string" || !REPO_RE.test(s.repo))) return "bad repository";
  if (s.pushedSha !== null && (typeof s.base !== "string" || !BRANCH_RE.test(s.base))) return "bad base branch";
  if (s.pushedSha !== null && (typeof s.checkout !== "string" || !isAbsolute(s.checkout))) return "bad checkout";
  if (!shaOrNull(s.baseSha) || !shaOrNull(s.mergedSha) || !shaOrNull(s.mergeCommit) || !shaOrNull(s.roundSha) || !shaOrNull(s.acceptedSha) || !shaOrNull(s.foreignHead) || !shaOrNull(s.nextSha)) return "bad commit";
  if (s.pr !== null && !(isObj(s.pr) && Number.isSafeInteger(s.pr.number) && s.pr.number > 0 && strOrNull(s.pr.url, 300))) return "bad pull request";
  if (!intOk(s.round) || !intOk(s.roundLimit)) return "bad round";
  if (!Array.isArray(s.reviewIds) || s.reviewIds.length > 500 || !s.reviewIds.every((x) => Number.isSafeInteger(x))) return "bad review ids";
  if (!Array.isArray(s.ackForeign ?? []) || !(s.ackForeign ?? []).every((x) => Number.isSafeInteger(x))) return "bad acknowledged reviews";
  if (!isObj(s.reviews) || !Object.entries(s.reviews).every(([k, r]) => ["code", "security"].includes(k) && reviewOk(r))) return "bad reviews";
  if (s.checks !== null && s.checks !== undefined && !(isObj(s.checks) && SHA.test(String(s.checks.sha)) && ["pending", "red", "green"].includes(s.checks.state) && Array.isArray(s.checks.failed))) return "bad checks";
  if (s.question !== null && s.question !== undefined && !(isObj(s.question) && REF_RE.test(String(s.question.ref)) && typeof s.question.key === "string" && typeof s.question.reason === "string")) return "bad question";
  if (s.worker !== null && s.worker !== undefined && !(isObj(s.worker) && Number.isSafeInteger(s.worker.pid) && /^[0-9a-f]{32}$/.test(String(s.worker.token)))) return "bad worker";
  if (!Array.isArray(s.acceptedLows ?? []) || !strOrNull(s.summary, 4000) || !strOrNull(s.lastError, 1000)) return "bad text";
  if (s.nextTarget !== null && s.nextTarget !== undefined && !(isObj(s.nextTarget) && SHA.test(String(s.nextTarget.from)) && SHA.test(String(s.nextTarget.to)))) return "bad next target";
  if (s.askSecret !== null && s.askSecret !== undefined && !/^[0-9a-f]{64}$/.test(String(s.askSecret))) return "bad ask secret";
  if (s.reviewNonce !== null && s.reviewNonce !== undefined && !/^[0-9a-f]{32}$/.test(String(s.reviewNonce))) return "bad review nonce";
  if (s.asking !== null && s.asking !== undefined && !(isObj(s.asking) && typeof s.asking.key === "string" && /^studio-pr:[a-z0-9:-]{1,150}$/.test(String(s.asking.requestKey)))) return "bad question intent";
  if (s.directorNote !== null && s.directorNote !== undefined && !(isObj(s.directorNote) && REF_RE.test(String(s.directorNote.ref)) && strOrNull(s.directorNote.note, 1000))) return "bad note";
  return null;
}

// MIGRATIONS[v](file) -> the file at version v + 1. Empty while there is one version: a file of an older version is
// migrated here before it is checked, one version at a time; a newer one is never read.
export const MIGRATIONS = Object.freeze({});

/** readSlices(stateDir, name) -> { ok: true, slices } | { ok: false, problem, slices: [] }. Never throws. */
export function readSlices(stateDir, name) {
  let file;
  try {
    file = slicesFile(stateDir, name);
  } catch {
    return { ok: false, problem: "not a product name", slices: [] };
  }
  try {
    const st = lstatSync(file, { throwIfNoEntry: false });
    if (!st) return { ok: true, slices: [], missing: true };
    if (!st.isFile() || st.size > MAX_BYTES) return { ok: false, problem: "slices.json is not a plain file of at most 1 MB", slices: [] };
    let d = JSON.parse(readFileSync(file, "utf8"));
    while (isObj(d) && Number.isSafeInteger(d.v) && d.v < STATE_VERSION && MIGRATIONS[d.v]) d = MIGRATIONS[d.v](d);
    if (!isObj(d) || d.v !== STATE_VERSION || d.product !== name || !Array.isArray(d.slices)) return { ok: false, problem: "slices.json is not of the expected shape", slices: [] };
    for (const s of d.slices) {
      const why = sliceProblem(s);
      if (why) return { ok: false, problem: `slices.json holds a damaged slice (${why})`, slices: [] };
    }
    return { ok: true, slices: d.slices };
  } catch {
    return { ok: false, problem: "slices.json cannot be read as JSON", slices: [] };
  }
}

/** writeSlices(stateDir, name, slices): the whole file, atomically, 0600. */
export function writeSlices(stateDir, name, slices) {
  const dir = ensureDirs(stateDir, name);
  const file = join(dir, "slices.json");
  const tmp = `${file}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  writeFileSync(tmp, `${JSON.stringify({ v: STATE_VERSION, product: name, slices }, null, 1)}\n`, { mode: 0o600, flag: "wx" });
  chmodSync(tmp, 0o600);
  renameSync(tmp, file);
}

export const alive = (pid) => {
  if (!Number.isSafeInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === "EPERM";
  }
};

/** procStart(pid) -> the process's start time as ps prints it, or null (gone, or ps cannot say). */
export function procStart(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 1) return null;
  try {
    const out = execFileSync("ps", ["-o", "lstart=", "-p", String(pid)], { encoding: "utf8", env: { PATH: "/bin:/usr/bin", LC_ALL: "C" }, timeout: 5_000, stdio: ["ignore", "pipe", "ignore"] }).trim();
    return out && out.length <= 64 ? out : null;
  } catch {
    return null;
  }
}

/**
 * workerAlive(w) -> true only when the recorded worker's pid runs AND started when the record says: a pid reused
 * by another process (after a reboot, say) is not the worker.
 */
export const workerAlive = (w) => Boolean(w && alive(w.pid) && typeof w.pstart === "string" && procStart(w.pid) === w.pstart);

/** LockBusy: another command holds the product's lock for longer than the caller waits; try again later. */
export class LockBusy extends Error {}

/**
 * withLock(stateDir, name, fn): fn under the product's lock file (O_EXCL, "<pid> <ms> <token>"). A lock whose process
 * is gone, or older than ten minutes, is taken over; otherwise it waits up to waitMs, then refuses.
 */
export async function withLock(stateDir, name, fn, { waitMs = 20_000 } = {}) {
  const file = join(ensureDirs(stateDir, name), "lock");
  const mine = `${process.pid} ${Date.now()} ${randomBytes(12).toString("hex")}\n`;
  const until = Date.now() + waitMs;
  for (;;) {
    try {
      const fd = openSync(file, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
      writeSync(fd, mine);
      closeSync(fd);
      break;
    } catch (e) {
      if (e.code !== "EEXIST") throw e;
      let seen = "";
      try {
        seen = readFileSync(file, "utf8");
      } catch {
        continue;
      }
      const m = /^(\d{1,10}) (\d{1,15}) [0-9a-f]{24}\n$/.exec(seen);
      if (!m || !alive(Number(m[1])) || Date.now() - Number(m[2]) > LOCK_STALE_MS) {
        try {
          if (readFileSync(file, "utf8") === seen) unlinkSync(file);
        } catch {
          // gone meanwhile
        }
        continue;
      }
      if (Date.now() > until) throw new LockBusy(`another studio product pr command holds the lock of ${name}; try again in a minute`);
      await new Promise((r) => setTimeout(r, 50));
    }
  }
  try {
    return await fn();
  } finally {
    try {
      if (readFileSync(file, "utf8") === mine) unlinkSync(file);
    } catch {
      // gone
    }
  }
}

/**
 * update(stateDir, name, fn): read the slices under the lock, let fn change them (fn(slices) -> slices or undefined
 * to keep its in-place changes), write them back. A damaged file is never written over: it refuses.
 */
export async function update(stateDir, name, fn, opts) {
  return withLock(stateDir, name, async () => {
    const r = readSlices(stateDir, name);
    if (!r.ok) throw new Error(`the slice state of ${name} is damaged (${r.problem}); move ${slicesFile(stateDir, name)} aside and run studio product pr ship again: the harness re-derives the open pull request from GitHub`);
    const slices = r.slices;
    const out = await fn(slices);
    const next = Array.isArray(out) ? out : slices;
    const now = new Date().toISOString();
    const last = next.at(-1);
    if (last) last.updatedAt = now;
    writeSlices(stateDir, name, next);
    return next;
  }, opts);
}

/** newSlice(name, n, slug, branch) -> a fresh slice record (nothing pushed yet). */
export function newSlice(n, slug, branch) {
  return { v: STATE_VERSION, n, slug, branch, state: "pushed", pushedSha: null, baseSha: null, pushedAt: null, pr: null, round: 0, roundLimit: 3, checks: null, reviews: {}, reviewIds: [], acceptedLows: [], question: null, approved: null, ackForeign: [], directorNote: null, findingsCi: [], worker: null, lastError: null, mergedSha: null, mergedAt: null, nextDone: false, summary: "" };
}

/** statusLine(slices) -> one line for studio product status and the product card, or null when nothing shipped. */
export function statusLine(r) {
  if (!r.ok) return `unknown (${r.problem})`;
  const s = r.slices.at(-1);
  if (!s) return null;
  const pr = s.pr ? ` PR #${s.pr.number}` : "";
  const what = {
    pushed: "pushed, the pull request is being opened",
    open: "waiting for the checks",
    "ci-failed": "a check failed; fix it and ship again",
    reviewing: "being reviewed",
    "changes-needed": "the reviews found something; read studio product pr findings",
    "needs-director": `waiting for the Director${s.question?.ref ? ` (${s.question.ref})` : ""}`,
    merging: "merging",
    merged: s.nextDone ? "merged; the next slice can start" : "merged; run studio product pr next",
    closed: "closed on GitHub without a merge",
    stalled: "stalled; ship again to resume",
    error: "stopped by an error; ship again to resume",
  }[s.state];
  return `slice ${String(s.n).padStart(2, "0")} (${s.slug})${pr}: ${what}`;
}
