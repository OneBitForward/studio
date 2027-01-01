// The Costs page of Studio Console: what the studio and its products cost in money (lib/costs.js), everything except
// the Claude subscription. First the monthly run-rate, the yearly projection and the one-off costs this year, per
// currency (never converted or added across currencies); product cards that filter, a category dropdown, the renewals
// of the next 60 days, the entries, one entry's history with Edit and End, and an Add form. Server-rendered on the
// design system; works without script. Every value goes through esc(); filters live in the address (bookmarkable).
import { esc, plural, badge, callout, codeBlock, emptyState, icon, select, tableScroll, ds } from "./ui.js";
import { layout, titlebar, cliCommand } from "./pages.js";
import { ID_RE, QREF_RE, RENEWAL_DAYS } from "../lib/costs.js";
import { CADENCES, CADENCE_LABELS, CATEGORIES, CATEGORY_LABELS, CURRENCIES, DEFAULT_CURRENCY, SHARED, TEXT_LIMITS, endedBy, formatMoney, startedBy } from "../lib/spend.js";
import { NAME_RE } from "../lib/product-check.js";

export const COSTS = "/costs";
export const COSTS_ADD = "/costs/add";
export const COSTS_EDIT = "/costs/edit";
export const COSTS_END = "/costs/end";
const FILTER_KEYS = ["product", "category", "entry"];

/** parseCostFilter(get) -> { product, category, entry }: known shapes only, anything else is "" (all). */
export function parseCostFilter(get) {
  const v = (k) => {
    const x = get(k);
    return typeof x === "string" ? x : "";
  };
  return {
    product: v("product") === SHARED || NAME_RE.test(v("product")) ? v("product") : "",
    category: CATEGORIES.includes(v("category")) ? v("category") : "",
    entry: ID_RE.test(v("entry")) ? v("entry") : "",
  };
}

/** costQuery(filter, keys) -> "product=…&category=…" (only the set ones, in a fixed order), or "". */
export const costQuery = (f, keys = FILTER_KEYS) => new URLSearchParams(keys.filter((k) => f && f[k]).map((k) => [k, f[k]])).toString();
const costHref = (f, keys) => {
  const q = costQuery(f, keys);
  return `${COSTS}${q ? `?${q}` : ""}`;
};

const hidden = (name, value) => `<input type="hidden" name="${esc(name)}" value="${esc(value)}">`;
const filterFields = (f) => FILTER_KEYS.map((k) => (f[k] ? hidden(`f-${k}`, f[k]) : "")).join("");
const productLabel = (p) => (p === SHARED ? "Shared (studio)" : p);
const money = (minor, currency) => esc(formatMoney(minor, currency));
const cadenceWord = (e) => (e.cadence === "monthly" ? "a month" : e.cadence === "yearly" ? "a year" : "once");
// td: a cell that carries its column name, which the narrow (stacked) layout shows beside the value.
// One wrapper per cell, so the narrow layout's two columns are always the label and the whole value.
const td = (label, html, cls = "") => `<td data-label="${esc(label)}"${cls ? ` class="${cls}"` : ""}><span class="studio-cost-cell">${html}</span></td>`;
const day = (d) => (typeof d === "string" && /^\d{4}-\d{2}-\d{2}$/.test(d) ? `<time datetime="${esc(d)}">${esc(d)}</time>` : "");

// refLink: a question ref links to the Questions page only when the question exists.
const refLink = (ref, knownQuestion) => (typeof ref === "string" && QREF_RE.test(ref) ? (knownQuestion(ref) ? `<a class="ob-link" href="/questions">${esc(ref)}</a>` : `<code>${esc(ref)}</code>`) : "");

// statusBadge(e, today): a cost that starts later or whose last day has passed counts in no sum, so it says so.
// refCell: "Approved in Q-n" only when the question store backs it (lib/costs.js approvalConfirmed), else "Linked Q-n".
const refCell = (e, refs) => `${e.approvalConfirmed ? "Approved in" : "Linked"} ${refLink(e.approval, refs.knownQuestion)}`;

function statusBadge(e, today) {
  if (e.unbacked) return badge("fail", "Not backed by an approval");
  if (e.status !== "active") return badge("info", "Ended");
  if (!startedBy(e, today)) return badge("info", `Starts ${e.starts}`);
  if (endedBy(e, today)) return badge("info", `Ended ${e.ends}`);
  return badge("pass", "Active");
}

// ---------- the sums ----------

function totalsSection(view, filter) {
  const scope = [filter.product ? productLabel(filter.product) : "", filter.category ? CATEGORY_LABELS[filter.category].toLowerCase() : ""].filter(Boolean).join(", ");
  const cards = view.totals.map((t) => `<li class="ob-card ob-card__body studio-cost-total">
<h3 class="studio-cost-total__cur">${esc(t.currency)}</h3>
<dl class="studio-cost-total__list">
<div><dt>Monthly run-rate</dt><dd>${money(t.monthlyMinor, t.currency)}</dd></div>
<div><dt>Yearly projection</dt><dd>${money(t.yearlyMinor, t.currency)}</dd></div>
<div><dt>One-off this year</dt><dd>${money(t.oneOffMinor, t.currency)}</dd></div>
</dl>${t.monthlyExact ? "" : `<p class="ob-text-tertiary studio-cost-total__note">Rounded to the cent.</p>`}
</li>`).join("\n");
  return `<section class="studio-section" aria-labelledby="cost-sums-h">
<h2 id="cost-sums-h">What it costs${scope ? `: ${esc(scope)}` : ""}</h2>
${view.totals.length ? `<ul class="studio-cost-totals">${cards}</ul>` : `<p class="ob-text-secondary">Nothing is counted${scope ? " for this filter" : ""} yet.</p>`}
<p class="ob-text-secondary">Monthly run-rate: the active monthly costs plus a twelfth of the active yearly ones. Yearly projection: the same for a whole year. One-off: costs paid once, started this calendar year. A cost that starts after today, or whose last day has passed, counts in none of them. Each currency on its own: amounts are never converted or added across currencies.</p>
</section>`;
}

// ---------- the filters ----------

// productTiles: one count card per product (and "All"), buttons in a GET form, so a click filters without script
// (?product=…); the pressed card clears it. The category stays.
function productTiles(view, filter) {
  const total = view.products.reduce((n, p) => n + p.count, 0);
  const tiles = [{ value: "", label: "All", count: total }, ...view.products.map((p) => ({ value: p.name, label: productLabel(p.name), count: p.count }))];
  const grid = ds.statGrid(tiles.map((t) => ({ label: t.label, value: String(t.count), pressed: filter.product === t.value })));
  const parts = grid.split('<button type="button" class="ob-stat');
  if (parts.length !== tiles.length + 1) throw new Error("design system stat grid markup changed");
  const buttons = parts.reduce((out, part, i) => `${out}<button type="submit" name="product" value="${esc(filter.product === tiles[i - 1].value ? "" : tiles[i - 1].value)}" class="ob-stat${part}`);
  return `<form class="studio-stats" method="get" action="${COSTS}" aria-label="Show only one product's costs">${filter.category ? hidden("category", filter.category) : ""}${buttons}</form>`;
}

function categoryForm(filter) {
  const options = [{ value: "", label: "All categories" }, ...CATEGORIES.map((c) => ({ value: c, label: CATEGORY_LABELS[c] }))];
  return `<form class="studio-cost-filter" method="get" action="${COSTS}" aria-label="Show only one category">${filter.product ? hidden("product", filter.product) : ""}
<div class="ob-field"><label class="ob-field__label" for="cf-category">Category</label>${select({ id: "cf-category", name: "category", options, value: filter.category })}</div>
<div class="studio-cost-filter__actions"><button type="submit" class="ob-button ob-button--secondary">Show</button>${filter.product || filter.category ? `<a class="ob-button ob-button--ghost" href="${COSTS}">Show all</a>` : ""}</div>
</form>`;
}

// ---------- renewals ----------

function renewalsSection(view, filter) {
  const items = view.renewals.map((r) => `<li class="studio-cost-renewal">${day(r.day)} <a class="ob-link" href="${esc(costHref({ ...filter, entry: r.entry.id }))}#cost-entry"><code>${esc(r.entry.id)}</code></a> ${esc(r.entry.what)} <span class="studio-cost-renewal__amount">${money(r.entry.amountMinor, r.entry.currency)} ${cadenceWord(r.entry)}</span>${r.overdue ? ` ${badge("warn", "Renewal day passed")}` : ""}</li>`).join("\n");
  return `<section class="studio-section" aria-labelledby="cost-renew-h">
<h2 id="cost-renew-h">Upcoming renewals</h2>
${items ? `<ul class="studio-cost-renewals">${items}</ul><p class="ob-text-secondary">The next ${RENEWAL_DAYS} days, by date. A passed renewal day means the entry still says it renews then: set its next renewal day, or end it.</p>` : `<p class="ob-text-secondary">No recurring cost renews in the next ${RENEWAL_DAYS} days.</p>`}
</section>`;
}

// ---------- entries ----------

function entriesTable(view, filter, refs) {
  const rows = view.entries.map((e) => `<tr${filter.entry === e.id ? ' aria-current="true"' : ""}>
<th scope="row"><a class="ob-link" href="${esc(costHref({ ...filter, entry: e.id }))}#cost-entry">${esc(e.id)}</a></th>
${td("What", `${esc(e.what)}${e.provider ? `<br><span class="ob-text-secondary">${esc(e.provider)}</span>` : ""}`)}
${td("Product", esc(productLabel(e.product)))}
${td("Category", esc(CATEGORY_LABELS[e.category]))}
${td("Amount", `${money(e.amountMinor, e.currency)} ${cadenceWord(e)}`, "studio-cost-num")}
${td("Status", statusBadge(e, view.today))}
${td("Renews", e.renews ? day(e.renews) : e.ends ? `ends ${day(e.ends)}` : "&ndash;")}
${td("Question", e.approval ? refCell(e, refs) : "&ndash;")}
</tr>`).join("\n");
  const table = `<table class="ob-table studio-cost-table">
<caption id="cost-table-h" class="ob-visually-hidden">Cost entries</caption>
<thead><tr><th scope="col">Entry</th><th scope="col">What</th><th scope="col">Product</th><th scope="col">Category</th><th scope="col">Amount</th><th scope="col">Status</th><th scope="col">Renews</th><th scope="col">Question</th></tr></thead>
<tbody>${rows}</tbody>
</table>`;
  return `<section class="studio-section" aria-labelledby="cost-entries-h">
<h2 id="cost-entries-h">Entries</h2>
<p class="ob-text-secondary" role="status">${esc(plural(view.entries.length, "entry", "entries"))}${filter.product || filter.category ? " for this filter" : ""}. Choose one to see its history, edit it or end it.</p>
${view.entries.length ? `<div class="studio-cost-wrap">${tableScroll("Cost entries", table)}</div>` : ""}
</section>`;
}

// ---------- the form fields (add and edit share them) ----------

const field = (id, label, control, hint = "", required = false) => `<div class="ob-field"><label class="ob-field__label" for="${id}">${esc(label)}${required ? ' <span class="ob-text-secondary">(required)</span>' : ""}</label>${control}${hint ? `<p class="ob-field__hint" id="${id}-hint">${esc(hint)}</p>` : ""}</div>`;
const text = (id, name, value, { max, required = false, pattern = "", inputmode = "", hint = false, type = "text" } = {}) =>
  `<input class="ob-input" type="${type}" id="${id}" name="${name}"${max ? ` maxlength="${max}"` : ""}${required ? " required" : ""}${pattern ? ` pattern="${esc(pattern)}"` : ""}${inputmode ? ` inputmode="${inputmode}"` : ""} autocomplete="off"${hint ? ` aria-describedby="${id}-hint"` : ""} value="${esc(value)}">`;

function entryFields(prefix, v, { products, currency, edit = false, lockedApproval = "" }) {
  const s = (k) => (typeof v[k] === "string" ? v[k] : "");
  const productOptions = [{ value: SHARED, label: "Shared by the studio" }, ...products.filter((p) => p !== SHARED).map((p) => ({ value: p, label: p }))];
  const clear = edit ? " Leave empty to clear it." : "";
  return `<fieldset class="studio-cost-fields"><legend class="studio-subhead">What it is</legend>
<div class="studio-cost-row">
${field(`${prefix}-product`, "Product", select({ id: `${prefix}-product`, name: "product", options: productOptions, value: s("product") || SHARED }))}
${field(`${prefix}-category`, "Category", select({ id: `${prefix}-category`, name: "category", options: CATEGORIES.map((c) => ({ value: c, label: CATEGORY_LABELS[c] })), value: s("category") || "hosting" }))}
</div>
${field(`${prefix}-what`, "What for", text(`${prefix}-what`, "what", s("what"), { max: TEXT_LIMITS.what, required: true, hint: true }), `One line, up to ${TEXT_LIMITS.what} characters, such as "Web hosting for the API".`, true)}
${field(`${prefix}-provider`, "Provider", text(`${prefix}-provider`, "provider", s("provider"), { max: TEXT_LIMITS.provider, hint: true }), `Who you pay, up to ${TEXT_LIMITS.provider} characters.${clear}`)}
</fieldset>
<fieldset class="studio-cost-fields"><legend class="studio-subhead">What it costs</legend>
<div class="studio-cost-row">
${field(`${prefix}-amount`, "Amount", text(`${prefix}-amount`, "amount", s("amount"), { required: true, pattern: "[0-9]{1,7}([.][0-9]{1,2})?", inputmode: "decimal", hint: true }), "Such as 12 or 12.50, with a dot for decimals.", true)}
${field(`${prefix}-currency`, "Currency", select({ id: `${prefix}-currency`, name: "currency", options: CURRENCIES.map((c) => ({ value: c, label: c })), value: s("currency") || currency }))}
${field(`${prefix}-cadence`, "How often", select({ id: `${prefix}-cadence`, name: "cadence", options: CADENCES.map((c) => ({ value: c, label: CADENCE_LABELS[c] })), value: s("cadence") || "monthly" }))}
</div>
<div class="studio-cost-row">
${field(`${prefix}-starts`, "Starts", text(`${prefix}-starts`, "starts", s("starts"), { type: "date", hint: true }), edit ? "The day it started." : "Empty means today.")}
${field(`${prefix}-renews`, "Next renewal", text(`${prefix}-renews`, "renews", s("renews"), { type: "date", hint: true }), `Monthly and yearly costs only.${clear}`)}
${field(`${prefix}-ends`, "Ends", text(`${prefix}-ends`, "ends", s("ends"), { type: "date", hint: true }), `When it stops, if you know.${clear}`)}
</div>
</fieldset>
<div class="studio-cost-row">
${lockedApproval ? `<div class="ob-field">${hidden("approval", lockedApproval)}<p class="ob-text-secondary">Approved in <code>${esc(lockedApproval)}</code>, the question that created this cost; that reference cannot change.</p></div>` : field(`${prefix}-approval`, "Question", text(`${prefix}-approval`, "approval", s("approval"), { pattern: "Q-[1-9][0-9]{0,8}", hint: true }), `A question ref such as Q-12, to link it. It shows as approved only when that question is your Approve of this exact cost.${clear}`)}
${field(`${prefix}-note`, "Note", text(`${prefix}-note`, "note", s("note"), { max: TEXT_LIMITS.note, hint: true }), `Up to ${TEXT_LIMITS.note} characters.${clear}`)}
</div>`;
}

function addForm(ctx, filter, opts, { values = {}, error = "" } = {}) {
  return `<details class="ob-card studio-lesson-add"${error ? " open" : ""}>
<summary class="studio-lesson-add__summary">${icon("plus")}Add a cost</summary>
<form method="post" action="${COSTS_ADD}" class="studio-lesson-add__form">${hidden("csrf", ctx.csrf)}${filterFields(filter)}
${error ? callout("danger", "Not added", error, { role: "alert" }) : ""}
${entryFields("ca", values, opts)}
<p class="ob-text-secondary">No secrets, card numbers or personal details: describe the cost in words.</p>
<div><button type="submit" class="ob-button ob-button--primary">Add cost</button></div>
</form>
</details>`;
}

// asValues(entry): an entry as the strings of its edit form.
const asValues = (e) => ({ product: e.product, category: e.category, what: e.what, provider: e.provider ?? "", amount: `${Math.floor(e.amountMinor / 100)}.${String(e.amountMinor % 100).padStart(2, "0")}`, currency: e.currency, cadence: e.cadence, starts: e.starts, renews: e.renews ?? "", ends: e.ends ?? "", approval: e.approval ?? "", note: e.note ?? "" });

const SOURCE_LABEL = { "director-terminal": "your terminal", console: "the Console", "console-remote": "the Console (remote)", approval: "your approval" };

function entryDetail(e, ctx, filter, opts, refs, today, { values, error = "", which = "" } = {}) {
  const history = e.history.map((r) => `<tr><th scope="row">Revision ${esc(String(r.rev))}</th>${td("When", esc(r.ts.replace("T", " ").slice(0, 16)))}${td("From", esc(SOURCE_LABEL[r.source] ?? r.source))}${td("Amount", `${money(r.amountMinor, r.currency)} ${cadenceWord(r)}`, "studio-cost-num")}${td("Status", `${esc(r.status)}${r.ends ? `, ends ${day(r.ends)}` : ""}`)}${td("Note", r.note ? esc(r.note) : "&ndash;")}</tr>`).join("\n");
  const historyTable = `<table class="ob-table studio-cost-history"><caption class="ob-visually-hidden">History of ${esc(e.id)}</caption><thead><tr><th scope="col">Revision</th><th scope="col">When</th><th scope="col">From</th><th scope="col">Amount</th><th scope="col">Status</th><th scope="col">Note</th></tr></thead><tbody>${history}</tbody></table>`;
  const back = costHref(filter, ["product", "category"]);
  const unbacked = e.unbacked ? callout("danger", "Not counted", `${e.id} says it came from an approval, but the question store does not show that approval for this cost. It is left out of every sum. End it, or ask for the cost again.`, { role: "status" }) : "";
  const end = e.status === "active"
    ? `<details class="studio-withdraw"${which === "end" ? " open" : ""}><summary>End this cost</summary>
<form method="post" action="${COSTS_END}" class="studio-withdraw__form">${hidden("csrf", ctx.csrf)}${hidden("id", e.id)}${filterFields(filter)}
<p class="ob-text-secondary">It stays in the history as ended and no longer counts in the run-rate.</p>
<div class="studio-cost-row">${field("ce-on", "Last day", text("ce-on", "on", "", { type: "date", hint: true }), "Empty means today.")}${field("ce-note", "Note", text("ce-note", "note", "", { max: TEXT_LIMITS.note }))}</div>
<div><button type="submit" class="ob-button ob-button--secondary">End ${esc(e.id)}</button></div>
</form>
</details>`
    : "";
  const editError = which === "edit" ? error : "";
  return `<section class="ob-card studio-cost-entry" id="cost-entry" aria-labelledby="cost-entry-h">
<header class="ob-card__header studio-question__head">${statusBadge(e, today)}<h2 class="ob-card__title" id="cost-entry-h"><code>${esc(e.id)}</code> ${esc(e.what)}</h2></header>
<div class="ob-card__body ob-stack">
${unbacked}${which === "end" && error ? callout("danger", "Not ended", error, { role: "alert" }) : ""}
<dl class="studio-values"><div><dt>Product</dt><dd>${esc(productLabel(e.product))}</dd></div><div><dt>Category</dt><dd>${esc(CATEGORY_LABELS[e.category])}</dd></div><div><dt>Amount</dt><dd>${money(e.amountMinor, e.currency)} ${cadenceWord(e)}</dd></div>${e.provider ? `<div><dt>Provider</dt><dd>${esc(e.provider)}</dd></div>` : ""}<div><dt>Starts</dt><dd>${day(e.starts)}</dd></div>${e.approval ? `<div><dt>${e.approvalConfirmed ? "Approved in" : "Linked question"}</dt><dd>${refLink(e.approval, refs.knownQuestion)}${e.approvalConfirmed ? "" : ` <span class="ob-text-secondary">(not confirmed as the approval of this cost)</span>`}</dd></div>` : ""}</dl>
<h3 class="studio-subhead">History</h3>
<div class="studio-cost-wrap">${tableScroll(`History of ${e.id}`, historyTable)}</div>
<details class="studio-withdraw"${editError ? " open" : ""}><summary>Edit this cost</summary>
<form method="post" action="${COSTS_EDIT}" class="studio-lesson-add__form studio-cost-edit">${hidden("csrf", ctx.csrf)}${hidden("id", e.id)}${filterFields(filter)}
${editError ? callout("danger", "Not saved", editError, { role: "alert" }) : ""}
<p class="ob-text-secondary">A change is a new revision: the history keeps every earlier one.</p>
${entryFields("cx", values ?? asValues(e), { ...opts, edit: true, lockedApproval: e.origin === "approval" ? e.approval : "" })}
<div><button type="submit" class="ob-button ob-button--primary">Save changes</button></div>
</form>
</details>
${end}
<p><a class="ob-link ob-link--plain" href="${esc(back)}">Close</a></p>
</div>
</section>`;
}

function emptyHelp(ctx) {
  return `${emptyState("No costs yet", "Costs get here two ways: an agent asks you with an amount and your Approve records it, or you add one yourself (here, or in a terminal). Everything except the Claude subscription belongs here: hosting, domains, databases, services and tools.", "", "info")}
${codeBlock(cliCommand(ctx, 'costs add --product studio --category tools --what "Password manager" --amount 8 --cadence monthly'), { label: "Add a cost in a terminal" })}
${codeBlock(cliCommand(ctx, 'ask --project tally --action spend --amount 12 --cadence monthly --category hosting --what "Web hosting" "Approve hosting for tally?"'), { label: "How an agent asks for a cost" })}`;
}

/**
 * costsPage(view, ctx, { filter, products, currency, refs, entry, values, error, errorFor }) -> the page. view: lib/costs.js
 * costView of the ledger; all: whether any entry exists at all; products: the names for the dropdowns; currency: the
 * default (STUDIO_CURRENCY); errorFor: "add", "edit" or "end", where a refusal is shown with what was typed.
 */
export function costsPage(view, ctx = {}, { all = 0, filter = { product: "", category: "", entry: "" }, products = [], currency = DEFAULT_CURRENCY, refs = {}, values, error = "", errorFor = "", skipped = 0, storeUnreadable = false } = {}) {
  const r = { knownQuestion: refs.knownQuestion ?? (() => false) };
  const names = [...new Set([...products, ...view.entries.map((e) => e.product)])].filter((n) => n !== SHARED && NAME_RE.test(n)).sort();
  const opts = { products: names, currency: CURRENCIES.includes(currency) ? currency : DEFAULT_CURRENCY };
  const entry = filter.entry ? view.entries.find((e) => e.id === filter.entry) : null;
  const unbacked = view.entries.filter((e) => e.unbacked).length;
  const fromApproval = view.entries.some((e) => e.origin === "approval");
  const notes = [
    storeUnreadable && fromApproval ? callout("warning", "The question store could not be read", "Costs that came from an approval cannot be confirmed right now, so they show as not backed and are left out of the sums. They count again once the store can be read; check it with studio questions.", { role: "status" }) : "",
    unbacked && !(storeUnreadable && fromApproval) ? callout("warning", `${plural(unbacked, "entry", "entries")} not counted`, "They say they came from an approval the question store does not show. Open one to see why.", { role: "status" }) : "",
    skipped ? callout("info", "Some ledger lines were skipped", `${plural(skipped, "line")} in the ledger file are not valid entries (edited by hand, or cut off). They are ignored.`, { role: "status" }) : "",
    filter.entry && !entry ? callout("info", "No such entry here", `${filter.entry} is not in this list. It may not exist, or the filter hides it.`, { role: "status" }) : "",
  ].join("");
  const body = `${titlebar("Costs", "", "What the studio and its products cost in money: hosting, domains, databases, services and tools. The Claude subscription is not counted here.")}
${addForm(ctx, filter, opts, errorFor === "add" ? { values, error } : {})}
${notes}
${all ? `${totalsSection(view, filter)}
<section class="studio-section" aria-labelledby="cost-filter-h"><h2 id="cost-filter-h" class="ob-visually-hidden">Filters</h2>
${productTiles(view, filter)}
${categoryForm(filter)}
</section>
${renewalsSection(view, filter)}
${entry ? entryDetail(entry, ctx, filter, opts, r, view.today, errorFor === "edit" || errorFor === "end" ? { values: errorFor === "edit" ? values : undefined, error, which: errorFor } : {}) : ""}
${entriesTable(view, filter, r)}` : emptyHelp(ctx)}`;
  return layout({ title: "Costs", current: "costs", body, ctx });
}
