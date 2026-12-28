// Director state: durable questions and answers for the Product Director. Node built-ins only.
//
// Layout under STUDIO_STATE_DIR (mode 700 dirs, 600 files):
//   director/questions.jsonl  append-only, one question per line
//   director/answers.jsonl    append-only, one answer per line
//   director/.lock            lock directory (mkdir is atomic), holds the owner pid
//   concierge/replies/        the only place the Telegram concierge may write; ingested here
//   concierge/open-questions.json  read-only snapshot for the concierge
//
// Trust model: the concierge session reads Telegram messages, which are untrusted. It never writes
// answers.jsonl. Its reply files are ingested with source forced to "telegram", whatever the file
// says, and rejectReason() refuses a Telegram answer for a dashboard-tier question.
import {
  closeSync, constants, existsSync, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readdirSync,
  readFileSync, readSync, renameSync, rmdirSync, rmSync, statSync, writeFileSync, writeSync, chmodSync,
} from "node:fs";
import { join } from "node:path";

export const LIMITS = {
  summary: 500,
  option: 100,
  options: 8,
  link: 500,
  answer: 1000,
  replyFile: 4096,
  message: 2500,
};
export const KINDS = ["question", "blocker", "approval"];
export const TIERS = ["chat", "dashboard"];
export const SOURCES = ["telegram", "dashboard", "cli"];

const PROJECT_RE = /^[a-z0-9][a-z0-9._-]{0,39}$/;
const REF_RE = /^Q-[1-9][0-9]{0,8}$/;
const LOCK_TIMEOUT_MS = 10_000;
const LOCK_STALE_MS = 30_000;

export class DirectorError extends Error {
  constructor(message, code = 2) {
    super(message);
    this.code = code;
  }
}

// ---------- text rules ----------

// Shapes that are almost always credentials. Matching text is refused, never sent or stored.
const SECRET_PATTERNS = [
  [/\b\d{6,12}:[A-Za-z0-9_-]{30,}\b/, "Telegram bot token"],
  [/-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/, "private key"],
  [/\bops_[A-Za-z0-9_-]{20,}/, "1Password service-account token"],
  [/\b(?:ghp|gho|ghs|ghu|ghr)_[A-Za-z0-9]{20,}|\bgithub_pat_[A-Za-z0-9_]{20,}/, "GitHub token"],
  [/\bsk-[A-Za-z0-9_-]{20,}/, "API key"],
  [/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/, "AWS access key"],
  [/\bxox[abposr]-[A-Za-z0-9-]{10,}/, "Slack token"],
  [/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{5,}/, "JSON web token"],
  [/\b(?:password|passwd|secret|token|api[_-]?key)\s*[:=]\s*\S{8,}/i, "credential assignment"],
];

// secretKind TEXT: the name of the first secret shape found, or null.
export function secretKind(text) {
  const s = String(text ?? "");
  for (const [re, name] of SECRET_PATTERNS) if (re.test(s)) return name;
  // Long mixed-case random-looking runs (a commit SHA is lowercase hex and passes).
  for (const run of s.match(/[A-Za-z0-9_+/=-]{40,}/g) ?? []) {
    if (/[a-z]/.test(run) && /[A-Z]/.test(run) && /[0-9]/.test(run)) return "high-entropy string";
  }
  return null;
}

// cleanText: refuse control characters (newlines allowed only when multiline), trim, cap length.
export function cleanText(value, { field, max, multiline = false }) {
  if (typeof value !== "string") throw new DirectorError(`${field} must be text`);
  const s = value.normalize("NFC").trim();
  if (!s) throw new DirectorError(`${field} must not be empty`);
  const bad = multiline ? /[\u0000-\u0009\u000b-\u001f\u007f\u2028\u2029\u202a-\u202e\u2066-\u2069]/ : /[\u0000-\u001f\u007f\u2028\u2029\u202a-\u202e\u2066-\u2069]/;
  if (bad.test(s)) throw new DirectorError(`${field} must not contain control characters`);
  if (s.length > max) throw new DirectorError(`${field} is too long (${s.length} > ${max} characters)`);
  const kind = secretKind(s);
  if (kind) throw new DirectorError(`${field} looks like it contains a secret (${kind}); send a summary and a link instead`);
  return s;
}

export function validProject(p) {
  if (typeof p !== "string" || !PROJECT_RE.test(p)) {
    throw new DirectorError("project must be 1-40 characters: lowercase letters, digits, . _ - (starting with a letter or digit)");
  }
  return p;
}

export function validRef(r) {
  if (typeof r !== "string" || !REF_RE.test(r)) throw new DirectorError("ref must look like Q-12");
  return r;
}

// validLink: http(s) URL without credentials, whitespace or control characters.
export function validLink(l) {
  const s = cleanText(l, { field: "link", max: LIMITS.link });
  let u;
  try {
    u = new URL(s);
  } catch {
    throw new DirectorError("link must be an absolute http or https URL");
  }
  if (u.protocol !== "https:" && u.protocol !== "http:") throw new DirectorError("link must be an absolute http or https URL");
  if (u.username || u.password) throw new DirectorError("link must not contain credentials");
  if (/\s/.test(s)) throw new DirectorError("link must not contain spaces");
  return s;
}

// High-stakes topics may only be approved in the dashboard, whatever tier the asker chose.
const HIGH_STAKES_RE = /\b(deploy(?:ment|ing|s)?\s+to\s+prod\w*|prod(?:uction)?\s+deploy\w*|release\s+to\s+prod\w*|schema\s+migrat\w*|database\s+migrat\w*|migrat\w*\s+(?:the\s+)?(?:schema|database)|spend\w*|purchas\w*|pay(?:ment)?s?\b|billing|budget|publish\w*\s+(?:publicly|to\s+the\s+public|to\s+npm|to\s+the\s+app\s+store)|make\s+(?:\S+\s+){0,3}public|public\s+publish\w*|security\s+exception|harness(?:'s)?\s+(?:own\s+)?rules|approval\s+gates?)\b/i;

export function isHighStakes(text) {
  return HIGH_STAKES_RE.test(String(text ?? ""));
}

// ---------- files ----------

export function paths(stateDir) {
  if (typeof stateDir !== "string" || !stateDir.startsWith("/")) throw new DirectorError("STUDIO_STATE_DIR must be an absolute path", 1);
  const director = join(stateDir, "director");
  const concierge = join(stateDir, "concierge");
  return {
    state: stateDir,
    director,
    questions: join(director, "questions.jsonl"),
    answers: join(director, "answers.jsonl"),
    lock: join(director, ".lock"),
    outbox: join(director, "outbox.jsonl"),
    sent: join(director, "sent.json"),
    concierge,
    replies: join(concierge, "replies"),
    snapshot: join(concierge, "open-questions.json"),
  };
}

// ensureDir: create with mode 700; refuse symlinks and directories owned by someone else.
export function ensureDir(dir) {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const st = lstatSync(dir);
  if (!st.isDirectory() || st.isSymbolicLink()) throw new DirectorError(`${dir} is not a directory`, 1);
  if (typeof process.getuid === "function" && st.uid !== process.getuid()) throw new DirectorError(`${dir} is not owned by this user`, 1);
  if ((st.mode & 0o777) !== 0o700) chmodSync(dir, 0o700);
}

function sleepMs(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === "EPERM";
  }
}

// withLock P FN: run FN while holding the director lock. mkdir is atomic, so only one writer wins.
// A lock whose owner is gone, or that is older than LOCK_STALE_MS, is broken.
export function withLock(p, fn, { timeoutMs = LOCK_TIMEOUT_MS } = {}) {
  ensureDir(p.director);
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      mkdirSync(p.lock, { mode: 0o700 });
      writeFileSync(join(p.lock, "pid"), String(process.pid), { mode: 0o600 });
      break;
    } catch (e) {
      if (e.code !== "EEXIST") throw e;
      let stale = false;
      try {
        const age = Date.now() - statSync(p.lock).mtimeMs;
        const owner = Number.parseInt(readFileSync(join(p.lock, "pid"), "utf8"), 10);
        stale = age > LOCK_STALE_MS || (age > 1000 && !pidAlive(owner));
      } catch {
        // pid file not written yet, or lock just released: retry
      }
      if (stale) {
        rmSync(p.lock, { recursive: true, force: true });
        continue;
      }
      if (Date.now() > deadline) throw new DirectorError("director state is locked by another process; try again", 1);
      sleepMs(15 + Math.floor(Math.random() * 20));
    }
  }
  try {
    return fn();
  } finally {
    try {
      rmSync(join(p.lock, "pid"), { force: true });
      rmdirSync(p.lock);
    } catch {
      // already broken by another process as stale
    }
  }
}

// appendLine FILE OBJ: one write of one complete line, then fsync. Call only under the lock.
export function appendLine(file, obj) {
  const line = `${JSON.stringify(obj)}\n`;
  const fd = openSync(file, constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW, 0o600);
  try {
    writeSync(fd, line);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

// readLines FILE: parsed objects; a torn or invalid line is skipped, never fatal.
export function readLines(file) {
  let raw;
  try {
    raw = readFileSync(file, "utf8");
  } catch (e) {
    if (e.code === "ENOENT") return [];
    throw e;
  }
  const out = [];
  for (const line of raw.split("\n")) {
    if (!line) continue;
    try {
      const o = JSON.parse(line);
      if (o && typeof o === "object" && !Array.isArray(o)) out.push(o);
    } catch {
      // skip
    }
  }
  return out;
}

// writeAtomic FILE TEXT MODE: temp file in the same directory, then rename.
export function writeAtomic(file, text, mode = 0o600) {
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  writeFileSync(tmp, text, { mode, flag: "wx" });
  chmodSync(tmp, mode);
  renameSync(tmp, file);
}

// ---------- questions and answers ----------

function nextRef(questions) {
  let max = 0;
  for (const q of questions) {
    const m = /^Q-(\d+)$/.exec(q.ref ?? "");
    if (m) max = Math.max(max, Number(m[1]));
  }
  return `Q-${max + 1}`;
}

// ask: validate, append, return the question. Approvals default to the dashboard tier, and
// high-stakes topics are always moved there.
export function ask(stateDir, input, now = new Date()) {
  const p = paths(stateDir);
  const project = validProject(input.project);
  const kind = input.kind ?? "question";
  if (!KINDS.includes(kind)) throw new DirectorError(`kind must be one of: ${KINDS.join(", ")}`);
  let tier = input.tier ?? (kind === "approval" ? "dashboard" : "chat");
  if (!TIERS.includes(tier)) throw new DirectorError(`tier must be one of: ${TIERS.join(", ")}`);
  const summary = cleanText(input.summary, { field: "summary", max: LIMITS.summary });
  const options = (input.options ?? []).map((o) => cleanText(o, { field: "option", max: LIMITS.option }));
  if (options.length > LIMITS.options) throw new DirectorError(`at most ${LIMITS.options} options`);
  if (new Set(options.map((o) => o.toLowerCase())).size !== options.length) throw new DirectorError("options must be different");
  const link = input.link ? validLink(input.link) : undefined;
  let upgraded = false;
  if (tier === "chat" && isHighStakes(`${summary} ${options.join(" ")}`)) {
    tier = "dashboard";
    upgraded = true;
  }
  const q = withLock(p, () => {
    const all = readLines(p.questions);
    const rec = { ref: nextRef(all), ts: now.toISOString(), project, kind, tier, summary };
    if (options.length) rec.options = options;
    if (link) rec.link = link;
    rec.status = "open";
    appendLine(p.questions, rec);
    return rec;
  });
  writeSnapshot(stateDir, now);
  return { question: q, upgraded };
}

// rejectReason Q A: null when A is an acceptable answer for Q, else the reason it is not.
// This is the tier gate: a Telegram answer never answers a dashboard-tier question. Until the
// dashboard can approve (remote identity), the terminal on this machine stands in for it, and
// `studio answer set` asks for a typed confirmation on a TTY for dashboard-tier questions.
export function rejectReason(q, a) {
  if (!SOURCES.includes(a.source)) return "unknown source";
  if (q.tier === "dashboard" && a.source === "telegram") return "dashboard-tier questions cannot be answered from Telegram";
  if (typeof a.answer !== "string" || !a.answer || a.answer.length > LIMITS.answer) return "invalid answer text";
  if (Array.isArray(q.options) && q.options.length && !q.options.includes(a.answer)) return "answer is not one of the options";
  return null;
}

// state: questions with their effective status and accepted answer (the first acceptable one).
export function state(stateDir, now = new Date()) {
  const p = paths(stateDir);
  const questions = readLines(p.questions).filter((q) => typeof q.ref === "string" && REF_RE.test(q.ref));
  const answers = readLines(p.answers);
  const byRef = new Map();
  for (const q of questions) if (!byRef.has(q.ref)) byRef.set(q.ref, { ...q, answer: null, rejected: 0 });
  for (const a of answers) {
    const q = byRef.get(a.ref);
    if (!q) continue;
    if (q.answer) continue;
    if (rejectReason(q, a)) q.rejected += 1;
    else q.answer = { ref: a.ref, ts: a.ts, source: a.source, answer: a.answer, by: a.by };
  }
  return [...byRef.values()].map((q) => ({
    ...q,
    status: q.answer ? "answered" : "open",
    ageSeconds: Math.max(0, Math.floor((now.getTime() - Date.parse(q.ts)) / 1000)) || 0,
  }));
}

export function findQuestion(stateDir, ref) {
  validRef(ref);
  return state(stateDir).find((q) => q.ref === ref) ?? null;
}

// normalizeAnswer Q TEXT: match an option case-insensitively and return its exact spelling.
function normalizeAnswer(q, text) {
  const s = cleanText(text, { field: "answer", max: LIMITS.answer, multiline: true });
  if (Array.isArray(q.options) && q.options.length) {
    const hit = q.options.find((o) => o.toLowerCase() === s.toLowerCase());
    if (hit) return hit;
    const n = /^\d+$/.test(s) ? Number(s) : 0;
    if (n >= 1 && n <= q.options.length) return q.options[n - 1];
  }
  return s;
}

// record: append an answer. source "telegram" is only set by ingest(); the CLI passes "cli".
export function record(stateDir, { ref, answer, source, by }, now = new Date()) {
  const p = paths(stateDir);
  validRef(ref);
  if (!SOURCES.includes(source)) throw new DirectorError(`source must be one of: ${SOURCES.join(", ")}`);
  const result = withLock(p, () => {
    const q = state(stateDir, now).find((x) => x.ref === ref);
    if (!q) throw new DirectorError(`unknown question ${ref}`, 4);
    const a = { ref, ts: now.toISOString(), source, answer: normalizeAnswer(q, answer), by: String(by ?? source).slice(0, 64) };
    appendLine(p.answers, a);
    return { question: q, answer: a, reason: q.answer ? "question already answered" : rejectReason(q, a) };
  });
  writeSnapshot(stateDir, now);
  return result;
}

// readReplyFile: a small regular file, opened without following symlinks.
function readReplyFile(file) {
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | (constants.O_NONBLOCK ?? 0));
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.size > LIMITS.replyFile) return null;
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

// ingest: move concierge reply files into answers.jsonl with source "telegram".
// Each file must be {"ref": "Q-n", "answer": "..."}; anything else is dropped and counted.
export function ingest(stateDir, now = new Date()) {
  const p = paths(stateDir);
  if (!existsSync(p.replies)) return { accepted: 0, recorded: 0, dropped: 0 };
  let names;
  try {
    names = readdirSync(p.replies).filter((n) => !n.startsWith(".")).sort();
  } catch {
    return { accepted: 0, recorded: 0, dropped: 0 };
  }
  let recorded = 0;
  let accepted = 0;
  let dropped = 0;
  for (const name of names.slice(0, 100)) {
    const file = join(p.replies, name);
    let st;
    try {
      st = lstatSync(file);
    } catch {
      continue;
    }
    if (st.isDirectory()) continue;
    // Claim the file first: rename is atomic, so two ingesters never record the same reply.
    const claimed = join(p.replies, `.claimed-${process.pid}-${name}`);
    try {
      renameSync(file, claimed);
    } catch {
      continue;
    }
    let parsed = null;
    try {
      if (st.isFile()) {
        const raw = readReplyFile(claimed);
        if (raw !== null) parsed = JSON.parse(raw);
      }
    } catch {
      parsed = null;
    }
    rmSync(claimed, { force: true });
    try {
      if (!parsed || typeof parsed !== "object") throw new DirectorError("not a reply object");
      const r = record(stateDir, { ref: parsed.ref, answer: parsed.answer, source: "telegram", by: "director-telegram" }, now);
      recorded += 1;
      if (!r.reason) accepted += 1;
    } catch {
      dropped += 1;
    }
  }
  if (recorded === 0) writeSnapshot(stateDir, now);
  return { accepted, recorded, dropped };
}

// writeSnapshot: the concierge reads this file; it lists open questions and how each may be answered.
export function writeSnapshot(stateDir, now = new Date()) {
  const p = paths(stateDir);
  if (!existsSync(p.concierge)) return;
  const open = state(stateDir, now)
    .filter((q) => q.status === "open")
    .map((q) => ({
      ref: q.ref,
      project: q.project,
      kind: q.kind,
      tier: q.tier,
      summary: q.summary,
      ...(q.options ? { options: q.options } : {}),
      askedAt: q.ts,
      answerIn: q.tier === "dashboard" ? "dashboard only: do not record a Telegram answer" : "telegram",
    }));
  writeAtomic(p.snapshot, `${JSON.stringify({ generatedAt: now.toISOString(), open }, null, 2)}\n`);
}
