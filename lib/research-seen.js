// The research run's record of the addresses it has seen (search results, links on pages it read): the store the
// fetch rule checks ("this exact normalised address was seen in this run"). Research only; the Product Lead keeps
// lib/seen-urls.js. Node built-ins only.
//
// A research run has no volume limit, so this store must stay cheap however long the run gets. Each address is kept
// as the 32-byte sha-256 digest of its normalised form, in one of 4096 shard files named by the digest's first three
// hex characters (<run>/seen/abc). A lookup reads one shard; recording a page's links reads and appends to at most
// one shard per link. With the hard total of SEEN_TOTAL_MAX addresses a shard holds about 500 digests (16 KB) on
// average, so the work per hook call does not grow with the run. Exact semantics: the digest of the exact normalised
// address, never a prefix or a host. No duplicates: recording checks the shard under the run's lock. The total is
// kept in <run>/seen/count, written under the same lock; at SEEN_TOTAL_MAX no more addresses are recorded and the
// fetch refusal says so (64 MB of digests at most).
//
// Fails closed: a shard, the count or the folder that is not a plain file or folder of this run (a link, a pipe, a
// device), a damaged count, or a lock that cannot be taken throws; the hook then exits 2 and the call stays denied.
import { createHash } from "node:crypto";
import { closeSync, constants as FS, fstatSync, lstatSync, mkdirSync, openSync, readSync, renameSync, unlinkSync, writeSync } from "node:fs";
import { join } from "node:path";
import { withLock } from "./web-hook-io.js";

export const SEEN_DIR = "seen";
export const DIGEST_BYTES = 32;
export const SHARD_HEX = 3;
// The hard total for one run: 2,000,000 addresses, 64 MB of digests.
export const SEEN_TOTAL_MAX = 2_000_000;
export const FULL_MESSAGE = `this run has recorded the most addresses one run can (${SEEN_TOTAL_MAX.toLocaleString("en-US")}); read pages among the addresses already seen, or write the document`;

/** digestOf(url) -> the 32-byte sha-256 digest of the normalised address. */
export const digestOf = (url) => createHash("sha256").update(String(url), "utf8").digest();
const shardName = (d) => d.toString("hex").slice(0, SHARD_HEX);

/** seenDir(run) -> <run>/seen, made (0700) when missing; anything but a plain folder of its own throws. */
export function seenDir(run, { create = false } = {}) {
  const dir = join(run, SEEN_DIR);
  let st = lstatSync(dir, { throwIfNoEntry: false });
  if (!st && create) {
    try {
      mkdirSync(dir, { mode: 0o700 });
    } catch (e) {
      // Another hook made it first: what is there is checked below like any other.
      if (e.code !== "EEXIST") throw e;
    }
    st = lstatSync(dir);
  }
  if (st && (!st.isDirectory() || st.isSymbolicLink())) throw new Error("the seen-address record is not a plain folder");
  return st ? dir : null;
}

// readPlain(file, max) -> Buffer (empty when missing); never through a link, never waiting on a pipe.
function readPlain(file, max) {
  let fd;
  try {
    fd = openSync(file, FS.O_RDONLY | FS.O_NOFOLLOW | FS.O_NONBLOCK);
  } catch (e) {
    if (e.code === "ENOENT") return Buffer.alloc(0);
    throw new Error("the seen-address record cannot be read");
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.size > max) throw new Error("the seen-address record is not a plain file of its size");
    const buf = Buffer.alloc(st.size);
    let off = 0;
    while (off < st.size) {
      const n = readSync(fd, buf, off, st.size - off, off);
      if (n <= 0) break;
      off += n;
    }
    return buf.subarray(0, off);
  } finally {
    closeSync(fd);
  }
}

const readShard = (dir, name) => readPlain(join(dir, name), SEEN_TOTAL_MAX * DIGEST_BYTES);

// inShard(buf, d): whether the shard holds the digest (whole entries only: a torn last entry never matches).
function inShard(buf, d) {
  const whole = buf.length - (buf.length % DIGEST_BYTES);
  for (let i = 0; i < whole; i += DIGEST_BYTES) if (buf.compare(d, 0, DIGEST_BYTES, i, i + DIGEST_BYTES) === 0) return true;
  return false;
}

/** seenHas(run, url) -> whether this exact normalised address was recorded in this run (reads one shard). */
export function seenHas(run, url) {
  const dir = seenDir(run);
  if (!dir || typeof url !== "string") return false;
  const d = digestOf(url);
  return inShard(readShard(dir, shardName(d)), d);
}

/** seenCount(run) -> how many addresses the run has recorded. */
export function seenCount(run) {
  const dir = seenDir(run);
  if (!dir) return 0;
  const text = readPlain(join(dir, "count"), 64).toString("utf8").trim();
  if (text === "") return 0;
  if (!/^\d{1,9}$/.test(text)) throw new Error("the seen-address count is damaged");
  return Number(text);
}

/** seenFull(run, max) -> whether the run has recorded its most addresses. */
export const seenFull = (run, max = SEEN_TOTAL_MAX) => seenCount(run) >= max;

function append(file, buf) {
  const fd = openSync(file, FS.O_WRONLY | FS.O_APPEND | FS.O_CREAT | FS.O_NOFOLLOW | FS.O_NONBLOCK, 0o600);
  try {
    if (!fstatSync(fd).isFile()) throw new Error("the seen-address record is not a plain file");
    writeSync(fd, buf);
  } finally {
    closeSync(fd);
  }
}

/**
 * recordSeen(run, urls, { max }) -> { added, full }: records the normalised addresses not yet seen, under the run's
 * lock (no duplicates; the total never passes max). urls: already normalised and capped per result by the caller.
 */
export function recordSeen(run, urls, { max = SEEN_TOTAL_MAX } = {}) {
  return withLock(join(run, "seen.lock"), () => {
    const dir = seenDir(run, { create: true });
    let total = seenCount(run);
    const shards = new Map();
    const pending = new Map();
    let added = 0;
    for (const url of new Set(urls.filter((u) => typeof u === "string" && u))) {
      if (total >= max) break;
      const d = digestOf(url);
      const name = shardName(d);
      if (!shards.has(name)) shards.set(name, readShard(dir, name));
      const extra = pending.get(name) ?? [];
      if (inShard(shards.get(name), d) || extra.some((x) => x.equals(d))) continue;
      extra.push(d);
      pending.set(name, extra);
      total++;
      added++;
    }
    for (const [name, list] of pending) append(join(dir, name), Buffer.concat(list));
    if (added) {
      const tmp = join(dir, `count.${process.pid}.tmp`);
      // A fresh file of its own: never through a link, never an existing one (a leftover from a killed hook is removed first).
      try {
        unlinkSync(tmp);
      } catch {
        // none
      }
      const fd = openSync(tmp, FS.O_WRONLY | FS.O_CREAT | FS.O_EXCL | FS.O_NOFOLLOW, 0o600);
      try {
        writeSync(fd, `${total}\n`);
      } finally {
        closeSync(fd);
      }
      renameSync(tmp, join(dir, "count"));
    }
    return { added, full: total >= max };
  });
}
