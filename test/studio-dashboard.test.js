import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { mkdtempSync, writeFileSync, chmodSync, readFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createServer } from "../dashboard/server.js";
import { createStudioCommand } from "../dashboard/studio-command.js";
// The Console as on a machine where `studio link` has not run: commands show the checkout's path.
const UNLINKED = createStudioCommand({ cwd: new URL("..", import.meta.url).pathname.replace(/\/$/, ""), env: { PATH: "" }, standardDirs: [] });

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
  { key: "STUDIO_CLAUDE_REVIEW_MODEL", kind: "enum", value: "opus", default: "opus", allowed: ["opus", "sonnet"], description: "Review model", cliOnly: false },
  { key: "STUDIO_CODEX_MODEL", kind: "text", value: "", default: "", allowed: null, description: "Codex model", cliOnly: false },
  { key: "STUDIO_SECRETS", kind: "enum", value: "keychain", default: "keychain", allowed: ["keychain", "1password-service-account"], description: "Secret backend", cliOnly: true },
];

let dir, log, server, port, cookie;
const HARNESS = { branch: "main", clean: true, commit: "abc1234", date: "2026-01-01", ahead: 0, behind: 0 };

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
if (a[0] === "questions") { if (s.questionsBroken) { process.stdout.write("oops"); process.exit(1); } process.stdout.write(JSON.stringify(s.questions ?? [])); process.exit(0); }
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
  server = createServer({ studioCommand: UNLINKED, studioBin: writeStub(), codexHome: join(dir, "no-codex"), harnessStatus: async () => HARNESS, stateDir: null });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  port = server.address().port;
  const r = await request(`/?k=${server.launchKey}`, { headers: { Cookie: undefined } });
  cookie = r.headers["set-cookie"][0].split(";")[0];
  await server.health.machine.refresh(); // the result the pages render from (background checks are not started)
});
after(() => server.close());

function request(path, { method = "GET", headers = {}, body } = {}) {
  return new Promise((resolve, reject) => {
    const all = { Host: `127.0.0.1:${port}`, Cookie: cookie, ...headers };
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
  const r = await request("/health/machine");
  assert.equal(r.status, 200);
  for (const g of ["Machine", "Agents", "Channel", "GitHub", "invented"]) assert.match(r.body, new RegExp(`<h2[^>]*>${g}</h2>`));
  assert.ok(!r.body.includes("Local models"), "empty groups are not shown");
  assert.match(r.body, /1 failing and 1 warning\. 1 needs you\. 1 passed, 2 for information\./);
  // "Needs you" badges: the summary tile, and the one manual warning (a passing manual check does not need you).
  assert.equal(r.body.match(/<\/svg>Needs you<\/span>/g).length, 2);
  assert.match(r.body, /abc1234/);
  assert.match(r.body, /<\/svg>Fail<\/span>/);
  assert.match(r.body, /<code class="ob-command__code" id="cmd-\d+-code" data-ob-copy-source>gh auth login<\/code>/);
  assert.match(r.body, /Re-check/);
  assert.ok(calls().some((c) => c[0] === "doctor" && c[1] === "--json"));
});

test("health page escapes hostile strings", async () => {
  const r = await request("/health/machine");
  assert.ok(!r.body.includes("<script>alert"));
  const escaped = "&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt; &amp; &#39;q&#39;";
  assert.ok(r.body.split(escaped).length - 1 >= 3, "title, detail and fix");
});

test("security headers are on every response", async () => {
  for (const p of ["/health", "/health/machine", "/settings", "/console.css", "/vendor/design-system/icons.svg", "/nope", "/design-system"]) {
    const r = await request(p);
    assert.equal(r.headers["content-security-policy"], "default-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
    assert.equal(r.headers["x-content-type-options"], "nosniff");
    assert.equal(r.headers["referrer-policy"], "same-origin");
    assert.equal(r.headers["cache-control"], "no-store");
  }
  const anon = await request("/", { headers: { Cookie: undefined } });
  assert.equal(anon.headers["content-security-policy"].startsWith("default-src"), true);
  assert.equal((await request("/nope")).status, 404);
});

test("wrong Host is rejected with 421, localhost is accepted", async () => {
  for (const host of ["evil.example", `127.0.0.1:${port + 1}`, "127.0.0.1", `localhost.evil.example:${port}`]) {
    assert.equal((await request("/", { headers: { Host: host } })).status, 421, host);
  }
  assert.equal((await request("/console.css", { headers: { Host: `localhost:${port}` } })).status, 200);
});

test("POST needs a valid CSRF token", async () => {
  assert.equal((await post({ key: "STUDIO_CLAUDE_REVIEW_MODEL", value: "sonnet" })).status, 403);
  assert.equal((await post({ key: "STUDIO_CLAUDE_REVIEW_MODEL", value: "sonnet", csrf: "wrong" })).status, 403);
  assert.equal((await post({ key: "STUDIO_CLAUDE_REVIEW_MODEL", value: "sonnet", csrf: "0".repeat(64) })).status, 403);
  assert.equal(sets().length, 0);
});

test("POST from another origin or without Origin is rejected", async () => {
  const csrf = await csrfToken();
  const f = { key: "STUDIO_CLAUDE_REVIEW_MODEL", value: "sonnet", csrf };
  assert.equal((await post(f, { Origin: "http://evil.example" })).status, 403);
  assert.equal((await post(f, { Origin: origin(), "Sec-Fetch-Site": "cross-site" })).status, 403);
  assert.equal((await post(f, { Origin: "null" })).status, 403);
  assert.equal((await post(f, { Origin: undefined })).status, 403);
  assert.equal(sets().length, 0);
});

test("valid settings POST calls studio with the exact argv", async () => {
  const csrf = await csrfToken();
  // A shell-looking model name is refused by the stricter model-name check before studio runs.
  const refused = await post({ key: "STUDIO_CODEX_MODEL", value: SHELLY, csrf }, { "Sec-Fetch-Site": "same-origin" });
  assert.equal(refused.status, 422);
  assert.deepEqual(sets(), []);
  const r = await post({ key: "STUDIO_CODEX_MODEL", value: "gpt-5.1-codex", csrf }, { "Sec-Fetch-Site": "same-origin" });
  assert.equal(r.status, 200);
  assert.match(r.body, /Saved STUDIO_CODEX_MODEL/);
  assert.deepEqual(sets(), [["config", "set", "STUDIO_CODEX_MODEL", "gpt-5.1-codex"]]);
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
  setScenario({ doctor: DOCTOR, config: CONFIG, setError: `invalid value for STUDIO_CLAUDE_REVIEW_MODEL: ${HOSTILE}\n` });
  const csrf = await csrfToken();
  const r = await post({ key: "STUDIO_CLAUDE_REVIEW_MODEL", value: "sonnet", csrf });
  assert.equal(r.status, 422);
  assert.match(r.body, /invalid value for STUDIO_CLAUDE_REVIEW_MODEL/);
  assert.ok(!r.body.includes("<script>alert"));
  setScenario({ doctor: DOCTOR, config: CONFIG });
});

test("settings page renders enums as select and other keys as text inputs", async () => {
  const r = await request("/settings");
  assert.equal(r.status, 200);
  assert.match(r.body, /<span class="ob-select"><select id="v-STUDIO_CLAUDE_REVIEW_MODEL" name="value" aria-describedby="h-STUDIO_CLAUDE_REVIEW_MODEL">/);
  assert.match(r.body, /<option value="opus" selected>/);
  // No Codex model cache in this test: a text field with a note saying why.
  assert.match(r.body, /<input class="ob-input" id="v-STUDIO_CODEX_MODEL" name="value" type="text"/);
  assert.match(r.body, /model list was not found on this machine/);
});

test("oversized body is refused and other methods are not allowed", async () => {
  const csrf = await csrfToken();
  const r = await post({ key: "STUDIO_CODEX_MODEL", value: "x".repeat(20000), csrf });
  assert.equal(r.status, 413);
  assert.equal((await request("/health/machine", { method: "POST", headers: { Origin: origin() } })).status, 405);
  assert.equal((await request("/settings", { method: "DELETE" })).status, 405);
});

test("doctor failure shows the error state", async () => {
  const csrf = await csrfToken();
  setScenario({ doctor: DOCTOR, config: CONFIG, doctorBroken: true });
  assert.equal((await recheck(csrf)).headers.location, "/health/machine", "no 'checked again' toast");
  const r = await request("/health/machine");
  assert.equal(r.status, 200, "a failed run keeps the last result");
  assert.match(r.body, /<div class="ob-callout ob-callout--warning" role="status">[^]*Out of date<\/p>[^]*The health check did not return a valid result\./);
  setScenario({ doctor: DOCTOR, config: CONFIG });
  await recheck(csrf);
});

const doctorRuns = () => calls().filter((c) => c[0] === "doctor").length;
function recheck(csrf, headers = {}) {
  const body = new URLSearchParams({ csrf }).toString();
  return request("/health/machine/recheck", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded", "Content-Length": Buffer.byteLength(body), Origin: origin(), ...headers },
    body,
  });
}

test("unauthenticated requests get 401 and never see the CSRF token", async () => {
  const anon = { Cookie: undefined };
  for (const p of ["/", "/settings", "/recheck", "/nope"]) {
    const r = await request(p, { headers: anon });
    assert.equal(r.status, 401, p);
    assert.ok(!/csrf|[0-9a-f]{64}/.test(r.body));
    assert.match(r.body, /bin\/studio console<\/code>/);
  }
  assert.equal((await request("/settings", { headers: { Cookie: "studio_session=forged" } })).status, 401);
  assert.equal((await request("/", { headers: { Cookie: "studio_session=" } })).status, 401);
  for (const p of ["/console.css", "/app.js", "/vendor/design-system/design-system.css", "/vendor/design-system/theme-init.js"]) assert.equal((await request(p, { headers: anon })).status, 200, p);
});

test("launch key: wrong key is refused, valid key sets a hardened cookie and redirects", async () => {
  const anon = { Cookie: undefined };
  assert.equal((await request("/?k=wrong", { headers: anon })).status, 401);
  assert.equal((await request(`/?k=${"0".repeat(48)}`, { headers: anon })).status, 401);
  const ok = await request(`/settings?k=${server.launchKey}`, { headers: anon });
  assert.equal(ok.status, 303);
  assert.equal(ok.headers.location, "/console/signed-in?to=settings");
  const c = ok.headers["set-cookie"][0];
  assert.match(c, /^studio_session=[0-9a-f]{64}; HttpOnly; SameSite=Strict; Path=\/$/);
  assert.equal((await request("/settings", { headers: { Cookie: c.split(";")[0] } })).status, 200);
  // The hop: no session needed, no credential in its address, moves on to a fixed page only.
  const hop = await request("/console/signed-in?to=settings", { headers: anon });
  assert.equal(hop.status, 200);
  assert.match(hop.body, /<meta http-equiv="refresh" content="0;url=\/settings">/);
  assert.match(hop.body, /<a class="ob-link ob-link--plain" href="\/settings">Continue<\/a>/);
  assert.doesNotMatch(hop.body, /<nav aria-label="Console"/);
  for (const to of ["https://evil.example", "//evil.example", "/health/../x", "", "constructor", "__proto__"]) {
    const r = await request(`/console/signed-in?to=${encodeURIComponent(to)}`, { headers: anon });
    assert.match(r.body, /content="0;url=\/">/, to);
  }
  assert.equal((await request("/console/signed-in", { method: "POST", headers: anon })).status, 405);
  // Who may use the key: typed, pasted or opened from the terminal; never another site or another port.
  for (const [site, status] of [["none", 303], ["same-origin", 303], ["cross-site", 403], ["same-site", 403], ["bogus", 403]]) {
    const r = await request(`/?k=${server.launchKey}`, { headers: { ...anon, "Sec-Fetch-Site": site, "Sec-Fetch-Mode": "navigate", "Sec-Fetch-Dest": "document" } });
    assert.equal(r.status, status, site);
    if (status === 403) assert.equal(r.headers["set-cookie"], undefined);
  }
});

test("POST without a session cookie is 401 and calls nothing", async () => {
  const before = sets().length;
  const csrf = await csrfToken();
  const r = await post({ key: "STUDIO_CODEX_MODEL", value: "x", csrf }, { Cookie: undefined });
  assert.equal(r.status, 401);
  assert.equal((await recheck(csrf, { Cookie: undefined })).status, 401);
  assert.equal(sets().length, before);
});

test("cli-only keys have no form and a hand-crafted POST gets 403", async () => {
  const before = sets().length;
  const page = await request("/settings");
  assert.match(page.body, /Not editable here because it is security-relevant/);
  assert.match(page.body, /bin\/studio config set STUDIO_SECRETS VALUE<\/code>/);
  assert.ok(!page.body.includes('name="key" value="STUDIO_SECRETS"'));
  assert.match(page.body, /name="key" value="STUDIO_CODEX_MODEL"/);
  const csrf = await csrfToken();
  const r = await post({ key: "STUDIO_SECRETS", value: "keychain", csrf });
  assert.equal(r.status, 403);
  assert.equal(sets().length, before);
});

test("pages read the kept doctor result; re-check runs doctor, single-flight", async () => {
  const csrf = await csrfToken();
  await recheck(csrf);
  const base = doctorRuns();
  await Promise.all([request("/health/machine"), request("/health/machine"), request("/health/machine")]);
  await request("/health/machine");
  assert.equal(doctorRuns(), base, "served from cache");
  await recheck(csrf);
  assert.equal(doctorRuns(), base + 1, "re-check runs doctor once");
  // single flight: concurrent re-checks share one run
  const mid = doctorRuns();
  await Promise.all([recheck(csrf), recheck(csrf), recheck(csrf)]);
  assert.ok(doctorRuns() - mid <= 2, "concurrent runs are joined");
  const redirect = await recheck(csrf);
  assert.equal(redirect.status, 303);
  assert.equal(redirect.headers.location, "/health/machine?done=checked");
});

test("re-check is a protected POST", async () => {
  const csrf = await csrfToken();
  const before = doctorRuns();
  assert.equal((await recheck("wrong")).status, 403);
  assert.equal((await recheck(csrf, { Origin: "http://evil.example" })).status, 403);
  assert.equal((await request("/health/machine/recheck")).status, 405);
  assert.equal(doctorRuns(), before);
  assert.match((await request("/health/machine")).body, /action="\/health\/machine\/recheck"/);
});

test("cross-site GET of a page is rejected, same-origin and direct navigation are allowed", async () => {
  for (const site of ["cross-site", "same-site"]) {
    for (const p of ["/health", "/health/machine", "/settings"]) assert.equal((await request(p, { headers: { "Sec-Fetch-Site": site } })).status, 403, `${site} ${p}`);
  }
  for (const site of ["same-origin", "none"]) assert.equal((await request("/health/machine", { headers: { "Sec-Fetch-Site": site } })).status, 200);
});

test("error banner shows only the first line of an expected studio error", async () => {
  const csrf = await csrfToken();
  setScenario({ doctor: DOCTOR, config: CONFIG, setError: "invalid value for STUDIO_CODEX_MODEL: too odd\nsecondary detail /Users/x/secret\n" });
  let r = await post({ key: "STUDIO_CODEX_MODEL", value: "v", csrf });
  assert.equal(r.status, 422);
  assert.match(r.body, /invalid value for STUDIO_CODEX_MODEL: too odd/);
  assert.ok(!r.body.includes("secondary detail"));
  setScenario({ doctor: DOCTOR, config: CONFIG, setError: "Traceback: something internal at /Users/x\n" });
  r = await post({ key: "STUDIO_CODEX_MODEL", value: "v", csrf });
  assert.match(r.body, /studio rejected the change\./);
  assert.ok(!r.body.includes("Traceback"));
  setScenario({ doctor: DOCTOR, config: CONFIG });
});

test("fix hints that use the clipboard keep Copy and warn that copying replaces the clipboard", async () => {
  setScenario({ doctor: { ...DOCTOR, checks: [{ id: "t", group: "secrets", status: "fail", title: "t", detail: "", fix: 'printf x "$(pbpaste)" | security -i', manual: true }, DOCTOR.checks[3]] }, config: CONFIG });
  await recheck(await csrfToken());
  const r = await request("/health/machine");
  assert.match(r.body, /<code class="ob-command__code" id="cmd-\d+-code" data-ob-copy-source>printf x &quot;\$\(pbpaste\)&quot; \| security -i<\/code><\/pre>\n<\/div>\n<p class="studio-code__note">This command reads your clipboard/);
  assert.match(r.body, /data-ob-copy-target="(cmd-\d+-code)"[^]*?<code class="ob-command__code" id="\1" data-ob-copy-source>gh auth login/);
  setScenario({ doctor: DOCTOR, config: CONFIG });
  await recheck(await csrfToken());
});

const QUESTIONS = [
  { ref: "Q-1", ts: "2026-01-01T00:00:00Z", project: "reminders", kind: "question", action: "question", tier: "chat", summary: `Pick ${HOSTILE}`, options: ["08:00", `<b>${HOSTILE}</b>`], status: "open", ageSeconds: 300, answer: null },
  { ref: "Q-2", ts: "2026-01-01T00:00:00Z", project: "reminders", kind: "approval", action: "deploy", tier: "dashboard", summary: "Ship release 1.2", status: "open", ageSeconds: 7200, answer: null },
  { ref: "Q-3", ts: "2026-01-01T00:00:00Z", project: "other", kind: "blocker", action: "question", tier: "chat", summary: "Answered one", status: "answered", ageSeconds: 10, answer: { answer: "x", ts: "2026-01-03T00:00:00Z" } },
  { ref: "Q-4", ts: "2026-01-01T00:00:00Z", project: `x${HOSTILE}`, kind: `weird${HOSTILE}`, action: "question", tier: "chat", summary: "odd kind", status: "open", ageSeconds: 200000, answer: null },
  { ref: "Q-5", ts: "2026-01-01T00:00:00Z", project: "reminders", kind: "approval", action: "deploy", tier: "dashboard", summary: "Stale approval", status: "withdrawn", ageSeconds: 10, answer: null, withdrawn: { ts: "2026-01-02T00:00:00Z", by: "cli:x", reason: `throwaway ${HOSTILE}` } },
  { ref: "Q-6", ts: "2026-01-01T00:00:00Z", project: "reminders", kind: "question", action: "question", tier: "chat", summary: "Odd status", status: `weird${HOSTILE}`, ageSeconds: 10, answer: null },
];

test("questions page lists open questions with Answer and Withdraw forms, tier hints and escaping", async () => {
  setScenario({ doctor: DOCTOR, config: CONFIG, questions: QUESTIONS });
  const r = await request("/questions");
  assert.equal(r.status, 200);
  assert.ok(calls().some((c) => JSON.stringify(c) === JSON.stringify(["questions", "--json", "--history", "50"])), "the history is bounded by the CLI");
  assert.match(r.body, /<a class="ob-nav__link" href="\/questions" aria-current="page">[^]*?Questions<\/a>/);
  assert.match(r.body, /3 open\./);
  // Answered and withdrawn questions are not in "Needs you": they are in the history, with a status word.
  const [needsYou, history] = r.body.split('<h2 id="history-h">History</h2>');
  assert.ok(history, "history section is shown");
  for (const gone of ["Answered one", "Stale approval", "Odd status"]) assert.ok(!needsYou.includes(gone), gone);
  assert.match(history, /Withdrawn<\/span> <code>Q-5<\/code> Stale approval/);
  assert.match(history, /Answered<\/span> <code>Q-3<\/code> Answered one/);
  assert.match(history, /reason: throwaway &lt;script&gt;/);
  // Newest settled first: Q-3 was answered (3 Jan) after Q-5 was withdrawn (2 Jan), though it was asked earlier.
  assert.ok(history.indexOf("Q-3") < history.indexOf("Q-5"), "newest settled first");
  assert.ok(!r.body.includes("Odd status"), "an unknown status is shown nowhere");
  // Every open question has a Withdraw disclosure with a small form; closed ones do not.
  assert.equal(needsYou.match(/<details class="studio-withdraw"><summary>Withdraw<\/summary>/g).length, 3);
  assert.equal(needsYou.match(/<form method="post" action="\/questions\/withdraw"/g).length, 3);
  assert.match(needsYou, /<input type="hidden" name="ref" value="Q-2"><div[^]*?name="reason" maxlength="200">/);
  assert.ok(!history.includes("/questions/withdraw") && !history.includes("/questions/answer"));
  assert.doesNotMatch(r.body, /confirmation code|answer set|questions withdraw/, "no code and no command to copy");
  assert.ok(!r.body.includes("<script>alert"));
  assert.ok(!r.body.includes("<b>"));
  assert.ok(r.body.includes("&lt;b&gt;&lt;script&gt;"));
  assert.match(r.body, /<code>Q-1<\/code> Pick &lt;script&gt;/);
  assert.match(r.body, /Or answer in Telegram with <code>Q-1 &lt;answer&gt;<\/code>/);
  // Options: one button each, the option text escaped in the value and the label.
  assert.match(needsYou, /name="answer" value="&lt;b&gt;&lt;script&gt;alert\(&quot;x&quot;\)&lt;\/script&gt; &amp; &#39;q&#39;&lt;\/b&gt;"/);
  // Free text (Q-2, Q-4): a labelled text box with the limit, and Send.
  assert.equal(needsYou.match(/<textarea class="ob-textarea" id="answer-Q-\d" name="answer" rows="3" maxlength="1000" required/g).length, 2);
  assert.match(needsYou, /High-stakes: Telegram cannot answer it, so it asks twice: choose an answer here, then confirm it \(or answer in a terminal\)\./);
  assert.equal(needsYou.match(/so it asks twice/g).length, 1);
  // Chat tier: labels with a capital first letter, the first option primary (the value stays exact).
  assert.match(needsYou, /<button type="submit" name="answer" value="08:00" class="ob-button ob-button--primary">08:00<\/button>/);
  setScenario({ doctor: DOCTOR, config: CONFIG, questions: [{ ...QUESTIONS[0], ref: `Q-1 ${HOSTILE}` }] });
  const odd = (await request("/questions")).body;
  assert.ok(!odd.includes("/questions/answer") && !odd.includes("/questions/withdraw"), "a ref that is not Q-n gets no form");
  assert.ok(!odd.includes("<script>alert"));
  setScenario({ doctor: DOCTOR, config: CONFIG, questions: QUESTIONS });
  assert.match(r.body, /asked 5 min ago/);
  assert.match(r.body, /asked 2 h ago/);
  assert.match(r.body, /asked 2 d ago/);
  assert.match(r.body, /<span class="ob-badge"><svg[^>]*><use[^>]*\/><\/svg>Question<\/span>/, "unknown kind falls back to Question");
  assert.ok(!/<form[^>]*action="\/questions"/.test(r.body), "the list itself takes no POST");
  assert.equal((await request("/questions", { method: "POST", headers: { Origin: origin() } })).status, 405);
  setScenario({ doctor: DOCTOR, config: CONFIG });
});

test("questions page: a long history never hides the open questions; at most 50 are shown", async () => {
  const many = Array.from({ length: 120 }, (_, i) => ({ ref: `Q-${i + 10}`, ts: "2026-01-01T00:00:00Z", project: "p", kind: "question", tier: "chat", summary: `Old ${i + 10}`, status: "answered", ageSeconds: 10, answer: { answer: "x", ts: new Date(Date.UTC(2026, 0, 1, 0, i)).toISOString() } }));
  setScenario({ doctor: DOCTOR, config: CONFIG, questions: [QUESTIONS[0], ...many] });
  const r = await request("/questions");
  assert.equal(r.status, 200);
  assert.match(r.body, /1 open\./);
  const history = r.body.split('<h2 id="history-h">History</h2>')[1];
  assert.equal(history.match(/<li class="studio-history__item">/g).length, 50);
  assert.match(history, /^[^]*?Q-129<\/code> Old 129/, "the newest settled one is first");
  assert.ok(!history.includes("Old 79<"), "older ones are cut");
  setScenario({ doctor: DOCTOR, config: CONFIG });
});

test("questions page: empty list, broken output, auth and launch-link redirect", async () => {
  setScenario({ doctor: DOCTOR, config: CONFIG, questions: [] });
  assert.match((await request("/questions")).body, /No open questions/);
  setScenario({ doctor: DOCTOR, config: CONFIG, questionsBroken: true });
  const broken = await request("/questions");
  assert.equal(broken.status, 502);
  assert.match(broken.body, /Questions unavailable/);
  setScenario({ doctor: DOCTOR, config: CONFIG });
  assert.equal((await request("/questions", { headers: { Cookie: undefined } })).status, 401);
  const l = await request(`/questions?k=${server.launchKey}`, { headers: { Cookie: undefined } });
  assert.equal(l.status, 303);
  assert.equal(l.headers.location, "/console/signed-in?to=questions");
});

test("age labels", async () => {
  const { age } = await import("../dashboard/pages.js");
  assert.equal(age(0), "just now");
  assert.equal(age(-5), "just now");
  assert.equal(age(Number.NaN), "just now");
  assert.equal(age(59), "just now");
  assert.equal(age(61), "1 min");
  assert.equal(age(3600), "1 h");
  assert.equal(age(86400 * 3), "3 d");
});

test("regression: Referrer-Policy lets browsers send the real Origin; Origin null is still refused, as a page", async () => {
  // With "no-referrer" browsers send "Origin: null" on same-origin form POSTs, so every Save and
  // Re-check failed with a bare "Forbidden". "same-origin" sends the real Origin.
  const r = await request("/health");
  assert.equal(r.headers["referrer-policy"], "same-origin");
  const csrf = await csrfToken();
  const refused = await post({ key: "STUDIO_CLAUDE_REVIEW_MODEL", value: "sonnet", csrf }, { Origin: "null" });
  assert.equal(refused.status, 403);
  assert.match(refused.headers["content-type"], /^text\/html/);
  assert.match(refused.body, /<h1 class="studio-title">Request refused<\/h1>/);
  assert.match(refused.body, /<a class="ob-link ob-link--plain" href="\/">Back to Needs you<\/a>/);
  const ok = await post({ key: "STUDIO_CLAUDE_REVIEW_MODEL", value: "sonnet", csrf }, { Origin: origin(), "Sec-Fetch-Site": "same-origin" });
  assert.equal(ok.status, 200);
  const nf = await request("/nope");
  assert.equal(nf.status, 404);
  assert.match(nf.body, /Back to Needs you/);
  const na = await request("/settings", { method: "DELETE" });
  assert.equal(na.status, 405);
  assert.match(na.body, /Method not allowed/);
  const cross = await request("/health", { headers: { "Sec-Fetch-Site": "cross-site" } });
  assert.equal(cross.status, 403);
  assert.match(cross.body, /Back to Needs you/);
  const cli = await post({ key: "STUDIO_SECRETS", value: "keychain", csrf }, { Origin: origin() });
  assert.equal(cli.status, 403);
  assert.match(cli.body, /studio config set STUDIO_SECRETS VALUE/);
});
