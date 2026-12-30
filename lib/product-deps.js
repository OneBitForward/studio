// Dependency safety rules for product repositories (npm, lockfile v3, npm workspaces). Node built-ins only.
// Nothing here runs product code or npm: package.json, package-lock.json, .npmrc and
// .studio/dependencies.json are read as data.
//
//   checkPolicy(dir): offline.
//     - every locked package comes from https://registry.npmjs.org/ at the canonical tarball URL for its
//       real name and version, with one sha512 integrity hash; no git, http or file sources; links only to
//       declared workspaces; bundled packages are noted (the parent's hash covers them);
//     - a package that declares install scripts must be listed by exact name and version in
//       .studio/dependencies.json allowInstallScripts;
//     - root .npmrc sets ignore-scripts=true and min-release-age=14 (or more) (and should set update-notifier=false: a warning), no other registry, no
//       strict-ssl=false, no credentials (their values are never printed); no npm-shrinkwrap.json;
//     - package.json files (root and workspaces) use exact versions (or a sibling workspace), overrides too,
//       and agree with what package-lock.json records for them.
//   checkAge(dir, base): online. Package versions that are new compared with package-lock.json at the git
//     ref `base` must have been published at least 14 days ago, unless listed in .studio/dependencies.json
//     ageExceptions. Publish times come from the registry document of each package, on the fixed registry
//     host only, with bounded lookups, bytes and time. Anything that cannot be confirmed fails.
//
// Usage: node lib/product-deps.js --policy <repoDir>
//        node lib/product-deps.js --age <repoDir> --base <git ref>
// Prints `file: message` lines; exit 0 pass (or nothing to check), 1 a rule failed, 2 usage error or
// unreadable input. Text from the repository is cleaned before it is printed.
import { execFileSync } from "node:child_process";
import { lstatSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { EXACT_VERSION, REGISTRY, SHA512, isPackageName, packumentUrl, tarballUrl } from "./npm-registry.js";
import { clean } from "./text.js";

export const POLICY_FILE = ".studio/dependencies.json";
export const MIN_AGE_DAYS = 14;
const DAY_MS = 86_400_000;
export const AGE_LIMITS = Object.freeze({
  maxLookups: 500, // registry documents per run; more new versions than this fails (split the change)
  maxResponseBytes: 64 * 1024 * 1024, // one document (the largest real ones are tens of MB)
  maxTotalBytes: 1024 * 1024 * 1024,
  timeoutMs: 30_000, // per request
  deadlineMs: 10 * 60_000, // whole run
  concurrency: 6,
});
const MAX_BYTES = { lock: 64 * 1024 * 1024, json: 1024 * 1024, npmrc: 64 * 1024 };
const INSTALL_FIELDS = ["dependencies", "devDependencies", "optionalDependencies"];
const ALL_FIELDS = [...INSTALL_FIELDS, "peerDependencies"];
const LOCK = "package-lock.json";

// Unreadable input or a usage error: exit 2.
export class InputError extends Error {}

const q = (s, max = 80) => JSON.stringify(clean(s, max));
const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

// ---------- reading files ----------

// readText: a regular file inside `dir` (no symbolic link, real path inside the repository), at most `max`
// bytes. Missing and `optional` -> null. Error messages never include file contents.
function readText(dir, rel, max, { optional = false } = {}) {
  const p = join(dir, rel);
  let st;
  try {
    st = lstatSync(p);
  } catch (e) {
    if ((e.code === "ENOENT" || e.code === "ENOTDIR") && optional) return null;
    throw new InputError(`${rel}: cannot be read (${e.code === "ENOENT" ? "missing" : clean(e.code, 20)})`);
  }
  if (st.isSymbolicLink()) throw new InputError(`${rel}: is a symbolic link; it must be a regular file`);
  if (!st.isFile()) throw new InputError(`${rel}: is not a regular file`);
  if (st.size > max) throw new InputError(`${rel}: is larger than ${max} bytes`);
  let real;
  try {
    real = realpathSync(p);
  } catch (e) {
    throw new InputError(`${rel}: cannot be read (${clean(e.code, 20)})`);
  }
  if (!real.startsWith(realpathSync(dir) + sep)) throw new InputError(`${rel}: lies outside the repository (through a symbolic link)`);
  return readFileSync(p, "utf8");
}

function parseObject(text, rel) {
  let v;
  try {
    v = JSON.parse(text);
  } catch {
    throw new InputError(`${rel}: is not valid JSON`);
  }
  if (!isObj(v)) throw new InputError(`${rel}: must be a JSON object`);
  return v;
}

function readJson(dir, rel, max, opts) {
  const t = readText(dir, rel, max, opts);
  return t === null ? null : parseObject(t, rel);
}

function exists(p) {
  try {
    lstatSync(p);
    return true;
  } catch {
    return false;
  }
}

// ---------- .npmrc ----------

// The root .npmrc is not parsed the way npm reads it (quotes, escapes, ${ENV} expansion, sections, key
// normalisation are all ways to say something other than what a reader sees). Instead it must be in one
// strict form that means the same thing to npm and to this check: empty lines, comment lines starting with
// "#" or ";" in the first column, and `key=value` lines with a lower-case key and a value of plain
// characters only. Each key may appear once and must be on the allowlist below.
const NPMRC_LINE = /^([a-z][a-z-]*)=([A-Za-z0-9._:/@-]*)$/;
const BOOL = (v) => v === "true" || v === "false";
export const NPMRC_KEYS = Object.freeze({
  "ignore-scripts": (v) => v === "true",
  "min-release-age": (v) => /^\d{1,5}$/.test(v) && Number(v) >= MIN_AGE_DAYS,
  "save-exact": BOOL,
  // npm's own "a new npm version is available" check contacts the network after every command; the policy
  // wants it off, but only as a warning (see npmrcWarnings), so any boolean is accepted here.
  "update-notifier": BOOL,
  "engine-strict": BOOL,
  fund: BOOL,
  audit: BOOL,
  // keeping the lockfile on, in the format the policy reads
  "package-lock": (v) => v === "true",
  "lockfile-version": (v) => v === "3",
  registry: (v) => v === REGISTRY,
});
const NPMRC_EXPECT = {
  "ignore-scripts": "true",
  "min-release-age": `a whole number of days, at least ${MIN_AGE_DAYS}`,
  "package-lock": "true",
  "lockfile-version": "3",
  registry: REGISTRY,
};

// checkNpmrc(text) -> [message]. Messages name the line number and, for well-formed lines, the key; they
// never repeat a value or a malformed line (it could hold a credential).
export function checkNpmrc(text) {
  const problems = [];
  const seen = new Map();
  String(text).split("\n").forEach((raw, i) => {
    const n = i + 1;
    const line = raw.endsWith("\r") ? raw.slice(0, -1) : raw;
    if (line === "" || line[0] === "#" || line[0] === ";") return;
    const m = NPMRC_LINE.exec(line);
    if (!m) {
      problems.push(`line ${n}: not a plain key=value line (lower-case key, "=", then only letters, digits and . _ : / @ -; no spaces, quotes, $, backslashes, brackets or sections); content not shown`);
      return;
    }
    const [, key, value] = m;
    if (seen.has(key)) {
      problems.push(`line ${n}: ${key} is set again (first on line ${seen.get(key)}); each key may appear once`);
      return;
    }
    seen.set(key, n);
    if (!Object.hasOwn(NPMRC_KEYS, key)) {
      problems.push(`line ${n}: ${key} is not an allowed setting (allowed: ${Object.keys(NPMRC_KEYS).join(", ")})`);
      return;
    }
    if (!NPMRC_KEYS[key](value)) problems.push(`line ${n}: ${key} must be ${NPMRC_EXPECT[key] ?? "true or false"} (value not shown)`);
  });
  if (!seen.has("ignore-scripts")) problems.push("ignore-scripts=true is missing");
  if (!seen.has("min-release-age")) problems.push(`min-release-age=${MIN_AGE_DAYS} is missing`);
  return problems;
}

// The one npm setting the policy recommends but does not enforce, so existing repositories keep passing.
export const UPDATE_NOTIFIER_LINE = "update-notifier=false";

// updateNotifierState(text) -> "ok" (update-notifier=false), "other" (the key is there with another value, so
// the line must be replaced: a second line would be a duplicate key) or "absent".
export function updateNotifierState(text) {
  const lines = String(text).split("\n").map((l) => (l.endsWith("\r") ? l.slice(0, -1) : l));
  if (lines.includes(UPDATE_NOTIFIER_LINE)) return "ok";
  return lines.some((l) => l.startsWith("update-notifier=")) ? "other" : "absent";
}

// updateNotifierAdvice(state) -> the fix sentence for "other" and "absent".
export function updateNotifierAdvice(state) {
  return state === "other" ? `replace the existing update-notifier line in .npmrc with ${UPDATE_NOTIFIER_LINE} (do not add a second one: each key may appear once)` : `add the line ${UPDATE_NOTIFIER_LINE} to .npmrc`;
}

// npmrcWarnings(text) -> [message]. Warnings, never failures: a missing or different update-notifier setting.
export function npmrcWarnings(text) {
  const state = updateNotifierState(text);
  if (state === "ok") return [];
  return [`${UPDATE_NOTIFIER_LINE} is ${state === "other" ? "not set" : "missing"} (npm would check for a new npm version and contact the network after every command); ${updateNotifierAdvice(state)}`];
}

// ---------- .studio/dependencies.json ----------

const DATE = /^(\d{4})-(\d{2})-(\d{2})$/;
function validDate(s, now) {
  const m = DATE.exec(typeof s === "string" ? s : "");
  if (!m) return false;
  const t = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  const d = new Date(t);
  return d.getUTCFullYear() === Number(m[1]) && d.getUTCMonth() === Number(m[2]) - 1 && t <= now + DAY_MS;
}

// loadConfig(dir, now) -> { allowInstallScripts: Map, ageExceptions: Map, problems: [message] }
// Maps are keyed by "name@version". A missing file means both lists are empty.
export function loadConfig(dir, now = Date.now()) {
  const lists = { allowInstallScripts: new Map(), ageExceptions: new Map() };
  const problems = [];
  const data = readJson(dir, POLICY_FILE, MAX_BYTES.json, { optional: true });
  if (!data) return { ...lists, problems };
  for (const k of Object.keys(data)) if (!Object.hasOwn(lists, k) && k !== "$comment") problems.push(`unknown key ${q(k, 40)} (allowed: allowInstallScripts, ageExceptions)`);
  for (const list of Object.keys(lists)) {
    if (!Object.hasOwn(data, list)) continue;
    const v = data[list];
    if (!Array.isArray(v)) {
      problems.push(`${list} must be a list`);
      continue;
    }
    v.forEach((a, i) => {
      const where = `${list}[${i}]`;
      const before = problems.length;
      if (!isObj(a)) return problems.push(`${where}: must be an object with name, version, reason, approvedBy and approved`);
      if (!isPackageName(a.name)) problems.push(`${where}: needs a valid package name`);
      if (typeof a.version !== "string" || !EXACT_VERSION.test(a.version)) problems.push(`${where}: needs an exact version`);
      if (typeof a.reason !== "string" || a.reason.trim().length < 10) problems.push(`${where}: needs a reason (at least 10 characters)`);
      if (a.approvedBy !== "Product Director") problems.push(`${where}: approvedBy must be "Product Director"`);
      if (!validDate(a.approved, now)) problems.push(`${where}: needs the approval date (YYYY-MM-DD, not in the future)`);
      for (const k of Object.keys(a)) if (!["name", "version", "reason", "approvedBy", "approved"].includes(k)) problems.push(`${where}: unknown key ${q(k, 40)}`);
      if (problems.length !== before) return;
      const id = `${a.name}@${a.version}`;
      if (lists[list].has(id)) problems.push(`${where}: ${clean(id)} is listed twice`);
      lists[list].set(id, a);
    });
  }
  return { ...lists, problems };
}

// ---------- workspaces ----------

// parseWorkspaces(value) -> { patterns: [string], problems }. Supported: literal folders and at most one "*"
// per path segment ("packages/*", "apps/web-*"). Not supported (fails): "**", a second "*" in a segment,
// "!", "?", "[", "{", "..", leading dots. At most 100 patterns of at most 200 characters.
export const WORKSPACE_LIMITS = Object.freeze({ maxPatterns: 100, maxLength: 200 });
export function parseWorkspaces(value) {
  const problems = [];
  if (value === undefined) return { patterns: [], problems };
  const list = Array.isArray(value) ? value : isObj(value) && Array.isArray(value.packages) ? value.packages : null;
  if (!list) return { patterns: [], problems: ["workspaces must be a list of folders"] };
  if (list.length > WORKSPACE_LIMITS.maxPatterns) return { patterns: [], problems: [`workspaces has more than ${WORKSPACE_LIMITS.maxPatterns} entries`] };
  const patterns = [];
  for (const p of list) {
    const s = typeof p === "string" && p.length <= WORKSPACE_LIMITS.maxLength ? p.replace(/^\.\//, "").replace(/\/+$/, "") : "";
    const parts = s.split("/");
    if (!s || /[!?[\]{}()|+\\]/.test(s) || s.startsWith("/") || parts.some((x) => !x || x === "." || x === ".." || x.startsWith(".") || x.indexOf("*") !== x.lastIndexOf("*"))) {
      problems.push(`workspaces entry ${q(p)} is not supported (folders inside the repository, at most one * per segment, at most ${WORKSPACE_LIMITS.maxLength} characters)`);
    } else patterns.push(s);
  }
  return { patterns, problems };
}

// One path segment against one pattern segment with at most one "*": a prefix and suffix check, linear in
// the length of the name. Dot folders never match a "*".
function segmentMatches(pattern, name) {
  const star = pattern.indexOf("*");
  if (star < 0) return pattern === name;
  if (name.startsWith(".")) return false;
  const pre = pattern.slice(0, star);
  const post = pattern.slice(star + 1);
  return name.length >= pre.length + post.length && name.startsWith(pre) && name.endsWith(post);
}

export function matchesWorkspace(path, patterns) {
  const parts = path.split("/");
  return patterns.some((p) => {
    const segs = p.split("/");
    return segs.length === parts.length && segs.every((seg, i) => segmentMatches(seg, parts[i]));
  });
}

// The workspace folders on disk (with a package.json) that the patterns name. No symbolic links, no dot
// folders, no node_modules.
function workspaceDirs(dir, patterns) {
  const found = new Set();
  for (const p of patterns) {
    let level = [""];
    for (const seg of p.split("/")) {
      const next = [];
      for (const base of level) {
        if (!seg.includes("*")) {
          next.push(base ? `${base}/${seg}` : seg);
          continue;
        }
        let names = [];
        try {
          names = readdirSync(join(dir, base), { withFileTypes: true });
        } catch {
          names = [];
        }
        for (const d of names) if (d.isDirectory() && d.name !== "node_modules" && segmentMatches(seg, d.name)) next.push(base ? `${base}/${d.name}` : d.name);
      }
      level = next;
    }
    for (const w of level) {
      try {
        if (lstatSync(join(dir, w, "package.json")).isFile()) found.add(w);
      } catch {
        /* not a workspace folder */
      }
    }
  }
  return [...found].sort();
}

// ---------- package-lock.json keys ----------

const FOLDER_PART = /^[A-Za-z0-9_@+-][A-Za-z0-9._@+-]*$/;

// parseKey(key) -> { kind: "root" } | { kind: "workspace", path } |
//   { kind: "package", prefix, name, depth, parentKey } | { kind: "bad", why }
export function parseKey(key) {
  if (key === "") return { kind: "root" };
  if (typeof key !== "string" || key.length > 1000) return { kind: "bad", why: "the entry name is too long" };
  const parts = key.split("/");
  const first = parts.indexOf("node_modules");
  const folder = first < 0 ? parts : parts.slice(0, first);
  if (folder.some((p) => !FOLDER_PART.test(p))) return { kind: "bad", why: "not a package path inside the repository" };
  if (first < 0) return { kind: "workspace", path: key };
  const chain = [];
  let i = first;
  while (i < parts.length) {
    if (parts[i] !== "node_modules" || parts[i + 1] === undefined) return { kind: "bad", why: "not a node_modules package path" };
    let name = parts[i + 1];
    i += 2;
    if (name.startsWith("@")) {
      if (parts[i] === undefined) return { kind: "bad", why: "a scope without a package name" };
      name = `${name}/${parts[i]}`;
      i += 1;
    }
    if (!isPackageName(name)) return { kind: "bad", why: "not a valid package name" };
    chain.push(name);
  }
  const name = chain.at(-1);
  const prefix = folder.join("/");
  const parentKey = chain.length > 1 ? key.slice(0, key.length - `/node_modules/${name}`.length) : prefix;
  return { kind: "package", prefix, name, depth: chain.length, parentKey };
}

// registryPackages(lock) -> { list: [{ key, name, version }], bad: [{ key, why }] }: the packages npm
// downloads from the registry (no links, no bundled copies, no workspace folders).
export function registryPackages(lock) {
  const list = [];
  const bad = [];
  for (const [key, e] of Object.entries(isObj(lock?.packages) ? lock.packages : {})) {
    const k = parseKey(key);
    if (k.kind === "bad") bad.push({ key, why: k.why });
    if (k.kind !== "package" || !isObj(e) || e.link || e.inBundle) continue;
    const name = e.name ?? k.name;
    if (!isPackageName(name) || typeof e.version !== "string" || !EXACT_VERSION.test(e.version)) bad.push({ key, why: "no valid name and exact version" });
    else list.push({ key, name, version: e.version });
  }
  return { list, bad };
}

// ---------- package.json specs ----------

const RANGE_TOKEN = /^(?:[<>]=?|=|\^|~)?v?(?:0|[1-9]\d*|[xX*])(?:\.(?:0|[1-9]\d*|[xX*])){0,2}(?:-[0-9A-Za-z.-]+)?$/;
// A peer dependency is a constraint the consumer satisfies, so a semver range is allowed there, but never a
// tag, URL, path, git or alias spec.
function isSemverRange(spec) {
  if (spec === "" || spec === "*") return true;
  return spec.split("||").every((alt) => {
    const toks = alt.trim().split(/\s+/);
    return toks.length > 0 && toks.every((t, i) => RANGE_TOKEN.test(t) || (t === "-" && i > 0 && i < toks.length - 1));
  });
}

function checkSpecs(pkg, file, wsNames, problems) {
  for (const field of ALL_FIELDS) {
    const deps = pkg[field];
    if (deps === undefined) continue;
    if (!isObj(deps)) {
      problems.push({ file, message: `${field} must be an object` });
      continue;
    }
    const bad = [];
    for (const [name, spec] of Object.entries(deps)) {
      if (!isPackageName(name)) {
        bad.push(`${q(name, 60)} (not a valid package name)`);
        continue;
      }
      if (typeof spec !== "string") {
        bad.push(`${clean(name, 100)} (not a string)`);
        continue;
      }
      if (EXACT_VERSION.test(spec)) continue;
      if (wsNames.has(name) && spec === "*") continue;
      if (field === "peerDependencies" && isSemverRange(spec)) continue;
      bad.push(`${clean(name, 100)} ${q(spec)}`);
    }
    if (bad.length) problems.push({ file, message: `${field}: not an exact version${field === "peerDependencies" ? " or semver range" : ""}: ${bad.slice(0, 20).join(", ")}${bad.length > 20 ? `, and ${bad.length - 20} more` : ""}` });
  }
}

// overrides: values are exact versions or "$name" of a root dependency; nested objects are walked.
function checkOverrides(pkg, file, problems) {
  if (pkg.overrides === undefined) return;
  const rootDeps = new Set(INSTALL_FIELDS.flatMap((f) => (isObj(pkg[f]) ? Object.keys(pkg[f]) : [])));
  const bad = [];
  const walk = (obj, path, depth) => {
    if (!isObj(obj) || depth > 20) return bad.push(`${path || "overrides"} (must be an object)`);
    for (const [k, v] of Object.entries(obj)) {
      const at = `${path}${path ? " > " : ""}${clean(k, 80)}`;
      const name = k === "." ? "." : k.replace(/^(@?[^@]+)@.*$/, "$1");
      if (name !== "." && !isPackageName(name)) bad.push(`${at} (not a package name)`);
      else if (typeof v === "string") {
        if (!(EXACT_VERSION.test(v) || (/^\$/.test(v) && rootDeps.has(v.slice(1))))) bad.push(`${at} ${q(v)}`);
      } else walk(v, at, depth + 1);
    }
  };
  walk(pkg.overrides, "", 0);
  if (bad.length) problems.push({ file, message: `overrides: only exact versions or "$name" of a root dependency are allowed: ${bad.slice(0, 20).join(", ")}${bad.length > 20 ? `, and ${bad.length - 20} more` : ""}` });
}

const depsOf = (o, f) => (isObj(o?.[f]) ? o[f] : {});

// package.json and the lockfile entry for it must record the same dependency maps.
function compareWithLock(pkg, entry, file, lockWhere, problems) {
  for (const f of ALL_FIELDS) {
    const a = depsOf(pkg, f);
    const b = depsOf(entry, f);
    const diff = [];
    for (const n of new Set([...Object.keys(a), ...Object.keys(b)])) {
      if (!Object.hasOwn(b, n)) diff.push(`${clean(n, 100)} is not in ${LOCK}`);
      else if (!Object.hasOwn(a, n)) diff.push(`${clean(n, 100)} is only in ${LOCK}`);
      else if (a[n] !== b[n]) diff.push(`${clean(n, 100)} is ${q(a[n])} here but ${q(b[n])} in ${LOCK}`);
    }
    if (diff.length) problems.push({ file, message: `${f} disagree with ${lockWhere}: ${diff.slice(0, 10).join("; ")}${diff.length > 10 ? `; and ${diff.length - 10} more` : ""} (update the lockfile)` });
  }
}

// ---------- the policy ----------

// Files of other package managers: their lockfiles and settings would let a different tool install
// something this policy never read.
export const OTHER_MANAGERS = [
  "yarn.lock", ".yarnrc", ".yarnrc.yml", ".yarn", ".pnp.cjs", ".pnp.loader.mjs", "yarn.config.cjs",
  "pnpm-lock.yaml", "pnpm-workspace.yaml", ".pnpmfile.cjs",
  "bun.lock", "bun.lockb", "bunfig.toml",
  "deno.json", "deno.jsonc", "deno.lock",
];
// package.json fields other tools read to change what gets installed
const FOREIGN_FIELDS = ["pnpm", "resolutions"];

function checkPackageManager(pkg, file, problems) {
  for (const f of FOREIGN_FIELDS) if (Object.hasOwn(pkg, f)) problems.push({ file, message: `the ${f} field belongs to another package manager; remove it (npm uses overrides)` });
  if (!Object.hasOwn(pkg, "packageManager")) return;
  const v = pkg.packageManager;
  if (typeof v !== "string" || !v.startsWith("npm@") || !EXACT_VERSION.test(v.slice(4))) problems.push({ file, message: `packageManager must be npm@<exact version> (found ${q(v)})` });
}

// A bundled entry must sit below an installed package whose entry declares it in bundleDependencies (npm
// records the list there): the name directly below that package must be on its list. Bundled packages of
// bundled packages inherit it. `bundleDependencies: true` (bundle every dependency) counts for names in
// that package's dependencies.
function bundleRoot(packages, key) {
  let child = key;
  for (let i = 0; i < 100; i++) {
    const c = parseKey(child);
    if (c.kind !== "package" || c.depth < 2) return false;
    const e = Object.hasOwn(packages, c.parentKey) ? packages[c.parentKey] : null;
    if (!isObj(e) || e.link || parseKey(c.parentKey).kind !== "package") return false;
    if (e.inBundle === true) {
      child = c.parentKey;
      continue;
    }
    const decl = e.bundleDependencies;
    if (Array.isArray(decl)) return decl.includes(c.name);
    return decl === true && [...INSTALL_FIELDS].some((f) => isObj(e[f]) && Object.hasOwn(e[f], c.name));
  }
  return false;
}

// The first symbolic link (or missing folder) on the way to a workspace folder, or "".
function symlinkOnPath(dir, path) {
  const parts = path.split("/");
  for (let i = 1; i <= parts.length; i++) {
    const rel = parts.slice(0, i).join("/");
    try {
      if (lstatSync(join(dir, rel)).isSymbolicLink()) return rel;
    } catch {
      return "";
    }
  }
  return "";
}

// Every .npmrc below the root, found by a bounded walk that does not follow symbolic links and skips
// node_modules, .git and the studio scripts' own checkout (.studio-ci at the root, which the CI job refuses
// in a product repository). Too many entries is reported, never a silent pass.
export const WALK_LIMITS = Object.freeze({ maxEntries: 200_000, maxDepth: 40 });
// walkRepo(dir, visit): calls visit(path, dirent, rel) for every entry below dir (node_modules and .git folders are
// visited, not entered; nor is .studio-ci at the root). Throws InputError past WALK_LIMITS.
export function walkRepo(dir, visit) {
  let entries = 0;
  const walk = (rel, depth) => {
    let list;
    try {
      list = readdirSync(join(dir, rel), { withFileTypes: true });
    } catch {
      return;
    }
    for (const d of list) {
      if (++entries > WALK_LIMITS.maxEntries) throw new InputError(`the repository has more than ${WALK_LIMITS.maxEntries} files and folders outside node_modules; not every one could be checked`);
      const path = rel ? `${rel}/${d.name}` : d.name;
      visit(path, d, rel);
      if (!d.isDirectory() || d.name === "node_modules" || d.name === ".git" || (!rel && d.name === ".studio-ci")) continue;
      if (depth >= WALK_LIMITS.maxDepth) throw new InputError(`folders nested deeper than ${WALK_LIMITS.maxDepth} levels; not every one could be checked`);
      walk(path, depth + 1);
    }
  };
  walk("", 0);
}
function nestedNpmrc(dir) {
  const found = [];
  // any spelling: on a case-insensitive file system ".NPMRC" is the same file
  walkRepo(dir, (path, d, rel) => {
    if (d.name.toLowerCase() === ".npmrc" && (rel || d.name !== ".npmrc")) found.push(path);
  });
  return found.sort();
}

const hasDeclaredDeps = (pkg) => !!pkg && (ALL_FIELDS.some((f) => isObj(pkg[f]) && Object.keys(pkg[f]).length > 0) || pkg.workspaces !== undefined || pkg.overrides !== undefined);

// checkPolicy(dir) -> { ok, skipped, problems: [{file, message}], notes: [{file, message}], count }.
// Throws InputError for unreadable input.
export function checkPolicy(dir, { now = Date.now() } = {}) {
  const problems = [];
  const notes = [];
  const fail = (file, message) => problems.push({ file, message });
  const pkg = readJson(dir, "package.json", MAX_BYTES.json, { optional: true });
  const lock = readJson(dir, LOCK, MAX_BYTES.lock, { optional: true });
  if (exists(join(dir, "npm-shrinkwrap.json"))) fail("npm-shrinkwrap.json", `npm would install from this file instead of ${LOCK}; remove it`);
  if (!lock) {
    if (!hasDeclaredDeps(pkg) && !problems.length) return { ok: true, skipped: true, problems, notes, count: 0 };
    if (hasDeclaredDeps(pkg)) fail(LOCK, "missing; package.json declares dependencies, so a committed lockfile is required (lockfile-only installs)");
    return { ok: false, skipped: false, problems, notes, count: 0 };
  }
  if (!pkg) fail("package.json", `missing next to ${LOCK}`);
  for (const rel of nestedNpmrc(dir)) fail(rel, rel.includes("/") ? "only the root .npmrc is allowed; npm can read this one when run in that folder, so remove it" : "only a root file named exactly .npmrc is allowed; another spelling can be the same file on a case-insensitive disk, so remove it");
  const npmrc = readText(dir, ".npmrc", MAX_BYTES.npmrc, { optional: true });
  if (npmrc === null) fail(".npmrc", `missing; it must contain ignore-scripts=true and min-release-age=${MIN_AGE_DAYS}`);
  else {
    for (const m of checkNpmrc(npmrc)) fail(".npmrc", m);
    for (const m of npmrcWarnings(npmrc)) notes.push({ file: ".npmrc", message: `warning: ${m}` });
  }
  const cfg = loadConfig(dir, now);
  for (const m of cfg.problems) fail(POLICY_FILE, m);

  if (lock.lockfileVersion !== 3) fail(LOCK, "must be lockfileVersion 3 (npm 9 or later)");
  if (lock.dependencies !== undefined) fail(LOCK, "has a top-level dependencies section (lockfile v1/v2 data); regenerate it as lockfileVersion 3");
  const packages = lock.packages;
  if (!isObj(packages) || !isObj(packages[""])) {
    fail(LOCK, 'needs a packages object with the root entry ""');
    return { ok: false, skipped: false, problems, notes, count: 0 };
  }
  const ws = parseWorkspaces(pkg?.workspaces);
  for (const m of ws.problems) fail("package.json", m);

  // Workspace folders first: links and nested entries are judged against them.
  const workspaces = new Map(); // path -> lock entry
  const parsed = new Map();
  for (const [key, e] of Object.entries(packages)) {
    const k = parseKey(key);
    parsed.set(key, k);
    if (k.kind === "bad") fail(LOCK, `${q(key, 120)}: ${k.why}`);
    else if (k.kind === "workspace") {
      if (!matchesWorkspace(k.path, ws.patterns)) fail(LOCK, `${q(key, 120)}: a local folder that package.json does not declare as a workspace`);
      else if (!isObj(e)) fail(LOCK, `${q(key, 120)}: entry must be an object`);
      else {
        if (e.resolved !== undefined || e.link !== undefined || e.integrity !== undefined) fail(LOCK, `${q(key, 120)}: a workspace folder must not have resolved, link or integrity`);
        workspaces.set(k.path, e);
      }
    }
  }
  const wsName = (path) => {
    const e = workspaces.get(path);
    return typeof e?.name === "string" ? e.name : path.split("/").at(-1);
  };
  const wsNames = new Map([...workspaces.keys()].map((p) => [wsName(p), p]));

  let count = 0;
  let bundled = 0;
  const aliases = [];
  const scriptsSeen = new Set();
  const lockedIds = new Set();
  for (const [key, e] of Object.entries(packages)) {
    const k = parsed.get(key);
    if (k.kind !== "package") continue;
    const at = q(key, 160);
    if (!isObj(e)) {
      fail(LOCK, `${at}: entry must be an object`);
      continue;
    }
    if (k.prefix && !workspaces.has(k.prefix)) fail(LOCK, `${at}: lies inside ${q(k.prefix)}, which is not a declared workspace`);
    if (e.link !== undefined && e.link !== false) {
      if (e.link !== true || typeof e.resolved !== "string" || !workspaces.has(e.resolved)) {
        fail(LOCK, `${at}: is a link to ${q(e.resolved)}; links are only allowed to declared workspaces`);
      } else if (wsName(e.resolved) !== k.name) {
        fail(LOCK, `${at}: links to workspace ${q(e.resolved)}, whose package is named ${q(wsName(e.resolved))}`);
      }
      continue;
    }
    const name = e.name ?? k.name;
    if (!isPackageName(name)) {
      fail(LOCK, `${at}: the real package name ${q(name)} is not valid`);
      continue;
    }
    if (name !== k.name) aliases.push(`${clean(k.name, 100)} is ${clean(name, 100)}`);
    if (typeof e.version !== "string" || !EXACT_VERSION.test(e.version)) {
      fail(LOCK, `${at}: needs an exact version`);
      continue;
    }
    const id = `${name}@${e.version}`;
    lockedIds.add(id);
    if (e.hasInstallScript !== undefined && e.hasInstallScript !== false) {
      scriptsSeen.add(id);
      if (!cfg.allowInstallScripts.has(id)) fail(LOCK, `${at}: ${clean(id)} has install scripts and is not listed in ${POLICY_FILE} allowInstallScripts (exact name and version, with reason and approval)`);
    }
    if (e.inBundle !== undefined && e.inBundle !== false) {
      if (e.inBundle !== true || !bundleRoot(packages, key)) fail(LOCK, `${at}: is marked as bundled but is not inside an installed package that lists it in bundleDependencies`);
      else bundled++;
      if (e.resolved === undefined && e.integrity === undefined) continue;
    }
    count++;
    if (typeof e.resolved !== "string" || !e.resolved.startsWith(REGISTRY)) fail(LOCK, `${at}: must be resolved from ${REGISTRY} (found ${q(e.resolved ?? "nothing", 100)}; git, http and file sources are not allowed)`);
    else if (e.resolved !== tarballUrl(name, e.version)) fail(LOCK, `${at}: resolved URL must be exactly ${clean(tarballUrl(name, e.version), 300)}`);
    if (typeof e.integrity !== "string" || !SHA512.test(e.integrity)) fail(LOCK, `${at}: needs exactly one sha512 integrity hash`);
  }
  for (const [id] of cfg.ageExceptions) if (!lockedIds.has(id)) fail(POLICY_FILE, `ageExceptions lists ${clean(id)}, which is not in ${LOCK}; remove it`);
  for (const [id] of cfg.allowInstallScripts) if (!scriptsSeen.has(id)) fail(POLICY_FILE, `allowInstallScripts lists ${clean(id)}, which no locked package with install scripts uses; remove it`);
  if (bundled) notes.push({ file: LOCK, message: `${bundled} bundled package(s) ship inside their parent's tarball; the parent's sha512 hash covers them, and their install scripts are checked like any other` });
  if (aliases.length) notes.push({ file: LOCK, message: `aliased packages (checked under their real names): ${aliases.slice(0, 10).join(", ")}${aliases.length > 10 ? `, and ${aliases.length - 10} more` : ""}` });

  // package.json files: exact specs, and the same dependency maps as the lockfile records.
  if (pkg) {
    checkSpecs(pkg, "package.json", wsNames, problems);
    checkOverrides(pkg, "package.json", problems);
    compareWithLock(pkg, packages[""], "package.json", `${LOCK} packages[""]`, problems);
    const lockWs = parseWorkspaces(packages[""].workspaces);
    if (JSON.stringify(lockWs.patterns) !== JSON.stringify(ws.patterns)) fail("package.json", `workspaces disagree with ${LOCK} packages[""] (update the lockfile)`);
    checkResolution(pkg, "", packages, workspaces, wsName, problems, "package.json");
  }
  for (const folder of ["", ...new Set([...workspaces.keys(), ...workspaceDirs(dir, ws.patterns)])]) {
    for (const f of OTHER_MANAGERS) if (exists(join(dir, folder, f))) fail(folder ? `${folder}/${f}` : f, "belongs to another package manager; this repository installs with npm from package-lock.json only, so remove it");
    if (folder && exists(join(dir, folder, "npm-shrinkwrap.json"))) fail(`${folder}/npm-shrinkwrap.json`, `npm would install from this file instead of ${LOCK}; remove it`);
  }
  if (pkg) checkPackageManager(pkg, "package.json", problems);
  for (const path of workspaceDirs(dir, ws.patterns)) if (!workspaces.has(path)) fail(`${path}/package.json`, `this workspace is not in ${LOCK} (update the lockfile)`);
  for (const [path, entry] of workspaces) {
    const file = `${path}/package.json`;
    const linked = symlinkOnPath(dir, path);
    if (linked) {
      fail(linked, "is a symbolic link on a workspace path; workspaces must be real folders inside the repository");
      continue;
    }
    const wpkg = readJson(dir, file, MAX_BYTES.json, { optional: true });
    if (!wpkg) {
      fail(file, `missing; ${LOCK} lists ${q(path)} as a workspace`);
      continue;
    }
    if (wpkg.name !== wsName(path)) fail(file, `name ${q(wpkg.name)} disagrees with ${LOCK}, which records ${q(wsName(path))}`);
    checkSpecs(wpkg, file, wsNames, problems);
    checkPackageManager(wpkg, file, problems);
    compareWithLock(wpkg, entry, file, `${LOCK} ${q(path)}`, problems);
    checkResolution(wpkg, path, packages, workspaces, wsName, problems, file);
  }
  return { ok: problems.length === 0, skipped: false, problems, notes, count };
}

// Each exact dependency of a package.json must resolve, the way Node finds it, to a lockfile entry of that
// exact version (or the sibling workspace), so the lockfile cannot quietly install something else under
// the declared name.
function checkResolution(pkg, prefix, packages, workspaces, wsName, problems, file) {
  for (const f of INSTALL_FIELDS) {
    for (const [name, spec] of Object.entries(depsOf(pkg, f))) {
      if (!isPackageName(name) || typeof spec !== "string") continue;
      const keys = [prefix ? `${prefix}/node_modules/${name}` : null, `node_modules/${name}`].filter(Boolean);
      const key = keys.find((k) => Object.hasOwn(packages, k) && isObj(packages[k]));
      if (!key) {
        // npm 11 records every declared dependency, optional ones too: a platform-specific package that is
        // not installed on this machine still has its entry, marked optional with its os and cpu.
        problems.push({ file, message: `${f}: ${clean(name, 100)} has no entry in ${LOCK} (update the lockfile)` });
        continue;
      }
      const e = packages[key];
      if (e.link === true) {
        const wsVersion = workspaces.get(e.resolved)?.version;
        if (wsName(e.resolved) !== name || (spec !== "*" && spec !== wsVersion)) problems.push({ file, message: `${f}: ${clean(name, 100)} ${q(spec)} resolves to the workspace ${q(e.resolved)} at ${q(wsVersion ?? "no version")}` });
      } else if (!EXACT_VERSION.test(spec)) {
        // "*" is only allowed for a sibling workspace, so it must resolve to the link to that workspace
        problems.push({ file, message: `${f}: ${clean(name, 100)} ${q(spec)} must resolve to the link to the workspace of that name, but ${q(key, 120)} in ${LOCK} is a registry package` });
      } else if ((e.name ?? name) !== name) {
        problems.push({ file, message: `${f}: ${clean(name, 100)} resolves to ${q(key, 120)}, which is the package ${q(e.name)} (an alias)` });
      } else if (e.version !== spec) {
        problems.push({ file, message: `${f}: ${clean(name, 100)} is ${q(spec)} but ${q(key, 120)} in ${LOCK} is ${q(e.version)}` });
      }
    }
  }
}

// ---------- version age ----------

const REF = /^(?!.*\.\.)(?!.*@\{)[A-Za-z0-9][A-Za-z0-9._/^~-]{0,199}$/;

function gitRun(dir, args, maxBuffer = MAX_BYTES.lock) {
  return execFileSync("git", ["-C", dir, "-c", "core.quotePath=false", ...args], { encoding: "utf8", maxBuffer, stdio: ["ignore", "pipe", "ignore"], timeout: 60_000 });
}

// The lockfile at `ref`, or null when the commit has no package-lock.json. A bad ref throws InputError.
export function lockAtRef(dir, ref, git = gitRun) {
  if (typeof ref !== "string" || !REF.test(ref)) throw new InputError(`--base: ${q(ref)} is not a plain git ref or commit`);
  let commit;
  try {
    commit = git(dir, ["rev-parse", "--verify", "--quiet", "--end-of-options", `${ref}^{commit}`]).trim();
  } catch {
    throw new InputError(`--base: ${q(ref)} is not a commit in this repository (fetch it first)`);
  }
  if (!/^[0-9a-f]{40,64}$/.test(commit)) throw new InputError(`--base: ${q(ref)} did not resolve to a commit`);
  const step = (args, what) => {
    try {
      return git(dir, args);
    } catch {
      throw new InputError(`${LOCK} at ${q(ref)} could not be read (${what})`);
    }
  };
  const entry = step(["ls-tree", "-z", commit, "--", LOCK], "listing failed");
  if (!entry) return null;
  const m = /^(\d{6}) blob ([0-9a-f]{40,64})\t/.exec(entry);
  if (!m || m[1] === "120000") throw new InputError(`${LOCK} at ${q(ref)} is not a regular file`);
  const size = Number(step(["cat-file", "-s", m[2]], "size unknown").trim());
  if (!Number.isSafeInteger(size) || size > MAX_BYTES.lock) throw new InputError(`${LOCK} at ${q(ref)} is larger than ${MAX_BYTES.lock} bytes`);
  return step(["cat-file", "blob", m[2]], "too large or unreadable");
}

// A full ISO-8601 UTC timestamp as the registry writes it (2026-12-29T12:00:00.000Z), as milliseconds; NaN
// for anything else, including dates that do not exist (2026-02-30).
const ISO_UTC = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d{1,9})?Z$/;
export function isoTime(s) {
  const m = typeof s === "string" ? ISO_UTC.exec(s) : null;
  if (!m) return NaN;
  const [y, mo, d, h, mi, se] = m.slice(1).map(Number);
  const t = Date.UTC(y, mo - 1, d, h, mi, se);
  const back = new Date(t);
  if (back.getUTCFullYear() !== y || back.getUTCMonth() !== mo - 1 || back.getUTCDate() !== d || back.getUTCHours() !== h || back.getUTCMinutes() !== mi || back.getUTCSeconds() !== se) return NaN;
  return Date.parse(s);
}

// One registry document, read with byte caps and no redirects. Returns the parsed object or throws an
// Error whose message is safe to print.
async function fetchPackument(name, { fetchFn, signal, limits, budget }) {
  const url = packumentUrl(name);
  let res;
  try {
    res = await fetchFn(url, { redirect: "manual", signal: AbortSignal.any([signal, AbortSignal.timeout(limits.timeoutMs)]), headers: { accept: "application/json" } });
  } catch (e) {
    throw new Error(e?.name === "TimeoutError" || e?.name === "AbortError" ? "the registry did not answer in time" : "the registry could not be reached");
  }
  if (res.status >= 300 && res.status < 400) throw new Error(`the registry answered with a redirect (HTTP ${res.status}); redirects are not followed`);
  if (res.type === "opaqueredirect" || (res.url && res.url !== url)) throw new Error("the registry answer came from another address");
  if (res.status !== 200) throw new Error(`the registry answered HTTP ${Number(res.status) || "error"}`);
  const declared = Number(res.headers?.get?.("content-length"));
  if (Number.isFinite(declared) && declared > limits.maxResponseBytes) throw new Error(`the registry document is larger than ${limits.maxResponseBytes} bytes`);
  const chunks = [];
  let size = 0;
  const reader = res.body?.getReader?.();
  if (!reader) throw new Error("the registry answer had no body");
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      budget.bytes += value.byteLength;
      if (size > limits.maxResponseBytes) throw new Error(`the registry document is larger than ${limits.maxResponseBytes} bytes`);
      if (budget.bytes > limits.maxTotalBytes) throw new Error(`more than ${limits.maxTotalBytes} bytes read from the registry in this run`);
      chunks.push(value);
    }
  } catch (e) {
    reader.cancel().catch(() => {});
    if (e instanceof Error && /^(the registry|more than)/.test(e.message)) throw e;
    throw new Error("the registry answer was cut off");
  }
  let data;
  try {
    data = JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    throw new Error("the registry answer is not JSON");
  }
  if (!isObj(data)) throw new Error("the registry answer is not a package document");
  if (data.name !== name) throw new Error("the registry document is for another package");
  return data;
}

// checkAge(dir, base, opts) -> { ok, skipped, problems, notes, checked }
// opts: fetch (Node's fetch by default), now, limits, git (for tests).
export async function checkAge(dir, base, { fetch: fetchFn = globalThis.fetch, now = Date.now(), limits = AGE_LIMITS, git = gitRun } = {}) {
  const L = { ...AGE_LIMITS, ...limits };
  const problems = [];
  const notes = [];
  const fail = (file, message) => problems.push({ file, message });
  const pkg = readJson(dir, "package.json", MAX_BYTES.json, { optional: true });
  const lock = readJson(dir, LOCK, MAX_BYTES.lock, { optional: true });
  if (!lock) {
    if (hasDeclaredDeps(pkg)) fail(LOCK, "missing; package.json declares dependencies, so a committed lockfile is required");
    return { ok: problems.length === 0, skipped: problems.length === 0, problems, notes, checked: 0 };
  }
  const cfg = loadConfig(dir, now);
  for (const m of cfg.problems) fail(POLICY_FILE, m);
  const current = registryPackages(lock);
  for (const b of current.bad) fail(LOCK, `${q(b.key, 160)}: ${b.why}; its age cannot be checked`);
  const baseText = lockAtRef(dir, base, git);
  let before = new Set();
  if (baseText === null) notes.push({ file: LOCK, message: `not present at the base; every locked version counts as new` });
  else {
    try {
      before = new Set(registryPackages(JSON.parse(baseText)).list.map((p) => `${p.name}@${p.version}`));
    } catch {
      notes.push({ file: LOCK, message: "the base lockfile is not valid JSON; every locked version counts as new" });
    }
  }
  const fresh = [...new Set(current.list.map((p) => `${p.name}@${p.version}`))].filter((id) => !before.has(id)).sort();
  const toLook = [];
  for (const id of fresh) {
    if (cfg.ageExceptions.has(id)) notes.push({ file: POLICY_FILE, message: `${clean(id)}: age not checked (listed in ageExceptions)` });
    else toLook.push(id);
  }
  if (toLook.length > L.maxLookups) {
    fail(LOCK, `${toLook.length} new package versions to check, more than the ${L.maxLookups} this check looks up in one run; split the change into smaller pull requests`);
    return { ok: false, skipped: false, problems, notes, checked: 0 };
  }
  if (toLook.length && typeof fetchFn !== "function") {
    fail(LOCK, "no fetch function is available, so publish times cannot be checked");
    return { ok: false, skipped: false, problems, notes, checked: 0 };
  }
  const deadline = AbortSignal.timeout(L.deadlineMs);
  const budget = { bytes: 0 };
  const byName = new Map();
  for (const id of toLook) {
    const at = id.lastIndexOf("@");
    const name = id.slice(0, at);
    if (!byName.has(name)) byName.set(name, []);
    byName.get(name).push(id.slice(at + 1));
  }
  const names = [...byName.keys()];
  const minMs = MIN_AGE_DAYS * DAY_MS;
  let checked = 0;
  let next = 0;
  const worker = async () => {
    while (next < names.length) {
      const name = names[next++];
      let doc;
      try {
        doc = await fetchPackument(name, { fetchFn, signal: deadline, limits: L, budget });
      } catch (e) {
        for (const v of byName.get(name)) fail(LOCK, `${clean(name, 214)}@${clean(v, 80)}: publish time could not be checked (${clean(e?.message, 160)}); failing closed`);
        continue;
      }
      for (const v of byName.get(name)) {
        const id = `${clean(name, 214)}@${clean(v, 80)}`;
        const when = isObj(doc.time) && Object.hasOwn(doc.time, v) ? isoTime(doc.time[v]) : NaN;
        if (isObj(doc.time) && Object.hasOwn(doc.time, "unpublished")) fail(LOCK, `${id}: the package is unpublished on the registry`);
        else if (Number.isNaN(when)) fail(LOCK, `${id}: the registry has no publish time for this version in full ISO-8601 UTC form; failing closed`);
        else if (when > now + DAY_MS) fail(LOCK, `${id}: the registry reports a publish time in the future; failing closed`);
        else if (now - when < minMs) {
          const days = Math.max(0, Math.floor((now - when) / DAY_MS));
          fail(LOCK, `${id}: published ${new Date(when).toISOString().slice(0, 10)} (${days} day(s) ago), younger than ${MIN_AGE_DAYS} days; wait until ${new Date(when + minMs).toISOString().slice(0, 10)} or, for a security fix, add it to ${POLICY_FILE} ageExceptions with the Product Director's approval`);
        } else checked++;
      }
    }
  };
  await Promise.all(Array.from({ length: Math.max(1, Math.min(L.concurrency, names.length)) }, worker));
  return { ok: problems.length === 0, skipped: false, problems, notes, checked, fresh: fresh.length };
}

// ---------- command line ----------

const USAGE = "usage: node lib/product-deps.js --policy <repoDir> | --age <repoDir> --base <git ref>";

export async function main(argv, { out = (s) => process.stdout.write(s), fetch: fetchFn = globalThis.fetch, now = Date.now(), git = gitRun } = {}) {
  const say = (s) => out(`${s}\n`);
  const print = (list) => list.forEach((p) => say(`${clean(p.file, 200)}: ${clean(p.message, 1000)}`));
  const [mode, dirArg, ...rest] = argv;
  let base;
  if (mode === "--age" && rest.length === 2 && rest[0] === "--base") base = rest[1];
  const valid = (mode === "--policy" && rest.length === 0 && dirArg) || (mode === "--age" && dirArg && base !== undefined);
  if (!valid || dirArg.startsWith("-")) {
    say(USAGE);
    return 2;
  }
  const dir = resolve(dirArg);
  try {
    if (!lstatSync(dir).isDirectory()) throw new Error("not a directory");
  } catch {
    say(`${clean(dirArg, 200)}: not a readable directory`);
    return 2;
  }
  try {
    if (mode === "--policy") {
      const r = checkPolicy(dir, { now });
      print(r.problems);
      for (const n of r.notes) say(`${clean(n.file, 200)}: ${n.message.startsWith("warning: ") ? "" : "note: "}${clean(n.message, 1000)}`);
      if (r.skipped) say("no package-lock.json and no dependencies in package.json: nothing to check (skipped)");
      else say(r.ok ? `dependency policy passed: ${r.count} registry package(s) checked` : `dependency policy failed: ${r.problems.length} problem(s)`);
      return r.ok ? 0 : 1;
    }
    const r = await checkAge(dir, base, { fetch: fetchFn, now, git });
    print(r.problems);
    for (const n of r.notes) say(`${clean(n.file, 200)}: note: ${clean(n.message, 1000)}`);
    if (r.skipped) say("no package-lock.json and no dependencies in package.json: nothing to check (skipped)");
    else say(r.ok ? `release age passed: ${r.checked} new package version(s) are at least ${MIN_AGE_DAYS} days old` : `release age failed: ${r.problems.length} problem(s)`);
    return r.ok ? 0 : 1;
  } catch (e) {
    if (e instanceof InputError) {
      say(clean(e.message, 400));
      return 2;
    }
    throw e;
  }
}

// Run as a command only when this file is the script. Compare real paths: on macOS the temp folder is
// reached through a symbolic link. Importing the module (lib/repos.js does) never runs it.
function isScript() {
  try {
    return !!process.argv[1] && realpathSync(resolve(process.argv[1])) === realpathSync(fileURLToPath(import.meta.url));
  } catch {
    return false;
  }
}
if (isScript()) process.exitCode = await main(process.argv.slice(2));
