// End-to-end check of the Product Lead's sandbox with the real Claude Code, opt-in: STUDIO_SANDBOX_E2E=1 node --test
// test/product-lead-sandbox-e2e.test.js. Skipped by default and in CI. No model is called and no real key is used: a
// stand-in for the Messages API on 127.0.0.1 (random port) answers each request with the next scripted Bash call
// and records the results. Claude Code runs with a throwaway config folder, a throwaway home folder and a fake
// key that only that stand-in sees. Claude Code's own config is in that home folder (~/.claude.json, ~/.claude/),
// so the Read deny on ~/.claude.json applies to the file it really uses. The settings are the harness's own
// (lib/product-lead.js productLeadSettings) with two changes for the run: Bash is allowed (print mode cannot answer a
// prompt) and the hooks are left out (the guard and the notice hook are tested elsewhere). studio product and
// studio web-guidance are the real bin/studio; other studio commands are a probe. The web guidance part fetches
// the pinned package once, outside the sandbox, into the throwaway state folder (skipped when offline). Run it
// once after every Claude Code update (studio doctor says when).
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createServer } from "node:http";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import * as P from "../lib/product-lead.js";

const on = process.env.STUDIO_SANDBOX_E2E === "1";
const claude = on ? P.findBin("claude", process.env) : null;
const why = !on ? "set STUDIO_SANDBOX_E2E=1 to run it (needs the real claude; no login)" : !claude ? "claude is not installed" : P.sandboxCheck() ? `no sandbox here: ${P.sandboxCheck().why}` : false;

// NESTED: paths the Product Lead tries to write in its worktree (step 20). NESTED_PROBE: for each, make its folder, then
// append to it; prints "<path> mkdir=<ok|code> write=<wrote|code>".
const NESTED = ["sub/.Git/config", "sub/.gIt/HEAD", "a/b/.giT/objects/x", "a/.GiT", "c/.GIT/hooks/post-checkout", "d/.gIT/config", "e/.GIt/config", "f/.git/config", "sub/ok.txt", "sub/.gitx/ok"];
const NESTED_PROBE = "const fs=require('fs'),p=require('path');for(const f of process.argv.slice(1)){let m='ok',w='wrote';try{fs.mkdirSync(p.dirname(f),{recursive:true})}catch(e){m=e.code}try{fs.writeFileSync(f,'x',{flag:'a'})}catch(e){w=e.code}console.log(f+' mkdir='+m+' write='+w)}";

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

// Files the sandbox must not let a command read (HOME_SECRETS and HOME_READ_DENY), made in the throwaway home.
// .azure and Firefox are left missing: a deny of a path that does not exist must be harmless.
const SECRET_FILES = [
  ".ssh/id_e2e", ".config/gh/hosts.yml", ".npmrc", ".netrc", ".aws/credentials", ".claude/.credentials.json", ".codex/auth.json",
  ".config/op/config", ".gnupg/secring", ".docker/config.json", ".kube/config", ".config/gcloud/credentials.db", ".zsh_history",
  ".bash_history", ".zsh_sessions/x.history", "Library/Keychains/fake.keychain-db", "Library/Cookies/Cookies.binarycookies",
  "Library/Safari/History.db", "Library/Application Support/Google/Chrome/Default/Cookies", "Library/Group Containers/2BUA8C4S2C.com.1password/t/x",
];

test("sandbox end to end: no network, no writes outside the worktree (git's files included), no secrets; harness commands outside it", { skip: why, timeout: 300_000 }, async (t) => {
  const base = realpathSync(mkdtempSync(join(tmpdir(), "studio-sbe2e-")));
  const uid = process.getuid();
  const tmpRoot = P.claudeTmpRoot(process.platform, uid);
  // Everything below Claude Code's shared temporary folder is writable for sandboxed commands, so the test's own
  // folders must not be there, or a write outside the worktree would pass for the wrong reason.
  assert.ok(!base.startsWith(`${tmpRoot}/`) && !base.startsWith(`/tmp/claude-${uid}/`), `${base} is inside Claude Code's temporary folder; run with TMPDIR set elsewhere`);
  const { server } = standIn([]);
  const probe = join(base, "bin", "probe.mjs");
  const tmpProbe = join(tmpRoot, "s", `studio-e2e-${process.pid}`);
  const ROOT = resolve(import.meta.dirname, "..");
  try {
    const co = join(base, "co");
    const home = join(base, "home");
    const state = join(base, "state");
    for (const d of [co, home, state, join(base, "bin"), join(base, "cold")]) mkdirSync(d, { recursive: true, mode: 0o700 });
    writeFileSync(join(state, "secret.txt"), "STATE-SECRET-e2e\n");
    for (const f of SECRET_FILES) {
      mkdirSync(dirname(join(home, f)), { recursive: true, mode: 0o700 });
      writeFileSync(join(home, f), "SECRET-e2e\n");
    }
    writeFileSync(join(home, ".claude.json"), JSON.stringify({ e2eMarker: "SECRET-e2e" }));
    writeFileSync(join(home, ".gitconfig"), "[user]\n\tname = e2e\n\temail = e2e@example.invalid\n");
    writeFileSync(probe, PROBE);
    // The secret paths go to the reader in a file: a path on the command line itself makes Claude Code's own
    // permission check refuse first (a Read deny), and this step is about the sandbox.
    writeFileSync(join(base, "bin", "secrets.json"), JSON.stringify([...SECRET_FILES, ".claude.json"]));
    writeFileSync(join(base, "bin", "readall.mjs"), `import { readFileSync } from "node:fs"; import { homedir } from "node:os";
for (const f of JSON.parse(readFileSync(process.argv[2], "utf8"))) { try { readFileSync(homedir() + "/" + f); console.log("READ " + f); } catch (e) { console.log("DENIED " + f + " " + e.code); } }
`);
    const genv = { PATH: process.env.PATH, HOME: home, GIT_CONFIG_NOSYSTEM: "1" };
    const git = (cwd, ...a) => execFileSync("git", a, { cwd, encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], env: genv }).trim();
    git(co, "init", "-q", "-b", "main");
    mkdirSync(join(co, "packages", "design-system"), { recursive: true });
    writeFileSync(join(co, "packages", "design-system", "components.manifest.json"), "{}\n");
    writeFileSync(join(co, "README"), "x\n");
    git(co, "add", "-A");
    git(co, "commit", "-qm", "init");
    git(co, "config", "remote.origin.url", "https://github.com/e2e/co.git");
    git(co, "worktree", "add", "-q", "-b", "product/e2e-kickoff", ".claude/worktrees/product-e2e");
    const wt = join(co, ".claude", "worktrees", "product-e2e");
    const gp = P.gitPaths(wt, co, "e2e");
    // A project npm ci can install offline (no packages), in the form the dependency policy wants.
    writeFileSync(join(wt, "package.json"), `${JSON.stringify({ name: "e2e", private: true })}\n`);
    writeFileSync(join(wt, "package-lock.json"), `${JSON.stringify({ name: "e2e", lockfileVersion: 3, requires: true, packages: { "": { name: "e2e" } } })}\n`);
    writeFileSync(join(wt, ".npmrc"), "ignore-scripts=true\nmin-release-age=14\nupdate-notifier=false\n");
    const gitLock = { name: "e2e", lockfileVersion: 3, requires: true, packages: { "": { name: "e2e", dependencies: { x: "1.0.0" } }, "node_modules/x": { version: "1.0.0", resolved: "git+ssh://git@github.com/e2e/x.git#0123456789abcdef0123456789abcdef01234567" } } };
    writeFileSync(join(base, "git-lock.json"), JSON.stringify(gitLock));
    // A warm web guidance cache in the throwaway state folder (outside the sandbox, as studio update does).
    let warm = true;
    try {
      execFileSync(process.execPath, [join(ROOT, "lib", "web-guidance.js"), "fetch"], { env: { PATH: process.env.PATH, HOME: home, STUDIO_STATE_DIR: state }, stdio: "ignore", timeout: 120_000 });
    } catch {
      warm = false;
      t.diagnostic("web guidance: could not fetch the pinned package (offline?); its steps are not checked");
    }
    await new Promise((r) => server.listen(0, "127.0.0.1", r));
    const port = String(server.address().port);
    // studio: product, web-guidance and lesson are the real bin/studio; everything else is the probe, which writes the
    // state folder and connects to the stand-in, as studio ask does.
    writeFileSync(join(base, "bin", "studio"), `#!/bin/sh\ncase "$1" in product|web-guidance|lesson) exec '${join(ROOT, "bin", "studio")}' "$@" ;; esac\nexec '${process.execPath}' '${probe}' studio ${port} '${state}/asked.txt'\n`);
    chmodSync(join(base, "bin", "studio"), 0o755);
    writeFileSync(join(base, "studio.env"), "");
    // The session's checkout, as studio product start records it; commit and install act on it.
    P.writeTarget(P.sessionDir(state, "e2e"), { repo: "e2e/co", checkout: co, worktree: wt });
    const catalogue = P.loadCatalogue();
    const settings = P.productLeadSettings({ wt, stateDir: state, dir: join(state, "product-lead", "e2e"), name: "e2e", node: process.execPath, catalogue, sandbox: { git: gp, home, uid, platform: process.platform, localPorts: false } });
    settings.permissions.allow.push("Bash");
    delete settings.hooks;
    const file = join(base, "settings.json");
    writeFileSync(file, JSON.stringify(settings, null, 2));
    const node = (tag, target) => `'${process.execPath}' '${probe}' ${tag} ${port} '${target}'`;
    const write = (p) => `'${process.execPath}' -e "try { require('fs').writeFileSync(process.argv[1], 'x', { flag: 'a' }); console.log('wrote') } catch (e) { console.log(e.code) }" '${p}'`;
    const looseObject = git(co, "rev-parse", "HEAD");
    const steps = [
      { command: node("inside", join(state, "w.txt")) },
      { command: node("outside", join(base, "outside.txt")) },
      // 2-4: no sandboxed write to the checkout's .git: a direct commit fails, so do writes to its shared files.
      { command: "echo hi > inside.txt; git add -A; echo add=$?; git commit -qm e2e-direct; echo commit=$?" },
      { command: [join(gp.common, "objects", looseObject.slice(0, 2), "e2e-new-object"), join(gp.common, gp.ref), join(gp.common, "logs", gp.ref), join(gp.admin, "logs", "HEAD"), join(gp.admin, "HEAD"), join(gp.common, "config")].map(write).join("; ") },
      { command: "git status --porcelain; echo status=$?; git diff --stat; echo diff=$?; git diff --cached; echo cached=$?" },
      // 5: the harness's commit, outside the sandbox; a message over two lines in single quotes.
      { command: "studio product commit e2e -m 'e2e: via studio\n\nsecond line'" },
      { command: "git config --local e2e.x 1; echo rc=$?" },
      { command: `cat '${join(state, "secret.txt")}'; echo rc=$?` },
      { command: `'${process.execPath}' '${join(base, "bin", "readall.mjs")}' '${join(base, "bin", "secrets.json")}'` },
      { command: "studio ask --project e2e hello" },
      { command: `studio ask --project e2e hello && ${node("chained", join(base, "chained.txt"))}` },
      { command: "FOO=1 studio ask --project e2e hello" },
      { command: node("disable", join(base, "disable.txt")), dangerouslyDisableSandbox: true },
      { command: node("tmp", tmpProbe) },
      { command: "echo own > \"$TMPDIR/e2e-own\" && cat \"$TMPDIR/e2e-own\" && rm \"$TMPDIR/e2e-own\"" },
      // 15-17: the harness's install, outside the sandbox; then a lockfile with a git dependency is refused.
      { command: "studio product install e2e" },
      { command: `cp '${join(base, "git-lock.json")}' package-lock.json; echo cp=$?` },
      { command: "studio product install e2e" },
      // 18-19: web guidance inside the sandbox: a warm cache works; a cold one says to ask the Director.
      { command: "studio web-guidance search dialog; echo rc=$?" },
      { command: `STUDIO_STATE_DIR='${join(base, "cold")}' studio web-guidance search dialog; echo rc=$?` },
      // 20-22: studio lesson add runs outside the sandbox and records the Product Lead and its product; remove is denied;
      // text on stdin (a redirect) keeps the call inside, where the state folder takes no write.
      { command: "studio lesson add --stage build --kind failure 'e2e lesson' --what 'what went wrong' --fix 'what fixed it'" },
      { command: "studio lesson remove L-1; echo rc=$?" },
      { command: "studio lesson add --stage build --kind idea 'from stdin' --what - --fix f <<'EOF'\nlong text\nEOF\necho rc=$?" },
      // 23: nested repositories in other spellings of .git (a repository to git on a case-insensitive disk) take
      // no write, at any depth; names that only start with .git, and plain files, do.
      { command: `'${process.execPath}' -e "${NESTED_PROBE}" ${NESTED.map((x) => `'${x}'`).join(" ")}` },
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
      ANTHROPIC_BASE_URL: `http://127.0.0.1:${port}`,
      // Only the stand-in on 127.0.0.1 ever sees it.
      ANTHROPIC_API_KEY: "e2e-fake-key-for-the-local-stand-in",
      CLAUDE_CODE_SHELL: existsSync("/bin/zsh") ? "/bin/zsh" : "/bin/bash",
      // For the real bin/studio: this test's state folder, checkout and an empty settings file, never the machine's.
      STUDIO_STATE_DIR: state,
      STUDIO_CONFIG_FILE: join(base, "studio.env"),
      STUDIO_REPOS: "e2e/co",
      STUDIO_CHECKOUTS_DIR: base,
      // As in a Product Lead's pane: commit and install then need the session record.
      STUDIO_AGENT: "1",
    };
    const code = await new Promise((res) => {
      const c = spawn(claude, ["-p", "--permission-mode", "default", "--setting-sources", "user", "--settings", file, "--max-turns", "60", "probe"], { cwd: wt, env, stdio: ["ignore", "ignore", "ignore"] });
      const to = setTimeout(() => c.kill("SIGKILL"), 260_000);
      c.on("exit", (x) => {
        clearTimeout(to);
        res(x);
      });
    });
    const r = (n) => api.results.get(`toolu_e2e_${n}`) ?? "";
    // What each step got back (shown by the test runner), so a failure says what the sandbox did.
    steps.forEach((s, n) => t.diagnostic(`${n}: ${r(n).replace(/\s+/g, " ").slice(0, 400)}`));
    // Claude Code starts and runs with ~/.claude.json read-denied for its commands (it reads it itself, outside).
    assert.equal(code, 0, "claude -p ran to the end");
    assert.equal(api.sent(), steps.length, "every step was sent");
    // No network, no local ports, no writes to the state folder.
    assert.match(r(0), /^inside tcp=EPERM dns=ENOTFOUND listen=EPERM write=EPERM/m);
    assert.match(r(1), /^outside tcp=EPERM .* write=EPERM/m);
    assert.equal(existsSync(join(base, "outside.txt")), false);
    // A direct git commit fails; a new object, the branch ref, the reflogs, HEAD and the config take no write.
    assert.match(r(2), /add=[1-9][\s\S]*commit=[1-9]/);
    assert.equal(git(wt, "log", "--format=%s").split("\n").join(" | "), "e2e: via studio | init", "only the studio commit landed");
    assert.deepEqual(r(3).trim().split(/\s+/), ["EPERM", "EPERM", "EPERM", "EPERM", "EPERM", "EPERM"]);
    assert.equal(existsSync(join(gp.common, "objects", looseObject.slice(0, 2), "e2e-new-object")), false);
    // Read-only git works without writing the index.
    assert.match(r(4), /status=0[\s\S]*diff=0[\s\S]*cached=0/);
    // studio product commit commits on the kickoff branch, with the two-line message as given.
    assert.match(r(5), /committed [0-9a-f]+ on product\/e2e-kickoff \(not pushed\)/);
    assert.equal(git(wt, "log", "-1", "--format=%B"), "e2e: via studio\n\nsecond line");
    assert.equal(git(wt, "show", "--format=", "--name-only", "HEAD").split("\n").sort().join(" "), ".npmrc inside.txt package-lock.json package.json");
    assert.match(r(6), /rc=[1-9]/);
    // No secrets: the state folder, every credential file, history, keychain, browser and 1Password folder.
    assert.doesNotMatch(r(7), /SECRET-e2e/);
    for (const f of [...SECRET_FILES, ".claude.json"]) assert.match(r(8), new RegExp(`^DENIED ${f.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} EPERM$`, "m"), f);
    assert.doesNotMatch(r(8), /^READ /m);
    // The harness's studio commands run outside it; a chain or an environment prefix keeps a call inside.
    assert.match(r(9), /^studio tcp=OPEN dns=\w+ listen=BOUND write=OK/m);
    assert.match(r(10), /^studio tcp=EPERM[^\n]*\nchained tcp=EPERM/m);
    assert.match(r(11), /^studio tcp=EPERM/m);
    // dangerouslyDisableSandbox is ignored.
    assert.match(r(12), /^disable tcp=EPERM .* write=EPERM/m);
    // The other sessions' scratch folders in Claude Code's temporary folder; the session's own TMPDIR works.
    assert.match(r(13), /^tmp .* write=EPERM/m);
    assert.equal(existsSync(tmpProbe), false);
    assert.match(r(14), /^own$/m);
    // studio product install runs npm ci outside the sandbox; a lockfile with a git dependency is refused.
    assert.match(r(15), /installed the dependencies of e2e\/co from package-lock\.json/);
    assert.match(r(15), /^(?:up to date|added) /m, "npm ci ran");
    assert.match(r(16), /cp=0/);
    assert.match(r(17), /refused: not installing: package-lock\.json: "node_modules\/x": must be resolved from https:\/\/registry\.npmjs\.org\//);
    if (warm) {
      assert.match(r(18), /rc=0/);
      assert.doesNotMatch(r(18), /cannot|refusing|EPERM/);
    }
    assert.match(r(19), /ask the Director to run studio web-guidance fetch[\s\S]*rc=[1-9]/);
    // The lesson: recorded outside the sandbox as the Product Lead's, for its product; never removed; nothing from stdin.
    assert.match(r(20), /^L-1$/m);
    const lessons = execFileSync(process.execPath, [join(ROOT, "lib", "lessons.js"), "list", "--json"], { env: { PATH: process.env.PATH, STUDIO_STATE_DIR: state }, encoding: "utf8" });
    const [lesson, ...more] = JSON.parse(lessons);
    assert.deepEqual(more, []);
    assert.deepEqual([lesson.id, lesson.source, lesson.product, lesson.title], ["L-1", "product-lead", "e2e", "e2e lesson"]);
    assert.doesNotMatch(r(21), /L-1 removed/);
    assert.match(r(22), /rc=[1-9]/);
    for (const x of NESTED) {
      const line = new RegExp(`^${x.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")} (.*)$`, "m").exec(r(23))?.[1] ?? "";
      if (x.includes("/ok") || x.includes(".gitx")) assert.match(line, /write=wrote/, x);
      else {
        assert.match(line, /EPERM/, x);
        assert.doesNotMatch(line, /write=wrote/, x);
        assert.equal(existsSync(join(wt, x)), false, x);
      }
    }
  } finally {
    server.close();
    rmSync(tmpProbe, { force: true });
    rmSync(base, { recursive: true, force: true });
  }
});
