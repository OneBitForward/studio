import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createStudioCommand, linkedHere, tildeCommand } from "../dashboard/studio-command.js";
import { createServer } from "../dashboard/server.js";

const ROOT = realpathSync(new URL("..", import.meta.url).pathname);
const tmp = () => realpathSync(mkdtempSync(join(tmpdir(), "studio-cmd-")));

// A stand-in for another studio checkout.
function otherCheckout(dir) {
  mkdirSync(join(dir, "other", "bin"), { recursive: true });
  const f = join(dir, "other", "bin", "studio");
  writeFileSync(f, readFileSync(join(ROOT, "bin", "studio")));
  chmodSync(f, 0o755);
  return f;
}

test("linkedHere: only when the first studio on PATH (else in the install folders) is this checkout", () => {
  const dir = tmp();
  const a = join(dir, "a");
  const b = join(dir, "b");
  const std = join(dir, "std");
  for (const d of [a, b, std]) mkdirSync(d);
  const opts = (PATH, standardDirs = []) => ({ env: { PATH }, standardDirs });
  assert.equal(linkedHere(ROOT, opts(`${a}:${b}`)), false, "nothing installed");
  symlinkSync(join(ROOT, "bin", "studio"), join(b, "studio"));
  assert.equal(linkedHere(ROOT, opts(`${a}:${b}`)), true);
  // Another checkout earlier on PATH wins, so the short form would run that one.
  symlinkSync(otherCheckout(dir), join(a, "studio"));
  assert.equal(linkedHere(ROOT, opts(`${a}:${b}`)), false);
  // A dangling link and a non-executable file are skipped, as a shell does.
  rmSync(join(a, "studio"));
  symlinkSync(join(dir, "gone", "bin", "studio"), join(a, "studio"));
  assert.equal(linkedHere(ROOT, opts(`${a}:${b}`)), true);
  rmSync(join(a, "studio"));
  writeFileSync(join(a, "studio"), "not executable");
  assert.equal(linkedHere(ROOT, opts(`${a}:${b}`)), true);
  // A standard install folder that is not on PATH is never relied on (its studio may not be on the
  // Director's PATH either), so nothing on PATH means the full path.
  symlinkSync(join(ROOT, "bin", "studio"), join(std, "studio"));
  assert.equal(linkedHere(ROOT, opts("/nonexistent", [std])), false);
  assert.equal(linkedHere(ROOT, opts("", [std])), false);
  // On PATH: every studio in a standard folder on PATH must be this checkout too.
  assert.equal(linkedHere(ROOT, opts(`${b}:${std}`, [std])), true);
  rmSync(join(std, "studio"));
  symlinkSync(otherCheckout(dir), join(std, "studio"));
  assert.equal(linkedHere(ROOT, opts(`${b}:${std}`, [std])), false, "a later standard folder runs another checkout");
  rmSync(join(std, "studio"));
  symlinkSync(join(dir, "gone", "bin", "studio"), join(std, "studio"));
  assert.equal(linkedHere(ROOT, opts(`${b}:${std}`, [std])), false, "a broken studio in a standard folder");
  assert.equal(linkedHere(ROOT, opts(`${b}`, [std])), true, "not on PATH, so not counted");
  assert.equal(linkedHere(ROOT, opts(`${b}:${std}/`, [std])), false, "a trailing slash on PATH is the same folder");
  assert.equal(linkedHere(ROOT, opts(`${b}:${std}`, [`${std}/`])), false, "and in the list of install folders");
  rmSync(join(std, "studio"));
  assert.equal(linkedHere(ROOT, opts(`${b}:${std}`, [std])), true, "an empty standard folder is fine");
  // A relative or empty PATH entry: what `studio` runs depends on the current folder.
  for (const PATH of [`${b}:`, `:${b}`, `${b}::${std}`, `.:${b}`, `${b}:bin`, ""]) assert.equal(linkedHere(ROOT, opts(PATH, [std])), false, JSON.stringify(PATH));
  // A checkout without bin/studio is never "linked".
  assert.equal(linkedHere(dir, opts(b, [std])), false);
});

test("createStudioCommand: short form once linked, picked up after the cache time without a restart", () => {
  const dir = tmp();
  const bin = join(dir, "bin");
  mkdirSync(bin);
  let t = 0;
  const cmd = createStudioCommand({ cwd: ROOT, env: { PATH: bin }, standardDirs: [], now: () => t, ttlMs: 5000, home: "/nonexistent-home" });
  const full = `${ROOT}/bin/studio`;
  assert.equal(cmd(), /^[A-Za-z0-9_./~+-]+$/.test(full) ? full : `'${full}'`);
  symlinkSync(join(ROOT, "bin", "studio"), join(bin, "studio"));
  t = 4000;
  assert.notEqual(cmd(), "studio", "cached");
  t = 5000;
  assert.equal(cmd(), "studio");
  assert.equal(tildeCommand("/h/me/s/bin/studio", "/h/me"), "~/s/bin/studio");
  assert.equal(tildeCommand("/x y/bin/studio", "/h/me"), "'/x y/bin/studio'");
  assert.equal(tildeCommand("/h/me/it's $here/bin/studio", "/h/me"), "'/h/me/it'\\''s $here/bin/studio'");
  assert.equal(tildeCommand("/h/me/a;b/bin/studio", "/h/me"), "'/h/me/a;b/bin/studio'");
});

function get(port, path) {
  return new Promise((resolve, reject) => {
    http.get({ host: "127.0.0.1", port, path, headers: { Host: `127.0.0.1:${port}` } }, (res) => {
      let d = "";
      res.setEncoding("utf8").on("data", (c) => (d += c)).on("end", () => resolve({ status: res.statusCode, body: d }));
    }).on("error", reject);
  });
}

test("Console pages show `studio` only while it runs this checkout; the copy source is exactly what is shown", async () => {
  const dir = tmp();
  const bin = join(dir, "bin");
  mkdirSync(bin);
  let t = 0;
  const studioCommand = createStudioCommand({ cwd: ROOT, env: { PATH: bin }, standardDirs: [], now: () => t, ttlMs: 1000 });
  const server = createServer({ studioCommand, studioBin: "/bin/false", harnessStatus: async () => null });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  try {
    const port = server.address().port;
    const shown = async () => {
      const { status, body } = await get(port, "/health");
      assert.equal(status, 401);
      const m = /<code class="ob-command__code" id="(cmd-\d+-code)" data-ob-copy-source>([^<]*console open)<\/code>/.exec(body);
      assert.ok(m, body);
      assert.ok(body.includes(`data-ob-copy-target="${m[1]}"`), "the Copy button copies that element's text");
      return m[2];
    };
    assert.match(await shown(), /\/bin\/studio console open$/, "not linked: the checkout's path");
    symlinkSync(join(ROOT, "bin", "studio"), join(bin, "studio"));
    t = 1000;
    assert.equal(await shown(), "studio console open", "linked: the short form, without a restart");
    rmSync(join(bin, "studio"));
    symlinkSync(otherCheckout(dir), join(bin, "studio"));
    t = 2000;
    assert.match(await shown(), /\/bin\/studio console open$/, "another checkout: never the short form");
  } finally {
    await new Promise((r) => server.close(r));
  }
});

test("a checkout path with spaces or shell characters is shown and copied single-quoted", async () => {
  const studioCommand = createStudioCommand({ cwd: "/srv/my studio's", env: { PATH: "" }, standardDirs: [], home: "/nonexistent-home" });
  const server = createServer({ studioCommand, studioBin: "/bin/false", harnessStatus: async () => null });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  try {
    const { body } = await get(server.address().port, "/health");
    const m = /<code class="ob-command__code" id="cmd-\d+-code" data-ob-copy-source>([^<]*console open)<\/code>/.exec(body);
    assert.ok(m, body);
    const text = m[1].replace(/&#39;/g, "'").replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, "&");
    assert.equal(text, "'/srv/my studio'\\''s/bin/studio' console open");
  } finally {
    await new Promise((r) => server.close(r));
  }
});
