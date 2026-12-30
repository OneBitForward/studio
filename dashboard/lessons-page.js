// The Lessons page of Studio Console: what went wrong and what fixed it (lib/lessons.js), newest first, with filters
// by product, stage and kind (a GET form of dropdowns, kept across Add and Remove), each lesson expandable to its
// text, an "Add a lesson" form and Remove for the Director. Server-rendered on the design system; works without
// script. Every value goes through esc(); a ref is a link only when it is a pull request URL of a managed repository
// or a question in the store.
import { esc, plural, badge, callout, emptyState, externalLink, icon, select } from "./ui.js";
import { layout, titlebar } from "./pages.js";
import { KINDS, LIMITS, PR_URL_RE, QREF_RE, STAGE_LABELS as STAGE_LABEL, STAGES } from "../lib/lessons.js";
import { NAME_RE } from "../lib/product-check.js";

export const LESSONS = "/lessons";
export const LESSONS_ADD = "/lessons/add";
export const LESSONS_REMOVE = "/lessons/remove";

const KIND_LABEL = { correction: "Correction", review: "Review", failure: "Failure", idea: "Idea" };
const KIND_HINT = {
  correction: "You corrected the work",
  review: "A reviewer or gate sent it back",
  failure: "A check, tool or process failed",
  idea: "An idea worth keeping",
};
const SOURCE_LABEL = { "product-lead": "a product-lead session", agent: "an agent session", "director-terminal": "your terminal", console: "the Console", "console-remote": "the Console (remote)" };
// labelOf: the label of a known value; a value in no list today (an older stage, kind or source) is shown as it is.
const labelOf = (labels, v) => (Object.hasOwn(labels, v) ? labels[v] : String(v));

/** parseLessonFilter(get) -> { product, stage, kind }: known values only, anything else is "" (all). */
export function parseLessonFilter(get) {
  const v = (k) => {
    const x = get(k);
    return typeof x === "string" ? x : "";
  };
  return {
    product: NAME_RE.test(v("product")) ? v("product") : "",
    stage: STAGES.includes(v("stage")) ? v("stage") : "",
    kind: KINDS.includes(v("kind")) ? v("kind") : "",
  };
}

/** filterQuery(filter) -> "product=…&stage=…" (only the set ones, in a fixed order), or "". */
export const filterQuery = (f) => new URLSearchParams(["product", "stage", "kind"].filter((k) => f && f[k]).map((k) => [k, f[k]])).toString();

const hidden = (name, value) => `<input type="hidden" name="${esc(name)}" value="${esc(value)}">`;
const filterFields = (f) => ["product", "stage", "kind"].map((k) => (f[k] ? hidden(`f-${k}`, f[k]) : "")).join("");

// refHtml: a link only for an exact github.com pull request URL of a managed repository, or a question that exists.
export function refHtml(ref, { isManaged = () => false, knownQuestion = () => false } = {}) {
  if (typeof ref !== "string" || !ref) return "";
  const m = PR_URL_RE.exec(ref);
  if (m && isManaged(`${m[1]}/${m[2]}`)) return externalLink(ref, `${m[1]}/${m[2]}#${m[3]}`) || `<code>${esc(ref)}</code>`;
  if (QREF_RE.test(ref) && knownQuestion(ref)) return `<a class="ob-link" href="/questions">${esc(ref)}</a>`;
  return `<code>${esc(ref)}</code>`;
}

const day = (ts) => (typeof ts === "string" ? ts.slice(0, 10) : "");

function lessonItem(l, ctx, filter, refs) {
  const id = esc(l.id);
  const product = l.product ? `<span class="ob-badge">${esc(l.product)}</span>` : "";
  const ref = l.ref ? `<div><dt>Ref</dt><dd>${refHtml(l.ref, refs)}</dd></div>` : "";
  return `<li class="ob-card studio-lesson" id="lesson-${id}">
<details class="studio-lesson__details">
<summary class="studio-lesson__summary"><span class="studio-lesson__title"><code>${id}</code> ${esc(l.title)}</span>
<span class="studio-lesson__meta">${badge(l.kind === "idea" ? "info" : "warn", labelOf(KIND_LABEL, l.kind))}<span class="ob-badge">${esc(labelOf(STAGE_LABEL, l.stage))}</span>${product}<span class="ob-text-secondary">${esc(day(l.ts))}</span><span class="studio-lesson__chevron">${icon("chevron")}</span></span></summary>
<div class="studio-lesson__body ob-stack">
<h3 class="studio-subhead">What went wrong</h3>
<p class="studio-lesson__text">${esc(l.what)}</p>
<h3 class="studio-subhead">What fixed it</h3>
<p class="studio-lesson__text">${esc(l.fix)}</p>
<dl class="studio-values">${ref}<div><dt>Recorded</dt><dd>${esc(l.ts.replace("T", " ").slice(0, 16))} from ${esc(labelOf(SOURCE_LABEL, l.source))}</dd></div><div><dt>Studio</dt><dd><code>${esc(l.commit)}</code></dd></div></dl>
<details class="studio-withdraw"><summary>Remove</summary>
<form method="post" action="${LESSONS_REMOVE}" class="studio-withdraw__form">${hidden("csrf", ctx.csrf)}${hidden("id", l.id)}${filterFields(filter)}
<p class="ob-text-secondary">The lesson's text is deleted. The audit log keeps that ${id} was removed, by you, and when.</p>
<div><button type="submit" class="ob-button ob-button--secondary">Remove ${id}</button></div>
</form>
</details>
</div>
</details>
</li>`;
}

function filterForm(filter, products) {
  const opt = (all, list, label) => [{ value: "", label: all }, ...list.map((v) => ({ value: v, label: label ? label[v] : v }))];
  const field = (id, name, label, options, value) => `<div class="ob-field"><label class="ob-field__label" for="${id}">${label}</label>${select({ id, name, options, value })}</div>`;
  const set = filter.product || filter.stage || filter.kind;
  return `<form class="studio-lesson-filter" method="get" action="${LESSONS}" aria-label="Show only some lessons">
${field("lf-product", "product", "Product", opt("All products", products), filter.product)}
${field("lf-stage", "stage", "Stage", opt("All stages", STAGES, STAGE_LABEL), filter.stage)}
${field("lf-kind", "kind", "Kind", opt("All kinds", KINDS, KIND_LABEL), filter.kind)}
<div class="studio-lesson-filter__actions"><button type="submit" class="ob-button ob-button--secondary">Show</button>${set ? `<a class="ob-button ob-button--ghost" href="${LESSONS}">Show all</a>` : ""}</div>
</form>`;
}

function addForm(ctx, filter, products, { values = {}, error = "" } = {}) {
  const v = (k) => (typeof values[k] === "string" ? values[k] : "");
  const stage = STAGES.includes(v("stage")) ? v("stage") : "build";
  const kind = KINDS.includes(v("kind")) ? v("kind") : "correction";
  const productOptions = [{ value: "", label: "None (the studio itself)" }, ...products.map((p) => ({ value: p, label: p }))];
  const field = (id, label, control, hint = "") => `<div class="ob-field"><label class="ob-field__label" for="${id}">${label}</label>${control}${hint ? `<p class="ob-field__hint" id="${id}-hint">${hint}</p>` : ""}</div>`;
  return `<details class="ob-card studio-lesson-add"${error ? " open" : ""}>
<summary class="studio-lesson-add__summary">${icon("plus")}Add a lesson</summary>
<form method="post" action="${LESSONS_ADD}" class="studio-lesson-add__form" data-draft="${LESSONS_ADD}"${error ? " data-draft-server" : ""}>${hidden("csrf", ctx.csrf)}${filterFields(filter)}
${error ? callout("danger", "Not recorded", error, { role: "alert" }) : ""}
<div class="studio-lesson-add__row">
${field("la-stage", "Stage", select({ id: "la-stage", name: "stage", options: STAGES.map((s) => ({ value: s, label: STAGE_LABEL[s] })), value: stage }))}
${field("la-kind", "Kind", select({ id: "la-kind", name: "kind", options: KINDS.map((k) => ({ value: k, label: KIND_LABEL[k] })), value: kind, describedBy: "la-kind-hint" }), KINDS.map((k) => `${KIND_LABEL[k]}: ${KIND_HINT[k].toLowerCase()}.`).join(" "))}
${field("la-product", "Product", select({ id: "la-product", name: "product", options: productOptions, value: v("product") }))}
</div>
${field("la-title", "Title", `<input class="ob-input" type="text" id="la-title" name="title" maxlength="${LIMITS.title}" required value="${esc(v("title"))}" aria-describedby="la-title-hint">`, `One line, up to ${LIMITS.title} characters.`)}
${field("la-what", "What went wrong", `<textarea class="ob-textarea" id="la-what" name="what" rows="4" maxlength="${LIMITS.what}" required>${esc(v("what"))}</textarea>`)}
${field("la-fix", "What fixed it", `<textarea class="ob-textarea" id="la-fix" name="fix" rows="4" maxlength="${LIMITS.fix}" required>${esc(v("fix"))}</textarea>`)}
${field("la-ref", "Ref (optional)", `<input class="ob-input" type="text" id="la-ref" name="ref" maxlength="${LIMITS.ref}" value="${esc(v("ref"))}" aria-describedby="la-ref-hint">`, "A question (Q-12), a pull request number (#12) or its github.com address.")}
<p class="ob-text-secondary">No secrets, customer data or code: describe the cause and the fix in words. Text that looks like a token, an email address or a code block is refused, but that is a hygiene check, not a guarantee.</p>
<div><button type="submit" class="ob-button ob-button--primary">Record lesson</button></div>
</form>
</details>`;
}

/**
 * lessonsPage(all, ctx, { filter, products, refs, values, error, status }) -> the page. all: every lesson, newest
 * first (lib/lessons.js listLessons); products: the known product names for the dropdowns. The Add form keeps a draft
 * in the browser (app.js data-draft); added (the page after a recorded lesson) clears it.
 */
export function lessonsPage(all, ctx = {}, { filter = { product: "", stage: "", kind: "" }, products = [], refs = {}, values, error = "", added = false } = {}) {
  const list = Array.isArray(all) ? all : [];
  const names = [...new Set([...products, ...list.map((l) => l.product).filter(Boolean)])].filter((n) => NAME_RE.test(n)).sort();
  const shown = list.filter((l) => (!filter.product || l.product === filter.product) && (!filter.stage || l.stage === filter.stage) && (!filter.kind || l.kind === filter.kind));
  const set = filter.product || filter.stage || filter.kind;
  const count = set ? `Showing ${shown.length} of ${plural(list.length, "lesson")}.` : `${plural(list.length, "lesson")}.`;
  const content = list.length === 0
    ? emptyState("No lessons yet", "When the Director corrects an agent, a review sends work back or a failure costs time, the agent records what went wrong and what fixed it here.", "", "pass")
    : shown.length === 0
      ? emptyState("No lessons match", "No lesson has this product, stage and kind. Show all to see every lesson.", `<a class="ob-button ob-button--secondary" href="${LESSONS}">Show all</a>`)
      : `<ul class="studio-lessons">${shown.map((l) => lessonItem(l, ctx, filter, refs)).join("\n")}</ul>`;
  const body = `${titlebar("Lessons", "", "What went wrong and what fixed it, recorded by Product Leads, the Software Factory (engineers and reviewers) and you. Later the studio will use them to propose rule changes for your approval.")}
${addForm(ctx, filter, names, { values, error })}${added ? `<span data-draft-clear="${LESSONS_ADD}" hidden></span>` : ""}
<section class="studio-section" aria-labelledby="lessons-h">
<h2 id="lessons-h" class="ob-visually-hidden">Recorded lessons</h2>
${list.length ? filterForm(filter, names) : ""}
${list.length ? `<p class="ob-text-secondary" role="status">${esc(count)}</p>` : ""}
${content}
</section>`;
  return layout({ title: "Lessons", current: "lessons", body, ctx });
}
