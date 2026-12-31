// The agent launches the harness builds, run with the real Claude Code binary against a local stand-in API
// (selftest/launch-checks.js): no sign-in, no network, no subscription use. Part of the normal suite wherever claude
// is installed; skipped, with the reason, where it is not (CI). A stub claude cannot show how Claude Code parses an
// argument list: the Product Lead's prompt once went to a variadic --mcp-config and the session died at start,
// with every unit test green. The control (the order before the fix) must fail, so the check can fail.
import { test } from "node:test";
import assert from "node:assert/strict";
import { findBin, sandboxCheck } from "../lib/product-lead.js";
import { productLeadLaunch, researchLaunch, reviewerLaunch } from "../selftest/launch-checks.js";

const claude = findBin("claude", { PATH: process.env.PATH ?? "" });
const noSandbox = sandboxCheck();
const skip = !claude ? "claude is not installed here (as in CI); studio selftest product-flow runs this on the Director's machine" : noSandbox ? `Claude Code's sandbox cannot start here (${noSandbox.why}); the Product Lead settings require it` : false;

test("real claude: the Product Lead launch (claudeArgs with -p in front) is accepted; the old order is refused", { skip, timeout: 300_000 }, async (t) => {
  const pinned = await productLeadLaunch({ claude });
  t.diagnostic(pinned.detail);
  assert.ok(pinned.ok, pinned.detail);
  const old = await productLeadLaunch({ claude, order: "without --" });
  t.diagnostic(old.detail);
  assert.equal(old.ok, false, "the order before the fix must fail, or this check proves nothing");
  assert.match(old.stderr, /MCP config/i);
});

test("real claude: the Market Analyst launch (researchArgs) is accepted and its init event is what runSession requires", { skip, timeout: 200_000 }, async (t) => {
  const r = await researchLaunch({ claude });
  t.diagnostic(r.detail);
  assert.ok(r.ok, r.detail);
});

test("real claude: the confined reviewer's launch is accepted under its sandbox-exec profile", { skip: skip || (process.platform !== "darwin" ? "the confined reviewer runs on macOS only" : false), timeout: 200_000 }, async (t) => {
  const r = await reviewerLaunch({ claude });
  t.diagnostic(r.detail ?? r.skipped);
  assert.ok(r.ok, r.detail);
});
