// Studio Console: what a product card leads with. One pure function decides, from the product's state and its
// Product Lead session, the session's status (badge and line) and the ONE next action for the Director; the
// Products page renders from it and nothing else. No I/O, no HTML: plain data and plain text (escape on display).
//
// The canonical flow (claude/skills/product-lead/SKILL.md, lifecycle/model.json): the Director starts the Product
// Lead; it asks its brief questions, sets Brief done, starts the Market Analyst research itself, then asks for the
// Validation go/no-go. So the Director's own research run is the lead action only when the latest run failed (its
// reason, a stop or a stall included): then running it again is what the product waits for.

/**
 * researchFailed(status) -> true when the latest research run ended without a usable document: failed for any
 * reason (no-sources and a legacy done record that read no page included, which readStatus reads as failed) or
 * stopped. status: lib/research-state.js readStatus, null (never run) or undefined (not known).
 */
export const researchFailed = (s) => Boolean(s) && (s.state === "failed" || s.state === "stopped" || (s.state === "done" && s.fetches === 0));

/** The session's status, as the card's badge shows it. */
export const LEAD_STATUS = Object.freeze({
  unknown: { badge: "warn", label: "Session unknown" },
  none: { badge: "info", label: "Not running" },
  starting: { badge: "info", label: "Starting" },
  trust: { badge: "manual", label: "Waiting for you" },
  waiting: { badge: "manual", label: "Waiting for you" },
  running: { badge: "pass", label: "Running" },
  ended: { badge: "fail", label: "Ended" },
});

/** How long a just-started session may report nothing before the card says it shows the folder-trust question. */
export const TRUST_AFTER_MS = 20_000;

/**
 * leadStatus(entry, known, now) -> { state, started, since, guard, atOnce }: the Product Lead session of one product.
 * entry: one `studio product sessions --json` entry as readSessionList keeps it (or undefined: no session);
 * known: false when the session list could not be read.
 *   unknown  the list could not be read
 *   none     no session
 *   starting running, no hook has fired yet, started less than TRUST_AFTER_MS ago
 *   trust    running, still no hook TRUST_AFTER_MS after it started: Claude Code's folder-trust question (Claude Code
 *            runs no hooks before it is answered)
 *   waiting  waiting for input at its terminal (guard: the checks guard's prompt, when that is why)
 *   running  running
 *   ended    the session's process exited (atOnce: before any hook fired, so before it began work)
 */
export function leadStatus(entry, known = true, now = Date.now()) {
  if (!known) return { state: "unknown" };
  if (!entry) return { state: "none" };
  const started = Number.isFinite(entry.started) ? entry.started : null;
  if (entry.state === "ended") return { state: "ended", started, atOnce: entry.quiet === true };
  if (entry.state === "waiting for input") return { state: "waiting", started, since: Number.isFinite(entry.since) ? entry.since : null, guard: entry.guard?.waiting ? entry.guard : null };
  if (entry.state === "running" && entry.quiet === true) return { state: started !== null && now - started < TRUST_AFTER_MS ? "starting" : "trust", started };
  if (entry.state === "running") return { state: "running", started };
  return { state: "unknown" };
}

const LIVE = new Set(["running", "waiting", "starting", "trust"]);
/** isLive(lead): a session that is there and not ended (its attach command and Stop apply). */
export const isLive = (lead) => LIVE.has(lead.state);

/**
 * nextAction(p, w, lead) -> { primary, line }. p: the product (readProducts), w: waitingFor(p) (its stage
 * sentence), lead: leadStatus(...). primary is null or exactly one of:
 *   { type: "status" }                  the product's files cannot be read or verified: its stage table command
 *   { type: "attach", why }             the Product Lead waits at its terminal (why: "trust", "guard" or "input")
 *   { type: "question", ref }           a question waits for the Director (ref: the open approval question, or null)
 *   { type: "research" }                the latest research run failed (researchFailed), or Validation is reached and
 *                                       research never ran, in a kickoff working copy, with no session running and no
 *                                       question open: Run research (again)
 *   { type: "start", again, command }   no session, or it ended (or the list is unreadable), and work remains, in a
 *                                       kickoff working copy only; command: show the terminal command under the button
 *                                       (it ended at once, or the session list cannot be trusted)
 * A session waiting at its terminal comes first whatever the stage, then an open question (also on a stopped or
 * launched product), then the stage's own end. line: the card's state line, plain text, never claiming the Product
 * Lead works when no session runs.
 */
export function nextAction(p, w, lead, research) {
  const running = isLive(lead);
  if (p.status !== "ok" || w.unverified) return { primary: { type: "status" }, line: w.text };
  if (lead.state === "trust") return { primary: { type: "attach", why: "trust" }, line: "Next: attach and answer Claude Code's folder-trust question." };
  if (lead.state === "waiting") return { primary: { type: "attach", why: lead.guard ? "guard" : "input" }, line: "Next: attach to the Product Lead. It is waiting for you." };
  const ref = openRef(p);
  if (w.you || ref) {
    const text = `Next: ${(w.you ? w.text : `${w.text} ${ref} waits for your answer.`).replace(/^./, (c) => c.toLowerCase())}`;
    return { primary: { type: "question", ref }, line: running || lead.state === "unknown" ? text : `${text} No Product Lead is running.` };
  }
  if (w.final) return { primary: null, line: w.text };
  // Never in stage 1 Brief: the research is a Validation step there, so the next step is the Product Lead's state.
  if (p.location === "kickoff" && p.current !== "Brief" && researchFailed(research)) return { primary: { type: "research" }, line: "Next: run the market research again (Validation). The last run did not finish." };
  // Validation, research never run, nobody working on it: the research is the step (it is also what the Product Lead
  // starts by itself when it runs).
  if (p.location === "kickoff" && p.current === "Validation" && research === null && !running && lead.state !== "starting" && lead.state !== "unknown" && p.stages.find((x) => x.stage === "Validation")?.state !== "stopped") return { primary: { type: "research" }, line: "Next: run the market research. It is the first step of Validation." };
  if (lead.state === "starting") return { primary: null, line: "The Product Lead is starting." };
  if (lead.state === "unknown") return { primary: p.location === "kickoff" ? { type: "start", again: false, command: true } : null, line: `${stageLine(p, w)} Its Product Lead session could not be read.${p.location === "kickoff" ? " Next: start the Product Lead." : ""}` };
  if (!running) {
    const go = p.location === "kickoff" ? " Next: start the Product Lead again." : "";
    const line = lead.state === "ended"
      ? `${lead.atOnce ? "The Product Lead exited before it began work." : "The Product Lead exited."}${go}`
      : p.location === "kickoff" ? `Next: start the Product Lead. ${startWhy(p)}` : `${stageLine(p, w)} No Product Lead is running.`;
    return { primary: p.location === "kickoff" ? { type: "start", again: lead.state === "ended", command: lead.state === "ended" && lead.atOnce === true } : null, line };
  }
  return { primary: null, line: w.text };
}

// startWhy: what the Product Lead does when it starts, for the line above Start (short, by stage).
function startWhy(p) {
  if (p.current === "Brief") return "It reviews your brief with you.";
  return `It picks up ${p.current}.`;
}

// stageLine: where the product stands, without saying who works on it (for when no Product Lead runs, or that is
// unknown). The stage sentences that name the Product Lead's work become plain stage words.
function stageLine(p, w) {
  const t = p.current;
  const state = p.stages.find((x) => x.stage === t)?.state;
  if (t === "Maintain" || t === "launched") return w.text;
  if (state === "in progress" || state === "changes requested") return `${t} is in progress.`;
  if (state === "not started" || state === undefined) return `${t} is next.`;
  return w.text;
}

// openRef: the first open approval question of the product, if the product list names one.
export function openRef(p) {
  for (const a of Object.values(p.approvals ?? {})) for (const o of a.open ?? []) if (o.ref) return o.ref;
  return null;
}
