// The terminal confirmation the Director gives for what no agent may do: a dashboard-tier answer
// (`studio answer set`) and a Director confirmation (`studio confirm`). Node built-ins only.
//
// The prompt and a random challenge are written ONLY to the controlling terminal (/dev/tty) and the
// answer is read ONLY from it, never from stdin or stdout, so the challenge cannot be piped in or
// captured from the command's output. The command refuses when there is no controlling terminal and
// when the environment carries an agent or CI marker (agentMarkers), so a session started by an agent
// is refused before anything is asked.
//
// What this is, honestly: on a machine where agents run as the same user, it stops accidents, not a
// determined process (one that drives a pseudo-terminal, scrubs its environment or writes the state
// files directly). The working agreement that agents never do this is what holds, until approvals
// are signed with a passkey.
import { closeSync, openSync, readSync, writeSync } from "node:fs";
import { randomInt } from "node:crypto";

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

// No 0/O, 1/I/L: easy to read and type.
export const CHALLENGE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
export const CHALLENGE_LENGTH = 6;

export function makeChallenge(pick = randomInt) {
  let s = "";
  for (let i = 0; i < CHALLENGE_LENGTH; i++) s += CHALLENGE_ALPHABET[pick(CHALLENGE_ALPHABET.length)];
  return s;
}

function sleepSeconds(s) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, s * 1000);
}

// openTerminal: the controlling terminal, opened in blocking mode. Reading /dev/tty (not fd 0) works
// whatever stdin is, and does not hit EAGAIN on a non-blocking stdin. Returns null when the process has
// no controlling terminal. The path is fixed; `open` is replaceable only to test the read loop.
export function openTerminal(open = openSync) {
  let fd;
  try {
    fd = open("/dev/tty", "r+");
  } catch {
    return null;
  }
  return {
    write: (text) => writeSync(fd, text),
    readLine: (max = 128) => {
      const buf = Buffer.alloc(1);
      let line = "";
      while (line.length < max) {
        let n;
        try {
          n = readSync(fd, buf, 0, 1, null);
        } catch (e) {
          if (e.code === "EAGAIN") {
            sleepSeconds(0.05);
            continue;
          }
          throw e;
        }
        if (n <= 0) break;
        const c = buf.toString("utf8", 0, n);
        if (c === "\n" || c === "\r") break;
        line += c;
      }
      return line;
    },
    close: () => closeSync(fd),
  };
}

// confirmOnTty {env, openTerminal, text, pick}: show TEXT on the terminal, then ask for a fresh random
// challenge. Returns {ok: true} or {ok: false, reason: "agent" | "no-tty" | "mismatch", markers}.
// Typing is case-insensitive and surrounding spaces are ignored. With CHOICES (a walk-through of several
// checks) "s" skips this one (reason "skip") and "q" stops the walk (reason "quit"); the code is 6 characters,
// so neither can be mistaken for it.
export function confirmOnTty({ env = process.env, openTerminal: open = () => openTerminal(), text, pick, choices = false } = {}) {
  const markers = agentMarkers(env);
  if (markers.length) return { ok: false, reason: "agent", markers };
  const term = open();
  if (!term) return { ok: false, reason: "no-tty", markers };
  const challenge = makeChallenge(pick);
  try {
    term.write(choices
      ? `${text}\nType ${challenge} to confirm, s to skip this check, q to stop (anything else skips this check): `
      : `${text}\nType ${challenge} to confirm (anything else cancels): `);
    const typed = String(term.readLine() ?? "").trim().toUpperCase();
    if (choices && typed === "S") {
      term.write("Skipped.\n");
      return { ok: false, reason: "skip", markers };
    }
    if (choices && typed === "Q") {
      term.write("Stopped.\n");
      return { ok: false, reason: "quit", markers };
    }
    if (typed !== challenge) {
      term.write("Not confirmed.\n");
      return { ok: false, reason: "mismatch", markers };
    }
    return { ok: true, markers };
  } finally {
    term.close();
  }
}

// refusalText RESULT WHAT: one line that says why nothing was done.
export function refusalText(r, what) {
  if (r.reason === "agent") return `${what} refused: this looks like an agent or CI session (${r.markers.join(", ")} set). Only the Director, in their own terminal, can do this; agents must never do it.`;
  if (r.reason === "no-tty") return `${what} refused: there is no terminal to confirm on. Run it yourself in a terminal; the confirmation is read from the terminal only, never from a pipe.`;
  return `${what} not confirmed: the code typed did not match. Nothing was changed.`;
}
