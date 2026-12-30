// Agent and CI markers: the environment variables that say a command runs in an agent's or CI's session.
// `studio confirm`, `studio answer set` (dashboard tier) and `studio questions withdraw` refuse to run when
// one is set, because those are the Director's actions and agents never take them. Node built-ins only.
//
// What this is (docs/threat-model.md): accident protection. It stops an agent, steered by its task or by
// prompt-injected content, from running these commands by mistake. It is not a boundary against a same-user
// process that sets out to forge the Director's actions (one that scrubs its environment or writes the state
// files); that is out of scope by the Director's decision. There is no confirmation code: the Director just
// runs the command.

import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

// Exact names, and prefixes, of environment variables that mark an agent session or CI.
// CLAUDECODE and CLAUDE_CODE_*: Claude Code's shells. CODEX_*: Codex. AI_AGENT: the generic agent marker.
// STUDIO_AGENT: set to 1 by the harness when it starts the second reviewer (lib/review.sh). CI and
// GITHUB_ACTIONS: continuous integration.
export const AGENT_MARKERS = Object.freeze(["CLAUDECODE", "CLAUDE_CODE_ENTRYPOINT", "AI_AGENT", "STUDIO_AGENT", "CI", "GITHUB_ACTIONS"]);
export const AGENT_MARKER_PREFIXES = Object.freeze(["CODEX_", "CLAUDE_CODE_"]);

// agentMarkers ENV: the marker variables present (set at all, even empty), sorted.
export function agentMarkers(env = process.env) {
  const found = [];
  for (const k of Object.keys(env ?? {})) {
    if (env[k] === undefined) continue;
    if (AGENT_MARKERS.includes(k) || AGENT_MARKER_PREFIXES.some((p) => k.startsWith(p))) found.push(k);
  }
  return found.sort();
}

// agentRefusal WHAT MARKERS: the one line that says why nothing was done.
export function agentRefusal(what, markers) {
  return `${what} refused: this looks like an agent or CI session (${markers.join(", ")} set). Only the Director does this, in their own terminal or in the Console; agents must never do it.`;
}

// node lib/agent-markers.js refuse "WHAT": exit 1 with the refusal line on stderr when a marker is set, else
// exit 0 silently. For the shell commands that are the Director's own (studio console install|uninstall|stop).
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [cmd, what, ...rest] = process.argv.slice(2);
  if (cmd !== "refuse" || !what || rest.length) {
    process.stderr.write('usage: node lib/agent-markers.js refuse "WHAT"\n');
    process.exit(2);
  }
  const found = agentMarkers();
  if (found.length) {
    process.stderr.write(`${agentRefusal(what, found)}\n`);
    process.exit(1);
  }
}
