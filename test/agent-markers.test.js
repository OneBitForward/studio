// Agent and CI markers (lib/agent-markers.js): which variables count, and the refusal line.
import { test } from "node:test";
import assert from "node:assert/strict";
import { AGENT_MARKERS, agentMarkers, agentRefusal } from "../lib/agent-markers.js";
import { withoutAgentMarkers } from "./agent-env.js";

test("agentMarkers: exact names and the CODEX_ prefix, set at all (even empty); nothing else", () => {
  assert.deepEqual(agentMarkers({}), []);
  assert.deepEqual(agentMarkers({ HOME: "/h", PATH: "/bin", CLAUDE_CONFIG_DIR: "/x", CODEX: "1", XCI: "1", CIRCLE: "1" }), []);
  assert.deepEqual(agentMarkers({ CI: "", CODEX_SANDBOX: "seatbelt", CLAUDECODE: "1", STUDIO_AGENT: "x", GITHUB_ACTIONS: "true", CLAUDE_CODE_ENTRYPOINT: "cli", U: undefined }), ["CI", "CLAUDECODE", "CLAUDE_CODE_ENTRYPOINT", "CODEX_SANDBOX", "GITHUB_ACTIONS", "STUDIO_AGENT"]);
  for (const m of AGENT_MARKERS) assert.deepEqual(agentMarkers({ [m]: "1" }), [m]);
  assert.deepEqual(agentMarkers(withoutAgentMarkers({ CI: "1", CODEX_HOME: "/c", KEEP: "1" })), []);
  assert.deepEqual(agentMarkers(null), []);
  assert.deepEqual(agentMarkers({ AI_AGENT: "x", CLAUDE_CODE_SSE_PORT: "1", CMUX_SOCKET: "x", TERM_PROGRAM: "cmux", CLAUDE_CONFIG_DIR: "/c" }), ["AI_AGENT", "CLAUDE_CODE_SSE_PORT"]);
});

test("agentRefusal: names the markers and says agents never do it; asks for no code", () => {
  const t = agentRefusal("Confirming", ["CI", "STUDIO_AGENT"]);
  assert.match(t, /^Confirming refused: this looks like an agent or CI session \(CI, STUDIO_AGENT set\)\./);
  assert.match(t, /agents must never do it/);
  assert.doesNotMatch(t, /code/i);
});
