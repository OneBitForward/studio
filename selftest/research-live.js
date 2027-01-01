// studio selftest research-live: the real Market Analyst with real web searches, on the fixed generic brief in
// config/research-live.json (never a product's brief: this program takes no brief, product or topic argument),
// in a throwaway folder that is removed at the end. The Product Director approved it on 2026-12-31 (Q-22, recorded
// in config/research-live.json): agents may run it, so a change to the Market Analyst's launch, tools or hook is
// checked against the real search service and real pages before merge (AGENTS.md).
//
// It runs the code path of a real run: researchArgs, researchSettings with the real hook, an empty MCP config,
// assertSafeResearchLaunch, the research session's environment and its own login (researchSessionEnv with
// <state>/research/claude), runSession with its init check, and buildDocument. Hard limits: 5 search calls, 5
// pages, model sonnet, at most 10 runs in 24 hours (whatever the settings say). The only things it touches in the
// real state folder: it reads the research login (Claude Code writes its own session files there, as in a real
// run), and it appends one line per run to <state>/research/selftest-live.jsonl (the daily counter). It never
// writes a product's research state.
//
// The run is a guided repeat run, as a real second run with the Director's feedback is: it gets the fixed generic
// guidance and the fixed stand-in previous document from config/research-live.json (no product data), through the
// same prompt and message assembly as a real run (analystPrompt, analystInput with a random fence, earlierFindings),
// and its document must start with "Changes since the previous run".
//
// Prints numbered PASS / FAIL steps, counts and the duration, never page content or the document; exits 0 only
// when every step passed. Node built-ins only.
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, lstatSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { emptyMcpConfig, keyName, TOOLS } from "../lib/research-backend.js";
import { analystInput, analystPrompt, buildDocument, CHANGES_HEADING, headingsFor, sha256 } from "../lib/research-doc.js";
import { checkGuidance, earlierFindings } from "../lib/research-guidance.js";
import { assertLoggedIn, assertSafeResearchLaunch, checkInit, findClaude, researchArgs, researchSessionEnv, researchSettings, runSession } from "../lib/research.js";
import { cleanLine, configDir, privateDir, readSmall, researchRoot } from "../lib/research-state.js";
import { HOOK_VERSION } from "../lib/research-hook.js";
import { seenHas } from "../lib/research-seen.js";
import { normaliseUrl } from "../lib/web-policy.js";
import { appendText, withLock } from "../lib/web-hook-io.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const CONFIG = join(ROOT, "config", "research-live.json");
// The hard maximums: config/research-live.json may say less, never more.
export const MAX = Object.freeze({ searches: 5, pages: 5, runsPerDay: 10 });
export const MODEL = "sonnet";
export const TIMEOUT_MS = 15 * 60_000;
const DAY_MS = 24 * 60 * 60_000;

/** liveConfig(text) -> { brief, guidance, previous, limits, approved }: the approved record, its limits capped at MAX. */
export function liveConfig(text = readFileSync(CONFIG, "utf8")) {
  const c = JSON.parse(text);
  if (typeof c.approved !== "string" || !/\(approved, Q-22\)/.test(c.approved)) throw new Error("config/research-live.json has no recorded approval");
  if (typeof c.brief !== "string" || c.brief.trim().length < 40 || c.brief.length > 4000) throw new Error("config/research-live.json has no fixed brief");
  const cap = (v, max) => (Number.isSafeInteger(v) && v >= 1 ? Math.min(v, max) : max);
  let guidance = null;
  try {
    guidance = checkGuidance(c.guidance);
  } catch {
    guidance = null;
  }
  if (!guidance) throw new Error("config/research-live.json has no fixed guidance");
  const previous = typeof c.previousDocument === "string" && c.previousDocument.length <= 20_000 ? earlierFindings(c.previousDocument) : null;
  if (!previous) throw new Error("config/research-live.json has no fixed previous document");
  const l = c.limits ?? {};
  return { brief: c.brief, guidance, previous, previousSha: sha256(c.previousDocument), approved: c.approved, limits: { searches: cap(l.searches, MAX.searches), pages: cap(l.pages, MAX.pages), runsPerDay: cap(l.runsPerDay, MAX.runsPerDay) } };
}

/** counterFile(stateDir) -> the daily counter: beside the research products, never inside one. */
export const counterFile = (stateDir) => join(researchRoot(stateDir), "selftest-live.jsonl");

/**
 * liveRunsToday(stateDir, now) -> how many live self-tests started in the last 24 hours. A counter file that is
 * there but cannot be read (not a plain file, a link, too large) counts as the limit reached: Infinity.
 */
export function liveRunsToday(stateDir, now = Date.now()) {
  const file = counterFile(stateDir);
  if (!lstatSync(file, { throwIfNoEntry: false })) return 0;
  const text = readSmall(file, 256 * 1024);
  if (text === null) return Infinity;
  return text.split("\n").filter(Boolean).map((l) => {
    try {
      return Date.parse(JSON.parse(l).ts);
    } catch {
      return NaN;
    }
  }).filter((t) => Number.isFinite(t) && t <= now && now - t < DAY_MS).length;
}

const lines = (file) => (readSmall(file, 4 * 1024 * 1024) ?? "").split("\n").filter(Boolean).map((l) => {
  try {
    return JSON.parse(l);
  } catch {
    return null;
  }
}).filter(Boolean);

/**
 * main(argv, { env, out, claude, now }) -> exit code. argv: the arguments after "research-live" (there are none).
 */
export async function main(argv, { env = process.env, out = (s) => process.stdout.write(`${s}\n`), claude, now = Date.now } = {}) {
  if (argv.length) {
    out("usage: studio selftest research-live (it takes no arguments: the topic is fixed, never a product)");
    return 2;
  }
  const stateDir = env.STUDIO_STATE_DIR;
  if (typeof stateDir !== "string" || !stateDir.startsWith("/")) {
    out("FAIL  setup: STUDIO_STATE_DIR is not set (run it through bin/studio)");
    return 1;
  }
  const started = now();
  let cfg;
  try {
    cfg = liveConfig();
  } catch (e) {
    out(`FAIL  setup: ${e.message}`);
    return 1;
  }
  const bin = claude ?? findClaude(env);
  if (!bin) {
    out("FAIL  setup: claude is not installed: brew install --cask claude-code");
    return 1;
  }
  try {
    assertLoggedIn(bin, env, stateDir);
  } catch (e) {
    out(`FAIL  setup: ${e.message}`);
    return 1;
  }
  privateDir(stateDir);
  privateDir(researchRoot(stateDir));
  // The check and the count under one lock, so two self-tests at once cannot both take the last run.
  let refusal = null;
  try {
    refusal = withLock(join(researchRoot(stateDir), "selftest-live.lock"), () => {
      const done = liveRunsToday(stateDir, started);
      if (done >= cfg.limits.runsPerDay) return Number.isFinite(done) ? `${done} live research self-tests ran in the last 24 hours (at most ${cfg.limits.runsPerDay}); try again later` : "the self-test's daily counter cannot be read, so it counts as the limit reached";
      appendText(counterFile(stateDir), `${JSON.stringify({ ts: new Date(started).toISOString() })}\n`);
      return null;
    });
  } catch (e) {
    refusal = `the self-test's daily counter is busy or cannot be written (${cleanLine(e.message).slice(0, 120)})`;
  }
  if (refusal) {
    out(`FAIL  setup: ${refusal}`);
    return 1;
  }

  const results = [];
  const step = (ok, text) => {
    results.push(ok);
    out(`${String(results.length).padStart(2)}. ${ok ? "PASS" : "FAIL"}  ${text}`);
  };
  const base = realpathSync(mkdtempSync(join(tmpdir(), "studio-research-live-")));
  try {
    const dir = privateDir(join(base, "run"));
    writeFileSync(join(dir, "hook.json"), `${JSON.stringify({ v: HOOK_VERSION, caps: { searches: cfg.limits.searches, fetches: cfg.limits.pages } })}\n`, { mode: 0o600 });
    writeFileSync(join(dir, "brief.txt"), cfg.brief, { mode: 0o600 });
    // The guidance that goes into the message, for the hook's six-words check (as a real run writes it).
    writeFileSync(join(dir, "guidance.json"), `${JSON.stringify({ notes: [cfg.guidance] })}\n`, { mode: 0o600 });
    const settingsFile = join(base, "settings.json");
    const mcpFile = join(base, "mcp.json");
    const node = process.execPath;
    const settings = researchSettings({ node, dir });
    const mcp = emptyMcpConfig();
    const prompt = analystPrompt({ searches: cfg.limits.searches, fetches: cfg.limits.pages, buildCost: null, guidance: true, repeat: true });
    const args = researchArgs({ settingsFile, mcpFile, model: MODEL, prompt });
    assertSafeResearchLaunch({ args, settings, mcp, node, dir, settingsFile, mcpFile, model: MODEL, prompt });
    writeFileSync(settingsFile, `${JSON.stringify(settings, null, 2)}\n`, { mode: 0o600 });
    writeFileSync(mcpFile, `${JSON.stringify(mcp)}\n`, { mode: 0o600 });
    let init = null;
    let buf = "";
    const used = {}; // tool calls the model made, by tool name (names only, never inputs)
    let denials = [];
    const r = await runSession({
      claude: bin, args, env: researchSessionEnv(env, configDir(stateDir)), cwd: dir, input: analystInput(cfg.brief, { guidance: cfg.guidance, previous: cfg.previous, fence: randomBytes(16).toString("hex") }), timeoutMs: TIMEOUT_MS,
      spawnFn: (cmd, a, o) => {
        const c = spawn(cmd, a, o);
        c.stdout.on("data", (d) => {
          buf += d;
          const parts = buf.split("\n");
          buf = parts.pop().slice(-4 * 1024 * 1024);
          for (const l of parts) {
            let ev;
            try {
              ev = JSON.parse(l);
            } catch {
              continue;
            }
            if (!init && ev?.type === "system" && ev.subtype === "init") init = ev;
            if (ev?.type === "assistant" && Array.isArray(ev.message?.content)) {
              for (const b of ev.message.content) if (b?.type === "tool_use") used[keyName(b.name)] = (used[keyName(b.name)] ?? 0) + 1;
            }
            if (ev?.type === "result" && Array.isArray(ev.permission_denials)) denials = ev.permission_denials.map((x) => keyName(x?.tool_name ?? "?")).slice(0, 20);
          }
        });
        return c;
      },
    });
    const tools = Array.isArray(init?.tools) ? [...init.tools].sort() : null;
    step(!!init && checkInit(init) === null && JSON.stringify(tools) === JSON.stringify([...TOOLS].sort()), `session started with exactly ${TOOLS.join(" and ")}, no MCP server (tools: ${tools ? tools.join(", ") : "no init event"})`);
    const calls = lines(join(dir, "searches.jsonl")).length;
    const searched = lines(join(dir, "searched.jsonl"));
    const answered = searched.filter((l) => Number.isSafeInteger(l.results) && l.results > 0).length;
    const ran = searched.reduce((n, l) => n + (Number.isSafeInteger(l.count) ? l.count : 0), 0);
    step(calls >= 1 && answered >= 1, `search: ${calls} call${calls === 1 ? "" : "s"} accepted by the hook, ${answered} answered with results, ${ran} searches run by the service`);
    const opened = lines(join(dir, "opened.jsonl")).map((o) => normaliseUrl(o.url)).filter(Boolean);
    const failed = lines(join(dir, "failed.jsonl")).length;
    const tried = lines(join(dir, "fetches.jsonl")).length;
    step(opened.length >= 1, `pages: ${tried} page-read call${tried === 1 ? "" : "s"} accepted by the hook, ${opened.length} read, ${failed} could not be read`);
    const refused = lines(join(dir, "refused.jsonl"));
    const reasons = [...new Set(refused.map((l) => String(l.reason ?? "").slice(0, 160)))];
    step(true, `refused calls: ${refused.length}${reasons.length ? ` (${reasons.join("; ")})` : ""}; tool calls the model made: ${Object.entries(used).map(([k, v]) => `${k} ${v}`).join(", ") || "none"}${denials.length ? `; denied by Claude Code: ${denials.join(", ")}` : ""}`);
    let docOk = false;
    // The session's detail can be model-written (a tool name for tool-outside): only as a key name or a clean line.
    const detail = !r.detail ? "" : r.reason === "tool-outside" ? keyName(r.detail) : cleanLine(r.detail).slice(0, 160);
    let docDetail = r.reason ? `the session ended ${keyName(r.reason)}${detail ? ` (${detail})` : ""}` : "";
    if (!r.reason) {
      try {
        const doc = buildDocument({ raw: r.result, name: "selftest", model: MODEL, briefSha: sha256(cfg.brief), guidanceSha: sha256(cfg.guidance), previousSha: cfg.previousSha, searches: calls, fetches: opened.length, caps: { searches: cfg.limits.searches, fetches: cfg.limits.pages }, queries: lines(join(dir, "searches.jsonl")).map((q) => String(q.query ?? "")), opened: new Set(opened), seen: { has: (u) => seenHas(dir, u) }, ran });
        const want = headingsFor({ repeat: true });
        const headings = want.filter((h) => doc.text.includes(`\n## ${h}\n`)).length;
        const changes = doc.text.includes(`\n## ${CHANGES_HEADING}\n`);
        const sources = (doc.text.match(/ — read in this run$/gm) ?? []).length;
        docOk = headings === want.length && changes && sources >= 1;
        docDetail = `guided repeat run, ${headings} of ${want.length} headings (${changes ? "with" : "without"} "${CHANGES_HEADING}"), ${sources} source${sources === 1 ? "" : "s"} read in this run, recommendation ${doc.recommendation}, ${Buffer.byteLength(doc.text)} bytes`;
      } catch (e) {
        docDetail = `refused: ${String(e.message).slice(0, 160)}`;
      }
    }
    step(docOk, `document: ${docDetail}`);
  } catch (e) {
    step(false, `the run could not be set up: ${String(e.message).slice(0, 200)}`);
  } finally {
    rmSync(base, { recursive: true, force: true });
    step(!existsSync(base), "cleanup: the throwaway folder is gone");
  }
  const ok = results.every(Boolean);
  out(`selftest research-live: ${ok ? "PASS" : "FAIL"} (${results.filter(Boolean).length} of ${results.length} steps, ${Math.round((now() - started) / 1000)} s)`);
  return ok ? 0 : 1;
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then((code) => process.exit(code), (e) => {
    process.stdout.write(`FAIL  selftest research-live: ${String(e?.message ?? e).slice(0, 200)}\n`);
    process.exit(1);
  });
}
