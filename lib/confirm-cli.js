// studio confirm: the Director records that a repository setting GitHub shows to admins only was checked by
// hand, so the check stops counting as "needs you" until the confirmation expires (lib/confirmations.js).
//
//   studio confirm repo <owner/name> <check-id> [--days N]   live re-check, attestation, code typed on /dev/tty
//   studio confirm repo <owner/name> --all [--days N]        the same for every check that can be confirmed now, one code each
//   studio confirm --list [--json]                            every record: valid, expired or invalid (and why)
//   studio confirm --clear <id>                               remove one (code typed on /dev/tty)
//   studio confirm --prune                                    remove expired and invalid records
//
// The Director only. Agents never run it (claude/STUDIO.md; the studio-confirm deny rules in
// config/claude-permissions.json); writes refuse when an agent or CI marker is set, and confirm and clear
// need a random code shown and read on the controlling terminal only (lib/tty-confirm.js). There is no
// Console endpoint and no API. bin/studio passes STUDIO_STATE_DIR and STUDIO_REPOS.
//
// Exit codes: 0 done, 1 error, 2 invalid input or refused, 3 nothing to confirm (the live check does not
// allow it), 4 no such confirmation.
import { spawnSync } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  ConfirmError, DEFAULT_DAYS, ID_RE, MAX_DAYS, MIN_DAYS, buildRecord, clearRecord, isConfirmable, loadValid, pruneRecords, readRecords, writeRecord,
} from "./confirmations.js";
import { CHECK_IDS, REASONS, checkAll, detectHarness, dropCachedConfirmations, isValidRepo, loadJson, makeGh, parseRepoList } from "./repos.js";
import { agentMarkers, confirmOnTty, openTerminal, refusalText } from "./tty-confirm.js";
import { clean } from "./text.js";
import { DirectorError } from "./director.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const DAY_MS = 86_400_000;
export const USAGE = "usage: studio confirm repo <owner/name> <check-id> [--days N] | studio confirm repo <owner/name> --all [--days N] | studio confirm --list [--json] | studio confirm --clear <id> | studio confirm --prune";
const day = (ms) => new Date(ms).toISOString().slice(0, 10);

function stateDir(env) {
  const d = env.STUDIO_STATE_DIR;
  if (typeof d !== "string" || !d.startsWith("/")) throw new ConfirmError("STUDIO_STATE_DIR must be an absolute path (run this through bin/studio)", 1);
  return d;
}

function refuseAgents(env, what) {
  const markers = agentMarkers(env);
  if (markers.length) throw new ConfirmError(refusalText({ reason: "agent", markers }, what));
}

// notifyDirector TEXT: one info notice through `studio notify` (queued if the channel is down). Returns its
// exit code; a failure never fails the command.
function notifyDirector(text) {
  try {
    const r = spawnSync(join(ROOT, "bin", "studio"), ["notify", "--project", "studio", "--kind", "info", text], { stdio: "ignore", timeout: 60_000 });
    return typeof r.status === "number" ? r.status : 1;
  } catch {
    return 1;
  }
}

function tell(ctx, text) {
  let code;
  try {
    code = ctx.notify(text);
  } catch {
    code = 1;
  }
  // 0 sent, 4 held for quiet hours, 5 duplicate: nothing to say. Anything else stays queued or is off.
  if (![0, 4, 5].includes(code)) ctx.err(`note: the notice to the Director was not sent now (studio notify exit ${code}); it is queued when the channel is set up\n`);
}

function parseDays(v) {
  if (v === undefined) return DEFAULT_DAYS;
  if (!/^[0-9]{1,3}$/.test(v) || Number(v) < MIN_DAYS || Number(v) > MAX_DAYS) throw new ConfirmError(`--days takes a whole number of days, ${MIN_DAYS} to ${MAX_DAYS}`);
  return Number(v);
}

const SOON_MS = 14 * DAY_MS;

// liveRepo REPO CTX DIR: a live re-check of this one repository, never the cache: the record is bound to what
// GitHub says now. Returns {r, catalogue}; throws (exit 3) when GitHub did not report what a record binds to.
async function liveRepo(repo, ctx, dir) {
  if (!parseRepoList(ctx.env.STUDIO_REPOS).repos.includes(repo)) throw new ConfirmError(`${repo} is not a managed repository (studio repo list)`);
  const catalogue = ctx.catalogue ?? loadJson("repo-checks.json");
  const report = await checkAll([repo], {
    gh: ctx.gh ?? makeGh({ timeoutMs: Number(ctx.env.STUDIO_REPO_TIMEOUT_MS) || 20_000 }),
    rules: ctx.rules ?? loadJson("repo-rules.json"),
    catalogue,
    harness: ctx.harness ?? (await detectHarness(ctx.env)),
    confirmations: loadValid(dir, ctx.now()),
    now: () => new Date(ctx.now()),
  });
  const r = report.repos[0];
  if (!r.repoId || !r.ownerId || !r.defaultBranch) throw new ConfirmError(`GitHub did not report the id, owner id and default branch of ${repo}, so nothing can be confirmed: ${clean(r.checks[0] && r.checks[0].detail, 200)}`, 3);
  return { r, catalogue };
}

// whyNot REPO C CATALOGUE: why check C cannot be confirmed now (an error message), or null.
function whyNot(repo, c, catalogue) {
  if (c.status !== "manual") return `${c.id} is ${c.status} for ${repo} now, not "needs you"; there is nothing to confirm.`;
  if (!isConfirmable(catalogue, c.id, c.reason)) {
    return `${c.id} needs you because ${REASONS[c.reason] ?? "it could not be read"} (${c.reason}). Only settings GitHub shows to admins only can be confirmed; this one the harness should be able to read, so fix the cause and run studio repo check ${repo} again.`;
  }
  return null;
}

// confirmOne: show one check, ask for its own fresh code on the terminal and, when typed, audit and write the
// record. Returns "confirmed", or "skipped" / "quit" (only in a walk-through, CHOICES); otherwise throws.
function confirmOne({ ctx, dir, repo, r, c, catalogue, days, choices }) {
  const entry = catalogue[c.id];
  const until = ctx.now() + days * DAY_MS;
  const text = [
    `Confirm for ${repo}: ${entry.title} (${c.id})`,
    `What: ${entry.what}`,
    `Why: ${entry.why}`,
    `Now: ${clean(c.detail, 400)}`,
    `Check it here: ${c.fix.url}`,
    ...(c.confirmation ? [`This replaces the confirmation that runs until ${c.confirmation.expiresAt.slice(0, 10)}.`] : []),
    "",
    `I checked on GitHub on ${day(ctx.now())} that ${entry.attest} holds for ${repo}, and I will re-check by ${day(until)}.`,
  ].join("\n");
  const ok = confirmOnTty({ env: ctx.env, openTerminal: ctx.openTerminal, pick: ctx.pick, text, choices });
  if (!ok.ok) {
    if (choices && (ok.reason === "skip" || ok.reason === "mismatch")) return "skipped";
    if (choices && ok.reason === "quit") return "quit";
    throw new ConfirmError(refusalText(ok, "Confirming"));
  }
  const rec = buildRecord({ repo, ownerId: r.ownerId, repoId: r.repoId, checkId: c.id, reason: c.reason, defaultBranch: r.defaultBranch, catalogue, confirmedAt: new Date(ctx.now()), days });
  writeRecord(dir, rec, ctx.now());
  ctx.out(`confirmed ${rec.id}: ${repo} ${c.id} until ${rec.expiresAt.slice(0, 10)}. studio repo check now shows it as confirmed by you.\n`);
  tell(ctx, `${repo}: ${entry.title} confirmed by the Director until ${rec.expiresAt.slice(0, 10)}`);
  return "confirmed";
}

async function confirmRepo(args, ctx) {
  const pos = [];
  let daysArg;
  let all = false;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--days") {
      if (daysArg !== undefined || i + 1 >= args.length) throw new ConfirmError(USAGE);
      daysArg = args[++i];
    } else if (args[i] === "--all") {
      if (all) throw new ConfirmError(USAGE);
      all = true;
    } else if (args[i].startsWith("-")) throw new ConfirmError(`unknown option ${clean(args[i], 40)}\n${USAGE}`);
    else pos.push(args[i]);
  }
  if (all && pos.length === 2) throw new ConfirmError(`--all goes through every check of the repository; it cannot be combined with a check id\n${USAGE}`);
  if (pos.length !== (all ? 1 : 2)) throw new ConfirmError(USAGE);
  const [repo, checkId] = pos;
  if (!isValidRepo(repo)) throw new ConfirmError("not a valid repository name; use owner/name");
  if (!all && !CHECK_IDS.includes(checkId)) throw new ConfirmError(`unknown check ${clean(checkId, 60)}; the ids are listed by studio repo check --json`);
  const days = parseDays(daysArg);
  refuseAgents(ctx.env, "Confirming");
  const dir = stateDir(ctx.env);
  const { r, catalogue } = await liveRepo(repo, ctx, dir);
  if (all) return walk({ ctx, dir, repo, r, catalogue, days });
  const c = r.checks.find((x) => x.id === checkId);
  if (!c) throw new ConfirmError(`the live check of ${repo} did not produce ${checkId}; see studio repo check ${repo}`, 3);
  const why = whyNot(repo, c, catalogue);
  if (why) throw new ConfirmError(why, 3);
  confirmOne({ ctx, dir, repo, r, c, catalogue, days, choices: false });
  return 0;
}

// walk: every check of the repository that can be confirmed now, in catalogue order, each with its own code.
function walk({ ctx, dir, repo, r, catalogue, days }) {
  const n = { confirmed: 0, skipped: 0, notConfirmable: 0, already: 0 };
  const todo = [];
  // Catalogue order (the keys of config/repo-checks.json), looking up the matching live check.
  for (const id of Object.keys(catalogue)) {
    const c = r.checks.find((x) => x.id === id);
    if (!c || c.status !== "manual") continue;
    const why = whyNot(repo, c, catalogue);
    if (why) {
      n.notConfirmable++;
      ctx.out(`cannot be confirmed: ${c.id} needs you because ${REASONS[c.reason] ?? "it could not be read"} (${c.reason}), fix the cause\n`);
    } else if (c.confirmation && Date.parse(c.confirmation.expiresAt) - ctx.now() > SOON_MS) {
      n.already++;
      ctx.out(`already confirmed: ${c.id} until ${c.confirmation.expiresAt.slice(0, 10)}\n`);
    } else todo.push(c);
  }
  let stopped = false;
  for (const c of todo) {
    if (stopped) {
      n.skipped++;
      continue;
    }
    const res = confirmOne({ ctx, dir, repo, r, c, catalogue, days, choices: true });
    if (res === "confirmed") n.confirmed++;
    else {
      n.skipped++;
      if (res === "quit") stopped = true;
    }
  }
  ctx.out(`${repo}: confirmed ${n.confirmed}, skipped ${n.skipped}${stopped ? " (stopped early)" : ""}, not confirmable ${n.notConfirmable}, already confirmed ${n.already}\n`);
  return 0;
}

// forgetCached ENV GONE: the cached summary (STUDIO_REPO_CACHE) stops counting removed confirmations at once.
// GONE: [{id, repo?}]; the repository name, when known, also matches summaries written without a repoId.
function forgetCached(env, gone) {
  const removed = gone
    .map((g) => ({ m: /^r([0-9]+)-(.+)$/.exec((g && g.id) || ""), repo: g && g.repo }))
    .filter((x) => x.m)
    .map(({ m, repo }) => ({ repoId: Number(m[1]), checkId: m[2], ...(typeof repo === "string" ? { repo } : {}) }));
  try {
    if (env.STUDIO_REPO_CACHE) dropCachedConfirmations(env.STUDIO_REPO_CACHE, removed);
  } catch {
    // best effort: the next studio repo check rewrites the summary
  }
}

function list(args, ctx) {
  if (args.length > 1 || (args.length === 1 && args[0] !== "--json")) throw new ConfirmError(USAGE);
  const { entries, problem } = readRecords(stateDir(ctx.env), ctx.now());
  const rows = entries.map((e) => {
    const r = e.record;
    return r
      ? { id: e.id, state: e.state, repo: r.repo, repoId: r.repoId, checkId: r.checkId, reason: r.reason, defaultBranch: r.defaultBranch, confirmedAt: r.confirmedAt, expiresAt: r.expiresAt }
      : { id: e.id || null, file: clean(e.name, 120), state: "invalid", why: e.why };
  });
  if (args[0] === "--json") {
    ctx.out(`${JSON.stringify({ problem: problem || null, confirmations: rows }, null, 2)}\n`);
    return 0;
  }
  if (problem) ctx.out(`invalid\t${clean(problem, 300)}: no confirmation counts until this is fixed\n`);
  if (!rows.length && !problem) ctx.out("no Director confirmations\n");
  for (const x of rows) {
    if (x.state === "invalid") ctx.out(`${x.id || x.file}\tinvalid\t${x.why}\n`);
    else ctx.out(`${x.id}\t${x.state}\t${x.repo}\t${x.checkId}\t${x.state === "expired" ? "expired" : "until"} ${x.expiresAt.slice(0, 10)}\n`);
  }
  return 0;
}

function clear(args, ctx) {
  if (args.length !== 1 || !ID_RE.test(args[0])) throw new ConfirmError(`usage: studio confirm --clear <id> (ids look like r123456-ruleset-bypass; see studio confirm --list)`);
  const id = args[0];
  refuseAgents(ctx.env, "Clearing");
  const dir = stateDir(ctx.env);
  const found = readRecords(dir, ctx.now()).entries.find((e) => e.id === id || e.name === `${id}.json`);
  if (!found) throw new ConfirmError(`no confirmation ${id} (studio confirm --list)`, 4);
  const what = found.record ? `${found.record.repo} ${found.record.checkId}, ${found.state} ${found.record.expiresAt.slice(0, 10)}` : `invalid: ${found.why}`;
  const ok = confirmOnTty({ env: ctx.env, openTerminal: ctx.openTerminal, pick: ctx.pick, text: `Clear the Director confirmation ${id} (${what})? The check will need you again.` });
  if (!ok.ok) throw new ConfirmError(refusalText(ok, "Clearing"));
  const gone = clearRecord(dir, id, ctx.now());
  if (!gone) throw new ConfirmError(`no confirmation ${id} (studio confirm --list)`, 4);
  forgetCached(ctx.env, [{ id, repo: gone.repo }]);
  ctx.out(`cleared ${id}\n`);
  tell(ctx, `${gone.repo ?? "a repository"}: the Director confirmation of ${gone.checkId} was cleared`);
  return 0;
}

function prune(args, ctx) {
  if (args.length) throw new ConfirmError(USAGE);
  refuseAgents(ctx.env, "Pruning");
  const removed = pruneRecords(stateDir(ctx.env), ctx.now());
  forgetCached(ctx.env, removed.map((e) => ({ id: e.id, repo: e.record && e.record.repo })));
  for (const e of removed) ctx.out(`removed ${clean(e.name, 120)} (${e.state}${e.why ? `: ${e.why}` : ""})\n`);
  ctx.out(`${removed.length} expired or invalid confirmation file${removed.length === 1 ? "" : "s"} removed\n`);
  if (removed.length) tell(ctx, `${removed.length} expired or invalid Director confirmation${removed.length === 1 ? "" : "s"} removed`);
  return 0;
}

export async function main(argv, opts = {}) {
  const ctx = {
    env: opts.env ?? process.env,
    out: opts.out ?? ((s) => process.stdout.write(s)),
    err: opts.err ?? ((s) => process.stderr.write(s)),
    openTerminal: opts.openTerminal ?? (() => openTerminal()),
    pick: opts.pick,
    now: opts.now ?? Date.now,
    notify: opts.notify ?? notifyDirector,
    gh: opts.gh,
    rules: opts.rules,
    catalogue: opts.catalogue,
    harness: opts.harness,
  };
  const [first, ...rest] = argv;
  try {
    if (first === "repo") return await confirmRepo(rest, ctx);
    if (first === "machine") throw new ConfirmError("machine checks cannot be confirmed: the machine scope is reserved. Only repository checks can be (studio confirm repo <owner/name> <check-id>).");
    if (first === "--list") return list(rest, ctx);
    if (first === "--clear") return clear(rest, ctx);
    if (first === "--prune") return prune(rest, ctx);
    throw new ConfirmError(USAGE);
  } catch (e) {
    if (e instanceof ConfirmError || e instanceof DirectorError) {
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
