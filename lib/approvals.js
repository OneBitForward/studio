// studio product approval: gate approvals tied to the exact files the Director approved.
//
//   request <name> <gate> "summary"                     ask the gate's approval question, with the files' fingerprint
//   status <name> [gate] [--commit FULL-SHA] [--json]   approved / changed since the approval / not approved
//
// The gates, what a NEW request covers, the action, tier, options and approve word: lib/approval-record.js GATE_DEFS
// (the one table). Each question stores the paths it covered (binding.covers), and every later check uses those, so
// a change to the table affects only new requests. A gate with bindsCommit (launch) is approved for the commit it
// was asked at as a whole: status --commit <full id> checks the commit being deployed; later commits, such as
// recording the ref in STATUS.md, do not touch it.
//
// Whether a gate stands is decided in ONE place, gateStatus: the newest of the gate's approval questions that is
// open or answered (a withdrawn one is no decision) decides. The gate stands only when that question was answered
// with the approve word, its approval record stands on the question store, and what it covers is unchanged. So a
// later question answered "changes" withdraws an earlier approval, and a later question still open puts the earlier
// approval under review: it does not count until that question is answered. refProblem (the STATUS.md ref check of
// studio product status, check and list) asks gateStatus and accepts only the ref it names.
//
// A gate may also cover a file in the studio state folder, outside git (GATE_DEFS covers kind "state"): it is read
// without following links (every folder on the way must be a real folder, the file is opened with O_NOFOLLOW and
// read up to STATE_MAX bytes), hashed by its bytes, and stored on the question as { path, sha256 }. gateStatus
// hashes it again, and a missing or different file makes the approval read as changed.
//
// A gate with a provenance (GATE_DEFS provenance) also binds where its state files came from. The provider for
// that provenance is registered by the caller (registerProvenance; lib/product.js registers the ones it knows),
// so this module holds no knowledge of them: provider.bind checks a new request and returns what the binding
// records (binding.run), and provider.lapse says whether a standing approval no longer holds. A gate whose
// provider is not registered is refused at request and reads as changed.
//
// A gate with a stopWord (Validation: no-go) can also be "stopped": the newest answered question of the gate was
// answered with it, and either it is the newest open-or-answered question too, or a newer one is still open (asking
// again does not lift a stop). Only the Director's answer to a newer question lifts it: the approve word approves,
// any other answer (Validation: change direction) decides as usual and never approves.
//
// The fingerprint is computed by the harness, never the Product Lead, from committed content: sha256 of the canonical
// JSON [FINGERPRINT_TAG, name, gate, commit for launch else "", [[path, mode, blob id], ...]] plus, for a gate
// that covers state files, a last element [["state", path, sha256], ...] (sorted by path;
// lib/confirmations.js canonicalJson). A blob id is git's hash of the exact committed bytes, so the policy for line
// endings is "exact bytes": a commit that only changes CRLF to LF is a change. A rename is a deleted and an added
// path; a mode change (executable bit, symbolic link) is a change; a file added to or removed from a covered folder
// is a change. A working copy with a nested repository (".git" in any spelling) on the covered paths is refused: git
// run there would read another repository.
//
// What is served is what is fingerprinted. studio product preview serves only regular files it reads from disk
// under the prototype folder (lib/product-check.js walk; never through a symbolic link), and the Director reviews the
// files on disk. So the check does not ask git which files changed (git status leaves out ignored files, and
// skip-worktree, assume-unchanged and sparse checkout hide edits or files): diskDiff walks every covered path on
// disk itself, without following links, hashes each entry as git would (blob id of the exact bytes, mode from the
// executable bit, a link as its target), and compares that set with the committed one. Any difference (an ignored or
// untracked file, an edit git was told to ignore, a file missing on disk, a case-only rename, a mode change) refuses
// a request ("commit first"), counts as drift for an open question, and makes a spec or architecture approval read
// as changed. Symbolic links, submodules (gitlinks) and other special entries on a covered path are refused at
// request: the preview never serves them, so nothing about them is approved. So the files the preview can serve are
// a subset of the files the fingerprint covers, with the same bytes (test/approvals.test.js "served is
// fingerprinted").
//
// The approval record itself is written by lib/director.js record() when the Director's accepted answer is the
// gate's approve word (lib/approval-record.js); this module only reads it, checks it against the question store and compares
// fingerprints. No command here writes an approval. lib/product.js resolves the working copy once per command (in
// an agent session never from the current folder or a path the session gives) and imports this module; this module
// does not import lib/product.js.
//
// Cost: within one entry point (withGitCache) git's filter-disabling config (safeConfig) is read once per working
// copy, and gateStatus results are kept on the loaded approvals per (root, gate, commit), so a product list or a
// Console refresh runs each check once.
import { createHash } from "node:crypto";
import { lstatSync, readdirSync, readFileSync, readlinkSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { canonicalJson, sha256 } from "./confirmations.js";
import { DirectorError, ask, paths, state as questionState } from "./director.js";
import { BINDING_VERSION, FINGERPRINT_TAG, GATES, GATE_DEFS, MAX_SHOWN_FILES, STATE_KIND, bindingProblem, gateDef, recordProblem, shortFingerprint, shownPath } from "./approval-record.js";
export { shortFingerprint };
import { Refusal, UsageError, git, homeAsTilde, nestedGit, parseArgs, safeConfig } from "./product-git.js";
import { LIMITS, NAME_RE, readOpen, shown } from "./product-check.js";

export { GATES, GATE_DEFS, nestedGit };
export const MAX_ENTRIES = 20_000;
// MAX_DEPTH: how deep covered folders may nest on disk (the prototype check allows LIMITS.depth).
export const MAX_DEPTH = 32;
// STATE_MAX: the most a covered state-folder file is read. At least lib/research-doc.js DOC_MAX, so the largest
// validation document a run may store can still be approved (test/research-doc.test.js checks the two).
export const STATE_MAX = 8 * 1024 * 1024;
const MAX_RECORDS_BYTES = 8 * 1024 * 1024;
const SHA_RE = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/;
const refNum = (ref) => Number(String(ref).slice(2));
const short = (sha) => String(sha).slice(0, 7);

/** defOf(gate): the gate's GATE_DEFS row; a UsageError for anything else. */
function defOf(gate) {
  const def = gateDef(gate);
  if (!def) throw new UsageError(`unknown gate ${shown(gate, 30)}; the gates are ${GATES.join(", ")}`);
  return def;
}

/** gatePaths(name, gate) -> [{ path, required }]: the git paths a new request covers (GATE_DEFS covers). */
export const gatePaths = (name, gate) => defOf(gate).covers(name).filter((c) => c.kind !== STATE_KIND);
/** statePaths(name, gate) -> [path]: the state-folder files a new request covers. */
export const statePaths = (name, gate) => defOf(gate).covers(name).filter((c) => c.kind === STATE_KIND).map((c) => c.path);
/** statePathsOf(binding) -> [path]: the state-folder files a question covered, as stored on it. */
export const statePathsOf = (binding) => (binding.v === 1 ? [] : binding.state.map((e) => e.path));

/**
 * stateDigest(stateDir, rel) -> sha256 hex | null: the digest of a file in the state folder, or null when it is
 * missing, not a regular file, reached through a link or a non-folder, or larger than STATE_MAX. Never follows a
 * link (product-check readOpen opens with O_NOFOLLOW and checks the open descriptor).
 */
export function stateDigest(stateDir, rel, { lstat = lstatSync } = {}) {
  if (typeof stateDir !== "string" || !stateDir.startsWith("/") || !shownPath(rel)) return null;
  const dir = rel.includes("/") ? rel.slice(0, rel.lastIndexOf("/")) : "";
  if (parentState(stateDir, dir, lstat) !== "ok") return null;
  const r = readOpen(join(stateDir, rel), STATE_MAX);
  if (!r || !r.buf) return null;
  return createHash("sha256").update(r.buf).digest("hex");
}

/** specsOf(binding): the paths an approval question covered, as stored on it. */
export const specsOf = (binding) => binding.covers.map((path) => ({ path, required: false }));

// covered BUF SPECS: whether the path, as git's raw bytes, is one of the specs or below a spec folder. Matched on the
// bytes, so a committed name that is not valid UTF-8 is covered like any other.
function covered(buf, specs) {
  return specs.some((s) => {
    const b = Buffer.from(s.path, "utf8");
    return s.path.endsWith("/") ? buf.length > b.length && buf.subarray(0, b.length).equals(b) : buf.equals(b);
  });
}

// decodePath BUF: { key, shown, buf }: the path as text (the key the fingerprint uses), and whether it may be
// shown. A path that is not valid UTF-8 is keyed by its bytes in hex ("hex:..."), so it still counts, two different
// paths never share a key, and it is never shown as text.
function decodePath(buf) {
  const text = buf.toString("utf8");
  if (!Buffer.from(text, "utf8").equals(buf)) return { key: `hex:${buf.toString("hex")}`, shown: false, buf };
  return { key: text, shown: shownPath(text), buf };
}

// configCache: while an entry point runs (withGitCache), safeConfig per working copy, read once.
let configCache = null;

/** withGitCache(fn): runs fn with safeConfig read at most once per working copy; nests. */
export function withGitCache(fn) {
  if (configCache) return fn();
  configCache = new Map();
  try {
    return fn();
  } finally {
    configCache = null;
  }
}

function configFor(root) {
  if (!configCache) return safeConfig(root);
  if (!configCache.has(root)) configCache.set(root, safeConfig(root));
  return configCache.get(root);
}

// run ROOT ARGS: git with the filter drivers of every config disabled (product-git.js safeConfig), as studio
// product commit runs it.
const run = (root, args, opts) => git(root, [...configFor(root), ...args], opts);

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

/**
 * resolveCommit(root, sha): sha when it is the FULL id of a commit in this working copy, else null. Only a full id
 * is taken: git resolves a branch or tag named like a short id before the commit, so a short id could name another
 * commit.
 */
export function resolveCommit(root, sha) {
  if (!SHA_RE.test(sha ?? "")) return null;
  try {
    const full = run(root, ["rev-parse", "--verify", "--quiet", `${sha}^{commit}`]);
    return full === sha ? full : null;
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
    const p = decodePath(Buffer.from(rec.subarray(tab + 1)));
    if (!covered(p.buf, specs)) continue;
    entries.push({ key: p.key, shown: p.shown, buf: p.buf, mode: m[1], oid: m[3] });
    if (entries.length > MAX_ENTRIES) throw new Refusal(`more than ${MAX_ENTRIES} files are covered; that is not something to approve in one question`, "too-many");
  }
  return entries.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
}

/**
 * fingerprintOf(name, gate, commit, entries, state): the sha256 of the canonical payload (see the header). state:
 * [{ path, sha256 }] of the covered state-folder files (a missing one has sha256 null); none: the version 1 payload.
 */
export function fingerprintOf(name, gate, commit, entries, state = []) {
  const byPath = (a, b) => (a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0);
  const list = entries.map((e) => [e.key, e.mode, e.oid]).sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  const extra = state.length ? [state.map((e) => ["state", e.path, e.sha256 ?? ""]).sort(byPath)] : [];
  return sha256(canonicalJson([FINGERPRINT_TAG, name, gate, GATE_DEFS[gate].bindsCommit ? commit : "", list, ...extra]));
}

// gitEntries ARGS: the -z path list a git command prints, read as bytes and decoded per path (decodePath; status
// entries lose their two-letter code).
function gitEntries(root, args, { status = false } = {}) {
  let out;
  try {
    out = run(root, args, { encoding: "buffer", maxBuffer: 16 * 1024 * 1024 });
  } catch {
    throw new Refusal(`cannot read the changes in ${root}`, "git");
  }
  const list = [];
  let pos = 0;
  while (pos < out.length) {
    let end = out.indexOf(0, pos);
    if (end < 0) end = out.length;
    const part = Buffer.from(out.subarray(pos, end));
    pos = end + 1;
    if (!part.length) continue;
    list.push(decodePath(status ? part.subarray(3) : part));
  }
  return list;
}

// gitPaths ARGS: the keys of gitEntries (a name that is not valid UTF-8 as "hex:...", never shown).
const gitPaths = (root, args, opts) => gitEntries(root, args, opts).map((e) => e.key);

// blobId BUF ALGO: git's object id of a blob with these exact bytes.
const blobId = (buf, algo) => createHash(algo).update(`blob ${buf.length}\0`).update(buf).digest("hex");

/**
 * diskEntries(root, specs, algo, { max, lstat }) -> { entries: Map(key -> { mode, oid }), special: [key],
 * tooLarge: [key] }: every entry on disk under the covered paths, read without following links (names as raw bytes,
 * decodePath keys). Regular files are opened once (product-check readOpen: O_NOFOLLOW|O_NONBLOCK, fstat on the open
 * descriptor) and hashed (mode 100755 when executable, else 100644); a link is hashed as its target (120000). special:
 * links, anything that is not a file, link or folder (also a file swapped for one between the listing and the
 * open), and a covered path whose parent folder is a link or not a folder. tooLarge: a file over the preview's limit
 * for one file (LIMITS.binaryBytes), or past the total limit (LIMITS.totalBytes); it is not read. Folders count
 * toward max (MAX_ENTRIES) and nesting deeper than MAX_DEPTH is refused. lstat: tests inject it.
 */
export function diskEntries(root, specs, algo, { max = MAX_ENTRIES, lstat = lstatSync } = {}) {
  const entries = new Map();
  const special = [];
  const tooLarge = [];
  let count = 0;
  let total = 0;
  const rootBuf = Buffer.from(root);
  const abs = (rel) => Buffer.concat([rootBuf, Buffer.from("/"), rel]);
  const mark = (list, key, mode) => {
    list.push(key);
    entries.set(key, { mode, oid: "" });
  };
  const add = (rel, depth) => {
    const st = lstat(abs(rel), { throwIfNoEntry: false });
    if (!st) return;
    if (++count > max) throw new Refusal(`more than ${max} files and folders are covered; that is not something to approve in one question`, "too-many");
    const p = decodePath(rel);
    if (st.isDirectory()) {
      if (depth >= MAX_DEPTH) throw new Refusal(`folders under ${shown(p.shown, 120)} nest deeper than ${MAX_DEPTH} levels`, "too-deep");
      for (const n of readdirSync(abs(rel), { encoding: "buffer" })) add(Buffer.concat([rel, Buffer.from("/"), n]), depth + 1);
      return;
    }
    if (st.isSymbolicLink()) {
      special.push(p.key);
      entries.set(p.key, { mode: "120000", oid: blobId(readlinkSync(abs(rel), { encoding: "buffer" }), algo) });
      return;
    }
    if (!st.isFile()) return mark(special, p.key, "special");
    const r = readOpen(abs(rel), Math.min(LIMITS.binaryBytes, LIMITS.totalBytes - total));
    if (!r) return mark(special, p.key, "special");
    if (!r.buf) return mark(tooLarge, p.key, "too-large");
    total += r.buf.length;
    entries.set(p.key, { mode: r.st.mode & 0o100 ? "100755" : "100644", oid: blobId(r.buf, algo) });
  };
  for (const s of specs) {
    const path = s.path.replace(/\/$/, "");
    const parent = parentState(root, path.includes("/") ? path.slice(0, path.lastIndexOf("/")) : "", lstat);
    // A linked parent is special (nothing is read through it); a missing one simply has nothing on disk.
    if (parent === "linked") mark(special, decodePath(Buffer.from(path)).key, "special");
    else if (parent === "ok") add(Buffer.from(path), 0);
  }
  return { entries, special, tooLarge };
}

// parentState(root, rel, lstat) -> "ok" | "missing" | "linked": every folder on the way to rel is a real folder,
// one is missing, or one is a symbolic link or not a folder.
function parentState(root, rel, lstat) {
  let p = root;
  for (const seg of rel.split("/").filter(Boolean)) {
    p = join(p, seg);
    const st = lstat(p, { throwIfNoEntry: false });
    if (!st) return "missing";
    if (st.isSymbolicLink() || !st.isDirectory()) return "linked";
  }
  return "ok";
}

/**
 * diskDiff(root, specs, commit, committed, opts) -> { dirty: [key], special: [key], tooLarge: [key] }: the covered paths whose entry on disk
 * is not exactly the committed one (added, missing, other bytes or mode), whatever git's ignore rules, index flags or
 * sparse checkout say; special: links, submodules and other entries the preview never serves.
 */
export function diskDiff(root, specs, commit, committed, opts = {}) {
  const disk = diskEntries(root, specs, commit.length === 64 ? "sha256" : "sha1", opts);
  const want = new Map(committed.map((e) => [e.key, e]));
  const dirty = new Set();
  for (const [k, d] of disk.entries) {
    const c = want.get(k);
    if (!c || c.mode !== d.mode || c.oid !== d.oid) dirty.add(k);
  }
  for (const k of want.keys()) if (!disk.entries.has(k)) dirty.add(k);
  const special = new Set(disk.special);
  for (const e of committed) if (e.mode === "160000" || e.mode === "120000") special.add(e.key);
  const sort = (set) => [...set].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return { dirty: sort(dirty), special: sort(special), tooLarge: sort(new Set(disk.tooLarge)) };
}

/**
 * coverage(root, name, gate, { specs, commit, dirty }) -> { commit, specs, entries, missing, dirty, special,
 * fingerprint }: what the paths cover at commit (HEAD by default). specs: the gate map (a new request) or a
 * question's covers. dirty and special: diskDiff of the working tree against HEAD (left out with dirty: false, and
 * only for HEAD, the commit the working tree is checked out at).
 */
export function coverage(root, name, gate, { specs = gatePaths(name, gate), commit = null, dirty = true, state = [], stateDir = null } = {}) {
  nestedGit(root, specs);
  const head = commit === null;
  const at = commit ?? headCommit(root);
  const entries = listEntries(root, at, specs);
  const missing = specs.filter((s) => s.required && !entries.some((e) => covered(e.buf, [s]))).map((s) => s.path);
  const disk = dirty && head ? diskDiff(root, specs, at, entries) : { dirty: [], special: [], tooLarge: [] };
  // The state-folder files, hashed now (state: their paths; a missing one counts as missing and has no digest).
  const stateNow = state.map((path) => ({ path, sha256: stateDigest(stateDir, path) }));
  missing.push(...stateNow.filter((e) => e.sha256 === null).map((e) => e.path));
  return { commit: at, specs, entries, missing, dirty: disk.dirty, special: disk.special, tooLarge: disk.tooLarge, state: stateNow, fingerprint: fingerprintOf(name, gate, at, entries, stateNow) };
}

/** bindingOf(gate, cov, run): what the question stores (lib/approval-record.js bindingProblem checks the shape). */
export function bindingOf(gate, cov, run = null) {
  return {
    v: BINDING_VERSION,
    gate,
    commit: cov.commit,
    fingerprint: cov.fingerprint,
    count: cov.entries.length,
    covers: cov.specs.map((s) => s.path),
    files: cov.entries.filter((e) => e.shown).slice(0, MAX_SHOWN_FILES).map((e) => e.key),
    state: cov.state.map((e) => ({ path: e.path, sha256: e.sha256 })),
    run,
  };
}

// ---------- provenance providers ----------

const PROVENANCE = new Map();

/**
 * registerProvenance(kind, provider): the provider of a GATE_DEFS provenance. provider:
 *   bind({ stateDir, name, cov, now, cli, committed(path) }) -> { ok: true, run } | { ok: false, code, message }:
 *     whether a new request may bind what cov covers (cov.state: the state files and their digests; committed(path):
 *     the bytes of a covered git path at cov.commit, or null); run: { id, finishedAt }, stored on the binding.
 *   lapse({ stateDir, name, binding }) -> null | note: why a standing approval of that binding no longer holds.
 *   hint(name, cli) -> text: optional, what to do when a covered state file is missing.
 */
export function registerProvenance(kind, provider) {
  if (typeof kind !== "string" || !provider || typeof provider.bind !== "function" || typeof provider.lapse !== "function") throw new TypeError("a provenance provider has bind and lapse");
  PROVENANCE.set(kind, provider);
}
// liftWords DEF: the answers that lift a stop when the Director gives them to a newer question ("go" or "change
// direction"): every option but the stop word.
const liftWords = (def) => def.options.filter((o) => o !== def.stopWord).map((o) => `"${o}"`).join(" or ");
const providerOf = (def) => (def.provenance ? PROVENANCE.get(def.provenance) ?? null : null);

// provenanceLapse DEF STATEDIR NAME BINDING -> null | note: why the gate's provenance provider says an approval of
// BINDING no longer holds; a gate whose provider is not registered never holds.
function provenanceLapse(def, stateDir, name, binding) {
  if (!def.provenance) return null;
  const provider = providerOf(def);
  if (!provider) return `nothing here checks the ${def.provenance} provenance this approval needs`;
  const note = provider.lapse({ stateDir, name, binding });
  return note ? String(note) : null;
}

// committedBytes ROOT COMMIT PATH: the exact bytes of PATH at COMMIT (git's filters off), or null.
function committedBytes(root, commit, path) {
  try {
    return run(root, ["--literal-pathspecs", "cat-file", "blob", `${commit}:${path}`], { encoding: "buffer", maxBuffer: 16 * 1024 * 1024 });
  } catch {
    return null;
  }
}

// showable KEY: a path key that may be shown as text (a name that is not valid UTF-8 is keyed "hex:..." and only
// counted; every covered key starts with a covered path, so no real covered path starts with "hex:").
const showable = (k) => !k.startsWith("hex:") && shownPath(k);
const listText = (list, max = 5) => {
  const ok = list.filter(showable);
  const more = list.length - Math.min(ok.length, max);
  return `${ok.slice(0, max).map((p) => shown(p, 120)).join(", ")}${more > 0 ? `${ok.length ? " and " : ""}${more} more` : ""}`;
};

/**
 * requestApproval({ stateDir, root, name, gate, summary, now, cli }) -> { question, upgraded, binding }. Refuses when
 * a covered file has uncommitted changes, or a required file is not committed. The question: --project name, the
 * gate's action, tier and options (GATE_DEFS), the binding.
 */
export function requestApproval(a) {
  return withGitCache(() => requestOnce(a));
}

function requestOnce({ stateDir, root, name, gate, summary, now = new Date(), cli = "studio" }) {
  const def = defOf(gate);
  const state = statePaths(name, gate);
  const cov = coverage(root, name, gate, { state, stateDir });
  if (cov.tooLarge.length) throw new Refusal(`${listText(cov.tooLarge)} ${cov.tooLarge.length === 1 ? "is" : "are"} larger than the preview serves (${LIMITS.binaryBytes / (1024 * 1024)} MB for one file, ${LIMITS.totalBytes / (1024 * 1024)} MB in total); make ${cov.tooLarge.length === 1 ? "it" : "them"} smaller, commit, and ask again`, "too-large");
  if (cov.special.length) throw new Refusal(`${listText(cov.special)} ${cov.special.length === 1 ? "is a symbolic link, submodule or other special entry" : "are symbolic links, submodules or other special entries"} on a covered path; the preview never serves those, so replace them with regular files (or remove them), commit, and ask again`, "special");
  if (cov.dirty.length) {
    throw new Refusal(`commit first: ${cov.dirty.length === 1 ? "a covered file has" : `${cov.dirty.length} covered files have`} uncommitted changes (${listText(cov.dirty)}): on disk they are not as committed (edited, untracked, ignored by git, hidden by skip-worktree or assume-unchanged, missing, or renamed). An approval covers committed files only, and the preview shows the files on disk. Commit or remove them: ${cli} product commit ${name} -m '<message>'`, "uncommitted");
  }
  const provider = providerOf(def);
  if (def.provenance && !provider) throw new Refusal(`the ${gate} gate cannot be asked here: nothing checks its ${def.provenance} provenance`, "no-provenance");
  const noState = cov.state.filter((e) => e.sha256 === null).map((e) => e.path);
  if (noState.length) throw new Refusal(`nothing to approve yet: ${listText(noState)} is not in the studio state folder (or is not a plain file there)${provider?.hint ? `; ${provider.hint(name, cli)}` : ""}`, "missing");
  if (cov.missing.length) throw new Refusal(`nothing to approve yet: ${listText(cov.missing)} is not committed at ${short(cov.commit)}`, "missing");
  let bound = null;
  if (provider) {
    const r = provider.bind({ stateDir, name, cov, now, cli, committed: (path) => committedBytes(root, cov.commit, path) });
    if (!r?.ok) throw new Refusal(String(r?.message ?? "its provenance cannot be checked"), r?.code ?? "provenance");
    bound = r.run;
  }
  const binding = bindingOf(gate, cov, bound);
  try {
    const r = ask(stateDir, { project: name, action: def.action, tier: def.tier === "chat" ? "chat" : undefined, summary, options: [...def.options], approval: binding }, now);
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
  const def = GATE_DEFS[r.gate];
  if (q.action !== def.action) return "names a question asked with the wrong action";
  if (q.status !== "answered" || !q.answer || q.answer.answer !== def.approveWord) return `has no accepted ${def.approveWord} answer in the question store`;
  if (q.answer.ts !== r.approvedAt) return "does not match the time of the accepted answer";
  // console-remote is the Console's answer from an allowlisted device: the store keeps its source as console.
  if (!(r.via === q.answer.source || (r.via === "console-remote" && q.answer.source === "console"))) return "does not match where the accepted answer came from";
  return null;
}

/** loadApprovals(stateDir) -> { questions, records, problems }: one read of the question store and the records. */
export function loadApprovals(stateDir, now = new Date()) {
  if (typeof stateDir !== "string" || !stateDir.startsWith("/")) throw new Refusal("the question store (STUDIO_STATE_DIR) is not set, so approvals cannot be read", "no-state");
  const { records, problems } = readRecords(stateDir);
  // Only objects: every reader below takes a question's fields, and a stored line can be any JSON.
  const loaded = { questions: questionState(stateDir, now).filter((q) => q && typeof q === "object" && !Array.isArray(q)), records, problems };
  // gateStatus results of this load, per (root, name, gate, commit to deploy); not part of the data.
  Object.defineProperty(loaded, "statusCache", { value: new Map() });
  // The state folder, for gates that cover a file in it (not part of the data either).
  Object.defineProperty(loaded, "stateDir", { value: stateDir });
  return loaded;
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
  const ok = list.filter(showable);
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
export function verdict({ root, name, gate, record, binding, deployCommit = null, stateDir = null }) {
  const specs = specsOf(binding);
  const state = statePathsOf(binding);
  const pathspecs = specs.map((s) => s.path);
  const changedOut = (committed, dirty, note, currentCommit) => {
    const c = capped(committed ?? []);
    const u = capped(dirty);
    return { state: "changed", currentCommit, changed: c.shown, more: c.more, uncommitted: u.shown, uncommittedMore: u.more, ...(note ? { note } : {}) };
  };
  if (GATE_DEFS[gate].bindsCommit) {
    if (!resolveCommit(root, record.commit)) return changedOut([], [], `the approved commit ${short(record.commit)} is not in this working copy`, null);
    const cov = coverage(root, name, gate, { specs, commit: record.commit, dirty: false });
    if (cov.fingerprint !== record.fingerprint) return changedOut([], [], `the files at the approved commit ${short(record.commit)} do not give the approved fingerprint`, record.commit);
    if (deployCommit === null) return { state: "approved", currentCommit: record.commit };
    const target = resolveCommit(root, deployCommit);
    if (!target) return changedOut([], [], `the commit to deploy (${shown(deployCommit, 64)}) is not in this working copy`, null);
    if (target !== record.commit) return changedOut(committedChanges(root, record.commit, target, pathspecs), [], `the commit to deploy (${target}) is not the approved one: the approval covers deploying exactly ${record.commit}`, target);
    return { state: "approved", currentCommit: target };
  }
  const cov = coverage(root, name, gate, { specs, state, stateDir });
  const lapsed = provenanceLapse(GATE_DEFS[gate], stateDir, name, binding);
  if (cov.fingerprint === record.fingerprint && !cov.dirty.length && !lapsed) return { state: "approved", currentCommit: cov.commit };
  // A covered state-folder file that is gone or has other bytes is listed as changed too.
  const stateChanged = cov.state.filter((e) => !binding.state.some((b) => b.path === e.path && b.sha256 === e.sha256)).map((e) => e.path);
  const committed = cov.fingerprint === record.fingerprint ? [] : committedChanges(root, record.commit, cov.commit, pathspecs);
  const notes = [committed === null ? `the approved commit ${short(record.commit)} is not in this working copy, so the changed files cannot be listed` : "", stateChanged.length ? `${listText(stateChanged)} in the studio state folder ${stateChanged.length === 1 ? "is" : "are"} missing or not the approved one` : "", lapsed ?? ""].filter(Boolean);
  return changedOut([...(committed ?? []), ...stateChanged], cov.dirty, notes.join("; "), cov.commit);
}

/**
 * openDrift({ root, name, gate, q }) -> null | "files" | "commits": for an OPEN approval question q, whether the
 * working copy moved on from what the question was asked about. "files": the covered files in the working copy
 * differ (so a preview of the working copy is not what an approve covers). "commits", for a gate bound to a
 * commit (launch): HEAD is no longer the bound commit, so approving covers that commit, not the latest one.
 */
export function openDrift({ root, name, gate, q, stateDir = null }) {
  const specs = specsOf(q.approval);
  const cov = coverage(root, name, gate, { specs, state: statePathsOf(q.approval), stateDir });
  const bound = GATE_DEFS[gate].bindsCommit;
  const fp = bound ? fingerprintOf(name, gate, q.approval.commit, cov.entries, cov.state) : cov.fingerprint;
  if (fp !== q.approval.fingerprint || cov.dirty.length > 0 || provenanceLapse(GATE_DEFS[gate], stateDir, name, q.approval)) return "files";
  if (bound && cov.commit !== q.approval.commit) return "commits";
  return null;
}

const DRIFT_TEXT = "the files changed after this question was asked; what you see in a preview may not be what you approve. Ask the Product Lead to request approval again";

/**
 * gateStatus({ root, name, gate, loaded, deployCommit }) -> { gate, stage, state, decidedBy, ... }: whether the gate
 * stands, the ONE place that decides it (see the header). state:
 *   "approved"      the deciding question (decidedBy, the newest open or answered approval question of the gate)
 *                   was answered with the approve word, its record stands, and what it covers is unchanged
 *                   (verdict; for a gate with bindsCommit, with deployCommit the commit must be the approved one);
 *   "changed"       as approved, but what it covers changed since: the approval has lapsed;
 *   "not-approved"  no approval question, or the deciding one is open (an earlier approval is under review),
 *                   answered with something else, or its approval record is missing or damaged.
 * ref, approvedAt, via, approvedCommit: the deciding approval, when it was answered with the approve word and its
 * record stands. pending: every open approval question of the gate, newest first, with whether it drifted (why:
 * "files" or "commits", openDrift) and the warning
 * from it (openDrift). Records that are damaged or do not match the question store are listed in problems.
 * Kept on loaded per (root, name, gate, deployCommit).
 */
export function gateStatus({ root, name, gate, loaded, deployCommit = null }) {
  const key = JSON.stringify([root, name, gate, deployCommit]);
  const cache = loaded.statusCache;
  if (cache?.has(key)) return cache.get(key);
  const s = withGitCache(() => decide({ root, name, gate, loaded, deployCommit }));
  cache?.set(key, s);
  return s;
}

function decide({ root, name, gate, loaded, deployCommit }) {
  const def = defOf(gate);
  const out = { gate, stage: def.stage, state: "not-approved", decidedBy: null, pending: [], problems: [] };
  const { byRef, problems } = standing(name, gate, loaded);
  out.problems.push(...problems);
  const bound = loaded.questions
    .filter((q) => q.project === name && q.approval !== undefined && !bindingProblem(q.approval) && q.approval.gate === gate && q.action === def.action)
    .sort((a, b) => refNum(b.ref) - refNum(a.ref));
  for (const q of bound) if (q.status === "answered" && q.answer?.answer === def.approveWord && !byRef.has(q.ref)) out.problems.push(`${q.ref} was answered ${def.approveWord}, but its approval record is missing or damaged; it does not count`);
  for (const q of bound.filter((x) => x.status === "open")) {
    let why = null;
    try {
      why = openDrift({ root, name, gate, q, stateDir: loaded.stateDir ?? null });
    } catch {
      why = "files";
    }
    const warning = why === "commits" ? `${q.ref} is open, and commits were added after this question was asked; approving covers commit ${q.approval.commit}, not the latest` : why ? `${q.ref} is open, and ${DRIFT_TEXT}` : null;
    out.pending.push({ ref: q.ref, drifted: Boolean(why), ...(why ? { why, warning } : {}) });
  }
  const latest = bound.find((q) => q.status === "open" || (q.status === "answered" && q.answer));
  if (!latest) return out;
  // A stop (stopWord) holds on the newest answered question, and a newer question that is still open does not lift
  // it: only a newer answer does (the approve word approves; any other answer decides as usual, never approving).
  const answered = bound.find((q) => q.status === "answered" && q.answer);
  if (def.stopWord && answered?.answer.answer === def.stopWord) {
    const open = latest !== answered ? latest : null;
    return { ...out, state: "stopped", decidedBy: answered.ref, ref: answered.ref, stoppedAt: answered.answer.ts, note: `${answered.ref} was answered "${def.stopWord}": the product is stopped at ${def.stage}${open ? `; ${open.ref} asks again and is still open, and the product stays stopped until the Director answers it ${liftWords(def)}` : ""}` };
  }
  out.decidedBy = latest.ref;
  const earlier = bound.find((q) => refNum(q.ref) < refNum(latest.ref) && byRef.has(q.ref));
  if (latest.status === "open") return { ...out, note: `${latest.ref} asks for this approval again and is still open${earlier ? `, so the earlier approval in ${earlier.ref} is under review and does not count until it is answered` : ""}` };
  if (latest.answer.answer !== def.approveWord) return { ...out, note: `${latest.ref} was answered "${shown(latest.answer.answer, 40)}"${earlier ? `, after the approval in ${earlier.ref}, so that approval no longer counts` : ""}` };
  const record = byRef.get(latest.ref);
  if (!record) return out;
  Object.assign(out, { ref: record.ref, approvedAt: record.approvedAt, via: record.via, approvedCommit: record.commit });
  return { ...out, ...verdict({ root, name, gate, record, binding: latest.approval, deployCommit, stateDir: loaded.stateDir ?? null }) };
}

/**
 * previewMatch({ root, name, snapshot, stateDir }) -> { against: "question" | "head", ref?, commit, match, differ,
 * fingerprint, why? }: whether the bytes a preview serves (snapshot: Map(prototype-relative path -> Buffer), the
 * preview's own copy) are exactly what the newest open spec approval question binds, or, with none open, what HEAD
 * holds. The served set is the snapshot for the prototype folder and the covered files on disk for the rest
 * (spec.md, read as diskEntries does); its fingerprint is computed like the question's (fingerprintOf), so match
 * means the same fingerprint. differ: how many covered paths differ (null when the bound commit is not in this
 * working copy). fingerprint: the target's fingerprint, which the Console shows (shortFingerprint) on the question.
 */
export function previewMatch({ root, name, snapshot, stateDir }) {
  return withGitCache(() => {
    const gate = "spec";
    let q = null;
    try {
      const loaded = loadApprovals(stateDir);
      q = loaded.questions
        .filter((x) => x.project === name && x.status === "open" && x.approval !== undefined && !bindingProblem(x.approval) && x.approval.gate === gate && x.action === defOf(gate).action)
        .sort((a, b) => refNum(b.ref) - refNum(a.ref))[0] ?? null;
    } catch {
      q = null;
    }
    const specs = q ? specsOf(q.approval) : gatePaths(name, gate);
    const commit = q ? q.approval.commit : headCommit(root);
    const base = q ? { against: "question", ref: q.ref, commit } : { against: "head", commit };
    let committed;
    try {
      committed = listEntries(root, commit, specs);
    } catch (e) {
      return { ...base, match: false, differ: null, fingerprint: q?.approval.fingerprint ?? null, why: e instanceof Refusal ? e.message : "the bound commit cannot be read" };
    }
    const want = q ? q.approval.fingerprint : fingerprintOf(name, gate, commit, committed);
    const algo = commit.length === 64 ? "sha256" : "sha1";
    const disk = diskEntries(root, specs, algo).entries;
    const prefix = `products/${name}/prototype/`;
    const served = new Map([...disk].filter(([k]) => !k.startsWith(prefix)));
    for (const [rel, buf] of snapshot) {
      const key = prefix + rel;
      served.set(key, { mode: disk.get(key)?.mode === "100755" ? "100755" : "100644", oid: blobId(buf, algo) });
    }
    const entries = [...served].map(([key, e]) => ({ key, ...e }));
    const have = fingerprintOf(name, gate, commit, entries);
    const byKey = new Map(committed.map((e) => [e.key, e]));
    let differ = 0;
    for (const [k, e] of served) if (byKey.get(k)?.mode !== e.mode || byKey.get(k)?.oid !== e.oid) differ += 1;
    for (const k of byKey.keys()) if (!served.has(k)) differ += 1;
    return { ...base, match: have === want && differ === 0, differ, fingerprint: want };
  });
}

/**
 * previewLine(m) -> { warn, text }: the one line studio product preview prints about previewMatch's result.
 */
export function previewLine(m) {
  const fp = shortFingerprint(m.fingerprint);
  if (m.against === "question") {
    if (m.match) return { warn: false, text: `This preview shows exactly what ${m.ref} asks you to approve (fingerprint ${fp})` };
    return { warn: true, text: `WARNING: This preview does NOT match what ${m.ref} covers (fingerprint ${fp}): ${m.differ === null ? `its files cannot be compared (${shown(m.why ?? "", 200)})` : `${m.differ} file${m.differ === 1 ? " differs" : "s differ"}`}. Do not approve from this preview; ask the Product Lead to request approval again` };
  }
  if (m.match) return { warn: false, text: `No spec approval question is open. This preview shows exactly the spec and prototype committed at ${short(m.commit)} (fingerprint ${fp})` };
  return { warn: true, text: `WARNING: This preview does NOT match the last commit ${short(m.commit)}: ${m.differ === null ? "its files cannot be compared" : `${m.differ} file${m.differ === 1 ? " differs" : "s differ"}`} (uncommitted changes)` };
}

/**
 * refProblem({ root, name, gate, ref, loaded, cli }) -> null | { code, message }: the check behind a STATUS.md
 * approval ref once the question itself is an answered approve of this product with the stage's action
 * (lib/product.js approvalProblems). It must be the gate's fingerprinted approval and the one gateStatus says the
 * gate stands on ("approval-changed" when its files changed since).
 */
export function refProblem({ root, name, gate, ref, loaded, cli = "studio", stopped = false }) {
  const again = `ask again with ${cli} product approval request ${name} ${gate}`;
  const q = loaded.questions.find((x) => x.ref === ref);
  if (!q || q.approval === undefined || bindingProblem(q.approval)) return { code: "approval-ref", message: `was asked without a fingerprint of what it approves (not with ${cli} product approval request); ${again}` };
  if (q.approval.gate !== gate) return { code: "approval-ref", message: `is the ${q.approval.gate} approval, not the ${gate} one` };
  // A stopped stage (STATUS.md state stopped) names the stop, which needs no approval record: it must be the
  // question gateStatus says stops the gate.
  if (stopped) {
    if (!root) return { code: "approval-ref", message: "cannot be verified: the product's working copy is not known here" };
    const s = gateStatus({ root, name, gate, loaded });
    if (s.state === "stopped" && s.ref === ref) return null;
    return { code: "approval-ref", message: `no longer stops the product: ${s.state === "stopped" ? `the newer question ${s.ref} is the stop` : s.decidedBy ? `the newer question ${s.decidedBy} decides the gate (${s.state})` : "it is not the gate's decision"}` };
  }
  if (!standing(name, gate, loaded).byRef.has(ref)) return { code: "approval-ref", message: `has no intact approval record (damaged, edited or missing); ${again}` };
  if (!root) return { code: "approval-ref", message: "cannot be verified: the product's working copy is not known here" };
  const s = gateStatus({ root, name, gate, loaded });
  if (s.decidedBy !== ref) {
    // An open newer request: the earlier approval is under review (its own code, so the preview still opens and the
    // Director can see what the newer question asks).
    const open = s.pending.some((p) => p.ref === s.decidedBy);
    return { code: open ? "approval-under-review" : "approval-ref", message: `no longer counts: ${s.note ?? `the newer approval question ${s.decidedBy} decides the gate`}` };
  }
  if (s.state === "approved") return null;
  const what = [...s.changed, ...s.uncommitted];
  const more = s.more + s.uncommittedMore;
  return { code: "approval-changed", message: `changed since the approval${what.length + more ? ` (${listText(what, 3)}${more ? ` and ${more} more` : ""})` : ""}${s.note ? `: ${s.note}` : ""}, so it has lapsed; ${again}` };
}

/**
 * approvalSummary(root, name, stateDir, loaded) -> { spec, architecture, launch } | null: each gate's state, ref,
 * approval date, the number of changed paths and its open questions with their drift, for `studio product list
 * --json` (Studio Console's product cards and questions). null when the approvals cannot be read; a gate that cannot
 * be computed is left out.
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
        ...(s.state === "stopped" ? { ref: s.ref, stoppedAt: s.stoppedAt } : s.ref ? { ref: s.ref, approvedAt: s.approvedAt } : {}),
        ...(s.state === "changed" ? { changed: s.changed.length + s.more + s.uncommitted.length + s.uncommittedMore } : {}),
        ...(s.pending.length ? { open: s.pending.map((p) => ({ ref: p.ref, drifted: p.drifted, ...(p.why ? { why: p.why } : {}) })) } : {}),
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
    return withGitCache(() => {
      const loaded = loadApprovals(stateDir);
      const touched = gitEntries(root, ["diff-tree", "--root", "--no-commit-id", "--name-only", "-r", "-z", "--no-renames", "HEAD"]);
      const hits = (ref) => {
        const q = loaded.questions.find((x) => x.ref === ref);
        return q && q.approval !== undefined && !bindingProblem(q.approval) ? touched.filter((p) => covered(p.buf, specsOf(q.approval))).map((p) => p.key) : [];
      };
      const out = [];
      for (const gate of GATES) {
        const s = gateStatus({ root, name, gate, loaded });
        for (const p of s.pending) {
          const hit = p.drifted ? hits(p.ref) : [];
          if (hit.length) out.push(`this commit changed files of ${s.stage} while its approval question ${p.ref} is open (${listText(hit, 3)}): an approve would not cover them. Ask again: ${cli} product approval request ${name} ${gate} "<summary>"`);
        }
        const hit = s.state === "changed" ? hits(s.ref) : [];
        if (hit.length) out.push(`this commit changed what the Director approved for ${s.stage} in ${s.ref} (${listText(hit, 3)}): that approval has lapsed. Before the next stage or build PR, ask again: ${cli} product approval request ${name} ${gate} "<summary>"`);
      }
      return out;
    });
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
    lines.push(GATE_DEFS[s.gate].bindsCommit
      ? `${s.gate.padEnd(13)}approved in ${s.ref} on ${when} (${s.via}) for deploying exactly commit ${s.approvedCommit}`
      : `${s.gate.padEnd(13)}approved in ${s.ref} on ${when} (${s.via}); unchanged since ${at(s.approvedCommit)}${s.currentCommit !== s.approvedCommit ? `, now at ${at(s.currentCommit)}` : ""}`);
  } else if (s.state === "changed") {
    lines.push(`${s.gate.padEnd(13)}CHANGED since the approval: it has lapsed (approved in ${s.ref} on ${when} at ${at(s.approvedCommit)}${s.currentCommit ? `, now ${at(s.currentCommit)}` : ""})`);
    for (const p of s.changed) lines.push(`  changed      ${p}`);
    if (s.more) lines.push(`  and ${s.more} more changed`);
    for (const p of s.uncommitted) lines.push(`  uncommitted  ${p}`);
    if (s.uncommittedMore) lines.push(`  and ${s.uncommittedMore} more uncommitted`);
    lines.push(`  ask again:   ${cli} product approval request ${name} ${s.gate} "<summary>"`);
  } else if (s.state === "stopped") {
    lines.push(`${s.gate.padEnd(13)}STOPPED by the Director in ${s.ref} on ${String(s.stoppedAt ?? "").slice(0, 10)}: nothing after ${s.stage} starts until the Director answers a newer ${s.gate} request ${liftWords(GATE_DEFS[s.gate])} (an open question does not lift it)`);
  } else lines.push(`${s.gate.padEnd(13)}not approved yet`);
  if (s.note) lines.push(`  note         ${s.note}`);
  for (const p of s.pending) lines.push(p.drifted ? `  WARNING      ${p.warning}` : `  open         ${p.ref} is waiting for the Director; do not change the files it covers until it is answered`);
  for (const p of s.problems) lines.push(`  problem      ${shown(p, 200)}`);
  return lines;
}

const USAGE = `usage: studio product approval request <name> <gate> "summary"
       studio product approval status <name> [gate] [--commit FULL-SHA] [--json]   (--commit: a gate bound to a commit
         (launch) only: the full 40 or 64 character id of the commit being deployed)
The gates: ${GATES.join(", ")}.`;

const validName = (n) => typeof n === "string" && NAME_RE.test(n) && !n.includes("--");

/**
 * approvalCommand(args, ctx, { cli, resolveRoot, showPath }): studio product approval request | status.
 * resolveRoot(name, o) (lib/product.js) gives the working copy; it refuses --repo and --checkout in an agent session.
 * status names the working copy it used (showPath: the home folder as ~), in its first line and as root in --json.
 */
export async function approvalCommand(args, ctx, { cli = "studio", resolveRoot, showPath = (p) => p }) {
  const [sub, ...rest] = args;
  const stateDir = ctx.env.STUDIO_STATE_DIR;
  if (sub === "request") {
    const o = parseArgs(rest, { repo: "value", checkout: "value" });
    if (o._.length !== 3 || !validName(o._[0])) throw new UsageError(USAGE);
    const [name, gate, summary] = o._;
    const def = defOf(gate);
    const root = await resolveRoot(name, o);
    if (typeof stateDir !== "string" || !stateDir.startsWith("/")) throw new Refusal("the question store (STUDIO_STATE_DIR) is not set", "no-state");
    const r = requestApproval({ stateDir, root, name, gate, summary, now: ctx.now?.() ?? new Date(), cli });
    ctx.out(r.question.ref);
    const b = r.binding;
    const st = b.state.length ? ` and ${b.state.map((e) => `${e.path} in the state folder (digest ${shortFingerprint(e.sha256)})`).join(", ")}${b.run ? `, from the run of ${b.run.finishedAt.slice(0, 16).replace("T", " ")} UTC` : ""}` : "";
    ctx.err(`note: ${r.question.ref} asks for the ${def.stage} approval of ${name}: ${b.count} file${b.count === 1 ? "" : "s"} at commit ${short(b.commit)} (${b.covers.join(", ")})${st}${def.bindsCommit ? `, for deploying exactly commit ${b.commit}` : ""}; ${r.question.tier === "chat" ? "chat tier (Telegram, the Console or the terminal)" : "dashboard tier (the Console or the terminal only)"}`);
    ctx.err(`note: do not change the files it covers while ${r.question.ref} is open: an approve covers exactly what was committed at ${short(b.commit)}, and the Director's preview shows the working copy`);
    if (r.upgraded) ctx.err(`note: ${r.question.ref} touches a high-stakes topic, so it can only be approved in the dashboard`);
    return 0;
  }
  if (sub === "status") {
    const o = parseArgs(rest, { repo: "value", checkout: "value", json: "flag", commit: "value" });
    if (o._.length < 1 || o._.length > 2 || !validName(o._[0])) throw new UsageError(USAGE);
    const [name, gate] = o._;
    if (gate !== undefined) defOf(gate);
    if (o.commit !== undefined && (gate === undefined || !GATE_DEFS[gate].bindsCommit || !SHA_RE.test(o.commit))) throw new UsageError(`--commit takes the full 40 or 64 character id of the commit being deployed (never a short id, branch or tag), with a gate bound to a commit (launch) only\n${USAGE}`);
    const gates = gate ? [gate] : [...GATES];
    let result;
    try {
      const root = await resolveRoot(name, o);
      const loaded = loadApprovals(stateDir);
      result = { product: name, root: showPath(root), gates: gates.map((g) => gateStatus({ root, name, gate: g, loaded, deployCommit: GATE_DEFS[g].bindsCommit ? o.commit ?? null : null })), problems: loaded.problems };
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
    ctx.out(`approvals of ${name} at ${result.root}`);
    for (const s of result.gates) for (const l of statusLines(s, name, cli)) ctx.out(l);
    for (const p of result.problems) ctx.out(`problem      ${shown(p, 200)}`);
    return code;
  }
  throw new UsageError(USAGE);
}
