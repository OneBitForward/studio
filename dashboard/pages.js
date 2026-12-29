// Studio Console pages: server-rendered HTML on the OneBit Forward design system.
// Every dynamic value goes through esc(). No inline script or style (CSP default-src 'self').
import { esc, plural, icon, badge, codeBlock, callout, emptyState, toast, statusOf, STATUS, VENDOR } from "./ui.js";
import { onCleanMain, friendlyDate } from "./harness-status.js";
import { control, controlKind, confirmText } from "./settings-controls.js";

export { esc, plural };

export const APP = "Studio Console";

const GROUPS = [
  ["machine", "Machine"],
  ["agents", "Agents"],
  ["local-models", "Local models"],
  ["secrets", "Secrets"],
  ["channel", "Channel"],
  ["github", "GitHub"],
  ["settings", "Settings"],
];

const NAV = [
  ["/", "health", "Health", "pass"],
  ["/repos", "repos", "Repositories", "check"],
  ["/questions", "questions", "Questions", "info"],
  ["/settings", "settings", "Settings", "menu"],
  ["/architecture", "architecture", "Architecture", "monitor"],
  ["/design-system/", "design-system", "Design system", "mark"],
];

// shellQuote: a path as one shell word (only when it needs quoting).
export function shellQuote(s) {
  return /^[A-Za-z0-9_./~+-]+$/.test(s) ? s : `'${String(s).replace(/'/g, "'\\''")}'`;
}

// cliCommand ARGS: a studio command that works when pasted into any terminal on this machine.
export const cliCommand = (ctx, args) => `${(ctx && ctx.cli) || "bin/studio"} ${args}`;

// The light / dark / system choice (the design system's segmented control). Shown once app.js runs.
export function themeControl(name) {
  const opt = (value, label, ic) =>
    `<label class="ob-segmented__option"><input type="radio" name="${name}" value="${value}"${value === "system" ? " checked" : ""}><span>${icon(ic, "sm")}${label}</span></label>`;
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
  const links = NAV.map(
    ([href, key, label, ic]) => `<li><a class="ob-nav__link" href="${href}"${current === key ? ' aria-current="page"' : ""}${key === "health" || key === "repos" ? " data-slow" : ""}>${icon(ic)}${label}</a></li>`,
  ).join("\n");
  const sidebar = nav
    ? `<aside class="ob-sidebar">
<a class="ob-brand" href="/"><span class="ob-brand__mark">${icon("mark")}</span>${APP}</a>
<nav aria-label="Console">
<p class="ob-nav__heading">Studio</p>
<ul class="ob-nav">
${links}
</ul>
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
${LOADING}
${dialog ? CONFIRM_DIALOG : ""}
</body>
</html>
`;
}

// titlebar: the page heading and (trusted HTML) actions.
export const titlebar = (title, actions = "", lead = "") =>
  `<div class="studio-titlebar"><div class="studio-titlebar__text"><h1 class="studio-title">${esc(title)}</h1>${lead ? `<p class="ob-text-secondary">${esc(lead)}</p>` : ""}</div>${actions ? `<div class="ob-cluster">${actions}</div>` : ""}</div>`;

// recheckForm: a protected POST with the CSRF token. app.js shows a spinner while it runs.
export const recheckForm = (action, csrf) =>
  `<form method="post" action="${action}" data-busy="Checking"><input type="hidden" name="csrf" value="${esc(csrf)}"><button type="submit" class="ob-button ob-button--primary">Re-check</button></form>`;

// ---------- health ----------

const COMMAND_START = /^(?:bin\/studio|studio|brew|gh|git|cd|chmod|npm|node|unset|printf|security|op|ollama|sudo|claude|codex|uv|tailscale|pmset|systemctl|loginctl|launchctl|rm|ln|mkdir|export)(?:\s|$)/;
const CLIPBOARD = /pbpaste|pbcopy|wl-paste|wl-copy|xclip|xsel/;

// fixParts: split a doctor fix hint into commands (shown with Copy) and plain advice.
// "run: X", "X, then Y", "X (then Y)" and a trailing "(note)" are understood.
export function fixParts(fix, ctx = {}) {
  const s = String(fix ?? "").trim().replace(/^run:\s*/, "");
  if (!s) return [];
  const out = [];
  for (let part of s.split(/,\s*then\s+|\s+\(then\s+/)) {
    part = part.trim();
    if (/^[^(]*\)$/.test(part)) part = part.slice(0, -1).trim(); // the end of "(then Y)"
    let note = "";
    const tail = /^(.*\S)\s+\(([^()]+)\)$/.exec(part);
    if (tail && COMMAND_START.test(tail[2])) {
      if (COMMAND_START.test(tail[1])) out.push({ type: "command", text: tail[1] });
      else out.push({ type: "text", text: tail[1] });
      out.push({ type: "command", text: tail[2] });
      continue;
    }
    if (tail && COMMAND_START.test(tail[1])) {
      part = tail[1];
      note = tail[2];
    }
    if (COMMAND_START.test(part)) out.push({ type: "command", text: part, note });
    else out.push({ type: "text", text: part });
  }
  return out.map((p) => (p.type === "command" && ctx.cli ? { ...p, text: p.text.replace(/^(?:bin\/)?studio(?=\s|$)/, ctx.cli) } : p));
}

// renderFix: commands as code blocks with Copy, advice as text.
export function renderFix(fix, ctx = {}) {
  return fixParts(fix, ctx)
    .map((p) => {
      if (p.type === "text") return `<p>${esc(p.text.charAt(0).toUpperCase() + p.text.slice(1))}.</p>`.replace(/\.\.<\/p>$/, ".</p>");
      const note = CLIPBOARD.test(p.text)
        ? "This command reads your clipboard: paste it into the terminal first, then copy the value it asks for."
        : p.note;
      return codeBlock(p.text, { label: "Fix", note });
    })
    .join("\n");
}

// catalogueEntry: the explanation for a check id; ids that end in a variable part match "prefix-*".
export function catalogueEntry(catalogue, id) {
  if (!catalogue || typeof id !== "string") return {};
  if (Object.hasOwn(catalogue, id)) return catalogue[id];
  let best = "";
  for (const key of Object.keys(catalogue)) {
    if (key.endsWith("-*") && id.startsWith(key.slice(0, -1)) && key.length > best.length) best = key;
  }
  return best ? catalogue[best] : {};
}

// Needs you: a warning or failure that only a person can fix (doctor marks it manual).
const needsYou = (c) => c.manual === true && (c.status === "warn" || c.status === "fail");

function healthCheck(c, catalogue, ctx) {
  const s = statusOf(c.status);
  const entry = catalogueEntry(catalogue, c.id);
  const attention = s === "fail" || s === "warn" || needsYou(c);
  const parts = [];
  if (entry.what) parts.push(`<div><h3 class="studio-check__h">What this checks</h3><p>${esc(entry.what)}</p></div>`);
  if (entry.why) parts.push(`<div><h3 class="studio-check__h">Why it matters</h3><p>${esc(entry.why)}</p></div>`);
  if (c.detail) parts.push(`<div><h3 class="studio-check__h">Details</h3><p>${esc(c.detail)}</p></div>`);
  const fix = c.fix ? renderFix(c.fix, ctx) : "";
  if (attention && (entry.how || fix)) {
    parts.push(`<div class="ob-stack"><h3 class="studio-check__h">How to fix it</h3>${entry.how ? `<p>${esc(entry.how)}</p>` : ""}${fix}</div>`);
  } else if (fix && s === "info") {
    parts.push(`<div class="ob-stack"><h3 class="studio-check__h">What you can do</h3>${fix}</div>`);
  }
  if (!parts.length) parts.push(`<p class="ob-text-secondary">No further details for this check.</p>`);
  return `<li class="studio-check" data-status="${s}"><details>
<summary class="studio-check__summary">${badge(s)}<span class="studio-check__title">${esc(c.title)}</span>${needsYou(c) ? badge("manual") : ""}${icon("chevron", "sm")}</summary>
<div class="studio-check__body">${parts.join("\n")}</div>
</details></li>`;
}

// summary: counts with icons and one sentence.
export function healthSummary(checks) {
  const counts = { pass: 0, warn: 0, fail: 0, info: 0 };
  for (const c of checks) counts[Object.hasOwn(counts, c.status) ? c.status : "info"]++;
  const manual = checks.filter(needsYou).length;
  const worst = counts.fail ? "fail" : counts.warn ? "warn" : manual ? "manual" : "pass";
  let sentence;
  if (!checks.length) sentence = "No checks were reported.";
  else if (worst === "pass") sentence = `All ${plural(counts.pass, "check")} passed. Nothing needs you.`;
  else {
    const bits = [];
    if (counts.fail) bits.push(`${counts.fail} failing`);
    if (counts.warn) bits.push(plural(counts.warn, "warning"));
    sentence = `${bits.length ? `${bits.join(" and ")}. ` : ""}${manual ? `${manual} ${manual === 1 ? "needs" : "need"} you.` : "Nothing needs you."} ${counts.pass} passed${counts.info ? `, ${counts.info} for information` : ""}.`;
  }
  const tile = (status, label, n) =>
    `<div class="ob-card ob-card__body studio-stat" data-status="${status}">${badge(status, label)}<span class="studio-stat__number">${n}</span></div>`;
  return `<section class="studio-summary" aria-labelledby="summary-h">
<h2 class="ob-visually-hidden" id="summary-h">Summary</h2>
<div class="ob-card ob-card__body studio-overall" data-status="${worst}">${badge(worst, { pass: "All good", warn: "Needs attention", fail: "Failing", manual: "Needs you" }[worst])}<p class="studio-overall__sentence">${esc(sentence)}</p></div>
<div class="studio-stats">${tile("pass", "Passed", counts.pass)}${tile("warn", "Warnings", counts.warn)}${tile("fail", "Failing", counts.fail)}${tile("manual", "Needs you", manual)}</div>
</section>`;
}

// versionCard: the friendly version line with the update state.
export function versionCard(harness, ctx = {}) {
  const v = esc(versionText(harness));
  let state;
  if (!harness || harness.behind === null || harness.behind === undefined) {
    state = `${badge("info", "Update status unknown")}<p class="ob-text-secondary">The Console could not compare this checkout with main.</p>`;
  } else if (harness.behind > 0) {
    state = `${badge("warn", "Update available")}<p>${plural(harness.behind, "newer commit")} on main, as of the last fetch. Run:</p>${codeBlock(cliCommand(ctx, "update"), { label: "Update the studio" })}`;
  } else {
    state = `${badge("pass", "Up to date")}<p class="ob-text-secondary">Matches main as of the last fetch.</p>`;
  }
  return `<section class="ob-card studio-version" aria-labelledby="version-h">
<header class="ob-card__header"><h2 class="ob-card__title" id="version-h">Studio version</h2></header>
<div class="ob-card__body ob-stack"><p class="studio-version__line">${v}</p>${state}</div>
</section>`;
}

export function healthPage(report, ctx = {}, catalogue = {}) {
  const checks = Array.isArray(report.checks) ? report.checks.filter((c) => c && typeof c === "object") : [];
  const known = new Set(GROUPS.map(([id]) => id));
  const groups = [...GROUPS];
  for (const c of checks) {
    if (!known.has(c.group)) {
      known.add(c.group);
      groups.push([c.group, String(c.group)]);
    }
  }
  const rank = (c) => (c.status === "fail" ? 0 : c.status === "warn" ? 1 : needsYou(c) ? 2 : c.status === "pass" ? 4 : 3);
  const sections = groups
    .map(([id, label]) => {
      const items = checks.filter((c) => c.group === id).sort((a, b) => rank(a) - rank(b));
      if (!items.length) return "";
      const bad = items.filter((c) => c.status === "fail" || c.status === "warn").length;
      const gid = `g-${String(id).replace(/[^A-Za-z0-9_-]/g, "-")}`;
      return `<section class="studio-group" aria-labelledby="${esc(gid)}">
<div class="studio-group__head"><h2 id="${esc(gid)}">${esc(label)}</h2><span class="ob-count">${items.length}</span>${bad ? `<span class="ob-text-secondary">${plural(bad, "needs attention", "need attention")}</span>` : ""}</div>
<ul class="studio-checks">${items.map((c) => healthCheck(c, catalogue, ctx)).join("\n")}</ul>
</section>`;
    })
    .filter(Boolean)
    .join("\n");
  const body = `${titlebar("Health", recheckForm("/recheck", ctx.csrf), "What studio doctor found on this machine.")}
${healthSummary(checks)}
${versionCard(ctx.harness, ctx)}
${sections || emptyState("No checks reported", "studio doctor returned no checks. Run it in a terminal to see why.", codeBlock(cliCommand(ctx, "doctor")))}
<p class="ob-text-tertiary studio-meta">${esc(report.version)} &middot; ${esc(report.os)}</p>`;
  return layout({ title: "Health", current: "health", body, ctx });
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
<p><a class="ob-link" href="/">Back to Health</a></p>`;
  return layout({ title, current: "", body, ctx });
}

// errorPage: something the Console needs did not answer. `command` shows how to see why, with Copy.
export function errorPage(title, message, ctx = {}, { command = "", retry = "/", current = "health" } = {}) {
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
</section>
<section class="ob-card studio-section" aria-labelledby="appearance-h">
<header class="ob-card__header"><h2 class="ob-card__title" id="appearance-h">Appearance</h2></header>
<div class="ob-card__body ob-stack"><p class="ob-text-secondary">Light, dark, or follow this computer. Saved in this browser only.</p>${themeControl("theme-settings")}<noscript><p class="ob-text-secondary">The colour mode follows this computer while JavaScript is off.</p></noscript></div>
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
