// Studio Console over Tailscale: `studio console remote on|off|status` and the doctor check.
// Node built-ins only.
//
// What it is: the Console keeps listening on 127.0.0.1 only. Remote access is a Tailscale Serve web
// handler, <machine>.ts.net:443 -> http://127.0.0.1:<console port>, set up by the Director with
// `studio console remote on`. Funnel (the public internet) is never used. Requests that arrive with the
// ts.net Host are let in only when Serve's identity header names the Director's own Tailscale login AND
// the request comes from one of the devices the Director chose (its tailnet address, the last entry of
// X-Forwarded-For). Both are checked on every request against the stored settings (docs/console-remote.md).
//
// The stored settings: STUDIO_STATE_DIR/console/remote.json, 0600 in a 0700 folder owned by this user,
// never a symbolic link. It is written only by `remote on` (the Director's command; it refuses in an agent
// or CI session, and the deny rules in config/claude-permissions.json block it for agents) and removed by
// `remote off`. It is not a `studio config` key on purpose: agents may run `studio config set`.
//
// Tailscale behaviour this relies on that only a live Serve session can confirm is isolated in the small
// functions below (isRemoteHost, sourceAddress, remoteIdentity, serveProblems) and listed in the live
// verification checklist of docs/console-remote.md.
import { spawnSync } from "node:child_process";
import { accessSync, closeSync, constants, fstatSync, fsyncSync, lstatSync, mkdirSync, openSync, readSync, renameSync, unlinkSync, writeSync, chmodSync } from "node:fs";
import { isIP } from "node:net";
import { createInterface } from "node:readline";
import { randomBytes } from "node:crypto";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { agentMarkers, agentRefusal } from "./agent-markers.js";
import { clean } from "./text.js";

export const REMOTE_FILE = "remote.json";
export const MAX_DEVICES = 16;
const MAX_FILE = 16 * 1024;
const MAX_OUTPUT = 4 * 1024 * 1024;
const READ_TIMEOUT_MS = 15_000;
// `tailscale serve --bg` may wait while the Director enables HTTPS certificates in the admin console.
const APPLY_TIMEOUT_MS = 5 * 60_000;
export const USAGE = "usage: studio console remote on [--device NAME]... | studio console remote off | studio console remote status [--check]";
// The first-use check: how long one forged request may take.
const SELF_CHECK_TIMEOUT_MS = 8_000;

// The machine's MagicDNS name (lower case, no trailing dot): labels, ending in .ts.net.
const LABEL = "[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?";
export const NAME_RE = new RegExp(`^(?=.{1,253}$)${LABEL}(?:\\.${LABEL})*\\.ts\\.net$`);
// A device name as stored and shown: the first label of its MagicDNS name.
export const DEVICE_RE = new RegExp(`^${LABEL}$`);
// The Tailscale login: printable ASCII without spaces or commas (Serve sends it as is only when it is
// ASCII; a comma would be ambiguous with joined duplicate headers). Anything else is refused by `on`.
export const LOGIN_RE = /^[\x21-\x2b\x2d-\x7e]{1,256}$/;
// A node's stable ID as `tailscale status --json` gives it (ID).
export const NODE_ID_RE = /^[A-Za-z0-9]{1,64}$/;

export class RemoteError extends Error {
  constructor(message, code = 2) {
    super(message);
    this.code = code;
  }
}

const isObj = (v) => v !== null && typeof v === "object" && !Array.isArray(v);
const empty = (v) => v === undefined || v === null || v === false || v === "" || v === 0 || (Array.isArray(v) && v.length === 0) || (isObj(v) && Object.keys(v).length === 0);

// normIp S: an IP address in one canonical spelling, or null. IPv4 as is (node:net accepts only plain dotted
// decimal); IPv6 without a zone, in the RFC 5952 form (lower case, no leading zeros, the longest run of two or
// more zero groups, leftmost on a tie, as ::), and an IPv4-mapped IPv6 address (::ffff:a.b.c.d in any
// spelling) as plain IPv4. Every spelling of one address gives the same string, so stored and seen addresses
// compare equal exactly when they are the same address.
export function normIp(s) {
  if (typeof s !== "string") return null;
  let v = s.trim().toLowerCase();
  if (v.startsWith("[") && v.endsWith("]")) v = v.slice(1, -1);
  const zone = v.indexOf("%");
  if (zone !== -1) v = v.slice(0, zone);
  const kind = isIP(v);
  if (kind === 4) return v;
  if (kind !== 6) return null;
  const groups = ipv6Groups(v);
  if (!groups) return null;
  if (groups.slice(0, 5).every((g) => g === 0) && groups[5] === 0xffff) return `${groups[6] >> 8}.${groups[6] & 255}.${groups[7] >> 8}.${groups[7] & 255}`;
  let best = -1;
  let bestLen = 1;
  for (let i = 0; i < 8; ) {
    if (groups[i] !== 0) {
      i++;
      continue;
    }
    let j = i;
    while (j < 8 && groups[j] === 0) j++;
    if (j - i > bestLen) [best, bestLen] = [i, j - i];
    i = j;
  }
  const hex = groups.map((g) => g.toString(16));
  if (best === -1) return hex.join(":");
  return `${hex.slice(0, best).join(":")}::${hex.slice(best + bestLen).join(":")}`;
}

// ipv6Groups V: the eight 16-bit groups of an address node:net already accepted as IPv6, or null. A
// dotted IPv4 tail (::ffff:1.2.3.4) is first written as its two hex groups.
function ipv6Groups(v) {
  let text = v;
  const dot = text.lastIndexOf(":");
  if (text.slice(dot + 1).includes(".")) {
    const q = text.slice(dot + 1).split(".").map((n) => (/^[0-9]{1,3}$/.test(n) ? Number(n) : NaN));
    if (q.length !== 4 || !q.every((n) => n <= 255)) return null;
    text = `${text.slice(0, dot + 1)}${((q[0] << 8) | q[1]).toString(16)}:${((q[2] << 8) | q[3]).toString(16)}`;
  }
  const halves = text.split("::");
  if (halves.length > 2) return null;
  const parse = (h) => (h === "" ? [] : h.split(":").map((g) => (/^[0-9a-f]{1,4}$/.test(g) ? parseInt(g, 16) : NaN)));
  const head = parse(halves[0]);
  const rest = halves.length === 2 ? parse(halves[1]) : [];
  const fill = 8 - head.length - rest.length;
  if (halves.length === 1 ? fill !== 0 : fill < 1) return null;
  const groups = [...head, ...Array(halves.length === 2 ? fill : 0).fill(0), ...rest];
  return groups.every((g) => Number.isInteger(g)) ? groups : null;
}

// dnsName S: a MagicDNS name without its trailing dot, lower case, when it is a ts.net name; else null.
export function dnsName(s) {
  if (typeof s !== "string") return null;
  const v = s.toLowerCase().replace(/\.$/, "");
  return NAME_RE.test(v) ? v : null;
}

const deviceLabel = (s) => {
  const full = dnsName(s);
  return full ? full.split(".")[0] : null;
};

// ---------- the stored settings ----------

// validRemote R: the stored settings in their fixed shape, or null.
//   { v: 1, name, login, port, devices: [{ id, name, ips }], at, selfCheck? }
// selfCheck is the last first-use check's result: { ok: true, at } (a forged device address was refused) or
// { ok: null, at } (it could not run). A failed check turns remote access off, so it is never stored.
export function validRemote(r) {
  if (!isObj(r) || r.v !== 1) return null;
  if (typeof r.name !== "string" || !NAME_RE.test(r.name)) return null;
  if (typeof r.login !== "string" || !LOGIN_RE.test(r.login)) return null;
  if (!Number.isInteger(r.port) || r.port < 1 || r.port > 65535) return null;
  if (typeof r.at !== "string" || Number.isNaN(Date.parse(r.at))) return null;
  if (!Array.isArray(r.devices) || r.devices.length < 1 || r.devices.length > MAX_DEVICES) return null;
  const devices = [];
  const seen = new Set();
  for (const d of r.devices) {
    if (!isObj(d) || typeof d.id !== "string" || !NODE_ID_RE.test(d.id) || typeof d.name !== "string" || !DEVICE_RE.test(d.name)) return null;
    if (!Array.isArray(d.ips) || d.ips.length < 1 || d.ips.length > 4) return null;
    const ips = [];
    for (const ip of d.ips) {
      if (normIp(ip) !== ip || seen.has(ip)) return null;
      seen.add(ip);
      ips.push(ip);
    }
    if (seen.has(`id:${d.id}`) || seen.has(`name:${d.name}`)) return null;
    seen.add(`id:${d.id}`);
    seen.add(`name:${d.name}`);
    devices.push({ id: d.id, name: d.name, ips });
  }
  let selfCheck;
  if (r.selfCheck !== undefined) {
    const c = r.selfCheck;
    if (!isObj(c) || (c.ok !== true && c.ok !== null) || typeof c.at !== "string" || Number.isNaN(Date.parse(c.at))) return null;
    selfCheck = { ok: c.ok, at: c.at };
  }
  return { v: 1, name: r.name, login: r.login, port: r.port, devices, at: r.at, ...(selfCheck ? { selfCheck } : {}) };
}

const uid = () => (typeof process.getuid === "function" ? process.getuid() : null);

// privateDir DIR {create}: DIR when it is a directory of ours alone (not a link, owned by this user, 0700).
function privateDir(dir, { create }) {
  if (create) mkdirSync(dir, { recursive: true, mode: 0o700 });
  const st = lstatSync(dir, { throwIfNoEntry: false });
  if (!st) return null;
  if (st.isSymbolicLink() || !st.isDirectory()) throw new RemoteError(`${dir} is not a directory (a symbolic link is refused)`, 1);
  if (uid() !== null && st.uid !== uid()) throw new RemoteError(`${dir} is not owned by this user`, 1);
  if ((st.mode & 0o077) !== 0) {
    if (!create) throw new RemoteError(`${dir} can be read by other users; expected mode 700`, 1);
    chmodSync(dir, 0o700);
  }
  return dir;
}

function consoleDir(stateDir, create) {
  if (typeof stateDir !== "string" || !stateDir.startsWith("/")) throw new RemoteError("STUDIO_STATE_DIR must be an absolute path (run this through bin/studio)", 1);
  if (!privateDir(stateDir, { create })) return null;
  return privateDir(join(stateDir, "console"), { create });
}

export const remoteFile = (stateDir) => join(stateDir, "console", REMOTE_FILE);

// readRemote STATE: { settings } | { missing: true } | { invalid: why }. Never throws.
export function readRemote(stateDir) {
  let fd;
  try {
    const dir = consoleDir(stateDir, false);
    if (!dir) return { missing: true };
    try {
      fd = openSync(join(dir, REMOTE_FILE), constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
    } catch (e) {
      if (e.code === "ENOENT") return { missing: true };
      return { invalid: e.code === "ELOOP" || e.code === "EMLINK" ? "it is a symbolic link" : "it cannot be read" };
    }
    const st = fstatSync(fd);
    if (!st.isFile()) return { invalid: "it is not a regular file" };
    if (uid() !== null && st.uid !== uid()) return { invalid: "it is not owned by this user" };
    if ((st.mode & 0o077) !== 0) return { invalid: "other users can read it; expected mode 600" };
    if (st.size > MAX_FILE) return { invalid: "it is too large" };
    const buf = Buffer.alloc(MAX_FILE + 1);
    const n = readSync(fd, buf, 0, buf.length, 0);
    let parsed = null;
    try {
      parsed = JSON.parse(buf.subarray(0, n).toString("utf8"));
    } catch {
      parsed = null;
    }
    const settings = validRemote(parsed);
    return settings ? { settings } : { invalid: "it is not in the expected shape" };
  } catch (e) {
    return { invalid: e instanceof RemoteError ? e.message : "it cannot be read" };
  } finally {
    if (fd !== undefined) closeSync(fd);
  }
}

// writeRemote STATE SETTINGS: atomically (a fresh 0600 file, then a rename). Throws for an invalid shape.
export function writeRemote(stateDir, settings) {
  const rec = validRemote(settings);
  if (!rec) throw new RemoteError("refusing to store invalid remote settings", 1);
  const dir = consoleDir(stateDir, true);
  const tmp = join(dir, `.remote-${randomBytes(8).toString("hex")}.tmp`);
  const fd = openSync(tmp, constants.O_WRONLY | constants.O_CREAT | constants.O_EXCL | constants.O_NOFOLLOW, 0o600);
  try {
    writeSync(fd, `${JSON.stringify(rec, null, 2)}\n`);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  try {
    renameSync(tmp, join(dir, REMOTE_FILE));
  } catch (e) {
    try { unlinkSync(tmp); } catch { /* already gone */ }
    throw e;
  }
  return rec;
}

// removeRemote STATE: true when the file was there and is now gone.
export function removeRemote(stateDir) {
  try {
    unlinkSync(remoteFile(stateDir));
    return true;
  } catch (e) {
    if (e.code === "ENOENT") return false;
    throw e;
  }
}

// createRemoteReader STATE {cacheMs, now}: () => the stored settings or null (off, missing or invalid).
// The file is read again after cacheMs (at most 2 seconds), so `remote off` or a shorter device list cuts
// access at once.
export function createRemoteReader(stateDir, { cacheMs = 1000, now = Date.now } = {}) {
  let kept = null;
  const ms = Math.min(Math.max(0, cacheMs), 2000);
  return () => {
    if (!stateDir) return null;
    const t = now();
    if (kept && t - kept.at < ms && t >= kept.at) return kept.value;
    const r = readRemote(stateDir);
    kept = { at: t, value: r.settings ?? null };
    return kept.value;
  };
}

// ---------- what a request carries (assumptions about Serve: docs/console-remote.md, live checklist) ----------

// isRemoteHost HOST NAME: the Host header Serve forwards for the stored name, with or without :443.
export function isRemoteHost(host, name) {
  if (typeof host !== "string" || typeof name !== "string" || !NAME_RE.test(name)) return false;
  const h = host.toLowerCase();
  return h === name || h === `${name}:443`;
}

// sourceAddress XFF: the address of the device the request came from: the LAST entry of
// X-Forwarded-For (Serve's own; anything before it could come from the client), or null.
export function sourceAddress(xff) {
  if (typeof xff !== "string" || xff.length > 1024) return null;
  const parts = xff.split(",");
  return normIp(parts[parts.length - 1]);
}

// remoteIdentity HEADERS SETTINGS {allowed}: { login, device } when the request names the stored login
// exactly (case-sensitive) in Tailscale-User-Login and comes from an address of an allowlisted device; else
// null. allowed(device, ip) is the live check (the device still exists with that address); it is optional.
export function remoteIdentity(headers, settings, { allowed } = {}) {
  if (!isObj(headers) || !settings) return null;
  const login = headers["tailscale-user-login"];
  if (typeof login !== "string" || login !== settings.login) return null;
  const ip = sourceAddress(headers["x-forwarded-for"]);
  if (!ip) return null;
  const device = settings.devices.find((d) => d.ips.includes(ip));
  if (!device) return null;
  if (allowed && !allowed(device, ip)) return null;
  return { login, device: { id: device.id, name: device.name }, ip };
}

// ---------- tailscale status --json ----------

// parseStatus J: what `tailscale status --json` says, reduced to what remote access needs, or null.
// devices: the peers that are not tagged and belong to the same user as this machine (the Director's own).
export function parseStatus(j) {
  if (!isObj(j) || !isObj(j.Self)) return null;
  const self = j.Self;
  const userId = self.UserID;
  const user = isObj(j.User) && userId !== undefined ? j.User[String(userId)] : null;
  const peers = [];
  for (const p of Object.values(isObj(j.Peer) ? j.Peer : {})) {
    if (!isObj(p)) continue;
    const tagged = Array.isArray(p.Tags) && p.Tags.length > 0;
    peers.push({
      id: typeof p.ID === "string" && NODE_ID_RE.test(p.ID) ? p.ID : "",
      name: deviceLabel(p.DNSName) ?? "",
      os: clean(p.OS, 20),
      online: p.Online === true,
      ips: (Array.isArray(p.TailscaleIPs) ? p.TailscaleIPs : []).map(normIp).filter(Boolean),
      tagged,
      mine: !tagged && userId !== undefined && p.UserID === userId,
    });
  }
  return {
    running: j.BackendState === "Running",
    name: dnsName(self.DNSName),
    selfTagged: Array.isArray(self.Tags) && self.Tags.length > 0,
    self: { id: typeof self.ID === "string" && NODE_ID_RE.test(self.ID) ? self.ID : "", ips: (Array.isArray(self.TailscaleIPs) ? self.TailscaleIPs : []).map(normIp).filter(Boolean) },
    login: isObj(user) && typeof user.LoginName === "string" ? user.LoginName : null,
    peers,
    devices: peers.filter((p) => p.mine && p.id && p.name && p.ips.length),
  };
}

// liveCheck SETTINGS STATUS: (device, ip) => true when the stored device still exists as one of the
// Director's untagged devices with exactly the stored addresses, and ip is one of its own addresses.
export function liveCheck(settings, status) {
  if (!settings || !status) return null;
  const owner = new Map();
  for (const p of status.peers) for (const ip of p.ips) owner.set(ip, p);
  return (device, ip) => {
    const live = owner.get(ip);
    if (!live || live.id !== device.id || !live.mine) return false;
    const stored = settings.devices.find((d) => d.id === device.id);
    return Boolean(stored) && sameSet(stored.ips, live.ips);
  };
}

const sameSet = (a, b) => a.length === b.length && a.every((x) => b.includes(x));

// ---------- tailscale serve status --json ----------

const SERVE_KEYS = ["TCP", "Web", "AllowFunnel", "Services", "Foreground"];
export const consoleTarget = (port) => `http://127.0.0.1:${port}`;

// serveProblems CFG {name, port}: every way the node's serve config differs from exactly one web handler
// <name>:443 / -> http://127.0.0.1:<port> (HTTPS, no other ports or paths, no plain HTTP, no TCP or
// TLS-terminated TCP forwarders, no Services, no app capabilities, Funnel off everywhere, no foreground
// session). An empty list means it is exactly that.
export function serveProblems(cfg, { name, port }) {
  const out = [];
  if (!isObj(cfg)) return ["the serve config could not be read"];
  for (const k of Object.keys(cfg)) if (!SERVE_KEYS.includes(k) && !empty(cfg[k])) out.push(`an unknown serve setting (${clean(k, 40)})`);
  const host = `${name}:443`;
  const tcp = isObj(cfg.TCP) ? cfg.TCP : {};
  if (!empty(cfg.TCP) && !isObj(cfg.TCP)) out.push("an unreadable TCP section");
  for (const [p, h] of Object.entries(tcp)) {
    if (p !== "443") {
      out.push(`a listener on port ${clean(p, 10)}`);
      continue;
    }
    if (!isObj(h) || h.HTTPS !== true) out.push("port 443 is not an HTTPS listener");
    for (const [k, v] of Object.entries(isObj(h) ? h : {})) if (k !== "HTTPS" && !empty(v)) out.push(`port 443 also has ${clean(k, 30)} set (a plain HTTP or TCP forwarder)`);
  }
  if (!Object.hasOwn(tcp, "443")) out.push("no HTTPS listener on port 443");
  const web = isObj(cfg.Web) ? cfg.Web : {};
  if (!empty(cfg.Web) && !isObj(cfg.Web)) out.push("an unreadable Web section");
  for (const [hp, w] of Object.entries(web)) {
    if (hp !== host) {
      out.push(`a web handler for ${clean(hp, 300)}`);
      continue;
    }
    const handlers = isObj(w) && isObj(w.Handlers) ? w.Handlers : {};
    for (const k of Object.keys(isObj(w) ? w : {})) if (k !== "Handlers" && !empty(w[k])) out.push(`${clean(k, 30)} set on ${clean(hp, 300)}`);
    for (const [path, h] of Object.entries(handlers)) {
      if (path !== "/") {
        out.push(`a handler at path ${clean(path, 100)}`);
        continue;
      }
      if (!isObj(h) || h.Proxy !== consoleTarget(port)) out.push(`the handler at / does not forward to ${consoleTarget(port)}`);
      for (const [k, v] of Object.entries(isObj(h) ? h : {})) if (k !== "Proxy" && !empty(v)) out.push(`the handler at / also has ${clean(k, 30)} set${k === "AcceptAppCaps" ? " (app capabilities)" : ""}`);
    }
    if (!Object.hasOwn(handlers, "/")) out.push(`no handler at / on ${clean(hp, 300)}`);
  }
  if (!Object.hasOwn(web, host)) out.push(`no web handler for ${host}`);
  if (!empty(cfg.AllowFunnel)) {
    const on = isObj(cfg.AllowFunnel) ? Object.keys(cfg.AllowFunnel).filter((k) => !empty(cfg.AllowFunnel[k])) : ["?"];
    if (on.length) out.push(`Funnel (public internet access) is on for ${on.map((k) => clean(k, 300)).join(", ")}`);
  }
  if (!empty(cfg.Services)) out.push(`Tailscale Services are configured (${isObj(cfg.Services) ? Object.keys(cfg.Services).map((k) => clean(k, 60)).join(", ") : "?"})`);
  if (!empty(cfg.Foreground)) out.push("a foreground serve session is running (tailscale serve without --bg)");
  return out;
}

// pointsAtPort V PORT: a Proxy or TCPForward value that reaches PORT on this machine's loopback.
function pointsAtPort(v, port) {
  if (typeof v !== "string") return false;
  const s = v.trim();
  if (s === String(port)) return true;
  const m = /^(?:[a-z+]+:\/\/)?(?:127\.0\.0\.1|localhost|\[::1\]|0\.0\.0\.0)?:(\d{1,5})(?:\/.*)?$/i.exec(s);
  return Boolean(m) && Number(m[1]) === port;
}

// consoleHandlers CFG PORT: where the serve config (anywhere: web handlers, TCP forwarders, Services,
// foreground sessions) forwards to the Console's port.
export function consoleHandlers(cfg, port) {
  const found = [];
  const walk = (v, path, depth) => {
    if (depth > 12 || !isObj(v)) return;
    for (const [k, x] of Object.entries(v)) {
      if ((k === "Proxy" || k === "TCPForward") && pointsAtPort(x, port)) found.push(path.join(" ") || "(top level)");
      else walk(x, [...path, clean(k, 300)], depth + 1);
    }
  };
  walk(cfg, [], 0);
  return found;
}

// ourHandler CFG NAME PORT: the 443 / handler on NAME forwards to the Console's port.
export function ourHandler(cfg, name, port) {
  const h = isObj(cfg) && isObj(cfg.Web) && isObj(cfg.Web[`${name}:443`]) && isObj(cfg.Web[`${name}:443`].Handlers) ? cfg.Web[`${name}:443`].Handlers["/"] : null;
  return isObj(h) && pointsAtPort(h.Proxy, port);
}

// othersOn443 CFG NAMES: what port 443's listener carries besides the Console's handler at / on NAMES: web
// handlers for other names, other paths, and TCP forwarders on 443. `serve --https=443 off` would remove them too.
export function othersOn443(cfg, names) {
  if (!isObj(cfg)) return [];
  const out = [];
  const web = isObj(cfg.Web) ? cfg.Web : {};
  for (const [hp, w] of Object.entries(web)) {
    if (!/:443$/.test(hp) || empty(w)) continue;
    const handlers = isObj(w) && isObj(w.Handlers) ? w.Handlers : {};
    if (!names.includes(hp.slice(0, -4))) out.push(`a web handler for ${clean(hp, 300)}`);
    else for (const path of Object.keys(handlers)) if (path !== "/" && !empty(handlers[path])) out.push(`a handler at path ${clean(path, 100)} on ${clean(hp, 300)}`);
  }
  const tcp = isObj(cfg.TCP) && isObj(cfg.TCP["443"]) ? cfg.TCP["443"] : {};
  for (const [k, v] of Object.entries(tcp)) if (k !== "HTTPS" && !empty(v)) out.push(`${clean(k, 30)} on port 443`);
  return out;
}

// serveSummary CFG: what a serve config shares, one short phrase each (empty when it shares nothing).
// Funnel comes first: it is the public internet.
export function serveSummary(cfg) {
  if (!isObj(cfg)) return [];
  const out = [];
  const keys = (v) => (isObj(v) ? Object.keys(v).filter((k) => !empty(v[k])) : empty(v) ? [] : ["?"]);
  const funnel = keys(cfg.AllowFunnel);
  if (funnel.length) out.push(`Funnel (public internet access) is on for ${funnel.map((k) => clean(k, 300)).join(", ")}`);
  for (const p of keys(cfg.TCP)) out.push(`a listener on port ${clean(p, 10)}`);
  for (const hp of keys(cfg.Web)) out.push(`a web handler for ${clean(hp, 300)}`);
  if (!empty(cfg.Services)) out.push("Tailscale Services");
  if (!empty(cfg.Foreground)) out.push("a foreground serve session");
  for (const k of Object.keys(cfg)) if (!SERVE_KEYS.includes(k) && !empty(cfg[k])) out.push(`an unknown serve setting (${clean(k, 40)})`);
  return out;
}

export const serveEmpty = (cfg) => isObj(cfg) && Object.values(cfg).every(empty);

// ---------- the tailscale binary ----------

// The binary is found in a fixed list, never from a setting: `tailscale` on PATH (absolute entries only),
// the macOS app's own CLI, then the Linux package's.
export const TAILSCALE_PATHS = Object.freeze(["/Applications/Tailscale.app/Contents/MacOS/Tailscale", "/usr/bin/tailscale"]);
const executable = (p) => {
  try {
    accessSync(p, constants.X_OK);
    return lstatSync(p).isDirectory() === false;
  } catch {
    return false;
  }
};
export function findTailscale({ env = process.env, isExec = executable } = {}) {
  for (const dir of String(env.PATH ?? "").split(":")) {
    if (!dir.startsWith("/")) continue;
    const p = join(dir, "tailscale");
    if (isExec(p)) return p;
  }
  return TAILSCALE_PATHS.find((p) => isExec(p)) ?? null;
}

// runTailscale BIN ARGS {inherit, timeoutMs}: { code, stdout }. No shell; NODE_OPTIONS dropped.
export function runTailscale(bin, args, { inherit = false, timeoutMs = READ_TIMEOUT_MS, env = process.env } = {}) {
  const childEnv = { ...env };
  delete childEnv.NODE_OPTIONS;
  const r = spawnSync(bin, args, { encoding: "utf8", timeout: timeoutMs, maxBuffer: MAX_OUTPUT, env: childEnv, stdio: inherit ? "inherit" : ["ignore", "pipe", "pipe"] });
  return { code: typeof r.status === "number" ? r.status : -1, stdout: typeof r.stdout === "string" ? r.stdout : "" };
}

// readJson RUN BIN ARGS: the parsed JSON a read-only command prints, or null.
function readJson(run, bin, args) {
  const r = run(bin, args);
  if (r.code !== 0) return null;
  try {
    return JSON.parse(r.stdout);
  } catch {
    return null;
  }
}
export const readStatus = (run, bin) => readJson(run, bin, ["status", "--json"]);
export const readServe = (run, bin) => readJson(run, bin, ["serve", "status", "--json"]);

// ---------- doctor ----------

// doctorFindings {stored, port, bin, status, serve}: the doctor records, each
// { kind: "main" | "unlisted" (one combined information line) | "stale" | "selfcheck", status, name, title, fix, detail }. stored is readRemote()'s result,
// status parseStatus()'s (or null) and serve the parsed serve config (or null).
export function doctorFindings({ stored, port, bin, status, serve }) {
  const main = (st, title, fix = "", detail = "") => ({ kind: "main", status: st, name: "", title, fix, detail });
  if (stored.invalid) return [main("fail", `the remote access settings file is not usable: ${stored.invalid}`, "bin/studio console remote off", "Remote access is refused while the file is not usable. Turning it off removes the file and the serve handler; then turn it on again if you want it.")];
  const s = stored.settings;
  if (!s) {
    if (!bin || !serve) return [main("info", "remote access is off (the Console answers on this machine only)")];
    const at = consoleHandlers(serve, port);
    const others = serveSummary(serve);
    const also = others.length ? ` This machine also shares: ${others.join("; ")}.` : "";
    if (at.length) return [main("fail", `remote access is off, but Tailscale serve forwards to the Console's port ${port} (${at.join("; ")})`, "tailscale serve --https=443 off", `Only studio console remote on may expose the Console, with your device list. Remove this handler (tailscale serve status shows it), then use studio console remote on if you want remote access.${also}`)];
    if (others.length) return [main("warn", `remote access is off, but this machine shares something else over Tailscale: ${others.join("; ")}`, "tailscale serve status (remove what you did not mean to share)", "Nothing forwards to the Console, but another Tailscale serve or Funnel setting is on. Funnel puts it on the public internet. studio console remote on will refuse to start until it is removed.")];
    return [main("pass", "remote access is off and nothing forwards to the Console")];
  }
  if (!bin) return [main("fail", "remote access is on, but Tailscale is not installed", "bin/studio console remote off")];
  if (!status || !status.running) return [main("fail", "remote access is on, but Tailscale is not running", "open Tailscale and sign in, or bin/studio console remote off")];
  const out = [];
  const problems = [];
  if (status.name !== s.name) problems.push(`this machine's Tailscale name is now ${status.name ?? "unknown"}, not the stored ${s.name}`);
  if (s.port !== port) problems.push(`it was set up for port ${s.port}, but the Console's port is ${port}`);
  if (!serve) problems.push("tailscale serve status --json could not be read");
  else problems.push(...serveProblems(serve, { name: s.name, port: s.port }));
  if (problems.length) {
    out.push(main("fail", `remote access is on, but the Tailscale serve config is not exactly the Console's one handler: ${problems.join("; ")}`, "remove the other serve settings (tailscale serve status shows them), or bin/studio console remote off",
      `Remote access needs exactly one serve handler, ${s.name}:443 to ${consoleTarget(s.port)}, and nothing else on this machine: no other ports or paths, no plain HTTP, no TCP forwarders, no Services, no app capabilities and no Funnel.`));
  } else {
    out.push(main("pass", `remote access is on: https://${s.name}/ for ${s.devices.map((d) => d.name).join(", ")}`));
  }
  // Not being on the list is the normal, safe state (the Console refuses that device with 403), so these are
  // one information line, never a warning.
  const listed = new Set(s.devices.map((d) => d.id));
  const unlisted = status.devices.filter((d) => !listed.has(d.id));
  if (unlisted.length) {
    const n = unlisted.length;
    out.push({ kind: "unlisted", status: "info", name: "", title: `${n} other ${n === 1 ? "device" : "devices"} of yours ${n === 1 ? "is" : "are"} not allowed to use the Console (this is the safe default): ${unlisted.map((d) => d.name).join(", ")}. To allow ${n === 1 ? "it" : "one"}, run studio console remote on again.`, fix: "", detail: "" });
  }
  for (const d of s.devices) {
    const live = status.peers.find((p) => p.id === d.id);
    if (!live || !live.mine) out.push({ kind: "stale", status: "warn", name: d.name, title: `the allowed device ${d.name} no longer exists as your device on this tailnet`, fix: "bin/studio console remote on (choose the devices again)", detail: "The Console refuses it until you choose the devices again." });
    else if (!sameSet(d.ips, live.ips)) out.push({ kind: "stale", status: "warn", name: d.name, title: `the allowed device ${d.name} has other tailnet addresses than when it was chosen`, fix: "bin/studio console remote on (choose the devices again)", detail: "The Console refuses it until you choose the devices again." });
  }
  if (s.selfCheck?.ok !== true) {
    out.push({ kind: "selfcheck", status: "warn", name: "", title: `remote access is on, but its first-use check has not passed (${s.selfCheck ? "it could not run" : "it has not run"})`, fix: "bin/studio console remote status --check",
      detail: "The check sends this machine's own request with a forged device address and expects 403. Until it passes, nothing has shown that Tailscale replaces an address a client sends. It needs the Console running." });
  }
  return out;
}

// ---------- the first-use check ----------

// selfCheck SETTINGS {status, fetch, consoleUp}: { ok: true } when the Console refused both forged requests from
// this machine (403); { ok: false, statuses } when either got anything else; { ok: null, why } when it could
// not run. Two requests to https://<name>/health, no cookie, no redirects, normal TLS verification: one with a
// forged X-Forwarded-For (the first allowed device's first address), one with that and a forged
// Tailscale-User-Login (the stored login). This machine is not on the list, so Serve's own headers must make
// both a 403; anything else means a value the client sent got through.
export async function selfCheck(settings, { status, fetch, consoleUp }) {
  if (!status || !status.self) return { ok: null, why: "Tailscale's status could not be read" };
  const mine = settings.devices.some((d) => (status.self.id && d.id === status.self.id) || d.ips.some((ip) => status.self.ips.includes(ip)));
  if (mine) return { ok: null, why: "this machine is itself on the device list, so it cannot play a device that is not" };
  if (!(await consoleUp(settings.port))) return { ok: null, why: `the Console is not running on port ${settings.port} (start it with studio console)` };
  const forged = settings.devices[0].ips[0];
  const url = `https://${settings.name}/health`;
  const results = [];
  for (const headers of [{ "X-Forwarded-For": forged }, { "X-Forwarded-For": forged, "Tailscale-User-Login": settings.login }]) {
    try {
      results.push({ status: await fetch(url, headers) });
    } catch (e) {
      results.push({ error: clean(e?.cause?.code ?? e?.name ?? "error", 40) });
    }
  }
  if (results.some((r) => r.status !== undefined && r.status !== 403)) return { ok: false, statuses: results.map((r) => r.status ?? r.error) };
  const failed = results.find((r) => r.error);
  if (failed) return { ok: null, why: `https://${settings.name}/ could not be reached from this machine (${failed.error})` };
  return { ok: true };
}

// forgedFetch URL HEADERS: the status of one GET, with no cookie, no redirect followed, normal TLS checks and a
// short timeout. The body is not read.
async function forgedFetch(url, headers) {
  const r = await fetch(url, { method: "GET", headers, redirect: "manual", cache: "no-store", credentials: "omit", signal: AbortSignal.timeout(SELF_CHECK_TIMEOUT_MS) });
  try { await r.body?.cancel(); } catch { /* nothing to read */ }
  return r.status;
}

// runningConsole STATEDIR PORT: the Console that owns STATEDIR/console/session.json answers its identity
// challenge on PORT (dashboard/console-session.js; the launch key stays in this process).
async function runningConsole(stateDir, port) {
  const cs = await import("../dashboard/console-session.js");
  try {
    const found = cs.readBootstrap(stateDir);
    if (found.missing || found.record.port !== port) return false;
    return await cs.checkIdentity(port, found.record.key);
  } catch {
    return false;
  }
}

// gather ENV RUN BIN: the doctor's inputs, read-only (status --json and serve status --json only).
function gather(env, run, bin) {
  const stored = readRemote(env.STUDIO_STATE_DIR);
  const port = consolePort(env);
  const status = bin ? parseStatus(readStatus(run, bin)) : null;
  const serve = bin && status && status.running ? readServe(run, bin) : null;
  return { stored, port, bin, status, serve };
}

// One record per line, fields separated by the unit separator (0x1f; clean() turns any in a value into a space).
export const SEP = "\u001f";
export const doctorLine = (f) => [f.kind, f.status, f.name, f.title, f.fix, f.detail].map((x) => clean(x, 2000)).join(SEP);

// ---------- the commands ----------

function consolePort(env) {
  const p = String(env.STUDIO_DASHBOARD_PORT ?? "4317");
  if (!/^[0-9]{1,5}$/.test(p) || Number(p) < 1 || Number(p) > 65535) throw new RemoteError("the Console's port (STUDIO_DASHBOARD_PORT) must be a number from 1 to 65535");
  return Number(p);
}

// currentPort ENV: the Console's port when STUDIO_DASHBOARD_PORT is valid, else null (off never refuses on it).
function currentPort(env) {
  try {
    return consolePort(env);
  } catch {
    return null;
  }
}

function refuseAgents(env, what) {
  const markers = agentMarkers(env);
  if (markers.length) throw new RemoteError(agentRefusal(what, markers));
}

function needTailscale(ctx) {
  const bin = ctx.find();
  if (!bin) throw new RemoteError("Tailscale is not installed (looked for tailscale on PATH, the Tailscale app and /usr/bin/tailscale)", 1);
  return bin;
}

const describeDevice = (d) => `${d.name}  (${d.os || "unknown system"}, ${d.online ? "online" : "offline"})`;

// pickDevices CTX CANDIDATES NAMES: the devices chosen with --device flags, or interactively on a terminal.
async function pickDevices(ctx, candidates, names) {
  if (names.length) {
    const chosen = [];
    for (const n of names) {
      const d = candidates.find((c) => c.name === n);
      if (!d) throw new RemoteError(`${clean(n, 64)} is not one of your untagged devices on this tailnet. They are: ${candidates.map((c) => c.name).join(", ")}`);
      if (!chosen.includes(d)) chosen.push(d);
    }
    return chosen;
  }
  if (!ctx.isTTY) throw new RemoteError(`choose the devices that may use the Console with --device NAME (one flag per device). Your untagged devices: ${candidates.map((c) => c.name).join(", ")}`);
  ctx.out("Your devices on this tailnet (signed in as you, not tagged):\n");
  candidates.forEach((d, i) => ctx.out(`  ${i + 1}. ${describeDevice(d)}\n`));
  const answer = String((await ctx.ask("Which of them may use Studio Console? Type their numbers (for example: 1 or 1 3), or press Enter to cancel: ")) ?? "").trim();
  if (!answer) throw new RemoteError("cancelled; nothing was changed");
  if (!/^[0-9]{1,2}(?:[\s,]+[0-9]{1,2})*$/.test(answer)) throw new RemoteError("type the numbers from the list, separated by spaces; nothing was changed");
  const chosen = [];
  for (const t of answer.split(/[\s,]+/)) {
    const d = candidates[Number(t) - 1];
    if (!d) throw new RemoteError(`there is no device ${t} in the list; nothing was changed`);
    if (!chosen.includes(d)) chosen.push(d);
  }
  return chosen;
}

function parseOn(args) {
  const names = [];
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--device" && i + 1 < args.length) names.push(args[++i]);
    else throw new RemoteError(USAGE);
  }
  if (names.length > MAX_DEVICES) throw new RemoteError(`at most ${MAX_DEVICES} devices`);
  return names;
}

async function on(args, ctx) {
  const names = parseOn(args);
  refuseAgents(ctx.env, "Turning on remote access");
  const port = consolePort(ctx.env);
  const stateDir = ctx.env.STUDIO_STATE_DIR;
  const bin = needTailscale(ctx);
  const status = parseStatus(readStatus(ctx.run, bin));
  if (!status) throw new RemoteError("tailscale status --json could not be read; is Tailscale running and signed in?", 1);
  if (!status.running) throw new RemoteError("Tailscale is not running or not signed in; open it and sign in first", 1);
  if (!status.name) throw new RemoteError("this machine has no ts.net name (turn on MagicDNS for the tailnet)", 1);
  if (status.selfTagged) throw new RemoteError("this machine is tagged, so its Tailscale user is not you; remote access needs this machine signed in as you", 1);
  if (typeof status.login !== "string" || !LOGIN_RE.test(status.login)) throw new RemoteError("your Tailscale login could not be read, or has characters the Console cannot compare safely (only plain ASCII without spaces or commas)", 1);
  if (!status.devices.length) throw new RemoteError("you have no other untagged device on this tailnet; sign in to Tailscale on your phone first", 1);
  const serve = readServe(ctx.run, bin);
  if (!serve) throw new RemoteError("tailscale serve status --json could not be read; nothing was changed", 1);
  const ours = serveProblems(serve, { name: status.name, port }).length === 0;
  if (!ours && !serveEmpty(serve)) {
    const what = serveProblems(serve, { name: status.name, port }).filter((p) => !/^no (HTTPS listener|web handler|handler at)/.test(p));
    throw new RemoteError(`this machine already has other Tailscale serve or funnel settings: ${what.join("; ") || "a different handler"}.\nRemote access needs to be the only one. See them with: tailscale serve status\nRemove them (for example tailscale serve --https=<port> off, or tailscale serve reset to clear all of them), then run studio console remote on again. Nothing was changed.`);
  }
  const chosen = await pickDevices(ctx, status.devices, names);
  const settings = writeRemote(stateDir, {
    v: 1, name: status.name, login: status.login, port, at: new Date(ctx.now()).toISOString(),
    devices: chosen.map((d) => ({ id: d.id, name: d.name, ips: d.ips.slice(0, 4) })),
  });
  if (!ours) {
    ctx.out(`Setting up Tailscale serve: https://${status.name}/ -> ${consoleTarget(port)} (tailnet only, never Funnel)\n`);
    const r = ctx.run(bin, ["serve", "--bg", "--https=443", consoleTarget(port)], { inherit: true, timeoutMs: APPLY_TIMEOUT_MS });
    const after = readServe(ctx.run, bin);
    const problems = after ? serveProblems(after, { name: status.name, port }) : ["tailscale serve status --json could not be read"];
    if (r.code !== 0 || problems.length) {
      removeRemote(stateDir);
      if (after && ourHandler(after, status.name, port)) ctx.run(bin, ["serve", "--https=443", "off"], { timeoutMs: READ_TIMEOUT_MS });
      throw new RemoteError(`tailscale serve did not end up with exactly the Console's handler (${r.code !== 0 ? `exit ${r.code}` : problems.join("; ")}); remote access stays off and the handler was removed again`, 1);
    }
  }
  if (!(await firstUseCheck(ctx, settings, status))) return 1;
  ctx.out(`Remote access is on: https://${settings.name}/\n`);
  ctx.out(`Allowed devices: ${settings.devices.map((d) => d.name).join(", ")}\n`);
  ctx.out("Open the address on one of those devices (Tailscale on). Every request is checked against your Tailscale login and this list; studio console remote off ends it at once.\n");
  return 0;
}

// firstUseCheck CTX SETTINGS STATUS: run the check, record its result, and say it in one line. A failure
// turns remote access off at once (the same steps as off) and returns false.
async function firstUseCheck(ctx, settings, status) {
  const stateDir = ctx.env.STUDIO_STATE_DIR;
  const r = await selfCheck(settings, { status, fetch: ctx.fetch, consoleUp: (port) => ctx.consoleUp(stateDir, port) });
  if (r.ok === false) {
    ctx.err(`First-use check FAILED: a request from this machine with a forged device address was answered ${r.statuses.join(" and ")}, not 403. Tailscale passed a client-supplied address through to the Console, so remote access is being turned off now.\n`);
    turnOff(ctx, { settings });
    ctx.err("Remote access is off. Do not turn it on again until a Tailscale update fixes this (docs/console-remote.md, live verification).\n");
    return false;
  }
  const at = new Date(ctx.now()).toISOString();
  // Written only while these are still the stored settings (same remote on), so it never revives an older one.
  const now = readRemote(stateDir).settings;
  if (now && now.at === settings.at) writeRemote(stateDir, { ...now, selfCheck: { ok: r.ok, at } });
  if (r.ok) ctx.out("Checked: a forged device address is refused.\n");
  else ctx.err(`Warning: the first-use check could not run: ${r.why}. Remote access stays on; run studio console remote status --check once the Console is running. Until it passes, studio doctor warns.\n`);
  return true;
}

function off(args, ctx) {
  if (args.length) throw new RemoteError(USAGE);
  refuseAgents(ctx.env, "Turning off remote access");
  return turnOff(ctx, readRemote(ctx.env.STUDIO_STATE_DIR));
}

// turnOff CTX STORED: off's steps (also after a failed first-use check). Returns the exit code.
function turnOff(ctx, stored) {
  const stateDir = ctx.env.STUDIO_STATE_DIR;
  // The stored settings go first: from that moment the Console refuses the ts.net address (421), whatever
  // happens to the serve handler below. If the handler cannot be removed, off still fails (exit 1, "still
  // forwards") rather than keeping the settings: kept settings would let the allowed devices in, and the
  // Director asked for the opposite. A handler left behind reaches only a Console that answers 421.
  const had = removeRemote(stateDir);
  ctx.out(had ? "Remote access settings removed: the Console no longer answers its ts.net address.\n" : "Remote access was not on.\n");
  const bin = ctx.find();
  if (!bin) return 0;
  // The handler `on` made is keyed by the name and port of that moment (the stored ones, looked at first); the
  // machine's name or the Console's port may have changed since, so a valid current one is looked at too. An
  // invalid STUDIO_DASHBOARD_PORT never stops off.
  const port = currentPort(ctx.env);
  const ports = [...new Set([stored.settings?.port, port].filter((p) => Number.isInteger(p)))];
  if (!ports.length) {
    ctx.err("The Console's port is not known (STUDIO_DASHBOARD_PORT is not a valid port and no settings were stored), so the serve config was not checked; see tailscale serve status\n");
    return 1;
  }
  const serve = readServe(ctx.run, bin);
  if (!serve) {
    ctx.err("tailscale serve status --json could not be read, so the serve handler was not checked; see tailscale serve status\n");
    return 1;
  }
  const status = parseStatus(readStatus(ctx.run, bin));
  const names = [...new Set([stored.settings?.name, status?.name].filter(Boolean))];
  const found = names.flatMap((n) => ports.filter((p) => ourHandler(serve, n, p)).map((p) => `https://${n}/ -> ${consoleTarget(p)}`));
  if (found.length) {
    // `serve --https=443 off` removes this machine's whole port 443 listener (the CLI has no documented way to
    // remove one handler). `on` refuses to start next to any other serve setting, but one may have been added
    // since: then the listener is left as it is, and the Director removes the Console's handler.
    const others = othersOn443(serve, names);
    if (others.length) {
      ctx.err(`Port 443 also carries ${others.join("; ")}. tailscale serve --https=443 off would remove those too, so the Console's handler (${found.join(", ")}) was left in place.\nThe Console already refuses it (421): the remote access settings are gone, and every remote session with them. To remove the handler, run: tailscale serve --https=443 off\n(it also removes what is listed above; tailscale serve status shows everything first).\n`);
      return 1;
    }
    const r = ctx.run(bin, ["serve", "--https=443", "off"], { timeoutMs: READ_TIMEOUT_MS });
    if (r.code !== 0) ctx.err(`tailscale serve --https=443 off failed (exit ${r.code})\n`);
    else ctx.out(`Asked Tailscale to remove the serve handler ${found.join(", ")}.\n`);
  }
  const after = readServe(ctx.run, bin);
  const left = after ? [...new Set(ports.flatMap((p) => consoleHandlers(after, p)))] : ["(could not read the serve config)"];
  if (left.length) {
    ctx.err(`Tailscale serve still forwards to the Console's port (${ports.join(" or ")}): ${left.join("; ")}.\nThe Console already refuses those requests (421), because the remote access settings are gone. Remove the handler yourself: tailscale serve status shows it; tailscale serve --https=443 off removes the port 443 listener, tailscale serve reset removes every serve setting on this machine.\n`);
    return 1;
  }
  return 0;
}

async function status(args, ctx) {
  const check = args.length === 1 && args[0] === "--check";
  if (args.length && !check) throw new RemoteError(USAGE);
  if (check) {
    // It may turn remote access off and it writes the settings file: the Director's, like on and off.
    refuseAgents(ctx.env, "The first-use check");
    const stored = readRemote(ctx.env.STUDIO_STATE_DIR).settings;
    if (!stored) throw new RemoteError("remote access is not on, so there is nothing to check", 1);
    const bin = needTailscale(ctx);
    if (!(await firstUseCheck(ctx, stored, parseStatus(readStatus(ctx.run, bin))))) return 1;
  }
  const bin = ctx.find();
  const g = gather(ctx.env, ctx.run, bin);
  const s = g.stored.settings;
  if (s) {
    const c = s.selfCheck;
    const checked = !c ? "not run yet (studio console remote status --check)" : c.ok ? `passed ${c.at.slice(0, 10)}: a forged device address is refused` : `could not run (${c.at.slice(0, 10)}); studio console remote status --check repeats it`;
    ctx.out(`Remote access: on\nAddress: https://${s.name}/\nTailscale login: ${clean(s.login, 256)}\nAllowed devices: ${s.devices.map((d) => d.name).join(", ")}\nSet up: ${s.at.slice(0, 10)} for port ${s.port}\nFirst-use check: ${checked}\n`);
  } else {
    ctx.out(`Remote access: ${g.stored.invalid ? "refused (the settings file is not usable)" : "off"}\n`);
  }
  ctx.out("Checks:\n");
  let fails = 0;
  for (const f of doctorFindings(g)) {
    if (f.status === "fail") fails++;
    ctx.out(`  ${f.status.toUpperCase()}  ${clean(f.title, 2000)}${f.fix ? `  -> ${clean(f.fix, 300).replace(/bin\/studio /g, "studio ")}` : ""}\n`);
  }
  return fails ? 1 : 0;
}

// doctor: the records for lib/doctor.sh, one line each (kind status name title fix detail, SEP between).
function doctor(args, ctx) {
  if (args.length) throw new RemoteError(USAGE);
  const bin = ctx.find();
  for (const f of doctorFindings(gather(ctx.env, ctx.run, bin))) ctx.out(`${doctorLine(f)}\n`);
  return 0;
}

// askLine: one typed line. The answer is settled before the interface is closed: close() emits "close" at once, and
// that handler (for Ctrl-D, an ended input) answers with nothing.
export const askLine = (prompt, io = {}) =>
  new Promise((done) => {
    const rl = createInterface({ input: io.input ?? process.stdin, output: io.output ?? process.stdout });
    rl.on("close", () => done(""));
    rl.question(prompt, (a) => {
      done(a);
      rl.close();
    });
  });

export async function main(argv, opts = {}) {
  const ctx = {
    env: opts.env ?? process.env,
    out: opts.out ?? ((s) => process.stdout.write(s)),
    err: opts.err ?? ((s) => process.stderr.write(s)),
    now: opts.now ?? Date.now,
    isTTY: opts.isTTY ?? Boolean(process.stdin.isTTY && process.stdout.isTTY),
    ask: opts.ask ?? askLine,
    // find: the tailscale binary (findTailscale's fixed list); tests give a stub's path or none.
    find: () => (Object.hasOwn(opts, "find") ? opts.find() : opts.tailscale ?? findTailscale({ env: opts.env ?? process.env })),
    run: opts.run ?? ((bin, args, o) => runTailscale(bin, args, { ...o, env: opts.env ?? process.env })),
    // fetch URL HEADERS -> status, and consoleUp STATEDIR PORT -> boolean: the first-use check's two outside
    // calls; tests give stand-ins.
    fetch: opts.fetch ?? forgedFetch,
    consoleUp: opts.consoleUp ?? runningConsole,
  };
  const [cmd, ...rest] = argv;
  try {
    if (cmd === "on") return await on(rest, ctx);
    if (cmd === "off") return off(rest, ctx);
    if (cmd === "status") return await status(rest, ctx);
    if (cmd === "doctor") return doctor(rest, ctx);
    throw new RemoteError(USAGE);
  } catch (e) {
    if (e instanceof RemoteError) {
      ctx.err(`${e.message}\n`);
      return e.code;
    }
    ctx.err(`error: ${e && e.code ? e.code : (e && e.message) || "unexpected failure"}\n`);
    return 1;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
