// OneBit Studio dashboard: local, loopback-only admin UI. Node built-ins only.
// Data comes from `studio doctor --json` and `studio config list --json`;
// changes go through `studio config set KEY VALUE`. No shell is ever used.
import { createServer as createHttpServer } from "node:http";
import { execFile } from "node:child_process";
import { randomBytes, timingSafeEqual } from "node:crypto";
import { readFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import { dirname, join, resolve } from "node:path";
import { healthPage, settingsPage, errorPage } from "./pages.js";

const HERE = dirname(fileURLToPath(import.meta.url));
const REPO = resolve(HERE, "..");
const MAX_BODY = 8 * 1024;
const DOCTOR_TIMEOUT_MS = 30_000;
const CONFIG_TIMEOUT_MS = 10_000;

const HEADERS = {
  "Content-Security-Policy": "default-src 'self'; frame-ancestors 'none'; base-uri 'none'; form-action 'self'",
  "X-Content-Type-Options": "nosniff",
  "Referrer-Policy": "no-referrer",
  "Cache-Control": "no-store",
};

const STATIC = {
  "/styles.css": ["styles.css", "text/css; charset=utf-8"],
  "/app.js": ["app.js", "text/javascript; charset=utf-8"],
};

export function createServer({ studioBin = process.env.STUDIO_BIN || join(REPO, "bin", "studio"), cwd = REPO } = {}) {
  const csrf = randomBytes(32).toString("hex");

  // studio ARGS...: resolves with {code, stdout, stderr}; never rejects.
  const studio = (args, timeout) =>
    new Promise((done) => {
      execFile(studioBin, args, { cwd, timeout, maxBuffer: 4 * 1024 * 1024, encoding: "utf8" }, (err, stdout, stderr) => {
        const code = err ? (typeof err.code === "number" ? err.code : -1) : 0;
        done({ code, stdout, stderr, timedOut: Boolean(err && err.killed), error: err });
      });
    });

  const server = createHttpServer(async (req, res) => {
    const send = (status, type, body, extra = {}) => {
      res.writeHead(status, { ...HEADERS, "Content-Type": type, ...extra });
      res.end(body);
    };
    const html = (status, body) => send(status, "text/html; charset=utf-8", body);
    try {
      const port = server.address().port;
      const hosts = [`127.0.0.1:${port}`, `localhost:${port}`];
      if (!hosts.includes(req.headers.host ?? "")) return send(421, "text/plain; charset=utf-8", "Misdirected request\n");
      const url = new URL(req.url, `http://${hosts[0]}`);

      if (req.method === "GET" && STATIC[url.pathname]) {
        const [file, type] = STATIC[url.pathname];
        return send(200, type, await readFile(join(HERE, file)));
      }
      if (req.method === "GET" && url.pathname === "/") return health(html);
      if (req.method === "GET" && url.pathname === "/settings") return settings(html);
      if (url.pathname === "/settings" && req.method === "POST") {
        if (!sameOrigin(req, hosts)) return send(403, "text/plain; charset=utf-8", "Forbidden\n");
        const form = await readForm(req);
        if (!form) return send(413, "text/plain; charset=utf-8", "Request too large\n");
        if (!tokenOk(form.get("csrf"))) return send(403, "text/plain; charset=utf-8", "Forbidden\n");
        return changeSetting(html, form);
      }
      if (["/", "/settings", ...Object.keys(STATIC)].includes(url.pathname)) {
        return send(405, "text/plain; charset=utf-8", "Method not allowed\n", { Allow: url.pathname === "/settings" ? "GET, POST" : "GET" });
      }
      return send(404, "text/plain; charset=utf-8", "Not found\n");
    } catch (err) {
      console.error("dashboard error:", err && err.message);
      if (!res.headersSent) send(500, "text/plain; charset=utf-8", "Internal error\n");
      else res.end();
    }
  });

  function tokenOk(given) {
    const a = Buffer.from(String(given ?? ""));
    const b = Buffer.from(csrf);
    return a.length === b.length && timingSafeEqual(a, b);
  }

  function sameOrigin(req, hosts) {
    const site = req.headers["sec-fetch-site"];
    if (site !== undefined && site !== "same-origin") return false;
    const origin = req.headers.origin;
    return typeof origin === "string" && hosts.some((h) => origin === `http://${h}`);
  }

  // readForm: parse a small urlencoded body; null when it is too large.
  function readForm(req) {
    return new Promise((done, fail) => {
      let size = 0;
      const chunks = [];
      let over = false;
      req.on("data", (c) => {
        size += c.length;
        if (size > MAX_BODY) over = true;
        else chunks.push(c);
      });
      req.on("end", () => done(over ? null : new URLSearchParams(Buffer.concat(chunks).toString("utf8"))));
      req.on("error", fail);
    });
  }

  async function health(html) {
    const r = await studio(["doctor", "--json"], DOCTOR_TIMEOUT_MS);
    let report = null;
    try {
      const parsed = JSON.parse(r.stdout);
      if (parsed && Array.isArray(parsed.checks)) report = parsed;
    } catch {
      // handled below
    }
    if (!report) {
      const why = r.timedOut ? "The health check timed out." : "The health check did not return a valid result.";
      return html(502, errorPage("Health check failed", `${why} Run "studio doctor" in a terminal to see why.`));
    }
    return html(200, healthPage(report));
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

  async function settings(html, result, status = 200) {
    const rows = await loadSettings();
    if (!rows) return html(502, errorPage("Settings unavailable", 'Could not read settings. Run "studio config list" in a terminal.'));
    return html(status, settingsPage(rows, csrf, result));
  }

  async function changeSetting(html, form) {
    const key = form.get("key") ?? "";
    const value = form.get("value") ?? "";
    const rows = await loadSettings();
    if (!rows) return html(502, errorPage("Settings unavailable", 'Could not read settings. Run "studio config list" in a terminal.'));
    // Only keys from the schema reach studio, never free text.
    if (!rows.some((r) => r.key === key)) {
      return html(400, settingsPage(rows, csrf, { ok: false, message: "Unknown setting." }));
    }
    if (value.length > 500 || value.includes("\0")) {
      return html(422, settingsPage(rows, csrf, { ok: false, message: `Invalid value for ${key}.` }));
    }
    const r = await studio(["config", "set", key, value], CONFIG_TIMEOUT_MS);
    const fresh = (await loadSettings()) ?? rows;
    if (r.code === 0) return html(200, settingsPage(fresh, csrf, { ok: true, message: `Saved ${key}.` }));
    const text = (r.stdout + r.stderr).trim() || "studio rejected the change.";
    return html(422, settingsPage(fresh, csrf, { ok: false, message: text }));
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
  server.listen(port, "127.0.0.1", () => console.log(`Studio dashboard: http://127.0.0.1:${port}/ (Ctrl-C to stop)`));
  for (const sig of ["SIGINT", "SIGTERM"]) process.on(sig, () => server.close(() => process.exit(0)));
}
