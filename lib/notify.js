// Director notifications: one Telegram Bot API sendMessage per message. Node built-ins only.
// The token arrives only through the environment (studio secrets run) and is never printed,
// logged or written. getUpdates is never called: the channel plugin is the only poller.
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { duringQuietHours, mayBypassQuietHours } from "./notification-policy.js";
import { DirectorError, LIMITS, appendLine, cleanText, paths, readLines, validLink, validProject, withLock, writeAtomic, ensureDir } from "./director.js";

export const NOTICE_KINDS = ["digest", "blocker", "ci", "info"];
export const DEDUP_WINDOW_MS = 10 * 60 * 1000;
const SEND_TIMEOUT_MS = 15_000;
const DEFAULT_API = "https://api.telegram.org";

export const EXIT = { sent: 0, invalid: 2, notConfigured: 3, held: 4, duplicate: 5, failed: 6, needToken: 10 };

// ---------- message text (plain text, no parse_mode, so nothing in it is markup) ----------

export function composeNotice({ project, kind, summary, link }) {
  validProject(project);
  if (!NOTICE_KINDS.includes(kind)) throw new DirectorError(`kind must be one of: ${NOTICE_KINDS.join(", ")}`);
  const lines = [`[${project}] ${kind.toUpperCase()}`, cleanText(summary, { field: "summary", max: LIMITS.summary })];
  if (link) lines.push(validLink(link));
  return lines.join("\n");
}

export function composeQuestion(q) {
  const lines = [`[${q.project}] ${q.kind.toUpperCase()} ${q.ref}${q.tier === "dashboard" ? " (dashboard only)" : ""}`, q.summary];
  if (Array.isArray(q.options) && q.options.length) lines.push(...q.options.map((o, i) => `${i + 1}) ${o}`));
  if (q.link) lines.push(q.link);
  if (q.tier === "dashboard") {
    lines.push("Approve in the studio dashboard (Questions). Answers sent in this chat are not accepted for this question.");
  } else {
    lines.push(`Reply here with: ${q.ref} <${q.options?.length ? "option" : "answer"}>`);
  }
  return lines.join("\n");
}

// ---------- configuration ----------

export function apiBase(env) {
  const v = env.STUDIO_TELEGRAM_API_BASE;
  if (!v) return DEFAULT_API;
  // Test override: loopback only, so the token can never be sent to another host by configuration.
  let u;
  try {
    u = new URL(v);
  } catch {
    throw new DirectorError("STUDIO_TELEGRAM_API_BASE must be a loopback http URL", EXIT.notConfigured);
  }
  if (u.protocol !== "http:" || !["127.0.0.1", "localhost", "[::1]"].includes(u.hostname) || u.username || u.password) {
    throw new DirectorError("STUDIO_TELEGRAM_API_BASE must be a loopback http URL", EXIT.notConfigured);
  }
  return `${u.origin}`;
}

// quietPolicy: {timeZone, start, end} or null when no quiet hours are set.
export function quietPolicy(env) {
  const v = env.STUDIO_QUIET_HOURS ?? "";
  if (!v) return null;
  const m = /^(\d\d:\d\d)-(\d\d:\d\d)$/.exec(v);
  if (!m) throw new DirectorError("STUDIO_QUIET_HOURS must look like 22:00-08:00", EXIT.notConfigured);
  const timeZone = env.STUDIO_TIMEZONE || Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
  return { timeZone, start: m[1], end: m[2] };
}

// isQuiet KIND: true when KIND must wait for the end of quiet hours. A broken policy never blocks.
export function isQuiet(kind, env, now) {
  if (mayBypassQuietHours(kind)) return false;
  let policy;
  try {
    policy = quietPolicy(env);
    return policy ? duringQuietHours(policy, now) : false;
  } catch (e) {
    process.stderr.write(`warning: quiet hours ignored (${e.message})\n`);
    return false;
  }
}

function directorChat(env) {
  if ((env.STUDIO_CHANNEL ?? "telegram") !== "telegram") throw new DirectorError("the Director channel is off (STUDIO_CHANNEL=none)", EXIT.notConfigured);
  const id = env.STUDIO_DIRECTOR_TELEGRAM_ID ?? "";
  if (!/^[0-9]{1,20}$/.test(id)) throw new DirectorError("STUDIO_DIRECTOR_TELEGRAM_ID is not set (studio config set STUDIO_DIRECTOR_TELEGRAM_ID <id>)", EXIT.notConfigured);
  return id;
}

const hash = (text) => createHash("sha256").update(text).digest("hex");

function readSent(file, now) {
  let entries = [];
  try {
    if (existsSync(file)) entries = JSON.parse(readFileSync(file, "utf8")).entries ?? [];
  } catch {
    entries = [];
  }
  return entries.filter((e) => e && typeof e.h === "string" && now.getTime() - Date.parse(e.ts) < DEDUP_WINDOW_MS);
}

// redact: never let the token through in any text we print.
export function redact(text, token) {
  let s = String(text ?? "");
  if (token) s = s.split(token).join("***");
  return s.replace(/bot\d{6,12}:[A-Za-z0-9_-]+/g, "bot***");
}

// sendMessage: one POST. Resolves {ok, status, description}; never throws, never echoes the token.
export async function sendMessage({ env, chatId, text, fetchImpl = fetch }) {
  const token = env.TELEGRAM_BOT_TOKEN;
  const url = `${apiBase(env)}/bot${token}/sendMessage`;
  try {
    const res = await fetchImpl(url, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ chat_id: chatId, text, link_preview_options: { is_disabled: true } }),
      redirect: "error",
      signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
    });
    let body = {};
    try {
      body = await res.json();
    } catch {
      body = {};
    }
    const ok = res.ok && body.ok === true;
    return { ok, status: res.status, description: ok ? "" : redact(String(body.description ?? "").slice(0, 200), token) };
  } catch (e) {
    const code = e?.cause?.code ?? e?.name ?? "error";
    return { ok: false, status: 0, description: redact(`request failed (${code})`, token) };
  }
}

// notify: the whole decision for one message. Returns {code, message}.
//   sent recently -> duplicate; quiet hours -> queued (held); no token in env -> queued and needToken
//   (bin/studio re-runs under studio secrets run, which sends it and takes it off the queue);
//   send failure -> stays queued (failed). The supervisor flushes the queue.
export async function notify({ stateDir, kind, text, env = process.env, now = new Date(), fetchImpl }) {
  const chatId = directorChat(env);
  if (text.length > LIMITS.message) throw new DirectorError(`message is too long (${text.length} > ${LIMITS.message})`);
  const p = paths(stateDir);
  ensureDir(p.director);
  const h = hash(text);
  const token = Boolean(env.TELEGRAM_BOT_TOKEN);
  const pre = withLock(p, () => {
    if (readSent(p.sent, now).some((e) => e.h === h)) return EXIT.duplicate;
    const quiet = isQuiet(kind, env, now);
    if (!quiet && token) return null;
    if (!readLines(p.outbox).some((e) => e.h === h)) appendLine(p.outbox, { ts: now.toISOString(), kind, h, text });
    return quiet ? EXIT.held : EXIT.needToken;
  });
  if (pre === EXIT.duplicate) return { code: pre, message: "not sent: the same message was sent recently" };
  if (pre === EXIT.held) return { code: pre, message: "held for quiet hours; it is sent when they end" };
  if (pre === EXIT.needToken) return { code: pre, message: "queued; token needed to send" };
  const r = await sendMessage({ env, chatId, text, fetchImpl });
  return withLock(p, () => {
    if (r.ok) {
      markSent(p, h, now);
      return { code: EXIT.sent, message: "sent" };
    }
    if (!readLines(p.outbox).some((e) => e.h === h)) appendLine(p.outbox, { ts: now.toISOString(), kind, h, text });
    return { code: EXIT.failed, message: `send failed (HTTP ${r.status || "-"}${r.description ? `: ${r.description}` : ""}); queued for retry` };
  });
}

// markSent: record the hash for dedup and take the message off the queue. Call under the lock.
function markSent(p, h, now) {
  const sent = readSent(p.sent, now);
  sent.push({ h, ts: now.toISOString() });
  writeAtomic(p.sent, `${JSON.stringify({ entries: sent })}\n`);
  const all = readLines(p.outbox);
  const rest = all.filter((x) => x.h !== h);
  if (rest.length !== all.length) writeAtomic(p.outbox, rest.map((x) => `${JSON.stringify(x)}\n`).join(""));
}

// flush: send queued messages once quiet hours are over (messages that bypass quiet hours go at once).
export async function flush({ stateDir, env = process.env, now = new Date(), fetchImpl }) {
  const chatId = directorChat(env);
  const p = paths(stateDir);
  const due = readLines(p.outbox).filter((e) => typeof e.text === "string" && !isQuiet(e.kind, env, now));
  if (due.length === 0) return { code: EXIT.sent, message: "nothing to send", sent: 0 };
  if (!env.TELEGRAM_BOT_TOKEN) return { code: EXIT.needToken, message: "token needed", sent: 0 };
  let sent = 0;
  let failure = null;
  for (const e of due) {
    const already = withLock(p, () => {
      if (!readSent(p.sent, now).some((x) => x.h === e.h)) return false;
      markSent(p, e.h, now);
      return true;
    });
    if (already) continue;
    const r = await sendMessage({ env, chatId, text: e.text, fetchImpl });
    if (!r.ok) {
      failure = r;
      break;
    }
    sent += 1;
    withLock(p, () => markSent(p, e.h, now));
  }
  if (failure) return { code: EXIT.failed, message: `sent ${sent}, then failed (HTTP ${failure.status || "-"}); the rest stay queued`, sent };
  return { code: EXIT.sent, message: `sent ${sent}`, sent };
}
