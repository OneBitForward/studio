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
//   guidance.jsonl   append-only, one line per guided run: { v, runId, at (UTC ISO), source (console | cli), text },
//                    written before the run's worker is launched; a launch that then fails appends
//                    { v, runId, notRun: true }, and that note is never read as given
//   unpublished/<runId>.md  a finished run's document that could not be published because the document it would
//                    replace could not be archived (the newest UNPUBLISHED_KEEP; a new start never clears them)
//   versions/<stamp>-<sha8>.md  the last VERSIONS_KEEP documents a newer run replaced (when each was written, and
//                    the first 8 hex characters of its sha256, so two documents never share a name)
// Files 0600 and folders 0700, never through a link, like the rest of the research state.
import { closeSync, constants as FS, fstatSync, lstatSync, openSync, readdirSync, readSync, rmSync, writeSync } from "node:fs";
import { join } from "node:path";
import { RUN_ID_RE, sha256 } from "./research-doc.js";
import { appendText, withLock } from "./web-hook-io.js";
import { cleanText, ensureProductDir, privateDir, productDir, readSmall, ResearchError } from "./research-state.js";

// Characters per run, counted as UTF-16 code units (JavaScript string length) after control characters are stripped:
// the same count the Console's textarea maxlength uses, so the browser and the server agree.
export const GUIDANCE_MAX = 4000;
export const PROMPT_NOTES = 20; // guidance notes in one prompt at most: this run's and the newest earlier ones
export const PREVIOUS_MAX = 120_000; // characters of the previous document given to a repeat run
export const VERSIONS_KEEP = 5;
export const SOURCES = Object.freeze(["console", "cli"]);
export const HISTORY_MAX = 16 * 1024 * 1024; // the newest part of the history that is read (never more: a tail)
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z$/;
// A kept earlier document: when it was written (UTC, to the second) and the first 8 hex characters of its sha256.
// The one pattern the store, the Console's route and its links use.
export const VERSION_RE = /^\d{8}T\d{6}Z-[0-9a-f]{8}$/;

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
  const n = text.length;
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

const lockOf = (stateDir, name) => join(productDir(stateDir, name), "guidance.lock");

/** appendGuidance(stateDir, name, { runId, at, source, text }): one line added to the history, under its lock. */
export function appendGuidance(stateDir, name, { runId, at, source, text }) {
  if (typeof runId !== "string" || !RUN_ID_RE.test(runId)) throw new ResearchError("guidance: not a run id", "usage");
  if (typeof at !== "string" || !ISO_RE.test(at)) throw new ResearchError("guidance: not a UTC time", "usage");
  if (!SOURCES.includes(source)) throw new ResearchError("guidance: the source is console or cli", "usage");
  const clean = checkGuidance(text);
  if (clean === null) throw new ResearchError("guidance: empty", "usage");
  ensureProductDir(stateDir, name);
  const file = guidanceFile(stateDir, name);
  withLock(lockOf(stateDir, name), () => appendText(file, `${JSON.stringify({ v: 1, runId, at, source, text: clean })}\n`));
}

/** markNotRun(stateDir, name, runId): the note of a run whose launch failed is marked as never given (append-only). */
export function markNotRun(stateDir, name, runId) {
  if (typeof runId !== "string" || !RUN_ID_RE.test(runId)) throw new ResearchError("guidance: not a run id", "usage");
  withLock(lockOf(stateDir, name), () => appendText(guidanceFile(stateDir, name), `${JSON.stringify({ v: 1, runId, notRun: true })}\n`));
}

/**
 * readTail(file, max) -> the file's text, or its newest max bytes from the first whole line on when it is larger
 * (so a history past the limit still gives its newest notes, never nothing); null when it is missing or not a plain
 * file.
 */
function readTail(file, max) {
  let fd;
  try {
    fd = openSync(file, FS.O_RDONLY | FS.O_NOFOLLOW | FS.O_NONBLOCK);
  } catch {
    return null;
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) return null;
    const from = Math.max(0, st.size - max);
    const buf = Buffer.alloc(st.size - from);
    let off = 0;
    while (off < buf.length) {
      const n = readSync(fd, buf, off, buf.length - off, from + off);
      if (n <= 0) break;
      off += n;
    }
    const text = buf.subarray(0, off).toString("utf8");
    return from === 0 ? text : text.slice(text.indexOf("\n") + 1);
  } finally {
    closeSync(fd);
  }
}

/**
 * readGuidance(stateDir, name) -> every stored note, oldest first: { runId, at, source, text, sha }. A line that is
 * not a valid note (torn, damaged, edited by hand into something else) is skipped; the text is checked again.
 */
export function readGuidance(stateDir, name) {
  const raw = readTail(guidanceFile(stateDir, name), HISTORY_MAX);
  if (raw === null) return [];
  const out = [];
  const notRun = new Set();
  for (const line of raw.split("\n")) {
    if (!line.trim()) continue;
    let o;
    try {
      o = JSON.parse(line);
    } catch {
      continue;
    }
    if (o && typeof o === "object" && o.notRun === true && typeof o.runId === "string" && RUN_ID_RE.test(o.runId)) {
      notRun.add(o.runId);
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
  return out.filter((e) => !notRun.has(e.runId));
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

// The harness's own header line (research-doc.js buildDocument): always the fifth line of the document, written
// whole by the harness. Only that line at that place is read, never the Market Analyst's text below it.
const HEADER_LINE = /^> Product [a-z0-9-]+\. Written (\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{3})?Z)\. Model [^\n]*\. Recommendation: (?:go|no-go|change direction)\.(?: Run ([0-9a-f]{16})\.)?$/;
const headerOf = (doc) => (typeof doc === "string" ? HEADER_LINE.exec(doc.split("\n", 6)[4] ?? "") : null);

/** docRunId(doc) -> the run id the document's harness header names ("Run <id>."), or null (older documents have none). */
export const docRunId = (doc) => headerOf(doc)?.[2] ?? null;

/** docWritten(doc) -> the ISO time the document's harness header says it was written, or null. */
const docWritten = (doc) => headerOf(doc)?.[1] ?? null;

export const versionsDir = (stateDir, name) => join(productDir(stateDir, name), "versions");
export const UNPUBLISHED_KEEP = 3;
export const unpublishedDir = (stateDir, name) => join(productDir(stateDir, name), "unpublished");

/**
 * keepUnpublished(stateDir, name, runId, text) -> the path (relative to the state folder) the run's document is kept
 * at when it could not be published: unpublished/<runId>.md, 0600, outside the run folder a new start clears. Only
 * the newest UNPUBLISHED_KEEP stay.
 */
export function keepUnpublished(stateDir, name, runId, text) {
  if (typeof runId !== "string" || !RUN_ID_RE.test(runId)) throw new ResearchError("unpublished: not a run id", "usage");
  const dir = privateDir(unpublishedDir(stateDir, name));
  const fd = openSync(join(dir, `${runId}.md`), FS.O_WRONLY | FS.O_CREAT | FS.O_TRUNC | FS.O_NOFOLLOW, 0o600);
  try {
    writeSync(fd, text);
  } finally {
    closeSync(fd);
  }
  const files = readdirSync(dir)
    .filter((f) => /^[0-9a-f]{16}\.md$/.test(f))
    .map((f) => ({ f, t: lstatSync(join(dir, f)).mtimeMs }))
    .sort((a, b) => b.t - a.t || (a.f < b.f ? 1 : -1));
  for (const old of files.slice(UNPUBLISHED_KEEP)) if (old.f !== `${runId}.md`) rmSync(join(dir, old.f), { force: true });
  return `research/products/${name}/unpublished/${runId}.md`;
}
const stampOf = (iso) => iso.replace(/\.\d{3}Z$/, "Z").replace(/[-:]/g, "");

/**
 * archiveDocument(stateDir, name, doc, now) -> the version id it is kept as: the document a new run is about to
 * replace, kept as versions/<when it was written>-<sha8>.md (nothing is pruned here: pruneVersions runs only once
 * the replacement is published, so a run stopped in between deletes no version). A file already there
 * under that id counts as kept only when its content is the same. Throws when the copy cannot be made and checked,
 * and then the caller must not replace the document.
 */
export function archiveDocument(stateDir, name, doc, now = new Date()) {
  if (typeof doc !== "string" || !doc) throw new ResearchError("there is no document to keep", "archive");
  const dir = privateDir(versionsDir(stateDir, name));
  const id = `${stampOf(docWritten(doc) ?? now.toISOString())}-${sha256(doc).slice(0, 8)}`;
  if (!VERSION_RE.test(id)) throw new ResearchError("the document's version id is malformed", "archive");
  const file = join(dir, `${id}.md`);
  if (!lstatSync(file, { throwIfNoEntry: false })) {
    const fd = openSync(file, FS.O_WRONLY | FS.O_CREAT | FS.O_EXCL | FS.O_NOFOLLOW, 0o600);
    try {
      writeSync(fd, doc);
    } finally {
      closeSync(fd);
    }
  }
  if (readSmall(file, Buffer.byteLength(doc, "utf8") + 1) !== doc) throw new ResearchError(`versions/${id}.md holds another document`, "archive");
  return id;
}

/** pruneVersions(stateDir, name): only the newest VERSIONS_KEEP kept versions stay (after a publish). */
export function pruneVersions(stateDir, name) {
  const dir = versionsDir(stateDir, name);
  for (const old of listVersions(stateDir, name).slice(VERSIONS_KEEP)) rmSync(join(dir, `${old.id}.md`), { force: true });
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
