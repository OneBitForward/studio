// Spend: the fixed lists, the money rules and the sums the cost ledger (lib/costs.js) and spend questions
// (lib/director.js `ask --action spend --amount ...`) share. Pure: no files, no imports from the stores, so both can
// use it without importing each other. Money is always integer minor units (cents); amounts in different
// currencies are never added together or converted.
import { NAME_RE } from "./product-check.js";
import { clean } from "./text.js";

export const CATEGORIES = Object.freeze(["hosting", "domain", "database", "storage", "email", "payments", "monitoring", "auth", "ai-api", "tools", "other"]);
export const CATEGORY_LABELS = Object.freeze({ hosting: "Hosting", domain: "Domain", database: "Database", storage: "Storage", email: "Email", payments: "Payments", monitoring: "Monitoring", auth: "Sign-in and auth", "ai-api": "AI API", tools: "Tools", other: "Other" });
export const CADENCES = Object.freeze(["one-off", "monthly", "yearly"]);
export const CADENCE_LABELS = Object.freeze({ "one-off": "One-off", monthly: "Monthly", yearly: "Yearly" });
// The currencies a cost may be in: each has two decimals (minor units are cents). Adding one with another number
// of decimals needs the amount rules below changed too.
export const CURRENCIES = Object.freeze(["EUR", "USD", "GBP", "RON", "CHF"]);
export const DEFAULT_CURRENCY = "EUR";
export const STATUSES = Object.freeze(["active", "ended"]);
// "studio": a shared cost not tied to one product (1Password, GitHub, a domain for the studio itself).
export const SHARED = "studio";
// The largest amount of one entry: 1,000,000.00 in its currency.
export const MAX_MINOR = 100_000_000;
export const TEXT_LIMITS = Object.freeze({ what: 100, provider: 60, note: 200 });
export const APPROVE = "Approve";
export const DECLINE = "Decline";
export const SPEND_OPTIONS = Object.freeze([APPROVE, DECLINE]);
const DAY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

export class SpendError extends Error {}

/** parseAmount(text) -> integer minor units. "12", "12.5" and "12.50" are 1250; positive, at most two decimals, capped. */
export function parseAmount(value) {
  const s = typeof value === "string" ? value.trim() : typeof value === "number" && Number.isFinite(value) ? String(value) : "";
  if (s.includes(",")) throw new SpendError("amount: use a dot for decimals and no thousands separator, such as 1200.50");
  const m = /^(\d{1,7})(?:\.(\d{1,2}))?$/.exec(s);
  if (!m) throw new SpendError("amount must be a positive number with at most two decimals, such as 12 or 12.50");
  const minor = Number(m[1]) * 100 + Number((m[2] ?? "").padEnd(2, "0"));
  if (minor <= 0) throw new SpendError("amount must be more than 0");
  if (minor > MAX_MINOR) throw new SpendError(`amount must be at most ${formatMoney(MAX_MINOR, "EUR").replace("€", "")}`);
  return minor;
}

/** validMinor(n): a stored amount is a whole number of minor units within the limits. */
export const validMinor = (n) => Number.isSafeInteger(n) && n > 0 && n <= MAX_MINOR;

const SYMBOL = { EUR: "€", USD: "$", GBP: "£" };
/** formatMoney(minor, currency) -> "€12.00", "$1,200.50", "RON 7.00". Exact: built from the integer, never a float. */
export function formatMoney(minor, currency) {
  const n = Number.isSafeInteger(minor) ? minor : 0;
  const sign = n < 0 ? "-" : "";
  const abs = Math.abs(n);
  const major = String(Math.floor(abs / 100)).replace(/\B(?=(\d{3})+(?!\d))/g, ",");
  const text = `${major}.${String(abs % 100).padStart(2, "0")}`;
  const cur = CURRENCIES.includes(currency) ? currency : "?";
  return Object.hasOwn(SYMBOL, cur) ? `${sign}${SYMBOL[cur]}${text}` : `${sign}${cur} ${text}`;
}

/** validDay(s) -> true for a real calendar day YYYY-MM-DD (no 2026-02-30). */
export function validDay(s) {
  const m = typeof s === "string" ? DAY_RE.exec(s) : null;
  if (!m) return false;
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  return d.getUTCFullYear() === Number(m[1]) && d.getUTCMonth() === Number(m[2]) - 1 && d.getUTCDate() === Number(m[3]) && Number(m[1]) >= 2000 && Number(m[1]) <= 2100;
}

export const dayOf = (date) => date.toISOString().slice(0, 10);
/** addDays("2026-12-30", 2) -> "2027-01-01". */
export function addDays(day, n) {
  const d = new Date(`${day}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return dayOf(d);
}

const oneOf = (value, list, field) => {
  if (typeof value !== "string" || !list.includes(value)) throw new SpendError(`${field} must be one of: ${list.join(", ")}`);
  return value;
};

/** validProductId(name): a product name of the strict form, or "studio" for a shared cost. */
export function validProductId(name) {
  if (name === SHARED || (typeof name === "string" && NAME_RE.test(name))) return name;
  throw new SpendError(`product must be a product name (lowercase letters, digits and hyphens) or ${SHARED} for a shared cost`);
}

/**
 * checkSpendShape(input, { defaultCurrency }) -> { amountMinor, currency, cadence, category }: the structural fields
 * of a cost, shared by spend questions and ledger entries. Text fields are cleaned by each store with its own rules.
 */
export function checkSpendShape(input, { defaultCurrency = DEFAULT_CURRENCY } = {}) {
  const currency = input.currency === undefined || input.currency === "" ? (CURRENCIES.includes(defaultCurrency) ? defaultCurrency : DEFAULT_CURRENCY) : String(input.currency).toUpperCase();
  return {
    amountMinor: parseAmount(input.amount),
    currency: oneOf(currency, CURRENCIES, "currency"),
    cadence: oneOf(input.cadence, CADENCES, "cadence"),
    category: oneOf(input.category, CATEGORIES, "category"),
  };
}

// ---------- text of a cost (what, provider, note) ----------

const CONTROL = /[\u0000-\u001f\u007f-\u009f\u2028\u2029]/gu;
const INVISIBLE = /[\p{Cf}\p{Default_Ignorable_Code_Point}]/gu;
const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/;

/**
 * cardNumber(text) -> true when the text holds what looks like a payment card number: 13 to 19 digits, written
 * together or in groups of at least three digits split by one kind of separator (a space or a dash, as cards are
 * printed: 4111 1111 1111 1111, 3782-822463-10005), that pass the Luhn check. Dates (2026-12-30), amounts (1200.50)
 * and short order numbers never match; a long reference number that happens to pass Luhn would (about one in ten), and
 * is refused like a card: leave it out of a cost.
 */
export function cardNumber(text) {
  for (const m of String(text ?? "").matchAll(/\d+(?:([ -])\d+(?:\1\d+)*)?/g)) {
    const groups = m[0].split(/[ -]/);
    for (let i = 0; i < groups.length; i++) {
      let digits = "";
      for (let j = i; j < groups.length; j++) {
        if (groups.length > 1 && groups[j].length < 3) break;
        digits += groups[j];
        if (digits.length > 19) break;
        if (digits.length >= 13 && luhn(digits)) return true;
      }
    }
  }
  return false;
}

function luhn(digits) {
  let sum = 0;
  for (let i = 0; i < digits.length; i++) {
    let d = digits.charCodeAt(digits.length - 1 - i) - 48;
    if (i % 2 === 1) {
      d *= 2;
      if (d > 9) d -= 9;
    }
    sum += d;
  }
  return sum % 10 === 0;
}

/**
 * cleanCostText(value, { field, max, required, secretKind }) -> one line of plain text, or undefined when optional and
 * empty; throws SpendError otherwise. The one rule for a cost's words, wherever they are typed: a spend question's
 * --what and --provider (lib/director.js, at ask time) and a ledger entry's what, provider and note (lib/costs.js).
 * NFKC; control and invisible characters dropped; no secrets (secretKind, passed in by the caller so this module stays
 * free of the stores), no payment card numbers (cardNumber), no email addresses, no code or markup.
 */
export function cleanCostText(value, { field, max, required = true, secretKind }) {
  if (value === undefined || value === null || value === "") {
    if (required) throw new SpendError(`${field} is required`);
    return undefined;
  }
  if (typeof value !== "string") throw new SpendError(`${field} must be text`);
  const s = value.normalize("NFKC").replace(INVISIBLE, "").replace(CONTROL, " ").replace(/\s+/gu, " ").trim();
  if (!s) {
    if (required) throw new SpendError(`${field} must not be empty`);
    return undefined;
  }
  if (s.length > max) throw new SpendError(`${field} is too long (${s.length} > ${max} characters)`);
  const secret = typeof secretKind === "function" ? secretKind(s) : null;
  if (secret) throw new SpendError(`${field} looks like it contains a secret (${secret}); never put keys or passwords in a cost`);
  if (EMAIL_RE.test(s)) throw new SpendError(`${field} contains an email address; leave it out`);
  if (cardNumber(s)) throw new SpendError(`${field} looks like it contains a payment card number; never put card details in a cost`);
  if (s.includes("```") || /[<>]/.test(s)) throw new SpendError(`${field} must be plain words (no code or markup)`);
  return s;
}

/** yearlyMinor(entry) -> what one recurring entry costs a year (monthly x 12, yearly x 1), 0 for one-off. */
export const yearlyMinor = (e) => (e.cadence === "monthly" ? e.amountMinor * 12 : e.cadence === "yearly" ? e.amountMinor : 0);

/** describeSpend(s) -> "€12.00 a month, hosting, Provider X, for tally — about €144.00 a year" (plain text). */
export function describeSpend(s) {
  if (!s || !validMinor(s.amountMinor) || !CURRENCIES.includes(s.currency) || !CADENCES.includes(s.cadence)) return "no amount given";
  const amount = formatMoney(s.amountMinor, s.currency);
  const when = s.cadence === "monthly" ? `${amount} a month` : s.cadence === "yearly" ? `${amount} a year` : `${amount} once`;
  const parts = [when];
  if (CATEGORIES.includes(s.category)) parts.push(CATEGORY_LABELS[s.category].toLowerCase());
  if (typeof s.provider === "string" && s.provider) parts.push(s.provider);
  parts.push(s.product === SHARED ? "shared by the studio" : `for ${s.product}`);
  const about = s.cadence === "monthly" ? ` — about ${formatMoney(s.amountMinor * 12, s.currency)} a year` : "";
  return `${parts.join(", ")}${about}`;
}

/** startedBy(entry, today): its start day is today or earlier (a cost that starts later is not counted yet). */
export const startedBy = (e, today) => typeof e.starts === "string" && e.starts <= today;
/** endedBy(entry, today): ended, or its last day is before today (even while still marked active). */
export const endedBy = (e, today) => e.status !== "active" || (typeof e.ends === "string" && e.ends < today);
/** runningOn(entry, today): an entry that has started, is active and whose last day is not before today. */
export const runningOn = (e, today) => startedBy(e, today) && !endedBy(e, today);

/**
 * totals(entries, today) -> [{ currency, monthlyMinor, yearlyMinor, oneOffMinor, monthlyExact }] per currency, in
 * CURRENCIES order, only the currencies that occur. Monthly run-rate: monthly entries plus yearly ones divided by 12,
 * rounded half up to a whole cent (monthlyExact false when the division was not exact). Yearly projection: monthly x 12
 * plus yearly. One-off this year: one-off entries whose start day is in today's calendar year and not after today,
 * whatever their status. A cost that starts after today counts in none of them.
 */
export function totals(entries, today) {
  const year = today.slice(0, 4);
  const by = new Map();
  const of = (c) => {
    if (!by.has(c)) by.set(c, { currency: c, twelfths: 0, oneOffMinor: 0, entries: 0 });
    return by.get(c);
  };
  for (const e of entries) {
    if (!CURRENCIES.includes(e.currency) || !validMinor(e.amountMinor)) continue;
    if (e.cadence === "one-off") {
      if (startedBy(e, today) && e.starts.slice(0, 4) === year) {
        of(e.currency).oneOffMinor += e.amountMinor;
        of(e.currency).entries++;
      }
    } else if (runningOn(e, today)) {
      // In twelfths of a minor unit a year, so a yearly cost divides exactly: monthly x 12, yearly x 1.
      of(e.currency).twelfths += yearlyMinor(e);
      of(e.currency).entries++;
    }
  }
  return CURRENCIES.filter((c) => by.has(c)).map((c) => {
    const t = by.get(c);
    // Half up: (twelfths + 6) / 12, floored, all in integers.
    return { currency: c, monthlyMinor: Math.floor((t.twelfths + 6) / 12), monthlyExact: t.twelfths % 12 === 0, yearlyMinor: t.twelfths, oneOffMinor: t.oneOffMinor, entries: t.entries };
  });
}

/**
 * renewals(entries, today, days) -> the active recurring entries with a renewal day on or before today + days, sorted
 * by that day (then id); each { entry, day, overdue } where overdue means the renewal day is before today (the entry
 * still says it renews then: it renewed, or it should be ended). An entry whose last day is before today never renews
 * (endedBy), whatever its status says; nor one that ends before its renewal day.
 */
export function renewals(entries, today, days) {
  const until = addDays(today, days);
  return entries
    .filter((e) => !endedBy(e, today) && e.cadence !== "one-off" && typeof e.renews === "string" && validDay(e.renews) && e.renews <= until && (!e.ends || e.ends >= e.renews))
    .map((e) => ({ entry: e, day: e.renews, overdue: e.renews < today }))
    .sort((a, b) => (a.day < b.day ? -1 : a.day > b.day ? 1 : idNumber(a.entry.id) - idNumber(b.entry.id)));
}

export const idNumber = (id) => Number(String(id).slice(2)) || 0;

/**
 * readSpend(o) -> the spend block of a stored question, or null when it is missing or malformed (a hand-edited
 * line never throws and never shows as an amount it does not carry). Text is cleaned again for display.
 */
export function readSpend(o) {
  if (!o || typeof o !== "object" || Array.isArray(o)) return null;
  if (!validMinor(o.amountMinor) || !CURRENCIES.includes(o.currency) || !CADENCES.includes(o.cadence) || !CATEGORIES.includes(o.category)) return null;
  if (!(o.product === SHARED || (typeof o.product === "string" && NAME_RE.test(o.product)))) return null;
  if (typeof o.what !== "string" || !o.what.trim()) return null;
  const out = { amountMinor: o.amountMinor, currency: o.currency, cadence: o.cadence, category: o.category, product: o.product, what: clean(o.what, TEXT_LIMITS.what).trim() };
  if (typeof o.provider === "string" && o.provider.trim()) out.provider = clean(o.provider, TEXT_LIMITS.provider).trim();
  return out;
}

// The words that introduce a spend question's cost wherever the Director answers it (the Console's card and confirm
// page, studio questions, studio answer set, Telegram): the structured cost is what the ledger gets, whatever the
// agent's summary says.
export const SPEND_LABEL = "Approve records exactly this:";

/**
 * spendText(q) -> the cost line of a spend question in plain text ("Approve records exactly this: €12.00 a month, …
 * (Web hosting)"), "Cost: no amount given; Approve records nothing under Costs" without the amount, "" for other
 * questions.
 */
export function spendText(q) {
  if (!q || q.action !== "spend") return "";
  const s = readSpend(q.spend);
  return s ? `${SPEND_LABEL} ${describeSpend(s)} (${s.what})` : "Cost: no amount given; Approve records nothing under Costs";
}

/** sameSpend(a, b): two spend blocks name the same cost (what the Director approved is what the ledger holds). */
export const sameSpend = (a, b) => Boolean(a && b) && ["amountMinor", "currency", "cadence", "category", "product", "what"].every((k) => a[k] === b[k]) && (a.provider ?? "") === (b.provider ?? "");
