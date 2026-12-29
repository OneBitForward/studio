// Reusable rendering helpers for health screens (the Repositories page). Server-rendered on the
// design system; no JS needed. Every dynamic value goes through esc().
import { esc, plural, icon, badge, codeBlock, externalLink, statusOf, STATUS } from "./ui.js";
export { plural, externalLink };

export const STATUS_LABEL = Object.fromEntries(Object.entries(STATUS).map(([k, v]) => [k, v.label]));

export function statusIcon(status) {
  return icon(STATUS[statusOf(status)].icon);
}

export function statusBadge(status) {
  return badge(status);
}

// Command or exact name with a Copy button.
export function copyCode(text, label = "Copy this") {
  return codeBlock(text, { label });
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
  const s = statusOf(check.status);
  const fix = check.fix && typeof check.fix === "object" ? check.fix : {};
  const steps = Array.isArray(fix.steps) && fix.steps.length ? fix.steps : [];
  const attention = s === "fail" || s === "warn" || s === "manual";
  const link = externalLink(fix.url, "Open the GitHub settings page");
  const parts = [];
  if (entry.what) parts.push(`<div><h4 class="studio-check__h">What this checks</h4><p>${esc(entry.what)}</p></div>`);
  if (entry.why) parts.push(`<div><h4 class="studio-check__h">Why it matters</h4><p>${esc(entry.why)}</p></div>`);
  if (attention && steps.length) {
    const copy = Array.isArray(fix.copy) && fix.copy.length ? `<p>Exact names to add:</p>${fix.copy.map((n) => copyCode(n, "Name")).join("")}` : "";
    const cmd = fix.command ? copyCode(fix.command, "Command") : "";
    parts.push(`<div class="ob-stack"><h4 class="studio-check__h">How to fix it</h4><ol class="studio-steps">${steps.map((t) => `<li>${esc(t)}</li>`).join("")}</ol>${copy}${cmd}</div>`);
  }
  const links = (Array.isArray(fix.links) ? fix.links : []).map((l) => externalLink(l && l.url, l && l.label)).filter(Boolean);
  if (link || links.length) parts.push(`<p class="ob-cluster">${[link, ...links].filter(Boolean).join("")}</p>`);
  if (!parts.length) parts.push(`<p class="ob-text-secondary">No further details for this check.</p>`);
  return `<li class="studio-check" data-status="${s}"><details${open ? " open" : ""}><summary class="studio-check__summary">${statusBadge(s)}<span class="studio-check__title">${esc(check.title)}</span>${icon("chevron", "sm")}${check.detail ? `<span class="studio-check__detail">${esc(check.detail)}</span>` : ""}</summary>
<div class="studio-check__body">${parts.join("\n")}</div></details></li>`;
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
  if (attention.length) html += `<h3 class="studio-subhead">Needs attention</h3><ul class="studio-checks">${attention.map(item).join("\n")}</ul>`;
  else html += `<p class="studio-ok-line">${statusIcon("pass")} Nothing needs attention.</p>`;
  if (passed.length) html += `<details class="studio-fold"><summary>${statusIcon("pass")} ${plural(passed.length, "check")} passed</summary><ul class="studio-checks">${passed.map(item).join("\n")}</ul></details>`;
  if (infos.length) html += `<details class="studio-fold"><summary>${statusIcon("info")} ${plural(infos.length, "information item")}</summary><ul class="studio-checks">${infos.map(item).join("\n")}</ul></details>`;
  return html;
}

export function countsLine(counts) {
  const c = counts || {};
  return `${Number(c.pass) || 0} passed, ${plural(c.warn, "warning")}, ${Number(c.fail) || 0} failed, ${Number(c.manual) || 0} need you`;
}
