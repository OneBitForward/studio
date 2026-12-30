// studio product approval: gate approvals tied to the exact files the Director approved.
//
//   request <name> <gate> "summary"   ask the gate's approval question, with the files' fingerprint on it
//   status <name> [gate] [--json]     approved and unchanged / changed since the approval / not approved yet
//
// Gates and what each covers (GATE_PATHS, the only place this map lives; paths as the planner skill prescribes):
//   spec          docs/products/<name>/spec.md and every file under products/<name>/prototype/
//   architecture  docs/products/<name>/architecture.md and every file under docs/products/<name>/adr/ (optional)
//   launch        docs/products/<name>/launch.md (the launch checklist) and the commit itself: any other commit
//                 is a different launch
//
// The fingerprint is computed by the harness, never the planner, from the committed content at the working copy's
// HEAD: sha256 of the canonical JSON [FINGERPRINT_TAG, name, gate, commit for launch else "", [[path, mode, blob id],
// ...]] (sorted by path; lib/confirmations.js canonicalJson). A blob id is git's hash of the exact committed
// bytes, so the policy for line endings is "exact bytes": a commit that only changes CRLF to LF is a change. A
// rename is a deleted and an added path; a mode change (executable bit, symbolic link) is a change; a file added
// to or removed from a covered folder is a change. Uncommitted changes to covered files refuse a request ("commit
// first") and make an approval read as changed.
//
// The approval record itself is written by lib/director.js record() when the Director's accepted answer is
// "approve" (lib/approval-record.js); this module only reads it, checks it against the question store and
// compares fingerprints. No command here writes an approval. Node built-ins only.
import { lstatSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { canonicalJson, sha256 } from "./confirmations.js";
import { DirectorError, ask, paths, state as questionState } from "./director.js";
import { APPROVAL_OPTIONS, BINDING_VERSION, FINGERPRINT_TAG, GATES, GATE_ACTION, GATE_STAGE, MAX_SHOWN_FILES, bindingProblem, recordProblem, shownPath } from "./approval-record.js";
import { Refusal, UsageError, git, homeAsTilde, locateCheckout, parseArgs, productRoot, validateName } from "./product.js";
import { shown } from "./product-check.js";

export { GATES, GATE_STAGE, GATE_ACTION };
export const MAX_ENTRIES = 20_000;
const MAX_RECORDS_BYTES = 8 * 1024 * 1024;
const SHA_RE = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
const refNum = (ref) => Number(String(ref).slice(2));
const short = (sha) => String(sha).slice(0, 7);

/** gatePaths(name, gate) -> [{ path, required }]: a path ending in "/" is a folder (every file below it). */
export function gatePaths(name, gate) {
  const d = `docs/products/${name}`;
  if (gate === "spec") return [{ path: `${d}/spec.md`, required: true }, { path: `products/${name}/prototype/`, required: true }];
  if (gate === "architecture") return [{ path: `${d}/architecture.md`, required: true }, { path: `${d}/adr/`, required: false }];
  if (gate === "launch") return [{ path: `${d}/launch.md`, required: true }];
  throw new UsageError(`unknown gate ${shown(gate, 30)}; the gates are ${GATES.join(", ")}`);
}

const covered = (key, specs) => specs.some((s) => (s.path.endsWith("/") ? key.startsWith(s.path) : key === s.path));

// decodePath BUF: the path as text, and whether it may be shown. A path that is not valid UTF-8 is keyed by its
// bytes in hex, so two different paths never share a key.
function decodePath(buf) {
  const text = buf.toString("utf8");
  if (!Buffer.from(text, "utf8").equals(buf)) return { key: `hex:${buf.toString("hex")}`, shown: false };
  return { key: text, shown: shownPath(text) };
}

/** headCommit(root): the full id of HEAD's commit; refuses when there is none. */
export function headCommit(root) {
  let sha = "";
  try {
    sha = git(root, ["rev-parse", "--verify", "--quiet", "HEAD^{commit}"]);
  } catch {
    sha = "";
  }
  if (!SHA_RE.test(sha)) throw new Refusal(`${root} has no commit yet; commit the product's files first`, "no-commit");
  return sha;
}

/** listEntries(root, commit, specs) -> [{ key, shown, mode, oid }]: the committed files the specs cover, sorted. */
export function listEntries(root, commit, specs) {
  let out;
  try {
    out = git(root, ["--literal-pathspecs", "ls-tree", "-r", "-z", "--full-tree", commit, "--", ...specs.map((s) => s.path)], { encoding: "buffer", maxBuffer: 64 * 1024 * 1024 });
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
    out = git(root, args, { encoding: "buffer", maxBuffer: 16 * 1024 * 1024 });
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

/** uncommitted(root, pathspecs|null): changed, staged, deleted or untracked paths (ignored files left out). */
export function uncommitted(root, pathspecs) {
  return gitPaths(root, ["--literal-pathspecs", "status", "--porcelain=v1", "-z", "--untracked-files=all", "--no-renames", ...(pathspecs ? ["--", ...pathspecs] : [])], { status: true });
}

/**
 * coverage(root, name, gate) -> { commit, specs, entries, missing, dirty, fingerprint }: what an approval of this
 * gate would cover at HEAD. dirty: uncommitted changes to covered paths (for launch, anywhere in the working copy).
 */
export function coverage(root, name, gate) {
  const specs = gatePaths(name, gate);
  const commit = headCommit(root);
  const entries = listEntries(root, commit, specs);
  const missing = specs.filter((s) => s.required && !entries.some((e) => covered(e.key, [s]))).map((s) => s.path);
  const dirty = uncommitted(root, gate === "launch" ? null : specs.map((s) => s.path));
  return { commit, specs, entries, missing, dirty, fingerprint: fingerprintOf(name, gate, commit, entries) };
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
  return null;
}

/** loadApprovals(stateDir) -> { questions, records, problems }: one read of the question store and the records. */
export function loadApprovals(stateDir, now = new Date()) {
  if (typeof stateDir !== "string" || !stateDir.startsWith("/")) throw new Refusal("the question store (STUDIO_STATE_DIR) is not set, so approvals cannot be read", "no-state");
  const { records, problems } = readRecords(stateDir);
  return { questions: questionState(stateDir, now), records, problems };
}

/** committedChanges(root, from, to, pathspecs|null) -> [path] | null (null: the approved commit is not here). */
export function committedChanges(root, from, to, pathspecs) {
  if (from === to) return [];
  try {
    git(root, ["cat-file", "-e", `${from}^{commit}`]);
  } catch {
    return null;
  }
  return gitPaths(root, ["--literal-pathspecs", "diff", "--name-only", "-z", "--no-renames", "--no-ext-diff", "--no-textconv", from, to, ...(pathspecs ? ["--", ...pathspecs] : [])]);
}

const capped = (list) => {
  const ok = list.filter(shownPath);
  return { shown: ok.slice(0, MAX_SHOWN_FILES), more: list.length - Math.min(ok.length, MAX_SHOWN_FILES) };
};

/**
 * gateStatus({ root, name, gate, loaded }) -> { gate, stage, state, ... }. state:
 *   "approved"      the newest approval of this gate stands on the question store and the files are unchanged;
 *   "changed"       there is such an approval, but the covered files (or, for launch, the commit) changed since:
 *                   the approval has lapsed;
 *   "not-approved"  no approval, or a later approval question of this gate was answered with something else.
 * Records that are damaged or do not match the question store are ignored and listed in problems.
 */
export function gateStatus({ root, name, gate, loaded }) {
  const specs = gatePaths(name, gate);
  const out = { gate, stage: GATE_STAGE[gate], state: "not-approved", problems: [] };
  const byRef = new Map(loaded.questions.map((q) => [q.ref, q]));
  let best = null;
  const standing = new Set();
  for (const r of loaded.records) {
    if (r.product !== name || r.gate !== gate) continue;
    const why = mismatch(r, byRef.get(r.ref));
    if (why) {
      out.problems.push(`the approval record for ${r.ref} ${why}; it is ignored`);
      continue;
    }
    standing.add(r.ref);
    if (!best || refNum(r.ref) > refNum(best.ref)) best = r;
  }
  const bound = loaded.questions.filter((q) => q.project === name && q.approval !== undefined && !bindingProblem(q.approval) && q.approval.gate === gate && q.status === "answered" && q.answer);
  for (const q of bound) if (q.answer.answer === "approve" && q.action === GATE_ACTION[gate] && !standing.has(q.ref)) out.problems.push(`${q.ref} was answered approve, but its approval record is missing or damaged; it does not count`);
  if (!best) return out;
  const later = bound.filter((q) => refNum(q.ref) > refNum(best.ref) && q.answer.answer !== "approve").sort((a, b) => refNum(b.ref) - refNum(a.ref))[0];
  if (later) return { ...out, note: `${later.ref}, asked after the approval in ${best.ref}, was answered "${shown(later.answer.answer, 40)}"` };
  Object.assign(out, { ref: best.ref, approvedAt: best.approvedAt, via: best.via, approvedCommit: best.commit });
  const cov = coverage(root, name, gate);
  out.currentCommit = cov.commit;
  if (cov.fingerprint === best.fingerprint && !cov.dirty.length) return { ...out, state: "approved" };
  const committed = cov.fingerprint === best.fingerprint ? [] : committedChanges(root, best.commit, cov.commit, gate === "launch" ? null : specs.map((s) => s.path));
  const c = capped(committed ?? []);
  const u = capped(cov.dirty);
  out.state = "changed";
  out.changed = c.shown;
  out.more = c.more;
  out.uncommitted = u.shown;
  out.uncommittedMore = u.more;
  if (committed === null) out.note = `the approved commit ${short(best.commit)} is not in this working copy, so the changed files cannot be listed`;
  else if (gate === "launch" && best.commit !== cov.commit && !committed.length) out.note = `a different commit (${short(cov.commit)}) than the approved one (${short(best.commit)})`;
  return out;
}

/**
 * approvalSummary(root, name, stateDir) -> { spec, architecture, launch } | null: each gate's state, ref, approval
 * date and the number of changed paths, for `studio product list --json` (Studio Console's product cards). null
 * when the approvals cannot be read; a gate that cannot be computed is left out.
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
      out[gate] = { state: s.state, ...(s.ref ? { ref: s.ref, approvedAt: s.approvedAt } : {}), ...(s.state === "changed" ? { changed: s.changed.length + s.more + s.uncommitted.length + s.uncommittedMore } : {}) };
    } catch {
      // left out: the card shows nothing for it
    }
  }
  return out;
}

/**
 * commitWarnings({ root, name, stateDir }) -> [text]: after `studio product commit`, one line per gate whose
 * approval this commit made lapse (it touched covered files; for launch, any commit). Never throws.
 */
export function commitWarnings({ root, name, stateDir, cli = "studio" }) {
  try {
    const loaded = loadApprovals(stateDir);
    const touched = gitPaths(root, ["diff-tree", "--root", "--no-commit-id", "--name-only", "-r", "-z", "--no-renames", "HEAD"]);
    const out = [];
    for (const gate of GATES) {
      const s = gateStatus({ root, name, gate, loaded });
      if (s.state !== "changed") continue;
      const hit = gate === "launch" ? touched : touched.filter((p) => covered(p, gatePaths(name, gate)));
      if (!hit.length) continue;
      out.push(`this commit changed what the Director approved for ${s.stage} in ${s.ref}${gate === "launch" ? "" : ` (${listText(hit.filter(shownPath), 3)})`}: that approval has lapsed. Before the next stage or build PR, ask again: ${cli} product approval request ${name} ${gate} "<summary>"`);
    }
    return out;
  } catch {
    return [];
  }
}

// ---------- the command ----------

const STATE_TEXT = { approved: "approved", changed: "CHANGED since the approval: it has lapsed", "not-approved": "not approved yet" };

function statusLines(s, name, cli) {
  const lines = [];
  const when = s.approvedAt ? s.approvedAt.slice(0, 10) : "";
  if (s.state === "approved") lines.push(`${s.gate.padEnd(13)}approved in ${s.ref} on ${when} (${s.via}); unchanged since ${short(s.approvedCommit)}${s.currentCommit !== s.approvedCommit ? `, now at ${short(s.currentCommit)}` : ""}`);
  else if (s.state === "changed") {
    lines.push(`${s.gate.padEnd(13)}${STATE_TEXT.changed} (approved in ${s.ref} on ${when} at ${short(s.approvedCommit)}, now at ${short(s.currentCommit)})`);
    for (const p of s.changed) lines.push(`  changed      ${p}`);
    if (s.more) lines.push(`  and ${s.more} more changed`);
    for (const p of s.uncommitted) lines.push(`  uncommitted  ${p}`);
    if (s.uncommittedMore) lines.push(`  and ${s.uncommittedMore} more uncommitted`);
    lines.push(`  ask again:   ${cli} product approval request ${name} ${s.gate} "<summary>"`);
  } else lines.push(`${s.gate.padEnd(13)}${STATE_TEXT["not-approved"]}`);
  if (s.note) lines.push(`  note         ${s.note}`);
  for (const p of s.problems) lines.push(`  problem      ${shown(p, 200)}`);
  return lines;
}

const USAGE = `usage: studio product approval request <name> <gate> "summary"
       studio product approval status <name> [gate] [--json]
The gates: ${GATES.join(", ")}.`;

/** approvalCommand(args, ctx, { cli }): studio product approval request | status. */
export async function approvalCommand(args, ctx, { cli = "studio" } = {}) {
  const [sub, ...rest] = args;
  if (sub === "request") {
    const o = parseArgs(rest, { repo: "value", checkout: "value" });
    if (o._.length !== 3 || validateName(o._[0])) throw new UsageError(USAGE);
    const [name, gate, summary] = o._;
    if (!GATES.includes(gate)) throw new UsageError(`unknown gate ${shown(gate, 30)}; the gates are ${GATES.join(", ")}`);
    const co = locateCheckout({ repos: ctx.env.STUDIO_REPOS, repo: o.repo, checkout: o.checkout, env: ctx.env });
    const root = productRoot(co, name, ctx.cwd);
    if (typeof ctx.env.STUDIO_STATE_DIR !== "string" || !ctx.env.STUDIO_STATE_DIR.startsWith("/")) throw new Refusal("the question store (STUDIO_STATE_DIR) is not set", "no-state");
    const r = requestApproval({ stateDir: ctx.env.STUDIO_STATE_DIR, root, name, gate, summary, now: ctx.now?.() ?? new Date(), cli });
    ctx.out(r.question.ref);
    const b = r.binding;
    ctx.err(`note: ${r.question.ref} asks for the ${GATE_STAGE[gate]} approval of ${name}: ${b.count} file${b.count === 1 ? "" : "s"} at commit ${short(b.commit)} (${b.covers.join(", ")}${gate === "launch" ? ", and the commit itself" : ""}); ${r.question.tier === "chat" ? "chat tier (Telegram, the Console or the terminal)" : "dashboard tier (the Console or the terminal only)"}`);
    if (r.upgraded) ctx.err(`note: ${r.question.ref} touches a high-stakes topic, so it can only be approved in the dashboard`);
    return 0;
  }
  if (sub === "status") {
    const o = parseArgs(rest, { repo: "value", checkout: "value", json: "flag" });
    if (o._.length < 1 || o._.length > 2 || validateName(o._[0])) throw new UsageError(USAGE);
    const [name, gate] = o._;
    if (gate !== undefined && !GATES.includes(gate)) throw new UsageError(`unknown gate ${shown(gate, 30)}; the gates are ${GATES.join(", ")}`);
    const gates = gate ? [gate] : [...GATES];
    let result;
    try {
      const co = locateCheckout({ repos: ctx.env.STUDIO_REPOS, repo: o.repo, checkout: o.checkout, env: ctx.env });
      const root = productRoot(co, name, ctx.cwd);
      const loaded = loadApprovals(ctx.env.STUDIO_STATE_DIR);
      result = { product: name, gates: gates.map((g) => gateStatus({ root, name, gate: g, loaded })), problems: loaded.problems };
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

