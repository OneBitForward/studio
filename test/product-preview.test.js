import { test } from "node:test";
import assert from "node:assert/strict";
import { request } from "node:http";
import { chmodSync, lstatSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { allowedHost, chromeArgs, CSP, createPreviewServer, findChrome, parsePort, prepareOutDir, resolveRequest, screenshots, startPreview, RESERVED_PORTS } from "../lib/product-preview.js";
import { write } from "./product-fixtures.js";

function site() {
  const root = mkdtempSync(join(tmpdir(), "studio-preview-"));
  const proto = join(root, "prototype");
  const ds = join(root, "dist");
  write(proto, { "index.html": "<p>index</p>", "s-01.html": "<p>one</p>", "sub/page.css": "p{}", ".hidden.html": "no", "notes.exe": "x" });
  write(ds, { "design-system.css": "/* ds */", "fonts/inter-latin.woff2": "font" });
  const outside = join(root, "outside");
  write(outside, { "secret.html": "SECRET", "inner/x.css": "SECRET" });
  symlinkSync(join(outside, "secret.html"), join(proto, "link.html"));
  symlinkSync(join(outside, "inner"), join(proto, "linked"));
  symlinkSync(join(outside, "secret.html"), join(ds, "leak.css"));
  return { root, proto, ds, outside };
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
  const p = await startPreview({ prototypeDir: s.proto, designSystemDir: s.ds });
  try {
    await fn(p, s);
  } finally {
    await p.close();
  }
}

test("preview: serves the prototype at / and the design system at /ds/, with the strict headers", () =>
  serve(async (p) => {
    assert.ok(!RESERVED_PORTS.has(p.port));
    assert.equal(p.url, `http://127.0.0.1:${p.port}/index.html`);
    const ok = await raw(p.port, "/s-01.html");
    assert.equal(ok.status, 200);
    assert.equal(ok.body, "<p>one</p>");
    assert.equal(ok.headers["content-type"], "text/html; charset=utf-8");
    assert.equal(ok.headers["content-security-policy"], CSP);
    assert.match(CSP, /^default-src 'self'; connect-src 'none'/);
    assert.equal(ok.headers["x-content-type-options"], "nosniff");
    assert.equal(ok.headers["x-frame-options"], "DENY");
    assert.equal(ok.headers["cache-control"], "no-store");
    assert.equal((await raw(p.port, "/sub/page.css")).status, 200);
    assert.equal((await raw(p.port, "/ds/design-system.css")).body, "/* ds */");
    assert.equal((await raw(p.port, "/ds/fonts/inter-latin.woff2")).headers["content-type"], "font/woff2");
    assert.equal((await raw(p.port, "/s-01.html?x=1")).status, 200);
    const root = await raw(p.port, "/");
    assert.equal(root.status, 302);
    assert.equal(root.headers.location, "/index.html");
    const head = await raw(p.port, "/s-01.html", { method: "HEAD" });
    assert.equal(head.status, 200);
    assert.equal(head.body, "");
    assert.equal((await raw(p.port, "/nope.html")).headers["content-security-policy"], CSP, "errors carry the policy too");
  }));

test("preview: traversal, encoded paths, dotfiles, unknown types and symbolic links are refused", () =>
  serve(async (p) => {
    for (const path of [
      "/../outside/secret.html", "/%2e%2e/outside/secret.html", "/sub/..%2f..%2foutside/secret.html", "/%2E%2E%2Foutside%2Fsecret.html",
      "/sub%5c..%5cindex.html", "/index.html%00.css", "/.hidden.html", "/notes.exe", "/sub", "/sub/", "/link.html", "/linked/x.css",
      "/ds/", "/ds/%2e%2e/prototype/index.html", "/ds/leak.css", "//example.com/index.html", "/design-system/design-system.css",
      "/%ff.html", "/a//b.html", `/${"a".repeat(300)}.html`,
    ]) {
      const r = await raw(p.port, path);
      assert.ok([400, 404].includes(r.status), `${path} -> ${r.status}`);
      assert.ok(!r.body.includes("SECRET"), path);
    }
    // Plain dot segments are resolved the way a browser resolves them, and stay inside the served folders.
    assert.equal((await raw(p.port, "/ds/../index.html")).body, "<p>index</p>");
    assert.equal((await raw(p.port, "/sub/../../../s-01.html")).body, "<p>one</p>");
  }));

test("preview: only GET and HEAD, and only for this server's own Host (DNS rebinding)", () =>
  serve(async (p) => {
    for (const method of ["POST", "PUT", "DELETE", "OPTIONS", "TRACE"]) {
      const r = await raw(p.port, "/index.html", { method });
      assert.equal(r.status, 405, method);
      assert.equal(r.headers.allow, "GET, HEAD");
    }
    for (const host of ["evil.example", `evil.example:${p.port}`, "127.0.0.1", `127.0.0.1:${p.port + 1}`, `localhost.evil:${p.port}`, `[::1]:${p.port}`]) {
      assert.equal((await raw(p.port, "/index.html", { host })).status, 421, host);
    }
    assert.equal((await raw(p.port, "/index.html", { host: `LOCALHOST:${p.port}` })).status, 200);
    assert.ok(allowedHost(`localhost:${p.port}`, p.port));
    assert.ok(!allowedHost(undefined, p.port));
  }));

test("preview: ports 4317 and 4318 are never used; bad ports are refused", async () => {
  for (const v of [4317, "4318"]) assert.throws(() => parsePort(v), /Studio Console/);
  for (const v of ["80", "70000", "12a", "-1", "", "1e4", " 5000"]) assert.throws(() => parsePort(v), /1024 to 65535/, v);
  assert.equal(parsePort(undefined), 0);
  assert.equal(parsePort("5173"), 5173);
  await assert.rejects(startPreview({ prototypeDir: site().proto, port: 4317 }), /Studio Console/);
  const probe = await startPreview({ prototypeDir: site().proto });
  const { port } = probe;
  await probe.close();
  const p = await startPreview({ prototypeDir: site().proto, port });
  assert.equal(p.port, port);
  await p.close();
});

test("preview: the prototype folder must be real; a missing design system is a 404", async () => {
  const s = site();
  const link = join(s.root, "proto-link");
  symlinkSync(s.proto, link);
  assert.throws(() => createPreviewServer({ prototypeDir: link }), /symbolic link/);
  const p = await startPreview({ prototypeDir: s.proto, designSystemDir: join(s.root, "missing") });
  try {
    assert.equal((await raw(p.port, "/ds/design-system.css")).status, 404);
  } finally {
    await p.close();
  }
});

test("resolveRequest maps paths and refuses odd URLs", () => {
  assert.deepEqual(resolveRequest("/a/b.css"), { area: "prototype", segments: ["a", "b.css"] });
  assert.deepEqual(resolveRequest("/ds/x.css"), { area: "design-system", segments: ["x.css"] });
  for (const u of [undefined, "x", "//a", "/ds", "/a.exe", "/%E0%A4%A.html"]) assert.equal(resolveRequest(u), null, String(u));
});

test("screenshots: Chrome runs offline against the loopback preview, light and dark at both widths", () =>
  serve(async (p, s) => {
    const out = join(mkdtempSync(join(tmpdir(), "studio-shots-out-")), "shots");
    const calls = [];
    const runner = async (bin, args) => {
      calls.push({ bin, args });
      const url = args.at(-1);
      const file = args.find((a) => a.startsWith("--screenshot=")).slice(13);
      const r = await raw(p.port, new URL(url).pathname);
      if (r.status !== 200) return false;
      writeFileSync(file, `PNG ${url}`);
      return true;
    };
    const base = `http://127.0.0.1:${p.port}`;
    const r = await screenshots({ baseUrl: base, pages: [{ target: "s-01.html", label: "S-01 s-01.html" }, { target: "missing.html", label: "S-09" }], outDir: out, chrome: "/fake/chrome", runner });
    assert.equal(r.shots.length, 4);
    assert.equal(r.failed.length, 4);
    assert.deepEqual(readdirSync(out).sort(), ["index.md", "s-01-dark-1440.png", "s-01-dark-390.png", "s-01-light-1440.png", "s-01-light-390.png"]);
    const index = readFileSync(join(out, "index.md"), "utf8");
    assert.match(index, /!\[S-01 s-01.html, dark, 390\]\(s-01-dark-390.png\)/);
    assert.match(index, /Not rendered: light, 1440/);
    for (const c of calls) {
      assert.equal(c.bin, "/fake/chrome");
      assert.ok(c.args.includes("--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1"));
      assert.ok(c.args.includes("--headless=new") && c.args.includes("--disable-background-networking") && c.args.includes("--proxy-server=http://127.0.0.1:9"));
      assert.match(c.args.at(-1), /^http:\/\/127\.0\.0\.1:\d+\/(s-01|missing)\.html$/);
    }
    assert.ok(calls.some((c) => c.args.includes("--force-dark-mode")));
    assert.equal(lstatSync(out).mode & 0o777, 0o700);
    // A second run replaces the files and never writes through a planted symbolic link.
    const victim = join(s.root, "victim.txt");
    writeFileSync(victim, "keep");
    const shot = join(out, "s-01-light-390.png");
    rmSync(shot);
    symlinkSync(victim, shot);
    rmSync(join(out, "index.md"));
    symlinkSync(victim, join(out, "index.md"));
    await screenshots({ baseUrl: base, pages: [{ target: "s-01.html", label: "S-01" }], outDir: out, chrome: "/fake/chrome", runner });
    assert.equal(readFileSync(victim, "utf8"), "keep");
    assert.equal(lstatSync(shot).isSymbolicLink(), false);
    assert.equal(lstatSync(join(out, "index.md")).isSymbolicLink(), false);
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
  const dir = mkdtempSync(join(tmpdir(), "studio-chrome-"));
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
  const args = chromeArgs("http://127.0.0.1:1/a.html", "/tmp/x.png", { width: 390, height: 844 }, "light", "/tmp/p");
  assert.ok(args.includes("--blink-settings=preferredColorScheme=1") && !args.includes("--force-dark-mode"));
  assert.ok(args.includes("--window-size=390,844") && args.includes("--user-data-dir=/tmp/p"));
});
