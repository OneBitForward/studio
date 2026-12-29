import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { cpSync, mkdtempSync, readFileSync, writeFileSync, readdirSync, lstatSync, readlinkSync, mkdirSync, symlinkSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const studio = resolve("bin/studio");

function run(home, ...args) {
  return execFileSync(studio, args, {
    env: { ...process.env, STUDIO_CLAUDE_HOME: home, STUDIO_CONFIG_FILE: join(home, "..", "no-such-machine.local.env") },
    encoding: "utf8",
  });
}

const tmp = () => mkdtempSync(join(tmpdir(), "studio-test-"));

test("help lists all subcommands", () => {
  const out = run(tmp(), "help");
  for (const c of ["bootstrap", "update", "doctor", "link", "config", "secrets", "dashboard", "review", "version", "help"]) {
    assert.match(out, new RegExp(`^  ${c}\\b`, "m"));
  }
});

test("link creates per-file symlinks and is idempotent", () => {
  const home = tmp();
  run(home, "link");
  const agent = join(home, "agents", "implementer-sonnet.md");
  assert.ok(lstatSync(agent).isSymbolicLink());
  assert.ok(readlinkSync(agent).endsWith("claude/agents/implementer-sonnet.md"));
  assert.ok(lstatSync(join(home, "agents")).isDirectory());
  assert.ok(!lstatSync(join(home, "agents")).isSymbolicLink());
  run(home, "link");
  assert.equal(readdirSync(join(home, "agents")).filter((f) => f.includes(".bak.")).length, 0);
});

test("link backs up existing files instead of destroying them", () => {
  const home = tmp();
  mkdirSync(join(home, "agents"), { recursive: true });
  const target = join(home, "agents", "security-gate.md");
  writeFileSync(target, "my own agent\n");
  run(home, "link");
  const backups = readdirSync(join(home, "agents")).filter((f) => f.startsWith("security-gate.md.bak."));
  assert.equal(backups.length, 1);
  assert.equal(readFileSync(join(home, "agents", backups[0]), "utf8"), "my own agent\n");
  assert.ok(lstatSync(target).isSymbolicLink());
});

test("CLAUDE.md import line is appended once and content is kept", () => {
  const home = tmp();
  writeFileSync(join(home, "CLAUDE.md"), "# Mine\nkeep this");
  run(home, "link");
  run(home, "link");
  const text = readFileSync(join(home, "CLAUDE.md"), "utf8");
  assert.ok(text.startsWith("# Mine\nkeep this\n"));
  assert.equal(text.split("\n").filter((l) => l === "@STUDIO.md").length, 1);
});

test("dry-run link changes nothing", () => {
  const home = tmp();
  const out = run(home, "link", "--dry-run");
  assert.match(out, /\[dry-run\]/);
  assert.deepEqual(readdirSync(home), []);
});

test("settings.json: link adds only the harness deny rules, keeps everything else, and is idempotent", () => {
  const home = tmp();
  const managed = JSON.parse(readFileSync(resolve("config/claude-permissions.json"), "utf8")).deny;
  const before = { model: "x", permissions: { allow: ["Read"], deny: ["WebFetch"], defaultMode: "default" }, hooks: {} };
  writeFileSync(join(home, "settings.json"), `${JSON.stringify(before, null, 2)}\n`);
  const out = run(home, "link");
  const after = JSON.parse(readFileSync(join(home, "settings.json"), "utf8"));
  assert.deepEqual(after, { ...before, permissions: { ...before.permissions, deny: ["WebFetch", ...managed] } });
  for (const r of managed) assert.ok(out.includes(`deny    ${r} (added to ${join(home, "settings.json")})`), r);
  const text = readFileSync(join(home, "settings.json"), "utf8");
  const again = run(home, "link");
  assert.match(again, /^ok {6}.*settings\.json has the \d+ harness deny rules$/m);
  assert.equal(readFileSync(join(home, "settings.json"), "utf8"), text, "a second link changes nothing");
  assert.equal(readdirSync(home).filter((f) => f.startsWith("settings.json.studio-backup-")).length, 1, "one backup, before the first change");
});

test("symlinked CLAUDE.md is left untouched with a warning", () => {
  const home = tmp();
  const real = join(tmp(), "real.md");
  writeFileSync(real, "# Real\n");
  symlinkSync(real, join(home, "CLAUDE.md"));
  const out = run(home, "link");
  assert.match(out, /WARN/);
  assert.equal(readFileSync(real, "utf8"), "# Real\n");
});

test("backups never overwrite an existing backup", () => {
  const home = tmp();
  mkdirSync(join(home, "agents"), { recursive: true });
  const target = join(home, "agents", "security-gate.md");
  writeFileSync(target, "one\n");
  run(home, "link");
  rmSync(target);
  writeFileSync(target, "two\n");
  run(home, "link");
  const backups = readdirSync(join(home, "agents")).filter((f) => f.startsWith("security-gate.md.bak."));
  assert.equal(backups.length, 2);
});

test("ollama config merge sets disable_ollama_cloud and keeps other keys", { skip: spawnSync("jq", ["--version"]).error !== undefined }, () => {
  const oh = tmp();
  writeFileSync(join(oh, "server.json"), '{"other": 1}');
  const env = { ...process.env, STUDIO_CLAUDE_HOME: tmp(), STUDIO_OLLAMA_HOME: oh };
  const out = execFileSync(studio, ["_ollama_config"], { env, encoding: "utf8" });
  assert.match(out, /disable_ollama_cloud/);
  assert.deepEqual(JSON.parse(readFileSync(join(oh, "server.json"), "utf8")), { other: 1, disable_ollama_cloud: true });
  execFileSync(studio, ["_ollama_config"], { env });
  assert.equal(JSON.parse(readFileSync(join(oh, "server.json"), "utf8")).other, 1);
});

test("model manifest lists the line-up and accepts tags with - . _ and :", () => {
  const models = run(tmp(), "_manifest_models").split("\n").filter(Boolean);
  assert.ok(models.includes("qwen3-coder:30b"));
  assert.ok(models.includes("qwen3:30b-a3b-instruct-2507-q4_K_M"));
  assert.ok(models.includes("qwen3-embedding:4b"));
  assert.ok(!models.includes("qwen3:8b"));
  assert.ok(!models.includes("qwen3:30b"));
  for (const m of models) assert.match(m, /^[A-Za-z0-9][A-Za-z0-9._:-]*$/);
});

test("manifest lines that are not plain model tags are skipped with a warning", () => {
  const repo = tmp();
  for (const d of ["bin", "lib", "models", "config"]) cpSync(resolve(d), join(repo, d), { recursive: true });
  writeFileSync(join(repo, "models", "manifest.txt"), "good:1.0_a-b\n--insecure\n*\n$(touch x)\nqwen3-embedding:4b # ok\n");
  const r = spawnSync(join(repo, "bin", "studio"), ["_manifest_models"], {
    env: { ...process.env, STUDIO_CLAUDE_HOME: tmp() },
    encoding: "utf8",
  });
  assert.equal(r.stdout, "good:1.0_a-b\nqwen3-embedding:4b\n");
  assert.match(r.stderr, /skipping invalid model name in manifest: --insecure/);
  assert.match(r.stderr, /: \*/);
});
