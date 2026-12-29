// The planner session's checks guard: a Claude Code PreToolUse hook (settings written by lib/planner.js).
//
//   node lib/planner-guard.js <state>/planner/<name> <name>      (stdin: the hook input; stdout: the decision)
//
// The rule (Product Director, 2026-12-29): the planner runs the repository's check commands without asking only
// while it has not changed the files that decide what those commands execute; once it has, those commands ask
// at the planner's terminal. `studio product start` takes the baseline (writeBaseline) before the planner starts:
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
// the planner writes those. A planner steered by a web page can put any code in a test and run it with an
// unchanged package.json. The guard only stops the short ways round: a changed script, hook or runner config
// that turns an allowed check into another command. The measure that would stop a push or an upload from test
// code is running the checks without network (Claude Code's sandbox; see docs/product-kickoff.md).
//
// Files it writes, both 0600 in the planner's state folder (outside the worktree; the planner may not read or
// edit it): guard-baseline.json (start) and guard.json, {event: "guard-ask", files: [label, ... at most 10], ts}
// when it asked. Labels are names from the guarded list, validated again on reading. Node built-ins only.
import { execFileSync } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { chmodSync, closeSync, constants, fstatSync, lstatSync, openSync, readdirSync, readFileSync, readlinkSync, readSync, realpathSync, renameSync, statSync, writeFileSync } from "node:fs";
import { basename, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { validDir } from "./planner-hook.js";

export const BASELINE_FILE = "guard-baseline.json";
export const GUARD_FILE = "guard.json";
const MAX_INPUT = 1024 * 1024;
const MAX_COMMAND = 64 * 1024;
export const PREFIX = "Studio checks guard:";
// plainText(s): a planner-controlled name (an npm option, a folder) as it may appear in a reason Claude Code
// shows at the terminal: only plain characters, nothing that could steer the terminal.
const plainText = (s, max = 40) => String(s).slice(0, max).replace(/[^A-Za-z0-9._@+=\/:-]/g, "?");

// Bounds of one check. Anything over a bound answers "ask" (never a silent pass). `ms` stays far below the hook
// timeout in the settings (30 s), because a hook that times out fails open.
export const LIMITS = Object.freeze({ entries: 100_000, depth: 24, files: 2_000, fileBytes: 1024 * 1024, hookFiles: 64, ms: 8_000, baselineBytes: 8 * 1024 * 1024 });

// ---------- what is guarded ----------

// The guarded files, by file name, anywhere in the worktree (so every workspace package is covered, also one
// added later) except inside node_modules and .git. Each entry: why changing it changes what an allowed check
// runs. Deliberately NOT guarded: tsconfig*.json (it names no program; tsc runs no plugins, and `paths` can only
// point imports at other planner-written files, which are the residual anyway), .env files and .nvmrc (data;
// nothing in the planner's environment loads them as config), and test and source files (the residual above).
export const GUARDED = Object.freeze([
  // npm reads scripts (what npm test and npm run run), config (npm_package_config_* in scripts), workspaces and
  // the hook and runner settings from it. Only the keys in PACKAGE_KEYS count, so a changed description or
  // dependency list does not ask; an unparsable file counts as changed.
  { name: "package.json", re: /^package\.json$/ },
  // npm ci installs exactly what the lockfile names, from any URL it gives.
  { name: "package-lock.json", re: /^(?:package-lock|npm-shrinkwrap)\.json$/ },
  // npm config: script-shell and node-options name the program a script runs in; registry, where npm ci fetches.
  { name: ".npmrc", re: /^\.npmrc$/ },
  // husky's git hooks (and its _/ runner), run by git commit.
  { name: ".husky/", dir: ".husky" },
  // The usual core.hooksPath folder of projects without husky.
  { name: ".githooks/", dir: ".githooks" },
  // The commands lint-staged runs on staged files from the pre-commit hook.
  { name: "lint-staged config", re: /^(?:lint-staged\.config\.[a-z]+|\.lintstagedrc(?:\.[a-z]+)?)$/ },
  // simple-git-hooks and pre-commit: the hook commands themselves.
  { name: "simple-git-hooks config", re: /^\.?simple-git-hooks\.[a-z]+$/ },
  { name: ".pre-commit-config.yaml", re: /^\.pre-commit-config\.ya?ml$/ },
  // Which tasks turbo runs for a script, and the commands nx targets run.
  { name: "turbo.json", re: /^turbo\.jsonc?$/ },
  { name: "nx.json, project.json", re: /^(?:nx|project)\.json$/ },
  // Test runner configs: setup files, global setup, reporters and plugins they load; playwright's webServer is
  // a command it starts. vitest also reads the vite config.
  { name: "vitest config", re: /^vitest\.(?:config|workspace|projects)\.[a-z]+$/ },
  { name: "vite config", re: /^vite\.config\.[a-z]+$/ },
  { name: "jest config", re: /^jest\.config\.[a-z]+$/ },
  { name: "playwright config", re: /^playwright\.config\.[a-z]+$/ },
  { name: "mocha config", re: /^\.mocharc(?:\.[a-z]+)?$/ },
  { name: "ava config", re: /^ava\.config\.[a-z]+$/ },
  { name: "c8 and nyc config", re: /^\.(?:c8rc|nycrc)(?:\.[a-z]+)?$/ },
  // npm run lint loads the eslint config and the plugins it names; lint-staged usually runs prettier, which loads
  // the plugins its config names; jest's default transform loads the babel config.
  { name: "eslint config", re: /^(?:eslint\.config\.[a-z]+|\.eslintrc(?:\.[a-z]+)?)$/ },
  { name: "prettier config", re: /^(?:prettier\.config\.[a-z]+|\.prettierrc(?:\.[a-z]+)?)$/ },
  { name: "babel config", re: /^(?:babel\.config\.[a-z]+|\.babelrc(?:\.[a-z]+)?)$/ },
]);

// The package.json keys that decide what a check runs: scripts; config (npm_package_config_* in scripts);
// workspaces (what --workspaces runs); the hook tools' settings; the runner settings read from package.json.
export const PACKAGE_KEYS = Object.freeze(["scripts", "config", "workspaces", "lint-staged", "husky", "simple-git-hooks", "pre-commit", "jest", "mocha", "ava", "c8", "nyc", "eslintConfig", "prettier", "babel"]);

// Folders the walk never enters: dependencies (edits there are denied by the settings, and npm ci restores
// them from the guarded lockfile) and git's own folder (not editable by the planner).
const SKIP_DIRS = new Set(["node_modules", ".git"]);
const HOOK_DIRS = new Set(GUARDED.filter((g) => g.dir).map((g) => g.dir));

/** guardedPath(rel): a relative path the guard watches (by file name, or inside a hook folder). */
export function guardedPath(rel) {
  if (typeof rel !== "string" || rel === "") return false;
  const parts = rel.split("/");
  if (parts.some((p) => p === "" || p === "." || p === "..")) return false;
  if (parts.slice(0, -1).some((p) => HOOK_DIRS.has(p))) return true;
  const base = parts.at(-1);
  return GUARDED.some((g) => g.re && g.re.test(base));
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
  if (m[3] !== undefined) return parts.at(-1) === "package.json" && PACKAGE_KEYS.includes(m[3]);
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

/** waitingText(files): the Console's line for a planner the guard stopped. */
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
// data (the preview renders only the design system's own scripts), so they are not here.
export const RUNNERS = Object.freeze(new Set(["npm", "npx", "pnpm", "pnpx", "yarn", "yarnpkg", "bun", "bunx", "corepack", "node", "nodejs", "deno", "tsx", "ts-node", "turbo", "nx", "vitest", "jest", "playwright", "mocha", "ava", "c8", "nyc", "eslint", "prettier", "lint-staged", "husky", "git"]));
// git subcommands that run no hooks and no repository program (with the git config the planner cannot change).
// Any other subcommand, an alias included, counts as one that may run hooks.
export const GIT_NO_HOOKS = Object.freeze(new Set(["status", "log", "show", "diff", "branch", "add", "rev-parse", "ls-files", "ls-tree", "cat-file", "blame", "describe", "shortlog", "grep", "help", "version"]));
// git global options that point git at another repository, config or program: the baseline cannot vouch.
const GIT_ELSEWHERE = /^(?:-C|-c|--git-dir|--work-tree|--namespace|--exec-path|--config-env|--super-prefix|--attr-source|--list-cmds)(?:=|$)|^-[Cc]./;
const GIT_ARG_OPTS = new Set(["-C", "-c", "--git-dir", "--work-tree", "--namespace", "--config-env", "--super-prefix", "--attr-source"]);
// npm options before `--` that change nothing about what runs. Any other option (--prefix, --script-shell,
// --node-options, --userconfig, and every abbreviation npm accepts for them) asks.
export const NPM_SAFE_FLAGS = Object.freeze(new Set(["-s", "--silent", "-q", "--quiet", "--if-present", "--ignore-scripts", "--no-audit", "--no-fund", "--json", "--workspaces", "-ws", "--include-workspace-root", "--no-color", "--verbose"]));
// The classification has to be right for every command the planner's allowlist can let through (studio, npm,
// git, ls); any other program asks under the normal rules anyway. Reading the wrappers below is defence in depth.
// Words that only pass the rest of the line on as a command.
const PASS_WRAPPERS = new Set(["command", "exec", "builtin", "nocorrect", "noglob", "time"]);
// Programs that run another command the guard would have to read inside them.
const RUN_WRAPPERS = new Set(["env", "sudo", "doas", "su", "nice", "nohup", "timeout", "gtimeout", "stdbuf", "xargs", "sh", "bash", "zsh", "dash", "ksh", "fish", "csh", "tcsh", "eval", "source", ".", "watch", "caffeinate", "script", "unbuffer", "parallel", "flock", "chronic", "ionice", "chroot", "arch", "sandbox-exec", "open", "osascript", "trap"]);
const RESERVED = new Set(["if", "then", "else", "elif", "fi", "for", "while", "until", "do", "done", "case", "esac", "select", "function", "coproc", "{", "}", "[[", "]]", "repeat", "foreach"]);
const ASSIGN = /^[A-Za-z_][A-Za-z0-9_]*(?:\[[^\]]*\])?\+?=/;
const plainRel = (w) => !w.dynamic && /^[A-Za-z0-9._@+/-]+$/.test(w.text) && !w.text.startsWith("/") && !w.text.startsWith("-") && !w.text.split("/").includes("..");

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
    return { kind: "cd", ok: prog !== "popd" && Boolean(target) && plainRel(target) };
  }
  if (prog === "find") return args.some((a) => /^-(?:exec|execdir|ok|okdir)$/.test(a.text)) ? { kind: "unsure", reason: "find runs another command" } : { kind: "none" };
  if (!RUNNERS.has(prog)) return { kind: "none" };
  if (prog === "git") {
    let j = 0;
    while (j < args.length && args[j].text.startsWith("-")) {
      if (args[j].dynamic) return { kind: "unsure", reason: "a git option the shell expands" };
      if (GIT_ELSEWHERE.test(args[j].text)) return { kind: "check", family: "git", always: "it points git at another folder, config or program" };
      j += GIT_ARG_OPTS.has(args[j].text) ? 2 : 1;
    }
    const sub = args[j];
    if (!sub) return { kind: "none" };
    if (sub.dynamic) return { kind: "unsure", reason: "the shell works out the git command" };
    if (GIT_NO_HOOKS.has(sub.text)) return { kind: "none" };
    return { kind: "check", family: `git ${plainText(sub.text, 30)}`, always: env };
  }
  if (prog === "npm") {
    let sub = null;
    let always = env;
    for (let j = 0; j < args.length; j++) {
      const a = args[j];
      if (a.text === "--" && !a.dynamic) break;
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
  if (p.unsure) return { kind: "check", always: p.unsure, families: [] };
  const families = [];
  let always = null;
  let away = false;
  for (const seg of p.segments) {
    const r = classifySegment(seg);
    if (r.kind === "unsure") return { kind: "check", always: r.reason, families };
    if (r.kind === "cd") away ||= !r.ok;
    if (r.kind === "check") {
      families.push(r.family);
      always ??= r.always ?? null;
    }
  }
  if (!families.length) return { kind: "none", always: null, families };
  if (away) always ??= "it changes to a folder the guard does not check first";
  return { kind: "check", always, families };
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

// readCapped(file, max): the file's bytes, opened without following a link, at most max bytes.
function readCapped(file, max) {
  const fd = openSync(file, constants.O_RDONLY | constants.O_NOFOLLOW);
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
  const buf = readCapped(join(wt, rel), limits.fileBytes);
  if (basename(rel) !== "package.json") {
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
 * read with PATH and HOME only: the planner's own git commit runs with the pane's environment, which has no
 * XDG_CONFIG_HOME or GIT_* variables, so the start and the hook read the same config.
 */
export function gitHooksDir(wt, env = process.env) {
  const genv = { PATH: env.PATH ?? "/usr/bin:/bin" };
  if (typeof env.HOME === "string") genv.HOME = env.HOME;
  let out;
  try {
    out = execFileSync("git", ["-c", "core.fsmonitor=", "rev-parse", "--git-path", "hooks"], { cwd: wt, env: genv, encoding: "utf8", timeout: 3_000, stdio: ["ignore", "pipe", "ignore"], maxBuffer: 64 * 1024 });
  } catch {
    throw new GuardError("git could not say where its hooks are");
  }
  const p = out.replace(/\n$/, "");
  if (!p || p.includes("\n")) throw new GuardError("git could not say where its hooks are");
  return resolve(wt, p);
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
      if (e.isSymbolicLink()) {
        if (HOOK_DIRS.has(e.name)) out[`${r}/`] = "symlink";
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
        if (SKIP_DIRS.has(e.name)) continue;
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
  const hooks = hooksDir(wt, env);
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
    return { wt: b.wt, entries: b.entries, ...(b.error ? { error: b.error.slice(0, 200) } : {}) };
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
  if (c.kind === "none") return null;
  if (c.always) return { reason: `${PREFIX} ${c.always}, so it cannot vouch for what this command runs.`, labels: [] };
  const base = readBaseline(dir);
  if (!base) return { reason: `${PREFIX} the session has no baseline of its check files, so this command needs your OK.`, labels: [] };
  if (base.error) return { reason: `${PREFIX} at the start ${base.error}, so it cannot vouch for what this command runs.`, labels: [] };
  const wt = realOr(base.wt);
  const cwd = typeof inp.cwd === "string" && isAbsolute(inp.cwd) ? realOr(inp.cwd) : null;
  if (!wt || !cwd || !within(cwd, wt)) return { reason: `${PREFIX} this command runs outside the product's worktree, so it cannot vouch for what it runs.`, labels: [] };
  let cur;
  try {
    cur = snapshot(wt, opts);
  } catch (e) {
    return { reason: `${PREFIX} ${e instanceof GuardError ? e.message : "it could not check the worktree"}, so it cannot vouch for what this command runs.`, labels: [] };
  }
  const changed = changedLabels(base.entries, cur);
  if (!changed.length) return null;
  const shown = changed.filter(validLabel);
  return { reason: `${PREFIX} the planner changed ${changedText(shown, changed.length - shown.length)} since the session started, and this command runs code those files decide. Allow it only if you agree with those changes.`, labels: shown };
}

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
    const d = decide({ dir: ok ? dir : null, input: input(), opts });
    if (!d) return 0;
    try {
      if (ok) writeAsk(dir, d.labels, now());
    } catch {
      // the prompt matters, the record is for the Console
    }
    out(askOutput(d.reason));
    return 0;
  } catch {
    out(askOutput(`${PREFIX} it failed, so this needs your OK.`));
    return 0;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) process.exitCode = main(process.argv.slice(2));
