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

const EXTERNAL_ICON = '<svg class="ext" viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="M14 4h6v6M20 4l-9 9M18 14v5a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V7a1 1 0 0 1 1-1h5"/></svg>';

// A link to GitHub that opens in a new tab, marked with an external-link icon and a hidden text hint.
export function externalLink(url, label) {
  const u = safeUrl(url);
  return u ? `<a class="ext-link" href="${esc(u)}" target="_blank" rel="noopener noreferrer">${esc(label)}${EXTERNAL_ICON}<span class="sr"> (opens in a new tab)</span></a>` : "";
}

// "2 minutes ago" for an ISO time, as a <time> element that carries the exact time.
export function relativeTime(iso, now = Date.now()) {
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return "<span>at an unknown time</span>";
  const sec = Math.max(0, Math.round((now - t) / 1000));
  const unit = (n, w) => `${n} ${w}${n === 1 ? "" : "s"} ago`;
  let text;
  if (sec < 45) text = "just now";
  else if (sec < 3600) text = unit(Math.max(1, Math.round(sec / 60)), "minute");
  else if (sec < 86400) text = unit(Math.round(sec / 3600), "hour");
  else text = unit(Math.round(sec / 86400), "day");
  const exact = new Date(t).toISOString();
  return `<time datetime="${esc(exact)}" title="${esc(exact)}">${esc(text)}</time>`;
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
  const passed = list.filter((c) => c.status === "pass");
  const infos = list.filter((c) => !Object.hasOwn(order, c.status) && c.status !== "pass");
  const entry = (c) => (catalogue && Object.hasOwn(catalogue, c.id) ? catalogue[c.id] : {});
  const item = (c) => checkDetails(c, entry(c), { open: false });
  let html = "";
  if (attention.length) html += `<h3>Needs attention</h3><ul class="checks">${attention.map(item).join("\n")}</ul>`;
  else html += `<p class="ok-line">${statusIcon("pass")} Nothing needs attention.</p>`;
  if (passed.length) html += `<details class="passed"><summary>${statusIcon("pass")} ${passed.length} check${passed.length === 1 ? "" : "s"} passed</summary><ul class="checks">${passed.map(item).join("\n")}</ul></details>`;
  if (infos.length) html += `<details class="passed"><summary>${statusIcon("info")} ${infos.length} information item${infos.length === 1 ? "" : "s"}</summary><ul class="checks">${infos.map(item).join("\n")}</ul></details>`;
  return html;
}

export function countsLine(counts) {
  const c = counts || {};
  const w = Number(c.warn) || 0;
  return `${Number(c.pass) || 0} passed, ${w} ${w === 1 ? "warning" : "warnings"}, ${Number(c.fail) || 0} failed, ${Number(c.manual) || 0} need you`;
}
