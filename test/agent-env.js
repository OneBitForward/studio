// Tests run inside agent sessions and CI, whose environment markers the Director's commands refuse
// (lib/agent-markers.js). A test that runs one of those commands as the Director starts it without them.
import { agentMarkers } from "../lib/agent-markers.js";

export function withoutAgentMarkers(env = process.env) {
  const out = { ...env };
  for (const k of agentMarkers(env)) delete out[k];
  return out;
}
