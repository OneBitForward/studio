// A product's documents, read for the Director (studio product docs, Studio Console's document view). Read-only:
// only these fixed files in docs/products/<name>/ of the working copy that holds the product (the same one every
// other product command reads), each a regular file (never through a symbolic link, also not in a folder on the
// way, also not one swapped in between the check and the open), at most DOC_MAX bytes, valid UTF-8. The text was written by agents: callers treat it as untrusted and
// escape it on display. Node built-ins and the studio's own modules only.
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync, statSync } from "node:fs";
import { join, sep } from "node:path";
import { safeDir } from "./product-check.js";

/** The documents, in the order the lifecycle produces them: [id, file name, label]. */
export const PRODUCT_DOCS = Object.freeze([
  ["brief", "brief.md", "Brief"],
  ["spec", "spec.md", "Spec"],
  ["architecture", "architecture.md", "Architecture"],
  ["launch", "launch.md", "Launch"],
  ["status", "STATUS.md", "Status"],
]);
export const DOC_IDS = PRODUCT_DOCS.map(([id]) => id);
export const DOC_MAX = 1024 * 1024; // a full brief is up to about 480 KB
const UTF8 = new TextDecoder("utf-8", { fatal: true });

// For a terminal: C0 and C1 controls except LF and tab (so no escape sequence: no OSC 52 clipboard write, no screen
// clear), DEL, U+2028 and U+2029, and every format and default-ignorable character (bidi controls, zero-width
// characters, the byte order mark): the same set lib/research-doc.js strips from research.
const TERMINAL_STRIP = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u2028\u2029]|[\p{Cf}\p{Default_Ignorable_Code_Point}]/gu;

/** terminalText(s) -> s safe to print at a terminal: CRLF and CR as LF, then TERMINAL_STRIP removed. */
export const terminalText = (s) => String(s).replace(/\r\n?/g, "\n").replace(TERMINAL_STRIP, "");

/** docsPresent(root, name) -> the ids of the documents that exist as regular files (none when the folder is unsafe). */
export function docsPresent(root, name) {
  if (!safeDir(root, `docs/products/${name}`)) return [];
  return PRODUCT_DOCS.filter(([, file]) => lstatSync(join(root, "docs", "products", name, file), { throwIfNoEntry: false })?.isFile()).map(([id]) => id);
}

/**
 * readDoc(root, name, id) -> { id, file, label, text } or { id, file, label, problem } with problem one of
 * "unsafe-folder", "missing", "not-a-file", "too-large", "not-utf8". safeDir checks the folders on the way; O_NOFOLLOW
 * refuses a symbolic link as the file itself. A folder on the way swapped for a symbolic link after that check is
 * caught after the open: the file's real path must lie in the product's real docs folder (itself under the real
 * root), and the open descriptor must be that very file (same device and inode), else "unsafe-folder".
 */
export function readDoc(root, name, id) {
  const entry = PRODUCT_DOCS.find(([i]) => i === id);
  if (!entry) throw new Error(`unknown document: ${id}`);
  const [, file, label] = entry;
  const base = { id, file: `docs/products/${name}/${file}`, label };
  if (!safeDir(root, `docs/products/${name}`)) return { ...base, problem: "unsafe-folder" };
  const path = join(root, "docs", "products", name, file);
  let fd;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | (constants.O_NONBLOCK ?? 0));
  } catch (e) {
    return { ...base, problem: e.code === "ENOENT" ? "missing" : "not-a-file" };
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) return { ...base, problem: "not-a-file" };
    if (!openedInside(st, path, root, name)) return { ...base, problem: "unsafe-folder" };
    if (st.size > DOC_MAX) return { ...base, problem: "too-large" };
    const buf = Buffer.alloc(st.size);
    let got = 0;
    while (got < st.size) {
      const n = readSync(fd, buf, got, st.size - got, got);
      if (n <= 0) break;
      got += n;
    }
    try {
      return { ...base, text: UTF8.decode(buf.subarray(0, got)) };
    } catch {
      return { ...base, problem: "not-utf8" };
    }
  } finally {
    closeSync(fd);
  }
}

/**
 * openedInside(st, path, root, name) -> true when the open file (st: its fstat) is the one at the real path of path,
 * and that real path is in the product's real docs folder under the real root: no folder on the way was swapped for
 * a symbolic link between safeDir and the open. Exported for the tests.
 */
export function openedInside(st, path, root, name) {
  try {
    const real = realpathSync(path);
    const top = realpathSync(root);
    const folder = realpathSync(join(root, "docs", "products", name));
    if (folder !== join(top, "docs", "products", name) || !real.startsWith(folder + sep)) return false;
    const at = statSync(real);
    return at.dev === st.dev && at.ino === st.ino && at.isFile();
  } catch {
    return false;
  }
}
