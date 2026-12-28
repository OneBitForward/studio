// OneBit Studio dashboard: local, loopback-only admin UI. Node built-ins only.
// Data comes from `studio doctor --json` and `studio config list --json`;
// changes go through `studio config set KEY VALUE`. No shell is ever used.
//
// Access: the server prints a launch link with a random key on start. Opening it
// sets a session cookie; every other request needs that cookie (static assets excepted).
import { createServer as createHttpServer } from "node:http";
import { spawn } from "node:child_process";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { readFile } from "node:fs/promises";
import { architecturePage } from "./architecture-page.js";
import { validateModel } from "../lib/architecture.js";
import { fileURLToPath } from "node:url";
import { dirname, join, resolve } from "node:path";
import { createRepoHealth } from "./repos-route.js";
import { healthPage, settingsPage, questionsPage, errorPage, statusPage, unauthorizedPage } from "./pages.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, "..");
const MAX_BODY = 8 * 1024;
const MAX_OUTPUT = 4 * 1024 * 1024;
const DOCTOR_TIMEOUT_MS = 30_000;
const CONFIG_TIMEOUT_MS = 10_000;
const QUESTIONS_TIMEOUT_MS = 10_000;
const DOCTOR_CACHE_MS = 60_000;
const COOKIE = "studio_session";
const MAX_SESSIONS = 50;

const HEADERS = {
  "Content-Security-Policy": "default-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
  "X-Content-Type-Options": "nosniff",
  // same-origin, not no-referrer: with no-referrer browsers send "Origin: null" on same-origin form
  // POSTs, which the Origin check (correctly) refuses. Cross-origin requests still get no referrer.
  "Referrer-Policy": "same-origin",
  "Cache-Control": "no-store",
};

const STATIC = {
  "/styles.css": ["styles.css", "text/css; charset=utf-8"],
  "/app.js": ["app.js", "text/javascript; charset=utf-8"],
  "/repos.css": ["repos.css", "text/css; charset=utf-8"],
  "/architecture.css": ["architecture.css", "text/css; charset=utf-8"],
  "/architecture-client.js": ["architecture-client.js", "text/javascript; charset=utf-8"],
};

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
  repoCacheMs,
  repoRecheckMs,
} = {}) {
  const csrf = randomBytes(32).toString("hex");
  const launchKey = randomBytes(24).toString("hex");
  const sessions = [];
  let doctorCache = null; // { at, report }
  let doctorFlight = null; // promise of the run in progress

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
        child = spawn(studioBin, args, { cwd, detached: true, stdio: ["ignore", "pipe", "pipe"] });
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
          return { report, timedOut: r.timedOut };
        })
        .finally(() => {
          doctorFlight = null;
        });
    }
    return doctorFlight;
  }

  const repoHealth = createRepoHealth({ studio, csrf: () => csrf, cacheMs: repoCacheMs, recheckMs: repoRecheckMs });

  function cookieValue(req) {
    for (const part of String(req.headers.cookie ?? "").split(";")) {
      const i = part.indexOf("=");
      if (i > 0 && part.slice(0, i).trim() === COOKIE) return part.slice(i + 1).trim();
    }
    return "";
  }

  function authenticated(req) {
    const given = cookieValue(req);
    if (!given) return false;
    let ok = false;
    for (const s of sessions) if (safeEqual(given, s)) ok = true; // no early exit
    return ok;
  }

  const server = createHttpServer(async (req, res) => {
    const send = (status, type, body, extra = {}) => {
      res.writeHead(status, { ...HEADERS, "Content-Type": type, ...extra });
      res.end(body);
    };
    const text = (status, msg, extra) => send(status, "text/plain; charset=utf-8", `${msg}\n`, extra);
    const page = (status, title, msg, extra) => html(status, statusPage(title, msg), extra);
    const FORBIDDEN = ["Request refused", "This request did not come from a dashboard page. Go back to Health and try again."];
    const html = (status, body, extra) => send(status, "text/html; charset=utf-8", body, extra);
    try {
      const port = server.address().port;
      const hosts = [`127.0.0.1:${port}`, `localhost:${port}`];
      if (!hosts.includes(req.headers.host ?? "")) return text(421, "Misdirected request");
      const url = new URL(req.url, `http://${hosts[0]}`);

      if (req.method === "GET" && STATIC[url.pathname]) {
        const [file, type] = STATIC[url.pathname];
        return send(200, type, await readFile(join(HERE, file)));
      }

      // Launch link: a valid key becomes a session cookie, then the key leaves the URL.
      if (req.method === "GET" && url.searchParams.has("k")) {
        if (!safeEqual(url.searchParams.get("k"), launchKey)) return html(401, unauthorizedPage());
        const sid = randomBytes(32).toString("hex");
        sessions.push(sid);
        if (sessions.length > MAX_SESSIONS) sessions.shift();
        return send(303, "text/plain; charset=utf-8", "", {
          Location: ["/settings", "/questions"].includes(url.pathname) ? url.pathname : "/",
          "Set-Cookie": `${COOKIE}=${sid}; HttpOnly; SameSite=Strict; Path=/`,
        });
      }
      if (!authenticated(req)) return html(401, unauthorizedPage());
      if (url.pathname === "/architecture") return architecture(req, url, html, text);

      const known = { "/": "GET", "/settings": "GET, POST", "/questions": "GET", "/recheck": "POST", "/repos": "GET", "/repos/recheck": "POST" };
      const allowed = known[url.pathname];
      if (!allowed) return page(404, "Not found", "There is no dashboard page at this address.");
      if (!allowed.split(", ").includes(req.method)) return page(405, "Method not allowed", "This page cannot be used that way.", { Allow: allowed });

      if (req.method === "GET") {
        const site = req.headers["sec-fetch-site"];
        if (site !== undefined && site !== "same-origin" && site !== "none") return page(403, ...FORBIDDEN);
        if (url.pathname === "/questions") return questions(html);
        if (url.pathname === "/repos") return repoHealth.page(html, { throttled: url.searchParams.get("notice") === "throttled" });
        return url.pathname === "/" ? health(html) : settings(html);
      }

      // POST: same-origin, bounded body, CSRF token.
      if (!sameOrigin(req, hosts)) return page(403, ...FORBIDDEN);
      const form = await readForm(req, res, send);
      if (!form) return;
      if (!safeEqual(form.get("csrf"), csrf)) return page(403, ...FORBIDDEN);
      if (url.pathname === "/recheck") {
        await doctor(true);
        return send(303, "text/plain; charset=utf-8", "", { Location: "/" });
      }
      if (url.pathname === "/repos/recheck") {
        const { throttled } = await repoHealth.get(true);
        return send(303, "text/plain; charset=utf-8", "", { Location: throttled ? "/repos?notice=throttled" : "/repos" });
      }
      return changeSetting(html, form);
    } catch (err) {
      console.error("dashboard error:", err && err.message);
      if (!res.headersSent) send(500, "text/plain; charset=utf-8", "Internal error\n");
      else res.end();
    }
  });
  server.headersTimeout = 5_000;
  server.requestTimeout = 10_000;
  server.launchKey = launchKey;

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
    const unavailable = () =>
      html(502, errorPage("Architecture unavailable", "Could not read architecture/model.json. Run \"npm run architecture:check\" in the studio folder."));
    let model;
    try {
      model = JSON.parse(await readFile(architectureFile, "utf8"));
    } catch {
      return unavailable();
    }
    // Render only a model that passes the schema; a broken one gets the same friendly page, never a 500.
    if (validateModel(model).length > 0) return unavailable();
    return html(200, architecturePage(model, { tour: url.searchParams.get("tour") === "1" }));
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

  async function health(html) {
    const { report, timedOut } = await doctor(false);
    if (!report) {
      const why = timedOut ? "The health check timed out." : "The health check did not return a valid result.";
      return html(502, errorPage("Health check failed", `${why} Run "studio doctor" in a terminal to see why.`));
    }
    return html(200, healthPage(report, csrf));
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

  // questions: read-only list of open questions. Answering comes with remote identity (separate PR).
  async function questions(html) {
    const r = await studio(["questions", "--open", "--json"], QUESTIONS_TIMEOUT_MS);
    let list = null;
    try {
      const parsed = JSON.parse(r.stdout);
      if (Array.isArray(parsed)) list = parsed;
    } catch {
      // stays null
    }
    if (!list) return html(502, errorPage("Questions unavailable", 'Could not read the Director questions. Run "studio questions" in a terminal.'));
    return html(200, questionsPage(list));
  }

  const UNAVAILABLE = ["Settings unavailable", 'Could not read settings. Run "studio config list" in a terminal.'];

  async function settings(html) {
    const rows = await loadSettings();
    if (!rows) return html(502, errorPage(...UNAVAILABLE));
    return html(200, settingsPage(rows, csrf));
  }

  // errorText: first line of studio's output, only when it has the expected shape.
  function errorText(r) {
    const first = (r.stdout + r.stderr).trim().split("\n")[0].trim();
    return /^(invalid value for |unknown key: )/.test(first) && first.length <= 300 ? first : "studio rejected the change.";
  }

  async function changeSetting(html, form) {
    const key = form.get("key") ?? "";
    const value = form.get("value") ?? "";
    const rows = await loadSettings();
    if (!rows) return html(502, errorPage(...UNAVAILABLE));
    // Only keys from the schema reach studio, never free text.
    const row = rows.find((r) => r.key === key);
    if (!row) return html(400, settingsPage(rows, csrf, { ok: false, message: "Unknown setting." }));
    // Security-relevant keys stay on the command line until remote identity exists.
    if (row.cliOnly !== false) return html(403, statusPage("Command line only", `${key} can only be changed with: studio config set ${key} VALUE`));
    if (value.length > 500 || value.includes("\0")) {
      return html(422, settingsPage(rows, csrf, { ok: false, message: `Invalid value for ${key}.` }));
    }
    const r = await studio(["config", "set", key, value], CONFIG_TIMEOUT_MS);
    const fresh = (await loadSettings()) ?? rows;
    if (r.code === 0) return html(200, settingsPage(fresh, csrf, { ok: true, message: `Saved ${key}.` }));
    return html(422, settingsPage(fresh, csrf, { ok: false, message: errorText(r) }));
  }

  return server;
}

// Run directly: studio dashboard. Loopback only.
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.STUDIO_DASHBOARD_PORT || 4317);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    console.error("invalid port");
    process.exit(2);
  }
  const server = createServer();
  server.on("error", (e) => {
    console.error(`dashboard could not start: ${e.message}`);
    process.exit(1);
  });
  server.listen(port, "127.0.0.1", () => {
    // The launch link is a credential: print it here only.
    console.log(`Studio dashboard: open http://127.0.0.1:${port}/?k=${server.launchKey}`);
    console.log("Press Ctrl-C to stop.");
  });
  for (const sig of ["SIGINT", "SIGTERM"]) process.on(sig, () => server.close(() => process.exit(0)));
}
