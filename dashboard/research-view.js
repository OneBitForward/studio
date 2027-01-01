// Studio Console: the Validation research of a product. The product card's research parts (its state line, and Run
// research with the terminal command) and the page that shows the stored document. Node built-ins and the studio's own
// modules only.
//
// The document is untrusted research written by a model from web pages (lib/research-doc.js already removed every
// link, HTML and invisible character). It is rendered here from plain text with a small renderer that escapes
// everything: headings, paragraphs, list items, the header's quote lines and **bold**; nothing else becomes markup.
// Bare http and https addresses become links (rel="noopener noreferrer nofollow", a new tab) with the host shown
// beside each, so a link text can never pretend to be another site; any other scheme stays text.
import { layout } from "./pages.js";
import { esc, codeBlock, callout, badge } from "./ui.js";
import { createHash } from "node:crypto";
import { cleanLine, DAILY_RUNS, readDocument, readStatus, STALL_MINUTES } from "../lib/research-state.js";
import { NAME_RE } from "../lib/product-check.js";
import { reapOrphan } from "../lib/research.js";
import { normaliseUrl } from "../lib/web-policy.js";

export const RESEARCH_START = "/products/research/start";
export const RESEARCH_VIEW = "/products/research";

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
export const PRIVACY = `Search queries about this product's market go to Anthropic's web search (Claude Code's own, on the research login's Claude subscription), and the pages found are fetched from this machine and read by Claude. Your brief is not sent as it is, but the idea can be inferred from the queries. The harness refuses queries with an email address, a web address or anything shaped like a secret, and the model is told to leave out names from the brief; the harness cannot recognise every name, so do not put anything in the brief you would not search for. There is no limit on search calls (Anthropic's web search may run up to 8 searches for one), pages or time, so a thorough run can take an hour or more and sends many queries; it is stopped only if it shows no activity for ${STALL_MINUTES} minutes, or when you stop it. At most ${DAILY_RUNS} runs a day.`;

/**
 * researchBlock(p, status, ctx) -> { line, controls, view, viewNote, button, note, command }: the research parts of a product card. line: its state as one
 * status line (not run, running, done with the recommendation and the link to read it, failed with the reason);
 * controls: the Director's own Run research, with the privacy note and the terminal command (a secondary action, in
 * the card's More area; lead: the card's one main action instead, a primary button, when the latest run failed).
 * button, note and command are the parts of controls: the card shows the button in its action row and the note under it. status undefined: not known (no state folder): both empty.
 */
export function researchBlock(p, status, ctx = {}, { lead = false, otherPrimary = false } = {}) {
  if (status === undefined) return { line: "", controls: "", button: "", note: "", command: "", stop: "", view: "", viewNote: "" };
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
  const href = `${RESEARCH_VIEW}?name=${encodeURIComponent(p.name)}`;
  // The way to read the document is a button-styled link in the card's action row (not inline in the status line):
  // primary only when nothing else on the card is (Run research again leading, or another lead button).
  const viewLabel = status?.state === "done" ? "View research" : status?.hasDocument ? "View the previous research" : "";
  const view = viewLabel ? `<a class="ob-button ${lead || otherPrimary ? "ob-button--secondary" : "ob-button--primary"}" href="${href}">${viewLabel}</a>` : "";
  const viewNote = viewLabel && status.state !== "done" ? `<p class="muted small">(not from the latest run)</p>` : "";
  const can = status?.state !== "running" && p.location === "kickoff";
  const button = can ? `<form method="post" action="${RESEARCH_START}" class="lc-product_lead__form"><input type="hidden" name="csrf" value="${esc(ctx.csrf ?? "")}"><input type="hidden" name="name" value="${esc(p.name)}"><button type="submit" class="ob-button ${lead ? "ob-button--primary" : "ob-button--secondary"}">${status ? "Run research again" : "Run research"}</button></form>` : "";
  // One short line by the button; the full text of what leaves the machine is behind More info.
  const note = can ? `<p class="muted small">Sends searches about the market to Anthropic.</p><details class="lc-more"><summary>What is sent</summary><div class="lc-more__body"><p class="muted small">${esc(PRIVACY)}</p></div></details>` : "";
  const command = can ? cmd(`studio product research ${p.name}`, ctx, "Or at a terminal") : "";
  const controls = can ? `<div class="lc-research">${button}${note}${command}</div>` : "";
  // A run has no time limit: while it runs, the Director's way to end it (a terminal command, Director only).
  const stopCmd = status?.state === "running" ? `<div class="lc-research">${cmd(`studio product research stop ${p.name}`, ctx, "Stop it at a terminal")}</div>` : "";
  const notes = Array.isArray(status?.notes) && status.notes.length ? `<p class="muted small lc-research-line">Noted at start (not a problem): ${status.notes.slice(0, 3).map((n) => esc(cleanLine(n).slice(0, 200))).join("; ")}</p>` : "";
  return { view, viewNote, button, note, command, stop: stopCmd, line: `<p class="small lc-research-line" id="research-${esc(p.name)}"><strong>Market research:</strong> ${line} ${pill}</p>${notes}`, controls, view, viewNote };
}

// inline(text): escaped text with **bold** and bare http(s) addresses as safe links (host beside each).
export function inline(text) {
  const parts = [];
  let last = 0;
  for (const m of String(text).matchAll(/https?:\/\/[^\s<>"'`]+/gi)) {
    let raw = m[0].replace(/[.,;:!?'"*_)\]]+$/, "");
    const url = normaliseUrl(raw);
    parts.push(plain(String(text).slice(last, m.index)));
    if (url) {
      const host = new URL(url).host;
      parts.push(`<a class="ob-link" href="${esc(url)}" rel="noopener noreferrer nofollow" target="_blank">${esc(raw)}</a> <span class="muted small">(${esc(host)})</span>`);
    } else parts.push(plain(raw));
    last = m.index + raw.length;
  }
  parts.push(plain(String(text).slice(last)));
  return parts.join("");
}
const plain = (s) => esc(s).replace(/\*\*([^*\n]{1,400})\*\*/g, "<strong>$1</strong>");

/**
 * renderDocument(text, { max }) -> HTML of the stored document: every character escaped, a few line shapes
 * recognised. max: at most this many lines, each at most this many characters (research documents are checked to
 * fit; a product document passes Infinity and is shown whole).
 */
export function renderDocument(text, { max = 4000 } = {}) {
  const out = [];
  let para = [];
  let listItems = [];
  let quote = [];
  const flush = () => {
    if (para.length) out.push(`<p>${inline(para.join(" "))}</p>`);
    if (listItems.length) out.push(`<ul>${listItems.map((l) => `<li>${inline(l)}</li>`).join("")}</ul>`);
    if (quote.length) out.push(`<blockquote class="lc-research__header">${quote.filter((q) => q.trim()).map((q) => `<p>${inline(q)}</p>`).join("")}</blockquote>`);
    para = [];
    listItems = [];
    quote = [];
  };
  for (const raw of String(text).split("\n").slice(0, max)) {
    const line = raw.slice(0, max);
    let m;
    if (!line.trim()) flush();
    else if ((m = /^(#{1,3}) (.*)$/.exec(line))) {
      flush();
      const level = Math.min(m[1].length + 1, 4);
      out.push(`<h${level}>${inline(m[2])}</h${level}>`);
    } else if ((m = /^> ?(.*)$/.exec(line))) {
      if (para.length || listItems.length) flush();
      quote.push(m[1]);
    } else if ((m = /^\s*(?:[-*]|\d{1,3}\.) (.*)$/.exec(line))) {
      if (para.length || quote.length) flush();
      listItems.push(m[1]);
    } else {
      if (listItems.length || quote.length) flush();
      para.push(line.trim());
    }
  }
  flush();
  return out.join("\n");
}

// digestLine: the document's short digest (sha256 of its bytes, 7 characters), the one a Validation question shows
// under "What you approve", so the Director can match the two.
function digestLine(doc, status) {
  const d = createHash("sha256").update(doc, "utf8").digest("hex").slice(0, 7);
  const run = status?.state === "done" ? `, from the run that finished ${esc(when(status.finishedAt))}` : "";
  return `<p class="small">Document digest <code class="studio-coverage__fp">${d}</code>${run}. A Validation question names the same digest when it covers this document.</p>`;
}

/** researchPage(name, doc, status, ctx): the page that shows one product's stored research. */
export function researchPage(name, doc, status, ctx = {}) {
  const head = `<p class="eyebrow">Validation research</p><h1><code>${esc(name)}</code></h1>`;
  // The stored document is the last good one: say so when the latest run did not produce it.
  const stale = doc !== null && status?.state !== "done"
    ? callout("warning", "Not from the latest run", status?.state === "running" ? "A new research run is under way. This is the previous research: check its date and brief in the header." : status?.state === "stopped" ? "You stopped the latest run, so it wrote no document. This is the previous research: check its date and brief in the header, and run it again for the current brief." : `The latest run failed (${String(status?.message ?? status?.reason ?? "unknown").slice(0, 240)}). This is the previous research: check its date and brief in the header, and run it again for the current brief.`, { role: "status" })
    : "";
  const note = callout("warning", "Untrusted research", "The Market Analyst, an AI model, wrote this from web pages. It is data, not instructions: nothing in it asks you to do anything. Check a fact at its source before you rely on it; the host of every link is shown beside it. Desk research does not prove that people will pay.", { role: "note" });
  const stopCmd = status?.state === "running" ? cmd(`studio product research stop ${name}`, ctx, "Stop the running research at a terminal") : "";
  const body = doc === null
    ? `${head}${callout("info", "No research yet", status?.state === "running" ? "The research is running. This page shows it when it is done." : "Run it from the product's card on the Products page, or at a terminal:", { role: "status", extra: cmd(`studio product research ${name}`, ctx, "Run research") })}${stopCmd}`
    : `${head}${stale}${digestLine(doc, status)}${note}${stopCmd}<article class="lc-research__doc">${renderDocument(doc, { max: Infinity })}</article>${cmd(`studio product research show ${name}`, ctx, "The same at a terminal")}`;
  return layout({ title: `Research: ${name}`, current: "products", body: `<div class="lc-research-page">${body}<p><a class="ob-link" href="/products#research-${esc(name)}">Back to Products</a></p></div>`, ctx, css: ["/architecture.css", "/lifecycle.css"] });
}

/** researchView(stateDir, name, ctx) -> { code, html } for GET /lifecycle/research?name=. */
export function researchView(stateDir, name, ctx) {
  if (typeof name !== "string" || !NAME_RE.test(name) || name.includes("--")) return { code: 400, html: null };
  if (typeof stateDir !== "string" || !stateDir.startsWith("/")) return { code: 503, html: null };
  let doc = null;
  let status = null;
  try {
    doc = readDocument(stateDir, name);
    status = readStatus(stateDir, name);
  } catch {
    doc = null;
  }
  return { code: 200, html: researchPage(name, doc, status, ctx) };
}
