// Tests run inside agent sessions and CI, whose environment markers the terminal confirmation refuses
// (lib/tty-confirm.js). A test that drives a real confirmation starts its child without them.
import { agentMarkers } from "../lib/tty-confirm.js";

export function withoutAgentMarkers(env = process.env) {
  const out = { ...env };
  for (const k of agentMarkers(env)) delete out[k];
  return out;
}
