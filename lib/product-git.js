// Shared helpers of the studio product commands, on Node built-ins and lib/product-check.js (shown) only: the
// refusal types, argument parsing, the one way git is run (no fsmonitor, hooks, attributes file or external diff;
// an allowlisted environment; safeConfig's filter overrides) and the nested-repository check. A leaf for the
// product commands: lib/product.js, lib/approvals.js and lib/product-lead-tools.js import it; it imports none of them.
import { execFileSync } from "node:child_process";
import { lstatSync, readdirSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { shown } from "./product-check.js";

const GIT_ENV = { GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0", GIT_CONFIG_NOSYSTEM: "1" };

export class UsageError extends Error {}
export class Refusal extends Error {
  /** code: a stable reason a reader may branch on (for example "several-repos"); null for most refusals. */
  constructor(message, code = null) {
    super(message);
    this.code = code;
  }
}

export function parseArgs(argv, spec) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a.startsWith("--")) {
      const key = a.slice(2);
      if (!Object.hasOwn(spec, key)) throw new UsageError(`unknown option ${shown(a, 40)}`);
      if (spec[key] === "flag") out[key] = true;
      else {
        if (i + 1 >= argv.length || argv[i + 1].startsWith("--")) throw new UsageError(`${a} needs a value`);
        if (Object.hasOwn(out, key)) throw new UsageError(`${a} given twice`);
        out[key] = argv[++i];
      }
    } else out._.push(a);
  }
  return out;
}

// Every git call ignores the checkout's fsmonitor, hooks and external diff program: all are programs a
// repository's config can name, and this command must not run them.
export const GIT_SAFE = ["-c", "core.fsmonitor=", "-c", "core.hooksPath=/dev/null", "-c", "core.attributesFile=/dev/null", "-c", "diff.external="];

/**
 * gitEnv(env): git's environment from an allowlist. HOME (and XDG_CONFIG_HOME) find the user's global config,
 * which is trusted and holds the credential helper an https fetch uses; SSH_AUTH_SOCK serves an ssh origin.
 * No GIT_* variable, proxy setting (http_proxy, https_proxy, all_proxy, no_proxy in any case) or SSL_CERT_*
 * of the caller reaches git.
 */
export function gitEnv(env = process.env) {
  const out = { PATH: env.PATH ?? "/usr/bin:/bin", ...GIT_ENV };
  for (const [k, v] of Object.entries(env)) {
    if (typeof v !== "string") continue;
    if (["HOME", "TMPDIR", "LANG", "XDG_CONFIG_HOME", "SSH_AUTH_SOCK"].includes(k) || k.startsWith("LC_")) out[k] = v;
  }
  return out;
}

export function git(dir, args, { timeout = 30_000, input, maxBuffer = 16 * 1024 * 1024, encoding = "utf8" } = {}) {
  const out = execFileSync("git", [...GIT_SAFE, "-C", dir, ...args], { encoding, input, maxBuffer, stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"], env: gitEnv(), timeout });
  return encoding === "buffer" ? out : out.trim();
}
/**
 * safeConfig(wt) -> the -c overrides of a commit, added to GIT_SAFE (fsmonitor, hooks, attributes file and
 * diff.external off): every filter driver any git config defines gets empty clean, smudge and process commands
 * (a .gitattributes the Product Lead writes could name one), no signing, no pager, no automatic gc or maintenance.
 */
export function safeConfig(wt) {
  let names = "";
  try {
    names = git(wt, ["config", "-z", "--name-only", "--get-regexp", "^filter\\."]);
  } catch {
    names = ""; // none set (git config exits 1)
  }
  const drivers = new Set();
  for (const n of names.split("\0").filter(Boolean)) {
    const d = n.slice("filter.".length, n.lastIndexOf("."));
    if (!/^[A-Za-z0-9_.-]{1,100}$/.test(d)) throw new Refusal(`a git filter has an unusual name (${shown(d, 60)}); refusing to commit with it configured`);
    drivers.add(d);
  }
  const out = ["-c", "commit.gpgSign=false", "-c", "core.pager=cat", "-c", "gc.auto=0", "-c", "maintenance.auto=false"];
  for (const d of [...drivers].sort()) for (const k of ["clean", "smudge", "process"]) out.push("-c", `filter.${d}.${k}=`);
  for (const d of [...drivers].sort()) out.push("-c", `filter.${d}.required=false`);
  return out;
}

/** homeAsTilde(text, home): the home folder written as ~, so a message shows no absolute home path. */
export function homeAsTilde(text, home) {
  const s = String(text);
  if (typeof home !== "string" || !isAbsolute(home) || home.length < 2) return s;
  const h = home.replace(/\/+$/, "");
  return s.replace(new RegExp(`${h.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?=/|$|[^A-Za-z0-9._-])`, "g"), "~");
}

const MAX_WALK = 50_000;
const DOT_GIT = /^\.git$/i;

/**
 * nestedGit(root, specs): refuses (code "nested-git") when anything named .git in any spelling (on a
 * case-insensitive file system .Git is a repository to git) sits next to a folder on the way to a covered path, or
 * anywhere below a covered folder (node_modules is not walked). specs: [{ path }], a path ending in "/" a folder.
 * The root's own .git is the working copy's and is not looked at.
 */
export function nestedGit(root, specs) {
  const refuse = (rel) => {
    throw new Refusal(`${rel} is a nested git folder on a covered path; remove it (a working copy must not hold another repository there)`, "nested-git");
  };
  let seen = 0;
  const walk = (rel, depth) => {
    let list;
    try {
      list = readdirSync(join(root, rel), { withFileTypes: true });
    } catch {
      return;
    }
    for (const e of list) {
      if (++seen > MAX_WALK) throw new Refusal(`more than ${MAX_WALK} entries below the covered folders`, "too-many");
      const child = `${rel}/${e.name}`;
      if (DOT_GIT.test(e.name)) refuse(child);
      // node_modules is installed, ignored by git and never committed or covered: not walked.
      if (e.isDirectory() && !e.isSymbolicLink() && depth < 32 && e.name !== "node_modules") walk(child, depth + 1);
    }
  };
  for (const s of specs) {
    const parts = s.path.replace(/\/$/, "").split("/");
    for (let i = 0; i < parts.length; i++) {
      if (DOT_GIT.test(parts[i])) refuse(parts.slice(0, i + 1).join("/"));
      if (i === 0) continue;
      // A sibling spelled .git next to any folder on the way would make git find another repository there.
      const dir = parts.slice(0, i).join("/");
      let names = [];
      try {
        names = readdirSync(join(root, dir));
      } catch {
        names = [];
      }
      for (const n of names) if (DOT_GIT.test(n)) refuse(`${dir}/${n}`);
    }
    if (s.path.endsWith("/")) {
      const st = lstatSync(join(root, s.path), { throwIfNoEntry: false });
      if (st && st.isDirectory() && !st.isSymbolicLink()) walk(s.path.replace(/\/$/, ""), 0);
    }
  }
}
