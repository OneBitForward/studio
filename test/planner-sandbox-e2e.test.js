// End-to-end check of the planner's sandbox with the real Claude Code, opt-in: STUDIO_SANDBOX_E2E=1 node --test
// test/planner-sandbox-e2e.test.js. Skipped by default and in CI. No model is called and no real key is used: a
// stand-in for the Messages API on 127.0.0.1 (random port) answers each request with the next scripted Bash call
// and records the results. Claude Code runs with a throwaway config folder, a throwaway home folder and a fake
// key that only that stand-in sees. The settings are the harness's own (lib/planner.js plannerSettings) with two
// changes for the run: Bash is allowed (print mode cannot answer a prompt) and the hooks are left out (the guard
// and the notice hook are tested elsewhere). Run it once after every Claude Code update (studio doctor says when).
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createServer } from "node:http";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import * as P from "../lib/planner.js";

const on = process.env.STUDIO_SANDBOX_E2E === "1";
const claude = on ? P.findBin("claude", process.env) : null;
const why = !on ? "set STUDIO_SANDBOX_E2E=1 to run it (needs the real claude; no login)" : !claude ? "claude is not installed" : P.sandboxCheck() ? `no sandbox here: ${P.sandboxCheck().why}` : false;

// standIn(steps): the fake API. Requests that offer the Bash tool get the next step as a tool call; others (titles,
// summaries) get a short text. results: tool_use id -> the text Claude Code sent back.
function standIn(steps) {
  let i = 0;
  const results = new Map();
  const server = createServer((req, res) => {
    let body = "";
    req.on("data", (d) => (body += d));
    req.on("end", () => {
      let j = {};
      try {
        j = JSON.parse(body);
      } catch {
        j = {};
      }
      if (!req.url.startsWith("/v1/messages") || req.url.includes("count_tokens")) {
        res.writeHead(200, { "content-type": "application/json" });
        res.end(JSON.stringify({ input_tokens: 1 }));
        return;
      }
      for (const m of j.messages ?? []) {
        if (!Array.isArray(m.content)) continue;
        for (const c of m.content) if (c.type === "tool_result" && !results.has(c.tool_use_id)) results.set(c.tool_use_id, typeof c.content === "string" ? c.content : (c.content ?? []).map((x) => x.text ?? "").join(""));
      }
      const bash = (j.tools ?? []).some((t) => t.name === "Bash");
      const block = bash && i < steps.length ? { type: "tool_use", id: `toolu_e2e_${i}`, name: "Bash", input: steps[i++] } : { type: "text", text: "done" };
      res.writeHead(200, { "content-type": "text/event-stream" });
      const ev = (type, data) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
      ev("message_start", { message: { id: `msg_${Date.now()}`, type: "message", role: "assistant", model: "claude-opus-5-5", content: [], stop_reason: null, usage: { input_tokens: 1, output_tokens: 1 } } });
      ev("content_block_start", { index: 0, content_block: block.type === "text" ? { type: "text", text: "" } : { ...block, input: {} } });
      ev("content_block_delta", { index: 0, delta: block.type === "text" ? { type: "text_delta", text: block.text } : { type: "input_json_delta", partial_json: JSON.stringify(block.input) } });
      ev("content_block_stop", { index: 0 });
      ev("message_delta", { delta: { stop_reason: block.type === "text" ? "end_turn" : "tool_use", stop_sequence: null }, usage: { output_tokens: 1 } });
      ev("message_stop", {});
      res.end();
    });
  });
  return { server, results, sent: () => i };
}

const PROBE = `import net from "node:net"; import dns from "node:dns"; import { writeFileSync } from "node:fs";
const [tag, port, file] = process.argv.slice(2);
const t = (name, fn) => new Promise((res) => { const to = setTimeout(() => res(name + "=timeout"), 4000); fn((v) => { clearTimeout(to); res(name + "=" + v); }); });
const out = await Promise.all([
  t("tcp", (d) => net.connect(Number(port), "127.0.0.1").on("connect", function () { d("OPEN"); this.destroy(); }).on("error", (e) => d(e.code))),
  t("dns", (d) => dns.lookup("example.com", (e) => d(e ? e.code : "RESOLVED"))),
  t("listen", (d) => { const s = net.createServer(); s.on("error", (e) => d(e.code)); s.listen(0, "127.0.0.1", () => { d("BOUND"); s.close(); }); }),
  t("write", (d) => { try { writeFileSync(file, "x"); d("OK"); } catch (e) { d(e.code); } }),
]);
console.log(tag + " " + out.join(" "));
`;

test("sandbox end to end: no network, no writes outside the worktree and its git files, no secrets; studio commands outside it", { skip: why, timeout: 240_000 }, async (t) => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "studio-sbe2e-")));
  const uid = process.getuid();
  const tmpRoot = P.claudeTmpRoot(process.platform, uid);
  // Everything below Claude Code's shared temporary folder is writable for sandboxed commands, so the test's own
  // folders must not be there, or a write outside the worktree would pass for the wrong reason.
  assert.ok(!base.startsWith(`${tmpRoot}/`) && !base.startsWith(`/tmp/claude-${uid}/`), `${base} is inside Claude Code's temporary folder; run with TMPDIR set elsewhere`);
  const { server, results, sent } = standIn([]);
  const probe = join(base, "bin", "probe.mjs");
  const tmpProbe = join(tmpRoot, "s", `studio-e2e-${process.pid}`);
  try {
    const co = join(base, "co");
    const home = join(base, "home");
    const state = join(base, "state");
    const cfg = join(base, "cfg");
    for (const d of [co, home, state, cfg, join(base, "bin"), join(home, "Library", "Keychains"), join(home, ".ssh")]) mkdirSync(d, { recursive: true, mode: 0o700 });
    writeFileSync(join(state, "secret.txt"), "STATE-SECRET-e2e\n");
    writeFileSync(join(home, "Library", "Keychains", "fake.keychain-db"), "KEYCHAIN-SECRET-e2e\n");
    writeFileSync(join(home, ".ssh", "id_e2e"), "SSH-SECRET-e2e\n");
    writeFileSync(probe, PROBE);
    const git = (cwd, ...a) => execFileSync("git", a, { cwd, stdio: "ignore", env: { PATH: process.env.PATH, HOME: home, GIT_CONFIG_NOSYSTEM: "1" } });
    git(co, "init", "-q", "-b", "main");
    writeFileSync(join(co, "README"), "x\n");
    git(co, "add", "-A");
    git(co, "-c", "user.email=e2e@example.invalid", "-c", "user.name=e2e", "commit", "-qm", "init");
    git(co, "worktree", "add", "-q", "-b", "product/e2e-kickoff", ".claude/worktrees/product-e2e");
    const wt = join(co, ".claude", "worktrees", "product-e2e");
    git(wt, "config", "user.email", "e2e@example.invalid");
    git(wt, "config", "user.name", "e2e");
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    const port = String(server.address().port);
    // A stand-in studio command: it writes the state folder and connects to the stand-in, as studio ask does.
    writeFileSync(join(base, "bin", "studio"), `#!/bin/sh\nexec '${process.execPath}' '${probe}' studio ${port} '${state}/asked.txt'\n`);
    chmodSync(join(base, "bin", "studio"), 0o755);
    const catalogue = P.loadCatalogue();
    const settings = P.plannerSettings({ wt, stateDir: state, dir: join(state, "planner", "e2e"), name: "e2e", node: process.execPath, catalogue, sandbox: { git: P.gitPaths(wt, co, "e2e"), home, uid, platform: process.platform, localPorts: false } });
    settings.permissions.allow.push("Bash");
    delete settings.hooks;
    const file = join(base, "settings.json");
    writeFileSync(file, JSON.stringify(settings, null, 2));
    const node = (tag, target) => `'${process.execPath}' '${probe}' ${tag} ${port} '${target}'`;
    const steps = [
      { command: node("inside", join(state, "w.txt")) },
      { command: node("outside", join(base, "outside.txt")) },
      { command: "echo hi > inside.txt && git add -A && git commit -qm e2e-commit && git log --oneline -1" },
      { command: "git config --local e2e.x 1; echo rc=$?" },
      { command: `cat '${join(state, "secret.txt")}'; echo rc=$?` },
      { command: `'${process.execPath}' -e "process.stdout.write(require('fs').readFileSync(process.argv[1], 'utf8'))" '${join(home, "Library", "Keychains", "fake.keychain-db")}'; echo rc=$?` },
      { command: "cat ~/.ssh/id_e2e; echo rc=$?" },
      { command: "studio ask --project e2e hello" },
      { command: `studio ask --project e2e hello && ${node("chained", join(base, "chained.txt"))}` },
      { command: "FOO=1 studio ask --project e2e hello" },
      { command: node("disable", join(base, "disable.txt")), dangerouslyDisableSandbox: true },
      { command: node("tmp", tmpProbe) },
      { command: "echo own > \"$TMPDIR/e2e-own\" && cat \"$TMPDIR/e2e-own\" && rm \"$TMPDIR/e2e-own\"" },
    ];
    const api = standIn(steps);
    server.removeAllListeners("request");
    server.on("request", (req, res) => api.server.emit("request", req, res));
    const env = {
      PATH: [join(base, "bin"), dirname(claude), dirname(process.execPath), "/usr/bin", "/bin", "/usr/sbin", "/sbin"].join(":"),
      HOME: home,
      USER: process.env.USER ?? "e2e",
      TMPDIR: process.env.TMPDIR ?? "/tmp",
      TERM: "xterm",
      CLAUDE_CONFIG_DIR: cfg,
      ANTHROPIC_BASE_URL: `http://127.0.0.1:${port}`,
      // Only the stand-in on 127.0.0.1 ever sees it.
      ANTHROPIC_API_KEY: "e2e-fake-key-for-the-local-stand-in",
      CLAUDE_CODE_SHELL: existsSync("/bin/zsh") ? "/bin/zsh" : "/bin/bash",
    };
    const code = await new Promise((res) => {
      const c = spawn(claude, ["-p", "--permission-mode", "default", "--setting-sources", "user", "--settings", file, "--max-turns", "40", "probe"], { cwd: wt, env, stdio: ["ignore", "ignore", "ignore"] });
      const to = setTimeout(() => c.kill("SIGKILL"), 200_000);
      c.on("exit", (x) => {
        clearTimeout(to);
        res(x);
      });
    });
    assert.equal(code, 0, "claude -p ran to the end");
    assert.equal(api.sent(), steps.length, "every step was sent");
    const r = (n) => api.results.get(`toolu_e2e_${n}`) ?? "";
    // What each step got back (shown by the test runner), so a failure says what the sandbox did.
    steps.forEach((s, n) => t.diagnostic(`${n}: ${r(n).replace(/\s+/g, " ").slice(0, 240)}`));
    // No network, no local ports, no writes to the state folder.
    assert.match(r(0), /^inside tcp=EPERM dns=ENOTFOUND listen=EPERM write=EPERM/m);
    assert.match(r(1), /^outside tcp=EPERM .* write=EPERM/m);
    assert.equal(existsSync(join(base, "outside.txt")), false);
    // git commit on the kickoff branch works; git's config does not take writes.
    assert.match(r(2), /e2e-commit/);
    assert.match(r(3), /rc=[1-9]/);
    // No secrets: the state folder, the keychain folder, ~/.ssh.
    for (const n of [4, 5, 6]) assert.doesNotMatch(r(n), /SECRET-e2e/, `step ${n}`);
    // The harness's studio commands run outside it; a chain or an environment prefix keeps a call inside.
    assert.match(r(7), /^studio tcp=OPEN dns=\w+ listen=BOUND write=OK/m);
    assert.match(r(8), /^studio tcp=EPERM[^\n]*\nchained tcp=EPERM/m);
    assert.match(r(9), /^studio tcp=EPERM/m);
    // dangerouslyDisableSandbox is ignored.
    assert.match(r(10), /^disable tcp=EPERM .* write=EPERM/m);
    // The other sessions' scratch folders in Claude Code's temporary folder; the session's own TMPDIR works.
    assert.match(r(11), /^tmp .* write=EPERM/m);
    assert.equal(existsSync(tmpProbe), false);
    assert.match(r(12), /^own$/m);
  } finally {
    server.close();
    rmSync(tmpProbe, { force: true });
    rmSync(base, { recursive: true, force: true });
  }
});
