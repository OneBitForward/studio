// Reusable rendering helpers for health screens (repositories now, machine health later).
// Server-rendered, no JS needed; every dynamic value goes through esc().
import { esc } from "./pages.js";

const ICON_PATHS = {
  pass: '<circle cx="12" cy="12" r="9"/><path d="M8 12.5l2.7 2.7L16 9.5"/>',
  warn: '<path d="M12 3.5l9.5 16.5h-19z"/><path d="M12 10v4.5M12 17.5v.01"/>',
  fail: '<circle cx="12" cy="12" r="9"/><path d="M9 9l6 6M15 9l-6 6"/>',
  info: '<circle cx="12" cy="12" r="9"/><path d="M12 11v5.5M12 7.5v.01"/>',
  manual: '<circle cx="12" cy="8" r="3.5"/><path d="M5 20c.6-3.8 3.4-6 7-6s6.4 2.2 7 6"/>',
};
export const STATUS_LABEL = { pass: "Pass", warn: "Warning", fail: "Fail", manual: "Needs you", info: "Info" };
const norm = (s) => (Object.hasOwn(STATUS_LABEL, s) ? s : "info");

export function statusIcon(status) {
  const s = norm(status);
  return `<svg class="icon ${s}" viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false">${ICON_PATHS[s]}</svg>`;
}

export function statusBadge(status) {
  const s = norm(status);
  return `<span class="badge ${s}">${statusIcon(s)} ${STATUS_LABEL[s]}</span>`;
}

// Command or exact name as code with a copy button (added by /app.js when the browser allows it).
export function copyCode(text) {
  return `<div class="fix"><pre><code>${esc(text)}</code></pre></div>`;
}

const safeUrl = (u) => (typeof u === "string" && /^https:\/\/github\.com\/[A-Za-z0-9_./#?=&%-]+$/.test(u) ? u : "");

export function externalLink(url, label) {
  const u = safeUrl(url);
  return u ? `<a href="${esc(u)}" target="_blank" rel="noopener noreferrer">${esc(label)} <span class="sr">(opens in a new tab)</span></a>` : "";
}

// One check as an expandable block: what it verifies, why it matters, numbered steps to fix it.
export function checkDetails(check, entry = {}, { open = false } = {}) {
  const s = norm(check.status);
  const fix = check.fix && typeof check.fix === "object" ? check.fix : {};
  const steps = Array.isArray(fix.steps) && fix.steps.length ? fix.steps : [];
  const attention = s === "fail" || s === "warn" || s === "manual";
  const link = externalLink(fix.url, "Open the GitHub settings page");
  const parts = [];
  if (entry.what) parts.push(`<h4>What this checks</h4><p>${esc(entry.what)}</p>`);
  if (entry.why) parts.push(`<h4>Why it matters</h4><p>${esc(entry.why)}</p>`);
  if (attention && steps.length) {
    const copy = Array.isArray(fix.copy) && fix.copy.length ? `<p>Exact names to add:</p>${fix.copy.map((n) => copyCode(n)).join("")}` : "";
    const cmd = fix.command ? `<p>Command:</p>${copyCode(fix.command)}` : "";
    parts.push(`<h4>How to fix it</h4><ol>${steps.map((t) => `<li>${esc(t)}</li>`).join("")}</ol>${copy}${cmd}`);
  }
  const links = (Array.isArray(fix.links) ? fix.links : []).map((l) => externalLink(l && l.url, l && l.label)).filter(Boolean);
  if (link || links.length) parts.push(`<p class="links">${[link, ...links].filter(Boolean).join(" &middot; ")}</p>`);
  return `<li class="check ${s}"><details${open ? " open" : ""}><summary><span class="head">${statusBadge(s)}<span class="ctitle">${esc(check.title)}</span></span>${check.detail ? `<span class="cdetail">${esc(check.detail)}</span>` : ""}</summary>
<div class="cbody">${parts.join("\n")}</div></details></li>`;
}

// Needs attention first (fail, warn, manual), then the passing checks folded away.
export function checkList(checks, catalogue) {
  const list = Array.isArray(checks) ? checks : [];
  const order = { fail: 0, warn: 1, manual: 2 };
  const attention = list.filter((c) => Object.hasOwn(order, c.status)).sort((a, b) => order[a.status] - order[b.status]);
  const quiet = list.filter((c) => !Object.hasOwn(order, c.status));
  const passed = quiet.filter((c) => c.status === "pass");
  const others = quiet.filter((c) => c.status !== "pass");
  const entry = (c) => (catalogue && Object.hasOwn(catalogue, c.id) ? catalogue[c.id] : {});
  const item = (c) => checkDetails(c, entry(c), { open: false });
  let html = "";
  if (attention.length) html += `<h3>Needs attention</h3><ul class="checks">${attention.map(item).join("\n")}</ul>`;
  else html += `<p class="ok-line">${statusIcon("pass")} Nothing needs attention.</p>`;
  if (others.length) html += `<ul class="checks">${others.map(item).join("\n")}</ul>`;
  if (passed.length) html += `<details class="passed"><summary>${statusIcon("pass")} ${passed.length} check${passed.length === 1 ? "" : "s"} passed</summary><ul class="checks">${passed.map(item).join("\n")}</ul></details>`;
  return html;
}

export function countsLine(counts) {
  const c = counts || {};
  return `${Number(c.pass) || 0} passed, ${Number(c.warn) || 0} warnings, ${Number(c.fail) || 0} failed, ${Number(c.manual) || 0} need you`;
}
