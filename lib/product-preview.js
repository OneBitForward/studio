// studio product preview: serve one product's static prototype on 127.0.0.1 for review, and optionally
// render screenshots of every screen with headless Chrome.
//
// Same protections as the design system's gallery server (packages/design-system/scripts/gallery.mjs),
// which cannot be reused directly because it only serves its own demo/ and dist/ folders. Stricter in one
// place: the gallery resolves symbolic links and checks the target stays inside; this server never follows
// one at all (every path component is checked with lstat and the file is opened with O_NOFOLLOW).
//
//   /                    -> 302 /index.html
//   /ds/<f>              -> the design system's dist/ (as committed on origin, extracted by the caller)
//   /<f>                 -> products/<name>/prototype/<f>
//
// GET and HEAD only, Host must be exactly 127.0.0.1:<port> (stops DNS rebinding), no directory listings, no
// dotfiles, only the file types in PROTOTYPE_TYPES (prototype) and DS_TYPES (design system), and a
// Content-Security-Policy built for the listening port: the only scripts allowed are the design system's
// own (DS_SCRIPTS); no connections, frames, workers or manifests. Short header, request and keep-alive
// timeouts and a connection cap. Never binds 4317 or 4318 (Studio Console and its helper).
//
// Screenshots drive Chrome over its DevTools pipe (no debugging port): downloads go only to a private folder and
// are cancelled at once, every request
// of every page, frame, popup and worker is intercepted and only the preview's own origin passes, WebRTC may
// not use UDP, all other traffic goes to a dead proxy, the keychain is a mock (no macOS keychain prompt) and
// the profile and HOME are throwaway folders.
import { createServer } from "node:http";
import { spawn } from "node:child_process";
import { closeSync, constants as FS, fstatSync, lstatSync, mkdirSync, mkdtempSync, openSync, readSync, rmSync, unlinkSync, writeFileSync, accessSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, isAbsolute, join } from "node:path";
import { DS_PREFIX, DS_SCRIPTS, PROTOTYPE_TYPES, PAGE_RE, STATE_FRAGMENT_RE } from "./product-check.js";

export const RESERVED_PORTS = new Set([4317, 4318]);
export const DS_TYPES = Object.freeze({
  ".css": "text/css; charset=utf-8",
  ".js": "text/javascript; charset=utf-8",
  ".svg": "image/svg+xml",
  ".woff2": "font/woff2",
  ".txt": "text/plain; charset=utf-8",
});
export const LIMITS = Object.freeze({ headersTimeout: 5_000, requestTimeout: 10_000, keepAliveTimeout: 2_000, maxConnections: 32, maxRequestsPerSocket: 200 });
const MAX_FILE = 16 * 1024 * 1024;

/** cspFor(port): the policy for a preview listening on 127.0.0.1:<port>. */
export function cspFor(port) {
  const origin = `http://127.0.0.1:${port}`;
  return [
    "default-src 'none'",
    `script-src ${DS_SCRIPTS.map((s) => `${origin}/${DS_PREFIX}/${s}`).join(" ")}`,
    "style-src 'self'",
    "img-src 'self'",
    "font-src 'self'",
    "connect-src 'none'",
    "frame-src 'none'",
    "worker-src 'none'",
    "manifest-src 'none'",
    "media-src 'none'",
    "object-src 'none'",
    "base-uri 'none'",
    "form-action 'self'",
    "frame-ancestors 'none'",
  ].join("; ");
}

const HEADERS = {
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "Cross-Origin-Opener-Policy": "same-origin",
  "Cross-Origin-Resource-Policy": "same-origin",
  "X-Frame-Options": "DENY",
  "Cache-Control": "no-store",
};

const extOf = (s) => {
  const i = s.lastIndexOf(".");
  return i > 0 ? s.slice(i).toLowerCase() : "";
};

/** True when the Host header names this server exactly: 127.0.0.1:<port>. */
export function allowedHost(host, port) {
  return typeof host === "string" && host === `127.0.0.1:${port}`;
}

/**
 * resolveRequest(rawUrl) -> { area: "prototype"|"design-system", segments, type } | { redirect } | null.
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
  let types = PROTOTYPE_TYPES;
  if (segments[0] === DS_PREFIX) {
    area = "design-system";
    types = DS_TYPES;
    segments.shift();
  }
  const e = segments.length ? extOf(segments.at(-1)) : "";
  if (!segments.length || !Object.hasOwn(types, e)) return null;
  return { area, segments, type: types[e] };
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

/** realDir(dir): true when dir is a real directory (not a symbolic link). */
export function realDir(dir) {
  const st = lstatSync(dir, { throwIfNoEntry: false });
  return Boolean(st && !st.isSymbolicLink() && st.isDirectory());
}

export function createPreviewServer({ prototypeDir, designSystemDir }) {
  if (!realDir(prototypeDir)) throw new Error("the prototype folder is missing or is a symbolic link");
  const roots = { prototype: prototypeDir, "design-system": designSystemDir && realDir(designSystemDir) ? designSystemDir : null };
  const server = createServer({ headersTimeout: LIMITS.headersTimeout, requestTimeout: LIMITS.requestTimeout, keepAliveTimeout: LIMITS.keepAliveTimeout }, (req, res) => {
    const send = (status, body, extra = {}) => {
      res.writeHead(status, { ...HEADERS, "Content-Security-Policy": cspFor(req.socket.localPort), "Content-Type": "text/plain; charset=utf-8", ...extra });
      res.end(body);
    };
    try {
      if (req.method !== "GET" && req.method !== "HEAD") return send(405, "Method not allowed", { Allow: "GET, HEAD" });
      if (!allowedHost(req.headers.host, req.socket.localPort)) return send(421, "Misdirected request");
      const r = resolveRequest(req.url);
      if (!r) return send(404, "Not found");
      if (r.redirect) return send(302, "", { Location: r.redirect });
      const base = roots[r.area];
      const opened = base ? openNoFollow(base, r.segments) : null;
      if (!opened) return send(404, "Not found");
      let body;
      try {
        body = readAll(opened.fd, opened.size);
      } finally {
        closeSync(opened.fd);
      }
      return send(200, req.method === "HEAD" ? "" : body, { "Content-Type": r.type, "Content-Length": String(body.length) });
    } catch {
      if (!res.headersSent) send(500, "Server error");
      else res.destroy();
    }
  });
  server.maxConnections = LIMITS.maxConnections;
  server.maxRequestsPerSocket = LIMITS.maxRequestsPerSocket;
  return server;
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

const closeServer = (server) =>
  new Promise((r) => {
    server.close(() => r());
    server.closeAllConnections();
  });

/** startPreview({prototypeDir, designSystemDir, port}) -> { server, port, url, close() } */
export async function startPreview({ prototypeDir, designSystemDir, port = 0 }) {
  const wanted = parsePort(port === 0 ? undefined : port);
  for (let attempt = 0; attempt < 5; attempt++) {
    const server = createPreviewServer({ prototypeDir, designSystemDir });
    const got = await listen(server, wanted);
    if (!RESERVED_PORTS.has(got)) {
      return { server, port: got, url: `http://127.0.0.1:${got}/index.html`, close: () => closeServer(server) };
    }
    await closeServer(server);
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
export const DEAD_PROXY = "http://127.0.0.1:9";
// Always passed: without them Chrome with a throwaway HOME asks macOS for a keychain and a dialog appears
// on the Director's screen.
export const KEYCHAIN_FLAGS = Object.freeze(["--use-mock-keychain", "--password-store=basic"]);

/**
 * chromeFlags(profileDir, port): headless, a throwaway profile, a mock keychain, no background networking or
 * updates, WebRTC limited to proxied TCP, and a dead proxy for everything except the preview's own
 * 127.0.0.1:<port> (<-loopback> removes the implicit loopback bypass, so other local ports go to the proxy).
 */
export function chromeFlags(profileDir, port) {
  return [
    "--headless=new",
    ...KEYCHAIN_FLAGS,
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
    "--disable-client-side-phishing-detection",
    "--disable-breakpad",
    "--no-pings",
    "--mute-audio",
    "--hide-scrollbars",
    "--disable-features=MediaRouter,OptimizationHints,Translate,AutofillServerCommunication,CertificateTransparencyComponentUpdater",
    "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
    `--proxy-server=${DEAD_PROXY}`,
    `--proxy-bypass-list=<-loopback>;127.0.0.1:${port}`,
    "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1",
    "--remote-debugging-pipe",
    "about:blank",
  ];
}

/** writeProfilePreferences(profileDir): a second layer under the DevTools deny: downloads blocked, into the profile. */
export function writeProfilePreferences(profileDir) {
  const dl = join(profileDir, "downloads");
  mkdirSync(join(profileDir, "Default"), { recursive: true, mode: 0o700 });
  mkdirSync(dl, { mode: 0o700 });
  const prefs = {
    download: { default_directory: dl, prompt_for_download: false, directory_upgrade: true },
    download_restrictions: 3,
    savefile: { default_directory: dl },
    profile: { default_content_setting_values: { automatic_downloads: 2, popups: 2, notifications: 2, geolocation: 2, media_stream_camera: 2, media_stream_mic: 2 } },
    webrtc: { ip_handling_policy: "disable_non_proxied_udp", multiple_routes_enabled: false, nonproxied_udp_enabled: false },
  };
  writeFileSync(join(profileDir, "Default", "Preferences"), JSON.stringify(prefs), { mode: 0o600 });
  return dl;
}

/** Cdp: a minimal DevTools protocol client over Chrome's --remote-debugging-pipe (Chrome reads fd 3, writes fd 4). */
export class Cdp {
  constructor(input, output) {
    this.input = input;
    this.id = 0;
    this.pending = new Map();
    this.handlers = new Set();
    let buf = "";
    output.setEncoding("utf8");
    output.on("data", (chunk) => {
      buf += chunk;
      let end;
      while ((end = buf.indexOf("\0")) >= 0) {
        const raw = buf.slice(0, end);
        buf = buf.slice(end + 1);
        let msg;
        try {
          msg = JSON.parse(raw);
        } catch {
          continue;
        }
        if (msg.id !== undefined && this.pending.has(msg.id)) {
          const p = this.pending.get(msg.id);
          this.pending.delete(msg.id);
          if (msg.error) p.reject(new Error(String(msg.error.message ?? "DevTools error")));
          else p.resolve(msg.result ?? {});
        } else if (msg.method) for (const h of [...this.handlers]) h(msg);
      }
    });
    output.on("close", () => this.closed());
    output.on("error", () => this.closed());
    input.on?.("error", () => this.closed());
  }

  closed() {
    for (const p of this.pending.values()) p.reject(new Error("Chrome closed the DevTools pipe"));
    this.pending.clear();
  }

  send(method, params = {}, sessionId) {
    const id = ++this.id;
    return new Promise((resolveSend, reject) => {
      this.pending.set(id, { resolve: resolveSend, reject });
      this.input.write(`${JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) })}\0`);
    });
  }

  on(handler) {
    this.handlers.add(handler);
    return () => this.handlers.delete(handler);
  }
}

const withTimeout = (promise, ms, what) => {
  let timer;
  return Promise.race([promise, new Promise((_, reject) => (timer = setTimeout(() => reject(new Error(`${what} timed out`)), ms)))]).finally(() => clearTimeout(timer));
};

// guardSession: intercept every request of a target; its own children (frames, workers) attach paused and are
// guarded the same way before they run.
async function guardSession(cdp, sessionId) {
  await cdp.send("Fetch.enable", { patterns: [{ urlPattern: "*" }] }, sessionId);
  await cdp.send("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: true, flatten: true }, sessionId).catch(() => {});
  await cdp.send("Runtime.runIfWaitingForDebugger", {}, sessionId).catch(() => {});
}

/**
 * chromeEnv(home, work): Chrome's whole environment. HOME and, for macOS, CFFIXED_USER_HOME point at the
 * throwaway home: Chrome on macOS finds its default Downloads folder through Foundation, which ignores HOME but
 * honours CFFIXED_USER_HOME, and Chrome creates a temporary file there whenever a download starts. The keychain
 * is always the mock one (KEYCHAIN_FLAGS), so the substitute home can never bring up a keychain dialog.
 */
export const chromeEnv = (home, work) => ({ PATH: "/usr/bin:/bin", HOME: home, CFFIXED_USER_HOME: home, TMPDIR: work });

/** isAllowedUrl(url, origin): only the preview's own origin (http://127.0.0.1:<port>/...). */
export const isAllowedUrl = (url, origin) => typeof url === "string" && url.startsWith(`${origin}/`);

/**
 * chromeRunner({ chrome, origin, port, shots, timeoutMs }) -> { results: [{ ok }], blocked: [url] }: one
 * throwaway browser renders every shot ({ url, width, height, mode, file }) and writes the PNG to file.
 */
export async function chromeRunner({ chrome, origin, port, shots, timeoutMs = 30_000, spawnFn = spawn }) {
  const work = mkdtempSync(join(tmpdir(), "studio-chrome-"));
  const profile = join(work, "profile");
  const home = join(work, "home");
  const downloads = join(work, "downloads");
  mkdirSync(profile, { mode: 0o700 });
  mkdirSync(home, { mode: 0o700 });
  mkdirSync(downloads, { mode: 0o700 });
  writeProfilePreferences(profile);
  mkdirSync(join(home, "Downloads"), { mode: 0o700 });
  const child = spawnFn(chrome, chromeFlags(profile, port), { stdio: ["ignore", "ignore", "ignore", "pipe", "pipe"], env: chromeEnv(home, work) });
  const exited = new Promise((r) => {
    if (child.exitCode !== null) r();
    else child.once("exit", () => r());
  });
  const results = [];
  const blocked = [];
  try {
    const cdp = new Cdp(child.stdio[3], child.stdio[4]);
    cdp.on((msg) => {
      if (msg.method === "Fetch.requestPaused") {
        const ok = isAllowedUrl(msg.params?.request?.url, origin);
        if (!ok) blocked.push(String(msg.params?.request?.url ?? ""));
        const params = ok ? { requestId: msg.params.requestId } : { requestId: msg.params.requestId, errorReason: "BlockedByClient" };
        cdp.send(ok ? "Fetch.continueRequest" : "Fetch.failRequest", params, msg.sessionId).catch(() => {});
      } else if (msg.method === "Target.attachedToTarget" && msg.params?.sessionId) {
        guardSession(cdp, msg.params.sessionId).catch(() => {});
      } else if (msg.method === "Browser.downloadWillBegin") {
        blocked.push(`download ${String(msg.params?.url ?? "")}`);
        cdp.send("Browser.cancelDownload", { guid: msg.params?.guid }).catch(() => {});
      }
    });
    const step = (method, params, sessionId) => withTimeout(cdp.send(method, params, sessionId), timeoutMs, method);
    // Downloads: Chrome on macOS saves into the real ~/Downloads whatever HOME says, and even a denied download
    // can touch it. So every download is pointed at a private folder inside the work dir (named by id, never by
    // the page), cancelled the moment it begins, counted as blocked, and removed with the work dir.
    await step("Browser.setDownloadBehavior", { behavior: "allowAndName", downloadPath: downloads, eventsEnabled: true });
    // New pages (popups included) attach paused at the browser level and are guarded before they run.
    await step("Target.setAutoAttach", { autoAttach: true, waitForDebuggerOnStart: true, flatten: true });
    const { targetId } = await step("Target.createTarget", { url: "about:blank" });
    const { sessionId } = await step("Target.attachToTarget", { targetId, flatten: true });
    await guardSession(cdp, sessionId);
    await step("Page.enable", {}, sessionId);
    for (const s of shots) {
      let off = () => {};
      try {
        await step("Emulation.setDeviceMetricsOverride", { width: s.width, height: s.height, deviceScaleFactor: 1, mobile: s.width < 600 }, sessionId);
        await step("Emulation.setEmulatedMedia", { features: [{ name: "prefers-color-scheme", value: s.mode }] }, sessionId);
        const loaded = new Promise((r) => {
          off = cdp.on((msg) => msg.method === "Page.loadEventFired" && msg.sessionId === sessionId && r());
        });
        const nav = await step("Page.navigate", { url: s.url }, sessionId);
        if (nav.errorText) throw new Error(nav.errorText);
        await withTimeout(loaded, timeoutMs, "page load");
        await new Promise((r) => setTimeout(r, 300));
        const { data } = await step("Page.captureScreenshot", { format: "png" }, sessionId);
        writeFileSync(s.file, Buffer.from(String(data), "base64"), { flag: "wx", mode: 0o600 });
        results.push({ ok: true });
      } catch (e) {
        results.push({ ok: false, error: e.message });
      } finally {
        off();
      }
    }
    await withTimeout(cdp.send("Browser.close"), 5_000, "Browser.close").catch(() => {});
  } catch (e) {
    while (results.length < shots.length) results.push({ ok: false, error: e.message });
  } finally {
    const timer = setTimeout(() => child.kill("SIGKILL"), 5_000);
    if (child.exitCode === null) child.kill("SIGTERM");
    await exited;
    clearTimeout(timer);
    rmSync(work, { recursive: true, force: true });
  }
  return { results, blocked };
}

/** prepareOutDir(dir): create it (0700) or reuse a real directory; refuse a symbolic link or a file. */
export function prepareOutDir(dir) {
  if (!isAbsolute(dir)) throw new Error("--screenshots needs an absolute folder path");
  const st = lstatSync(dir, { throwIfNoEntry: false });
  if (st && (st.isSymbolicLink() || !st.isDirectory())) throw new Error(`${dir} exists and is not a plain folder`);
  if (!st) mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (!realDir(dir)) throw new Error(`${dir} is not a plain folder`);
}

/**
 * shotName(target, mode, width): the PNG name for a validated target (page.html or page.html#state). Page
 * names never contain "--" and states are lowercase (product-check enforces both), so names never collide.
 */
export function shotName(target, mode, width) {
  const [page, fragment, extra] = String(target).split("#");
  if (extra !== undefined || !PAGE_RE.test(page) || (fragment !== undefined && !STATE_FRAGMENT_RE.test(fragment))) throw new Error(`not a prototype page: ${target}`);
  return `${page.slice(0, -5)}${fragment ? `--${fragment}` : ""}-${mode}-${width}.png`;
}

// removeEntry(path): delete a file or link at path (never follows it); a folder is an error.
function removeEntry(path) {
  const st = lstatSync(path, { throwIfNoEntry: false });
  if (st && st.isDirectory()) throw new Error(`${path} is a folder`);
  if (st) unlinkSync(path);
}

/**
 * screenshots({ baseUrl, port, pages: [{target, label}], outDir, chrome, runner }) -> { shots, failed, blocked }
 * Writes PNGs and index.md into outDir, never through a symbolic link.
 */
export async function screenshots({ baseUrl, port, pages, outDir, chrome, runner = chromeRunner, timeoutMs, log = () => {} }) {
  prepareOutDir(outDir);
  const plan = [];
  for (const p of pages) {
    for (const vp of VIEWPORTS) {
      for (const mode of MODES) {
        const name = shotName(p.target, mode, vp.width);
        removeEntry(join(outDir, name));
        plan.push({ page: p, mode, width: vp.width, height: vp.height, name, url: `${baseUrl}/${p.target}`, file: join(outDir, name) });
      }
    }
  }
  const { results, blocked = [] } = await runner({ chrome, origin: baseUrl, port, shots: plan, timeoutMs });
  const shots = [];
  const failed = [];
  plan.forEach((s, i) => {
    const made = lstatSync(s.file, { throwIfNoEntry: false });
    if (results[i]?.ok && made && made.isFile()) {
      shots.push({ ...s.page, mode: s.mode, width: s.width, file: s.name });
      log(`shot    ${s.name}`);
    } else failed.push({ ...s.page, mode: s.mode, width: s.width });
  });
  const lines = ["# Prototype screenshots", "", "Light and dark, at 1440 and 390 pixels wide. Rendered from the local preview with headless Chrome.", ""];
  for (const p of pages) {
    lines.push(`## ${p.label}`, "");
    for (const s of shots.filter((x) => x.target === p.target)) lines.push(`![${p.label}, ${s.mode}, ${s.width}](${s.file})`, "");
    for (const f of failed.filter((x) => x.target === p.target)) lines.push(`- Not rendered: ${f.mode}, ${f.width}`, "");
  }
  const index = join(outDir, "index.md");
  removeEntry(index);
  writeFileSync(index, `${lines.join("\n").trimEnd()}\n`, { flag: "wx", mode: 0o600 });
  return { shots, failed, blocked };
}
