import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const studio = resolve("bin/studio");
const hasJq = spawnSync("jq", ["--version"]).error === undefined;

function setup(initial) {
  const dir = mkdtempSync(join(tmpdir(), "studio-config-"));
  const file = join(dir, "machine.local.env");
  if (initial !== undefined) writeFileSync(file, initial);
  const env = { ...process.env, STUDIO_CONFIG_FILE: file };
  for (const k of Object.keys(env)) if (k.startsWith("STUDIO_") && k !== "STUDIO_CONFIG_FILE") delete env[k];
  const cfg = (...args) => spawnSync(studio, ["config", ...args], { env, encoding: "utf8" });
  return { file, cfg };
}

test("list shows defaults when no file exists", () => {
  const { cfg } = setup();
  const r = cfg();
  assert.equal(r.status, 0);
  const rows = Object.fromEntries(r.stdout.trim().split("\n").map((l) => [l.split("\t")[0], l.split("\t")]));
  assert.equal(rows.STUDIO_REVIEWER[1], "codex");
  assert.equal(rows.STUDIO_REVIEWER[2], "codex");
  assert.equal(rows.STUDIO_REVIEWER[3], "codex|claude|both|none");
  assert.equal(rows.STUDIO_CLAUDE_REVIEW_MODEL[1], "opus");
  assert.equal(rows.STUDIO_SECRETS[1], "1password-service-account");
  assert.equal(rows.STUDIO_CHANNEL[1], "telegram");
  assert.equal(rows.STUDIO_SKIP_MODELS[1], "");
  assert.equal(rows.STUDIO_CLAUDE_HOME[1], "~/.claude");
  assert.equal(rows.STUDIO_CODEX_MODEL[1], "");
});

test("set creates the file and get round-trips", () => {
  const { file, cfg } = setup();
  assert.equal(cfg("set", "STUDIO_REVIEWER", "both").status, 0);
  assert.ok(existsSync(file));
  assert.equal(cfg("get", "STUDIO_REVIEWER").stdout, "both\n");
  assert.equal(cfg("set", "STUDIO_CODEX_MODEL", "my model").status, 0);
  assert.equal(cfg("get", "STUDIO_CODEX_MODEL").stdout, "my model\n");
  assert.equal(cfg("set", "STUDIO_SKIP_MODELS", "1").status, 0);
  assert.equal(cfg("set", "STUDIO_SKIP_MODELS", "").status, 0);
  assert.equal(cfg("get", "STUDIO_SKIP_MODELS").stdout, "\n");
});

test("invalid key and invalid values are rejected and write nothing", () => {
  const { file, cfg } = setup("# keep\n");
  for (const args of [
    ["STUDIO_NOPE", "x"],
    ["OP_SERVICE_ACCOUNT_TOKEN", "secret"],
    ["STUDIO_REVIEWER", "gpt"],
    ["STUDIO_CLAUDE_REVIEW_MODEL", "haiku"],
    ["STUDIO_SKIP_MODELS", "2"],
    ["STUDIO_REVIEWER", "codex|claude"],
    ["STUDIO_CLAUDE_HOME", "~/My Studio"],
    ["STUDIO_CLAUDE_HOME", "relative/dir"],
    ["STUDIO_CODEX_MODEL", "it's"],
    ["STUDIO_CODEX_MODEL", "a\nb"],
  ]) {
    const r = cfg("set", ...args);
    assert.equal(r.status, 2, args.join(" "));
  }
  assert.equal(cfg("get", "NOPE").status, 2);
  assert.equal(cfg("set", "STUDIO_REVIEWER").status, 2);
  assert.equal(readFileSync(file, "utf8"), "# keep\n");
});

test("set preserves comments and unrelated lines and replaces in place", () => {
  const start = "# my machine\nFOO=bar\nSTUDIO_REVIEWER=codex\n\n# tail comment\nBAZ='a b'";
  const { file, cfg } = setup(start);
  assert.equal(cfg("set", "STUDIO_REVIEWER", "claude").status, 0);
  assert.equal(readFileSync(file, "utf8"), "# my machine\nFOO=bar\nSTUDIO_REVIEWER=claude\n\n# tail comment\nBAZ='a b'\n");
  cfg("set", "STUDIO_CHANNEL", "none");
  const text = readFileSync(file, "utf8");
  assert.ok(text.endsWith("BAZ='a b'\nSTUDIO_CHANNEL=none\n"));
  const before = text;
  cfg("set", "STUDIO_CHANNEL", "none");
  assert.equal(readFileSync(file, "utf8"), before);
});

test("values from the file are the effective values", () => {
  const { cfg } = setup("STUDIO_REVIEWER=none\nSTUDIO_CODEX_MODEL='x y'\n");
  assert.equal(cfg("get", "STUDIO_REVIEWER").stdout, "none\n");
  assert.equal(cfg("get", "STUDIO_CODEX_MODEL").stdout, "x y\n");
});

test("--json is valid and matches the schema", { skip: !hasJq }, () => {
  const { cfg } = setup("STUDIO_CHANNEL=none\n");
  const r = cfg("list", "--json");
  assert.equal(r.status, 0);
  const rows = JSON.parse(r.stdout);
  assert.equal(rows.length, 15);
  const channel = rows.find((x) => x.key === "STUDIO_CHANNEL");
  assert.equal(channel.value, "none");
  assert.equal(channel.default, "telegram");
  assert.deepEqual(channel.allowed, ["telegram", "none"]);
  assert.deepEqual(rows.find((x) => x.key === "STUDIO_SKIP_MODELS").allowed, ["", "1"]);
  assert.equal(rows.find((x) => x.key === "STUDIO_CODEX_MODEL").allowed, null);
  assert.equal(cfg("--json").status, 0);
});
