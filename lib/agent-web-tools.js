#!/usr/bin/env node
// Reads Claude Code settings files as data (never executes them) and reports whether the two MCP
// servers agents browse with are configured, and whether the studio can verify how they start.
// Usage: node lib/agent-web-tools.js FILE...
// Output, one line each: "files N" (readable JSON files), "has NAME" (configured at the top level or
// in any project entry), "state NAME pinned|unpinned|unverified" (worst case over every definition).
// Prints server names only, never arguments, environment or tokens.
//
// Only exact, known shapes count as pinned. Anything else is "unverified": it is never reported as OK.
import { readFileSync } from "node:fs";
import { basename } from "node:path";

export const REQUIRED = ["duckduckgo", "fetch"];
const NPX = new Set(["npx", "bunx", "pnpx"]);
const NAME = "[a-z0-9][a-z0-9._-]*";
const SPEC = "[A-Za-z0-9._^~<>=*!,+-]+";
const UVX_PINNED = new RegExp(`^${NAME}==\\d+(\\.\\d+){1,3}$`);
const UVX_UNPINNED = new RegExp(`^${NAME}(@${SPEC}|[=<>~!]${SPEC})?$`);
const NPX_PINNED = new RegExp(`^(@${NAME}/)?${NAME}@\\d+\\.\\d+\\.\\d+$`);
const NPX_UNPINNED = new RegExp(`^(@${NAME}/)?${NAME}(@${SPEC})?$`);
const REMOTE_TYPES = new Set(["http", "sse", "ws", "streamable-http"]);

const isRemote = (s) => (typeof s.type === "string" && REMOTE_TYPES.has(s.type)) || typeof s.url === "string";
const hasCommand = (s) => typeof s.command === "string" && s.command !== "";

// "none" (not configured), "pinned", "unpinned" or "unverified".
export function classify(server) {
  if (!server || typeof server !== "object" || Array.isArray(server)) return "none";
  if (isRemote(server)) return "unverified";
  if (!hasCommand(server)) return "none";
  const cmd = server.command;
  const args = server.args === undefined ? [] : server.args;
  if (!Array.isArray(args) || args.some((a) => typeof a !== "string")) return "unverified";
  let rest = args;
  let pinned;
  let unpinned;
  if (cmd === "uvx") {
    [pinned, unpinned] = [UVX_PINNED, UVX_UNPINNED];
  } else if (NPX.has(cmd)) {
    if (rest[0] === "-y" || rest[0] === "--yes") rest = rest.slice(1);
    [pinned, unpinned] = [NPX_PINNED, NPX_UNPINNED];
  } else {
    return "unverified";
  }
  if (rest.length !== 1) return "unverified";
  if (pinned.test(rest[0])) return "pinned";
  if (unpinned.test(rest[0])) return "unpinned";
  return "unverified";
}

// Kept for callers that only need the unpinned question.
export const isUnpinned = (server) => classify(server) === "unpinned";

const RANK = { pinned: 0, unpinned: 1, unverified: 2 };

function definitions(data) {
  const maps = [];
  if (data && typeof data === "object") {
    if (data.mcpServers && typeof data.mcpServers === "object") maps.push(data.mcpServers);
    if (data.projects && typeof data.projects === "object") {
      for (const p of Object.values(data.projects)) {
        if (p && typeof p === "object" && p.mcpServers && typeof p.mcpServers === "object") maps.push(p.mcpServers);
      }
    }
  }
  return maps;
}

export function inspect(files) {
  const states = {};
  let readable = 0;
  for (const f of files) {
    let data;
    try {
      data = JSON.parse(readFileSync(f, "utf8"));
    } catch {
      continue;
    }
    readable++;
    for (const m of definitions(data)) {
      for (const name of REQUIRED) {
        if (!Object.hasOwn(m, name)) continue;
        const c = classify(m[name]);
        if (c === "none") continue;
        if (!states[name] || RANK[c] > RANK[states[name]]) states[name] = c;
      }
    }
  }
  const lines = [`files ${readable}`];
  for (const name of REQUIRED) {
    if (!states[name]) continue;
    lines.push(`has ${name}`, `state ${name} ${states[name]}`);
  }
  return lines;
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) {
  process.stdout.write(inspect(process.argv.slice(2)).join("\n") + "\n");
}
