// The environments studio product pr gives the programs it starts: one allowlist per kind of child, never a token,
// an API key, an agent marker or a session variable of the caller. A leaf module (no imports).
//
// Credentials that live in files rather than variables (gh's hosts.yml, Claude's and Codex's logins) are reached
// only by the child that needs them, through HOME: gh (the worker's GitHub calls) and the reviewers (their own
// subscription login). A confined reviewer (lib/review.sh --confined) is denied every other file in the home folder.

const BASE = ["PATH", "HOME", "USER", "LOGNAME", "TMPDIR", "LANG", "LC_ALL", "LC_CTYPE"];
const DESKTOP = ["XDG_CONFIG_HOME", "XDG_DATA_HOME", "XDG_STATE_HOME", "XDG_RUNTIME_DIR", "DBUS_SESSION_BUS_ADDRESS"];
const STUDIO = ["STUDIO_CONFIG_FILE", "STUDIO_STATE_DIR", "STUDIO_OS", "STUDIO_CLAUDE_HOME"];

export const ENV_LISTS = Object.freeze({
  // gh, as the worker runs it (lib/github-pr.js makeSend, lib/repos.js makeGh): its own login, no GH_TOKEN.
  gh: Object.freeze([...BASE, ...DESKTOP, "GH_CONFIG_DIR"]),
  // The detached worker (lib/product-pr-worker.js): what it and its children need, nothing of the session.
  worker: Object.freeze([...BASE, ...DESKTOP, ...STUDIO, "STUDIO_SECRETS_MAP", "STUDIO_TEST_MODE", "STUDIO_REPOS", "CLAUDE_CONFIG_DIR", "CODEX_HOME", "GH_CONFIG_DIR", "STUDIO_REVIEWER", "STUDIO_CODEX_MODEL", "STUDIO_CLAUDE_REVIEW_MODEL"]),
  // studio review, as the worker runs it.
  review: Object.freeze([...BASE, ...DESKTOP, ...STUDIO, "CLAUDE_CONFIG_DIR", "CODEX_HOME", "GH_CONFIG_DIR", "STUDIO_REVIEWER", "STUDIO_CODEX_MODEL", "STUDIO_CLAUDE_REVIEW_MODEL"]),
  // studio ask and studio notify, as the worker runs them.
  notify: Object.freeze([...BASE, "XDG_RUNTIME_DIR", "DBUS_SESSION_BUS_ADDRESS", ...STUDIO, "STUDIO_SECRETS_MAP", "STUDIO_TEST_MODE"]),
});

/** childEnv(kind, env) -> the variables of ENV_LISTS[kind] that env holds as plain, bounded strings. */
export function childEnv(kind, env = process.env) {
  const keys = ENV_LISTS[kind];
  if (!keys) throw new Error(`no environment list ${kind}`);
  const out = {};
  for (const k of keys) if (typeof env[k] === "string" && env[k].length <= 4096 && !/[\u0000-\u001f]/.test(env[k])) out[k] = env[k];
  return out;
}
