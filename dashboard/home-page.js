// The Console's entry page, "Needs you" (GET /): what waits for the Product Director comes first, and Health
// is one line per area at the end, because once set up it is looked at only now and then. Every part is
// rendered from what the server already holds or reads anyway, so the page never starts a check, calls
// GitHub or runs a process of its own:
//   - open questions: the question store, read in-process (lib/director.js state, the same reader as
//     `studio questions`), shown with the Questions page's own cards and forms (pages.js questionCards);
//   - Product Lead sessions waiting for input: `studio product sessions --json`, shared single-flight with the
//     Products page;
//   - repository checks that need you, and the health summary: the status board (health-status.js), which
//     only the background checks write.
// Sections without anything in them are left out; when none of the first three has anything, one calm
// empty state says so. Every dynamic value goes through esc().
import { esc, plural, badge, callout, codeBlock, emptyState } from "./ui.js";
import { layout, titlebar, questionCards, DRAFT_SCOPE, cliCommand, HISTORY_ID } from "./pages.js";
import { relativeTime } from "./health-ui.js";
import { repoHref, statusOfCounts } from "./health-status.js";
import { isValidRepo } from "../lib/repos.js";
import { NAME_RE } from "../lib/product-check.js";
import { acceptBlock, guardLine } from "./lifecycle-page.js";

// The health summary's element: while a background check has no first result yet it carries
// data-health-pending, and app.js replaces only this element (data-pending-part) when the result is in,
// never <main>, so nothing typed into a form on this page is lost.
export const HOME_HEALTH_ID = "home-health";
const WAITING = "waiting for input";
const PRODUCTS = "/products";

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const two = (n) => String(n).padStart(2, "0");

// sinceTime: a time as "14:05 UTC" (today) or "28 Dec, 14:05 UTC", in a <time> element with the exact time.
export function sinceTime(t, now = Date.now()) {
  if (!Number.isFinite(t)) return "";
  const d = new Date(t);
  const n = new Date(now);
  const hm = `${two(d.getUTCHours())}:${two(d.getUTCMinutes())} UTC`;
  const sameDay = d.getUTCFullYear() === n.getUTCFullYear() && d.getUTCMonth() === n.getUTCMonth() && d.getUTCDate() === n.getUTCDate();
  const text = sameDay ? hm : `${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]}${d.getUTCFullYear() === n.getUTCFullYear() ? "" : ` ${d.getUTCFullYear()}`}, ${hm}`;
  return `<time datetime="${esc(d.toISOString())}">${esc(text)}</time>`;
}

// section: one part of the page, with its heading and (trusted HTML) a link beside it.
const section = (id, title, body, link = "") =>
  `<section class="studio-section studio-home__section" id="${id}" aria-labelledby="${id}-h">
<div class="studio-home__head"><h2 id="${id}-h">${esc(title)}</h2>${link}</div>
${body}
</section>`;

// ---------- a. open questions ----------

const historyLink = `<a class="ob-link" href="/questions#${HISTORY_ID}">History</a>`;

function questionsSection(open, ctx) {
  if (open === null) {
    return section("home-questions", "Open questions", callout("warning", "The questions could not be read", "Whether a question is open is unknown right now. To see them, run:", { role: "status", extra: codeBlock(cliCommand(ctx, "questions --open"), { label: "List open questions" }) }), historyLink);
  }
  if (!open.length) return "";
  return section("home-questions", "Open questions", questionCards(open, ctx, "home"), historyLink);
}

// ---------- b. Product Lead sessions waiting for input ----------

export const waitingProductLeads = (sessions) => (Array.isArray(sessions) ? sessions.filter((s) => s && s.state === WAITING && NAME_RE.test(String(s.name))) : []);

function productLeadsSection(sessions, ctx, now) {
  const products = `<a class="ob-link" href="${PRODUCTS}">Products</a>`;
  if (sessions === null) {
    return section("home-product-leads", "Product Leads waiting for you", callout("warning", "The Product Lead sessions could not be read", "Whether a Product Lead is waiting at its terminal is unknown right now. To see them, run:", { role: "status", extra: codeBlock(cliCommand(ctx, "product sessions"), { label: "List Product Lead sessions" }) }), products);
  }
  const waiting = waitingProductLeads(sessions);
  if (!waiting.length) return "";
  const items = waiting.map((s) => {
    const since = sinceTime(s.since, now);
    return `<li class="ob-card ob-card__body ob-stack studio-home__product_lead">
<h3 class="studio-home__name"><code>${esc(s.name)}</code></h3>
<p>Waiting for input${since ? ` since ${since}` : ""}. ${s.guard?.waiting ? `${esc(guardLine(s.guard))} ` : ""}Attach to it and answer at its terminal.</p>
${codeBlock(cliCommand(ctx, `product attach ${s.name}`), { label: "Attach to the Product Lead" })}
${s.remoteControl === "requested" ? `<p class="small">Remote control was requested at start, so you may also answer it in the Claude app (<code>${esc(s.name)} Product Lead</code>).</p>` : ""}
${s.guard?.waiting && s.pending ? acceptBlock(s.name, s.pending, ctx, "home") : ""}
<p><a class="ob-link ob-link--plain" href="${PRODUCTS}#product-lead-${esc(s.name)}">See ${esc(s.name)} on the Products page</a></p>
</li>`;
  });
  return section("home-product-leads", "Product Leads waiting for you", `<ul class="studio-home__list">${items.join("\n")}</ul>`, products);
}

// ---------- c. repository checks that need you ----------

// repoNeeds: managed repositories with checks that need you, or confirmations that expire within 14 days
// (from the last repository check, verified confirmations only).
export function repoNeeds(view) {
  const areas = view && Array.isArray(view.areas) ? view.areas : [];
  return areas
    .filter((a) => a && typeof a.repo === "string" && isValidRepo(a.repo) && a.counts)
    .map((a) => ({ repo: a.repo, manual: Number(a.counts.manual) || 0, expiring: Number(a.expiring) || 0, stale: a.state !== "fresh", at: a.at }))
    .filter((r) => r.manual > 0 || r.expiring > 0);
}

function reposSection(view, now) {
  const rows = repoNeeds(view).map((r) => {
    // The repository page with its Needs-you filter (the count cards' ?status=); expiring confirmations
    // alone are under Confirmed, where Renew is.
    const href = `${repoHref(r.repo)}?status=${r.manual ? "manual" : "confirmed"}`;
    const parts = [];
    if (r.manual) parts.push(`${r.manual} ${r.manual === 1 ? "check needs" : "checks need"} you`);
    if (r.expiring) parts.push(`${plural(r.expiring, "confirmation")} ${r.expiring === 1 ? "expires" : "expire"} within 14 days`);
    const when = Number.isFinite(r.at) ? `<span class="ob-text-secondary studio-pointer__when">${r.stale ? "Last checked" : "Checked"} ${relativeTime(r.at, now)}</span>` : "";
    return `<li><a class="studio-pointer" href="${esc(href)}"><span class="studio-pointer__name">${esc(r.repo)}</span>${badge("manual", "Needs you")}<span class="studio-pointer__counts">${esc(parts.join(", "))}</span>${when}</a></li>`;
  });
  if (!rows.length) return "";
  return section("home-repos", "Repository checks that need you", `<p class="ob-text-secondary">Settings only you can check or confirm. Each opens on its repository page, filtered.</p>
<ul class="studio-pointer-list">${rows.join("")}</ul>`);
}

// ---------- d. health summary ----------

// areaLine: the status icon and a short text for one area ("All good", "2 warnings", "1 failing").
export function areaLine(a) {
  if (a.state === "checking") return ["info", "Checking now"];
  if (a.state === "missing") return ["info", "Not checked yet"];
  if (a.state === "error") return ["info", "Check did not finish"];
  if (a.state === "stale") return ["info", "Out of date"];
  const c = a.counts ?? {};
  const parts = [];
  if (c.fail) parts.push(`${c.fail} failing`);
  if (c.warn) parts.push(plural(c.warn, "warning"));
  if (c.manual) parts.push(`${c.manual} ${c.manual === 1 ? "needs" : "need"} you`);
  // Nothing passed or reported either (no checks at all): not "All good" (statusOfCounts says unknown).
  if (!parts.length) return statusOfCounts(c) === "unknown" ? ["info", "No checks yet"] : ["pass", "All good"];
  return [c.fail ? "fail" : c.warn ? "warn" : "manual", parts.join(", ")];
}

// An area's own page only: This machine, or a validated repository's page.
const areaHref = (a) => (a.key === "machine" && a.href === "/health/machine") || (typeof a.repo === "string" && isValidRepo(a.repo) && a.href === repoHref(a.repo));

function healthSection(view, waiting, now) {
  const areas = view && Array.isArray(view.areas) ? view.areas : [];
  const kindOf = (a) => (a.key === "machine" ? "machine" : "repos");
  const pending = [...new Set(areas.filter((a) => a.state === "checking" || (a.state === "missing" && waiting.includes(kindOf(a)))).map(kindOf))].join(" ");
  const rows = areas
    .filter((a) => a && areaHref(a))
    .map((a) => {
      const [status, text] = areaLine(a);
      const when = Number.isFinite(a.at) && (a.state === "fresh" || a.state === "stale") ? `<span class="ob-text-secondary studio-pointer__when">${a.state === "stale" ? "Last checked" : "Checked"} ${relativeTime(a.at, now)}</span>` : "";
      return `<li><a class="studio-pointer" href="${esc(a.href)}" data-status="${a.state === "fresh" && status !== "info" ? esc(status) : "unknown"}"><span class="studio-pointer__name">${esc(a.repo ?? a.label)}</span>${badge(status, text)}${when}</a></li>`;
    });
  const attrs = pending ? ` data-health-pending="${esc(pending)}" data-pending-part="${HOME_HEALTH_ID}"` : "";
  return `<section class="studio-section studio-home__section" id="${HOME_HEALTH_ID}" aria-labelledby="${HOME_HEALTH_ID}-h"${attrs}>
<div class="studio-home__head"><h2 id="${HOME_HEALTH_ID}-h">Health</h2><a class="ob-link" href="/health">Open Health</a></div>
<ul class="studio-pointer-list">${rows.join("")}</ul>
</section>`;
}

// ---------- the page ----------

// homePage: `questions` are the open questions (null: unreadable), `sessions` the Product Lead sessions
// (lifecycle-page.js readSessionList; null: unreadable), `view` the status board's view and `waiting` the
// kinds of check whose first run has not finished (server.js waitingKinds).
export function homePage({ questions = [], sessions = [], view = null, waiting = [] } = {}, ctx = {}) {
  const now = (view && view.now) || Date.now();
  const needs = [questionsSection(questions, ctx), productLeadsSection(sessions, ctx, now), reposSection(view, now)].filter(Boolean);
  const empty = needs.length
    ? ""
    : `<div class="ob-card studio-home__section">${emptyState("Nothing needs you right now.", "Questions from agents, Product Leads waiting at their terminal and repository checks only you can do appear here.", `<p><a class="ob-link ob-link--plain" href="/questions#${HISTORY_ID}">Past questions</a></p>`, "pass")}</div>`;
  const body = `${titlebar("Needs you", "", "What is waiting for you comes first. Health is summed up at the end.")}
${questions === null ? "" : DRAFT_SCOPE}${needs.join("\n")}${empty}
${healthSection(view, Array.isArray(waiting) ? waiting : [], now)}`;
  return layout({ title: "Needs you", current: "home", body, ctx });
}
