// CLI behind `studio ask`, `studio answer`, `studio questions` and `studio notify`.
// bin/studio resolves the settings and passes them as environment variables.
// Exit codes: 0 ok, 1 error, 2 invalid input, 3 no answer yet / not configured, 4 unknown ref or held,
// 5 duplicate, 6 send failed (queued), 7 rate limited, 10 token needed (bin/studio re-runs under studio secrets run).
import { closeSync, openSync, readSync, writeSync } from "node:fs";
import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { ACTIONS, DirectorError, ask, findQuestion, ingest, record, state, validRef, writeSnapshot, paths, ensureDir } from "./director.js";
import { EXIT, TEST_TOKEN, composeNotice, composeQuestion, flush, notify, outboxStatus, queueReceipt } from "./notify.js";

const MAX_WAIT_SECONDS = 86_400;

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

// openTerminal: the controlling terminal, opened in blocking mode. Reading /dev/tty (not fd 0)
// works whatever stdin is, and does not hit EAGAIN on a non-blocking stdin. Returns null when
// the process has no controlling terminal.
export function openTerminal(open = openSync) {
  let fd;
  try {
    fd = open("/dev/tty", "r+");
  } catch {
    return null;
  }
  return {
    write: (text) => writeSync(fd, text),
    readLine: (max = 128) => {
      const buf = Buffer.alloc(1);
      let line = "";
      while (line.length < max) {
        let n;
        try {
          n = readSync(fd, buf, 0, 1, null);
        } catch (e) {
          if (e.code === "EAGAIN") {
            sleepSeconds(0.05);
            continue;
          }
          throw e;
        }
        if (n <= 0) break;
        const c = buf.toString("utf8", 0, n);
        if (c === "\n" || c === "\r") break;
        line += c;
      }
      return line;
    },
    close: () => closeSync(fd),
  };
}

function ttyName() {
  try {
    return execFileSync("ps", ["-o", "tty=", "-p", String(process.pid)], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"], timeout: 2000 }).trim() || null;
  } catch {
    return null;
  }
}

// confirmOnTerminal: for dashboard-tier questions the terminal stands in for the dashboard until
// identity-bound approval exists, so a person must type the ref on the controlling terminal.
// On a machine where agents run as the same user this stops accidents, not a misbehaving agent.
// Returns the provenance record, or null when not confirmed.
function confirmOnTerminal(ctx, q) {
  const term = ctx.openTerminal();
  if (!term) return null;
  try {
    term.write(`${q.ref} is a dashboard-tier ${q.kind}: ${q.summary}\nType ${q.ref} to confirm: `);
    if (term.readLine().trim() !== q.ref) return null;
  } finally {
    term.close();
  }
  return { method: "tty", pid: process.pid, ppid: process.ppid, uid: typeof process.getuid === "function" ? process.getuid() : -1, tty: ctx.ttyName(), at: ctx.now().toISOString() };
}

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
  ask: `usage: studio ask --project P --action ${ACTIONS.join("|")} [--kind question|blocker|approval] [--tier chat|dashboard] "summary" [--option A ...] [--link URL]`,
  answer: "usage: studio answer get REF [--wait SECONDS] | studio answer set REF VALUE --source cli",
  questions: "usage: studio questions [--open] [--json]",
  notify: 'usage: studio notify --project P --kind digest|blocker|ci|info "summary" [--link URL]',
};

async function cmdAsk(args, ctx) {
  const o = parse(args, { "--project": "value", "--action": "value", "--kind": "value", "--tier": "value", "--option": "list", "--link": "value" });
  if (o._.length !== 1 || !o.project || !o.action) throw new DirectorError(USAGE.ask);
  const { question, upgraded } = ask(stateDir(ctx.env), { project: o.project, action: o.action, kind: o.kind, tier: o.tier, summary: o._[0], options: o.option, link: o.link }, ctx.now());
  if (upgraded) ctx.io.stderr(`note: ${question.ref} touches a high-stakes topic, so it can only be approved in the dashboard\n`);
  ctx.io.stdout(`${question.ref}\n`);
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
      if (Date.now() >= deadline) {
        ctx.io.stderr(`no accepted answer for ${ref} yet${q.rejected ? ` (${q.rejected} not accepted)` : ""}\n`);
        return 3;
      }
      ctx.sleep(Math.min(ctx.pollSeconds, Math.max(0.05, (deadline - Date.now()) / 1000)));
    }
  }
  if (sub === "set") {
    const o = parse(rest, { "--source": "value" });
    if (o._.length !== 2 || o.source !== "cli") throw new DirectorError(`${USAGE.answer} (only --source cli is accepted from the terminal)`);
    const ref = validRef(o._[0]);
    const q = findQuestion(dir, ref);
    if (!q) throw new DirectorError(`unknown question ${ref}`, 4);
    let confirm;
    if (q.tier === "dashboard") {
      confirm = confirmOnTerminal(ctx, q);
      if (!confirm) {
        throw new DirectorError(`${ref} is dashboard-tier: run this on a terminal and type the ref to confirm. This guards against accidents; agents must never answer Director questions.`);
      }
    }
    const r = record(dir, { ref, answer: o._[1], source: "cli", by: `cli:${ctx.env.USER ?? "local"}`, confirm }, ctx.now());
    if (r.reason) {
      ctx.io.stderr(`recorded, but not accepted: ${r.reason}\n`);
      return 1;
    }
    ctx.io.stdout(`${JSON.stringify(r.answer)}\n`);
    return 0;
  }
  throw new DirectorError(USAGE.answer);
}

async function cmdQuestions(args, ctx) {
  const o = parse(args, { "--open": "bool", "--json": "bool" });
  if (o._.length) throw new DirectorError(USAGE.questions);
  let list = state(stateDir(ctx.env), ctx.now());
  if (o.open) list = list.filter((q) => q.status === "open");
  if (o.json) {
    ctx.io.stdout(`${JSON.stringify(list.map(({ rejected, ...q }) => q))}\n`);
    return 0;
  }
  for (const q of list) {
    ctx.io.stdout(`${[q.ref, q.status, q.project, q.kind, q.tier, `${Math.floor(q.ageSeconds / 60)}m`, q.summary].join("\t")}\n`);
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
  return report(ctx, await notify({ stateDir: dir, kind: q.kind, project: q.project, text: composeQuestion(q), env: ctx.env, now: ctx.now(), fetchImpl: ctx.fetchImpl }));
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
    openTerminal: opts.openTerminal ?? (() => openTerminal()),
    ttyName: opts.ttyName ?? ttyName,
    now: opts.now ?? (() => new Date()),
    sleep: opts.sleep ?? sleepSeconds,
    pollSeconds: opts.pollSeconds ?? 1,
    fetchImpl: opts.fetchImpl,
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
