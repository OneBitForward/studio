// Studio Console pages: server-rendered HTML on the OneBit Forward design system.
// Every dynamic value goes through esc(). No inline script or style (CSP default-src 'self').
import { docHref } from "./product-docs-view.js";
import { COSTS_ICON, PRODUCTS_ICON, esc, plural, icon, badge, codeBlock, callout, emptyState, toast, STATUS, VENDOR, SPRITE_HTML, ds } from "./ui.js";
import { onCleanMain, friendlyDate } from "./harness-status.js";
import { control, controlKind, confirmText } from "./settings-controls.js";
import { agoText, fixParts, renderFix, catalogueEntry } from "./health-ui.js";
import { DIRECTOR_CHANGES, directorOptions, effectiveTier, isDirectorChanges } from "../lib/director.js";
import { GATE_DEFS, bindingProblem, shortFingerprint } from "../lib/approval-record.js";
import { formatQuestion } from "../lib/question-format.js";
import { SPEND_LABEL, describeSpend, readSpend } from "../lib/spend.js";

export { esc, plural, fixParts, renderFix, catalogueEntry };

export const APP = "Studio Console";

// The menu has two groups. "Work" is what is used every day, in this order: Needs you (the Console's entry
// page, home-page.js), Products, Questions, Health (its sub-entries come from the status board: data, not
// code), Lessons, Costs. "Reference" is used now and then and sits at the bottom of the menu, above the theme switch.
export const HOME = "/";
const WORK_BEFORE_HEALTH = [
  ["/products", "products", "Products", "info"],
  ["/questions", "questions", "Questions", "info"],
];
// Lessons: right after Health, the last item of the Work group (search: a record to look things up in; no other
// menu entry uses it).
// Costs: after Lessons (its own coin symbol, swapped in by navMenu like Products).
const WORK_AFTER_HEALTH = [["/lessons", "lessons", "Lessons", "search"], ["/costs", "costs", "Costs", "info"]];
const REFERENCE = [
  ["/lifecycle", "lifecycle", "Product lifecycle", "help"],
  ["/architecture", "architecture", "Architecture", "monitor"],
  ["/design-system", "design-system", "Design system", "mark"],
  ["/settings", "settings", "Settings", "menu"],
];

// shellQuote: a path as one shell word (only when it needs quoting).
export function shellQuote(s) {
  return /^[A-Za-z0-9_./~+-]+$/.test(s) ? s : `'${String(s).replace(/'/g, "'\\''")}'`;
}

// cliCommand ARGS: a studio command that works when pasted into any terminal on this machine.
export const cliCommand = (ctx, args) => `${(ctx && ctx.cli) || "bin/studio"} ${args}`;

// The light / dark / system choice: the design system's theme switch (compact), in the sidebar only, wired
// by its theme-switch.js. The id is unique on the page and names the radio group. On narrow screens only
// the icons show (the words stay for screen readers). Without script the radios show but change nothing.
export const THEME_SWITCH_ID = "studio-theme";
export const themeControl = () => ds.themeSwitch({ id: THEME_SWITCH_ID });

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

// The design system's navigation status (ob-nav__status): an icon in the status colour with the status in
// words as its text alternative, never colour alone. "Needs you" is amber (warn).
const IND = {
  pass: ["ok", "all good"],
  warn: ["warn", "needs attention"],
  fail: ["fail", "failing"],
  unknown: ["unknown", "status unknown"],
};
const indStatus = (s) => (Object.hasOwn(IND, s) ? s : "unknown");

// areaTitle: the status in words with the age of the result (the indicator's text alternative).
export function areaTitle(area, now = Date.now()) {
  if (!area || area.state === "missing") return "Not checked yet";
  if (area.state === "checking") return "Checking now";
  const ago = agoText(area.at, now);
  if (area.state === "error") return `The last check did not finish (${ago})`;
  if (area.state === "stale" && area.error) return `Out of date: the last check did not finish, last result ${ago}`;
  if (area.state === "stale") return `Out of date: last checked ${ago}`;
  return `${IND[indStatus(area.status)][1].replace(/^./, (c) => c.toUpperCase())}, checked ${ago}`;
}

export const indicator = (status, title) => ds.navStatus(IND[indStatus(status)][0], title);

const DEFAULT_VIEW = { areas: [{ key: "machine", label: "This machine", href: "/health/machine", state: "missing", status: "unknown", at: null }], overall: "unknown", now: 0 };

// A same-origin menu link, or null when the design system refuses it (an area is then left out of the
// menu rather than breaking every page; repository names are validated long before they get here).
function menuHref(href) {
  try {
    return ds.safeHref(String(href), { external: false });
  } catch {
    return null;
  }
}

// needsCount: what the "Needs you" badge counts: open questions and Product Lead sessions waiting for input,
// each a count the server already holds (null: not known, counted as nothing). Repository needs are not
// counted: Health's status icons show them.
export function needsCount(needs) {
  const n = (v) => (Number.isSafeInteger(v) && v > 0 ? v : 0);
  return needs && typeof needs === "object" ? n(needs.questions) + n(needs.productLeads) : 0;
}

// withCount: the design system's count (ob-count, which its stylesheet places at the end of a menu link)
// put into the first menu link, which is "Needs you". The renderer has no slot for it, so the link is
// checked to be the expected one first: an upstream change to that markup fails here, not silently.
function withCount(html, count) {
  if (!count) return html;
  const start = html.indexOf(`<a class="ob-nav__link" href="${HOME}"`);
  const end = html.indexOf("</a>");
  if (start < 0 || end < start || html.indexOf("<a ") !== start) throw new Error("design system navigation markup changed");
  const badge = `<span class="ob-count" data-needs-count>${count}<span class="ob-visually-hidden"> waiting</span></span>`;
  return `${html.slice(0, end)}${badge}${html.slice(end)}`;
}

// navMenu: the whole <nav>, from the design system's nav() renderer. app.js replaces it after a re-check,
// so the indicators update in place. `needs` is the badge of "Needs you" (needsCount).
export function navMenu(current = "", view = DEFAULT_VIEW, needs = null) {
  const v = view && Array.isArray(view.areas) ? view : DEFAULT_VIEW;
  const now = v.now || Date.now();
  const known = v.areas.filter((a) => a.state !== "missing" && a.state !== "error" && a.state !== "checking");
  const children = v.areas
    .map((a) => ({ a, href: menuHref(a.href) }))
    .filter((x) => x.href !== null)
    .map(({ a, href }) => ({ href, label: String(a.label ?? ""), current: current === `health:${a.key}`, status: IND[indStatus(a.status)][0], statusLabel: areaTitle(a, now) }))
    .filter((c) => c.label !== "");
  const health = {
    href: "/health",
    label: "Health",
    icon: "check",
    current: current === "health",
    status: known.length ? IND[indStatus(v.overall)][0] : "unknown",
    statusLabel: known.length ? `Whole system: ${IND[indStatus(v.overall)][1]}` : "Not checked yet",
    ...(children.length ? { children } : {}),
  };
  const home = { href: HOME, label: "Needs you", icon: "user", current: current === "home" };
  const work = [home, ...WORK_BEFORE_HEALTH.map(item), health, ...WORK_AFTER_HEALTH.map(item)];
  // One <nav> with two lists: the design system renders the first; the Reference group (a label and a list,
  // pushed to the bottom of the menu by console.css) closes it.
  const top = ds.nav({ label: "Console", heading: "Work", items: work });
  const reference = `<div class="studio-nav__ref"><p class="ob-nav__heading">Reference</p><ul class="ob-nav">${REFERENCE.map((r) => ds.navItem(item(r))).join("")}</ul></div>`;
  // Products: the Console's own box symbol (ui.js); the renderer only knows the design system's icons, so it is swapped in here.
  const own = top.replace(/(<a class="ob-nav__link" href="\/products"[^>]*><svg class="ob-icon" aria-hidden="true"><use href=")#ob-icon-info"/, `$1#${PRODUCTS_ICON}"`)
    .replace(/(<a class="ob-nav__link" href="\/costs"[^>]*><svg class="ob-icon" aria-hidden="true"><use href=")#ob-icon-info"/, `$1#${COSTS_ICON}"`);
  return withCount(own.replace(/<\/nav>$/, `${reference}</nav>`), needsCount(needs));

  function item([href, key, label, ic]) {
    return { href, label, icon: ic, current: current === key };
  }
}

// barCount: the "Needs you" count on the narrow top bar's Menu button, so it is seen without opening the menu
// (same number as the menu's own badge; always in the markup, hidden at 0, so app.js can show it when the menu is swapped).
function barCount(needs) {
  const n = needsCount(needs);
  return `<span class="ob-count" data-bar-count${n ? "" : " hidden"}>${n}<span class="ob-visually-hidden"> waiting</span></span>`;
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
export function layout({ title, current, body, nav = true, ctx = {}, css = [], dialog = false, refresh = "", fill = false }) {
  // Wide: the design system's sidebar (brand, menu, theme switch, version). Narrow (console.css): the aside is
  // a compact top bar (brand, current page, Menu button with the "Needs you" count) and the rest is the
  // menu sheet, a popover opened by the button without script.
  const sidebar = nav
    ? `<aside class="ob-sidebar">
<div class="studio-bar">
<a class="ob-brand" href="${HOME}"><span class="ob-brand__mark">${icon("mark")}</span>${APP}<span class="studio-bar__page" title="${esc(title)}" aria-hidden="true">${esc(title)}</span></a>
<button type="button" class="ob-button ob-button--secondary studio-bar__menu" popovertarget="studio-menu" aria-controls="studio-menu">${icon("menu")}Menu${barCount(ctx.needs)}</button>
</div>
<div class="studio-menu" id="studio-menu" popover>
<button type="button" class="ob-button ob-button--secondary studio-menu__close" popovertarget="studio-menu" popovertargetaction="hide" autofocus>${icon("close")}Close menu</button>
${navMenu(current, ctx.status, ctx.needs)}
${themeControl()}
<p class="ob-sidebar__footer">${esc(versionText(ctx.harness))}</p>
</div>
</aside>`
    : `<header class="ob-sidebar studio-bare"><span class="ob-brand"><span class="ob-brand__mark">${icon("mark")}</span>${APP}</span></header>`;
  return `<!doctype html>
<html lang="en" data-character="crisp" data-accent="graphite">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
<meta name="color-scheme" content="light dark">
${refresh ? `<meta http-equiv="refresh" content="0;url=${esc(refresh)}">\n` : ""}<title>${esc(title)} - ${APP}</title>
<link rel="icon" href="/favicon.svg">
<link rel="stylesheet" href="/view-transitions.css">
<script src="${VENDOR}/theme-init.js"></script>
<link rel="preload" href="${VENDOR}/fonts/inter-latin.woff2" as="font" type="font/woff2" crossorigin>
<link rel="stylesheet" href="${VENDOR}/fonts-inter.css">
<link rel="stylesheet" href="${VENDOR}/design-system.css">
<link rel="stylesheet" href="/console.css">
${css.map((c) => `<link rel="stylesheet" href="${esc(c)}">`).join("\n")}
<link rel="expect" href="#main" blocking="render">
<script src="${VENDOR}/copy.js" defer></script>
<script src="${VENDOR}/theme-switch.js" defer></script>
<script src="/app.js" defer></script>
</head>
<body>
${SPRITE_HTML}
<a class="studio-skip" href="#main">Skip to content</a>
<div class="ob-shell studio-shell">
<div class="ob-shell__layout">
${sidebar}
<main class="ob-shell__main studio-main${fill ? " studio-main--fill" : ""}" id="main" tabindex="-1" data-rendered-at="${Date.now()}">
${nav ? checkoutBanner(ctx.harness, ctx) : ""}
${body}
</main>
</div>
</div>
<div class="ob-toast-region" role="status">${toast(ctx.toast, ctx.toastKind, ctx.toastDetail)}</div>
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

// savedNote: shown on a refusal of a form that keeps a draft in the browser (app.js). Without script it claims
// only what is certain; app.js checks the browser's storage (the draft key or key prefix in `draft`) and then says
// that the text is saved, or, with no draft found, that the Back button is the way to keep what was typed.
export const savedNote = ({ back, draft } = {}, label = "Go back to the form") =>
  back ? `<div data-draft-refused="${esc(draft)}"><p data-draft-text>Nothing was sent. Go back to the form &mdash; if this browser saved a draft, it is restored there.</p><p data-draft-back><a class="ob-button ob-button--secondary" href="${esc(back)}">${esc(label)}</a></p></div>` : "";

// unauthorizedPage: no session. The one thing to do is a command: `studio console open` opens this
// browser signed in to the Console that is running (and says how to start it when none is).
export function unauthorizedPage(ctx = {}, back = "") {
  const body = `${titlebar("Sign in to Studio Console")}
${callout("info", "This page needs a session", "In a terminal on this machine, run studio console open. It opens this page signed in.", { role: "alert", extra: `${codeBlock(cliCommand(ctx, "console open"), { label: "Open Studio Console" })}${savedNote(back, "Go back to the form (after you sign in)")}` })}
<p class="ob-text-secondary">The Console is not running? Start it, and it opens your browser signed in:</p>
${codeBlock(cliCommand(ctx, "console"), { label: "Start Studio Console" })}`;
  return layout({ title: "Sign in needed", current: "", body, nav: false, ctx });
}

// remoteRefusedPage: a ts.net request that is not the Director's Tailscale login on an allowlisted device.
// Fixed text only: nothing from the request, no menu, no paths of this machine.
export function remoteRefusedPage() {
  const body = `${titlebar("Not allowed from here")}
${callout("danger", "This device may not use Studio Console", "Studio Console over Tailscale answers only your own Tailscale account, on the devices you chose at the Studio machine with studio console remote on. Change that list there.", { role: "alert" })}`;
  return layout({ title: "Not allowed", current: "", body, nav: false });
}

// remoteSignInPage: an allowlisted device without a session, on a request that may not start one (a POST, a
// prefetch, a subresource). Any page load starts one; the link is such a page load.
// With full: the session store is full (cannot happen with the per-device cap; a plain message if it does).
// back: the form a refused POST came from, when it keeps a draft in the browser (savedNote).
export function remoteSignInPage({ full = false, back = "" } = {}) {
  const [head, text] = full
    ? ["Too many sessions", "The Console cannot start another session right now. At the Studio machine, run studio console remote on again (it ends every remote session), then open this page again."]
    : ["This page needs a session", "Open the Console's home page on this device to start one."];
  const body = `${titlebar("Open Studio Console")}
${callout("info", head, text, { role: "alert", extra: full ? "" : savedNote(back, "Go back to the form (after you open the home page)") })}
<p><a class="ob-link ob-link--plain" href="${HOME}">Open Needs you</a></p>`;
  return layout({ title: "Sign in needed", current: "", body, nav: false });
}

// remoteSessionPage: the hop after a session started on the ts.net address from a cross-site or same-site page
// load, or for an address that is not a known page (see server.js). No Console content: it moves on at once to
// `to`, a path and query the server rebuilt from validated parts; anything else (a second slash, a scheme,
// other characters) goes to the home page. A query may hold dots and percent-encoded bytes (a repository such as
// owner%2Fname.js); the path may not.
export const REMOTE_HOP_RE = /^\/(?:[A-Za-z0-9._~-]+(?:\/[A-Za-z0-9._~-]+)*)?(?:\?(?:[A-Za-z0-9_.=&-]|%[0-9A-F]{2})+)?$/;
export function remoteSessionPage(to) {
  if (typeof to !== "string" || !REMOTE_HOP_RE.test(to)) to = HOME;
  const body = `${titlebar("Opening Studio Console")}
<p>Opening Studio Console. <a class="ob-link ob-link--plain" href="${esc(to)}">Continue</a></p>`;
  return layout({ title: "Opening", current: "", body, nav: false, refresh: to });
}

// signedInPage: the hop after signing in (see server.js): moves on to `to` (a fixed path) at once.
export function signedInPage(to) {
  if (![HOME, "/health", "/settings", "/questions"].includes(to)) to = HOME;
  const body = `${titlebar("Signed in")}
<p>Opening Studio Console. <a class="ob-link ob-link--plain" href="${to}">Continue</a></p>`;
  return layout({ title: "Signed in", current: "", body, nav: false, refresh: to });
}

// statusPage: a small page for refused or unknown requests, with a way back to the home page.
export function statusPage(title, message, ctx = {}, extra = "") {
  const body = `${titlebar(title)}
${callout("danger", title, message, { role: "alert", extra })}
<p><a class="ob-link ob-link--plain" href="${HOME}">Back to Needs you</a></p>`;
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
  return `<li class="ob-card studio-setting" id="setting-${esc(row.key)}">
<form method="post" action="/settings" class="ob-card__body studio-setting__form"${confirm ? ` data-confirm="${esc(confirm)}"` : ""}>
<input type="hidden" name="csrf" value="${esc(ctx.csrf)}"><input type="hidden" name="key" value="${esc(row.key)}">
<div class="ob-field"${kind === "timerange" ? ` role="group" aria-labelledby="l-${esc(row.key)}"` : ""}>
${label}
<div class="ob-field__row studio-setting__row">${control(row, { models, hint })}<button type="submit" class="ob-button ob-button--secondary">Save</button></div>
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
  return `<li class="ob-card studio-locked" id="setting-${esc(row.key)}">
<header class="ob-card__header"><h3 class="ob-card__title"><code>${esc(row.key)}</code></h3>${badge("info", "Terminal only")}</header>
<div class="ob-card__body ob-stack">
<p>${esc(row.description)}</p>
<dl class="studio-values"><div><dt>Value</dt><dd><code>${row.value === "" ? "(empty)" : esc(row.value)}</code></dd></div><div><dt>Default</dt><dd><code>${row.default === "" ? "(empty)" : esc(row.default)}</code></dd></div></dl>
${how}
</div>
</li>`;
}

// remoteSetting VIEW: the read-only Remote access row (state from the stored settings). It is changed only
// at the terminal, with studio console remote; there is no web control for it.
const REMOTE_STATE = { on: ["pass", "On"], off: ["info", "Off"], invalid: ["fail", "Refused"], unknown: ["info", "Unknown"] };
function remoteSetting(view, ctx) {
  const v = view && Object.hasOwn(REMOTE_STATE, view.state) ? view : { state: "unknown" };
  const [status, label] = REMOTE_STATE[v.state];
  const name = v.state === "on" && typeof v.name === "string" && /^[a-z0-9.-]{1,253}$/.test(v.name) ? v.name : "";
  const devices = v.state === "on" && Array.isArray(v.devices) ? v.devices : [];
  const values = v.state === "on"
    ? `<dl class="studio-values"><div><dt>Address</dt><dd>${name ? `<a class="ob-link" href="https://${esc(name)}/">https://${esc(name)}/</a>` : "(unknown)"}</dd></div><div><dt>Allowed devices</dt><dd>${devices.map((d) => `<code>${esc(d)}</code>`).join(", ") || "(none)"}</dd></div></dl>`
    : `<p class="ob-text-secondary">${v.state === "invalid" ? "The stored remote access settings are not usable, so the Console refuses its Tailscale address. Turn it off and on again." : v.state === "off" ? "The Console answers on this machine only." : "This Console was started without its state folder."}</p>`;
  return `<li class="ob-card studio-locked">
<header class="ob-card__header"><h3 class="ob-card__title">Remote access</h3>${badge(status, label)}</header>
<div class="ob-card__body ob-stack">
<p>Studio Console from your own devices over Tailscale: your Tailscale login and a fixed device list, checked on every request (docs/console-remote.md).</p>
${values}
<p class="ob-text-secondary">Not editable here. Change it at this machine's terminal:</p>
${codeBlock(cliCommand(ctx, v.state === "on" ? "console remote off" : "console remote on"), { label: v.state === "on" ? "Turn remote access off" : "Turn remote access on" })}
${codeBlock(cliCommand(ctx, "console remote status"), { label: "Show remote access and its checks" })}
</div>
</li>`;
}

export function settingsPage(rows, ctx = {}, result = null, { models = null, remote = null } = {}) {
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
<ul class="studio-locked-list">${remote ? `${remoteSetting(remote, ctx)}\n` : ""}${locked.map((r) => terminalSetting(r, ctx)).join("\n")}</ul>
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
// The same limits as lib/director.js (LIMITS.answer, LIMITS.reason); the server checks them too.
export const ANSWER_MAX = 1000;
export const REASON_MAX = 200;
// Anything Telegram cannot answer asks twice: every dashboard-tier question (its effective tier, from
// lib/director.js effectiveTier: a high-stakes action, kind approval, raised by its wording, stored as
// dashboard, or an unknown action) takes one extra click on a page that shows the question in full.
// Chat-tier questions are answered with one click. The server applies the same rule before it records.
export const needsConfirmStep = (q) => Boolean(q) && effectiveTier(q) === "dashboard";
// cap: the first letter as a capital, for button labels only; the submitted value stays exact.
const cap = (s) => (s ? s.charAt(0).toUpperCase() + s.slice(1) : s);

const hidden = (name, value) => `<input type="hidden" name="${esc(name)}" value="${esc(value)}">`;

// Where an answer or a withdrawal returns to: the page the form was on, from a fixed list (the form's
// `from` field is a name from this list, never an address). Anything else is the Questions page.
export const RETURN_TO = Object.freeze({ home: HOME, questions: "/questions" });
export const returnFrom = (value) => (typeof value === "string" && Object.hasOwn(RETURN_TO, value) ? value : "questions");
// fromField: the hidden `from` field, only for a page other than Questions (which is the default).
const fromField = (from) => (returnFrom(from) === "questions" ? "" : hidden("from", returnFrom(from)));

// ---------- the Director's note with an answer ----------
// A question with options takes an optional note (lib/director.js cleanNote): why, or what should change. It goes
// in the note field of the answer line, never in the answer, which stays exactly the option chosen; nothing that
// decides (approvals, gates, tiers) reads it. The words below only choose the label of the field.
export const NOTE_MAX = 1000; // LIMITS.note in lib/director.js; the server checks it too
const APPROVE_WORDS = new Set(["approve", "approved", "yes", "go", "accept", "ok", "proceed", "confirm", "lgtm"]);
const WHY_WORDS = new Set(["decline", "no-go", "no go", "no", "reject", "deny", "stop", "hold", "not now", "cancel"]);
const NOTE_LABEL = { change: "What should change?", why: "Why?", "": "Add a note (optional)" };

// noteKind Q OPTION: what the note asks for when OPTION is chosen: "change", "why" or "" (the approving option, or
// one this cannot tell). A gate approval question uses its gate's words (lib/approval-record.js GATE_DEFS).
export function noteKind(q, option) {
  const o = String(option ?? "").toLowerCase();
  const gate = q && q.approval !== undefined && !bindingProblem(q.approval) ? GATE_DEFS[q.approval.gate] : null;
  if (gate) return o === gate.approveWord ? "" : o === gate.stopWord ? "why" : "change";
  if (APPROVE_WORDS.has(o)) return "";
  if (WHY_WORDS.has(o)) return "why";
  return /^(?:changes?|request changes|revise|rework)\b|^change\b/.test(o) ? "change" : "";
}

// asksForNote Q ANSWER: ANSWER is one of Q's options and not the approving one, or the Director's Changes
// (lib/director.js directorOptions), so a choice without a note goes to the second page, which asks what should
// change (or why). The note stays optional there, except for the Director's Changes, which needs it.
export const asksForNote = (q, answer) => Boolean(q) && (isDirectorChanges(q, answer) || (Array.isArray(q.options) && q.options.includes(answer) && noteKind(q, answer) !== ""));

// noteHint Q: the hint under the card's note field: which choices it is for.
function noteHint(q) {
  const asking = q.options.filter((o) => noteKind(q, o));
  const kinds = new Set(asking.map((o) => noteKind(q, o)));
  const what = kinds.size === 2 ? "why, or what should change" : kinds.has("why") ? "why" : "what should change";
  const which = asking.length ? ` Choosing ${asking.map((o) => esc(cap(o))).join(" or ")}? Say ${what}.` : "";
  return `Sent with the option you choose, up to ${NOTE_MAX} characters.${which}${directorOptions(q).length ? CHANGES_HINT : ""}`;
}
const CHANGES_HINT = " Changes means none of these as asked: say what should change (needed).";

// noteField ID LABEL HINT VALUE REQUIRED: the note text box, optional except for the Director's Changes. It grows
// with its text where the browser can (console.css); its width never changes, so nothing jumps.
const noteField = (id, label, hint, value = "", required = false) => `<div class="ob-field studio-note"><label class="ob-field__label" for="${id}">${esc(label)}</label>
<textarea class="ob-textarea studio-note__text" id="${id}" name="note" rows="2" maxlength="${NOTE_MAX}"${required ? " required" : ""} aria-describedby="${id}-hint">${esc(value)}</textarea>
<p class="ob-field__hint" id="${id}-hint">${hint}</p></div>`;

// changesButton Q: the Director's Changes after the asker's options (secondary), when Q does not offer its own. On a
// question without options it is a second submit next to Send that skips the answer box's "required" (formnovalidate)
// and sends changes=1 instead of the text.
const changesButton = (q, free = false) =>
  directorOptions(q).length
    ? free
      ? `<button type="submit" name="changes" value="1" formnovalidate class="ob-button ob-button--secondary">Changes</button>`
      : `<button type="submit" name="answer" value="${DIRECTOR_CHANGES}" class="ob-button ob-button--secondary">Changes</button>`
    : "";

// draftKey Q REF: the browser draft of a question's answer form (app.js), the same on the card and the second page,
// so a note typed on either is there on the other. The time keeps a reused ref from inheriting an old draft.
const draftKey = (q, ref) => `question:${ref}:${Number.isFinite(Date.parse(q.ts)) ? Date.parse(q.ts) : 0}`;

// answerForm: one button per option, labelled with a capital first letter (the value stays exact), with the note
// field above them; or a text box and Send. A chat-tier question has its first option primary; a dashboard-tier
// question has every option secondary, because the confirm step carries its primary button. A plain form POST
// (works without script); the server checks the answer against the question again. Both keep a draft in the browser.
function answerForm(q, ref, ctx, headId, from) {
  const base = `<form method="post" action="/questions/answer" class="studio-answer" data-draft="${esc(draftKey(q, ref))}" aria-labelledby="${headId}">${hidden("csrf", ctx.csrf)}${hidden("ref", ref)}${fromField(from)}`;
  if (Array.isArray(q.options) && q.options.length) {
    const twice = needsConfirmStep(q);
    const buttons = q.options
      .map((o, i) => `<button type="submit" name="answer" value="${esc(o)}" class="ob-button ${!twice && i === 0 ? "ob-button--primary" : "ob-button--secondary"}">${esc(cap(o))}</button>`)
      .join("");
    return `${base}${noteField(`note-${esc(ref)}`, NOTE_LABEL[""], noteHint(q))}
<div class="studio-answer__options" role="group" aria-label="Answer ${esc(ref)}">${buttons}${changesButton(q)}</div></form>`;
  }
  const id = `answer-${esc(ref)}`;
  return `${base}<div class="ob-field"><label class="ob-field__label" for="${id}">Your answer</label>
<textarea class="ob-textarea" id="${id}" name="answer" rows="3" maxlength="${ANSWER_MAX}" required aria-describedby="${id}-hint"></textarea>
<p class="ob-field__hint" id="${id}-hint">Up to ${ANSWER_MAX} characters.${directorOptions(q).length ? " Or Changes: none of this as asked; the next page asks what should change." : ""}</p></div>
<div class="studio-answer__options"><button type="submit" class="ob-button ob-button--primary">Send</button>${changesButton(q, true)}</div></form>`;
}

function withdrawForm(ref, ctx, from) {
  const id = `reason-${esc(ref)}`;
  return `<details class="studio-withdraw"><summary>Withdraw</summary>
<form method="post" action="/questions/withdraw" class="studio-withdraw__form">${hidden("csrf", ctx.csrf)}${hidden("ref", ref)}${fromField(from)}
<p class="ob-text-secondary">It stays in the history as withdrawn: it can no longer be answered and never counts as an approval.</p>
<div class="ob-field"><label class="ob-field__label" for="${id}">Reason (optional)</label>
<input class="ob-input" type="text" id="${id}" name="reason" maxlength="${REASON_MAX}"></div>
<div><button type="submit" class="ob-button ob-button--secondary">Withdraw ${esc(ref)}</button></div>
</form>
</details>`;
}

// coverageBlock: for a gate approval question (it carries the harness's binding, lib/approval-record.js), what an
// approve covers, in plain words: the files and the commit. Nothing for any other question or a malformed binding.
// drifted: false, or why the open question drifted ("files", "commits"; true reads as "files").
const refOf = (q) => (REF.test(String(q.ref)) ? String(q.ref) : "Q-n");

export function coverageBlock(q, drifted = false) {
  if (!q || q.approval === undefined || bindingProblem(q.approval)) return "";
  const b = q.approval;
  const sha = esc(b.commit.slice(0, 7));
  const n = `${b.count} file${b.count === 1 ? "" : "s"}`;
  const where = b.covers.map((c) => `<code>${esc(c)}</code>`).join(", ");
  // A state-folder record (Validation: the research document): its run date and short digest, which the research
  // page shows too, so the Director can match them.
  const research = b.v !== 1 && b.state.length
    ? ` and the research document${b.run ? ` of the run that finished ${esc(b.run.finishedAt.slice(0, 16).replace("T", " "))} UTC` : ""}, digest <code class="studio-coverage__fp">${esc(shortFingerprint(b.state[0].sha256))}</code> (<a class="ob-link" href="/products/research?name=${encodeURIComponent(String(q.project ?? ""))}">read it</a>; the research page shows the same digest)`
    : "";
  const what = GATE_DEFS[b.gate].bindsCommit
    ? `deploying exactly commit <code>${sha}</code>, with its launch checklist (${where}). Before deploying, the Product Lead checks that the commit it deploys is this one; anything else needs a new approval.`
    : research
      ? `the brief (${where}) as committed at <code>${sha}</code>${research}. If either changes afterwards (a new research run included), this approval lapses and the Product Lead asks you again. No-go stops the product.`
      : `${n} as committed at <code>${sha}</code>, in ${where}. If any of them changes afterwards, this approval lapses and the Product Lead asks you again.`;
  const more = b.count - b.files.length;
  const list = b.files.length
    ? `<details class="studio-coverage__files"><summary>The files</summary><ul class="small">${b.files.map((f) => `<li><code>${esc(f)}</code></li>`).join("")}</ul>${more > 0 ? `<p class="small ob-text-secondary">and ${more} more</p>` : ""}</details>`
    : "";
  const warn = drifted === "commits"
    ? callout("warning", "Commits were added after this question was asked", `Approving covers commit ${b.commit}, not the latest. Ask the Product Lead to request approval again if the latest is what should launch.`, { role: "status" })
    : drifted
      ? callout("warning", "The files changed after this question was asked", "What you see in a preview may not be what you approve. Ask the Product Lead to request approval again.", { role: "status" })
      : "";
  const fp = esc(shortFingerprint(b.fingerprint));
  const match = b.gate === "spec"
    ? ` The prototype preview prints <q>This preview shows exactly what ${esc(refOf(q))} asks you to approve (fingerprint ${fp})</q> when it shows exactly these files; anything else means it does not.`
    : "";
  return `<div class="studio-coverage"><p><strong>What you approve (${esc(GATE_DEFS[b.gate].stage)}):</strong> ${what}</p><p class="small">Fingerprint <code class="studio-coverage__fp">${fp}</code>.${match}</p>${warn}${list}</div>`;
}

// spendLine: for a spend question, what it costs in plain words ("€12.00 a month, hosting, Provider X, for tally — about
// €144.00 a year"), or "no amount given" when it was asked without the amount fields. Nothing for other questions.
export function spendLine(q) {
  if (!q || q.action !== "spend") return "";
  const s = readSpend(q.spend);
  // The structured cost is the prominent line, above the agent's own words: it is what the ledger gets.
  return s
    ? `<div class="studio-spend"><p class="studio-spend__label">${esc(SPEND_LABEL)}</p><p class="studio-spend__cost">${esc(describeSpend(s))}</p><p class="ob-text-secondary">For: ${esc(s.what)}. This, not the summary, is what Approve records under Costs.</p></div>`
    : `<div class="studio-spend"><p class="studio-spend__label">Cost: no amount given</p><p class="ob-text-secondary">Approving records nothing under Costs; add it there yourself if it costs money.</p></div>`;
}

// summaryParts Q: a question's summary as the title text (the lead) and, when the agent wrote numbered points,
// the points as an ordered list and the closing sentence as a paragraph. Escaped; structure only.
function summaryParts(q) {
  const { lead, items, tail } = formatQuestion(q.summary);
  const rest = items.length ? `<ol class="studio-steps">${items.map((t) => `<li>${esc(t)}</li>`).join("")}</ol>${tail ? `<p>${esc(tail)}</p>` : ""}` : "";
  return { lead: esc(lead), rest };
}

function questionItem(q, ctx, from) {
  const sum = summaryParts(q);
  const kind = Object.hasOwn(KIND_LABEL, q.kind) ? q.kind : "question";
  const dashboardTier = needsConfirmStep(q);
  const ref = REF.test(String(q.ref)) ? String(q.ref) : "";
  const headId = `q-${ref || "x"}-h`;
  const where = dashboardTier
    ? `<p class="ob-text-secondary">High-stakes: Telegram cannot answer it, so it asks twice: choose an answer here, then confirm it (or answer in a terminal).</p>`
    : `<p class="ob-text-secondary">Or answer in Telegram with <code>${esc(ref || "Q-n")} &lt;answer&gt;</code>.</p>`;
  const ago = age(q.ageSeconds);
  return `<li class="ob-card studio-question" data-kind="${kind}">
<header class="ob-card__header studio-question__head">${badge(kind === "question" ? "info" : "warn", KIND_LABEL[kind])}<h2 class="ob-card__title" id="${headId}"><code>${esc(q.ref)}</code> ${sum.lead}</h2></header>
<div class="ob-card__body ob-stack">
${sum.rest}${spendLine(q)}<p class="ob-text-secondary">Project <code>${esc(q.project)}</code> &middot; ${dashboardTier ? "Dashboard tier" : "Chat tier"} &middot; asked ${esc(ago)}${ago === "just now" ? "" : " ago"}${ctx.products instanceof Map && ctx.products.has(q.project) ? ` &middot; <a class="ob-link" href="${esc(docHref(q.project, "brief", ctx.products.get(q.project)))}">Read the brief</a>` : ""}</p>
${coverageBlock(q, (ctx.drifted && ctx.drifted.get(ref)) || false)}
${ref ? answerForm(q, ref, ctx, headId, from) : ""}
${where}
${ref ? withdrawForm(ref, ctx, from) : ""}
</div>
</li>`;
}

// confirmAnswerPage: the second page. For a dashboard-tier answer (needsConfirmStep) it is the one extra step: the
// question in full and the chosen answer, then "Confirm <answer>" (a second POST with step=confirm) or back to the
// page it came from. For a chat-tier option that is not the approving one, chosen without a note (asksForNote), it
// asks what should change (or why), then "Send <answer>". A question with options shows the note field here, with
// what the card sent; the answer itself is a hidden field the server checks again.
export function confirmAnswerPage(q, answer, ctx = {}, from = "questions", note = "") {
  const ref = REF.test(String(q.ref)) ? String(q.ref) : "";
  const back = RETURN_TO[returnFrom(from)];
  const twice = needsConfirmStep(q);
  const asked = Array.isArray(q.options) && q.options.length > 0;
  // The Director's Changes (directorOptions): the note is needed, and says what should change instead of the options.
  const reserved = isDirectorChanges(q, answer);
  const options = asked || reserved;
  const kind = reserved ? "change" : asked ? noteKind(q, answer) : "";
  const field = reserved
    ? noteField("note-confirm", NOTE_LABEL.change, `Needed, up to ${NOTE_MAX} characters. Changes means ${asked ? "none of the options" : "none of this"} as asked: the agent reads your note, revises and asks you again.`, note, true)
    : asked
      ? noteField("note-confirm", NOTE_LABEL[kind], `${kind ? "Optional. " : ""}Up to ${NOTE_MAX} characters. It goes with your answer, which stays <strong>${esc(cap(answer))}</strong>.`, note)
      : "";
  const verb = twice ? "Confirm" : "Send";
  const sum = summaryParts(q);
  const body = `${titlebar(twice ? `Confirm your answer to ${ref}` : `Your answer to ${ref}`)}
<section class="ob-card studio-confirm" aria-labelledby="confirm-h">
<header class="ob-card__header studio-question__head">${twice ? badge("warn", "High-stakes") : badge("info", KIND_LABEL[Object.hasOwn(KIND_LABEL, q.kind) ? q.kind : "question"])}<h2 class="ob-card__title" id="confirm-h"><code>${esc(ref)}</code> ${sum.lead}</h2></header>
<div class="ob-card__body ob-stack">
${sum.rest}${spendLine(q)}<dl class="studio-values"><div><dt>Project</dt><dd><code>${esc(q.project)}</code></dd></div><div><dt>Action</dt><dd><code>${esc(q.action ?? "unknown")}</code></dd></div>${q.link ? `<div><dt>Link</dt><dd><code>${esc(q.link)}</code></dd></div>` : ""}<div><dt>Your answer</dt><dd><strong class="studio-confirm__answer">${esc(answer)}</strong></dd></div></dl>
${coverageBlock(q, (ctx.drifted && ctx.drifted.get(ref)) || false)}
<form method="post" action="/questions/answer" class="studio-confirm__form"${asked && ref ? ` data-draft="${esc(draftKey(q, ref))}" data-draft-server` : ""} aria-labelledby="confirm-h">${hidden("csrf", ctx.csrf)}${hidden("ref", ref)}${hidden("answer", answer)}${hidden("step", "confirm")}${fromField(from)}
${field}<div class="studio-confirm__actions"><button type="submit" class="ob-button ob-button--primary">${options ? `${verb} ${esc(cap(answer))}` : `${verb} answer`}</button>
<a class="ob-button ob-button--ghost" href="${back}">Cancel</a></div>
</form>
</div>
</section>`;
  return layout({ title: `${twice ? "Confirm" : "Answer"} ${ref}`, current: returnFrom(from) === "home" ? "home" : "questions", body, ctx });
}

// questionNoticePage: an answer or withdrawal that was not recorded, with the reason and a way back. draft: the
// refusal was about text kept as a browser draft (the note), so the way back says whether it is saved (savedNote).
export function questionNoticePage(title, message, ctx = {}, from = "questions", { draft = false } = {}) {
  const home = returnFrom(from) === "home";
  const back = `Back to ${home ? "Needs you" : "Questions"}`;
  const body = `${titlebar(title)}
${callout("danger", title, message, { role: "alert" })}
${draft ? savedNote({ back: RETURN_TO[returnFrom(from)], draft: "question:" }, back) : `<p><a class="ob-link ob-link--plain" href="${RETURN_TO[returnFrom(from)]}">${back}</a></p>`}`;
  return layout({ title, current: home ? "home" : "questions", body, ctx });
}

// History: answered and withdrawn questions, newest settled first (when answered or withdrawn). Status as
// a word and icon, never colour alone. The route asks the CLI for at most HISTORY_MAX of them.
export const HISTORY_MAX = 50;
const settledAt = (q) => Date.parse((q.answer && q.answer.ts) || (q.withdrawn && q.withdrawn.ts) || "") || 0;
const HISTORY_STATUS = { answered: ["pass", "Answered"], withdrawn: ["info", "Withdrawn"] };

function historyItem(q) {
  const [status, label] = HISTORY_STATUS[q.status];
  const sum = summaryParts(q);
  const reason = q.status === "withdrawn" && q.withdrawn && typeof q.withdrawn.reason === "string" && q.withdrawn.reason ? ` &middot; reason: ${esc(q.withdrawn.reason)}` : "";
  // An answered question: the answer, and the Director's note under it (both escaped; line breaks kept).
  const a = q.status === "answered" && q.answer && typeof q.answer.answer === "string" ? q.answer : null;
  const via = a && a.source === "conversation" ? `<span class="studio-history__via ob-text-secondary">${esc(typeof a.label === "string" && a.label ? a.label : "Answered in the Product Lead's conversation (recorded by the Product Lead)")}</span>` : "";
  const answered = a
    ? `${via}<span class="studio-history__answer">Answer: <strong>${esc(a.answer)}</strong></span>${typeof a.note === "string" && a.note ? `<span class="studio-history__note"><span class="ob-text-secondary">Your note:</span> ${esc(a.note)}</span>` : ""}`
    : "";
  return `<li class="studio-history__item">${badge(status, label)} <code>${esc(q.ref)}</code> ${sum.lead}${sum.rest}<br><span class="ob-text-secondary">Project <code>${esc(q.project)}</code>${reason}</span>${answered}</li>`;
}

// openQuestions LIST: the open ones, in the order given.
export const openQuestions = (list) => (Array.isArray(list) ? list.filter((q) => q && q.status === "open") : []);

// Marks a page that lists every open question: app.js drops saved answer drafts of questions not listed
// (answered, withdrawn or gone). Left out when the page has no list, so nothing is dropped by mistake.
export const DRAFT_SCOPE = `<span data-draft-scope="question:" hidden></span>`;

// questionCards: the open questions as the Questions page shows them (answer, confirm step, Withdraw), for
// that page and for the home page (`from` names the page, so a POST returns there).
export const questionCards = (open, ctx = {}, from = "questions") =>
  `<p class="ob-text-secondary" role="status">${open.length} open.</p><ul class="studio-questions">${open.map((q) => questionItem(q, ctx, from)).join("\n")}</ul>`;

export const HISTORY_ID = "history";

export function questionsPage(list, ctx = {}) {
  const open = openQuestions(list);
  const past = list.filter((q) => q && Object.hasOwn(HISTORY_STATUS, q.status)).sort((a, b) => settledAt(b) - settledAt(a)).slice(0, HISTORY_MAX);
  const content = open.length === 0
    ? emptyState("No open questions", "When an agent needs a decision from you, it appears here and in Telegram.", "", "pass")
    : questionCards(open, ctx);
  const history = past.length
    ? `<section class="studio-section" id="${HISTORY_ID}" aria-labelledby="history-h"><h2 id="history-h">History</h2><ul class="studio-history">${past.map(historyItem).join("\n")}</ul></section>`
    : "";
  const body = `${titlebar("Questions", "", "Open questions from agents for the Product Director. Answer them here. Routine ones can also be answered in Telegram; high-stakes ones only here or in a terminal.")}
${DRAFT_SCOPE}${content}
${history}`;
  return layout({ title: "Questions", current: "questions", body, ctx });
}

export { STATUS };

// ---------- design system ----------

export const GALLERY_URL = "/design-system/gallery";
// The bundled typefaces and their licence texts (served next to the font files).
export const TYPEFACES = [
  ["Inter 4.1", "OFL-Inter.txt"],
  ["Plus Jakarta Sans 2.7.1", "OFL-PlusJakartaSans.txt"],
  ["Fraunces 1.000", "OFL-Fraunces.txt"],
];

// designSystemPage: the gallery inside the Console shell, as a same-origin frame of the gallery route.
// That route alone may be framed, and only by this origin (frame-ancestors 'self'; see server.js).
export function designSystemPage(ctx = {}, vendor = {}) {
  const commit = /^[0-9a-f]{40}$/.test(vendor.commit ?? "") ? vendor.commit.slice(0, 12) : "unknown";
  const version = /^\d+\.\d+\.\d+$/.test(vendor.version ?? "") ? vendor.version : "unknown";
  const body = `${titlebar("Design system", `<a class="ob-button ob-button--secondary" href="${GALLERY_URL}">Open full page</a>`)}
<p class="ob-text-secondary">The Console uses design system ${esc(version)}, which shows platform commit <code>${esc(commit)}</code>. Every token and component, in every character, accent and colour mode.</p>
<p class="ob-text-secondary studio-licences">Typefaces, served from this Console: ${TYPEFACES.map(([name, file]) => `${esc(name)} (<a class="ob-link" href="${VENDOR}/fonts/${file}">licence</a>)`).join(", ")}. Each is under the SIL Open Font License 1.1. The Console itself uses Inter; the gallery shows every character.</p>
<iframe class="studio-gallery" src="${GALLERY_URL}" title="Design system gallery" data-gallery></iframe>
<p class="studio-gallery-narrow">On a narrow screen the gallery opens as its own page: <a class="ob-link" href="${GALLERY_URL}">open the design system gallery</a>.</p>`;
  return layout({ title: "Design system", current: "design-system", body, ctx, fill: true });
}
