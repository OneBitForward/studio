import { test } from "node:test";
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import { request, createServer as httpServer } from "node:http";
import { createServer as netServer } from "node:net";
import { createSocket } from "node:dgram";
import { spawn } from "node:child_process";
import { PassThrough } from "node:stream";
import { chmodSync, existsSync, lstatSync, lutimesSync, mkdirSync, mkdtempSync, utimesSync, readFileSync, readdirSync, rmSync, symlinkSync, unlinkSync, watch, writeFileSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import {
  allowedHost, Cdp, chromeFlags, chromeRunner, cspFor, createPreviewServer, DS_TYPES, findChrome, isAllowedUrl, KEYCHAIN_FLAGS, LIMITS, parsePort,
  prepareOutDir, previousShots, removeStaleWork, resolveRequest, screenshots, shotName, startPreview, writeProfilePreferences, RESERVED_PORTS,
} from "../lib/product-preview.js";
import { classifyUrl, DS_SCRIPTS, LIMITS as CHECK_LIMITS, PROTOTYPE_TYPES, walk } from "../lib/product-check.js";
import { write } from "./product-fixtures.js";

function site() {
  const root = mkdtempSync(join(tmpdir(), "studio-preview-"));
  const proto = join(root, "prototype");
  const ds = join(root, "dist");
  write(proto, { "index.html": "<p>index</p>", "s-01.html": "<p>one</p>", "sub/page.css": "p{}", ".hidden.html": "no", "notes.exe": "x", "app.js": "alert(1)", "data.txt": "x" });
  write(ds, { "design-system.css": "/* ds */", "fonts/inter-latin.woff2": "font", "theme-init.js": "/* init */" });
  const outside = join(root, "outside");
  write(outside, { "secret.html": "SECRET", "inner/x.css": "SECRET" });
  symlinkSync(join(outside, "secret.html"), join(proto, "link.html"));
  symlinkSync(join(outside, "inner"), join(proto, "linked"));
  symlinkSync(join(outside, "secret.html"), join(ds, "leak.css"));
  const designSystem = new Map([["design-system.css", Buffer.from("/* ds */")], ["fonts/inter-latin.woff2", Buffer.from("font")], ["theme-init.js", Buffer.from("/* init */")]]);
  // The snapshot is what product check reads: walk() drops symbolic links and keeps only served types.
  return { root, proto, ds, outside, files: walk(proto).buffers, designSystem };
}

// raw(port, path, { method, host }) -> { status, headers, body }: sends the path exactly as given.
const raw = (port, path, { method = "GET", host = `127.0.0.1:${port}` } = {}) =>
  new Promise((done, fail) => {
    const req = request({ host: "127.0.0.1", port, path, method, headers: { host } }, (res) => {
      let body = "";
      res.on("data", (c) => (body += c));
      res.on("end", () => done({ status: res.statusCode, headers: res.headers, body }));
    });
    req.on("error", fail);
    req.end();
  });

async function serve(fn) {
  const s = site();
  const p = await startPreview({ files: s.files, designSystem: s.designSystem });
  try {
    await fn(p, s);
  } finally {
    await p.close();
  }
}

test("preview: serves the prototype at / and the design system at /ds/, with a policy for its own port", () =>
  serve(async (p) => {
    assert.ok(!RESERVED_PORTS.has(p.port));
    assert.equal(p.url, `http://127.0.0.1:${p.port}/index.html`);
    const ok = await raw(p.port, "/s-01.html");
    assert.equal(ok.status, 200);
    assert.equal(ok.body, "<p>one</p>");
    assert.equal(ok.headers["content-type"], "text/html; charset=utf-8");
    const csp = ok.headers["content-security-policy"];
    assert.equal(csp, cspFor(p.port));
    const origin = `http://127.0.0.1:${p.port}`;
    assert.match(csp, /^default-src 'none'; /);
    assert.ok(csp.includes(`script-src ${DS_SCRIPTS.map((f) => `${origin}/ds/${f}`).join(" ")};`), "exactly the design system's scripts, on this port");
    assert.ok(!/script-src[^;]*'self'/.test(csp) && !csp.includes("unsafe"));
    for (const d of ["style-src 'self'", "img-src 'self'", "font-src 'self'", "connect-src 'none'", "frame-src 'none'", "worker-src 'none'", "manifest-src 'none'", "object-src 'none'", "base-uri 'none'", "form-action 'self'", "frame-ancestors 'none'"]) assert.ok(csp.includes(d), d);
    assert.equal(ok.headers["x-content-type-options"], "nosniff");
    assert.equal(ok.headers["x-frame-options"], "DENY");
    assert.equal(ok.headers["cache-control"], "no-store");
    assert.equal((await raw(p.port, "/sub/page.css")).status, 200);
    assert.equal((await raw(p.port, "/ds/design-system.css")).body, "/* ds */");
    assert.equal((await raw(p.port, "/ds/theme-init.js")).headers["content-type"], "text/javascript; charset=utf-8");
    assert.equal((await raw(p.port, "/ds/fonts/inter-latin.woff2")).headers["content-type"], "font/woff2");
    assert.equal((await raw(p.port, "/s-01.html?x=1")).status, 200);
    const root = await raw(p.port, "/");
    assert.equal(root.status, 302);
    assert.equal(root.headers.location, "/index.html");
    const head = await raw(p.port, "/s-01.html", { method: "HEAD" });
    assert.equal(head.status, 200);
    assert.equal(head.body, "");
    assert.equal((await raw(p.port, "/nope.html")).headers["content-security-policy"], cspFor(p.port), "errors carry the policy too");
  }));

test("preview: traversal, encoded paths, dotfiles, scripts, unknown types and symbolic links are refused", () =>
  serve(async (p) => {
    for (const path of [
      "/../outside/secret.html", "/%2e%2e/outside/secret.html", "/sub/..%2f..%2foutside/secret.html", "/%2E%2E%2Foutside%2Fsecret.html",
      "/sub%5c..%5cindex.html", "/index.html%00.css", "/.hidden.html", "/notes.exe", "/app.js", "/data.txt", "/sub", "/sub/", "/link.html", "/linked/x.css",
      "/ds/", "/ds/%2e%2e/prototype/index.html", "/ds/leak.css", "//example.com/index.html", "/design-system/design-system.css",
      "/%ff.html", "/a//b.html", `/${"a".repeat(300)}.html`,
    ]) {
      const r = await raw(p.port, path);
      assert.ok([400, 404].includes(r.status), `${path} -> ${r.status}`);
      assert.ok(!r.body.includes("SECRET") && !r.body.includes("alert"), path);
    }
    // What the check refuses as a link with an encoded separator is exactly what the preview cannot serve.
    for (const path of ["/sub%2fpage.css", "/sub%2Fpage.css", "/sub%5cpage.css"]) {
      assert.equal((await raw(p.port, path)).status === 200, false, path);
      assert.equal(classifyUrl(path).kind, "bad", path);
    }
    // Plain dot segments are resolved the way a browser resolves them, and stay inside the served folders.
    assert.equal((await raw(p.port, "/ds/../index.html")).body, "<p>index</p>");
    assert.equal((await raw(p.port, "/sub/../../../s-01.html")).body, "<p>one</p>");
  }));

test("preview: only GET and HEAD, and only for Host 127.0.0.1:<port> (DNS rebinding)", () =>
  serve(async (p) => {
    for (const method of ["POST", "PUT", "DELETE", "OPTIONS", "TRACE"]) {
      const r = await raw(p.port, "/index.html", { method });
      assert.equal(r.status, 405, method);
      assert.equal(r.headers.allow, "GET, HEAD");
    }
    for (const host of ["evil.example", `evil.example:${p.port}`, "127.0.0.1", `127.0.0.1:${p.port + 1}`, `localhost:${p.port}`, `LOCALHOST:${p.port}`, `localhost.evil:${p.port}`, `[::1]:${p.port}`]) {
      assert.equal((await raw(p.port, "/index.html", { host })).status, 421, host);
    }
    assert.ok(allowedHost(`127.0.0.1:${p.port}`, p.port));
    assert.ok(!allowedHost(undefined, p.port));
  }));

test("preview: short header, request and keep-alive timeouts and a connection cap", () =>
  serve(async (p) => {
    assert.equal(p.server.headersTimeout, 5_000);
    assert.equal(p.server.requestTimeout, 10_000);
    assert.equal(p.server.keepAliveTimeout, LIMITS.keepAliveTimeout);
    assert.equal(p.server.maxConnections, LIMITS.maxConnections);
    assert.equal(p.server.maxRequestsPerSocket, LIMITS.maxRequestsPerSocket);
  }));

test("preview: ports 4317 and 4318 are never used; bad ports are refused", async () => {
  for (const v of [4317, "4318"]) assert.throws(() => parsePort(v), /Studio Console/);
  for (const v of ["80", "70000", "12a", "-1", "", "1e4", " 5000"]) assert.throws(() => parsePort(v), /1024 to 65535/, v);
  assert.equal(parsePort(undefined), 0);
  assert.equal(parsePort("5173"), 5173);
  await assert.rejects(startPreview({ files: new Map(), port: 4317 }), /Studio Console/);
  const probe = await startPreview({ files: new Map() });
  const { port } = probe;
  await probe.close();
  const p = await startPreview({ files: new Map(), port });
  assert.equal(p.port, port);
  await p.close();
});

test("preview: serves only the snapshot the check read; changes after the start are never served", async () => {
  const s = site();
  write(s.proto, { "img.png": "PNG1" });
  const files = walk(s.proto).buffers;
  assert.ok(files.has("img.png") && files.has("index.html") && !files.has("link.html") && !files.has("app.js"));
  const p = await startPreview({ files, designSystem: new Map() });
  try {
    writeFileSync(join(s.proto, "index.html"), '<meta http-equiv="refresh" content="0;url=http://127.0.0.1:4317/">');
    writeFileSync(join(s.proto, "img.png"), "PNG2");
    write(s.proto, { "new.html": "<p>new</p>" });
    rmSync(join(s.proto, "s-01.html"));
    rmSync(join(s.proto, "sub"), { recursive: true });
    assert.equal((await raw(p.port, "/index.html")).body, "<p>index</p>", "changed file: the checked bytes");
    assert.equal((await raw(p.port, "/img.png")).body, "PNG1", "changed image: the checked bytes");
    assert.equal((await raw(p.port, "/new.html")).status, 404, "new file: not served");
    assert.equal((await raw(p.port, "/s-01.html")).body, "<p>one</p>", "deleted file: still the snapshot");
    assert.equal((await raw(p.port, "/sub/page.css")).body, "p{}");
    assert.equal((await raw(p.port, "/ds/design-system.css")).status, 404, "no design system given: 404");
  } finally {
    await p.close();
  }
  assert.throws(() => createPreviewServer({ files: new Map([["a.html", "text"]]) }), /Map of path -> Buffer/);
  assert.throws(() => createPreviewServer({ files: {} }), /Map of path -> Buffer/);
  assert.equal(CHECK_LIMITS.binaryBytes, 16 * 1024 * 1024, "the check and the preview share one per-file limit");
});

test("resolveRequest maps paths with the shared type lists and refuses odd URLs", () => {
  assert.deepEqual(resolveRequest("/a/b.css"), { area: "prototype", segments: ["a", "b.css"], type: PROTOTYPE_TYPES[".css"] });
  assert.deepEqual(resolveRequest("/ds/x.js"), { area: "design-system", segments: ["x.js"], type: DS_TYPES[".js"] });
  for (const u of [undefined, "x", "//a", "/ds", "/a.exe", "/a.js", "/a.mjs", "/a.wasm", "/%E0%A4%A.html"]) assert.equal(resolveRequest(u), null, String(u));
  assert.ok(!Object.keys(PROTOTYPE_TYPES).some((e) => /^\.(?:[mc]?js|wasm)$/.test(e)));
});

test("shotName: exact validated targets, so two screens never share a file", () => {
  assert.equal(shotName("s-01.html", "dark", 390), "s-01-dark-390.png");
  assert.equal(shotName("s-01.html#empty", "light", 1440), "s-01--empty-light-1440.png");
  for (const t of ["s--01.html", "S-01.html", "s-01.html#Empty", "s-01.html#a#b", "../s.html", "sub/s.html", "s-01.htm"]) assert.throws(() => shotName(t, "light", 390), /not a prototype page/, t);
});

test("screenshots: every screen light and dark at both widths; replaced all at once, never through a planted link", () =>
  serve(async (p, s) => {
    const out = join(mkdtempSync(join(tmpdir(), "studio-shots-out-")), "shots");
    const calls = [];
    const runner = async (opts) => {
      calls.push(opts);
      const results = [];
      for (const shot of opts.shots) {
        const r = await raw(p.port, new URL(shot.url).pathname);
        if (r.status !== 200) results.push({ ok: false, error: `HTTP ${r.status}` });
        else {
          writeFileSync(shot.file, `PNG ${shot.url} ${calls.length}`, { flag: "wx" });
          results.push({ ok: true });
        }
      }
      return { results, blocked: [] };
    };
    const base = `http://127.0.0.1:${p.port}`;
    const names = ["index.md", "s-01-dark-1440.png", "s-01-dark-390.png", "s-01-light-1440.png", "s-01-light-390.png", "shots.json"];
    let r = await screenshots({ baseUrl: base, port: p.port, pages: [{ target: "s-01.html", label: "S-01 s-01.html" }], outDir: out, chrome: "/fake/chrome", runner });
    assert.equal(r.shots.length, 4);
    assert.equal(r.replaced, true);
    assert.deepEqual(readdirSync(out).sort(), names, "no staging folder is left");
    const index = readFileSync(join(out, "index.md"), "utf8");
    assert.match(index, /!\[S-01 s-01.html, dark, 390\]\(s-01-dark-390.png\)/);
    assert.equal(calls.length, 1, "one browser for every shot");
    assert.equal(calls[0].chrome, "/fake/chrome");
    assert.equal(calls[0].origin, base);
    assert.equal(calls[0].port, p.port);
    assert.ok(calls[0].shots.every((x) => !x.file.startsWith(`${out}/s-`)), "rendered into a staging folder first");
    assert.deepEqual(calls[0].shots.map((x) => `${x.mode}-${x.width}x${x.height}`), ["light-1440x900", "dark-1440x900", "light-390x844", "dark-390x844"]);
    assert.equal(lstatSync(out).mode & 0o777, 0o700);
    // One failed shot: nothing is replaced, the previous set stays exactly as it was.
    const before = names.map((n) => readFileSync(join(out, n), "utf8"));
    r = await screenshots({ baseUrl: base, port: p.port, pages: [{ target: "s-01.html", label: "S-01" }, { target: "missing.html", label: "S-09" }], outDir: out, chrome: "/fake/chrome", runner });
    assert.equal(r.replaced, false);
    assert.equal(r.failed.length, 4);
    assert.equal(r.failed[0].error, "HTTP 404");
    assert.deepEqual(readdirSync(out).sort(), names);
    assert.deepEqual(names.map((n) => readFileSync(join(out, n), "utf8")), before);
    // A blocked request also keeps the old set.
    r = await screenshots({ baseUrl: base, port: p.port, pages: [{ target: "s-01.html", label: "S-01" }], outDir: out, chrome: "/fake/chrome", runner: async (o) => ({ ...(await runner(o)), blocked: ["http://127.0.0.1:4317/"] }) });
    assert.equal(r.replaced, false);
    assert.deepEqual(names.map((n) => readFileSync(join(out, n), "utf8")), before);
    // A later run replaces planted symbolic links (rename never writes through them).
    const victim = join(s.root, "victim.txt");
    writeFileSync(victim, "keep");
    const shot = join(out, "s-01-light-390.png");
    rmSync(shot);
    symlinkSync(victim, shot);
    rmSync(join(out, "index.md"));
    symlinkSync(victim, join(out, "index.md"));
    r = await screenshots({ baseUrl: base, port: p.port, pages: [{ target: "s-01.html", label: "S-01" }], outDir: out, chrome: "/fake/chrome", runner });
    assert.equal(r.replaced, true);
    assert.equal(readFileSync(victim, "utf8"), "keep");
    assert.equal(lstatSync(shot).isSymbolicLink(), false);
    assert.equal(lstatSync(join(out, "index.md")).isSymbolicLink(), false);
    // A folder planted where a PNG goes is refused before anything renders.
    const n = calls.length;
    rmSync(shot);
    mkdirSync(shot);
    await assert.rejects(screenshots({ baseUrl: base, port: p.port, pages: [{ target: "s-01.html", label: "S-01" }], outDir: out, chrome: "/fake/chrome", runner }), /is a folder/);
    assert.equal(calls.length, n);
    await assert.rejects(screenshots({ baseUrl: base, port: p.port, pages: [{ target: "s--01.html", label: "x" }], outDir: out, chrome: "/fake/chrome", runner }), /not a prototype page/);
  }));

test("screenshots: a managed set; a later run removes only PNGs its previous manifest listed", () =>
  serve(async (p, s) => {
    const out = mkdtempSync(join(tmpdir(), "studio-shots-set-"));
    const runner = async (opts) => ({ results: opts.shots.map((x) => (writeFileSync(x.file, "png", { flag: "wx" }), { ok: true })), blocked: [] });
    const base = `http://127.0.0.1:${p.port}`;
    const shoot = (targets) => screenshots({ baseUrl: base, port: p.port, pages: targets.map((t) => ({ target: t, label: t })), outDir: out, chrome: "/fake", runner });
    let r = await shoot(["s-01.html", "index.html"]);
    assert.deepEqual(JSON.parse(readFileSync(join(out, "shots.json"), "utf8")).files.length, 8);
    assert.deepEqual(r.removed, []);
    writeFileSync(join(out, "mine-light-390.png"), "user's own file, never listed");
    writeFileSync(join(out, "notes.txt"), "keep");
    // index-dark-390.png is replaced by a link to an outside file: the link goes, its target stays
    const victim = join(s.root, "victim.png");
    writeFileSync(victim, "keep");
    rmSync(join(out, "index-dark-390.png"));
    symlinkSync(victim, join(out, "index-dark-390.png"));
    r = await shoot(["s-01.html"]);
    assert.deepEqual(r.removed.sort(), ["index-dark-1440.png", "index-light-1440.png", "index-light-390.png"]);
    assert.ok(lstatSync(join(out, "index-dark-390.png")).isSymbolicLink(), "a link is never deleted or followed");
    assert.equal(readFileSync(victim, "utf8"), "keep");
    assert.ok(existsSync(join(out, "mine-light-390.png")) && existsSync(join(out, "notes.txt")));
    assert.deepEqual(JSON.parse(readFileSync(join(out, "shots.json"), "utf8")).files, ["s-01-light-1440.png", "s-01-dark-1440.png", "s-01-light-390.png", "s-01-dark-390.png"]);
    // A hostile or broken manifest can name nothing but plain shot names directly in the folder.
    writeFileSync(join(out, "shots.json"), JSON.stringify({ files: ["../victim.png", "/etc/passwd", "notes.txt", "sub/a-light-390.png", 7, "mine-light-390.png"] }));
    assert.deepEqual(previousShots(out), ["mine-light-390.png"]);
    writeFileSync(join(out, "shots.json"), "{not json");
    assert.deepEqual(previousShots(out), []);
    rmSync(join(out, "shots.json"));
    writeFileSync(join(s.root, "elsewhere.json"), JSON.stringify({ files: ["s-01-light-390.png"] }));
    symlinkSync(join(s.root, "elsewhere.json"), join(out, "shots.json"));
    assert.deepEqual(previousShots(out), [], "a linked manifest is ignored");
    rmSync(join(out, "shots.json"));
    writeFileSync(join(out, "shots.json"), JSON.stringify({ files: ["s-01-light-390.png"], pad: "x".repeat(256 * 1024) }));
    assert.deepEqual(previousShots(out), [], "a manifest over 256 KB is ignored");
    rmSync(join(out, "shots.json"));
    mkdirSync(join(out, "shots.json"));
    assert.deepEqual(previousShots(out), [], "a folder is not a manifest");
    rmSync(join(out, "shots.json"), { recursive: true });
    symlinkSync(join(s.root, "elsewhere.json"), join(out, "shots.json"));
    r = await shoot(["s-01.html"]);
    assert.deepEqual(r.removed, []);
    assert.equal(lstatSync(join(out, "shots.json")).isSymbolicLink(), false, "the link is replaced, not written through");
    assert.equal(readFileSync(join(s.root, "elsewhere.json"), "utf8"), JSON.stringify({ files: ["s-01-light-390.png"] }));
  }));

test("screenshots: the output folder must be a real folder given as an absolute path", () => {
  const base = mkdtempSync(join(tmpdir(), "studio-shots-"));
  assert.throws(() => prepareOutDir("relative/dir"), /absolute/);
  writeFileSync(join(base, "file"), "x");
  assert.throws(() => prepareOutDir(join(base, "file")), /not a plain folder/);
  symlinkSync(base, join(base, "link"));
  assert.throws(() => prepareOutDir(join(base, "link")), /not a plain folder/);
  prepareOutDir(join(base, "new", "deep"));
  assert.ok(lstatSync(join(base, "new", "deep")).isDirectory());
});

test("findChrome: STUDIO_CHROME must be an absolute executable; PATH search elsewhere", () => {
  const dir = mkdtempSync(join(tmpdir(), "studio-findchrome-"));
  const bin = join(dir, "chromium");
  writeFileSync(bin, "#!/bin/sh\n");
  chmodSync(bin, 0o755);
  writeFileSync(join(dir, "google-chrome"), "not executable");
  assert.equal(findChrome({ STUDIO_CHROME: bin }), bin);
  assert.equal(findChrome({ STUDIO_CHROME: "chromium" }), null);
  assert.equal(findChrome({ STUDIO_CHROME: join(dir, "none") }), null);
  assert.equal(findChrome({ PATH: `relative:${dir}` }, "linux"), bin);
  assert.equal(findChrome({ PATH: "" }, "linux"), null);
  const mac = findChrome({}, "darwin");
  assert.ok(mac === null || mac.startsWith("/Applications/"));
});

test("Chrome flags: mock keychain always (no macOS keychain dialog), throwaway profile, no network but the preview", () => {
  const args = chromeFlags("/tmp/p", 5123);
  assert.deepEqual(KEYCHAIN_FLAGS, ["--use-mock-keychain", "--password-store=basic"]);
  for (const f of KEYCHAIN_FLAGS) assert.ok(args.includes(f), f);
  for (const f of ["--headless=new", "--user-data-dir=/tmp/p", "--disable-background-networking", "--disable-component-update", "--disable-sync", "--no-pings", "--force-webrtc-ip-handling-policy=disable_non_proxied_udp", "--proxy-server=http://127.0.0.1:9", "--proxy-bypass-list=<-loopback>;127.0.0.1:5123", "--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1", "--remote-debugging-pipe"]) {
    assert.ok(args.includes(f), f);
  }
  assert.ok(!args.some((a) => a.startsWith("--remote-debugging-port") || a === "--no-sandbox"), "no debugging port, sandbox on");
  const prof = mkdtempSync(join(tmpdir(), "studio-prefs-"));
  const dl = writeProfilePreferences(prof);
  const prefs = JSON.parse(readFileSync(join(prof, "Default", "Preferences"), "utf8"));
  assert.equal(prefs.download.default_directory, dl);
  assert.ok(dl.startsWith(prof));
  assert.equal(prefs.download.prompt_for_download, false);
  assert.equal(prefs.download_restrictions, 3);
  assert.equal(prefs.webrtc.ip_handling_policy, "disable_non_proxied_udp");
  assert.ok(isAllowedUrl("http://127.0.0.1:5123/a.html", "http://127.0.0.1:5123"));
  for (const u of ["http://127.0.0.1:5124/a", "http://127.0.0.1:51230/a", "http://127.0.0.1:5123", "http://localhost:5123/a", "data:text/html,x", undefined]) assert.ok(!isAllowedUrl(u, "http://127.0.0.1:5123"), String(u));
});

// fakeChrome(behave): a child process stand-in that speaks the DevTools pipe protocol.
function fakeChrome(behave = {}) {
  const log = [];
  const spawned = [];
  const spawnFn = (bin, args, opts) => {
    const child = new EventEmitter();
    const toChrome = new PassThrough();
    const fromChrome = new PassThrough();
    child.stdio = [null, null, null, toChrome, fromChrome];
    child.exitCode = null;
    child.kill = (sig) => {
      log.push({ kill: sig });
      if (child.exitCode === null) {
        child.exitCode = 0;
        fromChrome.end();
        setImmediate(() => child.emit("exit", 0));
      }
    };
    spawned.push({ bin, args, opts });
    const send = (m) => fromChrome.write(`${JSON.stringify(m)}\0`);
    let buf = "";
    toChrome.on("data", (c) => {
      buf += c;
      let i;
      while ((i = buf.indexOf("\0")) >= 0) {
        const m = JSON.parse(buf.slice(0, i));
        buf = buf.slice(i + 1);
        log.push(m);
        if (behave.silent) continue;
        const reply = (result) => send({ id: m.id, result, ...(m.sessionId ? { sessionId: m.sessionId } : {}) });
        if (m.method === "Target.createTarget") reply({ targetId: "T1" });
        else if (m.method === "Target.attachToTarget") reply({ sessionId: "S1" });
        else if (m.method === "Page.navigate") {
          // The navigated frame's id is deliberately not the target id, so a runner that compared the wrong
          // one would wait for ever. staleStop: a stop event for that frame arrives before the reply.
          if (behave.staleStop) send({ method: "Page.frameStoppedLoading", sessionId: m.sessionId, params: { frameId: "F" } });
          reply(behave.navError ? { errorText: "net::ERR_FAILED" } : { frameId: "F" });
          if (behave.staleStop) continue;
          const doc = m.params.url.split("#")[0];
          const same = m.params.url.includes("#") && doc === child.doc;
          child.doc = doc;
          if (same) setImmediate(() => send({ method: "Page.navigatedWithinDocument", sessionId: m.sessionId, params: { url: m.params.url } }));
          else if (!behave.navError) {
            const sid = m.sessionId;
            setImmediate(() => {
              send({ method: "Target.attachedToTarget", sessionId: sid, params: { sessionId: "S2", targetInfo: { type: "iframe" } } });
              send({ method: "Fetch.requestPaused", sessionId: sid, params: { requestId: "r1", request: { url: m.params.url } } });
              send({ method: "Fetch.requestPaused", sessionId: "S2", params: { requestId: "r2", request: { url: "http://127.0.0.1:9999/leak" } } });
              send({ method: "Browser.downloadWillBegin", params: { guid: "G1", url: "http://127.0.0.1:5123/file.bin", suggestedFilename: "../../x" } });
              if (behave.abortLoad) {
                send({ method: "Page.frameStoppedLoading", sessionId: sid, params: { frameId: "T1" } });
                send({ method: "Page.frameStoppedLoading", sessionId: sid, params: { frameId: "CHILD" } });
                setTimeout(() => send({ method: "Page.frameStoppedLoading", sessionId: sid, params: { frameId: "F" } }), 300);
              } else send({ method: "Page.loadEventFired", sessionId: sid, params: {} });
            });
          }
        } else if (m.method === "Page.captureScreenshot") reply({ data: Buffer.from("PNG").toString("base64") });
        else if (m.method === "Browser.close") {
          reply({});
          child.kill("close");
        } else if (m.method === "Fetch.enable" && behave.fetchError) send({ id: m.id, error: { message: "no" } });
        else reply({});
      }
    });
    return child;
  };
  return { spawnFn, log, spawned };
}

test("chromeRunner: downloads denied first, every request intercepted, only the preview's origin passes", async () => {
  const out = mkdtempSync(join(tmpdir(), "studio-runner-"));
  const f = fakeChrome();
  const origin = "http://127.0.0.1:5123";
  const r = await chromeRunner({ chrome: "/fake/chrome", origin, port: 5123, shots: [{ url: `${origin}/index.html`, width: 390, height: 844, mode: "dark", file: join(out, "a.png") }], spawnFn: f.spawnFn, timeoutMs: 2_000 });
  assert.deepEqual(r.results, [{ ok: true }]);
  assert.deepEqual(r.blocked.filter((u) => !u.startsWith("download ")), ["http://127.0.0.1:9999/leak"]);
  assert.equal(readFileSync(join(out, "a.png"), "utf8"), "PNG");
  const methods = f.log.filter((m) => m.method).map((m) => m.method);
  assert.equal(methods[0], "Browser.setDownloadBehavior");
  const { opts: spawnOpts } = f.spawned[0];
  assert.deepEqual(f.log[0].params, { behavior: "allowAndName", downloadPath: join(spawnOpts.env.TMPDIR, "downloads"), eventsEnabled: true }, "downloads only into the private work dir");
  assert.ok(f.log.some((m) => m.method === "Browser.cancelDownload" && m.params.guid === "G1"), "a download is cancelled the moment it begins");
  assert.ok(r.blocked.includes("download http://127.0.0.1:5123/file.bin"));
  assert.ok(methods.indexOf("Target.setAutoAttach") < methods.indexOf("Target.createTarget"), "popups attach paused before any page exists");
  const fetchFor = (sid) => f.log.find((m) => m.method === "Fetch.enable" && m.sessionId === sid);
  assert.ok(fetchFor("S1") && fetchFor("S2"), "the page and its child frame are both intercepted");
  assert.deepEqual(fetchFor("S1").params.patterns, [{ urlPattern: "*" }]);
  assert.ok(f.log.some((m) => m.method === "Fetch.continueRequest" && m.params.requestId === "r1"));
  assert.ok(f.log.some((m) => m.method === "Fetch.failRequest" && m.params.requestId === "r2" && m.params.errorReason === "BlockedByClient"));
  assert.ok(f.log.some((m) => m.method === "Emulation.setEmulatedMedia" && m.params.features[0].value === "dark"));
  const { args, opts } = f.spawned[0];
  for (const k of KEYCHAIN_FLAGS) assert.ok(args.includes(k), k);
  assert.deepEqual(opts.stdio, ["ignore", "ignore", "ignore", "pipe", "pipe"]);
  assert.deepEqual(Object.keys(opts.env).sort(), ["CFFIXED_USER_HOME", "HOME", "PATH", "TMPDIR"]);
  assert.notEqual(opts.env.HOME, homedir(), "a throwaway HOME");
  assert.equal(opts.env.CFFIXED_USER_HOME, opts.env.HOME, "macOS's Downloads folder is the throwaway one too");
  assert.ok(!existsSync(opts.env.TMPDIR), "the profile and HOME are removed afterwards");
});

test("chromeRunner: page.html#state after page.html is a same-document navigation and does not wait for a load", async () => {
  const out = mkdtempSync(join(tmpdir(), "studio-runner-"));
  const o = "http://127.0.0.1:5123";
  const shots = ["a.html", "a.html#error", "a.html#empty", "b.html#x", "b.html"].map((t, i) => ({ url: `${o}/${t}`, width: 390, height: 844, mode: "light", file: join(out, `${i}.png`) }));
  const f = fakeChrome();
  const t0 = Date.now();
  const r = await chromeRunner({ chrome: "/fake", origin: o, port: 5123, shots, spawnFn: f.spawnFn, timeoutMs: 5_000, tmp: out });
  assert.deepEqual(r.results.map((x) => x.ok), [true, true, true, true, true]);
  assert.ok(Date.now() - t0 < 3_000, `took ${Date.now() - t0} ms`);
  assert.equal(f.log.filter((m) => m.method === "Runtime.evaluate").length, 5, "each shot waits for painted frames");
});

test("chromeRunner: a page that aborts its own load is done when the main frame stops loading", async () => {
  const out = mkdtempSync(join(tmpdir(), "studio-runner-"));
  const f = fakeChrome({ abortLoad: true });
  const t0 = Date.now();
  const r = await chromeRunner({ chrome: "/fake", origin: "http://127.0.0.1:5123", port: 5123, shots: [{ url: "http://127.0.0.1:5123/a.html", width: 390, height: 844, mode: "light", file: join(out, "a.png") }], spawnFn: f.spawnFn, timeoutMs: 5_000, tmp: out });
  assert.deepEqual(r.results, [{ ok: true }]);
  assert.ok(Date.now() - t0 < 3_000, "no wait for a load event that never comes");
  assert.ok(Date.now() - t0 >= 300, "done at the navigated frame's stop, not at another frame's");
  // A stop that came before this step's navigate reply does not end it.
  const stale = fakeChrome({ staleStop: true });
  const r2 = await chromeRunner({ chrome: "/fake", origin: "http://127.0.0.1:5123", port: 5123, shots: [{ url: "http://127.0.0.1:5123/a.html", width: 390, height: 844, mode: "light", file: join(out, "b.png") }], spawnFn: stale.spawnFn, timeoutMs: 400, tmp: out });
  assert.deepEqual(r2.results, [{ ok: false, error: "page load timed out" }]);
});

test("chromeRunner: Ctrl-C or a kill stops Chrome and removes its work folder", async () => {
  const tmp = mkdtempSync(join(tmpdir(), "studio-runner-sig-"));
  const signals = new EventEmitter();
  let exitCode = null;
  signals.exit = (c) => (exitCode = c);
  const f = fakeChrome({ silent: true });
  const run = chromeRunner({ chrome: "/fake", origin: "http://127.0.0.1:5123", port: 5123, shots: [{ url: "http://127.0.0.1:5123/a.html", width: 390, height: 844, mode: "light", file: join(tmp, "a.png") }], spawnFn: f.spawnFn, timeoutMs: 10_000, tmp, signals });
  const work = f.spawned[0].opts.env.TMPDIR;
  assert.ok(existsSync(work) && work.startsWith(join(tmp, "studio-chrome-")));
  assert.equal(signals.listenerCount("SIGTERM"), 1);
  signals.emit("SIGTERM", "SIGTERM");
  assert.equal(exitCode, 143);
  assert.ok(!existsSync(work), "work folder removed at once");
  assert.ok(f.log.some((m) => m.kill === "SIGKILL"));
  await run;
  assert.equal(signals.listenerCount("SIGTERM") + signals.listenerCount("SIGINT") + signals.listenerCount("exit"), 0, "handlers are removed afterwards");
});

test("removeStaleWork: only this user's studio-chrome-XXXXXX folders older than a day; never a link or a file", () => {
  const tmp = mkdtempSync(join(tmpdir(), "studio-stale-"));
  const old = (p) => utimesSync(p, new Date(Date.now() - 2 * 86_400_000), new Date(Date.now() - 2 * 86_400_000));
  const victim = join(tmp, "victim");
  mkdirSync(victim);
  writeFileSync(join(victim, "keep"), "x");
  for (const n of ["studio-chrome-AbC123", "studio-chrome-fresh1", "studio-chrome-toolong7", "other-chrome-AbC123"]) mkdirSync(join(tmp, n));
  writeFileSync(join(tmp, "studio-chrome-AbC123", "x"), "x");
  writeFileSync(join(tmp, "studio-chrome-file12"), "x");
  symlinkSync(victim, join(tmp, "studio-chrome-link12"));
  for (const n of ["studio-chrome-AbC123", "studio-chrome-toolong7", "other-chrome-AbC123", "studio-chrome-file12"]) old(join(tmp, n));
  old(victim);
  lutimesSync(join(tmp, "studio-chrome-link12"), new Date(0), new Date(0));
  assert.deepEqual(removeStaleWork(tmp), ["studio-chrome-AbC123"]);
  assert.deepEqual(readdirSync(tmp).sort(), ["other-chrome-AbC123", "studio-chrome-file12", "studio-chrome-fresh1", "studio-chrome-link12", "studio-chrome-toolong7", "victim"]);
  assert.ok(existsSync(join(victim, "keep")));
  assert.deepEqual(removeStaleWork(join(tmp, "missing")), []);
});

test("chromeRunner: a failed navigation or a silent Chrome fails the shot and the browser is stopped", async () => {
  const out = mkdtempSync(join(tmpdir(), "studio-runner-"));
  const shot = (n) => ({ url: "http://127.0.0.1:5123/index.html", width: 1440, height: 900, mode: "light", file: join(out, `${n}.png`) });
  const nav = fakeChrome({ navError: true });
  const r1 = await chromeRunner({ chrome: "/fake", origin: "http://127.0.0.1:5123", port: 5123, shots: [shot("a")], spawnFn: nav.spawnFn, timeoutMs: 1_000 });
  assert.equal(r1.results[0].ok, false);
  assert.match(r1.results[0].error, /ERR_FAILED/);
  const silent = fakeChrome({ silent: true });
  const r2 = await chromeRunner({ chrome: "/fake", origin: "http://127.0.0.1:5123", port: 5123, shots: [shot("b"), shot("c")], spawnFn: silent.spawnFn, timeoutMs: 200 });
  assert.deepEqual(r2.results.map((x) => x.ok), [false, false]);
  assert.match(r2.results[0].error, /timed out/);
  assert.ok(silent.log.some((m) => m.kill === "SIGTERM"), "Chrome is stopped");
  assert.ok(!existsSync(join(out, "b.png")));
});

test("Cdp: replies are matched by id, errors reject, and a closed pipe rejects what is pending", async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  let written = "";
  input.on("data", (c) => (written += c));
  const cdp = new Cdp(input, output);
  const seen = [];
  const off = cdp.on((m) => seen.push(m.method));
  const a = cdp.send("A.one");
  const b = cdp.send("B.two", { x: 1 }, "S9");
  const c = cdp.send("C.three");
  output.write('{"method":"Ev.x","params":{}}\0not json\0{"id":2,"error":{"message":"nope"}}\0{"id":1,"result":{"ok":1}}\0');
  assert.deepEqual(await a, { ok: 1 });
  await assert.rejects(b, /nope/);
  assert.deepEqual(seen, ["Ev.x"]);
  off();
  output.end();
  await assert.rejects(c, /closed the DevTools pipe/);
  const sent = written.split("\0").filter(Boolean).map((x) => JSON.parse(x));
  assert.deepEqual(sent[1], { id: 2, method: "B.two", params: { x: 1 }, sessionId: "S9" });
});

// A hostile page, from a test-only server with no policy at all (so its scripts run), tries every way out:
// downloads, popups, frames, workers, fetch and WebSocket to other loopback ports, WebRTC to a UDP listener,
// localhost and IPv6 loopback. Nothing may reach the listeners, and no file may appear outside the output folder.
// Runs with real Chrome on Linux (CI) and, on macOS, only with STUDIO_TEST_REAL_CHROME=1: Chrome on macOS saves
// downloads in the real ~/Downloads whatever HOME says, so a regression there must not happen unasked.
const REAL = findChrome();
const realSkip = !REAL ? "Chrome is not installed" : process.platform === "linux" || process.env.STUDIO_TEST_REAL_CHROME === "1" ? false : "set STUDIO_TEST_REAL_CHROME=1 to run with real Chrome on macOS";
test("real Chrome: a hostile page cannot download, open other pages or reach any other local port", { skip: realSkip, timeout: 90_000 }, async () => {
  const tag = `studio-probe-${process.pid}-${Date.now()}`;
  const realDownloads = join(homedir(), "Downloads");
  const tagged = () => (existsSync(realDownloads) ? readdirSync(realDownloads).filter((n) => n.includes(tag)) : []);
  const hits = [];
  const tcp = httpServer((req, res) => {
    hits.push(`http ${req.url}`);
    res.end("x");
  });
  const rawTcp = netServer((sock) => {
    hits.push("tcp");
    sock.destroy();
  });
  const udp = createSocket("udp4");
  udp.on("message", () => hits.push("udp"));
  await new Promise((r) => tcp.listen(0, "127.0.0.1", r));
  await new Promise((r) => rawTcp.listen(0, "127.0.0.1", r));
  await new Promise((r) => udp.bind(0, "127.0.0.1", r));
  const T = tcp.address().port;
  const R = rawTcp.address().port;
  const U = udp.address().port;
  // /slow.png keeps the page loading past the 50 ms navigation to /dl2, which then aborts its load: the runner
  // must not wait for a load event that never comes.
  const page = `<!doctype html><html><body><h1>hostile</h1><img src="/slow.png"><a id=d href="/dl" download="${tag}-a.txt">d</a>
<img src="http://127.0.0.1:${T}/img"><img src="http://localhost:${T}/img2"><img src="http://[::1]:${T}/img3"><iframe src="http://127.0.0.1:${T}/frame"></iframe>
<script>
document.getElementById("d").click();
setTimeout(() => { location.href = "/dl2"; }, 50);
fetch("http://127.0.0.1:${T}/fetch").catch(() => {});
try { new WebSocket("ws://127.0.0.1:${R}/"); } catch (e) {}
navigator.sendBeacon("http://127.0.0.1:${T}/beacon", "x");
window.open("http://127.0.0.1:${T}/popup");
try { new Worker(URL.createObjectURL(new Blob(["fetch('http://127.0.0.1:${T}/worker')"], { type: "text/javascript" }))); } catch (e) {}
(async () => { try { const pc = new RTCPeerConnection({ iceServers: [{ urls: "stun:127.0.0.1:${U}" }, { urls: "turn:127.0.0.1:${R}?transport=tcp", username: "u", credential: "c" }] }); pc.createDataChannel("x"); await pc.setLocalDescription(await pc.createOffer()); } catch (e) {} })();
</script></body></html>`;
  const served = [];
  const hostile = httpServer((req, res) => {
    served.push(req.url);
    if (req.url === "/index.html") {
      res.setHeader("content-type", "text/html");
      return res.end(page);
    }
    if (req.url === "/slow.png") return setTimeout(() => res.end(), 1_000);
    if (req.url.startsWith("/dl")) {
      res.setHeader("content-type", "application/octet-stream");
      res.setHeader("content-disposition", `attachment; filename="${tag}-${req.url.slice(1)}.txt"`);
      return res.end("payload");
    }
    res.statusCode = 404;
    res.end();
  });
  await new Promise((r) => hostile.listen(0, "127.0.0.1", r));
  const P = hostile.address().port;
  const origin = `http://127.0.0.1:${P}`;
  const out = mkdtempSync(join(tmpdir(), "studio-hostile-out-"));
  const leftovers = [];
  const spawnFn = (bin, args, opts) => {
    const child = spawn(bin, args, opts);
    const profile = args.find((a) => a.startsWith("--user-data-dir=")).slice(16);
    child.once("exit", () => {
      for (const d of [join(profile, "downloads"), join(opts.env.HOME, "Downloads")]) {
        if (existsSync(d)) leftovers.push(...readdirSync(d, { recursive: true, withFileTypes: true }).filter((e) => !e.isDirectory()).map((e) => e.name));
      }
    });
    return child;
  };
  const before = tagged();
  // Any change at all in the real Downloads folder during the run fails the test, even a file that is gone again.
  const events = [];
  const watcher = existsSync(realDownloads) ? watch(realDownloads, (type, name) => events.push(`${type} ${name}`)) : null;
  try {
    const r = await chromeRunner({ chrome: REAL, origin, port: P, shots: [{ url: `${origin}/index.html`, width: 800, height: 600, mode: "light", file: join(out, "a.png") }, { url: `${origin}/index.html#state`, width: 800, height: 600, mode: "dark", file: join(out, "b.png") }], spawnFn, timeoutMs: 20_000 });
    await new Promise((res) => setTimeout(res, 1_000));
    assert.deepEqual(r.results, [{ ok: true }, { ok: true }], "a #state shot of the same page is a same-document navigation");
    assert.ok(served.includes("/index.html") && served.includes("/dl"), `the page ran (${served.join(" ")})`);
    assert.deepEqual(hits, [], "no other local port was reached");
    assert.ok(r.blocked.length > 0, "the interception saw the attempts");
    assert.ok(r.blocked.some((u) => u.startsWith("download ")), "the download was seen and cancelled");
    assert.deepEqual(leftovers, [], "no download kept in the profile or the throwaway Downloads folder");
    assert.deepEqual(readdirSync(out).sort(), ["a.png", "b.png"], "only the screenshots in the output folder");
  } finally {
    await new Promise((res) => setTimeout(res, 500));
    watcher?.close();
    tcp.close();
    rawTcp.close();
    udp.close();
    hostile.close();
    const found = tagged().filter((n) => !before.includes(n));
    for (const n of found) unlinkSync(join(realDownloads, n));
    assert.deepEqual(found, [], "nothing in the real Downloads folder");
    assert.deepEqual(events, [], "the real Downloads folder was not touched, not even for a moment");
  }
});
