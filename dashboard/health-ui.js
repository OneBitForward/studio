// The one renderer for Health screens: "This machine" (studio doctor) and each managed repository
// (studio repo check) use the same summary, filters, grouped check rows, details and fix commands.
// Server-rendered on the design system; filtering works without JavaScript (app.js only enhances it).
// Every dynamic value goes through esc().
import { esc, plural, icon, badge, codeBlock, copyName, emptyState, externalLink, statusOf, STATUS, ds } from "./ui.js";
import { friendlyDate } from "./harness-status.js";
export { plural, externalLink };

export const STATUS_LABEL = Object.fromEntries(Object.entries(STATUS).map(([k, v]) => [k, v.label]));

// The status filter: a fixed list. Anything else (markup, __proto__, empty) means "all checks".
// Repository pages add "Confirmed" (checks the Director confirmed); This machine has no confirmations.
export const FILTERS = ["pass", "warn", "fail", "manual"];
export const REPO_FILTERS = [...FILTERS, "confirmed"];
export const FILTER_LABEL = { pass: "Passed", warn: "Warnings", fail: "Failing", manual: "Needs you", confirmed: "Confirmed" };
const FILTER_NOTE = { pass: "passed checks", warn: "warnings", fail: "failing checks", manual: "checks that need you", confirmed: "checks you confirmed" };
export const parseFilter = (value, filters = FILTERS) => (typeof value === "string" && filters.includes(value) ? value : "");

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
  ["costs", "Costs"],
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
  if (s === "gh" || s === "access" || s === "admin-read-token") return "access";
  if (s.startsWith("rules-") || s.startsWith("ruleset-")) return "rules";
  if (s.startsWith("workflows-") || s === "main-runs" || s === "coverage") return "workflows";
  if (REPO_SECURITY.includes(s) || s.startsWith("deps-")) return "security";
  if (s === "auto-delete-branches") return "upkeep";
  return "other";
}

// normaliseChecks: { id, title, detail, fix, status, needsYou, group, confirmed, confirmable } for doctor
// ("machine") or repo checks. For repository checks, `confirmedOf(check)` (health-confirmations.js
// confirmationOf, bound to the repository) says whether the Director's confirmation holds; a confirmed check
// shows as passed, or as a warning while it expires within 14 days, and never as needs you.
export function normaliseChecks(checks, source = "machine", { confirmedOf = () => null, confirmableOf = () => false } = {}) {
  const list = Array.isArray(checks) ? checks.filter((c) => c && typeof c === "object") : [];
  return list.map((c) => {
    let status = statusOf(c.status);
    const confirmed = source === "repo" ? confirmedOf(c) : null;
    if (confirmed) status = confirmed.soon ? "warn" : "pass";
    // A check that fixes itself and has its pull request open: information, not something for a person.
    const review = source === "repo" && (status === "warn" || status === "fail") ? reviewOf(c) : null;
    const fixing = source === "repo" && !review && (status === "warn" || status === "fail") ? fixingOf(c) : null;
    const fixable = source === "repo" && !fixing && !review && (status === "warn" || status === "fail") && SELF_FIXING.includes(c.id);
    if (fixing) status = "info";
    return {
      id: typeof c.id === "string" ? c.id : "",
      title: c.title,
      detail: c.detail,
      fix: c.fix,
      status,
      needsYou: !confirmed && (status === "manual" || (c.manual === true && (status === "warn" || status === "fail"))),
      group: source === "repo" ? repoGroup(c.id) : c.group === undefined || c.group === null || c.group === "" ? "other" : String(c.group),
      confirmed,
      confirmable: source === "repo" && !confirmed && confirmableOf(c),
      fixing,
      review,
      fixable,
      fixNote: fixable && typeof c.fixNote === "string" ? c.fixNote.slice(0, 300) : "",
    };
  });
}

// The repository checks that fix themselves (lib/repo-fix.js FIXABLE).
export const SELF_FIXING = Object.freeze(["deps-npmrc", "workflows-pinned", "workflows-current", "workflows-present"]);
export const FIXING_MARK = "Fixing itself";
// reviewOf: a self-fix pull request GitHub will not merge without a person (a required review, a refused merge).
const reviewOf = (c) => {
  const r = c.review;
  const pr = fixingOf({ fixing: r });
  return pr ? { ...pr, reason: typeof r.reason === "string" ? r.reason.slice(0, 300) : "" } : null;
};
const fixingOf = (c) => {
  const f = c.fixing;
  return f && typeof f === "object" && Number.isSafeInteger(f.number) && f.number > 0 && /^https:\/\/github\.com\/[A-Za-z0-9_.\/-]+$/.test(f.url || "") ? { number: f.number, url: f.url } : null;
};

// countChecks: per status; a confirmed check counts as confirmed (and as a warning while it expires soon),
// never as passed or needs you.
export function countChecks(list) {
  const counts = { pass: 0, warn: 0, fail: 0, manual: 0, info: 0, confirmed: 0 };
  for (const c of list) {
    if (c.confirmed) {
      counts.confirmed++;
      if (c.confirmed.soon) counts.warn++;
    } else if (c.status === "manual") counts.manual++;
    else {
      counts[c.status]++;
      if (c.needsYou) counts.manual++;
    }
  }
  return counts;
}

export const matches = (c, filter) => {
  if (!filter) return true;
  if (filter === "manual") return c.needsYou;
  if (filter === "confirmed") return Boolean(c.confirmed);
  if (filter === "pass") return c.status === "pass" && !c.confirmed;
  return c.status === filter;
};

// ---------- summary with the four filter cards ----------

export function summarySentence(counts, total) {
  if (!total) return "No checks were reported.";
  const worst = counts.fail ? "fail" : counts.warn ? "warn" : counts.manual ? "manual" : "pass";
  if (worst === "pass") return counts.confirmed ? `All ${plural(counts.pass, "check")} passed and ${counts.confirmed} confirmed by you. Nothing needs you.` : `All ${plural(counts.pass, "check")} passed. Nothing needs you.`;
  const bits = [];
  if (counts.fail) bits.push(`${counts.fail} failing`);
  if (counts.warn) bits.push(plural(counts.warn, "warning"));
  const m = counts.manual;
  return `${bits.length ? `${bits.join(" and ")}. ` : ""}${m ? `${m} ${m === 1 ? "needs" : "need"} you.` : "Nothing needs you."} ${counts.pass} passed${confirmedText(counts)}${counts.info ? `, ${counts.info} for information` : ""}.`;
}
const confirmedText = (counts) => (counts.confirmed ? `, ${counts.confirmed} confirmed by you` : "");

const WORST_LABEL = { pass: "All good", warn: "Needs attention", fail: "Failing", manual: "Needs you" };

// The design system's stat statuses for the filters ("Needs you" has the user icon; "Confirmed" is a plain tile).
const STAT_STATUS = { pass: "success", warn: "warning", fail: "danger", manual: "needs-you", confirmed: "neutral" };

// filterTiles: the design system's stat grid (statGrid) with the four tiles as filter buttons
// (aria-pressed). The renderer writes type="button"; the Console makes each a submit button of the GET
// form, with its filter value, so a click filters without JavaScript too. Every other byte is the
// renderer's. An upstream change to that markup fails here (and in the tests), not silently.
// (`statGrid` is only replaced by tests.)
export function filterTiles(counts, filter, statGrid = ds.statGrid, filters = FILTERS) {
  const grid = statGrid(filters.map((s) => ({ label: FILTER_LABEL[s], value: counts[s] ?? 0, status: STAT_STATUS[s], pressed: filter === s })));
  const parts = grid.split('<button type="button" class="ob-stat');
  if (parts.length !== filters.length + 1) throw new Error("design system stat grid markup changed");
  return parts.reduce((out, part, i) => {
    const s = filters[i - 1];
    return `${out}<button type="submit" name="status" value="${filter === s ? "" : s}" data-filter-value="${s}" data-filter-note="${esc(FILTER_NOTE[s])}" class="ob-stat${part}`;
  });
}

// healthSummary: one sentence and the filter tiles (four, five on repository pages). The tiles are buttons in a GET form, so a click
// filters the list (?status=…) without JavaScript too; the pressed tile clears the filter.
export function healthSummary(list, { filter = "", action = "", checked = "", filters = FILTERS } = {}) {
  const counts = countChecks(list);
  const worst = counts.fail ? "fail" : counts.warn ? "warn" : counts.manual ? "manual" : "pass";
  return `<section class="studio-summary" aria-labelledby="summary-h" data-health-summary>
<h2 class="ob-visually-hidden" id="summary-h">Summary</h2>
<div class="ob-card ob-card__body studio-overall" data-status="${worst}">${badge(worst, WORST_LABEL[worst])}<p class="studio-overall__sentence">${esc(summarySentence(counts, list.length))}</p>${checked ? `<p class="ob-text-tertiary studio-overall__when">${checked}</p>` : ""}</div>
<form class="studio-stats" method="get" action="${esc(action)}" id="health-filter" aria-label="Show only checks with this status" data-filter>${filterTiles(counts, filter, ds.statGrid, filters)}</form>
</section>`;
}

// ---------- one check ----------

// The date part of an ISO time as "28 Mar 2027" in a <time> element (UTC, like studio confirm --list).
const dateTime = (iso) => `<time datetime="${esc(iso)}">${esc(friendlyDate(String(iso).slice(0, 10)))}</time>`;
const CHECK_ID = /^[a-z0-9][a-z0-9-]{0,39}$/;

// confirmForm: "Mark as checked" (or "Renew") for one check, a plain POST to /repos/confirm with the
// session's CSRF token (server.js re-checks the repository live and records the confirmation through the
// same function as `studio confirm repo`). The GitHub settings link sits right next to the button.
// confirmButton: just the form (the grouped rows use it on its own).
function confirmButton(c, ctx, label, extra = "") {
  return `<form method="post" action="/repos/confirm" class="ob-cluster studio-confirm-form"><input type="hidden" name="csrf" value="${esc(ctx.csrf)}"><input type="hidden" name="repo" value="${esc(ctx.repo)}"><input type="hidden" name="check" value="${esc(c.id)}"><input type="hidden" name="status" value="${esc(ctx.filter || "")}"><button type="submit" class="ob-button ob-button--primary">${esc(label)}</button>${extra}</form>`;
}
function confirmForm(c, ctx, label) {
  const fix = c.fix && typeof c.fix === "object" ? c.fix : {};
  const link = externalLink(fix.url, "Open the GitHub settings page");
  return `<p>Check it on GitHub first, then mark it here. It counts for 90 days.</p>
${confirmButton(c, ctx, label, link)}`;
}
const canConfirm = (c, ctx) => Boolean(ctx && ctx.repo && ctx.csrf && CHECK_ID.test(c.id));

// confirmationSections: a confirmed check says who confirmed it, when, and until when; while it expires
// within 14 days it also offers Renew. A check the Director could confirm, but has not, offers
// "Mark as checked". Returns [sections, withForm]: the form already carries the GitHub settings link.
function confirmationSections(c, ctx) {
  if (c.confirmed) {
    const k = c.confirmed;
    const left = k.soon ? ` That is ${k.daysLeft === 0 ? "today" : `in ${plural(k.daysLeft, "day")}`}: check it again on GitHub and renew it.` : "";
    const renew = k.soon && !ctx.grouped && canConfirm(c, ctx) ? confirmForm(c, ctx, "Renew") : "";
    return [[["Confirmed by the Director", `<p class="studio-confirmed">Confirmed on ${dateTime(k.confirmedAt)}, expires ${dateTime(k.expiresAt)}.${esc(left)}</p>${renew}`]], Boolean(renew)];
  }
  if (c.confirmable && !ctx.grouped && canConfirm(c, ctx)) {
    return [[["Checked it yourself?", `<p>GitHub shows this setting only to admins, so the harness cannot read it.</p>${confirmForm(c, ctx, "Mark as checked")}`]], true];
  }
  return [[], false];
}

// fixNowForm: "Fix now" for a check that fixes itself, a POST to /health/repos/fix (CSRF, like Re-check).
function fixNowForm(c, ctx) {
  return `<form method="post" action="/health/repos/fix" class="ob-cluster studio-fix-form"><input type="hidden" name="csrf" value="${esc(ctx.csrf)}"><input type="hidden" name="repo" value="${esc(ctx.repo)}"><input type="hidden" name="check" value="${esc(c.id)}"><button type="submit" class="ob-button ob-button--secondary">Fix now</button></form>`;
}

// fixSections: what to do about a check, as [heading, trusted HTML] sections of the check's body.
function fixSections(c, entry, ctx) {
  if (c.review) {
    const n = Number(c.review.number);
    return [["Needs you", `<p>Review and merge pull request #${n}. The harness opened it, but GitHub will not merge it without you${c.review.reason ? `: ${esc(c.review.reason)}` : ""}.</p><p class="ob-cluster">${externalLink(c.review.url, `Review pull request #${n}`)}</p>`]];
  }
  if (c.fixing) {
    return [[FIXING_MARK, `<p>This fixes itself: the harness opened pull request #${Number(c.fixing.number)} and merges it when the checks pass. Nothing for you to do.</p><p class="ob-cluster">${externalLink(c.fixing.url, `Open pull request #${Number(c.fixing.number)}`)}</p>`]];
  }
  const [confirmation, withForm] = confirmationSections(c, ctx);
  if (c.confirmed) {
    const fix = c.fix && typeof c.fix === "object" ? c.fix : {};
    const link = withForm || ctx.grouped ? "" : externalLink(fix.url, "Open the GitHub settings page");
    return [...confirmation, ...(link ? [["", `<p class="ob-cluster">${link}</p>`]] : [])];
  }
  const attention = c.status === "fail" || c.status === "warn" || c.needsYou;
  const how = entry.how ? `<p>${esc(entry.how)}</p>` : "";
  if (typeof c.fix === "string" || c.fix === undefined || c.fix === null) {
    // doctor: one hint, split into commands with Copy and advice
    const fix = c.fix ? renderFix(c.fix, ctx) : "";
    if (attention && (entry.how || fix)) return [["How to fix it", `${how}${fix}`]];
    if (fix && c.status === "info") return [["What you can do", fix]];
    return [];
  }
  // repository: numbered steps, exact names and a command, each with Copy, and GitHub links
  const fix = typeof c.fix === "object" ? c.fix : {};
  const out = [];
  const steps = Array.isArray(fix.steps) ? fix.steps : [];
  if (attention && steps.length) {
    const copy = Array.isArray(fix.copy) && fix.copy.length ? `<p>Exact names to add:</p><ul class="studio-names">${fix.copy.map(copyName).join("")}</ul>` : "";
    const cmd = fix.command ? codeBlock(fix.command, { label: "Command" }) : "";
    const now = c.fixable && canConfirm(c, ctx) ? fixNowForm(c, ctx) : "";
    const note = c.fixNote ? `<p class="studio-fix-note">Not fixed by itself yet: ${esc(c.fixNote)}</p>` : "";
    out.push(["How to fix it", `${how}${note}<ol class="studio-steps">${steps.map((t) => `<li>${esc(t)}</li>`).join("")}</ol>${copy}${cmd}${now}`]);
  }
  out.push(...confirmation);
  const links = [withForm || ctx.grouped ? "" : externalLink(fix.url, "Open the GitHub settings page"), ...(Array.isArray(fix.links) ? fix.links : []).map((l) => externalLink(l && l.url, l && l.label))].filter(Boolean);
  if (links.length) out.push(["", `<p class="ob-cluster">${links.join("")}</p>`]);
  return out;
}

export const CONFIRMED_MARK = "Confirmed by the Director";
// The design system's check statuses.
const CHECK_STATUS = { pass: "pass", warn: "warn", fail: "fail", manual: "needs-you", info: "info" };
const NO_DETAILS = '\n    <p class="ob-text-secondary">No further details.</p>';
const BODY_END = "\n  </div>\n</details>";

// insertOnce: put trusted HTML right after (or in place of) an anchor that occurs exactly once in the
// renderer's output. Escaped text can never contain "<", so a user-supplied title cannot forge an anchor.
function insertOnce(html, anchor, insert, { replace = false } = {}) {
  const at = html.indexOf(anchor);
  if (at < 0 || html.indexOf(anchor, at + 1) >= 0) throw new Error("design system check markup changed");
  return `${html.slice(0, replace ? at : at + anchor.length)}${insert}${html.slice(at + anchor.length)}`;
}

// checkHtml: one check, rendered by the design system's check() (badge, title, trailing "Needs you",
// what and why, native <details>). The Console adds two things the renderer has no slot for: the
// check's own result line under the title, and fix sections that hold commands with Copy, steps and links.
// (`render` is only replaced by tests, to prove a changed upstream markup is noticed.)
export function checkHtml(c, entry = {}, ctx = {}, render = ds.check) {
  const title = c.title === undefined || c.title === null || c.title === "" ? "Unnamed check" : String(c.title);
  // A confirmed check: the badge says "Confirmed" (or "Expires soon"), and the trailing mark is the design
  // system's needs-you badge (the person icon) labelled "Confirmed by the Director".
  let html = render({
    status: CHECK_STATUS[c.status] ?? "info",
    title,
    ...(c.confirmed ? { label: c.confirmed.soon ? "Expires soon" : "Confirmed" } : c.fixing ? { label: FIXING_MARK } : {}),
    trailing: c.confirmed ? { status: "needs-you", label: CONFIRMED_MARK } : c.needsYou && c.status !== "manual" ? { status: "needs-you" } : undefined,
    what: typeof entry.what === "string" ? entry.what : undefined,
    why: typeof entry.why === "string" ? entry.why : undefined,
    headingLevel: 3,
  });
  if (c.detail) html = insertOnce(html, `<span class="ob-check__title">${ds.escape(title)}</span>`, `<span class="studio-check__detail">${esc(c.detail)}</span>`);
  const sections = fixSections(c, entry, ctx)
    .map(([h, body]) => `\n    <div class="ob-check__section">${h ? `<h3 class="ob-check__heading">${esc(h)}</h3>` : ""}${body}</div>`)
    .join("");
  if (!sections) return html;
  if (html.includes(NO_DETAILS)) return insertOnce(html, NO_DETAILS, sections, { replace: true });
  if (!html.endsWith(BODY_END)) throw new Error("design system check markup changed");
  return `${html.slice(0, -BODY_END.length)}${sections}${BODY_END}`;
}

// checkRow: the row in the list. The <li> carries what the filter needs (status, needs-you, hidden).
export function checkRow(c, entry = {}, ctx = {}, { hidden = false } = {}) {
  return `<li data-status="${c.status}"${c.needsYou ? " data-needs-you" : ""}${c.confirmed ? " data-confirmed" : ""} data-key="${esc(c.id)}" id="check-${esc(c.id)}"${hidden ? " hidden" : ""}>${checkHtml(c, entry, ctx)}</li>`;
}


// ---------- checks the Director confirms by hand, grouped by the GitHub settings page ----------

// pageGroups: the checks the Director confirms by hand (still to confirm, or confirmed) whose catalogue entry
// names the same settings page and a fixed page name (config/repo-checks.json `page`), when two or more share it.
// Returns [{key, page, url, items}]. Checks with no page, or alone on theirs, are not grouped.
export function pageGroups(list, catalogue = {}) {
  const byPage = new Map();
  for (const c of list) {
    if (!c.confirmable && !c.confirmed) continue;
    const e = catalogueEntry(catalogue, c.id);
    if (typeof e.settings !== "string" || typeof e.page !== "string" || !e.page) continue;
    if (!byPage.has(e.settings)) byPage.set(e.settings, { key: e.settings, page: e.page, url: c.fix && typeof c.fix === "object" ? c.fix.url : "", items: [] });
    byPage.get(e.settings).items.push(c);
  }
  return [...byPage.values()].filter((g) => g.items.length >= 2);
}
// What one check still needs from the Director: confirming, or renewing while it expires soon.
const needsConfirming = (c) => (c.confirmed ? Boolean(c.confirmed.soon) : c.confirmable);

// groupedRow: a compact line for a check inside a page group. The status and title open the usual details;
// under them is what to look for on that page and the check's own button.
function groupedRow(c, entry, ctx, hidden) {
  const look = typeof entry.attest === "string" && entry.attest ? `<p class="studio-page-check__look">Check that ${esc(entry.attest)}.</p>` : "";
  const act = needsConfirming(c) && canConfirm(c, ctx) ? confirmButton(c, ctx, c.confirmed ? "Renew" : "Mark as checked") : "";
  const row = checkRow(c, entry, { ...ctx, grouped: true }, { hidden });
  return row.replace(/^<li /, '<li class="studio-page-check" ').replace(/<\/li>$/, `${look || act ? `<div class="studio-page-check__act">${look}${act}</div>` : ""}</li>`);
}

function pageGroupSection(g, catalogue, ctx, filter) {
  const gid = `g-page-${g.key.replace(/[^A-Za-z0-9_-]/g, "-")}`;
  const visible = g.items.filter((c) => matches(c, filter)).length;
  // "Mark all" covers exactly what the Director can see: the checks shown under the filter that still need him.
  // The others stay in the form disabled, so app.js can include them when another filter shows them.
  const todo = g.items.filter(needsConfirming);
  const shown = todo.filter((c) => matches(c, filter));
  const all =
    todo.length >= 2 && ctx.csrf && ctx.repo && todo.every((c) => CHECK_ID.test(c.id))
      ? `<form method="post" action="/repos/confirm-group" class="ob-cluster studio-confirm-form studio-page-group__all" data-confirm-group${shown.length >= 2 ? "" : " hidden"}><input type="hidden" name="csrf" value="${esc(ctx.csrf)}"><input type="hidden" name="repo" value="${esc(ctx.repo)}"><input type="hidden" name="page" value="${esc(g.key)}">${todo.map((c) => `<input type="hidden" name="check" value="${esc(c.id)}" data-check="${esc(c.id)}"${matches(c, filter) ? "" : " disabled"}>`).join("")}<input type="hidden" name="status" value="${esc(filter)}"><button type="submit" class="ob-button ob-button--primary"><span>Mark all <span data-count>${shown.length}</span> as checked</span></button></form>`
      : "";
  const link = externalLink(g.url, "Open the settings page");
  const rows = g.items
    .sort((a, b) => rank(a) - rank(b))
    .map((c) => groupedRow(c, catalogueEntry(catalogue, c.id), ctx, !matches(c, filter)))
    .join("\n");
  return {
    visible,
    html: `<section class="ob-check-group studio-page-group" aria-labelledby="${esc(gid)}" data-group${visible ? "" : " hidden"}>
<div class="ob-check-group__header studio-page-group__header"><h2 class="ob-check-group__title" id="${esc(gid)}">${esc(g.page)}</h2><span class="ob-count">${g.items.length}<span class="ob-visually-hidden"> ${g.items.length === 1 ? "check" : "checks"}</span></span>${link}${all}</div>
<ul class="ob-check-list">${rows}</ul>
</section>`,
  };
}

// ---------- the grouped list ----------

const rank = (c) => (c.status === "fail" ? 0 : c.status === "warn" ? 1 : c.needsYou ? 2 : c.confirmed ? 3 : c.status === "pass" ? 5 : 4);

// checkGroups: groups in a fixed order (unknown groups after them), problems first in each group.
// While filtered, rows and groups that do not match carry `hidden`, so the list works without script
// and app.js can switch filters in place.
export function checkGroups(list, { groups = MACHINE_GROUPS, catalogue = {}, ctx = {}, filter = "", empty = "", repo = "" } = {}) {
  const rowCtx = { ...ctx, ...(repo ? { repo } : {}), filter };
  const order = [...groups];
  const known = new Set(order.map(([id]) => id));
  for (const c of list) {
    if (!known.has(c.group)) {
      known.add(c.group);
      order.push([c.group, c.group]);
    }
  }
  let shown = 0;
  const pages = repo ? pageGroups(list, catalogue) : [];
  const grouped = new Set(pages.flatMap((g) => g.items));
  const pageSections = pages.map((g) => {
    const sec = pageGroupSection(g, catalogue, rowCtx, filter);
    shown += sec.visible;
    return sec.html;
  });
  const sections = [...pageSections, ...order
    .map(([id, label]) => {
      const items = list.filter((c) => c.group === id && !grouped.has(c)).sort((a, b) => rank(a) - rank(b));
      if (!items.length) return "";
      const visible = items.filter((c) => matches(c, filter)).length;
      shown += visible;
      const bad = items.filter((c) => c.status === "fail" || c.status === "warn").length;
      const gid = `g-${String(id).replace(/[^A-Za-z0-9_-]/g, "-")}`;
      // The design system's check group markup (ob-check-group). Its checkGroup() renderer cannot carry
      // the filter state on each row or the "need attention" note, so the wrapper is written here.
      return `<section class="ob-check-group" aria-labelledby="${esc(gid)}" data-group${visible ? "" : " hidden"}>
<div class="ob-check-group__header"><h2 class="ob-check-group__title" id="${esc(gid)}">${esc(label)}</h2><span class="ob-count">${items.length}<span class="ob-visually-hidden"> ${items.length === 1 ? "check" : "checks"}</span></span>${bad ? `<span class="ob-text-secondary">${plural(bad, "needs attention", "need attention")}</span>` : ""}</div>
<ul class="ob-check-list">${items.map((c) => checkRow(c, catalogueEntry(catalogue, c.id), rowCtx, { hidden: !matches(c, filter) })).join("\n")}</ul>
</section>`;
    })
    .filter(Boolean)]
    .join("\n");
  const note = `<div class="studio-filter-note" data-filter-note${filter ? "" : " hidden"}><p data-filter-text>${filter ? `Showing ${esc(FILTER_NOTE[filter])} only.` : ""}</p><button type="submit" form="health-filter" name="status" value="" class="ob-button ob-button--secondary ob-button--sm">Show all checks</button></div>`;
  const none = `<div data-filter-empty${filter && !shown && list.length ? "" : " hidden"}>${emptyState("No checks match", "Nothing has this status right now. Show all checks to see the rest.", "", "pass")}</div>`;
  return `<div class="studio-checklist" data-health-list>
${note}
${sections || empty}
${none}
</div>`;
}
