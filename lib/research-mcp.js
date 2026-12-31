#!/usr/bin/env node
// The harness's two web MCP servers (DuckDuckGo search and the fetch server), the Product Lead's web tools
// (lib/product-lead-web.js; the Market Analyst uses Claude Code's own, lib/research-backend.js), installed by the harness
// into a virtual environment of its own in the state folder, from a hash-locked requirements file, and started by
// absolute path. Nothing is resolved at run time (no uvx), and the Director's own MCP definitions are never used.
//
//   node lib/research-mcp.js install    create the venv from config/research-mcp/requirements.txt (studio update)
//   node lib/research-mcp.js check      exit 0 when it matches the lockfile (offline)
//   node lib/research-mcp.js doctor     studio doctor's line (status, title, detail, fix)
//
// install: `uv venv` with a Python already on the machine (never a downloaded one), then `uv pip install
// --require-hashes --no-deps --no-build` from https://pypi.org/simple only, with uv's own config files ignored and
// no UV_ / PIP_ variables passed. --require-hashes: every distribution, the transitive ones too, must match a hash
// in the lockfile. --no-build: wheels only, so no package's build code runs. It installs into a new folder and
// swaps it in only when everything succeeded.
//
// The fetch server runs with --no-readability-js (otherwise, with Node.js on PATH, it runs npm install for
// Readability.js) and never with --allow-private-ips (so it refuses private, loopback and link-local addresses at
// every redirect hop). The search server runs with --ref-url-threshold 0, so its results carry full addresses
// (the hook compares exact addresses) and not ref:// tokens.
import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { lstatSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { privateDir, researchRoot, venvDir } from "./research-state.js";

const HERE = dirname(fileURLToPath(import.meta.url));
export const ROOT = resolve(HERE, "..");
export const LOCK = join(ROOT, "config", "research-mcp", "requirements.txt");
export const INDEX = "https://pypi.org/simple";
export const MARKER = ".studio-lock-sha256";
export const SERVERS = Object.freeze({
  duckduckgo: Object.freeze({ dist: "duckduckgo-mcp-server", script: "duckduckgo-mcp-server", args: Object.freeze(["--ref-url-threshold", "0"]) }),
  fetch: Object.freeze({ dist: "mcp-server-fetch", script: "mcp-server-fetch", args: Object.freeze(["--no-readability-js", "--timeout-ms", "30000"]) }),
});

const canon = (n) => n.toLowerCase().replace(/[-_.]+/g, "-");

// A marker clause the lockfile uses; anything else makes the lockfile unreadable here (a reviewed change adds it).
function markerApplies(marker, platform) {
  const sys = platform === "win32" ? "win32" : platform;
  for (const clause of marker.split(/\s+and\s+/)) {
    const m = /^(sys_platform|platform_python_implementation|implementation_name)\s*(==|!=)\s*'([A-Za-z0-9_]+)'$/.exec(clause.trim());
    if (!m) throw new Error(`the lockfile uses a marker this check does not read: ${clause.trim().slice(0, 80)}`);
    const have = m[1] === "sys_platform" ? sys : m[1] === "implementation_name" ? "cpython" : "CPython";
    const eq = m[1] === "implementation_name" ? have === m[3].toLowerCase() : have === m[3];
    if ((m[2] === "==") !== eq) return false;
  }
  return true;
}

/** parseLock(text, platform) -> [{ name, version, hashes }]: the entries that apply on this platform (CPython); platform null: every entry. */
export function parseLock(text, platform = process.platform) {
  const out = [];
  const joined = String(text).replace(/\\\n/g, " ");
  for (const raw of joined.split("\n")) {
    const line = raw.replace(/\s+#.*$/, "").trim();
    if (!line || line.startsWith("#")) continue;
    const m = /^([A-Za-z0-9][A-Za-z0-9._-]*)==([A-Za-z0-9.+!-]+)\s*(?:;\s*([^-][^]*?))?\s*((?:--hash=sha256:[0-9a-f]{64}\s*)+)$/.exec(line);
    if (!m) throw new Error(`the lockfile has a line that is not an exact pin with hashes: ${line.slice(0, 80)}`);
    const hashes = [...m[4].matchAll(/sha256:([0-9a-f]{64})/g)].map((h) => h[1]);
    if (m[3] && !markerApplies(m[3], platform ?? process.platform) && platform !== null) continue;
    out.push({ name: canon(m[1]), version: m[2], hashes });
  }
  return out;
}

// ---------- the lockfile's age rule ----------
// Every pin must be a release at least 14 days old when the lockfile changes. uv enforces it at compile time with
// --exclude-newer <cutoff>; requirements.in records the cutoff ("# exclude-newer: YYYY-MM-DD") and the lockfile's
// header records the command. lockAgeProblems is the offline check the test suite runs in CI.
export const LOCK_IN = join(ROOT, "config", "research-mcp", "requirements.in");
export const MIN_AGE_DAYS = 14;
const DAY = 86_400_000;
const isoDate = (s) => /^\d{4}-\d{2}-\d{2}$/.test(s) && !Number.isNaN(Date.parse(`${s}T00:00:00Z`)) && new Date(`${s}T00:00:00Z`).toISOString().slice(0, 10) === s;

/** lockCutoff(inText) -> "YYYY-MM-DD" | null: the cutoff requirements.in records. */
export function lockCutoff(inText) {
  const m = /^# exclude-newer: (\S+)\s*$/m.exec(String(inText));
  return m && isoDate(m[1]) ? m[1] : null;
}

// A calendar-versioned release (2026.12.32, 2026.9.1): its version names a date, so a pin later than the cutoff
// is visible offline. Day numbers above 31 (a second release that day) count as the last day of the month.
function calverDate(version) {
  const m = /^(20\d{2})\.(\d{1,2})\.(\d{1,3})(?:$|[.+])/.exec(version);
  if (!m || +m[2] < 1 || +m[2] > 12) return null;
  const last = new Date(Date.UTC(+m[1], +m[2], 0)).getUTCDate();
  return `${m[1]}-${m[2].padStart(2, "0")}-${String(Math.min(+m[3] || 1, last)).padStart(2, "0")}`;
}

/**
 * lockAgeProblems({ inText, lockText, changedOn }) -> [string]: empty when the lockfile follows the age rule as
 * far as can be told offline. changedOn: the date (YYYY-MM-DD) the lockfile last changed.
 */
export function lockAgeProblems({ inText, lockText, changedOn }) {
  const out = [];
  const cutoff = lockCutoff(inText);
  if (!cutoff) return ["requirements.in does not record its cutoff (# exclude-newer: YYYY-MM-DD)"];
  const want = `uv pip compile requirements.in --no-config --generate-hashes --universal --python-version 3.12 --exclude-newer ${cutoff} -o requirements.txt`;
  const header = String(lockText).split("\n").slice(0, 2);
  if (header[0] !== "# This file was autogenerated by uv via the following command:" || header[1] !== `#    ${want}`) {
    out.push(`the lockfile's header does not show it was compiled with --exclude-newer ${cutoff}: regenerate it with ${want}`);
  }
  if (!isoDate(changedOn)) out.push("the date the lockfile changed is unknown");
  else if (Date.parse(`${cutoff}T00:00:00Z`) > Date.parse(`${changedOn}T00:00:00Z`) - MIN_AGE_DAYS * DAY) {
    out.push(`the cutoff ${cutoff} is less than ${MIN_AGE_DAYS} days before the lockfile changed (${changedOn})`);
  }
  let pins = [];
  try {
    pins = parseLock(lockText, null);
  } catch (e) {
    out.push(e.message);
  }
  for (const p of pins) {
    const d = calverDate(p.version);
    if (d && d >= cutoff) out.push(`${p.name}==${p.version} names a release date (${d}) on or after the cutoff ${cutoff}`);
  }
  const locked = new Map(pins.map((p) => [p.name, p.version]));
  for (const line of String(inText).split("\n")) {
    const m = /^([A-Za-z0-9][A-Za-z0-9._-]*)==(\S+)\s*$/.exec(line.trim());
    if (m && locked.get(canon(m[1])) !== m[2]) out.push(`${m[1]}==${m[2]} from requirements.in is not in the lockfile at that version`);
  }
  return out;
}

/** installed(venv) -> Map name -> version, from the dist-info folders of its site-packages. */
export function installed(venv) {
  const lib = join(venv, "lib");
  const out = new Map();
  for (const py of readdirSync(lib).filter((d) => /^python3\.\d+$/.test(d))) {
    const site = join(lib, py, "site-packages");
    for (const d of readdirSync(site)) {
      const m = /^(.+)-([^-]+)\.dist-info$/.exec(d);
      if (m) out.set(canon(m[1]), m[2]);
    }
  }
  return out;
}

const sha = (s) => createHash("sha256").update(s).digest("hex");

/** check(stateDir) -> { ok, problems: [string] }: the venv exists, is plain, and holds exactly the lockfile's set. */
export function check(stateDir, { lockText, platform = process.platform } = {}) {
  const venv = venvDir(stateDir);
  const problems = [];
  const text = lockText ?? readFileSync(LOCK, "utf8");
  const st = lstatSync(venv, { throwIfNoEntry: false });
  if (!st) return { ok: false, problems: ["not installed"] };
  if (!st.isDirectory() || st.isSymbolicLink()) return { ok: false, problems: [`${venv} is not a plain folder`] };
  let marker = "";
  try {
    marker = readFileSync(join(venv, MARKER), "utf8").trim();
  } catch {
    marker = "";
  }
  if (marker !== sha(text)) problems.push("installed from another version of the lockfile");
  let want;
  let have;
  try {
    want = parseLock(text, platform);
    have = installed(venv);
  } catch (e) {
    return { ok: false, problems: [String(e.message).slice(0, 200)] };
  }
  for (const w of want) if (have.get(w.name) !== w.version) problems.push(`${w.name} ${have.has(w.name) ? `is ${have.get(w.name)}, not ${w.version}` : "is missing"}`);
  const names = new Set(want.map((w) => w.name));
  for (const n of have.keys()) if (!names.has(n)) problems.push(`${n} is installed but not in the lockfile`);
  for (const s of Object.values(SERVERS)) {
    const p = join(venv, "bin", s.script);
    const sst = lstatSync(p, { throwIfNoEntry: false });
    if (!sst || !sst.isFile()) problems.push(`${s.script} is missing`);
  }
  return { ok: problems.length === 0, problems };
}

/** serverCommand(stateDir, key) -> { command, args }: the server by absolute path, Python isolated (-I). */
export function serverCommand(stateDir, key) {
  const s = SERVERS[key];
  const venv = venvDir(stateDir);
  return { command: join(venv, "bin", "python"), args: ["-I", join(venv, "bin", s.script), ...s.args] };
}

/** mcpConfig(stateDir) -> the --mcp-config object: exactly the two servers, stdio, an empty env. */
export function mcpConfig(stateDir) {
  const out = {};
  for (const key of Object.keys(SERVERS)) out[key] = { type: "stdio", ...serverCommand(stateDir, key), env: {} };
  return { mcpServers: out };
}

/**
 * install(stateDir, { uv, python, run, rename }) -> { changed }: create or replace the venv; no-op when check()
 * passes. The old venv is moved aside first and put back when the new one cannot be moved into place.
 */
export function install(stateDir, opts = {}) {
  const { uv, run = execFileSync, log = () => {}, env = process.env, rename = renameSync } = opts;
  if (check(stateDir).ok) return { changed: false };
  if (!uv) throw new Error("uv is not installed: brew install uv");
  const python = Object.hasOwn(opts, "python") ? opts.python : findPython(env);
  if (!python) throw new Error(`no Python 3.12 or newer is installed (uv uses one already on the machine, never a downloaded one): ${pythonFix(env)}`);
  privateDir(stateDir);
  privateDir(researchRoot(stateDir));
  const venv = venvDir(stateDir);
  const tmp = `${venv}.new-${randomBytes(4).toString("hex")}`;
  const lockText = readFileSync(LOCK, "utf8");
  // uv sees only these: no UV_* or PIP_* settings, no proxies of the caller's choosing beyond the system's.
  const uvEnv = { PATH: env.PATH ?? "/usr/bin:/bin", HOME: env.HOME ?? "", ...(env.TMPDIR ? { TMPDIR: env.TMPDIR } : {}), UV_NO_CONFIG: "1", UV_PYTHON_DOWNLOADS: "never" };
  try {
    // The Python findPython found (3.12 or newer), by path, so uv uses exactly that one.
    log(`creating ${tmp} with ${python}`);
    run(uv, ["venv", "--no-config", "--python-preference", "only-system", "--python", python, "--no-project", tmp], { env: uvEnv, stdio: ["ignore", "pipe", "pipe"], timeout: 120_000 });
    log("installing the locked packages (hashes required, wheels only)");
    run(uv, ["pip", "install", "--no-config", "--python", join(tmp, "bin", "python"), "--require-hashes", "--no-deps", "--no-build", "--index-url", INDEX, "-r", LOCK], { env: uvEnv, stdio: ["ignore", "pipe", "pipe"], timeout: 600_000 });
    writeFileSync(join(tmp, MARKER), `${sha(lockText)}\n`, { mode: 0o600 });
    const old = lstatSync(venv, { throwIfNoEntry: false });
    const aside = `${venv}.old-${randomBytes(4).toString("hex")}`;
    if (old) rename(venv, aside);
    try {
      rename(tmp, venv);
    } catch (e) {
      // The new one could not be put in place: put the old one back, so a failed update never leaves none.
      if (old) rename(aside, venv);
      throw e;
    }
    if (old) rmSync(aside, { recursive: true, force: true });
  } catch (e) {
    rmSync(tmp, { recursive: true, force: true });
    const err = String(e.stderr ?? e.message ?? e).trim().split("\n").slice(-3).join(" ");
    throw new Error(`the research MCP servers could not be installed: ${err.slice(0, 300)}`);
  }
  const c = check(stateDir);
  if (!c.ok) throw new Error(`the research MCP servers were installed but do not match the lockfile: ${c.problems.slice(0, 3).join("; ")}`);
  return { changed: true };
}

const BREW_DIRS = ["/opt/homebrew/bin", "/usr/local/bin", "/home/linuxbrew/.linuxbrew/bin"];
const pathDirs = (env) => [...String(env.PATH ?? "").split(":").filter((p) => p.startsWith("/")), ...BREW_DIRS];

/** findPython(env, exists) -> the first python3.N (N >= 12) on PATH or in Homebrew's folders, or null. */
export function findPython(env, exists = (p) => Boolean(lstatSync(p, { throwIfNoEntry: false }))) {
  for (const d of pathDirs(env)) for (let n = 20; n >= 12; n--) if (exists(join(d, `python3.${n}`))) return join(d, `python3.${n}`);
  return null;
}

/**
 * pythonFix(env, { platform, brew }) -> the command that installs a Python 3.12 or newer: Homebrew's formula, or on
 * Linux without Homebrew the distribution's package (any python3.12 or newer works).
 */
export function pythonFix(env, { platform = process.platform, brew = findTool(env, "brew") } = {}) {
  return platform === "linux" && !brew ? "sudo apt install python3.12 (or any python3.12 or newer from your distribution)" : "brew install python@3.15";
}

/**
 * prerequisites(env, { uv, python }) -> [{ missing, fix }]: what the install needs and does not find. Homebrew's
 * names on macOS and on Linux with Homebrew; on Linux without it, the system's python3.12+ (pythonFix).
 */
export function prerequisites(env, { uv = findUv(env), python = findPython(env), platform, brew } = {}) {
  const out = [];
  if (!uv) out.push({ missing: "uv", fix: "brew install uv" });
  if (!python) out.push({ missing: "Python 3.12 or newer", fix: pythonFix(env, { ...(platform ? { platform } : {}), ...(brew !== undefined ? { brew } : {}) }) });
  return out;
}

/** doctorLine(stateDir, env) -> { status, title, detail, fix }: says exactly what is missing and the command. */
export function doctorLine(stateDir, env, opts = {}) {
  const c = check(stateDir);
  if (c.ok) return { status: "pass", title: "research MCP servers installed from the lockfile", detail: "DuckDuckGo search and the fetch server, hash-locked (config/research-mcp/requirements.txt)", fix: "" };
  const pre = prerequisites(env, opts);
  if (pre.length) return { status: "warn", title: `research MCP servers: ${pre.map((p) => p.missing).join(" and ")} missing, so they cannot be installed`, detail: "the Product Lead's web tools need them", fix: `${pre.map((p) => p.fix).join(" && ")} && bin/studio update` };
  return { status: "warn", title: `research MCP servers: ${c.problems[0]}`, detail: "the Product Lead's web tools need DuckDuckGo search and the fetch server, installed from config/research-mcp/requirements.txt", fix: "bin/studio update" };
}

// findUv: uv on PATH or in Homebrew's folders.
const findUv = (env) => findTool(env, "uv");

// findTool: a program on PATH or in Homebrew's folders (never cmux's bundled copy).
function findTool(env, tool) {
  for (const d of pathDirs(env)) {
    const p = join(d, tool);
    try {
      if (lstatSync(p, { throwIfNoEntry: false }) && !realpathSync(p).includes("cmux")) return p;
    } catch {
      // not here
    }
  }
  return null;
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const sub = process.argv[2];
  const stateDir = process.env.STUDIO_STATE_DIR;
  if (!stateDir || !stateDir.startsWith("/") || process.argv.length !== 3 || !["install", "check", "doctor"].includes(sub)) {
    process.stderr.write("usage: STUDIO_STATE_DIR=<dir> node lib/research-mcp.js install|check|doctor\n");
    process.exit(2);
  }
  try {
    if (sub === "check" || sub === "doctor") {
      const c = check(stateDir);
      if (sub === "check") {
        process.stdout.write(c.ok ? "ok\n" : `${c.problems.join("\n")}\n`);
        process.exit(c.ok ? 0 : 1);
      }
      const d = doctorLine(stateDir, process.env);
      process.stdout.write(`status ${d.status}\ntitle ${d.title}\ndetail ${d.detail}\nfix ${d.fix}\n`);
      process.exit(0);
    }
    // Missing prerequisites are not a failed install: say what to install and exit 3 (studio update warns and goes
    // on; studio doctor carries the warning). Only a real install failure exits 1.
    const pre = check(stateDir).ok ? [] : prerequisites(process.env);
    if (pre.length) {
      process.stderr.write(`the research MCP servers need ${pre.map((p) => p.missing).join(" and ")}: ${pre.map((p) => p.fix).join(" && ")}\n`);
      process.exit(3);
    }
    const r = install(stateDir, { uv: findUv(process.env), log: (s) => process.stdout.write(`${s}\n`) });
    process.stdout.write(r.changed ? "research MCP servers installed from config/research-mcp/requirements.txt\n" : "research MCP servers match config/research-mcp/requirements.txt\n");
  } catch (e) {
    process.stderr.write(`${String(e.message).slice(0, 400)}\n`);
    process.exit(1);
  }
}
