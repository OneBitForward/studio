// studio product preview: serve one product's static prototype on 127.0.0.1 for review, and optionally
// render screenshots of every screen with headless Chrome.
//
// Same protections as the design system's gallery server (packages/design-system/scripts/gallery.mjs),
// which cannot be reused directly because it only serves its own demo/ and dist/ folders. Stricter in one
// place: the gallery resolves symbolic links and checks the target stays inside; this server never follows
// one at all (every path component is checked with lstat and the file is opened with O_NOFOLLOW).
//
//   /                    -> 302 /index.html
//   /ds/<f>              -> packages/design-system/dist/<f> (the only shared path a prototype may use)
//   /<f>                 -> products/<name>/prototype/<f>
//
// GET and HEAD only, Host must be 127.0.0.1:<port> or localhost:<port> (stops DNS rebinding), no
// directory listings, no dotfiles, only known file types, a fixed Content-Security-Policy on every
// response. Never binds 4317 or 4318 (Studio Console and its helper).
import { createServer } from "node:http";
import { closeSync, constants as FS, copyFileSync, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, readSync, rmSync, unlinkSync, writeFileSync, accessSync } from "node:fs";
import { execFile } from "node:child_process";
import { homedir, tmpdir } from "node:os";
import { delimiter, isAbsolute, join } from "node:path";

export const RESERVED_PORTS = new Set([4317, 4318]);
export const CSP = "default-src 'self'; connect-src 'none'; object-src 'none'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'";
const TYPES = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".mjs": "text/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".webp": "image/webp",
  ".avif": "image/avif",
  ".woff2": "font/woff2",
  ".txt": "text/plain; charset=utf-8",
};
const HEADERS = {
  "Content-Security-Policy": CSP,
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "Cross-Origin-Opener-Policy": "same-origin",
  "Cross-Origin-Resource-Policy": "same-origin",
  "X-Frame-Options": "DENY",
  "Cache-Control": "no-store",
};
const MAX_FILE = 16 * 1024 * 1024;

const extOf = (s) => {
  const i = s.lastIndexOf(".");
  return i > 0 ? s.slice(i).toLowerCase() : "";
};

/** True when the Host header names this server: 127.0.0.1:<port> or localhost:<port>. */
export function allowedHost(host, port) {
  return typeof host === "string" && (host === `127.0.0.1:${port}` || host.toLowerCase() === `localhost:${port}`);
}

/**
 * resolveRequest(rawUrl) -> { area: "prototype"|"design-system", segments } | { redirect } | null.
 * Refuses encoded slashes and backslashes, NUL, dot segments, dotfiles, empty segments and unknown types.
 */
export function resolveRequest(rawUrl) {
  if (typeof rawUrl !== "string" || !rawUrl.startsWith("/") || rawUrl.startsWith("//")) return null;
  let pathname;
  try {
    pathname = new URL(rawUrl, "http://127.0.0.1").pathname;
  } catch {
    return null;
  }
  if (pathname === "/") return { redirect: "/index.html" };
  if (/%(?:2f|5c|00)/i.test(pathname)) return null;
  let decoded;
  try {
    decoded = decodeURIComponent(pathname);
  } catch {
    return null;
  }
  if (decoded.includes("\0") || decoded.includes("\\")) return null;
  const segments = decoded.slice(1).split("/");
  if (segments.some((s) => s === "" || s.startsWith(".") || s.length > 255)) return null;
  let area = "prototype";
  if (segments[0] === "ds") {
    area = "design-system";
    segments.shift();
  }
  if (!segments.length || !Object.hasOwn(TYPES, extOf(segments.at(-1)))) return null;
  return { area, segments };
}

/** openNoFollow(base, segments) -> { fd, size } or null: every directory is real, the file is a regular file. */
export function openNoFollow(base, segments) {
  let p = base;
  for (let i = 0; i < segments.length - 1; i++) {
    p = join(p, segments[i]);
    const st = lstatSync(p, { throwIfNoEntry: false });
    if (!st || st.isSymbolicLink() || !st.isDirectory()) return null;
  }
  const file = join(p, segments.at(-1));
  let fd;
  try {
    fd = openSync(file, FS.O_RDONLY | (FS.O_NOFOLLOW ?? 0) | (FS.O_NONBLOCK ?? 0));
  } catch {
    return null;
  }
  const st = fstatSync(fd);
  if (!st.isFile() || st.size > MAX_FILE) {
    closeSync(fd);
    return null;
  }
  return { fd, size: st.size };
}

function readAll(fd, size) {
  const buf = Buffer.alloc(size);
  let off = 0;
  while (off < size) {
    const n = readSync(fd, buf, off, size - off, off);
    if (n === 0) break;
    off += n;
  }
  return buf.subarray(0, off);
}

function send(res, status, body, extra = {}) {
  res.writeHead(status, { ...HEADERS, "Content-Type": "text/plain; charset=utf-8", ...extra });
  res.end(body);
}

/** realDir(dir): true when dir is a real directory (not a symbolic link). */
export function realDir(dir) {
  const st = lstatSync(dir, { throwIfNoEntry: false });
  return Boolean(st && !st.isSymbolicLink() && st.isDirectory());
}

export function createPreviewServer({ prototypeDir, designSystemDir }) {
  if (!realDir(prototypeDir)) throw new Error("the prototype folder is missing or is a symbolic link");
  const roots = { prototype: prototypeDir, "design-system": designSystemDir && realDir(designSystemDir) ? designSystemDir : null };
  return createServer((req, res) => {
    try {
      if (req.method !== "GET" && req.method !== "HEAD") return send(res, 405, "Method not allowed", { Allow: "GET, HEAD" });
      if (!allowedHost(req.headers.host, req.socket.localPort)) return send(res, 421, "Misdirected request");
      const r = resolveRequest(req.url);
      if (!r) return send(res, 404, "Not found");
      if (r.redirect) return send(res, 302, "", { Location: r.redirect });
      const base = roots[r.area];
      const opened = base ? openNoFollow(base, r.segments) : null;
      if (!opened) return send(res, 404, "Not found");
      let body;
      try {
        body = readAll(opened.fd, opened.size);
      } finally {
        closeSync(opened.fd);
      }
      return send(res, 200, req.method === "HEAD" ? "" : body, { "Content-Type": TYPES[extOf(r.segments.at(-1))], "Content-Length": String(body.length) });
    } catch {
      if (!res.headersSent) send(res, 500, "Server error");
      else res.destroy();
    }
  });
}

/** parsePort(value) -> number (0 = any free port) or throws. 4317 and 4318 are refused. */
export function parsePort(value) {
  if (value === undefined || value === null) return 0;
  if (!/^\d{1,5}$/.test(String(value))) throw new RangeError("port must be a number from 1024 to 65535");
  const n = Number(value);
  if (n < 1024 || n > 65535) throw new RangeError("port must be a number from 1024 to 65535");
  if (RESERVED_PORTS.has(n)) throw new RangeError(`port ${n} belongs to Studio Console; choose another or leave --port out`);
  return n;
}

const listen = (server, port) =>
  new Promise((resolveListen, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => {
      server.off("error", reject);
      resolveListen(server.address().port);
    });
  });

/** startPreview({prototypeDir, designSystemDir, port}) -> { server, port, url, close() } */
export async function startPreview({ prototypeDir, designSystemDir, port = 0 }) {
  const wanted = parsePort(port === 0 ? undefined : port);
  for (let attempt = 0; attempt < 5; attempt++) {
    const server = createPreviewServer({ prototypeDir, designSystemDir });
    const got = await listen(server, wanted);
    if (!RESERVED_PORTS.has(got)) {
      return { server, port: got, url: `http://127.0.0.1:${got}/index.html`, close: () => new Promise((r) => server.close(() => r())) };
    }
    await new Promise((r) => server.close(() => r()));
  }
  throw new Error("could not get a free port");
}

// ---------- screenshots ----------

const executable = (p) => {
  try {
    accessSync(p, FS.X_OK);
    return lstatSync(p).isFile() || lstatSync(p).isSymbolicLink();
  } catch {
    return false;
  }
};

/** findChrome(env, platform) -> absolute path of a Chrome or Chromium binary, or null. */
export function findChrome(env = process.env, platform = process.platform) {
  if (env.STUDIO_CHROME) return isAbsolute(env.STUDIO_CHROME) && executable(env.STUDIO_CHROME) ? env.STUDIO_CHROME : null;
  if (platform === "darwin") {
    for (const p of ["/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/Applications/Chromium.app/Contents/MacOS/Chromium"]) if (executable(p)) return p;
    return null;
  }
  for (const dir of String(env.PATH ?? "").split(delimiter)) {
    if (!isAbsolute(dir)) continue;
    for (const n of ["google-chrome", "google-chrome-stable", "chromium", "chromium-browser"]) if (executable(join(dir, n))) return join(dir, n);
  }
  return null;
}

export const VIEWPORTS = [
  { width: 1440, height: 900 },
  { width: 390, height: 844 },
];
export const MODES = ["light", "dark"];

/**
 * chromeArgs(url, file, viewport, mode, profileDir): headless, no profile state, no background networking,
 * every host name except 127.0.0.1 resolves to nothing and every non-loopback request goes to a dead proxy,
 * so a page cannot load remote content even if the Content-Security-Policy were missing.
 */
export const DEAD_PROXY = "http://127.0.0.1:9";
export function chromeArgs(url, file, { width, height }, mode, profileDir) {
  return [
    "--headless=new",
    "--disable-gpu",
    "--no-first-run",
    "--no-default-browser-check",
    `--user-data-dir=${profileDir}`,
    "--disable-extensions",
    "--disable-background-networking",
    "--disable-component-update",
    "--disable-sync",
    "--disable-default-apps",
    "--disable-domain-reliability",
    "--no-pings",
    // Loopback is never proxied, so the preview loads directly; everything else, IP literals included (which
    // the resolver rule cannot catch), goes to a proxy on a closed loopback port and fails.
    `--proxy-server=${DEAD_PROXY}`,
    "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1",
    "--hide-scrollbars",
    "--virtual-time-budget=3000",
    `--window-size=${width},${height}`,
    `--blink-settings=preferredColorScheme=${mode === "dark" ? 0 : 1}`,
    ...(mode === "dark" ? ["--force-dark-mode"] : []),
    `--screenshot=${file}`,
    url,
  ];
}

const run = (bin, args, timeout) =>
  new Promise((done) => {
    // Only PATH, HOME and TMPDIR: Chrome on macOS hangs without the real HOME; the profile itself is a fresh
    // temporary folder (--user-data-dir), so no cookies, extensions or sign-in are used.
    execFile(bin, args, { timeout, maxBuffer: 1024 * 1024, env: { PATH: "/usr/bin:/bin", HOME: homedir(), TMPDIR: tmpdir() } }, (err) => done(!err));
  });

/** prepareOutDir(dir): create it (0700) or reuse a real directory; refuse a symbolic link or a file. */
export function prepareOutDir(dir) {
  if (!isAbsolute(dir)) throw new Error("--screenshots needs an absolute folder path");
  const st = lstatSync(dir, { throwIfNoEntry: false });
  if (st && (st.isSymbolicLink() || !st.isDirectory())) throw new Error(`${dir} exists and is not a plain folder`);
  if (!st) mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (!realDir(dir)) throw new Error(`${dir} is not a plain folder`);
}

// placeFile(src, dest): replace dest with a copy of src, never writing through a symbolic link.
function placeFile(src, dest) {
  const st = lstatSync(dest, { throwIfNoEntry: false });
  if (st && st.isDirectory()) throw new Error(`${dest} is a folder`);
  if (st) unlinkSync(dest);
  copyFileSync(src, dest, FS.COPYFILE_EXCL);
}

const slug = (s) => s.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-|-$/g, "");

/**
 * screenshots({ baseUrl, pages: [{target, label}], outDir, chrome, timeoutMs, runner }) -> { shots, failed }
 * target is a prototype page with an optional #fragment (validated by the caller). Writes PNGs and index.md.
 */
export async function screenshots({ baseUrl, pages, outDir, chrome, timeoutMs = 60_000, runner = run, log = () => {} }) {
  prepareOutDir(outDir);
  const work = mkdtempSync(join(tmpdir(), "studio-shots-"));
  const shots = [];
  const failed = [];
  try {
    for (const p of pages) {
      for (const vp of VIEWPORTS) {
        for (const mode of MODES) {
          // A fragment gets "--", so s-01.html#empty and s-01-empty.html never share a file name.
          const [page, fragment] = p.target.split("#");
          const name = `${slug(page.replace(/\.html$/, ""))}${fragment ? `--${slug(fragment)}` : ""}-${mode}-${vp.width}.png`;
          const tmpFile = join(work, name);
          const profile = mkdtempSync(join(work, "profile-"));
          const ok = await runner(chrome, chromeArgs(`${baseUrl}/${p.target}`, tmpFile, vp, mode, profile), timeoutMs);
          rmSync(profile, { recursive: true, force: true });
          const made = lstatSync(tmpFile, { throwIfNoEntry: false });
          if (ok && made && made.isFile()) {
            placeFile(tmpFile, join(outDir, name));
            shots.push({ ...p, mode, width: vp.width, file: name });
            log(`shot    ${name}`);
          } else failed.push({ ...p, mode, width: vp.width });
        }
      }
    }
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
  const lines = ["# Prototype screenshots", "", "Light and dark, at 1440 and 390 pixels wide. Rendered from the local preview with headless Chrome.", ""];
  for (const p of pages) {
    lines.push(`## ${p.label}`, "");
    for (const s of shots.filter((x) => x.target === p.target)) lines.push(`![${p.label}, ${s.mode}, ${s.width}](${s.file})`, "");
    for (const f of failed.filter((x) => x.target === p.target)) lines.push(`- Not rendered: ${f.mode}, ${f.width}`, "");
  }
  const index = join(outDir, "index.md");
  const st = lstatSync(index, { throwIfNoEntry: false });
  if (st) unlinkSync(index);
  writeFileSync(index, `${lines.join("\n").trimEnd()}\n`, { flag: "wx", mode: 0o600 });
  return { shots, failed };
}
