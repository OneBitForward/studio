// studio confirm: the Director records that a repository setting GitHub shows to admins only was checked by
// hand, so the check stops counting as "needs you" until the confirmation expires (lib/confirmations.js).
//
//   studio confirm repo <owner/name> <check-id> [--days N]   live re-check, shows the attestation, records it
//   studio confirm --list [--json]                            every record: valid, expired or invalid (and why)
//   studio confirm --clear <id>                               remove one
//   studio confirm --prune                                    remove expired and invalid records
//
// The Director only. Agents never run it (claude/STUDIO.md; the studio-confirm deny rules in
// config/claude-permissions.json); writes refuse when an agent or CI marker is set (lib/agent-markers.js,
// accident protection; docs/threat-model.md). There is no confirmation code. The Console's POST
// /repos/confirm records the same confirmation through confirmRepoCheck. bin/studio passes
// STUDIO_STATE_DIR and STUDIO_REPOS.
//
// Exit codes: 0 done, 1 error, 2 invalid input or refused, 3 nothing to confirm (the live check does not
// allow it), 4 no such confirmation.
import { spawnSync } from "node:child_process";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  CONFIRM_VIA, ConfirmError, DEFAULT_DAYS, ID_RE, MAX_DAYS, MIN_DAYS, buildRecord, clearRecord, isConfirmable, loadValid, pruneRecords, readRecords, writeRecord, writeRecords,
} from "./confirmations.js";
import { CHECK_IDS, REASONS, checkAll, detectHarness, dropCachedConfirmations, isValidRepo, loadJson, makeGh, parseRepoList } from "./repos.js";
import { agentMarkers, agentRefusal } from "./agent-markers.js";
import { clean } from "./text.js";
import { DirectorError } from "./director.js";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const DAY_MS = 86_400_000;
export const USAGE = "usage: studio confirm repo <owner/name> <check-id> [--days N] | studio confirm --list [--json] | studio confirm --clear <id> | studio confirm --prune";
const day = (ms) => new Date(ms).toISOString().slice(0, 10);

function stateDir(env) {
  const d = env.STUDIO_STATE_DIR;
  if (typeof d !== "string" || !d.startsWith("/")) throw new ConfirmError("STUDIO_STATE_DIR must be an absolute path (run this through bin/studio)", 1);
  return d;
}

function refuseAgents(env, what) {
  const markers = agentMarkers(env);
  if (markers.length) throw new ConfirmError(agentRefusal(what, markers));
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

export function parseDays(v) {
  if (v === undefined) return DEFAULT_DAYS;
  if (!/^[0-9]{1,3}$/.test(v) || Number(v) < MIN_DAYS || Number(v) > MAX_DAYS) throw new ConfirmError(`--days takes a whole number of days, ${MIN_DAYS} to ${MAX_DAYS}`);
  return Number(v);
}

async function confirmRepo(args, ctx) {
  const pos = [];
  let daysArg;
  for (let i = 0; i < args.length; i++) {
    if (args[i] === "--days") {
      if (daysArg !== undefined || i + 1 >= args.length) throw new ConfirmError(USAGE);
      daysArg = args[++i];
    } else if (args[i].startsWith("-")) throw new ConfirmError(`unknown option ${clean(args[i], 40)}\n${USAGE}`);
    else pos.push(args[i]);
  }
  if (pos.length !== 2) throw new ConfirmError(USAGE);
  const [repo, checkId] = pos;
  const days = parseDays(daysArg);
  checkArgs(repo, checkId);
  refuseAgents(ctx.env, "Confirming");
  const { rec, entry, text } = await confirmRepoCheck({
    repo, checkId, days, stateDir: stateDir(ctx.env), managed: parseRepoList(ctx.env.STUDIO_REPOS).repos, via: "cli", env: ctx.env,
    gh: ctx.gh, rules: ctx.rules, catalogue: ctx.catalogue, harness: ctx.harness, now: ctx.now,
  });
  ctx.out(`${text}\n\n`);
  ctx.out(`confirmed ${rec.id}: ${repo} ${checkId} until ${rec.expiresAt.slice(0, 10)}. studio repo check now shows it as confirmed by you.\n`);
  tell(ctx, `${repo}: ${entry.title} confirmed by the Director until ${rec.expiresAt.slice(0, 10)}`);
  return 0;
}

function checkArgs(repo, checkId) {
  if (!isValidRepo(repo)) throw new ConfirmError("not a valid repository name; use owner/name");
  if (!CHECK_IDS.includes(checkId)) throw new ConfirmError(`unknown check ${clean(checkId, 60)}; the ids are listed by studio repo check --json`);
}

// confirmRepoCheck {repo, checkId, days, stateDir, managed, via, device?, env, gh?, rules?, catalogue?, harness?, now?}:
// the one way a Director confirmation is recorded, from `studio confirm repo` and from the Console. A live
// re-check of this one repository (never the cache) binds the record to what GitHub says now; it is written
// only when the check is "needs you" for an allowlisted reason (isConfirmable). Returns {rec, entry, text}:
// TEXT is what is attested (what, why, the settings link and the attestation sentence). Throws ConfirmError
// (code 2 invalid input, 3 nothing to confirm). Callers decide who may call it: the CLI refuses agent
// sessions first; the Console needs its session, CSRF token and same-origin request. VIA ("cli", "console" or
// "console-remote", CONFIRM_VIA) is required and goes into the audit line, with DEVICE (the allowlisted
// device's name) for "console-remote".
export async function confirmRepoCheck({ checkId, ...rest }) {
  const [one] = await confirmRepoChecks({ ...rest, checkIds: [checkId] });
  return one;
}

// confirmRepoChecks {repo, checkIds, ...same as above, only}: one live re-check, then every id is validated
// BEFORE anything is written (all or nothing: one id that cannot be confirmed refuses the lot). Each check is
// then recorded and audited individually, with the same via/device. WRITE (tests only) replaces the file writer. ONLY (optional) is called with each live
// check and may throw a ConfirmError to refuse it (the Console uses it for "currently unconfirmed or expiring").
// Returns [{rec, entry, text}] in the order of CHECKIDS.
export async function confirmRepoChecks({ repo, checkIds, days = DEFAULT_DAYS, stateDir: dir, managed, via, device, env = {}, gh, rules, catalogue, harness, now = Date.now, only, write }) {
  if (!CONFIRM_VIA.includes(via)) throw new ConfirmError(`via must be one of: ${CONFIRM_VIA.join(", ")}`, 1);
  if (!Array.isArray(checkIds) || !checkIds.length || new Set(checkIds).size !== checkIds.length) throw new ConfirmError("name each check once");
  for (const checkId of checkIds) checkArgs(repo, checkId);
  if (!Number.isInteger(days) || days < MIN_DAYS || days > MAX_DAYS) throw new ConfirmError(`--days takes a whole number of days, ${MIN_DAYS} to ${MAX_DAYS}`);
  if (typeof dir !== "string" || !dir.startsWith("/")) throw new ConfirmError("STUDIO_STATE_DIR must be an absolute path (run this through bin/studio)", 1);
  if (!Array.isArray(managed) || !managed.includes(repo)) throw new ConfirmError(`${repo} is not a managed repository (studio repo list)`);
  const cat = catalogue ?? loadJson("repo-checks.json");
  const report = await checkAll([repo], {
    gh: gh ?? makeGh({ timeoutMs: Number(env.STUDIO_REPO_TIMEOUT_MS) || 20_000 }),
    rules: rules ?? loadJson("repo-rules.json"),
    catalogue: cat,
    harness: harness ?? (await detectHarness(env)),
    confirmations: loadValid(dir, now()),
    now: () => new Date(now()),
  });
  const r = report.repos[0];
  if (!r.repoId || !r.ownerId || !r.defaultBranch) throw new ConfirmError(`GitHub did not report the id, owner id and default branch of ${repo}, so nothing can be confirmed: ${clean(r.checks[0] && r.checks[0].detail, 200)}`, 3);
  const at = now();
  const until = at + days * DAY_MS;
  const planned = checkIds.map((checkId) => {
    const entry = cat[checkId];
    const c = r.checks.find((x) => x.id === checkId);
    if (!c) throw new ConfirmError(`the live check of ${repo} did not produce ${checkId}; see studio repo check ${repo}`, 3);
    if (c.status !== "manual") throw new ConfirmError(`${checkId} is ${c.status} for ${repo} now, not "needs you"; there is nothing to confirm.`, 3);
    if (!isConfirmable(cat, checkId, c.reason)) {
      throw new ConfirmError(`${checkId} needs you because ${REASONS[c.reason] ?? "it could not be read"} (${c.reason}). Only settings GitHub shows to admins only can be confirmed; this one the harness should be able to read, so fix the cause and run studio repo check ${repo} again.`, 3);
    }
    if (only) only(c, entry);
    const text = [
      `Confirm for ${repo}: ${entry.title} (${checkId})`,
      `What: ${entry.what}`,
      `Why: ${entry.why}`,
      `Now: ${clean(c.detail, 400)}`,
      `Check it here: ${c.fix.url}`,
      ...(c.confirmation ? [`This replaces the confirmation that runs until ${c.confirmation.expiresAt.slice(0, 10)}.`] : []),
      "",
      attestation(entry, repo, at, until),
    ].join("\n");
    const rec = buildRecord({ repo, ownerId: r.ownerId, repoId: r.repoId, checkId, reason: c.reason, defaultBranch: r.defaultBranch, catalogue: cat, confirmedAt: new Date(at), days });
    return { rec, entry, text };
  });
  if (planned.length === 1) writeRecord(dir, planned[0].rec, at, { via, ...(device !== undefined ? { device } : {}) });
  else writeRecords(dir, planned.map((x) => x.rec), at, { via, ...(device !== undefined ? { device } : {}) }, write);
  return planned;
}

// attestation ENTRY REPO AT UNTIL: the sentence the Director attests to (shown by the CLI, and next to the
// Console's Confirm button).
export const attestation = (entry, repo, at, until) => `I checked on GitHub on ${day(at)} that ${entry.attest} holds for ${repo}, and I will re-check by ${day(until)}.`;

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
  const gone = clearRecord(dir, id, ctx.now());
  if (!gone) throw new ConfirmError(`no confirmation ${id} (studio confirm --list)`, 4);
  forgetCached(ctx.env, [{ id, repo: gone.repo }]);
  const what = gone.repo ? `${gone.repo} ${gone.checkId}` : "an invalid record";
  ctx.out(`cleared ${id} (${what}); the check needs you again\n`);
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
