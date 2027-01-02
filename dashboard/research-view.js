// Studio Console: the Validation research of a product. The product card's research parts (its state line, and Run
// research with the terminal command) and the page that shows the stored document. Node built-ins and the studio's own
// modules only.
//
// The document is untrusted research written by a model from web pages (lib/research-doc.js already removed every
// link, HTML and invisible character). It is rendered here from plain text with a small renderer that escapes
// everything (see doc-render.js): headings, lists, code, tables, quotes, bold and emphasis; nothing else becomes markup.
// Bare http and https addresses become links (rel="noopener noreferrer nofollow", a new tab) with the host shown
// beside each, so a link text can never pretend to be another site; any other scheme stays text.
import { layout } from "./pages.js";
import { esc, codeBlock, callout, badge } from "./ui.js";
import { createHash } from "node:crypto";
import { cleanLine, DAILY_RUNS, readDocument, readStatus, RESEARCH_SUBCOMMANDS, STALL_MINUTES } from "../lib/research-state.js";
import { NAME_RE } from "../lib/product-check.js";
import { reapOrphan } from "../lib/research.js";
import { docRunId, GUIDANCE_MAX, guidanceFor, listVersions, readGuidance, readVersion, VERSION_RE } from "../lib/research-guidance.js";

export const RESEARCH_START = "/products/research/start";
export const RESEARCH_VIEW = "/products/research";
// The Start research page: the Director's guidance for the next run, then Start research (a POST to RESEARCH_START).
export const RESEARCH_NEW = "/products/research/new";
export const newHref = (name) => `${RESEARCH_NEW}?name=${encodeURIComponent(name)}`;
// The browser draft of the guidance, one per product (app.js data-draft; console-client.js checks the key's shape).
export const draftKey = (name) => `${RESEARCH_NEW}:${name}`;

const cmd = (c, ctx, label) => codeBlock(String(c).replace(/^studio(?=\s|$)/, ctx.cli ?? "studio"), { label });
const ISO = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{3})?)?Z$/;
const when = (s) => (typeof s === "string" && ISO.test(s) ? s.slice(0, 16).replace("T", " ") + " UTC" : "unknown time");
const RECS = ["go", "no-go", "change direction"];

/** readResearch(stateDir, names) -> Map name -> the last run's status (or null), for the product cards. */
export function readResearch(stateDir, names, { reap = {} } = {}) {
  const out = new Map();
  if (typeof stateDir !== "string" || !stateDir.startsWith("/")) return out;
  for (const n of names) {
    if (!NAME_RE.test(n)) continue;
    try {
      // A run whose worker died while its session still runs: the session is ended before the card shows it.
      try {
        reapOrphan(stateDir, n, reap);
      } catch {
        // the record stays as it is; the next look tries again
      }
      const s = readStatus(stateDir, n);
      out.set(n, s && s.state !== "done" ? { ...s, hasDocument: readDocument(stateDir, n) !== null } : s);
    } catch {
      out.set(n, { state: "failed", reason: "status-unreadable", message: "the research state cannot be read" });
    }
  }
  return out;
}

// The privacy note next to every Run research button: what leaves the machine.
export const GUIDANCE_SENT = "Your guidance for the run, and your guidance from earlier runs, are sent to Claude together with the brief, as the Market Analyst's instructions for what to research; the model is told not to paste them into search queries. The previous research document goes with them, as earlier findings to check and build on.";
export const PRIVACY = `Search queries about this product's market go to Anthropic's web search (Claude Code's own, on the research login's Claude subscription), and the pages found are fetched from this machine and read by Claude. Your brief is not sent as it is, but the idea can be inferred from the queries. The harness refuses queries with an email address, a web address or anything shaped like a secret, and the model is told to leave out names from the brief; the harness cannot recognise every name, so do not put anything in the brief you would not search for. There is no limit on search calls (Anthropic's web search may run up to 8 searches for one), pages or time, so a thorough run can take an hour or more and sends many queries; it is stopped only if it shows no activity for ${STALL_MINUTES} minutes, or when you stop it. At most ${DAILY_RUNS} runs a day.`;

/**
 * runLine(status) -> the last run as one line of trusted HTML (every value escaped): not run, running, done with the
 * recommendation, stopped or failed with the reason, the calls the hook refused, its badge, and whether the run had
 * the Director's guidance.
 */
export function runLine(status) {
  let line;
  if (!status) line = "not run yet";
  else if (status.state === "running") line = `running since ${esc(when(status.startedAt))}`;
  else if (status.state === "done") line = `done ${esc(when(status.finishedAt))}${RECS.includes(status.recommendation) ? `, recommendation <strong>${esc(status.recommendation)}</strong>` : ""}`;
  else if (status.state === "stopped") line = `stopped by you ${esc(when(status.finishedAt))}; no document was written`;
  else line = `failed: ${esc(String(status.message ?? status.reason ?? "unknown").slice(0, 240))}`;
  // The calls the hook refused in the run (the status record's refused: a count and the harness's own reasons).
  const r = status?.refused;
  if (status && status.state !== "running" && r && Number.isSafeInteger(r.count) && r.count > 0) {
    const reasons = (Array.isArray(r.reasons) ? r.reasons : []).slice(0, 3).map((x) => cleanLine(String(x)).slice(0, 160)).filter(Boolean);
    line += `; ${esc(String(r.count))} call${r.count === 1 ? "" : "s"} refused${reasons.length ? `: ${esc(reasons.join("; "))}` : ""}`;
  }
  const pill = !status ? "" : status.state === "done" ? badge("pass", "Research done") : status.state === "running" ? badge("info", "Research running") : badge("warn", "Research failed");
  return `${line} ${pill}${status?.guided === true ? ' <span class="muted">(with your guidance)</span>' : ""}`;
}

/**
 * researchBlock(p, status, ctx) -> { line, controls, view, viewNote, button, note, command }: the research parts of a product card. line: its state as one
 * status line (not run, running, done with the recommendation and the link to read it, failed with the reason);
 * controls: the Director's own Run research, with the privacy note and the terminal command (a secondary action, in
 * the card's More area; lead: the card's one main action instead, a primary button, when the latest run failed).
 * button, note and command are the parts of controls: the card shows the button in its action row and the note under it. status undefined: not known (no state folder): both empty.
 */
export function researchBlock(p, status, ctx = {}, { lead = false, otherPrimary = false, early = false } = {}) {
  if (status === undefined) return { line: "", controls: "", button: "", note: "", command: "", stop: "", view: "", viewNote: "" };
  const line = runLine(status);
  const href = `${RESEARCH_VIEW}?name=${encodeURIComponent(p.name)}`;
  // The way to read the document is a button-styled link in the card's action row (not inline in the status line):
  // primary only when nothing else on the card is (Run research again leading, or another lead button).
  const viewLabel = status?.state === "done" ? "View research" : status?.hasDocument ? "View the previous research" : "";
  const view = viewLabel ? `<a class="ob-button ${lead || otherPrimary ? "ob-button--secondary" : "ob-button--primary"}" href="${href}">${viewLabel}</a>` : "";
  const viewNote = viewLabel && status.state !== "done" ? `<p class="muted small">(not from the latest run)</p>` : "";
  // A product named like a research subcommand (named before the word was reserved) cannot be researched.
  const reserved = RESEARCH_SUBCOMMANDS.includes(p.name);
  const can = status?.state !== "running" && p.location === "kickoff" && !reserved;
  // Run research leads to the Start research page, where the Director may add guidance for the run first.
  const button = can && !early ? `<a class="ob-button ${lead ? "ob-button--primary" : "ob-button--secondary"}" href="${esc(newHref(p.name))}">${status ? "Run research again" : "Run research"}</a>` : "";
  // One short line by the button; the full text of what leaves the machine is behind More info.
  const note = can && !early ? `<p class="muted small">Sends searches about the market to Anthropic.</p><details class="lc-more"><summary>What is sent</summary><div class="lc-more__body"><p class="muted small">${esc(PRIVACY)}</p></div></details>` : "";
  const command = can ? cmd(`studio product research ${p.name}`, ctx, "Or at a terminal") : "";
  const controls = can && !early ? `<div class="lc-research">${button}${note}${command}</div>` : "";
  // A run has no time limit: while it runs, the Director's way to end it (a terminal command, Director only).
  const stopCmd = status?.state === "running" ? `<div class="lc-research">${cmd(`studio product research stop ${p.name}`, ctx, "Stop it at a terminal")}</div>` : "";
  // Research just started from the Start research page: its guidance draft in this browser is done.
  const clear = ctx.researchStarted === p.name ? `<span data-draft-clear="${esc(draftKey(p.name))}" hidden></span>` : "";
  const notes = Array.isArray(status?.notes) && status.notes.length ? `<p class="muted small lc-research-line">Noted at start (not a problem): ${status.notes.slice(0, 3).map((n) => esc(cleanLine(n).slice(0, 200))).join("; ")}</p>` : "";
  const named = reserved ? `<p class="muted small lc-research-line">A product named ${esc(p.name)} cannot be researched: the word is a research command. Give the product another name to research it.</p>` : "";
  return { view, viewNote, button, note, command, stop: stopCmd, line: early && !status ? "" : `<p class="small lc-research-line" id="research-${esc(p.name)}"><strong>Validation: market research</strong><br> ${line}</p>${notes}${named}${clear}`, controls, view, viewNote };
}

// inline and renderDocument: the Markdown renderer for the stored documents lives in doc-render.js.
import { renderDocument } from "./doc-render.js";
export { inline, renderDocument } from "./doc-render.js";

// digestLine: the document's short digest (sha256 of its bytes, 7 characters), the one a Validation question shows
// under "What you approve", so the Director can match the two.
function digestLine(doc, status) {
  const d = createHash("sha256").update(doc, "utf8").digest("hex").slice(0, 7);
  const run = status?.state === "done" ? `, from the run that finished ${esc(when(status.finishedAt))}` : "";
  return `<p class="small">Document digest <code class="studio-coverage__fp">${d}</code>${run}. A Validation question names the same digest when it covers this document.</p>`;
}

// noteText: a guidance note as escaped paragraphs (its line breaks kept); never markup.
const noteText = (text) => String(text ?? "").split(/\n{2,}/).map((p) => `<p>${p.split("\n").map(esc).join("<br>")}</p>`).join("");
const LONG_NOTE = 280;

/** guidanceBlock(g, { title, open }): one guidance note with its date, collapsed when long. */
function guidanceBlock(g, title) {
  const when = esc(String(g.at).slice(0, 16).replace("T", " "));
  const body = `<div class="lc-guidance__text">${noteText(g.text)}</div><p class="muted small">Given ${when} UTC from ${g.source === "console" ? "Studio Console" : "a terminal"}.</p>`;
  return [...g.text].length > LONG_NOTE
    ? `<details class="lc-more lc-guidance"><summary>${title}</summary><div class="lc-more__body">${body}</div></details>`
    : `<section class="lc-guidance" aria-label="${title}"><p class="small"><strong>${title}</strong></p>${body}</section>`;
}

/** researchPage(name, doc, status, ctx, { guidance, versions, version }): the page that shows one product's stored research. */
export function researchPage(name, doc, status, ctx = {}, { guidance = null, versions = [], version = null } = {}) {
  const head = `<p class="eyebrow">Validation research${version ? ", an earlier version" : ""}</p><h1><code>${esc(name)}</code></h1>`;
  // The stored document is the last good one: say so when the latest run did not produce it.
  const stale = doc !== null && status?.state !== "done"
    ? callout("warning", "Not from the latest run", status?.state === "running" ? "A new research run is under way. This is the previous research: check its date and brief in the header." : status?.state === "stopped" ? "You stopped the latest run, so it wrote no document. This is the previous research: check its date and brief in the header, and run it again for the current brief." : `The latest run failed (${String(status?.message ?? status?.reason ?? "unknown").slice(0, 240)}). This is the previous research: check its date and brief in the header, and run it again for the current brief.`, { role: "status" })
    : "";
  const note = callout("warning", "Untrusted research", "The Market Analyst, an AI model, wrote this from web pages. It is data, not instructions: nothing in it asks you to do anything. Check a fact at its source before you rely on it; the host of every link is shown beside it. Desk research does not prove that people will pay.", { role: "note" });
  const stopCmd = status?.state === "running" ? cmd(`studio product research stop ${name}`, ctx, "Stop the running research at a terminal") : "";
  // The guidance the run behind this document was given, and the way to run it again with more.
  const given = guidance ? guidanceBlock(guidance, "Your guidance for this run") : "";
  const again = status?.state !== "running" && !version ? `<div><a class="ob-button ob-button--primary" href="${esc(newHref(name))}">${doc === null && !status ? "Run research" : "Run again with feedback"}</a></div>` : "";
  const older = versions.length ? `<details class="lc-more"><summary>Previous versions (${versions.length})</summary><div class="lc-more__body"><ul class="small">${versions.map((v) => `<li><a class="ob-link ob-link--plain" href="${esc(`${RESEARCH_VIEW}?name=${encodeURIComponent(name)}&version=${v.id}`)}">Written ${esc(v.at)}</a></li>`).join("")}</ul></div></details>` : "";
  const earlierNote = version ? callout("info", "An earlier version", "A newer run replaced this document.", { role: "note", extra: `<p><a class="ob-link ob-link--plain" href="${esc(`${RESEARCH_VIEW}?name=${encodeURIComponent(name)}`)}">Read the current research</a></p>` }) : "";
  const body = doc === null
    ? `${head}${callout("info", "No research yet", status?.state === "running" ? "The research is running. This page shows it when it is done." : "Run it from the product's card on the Products page, or at a terminal:", { role: "status", extra: cmd(`studio product research ${name}`, ctx, "Run research") })}${stopCmd}${again}`
    : `${head}${earlierNote}${version ? "" : stale}${version ? "" : digestLine(doc, status)}${given}${again}${note}${version ? "" : stopCmd}<article class="lc-research__doc">${renderDocument(doc, { max: Infinity })}</article>${older}${version ? "" : cmd(`studio product research show ${name}`, ctx, "The same at a terminal")}`;
  return layout({ title: `Research: ${name}`, current: "products", body: `<div class="lc-research-page">${body}<p><a class="ob-link ob-link--plain" href="/products#research-${esc(name)}">Back to Products</a></p></div>`, ctx, css: ["/architecture.css", "/lifecycle.css"] });
}

const okName = (name) => typeof name === "string" && NAME_RE.test(name) && !name.includes("--");

/**
 * researchView(stateDir, name, ctx, { version }) -> { code, html } for GET /products/research?name=[&version=]: the
 * stored document (or a kept earlier one), the guidance its run was given (by the run id in its header), the
 * earlier versions. version: not a kept one -> 404.
 */
export function researchView(stateDir, name, ctx, { version = null } = {}) {
  if (!okName(name)) return { code: 400, html: null };
  if (version !== null && (typeof version !== "string" || !VERSION_RE.test(version))) return { code: 404, html: null };
  if (typeof stateDir !== "string" || !stateDir.startsWith("/")) return { code: 503, html: null };
  let doc = null;
  let status = null;
  let guidance = null;
  let versions = [];
  try {
    doc = version ? readVersion(stateDir, name, version) : readDocument(stateDir, name);
    status = readStatus(stateDir, name);
    versions = listVersions(stateDir, name);
    const runId = doc === null ? null : docRunId(doc);
    guidance = runId ? guidanceFor(stateDir, name, runId) : null;
  } catch {
    doc = doc ?? null;
  }
  if (version && doc === null) return { code: 404, html: null };
  return { code: 200, html: researchPage(name, doc, status, ctx, { guidance, versions, version }) };
}

/**
 * newResearchPage(name, status, notes, ctx, { error, value }) -> the Start research page: the last run's one line,
 * the Director's earlier guidance (newest first; several behind one disclosure), the guidance field (kept as a draft
 * in this browser), what is sent, and one primary button. error/value: a refused submit shown again.
 */
export function newResearchPage(name, status, notes, ctx = {}, { error = "", value = "" } = {}) {
  const again = Boolean(status);
  const title = again ? "Run research again" : "Run research";
  const list = (Array.isArray(notes) ? notes : []).slice().reverse();
  const item = (g) => `<li class="lc-guidance"><p class="muted small">${esc(String(g.at).slice(0, 16).replace("T", " "))} UTC</p><div class="lc-guidance__text">${noteText(g.text)}</div></li>`;
  const earlier = !list.length ? ""
    : list.length === 1 ? `<section class="lc-guidance-list" aria-labelledby="rg-earlier-h"><p class="small" id="rg-earlier-h"><strong>Your earlier guidance</strong> (it goes to this run too; newer guidance wins)</p><ul class="lc-guidance__items">${item(list[0])}</ul></section>`
      : `<details class="lc-more lc-guidance-list"><summary>Your earlier guidance (${list.length} notes, newest first)</summary><div class="lc-more__body"><p class="muted small">The newest 20 go to this run too; where they disagree, newer guidance wins.</p><ul class="lc-guidance__items">${list.map(item).join("")}</ul></div></details>`;
  const running = status?.state === "running";
  const form = running
    ? callout("info", "Research is running", "Wait until it ends to start it again.", { role: "status", extra: cmd(`studio product research stop ${name}`, ctx, "Stop it at a terminal") })
    : `<form method="post" action="${RESEARCH_START}" class="lc-research-form" data-draft="${esc(draftKey(name))}"${error ? " data-draft-server" : ""} data-busy="Starting">
<input type="hidden" name="csrf" value="${esc(ctx.csrf ?? "")}"><input type="hidden" name="name" value="${esc(name)}">
${error ? callout("danger", "Not started", error, { role: "alert" }) : ""}
<div class="ob-field"><label class="ob-field__label" for="rg-text">Guidance for this run (optional)</label>
<textarea class="ob-textarea" id="rg-text" name="guidance" rows="6" maxlength="${GUIDANCE_MAX}" autocomplete="off" aria-describedby="rg-hint">${esc(value)}</textarea>
<p class="ob-field__hint" id="rg-hint">What to look into, what was wrong or missing last time, segments, competitors, assumptions to use (for example the real build cost). At most ${GUIDANCE_MAX.toLocaleString("en-US")} characters. Leave it empty to run from the brief${list.length ? " and your earlier guidance" : ""}.</p></div>
<p class="muted small">Sends searches about the market to Anthropic.</p><details class="lc-more"><summary>What is sent</summary><div class="lc-more__body"><p class="muted small">${esc(GUIDANCE_SENT)}</p><p class="muted small">${esc(PRIVACY)}</p></div></details>
<div><button type="submit" class="ob-button ob-button--primary">Start research</button></div>
</form>
<details class="lc-more"><summary>Terminal command</summary><div class="lc-more__body">${cmd(`studio product research ${name} --note "What to look into this time"`, ctx, "The same at a terminal")}</div></details>`;
  const body = `<p class="eyebrow">Market research</p><h1>${title}: <code>${esc(name)}</code></h1>
<p class="small lc-research-line"><strong>Last run:</strong> ${runLine(status ?? null)}</p>
${earlier}${form}<p><a class="ob-link ob-link--plain" href="/products#product-${esc(name)}">Back to Products</a></p>`;
  return layout({ title: `${title}: ${name}`, current: "products", body: `<div class="lc-research-page">${body}</div>`, ctx, css: ["/architecture.css", "/lifecycle.css"] });
}

/** researchNewView(stateDir, name, ctx, opts) -> { code, html } for GET /products/research/new?name= (and a refused POST). */
export function researchNewView(stateDir, name, ctx, opts = {}) {
  if (!okName(name)) return { code: 400, html: null };
  if (RESEARCH_SUBCOMMANDS.includes(name)) return { code: 409, html: null };
  if (typeof stateDir !== "string" || !stateDir.startsWith("/")) return { code: 503, html: null };
  let status = null;
  let notes = [];
  try {
    status = readStatus(stateDir, name);
    notes = readGuidance(stateDir, name);
  } catch {
    status = null;
  }
  return { code: opts.error ? 400 : 200, html: newResearchPage(name, status, notes, ctx, opts) };
}
