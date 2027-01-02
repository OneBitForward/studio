// studio selftest product-flow: the product flow end to end, as the Director uses it, against a throwaway world.
// Run it before merging a change to the product flow, to how any agent session is launched, or to the Console's
// product pages (AGENTS.md). It touches nothing real, and removes everything it made, also when a step fails:
//
//   - a temporary folder holds a state folder, a home folder (HOME for everything it starts), and a product
//     monorepo checkout with a bare "origin" on disk (the home folder's git config rewrites its GitHub address to
//     that folder and switches https and ssh off, so nothing reaches GitHub);
//   - the Product Lead sessions run on a tmux socket of its own (studio-products-test-*), never "studio-products";
//   - a Console of its own on a free port (never 4317 or 4318), without its background checks, in the environment
//     the Console service has under launchd (PATH and the settings only: no LANG, no TERM);
//   - headless Chrome with a throwaway profile (--use-mock-keychain --password-store=basic), no visible window;
//   - the real claude binary with the real arguments, pointed by the throwaway home's settings at a local stand-in
//     for the API (selftest/stand-in-api.js) with a stand-in key: no sign-in, no network, no subscription use.
//     A one-line wrapper answers `claude auth status` (studio product start requires a subscription login, and the
//     stand-in is not one) and makes the first start end at once on purpose, so the self-test sees a dead session
//     reported and replaced; a Market Analyst launch (--restricted) records its one user message and arguments in
//     the throwaway folder and ends at once, so a research start reaches no model and no search; every other call
//     execs the real binary with its arguments unchanged.
//
// The Console runs without the caller's agent markers, as the tests' Director-side runs do (test/agent-env.js):
// start, stop and the Console's actions refuse agent sessions, and here they act on the throwaway world only.
//
// Prints one PASS / FAIL / SKIP line per step; exits 1 when any step failed. Node built-ins only.
import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { claudeArgs, claudeTmpRoot, findBin, paneLastLine, sandboxCheck, sessionName, tmpSlug } from "../lib/product-lead.js";
import { CHROME, launchBrowser, wait } from "./headless-chrome.js";
import { researchLaunch, reviewerLaunch } from "./launch-checks.js";
import { standInEnv, startStandIn, STAND_IN_KEY, STAND_IN_REPLY } from "./stand-in-api.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
export const NAME = "flowcheck";
const REAL_CONSOLE_PORTS = [4317, 4318];
const SUBSCRIPTION_ANSWER = '{"loggedIn":true,"authMethod":"claude.ai","apiProvider":"firstParty"}';
export const DIE_LINE = "Error: the self-test's first start ends at once on purpose";
// The guidance the self-test gives the research through the Console's Start research page (generic, harmless).
export const GUIDANCE = "Self-test guidance: look at shared households first, and assume the flat subscription is the only build cost.";

// ---------- the step list ----------

/** createSteps(out): steps run in order; a failed step skips the ones after it that need it (needs: true). */
export function createSteps(out = (s) => process.stdout.write(`${s}\n`)) {
  const results = [];
  let blocked = null;
  return {
    results,
    async step(name, fn, { needs = true } = {}) {
      if (needs && blocked) {
        results.push({ name, status: "SKIP", detail: `not run: ${blocked} failed` });
        out(`SKIP  ${name}: not run (an earlier step failed)`);
        return null;
      }
      try {
        const r = await fn();
        if (r && typeof r === "object" && r.skip) {
          results.push({ name, status: "SKIP", detail: r.skip });
          out(`SKIP  ${name}: ${r.skip}`);
          return r;
        }
        results.push({ name, status: "PASS", detail: String(r ?? "") });
        out(`PASS  ${name}${r ? `: ${r}` : ""}`);
        return r;
      } catch (e) {
        const detail = oneLine(e?.message ?? e);
        results.push({ name, status: "FAIL", detail });
        out(`FAIL  ${name}: ${detail}`);
        if (needs) blocked ??= name;
        return null;
      }
    },
  };
}

export const oneLine = (s) => paneLastLine(String(s ?? "").replace(/\n+/g, " "), process.env.HOME) || "no detail";
const must = (ok, why) => {
  if (!ok) throw new Error(why);
};

// ---------- the throwaway world ----------

const GIT_ID = { GIT_AUTHOR_NAME: "Selftest", GIT_AUTHOR_EMAIL: "selftest@example.com", GIT_COMMITTER_NAME: "Selftest", GIT_COMMITTER_EMAIL: "selftest@example.com" };
const MANIFEST = { schemaVersion: 1, root: { attributes: { "data-character": { values: ["crisp", "soft", "editorial"] }, "data-accent": { values: ["ember", "blue", "violet", "teal", "green", "pink", "amber", "graphite"] } }, assignments: [{ id: "console", product: "Console", character: "crisp", accent: "graphite" }] } };
const DIST = ["design-system.css", "theme-init.js", "theme-switch.js", "fonts-inter.css", "fonts/inter-latin.woff2", "masks/chevron.svg"];

/** makeWorld({ claude, tmux }) -> the temporary folders and helpers; nothing outside its folder is written. */
export function makeWorld({ claude, tmux }) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "studio-selftest-")));
  try {
    return buildWorld(root, { claude, tmux });
  } catch (e) {
    // A world that could not be built is removed at once: run() never learns its path.
    rmSync(root, { recursive: true, force: true });
    throw e;
  }
}

function buildWorld(root, { claude, tmux }) {
  const w = {
    root,
    home: join(root, "home"),
    state: join(root, "state"),
    bin: join(root, "bin"),
    checkouts: join(root, "checkouts"),
    checkout: join(root, "checkouts", "platform"),
    bare: join(root, "origin.git"),
    socket: `studio-products-test-${randomBytes(6).toString("hex")}`,
    repo: "example-org/platform",
    claude,
  };
  w.worktree = join(w.checkout, ".claude", "worktrees", `product-${NAME}`);
  w.settingsFile = join(w.state, "product-lead", NAME, "settings.json");
  w.dieOnce = join(root, "die-once");
  w.researchInput = join(root, "research-input.txt");
  w.researchArgs = join(root, "research-args.txt");
  for (const d of [w.home, w.bin, w.checkout, join(w.home, ".claude", "skills"), join(w.home, "tmp")]) mkdirSync(d, { recursive: true, mode: 0o700 });
  mkdirSync(w.state, { mode: 0o700 });
  // Git: the GitHub address goes to the bare folder; https and ssh are off, so nothing can reach GitHub.
  writeFileSync(join(w.home, ".gitconfig"), `[url "${w.bare}"]\n\tinsteadOf = https://github.com/${w.repo}.git\n[protocol "https"]\n\tallow = never\n[protocol "ssh"]\n\tallow = never\n[user]\n\tname = Selftest\n\temail = selftest@example.com\n`);
  const gitEnv = { PATH: "/usr/bin:/bin:/opt/homebrew/bin:/usr/local/bin", HOME: w.home, GIT_CONFIG_NOSYSTEM: "1", ...GIT_ID };
  const git = (dir, ...args) => execFileSync("git", ["-C", dir, ...args], { env: gitEnv, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
  execFileSync("git", ["init", "--quiet", "--bare", "--initial-branch=main", w.bare], { env: gitEnv });
  git(w.checkout, "init", "--quiet", "--initial-branch=main");
  const files = {
    "package.json": `${JSON.stringify({ name: "selftest-platform", private: true, scripts: { test: "true" } }, null, 2)}\n`,
    "packages/design-system/components.manifest.json": JSON.stringify(MANIFEST),
    "docs/products/README.md": "# Products\n",
    ...Object.fromEntries(DIST.map((f) => [`packages/design-system/dist/${f}`, `/* ${f} */\n`])),
  };
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(dirname(join(w.checkout, rel)), { recursive: true });
    writeFileSync(join(w.checkout, rel), text);
  }
  git(w.checkout, "add", "-A");
  git(w.checkout, "commit", "--quiet", "-m", "init");
  git(w.checkout, "remote", "add", "origin", `https://github.com/${w.repo}.git`);
  git(w.checkout, "push", "--quiet", "origin", "main");
  git(w.checkout, "fetch", "--quiet", "origin");
  git(w.checkout, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/main");
  git(w.checkout, "branch", "--quiet", "--set-upstream-to=origin/main", "main");
  // The claude wrapper (see the header). exec keeps the process: the pane's process is the real claude.
  writeFileSync(join(w.bin, "claude"), `#!/bin/sh
if [ "$1" = auth ] && [ "$2" = status ]; then printf '%s\\n' '${SUBSCRIPTION_ANSWER}'; exit 0; fi
case " $* " in *" --restricted "*) cat > '${w.researchInput}'; printf '%s\\n' "$@" > '${w.researchArgs}'; printf '%s\\n' "self-test: the Market Analyst session is a stand-in" >&2; exit 1 ;; esac
if [ -f '${w.dieOnce}' ]; then rm -f '${w.dieOnce}'; printf '%s\\n' "${DIE_LINE}" >&2; exit 1; fi
exec '${claude}' "$@"
`);
  chmodSync(join(w.bin, "claude"), 0o755);
  // Claude Code in the throwaway home: the product-lead skill linked as studio link links it, onboarding done and
  // the stand-in key approved (as a Director who chose it once would have); the folder-trust question is NOT
  // answered, so the session asks it as it asks the Director.
  symlinkSync(join(ROOT, "claude", "skills", "product-lead"), join(w.home, ".claude", "skills", "product-lead"));
  writeFileSync(join(w.home, ".claude.json"), JSON.stringify({ hasCompletedOnboarding: true, customApiKeyResponses: { approved: [STAND_IN_KEY.slice(-20)], rejected: [] } }));
  writeFileSync(join(w.root, "machine.local.env"), "");
  w.git = git;
  w.tmux = (args) => execFileSync(tmux, ["-L", w.socket, ...args], { env: { PATH: "/usr/bin:/bin", HOME: w.home, LANG: "en_US.UTF-8" }, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] });
  return w;
}

/**
 * consoleEnv(w, env): the Console's environment, built from nothing: what launchd gives the Console service (its
 * plist sets PATH and STUDIO_CONFIG_FILE; launchd adds HOME, USER, LOGNAME, SHELL and TMPDIR; no LANG, no TERM),
 * the settings its settings file would hold, and the test socket. No caller variable and no agent marker.
 */
export function consoleEnv(w, env = process.env) {
  const pathDirs = [w.bin, dirname(process.execPath), "/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin", "/usr/sbin", "/sbin"];
  return {
    PATH: [...new Set(pathDirs)].join(":"),
    HOME: w.home,
    USER: env.USER ?? "selftest",
    LOGNAME: env.LOGNAME ?? env.USER ?? "selftest",
    SHELL: "/bin/zsh",
    TMPDIR: `${join(w.home, "tmp")}/`,
    STUDIO_CONFIG_FILE: join(w.root, "machine.local.env"),
    STUDIO_STATE_DIR: w.state,
    STUDIO_REPOS: w.repo,
    STUDIO_CHECKOUTS_DIR: w.checkouts,
    STUDIO_TEST: "1",
    STUDIO_TEST_PRODUCT_LEAD_SOCKET: w.socket,
  };
}

// The Console in a child process: createServer as the Console service uses it, on its state folder, without the
// background checks (no doctor, no repository check: nothing reaches GitHub). It runs the real bin/studio.
const CONSOLE_RUNNER = `
const { createServer } = await import(process.env.SELFTEST_SERVER_MODULE);
const s = createServer({ stateDir: process.env.STUDIO_STATE_DIR, studioCommand: () => "studio", harnessStatus: async () => null });
s.listen(0, "127.0.0.1", () => process.stdout.write(JSON.stringify({ port: s.address().port, key: s.launchKey }) + "\\n"));
process.on("SIGTERM", () => { s.closeAllConnections?.(); s.close(() => process.exit(0)); });
`;

export function startConsole(env) {
  const child = spawn(process.execPath, ["--input-type=module", "-e", CONSOLE_RUNNER], { cwd: ROOT, env: { ...env, SELFTEST_SERVER_MODULE: new URL("../dashboard/server.js", import.meta.url).href }, stdio: ["ignore", "pipe", "pipe"], detached: true });
  let err = "";
  child.stderr.setEncoding("utf8").on("data", (d) => (err = (err + d).slice(-4096)));
  const exited = new Promise((r) => child.once("exit", r));
  const ready = new Promise((res, rej) => {
    let buf = "";
    child.stdout.setEncoding("utf8").on("data", (d) => {
      buf += d;
      const i = buf.indexOf("\n");
      if (i < 0) return;
      try {
        res(JSON.parse(buf.slice(0, i)));
      } catch {
        rej(new Error("the Console printed something unexpected"));
      }
    });
    exited.then(() => rej(new Error(`the Console exited before it listened: ${oneLine(err)}`)));
    setTimeout(() => rej(new Error("the Console did not listen within 20 s")), 20_000).unref();
  });
  const signal = (sig) => {
    try {
      process.kill(-child.pid, sig);
    } catch {
      // gone
    }
  };
  const stop = async () => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    signal("SIGTERM");
    const t = setTimeout(() => signal("SIGKILL"), 3000);
    await exited;
    clearTimeout(t);
  };
  return { ready, stop };
}

// ---------- the browser ----------

/** pageDriver(S): page helpers over one tab's DevTools session: real mouse clicks and typing, waits on conditions. */
export function pageDriver(S) {
  const value = async (expression) => {
    const r = await S("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) throw new Error(`in the page: ${oneLine(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text)}`);
    return r.result?.value;
  };
  // call(fn, ...args): runs fn in the page with args passed as values (CDP call arguments), so no value is
  // spliced into page code.
  const call = async (fn, ...args) => {
    const g = await S("Runtime.evaluate", { expression: "globalThis" });
    const r = await S("Runtime.callFunctionOn", { objectId: g.result.objectId, functionDeclaration: fn.toString(), arguments: args.map((value) => ({ value })), returnByValue: true, awaitPromise: true });
    if (r.exceptionDetails) throw new Error(`in the page: ${oneLine(r.exceptionDetails.exception?.description ?? r.exceptionDetails.text)}`);
    return r.result?.value;
  };
  const until = async (expression, ms, what) => {
    const end = Date.now() + ms;
    for (;;) {
      try {
        if (await value(expression)) return;
      } catch {
        // between two documents
      }
      if (Date.now() > end) {
        let where = "";
        try {
          where = await value(`location.pathname + location.search + " (" + document.title + ")"`);
        } catch {
          where = "no page";
        }
        throw new Error(`timed out after ${Math.round(ms / 1000)} s waiting for ${what}; the page is ${where}`);
      }
      await wait(100);
    }
  };
  return {
    value,
    call,
    until,
    loaded: () => until("document.readyState === 'complete' && Boolean(document.body)", 20_000, "the page"),
    async go(url) {
      await S("Page.navigate", { url });
      const want = url.split(/[?#]/)[0];
      const end = Date.now() + 20_000;
      for (;;) {
        try {
          if (await call((u) => location.href.startsWith(u) && document.readyState === "complete", want)) return;
        } catch {
          // between two documents
        }
        if (Date.now() > end) throw new Error(`timed out after 20 s waiting for ${want}`);
        await wait(100);
      }
    },
    // click(selector): a real mouse click in the middle of the element, once it is on screen and on top.
    async click(selector) {
      const end = Date.now() + 10_000;
      let box = null;
      let hit = "";
      for (;;) {
        box = await call((sel) => {
          const e = document.querySelector(sel);
          if (!e) return null;
          e.scrollIntoView({ block: "center" });
          const r = e.getBoundingClientRect();
          return { x: r.left + r.width / 2, y: r.top + r.height / 2, w: innerWidth, h: innerHeight };
        }, selector);
        must(box, `nothing on the page matches ${selector}`);
        hit = await call((x, y, sel) => {
          const e = document.elementFromPoint(x, y);
          const t = document.querySelector(sel);
          return e === t || t.contains(e) ? "" : e ? e.outerHTML.slice(0, 120) : "nothing";
        }, box.x, box.y, selector);
        if (!hit) break;
        if (Date.now() > end) throw new Error(`${selector} is not clickable at ${Math.round(box.x)},${Math.round(box.y)} in a ${box.w}x${box.h} view: ${hit}`);
        await wait(200);
      }
      for (const type of ["mouseMoved", "mousePressed", "mouseReleased"]) await S("Input.dispatchMouseEvent", { type, x: box.x, y: box.y, button: "left", clickCount: 1 });
    },
    // submit(selector, ms, what): click a form's button and wait for the next document (a mark set on this one
    // is gone) that carries a done code.
    async submit(selector, ms, what) {
      await value("window.__selftestBefore = true");
      await this.click(selector);
      await until(`!window.__selftestBefore && document.readyState === 'complete' && ${doneCode} !== null`, ms, what);
    },
    async type(selector, text) {
      const focused = await call((sel) => {
        const e = document.querySelector(sel);
        if (!e) return false;
        e.focus();
        return document.activeElement === e;
      }, selector);
      must(focused, `cannot focus ${selector}`);
      await S("Input.insertText", { text });
    },
  };
}

// Selectors: the forms by their action and the product's name, the card by its id, the toast by data-toast.
export const actionButton = (action) => `form[action="${action}"]:has(input[name="name"][value="${NAME}"]) button[type="submit"]`;
const START = actionButton("/products/lead/start");
const STOP = actionButton("/products/lead/stop");
const RUN_RESEARCH = `#product-${NAME} a[href="/products/research/new?name=${NAME}"]`;
const START_RESEARCH_FORM = `form[action="/products/research/start"]:has(input[name="name"][value="${NAME}"])`;
const toastText = `document.querySelector("[data-toast] .ob-toast__message")?.textContent ?? ""`;
const toastKind = `(() => { const t = document.querySelector("[data-toast]"); return t ? (t.dataset.toast || "success") : ""; })()`;
// The product's card (its whole text), its Product Lead badge, and its Check again button.
const cardText = `document.getElementById("product-${NAME}")?.innerText ?? null`;
const leadBadge = `document.querySelector("#product-lead-${NAME} .ob-badge")?.textContent.trim() ?? null`;
const CHECK_AGAIN = `form[data-refresh-card="product-${NAME}"] button[type="submit"]`;
const doneCode = `new URLSearchParams(location.search).get("done")`;
/** cardSays(badge, state): the card's Product Lead badge says live (Starting, Running, Waiting for you), ended or none. */
export function cardSays(badge, state) {
  const t = String(badge ?? "").replace(/\s+/g, " ").trim();
  if (state === "live") return /^(?:Starting|Running|Waiting for you)$/.test(t);
  if (state === "ended") return t === "Ended";
  if (state === "none") return t === "Not running";
  return false;
}
// ---------- tmux and processes ----------

function panes(w) {
  try {
    return w.tmux(["list-panes", "-a", "-F", "#{session_name}|#{pane_dead}|#{pane_pid}|#{session_created}"]).trim().split("\n").filter(Boolean).map((l) => {
      const [session, dead, pid, created] = l.split("|");
      return { session, dead: dead === "1", pid: Number(pid), created };
    });
  } catch {
    return [];
  }
}
const argsOf = (pid) => {
  try {
    return execFileSync("/bin/ps", ["-ww", "-o", "args=", "-p", String(pid)], { encoding: "utf8" }).trim();
  } catch {
    return "";
  }
};
/** leftovers(root): processes other than this one whose command line names the throwaway folder. */
export function leftovers(root) {
  let out = "";
  try {
    out = execFileSync("/bin/ps", ["-axww", "-o", "pid=,args="], { encoding: "utf8", maxBuffer: 16 * 1024 * 1024 });
  } catch {
    return [];
  }
  return out.split("\n").map((l) => l.trim()).filter((l) => l.includes(root)).map((l) => Number(l.split(" ")[0])).filter((p) => p && p !== process.pid);
}

// ---------- the run ----------

export async function run({ out = (s) => process.stdout.write(`${s}\n`), env = process.env } = {}) {
  const steps = createSteps(out);
  const find = (b) => findBin(b, { PATH: env.PATH ?? "", HOME: env.HOME });
  const claude = find("claude");
  const tmuxBin = find("tmux");
  let w = null;
  let api = null;
  let consoleProc = null;
  let browser = null;
  const uid = process.getuid?.() ?? 0;
  const claudeTmp = claudeTmpRoot(process.platform, uid);
  const cleanup = async () => {
    await browser?.close().catch(() => {});
    await consoleProc?.stop().catch(() => {});
    if (w) {
      try {
        w.tmux(["kill-server"]);
      } catch {
        // no server
      }
      rmSync(join("/tmp", `tmux-${uid}`, w.socket), { force: true });
    }
    await api?.close().catch(() => {});
    if (w) {
      // Claude Code's temporary folder for the session's working folder (its exact name, this run's only).
      rmSync(join(claudeTmp, tmpSlug(w.worktree)), { recursive: true, force: true });
      for (let i = 0; i < 20 && leftovers(w.root).length; i++) await wait(250);
      for (const pid of leftovers(w.root)) {
        try {
          process.kill(pid, "SIGKILL");
        } catch {
          // gone
        }
      }
      rmSync(w.root, { recursive: true, force: true });
    }
  };
  const onSignal = () => {
    cleanup().finally(() => process.exit(130));
  };
  process.once("SIGINT", onSignal);
  process.once("SIGTERM", onSignal);
  try {
    await steps.step("tools: claude, tmux, git, Chrome and Claude Code's sandbox", () => {
      const missing = [!claude && "claude", !tmuxBin && "tmux", !find("git") && "git", !CHROME && "Chrome (or CHROME_PATH)"].filter(Boolean);
      must(!missing.length, `missing: ${missing.join(", ")}`);
      const sb = sandboxCheck();
      must(!sb, `Claude Code's sandbox cannot start: ${sb?.why}`);
      return execFileSync(tmuxBin, ["-V"], { encoding: "utf8" }).trim();
    });
    await steps.step("throwaway world: temp state and home, a product monorepo with an on-disk origin, its own tmux socket", async () => {
      api = await startStandIn();
      w = makeWorld({ claude: realpathSync(claude), tmux: tmuxBin });
      writeFileSync(join(w.home, ".claude", "settings.json"), `${JSON.stringify({ env: standInEnv(api.url) }, null, 2)}\n`);
      // The version, read with the throwaway home (claude may write its config there).
      const version = execFileSync(w.claude, ["--version"], { encoding: "utf8", env: { PATH: "/usr/bin:/bin", HOME: w.home }, timeout: 20_000 }).trim();
      // Before any session starts: the world switches Remote Control off by itself and is the only place a session can
      // touch (HOME and CLAUDE_CONFIG_DIR inside it), or a start could connect a real Remote Control session.
      const cenv = consoleEnv(w, env);
      const inWorld = (p) => typeof p === "string" && (p === w.root || p.startsWith(`${w.root}/`));
      must(inWorld(cenv.HOME), `HOME (${cenv.HOME}) is not inside the throwaway world`);
      must(cenv.CLAUDE_CONFIG_DIR === undefined || inWorld(cenv.CLAUDE_CONFIG_DIR), "CLAUDE_CONFIG_DIR points outside the throwaway world");
      const userSettings = JSON.parse(readFileSync(join(cenv.CLAUDE_CONFIG_DIR ?? join(cenv.HOME, ".claude"), "settings.json"), "utf8"));
      must(String(userSettings.env?.CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC ?? "") !== "", "the throwaway settings lack the Remote Control off-switch, so this start could connect for real");
      return `${version}; socket ${w.socket}, stand-in API on 127.0.0.1:${api.port}`;
    });
    let base = "";
    let page = null;
    let tab = null;
    await steps.step("Console: a test Console with the service's launchd environment, on a free port, signed in from headless Chrome", async () => {
      consoleProc = startConsole(consoleEnv(w, env));
      const { port, key } = await consoleProc.ready;
      must(!REAL_CONSOLE_PORTS.includes(port), `the test Console got port ${port}, the real Console's`);
      base = `http://127.0.0.1:${port}`;
      browser = await launchBrowser(join(w.root, "chrome"), ["--window-size=1280,900"]);
      tab = await browser.page();
      page = pageDriver(tab);
      await page.go(`${base}/?k=${key}`);
      await page.until(`Boolean(document.querySelector('nav[aria-label="Console"]'))`, 10_000, "the signed-in menu");
      return `port ${port}`;
    });
    let landed = "";
    await steps.step("New product: the form takes a brief and creates the product's working copy", async () => {
      await page.go(`${base}/products/new`);
      await page.type('form[action="/products/new"] input[name="name"]', NAME);
      await page.type('form[action="/products/new"] textarea[name="what"]', "A self-test product: a shared shopping list for one household.");
      await page.click('form[action="/products/new"] button[type="submit"]');
      await page.until(`location.pathname !== "/products/new" || Boolean(document.querySelector('.ob-callout--danger'))`, 120_000, "the product to be created");
      await page.loaded();
      landed = await page.value("location.pathname");
      must(landed !== "/products/new", `the form came back with a problem: ${oneLine(await page.value(`document.querySelector('.ob-callout--danger')?.innerText ?? ""`))}`);
      const brief = join(w.worktree, "docs", "products", NAME, "brief.md");
      must(existsSync(brief), "no brief in the product's kickoff working copy");
      must(readFileSync(brief, "utf8").includes("shared shopping list"), "the brief does not hold what was typed");
      return `landed on ${landed}; the brief is in the kickoff working copy`;
    });
    await steps.step("land on the product: New product ends on the product's card, with Start the Product Lead as its action", async () => {
      const at = await page.value("location.pathname + location.hash");
      must(at === `/products#product-${NAME}`, `New product ended on ${at}, not on the product's card`);
      must((await page.value(cardText)) !== null, `no card #product-${NAME}`);
      must(cardSays(await page.value(leadBadge), "none"), `the card's Product Lead badge says ${await page.value(leadBadge)}`);
      const label = await page.call((sel) => document.querySelector(sel)?.textContent.trim() ?? null, START);
      must(label === "Start the Product Lead", `the card's start button says ${label}`);
      return `${at}: badge Not running, button Start the Product Lead`;
    }, { needs: false });
    const pressStart = async () => {
      if (!(await page.call((sel) => Boolean(document.querySelector(sel)), START))) await page.go(`${base}/products`);
      await page.submit(START, 90_000, "the answer of Start the Product Lead");
      await page.loaded();
      return { done: await page.value(doneCode), text: await page.value(toastText), kind: await page.value(toastKind) };
    };
    await steps.step("Start the Product Lead, first try: a session that ends at once is an error toast with its line, the card says ended", async () => {
      writeFileSync(w.dieOnce, "");
      const r = await pressStart();
      must(r.done === "product-lead-died", `the Console answered ${r.done}: ${oneLine(r.text)}`);
      must(r.kind === "error", `the toast is styled ${r.kind || "as nothing"}, not as an error`);
      must(r.text.includes(DIE_LINE), `the toast does not carry what the session printed: ${oneLine(r.text)}`);
      const p = panes(w).find((x) => x.session === sessionName(NAME));
      must(p?.dead, "tmux does not keep the dead session (remain-on-exit)");
      must(cardSays(await page.value(leadBadge), "ended"), `the card's badge says ${await page.value(leadBadge)}: ${oneLine(await page.value(cardText)).slice(0, 160)}`);
      const card = await page.value(cardText);
      must(card.includes(`It printed: ${DIE_LINE}`), `the card does not show what the session printed: ${oneLine(card).slice(0, 200)}`);
      const label = await page.call((sel) => document.querySelector(sel)?.textContent.trim() ?? null, START);
      must(label === "Start the Product Lead again", `the card's start button says ${label}`);
      return oneLine(r.text);
    });
    let pane = null;
    await steps.step("Start the Product Lead again: the dead session is replaced and the Console reports a success", async () => {
      const before = panes(w).find((x) => x.session === sessionName(NAME));
      const r = await pressStart();
      // Remote Control is on by default, and this world switches it off: the start goes ahead without it and the toast says why.
      must(r.done === "product-lead-started-no-remote", `the Console answered ${r.done}: ${oneLine(r.text)}`);
      must(/switches it off in Claude Code/.test(r.text), `the toast does not say why Remote Control is off: ${oneLine(r.text)}`);
      must(r.kind === "success", `the start toast is styled ${r.kind}`);
      pane = panes(w).find((x) => x.session === sessionName(NAME));
      must(pane && !pane.dead, "no live session after the start");
      must(!before || pane.pid !== before.pid, "the session is still the dead one");
      return oneLine(r.text);
    });
    await steps.step("session: its pane runs the real claude with exactly claudeArgs", async () => {
      const args = argsOf(pane.pid);
      const want = claudeArgs(NAME, w.settingsFile).join(" ");
      must(args.endsWith(` ${want}`), `the pane runs ${oneLine(args).slice(0, 160)}, not claude with claudeArgs`);
      must(!args.includes(join(w.bin, "claude")), "the pane runs the self-test's wrapper, not the real binary");
      return `pid ${pane.pid}: ${oneLine(args.slice(0, args.length - want.length)).slice(0, 80)} + claudeArgs`;
    });
    const screen = () => {
      try {
        return w.tmux(["capture-pane", "-p", "-J", "-t", `=${sessionName(NAME)}:`]);
      } catch {
        return "";
      }
    };
    await steps.step("session: still alive after 5 s", async () => {
      await wait(5000);
      const p = panes(w).find((x) => x.session === sessionName(NAME));
      must(p && !p.dead, `the session ended: ${p ? paneLastLine(screen(), w.home) : "it is gone"}`);
      return "pane alive";
    });
    await steps.step("session: the folder-trust question shows; answered, the opening prompt reaches the model and its answer shows", async () => {
      const end = Date.now() + 20_000;
      let trust = false;
      while (Date.now() < end && !(trust = /trust/i.test(screen()))) await wait(250);
      // As the Director does after attaching: choose "Yes, I trust this folder" (Claude Code 2.1.352 puts the
      // cursor on "No, exit", which ends the session).
      let choice = "";
      if (trust) {
        const cursorOnNo = /❯\s*No, exit/.test(screen());
        if (cursorOnNo) w.tmux(["send-keys", "-t", `=${sessionName(NAME)}:`, "Down"]);
        await wait(300);
        w.tmux(["send-keys", "-t", `=${sessionName(NAME)}:`, "Enter"]);
        choice = cursorOnNo ? " (its cursor starts on No, exit)" : "";
      }
      const reached = Date.now() + 45_000;
      const prompted = () => api.requests.some((r) => r.text.includes("product-lead"));
      while (Date.now() < reached && !prompted()) await wait(250);
      must(prompted(), `no request with the /product-lead prompt reached the stand-in (${api.requests.length} requests); the screen ends: ${paneLastLine(screen(), w.home)}`);
      must(api.requests.every((r) => r.apiKey && !r.oauth), "a request came without the stand-in key");
      const replied = Date.now() + 20_000;
      while (Date.now() < replied && !screen().includes(STAND_IN_REPLY)) await wait(250);
      must(screen().includes(STAND_IN_REPLY), "the stand-in's answer did not show in the session");
      return `${trust ? `trust question shown${choice}, Yes chosen; ` : "no trust question; "}${api.requests.length} stand-in API call${api.requests.length === 1 ? "" : "s"}, the /product-lead prompt among them`;
    });
    await steps.step("Products page: the card says the Product Lead is running, also after Check again in place", async () => {
      await page.go(`${base}/products`);
      must((await page.value(cardText)) !== null, `no card #product-${NAME}`);
      must(cardSays(await page.value(leadBadge), "live"), `the card's badge says ${await page.value(leadBadge)}`);
      // Check again swaps the card in place: the same document (a mark set on it stays), a new card element.
      await page.call((id) => {
        window.__selftestSame = true;
        document.getElementById(id).__selftestOld = true;
      }, `product-${NAME}`);
      await page.click(CHECK_AGAIN);
      await page.until(`(() => { const c = document.getElementById("product-${NAME}"); return Boolean(c) && !c.__selftestOld; })()`, 20_000, "the card to be read again");
      must(await page.value("window.__selftestSame === true"), "Check again loaded a new page instead of refreshing the card");
      const badge = await page.value(leadBadge);
      must(cardSays(badge, "live"), `after Check again the card's badge says ${badge}`);
      return `badge ${badge}, refreshed in place`;
    });
    await steps.step("Stop: the session is gone from tmux, its claude has exited, the card says not running", async () => {
      must(await page.call((sel) => Boolean(document.querySelector(sel)), STOP), `no Stop for ${NAME} on the card`);
      await page.submit(STOP, 30_000, "the answer of Stop");
      await page.loaded();
      const done = await page.value(doneCode);
      must(done === "product-lead-stopped", `the Console answered ${done}: ${oneLine(await page.value(toastText))}`);
      must(!panes(w).some((p) => p.session === sessionName(NAME)), "tmux still has the session");
      for (let i = 0; i < 20 && argsOf(pane.pid).includes(w.settingsFile); i++) await wait(250);
      must(!argsOf(pane.pid).includes(w.settingsFile), "the Product Lead's claude is still running");
      must(cardSays(await page.value(leadBadge), "none"), `the card's badge says ${await page.value(leadBadge)}`);
      return "stopped and gone";
    });
    await steps.step("Remote Control is on by default but the throwaway world's settings switch it off: the start goes ahead without it and says why", async () => {
      const cenv = consoleEnv(w, env);
      const cli = (args) => execFileSync(join(ROOT, "bin", "studio"), ["product", ...args], { env: cenv, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], timeout: 60_000 });
      const started = JSON.parse(cli(["start", NAME, "--detach", "--json"]));
      try {
        must(started.ok === true && started.remote === false && started.remoteControl === "off", `the start answered ${JSON.stringify(started)}`);
        must(/which switches it off in Claude Code$/.test(started.remoteNote ?? ""), `no fallback note: ${started.remoteNote}`);
        must(JSON.parse(readFileSync(join(w.state, "product-lead", NAME, "target.json"), "utf8")).remote === false, "the record does not say Remote Control was off");
      } finally {
        cli(["stop", NAME]);
      }
      return oneLine(started.remoteNote);
    });
    await steps.step("Run research: the card opens the Start research page, which fits a 390 px phone screen", async () => {
      // The Director commits the brief (research reads the committed brief only).
      // The Brief is agreed: the product moves on to stage 2 Validation, where the card first offers Run research.
      const statusFile = join(w.worktree, "docs", "products", NAME, "STATUS.md");
      writeFileSync(statusFile, readFileSync(statusFile, "utf8").replace(/^\| Brief \| in progress \|/m, "| Brief | done |").replace(/^\| Validation \| not started \|/m, "| Validation | in progress |"));
      w.git(w.worktree, "add", `docs/products/${NAME}/brief.md`, `docs/products/${NAME}/STATUS.md`);
      w.git(w.worktree, "commit", "--quiet", "-m", "brief");
      // The research session's own login folder (studio product research login makes it; the wrapper answers the
      // sign-in check), so the start gets as far as launching the Market Analyst.
      mkdirSync(join(w.state, "research", "claude"), { recursive: true, mode: 0o700 });
      await page.go(`${base}/products`);
      await page.click(RUN_RESEARCH);
      await page.until(`location.pathname === "/products/research/new" && document.readyState === "complete"`, 20_000, "the Start research page");
      const primaries = await page.value(`document.querySelectorAll("main .ob-button--primary").length`);
      must(primaries === 1, `the page has ${primaries} primary buttons`);
      await tab("Emulation.setDeviceMetricsOverride", { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
      try {
        await wait(300);
        const wide = await page.value(`[document.documentElement.scrollWidth, document.documentElement.clientWidth]`);
        must(wide[0] <= wide[1], `at 390 px the page scrolls sideways (${wide[0]} > ${wide[1]})`);
        const button = await page.value(`(() => { const r = document.querySelector('form[action="/products/research/start"] button[type="submit"]').getBoundingClientRect(); return r.right <= innerWidth && r.width > 0; })()`);
        must(button, "Start research is not fully on screen at 390 px");
      } finally {
        await tab("Emulation.clearDeviceMetricsOverride", {});
      }
      return "one primary button; no sideways scrolling at 390 px";
    });
    await steps.step("Start research with guidance: the draft is kept while typing, the guidance is stored and reaches the Market Analyst's message", async () => {
      await page.type(`${START_RESEARCH_FORM} textarea[name="guidance"]`, GUIDANCE);
      const key = `studio.draft.v1:/products/research/new:${NAME}`;
      await page.until(`Boolean(localStorage.getItem(${JSON.stringify(key)}))`, 5000, "the draft to be saved in the browser");
      await page.submit(`${START_RESEARCH_FORM} button[type="submit"]`, 60_000, "the answer of Start research");
      await page.loaded();
      const done = await page.value(doneCode);
      must(done === "research-started", `the Console answered ${done}: ${oneLine(await page.value(toastText))}`);
      must(!(await page.value(`localStorage.getItem(${JSON.stringify(key)})`)), "the draft is still in the browser after the start");
      const stored = readFileSync(join(w.state, "research", "products", NAME, "guidance.jsonl"), "utf8").trim().split("\n").map((l) => JSON.parse(l));
      must(stored.length === 1 && stored[0].text === GUIDANCE && stored[0].source === "console", "the guidance history does not hold exactly this note from the Console");
      const end = Date.now() + 60_000;
      while (Date.now() < end && !existsSync(w.researchArgs)) await wait(250);
      must(existsSync(w.researchInput) && existsSync(w.researchArgs), "the Market Analyst's session was not launched");
      const input = readFileSync(w.researchInput, "utf8");
      must(input.includes(`The Director's guidance for this run follows`) && input.includes(`\n> ${GUIDANCE}\n`), "the session's message does not carry the guidance, quoted");
      const args = readFileSync(w.researchArgs, "utf8");
      must(args.includes("--restricted\n") && args.includes("--tools\nWebSearch,WebFetch\n"), "the session was not launched with the pinned research arguments");
      must(!args.includes(GUIDANCE), "the guidance is in the session's arguments");
      // The run ends (the stand-in session exits at once); wait for its worker, so nothing is left running.
      const status = join(w.state, "research", "products", NAME, "status.json");
      const ended = Date.now() + 60_000;
      let state = "";
      while (Date.now() < ended && (state = JSON.parse(readFileSync(status, "utf8")).state) === "running") await wait(250);
      must(state && state !== "running", "the research run did not end");
      return `guidance stored (console) and quoted in the session's message; the stand-in session ended, run ${state}`;
    });
    await steps.step("Market Analyst launch: the real claude accepts researchArgs", async () => {
      must(claude, "claude is not installed");
      const r = await researchLaunch({ claude: realpathSync(claude) });
      must(r.ok, r.detail);
      return r.detail;
    }, { needs: false });
    await steps.step("confined reviewer launch: the real claude accepts its arguments under its sandbox profile", async () => {
      must(claude, "claude is not installed");
      const r = await reviewerLaunch({ claude: realpathSync(claude) });
      if (r.skipped) return { skip: r.skipped };
      must(r.ok, r.detail);
      return r.detail;
    }, { needs: false });
  } finally {
    const root = w?.root;
    const socket = w?.socket;
    const wt = w?.worktree;
    await cleanup();
    process.removeListener("SIGINT", onSignal);
    process.removeListener("SIGTERM", onSignal);
    await steps.step("cleanup: no tmux server, process or temporary folder left", async () => {
      if (!root) return "nothing was made";
      const left = [];
      if (existsSync(root)) left.push(`the folder ${root}`);
      if (existsSync(join("/tmp", `tmux-${uid}`, socket))) left.push(`the tmux socket ${socket}`);
      try {
        execFileSync(tmuxBin, ["-L", socket, "list-sessions"], { stdio: "ignore", env: { PATH: "/usr/bin:/bin" } });
        left.push(`a tmux server on ${socket}`);
      } catch {
        // no server: as it should be
      }
      const procs = leftovers(root);
      if (procs.length) left.push(`processes ${procs.join(", ")}`);
      if (existsSync(join(claudeTmp, tmpSlug(wt)))) left.push("Claude Code's temporary folder of the session");
      must(!left.length, `left behind: ${left.join("; ")}`);
      return "removed everything it made";
    }, { needs: false });
  }
  const count = (s) => steps.results.filter((r) => r.status === s).length;
  out(count("FAIL") ? `\nselftest product-flow: FAIL (${count("FAIL")} failed, ${count("PASS")} passed, ${count("SKIP")} skipped)` : `\nselftest product-flow: PASS (${count("PASS")} passed, ${count("SKIP")} skipped)`);
  return count("FAIL") ? 1 : 0;
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const args = process.argv.slice(2);
  if (args.length !== 1 || args[0] !== "product-flow") {
    process.stderr.write("usage: studio selftest product-flow\n");
    process.exit(2);
  }
  run().then(
    (code) => process.exit(code),
    (e) => {
      process.stderr.write(`selftest product-flow: ${oneLine(e?.message ?? e)}\n`);
      process.exit(1);
    },
  );
}
