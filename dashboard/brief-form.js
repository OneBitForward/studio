// New product: the guided brief form (GET/POST /products/new) and its result page (/products/created).
// Server-rendered, works without JavaScript. The form writes nothing itself: server.js runs
// `studio product new <name> [--character C] [--accent A] --brief-stdin` with the brief as JSON on stdin,
// and lib/product.js is the authority on every rule (name, look, text, limits, structure). The checks here
// mirror it so the Director gets field-level messages, and use the lib's own functions where they exist.
// Every value from the request or from studio's output goes through esc(); nothing else reaches the page.
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { layout, titlebar, cliCommand } from "./pages.js";
import { esc, icon, codeBlock, callout } from "./ui.js";
import { BRIEF_FIELDS, BRIEF_LIMITS, TEMPLATES, briefFromInput, homeAsTilde, normalizeBriefText, render, titleOf, validateName } from "../lib/product.js";
import { NAME_RE } from "../lib/product-check.js";
import { PRODUCT_LEAD_START } from "./lifecycle-page.js";

export const NEW_PRODUCT = "/products/new";
export const CREATED = "/products/created";

// The Director's text sections, in the template's order. Constraints is composed from small inputs.
const TEXT_FIELDS = [
  ["what", "One or two sentences: what the product is.", 4],
  ["who", "The people (or agents) who use it, and the situation they are in.", 4],
  ["job", "What the user is trying to get done, and how they do it today without this product.", 5],
  ["launched", "What must be true for this to count as launched: who uses it, what they can do, how we will know.", 4],
  ["questions", "Things you have not decided yet. The Product Lead asks about them.", 4],
];
export const PLATFORMS = [["web", "Web"], ["ios", "iOS"], ["android", "Android"], ["desktop", "Desktop"], ["api", "API"], ["other", "Other"]];
export const CURRENCIES = ["EUR", "USD", "GBP", "CHF", "RON"];
/** Limits of the constraint inputs, in characters (code points). Together they stay under BRIEF_LIMITS.field. */
export const CONSTRAINT_LIMITS = Object.freeze({ c_time: 150, c_collect: 400, c_never: 400, c_other: 80, c_ruled: 600 });
const SPEND_RE = /^\d{1,7}(?:\.\d{1,2})?$/;
const PRODUCT_LEAD = ""; // the dropdown value for "Let the Product Lead suggest" (no --character / --accent: undecided)
const MAX_PLATFORMS = PLATFORMS.length;
/** The longest message or output shown from studio, in characters. */
export const OUTPUT_LIMIT = 2000;

const points = (s) => [...s].length;
// oneLine: a constraint input is one line; a forged POST with line breaks gets spaces instead.
const oneLine = (s) => normalizeBriefText(String(s ?? "").replace(/[\r\n\u2028\u2029]+/g, " ")).trim();

// ---------- the look (studio product looks --json) ----------

const WORD = /^[a-z]{1,20}$/;
/** readLooks(result) -> { state: "ok", repo, characters, free } | { state: "several-repos" } | { state: "error", message } */
export function readLooks(result) {
  if (!result || result.timedOut) return { state: "error", message: "The studio command did not answer in time." };
  let data = null;
  try {
    data = JSON.parse(String(result.stdout ?? ""));
  } catch {
    data = null;
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) return { state: "error", message: "The studio command did not return the design system's characters and accents." };
  if (data.ok !== true && data.code === "several-repos") return { state: "several-repos" };
  if (data.ok !== true) return { state: "error", message: typeof data.message === "string" ? clean(data.message).slice(0, 500) : "The design system's characters and accents could not be read." };
  const words = (v) => (Array.isArray(v) ? v.filter((x) => typeof x === "string" && WORD.test(x)).slice(0, 50) : []);
  const characters = words(data.characters);
  if (result.code !== 0 || !characters.length) return { state: "error", message: "The studio command did not return the design system's characters and accents." };
  return { state: "ok", repo: typeof data.repo === "string" ? data.repo.slice(0, 200) : "", characters, free: words(data.free) };
}

// ---------- reading and checking the form ----------

const FIELD_NAMES = ["name", ...TEXT_FIELDS.map(([k]) => k), "c_time", "c_spend", "c_currency", "c_collect", "c_never", "c_other", "c_ruled", "character", "accent"];

/** formValues(form): the submitted values as strings (for checking and for showing them again). */
export function formValues(form) {
  const v = Object.fromEntries(FIELD_NAMES.map((k) => [k, String(form.get(k) ?? "")]));
  v.platforms = form.getAll("platform").map(String).filter((p) => PLATFORMS.some(([k]) => k === p)).slice(0, MAX_PLATFORMS);
  return v;
}

/** composeConstraints(v) -> the Constraints section text from the small inputs (empty when none is set). */
export function composeConstraints(v) {
  const lines = [];
  const time = oneLine(v.c_time);
  if (time) lines.push(`- Time: ${time}`);
  if (v.c_spend) lines.push(`- Monthly spend limit: ${v.c_spend} ${v.c_currency}`);
  const collect = oneLine(v.c_collect);
  if (collect) lines.push(`- Data that may be collected: ${collect}`);
  const never = oneLine(v.c_never);
  if (never) lines.push(`- Data that must not be collected: ${never}`);
  const other = oneLine(v.c_other);
  const names = v.platforms.filter((p) => p !== "other").map((p) => PLATFORMS.find(([k]) => k === p)[1]);
  if (v.platforms.includes("other") || other) names.push(other ? `other (${other})` : "other");
  if (names.length) lines.push(`- Platforms: ${names.join(", ")}`);
  const ruled = oneLine(v.c_ruled);
  if (ruled) lines.push(`- Ruled out: ${ruled}`);
  return lines.join("\n");
}

/**
 * checkForm(v, looks, templates) -> { errors: [{ field, message }], name, character, accent, brief }.
 * brief is the JSON object for --brief-stdin (lib keys only). The lib checks it again; this only mirrors it.
 */
export function checkForm(v, looks, templates = TEMPLATES) {
  const errors = [];
  const err = (field, message) => errors.push({ field, message });
  const name = v.name.trim();
  if (!name) err("name", "Enter a name for the product.");
  else {
    const bad = validateName(name);
    if (bad) err("name", `The name is not allowed: ${bad}.`);
  }
  const brief = {};
  for (const [key] of TEXT_FIELDS) {
    const text = normalizeBriefText(v[key]);
    if (points(text) > BRIEF_LIMITS.field) err(key, `${BRIEF_FIELDS[key]} has ${points(text)} characters. Shorten it to ${BRIEF_LIMITS.field} or fewer.`);
    else if (text) brief[key] = text;
  }
  if (!brief.what && !errors.some((e) => e.field === "what")) err("what", "Write what the product is, in a sentence or two.");
  const labels = { c_time: "Time", c_collect: "Data that may be collected", c_never: "Data that must not be collected", c_other: "The other platform", c_ruled: "Ruled out" };
  for (const [key, max] of Object.entries(CONSTRAINT_LIMITS)) {
    const n = points(oneLine(v[key]));
    if (n > max) err(key, `${labels[key]} has ${n} characters. Shorten it to ${max} or fewer.`);
  }
  if (v.c_spend && !SPEND_RE.test(v.c_spend)) err("c_spend", "Enter the monthly spend limit as a number, for example 50 or 49.99, or leave it empty.");
  if (!CURRENCIES.includes(v.c_currency)) err("c_currency", "Choose a currency from the list.");
  if (v.platforms.includes("other") && !oneLine(v.c_other)) err("c_other", "Name the other platform, or untick Other.");
  const looksOk = looks?.state === "ok";
  if (v.character !== PRODUCT_LEAD && !(looksOk && looks.characters.includes(v.character))) err("character", "Choose a character from the list, or let the Product Lead suggest one.");
  if (v.accent !== PRODUCT_LEAD && !(looksOk && looks.free.includes(v.accent))) err("accent", "Choose a free accent from the list, or let the Product Lead suggest one. Another product may have taken this one.");
  if (!errors.length) {
    const constraints = composeConstraints(v);
    if (constraints) brief.constraints = constraints;
    // The lib's own renderer, so a brief this form accepts is one product new accepts.
    try {
      const template = render(readFileSync(join(templates, "brief.md"), "utf8"), { title: titleOf(name), date: "2000-01-01" });
      briefFromInput(JSON.stringify(brief), template);
    } catch (e) {
      err("what", `The brief was not accepted: ${clean(e.message).slice(0, 300)}`);
    }
  }
  return { errors, name, character: v.character || undefined, accent: v.accent || undefined, brief };
}

/** newArgs({ name, character, accent }): the argument list for studio (no shell): product new ... --brief-stdin. */
export const newArgs = ({ name, character, accent }) => ["product", "new", name, ...(character ? ["--character", character] : []), ...(accent ? ["--accent", accent] : []), "--brief-stdin"];

// ---------- studio's answer ----------

// clean: printable text only (no control characters except line breaks), the home folder as ~.
export const clean = (s) => homeAsTilde(String(s ?? ""), process.env.HOME).replace(/[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u061c\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/g, "");

/** createdFrom(name, stdout) -> the kickoff worktree's path from `create  worktree <path> on product/<name>-kickoff ...`, or null. */
export function createdFrom(name, stdout) {
  if (!NAME_RE.test(name)) return null;
  const branch = `product/${name}-kickoff`;
  for (const line of String(stdout ?? "").split("\n")) {
    const at = line.lastIndexOf(` on ${branch} from origin/`);
    if (!line.startsWith("create  worktree /") || at < 0) continue;
    const path = line.slice("create  worktree ".length, at);
    if (path.endsWith(`/.claude/worktrees/product-${name}`) && !/[\u0000-\u001f\u007f]/.test(path) && path.length <= 1024) return path;
  }
  return null;
}

/** failureFrom(r) -> { message, output }: studio's own reason (its "refused:" or usage line), and the output, capped. */
export function failureFrom(r) {
  const all = clean(`${r.stderr ?? ""}\n${r.stdout ?? ""}`).trim();
  const reason = all.split("\n").find((l) => /^refused: /.test(l)) ?? (r.code === 2 ? all.split("\n").find((l) => l.trim()) : null);
  const message = r.timedOut
    ? "Creating the product took too long and was stopped. It may have been created in part."
    : reason
      ? `studio product new said: ${reason.replace(/^refused: /, "").slice(0, 600)}`
      : `studio product new did not finish (exit ${Number.isInteger(r.code) ? r.code : "unknown"}).`;
  const output = all.length > OUTPUT_LIMIT ? `…${all.slice(-OUTPUT_LIMIT)}` : all;
  return { message, output };
}

/** productLeadCommand(ctx, result): the next step after a product was created, as the Director types it. */
export const productLeadCommand = (ctx, result) => cliCommand(ctx, `product start ${result.name}`);

// ---------- the page ----------

const fid = (k) => `f-${k}`;
// Inputs whose answer is a few words: sized to their content, not the column.
const SHORT = new Set(["c_time", "c_other"]);

function errorSummary(errors) {
  if (!errors.length) return "";
  const items = errors.map((e) => `<li><a class="ob-link" href="#${esc(fid(e.field))}">${esc(e.message)}</a></li>`).join("");
  return `<div class="ob-callout ob-callout--danger studio-brief__summary" role="alert" tabindex="-1" id="error-summary" autofocus aria-labelledby="error-summary-h">${icon("fail")}<p class="ob-callout__title" id="error-summary-h">${errors.length === 1 ? "There is a problem" : `There are ${errors.length} problems`}</p><div class="ob-callout__text studio-callout__body"><ul class="studio-brief__errors">${items}</ul></div></div>`;
}

// aria: aria-describedby (hint, then error) and aria-invalid for a field.
function aria(k, errors, hint = true) {
  const e = errors.find((x) => x.field === k);
  const ids = [hint ? `${fid(k)}-hint` : "", e ? `${fid(k)}-error` : ""].filter(Boolean).join(" ");
  return `${ids ? ` aria-describedby="${ids}"` : ""}${e ? ' aria-invalid="true"' : ""}`;
}
const fieldError = (k, errors) => {
  const e = errors.find((x) => x.field === k);
  return e ? `<p class="ob-field__error" id="${fid(k)}-error">${icon("fail", "sm")}${esc(e.message)}</p>` : "";
};

function textArea(k, help, rows, v, errors, { required = false } = {}) {
  return `<div class="ob-field">
<label class="ob-field__label" for="${fid(k)}">${esc(BRIEF_FIELDS[k])}${required ? "" : ' <span class="ob-field__optional">(optional)</span>'}</label>
<textarea class="ob-textarea" id="${fid(k)}" name="${k}" rows="${rows}" autocomplete="off"${required ? " required" : ""}${aria(k, errors)}>
${esc(v[k])}</textarea>
<p class="ob-field__hint" id="${fid(k)}-hint">${esc(help)} Up to ${BRIEF_LIMITS.field} characters.</p>
${fieldError(k, errors)}</div>`;
}

function textInput(k, label, help, v, errors, extra = "") {
  const max = CONSTRAINT_LIMITS[k];
  return `<div class="ob-field">
<label class="ob-field__label" for="${fid(k)}">${esc(label)} <span class="ob-field__optional">(optional)</span></label>
<input class="ob-input${SHORT.has(k) ? " studio-brief__short" : ""}" type="text" id="${fid(k)}" name="${k}" value="${esc(v[k])}"${max ? ` maxlength="${max}"` : ""} autocomplete="off"${extra}${aria(k, errors)}>
<p class="ob-field__hint" id="${fid(k)}-hint">${esc(help)}${max ? ` Up to ${max} characters.` : ""}</p>
${fieldError(k, errors)}</div>`;
}

function selectBox(k, options, value, errors) {
  const opts = options.map(([val, label]) => `<option value="${esc(val)}"${val === value ? " selected" : ""}>${esc(label)}</option>`).join("");
  return `<span class="ob-select"><select id="${fid(k)}" name="${k}"${aria(k, errors)}>${opts}</select></span>`;
}

const EMPTY = Object.freeze({ ...Object.fromEntries(FIELD_NAMES.map((k) => [k, ""])), c_currency: CURRENCIES[0], platforms: [] });

function lookFields(looks, v, errors) {
  if (looks?.state !== "ok") return "";
  const characters = [[PRODUCT_LEAD, "Let the Product Lead suggest"], ...looks.characters.map((c) => [c, c])];
  // An accent the Director chose that is no longer free stays out of the list; the error says why.
  const accents = [[PRODUCT_LEAD, "Let the Product Lead suggest"], ...looks.free.map((a) => [a, a])];
  return `<p class="ob-text-secondary">The design system's character and accent for the product's screens. One accent per product, so only the free ones are listed. What you leave to the Product Lead, it asks you with its first questions.</p>
<div class="studio-brief__pair">
<div class="ob-field"><label class="ob-field__label" for="${fid("character")}">Character</label>${selectBox("character", characters, v.character, errors)}<p class="ob-field__hint" id="${fid("character")}-hint">How the product feels: ${esc(looks.characters.join(", "))}.</p>${fieldError("character", errors)}</div>
<div class="ob-field"><label class="ob-field__label" for="${fid("accent")}">Accent</label>${selectBox("accent", accents, v.accent, errors)}<p class="ob-field__hint" id="${fid("accent")}-hint">${looks.free.length ? `Free accents: ${esc(looks.free.join(", "))}.` : "No accent is free; the Product Lead asks you."}</p>${fieldError("accent", errors)}</div>
</div>`;
}

function constraintFields(v, errors) {
  const platforms = PLATFORMS.map(([k, label]) => `<label class="ob-checkbox"><input type="checkbox" id="${fid(`platform-${k}`)}" name="platform" value="${k}"${v.platforms.includes(k) ? " checked" : ""}> ${esc(label)}</label>`).join("");
  return `<fieldset class="ob-fieldset studio-brief__group" aria-describedby="${fid("constraints")}-hint">
<legend class="studio-brief__legend">${esc(BRIEF_FIELDS.constraints)} <span class="ob-field__optional">(optional)</span></legend>
<p class="ob-field__hint" id="${fid("constraints")}-hint">Each answer becomes one line of the Constraints section. Leave out what you have not decided.</p>
${textInput("c_time", "Time", "When it should be ready, for example a first version in six weeks.", v, errors)}
<div class="ob-field">
<span class="ob-field__label" id="${fid("spend")}-label">Monthly spend limit <span class="ob-field__optional">(optional)</span></span>
<div class="studio-brief__money" role="group" aria-labelledby="${fid("spend")}-label">
<label class="ob-visually-hidden" for="${fid("c_spend")}">Amount per month</label>
<input class="ob-input" type="text" inputmode="decimal" id="${fid("c_spend")}" name="c_spend" value="${esc(v.c_spend)}" maxlength="10" pattern="[0-9]{1,7}([.][0-9]{1,2})?" autocomplete="off"${aria("c_spend", errors)}>
<label class="ob-visually-hidden" for="${fid("c_currency")}">Currency</label>
${selectBox("c_currency", CURRENCIES.map((c) => [c, c]), v.c_currency, errors)}
</div>
<p class="ob-field__hint" id="${fid("c_spend")}-hint">The most the product may cost to run each month (hosting, services). A number, for example 50.</p>
${fieldError("c_spend", errors)}${fieldError("c_currency", errors)}</div>
${textInput("c_collect", "Data that may be collected", "For example email addresses and the items people add.", v, errors)}
${textInput("c_never", "Data that must not be collected", "For example location, contacts, payment details.", v, errors)}
<fieldset class="ob-fieldset">
<legend class="ob-field__label">Platforms <span class="ob-field__optional">(optional)</span></legend>
<div class="studio-brief__checks">${platforms}</div>
</fieldset>
${textInput("c_other", "Other platform", "Only when Other is ticked, for example smart TV.", v, errors)}
${textInput("c_ruled", "Ruled out", "Anything that is out of the question for this product.", v, errors)}
</fieldset>`;
}

/**
 * newProductPage(ctx, { looks, values, errors, failure, status }): the form, empty or with the Director's values
 * (escaped) and the problems. failure: { message, output, commands: [[label, command]] } after studio refused or timed out.
 */
export function newProductPage(ctx, { looks, values = EMPTY, errors = [], failure = null } = {}) {
  const v = { ...EMPTY, ...values };
  const above = `<nav class="ob-breadcrumb" aria-label="Breadcrumb"><ol class="ob-breadcrumb__list"><li class="ob-breadcrumb__item"><a href="/products">Products</a></li><li class="ob-breadcrumb__item" aria-current="page">New product</li></ol></nav>`;
  const head = titlebar("New product", "", "Write the brief for a new product. The studio prepares the product's own working copy with this brief, then you start the Product Lead.", above);
  let notice = "";
  if (looks?.state === "several-repos") {
    notice = callout("info", "More than one product repository is managed", "The Console cannot tell which repository the product belongs to. Create it in a terminal, naming the repository:", {
      role: "status",
      extra: codeBlock(cliCommand(ctx, "product new NAME --repo OWNER/NAME"), { label: "Start a product" }),
    });
  } else if (looks?.state !== "ok") {
    notice = callout("danger", "The product repository could not be read", looks?.message ?? "The design system's characters and accents are not available.", {
      role: "alert",
      extra: `<p>The form needs them. To see why, run:</p>${codeBlock(cliCommand(ctx, "product looks"), { label: "See why in a terminal" })}`,
    });
  }
  if (notice) return layout({ title: "New product", current: "products", body: `${head}\n${notice}`, ctx });
  const fail = failure
    ? callout("danger", "The product was not created", failure.message, {
        role: errors.length ? "" : "alert",
        extra: `${failure.commands.map(([label, c]) => codeBlock(c, { label })).join("")}${failure.output ? `<details class="studio-brief__output"><summary>What studio printed</summary><pre class="ob-code__pre"><code>${esc(failure.output)}</code></pre></details>` : ""}`,
      })
    : "";
  const [first, ...rest] = TEXT_FIELDS;
  const body = `${head}
${errorSummary(errors)}${fail}
<form class="studio-brief" method="post" action="${NEW_PRODUCT}" data-draft="${NEW_PRODUCT}"${errors.length || failure ? " data-draft-server" : ""} data-busy="Creating" aria-labelledby="brief-form-h">
<input type="hidden" name="csrf" value="${esc(ctx.csrf)}">
<h2 class="ob-visually-hidden" id="brief-form-h">The brief</h2>
<section class="ob-card ob-card__body studio-brief__card" aria-labelledby="brief-name-h">
<h2 id="brief-name-h">Name</h2>
<div class="ob-field">
<label class="ob-field__label" for="${fid("name")}">Product name</label>
<input class="ob-input" type="text" id="${fid("name")}" name="name" value="${esc(v.name)}" required minlength="2" maxlength="32" pattern="[a-z0-9]([a-z0-9\\-]{0,30}[a-z0-9])" autocomplete="off" autocapitalize="none" autocorrect="off" spellcheck="false"${aria("name", errors)}>
<p class="ob-field__hint" id="${fid("name")}-hint">2 to 32 characters: lowercase letters, digits and single hyphens, starting and ending with a letter or digit, for example <code>meal-plan</code>. It names the folders and the branch, and cannot be changed later.</p>
${fieldError("name", errors)}</div>
</section>
<section class="ob-card ob-card__body studio-brief__card" aria-labelledby="brief-text-h">
<h2 id="brief-text-h">The brief</h2>
<p class="ob-text-secondary">A few lines per heading is enough. The Product Lead reads it, asks you every question it has in one batch, and writes down what it assumes. Only the first one is needed.</p>
${textArea(first[0], first[1], first[2], v, errors, { required: true })}
${rest.slice(0, 3).map(([k, h, r]) => textArea(k, h, r, v, errors)).join("\n")}
${constraintFields(v, errors)}
${textArea(rest[3][0], rest[3][1], rest[3][2], v, errors)}
</section>
<section class="ob-card ob-card__body studio-brief__card" aria-labelledby="brief-look-h">
<h2 id="brief-look-h">Look</h2>
${lookFields(looks, v, errors)}
</section>
<div class="studio-brief__actions">
<button type="submit" class="ob-button ob-button--primary">Create product</button>
<a class="ob-button ob-button--secondary" href="/products">Cancel</a>
<p class="ob-field__hint">Creating takes up to a minute: it checks the repository against GitHub and prepares the working copy. Nothing is committed or pushed.</p>
</div>
</form>`;
  return layout({ title: errors.length || failure ? "Problem: New product" : "New product", current: "products", body, ctx });
}

/** failureCommands(ctx, args, timedOut): what to run in a terminal after a failure (the name is already valid). */
export function failureCommands(ctx, { name, character, accent }, timedOut) {
  const create = cliCommand(ctx, `product new ${name}${character ? ` --character ${character}` : ""}${accent ? ` --accent ${accent}` : ""}`);
  return timedOut
    ? [["See whether it was created", cliCommand(ctx, `product status ${name}`)], ["Or create it in a terminal, then fill in brief.md there", create]]
    : [["Or create it in a terminal, then fill in brief.md there", create]];
}

/** createdPage(ctx, result): the product exists and its brief is filled; the next step as a command to copy. */
export function createdPage(ctx, result) {
  const above = `<nav class="ob-breadcrumb" aria-label="Breadcrumb"><ol class="ob-breadcrumb__list"><li class="ob-breadcrumb__item"><a href="/products">Products</a></li><li class="ob-breadcrumb__item" aria-current="page">New product</li></ol></nav>`;
  if (!result) {
    const body = `${titlebar("New product", "", "", above)}
${callout("info", "This result is no longer here", "The Console keeps the result of a new product for an hour, until it restarts. Your products and their next steps are on the Products page.", { role: "status" })}
<p><a class="ob-button ob-button--primary" href="/products">Your products</a></p>`;
    return layout({ title: "New product", current: "products", body, ctx });
  }
  const body = `${titlebar(`${result.name} is ready for the Product Lead`, "", "", above)}
<span data-draft-clear="${NEW_PRODUCT}" hidden></span>
${callout("success", "Product created", `The working copy of ${result.name} is ready, with your brief in docs/products/${result.name}/brief.md. Nothing was committed or pushed.`, { role: "status" })}
<section class="ob-card ob-card__body ob-stack studio-brief__next" aria-labelledby="next-h">
<h2 id="next-h">Next: start the Product Lead</h2>
<p>Start planning runs the Product Lead in the background, in the product's working copy, with the studio's permission allowlist; the Product Lead reads your brief and sends you its questions. A new working copy first asks Claude Code's folder-trust question: attach once and answer it (the product's card on the Products page shows the command).</p>
<form method="post" action="${PRODUCT_LEAD_START}"><input type="hidden" name="csrf" value="${esc(ctx.csrf ?? "")}"><input type="hidden" name="name" value="${esc(result.name)}"><button type="submit" class="ob-button ob-button--primary">Start planning</button></form>
<p>Or start it in a terminal on this machine, attached to it:</p>
${codeBlock(productLeadCommand(ctx, result), { label: "Start the Product Lead" })}
${result.worktree ? "" : `<p>The studio did not say where the working copy is. This command shows it:</p>${codeBlock(cliCommand(ctx, `product status ${result.name}`), { label: "Find the working copy" })}`}
<p class="ob-text-secondary">To read or add to the brief first, open <code>docs/products/${esc(result.name)}/brief.md</code> in that folder.</p>
</section>
<p class="ob-cluster"><a class="ob-button ob-button--secondary" href="/products">See it in Products</a><a class="ob-link" href="${NEW_PRODUCT}">Start another product</a></p>`;
  return layout({ title: `${result.name} created`, current: "products", body, ctx });
}
