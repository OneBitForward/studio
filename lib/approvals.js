// studio product approval: gate approvals tied to the exact files the Director approved.
//
//   request <name> <gate> "summary"                  ask the gate's approval question, with the files' fingerprint
//   status <name> [gate] [--commit SHA] [--json]     approved / changed since the approval / not approved yet
//
// Gates and what a NEW request covers (gatePaths, the only place this map lives; paths as the planner skill
// prescribes). Each question stores the paths it covered (binding.covers), and every later check uses those, so a
// change to this map affects only new requests:
//   spec          docs/products/<name>/spec.md and every file under products/<name>/prototype/
//   architecture  docs/products/<name>/architecture.md and every file under docs/products/<name>/adr/ (optional)
//   launch        docs/products/<name>/launch.md (the launch checklist), bound to the commit it was asked at: the
//                 approval covers deploying exactly that commit (status --commit SHA checks the commit being
//                 deployed); later commits, such as recording the ref in STATUS.md, do not touch it
//
// The fingerprint is computed by the harness, never the planner, from committed content: sha256 of the canonical
// JSON [FINGERPRINT_TAG, name, gate, commit for launch else "", [[path, mode, blob id], ...]] (sorted by path;
// lib/confirmations.js canonicalJson). A blob id is git's hash of the exact committed bytes, so the policy for line
// endings is "exact bytes": a commit that only changes CRLF to LF is a change. A rename is a deleted and an added
// path; a mode change (executable bit, symbolic link) is a change; a file added to or removed from a covered folder
// is a change. Uncommitted changes to covered files refuse a request ("commit first") and make a spec or
// architecture approval read as changed. A working copy with a nested repository (".git" in any spelling) on the
// covered paths is refused: git run there would read another repository.
//
// The approval record itself is written by lib/director.js record() when the Director's accepted answer is
// "approve" (lib/approval-record.js); this module only reads it, checks it against the question store and compares
// fingerprints. No command here writes an approval. lib/product.js resolves the working copy (in an agent session
// never from the current folder or a path the session gives) and imports this module; this module does not import
// lib/product.js.
import { lstatSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { canonicalJson, sha256 } from "./confirmations.js";
import { DirectorError, ask, paths, state as questionState } from "./director.js";
import { APPROVAL_OPTIONS, BINDING_VERSION, FINGERPRINT_TAG, GATES, GATE_ACTION, GATE_STAGE, MAX_SHOWN_FILES, bindingProblem, recordProblem, shownPath } from "./approval-record.js";
import { Refusal, UsageError, git, homeAsTilde, nestedGit, parseArgs, safeConfig } from "./product-git.js";
import { NAME_RE, shown } from "./product-check.js";

export { GATES, GATE_STAGE, GATE_ACTION, nestedGit };
export const MAX_ENTRIES = 20_000;
const MAX_RECORDS_BYTES = 8 * 1024 * 1024;
const SHA_RE = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
const SHORT_SHA_RE = /^[0-9a-f]{7,64}$/;
const refNum = (ref) => Number(String(ref).slice(2));
const short = (sha) => String(sha).slice(0, 7);

/** gatePaths(name, gate) -> [{ path, required }]: what a new request covers; a path ending in "/" is a folder. */
export function gatePaths(name, gate) {
  const d = `docs/products/${name}`;
  if (gate === "spec") return [{ path: `${d}/spec.md`, required: true }, { path: `products/${name}/prototype/`, required: true }];
  if (gate === "architecture") return [{ path: `${d}/architecture.md`, required: true }, { path: `${d}/adr/`, required: false }];
  if (gate === "launch") return [{ path: `${d}/launch.md`, required: true }];
  throw new UsageError(`unknown gate ${shown(gate, 30)}; the gates are ${GATES.join(", ")}`);
}

/** specsOf(binding): the paths an approval question covered, as stored on it. */
export const specsOf = (binding) => binding.covers.map((path) => ({ path, required: false }));

const covered = (key, specs) => specs.some((s) => (s.path.endsWith("/") ? key.startsWith(s.path) : key === s.path));

// decodePath BUF: the path as text, and whether it may be shown. A path that is not valid UTF-8 is keyed by its
// bytes in hex, so two different paths never share a key.
function decodePath(buf) {
  const text = buf.toString("utf8");
  if (!Buffer.from(text, "utf8").equals(buf)) return { key: `hex:${buf.toString("hex")}`, shown: false };
  return { key: text, shown: shownPath(text) };
}

// run ROOT ARGS: git with the filter drivers of every config disabled (product-git.js safeConfig), as studio
// product commit runs it.
const run = (root, args, opts) => git(root, [...safeConfig(root), ...args], opts);

/** headCommit(root): the full id of HEAD's commit; refuses when there is none. */
export function headCommit(root) {
  let sha = "";
  try {
    sha = run(root, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]);
  } catch {
    sha = "";
  }
  if (!SHA_RE.test(sha)) throw new Refusal(`${root} has no commit yet; commit the product's files first`, "no-commit");
  return sha;
}

/** resolveCommit(root, sha): the full id of a commit named by its (abbreviated) id, or null when there is none. */
export function resolveCommit(root, sha) {
  if (!SHORT_SHA_RE.test(sha ?? "")) return null;
  try {
    const full = run(root, ["rev-parse", "--verify", "--quiet", `${sha}^{commit}`]);
    return SHA_RE.test(full) ? full : null;
  } catch {
    return null;
  }
}

/** listEntries(root, commit, specs) -> [{ key, shown, mode, oid }]: the committed files the specs cover, sorted. */
export function listEntries(root, commit, specs) {
  let out;
  try {
    out = run(root, ["--literal-pathspecs", "ls-tree", "-r", "-z", "--full-tree", commit, "--", ...specs.map((s) => s.path)], { encoding: "buffer", maxBuffer: 64 * 1024 * 1024 });
  } catch {
    throw new Refusal(`cannot list the files of commit ${short(commit)} in ${root}`, "git");
  }
  const entries = [];
  let pos = 0;
  while (pos < out.length) {
    let end = out.indexOf(0, pos);
    if (end < 0) end = out.length;
    const rec = out.subarray(pos, end);
    pos = end + 1;
    const tab = rec.indexOf(0x09);
    if (tab < 0) continue;
    const m = /^(\d{6}) (blob|commit) ([0-9a-f]{40,64})$/.exec(rec.subarray(0, tab).toString("latin1"));
    if (!m) continue;
    const p = decodePath(rec.subarray(tab + 1));
    if (!covered(p.key, specs)) continue;
    entries.push({ key: p.key, shown: p.shown, mode: m[1], oid: m[3] });
    if (entries.length > MAX_ENTRIES) throw new Refusal(`more than ${MAX_ENTRIES} files are covered; that is not something to approve in one question`, "too-many");
  }
  return entries.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
}

/** fingerprintOf(name, gate, commit, entries): the sha256 of the canonical payload (see the header). */
export function fingerprintOf(name, gate, commit, entries) {
  const list = entries.map((e) => [e.key, e.mode, e.oid]).sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  return sha256(canonicalJson([FINGERPRINT_TAG, name, gate, gate === "launch" ? commit : "", list]));
}

// gitPaths ARGS: the -z path list a git command prints (status entries lose their two-letter code).
function gitPaths(root, args, { status = false } = {}) {
  let out;
  try {
    out = run(root, args, { encoding: "buffer", maxBuffer: 16 * 1024 * 1024 });
  } catch {
    throw new Refusal(`cannot read the changes in ${root}`, "git");
  }
  const list = [];
  for (const part of out.toString("utf8").split("\0")) {
    if (!part) continue;
    list.push(status ? part.slice(3) : part);
  }
  return list;
}

/** uncommitted(root, pathspecs): changed, staged, deleted or untracked covered paths (ignored files left out). */
export function uncommitted(root, pathspecs) {
  return gitPaths(root, ["--literal-pathspecs", "status", "--porcelain=v1", "-z", "--untracked-files=all", "--no-renames", "--", ...pathspecs], { status: true });
}

/**
 * coverage(root, name, gate, { specs, commit, dirty }) -> { commit, specs, entries, missing, dirty, fingerprint }:
 * what the paths cover at commit (HEAD by default). specs: the gate map (a new request) or a question's covers.
 * dirty: uncommitted changes to those paths (left out with dirty: false).
 */
export function coverage(root, name, gate, { specs = gatePaths(name, gate), commit = null, dirty = true } = {}) {
  nestedGit(root, specs);
  const at = commit ?? headCommit(root);
  const entries = listEntries(root, at, specs);
  const missing = specs.filter((s) => s.required && !entries.some((e) => covered(e.key, [s]))).map((s) => s.path);
  const changes = dirty ? uncommitted(root, specs.map((s) => s.path)) : [];
  return { commit: at, specs, entries, missing, dirty: changes, fingerprint: fingerprintOf(name, gate, at, entries) };
}

/** bindingOf(gate, cov): what the question stores (lib/approval-record.js bindingProblem checks the shape). */
export function bindingOf(gate, cov) {
  return {
    v: BINDING_VERSION,
    gate,
    commit: cov.commit,
    fingerprint: cov.fingerprint,
    count: cov.entries.length,
    covers: cov.specs.map((s) => s.path),
    files: cov.entries.filter((e) => e.shown).slice(0, MAX_SHOWN_FILES).map((e) => e.key),
  };
}

const listText = (list, max = 5) => `${list.slice(0, max).map((p) => shown(p, 120)).join(", ")}${list.length > max ? ` and ${list.length - max} more` : ""}`;

/**
 * requestApproval({ stateDir, root, name, gate, summary, now, cli }) -> { question, upgraded, binding }. Refuses when
 * a covered file has uncommitted changes, or a required file is not committed. The question: --project name, the
 * gate's action (spec and architecture: question at chat tier; launch: deploy, dashboard tier), options approve and
 * changes, the binding.
 */
export function requestApproval({ stateDir, root, name, gate, summary, now = new Date(), cli = "studio" }) {
  const cov = coverage(root, name, gate);
  if (cov.dirty.length) {
    throw new Refusal(`commit first: ${cov.dirty.length === 1 ? "a covered file has" : `${cov.dirty.length} covered files have`} uncommitted changes (${listText(cov.dirty)}). An approval covers committed files only. Run: ${cli} product commit ${name} -m '<message>'`, "uncommitted");
  }
  if (cov.missing.length) throw new Refusal(`nothing to approve yet: ${listText(cov.missing)} is not committed at ${short(cov.commit)}`, "missing");
  const binding = bindingOf(gate, cov);
  try {
    const r = ask(stateDir, { project: name, action: GATE_ACTION[gate], tier: gate === "launch" ? undefined : "chat", summary, options: [...APPROVAL_OPTIONS], approval: binding }, now);
    return { ...r, binding };
  } catch (e) {
    if (e instanceof DirectorError) throw new Refusal(e.message, "ask");
    throw e;
  }
}

// ---------- reading approvals ----------

/** readRecords(stateDir) -> { records, problems }: the intact approval records; a damaged line is a problem. */
export function readRecords(stateDir) {
  const file = paths(stateDir).approvals;
  const st = lstatSync(file, { throwIfNoEntry: false });
  if (!st) return { records: [], problems: [] };
  if (st.isSymbolicLink() || !st.isFile()) return { records: [], problems: ["director/approvals.jsonl is not a regular file, so no approval is read"] };
  if (st.size > MAX_RECORDS_BYTES) return { records: [], problems: [`director/approvals.jsonl is larger than ${MAX_RECORDS_BYTES} bytes, so no approval is read`] };
  const records = [];
  const problems = [];
  readFileSync(file, "utf8").split("\n").forEach((line, i) => {
    if (!line) return;
    let o = null;
    try {
      o = JSON.parse(line);
    } catch {
      o = null;
    }
    const why = recordProblem(o);
    if (why) problems.push(`approval record on line ${i + 1} is ignored: ${why}`);
    else records.push(o);
  });
  return { records, problems };
}

// mismatch R Q: why record R does not stand on the question store's Q, or null when it does.
function mismatch(r, q) {
  if (!q) return "names a question that is not in the question store";
  if (q.project !== r.product) return "names a question of another project";
  if (q.approval === undefined || bindingProblem(q.approval)) return "names a question that is not a gate approval";
  if (q.approval.gate !== r.gate || q.approval.commit !== r.commit || q.approval.fingerprint !== r.fingerprint) return "does not match what its question covers";
  if (q.action !== GATE_ACTION[r.gate]) return "names a question asked with the wrong action";
  if (q.status !== "answered" || !q.answer || q.answer.answer !== "approve") return "has no accepted approve answer in the question store";
  if (q.answer.ts !== r.approvedAt) return "does not match the time of the accepted answer";
  // console-remote is the Console's answer from an allowlisted device: the store keeps its source as console.
  if (!(r.via === q.answer.source || (r.via === "console-remote" && q.answer.source === "console"))) return "does not match where the accepted answer came from";
  return null;
}

/** loadApprovals(stateDir) -> { questions, records, problems }: one read of the question store and the records. */
export function loadApprovals(stateDir, now = new Date()) {
  if (typeof stateDir !== "string" || !stateDir.startsWith("/")) throw new Refusal("the question store (STUDIO_STATE_DIR) is not set, so approvals cannot be read", "no-state");
  const { records, problems } = readRecords(stateDir);
  return { questions: questionState(stateDir, now), records, problems };
}

/** standing(name, gate, loaded) -> { byRef: Map(ref -> record), problems }: the records that stand on the store. */
export function standing(name, gate, loaded) {
  const byQ = new Map(loaded.questions.map((q) => [q.ref, q]));
  const byRef = new Map();
  const problems = [];
  for (const r of loaded.records) {
    if (r.product !== name || r.gate !== gate) continue;
    const why = mismatch(r, byQ.get(r.ref));
    if (why) problems.push(`the approval record for ${r.ref} ${why}; it is ignored`);
    else if (!byRef.has(r.ref)) byRef.set(r.ref, r);
  }
  return { byRef, problems };
}

/** committedChanges(root, from, to, pathspecs) -> [path] | null (null: the approved commit is not here). */
export function committedChanges(root, from, to, pathspecs) {
  if (from === to) return [];
  if (!resolveCommit(root, from)) return null;
  return gitPaths(root, ["--literal-pathspecs", "diff", "--name-only", "-z", "--no-renames", "--no-ext-diff", "--no-textconv", from, to, "--", ...pathspecs]);
}

const capped = (list) => {
  const ok = list.filter(shownPath);
  return { shown: ok.slice(0, MAX_SHOWN_FILES), more: list.length - Math.min(ok.length, MAX_SHOWN_FILES) };
};

/**
 * verdict({ root, name, gate, record, binding, deployCommit }) -> { state: "approved" | "changed", ... }: whether the
 * standing approval RECORD (of a question with BINDING) still covers what is there. The covered paths are the
 * question's own (binding.covers). Spec and architecture: the paths at HEAD and in the working tree must give the
 * approved fingerprint. Launch: the approved commit must be in this working copy and give the approved fingerprint;
 * with deployCommit (the commit about to be deployed) it must be exactly that commit. HEAD and the working tree do
 * not matter for launch.
 */
export function verdict({ root, name, gate, record, binding, deployCommit = null }) {
  const specs = specsOf(binding);
  const pathspecs = specs.map((s) => s.path);
  const changedOut = (committed, dirty, note, currentCommit) => {
    const c = capped(committed ?? []);
    const u = capped(dirty);
    return { state: "changed", currentCommit, changed: c.shown, more: c.more, uncommitted: u.shown, uncommittedMore: u.more, ...(note ? { note } : {}) };
  };
  if (gate === "launch") {
    if (!resolveCommit(root, record.commit)) return changedOut([], [], `the approved commit ${short(record.commit)} is not in this working copy`, null);
    const cov = coverage(root, name, gate, { specs, commit: record.commit, dirty: false });
    if (cov.fingerprint !== record.fingerprint) return changedOut([], [], `the files at the approved commit ${short(record.commit)} do not give the approved fingerprint`, record.commit);
    if (deployCommit === null) return { state: "approved", currentCommit: record.commit };
    const target = resolveCommit(root, deployCommit);
    if (!target) return changedOut([], [], `the commit to deploy (${shown(deployCommit, 64)}) is not in this working copy`, null);
    if (target !== record.commit) return changedOut(committedChanges(root, record.commit, target, pathspecs), [], `the commit to deploy (${short(target)}) is not the approved one (${short(record.commit)}): the approval covers deploying exactly ${short(record.commit)}`, target);
    return { state: "approved", currentCommit: target };
  }
  const cov = coverage(root, name, gate, { specs });
  if (cov.fingerprint === record.fingerprint && !cov.dirty.length) return { state: "approved", currentCommit: cov.commit };
  const committed = cov.fingerprint === record.fingerprint ? [] : committedChanges(root, record.commit, cov.commit, pathspecs);
  return changedOut(committed, cov.dirty, committed === null ? `the approved commit ${short(record.commit)} is not in this working copy, so the changed files cannot be listed` : "", cov.commit);
}

/**
 * openDrift({ root, name, gate, q }) -> boolean: for an OPEN approval question q, whether the covered files in the
 * working copy differ from what the question was asked about (so a preview of the working copy is not what an
 * approve covers). Launch compares the checklist only (its commit is bound anyway).
 */
export function openDrift({ root, name, gate, q }) {
  const specs = specsOf(q.approval);
  const cov = coverage(root, name, gate, { specs });
  const fp = gate === "launch" ? fingerprintOf(name, gate, q.approval.commit, cov.entries) : cov.fingerprint;
  return fp !== q.approval.fingerprint || cov.dirty.length > 0;
}

const DRIFT_TEXT = "the files changed after this question was asked; what you see in a preview may not be what you approve. Ask the planner to request approval again";

/**
 * refProblem({ root, name, gate, ref, loaded, cli }) -> null | { code, message }: the check behind a STATUS.md
 * approval ref once the question itself is an answered approve of this product with the stage's action
 * (lib/product.js approvalProblems). It must be the gate's fingerprinted approval: a binding for this gate, a
 * standing approval record, and the covered files unchanged ("approval-changed" when they changed).
 */
export function refProblem({ root, name, gate, ref, loaded, cli = "studio" }) {
  const again = `ask again with ${cli} product approval request ${name} ${gate}`;
  const q = loaded.questions.find((x) => x.ref === ref);
  if (!q || q.approval === undefined || bindingProblem(q.approval)) return { code: "approval-ref", message: `was asked without a fingerprint of what it approves (not with ${cli} product approval request); ${again}` };
  if (q.approval.gate !== gate) return { code: "approval-ref", message: `is the ${q.approval.gate} approval, not the ${gate} one` };
  const record = standing(name, gate, loaded).byRef.get(ref);
  if (!record) return { code: "approval-ref", message: `has no intact approval record (damaged, edited or missing); ${again}` };
  if (!root) return { code: "approval-ref", message: "cannot be verified: the product's working copy is not known here" };
  const v = verdict({ root, name, gate, record, binding: q.approval });
  if (v.state === "approved") return null;
  const what = [...v.changed, ...v.uncommitted];
  const n = what.length + v.more + v.uncommittedMore;
  return { code: "approval-changed", message: `changed since the approval${n ? ` (${listText(what, 3)}${v.more + v.uncommittedMore ? ` and ${v.more + v.uncommittedMore} more` : ""})` : ""}${v.note ? `: ${v.note}` : ""}, so it has lapsed; ${again}` };
}

/**
 * gateStatus({ root, name, gate, loaded, deployCommit }) -> { gate, stage, state, ... }. state:
 *   "approved"      the newest approval of this gate stands on the question store and still covers what is there
 *                   (verdict);
 *   "changed"       there is such an approval, but what it covers changed since: the approval has lapsed;
 *   "not-approved"  no approval, or a later approval question of this gate was answered with something else.
 * pending: the newest OPEN approval question of this gate, and whether the files drifted from it (openDrift).
 * Records that are damaged or do not match the question store are ignored and listed in problems.
 */
export function gateStatus({ root, name, gate, loaded, deployCommit = null }) {
  const out = { gate, stage: GATE_STAGE[gate], state: "not-approved", problems: [] };
  const { byRef, problems } = standing(name, gate, loaded);
  out.problems.push(...problems);
  const bound = loaded.questions.filter((q) => q.project === name && q.approval !== undefined && !bindingProblem(q.approval) && q.approval.gate === gate && q.action === GATE_ACTION[gate]);
  const answered = bound.filter((q) => q.status === "answered" && q.answer);
  for (const q of answered) if (q.answer.answer === "approve" && !byRef.has(q.ref)) out.problems.push(`${q.ref} was answered approve, but its approval record is missing or damaged; it does not count`);
  const open = bound.filter((q) => q.status === "open").sort((a, b) => refNum(b.ref) - refNum(a.ref))[0];
  if (open) {
    let drifted = false;
    try {
      drifted = openDrift({ root, name, gate, q: open });
    } catch {
      drifted = true;
    }
    out.pending = { ref: open.ref, drifted, ...(drifted ? { warning: `${open.ref} is open, and ${DRIFT_TEXT}` } : {}) };
  }
  const best = [...byRef.values()].sort((a, b) => refNum(b.ref) - refNum(a.ref))[0];
  if (!best) return out;
  const later = answered.filter((q) => refNum(q.ref) > refNum(best.ref) && q.answer.answer !== "approve").sort((a, b) => refNum(b.ref) - refNum(a.ref))[0];
  if (later) return { ...out, note: `${later.ref}, asked after the approval in ${best.ref}, was answered "${shown(later.answer.answer, 40)}"` };
  Object.assign(out, { ref: best.ref, approvedAt: best.approvedAt, via: best.via, approvedCommit: best.commit });
  const q = bound.find((x) => x.ref === best.ref);
  const v = verdict({ root, name, gate, record: best, binding: q.approval, deployCommit });
  return { ...out, ...v };
}

/**
 * approvalSummary(root, name, stateDir, loaded) -> { spec, architecture, launch } | null: each gate's state, ref,
 * approval date, the number of changed paths and an open question with its drift, for `studio product list --json`
 * (Studio Console's product cards and questions). null when the approvals cannot be read; a gate that cannot be
 * computed is left out.
 */
export function approvalSummary(root, name, stateDir, loaded = null) {
  let l = loaded;
  try {
    l ??= loadApprovals(stateDir);
  } catch {
    return null;
  }
  const out = {};
  for (const gate of GATES) {
    try {
      const s = gateStatus({ root, name, gate, loaded: l });
      out[gate] = {
        state: s.state,
        ...(s.ref ? { ref: s.ref, approvedAt: s.approvedAt } : {}),
        ...(s.state === "changed" ? { changed: s.changed.length + s.more + s.uncommitted.length + s.uncommittedMore } : {}),
        ...(s.pending ? { open: { ref: s.pending.ref, drifted: s.pending.drifted } } : {}),
      };
    } catch {
      // left out: the card shows nothing for it
    }
  }
  return out;
}

/**
 * commitWarnings({ root, name, stateDir }) -> [text]: after `studio product commit`, one line per gate whose
 * approval this commit made lapse (it touched covered files), and per open approval question whose files it
 * changed. Never throws.
 */
export function commitWarnings({ root, name, stateDir, cli = "studio" }) {
  try {
    const loaded = loadApprovals(stateDir);
    const touched = gitPaths(root, ["diff-tree", "--root", "--no-commit-id", "--name-only", "-r", "-z", "--no-renames", "HEAD"]);
    const out = [];
    for (const gate of GATES) {
      const s = gateStatus({ root, name, gate, loaded });
      const q = loaded.questions.find((x) => x.ref === (s.pending?.ref ?? s.ref));
      const hit = q ? touched.filter((p) => covered(p, specsOf(q.approval))) : [];
      if (!hit.length) continue;
      if (s.pending?.drifted) out.push(`this commit changed files of ${s.stage} while its approval question ${s.pending.ref} is open (${listText(hit.filter(shownPath), 3)}): an approve would not cover them. Ask again: ${cli} product approval request ${name} ${gate} "<summary>"`);
      else if (s.state === "changed") out.push(`this commit changed what the Director approved for ${s.stage} in ${s.ref} (${listText(hit.filter(shownPath), 3)}): that approval has lapsed. Before the next stage or build PR, ask again: ${cli} product approval request ${name} ${gate} "<summary>"`);
    }
    return out;
  } catch {
    return [];
  }
}

// ---------- the command ----------

function statusLines(s, name, cli) {
  const lines = [];
  const when = s.approvedAt ? s.approvedAt.slice(0, 10) : "";
  const at = (sha) => (sha ? short(sha) : "unknown");
  if (s.state === "approved") {
    lines.push(s.gate === "launch"
      ? `${s.gate.padEnd(13)}approved in ${s.ref} on ${when} (${s.via}) for deploying exactly commit ${at(s.approvedCommit)}`
      : `${s.gate.padEnd(13)}approved in ${s.ref} on ${when} (${s.via}); unchanged since ${at(s.approvedCommit)}${s.currentCommit !== s.approvedCommit ? `, now at ${at(s.currentCommit)}` : ""}`);
  } else if (s.state === "changed") {
    lines.push(`${s.gate.padEnd(13)}CHANGED since the approval: it has lapsed (approved in ${s.ref} on ${when} at ${at(s.approvedCommit)}${s.currentCommit ? `, now ${at(s.currentCommit)}` : ""})`);
    for (const p of s.changed) lines.push(`  changed      ${p}`);
    if (s.more) lines.push(`  and ${s.more} more changed`);
    for (const p of s.uncommitted) lines.push(`  uncommitted  ${p}`);
    if (s.uncommittedMore) lines.push(`  and ${s.uncommittedMore} more uncommitted`);
    lines.push(`  ask again:   ${cli} product approval request ${name} ${s.gate} "<summary>"`);
  } else lines.push(`${s.gate.padEnd(13)}not approved yet`);
  if (s.note) lines.push(`  note         ${s.note}`);
  if (s.pending) lines.push(s.pending.drifted ? `  WARNING      ${s.pending.warning}` : `  open         ${s.pending.ref} is waiting for the Director; do not change the files it covers until it is answered`);
  for (const p of s.problems) lines.push(`  problem      ${shown(p, 200)}`);
  return lines;
}

const USAGE = `usage: studio product approval request <name> <gate> "summary"
       studio product approval status <name> [gate] [--commit SHA] [--json]   (--commit: launch only, the commit being deployed)
The gates: ${GATES.join(", ")}.`;

const validName = (n) => typeof n === "string" && NAME_RE.test(n) && !n.includes("--");

/**
 * approvalCommand(args, ctx, { cli, resolveRoot }): studio product approval request | status. resolveRoot(name, o)
 * (lib/product.js) gives the working copy; it refuses --repo and --checkout in an agent session.
 */
export async function approvalCommand(args, ctx, { cli = "studio", resolveRoot }) {
  const [sub, ...rest] = args;
  const stateDir = ctx.env.STUDIO_STATE_DIR;
  if (sub === "request") {
    const o = parseArgs(rest, { repo: "value", checkout: "value" });
    if (o._.length !== 3 || !validName(o._[0])) throw new UsageError(USAGE);
    const [name, gate, summary] = o._;
    if (!GATES.includes(gate)) throw new UsageError(`unknown gate ${shown(gate, 30)}; the gates are ${GATES.join(", ")}`);
    const root = await resolveRoot(name, o);
    if (typeof stateDir !== "string" || !stateDir.startsWith("/")) throw new Refusal("the question store (STUDIO_STATE_DIR) is not set", "no-state");
    const r = requestApproval({ stateDir, root, name, gate, summary, now: ctx.now?.() ?? new Date(), cli });
    ctx.out(r.question.ref);
    const b = r.binding;
    ctx.err(`note: ${r.question.ref} asks for the ${GATE_STAGE[gate]} approval of ${name}: ${b.count} file${b.count === 1 ? "" : "s"} at commit ${short(b.commit)} (${b.covers.join(", ")})${gate === "launch" ? `, for deploying exactly commit ${short(b.commit)}` : ""}; ${r.question.tier === "chat" ? "chat tier (Telegram, the Console or the terminal)" : "dashboard tier (the Console or the terminal only)"}`);
    ctx.err(`note: do not change the files it covers while ${r.question.ref} is open: an approve covers exactly what was committed at ${short(b.commit)}, and the Director's preview shows the working copy`);
    if (r.upgraded) ctx.err(`note: ${r.question.ref} touches a high-stakes topic, so it can only be approved in the dashboard`);
    return 0;
  }
  if (sub === "status") {
    const o = parseArgs(rest, { repo: "value", checkout: "value", json: "flag", commit: "value" });
    if (o._.length < 1 || o._.length > 2 || !validName(o._[0])) throw new UsageError(USAGE);
    const [name, gate] = o._;
    if (gate !== undefined && !GATES.includes(gate)) throw new UsageError(`unknown gate ${shown(gate, 30)}; the gates are ${GATES.join(", ")}`);
    if (o.commit !== undefined && (gate !== "launch" || !SHORT_SHA_RE.test(o.commit))) throw new UsageError(`--commit takes the id of the commit being deployed, with the launch gate only\n${USAGE}`);
    const gates = gate ? [gate] : [...GATES];
    let result;
    try {
      const root = await resolveRoot(name, o);
      const loaded = loadApprovals(stateDir);
      result = { product: name, gates: gates.map((g) => gateStatus({ root, name, gate: g, loaded, deployCommit: g === "launch" ? o.commit ?? null : null })), problems: loaded.problems };
    } catch (e) {
      if (!(e instanceof Refusal) || !o.json) throw e;
      ctx.out(JSON.stringify({ ok: false, ...(e.code ? { code: e.code } : {}), message: shown(homeAsTilde(e.message, ctx.env.HOME ?? homedir()), 500) }));
      return 1;
    }
    const code = gate && result.gates[0].state !== "approved" ? 1 : 0;
    if (o.json) {
      ctx.out(JSON.stringify({ ok: true, ...result }));
      return code;
    }
    ctx.out(`approvals of ${name}`);
    for (const s of result.gates) for (const l of statusLines(s, name, cli)) ctx.out(l);
    for (const p of result.problems) ctx.out(`problem      ${shown(p, 200)}`);
    return code;
  }
  throw new UsageError(USAGE);
}
