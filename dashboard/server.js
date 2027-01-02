// Studio Console (started with `studio console` or `studio dashboard`): local, loopback-only admin UI.
// Node built-ins only. Pages use the vendored OneBit Forward design system (dashboard/vendor/design-system).
// Data comes from `studio doctor --json`, `studio repo check --json` and `studio config list --json`;
// changes go through `studio config set KEY VALUE`. No shell is ever used. The health checks run in the
// background (health-refresh.js) and pages render from their last result, kept in memory only.
// The Director's own actions (answering and withdrawing questions, confirming a repository check) call
// the same lib functions as the CLI, with the Console's provenance; only a signed-in, same-origin POST
// with the CSRF token reaches them (docs/threat-model.md: other websites are in scope, same-user
// processes are not).
//
// Access: the server prints a launch link with a random key on start. Opening it
// sets a session cookie; every other request needs that cookie (static assets excepted).
// `studio console open` signs a browser in without that link: see console-session.js (a session file
// in the private state directory, a challenge that proves this server holds the key, and a one-time
// ticket the browser exchanges for the cookie).
//
// Sessions end SESSION_MS (7 days) after they were minted. The Console service (studio console install,
// STUDIO_CONSOLE_SERVICE=1) keeps them and the CSRF token in the state folder so a restart does not sign anyone
// out (console-session.js saveSessions: cookie hashes only); a Console in a terminal keeps them in memory only.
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
//
// Remote access (docs/console-remote.md): when the Director turned it on (studio console remote on), a
// request whose Host is this machine's stored ts.net name comes through Tailscale Serve. Every such
// request must carry the Director's Tailscale login and come from an allowlisted device (lib/console-remote.js
// remoteIdentity), checked against the stored settings each time (re-read at most every second). Its
// session is separate: minted on a top-level page load for that login and device, kept in a __Host- cookie, and
// never accepted on the local address (nor a local one there). No key, ticket or identify challenge works
// on the ts.net address. A POST there needs Origin https://<name>, Sec-Fetch-Site same-origin and the
// CSRF token. A request with the 127.0.0.1 or localhost Host that carries any X-Forwarded-*, Forwarded or
// Tailscale-* header came through a proxy with a forged Host and gets 421.
import { createServer as createHttpServer } from "node:http";
import { execFile, spawn } from "node:child_process";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { readFile } from "node:fs/promises";
import { copyFileSync, lstatSync, readFileSync, truncateSync } from "node:fs";
import { homedir } from "node:os";
import { architecturePage } from "./architecture-page.js";
import { validateModel } from "../lib/architecture.js";
import { lifecyclePage, productsPage, readDrifted, readProducts, readSessions, readSessionList, readGuards, readRemoteControl, readRemoteNotes, readWebUse, readLeads, PRODUCT_LEAD_ACCEPT, PRODUCT_LEAD_OLD, PRODUCT_LEAD_START, PRODUCT_LEAD_STOP } from "./lifecycle-page.js";
import { readProductCosts } from "./product-costs.js";
import { readResearch, researchNewView, researchView, RESEARCH_NEW, RESEARCH_START, RESEARCH_VIEW } from "./research-view.js";
import { checkGuidance, VERSION_RE } from "../lib/research-guidance.js";
import { DAILY_RUNS, RESEARCH_SUBCOMMANDS } from "../lib/research-state.js";
import { PRODUCT_DOCS_VIEW, docHref, docsRequest, productDocsPage, readDocsResult } from "./product-docs-view.js";
import { DIGEST_RE } from "../lib/product-lead-guard.js";
import { homePage, waitingProductLeads } from "./home-page.js";
import { NAME_RE, shown } from "../lib/product-check.js";
import { validateModel as validateLifecycle } from "../lib/lifecycle.js";
import { fileURLToPath } from "node:url";
import { dirname, join, resolve } from "node:path";
import { repoCheckRun, repoFixRun, FIXABLE_CHECKS, loadRepoCatalogue, RECHECK_GAP_MS, REPO_FAILURE } from "./repos-route.js";
import { HISTORY_MAX, HOME, RETURN_TO, returnFrom, openQuestions, asksForNote, confirmAnswerPage, needsConfirmStep, questionNoticePage, settingsPage, questionsPage, errorPage, statusPage, savedNote, unauthorizedPage, signedInPage, shellQuote, cliCommand, navMenu, designSystemPage, remoteRefusedPage, remoteSessionPage, remoteSignInPage } from "./pages.js";
import { overviewPage, machinePage, machinePending, machineFailed, repoPage, repoPending, repoFailed, machineParts, repoParts, MACHINE_RECHECK, REPOS_RECHECK, THROTTLED_TITLE } from "./health-pages.js";
import { parseFilter, REPO_FILTERS } from "./health-ui.js";
import { createStatusBoard, repoHref } from "./health-status.js";
import { createRefresher, intervalMinutes } from "./health-refresh.js";
import { createConfirmationReader } from "./health-confirmations.js";
import { readCache, parseRepoList, summarise as summariseRepo } from "../lib/repos.js";
import { createHarnessStatus } from "./harness-status.js";
import { codexModels, readValue } from "./settings-controls.js";
import { codeBlock } from "./ui.js";
import { createStudioCommand } from "./studio-command.js";
import { DIRECTOR_CHANGES, DirectorError, LIMITS, WITHDRAWN, cleanNote, cleanReason, directorOptions, isDirectorChanges, findQuestion, record, state as questionState, withdraw } from "../lib/director.js";
import { queueWithdrawNotice } from "../lib/notify.js";
import { ConfirmError, EXPIRY_NOTICE_DAYS, daysLeft } from "../lib/confirmations.js";
import { confirmRepoCheck, confirmRepoChecks, parseDays } from "../lib/confirm-cli.js";
import { CREATED, NEW_PRODUCT, checkForm, createdFrom, failureCommands, failureFrom, formValues, newArgs, newProductPage, readLooks } from "./brief-form.js";
import { LESSONS, LESSONS_ADD, LESSONS_REMOVE, filterQuery, lessonsPage, parseLessonFilter } from "./lessons-page.js";
import { LessonError, addLesson, listLessons, removeLesson } from "../lib/lessons.js";
import { knownProductNames } from "../lib/products-known.js";
import { readTarget } from "../lib/product-lead.js";
import { COSTS, COSTS_ADD, COSTS_EDIT, COSTS_END, costQuery, costsPage, parseCostFilter } from "./costs-page.js";
import { CostError, addCost, costView, editCost, endCost, localDay, readLedger, syncApprovals } from "../lib/costs.js";
import { createRemoteReader, MAX_DEVICES, findTailscale, isRemoteHost, liveCheck, parseStatus, readRemote, remoteIdentity } from "../lib/console-remote.js";
import { autoOpen, checkIdentity, foregroundConsole, createTicketCheck, identifyProof, isNonce, loadSessions, pidAlive, pruneLaunchFiles, readBootstrap, removeBootstrap, removeLaunchFile, saveSessions, sessionHash, SESSION_MS, shouldAutoOpen, stateDirOf, TICKET_MS, writeBootstrap } from "./console-session.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, "..");
const MAX_BODY = 8 * 1024;
const MAX_OUTPUT = 4 * 1024 * 1024;
const DOCTOR_TIMEOUT_MS = 30_000;
const CONFIG_TIMEOUT_MS = 10_000;
const QUESTIONS_TIMEOUT_MS = 10_000;
const PRODUCTS_TIMEOUT_MS = 15_000;
// New product (brief-form.js): the form's body may be larger than any other; studio product new may fetch and
// run the product generator. Results are kept in memory for an hour, at most MAX_CREATED of them.
// Six fields of 20,000 code points, percent-encoded at up to 12 bytes a code point, is under 1.5 MB.
const NEW_PRODUCT_MAX_BODY = 2 * 1024 * 1024;
// A lesson's what and fix are up to 1500 characters each; percent-encoded non-Latin text takes up to 9 bytes a character.
const LESSON_MAX_BODY = 64 * 1024;
// An answer and the Director's note are up to 1000 characters each (lib/director.js LIMITS), at up to 9 bytes a
// character once percent-encoded.
const ANSWER_MAX_BODY = 32 * 1024;
// Start research: the guidance (at most 4,000 characters, up to 4 bytes each, percent-encoded) and the two fields.
const RESEARCH_MAX_BODY = 64 * 1024;
const NEW_PRODUCT_TIMEOUT_MS = 300_000;
const NEW_PRODUCT_COOLDOWN_MS = 30_000;
// The forms that keep a draft in the browser (app.js): where "Go back to the form" leads after a refusal.
const DRAFT_FORMS = Object.freeze(Object.assign(Object.create(null), { [NEW_PRODUCT]: { back: NEW_PRODUCT, draft: NEW_PRODUCT }, "/questions/answer": { back: "/questions", draft: "question:" }, [LESSONS_ADD]: { back: LESSONS, draft: LESSONS_ADD }, [RESEARCH_START]: { back: "/products", draft: `${RESEARCH_NEW}:` } }));
const CREATED_MS = 60 * 60 * 1000;
const MAX_CREATED = 20;
const MINUTE = 60_000;
// The background checks' first runs, shortly after the Console starts (the repositories after the settings).
const FIRST_MACHINE_MS = 1_000;
const FIRST_REPOS_MS = 5_000;
export const STATUS_PATH = "/health/status";
const COOKIE = "studio_session";
// The session cookie on the ts.net address: __Host- (Secure, Path=/, no Domain), so a sibling *.ts.net
// node, which is same-site, cannot set or overwrite it.
export const REMOTE_COOKIE = "__Host-studio_session";
const MAX_SESSION_COOKIES = 8;
// Remote access: how often the Console reads `tailscale status --json` (read-only) to see that each
// allowlisted device still exists with its stored addresses, and how long one read counts.
const LIVE_STATUS_MS = 30_000;
const LIVE_FRESH_MS = 5 * 60_000;
const LIVE_TIMEOUT_MS = 10_000;
// Where a sign-in may land (the `to` of /console/signed-in): fixed pages only. The launch link (/?k=, /?t=)
// lands on the home page, "Needs you".
const SIGNED_IN = { home: HOME, health: "/health", settings: "/settings", questions: "/questions" };
const HEALTH_CATALOGUE = join(REPO, "config", "health-checks.json");
const MAX_SESSIONS = 50;
// Remote sessions per device: any page load without the cookie starts one (a SameSite=Strict cookie is not
// sent on a cross-site navigation), so one device's oldest sessions go first and never another device's.
// Every listed device at its cap still fits under MAX_SESSIONS (16 x 3 = 48), so the total cap never removes
// another device's valid session. A device's evicted tab simply starts a new session on its next page load.
const MAX_DEVICE_SESSIONS = Math.floor(MAX_SESSIONS / MAX_DEVICES);

const HEADERS = {
  "Content-Security-Policy": "default-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
  "X-Content-Type-Options": "nosniff",
  // same-origin, not no-referrer: with no-referrer browsers send "Origin: null" on same-origin form
  // POSTs, which the Origin check (correctly) refuses. Cross-origin requests still get no referrer.
  "Referrer-Policy": "same-origin",
  "Cache-Control": "no-store",
};

// Speculative loading of the menu (prefetch only, on hover or press). The pages stay no-store; the rules are
// a same-origin JSON file named by the Speculation-Rules response header on signed-in pages, so the CSP needs
// no inline script. Only these pages are ever prefetched: each is a plain GET that renders from memory or a
// file (the shared, cached harness read every page makes aside) and starts no check and no other process.
// Every page reads the open questions for the menu's badge, so a prefetched page can be a little behind;
// app.js renders a prefetched page again once when it is more than 20 seconds old (data-rendered-at on
// <main>). Home, Questions, Settings and Products are not listed and are refused to a prefetch
// because they run a subprocess (sessions, questions, settings, products) or show live decisions; This
// machine and the repository pages may also start a first check.
const SPECULATION_PATH = "/speculation-rules.json";
const SPECULATIVE_PAGES = ["/health", "/architecture", "/design-system"];
const SPECULATION_RULES = JSON.stringify({
  prefetch: [{ tag: "console-menu", eagerness: "moderate", where: { and: [{ selector_matches: ".ob-sidebar a.ob-nav__link" }, { href_matches: SPECULATIVE_PAGES }] } }],
});
const SPECULATION_TYPE = "application/speculationrules+json";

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
  "/view-transitions.css": ["view-transitions.css", CSS],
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
  "product-lead-started": "Start requested. The product's card shows what the Product Lead is doing now.",
  "product-lead-started-remote": "Start requested, with Remote Control: look for it in the Claude app as <product> Product Lead. Its conversation is stored on Anthropic's servers while it is connected. The product's card shows what it is doing now.",
  "product-lead-started-no-remote": "Start requested, without Remote Control (it is on by default, but something switches it off here). The product's card shows what the Product Lead is doing now.",
  "product-lead-stopped": "The Product Lead session was stopped.",
  "product-lead-remote": "The Product Lead did not start: Remote Control was requested but your Claude Code settings would switch it off, or turn it on although it was not requested. Run studio product start in a terminal to see which setting.",
  "product-lead-brief": "The Product Lead did not start: fill in the brief first.",
  "product-lead-cap": "The Product Lead did not start: the most Product Lead sessions allowed are already running.",
  "product-lead-running": "The Product Lead is already running.",
  "product-lead-login": "The Product Lead did not start: Claude Code is not signed in with a subscription (claude auth login).",
  "product-lead-user-allow": "The Product Lead did not start: your Claude Code user settings allow tools beyond MCP. Run studio product start in a terminal to see which rules.",
  "product-lead-user-settings": "The Product Lead did not start: your Claude Code user settings file could not be read. Run studio product start in a terminal to see why.",
  "product-lead-failed": "The Product Lead command did not succeed. Run it in a terminal to see why.",
  "product-lead-died": "The Product Lead did not start: its session ended as soon as it began.",
  "product-lead-hooks-off": "The Product Lead did not start: Claude Code hooks are switched off in your settings or by policy, so the checks guard would not run. Run studio product start in a terminal to see which setting.",
  "product-lead-accepted": "Accepted the check files as they are now. The Product Lead's check commands run without asking until they change again.",
  "product-lead-accept-stale": "Nothing was accepted: the check files changed since the page was shown. Look at the list again and accept it if you agree.",
  "product-lead-accept-failed": "The check files were not accepted. Run studio product accept-check-files in a terminal to see why.",
  "research-started": "The research started. It has no time limit and a thorough run can take an hour or more; you get a notice when it ends.",
  "research-running": "The research is already running for this product.",
  "research-stopped-by-director": "The research did not start: you stopped the last run, and only you start it again.",
  "research-stalled-twice": "The research did not start: its last two runs stalled, and only you start it again.",
  "research-daily-cap": `The research did not start: it already ran ${DAILY_RUNS} times for this product in the last 24 hours.`,
  "research-login": "The research did not start: its session is not signed in yet. Run studio product research login in a terminal once.",
  "research-mcp": "The research did not start: its web MCP servers are not installed. Run studio update in a terminal.",
  "research-brief": "The research did not start: the brief is not committed on the product's branch yet, or it is still the template.",
  "research-failed": "The research did not start. Run studio product research in a terminal to see why.",
  "research-guidance": "The research did not start: the guidance was not accepted (at most 4,000 characters of plain text). It is still in the form.",
  answered: "Answer recorded.",
  withdrawn: "Question withdrawn.",
  "withdrawn-unsent": "Question withdrawn, but its Telegram notice could not be queued. Run studio questions withdraw for it again in a terminal to finish.",
  confirmed: "Marked as checked. It now counts as confirmed by you until the confirmation expires.",
  "lesson-added": "Lesson recorded.",
  "lesson-removed": "Lesson removed.",
  "cost-added": "Cost added.",
  "cost-saved": "Cost saved as a new revision.",
  "cost-ended": "Cost ended.",
};
// The toasts that report a failure or a refusal: shown as errors (role alert, they stay until dismissed).
const ERROR_TOASTS = new Set(["product-lead-remote", "product-lead-brief", "product-lead-cap", "product-lead-login", "product-lead-user-allow", "product-lead-user-settings", "product-lead-failed", "product-lead-died", "product-lead-hooks-off", "product-lead-accept-stale", "product-lead-accept-failed", "research-daily-cap", "research-login", "research-mcp", "research-brief", "research-failed", "research-guidance", "withdrawn-unsent"]);
// What a failed Start planning, Stop or Accept said, per product, for the toast after the redirect: the command's
// own message (studio product start --json carries one for every failure), else the last line it printed; one
// line, control characters removed, the home folder as ~, at most 200 characters, escaped where it is shown.
// Kept FAILURE_MS, and shown only with the toast code it was recorded for.
const FAILURE_MS = 10 * 60_000;
const DIED_PREFIX = "The Product Lead session ended at once: ";
export function failureLine(r, out) {
  const last = (t) => String(t ?? "").split("\n").map((l) => l.trim()).filter(Boolean).at(-1) ?? "";
  let line = typeof out?.message === "string" && out.message.trim() ? out.message : r?.timedOut ? `it did not finish within ${PRODUCT_LEAD_TIMEOUT_MS / 1000} s` : last(r?.stderr) || last(r?.stdout);
  if (line.startsWith(DIED_PREFIX)) line = line.slice(DIED_PREFIX.length);
  const home = homedir();
  if (home && home.length > 1) line = line.split(home).join("~");
  return shown(line.replace(/\s+/g, " "), 200).trim();
}
// With the line: the toast's own sentence, then what the command said (shown apart, as code).
const WITH_LINE = { "product-lead-started-no-remote": "Start requested, without Remote Control (it is on by default, but something switches it off here). Why:", "product-lead-died": "The Product Lead did not start: its session ended as soon as it began. It printed:", "product-lead-failed": "The Product Lead command did not succeed:" };
// The fixed toast for each refusal code of `studio product start --json`; any other outcome is product-lead-failed.
const START_TOASTS = { died: "product-lead-died", "brief-template": "product-lead-brief", "brief-missing": "product-lead-brief", "brief-too-large": "product-lead-brief", cap: "product-lead-cap", running: "product-lead-running", "no-subscription": "product-lead-login", "user-allow": "product-lead-user-allow", "user-settings": "product-lead-user-settings", "hooks-off": "product-lead-hooks-off", "remote-unavailable": "product-lead-remote", "remote-at-startup": "product-lead-remote" };
const PRODUCT_LEAD_TIMEOUT_MS = 60_000;
// The fixed toast for each refusal code of `studio product research <name> --json`; any other outcome is research-failed.
const RESEARCH_TOASTS = { running: "research-running", "stopped-by-director": "research-stopped-by-director", "stalled-twice": "research-stalled-twice", "daily-cap": "research-daily-cap", "not-logged-in": "research-login", "mcp-missing": "research-mcp", "brief-template": "research-brief", "brief-uncommitted": "research-brief", "brief-too-large": "research-brief", "no-branch": "research-brief", "guidance-too-long": "research-guidance", "guidance-invalid": "research-guidance" };
// A product-lead-sessions read is reused this long, so quick reloads do not start a process each time.
const SESSIONS_CACHE_MS = 3_000;
const QREF = /^Q-[1-9][0-9]{0,8}$/;

// Old addresses: answered with 308, so a POST stays a POST (and still needs its CSRF token there).
const MOVED = { "/repos": "/health", "/recheck": MACHINE_RECHECK, "/repos/recheck": REPOS_RECHECK, "/design-system/": "/design-system" };
const REPO_PAGE = "/health/repos/";
const REPOS_FIX = "/health/repos/fix";
// The HTML pages a session started on the ts.net address may go on to (with the managed repositories' pages).
const REMOTE_PAGES = [HOME, "/health", "/health/machine", "/settings", "/questions", "/design-system", "/design-system/gallery", NEW_PRODUCT, "/architecture", "/lifecycle", "/products", RESEARCH_VIEW, RESEARCH_NEW, PRODUCT_DOCS_VIEW, LESSONS, COSTS];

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
  repoRecheckMs,
  codexHome,
  harnessStatus,
  spawnProcess = spawn,
  statusFreshMs,
  repoStatusFile = null,
  studioCommand = null,
  newProductTimeoutMs = NEW_PRODUCT_TIMEOUT_MS,
  newProductCooldownMs = NEW_PRODUCT_COOLDOWN_MS,
  // The Director's state folder: confirmations are read from it (verified reader) and the Director's
  // Console actions write to it (answers, withdrawals, confirmations). None: nothing shows as confirmed
  // and those actions refuse; there is no fallback to a default folder.
  stateDir = null,
  firstDelays = { machine: FIRST_MACHINE_MS, repos: FIRST_REPOS_MS },
  now = Date.now,
  // confirmRepoCheck from lib/confirm-cli.js; replaceable only so tests can give it a fake GitHub.
  repoConfirm = confirmRepoCheck,
  // The same for a whole settings page at once (confirmRepoChecks).
  repoConfirmMany = confirmRepoChecks,
  // How long one product-lead-sessions read is reused by the home and Products pages.
  sessionsCacheMs = SESSIONS_CACHE_MS,
  // Remote access: how long the stored settings are reused (at most 2 s; tests use 0), and the read-only
  // `tailscale status --json` reader (tests give a fake; null when Tailscale is missing).
  remoteCacheMs = 1000,
  liveStatus = readLiveStatus,
  // The Console service keeps its signed-in sessions and CSRF token in the state folder, so a restart does
  // not sign anyone out (console-session.js saveSessions: cookie hashes only, absolute expiry). Off: memory only.
  keepSessions = false,
  // Lessons: how long an Add or Remove waits for the store's lock (undefined: the director default; tests shorten it).
  lessonLockMs,
} = {}) {
  const stored = keepSessions && stateDir ? loadSessions(stateDir) : null;
  // The stored token is reused only while a stored session is still live (open pages of that session can
  // still post); with none left a fresh one is made.
  const csrf = stored && (stored.local.length || stored.remote.length) ? stored.csrf : randomBytes(32).toString("hex");
  const launchKey = randomBytes(24).toString("hex");
  const ticketOk = createTicketCheck(launchKey);
  // Local sessions: {h: SHA-256 of the cookie value, exp: absolute expiry}. Every session ends SESSION_MS
  // after it was minted, whatever happens in between.
  const sessions = stored?.local ?? [];
  // Remote sessions, each also bound to the Tailscale login, the device (stable node ID) and the `remote on`
  // time it was minted for.
  const remoteSessions = stored?.remote ?? [];
  const persistSessions = () => {
    if (!keepSessions || !stateDir) return;
    try {
      saveSessions(stateDir, { csrf, local: sessions, remote: remoteSessions });
    } catch (e) {
      console.error(`could not save the Console sessions (a restart will sign you out): ${e.message}`);
    }
  };
  // mintRemote REMOTE: a remote session for REMOTE's login and device. First drops every remote session that can
  // no longer sign anything in (expired, from an earlier `remote on`, another login, a device no longer listed),
  // then this device's oldest beyond its cap. Only valid sessions of listed devices remain, at most
  // MAX_DEVICE_SESSIONS each, so the store cannot be full; if it somehow is, nothing is minted (null).
  const mintRemote = (remote) => {
    const live = remoteSessions.filter((s) => current(s) && s.at === remote.at && s.login === remote.login && remote.ids.includes(s.id));
    const mine = live.filter((s) => s.id === remote.device.id);
    const drop = new Set(mine.slice(0, Math.max(0, mine.length - MAX_DEVICE_SESSIONS + 1)));
    const kept = live.filter((s) => !drop.has(s));
    if (kept.length >= MAX_SESSIONS) return null;
    remoteSessions.splice(0, remoteSessions.length, ...kept);
    return mint(remoteSessions, { login: remote.login, id: remote.device.id, at: remote.at });
  };
  const mint = (list, extra = {}) => {
    const sid = randomBytes(32).toString("hex");
    list.push({ h: sessionHash(sid), exp: Date.now() + SESSION_MS, ...extra });
    if (list.length > MAX_SESSIONS) list.shift();
    persistSessions();
    return sid;
  };
  const current = (s) => s.exp > Date.now();
  // The stored remote settings (null: remote access is off), read again at most every remoteCacheMs.
  const remoteSettings = createRemoteReader(stateDir, { cacheMs: remoteCacheMs, now: Date.now });
  // The last readable `tailscale status --json`, for the live device check (defence in depth: a device that
  // was removed, or whose address now belongs to another node, is refused). Unknown or older than
  // LIVE_FRESH_MS: only the stored list applies (doctor reports a device that changed).
  let live = null;
  const refreshLive = async () => {
    if (!remoteSettings()) return (live = null);
    let status = null;
    try {
      status = parseStatus(await liveStatus());
    } catch {
      status = null;
    }
    if (status) live = { at: Date.now(), status };
    return live;
  };
  const liveAllowed = (settings) => (live && Date.now() - live.at < LIVE_FRESH_MS ? liveCheck(settings, live.status) : undefined);
  let liveTimer = null;
  // Director confirmations, through the verified reader only (lib/confirmations.js loadValid).
  const verify = createConfirmationReader({ stateDir });
  // The menu's status summary: written only when a check finishes, read by every page (never runs anything).
  const board = createStatusBoard({ freshMs: statusFreshMs, verify });
  if (repoStatusFile) board.seedRepos(readCache(repoStatusFile));

  // studio ARGS...: resolves with {code, stdout, stderr, timedOut}; never rejects.
  // The child leads its own process group so a timeout kills everything it started.
  // input: text written to the child's stdin, which is then closed (otherwise stdin is not connected).
  const studio = (args, timeout, { input } = {}) =>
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
        child = spawnProcess(studioBin, args, { cwd, detached: true, stdio: [input === undefined ? "ignore" : "pipe", "pipe", "pipe"] });
      } catch {
        return done({ code: -1, stdout: "", stderr: "", timedOut: false });
      }
      if (input !== undefined) {
        // A child that exits without reading gives EPIPE here; its exit code says what happened.
        child.stdin.on("error", () => {});
        child.stdin.end(input);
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

  // The background checks (health-refresh.js): the last result of each kind stays in memory, pages render
  // from it at once, and each runs again every interval (from the settings, see applyRows). Single flight:
  // a re-check while one runs joins it. Timers start only with server.startBackground() (the Console does
  // that when it starts listening) and are unref'd.
  const doctorRun = async () => {
    const r = await studio(["doctor", "--json"], DOCTOR_TIMEOUT_MS);
    let value = null;
    try {
      const parsed = JSON.parse(r.stdout);
      if (parsed && Array.isArray(parsed.checks)) value = parsed;
    } catch {
      // value stays null
    }
    return { value, error: value ? "" : doctorFailure(r.timedOut), timedOut: Boolean(r.timedOut) };
  };
  const reposRun = repoCheckRun(studio);
  const repoFix = repoFixRun(studio);
  const machineCheck = createRefresher({
    run: doctorRun,
    intervalMs: intervalMinutes("machine", "") * MINUTE,
    firstDelayMs: firstDelays.machine,
    onStart: () => board.setRunning("machine", true),
    onFinish: (snap) => {
      board.setRunning("machine", false);
      if (snap.failure) board.recordMachine(null, snap.failure.at, snap.failure.error);
      else board.recordMachine(snap.result, snap.at);
    },
  });
  const repoCheck = createRefresher({
    // The list may have changed in a terminal (studio repo add/remove): read it again after every check.
    run: async () => {
      const out = await reposRun();
      await refreshManaged();
      return out;
    },
    intervalMs: intervalMinutes("repos", "") * MINUTE,
    firstDelayMs: firstDelays.repos,
    minGapMs: repoRecheckMs ?? RECHECK_GAP_MS, // at most one manual check a minute: GitHub's rate limit is shared
    onStart: () => board.setRunning("repos", true),
    onFinish: (snap) => {
      board.setRunning("repos", false);
      if (snap.failure) board.recordRepos(null, snap.failure.at, snap.failure.error);
      else board.recordRepos(snap.result, snap.at);
    },
  });
  // A result counts as current for two intervals: one missed run shows it as out of date.
  const applyFresh = () => {
    if (statusFreshMs !== undefined) return;
    board.setFresh("machine", 2 * machineCheck.interval());
    board.setFresh("repos", 2 * repoCheck.interval());
  };
  applyFresh();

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
  // The default currency of a new cost (STUDIO_CURRENCY), from the same settings read; "" until one succeeds.
  let costCurrency = "";
  const applyRows = (rows) => {
    const row = rows.find((r) => r && r.key === "STUDIO_REPOS");
    board.setManaged(row && typeof row.value === "string" ? parseRepoList(row.value).repos : []);
    // The background intervals (minutes, within fixed bounds; anything else is the default).
    const minutes = (key) => {
      const r = rows.find((x) => x && x.key === key);
      return r && typeof r.value === "string" ? r.value : "";
    };
    costCurrency = minutes("STUDIO_CURRENCY");
    machineCheck.setInterval(intervalMinutes("machine", minutes("STUDIO_HEALTH_MACHINE_MINUTES")) * MINUTE);
    repoCheck.setInterval(intervalMinutes("repos", minutes("STUDIO_HEALTH_REPOS_MINUTES")) * MINUTE);
    applyFresh();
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

  // ctx: what every signed-in page needs. Only fixed toast codes are honoured. `needs` is the menu's
  // "Needs you" count: open questions (read in-process from the question store, never a process) and the
  // Product Lead sessions waiting for input as of the last session read (the home and Products pages).
  async function context(url) {
    const code = url ? url.searchParams.get("done") : null;
    let message = code && Object.hasOwn(TOASTS, code) ? TOASTS[code] : "";
    const name = url?.searchParams.get("product") ?? "";
    const f = message && (ERROR_TOASTS.has(code) || code === "product-lead-started-no-remote") && NAME_RE.test(name) ? failures.get(name) : undefined;
    let detail = "";
    if (f && f.code === code && f.line && Date.now() - f.at < FAILURE_MS) {
      message = WITH_LINE[code] ?? `${message} It said:`;
      detail = f.line;
    }
    // The session limit is shown on the product's card (products route), not as a toast, when its record is fresh.
    if (code === "product-lead-cap" && f && f.code === code && Date.now() - f.at < FAILURE_MS) {
      message = "";
      detail = "";
    }
    return { csrf, harness: await harness(), cli: cli(), repoCommand, status: board.view(), needs: needs(), toast: message, toastDetail: detail, toastKind: message && ERROR_TOASTS.has(code) ? "error" : "success" };
  }
  // What the last failed Product Lead action said, per product (productLeadAction writes it).
  const failures = new Map();
  // diedLines: product -> what a session that ended at once printed (the last start's own line, while fresh), for
  // the card's "ended" state.
  const diedLines = () => new Map([...failures].filter(([, f]) => f.code === "product-lead-died" && f.line && Date.now() - f.at < FAILURE_MS).map(([n, f]) => [n, f.line]));

  // readQuestions: every question with its status (lib/director.js state, what `studio questions --json`
  // prints), or null without a state folder or when the store cannot be read.
  const readQuestions = () => {
    if (!stateDir) return null;
    try {
      const list = questionState(stateDir, stamp());
      return Array.isArray(list) ? list : null;
    } catch {
      return null;
    }
  };
  let productLeadsWaiting = null; // from the last `studio product sessions --json` that could be read
  const needs = () => {
    const list = readQuestions();
    return { questions: list ? openQuestions(list).length : null, productLeads: productLeadsWaiting };
  };

  // cookieValues: every NAME value in the Cookie header (at most MAX_SESSION_COOKIES). A page on
  // another loopback port can set a second, shadow studio_session cookie (cookies ignore the port) that the
  // browser may send first; trying each value keeps that from signing the Director out.
  function cookieValues(req, name = COOKIE) {
    const out = [];
    for (const part of String(req.headers.cookie ?? "").split(";")) {
      const i = part.indexOf("=");
      if (i > 0 && part.slice(0, i).trim() === name) {
        const v = part.slice(i + 1).trim();
        if (v) out.push(v);
        if (out.length >= MAX_SESSION_COOKIES) break;
      }
    }
    return out;
  }

  function authenticated(req) {
    let ok = false;
    for (const given of cookieValues(req)) {
      const h = sessionHash(given);
      for (const s of sessions) if (safeEqual(h, s.h) && current(s)) ok = true; // no early exit
    }
    return ok;
  }

  // remoteAuthenticated REQ WHO: a __Host- session cookie minted for this same login and device, under the same
  // `remote on` (its stored time): turning remote access off and on again ends every earlier remote session.
  function remoteAuthenticated(req, who) {
    let ok = false;
    for (const given of cookieValues(req, REMOTE_COOKIE)) {
      const h = sessionHash(given);
      for (const s of remoteSessions) if (safeEqual(h, s.h) && current(s) && s.login === who.login && s.id === who.device.id && s.at === who.at) ok = true; // no early exit
    }
    return ok;
  }

  const server = createHttpServer(async (req, res) => {
    // A remote session minted by this request (GET / only) goes out with whatever it answers.
    let mintedCookie = "";
    const send = (status, type, body, extra = {}) => {
      res.writeHead(status, { ...HEADERS, "Content-Type": type, ...(mintedCookie ? { "Set-Cookie": mintedCookie } : {}), ...extra });
      res.end(body);
    };
    const text = (status, msg, extra) => send(status, "text/plain; charset=utf-8", `${msg}\n`, extra);
    const page = async (status, title, msg, extra) => html(status, statusPage(title, msg, await context()), extra);
    const FORBIDDEN = ["Request refused", "This request did not come from a Console page. Go back to Needs you and try again."];
    // Every signed-in page (whatever its status, so the menu works from an error page too) names the speculation rules (a pure enhancement: browsers without them ignore the header).
    let signedIn = false;
    const html = (status, body, extra) =>
      send(status, "text/html; charset=utf-8", body, signedIn && req.method === "GET" ? { "Speculation-Rules": `"${SPECULATION_PATH}"`, ...extra } : extra);
    try {
      const port = server.address().port;
      const hosts = [`127.0.0.1:${port}`, `localhost:${port}`];
      const host = req.headers.host ?? "";
      // remote: who this ts.net request is ({name, login, device}), or null for the local address.
      let remote = null;
      if (hosts.includes(host)) {
        // A real local browser never sends forwarding or Tailscale headers. A request that has one came through a
        // proxy such as Tailscale Serve with a forged local Host (Serve picks its handler by TLS name and passes
        // Host through): it is not local, so it gets the same 421 as any unknown Host.
        if (Object.keys(req.headers).some((h) => h.startsWith("x-forwarded-") || h.startsWith("tailscale-") || h === "forwarded")) return text(421, "Misdirected request");
      } else {
        const settings = remoteSettings();
        if (!settings || settings.port !== port || !isRemoteHost(host, settings.name)) return text(421, "Misdirected request");
        const who = remoteIdentity(req.headers, settings, { allowed: liveAllowed(settings) });
        if (!who) return html(403, remoteRefusedPage());
        remote = { name: settings.name, login: who.login, device: who.device, at: settings.at, ids: settings.devices.map((d) => d.id) };
      }
      // The Origin a POST from this Console's own pages carries: the request's own address, nothing else.
      const ownOrigin = remote ? `https://${remote.name}` : `http://${host}`;
      const url = new URL(req.url, `http://${hosts[0]}`);
      // The launch key, tickets and the identify challenge are for this machine only.
      if (remote && (url.pathname === "/console/identify" || url.searchParams.has("k") || url.searchParams.has("t"))) return text(403, "Forbidden");

      if (req.method === "GET" && Object.hasOwn(STATIC, url.pathname)) {
        const [file, type] = STATIC[url.pathname];
        // Fonts: the whole file every time (no Range support, so no partial answers), only to this origin's
        // pages (CORP), and the Console's cache policy (no-store): the URLs carry no version.
        const extra = type === WOFF2 ? { "Cross-Origin-Resource-Policy": "same-origin" } : {};
        return send(200, type, await readFile(join(HERE, file)), extra);
      }

      // The rules for the menu's prefetch: public like the other static files (they list page addresses only).
      if (req.method === "GET" && url.pathname === SPECULATION_PATH) return send(200, SPECULATION_TYPE, SPECULATION_RULES);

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
        const sid = mint(sessions);
        const to = Object.hasOwn(SIGNED_IN, url.pathname.slice(1)) ? url.pathname.slice(1) : "home";
        return send(303, "text/plain; charset=utf-8", "", {
          Location: `/console/signed-in?to=${to}`,
          "Set-Cookie": `${COOKIE}=${sid}; HttpOnly; SameSite=Strict; Path=/`,
        });
      }
      // The hop after signing in: no credential in this address; moves on to a fixed page.
      if (url.pathname === "/console/signed-in") {
        if (req.method !== "GET") return text(405, "Method not allowed", { Allow: "GET" });
        const to = url.searchParams.get("to");
        return html(200, signedInPage(SIGNED_IN[Object.hasOwn(SIGNED_IN, to ?? "") ? to : "home"]));
      }
      if (remote) {
        if (!remoteAuthenticated(req, remote)) {
          // The identity and device check above passed; only the session is missing (a restart onto a new
          // store, 7 days, a reopened tab, a link from another app). Any top-level page load starts it
          // (mayMintRemote: never a prefetch, a subresource or a POST).
          if (managedLoad) await managedLoad; // repository pages are known pages once the list is read
          const to = remotePage(url);
          if (!mayMintRemote(req, to)) return html(401, remoteSignInPage({ back: req.method === "POST" ? DRAFT_FORMS[url.pathname] : "" }));
          const sid = mintRemote(remote);
          if (!sid) return html(503, remoteSignInPage({ full: true }));
          mintedCookie = `${REMOTE_COOKIE}=${sid}; Secure; HttpOnly; SameSite=Strict; Path=/`;
          // Typed, bookmarked or from this Console (Sec-Fetch-Site none, same-origin or missing) on a known page
          // with only checked query keys: served at once, as before. Otherwise (cross-site or same-site, or not a known page) a hop page with
          // no Console content moves on to the page rebuilt from validated parts: a SameSite=Strict cookie is
          // not sent along a redirect chain a cross-site navigation started (a 303 would mint again and loop),
          // but it is on the next navigation, which this origin's own page starts.
          // Served at once only when the address asked for is exactly the rebuilt one (no dropped notice or key).
          if (to === null || to !== url.pathname + url.search || !navigationSite(req)) return html(200, remoteSessionPage(to ?? HOME));
        }
      } else if (!authenticated(req)) return html(401, unauthorizedPage({ cli: cli() }, req.method === "POST" ? DRAFT_FORMS[url.pathname] : ""));
      signedIn = true;
      const fromConsole = () => sameOrigin(req, ownOrigin, Boolean(remote));
      // A prefetch or prerender (Sec-Purpose, Purpose) is served only for the pages above, without a query:
      // nothing else runs, redirects or changes anything because a browser guessed. A refusal is not a
      // success, so the browser drops it and the real navigation asks again. The same for a remote session:
      // its identity and allowlist were checked above, and nothing here mints or renews its cookie.
      if (req.method === "GET" && (req.headers["sec-purpose"] !== undefined || req.headers.purpose !== undefined) && (url.search !== "" || !SPECULATIVE_PAGES.includes(url.pathname))) {
        return text(503, "Not available to speculative loading");
      }
      if (url.pathname === "/architecture") return architecture(req, url, html, text);
      if (url.pathname === "/lifecycle") return lifecycle(req, url, html, text, "lifecycle");
      if (url.pathname === "/products") return lifecycle(req, url, html, text, "products");
      // The old /lifecycle/planner/* and /products/planner/* names are the same routes (one code path, so the same checks).
      const productLeadPath = Object.hasOwn(PRODUCT_LEAD_OLD, url.pathname) ? PRODUCT_LEAD_OLD[url.pathname] : url.pathname;
      if (productLeadPath === PRODUCT_LEAD_START || productLeadPath === PRODUCT_LEAD_STOP || productLeadPath === PRODUCT_LEAD_ACCEPT) return productLeadAction(req, res, { pathname: productLeadPath }, { send, text, page, fromConsole, remote, forbidden: FORBIDDEN });
      if (url.pathname === RESEARCH_VIEW) return researchPageRoute(req, url, html, text, page);
      if (url.pathname === RESEARCH_NEW) return researchNewRoute(req, url, html, text, page);
      if (url.pathname === PRODUCT_DOCS_VIEW) return productDocsRoute(req, url, html, text, page);
      if (url.pathname === RESEARCH_START) return researchAction(req, res, url, { send, html, text, page, fromConsole, forbidden: FORBIDDEN });
      if (Object.hasOwn(MOVED, url.pathname)) {
        // The cross-site checks come first, so an old address answers a cross-site request with 403 as before.
        if (req.method === "POST" ? !fromConsole() : !navigationSite(req)) return await page(403, ...FORBIDDEN);
        return send(308, "text/plain; charset=utf-8", "", { Location: MOVED[url.pathname] });
      }
      if (managedLoad) await managedLoad;

      const known = {
        "/": "GET", // HOME
        "/health": "GET",
        "/health/machine": "GET",
        "/health/status": "GET", // STATUS_PATH
        "/health/machine/recheck": "POST",
        "/health/repos/recheck": "POST",
        [REPOS_FIX]: "POST",
        "/settings": "GET, POST",
        "/questions": "GET",
        "/questions/answer": "POST",
        "/questions/withdraw": "POST",
        "/lessons": "GET", // LESSONS
        "/lessons/add": "POST", // LESSONS_ADD
        "/lessons/remove": "POST", // LESSONS_REMOVE
        "/costs": "GET", // COSTS
        "/costs/add": "POST", // COSTS_ADD
        "/costs/edit": "POST", // COSTS_EDIT
        "/costs/end": "POST", // COSTS_END
        "/repos/confirm": "POST",
        "/repos/confirm-group": "POST",
        "/design-system": "GET",
        "/design-system/gallery": "GET",
        "/products/new": "GET, POST",
        "/products/created": "GET",
      };
      // A repository page exists only for a managed repository, matched exactly (no decoding, no trimming).
      const repo = url.pathname.startsWith(REPO_PAGE) && !Object.hasOwn(known, url.pathname) ? url.pathname.slice(REPO_PAGE.length) : null;
      const allowed = repo !== null ? (board.isManaged(repo) ? "GET" : undefined) : Object.hasOwn(known, url.pathname) ? known[url.pathname] : undefined;
      if (!allowed) return await page(404, "Not found", "There is no Studio Console page at this address.");
      if (!allowed.split(", ").includes(req.method)) return await page(405, "Method not allowed", "This page cannot be used that way.", { Allow: allowed });

      if (req.method === "GET") {
        if (!navigationSite(req)) return await page(403, ...FORBIDDEN);
        if (url.pathname === "/design-system/gallery") return send(200, "text/html; charset=utf-8", await readFile(GALLERY), { "Content-Security-Policy": GALLERY_CSP });
        const filter = parseFilter(url.searchParams.get("status"), repo !== null ? REPO_FILTERS : undefined);
        if (repo !== null) return repoView(html, url, repo, filter);
        if (url.pathname === "/health/machine") return machine(html, url, filter);
        if (url.pathname === STATUS_PATH) return sendJson(send, 200, statusJson());
        const ctx = await context(url);
        if (url.pathname === HOME) return home(html, ctx);
        if (url.pathname === "/health") return html(200, overviewPage(ctx.status, ctx, { throttled: url.searchParams.get("notice") === "throttled", waiting: waitingKinds() }));
        if (url.pathname === "/questions") return questions(html, ctx);
        if (url.pathname === LESSONS) return lessonsView(html, ctx, { filter: parseLessonFilter((k) => url.searchParams.get(k)), added: url.searchParams.get("done") === "lesson-added" });
        if (url.pathname === COSTS) return costsView(html, ctx, { filter: parseCostFilter((k) => url.searchParams.get(k)) });
        if (url.pathname === "/design-system") return html(200, designSystemPage(ctx, vendored));
        if (url.pathname === NEW_PRODUCT) return newProduct(html, ctx);
        // The old result page: its address (a tab opened before an update) goes on to the product's card.
        if (url.pathname === CREATED) return send(303, "text/plain; charset=utf-8", "", { Location: createdLocation(url.searchParams.get("r")) });
        return settings(html, ctx);
      }

      // POST: same-origin, bounded body, CSRF token.
      // A refused POST from a form that keeps a draft says the text is saved and links back (savedNote).
      const refused = async () => html(403, statusPage(FORBIDDEN[0], FORBIDDEN[1], await context(), savedNote(DRAFT_FORMS[url.pathname])));
      if (!fromConsole()) return await refused();
      const form = await readForm(req, res, send, url.pathname === NEW_PRODUCT ? NEW_PRODUCT_MAX_BODY : url.pathname === LESSONS_ADD ? LESSON_MAX_BODY : url.pathname === "/questions/answer" ? ANSWER_MAX_BODY : MAX_BODY);
      if (!form) return;
      if (!safeEqual(form.get("csrf"), csrf)) return await refused();
      if (url.pathname === NEW_PRODUCT) return createProduct(html, send, form);
      // A re-check started by app.js asks for JSON and updates the page in place; a plain form gets a redirect.
      const json = req.headers.accept === "application/json";
      const fromOverview = form.get("from") === "overview";
      if (url.pathname === "/questions/answer") return await answerQuestion(html, send, form, remote);
      if (url.pathname === "/questions/withdraw") return await withdrawQuestion(html, send, form, remote);
      if (url.pathname === LESSONS_ADD) return await addLessonRoute(html, send, form, remote);
      if (url.pathname === LESSONS_REMOVE) return await removeLessonRoute(html, send, form, remote);
      if (url.pathname === COSTS_ADD || url.pathname === COSTS_EDIT || url.pathname === COSTS_END) return await costRoute(url.pathname, html, send, form, remote);
      if (url.pathname === "/repos/confirm") return await confirmCheck(html, send, form, remote);
      if (url.pathname === "/repos/confirm-group") return await confirmGroup(html, send, form, remote);
      if (url.pathname === MACHINE_RECHECK) {
        const filter = parseFilter(form.get("status"));
        const [snap] = await Promise.all([machineCheck.refresh({ manual: true }), board.known() ? null : refreshManaged()]);
        if (json) return machineJson(send, snap, filter);
        const done = snap.failure ? "" : "done=checked";
        const query = [done, filter && !fromOverview ? `status=${filter}` : ""].filter(Boolean).join("&");
        return send(303, "text/plain; charset=utf-8", "", { Location: `${fromOverview ? "/health" : "/health/machine"}${query ? `?${query}` : ""}` });
      }
      if (url.pathname === REPOS_FIX) {
        // "Fix now": the same function as the periodic run, for one managed repository and one check of the
        // fixed list; then a re-check (it joins a running one), so the page shows the pull request.
        const target = board.isManaged(form.get("repo")) ? form.get("repo") : null;
        const check = form.get("check");
        if (!target || !FIXABLE_CHECKS.includes(check)) return await page(400, "Cannot fix this", "This repository is not managed, or this check does not fix itself.");
        const fixed = await repoFix(target, check);
        await repoCheck.refresh({ manual: true });
        // The re-check above is throttled (one a minute) or may have started before the fix: fold the pull
        // request the fix opened into the kept report, so the page shows it at once.
        repoCheck.patch((report) => withFix(report, target, fixed.actions));
        return send(303, "text/plain; charset=utf-8", "", { Location: `${repoHref(target)}?${fixed.ok ? "done=checked" : `notice=${fixed.code}`}` });
      }
      if (url.pathname === REPOS_RECHECK) {
        const filter = parseFilter(form.get("status"), REPO_FILTERS);
        const target = board.isManaged(form.get("repo")) ? form.get("repo") : null;
        if (json && !target) return sendJson(send, 400, { ok: false, message: "This repository is not managed." });
        // Joins a run in progress; at most one manual run a minute. A throttled re-check reads no settings,
        // unless the list is still unknown (a run reads them itself).
        const result = await repoCheck.refresh({ manual: true });
        if (result.throttled && !board.known()) await refreshManaged();
        if (json) return reposJson(send, result, target, filter);
        const where = target && !fromOverview ? repoHref(target) : "/health";
        const code = result.throttled ? "notice=throttled" : result.failure ? "" : "done=checked";
        const query = [code, filter && where !== "/health" ? `status=${filter}` : ""].filter(Boolean).join("&");
        return send(303, "text/plain; charset=utf-8", "", { Location: `${where}${query ? `?${query}` : ""}` });
      }
      return changeSetting(html, form, await context());
    } catch (err) {
      console.error("dashboard error:", err && err.message);
      if (!res.headersSent) send(500, "text/plain; charset=utf-8", "Internal error\n");
      else res.end();
    }
  });
  server.on("listening", loadManaged);
  // startBackground: the background checks (the Console calls it once it listens); stopped on close.
  server.startBackground = () => {
    machineCheck.start();
    repoCheck.start();
    if (!liveTimer) {
      refreshLive();
      liveTimer = setInterval(refreshLive, LIVE_STATUS_MS);
      liveTimer.unref();
    }
  };
  server.on("close", () => {
    machineCheck.stop();
    repoCheck.stop();
    if (liveTimer) clearInterval(liveTimer);
    liveTimer = null;
  });
  // The live device check, run now (tests; the background runs it every LIVE_STATUS_MS).
  server.remoteLive = { refresh: refreshLive };
  // warmup: one doctor run now (single flight with the background run).
  server.warmup = () => machineCheck.refresh();
  server.health = { machine: machineCheck, repos: repoCheck };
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

  // sameOrigin REQ ORIGIN REMOTE: a POST from one of this Console's own pages at the request's own address:
  // Origin exactly ORIGIN (http://<Host> locally, https://<stored name> remotely; a page on the other local
  // spelling, 127.0.0.1 or localhost, does not count) and Sec-Fetch-Site same-origin (locally it may be
  // missing, for older browsers; remotely it must be there).
  function sameOrigin(req, origin, remote) {
    const site = req.headers["sec-fetch-site"];
    if (remote ? site !== "same-origin" : site !== undefined && site !== "same-origin") return false;
    return req.headers.origin === origin;
  }

  // mayMintRemote REQ TO: a remote request that passed the identity and device check may start a session
  // on a top-level page load (TO: remotePage of its URL, or null): a GET that is not a prefetch or prerender,
  // with Sec-Fetch-Mode navigate and Sec-Fetch-Dest document. Any Sec-Fetch-Site, cross-site included: every GET
  // handler only reads (the GETs that act, the key, ticket and identify, are refused on the ts.net address
  // before this), a cross-site page can already make the browser load any Console address, and it cannot read
  // the answer (no CORS; frame-ancestors keeps it out of other sites' frames). A browser that sends no fetch
  // metadata (older Safari) starts one only on a known page asked for as HTML: never a static file, JSON or
  // anything a page fetches.
  function mayMintRemote(req, to) {
    if (req.method !== "GET") return false;
    if (req.headers["sec-purpose"] !== undefined || req.headers.purpose !== undefined) return false;
    const mode = req.headers["sec-fetch-mode"];
    const dest = req.headers["sec-fetch-dest"];
    if (mode === undefined && dest === undefined) return to !== null && /(^|[\s,])text\/html(;|,|$)/.test(String(req.headers.accept ?? ""));
    return mode === "navigate" && dest === "document";
  }

  // remotePage URL: the page URL asks for, rebuilt from validated parts, where a session started on the
  // ts.net address goes on to: a known HTML page (a managed repository's page matched exactly) and only the
  // query keys that page reads, with known values (status: the fixed filters; tour=1). One-shot notices
  // (done, notice) and the created-product token are dropped. null when URL is not a known page.
  function remotePage(url) {
    const path = url.pathname;
    const repo = path.startsWith(REPO_PAGE) ? path.slice(REPO_PAGE.length) : null;
    if (repo !== null ? !board.isManaged(repo) : !REMOTE_PAGES.includes(path)) return null;
    const q = new URLSearchParams();
    if (repo !== null || path === "/health/machine") {
      const filter = parseFilter(url.searchParams.get("status"), repo !== null ? REPO_FILTERS : undefined);
      if (filter) q.set("status", filter);
    }
    if (path === "/architecture" && url.searchParams.get("tour") === "1") q.set("tour", "1");
    if (path === LESSONS) for (const [k, v] of new URLSearchParams(filterQuery(parseLessonFilter((k) => url.searchParams.get(k))))) q.set(k, v);
    if (path === COSTS) for (const [k, v] of new URLSearchParams(costQuery(parseCostFilter((k) => url.searchParams.get(k))))) q.set(k, v);
    // A product's research and documents: the product (and document, repository) they show, validated the way their
    // routes read them, so a link opened from the phone lands on that page.
    // Without a valid one they would only answer 400: the Products page instead.
    if (path === RESEARCH_VIEW || path === RESEARCH_NEW) {
      const name = url.searchParams.get("name");
      const version = path === RESEARCH_VIEW ? url.searchParams.get("version") : null;
      const v = typeof version === "string" && VERSION_RE.test(version) ? `&version=${version}` : "";
      return typeof name === "string" && NAME_RE.test(name) && !name.includes("--") ? `${path}?name=${encodeURIComponent(name)}${v}` : "/products";
    }
    if (path === PRODUCT_DOCS_VIEW) {
      const want = docsRequest(url);
      return want ? docHref(want.name, want.id, want.repo) : "/products";
    }
    const query = q.toString();
    return `${path}${query ? `?${query}` : ""}`;
  }

  // ---------- New product (brief-form.js) ----------
  // One creation at a time across the server, and none for a while after one: studio product new fetches,
  // adds a worktree and may run the product generator. The look comes from `studio product looks --json`
  // (read-only), single-flight like the product list.
  let looksFlight = null;
  const looksRun = () =>
    (looksFlight ??= studio(["product", "looks", "--json"], PRODUCTS_TIMEOUT_MS).finally(() => {
      looksFlight = null;
    }));
  let creating = false;
  let lastCreation = 0;
  const created = new Map(); // token -> { name, worktree, at }
  const createdResult = (token) => {
    for (const [k, v] of created) if (Date.now() - v.at > CREATED_MS) created.delete(k);
    return typeof token === "string" && /^[0-9a-f]{32}$/.test(token) ? created.get(token) ?? null : null;
  };

  // createdLocation: after a create (POST-redirect-GET), the Products page with that product's card in view and a
  // one-time token that makes the card say it was created (and clear the form's draft). No valid token: the page.
  const createdLocation = (token) => {
    const r = createdResult(token);
    return r ? `/products?created=${token}#product-${r.name}` : "/products";
  };

  async function newProduct(html, ctx) {
    const looks = readLooks(await looksRun());
    return html(looks.state === "error" ? 502 : 200, newProductPage(ctx, { looks }));
  }

  async function createProduct(html, send, form) {
    const ctx = await context();
    const values = formValues(form);
    const busy = (status, message, extra) => looksRun().then((r) => html(status, newProductPage(ctx, { looks: readLooks(r), values, failure: { message, output: "", commands: [] } }), extra));
    if (creating) return busy(409, "Another product is being created right now. Wait until it is finished, then try again.");
    const wait = lastCreation + newProductCooldownMs - Date.now();
    if (lastCreation && wait > 0) return busy(429, `A product was created a moment ago. Wait ${Math.ceil(wait / 1000)} seconds before you create another.`, { "Retry-After": String(Math.ceil(wait / 1000)) });
    creating = true;
    try {
      const looks = readLooks(await looksRun());
      if (looks.state !== "ok") return html(looks.state === "error" ? 502 : 200, newProductPage(ctx, { looks, values }));
      const checked = checkForm(values, looks);
      if (checked.errors.length) return html(422, newProductPage(ctx, { looks, values, errors: checked.errors }));
      const r = await studio(newArgs(checked), newProductTimeoutMs, { input: JSON.stringify(checked.brief) });
      if (r.code === 0 || r.timedOut) lastCreation = Date.now();
      if (r.code !== 0) {
        const f = failureFrom(r);
        return html(r.timedOut ? 504 : 422, newProductPage(ctx, { looks, values, failure: { ...f, commands: failureCommands(ctx, checked, r.timedOut) } }));
      }
      const token = randomBytes(16).toString("hex");
      created.set(token, { name: checked.name, worktree: createdFrom(checked.name, r.stdout), at: Date.now() });
      while (created.size > MAX_CREATED) created.delete(created.keys().next().value);
      return send(303, "text/plain; charset=utf-8", "", { Location: createdLocation(token) });
    } finally {
      creating = false;
    }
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

  // drifted LIST: Map of the open approval questions that drifted after they were asked -> why ("files",
  // "commits"; read from `studio product list --json`, which recomputes it), so the question cards can warn. It runs
  // only when an open question carries an approval binding; otherwise an empty map without running anything.
  async function drifted(list) {
    return (await questionFacts(list)).drifted;
  }

  // questionFacts LIST -> { drifted, products }: drifted as above; products: Map of the products whose questions get
  // a "Read the brief" link -> their repository (owner/name, "" when not known). Those with a Product Lead record
  // (read in-process), and, when the product list runs anyway for drifted, every product it lists. It never runs
  // the product list only for the links.
  async function questionFacts(list) {
    const products = docProducts();
    if (!Array.isArray(list) || !list.some((q) => q && q.status === "open" && q.approval !== undefined)) return { drifted: new Map(), products };
    const result = await productList();
    const r = readProducts(result);
    if (r.state === "ok") for (const p of r.products) if (!products.has(p.name) || !products.get(p.name)) products.set(p.name, r.repo);
    return { drifted: readDrifted(result), products };
  }

  // lifecycle: the read-only Product lifecycle page (which = "lifecycle": explanation, diagram, stages) and the
  // Products page (which = "products": the products from `studio product list --json`, read-only; git runs
  // inside it, never a shell), both rendered from the model file on every request. If the product list cannot
  // be read, the Products page still renders with a short notice. Only the Products page reads sessions.
  async function lifecycle(req, url, html, text, which) {
    if (req.method !== "GET") return text(405, "Method not allowed", { Allow: "GET" });
    const site = req.headers["sec-fetch-site"];
    if (site !== undefined && site !== "same-origin" && site !== "none") return text(403, "Forbidden");
    // The Product lifecycle page used to hold the products (and the toast of a Product Lead action): an old address
    // with a one-shot toast goes on to the page that has them now. (A #products, #planner- or #product-lead- fragment is moved
    // by the page itself: the server never sees it.)
    if (which === "lifecycle" && url.searchParams.has("done")) return text(303, "", { Location: `/products${url.search}` });
    const ctx = await context(url);
    const title = which === "products" ? "Products" : "Product lifecycle";
    const unavailable = () =>
      html(502, errorPage(`${title} unavailable`, "Could not read lifecycle/model.json, or it does not pass its schema.", ctx, { command: `cd ${shellQuote(cwd)} && npm run lifecycle:check`, retry: `/${which}`, current: which }));
    let model;
    try {
      model = JSON.parse(await readFile(lifecycleFile, "utf8"));
    } catch {
      return unavailable();
    }
    if (validateLifecycle(model).length > 0) return unavailable();
    if (which === "lifecycle") return html(200, lifecyclePage(model, { ...ctx, needs: needs() }));
    const [list, sessionList] = await Promise.all([productList(), productLeadSessions()]);
    const products = readProducts(list);
    // A product created a moment ago (the token of its create): its card says so, once. (The Products page is never
    // prefetched, so only a real page load uses the token up.)
    const token = url.searchParams.get("created");
    const made = createdResult(token);
    if (made) created.delete(token);
    // Each product's research state, read from the state folder in-process (small files, no command).
    const research = stateDir && products.state === "ok" ? readResearch(stateDir, products.products.map((p) => p.name)) : null;
    // What each product costs: a read of the ledger only (no approval sync, nothing written on a GET).
    const costs = stateDir && products.state === "ok" ? readProductCosts(stateDir, readQuestions(), localDay(stamp())) : null;
    // The menu's count after this read, not the one from before it.
    // Research started a moment ago from the Start research page: that product's card clears its guidance draft.
    const startedName = url.searchParams.get("done") === "research-started" ? url.searchParams.get("product") : null;
    const researchStarted = typeof startedName === "string" && NAME_RE.test(startedName) && !startedName.includes("--") ? startedName : undefined;
    // Start refused at the session limit a moment ago: the card of that product says what runs and where to go.
    const capName = url.searchParams.get("done") === "product-lead-cap" ? url.searchParams.get("product") : null;
    const cap = typeof capName === "string" && NAME_RE.test(capName) ? failures.get(capName) : undefined;
    const limit = cap && cap.code === "product-lead-cap" && Date.now() - cap.at < FAILURE_MS
      ? { name: capName, max: cap.max, line: cap.line, running: (readSessionList(sessionList) ?? []).filter((x) => x.state !== "ended" && x.name !== capName).map((x) => x.name) }
      : null;
    return html(200, productsPage(model, products, { ...ctx, ...(limit ? { limit } : {}), ...(researchStarted ? { researchStarted } : {}), needs: needs(), leads: readLeads(sessionList), died: diedLines(), webUse: readWebUse(sessionList), remoteNotes: readRemoteNotes(sessionList), ...(made ? { createdName: made.name } : {}), ...(costs ? { costs } : {}), ...(research ? { research } : {}) }, readSessions(sessionList), readGuards(sessionList), readRemoteControl(sessionList)));
  }

  // docProducts: the products with a Product Lead record (the Product Lead asks their questions) -> the repository it
  // was started for ("" when its record cannot be read), from the state folder in-process: no command runs for it.
  const docProducts = () => {
    const out = new Map();
    for (const name of knownProductNames([], stateDir)) {
      let repo = "";
      try {
        repo = readTarget(stateDir, name)?.repo ?? "";
      } catch {
        repo = ""; // an unreadable record names no repository
      }
      out.set(name, typeof repo === "string" ? repo : "");
    }
    return out;
  };

  // productDocsRoute: GET /products/docs?name=<product>[&doc=<id>]: one of the product's documents, read by
  // `studio product docs <name> <id> --json` (an argument list, never a shell; read-only) and rendered escaped.
  async function productDocsRoute(req, url, html, text, page) {
    if (req.method !== "GET") return text(405, "Method not allowed", { Allow: "GET" });
    const site = req.headers["sec-fetch-site"];
    if (site !== undefined && site !== "same-origin" && site !== "none") return text(403, "Forbidden");
    const want = docsRequest(url);
    if (!want) return await page(400, "Not a product document", "That is not a product name or one of its documents.");
    const ctx = await context(url);
    const r = readDocsResult(await studio(["product", "docs", want.name, want.id, ...(want.repo ? ["--repo", want.repo] : []), "--json"], PRODUCTS_TIMEOUT_MS));
    return html(200, productDocsPage(want.name, want.id, r, { ...ctx, needs: needs() }, want.repo));
  }

  // researchPageRoute: GET /products/research?name=<product>: the stored research, rendered escaped.
  async function researchPageRoute(req, url, html, text, page) {
    if (req.method !== "GET") return text(405, "Method not allowed", { Allow: "GET" });
    const site = req.headers["sec-fetch-site"];
    if (site !== undefined && site !== "same-origin" && site !== "none") return text(403, "Forbidden");
    const ctx = await context(url);
    const r = researchView(stateDir, url.searchParams.get("name"), { ...ctx, needs: needs() }, { version: url.searchParams.get("version") });
    if (r.code === 400) return await page(400, "Not a product", "That is not a product name.");
    if (r.code === 404) return await page(404, "No such version", "That earlier version of the research is not kept (the newest five are).");
    if (r.code !== 200) return await page(503, "Research unavailable", "This Console was started without its state folder. Start it with studio console.");
    return html(200, r.html);
  }

  // researchNewRoute: GET /products/research/new?name=<product>: the Start research page (the Director's guidance for
  // the next run, then Start research). Read in-process from the state folder; nothing runs.
  async function researchNewRoute(req, url, html, text, page) {
    if (req.method !== "GET") return text(405, "Method not allowed", { Allow: "GET" });
    const site = req.headers["sec-fetch-site"];
    if (site !== undefined && site !== "same-origin" && site !== "none") return text(403, "Forbidden");
    const ctx = await context(url);
    const r = researchNewView(stateDir, url.searchParams.get("name"), { ...ctx, needs: needs() });
    if (r.code === 400) return await page(400, "Not a product", "That is not a product name.");
    if (r.code === 409) return await page(409, "Cannot be researched", "A product with this name cannot be researched: the word is a research command. Give the product another name to research it.");
    if (r.code !== 200) return await page(503, "Research unavailable", "This Console was started without its state folder. Start it with studio console.");
    return html(200, r.html);
  }

  // researchAction: Start research (the Start research page). POST only, same origin, CSRF token, a product name of
  // the strict form, and the Director's optional guidance (checked here first: too long or not text shows the page
  // again with the text and the reason). It runs `studio product research <name> --json`, with the guidance on stdin
  // (--note-file - --source console; never in an argument, so it is in no process list), an argument list, never a
  // shell, and answers 303 back with a fixed toast. The Console is the Director's, so the research counts as started
  // by the Director; the guidance text is never in the toast, the address or the log.
  async function researchAction(req, res, url, { send, html, text, page, fromConsole, forbidden }) {
    if (req.method !== "POST") return text(405, "Method not allowed", { Allow: "POST" });
    if (!fromConsole()) return await page(403, ...forbidden);
    const form = await readForm(req, res, send, RESEARCH_MAX_BODY);
    if (!form) return;
    if (!safeEqual(form.get("csrf"), csrf)) return await page(403, ...forbidden);
    const name = form.get("name") ?? "";
    if (!NAME_RE.test(name) || name.includes("--")) return await page(400, "Not a product", "That is not a product name.");
    if (RESEARCH_SUBCOMMANDS.includes(name)) return await page(409, "Cannot be researched", "A product with this name cannot be researched: the word is a research command. Give the product another name to research it.");
    const raw = form.get("guidance") ?? "";
    // Checked here and again by the command (research.js start): intentionally twice. Here, so a refused note comes
    // back on this page with the text kept; there, because the command is also used from a terminal.
    let guidance = null;
    try {
      guidance = checkGuidance(raw);
    } catch (e) {
      const r = researchNewView(stateDir, name, { ...(await context()), needs: needs() }, { error: String(e.message), value: raw.slice(0, 20_000) });
      if (r.html) return html(400, r.html);
      return await page(400, "Not started", String(e.message));
    }
    const args = ["product", "research", name, "--json", ...(guidance ? ["--note-file", "-", "--source", "console"] : [])];
    const r = await studio(args, PRODUCT_LEAD_TIMEOUT_MS, guidance ? { input: guidance } : {});
    let out = null;
    try {
      out = JSON.parse(r.stdout);
    } catch {
      out = null;
    }
    const done = r.code === 0 && out?.ok === true ? "research-started" : out && Object.hasOwn(RESEARCH_TOASTS, out.code) ? RESEARCH_TOASTS[out.code] : "research-failed";
    // Started: the product's card, which clears the guidance draft in this browser. Not started: the card too, with
    // the reason; the draft stays in this browser for the next try.
    return send(303, "text/plain; charset=utf-8", "", { Location: `/products?done=${done}${done === "research-started" ? `&product=${encodeURIComponent(name)}` : ""}#product-${name}` });
  }

  // productLeadSessions: single-flight `studio product sessions --json` (read-only: lists one tmux socket),
  // shared by the Products and home pages, and reused for sessionsCacheMs. Each readable answer
  // updates the menu's count. Start planning and Stop clear it (forgetSessions); a read that was already
  // running when they did is not kept.
  let sessionsFlight = null;
  let sessionsKept = null; // {at, result}
  let sessionsGen = 0;
  const forgetSessions = () => {
    sessionsKept = null;
    sessionsGen++;
  };
  const productLeadSessions = () => {
    if (sessionsKept && Date.now() - sessionsKept.at < sessionsCacheMs && Date.now() >= sessionsKept.at) return Promise.resolve(sessionsKept.result);
    if (sessionsFlight) return sessionsFlight;
    const gen = sessionsGen;
    // --pending: the live compare of the check files, inside the listing's own budget (6 s at most).
    sessionsFlight = studio(["product", "sessions", "--json", "--pending"], PRODUCTS_TIMEOUT_MS)
      .then((r) => {
        const list = readSessionList(r);
        if (list) productLeadsWaiting = waitingProductLeads(list).length;
        if (gen === sessionsGen && sessionsCacheMs > 0) sessionsKept = { at: Date.now(), result: r };
        return r;
      })
      .finally(() => {
        sessionsFlight = null;
      });
    return sessionsFlight;
  };

  // home: "Needs you" (home-page.js). The questions come from the store in-process and the sessions from
  // the shared read; the health parts are the status board's view. It starts no check (not even a first
  // one: the background runs do that) and calls no GitHub.
  // The health view and the waiting kinds are read together, after the sessions read: a first check that
  // finished meanwhile shows its result, and one still running keeps the pending marker.
  async function home(html, ctx) {
    const sessions = readSessionList(await productLeadSessions());
    const list = readQuestions();
    const status = board.view();
    const waiting = waitingKinds();
    const page = { ...ctx, status, needs: { questions: list ? openQuestions(list).length : null, productLeads: productLeadsWaiting } };
    return html(200, homePage({ questions: list ? openQuestions(list) : null, sessions, view: status, waiting }, { ...page, ...(await questionFacts(list)) }));
  }

  // productLeadAction: Start planning, Stop and Accept these changes (Products page and Needs you). POST
  // only, same origin, CSRF token, a product name of the strict form. It runs `studio product start <name>
  // --detach --json`, `studio product stop <name>` or `studio product accept-check-files <name> --json --source
  // console` (argument lists, never a shell) and answers 303 back with a fixed toast. Each records where it came
  // from: --source console, or console-remote with the allowlisted device's name over Tailscale.
  async function productLeadAction(req, res, url, { send, text, page, fromConsole, remote, forbidden }) {
    if (req.method !== "POST") return text(405, "Method not allowed", { Allow: "POST" });
    if (!fromConsole()) return await page(403, ...forbidden);
    const form = await readForm(req, res, send);
    if (!form) return;
    if (!safeEqual(form.get("csrf"), csrf)) return await page(403, ...forbidden);
    const name = form.get("name") ?? "";
    if (!NAME_RE.test(name) || name.includes("--")) return await page(400, "Not a product", "That is not a product name.");
    let done;
    const source = remote ? ["--source", "console-remote", "--device", remote.device.name] : ["--source", "console"];
    forgetSessions();
    if (url.pathname === PRODUCT_LEAD_START) {
      const r = await studio(["product", "start", name, "--detach", "--json", ...source], PRODUCT_LEAD_TIMEOUT_MS);
      let out = null;
      try {
        out = JSON.parse(r.stdout);
      } catch {
        out = null;
      }
      const noRemote = r.code === 0 && out?.ok === true && out.remote === false && typeof out.remoteNote === "string" && out.remoteNote !== "";
      done = r.code === 0 && out?.ok === true ? (out.remoteControl === "requested" ? "product-lead-started-remote" : noRemote ? "product-lead-started-no-remote" : "product-lead-started") : (out && Object.hasOwn(START_TOASTS, out.code) ? START_TOASTS[out.code] : "product-lead-failed");
      if (ERROR_TOASTS.has(done)) failures.set(name, { code: done, line: failureLine(r, out), at: Date.now(), ...(done === "product-lead-cap" ? { max: Number(/at most (\d+) may/.exec(String(out?.message ?? ""))?.[1]) || undefined } : {}) });
      // Remote Control was on only by default and could not be used: the toast says why (the start's own note).
      else if (done === "product-lead-started-no-remote") failures.set(name, { code: done, line: failureLine(r, { message: out.remoteNote }), at: Date.now() });
    } else if (url.pathname === PRODUCT_LEAD_ACCEPT) {
      // Accept these changes: a new checks-guard baseline, recorded as given in the Console; restarts nothing.
      // The digest of what the page showed: accept-check-files refuses when the files are no longer that.
      const expect = form.get("expect");
      if (typeof expect !== "string" || !DIGEST_RE.test(expect)) return await page(400, "Nothing to accept", "The form did not say which changes to accept. Reload the page.");
      const r = await studio(["product", "accept-check-files", name, "--json", ...source, "--expect", expect], PRODUCT_LEAD_TIMEOUT_MS);
      let out = null;
      try {
        out = JSON.parse(r.stdout);
      } catch {
        out = null;
      }
      done = r.code === 0 && out?.ok === true && out.accepted === true ? "product-lead-accepted" : out?.code === "stale" ? "product-lead-accept-stale" : "product-lead-accept-failed";
      if (ERROR_TOASTS.has(done)) failures.set(name, { code: done, line: failureLine(r, out), at: Date.now() });
    } else {
      const r = await studio(["product", "stop", name, ...source], PRODUCT_LEAD_TIMEOUT_MS);
      done = r.code === 0 ? "product-lead-stopped" : "product-lead-failed";
      if (ERROR_TOASTS.has(done)) failures.set(name, { code: done, line: failureLine(r, null), at: Date.now() });
    }
    forgetSessions(); // the sessions changed: the next view reads them again
    // A failure names the product, so the toast can show what the command said (failures).
    const about = ERROR_TOASTS.has(done) || done === "product-lead-started-no-remote" ? `&product=${name}` : "";
    if (url.pathname === PRODUCT_LEAD_ACCEPT && form.get("from") === "home") return send(303, "text/plain; charset=utf-8", "", { Location: `/?done=${done}${about}` });
    return send(303, "text/plain; charset=utf-8", "", { Location: `/products?done=${done}${about}#product-${name}` });
  }

  // readForm: parse a small urlencoded body (at most max bytes). Too large: answer 413 at once, drop the
  // connection, return null.
  function readForm(req, res, send, max = MAX_BODY) {
    return new Promise((done, fail) => {
      const tooLarge = () => {
        done(null);
        send(413, "text/plain; charset=utf-8", "Request too large\n", { Connection: "close" });
        res.on("finish", () => req.destroy());
      };
      if (Number(req.headers["content-length"] ?? 0) > max) return tooLarge();
      let size = 0;
      const chunks = [];
      req.on("data", (c) => {
        size += c.length;
        if (size > max) {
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
  const repoFailure = (timedOut) => (timedOut ? REPO_FAILURE.timedOut : REPO_FAILURE.invalid);

  // firstView: a page asked for a result that does not exist yet. Start the first run now if none was ever
  // started (the background run would do the same moments later); never again after a failed one, so a page
  // view never adds GitHub calls.
  const firstView = (check) => {
    if (!check.snapshot().attempted) check.refresh();
    return check.snapshot();
  };

  // machine: This machine, from the last result (a run never blocks the page).
  async function machine(html, url, filter) {
    let snap = machineCheck.snapshot();
    if (!snap.result) snap = firstView(machineCheck);
    const ctx = await context(url);
    if (!snap.result) {
      if (snap.running || !snap.failure) return html(200, machinePending(ctx));
      return html(502, machineFailed(snap.failure.error, ctx));
    }
    return html(200, machinePage(snap.result, ctx, loadCatalogue(), { filter, at: snap.at, failure: snap.failure, areas: ctx.status.areas }));
  }

  // repoView: one managed repository, from the last repository check (kept in memory, refreshed in the background).
  async function repoView(html, url, repo, filter) {
    let snap = repoCheck.snapshot();
    if (!snap.result) snap = firstView(repoCheck);
    const ctx = await context(url);
    const notice = url.searchParams.get("notice") === "throttled";
    const fixNotice = url.searchParams.get("notice") || "";
    if (!snap.result) {
      if (snap.running || !snap.failure) return html(200, repoPending(repo, ctx));
      return html(502, repoFailed(repo, snap.failure.error, ctx));
    }
    const entry = snap.result.repos.find((r) => r && r.repo === repo) ?? null;
    return html(200, repoPage(repo, entry, ctx, loadRepoCatalogue(), { filter, at: snap.at, throttled: notice, failure: snap.failure, verify, fixNotice }));
  }

  // waitingKinds: checks with no result and no failure yet (the first run is running or about to start).
  const waitingKinds = () =>
    [["machine", machineCheck], ["repos", repoCheck]].filter(([, c]) => {
      const s = c.snapshot();
      return !s.result && !s.failure;
    }).map(([k]) => k);

  // statusJson: the background checks' state and times only (no results, errors, paths or secrets), for
  // app.js while a page waits for the first result.
  function statusJson() {
    const one = (check) => {
      const s = check.snapshot();
      const state = s.result ? "ready" : s.running ? "checking" : s.failure ? "failed" : "waiting";
      const iso = (t) => (Number.isFinite(t) ? new Date(t).toISOString() : null);
      return { state, running: s.running, checkedAt: iso(s.at), failedAt: iso(s.failure && s.failure.at) };
    };
    return { machine: one(machineCheck), repos: one(repoCheck) };
  }

  const sendJson = (send, status, body) => send(status, "application/json; charset=utf-8", JSON.stringify(body));

  // The JSON answer to an in-place re-check: a fixed shape, with HTML rendered (and escaped) here. A run that
  // failed is a short message; the page keeps the result it shows.
  async function machineJson(send, snap, filter) {
    if (snap.failure || !snap.result) return sendJson(send, 502, { ok: false, message: snap.failure ? snap.failure.error : doctorFailure(false) });
    const ctx = await context();
    const parts = machineParts(snap.result, ctx, loadCatalogue(), { filter, at: snap.at, areas: ctx.status.areas });
    return sendJson(send, 200, { ok: true, message: TOASTS.checked, notice: "", summary: parts.summary, list: parts.list, nav: navMenu("health:machine", ctx.status, ctx.needs) });
  }

  async function reposJson(send, snap, repo, filter) {
    const { result: report, at, throttled } = snap;
    if (!throttled && snap.failure) return sendJson(send, 502, { ok: false, message: snap.failure.error });
    if (!report) return sendJson(send, throttled ? 429 : 502, { ok: false, message: throttled ? `${THROTTLED_TITLE}: try again in a minute.` : repoFailure(false) });
    const entry = report.repos.find((r) => r && r.repo === repo);
    if (!entry) return sendJson(send, 409, { ok: false, message: "This repository was not in the last check. Reload the page." });
    const ctx = await context();
    const parts = repoParts(entry, ctx, loadRepoCatalogue(), { repo, filter, at, verify });
    return sendJson(send, 200, {
      ok: true,
      message: throttled ? "" : TOASTS.checked,
      notice: throttled ? "The last check is less than a minute old, so it was not repeated. Try again in a minute." : "",
      summary: parts.summary,
      list: parts.list,
      nav: navMenu(`health:repo:${repo}`, ctx.status, ctx.needs),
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
    return html(200, questionsPage(list, { ...ctx, ...(await questionFacts(list)) }));
  }

  const redirect = (send, location) => send(303, "text/plain; charset=utf-8", "", { Location: location });
  const stamp = () => new Date(now());
  // consoleProvenance REMOTE: what a Console answer or withdrawal records (director.js directorConfirmed):
  // method "console", or "console-remote" with the allowlisted device's name over Tailscale.
  const consoleProvenance = (remote) => (remote ? { method: "console-remote", device: remote.device.name, at: stamp().toISOString() } : { method: "console", at: stamp().toISOString() });
  const consoleBy = (remote) => (remote ? "console-remote" : "console");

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
  // 1 to 1000 characters; an optional note of up to 1000 characters with either; or the Director's Changes, with a
  // note that is then needed. Dashboard-tier questions (needsConfirmStep, on the effective tier
  // that findQuestion returns) first show the confirm page; only its second POST (step=confirm) records, so a
  // direct POST without it never records a dashboard-tier answer. Recorded with source "console" and the Console's provenance.
  async function answerQuestion(html, send, form, remote) {
    const ctx = await context();
    const from = returnFrom(form.get("from"));
    const refuse = (status, title, message, opts) => html(status, questionNoticePage(title, message, ctx, from, opts));
    const { q, ref, refused } = openQuestion(form);
    if (refused) return refuse(...refused);
    if (q.status !== "open") return refuse(409, "Not recorded", `${ref} is already ${q.status === "withdrawn" ? "withdrawn" : "answered"}, so it cannot be answered again.`);
    // A text box sends line breaks as CRLF; the store keeps plain LF.
    const typed = (form.get("answer") ?? "").replace(/\r\n?/g, "\n");
    // The Director's Changes (lib/director.js directorOptions): the Changes button (answer=changes, or changes=1 next to
    // a free-text box), or "changes" typed as a free-text answer. It needs a note; it is never one of the asker's options.
    const offersChanges = directorOptions(q).length > 0;
    const freeText = !(Array.isArray(q.options) && q.options.length);
    const answer = offersChanges && (form.get("changes") === "1" || (freeText && typed.trim().toLowerCase() === DIRECTOR_CHANGES)) ? DIRECTOR_CHANGES : typed;
    const reserved = isDirectorChanges(q, answer);
    if (!freeText) {
      if (!q.options.includes(answer) && !reserved) return refuse(400, "Not recorded", `That answer is not one of the options of ${ref}.`);
    } else if (reserved) {
      // nothing to check here: the note is
    } else if (!answer.trim()) {
      return refuse(400, "Not recorded", "Type an answer first.");
    } else if (answer.length > LIMITS.answer) {
      return refuse(400, "Not recorded", `The answer is longer than ${LIMITS.answer} characters.`);
    }
    // The Director's optional note (why, or what should change): checked here first, so a refused note is said at
    // once (the browser keeps the draft), and again by record(). It never decides anything: the answer is the option.
    let note;
    try {
      note = cleanNote(form.get("note") ?? undefined);
    } catch (e) {
      if (e instanceof DirectorError) return refuse(400, "Not recorded", `The ${e.message}.`, { draft: true });
      throw e;
    }
    // The second page: every dashboard-tier answer, and an option that is not the approving one chosen without a
    // note (it asks what should change, or why; the note stays optional there).
    const second = needsConfirmStep(q) || (!note && asksForNote(q, answer));
    // On a free-text question, text typed in the answer box before pressing Changes becomes the note's first draft.
    const start = note ?? (reserved && freeText && typed.trim().toLowerCase() !== DIRECTOR_CHANGES ? typed.slice(0, LIMITS.note) : "");
    if (second && form.get("step") !== "confirm") return html(200, confirmAnswerPage(q, answer, { ...ctx, drifted: await drifted([q]) }, from, start));
    if (reserved && !note) return refuse(400, "Not recorded", `${ref}: Changes needs a note saying what should change.`, { draft: true });
    let r;
    try {
      r = record(stateDir, { ref, answer, source: "console", by: consoleBy(remote), confirm: consoleProvenance(remote), note }, stamp());
    } catch (e) {
      if (e instanceof DirectorError) return refuse(e.code === WITHDRAWN ? 409 : 400, "Not recorded", e.message);
      throw e;
    }
    if (r.reason) return refuse(409, "Not accepted", `${ref}: ${r.reason}.`);
    // An approved spend question with an amount becomes its cost entry now (exactly once; lib/costs.js). A failure
    // here is not the answer's: the next Costs page or studio costs list writes it.
    if (q.action === "spend") {
      try {
        syncApprovals(stateDir, { now: stamp() });
      } catch (e) {
        console.error(`cost entry for ${ref} not written yet: ${e instanceof CostError ? e.message : e?.code ?? "error"}`);
      }
    }
    return redirect(send, `${RETURN_TO[from]}?done=answered`);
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
  async function withdrawQuestion(html, send, form, remote) {
    const ctx = await context();
    const from = returnFrom(form.get("from"));
    const refuse = (status, title, message) => html(status, questionNoticePage(title, message, ctx, from));
    const { q, ref, refused } = openQuestion(form);
    if (refused) return refuse(...refused);
    if (q.status === "answered") return refuse(409, "Not withdrawn", `${ref} is already answered, so it is settled and cannot be withdrawn.`);
    if (q.status === "withdrawn" && q.withdrawn.noticeDone) return refuse(409, "Not withdrawn", `${ref} was already withdrawn.`);
    const raw = form.get("reason") ?? "";
    if (raw.length > LIMITS.reason) return refuse(400, "Not withdrawn", `The reason is longer than ${LIMITS.reason} characters.`);
    let question = q;
    try {
      const reason = cleanReason(raw);
      if (q.status === "open") question = withdraw(stateDir, { ref, reason, by: consoleBy(remote), confirm: consoleProvenance(remote) }, stamp()).question;
    } catch (e) {
      if (e instanceof DirectorError) return refuse(400, "Not withdrawn", e.message);
      throw e;
    }
    try {
      queueWithdrawNotice(stateDir, question, stamp(), { channel: await channelOn() });
    } catch {
      return redirect(send, `${RETURN_TO[from]}?done=withdrawn-unsent`);
    }
    return redirect(send, `${RETURN_TO[from]}?done=withdrawn`);
  }

  // ---------- Lessons (lessons-page.js, lib/lessons.js) ----------
  // The page reads the store in-process; Add and Remove call the same lib functions as `studio lesson`, with the
  // Console as the source (console, or console-remote over Tailscale). Product names come from `studio product list`
  // (the shared single-flight read); a ref is a link only for a managed repository's pull request or a known question.
  const lessonSource = (remote) => (remote ? "console-remote" : "console");
  // The same rule as studio lesson add (knownProductNames): the product list and the Product Lead records.
  const lessonProducts = async () => {
    const r = readProducts(await productList());
    return knownProductNames(r.state === "ok" ? r.products.map((p) => p.name) : [], stateDir);
  };
  const lessonsBack = (filter, done) => `${LESSONS}?${[filterQuery(filter), `done=${done}`].filter(Boolean).join("&")}`;
  const lessonsUnavailable = (html, ctx, status, message) => html(status, errorPage("Lessons unavailable", message, ctx, { command: cliCommand(ctx, "lesson list"), retry: LESSONS, current: "lessons" }));

  async function lessonsView(html, ctx, { filter, values, error = "", status = 200, added = false } = {}) {
    if (!stateDir) return lessonsUnavailable(html, ctx, 503, "This Console was started without its state folder. Start it with studio console.");
    let all;
    try {
      all = listLessons(stateDir);
    } catch {
      return lessonsUnavailable(html, ctx, 502, "Could not read the lesson store.");
    }
    const products = await lessonProducts();
    const questions = readQuestions();
    const refs = { isManaged: (repo) => board.isManaged(repo), knownQuestion: (ref) => Boolean(questions && questions.some((q) => q && q.ref === ref)) };
    return html(status, lessonsPage(all, ctx, { filter, products, refs, values, error, added }));
  }

  // addLessonRoute: the Director's "Add a lesson" form. Validated by lib/lessons.js (limits, secret shapes, a known
  // product); a refusal shows the form again with what was typed and the reason. The filters come back either way.
  async function addLessonRoute(html, send, form, remote) {
    const ctx = await context();
    const filter = parseLessonFilter((k) => form.get(`f-${k}`));
    const values = {};
    for (const k of ["stage", "kind", "product", "title", "what", "fix", "ref"]) values[k] = (form.get(k) ?? "").slice(0, 4096);
    if (!stateDir) return lessonsUnavailable(html, ctx, 503, "This Console was started without its state folder. Start it with studio console.");
    try {
      const known = values.product ? await lessonProducts() : [];
      addLesson(stateDir, { ...values, product: values.product || undefined, ref: values.ref || undefined }, { source: lessonSource(remote), commit: ctx.harness?.commit ?? "unknown", known, now: stamp(), lockMs: lessonLockMs });
    } catch (e) {
      if (e instanceof LessonError) return lessonsView(html, ctx, { filter, values, error: e.message, status: e.code === 1 ? 503 : 422 });
      throw e;
    }
    return redirect(send, lessonsBack(filter, "lesson-added"));
  }

  // removeLessonRoute: the Director removes a lesson (its text leaves the store; the audit keeps that it was removed).
  async function removeLessonRoute(html, send, form, remote) {
    const ctx = await context();
    const filter = parseLessonFilter((k) => form.get(`f-${k}`));
    const refuse = (status, message) => html(status, statusPage("Not removed", message, ctx));
    if (!stateDir) return refuse(503, "This Console was started without its state folder. Start it with studio console.");
    const id = form.get("id") ?? "";
    if (!/^L-[1-9][0-9]{0,8}$/.test(id)) return refuse(400, "That is not a lesson id.");
    try {
      removeLesson(stateDir, id, { source: lessonSource(remote), now: stamp(), lockMs: lessonLockMs });
    } catch (e) {
      if (e instanceof LessonError) return refuse(e.code === 4 ? 404 : e.code === 1 ? 503 : 400, e.message);
      throw e;
    }
    return redirect(send, lessonsBack(filter, "lesson-removed"));
  }

  // ---------- Costs (costs-page.js, lib/costs.js) ----------
  // The page reads the ledger in-process (after writing any approved spend question that has no entry yet); Add, Edit
  // and End call the same lib functions as `studio costs`, with the Console as the source (console, or console-remote
  // over Tailscale, like lessons). Products for the dropdowns: the same list as lessons (product list, Product Lead records).
  const costsBack = (filter, done, keys) => `${COSTS}?${[costQuery(filter, keys), `done=${done}`].filter(Boolean).join("&")}`;
  const costsUnavailable = (html, ctx, status, message) => html(status, errorPage("Costs unavailable", message, ctx, { command: cliCommand(ctx, "costs list"), retry: COSTS, current: "costs" }));

  async function costsView(html, ctx, { filter, values, error = "", errorFor = "", status = 200 } = {}) {
    if (!stateDir) return costsUnavailable(html, ctx, 503, "This Console was started without its state folder. Start it with studio console.");
    let ledger;
    const questions = readQuestions();
    try {
      try {
        syncApprovals(stateDir, { now: stamp() });
      } catch {
        // a busy lock or a write that failed: the page still shows what is recorded; the next view writes it
      }
      ledger = readLedger(stateDir, { questions: questions ?? [] });
    } catch {
      return costsUnavailable(html, ctx, 502, "Could not read the cost ledger.");
    }
    const view = costView(ledger.entries, { product: filter.product, category: filter.category, today: localDay(stamp()) });
    const refs = { knownQuestion: (ref) => Boolean(questions && questions.some((q) => q && q.ref === ref)) };
    return html(status, costsPage(view, ctx, { all: ledger.entries.length, filter, products: await lessonProducts(), currency: costCurrency, refs, values, error, errorFor, skipped: ledger.skipped, storeUnreadable: questions === null }));
  }

  const COST_FIELDS = ["product", "category", "what", "provider", "amount", "currency", "cadence", "starts", "renews", "ends", "approval", "note"];
  // costRoute: Add, Edit (a new revision) or End, the Director's own, from the Console's forms. A refusal shows the
  // page again with what was typed and the reason; the filters come back either way.
  async function costRoute(path, html, send, form, remote) {
    const ctx = await context();
    const filter = parseCostFilter((k) => form.get(`f-${k}`));
    if (!stateDir) return costsUnavailable(html, ctx, 503, "This Console was started without its state folder. Start it with studio console.");
    const source = remote ? "console-remote" : "console";
    const values = {};
    for (const k of COST_FIELDS) values[k] = (form.get(k) ?? "").slice(0, 1024);
    const id = form.get("id") ?? "";
    const today = localDay(stamp());
    const which = path === COSTS_ADD ? "add" : path === COSTS_EDIT ? "edit" : "end";
    try {
      if (which === "add") {
        const known = values.product && values.product !== "studio" ? await lessonProducts() : [];
        const row = addCost(stateDir, values, { source, known, defaultCurrency: costCurrency, now: stamp(), today });
        return redirect(send, costsBack({ ...filter, entry: row.id }, "cost-added"));
      }
      if (!/^C-[1-9][0-9]{0,8}$/.test(id)) return html(400, statusPage("Not saved", "That is not a cost id.", ctx));
      if (which === "edit") {
        const known = values.product && values.product !== "studio" ? await lessonProducts() : [];
        editCost(stateDir, id, values, { source, known, defaultCurrency: costCurrency, now: stamp(), today });
        return redirect(send, costsBack({ ...filter, entry: id }, "cost-saved"));
      }
      endCost(stateDir, id, { on: form.get("on") ?? "", note: form.get("note") ?? "", source, now: stamp(), today });
      return redirect(send, costsBack({ ...filter, entry: id }, "cost-ended"));
    } catch (e) {
      if (e instanceof CostError) {
        if (e.code === 4) return html(404, statusPage("Not saved", e.message, ctx));
        return costsView(html, ctx, { filter: which === "add" ? filter : { ...filter, entry: id }, values, error: e.message, errorFor: which, status: e.code === 1 ? 503 : 422 });
      }
      throw e;
    }
  }

  // confirmCheck: the Director confirms a repository check by hand (POST repo, check, days 1-180, default
  // 90). The same function as `studio confirm repo`: a live re-check, then the record only when the check
  // is "needs you" for an allowlisted reason. The Repositories page wires its button to this route.
  async function confirmCheck(html, send, form, remote) {
    const ctx = await context();
    const refuse = (status, message) => html(status, statusPage("Not confirmed", message, ctx));
    if (!stateDir) return refuse(503, "This Console was started without its state folder. Start it with studio console.");
    const repo = form.get("repo") ?? "";
    if (!board.isManaged(repo)) return refuse(400, "That repository is not managed.");
    let rec;
    try {
      const days = parseDays(form.get("days") || undefined);
      ({ rec } = await repoConfirm({ repo, checkId: form.get("check") ?? "", days, stateDir, managed: [repo], via: remote ? "console-remote" : "console", ...(remote ? { device: remote.device.name } : {}), env: process.env, now }));
    } catch (e) {
      if (e instanceof ConfirmError) return refuse(e.code === 3 ? 409 : 400, e.message);
      throw e;
    }
    // The page shows it at once: the kept result gains the confirmation (no new run, so the one-a-minute
    // limit for manual re-checks never makes it look stale), and the verified reader reads the records again.
    verify.reset();
    repoCheck.patch((report) => withConfirmation(report, rec));
    studio(["notify", "--project", "studio", "--kind", "info", `${repo}: ${rec.checkId} confirmed by the Director in the Console${remote ? ` (remote, from ${remote.device.name})` : ""} until ${rec.expiresAt.slice(0, 10)}`], CONFIG_TIMEOUT_MS);
    // The filter the page had (a fixed list, else none) and the row (a validated check id) come back with it.
    const filter = parseFilter(form.get("status"), REPO_FILTERS);
    // A confirmed check leaves every filter but "Confirmed", so only then does its row still exist to scroll to.
    const row = (!filter || filter === "confirmed") && /^[a-z0-9][a-z0-9-]{0,39}$/.test(rec.checkId) ? `#check-${rec.checkId}` : "";
    return redirect(send, `${repoHref(repo)}?done=confirmed${filter ? `&status=${filter}` : ""}${row}`);
  }

  // confirmGroup: "Mark all N as checked" on a settings-page group. One POST names the repository, the page
  // (its catalogue settings path) and the check ids; every id must be in the catalogue with that page, and
  // live "needs you", confirmable and not confirmed (or expiring). All or nothing; each is recorded and
  // audited on its own, as a single confirm would be.
  async function confirmGroup(html, send, form, remote) {
    const ctx = await context();
    const refuse = (status, message) => html(status, statusPage("Not confirmed", message, ctx));
    if (!stateDir) return refuse(503, "This Console was started without its state folder. Start it with studio console.");
    const repo = form.get("repo") ?? "";
    if (!board.isManaged(repo)) return refuse(400, "That repository is not managed.");
    const page = form.get("page") ?? "";
    const ids = form.getAll("check");
    const catalogue = loadRepoCatalogue();
    const inPage = (id) => Object.hasOwn(catalogue, id) && catalogue[id].settings === page && typeof catalogue[id].page === "string";
    if (ids.length < 2 || ids.length > 24 || new Set(ids).size !== ids.length || !ids.every(inPage)) return refuse(400, "Those checks are not all on one settings page.");
    let recs;
    try {
      const only = (c) => {
        if (c.confirmation && daysLeft(c.confirmation.expiresAt, now()) > EXPIRY_NOTICE_DAYS) throw new ConfirmError(`${c.id} is already confirmed.`, 3);
      };
      recs = (await repoConfirmMany({ repo, checkIds: ids, days: parseDays(form.get("days") || undefined), stateDir, managed: [repo], via: remote ? "console-remote" : "console", ...(remote ? { device: remote.device.name } : {}), env: process.env, now, only })).map((x) => x.rec);
    } catch (e) {
      if (e instanceof ConfirmError) return refuse(e.code === 3 ? 409 : 400, e.message);
      throw e;
    }
    verify.reset();
    for (const rec of recs) repoCheck.patch((report) => withConfirmation(report, rec));
    studio(["notify", "--project", "studio", "--kind", "info", `${repo}: ${recs.length} checks confirmed by the Director in the Console${remote ? ` (remote, from ${remote.device.name})` : ""}: ${recs.map((r) => r.checkId).join(", ")}`], CONFIG_TIMEOUT_MS);
    const filter = parseFilter(form.get("status"), REPO_FILTERS);
    return redirect(send, `${repoHref(repo)}?done=confirmed${filter ? `&status=${filter}` : ""}`);
  }

  // withConfirmation REPORT REC: the kept repository report with REC applied to its check (same repository
  // id, still "needs you" for the reason REC was recorded for), counts and status recomputed by lib/repos.js.
  // withFix: mark each check the fix run opened, updated or found a pull request for as fixing itself.
  function withFix(report, repo, actions) {
    if (!report || !Array.isArray(report.repos) || !Array.isArray(actions)) return null;
    const prs = new Map();
    for (const a of actions) {
      if (!a || a.repo !== repo || !FIXABLE_CHECKS.includes(a.id) || !["opened", "updated", "open"].includes(a.action) || !a.pr) continue;
      const n = Number(a.pr.number);
      const href = `https://github.com/${repo}/pull/${n}`;
      if (Number.isSafeInteger(n) && n > 0 && a.pr.url === href) prs.set(a.id, { number: n, url: href });
    }
    if (!prs.size) return null;
    let changed = false;
    const repos = report.repos.map((r) => {
      if (!r || r.repo !== repo || !Array.isArray(r.checks)) return r;
      const checks = r.checks.map((c) => {
        if (!c || !prs.has(c.id) || (c.status !== "warn" && c.status !== "fail") || c.review) return c;
        changed = true;
        return { ...c, fixing: prs.get(c.id) };
      });
      return { ...r, ...summariseRepo(checks), checks };
    });
    return changed ? { ...report, repos } : null;
  }

  function withConfirmation(report, rec) {
    if (!report || !Array.isArray(report.repos)) return null;
    let changed = false;
    const repos = report.repos.map((r) => {
      if (!r || r.repo !== rec.repo || r.repoId !== rec.repoId || !Array.isArray(r.checks)) return r;
      const checks = r.checks.map((c) => {
        if (!c || c.id !== rec.checkId || c.status !== "manual" || c.reason !== rec.reason) return c;
        changed = true;
        return { ...c, confirmation: { confirmedAt: rec.confirmedAt, expiresAt: rec.expiresAt } };
      });
      return { ...r, ...summariseRepo(checks), checks };
    });
    return changed ? { ...report, repos } : null;
  }

  const unavailable = (html, ctx) =>
    html(502, errorPage("Settings unavailable", "Could not read the settings.", ctx, { command: cliCommand(ctx, "config list"), retry: "/settings", current: "settings" }));
  const models = () => codexModels(codexHome);
  // remoteView: the Remote access row on Settings (read-only), straight from the stored settings.
  const remoteView = () => {
    if (!stateDir) return { state: "unknown" };
    const r = readRemote(stateDir);
    if (r.invalid) return { state: "invalid" };
    if (!r.settings) return { state: "off" };
    return { state: "on", name: r.settings.name, devices: r.settings.devices.map((d) => d.name) };
  };

  async function settings(html, ctx) {
    const rows = await loadSettings();
    if (!rows) return unavailable(html, ctx);
    applyRows(rows);
    return html(200, settingsPage(rows, ctx, null, { models: models(), remote: remoteView() }));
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
    if (!row) return html(400, settingsPage(rows, ctx, { ok: false, message: "Unknown setting." }, { models: list, remote: remoteView() }));
    // Security-relevant keys stay on the command line until remote identity exists.
    if (row.cliOnly !== false) {
      return html(403, statusPage("Set from the terminal", `${key} is security-relevant, so it is changed only at this machine's terminal:`, ctx, codeBlock(cliCommand(ctx, `config set ${key} VALUE`), { label: "Change this setting" })));
    }
    // Typed controls are validated here too (stricter than, and in addition to, studio's own check).
    const checked = readValue(row, form, { models: list });
    if (checked.error) return html(422, settingsPage(rows, ctx, { ok: false, message: checked.error }, { models: list, remote: remoteView() }));
    const r = await studio(["config", "set", key, checked.value], CONFIG_TIMEOUT_MS);
    const fresh = (await loadSettings()) ?? rows;
    applyRows(fresh); // a new check interval applies at once
    if (r.code === 0) return html(200, settingsPage(fresh, ctx, { ok: true, message: `Saved ${key}.` }, { models: list, remote: remoteView() }));
    return html(422, settingsPage(fresh, ctx, { ok: false, message: errorText(r) }, { models: list, remote: remoteView() }));
  }

  return server;
}

// readLiveStatus: `tailscale status --json` (read-only), parsed, or null. The binary comes from the fixed
// list in lib/console-remote.js (findTailscale), never from a setting.
function readLiveStatus() {
  const bin = findTailscale();
  if (!bin) return Promise.resolve(null);
  const env = { ...process.env };
  delete env.NODE_OPTIONS;
  return new Promise((done) => {
    execFile(bin, ["status", "--json"], { timeout: LIVE_TIMEOUT_MS, maxBuffer: MAX_OUTPUT, env }, (err, stdout) => {
      if (err) return done(null);
      try {
        done(JSON.parse(stdout));
      } catch {
        done(null);
      }
    });
  });
}

// heldBy STATE PORT: the Console already running for this user (from its session file, alive and answering
// its identity challenge), when it is the service or listens on PORT; else null. Never throws.
export async function heldBy(stateDir, port, { alive = pidAlive, identify = checkIdentity } = {}) {
  let record;
  try {
    ({ record } = readBootstrap(stateDir));
  } catch {
    return null;
  }
  if (!record || !alive(record.pid) || !(record.service || record.port === port)) return null;
  return (await identify(record.port, record.key)) ? record : null;
}

// heldMessage RECORD: why a Console started in a terminal does not start.
export function heldMessage(record) {
  if (record.service) return `Studio Console already runs as a background service (port ${record.port}), so this one does not start.\nOpen it signed in with: studio console open\nTo run it in this terminal instead, stop the service first: studio console stop`;
  return `Studio Console already runs on port ${record.port} (started in another terminal), so this one does not start.\nOpen it signed in with: studio console open`;
}

// capLog FILE MAX: the service's log, when over MAX bytes, is copied to FILE.1 and emptied in place. The
// service's output is opened for appending (studio console run), so later lines go to the start of the
// emptied file. Only a regular file (never a symbolic link) is touched; never throws.
export const LOG_MAX = 1024 * 1024;
export function capLog(file, max = LOG_MAX) {
  try {
    const st = lstatSync(file);
    if (!st.isFile() || st.size <= max) return false;
    copyFileSync(file, `${file}.1`);
    truncateSync(file, 0);
    return true;
  } catch {
    return false;
  }
}
const LOG_CHECK_MS = 10 * MINUTE;
const FOREGROUND_POLL_MS = 10_000;

// Run directly: studio console (or studio dashboard), or the Console service (studio console run, with
// STUDIO_CONSOLE_SERVICE=1: no browser, no launch link in its log, sessions kept across restarts). Loopback only.
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.STUDIO_DASHBOARD_PORT || 4317);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    console.error("invalid port");
    process.exit(2);
  }
  const service = process.env.STUDIO_CONSOLE_SERVICE === "1";
  const head = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/.test(process.env.STUDIO_CONSOLE_HEAD ?? "") ? process.env.STUDIO_CONSOLE_HEAD : undefined;
  // The last repository check's summary (written by `studio repo check` next to the settings file) seeds the menu.
  const settingsFile = process.env.STUDIO_CONFIG_FILE || join(REPO, "machine.local.env");
  let confirmations = null;
  try {
    confirmations = stateDirOf();
  } catch {
    // no usable state folder: nothing shows as confirmed
  }
  // A Console in a terminal does not start next to the service, or on a port a running Console holds.
  const held = !service && confirmations ? await heldBy(confirmations, port) : null;
  if (held) {
    console.error(heldMessage(held));
    process.exit(3);
  }
  // The service does not start next to a Console running in a terminal (on any port): it says so once and
  // waits, without touching the session file, until that one stops (no exit, so no restart loop in launchd).
  if (service && confirmations) {
    let fg = await foregroundConsole(confirmations);
    if (fg) console.log(`A Studio Console runs in a terminal (port ${fg.port}); the service waits until it stops (Ctrl-C in that terminal).`);
    while (fg) {
      await new Promise((r) => setTimeout(r, FOREGROUND_POLL_MS));
      fg = await foregroundConsole(confirmations);
    }
  }
  // The service's log stays bounded during a long run too.
  const serviceLog = service && /^\/[A-Za-z0-9_./+@:-]+$/.test(process.env.STUDIO_CONSOLE_LOG ?? "") ? process.env.STUDIO_CONSOLE_LOG : null;
  if (serviceLog) setInterval(() => capLog(serviceLog), LOG_CHECK_MS).unref();
  const server = createServer({ repoStatusFile: join(dirname(settingsFile), ".repo-health.json"), stateDir: confirmations, keepSessions: service });
  let stateDir = null;
  const cleanup = () => {
    if (stateDir) {
      removeBootstrap(stateDir, server.launchKey);
      pruneLaunchFiles(stateDir, { maxAgeMs: 0 });
    }
    stateDir = null;
  };
  server.on("error", (e) => {
    if (e.code === "EADDRINUSE") console.error(`Studio Console could not start: port ${port} is already in use by another program.${service ? "" : " Choose another with --port N, or change STUDIO_DASHBOARD_PORT."}`);
    else console.error(`Studio Console could not start: ${e.message}`);
    process.exit(1);
  });
  server.listen(port, "127.0.0.1", async () => {
    // The launch link is a credential: printed to the terminal only, never into the service's log.
    if (service) console.log(`Studio Console service listening on http://127.0.0.1:${port}${head ? ` (code ${head.slice(0, 12)})` : ""}`);
    else console.log(`Studio Console: open http://127.0.0.1:${port}/?k=${server.launchKey}`);
    // The session file lets `studio console open` sign a browser in later (same user only).
    try {
      stateDir = stateDirOf();
      writeBootstrap(stateDir, { port, key: server.launchKey, ...(service ? { service: true, started: Date.now() } : {}), head });
      // Launch files: left over from an earlier run, used (deleted at once) or older than a minute.
      pruneLaunchFiles(stateDir, { maxAgeMs: 0 });
      server.onTicketUsed = (nonce) => stateDir && removeLaunchFile(stateDir, nonce);
      setInterval(() => stateDir && pruneLaunchFiles(stateDir), TICKET_MS / 4).unref();
    } catch (e) {
      stateDir = null;
      console.log(`(studio console open will not find this Console: ${e.message})`);
    }
    console.log(service ? "To open it signed in: studio console open" : "Press Ctrl-C to stop. To open it signed in from another terminal: studio console open");
    server.startBackground();
    // Opening the browser goes through a launch file (the ticket never appears in a program's
    // arguments); without a usable state directory there is no launch file, so nothing is opened.
    if (!service && shouldAutoOpen() && !(await autoOpen({ stateDir, port, key: server.launchKey }))) console.log("Could not open a browser; open the link above.");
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
