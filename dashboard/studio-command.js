// How the Console writes the studio command for the Director to copy: plain `studio` only when the
// studio a terminal would run is THIS checkout's bin/studio (real paths compared), otherwise the
// path to this checkout's bin/studio (home folder as ~ when safe, single-quoted when the path has
// spaces or shell characters). Never `studio` when it would run another checkout or nothing. Node built-ins only.
import { lstatSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";

// Where `studio link` may have put the command (Homebrew's bins; ~/.local/bin is added at run time).
export const STANDARD_DIRS = ["/opt/homebrew/bin", "/usr/local/bin", "/home/linuxbrew/.linuxbrew/bin"];

const SAFE = /^[A-Za-z0-9_./~+-]+$/;
const shellQuote = (s) => `'${String(s).replace(/'/g, "'\\''")}'`;

// tildeCommand: a path as the user would type it (home folder as ~ when safe).
export function tildeCommand(path, home = homedir()) {
  const short = home && path.startsWith(`${home}/`) ? `~${path.slice(home.length)}` : path;
  return SAFE.test(short) ? short : shellQuote(path);
}

// runnable: the real path of an executable regular file at P (links followed), else null.
function runnable(p, real, stat) {
  try {
    const r = real(p);
    const st = stat(r);
    return st.isFile() && (st.mode & 0o111) !== 0 ? r : null;
  } catch {
    return null;
  }
}

// linkedHere: true only when the studio a shell finds first on PATH is this checkout's bin/studio,
// and every studio in a standard install folder that is on PATH is too. A folder that is not on
// PATH is never relied on: a command that works for the Console could fail in the Director's shell.
export function linkedHere(cwd, { env = process.env, real = realpathSync, stat = statSync, standardDirs = [...STANDARD_DIRS, join(homedir(), ".local", "bin")] } = {}) {
  const target = runnable(join(cwd, "bin", "studio"), real, stat);
  if (!target) return false;
  const entries = String(env.PATH ?? "").split(":");
  // A relative or empty entry ("", ".", "bin") is searched by the shell from wherever the Director
  // stands, so what `studio` runs cannot be known: the full path then.
  if (entries.some((d) => !isAbsolute(d))) return false;
  const trim = (d) => (d.length > 1 ? d.replace(/\/+$/, "") : d);
  const path = entries.map(trim);
  const first = path.map((d) => runnable(join(d, "studio"), real, stat)).find(Boolean);
  if (first !== target) return false;
  for (const d of standardDirs.map(trim)) {
    if (!path.includes(d)) continue;
    if (!exists(join(d, "studio"))) continue;
    if (runnable(join(d, "studio"), real, stat) !== target) return false;
  }
  return true;
}

// exists: anything at P, a dangling link included.
function exists(p) {
  try {
    lstatSync(p);
    return true;
  } catch {
    return false;
  }
}

// createStudioCommand: a function that returns the command prefix, worked out at render time and
// cached for ttlMs, so `studio link` shows up without restarting the Console.
export function createStudioCommand({ cwd, ttlMs = 5000, now = Date.now, home = homedir(), ...opts }) {
  const full = tildeCommand(join(cwd, "bin", "studio"), home);
  let cached = null;
  return () => {
    const t = now();
    if (!cached || t - cached.at >= ttlMs) cached = { at: t, value: linkedHere(cwd, opts) ? "studio" : full };
    return cached.value;
  };
}
