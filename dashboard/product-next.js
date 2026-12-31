// Studio Console: what a product card leads with. One pure function decides, from the product's state and its
// Product Lead session, the session's status (badge and line) and the ONE next action for the Director; the
// Products page renders from it and nothing else. No I/O, no HTML: plain data and plain text (escape on display).
//
// The canonical flow (claude/skills/product-lead/SKILL.md, lifecycle/model.json): the Director starts the Product
// Lead; it asks its brief questions, sets Brief done, starts the Market Analyst research itself, then asks for the
// Validation go/no-go. So the Director's own research run is never the lead action.

/** The session's status, as the card's badge shows it. */
export const LEAD_STATUS = Object.freeze({
  unknown: { badge: "warn", label: "Session unknown" },
  none: { badge: "info", label: "Not running" },
  starting: { badge: "manual", label: "Waiting for you" },
  waiting: { badge: "manual", label: "Waiting for you" },
  running: { badge: "pass", label: "Running" },
  ended: { badge: "fail", label: "Ended" },
});

/**
 * leadStatus(entry, known) -> { state, started, since, guard, atOnce }: the Product Lead session of one product.
 * entry: one `studio product sessions --json` entry as readSessionList keeps it (or undefined: no session);
 * known: false when the session list could not be read.
 *   unknown  the list could not be read
 *   none     no session
 *   starting running, but no hook has fired since it started: Claude Code's folder-trust question (or it is just starting)
 *   waiting  waiting for input at its terminal (guard: the checks guard's prompt, when that is why)
 *   running  running
 *   ended    the session's process exited (atOnce: before any hook fired, so before it began work)
 */
export function leadStatus(entry, known = true) {
  if (!known) return { state: "unknown" };
  if (!entry) return { state: "none" };
  const started = Number.isFinite(entry.started) ? entry.started : null;
  if (entry.state === "ended") return { state: "ended", started, atOnce: entry.quiet === true };
  if (entry.state === "waiting for input") return { state: "waiting", started, since: Number.isFinite(entry.since) ? entry.since : null, guard: entry.guard?.waiting ? entry.guard : null };
  if (entry.state === "running" && entry.quiet === true) return { state: "starting", started };
  if (entry.state === "running") return { state: "running", started };
  return { state: "unknown" };
}

const isLead = (s) => s === "running" || s === "waiting" || s === "starting";

/**
 * nextAction(p, w, lead) -> { primary, line }. p: the product (readProducts), w: waitingFor(p) (its stage
 * sentence), lead: leadStatus(...). primary is null or exactly one of:
 *   { type: "status" }                  the product's files cannot be read or verified: its stage table command
 *   { type: "attach", why }             the Product Lead waits at its terminal (why: "trust", "guard" or "input")
 *   { type: "question", ref }           a question waits for the Director (ref: the open approval question, or null)
 *   { type: "start", again }            no session, or it ended, and work remains (a kickoff working copy only)
 * line: the card's state line, plain text, never claiming the Product Lead works when no session runs.
 */
export function nextAction(p, w, lead) {
  const running = isLead(lead.state);
  if (p.status !== "ok" || w.unverified) return { primary: { type: "status" }, line: w.text };
  if (w.final) return { primary: null, line: w.text };
  if (lead.state === "starting") return { primary: { type: "attach", why: "trust" }, line: "The Product Lead started. It shows Claude Code's folder-trust question first: attach and answer it." };
  if (lead.state === "waiting") return { primary: { type: "attach", why: lead.guard ? "guard" : "input" }, line: "The Product Lead is waiting for you at its terminal." };
  if (w.you) return { primary: { type: "question", ref: openRef(p) }, line: running || lead.state === "unknown" ? w.text : `${w.text} No Product Lead is running.` };
  if (lead.state === "unknown") return { primary: null, line: `${stageLine(p, w)} Its Product Lead session could not be read.` };
  if (!running) {
    const line = lead.state === "ended"
      ? (lead.atOnce ? "The Product Lead exited before it began work." : "The Product Lead exited.")
      : `${stageLine(p, w)} No Product Lead is running.`;
    return { primary: p.location === "kickoff" ? { type: "start", again: lead.state === "ended" } : null, line };
  }
  return { primary: null, line: w.text };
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
function openRef(p) {
  for (const a of Object.values(p.approvals ?? {})) for (const o of a.open ?? []) if (o.ref) return o.ref;
  return null;
}
