import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { checkAge, lockAtRef, main, registryPackages, InputError } from "../lib/product-deps.js";
import { APPROVAL, goodRepo, reg, writeRepo } from "./product-deps-fixtures.js";

const NOW = Date.parse("2026-12-29T12:00:00Z");
const DAY = 86_400_000;
const iso = (daysAgo) => new Date(NOW - daysAgo * DAY).toISOString();

// A registry stub: `docs` maps a package name to its document (or a function returning a Response).
function registry(docs, calls = []) {
  return async (url, opts) => {
    calls.push({ url, opts });
    assert.ok(url.startsWith("https://registry.npmjs.org/"), url);
    assert.equal(opts.redirect, "manual");
    const name = decodeURIComponent(url.slice("https://registry.npmjs.org/".length));
    const doc = docs[name];
    if (typeof doc === "function") return doc(opts);
    if (!doc) return new Response("{}", { status: 404 });
    return new Response(JSON.stringify(doc), { status: 200, headers: { "content-type": "application/json" } });
  };
}
const doc = (name, times) => ({ name, time: { created: iso(1000), ...times } });

// Every registry package of goodRepo(), published `days` ago.
function allOld(days = 400) {
  const docs = {};
  for (const p of registryPackages(goodRepo()["package-lock.json"]).list) {
    docs[p.name] ??= doc(p.name, {});
    docs[p.name].time[p.version] = iso(days);
  }
  return docs;
}

// A git repository with goodRepo() committed as the base, then `edit` applied in the working tree.
function gitRepo(edit = () => {}, baseFiles = goodRepo()) {
  const dir = writeRepo(baseFiles);
  const git = (...a) => execFileSync("git", ["-C", dir, ...a], { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  git("init", "-q", "-b", "main");
  git("-c", "user.name=t", "-c", "user.email=t@example.test", "-c", "commit.gpgsign=false", "add", "-A");
  git("-c", "user.name=t", "-c", "user.email=t@example.test", "-c", "commit.gpgsign=false", "commit", "-q", "-m", "base");
  const files = goodRepo();
  edit(files);
  writeRepo(files, dir);
  return dir;
}
const text = (r) => r.problems.map((p) => `${p.file}: ${p.message}`).join("\n");
const addPkg = (name, version) => (f) => {
  f["package-lock.json"].packages[`node_modules/${name}`] = reg(name, version);
};

test("only versions new since the base are looked up; old ones pass, young ones fail", async () => {
  const dir = gitRepo((f) => {
    addPkg("young-pkg", "1.0.0")(f);
    addPkg("old-pkg", "2.0.0")(f);
    f["package-lock.json"].packages["node_modules/left-pad"] = reg("left-pad", "1.3.0"); // unchanged
  });
  try {
    const calls = [];
    const docs = { "young-pkg": doc("young-pkg", { "1.0.0": iso(3) }), "old-pkg": doc("old-pkg", { "2.0.0": iso(30) }) };
    const r = await checkAge(dir, "HEAD", { fetch: registry(docs, calls), now: NOW });
    assert.equal(r.ok, false);
    assert.deepEqual(calls.map((c) => c.url).sort(), ["https://registry.npmjs.org/old-pkg", "https://registry.npmjs.org/young-pkg"]);
    assert.match(text(r), /young-pkg@1\.0\.0: published 2026-12-26 \(3 day\(s\) ago\), younger than 14 days; wait until 2027-01-09/);
    assert.doesNotMatch(text(r), /old-pkg/);
    assert.equal(r.checked, 1);
    // exactly 14 days is old enough
    const edge = await checkAge(dir, "HEAD", { fetch: registry({ ...docs, "young-pkg": doc("young-pkg", { "1.0.0": iso(14) }) }), now: NOW });
    assert.equal(edge.ok, true, text(edge));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("an ageExceptions entry skips the lookup for that exact name and version only", async () => {
  const dir = gitRepo((f) => {
    addPkg("young-pkg", "1.0.0")(f);
    f[".studio/dependencies.json"].ageExceptions = [{ name: "young-pkg", version: "1.0.0", ...APPROVAL, reason: "Fixes a critical advisory today" }];
  });
  try {
    const calls = [];
    const r = await checkAge(dir, "HEAD", { fetch: registry({}, calls), now: NOW });
    assert.equal(r.ok, true, text(r));
    assert.equal(calls.length, 0);
    assert.match(r.notes.map((n) => n.message).join("\n"), /young-pkg@1\.0\.0: age not checked \(listed in ageExceptions\)/);
    // another version is not covered
    writeFileSync(join(dir, "package-lock.json"), JSON.stringify({ ...goodRepo()["package-lock.json"], packages: { ...goodRepo()["package-lock.json"].packages, "node_modules/young-pkg": reg("young-pkg", "1.0.1") } }));
    const r2 = await checkAge(dir, "HEAD", { fetch: registry({ "young-pkg": doc("young-pkg", { "1.0.1": iso(1) }) }), now: NOW });
    assert.match(text(r2), /young-pkg@1\.0\.1: published/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("registry failures fail closed: HTTP errors, network errors, redirects, oversized, bad JSON, wrong document, missing or odd times", async () => {
  const dir = gitRepo(addPkg("x-pkg", "1.0.0"));
  const run = (answer, limits = {}) => checkAge(dir, "HEAD", { fetch: registry({ "x-pkg": answer }), now: NOW, limits });
  const big = JSON.stringify(doc("x-pkg", { "1.0.0": iso(30), pad: "x".repeat(5000) }));
  const cases = [
    [() => new Response("nope", { status: 500 }), /HTTP 500/],
    [() => new Response("{}", { status: 404 }), /HTTP 404/],
    [() => Promise.reject(new TypeError("fetch failed")), /could not be reached/],
    [() => Promise.reject(Object.assign(new Error("t"), { name: "TimeoutError" })), /did not answer in time/],
    [() => new Response(null, { status: 302, headers: { location: "https://evil.example/x" } }), /redirect \(HTTP 302\); redirects are not followed/],
    [() => ({ status: 0, type: "opaqueredirect", headers: new Headers() }), /came from another address/],
    [() => Object.defineProperty(new Response("{}", { status: 200 }), "url", { value: "https://evil.example/x-pkg" }), /came from another address/],
    [() => new Response(big, { status: 200, headers: { "content-length": String(big.length) } }), /larger than 1000 bytes/, { maxResponseBytes: 1000 }],
    [() => new Response(big, { status: 200 }), /larger than 1000 bytes/, { maxResponseBytes: 1000 }],
    [() => new Response(big, { status: 200 }), /more than 1000 bytes read from the registry/, { maxTotalBytes: 1000 }],
    [() => ({ status: 200, headers: new Headers(), body: null }), /had no body/],
    [() => new Response(new ReadableStream({ pull(c) { c.error(new Error("reset")); } }), { status: 200 }), /cut off/],
    [() => new Response("not json", { status: 200 }), /not JSON/],
    [() => new Response("[1]", { status: 200 }), /not a package document/],
    [() => new Response(JSON.stringify(doc("other-pkg", { "1.0.0": iso(30) })), { status: 200 }), /for another package/],
    [doc("x-pkg", {}), /has no publish time for this version in full ISO-8601 UTC form; failing closed/],
    [{ name: "x-pkg" }, /has no publish time/],
    [doc("x-pkg", { "1.0.0": "not a date" }), /has no publish time/],
    [doc("x-pkg", { "1.0.0": iso(-5) }), /publish time in the future/],
    [doc("x-pkg", { "1.0.0": "1" }), /full ISO-8601 UTC form/],
    [doc("x-pkg", { "1.0.0": "2026-01-01" }), /full ISO-8601 UTC form/],
    [doc("x-pkg", { "1.0.0": "2026-02-30T00:00:00Z" }), /full ISO-8601 UTC form/],
    [doc("x-pkg", { "1.0.0": "2026-01-01T00:00:00+01:00" }), /full ISO-8601 UTC form/],
    [doc("x-pkg", { "1.0.0": "2026-01-01T25:00:00Z" }), /full ISO-8601 UTC form/],
    [doc("x-pkg", { "1.0.0": 0 }), /full ISO-8601 UTC form/],
    [() => new Response('{"name":"x-pkg","time":{"__proto__":{"1.0.0":"2020-01-01T00:00:00Z"}}}', { status: 200 }), /full ISO-8601 UTC form/],
    [doc("x-pkg", { "1.0.0": new Date(NOW + 2 * DAY).toISOString() }), /publish time in the future/],
    [doc("x-pkg", { "1.0.0": iso(30), unpublished: { time: iso(1) } }), /unpublished/],
  ];
  try {
    for (const [answer, re, limits] of cases) {
      const r = await run(answer, limits);
      assert.equal(r.ok, false, String(re));
      assert.match(text(r), re);
      assert.match(text(r), /x-pkg@1\.0\.0/);
    }
    // a per-request timeout: the stub waits until the signal fires
    const slow = (opts) => new Promise((_, rej) => opts.signal.addEventListener("abort", () => rej(opts.signal.reason)));
    const t = await run(slow, { timeoutMs: 20 });
    assert.match(text(t), /did not answer in time/);
    // no fetch at all
    const nf = await checkAge(dir, "HEAD", { fetch: null, now: NOW });
    assert.match(text(nf), /no fetch function/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("hostile package names are never looked up and fail closed", async () => {
  for (const key of ["node_modules/../x", "node_modules/@scope/../x", "node_modules/a%2fb", "node_modules/@scope%2f..%2fx"]) {
    const dir = gitRepo((f) => (f["package-lock.json"].packages[key] = reg("x", "1.0.0")));
    try {
      const calls = [];
      const r = await checkAge(dir, "HEAD", { fetch: registry({}, calls), now: NOW });
      assert.equal(r.ok, false, key);
      assert.match(text(r), /its age cannot be checked/, key);
      assert.equal(calls.length, 0, key);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }
  // an alias whose real name is hostile
  const dir = gitRepo((f) => (f["package-lock.json"].packages["node_modules/ok"] = reg("x", "1.0.0", { name: "../../x" })));
  try {
    const calls = [];
    const r = await checkAge(dir, "HEAD", { fetch: registry({}, calls), now: NOW });
    assert.match(text(r), /no valid name and exact version/);
    assert.equal(calls.length, 0);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("aliases are looked up under their real name; scoped names are encoded", async () => {
  const dir = gitRepo((f) => {
    f["package-lock.json"].packages["node_modules/strip-cjs"] = reg("strip-ansi", "6.0.1", { name: "strip-ansi" });
    f["package-lock.json"].packages["node_modules/@scope/new"] = reg("@scope/new", "1.0.0");
  });
  try {
    const calls = [];
    const r = await checkAge(dir, "HEAD", { fetch: registry({ "strip-ansi": doc("strip-ansi", { "6.0.1": iso(900) }), "@scope/new": doc("@scope/new", { "1.0.0": iso(20) }) }, calls), now: NOW });
    assert.equal(r.ok, true, text(r));
    assert.deepEqual(calls.map((c) => c.url).sort(), ["https://registry.npmjs.org/@scope%2Fnew", "https://registry.npmjs.org/strip-ansi"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("base without a lockfile: everything is new, bounded by maxLookups", async () => {
  const base = goodRepo();
  base["package-lock.json"] = null;
  const dir = gitRepo(() => {}, base);
  try {
    const all = await checkAge(dir, "HEAD", { fetch: registry(allOld()), now: NOW });
    assert.equal(all.ok, true, text(all));
    assert.match(all.notes.map((n) => n.message).join("\n"), /not present at the base/);
    assert.equal(all.checked, 8);
    const capped = await checkAge(dir, "HEAD", { fetch: registry(allOld()), now: NOW, limits: { maxLookups: 3 } });
    assert.match(text(capped), /8 new package versions to check, more than the 3/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("base refs: invalid or unknown refs are usage errors; a base lockfile that is not JSON counts everything as new", async () => {
  const dir = gitRepo();
  try {
    for (const ref of ["-x", "a..b", "HEAD@{1}", "x:y", "", "a b"]) assert.throws(() => lockAtRef(dir, ref), InputError, ref);
    assert.throws(() => lockAtRef(dir, "no-such-branch"), /is not a commit in this repository/);
    assert.throws(() => lockAtRef(dir, "HEAD", () => "zzz\n"), /did not resolve to a commit/);
    assert.throws(() => lockAtRef(dir, "HEAD", (d, a) => (a[0] === "rev-parse" ? `${"a".repeat(40)}\n` : `120000 blob ${"b".repeat(40)}\tpackage-lock.json\0`)), /not a regular file/);
    assert.equal(typeof lockAtRef(dir, "HEAD~0"), "string");
    const fake = (d, a) => (a[0] === "rev-parse" ? `${"a".repeat(40)}\n` : a[0] === "ls-tree" ? `100644 blob ${"b".repeat(40)}\tpackage-lock.json\0` : a[1] === "-s" ? "8\n" : "{ broken");
    // an oversized or unreadable base lockfile is a clean input error, never a stack trace
    const sized = (n) => (d, a) => (a[1] === "-s" ? `${n}\n` : fake(d, a));
    assert.throws(() => lockAtRef(dir, "HEAD", sized(64 * 1024 * 1024 + 1)), (e) => e instanceof InputError && /is larger than 67108864 bytes/.test(e.message));
    assert.throws(() => lockAtRef(dir, "HEAD", sized("x")), /is larger than/);
    const throwing = (which) => (d, a) => {
      if (a[0] === which || a[1] === which) throw Object.assign(new Error("maxBuffer"), { code: "ENOBUFS" });
      return fake(d, a);
    };
    assert.throws(() => lockAtRef(dir, "HEAD", throwing("ls-tree")), (e) => e instanceof InputError && /listing failed/.test(e.message));
    assert.throws(() => lockAtRef(dir, "HEAD", throwing("-s")), (e) => e instanceof InputError && /size unknown/.test(e.message));
    assert.throws(() => lockAtRef(dir, "HEAD", throwing("blob")), (e) => e instanceof InputError && /too large or unreadable/.test(e.message));
    const lines = [];
    assert.equal(await main(["--age", dir, "--base", "HEAD"], { out: (x) => lines.push(x), git: sized(1e9), fetch: registry({}), now: NOW }), 2);
    assert.doesNotMatch(lines.join(""), /\bat \w+ \(|Error:/, "no stack trace");
    const r = await checkAge(dir, "HEAD", { fetch: registry(allOld()), now: NOW, git: fake });
    assert.equal(r.ok, true, text(r));
    assert.match(r.notes.map((n) => n.message).join("\n"), /not valid JSON; every locked version counts as new/);
    assert.equal(r.checked, 8);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("no lockfile: skipped without dependencies, failed with them; config problems fail", async () => {
  const empty = writeRepo({ "package.json": { name: "x" } });
  const deps = writeRepo({ "package.json": { name: "x", dependencies: { a: "1.0.0" } } });
  const badCfg = gitRepo((f) => (f[".studio/dependencies.json"] = { ageExceptions: [{ name: "x" }] }));
  try {
    assert.equal((await checkAge(empty, "HEAD", { now: NOW })).skipped, true);
    assert.match(text(await checkAge(deps, "HEAD", { now: NOW })), /lockfile is required/);
    const r = await checkAge(badCfg, "HEAD", { fetch: registry({}), now: NOW });
    assert.match(text(r), /ageExceptions\[0\]: needs an exact version/);
  } finally {
    for (const d of [empty, deps, badCfg]) rmSync(d, { recursive: true, force: true });
  }
});

test("command line --age: exit codes and output", async () => {
  const dir = gitRepo(addPkg("young-pkg", "1.0.0"));
  const empty = writeRepo({});
  const run = async (argv, fetch) => {
    const lines = [];
    const code = await main(argv, { out: (s) => lines.push(s), fetch, now: NOW });
    return { code, out: lines.join("") };
  };
  try {
    const young = await run(["--age", dir, "--base", "HEAD"], registry({ "young-pkg": doc("young-pkg", { "1.0.0": iso(2) }) }));
    assert.equal(young.code, 1);
    assert.match(young.out, /release age failed: 1 problem/);
    const old = await run(["--age", dir, "--base", "HEAD"], registry({ "young-pkg": doc("young-pkg", { "1.0.0": iso(200) }) }));
    assert.equal(old.code, 0);
    assert.match(old.out, /release age passed: 1 new package version\(s\) are at least 14 days old/);
    assert.equal((await run(["--age", dir, "--base", "nope"])).code, 2);
    const skip = await run(["--age", empty, "--base", "HEAD"]);
    assert.equal(skip.code, 0);
    assert.match(skip.out, /skipped/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
    rmSync(empty, { recursive: true, force: true });
  }
});
