// The seen-URL record of one web session: a JSON-lines file in its private run folder, read and appended by the
// session's hook. The file side of lib/web-policy.js (which stays pure): every URL is normalised by it.
import { closeSync, constants as FS, fstatSync, lstatSync, openSync, readSync } from "node:fs";
import { normaliseUrl } from "./web-policy.js";
import { appendText } from "./web-hook-io.js";

// At most this many URLs are recorded, and the file is read at most this large.
export const SEEN_MAX = 5000;
export const SEEN_BYTES = 4 * 1024 * 1024;

/** readSeen(file) -> Set of normalised URLs recorded so far; a missing file is an empty set. Never follows a link. */
export const readSeen = (file) => new Set(readEntries(file).map((e) => e.url));

/** readEntries(file) -> [{ url, from }] as recorded (first sighting of each URL). */
export function readEntries(file) {
  let fd;
  try {
    // O_NONBLOCK: a named pipe in its place never makes the hook wait; fstat then refuses it.
    fd = openSync(file, FS.O_RDONLY | FS.O_NOFOLLOW | FS.O_NONBLOCK);
  } catch (e) {
    if (e.code === "ENOENT") return [];
    throw e;
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) throw new Error("the seen-URL record is not a plain file");
    const len = Math.min(st.size, SEEN_BYTES);
    const buf = Buffer.alloc(len);
    let off = 0;
    while (off < len) {
      const n = readSync(fd, buf, off, len - off, off);
      if (n <= 0) break;
      off += n;
    }
    const out = [];
    const have = new Set();
    for (const line of buf.subarray(0, off).toString("utf8").split("\n")) {
      if (!line) continue;
      try {
        const o = JSON.parse(line);
        const n = normaliseUrl(o?.url);
        if (n && !have.has(n)) {
          have.add(n);
          out.push({ url: n, from: o.from === "search" ? "search" : "page" });
        }
      } catch {
        // a torn last line
      }
    }
    return out;
  } finally {
    closeSync(fd);
  }
}

/**
 * recordSeen(file, urls, from, runMax): append the URLs not yet recorded, with where they were seen ("search" |
 * "page"), keeping at most runMax of that kind in the whole run (and SEEN_MAX in all). The caller caps per result.
 */
export function recordSeen(file, urls, from, runMax = SEEN_MAX) {
  const st = lstatSync(file, { throwIfNoEntry: false });
  if (st && (!st.isFile() || st.isSymbolicLink())) throw new Error("the seen-URL record is not a plain file");
  const entries = readEntries(file);
  const have = new Set(entries.map((e) => e.url));
  const add = urls.map(normaliseUrl).filter((u) => u && !have.has(u));
  const room = Math.max(0, Math.min(SEEN_MAX - have.size, runMax - entries.filter((e) => e.from === from).length));
  const lines = [...new Set(add)].slice(0, room).map((url) => `${JSON.stringify({ url, from })}\n`).join("");
  if (lines) appendText(file, lines);
}

