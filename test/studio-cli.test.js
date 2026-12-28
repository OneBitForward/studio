import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync, readdirSync, lstatSync, readlinkSync, mkdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const studio = resolve("bin/studio");

function run(home, ...args) {
  return execFileSync(studio, args, {
    env: { ...process.env, STUDIO_CLAUDE_HOME: home },
    encoding: "utf8",
  });
}

const tmp = () => mkdtempSync(join(tmpdir(), "studio-test-"));

test("help lists all subcommands", () => {
  const out = run(tmp(), "help");
  for (const c of ["bootstrap", "update", "doctor", "link", "version", "help"]) {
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

test("settings.json is never touched", () => {
  const home = tmp();
  writeFileSync(join(home, "settings.json"), "{}");
  run(home, "link");
  assert.equal(readFileSync(join(home, "settings.json"), "utf8"), "{}");
});
