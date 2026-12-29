// Harness-managed Claude Code permission rules (config/claude-permissions.json), merged into the user's
// Claude settings file by `studio link` and checked by `studio doctor` (claude-deny-rules).
//
//   node lib/claude-permissions.js link <settings.json> [--dry-run]
//   node lib/claude-permissions.js check <settings.json>
//
// The merge only ever adds the managed rules to permissions.deny. It never removes, reorders or changes an
// existing entry, never touches another key, and never adds allow rules, hooks or anything else. It refuses
// (and changes nothing) when the settings file is a symbolic link or not a regular file, is not owned by
// this user, is read-only, is larger than MAX_SETTINGS, is not valid UTF-8 JSON with an object at the top,
// has a permissions that is not an object or a permissions.deny that is not an array, or does not
// round-trip: the file is rewritten with JSON.stringify and the indentation it already uses, so it is
// changed only when JSON.parse followed by JSON.stringify gives back exactly the same text. Comments,
// duplicate keys, escapes such as \u00e9, numbers such as 1.0 and any other formatting do not survive that,
// so such a file is refused with a message rather than reformatted.
//
// Writing: under a lock file next to the settings (O_EXCL), the file is read again, a timestamped backup is
// written beside it before the first change the studio makes (only when no earlier studio backup exists),
// the new text goes to a temporary file in the same folder with the old file's mode (0600 for a new file),
// and a rename replaces the file. If the file changed between reading and the rename, nothing is replaced.
// Node built-ins only.
import { randomBytes } from "node:crypto";
import { closeSync, constants, fchmodSync, fstatSync, fsyncSync, lstatSync, openSync, readFileSync, readdirSync, readSync, realpathSync, renameSync, statSync, unlinkSync, writeSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const MAX_SETTINGS = 1024 * 1024;
export const BACKUP_INFIX = ".studio-backup-";
const LOCK_SUFFIX = ".studio-lock";
const LOCK_WAIT_MS = 10_000;
// A managed rule: a Bash rule with a plain command pattern (letters, digits, spaces, * and a few marks).
const RULE = /^Bash\([A-Za-z0-9 *._@/-]{1,120}\)$/;
const CONFIG_KEYS = new Set(["description", "approved", "deny"]);

export class PermissionsError extends Error {}

// loadManaged: the managed deny rules. Anything unexpected in the config file is an error, so a broken or
// widened config never reaches the user's settings.
export function loadManaged(repo = REPO) {
  let cfg;
  try {
    cfg = JSON.parse(readFileSync(join(repo, "config", "claude-permissions.json"), "utf8"));
  } catch {
    throw new PermissionsError("config/claude-permissions.json is missing or not valid JSON");
  }
  if (!cfg || typeof cfg !== "object" || Array.isArray(cfg)) throw new PermissionsError("config/claude-permissions.json is not an object");
  for (const k of Object.keys(cfg)) if (!CONFIG_KEYS.has(k)) throw new PermissionsError(`config/claude-permissions.json has an unknown key ${JSON.stringify(k)}; it manages deny rules only`);
  const deny = cfg.deny;
  if (!Array.isArray(deny) || deny.length === 0 || deny.length > 64) throw new PermissionsError("config/claude-permissions.json deny must be a list of 1 to 64 rules");
  for (const r of deny) if (typeof r !== "string" || !RULE.test(r)) throw new PermissionsError(`config/claude-permissions.json has an unexpected rule ${JSON.stringify(String(r).slice(0, 80))}`);
  if (new Set(deny).size !== deny.length) throw new PermissionsError("config/claude-permissions.json lists a rule twice");
  return [...deny];
}

const isPlainObject = (v) => v !== null && typeof v === "object" && !Array.isArray(v);

// parseSettings TEXT: {obj, indent, newline}, or a PermissionsError when the text is not an object that
// round-trips through JSON.parse and JSON.stringify with its own indentation.
export function parseSettings(text, where = "settings.json") {
  let obj;
  try {
    obj = JSON.parse(text);
  } catch {
    throw new PermissionsError(`${where} is not valid JSON (comments are not supported); fix it, then run studio link again`);
  }
  if (!isPlainObject(obj)) throw new PermissionsError(`${where} does not hold a JSON object`);
  const m = /^\{\n([ \t]+)"/.exec(text);
  const indent = m ? m[1] : "  ";
  const newline = text.endsWith("\n");
  const body = newline ? text.slice(0, -1) : text;
  if (JSON.stringify(obj, null, indent) !== body) {
    throw new PermissionsError(
      `${where} would not be rewritten exactly (its formatting, duplicate keys, escapes or numbers do not survive a JSON round trip); add the rules in config/claude-permissions.json to permissions.deny yourself, or format the file with 2-space JSON, then run studio link again`,
    );
  }
  return { obj, indent, newline };
}

// planMerge: which managed rules are missing, and the settings object with them appended to permissions.deny.
// Mutates and returns `obj` (a fresh parse); everything else in it is left exactly as it was.
export function planMerge(obj, managed, where = "settings.json") {
  if (Object.hasOwn(obj, "permissions") && !isPlainObject(obj.permissions)) throw new PermissionsError(`${where}: permissions is not an object; fix it by hand, then run studio link again`);
  const perms = Object.hasOwn(obj, "permissions") ? obj.permissions : null;
  if (perms && Object.hasOwn(perms, "deny") && !Array.isArray(perms.deny)) throw new PermissionsError(`${where}: permissions.deny is not a list; fix it by hand, then run studio link again`);
  const deny = perms && Object.hasOwn(perms, "deny") ? perms.deny : [];
  const add = managed.filter((r) => !deny.includes(r));
  if (add.length === 0) return { add, obj };
  if (!perms) obj.permissions = { deny: [...add] };
  else if (!Object.hasOwn(perms, "deny")) perms.deny = [...add];
  else deny.push(...add);
  return { add, obj };
}

// readSettings PATH {follow}: the settings file's text and stat, or {missing: true}. Refuses anything but
// a regular file of this user (with follow, a symbolic link is read through, for the read-only check).
export function readSettings(path, { follow = false } = {}) {
  if (typeof path !== "string" || !isAbsolute(path)) throw new PermissionsError("the settings path must be absolute");
  let st;
  try {
    st = follow ? statSync(path) : lstatSync(path);
  } catch (e) {
    if (e.code === "ENOENT") return { missing: true };
    throw new PermissionsError(`cannot read ${path}: ${e.code ?? e.message}`);
  }
  if (st.isSymbolicLink()) throw new PermissionsError(`${path} is a symbolic link; studio link changes only a regular file. Add the rules in config/claude-permissions.json to its target yourself`);
  if (!st.isFile()) throw new PermissionsError(`${path} is not a regular file; refusing to read it`);
  if (typeof process.getuid === "function" && st.uid !== process.getuid()) throw new PermissionsError(`${path} belongs to another user; refusing it`);
  if (st.size > MAX_SETTINGS) throw new PermissionsError(`${path} is larger than ${MAX_SETTINGS} bytes; refusing it`);
  let fd;
  try {
    fd = openSync(path, constants.O_RDONLY | constants.O_NONBLOCK | (follow ? 0 : constants.O_NOFOLLOW));
  } catch (e) {
    throw new PermissionsError(`cannot read ${path}: ${e.code ?? e.message}`);
  }
  try {
    const fst = fstatSync(fd);
    if (!fst.isFile() || fst.ino !== st.ino || fst.dev !== st.dev) throw new PermissionsError(`${path} changed while it was read; run studio link again`);
    const buf = Buffer.alloc(MAX_SETTINGS + 1);
    let n = 0;
    for (let r; n <= MAX_SETTINGS && (r = readSync(fd, buf, n, buf.length - n, null)) > 0; ) n += r;
    if (n > MAX_SETTINGS) throw new PermissionsError(`${path} is larger than ${MAX_SETTINGS} bytes; refusing it`);
    const raw = buf.subarray(0, n);
    const text = raw.toString("utf8");
    if (!Buffer.from(text, "utf8").equals(raw)) throw new PermissionsError(`${path} is not valid UTF-8; refusing it`);
    return { missing: false, text, raw: Buffer.from(raw), st: fst };
  } finally {
    closeSync(fd);
  }
}

const sleep = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
const stamp = (d) => d.toISOString().replace(/[-:]/g, "").replace("T", "-").slice(0, 15);

// writeNew: a new file, created exclusively (never through a link, never over a file), with MODE.
function writeNew(path, data, mode) {
  const fd = openSync(path, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try {
    fchmodSync(fd, mode);
    for (let off = 0; off < data.length; ) off += writeSync(fd, data, off, data.length - off);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function lock(path, waitMs) {
  const file = `${path}${LOCK_SUFFIX}`;
  const until = Date.now() + waitMs;
  for (;;) {
    try {
      const fd = openSync(file, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
      writeSync(fd, `${process.pid}\n`);
      closeSync(fd);
      return () => {
        try {
          unlinkSync(file);
        } catch {
          // already gone
        }
      };
    } catch (e) {
      if (e.code !== "EEXIST") throw new PermissionsError(`cannot write in ${dirname(path)}: ${e.code ?? e.message}; nothing changed`);
      if (Date.now() > until) throw new PermissionsError(`another studio link is changing ${path} (lock ${file}); if none is running, delete that lock file and run studio link again`);
      sleep(25);
    }
  }
}

function checkFolder(dir) {
  let st;
  try {
    st = lstatSync(dir);
  } catch {
    throw new PermissionsError(`${dir} does not exist; nothing changed`);
  }
  // The Claude folder itself may be a link (dotfiles); the folder it points at must be this user's and private to writes.
  if (st.isSymbolicLink()) st = statSync(dir);
  if (!st.isDirectory()) throw new PermissionsError(`${dir} is not a folder; nothing changed`);
  if (typeof process.getuid === "function" && st.uid !== process.getuid()) throw new PermissionsError(`${dir} belongs to another user; nothing changed`);
  if (st.mode & 0o022) throw new PermissionsError(`${dir} is writable by other users; tighten it (chmod go-w) first; nothing changed`);
}

// link PATH MANAGED: add the missing managed rules to permissions.deny. Returns {added, created, backup}.
export function link(path, managed, { dryRun = false, log = () => {}, now = () => new Date(), beforeRename = () => {}, lockWaitMs = LOCK_WAIT_MS } = {}) {
  const where = path;
  if (dryRun) {
    const cur = readSettings(path);
    if (cur.missing) {
      for (const r of managed) log(`[dry-run] deny    ${r} (would create ${path})`);
      return { added: [...managed], created: true, backup: null };
    }
    if (!(cur.st.mode & 0o200)) throw new PermissionsError(`${path} is read-only; refusing to replace it`);
    const { obj } = parseSettings(cur.text, where);
    const { add } = planMerge(obj, managed, where);
    if (add.length === 0) log(`ok      ${path} has the ${managed.length} harness deny rules`);
    for (const r of add) log(`[dry-run] deny    ${r} (would be added to ${path})`);
    return { added: add, created: false, backup: null };
  }
  const dir = dirname(path);
  checkFolder(dir);
  const unlock = lock(path, lockWaitMs);
  try {
    const cur = readSettings(path);
    let text;
    let mode = 0o600;
    let add;
    if (cur.missing) {
      add = [...managed];
      text = `${JSON.stringify({ permissions: { deny: add } }, null, 2)}\n`;
    } else {
      if (!(cur.st.mode & 0o200)) throw new PermissionsError(`${path} is read-only; refusing to replace it`);
      mode = cur.st.mode & 0o777;
      const parsed = parseSettings(cur.text, where);
      ({ add } = planMerge(parsed.obj, managed, where));
      if (add.length === 0) {
        log(`ok      ${path} has the ${managed.length} harness deny rules`);
        return { added: [], created: false, backup: null };
      }
      text = JSON.stringify(parsed.obj, null, parsed.indent) + (parsed.newline ? "\n" : "");
    }
    let backup = null;
    if (!cur.missing && !readdirSync(dir).some((f) => f.startsWith(`${basename(path)}${BACKUP_INFIX}`))) {
      const base = join(dir, `${basename(path)}${BACKUP_INFIX}${stamp(now())}`);
      for (let n = 0; !backup; n++) {
        const name = n ? `${base}.${n}` : base;
        try {
          writeNew(name, cur.raw, 0o600);
          backup = name;
        } catch (e) {
          if (e.code !== "EEXIST" || n > 20) throw new PermissionsError(`cannot write the backup ${name}: ${e.code ?? e.message}; nothing changed`);
        }
      }
    }
    const tmp = join(dir, `.${basename(path)}.studio-${randomBytes(6).toString("hex")}.tmp`);
    try {
      writeNew(tmp, Buffer.from(text, "utf8"), mode);
    } catch (e) {
      throw new PermissionsError(`cannot write in ${dir}: ${e.code ?? e.message}; nothing changed`);
    }
    try {
      beforeRename();
      // Replace only the file that was read: same inode, size and modification time (or still absent).
      const now2 = lstatSync(path, { throwIfNoEntry: false });
      const same = cur.missing ? !now2 : now2 && now2.isFile() && now2.ino === cur.st.ino && now2.size === cur.st.size && now2.mtimeMs === cur.st.mtimeMs;
      if (!same) throw new PermissionsError(`${path} changed while studio link ran; nothing changed, run studio link again`);
      renameSync(tmp, path);
    } catch (e) {
      try {
        unlinkSync(tmp);
      } catch {
        // already gone
      }
      throw e instanceof PermissionsError ? e : new PermissionsError(`cannot replace ${path}: ${e.code ?? e.message}; nothing changed`);
    }
    try {
      const dfd = openSync(dir, constants.O_RDONLY);
      try {
        fsyncSync(dfd);
      } finally {
        closeSync(dfd);
      }
    } catch {
      // best effort: some file systems do not sync folders
    }
    if (backup) log(`backup  ${path} -> ${backup}`);
    if (cur.missing) log(`create  ${path} (mode 600)`);
    for (const r of add) log(`deny    ${r} (added to ${path})`);
    return { added: add, created: cur.missing, backup };
  } finally {
    unlock();
  }
}

// check PATH MANAGED: one doctor record {status, title, fix, manual, detail}. Reads only (through a
// symbolic link too, since Claude Code reads it that way).
export function check(path, managed) {
  const detail = "The studio blocks agents from running the upstream Modern Web Guidance package directly (config/claude-permissions.json); they use studio web-guidance, the pinned and sandboxed copy. studio link adds these rules and changes nothing else.";
  let isLink = false;
  try {
    isLink = lstatSync(path).isSymbolicLink();
  } catch {
    // missing: handled below
  }
  let cur;
  try {
    cur = readSettings(path, { follow: true });
  } catch (e) {
    return { status: "fail", title: `harness deny rules not checked: ${e.message}`, fix: "bin/studio link", manual: false, detail };
  }
  if (cur.missing) return { status: "fail", title: `harness deny rules missing: ${path} does not exist`, fix: "bin/studio link", manual: false, detail };
  let obj;
  try {
    obj = JSON.parse(cur.text);
  } catch {
    return { status: "fail", title: `harness deny rules not checked: ${path} is not valid JSON`, fix: "fix the JSON in the settings file, then run bin/studio link", manual: true, detail };
  }
  const deny = isPlainObject(obj) && isPlainObject(obj.permissions) && Array.isArray(obj.permissions.deny) ? obj.permissions.deny : [];
  const missing = managed.filter((r) => !deny.includes(r));
  if (missing.length === 0) return { status: "pass", title: `all ${managed.length} harness deny rules are in ${path}`, fix: "", manual: false, detail };
  return {
    status: "fail",
    title: `${missing.length} of ${managed.length} harness deny rules missing from ${path}`,
    fix: isLink ? "add the rules in config/claude-permissions.json to the settings file the link points at" : "bin/studio link",
    manual: isLink,
    detail: `Missing: ${missing.join(", ")}. ${detail}`,
  };
}

// ---------- command line ----------

const USAGE = "usage: node lib/claude-permissions.js link <settings.json> [--dry-run] | check <settings.json>";

export function main(argv, { out = process.stdout, err = process.stderr, repo = REPO } = {}) {
  const [sub, path, ...rest] = argv;
  try {
    if (sub === "check" && path && rest.length === 0) {
      const r = check(path, loadManaged(repo));
      out.write(["status", "title", "fix", "manual", "detail"].map((k) => `${k} ${String(r[k]).replace(/[\r\n\t]/g, " ")}`).join("\n") + "\n");
      return 0;
    }
    if (sub === "link" && path && (rest.length === 0 || (rest.length === 1 && rest[0] === "--dry-run"))) {
      link(path, loadManaged(repo), { dryRun: rest[0] === "--dry-run", log: (s) => out.write(`${s}\n`) });
      return 0;
    }
    err.write(`${USAGE}\n`);
    return 2;
  } catch (e) {
    if (!(e instanceof PermissionsError)) throw e;
    err.write(`studio link: ${e.message}\n`);
    return 1;
  }
}

function isMain() {
  if (!process.argv[1]) return false;
  try {
    return import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href;
  } catch {
    return false;
  }
}

if (isMain()) process.exitCode = main(process.argv.slice(2));
