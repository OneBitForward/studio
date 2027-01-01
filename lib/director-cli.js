// CLI behind `studio ask`, `studio answer`, `studio questions` and `studio notify`.
// bin/studio resolves the settings and passes them as environment variables.
// Exit codes: 0 ok, 1 error, 2 invalid input or refused, 3 no answer yet / not configured, 4 unknown ref or held,
// 5 duplicate, 6 send failed (queued), 7 rate limited, 8 the question was withdrawn by the Director,
// 10 token needed (bin/studio re-runs under studio secrets run).
import { lstatSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { ACTIONS, ANSWER_VERSION, CONVERSATION_LABEL, DirectorError, conversationProblem, normalizeAnswer, rejectReason, LIMITS, WITHDRAWN, ask, cleanNote, cleanReason, directorOptions, findQuestion, ingest, record, state, validRef, withdraw, writeSnapshot, paths, ensureDir } from "./director.js";
import { agentMarkers, agentRefusal } from "./agent-markers.js";
import { clean } from "./text.js";
import { CostError, syncApprovals } from "./costs.js";
import { knownProducts } from "./products-known.js";
import { SHARED, spendText } from "./spend.js";
import { formatQuestion } from "./question-format.js";
import { EXIT, TEST_TOKEN, composeNotice, composeQuestion, flush, notify, outboxStatus, queueReceipt, queueReceiptLocked, queueWithdrawNotice, receiptWaiting } from "./notify.js";

const MAX_WAIT_SECONDS = 86_400;
const MAX_HISTORY = 200;

// settledAt Q: when Q was answered or withdrawn (ms; 0 when unknown).
const settledAt = (q) => Date.parse(q.answer?.ts ?? q.withdrawn?.ts ?? "") || 0;

// parse ARGS SPEC: SPEC maps a flag to "value", "list" or "bool". Other words are positional.
function parse(args, spec) {
  const out = { _: [] };
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === "--") {
      out._.push(...args.slice(i + 1));
      break;
    }
    if (a.startsWith("--")) {
      const kind = spec[a];
      if (!kind) throw new DirectorError(`unknown option ${a}`);
      const key = a.slice(2);
      if (kind === "bool") {
        out[key] = true;
        continue;
      }
      if (i + 1 >= args.length) throw new DirectorError(`${a} needs a value`);
      const v = args[++i];
      if (kind === "list") (out[key] ??= []).push(v);
      else if (key in out) throw new DirectorError(`${a} given twice`);
      else out[key] = v;
    } else {
      out._.push(a);
    }
  }
  return out;
}

function sleepSeconds(s) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, s * 1000);
}

// refuseAgents CTX WHAT: the Director's commands never run in an agent or CI session (lib/agent-markers.js).
// Accident protection, not a boundary (docs/threat-model.md); there is no confirmation code.
function refuseAgents(ctx, what) {
  const markers = agentMarkers(ctx.env);
  if (markers.length) throw new DirectorError(agentRefusal(what, markers));
}

// cliProvenance: the record a terminal answer or withdrawal carries (director.js directorConfirmed).
const cliProvenance = (ctx) => ({ method: "cli", at: ctx.now().toISOString(), pid: process.pid, uid: typeof process.getuid === "function" ? process.getuid() : -1 });

const oneLine = (s, max) => clean(s, max).replace(/\s+/g, " ").trim();

const withdrawnText = (q) => `${q.ref} was withdrawn by the Director${q.withdrawn?.reason ? `: ${clean(q.withdrawn.reason, LIMITS.reason)}` : ""}`;

// ingestWithReceipts: ingest reply files, then queue one receipt per reply for the Director, so
// an answer that was accepted, rejected or pre-empted is always visible in the chat.
// The receipt is queued before the reply file is removed (see ingest's onOutcome), and
// queueReceipt is idempotent per reply, so a crash in between never loses or repeats one.
function ingestWithReceipts(dir, ctx) {
  const on = (ctx.env.STUDIO_CHANNEL ?? "telegram") === "telegram";
  return ingest(dir, ctx.now(), on ? { onOutcome: (o) => queueReceipt(dir, o, ctx.now()) } : {});
}

function stateDir(env) {
  const d = env.STUDIO_STATE_DIR;
  paths(d); // validates
  return d;
}

const USAGE = {
  ask: `usage: studio ask --project P --action ${ACTIONS.join("|")} [--kind question|blocker|approval] [--tier chat|dashboard] "summary" [--option A ...] [--link URL] [--request-key KEY]\n       for --action spend: [--amount N --cadence one-off|monthly|yearly --category C --what TEXT [--currency X] [--provider TEXT] [--product P]]`,
  answer: 'usage: studio answer get REF [--wait SECONDS] | studio answer set REF VALUE [--note "text"] --source cli | studio answer from-conversation REF VALUE [--note "text"] (a Product Lead session with Remote Control, for its own routine question)',
  questions: 'usage: studio questions [--open | --history N] [--json] | studio questions withdraw REF [--reason "text"]',
  notify: 'usage: studio notify --project P --kind digest|blocker|ci|info "summary" [--link URL]',
};

// The structured fields of a spend question (--action spend): what it costs, how often, what for. With them the
// Director's Approve records the cost in the ledger (lib/costs.js); without them the question still works and shows
// "no amount given".
const SPEND_FLAGS = ["--amount", "--currency", "--cadence", "--category", "--provider", "--product", "--what"];

// askSpend: the spend block for ask(), or undefined when no spend flag was given. The product must be one the
// harness knows (the product list and Product Lead records), or studio for a shared cost; without --product it is the
// --project when that is a known product, else studio.
async function askSpend(o, ctx, dir) {
  const given = SPEND_FLAGS.map((f) => f.slice(2)).filter((k) => k in o);
  if (!given.length) return undefined;
  const spend = { defaultCurrency: ctx.env.STUDIO_CURRENCY };
  for (const k of given) spend[k] = o[k];
  const known = await ctx.knownProducts(ctx.env, dir);
  if (spend.product === undefined) spend.product = known.includes(o.project) ? o.project : SHARED;
  else if (spend.product !== SHARED && !known.includes(spend.product)) throw new DirectorError(`--product ${clean(spend.product, 40)} is not a known product; use ${SHARED} for a shared cost, or one of: ${known.join(", ") || "(none found)"}`);
  return spend;
}

const PRODUCT_RE = /^[a-z][a-z0-9-]{0,39}$/;

// remoteRecorded(dir, product): the harness's own start record (<state>/product-lead/<product>/target.json) says this
// session was started with Remote Control. The environment marker alone is not enough.
function remoteRecorded(dir, product) {
  try {
    const file = join(dir, "product-lead", product, "target.json");
    const st = lstatSync(file, { throwIfNoEntry: false });
    if (!st || !st.isFile() || st.size > 4096) return false;
    return JSON.parse(readFileSync(file, "utf8"))?.remote === true;
  } catch {
    return false;
  }
}

async function cmdAsk(args, ctx) {
  const o = parse(args, { "--project": "value", "--action": "value", "--kind": "value", "--tier": "value", "--option": "list", "--link": "value", "--request-key": "value", ...Object.fromEntries(SPEND_FLAGS.map((f) => [f, "value"])) });
  if (o._.length !== 1 || !o.project || !o.action) throw new DirectorError(USAGE.ask);
  // A request key is the harness's own (studio product pr asks in-process, with a keyed hash of a secret in the
  // state folder): never passed from an agent or CI session, so a session cannot plant a question under one.
  if (o["request-key"] !== undefined) refuseAgents(ctx, "Asking with --request-key");
  const dir = stateDir(ctx.env);
  const spend = await askSpend(o, ctx, dir);
  // Who asked, when a Product Lead session did: only the harness's own session variables say so (never a flag).
  const askedBy = ctx.env.STUDIO_AGENT === "1" && PRODUCT_RE.test(String(ctx.env.STUDIO_PRODUCT_LEAD_PRODUCT ?? "")) ? `product-lead:${ctx.env.STUDIO_PRODUCT_LEAD_PRODUCT}` : undefined;
  const { question, upgraded } = ask(dir, { ...(askedBy ? { askedBy } : {}), project: o.project, action: o.action, kind: o.kind, tier: o.tier, summary: o._[0], options: o.option, link: o.link, ...(o["request-key"] !== undefined ? { requestKey: o["request-key"] } : {}), ...(spend ? { spend } : {}) }, ctx.now());
  if (upgraded) ctx.io.stderr(`note: ${question.ref} touches a high-stakes topic, so it can only be approved in the dashboard\n`);
  ctx.io.stdout(`${question.ref}\n`);
  return 0;
}

// from-conversation: a Product Lead records what the Director typed in its Remote Control conversation as the answer to
// ITS OWN routine question (Product Director, 2026-12-31, Q-24). Every check is made here and again by rejectReason when
// the answer is read, so a forged line never counts. Nothing else in an agent session may write an answer.
function cmdFromConversation(rest, ctx, dir) {
  const o = parse(rest, { "--note": "value" });
  if (o._.length !== 2) throw new DirectorError(USAGE.answer);
  const product = ctx.env.STUDIO_PRODUCT_LEAD_PRODUCT;
  if (ctx.env.STUDIO_AGENT !== "1" || typeof product !== "string" || !PRODUCT_RE.test(product)) throw new DirectorError("studio answer from-conversation runs only inside a Product Lead session; the Director answers in the Console, in Telegram or at a terminal");
  if (ctx.env.STUDIO_PRODUCT_LEAD_REMOTE !== "1") throw new DirectorError("studio answer from-conversation is for a Product Lead session started with Remote Control; in any other session the Director answers in the Console, in Telegram or at a terminal");
  if (!remoteRecorded(dir, product)) throw new DirectorError("this Product Lead session has no start record with Remote Control, so studio answer from-conversation is refused; the Director answers in the Console, in Telegram or at a terminal");
  const ref = validRef(o._[0]);
  const note = cleanNote(o.note);
  const q = findQuestion(dir, ref);
  if (!q) throw new DirectorError(`unknown question ${ref}`, 4);
  if (q.project !== product) throw new DirectorError(`${ref} was not asked by the Product Lead of ${product}`);
  if (q.status === "withdrawn") throw new DirectorError(`${withdrawnText(q)} and can no longer be answered`, WITHDRAWN);
  if (q.answer) throw new DirectorError(`${ref} is already answered (${oneLine(q.answer.answer, 200)}, ${q.answer.label ?? `via ${q.answer.source}`}): use that answer, and tell the Director in the conversation if what they typed differs`);
  const why = conversationProblem(q);
  if (why) throw new DirectorError(why);
  // Checked before anything is written, so a refused answer leaves no line (the store checks again when it reads).
  const why2 = rejectReason(q, { v: ANSWER_VERSION, ref, source: "conversation", answer: normalizeAnswer(q, o._[1]), by: `product-lead:${product}`, ...(note ? { note } : {}) });
  if (why2) throw new DirectorError(`${ref}: ${why2}`);
  // The Director's notice is the only way a wrongly recorded answer is noticed, so it is queued first, in the same locked
  // step that writes the answer (record's beforeAppend), keyed on the question: if it cannot be queued nothing is
  // recorded, and a retry after a crash in between queues no second one.
  let r;
  try {
    // "duplicate" is fine only while the notice of an earlier attempt still waits in the queue (convState sends it for
    // the answer recorded now). A notice remembered as sent while the question is still unanswered was not about this
    // answer, so recording it here would leave the Director with no notice of it: refused.
    const key = `conversation:${ref}`;
    const beforeAppend = (qq, a) => {
      const p = paths(dir);
      if (queueReceiptLocked(p, { ok: true, ref, project: qq.project, answer: a.answer, via: "conversation", key }, ctx.now()) === "duplicate" && !receiptWaiting(p, key)) {
        throw new DirectorError(`${ref}: a notice about this question is already recorded as sent, so a new answer here would reach the Director with no notice of its own; nothing was recorded. Ask the Director to answer it in Studio Console or at a terminal`);
      }
    };
    r = record(dir, { ref, answer: o._[1], source: "conversation", by: `product-lead:${product}`, note, beforeAppend }, ctx.now());
  } catch (e) {
    if (e instanceof DirectorError) throw e;
    throw new DirectorError(`${ref}: the Director's notice could not be queued, so nothing was recorded (${clean(String(e?.message ?? e), 120)})`);
  }
  if (r.reason) {
    ctx.io.stderr(`recorded, but not accepted: ${r.reason}\n`);
    return 1;
  }
  ctx.io.stdout(`${JSON.stringify({ ...r.answer, label: CONVERSATION_LABEL })}\n`);
  return 0;
}

async function cmdAnswer(args, ctx) {
  const [sub, ...rest] = args;
  const dir = stateDir(ctx.env);
  if (sub === "get") {
    const o = parse(rest, { "--wait": "value" });
    if (o._.length !== 1) throw new DirectorError(USAGE.answer);
    const ref = validRef(o._[0]);
    let wait = 0;
    if (o.wait !== undefined) {
      if (!/^[0-9]{1,6}$/.test(o.wait) || Number(o.wait) > MAX_WAIT_SECONDS) throw new DirectorError(`--wait takes 0-${MAX_WAIT_SECONDS} seconds`);
      wait = Number(o.wait);
    }
    const deadline = Date.now() + wait * 1000;
    for (;;) {
      ingestWithReceipts(dir, ctx);
      const q = findQuestion(dir, ref);
      if (!q) throw new DirectorError(`unknown question ${ref}`, 4);
      if (q.answer) {
        ctx.io.stdout(`${JSON.stringify(q.answer)}\n`);
        return 0;
      }
      if (q.status === "withdrawn") {
        // Never an answer: nothing on stdout, and a code of its own so a waiting agent stops at once.
        ctx.io.stderr(`${withdrawnText(q)}\n`);
        return WITHDRAWN;
      }
      if (Date.now() >= deadline) {
        ctx.io.stderr(`no accepted answer for ${ref} yet${q.rejected ? ` (${q.rejected} not accepted)` : ""}\n`);
        return 3;
      }
      ctx.sleep(Math.min(ctx.pollSeconds, Math.max(0.05, (deadline - Date.now()) / 1000)));
    }
  }
  if (sub === "from-conversation") return cmdFromConversation(rest, ctx, dir);
  if (sub === "set") {
    const o = parse(rest, { "--source": "value", "--note": "value" });
    if (o._.length !== 2 || o.source !== "cli") throw new DirectorError(`${USAGE.answer} (only --source cli is accepted from the terminal)`);
    const ref = validRef(o._[0]);
    // The note is the Director's own words: never written from an agent or CI session, at any tier.
    if (o.note !== undefined) refuseAgents(ctx, `Adding a note to the answer to ${ref}`);
    const note = cleanNote(o.note); // checked before anything is read, so a refused note never reaches the store
    const q = findQuestion(dir, ref);
    if (!q) throw new DirectorError(`unknown question ${ref}`, 4);
    if (q.status === "withdrawn") throw new DirectorError(`${withdrawnText(q)} and can no longer be answered`, WITHDRAWN);
    let confirm;
    // A gate approval question (it carries a binding, lib/approval-record.js): its "approve" writes the approval
    // record, which agents never do, at any tier.
    if (q.approval !== undefined && q.tier !== "dashboard") refuseAgents(ctx, `Answering ${ref} (a gate approval)`);
    if (q.tier === "dashboard") {
      // Dashboard tier: the Director's answer, from a terminal (or the Console); never an agent's.
      refuseAgents(ctx, `Answering ${ref} (dashboard tier)`);
      confirm = cliProvenance(ctx);
    }
    // A spend question: the cost the ledger gets is printed before anything is recorded, whatever the summary says.
    if (q.action === "spend") ctx.io.stderr(`${ref}: ${spendText(q)}\n`);
    const r = record(dir, { ref, answer: o._[1], source: "cli", by: `cli:${ctx.env.USER ?? "local"}`, confirm, note }, ctx.now());
    if (r.reason) {
      ctx.io.stderr(`recorded, but not accepted: ${r.reason}\n`);
      return 1;
    }
    // An approved spend question with an amount becomes its cost entry now (exactly once; lib/costs.js).
    if (q.action === "spend") {
      try {
        for (const row of syncApprovals(dir, { now: ctx.now(), lockMs: ctx.costLockMs })) ctx.io.stderr(`recorded cost ${row.id} for ${row.approval}\n`);
      } catch (e) {
        ctx.io.stderr(`note: the cost entry for ${ref} was not written yet (${e instanceof CostError ? e.message : e?.code ?? "error"}); studio costs list writes it\n`);
      }
    }
    ctx.io.stdout(`${JSON.stringify(r.answer)}\n`);
    return 0;
  }
  throw new DirectorError(USAGE.answer);
}

// cmdWithdraw: the Director retires a question that is no longer needed (here or in the Console), for
// every tier: refused in an agent or CI session before anything is read. The store refuses an answered
// question and treats a second withdrawal as a no-op. The Telegram notice is a second step whose completion
// is recorded in the withdrawals log; if it failed, a repeated withdraw finishes only that step. A repeat
// with nothing left to do changes nothing.
async function cmdWithdraw(args, ctx) {
  refuseAgents(ctx, "Withdrawing a question");
  const o = parse(args, { "--reason": "value" });
  if (o._.length !== 1) throw new DirectorError(USAGE.questions);
  const ref = validRef(o._[0]);
  const dir = stateDir(ctx.env);
  const reason = cleanReason(o.reason);
  const q = findQuestion(dir, ref);
  if (!q) throw new DirectorError(`unknown question ${ref}`, 4);
  if (q.status === "withdrawn" && q.withdrawn.noticeDone) {
    ctx.io.stdout(`${ref} was already withdrawn; nothing changed\n`);
    return 0;
  }
  if (q.status === "answered") throw new DirectorError(`${ref} is already answered, so it is settled and cannot be withdrawn`);
  let repeat = q.status === "withdrawn";
  let question = q;
  if (!repeat) {
    // Withdrawn meanwhile (the Console, another terminal): only the notice step may be left (it is idempotent).
    const w = withdraw(dir, { ref, reason, by: `cli:${ctx.env.USER ?? "local"}`, confirm: cliProvenance(ctx) }, ctx.now());
    question = w.question;
    repeat = w.already;
    if (!repeat) ctx.io.stdout(`${ref} withdrawn\n`);
  }
  let outcome = "";
  try {
    outcome = queueWithdrawNotice(dir, question, ctx.now(), { channel: (ctx.env.STUDIO_CHANNEL ?? "telegram") === "telegram" });
  } catch (e) {
    ctx.io.stderr(`note: ${ref} is withdrawn, but its Telegram notice step failed (${e instanceof DirectorError ? e.message : e?.code ?? "error"}). Run studio questions withdraw ${ref} again to finish it.\n`);
    return repeat ? 1 : 0;
  }
  if (repeat) ctx.io.stdout(`${ref} was already withdrawn; ${outcome === "done" ? "nothing changed" : "its Telegram notice step is now done"}\n`);
  return 0;
}

async function cmdQuestions(args, ctx) {
  if (args[0] === "withdraw") return cmdWithdraw(args.slice(1), ctx);
  const o = parse(args, { "--open": "bool", "--json": "bool", "--history": "value" });
  if (o._.length) throw new DirectorError(USAGE.questions);
  let list = state(stateDir(ctx.env), ctx.now());
  if (o.open && o.history !== undefined) throw new DirectorError("--open and --history cannot be combined");
  if (o.open) list = list.filter((q) => q.status === "open");
  if (o.history !== undefined) {
    // Bounded: every open question, then the newest N settled ones (by when they were settled).
    if (!/^[1-9][0-9]{0,2}$/.test(o.history) || Number(o.history) > MAX_HISTORY) throw new DirectorError(`--history takes 1-${MAX_HISTORY}`);
    const settled = list.filter((q) => q.status !== "open").sort((a, b) => settledAt(b) - settledAt(a));
    list = [...list.filter((q) => q.status === "open"), ...settled.slice(0, Number(o.history))];
  }
  if (o.json) {
    // directorOptions: what the harness adds for the Director (the reserved changes), listed apart from the asker's options.
    ctx.io.stdout(`${JSON.stringify(list.map(({ rejected, ...q }) => ({ ...q, ...(q.action === "spend" ? { costLine: spendText(q) } : {}), directorOptions: directorOptions(q) })))}\n`);
    return 0;
  }
  for (const q of list) {
    // An answered question also shows its answer and the Director's note, each on one line (tabs and line breaks
    // become spaces, so the columns stay intact).
    const answered = q.answer ? [`answer: ${oneLine(q.answer.answer, LIMITS.answer)}`, ...(q.answer.note ? [`note: ${oneLine(q.answer.note, LIMITS.note)}`] : [])] : [];
    // Numbered points in the summary go one per line below the row, indented (the row keeps the lead).
    const fq = typeof q.summary === "string" ? formatQuestion(q.summary) : null;
    const points = fq && fq.items.length ? fq : null;
    ctx.io.stdout(`${[q.ref, q.status, q.project, q.kind, q.tier, `${Math.floor(q.ageSeconds / 60)}m`, points ? points.lead : q.summary, ...answered].join("\t")}\n`);
    if (points) ctx.io.stdout(`${[...points.items.map((t, i) => `\t  ${i + 1}. ${t}`), ...(points.tail ? [`\t  ${points.tail}`] : [])].join("\n")}\n`);
    if (q.action === "spend") ctx.io.stdout(`\t${spendText(q)}\n`);
  }
  return 0;
}

async function report(ctx, r) {
  if (r.code === EXIT.needToken) return r.code;
  const line = `${r.message}\n`;
  if (r.code === EXIT.sent || r.code === EXIT.held) ctx.io.stdout(line);
  else ctx.io.stderr(line);
  return r.code;
}

async function cmdNotify(args, ctx) {
  const o = parse(args, { "--project": "value", "--kind": "value", "--link": "value" });
  if (o._.length !== 1 || !o.project || !o.kind) throw new DirectorError(USAGE.notify);
  const text = composeNotice({ project: o.project, kind: o.kind, summary: o._[0], link: o.link });
  return report(ctx, await notify({ stateDir: stateDir(ctx.env), kind: o.kind, project: o.project, text, env: ctx.env, now: ctx.now(), fetchImpl: ctx.fetchImpl }));
}

async function cmdNotifyQuestion(args, ctx) {
  if (args.length !== 1) throw new DirectorError("usage: notify-question REF");
  const dir = stateDir(ctx.env);
  const q = findQuestion(dir, validRef(args[0]));
  if (!q) throw new DirectorError(`unknown question ${args[0]}`, 4);
  // Re-checked under the lock that queues or reserves the ping: a question withdrawn (or answered) after
  // `studio ask` recorded it is never pinged.
  const stale = () => {
    const now = findQuestion(dir, q.ref);
    return now && now.status !== "open" ? `${q.ref} was ${now.status === "withdrawn" ? "withdrawn by the Director" : "already answered"}` : null;
  };
  return report(ctx, await notify({ stateDir: dir, kind: q.kind, project: q.project, text: composeQuestion(q), alsoTexts: [composeQuestion(q, { legacy: true })], ref: q.ref, env: ctx.env, now: ctx.now(), fetchImpl: ctx.fetchImpl, stale }));
}

const COMMANDS = {
  ask: cmdAsk,
  answer: cmdAnswer,
  questions: cmdQuestions,
  notify: cmdNotify,
  "notify-question": cmdNotifyQuestion,
  flush: async (args, ctx) => {
    const retry = args[0] === "--retry";
    if (args.length > (retry ? 1 : 0)) throw new DirectorError("usage: flush [--retry]");
    return report(ctx, await flush({ stateDir: stateDir(ctx.env), env: ctx.env, now: ctx.now(), fetchImpl: ctx.fetchImpl, retry }));
  },
  ingest: async (args, ctx) => {
    const dir = stateDir(ctx.env);
    const r = ingestWithReceipts(dir, ctx);
    if (r.recorded || r.dropped) ctx.io.stdout(`ingested ${r.recorded} (${r.accepted} accepted), dropped ${r.dropped}\n`);
    return 0;
  },
  "outbox-status": async (args, ctx) => {
    ctx.io.stdout(`${JSON.stringify(outboxStatus(stateDir(ctx.env), ctx.now()))}\n`);
    return 0;
  },
  // init: create the state directories (700) and the concierge snapshot.
  init: async (args, ctx) => {
    const dir = stateDir(ctx.env);
    const p = paths(dir);
    for (const d of [p.state, p.director, p.concierge, p.replies]) ensureDir(d);
    writeSnapshot(dir, ctx.now());
    return 0;
  },
};

export async function main(argv, opts = {}) {
  // Relaxed (test) mode: the shell step never read the secret store; only the fixed fake token is used.
  const base = opts.env ?? process.env;
  const env = base.STUDIO_PIN_RELAXED === "1" ? { ...base, TELEGRAM_BOT_TOKEN: TEST_TOKEN } : base;
  const out = (s) => process.stdout.write(s);
  const err = (s) => process.stderr.write(s);
  const ctx = {
    env,
    io: { stdout: opts.stdout ?? out, stderr: opts.stderr ?? err },
    now: opts.now ?? (() => new Date()),
    sleep: opts.sleep ?? sleepSeconds,
    pollSeconds: opts.pollSeconds ?? 1,
    fetchImpl: opts.fetchImpl,
    knownProducts: opts.knownProducts ?? knownProducts,
    costLockMs: opts.costLockMs, // how long answer set waits for the cost ledger's lock (tests); the default otherwise
  };
  const [cmd, ...args] = argv;
  const fn = COMMANDS[cmd];
  try {
    if (!fn) throw new DirectorError(`unknown command ${cmd ?? ""}`);
    return await fn(args, ctx);
  } catch (e) {
    if (e instanceof DirectorError) {
      ctx.io.stderr(`${e.message}\n`);
      return e.code;
    }
    ctx.io.stderr(`error: ${e?.code ?? e?.name ?? "unexpected failure"}\n`);
    return 1;
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
