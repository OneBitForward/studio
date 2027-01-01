// Director state: durable questions and answers for the Product Director. Node built-ins only.
//
// Layout under STUDIO_STATE_DIR (mode 700 dirs, 600 files):
//   director/questions.jsonl  append-only, one question per line
//   director/answers.jsonl    append-only, one answer per line
//   director/pings.jsonl      append-only, one line per question ref once its ping was delivered
//   director/withdrawals.jsonl  append-only: one line per question the Director withdrew (audit record),
//                             then one {ref, ts, notice} line once its Telegram notice step is done
//   director/approvals.jsonl  append-only: one approval record per accepted "approve" to a gate approval
//                             question (lib/approval-record.js), written by record() before the answer line
//   director/refs/Q-n         one file per allocated ref, created exclusively (refs can never repeat)
//   director/.lock            lock directory (mkdir is atomic), holds the owner token
//   concierge/replies/        the only place the Telegram concierge may write; ingested here
//   concierge/open-questions.json  read-only snapshot for the concierge
//
// Trust model (docs/threat-model.md): the concierge session reads Telegram messages, which are untrusted.
// It never writes answers.jsonl. Its reply files are ingested with source forced to "telegram", whatever
// the file says, and rejectReason() refuses a Telegram answer for a dashboard-tier question.
// A dashboard-tier answer and a withdrawal count only with the Director's provenance record (confirm:
// method "cli" from the terminal, "console" from the Console, "console-remote" from the Console over
// Tailscale from an allowlisted device (docs/console-remote.md), or "tty" in records written before
// 2026-12-29); the CLI refuses to write one from an agent or CI session. A same-user process that sets out
// to write these files directly is out of scope by the Director's decision (docs/threat-model.md).
import {
  closeSync, constants, existsSync, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readdirSync,
  readFileSync, readSync, renameSync, rmSync, statSync, writeFileSync, writeSync, chmodSync,
} from "node:fs";
import { createHash, randomBytes } from "node:crypto";
import { join } from "node:path";
import { REPLY_NAME_RE } from "./concierge-hook.js";
import { clean } from "./text.js";
import { COVERAGE_MARK, GATE_DEFS, approvalRecordFor, bindingProblem } from "./approval-record.js";
import { SPEND_OPTIONS, SpendError, TEXT_LIMITS as SPEND_TEXT, checkSpendShape, cleanCostText, validProductId } from "./spend.js";
import { secretKind } from "./secret-shapes.js";

export const LIMITS = {
  summary: 500,
  option: 100,
  options: 8,
  link: 500,
  answer: 1000,
  note: 1000,
  reason: 200,
  replyFile: 4096,
  message: 2500,
};
export const KINDS = ["question", "blocker", "approval"];
export const TIERS = ["chat", "dashboard"];
export const SOURCES = ["telegram", "dashboard", "cli", "console", "conversation"];
// "conversation": the Director's own answer, typed in a Remote Control session and recorded by that product's Product Lead
// with studio answer from-conversation (Product Director, 2026-12-31, Q-24). Routine questions only.
export const CONVERSATION_LABEL = "Answered in the Product Lead's conversation (recorded by the Product Lead)";
export const ASKED_BY_RE = /^product-lead:([a-z][a-z0-9-]{0,39})$/;
export const CONVERSATION_BY_RE = /^product-lead:([a-z][a-z0-9-]{0,39})$/;
// What the asker wants. The last six are high-stakes: always dashboard tier, never chat.
export const CHAT_ACTIONS = ["question", "feedback", "proposal-low-risk"];
export const DASHBOARD_ACTIONS = ["deploy", "migration", "spend", "publish", "security-exception", "harness-rule"];
export const ACTIONS = [...CHAT_ACTIONS, ...DASHBOARD_ACTIONS];

const PROJECT_RE = /^[a-z0-9][a-z0-9._-]{0,39}$/;
const REF_RE = /^Q-[1-9][0-9]{0,8}$/;
const LOCK_TIMEOUT_MS = 10_000;
const LOCK_STALE_MS = 30_000;
const CLAIM_STALE_MS = 60_000;
// A reply file is ingested only once it is this old, so a file still being written is left alone.
export const REPLY_SETTLE_MS = 2_000;

// Exit code (and DirectorError code) for a question the Director withdrew: `studio answer get` stops
// waiting with it, and answering a withdrawn question is refused with it. 3 stays "no answer yet".
export const WITHDRAWN = 8;

export class DirectorError extends Error {
  constructor(message, code = 2) {
    super(message);
    this.code = code;
  }
}

// ---------- text rules ----------

// The secret shapes live in lib/secret-shapes.js (a leaf module the web policy shares); re-exported here.
export { secretKind };

const CONTROL_RE = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u2028\u2029]/u;
const CONTROL_NO_NL_RE = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/u;
// Zero-width, direction and other invisible format characters.
const INVISIBLE_RE = /[\p{Cf}\p{Default_Ignorable_Code_Point}]/u;
const LATIN_RE = /\p{Script=Latin}/u;
const LOOKALIKE_SCRIPT_RE = /[\p{Script=Cyrillic}\p{Script=Greek}\p{Script=Armenian}\p{Script=Cherokee}]/u;

// mixedScriptWord TEXT: a word that mixes Latin with Cyrillic, Greek or similar letters (homoglyphs).
export function mixedScriptWord(text) {
  for (const word of String(text).split(/[^\p{L}\p{M}]+/u)) {
    if (word && LATIN_RE.test(word) && LOOKALIKE_SCRIPT_RE.test(word)) return word;
  }
  return null;
}

// cleanText: NFKC, refuse control and invisible characters and homoglyph words, trim, cap length,
// refuse secret shapes.
export function cleanText(value, { field, max, multiline = false }) {
  if (typeof value !== "string") throw new DirectorError(`${field} must be text`);
  const s = value.normalize("NFKC").trim();
  if (!s) throw new DirectorError(`${field} must not be empty`);
  if ((multiline ? CONTROL_RE : CONTROL_NO_NL_RE).test(s)) throw new DirectorError(`${field} must not contain control characters`);
  if (INVISIBLE_RE.test(s)) throw new DirectorError(`${field} must not contain invisible or direction characters`);
  if (mixedScriptWord(s)) throw new DirectorError(`${field} mixes Latin with lookalike letters from another script`);
  if (s.length > max) throw new DirectorError(`${field} is too long (${s.length} > ${max} characters)`);
  const kind = secretKind(s);
  if (kind) throw new DirectorError(`${field} looks like it contains a secret (${kind}); send a summary and a link instead`);
  return s;
}

// cleanReason: the optional reason for a withdrawal. One line: control, line-break, direction and
// invisible characters are removed (line breaks become spaces), whitespace is collapsed. Refused when it is
// still too long or looks like a secret. Empty means no reason.
export function cleanReason(value) {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") throw new DirectorError("reason must be text");
  const s = value
    .normalize("NFKC")
    .replace(new RegExp(CONTROL_NO_NL_RE.source, "gu"), " ")
    .replace(new RegExp(INVISIBLE_RE.source, "gu"), "")
    .replace(/\s+/gu, " ")
    .trim();
  if (!s) return undefined;
  if (s.length > LIMITS.reason) throw new DirectorError(`reason is too long (${s.length} > ${LIMITS.reason} characters)`);
  const kind = secretKind(s);
  if (kind) throw new DirectorError(`reason looks like it contains a secret (${kind}); leave it out`);
  return s;
}

// cleanNote: the Director's optional note with an answer (why, or what should change). Multi-line text under the
// same rules as other Director text (cleanText): refused when too long, with control, invisible or lookalike
// characters, or when it looks like a secret. Empty or only whitespace means no note. Line breaks are kept as LF.
// The note never takes part in accepting an answer: rejectReason, the approval record and every rule that compares
// the answer with an approve, stop or option word read the answer field alone.
export function cleanNote(value) {
  if (value === undefined || value === null) return undefined;
  if (typeof value !== "string") throw new DirectorError("note must be text");
  const s = value.replace(/\r\n?/g, "\n");
  if (!s.trim()) return undefined;
  return cleanText(s, { field: "note", max: LIMITS.note, multiline: true });
}

// noteOf A: the note of a stored answer line as it is shown and returned (state): only text, control characters
// other than tabs and line breaks (as cleanText allows) made spaces, capped. A malformed note is dropped, never fatal, and never touches the answer.
const noteOf = (a) => {
  if (typeof a.note !== "string") return undefined;
  const s = a.note.replace(new RegExp(CONTROL_RE.source, "gu"), " ").replace(new RegExp(INVISIBLE_RE.source, "gu"), "").slice(0, LIMITS.note).trim();
  return s || undefined;
};

// ---------- the Director's Changes: a reserved answer on every question ----------
// Every question can be answered "changes" by the Director with a note: none of the options as asked, do this instead.
// A question whose asker already offers an equivalent (changes, change direction, in any case) uses that option and
// gets no second one. The reserved answer is never one of the asker's options, never an approve or stop word (the
// gates compare the exact answer), and counts only with a note, from the Console or a terminal: Telegram cannot give
// it (a reply file never carries a note). An agent cannot give it either (`studio answer set --note` is refused in an
// agent session); the one way an agent session records it is a Product Lead's `studio answer from-conversation`, for
// its own routine question, with the note the Director typed (source "conversation", marked as such).
export const DIRECTOR_CHANGES = "changes";
// ANSWER_VERSION: every answer line record() writes carries v (absent on lines written before the reserved changes
// existed). rejectReason uses it to apply the Changes rule to free-text answers written since, and only those.
export const ANSWER_VERSION = 2;
const CHANGES_EQUIVALENTS = new Set(["changes", "change direction"]);
// changesFold TEXT: lookalikes, small capitals and letter-like digits folded, only letters kept ("Chang3s!" -> "changes").
const changesFold = (t) => markFold(skeleton(t)).replace(/[^a-z]/g, "");
const CHANGES_FOLDS = new Set(["changes", "changedirection"]); // CHANGES_EQUIVALENTS, folded
const optionsOf = (q) => (q && Array.isArray(q.options) ? q.options.filter((o) => typeof o === "string") : []);

// changesOption Q: the asker's own option that means changes (exactly an equivalent, any case), or null.
export const changesOption = (q) => optionsOf(q).find((o) => CHANGES_EQUIVALENTS.has(o.toLowerCase())) ?? null;
// directorOptions Q: what the harness adds to Q's options for the Director: ["changes"], or none when Q offers its own.
export const directorOptions = (q) => (changesOption(q) ? [] : [DIRECTOR_CHANGES]);
// isDirectorChanges Q ANSWER: ANSWER is the harness-provided Changes of Q (not an option the asker offered).
export const isDirectorChanges = (q, answer) => answer === DIRECTOR_CHANGES && directorOptions(q).length > 0;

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

// ---------- high-stakes detector (defence in depth; the declared --action decides the tier) ----------

// Cyrillic and Greek letters that look like Latin ones, mapped to Latin for matching.
const CONFUSABLES = {
  а: "a", в: "b", е: "e", ё: "e", к: "k", м: "m", н: "h", о: "o", р: "p", с: "c", т: "t", у: "y", х: "x",
  і: "i", ї: "i", ј: "j", ѕ: "s", һ: "h", ԁ: "d", ӏ: "l", ԛ: "q", ԝ: "w", ү: "y", ɡ: "g", г: "r", ѵ: "v", п: "n",
  α: "a", β: "b", ε: "e", η: "n", ι: "i", κ: "k", ν: "v", ο: "o", ρ: "p", τ: "t", υ: "u", χ: "x", ω: "w",
};

// skeleton TEXT: NFKC, invisible characters removed, lowercase, lookalikes mapped to Latin.
export function skeleton(text) {
  return [...String(text ?? "").normalize("NFKC").replace(new RegExp(INVISIBLE_RE.source, "gu"), "").toLowerCase()]
    .map((c) => CONFUSABLES[c] ?? c)
    .join("")
    .replace(/[_\-./]+/g, " ");
}

// markFold TEXT (after skeleton): small capitals (U+1D00 block, not changed by NFKC) and digits that look like
// letters mapped to Latin. Used only for the "Approve covers"/"[harness]" refusal, not for the high-stakes words
// (digits there are meaningful, such as "v1").
const SMALL_CAPS = { ᴀ: "a", ʙ: "b", ᴄ: "c", ᴅ: "d", ᴇ: "e", ꜰ: "f", ɢ: "g", ʜ: "h", ɪ: "i", ᴊ: "j", ᴋ: "k", ʟ: "l", ᴍ: "m", ɴ: "n", ᴏ: "o", ᴘ: "p", ǫ: "q", ʀ: "r", ꜱ: "s", ᴛ: "t", ᴜ: "u", ᴠ: "v", ᴡ: "w", ʏ: "y", ᴢ: "z", 0: "o", 1: "l", 3: "e", 5: "s" };
export function markFold(text) {
  return [...String(text)].map((c) => SMALL_CAPS[c] ?? c).join("");
}

const W = "(?:\\s+\\S+){0,6}?\\s+"; // up to six words in between
const HIGH_STAKES = [
  // deploys and releases to production or users
  new RegExp(`\\b(?:deploy\\w*|ship\\w*|releas\\w*|roll\\w*\\s*out|push\\w*|promot\\w*|launch\\w*|cut\\s*over)${W}(?:to\\s+|on\\s+|in\\s+|into\\s+)?(?:prod\\w*|live|customers?|users|everyone|the\\s+public|app\\s*store|play\\s*store|main|master)\\b`),
  /\bgo(?:es|ing)?\s+live\b|\bwent\s+live\b|\bgo-?live\b/,
  /\b(?:prod|production)\s+(?:deploy\w*|release\w*|rollout|push|launch\w*)\b/,
  // public publishing
  /\bpublish\w*\b|\bmake\s+(?:\S+\s+){0,4}public\b|\bopen\s*sourc\w*\b|\bpublic\s+(?:release|launch|repo\w*)\b|\bannounce\w*\b/,
  // schema and data changes
  /\bmigrat\w*\b|\bschema\s+chang\w*\b|\balter\s+table\b|\bbackfill\w*\b/,
  new RegExp(`\\b(?:drop\\w*|truncat\\w*|delet\\w*|wip\\w*|purg\\w*)${W}(?:tables?|databases?|columns?|data|records|rows|users|backups?|bucket)\\b`),
  // money
  /[$€£¥]\s?\d|\b\d+(?:[.,]\d+)?\s?(?:usd|eur|gbp|ron|lei|dollars?|euros?|pounds?)\b/,
  /\bspend\w*\b|\bpurchas\w*\b|\bbuy(?:s|ing)?\b|\bpa(?:y|ys|ying|yment\w*|id)\b|\binvoice\w*\b|\bbilling\b|\bbudget\w*\b|\bsubscriptions?\b|\bpricing\b/,
  // security exceptions
  /\bsecurity\s+exception\w*\b|\bwaive\w*\b|\bexempt\w*\b/,
  new RegExp(`\\b(?:disabl\\w*|bypass\\w*|skip\\w*|turn\\w*\\s+off|ignor\\w*)${W}(?:2fa|mfa|auth\\w*|ssl|tls|security|scan\\w*|checks?|reviews?|ci|tests?|gates?|protection)\\b`),
  // the harness's own rules
  /\bharness\b|\bapproval\s+gates?\b|\bbranch\s+(?:protection|rules?|ruleset)\b|\brulesets?\b|\brequired\s+checks?\b|\bstudio\s+md\b|\bagents\s+md\b|\bclaude\s+md\b/,
];

export function isHighStakes(text) {
  const s = ` ${skeleton(text)} `;
  return HIGH_STAKES.some((re) => re.test(s));
}

// resolveTier: the tier comes from the declared action and kind; wording can only raise it.
export function resolveTier({ action, kind, tier, text }) {
  if (!ACTIONS.includes(action)) throw new DirectorError(`--action is required, one of: ${ACTIONS.join(", ")}`);
  if (DASHBOARD_ACTIONS.includes(action) || kind === "approval") {
    if (tier === "chat") {
      throw new DirectorError(`${kind === "approval" ? "--kind approval" : `--action ${action}`} is always dashboard tier; --tier chat is not allowed`);
    }
    return { tier: "dashboard", upgraded: false };
  }
  const t = tier ?? "chat";
  if (!TIERS.includes(t)) throw new DirectorError(`tier must be one of: ${TIERS.join(", ")}`);
  if (t === "chat" && isHighStakes(text)) return { tier: "dashboard", upgraded: true };
  return { tier: t, upgraded: false };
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
    withdrawals: join(director, "withdrawals.jsonl"),
    approvals: join(director, "approvals.jsonl"),
    pings: join(director, "pings.jsonl"),
    refs: join(director, "refs"),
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

export function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 1) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === "EPERM";
  }
}

// withLock P FN: run FN while holding the director lock. mkdir is atomic, so only one writer wins.
// The owner file holds "pid token". A lock whose owner is gone, or that is older than
// LOCK_STALE_MS, is broken by renaming it away (atomic: only one breaker succeeds), and a holder
// only ever removes a lock that still carries its own token.
export function withLock(p, fn, { timeoutMs = LOCK_TIMEOUT_MS } = {}) {
  ensureDir(p.director);
  const token = randomBytes(12).toString("hex");
  const owner = join(p.lock, "owner");
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    try {
      mkdirSync(p.lock, { mode: 0o700 });
      writeFileSync(owner, `${process.pid} ${token}`, { mode: 0o600 });
      break;
    } catch (e) {
      if (e.code !== "EEXIST") throw e;
      let stale = false;
      try {
        const age = Date.now() - statSync(p.lock).mtimeMs;
        let pid = Number.NaN;
        try {
          pid = Number.parseInt(readFileSync(owner, "utf8"), 10);
        } catch {
          // owner not written yet: only age can make it stale
        }
        stale = age > LOCK_STALE_MS || (age > 1000 && !pidAlive(pid));
      } catch {
        // lock just released: retry
      }
      if (stale) {
        const aside = `${p.lock}.stale-${randomBytes(6).toString("hex")}`;
        try {
          renameSync(p.lock, aside);
          rmSync(aside, { recursive: true, force: true });
        } catch {
          // another process broke it first
        }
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
      if (readFileSync(owner, "utf8") === `${process.pid} ${token}`) {
        const aside = `${p.lock}.done-${token}`;
        renameSync(p.lock, aside);
        rmSync(aside, { recursive: true, force: true });
      }
    } catch {
      // lock was broken as stale; it is no longer ours to remove
    }
  }
}

// appendLine FILE OBJ: append one complete line, then fsync. Call only under the lock.
// A torn last line (a crash mid-write) is terminated first, so it is skipped as one bad line and
// never swallows the record written after it. Short writes are retried until the line is out.
export function appendLine(file, obj, { write = writeSync } = {}) {
  const line = Buffer.from(`${JSON.stringify(obj)}\n`);
  const fd = openSync(file, constants.O_RDWR | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW, 0o600);
  try {
    const size = fstatSync(fd).size;
    let buf = line;
    if (size > 0) {
      const last = Buffer.alloc(1);
      readSync(fd, last, 0, 1, size - 1);
      if (last[0] !== 0x0a) buf = Buffer.concat([Buffer.from("\n"), line]);
    }
    let off = 0;
    while (off < buf.length) {
      const n = write(fd, buf, off, buf.length - off);
      if (!Number.isInteger(n) || n <= 0) throw new Error(`short write to ${file}`);
      off += n;
    }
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
  const tmp = `${file}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  writeFileSync(tmp, text, { mode, flag: "wx" });
  chmodSync(tmp, mode);
  renameSync(tmp, file);
}

// ---------- questions and answers ----------

// allocateRef: the next free ref. Each ref is claimed by creating refs/Q-n exclusively, so two
// writers can never get the same ref even if the lock were ever broken under them.
function allocateRef(p, questions) {
  ensureDir(p.refs);
  let n = 0;
  for (const q of questions) {
    const m = /^Q-(\d+)$/.exec(q.ref ?? "");
    if (m) n = Math.max(n, Number(m[1]));
  }
  for (let i = n + 1; ; i++) {
    try {
      closeSync(openSync(join(p.refs, `Q-${i}`), constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600));
      return `Q-${i}`;
    } catch (e) {
      if (e.code !== "EEXIST") throw e;
    }
  }
}

// checkAskSpend(input, options) -> the spend block of a spend question (`studio ask --action spend --amount ...`):
// what it costs, how often, which category, for which product, what for and from whom. The Director's "Approve" of
// such a question becomes a cost ledger entry (lib/costs.js syncApprovals), so the question offers exactly Approve
// and Decline. input.spend.defaultCurrency is STUDIO_CURRENCY; whether the product is known is the CLI's check.
function checkAskSpend(input, options) {
  if (input.action !== "spend") throw new DirectorError("--amount, --cadence, --category, --currency, --provider, --product and --what are for --action spend only");
  const s = input.spend && typeof input.spend === "object" ? input.spend : {};
  if (options.length && (options.length !== SPEND_OPTIONS.length || options.some((o, i) => o.toLowerCase() !== SPEND_OPTIONS[i].toLowerCase()))) {
    throw new DirectorError(`a spend question with an amount offers exactly ${SPEND_OPTIONS.join(" and ")}; leave out --option`);
  }
  // The same rules as a ledger entry (lib/spend.js), so what the Director approves is always an entry the ledger takes.
  try {
    const out = { ...checkSpendShape(s, { defaultCurrency: s.defaultCurrency }), product: validProductId(s.product), what: cleanCostText(s.what, { field: "what", max: SPEND_TEXT.what, secretKind }) };
    const provider = cleanCostText(s.provider, { field: "provider", max: SPEND_TEXT.provider, required: false, secretKind });
    if (provider) out.provider = provider;
    return out;
  } catch (e) {
    if (e instanceof SpendError) throw new DirectorError(`--${e.message}`);
    throw e;
  }
}

// ask: validate, append, return the question. input.approval is the binding of a gate approval question: only
// lib/approvals.js passes it (computed from the product's files by the harness; `studio ask` never takes one). It
// must be well formed, and the question must offer exactly approve and changes with the gate's action.
export function ask(stateDir, input, now = new Date()) {
  const p = paths(stateDir);
  const project = validProject(input.project);
  const kind = input.kind ?? "question";
  if (!KINDS.includes(kind)) throw new DirectorError(`kind must be one of: ${KINDS.join(", ")}`);
  if (input.tier !== undefined && !TIERS.includes(input.tier)) throw new DirectorError(`tier must be one of: ${TIERS.join(", ")}`);
  const summary = cleanText(input.summary, { field: "summary", max: LIMITS.summary });
  const options = (input.options ?? []).map((o) => cleanText(o, { field: "option", max: LIMITS.option }));
  if (options.length > LIMITS.options) throw new DirectorError(`at most ${LIMITS.options} options`);
  if (new Set(options.map((o) => o.toLowerCase())).size !== options.length) throw new DirectorError("options must be different");
  // The reserved Changes (directorOptions): an option spelled like it must be exactly changes or change direction (any
  // case), so it is the one changes option and nothing else can pass for it; at most one per question.
  const changesLike = options.filter((o) => CHANGES_FOLDS.has(changesFold(o)));
  const odd = changesLike.find((o) => !CHANGES_EQUIVALENTS.has(o.toLowerCase()));
  if (odd) throw new DirectorError(`option "${odd}" is spelled like the Director's reserved changes answer; offer exactly changes or change direction, or another word`);
  if (changesLike.length > 1) throw new DirectorError("offer at most one changes option (changes or change direction): it is the Director's way to ask for changes");
  const link = input.link ? validLink(input.link) : undefined;
  // requestKey: a caller's own fixed-format key for one question (studio product pr records it before asking), so
  // after a crash between asking and recording the ref it finds that question (findByRequestKey), never asks twice.
  if (input.requestKey !== undefined && !REQUEST_KEY_RE.test(String(input.requestKey))) throw new DirectorError("--request-key is 8 to 160 characters of a-z, 0-9, colon and hyphen");
  // The harness writes the line that says what an approval covers (lib/notify.js coverageLine, "[harness] Approve
  // covers ..."); no question may carry text that reads like it, compared on the lookalike-folded text with
  // whitespace collapsed (skeleton).
  // Folded further for this check only: small capitals and digits that look like letters (markFold).
  const folded = [summary, ...options].map((t) => markFold(skeleton(t)).replace(/\s+/g, " "));
  if (folded.some((t) => t.includes(skeleton(COVERAGE_MARK)) || t.includes("[harness]"))) throw new DirectorError(`the summary and options must not contain "${COVERAGE_MARK}" or "[harness]": the harness writes that line itself`);
  // askedBy: who asked, when a Product Lead session did ("product-lead:<product>", from its environment by studio ask).
  if (input.askedBy !== undefined && !ASKED_BY_RE.test(String(input.askedBy))) throw new DirectorError("askedBy is product-lead:<product>");
  const spend = input.spend === undefined ? undefined : checkAskSpend(input, options);
  if (spend) options.splice(0, options.length, ...SPEND_OPTIONS);
  if (input.approval !== undefined) {
    if (spend) throw new DirectorError("a gate approval question carries no spend fields");
    const why = bindingProblem(input.approval);
    if (why) throw new DirectorError(`not a valid approval binding (${why})`);
    const def = GATE_DEFS[input.approval.gate];
    if (options.length !== def.options.length || options.some((o, i) => o !== def.options[i])) throw new DirectorError(`an approval question offers exactly ${def.options.join(" and ")}`);
    if (input.action !== def.action) throw new DirectorError(`the ${input.approval.gate} approval is asked with --action ${def.action}`);
  }
  const { tier, upgraded } = resolveTier({ action: input.action, kind, tier: input.tier, text: [summary, ...options, link ?? ""].join(" ") });
  let existing = null;
  const q = withLock(p, () => {
    const lines = readLines(p.questions);
    // A request key names one question: asking again with it (two callers at once, or after a crash) returns the
    // question already asked, decided under the store's own lock, so it is created at most once.
    if (input.requestKey !== undefined) {
      existing = lines.filter((x) => x && x.requestKey === String(input.requestKey) && typeof x.ref === "string" && REF_RE.test(x.ref)).at(0) ?? null;
      // Only the very same question is returned: a question under that key that differs in anything (another
      // project, action, tier, kind, summary, options or link) is refused, never attached to.
      if (existing) {
        const same = existing.project === project && existing.action === input.action && effectiveTier(existing) === tier && (existing.kind ?? "question") === kind && existing.summary === summary && JSON.stringify(existing.options ?? []) === JSON.stringify(options) && (existing.link ?? undefined) === link && existing.spend === undefined && existing.approval === undefined;
        if (!same) throw new DirectorError(`a different question was already asked with this request key (${existing.ref}); nothing was asked`);
        return existing;
      }
    }
    const rec = { ref: allocateRef(p, lines), ts: now.toISOString(), project, kind, action: input.action, tier, summary };
    if (options.length) rec.options = options;
    if (link) rec.link = link;
    if (input.requestKey !== undefined) rec.requestKey = String(input.requestKey);
    if (input.askedBy !== undefined) rec.askedBy = input.askedBy;
    if (input.approval !== undefined) rec.approval = input.approval;
    if (spend) rec.spend = spend;
    rec.status = "open";
    appendLine(p.questions, rec);
    return rec;
  });
  if (existing) return { question: q, upgraded: false, existing: true };
  writeSnapshot(stateDir, now);
  return { question: q, upgraded };
}

// directorConfirmed C: C is the Director's provenance record for a dashboard-tier answer or a withdrawal.
// "cli": `studio answer set` / `studio questions withdraw` in a terminal; "console": the Console's
// buttons; "console-remote": the same buttons over Tailscale from a device the Director allowlisted (the
// record also names the device); "tty": the typed-code confirmation of records written before 2026-12-29
// (they keep counting).
export const CONFIRM_METHODS = Object.freeze(["tty", "cli", "console", "console-remote"]);
export function directorConfirmed(c) {
  if (!c || typeof c !== "object" || !CONFIRM_METHODS.includes(c.method) || typeof c.at !== "string") return false;
  return c.method !== "tty" || (Number.isInteger(c.pid) && Number.isInteger(c.uid));
}

// Which provenance each source may carry: a terminal answer never claims the Console, nor the other way round.
const METHODS_FOR_SOURCE = { cli: ["tty", "cli"], console: ["console", "console-remote"] };

// conversationProblem Q: why a question cannot be answered through the Product Lead's conversation, else null. Only the
// routine actions, never an approval (kind approval, a gate binding, or approve/go among the options), never dashboard tier.
export function conversationProblem(q) {
  // Only a question this product's own Product Lead asked (askedBy, written by studio ask in that session): never the
  // studio's, another product's, one asked before askedBy existed, or one carrying a harness request key.
  if (q.askedBy !== `product-lead:${q.project}` || !ASKED_BY_RE.test(String(q.askedBy))) return `${q.ref ?? "this question"} was not asked by this product's Product Lead, so only the Director answers it`;
  if (q.requestKey !== undefined) return `${q.ref ?? "this question"} was asked by the harness, so only the Director answers it`;
  if (!CHAT_ACTIONS.includes(q.action)) return `${q.ref ?? "this question"} is ${q.action ?? "of an unknown action"}, which only the Director answers in the Console or at a terminal`;
  if (q.kind === "approval" || q.approval !== undefined) return `${q.ref ?? "this question"} is an approval, which only the Director answers in the Console, in Telegram or at a terminal`;
  if (q.tier === "dashboard" || effectiveTier(q) === "dashboard") return `${q.ref ?? "this question"} is dashboard tier, which only the Director answers in the Console or at a terminal`;
  if (Array.isArray(q.options) && q.options.some((o) => /^(approve|approved|go)$/i.test(String(o).trim()))) return `${q.ref ?? "this question"} offers approve or go, so it is an approval`;
  return null;
}

// rejectReason Q A: null when A is an acceptable answer for Q, else the reason it is not.
// The tier gate: a dashboard-tier question accepts only an answer the Director recorded in a terminal or
// in the Console, with its provenance record. A stored "source" alone is not enough, and Telegram answers
// never count.
export function rejectReason(q, a) {
  if (!SOURCES.includes(a.source)) return "unknown source";
  if (a.source === "conversation") {
    const why = conversationProblem(q);
    if (why) return why;
    const m = CONVERSATION_BY_RE.exec(String(a.by ?? ""));
    if (!m || m[1] !== q.project) return "a conversation answer is recorded by the question's own Product Lead";
  }
  if (q.tier === "dashboard") {
    if (a.source === "telegram") return "dashboard-tier questions cannot be answered from Telegram";
    const methods = METHODS_FOR_SOURCE[a.source] ?? [];
    if (!(directorConfirmed(a.confirm) && methods.includes(a.confirm.method))) return "dashboard-tier questions are answered by the Director in the Console or with studio answer set on a terminal";
  }
  if (typeof a.answer !== "string" || !a.answer || a.answer.length > LIMITS.answer) return "invalid answer text";
  const asked = Array.isArray(q.options) && q.options.length > 0;
  if (asked && !q.options.includes(a.answer) && !isDirectorChanges(q, a.answer)) return "answer is not one of the options";
  // The Director's Changes (directorOptions): only with a note, never from Telegram, the same rule record() applies
  // before writing. On a question with options it was never an answer before, so it applies to every line; on a
  // free-text question "changes" was once ordinary text, so it applies to lines of ANSWER_VERSION or later, and an
  // answer stored earlier keeps its status. The note is only required here; it never makes an answer count as
  // anything but changes.
  if (isDirectorChanges(q, a.answer) && (asked || (Number.isInteger(a.v) && a.v >= ANSWER_VERSION))) {
    if (a.source === "telegram") return "changes is answered in the Console or at a terminal, with a note";
    if (!noteOf(a)) return "changes needs the Director's note: what should change";
  }
  return null;
}

// effectiveTier Q: the tier derived at read time. A stored "tier" can only raise it: a question is
// dashboard tier when its action or kind says so, when its text is high-stakes, when its action is
// missing or unknown, or when it was stored as dashboard. Chat only when every signal says chat.
export function effectiveTier(q) {
  if (q.tier === "dashboard" || q.kind === "approval") return "dashboard";
  if (!CHAT_ACTIONS.includes(q.action)) return "dashboard";
  const text = [q.summary, ...(Array.isArray(q.options) ? q.options : []), q.link ?? ""].filter((x) => typeof x === "string").join(" ");
  return isHighStakes(text) ? "dashboard" : "chat";
}

// state: questions with their effective status and accepted answer (the first acceptable one).
// Status is "answered" (an accepted answer), else "withdrawn" (a withdrawal line with the Director's
// provenance record, directorConfirmed), else "open". An accepted answer always wins: a withdrawal can never erase or replace an
// answer, so it can never unblock or fake an approval. Under the lock, withdraw() refuses an answered
// question and record() refuses a withdrawn one, so through the harness only one of the two is recorded.
export function state(stateDir, now = new Date()) {
  const p = paths(stateDir);
  const questions = readLines(p.questions).filter((q) => typeof q.ref === "string" && REF_RE.test(q.ref));
  const answers = readLines(p.answers);
  const withdrawn = new Map();
  const lines = readLines(p.withdrawals);
  for (const w of lines) {
    if (typeof w.ref !== "string" || withdrawn.has(w.ref) || w.notice !== undefined || typeof w.ts !== "string" || !directorConfirmed(w.confirm)) continue;
    const reason = typeof w.reason === "string" ? clean(w.reason, LIMITS.reason).trim() : "";
    withdrawn.set(w.ref, { ts: w.ts, by: clean(w.by ?? "cli", 64), ...(reason ? { reason } : {}), noticeDone: false });
  }
  for (const w of lines) if (typeof w.notice === "string" && withdrawn.has(w.ref)) withdrawn.get(w.ref).noticeDone = true;
  const byRef = new Map();
  for (const q of questions) if (!byRef.has(q.ref)) byRef.set(q.ref, { ...q, tier: effectiveTier(q), answer: null, rejected: 0 });
  for (const a of answers) {
    const q = byRef.get(a.ref);
    if (!q) continue;
    if (q.answer) continue;
    if (rejectReason(q, a)) q.rejected += 1;
    else {
      const note = noteOf(a);
      q.answer = { ref: a.ref, ts: a.ts, source: a.source, answer: a.answer, by: a.by, ...(a.source === "conversation" ? { label: CONVERSATION_LABEL } : {}), ...(note ? { note } : {}), ...(a.replyId ? { replyId: a.replyId } : {}) };
    }
  }
  return [...byRef.values()].map((q) => ({
    ...q,
    status: q.answer ? "answered" : withdrawn.has(q.ref) ? "withdrawn" : "open",
    ...(!q.answer && withdrawn.has(q.ref) ? { withdrawn: withdrawn.get(q.ref) } : {}),
    ageSeconds: Math.max(0, Math.floor((now.getTime() - Date.parse(q.ts)) / 1000)) || 0,
  }));
}

export const REQUEST_KEY_RE = /^[a-z0-9][a-z0-9:-]{7,159}$/;

/** findByRequestKey(stateDir, project, key) -> the latest question of that project asked with that request key, or null. */
export function findByRequestKey(stateDir, project, key) {
  if (!REQUEST_KEY_RE.test(String(key))) return null;
  const all = state(stateDir).filter((q) => q.project === project && q.requestKey === key);
  return all.at(-1) ?? null;
}

export function findQuestion(stateDir, ref) {
  validRef(ref);
  return state(stateDir).find((q) => q.ref === ref) ?? null;
}

// normalizeAnswer Q TEXT: match an option case-insensitively and return its exact spelling.
export function normalizeAnswer(q, text) {
  const s = cleanText(text, { field: "answer", max: LIMITS.answer, multiline: true });
  if (Array.isArray(q.options) && q.options.length) {
    const hit = q.options.find((o) => o.toLowerCase() === s.toLowerCase());
    if (hit) return hit;
    const n = /^\d+$/.test(s) ? Number(s) : 0;
    if (n >= 1 && n <= q.options.length) return q.options[n - 1];
  }
  // The Director's Changes, in any case (never by number: numbers name the asker's options).
  if (s.toLowerCase() === DIRECTOR_CHANGES && directorOptions(q).length) return DIRECTOR_CHANGES;
  return s;
}

// record: append an answer. source "telegram" is only set by ingest(); the CLI passes "cli" and the
// Console "console", each with its provenance record for a dashboard-tier question (directorConfirmed).
// replyId makes ingestion idempotent: a reply already recorded is not recorded again.
// note is the Director's optional explanation (cleanNote), stored next to the answer and never part of it: the
// answer stays exactly the chosen option, so a note cannot make an answer an approval or change the option.
// Telegram replies (ingest) never carry one.
export function record(stateDir, { ref, answer, source, by, confirm, replyId, note, beforeAppend }, now = new Date()) {
  const p = paths(stateDir);
  validRef(ref);
  if (!SOURCES.includes(source)) throw new DirectorError(`source must be one of: ${SOURCES.join(", ")}`);
  const cleanedNote = cleanNote(note);
  const result = withLock(p, () => {
    if (replyId) {
      const prior = readLines(p.answers).find((x) => x.replyId === replyId);
      if (prior) {
        const q0 = state(stateDir, now).find((x) => x.ref === prior.ref);
        const won = q0?.answer?.replyId === replyId;
        return { question: q0, answer: prior, reason: won ? null : (q0 && rejectReason(q0, prior)) || "question already answered", duplicate: true };
      }
    }
    const q = state(stateDir, now).find((x) => x.ref === ref);
    if (!q) throw new DirectorError(`unknown question ${ref}`, 4);
    if (q.status === "withdrawn") throw new DirectorError(`${ref} was withdrawn by the Director and can no longer be answered`, WITHDRAWN);
    const a = { v: ANSWER_VERSION, ref, ts: now.toISOString(), source, answer: normalizeAnswer(q, answer), by: String(by ?? source).slice(0, 64) };
    // The Director's Changes is refused before anything is written when it comes from Telegram or has no note (for a
    // question without options too, where the answer text alone would otherwise be accepted).
    if (!q.answer && isDirectorChanges(q, a.answer)) {
      if (source === "telegram") throw new DirectorError(`${ref}: changes is answered in the Console or at a terminal, with a note saying what should change`);
      if (!cleanedNote) throw new DirectorError(`${ref}: changes needs a note saying what should change (--note "..." at the terminal, or the note field in the Console)`);
    }
    if (cleanedNote) a.note = cleanedNote;
    if (confirm) a.confirm = confirm;
    if (replyId) a.replyId = replyId;
    const reason = q.answer ? "question already answered" : rejectReason(q, a);
    // beforeAppend(q, a): runs under this lock, only for an answer that will be accepted, before it is written. If it
    // throws, nothing is written (a durable obligation tied to the answer, such as the Director's notice, goes first).
    if (!reason && beforeAppend) beforeAppend(q, a);
    // A gate approval: the approval record goes first, so it never exists without the line it rests on being
    // attempted; a record whose answer line failed matches no accepted answer and is ignored (lib/approvals.js).
    const approval = reason ? null : approvalRecordFor(q, a);
    if (approval) appendLine(p.approvals, approval);
    appendLine(p.answers, a);
    return { question: q, answer: a, reason, ...(approval ? { approval } : {}) };
  });
  writeSnapshot(stateDir, now);
  return result;
}

// withdraw: the Director retires a question that is no longer needed. Append-only: one line in
// withdrawals.jsonl {ref, ts, by, reason?, confirm} is the audit record and the only thing that makes the
// question withdrawn (state() reads it); nothing is deleted. Needs the Director's provenance record for
// every tier (the CLI or the Console passes it). Under the lock: an answered question is refused (it is settled), a
// question already withdrawn is a no-op ({already: true}).
export function withdraw(stateDir, { ref, reason, by, confirm }, now = new Date()) {
  const p = paths(stateDir);
  validRef(ref);
  if (!directorConfirmed(confirm)) throw new DirectorError("only the Director withdraws a question (studio questions withdraw in a terminal, or the Console)");
  const why = cleanReason(reason);
  const result = withLock(p, () => {
    const q = state(stateDir, now).find((x) => x.ref === ref);
    if (!q) throw new DirectorError(`unknown question ${ref}`, 4);
    if (q.status === "withdrawn") return { question: q, already: true };
    if (q.status === "answered") throw new DirectorError(`${ref} is already answered, so it is settled and cannot be withdrawn`);
    const w = { ref, ts: now.toISOString(), by: String(by ?? "cli").slice(0, 64), ...(why ? { reason: why } : {}), confirm };
    appendLine(p.withdrawals, w);
    return { question: q, withdrawal: w, already: false };
  });
  writeSnapshot(stateDir, now);
  return result;
}

// noticeLine P REF OUTCOME: record that the Telegram notice step for a withdrawn REF is done ("queued",
// "unsent", "duplicate" or "off" when the channel is off). Call under the lock.
export function noticeLine(p, ref, outcome, now = new Date()) {
  appendLine(p.withdrawals, { ref: validRef(ref), ts: now.toISOString(), notice: String(outcome).slice(0, 20) });
}

// noticeDone P REF: the notice step for REF is recorded. Call under the lock.
export function noticeDone(p, ref) {
  return readLines(p.withdrawals).some((w) => w.ref === ref && typeof w.notice === "string");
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

const CLAIM_RE = /^\.claimed-(\d+)-(.+)$/;

// claimable: reply files, plus claimed files left behind by an ingester that died.
function claimable(dir, now) {
  let names;
  try {
    names = readdirSync(dir).sort();
  } catch {
    return [];
  }
  const out = [];
  for (const name of names) {
    const m = CLAIM_RE.exec(name);
    if (m) {
      let old = false;
      try {
        old = now.getTime() - lstatSync(join(dir, name)).mtimeMs > CLAIM_STALE_MS;
      } catch {
        continue;
      }
      if (!pidAlive(Number(m[1])) || old) out.push({ name, original: m[2] });
    } else if (REPLY_NAME_RE.test(name)) {
      // Only names the concierge may write, and only settled files. Anything else is left in place.
      let settled = false;
      try {
        settled = now.getTime() - lstatSync(join(dir, name)).mtimeMs >= REPLY_SETTLE_MS;
      } catch {
        continue;
      }
      if (settled) out.push({ name, original: name });
    }
  }
  return out.slice(0, 100);
}

// ingest: move concierge reply files into answers.jsonl with source "telegram".
// Each file must be {"ref": "Q-n", "answer": "..."}. A claimed file is removed only after its
// answer is durably recorded (or it is found unusable), and leftovers are recovered next time.
// Returns counts and one outcome per reply so the harness can tell the Director what happened.
// onOutcome(outcome) runs for every reply BEFORE its file is removed, including a reply that was
// already recorded before a crash (outcome.duplicate), so a receipt is never lost. outcome.key is
// stable per reply file; the receiver must be idempotent on it. If onOutcome throws, the file is
// kept and the next ingest retries.
export function ingest(stateDir, now = new Date(), { onOutcome } = {}) {
  const p = paths(stateDir);
  const result = { accepted: 0, recorded: 0, dropped: 0, outcomes: [] };
  if (!existsSync(p.replies)) return result;
  for (const { name, original } of claimable(p.replies, now)) {
    const file = join(p.replies, name);
    let st;
    try {
      st = lstatSync(file);
    } catch {
      continue;
    }
    if (st.isDirectory()) continue;
    const claimed = join(p.replies, `.claimed-${process.pid}-${original}`);
    try {
      if (file !== claimed) renameSync(file, claimed); // atomic: two ingesters never both claim it
    } catch {
      continue;
    }
    let parsed = null;
    let raw = null;
    try {
      if (st.isFile()) raw = readReplyFile(claimed);
      if (raw !== null) parsed = JSON.parse(raw);
    } catch {
      parsed = null;
    }
    const replyId = createHash("sha256").update(`${original}\n${raw ?? `unreadable:${st.size}:${st.mtimeMs}`}`).digest("hex").slice(0, 32);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      const bad = { ok: false, reason: "the reply file could not be read", key: replyId };
      if (onOutcome) onOutcome(bad);
      result.dropped += 1;
      result.outcomes.push(bad);
      rmSync(claimed, { force: true });
      continue;
    }
    let outcome;
    try {
      const r = record(stateDir, { ref: parsed.ref, answer: parsed.answer, source: "telegram", by: "director-telegram", replyId }, now);
      result.recorded += 1;
      if (!r.reason) result.accepted += 1;
      outcome = { ok: !r.reason, ref: r.answer.ref, project: r.question?.project, answer: r.answer.answer, reason: r.reason, duplicate: Boolean(r.duplicate), key: replyId };
    } catch (e) {
      // Operational failures (lock timeout, I/O) keep the claimed file; the next ingest recovers it.
      if (!(e instanceof DirectorError) || e.code === 1) throw e;
      result.dropped += 1;
      const ref = typeof parsed.ref === "string" && REF_RE.test(parsed.ref) ? parsed.ref : undefined;
      const project = ref ? state(stateDir, now).find((q) => q.ref === ref)?.project : undefined;
      outcome = { ok: false, ref, project, reason: /secret/.test(e.message) ? "it looks like it contains a secret" : e.message, key: replyId };
    }
    if (onOutcome) onOutcome(outcome);
    rmSync(claimed, { force: true });
    if (!outcome.duplicate) result.outcomes.push(outcome);
  }
  writeSnapshot(stateDir, now);
  return result;
}

// writeSnapshot: the concierge reads this file; it lists open questions and how each may be answered.
// State is read and the file replaced under the state lock, so the snapshot always reflects the
// newest state: a slower writer can never publish an older view over a newer one.
export function writeSnapshot(stateDir, now = new Date()) {
  const p = paths(stateDir);
  if (!existsSync(p.concierge)) return;
  withLock(p, () => snapshotLocked(stateDir, p, now));
}

function snapshotLocked(stateDir, p, now) {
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
      answerIn: q.tier === "dashboard" ? "terminal only: approved at the Studio machine's terminal; do not record a Telegram answer" : "telegram",
    }));
  writeAtomic(p.snapshot, `${JSON.stringify({ generatedAt: now.toISOString(), open }, null, 2)}\n`);
}
