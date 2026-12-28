#!/usr/bin/env node
// PreToolUse hook for the Telegram concierge session. Node built-ins only.
// Usage (from the generated concierge settings): node concierge-hook.js <concierge-dir>
//
// Claude Code passes the tool call as JSON on stdin. Exit 2 blocks the call (the reason goes to
// stderr); exit 0 with no output lets the normal permission rules decide. Fail closed: any
// error, unknown shape or unexpected input blocks the call.
//
// Why: the plugin's reply tool takes `files` (absolute paths) and uploads them to Telegram. Claude's
// file permission rules do not apply to that MCP argument, so a prompt-injected concierge could
// send any file the user can read. This hook also limits the file tools to the concierge's own
// files and blocks every MCP tool other than the Telegram reply and react tools.
import { readFileSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const TELEGRAM = "mcp__plugin_telegram_telegram__";
const BLOCKED_BUILTINS = new Set(["Bash", "BashOutput", "KillShell", "PowerShell", "WebFetch", "WebSearch", "Task", "Agent", "Skill", "SlashCommand", "Edit", "MultiEdit", "NotebookEdit"]);
const REPLY_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,79}\.json$/;

function real(p) {
  return realpathSync(p);
}

// decide INPUT DIR: null to let the call through, or the reason to block it.
export function decide(input, conciergeDir, { realpath = real } = {}) {
  if (!input || typeof input !== "object" || Array.isArray(input)) return "unreadable hook input";
  const tool = input.tool_name;
  const args = input.tool_input;
  if (typeof tool !== "string" || !tool) return "no tool name";
  if (args !== undefined && (args === null || typeof args !== "object" || Array.isArray(args))) return "unreadable tool input";
  if (typeof conciergeDir !== "string" || !isAbsolute(conciergeDir)) return "hook misconfigured";

  if (tool.startsWith("mcp__")) {
    if (tool === `${TELEGRAM}reply`) {
      if (args && Object.hasOwn(args, "files") && !(Array.isArray(args.files) && args.files.length === 0)) {
        return "the concierge never sends files";
      }
      return null;
    }
    if (tool === `${TELEGRAM}react`) return null;
    return `${tool} is not available to the concierge`;
  }
  if (BLOCKED_BUILTINS.has(tool)) return `${tool} is not available to the concierge`;

  if (tool === "Read" || tool === "Write") {
    const file = args?.file_path;
    if (typeof file !== "string" || !isAbsolute(file)) return `${tool} needs an absolute file_path`;
    const target = resolve(file);
    let dir;
    try {
      dir = realpath(dirname(target));
    } catch {
      return `${tool} outside the concierge directory`;
    }
    const base = basename(target);
    const home = realpath(conciergeDir);
    if (tool === "Read") {
      if (dir === home && (base === "open-questions.json" || base === "CLAUDE.md")) return null;
      return "the concierge may only read open-questions.json and CLAUDE.md";
    }
    if (dir === realpath(join(conciergeDir, "replies")) && REPLY_NAME_RE.test(base) && !base.includes("..")) return null;
    return "the concierge may only create replies/<name>.json";
  }
  return null;
}

export function run(argv, stdinText, io = { err: (s) => process.stderr.write(s) }) {
  try {
    const reason = decide(JSON.parse(stdinText), argv[0]);
    if (reason === null) return 0;
    io.err(`Blocked by the studio concierge policy: ${reason}\n`);
    return 2;
  } catch {
    io.err("Blocked by the studio concierge policy: the hook could not read the tool call\n");
    return 2;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  let text = "";
  try {
    text = readFileSync(0, "utf8");
  } catch {
    text = "";
  }
  process.exitCode = run(process.argv.slice(2), text);
}
