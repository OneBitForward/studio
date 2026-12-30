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
// Rules: the config may hold only rules of a FAMILY this file defines, each with an exact grammar (today
// six: modern-web-guidance, a fixed list of package runners, then the package name; studio-confirm, the
// `studio confirm` command by its fixed spellings; studio-questions-withdraw, `studio questions
// withdraw` by the same spellings; studio-accept-check-files, accepting a Product Lead's check files;
// studio-console-remote, `studio console remote` and its alias `studio dashboard remote` by the same
// spellings; and tailscale-serve, `tailscale serve` and `tailscale funnel` on PATH or by a path). A rule outside every
// family refuses the whole config, so nothing is written. The merge is add-only and studio update and
// bootstrap run it, so a broad rule (Bash(*), Bash(git *)) would stay in the user's settings for good:
// adding a family is a code change here, reviewed by the gates, never a config edit alone.
//
// Writing: under a lock file next to the settings (O_EXCL, holding this run's pid and a random token; only
// that run removes it), the file is read again. Before a change, a timestamped backup is written beside it
// unless a studio backup with the same content exists (the newest BACKUPS_KEPT are kept). The new text goes
// to a temporary file in the same folder with the old file's mode (0600 for a new file), the file is read
// once more and compared (sha256 of its bytes, inode, size, mtime) with what was parsed, and a rename
// replaces it. If anything changed, or the run fails, nothing is replaced and this run's backup is removed.
// Node built-ins only.
import { createHash, randomBytes } from "node:crypto";
import { closeSync, constants, fchmodSync, fstatSync, fsyncSync, lstatSync, openSync, readFileSync, readdirSync, readSync, realpathSync, renameSync, statSync, unlinkSync, writeSync } from "node:fs";
import { basename, dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const REPO = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const MAX_SETTINGS = 1024 * 1024;
export const BACKUP_INFIX = ".studio-backup-";
const LOCK_SUFFIX = ".studio-lock";
const LOCK_WAIT_MS = 10_000;
const STALE_LOCK_MS = 10 * 60 * 1000;
export const BACKUPS_KEPT = 5;
const sha = (buf) => createHash("sha256").update(buf).digest("hex");

// The rule families the harness may manage. Each is an exact grammar; a config rule must match one, or the
// whole config is refused. Adding a family is a code change (gate-reviewed), never a config change alone.
// modern-web-guidance: Bash(<runner> *modern-web-guidance*) for these runners, or the bare binary
// Bash(modern-web-guidance*). The literal text always includes the package name, so a rule can never be only
// a runner or only wildcards, and it is anchored on the runner, so git, grep or studio commands that mention
// the name do not match.
export const RUNNERS = ["npx", "pnpx", "bunx", "bun x", "npm exec", "npm x", "npm install", "npm i", "npm add", "pnpm dlx", "yarn dlx"];
// studio-confirm: agents never run `studio confirm` (claude/STUDIO.md). Bash(<spelling>studio confirm*) for
// these spellings of the command, anchored at the start of the command: on PATH, the checkout-relative
// bin/studio and ./bin/studio, and an absolute, home-relative or parent-relative path that ends in
// /bin/studio. The literal text always includes "studio confirm", so git, grep or other studio commands that
// mention it do not match (test/claude-permissions.test.js has the match table).
export const CONFIRM_SPELLINGS = ["", "bin/", "./bin/", "/*/bin/", "~/*/bin/", "../*/bin/"];
// studio-questions-withdraw: agents never withdraw a Director question (claude/STUDIO.md). The same
// spellings, with the literal text "studio questions withdraw", so `studio questions --open` and the other
// questions commands agents use are not matched.
const escapeRe = (t) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
// studio-console-remote: agents never turn the Console's remote access on or off (it is the Director's
// command, docs/console-remote.md). The same spellings, for `studio console remote` and `studio dashboard
// remote` (dashboard is the original name of console, so it runs the same command).
// tailscale-serve: agents never change Tailscale Serve or Funnel, which decide what the tailnet (or the
// internet) can reach on this machine. `tailscale serve*` and `tailscale funnel*` on PATH, and by any path
// that ends in /tailscale or /Tailscale (the macOS app's CLI is .../Tailscale.app/Contents/MacOS/Tailscale).
export const FAMILIES = {
  "modern-web-guidance": new RegExp(`^Bash\\((?:(?:${RUNNERS.map(escapeRe).join("|")}) \\*)?modern-web-guidance\\*\\)$`),
  "studio-confirm": new RegExp(`^Bash\\((?:${CONFIRM_SPELLINGS.map(escapeRe).join("|")})studio confirm\\*\\)$`),
  "studio-questions-withdraw": new RegExp(`^Bash\\((?:${CONFIRM_SPELLINGS.map(escapeRe).join("|")})studio questions withdraw\\*\\)$`),
  // studio-accept-check-files: agents never accept a Product Lead's changed check files for the Director
  // (studio product accept-check-files), by the same spellings.
  "studio-accept-check-files": new RegExp(`^Bash\\((?:${CONFIRM_SPELLINGS.map(escapeRe).join("|")})studio product accept-check-files\\*\\)$`),
  "studio-console-remote": new RegExp(`^Bash\\((?:${CONFIRM_SPELLINGS.map(escapeRe).join("|")})studio (?:console|dashboard) remote\\*\\)$`),
  "tailscale-serve": /^Bash\((?:tailscale|\*\/tailscale|\*\/Tailscale) (?:serve|funnel)\*\)$/,
};
export const familyOf = (rule) => (typeof rule === "string" ? Object.keys(FAMILIES).find((f) => FAMILIES[f].test(rule)) ?? null : null);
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
  for (const r of deny) {
    if (!familyOf(r)) throw new PermissionsError(`config/claude-permissions.json has a rule outside the harness's rule families (${Object.keys(FAMILIES).join(", ")}): ${JSON.stringify(String(r).slice(0, 80))}; nothing was changed`);
  }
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
// settingsPathProblem: why PATH cannot be the settings file ("" when it can): absolute, no . or .. segment,
// no control characters (it may come from CLAUDE_CONFIG_DIR).
export function settingsPathProblem(path) {
  if (typeof path !== "string" || !isAbsolute(path)) return "the settings path must be absolute";
  if (/[\x00-\x1f\x7f]/.test(path)) return "the settings path has control characters";
  if (path.split("/").some((seg) => seg === "." || seg === "..")) return "the settings path has a . or .. segment";
  return "";
}

export function readSettings(path, { follow = false } = {}) {
  const problem = settingsPathProblem(path);
  if (problem) throw new PermissionsError(problem);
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

// lock: an exclusive lock file holding this run's pid and a random token. The returned unlock removes it only
// while it still holds that token. A lock that is not ours is never removed: after waitMs the run stops and
// says which file to delete when the run that made it is gone.
function lock(path, waitMs) {
  const file = `${path}${LOCK_SUFFIX}`;
  const mine = `${process.pid} ${randomBytes(16).toString("hex")}\n`;
  const until = Date.now() + waitMs;
  for (;;) {
    try {
      writeNew(file, Buffer.from(mine), 0o600);
      return () => {
        try {
          if (readSmall(file) === mine) unlinkSync(file);
        } catch {
          // gone, or not ours any more
        }
      };
    } catch (e) {
      if (e.code !== "EEXIST") throw new PermissionsError(`cannot write in ${dirname(path)}: ${e.code ?? e.message}; nothing changed`);
      if (Date.now() > until) throw new PermissionsError(lockMessage(path, file));
      sleep(25);
    }
  }
}

// readSmall: a small regular file's text, never through a link.
function readSmall(file) {
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.size > 256) return null;
    const buf = Buffer.alloc(st.size);
    readSync(fd, buf, 0, st.size, 0);
    return buf.toString("utf8");
  } finally {
    closeSync(fd);
  }
}

const alive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch (e) {
    return e.code === "EPERM";
  }
};

function lockMessage(path, file) {
  let pid = 0;
  let age = 0;
  try {
    pid = Number(/^(\d+) /.exec(readSmall(file) ?? "")?.[1] ?? 0);
    age = Date.now() - lstatSync(file).mtimeMs;
  } catch {
    // unreadable: treated as held
  }
  if (pid > 0 && !alive(pid) && age > STALE_LOCK_MS) {
    return `a stale lock from an earlier studio link (process ${pid}, gone) blocks ${path}; delete ${file}, then run studio link again`;
  }
  return `another studio link${pid > 0 ? ` (process ${pid})` : ""} is changing ${path} (lock ${file}); wait for it, or, if no studio link is running, delete ${file} and run studio link again`;
}

// Backups: <settings>.studio-backup-YYYYMMDD-HHMMSS[.n], regular files of this user, never overwritten.
const backupName = (base) => new RegExp(`^${escapeRe(base)}${escapeRe(BACKUP_INFIX)}\\d{8}-\\d{6}(?:\\.\\d{1,2})?$`);
function studioBackups(dir, base) {
  const re = backupName(base);
  const out = [];
  for (const f of readdirSync(dir).filter((n) => re.test(n)).sort()) {
    const p = join(dir, f);
    const st = lstatSync(p);
    if (st.isFile() && (typeof process.getuid !== "function" || st.uid === process.getuid()) && st.size <= MAX_SETTINGS) out.push(p);
  }
  return out;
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
  // Only rules of a known family ever reach a settings file, whoever calls this.
  for (const r of managed) if (!familyOf(r)) throw new PermissionsError(`refusing a rule outside the harness's rule families: ${JSON.stringify(String(r).slice(0, 80))}; nothing changed`);
  const problem = settingsPathProblem(path);
  if (problem) throw new PermissionsError(`${problem}; nothing changed`);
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
    // Backup: whenever this run changes an existing file, unless a studio backup with the same bytes exists.
    let backup = null;
    const base = basename(path);
    if (!cur.missing) {
      const want = sha(cur.raw);
      const known = studioBackups(dir, base).some((p) => {
        try {
          return sha(readFileSync(p)) === want;
        } catch {
          return false;
        }
      });
      if (!known) {
        const stem = join(dir, `${base}${BACKUP_INFIX}${stamp(now())}`);
        for (let n = 0; !backup; n++) {
          const name = n ? `${stem}.${n}` : stem;
          try {
            writeNew(name, cur.raw, 0o600);
            backup = name;
          } catch (e) {
            if (e.code !== "EEXIST" || n >= 99) throw new PermissionsError(`cannot write the backup ${name}: ${e.code ?? e.message}; nothing changed`);
          }
        }
      }
    }
    const dropBackup = () => {
      if (!backup) return;
      try {
        unlinkSync(backup);
      } catch {
        // already gone
      }
    };
    const tmp = join(dir, `.${base}.studio-${randomBytes(6).toString("hex")}.tmp`);
    try {
      writeNew(tmp, Buffer.from(text, "utf8"), mode);
    } catch (e) {
      dropBackup();
      throw new PermissionsError(`cannot write in ${dir}: ${e.code ?? e.message}; nothing changed`);
    }
    try {
      beforeRename();
      // Replace only the file that was parsed: read it again (no link, same checks) and compare its bytes
      // (sha256) and its inode, size and modification time; a file that was absent must still be absent.
      let again;
      try {
        again = readSettings(path);
      } catch {
        again = null;
      }
      const same = cur.missing
        ? Boolean(again && again.missing)
        : Boolean(again && !again.missing && sha(again.raw) === sha(cur.raw) && again.st.ino === cur.st.ino && again.st.size === cur.st.size && again.st.mtimeMs === cur.st.mtimeMs);
      if (!same) throw new PermissionsError(`${path} changed while studio link ran; nothing changed, run studio link again`);
      renameSync(tmp, path);
    } catch (e) {
      try {
        unlinkSync(tmp);
      } catch {
        // already gone
      }
      dropBackup();
      throw e instanceof PermissionsError ? e : new PermissionsError(`cannot replace ${path}: ${e.code ?? e.message}; nothing changed`);
    }
    // Keep the newest BACKUPS_KEPT studio backups (exact name pattern, regular files of this user only).
    const pruned = [];
    for (const old of studioBackups(dir, base).slice(0, -BACKUPS_KEPT)) {
      try {
        unlinkSync(old);
        pruned.push(old);
      } catch {
        // leave it
      }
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
    for (const old of pruned) log(`prune   ${old} (keeping the newest ${BACKUPS_KEPT} studio backups)`);
    if (cur.missing) log(`create  ${path} (mode 600)`);
    for (const r of add) log(`deny    ${r} (added to ${path})`);
    log(`added   ${add.length} harness deny rule${add.length === 1 ? "" : "s"} to ${path} (config/claude-permissions.json; see docs/web-guidance.md and docs/repo-health.md)`);
    return { added: add, created: cur.missing, backup };
  } finally {
    unlock();
  }
}

// check PATH MANAGED: one doctor record {status, title, fix, manual, detail}. Reads only (through a
// symbolic link too, since Claude Code reads it that way).
export function check(path, managed) {
  const bad = settingsPathProblem(path);
  if (bad) return { status: "fail", title: `harness deny rules not checked: ${bad} (${JSON.stringify(String(path).slice(0, 120))})`, fix: "set CLAUDE_CONFIG_DIR to an absolute folder, or unset it", manual: true, detail: "" };
  const detail = `Checked ${path} (STUDIO_CLAUDE_HOME, else CLAUDE_CONFIG_DIR, else ~/.claude). The studio blocks agents from running the upstream Modern Web Guidance package directly (they use studio web-guidance, the pinned and sandboxed copy) and from running studio confirm and studio questions withdraw, which only the Director may use (config/claude-permissions.json). studio link adds these rules and changes nothing else.`;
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
