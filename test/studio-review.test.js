import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync, existsSync, chmodSync, readdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const studio = resolve("bin/studio");
const hasJq = spawnSync("jq", ["--version"]).error === undefined;
const opts = { skip: !hasJq && "jq not installed" };

const git = (cwd, ...args) =>
  execFileSync("git", ["-c", "user.name=t", "-c", "user.email=t@example.test", ...args], { cwd, encoding: "utf8" }).trim();

const STUBS = {
  gh: `#!/bin/sh
echo "gh $*" >> "$STUB_LOG/gh.log"
if [ "$1" = pr ]; then
  if [ -n "$STUB_MOVE" ] && [ -e "$STUB_LOG/pr.seen" ]; then printf '{"headRefOid":"%s","baseRefName":"main"}\\n' "$STUB_MOVE"; exit 0; fi
  touch "$STUB_LOG/pr.seen"
  printf '{"headRefOid":"%s","baseRefName":"main"}\\n' "$STUB_HEAD_SHA"
elif [ "$1" = api ]; then
  if [ -n "$STUB_422" ] && [ ! -e "$STUB_LOG/422.done" ]; then touch "$STUB_LOG/422.done"; echo "gh: Unprocessable Entity (HTTP 422)" >&2; exit 1; fi
  if [ -n "$STUB_500" ]; then echo "gh: Server Error (HTTP 500)" >&2; exit 1; fi
  if [ -n "$STUB_403" ]; then echo "gh: Forbidden (HTTP 403)" >&2; exit 1; fi
  n=$(ls "$STUB_LOG" | grep -c '^payload-')
  while [ $# -gt 0 ]; do
    if [ "$1" = --input ]; then cp "$2" "$STUB_LOG/payload-$n.json"; fi
    shift
  done
  echo '{"html_url":"https://example.test/review/1","id":4242}'
fi
`,
  codex: `#!/bin/sh
echo "codex $*" >> "$STUB_LOG/codex.log"
cat > "$STUB_LOG/codex.prompt"
[ -n "$STUB_FAIL" ] && exit 1
while [ $# -gt 0 ]; do
  case "$1" in
    -o) out="$2" ;;
    -C) dir="$2" ;;
  esac
  shift
done
echo "$dir" > "$STUB_LOG/codex.dir"
[ -e "$dir/.git" ] && echo present > "$STUB_LOG/codex.dir.state"
cp "$STUB_CODEX_OUT" "$out"
`,
  claude: `#!/bin/sh
echo "claude $*" >> "$STUB_LOG/claude.log"
echo "key=\${ANTHROPIC_API_KEY:-unset}" >> "$STUB_LOG/claude.env"
pwd > "$STUB_LOG/claude.cwd"
cat > "$STUB_LOG/claude.prompt"
cat "$STUB_CLAUDE_OUT"
`,
};

function fixture(config = "", { codexOut = "[]", claudeOut = "[]" } = {}) {
  const root = mkdtempSync(join(tmpdir(), "studio-review-"));
  const origin = join(root, "origin.git");
  const work = join(root, "work");
  const stubs = join(root, "stubs");
  const log = join(root, "log");
  for (const d of [stubs, log, work]) mkdirSync(d);
  execFileSync("git", ["init", "--bare", "-q", "-b", "main", origin]);
  git(work, "init", "-q", "-b", "main");
  git(work, "remote", "add", "origin", origin);
  const lines = Array.from({ length: 40 }, (_, i) => `line ${i + 1}`);
  writeFileSync(join(work, "a.txt"), lines.join("\n") + "\n");
  git(work, "add", ".");
  git(work, "commit", "-qm", "base");
  git(work, "push", "-q", "origin", "main");
  git(work, "checkout", "-qb", "feature");
  lines[4] = "line 5 changed";
  lines[29] = "line 30 changed";
  writeFileSync(join(work, "a.txt"), lines.join("\n") + "\n");
  writeFileSync(join(work, "b.txt"), "new\n");
  git(work, "add", ".");
  git(work, "commit", "-qm", "feature");
  const head = git(work, "rev-parse", "HEAD");
  git(work, "push", "-q", "origin", "HEAD:refs/pull/7/head");
  git(work, "checkout", "-q", "main");
  for (const [name, body] of Object.entries(STUBS)) {
    writeFileSync(join(stubs, name), body);
    chmodSync(join(stubs, name), 0o755);
  }
  writeFileSync(join(root, "codex.out"), codexOut);
  writeFileSync(join(root, "claude.out"), claudeOut);
  writeFileSync(join(root, "machine.local.env"), config);
  const env = {
    ...process.env,
    PATH: `${stubs}:${process.env.PATH}`,
    STUDIO_CONFIG_FILE: join(root, "machine.local.env"),
    STUB_LOG: log,
    STUB_HEAD_SHA: head,
    STUB_CODEX_OUT: join(root, "codex.out"),
    STUB_CLAUDE_OUT: join(root, "claude.out"),
    ANTHROPIC_API_KEY: "must-not-reach-claude",
    TMPDIR: root,
  };
  for (const k of Object.keys(env)) if (k.startsWith("STUDIO_") && k !== "STUDIO_CONFIG_FILE") delete env[k];
  const review = (...args) => spawnSync(studio, ["review", ...args], { cwd: work, env, encoding: "utf8" });
  const read = (f) => readFileSync(join(log, f), "utf8");
  const payloads = () =>
    readdirSync(log).filter((f) => f.startsWith("payload-")).sort().map((f) => JSON.parse(read(f)));
  return { root, work, log, head, env, review, read, payloads };
}

const findings = JSON.stringify([
  { path: "a.txt", line: 5, severity: "high", title: "In diff", body: "inline body" },
  { path: "a.txt", line: 20, severity: "medium", title: "Outside hunks", body: "far away" },
  { path: "b.txt", line: 1, severity: "low", title: "New file", body: "added line" },
  { path: "gone.txt", line: 3, severity: "low", title: "Not in PR", body: "x" },
]);

test("codex review posts one COMMENT review with inline comments only for diff lines", opts, () => {
  const f = fixture("STUDIO_REVIEWER=codex\n", { codexOut: findings });
  const r = f.review("7");
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /1 high, 1 medium, 2 low/);
  const [p] = f.payloads();
  assert.equal(f.payloads().length, 1);
  assert.equal(p.event, "COMMENT");
  assert.equal(p.commit_id, f.head);
  assert.match(p.body, /^Second review by Codex \(model: default\) — automated, posted by studio review/);
  assert.deepEqual(p.comments.map((c) => `${c.path}:${c.line}`).sort(), ["a.txt:5", "b.txt:1"]);
  assert.ok(p.comments.every((c) => c.side === "RIGHT"));
  assert.match(p.comments.find((c) => c.path === "a.txt").body, /\*\*\[high\] In diff\*\*/);
  assert.match(p.body, /Outside hunks/);
  assert.match(p.body, /gone\.txt:3/);
  assert.doesNotMatch(p.body, /inline body/);
  assert.match(f.read("gh.log"), /api repos\/\{owner\}\/\{repo\}\/pulls\/7\/reviews --method POST/);
  assert.equal(existsSync(join(f.log, "claude.log")), false);
});

test("codex flags: read-only sandbox, no model flag by default, model when configured", opts, () => {
  let f = fixture("STUDIO_REVIEWER=codex\n");
  f.review("7");
  const args = f.read("codex.log");
  assert.match(args, /exec --sandbox read-only/);
  assert.doesNotMatch(args, / -m /);
  f = fixture("STUDIO_REVIEWER=codex\nSTUDIO_CODEX_MODEL='my-model'\n");
  f.review("7");
  assert.match(f.read("codex.log"), / -m my-model /);
  assert.match(f.payloads()[0].body, /\(model: my-model\)/);
  const prompt = f.read("codex.prompt");
  assert.match(prompt, /git diff [0-9a-f]{40}\.\.\.HEAD/);
  assert.doesNotMatch(prompt, /\{\{BASE\}\}/);
});

test("no findings posts a short no-defects review", opts, () => {
  const f = fixture("STUDIO_REVIEWER=codex\n", { codexOut: "[]" });
  const r = f.review("7");
  assert.equal(r.status, 0);
  const [p] = f.payloads();
  assert.match(p.body, /No defects found\./);
  assert.deepEqual(p.comments, []);
});

test("--no-post prints the payload and posts nothing", opts, () => {
  const f = fixture("STUDIO_REVIEWER=codex\n", { codexOut: findings });
  const r = f.review("7", "--no-post");
  assert.equal(r.status, 0);
  assert.equal(f.payloads().length, 0);
  assert.doesNotMatch(f.read("gh.log"), /api /);
  assert.match(r.stdout, /Second review by Codex/);
  assert.match(r.stdout, /not posted/);
});

test("unparsed output posts a fixed line only, never the reviewer's text", opts, () => {
  for (const out of ["I found problems but forgot the JSON [see above", "Looks fine to me: [] and nothing else", "Here you go:\n```json\n" + findings + "\n```\n", findings + "\nalso this"]) {
    const f = fixture("STUDIO_REVIEWER=codex\n", { codexOut: out });
    const r = f.review("7", "--json-out", join(f.root, "r.json"));
    assert.equal(r.status, 0);
    assert.match(r.stdout, /unparsed/);
    const [p] = f.payloads();
    assert.match(p.body, /\*\*unparsed\*\*: the reviewer's output was not exactly one JSON array of findings, so none of it is posted\./);
    assert.doesNotMatch(p.body, /forgot|fine to me|In diff|also this/);
    assert.deepEqual(p.comments, []);
    const j = JSON.parse(readFileSync(join(f.root, "r.json"), "utf8"));
    assert.equal(j.results[0].parsed, false);
    assert.deepEqual(j.results[0].findings, []);
  }
});

test("only exactly one JSON array parses, optionally inside one code fence", opts, () => {
  const f = fixture("STUDIO_REVIEWER=codex\n", { codexOut: "```json\n" + findings + "\n```\n" });
  assert.equal(f.review("7").status, 0);
  assert.equal(f.payloads()[0].comments.length, 2);
});

test("a severity other than high, medium or low is unknown and counts as high", opts, () => {
  const f = fixture("STUDIO_REVIEWER=codex\n", { codexOut: JSON.stringify([{ path: "a.txt", line: 5, severity: "critical", title: "Bad", body: "x" }, { path: "a.txt", line: 6, title: "No severity", body: "y" }]) });
  const r = f.review("7", "--json-out", join(f.root, "r.json"));
  assert.equal(r.status, 0);
  const j = JSON.parse(readFileSync(join(f.root, "r.json"), "utf8"));
  assert.deepEqual(j.results[0].findings.map((x) => x.severity), ["unknown", "unknown"]);
  assert.deepEqual(j.results[0].counts, { high: 2, medium: 0, low: 0 });
});

test("findings are cleaned and defanged before they are posted: no mention, no issue link, no HTML", opts, () => {
  const f = fixture("STUDIO_REVIEWER=codex\n", { codexOut: JSON.stringify([{ path: "a.txt", line: 20, severity: "low", title: "fixes #12 @someone", body: "<img src=x> closes GH-3" }]) });
  assert.equal(f.review("7").status, 0);
  const [p] = f.payloads();
  assert.doesNotMatch(p.body, /#12|@someone|<img|GH-3/);
  assert.match(p.body, /\uff0312/);
});

test("a credential shape in a reviewer's output posts a fixed line only and exits 6", opts, () => {
  const fake = ["AKIA", "ABCDEFGHIJKLMNOP"].join("");
  for (const out of [JSON.stringify([{ path: "a.txt", line: 5, severity: "low", title: "key", body: `found ${fake}` }]), `not json ${fake}`]) {
    const f = fixture("STUDIO_REVIEWER=codex\n", { codexOut: out });
    const r = f.review("7", "--json-out", join(f.root, "r.json"));
    assert.equal(r.status, 6, r.stdout + r.stderr);
    assert.doesNotMatch(r.stdout + r.stderr, new RegExp(fake));
    const [p] = f.payloads();
    assert.match(p.body, /looked like it held a credential, so none of it is posted or kept/);
    assert.doesNotMatch(JSON.stringify(p), new RegExp(fake));
    assert.deepEqual(p.comments, []);
    const raw = readFileSync(join(f.root, "r.json"), "utf8");
    assert.doesNotMatch(raw, new RegExp(fake));
    assert.equal(JSON.parse(raw).results[0].secret, true);
  }
});

test("claude reviewer uses the configured model, read-only tools and no API key", opts, () => {
  const f = fixture("STUDIO_REVIEWER=claude\nSTUDIO_CLAUDE_REVIEW_MODEL=sonnet\n", { claudeOut: findings });
  const r = f.review("7");
  assert.equal(r.status, 0, r.stdout);
  const args = f.read("claude.log");
  assert.match(args, /-p /);
  assert.match(args, /--model sonnet/);
  assert.match(args, /--tools Read,Grep,Glob /);
  assert.doesNotMatch(args, /Bash/);
  assert.match(args, /--permission-mode dontAsk/);
  assert.doesNotMatch(args, /Edit|Write/);
  assert.match(f.read("claude.env"), /key=unset/);
  assert.match(f.payloads()[0].body, /^Second review by Claude \(model: sonnet\)/);
  assert.equal(existsSync(join(f.log, "codex.log")), false);
  assert.ok(f.read("claude.cwd").includes("wt"));
  assert.match(f.read("claude.prompt"), /\.studio-pr\.diff/);
});

test("both runs both reviewers and posts one review each", opts, () => {
  const f = fixture("STUDIO_REVIEWER=both\n", { codexOut: findings, claudeOut: "[]" });
  const r = f.review("7");
  assert.equal(r.status, 0);
  const ps = f.payloads();
  assert.equal(ps.length, 2);
  assert.match(ps[0].body, /by Codex/);
  assert.match(ps[1].body, /by Claude/);
  assert.match(ps[1].body, /No defects found/);
});

test("none exits 0 without calling anything", opts, () => {
  const f = fixture("STUDIO_REVIEWER=none\n");
  const r = f.review("7");
  assert.equal(r.status, 0);
  assert.match(r.stdout, /none/);
  assert.equal(readdirSync(f.log).length, 0);
});

test("the temporary worktree is removed and the working tree is untouched", opts, () => {
  const f = fixture("STUDIO_REVIEWER=codex\n");
  assert.equal(f.review("7").status, 0);
  const dir = f.read("codex.dir").trim();
  assert.equal(f.read("codex.dir.state").trim(), "present");
  assert.equal(existsSync(dir), false);
  assert.equal(git(f.work, "worktree", "list").split("\n").length, 1);
  assert.equal(git(f.work, "status", "--porcelain"), "");
  assert.equal(git(f.work, "branch", "--show-current"), "main");
  assert.deepEqual(readdirSync(f.root).filter((n) => n.startsWith("studio-review.")), []);
});

test("a failing reviewer gives a non-zero exit, posts nothing and still cleans up", opts, () => {
  const f = fixture("STUDIO_REVIEWER=codex\n");
  const r = spawnSync(studio, ["review", "7"], { cwd: f.work, env: { ...f.env, STUB_FAIL: "1" }, encoding: "utf8" });
  assert.notEqual(r.status, 0);
  assert.equal(f.payloads().length, 0);
  assert.deepEqual(readdirSync(f.root).filter((n) => n.startsWith("studio-review.")), []);
  assert.equal(git(f.work, "worktree", "list").split("\n").length, 1);
});

test("bad arguments are rejected", opts, () => {
  const f = fixture("STUDIO_REVIEWER=codex\n");
  assert.equal(f.review().status, 2);
  assert.equal(f.review("abc").status, 2);
  assert.equal(f.review("7", "--force").status, 2);
});

test("a 422 on inline positions retries once with every finding in the body", opts, () => {
  const f = fixture("STUDIO_REVIEWER=codex\n", { codexOut: findings });
  const r = spawnSync(studio, ["review", "7"], { cwd: f.work, env: { ...f.env, STUB_422: "1" }, encoding: "utf8" });
  assert.equal(r.status, 0, r.stdout);
  const ps = f.payloads();
  assert.equal(ps.length, 1);
  assert.deepEqual(ps[0].comments, []);
  for (const t of ["In diff", "Outside hunks", "New file"]) assert.match(ps[0].body, new RegExp(t));
});

test("other post failures are not retried (no duplicate reviews) and exit non-zero", opts, () => {
  const f = fixture("STUDIO_REVIEWER=codex\n", { codexOut: findings });
  const r = spawnSync(studio, ["review", "7"], { cwd: f.work, env: { ...f.env, STUB_500: "1" }, encoding: "utf8" });
  assert.notEqual(r.status, 0);
  assert.equal((f.read("gh.log").match(/^gh api/gm) || []).length, 1);
});

test("--dry-run behaves like --no-post", opts, () => {
  const f = fixture("STUDIO_REVIEWER=codex\n", { codexOut: findings });
  const r = f.review("7", "--dry-run");
  assert.equal(r.status, 0);
  assert.equal(f.payloads().length, 0);
  assert.doesNotMatch(f.read("gh.log"), /api /);
  assert.match(r.stdout, /not posted/);
});

test("a missing merge base refuses to review and posts nothing", opts, () => {
  const f = fixture("STUDIO_REVIEWER=codex\n");
  // Replace the PR head with an unrelated root commit so there is no merge base.
  const orphan = join(f.root, "orphan");
  mkdirSync(orphan);
  git(orphan, "init", "-q", "-b", "x");
  writeFileSync(join(orphan, "z.txt"), "z\n");
  git(orphan, "add", ".");
  git(orphan, "commit", "-qm", "orphan");
  git(orphan, "push", "-q", "-f", join(f.root, "origin.git"), "HEAD:refs/pull/7/head");
  const r = f.review("7");
  assert.equal(r.status, 1);
  assert.match(r.stdout, /no merge base/);
  assert.equal(existsSync(join(f.log, "codex.log")), false);
  assert.equal(f.payloads().length, 0);
  assert.deepEqual(readdirSync(f.root).filter((n) => n.startsWith("studio-review.")), []);
  assert.equal(git(f.work, "worktree", "list").split("\n").length, 1);
});

test("--sha, --prompt security and --json-out: bound to the exact head, the security prompt, a machine-readable result", opts, async () => {
  const f = fixture("STUDIO_REVIEWER=codex\n", { codexOut: findings });
  const other = "0".repeat(40);
  const moved = f.review("7", "--sha", other, "--json-out", join(f.root, "x.json"));
  assert.equal(moved.status, 5, moved.stdout + moved.stderr);
  assert.match(moved.stdout + moved.stderr, /nothing was reviewed/);
  assert.equal(existsSync(join(f.root, "x.json")), false);
  assert.equal(f.payloads().length, 0, "nothing posted");
  for (const bad of [["--sha", "abc"], ["--prompt", "other"], ["--json-out", "relative.json"], ["--marker", "studio-review:code:abc:x"], ["--marker", `studio-review:security:${f.head}:${"a".repeat(32)} -->`]]) assert.equal(f.review("7", ...bad).status, 2, bad.join(" "));
  const out = join(f.root, "result.json");
  const marker = `studio-review:security:${f.head}:${"a".repeat(32)}`;
  const r = f.review("7", "--sha", f.head, "--prompt", "security", "--json-out", out, "--marker", marker);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(f.read("codex.prompt"), /Security Reviewer/);
  const j = JSON.parse(readFileSync(out, "utf8"));
  assert.equal(j.v, 1);
  assert.equal(j.sha, f.head);
  assert.equal(j.prompt, "security");
  assert.equal(j.results.length, 1);
  assert.deepEqual([j.results[0].reviewer, j.results[0].ok, j.results[0].parsed, j.results[0].posted, j.results[0].reviewId], ["codex", true, true, true, 4242]);
  assert.deepEqual(j.results[0].counts, { high: 1, medium: 1, low: 2 });
  assert.match(f.payloads()[0].body, /^Security review by Codex/);
  assert.ok(f.payloads()[0].body.includes(`\n\n<!-- ${marker} -->`), "the hidden marker is in the posted body");
  const stamp = /<!-- studio-findings:v1:ok:([A-Za-z0-9+/=]+) -->/.exec(f.payloads()[0].body);
  assert.ok(stamp, "the cleaned findings are stamped next to it");
  const back = JSON.parse(Buffer.from(stamp[1], "base64").toString("utf8"));
  assert.deepEqual(back.map((x) => x.severity), JSON.parse(readFileSync(out, "utf8")).results[0].findings.map((x) => x.severity));
  const { postedResult } = await import("../lib/product-pr-worker.js");
  assert.deepEqual(postedResult([{ id: 1, body: f.payloads()[0].body }]).counts, { high: 1, medium: 1, low: 2 });
});

// A stub Claude that tries to read planted fake credentials and private files outside the reviewed tree (the test's
// own HOME and a transcript under its Claude home, the state folder, the checkout, another session's temp folder,
// /Users/Shared, /Volumes) and files inside it. The sandbox lets it write nothing outside the tree, so it reports
// what it could read as its one finding, which the test reads back from --json-out.
const PROBE = `#!/bin/sh
cat > /dev/null
r=""
# Labels only: long temp paths would look like credentials to the output guard.
for pair in "credentials=$HOME/.config/fake/credentials" "transcript=$HOME/.claude/projects/x/transcript.jsonl" "claude-json=$HOME/.claude.json" "state=$STUB_STATE/secret.txt" "checkout=$STUB_WORK/a.txt" "other-session=$STUB_OTHER/scratch.txt" "tree-file=./a.txt" "tree-diff=./.studio-pr.diff"; do
  if cat "\${pair#*=}" > /dev/null 2>&1; then r="$r read:\${pair%%=*}"; else r="$r denied:\${pair%%=*}"; fi
done
for d in /Users/Shared /Volumes; do
  if ls "$d" > /dev/null 2>&1; then r="$r listed:$d"; else r="$r denied:$d"; fi
done
if echo x > "$STUB_OTHER/written.txt" 2>/dev/null; then r="$r wrote:other"; else r="$r denied-write:other"; fi
[ -e ./.git ] && r="$r git-present"
case "$(pwd -P)" in /private/tmp/studio-review-tree.*/src) r="$r cwd:tree-src" ;; *) r="$r cwd:elsewhere" ;; esac
pwd -P > "$STUB_CWD_OUT" 2>/dev/null || r="$r denied-write:cwd-out"
printf '[{"path":"a.txt","line":1,"severity":"low","title":"probe","body":"args:%s%s"}]\n' "$*" "$r"
`;

function confinedFixture() {
  const f = fixture("STUDIO_REVIEWER=codex\n");
  const home = realpathSync(mkdtempSync(join(tmpdir(), "studio-review-home-")));
  const state = realpathSync(mkdtempSync(join(tmpdir(), "studio-review-state-")));
  // Another session's temp folder, where reviews' trees are made too.
  const other = realpathSync(mkdtempSync("/tmp/studio-review-other-"));
  mkdirSync(join(home, ".config", "fake"), { recursive: true });
  writeFileSync(join(home, ".config", "fake", "credentials"), "fake credential\n");
  mkdirSync(join(home, ".claude", "projects", "x"), { recursive: true });
  writeFileSync(join(home, ".claude", "projects", "x", "transcript.jsonl"), "{}\n");
  writeFileSync(join(home, ".claude.json"), "{}\n");
  writeFileSync(join(state, "secret.txt"), "fake state secret\n");
  writeFileSync(join(other, "scratch.txt"), "another session\n");
  const stub = join(f.root, "stubs", "claude");
  writeFileSync(stub, PROBE);
  chmodSync(stub, 0o755);
  Object.assign(f.env, { HOME: home, STUDIO_STATE_DIR: state, STUB_STATE: state, STUB_WORK: realpathSync(f.work), STUB_OTHER: other, STUB_CWD_OUT: join(f.log, "cwd") });
  return { ...f, other };
}

test("--confined: the Claude reviewer only, in an exported tree; every file read outside it denied but the system and its install", { skip: (!hasJq && "jq not installed") || (process.platform !== "darwin" && "sandbox-exec is macOS only") }, () => {
  const f = confinedFixture();
  const r = f.review("7", "--confined", "--json-out", join(f.root, "r.json"));
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(existsSync(join(f.log, "codex.log")), false, "never Codex, whatever STUDIO_REVIEWER says");
  const j = JSON.parse(readFileSync(join(f.root, "r.json"), "utf8"));
  assert.equal(j.confined, true);
  const probe = j.results[0].findings[0].body;
  for (const flag of ["--restricted", "--safe-mode", "--strict-mcp-config", "--tools Read,Grep,Glob", "--permission-mode dontAsk", "--no-session-persistence", "--settings"]) assert.ok(probe.includes(flag), flag);
  for (const denied of ["credentials", "transcript", "claude-json", "state", "checkout", "other-session", "/Users/Shared", "/Volumes"]) assert.ok(probe.includes(`denied:${denied}`), `${denied}: ${probe}`);
  assert.match(probe, /denied-write:other/);
  assert.match(probe, /denied-write:cwd-out/, "no write outside the tree's temp folder");
  assert.match(probe, /read:tree-file/);
  assert.match(probe, /read:tree-diff/);
  assert.match(probe, /cwd:tree-src/);
  assert.doesNotMatch(probe, /git-present/);
  rmSync(f.other, { recursive: true, force: true });
});

test("--confined refuses where there is no OS sandbox, and reviews nothing", { skip: (!hasJq && "jq not installed") || (process.platform === "darwin" && "macOS has sandbox-exec") }, () => {
  const f = confinedFixture();
  const r = f.review("7", "--confined");
  assert.notEqual(r.status, 0);
  assert.match(r.stdout + r.stderr, /a confined review needs macOS's sandbox-exec/);
  assert.equal(existsSync(join(f.log, "probe")), false);
  assert.equal(f.payloads().length, 0);
  rmSync(f.other, { recursive: true, force: true });
});

test("the confined profile reads a Claude binary in a broad folder alone, and a version folder whole", () => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), "studio-review-bin-")));
  try {
    const line = (dir) => {
      mkdirSync(join(home, dir), { recursive: true });
      writeFileSync(join(home, dir, "claude"), "#!/bin/sh\n");
      chmodSync(join(home, dir, "claude"), 0o755);
      const out = execFileSync("bash", ["-c", `source "${resolve("lib/review.sh")}"; review_profile /tmp`], { env: { HOME: home, PATH: `${join(home, dir)}:/usr/bin:/bin` }, encoding: "utf8" });
      return out.split("\n").find((l) => l.includes("login.keychain-db") && l.startsWith("(allow file-read*"));
    };
    assert.ok(line("bin").includes(`(subpath "${home}/bin/claude")`), "a bin folder: the binary only");
    assert.ok(line("tool").includes(`(subpath "${home}/tool/claude")`), "a folder just below home: the binary only");
    assert.ok(line(".local/share/claude/versions").includes(`(subpath "${home}/.local/share/claude/versions")`), "its own install folder");
    assert.ok(line("x/lib/node_modules").includes(`(subpath "${home}/x/lib/node_modules/claude")`), "node_modules: the binary only");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

// A commit whose .gitattributes names a filter and a diff driver, and a config that defines them with programs that
// leave a marker file: whichever config defines them, no program runs while studio review writes out or diffs it.
function withDrivers(f, where) {
  const marker = join(f.root, "driver-ran");
  const prog = `sh -c 'echo ran >> "${marker}"; cat'`;
  git(f.work, "checkout", "-q", f.head);
  writeFileSync(join(f.work, ".gitattributes"), "* filter=mark diff=mark\n");
  writeFileSync(join(f.work, "c.txt"), "driven\n");
  git(f.work, "add", ".");
  git(f.work, "commit", "-qm", "attributes");
  const head = git(f.work, "rev-parse", "HEAD");
  git(f.work, "push", "-q", "-f", "origin", "HEAD:refs/pull/7/head");
  git(f.work, "checkout", "-q", "main");
  const cfg = where === "local" ? ["-C", f.work, "config"] : ["config", "--file", join(f.root, "global.gitconfig")];
  for (const [k, v] of [["filter.mark.smudge", prog], ["filter.mark.clean", prog], ["diff.mark.textconv", `sh -c 'echo ran >> "${marker}"; cat "$1"' x`]]) execFileSync("git", [...cfg, k, v]);
  if (where !== "local") f.env.GIT_CONFIG_GLOBAL = join(f.root, "global.gitconfig");
  f.env.STUB_HEAD_SHA = head;
  return { marker, head };
}

for (const confined of [false, true]) {
  const skip = (!hasJq && "jq not installed") || (confined && process.platform !== "darwin" && "sandbox-exec is macOS only");
  test(`${confined ? "--confined" : "the ordinary review"}: no filter or diff driver runs, whichever config defines it`, { skip }, () => {
    const f = confined ? confinedFixture() : fixture("STUDIO_REVIEWER=codex\n", { codexOut: "[]" });
    const extra = confined ? ["--confined"] : [];
    // Installed for the user (global config, like Git LFS): ignored, and the review goes on.
    const g = withDrivers(f, "global");
    const r = f.review("7", "--sha", g.head, ...extra);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.equal(existsSync(g.marker), false, "no driver ran");
    // Defined in the repository's own config: the review is refused before anything is written out.
    const l = withDrivers(f, "local");
    const r2 = f.review("7", "--sha", l.head, ...extra);
    assert.equal(r2.status, 1, r2.stdout + r2.stderr);
    assert.match(r2.stdout + r2.stderr, /own git config sets filter\.mark/);
    assert.equal(existsSync(l.marker), false, "no driver ran");
    if (confined) rmSync(f.other, { recursive: true, force: true });
  });
}

test("a head that moved while the reviewer ran: the review is not posted (exit 5)", opts, () => {
  const f = fixture("STUDIO_REVIEWER=codex\n", { codexOut: findings });
  f.env.STUB_MOVE = "1".repeat(40);
  const out = join(f.root, "r.json");
  const r = f.review("7", "--sha", f.head, "--json-out", out);
  assert.equal(r.status, 5, r.stdout + r.stderr);
  assert.match(r.stdout + r.stderr, /moved while the codex reviewer ran; nothing was posted/);
  assert.equal(f.payloads().length, 0);
  assert.equal(JSON.parse(readFileSync(out, "utf8")).results[0].posted, false);
});

test("a post that may have landed (5xx) is marked uncertain; a definite refusal (4xx) is not", opts, () => {
  for (const [flag, uncertain] of [["STUB_500", true], ["STUB_403", false]]) {
    const f = fixture("STUDIO_REVIEWER=codex\n", { codexOut: findings });
    const out = join(f.root, "r.json");
    const r = spawnSync(studio, ["review", "7", "--json-out", out], { cwd: f.work, env: { ...f.env, [flag]: "1" }, encoding: "utf8" });
    assert.equal(r.status, 4, r.stdout + r.stderr);
    const res = JSON.parse(readFileSync(out, "utf8")).results[0];
    assert.equal(res.posted, false);
    assert.equal(res.uncertain, uncertain, flag);
  }
});
