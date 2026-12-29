#!/usr/bin/env node
// Reads Claude Code settings files as data (never executes them) and reports whether the two MCP
// servers agents browse with are configured, and whether their runner command is pinned.
// Usage: node lib/agent-web-tools.js FILE...
// Output, one line each: "files N" (readable JSON files), "has NAME", "unpinned NAME".
// Prints server names only, never arguments, environment or tokens.
import { readFileSync } from "node:fs";
import { basename } from "node:path";

export const REQUIRED = ["duckduckgo", "fetch"];
const RUNNERS = new Set(["npx", "bunx", "pnpx", "uvx"]);
const PINNED = /(@\d+\.\d+\.\d+([-+][0-9A-Za-z.-]+)?|==\d+(\.\d+)*)$/;

// The package a runner command downloads: the argument after --from, else the first non-flag one.
function packageOf(args) {
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--from" && typeof args[i + 1] === "string") return args[i + 1];
    if (typeof args[i] === "string" && !args[i].startsWith("-")) return args[i];
  }
  return "";
}

export function isUnpinned(server) {
  if (!server || typeof server.command !== "string") return false;
  if (!RUNNERS.has(basename(server.command))) return false;
  const pkg = packageOf(Array.isArray(server.args) ? server.args : []);
  return !PINNED.test(pkg);
}

export function inspect(files) {
  const lines = [];
  const servers = {};
  let readable = 0;
  for (const f of files) {
    let data;
    try {
      data = JSON.parse(readFileSync(f, "utf8"));
    } catch {
      continue;
    }
    readable++;
    const m = data && typeof data === "object" ? data.mcpServers : null;
    if (!m || typeof m !== "object") continue;
    for (const name of REQUIRED) {
      if (Object.hasOwn(m, name) && m[name] && typeof m[name] === "object") servers[name] = { ...(servers[name] || {}), unpinned: (servers[name] && servers[name].unpinned) || isUnpinned(m[name]) };
    }
  }
  lines.push(`files ${readable}`);
  for (const name of REQUIRED) {
    if (!servers[name]) continue;
    lines.push(`has ${name}`);
    if (servers[name].unpinned) lines.push(`unpinned ${name}`);
  }
  return lines;
}

if (import.meta.url === `file://${process.argv[1]}` || process.argv[1]?.endsWith("agent-web-tools.js")) {
  process.stdout.write(inspect(process.argv.slice(2)).join("\n") + "\n");
}
