#!/usr/bin/env node
// PreToolUse hook for the Telegram concierge session. Node built-ins only.
// Usage (from the generated concierge settings):
//   '<node>' '<this file>' '<concierge-dir>' '<director-telegram-id>' || exit 2
// The `|| exit 2` makes every failure to run (missing node or script, load error) block the call:
// Claude Code treats only exit 2 as blocking.
//
// Claude Code passes the tool call as JSON on stdin. Exit 2 blocks the call (the reason goes to
// stderr); exit 0 with no output lets the permission rules decide. Deny by default: only Read of the
// concierge's two files, Write of a NEW replies/<ref>-<suffix>.json holding exactly
// {"ref": "<ref>", "answer": "..."}, and the Telegram reply and react tools are allowed. Edit,
// MultiEdit and NotebookEdit are refused everywhere. Any error, unknown tool, unknown argument or
// unexpected shape blocks the call.
//
// The permission rule that lets Write create reply files is an Edit(...) rule (Claude Code applies
// Edit rules to every file-writing tool), and an Edit rule would also cover changing an existing
// reply file. This hook is what limits it to creating new files of the exact shape.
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
// REPLY_NAME_RE: the names the harness ingests (lib/director.js). The hook is stricter for new files:
// WRITE_NAME_RE, `<ref>-<suffix>.json`, and the ref in the name must be the ref in the content.
export const REPLY_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,79}\.json$/;
export const WRITE_NAME_RE = /^(Q-[1-9][0-9]{0,8})-[A-Za-z0-9]{1,32}\.json$/;
const REF_RE = /^Q-[1-9][0-9]{0,8}$/;
export const ANSWER_MAX = 1000; // LIMITS.answer in lib/director.js
export const CONTENT_MAX = 4096; // LIMITS.replyFile in lib/director.js
const WRITE_ARGS = new Set(["file_path", "content"]);
const ID_RE = /^[0-9]{1,20}$/;

// replyContent: null when CONTENT is exactly {"ref": REF, "answer": "<1..1000 characters>"}.
function replyContent(content, ref) {
  if (typeof content !== "string" || !content || content.length > CONTENT_MAX) return "a reply file is one short JSON object";
  let doc;
  try {
    doc = JSON.parse(content);
  } catch {
    return "a reply file must be JSON";
  }
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) return "a reply file is one JSON object";
  const keys = Object.keys(doc).sort();
  if (keys.length !== 2 || keys[0] !== "answer" || keys[1] !== "ref") return 'a reply file has exactly "ref" and "answer"';
  if (typeof doc.ref !== "string" || !REF_RE.test(doc.ref) || doc.ref !== ref) return "the ref in the file must match the ref in its name";
  if (typeof doc.answer !== "string" || !doc.answer.trim() || doc.answer.length > ANSWER_MAX) return `the answer must be text of at most ${ANSWER_MAX} characters`;
  return null;
}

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
  // Edit, MultiEdit and NotebookEdit (and every other tool) are refused here: the concierge only
  // creates new reply files with Write, it never changes a file.
  if (tool !== "Read" && tool !== "Write") return `${tool} is not available to the concierge`;
  if (tool === "Write") {
    for (const k of Object.keys(args ?? {})) if (!WRITE_ARGS.has(k)) return `Write argument ${k} is not allowed`;
  }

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
  const named = WRITE_NAME_RE.exec(base);
  if (dir !== realpath(join(conciergeDir, "replies")) || !named || !REPLY_NAME_RE.test(base)) {
    return "the concierge may only create replies/<ref>-<letters and digits>.json";
  }
  if (!isAbsent(join(dir, base))) return "the concierge may only create new reply files";
  return replyContent(args.content, named[1]);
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
