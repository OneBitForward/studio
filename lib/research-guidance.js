// The Director's guidance for the market research, and what a repeat run builds on. Node built-ins only.
//
// Guidance is free text the Director writes before a run (Studio Console, or studio product research <name> --note):
// what to look into, what was wrong or missing last time, angles, segments, competitors, assumptions to use. It is
// trusted as direction about WHAT to research and reaches the Market Analyst only as quoted prompt text: it never
// changes the session's tools, hook, limits, permissions, output location or document contract (lib/research.js
// builds all of those from fixed code, whatever the text says). Only the Director gives it; a Product Lead start
// carries the stored history but cannot add to it (lib/research.js start).
//
// In the product's research state folder (never in a repository, never in logs, toasts or notices in full):
//   guidance.jsonl   append-only, one line per guided run: { v, runId, at (UTC ISO), source (console | cli), text }
//   versions/<stamp>.md  the last VERSIONS_KEEP documents a newer run replaced (stamp: when each was written)
// Files 0600 and folders 0700, never through a link, like the rest of the research state.
import { closeSync, constants as FS, lstatSync, openSync, readdirSync, rmSync, writeSync } from "node:fs";
import { join } from "node:path";
import { sha256 } from "./research-doc.js";
import { appendText, withLock } from "./web-hook-io.js";
import { cleanText, ensureProductDir, privateDir, productDir, readSmall, ResearchError } from "./research-state.js";

export const GUIDANCE_MAX = 4000; // characters per run (code points), after control characters are stripped
export const PROMPT_NOTES = 20; // guidance notes in one prompt at most: this run's and the newest earlier ones
export const PREVIOUS_MAX = 120_000; // characters of the previous document given to a repeat run
export const VERSIONS_KEEP = 5;
export const SOURCES = Object.freeze(["console", "cli"]);
const HISTORY_MAX = 16 * 1024 * 1024;
const RUN_ID_RE = /^[0-9a-f]{16}$/;
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/;
export const VERSION_RE = /^\d{8}T\d{6}Z$/;

// Control characters (C0 but newline, C1), line and paragraph separators, and the invisible and direction
// characters (Cf): stripped. A tab becomes a space.
const STRIP = /[\u0000-\u0009\u000b-\u001f\u007f-\u009f\u2028\u2029\p{Cf}]/gu;

/**
 * checkGuidance(raw) -> the guidance as stored (plain text: line ends normalised, control and invisible characters
 * stripped, trailing spaces and runs of blank lines trimmed), or null when nothing is left (a run as without it).
 * More than GUIDANCE_MAX characters is refused, never cut.
 */
export function checkGuidance(raw) {
  if (typeof raw !== "string") throw new ResearchError("the guidance must be text", "guidance-invalid");
  const text = raw
    .replace(/\r\n?/g, "\n")
    .normalize("NFC")
    .replace(/\t/g, " ")
    .replace(STRIP, "")
    .split("\n")
    .map((l) => l.replace(/\s+$/u, ""))
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
  if (!text) return null;
  const n = [...text].length;
  if (n > GUIDANCE_MAX) throw new ResearchError(`the guidance is ${n.toLocaleString("en-US")} characters; at most ${GUIDANCE_MAX.toLocaleString("en-US")} are allowed. Shorten it; nothing was started`, "guidance-too-long");
  return text;
}

/** firstLine(text, max) -> the guidance's first non-empty line, at most max characters (with … when cut). */
export function firstLine(text, max = 120) {
  const l = String(text ?? "").split("\n").find((x) => x.trim()) ?? "";
  const chars = [...l.trim()];
  return chars.length > max ? `${chars.slice(0, max - 1).join("")}…` : chars.join("");
}

export const guidanceFile = (stateDir, name) => join(productDir(stateDir, name), "guidance.jsonl");

/** appendGuidance(stateDir, name, { runId, at, source, text }): one line added to the history, under its lock. */
export function appendGuidance(stateDir, name, { runId, at, source, text }) {
  if (typeof runId !== "string" || !RUN_ID_RE.test(runId)) throw new ResearchError("guidance: not a run id", "usage");
  if (typeof at !== "string" || !ISO_RE.test(at)) throw new ResearchError("guidance: not a UTC time", "usage");
  if (!SOURCES.includes(source)) throw new ResearchError("guidance: the source is console or cli", "usage");
  const clean = checkGuidance(text);
  if (clean === null) throw new ResearchError("guidance: empty", "usage");
  ensureProductDir(stateDir, name);
  const file = guidanceFile(stateDir, name);
  withLock(join(productDir(stateDir, name), "guidance.lock"), () => appendText(file, `${JSON.stringify({ v: 1, runId, at, source, text: clean })}\n`));
}

/**
 * readGuidance(stateDir, name) -> every stored note, oldest first: { runId, at, source, text, sha }. A line that is
 * not a valid note (torn, damaged, edited by hand into something else) is skipped; the text is checked again.
 */
export function readGuidance(stateDir, name) {
  const raw = readSmall(guidanceFile(stateDir, name), HISTORY_MAX);
  if (raw === null) return [];
  const out = [];
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    let o;
    try {
      o = JSON.parse(line);
    } catch {
      continue;
    }
    if (!o || typeof o !== "object" || typeof o.runId !== "string" || !RUN_ID_RE.test(o.runId) || typeof o.at !== "string" || !ISO_RE.test(o.at) || !SOURCES.includes(o.source)) continue;
    let text;
    try {
      text = checkGuidance(o.text);
    } catch {
      continue;
    }
    if (text === null) continue;
    out.push({ runId: o.runId, at: o.at, source: o.source, text, sha: sha256(text) });
  }
  return out;
}

/** guidanceFor(stateDir, name, runId) -> the note that run was given, or null. */
export function guidanceFor(stateDir, name, runId) {
  if (typeof runId !== "string" || !RUN_ID_RE.test(runId)) return null;
  return readGuidance(stateDir, name).find((e) => e.runId === runId) ?? null;
}

/**
 * promptNotes(history, { runId, current }) -> the earlier notes a run is given, oldest first: every stored note but
 * this run's own, the newest ones, so that with this run's own note (current) there are at most PROMPT_NOTES.
 */
export function promptNotes(history, { runId, current = null } = {}) {
  const room = PROMPT_NOTES - (current ? 1 : 0);
  const earlier = (Array.isArray(history) ? history : []).filter((e) => e.runId !== runId);
  return room > 0 ? earlier.slice(-room) : [];
}

const HARNESS_SECTION = /^## .*\(written by the harness\)\s*$/m;

/**
 * earlierFindings(doc, max) -> { text, cut, total } | null: the previous document as a repeat run reads it. The
 * Market Analyst's part only (from its first "## " heading up to the harness's own sections), control characters
 * stripped, at most max characters: when longer, cut at the last section boundary ("## ") that fits (at a line end
 * when no section fits), and cut says so. null when there is nothing to build on.
 */
export function earlierFindings(doc, max = PREVIOUS_MAX) {
  if (typeof doc !== "string") return null;
  let s = cleanText(doc.replace(/\r\n?/g, "\n"));
  const start = s.search(/^## /m);
  if (start < 0) return null;
  s = s.slice(start);
  const end = s.search(HARNESS_SECTION);
  if (end >= 0) s = s.slice(0, end);
  s = s.trim();
  if (!s) return null;
  const total = s.length;
  if (total <= max) return { text: s, cut: false, total };
  const head = s.slice(0, max);
  let at = head.lastIndexOf("\n## ");
  if (at <= 0) at = head.lastIndexOf("\n");
  if (at <= 0) at = max;
  return { text: s.slice(0, at).trim(), cut: true, total };
}

/** docRunId(doc) -> the run id the document's header names ("Run <id>."), or null (older documents have none). */
export function docRunId(doc) {
  const head = String(doc ?? "").split("\n", 12).join("\n");
  const m = /^> Product [^\n]*\bRun ([0-9a-f]{16})\./m.exec(head);
  return m ? m[1] : null;
}

/** docWritten(doc) -> the ISO time the document's header says it was written, or null. */
function docWritten(doc) {
  const head = String(doc ?? "").split("\n", 12).join("\n");
  const m = /^> Product [^\n]*\bWritten (\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z)\./m.exec(head);
  return m ? m[1] : null;
}

export const versionsDir = (stateDir, name) => join(productDir(stateDir, name), "versions");
const stampOf = (iso) => iso.replace(/\.\d{3}Z$/, "Z").replace(/[-:]/g, "");

/**
 * archiveDocument(stateDir, name, doc, now) -> the version id it was kept as, or null: the document a new run is about
 * to replace, kept as versions/<when it was written>.md; only the newest VERSIONS_KEEP stay.
 */
export function archiveDocument(stateDir, name, doc, now = new Date()) {
  if (typeof doc !== "string" || !doc) return null;
  const dir = privateDir(versionsDir(stateDir, name));
  const id = stampOf(docWritten(doc) ?? now.toISOString());
  if (!VERSION_RE.test(id)) return null;
  const file = join(dir, `${id}.md`);
  if (!lstatSync(file, { throwIfNoEntry: false })) {
    const fd = openSync(file, FS.O_WRONLY | FS.O_CREAT | FS.O_EXCL | FS.O_NOFOLLOW, 0o600);
    try {
      writeSync(fd, doc);
    } finally {
      closeSync(fd);
    }
  }
  for (const old of listVersions(stateDir, name).slice(VERSIONS_KEEP)) rmSync(join(dir, `${old.id}.md`), { force: true });
  return id;
}

/** listVersions(stateDir, name) -> the kept earlier documents, newest first: { id, at } (at: "YYYY-MM-DD HH:MM UTC"). */
export function listVersions(stateDir, name) {
  let names = [];
  try {
    names = readdirSync(versionsDir(stateDir, name));
  } catch {
    return [];
  }
  return names
    .map((n) => n.replace(/\.md$/, ""))
    .filter((id) => VERSION_RE.test(id))
    .sort()
    .reverse()
    .map((id) => ({ id, at: `${id.slice(0, 4)}-${id.slice(4, 6)}-${id.slice(6, 8)} ${id.slice(9, 11)}:${id.slice(11, 13)} UTC` }));
}

/** readVersion(stateDir, name, id) -> one kept earlier document, or null. */
export function readVersion(stateDir, name, id, max = 8 * 1024 * 1024) {
  if (typeof id !== "string" || !VERSION_RE.test(id)) return null;
  return readSmall(join(versionsDir(stateDir, name), `${id}.md`), max);
}
