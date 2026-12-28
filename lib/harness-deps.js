// Checks that the harness's npm dependencies in node_modules are exactly what package-lock.json lists:
// every locked package present with the locked version, nothing extra, and package.json pins matching.
// Read-only and offline. Used by `studio doctor`.
// Usage: node lib/harness-deps.js [harness-dir]   prints one line; exit 0 when installed from the lockfile.
import { lstatSync, readFileSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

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
      have = readJson(join(dir, key, "package.json")).version;
    } catch {
      if (!packages[key].optional) problems.push(`${key.slice(13)} is missing`);
      continue;
    }
    if (have !== want) problems.push(`${key.slice(13)} is ${have}, the lockfile wants ${want}`);
  }
  // Anything installed at the top level that the lockfile does not list.
  const lockedSet = new Set(locked);
  for (const name of listTop(join(dir, "node_modules"))) {
    if (!lockedSet.has(`node_modules/${name}`)) problems.push(`${name} is installed but not in package-lock.json`);
  }
  return { ok: problems.length === 0, count: locked.length, problems };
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

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const dir = resolve(process.argv[2] ?? fileURLToPath(new URL("..", import.meta.url)));
  const r = checkInstalled(dir);
  console.log(r.ok ? `${r.count} package(s) match package-lock.json` : r.problems.slice(0, 3).join("; ") + (r.problems.length > 3 ? `; and ${r.problems.length - 3} more` : ""));
  process.exitCode = r.ok ? 0 : 1;
}
