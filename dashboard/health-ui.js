// The one renderer for Health screens: "This machine" (studio doctor) and each managed repository
// (studio repo check) use the same summary, filters, grouped check rows, details and fix commands.
// Server-rendered on the design system; filtering works without JavaScript (app.js only enhances it).
// Every dynamic value goes through esc().
import { esc, plural, icon, badge, codeBlock, emptyState, externalLink, statusOf, STATUS } from "./ui.js";
export { plural, externalLink };

export const STATUS_LABEL = Object.fromEntries(Object.entries(STATUS).map(([k, v]) => [k, v.label]));

// The status filter: a fixed list. Anything else (markup, __proto__, empty) means "all checks".
export const FILTERS = ["pass", "warn", "fail", "manual"];
export const FILTER_LABEL = { pass: "Passed", warn: "Warnings", fail: "Failing", manual: "Needs you" };
const FILTER_NOTE = { pass: "passed checks", warn: "warnings", fail: "failing checks", manual: "checks that need you" };
export const parseFilter = (value) => (typeof value === "string" && FILTERS.includes(value) ? value : "");

export function statusIcon(status) {
  return icon(STATUS[statusOf(status)].icon);
}

// "2 minutes ago" for a time in ms (plain text, for title attributes and sentences).
export function agoText(t, now = Date.now()) {
  if (!Number.isFinite(t)) return "at an unknown time";
  const sec = Math.max(0, Math.round((now - t) / 1000));
  const unit = (n, w) => `${n} ${w}${n === 1 ? "" : "s"} ago`;
  if (sec < 45) return "just now";
  if (sec < 3600) return unit(Math.max(1, Math.round(sec / 60)), "minute");
  if (sec < 86400) return unit(Math.round(sec / 3600), "hour");
  return unit(Math.round(sec / 86400), "day");
}

// The same as a <time> element that carries the exact time. Accepts an ISO string or ms.
export function relativeTime(when, now = Date.now()) {
  const t = typeof when === "number" ? when : Date.parse(when);
  if (!Number.isFinite(t)) return "<span>at an unknown time</span>";
  const exact = new Date(t).toISOString();
  return `<time datetime="${esc(exact)}" title="${esc(exact)}">${esc(agoText(t, now))}</time>`;
}

// ---------- fix hints (doctor's text form) ----------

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
  if (!catalogue || typeof catalogue !== "object" || typeof id !== "string") return {};
  if (Object.hasOwn(catalogue, id)) return catalogue[id] && typeof catalogue[id] === "object" ? catalogue[id] : {};
  let best = "";
  for (const key of Object.keys(catalogue)) {
    if (key.endsWith("-*") && id.startsWith(key.slice(0, -1)) && key.length > best.length) best = key;
  }
  return best && catalogue[best] && typeof catalogue[best] === "object" ? catalogue[best] : {};
}

// ---------- checks from either source, in one shape ----------

export const MACHINE_GROUPS = [
  ["machine", "Machine"],
  ["agents", "Agents"],
  ["local-models", "Local models"],
  ["secrets", "Secrets"],
  ["channel", "Channel"],
  ["github", "GitHub"],
  ["settings", "Settings"],
];
export const REPO_GROUPS = [
  ["access", "Access"],
  ["rules", "Branch rules"],
  ["workflows", "Workflows and CI"],
  ["security", "Security features"],
  ["upkeep", "Upkeep"],
  ["other", "Other"],
];
const REPO_SECURITY = ["dependency-graph", "secret-scanning", "push-protection", "dependabot-alerts", "dependabot-updates"];
export function repoGroup(id) {
  const s = String(id ?? "");
  if (s === "gh" || s === "access") return "access";
  if (s.startsWith("rules-") || s.startsWith("ruleset-")) return "rules";
  if (s.startsWith("workflows-") || s === "main-runs" || s === "coverage") return "workflows";
  if (REPO_SECURITY.includes(s) || s.startsWith("deps-")) return "security";
  if (s === "open-prs" || s === "auto-delete-branches") return "upkeep";
  return "other";
}

// normaliseChecks: { id, title, detail, fix, status, needsYou, group } for doctor ("machine") or repo checks.
export function normaliseChecks(checks, source = "machine") {
  const list = Array.isArray(checks) ? checks.filter((c) => c && typeof c === "object") : [];
  return list.map((c) => {
    const status = statusOf(c.status);
    return {
      id: typeof c.id === "string" ? c.id : "",
      title: c.title,
      detail: c.detail,
      fix: c.fix,
      status,
      needsYou: status === "manual" || (c.manual === true && (status === "warn" || status === "fail")),
      group: source === "repo" ? repoGroup(c.id) : c.group === undefined || c.group === null || c.group === "" ? "other" : String(c.group),
    };
  });
}

export function countChecks(list) {
  const counts = { pass: 0, warn: 0, fail: 0, manual: 0, info: 0 };
  for (const c of list) {
    if (c.status === "manual") counts.manual++;
    else {
      counts[c.status]++;
      if (c.needsYou) counts.manual++;
    }
  }
  return counts;
}

export const matches = (c, filter) => !filter || (filter === "manual" ? c.needsYou : c.status === filter);

// ---------- summary with the four filter cards ----------

export function summarySentence(counts, total) {
  if (!total) return "No checks were reported.";
  const worst = counts.fail ? "fail" : counts.warn ? "warn" : counts.manual ? "manual" : "pass";
  if (worst === "pass") return `All ${plural(counts.pass, "check")} passed. Nothing needs you.`;
  const bits = [];
  if (counts.fail) bits.push(`${counts.fail} failing`);
  if (counts.warn) bits.push(plural(counts.warn, "warning"));
  const m = counts.manual;
  return `${bits.length ? `${bits.join(" and ")}. ` : ""}${m ? `${m} ${m === 1 ? "needs" : "need"} you.` : "Nothing needs you."} ${counts.pass} passed${counts.info ? `, ${counts.info} for information` : ""}.`;
}

const WORST_LABEL = { pass: "All good", warn: "Needs attention", fail: "Failing", manual: "Needs you" };

// healthSummary: one sentence and the four cards. The cards are buttons in a GET form, so a click
// filters the list (?status=…) without JavaScript too; the pressed card clears the filter.
export function healthSummary(list, { filter = "", action = "", checked = "" } = {}) {
  const counts = countChecks(list);
  const worst = counts.fail ? "fail" : counts.warn ? "warn" : counts.manual ? "manual" : "pass";
  const tile = (status) => {
    const pressed = filter === status;
    return `<button type="submit" class="ob-card ob-card__body studio-stat" name="status" value="${pressed ? "" : status}" aria-pressed="${pressed}" data-filter-value="${status}" data-filter-note="${esc(FILTER_NOTE[status])}" data-status="${status}">${badge(status, FILTER_LABEL[status])}<span class="studio-stat__number">${counts[status]}</span></button>`;
  };
  return `<section class="studio-summary" aria-labelledby="summary-h" data-health-summary>
<h2 class="ob-visually-hidden" id="summary-h">Summary</h2>
<div class="ob-card ob-card__body studio-overall" data-status="${worst}">${badge(worst, WORST_LABEL[worst])}<p class="studio-overall__sentence">${esc(summarySentence(counts, list.length))}</p>${checked ? `<p class="ob-text-tertiary studio-overall__when">${checked}</p>` : ""}</div>
<form class="studio-stats" method="get" action="${esc(action)}" id="health-filter" aria-label="Show only checks with this status" data-filter>${FILTERS.map(tile).join("")}</form>
</section>`;
}

// ---------- one check ----------

const h3 = (text) => `<h3 class="studio-check__h">${esc(text)}</h3>`;

function fixSection(c, entry, ctx) {
  const attention = c.status === "fail" || c.status === "warn" || c.needsYou;
  if (typeof c.fix === "string" || c.fix === undefined || c.fix === null) {
    // doctor: one hint, split into commands with Copy and advice
    const fix = c.fix ? renderFix(c.fix, ctx) : "";
    if (attention && (entry.how || fix)) return `<div class="ob-stack">${h3("How to fix it")}${entry.how ? `<p>${esc(entry.how)}</p>` : ""}${fix}</div>`;
    if (fix && c.status === "info") return `<div class="ob-stack">${h3("What you can do")}${fix}</div>`;
    return "";
  }
  // repository: numbered steps, exact names and a command, each with Copy, and GitHub links
  const fix = typeof c.fix === "object" ? c.fix : {};
  const out = [];
  const steps = Array.isArray(fix.steps) ? fix.steps : [];
  if (attention && steps.length) {
    const copy = Array.isArray(fix.copy) && fix.copy.length ? `<p>Exact names to add:</p>${fix.copy.map((n) => codeBlock(n, { label: "Name" })).join("")}` : "";
    const cmd = fix.command ? codeBlock(fix.command, { label: "Command" }) : "";
    out.push(`<div class="ob-stack">${h3("How to fix it")}${entry.how ? `<p>${esc(entry.how)}</p>` : ""}<ol class="studio-steps">${steps.map((t) => `<li>${esc(t)}</li>`).join("")}</ol>${copy}${cmd}</div>`);
  }
  const links = [externalLink(fix.url, "Open the GitHub settings page"), ...(Array.isArray(fix.links) ? fix.links : []).map((l) => externalLink(l && l.url, l && l.label))].filter(Boolean);
  if (links.length) out.push(`<p class="ob-cluster">${links.join("")}</p>`);
  return out.join("\n");
}

export function checkRow(c, entry = {}, ctx = {}, { hidden = false } = {}) {
  const parts = [];
  if (entry.what) parts.push(`<div>${h3("What this checks")}<p>${esc(entry.what)}</p></div>`);
  if (entry.why) parts.push(`<div>${h3("Why it matters")}<p>${esc(entry.why)}</p></div>`);
  const fix = fixSection(c, entry, ctx);
  if (fix) parts.push(fix);
  if (!parts.length) parts.push(`<p class="ob-text-secondary">No further details for this check.</p>`);
  const extraBadge = c.needsYou && c.status !== "manual" ? badge("manual") : "";
  return `<li class="studio-check" data-status="${c.status}"${c.needsYou ? " data-needs-you" : ""} data-key="${esc(c.id)}"${hidden ? " hidden" : ""}><details>
<summary class="studio-check__summary">${badge(c.status)}<span class="studio-check__title">${esc(c.title)}</span>${extraBadge}${icon("chevron", "sm")}${c.detail ? `<span class="studio-check__detail">${esc(c.detail)}</span>` : ""}</summary>
<div class="studio-check__body">${parts.join("\n")}</div>
</details></li>`;
}

// ---------- the grouped list ----------

const rank = (c) => (c.status === "fail" ? 0 : c.status === "warn" ? 1 : c.needsYou ? 2 : c.status === "pass" ? 4 : 3);

// checkGroups: groups in a fixed order (unknown groups after them), problems first in each group.
// While filtered, rows and groups that do not match carry `hidden`, so the list works without script
// and app.js can switch filters in place.
export function checkGroups(list, { groups = MACHINE_GROUPS, catalogue = {}, ctx = {}, filter = "", empty = "" } = {}) {
  const order = [...groups];
  const known = new Set(order.map(([id]) => id));
  for (const c of list) {
    if (!known.has(c.group)) {
      known.add(c.group);
      order.push([c.group, c.group]);
    }
  }
  let shown = 0;
  const sections = order
    .map(([id, label]) => {
      const items = list.filter((c) => c.group === id).sort((a, b) => rank(a) - rank(b));
      if (!items.length) return "";
      const visible = items.filter((c) => matches(c, filter)).length;
      shown += visible;
      const bad = items.filter((c) => c.status === "fail" || c.status === "warn").length;
      const gid = `g-${String(id).replace(/[^A-Za-z0-9_-]/g, "-")}`;
      return `<section class="studio-group" aria-labelledby="${esc(gid)}" data-group${visible ? "" : " hidden"}>
<div class="studio-group__head"><h2 id="${esc(gid)}">${esc(label)}</h2><span class="ob-count">${items.length}</span>${bad ? `<span class="ob-text-secondary">${plural(bad, "needs attention", "need attention")}</span>` : ""}</div>
<ul class="studio-checks">${items.map((c) => checkRow(c, catalogueEntry(catalogue, c.id), ctx, { hidden: !matches(c, filter) })).join("\n")}</ul>
</section>`;
    })
    .filter(Boolean)
    .join("\n");
  const note = `<div class="studio-filter-note" data-filter-note${filter ? "" : " hidden"}><p data-filter-text>${filter ? `Showing ${esc(FILTER_NOTE[filter])} only.` : ""}</p><button type="submit" form="health-filter" name="status" value="" class="ob-button ob-button--secondary ob-button--sm">Show all checks</button></div>`;
  const none = `<div data-filter-empty${filter && !shown && list.length ? "" : " hidden"}>${emptyState("No checks match", "Nothing has this status right now. Show all checks to see the rest.", "", "pass")}</div>`;
  return `<div class="studio-checklist" data-health-list>
${note}
${sections || empty}
${none}
</div>`;
}
