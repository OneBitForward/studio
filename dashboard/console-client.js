// Studio Console client logic that app.js uses: filters, the gallery frame's address and the shape of
// a re-check answer (copy buttons are the design system's copy.js). No DOM access of its own (elements are passed in), so it is unit-tested in Node.

export const FILTERS = ["pass", "warn", "fail", "manual", "confirmed"];
export const parseFilter = (value) => (typeof value === "string" && FILTERS.includes(value) ? value : "");

// rowMatches: a check row's status and needs-you and confirmed flags against the filter ("" shows everything).
// A check the Director confirmed is not "passed": it has its own filter.
export function rowMatches(row, filter) {
  if (!filter) return true;
  if (filter === "manual") return Boolean(row.needsYou);
  if (filter === "confirmed") return Boolean(row.confirmed);
  if (filter === "pass") return row.status === "pass" && !row.confirmed;
  return row.status === filter;
}

// planFilter GROUPS FILTER: GROUPS is a list of groups, each a list of rows ({status, needsYou, confirmed}).
// Returns which rows and groups to hide, and how many rows stay visible.
export function planFilter(groups, filter) {
  let shown = 0;
  let total = 0;
  const plan = groups.map((rows) => {
    const hidden = rows.map((r) => !rowMatches(r, filter));
    const visible = hidden.filter((h) => !h).length;
    shown += visible;
    total += rows.length;
    return { hidden: visible === 0, rows: hidden };
  });
  return { groups: plan, shown, total, empty: Boolean(filter) && total > 0 && shown === 0 };
}

// filterUrl: the page address with ?status= set, or removed for "all"; other parameters stay, the toast code goes.
export function filterUrl(href, filter) {
  const url = new URL(href);
  url.searchParams.delete("done");
  url.searchParams.delete("notice");
  if (filter) url.searchParams.set("status", filter);
  else url.searchParams.delete("status");
  return `${url.pathname}${url.search}${url.hash}`;
}

// ---------- the design system frame ----------
// galleryUrl: where the frame reloads after the Console's colour mode changes. The gallery's own mode
// control writes ?mode= into its address, and that parameter beats the saved choice, so it is removed;
// the gallery then reads the saved choice the Console just wrote. Its other choices (character, accent,
// products) and the section anchor stay. Anything that is not the gallery page goes back to it.
export const GALLERY_PATH = "/design-system/gallery";
export function galleryUrl(href) {
  let url;
  try {
    url = new URL(href, "http://127.0.0.1/");
  } catch {
    return GALLERY_PATH;
  }
  if (url.pathname !== GALLERY_PATH) return GALLERY_PATH;
  url.searchParams.delete("mode");
  return `${url.pathname}${url.search}${url.hash}`;
}

// ---------- the in-place re-check ----------

// readRecheck: the server's JSON answer, checked for its fixed shape; anything else is null.
export function readRecheck(data) {
  if (!data || typeof data !== "object" || typeof data.ok !== "boolean" || typeof data.message !== "string") return null;
  if (!data.ok) return { ok: false, message: data.message || "The check did not finish." };
  for (const k of ["notice", "summary", "list", "nav"]) if (typeof data[k] !== "string") return null;
  if (!data.summary.includes("data-health-summary") || !data.list.includes("data-health-list")) return null;
  return { ok: true, message: data.message, notice: data.notice, summary: data.summary, list: data.list, nav: data.nav };
}

// recheckError: what to say when the answer was not the JSON we expect.
export function recheckError(status) {
  if (status === 401) return "Your session has ended. Run studio console open in a terminal to sign in again.";
  if (status === 403) return "The Console refused the request. Reload the page and try again.";
  return "The Console did not answer as expected. Reload the page and try again.";
}

// ---------- waiting for the first result ----------
// A page without a result yet carries data-health-pending="machine" (or "repos", or both on the overview).
// app.js asks /health/status, which answers {machine, repos}: {state, running, checkedAt, failedAt} only.

export const POLL_MS = 2_000;
export const POLL_LIMIT_MS = 10 * 60_000;
const KINDS = ["machine", "repos"];
const STATES = ["ready", "checking", "failed", "waiting"];

// pendingKinds: the kinds named in the attribute, known ones only.
export const pendingKinds = (attr) => [...new Set(String(attr ?? "").split(/\s+/).filter((k) => KINDS.includes(k)))];

// readStatus: the status answer, checked for its fixed shape; anything else is null.
export function readStatus(data) {
  if (!data || typeof data !== "object") return null;
  const out = {};
  for (const k of KINDS) {
    const v = data[k];
    if (!v || typeof v !== "object" || !STATES.includes(v.state) || typeof v.running !== "boolean") return null;
    out[k] = { state: v.state, running: v.running };
  }
  return out;
}

// pendingPart: what app.js replaces when the result is in. A page with forms (the home page) names one
// element of its own (data-pending-part="<id>"): only that element is replaced, never <main>, so nothing
// typed into a form is lost. Without the attribute (the Health pages, which have no text fields) it is
// all of <main>. An id of any other shape is refused: then nothing is replaced and the page says to reload.
export const PART_RE = /^[a-z][a-z0-9-]{0,39}$/;
export function pendingPart(attr) {
  if (attr === undefined || attr === null) return { main: true, id: "" };
  return PART_RE.test(String(attr)) ? { main: false, id: String(attr) } : null;
}

// pendingDone: every kind the page waits for has finished a run (with a result or not).
export const pendingDone = (status, kinds) => Boolean(status) && kinds.length > 0 && kinds.every((k) => status[k] && !status[k].running && status[k].state !== "waiting");

// A page the browser prefetched may have been rendered a while ago (up to about five minutes in Chrome). One
// reload brings it up to date when it is older than this. The server's clock and the browser's are the same
// machine's; a page that claims to be from the future counts as stale too.
export const STALE_PREFETCH_MS = 20_000;
export function prefetchIsStale({ type, delivery, renderedAt, now, maxAgeMs = STALE_PREFETCH_MS, reloaded = false }) {
  if (reloaded || type !== "navigate" || delivery !== "navigational-prefetch") return false;
  const at = Number(renderedAt);
  if (!Number.isFinite(at) || at <= 0 || !Number.isFinite(now)) return false;
  const age = now - at;
  return age < 0 || age > maxAgeMs;
}

// ---------- drafts: what is typed into a form is kept in this browser's localStorage ----------
// app.js does the DOM and storage work; the rules are here. One key per form (data-draft="<key>"), one
// versioned record per key: { v: 1, at: <ms>, f: { <field name>: <string> | <string[]> } }. Never sent anywhere.
export const DRAFT_PREFIX = "studio.draft.v1:";
export const DRAFT_MAX_CHARS = 500_000; // one draft, as stored; five brief fields of 20,000 code points (40,000 UTF-16 units at most each) fit
export const DRAFT_MAX_AGE_MS = 30 * 24 * 60 * 60_000;
export const DRAFT_DEBOUNCE_MS = 400;
const DRAFT_KEY_RE = /^[A-Za-z0-9:/._-]{1,80}$/;
const FIELD_RE = /^[A-Za-z0-9_.:-]{1,64}$/;
const SKIP_TYPES = new Set(["hidden", "password", "file", "submit", "button", "reset", "image"]);

/** draftStorageKey(key) -> the localStorage key, or null for a key of another shape. */
export const draftStorageKey = (key) => (typeof key === "string" && DRAFT_KEY_RE.test(key) ? `${DRAFT_PREFIX}${key}` : null);

/** draftable({ name, type, skip }) -> whether a field is saved: never hidden, password or file inputs, the CSRF token or data-draft-skip. */
export const draftable = ({ name, type, skip = false } = {}) =>
  typeof name === "string" && FIELD_RE.test(name) && name !== "csrf" && !skip && !SKIP_TYPES.has(String(type ?? "").toLowerCase());

const cleanFields = (fields) => {
  const f = {};
  for (const [k, v] of Object.entries(fields)) {
    if (!FIELD_RE.test(k)) continue;
    if (typeof v === "string" || (Array.isArray(v) && v.every((x) => typeof x === "string"))) f[k] = v;
  }
  return f;
};

/** encodeDraft(fields, now) -> the JSON text to store, or null when it is empty or too large. */
export function encodeDraft(fields, now) {
  if (!fields || typeof fields !== "object" || Array.isArray(fields)) return null;
  const f = cleanFields(fields);
  const n = Object.keys(f).length;
  if (!n || n > 200) return null;
  const text = JSON.stringify({ v: 1, at: now, f });
  return text.length > DRAFT_MAX_CHARS ? null : text;
}

/** parseDraft(raw, now) -> { at, fields } or null (not ours, malformed, too large, older than 30 days or from the future). */
export function parseDraft(raw, now) {
  if (typeof raw !== "string" || raw.length > DRAFT_MAX_CHARS) return null;
  let r;
  try {
    r = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!r || typeof r !== "object" || Array.isArray(r) || r.v !== 1 || !Number.isFinite(r.at) || !r.f || typeof r.f !== "object" || Array.isArray(r.f)) return null;
  if (now - r.at > DRAFT_MAX_AGE_MS || r.at - now > 60_000) return null;
  const fields = cleanFields(r.f);
  return Object.keys(fields).length ? { at: r.at, fields } : null;
}

/** draftAge(at, now) -> "just now", "5 minutes ago", "3 hours ago", "2 days ago". */
export function draftAge(at, now) {
  const s = Math.max(0, Math.round((now - at) / 1000));
  if (s < 60) return "just now";
  const unit = (n, w) => `${n} ${w}${n === 1 ? "" : "s"} ago`;
  if (s < 3600) return unit(Math.floor(s / 60), "minute");
  if (s < 86_400) return unit(Math.floor(s / 3600), "hour");
  return unit(Math.floor(s / 86_400), "day");
}

/** staleDraftKeys(entries, now, scopes) -> the storage keys to remove. entries: [[storageKey, raw]]. scopes: [{ prefix, keep }]
 *  for a page that lists everything in a scope (the open questions): a draft in that scope that is not listed goes too. */
export function staleDraftKeys(entries, now, scopes = []) {
  const out = [];
  for (const [sk, raw] of entries) {
    if (!sk.startsWith(DRAFT_PREFIX)) continue;
    const key = sk.slice(DRAFT_PREFIX.length);
    if (!parseDraft(raw, now) || scopes.some((s) => key.startsWith(s.prefix) && !s.keep.has(key))) out.push(sk);
  }
  return out;
}
