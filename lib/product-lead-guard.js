// The Product Lead session's checks guard: a Claude Code PreToolUse hook (settings written by lib/product-lead.js).
//
//   node lib/product-lead-guard.js <state>/product-lead/<name> <name>      (stdin: the hook input; stdout: the decision)
//
// The rule (Product Director, 2026-12-29): the Product Lead runs the repository's check commands without asking only
// while it has not changed the files that decide what those commands execute; once it has, those commands ask
// at the Product Lead's terminal. `studio product start` takes the baseline (writeBaseline) before the Product Lead starts:
// a hash of every guarded file as it is on disk then, so changes the Director had already made do not count.
//
// What the hook answers (Claude Code 2.1.352, verified against the installed binary; see docs/product-kickoff.md):
//   - {"hookSpecificOutput": {"hookEventName": "PreToolUse", "permissionDecision": "ask", ...Reason}} makes
//     Claude Code show its permission prompt with the reason, even when an allow rule matches the command;
//     a deny rule still wins over it. Nothing on stdout leaves the decision to the normal rules.
//   - It never answers "allow": a hook's allow skips the prompt for commands no rule allows.
//   - A hook that exits 1, prints something else or times out FAILS OPEN (the allowed command runs). So this
//     hook answers "ask" itself on every error it can catch, its work is bounded (LIMITS, well inside the
//     hook timeout), and its command line ends in `|| exit 2`: exit 2 makes Claude Code refuse the tool call.
//   - It runs for every tool (matcher "*"): the Monitor tool runs shell commands under the Bash rules too, and
//     a subagent's tool calls go through the same hooks. Any tool input with a string `command` is read.
//
// What this does NOT close, and does not pretend to: `npm test` runs the test files and the source files, and
// the Product Lead writes those. A Product Lead steered by a web page can put any code in a test and run it with an
// unchanged package.json. The guard only stops the short ways round: a changed script, hook or runner config
// that turns an allowed check into another command. The measure that would stop a push or an upload from test
// code is running the checks without network (Claude Code's sandbox; see docs/product-kickoff.md).
//
// Files it writes, both 0600 in the Product Lead's state folder (outside the worktree; the Product Lead may not read or
// edit it): guard-baseline.json (start) and guard.json, {event: "guard-ask", files: [label, ... at most 10], ts}
// when it asked. Labels are names from the guarded list, validated again on reading. Node built-ins only.
import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readFileSync, readlinkSync, readSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync, writeSync } from "node:fs";
import { basename, dirname, isAbsolute, join, relative, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { validDir } from "./product-lead-hook.js";

export const BASELINE_FILE = "guard-baseline.json";
export const GUARD_FILE = "guard.json";
export const AUDIT_FILE = "guard-audit.jsonl";
// Where the Director acted: the terminal (cli), Studio Console on this machine (console), or Studio Console from
// an allowlisted device over Tailscale (console-remote, with that device's name as remote access stores it).
export const ACCEPT_SOURCES = Object.freeze(["cli", "console", "console-remote"]);
export const DEVICE_NAME_RE = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/; // lib/console-remote.js DEVICE_RE
// sourceFields VIA DEVICE: the {via, device?} an audit line records, or a GuardError. A device name comes with
// console-remote and only with it.
export function sourceFields(via, device) {
  if (!ACCEPT_SOURCES.includes(via)) throw new GuardError("an acceptance is recorded as given at the terminal (cli) or in Studio Console (console, console-remote)");
  if (via === "console-remote" ? typeof device !== "string" || !DEVICE_NAME_RE.test(device) : device !== undefined) throw new GuardError("a device name is recorded with console-remote, and only with it");
  return via === "console-remote" ? { via, device } : { via };
}
const MAX_INPUT = 1024 * 1024;
const MAX_COMMAND = 64 * 1024;
export const PREFIX = "Studio checks guard:";
// plainText(s): a product-lead-controlled name (an npm option, a folder) as it may appear in a reason Claude Code
// shows at the terminal: only plain characters, nothing that could steer the terminal.
const plainText = (s, max = 40) => String(s).slice(0, max).replace(/[^A-Za-z0-9._@+=\/:-]/g, "?");

/** labelText(label): any changed label made safe to print at a terminal (never dropped): unusual characters,
 * such as a space or a control character in a folder name, become "?". */
export const labelText = (label) => String(label).slice(0, 300).replace(/[^A-Za-z0-9._@+=\/:#-]/g, "?");

// Bounds of one check. Anything over a bound answers "ask" (never a silent pass). `ms` stays far below the hook
// timeout in the settings (30 s), because a hook that times out fails open.
export const LIMITS = Object.freeze({ entries: 100_000, depth: 24, files: 2_000, fileBytes: 1024 * 1024, hookFiles: 64, ms: 8_000, baselineBytes: 8 * 1024 * 1024 });

// ---------- what is guarded ----------

// The guarded files, by file name, anywhere in the worktree (so every workspace package is covered, also one
// added later) except inside node_modules and the worktree's own .git. Names are compared without case: on a
// case-insensitive file system (macOS by default) PACKAGE.JSON is package.json to npm. Each entry: why changing it changes what an allowed check
// runs. Deliberately NOT guarded: tsconfig*.json (it names no program; tsc runs no plugins, and `paths` can only
// point imports at other product-lead-written files, which are the residual anyway), .env files and .nvmrc (data;
// nothing in the Product Lead's environment loads them as config), and test and source files (the residual above).
export const GUARDED = Object.freeze([
  // npm reads scripts (what npm test and npm run run), config (npm_package_config_* in scripts), workspaces and
  // the hook and runner settings from it. Only the keys in PACKAGE_KEYS count, so a changed description or
  // dependency list does not ask; an unparsable file counts as changed.
  { name: "package.json", re: /^package\.json$/i },
  // npm ci installs exactly what the lockfile names, from any URL it gives.
  { name: "package-lock.json", re: /^(?:package-lock|npm-shrinkwrap)\.json$/i },
  // npm config: script-shell and node-options name the program a script runs in; registry, where npm ci fetches.
  { name: ".npmrc", re: /^\.npmrc$/i },
  // husky's git hooks (and its _/ runner), run by git commit.
  { name: ".husky/", dir: ".husky" },
  // The usual core.hooksPath folder of projects without husky.
  { name: ".githooks/", dir: ".githooks" },
  // The commands lint-staged runs on staged files from the pre-commit hook.
  { name: "lint-staged config", re: /^(?:lint-staged\.config\.[a-z]+|\.lintstagedrc(?:\.[a-z]+)?)$/i },
  // simple-git-hooks and pre-commit: the hook commands themselves.
  { name: "simple-git-hooks config", re: /^\.?simple-git-hooks\.[a-z]+$/i },
  { name: ".pre-commit-config.yaml", re: /^\.pre-commit-config\.ya?ml$/i },
  // Which tasks turbo runs for a script, and the commands nx targets run.
  { name: "turbo.json", re: /^turbo\.jsonc?$/i },
  { name: "nx.json, project.json", re: /^(?:nx|project)\.json$/i },
  // Test runner configs: setup files, global setup, reporters and plugins they load; playwright's webServer is
  // a command it starts. vitest also reads the vite config.
  { name: "vitest config", re: /^vitest\.(?:config|workspace|projects)\.[a-z]+$/i },
  { name: "vite config", re: /^vite\.config\.[a-z]+$/i },
  { name: "jest config", re: /^jest\.config\.[a-z]+$/i },
  { name: "playwright config", re: /^playwright\.config\.[a-z]+$/i },
  { name: "mocha config", re: /^\.mocharc(?:\.[a-z]+)?$/i },
  { name: "ava config", re: /^ava\.config\.[a-z]+$/i },
  { name: "c8 and nyc config", re: /^\.(?:c8rc|nycrc)(?:\.[a-z]+)?$/i },
  // npm run lint loads the eslint config and the plugins it names; lint-staged usually runs prettier, which loads
  // the plugins its config names; jest's default transform loads the babel config.
  { name: "eslint config", re: /^(?:eslint\.config\.[a-z]+|\.eslintrc(?:\.[a-z]+)?)$/i },
  { name: "prettier config", re: /^(?:prettier\.config\.[a-z]+|\.prettierrc(?:\.[a-z]+)?)$/i },
  { name: "babel config", re: /^(?:babel\.config\.[a-z]+|\.babelrc(?:\.[a-z]+)?)$/i },
  // turbo's local config (.turbo/config.json): it can point turbo at a remote cache that serves task output.
  { name: ".turbo/config.json", path: /(?:^|\/)\.turbo\/config\.json$/i },
  // A .git below the worktree's root is a nested repository: git commands run there read its config
  // (core.fsmonitor and hooks run programs). The worktree's own .git (a file naming its repository) counts too.
  { name: ".git", re: /^\.git$/i },
]);

// The package.json keys that decide what a check runs: scripts; config (npm_package_config_* in scripts);
// workspaces (what --workspaces runs); the hook tools' settings; the runner settings read from package.json.
export const PACKAGE_KEYS = Object.freeze(["scripts", "config", "workspaces", "lint-staged", "husky", "simple-git-hooks", "pre-commit", "jest", "mocha", "ava", "c8", "nyc", "eslintConfig", "prettier", "babel"]);

// Folders the walk never enters: dependencies (edits there are denied by the settings, and npm ci restores
// them from the guarded lockfile). A .git folder is recorded, not entered. Compared in lower case.
const SKIP_DIRS = new Set(["node_modules"]);
const HOOK_DIRS = new Set(GUARDED.filter((g) => g.dir).map((g) => g.dir));
const lower = (s) => s.toLowerCase();

/** guardedPath(rel): a relative path the guard watches (by file name, or inside a hook folder). */
export function guardedPath(rel) {
  if (typeof rel !== "string" || rel === "") return false;
  const parts = rel.split("/");
  if (parts.some((p) => p === "" || p === "." || p === "..")) return false;
  if (parts.slice(0, -1).some((p) => HOOK_DIRS.has(lower(p)))) return true;
  const base = parts.at(-1);
  return GUARDED.some((g) => (g.re && g.re.test(base)) || (g.path && g.path.test(rel)));
}

// ---------- labels (what the record and the Console show) ----------

const LABEL_SEG = /^[A-Za-z0-9._@+-]{1,100}$/;
const HOOK_NAME = /^[A-Za-z0-9._-]{1,64}$/;
export const HOOKS_PATH_LABEL = "git:hooksPath";
export const MAX_LABELS = 10;

/**
 * validLabel(label): a name from the guarded list: a guarded path (package.json optionally with #key), a linked
 * folder (path/), git's hooks path, or a file in git's hooks folder (git-hooks/<name>). Nothing else, so a
 * record can never carry message text.
 */
export function validLabel(label) {
  if (typeof label !== "string" || label.length > 200) return false;
  if (label === HOOKS_PATH_LABEL) return true;
  if (label.startsWith("git-hooks/")) return HOOK_NAME.test(label.slice(10)) && label.slice(10) !== "." && label.slice(10) !== "..";
  const m = /^([^#]+?)(\/|#([a-z][a-zA-Z-]{0,30}))?$/.exec(label);
  if (!m) return false;
  const parts = m[1].split("/");
  if (parts.length > LIMITS.depth + 1 || parts.some((p) => !LABEL_SEG.test(p) || p === "." || p === "..")) return false;
  if (m[2] === "/") return true;
  if (m[3] !== undefined) return lower(parts.at(-1)) === "package.json" && PACKAGE_KEYS.includes(m[3]);
  return guardedPath(m[1]);
}

/** describe(label): how a label reads to the Director ("package.json scripts", "git's hooks path"). */
export function describe(label) {
  if (label === HOOKS_PATH_LABEL) return "git's hooks path";
  if (label.startsWith("git-hooks/")) return `the git hook ${label.slice(10)}`;
  if (label.endsWith("/")) return `the linked folder ${label}`;
  const i = label.indexOf("#");
  return i < 0 ? label : `${label.slice(0, i)} ${label.slice(i + 1)}`;
}

/** changedText(labels, more): "package.json scripts, .husky/pre-commit and 2 more" (plain text; escape on display). */
export function changedText(labels, more = 0) {
  const shown = labels.slice(0, 5).map(describe);
  const rest = labels.length - shown.length + more;
  if (!shown.length) return rest > 0 ? `${rest} check file${rest === 1 ? "" : "s"}` : "";
  return `${shown.join(", ")}${rest > 0 ? ` and ${rest} more` : ""}`;
}

/** waitingText(files): the Console's line for a Product Lead the guard stopped. */
export function guardWaitingText(files) {
  return files.length ? `it changed ${changedText(files)}, so running checks needs your OK` : "the checks guard could not confirm what the command runs, so it needs your OK";
}

// ---------- reading a shell command ----------

/**
 * parseCommand(cmd) -> { segments: [[word]], unsure: string|null }. word: { text, dynamic, plain } where text is
 * the word after quote removal, dynamic means the shell expands part of it (variables, globs, braces, tilde,
 * a quoted here-document's output), and plain is how many leading characters were unquoted literal text.
 * Segments are split on ; & && | || |& and newlines; redirections and their targets are dropped. Command
 * substitution, process substitution, subshells and groups, here-documents (other than the literal
 * "$(cat <<'EOF' ... EOF)" message form), backticks and unclosed quotes make it unsure.
 */
export function parseCommand(cmd) {
  if (typeof cmd !== "string") return { segments: [], unsure: "it could not read the command" };
  if (cmd.length > MAX_COMMAND) return { segments: [], unsure: "the command is too long to read" };
  if (cmd.includes("\u0000")) return { segments: [], unsure: "the command has a NUL character" };
  const segments = [];
  let words = [];
  let cur = null;
  let skipNext = false;
  let bad = null;
  const start = () => {
    if (!cur) cur = { text: "", dynamic: false, plain: 0, literal: true };
    return cur;
  };
  const lit = (s) => {
    const w = start();
    w.text += s;
    if (w.literal) w.plain = w.text.length;
  };
  const quoted = (s) => {
    const w = start();
    w.text += s;
    w.literal = false;
  };
  const dyn = (s = "") => {
    const w = start();
    w.text += s;
    w.dynamic = true;
    w.literal = false;
  };
  const endWord = () => {
    if (!cur) return;
    if (skipNext) skipNext = false;
    else words.push({ text: cur.text, dynamic: cur.dynamic, plain: cur.plain });
    cur = null;
  };
  const endSeg = () => {
    endWord();
    if (skipNext) bad ??= "a redirection has no target";
    if (words.length) segments.push(words);
    words = [];
  };
  // heredocCat(i): the literal message form $(cat <<'EOF' ... EOF) (quoted delimiter: no expansion inside).
  const heredocCat = (i) => {
    const m = /^\$\(\s*cat\s+<<\s*(?:'([A-Za-z_][A-Za-z0-9_]*)'|"([A-Za-z_][A-Za-z0-9_]*)")\s*\n/.exec(cmd.slice(i, i + 200));
    if (!m) return -1;
    const delim = m[1] ?? m[2];
    const bodyStart = i + m[0].length;
    const lines = cmd.slice(bodyStart).split("\n");
    let off = bodyStart;
    for (let k = 0; k < lines.length; k++) {
      if (lines[k] === delim) {
        // A body with ) " or a backtick is read differently by some shells inside "$(...)": not trusted.
        if (/[)"`]/.test(cmd.slice(bodyStart, off))) return -1;
        const after = off + lines[k].length;
        const close = /^\s*\)/.exec(cmd.slice(after));
        if (!close) return -1;
        dyn(cmd.slice(bodyStart, off).replace(/\n+$/, ""));
        return after + close[0].length;
      }
      off += lines[k].length + 1;
    }
    return -1;
  };
  // dollar(i, inDouble) -> next index, or -1 (unsure).
  const dollar = (i, inDouble) => {
    const nx = cmd[i + 1];
    if (nx === "(") {
      const j = heredocCat(i);
      if (j < 0) bad ??= nx === "(" && cmd[i + 2] === "(" ? "it has shell arithmetic" : "it has command substitution";
      return j;
    }
    if (nx === "{") {
      const j = cmd.indexOf("}", i + 2);
      const inner = j < 0 ? "" : cmd.slice(i + 2, j);
      if (j < 0 || /[$`(]/.test(inner)) {
        bad ??= "it has a parameter expansion the guard does not read";
        return -1;
      }
      dyn();
      return j + 1;
    }
    if (!inDouble && (nx === "'" || nx === '"')) {
      // $'...' (ANSI-C) and $"..." (locale): quoted text the shell rewrites; read to the close, mark it expanded.
      let k = i + 2;
      while (k < cmd.length && cmd[k] !== nx) k += cmd[k] === "\\" ? 2 : 1;
      if (k >= cmd.length) {
        bad ??= "it has an unclosed quote";
        return -1;
      }
      if (nx === '"' && /[$`]/.test(cmd.slice(i + 2, k))) {
        bad ??= "it has an expansion the guard does not read";
        return -1;
      }
      dyn();
      return k + 1;
    }
    const v = /^[A-Za-z_][A-Za-z0-9_]*|^[0-9@*#?$!-]/.exec(cmd.slice(i + 1));
    if (v) {
      dyn();
      return i + 1 + v[0].length;
    }
    (inDouble ? quoted : lit)("$");
    return i + 1;
  };
  let i = 0;
  const n = cmd.length;
  while (i < n && !bad) {
    const c = cmd[i];
    if (c === " " || c === "\t" || c === "\r") {
      endWord();
      i++;
    } else if (c === "\n" || c === ";") {
      endSeg();
      i++;
    } else if (c === "&") {
      if (cmd[i + 1] === ">") {
        endWord();
        i += cmd[i + 2] === ">" ? 3 : 2;
        skipNext = true;
      } else {
        endSeg();
        i += cmd[i + 1] === "&" ? 2 : 1;
      }
    } else if (c === "|") {
      endSeg();
      i += cmd[i + 1] === "|" || cmd[i + 1] === "&" ? 2 : 1;
    } else if (c === "<" || c === ">") {
      if (cmd[i + 1] === "(") bad = "it has process substitution";
      else if (c === "<" && cmd[i + 1] === "<" && cmd[i + 2] !== "<") bad = "it has a here-document";
      else {
        if (cur && cur.literal && /^\d+$/.test(cur.text)) cur = null; // a file descriptor number (2>)
        else endWord();
        i++;
        if (c === "<" && cmd[i] === "<") i += cmd[i + 1] === "<" ? 2 : 1;
        else if (cmd[i] === ">" || cmd[i] === "|" || cmd[i] === "&" || cmd[i] === "!" || (c === "<" && cmd[i] === ">")) i++;
        skipNext = true;
      }
    } else if (c === "(" || c === ")") {
      bad = "it has a subshell or group";
    } else if (c === "`") {
      bad = "it has command substitution";
    } else if (c === "#" && !cur) {
      while (i < n && cmd[i] !== "\n") i++;
    } else if (c === "\\") {
      if (cmd[i + 1] === "\n") i += 2;
      else if (i + 1 >= n) bad = "it ends in a backslash";
      else {
        quoted(cmd[i + 1]);
        i += 2;
      }
    } else if (c === "'") {
      const j = cmd.indexOf("'", i + 1);
      if (j < 0) bad = "it has an unclosed quote";
      else {
        quoted(cmd.slice(i + 1, j));
        i = j + 1;
      }
    } else if (c === '"') {
      start();
      let k = i + 1;
      while (k < n && cmd[k] !== '"' && !bad) {
        const d = cmd[k];
        if (d === "\\" && k + 1 < n && '$`"\\\n'.includes(cmd[k + 1])) {
          if (cmd[k + 1] !== "\n") quoted(cmd[k + 1]);
          k += 2;
        } else if (d === "`") bad = "it has command substitution";
        else if (d === "$") {
          const j = dollar(k, true);
          if (j < 0) break;
          k = j;
        } else {
          quoted(d);
          k++;
        }
      }
      if (!bad && k >= n) bad = "it has an unclosed quote";
      i = k + 1;
    } else if (c === "$") {
      const j = dollar(i, false);
      if (j >= 0) i = j;
    } else if ("*?[{}".includes(c) || (!cur && (c === "~" || c === "="))) {
      dyn(c); // globs, braces, ~ and zsh's =cmd expand
      i++;
    } else {
      lit(c);
      i++;
    }
  }
  if (bad) return { segments: [], unsure: bad };
  endSeg();
  if (bad) return { segments: [], unsure: bad };
  return { segments, unsure: null };
}

// ---------- which commands run repository code ----------

// Programs that run code the repository decides. npm and git are read further (below); every other one counts
// whatever its arguments. `studio product check` and `preview` are harness code that reads the prototype as
// data (the preview renders only the design system's own scripts), so they are not here; nor is `studio
// product commit` (no hooks, no filters). `studio product install` counts (classifySegment).
export const RUNNERS = Object.freeze(new Set(["npm", "npx", "pnpm", "pnpx", "yarn", "yarnpkg", "bun", "bunx", "corepack", "node", "nodejs", "deno", "tsx", "ts-node", "turbo", "nx", "vitest", "jest", "playwright", "mocha", "ava", "c8", "nyc", "eslint", "prettier", "lint-staged", "husky", "git"]));
// git subcommands that run no hooks and no repository program (with the git config the Product Lead cannot change).
// Any other subcommand, an alias included, counts as one that may run hooks.
export const GIT_NO_HOOKS = Object.freeze(new Set(["status", "log", "show", "diff", "branch", "add", "rev-parse", "ls-files", "ls-tree", "cat-file", "blame", "describe", "shortlog", "grep", "help", "version"]));
// git global options that point git at another repository, config or program: the baseline cannot vouch.
const GIT_ELSEWHERE = /^(?:-C|-c|--git-dir|--work-tree|--namespace|--exec-path|--config-env|--super-prefix|--attr-source|--list-cmds)(?:=|$)|^-[Cc]./;
const GIT_ARG_OPTS = new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--config-env", "--super-prefix", "--attr-source"]);
// npm options before `--` that change nothing about what runs. Any other option (--prefix, --script-shell,
// --node-options, --userconfig, and every abbreviation npm accepts for them) asks.
export const NPM_SAFE_FLAGS = Object.freeze(new Set(["-s", "--silent", "-q", "--quiet", "--if-present", "--ignore-scripts", "--no-audit", "--no-fund", "--json", "--workspaces", "-ws", "--include-workspace-root", "--no-color", "--verbose"]));
// The classification has to be right for every command the Product Lead's allowlist can let through (studio, npm,
// git, ls); any other program asks under the normal rules anyway. Reading the wrappers below is defence in depth.
// Words that only pass the rest of the line on as a command.
const PASS_WRAPPERS = new Set(["command", "exec", "builtin", "nocorrect", "noglob", "time"]);
// Programs that run another command the guard would have to read inside them ("-" is zsh's precommand that
// runs the next word as a login command).
const RUN_WRAPPERS = new Set(["-", "env", "sudo", "doas", "su", "nice", "nohup", "timeout", "gtimeout", "stdbuf", "xargs", "sh", "bash", "zsh", "dash", "ksh", "fish", "csh", "tcsh", "eval", "source", ".", "watch", "caffeinate", "script", "unbuffer", "parallel", "flock", "chronic", "ionice", "chroot", "arch", "sandbox-exec", "open", "osascript", "trap"]);
const RESERVED = new Set(["if", "then", "else", "elif", "fi", "for", "while", "until", "do", "done", "case", "esac", "select", "function", "coproc", "{", "}", "[[", "]]", "repeat", "foreach"]);
const ASSIGN = /^[A-Za-z_][A-Za-z0-9_]*(?:\[[^\]]*\])?\+?=/;
const plainRel = (w) => !w.dynamic && /^[A-Za-z0-9._@+/-]+$/.test(w.text) && !w.text.startsWith("/") && !w.text.startsWith("-") && !w.text.split("/").includes("..");

// Arguments npm passes on to the script after `--`. An option there can make the test runner or linter load
// other code or config (--config, -c, --require, -r, --import, --loader, --plugin, --rulesdir, --setupFiles,
// --globalSetup, --env-file, ...), so every option asks except these, which only change how results show
// or which tests run. A plain word (a test file or a name filter) passes: the runner runs test files anyway,
// and those are the Product Lead's own code (the residual in the header).
export const FORWARD_SAFE = Object.freeze(new Set(["--watch=false", "--run", "--coverage", "--silent"]));
const FORWARD_SAFE_RE = /^--reporter=[a-z][a-z-]{0,30}$|^--(?:testNamePattern|test-name-pattern)=(?!-)/;
const FORWARD_TEXT = new Set(["-t", "--testNamePattern", "--test-name-pattern"]);
function forwardedReason(list) {
  for (let i = 0; i < list.length; i++) {
    const a = list[i];
    if (a.dynamic) return "an argument passed on to the script is expanded by the shell";
    if (!a.text.startsWith("-") || FORWARD_SAFE.has(a.text) || FORWARD_SAFE_RE.test(a.text)) continue;
    if (FORWARD_TEXT.has(a.text)) {
      // The filter text is a word of its own; one that starts with - would be read as another option.
      const v = list[i + 1];
      if (!v || v.dynamic || v.text.startsWith("-")) return `the argument after ${plainText(a.text)} passed on to the script is not plain filter text`;
      i++;
      continue;
    }
    return `the argument ${plainText(a.text)} passed on to the script can choose code or config to load`;
  }
  return null;
}

/** classifySegment(words) -> { kind: "none" | "check" | "unsure" | "cd", family?, always?, reason?, ok? } */
export function classifySegment(words) {
  let k = 0;
  let assigns = 0;
  while (k < words.length && ASSIGN.test(words[k].text) && ASSIGN.exec(words[k].text)[0].length <= words[k].plain) {
    assigns++;
    k++;
  }
  while (k < words.length) {
    const w = words[k];
    if (w.dynamic) return { kind: "unsure", reason: "the shell works out the program's name" };
    if (w.text === "!") {
      k++;
      continue;
    }
    const wb = basename(w.text);
    if (PASS_WRAPPERS.has(wb)) {
      k++;
      if (wb === "command" && ["-v", "-V"].includes(words[k]?.text)) return { kind: "none" };
      while (k < words.length && /^-[pcl]$|^--$/.test(words[k].text)) k++;
      if (words[k]?.text?.startsWith("-")) return { kind: "unsure", reason: `it runs ${wb} with options the guard does not read` };
      continue;
    }
    if (RESERVED.has(w.text)) return { kind: "unsure", reason: "it has shell syntax the guard does not read" };
    if (RUN_WRAPPERS.has(wb)) return { kind: "unsure", reason: `${wb} runs another command` };
    break;
  }
  if (k >= words.length) return { kind: "none" };
  const prog = basename(words[k].text);
  const args = words.slice(k + 1);
  const env = assigns ? "it sets environment variables for the command" : null;
  if (prog === "cd" || prog === "pushd" || prog === "popd") {
    const target = args.find((a) => a.text !== "--");
    const ok = prog !== "popd" && Boolean(target) && plainRel(target);
    return { kind: "cd", ok, target: ok ? target.text : null };
  }
  if (prog === "find") return args.some((a) => /^-(?:exec|execdir|ok|okdir)$/.test(a.text)) ? { kind: "unsure", reason: "find runs another command" } : { kind: "none" };
  // studio product install runs npm ci on the lockfile: what it installs is what the guarded lockfile names.
  if (prog === "studio" && args[0]?.text === "product" && args[1]?.text === "install") return { kind: "check", family: "studio product install", always: env };
  if (!RUNNERS.has(prog)) return { kind: "none" };
  if (prog === "git") {
    let j = 0;
    while (j < args.length && args[j].text.startsWith("-")) {
      if (args[j].dynamic) return { kind: "unsure", reason: "a git option the shell expands" };
      if (GIT_ELSEWHERE.test(args[j].text)) return { kind: "check", family: "git", always: "it points git at another folder, config or program" };
      j += GIT_ARG_OPTS.has(args[j].text) ? 2 : 1;
    }
    const sub = args[j];
    if (!sub) return { kind: "none", git: true };
    if (sub.dynamic) return { kind: "unsure", reason: "the shell works out the git command" };
    if (GIT_NO_HOOKS.has(sub.text)) return { kind: "none", git: true };
    return { kind: "check", family: `git ${plainText(sub.text, 30)}`, always: env, git: true };
  }
  if (prog === "npm") {
    let sub = null;
    let always = env;
    for (let j = 0; j < args.length; j++) {
      const a = args[j];
      if (a.text === "--" && !a.dynamic) {
        always ??= forwardedReason(args.slice(j + 1));
        break;
      }
      if (a.dynamic) {
        always ??= "an npm argument is expanded by the shell";
        continue;
      }
      if (a.text.startsWith("-")) {
        if (NPM_SAFE_FLAGS.has(a.text)) continue;
        if (a.text === "-w" || a.text === "--workspace") {
          if (!args[j + 1] || !plainRel(args[j + 1])) always ??= "it names an npm workspace outside the worktree";
          j++;
          continue;
        }
        if (a.text.startsWith("--workspace=") && plainRel({ text: a.text.slice(12), dynamic: false })) continue;
        always ??= `the npm option ${plainText(a.text)} can change what npm runs`;
        continue;
      }
      sub ??= a.text;
    }
    return { kind: "check", family: sub ? `npm ${plainText(sub, 30)}` : "npm", always };
  }
  return { kind: "check", family: prog, always: env };
}

/**
 * classify(cmd) -> { kind: "none" | "check", always: string|null, families }. "check": some segment runs code
 * the repository decides; always: a reason to ask whatever the baseline says (a form the guard cannot read with
 * confidence, an environment prefix, an npm option, git pointed elsewhere, a cd out of the worktree).
 */
export function classify(cmd) {
  const p = parseCommand(cmd);
  if (p.unsure) return { kind: "check", always: p.unsure, families: [], steps: [] };
  const families = [];
  const steps = []; // in order: { cd: target | null } and { git: true }, for the folder checks in decide
  let always = null;
  let away = false;
  for (const seg of p.segments) {
    const r = classifySegment(seg);
    if (r.kind === "unsure") return { kind: "check", always: r.reason, families, steps };
    if (r.kind === "cd") {
      away ||= !r.ok;
      steps.push({ cd: r.target });
    }
    if (r.git) steps.push({ git: true });
    if (r.kind === "check") {
      families.push(r.family);
      always ??= r.always ?? null;
    }
  }
  if (!families.length) return { kind: "none", always: null, families, steps };
  if (away) always ??= "it changes to a folder the guard does not check first";
  return { kind: "check", always, families, steps };
}

// ---------- the snapshot of the guarded files ----------

export class GuardError extends Error {}

const sha = (buf) => `sha256:${createHash("sha256").update(buf).digest("hex")}`;

// canonical(v): JSON with sorted object keys, so reformatting package.json changes nothing.
function canonical(v) {
  if (Array.isArray(v)) return `[${v.map(canonical).join(",")}]`;
  if (v && typeof v === "object") return `{${Object.keys(v).sort().map((k) => `${JSON.stringify(k)}:${canonical(v[k])}`).join(",")}}`;
  return JSON.stringify(v);
}

// readCapped(file, max): the file's bytes, opened without following a link and without blocking (a FIFO put in
// place of a check file is refused, never waited on), at most max bytes.
function readCapped(file, max) {
  let fd;
  try {
    fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  } catch {
    throw new GuardError(`it could not open the check file ${plainText(basename(file))}`);
  }
  try {
    const st = fstatSync(fd);
    if (!st.isFile()) throw new GuardError(`${plainText(basename(file))} is not a plain file`);
    if (st.size > max) throw new GuardError(`a check file is larger than ${Math.round(max / 1024)} KB`);
    const buf = Buffer.alloc(st.size);
    let n = 0;
    for (let r; n < st.size && (r = readSync(fd, buf, n, st.size - n, null)) > 0; ) n += r;
    return buf.subarray(0, n);
  } finally {
    closeSync(fd);
  }
}

function addFile(out, wt, rel, limits) {
  addBuffer(out, rel, readCapped(join(wt, rel), limits.fileBytes));
}

// addBuffer: a guarded file's labels from its bytes (package.json by its PACKAGE_KEYS), from disk or from git.
function addBuffer(out, rel, buf) {
  if (lower(basename(rel)) !== "package.json") {
    out[rel] = sha(buf);
    return;
  }
  let pkg;
  try {
    pkg = JSON.parse(buf.toString("utf8"));
  } catch {
    pkg = null;
  }
  if (!pkg || typeof pkg !== "object" || Array.isArray(pkg)) {
    out[rel] = `unparsable:${sha(buf)}`;
    return;
  }
  for (const key of PACKAGE_KEYS) if (Object.hasOwn(pkg, key)) out[`${rel}#${key}`] = sha(Buffer.from(canonical(pkg[key])));
}

/**
 * gitHooksDir(wt, env): git's effective hooks folder for the worktree (core.hooksPath or the common .git/hooks),
 * read with PATH and HOME only: the Product Lead's own git commit runs with the pane's environment, which has no
 * XDG_CONFIG_HOME or GIT_* variables, so the start and the hook read the same config.
 */
export function gitHooksDir(wt, env = process.env, timeout = 3_000) {
  const genv = { PATH: env.PATH ?? "/usr/bin:/bin" };
  if (typeof env.HOME === "string") genv.HOME = env.HOME;
  let out;
  try {
    out = execFileSync("git", ["-c", "core.fsmonitor=", "rev-parse", "--git-path", "hooks"], { cwd: wt, env: genv, encoding: "utf8", timeout, stdio: ["ignore", "pipe", "ignore"], maxBuffer: 64 * 1024 });
  } catch {
    throw new GuardError("git could not say where its hooks are");
  }
  const p = out.replace(/\n$/, "");
  if (!p || p.includes("\n")) throw new GuardError("git could not say where its hooks are");
  return resolve(wt, p);
}

// gitEntry: a .git entry. A file (a worktree's or submodule's link to its repository) by its content; a folder
// by its config, which is what can name programs (core.fsmonitor, hooks path); a link always counts as changed.
function gitEntry(wt, r, e, limits) {
  if (e.isSymbolicLink()) return "symlink";
  if (e.isFile()) return sha(readCapped(join(wt, r), limits.fileBytes));
  if (!e.isDirectory()) return "special";
  const cfg = join(wt, r, "config");
  const st = lstatSync(cfg, { throwIfNoEntry: false });
  if (!st) return "dir:no-config";
  return `dir:${st.isFile() ? sha(readCapped(cfg, limits.fileBytes)) : "special"}`;
}

/** nestedGit(dir, wt): the first folder from dir up to (not including) the worktree's root that holds a .git
 * entry (any case), relative to the worktree, or null. git run there reads that repository's config. */
export function nestedGit(dir, wt) {
  if (!within(dir, wt)) return null;
  for (let d = dir; d !== wt && within(d, wt); d = dirname(d)) {
    let names;
    try {
      names = readdirSync(d);
    } catch {
      return relative(wt, d) || ".";
    }
    if (names.some((n) => lower(n) === ".git")) return relative(wt, d);
  }
  return null;
}

/**
 * snapshot(wt, { limits, now, hooksDir }) -> { label: value }. Every guarded file outside node_modules and .git
 * (package.json by its PACKAGE_KEYS), every linked folder, git's hooks path and the files in that folder. A
 * guarded name that is a symbolic link is recorded as "symlink" and always counts as changed. Throws GuardError
 * when a bound is reached or anything cannot be read.
 */
export function snapshot(wt, { limits = LIMITS, now = Date.now, hooksDir = gitHooksDir, env = process.env } = {}) {
  const until = now() + limits.ms;
  const out = {};
  let entries = 0;
  let files = 0;
  const stack = [["", 0]];
  while (stack.length) {
    const [rel, depth] = stack.pop();
    if (now() > until) throw new GuardError("checking the worktree took too long");
    let list;
    try {
      list = readdirSync(rel ? join(wt, rel) : wt, { withFileTypes: true });
    } catch {
      throw new GuardError(`it could not read the folder ${plainText(rel || ".", 120)}`);
    }
    entries += list.length;
    if (entries > limits.entries) throw new GuardError(`the worktree has more than ${limits.entries} entries`);
    for (const e of list) {
      const r = rel ? `${rel}/${e.name}` : e.name;
      const name = lower(e.name);
      if (name === ".git") {
        out[r] = gitEntry(wt, r, e, limits);
      } else if (e.isSymbolicLink()) {
        if (HOOK_DIRS.has(name)) out[`${r}/`] = "symlink";
        else if (guardedPath(r)) out[r] = "symlink";
        else {
          let target = null;
          try {
            if (statSync(join(wt, r)).isDirectory()) target = readlinkSync(join(wt, r));
          } catch {
            target = null;
          }
          if (target !== null) out[`${r}/`] = `link:${target}`;
        }
      } else if (e.isDirectory()) {
        if (SKIP_DIRS.has(name)) continue;
        if (depth + 1 > limits.depth) throw new GuardError(`the worktree is nested deeper than ${limits.depth} folders`);
        stack.push([r, depth + 1]);
      } else if (guardedPath(r)) {
        if (!e.isFile()) out[r] = "special";
        else {
          if (++files > limits.files) throw new GuardError(`the worktree has more than ${limits.files} check files`);
          addFile(out, wt, r, limits);
        }
      }
    }
  }
  // git gets what is left of the time bound (at most its own 3 s), so the whole snapshot stays inside limits.ms.
  const left = Math.min(3_000, until - now());
  if (left <= 0) throw new GuardError(`checking the worktree took longer than ${limits.ms / 1000} seconds`);
  const hooks = hooksDir(wt, env, left);
  if (now() > until) throw new GuardError(`checking the worktree took longer than ${limits.ms / 1000} seconds`);
  out[HOOKS_PATH_LABEL] = `path:${hooks}`;
  let names = [];
  try {
    names = readdirSync(hooks, { withFileTypes: true });
  } catch (e) {
    if (e.code !== "ENOENT" && e.code !== "ENOTDIR") throw new GuardError("it could not read git's hooks folder");
  }
  const run = names.filter((e) => HOOK_NAME.test(e.name) && !e.name.endsWith(".sample") && !e.isDirectory());
  if (run.length > limits.hookFiles) throw new GuardError(`git's hooks folder has more than ${limits.hookFiles} files`);
  for (const e of run) out[`git-hooks/${e.name}`] = e.isSymbolicLink() ? "symlink" : e.isFile() ? sha(readCapped(join(hooks, e.name), limits.fileBytes)) : "special";
  return out;
}

/** changedLabels(base, now) -> sorted labels that differ (added, removed, changed, or a link where a file belongs). */
export function changedLabels(base, cur) {
  const out = [];
  for (const k of new Set([...Object.keys(base), ...Object.keys(cur)])) if (base[k] !== cur[k] || cur[k] === "symlink" || cur[k] === "special") out.push(k);
  return out.sort();
}

// ---------- baseline and record ----------

function writePrivate(file, obj) {
  const tmp = `${file}.${process.pid}.${randomBytes(6).toString("hex")}.tmp`;
  writeFileSync(tmp, `${JSON.stringify(obj)}\n`, { mode: 0o600, flag: "wx" });
  chmodSync(tmp, 0o600);
  renameSync(tmp, file);
}

/**
 * writeBaseline(dir, wt, opts) -> { ok, error? }: the session's baseline (0600). When the snapshot fails, the
 * baseline records why, and every check command then asks with that reason.
 */
export function writeBaseline(dir, wt, opts = {}) {
  const base = { v: 1, wt, ts: (opts.now ?? Date.now)() };
  try {
    base.entries = snapshot(wt, opts);
  } catch (e) {
    base.error = e instanceof GuardError ? e.message : "it could not take the baseline";
    base.entries = {};
  }
  writePrivate(join(dir, BASELINE_FILE), base);
  return base.error ? { ok: false, error: base.error } : { ok: true };
}

// The state of a baseline the Director would accept over: null (a readable one of this worktree) or why not.
function oldState(dir, wt) {
  const base = readBaseline(dir);
  if (base && base.wt === wt) return { base, old: base.error ? "error" : null };
  if (base) return { base: null, old: "other-worktree" };
  return { base: null, old: lstatSync(join(dir, BASELINE_FILE), { throwIfNoEntry: false }) ? "unreadable" : "missing" };
}

export const OLD_TEXT = Object.freeze({ error: "the old baseline was not complete", "other-worktree": "the old baseline was for another worktree path", unreadable: "the old baseline could not be read", missing: "there was no old baseline" });
export const DIGEST_RE = /^sha256:[0-9a-f]{64}$/;

/**
 * pendingChanges(dir, wt, opts) -> { ok: true, entries, changed, digest, old } | { ok: false, error }. ONE
 * snapshot of the guarded files now; changed: the labels that differ from the baseline (every label when there
 * is no usable baseline: old says why); digest: binds an acceptance to exactly this state (the baseline it
 * compares with, and each changed entry as it is now), so the Director accepts only what was shown.
 */
export function pendingChanges(dir, wt, opts = {}) {
  const { base, old } = oldState(dir, wt);
  let entries;
  try {
    entries = snapshot(wt, opts);
  } catch (e) {
    return { ok: false, error: e instanceof GuardError ? e.message : "it could not check the worktree" };
  }
  const changed = base && !old ? changedLabels(base.entries, entries) : Object.keys(entries).sort();
  const state = { base: base && !old ? sha(canonical(base.entries)) : old, changed: changed.map((k) => [k, Object.hasOwn(entries, k) ? entries[k] : null]) };
  return { ok: true, entries, changed, digest: sha(canonical(state)), old };
}

/**
 * keepBaseline(dir, wt, opts) -> { taken, changed, error? }. One baseline per worktree for the product's life:
 * when one exists for this worktree it is kept (a restart never accepts the Product Lead's changes) and compared with
 * the files now; otherwise one is taken. changed: the labels that differ (asked about until the Director accepts).
 */
export function keepBaseline(dir, wt, opts = {}) {
  const base = readBaseline(dir);
  // Only a missing baseline (or one of another worktree path) is taken anew. One that is there but unreadable,
  // malformed or a link is never replaced silently: it stays, and every check command asks until accepted.
  if (!base && lstatSync(join(dir, BASELINE_FILE), { throwIfNoEntry: false })) return { taken: false, changed: [], error: "its baseline file cannot be read" };
  if (!base || base.wt !== wt) {
    const r = writeBaseline(dir, wt, opts);
    return { taken: true, replaced: Boolean(base), changed: [], ...(r.error ? { error: r.error } : {}) };
  }
  if (base.error) return { taken: false, changed: [], error: base.error };
  try {
    return { taken: false, changed: changedLabels(base.entries, snapshot(wt, opts)) };
  } catch (e) {
    return { taken: false, changed: [], error: e instanceof GuardError ? e.message : "it could not check the worktree" };
  }
}

/**
 * acceptBaseline(dir, wt, { via, expect, opts, now }) -> { changed, old }: the Director accepts the check files
 * exactly as shown (studio product accept-check-files --expect, or Accept these changes in Studio Console).
 * One snapshot: refused when its digest is not expect (the files changed since they were shown); otherwise that
 * same snapshot becomes the baseline. Appends one audit line (that snapshot's labels, how, when) first, and
 * removes the guard's record.
 */
export function acceptBaseline(dir, wt, { via, device, expect, opts = {}, now = Date.now } = {}) {
  const source = sourceFields(via, device);
  if (typeof expect !== "string" || !DIGEST_RE.test(expect)) throw new GuardError("an acceptance names the digest of the changes it accepts (--expect)");
  const p = pendingChanges(dir, wt, opts);
  if (!p.ok) throw new GuardError(`${p.error}, so nothing was accepted`);
  if (p.digest !== expect) throw Object.assign(new GuardError("the check files changed since they were shown, so nothing was accepted; reload and look again"), { code: "stale" });
  const shown = p.changed.filter(validLabel);
  const files = shown.slice(0, MAX_LABELS);
  appendAudit(dir, { event: "accept-check-files", files, more: p.changed.length - files.length, ...(p.old ? { old: p.old } : {}), ...source, ts: now() });
  writePrivate(join(dir, BASELINE_FILE), { v: 1, wt, ts: now(), entries: p.entries });
  forgetPending(dir);
  try {
    unlinkSync(join(dir, GUARD_FILE));
  } catch {
    // none
  }
  return { changed: p.changed, old: p.old };
}

export const PENDING_FILE = "guard-pending.json";
export const PENDING_CACHE_MS = 30_000;
// The listing's own budget (studio product sessions --json --pending, for Studio Console): per session and in
// total, far inside the Console's 15-second read, so a slow worktree never blanks the sessions list.
export const LIST_BUDGET = Object.freeze({ perMs: 2_000, totalMs: 6_000 });

/** forgetPending(dir): drop the cached listing compare (accept, start and stop call it). */
export function forgetPending(dir) {
  try {
    unlinkSync(join(dir, PENDING_FILE));
  } catch {
    // none
  }
}

const baselineMtime = (dir) => lstatSync(join(dir, BASELINE_FILE), { throwIfNoEntry: false })?.mtimeMs ?? null;

/**
 * listPending(dir, { budgetMs, opts, now }) -> null | { files, more, digest } | { unknown: true }: the live
 * compare as the sessions listing shows it. Bounded by budgetMs (an overrun, or anything the guard cannot
 * check, is { unknown: true }: the card then shows the terminal command, never an Accept button). Cached for
 * PENDING_CACHE_MS, keyed on the baseline's mtime. Never throws.
 */
export function listPending(dir, { budgetMs = LIST_BUDGET.perMs, opts = {}, now = Date.now } = {}) {
  try {
    const base = readBaseline(dir);
    if (!base || base.error) return null;
    const mtime = baselineMtime(dir);
    const t = now();
    const cached = readCachedPending(dir);
    if (cached && cached.mtime === mtime && cached.ts <= t && t - cached.ts < PENDING_CACHE_MS) return cached.pending;
    let pending;
    let wt = null;
    try {
      wt = realpathSync(base.wt);
    } catch {
      wt = null;
    }
    if (wt !== base.wt) pending = { unknown: true };
    else if (budgetMs <= 0) pending = { unknown: true };
    else {
      const start = now();
      const p = pendingChanges(dir, wt, { ...opts, limits: { ...(opts.limits ?? LIMITS), ms: budgetMs }, now });
      if (!p.ok || now() - start > budgetMs) pending = { unknown: true };
      else if (!p.changed.length) pending = null;
      else {
        const v = pendingView(p);
        pending = { files: v.files, more: v.more, digest: v.digest };
      }
    }
    writePrivate(join(dir, PENDING_FILE), { v: 1, mtime, ts: t, pending });
    return pending;
  } catch {
    return { unknown: true };
  }
}

function readCachedPending(dir) {
  try {
    const st = lstatSync(join(dir, PENDING_FILE));
    if (!st.isFile() || st.size > 16 * 1024) return null;
    const c = JSON.parse(readFileSync(join(dir, PENDING_FILE), "utf8"));
    if (!c || c.v !== 1 || !Number.isFinite(c.ts) || !(c.mtime === null || Number.isFinite(c.mtime))) return null;
    const v = c.pending;
    if (v === null) return { mtime: c.mtime, ts: c.ts, pending: null };
    if (v && v.unknown === true && Object.keys(v).length === 1) return { mtime: c.mtime, ts: c.ts, pending: { unknown: true } };
    if (!v || !Array.isArray(v.files) || v.files.length > MAX_LABELS || !v.files.every(validLabel) || !Number.isInteger(v.more) || v.more < 0 || typeof v.digest !== "string" || !DIGEST_RE.test(v.digest)) return null;
    return { mtime: c.mtime, ts: c.ts, pending: { files: v.files, more: v.more, digest: v.digest } };
  } catch {
    return null;
  }
}

/**
 * treeEntries(wt, commit, opts) -> { entries, paths }: the guarded labels of a commit's tree, computed from git's
 * blobs (git ls-tree and git cat-file), never from the disk, the same way snapshot labels the disk; paths: every
 * file path the tree holds. A guarded path that is a link or a submodule is "symlink" or "special". Throws
 * GuardError when git fails or a bound is reached.
 */
export function treeEntries(wt, commit, { limits = LIMITS, env = process.env } = {}) {
  if (!/^[0-9a-f]{40}$/.test(String(commit))) throw new GuardError("not a commit id");
  const genv = { PATH: env.PATH ?? "/usr/bin:/bin", ...(typeof env.HOME === "string" ? { HOME: env.HOME } : {}), GIT_CONFIG_NOSYSTEM: "1" };
  const run = (args, max) => {
    try {
      return execFileSync("git", ["-c", "core.fsmonitor=", ...args], { cwd: wt, env: genv, maxBuffer: max, timeout: 30_000, stdio: ["ignore", "pipe", "ignore"] });
    } catch {
      throw new GuardError("git could not read the default branch's files");
    }
  };
  const out = {};
  const paths = new Set();
  let files = 0;
  for (const line of run(["ls-tree", "-r", "-z", "--full-tree", commit], 64 * 1024 * 1024).toString("utf8").split("\0")) {
    if (!line) continue;
    const m = /^(\d{6}) ([a-z]+) ([0-9a-f]{40,64})\t([\s\S]+)$/.exec(line);
    if (!m) throw new GuardError("git listed the default branch's files in an unexpected form");
    const [, mode, type, oid, p] = m;
    if (paths.size >= limits.entries) throw new GuardError(`the default branch has more than ${limits.entries} files`);
    paths.add(p);
    if (p.split("/").some((x) => SKIP_DIRS.has(lower(x)) || lower(x) === ".git") || !guardedPath(p)) continue;
    if (type !== "blob") out[p] = "special";
    else if (mode === "120000") out[p] = "symlink";
    else {
      if (++files > limits.files) throw new GuardError(`the default branch has more than ${limits.files} check files`);
      const buf = run(["cat-file", "blob", oid], limits.fileBytes + 1);
      if (buf.length > limits.fileBytes) throw new GuardError(`a check file is larger than ${Math.round(limits.fileBytes / 1024)} KB`);
      addBuffer(out, p, buf);
    }
  }
  return { entries: out, paths };
}

/**
 * rebaselineMerged(dir, wt, { from, to, opts, now }) -> { ok, accepted, error? }: after studio product pr next reset
 * the worktree from the merged head `from` to the default branch `to`, what `to` holds was reviewed and merged, so
 * it is not the session's change. The new baseline is built from git, never from the disk: every label whose file
 * `to` tracks takes the value of `to`'s blob (a package.json key `to` lacks is dropped), and a label is removed only
 * when `from` tracked its file and `to` no longer does (the merge accounts for the removal). Everything else (git's
 * own files and hooks, linked folders, untracked or ignored files, an ignored check file the session deleted) keeps
 * its baseline value. Whatever is on disk and differs from that afterwards (a rewrite racing the reset included)
 * still waits for the Director. Only a readable baseline of this worktree is rebased; a missing, unreadable or
 * incomplete one stays as it is. Appends one audit line.
 */
export function rebaselineMerged(dir, wt, { from, to, opts = {}, now = Date.now } = {}) {
  const base = readBaseline(dir);
  if (!base || base.wt !== wt || base.error) return { ok: false, accepted: 0, error: "there is no complete baseline of this worktree to rebase" };
  let main;
  let old;
  try {
    main = treeEntries(wt, to, opts);
    old = treeEntries(wt, from, opts);
  } catch (e) {
    return { ok: false, accepted: 0, error: e instanceof GuardError ? e.message : "it could not read the default branch" };
  }
  const pathOf = (label) => (label === HOOKS_PATH_LABEL || label.startsWith("git-hooks/") || label.endsWith("/") ? null : label.replace(/#.*$/, ""));
  const entries = { ...base.entries };
  let accepted = 0;
  for (const label of new Set([...Object.keys(base.entries), ...Object.keys(main.entries)])) {
    const p = pathOf(label);
    if (p === null || p.split("/").some((x) => lower(x) === ".git")) continue;
    const before = entries[label];
    if (main.paths.has(p)) {
      if (Object.hasOwn(main.entries, label)) entries[label] = main.entries[label];
      else delete entries[label];
    } else if (old.paths.has(p)) delete entries[label];
    if (entries[label] !== before) accepted += 1;
  }
  appendAudit(dir, { event: "rebaseline-merged", files: accepted, at: to, ts: now() });
  writePrivate(join(dir, BASELINE_FILE), { v: 1, wt, ts: now(), entries });
  return { ok: true, accepted };
}

/** pendingView(p): the part of pendingChanges a page shows: at most MAX_LABELS labels from the guarded list;
 * more counts the rest (and any label that cannot be displayed), so more 0 means the whole list is shown. */
export function pendingView(p) {
  const shown = p.changed.filter(validLabel).slice(0, MAX_LABELS);
  return { files: shown, more: p.changed.length - shown.length, digest: p.digest, old: p.old };
}

/** auditEvent(dir, event, now, source): one fixed-shape line. {event, ts} for the harness's own events
 * (baseline-missing); {event, via, device?, ts} for the Director's product-lead-start and product-lead-stop. */
export function auditEvent(dir, event, now = Date.now(), source) {
  if (event === "baseline-missing" && source === undefined) return appendAudit(dir, { event, ts: now });
  if (!["product-lead-start", "product-lead-stop"].includes(event) || source === undefined) throw new GuardError("unknown audit event");
  appendAudit(dir, { event, ...sourceFields(source.via, source.device), ts: now });
}

// appendAudit: one JSON line, appended (never rewritten), 0600, never through a link.
function appendAudit(dir, obj) {
  const fd = openSync(join(dir, AUDIT_FILE), constants.O_WRONLY | constants.O_APPEND | constants.O_CREAT | constants.O_NOFOLLOW, 0o600);
  try {
    if (!fstatSync(fd).isFile()) throw new GuardError("the audit file is not a plain file");
    writeSync(fd, `${JSON.stringify(obj)}\n`);
  } finally {
    closeSync(fd);
  }
  chmodSync(join(dir, AUDIT_FILE), 0o600);
}

/** readAudit(dir) -> the audit lines as objects (unreadable lines skipped). */
export function readAudit(dir) {
  try {
    return readFileSync(join(dir, AUDIT_FILE), "utf8").split("\n").filter(Boolean).map((l) => { try { return JSON.parse(l); } catch { return null; } }).filter(Boolean);
  } catch {
    return [];
  }
}

/** readBaseline(dir) -> { wt, entries, error? } | null for a missing file or any other shape. */
export function readBaseline(dir, limits = LIMITS) {
  try {
    const file = join(dir, BASELINE_FILE);
    const st = lstatSync(file);
    if (!st.isFile() || st.size > limits.baselineBytes) return null;
    const b = JSON.parse(readFileSync(file, "utf8"));
    if (!b || b.v !== 1 || typeof b.wt !== "string" || !isAbsolute(b.wt) || !b.entries || typeof b.entries !== "object" || Array.isArray(b.entries)) return null;
    if (Object.values(b.entries).some((v) => typeof v !== "string")) return null;
    if (b.error !== undefined && typeof b.error !== "string") return null;
    return { wt: b.wt, entries: b.entries, ts: Number.isFinite(b.ts) ? b.ts : null, ...(b.error ? { error: b.error.slice(0, 200) } : {}) };
  } catch {
    return null;
  }
}

/** writeAsk(dir, labels, now): the record the Console reads: {event, files (valid labels, at most 10), ts}. */
export function writeAsk(dir, labels, now = Date.now()) {
  writePrivate(join(dir, GUARD_FILE), { event: "guard-ask", files: labels.filter(validLabel).slice(0, MAX_LABELS), ts: now });
}

/** readGuardAsk(dir) -> { files, ts } | null (anything of another shape is null). */
export function readGuardAsk(dir) {
  try {
    const file = join(dir, GUARD_FILE);
    const st = lstatSync(file);
    if (!st.isFile() || st.size > 4096) return null;
    const g = JSON.parse(readFileSync(file, "utf8"));
    if (!g || typeof g !== "object" || Object.keys(g).sort().join() !== "event,files,ts" || g.event !== "guard-ask" || !Number.isFinite(g.ts)) return null;
    if (!Array.isArray(g.files) || g.files.length > MAX_LABELS || !g.files.every(validLabel)) return null;
    return { files: [...g.files], ts: g.ts };
  } catch {
    return null;
  }
}

// ---------- the decision ----------

const within = (child, parent) => child === parent || child.startsWith(`${parent}/`);
const realOr = (p) => {
  try {
    return realpathSync(p);
  } catch {
    return null;
  }
};

/**
 * folderReason(steps, cwd, wt, strict): follows the command's cd steps from cwd with real paths. A cd target that
 * leaves the worktree (a linked folder pointing outside included) or does not exist is a reason (strict: for
 * check commands); git in a folder inside a nested repository is a reason.
 */
// rootGitEntries(wt): the worktree root's .git entries, in any case spelling, as the snapshot records them.
function rootGitEntries(wt, limits = LIMITS) {
  const out = {};
  for (const e of readdirSync(wt, { withFileTypes: true })) if (lower(e.name) === ".git") out[e.name] = gitEntry(wt, e.name, e, limits);
  return out;
}

// rootGitReason(base, wt): git anywhere in the worktree first reads the root's .git (a file naming the
// repository). If it, or another spelling of it, differs from the baseline, git could be pointed at a
// repository whose config runs a program (core.fsmonitor) even for git status. One small read, no walk.
function rootGitReason(base, wt) {
  const was = Object.fromEntries(Object.entries(base.entries).filter(([k]) => lower(k) === ".git"));
  let now;
  try {
    now = rootGitEntries(wt);
  } catch {
    return "it could not read the worktree's .git";
  }
  return canonical(was) === canonical(now) ? null : "the worktree's .git changed since the session started, so git may read another repository";
}

function folderReason(steps, cwd, wt, strict) {
  let here = cwd;
  for (const x of steps) {
    if ("cd" in x) {
      const t = x.cd === null || here === null ? null : realOr(resolve(here, x.cd));
      if (!t || !within(t, wt)) {
        if (strict) return "it changes to a folder outside the worktree, or one that does not exist";
        here = null;
      } else here = t;
    } else if (x.git && here) {
      const n = nestedGit(here, wt);
      if (n) return `git would run inside the nested repository ${plainText(n, 120)}/.git`;
    }
  }
  return null;
}

// The file-editing tools. Outside the worktree Claude Code would only ASK for them, and with Remote Control the
// prompt can be answered from a phone: the hook refuses instead (Security review of PR #121).
export const EDIT_TOOLS = Object.freeze(["Edit", "Write", "NotebookEdit", "MultiEdit"]);

// realTarget(raw, cwd): the real location an edit of raw would write, found the way the file system walks it: from the
// real cwd (or the root), one component at a time in file-system order, following each symbolic link when it is met
// (at most 40) and applying ".." to the location reached so far, never to the text first (a/link/../x is not a/x
// when link points elsewhere). A component that does not exist ends the walk: only plain names may follow it.
// null when it cannot be told safely (a loop, a file in the way, an unreadable folder, a ".." after the first missing
// name).
function realTarget(raw, cwd) {
  let cur;
  if (isAbsolute(raw)) cur = "/";
  else {
    try {
      cur = realpathSync(cwd);
    } catch {
      return null;
    }
  }
  let parts = raw.split("/");
  let links = 0;
  while (parts.length) {
    const c = parts.shift();
    if (c === "" || c === ".") continue;
    if (c === "..") {
      cur = dirname(cur);
      continue;
    }
    const next = join(cur, c);
    let st;
    try {
      st = lstatSync(next);
    } catch (e) {
      if (e?.code !== "ENOENT") return null;
      const rest = parts.filter((x) => x !== "" && x !== ".");
      return rest.includes("..") ? null : join(next, ...rest);
    }
    if (st.isSymbolicLink()) {
      if (++links > 40) return null;
      let t;
      try {
        t = readlinkSync(next);
      } catch {
        return null;
      }
      if (typeof t !== "string" || t === "" || t.includes("\0")) return null;
      if (isAbsolute(t)) cur = "/";
      parts = [...t.split("/"), ...parts];
      continue;
    }
    if (parts.some((x) => x !== "" && x !== ".") && !st.isDirectory()) return null;
    cur = next;
  }
  return cur;
}

// Read-only tools that take a path: they are not file edits, so the worktree check does not apply (Claude Code's own
// read rules and prompts do).
const READ_ONLY_TOOLS = Object.freeze(["Read", "Grep", "Glob", "LS", "NotebookRead"]);
const PATH_KEYS = Object.freeze(["file_path", "notebook_path", "path"]);
// Inside the worktree these names are never edited with the file tools (the session's deny rules say the same, in
// the spellings they can list): the check compares the real path's segments without case.
const NO_EDIT_NAMES = Object.freeze([".claude", ".git", ".mcp.json", ".husky", ".github", ".npmrc", "node_modules"]);

// aliasHit(real, target): real is the target or inside it, compared without case and after NFKC: APFS is case- and
// normalization-insensitive, and realTarget keeps the spelling it was given, so .github -> ci and an edit of CI/x.yml reach
// the same file (Code review of PR #121). On a case-sensitive file system this only refuses more.
const fold = (p) => p.normalize("NFKC").toLowerCase();
const aliasHit = (real, target) => {
  const r = fold(real);
  const t = fold(target);
  return r === t || within(r, t);
};

// aliasOfProtected(wt, real) -> a reason, or null: for the worktree root and each folder from it down to the folder of
// `real`, any protected name (NO_EDIT_NAMES, in any case spelling listed there) that is a symbolic link makes its
// resolved target protected: `real` equal to it or inside it is refused. lstat only, no tree walk; a link that cannot
// be read or resolved refuses (fails closed); a link to nothing (dangling) still protects the path it names.
function aliasOfProtected(wt, real) {
  const rel = relative(wt, dirname(real));
  const dirs = [wt];
  let d = wt;
  for (const seg of rel === "" ? [] : rel.split("/")) {
    d = join(d, seg);
    dirs.push(d);
  }
  for (const dir of dirs) {
    let names;
    try {
      names = readdirSync(dir);
    } catch (e) {
      if (e?.code === "ENOENT" || e?.code === "ENOTDIR") break; // nothing below a missing folder can be an alias
      return "a folder on the path could not be read, so aliases of protected names could not be checked";
    }
    for (const n of names) {
      if (!NO_EDIT_NAMES.includes(n.normalize("NFKC").toLowerCase())) continue;
      const file = join(dir, n);
      let st;
      try {
        st = lstatSync(file);
      } catch {
        return "a protected name on the path could not be checked";
      }
      if (!st.isSymbolicLink()) continue;
      const t = realTarget(file, dir);
      if (t === null) return `${plainText(n)} is a link that could not be followed safely`;
      if (aliasHit(real, t)) return `that path is what ${plainText(n)} links to, so it is not edited with these tools`;
    }
  }
  return null;
}

// Bounds of the whole-worktree listing of protected-name links (protectedLinkTargets).
export const ALIAS_LIMITS = Object.freeze({ entries: 200_000, ms: 4_000, bytes: 64 * 1024 * 1024, links: 256 });
const isProtectedName = (n) => NO_EDIT_NAMES.includes(n.normalize("NFKC").toLowerCase());

/**
 * protectedLinkTargets(wt, { limits, env, now }) -> { targets: [{ name, target }] } | { reason }: every protected name
 * (NO_EDIT_NAMES) anywhere in the worktree that is a symbolic link, with its resolved target, wherever the link sits.
 * The candidates come from git, never from a tree walk: tracked and untracked (not ignored) paths, and ignored entries
 * collapsed to their top folder, so a link ignored by name (node_modules -> ..) is listed too; a link inside an ignored
 * folder, a nested repository or a submodule is not (the on-path check still sees one on the edited path). Only the
 * candidates whose last name is protected are lstat'ed. Fails closed: git failing or slow, a bound reached, or a link
 * that cannot be followed gives a reason.
 */
export function protectedLinkTargets(wt, { limits = ALIAS_LIMITS, env = process.env, now = Date.now } = {}) {
  const until = now() + limits.ms;
  const genv = { PATH: env.PATH ?? "/usr/bin:/bin", ...(typeof env.HOME === "string" ? { HOME: env.HOME } : {}), GIT_CONFIG_NOSYSTEM: "1" };
  const paths = new Set();
  for (const args of [["--cached", "--others", "--exclude-standard"], ["--others", "--ignored", "--exclude-standard", "--directory"]]) {
    const left = until - now();
    if (left <= 0) return { reason: "listing the worktree's links took too long, so aliases of protected names could not be checked" };
    let out;
    try {
      out = execFileSync("git", ["-c", "core.fsmonitor=", "ls-files", "-z", ...args], { cwd: wt, env: genv, maxBuffer: limits.bytes, timeout: left, stdio: ["ignore", "pipe", "ignore"] });
    } catch {
      return { reason: "git could not list the worktree's files, so aliases of protected names could not be checked" };
    }
    for (const p of out.toString("utf8").split("\0")) {
      if (!p) continue;
      paths.add(p.replace(/\/+$/, ""));
      if (paths.size > limits.entries) return { reason: `the worktree lists more than ${limits.entries} files, so aliases of protected names could not be checked` };
    }
  }
  const targets = [];
  for (const p of paths) {
    if (!p || !isProtectedName(basename(p))) continue;
    if (now() > until) return { reason: "checking the worktree's links took too long, so aliases of protected names could not be checked" };
    const file = join(wt, p);
    let st;
    try {
      st = lstatSync(file);
    } catch (e) {
      if (e?.code === "ENOENT" || e?.code === "ENOTDIR") continue; // listed by git, gone from the disk
      return { reason: "a protected name in the worktree could not be checked" };
    }
    if (!st.isSymbolicLink()) continue;
    if (targets.length >= limits.links) return { reason: `the worktree has more than ${limits.links} links named like protected files, so aliases could not be checked` };
    const t = realTarget(file, dirname(file));
    if (t === null) return { reason: `${plainText(basename(p))} is a link that could not be followed safely` };
    targets.push({ name: basename(p), target: t });
  }
  return { targets };
}

/**
 * editDecision({ dir, input, opts }) -> null (not a file edit, or inside the worktree) or { reason }: deny.
 * Edit, Write and MultiEdit name file_path, NotebookEdit names notebook_path (any other path field refused); any other
 * tool outside MCP and the read-only ones that carries file_path, notebook_path or path is held to the same rule. The
 * target, walked in file-system order with links followed, must be inside the session's worktree (its baseline's),
 * not the worktree itself and not under a name in NO_EDIT_NAMES. Input that cannot be read is refused too.
 */
export function editDecision({ dir, input, opts = {} }) {
  const deny = (why) => ({ reason: `${PREFIX} the Product Lead's file tools may only change files inside the product's worktree (${why}). Files elsewhere are changed through studio commands.` });
  let inp;
  try {
    inp = JSON.parse(input);
  } catch {
    return { reason: `${PREFIX} it could not read what the tool is about to do, so it is refused.` };
  }
  if (!inp || typeof inp !== "object" || Array.isArray(inp)) return { reason: `${PREFIX} it could not read what the tool is about to do, so it is refused.` };
  const tool = inp.tool_name;
  const given = inp.tool_input && typeof inp.tool_input === "object" && !Array.isArray(inp.tool_input) ? PATH_KEYS.filter((k) => Object.hasOwn(inp.tool_input, k)) : [];
  let keys;
  if (EDIT_TOOLS.includes(tool)) {
    const want = tool === "NotebookEdit" ? "notebook_path" : "file_path";
    if (given.length !== 1 || given[0] !== want) return deny(`${tool} names its file in ${want} and in nothing else`);
    keys = [want];
  } else if (typeof tool === "string" && !tool.startsWith("mcp__") && !READ_ONLY_TOOLS.includes(tool) && given.length) keys = given;
  else return null;
  const base = dir ? readBaseline(dir) : null;
  const wt = base ? realOr(base.wt) : null;
  if (!wt) return deny("the worktree could not be determined");
  const cwd = typeof inp.cwd === "string" && isAbsolute(inp.cwd) ? inp.cwd : null;
  let links = null; // the whole worktree's protected-name links, listed once per hook invocation
  for (const k of keys) {
    const target = inp.tool_input[k];
    if (typeof target !== "string" || !target || target.includes("\0")) return deny("it could not read the file path");
    if (target.startsWith("~")) return deny("a path starting with ~ may be read as the home folder");
    if (!isAbsolute(target) && !cwd) return deny("the path is relative and the folder is unknown");
    if (target.includes("//")) return deny("the path has an empty part");
    const real = realTarget(target, cwd ?? "/");
    if (real === null) return deny("the path could not be resolved safely");
    if (real === wt) return deny("that is the worktree itself");
    if (!within(real, wt)) return deny("that path is outside it");
    const segs = relative(wt, real).split("/");
    // File systems fold case beyond ASCII (APFS opens .huſky as .husky), so a name with any character outside printable
    // ASCII is refused, and the protected names are also compared after NFKC and lower-casing.
    if (segs.some((seg) => /[^\x20-\x7e]/.test(seg))) return deny("a name with a character outside printable ASCII is not edited with these tools");
    const bad = segs.find((seg) => NO_EDIT_NAMES.includes(seg.normalize("NFKC").toLowerCase()));
    if (bad) return deny(`${plainText(bad)} is not edited with these tools`);
    // A protected name that is a link to another place in the worktree is an alias: the target is protected too.
    const alias = aliasOfProtected(wt, real);
    if (alias) return deny(alias);
    // A protected-name link anywhere in the worktree (beside, below or away from the edited path) protects its target.
    links ??= protectedLinkTargets(wt, { env: opts.env ?? process.env, ...(opts.aliasLimits ? { limits: opts.aliasLimits } : {}), ...(opts.now ? { now: opts.now } : {}) });
    if (links.reason) return deny(links.reason);
    const hit = links.targets.find((l) => aliasHit(real, l.target));
    if (hit) return deny(`that path is what ${plainText(hit.name)} links to, so it is not edited with these tools`);
  }
  return null;
}

/**
 * decide({ dir, input, opts }) -> null (no decision: the normal rules apply) or { reason, labels } (ask).
 * Reads only tool_input.command and cwd from the hook input.
 */
export function decide({ dir, input, opts = {} }) {
  let inp;
  try {
    inp = JSON.parse(input);
  } catch {
    return { reason: `${PREFIX} it could not read what the tool is about to do, so it needs your OK.`, labels: [] };
  }
  const command = inp?.tool_input?.command;
  if (typeof command !== "string") return inp?.tool_name === "Bash" || inp?.tool_name === "Monitor" ? { reason: `${PREFIX} it could not read the command, so it needs your OK.`, labels: [] } : null;
  const c = classify(command);
  const gits = c.steps.some((x) => x.git);
  if (c.kind === "none" && !gits) return null;
  if (c.always) return { reason: `${PREFIX} ${c.always}, so it cannot vouch for what this command runs.`, labels: [] };
  const base = readBaseline(dir);
  const cwdOf = () => (typeof inp.cwd === "string" && isAbsolute(inp.cwd) ? realOr(inp.cwd) : null);
  if (c.kind === "none") {
    // git that runs no hooks: only a repository's config (core.fsmonitor) makes it run a program, so the root's
    // .git must be as it was (a full check command covers it in the snapshot) and no nested repository is used.
    if (!base) return { reason: `${PREFIX} the session has no baseline of its check files, so this git command needs your OK.`, labels: [] };
    const wt = realOr(base.wt);
    const cwd = cwdOf();
    if (!wt || !cwd || !within(cwd, wt)) return null;
    const why = rootGitReason(base, wt) ?? folderReason(c.steps, cwd, wt, false);
    return why ? { reason: `${PREFIX} ${why}, so it cannot vouch for what this command runs.`, labels: [] } : null;
  }
  if (!base) return { reason: `${PREFIX} the session has no baseline of its check files, so this command needs your OK.`, labels: [] };
  if (base.error) return { reason: `${PREFIX} at the start ${base.error}, so it cannot vouch for what this command runs.`, labels: [] };
  const wt = realOr(base.wt);
  const cwd = cwdOf();
  if (!wt || !cwd || !within(cwd, wt)) return { reason: `${PREFIX} this command runs outside the product's worktree, so it cannot vouch for what it runs.`, labels: [] };
  const why = folderReason(c.steps, cwd, wt, true);
  if (why) return { reason: `${PREFIX} ${why}, so it cannot vouch for what this command runs.`, labels: [] };
  let cur;
  try {
    cur = snapshot(wt, opts);
  } catch (e) {
    return { reason: `${PREFIX} ${e instanceof GuardError ? e.message : "it could not check the worktree"}, so it cannot vouch for what this command runs.`, labels: [] };
  }
  const changed = changedLabels(base.entries, cur);
  if (!changed.length) return null;
  const shown = changed.filter(validLabel);
  return { reason: `${PREFIX} the Product Lead changed ${changedText(shown, changed.length - shown.length)} since the session started, and this command runs code those files decide. Allow it only if you agree with those changes.`, labels: shown };
}

const denyOutput = (reason) => JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "deny", permissionDecisionReason: reason } });
const askOutput = (reason) => JSON.stringify({ hookSpecificOutput: { hookEventName: "PreToolUse", permissionDecision: "ask", permissionDecisionReason: reason } });

function readInput(fd = 0) {
  const buf = Buffer.alloc(MAX_INPUT);
  let n = 0;
  try {
    for (let r; n < MAX_INPUT && (r = readSync(fd, buf, n, MAX_INPUT - n, null)) > 0; ) n += r;
  } catch {
    // no input
  }
  return buf.subarray(0, n).toString("utf8");
}

/** main(argv, { input, out, now, opts }) -> exit code. Prints the ask decision or nothing; asks on any error. */
export function main(argv, { input = () => readInput(), out = (s) => process.stdout.write(s), now = Date.now, opts = {} } = {}) {
  try {
    const [dir, name] = argv;
    // A wrong state folder means no baseline: check commands then ask; nothing is written.
    const ok = argv.length === 2 && validDir(dir, name);
    const text = input();
    if (Buffer.byteLength(text) >= MAX_INPUT) {
      out(denyOutput(`${PREFIX} the tool's input is larger than 1 MiB: write the file in smaller parts.`));
      return 0;
    }
    const e = editDecision({ dir: ok ? dir : null, input: text, opts });
    if (e) {
      out(denyOutput(e.reason));
      return 0;
    }
    const d = decide({ dir: ok ? dir : null, input: text, opts });
    if (!d) return 0;
    try {
      if (ok) writeAsk(dir, d.labels, now());
    } catch {
      // the prompt matters, the record is for the Console
    }
    out(askOutput(d.reason));
    return 0;
  } catch {
    // Anything unexpected: refused, never left to a prompt that a phone could answer (Remote Control).
    out(denyOutput(`${PREFIX} it failed, so this is refused.`));
    return 0;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = main(process.argv.slice(2));
