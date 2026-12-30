// studio product pr: the pure rules (no git, no network, no files). Which paths a product slice may change, which of
// them need the Director, the size limit, the secret scan of added lines, the pull request's fixed texts and the
// cleaning of everything that came from an agent or a model before it is shown or posted. The same rules run on the
// local diff before anything is pushed (lib/product-pr.js) and again on GitHub's file list before the merge
// (lib/product-pr-worker.js). Node built-ins and leaf modules only.
import { secretKind } from "./secret-shapes.js";
import { clean } from "./text.js";

export const LIMITS = Object.freeze({
  files: 40, // changed files in one slice, the lockfile not counted
  lines: 1500, // added plus removed lines, the lockfile not counted
  summary: 2000, // characters of the agent's summary
  slug: 60,
  rounds: 3, // review rounds with findings before the Director is asked
  findings: 10, // per reviewer
  title: 160,
  body: 1200,
  path: 200,
  acceptedLows: 20,
  apiFiles: 100, // one page of the pull request files API
});

export const SLUG_RE = /^[a-z0-9](?:[a-z0-9-]{0,58}[a-z0-9])?$/;
/** slugProblem(slug) -> why a slug is refused, or null. */
export function slugProblem(slug) {
  if (typeof slug !== "string" || !SLUG_RE.test(slug) || slug.includes("--")) return `--slug is 1 to ${LIMITS.slug} lowercase letters, digits and single hyphens, starting and ending with a letter or digit`;
  return null;
}

/** sliceNumber(n): "01", "02", ... */
export const sliceNumber = (n) => String(n).padStart(2, "0");
/** sliceBranch(name, n, slug): the remote branch of one slice, product/<name>/<NN>-<slug>. */
export const sliceBranch = (name, n, slug) => `product/${name}/${sliceNumber(n)}-${slug}`;
const SLICE_BRANCH = /^product\/([a-z0-9-]{2,32})\/(\d{2,3})-([a-z0-9-]{1,60})$/;
/** parseSliceBranch(ref) -> { name, n, slug } | null. */
export function parseSliceBranch(ref) {
  const m = SLICE_BRANCH.exec(String(ref ?? ""));
  return m ? { name: m[1], n: Number(m[2]), slug: m[3] } : null;
}

// ---------- paths ----------

// Names a slice never adds or changes, in any folder and any case: git's own files, package manager settings and
// hooks, CI and agent settings. They change what runs for everyone, so they are the Director's, never a slice's.
const NEVER_SEGMENTS = new Set([".git", ".gitmodules", ".gitattributes", ".npmrc", ".yarnrc", ".yarnrc.yml", ".pnpmfile.cjs", ".github", ".claude", ".husky", ".mcp.json", "package-lock.json", "npm-shrinkwrap.json"]);
const BAD_PATH = /[\u0000-\u001f\u007f-\u009f\u061c\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff\\]/;
const FILE_MODES = new Set(["100644", "100755"]);

/**
 * pathRules(name, entries) -> { refused: [{ path, why }], lockfile, rootPackageJson, paths }: entries are the changed
 * files, [{ path, mode }] (mode the new tree mode; "000000" for a deleted file, or undefined when it is not known, as
 * in GitHub's file list). Allowed: docs/products/<name>/** and products/<name>/**, plus the root package-lock.json,
 * which is reported (lockfile) for the dependency policy to decide. Anything else is refused: the root files, packages/**
 * (shared packages are not in this phase), .github/**, another product, and the names in NEVER_SEGMENTS anywhere.
 */
export function pathRules(name, entries) {
  const refused = [];
  let lockfile = false;
  let rootPackageJson = false;
  const paths = [];
  for (const e of entries) {
    const p = e && typeof e.path === "string" ? e.path : "";
    const show = clean(p, LIMITS.path);
    paths.push(p);
    if (!p || p.length > 300 || BAD_PATH.test(p) || p.startsWith("/") || p.split("/").some((s) => s === "" || s === "." || s === "..")) {
      refused.push({ path: show, why: "is not a plain repository path" });
      continue;
    }
    if (p === "package-lock.json") {
      lockfile = true;
      continue;
    }
    if (p === "package.json") rootPackageJson = true;
    const mine = p.startsWith(`docs/products/${name}/`) || p.startsWith(`products/${name}/`);
    if (!mine) {
      const why = p.startsWith("packages/") ? "is a shared package (shared packages are not shipped this way yet)" : p.startsWith(".github/") ? "is CI configuration" : !p.includes("/") ? "is a file at the repository root" : p.startsWith("docs/products/") || p.startsWith("products/") ? "belongs to another product" : "is outside the product's folders";
      refused.push({ path: show, why });
      continue;
    }
    const bad = p.split("/").find((s) => NEVER_SEGMENTS.has(s.toLowerCase()));
    if (bad) {
      refused.push({ path: show, why: `names ${clean(bad, 40)}, which a slice never changes` });
      continue;
    }
    if (e.mode !== undefined && e.mode !== "000000" && !FILE_MODES.has(e.mode)) refused.push({ path: show, why: e.mode === "120000" ? "is a symbolic link" : e.mode === "160000" ? "is a submodule" : `has the file mode ${clean(e.mode, 10)}` });
  }
  return { refused, lockfile, rootPackageJson, paths };
}

// ---------- what needs the Director ----------

const MIGRATION = [/(^|\/)migrations?\//i, /\.sql$/i, /\.prisma$/i, /(^|\/)drizzle\//i, /(^|\/)drizzle\.config\.[a-z]+$/i, /(^|\/)knexfile\.[a-z]+$/i, /(^|\/)schema\.(?:prisma|sql|graphql)$/i];
const DEPLOY = [/(^|\/)(?:Dockerfile|Containerfile)(?:\.[A-Za-z0-9_-]+)?$/, /\.dockerfile$/i, /(^|\/)\.dockerignore$/i, /(^|\/)(?:docker-)?compose(?:\.[A-Za-z0-9_-]+)?\.ya?ml$/i, /(^|\/)vercel\.json$/i, /(^|\/)fly\.toml$/i, /(^|\/)wrangler\.(?:toml|json|jsonc)$/i, /(^|\/)netlify\.toml$/i, /(^|\/)Procfile$/, /(^|\/)(?:app|render)\.ya?ml$/i, /(^|\/)deploy\//i];

/** directorPaths(paths) -> { migration: [path], deploy: [path] }: changed paths that need the Director before a merge. */
export function directorPaths(paths) {
  const out = { migration: [], deploy: [] };
  for (const p of paths) {
    if (MIGRATION.some((re) => re.test(p))) out.migration.push(p);
    else if (DEPLOY.some((re) => re.test(p))) out.deploy.push(p);
  }
  return out;
}

const DEP_FIELDS = ["dependencies", "devDependencies", "optionalDependencies", "peerDependencies"];
/**
 * newDependencies(before, after) -> [name]: the direct dependencies a package.json adds (in any of DEP_FIELDS).
 * before/after are the file's text, or null when it does not exist on that side. Text that is not a JSON object
 * counts as adding every name it could hold: "?" stands for it.
 */
export function newDependencies(before, after) {
  const parse = (t) => {
    if (t === null || t === undefined) return {};
    try {
      const o = JSON.parse(t);
      return o && typeof o === "object" && !Array.isArray(o) ? o : null;
    } catch {
      return null;
    }
  };
  const a = parse(before);
  const b = parse(after);
  if (b === null) return ["?"];
  const names = (o) => new Set(DEP_FIELDS.flatMap((f) => (o && o[f] && typeof o[f] === "object" && !Array.isArray(o[f]) ? Object.keys(o[f]) : [])));
  const had = names(a ?? {});
  return [...names(b)].filter((n) => !had.has(n)).sort();
}

/** isPackageJson(name, path): a package.json in the product's code folder (where a slice can add a dependency). */
export const isPackageJson = (name, p) => p.startsWith(`products/${name}/`) && p.split("/").at(-1) === "package.json";

// ---------- size ----------

/** sizeProblem(numstat) -> why the slice is too large, or null. numstat: [{ path, added, removed }] (binary: null). */
export function sizeProblem(numstat) {
  const counted = numstat.filter((f) => f.path !== "package-lock.json");
  const lines = counted.reduce((n, f) => n + (Number.isSafeInteger(f.added) ? f.added : 0) + (Number.isSafeInteger(f.removed) ? f.removed : 0), 0);
  if (counted.length > LIMITS.files || lines > LIMITS.lines) {
    return `the slice changes ${counted.length} files and ${lines} lines (the lockfile not counted); at most ${LIMITS.files} files and ${LIMITS.lines} lines go in one pull request. Split it: commit and ship a smaller part first, then the rest`;
  }
  return null;
}

// ---------- the secret scan of added lines ----------

// The one line shape the lockfile is full of that looks random to secretKind: an integrity hash.
const INTEGRITY = /^\s*"integrity":\s*"sha(?:1|256|384|512)-[A-Za-z0-9+/=]+",?\s*$/;

/**
 * addedSecrets(diff) -> [{ path, line, kind }]: every added line of a unified diff (git diff -U0) that looks like a
 * credential (lib/secret-shapes.js), with its file and line in the new version. The lockfile's integrity lines are
 * the only lines left out. The text of the line is never returned.
 */
export function addedSecrets(diff) {
  const out = [];
  let path = null;
  let line = 0;
  for (const raw of String(diff).split("\n")) {
    if (raw.startsWith("+++ ")) {
      const p = raw.slice(4);
      path = p === "/dev/null" ? null : p.replace(/^b\//, "");
      continue;
    }
    if (raw.startsWith("--- ")) continue;
    const h = /^@@ -\d+(?:,\d+)? \+(\d+)(?:,\d+)? @@/.exec(raw);
    if (h) {
      line = Number(h[1]);
      continue;
    }
    if (raw.startsWith("+")) {
      const text = raw.slice(1);
      const kind = path === "package-lock.json" && INTEGRITY.test(text) ? null : secretKind(text);
      if (kind) out.push({ path: clean(path ?? "?", LIMITS.path), line, kind });
      line += 1;
    }
  }
  return out;
}

// ---------- text from the agent and from models ----------

export class TextRefused extends Error {}

const CONTROL = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u061c\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]/g;
// Links, images, HTML and autolinks: the body of a pull request carries none from the agent.
const LINKISH = [/[a-z][a-z0-9+.-]*:\/\//i, /\bwww\./i, /\]\s*\(/, /<[^\s]/, /\bmailto:/i, /\bjavascript:/i, /\bdata:/i];

/**
 * cleanSummary(text) -> the agent's summary as it goes into the pull request body, or a TextRefused: line breaks as
 * LF, tabs as spaces, control, bidirectional and invisible characters removed, NFC; at most LIMITS.summary
 * characters; no link, image, HTML or address (refused, so nothing in the body points anywhere); no secret shape;
 * every "@" written as the full-width "＠" so no one is mentioned. Empty is allowed.
 */
export function cleanSummary(text) {
  const s = String(text ?? "").replace(/\r\n?/g, "\n").replace(/\t/g, " ").replace(CONTROL, "").normalize("NFC").replace(/[^\S\n]+$/gm, "").replace(/^\n+|\n+$/g, "");
  if ([...s].length > LIMITS.summary) throw new TextRefused(`the summary is ${[...s].length} characters; at most ${LIMITS.summary}`);
  if (LINKISH.some((re) => re.test(s))) throw new TextRefused("the summary holds a link, an address, an image or HTML; write it as plain text (file paths are fine)");
  const kind = secretKind(s);
  if (kind) throw new TextRefused(`the summary looks like it holds a secret (${kind}); leave it out`);
  return defang(s);
}

/** defang(text): text that cannot mention anyone or start a link on GitHub: "@" as "＠", "<" and ">" as "‹" and "›". */
export const defang = (s) => String(s).replaceAll("@", "\uff20").replaceAll("<", "\u2039").replaceAll(">", "\u203a");

/** one(text, max): one line of untrusted text: cleaned (lib/text.js), whitespace collapsed, cut to max. */
export const one = (s, max) => clean(String(s ?? "").replace(/\s+/g, " "), max).trim();
/** many(text, max): several lines of untrusted text: controls removed, at most max characters and 20 lines. */
export const many = (s, max) => String(s ?? "").replace(/\r\n?/g, "\n").replace(CONTROL, " ").split("\n").slice(0, 20).join("\n").slice(0, max).trim();

/**
 * cleanFinding(f) -> a stored finding: severity high|medium|low (any other severity counts as high: a finding the
 * harness cannot place never passes as a low), short cleaned title, body and path, line or null.
 */
export function cleanFinding(f) {
  const sev = ["high", "medium", "low"].includes(f && f.severity) ? f.severity : "high";
  const line = f && Number.isSafeInteger(f.line) && f.line > 0 ? f.line : null;
  return { severity: sev, path: one(f && f.path, LIMITS.path), line, title: one(f && f.title, LIMITS.title) || "(untitled)", body: many(f && f.body, LIMITS.body) };
}

// ---------- the pull request's fixed texts ----------

const words = (slug) => slug.replace(/-/g, " ");

/** prTitle(name, n, slug): "<name>: <NN> <slug in words>" (no agent text beyond the checked slug). */
export const prTitle = (name, n, slug) => `${name}: ${sliceNumber(n)} ${words(slug)}`;

export const ACCEPTED_MARK = "### Accepted low findings";

/**
 * prBody({ name, n, slug, summary, accepted }) -> the body: fixed text, the agent's cleaned summary marked as such,
 * and the low findings the harness accepted (cleaned and defanged), so a reader sees why they were resolved.
 */
export function prBody({ name, n, slug, summary = "", accepted = [] }) {
  const lines = [
    `Slice ${sliceNumber(n)} of the product ${name}: ${words(slug)}.`,
    "",
    "Pushed, reviewed and merged by `studio product pr` (the OneBit Studio harness). The Code Reviewer and a security review run on the exact head commit; the harness merges only when every required check is green, both reviews found nothing high or medium, and no one else left an open thread or asked for changes. Migrations, deploy configuration and new dependencies wait for the Product Director.",
    "",
    "### Summary from the Product Lead",
    "",
    summary ? summary : "(none given)",
  ];
  if (accepted.length) {
    lines.push("", ACCEPTED_MARK, "", "Low findings of the harness's reviews on the merged commit, accepted without a change:", "");
    for (const a of accepted.slice(0, LIMITS.acceptedLows)) lines.push(`- ${defang(one(a.kind, 20))}: ${defang(one(a.title, LIMITS.title))}${a.path ? ` (${defang(one(a.path, LIMITS.path))}${a.line ? `:${a.line}` : ""})` : ""}`);
  }
  return lines.join("\n");
}

/** mergeMessage({ name, n, slug, number }): the squash commit's message (fixed text: no commit message of the slice). */
export const mergeMessage = ({ name, n, slug }) => `Slice ${sliceNumber(n)} of ${name} (${words(slug)}), merged by studio product pr after its checks and the harness's reviews passed.`;
