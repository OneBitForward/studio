// Design system building blocks for Studio Console pages. Server-rendered HTML with the
// OneBit Forward design system (dashboard/vendor/design-system). Where the design system has a
// renderer (html.mjs: copy button, command block, stat tiles, check rows, navigation, theme switch),
// the Console calls it instead of writing the markup itself. Every dynamic value goes through esc() or
// the renderer's own escaping; icon names, statuses and variants come from fixed lists.
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import * as ds from "./vendor/design-system/html.mjs";

export { ds };
export const VENDOR = "/vendor/design-system";

// The icon sprite, pasted once into every page (the design system's renderers point at #ob-icon-<name>
// in the same document). It is the vendored, hash-pinned icons.svg: markup only, no script or style.
// The Console adds one symbol of its own (a box, for Products) in the same 24px stroke style, so the vendored
// file stays exactly as pinned: it is not in the design system's icon list, so only navMenu uses it.
export const PRODUCTS_ICON = "ob-icon-products";
// And one for Costs: a coin (a circle with a stroke through a currency-like mark), in the same style.
export const COSTS_ICON = "ob-icon-costs";
const OWN_SYMBOLS = `  <symbol id="${PRODUCTS_ICON}" viewBox="0 0 24 24"><path d="M21 8l-9-5-9 5v8l9 5 9-5V8Z"/><path d="M3 8l9 5 9-5M12 13v8"/></symbol>\n  <symbol id="${COSTS_ICON}" viewBox="0 0 24 24"><circle cx="12" cy="12" r="9"/><path d="M15 8.5a4 4 0 1 0 0 7M7.5 11h6M7.5 13.5h6"/></symbol>\n`;
const VENDORED_SPRITE = readFileSync(fileURLToPath(new URL("./vendor/design-system/icons.svg", import.meta.url)), "utf8").trim();
export const SPRITE_HTML = VENDORED_SPRITE.replace(/<\/svg>$/, `${OWN_SYMBOLS}</svg>`);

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

// icon NAME: a decorative icon from the sprite (the design system's renderer; unknown names show "info").
export function icon(name, size = "") {
  const n = ds.ICONS.includes(name) ? name : "info";
  return ds.icon(n, size === "sm" || size === "lg" ? { size } : undefined);
}

// Statuses the Console shows. needs-you ("manual") is a check only a person can complete; like the
// design system's check rows it shows the user icon.
export const STATUS = {
  pass: { label: "Pass", icon: "pass", badge: "ob-badge ob-badge--success" },
  warn: { label: "Warning", icon: "warn", badge: "ob-badge ob-badge--warning" },
  fail: { label: "Fail", icon: "fail", badge: "ob-badge ob-badge--danger" },
  manual: { label: "Needs you", icon: "user", badge: "ob-badge ob-badge--info" },
  info: { label: "Info", icon: "info", badge: "ob-badge" },
};
export const statusOf = (s) => (s === "needs-you" ? "manual" : Object.hasOwn(STATUS, s) ? s : "info");

// badge STATUS [LABEL]: icon and word, never colour alone.
export function badge(status, label) {
  const s = STATUS[statusOf(status)];
  return `<span class="${s.badge}">${icon(s.icon)}${esc(label ?? s.label)}</span>`;
}

// Ids for copy buttons and command blocks: unique within a page (a counter that wraps far beyond any page).
let seq = 0;
export const nextId = (prefix) => `${prefix}-${(seq = (seq + 1) % 1e9)}`;

// codeBlock COMMAND: a shell command with a Copy button (Director rule: every command is copyable),
// rendered by the design system's command() and wired by its copy.js: the icon turns into a green check
// and a "Copied to clipboard" tooltip appears, without changing the button's size. `note` is plain text
// shown under the block (for example why the command is there).
// command() refuses text with hidden or control characters, or more than one line, because the
// clipboard would not get what the user sees (or a terminal would run each line on paste). Such a
// command, which can only come from a check's own output, is shown as plain code without Copy, with a
// warning to read it before typing it.
export function codeBlock(command, { label = "Command", note = "" } = {}) {
  const id = nextId("cmd");
  let block;
  try {
    block = ds.command(String(command ?? ""), { id, label, wrap: true });
  } catch {
    block = `<div class="ob-code ob-code--wrap studio-uncopyable">
<div class="ob-code__header"><span>${esc(label)}</span></div>
<pre class="ob-code__pre"><code>${esc(command)}</code></pre>
</div>
<p class="studio-code__note">This command has hidden characters or more than one line, so it has no Copy button. Read it carefully before you type it.</p>`;
  }
  return note ? `<div class="studio-command">${block}\n<p class="studio-code__note">${esc(note)}</p></div>` : block;
}

// copyName NAME: an exact name (a secret, a check) with an icon-only Copy button that copies just that
// text. Refused text (hidden or control characters) is shown without the button.
export function copyName(name) {
  const text = String(name ?? "");
  let button = "";
  try {
    button = ds.copyButton({ id: nextId("name"), text, iconOnly: true, name: `Copy ${text}`, size: "sm", tip: "start" });
  } catch {
    button = "";
  }
  return `<li class="studio-name"><code>${esc(text)}</code>${button}</li>`;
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
// toast MESSAGE [KIND] [DETAIL]: success (the default) goes away by itself; error says why something did not happen,
// so it is announced at once (role alert) and stays until dismissed. DETAIL: what a command printed, shown apart from
// the fixed sentence as code (escaped like everything else).
export function toast(message, kind = "success", detail = "") {
  if (!message) return "";
  const text = `<span class="ob-toast__message">${esc(message)}${detail ? ` <code>${esc(detail)}</code>` : ""}</span>`;
  if (kind === "error") return `<div class="ob-toast" role="alert" data-toast="error">${icon("fail")}${text}<button type="button" class="ob-toast__action" aria-label="Dismiss" data-dismiss>${icon("close")}</button></div>`;
  return `<div class="ob-toast ob-toast--success" data-toast>${icon("pass")}${text}<button type="button" class="ob-toast__action" aria-label="Dismiss" data-dismiss>${icon("close")}</button></div>`;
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
