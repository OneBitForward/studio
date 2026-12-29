#!/usr/bin/env node
// Refresh the vendored copy of the OneBit Forward design system used by Studio Console.
//
//   node scripts/vendor-design-system.mjs <platform-dir> [--out <dir>]
//
// <platform-dir> is a checkout of the platform repository. The script copies the files the
// Console needs from packages/design-system into dashboard/vendor/design-system (or --out),
// rewrites the gallery's relative paths for the Console's URLs, and writes VENDOR.json with the
// platform commit, the package version and a sha256 for every file it wrote. A test compares the
// files with VENDOR.json, so the copy is refreshed only through this script, never by hand.
//
// Node built-ins only. It reads the commit from the platform's .git files, refuses a platform checkout
// with uncommitted changes under packages/design-system (one fixed `git status` call), copies only
// regular files of bounded size that really live inside packages/design-system (no symbolic links,
// also not in a parent folder), and fails when an expected file or an expected piece of the gallery
// markup is missing, so an upstream change is noticed, not papered over. It also refuses a stylesheet
// that loads anything but its mask files, a mask that is not a plain shape, a gallery with inline code
// or data: URLs, and renderers (html.mjs) that are not self-contained. Fonts (since 0.3.0): only the
// exact files in FONTS, each a WOFF2 file whose sha256 is the one fonts/SOURCES.json records for it
// (licences: the recorded licence sha256), copied byte for byte; a fonts stylesheet may load only
// url("fonts/<one of FONTS>.woff2"). It replaces --out only when that folder is missing, empty or an
// earlier copy of the design system (its VENDOR.json says so).
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const DEFAULT_OUT = resolve(HERE, "..", "dashboard", "vendor", "design-system");
const MAX_FILE = 2 * 1024 * 1024;
export const SOURCE = "OneBitForward/platform packages/design-system";

// The shapes the stylesheet draws as CSS masks (see checkCss).
export const MASKS = ["chevron", "check", "separator"];

// The bundled typefaces (latin and latin-ext per face) and their licences. The Console's own pages load
// only fonts-inter.css (crisp: Inter); the gallery shows every character, so it loads fonts.css and the
// other families, which a browser downloads only when the gallery uses them.
export const FONTS = [
  "inter-latin", "inter-latin-ext", "inter-italic-latin", "inter-italic-latin-ext",
  "plus-jakarta-sans-latin", "plus-jakarta-sans-latin-ext",
  "fraunces-latin", "fraunces-latin-ext", "fraunces-italic-latin", "fraunces-italic-latin-ext",
];
export const LICENCES = ["OFL-Inter.txt", "OFL-PlusJakartaSans.txt", "OFL-Fraunces.txt"];
export const FONT_CSS = ["fonts.css", "fonts-inter.css"];
const FONT_SOURCES = "fonts/SOURCES.json";
const MAX_SOURCES = 256 * 1024;

// [source path inside packages/design-system, name inside the vendored folder]
export const FILES = [
  ["dist/design-system.css", "design-system.css"],
  ...FONT_CSS.map((c) => [`dist/${c}`, c]),
  ...FONTS.map((f) => [`dist/fonts/${f}.woff2`, `fonts/${f}.woff2`]),
  ...LICENCES.map((l) => [`dist/fonts/${l}`, `fonts/${l}`]),
  // Where each font comes from (upstream release, subset arguments, hashes). Kept for review; not served.
  [FONT_SOURCES, "fonts/SOURCES.json"],
  ...MASKS.map((m) => [`dist/masks/${m}.svg`, `masks/${m}.svg`]),
  ["dist/icons.svg", "icons.svg"],
  ["dist/theme-init.js", "theme-init.js"],
  ["dist/theme-switch.js", "theme-switch.js"],
  ["dist/copy.js", "copy.js"],
  ["dist/validate.mjs", "validate.mjs"],
  ["dist/validate-rules.json", "validate-rules.json"],
  ["theme.mjs", "theme.mjs"],
  // Server-side renderers, used by the Console's pages as code (hash-pinned like every other file).
  ["html.mjs", "html.mjs"],
  ["demo/index.html", "gallery/index.html"],
  ["demo/gallery.js", "gallery/gallery.js"],
  ["demo/gallery.css", "gallery/gallery.css"],
  ["demo/foundations.css", "gallery/foundations.css"],
];

const sha256 = (buf) => createHash("sha256").update(buf).digest("hex");

class VendorError extends Error {}

// readRegular: a regular file (never a symbolic link) no larger than MAX_FILE. With `inside`, its real
// path (parent folders resolved) must stay inside that real folder.
function readRegular(path, inside) {
  let st;
  try {
    st = lstatSync(path);
  } catch {
    throw new VendorError(`missing: ${path}`);
  }
  if (!st.isFile()) throw new VendorError(`not a regular file: ${path}`);
  if (inside && !realpathSync(path).startsWith(inside + sep)) throw new VendorError(`outside packages/design-system (symbolic link in its path): ${path}`);
  if (st.size > MAX_FILE) throw new VendorError(`too large: ${path}`);
  return readFileSync(path);
}

// commitOf: the commit checked out in a git working tree, read from .git without running git.
export function commitOf(repoDir) {
  let gitDir = join(repoDir, ".git");
  const st = lstatSync(gitDir, { throwIfNoEntry: false });
  if (!st) throw new VendorError(`not a git checkout: ${repoDir}`);
  if (st.isFile()) {
    // A linked worktree: ".git" holds "gitdir: <path>".
    const m = /^gitdir: (.+)$/m.exec(readFileSync(gitDir, "utf8"));
    if (!m) throw new VendorError("unreadable .git file");
    gitDir = resolve(repoDir, m[1].trim());
  }
  const head = readFileSync(join(gitDir, "HEAD"), "utf8").trim();
  if (/^[0-9a-f]{40}$/.test(head)) return head;
  const ref = /^ref: (refs\/[A-Za-z0-9._/-]+)$/.exec(head);
  if (!ref || ref[1].includes("..")) throw new VendorError("unreadable HEAD");
  // Loose refs of a worktree live in the common dir.
  const common = existsText(join(gitDir, "commondir")) ? resolve(gitDir, readFileSync(join(gitDir, "commondir"), "utf8").trim()) : gitDir;
  for (const dir of [gitDir, common]) {
    const loose = join(dir, ref[1]);
    if (existsText(loose)) {
      const sha = readFileSync(loose, "utf8").trim();
      if (/^[0-9a-f]{40}$/.test(sha)) return sha;
    }
  }
  const packed = join(common, "packed-refs");
  if (existsText(packed)) {
    for (const line of readFileSync(packed, "utf8").split("\n")) {
      const [sha, name] = line.trim().split(" ");
      if (name === ref[1] && /^[0-9a-f]{40}$/.test(sha)) return sha;
    }
  }
  throw new VendorError(`cannot resolve ${ref[1]}`);
}

function existsText(path) {
  const st = lstatSync(path, { throwIfNoEntry: false });
  return Boolean(st && st.isFile());
}

// Masks (select arrow, checkbox tick, breadcrumb separator): since 0.2.0 the design system ships them as files next to the stylesheet
// (url("masks/<name>.svg")), which the Console's CSP (default-src 'self') allows, so they are copied
// as they are. checkCss refuses a stylesheet that loads anything else; checkMask refuses a mask that is
// not a plain shape (no script, no styles, no external reference).
export function checkCss(source, name = "design-system.css") {
  const css = source.replace(/\/\*[^]*?\*\//g, ""); // comments may mention data: URLs
  if (/data:/i.test(css)) throw new VendorError(`${name} has a data: URL, which the Console's CSP blocks`);
  if (/@import/i.test(css)) throw new VendorError(`${name} has an @import; check it works under the Console's CSP`);
  // A CSS escape could spell url( or a URL in a way the checks below do not see.
  if (css.includes("\\")) throw new VendorError(`${name} has a backslash (a CSS escape); review it before vendoring`);
  if (/@font-face|image-set\(|\bsrc\(|\bimage\(/i.test(css)) throw new VendorError(`${name} declares fonts or images itself; review it before vendoring`);
  const urls = [...css.matchAll(/url\(\s*(["']?)([^"')]*)\1\s*\)/gi)].map((m) => m[2]);
  if ((css.match(/url\(/gi) ?? []).length !== urls.length) throw new VendorError(`${name} has a url( this check cannot read; only masks/{${MASKS.join(",")}}.svg are vendored`);
  for (const u of urls) {
    const m = /^masks\/([a-z-]+)\.svg$/.exec(u);
    if (!m || !MASKS.includes(m[1])) throw new VendorError(`${name} loads ${JSON.stringify(u.slice(0, 80))}; only masks/{${MASKS.join(",")}}.svg are vendored`);
  }
  return source;
}

// checkFontCss: a fonts stylesheet is parsed as a sequence of comments and `@font-face { ... }` blocks, and
// nothing else: any other top-level text (a selector, another at-rule, a stray brace) is refused. Inside a
// block, each declaration is `<descriptor>: <value>;` with a descriptor from FONT_DESCRIPTORS and a value
// without braces, quotes that do not close, backslashes or `;` inside strings. Every url( (any letter case) is
// exactly url("fonts/<name>.woff2") for a vendored font. local("<name>") sources (the metric-matched
// fallbacks) read installed fonts and load nothing. No escapes and no data: URLs anywhere.
export const FONT_DESCRIPTORS = [
  "font-family", "font-style", "font-weight", "font-display", "font-stretch", "src", "unicode-range",
  "size-adjust", "ascent-override", "descent-override", "line-gap-override",
];
export function checkFontCss(source, name = "fonts stylesheet") {
  if (source.includes("\\")) throw new VendorError(`${name} has a backslash (a CSS escape); review it before vendoring`);
  if (/data:/i.test(source.replace(/\/\*[^]*?\*\//g, ""))) throw new VendorError(`${name} has a data: URL, which the Console's CSP blocks`);
  let rest = source;
  let blocks = 0;
  const refuse = (why) => {
    throw new VendorError(`${name}: ${why}; a fonts stylesheet may hold only comments and @font-face blocks`);
  };
  for (;;) {
    rest = rest.replace(/^\s+/, "");
    if (!rest) break;
    if (rest.startsWith("/*")) {
      const end = rest.indexOf("*/", 2);
      if (end < 0) refuse("an unclosed comment");
      rest = rest.slice(end + 2);
      continue;
    }
    const head = /^@font-face\s*\{/.exec(rest);
    if (!head) refuse(`unexpected text ${JSON.stringify(rest.slice(0, 40))}`);
    const close = rest.indexOf("}", head[0].length);
    if (close < 0) refuse("an unclosed @font-face block");
    const body = rest.slice(head[0].length, close);
    rest = rest.slice(close + 1);
    if (/[{}]|\/\*/.test(body)) refuse("a brace or comment inside an @font-face block");
    // Declarations: split on ; outside quotes (a ; or brace inside a string is refused).
    const decls = [];
    let cur = "";
    let quote = "";
    for (const ch of body) {
      if (quote) {
        if (ch === quote) quote = "";
        else if (ch === ";" || ch === "\n") refuse("a ; or line break inside a quoted string");
        cur += ch;
      } else if (ch === '"' || ch === "'") {
        quote = ch;
        cur += ch;
      } else if (ch === ";") {
        decls.push(cur);
        cur = "";
      } else cur += ch;
    }
    if (quote) refuse("an unclosed string");
    if (cur.trim()) decls.push(cur);
    const seen = new Set();
    for (const d of decls) {
      const m = /^\s*([a-z-]+)\s*:\s*([^]*?)\s*$/.exec(d);
      if (!m) refuse(`an unreadable declaration ${JSON.stringify(d.trim().slice(0, 40))}`);
      if (!FONT_DESCRIPTORS.includes(m[1])) refuse(`the descriptor ${JSON.stringify(m[1])}`);
      if (!m[2] || /!important/i.test(m[2])) refuse(`the value of ${m[1]}`);
      if (/url\(/i.test(m[2]) && m[1] !== "src") refuse(`a url( in ${m[1]}`);
      if (seen.has(m[1])) refuse(`${m[1]} twice in one @font-face block`);
      seen.add(m[1]);
    }
    if (!seen.has("font-family") || !seen.has("src")) refuse("an @font-face block without font-family and src");
    blocks++;
  }
  if (blocks === 0) refuse("no @font-face block");
  const css = source.replace(/\/\*[^]*?\*\//g, "");
  const all = (css.match(/url\(/gi) ?? []).length;
  const ok = [...css.matchAll(/url\("fonts\/([a-z0-9-]+)\.woff2"\)/g)].filter((m) => FONTS.includes(m[1])).length;
  if (all !== ok) throw new VendorError(`${name} loads something other than url("fonts/<vendored font>.woff2"); only fonts/{${FONTS.join(",")}}.woff2 are vendored`);
  if (ok === 0) throw new VendorError(`${name} declares no vendored font`);
  if (/image-set\(|\bsrc\(|\bimage\(/i.test(css)) throw new VendorError(`${name} uses src(), image() or image-set(); review it before vendoring`);
  return source;
}

// fontRecord: the expected sha256 of every font and licence file, from the design system's
// fonts/SOURCES.json (the prepared outputs, sha256Shipped, and each family's licence sha256).
export function fontRecord(sources) {
  const want = {};
  const hex = /^[0-9a-f]{64}$/;
  if (!sources || !Array.isArray(sources.families)) throw new VendorError("fonts/SOURCES.json has no families");
  for (const fam of sources.families) {
    if (fam?.licence && typeof fam.licence.file === "string" && hex.test(fam.licence.sha256 ?? "")) want[fam.licence.file] = fam.licence.sha256;
    for (const f of Array.isArray(fam?.files) ? fam.files : []) {
      if (f && typeof f.file === "string" && hex.test(f.sha256Shipped ?? "")) want[f.file] = f.sha256Shipped;
    }
  }
  return want;
}

// checkFont: a vendored font or licence file is exactly the file fonts/SOURCES.json records.
export function checkFont(buf, file, want) {
  if (!Object.hasOwn(want, file)) throw new VendorError(`fonts/SOURCES.json records no sha256 for ${file}; refusing it`);
  if (file.endsWith(".woff2") && buf.subarray(0, 4).toString("latin1") !== "wOF2") throw new VendorError(`${file} is not a WOFF2 file`);
  if (sha256(buf) !== want[file]) throw new VendorError(`${file} does not match its sha256 in fonts/SOURCES.json; refusing it`);
  return buf;
}

export function checkMask(svg) {
  const text = svg.trim();
  const attr = '( [A-Za-z-]+="[^"<>&]*")*';
  const shape = new RegExp(`^<svg xmlns="http://www\\.w3\\.org/2000/svg"${attr}>(<(?:path|circle|rect|polyline|line)${attr}/>)+</svg>$`);
  if (!shape.test(text) || /url\(|href|javascript:|style|on[a-z]+=/i.test(text)) throw new VendorError(`unexpected mask image: ${text.slice(0, 80)}`);
  return svg;
}

// The renderers (html.mjs) run inside the Console's server, so they must be self-contained: no import
// of any module (built-in or not), no dynamic import, no require, no eval or Function constructor.
export function checkRenderers(js) {
  if (/^\s*import\b|\bimport\s*\(|\brequire\s*\(|\beval\s*\(|\bnew\s+Function\b|\bprocess\.|\bglobalThis\b/m.test(js)) {
    throw new VendorError("html.mjs is not self-contained (it imports, requires, evaluates code or reads process); review it before vendoring");
  }
  return js;
}

// The gallery is written for packages/design-system/demo/. Inside the Console it is served at
// /design-system/ and the stylesheet at /vendor/design-system/. Each rewrite must match exactly once.
export function rewriteGallery(html, { commit, version }) {
  const rewrites = [
    ['<link rel="stylesheet" href="../dist/design-system.css">', '<link rel="stylesheet" href="/vendor/design-system/design-system.css">'],
    // Every character's typeface (fonts.css), and the one preload the design system asks for.
    ['<link rel="preload" href="../dist/fonts/inter-latin.woff2" as="font" type="font/woff2" crossorigin>', '<link rel="preload" href="/vendor/design-system/fonts/inter-latin.woff2" as="font" type="font/woff2" crossorigin>'],
    ['<link rel="stylesheet" href="../dist/fonts.css">', '<link rel="stylesheet" href="/vendor/design-system/fonts.css">'],
    ['<script src="../dist/copy.js" defer></script>', '<script src="/vendor/design-system/copy.js" defer></script>'],
    ['<script src="../dist/theme-switch.js" defer></script>', '<script src="/vendor/design-system/theme-switch.js" defer></script>'],
    // The gallery's own icon is not served; use the Console's.
    ['<link rel="icon" href="favicon.svg">', '<link rel="icon" href="/favicon.svg">'],
    [
      '<header class="demo-toolbar" aria-label="Review tool">',
      `<header class="demo-toolbar" aria-label="Review tool">\n  <p class="demo-toolbar__note"><strong>In Studio Console.</strong> This gallery shows design system ${version} from platform commit <code>${commit.slice(0, 12)}</code>. <a class="ob-link" href="/">Back to Studio Console</a></p>`,
    ],
  ];
  let out = html;
  for (const [from, to] of rewrites) {
    const n = out.split(from).length - 1;
    if (n !== 1) throw new VendorError(`gallery markup changed: expected one ${JSON.stringify(from)}, found ${n}`);
    out = out.replace(from, () => to);
  }
  if (/(?:href|src)="\.\.\//.test(out)) throw new VendorError("gallery still has a ../ path");
  if (/data:|\sstyle\s*=|<style\b|<script\b(?![^>]*\ssrc=)/i.test(out)) throw new VendorError("gallery has a data: URL, inline style or inline script, which the Console's CSP blocks");
  return out;
}

// assertClean: no uncommitted or untracked change under packages/design-system, so the recorded
// commit really describes the files. Fixed argv, no shell; a failing git is a refusal too.
export function assertClean(root) {
  let out;
  try {
    out = execFileSync("git", ["-c", "core.fsmonitor=false", "-C", root, "status", "--porcelain", "--", "packages/design-system"], {
      encoding: "utf8",
      env: { ...process.env, GIT_OPTIONAL_LOCKS: "0" },
      stdio: ["ignore", "pipe", "pipe"],
      timeout: 10_000,
    });
  } catch {
    throw new VendorError(`cannot read git status of ${root}`);
  }
  if (out.trim()) throw new VendorError("the platform checkout has uncommitted changes under packages/design-system; commit or discard them first");
}

// assertReplaceable: --out may be replaced only when it is missing, an empty folder, or an earlier
// copy of the design system. Anything else is refused and never deleted.
export function assertReplaceable(outDir) {
  const st = lstatSync(outDir, { throwIfNoEntry: false });
  if (!st) return;
  if (!st.isDirectory()) throw new VendorError(`--out is not a folder: ${outDir}`);
  if (readdirSync(outDir).length === 0) return;
  let record;
  try {
    record = JSON.parse(readRegular(join(outDir, "VENDOR.json")).toString("utf8"));
  } catch {
    record = null;
  }
  if (!record || record.source !== SOURCE) throw new VendorError(`refusing to replace ${outDir}: it is not empty and has no design system VENDOR.json`);
}

// plan: read and check every source file and build the copy in memory. Writes nothing.
export function plan(platformDir) {
  const root = resolve(platformDir);
  const pkgDir = join(root, "packages", "design-system");
  let inside;
  try {
    inside = realpathSync(pkgDir);
  } catch {
    throw new VendorError(`missing: ${pkgDir}`);
  }
  const pkg = JSON.parse(readRegular(join(pkgDir, "package.json"), inside).toString("utf8"));
  if (pkg.name !== "@onebitforward/design-system" || typeof pkg.version !== "string" || !/^\d+\.\d+\.\d+$/.test(pkg.version)) {
    throw new VendorError("packages/design-system/package.json is not the design system");
  }
  const commit = commitOf(root);
  const written = {};
  const rewritten = {};
  const contents = [];
  const sourcesBuf = readRegular(join(pkgDir, FONT_SOURCES), inside);
  if (sourcesBuf.length > MAX_SOURCES) throw new VendorError("fonts/SOURCES.json is too large");
  let sources;
  try {
    sources = JSON.parse(sourcesBuf.toString("utf8"));
  } catch {
    throw new VendorError("fonts/SOURCES.json is not valid JSON");
  }
  const want = fontRecord(sources);
  for (const [src, name] of FILES) {
    let buf = readRegular(join(pkgDir, src), inside);
    if (name.startsWith("fonts/") && name !== "fonts/SOURCES.json") checkFont(buf, name.slice("fonts/".length), want);
    if (FONT_CSS.includes(name)) checkFontCss(buf.toString("utf8"), name);
    if (name === "gallery/gallery.css" || name === "gallery/foundations.css") checkCss(buf.toString("utf8"), name);
    if (name === "gallery/index.html") {
      rewritten[name] = { source: src, sourceSha256: sha256(buf) };
      buf = Buffer.from(rewriteGallery(buf.toString("utf8"), { commit, version: pkg.version }), "utf8");
    }
    if (name === "design-system.css") checkCss(buf.toString("utf8"));
    if (name.startsWith("masks/")) checkMask(buf.toString("utf8"));
    if (name === "html.mjs") checkRenderers(buf.toString("utf8"));
    contents.push([name, buf]);
    written[name] = sha256(buf);
  }
  const record = {
    source: SOURCE,
    commit,
    version: pkg.version,
    refreshedWith: "node scripts/vendor-design-system.mjs <platform-dir>",
    rewritten,
    files: written,
  };
  return { record, contents };
}

// write: replace outDir with the planned copy and its VENDOR.json.
export function write(outDir, { record, contents }) {
  assertReplaceable(outDir);
  rmSync(outDir, { recursive: true, force: true });
  for (const [name, buf] of contents) {
    mkdirSync(dirname(join(outDir, name)), { recursive: true });
    writeFileSync(join(outDir, name), buf);
  }
  writeFileSync(join(outDir, "VENDOR.json"), `${JSON.stringify(record, null, 2)}\n`);
  return record;
}

export function vendor(platformDir, outDir = DEFAULT_OUT) {
  assertReplaceable(outDir);
  const planned = plan(platformDir);
  assertClean(resolve(platformDir));
  // Replace the folder only after every source file was read and checked.
  return write(outDir, planned);
}

// listFiles: every file under dir, as forward-slash paths relative to it.
export function listFiles(dir, prefix = "") {
  const out = [];
  for (const entry of readdirSync(join(dir, prefix)).sort()) {
    const rel = prefix ? `${prefix}/${entry}` : entry;
    if (statSync(join(dir, rel)).isDirectory()) out.push(...listFiles(dir, rel));
    else out.push(rel);
  }
  return out;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  const outAt = args.indexOf("--out");
  const out = outAt >= 0 ? resolve(args[outAt + 1] ?? "") : DEFAULT_OUT;
  const positional = outAt >= 0 ? args.filter((_, i) => i !== outAt && i !== outAt + 1) : args;
  if (positional.length !== 1 || (outAt >= 0 && !args[outAt + 1])) {
    console.error("usage: node scripts/vendor-design-system.mjs <platform-dir> [--out <dir>]");
    process.exit(2);
  }
  try {
    const r = vendor(positional[0], out);
    console.log(`Vendored design system ${r.version} from platform commit ${r.commit.slice(0, 12)} (${Object.keys(r.files).length} files).`);
  } catch (e) {
    console.error(`vendor-design-system: ${e instanceof VendorError ? e.message : e}`);
    process.exit(1);
  }
}
