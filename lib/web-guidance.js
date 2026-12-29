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
import { spawnSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  closeSync, constants, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readSync, readdirSync,
  readlinkSync, realpathSync, renameSync, rmSync, statSync, writeFileSync,
} from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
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

function ensurePrivateDir(path) {
  try {
    mkdirSync(path, { mode: 0o700 });
  } catch (e) {
    if (e.code !== "EEXIST") throw new WebGuidanceError(`cannot create ${path}: ${e.message}`);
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
    throw new WebGuidanceError(`cannot create ${state}: ${e.message}`);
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
export function fetchInstall(m, dir, { env = process.env, npm = "npm", timeoutMs = LIMITS.fetchMs, log = () => {} } = {}) {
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
    if (privateDirProblem(final) !== "missing") renameSync(final, join(tmp, "old"));
    try {
      renameSync(stage, final);
    } catch (e) {
      // Another run installed it in the meantime: use theirs if it verifies.
      if (inspectInstall(m, dir).state !== "ok") throw new WebGuidanceError(`cannot move the package into place: ${e.message}`);
    }
    return final;
  } finally {
    rmSync(tmp, { recursive: true, force: true });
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
    if (stale && st.isDirectory() && !st.isSymbolicLink()) rmSync(p, { recursive: true, force: true });
    if (name === "output" && st.isDirectory() && !st.isSymbolicLink()) {
      for (const f of readdirSync(p)) {
        const fp = join(p, f);
        const fst = lstatSync(fp);
        if (fst.isFile() && now - fst.mtimeMs > 86_400_000) rmSync(fp, { force: true });
      }
    }
  }
}

// ensureInstalled: the verified version directory, fetching when absent or not matching.
export function ensureInstalled(m, opts = {}) {
  const dir = ensureToolDir(opts.env);
  const now = inspectInstall(m, dir);
  if (now.state === "ok") return now.dir;
  if (now.state === "mismatch") opts.log?.(`re-fetching: ${now.reason}`);
  fetchInstall(m, dir, opts);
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

// clean: text without terminal control sequences (CSI, OSC, DCS and other escapes), other control characters
// (tab and newline stay) or bidirectional overrides, so a guide cannot drive the terminal or hide text.
export function clean(text) {
  return String(text)
    .replace(/(\u001b\[|\u009b)[0-?]*[ -/]*[@-~]/g, "")
    .replace(/(\u001b\]|\u009d)[^\u0007\u001b\u009c]*(\u0007|\u001b\\|\u009c)?/g, "")
    .replace(/\u001b[PX^_][^\u001b]*(\u001b\\)?/g, "")
    .replace(/\u001b[ -/]*[0-~]?/g, "")
    .replace(/[\u2028\u2029]/g, "\n")
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g, "")
    // Invisible characters: zero-width, bidirectional controls, tag characters, variation selectors and every
    // other default-ignorable code point (U+200B-200F, U+202A-202E, U+2060-206F, U+FEFF, U+E0000-E0FFF, ...).
    .replace(/\p{Default_Ignorable_Code_Point}/gu, "");
}

// ---------- rewriting upstream commands in the output ----------

export const NOT_HERE = "(not available in this harness)";
const PKG = TOOL;
// Any package-manager word starts a command: npx, npm exec/install, pnpm dlx/add, yarn dlx/add, bun x/add ...
const RUNNERS = ["pnpx", "bunx", "pnpm", "yarn", "npx", "npm", "bun"];
const CMD_WINDOW = 400;
const WORDISH = /[A-Za-z0-9_./@-]/;
const SPEC_END = new Set([" ", "\t", "\n", "`", '"', "'", ")", "(", ",", ";", "]", "[", "<", ">", "|", "&", "*"]);

function runnerAt(text, i) {
  if (i > 0 && WORDISH.test(text[i - 1])) return 0;
  for (const r of RUNNERS) {
    // Case-insensitive: on macOS "NPX" finds npx.
    if (text.slice(i, i + r.length).toLowerCase() === r && (text[i + r.length] === " " || text[i + r.length] === "\t")) return r.length;
  }
  return 0;
}

// commandEnd: the first newline, backtick, ) ; | & < or > outside quotes, at most CMD_WINDOW characters on.
function commandEnd(text, from) {
  const max = Math.min(text.length, from + CMD_WINDOW);
  let quote = "";
  for (let i = from; i < max; i++) {
    const c = text[i];
    if (c === "\n") return i;
    if (quote) {
      if (c === quote) quote = "";
    } else if (c === '"' || c === "'") quote = c;
    else if ("`);|&<>".includes(c)) return i;
  }
  return max;
}

function tokens(cmd) {
  const out = [];
  let cur = "";
  let quote = "";
  for (const c of cmd) {
    if (quote) {
      cur += c;
      if (c === quote) quote = "";
    } else if (c === " " || c === "\t") {
      if (cur) out.push(cur);
      cur = "";
    } else {
      if (c === '"' || c === "'") quote = c;
      cur += c;
    }
  }
  if (cur) out.push(cur);
  return out;
}

const DROP = new Set(["-y", "--yes", "--offline", "-q", "--quiet"]);

// rewriteCommand: one runner command naming the package, as the studio command, or NOT_HERE.
function rewriteCommand(cmd) {
  const t = tokens(cmd);
  const k = t.findIndex((x) => x === PKG || x.startsWith(`${PKG}@`));
  if (k === -1) return NOT_HERE;
  const rest = [];
  for (let i = k + 1; i < t.length; i++) {
    if (t[i] === "--skill-version") i++;
    else if (!DROP.has(t[i]) && !t[i].startsWith("--skill-version=") && !t[i].startsWith("--telemetry")) rest.push(t[i]);
  }
  if (!["search", "retrieve", "list"].includes(rest[0])) return NOT_HERE;
  return `studio web-guidance ${rest.join(" ")}`;
}

// rewriteInvocations: upstream text tells agents to run `npx -y modern-web-guidance@latest retrieve "id"` and
// similar. Commands that map to this wrapper become `studio web-guidance ...`; any other runner command naming the
// package, and any remaining modern-web-guidance@<spec>, become NOT_HERE. Linear time: the scan always resumes
// after a command it examined, and a command is at most CMD_WINDOW characters.
export function rewriteInvocations(text) {
  let out = "";
  let pos = 0;
  let i = 0;
  let nextPkg = text.indexOf(PKG);
  while (i < text.length && nextPkg !== -1) {
    if (nextPkg < i) {
      nextPkg = text.indexOf(PKG, i);
      if (nextPkg === -1) break;
    }
    const r = runnerAt(text, i);
    if (r === 0) {
      i++;
      continue;
    }
    const end = commandEnd(text, i + r);
    if (nextPkg < end) {
      const cmd = text.slice(i + r, end);
      const trail = cmd.length - cmd.trimEnd().length;
      out += text.slice(pos, i) + rewriteCommand(cmd) + cmd.slice(cmd.length - trail);
      pos = end;
    }
    i = Math.max(end, i + 1);
  }
  out += text.slice(pos);
  // Any modern-web-guidance@<spec> left (plugin ids, allowlist text, commands past the window).
  let res = "";
  let from = 0;
  for (let at = out.indexOf(`${PKG}@`); at !== -1; at = out.indexOf(`${PKG}@`, from)) {
    let e = at + PKG.length + 1;
    while (e < out.length && !SPEC_END.has(out[e])) e++;
    res += out.slice(from, at) + NOT_HERE;
    from = e;
  }
  return res + out.slice(from);
}

// safeText: what reaches the agent: clean, then rewritten.
export const safeText = (text) => rewriteInvocations(clean(text));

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

// runCli: the tool, sandboxed. stdout and stderr go to files under the tool directory (opened here and handed over
// as descriptors), so output is complete even when the tool exits right after writing, and the tool sees stdout as
// a file and never tries its own temp-file fallback.
export function runCli(vdir, m, args, { timeoutMs = LIMITS.runMs, node = process.execPath, flags = process.allowedNodeEnvironmentFlags } = {}) {
  const problem = sandboxProblem(flags);
  if (problem) throw new WebGuidanceError(`${problem}. Fix: brew upgrade node`);
  const dir = realpathSync(vdir);
  const io = mkdtempSync(join(dirname(dir), ".run-"));
  const outFd = openSync(join(io, "out"), "wx", 0o600);
  const errFd = openSync(join(io, "err"), "wx", 0o600);
  try {
    const r = spawnSync(node, [...sandboxFlags(dir), join(dir, "package", m.entry), "--telemetry=false", ...args], {
      cwd: dir,
      env: { DISABLE_TELEMETRY: "1", HOME: dir, TMPDIR: dir, NO_COLOR: "1", PATH: "/usr/bin:/bin", LANG: "C.UTF-8" },
      timeout: timeoutMs, killSignal: "SIGKILL", stdio: ["ignore", outFd, errFd], shell: false,
    });
    if (r.error) throw new WebGuidanceError(r.error.code === "ETIMEDOUT" ? `the guidance tool took longer than ${timeoutMs / 1000}s` : `cannot run the guidance tool: ${r.error.message}`);
    const read = (name) => {
      const p = join(io, name);
      if (statSync(p).size > LIMITS.tarballBytes) throw new WebGuidanceError("the guidance tool wrote too much output");
      return readFileSync(p, "utf8");
    };
    return { status: r.status ?? 1, stdout: safeText(read("out")), stderr: safeText(read("err")) };
  } finally {
    closeSync(outFd);
    closeSync(errFd);
    rmSync(io, { recursive: true, force: true });
  }
}

// capOutput: at most LIMITS.output bytes inline; the rest goes to a private file under the cache, named in a note.
export function capOutput(text, dir, sub, limit = LIMITS.output) {
  if (Buffer.byteLength(text, "utf8") <= limit) return text;
  let head = Buffer.from(text, "utf8").subarray(0, limit).toString("utf8").replace(/\uFFFD$/, "");
  const nl = head.lastIndexOf("\n");
  if (nl > limit / 2) head = head.slice(0, nl + 1);
  const outDir = join(dir, "output");
  ensurePrivateDir(outDir);
  const file = join(outDir, `${sub}-${Date.now()}-${randomBytes(6).toString("hex")}.txt`);
  writeFileSync(file, text, { flag: "wx", mode: 0o600 });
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
  // Any version form (@latest, @1.0.5, none) of a runner rule for the package.
  if (Array.isArray(allow) && allow.some((r) => typeof r === "string" && (/modern-web-guidance@/i.test(r) || /\b(npx|pnpx|bunx|dlx|exec)\b[^)]{0,200}modern-web-guidance/i.test(r)))) {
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

export function main(argv, { env = process.env, out = process.stdout, err = process.stderr, repo = REPO, npm = "npm" } = {}) {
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
    const r = runCli(vdir, m, args);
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

if (isMain()) process.exitCode = main(process.argv.slice(2));
