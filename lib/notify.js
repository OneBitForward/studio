// Director notifications: one Telegram Bot API sendMessage per message. Node built-ins only.
// The token arrives only through the environment (studio secrets run --only TELEGRAM_BOT_TOKEN)
// and is never printed, logged or written. getUpdates is never called: the channel plugin is
// the only poller.
//
// State (director/, under the lock):
//   sent.json     {entries: [{h, ts, state: "sent"|"reserved"}], rate: [{p, ts}]}
//                 dedup window, send reservations and the per-project rate log
//   outbox.jsonl  queued messages {ts, kind, project, h, text, attempts, nextAt, parked}
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import { duringQuietHours, mayBypassQuietHours } from "./notification-policy.js";
import { COVERAGE_MARK, GATE_DEFS, bindingProblem } from "./approval-record.js";
import { formatQuestion } from "./question-format.js";
import { spendText } from "./spend.js";
import { DirectorError, LIMITS, appendLine, cleanText, findQuestion, noticeDone, noticeLine, paths, readLines, validLink, validProject, withLock, writeAtomic, ensureDir } from "./director.js";

export const NOTICE_KINDS = ["digest", "blocker", "ci", "info"];
export const DEDUP_WINDOW_MS = 10 * 60 * 1000;
export const RESERVATION_MS = 2 * 60 * 1000;
export const RATE_WINDOW_MS = 60 * 60 * 1000;
// Per project and hour: at most RATE_MAX new routine messages are accepted, and at most RATE_MAX are
// sent (counted when sent, so messages queued across several hours never go out as one burst).
// Urgent kinds (blockers, approvals: whatever may bypass quiet hours) and receipts each have their own
// accept and send buckets, so a routine backlog can never delay them. The urgent send cap is
// URGENT_SEND_MAX, the same size as RATE_MAX: still a bound against flooding, never shared with
// routine messages. Messages over a send cap stay queued. A send slot is given back only when the
// connection failed before anything was sent; any HTTP answer, timeout or reset keeps its slot.
export const RATE_MAX = 20;
export const URGENT_SEND_MAX = RATE_MAX;
// Global send caps across all projects, so many invented project names cannot multiply the per-project
// caps. Blockers and approvals: GLOBAL_URGENT_MAX an hour. Receipts: GLOBAL_RECEIPT_MAX an hour. All
// sends together: GLOBAL_SEND_MAX an hour. Routine messages may use only the difference, so routine
// traffic can never take the room reserved for urgent ones. Messages over a global cap stay queued.
export const GLOBAL_URGENT_MAX = 20; // blockers and approvals
export const GLOBAL_RECEIPT_MAX = 10; // receipts: their own share, so neither side can starve the other
export const GLOBAL_SEND_MAX = 60; // routine may use GLOBAL_SEND_MAX - GLOBAL_URGENT_MAX - GLOBAL_RECEIPT_MAX
// Accepting new messages, across all projects, per hour; and the outbox size limits (entries). A routine
// message over OUTBOX_MAX, or any message over OUTBOX_HARD_MAX, is refused with an error the caller sees.
// Both limits count queued messages other than receipts; receipts have their own bound below.
export const GLOBAL_ACCEPT_MAX = 200;
export const GLOBAL_ACCEPT_URGENT_MAX = 60;
export const OUTBOX_MAX = 500;
export const OUTBOX_HARD_MAX = 600;
// Queued receipts are bounded: beyond RECEIPT_QUEUE_MAX the oldest are merged into one summary receipt.
export const RECEIPT_QUEUE_MAX = 100;
const REFUSED_LOG_MAX = 1000; // refusals recorded per class and hour, so the log itself stays bounded
const RECEIPT_KEEP_MS = 7 * 24 * 60 * 60 * 1000; // how long a sent receipt's key is remembered
export const MAX_ATTEMPTS = 8;
const BACKOFF_BASE_MS = 60_000;
const BACKOFF_MAX_MS = 60 * 60 * 1000;
const SEND_TIMEOUT_MS = 15_000;
const DEFAULT_API = "https://api.telegram.org";

export const EXIT = { sent: 0, invalid: 2, notConfigured: 3, held: 4, duplicate: 5, failed: 6, rateLimited: 7, needToken: 10 };

// ---------- message text (plain text, no parse_mode, so nothing in it is markup) ----------

export function composeNotice({ project, kind, summary, link }) {
  validProject(project);
  if (!NOTICE_KINDS.includes(kind)) throw new DirectorError(`kind must be one of: ${NOTICE_KINDS.join(", ")}`);
  const lines = [`[${project}] ${kind.toUpperCase()}`, cleanText(summary, { field: "summary", max: LIMITS.summary })];
  if (link) lines.push(validLink(link));
  return lines.join("\n");
}

// COVERAGE_MAX: the length of the harness's coverage line; plain text, controls and invisible characters removed.
export const COVERAGE_MAX = 300;

// COVERAGE_PREFIX: the harness's coverage line starts with it, on a line of its own. Summaries are one line and no
// question may contain COVERAGE_MARK (lib/director.js ask), so the Product Lead's text cannot imitate it.
export const COVERAGE_PREFIX = `[harness] ${COVERAGE_MARK}`;

// coverageLine Q: for a gate approval question (it carries the harness's binding), one line the harness writes
// after the Product Lead's summary: what an approval covers. null for any other question or a malformed binding.
export function coverageLine(q) {
  if (!q || q.approval === undefined || bindingProblem(q.approval)) return null;
  const b = q.approval;
  const where = b.covers.join(", ");
  // A state-folder record (Validation: the research document) is named with its run date and short digest.
  const state = b.v === 1 ? "" : b.state.map((e) => ` and the research document${b.run ? ` of ${b.run.finishedAt.slice(0, 10)}` : ""} (digest ${e.sha256.slice(0, 7)})`).join("");
  const text = GATE_DEFS[b.gate].bindsCommit
    ? `${COVERAGE_PREFIX} deploying exactly commit ${b.commit.slice(0, 7)}, with its launch checklist (${where})`
    : b.v !== 1 && b.state.length
      ? `${COVERAGE_PREFIX} the brief at ${b.commit.slice(0, 7)}${state}`
      : `${COVERAGE_PREFIX} ${b.count} file${b.count === 1 ? "" : "s"} at ${b.commit.slice(0, 7)} in ${where}`;
  const plain = text.replace(/[\u0000-\u001f\u007f-\u009f\u061c\u200b-\u200f\u2028-\u202e\u2060-\u2069\ufeff]/g, "");
  return plain.length > COVERAGE_MAX ? `${plain.slice(0, COVERAGE_MAX - 3)}...` : plain;
}

export function composeQuestion(q, { legacy = false } = {}) {
  const { lead, items, tail } = legacy ? { items: [] } : formatQuestion(q.summary);
  // Numbered points in the summary: one per line, "1." (the answer options below use "1)"), a blank line before the closing sentence (plain text).
  const summary = items.length ? [lead, ...items.map((t, i) => `${i + 1}. ${t}`), ...(tail ? ["", tail] : [])].filter((l, i) => i > 0 || l).join("\n") : q.summary;
  const lines = [`[${q.project}] ${q.kind.toUpperCase()} ${q.ref}${q.tier === "dashboard" ? " (terminal approval only)" : ""}`, summary];
  const covers = coverageLine(q);
  if (covers) lines.push(covers);
  // A spend question's cost (information only: Telegram never approves spend, it is dashboard tier).
  const cost = spendText(q);
  if (cost) lines.push(cost);
  if (Array.isArray(q.options) && q.options.length) lines.push(...q.options.map((o, i) => `${i + 1}) ${o}`));
  if (q.link) lines.push(q.link);
  if (q.tier === "dashboard") {
    lines.push(`Approve at the Studio machine's terminal for now: studio answer set ${q.ref} <answer> --source cli. Answers sent in this chat are not accepted for this question.`);
  } else {
    lines.push(`Reply here with: ${q.ref} <${q.options?.length ? "option" : "answer"}>`);
  }
  return lines.join("\n");
}

// composeReceipt OUTCOME: what the harness tells the Director after it reads a Telegram reply.
export function composeReceipt(o) {
  const tag = `[${o.project ?? "studio"}]`;
  const what = o.ref ?? "Reply";
  if (o.ok && o.via === "conversation") return `${tag} ${what} answered in the Product Lead's conversation (recorded by the Product Lead): ${String(o.answer).slice(0, 200)}. If that is not what you said, tell the Product Lead`;
  if (o.ok) return `${tag} ${what} recorded via Telegram: ${String(o.answer).slice(0, 200)}`;
  return `${tag} ${what} not accepted: ${String(o.reason ?? "unknown reason").slice(0, 200)}`;
}

// ---------- configuration ----------

// TEST_TOKEN: a fixed fake token. The API base override is honoured only when the token is exactly
// this value, so a real bot token can never be sent anywhere but api.telegram.org, whatever the
// environment says. (It cannot look like a real token: real tokens are digits, a colon and 35 chars.)
export const TEST_TOKEN = "studio-test-sentinel-not-a-bot-token";

// apiBase: the Telegram API. The override exists for tests only: it needs the fake TEST_TOKEN and a
// loopback http URL.
export function apiBase(env) {
  const v = env.STUDIO_TELEGRAM_API_BASE;
  if (!v || env.TELEGRAM_BOT_TOKEN !== TEST_TOKEN) return DEFAULT_API;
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
  return { timeZone: effectiveTimeZone(env.STUDIO_TIMEZONE).zone, start: m[1], end: m[2] };
}

export function systemTimeZone() {
  return Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC";
}

export function validTimeZone(zone) {
  if (typeof zone !== "string" || !zone || zone.length > 64) return false;
  try {
    new Intl.DateTimeFormat("en-GB", { timeZone: zone });
    return true;
  } catch {
    return false;
  }
}

// effectiveTimeZone: the configured zone, or the system zone (with fellBack) when it is empty or
// unknown to the runtime. An unknown zone never disables quiet hours.
export function effectiveTimeZone(zone) {
  if (!zone) return { zone: systemTimeZone(), fellBack: false };
  if (validTimeZone(zone)) return { zone, fellBack: false };
  return { zone: systemTimeZone(), fellBack: true };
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

// assertPinned: the token step marks STUDIO_PIN_RELAXED when it runs with settings that are not the
// harness's own (tests only). Then only the fixed fake token may be used: a real token is refused before
// any request is made.
function assertPinned(env) {
  if (env.STUDIO_PIN_RELAXED === "1" && env.TELEGRAM_BOT_TOKEN && env.TELEGRAM_BOT_TOKEN !== TEST_TOKEN) {
    throw new DirectorError("refusing: the settings are not the harness's own, so the real bot token is not used", EXIT.notConfigured);
  }
}

function directorChat(env) {
  if ((env.STUDIO_CHANNEL ?? "telegram") !== "telegram") throw new DirectorError("the Director channel is off (STUDIO_CHANNEL=none)", EXIT.notConfigured);
  const id = env.STUDIO_DIRECTOR_TELEGRAM_ID ?? "";
  if (!/^[0-9]{1,20}$/.test(id)) throw new DirectorError("STUDIO_DIRECTOR_TELEGRAM_ID is not set (studio config set STUDIO_DIRECTOR_TELEGRAM_ID <id>)", EXIT.notConfigured);
  return id;
}

const hash = (text) => createHash("sha256").update(text).digest("hex");

// ---------- sent.json: dedup, reservations, rate log ----------

function readSent(file, now) {
  let doc = {};
  try {
    if (existsSync(file)) doc = JSON.parse(readFileSync(file, "utf8"));
  } catch {
    doc = {};
  }
  const t = now.getTime();
  const entries = (Array.isArray(doc.entries) ? doc.entries : []).filter((e) => {
    if (!e || typeof e.h !== "string") return false;
    const age = t - Date.parse(e.ts);
    if (e.state === "reserved") return age < RESERVATION_MS;
    return age < (e.receipt ? RECEIPT_KEEP_MS : DEDUP_WINDOW_MS);
  });
  const rate = (Array.isArray(doc.rate) ? doc.rate : []).filter((r) => r && typeof r.p === "string" && t - Date.parse(r.ts) < RATE_WINDOW_MS);
  const broken = doc.broken && Number.isInteger(doc.broken.status) ? { status: doc.broken.status, ts: String(doc.broken.ts ?? "") } : null;
  return { entries, rate, broken };
}

function writeSent(p, doc) {
  writeAtomic(p.sent, `${JSON.stringify(doc)}\n`);
}

// markSent: record the hash for dedup and take the message off the queue. Call under the lock.
function markSent(p, h, now, kind) {
  const doc = readSent(p.sent, now);
  doc.entries = doc.entries.filter((e) => e.h !== h);
  doc.entries.push({ h, ts: now.toISOString(), state: "sent", ...(kind === "receipt" ? { receipt: true } : {}) });
  writeSent(p, doc);
  const all = readLines(p.outbox);
  const rest = all.filter((x) => x.h !== h);
  if (rest.length !== all.length) writeOutbox(p, rest);
}

// reserve: claim the right to send H now. False when it was sent or is being sent. Under the lock.
function reserve(p, h, now) {
  const doc = readSent(p.sent, now);
  if (doc.entries.some((e) => e.h === h)) return false;
  doc.entries.push({ h, ts: now.toISOString(), state: "reserved" });
  writeSent(p, doc);
  return true;
}

function release(p, h, now) {
  const doc = readSent(p.sent, now);
  doc.entries = doc.entries.filter((e) => !(e.h === h && e.state === "reserved"));
  writeSent(p, doc);
}

// Rate keys carry an explicit lane: "<lane>:<project>". Anything else (keys from an older version were
// the bare project name) is read as a routine accept entry for its remaining hour.
const LANES = new Set(["accept", "accept-urgent", "send", "urgent", "receipt", "refused-urgent", "refused-routine"]);
const laneOf = (key) => {
  const i = key.indexOf(":");
  const lane = i < 0 ? "" : key.slice(0, i);
  return LANES.has(lane) ? lane : null;
};
const count = (rate, fn) => rate.filter((r) => fn(r.p)).length;

// sendBucket: the bucket that counts a message's project's sends in the last hour.
function sendBucket(e) {
  const lane = e.kind === "receipt" ? "receipt" : mayBypassQuietHours(e.kind) ? "urgent" : "send";
  return `${lane}:${e.project ?? "studio"}`;
}

// rank: blockers and approvals first, then receipts, then everything else.
const rank = (e) => (e.kind === "receipt" ? 1 : mayBypassQuietHours(e.kind) ? 0 : 2);

// capHit: the name of the send cap that stops BUCKET now, or null. The text says which cap it was.
function capHit(rate, bucket) {
  const lane = laneOf(bucket);
  const project = bucket.slice(lane.length + 1);
  const mine = count(rate, (k) => k === bucket);
  if (lane === "urgent") {
    if (mine >= URGENT_SEND_MAX) return `${project} sent ${URGENT_SEND_MAX} urgent messages in the last hour`;
    if (count(rate, (k) => laneOf(k) === "urgent") >= GLOBAL_URGENT_MAX) return `the studio sent ${GLOBAL_URGENT_MAX} urgent messages (all projects) in the last hour`;
  } else if (lane === "receipt") {
    if (mine >= RATE_MAX) return `${project} sent ${RATE_MAX} receipts in the last hour`;
    if (count(rate, (k) => laneOf(k) === "receipt") >= GLOBAL_RECEIPT_MAX) return `the studio sent ${GLOBAL_RECEIPT_MAX} receipts (all projects) in the last hour`;
  } else {
    if (mine >= RATE_MAX) return `${project} sent ${RATE_MAX} messages in the last hour`;
    if (count(rate, (k) => laneOf(k) === "send") >= GLOBAL_SEND_MAX - GLOBAL_URGENT_MAX - GLOBAL_RECEIPT_MAX) return `the studio sent ${GLOBAL_SEND_MAX - GLOBAL_URGENT_MAX - GLOBAL_RECEIPT_MAX} routine messages (all projects) in the last hour`;
  }
  return null;
}

const bucketFull = (rate, bucket) => capHit(rate, bucket) !== null;

// markBroken / clearBroken: a 401 or 403 from Telegram means the channel itself is rejected (the bot
// token, or the Director blocked the bot). Direct sends stop until a flush succeeds or `flush --retry`.
function markBroken(p, status, now) {
  const doc = readSent(p.sent, now);
  doc.broken = { status, ts: now.toISOString() };
  writeSent(p, doc);
}

function clearBroken(p, now) {
  const doc = readSent(p.sent, now);
  if (!doc.broken) return;
  doc.broken = null;
  writeSent(p, doc);
}

const authFailure = (r) => r && !r.ok && (r.status === 401 || r.status === 403);

// refundSend: give a send slot back (one rate entry stamped NOW in E's send bucket). Only for a send
// that definitely was not delivered (R.notDelivered: the connection failed before anything was sent);
// anything else keeps its slot, so sends stay bounded even when Telegram delivered a message whose
// reply we never saw. Call under the lock.
function refundSend(p, e, now, r) {
  if (!r?.notDelivered) return;
  const doc = readSent(p.sent, now);
  const bucket = sendBucket(e);
  const ts = now.toISOString();
  const i = doc.rate.findIndex((x) => x.p === bucket && x.ts === ts);
  if (i < 0) return;
  doc.rate.splice(i, 1);
  writeSent(p, doc);
}

// reserveSend: under the lock, reserve E for sending now and count it against its send bucket.
// False when it was sent or is being sent, or when the bucket is full (it then stays queued).
// A queued entry is marked tried: true in the same step, so a send that crashed after Telegram accepted
// it (its reservation expires after RESERVATION_MS) never looks like one that was never sent.
function reserveSend(p, e, now) {
  const bucket = sendBucket(e);
  if (bucketFull(readSent(p.sent, now).rate, bucket)) return false;
  if (!reserve(p, e.h, now)) return false;
  const after = readSent(p.sent, now);
  after.rate.push({ p: bucket, ts: now.toISOString() });
  writeSent(p, after);
  const all = readLines(p.outbox);
  if (all.some((x) => x.h === e.h && x.tried !== true)) writeOutbox(p, all.map((x) => (x.h === e.h ? { ...x, tried: true } : x)));
  return true;
}

function writeOutbox(p, list) {
  writeAtomic(p.outbox, list.map((x) => `${JSON.stringify(x)}\n`).join(""));
}

function enqueue(p, { kind, project, h, text, ref }, now, extra = {}) {
  if (readLines(p.outbox).some((e) => e.h === h)) return;
  appendLine(p.outbox, { ts: now.toISOString(), kind, project, h, text, ...(ref ? { ref } : {}), attempts: 0, ...extra });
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
    // Any HTTP answer keeps its send slot: it proves nothing about what was delivered.
    return { ok, status: res.status, notDelivered: false, description: ok ? "" : redact(String(body.description ?? "").slice(0, 200), token) };
  } catch (e) {
    const code = e?.cause?.code ?? e?.name ?? "error";
    // Only a failure to connect proves nothing was sent; a timeout or reset may come after sending.
    const notDelivered = ["ECONNREFUSED", "ENOTFOUND", "EAI_AGAIN", "EHOSTUNREACH", "ENETUNREACH"].includes(code);
    return { ok: false, status: 0, notDelivered, description: redact(`request failed (${code})`, token) };
  }
}

// refuse: record a refused message (by class) in the rate log so status and doctor can show it. Under the lock.
function refuse(p, doc, kind, now) {
  const lane = mayBypassQuietHours(kind) ? "refused-urgent" : "refused-routine";
  if (count(doc.rate, (k) => laneOf(k) === lane) < REFUSED_LOG_MAX) {
    doc.rate.push({ p: `${lane}:studio`, ts: now.toISOString() });
    writeSent(p, doc);
  }
}

// notify: the whole decision for one message. Returns {code, message}.
//   sent or being sent recently -> duplicate; over the project's hourly cap -> rateLimited;
//   quiet hours, or the project's hourly send cap reached -> queued (held); no token -> queued and needToken (bin/studio re-runs under
//   studio secrets run, which sends it and takes it off the queue); send failure -> stays queued.
// The hash is reserved under the lock before the network call, so two senders cannot both send.
// stale (optional): checked under the same lock that queues or reserves the message; when it returns a
// reason (for a question ping: the question was withdrawn or answered meanwhile), nothing is queued or sent.
// ref (optional): the question a ping is for; queued entries carry it, so flush can drop a stale ping and
// a delivered one is remembered in pings.jsonl.
export async function notify({ stateDir, kind, text, project, ref, alsoTexts = [], env = process.env, now = new Date(), fetchImpl, stale }) {
  const chatId = directorChat(env);
  assertPinned(env);
  if (text.length > LIMITS.message) throw new DirectorError(`message is too long (${text.length} > ${LIMITS.message})`);
  const p = paths(stateDir);
  ensureDir(p.director);
  const h = hash(text);
  const token = Boolean(env.TELEGRAM_BOT_TOKEN);
  let capText = "";
  let staleText = "";
  // The same message under an earlier wording (alsoTexts) counts as the same: a change in how a question is
  // composed never sends or queues it a second time.
  const same = new Set([h, ...alsoTexts.map(hash)]);
  let queuedH = h;
  const pre = withLock(p, () => {
    staleText = stale ? stale() ?? "" : "";
    if (staleText) return "stale";
    const doc = readSent(p.sent, now);
    if (doc.entries.some((e) => same.has(e.h))) return EXIT.duplicate;
    const queuedEntry = readLines(p.outbox).find((e) => same.has(e.h));
    const queued = Boolean(queuedEntry);
    if (queued) {
      queuedH = queuedEntry.h;
      // Already queued: never sent directly. The queue (flush) owns its backoff, parking and caps.
      if (queuedEntry.parked) return "parked";
      if (queuedEntry.nextAt && Date.parse(queuedEntry.nextAt) > now.getTime()) return "backoff";
      if (isQuiet(queuedEntry.kind, env, now)) return EXIT.held;
      if (doc.broken && token) return "broken";
      const queuedCap = capHit(doc.rate, sendBucket(queuedEntry));
      if (queuedCap) {
        capText = queuedCap;
        return "paced";
      }
      return token ? "flush" : EXIT.needToken;
    }
    // New message: refuse it when the outbox is full, then count it against the accept caps.
    // Receipts are bounded on their own (RECEIPT_QUEUE_MAX), so they never count toward these limits.
    const outboxSize = readLines(p.outbox).filter((e) => e.kind !== "receipt").length;
    if (outboxSize >= (mayBypassQuietHours(kind) ? OUTBOX_HARD_MAX : OUTBOX_MAX)) {
      refuse(p, doc, kind, now);
      return "outbox-full";
    }
    if (kind !== "receipt" && project) {
      const urgent = mayBypassQuietHours(kind);
      const lane = urgent ? "accept-urgent" : "accept";
      const mine = count(doc.rate, (k) => k === `${lane}:${project}` || (!urgent && k === project));
      if (mine >= RATE_MAX) {
        refuse(p, doc, kind, now);
        return EXIT.rateLimited;
      }
      const all = count(doc.rate, (k) => (urgent ? laneOf(k) === "accept-urgent" : laneOf(k) === "accept" || laneOf(k) === null));
      if (all >= (urgent ? GLOBAL_ACCEPT_URGENT_MAX : GLOBAL_ACCEPT_MAX)) {
        refuse(p, doc, kind, now);
        return "accept-global";
      }
      doc.rate.push({ p: `${lane}:${project}`, ts: now.toISOString() });
      writeSent(p, doc);
    }
    const quiet = isQuiet(kind, env, now);
    const fresh = readSent(p.sent, now);
    const cap = quiet ? null : capHit(fresh.rate, sendBucket({ kind, project }));
    if (!quiet && !cap && fresh.broken && token) {
      // Telegram rejected the bot (401/403): no direct sends. The supervised flush keeps trying with
      // backoff; any successful send, or `flush --retry`, clears the mark.
      enqueue(p, { kind, project, h, text, ref }, now);
      return "broken";
    }
    if (!quiet && !cap && token) return reserveSend(p, { kind, project, h }, now) ? null : EXIT.duplicate;
    enqueue(p, { kind, project, h, text, ref }, now);
    if (cap) {
      capText = cap;
      return "paced";
    }
    return quiet ? EXIT.held : EXIT.needToken;
  });
  if (pre === "stale") return { code: EXIT.sent, message: `not sent: ${staleText}` };
  if (pre === "parked") return { code: EXIT.failed, message: "not sent: this message failed repeatedly and is parked (see studio doctor)" };
  if (pre === "backoff") return { code: EXIT.failed, message: "queued: waiting to retry after an earlier failed send" };
  if (pre === "flush") {
    const f = await flush({ stateDir, env, now, fetchImpl });
    const left = readLines(p.outbox).some((e) => e.h === queuedH);
    if (!left) return { code: EXIT.sent, message: "sent" };
    return f.code === EXIT.failed ? f : { code: EXIT.held, message: "queued; it is sent when the limits allow" };
  }
  if (pre === "paced") return { code: EXIT.held, message: `queued: ${capText}; it is sent when the limit allows` };
  if (pre === "broken") return { code: EXIT.failed, message: "queued: Telegram is rejecting the bot (see studio doctor); it is retried with backoff, or run studio notify --retry after fixing it" };
  if (pre === "outbox-full") return { code: EXIT.rateLimited, message: `not sent: ${readLines(p.outbox).filter((e) => e.kind !== "receipt").length} messages are already queued (limit ${mayBypassQuietHours(kind) ? OUTBOX_HARD_MAX : OUTBOX_MAX}, receipts not counted); the channel is not delivering (see studio doctor)` };
  if (pre === "accept-global") return { code: EXIT.rateLimited, message: `not sent: the studio accepted ${mayBypassQuietHours(kind) ? GLOBAL_ACCEPT_URGENT_MAX : GLOBAL_ACCEPT_MAX} ${mayBypassQuietHours(kind) ? "urgent " : ""}messages (all projects) in the last hour` };
  if (pre === EXIT.duplicate) return { code: pre, message: "not sent: the same message was sent recently" };
  if (pre === EXIT.rateLimited) return { code: pre, message: `not sent: ${project} reached ${RATE_MAX} messages in the last hour` };
  if (pre === EXIT.held) return { code: pre, message: "held for quiet hours; it is sent when they end" };
  if (pre === EXIT.needToken) return { code: pre, message: "queued; token needed to send" };
  const r = await sendMessage({ env, chatId, text, fetchImpl });
  return withLock(p, () => {
    if (r.ok) {
      markSent(p, h, now);
      notePinged(p, ref, now);
      clearBroken(p, now);
      return { code: EXIT.sent, message: "sent" };
    }
    release(p, h, now);
    refundSend(p, { kind, project }, now, r);
    if (authFailure(r)) markBroken(p, r.status, now);
    enqueue(p, { kind, project, h, text, ref }, now, { attempts: 1, nextAt: new Date(now.getTime() + BACKOFF_BASE_MS).toISOString() });
    return { code: EXIT.failed, message: `send failed (HTTP ${r.status || "-"}${r.description ? `: ${r.description}` : ""}); queued for retry` };
  });
}

// mergeOldReceipts: keep at most RECEIPT_QUEUE_MAX receipts queued, parked ones included. The oldest ones beyond that are
// replaced by one summary receipt (their keys are remembered as sent, so a recovered reply is not
// queued again). Nothing is dropped without a trace. Under the lock.
// A conversation answer's notice (conv) is merged only once convState says it is ready to send: one still waiting for its
// answer line is never folded into the summary and its key never goes into sent, so a retry that records the answer
// still finds it waiting (and it is not announced as processed for an answer that does not exist). Those waiting
// notices are bounded by themselves: one per question, dropped a day after they were queued.
function mergeOldReceipts(p, now) {
  const all = readLines(p.outbox);
  const receipts = all.filter((e) => e.kind === "receipt");
  if (receipts.length <= RECEIPT_QUEUE_MAX) return;
  const mergeable = receipts.filter((e) => !e.conv || convState(p.state, e, now).send === true).sort((a, b) => Date.parse(a.ts) - Date.parse(b.ts));
  const old = mergeable.slice(0, receipts.length - RECEIPT_QUEUE_MAX + 1);
  if (old.length < 2) return; // one entry replaced by a summary saves nothing
  const n = old.reduce((sum, e) => sum + (Number.isInteger(e.merged) ? e.merged : 1), 0);
  const gone = new Set(old.map((e) => e.h));
  const summary = { ts: old[0].ts, kind: "receipt", project: "studio", h: hash(`receipt-summary:${old[0].ts}:${n}:${now.toISOString()}`), text: `[studio] ${n} earlier answers were processed; see the dashboard`, attempts: 0, merged: n };
  writeOutbox(p, [...all.filter((e) => !gone.has(e.h)), summary]);
  const doc = readSent(p.sent, now);
  for (const e of old) if (!Number.isInteger(e.merged)) doc.entries.push({ h: e.h, ts: now.toISOString(), state: "sent", receipt: true });
  writeSent(p, doc);
}

// queueReceipt: queue a receipt for the Director (sent by a flush; bypasses quiet hours).
// Idempotent on outcome.key: a receipt already queued or sent (remembered for 7 days) is not
// queued again, so a recovered reply never produces a second receipt. A receipt is always queued
// (durably, before the reply file is removed); the per-project cap is applied when sending, so a
// receipt over the cap waits in the queue and is never dropped. Never needs the token.
// Returns "queued" or "duplicate".
export function queueReceipt(stateDir, outcome, now = new Date()) {
  const p = paths(stateDir);
  ensureDir(p.director);
  return withLock(p, () => queueReceiptLocked(p, outcome, now));
}

// queueReceiptLocked(p, outcome, now): queueReceipt's body, for a caller that already holds the store's lock (record's
// beforeAppend queues the notice of a conversation answer in the same locked step that writes the answer).
export function queueReceiptLocked(p, outcome, now = new Date()) {
  const text = composeReceipt(outcome);
  const project = outcome.project ?? "studio";
  const h = hash(outcome.key ? `receipt:${outcome.key}` : `${text}\n${now.toISOString()}`);
  const doc = readSent(p.sent, now);
  if (doc.entries.some((e) => e.h === h) || readLines(p.outbox).some((e) => e.h === h)) return "duplicate";
  // conv: a conversation answer's notice (lib/director-cli.js from-conversation). It is queued before the answer line is
  // written, so it is only ever sent for the answer that was recorded: convState below decides at delivery time.
  enqueue(p, { kind: "receipt", project, h, text }, now, outcome.via === "conversation" ? { conv: { ref: outcome.ref } } : {});
  mergeOldReceipts(p, now);
  return "queued";
}

// receiptWaiting(p, key) -> true when the receipt queued under outcome.key `key` is still in the outbox. Under the lock.
// from-conversation uses it when queueReceiptLocked says "duplicate": only a notice still waiting is this answer's own.
export function receiptWaiting(p, key) {
  const h = hash(`receipt:${key}`);
  return readLines(p.outbox).some((e) => e.h === h);
}

const CONV_HOLD_MS = 24 * 60 * 60 * 1000;
// convState(stateDir, e, now) -> { send, text } | { hold } | { drop }: a queued conversation notice is sent only when the
// question's recorded answer came from the conversation, and says that recorded answer (a retry that recorded another
// answer is told as recorded). While the question is still open it waits (an answer line that failed to write is never
// announced); once it is answered another way, withdrawn, or a day passes without an answer, the notice is dropped.
function convState(stateDir, e, now) {
  if (!e.conv) return { send: true, text: e.text };
  let q = null;
  try {
    q = findQuestion(stateDir, e.conv.ref);
  } catch {
    return { hold: true };
  }
  if (!q) return { drop: true };
  if (q.answer?.source === "conversation") return { send: true, text: composeReceipt({ ok: true, via: "conversation", ref: q.ref, project: q.project, answer: q.answer.answer }) };
  if (q.answer || q.status === "withdrawn") return { drop: true };
  return now.getTime() - Date.parse(e.ts) > CONV_HOLD_MS ? { drop: true } : { hold: true };
}

// queueWithdrawNotice Q [{channel}]: after the Director withdrew Q (the question as it was before), tell
// the chat. Q's own queued ping (by text or by ref) is always taken off the queue, unless it is being sent
// right now. If it was never tried and Q was never pinged before (pings.jsonl), that is all: the Director
// never sees a question that is already withdrawn ("unsent"). Otherwise (it went out once, is going out now,
// or an earlier attempt may have reached Telegram: tried, attempts > 0, reserved or sent) ONE short "info"
// notice "[project] Q-n withdrawn" is queued; it waits for quiet hours like any notice. With the channel
// off (channel: false) the ping is still dropped but no notice is queued ("off").
// In the same locked step the outcome is recorded in the withdrawals log (noticeLine), so a repeated
// `studio questions withdraw` knows whether this step still has to be done.
// Never needs the token, never sends. Returns "unsent", "queued", "duplicate", "off" or "done" (already recorded).
export function queueWithdrawNotice(stateDir, q, now = new Date(), { channel = true } = {}) {
  const p = paths(stateDir);
  ensureDir(p.director);
  const ping = hash(composeQuestion(q));
  const pingOld = hash(composeQuestion(q, { legacy: true }));
  const h = hash(`withdrawn:${q.ref}`);
  const project = validProject(q.project);
  return withLock(p, () => {
    // Done already (by a concurrent repeat): nothing to do, nothing recorded twice.
    if (noticeDone(p, q.ref)) return "done";
    const all = readLines(p.outbox);
    const sent = readSent(p.sent, now);
    const own = (e) => e.h === ping || e.h === pingOld || (e.ref === q.ref && e.kind !== "info");
    const queued = all.filter(own);
    const inFlight = sent.entries.some((e) => e.state === "reserved" && queued.some((x) => x.h === e.h));
    const tried = everPinged(p, q.ref) || sent.entries.some((e) => e.h === ping || e.h === pingOld) || queued.some((x) => x.tried === true || (Number.isInteger(x.attempts) && x.attempts > 0));
    if (queued.length && !inFlight) writeOutbox(p, all.filter((e) => !own(e)));
    let outcome;
    if (!channel) outcome = "off";
    else if (queued.length && !tried) outcome = "unsent";
    else if (sent.entries.some((e) => e.h === h) || all.some((e) => e.h === h)) outcome = "duplicate";
    else {
      enqueue(p, { kind: "info", project, h, text: `[${project}] ${q.ref} withdrawn` }, now);
      outcome = "queued";
    }
    noticeLine(p, q.ref, outcome, now);
    return outcome;
  });
}

// everPinged / notePinged: pings.jsonl remembers, for good, which question refs were delivered to the chat
// (the dedup window in sent.json forgets after 10 minutes). Call under the lock.
const everPinged = (p, ref) => readLines(p.pings).some((x) => x.ref === ref);
function notePinged(p, ref, now) {
  if (typeof ref === "string" && /^Q-[1-9][0-9]{0,8}$/.test(ref) && !everPinged(p, ref)) appendLine(p.pings, { ref, ts: now.toISOString(), pinged: true });
}

// staleQuestion: a queued question ping whose question is no longer open. Call under the lock.
function staleQuestion(stateDir, e) {
  if (typeof e.ref !== "string" || e.kind === "info" || e.kind === "receipt") return false;
  try {
    const q = findQuestion(stateDir, e.ref);
    return Boolean(q) && q.status !== "open";
  } catch {
    return false;
  }
}

// due: queued messages that may be sent now.
// A message whose project's hourly send cap is reached is not due yet (so no token is fetched for it).
// Blockers and approvals come first, then receipts, then the rest, each oldest first.
function due(p, env, now, stateDir) {
  const rate = readSent(p.sent, now).rate;
  const full = (e) => bucketFull(rate, sendBucket(e));
  const ready = readLines(p.outbox).filter((e) => typeof e.text === "string" && !e.parked && (!e.nextAt || Date.parse(e.nextAt) <= now.getTime()) && !isQuiet(e.kind, env, now) && !full(e) && !convState(stateDir, e, now).hold).map((e) => {
    const c = convState(stateDir, e, now);
    return c.send ? { ...e, text: c.text } : e;
  });
  // Blockers and approvals first, then receipts, then the rest; each class oldest first.
  return ready.sort((a, b) => rank(a) - rank(b) || Date.parse(a.ts) - Date.parse(b.ts));
}

// outboxStatus: counts for doctor and channel status.
export function outboxStatus(stateDir, now = new Date()) {
  const p = paths(stateDir);
  const list = readLines(p.outbox);
  const sent = readSent(p.sent, now);
  const live = list.filter((e) => !e.parked);
  const byClass = (fn) => live.filter((e) => fn(rank(e))).length;
  const caps = [];
  const check = (name, lane, max) => count(sent.rate, (k) => laneOf(k) === lane) >= max && caps.push(name);
  check("urgent sends", "urgent", GLOBAL_URGENT_MAX);
  check("receipt sends", "receipt", GLOBAL_RECEIPT_MAX);
  check("routine sends", "send", GLOBAL_SEND_MAX - GLOBAL_URGENT_MAX - GLOBAL_RECEIPT_MAX);
  check("urgent accepts", "accept-urgent", GLOBAL_ACCEPT_URGENT_MAX);
  if (count(sent.rate, (k) => laneOf(k) === "accept" || laneOf(k) === null) >= GLOBAL_ACCEPT_MAX) caps.push("routine accepts");
  return {
    queued: live.length,
    parked: list.length - live.length,
    broken: sent.broken ? { status: sent.broken.status, since: sent.broken.ts } : null,
    byClass: { urgent: byClass((r) => r === 0), receipts: byClass((r) => r === 1), routine: byClass((r) => r === 2) },
    total: list.filter((e) => e.kind !== "receipt").length, // receipts have their own bound
    oldestUrgentSeconds: live.filter((e) => rank(e) === 0).reduce((max, e) => Math.max(max, Math.floor((now.getTime() - Date.parse(e.ts)) / 1000)), 0),
    limit: OUTBOX_MAX,
    capsFull: caps,
    refusedLastHour: { urgent: count(sent.rate, (k) => laneOf(k) === "refused-urgent"), routine: count(sent.rate, (k) => laneOf(k) === "refused-routine") },
  };
}

// flush: send queued messages that are due. A failure backs the message off exponentially
// (1 min doubling, capped at 1 h); after MAX_ATTEMPTS it is parked and shown by doctor.
export async function flush({ stateDir, env = process.env, now = new Date(), fetchImpl, retry = false }) {
  const chatId = directorChat(env);
  assertPinned(env);
  const p = paths(stateDir);
  if (retry) {
    // Manual retry: forget the channel-broken mark and give parked messages a fresh start.
    withLock(p, () => {
      clearBroken(p, now);
      const all = readLines(p.outbox);
      writeOutbox(p, all.map(({ parked, nextAt, ...x }) => (parked ? { ...x, attempts: 0 } : x)));
    });
  }
  if (due(p, env, now, stateDir).length === 0) return { code: EXIT.sent, message: "nothing to send", sent: 0 };
  if (!env.TELEGRAM_BOT_TOKEN) return { code: EXIT.needToken, message: "token needed", sent: 0 };
  let sent = 0;
  for (const e of due(p, env, now, stateDir)) {
    const go = withLock(p, () => {
      // Re-read under the lock: a message taken off the queue since due() ran (a withdrawn question's
      // ping) is never sent.
      if (!readLines(p.outbox).some((x) => x.h === e.h)) return false;
      const doc = readSent(p.sent, now);
      const prior = doc.entries.find((x) => x.h === e.h);
      if (prior?.state === "sent") {
        markSent(p, e.h, now, e.kind); // sent through another path: just take it off the queue
        notePinged(p, e.ref, now);
        return false;
      }
      // A conversation notice goes only for the answer the Product Lead recorded; otherwise it waits or is dropped.
      const conv = convState(stateDir, e, now);
      if (conv.drop) {
        writeOutbox(p, readLines(p.outbox).filter((x) => x.h !== e.h));
        return false;
      }
      if (conv.hold) return false;
      // A ping for a question that was withdrawn or answered meanwhile (also one that failed and waits for
      // a retry, or was queued while the channel was off) is dropped, never sent.
      if (staleQuestion(stateDir, e) && prior?.state !== "reserved") {
        writeOutbox(p, readLines(p.outbox).filter((x) => x.h !== e.h));
        return false;
      }
      // Re-checked here for every message: one over its project's hourly send cap stays queued.
      return reserveSend(p, e, now);
    });
    if (!go) continue;
    const r = await sendMessage({ env, chatId, text: e.text, fetchImpl });
    if (r.ok) {
      sent += 1;
      withLock(p, () => {
        markSent(p, e.h, now, e.kind);
        notePinged(p, e.ref, now);
        clearBroken(p, now);
      });
      continue;
    }
    const attempts = (Number.isInteger(e.attempts) ? e.attempts : 0) + 1;
    const auth = authFailure(r);
    withLock(p, () => {
      release(p, e.h, now);
      refundSend(p, e, now, r);
      if (auth) markBroken(p, r.status, now);
      const list = readLines(p.outbox).map((x) => {
        if (x.h !== e.h) return x;
        const delay = Math.min(BACKOFF_BASE_MS * 2 ** (attempts - 1), BACKOFF_MAX_MS);
        return { ...x, attempts, nextAt: new Date(now.getTime() + delay).toISOString(), ...(attempts >= MAX_ATTEMPTS ? { parked: true } : {}) };
      });
      writeOutbox(p, list);
    });
    return { code: EXIT.failed, message: `sent ${sent}, then failed (HTTP ${r.status || "-"}); the rest stay queued`, sent };
  }
  return { code: EXIT.sent, message: `sent ${sent}`, sent };
}
