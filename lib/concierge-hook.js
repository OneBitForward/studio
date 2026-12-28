#!/usr/bin/env node
// PreToolUse hook for the Telegram concierge session. Node built-ins only.
// Usage (from the generated concierge settings):
//   '<node>' '<this file>' '<concierge-dir>' '<director-telegram-id>' || exit 2
// The `|| exit 2` makes every failure to run (missing node or script, load error) block the call:
// Claude Code treats only exit 2 as blocking.
//
// Claude Code passes the tool call as JSON on stdin. Exit 2 blocks the call (the reason goes to
// stderr); exit 0 with no output lets the permission rules decide. Deny by default: only Read and
// Write on the concierge's own files and the Telegram reply and react tools are allowed. Any
// error, unknown tool, unknown argument or unexpected shape blocks the call.
//
// Why: the plugin's reply tool takes `files` (absolute paths) and uploads them to Telegram. Claude's
// file permission rules do not apply to that MCP argument, so a prompt-injected concierge could
// send any file the user can read.
import { lstatSync, readFileSync, realpathSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

export const TELEGRAM = "mcp__plugin_telegram_telegram__";
export const REPLY_ARGS = new Set(["chat_id", "text", "reply_to", "format"]);
const REACT_ARGS = new Set(["chat_id", "message_id", "emoji"]);
const FORMATS = new Set(["text", "markdownv2"]); // the plugin's reply formats
const DIGITS_RE = /^[0-9]{1,20}$/;
const MAX_TEXT = 4096;
export const REPLY_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,79}\.json$/;
const ID_RE = /^[0-9]{1,20}$/;

function absent(p) {
  try {
    lstatSync(p);
    return false;
  } catch (e) {
    return e?.code === "ENOENT";
  }
}

// telegramCall: allowlisted argument names with strict types; chat_id must be the Director.
function telegramCall(name, args, director) {
  const allowed = name === "reply" ? REPLY_ARGS : REACT_ARGS;
  if (!args) return `${name} needs arguments`;
  for (const k of Object.keys(args)) {
    if (!allowed.has(k)) return k === "files" ? "the concierge never sends files" : `${name} argument ${k} is not allowed`;
  }
  if (typeof args.chat_id !== "string" || args.chat_id !== director) return `${name} may only go to the Director`;
  if (name === "reply") {
    if (typeof args.text !== "string" || !args.text || args.text.length > MAX_TEXT) return "reply needs a short text";
    if (args.format !== undefined && !FORMATS.has(args.format)) return "reply format must be text or markdownv2";
    if (args.reply_to !== undefined && (typeof args.reply_to !== "string" || !DIGITS_RE.test(args.reply_to))) return "reply_to must be a message id";
  } else {
    if (typeof args.message_id !== "string" || !DIGITS_RE.test(args.message_id)) return "message_id must be a message id";
    if (typeof args.emoji !== "string" || !args.emoji || args.emoji.length > 16) return "react needs one emoji";
  }
  return null;
}

// decide INPUT DIR DIRECTOR_ID: null to let the call through, or the reason to block it.
export function decide(input, conciergeDir, directorId, { realpath = realpathSync, isAbsent = absent } = {}) {
  if (!input || typeof input !== "object" || Array.isArray(input)) return "unreadable hook input";
  const tool = input.tool_name;
  const args = input.tool_input;
  if (typeof tool !== "string" || !tool) return "no tool name";
  if (args !== undefined && (args === null || typeof args !== "object" || Array.isArray(args))) return "unreadable tool input";
  if (typeof conciergeDir !== "string" || !isAbsolute(conciergeDir)) return "hook misconfigured";
  if (typeof directorId !== "string" || !ID_RE.test(directorId)) return "hook misconfigured";

  if (tool === `${TELEGRAM}reply`) return telegramCall("reply", args, directorId);
  if (tool === `${TELEGRAM}react`) return telegramCall("react", args, directorId);
  if (tool !== "Read" && tool !== "Write") return `${tool} is not available to the concierge`;

  const file = args?.file_path;
  if (typeof file !== "string" || !isAbsolute(file)) return `${tool} needs an absolute file_path`;
  if (file.split(/[\\/]/).includes("..")) return `${tool} path may not contain ..`;
  const target = resolve(file);
  let home;
  try {
    home = realpath(conciergeDir);
  } catch {
    return `${tool} outside the concierge directory`;
  }
  if (tool === "Read") {
    // The full target is resolved (symlinks included) and must be one of the two allowed files.
    let real;
    try {
      real = realpath(target);
    } catch {
      return "the concierge may only read open-questions.json and CLAUDE.md";
    }
    if (real === join(home, "open-questions.json") || real === join(home, "CLAUDE.md")) return null;
    return "the concierge may only read open-questions.json and CLAUDE.md";
  }
  let dir;
  try {
    dir = realpath(dirname(target));
  } catch {
    return `${tool} outside the concierge directory`;
  }
  const base = basename(target);
  if (dir !== realpath(join(conciergeDir, "replies")) || !REPLY_NAME_RE.test(base) || base.includes("..")) {
    return "the concierge may only create replies/<name>.json";
  }
  if (!isAbsent(join(dir, base))) return "the concierge may only create new reply files";
  return null;
}

export function run(argv, stdinText, io = { err: (s) => process.stderr.write(s) }) {
  try {
    const reason = decide(JSON.parse(stdinText), argv[0], argv[1]);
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
