// The vendored OneBit Forward design system: the copy matches VENDOR.json, the gallery points at the
// Console's URLs, nothing loads what the CSP blocks, and the vendoring script's refusals.
import { test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, symlinkSync, writeFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { vendor, plan, write, assertClean, commitOf, rewriteGallery, checkCss, checkFontCss, checkFont, fontRecord, checkMask, checkRenderers, listFiles, FILES, MASKS, FONTS, LICENCES } from "../scripts/vendor-design-system.mjs";

const ROOT = fileURLToPath(new URL("..", import.meta.url));
const VENDOR_DIR = join(ROOT, "dashboard", "vendor", "design-system");
const RECORD = JSON.parse(readFileSync(join(VENDOR_DIR, "VENDOR.json"), "utf8"));
const sha = (buf) => createHash("sha256").update(buf).digest("hex");

test("vendored files match VENDOR.json byte for byte, and nothing unlisted is in the folder", () => {
  assert.match(RECORD.commit, /^[0-9a-f]{40}$/);
  assert.equal(RECORD.version, "0.3.0");
  const listed = Object.keys(RECORD.files).sort();
  assert.deepEqual(listed, FILES.map(([, name]) => name).sort(), "exactly the files the script copies");
  for (const name of listed) {
    assert.equal(sha(readFileSync(join(VENDOR_DIR, name))), RECORD.files[name], `${name} was edited by hand: refresh it with scripts/vendor-design-system.mjs`);
  }
  assert.deepEqual(listFiles(VENDOR_DIR).filter((f) => f !== "VENDOR.json").sort(), listed);
  assert.ok(!("generated" in RECORD), "nothing is generated any more: the masks ship as files");
  for (const name of ["html.mjs", "copy.js", "theme-switch.js", "masks/chevron.svg", "masks/check.svg", "masks/separator.svg"]) assert.ok(listed.includes(name), name);
});

test("the vendored gallery points at the Console's URLs, loads copy.js and theme-switch.js, and shows its platform commit", () => {
  const html = readFileSync(join(VENDOR_DIR, "gallery", "index.html"), "utf8");
  assert.ok(!/(?:href|src)="\.\.\//.test(html));
  assert.ok(!/data:/.test(html), "no data: URL (blocked by the CSP)");
  assert.match(html, /<script src="\/vendor\/design-system\/copy\.js" defer><\/script>\n<script src="\/vendor\/design-system\/theme-switch\.js" defer><\/script>\n<link rel="preload" href="\/vendor\/design-system\/fonts\/inter-latin\.woff2" as="font" type="font\/woff2" crossorigin>\n<link rel="stylesheet" href="\/vendor\/design-system\/fonts\.css">\n<link rel="stylesheet" href="\/vendor\/design-system\/design-system\.css">/);
  assert.ok(!html.includes("csp-masks.css"));
  assert.match(html, /<link rel="icon" href="\/favicon\.svg">/);
  assert.ok(html.includes(`design system 0.3.0 from platform commit <code>${RECORD.commit.slice(0, 12)}</code>`));
  assert.match(html, /<a class="ob-link" href="\/">Back to Studio Console<\/a>/);
  // 0.2 sections the Director asked about.
  assert.match(html, /Copy button/);
  assert.match(html, /Command block/);
  // 0.3: the Typefaces section with real faces, and the Romanian and Polish lines that use latin-ext.
  assert.match(html, /<h2>Typefaces<\/h2>/);
  assert.match(html, /lang="ro"[^]*Știință și țară/);
  assert.match(html, /lang="pl"/);
});

test("fonts: every vendored font and licence is the file fonts/SOURCES.json records; the fonts stylesheets load only those fonts", () => {
  const sources = JSON.parse(readFileSync(join(VENDOR_DIR, "fonts", "SOURCES.json"), "utf8"));
  const want = fontRecord(sources);
  for (const f of FONTS) {
    const buf = readFileSync(join(VENDOR_DIR, "fonts", `${f}.woff2`));
    assert.equal(checkFont(buf, `${f}.woff2`, want), buf, f);
    assert.equal(RECORD.files[`fonts/${f}.woff2`], want[`${f}.woff2`], `${f}: VENDOR.json and SOURCES.json agree`);
  }
  for (const l of LICENCES) {
    checkFont(readFileSync(join(VENDOR_DIR, "fonts", l)), l, want);
    assert.match(readFileSync(join(VENDOR_DIR, "fonts", l), "utf8"), /SIL OPEN FONT LICENSE Version 1\.1/, l);
  }
  for (const c of ["fonts.css", "fonts-inter.css"]) checkFontCss(readFileSync(join(VENDOR_DIR, c), "utf8"), c);
  const urlsOf = (c) => [...new Set([...readFileSync(join(VENDOR_DIR, c), "utf8").matchAll(/url\("fonts\/([a-z0-9-]+)\.woff2"\)/g)].map((m) => m[1]))].sort();
  assert.deepEqual(urlsOf("fonts-inter.css"), FONTS.filter((f) => f.startsWith("inter-")).sort(), "the Console's stylesheet: Inter only");
  assert.deepEqual(urlsOf("fonts.css"), [...FONTS].sort(), "the gallery's stylesheet: every family");
  // The metric-matched fallbacks the design system provides (they keep the layout steady while Inter loads).
  assert.match(readFileSync(join(VENDOR_DIR, "fonts-inter.css"), "utf8"), /font-family: "Inter Fallback";[^}]*size-adjust:/);
});

test("font checks refuse a tampered, unrecorded or mislabelled font and any other url in a fonts stylesheet", () => {
  const want = fontRecord(JSON.parse(readFileSync(join(VENDOR_DIR, "fonts", "SOURCES.json"), "utf8")));
  const good = readFileSync(join(VENDOR_DIR, "fonts", "inter-latin.woff2"));
  const tampered = Buffer.from(good);
  tampered[tampered.length - 1] ^= 1;
  assert.throws(() => checkFont(tampered, "inter-latin.woff2", want), /does not match its sha256/);
  assert.throws(() => checkFont(good, "evil.woff2", want), /records no sha256/);
  assert.throws(() => checkFont(Buffer.from("<html>not a font</html>"), "inter-latin.woff2", want), /not a WOFF2 file/);
  assert.throws(() => checkFont(Buffer.from("changed licence"), "OFL-Inter.txt", want), /does not match/);
  assert.throws(() => checkFont(good, "__proto__", want), /records no sha256/);
  assert.throws(() => fontRecord({}), /no families/);
  assert.deepEqual(fontRecord({ families: [{ files: [{ file: "x.woff2", sha256Shipped: "not-hex" }], licence: { file: "L", sha256: "" } }, null] }), {}, "malformed records are ignored, so the file is refused");
  const face = (src) => `@font-face { font-family: "Inter"; src: ${src}; }`;
  assert.doesNotThrow(() => checkFontCss(face('url("fonts/inter-latin.woff2") format("woff2")')));
  assert.doesNotThrow(() => checkFontCss(face('local("Arial"), local("Arimo")') + face('url("fonts/fraunces-latin.woff2") format("woff2")')));
  for (const [bad, why] of [
    [face('url("fonts/other.woff2")'), /only fonts/],
    [face('url("https://fonts.gstatic.com/x.woff2")'), /only fonts/],
    [face("url(fonts/inter-latin.woff2)"), /only fonts/],
    [face("url('fonts/inter-latin.woff2')"), /only fonts/],
    [face('URL("fonts/../server.woff2")'), /only fonts/],
    [face('url("fonts/inter-latin.woff2"), url("//evil.example/x.woff2")'), /only fonts/],
    [face('url("fonts/inter-latin.woff2?x")'), /only fonts/],
    [face('\\75rl("https://evil.example/x.woff2")'), /backslash/],
    [face('url("data:font/woff2;base64,AAAA")'), /data: URL/],
    [`@import url("fonts/inter-latin.woff2"); ${face('url("fonts/inter-latin.woff2")')}`, /unexpected text "@import/],
    [`@media print { ${face('url("fonts/inter-latin.woff2")')} }`, /unexpected text "@media/],
    // Codex: top-level rules other than @font-face, and a } smuggled into a descriptor.
    [`body{display:none} ${face('url("fonts/inter-latin.woff2")')}`, /unexpected text "body\{display:none\}/],
    [`${face('url("fonts/inter-latin.woff2")')} body{display:none}`, /unexpected text "body/],
    [`${face('url("fonts/inter-latin.woff2")')} }`, /unexpected text "\}"/],
    ['@font-face { font-family: "x}body{display:none"; src: url("fonts/inter-latin.woff2"); }', /unclosed string|unexpected text/],
    ['@font-face { font-family: Inter } body { display: none; src: url("fonts/inter-latin.woff2"); }', /without font-family and src|unexpected text "body/],
    ['@font-face { font-family: Inter; src: url("fonts/inter-latin.woff2") } body { display: none; }', /unexpected text "body/],
    ['@font-face { font-family: "Inter"; src: url("fonts/inter-latin.woff2"); color: red; }', /the descriptor "color"/],
    ['@font-face { font-family: "Inter"; src: url("fonts/inter-latin.woff2"); font-feature-settings: "ss01"; }', /the descriptor "font-feature-settings"/],
    ['@font-face { font-family: "Inter"; src: url("fonts/inter-latin.woff2"); font-display: swap !important; }', /the value of font-display/],
    ['@font-face { font-family: "Inter"; src: url("fonts/inter-latin.woff2"); unicode-range: url("fonts/inter-latin.woff2"); }', /a url\( in unicode-range/],
    ['@font-face { font-family: "a;b"; src: url("fonts/inter-latin.woff2"); }', /a ; or line break inside a quoted string/],
    ['@font-face { font-family: "Inter"; src: url("fonts/inter-latin.woff2") /* x */; }', /a brace or comment inside/],
    ['@font-face { font-family: "Inter"; src: url("fonts/inter-latin.woff2");', /an unclosed @font-face block/],
    ['/* unclosed @font-face { src: url("fonts/inter-latin.woff2"); }', /an unclosed comment/],
    ['@font-face { garbage; src: url("fonts/inter-latin.woff2"); }', /an unreadable declaration/],
    ['@font-face { font-family:; src: url("fonts/inter-latin.woff2"); }', /the value of font-family/],
    ['/* only a comment */', /no @font-face block/],
    [`${face('url("fonts/inter-latin.woff2")')} @font-face {}`, /without font-family and src/],
    ['@font-face { font-family: "Inter"; src: url("fonts/inter-latin.woff2"); src: url("fonts/fraunces-latin.woff2"); }', /src twice/],
    [face('image-set("fonts/inter-latin.woff2" 1x), url("fonts/inter-latin.woff2")'), /image-set/],
    [face('local("Arial")'), /declares no vendored font/],
    [face('url("fonts/inter-latin.woff2"), image-set("x" 1x)'), /image-set/],
  ]) assert.throws(() => checkFontCss(bad), why, bad);
  // design-system.css and the gallery stylesheets may not declare fonts or escape anything.
  assert.throws(() => checkCss(face('url("masks/check.svg")')), /declares fonts/);
  assert.throws(() => checkCss('a { content: "\\2014"; }'), /backslash/);
  assert.throws(() => checkCss('a { mask: url( "masks/check.svg" x); }'), /cannot read/);
  assert.throws(() => checkCss('a { background: image-set("masks/check.svg" 1x); }'), /declares fonts or images/);
  assert.throws(() => checkCss('a { background: url("https://e.example/x"); }', "gallery/gallery.css"), /^Error: gallery\/gallery\.css loads/);
});

test("the design system CSS loads only its own mask files, each a plain shape; the renderers are self-contained", () => {
  const css = readFileSync(join(VENDOR_DIR, "design-system.css"), "utf8");
  assert.equal(checkCss(css), css);
  const urls = [...css.replace(/\/\*[^]*?\*\//g, "").matchAll(/url\(\s*"([^"]+)"\s*\)/g)].map((m) => m[1]);
  assert.deepEqual([...new Set(urls)].sort(), MASKS.map((m) => `masks/${m}.svg`).sort());
  for (const m of MASKS) checkMask(readFileSync(join(VENDOR_DIR, "masks", `${m}.svg`), "utf8"));
  checkRenderers(readFileSync(join(VENDOR_DIR, "html.mjs"), "utf8"));
});

test("vendoring checks: data: URLs, foreign URLs, @import, unsafe masks, renderers that import or evaluate", () => {
  assert.throws(() => checkCss('a { mask: url("data:image/svg+xml,x"); }'), /data: URL/);
  assert.throws(() => checkCss("a { background: url(https://example.com/x.png); }"), /loads "https:/);
  assert.throws(() => checkCss('a { mask: url("masks/other.svg"); }'), /only masks/);
  assert.throws(() => checkCss('a { mask: url("../masks/check.svg"); }'), /only masks/);
  assert.throws(() => checkCss('@import "x.css";'), /@import/);
  assert.doesNotThrow(() => checkCss('/* never data: URLs */ a { mask: url("masks/check.svg"); }'), "comments may mention data:");
  const ok = '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none"><path d="M1 1"/></svg>';
  assert.equal(checkMask(ok), ok);
  for (const bad of [
    '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>',
    '<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"><path d="M1 1"/></svg>',
    '<svg xmlns="http://www.w3.org/2000/svg"><path style="fill:red" d="M1 1"/></svg>',
    '<svg xmlns="http://www.w3.org/2000/svg"><image href="https://example.com/x.png"/></svg>',
    '<svg xmlns="http://www.w3.org/2000/svg"><path fill="url(#g)" d="M1"/></svg>',
    "<svg><path/></svg>",
  ]) assert.throws(() => checkMask(bad), /unexpected mask image/, bad);
  for (const bad of ["import fs from 'node:fs';", "const x = await import('x');", "require('fs')", "eval('1')", "new Function('x')", "process.env.X", "globalThis.x = 1"]) {
    assert.throws(() => checkRenderers(bad), /not self-contained/, bad);
  }
  assert.equal(checkRenderers("function requireId() {}"), "function requireId() {}");
});

// A throwaway platform checkout for the vendoring script. `refs` "git" makes a real repository with
// one commit; "loose", "packed" and "worktree" write only the .git files commitOf reads.
function fakePlatform({ refs = "git" } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "studio-platform-"));
  const pkg = join(dir, "packages", "design-system");
  for (const [src, name] of FILES) {
    mkdirSync(join(pkg, src, ".."), { recursive: true });
    cpSync(join(VENDOR_DIR, name), join(pkg, src));
  }
  // The real source of the gallery, before the rewrite.
  const original = readFileSync(join(pkg, "demo", "index.html"), "utf8")
    .replace('<link rel="stylesheet" href="/vendor/design-system/design-system.css">', '<link rel="stylesheet" href="../dist/design-system.css">')
    .replace('<link rel="preload" href="/vendor/design-system/fonts/inter-latin.woff2" as="font" type="font/woff2" crossorigin>', '<link rel="preload" href="../dist/fonts/inter-latin.woff2" as="font" type="font/woff2" crossorigin>')
    .replace('<link rel="stylesheet" href="/vendor/design-system/fonts.css">', '<link rel="stylesheet" href="../dist/fonts.css">')
    .replace('<script src="/vendor/design-system/copy.js" defer></script>', '<script src="../dist/copy.js" defer></script>')
    .replace('<script src="/vendor/design-system/theme-switch.js" defer></script>', '<script src="../dist/theme-switch.js" defer></script>')
    .replace('<link rel="icon" href="/favicon.svg">', '<link rel="icon" href="favicon.svg">')
    .replace(/\n {2}<p class="demo-toolbar__note"><strong>In Studio Console\.<\/strong>[^\n]*/, "");
  writeFileSync(join(pkg, "demo", "index.html"), original);
  writeFileSync(join(pkg, "package.json"), JSON.stringify({ name: "@onebitforward/design-system", version: "9.8.7" }));
  if (refs === "git") {
    const g = (...a) => execFileSync("git", ["-C", dir, "-c", "user.email=t@example.invalid", "-c", "user.name=t", "-c", "commit.gpgsign=false", ...a], { stdio: "ignore" });
    g("init", "-q", "-b", "main");
    g("add", "-A");
    g("commit", "-qm", "design system");
    const sha1 = execFileSync("git", ["-C", dir, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
    return { dir, pkg, sha1, original };
  }
  const sha1 = "a".repeat(40);
  const git = refs === "worktree" ? join(dir, "gitdir") : join(dir, ".git");
  mkdirSync(join(git, "refs", "heads"), { recursive: true });
  writeFileSync(join(git, "HEAD"), "ref: refs/heads/main\n");
  if (refs === "packed") writeFileSync(join(git, "packed-refs"), `# pack-refs\n${sha1} refs/heads/main\n`);
  else writeFileSync(join(git, "refs", "heads", "main"), `${sha1}\n`);
  if (refs === "worktree") writeFileSync(join(dir, ".git"), "gitdir: gitdir\n");
  return { dir, pkg, sha1, original };
}

test("vendoring script: copies, rewrites, records hashes and the source hash of each rewritten file", () => {
  const { dir, sha1, original } = fakePlatform();
  const out = join(dir, "out");
  const r = vendor(dir, out);
  assert.equal(r.commit, sha1);
  assert.equal(r.version, "9.8.7");
  assert.equal(r.source, "OneBitForward/platform packages/design-system");
  for (const [name, hash] of Object.entries(r.files)) assert.equal(sha(readFileSync(join(out, name))), hash);
  assert.deepEqual(r.rewritten, { "gallery/index.html": { source: "demo/index.html", sourceSha256: sha(Buffer.from(original)) } });
  assert.deepEqual(JSON.parse(readFileSync(join(out, "VENDOR.json"), "utf8")), r);
  assert.ok(readFileSync(join(out, "gallery", "index.html"), "utf8").includes(`design system 9.8.7 from platform commit <code>${sha1.slice(0, 12)}</code>`));
  // The same inputs give the committed copy (apart from the commit and version in the gallery note).
  for (const name of Object.keys(RECORD.files).filter((n) => n !== "gallery/index.html")) assert.equal(r.files[name], RECORD.files[name], name);
  assert.equal(RECORD.rewritten["gallery/index.html"].sourceSha256, sha(Buffer.from(original.replace("9.8.7", RECORD.version))), "the committed copy came from this gallery source");
  // Refreshing over an earlier copy is allowed.
  assert.equal(vendor(dir, out).commit, sha1);
  rmSync(dir, { recursive: true, force: true });
});

test("vendoring script reads loose, packed and worktree refs", () => {
  for (const refs of ["loose", "packed", "worktree"]) {
    const { dir, sha1 } = fakePlatform({ refs });
    assert.equal(commitOf(dir), sha1, refs);
    assert.equal(plan(dir).record.commit, sha1, refs);
    // Without a real repository the cleanliness check cannot run, so vendoring is refused.
    assert.throws(() => vendor(dir, join(dir, "out")), /cannot read git status/);
    assert.ok(!existsSync(join(dir, "out")));
    rmSync(dir, { recursive: true, force: true });
  }
});

test("vendoring script refuses a platform checkout with uncommitted or untracked changes in the design system", () => {
  const { dir, pkg } = fakePlatform();
  writeFileSync(join(pkg, "dist", "icons.svg"), "<svg/>");
  assert.throws(() => vendor(dir, join(dir, "out")), /uncommitted changes under packages\/design-system/);
  execFileSync("git", ["-C", dir, "checkout", "-q", "--", "."]);
  writeFileSync(join(pkg, "dist", "new-file.css"), "a{}");
  assert.throws(() => vendor(dir, join(dir, "out")), /uncommitted changes/);
  rmSync(join(pkg, "dist", "new-file.css"));
  writeFileSync(join(dir, "elsewhere.txt"), "x");
  assert.equal(vendor(dir, join(dir, "out")).version, "9.8.7", "changes outside packages/design-system do not matter");
  assert.throws(() => assertClean(join(dir, "missing")), /cannot read git status/);
  rmSync(dir, { recursive: true, force: true });
});

test("vendoring script replaces --out only when missing, empty or an earlier design system copy", () => {
  const { dir } = fakePlatform();
  const out = join(dir, "out");
  writeFileSync(out, "a file");
  assert.throws(() => vendor(dir, out), /--out is not a folder/);
  rmSync(out);
  mkdirSync(out);
  writeFileSync(join(out, "precious.txt"), "keep me");
  assert.throws(() => vendor(dir, out), /refusing to replace/);
  assert.equal(readFileSync(join(out, "precious.txt"), "utf8"), "keep me", "nothing deleted");
  writeFileSync(join(out, "VENDOR.json"), JSON.stringify({ source: "someone else" }));
  assert.throws(() => vendor(dir, out), /refusing to replace/);
  writeFileSync(join(out, "VENDOR.json"), "not json");
  assert.throws(() => vendor(dir, out), /refusing to replace/);
  assert.ok(existsSync(join(out, "precious.txt")));
  rmSync(out, { recursive: true });
  mkdirSync(out);
  assert.equal(vendor(dir, out).version, "9.8.7", "an empty folder is fine");
  assert.throws(() => write(join(dir, "packages"), plan(dir)), /refusing to replace/, "write checks too");
  rmSync(dir, { recursive: true, force: true });
});

test("vendoring script refuses symbolic links, oversized files, foreign packages, unsafe sources and changed gallery markup", () => {
  const { dir, pkg } = fakePlatform();
  const css = join(pkg, "dist", "design-system.css");
  const saved = readFileSync(css);
  rmSync(css);
  symlinkSync("/etc/hosts", css);
  assert.throws(() => vendor(dir, join(dir, "out")), /not a regular file/);
  rmSync(css);
  writeFileSync(css, saved);
  // A symbolic link to a folder outside the package, holding the same files.
  const outside = mkdtempSync(join(tmpdir(), "studio-outside-"));
  cpSync(join(pkg, "dist"), join(outside, "dist"), { recursive: true });
  rmSync(join(pkg, "dist"), { recursive: true });
  symlinkSync(join(outside, "dist"), join(pkg, "dist"));
  assert.throws(() => vendor(dir, join(dir, "out")), /outside packages\/design-system/);
  rmSync(join(pkg, "dist"));
  cpSync(join(outside, "dist"), join(pkg, "dist"), { recursive: true });
  rmSync(outside, { recursive: true, force: true });
  writeFileSync(css, Buffer.alloc(2 * 1024 * 1024 + 1));
  assert.throws(() => vendor(dir, join(dir, "out")), /too large/);
  // A stylesheet, a mask or renderers that would not be safe in the Console are refused before anything is written.
  writeFileSync(css, 'a { mask: url("data:image/svg+xml,x"); }');
  assert.throws(() => plan(dir), /data: URL/);
  writeFileSync(css, saved);
  const mask = join(pkg, "dist", "masks", "check.svg");
  const savedMask = readFileSync(mask);
  writeFileSync(mask, '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
  assert.throws(() => plan(dir), /unexpected mask image/);
  writeFileSync(mask, savedMask);
  const html = join(pkg, "html.mjs");
  const savedHtml = readFileSync(html);
  writeFileSync(html, `import { exec } from "node:child_process";\n${savedHtml}`);
  assert.throws(() => plan(dir), /not self-contained/);
  writeFileSync(html, savedHtml);
  // A font or licence that is not the recorded file, or a fonts stylesheet that loads anything else.
  const font = join(pkg, "dist", "fonts", "fraunces-latin.woff2");
  const savedFont = readFileSync(font);
  const evil = Buffer.from(savedFont);
  evil[100] ^= 0xff;
  writeFileSync(font, evil);
  assert.throws(() => vendor(dir, join(dir, "out")), /fraunces-latin\.woff2 does not match its sha256/);
  assert.ok(!existsSync(join(dir, "out")), "nothing written");
  writeFileSync(font, savedFont);
  const sourcesFile = join(pkg, "fonts", "SOURCES.json");
  const savedSources = readFileSync(sourcesFile, "utf8");
  // Changing the record to match a tampered file is a change under packages/design-system, so vendor() refuses it too;
  // plan() alone shows the record is what decides.
  writeFileSync(sourcesFile, savedSources.replace(/"sha256Shipped": "2606a909[0-9a-f]+"/, `"sha256Shipped": "${sha(evil)}"`));
  writeFileSync(font, evil);
  assert.equal(plan(dir).record.files["fonts/fraunces-latin.woff2"], sha(evil));
  assert.throws(() => vendor(dir, join(dir, "out")), /uncommitted changes/);
  writeFileSync(font, savedFont);
  writeFileSync(sourcesFile, "{ not json");
  assert.throws(() => plan(dir), /SOURCES\.json is not valid JSON/);
  writeFileSync(sourcesFile, savedSources);
  const licence = join(pkg, "dist", "fonts", "OFL-Inter.txt");
  const savedLicence = readFileSync(licence);
  writeFileSync(licence, `${savedLicence}\nextra terms`);
  assert.throws(() => plan(dir), /OFL-Inter\.txt does not match/);
  writeFileSync(licence, savedLicence);
  const fontsCss = join(pkg, "dist", "fonts-inter.css");
  const savedFontsCss = readFileSync(fontsCss, "utf8");
  writeFileSync(fontsCss, savedFontsCss.replace('url("fonts/inter-latin.woff2")', 'url("https://fonts.gstatic.com/s/inter/x.woff2")'));
  assert.throws(() => plan(dir), /fonts-inter\.css loads something other than/);
  writeFileSync(fontsCss, savedFontsCss);
  rmSync(font);
  symlinkSync(join(pkg, "dist", "fonts", "fraunces-latin-ext.woff2"), font);
  assert.throws(() => plan(dir), /not a regular file/);
  rmSync(font);
  writeFileSync(font, savedFont);
  assert.equal(plan(dir).record.files["fonts/fraunces-latin.woff2"], RECORD.files["fonts/fraunces-latin.woff2"], "restored");
  const gallery = join(pkg, "demo", "index.html");
  const savedGallery = readFileSync(gallery, "utf8");
  writeFileSync(gallery, savedGallery.replace("</head>", "<script>alert(1)</script></head>"));
  assert.throws(() => plan(dir), /inline script/);
  writeFileSync(gallery, savedGallery);
  writeFileSync(join(pkg, "package.json"), JSON.stringify({ name: "evil", version: "1.0.0" }));
  assert.throws(() => vendor(dir, join(dir, "out")), /not the design system/);
  assert.throws(() => plan(join(dir, "nowhere")), /missing/);
  assert.throws(() => commitOf(join(dir, "nowhere")), /not a git checkout/);
  assert.throws(() => rewriteGallery("<html></html>", { commit: "a".repeat(40), version: "1.0.0" }), /gallery markup changed/);
  rmSync(dir, { recursive: true, force: true });
  const usage = spawnSync(process.execPath, [join(ROOT, "scripts", "vendor-design-system.mjs")], { encoding: "utf8" });
  assert.equal(usage.status, 2);
  const bad = spawnSync(process.execPath, [join(ROOT, "scripts", "vendor-design-system.mjs"), join(tmpdir(), "no-such-platform"), "--out", join(tmpdir(), "no-such-out")], { encoding: "utf8" });
  assert.equal(bad.status, 1);
  assert.match(bad.stderr, /vendor-design-system: missing/);
});
