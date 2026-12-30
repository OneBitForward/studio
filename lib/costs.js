// Costs: the real money the studio and its products cost (hosting, domains, databases, services, tools), everything
// except the Claude subscription. A ledger the Director keeps, not accounting: no invoices, no reconciliation, no
// provider or bank calls, no network at all. Node built-ins only (and lib/spend.js for the money rules).
//
// Layout under STUDIO_STATE_DIR (dirs 700, files 600):
//   costs/ledger.jsonl  append-only, one line per change: every line is a whole snapshot of one entry (v, id C-n,
//                       rev). The highest rev of an id is the entry now; the lower ones are its history. An edit or
//                       an end is a new line, never a rewrite.
//   costs/ids/C-n       one file per allocated id, created exclusively, so an id never repeats
//   costs/.lock         the lock directory (director.js withLock)
//
// Where entries come from: the Director adds, edits and ends them (studio costs add|edit|end in their own terminal, or
// the Console), and an approved spend question becomes one by itself: syncApprovals writes exactly one entry for each
// spend question with an amount (studio ask --action spend --amount ...) whose accepted answer is Approve. An entry
// that says it came from an approval counts only while the question store still shows that approval for the same
// cost, so a line added any other way never shows as approved. Agents may read (studio costs list | show); a Product Lead
// session reads its own product's costs only.
// Malformed lines are skipped, never fatal: the Console and doctor keep working whatever the file holds.
import { closeSync, constants, lstatSync, openSync, readdirSync, readFileSync, statSync, chmodSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { appendLine, DirectorError, ensureDir, readLines, secretKind, state as questionState, withLock } from "./director.js";
import { agentMarkers, agentRefusal } from "./agent-markers.js";
import { NAME_RE } from "./product-check.js";
import { clean } from "./text.js";
import {
  APPROVE, CADENCES, CATEGORIES, CURRENCIES, DEFAULT_CURRENCY, SHARED, STATUSES, SpendError, TEXT_LIMITS,
  checkSpendShape, cleanCostText, endedBy, formatMoney, idNumber, readSpend, renewals, sameSpend, startedBy, totals, validDay,
  validMinor, validProductId,
} from "./spend.js";
import { knownProducts, productLeadProduct } from "./products-known.js";

export const COST_VERSION = 1;
export const ID_RE = /^C-[1-9][0-9]{0,8}$/;
export const QREF_RE = /^Q-[1-9][0-9]{0,8}$/;
// Who wrote a line. approval: the harness, for an approved spend question (syncApprovals only).
export const SOURCES = Object.freeze(["director-terminal", "console", "console-remote", "approval"]);
export const DIRECTOR_SOURCES = Object.freeze(["director-terminal", "console", "console-remote"]);
export const LIMITS = Object.freeze({ storeBytes: 4 * 1024 * 1024, revisions: 200 });
// The Console's upcoming renewals and the doctor warning look this far ahead (days).
export const RENEWAL_DAYS = 60;
export const WARN_DAYS = 14;

export class CostError extends Error {
  constructor(message, code = 2) {
    super(message);
    this.code = code;
  }
}

/** localDay(date) -> "YYYY-MM-DD" in this machine's time zone (what "today" means to the Director). */
export const localDay = (d = new Date()) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;

// ---------- text rules: lib/spend.js cleanCostText, the same for spend questions and entries ----------

/** cleanField(value, { field, max, required }) -> one line of plain text, or undefined when optional and empty. */
export function cleanField(value, opts) {
  try {
    return cleanCostText(value, { ...opts, secretKind });
  } catch (e) {
    if (e instanceof SpendError) throw new CostError(e.message);
    throw e;
  }
}

const dayField = (value, field, { required = false } = {}) => {
  if (value === undefined || value === null || value === "") {
    if (required) throw new CostError(`${field} is required (YYYY-MM-DD)`);
    return undefined;
  }
  if (!validDay(value)) throw new CostError(`${field} must be a day such as 2027-01-31`);
  return value;
};

export function validId(id) {
  if (typeof id !== "string" || !ID_RE.test(id)) throw new CostError("a cost id looks like C-12");
  return id;
}

/** checkProduct(name, known) -> name: "studio" for a shared cost, or one of the known products. */
export function checkProduct(name, known) {
  let p;
  try {
    p = validProductId(name);
  } catch (e) {
    throw new CostError(e.message);
  }
  if (p !== SHARED && !(Array.isArray(known) && known.includes(p))) throw new CostError(`unknown product ${p}; use ${SHARED} for a shared cost, or one of: ${known && known.length ? known.join(", ") : "(no products found)"}`);
  return p;
}

/**
 * checkEntry(input, { known, defaultCurrency, today }) -> the validated fields of an entry. Strings in, as the CLI
 * and the Console give them. Shared by add and edit, so both refuse the same things.
 */
export function checkEntry(input, { known = [], defaultCurrency = DEFAULT_CURRENCY, today = localDay() } = {}) {
  let shape;
  try {
    shape = checkSpendShape(input, { defaultCurrency });
  } catch (e) {
    if (e instanceof SpendError) throw new CostError(e.message);
    throw e;
  }
  const out = { product: checkProduct(input.product, known), category: shape.category, what: cleanField(input.what, { field: "what", max: TEXT_LIMITS.what }) };
  const provider = cleanField(input.provider, { field: "provider", max: TEXT_LIMITS.provider, required: false });
  if (provider) out.provider = provider;
  Object.assign(out, { amountMinor: shape.amountMinor, currency: shape.currency, cadence: shape.cadence });
  out.starts = dayField(input.starts, "starts") ?? today;
  const renews = dayField(input.renews, "renews");
  if (renews) {
    if (out.cadence === "one-off") throw new CostError("a one-off cost does not renew; leave out renews");
    if (renews < out.starts) throw new CostError("renews must not be before starts");
    out.renews = renews;
  }
  const ends = dayField(input.ends, "ends");
  if (ends) {
    if (ends < out.starts) throw new CostError("ends must not be before starts");
    out.ends = ends;
  }
  if (input.approval !== undefined && input.approval !== null && input.approval !== "") {
    if (typeof input.approval !== "string" || !QREF_RE.test(input.approval)) throw new CostError("approval must be a question ref such as Q-12");
    out.approval = input.approval;
  }
  const note = cleanField(input.note, { field: "note", max: TEXT_LIMITS.note, required: false });
  if (note) out.note = note;
  return out;
}

// ---------- files ----------

export function costPaths(stateDir) {
  if (typeof stateDir !== "string" || !stateDir.startsWith("/")) throw new CostError("STUDIO_STATE_DIR must be an absolute path", 1);
  const dir = join(stateDir, "costs");
  // director (the folder) and lock: the names director.js withLock expects.
  return { state: stateDir, dir, director: dir, file: join(dir, "ledger.jsonl"), ids: join(dir, "ids"), lock: join(dir, ".lock") };
}

function locked(p, fn, lockMs) {
  try {
    return withLock(p, fn, lockMs ? { timeoutMs: lockMs } : undefined);
  } catch (e) {
    if (e instanceof DirectorError) throw new CostError("the cost ledger is busy (another process holds its lock); try again in a moment", 1);
    throw e;
  }
}

function lastId(p) {
  ensureDir(p.ids);
  let n = 0;
  for (const name of readdirSync(p.ids)) if (ID_RE.test(name)) n = Math.max(n, idNumber(name));
  return n;
}
function allocateId(p) {
  for (let i = lastId(p) + 1; ; i++) {
    try {
      closeSync(openSync(join(p.ids, `C-${i}`), constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600));
      return `C-${i}`;
    } catch (e) {
      if (e.code !== "EEXIST") throw e;
    }
  }
}

const sizeOf = (file) => {
  try {
    return statSync(file).size;
  } catch {
    return 0;
  }
};

function append(p, row) {
  const size = Buffer.byteLength(`${JSON.stringify(row)}\n`);
  if (sizeOf(p.file) + size > LIMITS.storeBytes) throw new CostError(`the cost ledger is full (${LIMITS.storeBytes} bytes)`, 1);
  appendLine(p.file, row);
  const st = lstatSync(p.file);
  if (!st.isFile()) throw new CostError(`${p.file} is not a regular file`, 1);
  if ((st.mode & 0o777) !== 0o600) chmodSync(p.file, 0o600);
  return row;
}

// ---------- reading ----------

/**
 * shapeRow(o) -> a stored line as an entry snapshot, or null when it is not one. Every field is checked again (the
 * file is data: a hand-edited, torn or foreign line is skipped, never fatal and never shown as something it is not).
 */
export function shapeRow(o) {
  if (!o || typeof o !== "object" || Array.isArray(o) || o.v !== COST_VERSION) return null;
  if (typeof o.id !== "string" || !ID_RE.test(o.id) || !Number.isSafeInteger(o.rev) || o.rev < 1 || o.rev > LIMITS.revisions) return null;
  if (typeof o.ts !== "string" || !Number.isFinite(Date.parse(o.ts)) || !SOURCES.includes(o.source)) return null;
  if (!(o.product === SHARED || (typeof o.product === "string" && NAME_RE.test(o.product)))) return null;
  if (!CATEGORIES.includes(o.category) || !CADENCES.includes(o.cadence) || !CURRENCIES.includes(o.currency) || !validMinor(o.amountMinor)) return null;
  if (!STATUSES.includes(o.status) || !validDay(o.starts) || typeof o.what !== "string" || !o.what.trim()) return null;
  const out = { id: o.id, rev: o.rev, ts: o.ts, source: o.source, product: o.product, category: o.category, what: clean(o.what, TEXT_LIMITS.what).trim() };
  if (typeof o.provider === "string" && o.provider.trim()) out.provider = clean(o.provider, TEXT_LIMITS.provider).trim();
  Object.assign(out, { amountMinor: o.amountMinor, currency: o.currency, cadence: o.cadence, starts: o.starts, status: o.status });
  if (o.renews !== undefined) {
    if (!validDay(o.renews) || o.cadence === "one-off") return null;
    out.renews = o.renews;
  }
  if (o.ends !== undefined) {
    if (!validDay(o.ends)) return null;
    out.ends = o.ends;
  }
  if (o.approval !== undefined) {
    if (typeof o.approval !== "string" || !QREF_RE.test(o.approval)) return null;
    out.approval = o.approval;
  }
  // effective: reserved for a later version that dates a revision; accepted when it is a day, not used yet.
  if (o.effective !== undefined) {
    if (!validDay(o.effective)) return null;
    out.effective = o.effective;
  }
  if (o.source === "approval" && (o.rev !== 1 || !out.approval)) return null;
  if (typeof o.note === "string" && o.note.trim()) out.note = clean(o.note, TEXT_LIMITS.note).trim();
  return out;
}

// rawLines(file): the non-empty lines of the ledger ([] when it does not exist yet).
function rawLines(file) {
  try {
    return readFileSync(file, "utf8").split("\n").filter((l) => l.trim());
  } catch (e) {
    if (e.code === "ENOENT" || e.code === "ENOTDIR") return [];
    throw e;
  }
}

// approvedSpend(questions) -> Map(ref -> { spend, at }) of the spend questions whose accepted answer is Approve; at is
// when the answer was given (its timestamp), so the entry starts on the day the Director approved it.
function approvedSpend(questions) {
  const out = new Map();
  for (const q of Array.isArray(questions) ? questions : []) {
    if (!q || q.action !== "spend" || q.status !== "answered" || !q.answer || q.answer.answer !== APPROVE) continue;
    const s = readSpend(q.spend);
    const at = new Date(typeof q.answer.ts === "string" ? q.answer.ts : NaN);
    if (s && typeof q.ref === "string" && QREF_RE.test(q.ref)) out.set(q.ref, { spend: s, at: Number.isFinite(at.getTime()) ? at : null });
  }
  return out;
}

/**
 * readLedger(stateDir, { questions }) -> { entries, skipped }: every entry as it is now (its highest revision), newest
 * id first, each with `history` (every revision, oldest first) and `origin` (approval or director). An entry that came
 * from an approval is `unbacked` (and left out of every sum) unless `questions` (the question store's state) shows that
 * approval for the same cost. skipped: lines that are not entries.
 */
export function readLedger(stateDir, { questions } = {}) {
  const p = costPaths(stateDir);
  const byId = new Map();
  let skipped = 0;
  for (const line of rawLines(p.file)) {
    let r = null;
    try {
      r = shapeRow(JSON.parse(line));
    } catch {
      // not JSON: skipped like any other line that is not an entry
    }
    if (!r) {
      skipped++;
      continue;
    }
    if (!byId.has(r.id)) byId.set(r.id, new Map());
    const revs = byId.get(r.id);
    if (!revs.has(r.rev)) revs.set(r.rev, r); // a repeated revision: the first line wins
  }
  const approved = approvedSpend(questions);
  // One approval backs one entry: the lowest id whose first revision matches it; any other that claims it is unbacked.
  const backs = new Map();
  for (const [id, revs] of [...byId].sort((a, b) => idNumber(a[0]) - idNumber(b[0]))) {
    const first = revs.get(1);
    if (first && first.source === "approval" && !backs.has(first.approval) && sameSpend(approved.get(first.approval)?.spend, first)) backs.set(first.approval, id);
  }
  const entries = [];
  for (const [id, revs] of byId) {
    const history = [...revs.values()].sort((a, b) => a.rev - b.rev);
    const first = history[0];
    // Only the first revision may say it came from an approval; an entry whose history starts elsewhere is incomplete.
    if (first.rev !== 1) {
      skipped += history.length;
      continue;
    }
    const now = history[history.length - 1];
    const origin = first.source === "approval" ? "approval" : "director";
    const entry = { ...now, origin, history };
    if (origin === "approval" && backs.get(first.approval) !== id) entry.unbacked = true;
    // approvalConfirmed: the entry's question ref is shown as "approved in" only when the store backs it: the approval
    // that created this entry, or, for an entry added by hand, an accepted spend Approve for this very cost. Any other
    // ref is only a link ("linked").
    if (entry.approval) {
      const a = approved.get(entry.approval);
      entry.approvalConfirmed = origin === "approval" ? !entry.unbacked && entry.approval === first.approval : Boolean(a && sameSpend(a.spend, entry));
    }
    entries.push(entry);
  }
  entries.sort((a, b) => idNumber(b.id) - idNumber(a.id));
  return { entries, skipped };
}

/**
 * readQuestionStore(stateDir) -> { questions, ok }: the question store's state, or { questions: [], ok: false } when it
 * cannot be read. Then every approval entry reads as unbacked, so callers say the store could not be read (the page's
 * callout, the doctor line) rather than let that look like a forged entry.
 */
export function readQuestionStore(stateDir) {
  try {
    return { questions: questionState(stateDir), ok: true };
  } catch {
    return { questions: [], ok: false };
  }
}

/**
 * costView(entries, { product, category, today }) -> what the page and `studio costs list` show: the counted entries
 * (backed ones, filtered), the sums per currency, the upcoming renewals and the per-product counts (unfiltered by
 * product, so the product cards stay).
 */
export function costView(entries, { product = "", category = "", today = localDay(), days = RENEWAL_DAYS } = {}) {
  const counted = entries.filter((e) => !e.unbacked);
  const byCategory = counted.filter((e) => !category || e.category === category);
  const shown = byCategory.filter((e) => !product || e.product === product);
  const products = new Map();
  for (const e of byCategory) products.set(e.product, (products.get(e.product) ?? 0) + 1);
  return {
    today,
    entries: entries.filter((e) => (!category || e.category === category) && (!product || e.product === product)),
    totals: totals(shown, today),
    renewals: renewals(shown, today, days),
    products: [...products.entries()].sort((a, b) => (a[0] === SHARED ? -1 : b[0] === SHARED ? 1 : a[0] < b[0] ? -1 : 1)).map(([name, count]) => ({ name, count })),
  };
}

// ---------- writing ----------

const directorOnly = (source) => {
  if (!DIRECTOR_SOURCES.includes(source)) throw new CostError("only the Director adds, edits or ends a cost (studio costs in their own terminal, or the Console)");
};

const snapshot = (fields, { id, rev, source, status, now }) => {
  const row = { v: COST_VERSION, id, rev, ts: now.toISOString(), source };
  for (const k of ["product", "category", "what", "provider", "amountMinor", "currency", "cadence", "starts", "renews", "ends", "approval", "note"]) if (fields[k] !== undefined) row[k] = fields[k];
  row.status = status;
  return row;
};

/** addCost(stateDir, input, { source, known, defaultCurrency, now, today }) -> the new entry's line (rev 1). */
export function addCost(stateDir, input, { source, known = [], defaultCurrency, now = new Date(), today = localDay(now), lockMs } = {}) {
  const p = costPaths(stateDir);
  directorOnly(source);
  const fields = checkEntry(input, { known, defaultCurrency, today });
  ensureDir(p.state);
  ensureDir(p.dir);
  return locked(p, () => append(p, snapshot(fields, { id: allocateId(p), rev: 1, source, status: "active", now })), lockMs);
}

function current(p, id) {
  const { entries } = readLedger(p.state);
  const e = entries.find((x) => x.id === id);
  if (!e) throw new CostError(`there is no cost ${id}`, 4);
  if (e.rev >= LIMITS.revisions) throw new CostError(`${id} has ${LIMITS.revisions} revisions; add a new entry instead`, 1);
  return e;
}

// asInput(entry): an entry's fields as the strings checkEntry takes, so an edit changes only what it names.
const asInput = (e) => ({ product: e.product, category: e.category, what: e.what, provider: e.provider, amount: `${Math.floor(e.amountMinor / 100)}.${String(e.amountMinor % 100).padStart(2, "0")}`, currency: e.currency, cadence: e.cadence, starts: e.starts, renews: e.renews, ends: e.ends, approval: e.approval, note: e.note });

/**
 * editCost(stateDir, id, changes, opts) -> the new revision: the entry as it is with `changes` applied (a field given as
 * "" is cleared, where it is optional), validated whole, appended as the next revision. Its status stays.
 */
export function editCost(stateDir, id, changes, { source, known = [], defaultCurrency, now = new Date(), today = localDay(now), lockMs } = {}) {
  const p = costPaths(stateDir);
  validId(id);
  directorOnly(source);
  return locked(p, () => {
    const e = current(p, id);
    // The question that created an approval entry is its record of the Director's Approve: it never changes.
    if (e.origin === "approval" && changes.approval !== undefined && changes.approval !== e.approval) {
      throw new CostError(`${id} came from the approval of ${e.approval}; that reference cannot be changed or cleared`);
    }
    const merged = { ...asInput(e) };
    for (const [k, v] of Object.entries(changes)) if (v !== undefined) merged[k] = v;
    // The product an entry already has stays valid even when it is no longer listed.
    const fields = checkEntry(merged, { known: [...known, e.product], defaultCurrency, today });
    return append(p, snapshot(fields, { id, rev: e.rev + 1, source, status: e.status, now }));
  }, lockMs);
}

/** endCost(stateDir, id, { on, note, source, now }) -> the new revision with status ended and ends = on (default today). */
export function endCost(stateDir, id, { on, note, source, now = new Date(), today = localDay(now), lockMs } = {}) {
  const p = costPaths(stateDir);
  validId(id);
  directorOnly(source);
  const day = dayField(on, "ends") ?? today;
  const why = cleanField(note, { field: "note", max: TEXT_LIMITS.note, required: false });
  return locked(p, () => {
    const e = current(p, id);
    if (e.status === "ended") throw new CostError(`${id} has already ended`);
    if (day < e.starts) throw new CostError("the end day must not be before the cost starts");
    const fields = { ...e, ends: day, ...(why ? { note: why } : {}) };
    return append(p, snapshot(fields, { id, rev: e.rev + 1, source, status: "ended", now }));
  }, lockMs);
}

/**
 * syncApprovals(stateDir, { questions, now }) -> the entries written: one for each approved spend question that has no
 * entry yet, under the ledger's lock, so an approval becomes exactly one entry however often this runs or how many
 * processes run it. The questions come from the question store itself, never from the caller: a first read decides
 * whether there is anything to do, and the store is read again under the ledger's lock before anything is written.
 * An entry starts on the local day of the Director's answer, not the day this runs.
 */
export function syncApprovals(stateDir, { now = new Date(), lockMs } = {}) {
  const p = costPaths(stateDir);
  const approvedNow = () => {
    try {
      return approvedSpend(questionState(stateDir, now));
    } catch {
      return new Map();
    }
  };
  if (!approvedNow().size) return [];
  ensureDir(p.state);
  ensureDir(p.dir);
  return locked(p, () => {
    const approved = approvedNow();
    // Already written: an approval line for the ref that matches what was approved. A line that claims the ref with
    // other values (written some other way) does not count, so it never stops the real entry; it reads as unbacked.
    const have = new Set();
    for (const line of readLines(p.file)) {
      const r = shapeRow(line);
      if (r && r.source === "approval" && approved.has(r.approval) && sameSpend(approved.get(r.approval).spend, r)) have.add(r.approval);
    }
    const written = [];
    for (const [ref, { spend, at }] of approved) {
      if (have.has(ref)) continue;
      const fields = { ...spend, starts: localDay(at ?? now), approval: ref };
      written.push(append(p, snapshot(fields, { id: allocateId(p), rev: 1, source: "approval", status: "active", now })));
      have.add(ref);
    }
    return written;
  }, lockMs);
}

// ---------- doctor: renewals soon ----------

/** doctorLine(stateDir, { today }) -> "status\ttitle\tdetail\tfix": warn when a recurring cost renews within WARN_DAYS. */
export function doctorLine(stateDir, { today = localDay() } = {}) {
  let entries;
  const store = readQuestionStore(stateDir);
  try {
    ({ entries } = readLedger(stateDir, { questions: store.questions }));
  } catch {
    return ["info", "costs not checked: the cost ledger could not be read", "", ""].join("\t");
  }
  if (!store.ok && entries.some((e) => e.origin === "approval")) {
    return ["info", "costs not fully checked: the question store could not be read", "costs that came from an approval cannot be confirmed, so they are left out until it can be read", "bin/studio questions"].join("\t");
  }
  const soon = renewals(entries.filter((e) => !e.unbacked), today, WARN_DAYS);
  if (!soon.length) {
    const active = entries.filter((e) => !e.unbacked && e.status === "active").length;
    return ["info", active ? `no recurring cost renews in the next ${WARN_DAYS} days` : "no costs recorded", `${active} active`, ""].join("\t");
  }
  const list = soon.map((r) => `${r.entry.id} ${clean(r.entry.what, 40)} ${r.overdue ? "was due" : "on"} ${r.day} (${formatMoney(r.entry.amountMinor, r.entry.currency)})`).join("; ");
  const n = soon.length;
  return ["warn", `${n} recurring cost${n === 1 ? "" : "s"} renew${n === 1 ? "s" : ""} within ${WARN_DAYS} days or ${n === 1 ? "is" : "are"} past due`, list, "bin/studio costs list"].join("\t");
}

// ---------- CLI: studio costs list | show | add | edit | end ----------

export const USAGE = `usage: studio costs list [--product P] [--category C] [--json]
       studio costs show C-n [--json]
       studio costs add --product P --category C --what TEXT --amount N --cadence one-off|monthly|yearly
                        [--currency ${CURRENCIES.join("|")}] [--provider TEXT] [--starts DAY] [--renews DAY] [--ends DAY]
                        [--approval Q-n] [--note TEXT]                      (the Director only)
       studio costs edit C-n [any of the add options; "" clears an optional one]   (the Director only)
       studio costs end C-n [--on DAY] [--note TEXT]                         (the Director only)
  P: a product, or ${SHARED} for a shared cost (1Password, GitHub, a domain of the studio itself)
  C: ${CATEGORIES.join(" | ")}
  N: the amount, such as 12 or 12.50 (dot for decimals); DAY: YYYY-MM-DD. --currency defaults to STUDIO_CURRENCY.
  Agents never add costs: they ask with studio ask --action spend --amount N --cadence K --category C --what TEXT,
  and the Director's Approve records the cost. Everything except the Claude subscription belongs here.`;

function parse(args, spec) {
  const out = { _: [] };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a.startsWith("--")) {
      const kind = spec[a];
      if (!kind) throw new CostError(`unknown option ${clean(a, 40)}\n${USAGE}`);
      const key = a.slice(2);
      if (key in out) throw new CostError(`${a} given twice`);
      if (kind === "bool") {
        out[key] = true;
        continue;
      }
      if (i + 1 >= args.length) throw new CostError(`${a} needs a value`);
      out[key] = args[++i];
    } else {
      out._.push(a);
    }
  }
  return out;
}

const ENTRY_FLAGS = Object.fromEntries(["--product", "--category", "--what", "--amount", "--currency", "--cadence", "--provider", "--starts", "--renews", "--ends", "--approval", "--note"].map((f) => [f, "value"]));
const fieldsOf = (o) => Object.fromEntries(Object.keys(ENTRY_FLAGS).map((f) => f.slice(2)).filter((k) => k in o).map((k) => [k, o[k]]));

const money = (e) => formatMoney(e.amountMinor, e.currency);
const cadenceText = (e) => (e.cadence === "monthly" ? "a month" : e.cadence === "yearly" ? "a year" : "once");
// statusWord(e, today): active, ended, "starts DAY" (not counted yet) or "ended DAY" (its last day has passed).
export const statusWord = (e, today) => (e.status !== "active" ? "ended" : !startedBy(e, today) ? `starts ${e.starts}` : endedBy(e, today) ? `ended ${e.ends}` : "active");
const refText = (e) => (e.approval ? `${e.approvalConfirmed ? "approved" : "linked"} ${e.approval}` : "-");
const line = (e, today) => [e.id, statusWord(e, today) + (e.unbacked ? " (unbacked)" : ""), e.product, e.category, `${money(e)} ${cadenceText(e)}`, e.renews ?? "-", refText(e), clean(e.what, TEXT_LIMITS.what)].join("\t");

// publicEntry: what --json prints of an entry (the same fields as stored, plus origin and unbacked).
const publicEntry = ({ history, ...e }) => ({ ...e, revisions: history.length });

function refuseAgents(ctx, what) {
  const markers = agentMarkers(ctx.env);
  if (markers.length) throw new CostError(agentRefusal(what, markers));
}

// productLeadScope(ctx, product): in a Product Lead session (agent markers, working in a product's kickoff worktree) the product
// is that session's own, filled in when left out; another --product is refused. Elsewhere: the product as given.
async function productLeadScope(ctx, product) {
  if (!agentMarkers(ctx.env).length) return product;
  const own = await ctx.productLeadProduct(ctx.stateDir, ctx.cwd);
  if (!own) return product;
  if (product !== undefined && product !== own) throw new CostError(`this Product Lead session works on ${own}; it reads the costs of ${own} only (leave out --product)`);
  return own;
}

async function cmdList(args, ctx) {
  const o = parse(args, { "--product": "value", "--category": "value", "--json": "bool" });
  if (o._.length) throw new CostError(USAGE);
  if (o.product !== undefined && o.product !== SHARED && !NAME_RE.test(o.product)) throw new CostError("--product must be a product name or studio");
  if (o.category !== undefined && !CATEGORIES.includes(o.category)) throw new CostError(`--category must be one of: ${CATEGORIES.join(", ")}`);
  o.product = await productLeadScope(ctx, o.product);
  syncQuietly(ctx);
  const store = readQuestionStore(ctx.stateDir);
  if (!store.ok) ctx.err("note: the question store could not be read, so costs that came from an approval are not counted\n");
  const { entries } = readLedger(ctx.stateDir, { questions: store.questions });
  const view = costView(entries, { product: o.product, category: o.category, today: ctx.today() });
  if (o.json) {
    ctx.out(`${JSON.stringify({ today: view.today, totals: view.totals, renewals: view.renewals.map((r) => ({ id: r.entry.id, day: r.day, overdue: r.overdue })), entries: view.entries.map(publicEntry) })}\n`);
    return 0;
  }
  for (const t of view.totals) ctx.out(`${t.currency}\tmonthly ${formatMoney(t.monthlyMinor, t.currency)}${t.monthlyExact ? "" : " (rounded)"}\tyearly ${formatMoney(t.yearlyMinor, t.currency)}\tone-off this year ${formatMoney(t.oneOffMinor, t.currency)}\n`);
  for (const e of view.entries) ctx.out(`${line(e, view.today)}\n`);
  return 0;
}

async function cmdShow(args, ctx) {
  const o = parse(args, { "--json": "bool" });
  if (o._.length !== 1) throw new CostError(USAGE);
  const id = validId(o._[0]);
  const e = readLedger(ctx.stateDir, { questions: readQuestionStore(ctx.stateDir).questions }).entries.find((x) => x.id === id);
  if (!e) throw new CostError(`there is no cost ${id}`, 4);
  const scope = await productLeadScope(ctx, undefined);
  if (scope !== undefined && e.product !== scope) throw new CostError(`this Product Lead session works on ${scope}; it reads the costs of ${scope} only`);
  if (o.json) {
    ctx.out(`${JSON.stringify({ ...publicEntry(e), history: e.history })}\n`);
    return 0;
  }
  ctx.out(`${line(e, ctx.today())}\n`);
  for (const r of e.history) ctx.out(`  rev ${r.rev}\t${r.ts.slice(0, 10)}\t${r.source}\t${r.status}\t${money(r)} ${cadenceText(r)}${r.ends ? `\tends ${r.ends}` : ""}${r.note ? `\t${clean(r.note, TEXT_LIMITS.note)}` : ""}\n`);
  return 0;
}

async function cmdAdd(args, ctx) {
  refuseAgents(ctx, "Adding a cost");
  const o = parse(args, ENTRY_FLAGS);
  if (o._.length) throw new CostError(USAGE);
  const fields = fieldsOf(o);
  const known = fields.product && fields.product !== SHARED ? await ctx.knownProducts(ctx.env, ctx.stateDir) : [];
  const row = addCost(ctx.stateDir, fields, { source: "director-terminal", known, defaultCurrency: ctx.env.STUDIO_CURRENCY, now: ctx.now(), today: ctx.today(), lockMs: ctx.lockMs });
  ctx.out(`${row.id}\n`);
  return 0;
}

async function cmdEdit(args, ctx) {
  refuseAgents(ctx, "Editing a cost");
  const o = parse(args, ENTRY_FLAGS);
  if (o._.length !== 1) throw new CostError(USAGE);
  const id = validId(o._[0]);
  const changes = fieldsOf(o);
  if (!Object.keys(changes).length) throw new CostError("name at least one field to change, such as --amount 15");
  const known = changes.product && changes.product !== SHARED ? await ctx.knownProducts(ctx.env, ctx.stateDir) : [];
  const row = editCost(ctx.stateDir, id, changes, { source: "director-terminal", known, defaultCurrency: ctx.env.STUDIO_CURRENCY, now: ctx.now(), today: ctx.today(), lockMs: ctx.lockMs });
  ctx.out(`${row.id} revision ${row.rev}\n`);
  return 0;
}

async function cmdEnd(args, ctx) {
  refuseAgents(ctx, "Ending a cost");
  const o = parse(args, { "--on": "value", "--note": "value" });
  if (o._.length !== 1) throw new CostError(USAGE);
  const row = endCost(ctx.stateDir, validId(o._[0]), { on: o.on, note: o.note, source: "director-terminal", now: ctx.now(), today: ctx.today(), lockMs: ctx.lockMs });
  ctx.out(`${row.id} ended on ${row.ends}\n`);
  return 0;
}

async function cmdDoctorLine(args, ctx) {
  if (args.length) throw new CostError("usage: doctor-line");
  ctx.out(`${doctorLine(ctx.stateDir, { today: ctx.today() })}\n`);
  return 0;
}

// syncQuietly: record approved spend questions before a read (a failure to write never stops the read: the entry is
// written by the next run, and an approval nobody recorded yet only shows up a little later).
function syncQuietly(ctx) {
  try {
    syncApprovals(ctx.stateDir, { now: ctx.now(), lockMs: ctx.lockMs });
  } catch {
    // read-only state folder (a sandbox), a busy lock: the read goes on
  }
}

const COMMANDS = { list: cmdList, show: cmdShow, add: cmdAdd, edit: cmdEdit, end: cmdEnd, "doctor-line": cmdDoctorLine };

export async function main(argv, opts = {}) {
  const env = opts.env ?? process.env;
  const ctx = {
    env,
    stateDir: env.STUDIO_STATE_DIR,
    out: opts.stdout ?? ((s) => process.stdout.write(s)),
    now: opts.now ?? (() => new Date()),
    today: opts.today ?? (() => localDay(ctx.now())),
    knownProducts: opts.knownProducts ?? knownProducts,
    productLeadProduct: opts.productLeadProduct ?? productLeadProduct,
    cwd: opts.cwd ?? process.cwd(),
    lockMs: opts.lockMs,
  };
  const err = opts.stderr ?? ((s) => process.stderr.write(s));
  ctx.err = err;
  const [cmd, ...args] = argv;
  try {
    if (cmd === undefined || cmd === "help" || cmd === "--help" || cmd === "-h") {
      ctx.out(`${USAGE}\n`);
      return cmd === undefined ? 2 : 0;
    }
    if (!Object.hasOwn(COMMANDS, cmd)) throw new CostError(`unknown command ${clean(cmd, 40)}\n${USAGE}`);
    costPaths(ctx.stateDir);
    return await COMMANDS[cmd](args, ctx);
  } catch (e) {
    if (e instanceof CostError) {
      err(`${e.message}\n`);
      return e.code;
    }
    err(`error: ${e?.code ?? e?.name ?? "unexpected failure"}\n`);
    return 1;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}

