#!/usr/bin/env node
// The research session's two web MCP servers (DuckDuckGo search and the fetch server), installed by the harness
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

/** parseLock(text, platform) -> [{ name, version, hashes }]: the entries that apply on this platform (CPython). */
export function parseLock(text, platform = process.platform) {
  const out = [];
  const joined = String(text).replace(/\\\n/g, " ");
  for (const raw of joined.split("\n")) {
    const line = raw.replace(/\s+#.*$/, "").trim();
    if (!line || line.startsWith("#")) continue;
    const m = /^([A-Za-z0-9][A-Za-z0-9._-]*)==([A-Za-z0-9.+!-]+)\s*(?:;\s*([^-][^]*?))?\s*((?:--hash=sha256:[0-9a-f]{64}\s*)+)$/.exec(line);
    if (!m) throw new Error(`the lockfile has a line that is not an exact pin with hashes: ${line.slice(0, 80)}`);
    const hashes = [...m[4].matchAll(/sha256:([0-9a-f]{64})/g)].map((h) => h[1]);
    if (m[3] && !markerApplies(m[3], platform)) continue;
    out.push({ name: canon(m[1]), version: m[2], hashes });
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

const MIN_PYTHON = ">=3.12";

/** install(stateDir, { uv, run }) -> { changed }: create or replace the venv; no-op when check() passes. */
export function install(stateDir, { uv, run = execFileSync, log = () => {}, env = process.env } = {}) {
  if (check(stateDir).ok) return { changed: false };
  if (!uv) throw new Error("uv is not installed: brew install uv");
  privateDir(stateDir);
  privateDir(researchRoot(stateDir));
  const venv = venvDir(stateDir);
  const tmp = `${venv}.new-${randomBytes(4).toString("hex")}`;
  const lockText = readFileSync(LOCK, "utf8");
  // uv sees only these: no UV_* or PIP_* settings, no proxies of the caller's choosing beyond the system's.
  const uvEnv = { PATH: env.PATH ?? "/usr/bin:/bin", HOME: env.HOME ?? "", ...(env.TMPDIR ? { TMPDIR: env.TMPDIR } : {}), UV_NO_CONFIG: "1", UV_PYTHON_DOWNLOADS: "never" };
  try {
    log(`creating ${tmp} with a Python ${MIN_PYTHON} that is already installed`);
    run(uv, ["venv", "--no-config", "--python-preference", "only-system", "--python", MIN_PYTHON, "--no-project", tmp], { env: uvEnv, stdio: ["ignore", "pipe", "pipe"], timeout: 120_000 });
    log("installing the locked packages (hashes required, wheels only)");
    run(uv, ["pip", "install", "--no-config", "--python", join(tmp, "bin", "python"), "--require-hashes", "--no-deps", "--no-build", "--index-url", INDEX, "-r", LOCK], { env: uvEnv, stdio: ["ignore", "pipe", "pipe"], timeout: 600_000 });
    writeFileSync(join(tmp, MARKER), `${sha(lockText)}\n`, { mode: 0o600 });
    const old = lstatSync(venv, { throwIfNoEntry: false });
    const aside = `${venv}.old-${randomBytes(4).toString("hex")}`;
    if (old) renameSync(venv, aside);
    renameSync(tmp, venv);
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

// findUv: uv on PATH or in Homebrew's folders.
function findUv(env) {
  for (const d of [...String(env.PATH ?? "").split(":").filter((p) => p.startsWith("/")), "/opt/homebrew/bin", "/usr/local/bin", "/home/linuxbrew/.linuxbrew/bin"]) {
    const p = join(d, "uv");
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
      const d = c.ok
        ? { status: "pass", title: "research MCP servers installed from the lockfile", detail: "DuckDuckGo search and the fetch server, hash-locked (config/research-mcp/requirements.txt)", fix: "" }
        : { status: "warn", title: `research MCP servers: ${c.problems[0]}`, detail: "studio product research needs them; studio update installs them", fix: "bin/studio update" };
      process.stdout.write(`status ${d.status}\ntitle ${d.title}\ndetail ${d.detail}\nfix ${d.fix}\n`);
      process.exit(0);
    }
    const r = install(stateDir, { uv: findUv(process.env), log: (s) => process.stdout.write(`${s}\n`) });
    process.stdout.write(r.changed ? "research MCP servers installed from config/research-mcp/requirements.txt\n" : "research MCP servers match config/research-mcp/requirements.txt\n");
  } catch (e) {
    process.stderr.write(`${String(e.message).slice(0, 400)}\n`);
    process.exit(1);
  }
}
