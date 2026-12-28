// The harness's npm dependencies. Read-only and offline.
//   checkInstalled: node_modules holds exactly the lockfile's package names and versions: each locked
//     package present at its locked version, nothing extra, no nested node_modules, exact pins in
//     package.json. It compares names and versions, not file contents (npm ci checks the integrity
//     hashes when it installs). Used by `studio doctor` and `bin/studio update`.
//   checkPolicy: package-lock.json only holds what the harness allows: flat top-level packages from
//     https://registry.npmjs.org with sha512 integrity, no install scripts, each listed with its exact
//     version and sha512 in config/dependencies.json (reason, approved by, date), each resolved from the
//     exact canonical tarball URL for its name and version. This is
//     exactly what the reusable workflow's installer supports. Run in CI.
//   checkNode: the running Node meets package.json `engines.node` (">=N").
// Usage: node lib/harness-deps.js [--policy | --node] [harness-dir]
//   prints one line (all problems with --policy); exit 0 when the check passes.
import { lstatSync, readFileSync, readdirSync, realpathSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

// Same rule as the installer in .github/workflows/reusable-security.yml: flat, lowercase, no leading dot.
export const FLAT_KEY = /^node_modules\/((?:@[a-z0-9_-][a-z0-9._-]*\/)?[a-z0-9_-][a-z0-9._-]*)$/;
const REGISTRY = "https://registry.npmjs.org/";

const readJson = (p) => JSON.parse(readFileSync(p, "utf8"));

// checkInstalled(dir) -> { ok, problems: [string], count }
export function checkInstalled(dir) {
  const problems = [];
  let lock;
  let pkg;
  try {
    lock = readJson(join(dir, "package-lock.json"));
    pkg = readJson(join(dir, "package.json"));
  } catch (e) {
    return { ok: false, count: 0, problems: [`cannot read package.json or package-lock.json (${e.code ?? e.message})`] };
  }
  // node_modules must be a plain directory, as the loader requires: a symbolic link could point at
  // packages that were never installed from this lockfile.
  let nmStat = null;
  try {
    nmStat = lstatSync(join(dir, "node_modules"));
  } catch {
    /* missing: each locked package is reported below */
  }
  if (nmStat && (nmStat.isSymbolicLink() || !nmStat.isDirectory())) {
    return { ok: false, count: 0, problems: [`node_modules is ${nmStat.isSymbolicLink() ? "a symbolic link" : "not a directory"}; run npm ci`] };
  }
  const packages = lock.packages ?? {};
  const rootDeps = { ...(pkg.dependencies ?? {}), ...(pkg.devDependencies ?? {}) };
  const lockedRoot = { ...(packages[""]?.dependencies ?? {}), ...(packages[""]?.devDependencies ?? {}) };
  for (const [name, range] of Object.entries(rootDeps)) {
    if (!/^\d+\.\d+\.\d+$/.test(range)) problems.push(`${name} is not pinned to an exact version in package.json (${range})`);
    if (lockedRoot[name] !== range) problems.push(`${name} in package.json does not match package-lock.json`);
  }
  for (const name of Object.keys(lockedRoot)) if (!(name in rootDeps)) problems.push(`${name} is in package-lock.json but not package.json`);
  const locked = Object.keys(packages).filter((k) => k.startsWith("node_modules/"));
  for (const key of locked) {
    const want = packages[key].version;
    if (!packages[key].integrity) problems.push(`${key.slice(13)} has no integrity hash in package-lock.json`);
    let have;
    try {
      const st = lstatSync(join(dir, key));
      if (st.isSymbolicLink()) {
        problems.push(`${key.slice(13)} is a symbolic link (not installed from the lockfile)`);
        continue;
      }
      const meta = readJson(join(dir, key, "package.json"));
      have = meta.version;
      if (meta.name !== key.slice(13)) problems.push(`${key.slice(13)} holds a package named ${JSON.stringify(meta.name)}`);
    } catch {
      if (!packages[key].optional) problems.push(`${key.slice(13)} is missing`);
      continue;
    }
    if (have !== want) problems.push(`${key.slice(13)} is ${have}, the lockfile wants ${want}`);
    if (exists(join(dir, key, "node_modules"))) problems.push(`${key.slice(13)} has its own nested node_modules`);
  }
  // Anything installed at the top level that the lockfile does not list.
  const lockedSet = new Set(locked);
  for (const name of listTop(join(dir, "node_modules"))) {
    if (!lockedSet.has(`node_modules/${name}`)) problems.push(`${name} is installed but not in package-lock.json`);
  }
  return { ok: problems.length === 0, count: locked.length, problems };
}

function exists(p) {
  try {
    lstatSync(p);
    return true;
  } catch {
    return false;
  }
}

// tarballUrl: the npm registry's canonical tarball URL for a package and version
// (scoped: https://registry.npmjs.org/@scope/name/-/name-1.2.3.tgz).
export function tarballUrl(name, version) {
  return `${REGISTRY}${name}/-/${name.split("/").at(-1)}-${version}.tgz`;
}

// checkPolicy(dir) -> { ok, problems: [string], count }
export function checkPolicy(dir) {
  const problems = [];
  let lock;
  let allow;
  try {
    lock = readJson(join(dir, "package-lock.json"));
    allow = readJson(join(dir, "config", "dependencies.json"));
  } catch (e) {
    return { ok: false, count: 0, problems: [`cannot read package-lock.json or config/dependencies.json (${e.code ?? e.message})`] };
  }
  if (lock.lockfileVersion !== 3) problems.push("package-lock.json must be lockfileVersion 3");
  const allowed = new Map();
  for (const [i, a] of (Array.isArray(allow?.packages) ? allow.packages : []).entries()) {
    const where = `config/dependencies.json entry ${i + 1}`;
    if (typeof a?.name !== "string" || !FLAT_KEY.test(`node_modules/${a.name}`)) problems.push(`${where}: needs a valid package name`);
    else if (allowed.has(a.name)) problems.push(`${where}: ${a.name} is listed twice`);
    if (typeof a?.version !== "string" || !/^\d+\.\d+\.\d+$/.test(a.version)) problems.push(`${where}: needs an exact version`);
    if (typeof a?.reason !== "string" || a.reason.trim().length < 10) problems.push(`${where}: needs a reason`);
    if (a?.approvedBy !== "Product Director") problems.push(`${where}: approvedBy must be "Product Director"`);
    if (typeof a?.approved !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(a.approved)) problems.push(`${where}: needs the approval date (YYYY-MM-DD)`);
    if (typeof a?.integrity !== "string" || !/^sha512-[A-Za-z0-9+/]+={0,2}$/.test(a.integrity)) problems.push(`${where}: needs the approved sha512 integrity hash`);
    if (typeof a?.name === "string") allowed.set(a.name, a);
  }
  if (!Array.isArray(allow?.packages)) problems.push("config/dependencies.json needs a packages list");
  const seen = new Set();
  let count = 0;
  for (const [key, e] of Object.entries(lock.packages ?? {})) {
    if (key === "") continue;
    count++;
    const m = FLAT_KEY.exec(key);
    if (!m) {
      problems.push(`${key}: only flat top-level packages are allowed (no nested or oddly named entries)`);
      continue;
    }
    const name = m[1];
    seen.add(name);
    if (e.link) problems.push(`${name}: linked packages are not allowed`);
    if (typeof e.version !== "string" || !/^\d+\.\d+\.\d+$/.test(e.version)) problems.push(`${name}: needs an exact version in package-lock.json`);
    if (typeof e.resolved !== "string" || !e.resolved.startsWith(REGISTRY) || !e.resolved.endsWith(".tgz")) problems.push(`${name}: must be resolved from ${REGISTRY}`);
    else if (e.resolved !== tarballUrl(name, e.version)) problems.push(`${name}: resolved URL must be exactly ${tarballUrl(name, e.version)} (the tarball of this package and version)`);
    if (typeof e.integrity !== "string" || !/^sha512-[A-Za-z0-9+/]+={0,2}$/.test(e.integrity)) problems.push(`${name}: needs a sha512 integrity hash`);
    if (e.hasInstallScript) problems.push(`${name}: has install scripts`);
    const a = allowed.get(name);
    if (!a) problems.push(`${name}: not in config/dependencies.json (adding a package needs the Product Director's approval)`);
    else if (a.version !== e.version) problems.push(`${name}: lockfile has ${e.version}, config/dependencies.json approves ${a.version}`);
    else if (a.integrity !== e.integrity) problems.push(`${name}: lockfile integrity does not match the one approved in config/dependencies.json`);
  }
  for (const name of allowed.keys()) if (!seen.has(name)) problems.push(`${name}: listed in config/dependencies.json but not in package-lock.json`);
  return { ok: problems.length === 0, count, problems };
}

// checkNode(dir, version) -> { ok, message }
export function checkNode(dir, version = process.versions.node) {
  let range;
  try {
    range = readJson(join(dir, "package.json")).engines?.node;
  } catch {
    range = undefined;
  }
  const m = /^>=\s*(\d+)(?:\.(\d+))?(?:\.(\d+))?$/.exec(String(range ?? "").trim());
  if (!m) return { ok: false, message: `package.json engines.node must be ">=N" (found ${JSON.stringify(range ?? null)})` };
  const want = [m[1], m[2] ?? 0, m[3] ?? 0].map(Number);
  const have = String(version).split(".").map(Number);
  for (let i = 0; i < 3; i++) {
    if ((have[i] ?? 0) > want[i]) break;
    if ((have[i] ?? 0) < want[i]) return { ok: false, message: `Node ${version} is older than the harness needs (${range})` };
  }
  return { ok: true, message: `Node ${version} meets ${range}` };
}

function listTop(nm) {
  let names;
  try {
    names = readdirSync(nm);
  } catch {
    return [];
  }
  const out = [];
  for (const n of names) {
    if (n.startsWith(".")) continue;
    if (n.startsWith("@")) {
      for (const s of readdirSync(join(nm, n))) if (!s.startsWith(".")) out.push(`${n}/${s}`);
    } else out.push(n);
  }
  return out;
}

// Compare real paths: on macOS the temp folder is reached through a symbolic link.
if (process.argv[1] && realpathSync(resolve(process.argv[1])) === realpathSync(fileURLToPath(import.meta.url))) {
  const args = process.argv.slice(2);
  const mode = args[0] === "--policy" || args[0] === "--node" ? args.shift() : "";
  const dir = resolve(args[0] ?? fileURLToPath(new URL("..", import.meta.url)));
  if (mode === "--node") {
    const r = checkNode(dir);
    console.log(r.message);
    process.exitCode = r.ok ? 0 : 1;
  } else if (mode === "--policy") {
    const p = checkPolicy(dir);
    const i = checkInstalled(dir);
    for (const line of [...p.problems, ...i.problems]) console.error(line);
    console.log(p.ok && i.ok ? `${p.count} package(s) allowed by config/dependencies.json and installed from package-lock.json` : "dependency policy check failed");
    process.exitCode = p.ok && i.ok ? 0 : 1;
  } else {
    const r = checkInstalled(dir);
    console.log(r.ok ? `${r.count} package(s) match package-lock.json (names and versions)` : r.problems.slice(0, 3).join("; ") + (r.problems.length > 3 ? `; and ${r.problems.length - 3} more` : ""));
    process.exitCode = r.ok ? 0 : 1;
  }
}
