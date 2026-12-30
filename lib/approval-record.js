// Approval records: the pure part of "an approval covers exactly these files" (lib/approvals.js does the git
// side). Node built-ins only and no imports of the studio's own modules, so lib/director.js can use it without
// a cycle.
//
// A gate approval question (`studio product approval request <name> <gate>`) carries a binding the harness
// computed, never the Product Lead: {v, gate, commit, fingerprint, count, covers, files, state, run} (version 2;
// version 1, without state and run, still reads for the gates that cover no state record). When the Director's
// accepted answer to such a question is exactly its gate's approveWord (GATE_DEFS), lib/director.js record() appends an approval record
// to director/approvals.jsonl under the director lock, BEFORE the answer line (audit before effect: a record
// whose answer never landed matches no accepted answer and is ignored). Record:
//   {v: 1, product, gate, ref, commit, fingerprint, approvedAt, via, digest}
// digest is sha256 of the canonical JSON [RECORD_TAG, product, gate, ref, commit, fingerprint, approvedAt, via],
// as lib/confirmations.js does for its payload: it catches a record edited by hand or damaged on disk, not a
// same-user process that sets out to forge one (docs/threat-model.md).

import { createHash } from "node:crypto";

/**
 * GATE_DEFS: the one table of the gates a Director approval is bound to files for. Everything else is derived
 * from it (a new gate is one row). Per gate:
 *   stage        the STATUS.md stage it approves
 *   action       the one `studio ask --action` its question is asked with (lib/product.js APPROVAL_ACTIONS)
 *   tier         "chat" (Telegram counts) or "dashboard" (the Console or the terminal only)
 *   approveWord  the answer that is the approval (and the first option)
 *   stopWord     optional: the answer that stops the product at this stage (gateStatus "stopped")
 *   options      exactly the options its question offers
 *   bindsCommit  true: the approval is for one commit as a whole (the commit is part of the fingerprint, and
 *                status --commit checks the commit being deployed); false: for the covered files as they are
 *   covers(name) what a NEW request covers: [{ path, required, kind? }], a path ending in "/" a folder (paths as the
 *                Product Lead skill prescribes; each question stores its own, so a change here affects new requests only).
 *                kind "state": a file in the studio state folder, outside git (path relative to it), hashed by its
 *                bytes; the binding stores its digest, and a missing or different file makes the approval lapse.
 *   provenance   optional: where the gate's state files must come from, checked by the provider registered for it
 *                (lib/approvals.js registerProvenance); its bindings record that origin as run: { id, finishedAt }.
 */
export const GATE_DEFS = Object.freeze({
  validation: Object.freeze({ stage: "Validation", action: "question", tier: "chat", approveWord: "go", stopWord: "no-go", options: Object.freeze(["go", "no-go", "change direction"]), bindsCommit: false, provenance: "research-run", covers: (name) => [{ path: `docs/products/${name}/brief.md`, required: true }, { kind: "state", path: `research/products/${name}/validation.md`, required: true }] }),
  spec: Object.freeze({ stage: "Spec and prototype", action: "question", tier: "chat", approveWord: "approve", options: Object.freeze(["approve", "changes"]), bindsCommit: false, covers: (name) => [{ path: `docs/products/${name}/spec.md`, required: true }, { path: `products/${name}/prototype/`, required: true }] }),
  architecture: Object.freeze({ stage: "Architecture", action: "question", tier: "chat", approveWord: "approve", options: Object.freeze(["approve", "changes"]), bindsCommit: false, covers: (name) => [{ path: `docs/products/${name}/architecture.md`, required: true }, { path: `docs/products/${name}/adr/`, required: false }] }),
  launch: Object.freeze({ stage: "Launch", action: "deploy", tier: "dashboard", approveWord: "approve", options: Object.freeze(["approve", "changes"]), bindsCommit: true, covers: (name) => [{ path: `docs/products/${name}/launch.md`, required: true }] }),
});
export const GATES = Object.freeze(Object.keys(GATE_DEFS));
/** gateDef(gate): the gate's row, or null for anything that is not a gate (never an inherited property). */
export const gateDef = (gate) => (typeof gate === "string" && Object.hasOwn(GATE_DEFS, gate) ? GATE_DEFS[gate] : null);
/** STAGE_GATE: the gate of each STATUS.md stage that takes a Director approval. */
export const STAGE_GATE = Object.freeze(Object.fromEntries(GATES.map((g) => [GATE_DEFS[g].stage, g])));
/**
 * APPROVAL_ACTIONS: the `studio ask --action` a stage's approval question has, derived from GATE_DEFS (lib/product.js
 * re-exports it, the lifecycle model must match it). Stages not listed take no approval ref.
 */
export const APPROVAL_ACTIONS = Object.freeze(Object.fromEntries(GATES.map((g) => [GATE_DEFS[g].stage, Object.freeze([GATE_DEFS[g].action])])));
/** COVERAGE_MARK: the start of the line the harness writes under an approval question; no summary may contain it. */
export const COVERAGE_MARK = "Approve covers";
export const FINGERPRINT_TAG = "studio-approval/v1";
export const RECORD_TAG = "studio-approval-record/v1";
export const BINDING_VERSION = 2;
/** STATE_KIND: the covers kind of a file in the studio state folder (outside git). */
export const STATE_KIND = "state";
/** hasState(gate): whether the gate covers a state-folder file (its bindings must be version 2 with its digest). */
export const hasState = (gate) => Boolean(gateDef(gate)?.covers("x").some((c) => c.kind === STATE_KIND));
export const RECORD_VERSION = 1;
/** At most this many covered paths are stored on the question to show the Director (the count is exact). */
export const MAX_SHOWN_FILES = 20;
export const MAX_PATH = 300;
// Where an approval was given: the answer's source, with the remote Console told apart.
export const APPROVAL_VIA = Object.freeze(["telegram", "cli", "console", "console-remote"]);

const SHA_RE = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
const HEX64 = /^[0-9a-f]{64}$/;
const PRODUCT_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;
const REF_RE = /^Q-[1-9][0-9]{0,8}$/;
// A shown path: plain printable text, no controls, no direction or invisible characters, no leading "/".
const SHOWN_PATH_BAD = /[\u0000-\u001f\u007f-\u009f\u061c\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]/;

/** shortFingerprint(fp): the first 7 hex characters a person compares (preview, Console, screenshots index). */
export const shortFingerprint = (fp) => String(fp ?? "").slice(0, 7);

export const sha256 = (text) => createHash("sha256").update(text, "utf8").digest("hex");
const isoOk = (s) => typeof s === "string" && !Number.isNaN(Date.parse(s)) && new Date(Date.parse(s)).toISOString() === s;

/** shownPath(p): true for a repository path that is safe and short enough to show as text. */
export const shownPath = (p) => typeof p === "string" && p.length > 0 && p.length <= MAX_PATH && !p.startsWith("/") && !SHOWN_PATH_BAD.test(p) && !p.split("/").some((s) => s === "" || s === "." || s === "..");

/**
 * bindingProblem(b): null when b is a well-formed binding, else why not. Strict: exact keys and types.
 * covers: the gate's path list (files, and folders ending in "/"); files: up to MAX_SHOWN_FILES shown paths.
 */
const RUN_RE = /^[0-9a-f]{16}$/;
export function bindingProblem(b) {
  if (!b || typeof b !== "object" || Array.isArray(b)) return "not an object";
  if (b.v !== 1 && b.v !== BINDING_VERSION) return "unknown version";
  const keys = b.v === 1 ? ["v", "gate", "commit", "fingerprint", "count", "covers", "files"] : ["v", "gate", "commit", "fingerprint", "count", "covers", "files", "state", "run"];
  if (Object.keys(b).length !== keys.length || !keys.every((k) => Object.hasOwn(b, k))) return "unexpected fields";
  if (!gateDef(b.gate)) return "unknown gate";
  // A gate that covers a state record or has a provenance has version 2 bindings only; a gate with a provenance
  // records its run there, any other gate none.
  if (b.v === 1 && (hasState(b.gate) || gateDef(b.gate)?.provenance)) return "unknown version";
  if (b.v === BINDING_VERSION) {
    const want = hasState(b.gate);
    if (!Array.isArray(b.state) || b.state.length > 4 || (want ? !b.state.length : b.state.length)) return "bad state";
    if (!b.state.every((e) => e && typeof e === "object" && !Array.isArray(e) && Object.keys(e).length === 2 && typeof e.path === "string" && shownPath(e.path) && typeof e.sha256 === "string" && HEX64.test(e.sha256))) return "bad state";
    if (gateDef(b.gate).provenance ? !(b.run && typeof b.run === "object" && !Array.isArray(b.run) && Object.keys(b.run).length === 2 && typeof b.run.id === "string" && RUN_RE.test(b.run.id) && isoOk(b.run.finishedAt)) : b.run !== null) return "bad run";
  }
  if (typeof b.commit !== "string" || !SHA_RE.test(b.commit)) return "bad commit";
  if (typeof b.fingerprint !== "string" || !HEX64.test(b.fingerprint)) return "bad fingerprint";
  if (!Number.isSafeInteger(b.count) || b.count < 0) return "bad count";
  // Types first (a stored question is JSON of any shape): an array of at most max strings, each a shown path.
  const pathList = (v, max) => Array.isArray(v) && v.length <= max && v.every((p) => typeof p === "string" && shownPath(p.endsWith("/") ? p.slice(0, -1) : p));
  if (!pathList(b.covers, 8) || !b.covers.length) return "bad covers";
  if (!pathList(b.files, MAX_SHOWN_FILES) || b.files.some((p) => p.endsWith("/")) || b.files.length > b.count) return "bad files";
  return null;
}

/** viaOf(answer): where an accepted answer came from, as APPROVAL_VIA says. */
export function viaOf(a) {
  if (a && a.source === "console" && a.confirm && a.confirm.method === "console-remote") return "console-remote";
  return a && APPROVAL_VIA.includes(a.source) ? a.source : null;
}

export const recordPayload = (r) => JSON.stringify([RECORD_TAG, r.product, r.gate, r.ref, r.commit, r.fingerprint, r.approvedAt, r.via]);

/**
 * approvalRecordFor(q, a) -> record | null: the approval record for question q and its accepted answer a, or
 * null when q is not a gate approval question (no valid binding, not asked as the gate needs) or a is not
 * exactly the gate's approveWord. lib/director.js record() calls it only for the answer that becomes the accepted one.
 */
export function approvalRecordFor(q, a) {
  if (!q || !a || q.approval === undefined || bindingProblem(q.approval)) return null;
  const def = GATE_DEFS[q.approval.gate];
  if (a.answer !== def.approveWord) return null;
  if (!PRODUCT_RE.test(q.project ?? "") || !REF_RE.test(q.ref ?? "") || q.ref !== a.ref || q.action !== def.action) return null;
  const via = viaOf(a);
  if (!via || !isoOk(a.ts)) return null;
  const r = { v: RECORD_VERSION, product: q.project, gate: q.approval.gate, ref: q.ref, commit: q.approval.commit, fingerprint: q.approval.fingerprint, approvedAt: a.ts, via };
  return { ...r, digest: sha256(recordPayload(r)) };
}

const RECORD_KEYS = ["v", "product", "gate", "ref", "commit", "fingerprint", "approvedAt", "via", "digest"];

/** recordProblem(o): null for an intact approval record, else why it is ignored. */
export function recordProblem(o) {
  if (!o || typeof o !== "object" || Array.isArray(o)) return "not a JSON object";
  if (o.v !== RECORD_VERSION) return "unknown version";
  const keys = Object.keys(o);
  if (keys.length !== RECORD_KEYS.length || !RECORD_KEYS.every((k) => keys.includes(k))) return "missing or unexpected fields";
  if (typeof o.product !== "string" || !PRODUCT_RE.test(o.product)) return "bad product";
  if (!gateDef(o.gate)) return "unknown gate";
  if (typeof o.ref !== "string" || !REF_RE.test(o.ref)) return "bad ref";
  if (typeof o.commit !== "string" || !SHA_RE.test(o.commit)) return "bad commit";
  if (typeof o.fingerprint !== "string" || !HEX64.test(o.fingerprint)) return "bad fingerprint";
  if (!isoOk(o.approvedAt)) return "bad date";
  if (!APPROVAL_VIA.includes(o.via)) return "bad source";
  if (typeof o.digest !== "string" || o.digest !== sha256(recordPayload(o))) return "digest does not match (edited or damaged)";
  return null;
}
