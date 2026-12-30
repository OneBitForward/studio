#!/usr/bin/env node
// studio web-guidance: Chrome's Modern Web Guidance at the exact version pinned in config/agent-tools.json.
//
//   node lib/web-guidance.js search "<query>" | retrieve <id>[,<id>...] | list [--categories | -c <name>]
//   node lib/web-guidance.js fetch           download and verify the pinned package (bootstrap and update)
//   node lib/web-guidance.js check CLAUDE_HOME   read-only state for `studio doctor`
//   node lib/web-guidance.js review-hash FILE.tgz  the integrity and tree values for a release under review
//
// Needs STUDIO_STATE_DIR (bin/studio sets it). The package lives in
// STUDIO_STATE_DIR/cache/modern-web-guidance/<version>-<first 12 hex of the sha512>/package.
//
// Fetch: `npm pack name@version` with scripts off, a fixed registry, no user, global or project npmrc, a clean
// working directory and a scrubbed environment. The tarball is read into memory once; its sha512 must equal the
// manifest before it is decompressed, and the same bytes are then unpacked by the strict reader below (regular
// files and directories under package/ only; no links, devices, absolute paths or ".."). The files must also
// match the tree hash committed in the manifest. The tree is moved into place with one rename; every run
// re-hashes it (about 20 ms) against the committed value and fetches again on any difference.
//
// Run: the package's own CLI, never npx, under Node's permission model (Node 25 or later required): it may read
// only its own directory, and may not write, open network connections, start processes or workers, or load addons. Its
// telemetry is also switched off three ways (DISABLE_TELEMETRY=1, --telemetry=false, and a .mwgrc of ours).
// Arguments are validated and passed as argv; output is stripped of terminal control sequences and invisible
// characters, upstream `npx modern-web-guidance...` commands in it are rewritten (rewriteInvocations), and capped.
import { spawn, spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  closeSync, constants, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readSync, readdirSync,
  readlinkSync, realpathSync, renameSync, rmSync, statSync, writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { constants as osConstants, tmpdir } from "node:os";
import { gunzipSync } from "node:zlib";
import { PLAIN_VERSION, REGISTRY, SHA512, isPackageName } from "./npm-registry.js";

export const TOOL = "modern-web-guidance";
export const REPO = realpathSync(resolve(dirname(fileURLToPath(import.meta.url)), ".."));
export const MANIFEST = "config/agent-tools.json";
export const MWGRC = '{"telemetry":false}\n';
export const MARKER = ".studio-verified.json";
export const LIMITS = {
  tarballBytes: 64 * 1024 * 1024,
  unpackedBytes: 96 * 1024 * 1024,
  files: 4000,
  pathChars: 240,
  queryChars: 200,
  ids: 10,
  output: 32 * 1024,
  outputDirBytes: 64 * 1024 * 1024,
  stderr: 4 * 1024,
  runMs: 30_000,
  fetchMs: 180_000,
};

export class WebGuidanceError extends Error {
  constructor(message, code = 1) {
    super(message);
    this.code = code;
  }
}
const usageError = (m) => new WebGuidanceError(m, 2);

export const USAGE = `Usage: studio web-guidance <command>

  search "<query>"            Find guides: a 2-5 word English query for one capability (e.g. "light dismiss dialog")
  retrieve <id>[,<id>...]     Print the guides with these ids (from search or list)
  list [--categories | -c <category>]   List guides, the categories, or one category's guides
  fetch                       Download and verify the pinned package (bootstrap and update do this)

Runs the version pinned in config/agent-tools.json, offline, in a sandbox. Never run the upstream package with npx or install its plugin.`;

// ---------- manifest ----------

const ENTRY = /^[a-z0-9][a-z0-9._-]*(\/[a-z0-9][a-z0-9._-]*)*\.mjs$/;
const DAY = /^\d{4}-\d{2}-\d{2}$/;

// loadManifest: the validated entry for the tool. Anything unexpected is refused, never guessed.
export function loadManifest(repo = REPO) {
  let data;
  try {
    data = JSON.parse(readFileSync(join(repo, MANIFEST), "utf8"));
  } catch (e) {
    throw new WebGuidanceError(`cannot read ${MANIFEST}: ${e.message}`);
  }
  const m = data?.[TOOL];
  const bad = (what) => new WebGuidanceError(`${MANIFEST}: ${TOOL} has an invalid ${what}`);
  if (!m || typeof m !== "object") throw new WebGuidanceError(`${MANIFEST} has no ${TOOL} entry`);
  if (m.package !== TOOL || !isPackageName(m.package)) throw bad("package");
  if (typeof m.version !== "string" || !PLAIN_VERSION.test(m.version)) throw bad("version (exact x.y.z)");
  if (typeof m.integrity !== "string" || !SHA512.test(m.integrity)) throw bad("integrity (sha512)");
  if (typeof m.entry !== "string" || !ENTRY.test(m.entry) || m.entry.split("/").includes("..")) throw bad("entry");
  if (typeof m.publishedAt !== "string" || Number.isNaN(Date.parse(m.publishedAt))) throw bad("publishedAt");
  if (typeof m.reviewedAt !== "string" || !DAY.test(m.reviewedAt)) throw bad("reviewedAt");
  if (typeof m.tree !== "string" || !/^[0-9a-f]{64}$/.test(m.tree)) throw bad("tree (sha256 of the unpacked files; see docs/web-guidance.md)");
  return m;
}

export const integrityHex = (integrity) => Buffer.from(integrity.slice("sha512-".length), "base64").toString("hex");
export const versionDirName = (m) => `${m.version}-${integrityHex(m.integrity).slice(0, 12)}`;
const VERSION_DIR = /^\d+\.\d+\.\d+-[0-9a-f]{12}$/;

// ---------- the cache directory ----------

// toolDir: STUDIO_STATE_DIR/cache/modern-web-guidance (absolute; not created here).
export function toolDir(env = process.env) {
  const state = env.STUDIO_STATE_DIR;
  if (!state || !isAbsolute(state)) throw new WebGuidanceError("STUDIO_STATE_DIR must be an absolute path (run through bin/studio)");
  return join(state, "cache", TOOL);
}

// privateDirProblem: why PATH is not a directory only this user controls ("" when it is).
export function privateDirProblem(path) {
  let st;
  try {
    st = lstatSync(path);
  } catch {
    return "missing";
  }
  if (st.isSymbolicLink()) return "is a symbolic link";
  if (!st.isDirectory()) return "is not a directory";
  if (typeof process.getuid === "function" && st.uid !== process.getuid()) return "is owned by another user";
  if (st.mode & 0o022) return "is writable by group or others";
  return "";
}

// A folder that already exists is fine whatever mkdir says (a read-only sandbox reports EPERM, not EEXIST).
function ensurePrivateDir(path) {
  try {
    mkdirSync(path, { mode: 0o700 });
  } catch (e) {
    if (e.code !== "EEXIST" && privateDirProblem(path) === "missing") throw new WebGuidanceError(`cannot create ${path}: ${e.message}. ${NO_FETCH}`);
  }
  const problem = privateDirProblem(path);
  if (problem) throw new WebGuidanceError(`refusing to use ${path}: it ${problem}. Fix: ${privateFix(path)}`);
}

// privateFix: what to do about a level that is not private.
export const privateFix = (path) => `make ${path} a real folder (not a link) that you own, then run: chmod go-w ${path}`;

// levels: the state directory and every level below it down to DIR (the tool directory).
const levels = (dir) => [dirname(dirname(dir)), dirname(dir), dir];

// ensureToolDir: create STATE/cache/modern-web-guidance. The state directory itself and every level below it must
// be a real directory (not a link), owned by this user and not writable by group or others.
export function ensureToolDir(env = process.env) {
  const dir = toolDir(env);
  const state = dirname(dirname(dir));
  try {
    mkdirSync(state, { recursive: true, mode: 0o700 });
  } catch (e) {
    if (privateDirProblem(state) === "missing") throw new WebGuidanceError(`cannot create ${state}: ${e.message}. ${NO_FETCH}`);
  }
  const problem = privateDirProblem(state);
  if (problem) throw new WebGuidanceError(`refusing to use ${state}: it ${problem}. Fix: ${privateFix(state)}`);
  ensurePrivateDir(dirname(dir));
  ensurePrivateDir(dir);
  return dir;
}

// ---------- the tar reader ----------

const cstr = (buf, start, len) => {
  const end = buf.indexOf(0, start);
  return buf.toString("utf8", start, end === -1 || end > start + len ? start + len : end);
};
function octal(buf, start, len, what) {
  if (buf[start] & 0x80) throw new WebGuidanceError(`refusing tar entry: binary ${what}`);
  const s = cstr(buf, start, len).trim();
  if (!/^[0-7]*$/.test(s)) throw new WebGuidanceError(`refusing tar entry: bad ${what}`);
  return s === "" ? 0 : parseInt(s, 8);
}
function checksumOk(header) {
  let sum = 0;
  for (let i = 0; i < 512; i++) sum += i >= 148 && i < 156 ? 32 : header[i];
  return octal(header, 148, 8, "checksum") === sum;
}
function paxPath(data) {
  let path;
  let off = 0;
  const text = data.toString("utf8");
  while (off < text.length) {
    const sp = text.indexOf(" ", off);
    const len = parseInt(text.slice(off, sp), 10);
    if (sp === -1 || !Number.isInteger(len) || len <= 0) throw new WebGuidanceError("refusing tar entry: bad pax header");
    const rec = text.slice(sp + 1, off + len - 1);
    const eq = rec.indexOf("=");
    const key = rec.slice(0, eq);
    // Only the path may be overridden; a pax size or link target is refused rather than interpreted.
    if (key === "path") path = rec.slice(eq + 1);
    else if (key === "size" || key === "linkpath" || key.startsWith("GNU.sparse")) throw new WebGuidanceError(`refusing tar entry: pax ${key}`);
    off += len;
  }
  return path;
}

// safeEntryPath: the path inside package/ ("" for package/ itself), or throws. No absolute paths, drive letters,
// backslashes, control characters, empty, "." or ".." segments, and nothing outside package/.
export function safeEntryPath(raw) {
  if (typeof raw !== "string" || raw.length === 0 || raw.length > LIMITS.pathChars) throw new WebGuidanceError("refusing tar entry: bad path length");
  // eslint-disable-next-line no-control-regex
  if (/[\u0000-\u001f\u007f\\]/.test(raw)) throw new WebGuidanceError("refusing tar entry: control character or backslash in path");
  if (raw.startsWith("/") || /^[A-Za-z]:/.test(raw)) throw new WebGuidanceError(`refusing tar entry: absolute path ${JSON.stringify(raw)}`);
  const parts = raw.replace(/\/$/, "").split("/");
  if (parts.some((p) => p === "" || p === "." || p === "..")) throw new WebGuidanceError(`refusing tar entry: ${JSON.stringify(raw)}`);
  if (parts[0] !== "package") throw new WebGuidanceError(`refusing tar entry outside package/: ${JSON.stringify(raw)}`);
  return parts.slice(1).join("/");
}

// parseTar: the regular files of an uncompressed tarball as [{path, data}], paths relative to package/.
// Throws on anything else: links, devices, FIFOs, GNU long names, duplicates, sizes past the limits.
export function parseTar(buf) {
  const files = [];
  const seen = new Map(); // path -> "file" | "dir"
  const folded = new Map(); // lower-case path -> path: paths differing only in case would collide on macOS
  let total = 0;
  let off = 0;
  let pendingPath;
  const claim = (path, kind) => {
    const parts = path.split("/");
    for (let i = 1; i < parts.length; i++) {
      const parent = parts.slice(0, i).join("/");
      if (seen.get(parent) === "file") throw new WebGuidanceError(`refusing tar entry: ${path} is inside a file`);
      seen.set(parent, "dir");
    }
    const had = seen.get(path);
    if (had === "file" || (had && kind === "file")) throw new WebGuidanceError(`refusing tar entry: duplicate ${path}`);
    const lower = path.toLowerCase();
    if (folded.has(lower) && folded.get(lower) !== path) throw new WebGuidanceError(`refusing tar entry: ${path} differs from ${folded.get(lower)} only in case`);
    folded.set(lower, path);
    seen.set(path, kind);
  };
  while (off + 512 <= buf.length) {
    const header = buf.subarray(off, off + 512);
    if (header.every((b) => b === 0)) return files;
    if (!checksumOk(header)) throw new WebGuidanceError("refusing tarball: bad header checksum");
    const size = octal(header, 124, 12, "size");
    const type = String.fromCharCode(header[156] || 0x30);
    const dataStart = off + 512;
    const next = dataStart + Math.ceil(size / 512) * 512;
    if (dataStart + size > buf.length) throw new WebGuidanceError("refusing tarball: entry past the end");
    const data = buf.subarray(dataStart, dataStart + size);
    off = next;
    if (type === "x") {
      pendingPath = paxPath(data);
      continue;
    }
    if (type === "g") continue;
    const prefix = cstr(header, 345, 155);
    const name = cstr(header, 0, 100);
    const raw = pendingPath ?? (prefix ? `${prefix}/${name}` : name);
    pendingPath = undefined;
    if (type === "5") {
      const p = safeEntryPath(raw);
      if (p) claim(p, "dir");
      continue;
    }
    if (type !== "0" && type !== "7") {
      const kinds = { 1: "hard link", 2: "symbolic link", 3: "character device", 4: "block device", 6: "FIFO", L: "GNU long name", K: "GNU long link" };
      throw new WebGuidanceError(`refusing tar entry: ${kinds[type] ?? `type ${JSON.stringify(type)}`} ${JSON.stringify(raw)}`);
    }
    const path = safeEntryPath(raw);
    if (!path) throw new WebGuidanceError("refusing tar entry: package/ as a file");
    claim(path, "file");
    total += size;
    if (files.length + 1 > LIMITS.files || total > LIMITS.unpackedBytes) throw new WebGuidanceError("refusing tarball: too many files or too large");
    files.push({ path, data });
  }
  throw new WebGuidanceError("refusing tarball: no end marker");
}

// ---------- verifying a tree ----------

// filesHash: sha256 over every file's path and content hash, sorted by path. The same value for the files
// parsed from the tarball (before anything is written) and for the unpacked tree (treeHash).
export function filesHash(files) {
  const h = createHash("sha256");
  for (const f of [...files].sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0))) {
    h.update(`${f.path}\0${createHash("sha256").update(f.data).digest("hex")}\n`);
  }
  return { tree: h.digest("hex"), files: files.length };
}

// treeHash: filesHash of a directory. Throws on anything that is not a regular file or a directory (a link
// planted after unpacking is never followed).
export function treeHash(root) {
  const files = [];
  const walk = (rel) => {
    for (const name of readdirSync(join(root, rel))) {
      const r = rel ? `${rel}/${name}` : name;
      const st = lstatSync(join(root, r));
      if (st.isDirectory()) walk(r);
      else if (st.isFile()) files.push({ path: r, data: readFileSync(join(root, r)) });
      else throw new WebGuidanceError(`unexpected non-file in the cache: ${r}`);
    }
  };
  walk("");
  return filesHash(files);
}

// inspectInstall: read-only. {state: "ok" | "absent" | "mismatch", dir, reason}.
export function inspectInstall(m, dir) {
  const vdir = join(dir, versionDirName(m));
  for (const level of levels(dir)) {
    const p = privateDirProblem(level);
    if (p === "missing") return { state: "absent", dir: vdir, reason: "not fetched yet" };
    if (p) return { state: "unsafe", dir: vdir, reason: `${level} ${p}`, fix: privateFix(level) };
  }
  const problem = privateDirProblem(vdir);
  if (problem === "missing") return { state: "absent", dir: vdir, reason: "not fetched yet" };
  if (problem) return { state: "unsafe", dir: vdir, reason: `${vdir} ${problem}`, fix: privateFix(vdir) };
  try {
    // Only package/ (a real directory) and the harness's two files; anything else, or a link, is a mismatch.
    const names = readdirSync(vdir).sort();
    if (names.join("/") !== [".mwgrc", MARKER, "package"].sort().join("/")) return { state: "mismatch", dir: vdir, reason: `unexpected entries in the cache folder: ${names.join(", ")}` };
    for (const n of [".mwgrc", MARKER]) if (!lstatSync(join(vdir, n)).isFile()) return { state: "mismatch", dir: vdir, reason: `${n} in the cache is not a regular file` };
    const pst = lstatSync(join(vdir, "package"));
    if (pst.isSymbolicLink() || !pst.isDirectory()) return { state: "mismatch", dir: vdir, reason: "package in the cache is not a real directory" };
    const marker = JSON.parse(readFileSync(join(vdir, MARKER), "utf8"));
    if (marker.integrity !== m.integrity || marker.version !== m.version) return { state: "mismatch", dir: vdir, reason: "the cached package is not the pinned one" };
    if (readFileSync(join(vdir, ".mwgrc"), "utf8") !== MWGRC) return { state: "mismatch", dir: vdir, reason: "the cached settings file was changed" };
    if (!lstatSync(join(vdir, "package", m.entry)).isFile()) return { state: "mismatch", dir: vdir, reason: "the entry script is missing" };
    const now = treeHash(join(vdir, "package"));
    // Compared with the committed hash, so a folder planted with a forged marker never verifies.
    if (now.tree !== m.tree || now.tree !== marker.tree || now.files !== marker.files) return { state: "mismatch", dir: vdir, reason: "the cached files changed since they were verified" };
  } catch (e) {
    return { state: "mismatch", dir: vdir, reason: `cannot verify the cache (${e.code ?? e.message})` };
  }
  return { state: "ok", dir: vdir, reason: "" };
}

// ---------- fetching ----------

const PROXY_VARS = ["HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy", "NO_PROXY", "no_proxy"];

// npmEnv: only PATH (to find npm and node), a throwaway HOME and TMPDIR, and proxy settings of a plain shape.
// No npm_config_*, NODE_OPTIONS or tokens survive. A proxy cannot change what is installed: the hash decides.
export function npmEnv(env, tmp) {
  const out = { PATH: env.PATH ?? "/usr/bin:/bin", HOME: join(tmp, "home"), TMPDIR: join(tmp, "tmp"), LANG: "C" };
  for (const k of PROXY_VARS) {
    // eslint-disable-next-line no-control-regex
    if (typeof env[k] === "string" && env[k].length <= 1024 && !/[\u0000-\u001f\u007f]/.test(env[k])) out[k] = env[k];
  }
  return out;
}

// prepareNpmDirs: the throwaway folders and empty config files npm runs with. work/package.json makes work/ the
// npm project root, so npm reads no .npmrc from any folder above it (the state or cache folders, or home).
export function prepareNpmDirs(tmp) {
  for (const d of ["home", "tmp", "out", "npm-cache", "work"]) mkdirSync(join(tmp, d), { mode: 0o700 });
  for (const f of ["user-npmrc", "global-npmrc"]) writeFileSync(join(tmp, f), "", { mode: 0o600 });
  writeFileSync(join(tmp, "work", "package.json"), "{}\n", { mode: 0o600 });
}

// npmArgs: `npm pack` of exactly name@version from the public registry, scripts off, empty user/global config.
export function npmArgs(m, tmp) {
  return [
    "pack", `${m.package}@${m.version}`, "--ignore-scripts", `--registry=${REGISTRY}`, `--pack-destination=${join(tmp, "out")}`,
    `--cache=${join(tmp, "npm-cache")}`, `--userconfig=${join(tmp, "user-npmrc")}`, `--globalconfig=${join(tmp, "global-npmrc")}`, "--json", "--loglevel=error",
    "--no-fund", "--no-audit", "--no-update-notifier",
  ];
}

// readTarball: the single regular .tgz npm wrote, read once through a descriptor that does not follow links.
function readTarball(outDir) {
  const names = readdirSync(outDir);
  if (names.length !== 1 || !names[0].endsWith(".tgz")) throw new WebGuidanceError(`npm pack produced ${names.length} files, expected one .tgz`);
  let fd;
  try {
    fd = openSync(join(outDir, names[0]), constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0));
  } catch (e) {
    throw new WebGuidanceError(`cannot open the downloaded tarball (${e.code ?? e.message})`);
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.size > LIMITS.tarballBytes) throw new WebGuidanceError("npm pack produced something that is not a plausible tarball");
    const buf = Buffer.alloc(st.size);
    let got = 0;
    while (got < st.size) {
      const n = readSync(fd, buf, got, st.size - got, got);
      if (n === 0) break;
      got += n;
    }
    if (got !== st.size) throw new WebGuidanceError("the tarball changed while it was read");
    return buf;
  } finally {
    closeSync(fd);
  }
}

export const sri = (buf) => `sha512-${createHash("sha512").update(buf).digest("base64")}`;

// unpackVerified: hash first; only bytes that match the manifest are decompressed and parsed.
export function unpackVerified(m, buf, stage) {
  const got = sri(buf);
  if (got !== m.integrity) throw new WebGuidanceError(`refusing the download: its sha512 (${got.slice(0, 24)}...) does not match config/agent-tools.json`);
  let tar;
  try {
    tar = gunzipSync(buf, { maxOutputLength: LIMITS.unpackedBytes + 4 * 1024 * 1024 });
  } catch (e) {
    throw new WebGuidanceError(`cannot decompress the tarball: ${e.message}`);
  }
  const files = parseTar(tar);
  if (!files.some((f) => f.path === m.entry)) throw new WebGuidanceError(`the package has no ${m.entry}`);
  if (filesHash(files).tree !== m.tree) throw new WebGuidanceError("refusing the download: its files do not match the tree hash in config/agent-tools.json");
  const pkg = join(stage, "package");
  try {
    mkdirSync(pkg, { mode: 0o700 });
    for (const f of files) {
      const target = join(pkg, f.path);
      mkdirSync(dirname(target), { recursive: true, mode: 0o755 });
      // "wx": create only; never write through something that already exists (or a planted link).
      writeFileSync(target, f.data, { flag: "wx", mode: 0o644 });
    }
    writeFileSync(join(stage, ".mwgrc"), MWGRC, { flag: "wx", mode: 0o644 });
  } catch (e) {
    throw new WebGuidanceError(`cannot unpack the package (${e.code ?? e.message}); nothing was installed`);
  }
  const { tree, files: count } = treeHash(pkg);
  if (tree !== m.tree) throw new WebGuidanceError("the unpacked files do not match the tree hash in config/agent-tools.json");
  writeFileSync(join(stage, MARKER), `${JSON.stringify({ tool: TOOL, version: m.version, integrity: m.integrity, tree, files: count })}\n`, { flag: "wx", mode: 0o644 });
}

// fetchInstall: download, verify, unpack and move into place. Returns the version directory.
export function fetchInstall(m, dir, { env = process.env, npm = "npm", timeoutMs = LIMITS.fetchMs, log = () => {}, lock = {} } = {}) {
  const tmp = mkdtempSync(join(dir, ".fetch-"));
  try {
    prepareNpmDirs(tmp);
    log(`fetching Modern Web Guidance ${m.version} (pinned in ${MANIFEST}) ...`);
    const r = spawnSync(npm, npmArgs(m, tmp), {
      cwd: join(tmp, "work"), env: npmEnv(env, tmp), encoding: "utf8", timeout: timeoutMs, killSignal: "SIGKILL",
      stdio: ["ignore", "pipe", "pipe"], maxBuffer: 1024 * 1024, shell: false,
    });
    if (r.error) {
      const why = r.error.code === "ENOENT" ? "npm is not installed (brew install node)" : r.error.code === "ETIMEDOUT" ? "npm timed out" : r.error.message;
      throw new WebGuidanceError(`cannot fetch Modern Web Guidance ${m.version}: ${why}`);
    }
    if (r.status !== 0) {
      const last = safeText(r.stderr || "").trim().split("\n").filter(Boolean).slice(-2).join(" ").slice(0, 300);
      throw new WebGuidanceError(`cannot fetch Modern Web Guidance ${m.version} (offline, or the registry refused): ${last || `npm exited ${r.status}`}`);
    }
    const buf = readTarball(join(tmp, "out"));
    const stage = join(tmp, "stage");
    mkdirSync(stage, { mode: 0o700 });
    unpackVerified(m, buf, stage);
    const final = join(dir, versionDirName(m));
    // Only the lock holder changes the version folder, and it never moves one that verifies: a concurrent run that
    // finished first wins, and this copy is discarded. So a reader never loses a verified folder it is using.
    withInstallLock(dir, () => {
      if (inspectInstall(m, dir).state === "ok") return;
      if (privateDirProblem(final) !== "missing") renameSync(final, join(tmp, "old"));
      try {
        renameSync(stage, final);
      } catch (e) {
        throw new WebGuidanceError(`cannot move the package into place: ${e.message}`);
      }
    }, lock);
    return final;
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

export const LOCK = ".install-lock";
const sleepMs = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const pidAlive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === "EPERM";
  }
};

// lockOwner: the {pid, at} a lock holder wrote, or null.
function lockOwner(lock) {
  try {
    const o = JSON.parse(readFileSync(join(lock, "owner"), "utf8"));
    return Number.isInteger(o.pid) && Number.isFinite(o.at) ? o : null;
  } catch {
    return null;
  }
}
// lockIsStale: a lock whose owner process is gone, that is older than STALE_MS (a reused pid), or that has no owner
// file a second after it was made (its maker died between mkdir and writing the owner).
function lockIsStale(lock, owner, now, staleMs) {
  if (owner) return !pidAlive(owner.pid) || now - owner.at > staleMs;
  try {
    return now - lstatSync(lock).mtimeMs > 1000;
  } catch {
    return false; // gone meanwhile: retry mkdir
  }
}

// withInstallLock: run FN while holding DIR/.install-lock, an exclusive mkdir with an owner file (pid and time).
// A stale lock is moved aside under a unique name and removed only if it is still the one judged stale. Waits up to
// waitMs, then fails with a clear error. The work done under the lock is only checks and renames (milliseconds).
export function withInstallLock(dir, fn, { waitMs = 30_000, staleMs = 600_000, pollMs = 25 } = {}) {
  const lock = join(dir, LOCK);
  const deadline = Date.now() + waitMs;
  for (;;) {
    try {
      mkdirSync(lock, { mode: 0o700 });
      break;
    } catch (e) {
      if (e.code !== "EEXIST") throw new WebGuidanceError(`cannot take the install lock (${e.code ?? e.message})`);
    }
    const owner = lockOwner(lock);
    if (lockIsStale(lock, owner, Date.now(), staleMs)) {
      const aside = `${lock}-stale-${randomBytes(6).toString("hex")}`;
      try {
        renameSync(lock, aside);
        const moved = lockOwner(aside);
        const same = owner ? moved && moved.pid === owner.pid && moved.at === owner.at : !moved;
        if (same) rmSync(aside, { recursive: true, force: true });
        else renameSync(aside, lock); // a fresh lock was taken meanwhile: give it back
      } catch {
        // another run handled it
      }
      continue;
    }
    if (Date.now() > deadline) throw new WebGuidanceError(`another studio web-guidance run holds ${lock}; try again, or remove it if no such run exists`);
    sleepMs(pollMs);
  }
  try {
    writeFileSync(join(lock, "owner"), `${JSON.stringify({ pid: process.pid, at: Date.now() })}\n`, { flag: "wx", mode: 0o600 });
    return fn();
  } finally {
    rmSync(lock, { recursive: true, force: true });
  }
}

// prune: remove other versions and fetch leftovers older than an hour (only names this module creates).
export function prune(m, dir, now = Date.now()) {
  const keep = versionDirName(m);
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    let st;
    try {
      st = lstatSync(p);
    } catch {
      continue;
    }
    const stale = (VERSION_DIR.test(name) && name !== keep) || ((name.startsWith(".fetch-") || name.startsWith(".run-")) && now - st.mtimeMs > 3_600_000);
    const staleLock = name.startsWith(`${LOCK}-stale-`) && now - st.mtimeMs > 3_600_000;
    if ((stale || staleLock) && st.isDirectory() && !st.isSymbolicLink()) rmSync(p, { recursive: true, force: true });
  }
  pruneOutput(dir, now);
}

// pruneOutput: overflow files in DIR/output older than a day, then the oldest ones while the folder holds more than
// maxBytes. Regular files only; a link (folder or file) is never followed or removed through.
export function pruneOutput(dir, now = Date.now(), maxBytes = LIMITS.outputDirBytes) {
  const out = join(dir, "output");
  let st;
  try {
    st = lstatSync(out);
  } catch {
    return;
  }
  if (!st.isDirectory() || st.isSymbolicLink()) return;
  const files = [];
  for (const f of readdirSync(out)) {
    const fp = join(out, f);
    let fst;
    try {
      fst = lstatSync(fp);
    } catch {
      continue;
    }
    if (!fst.isFile()) continue;
    if (now - fst.mtimeMs > 86_400_000) rmSync(fp, { force: true });
    else files.push({ fp, size: fst.size, at: fst.mtimeMs });
  }
  let total = files.reduce((a, f) => a + f.size, 0);
  for (const f of files.sort((a, b) => a.at - b.at)) {
    if (total <= maxBytes) break;
    rmSync(f.fp, { force: true });
    total -= f.size;
  }
}

// Where the cache cannot be filled (a Product Lead session's sandbox: no network, the cache read-only).
export const NO_FETCH = "Without network or with a read-only cache (as in a Product Lead session) this cannot work: do not retry, ask the Director to run studio web-guidance fetch, then search again";

// ensureInstalled: the verified version directory, fetching when absent or not matching.
export function ensureInstalled(m, opts = {}) {
  const dir = ensureToolDir(opts.env);
  const now = inspectInstall(m, dir);
  if (now.state === "ok") {
    try {
      pruneOutput(dir);
    } catch {
      // Pruning is housekeeping only.
    }
    return now.dir;
  }
  if (now.state === "mismatch") opts.log?.(`re-fetching: ${now.reason}`);
  try {
    fetchInstall(m, dir, opts);
  } catch (e) {
    const why = e instanceof WebGuidanceError ? e.message : `cannot fetch Modern Web Guidance ${m.version}: ${e.code ?? e.message}`;
    throw new WebGuidanceError(`${why}. ${NO_FETCH}`);
  }
  const after = inspectInstall(m, dir);
  if (after.state !== "ok") throw new WebGuidanceError(`the fetched package did not verify: ${after.reason}`);
  try {
    prune(m, dir);
  } catch {
    // Pruning is housekeeping only.
  }
  return after.dir;
}

// ---------- arguments ----------

const QUERY = /^[\p{L}\p{N}][\p{L}\p{N} .,'()/:+#&_-]*$/u;
const IDS = /^[a-z0-9-]+(,[a-z0-9-]+)*$/;
const ID = /^[a-z0-9][a-z0-9-]*$/;

// cliArgs: the argv for the package's CLI, or a usage error. Only search, retrieve and list exist here; options
// are only the ones list accepts, and every user value goes after "--" or into one --category=value.
export function cliArgs(argv) {
  const [sub, ...rest] = argv;
  if (sub === "search") {
    if (rest.length === 0) throw usageError('search needs a query, e.g. studio web-guidance search "light dismiss dialog"');
    if (rest.some((a) => a.startsWith("-"))) throw usageError("search takes only a query, no options");
    const query = rest.join(" ").replace(/ +/g, " ").trim();
    if (query.length > LIMITS.queryChars) throw usageError(`the query is longer than ${LIMITS.queryChars} characters; use 2-5 words`);
    if (!QUERY.test(query)) throw usageError("the query may contain letters, digits, spaces and . , ' ( ) / : + # & _ - only, starting with a letter or digit");
    return ["search", "--", query];
  }
  if (sub === "retrieve") {
    if (rest.length === 0) throw usageError("retrieve needs one or more ids, e.g. studio web-guidance retrieve light-dismiss-a-dialog");
    const joined = rest.join(",");
    if (!IDS.test(joined)) throw usageError("ids are lowercase letters, digits and -, separated by commas");
    const ids = [...new Set(joined.split(","))];
    if (!ids.every((id) => ID.test(id))) throw usageError("an id cannot start with -");
    if (ids.length > LIMITS.ids) throw usageError(`at most ${LIMITS.ids} ids at a time`);
    return ["retrieve", "--", ids.join(",")];
  }
  if (sub === "list") {
    if (rest.length === 0) return ["list"];
    if (rest.length === 1 && rest[0] === "--categories") return ["list", "--categories"];
    let cat;
    if (rest.length === 2 && (rest[0] === "-c" || rest[0] === "--category")) cat = rest[1];
    else if (rest.length === 1 && rest[0].startsWith("--category=")) cat = rest[0].slice("--category=".length);
    if (cat === undefined) throw usageError("list takes nothing, --categories, or -c <category>");
    if (!IDS.test(cat) || !cat.split(",").every((c) => ID.test(c))) throw usageError("a category is lowercase letters, digits and -");
    return ["list", `--category=${cat}`];
  }
  throw usageError(sub === undefined ? USAGE : `unknown command: ${JSON.stringify(String(sub).slice(0, 40))}\n${USAGE}`);
}

// ---------- running ----------

// clean: text without terminal control sequences (CSI, OSC, DCS and other escapes, in 7-bit and C1 form), other
// control characters (tab and newline stay), format characters or other invisible code points, so a guide cannot
// drive the terminal or hide text. An unterminated string sequence (OSC, DCS, SOS, PM, APC) removes at most the
// rest of its line or 4 KB, never the rest of the output. Unicode spaces (no-break, ideographic) become spaces.
export function clean(text) {
  return String(text)
    .replace(/(\u001b\[|\u009b)[0-?]*[ -/]*[@-~]/g, "")
    .replace(/(\u001b[\]PX^_]|[\u0090\u0098\u009d\u009e\u009f])[^\u0007\u001b\u009c\n]{0,4096}(\u0007|\u001b\\|\u009c)?/g, "")
    .replace(/\u001b[ -/]*[0-~]?/g, "")
    .replace(/[\u2028\u2029]/g, "\n")
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, "")
    // Invisible characters: every format character (\p{Cf}: zero-width, bidirectional controls, tag characters,
    // soft hyphen ...) and every other default-ignorable code point (variation selectors, fillers ...).
    .replace(/[\p{Cf}\p{Default_Ignorable_Code_Point}]/gu, "")
    .replace(/\p{Zs}/gu, " ");
}

// ---------- rewriting upstream commands in the output ----------

export const NOT_HERE = "(not available in this harness)";
const PKG = TOOL;
// A package-manager word starts a command (npx, npm exec/install/x, pnpm dlx/add, yarn dlx/add, bun x/add ...), also
// when given as a path (/usr/local/bin/npx, ./node_modules/.bin/npx).
const RUNNERS = ["pnpx", "bunx", "pnpm", "yarn", "npx", "npm", "bun"];
// Between the runner and the package only these may appear for the command to map onto the wrapper.
const PREFIX_OK = new Set(["-y", "--yes", "--", "exec", "x", "dlx"]);
// Upstream's own subcommands: the bare binary name followed by one of them is an invocation, not prose.
const UPSTREAM_SUBS = new Set(["search", "retrieve", "list", "install", "uninstall", "update", "legacy-scan", "analyze", "set-baseline",
  "set-allow-origin-trials", "set-allow-volatile-features", "help", "--help", "-h", "--version", "-v"]);
const LONGEST = 400;
const BEFORE_OK = new Set([" ", "\t", "\n", "`", '"', "'", "(", ";", "|", "&", "<", ">", "/", "=", "\u00a0", "\u3000"]);
const TOKEN_START = /[\s`"'(;|&<>=]/;
const SPEC_END = new Set([" ", "\t", "\n", "`", '"', "'", ")", "(", ",", ";", "]", "[", "<", ">", "|", "&", "*"]);
const INVISIBLE = /[\p{Cf}\p{Default_Ignorable_Code_Point}]/u;
const asciiLower = (s) => s.replace(/[A-Z]+/g, (x) => x.toLowerCase()); // same length, unlike toLowerCase()
const SPACE = /[ \t\u00a0\u1680\u2000-\u200a\u202f\u205f\u3000]/;
const isSpaceAt = (text, i) => (i < text.length && SPACE.test(text[i])) || (text[i] === "\\" && text[i + 1] === "\n");
const spaceLen = (text, i) => (text[i] === "\\" ? 2 : 1);
const SPACE_AFTER = /\s/;

// runnerAt: the length of a runner word starting at I (lowercase TEXT), or 0.
function runnerAt(lower, i, spaceAfter = (t, j) => isSpaceAt(t, j)) {
  if (i > 0 && !BEFORE_OK.has(lower[i - 1])) return 0;
  for (const r of RUNNERS) if (lower.startsWith(r, i) && spaceAfter(lower, i + r.length)) return r.length;
  return 0;
}

// commandEnd: the first newline, backtick, ) ; | & < or > outside quotes; backslash-newline continues the command.
function commandEnd(text, from) {
  let quote = "";
  for (let i = from; i < text.length; i++) {
    const c = text[i];
    if (c === "\\" && text[i + 1] === "\n") {
      i++;
      continue;
    }
    if (c === "\n") return i;
    if (quote) {
      if (c === quote) quote = "";
    } else if (c === '"' || c === "'") quote = c;
    else if ("`);|&<>".includes(c)) return i;
  }
  return text.length;
}

function tokens(cmd) {
  const out = [];
  let cur = "";
  let quote = "";
  for (let i = 0; i < cmd.length; i++) {
    const c = cmd[i];
    if (quote) {
      cur += c;
      if (c === quote) quote = "";
    } else if (isSpaceAt(cmd, i)) {
      if (cur) out.push(cur);
      cur = "";
      i += spaceLen(cmd, i) - 1;
    } else {
      if (c === '"' || c === "'") quote = c;
      cur += c;
    }
  }
  if (cur) out.push(cur);
  return out;
}

// unquote: the value of one fully quoted token; anything else unchanged (validation then refuses stray quotes).
const unquote = (t) => (t.length >= 2 && (t[0] === '"' || t[0] === "'") && t.at(-1) === t[0] && !t.slice(1, -1).includes(t[0]) ? t.slice(1, -1) : t);
const DROP = new Set(["-y", "--yes", "--", "--offline", "-q", "--quiet"]);

// studioForm: the wrapper command for upstream's SUB and ARGS, only when they pass the wrapper's own validation.
function studioForm(sub, args) {
  let a;
  try {
    a = cliArgs([sub, ...args.map(unquote)]);
  } catch {
    return NOT_HERE;
  }
  if (a[0] === "search") return `studio web-guidance search "${a[2]}"`;
  if (a[0] === "retrieve") return `studio web-guidance retrieve ${a[2]}`;
  if (a[1] === "--categories") return "studio web-guidance list --categories";
  return a[1] ? `studio web-guidance list -c ${a[1].slice("--category=".length)}` : "studio web-guidance list";
}

// rewriteCommand: one command naming the package (after a runner, or the bare binary), as the studio command or
// NOT_HERE. Anything unusual (other prefixes, other subcommands, odd arguments) is NOT_HERE.
function rewriteCommand(cmd, hasRunner) {
  const t = tokens(cmd);
  const k = t.findIndex((x) => {
    const v = asciiLower(unquote(x));
    return v === PKG || v.startsWith(`${PKG}@`);
  });
  if (k === -1 || (hasRunner && !t.slice(0, k).every((x) => PREFIX_OK.has(asciiLower(x))))) return NOT_HERE;
  const rest = [];
  for (let i = k + 1; i < t.length; i++) {
    const v = asciiLower(t[i]);
    if (v === "--skill-version") i++;
    else if (!DROP.has(v) && !v.startsWith("--skill-version=") && !v.startsWith("--telemetry")) rest.push(t[i]);
  }
  const sub = rest.length ? asciiLower(rest[0]) : "";
  if (sub !== "search" && sub !== "retrieve" && sub !== "list") return NOT_HERE;
  return studioForm(sub, rest.slice(1));
}

// pkgInvocationAt: whether the bare binary name at I (lowercase TEXT) is followed by one of upstream's subcommands.
function pkgInvocationAt(lower, i) {
  if (i > 0 && !BEFORE_OK.has(lower[i - 1])) return false;
  let j = i + PKG.length;
  if (lower[j] === "@") while (j < lower.length && !SPEC_END.has(lower[j])) j++;
  if (!isSpaceAt(lower, j)) return false;
  while (isSpaceAt(lower, j)) j += spaceLen(lower, j);
  let e = j;
  while (e < lower.length && !SPEC_END.has(lower[e]) && !isSpaceAt(lower, e)) e++;
  return UPSTREAM_SUBS.has(lower.slice(j, e));
}

// lineTracker: walks TEXT forward once, knowing for any later index where its line starts (a backslash-newline
// continues the line), whether that line is inside a fenced code block (``` or ~~~), how many backticks came
// before the index on that line and where the last one is.
function lineTracker(text) {
  const st = { at: 0, lineStart: 0, ticks: 0, lastTick: -1, fenced: false };
  let fence = false;
  const lineAt = (k) => {
    let j = k;
    while (j < k + 3 && text[j] === " ") j++;
    const isFence = text.startsWith("```", j) || text.startsWith("~~~", j);
    st.fenced = fence && !isFence;
    if (isFence) fence = !fence;
  };
  lineAt(0);
  return (i) => {
    for (; st.at < i; st.at++) {
      const c = text[st.at];
      if (c === "\n" && text[st.at - 1] !== "\\") {
        st.lineStart = st.at + 1;
        st.ticks = 0;
        lineAt(st.lineStart);
      } else if (c === "`") {
        st.ticks++;
        st.lastTick = st.at;
      }
    }
    return st;
  };
}

// segmentAround: the command line holding a command found at I (tracker already at I) and ending at END: inside
// an inline code span (an odd number of backticks before it on a line outside a fenced block) from after the
// opening backtick to the closing one, otherwise the whole line (a fenced or plain line). Never starts before FLOOR.
function segmentAround(text, st, end, floor) {
  const inSpan = !st.fenced && st.ticks % 2 === 1;
  let e = end;
  while (e < text.length && !(text[e] === "\n" && text[e - 1] !== "\\") && !(inSpan && text[e] === "`")) e++;
  return { start: Math.max(inSpan ? st.lastTick + 1 : st.lineStart, floor), end: e, inSpan, fenced: st.fenced };
}

// chainedAt: whether the command from START to END is part of a compound command line in SEG: an operator,
// redirection or subshell after it, an operator, subshell or assignment before it on the same command line, or a
// backtick (command substitution) around it where it cannot be a markdown code span.
function chainedAt(text, seg, start, end) {
  const before = text.slice(seg.start, start);
  const after = text[end];
  return CHAIN_AFTER.has(after) || CHAIN_BEFORE.test(before) || (!seg.inSpan && after === "`") || (seg.fenced && before.includes("`"));
}

const CHAIN_AFTER = new Set([";", "|", "&", "<", ">", ")"]);
const CHAIN_BEFORE = /[;|&<>()=]/;

// rewriteInvocations: upstream text tells agents to run `npx -y modern-web-guidance@latest retrieve "id"` and
// similar. Such a command (a runner command naming the package anywhere, in any case, or the bare binary with an
// upstream subcommand) becomes `studio web-guidance ...` when its arguments pass the wrapper's validation, and
// NOT_HERE otherwise (also when longer than LONGEST characters). When it is part of a compound command line (an
// operator, redirection, subshell or assignment before or after it on the same line), the whole command line
// becomes NOT_HERE, so no runnable prefix or suffix survives. Any remaining modern-web-guidance@<spec> becomes
// NOT_HERE. Linear time: the scan, and the line tracker, only move forward.
export function rewriteInvocations(text) {
  const lower = asciiLower(text);
  const track = lineTracker(text);
  let out = "";
  let pos = 0;
  let i = 0;
  let nextPkg = lower.indexOf(PKG);
  while (i < text.length && nextPkg !== -1) {
    if (nextPkg < i) {
      nextPkg = lower.indexOf(PKG, i);
      if (nextPkg === -1) break;
    }
    const r = runnerAt(lower, i);
    const bare = r === 0 && i === nextPkg && pkgInvocationAt(lower, i);
    if (r === 0 && !bare) {
      i++;
      continue;
    }
    let end = commandEnd(text, i + (r || PKG.length));
    if (bare || nextPkg < end) {
      // A runner given as a path (/usr/local/bin/npx) is replaced with its whole path.
      let start = i;
      while (start > pos && !TOKEN_START.test(text[start - 1])) start--;
      const st = track(start);
      const seg = segmentAround(text, st, end, pos);
      if (chainedAt(text, seg, start, end)) {
        out += text.slice(pos, seg.start) + NOT_HERE;
        end = seg.end;
      } else {
        const cmd = text.slice(i + r, end);
        const trail = cmd.length - cmd.trimEnd().length;
        out += text.slice(pos, start) + (end - i > LONGEST ? NOT_HERE : rewriteCommand(cmd, r > 0)) + cmd.slice(cmd.length - trail);
      }
      pos = end;
    }
    i = Math.max(end, i + 1);
  }
  out += text.slice(pos);
  // Any modern-web-guidance@<spec> left (plugin ids, allowlist text).
  const outLower = asciiLower(out);
  let res = "";
  let from = 0;
  for (let at = outLower.indexOf(`${PKG}@`); at !== -1; at = outLower.indexOf(`${PKG}@`, from)) {
    let e = at + PKG.length + 1;
    while (e < out.length && !SPEC_END.has(out[e])) e++;
    res += out.slice(from, at) + NOT_HERE;
    from = e;
  }
  return res + out.slice(from);
}

// refuseHidden: before cleaning, a runner command with an invisible character in it (which cleaning would remove,
// perhaps joining a name) makes its whole command line (inline code span or line) NOT_HERE.
export function refuseHidden(text) {
  const lower = asciiLower(text);
  const track = lineTracker(text);
  let out = "";
  let pos = 0;
  for (let i = 0; i < text.length; ) {
    const r = runnerAt(lower, i, (t, j) => SPACE_AFTER.test(t[j] ?? "") || t[j] === "\\");
    if (r === 0) {
      i++;
      continue;
    }
    let end = commandEnd(text, i + r);
    if (INVISIBLE.test(text.slice(i, end))) {
      const seg = segmentAround(text, track(i), end, pos);
      out += text.slice(pos, seg.start) + NOT_HERE;
      pos = end = seg.end;
    }
    i = Math.max(end, i + 1);
  }
  return out + text.slice(pos);
}

// safeText: what reaches the agent: hidden-character commands refused, cleaned, then rewritten.
export const safeText = (text) => rewriteInvocations(clean(refuseHidden(String(text))));

// sandboxFlags: Node's permission model, reading only DIR. Without --allow-net, Node 25+ denies network access
// (runCli refuses older Node), and without --allow-child-process no process (such as the telemetry watchdog) starts.
export function sandboxFlags(dir) {
  return ["--permission", `--allow-fs-read=${dir}`, "--disallow-code-generation-from-strings"];
}

export const MIN_NODE = 25;

// sandboxProblem: why this Node cannot run the tool sandboxed ("" when it can). The permission model must cover the
// network (--allow-net exists from Node 25), so the sandbox, not only the telemetry opt-outs, keeps it offline.
export function sandboxProblem(flags = process.allowedNodeEnvironmentFlags, version = process.version) {
  if (flags.has("--permission") && flags.has("--allow-net")) return "";
  return `Node ${version} cannot keep the guidance tool off the network (its permission model has no network control); Node ${MIN_NODE} or later is needed`;
}

// pruneRuns: remove .run-* folders older than five minutes (a run is at most LIMITS.runMs): real folders only.
export function pruneRuns(tool, now = Date.now()) {
  for (const name of readdirSync(tool)) {
    if (!name.startsWith(".run-")) continue;
    const p = join(tool, name);
    let st;
    try {
      st = lstatSync(p);
    } catch {
      continue; // removed by another run meanwhile
    }
    if (st.isDirectory() && !st.isSymbolicLink() && now - st.mtimeMs > 300_000) rmSync(p, { recursive: true, force: true });
  }
}

const SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"];

// runCli: the tool, sandboxed. stdout and stderr go to files in a private .run-* folder (opened here and handed over
// as descriptors), so output is complete even when the tool exits right after writing, and the tool sees stdout as
// a file and never tries its own temp-file fallback. The output size is watched while it runs (killed past
// maxBytes); the folder is removed however the run ends (signals, errors, exit).
export async function runCli(vdir, m, args, {
  timeoutMs = LIMITS.runMs, node = process.execPath, flags = process.allowedNodeEnvironmentFlags, maxBytes = LIMITS.tarballBytes, pollMs = 20,
} = {}) {
  const problem = sandboxProblem(flags);
  if (problem) throw new WebGuidanceError(`${problem}. Fix: brew upgrade node`);
  const dir = realpathSync(vdir);
  try {
    pruneRuns(dirname(dir)); // leftovers of older versions, which made the run folder in the cache
  } catch {
    // housekeeping only (a read-only cache)
  }
  // In the system temporary folder, not the cache, so a run works where the cache is read-only.
  const io = mkdtempSync(join(tmpdir(), "studio-web-guidance-run-"));
  const fds = [];
  let child = null;
  let done = false;
  const cleanup = () => {
    if (done) return;
    done = true;
    if (child && child.exitCode === null && child.signalCode === null) {
      try {
        child.kill("SIGKILL");
      } catch {
        // gone
      }
    }
    for (const fd of fds) {
      try {
        closeSync(fd);
      } catch {
        // already closed
      }
    }
    rmSync(io, { recursive: true, force: true });
  };
  const onSignal = (sig) => {
    try {
      child?.kill("SIGKILL");
    } catch {
      // gone
    }
    cleanup();
    process.exit(128 + (osConstants.signals[sig] ?? 1));
  };
  const handlers = SIGNALS.map((s) => [s, () => onSignal(s)]);
  for (const [s, h] of handlers) process.on(s, h);
  process.on("exit", cleanup);
  try {
    fds.push(openSync(join(io, "out"), "wx", 0o600), openSync(join(io, "err"), "wx", 0o600));
    let tooMuch = false;
    let timedOut = false;
    const result = await new Promise((resolveRun) => {
      child = spawn(node, [...sandboxFlags(dir), join(dir, "package", m.entry), "--telemetry=false", ...args], {
        cwd: dir,
        env: { DISABLE_TELEMETRY: "1", HOME: dir, TMPDIR: dir, NO_COLOR: "1", PATH: "/usr/bin:/bin", LANG: "C.UTF-8" },
        stdio: ["ignore", fds[0], fds[1]], shell: false,
      });
      const kill = () => child.kill("SIGKILL");
      const watch = setInterval(() => {
        if (fstatSync(fds[0]).size + fstatSync(fds[1]).size > maxBytes) {
          tooMuch = true;
          kill();
        }
      }, pollMs);
      const timer = setTimeout(() => {
        timedOut = true;
        kill();
      }, timeoutMs);
      const finish = (v) => {
        clearInterval(watch);
        clearTimeout(timer);
        resolveRun(v);
      };
      child.once("error", (error) => finish({ error }));
      child.once("exit", (code) => finish({ code }));
    });
    if (result.error) throw new WebGuidanceError(`cannot run the guidance tool: ${result.error.message}`);
    if (timedOut) throw new WebGuidanceError(`the guidance tool took longer than ${timeoutMs / 1000}s`);
    if (tooMuch || fstatSync(fds[0]).size + fstatSync(fds[1]).size > maxBytes) throw new WebGuidanceError(`the guidance tool wrote more than ${maxBytes} bytes; stopped`);
    return { status: result.code ?? 1, stdout: safeText(readFileSync(join(io, "out"), "utf8")), stderr: safeText(readFileSync(join(io, "err"), "utf8")) };
  } finally {
    for (const [s, h] of handlers) process.off(s, h);
    process.off("exit", cleanup);
    cleanup();
  }
}

// capOutput: at most LIMITS.output bytes inline; the rest goes to a private file under the cache, named in a note.
export function capOutput(text, dir, sub, limit = LIMITS.output) {
  if (Buffer.byteLength(text, "utf8") <= limit) return text;
  let head = Buffer.from(text, "utf8").subarray(0, limit).toString("utf8").replace(/\uFFFD$/, "");
  const nl = head.lastIndexOf("\n");
  if (nl > limit / 2) head = head.slice(0, nl + 1);
  const name = `${sub}-${Date.now()}-${randomBytes(6).toString("hex")}.txt`;
  let file = join(dir, "output", name);
  try {
    ensurePrivateDir(join(dir, "output"));
    writeFileSync(file, text, { flag: "wx", mode: 0o600 });
  } catch {
    // a read-only cache: the system temporary folder instead
    file = join(mkdtempSync(join(tmpdir(), "studio-web-guidance-out-")), name);
    writeFileSync(file, text, { flag: "wx", mode: 0o600 });
  }
  return `${head}\n[studio web-guidance: output cut at ${limit} of ${Buffer.byteLength(text, "utf8")} bytes. The full output is in ${file} - read the rest of that file with your file-reading tool.]\n`;
}

// ---------- doctor ----------

const UPSTREAM_KEY = /^modern-web-guidance@/i;
const UPSTREAM_REPO = /googlechrome\/modern-web-guidance/i;
const readJson = (p) => {
  try {
    return JSON.parse(readFileSync(p, "utf8"));
  } catch {
    return null;
  }
};
const exists = (p) => {
  try {
    lstatSync(p);
    return true;
  } catch {
    return false;
  }
};

const FILE_RULE = /^\s*(Read|Glob|Grep|Edit|Write|NotebookEdit|WebFetch)\s*\(/i;
export const runsUpstream = (rule) => !FILE_RULE.test(rule) && /modern-web-guidance/i.test(rule.replace(/cache\/modern-web-guidance\//gi, ""));

// upstreamInstalls: read-only. Where an upstream (auto-updating, @latest) install of the skill is present.
export function upstreamInstalls({ claudeHome, home, repo = REPO }) {
  const found = [];
  const ours = join(repo, "claude", "skills", TOOL);
  const skill = join(claudeHome, "skills", TOOL);
  let st = null;
  try {
    st = lstatSync(skill);
  } catch {
    // not present
  }
  if (st && !(st.isSymbolicLink() && readlinkSync(skill) === ours)) found.push(`${skill} (not the studio's link)`);
  for (const p of [join(home, ".agents", "skills", TOOL), join(home, ".codex", "skills", TOOL)]) if (exists(p)) found.push(p);
  const settings = readJson(join(claudeHome, "settings.json"));
  if (settings?.enabledPlugins && typeof settings.enabledPlugins === "object" && Object.keys(settings.enabledPlugins).some((k) => UPSTREAM_KEY.test(k))) {
    found.push(`plugin enabled in ${join(claudeHome, "settings.json")}`);
  }
  const allow = settings?.permissions?.allow;
  // Any rule that could run the package: npx/npm x/bun x/npm install -g, any version, or the bare binary
  // (Bash(modern-web-guidance:*)). Only file rules (Read, Glob, Grep ...) and the studio's own cache path are fine.
  if (Array.isArray(allow) && allow.some((r) => typeof r === "string" && runsUpstream(r))) {
    found.push(`a permission rule that runs the upstream package (npx modern-web-guidance) in ${join(claudeHome, "settings.json")}`);
  }
  const installed = readJson(join(claudeHome, "plugins", "installed_plugins.json"));
  if (installed?.plugins && typeof installed.plugins === "object" && Object.keys(installed.plugins).some((k) => UPSTREAM_KEY.test(k))) {
    found.push(`plugin installed (${join(claudeHome, "plugins", "installed_plugins.json")})`);
  }
  const markets = readJson(join(claudeHome, "plugins", "known_marketplaces.json"));
  if (markets && typeof markets === "object" && Object.values(markets).some((v) => UPSTREAM_REPO.test(JSON.stringify(v ?? "")))) {
    found.push(`marketplace added (${join(claudeHome, "plugins", "known_marketplaces.json")})`);
  }
  return found;
}

// check: one doctor record {status, title, fix, manual, detail}. Reads only; never fetches or removes anything.
export function check({ claudeHome, home, env = process.env, repo = REPO, ...opts }) {
  let m;
  try {
    m = loadManifest(repo);
  } catch (e) {
    return { status: "fail", title: e.message, fix: "restore config/agent-tools.json from main", manual: false, detail: "" };
  }
  const label = `Modern Web Guidance ${m.version}`;
  const upstream = upstreamInstalls({ claudeHome, home, repo });
  const freshness = "Whether a newer release exists is not checked here (that needs the network); bump the pin as described in docs/web-guidance.md.";
  if (upstream.length > 0) {
    return {
      status: "fail", title: `an auto-updating Modern Web Guidance install is present next to the pinned one: ${upstream.join("; ")}`,
      fix: "remove it: claude plugin uninstall modern-web-guidance, claude plugin marketplace remove googlechrome, delete the listed skill folders and the @latest permission; then run bin/studio link",
      manual: true,
      detail: "Upstream installs run npx modern-web-guidance@latest and update themselves, so unreviewed code runs. studio doctor only reports them; it changes nothing.",
    };
  }
  const skill = join(claudeHome, "skills", TOOL);
  const linked = exists(skill) && lstatSync(skill).isSymbolicLink() && readlinkSync(skill) === join(repo, "claude", "skills", TOOL);
  let state;
  try {
    state = inspectInstall(m, toolDir(env));
  } catch (e) {
    return { status: "fail", title: `${label}: ${e.message}`, fix: "bin/studio web-guidance fetch", manual: false, detail: "" };
  }
  if (state.state === "unsafe") {
    return { status: "fail", title: `${label}: refusing the cache, ${state.reason}`, fix: state.fix, manual: true, detail: "The state folder and every folder below it must be a real folder owned by you and not writable by others." };
  }
  if (state.state === "mismatch") {
    return { status: "fail", title: `${label}: the cached package does not match the pin (${state.reason})`, fix: "bin/studio web-guidance fetch", manual: false, detail: `Cache: ${state.dir}. The next run fetches it again; the fix does it now.` };
  }
  const node = sandboxProblem(opts.flags);
  if (node) {
    return { status: "fail", title: `${label}: ${node}`, fix: "brew upgrade node", manual: false, detail: "studio web-guidance refuses to run until then." };
  }
  if (!linked) {
    return { status: "fail", title: `${label}: the skill is not linked into ${join(claudeHome, "skills")}`, fix: "bin/studio link", manual: false, detail: "Agents learn to use the guidance from this skill." };
  }
  if (state.state === "absent") {
    return { status: "warn", title: `${label} not fetched yet`, fix: "bin/studio web-guidance fetch", manual: false, detail: `The first search fetches it too; run the fix while online. ${freshness}` };
  }
  return { status: "pass", title: `${label} linked and verified (sha512 pinned)`, fix: "", manual: false, detail: freshness };
}

// ---------- command line ----------

export async function main(argv, { env = process.env, out = process.stdout, err = process.stderr, repo = REPO, npm = "npm" } = {}) {
  const [sub, ...rest] = argv;
  try {
    if (sub === "help" || sub === "--help" || sub === "-h") {
      out.write(`${USAGE}\n`);
      return 0;
    }
    if (sub === "check") {
      const r = check({ claudeHome: rest[0] ?? join(env.HOME ?? "", ".claude"), home: env.HOME ?? "", env, repo });
      out.write(["status", "title", "fix", "manual", "detail"].map((k) => `${k} ${String(r[k]).replace(/[\r\n\t]/g, " ")}`).join("\n") + "\n");
      return 0;
    }
    if (sub === "review-hash") {
      // For reviewing a new release: the integrity and tree values of a downloaded tarball. Reads only.
      if (rest.length !== 1) throw usageError("review-hash takes one .tgz file");
      // A review helper: parses only (the studio's own reader), writes nothing.
      const buf = readFileSync(rest[0]);
      const files = parseTar(gunzipSync(buf, { maxOutputLength: LIMITS.unpackedBytes + 4 * 1024 * 1024 }));
      const { tree, files: count } = filesHash(files);
      out.write(`integrity ${sri(buf)}\ntree ${tree}\nfiles ${count}\n`);
      return 0;
    }
    if (sub === "fetch") {
      if (rest.length) throw usageError("fetch takes no arguments");
      const m = loadManifest(repo);
      const vdir = ensureInstalled(m, { env, npm, log: (s) => err.write(`${s}\n`) });
      out.write(`ok      Modern Web Guidance ${m.version} verified (${vdir})\n`);
      return 0;
    }
    const args = cliArgs(argv);
    const m = loadManifest(repo);
    const vdir = ensureInstalled(m, { env, npm, log: (s) => err.write(`${s}\n`) });
    const r = await runCli(vdir, m, args);
    if (r.stdout) out.write(capOutput(r.stdout, dirname(vdir), sub));
    // Upstream errors carry stack traces with cache paths; the message line is what an agent needs.
    const errText = r.stderr.split("\n").filter((l) => !/^\s+at /.test(l)).join("\n");
    if (errText.trim()) err.write(errText.length > LIMITS.stderr ? `${errText.slice(0, LIMITS.stderr)}\n[stderr cut]\n` : errText);
    return r.status;
  } catch (e) {
    if (!(e instanceof WebGuidanceError)) throw e;
    err.write(`studio web-guidance: ${e.message}\n`);
    return e.code;
  }
}

function isMain() {
  if (!process.argv[1]) return false;
  try {
    return import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href;
  } catch {
    return false;
  }
}

if (isMain()) {
  main(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
