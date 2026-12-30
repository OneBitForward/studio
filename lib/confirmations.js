// Director confirmations: "Confirmed by the Director" for repository checks that GitHub shows to admins
// only. The Director checks the setting by hand on GitHub and records that with `studio confirm repo`
// (lib/confirm-cli.js) or the Console; while a confirmation is valid the check stays `manual` but
// stops counting as "needs you". Node built-ins only.
//
// Layout under STUDIO_STATE_DIR (dirs 700, files 600):
//   director/confirmations/<id>.json      one record per repository and check, id r<repoId>-<checkId>
//   director/confirmations-audit.jsonl    append-only: every confirm, clear and prune, written before the change
//
// Record: {v: 1, id, scope: "repo", repo, repoId, checkId, reason, defaultBranch, fingerprint, confirmedAt,
// expiresAt, payload, sig: null}. payload is the exact canonical JSON that was fingerprinted:
//   ["studio-confirm/v2", scope, checkId, reason, ownerId, repoId, defaultBranch, sha256(canonical catalogue entry)]
// and fingerprint is its sha256. `sig` is reserved and must be null.
//
// A confirmation applies (applyConfirmations, called by lib/repos.js checkRepo, the single producer) only
// while it has not expired, the check is `manual` with a reason on the allowlist, and the fingerprint
// recomputed from the CURRENT live result matches: the repository is matched by its numeric id (a rename
// keeps the confirmation), while a transfer to another owner (the owner's numeric id), a changed default
// branch, reason or catalogue text invalidates it.
//
// Reads are strict and fail closed: a record that is not a regular file of this user with mode 600, is a
// symbolic link, is too large, is not valid JSON, has an unknown version, a missing or extra field, or a
// fingerprint that does not match its payload is ignored (and listed as invalid by `studio confirm --list`).
// Nothing here throws into a health check.
//
// Trust model (docs/threat-model.md): any process running as the same user can write these files; by the
// Director's decision that is out of scope. The agent-marker refusal and the checks here stop accidents;
// the rule that agents never set, extend or clear a confirmation is what holds.
import { closeSync, constants as FS, fstatSync, lstatSync, openSync, readFileSync, readSync, readdirSync, unlinkSync } from "node:fs";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { appendLine, ensureDir, paths, withLock, writeAtomic } from "./director.js";

export const RECORD_VERSION = 1;
export const PAYLOAD_TAG = "studio-confirm/v2";
export const SCOPES = Object.freeze(["repo"]); // "machine" is reserved
// Reason codes that mean "GitHub shows this to admins only". A check is confirmable only when its reason is
// on this list AND its catalogue entry marks that reason confirmable (config/repo-checks.json); a catalogue
// edit alone can never make a read failure confirmable.
export const CONFIRMABLE_REASONS = Object.freeze(["admin-only", "admin-only-404"]);
export const DEFAULT_DAYS = 90;
export const MIN_DAYS = 1;
export const MAX_DAYS = 180;
export const EXPIRY_NOTICE_DAYS = 14;
export const MAX_RECORD_BYTES = 8 * 1024;
export const MAX_RECORDS = 200;
const DAY_MS = 86_400_000;
const CLOCK_SKEW_MS = 5 * 60_000;

const KEYS = ["v", "id", "scope", "repo", "repoId", "checkId", "reason", "defaultBranch", "fingerprint", "confirmedAt", "expiresAt", "payload", "sig"];
// Mirrors isValidRepo in lib/repos.js (a test asserts they agree); kept here so this module has no cycle.
const REPO_RE = /^[A-Za-z0-9][A-Za-z0-9-]{0,38}\/[A-Za-z0-9_][A-Za-z0-9._-]{0,99}$/;
const CHECK_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;
export const ID_RE = /^r[1-9][0-9]{0,15}-[a-z0-9][a-z0-9-]{0,39}$/;
const HEX64 = /^[0-9a-f]{64}$/;
const CONTROL = /[\u0000-\u001f\u007f-\u009f]/;

export class ConfirmError extends Error {
  constructor(message, code = 2) {
    super(message);
    this.code = code;
  }
}

// ---------- canonical form and fingerprint ----------

// canonicalJson VALUE: JSON with object keys sorted (recursively) and no spaces. Only JSON values.
export function canonicalJson(v) {
  if (v === null || typeof v === "boolean" || typeof v === "string") return JSON.stringify(v);
  if (typeof v === "number") {
    if (!Number.isFinite(v)) throw new TypeError("not a JSON number");
    return JSON.stringify(v);
  }
  if (Array.isArray(v)) return `[${v.map(canonicalJson).join(",")}]`;
  if (typeof v === "object" && Object.getPrototypeOf(v) === Object.prototype) {
    return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonicalJson(v[k])}`).join(",")}}`;
  }
  throw new TypeError("not a JSON value");
}

export const sha256 = (text) => createHash("sha256").update(text, "utf8").digest("hex");
// The `page` name (the Console's grouping label) is display only and not part of what a confirmation covers.
export const catalogueHash = (entry) => {
  if (!entry || typeof entry !== "object" || !Object.hasOwn(entry, "page")) return sha256(canonicalJson(entry));
  const { page: _page, ...rest } = entry;
  return sha256(canonicalJson(rest));
};

// isConfirmable CATALOGUE CHECK REASON: on the code allowlist, marked confirmable in the catalogue, with an
// attestation text to show.
export function isConfirmable(catalogue, checkId, reason) {
  if (!CONFIRMABLE_REASONS.includes(reason)) return false;
  const entry = catalogue && Object.hasOwn(catalogue, checkId) ? catalogue[checkId] : null;
  const r = entry && entry.reasons && Object.hasOwn(entry.reasons, reason) ? entry.reasons[reason] : null;
  return Boolean(r && r.confirmable === true && typeof entry.attest === "string" && entry.attest.length > 0);
}

// fingerprintPayload: the canonical JSON that is fingerprinted.
export function fingerprintPayload({ scope, checkId, reason, ownerId, repoId, defaultBranch, entry }) {
  return canonicalJson([PAYLOAD_TAG, scope, checkId, reason, ownerId, repoId, defaultBranch, catalogueHash(entry)]);
}

export const recordId = (repoId, checkId) => `r${repoId}-${checkId}`;
const validRepoId = (n) => Number.isSafeInteger(n) && n > 0;
const validBranch = (b) => typeof b === "string" && b.length > 0 && b.length <= 255 && !CONTROL.test(b);
const isoOf = (s) => {
  if (typeof s !== "string") return NaN;
  const t = Date.parse(s);
  return Number.isNaN(t) || new Date(t).toISOString() !== s ? NaN : t;
};

// buildRecord: a new record for a live `manual` result. Throws ConfirmError on anything unexpected.
export function buildRecord({ repo, ownerId, repoId, checkId, reason, defaultBranch, catalogue, confirmedAt, days = DEFAULT_DAYS }) {
  if (!REPO_RE.test(repo ?? "")) throw new ConfirmError("not a valid repository name");
  if (!validRepoId(repoId) || !validRepoId(ownerId)) throw new ConfirmError("GitHub did not report the numeric ids of the repository and its owner", 3);
  if (!CHECK_RE.test(checkId ?? "")) throw new ConfirmError("not a valid check id");
  if (!isConfirmable(catalogue, checkId, reason)) throw new ConfirmError(`${checkId} with reason ${reason} cannot be confirmed`, 3);
  if (!validBranch(defaultBranch)) throw new ConfirmError("GitHub did not report a usable default branch name", 3);
  if (!Number.isInteger(days) || days < MIN_DAYS || days > MAX_DAYS) throw new ConfirmError(`--days takes ${MIN_DAYS} to ${MAX_DAYS}`);
  const at = confirmedAt instanceof Date ? confirmedAt.getTime() : Number.NaN;
  if (!Number.isFinite(at)) throw new ConfirmError("no confirmation time");
  const payload = fingerprintPayload({ scope: "repo", checkId, reason, ownerId, repoId, defaultBranch, entry: catalogue[checkId] });
  return {
    v: RECORD_VERSION,
    id: recordId(repoId, checkId),
    scope: "repo",
    repo,
    repoId,
    checkId,
    reason,
    defaultBranch,
    fingerprint: sha256(payload),
    confirmedAt: new Date(at).toISOString(),
    expiresAt: new Date(at + days * DAY_MS).toISOString(),
    payload,
    sig: null,
  };
}

// validateRecord OBJ NAME NOW: {ok: true} or {ok: false, why}. Strict: exact keys, types and an intact
// fingerprint. Expiry is not checked here (see readRecords).
export function validateRecord(o, name, now = Date.now()) {
  const bad = (why) => ({ ok: false, why });
  if (!o || typeof o !== "object" || Array.isArray(o)) return bad("not a JSON object");
  if (o.v !== RECORD_VERSION) return bad(`unknown version ${JSON.stringify(o.v)?.slice(0, 20)}`);
  const keys = Object.keys(o);
  const missing = KEYS.filter((k) => !keys.includes(k));
  if (missing.length) return bad(`missing ${missing.join(", ")}`);
  const extra = keys.filter((k) => !KEYS.includes(k));
  if (extra.length) return bad(`unexpected field ${extra.slice(0, 3).map((k) => JSON.stringify(k.slice(0, 30))).join(", ")}`);
  if (!SCOPES.includes(o.scope)) return bad("unknown scope");
  if (typeof o.repo !== "string" || !REPO_RE.test(o.repo)) return bad("bad repository name");
  if (!validRepoId(o.repoId)) return bad("bad repository id");
  if (typeof o.checkId !== "string" || !CHECK_RE.test(o.checkId)) return bad("bad check id");
  if (!CONFIRMABLE_REASONS.includes(o.reason)) return bad("reason is not confirmable");
  if (!validBranch(o.defaultBranch)) return bad("bad default branch");
  if (o.id !== recordId(o.repoId, o.checkId)) return bad("id does not match the repository id and check");
  if (name !== undefined && name !== `${o.id}.json`) return bad("file name does not match the id");
  if (o.sig !== null) return bad("sig is set (signed confirmations are not supported yet)");
  const at = isoOf(o.confirmedAt);
  const until = isoOf(o.expiresAt);
  if (Number.isNaN(at) || Number.isNaN(until)) return bad("bad dates");
  if (until <= at || until - at > MAX_DAYS * DAY_MS) return bad(`expiry is not 1 to ${MAX_DAYS} days after the confirmation`);
  if (at > now + CLOCK_SKEW_MS) return bad("confirmed in the future");
  if (typeof o.fingerprint !== "string" || !HEX64.test(o.fingerprint)) return bad("bad fingerprint");
  if (typeof o.payload !== "string" || o.payload.length > 1024) return bad("bad payload");
  if (sha256(o.payload) !== o.fingerprint) return bad("fingerprint does not match its payload");
  let p;
  try {
    p = JSON.parse(o.payload);
  } catch {
    return bad("payload is not JSON");
  }
  if (!Array.isArray(p) || p.length !== 8 || canonicalJson(p) !== o.payload) return bad("payload is not in canonical form");
  const [tag, scope, checkId, reason, ownerId, repoId, branch, cat] = p;
  if (tag !== PAYLOAD_TAG || !validRepoId(ownerId) || scope !== o.scope || checkId !== o.checkId || reason !== o.reason || repoId !== o.repoId || branch !== o.defaultBranch || typeof cat !== "string" || !HEX64.test(cat)) {
    return bad("payload does not match the record");
  }
  return { ok: true };
}

// ---------- files ----------

export function confirmationPaths(stateDir) {
  const p = paths(stateDir);
  return { director: p, dir: join(p.director, "confirmations"), audit: join(p.director, "confirmations-audit.jsonl") };
}

const myUid = () => (typeof process.getuid === "function" ? process.getuid() : -1);

// privateDir PATH: "" when PATH is a real directory of this user that only this user can use; else why not.
function privateDir(path) {
  const st = lstatSync(path);
  if (st.isSymbolicLink()) return `${path} is a symbolic link`;
  if (!st.isDirectory()) return `${path} is not a directory`;
  if (myUid() >= 0 && st.uid !== myUid()) return `${path} is not owned by this user`;
  if ((st.mode & 0o077) !== 0) return `${path} can be used by other users (mode ${(st.mode & 0o777).toString(8)})`;
  return "";
}

// readStrict FILE: {text} or {why}. Only a regular file of this user with mode 600 and at most
// MAX_RECORD_BYTES is read: lstat, then O_NOFOLLOW | O_NONBLOCK, and the same inode must be open.
function readStrict(file) {
  let fd;
  try {
    const st = lstatSync(file);
    if (st.isSymbolicLink()) return { why: "a symbolic link" };
    if (!st.isFile()) return { why: "not a regular file" };
    if (myUid() >= 0 && st.uid !== myUid()) return { why: "not owned by this user" };
    if ((st.mode & 0o777) !== 0o600) return { why: `mode ${(st.mode & 0o777).toString(8)}, not 600` };
    if (st.size > MAX_RECORD_BYTES) return { why: `larger than ${MAX_RECORD_BYTES} bytes` };
    fd = openSync(file, FS.O_RDONLY | FS.O_NOFOLLOW | FS.O_NONBLOCK);
    const f = fstatSync(fd);
    if (!f.isFile() || f.ino !== st.ino || f.dev !== st.dev || f.size > MAX_RECORD_BYTES) return { why: "changed while it was read" };
    const buf = Buffer.alloc(MAX_RECORD_BYTES + 1);
    let n = 0;
    for (let r; n <= MAX_RECORD_BYTES && (r = readSync(fd, buf, n, buf.length - n, null)) > 0; ) n += r;
    if (n > MAX_RECORD_BYTES) return { why: `larger than ${MAX_RECORD_BYTES} bytes` };
    const raw = buf.subarray(0, n);
    const text = raw.toString("utf8");
    if (!Buffer.from(text, "utf8").equals(raw)) return { why: "not valid UTF-8" };
    return { text };
  } catch (e) {
    return { why: `cannot be read (${e && e.code ? e.code : "error"})` };
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

// readRecords STATE NOW: {entries, problem}. Each entry: {name, id, state: "valid"|"expired"|"invalid",
// record?, why?}. `problem` is set (and entries empty) when the folder itself is not trustworthy. Never throws.
export function readRecords(stateDir, now = Date.now()) {
  let dir;
  try {
    const cp = confirmationPaths(stateDir);
    dir = cp.dir;
    for (const d of [cp.director.director, dir]) {
      const why = privateDir(d);
      if (why) return { entries: [], problem: why };
    }
  } catch (e) {
    if (e && e.code === "ENOENT") return { entries: [], problem: "" };
    return { entries: [], problem: `the confirmations folder cannot be read (${e && e.code ? e.code : "error"})` };
  }
  let names;
  try {
    names = readdirSync(dir).sort();
  } catch (e) {
    return { entries: [], problem: `the confirmations folder cannot be listed (${e && e.code ? e.code : "error"})` };
  }
  const entries = [];
  for (const name of names) {
    if (entries.length >= MAX_RECORDS) {
      entries.push({ name: "", id: "", state: "invalid", why: `more than ${MAX_RECORDS} files; the rest were not read` });
      break;
    }
    const m = /^(.+)\.json$/.exec(name);
    if (!m || !ID_RE.test(m[1])) {
      entries.push({ name, id: "", state: "invalid", why: name.endsWith(".tmp") ? "left-over temporary file" : "unexpected file name" });
      continue;
    }
    const got = readStrict(join(dir, name));
    if (got.why) {
      entries.push({ name, id: m[1], state: "invalid", why: got.why });
      continue;
    }
    let o;
    try {
      o = JSON.parse(got.text);
    } catch {
      entries.push({ name, id: m[1], state: "invalid", why: "not valid JSON" });
      continue;
    }
    const v = validateRecord(o, name, now);
    if (!v.ok) entries.push({ name, id: m[1], state: "invalid", why: v.why });
    else entries.push({ name, id: o.id, state: Date.parse(o.expiresAt) <= now ? "expired" : "valid", record: o });
  }
  return { entries, problem: "" };
}

// loadValid STATE NOW: the valid, unexpired records. Never throws; anything odd gives fewer records.
export function loadValid(stateDir, now = Date.now()) {
  try {
    if (typeof stateDir !== "string" || !stateDir.startsWith("/")) return [];
    return readRecords(stateDir, now).entries.filter((e) => e.state === "valid").map((e) => e.record);
  } catch {
    return [];
  }
}

// ---------- the producer side ----------

// applyConfirmations: the checks, with `confirmation: {confirmedAt, expiresAt}` on each `manual` check that
// a valid record covers for this exact live result. Status stays `manual`. Never throws: on any error the
// checks are returned unchanged.
export function applyConfirmations({ checks, ownerId, repoId, defaultBranch, catalogue, records, now = Date.now() }) {
  try {
    if (!Array.isArray(records) || !records.length || !validRepoId(repoId) || !validRepoId(ownerId) || !validBranch(defaultBranch)) return checks;
    return checks.map((c) => {
      if (!c || c.status !== "manual" || !isConfirmable(catalogue, c.id, c.reason)) return c;
      const rec = records.find((r) => r && r.scope === "repo" && r.repoId === repoId && r.checkId === c.id);
      if (!rec || !(Date.parse(rec.expiresAt) > now) || validateRecord(rec, undefined, now).ok !== true) return c;
      const live = sha256(fingerprintPayload({ scope: "repo", checkId: c.id, reason: c.reason, ownerId, repoId, defaultBranch, entry: catalogue[c.id] }));
      if (live !== rec.fingerprint) return c;
      return { ...c, confirmation: { confirmedAt: rec.confirmedAt, expiresAt: rec.expiresAt } };
    });
  } catch {
    return checks;
  }
}

// daysLeft EXPIRES NOW: whole days until the expiry, rounded up (0 when past).
export const daysLeft = (expiresAt, now = Date.now()) => Math.max(0, Math.ceil((Date.parse(expiresAt) - now) / DAY_MS));

// ---------- writes (lib/confirm-cli.js; the Director only) ----------

const auditLine = (action, rec, now, extra = {}) => ({ ts: new Date(now).toISOString(), action, id: rec.id, repo: rec.repo ?? null, checkId: rec.checkId ?? null, expiresAt: rec.expiresAt ?? null, ...extra });

// Audit before effect: under the lock the audit line (the intent) is appended first, so a change is never
// made without it; if that append fails nothing changes. If the change itself then fails, a second line
// "<action>-failed" says so.
function audited(cp, action, rec, now, extra, effect) {
  appendLine(cp.audit, auditLine(action, rec, now, extra));
  try {
    return effect();
  } catch (e) {
    try {
      appendLine(cp.audit, auditLine(`${action}-failed`, rec, now, { error: e && e.code ? String(e.code) : "error" }));
    } catch {
      // the failure itself is reported to the caller
    }
    throw Object.assign(e instanceof Error ? e : new Error(String(e)), { effectFailed: true });
  }
}

// Where a confirmation was made: studio confirm repo ("cli"), Mark as checked in the Console ("console"), or
// the same over Tailscale from an allowlisted device ("console-remote", with the device's name).
export const CONFIRM_VIA = Object.freeze(["cli", "console", "console-remote"]);
// A device name as the remote Console records it (the first label of its MagicDNS name).
const DEVICE_NAME = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/;

// writeRecord STATE RECORD NOW {via, device}: under the director lock, audit, then write the record
// atomically (600, folder 700). VIA (one of CONFIRM_VIA) goes into the audit line, so the audit says where
// each confirmation came from; "console-remote" needs DEVICE (a device name) and records it. Returns the
// previous valid record for the same id, if any.
export function writeRecord(stateDir, rec, now = Date.now(), { via, device } = {}) {
  if (via !== undefined && !CONFIRM_VIA.includes(via)) throw new ConfirmError(`via must be one of: ${CONFIRM_VIA.join(", ")}`, 1);
  if ((via === "console-remote") !== (device !== undefined) || (device !== undefined && (typeof device !== "string" || !DEVICE_NAME.test(device)))) throw new ConfirmError("a remote Console confirmation names its device, and only it does", 1);
  if (!validateRecord(rec, `${rec && rec.id}.json`, now).ok) throw new ConfirmError("refusing to write an invalid record", 1);
  const cp = confirmationPaths(stateDir);
  return withLock(cp.director, () => {
    ensureDir(cp.dir);
    const before = readRecords(stateDir, now).entries.find((e) => e.id === rec.id && e.record);
    audited(cp, "confirm", rec, now, via ? { via, ...(device ? { device } : {}) } : {}, () => writeAtomic(join(cp.dir, `${rec.id}.json`), `${JSON.stringify(rec, null, 2)}\n`, 0o600));
    return before ? before.record : null;
  });
}

// writeRecords STATE RECORDS NOW {via, device}: several records as one unit under one lock. Every record is
// validated first; each is then audited and written as writeRecord does. If a write fails, the ones already
// written are put back as they were (the previous file, or none), each with a "confirm-rolled-back" audit line,
// and the error is thrown: nothing stays written. (`write` replaces the file writer; only tests do that.)
export function writeRecords(stateDir, recs, now = Date.now(), { via, device } = {}, write = writeAtomic) {
  if (via !== undefined && !CONFIRM_VIA.includes(via)) throw new ConfirmError(`via must be one of: ${CONFIRM_VIA.join(", ")}`, 1);
  if ((via === "console-remote") !== (device !== undefined) || (device !== undefined && (typeof device !== "string" || !DEVICE_NAME.test(device)))) throw new ConfirmError("a remote Console confirmation names its device, and only it does", 1);
  if (!Array.isArray(recs) || !recs.length) throw new ConfirmError("no records to write", 1);
  for (const rec of recs) if (!validateRecord(rec, `${rec && rec.id}.json`, now).ok) throw new ConfirmError("refusing to write an invalid record", 1);
  const cp = confirmationPaths(stateDir);
  return withLock(cp.director, () => {
    ensureDir(cp.dir);
    const done = [];
    try {
      for (const rec of recs) {
        const file = join(cp.dir, `${rec.id}.json`);
        let previous = null;
        try {
          previous = readFileSync(file, "utf8");
        } catch {
          // no earlier file
        }
        audited(cp, "confirm", rec, now, via ? { via, ...(device ? { device } : {}) } : {}, () => write(file, `${JSON.stringify(rec, null, 2)}\n`, 0o600));
        done.push({ rec, file, previous });
      }
    } catch (e) {
      for (const { rec, file, previous } of done.reverse()) {
        try {
          if (previous === null) unlinkSync(file);
          else writeAtomic(file, previous, 0o600);
          appendLine(cp.audit, auditLine("confirm-rolled-back", rec, now, {}));
        } catch {
          // the rollback itself failed for this one; the audit shows the confirm line without a rolled-back line
        }
      }
      throw e;
    }
    return recs.length;
  });
}

// clearRecord STATE ID NOW: remove one record (valid or not) under the lock and audit it. Returns what was
// removed ({id, repo, checkId, expiresAt}), or null when there was no such file.
export function clearRecord(stateDir, id, now = Date.now()) {
  if (typeof id !== "string" || !ID_RE.test(id)) throw new ConfirmError("not a confirmation id (it looks like r123456-ruleset-bypass; see studio confirm --list)");
  const cp = confirmationPaths(stateDir);
  return withLock(cp.director, () => {
    const entry = readRecords(stateDir, now).entries.find((e) => e.name === `${id}.json`);
    if (!entry) return null;
    const gone = entry.record ? entry.record : { id, checkId: id.replace(/^r[0-9]+-/, "") };
    audited(cp, "clear", gone, now, entry.record ? {} : { invalid: entry.why }, () => unlinkSync(join(cp.dir, entry.name)));
    return gone;
  });
}

// pruneRecords STATE NOW: remove every expired or invalid file (never a folder) under the lock; one audit
// line each. Returns the removed entries.
export function pruneRecords(stateDir, now = Date.now()) {
  const cp = confirmationPaths(stateDir);
  return withLock(cp.director, () => {
    const { entries, problem } = readRecords(stateDir, now);
    if (problem) throw new ConfirmError(`${problem}; fix it by hand (studio confirm writes it with mode 700)`, 1);
    const removed = [];
    for (const e of entries) {
      if (e.state === "valid" || !e.name) continue;
      try {
        if (lstatSync(join(cp.dir, e.name)).isDirectory()) continue;
      } catch {
        continue;
      }
      try {
        audited(cp, "prune", e.record ?? { id: e.id || e.name }, now, { state: e.state, ...(e.why ? { why: e.why } : {}) }, () => unlinkSync(join(cp.dir, e.name)));
      } catch (err) {
        if (!err.effectFailed) throw err; // the audit line could not be written: stop, nothing more changes
        continue; // this file stays; "prune-failed" is in the audit
      }
      removed.push(e);
    }
    return removed;
  });
}
