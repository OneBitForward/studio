// The claude command lines the harness builds never put a positional argument (a prompt) straight after an
// option that takes several values: Claude Code (2.1.352: --add-dir, --allowedTools, --betas, --disallowedTools,
// --file, --mcp-config, --tools) would read the prompt as one more value. A Product Lead started with the prompt
// after --mcp-config <file> died at once ("MCP config file not found: /product-lead <name>"). The prompt must come
// after "--", or after an option that takes exactly one value.
import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { claudeArgs } from "../lib/product-lead.js";
import { researchArgs } from "../lib/research.js";

const ROOT = resolve(import.meta.dirname, "..");
export const VARIADIC = ["--add-dir", "--allowedTools", "--allowed-tools", "--betas", "--disallowedTools", "--disallowed-tools", "--file", "--mcp-config", "--tools"];
const FLAGS = new Set(["-p", "--print", "--restricted", "--safe-mode", "--strict-mcp-config", "--disable-slash-commands", "--no-session-persistence", "--verbose"]);

// positionalAfterVariadic(argv) -> the first positional a variadic option would swallow, or null.
export function positionalAfterVariadic(argv) {
  let inVariadic = false;
  for (const a of argv) {
    if (a === "--") return null;
    if (a.startsWith("-")) {
      inVariadic = VARIADIC.includes(a.split("=")[0]) && !a.includes("=");
      if (FLAGS.has(a)) inVariadic = false;
      continue;
    }
    if (inVariadic === "value") return a;
    if (inVariadic === true) inVariadic = "value";
  }
  return null;
}

test("the rule itself: catches the broken Product Lead order, accepts -- and single-value options", () => {
  assert.equal(positionalAfterVariadic(["--strict-mcp-config", "--mcp-config", "/m.json", "/product-lead x"]), "/product-lead x");
  assert.equal(positionalAfterVariadic(["--tools", "Read", "--model", "m", "hi"]), null);
  assert.equal(positionalAfterVariadic(["--mcp-config", "/m.json", "--", "/product-lead x"]), null);
  assert.equal(positionalAfterVariadic(["--add-dir", "/a", "prompt"]), "prompt");
});

test("Product Lead launch (with and without Remote Control): the prompt follows --, last", () => {
  for (const remote of [false, true]) {
    const argv = claudeArgs("pantry", "/state/product-lead/pantry/settings.json", { remote });
    assert.equal(positionalAfterVariadic(argv), null, argv.join(" "));
    assert.deepEqual(argv.slice(-2), ["--", "/product-lead pantry"]);
  }
});

test("Market Analyst launch: no positional at all (the brief goes on stdin)", () => {
  const argv = researchArgs({ settingsFile: "/s.json", mcpFile: "/m.json", model: "opus", prompt: "system prompt" });
  assert.equal(positionalAfterVariadic(argv), null);
  assert.ok(argv.every((a, i) => a.startsWith("-") || argv[i - 1]?.startsWith("-")), "every value belongs to an option");
});

test("shell launch sites: the reviewers and the concierge pass no prompt as an argument", () => {
  const review = readFileSync(join(ROOT, "lib", "review.sh"), "utf8");
  // Both confined reviewers read the prompt from stdin (<"$prompt"), after --tools/--allowedTools.
  assert.equal((review.match(/--allowedTools "Read,Grep,Glob"/g) ?? []).length, 2);
  assert.equal((review.match(/<"\$prompt" >"\$out"/g) ?? []).length, 2);
  const channel = readFileSync(join(ROOT, "lib", "channel.sh"), "utf8");
  for (const fn of ["channel_claude_args", "channel_onboard_args"]) {
    const body = channel.slice(channel.indexOf(`${fn}() {`), channel.indexOf("\n}\n", channel.indexOf(`${fn}() {`)));
    const lines = body.split("\n").slice(2).map((l) => l.trim().replace(/ \\$/, "")).filter(Boolean);
    const argv = lines.flatMap((l) => (l.startsWith("--") ? l.split(/ (.*)/s).filter(Boolean) : [l]));
    assert.equal(positionalAfterVariadic(argv), null, fn);
    assert.ok(!argv.at(-1).startsWith("--tools"), fn);
  }
});
