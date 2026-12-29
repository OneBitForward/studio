// Studio Console (started with `studio console` or `studio dashboard`): local, loopback-only admin UI.
// Node built-ins only. Pages use the vendored OneBit Forward design system (dashboard/vendor/design-system).
// Data comes from `studio doctor --json` and `studio config list --json`;
// changes go through `studio config set KEY VALUE`. No shell is ever used. The Director's own actions
// (answering and withdrawing questions, confirming a repository check) call the same lib functions as
// the CLI, with the Console's provenance; only a signed-in, same-origin POST with the CSRF token reaches
// them (docs/threat-model.md: other websites are in scope, same-user processes are not).
//
// Access: the server prints a launch link with a random key on start. Opening it
// sets a session cookie; every other request needs that cookie (static assets excepted).
// `studio console open` signs a browser in without that link: see console-session.js (a session file
// in the private state directory, a challenge that proves this server holds the key, and a one-time
// ticket the browser exchanges for the cookie).
//
// Signing in (key or ticket): GET /?k=… or /?t=… sets the cookie and answers 303 to /console/signed-in,
// a page without the credential in its address that moves on (meta refresh) to the page asked for. The
// hop is needed because a ticket arrives from a file: page (the launch file), a cross-site navigation:
// browsers do not send a SameSite=Strict cookie along a redirect chain that a cross-site navigation
// started, but they do on the next navigation, which this origin's own page starts.
// Which requests may sign in (Sec-Fetch-Site; no header at all is an older browser, accepted):
// - key: "none" (typed, pasted or opened from the terminal) or "same-origin";
// - ticket: those, or "cross-site" only for a top-level page load (Sec-Fetch-Mode navigate and
//   Sec-Fetch-Dest document), which is what a navigation from a file: page carries;
// - "same-site" (another port on this machine) never; anything else is refused with 403.
import { createServer as createHttpServer } from "node:http";
import { spawn } from "node:child_process";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { readFile } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { homedir } from "node:os";
import { architecturePage } from "./architecture-page.js";
import { validateModel } from "../lib/architecture.js";
import { lifecyclePage, readProducts } from "./lifecycle-page.js";
import { validateModel as validateLifecycle } from "../lib/lifecycle.js";
import { fileURLToPath } from "node:url";
import { dirname, join, resolve } from "node:path";
import { createRepoHealth, loadRepoCatalogue } from "./repos-route.js";
import { HISTORY_MAX, confirmAnswerPage, needsConfirmStep, questionNoticePage, settingsPage, questionsPage, errorPage, statusPage, unauthorizedPage, signedInPage, shellQuote, cliCommand, navMenu, designSystemPage } from "./pages.js";
import { overviewPage, machinePage, repoPage, machineParts, repoParts, MACHINE_RECHECK, REPOS_RECHECK, THROTTLED_TITLE } from "./health-pages.js";
import { parseFilter } from "./health-ui.js";
import { createStatusBoard, repoHref } from "./health-status.js";
import { readCache, parseRepoList } from "../lib/repos.js";
import { createHarnessStatus } from "./harness-status.js";
import { codexModels, readValue } from "./settings-controls.js";
import { codeBlock } from "./ui.js";
import { createStudioCommand } from "./studio-command.js";
import { DirectorError, LIMITS, WITHDRAWN, cleanReason, findQuestion, record, withdraw } from "../lib/director.js";
import { queueWithdrawNotice } from "../lib/notify.js";
import { ConfirmError } from "../lib/confirmations.js";
import { confirmRepoCheck, parseDays } from "../lib/confirm-cli.js";
import { autoOpen, createTicketCheck, identifyProof, isNonce, pruneLaunchFiles, removeBootstrap, removeLaunchFile, shouldAutoOpen, stateDirOf, TICKET_MS, writeBootstrap } from "./console-session.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, "..");
const MAX_BODY = 8 * 1024;
const MAX_OUTPUT = 4 * 1024 * 1024;
const DOCTOR_TIMEOUT_MS = 30_000;
const CONFIG_TIMEOUT_MS = 10_000;
const QUESTIONS_TIMEOUT_MS = 10_000;
const PRODUCTS_TIMEOUT_MS = 15_000;
const DOCTOR_CACHE_MS = 60_000;
const COOKIE = "studio_session";
const MAX_SESSION_COOKIES = 8;
// Where a sign-in may land (the `to` of /console/signed-in): fixed pages only.
const SIGNED_IN = { health: "/health", settings: "/settings", questions: "/questions" };
const HEALTH_CATALOGUE = join(REPO, "config", "health-checks.json");
const MAX_SESSIONS = 50;

const HEADERS = {
  "Content-Security-Policy": "default-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
  "X-Content-Type-Options": "nosniff",
  // same-origin, not no-referrer: with no-referrer browsers send "Origin: null" on same-origin form
  // POSTs, which the Origin check (correctly) refuses. Cross-origin requests still get no referrer.
  "Referrer-Policy": "same-origin",
  "Cache-Control": "no-store",
};

// The design system gallery document is the only response that may be framed, and only by this
// origin (the Design system page shows it in an iframe). Everything else keeps frame-ancestors 'none'.
const GALLERY_CSP = "default-src 'self'; frame-ancestors 'self'; base-uri 'none'; form-action 'self'";

const CSS = "text/css; charset=utf-8";
const JS = "text/javascript; charset=utf-8";
const SVG = "image/svg+xml";
const WOFF2 = "font/woff2";
const TEXT = "text/plain; charset=utf-8";
// The bundled typefaces (vendor/design-system/fonts): public SIL Open Font License files, so they are
// served without a session like the other static files (the sign-in page gets the typeface too, and a
// font fetch, which is a CORS request, never depends on cookies). The Console's pages load only
// fonts-inter.css; fonts.css (every family) is for the gallery.
const FONT_FILES = [
  "inter-latin", "inter-latin-ext", "inter-italic-latin", "inter-italic-latin-ext",
  "plus-jakarta-sans-latin", "plus-jakarta-sans-latin-ext",
  "fraunces-latin", "fraunces-latin-ext", "fraunces-italic-latin", "fraunces-italic-latin-ext",
];
export const FONT_LICENCES = ["OFL-Inter.txt", "OFL-PlusJakartaSans.txt", "OFL-Fraunces.txt"];
// Static files: an exact allowlist of URL -> file under dashboard/. Nothing is looked up from the
// request path, so there is no traversal, no directory listing and no way to reach other files.
// The design system files are the vendored copy (see vendor/design-system/VENDOR.json).
const STATIC = {
  "/console.css": ["console.css", CSS],
  "/app.js": ["app.js", JS],
  "/console-client.js": ["console-client.js", JS],
  "/architecture.css": ["architecture.css", CSS],
  "/architecture-client.js": ["architecture-client.js", JS],
  "/lifecycle.css": ["lifecycle.css", CSS],
  "/lifecycle-client.js": ["lifecycle-client.js", JS],
  "/favicon.svg": ["favicon.svg", SVG],
  "/vendor/design-system/design-system.css": ["vendor/design-system/design-system.css", CSS],
  "/vendor/design-system/theme-init.js": ["vendor/design-system/theme-init.js", JS],
  "/vendor/design-system/theme-switch.js": ["vendor/design-system/theme-switch.js", JS],
  "/vendor/design-system/copy.js": ["vendor/design-system/copy.js", JS],
  "/vendor/design-system/icons.svg": ["vendor/design-system/icons.svg", SVG],
  // The stylesheet loads its masks relative to itself (masks/<name>.svg); the vendoring script checks it
  // loads nothing else.
  "/vendor/design-system/masks/chevron.svg": ["vendor/design-system/masks/chevron.svg", SVG],
  "/vendor/design-system/masks/check.svg": ["vendor/design-system/masks/check.svg", SVG],
  "/vendor/design-system/masks/separator.svg": ["vendor/design-system/masks/separator.svg", SVG],
  // The fonts stylesheets load their fonts relative to themselves (fonts/<name>.woff2); the vendoring
  // script checks they load nothing else.
  "/vendor/design-system/fonts-inter.css": ["vendor/design-system/fonts-inter.css", CSS],
  "/vendor/design-system/fonts.css": ["vendor/design-system/fonts.css", CSS],
  ...Object.fromEntries(FONT_FILES.map((f) => [`/vendor/design-system/fonts/${f}.woff2`, [`vendor/design-system/fonts/${f}.woff2`, WOFF2]])),
  ...Object.fromEntries(FONT_LICENCES.map((l) => [`/vendor/design-system/fonts/${l}`, [`vendor/design-system/fonts/${l}`, TEXT]])),
  "/design-system/gallery.js": ["vendor/design-system/gallery/gallery.js", JS],
  "/design-system/gallery.css": ["vendor/design-system/gallery/gallery.css", CSS],
  "/design-system/foundations.css": ["vendor/design-system/gallery/foundations.css", CSS],
};
// The vendored copy's record (platform commit and version), shown on the Design system page.
let vendored = {};
try {
  vendored = JSON.parse(readFileSync(join(HERE, "vendor", "design-system", "VENDOR.json"), "utf8"));
} catch {
  // the page then says "unknown"
}
const GALLERY = join(HERE, "vendor", "design-system", "gallery", "index.html");

// Toasts after a redirect: a fixed code in the URL picks a fixed message; request text is never shown.
const TOASTS = {
  checked: "Checked again just now.",
  answered: "Answer recorded.",
  withdrawn: "Question withdrawn.",
  "withdrawn-unsent": "Question withdrawn, but its Telegram notice could not be queued. Run studio questions withdraw for it again in a terminal to finish.",
  confirmed: "Confirmed. The check shows as confirmed by you after the next re-check.",
};
const QREF = /^Q-[1-9][0-9]{0,8}$/;

// Old addresses: answered with 308, so a POST stays a POST (and still needs its CSRF token there).
const MOVED = { "/": "/health", "/repos": "/health", "/recheck": MACHINE_RECHECK, "/repos/recheck": REPOS_RECHECK, "/design-system/": "/design-system" };
const REPO_PAGE = "/health/repos/";

// tildeCommand: the studio command as the user would type it (home folder as ~ when safe).
function tildeCommand(path) {
  const home = homedir();
  const short = home && path.startsWith(`${home}/`) ? `~${path.slice(home.length)}` : path;
  return /^[A-Za-z0-9_./~+-]+$/.test(short) ? short : shellQuote(path);
}

// Constant-time string compare (false for different lengths).
function safeEqual(a, b) {
  const x = Buffer.from(String(a ?? ""));
  const y = Buffer.from(String(b ?? ""));
  return x.length === y.length && timingSafeEqual(x, y);
}

export function createServer({
  studioBin = process.env.STUDIO_BIN || join(REPO, "bin", "studio"),
  cwd = REPO,
  architectureFile = join(REPO, "architecture", "model.json"),
  lifecycleFile = join(REPO, "lifecycle", "model.json"),
  repoCacheMs,
  repoRecheckMs,
  codexHome,
  harnessStatus,
  spawnProcess = spawn,
  statusFreshMs,
  repoStatusFile = null,
  studioCommand = null,
  // The Director's question store and confirmations (bin/studio passes STUDIO_STATE_DIR). Without it the
  // answer, withdraw and confirm routes refuse; there is no fallback to a default folder.
  stateDir = process.env.STUDIO_STATE_DIR || null,
  now = Date.now,
  // confirmRepoCheck from lib/confirm-cli.js; replaceable only so tests can give it a fake GitHub.
  repoConfirm = confirmRepoCheck,
} = {}) {
  const csrf = randomBytes(32).toString("hex");
  const launchKey = randomBytes(24).toString("hex");
  const ticketOk = createTicketCheck(launchKey);
  const sessions = [];
  let doctorCache = null; // { at, report }
  let doctorFlight = null; // promise of the run in progress
  // The menu's status summary: written only when a check finishes, read by every page (never runs anything).
  const board = createStatusBoard({ freshMs: statusFreshMs });
  if (repoStatusFile) board.seedRepos(readCache(repoStatusFile));

  // studio ARGS...: resolves with {code, stdout, stderr, timedOut}; never rejects.
  // The child leads its own process group so a timeout kills everything it started.
  const studio = (args, timeout) =>
    new Promise((done) => {
      let out = "";
      let err = "";
      let timedOut = false;
      let finished = false;
      let child;
      const finish = (code) => {
        if (finished) return;
        finished = true;
        clearTimeout(timer);
        done({ code, stdout: out, stderr: err, timedOut });
      };
      const killGroup = () => {
        try {
          process.kill(-child.pid, "SIGKILL");
        } catch {
          try { child.kill("SIGKILL"); } catch { /* already gone */ }
        }
      };
      try {
        child = spawnProcess(studioBin, args, { cwd, detached: true, stdio: ["ignore", "pipe", "pipe"] });
      } catch {
        return done({ code: -1, stdout: "", stderr: "", timedOut: false });
      }
      const timer = setTimeout(() => {
        timedOut = true;
        killGroup();
        finish(-1);
      }, timeout);
      const take = (which) => (chunk) => {
        if (out.length + err.length > MAX_OUTPUT) return killGroup();
        if (which === "out") out += chunk;
        else err += chunk;
      };
      child.stdout.setEncoding("utf8").on("data", take("out"));
      child.stderr.setEncoding("utf8").on("data", take("err"));
      child.on("error", () => finish(-1));
      child.on("close", (code) => finish(typeof code === "number" ? code : -1));
    });

  // doctor({fresh}): single-flight, successful results cached for 60 seconds.
  async function doctor(fresh) {
    if (!fresh && doctorCache && Date.now() - doctorCache.at < DOCTOR_CACHE_MS) return { report: doctorCache.report };
    if (!doctorFlight) {
      doctorFlight = studio(["doctor", "--json"], DOCTOR_TIMEOUT_MS)
        .then((r) => {
          let report = null;
          try {
            const parsed = JSON.parse(r.stdout);
            if (parsed && Array.isArray(parsed.checks)) report = parsed;
          } catch {
            // report stays null
          }
          doctorCache = report ? { at: Date.now(), report } : null;
          board.recordMachine(report);
          return { report, timedOut: r.timedOut };
        })
        .finally(() => {
          doctorFlight = null;
        });
    }
    return doctorFlight;
  }

  const repoHealth = createRepoHealth({ studio, cacheMs: repoCacheMs, recheckMs: repoRecheckMs, onResult: (report) => board.recordRepos(report) });
  const harness = harnessStatus ?? createHarnessStatus({ cwd });
  // cli(): `studio` once `studio link` points at this checkout, else the path to its bin/studio.
  const cli = studioCommand ?? createStudioCommand({ cwd });
  const repoCommand = tildeCommand(cwd);

  // The managed repositories: read once when the server starts listening (studio config list), then
  // again with every repository check that actually ran and every Settings page view. Until one read
  // succeeds the list is unknown: no repository areas, repository pages 404, and every re-check (machine
  // or repository, form or JSON) tries again so a failed start-up read recovers. Never read while
  // rendering any other page, so the menu never starts a process. Only the settings define the list.
  let managedLoad = null;
  let managedFlight = null;
  const applyRows = (rows) => {
    const row = rows.find((r) => r && r.key === "STUDIO_REPOS");
    board.setManaged(row && typeof row.value === "string" ? parseRepoList(row.value).repos : []);
  };
  // refreshManaged: single-flight, like doctor; concurrent callers share one `config list`.
  const refreshManaged = () =>
    (managedFlight ??= loadSettings()
      .then((rows) => {
        if (rows) applyRows(rows);
      })
      .finally(() => {
        managedFlight = null;
      }));
  const loadManaged = () => (managedLoad ??= refreshManaged());

  // ctx: what every signed-in page needs. Only fixed toast codes are honoured.
  async function context(url) {
    const code = url ? url.searchParams.get("done") : null;
    return { csrf, harness: await harness(), cli: cli(), repoCommand, status: board.view(), toast: code && Object.hasOwn(TOASTS, code) ? TOASTS[code] : "" };
  }

  // cookieValues: every studio_session value in the Cookie header (at most MAX_SESSION_COOKIES). A page on
  // another loopback port can set a second, shadow studio_session cookie (cookies ignore the port) that the
  // browser may send first; trying each value keeps that from signing the Director out.
  function cookieValues(req) {
    const out = [];
    for (const part of String(req.headers.cookie ?? "").split(";")) {
      const i = part.indexOf("=");
      if (i > 0 && part.slice(0, i).trim() === COOKIE) {
        const v = part.slice(i + 1).trim();
        if (v) out.push(v);
        if (out.length >= MAX_SESSION_COOKIES) break;
      }
    }
    return out;
  }

  function authenticated(req) {
    let ok = false;
    for (const given of cookieValues(req)) for (const s of sessions) if (safeEqual(given, s)) ok = true; // no early exit
    return ok;
  }

  const server = createHttpServer(async (req, res) => {
    const send = (status, type, body, extra = {}) => {
      res.writeHead(status, { ...HEADERS, "Content-Type": type, ...extra });
      res.end(body);
    };
    const text = (status, msg, extra) => send(status, "text/plain; charset=utf-8", `${msg}\n`, extra);
    const page = async (status, title, msg, extra) => html(status, statusPage(title, msg, await context()), extra);
    const FORBIDDEN = ["Request refused", "This request did not come from a dashboard page. Go back to Health and try again."];
    const html = (status, body, extra) => send(status, "text/html; charset=utf-8", body, extra);
    try {
      const port = server.address().port;
      const hosts = [`127.0.0.1:${port}`, `localhost:${port}`];
      if (!hosts.includes(req.headers.host ?? "")) return text(421, "Misdirected request");
      const url = new URL(req.url, `http://${hosts[0]}`);

      if (req.method === "GET" && Object.hasOwn(STATIC, url.pathname)) {
        const [file, type] = STATIC[url.pathname];
        // Fonts: the whole file every time (no Range support, so no partial answers), only to this origin's
        // pages (CORP), and the Console's cache policy (no-store): the URLs carry no version.
        const extra = type === WOFF2 ? { "Cross-Origin-Resource-Policy": "same-origin" } : {};
        return send(200, type, await readFile(join(HERE, file)), extra);
      }

      // Identity challenge for `studio console open`: proves this server holds the launch key without
      // revealing it (an HMAC of the caller's random nonce). No session needed; never cross-site.
      if (url.pathname === "/console/identify") {
        const site = req.headers["sec-fetch-site"];
        if (req.method !== "GET" || (site !== undefined && site !== "none")) return text(403, "Forbidden");
        const nonce = url.searchParams.get("nonce");
        if (!isNonce(nonce)) return text(400, "Bad request");
        return sendJson(send, 200, { proof: identifyProof(launchKey, nonce) });
      }

      // Launch link: a valid key (printed in the terminal) or a one-time ticket (from studio console
      // open) becomes a session cookie, then the key or ticket leaves the URL.
      if (req.method === "GET" && (url.searchParams.has("k") || url.searchParams.has("t"))) {
        const byKey = url.searchParams.has("k");
        // A prefetch or prerender must not spend the one-time ticket: refuse before it is checked.
        if (req.headers["sec-purpose"] !== undefined || req.headers.purpose !== undefined) return html(403, unauthorizedPage({ cli: cli() }));
        if (!signInSite(req, byKey)) return html(403, unauthorizedPage({ cli: cli() }));
        const ticket = url.searchParams.get("t");
        const valid = byKey ? safeEqual(url.searchParams.get("k"), launchKey) : ticketOk(ticket);
        if (!valid) return html(401, unauthorizedPage({ cli: cli() }));
        if (!byKey) server.onTicketUsed?.(ticket.split(".")[1]);
        const sid = randomBytes(32).toString("hex");
        sessions.push(sid);
        if (sessions.length > MAX_SESSIONS) sessions.shift();
        const to = Object.hasOwn(SIGNED_IN, url.pathname.slice(1)) ? url.pathname.slice(1) : "health";
        return send(303, "text/plain; charset=utf-8", "", {
          Location: `/console/signed-in?to=${to}`,
          "Set-Cookie": `${COOKIE}=${sid}; HttpOnly; SameSite=Strict; Path=/`,
        });
      }
      // The hop after signing in: no credential in this address; moves on to a fixed page.
      if (url.pathname === "/console/signed-in") {
        if (req.method !== "GET") return text(405, "Method not allowed", { Allow: "GET" });
        const to = url.searchParams.get("to");
        return html(200, signedInPage(SIGNED_IN[Object.hasOwn(SIGNED_IN, to ?? "") ? to : "health"]));
      }
      if (!authenticated(req)) return html(401, unauthorizedPage({ cli: cli() }));
      if (url.pathname === "/architecture") return architecture(req, url, html, text);
      if (url.pathname === "/lifecycle") return lifecycle(req, url, html, text);
      if (Object.hasOwn(MOVED, url.pathname)) {
        // The cross-site checks come first, so an old address answers a cross-site request with 403 as before.
        if (req.method === "POST" ? !sameOrigin(req, hosts) : !navigationSite(req)) return await page(403, ...FORBIDDEN);
        return send(308, "text/plain; charset=utf-8", "", { Location: MOVED[url.pathname] });
      }
      if (managedLoad) await managedLoad;

      const known = {
        "/health": "GET",
        "/health/machine": "GET",
        "/health/machine/recheck": "POST",
        "/health/repos/recheck": "POST",
        "/settings": "GET, POST",
        "/questions": "GET",
        "/questions/answer": "POST",
        "/questions/withdraw": "POST",
        "/repos/confirm": "POST",
        "/design-system": "GET",
        "/design-system/gallery": "GET",
      };
      // A repository page exists only for a managed repository, matched exactly (no decoding, no trimming).
      const repo = url.pathname.startsWith(REPO_PAGE) && !Object.hasOwn(known, url.pathname) ? url.pathname.slice(REPO_PAGE.length) : null;
      const allowed = repo !== null ? (board.isManaged(repo) ? "GET" : undefined) : Object.hasOwn(known, url.pathname) ? known[url.pathname] : undefined;
      if (!allowed) return await page(404, "Not found", "There is no Studio Console page at this address.");
      if (!allowed.split(", ").includes(req.method)) return await page(405, "Method not allowed", "This page cannot be used that way.", { Allow: allowed });

      if (req.method === "GET") {
        if (!navigationSite(req)) return await page(403, ...FORBIDDEN);
        if (url.pathname === "/design-system/gallery") return send(200, "text/html; charset=utf-8", await readFile(GALLERY), { "Content-Security-Policy": GALLERY_CSP });
        const filter = parseFilter(url.searchParams.get("status"));
        if (repo !== null) return repoView(html, url, repo, filter);
        if (url.pathname === "/health/machine") return machine(html, url, filter);
        const ctx = await context(url);
        if (url.pathname === "/health") return html(200, overviewPage(ctx.status, ctx, { throttled: url.searchParams.get("notice") === "throttled" }));
        if (url.pathname === "/questions") return questions(html, ctx);
        if (url.pathname === "/design-system") return html(200, designSystemPage(ctx, vendored));
        return settings(html, ctx);
      }

      // POST: same-origin, bounded body, CSRF token.
      if (!sameOrigin(req, hosts)) return await page(403, ...FORBIDDEN);
      const form = await readForm(req, res, send);
      if (!form) return;
      if (!safeEqual(form.get("csrf"), csrf)) return await page(403, ...FORBIDDEN);
      // A re-check started by app.js asks for JSON and updates the page in place; a plain form gets a redirect.
      const json = req.headers.accept === "application/json";
      const filter = parseFilter(form.get("status"));
      const fromOverview = form.get("from") === "overview";
      if (url.pathname === "/questions/answer") return await answerQuestion(html, send, form);
      if (url.pathname === "/questions/withdraw") return await withdrawQuestion(html, send, form);
      if (url.pathname === "/repos/confirm") return await confirmCheck(html, send, form);
      if (url.pathname === MACHINE_RECHECK) {
        const [{ report, timedOut }] = await Promise.all([doctor(true), board.known() ? null : refreshManaged()]);
        if (json) return machineJson(send, report, timedOut, filter);
        return send(303, "text/plain; charset=utf-8", "", { Location: fromOverview ? "/health?done=checked" : `/health/machine?done=checked${filter ? `&status=${filter}` : ""}` });
      }
      if (url.pathname === REPOS_RECHECK) {
        const target = board.isManaged(form.get("repo")) ? form.get("repo") : null;
        if (json && !target) return sendJson(send, 400, { ok: false, message: "This repository is not managed." });
        const result = await repoHealth.get(true);
        // The list may have changed in a terminal (studio repo add/remove): read it again after a check
        // that ran. A throttled re-check reads nothing, unless the list is still unknown.
        if (!result.throttled || !board.known()) await refreshManaged();
        if (json) return reposJson(send, result, target, filter);
        const where = target && !fromOverview ? repoHref(target) : "/health";
        const query = `${result.throttled ? "notice=throttled" : "done=checked"}${filter && where !== "/health" ? `&status=${filter}` : ""}`;
        return send(303, "text/plain; charset=utf-8", "", { Location: `${where}?${query}` });
      }
      return changeSetting(html, form, await context());
    } catch (err) {
      console.error("dashboard error:", err && err.message);
      if (!res.headersSent) send(500, "text/plain; charset=utf-8", "Internal error\n");
      else res.end();
    }
  });
  server.on("listening", loadManaged);
  // warmup: one doctor run when the Console starts, so the menu has a status for This machine at once.
  server.warmup = () => doctor(false);
  server.headersTimeout = 5_000;
  server.requestTimeout = 10_000;
  server.launchKey = launchKey;

  // signInSite: who may use a key or a ticket (see the top of this file).
  function signInSite(req, byKey) {
    const site = req.headers["sec-fetch-site"];
    if (site === undefined || site === "none" || site === "same-origin") return true;
    return !byKey && site === "cross-site" && req.headers["sec-fetch-mode"] === "navigate" && req.headers["sec-fetch-dest"] === "document";
  }

  // navigationSite: a GET from this Console, a typed address or a bookmark (no header, or "none"); never cross-site.
  function navigationSite(req) {
    const site = req.headers["sec-fetch-site"];
    return site === undefined || site === "same-origin" || site === "none";
  }

  function sameOrigin(req, hosts) {
    const site = req.headers["sec-fetch-site"];
    if (site !== undefined && site !== "same-origin") return false;
    const origin = req.headers.origin;
    return typeof origin === "string" && hosts.some((h) => origin === `http://${h}`);
  }

  // architecture: the read-only Architecture page, rendered from the model file on every request.
  async function architecture(req, url, html, text) {
    if (req.method !== "GET") return text(405, "Method not allowed", { Allow: "GET" });
    const site = req.headers["sec-fetch-site"];
    if (site !== undefined && site !== "same-origin" && site !== "none") return text(403, "Forbidden");
    const ctx = await context(url);
    const unavailable = () =>
      html(502, errorPage("Architecture unavailable", "Could not read architecture/model.json, or it does not pass its schema.", ctx, { command: `cd ${shellQuote(cwd)} && npm run architecture:check`, retry: "/architecture", current: "architecture" }));
    let model;
    try {
      model = JSON.parse(await readFile(architectureFile, "utf8"));
    } catch {
      return unavailable();
    }
    // Render only a model that passes the schema; a broken one gets the same friendly page, never a 500.
    if (validateModel(model).length > 0) return unavailable();
    return html(200, architecturePage(model, { tour: url.searchParams.get("tour") === "1" }, ctx));
  }

  // productList: single-flight `studio product list --json`; concurrent page loads share one run, nothing is cached.
  let productsFlight = null;
  const productList = () =>
    (productsFlight ??= studio(["product", "list", "--json"], PRODUCTS_TIMEOUT_MS).finally(() => {
      productsFlight = null;
    }));

  // lifecycle: the read-only Product lifecycle page, rendered from the model file on every request, with the
  // products from `studio product list --json` (read-only; git runs inside it, never a shell). If the list
  // cannot be read, the page still renders with a short notice.
  async function lifecycle(req, url, html, text) {
    if (req.method !== "GET") return text(405, "Method not allowed", { Allow: "GET" });
    const site = req.headers["sec-fetch-site"];
    if (site !== undefined && site !== "same-origin" && site !== "none") return text(403, "Forbidden");
    const ctx = await context(url);
    const unavailable = () =>
      html(502, errorPage("Product lifecycle unavailable", "Could not read lifecycle/model.json, or it does not pass its schema.", ctx, { command: `cd ${shellQuote(cwd)} && npm run lifecycle:check`, retry: "/lifecycle", current: "lifecycle" }));
    let model;
    try {
      model = JSON.parse(await readFile(lifecycleFile, "utf8"));
    } catch {
      return unavailable();
    }
    if (validateLifecycle(model).length > 0) return unavailable();
    const products = readProducts(await productList());
    return html(200, lifecyclePage(model, products, ctx));
  }

  // readForm: parse a small urlencoded body. Too large: answer 413 at once, drop the connection, return null.
  function readForm(req, res, send) {
    return new Promise((done, fail) => {
      const tooLarge = () => {
        done(null);
        send(413, "text/plain; charset=utf-8", "Request too large\n", { Connection: "close" });
        res.on("finish", () => req.destroy());
      };
      if (Number(req.headers["content-length"] ?? 0) > MAX_BODY) return tooLarge();
      let size = 0;
      const chunks = [];
      req.on("data", (c) => {
        size += c.length;
        if (size > MAX_BODY) {
          req.removeAllListeners("data");
          return tooLarge();
        }
        chunks.push(c);
      });
      req.on("end", () => done(new URLSearchParams(Buffer.concat(chunks).toString("utf8"))));
      req.on("error", fail);
    });
  }

  const doctorFailure = (timedOut) => (timedOut ? "The health check timed out." : "The health check did not return a valid result.");
  const repoFailure = (timedOut) => (timedOut ? "The repository check timed out." : "The repository check did not return a valid result.");

  // machine: This machine. Doctor runs here only when its 60-second cache has expired; the context is
  // read afterwards, so the menu shows the result this page shows.
  async function machine(html, url, filter) {
    const { report, timedOut } = await doctor(false);
    const ctx = await context(url);
    if (!report) return html(502, errorPage("Health check failed", doctorFailure(timedOut), ctx, { command: cliCommand(ctx, "doctor") }));
    return html(200, machinePage(report, ctx, loadCatalogue(), { filter, at: doctorCache ? doctorCache.at : null }));
  }

  // repoView: one managed repository, from the shared repository check (cached for a minute, throttled).
  async function repoView(html, url, repo, filter) {
    const { report, at, timedOut, throttled } = await repoHealth.get(false);
    const ctx = await context(url);
    if (!report && !throttled) {
      return html(502, errorPage("Repository check failed", repoFailure(timedOut), ctx, { command: cliCommand(ctx, `repo check ${repo}`), retry: repoHref(repo), current: `health:repo:${repo}` }));
    }
    const entry = report ? report.repos.find((r) => r && r.repo === repo) ?? null : null;
    const notice = throttled || url.searchParams.get("notice") === "throttled";
    return html(200, repoPage(repo, entry, ctx, loadRepoCatalogue(), { filter, at, throttled: notice }));
  }

  const sendJson = (send, status, body) => send(status, "application/json; charset=utf-8", JSON.stringify(body));

  // The JSON answer to an in-place re-check: a fixed shape, with HTML rendered (and escaped) here.
  async function machineJson(send, report, timedOut, filter) {
    if (!report) return sendJson(send, 502, { ok: false, message: doctorFailure(timedOut) });
    const ctx = await context();
    const parts = machineParts(report, ctx, loadCatalogue(), { filter, at: doctorCache ? doctorCache.at : null });
    return sendJson(send, 200, { ok: true, message: TOASTS.checked, notice: "", summary: parts.summary, list: parts.list, nav: navMenu("health:machine", ctx.status) });
  }

  async function reposJson(send, { report, at, timedOut, throttled }, repo, filter) {
    if (!report) return sendJson(send, throttled ? 429 : 502, { ok: false, message: throttled ? `${THROTTLED_TITLE}: try again in a minute.` : repoFailure(timedOut) });
    const entry = report.repos.find((r) => r && r.repo === repo);
    if (!entry) return sendJson(send, 409, { ok: false, message: "This repository was not in the last check. Reload the page." });
    const ctx = await context();
    const parts = repoParts(entry, ctx, loadRepoCatalogue(), { repo, filter, at });
    return sendJson(send, 200, {
      ok: true,
      message: throttled ? "" : TOASTS.checked,
      notice: throttled ? "The last check is less than a minute old, so it was not repeated. Try again in a minute." : "",
      summary: parts.summary,
      list: parts.list,
      nav: navMenu(`health:repo:${repo}`, ctx.status),
    });
  }

  function loadCatalogue() {
    try {
      const c = JSON.parse(readFileSync(HEALTH_CATALOGUE, "utf8"));
      return c && typeof c === "object" && !Array.isArray(c) ? c : {};
    } catch {
      return {}; // the page still renders each check with its own text
    }
  }

  async function loadSettings() {
    const r = await studio(["config", "list", "--json"], CONFIG_TIMEOUT_MS);
    try {
      const rows = JSON.parse(r.stdout);
      if (Array.isArray(rows)) return rows;
    } catch {
      // fall through
    }
    return null;
  }

  // questions: the open questions (with Answer and Withdraw forms) and the history (answered, withdrawn).
  async function questions(html, ctx) {
    const r = await studio(["questions", "--json", "--history", String(HISTORY_MAX)], QUESTIONS_TIMEOUT_MS);
    let list = null;
    try {
      const parsed = JSON.parse(r.stdout);
      if (Array.isArray(parsed)) list = parsed;
    } catch {
      // stays null
    }
    if (!list) return html(502, errorPage("Questions unavailable", "Could not read the Director questions.", ctx, { command: cliCommand(ctx, "questions"), retry: "/questions", current: "questions" }));
    return html(200, questionsPage(list, ctx));
  }

  const redirect = (send, location) => send(303, "text/plain; charset=utf-8", "", { Location: location });
  const stamp = () => new Date(now());
  // consoleProvenance: what a Console answer or withdrawal records (director.js directorConfirmed).
  const consoleProvenance = () => ({ method: "console", at: stamp().toISOString() });

  // openQuestion FORM: the open question the form names, or {refused: [status, title, message]}.
  function openQuestion(form) {
    if (!stateDir) return { refused: [503, "Questions unavailable", "This Console was started without its state folder. Start it with studio console."] };
    const ref = form.get("ref") ?? "";
    if (!QREF.test(ref)) return { refused: [400, "Not recorded", "That is not a question reference."] };
    const q = findQuestion(stateDir, ref);
    if (!q) return { refused: [404, "Not recorded", `There is no question ${ref}.`] };
    return { q, ref };
  }

  // answerQuestion: the Director's answer from the Questions page. Options: exactly one of them; free text:
  // 1 to 1000 characters. High-stakes questions (needsConfirmStep) first show the confirm page; only its
  // second POST (step=confirm) records. Recorded with source "console" and the Console's provenance.
  async function answerQuestion(html, send, form) {
    const ctx = await context();
    const refuse = (status, title, message) => html(status, questionNoticePage(title, message, ctx));
    const { q, ref, refused } = openQuestion(form);
    if (refused) return refuse(...refused);
    if (q.status !== "open") return refuse(409, "Not recorded", `${ref} is already ${q.status === "withdrawn" ? "withdrawn" : "answered"}, so it cannot be answered again.`);
    // A text box sends line breaks as CRLF; the store keeps plain LF.
    const answer = (form.get("answer") ?? "").replace(/\r\n?/g, "\n");
    if (Array.isArray(q.options) && q.options.length) {
      if (!q.options.includes(answer)) return refuse(400, "Not recorded", `That answer is not one of the options of ${ref}.`);
    } else if (!answer.trim()) {
      return refuse(400, "Not recorded", "Type an answer first.");
    } else if (answer.length > LIMITS.answer) {
      return refuse(400, "Not recorded", `The answer is longer than ${LIMITS.answer} characters.`);
    }
    if (needsConfirmStep(q) && form.get("step") !== "confirm") return html(200, confirmAnswerPage(q, answer, ctx));
    let r;
    try {
      r = record(stateDir, { ref, answer, source: "console", by: "console", confirm: consoleProvenance() }, stamp());
    } catch (e) {
      if (e instanceof DirectorError) return refuse(e.code === WITHDRAWN ? 409 : 400, "Not recorded", e.message);
      throw e;
    }
    if (r.reason) return refuse(409, "Not accepted", `${ref}: ${r.reason}.`);
    return redirect(send, "/questions?done=answered");
  }

  // channelOn: the Telegram notice of a withdrawal is queued only when STUDIO_CHANNEL is telegram (the default).
  async function channelOn() {
    const rows = await loadSettings();
    const row = rows && rows.find((x) => x && x.key === "STUDIO_CHANNEL");
    return !row || typeof row.value !== "string" || row.value === "" || row.value === "telegram";
  }

  // withdrawQuestion: the Director retires an open question (any tier), with an optional reason; then the
  // Telegram notice step, as `studio questions withdraw` does. A withdrawn question whose notice step did not
  // finish only gets that step.
  async function withdrawQuestion(html, send, form) {
    const ctx = await context();
    const refuse = (status, title, message) => html(status, questionNoticePage(title, message, ctx));
    const { q, ref, refused } = openQuestion(form);
    if (refused) return refuse(...refused);
    if (q.status === "answered") return refuse(409, "Not withdrawn", `${ref} is already answered, so it is settled and cannot be withdrawn.`);
    if (q.status === "withdrawn" && q.withdrawn.noticeDone) return refuse(409, "Not withdrawn", `${ref} was already withdrawn.`);
    const raw = form.get("reason") ?? "";
    if (raw.length > LIMITS.reason) return refuse(400, "Not withdrawn", `The reason is longer than ${LIMITS.reason} characters.`);
    let question = q;
    try {
      const reason = cleanReason(raw);
      if (q.status === "open") question = withdraw(stateDir, { ref, reason, by: "console", confirm: consoleProvenance() }, stamp()).question;
    } catch (e) {
      if (e instanceof DirectorError) return refuse(400, "Not withdrawn", e.message);
      throw e;
    }
    try {
      queueWithdrawNotice(stateDir, question, stamp(), { channel: await channelOn() });
    } catch {
      return redirect(send, "/questions?done=withdrawn-unsent");
    }
    return redirect(send, "/questions?done=withdrawn");
  }

  // confirmCheck: the Director confirms a repository check by hand (POST repo, check, days 1-180, default
  // 90). The same function as `studio confirm repo`: a live re-check, then the record only when the check
  // is "needs you" for an allowlisted reason. The Repositories page wires its button to this route.
  async function confirmCheck(html, send, form) {
    const ctx = await context();
    const refuse = (status, message) => html(status, statusPage("Not confirmed", message, ctx));
    if (!stateDir) return refuse(503, "This Console was started without its state folder. Start it with studio console.");
    const repo = form.get("repo") ?? "";
    if (!board.isManaged(repo)) return refuse(400, "That repository is not managed.");
    let rec;
    try {
      const days = parseDays(form.get("days") || undefined);
      ({ rec } = await repoConfirm({ repo, checkId: form.get("check") ?? "", days, stateDir, managed: [repo], env: process.env, now }));
    } catch (e) {
      if (e instanceof ConfirmError) return refuse(e.code === 3 ? 409 : 400, e.message);
      throw e;
    }
    studio(["notify", "--project", "studio", "--kind", "info", `${repo}: ${rec.checkId} confirmed by the Director in the Console until ${rec.expiresAt.slice(0, 10)}`], CONFIG_TIMEOUT_MS);
    return redirect(send, `${repoHref(repo)}?done=confirmed`);
  }

  const unavailable = (html, ctx) =>
    html(502, errorPage("Settings unavailable", "Could not read the settings.", ctx, { command: cliCommand(ctx, "config list"), retry: "/settings", current: "settings" }));
  const models = () => codexModels(codexHome);

  async function settings(html, ctx) {
    const rows = await loadSettings();
    if (!rows) return unavailable(html, ctx);
    applyRows(rows);
    return html(200, settingsPage(rows, ctx, null, { models: models() }));
  }

  // errorText: first line of studio's output, only when it has the expected shape.
  function errorText(r) {
    const first = (r.stdout + r.stderr).trim().split("\n")[0].trim();
    return /^(invalid value for |unknown key: )/.test(first) && first.length <= 300 ? first : "studio rejected the change.";
  }

  async function changeSetting(html, form, ctx) {
    const key = form.get("key") ?? "";
    const rows = await loadSettings();
    if (!rows) return unavailable(html, ctx);
    const list = models();
    // Only keys from the schema reach studio, never free text.
    const row = rows.find((r) => r.key === key);
    if (!row) return html(400, settingsPage(rows, ctx, { ok: false, message: "Unknown setting." }, { models: list }));
    // Security-relevant keys stay on the command line until remote identity exists.
    if (row.cliOnly !== false) {
      return html(403, statusPage("Set from the terminal", `${key} is security-relevant, so it is changed only at this machine's terminal:`, ctx, codeBlock(cliCommand(ctx, `config set ${key} VALUE`), { label: "Change this setting" })));
    }
    // Typed controls are validated here too (stricter than, and in addition to, studio's own check).
    const checked = readValue(row, form, { models: list });
    if (checked.error) return html(422, settingsPage(rows, ctx, { ok: false, message: checked.error }, { models: list }));
    const r = await studio(["config", "set", key, checked.value], CONFIG_TIMEOUT_MS);
    const fresh = (await loadSettings()) ?? rows;
    if (r.code === 0) return html(200, settingsPage(fresh, ctx, { ok: true, message: `Saved ${key}.` }, { models: list }));
    return html(422, settingsPage(fresh, ctx, { ok: false, message: errorText(r) }, { models: list }));
  }

  return server;
}

// Run directly: studio console (or studio dashboard). Loopback only.
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.STUDIO_DASHBOARD_PORT || 4317);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    console.error("invalid port");
    process.exit(2);
  }
  // The last repository check's summary (written by `studio repo check` next to the settings file) seeds the menu.
  const settingsFile = process.env.STUDIO_CONFIG_FILE || join(REPO, "machine.local.env");
  const server = createServer({ repoStatusFile: join(dirname(settingsFile), ".repo-health.json") });
  let stateDir = null;
  const cleanup = () => {
    if (stateDir) {
      removeBootstrap(stateDir, server.launchKey);
      pruneLaunchFiles(stateDir, { maxAgeMs: 0 });
    }
    stateDir = null;
  };
  server.on("error", (e) => {
    console.error(`Studio Console could not start: ${e.message}`);
    process.exit(1);
  });
  server.listen(port, "127.0.0.1", async () => {
    // The launch link is a credential: print it here only.
    console.log(`Studio Console: open http://127.0.0.1:${port}/?k=${server.launchKey}`);
    // The session file lets `studio console open` sign a browser in later (same user only).
    try {
      stateDir = stateDirOf();
      writeBootstrap(stateDir, { port, key: server.launchKey });
      // Launch files: left over from an earlier run, used (deleted at once) or older than a minute.
      pruneLaunchFiles(stateDir, { maxAgeMs: 0 });
      server.onTicketUsed = (nonce) => stateDir && removeLaunchFile(stateDir, nonce);
      setInterval(() => stateDir && pruneLaunchFiles(stateDir), TICKET_MS / 4).unref();
    } catch (e) {
      stateDir = null;
      console.log(`(studio console open will not find this Console: ${e.message})`);
    }
    console.log("Press Ctrl-C to stop. To open it signed in from another terminal: studio console open");
    server.warmup();
    // Opening the browser goes through a launch file (the ticket never appears in a program's
    // arguments); without a usable state directory there is no launch file, so nothing is opened.
    if (shouldAutoOpen() && !(await autoOpen({ stateDir, port, key: server.launchKey }))) console.log("Could not open a browser; open the link above.");
  });
  process.on("exit", cleanup);
  for (const sig of ["SIGINT", "SIGTERM", "SIGHUP"]) {
    process.on(sig, () => {
      cleanup();
      server.close(() => process.exit(0));
      setTimeout(() => process.exit(0), 2000).unref();
    });
  }
}
