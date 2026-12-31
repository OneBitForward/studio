// Headless Chrome over the DevTools protocol, Node built-ins only: find Chrome, start it with a throwaway profile
// and home on a random DevTools port (--use-mock-keychain --password-store=basic, so it never touches the login
// keychain), speak the protocol over its WebSocket, and read the page's console problems with enough detail to act
// on. Used by the browser tests (test/browser-fixtures.js) and by studio selftest product-flow. It never opens a
// visible window.
import { spawn } from "node:child_process";
import { existsSync, mkdirSync } from "node:fs";
import { join } from "node:path";

export const CHROME = [process.env.CHROME_PATH, "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome", "/usr/bin/google-chrome", "/usr/bin/google-chrome-stable", "/usr/bin/chromium"].find((p) => p && existsSync(p));
export const wait = (ms) => new Promise((r) => setTimeout(r, ms));

// launchBrowser DIR [extraArgs]: Chrome with its profile and home under DIR (the caller's temporary folder),
// started on about:blank. Returns { send, page, events, on, close }. send(method, params, sessionId) resolves to
// the result ({} when the command failed, as before); events collects every protocol event; on(method, fn)
// also calls fn(params, sessionId) for each event of that kind as it arrives; page() opens a
// tab and returns S(method, params) bound to it; close() stops Chrome and waits until it has exited, so the
// caller can remove DIR.
export async function launchBrowser(dir, extraArgs = []) {
  const home = join(dir, "home");
  mkdirSync(home, { recursive: true });
  const env = { PATH: process.env.PATH, HOME: home, CFFIXED_USER_HOME: home };
  const args = ["--headless=new", "--use-mock-keychain", "--password-store=basic", "--remote-debugging-port=0", `--user-data-dir=${join(dir, "profile")}`, "--no-first-run", "--no-default-browser-check", "--disable-gpu", "--no-sandbox", ...extraArgs, "about:blank"];
  const chrome = spawn(CHROME, args, { stdio: ["ignore", "ignore", "pipe"], env });
  const exited = new Promise((r) => chrome.once("exit", r));
  const close = async () => {
    if (chrome.exitCode === null && chrome.signalCode === null) chrome.kill();
    await exited;
  };
  try {
    const wsUrl = await new Promise((resolve, reject) => {
      let buf = "";
      chrome.stderr.on("data", (d) => {
        buf += d;
        const m = /DevTools listening on (ws:\S+)/.exec(buf);
        if (m) resolve(m[1]);
      });
      exited.then(() => reject(new Error("Chrome exited before it was ready")));
    });
    const ws = new WebSocket(wsUrl);
    await new Promise((resolve, reject) => {
      ws.addEventListener("open", resolve, { once: true });
      ws.addEventListener("error", () => reject(new Error("could not connect to Chrome")), { once: true });
    });
    let id = 0;
    const pending = new Map();
    const events = [];
    const listeners = [];
    ws.addEventListener("message", (ev) => {
      const m = JSON.parse(ev.data);
      if (m.id && pending.has(m.id)) {
        pending.get(m.id)(m);
        pending.delete(m.id);
      } else if (m.method) {
        events.push(m);
        for (const [method, fn] of listeners) if (method === m.method) fn(m.params, m.sessionId);
      }
    });
    const send = (method, params = {}, sessionId) => new Promise((r) => { const i = ++id; pending.set(i, (m) => r(m.result ?? {})); ws.send(JSON.stringify({ id: i, method, params, sessionId })); });
    const page = async () => {
      const { targetId } = await send("Target.createTarget", { url: "about:blank" });
      const { sessionId } = await send("Target.attachToTarget", { targetId, flatten: true });
      return (method, params) => send(method, params, sessionId);
    };
    return {
      send,
      page,
      events,
      on: (method, fn) => listeners.push([method, fn]),
      close: async () => {
        ws.close();
        await close();
      },
    };
  } catch (err) {
    await close();
    throw err;
  }
}

// consoleProblems EVENTS: every console error or warning, uncaught exception and console.error call, as one
// line each with its message, page and line (favicon misses aside).
export function consoleProblems(events) {
  const out = [];
  for (const e of events) {
    if (e.method === "Log.entryAdded") {
      const { level, text, url = "" } = e.params.entry;
      if (["error", "warning"].includes(level) && !/favicon/.test(url)) out.push(`${text} ${url}`.trim());
    } else if (e.method === "Runtime.exceptionThrown") {
      const d = e.params.exceptionDetails;
      const what = d.exception?.description ?? d.exception?.value ?? "";
      out.push(`${d.text} ${what} at ${d.url ?? ""}:${d.lineNumber ?? 0}`.replace(/\s+/g, " ").trim());
    } else if (e.method === "Runtime.consoleAPICalled" && e.params.type === "error") {
      out.push(`console.error ${e.params.args.map((a) => a.value ?? a.description ?? "").join(" ")}`.trim());
    }
  }
  return out;
}
