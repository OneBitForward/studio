// The Health section: an overview of the whole system, "This machine" (studio doctor) and one page
// per managed repository (studio repo check). Both detail pages use the one renderer in health-ui.js.
import { esc, plural, badge, callout, codeBlock, emptyState } from "./ui.js";
import { layout, titlebar, recheckForm, cliCommand, versionCard, versionUpdate } from "./pages.js";
import { normaliseChecks, healthSummary, checkGroups, relativeTime, agoText, MACHINE_GROUPS, REPO_GROUPS, FILTER_LABEL } from "./health-ui.js";
import { statusOfCounts, repoHref, FRESH_MS } from "./health-status.js";
import { isValidRepo } from "../lib/repos.js";

export const MACHINE_RECHECK = "/health/machine/recheck";
export const REPOS_RECHECK = "/health/repos/recheck";

const breadcrumb = (label) =>
  `<nav class="ob-breadcrumb" aria-label="Breadcrumb"><ol class="ob-breadcrumb__list"><li class="ob-breadcrumb__item"><a href="/health">Health</a></li><li class="ob-breadcrumb__item" aria-current="page">${esc(label)}</li></ol></nav>`;

// The old Repositories page used these anchors; the overview's repository cards keep them.
export const repoAnchor = (repo) => `r-${String(repo).replace(/[^A-Za-z0-9_.-]/g, "-")}`;

const THROTTLED = "The last check is less than a minute old, so it was not repeated. GitHub limits how often it can be asked. Try again in a minute.";
export const THROTTLED_TITLE = "Not checked again yet";

// ---------- This machine ----------

// machineParts: the parts a re-check replaces in place (also used by the JSON answer).
export function machineParts(report, ctx = {}, catalogue = {}, { filter = "", at = null, now = Date.now(), freshMs = FRESH_MS } = {}) {
  const all = Array.isArray(report && report.checks) ? report.checks.filter((c) => c && typeof c === "object") : [];
  // doctor's repository lines are pointers to each repository's own page, not machine checks: they
  // are neither counted nor shown as checks with a fix here.
  const list = normaliseChecks(all.filter((c) => c.kind !== "pointer"), "machine");
  const checked = at ? `Checked ${relativeTime(at, now)}` : "";
  return {
    summary: healthSummary(list, { filter, action: "/health/machine", checked }),
    list: `${checkGroups(list, {
      groups: MACHINE_GROUPS,
      catalogue,
      ctx,
      filter,
      empty: emptyState("No checks reported", "studio doctor returned no checks. Run it in a terminal to see why.", codeBlock(cliCommand(ctx, "doctor"))),
    })}${pointerList(all.filter((c) => c.kind === "pointer"), { now, freshMs })}`,
  };
}

// pointerList: managed repositories as compact rows, each a link to that repository's page: its name,
// a badge, the counts and when it was checked. A result older than freshMs gets the neutral badge and
// "last checked", never a warning worked out from old data.
export function pointerList(pointers, { now = Date.now(), freshMs = FRESH_MS } = {}) {
  const rows = [];
  for (const p of pointers) {
    const m = /^\/health\/repos\/([^/]+\/[^/]+)$/.exec(typeof p.href === "string" ? p.href : "");
    if (!m || !isValidRepo(m[1])) continue;
    const repo = m[1];
    const t = Date.parse(typeof p.checkedAt === "string" ? p.checkedAt : "");
    const known = Number.isFinite(t);
    const stale = !known || now - t > freshMs;
    const prefix = `repository ${repo}: `;
    let summary = typeof p.title === "string" && p.title.startsWith(prefix) ? p.title.slice(prefix.length) : "";
    summary = summary.replace(/ \(checked [^)]*\)$/, "");
    const state = !known ? badge("info", "Not checked yet") : stale ? badge("info", "Out of date") : p.status === "pass" ? badge("pass", "All good") : p.manual === true ? badge("warn", "Needs you") : badge(p.status, "Needs attention");
    const when = !known ? "" : `<span class="ob-text-secondary studio-pointer__when">${stale ? "last checked" : "checked"} ${relativeTime(t, now)}</span>`;
    rows.push(`<li><a class="studio-pointer" href="${esc(repoHref(repo))}" data-status="${stale ? "unknown" : esc(p.status)}"><span class="studio-pointer__name">${esc(repo)}</span>${state}${summary && known ? `<span class="studio-pointer__counts">${esc(summary)}</span>` : ""}${when}</a></li>`);
  }
  if (!rows.length) return "";
  return `
<section class="ob-check-group studio-pointers" aria-labelledby="g-repositories">
<div class="ob-check-group__header"><h2 class="ob-check-group__title" id="g-repositories">Repositories</h2><span class="ob-count">${rows.length}<span class="ob-visually-hidden"> ${rows.length === 1 ? "repository" : "repositories"}</span></span><span class="ob-text-secondary">Each has its own page with its checks.</span></div>
<ul class="studio-pointer-list">${rows.join("")}</ul>
</section>`;
}

export function machinePage(report, ctx = {}, catalogue = {}, opts = {}) {
  const filter = opts.filter || "";
  const parts = machineParts(report, ctx, catalogue, opts);
  const actions = `${versionCard(ctx.harness)}${recheckForm(MACHINE_RECHECK, ctx.csrf, { fields: { status: filter }, inPlace: true })}`;
  const body = `${titlebar("This machine", actions, "What studio doctor found on this machine.", breadcrumb("This machine"))}
${versionUpdate(ctx.harness, ctx)}<div data-recheck-notice></div>
${parts.summary}
${parts.list}
<p class="ob-text-tertiary studio-meta">${esc(report && report.version)} &middot; ${esc(report && report.os)}</p>`;
  return layout({ title: filter ? `This machine: ${FILTER_LABEL[filter]}` : "This machine", current: "health:machine", body, ctx });
}

// ---------- one repository ----------

export function repoParts(entry, ctx = {}, catalogue = {}, { repo, filter = "", at = null, now = Date.now() } = {}) {
  const list = normaliseChecks(entry && entry.checks, "repo");
  const checked = at ? `Checked ${relativeTime(at, now)}` : "";
  return {
    summary: healthSummary(list, { filter, action: repoHref(repo), checked }),
    list: checkGroups(list, {
      groups: REPO_GROUPS,
      catalogue,
      ctx,
      filter,
      empty: emptyState("No checks reported", "The repository check returned no checks for this repository. Run it in a terminal to see why.", codeBlock(cliCommand(ctx, `repo check ${repo}`))),
    }),
  };
}

// repoPage: `entry` is this repository's part of the last report, or null when it was not checked yet.
export function repoPage(repo, entry, ctx = {}, catalogue = {}, opts = {}) {
  const filter = opts.filter || "";
  const kind = entry && entry.kind === "harness" ? "Harness" : "Product";
  const form = recheckForm(REPOS_RECHECK, ctx.csrf, { fields: { status: filter, repo }, inPlace: Boolean(entry) });
  const notice = opts.throttled ? callout("warning", THROTTLED_TITLE, THROTTLED, { role: "status" }) : "";
  const head = `${titlebar(repo, form, entry ? `${kind} repository. Whether it follows the harness rules.` : "Whether this repository follows the harness rules.", breadcrumb(repo))}
<div data-recheck-notice>${notice}</div>`;
  let content;
  if (!entry) {
    content = `<div class="ob-card">${emptyState("Not checked yet", "This repository is managed but has not been checked since it was added. Check it now, or from a terminal.", codeBlock(cliCommand(ctx, `repo check ${repo}`), { label: "Check from a terminal" }), "info")}</div>`;
  } else {
    const parts = repoParts(entry, ctx, catalogue, { ...opts, repo });
    content = `${parts.summary}\n${parts.list}`;
  }
  return layout({ title: filter ? `${repo}: ${FILTER_LABEL[filter]}` : repo, current: `health:repo:${repo}`, body: `${head}\n${content}`, ctx });
}

// ---------- the overview ----------

const COUNT_LABELS = [["pass", "Passed"], ["warn", "Warnings"], ["fail", "Failing"], ["manual", "Needs you"]];

function areaBadge(a) {
  if (a.state === "missing") return badge("info", "Not checked yet");
  if (a.state === "error") return badge("info", "Check did not finish");
  if (a.state === "stale") return badge("info", "Out of date");
  const c = a.counts;
  if (c.fail) return badge("fail", "Failing");
  if (c.warn) return badge("warn", "Needs attention");
  if (c.manual) return badge("warn", "Needs you");
  return badge("pass", "All good");
}

function areaWhen(a, now) {
  if (a.state === "missing") return a.key === "machine" ? "Not checked since the Console started." : "Not checked yet.";
  if (a.state === "error") return `The last check did not finish (${esc(agoText(a.at, now))}). Check again, or open the page to see why.`;
  if (a.state === "stale") return `Out of date: last checked ${relativeTime(a.at, now)}.`;
  return `Checked ${relativeTime(a.at, now)}.`;
}

function areaCard(a, i, ctx, now) {
  const hid = `area-h-${i}`;
  const title = a.repo ?? a.label;
  const counts = a.counts
    ? `<dl class="studio-counts">${COUNT_LABELS.map(([k, label]) => `<div data-status="${k}"><dt>${label}</dt><dd>${Number(a.counts[k]) || 0}</dd></div>`).join("")}</dl>`
    : "";
  const action = a.key === "machine" ? MACHINE_RECHECK : REPOS_RECHECK;
  const offer = a.state === "fresh" ? "" : recheckForm(action, ctx.csrf, { fields: { from: "overview" }, label: "Check now", primary: false });
  const id = a.repo ? ` id="${esc(repoAnchor(a.repo))}"` : ' id="area-machine"';
  return `<li><section class="ob-card studio-area"${id} aria-labelledby="${hid}" data-status="${a.state === "fresh" ? statusOfCounts(a.counts) : "unknown"}">
<header class="ob-card__header"><h2 class="ob-card__title" id="${hid}"><a class="ob-link" href="${esc(a.href)}">${esc(title)}</a></h2>${areaBadge(a)}</header>
<div class="ob-card__body ob-stack">${counts}<p class="ob-text-secondary">${areaWhen(a, now)}</p>${offer}</div>
<footer class="ob-card__footer"><a class="ob-link" href="${esc(a.href)}">See all checks<span class="ob-visually-hidden"> for ${esc(title)}</span></a></footer>
</section></li>`;
}

export function overviewSentence(view) {
  const areas = view.areas;
  const known = areas.filter((a) => a.state === "fresh");
  if (!known.length) return "Nothing has a recent result yet. Check an area below to see its health.";
  const problems = known.filter((a) => a.status === "fail" || a.status === "warn");
  const unknown = areas.length - known.length;
  const tail = unknown ? ` ${plural(unknown, "area has", "areas have")} no recent result.` : "";
  if (!problems.length) return `${unknown ? "Everything with a recent result is healthy." : "Everything is healthy."}${tail}`;
  const what = (a) => `${a.repo ?? a.label} (${a.counts.fail ? `${a.counts.fail} failing` : a.counts.warn ? plural(a.counts.warn, "warning") : `${a.counts.manual} ${a.counts.manual === 1 ? "needs" : "need"} you`})`;
  return `${problems.length === 1 ? "1 area needs" : `${problems.length} areas need`} attention: ${problems.map(what).join(", ")}.${tail}`;
}

const OVERALL = { pass: ["pass", "All good"], warn: ["warn", "Needs attention"], fail: ["fail", "Failing"], unknown: ["info", "Status unknown"] };

export function overviewPage(view, ctx = {}, { throttled = false } = {}) {
  const now = view.now || Date.now();
  const [bs, bl] = OVERALL[Object.hasOwn(OVERALL, view.overall) ? view.overall : "unknown"];
  const cards = view.areas.map((a, i) => areaCard(a, i, ctx, now)).join("\n");
  const noRepos = view.areas.length === 1
    ? `<section class="ob-card" aria-labelledby="norepo-h"><h2 class="ob-visually-hidden" id="norepo-h">Repositories</h2>${emptyState("No repositories are managed yet", "Add a repository from the terminal, then check it here. The list is in Settings (STUDIO_REPOS).", codeBlock(cliCommand(ctx, "repo add example-org/example-repo"), { label: "Add a repository" }))}</section>`
    : "";
  const notice = throttled ? callout("warning", THROTTLED_TITLE, THROTTLED, { role: "status" }) : "";
  const body = `${titlebar("Health", "", "The whole system at a glance: this machine and every managed repository.")}
${notice}
<div class="ob-card ob-card__body studio-overall" data-status="${view.overall}">${badge(bs, bl)}<p class="studio-overall__sentence">${esc(overviewSentence(view))}</p></div>
<ul class="studio-area-cards">
${cards}
</ul>
${noRepos}`;
  return layout({ title: "Health", current: "health", body, ctx });
}
