// Studio Console pages: server-rendered HTML on the OneBit Forward design system.
// Every dynamic value goes through esc(). No inline script or style (CSP default-src 'self').
import { esc, plural, icon, badge, codeBlock, callout, emptyState, toast, STATUS, VENDOR } from "./ui.js";
import { onCleanMain, friendlyDate } from "./harness-status.js";
import { control, controlKind, confirmText } from "./settings-controls.js";
import { agoText, fixParts, renderFix, catalogueEntry } from "./health-ui.js";

export { esc, plural, fixParts, renderFix, catalogueEntry };

export const APP = "Studio Console";

// The menu after Health and its areas. Health's sub-entries come from the status board (data, not code).
const NAV = [
  ["/questions", "questions", "Questions", "info"],
  ["/settings", "settings", "Settings", "menu"],
  ["/architecture", "architecture", "Architecture", "monitor"],
  ["/design-system", "design-system", "Design system", "mark"],
];

// shellQuote: a path as one shell word (only when it needs quoting).
export function shellQuote(s) {
  return /^[A-Za-z0-9_./~+-]+$/.test(s) ? s : `'${String(s).replace(/'/g, "'\\''")}'`;
}

// cliCommand ARGS: a studio command that works when pasted into any terminal on this machine.
export const cliCommand = (ctx, args) => `${(ctx && ctx.cli) || "bin/studio"} ${args}`;

// The light / dark / system choice (the design system's segmented control), in the sidebar only.
// Shown once app.js runs. On narrow screens the words are hidden and the icons stay (labels remain for screen readers).
export function themeControl(name) {
  const opt = (value, label, ic) =>
    `<label class="ob-segmented__option"><input type="radio" name="${name}" value="${value}"${value === "system" ? " checked" : ""}><span>${icon(ic, "sm")}<span class="studio-theme__label">${label}</span></span></label>`;
  return `<fieldset class="ob-segmented studio-theme" data-theme-control hidden>
<legend>Colour mode</legend>
${opt("light", "Light", "sun")}${opt("dark", "Dark", "moon")}${opt("system", "System", "monitor")}
</fieldset>`;
}

// checkoutBanner: a warning on every page while the harness checkout is not a clean main.
export function checkoutBanner(harness, ctx = {}) {
  if (!harness || onCleanMain(harness)) return "";
  const where = harness.branch ? `branch ${harness.branch}` : "an unknown branch";
  const changes = harness.clean === false ? " with local changes" : harness.clean === null ? " (local changes unknown)" : "";
  const command = ctx.repoCommand ? `cd ${ctx.repoCommand} && git switch main && bin/studio update` : `git switch main && ${cliCommand(ctx, "update")}`;
  return callout(
    "warning",
    "The studio folder is not on a clean main",
    `It is on ${where}${changes}. The Console and the channel run the code in this folder, so they now run code that has not been reviewed and merged. Switch back to main, and develop in a separate worktree.`,
    { role: "status", extra: codeBlock(command, { label: "Switch back to main" }) },
  );
}

export function versionText(harness) {
  if (!harness || !harness.commit) return "Version unknown";
  return `Version ${harness.commit}, ${friendlyDate(harness.date)}`;
}

// ---------- the menu's status indicators ----------

// Icon shape and hidden words carry the status, not colour alone. "Needs you" is amber (warn).
const IND = {
  pass: ["pass", "all good"],
  warn: ["warn", "needs attention"],
  fail: ["fail", "failing"],
  unknown: ["info", "status unknown"],
};
const indStatus = (s) => (Object.hasOwn(IND, s) ? s : "unknown");

// areaTitle: the status in words with the age of the result, for the indicator's title text.
export function areaTitle(area, now = Date.now()) {
  if (!area || area.state === "missing") return "Not checked yet";
  const ago = agoText(area.at, now);
  if (area.state === "error") return `The last check did not finish (${ago})`;
  if (area.state === "stale") return `Out of date: last checked ${ago}`;
  return `${IND[indStatus(area.status)][1].replace(/^./, (c) => c.toUpperCase())}, checked ${ago}`;
}

export function indicator(status, title) {
  const s = indStatus(status);
  return `<span class="studio-ind" data-status="${s}" title="${esc(title)}">${icon(IND[s][0], "sm")}<span class="ob-visually-hidden">, ${IND[s][1]}</span></span>`;
}

const DEFAULT_VIEW = { areas: [{ key: "machine", label: "This machine", href: "/health/machine", state: "missing", status: "unknown", at: null }], overall: "unknown", now: 0 };

// navInner: the menu inside <nav>. app.js swaps it after a re-check, so the indicators update in place.
export function navInner(current = "", view = DEFAULT_VIEW) {
  const v = view && Array.isArray(view.areas) ? view : DEFAULT_VIEW;
  const now = v.now || Date.now();
  const cur = (key) => (current === key ? ' aria-current="page"' : "");
  const known = v.areas.filter((a) => a.state !== "missing" && a.state !== "error");
  const overallTitle = known.length ? `Whole system: ${IND[indStatus(v.overall)][1]}` : "Not checked yet";
  const subs = v.areas
    .map((a) => `<li><a class="ob-nav__link studio-subnav__link" href="${esc(a.href)}"${cur(`health:${a.key}`)} data-slow>${esc(a.label)}${indicator(a.status, areaTitle(a, now))}</a></li>`)
    .join("\n");
  const rest = NAV.map(([href, key, label, ic]) => `<li><a class="ob-nav__link" href="${href}"${cur(key)}>${icon(ic)}${label}</a></li>`).join("\n");
  return `<p class="ob-nav__heading">Studio</p>
<ul class="ob-nav">
<li class="studio-nav-health"><a class="ob-nav__link" href="/health"${cur("health")}>${icon("check")}Health${indicator(v.overall, overallTitle)}</a>
<ul class="ob-nav studio-subnav" aria-label="Health areas">
${subs}
</ul></li>
${rest}
</ul>`;
}

const LOADING = `<template id="studio-loading"><div class="studio-loading" aria-hidden="true">
<span class="ob-skeleton ob-skeleton--text" aria-hidden="true"></span><span class="ob-skeleton ob-skeleton--block" aria-hidden="true"></span><span class="ob-skeleton ob-skeleton--block" aria-hidden="true"></span><span class="ob-skeleton ob-skeleton--text" aria-hidden="true"></span>
</div></template>`;

const CONFIRM_DIALOG = `<dialog class="ob-dialog" id="confirm-dialog" aria-labelledby="confirm-title" aria-describedby="confirm-body">
<form method="dialog">
<div class="ob-dialog__icon">${icon("warn")}</div>
<h2 class="ob-dialog__title" id="confirm-title">Change this setting?</h2>
<p class="ob-dialog__body" id="confirm-body"></p>
<div class="ob-dialog__actions"><button type="submit" class="ob-button ob-button--secondary" value="cancel">Cancel</button><button type="submit" class="ob-button ob-button--primary" value="confirm">Save</button></div>
</form>
</dialog>`;

// layout: the app shell with the sidebar navigation. `css` adds page stylesheets (served files only).
export function layout({ title, current, body, nav = true, ctx = {}, css = [], dialog = false }) {
  const sidebar = nav
    ? `<aside class="ob-sidebar">
<a class="ob-brand" href="/health"><span class="ob-brand__mark">${icon("mark")}</span>${APP}</a>
<nav aria-label="Console" data-studio-nav>
${navInner(current, ctx.status)}
</nav>
${themeControl("theme")}
<p class="ob-sidebar__footer">${esc(versionText(ctx.harness))}</p>
</aside>`
    : `<header class="ob-sidebar studio-bare"><span class="ob-brand"><span class="ob-brand__mark">${icon("mark")}</span>${APP}</span></header>`;
  return `<!doctype html>
<html lang="en" data-character="crisp" data-accent="graphite">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="color-scheme" content="light dark">
<title>${esc(title)} - ${APP}</title>
<link rel="icon" href="/favicon.svg">
<script src="${VENDOR}/theme-init.js"></script>
<link rel="stylesheet" href="${VENDOR}/design-system.css">
<link rel="stylesheet" href="${VENDOR}/csp-masks.css">
<link rel="stylesheet" href="/console.css">
${css.map((c) => `<link rel="stylesheet" href="${esc(c)}">`).join("\n")}
<script src="/app.js" defer></script>
</head>
<body>
<a class="studio-skip" href="#main">Skip to content</a>
<div class="ob-shell studio-shell">
<div class="ob-shell__layout">
${sidebar}
<main class="ob-shell__main studio-main" id="main" tabindex="-1">
${nav ? checkoutBanner(ctx.harness, ctx) : ""}
${body}
</main>
</div>
</div>
<div class="ob-toast-region" role="status">${toast(ctx.toast)}</div>
<p class="ob-visually-hidden" aria-live="polite" data-announce></p>
${LOADING}
${dialog ? CONFIRM_DIALOG : ""}
</body>
</html>
`;
}

// titlebar: the page heading and (trusted HTML) actions. `above` is trusted HTML before the heading (a breadcrumb).
export const titlebar = (title, actions = "", lead = "", above = "") =>
  `<div class="studio-titlebar"><div class="studio-titlebar__text">${above}<h1 class="studio-title">${esc(title)}</h1>${lead ? `<p class="ob-text-secondary">${esc(lead)}</p>` : ""}</div>${actions ? `<div class="ob-cluster studio-titlebar__actions">${actions}</div>` : ""}</div>`;

// recheckForm: a protected POST with the CSRF token. app.js runs it in place (fetch) with a spinner;
// without script it posts and the page reloads. `fields` are extra hidden fields (fixed names, escaped values).
export const recheckForm = (action, csrf, { fields = {}, label = "Re-check", primary = true, inPlace = false } = {}) =>
  `<form method="post" action="${esc(action)}" data-busy="Checking"${inPlace ? " data-recheck" : ""}><input type="hidden" name="csrf" value="${esc(csrf)}">${Object.entries(fields)
    .map(([k, v]) => `<input type="hidden" name="${esc(k)}" value="${esc(v)}">`)
    .join("")}<button type="submit" class="ob-button ${primary ? "ob-button--primary" : "ob-button--secondary"}">${esc(label)}</button></form>`;

// versionCard: the compact version card for the title row of This machine. It stays one line in every
// state: "Version <sha>, <date>" and a badge. When an update is available it adds a small "How to
// update" control; the command itself is in versionUpdate, below the title row, so the card never grows
// and Re-check keeps its place.
export const UPDATE_ID = "studio-update";
const updateAvailable = (harness) => Boolean(harness) && typeof harness.behind === "number" && harness.behind > 0;
export function versionCard(harness) {
  const v = esc(versionText(harness));
  let state;
  if (!harness || harness.behind === null || harness.behind === undefined) {
    state = `<span title="The Console could not compare this checkout with main.">${badge("info", "Update status unknown")}</span>`;
  } else if (updateAvailable(harness)) {
    // Without script this is a link to the section (shown with :target); app.js makes it a disclosure button.
    state = `${badge("warn", "Update available")}<a class="ob-button ob-button--ghost ob-button--sm studio-version__how" href="#${UPDATE_ID}" aria-controls="${UPDATE_ID}" data-disclose>How to update</a>`;
  } else {
    state = `<span title="Matches main as of the last fetch.">${badge("pass", "Up to date")}</span>`;
  }
  return `<section class="ob-card studio-version" aria-labelledby="version-h">
<h2 class="ob-visually-hidden" id="version-h">Studio version</h2>
<p class="studio-version__line">${v}</p>${state}
</section>`;
}

// versionUpdate: the update command with Copy, full width below the title row. Closed until "How to
// update" is used; empty when there is nothing to update.
export function versionUpdate(harness, ctx = {}) {
  if (!updateAvailable(harness)) return "";
  return `<section class="ob-card ob-card__body ob-stack studio-update" id="${UPDATE_ID}" aria-labelledby="${UPDATE_ID}-h" data-update>
<h2 class="studio-update__h" id="${UPDATE_ID}-h">How to update</h2>
<p>${plural(harness.behind, "newer commit")} on main, as of the last fetch. Run:</p>${codeBlock(cliCommand(ctx, "update"), { label: "Update the studio" })}
</section>`;
}

// ---------- status and error pages ----------

export function unauthorizedPage(ctx = {}) {
  const body = `${titlebar("Open the Console link")}
${callout("info", "This page needs a session", "Open the link printed in the terminal where the Console is running. To start the Console, run:", { role: "alert", extra: codeBlock(cliCommand(ctx, "console"), { label: "Start Studio Console" }) })}`;
  return layout({ title: "Sign in needed", current: "", body, nav: false, ctx });
}

// statusPage: a small page for refused or unknown requests, with a way back to Health.
export function statusPage(title, message, ctx = {}, extra = "") {
  const body = `${titlebar(title)}
${callout("danger", title, message, { role: "alert", extra })}
<p><a class="ob-link" href="/health">Back to Health</a></p>`;
  return layout({ title, current: "", body, ctx });
}

// errorPage: something the Console needs did not answer. `command` shows how to see why, with Copy.
export function errorPage(title, message, ctx = {}, { command = "", retry = "/health/machine", current = "health:machine" } = {}) {
  const extra = command ? codeBlock(command, { label: "See why in a terminal" }) : "";
  const body = `${titlebar(title, `<a class="ob-button ob-button--secondary" href="${esc(retry)}">Try again</a>`)}
${callout("danger", title, message, { role: "alert", extra })}`;
  return layout({ title, current, body, ctx });
}

// ---------- settings ----------

function editableSetting(row, ctx, models) {
  const hint = `h-${row.key}`;
  const kind = controlKind(row, models);
  const confirm = confirmText(row);
  const notes = [];
  if (kind === "model-text") notes.push("Codex's model list was not found on this machine (models_cache.json in the Codex folder), so type a model name, or leave it empty.");
  if (kind === "timezone") notes.push("Start typing to search, for example Europe/Bucharest. Leave it empty to use the system time zone.");
  if (kind === "timerange") notes.push("Leave both empty to turn quiet hours off. Blockers and approvals still reach you.");
  const labelFor = kind === "timerange" ? "" : ` for="v-${esc(row.key)}"`;
  const label = kind === "timerange" ? `<p class="ob-field__label" id="l-${esc(row.key)}">${esc(row.description)}</p>` : `<label class="ob-field__label"${labelFor}>${esc(row.description)}</label>`;
  return `<li class="ob-card studio-setting">
<form method="post" action="/settings" class="ob-card__body studio-setting__form"${confirm ? ` data-confirm="${esc(confirm)}"` : ""}>
<input type="hidden" name="csrf" value="${esc(ctx.csrf)}"><input type="hidden" name="key" value="${esc(row.key)}">
<div class="ob-field"${kind === "timerange" ? ` role="group" aria-labelledby="l-${esc(row.key)}"` : ""}>
${label}
<div class="studio-setting__row">${control(row, { models, hint })}<button type="submit" class="ob-button ob-button--secondary">Save</button></div>
<p class="ob-field__hint" id="${esc(hint)}"><code>${esc(row.key)}</code> &middot; default ${row.default === "" ? "not set" : `<code>${esc(row.default)}</code>`}${notes.length ? `. ${esc(notes.join(" "))}` : ""}</p>
</div>
</form>
</li>`;
}

// terminalSetting: a security-relevant setting, shown read-only with why and how to change it.
function terminalSetting(row, ctx) {
  const how = row.key === "STUDIO_REPOS"
    ? `<p class="ob-text-secondary">Not editable here because it is security-relevant. Managed repositories change only from the terminal:</p>${codeBlock(cliCommand(ctx, "repo add owner/name"), { label: "Add a repository" })}${codeBlock(cliCommand(ctx, "repo remove owner/name"), { label: "Remove a repository" })}`
    : `<p class="ob-text-secondary">Not editable here because it is security-relevant. Set it from the terminal with this command:</p>${codeBlock(cliCommand(ctx, `config set ${row.key} VALUE`), { label: "Change this setting" })}`;
  return `<li class="ob-card studio-locked">
<header class="ob-card__header"><h3 class="ob-card__title"><code>${esc(row.key)}</code></h3>${badge("info", "Terminal only")}</header>
<div class="ob-card__body ob-stack">
<p>${esc(row.description)}</p>
<dl class="studio-values"><div><dt>Value</dt><dd><code>${row.value === "" ? "(empty)" : esc(row.value)}</code></dd></div><div><dt>Default</dt><dd><code>${row.default === "" ? "(empty)" : esc(row.default)}</code></dd></div></dl>
${how}
</div>
</li>`;
}

export function settingsPage(rows, ctx = {}, result = null, { models = null } = {}) {
  const editable = rows.filter((r) => r.cliOnly === false);
  const locked = rows.filter((r) => r.cliOnly !== false);
  const banner = result && !result.ok ? callout("danger", "Not saved", result.message, { role: "alert" }) : "";
  const body = `${titlebar("Settings", "", "Per-machine settings from studio config. Secrets are never kept here.")}
${banner}
<section class="studio-section" aria-labelledby="edit-h">
<h2 id="edit-h">Change here</h2>
${editable.length ? `<ul class="studio-settings">${editable.map((r) => editableSetting(r, ctx, models)).join("\n")}</ul>` : `<p class="ob-text-secondary">No setting can be changed here.</p>`}
</section>
<section class="studio-section" aria-labelledby="locked-h">
<h2 id="locked-h">Set from the terminal</h2>
<p class="ob-text-secondary">These settings are security-relevant, so they are changed only at this machine's terminal until the Console can verify who you are.</p>
<ul class="studio-locked-list">${locked.map((r) => terminalSetting(r, ctx)).join("\n")}</ul>
</section>`;
  return layout({ title: "Settings", current: "settings", body, ctx: { ...ctx, toast: result && result.ok ? result.message : ctx.toast }, dialog: true });
}

// ---------- questions ----------

// age SECONDS: short human age such as "5 min" or "3 h".
export function age(seconds) {
  const s = Number.isFinite(seconds) && seconds > 0 ? Math.floor(seconds) : 0;
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.floor(s / 60)} min`;
  if (s < 86400) return `${Math.floor(s / 3600)} h`;
  return `${Math.floor(s / 86400)} d`;
}

const KIND_LABEL = { question: "Question", blocker: "Blocker", approval: "Approval" };
const REF = /^Q-\d{1,9}$/;

function questionItem(q, ctx) {
  const kind = Object.hasOwn(KIND_LABEL, q.kind) ? q.kind : "question";
  const dashboardTier = q.tier === "dashboard";
  const ref = REF.test(String(q.ref)) ? String(q.ref) : "REF";
  const options = Array.isArray(q.options) && q.options.length
    ? `<div><h3 class="studio-check__h">Options</h3><ol class="studio-options">${q.options.map((o) => `<li>${esc(o)}</li>`).join("")}</ol></div>`
    : "";
  const how = dashboardTier
    ? `${callout("warning", "Approve at the Studio machine's terminal for now", "Type the reference again when asked, to confirm. Approving in the Console comes later. Telegram answers are not accepted for this question.", { extra: codeBlock(cliCommand(ctx, `answer set ${ref} ANSWER --source cli`), { label: "Approve or answer" }) })}`
    : `<p>Answer in Telegram with <code>${esc(ref)} &lt;answer&gt;</code>, or in a terminal:</p>${codeBlock(cliCommand(ctx, `answer set ${ref} VALUE --source cli`), { label: "Answer" })}`;
  const ago = age(q.ageSeconds);
  return `<li class="ob-card studio-question" data-kind="${kind}">
<header class="ob-card__header studio-question__head">${badge(kind === "question" ? "info" : "warn", KIND_LABEL[kind])}<h2 class="ob-card__title"><code>${esc(q.ref)}</code> ${esc(q.summary)}</h2></header>
<div class="ob-card__body ob-stack">
<p class="ob-text-secondary">Project <code>${esc(q.project)}</code> &middot; ${dashboardTier ? "Dashboard tier" : "Chat tier"} &middot; asked ${esc(ago)}${ago === "just now" ? "" : " ago"}</p>
${options}
${how}
</div>
</li>`;
}

export function questionsPage(list, ctx = {}) {
  const open = list.filter((q) => q && q.status === "open");
  const content = open.length === 0
    ? emptyState("No open questions", "When an agent needs a decision from you, it appears here and in Telegram.", "", "pass")
    : `<p class="ob-text-secondary" role="status">${open.length} open.</p><ul class="studio-questions">${open.map((q) => questionItem(q, ctx)).join("\n")}</ul>`;
  const body = `${titlebar("Questions", "", "Open questions from agents for the Product Director. Routine ones can be answered in Telegram; high-stakes ones only at the machine.")}
${content}`;
  return layout({ title: "Questions", current: "questions", body, ctx });
}

export { STATUS };

// ---------- design system ----------

export const GALLERY_URL = "/design-system/gallery";

// designSystemPage: the gallery inside the Console shell, as a same-origin frame of the gallery route.
// That route alone may be framed, and only by this origin (frame-ancestors 'self'; see server.js).
export function designSystemPage(ctx = {}, vendor = {}) {
  const commit = /^[0-9a-f]{40}$/.test(vendor.commit ?? "") ? vendor.commit.slice(0, 12) : "unknown";
  const version = /^\d+\.\d+\.\d+$/.test(vendor.version ?? "") ? vendor.version : "unknown";
  const body = `${titlebar("Design system", `<a class="ob-button ob-button--secondary" href="${GALLERY_URL}">Open full page</a>`)}
<p class="ob-text-secondary">The Console uses design system ${esc(version)}, which shows platform commit <code>${esc(commit)}</code>. Every token and component, in every character, accent and colour mode.</p>
<iframe class="studio-gallery" src="${GALLERY_URL}" title="Design system gallery" data-gallery></iframe>`;
  return layout({ title: "Design system", current: "design-system", body, ctx });
}
