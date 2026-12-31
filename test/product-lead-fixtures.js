// Fixtures for the Product Lead session tests: a stub claude (never the real one), the real tmux on a private test
// socket per test (killed afterwards), and products with a kickoff worktree. Never the channel's "studio" socket,
// the real state folder or the real ~/.claude.
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, rmSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { randomBytes } from "node:crypto";
import { main } from "../lib/product.js";
import { monorepo, use } from "./product-fixtures.js";

const which = (b) => {
  for (const d of ["/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin"]) if (existsSync(join(d, b))) return join(d, b);
  return null;
};
export const TMUX = which("tmux");
export const hasTmux = Boolean(TMUX);

// stubClaude(dir): `claude auth status --json` prints <dir>/auth.json; otherwise it records its environment and
// arguments and sleeps, or exits at once: with status 0 and no output when <dir>/exit-now exists, and as Claude Code
// does on a refused argument when <dir>/die-now exists (its text on stderr, status 1).
function stubClaude(bin, dump) {
  const f = join(bin, "claude");
  writeFileSync(
    f,
    `#!/bin/sh
if [ "$1" = auth ]; then cat '${dump}/auth.json'; exit 0; fi
env > '${dump}/env.txt.tmp' && mv '${dump}/env.txt.tmp' '${dump}/env.txt'
printf '%s\\n' "$@" > '${dump}/argv.txt'
[ -f '${dump}/exit-now' ] && exit 0
[ -f '${dump}/die-now' ] && { cat '${dump}/die-now' >&2; exit 1; }
exec sleep 60
`,
  );
  chmodSync(f, 0o755);
}

export const SUBSCRIPTION = { loggedIn: true, authMethod: "claude.ai", apiProvider: "firstParty" };

/** sandbox(): { m, env, state, dump, socket, run(argv, extra), tmux(args), kill(), product(name, {brief}) } */
export function sandbox({ max } = {}) {
  const m = monorepo();
  const base = realpathSync(mkdtempSync(join(tmpdir(), "studio-product-lead-")));
  const bin = join(base, "bin");
  const dump = join(base, "dump");
  const state = join(base, "state");
  mkdirSync(bin);
  mkdirSync(dump);
  stubClaude(bin, dump);
  for (const b of ["tmux", "git"]) symlinkSync(which(b), join(bin, b));
  // Linux (a CI runner has no bubblewrap): stand-ins that succeed, so start's own sandbox check passes in a start
  // that runs as a child process too. macOS runs its real sandbox-exec check.
  if (process.platform === "linux") {
    for (const b of ["bwrap", "socat"]) {
      writeFileSync(join(bin, b), "#!/bin/sh\nexit 0\n");
      chmodSync(join(bin, b), 0o755);
    }
  }
  symlinkSync(process.execPath, join(bin, "node"));
  writeFileSync(join(dump, "auth.json"), JSON.stringify(SUBSCRIPTION));
  // studio link has linked this checkout's product-lead skill into the fixture's Claude config folder.
  mkdirSync(join(m.root, ".claude", "skills"), { recursive: true });
  if (!existsSync(join(m.root, ".claude", "skills", "product-lead"))) symlinkSync(resolve(import.meta.dirname, "..", "claude", "skills", "product-lead"), join(m.root, ".claude", "skills", "product-lead"));
  const socket = `studio-products-test-${randomBytes(6).toString("hex")}`;
  const env = {
    ...m.env,
    PATH: `${bin}:/usr/bin:/bin`,
    STUDIO_BIN_DIRS: "",
    STUDIO_PRODUCT_LEAD_REMOTE_CONTROL: "off", // tests that are not about Remote Control start without it (it is on by default)
    STUDIO_STATE_DIR: state,
    STUDIO_TEST: "1",
    STUDIO_TEST_PRODUCT_LEAD_SOCKET: socket,
    // Claude Code's managed settings folder: an empty one of the test's own, never the machine's.
    STUDIO_TEST_MANAGED_SETTINGS_DIR: join(base, "managed"),
    USER: "tester",
    LOGNAME: "tester",
    SHELL: "/bin/sh",
    TMPDIR: base,
    LANG: "en_US.UTF-8",
    ...(max ? { STUDIO_PRODUCT_LEAD_MAX_SESSIONS: String(max) } : {}),
  };
  const tmuxEnv = { PATH: "/usr/bin:/bin", HOME: m.root };
  const tmux = (args, extraEnv = {}) => execFileSync(TMUX, ["-L", socket, ...args], { env: { ...tmuxEnv, ...extraEnv }, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  const kill = () => {
    try {
      tmux(["kill-server"]);
    } catch {
      // not running
    }
    // tmux leaves its socket file behind after kill-server: remove this test's own (exact name).
    rmSync(join("/tmp", `tmux-${process.getuid()}`, socket), { force: true });
  };
  async function run(argv, extra = {}) {
    const out = [];
    const err = [];
    use(m);
    // sandboxCheck: Claude Code's sandbox counts as available (a CI runner has no bubblewrap); a test passes its own.
    // startWatchMs: how long start watches a new session for one that ends at once (3 s outside tests); the stub
    // exits within milliseconds, so a short watch is enough here (a test of a dying session passes its own).
    const code = await main(argv, { env: { ...env, ...(extra.env ?? {}) }, cwd: m.root, out: (s) => out.push(s), err: (s) => err.push(s), sandboxCheck: () => null, startWatchMs: 250, ...extra, ...(extra.env ? { env: { ...env, ...extra.env } } : {}) });
    return { code, out: out.join("\n"), err: err.join("\n") };
  }
  async function product(name, { brief = true } = {}) {
    const r = await run(["new", name]);
    if (r.code !== 0) throw new Error(r.err);
    if (brief) {
      const f = join(m.dir, ".claude", "worktrees", `product-${name}`, "docs", "products", name, "brief.md");
      writeFileSync(f, readFileSync(f, "utf8").replace("One or two sentences.", `A small ${name} tracker for one household.`));
    }
    return join(m.dir, ".claude", "worktrees", `product-${name}`);
  }
  const waitFor = async (file, ms = 8000) => {
    const until = Date.now() + ms;
    while (!existsSync(file)) {
      if (Date.now() > until) throw new Error(`timed out waiting for ${file}`);
      await new Promise((r) => setTimeout(r, 50));
    }
    return readFileSync(file, "utf8");
  };
  return { m, base, bin, env, state, dump, socket, run, tmux, kill, product, waitFor };
}
