// The shared terminal confirmation (lib/tty-confirm.js): agent and CI markers, the random code, refusals.
import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, openSync, writeFileSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AGENT_MARKERS, CHALLENGE_ALPHABET, CHALLENGE_LENGTH, agentMarkers, confirmOnTty, makeChallenge, openTerminal, refusalText } from "../lib/tty-confirm.js";
import { withoutAgentMarkers } from "./tty-env.js";

const term = (line) => {
  const t = { written: [], closed: 0 };
  t.open = () => ({ write: (s) => t.written.push(s), readLine: () => line, close: () => t.closed++ });
  return t;
};

test("agentMarkers: exact names and the CODEX_ prefix, set at all (even empty); nothing else", () => {
  assert.deepEqual(agentMarkers({}), []);
  assert.deepEqual(agentMarkers({ HOME: "/h", PATH: "/bin", CLAUDE_CONFIG_DIR: "/x", CODEX: "1", XCI: "1", CIRCLE: "1" }), []);
  assert.deepEqual(agentMarkers({ CI: "", CODEX_SANDBOX: "seatbelt", CLAUDECODE: "1", STUDIO_AGENT: "x", GITHUB_ACTIONS: "true", CLAUDE_CODE_ENTRYPOINT: "cli", U: undefined }), ["CI", "CLAUDECODE", "CLAUDE_CODE_ENTRYPOINT", "CODEX_SANDBOX", "GITHUB_ACTIONS", "STUDIO_AGENT"]);
  for (const m of AGENT_MARKERS) assert.deepEqual(agentMarkers({ [m]: "1" }), [m]);
  assert.deepEqual(agentMarkers(withoutAgentMarkers({ CI: "1", CODEX_HOME: "/c", KEEP: "1" })), []);
  assert.deepEqual(agentMarkers(null), []);
  assert.deepEqual(agentMarkers({ AI_AGENT: "x", CLAUDE_CODE_SSE_PORT: "1", CMUX_SOCKET: "x", TERM_PROGRAM: "cmux", CLAUDE_CONFIG_DIR: "/c" }), ["AI_AGENT", "CLAUDE_CODE_SSE_PORT"]);
});

test("makeChallenge: six characters from the unambiguous alphabet, from the random source", () => {
  assert.equal(makeChallenge(() => 0), "AAAAAA");
  assert.equal(makeChallenge((n) => n - 1), "999999");
  const seen = new Set();
  for (let i = 0; i < 200; i++) {
    const c = makeChallenge();
    assert.equal(c.length, CHALLENGE_LENGTH);
    for (const ch of c) assert.ok(CHALLENGE_ALPHABET.includes(ch), ch);
    seen.add(c);
  }
  assert.ok(seen.size > 190, "random, not fixed");
  for (const ch of "01OIL") assert.ok(!CHALLENGE_ALPHABET.includes(ch));
});

test("confirmOnTty: agent markers refuse before the terminal is opened", () => {
  let opened = false;
  const r = confirmOnTty({ env: { CLAUDECODE: "1" }, openTerminal: () => { opened = true; return null; }, text: "x" });
  assert.deepEqual(r, { ok: false, reason: "agent", markers: ["CLAUDECODE"] });
  assert.equal(opened, false);
  assert.match(refusalText(r, "Confirming"), /^Confirming refused: this looks like an agent or CI session \(CLAUDECODE set\)/);
});

test("confirmOnTty: no terminal refuses; a wrong code refuses; the right code (any case, spaces) confirms; always closed", () => {
  const none = confirmOnTty({ env: {}, openTerminal: () => null, text: "x" });
  assert.equal(none.reason, "no-tty");
  assert.match(refusalText(none, "X"), /no terminal to confirm on/);
  const bad = term("ABCDEF");
  const r1 = confirmOnTty({ env: {}, openTerminal: bad.open, text: "The text", pick: () => 1 });
  assert.equal(r1.reason, "mismatch");
  assert.equal(bad.written.join(""), "The text\nType BBBBBB to confirm (anything else cancels): Not confirmed.\n");
  assert.equal(bad.closed, 1);
  assert.match(refusalText(r1, "X"), /did not match. Nothing was changed/);
  const empty = term(undefined);
  assert.equal(confirmOnTty({ env: {}, openTerminal: empty.open, text: "t", pick: () => 1 }).reason, "mismatch");
  const good = term("  bbbbbb ");
  assert.deepEqual(confirmOnTty({ env: {}, openTerminal: good.open, text: "t", pick: () => 1 }), { ok: true, markers: [] });
  assert.equal(good.closed, 1);
  // A reader that throws still closes the terminal.
  const boom = { closed: 0 };
  assert.throws(() => confirmOnTty({ env: {}, openTerminal: () => ({ write: () => {}, readLine: () => { throw new Error("EIO"); }, close: () => boom.closed++ }), text: "t" }), /EIO/);
  assert.equal(boom.closed, 1);
});

test("openTerminal: the fixed /dev/tty path, null without one, reads one bounded line through the same descriptor", () => {
  let asked = "";
  assert.equal(openTerminal((p) => { asked = p; throw Object.assign(new Error("no tty"), { code: "ENXIO" }); }), null);
  assert.equal(asked, "/dev/tty");
  const f = join(mkdtempSync(join(tmpdir(), "studio-tty-")), "tty");
  writeFileSync(f, "abc\r\nrest");
  const t = openTerminal((_p, flags) => openSync(f, flags));
  assert.equal(t.readLine(), "abc");
  t.write("!");
  t.close();
  assert.equal(readFileSync(f, "utf8"), "abc\r!rest", "written through the same descriptor");
  writeFileSync(f, "x".repeat(300));
  const long = openTerminal((_p, flags) => openSync(f, flags));
  assert.equal(long.readLine(5), "xxxxx", "bounded");
  long.close();
});

test("confirmOnTty: s and q mean skip and stop only with choices; otherwise they are a mismatch (answer set, single confirm)", () => {
  const term = (line) => ({ open: () => ({ write: () => {}, readLine: () => line, close: () => {} }) });
  for (const line of ["s", "q"]) {
    assert.equal(confirmOnTty({ env: {}, openTerminal: term(line).open, text: "t" }).reason, "mismatch");
    assert.equal(confirmOnTty({ env: {}, openTerminal: term(line).open, text: "t", choices: true }).reason, line === "s" ? "skip" : "quit");
  }
});
