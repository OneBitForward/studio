// How the Console writes the studio command for the Director to copy: plain `studio` only when the
// studio a terminal would run is THIS checkout's bin/studio (real paths compared), otherwise the
// path to this checkout's bin/studio (home folder as ~ when safe). Never `studio` when it would run
// another checkout or nothing. Node built-ins only.
import { realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { isAbsolute, join } from "node:path";

// Where `studio link` puts the command (Homebrew's bin, else ~/.local/bin). The Console's own PATH
// can differ from the Director's shell (a service, an app launcher), so these are checked as well
// when no studio is on the Console's PATH.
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

// linkedHere: true when the first studio on PATH (or, with none on PATH, the first one in the
// standard install folders) is this checkout's bin/studio.
export function linkedHere(cwd, { env = process.env, real = realpathSync, stat = statSync, standardDirs = [...STANDARD_DIRS, join(homedir(), ".local", "bin")] } = {}) {
  const target = runnable(join(cwd, "bin", "studio"), real, stat);
  if (!target) return false;
  for (const d of String(env.PATH ?? "").split(":")) {
    if (!isAbsolute(d)) continue;
    const r = runnable(join(d, "studio"), real, stat);
    if (r) return r === target; // a shell runs the first one it finds
  }
  for (const d of standardDirs) {
    const r = runnable(join(d, "studio"), real, stat);
    if (r) return r === target;
  }
  return false;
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
