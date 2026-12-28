import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { mkdtempSync, writeFileSync, chmodSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "../dashboard/server.js";

const HOSTILE = '<script>alert("x")</script> & \'q\'';
const SHELLY = "gpt x; $(touch pwned) `id` | cat";
const DOCTOR = {
  version: "studio abc1234 (2026-01-01)",
  os: "linux",
  checks: [
    { id: "os", group: "machine", status: "info", title: "os: linux", detail: "", fix: "", manual: false },
    { id: "a", group: "agents", status: "pass", title: "Claude Code logged in", detail: "", fix: "", manual: true },
    { id: "b", group: "channel", status: "warn", title: `Hostile ${HOSTILE}`, detail: `detail ${HOSTILE}`, fix: `fix ${HOSTILE}`, manual: true },
    { id: "c", group: "github", status: "fail", title: "gh not authenticated", detail: "", fix: "gh auth login", manual: false },
    { id: "d", group: "invented", status: "weird", title: "odd one", detail: "", fix: "", manual: false },
  ],
};
const CONFIG = [
  { key: "STUDIO_REVIEWER", kind: "enum", value: "codex", default: "codex", allowed: ["codex", "claude"], description: "Second reviewer" },
  { key: "STUDIO_CODEX_MODEL", kind: "text", value: "", default: "", allowed: null, description: "Codex model" },
];

let dir, log, server, port;

// The stub studio is a node script: it logs argv as JSON and answers from scenario.json.
function writeStub() {
  const stub = join(dir, "studio");
  writeFileSync(
    stub,
    `#!/usr/bin/env node
const fs = require("node:fs");
const here = ${JSON.stringify(dir)};
fs.appendFileSync(here + "/calls.log", JSON.stringify(process.argv.slice(2)) + "\\n");
const s = JSON.parse(fs.readFileSync(here + "/scenario.json", "utf8"));
const a = process.argv.slice(2);
if (a[0] === "doctor") { if (s.doctorBroken) { process.stdout.write("not json"); process.exit(3); } process.stdout.write(JSON.stringify(s.doctor)); process.exit(s.doctor.checks.some((c) => c.status === "fail") ? 1 : 0); }
if (a[0] === "config" && a[1] === "list") { process.stdout.write(JSON.stringify(s.config)); process.exit(0); }
if (a[0] === "config" && a[1] === "set") { if (s.setError) { process.stdout.write(s.setError); process.exit(2); } process.stdout.write("set " + a[2] + "\\n"); process.exit(0); }
process.exit(9);
`,
  );
  chmodSync(stub, 0o755);
  return stub;
}

const setScenario = (s) => writeFileSync(join(dir, "scenario.json"), JSON.stringify(s));
const calls = () => (existsSync(log) ? readFileSync(log, "utf8").split("\n").filter(Boolean).map((l) => JSON.parse(l)) : []);
const sets = () => calls().filter((c) => c[1] === "set");

before(async () => {
  dir = mkdtempSync(join(tmpdir(), "studio-dash-"));
  log = join(dir, "calls.log");
  setScenario({ doctor: DOCTOR, config: CONFIG });
  server = createServer({ studioBin: writeStub() });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  port = server.address().port;
});
after(() => server.close());

function request(path, { method = "GET", headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const all = { Host: `127.0.0.1:${port}`, ...headers };
    for (const k of Object.keys(all)) if (all[k] === undefined) delete all[k];
    const req = http.request({ host: "127.0.0.1", port, path, method, headers: all }, (res) => {
      let data = "";
      res.setEncoding("utf8");
      res.on("data", (c) => (data += c));
      res.on("end", () => resolve({ status: res.statusCode, headers: res.headers, body: data }));
    });
    req.on("error", reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

const origin = () => `http://127.0.0.1:${port}`;
async function csrfToken() {
  const page = await request("/settings");
  return /name="csrf" value="([0-9a-f]+)"/.exec(page.body)[1];
}
function post(fields, headers = {}) {
  const body = new URLSearchParams(fields).toString();
  return request("/settings", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", "Content-Length": Buffer.byteLength(body), Origin: origin(), ...headers },
    body,
  });
}

test("health page shows groups, statuses, summary and Needs you labels", async () => {
  const r = await request("/");
  assert.equal(r.status, 200);
  for (const g of ["Machine", "Agents", "Channel", "GitHub", "invented"]) assert.match(r.body, new RegExp(`<h2[^>]*>${g}</h2>`));
  assert.ok(!r.body.includes("Local models"), "empty groups are not shown");
  assert.match(r.body, /1 passed, 1 warnings, 1 failed, 2 info/);
  assert.match(r.body, /<strong>1 needs you\.<\/strong>/);
  assert.equal(r.body.match(/class="needs"/g).length, 1);
  assert.match(r.body, /abc1234/);
  assert.match(r.body, /Fail<\/span>/);
  assert.match(r.body, /<code>gh auth login<\/code>/);
  assert.match(r.body, /Re-check/);
  assert.ok(calls().some((c) => c[0] === "doctor" && c[1] === "--json"));
});

test("health page escapes hostile strings", async () => {
  const r = await request("/");
  assert.ok(!r.body.includes("<script>alert"));
  const escaped = "&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt; &amp; &#39;q&#39;";
  assert.equal(r.body.split(escaped).length - 1, 3, "title, detail and fix");
});

test("security headers are on every response", async () => {
  for (const p of ["/", "/settings", "/styles.css", "/nope"]) {
    const r = await request(p);
    assert.equal(r.headers["content-security-policy"], "default-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
    assert.equal(r.headers["x-content-type-options"], "nosniff");
    assert.equal(r.headers["referrer-policy"], "no-referrer");
    assert.equal(r.headers["cache-control"], "no-store");
  }
  assert.equal((await request("/nope")).status, 404);
});

test("wrong Host is rejected with 421, localhost is accepted", async () => {
  for (const host of ["evil.example", `127.0.0.1:${port + 1}`, "127.0.0.1", `localhost.evil.example:${port}`]) {
    assert.equal((await request("/", { headers: { Host: host } })).status, 421, host);
  }
  assert.equal((await request("/styles.css", { headers: { Host: `localhost:${port}` } })).status, 200);
});

test("POST needs a valid CSRF token", async () => {
  assert.equal((await post({ key: "STUDIO_REVIEWER", value: "claude" })).status, 403);
  assert.equal((await post({ key: "STUDIO_REVIEWER", value: "claude", csrf: "wrong" })).status, 403);
  assert.equal((await post({ key: "STUDIO_REVIEWER", value: "claude", csrf: "0".repeat(64) })).status, 403);
  assert.equal(sets().length, 0);
});

test("POST from another origin or without Origin is rejected", async () => {
  const csrf = await csrfToken();
  const f = { key: "STUDIO_REVIEWER", value: "claude", csrf };
  assert.equal((await post(f, { Origin: "http://evil.example" })).status, 403);
  assert.equal((await post(f, { Origin: origin(), "Sec-Fetch-Site": "cross-site" })).status, 403);
  assert.equal((await post(f, { Origin: "null" })).status, 403);
  assert.equal((await post(f, { Origin: undefined })).status, 403);
  assert.equal(sets().length, 0);
});

test("valid settings POST calls studio with the exact argv", async () => {
  const csrf = await csrfToken();
  const r = await post({ key: "STUDIO_CODEX_MODEL", value: SHELLY, csrf }, { "Sec-Fetch-Site": "same-origin" });
  assert.equal(r.status, 200);
  assert.match(r.body, /Saved STUDIO_CODEX_MODEL/);
  assert.deepEqual(sets(), [["config", "set", "STUDIO_CODEX_MODEL", SHELLY]]);
});

test("unknown key is rejected without calling studio set", async () => {
  const before = sets().length;
  const csrf = await csrfToken();
  const r = await post({ key: "PATH", value: "x", csrf });
  assert.equal(r.status, 400);
  assert.match(r.body, /Unknown setting/);
  assert.equal(sets().length, before);
});

test("validation error from studio is shown, escaped", async () => {
  setScenario({ doctor: DOCTOR, config: CONFIG, setError: `invalid value for STUDIO_REVIEWER: ${HOSTILE}\n` });
  const csrf = await csrfToken();
  const r = await post({ key: "STUDIO_REVIEWER", value: "nope", csrf });
  assert.equal(r.status, 422);
  assert.match(r.body, /invalid value for STUDIO_REVIEWER/);
  assert.ok(!r.body.includes("<script>alert"));
  setScenario({ doctor: DOCTOR, config: CONFIG });
});

test("settings page renders enums as select and other keys as text inputs", async () => {
  const r = await request("/settings");
  assert.equal(r.status, 200);
  assert.match(r.body, /<select id="v-STUDIO_REVIEWER" name="value">/);
  assert.match(r.body, /<option value="codex" selected>/);
  assert.match(r.body, /<input id="v-STUDIO_CODEX_MODEL" name="value" type="text"/);
});

test("oversized body is refused and other methods are not allowed", async () => {
  const csrf = await csrfToken();
  const r = await post({ key: "STUDIO_CODEX_MODEL", value: "x".repeat(20000), csrf });
  assert.equal(r.status, 413);
  assert.equal((await request("/", { method: "POST", headers: { Origin: origin() } })).status, 405);
  assert.equal((await request("/settings", { method: "DELETE" })).status, 405);
});

test("doctor failure shows the error state", async () => {
  setScenario({ doctor: DOCTOR, config: CONFIG, doctorBroken: true });
  const r = await request("/");
  assert.equal(r.status, 502);
  assert.match(r.body, /Health check failed/);
  assert.match(r.body, /role="alert"/);
  setScenario({ doctor: DOCTOR, config: CONFIG });
});
