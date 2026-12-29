// Design system building blocks for Studio Console pages. Server-rendered HTML with the
// OneBit Forward design system's ob- classes (dashboard/vendor/design-system). Every dynamic
// value goes through esc(); icon names, statuses and variants come from fixed lists.

export const VENDOR = "/vendor/design-system";
export const SPRITE = `${VENDOR}/icons.svg`;

export function esc(value) {
  return String(value ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

// One place for "1 warning" / "2 warnings".
export const plural = (n, one, many = `${one}s`) => `${Number(n) || 0} ${Number(n) === 1 ? one : many}`;

const ICONS = new Set(["mark", "pass", "warn", "fail", "info", "chevron", "check", "close", "copy", "search", "plus", "external", "menu", "sun", "moon", "monitor"]);

// icon NAME: a decorative icon from the served sprite (an external <use>, allowed by default-src 'self').
export function icon(name, size = "") {
  const n = ICONS.has(name) ? name : "info";
  const cls = size === "sm" ? "ob-icon ob-icon--sm" : size === "lg" ? "ob-icon ob-icon--lg" : "ob-icon";
  return `<svg class="${cls}" aria-hidden="true"><use href="${SPRITE}#ob-icon-${n}"/></svg>`;
}

// Statuses the Console shows. needs-you is a check only a person can complete.
export const STATUS = {
  pass: { label: "Pass", icon: "pass", badge: "ob-badge ob-badge--success" },
  warn: { label: "Warning", icon: "warn", badge: "ob-badge ob-badge--warning" },
  fail: { label: "Fail", icon: "fail", badge: "ob-badge ob-badge--danger" },
  manual: { label: "Needs you", icon: "info", badge: "ob-badge ob-badge--info" },
  info: { label: "Info", icon: "info", badge: "ob-badge" },
};
export const statusOf = (s) => (s === "needs-you" ? "manual" : Object.hasOwn(STATUS, s) ? s : "info");

// badge STATUS [LABEL]: icon and word, never colour alone.
export function badge(status, label) {
  const s = STATUS[statusOf(status)];
  return `<span class="${s.badge}">${icon(s.icon)}${esc(label ?? s.label)}</span>`;
}

let codeSeq = 0;
// codeBlock COMMAND: a shell command with a Copy button (Director rule: every command is copyable).
// app.js writes the text to the clipboard inside the click handler, falls back to selecting it, and
// shows the result without moving anything: the icon becomes a green check and the tooltip (positioned
// outside the layout) says "Copied to clipboard". The "Copy" label never changes. `note` is plain text
// shown under the command (for example why the command is there).
export function codeBlock(command, { label = "Command", note = "" } = {}) {
  const id = `cmd-${(codeSeq = (codeSeq + 1) % 1e9)}`;
  return `<div class="ob-code ob-code--command studio-code">
<div class="ob-code__header"><span>${esc(label)}</span><span class="ob-tooltip studio-copy"><button type="button" class="ob-button ob-button--ghost ob-button--sm" data-copy="${id}" aria-describedby="${id}">${icon("copy")}<span>Copy</span></button><span class="ob-tooltip__bubble" role="tooltip" id="tip-${id}" data-copy-tip>Copy to clipboard</span></span></div>
<pre class="ob-code__pre"><code id="${id}">${esc(command)}</code></pre>${note ? `\n<p class="studio-code__note">${esc(note)}</p>` : ""}
</div>`;
}

const CALLOUT = { info: "info", success: "pass", warning: "warn", danger: "fail" };
// callout KIND TITLE TEXT: a message inside the page. `extra` is trusted HTML (already escaped).
export function callout(kind, title, text, { role = "", extra = "" } = {}) {
  const k = Object.hasOwn(CALLOUT, kind) ? kind : "info";
  const r = role === "alert" || role === "status" ? ` role="${role}"` : "";
  return `<div class="ob-callout ob-callout--${k}"${r}>${icon(CALLOUT[k])}<p class="ob-callout__title">${esc(title)}</p><div class="ob-callout__text studio-callout__body">${text ? `<p>${esc(text)}</p>` : ""}${extra}</div></div>`;
}

// emptyState TITLE TEXT: what will appear here, and (trusted HTML) the next action.
export function emptyState(title, text, action = "", iconName = "search") {
  return `<div class="ob-empty-state">
<div class="ob-empty-state__icon">${icon(iconName, "lg")}</div>
<h2 class="ob-empty-state__title">${esc(title)}</h2>
<p class="ob-empty-state__text">${esc(text)}</p>
${action}
</div>`;
}

// toast MESSAGE: a short confirmation. Messages are fixed strings chosen by the server, never request text.
export function toast(message) {
  if (!message) return "";
  return `<div class="ob-toast ob-toast--success" data-toast>${icon("pass")}<span class="ob-toast__message">${esc(message)}</span><button type="button" class="ob-toast__action" aria-label="Dismiss" data-dismiss>${icon("close")}</button></div>`;
}

// tableScroll LABEL TABLE: a focusable scroll container, so wide tables scroll instead of breaking the page.
export function tableScroll(label, table) {
  return `<div class="ob-table-scroll" role="region" tabindex="0" aria-label="${esc(label)}">${table}</div>`;
}

// select: a native select inside the system's wrapper (the wrapper draws the arrow; never hand-made).
export function select({ id, name, options, value, describedBy = "", label = "" }) {
  const opts = options
    .map((o) => `<option value="${esc(o.value)}"${o.value === value ? " selected" : ""}>${esc(o.label)}</option>`)
    .join("");
  return `<span class="ob-select"><select id="${esc(id)}" name="${esc(name)}"${label ? ` aria-label="${esc(label)}"` : ""}${describedBy ? ` aria-describedby="${esc(describedBy)}"` : ""}>${opts}</select></span>`;
}

// externalLink: a GitHub link that opens in a new tab, with the external icon and a hidden hint.
const safeUrl = (u) => (typeof u === "string" && /^https:\/\/github\.com\/[A-Za-z0-9_./#?=&%-]+$/.test(u) ? u : "");
export function externalLink(url, label) {
  const u = safeUrl(url);
  return u ? `<a class="ob-link" href="${esc(u)}" target="_blank" rel="noopener noreferrer">${esc(label)}${icon("external", "sm")}<span class="ob-visually-hidden"> (opens in a new tab)</span></a>` : "";
}
