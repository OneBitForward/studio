// studio repo fix: checks that fix themselves. For a short, fixed list of repository checks the harness
// computes the file edits that make the check pass, opens (or updates) one pull request per check on the
// branch `studio-fix/<check-id>`, and later merges it when every required check is green and no review
// thread is open. It also merges Dependabot pull requests that only move the studio reusable-workflow pin.
//
// Rules this module keeps:
//   * Only the check ids in FIXABLE, each a pure function from the default-branch snapshot to edits of its
//     own paths (.npmrc, or workflow files directly in .github/workflows). Nothing that loosens a rule;
//     anything unclear is left to a person.
//   * Commits are made through the GitHub git data API with the machine's gh account: no clone, nothing
//     touches a local checkout. A branch is only ever moved forward (never force-pushed); the only branch
//     deleted is a merged `studio-fix/*` of our own.
//   * A merge happens only after the pull request is re-validated from the API: our own fix branch, made by
//     this gh account, whose diff still equals what the fixer produces for the current base; or a Dependabot
//     pin bump (author id and type checked, only pin lines changed, to a newer commit on studio main). Then
//     every required check must be green on the head commit and no review thread unresolved, and the merge
//     names that head commit (GitHub refuses if it moved). Branch rules still apply; nothing is bypassed.
//   * A red check or an open thread sends one notice per pull request head; a failure again on a new head
//     asks the Director (studio ask --action question).
import { execFile, spawn } from "node:child_process";
import { mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { checkNpmrc, updateNotifierState, MIN_AGE_DAYS } from "./product-deps.js";
import { clean } from "./text.js";

const ROOT = join(dirname(fileURLToPath(import.meta.url)), "..");
export const FIXABLE = Object.freeze(["deps-npmrc", "workflows-pinned", "workflows-current", "workflows-present"]);
export const BRANCH_PREFIX = "studio-fix/";
// GitHub's Dependabot app user. The numeric id is what another account cannot imitate.
export const DEPENDABOT = Object.freeze({ login: "dependabot[bot]", id: 49699333, type: "Bot" });
export const LIMITS = Object.freeze({ files: 20, workflowFiles: 40, fileBytes: 1_000_000, headsRemembered: 10 });
export const NPMRC_LINES = Object.freeze(["ignore-scripts=true", `min-release-age=${MIN_AGE_DAYS}`, "update-notifier=false"]);

const SHA = /^[0-9a-f]{40}$/;
const REPO = /^[A-Za-z0-9-]{1,39}\/[A-Za-z0-9_.-]{1,100}$/;
const WORKFLOW_NAME = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,99}\.ya?ml$/;
const WORKFLOW_FILE = /^\.github\/workflows\/[A-Za-z0-9_][A-Za-z0-9_.-]{0,99}\.ya?ml$/;
const enc = encodeURIComponent;
const sameRepo = (a, b) => typeof a === "string" && typeof b === "string" && a.toLowerCase() === b.toLowerCase();
const escapeRe = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// ---------- pure fixers ----------

// pinLine(harness, ref): the whole line, `uses: <harness>/.github/workflows/reusable-*.yml@<ref>`, with
// indentation, an optional list dash and an optional comment of printable ASCII. Nothing else on it.
export function pinLine(harness, ref = "[0-9a-f]{40}") {
  return new RegExp(`^( *(?:- +)?uses:[ \\t]+)${escapeRe(harness)}/\\.github/workflows/(reusable-[a-z0-9-]{1,60}\\.yml)@(${ref})((?:[ \\t]+#[\\x20-\\x7e]*)?)$`);
}
// A tag or branch name (never an expression, never a full SHA: those are handled elsewhere).
const LOOSE_REF = "[A-Za-z0-9][A-Za-z0-9._/-]{0,99}";

// studioLabel(harness, message): the comment written after a pin, from the studio commit's first line:
// "studio #85 (main)" for a squash-merged pull request, else "studio main".
export function studioLabel(harness, message) {
  const name = String(harness).split("/")[1] || "studio";
  const first = String(message || "").split("\n")[0];
  const m = /\(#(\d{1,7})\)\s*$/.exec(first);
  return m ? `${name} #${m[1]} (main)` : `${name} main`;
}

// movePins: every studio pin line whose ref matches `mode` is set to `sha` with the label as comment.
function movePins(text, harness, mode, sha, label) {
  const re = pinLine(harness, mode === "pinned" ? LOOSE_REF : "[0-9a-f]{40}");
  let changed = false;
  const lines = text.split("\n").map((raw) => {
    const cr = raw.endsWith("\r");
    const line = cr ? raw.slice(0, -1) : raw;
    const m = re.exec(line);
    if (!m) return raw;
    if (mode === "pinned" && SHA.test(m[3])) return raw;
    if (mode === "current" && m[3] === sha) return raw;
    changed = true;
    return `${m[1]}${harness}/.github/workflows/${m[2]}@${sha} # ${label}${cr ? "\r" : ""}`;
  });
  return changed ? lines.join("\n") : null;
}

function fixPins(snap, ctx, mode) {
  if (!SHA.test(ctx.studioSha || "")) return { skip: "the studio main commit is unknown" };
  const edits = [];
  for (const f of snap.workflows) {
    const next = movePins(f.text, ctx.harness, mode, ctx.studioSha, ctx.label);
    if (next !== null) edits.push({ path: f.path, content: next });
  }
  return { edits };
}

function fixNpmrc(snap) {
  if (!snap.hasPackageJson) return { skip: "the repository has no package.json at the root" };
  if (snap.npmrc === null) return { edits: [{ path: ".npmrc", content: `${NPMRC_LINES.join("\n")}\n` }] };
  const text = snap.npmrc;
  const other = checkNpmrc(text).filter((p) => !/ is missing$/.test(p));
  if (other.length) return { skip: `.npmrc has ${other.length} line(s) the harness does not change by itself (a setting outside the allowed list, a malformed line or a value to change); fix it by hand` };
  if (updateNotifierState(text) === "other") return { skip: "update-notifier is set to another value; change it by hand" };
  const have = new Set(text.split("\n").map((l) => (l.endsWith("\r") ? l.slice(0, -1) : l).split("=")[0]));
  const add = NPMRC_LINES.filter((l) => !have.has(l.split("=")[0]));
  if (!add.length) return { edits: [] };
  const nl = text.includes("\r\n") ? "\r\n" : "\n";
  const body = text === "" || text.endsWith("\n") ? text : `${text}${nl}`;
  return { edits: [{ path: ".npmrc", content: `${body}${add.join(nl)}${nl}` }] };
}

// The repository named in the product-repo templates; rendering puts the configured harness in its place.
export const TEMPLATE_HARNESS = "OneBitForward/studio";

// renderTemplate: a product-repo caller template with the placeholders filled in and the line about them
// dropped, naming the configured harness repository and triggering on the product's real default branch.
export function renderTemplate(text, sha, label, harness = TEMPLATE_HARNESS, branch = "main") {
  const branchYaml = /^[A-Za-z0-9._/-]+$/.test(branch) ? branch : JSON.stringify(branch);
  return text
    .split("\n")
    .filter((l) => !/__STUDIO_SHA__ and __STUDIO_VERSION__ are replaced/.test(l))
    .map((l) => (/^ {4}branches: \[main\]\r?$/.test(l) ? l.replace("[main]", `[${branchYaml}]`) : l))
    .join("\n")
    .replaceAll(TEMPLATE_HARNESS, harness)
    .replaceAll("__STUDIO_SHA__", sha)
    .replaceAll("__STUDIO_VERSION__", label);
}

// callsOf(text, ctx): the reusable workflows a workflow file really calls (`jobs.<id>.uses`, parsed as YAML with
// the same parser as the pin gate), or null when the file cannot be read for certain.
function callsOf(text, ctx) {
  if (typeof ctx.scanUses !== "function") return null;
  const r = ctx.scanUses(text);
  if (!r || (Array.isArray(r.problems) && r.problems.length) || !Array.isArray(r.uses)) return null;
  return r.uses.filter((u) => u && u.kind === "reusable-workflow" && typeof u.value === "string").map((u) => u.value);
}

function fixPresent(snap, ctx) {
  if (!SHA.test(ctx.studioSha || "")) return { skip: "the studio main commit is unknown" };
  const calls = [];
  for (const f of snap.workflows) {
    const c = callsOf(f.text, ctx);
    if (c === null) return { skip: `${f.path} could not be parsed for certain, so it is not known which workflows it calls; fix it by hand` };
    calls.push(...c);
  }
  const edits = [];
  const skipped = [];
  for (const t of ctx.templates || []) {
    const m = /\.github\/workflows\/(reusable-[a-z0-9-]+\.yml)@__STUDIO_SHA__/.exec(t.text);
    if (!m) continue;
    const prefix = `${ctx.harness}/.github/workflows/${m[1]}@`.toLowerCase();
    if (calls.some((v) => v.toLowerCase().startsWith(prefix))) continue;
    if (snap.workflows.some((f) => f.path.toLowerCase() === t.path.toLowerCase())) {
      skipped.push(t.path);
      continue;
    }
    edits.push({ path: t.path, content: renderTemplate(t.text, ctx.studioSha, ctx.label, ctx.harness, ctx.defaultBranch || "main") });
  }
  if (!edits.length && skipped.length) return { skip: `${skipped.join(", ")} exists but does not call the studio workflow; fix it by hand` };
  return { edits };
}

// runFixer(id, snapshot, ctx) -> { edits: [{path, content}] } or { skip: reason }. Pure: same input, same output.
// snapshot: { workflows: [{path, text}], npmrc: text|null, hasPackageJson }. ctx: { harness, studioSha, label, templates }.
export function runFixer(id, snap, ctx) {
  switch (id) {
    case "deps-npmrc":
      return fixNpmrc(snap);
    case "workflows-current":
      return fixPins(snap, ctx, "current");
    case "workflows-pinned":
      return fixPins(snap, ctx, "pinned");
    case "workflows-present":
      return fixPresent(snap, ctx);
    default:
      return { skip: "this check does not fix itself" };
  }
}

// The fixed texts of each fix pull request.
export function prText(id, ctx) {
  const titles = {
    "deps-npmrc": "studio-fix: add the required npm settings to .npmrc",
    "workflows-current": `studio-fix: move the studio pin to ${ctx.label || "studio main"}`,
    "workflows-pinned": "studio-fix: pin the studio workflows to a commit on studio main",
    "workflows-present": "studio-fix: add the studio quality and security workflows",
  };
  const what = {
    "deps-npmrc": `Adds the missing lines of ${NPMRC_LINES.join(", ")} to the root .npmrc. Nothing else is changed.`,
    "workflows-current": "Moves every studio reusable-workflow pin to the current commit of studio main. Only the pin lines change.",
    "workflows-pinned": "Replaces a branch or tag in the studio reusable-workflow references with the commit SHA of studio main.",
    "workflows-present": "Adds the caller workflows from the studio product-repo templates, pinned to studio main. Check the inputs (test-command, lcov-path) if CI fails.",
  };
  const title = titles[id];
  const body = [
    `Repository health check \`${id}\` fixes itself. ${what[id]}`,
    "",
    "Made by `studio repo fix`. The harness merges it when every required check passes and no review thread is open. If a check fails, you get one notice.",
    "To stop it, close this pull request: the harness then leaves the check to a person until the branch is deleted.",
  ].join("\n");
  return { title, body, message: `${title}\n\n${what[id]}` };
}

// ---------- reading GitHub ----------

class Refusal extends Error {}
// Mismatch: the pull request's content is not what the fixer produces now (only then is the branch rewritten).
class Mismatch extends Refusal {}
const refuse = (msg) => {
  throw new Refusal(msg);
};
const mismatch = (msg) => {
  throw new Mismatch(msg);
};
const reasonOf = (e) => (e instanceof Refusal ? e.message : `unexpected error: ${clean(e && e.message, 200)}`);

// decodeFile: a contents API answer for a regular file, as text. Null when it is anything else.
export function decodeFile(data) {
  if (!data || data.type !== "file" || data.encoding !== "base64" || typeof data.content !== "string") return null;
  if (!Number.isSafeInteger(data.size) || data.size > LIMITS.fileBytes) return null;
  const bytes = Buffer.from(data.content, "base64");
  if (bytes.length !== data.size) return null;
  let text;
  try {
    text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
  } catch {
    return null;
  }
  return text.includes("\0") ? null : text;
}

const need = async (gh, path, what) => {
  const r = await gh(path);
  if (!r || !r.ok || r.data === null || typeof r.data !== "object") refuse(`could not read ${what} (${r && r.status ? `HTTP ${r.status}` : (r && r.kind) || "no answer"})`);
  return r.data;
};
const contentPath = (repo, path, sha) => `repos/${repo}/contents/${path.split("/").map(enc).join("/")}?ref=${sha}`;

async function readText(gh, repo, path, sha) {
  const r = await gh(contentPath(repo, path, sha));
  if (!r.ok && r.kind === "notfound") return null;
  if (!r.ok) refuse(`could not read ${path} (${r.status ? `HTTP ${r.status}` : r.kind})`);
  const t = decodeFile(r.data);
  if (t === null) refuse(`${path} is not a plain UTF-8 text file of at most ${LIMITS.fileBytes} bytes`);
  return t;
}

// readSnapshot: the files the fixers read, at one commit.
export async function readSnapshot(gh, repo, sha) {
  const list = await gh(`repos/${repo}/contents/.github/workflows?ref=${sha}`);
  if (!list.ok && list.kind !== "notfound") refuse(`could not list .github/workflows (${list.status ? `HTTP ${list.status}` : list.kind})`);
  const entries = list.ok && Array.isArray(list.data) ? list.data.filter((e) => e && e.type === "file" && WORKFLOW_NAME.test(e.name || "")) : [];
  if (entries.length > LIMITS.workflowFiles) refuse(`more than ${LIMITS.workflowFiles} workflow files`);
  const workflows = [];
  for (const e of entries) {
    const path = `.github/workflows/${e.name}`;
    workflows.push({ path, text: await readText(gh, repo, path, sha) });
  }
  const npmrc = await readText(gh, repo, ".npmrc", sha);
  const pkg = await gh(contentPath(repo, "package.json", sha));
  if (!pkg.ok && pkg.kind !== "notfound") refuse(`could not read package.json (${pkg.status ? `HTTP ${pkg.status}` : pkg.kind})`);
  return { workflows: workflows.filter((w) => w.text !== null), npmrc, hasPackageJson: pkg.ok };
}

// loadTemplates: the product-repo caller workflows of this harness checkout.
export function loadTemplates(root = ROOT) {
  const dir = join(root, "templates", "product-repo", ".github", "workflows");
  return readdirSync(dir)
    .filter((n) => WORKFLOW_NAME.test(n))
    .sort()
    .map((n) => ({ path: `.github/workflows/${n}`, text: readFileSync(join(dir, n), "utf8") }));
}

// studioMain: the harness default branch head and the label for it.
export async function studioMain(gh, harness) {
  const info = await need(gh, `repos/${harness}`, "the studio repository");
  const c = await need(gh, `repos/${harness}/commits/${enc(info.default_branch || "main")}`, "the studio main commit");
  if (!SHA.test(c.sha)) refuse("the studio main commit is unknown");
  return { branch: info.default_branch, sha: c.sha, label: studioLabel(harness, c.commit && c.commit.message) };
}

// onStudioMain(sha): the commit is on the studio default branch (an ancestor of it, or it).
async function onStudioMain(gh, harness, branch, sha) {
  const r = await need(gh, `repos/${harness}/compare/${sha}...${enc(branch)}?per_page=1`, "whether the studio commit is on main");
  return r.status === "ahead" || r.status === "identical";
}

async function labelFor(gh, harness, sha) {
  const c = await need(gh, `repos/${harness}/commits/${sha}`, "the studio commit");
  return studioLabel(harness, c.commit && c.commit.message);
}

// prFiles: the changed files of a pull request, complete or refused.
async function prFiles(gh, repo, pr) {
  if (!Number.isSafeInteger(pr.changed_files)) refuse("not the full pull request (no changed_files): read repos/{repo}/pulls/{number}");
  const files = await need(gh, `repos/${repo}/pulls/${pr.number}/files?per_page=100`, "the pull request files");
  if (!Array.isArray(files) || files.length !== pr.changed_files) refuse("the file list is incomplete");
  if (!files.length) refuse("the pull request changes no files");
  if (files.length > LIMITS.files) refuse(`the pull request changes more than ${LIMITS.files} files`);
  return files;
}

// ---------- guards ----------

// diffPins: two versions of one workflow file. Same number of lines; each line that differs must be a
// studio pin line in both with the same prefix, the same workflow and a different SHA.
export function diffPins(before, after, harness) {
  const re = pinLine(harness);
  const a = before.split("\n");
  const b = after.split("\n");
  if (a.length !== b.length) return { ok: false, reason: "lines were added or removed" };
  const changes = [];
  for (let i = 0; i < a.length; i++) {
    if (a[i] === b[i]) continue;
    const cr = a[i].endsWith("\r");
    if (cr !== b[i].endsWith("\r")) return { ok: false, reason: `line ${i + 1}: the line ending changed` };
    const x = re.exec(cr ? a[i].slice(0, -1) : a[i]);
    const y = re.exec(cr ? b[i].slice(0, -1) : b[i]);
    if (!x || !y) return { ok: false, reason: `line ${i + 1}: a changed line is not a studio pin line` };
    if (x[1] !== y[1]) return { ok: false, reason: `line ${i + 1}: the indentation or key changed` };
    if (x[2] !== y[2]) return { ok: false, reason: `line ${i + 1}: the pin now names another studio workflow` };
    if (x[3] === y[3]) return { ok: false, reason: `line ${i + 1}: only the comment changed` };
    changes.push({ line: i + 1, workflow: x[2], from: x[3], to: y[3] });
  }
  return { ok: true, changes };
}

function commonPr(pr, repo, branch) {
  if (pr.state !== "open") refuse("the pull request is not open");
  if (pr.draft === true) refuse("the pull request is a draft");
  if (!pr.head || !SHA.test(pr.head.sha) || !pr.base || !SHA.test(pr.base.sha)) refuse("the pull request has no full base or head commit");
  if (!sameRepo(pr.base.repo && pr.base.repo.full_name, repo)) refuse("the pull request belongs to another repository");
  if (!sameRepo(pr.head.repo && pr.head.repo.full_name, repo)) refuse("the pull request comes from a fork");
  if (pr.base.ref !== branch) refuse("the pull request does not target the default branch");
}

// checkDependabotPin: a Dependabot pull request that moves only studio pin lines, all to one newer commit on
// studio main. Returns the changes, or throws a Refusal.
export async function checkDependabotPin({ gh, repo, branch, pr, harness, studio }) {
  const user = pr.user || {};
  if (user.login !== DEPENDABOT.login || user.id !== DEPENDABOT.id || user.type !== DEPENDABOT.type) refuse("the author is not Dependabot");
  commonPr(pr, repo, branch);
  const cmp = await need(gh, `repos/${repo}/compare/${pr.base.sha}...${pr.head.sha}`, "the pull request diff");
  if (cmp.status !== "ahead" && cmp.status !== "diverged") refuse(`the head is not ahead of the base (compare says ${clean(cmp.status, 20)})`);
  const mergeBase = cmp.merge_base_commit && cmp.merge_base_commit.sha;
  if (!SHA.test(mergeBase)) refuse("the merge base is unknown");
  const files = await prFiles(gh, repo, pr);
  const changes = [];
  for (const f of files) {
    const name = f && f.filename;
    if (typeof name !== "string" || !WORKFLOW_FILE.test(name)) refuse(`${clean(name, 120)} is not a workflow file directly in .github/workflows`);
    if (f.status !== "modified" || f.previous_filename !== undefined) refuse(`${name} was ${clean(f.status, 20)}, not modified in place`);
    const a = await readText(gh, repo, name, mergeBase);
    const b = await readText(gh, repo, name, pr.head.sha);
    if (a === null || b === null) refuse(`${name} could not be read on both sides`);
    const d = diffPins(a, b, harness);
    if (!d.ok) refuse(`${name}: ${d.reason}`);
    changes.push(...d.changes.map((c) => ({ file: name, ...c })));
  }
  await regularFiles(gh, repo, pr.head.sha, files.map((f) => f.filename));
  if (!changes.length) refuse("no studio pin changed");
  const targets = [...new Set(changes.map((c) => c.to))];
  if (targets.length !== 1) refuse("the pins move to different studio commits");
  const to = targets[0];
  if (!(await onStudioMain(gh, harness, studio.branch, to))) refuse(`the new studio commit ${to.slice(0, 7)} is not on the studio default branch`);
  for (const from of new Set(changes.map((c) => c.from))) {
    const fwd = await need(gh, `repos/${harness}/compare/${from}...${to}?per_page=1`, "whether the new studio commit is newer");
    if (fwd.status !== "ahead") refuse(`the new studio commit ${to.slice(0, 7)} is not newer than ${from.slice(0, 7)}`);
  }
  return changes;
}

export const fixId = (pr) => {
  const ref = pr && pr.head && typeof pr.head.ref === "string" ? pr.head.ref : "";
  return ref.startsWith(BRANCH_PREFIX) && FIXABLE.includes(ref.slice(BRANCH_PREFIX.length)) ? ref.slice(BRANCH_PREFIX.length) : null;
};

// checkFixPr: our own fix pull request whose diff, read from the API, is exactly what the fixer produces for
// the current base. For the pin fixers the studio commit is the one the pull request pins, which must be on
// studio main. Returns { id, edits }, or throws a Refusal.
export async function checkFixPr({ gh, repo, branch, baseSha, pr, me, harness, studio, templates, scanUses, recorded = "" }) {
  const id = fixId(pr);
  if (!id) refuse("not a studio-fix branch");
  if (!me || !pr.user || pr.user.login !== me) refuse("the pull request was not opened by this machine's gh account");
  commonPr(pr, repo, branch);
  const files = await prFiles(gh, repo, pr);
  const head = new Map();
  for (const f of files) {
    const name = f && f.filename;
    if (typeof name !== "string" || (name !== ".npmrc" && !WORKFLOW_FILE.test(name))) refuse(`${clean(name, 120)} is outside the fixer's paths`);
    if (f.previous_filename !== undefined || (f.status !== "modified" && f.status !== "added")) refuse(`${name} was ${clean(f.status, 20)}`);
    head.set(name, await readText(gh, repo, name, pr.head.sha));
  }
  await regularFiles(gh, repo, pr.head.sha, [...head.keys()]);
  const snap = await readSnapshot(gh, repo, baseSha);
  const ctx = { harness, templates, scanUses, defaultBranch: branch, studioSha: "", label: "" };
  if (id !== "deps-npmrc") {
    // The studio commit is the one the changed lines introduce (an untouched pin elsewhere does not count).
    const re = pinLine(harness);
    const strip = (l) => (l.endsWith("\r") ? l.slice(0, -1) : l);
    // Each changed line is compared with its own file on the base (an added file has none), so a line
    // copied from that same file is not "introduced", while the same pin in another file does not hide it.
    const baseText = new Map(snap.workflows.map((w) => [w.path, w.text]));
    const introduced = new Set();
    for (const [path, text] of head) {
      const baseLines = new Set(String(baseText.get(path) ?? "").split("\n").map(strip));
      for (const raw of String(text ?? "").split("\n")) {
        const line = strip(raw);
        const m = re.exec(line);
        if (m && !baseLines.has(line)) introduced.add(m[3]);
      }
    }
    if (introduced.size !== 1) mismatch("the changed lines do not pin exactly one studio commit");
    const [sha] = introduced;
    if (!(await onStudioMain(gh, harness, studio.branch, sha))) mismatch(`the pinned studio commit ${sha.slice(0, 7)} is not on studio main`);
    // Never back in time: the commit must be the same as or newer than every pin already on the base.
    const basePins = new Set();
    for (const w of snap.workflows) for (const raw of w.text.split("\n")) {
      const m = re.exec(strip(raw));
      if (m && m[3] !== sha) basePins.add(m[3]);
    }
    for (const old of basePins) {
      const fwd = await need(gh, `repos/${harness}/compare/${old}...${sha}?per_page=1`, "whether the pinned studio commit is newer");
      if (fwd.status !== "ahead") mismatch(`the pinned studio commit ${sha.slice(0, 7)} is older than ${old.slice(0, 7)}, which the default branch already pins`);
    }
    // ...and never older than the studio main commit the harness used when it wrote this branch (recorded in
    // the state folder). That floor also covers a base with no SHA pin to compare with (a branch or tag pin, or
    // no caller yet). Without a record, only the current studio main is accepted (at most one rewrite).
    if (SHA.test(recorded || "")) {
      if (sha !== recorded) {
        const fwd = await need(gh, `repos/${harness}/compare/${recorded}...${sha}?per_page=1`, "whether the pinned studio commit is newer");
        if (fwd.status !== "ahead") mismatch(`the pinned studio commit ${sha.slice(0, 7)} is older than ${recorded.slice(0, 7)}, which the harness wrote to this branch`);
      }
    } else if (sha !== studio.sha) mismatch(`the pinned studio commit ${sha.slice(0, 7)} is not the current studio main and the harness has no record of writing it`);
    ctx.studioSha = sha;
    ctx.label = await labelFor(gh, harness, sha);
  }
  const want = runFixer(id, snap, ctx);
  if (want.skip) refuse(`the fixer would not change this base: ${want.skip}`);
  const expected = new Map(want.edits.map((e) => [e.path, e.content]));
  if (expected.size !== head.size || [...expected.keys()].some((p) => !head.has(p))) mismatch("the changed files differ from what the fixer produces now");
  for (const [p, c] of expected) if (head.get(p) !== c) mismatch(`${p} differs from what the fixer produces now`);
  return { id, edits: want.edits };
}

// headEquals: the pull request's changed files are exactly these edits, read at its head.
async function headEquals(gh, repo, pr, edits) {
  const files = await prFiles(gh, repo, pr);
  if (files.length !== edits.length) return false;
  const want = new Map(edits.map((e) => [e.path, e.content]));
  for (const f of files) {
    if (!want.has(f.filename)) return false;
    if ((await readText(gh, repo, f.filename, pr.head.sha)) !== want.get(f.filename)) return false;
  }
  return true;
}

// regularFiles: every path is a plain file (tree mode 100644) at that commit; a symbolic link, an executable or a
// submodule is refused. Reads the commit's tree, one directory at a time.
export async function regularFiles(gh, repo, sha, paths) {
  if (!paths.length) return;
  const commit = await need(gh, `repos/${repo}/git/commits/${sha}`, "the head commit");
  const trees = new Map();
  const tree = async (t) => {
    if (!trees.has(t)) {
      const d = await need(gh, `repos/${repo}/git/trees/${t}`, "the head tree");
      if (!Array.isArray(d.tree) || d.truncated === true) refuse("the head tree could not be read completely");
      trees.set(t, d.tree);
    }
    return trees.get(t);
  };
  for (const path of paths) {
    let at = commit.tree && commit.tree.sha;
    if (!SHA.test(at || "")) refuse("the head commit has no tree");
    const parts = path.split("/");
    let entry = null;
    for (let i = 0; i < parts.length; i++) {
      entry = (await tree(at)).find((e) => e && e.path === parts[i]) || null;
      if (!entry) refuse(`${path} is not in the head commit`);
      if (i < parts.length - 1) {
        if (entry.type !== "tree") refuse(`${path} is not under a plain folder`);
        at = entry.sha;
      }
    }
    if (entry.type !== "blob" || entry.mode !== "100644") refuse(`${path} is not a plain file (mode ${clean(entry.mode, 10)})`);
  }
}

// checksState(sha): green only when every required check is there and succeeded and no check failed.
export async function checksState(gh, repo, sha, required) {
  if (!required.length) return { state: "blocked", reason: "the default branch requires no status checks" };
  const cr = await need(gh, `repos/${repo}/commits/${sha}/check-runs?filter=all&per_page=100`, "the check runs");
  const allRuns = Array.isArray(cr.check_runs) ? cr.check_runs : [];
  if (cr.total_count !== allRuns.length) return { state: "pending", reason: "more check runs than one page" };
  const st = await need(gh, `repos/${repo}/commits/${sha}/status`, "the commit statuses");
  // Only the latest status of each context counts (an older failure that was re-run is not a failure).
  const latest = new Map();
  for (const x of Array.isArray(st.statuses) ? st.statuses : []) {
    if (!x || typeof x.context !== "string") continue;
    const prev = latest.get(x.context);
    const newer = !prev || String(x.updated_at || "") > String(prev.updated_at || "") || (String(x.updated_at || "") === String(prev.updated_at || "") && Number(x.id || 0) > Number(prev.id || 0));
    if (newer) latest.set(x.context, x);
  }
  const statuses = [...latest.values()];
  const OK = new Set(["success", "neutral", "skipped"]);
  // Only the latest run of each check counts, grouped by name + app + check suite (a re-run stays in its
  // suite, so a green job in one workflow never hides a failed job of the same name in another): a failed run
  // re-run green is green, a green run re-run red is red. A run not yet finished (or without a start time)
  // is the newest of its group, so the pull request waits for it.
  const unfinished = (r) => r.status !== "completed" || !r.started_at;
  const later = (a, b) => {
    if (unfinished(a) !== unfinished(b)) return unfinished(a);
    const at = String(a.started_at || "");
    const bt = String(b.started_at || "");
    return at > bt || (at === bt && Number(a.id || 0) > Number(b.id || 0));
  };
  const latestRun = new Map();
  for (const r of allRuns) {
    if (!r || typeof r.name !== "string") continue;
    const suite = r.check_suite && r.check_suite.id != null ? r.check_suite.id : "";
    const key = `${r.name}\u0000${r.app && r.app.id != null ? r.app.id : ""}\u0000${suite}`;
    const prev = latestRun.get(key);
    if (!prev || later(r, prev)) latestRun.set(key, r);
  }
  const runs = [...latestRun.values()];
  const failed = runs.filter((r) => r && r.status === "completed" && !OK.has(r.conclusion)).map((r) => clean(r.name, 80));
  failed.push(...statuses.filter((s) => s && (s.state === "failure" || s.state === "error")).map((s) => clean(s.context, 80)));
  if (failed.length) return { state: "red", reason: `failed: ${[...new Set(failed)].join(", ")}` };
  const missing = [];
  for (const q of required) {
    const mine = runs.filter((r) => r && r.name === q.context && (q.integration_id == null || (r.app && r.app.id === q.integration_id)));
    const stat = q.integration_id == null ? statuses.filter((s) => s && s.context === q.context) : [];
    const done = mine.some((r) => r.status === "completed" && OK.has(r.conclusion)) || stat.some((s) => s.state === "success");
    if (!done || mine.some(unfinished)) missing.push(q.context);
  }
  if (missing.length) return { state: "pending", reason: `waiting for: ${missing.join(", ")}` };
  return { state: "green" };
}

const THREADS = "query($owner: String!, $name: String!, $number: Int!) { repository(owner: $owner, name: $name) { pullRequest(number: $number) { reviewThreads(first: 100) { totalCount nodes { isResolved } } } } }";
export async function unresolvedThreads(send, repo, number) {
  const [owner, name] = repo.split("/");
  const r = await send("POST", "graphql", { query: THREADS, variables: { owner, name, number } });
  const t = r.ok && r.data && r.data.data && r.data.data.repository && r.data.data.repository.pullRequest && r.data.data.repository.pullRequest.reviewThreads;
  if (!t || !Array.isArray(t.nodes) || t.totalCount !== t.nodes.length) refuse("the review threads could not be read");
  return t.nodes.filter((n) => !n || n.isResolved !== true).length;
}

// changesRequested: reviewers whose latest review asks for changes. A full page cannot be judged: refused.
export async function changesRequested(gh, repo, number) {
  const list = await need(gh, `repos/${repo}/pulls/${number}/reviews?per_page=100`, "the reviews");
  if (!Array.isArray(list) || list.length >= 100) refuse("the reviews could not be read completely");
  const last = new Map();
  for (const r of list) {
    const who = r && r.user && (Number.isSafeInteger(r.user.id) ? r.user.id : r.user.login);
    if (who === undefined || who === null) continue;
    if (r.state === "APPROVED" || r.state === "CHANGES_REQUESTED" || r.state === "DISMISSED") last.set(who, { state: r.state, login: clean(r.user.login, 40) });
  }
  const changes = [...last.values()].filter((v) => v.state === "CHANGES_REQUESTED").map((v) => v.login);
  changes.approvals = [...last.values()].filter((v) => v.state === "APPROVED").length;
  return changes;
}

// reviewRule: what the default branch's pull request rule asks of reviews.
function reviewRule(rules) {
  const pr = (Array.isArray(rules) ? rules : []).filter((r) => r && r.type === "pull_request" && r.parameters);
  return {
    approvals: Math.max(0, ...pr.map((r) => Number(r.parameters.required_approving_review_count) || 0)),
    codeOwners: pr.some((r) => r.parameters.require_code_owner_review === true),
  };
}

// ---------- state: one notice per pull request head ----------

export function escalationStore(stateDir) {
  const file = stateDir ? join(stateDir, "repo-fix", "escalations.json") : "";
  const load = () => {
    if (!file) return {};
    try {
      const d = JSON.parse(readFileSync(file, "utf8"));
      return d && typeof d === "object" && !Array.isArray(d) ? d : {};
    } catch {
      return {};
    }
  };
  const headsOf = (all, key) => (Array.isArray(all[key]) ? all[key].filter((h) => SHA.test(h)) : []);
  return {
    // seen(key, head) -> "new" (first failure of this pull request), "again" (a new head failed again) or "known".
    seen(key, head) {
      const heads = headsOf(load(), key);
      return heads.includes(head) ? "known" : heads.length ? "again" : "new";
    },
    // remember(key, head): called only after the notice or question went out, so a failed send is retried.
    remember(key, head) {
      const all = load();
      const heads = headsOf(all, key);
      if (heads.includes(head)) return;
      all[key] = [...heads, head].slice(-LIMITS.headsRemembered);
      if (file) {
        mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
        const tmp = `${file}.${process.pid}.tmp`;
        writeFileSync(tmp, `${JSON.stringify(all)}\n`, { mode: 0o600 });
        renameSync(tmp, file);
      }
    },
  };
}

// jsonMap(stateDir, name): a small private JSON map in the state folder (in memory without one). Used for the
// studio commit each fix branch was written with (`written`) and for refusals seen per pull request head.
export function jsonMap(stateDir, name) {
  const file = stateDir ? join(stateDir, "repo-fix", `${name}.json`) : "";
  let mem = {};
  const load = () => {
    if (!file) return mem;
    try {
      const d = JSON.parse(readFileSync(file, "utf8"));
      return d && typeof d === "object" && !Array.isArray(d) ? d : {};
    } catch {
      return {};
    }
  };
  const save = (all) => {
    if (!file) {
      mem = all;
      return;
    }
    mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    const tmp = `${file}.${process.pid}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(all)}\n`, { mode: 0o600 });
    renameSync(tmp, file);
  };
  return {
    get: (key) => (Object.hasOwn(load(), key) ? load()[key] : undefined),
    set(key, value) {
      const all = load();
      all[key] = value;
      save(all);
    },
    del(key) {
      const all = load();
      if (!Object.hasOwn(all, key)) return;
      delete all[key];
      save(all);
    },
  };
}

// escalate: one notice per pull request head (a new head failing again asks the Director). The head is
// remembered only once the message went out, so a failed send is tried again on the next run.
async function escalate(deps, repo, item, head, reason) {
  const key = `${repo}#${item.number}`;
  const seen = deps.store.seen(key, head);
  if (seen === "known") return "already";
  const sent = await deps.tell(seen === "again" ? "ask" : "notify", repo, item, reason);
  if (sent) deps.store.remember(key, head);
  return !sent ? "send-failed" : seen === "again" ? "asked" : "notified";
}

// ---------- the merge step ----------

function requiredOf(rules) {
  return (Array.isArray(rules) ? rules : [])
    .filter((r) => r && r.type === "required_status_checks" && r.parameters && Array.isArray(r.parameters.required_status_checks))
    .flatMap((r) => r.parameters.required_status_checks)
    .filter((q) => q && typeof q.context === "string")
    .map((q) => ({ context: q.context, integration_id: Number.isInteger(q.integration_id) ? q.integration_id : null }));
}

async function repoBasics(gh, repo) {
  const info = await need(gh, `repos/${repo}`, "the repository");
  const branch = info.default_branch;
  if (typeof branch !== "string" || !branch) refuse("the default branch is unknown");
  const b = await need(gh, `repos/${repo}/branches/${enc(branch)}`, "the default branch");
  const baseSha = b.commit && b.commit.sha;
  if (!SHA.test(baseSha)) refuse("the default branch head is unknown");
  return { branch, baseSha };
}

// mergeReady: every open pull request that qualifies is merged once it is green; others are reported.
// deps: { gh, send, me, harness, templates, store, tell(kind, repo, pr, reason), dryRun }
export async function mergeReady(repo, deps) {
  const { gh, send, harness } = deps;
  const out = [];
  let basics;
  let studio;
  let required;
  let reviews;
  let prs;
  try {
    basics = await repoBasics(gh, repo);
    studio = await studioMain(gh, harness);
    const rules = await need(gh, `repos/${repo}/rules/branches/${enc(basics.branch)}?per_page=100`, "the default branch rules");
    if (!Array.isArray(rules) || rules.length >= 100) refuse("the default branch rules could not be read completely");
    required = requiredOf(rules);
    reviews = reviewRule(rules);
    prs = await need(gh, `repos/${repo}/pulls?state=open&per_page=100`, "the open pull requests");
    if (!Array.isArray(prs)) refuse("the open pull requests could not be read");
  } catch (e) {
    return [{ repo, action: "error", reason: reasonOf(e) }];
  }
  for (const listed of prs) {
    if (!listed || !Number.isSafeInteger(listed.number)) continue;
    const kind = fixId(listed) ? "fix" : listed.user && listed.user.login === DEPENDABOT.login ? "dependabot" : null;
    if (!kind) continue;
    const item = { repo, number: listed.number, url: clean(listed.html_url, 200), kind, id: fixId(listed) || "workflows-current" };
    let pr;
    try {
      // The list leaves fields out (changed_files among them): every decision uses the single pull request.
      pr = await need(gh, `repos/${repo}/pulls/${listed.number}`, "the pull request");
      if (pr.number !== listed.number) refuse("GitHub answered for another pull request");
      if (kind === "fix") await checkFixPr({ gh, repo, branch: basics.branch, baseSha: basics.baseSha, pr, me: deps.me, harness, studio, templates: deps.templates, scanUses: deps.scanUses, recorded: deps.written.get(`${repo}#${pr.head.ref}`) });
      else await checkDependabotPin({ gh, repo, branch: basics.branch, pr, harness, studio });
      deps.refusals.del(`${repo}#${listed.number}`);
    } catch (e) {
      const reason = reasonOf(e);
      // Our own fix pull request refused for something the next fix run will not rewrite (not a content
      // mismatch: a mode change, a failed read that keeps failing, ...): after two runs in a row on the same
      // head, say so once per head instead of sitting silently.
      const at = (pr && pr.head) || listed.head || {};
      const head = SHA.test(at.sha || "") ? at.sha : "";
      if (kind === "fix" && head && !(e instanceof Mismatch) && !deps.dryRun) {
        const key = `${repo}#${listed.number}`;
        const prev = deps.refusals.get(key);
        const runs = prev && prev.head === head ? Number(prev.runs) + 1 : 1;
        deps.refusals.set(key, { head, runs });
        if (runs >= 2) {
          out.push({ ...item, action: "skipped", reason, told: await escalate(deps, repo, item, head, `the harness refuses to merge it: ${reason}`) });
          continue;
        }
      }
      out.push({ ...item, action: "skipped", reason });
      continue;
    }
    try {
      const checks = await checksState(gh, repo, pr.head.sha, required);
      const open = await unresolvedThreads(send, repo, pr.number);
      const changes = await changesRequested(gh, repo, pr.number);
      if (checks.state === "red" || open > 0 || changes.length) {
        const reason = [checks.state === "red" ? checks.reason : "", open ? `${open} unresolved review thread(s)` : "", changes.length ? `changes requested by ${changes.join(", ")}` : ""].filter(Boolean).join("; ");
        if (deps.dryRun) {
          out.push({ ...item, action: "blocked", reason });
          continue;
        }
        out.push({ ...item, action: "blocked", reason, told: await escalate(deps, repo, item, pr.head.sha, reason) });
        continue;
      }
      if (checks.state !== "green") {
        out.push({ ...item, action: "waiting", reason: checks.reason });
        continue;
      }
      // A review the rules require is a person's step: say so instead of trying (GitHub would refuse).
      const short = reviews.approvals > changes.approvals ? `the default branch requires ${reviews.approvals} approving review(s)` : reviews.codeOwners && changes.approvals === 0 ? "the default branch requires a code owner's review" : "";
      if (short) {
        const reason = `${short}; review and merge it`;
        out.push({ ...item, action: "needs-review", reason, ...(deps.dryRun ? {} : { told: await escalate(deps, repo, item, pr.head.sha, reason) }) });
        continue;
      }
      if (deps.dryRun) {
        out.push({ ...item, action: "would-merge" });
        continue;
      }
      // `sha`: GitHub merges only if the head is still this commit (gh pr merge --match-head-commit).
      const title = `${clean(pr.title, 200)} (#${pr.number})`;
      const m = await send("PUT", `repos/${repo}/pulls/${pr.number}/merge`, { sha: pr.head.sha, merge_method: "squash", commit_title: title });
      if (!m.ok) {
        const reason = `GitHub refused the merge (${m.status ? `HTTP ${m.status}` : m.kind}): ${clean(m.message, 160)}`;
        // 409: the head moved under us; the next run looks again. Anything else (405 not mergeable, 422, a
        // review or rule the harness could not see) needs a person: never "nothing to do".
        if (m.status === 409) out.push({ ...item, action: "not-merged", reason });
        else out.push({ ...item, action: "needs-review", reason: `${reason}; review and merge it`, told: await escalate(deps, repo, item, pr.head.sha, `${reason}; review and merge it`) });
        continue;
      }
      if (kind === "fix") {
        const gone = await send("DELETE", `repos/${repo}/git/refs/heads/${BRANCH_PREFIX}${item.id}`, null);
        if (gone && gone.ok) deps.written.del(`${repo}#${BRANCH_PREFIX}${item.id}`);
      }
      out.push({ ...item, action: "merged" });
    } catch (e) {
      out.push({ ...item, action: "error", reason: reasonOf(e) });
    }
  }
  return out;
}

// ---------- the fix step ----------

// applyFix: one check's pull request, opened, updated (by a commit on top: never a force push) or left as is.
// deps: { gh, send, me, harness, templates, dryRun }
export async function applyFix(repo, id, deps) {
  const { gh, send, harness } = deps;
  const res = { repo, id };
  if (!FIXABLE.includes(id)) return { ...res, action: "skipped", reason: "this check does not fix itself" };
  try {
    const { branch, baseSha } = await repoBasics(gh, repo);
    const snap = await readSnapshot(gh, repo, baseSha);
    let ctx = { harness, templates: deps.templates, scanUses: deps.scanUses, defaultBranch: branch, studioSha: "", label: "" };
    let studio = null;
    if (id !== "deps-npmrc") {
      studio = await studioMain(gh, harness);
      ctx = { ...ctx, studioSha: studio.sha, label: studio.label };
    }
    const want = runFixer(id, snap, ctx);
    if (want.skip) return { ...res, action: "skipped", reason: want.skip };
    if (!want.edits.length) return { ...res, action: "clean" };
    const head = `${BRANCH_PREFIX}${id}`;
    const owner = repo.split("/")[0];
    const list = await need(gh, `repos/${repo}/pulls?head=${enc(`${owner}:${head}`)}&state=all&per_page=10`, "earlier fix pull requests");
    const prs = Array.isArray(list) ? list : [];
    const open = prs.find((p) => p && p.state === "open");
    if (open) {
      if (!open.user || open.user.login !== deps.me) return { ...res, action: "skipped", reason: `pull request #${open.number} on ${head} was not opened by this account` };
      const full = await need(gh, `repos/${repo}/pulls/${open.number}`, "the open fix pull request");
      try {
        await checkFixPr({ gh, repo, branch, baseSha, pr: full, me: deps.me, harness, studio: studio || (await studioMain(gh, harness)), templates: deps.templates, scanUses: deps.scanUses, recorded: deps.written.get(`${repo}#${head}`) });
      } catch (e) {
        // Only a content mismatch rewrites the branch; anything else (a failed read, another author) waits.
        if (!(e instanceof Mismatch)) return { ...res, action: "skipped", reason: `pull request #${open.number} was left as it is: ${reasonOf(e)}` };
      }
      // A valid pull request that is not what the fixer wants now (an older pin target) is brought up to date,
      // so merging it does not leave the check behind again. The merge step runs before this one in every
      // run, so a pull request whose checks are green by then merges first and is never chased.
      if (await headEquals(gh, repo, full, want.edits)) return { ...res, action: "open", pr: { number: open.number, url: clean(open.html_url, 200) } };
    } else {
      const last = prs.filter((p) => p && p.state === "closed").sort((a, b) => String(b.closed_at).localeCompare(String(a.closed_at)))[0];
      if (last && !last.merged_at) {
        const ref = await gh(`repos/${repo}/git/ref/heads/${head}`);
        if (ref.ok) return { ...res, action: "skipped", reason: `pull request #${last.number} was closed without merging; delete the branch ${head} to let the harness try again` };
      }
    }
    const text = prText(id, ctx);
    if (deps.dryRun) return { ...res, action: open ? "would-update" : "would-open", files: want.edits.map((e) => e.path) };
    const ref = await gh(`repos/${repo}/git/ref/heads/${head}`);
    if (!ref.ok && ref.kind !== "notfound") refuse(`could not read the branch ${head}`);
    let parent = null;
    if (ref.ok) {
      parent = ref.data && ref.data.object && ref.data.object.sha;
      if (!SHA.test(parent || "")) refuse(`the branch ${head} has no commit`);
      // Without our open pull request, a branch whose last commit is someone else's is not ours to move. With it,
      // a commit on top puts the fixer's content back (a pushed older pin, for example) and keeps their commit.
      const c = open ? null : await need(gh, `repos/${repo}/commits/${parent}`, `the head of ${head}`);
      if (c && (!c.author || c.author.login !== deps.me)) return { ...res, action: "skipped", reason: `the branch ${head} exists and its last commit is not from this account` };
    }
    const base = await need(gh, `repos/${repo}/git/commits/${baseSha}`, "the base commit");
    const tree = await send("POST", `repos/${repo}/git/trees`, { base_tree: base.tree && base.tree.sha, tree: want.edits.map((e) => ({ path: e.path, mode: "100644", type: "blob", content: e.content })) });
    if (!tree.ok || !SHA.test(tree.data && tree.data.sha)) refuse("could not create the tree");
    // On an existing branch the new commit has both its head and the base as parents, so the branch moves
    // forward and the pull request's diff against the base is exactly the edits.
    const parents = parent && parent !== baseSha ? [parent, baseSha] : [baseSha];
    const commit = await send("POST", `repos/${repo}/git/commits`, { message: text.message, tree: tree.data.sha, parents });
    if (!commit.ok || !SHA.test(commit.data && commit.data.sha)) refuse("could not create the commit");
    const moved = ref.ok
      ? await send("PATCH", `repos/${repo}/git/refs/heads/${head}`, { sha: commit.data.sha, force: false })
      : await send("POST", `repos/${repo}/git/refs`, { ref: `refs/heads/${head}`, sha: commit.data.sha });
    if (!moved.ok) refuse(`could not move the branch ${head} (${moved.status ? `HTTP ${moved.status}` : moved.kind})`);
    if (ctx.studioSha) deps.written.set(`${repo}#${head}`, ctx.studioSha);
    if (open) return { ...res, action: "updated", pr: { number: open.number, url: clean(open.html_url, 200) } };
    const pr = await send("POST", `repos/${repo}/pulls`, { title: text.title, head, base: branch, body: text.body, maintainer_can_modify: false });
    if (!pr.ok || !pr.data) refuse("could not open the pull request");
    return { ...res, action: "opened", pr: { number: pr.data.number, url: clean(pr.data.html_url, 200) } };
  } catch (e) {
    return { ...res, action: "error", reason: reasonOf(e) };
  }
}

// ---------- autofix over a repository report ----------

const PROBLEM = new Set(["warn", "fail"]);
const PIN_CHECKS = ["workflows-pinned", "workflows-current", "workflows-present"];

// planFixes(checks): which fixers run now, in order, and which wait. The shared checks of the pinned studio
// commit judge every fix pull request, so the pin comes first: while a pin check is a problem (or a pin pull
// request is open), deps-npmrc waits, because an older pin can reject what the current rules ask for (an
// .npmrc key the old dependency policy does not know yet). A pin that is not a commit is fixed before the
// up-to-date fix, which follows once it merged. `only` limits the plan to one check id.
export function planFixes(checks, { only, pinPrOpen = false } = {}) {
  const bad = new Set(checks.filter((c) => c && FIXABLE.includes(c.id) && PROBLEM.has(c.status)).map((c) => c.id));
  if (only) {
    const keep = bad.has(only) || !checks.some((c) => c && c.id === only);
    bad.clear();
    if (keep) bad.add(only);
  }
  const pinProblem = pinPrOpen || checks.some((c) => c && PIN_CHECKS.includes(c.id) && PROBLEM.has(c.status));
  const todo = [];
  const deferred = [];
  for (const id of FIXABLE) {
    if (!bad.has(id)) continue;
    if (id === "workflows-current" && bad.has("workflows-pinned")) deferred.push({ id, reason: "waits until the pin is a commit (workflows-pinned)" });
    else if (id === "deps-npmrc" && pinProblem) deferred.push({ id, reason: "waits until the studio pin is current: the shared checks of an older pin can reject the new .npmrc lines" });
    else todo.push(id);
  }
  return { todo, deferred };
}

// autofix(report, deps): for each product repository, the merge step and then the fixers for checks that warn
// or fail. Returns { report, actions }; each fixed check gets `fixing: {number, url}` while its pull request is open.
export async function autofix(report, deps) {
  const actions = [];
  for (const r of report.repos || []) {
    if (r.kind !== "product" || !REPO.test(r.repo || "")) continue;
    const merged = await mergeReady(r.repo, deps);
    actions.push(...merged);
    const pinPr = merged.find((a) => a.kind === "dependabot" && a.action !== "skipped" && a.action !== "merged" && a.action !== "error");
    const review = new Map(merged.filter((a) => a.action === "needs-review").map((a) => [a.number, a.reason]));
    const { todo, deferred } = planFixes(r.checks || [], { only: deps.only, pinPrOpen: Boolean(pinPr) });
    for (const d of deferred) actions.push({ repo: r.repo, ...d, action: "deferred" });
    const prs = {};
    for (const id of todo) {
      if (id === "workflows-current" && pinPr) {
        prs[id] = { number: pinPr.number, url: pinPr.url };
        continue;
      }
      const a = await applyFix(r.repo, id, deps);
      actions.push(a);
      if (a.pr) prs[id] = a.pr;
    }
    const notes = {};
    for (const a of actions) if (a.repo === r.repo && a.id && a.reason && ["skipped", "deferred", "error"].includes(a.action)) notes[a.id] = a.reason;
    for (const c of r.checks || []) {
      if (!PROBLEM.has(c.status)) continue;
      if (prs[c.id] && review.has(prs[c.id].number)) {
        // GitHub needs a person for this pull request: never shown as fixing itself.
        c.review = { ...prs[c.id], reason: clean(review.get(prs[c.id].number), 300) };
        c.manual = true;
      } else if (prs[c.id]) c.fixing = prs[c.id];
      else if (notes[c.id]) c.fixNote = clean(notes[c.id], 300);
    }
    Object.assign(r, deps.summarise(r.checks || []));
  }
  return { report, actions };
}

// ---------- gh plumbing ----------

// makeSend: gh api with a method and a JSON body on stdin. -> { ok, status, kind, data, message }.
export function makeSend({ bin = "gh", timeoutMs = 30_000, spawnImpl = spawn } = {}) {
  return (method, path, body) =>
    new Promise((done) => {
      const args = ["api", "--method", method, path];
      if (body !== null && body !== undefined) args.push("--input", "-");
      let child;
      try {
        child = spawnImpl(bin, args, { env: { ...process.env, GH_PROMPT_DISABLED: "1", NO_COLOR: "1" }, timeout: timeoutMs });
      } catch {
        return done({ ok: false, status: 0, kind: "nogh", data: null, message: "gh could not start" });
      }
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (d) => {
        if (stdout.length < 8_000_000) stdout += d;
      });
      child.stderr.on("data", (d) => {
        if (stderr.length < 20_000) stderr += d;
      });
      child.on("error", () => done({ ok: false, status: 0, kind: "nogh", data: null, message: "gh could not start" }));
      child.on("close", (code) => {
        let data = null;
        try {
          data = stdout.trim() ? JSON.parse(stdout) : null;
        } catch {
          data = null;
        }
        if (code === 0) return done({ ok: true, status: 200, kind: "ok", data, message: "" });
        const m = /HTTP (\d{3})/.exec(stderr);
        done({ ok: false, status: m ? Number(m[1]) : 0, kind: "error", data, message: clean(data && data.message ? data.message : stderr, 160) });
      });
      if (body !== null && body !== undefined) child.stdin.end(JSON.stringify(body));
      else child.stdin.end();
    });
}

// makeTell: one notice (studio notify) or a Director question (studio ask --action question).
export function makeTell({ studio = join(ROOT, "bin", "studio"), run = execFile } = {}) {
  return (kind, repo, item, reason) =>
    new Promise((done) => {
      const project = repo.split("/")[1].replace(/[^A-Za-z0-9_.-]/g, "-").slice(0, 60);
      const what = item.kind === "dependabot" ? "Dependabot studio pin update" : `self-fix for ${item.id}`;
      const summary = clean(`${repo} #${item.number} (${what}) cannot merge by itself: ${reason}`, 300);
      const args = kind === "ask"
        ? ["ask", "--project", project, "--action", "question", "--kind", "question", `${summary}. It failed again on a new commit. Look at it, fix it by hand, or close it?`, "--link", item.url]
        : ["notify", "--project", project, "--kind", "ci", summary, "--link", item.url];
      run(studio, args, { timeout: 30_000 }, (e) => done(!e));
    });
}

// ---------- wiring ----------

// buildDeps: everything the fix and merge steps need, for this machine. Null when gh is not signed in.
export async function buildDeps({ env = process.env, gh, send, tell, templates, harness, dryRun = false }) {
  const R = await import("./repos.js");
  const meRes = await gh("user");
  const me = meRes.ok && meRes.data && typeof meRes.data.login === "string" ? meRes.data.login : "";
  if (!me) return null;
  return {
    gh,
    send: send || makeSend(),
    me,
    harness,
    templates: templates || loadTemplates(),
    store: escalationStore(env.STUDIO_STATE_DIR || ""),
    written: jsonMap(env.STUDIO_STATE_DIR || "", "written"),
    refusals: jsonMap(env.STUDIO_STATE_DIR || "", "refusals"),
    tell: tell || makeTell(),
    dryRun,
    summarise: R.summarise,
    scanUses: await loadScanUses(),
  };
}

// loadScanUses: the pin gate's YAML scanner (lib/workflow-pins.js through its loader), or undefined when the
// harness dependencies are missing (workflows-present then waits instead of guessing).
async function loadScanUses() {
  try {
    const { loadWorkflowPins } = await import("./workflow-pins-loader.js");
    const pins = await loadWorkflowPins();
    return (text) => pins.scanText(text, { file: "workflow" });
  } catch {
    return undefined;
  }
}

// autofixFromEnv: what `studio repo check --autofix` runs over its report (lib/repos.js main).
export async function autofixFromEnv(report, { env = process.env, gh, send, tell, templates } = {}) {
  const R = await import("./repos.js");
  const harness = await R.detectHarness(env);
  if (!harness) return { report, actions: [] };
  const deps = await buildDeps({ env, gh, send, tell, templates, harness });
  if (!deps) return { report, actions: [] };
  return autofix(report, deps);
}

// ---------- CLI ----------

const USAGE = "usage: studio repo fix owner/name [check-id] [--dry-run] [--json] | studio repo fix --merge-ready owner/name [--dry-run] [--json]";

export async function main(argv, env = process.env, deps = {}) {
  const out = deps.out || ((s) => process.stdout.write(s));
  const err = deps.err || ((s) => process.stderr.write(s));
  const flags = new Set(argv.filter((a) => a.startsWith("--")));
  const args = argv.filter((a) => !a.startsWith("--"));
  const known = new Set(["--dry-run", "--json", "--merge-ready"]);
  if ([...flags].some((f) => !known.has(f)) || args.length < 1 || args.length > (flags.has("--merge-ready") ? 1 : 2)) {
    err(`${USAGE}\n`);
    return 2;
  }
  const R = await import("./repos.js");
  const [repo, id] = args;
  const { repos: managed } = R.parseRepoList(env.STUDIO_REPOS);
  if (!R.isValidRepo(repo) || !managed.includes(repo)) {
    err("not a managed repository (studio repo list)\n");
    return 2;
  }
  if (id !== undefined && !FIXABLE.includes(id)) {
    err(`this check does not fix itself; the ones that do: ${FIXABLE.join(", ")}\n`);
    return 2;
  }
  const harness = await R.detectHarness(env);
  if (!harness || sameRepo(harness, repo)) {
    err(harness ? "the studio repository itself is not fixed this way\n" : "the harness repository is unknown\n");
    return 2;
  }
  const gh = deps.gh || R.makeGh();
  const ctx = await buildDeps({ env, gh, send: deps.send, tell: deps.tell, templates: deps.templates, harness, dryRun: flags.has("--dry-run") });
  if (!ctx) {
    err("gh is not signed in\n");
    return 1;
  }
  let actions;
  if (flags.has("--merge-ready")) actions = await mergeReady(repo, ctx);
  else {
    ctx.only = id;
    const report = await R.checkAll([repo], { gh, rules: R.loadJson("repo-rules.json"), catalogue: R.loadJson("repo-checks.json"), harness });
    actions = (await autofix(report, ctx)).actions;
  }
  if (flags.has("--json")) out(`${JSON.stringify({ repo, actions }, null, 2)}\n`);
  else for (const a of actions) out(`${a.action.padEnd(12)} ${a.id || ""}${a.number ? ` #${a.number}` : a.pr ? ` #${a.pr.number}` : ""}${a.reason ? `  ${clean(a.reason, 300)}` : ""}${a.pr ? `  ${a.pr.url}` : a.url ? `  ${a.url}` : ""}\n`);
  if (!actions.length) out(flags.has("--json") ? "" : "nothing to do\n");
  return actions.some((a) => a.action === "error") ? 1 : 0;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
