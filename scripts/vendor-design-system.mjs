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
// markup is missing, so an upstream change is noticed, not papered over. It replaces --out only when
// that folder is missing, empty or an earlier copy of the design system (its VENDOR.json says so).
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { dirname, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

const HERE = dirname(fileURLToPath(import.meta.url));
const DEFAULT_OUT = resolve(HERE, "..", "dashboard", "vendor", "design-system");
const MAX_FILE = 2 * 1024 * 1024;
export const SOURCE = "OneBitForward/platform packages/design-system";

// [source path inside packages/design-system, name inside the vendored folder]
export const FILES = [
  ["dist/design-system.css", "design-system.css"],
  ["dist/icons.svg", "icons.svg"],
  ["dist/theme-init.js", "theme-init.js"],
  ["dist/validate.mjs", "validate.mjs"],
  ["dist/validate-rules.json", "validate-rules.json"],
  ["theme.mjs", "theme.mjs"],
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

// The design system draws a few shapes (select arrow, checkbox tick, breadcrumb separator) as CSS masks
// with data: URLs. The Console's CSP (default-src 'self') blocks data: images, so the script writes each
// mask to a file (decoded verbatim; only the stroke colour becomes currentColor, which is the same for a
// mask) and generates csp-masks.css: the same selectors in the same layer with only the URL changed.
// Position, size and spacing still come from the system. Loaded right after design-system.css.
export function extractMasks(css) {
  const masks = [];
  const byUrl = new Map();
  const rules = [];
  const stack = [];
  let i = 0;
  let start = 0;
  while (i < css.length) {
    const ch = css[i];
    if (css.startsWith("/*", i)) {
      i = css.indexOf("*/", i + 2) + 2;
      if (i < 2) break;
      start = i;
      continue;
    }
    if (ch === '"' || ch === "'") {
      const end = css.indexOf(ch, i + 1);
      i = end < 0 ? css.length : end + 1;
      continue;
    }
    if (ch === "{") {
      stack.push(css.slice(start, i).trim());
      start = i + 1;
    } else if (ch === "}") {
      stack.pop();
      start = i + 1;
    } else if (ch === ";") {
      const decl = css.slice(start, i).trim();
      start = i + 1;
      if (decl.includes('url("data:')) {
        const replaced = decl.replace(/url\("(data:image\/svg\+xml,[^"]+)"\)/g, (_, data) => {
          if (!byUrl.has(data)) {
            const svg = decodeURIComponent(data.slice("data:image/svg+xml,".length)).replace(/stroke='black'/g, "stroke='currentColor'").replace(/fill='black'/g, "fill='currentColor'");
            if (!/^<svg xmlns='http:\/\/www\.w3\.org\/2000\/svg'[^<>]*>(<(path|circle|rect|polyline|line)( [a-z-]+='[^'<>]*')*\/>)+<\/svg>$/.test(svg)) {
              throw new VendorError(`unexpected mask image in design-system.css: ${svg.slice(0, 80)}`);
            }
            masks.push(svg);
            byUrl.set(data, `masks/${masks.length}.svg`);
          }
          return `url("/vendor/design-system/${byUrl.get(data)}")`;
        });
        if (/data:/.test(replaced)) throw new VendorError("design-system.css has a data: URL this script does not understand");
        rules.push({ path: [...stack], decl: replaced });
      }
    }
    i++;
  }
  if (/url\((?!"data:image\/svg\+xml,)/.test(css)) throw new VendorError("design-system.css loads a URL; check it works under the Console's CSP");
  // Group declarations by their block path, in source order.
  const groups = [];
  for (const r of rules) {
    const key = r.path.join("\u0000");
    const g = groups.find((x) => x.key === key);
    if (g) g.decls.push(r.decl);
    else groups.push({ key, path: r.path, decls: [r.decl] });
  }
  const out = groups.map((g) => {
    let body = `${g.path[g.path.length - 1]} {\n${g.decls.map((d) => `  ${d};`).join("\n")}\n}`;
    for (const header of g.path.slice(0, -1).reverse()) body = `${header} {\n${body.replace(/^/gm, "  ")}\n}`;
    return body;
  });
  const cssOut = `/* Generated by scripts/vendor-design-system.mjs from design-system.css. Do not edit.\n   The same mask shapes as files, because the Console's CSP blocks data: images. */\n${out.join("\n")}\n`;
  return { css: cssOut, masks };
}

// The gallery is written for packages/design-system/demo/. Inside the Console it is served at
// /design-system/ and the stylesheet at /vendor/design-system/. Each rewrite must match exactly once.
export function rewriteGallery(html, { commit, version }) {
  const rewrites = [
    ['<link rel="stylesheet" href="../dist/design-system.css">', '<link rel="stylesheet" href="/vendor/design-system/design-system.css">\n<link rel="stylesheet" href="/vendor/design-system/csp-masks.css">'],
    // A data: icon breaks the Console's CSP (default-src 'self'); use the Console's own icon.
    ['<link rel="icon" href="data:,">', '<link rel="icon" href="/favicon.svg">'],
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
  for (const [src, name] of FILES) {
    let buf = readRegular(join(pkgDir, src), inside);
    if (name === "gallery/index.html") {
      rewritten[name] = { source: src, sourceSha256: sha256(buf) };
      buf = Buffer.from(rewriteGallery(buf.toString("utf8"), { commit, version: pkg.version }), "utf8");
    }
    contents.push([name, buf]);
    written[name] = sha256(buf);
    if (name === "design-system.css") {
      const { css, masks } = extractMasks(buf.toString("utf8"));
      const extra = [["csp-masks.css", Buffer.from(css, "utf8")], ...masks.map((svg, n) => [`masks/${n + 1}.svg`, Buffer.from(`${svg}\n`, "utf8")])];
      for (const [n, b] of extra) {
        contents.push([n, b]);
        written[n] = sha256(b);
      }
    }
  }
  const record = {
    source: SOURCE,
    commit,
    version: pkg.version,
    refreshedWith: "node scripts/vendor-design-system.mjs <platform-dir>",
    rewritten,
    generated: ["csp-masks.css", "masks/*.svg"],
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
