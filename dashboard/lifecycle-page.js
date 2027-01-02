// The Product lifecycle page (lifecyclePage) and the Products page (productsPage). Both are server-rendered
// from lifecycle/model.json on every request; the Products page adds the Director's products from
// `studio product list --json`. The lifecycle page is the reference: explanation, diagram and stages. Everything is readable without JavaScript:
// every stage's details are on the page as sections the diagram links to. dashboard/app.js (with
// lifecycle-client.js) only shows the selected stage's section and hides the others until found.
import { layout, cliCommand, titlebar } from "./pages.js";
import { esc, icon, codeBlock, callout, emptyState, badge, plural } from "./ui.js";
import { renderLifecycleSvg, renderLifecycleStack, layoutLifecycle, lifecycleDescription, lcBadge, lcStatus, LC_STATUS, gateLabel } from "./lifecycle-map.js";
import { STAGE_TITLES, gateFacts, stageTitle, factoryStepStatus } from "../lib/lifecycle.js";
import { NAME_RE, STATES } from "../lib/product-check.js";
import { NEW_PRODUCT } from "./brief-form.js";
import { APPROVAL_ACTIONS } from "../lib/product.js";
import { changedText, describe, DIGEST_RE, guardWaitingText, validLabel, MAX_LABELS } from "../lib/product-lead-guard.js";
import { GATES, GATE_DEFS } from "../lib/approval-record.js";
import { researchBlock } from "./research-view.js";
import { LEAD_STATUS, isLive, leadStatus, nextAction, openRef } from "./product-next.js";
import { docHref } from "./product-docs-view.js";
import { DOC_IDS, PRODUCT_DOCS } from "../lib/product-docs.js";
import { costLines } from "./product-costs.js";

// Only these stages end with a Director approval question; any other wait is a separate open question.
const APPROVAL_STAGES = new Set(Object.keys(APPROVAL_ACTIONS));

const list = (v) => (Array.isArray(v) ? v : []);
const REPO_URL = "https://github.com/OneBitForward/studio";
const EVIDENCE_LABEL = { command: "Command", file: "File", route: "Console page" };
const roleText = (r) => (r === "Product Director" ? "You (Product Director)" : r);

// cmd: a studio command with a Copy button, written the way this machine runs it (studio-command.js).
const cmd = (c, ctx, label = "Command") => codeBlock(String(c).replace(/^studio(?=\s|$)/, ctx.cli ?? "studio"), { label });

function artefactList(items) {
  return `<ul class="lc-artefacts">${list(items)
    .map((a) => `<li><span>${esc(a.name)}</span>${a.path ? ` <code>${esc(a.path)}</code>${a.on === "machine" ? ' <span class="muted small">(on the Studio machine)</span>' : ""}` : ""}</li>`)
    .join("")}</ul>`;
}

// evidenceList: what exists; a command is shown like every command, as code with a Copy button.
function evidenceList(entries, ctx) {
  return `<ul class="evidence">${list(entries)
    .map((e) => (e.type === "command"
      ? `<li class="arch-ev-command">${cmd(e.value, ctx, EVIDENCE_LABEL.command)}</li>`
      : `<li><span class="ev-type">${EVIDENCE_LABEL[e.type] ?? "Item"}</span> <code>${esc(e.value)}</code></li>`))
    .join("")}</ul>`;
}

function whoList(who) {
  return `<ul class="lc-who">${list(who).map((r) => `<li${r === "Product Director" ? ' class="lc-you"' : ""}>${esc(roleText(r))}</li>`).join("")}</ul>`;
}

function gateBlock(gate) {
  let out = `<p>${esc(gate.text)}</p>`;
  if (gate.kind !== "approval") return out;
  const [asked, tier] = gateFacts(gate);
  const counts = gate.telegram ? badge("pass", "Yes") : badge("fail", "No, never");
  out += `<dl class="lc-facts">
<div><dt>How the Product Lead asks</dt><dd>${esc(asked)}</dd></div>
<div><dt>Kind of question</dt><dd>${esc(tier)}</dd></div>
<div><dt>Does a Telegram answer count?</dt><dd>${counts}</dd></div>
</dl>
<h5>Where your answer counts</h5><ul class="lc-where">${list(gate.where).map((w) => `<li>${esc(w)}</li>`).join("")}</ul>`;
  return out;
}

// factoryBlock: the steps of a stage the Software Factory runs (Build), in order, with who does each.
function factoryBlock(s) {
  const f = s.factory;
  if (!f || !list(f.steps).length) return "";
  return `<section class="lc-factory" aria-labelledby="stage-${esc(s.id)}-factory-h">
<h4 id="stage-${esc(s.id)}-factory-h">How the ${esc(f.name)} works</h4>
<p>${esc(f.summary)}</p>
<ol class="flow-steps">${f.steps.map((st) => `<li>${esc(st.text)}${factoryStepStatus(st) === "planned" ? ` ${lcBadge("planned")}` : ""}<span class="step-parts">${list(st.who).map((r) => esc(roleText(r))).join(", ")}</span></li>`).join("")}</ol>
</section>`;
}

function plannedFor(model, id) {
  return list(model.planned).filter((p) => list(p.stages).includes(id));
}

function stagePane(model, s, i, ctx) {
  const stages = list(model.stages);
  const prev = stages[i - 1];
  const next = stages[i + 1];
  const st = lcStatus(s.status);
  const planned = plannedFor(model, s.id);
  let built = "";
  if (list(s.evidence).length) built += `<h5>In the studio now</h5>${evidenceList(s.evidence, ctx)}`;
  if (list(s.wouldBe).length) built += `<h5>Not built yet</h5><ul class="lc-missing">${s.wouldBe.map((w) => `<li>${esc(w)}</li>`).join("")}</ul>`;
  if (planned.length) built += `<h5>Agreed and planned</h5><ul class="lc-missing">${planned.map((p) => `<li><a href="#planned-${esc(p.id)}">${esc(p.title)}</a></li>`).join("")}</ul>`;
  const nav = `<nav class="lc-pager" aria-label="Other stages">${prev ? `<a href="#stage-${esc(prev.id)}" data-stage-link="${esc(prev.id)}">${icon("chevron-left")}Previous: ${esc(stageTitle(prev))}</a>` : "<span></span>"}${next ? `<a href="#stage-${esc(next.id)}" data-stage-link="${esc(next.id)}">Next: ${esc(stageTitle(next))}${icon("chevron-right")}</a>` : ""}</nav>`;
  return `<section class="lc-pane" id="stage-${esc(s.id)}" aria-labelledby="stage-${esc(s.id)}-h" data-pane-stage="${esc(s.id)}">
<article class="ob-card ob-card__body card lc-stage s-${st}" tabindex="-1">
<div class="card-head"><h3 id="stage-${esc(s.id)}-h"><span class="lc-step-num" aria-hidden="true">${i + 1}</span><span class="ob-visually-hidden">Stage ${i + 1}: </span>${esc(stageTitle(s))}</h3>${lcBadge(s.status)}</div>
<p class="purpose">${esc(s.summary)}</p>
${factoryBlock(s)}
<div class="lc-cols">
<div><h4>What you do</h4><ul class="lc-you-do">${list(s.whatYouDo).map((w) => `<li>${esc(w)}</li>`).join("")}</ul></div>
<div><h4>Who takes part</h4>${whoList(s.who)}</div>
<div><h4>Goes in</h4>${list(s.inputs).length ? artefactList(s.inputs) : '<p class="muted">Nothing.</p>'}</div>
<div><h4>Comes out</h4>${artefactList(s.outputs)}</div>
</div>
<h4>What ends this stage</h4>
<div class="lc-gate-block">${gateBlock(s.gate)}</div>
<h4>Commands</h4>
<div class="lc-commands">${list(s.commands).map((c) => cmd(c, ctx)).join("")}</div>
<h4>How much of this is built</h4>
<div class="lc-built"><p>${lcBadge(s.status)}</p>${built}</div>
${nav}
</article>
</section>`;
}

function loopCard(l) {
  return `<article class="ob-card ob-card__body card lc-loop-card s-${lcStatus(l.status)}" id="loop-${esc(l.id)}" tabindex="-1" aria-labelledby="loop-${esc(l.id)}-h">
<div class="card-head"><h3 id="loop-${esc(l.id)}-h">${esc(l.name)}</h3>${lcBadge(l.status)}</div>
<p class="muted">${esc(l.where)}</p>
<p>${esc(l.purpose)}</p>
<ol class="flow-steps">${list(l.steps).map((st) => `<li>${esc(st.text)}<span class="step-parts">${list(st.who).map((r) => esc(roleText(r))).join(", ")}</span></li>`).join("")}</ol>
</article>`;
}

// ---------- products ----------

const LOCATIONS = ["main", "kickoff"];
const PRODUCT_STATUS = ["ok", "missing", "malformed"];
const APPROVAL_STATES = ["approved", "changed", "not-approved", "stopped"];
const Q_REF = /^Q-[1-9][0-9]{0,8}$/;

// readApprovals: the product's gate approvals as `studio product list --json` gives them (lib/approvals.js
// approvalSummary), gate by gate, only in the exact shape; null when there are none to show.
export function readApprovals(v) {
  if (!v || typeof v !== "object" || Array.isArray(v)) return null;
  const out = {};
  for (const gate of GATES) {
    const g = Object.hasOwn(v, gate) ? v[gate] : null;
    if (!g || typeof g !== "object" || !APPROVAL_STATES.includes(g.state)) continue;
    // A stopped gate (Validation's no-go) carries the date of the stop instead of an approval.
    const at = g.state === "stopped" ? g.stoppedAt : g.approvedAt;
    const approvedAt = typeof at === "string" && ISO.test(at) ? at : null;
    if (g.state !== "not-approved" && !(Q_REF.test(g.ref ?? "") && approvedAt)) continue;
    // open: every open approval question of the gate, and whether its files changed since it was asked.
    const open = (Array.isArray(g.open) ? g.open : []).filter((o) => o && typeof o === "object" && Q_REF.test(o.ref ?? "") && typeof o.drifted === "boolean").slice(0, 10).map((o) => ({ ref: o.ref, drifted: o.drifted, ...(o.drifted ? { why: o.why === "commits" ? "commits" : "files" } : {}) }));
    out[gate] = { state: g.state, ...(g.state !== "not-approved" ? { ref: g.ref, date: approvedAt.slice(0, 10) } : {}), ...(open.length ? { open } : {}) };
  }
  return Object.keys(out).length ? out : null;
}

/**
 * readDrifted(result): Map of open approval question ref -> "files" (covered files changed after it was asked) or
 * "commits" (a launch question: commits were added after it), from `studio product list --json` (the Questions page
 * warns on them). An empty map when the list cannot be read.
 */
export function readDrifted(result) {
  const r = readProducts(result);
  const out = new Map();
  if (r.state !== "ok") return out;
  for (const p of r.products) for (const g of GATES) for (const o of p.approvals?.[g]?.open ?? []) if (o.drifted) out.set(o.ref, o.why);
  return out;
}

// readProducts: the result of `studio product list --json` as the page uses it. Anything that is not the
// exact shape is left out (and counted), so a strange STATUS.md or a hostile name never reaches the page raw.
export function readProducts(result) {
  if (!result || result.timedOut) return { state: "error", message: "The studio command did not answer in time." };
  let data = null;
  try {
    data = JSON.parse(String(result.stdout ?? ""));
  } catch {
    data = null;
  }
  if (!data || typeof data !== "object" || Array.isArray(data)) return { state: "error", message: "The studio command did not return a product list." };
  if (data.ok !== true && data.code === "several-repos") return { state: "several-repos" };
  if (data.ok !== true) return { state: "error", message: typeof data.message === "string" ? data.message.slice(0, 500) : "The product list could not be read." };
  if (result.code !== 0 || !Array.isArray(data.products)) return { state: "error", message: "The studio command did not return a product list." };
  const products = [];
  let skipped = 0;
  for (const p of data.products) {
    const ok = p && typeof p.name === "string" && NAME_RE.test(p.name) && LOCATIONS.includes(p.location) && PRODUCT_STATUS.includes(p.status)
      && (p.current === null || p.current === "launched" || STAGE_TITLES.includes(p.current));
    if (!ok) {
      skipped++;
      continue;
    }
    const stages = list(p.stages)
      .filter((x) => x && STAGE_TITLES.includes(x.stage) && STATES.includes(x.state))
      .map((x) => ({ stage: x.stage, state: x.state }));
    const unverified = Number.isInteger(p.unverified) && p.unverified > 0 ? Math.min(p.unverified, STAGE_TITLES.length) : 0;
    const approvals = readApprovals(p.approvals);
    // docs: which of its documents exist (lib/product-docs.js ids), in the lifecycle's order; anything else is dropped.
    const docs = DOC_IDS.filter((id) => Array.isArray(p.docs) && p.docs.includes(id));
    products.push({ name: p.name, location: p.location, branch: typeof p.branch === "string" ? p.branch.slice(0, 120) : null, status: p.status, current: p.status === "ok" ? p.current : null, stages, unverified, leftover: p.leftover === true, docs, ...(approvals ? { approvals } : {}) });
  }
  return { state: "ok", repo: typeof data.repo === "string" ? data.repo.slice(0, 200) : "", products, skipped };
}

// stageIndex: where in the stages a product is (launched means Maintain); -1 when unknown.
export function stageIndex(p) {
  if (p.current === "launched") return STAGE_TITLES.length - 1;
  return p.current ? STAGE_TITLES.indexOf(p.current) : -1;
}

// waitingFor: what the product is waiting for, in one plain sentence, and whether that is you. final: nothing more
// happens unless the Director decides again (stopped) or it is launched. The card's line comes from nextAction
// (product-next.js), which never says the Product Lead works when no session runs.
export function waitingFor(p) {
  if (p.status === "missing") return { you: false, text: "Its STATUS.md is missing, so the studio cannot tell where it stands." };
  if (p.status === "malformed") return { you: false, text: "Its STATUS.md has a problem, so its stage is unknown. The status command says what is wrong." };
  if (p.unverified) return { you: false, unverified: true, text: `Approval not verified: see its stage table below. It is shown at ${p.current}, its last verified stage.` };
  const state = p.stages.find((x) => x.stage === p.current)?.state;
  if (p.current === "Maintain" && state === "in progress") return { you: false, text: "Launched. Maintenance work is in progress." };
  if ((p.current === "launched" || (p.current === "Maintain" && (state === "not started" || state === undefined)))) return { you: false, final: true, text: "Launched. It is in Maintain now; nothing is waiting for you." };
  const t = p.current;
  if (t === "Validation" && state === "stopped") return { you: false, final: true, text: "Stopped: you answered no-go at Validation. Nothing more happens for it unless you decide again." };
  if (t === "Validation" && state === "waiting for Director") return { you: true, text: "Read the research and answer go, no-go or change direction on the Questions page." };
  if (t === "Validation" && state === "in progress") return { you: false, text: "The Market Analyst is researching the market, or the Product Lead is summarising it for you." };
  if (state === "waiting for Director" && t === "Brief") return { you: true, text: "Answer the Product Lead's questions about the brief on the Questions page." };
  if (state === "waiting for Director" && APPROVAL_STAGES.has(t)) return { you: true, text: `Answer the ${t} approval question on the Questions page.` };
  if (state === "waiting for Director") return { you: true, text: `Answer the open question about ${t} on the Questions page.` };
  if (state === "changes requested") return { you: false, text: `The Product Lead is making the changes you asked for in ${t}.` };
  if (state === "in progress") return { you: false, text: `The Product Lead is working on ${t}.` };
  return { you: false, text: `${t} is next. It starts when a Product Lead session picks the product up.` };
}

// ---------- Product Lead sessions ----------

export const PRODUCT_LEAD_START = "/products/lead/start";
export const PRODUCT_LEAD_STOP = "/products/lead/stop";
export const PRODUCT_LEAD_ACCEPT = "/products/lead/accept";
// The older routes: before the Products page existed (/lifecycle/planner/*) and before the planner was renamed the
// Product Lead (/products/planner/*). Same handler, so a Console tab opened before an update still works.
export const PRODUCT_LEAD_OLD = Object.freeze({
  "/lifecycle/planner/start": PRODUCT_LEAD_START, "/lifecycle/planner/stop": PRODUCT_LEAD_STOP, "/lifecycle/planner/accept": PRODUCT_LEAD_ACCEPT,
  "/products/planner/start": PRODUCT_LEAD_START, "/products/planner/stop": PRODUCT_LEAD_STOP, "/products/planner/accept": PRODUCT_LEAD_ACCEPT,
});
const SESSION_STATES = ["running", "waiting for input", "ended"];
const REMOTE_STATES = ["requested", "off"];

const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/;

// readSessionList: `studio product sessions --json` as the Console uses it: [{name, state, since, guard?}] for
// well-formed entries only (since: when a waiting Product Lead started waiting, ms, or null; started: when the session
// started, ms; quiet: no hook fired since it started, so the folder-trust question; guard: {files, at,
// waiting} when the checks guard asked in that session, files being labels from the guarded list, checked
// again here; pending: {files, more, digest} the check files that differ from the baseline now, read live by
// studio product sessions, with the digest Accept these changes must name; remoteControl: "requested" or "off",
// what the start asked for, never whether it connected). null when the sessions cannot be read.
export function readSessionList(result) {
  if (!result || result.timedOut || result.code !== 0) return null;
  let data = null;
  try {
    data = JSON.parse(String(result.stdout ?? ""));
  } catch {
    return null;
  }
  if (!data || data.ok !== true || !Array.isArray(data.sessions)) return null;
  const out = [];
  for (const x of data.sessions) {
    if (!x || typeof x.name !== "string" || !NAME_RE.test(x.name) || !SESSION_STATES.includes(x.state)) continue;
    const since = x.state === "waiting for input" && typeof x.since === "string" && ISO.test(x.since) ? Date.parse(x.since) : NaN;
    const guard = readGuard(x.guard);
    const pending = readPending(x.pending);
    const remote = REMOTE_STATES.includes(x.remoteControl) ? { remoteControl: x.remoteControl, ...(x.remoteControl === "off" && typeof x.remoteNote === "string" && x.remoteNote ? { remoteNote: x.remoteNote.replace(/\s+/g, " ").trim().slice(0, 300) } : {}) } : {};
    const web = readWeb(x.web);
    const started = typeof x.started === "string" && ISO.test(x.started) ? Date.parse(x.started) : NaN;
    out.push({ name: x.name, state: x.state, since: Number.isFinite(since) ? since : null, ...(Number.isFinite(started) ? { started } : {}), ...(x.quiet === true ? { quiet: true } : {}), ...(guard ? { guard } : {}), ...(pending ? { pending } : {}), ...remote, ...(web ? { web } : {}) });
  }
  return out;
}

// readGuard: the sessions entry's guard part, or null for anything of another shape.
function readGuard(g) {
  if (!g || typeof g !== "object" || Array.isArray(g)) return null;
  if (!Array.isArray(g.files) || g.files.length > MAX_LABELS || !g.files.every(validLabel)) return null;
  if (typeof g.at !== "string" || !ISO.test(g.at) || typeof g.waiting !== "boolean") return null;
  return { files: [...g.files], at: Date.parse(g.at), waiting: g.waiting };
}

// readPending: the sessions entry's pending part, or null for anything of another shape.
function readPending(v) {
  if (!v || typeof v !== "object" || Array.isArray(v)) return null;
  if (v.unknown === true) return { unknown: true };
  if (!Array.isArray(v.files) || v.files.length > MAX_LABELS || !v.files.every(validLabel)) return null;
  if (!Number.isInteger(v.more) || v.more < 0 || v.more > 1e6 || typeof v.digest !== "string" || !DIGEST_RE.test(v.digest)) return null;
  if (!v.files.length && !v.more) return null;
  return { files: [...v.files], more: v.more, digest: v.digest };
}

// readWeb: the sessions entry's web part ({searches, reads, refused, refusedCap, chars} of the current session), or null.
function readWeb(v) {
  if (!v || typeof v !== "object" || Array.isArray(v)) return null;
  const n = (k, max = 1e6) => Number.isSafeInteger(v[k]) && v[k] >= 0 && v[k] <= max;
  if (!(n("searches") && n("reads") && n("refused"))) return null;
  return { searches: v.searches, reads: v.reads, refused: v.refused, refusedCap: v.refusedCap === true, ...(n("chars", 1e9) ? { chars: v.chars } : {}) };
}

// readWebUse: name -> {searches, reads, refused}, the web use of each listed session that has a record.
export function readWebUse(result) {
  const list = readSessionList(result) ?? [];
  return new Map(list.filter((x) => x.web).map((x) => [x.name, x.web]));
}

// webLine: the card's web line: the current session's counts and the command that shows every query and address.
export function webLine(name, web, ctx) {
  if (!web) return "";
  const refused = web.refusedCap ? `, ${esc(String(web.refused))} refused (its limit: further calls are refused)` : web.refused ? `, ${esc(String(web.refused))} refused` : "";
  const chars = Number.isSafeInteger(web.chars) && web.chars > 0 ? `, ${esc(plural(web.chars, "character", "characters"))}` : "";
  return `<p class="small"><strong>Web:</strong> ${esc(plural(web.searches, "search", "searches"))}, ${esc(plural(web.reads, "page read allowed", "page reads allowed"))}${chars}${refused} in this session.</p>${cmd(`studio product web-log ${name}`, ctx, "See what it searched and read")}`;
}

// readGuards: name -> { guard, pending } for the Lifecycle page's cards (empty when the sessions cannot be read).
export function readGuards(result) {
  const list = readSessionList(result) ?? [];
  return new Map(list.filter((x) => x.guard || x.pending).map((x) => [x.name, { guard: x.guard ?? null, pending: x.pending ?? null }]));
}

// guardLine: why a Product Lead the checks guard stopped is waiting ("it changed package.json scripts, so running
// checks needs your OK"), capitalised for the start of a sentence. Plain text: escape it on display.
export function guardLine(guard) {
  const t = guardWaitingText(guard.files);
  return `${t[0].toUpperCase()}${t.slice(1)}.`;
}

// readRemoteControl: name -> "requested" | "off" (Remote Control as asked for at start), for the sessions that say.
export function readRemoteControl(result) {
  const list = readSessionList(result) ?? [];
  return new Map(list.filter((x) => x.remoteControl).map((x) => [x.name, x.remoteControl]));
}

// readRemoteNotes: name -> why a start that had Remote Control only by default went ahead without it (plain text, escape on display).
export function readRemoteNotes(result) {
  const list = readSessionList(result) ?? [];
  return new Map(list.filter((x) => x.remoteNote).map((x) => [x.name, x.remoteNote]));
}

// remoteLine: the card's Remote Control line. "requested" is what the start asked for; whether the session is
// connected is only visible in the Claude app.
export function remoteLine(r, note) {
  if (r === "requested") return `<p class="small"><strong>Remote control:</strong> requested at start. Look for it in the Claude app; its conversation is stored on Anthropic's servers while it is connected.</p>`;
  if (r === "off") return `<p class="small muted"><strong>Remote control:</strong> off.${typeof note === "string" && note ? ` On by default, but not used here: ${esc(note)}` : ""}</p>`;
  return "";
}

// readLeads: name -> the whole entry (state, started, since, quiet, guard, ...), for the cards' Product Lead status
// and next action. null when the sessions cannot be read.
export function readLeads(result) {
  const list = readSessionList(result);
  return list ? new Map(list.map((x) => [x.name, x])) : null;
}

// readSessions: the same as name -> state, as the Lifecycle page uses it. null when the sessions cannot be
// read (the card then offers no actions).
export function readSessions(result) {
  const list = readSessionList(result);
  return list ? new Map(list.map((x) => [x.name, x.state])) : null;
}

// productLeadForm: a POST with the CSRF token and the product name (validated again by the server).
const productLeadForm = (action, name, csrf, label, primary) =>
  `<form method="post" action="${action}" class="lc-product_lead__form"><input type="hidden" name="csrf" value="${esc(csrf ?? "")}"><input type="hidden" name="name" value="${esc(name)}"><button type="submit" class="ob-button ${primary ? "ob-button--primary" : "ob-button--secondary"}">${esc(label)}</button></form>`;

// acceptBlock: the check files that differ from the guard's baseline now (pending, read live by the listing).
// Accept these changes appears only when the whole list is shown here (more 0: every label fits and is one the
// page can display): a POST with the CSRF token and the digest of exactly this state, so the server accepts
// only what is shown (it refuses when the files changed since). Otherwise, and when the listing could not
// compare in its time budget, the card gives the terminal command that lists everything and accepts it. It
// restarts nothing. from: "home" returns to Needs you.
export function acceptBlock(name, pending, ctx, from = "products") {
  const review = cmd(`studio product accept-check-files ${name}`, ctx, "Review and accept at a terminal");
  if (pending.unknown) return `<div class="lc-accept"><p class="small">The checks guard could not compare the check files in time. Run this to see what changed and accept it:</p>${review}</div>`;
  if (pending.more) return `<div class="lc-accept"><p class="small">Its check commands ask you first: it changed ${esc(String(pending.files.length + pending.more))} check files, more than this page can show. Review the whole list and accept it at a terminal:</p>${review}</div>`;
  const items = pending.files.map((l) => `<li><code>${esc(describe(l))}</code></li>`).join("");
  return `<div class="lc-accept"><p class="small">Its check commands ask you first: it changed ${esc(changedText(pending.files))}. If you agree with these changes, accept them: the check commands then run without asking until these files change again. Accepting does not answer a prompt waiting at its terminal.</p>
<ul class="small">${items}</ul>
<form method="post" action="${PRODUCT_LEAD_ACCEPT}" class="lc-product_lead__form"><input type="hidden" name="csrf" value="${esc(ctx.csrf ?? "")}"><input type="hidden" name="name" value="${esc(name)}"><input type="hidden" name="expect" value="${esc(pending.digest)}">${from === "home" ? '<input type="hidden" name="from" value="home">' : ""}<button type="submit" class="ob-button ob-button--secondary">Accept these changes</button></form></div>`;
}

// when: a time from a session entry (ms) as "2026-12-31 10:00 UTC".
const when = (ms) => (Number.isFinite(ms) ? new Date(ms).toISOString().slice(0, 16).replace("T", " ") + " UTC" : "");

// leadLine: the card's Product Lead line: a status badge and when.
function leadLine(p, lead) {
  const s = LEAD_STATUS[lead.state];
  const at = lead.state === "waiting" && lead.since ? ` since ${when(lead.since)}` : (lead.state === "running" || lead.state === "starting" || lead.state === "trust") && lead.started ? ` since ${when(lead.started)}` : lead.state === "ended" && lead.started ? ` started ${when(lead.started)}` : "";
  return `<p class="lc-lead" id="product-lead-${esc(p.name)}"><strong>Product Lead</strong> ${badge(s.badge, s.label)}${at ? `<span class="muted small">${esc(at)}</span>` : ""}</p>`;
}

// moreInfo: the explanations behind the card's one action, in a native disclosure (keyboard and no script).
const moreInfo = (html) => (html ? `<details class="lc-more"><summary>More info</summary><div class="lc-more__body">${html}</div></details>` : "");

// primaryBlock: the one next action of nextAction(), with its explanations in More info.
function primaryBlock(p, next, lead, ctx) {
  const a = next.primary;
  if (!a) return "";
  const attach = `studio product attach ${p.name}`;
  if (a.type === "start") {
    const label = a.again ? "Start the Product Lead again" : "Start the Product Lead";
    const start = cmd(`studio product start ${p.name}`, ctx, "Or at a terminal");
    // Where the button just failed (it ended at once) or the session list cannot be trusted, the terminal command is
    // in view: running it attached shows why. Elsewhere it is under More info.
    // A session that ended at once: what it printed (the start's own line, studio product start --json code "died").
    const printed = a.again && lead.atOnce ? ctx.died?.get(p.name) : "";
    const died = printed ? `<p class="small">It printed: <code>${esc(printed)}</code></p>` : "";
    return `<div class="lc-next">${died}${productLeadForm(PRODUCT_LEAD_START, p.name, ctx.csrf, label, true)}${a.command ? start : ""}${moreInfo(`<p class="small">It runs in the background, in the product's working copy. It reads your brief and sends you its questions.</p><p class="small">A new working copy first asks Claude Code's folder-trust question. Attach once and answer it; this card then shows the attach command.</p>${a.command ? "" : `<p class="small">Or start it at a terminal, attached to it:</p>${start}`}`)}</div>`;
  }
  if (a.type === "attach") {
    // The state line already says it waits; only the checks guard's reason adds something.
    // The checks guard's reason, or for the folder-trust question which answer to choose.
    const why = a.why === "guard" ? `<p class="small">${esc(guardLine(lead.guard))}</p>` : a.why === "trust" ? `<p class="small">Choose Yes: Claude Code's cursor starts on No, exit.</p>` : "";
    return `<div class="lc-next">${why}${cmd(attach, ctx, "Attach to the Product Lead")}${moreInfo(`<p class="small">Run it in a terminal on this machine. Detach again with Ctrl-b d; the Product Lead keeps running.</p>${a.why === "trust" ? `<p class="small">Claude Code asks once per new working copy whether to trust the folder. Until you answer, the Product Lead cannot begin.</p>` : ""}`)}</div>`;
  }
  if (a.type === "question") {
    const href = a.ref ? `/questions#q-${a.ref}-h` : "/questions";
    return `<div class="lc-next"><a class="ob-button ob-button--primary" href="${esc(href)}">${esc(a.ref ? `Answer ${a.ref}` : "Open Questions")}</a></div>`;
  }
  return `<div class="lc-next">${cmd(`studio product status ${p.name}`, ctx, "See its stage table")}</div>`;
}

// actionsRow: every action the Director can take on the card besides the lead one, visible, as one compact row of
// secondary buttons that wraps: Run research, Start the Product Lead (again), Answer a question, and last and quieter
// Stop the Product Lead. The lead action (primaryBlock) is above it and is not repeated here.
function actionsRow(p, next, lead, ctx, research) {
  const a = next.primary;
  const groups = [];
  // Run research with its privacy line and What is sent, together under the button.
  // View research (a button-styled link) goes first, in the same row as Run research again; when Run research leads the
  // card (it is in the lead area above) the view link is alone.
  const lists = a?.type !== "research" && research.button;
  if (research.view || lists) groups.push(`<div class="lc-research">${research.view && lists ? `<div class="ob-cluster">${research.view}${research.button}</div>` : research.view || research.button}${research.viewNote}${lists ? research.note : ""}</div>`);
  const row = [];
  if (lead.state === "ended" && a?.type !== "start" && p.location === "kickoff") row.push(productLeadForm(PRODUCT_LEAD_START, p.name, ctx.csrf, "Start the Product Lead again", false));
  if (lead.state === "none" && a?.type !== "start" && p.location === "kickoff") row.push(productLeadForm(PRODUCT_LEAD_START, p.name, ctx.csrf, "Start the Product Lead", false));
  const ref = openRef(p);
  if (ref && a?.type !== "question") row.push(`<a class="ob-button ob-button--secondary" href="${esc(`/questions#q-${ref}-h`)}">${esc(`Answer ${ref}`)}</a>`);
  if (row.length) groups.push(`<div class="ob-cluster">${row.join("")}</div>`);
  // Stop is last, on its own line with space above, quieter than the rest (no confirmation step, as before).
  if (lead.state !== "none" && lead.state !== "unknown") groups.push(`<div class="lc-stop">${productLeadForm(PRODUCT_LEAD_STOP, p.name, ctx.csrf, "Stop the Product Lead", false).replace("ob-button--secondary", "ob-button--ghost")}</div>`);
  return groups.length ? `<div class="lc-actions">${groups.join("")}</div>` : "";
}

// moreBlock: what is left behind the disclosure: terminal commands and explanations, never an action button.
// Called "Terminal commands" when it holds only commands.
function moreBlock(p, next, lead, ctx, remote, research) {
  const cmds = [];
  const notes = [];
  const a = next.primary;
  if (isLive(lead) && a?.type !== "attach") cmds.push(cmd(`studio product attach ${p.name}`, ctx, "Attach to the Product Lead"));
  if (research.command && a?.type !== "research") cmds.push(research.command);
  if (lead.state !== "none" && lead.state !== "unknown") notes.push(remoteLine(remote?.get(p.name), ctx.remoteNotes?.get(p.name)) + webLine(p.name, ctx.webUse?.get(p.name), ctx));
  if (a?.type !== "status") cmds.push(cmd(`studio product status ${p.name}`, ctx, "See its stage table"));
  const explain = notes.filter(Boolean);
  return `<details class="lc-more"><summary>${explain.length ? "More" : "Terminal commands"}</summary><div class="lc-more__body">${[...explain, ...cmds].join("")}</div></details>`;
}

// whereLine: where the product's files are (a visible muted line on the card).
function whereLine(p) {
  const where = p.location === "main" ? `In the main checkout${p.branch ? `, on the branch ${p.branch}` : ""}.` : `In its kickoff working copy${p.branch ? `, on the branch ${p.branch}` : ""}.`;
  return `<p class="muted small lc-place">${esc(where)}${p.leftover ? " The main checkout also has a copy (merged earlier); this one is read until the kickoff working copy is removed, and studio product list says how." : ""}</p>`;
}

// docLinks: compact links to the product's documents that exist (read-only views, /products/docs).
function docLinks(p, repo) {
  if (!p.docs?.length) return "";
  const label = Object.fromEntries(PRODUCT_DOCS.map(([id, , l]) => [id, l]));
  return `<p class="small lc-docs"><strong>Documents:</strong> ${p.docs.map((id) => `<a class="ob-link" href="${esc(docHref(p.name, id, repo))}">${esc(label[id])}</a>`).join(" &middot; ")}</p>`;
}

// approvalLine: only the approvals that exist or are asked for, as one compact row of badges (none: nothing). A gate
// that is not approved and has no open question is left out: the stepper already shows where the product is.
function approvalLine(p) {
  if (!p.approvals) return "";
  const ref = (r) => (r ? ` <span class="muted small">(${esc(r)})</span>` : "");
  const items = GATES.filter((g) => p.approvals[g]).flatMap((g) => {
    const a = p.approvals[g];
    const stage = GATE_DEFS[g].stage;
    const open = (a.open ?? []).map((o) => `<li>${o.drifted ? badge("warn", `${stage}: ${o.ref} open, ${o.why === "commits" ? "commits added" : "files changed"} since it was asked`) : badge("manual", `${stage}: ${o.ref} waiting for you`)}</li>`);
    if (a.state === "approved") return [`<li>${badge("pass", `${stage} approved ${a.date}`)}${ref(a.ref)}</li>`, ...open];
    if (a.state === "changed") return [`<li>${badge("warn", `${stage} changed since approval, needs a new approval`)}${ref(a.ref)}</li>`, ...open];
    if (a.state === "stopped") return [`<li>${badge("fail", `${stage} stopped ${a.date}${GATE_DEFS[g].stopWord ? ` (${GATE_DEFS[g].stopWord})` : ""}`)}${ref(a.ref)}</li>`, ...open];
    return open;
  });
  return items.length ? `<ul class="lc-approvals small" aria-label="Approvals of ${esc(p.name)}">${items.join("")}</ul>` : "";
}

function productCard(p, model, ctx, sessions, guards, remote) {
  const at = stageIndex(p);
  const track = list(model.stages)
    .map((s, i) => {
      const cls = at < 0 ? "todo" : i < at ? "done" : i === at ? "current" : "todo";
      const word = cls === "done" ? "finished" : cls === "current" ? "current stage" : "not reached yet";
      return `<li class="lc-track__step is-${cls}"${cls === "current" ? ' aria-current="step"' : ""}><a href="/lifecycle#stage-${esc(s.id)}">${cls === "done" ? icon("check") : `<span class="lc-track__num" aria-hidden="true">${i + 1}</span>`}<span>${esc(s.short ?? s.title)}</span><span class="ob-visually-hidden">, ${word}</span></a></li>`;
    })
    .join("");
  const w = waitingFor(p);
  // The whole session entry when the page has it (ctx.leads); otherwise its state and the guard's record.
  const entry = ctx.leads ? ctx.leads.get(p.name) : sessions?.has(p.name) ? { state: sessions.get(p.name), guard: guards?.get(p.name)?.guard ?? undefined } : undefined;
  const lead = leadStatus(entry, Boolean(sessions), ctx.now ?? Date.now());
  const rstatus = ctx.research?.has(p.name) ? ctx.research.get(p.name) : undefined;
  const next = nextAction(p, w, lead, rstatus);
  const you = next.primary !== null && next.primary.type !== "status";
  const leadsResearch = next.primary?.type === "research";
  const research = ctx.research ? researchBlock(p, rstatus, ctx, { lead: leadsResearch, otherPrimary: ["start", "question"].includes(next.primary?.type), early: p.current === "Brief" }) : { line: "", controls: "", button: "", note: "", command: "", stop: "" };
  // Just created (the redirect after New product): a short notice on its card, announced.
  const created = ctx.createdName === p.name ? callout("success", "Product created", CREATED_TEXT, { role: "status" }) : "";
  const limit = ctx.limit?.name === p.name ? limitNotice(ctx.limit) : "";
  const pending = lead.state !== "none" && lead.state !== "unknown" ? guards?.get(p.name)?.pending : null;
  const refresh = `<form method="get" action="/products#product-${esc(p.name)}" class="lc-refresh" data-busy="Checking" data-refresh-card="product-${esc(p.name)}"><input type="hidden" name="card" value="${esc(p.name)}"><button type="submit" class="ob-button ob-button--ghost ob-button--sm">Check again</button></form>`;
  return `<li class="ob-card ob-card__body lc-product" id="product-${esc(p.name)}" tabindex="-1" aria-labelledby="product-${esc(p.name)}-h"${created ? " data-created" : ""}>
<div class="card-head"><h3 id="product-${esc(p.name)}-h"><code>${esc(p.name)}</code></h3>${w.unverified ? badge("warn", "Approval not verified") : you ? badge("manual", "Needs you") : at >= 0 ? `<span class="ob-badge">${esc(STAGE_TITLES[at])}</span>` : badge("warn", "Stage unknown")}</div>
${created}${limit}
<ol class="lc-track" aria-label="Stages of ${esc(p.name)}">${track}</ol>
${approvalLine(p)}
<div class="lc-status">${leadLine(p, lead)}${refresh}</div>
<p class="lc-waiting${you ? " is-you" : ""}">${esc(next.line)}</p>
${leadsResearch ? `<div class="lc-next">${research.controls}</div>` : primaryBlock(p, next, lead, ctx)}
${costLines(ctx.costs, p.name)}
${whereLine(p)}${docLinks(p, ctx.productsRepo)}${research.line}${research.stop}
${actionsRow(p, next, lead, ctx, research)}
${pending ? acceptBlock(p.name, pending, ctx) : ""}
${moreBlock(p, next, lead, ctx, remote, research)}
</li>`;
}

// limitNotice: Start was refused at the Product Lead session limit. l: { name, max, running: [names], line }
// (line: what studio printed). Says what runs and gives the two real ways on as visible links; nothing here stops
// another product's session.
function limitNotice(l) {
  const max = Number.isSafeInteger(l.max) && l.max > 0 ? l.max : 1;
  const running = (l.running ?? []).filter((n) => NAME_RE.test(n));
  const who = running.length ? ` and ${running.map((n) => `<code>${esc(n)}</code>`).join(", ")} ${running.length === 1 ? "is" : "are"} running` : " and all of them are running";
  const links = `<p class="lc-limit__links">${running.map((n) => `<a class="ob-link" href="/products#product-${esc(n)}">Open ${esc(n)} to stop it</a>`).join(" ")} <a class="ob-link" href="/settings#setting-STUDIO_PRODUCT_LEAD_MAX_SESSIONS">Raise the limit in Settings (1 to 4)</a></p>`;
  const printed = l.line ? `<details class="lc-more"><summary>What studio printed</summary><div class="lc-more__body"><pre class="ob-code__pre"><code>${esc(l.line)}</code></pre></div></details>` : "";
  return callout("warning", "Not started", "", { role: "alert", extra: `<p>Only ${esc(String(max))} Product Lead${max === 1 ? " may" : "s may"} run at a time${who}.</p>${links}${printed}` });
}

const CREATED_TEXT = "Your brief is in its working copy. Nothing was committed or pushed.";

function productsSection(model, products, ctx, sessions, guards, remote) {
  let body;
  if (products?.state === "several-repos") {
    body = callout("info", "More than one product repository is managed", "This page lists products of one repository at a time. To see the products of one of them, run:", {
      role: "status",
      extra: cmd("studio product list --repo OWNER/NAME", ctx, "List one repository's products"),
    });
  } else if (!products || products.state !== "ok") {
    body = callout("warning", "Your products could not be read", products?.message ?? "The product list is not available right now.", {
      role: "status",
      extra: `<p>To see why, run:</p>${cmd("studio product list", ctx, "List products")}`,
    });
  } else if (products.products.length === 0) {
    body = emptyState("No products yet", "Start your first product with New product: you write the brief in a form, and the studio prepares a separate working copy with it.", `<p><a class="ob-button ob-button--primary" href="${NEW_PRODUCT}">${icon("plus")}New product</a></p>${cmd("studio product new NAME", ctx, "Start a product")}`, "plus");
  } else {
    body = `<ul class="lc-products-list">${products.products.map((p) => productCard(p, model, { ...ctx, productsRepo: products.repo }, sessions, guards, remote)).join("\n")}</ul>`;
  }
  const skipped = products?.state === "ok" && products.skipped ? `<p class="muted small">${products.skipped === 1 ? "One entry" : `${products.skipped} entries`} in the product list could not be read and ${products.skipped === 1 ? "is" : "are"} not shown.</p>` : "";
  const repo = products?.state === "ok" && products.repo ? `<p class="muted">In <code>${esc(products.repo)}</code>, as the studio's product list reports them.</p>` : "";
  // After New product: the form's draft is done. The notice is on the product's card; when the list does not show
  // the product (it could not be read), on the page.
  let made = "";
  if (ctx.createdName) {
    const shown = products?.state === "ok" && products.products.some((p) => p.name === ctx.createdName);
    made = `<span data-draft-clear="${NEW_PRODUCT}" hidden></span>${shown ? "" : callout("success", `${ctx.createdName} created`, CREATED_TEXT, { role: "status" })}`;
  }
  return `<section class="lc-products" aria-label="Products">${made}${repo}${body}${skipped}</section>`;
}

/**
 * productsPage(model, products, ctx, sessions, guards, remote): the Director's products, one card each (its
 * stage, who it waits for, the Product Lead session with Start planning, Stop and Accept these changes), and the
 * New product button. The explanation of the stages is on the Product lifecycle page, which the cards link to.
 */
export function productsPage(model, products, ctx = {}, sessions = null, guards = null, remote = null) {
  const add = products?.state === "ok" && products.products.length ? `<a class="ob-button ob-button--primary" href="${NEW_PRODUCT}">${icon("plus")}New product</a>` : "";
  const head = titlebar("Products", add, "Where each product is, and what it waits for. How a product gets from idea to launch is on the Product lifecycle page.");
  const body = `<div class="lc lc-page">\n${head}\n${productsSection(model, products, ctx, sessions, guards, remote)}\n</div>`;
  return layout({ title: "Products", current: "products", body, ctx, css: ["/architecture.css", "/lifecycle.css"] });
}

// ---------- the page ----------

export function lifecyclePage(model, ctx = {}) {
  const stages = list(model.stages);
  const counts = { live: 0, partly: 0, planned: 0 };
  for (const s of stages) counts[lcStatus(s.status)]++;
  const legend = ["live", "partly", "planned"]
    .map((s) => `<li class="lg s-${s}"><span class="swatch" aria-hidden="true"></span>${lcBadge(s)}<span class="lg-text">${{ live: "works today", partly: "works, with pieces missing", planned: "agreed, not built yet" }[s]}</span></li>`)
    .join("");
  const roles = Object.entries(model.roles ?? {}).map(([r, d]) => `<div><dt>${esc(roleText(r))}</dt><dd>${esc(d)}</dd></div>`).join("");
  const channels = list(model.channels?.list)
    .map((c) => `<article class="ob-card ob-card__body card lc-channel" id="channel-${esc(c.id)}" aria-labelledby="channel-${esc(c.id)}-h"><h3 id="channel-${esc(c.id)}-h">${esc(c.name)}</h3><p class="purpose">${esc(c.use)}</p><p>${esc(c.text)}</p></article>`)
    .join("\n");
  const planned = list(model.planned)
    .map((p) => `<li class="ob-card ob-card__body card lc-planned s-planned" id="planned-${esc(p.id)}"><div class="card-head"><h3>${esc(p.title)}</h3>${lcBadge("planned")}</div><p>${esc(p.text)}</p>
<p class="muted small">For: ${list(p.stages).map((id) => stages.find((s) => s.id === id)).filter(Boolean).map((s) => `<a href="#stage-${esc(s.id)}" data-stage-link="${esc(s.id)}">${esc(s.title)}</a>`).join(", ")}</p>${list(p.commands).length ? `<p class="small">Command, once it exists (not available yet, so there is nothing to copy): ${p.commands.map((c) => `<span class="lc-future">${esc(c)}</span>`).join(", ")}</p>` : ""}</li>`)
    .join("\n");

  const body = `<div class="arch lc" data-lc data-lc-stages="${esc(stages.map((s) => s.id).join(" "))}">
<header class="arch-hero">
<div class="hero-text"><p class="eyebrow">Product lifecycle</p><h1>${esc(model.title)}</h1><p class="lede">${esc(model.intro)}</p></div>
<div class="hero-side"><p><a class="ob-link ob-link--plain" href="/products">Your products and what each one waits for are on the Products page.</a></p>
<p class="muted small">${counts.live} live &middot; ${counts.partly} partly built &middot; ${counts.planned} planned</p></div>
</header>
<ul class="legend" aria-label="What the styles mean">${legend}<li class="lg"><span class="swatch lc-swatch-you" aria-hidden="true"></span><span><strong>You approve</strong> <span class="lg-text">the stage waits for your answer</span></span></li></ul>
<section class="map lc-map" aria-labelledby="lc-map-h">
<h2 id="lc-map-h" class="ob-visually-hidden">The stages</h2>
<p id="lc-map-desc" class="ob-visually-hidden">${esc(lifecycleDescription(model))}</p>
<div class="map-frame"><div class="map-wide">${renderLifecycleSvg(model, layoutLifecycle(model))}</div><div class="map-narrow">${renderLifecycleStack(model)}</div></div>
<p class="muted small lc-hint">Select a stage to see who does what, what you do, which files come out of it and what ends it.</p>
</section>
<section class="lc-stages" id="stages" aria-labelledby="stages-h">
<h2 id="stages-h">The stages in detail</h2>
<details class="lc-roles"><summary>Who is who</summary><dl>${roles}</dl></details>
${stages.map((s, i) => stagePane(model, s, i, ctx)).join("\n")}
</section>
<section class="lc-loops" id="loops" aria-labelledby="loops-h"><h2 id="loops-h">The two loops</h2>
<div class="flow-grid">${list(model.loops).map(loopCard).join("\n")}</div></section>
<section class="lc-channels" id="channels" aria-labelledby="channels-h"><h2 id="channels-h">Where you answer</h2>
<div class="flow-grid">${channels}</div>
${callout("info", "Why Telegram is not a chat with the Product Lead", model.channels?.whyNotChat ?? "")}
</section>
${planned ? `<section class="lc-planned-list" id="planned" aria-labelledby="planned-h"><h2 id="planned-h">Agreed, not built yet</h2><ul class="cards lc-cards">${planned}</ul></section>` : ""}
<footer class="arch-foot"><p>${icon("pass")}<span>This page is generated from <code>lifecycle/model.json</code>. The tests fail when a command or file named here stops existing, or when the approvals on this page differ from the code. The same text for GitHub readers: <a class="ob-link" href="${REPO_URL}/blob/main/docs/product-lifecycle.md" rel="noreferrer">docs/product-lifecycle.md</a>.</span></p></footer>
</div>`;
  return layout({ title: "Product lifecycle", current: "lifecycle", body, ctx, css: ["/architecture.css", "/lifecycle.css"] });
}

export { LC_STATUS, gateLabel, cliCommand };
