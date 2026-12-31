import { test } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { withoutAgentMarkers } from "./agent-env.js";
import { AGENT_MARKERS, AGENT_MARKER_PREFIXES } from "../lib/agent-markers.js";

const studio = resolve("bin/studio");
const hasJq = spawnSync("jq", ["--version"]).error === undefined;

// setup(initial, extra): the Director at a terminal (no agent markers) unless extra adds some.
function setup(initial, extra = {}) {
  const dir = mkdtempSync(join(tmpdir(), "studio-config-"));
  const file = join(dir, "machine.local.env");
  if (initial !== undefined) writeFileSync(file, initial);
  const env = { ...withoutAgentMarkers(process.env), STUDIO_CONFIG_FILE: file };
  for (const k of Object.keys(env)) if (k.startsWith("STUDIO_") && k !== "STUDIO_CONFIG_FILE") delete env[k];
  Object.assign(env, extra);
  const cfg = (...args) => spawnSync(studio, ["config", ...args], { env, encoding: "utf8" });
  return { file, cfg };
}

const SCHEMA = readFileSync(resolve("config/schema.txt"), "utf8");
const CLI_ONLY = SCHEMA.split("\n").filter((l) => /^STUDIO_[A-Z0-9_]+;/.test(l) && l.endsWith(";cli-only")).map((l) => l.split(";")[0]);

test("cli-only keys: config set refuses in an agent or CI session, for every such key; other keys are unchanged", () => {
  assert.ok(CLI_ONLY.includes("STUDIO_PRODUCT_LEAD_REMOTE_CONTROL") && CLI_ONLY.includes("STUDIO_PRODUCT_LEAD_LOCAL_PORTS") && CLI_ONLY.includes("STUDIO_REVIEWER"));
  // A value the schema accepts for each key, so only the marker can refuse it.
  const valid = (key) => {
    const [, kind, def, allowed] = SCHEMA.split("\n").find((l) => l.startsWith(`${key};`)).split(";");
    if (kind === "enum") return allowed.split("|").find((v) => v !== "") ?? "";
    return def;
  };
  for (const marker of [{ CLAUDECODE: "1" }, { STUDIO_AGENT: "1" }, { CODEX_SANDBOX: "x" }, { CLAUDE_CODE_SSE_PORT: "1" }, { CI: "true" }, { GITHUB_ACTIONS: "" }]) {
    for (const key of CLI_ONLY) {
      const { file, cfg } = setup("", marker);
      const r = cfg("set", key, valid(key));
      assert.equal(r.status, 1, `${key} ${Object.keys(marker)}`);
      assert.match(r.stderr + r.stdout, new RegExp(`studio config set ${key} refused: this looks like an agent or CI session \\(${Object.keys(marker)[0]} set\\)\\. ${key} is cli-only: only the Director sets it, at a terminal\\.`));
      assert.equal(readFileSync(file, "utf8"), "", "nothing was written");
    }
    const { cfg } = setup("", marker);
    assert.equal(cfg("set", "STUDIO_CODEX_MODEL", "x").status, 0, "a key that is not cli-only is unchanged");
    assert.equal(cfg("get", "STUDIO_PRODUCT_LEAD_REMOTE_CONTROL").status, 0, "reading stays open");
  }
  // The Director at a terminal sets each of them.
  for (const key of CLI_ONLY) {
    const { cfg } = setup("");
    assert.equal(cfg("set", key, valid(key)).status, 0, key);
  }
  // The shell's marker list is lib/agent-markers.js's.
  const sh = readFileSync(resolve("lib/config.sh"), "utf8");
  assert.deepEqual(/^CONFIG_AGENT_MARKERS="([^"]*)"/m.exec(sh)[1].split(" "), [...AGENT_MARKERS]);
  assert.deepEqual(/^CONFIG_AGENT_PREFIXES="([^"]*)"/m.exec(sh)[1].split(" "), [...AGENT_MARKER_PREFIXES]);
  assert.match(readFileSync(resolve("docs/commands-and-settings.md"), "utf8"), /cli-only[^\n]*only the Director, at a terminal/);
});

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
  assert.equal(rows.length, 23);
  const channel = rows.find((x) => x.key === "STUDIO_CHANNEL");
  assert.equal(channel.value, "none");
  assert.equal(channel.default, "telegram");
  assert.deepEqual(channel.allowed, ["telegram", "none"]);
  assert.deepEqual(rows.find((x) => x.key === "STUDIO_SKIP_MODELS").allowed, ["", "1"]);
  assert.equal(rows.find((x) => x.key === "STUDIO_CODEX_MODEL").allowed, null);
  assert.equal(cfg("--json").status, 0);
});

test("renamed keys: an old STUDIO_PLANNER_* line is read as its STUDIO_PRODUCT_LEAD_* key; get and set take the old name; set writes the new name only", () => {
  const pairs = [["STUDIO_PRODUCT_LEAD_MAX_SESSIONS", "STUDIO_PLANNER_MAX_SESSIONS", "3"], ["STUDIO_PRODUCT_LEAD_LOCAL_PORTS", "STUDIO_PLANNER_LOCAL_PORTS", "on"], ["STUDIO_PRODUCT_LEAD_REMOTE_CONTROL", "STUDIO_PLANNER_REMOTE_CONTROL", "on"]];
  for (const [key, old, value] of pairs) {
    const other = key.endsWith("SESSIONS") ? "2" : "off";
    const { file, cfg } = setup(`STUDIO_CODEX_MODEL=x\n${old}=${value}\n`);
    assert.equal(cfg("get", key).stdout, `${value}\n`, `${old} in the file is ${key}`);
    assert.equal(cfg("get", old).stdout, `${value}\n`, `get ${old} is a hidden alias`);
    const list = cfg("list").stdout;
    assert.match(list, new RegExp(`^${key}\t${value}\t`, "m"), "list shows the new name with the old value");
    assert.doesNotMatch(list, /STUDIO_PLANNER_/, "the old name is never listed");
    assert.equal(cfg("set", old, other).status, 0);
    const text = readFileSync(file, "utf8");
    assert.doesNotMatch(text, new RegExp(`^${old}=`, "m"), "the old line is dropped");
    assert.match(text, new RegExp(`^${key}=${other}$`, "m"), "the new name is written");
    assert.match(text, /^STUDIO_CODEX_MODEL=x$/m, "other lines are kept");
    // The new name wins over a leftover old one.
    writeFileSync(file, `${old}=${value}\n${key}=${other}\n`);
    assert.equal(cfg("get", key).stdout, `${other}\n`);
  }
  // A cli-only key stays the Director's under its old name too.
  const { file, cfg } = setup("", { CLAUDECODE: "1" });
  const r = cfg("set", "STUDIO_PLANNER_LOCAL_PORTS", "on");
  assert.equal(r.status, 1);
  assert.match(r.stdout + r.stderr, /studio config set STUDIO_PRODUCT_LEAD_LOCAL_PORTS refused/);
  assert.equal(readFileSync(file, "utf8"), "");
  // studio product reads the old value through the alias (lib/product.sh passes the effective value on).
  const sh = readFileSync(resolve("lib/product.sh"), "utf8");
  for (const [key] of pairs) assert.match(sh, new RegExp(`${key}="\\$\\(config_${key.endsWith("REMOTE_CONTROL") ? "explicit" : "effective"} ${key}\\)"`));
});
