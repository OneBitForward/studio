// Director confirmations (lib/confirmations.js) and how the producer applies them (lib/repos.js checkRepo):
// canonical form and fingerprint, strict fail-closed reads, what keeps or breaks a confirmation, the cache
// and doctor lines. Every test uses a temporary state folder.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import * as C from "../lib/confirmations.js";
import * as R from "../lib/repos.js";
import { rules, catalogue, fakeGh, healthyRoutes, ok, err, PRODUCT, HARNESS, CLEAN_PINS } from "./repo-fixtures.js";

const T0 = Date.parse("2026-12-01T12:00:00.000Z");
const DAY = 86_400_000;
const REPO_ID = 4242;
const OWNER_ID = 77;
const mode = (p) => statSync(p).mode & 0o777;
const state = () => {
  const d = mkdtempSync(join(tmpdir(), "studio-confirm-"));
  chmodSync(d, 0o700);
  return d;
};
const info = (repo, over = {}) => ok({ id: REPO_ID, owner: { id: OWNER_ID }, default_branch: "main", visibility: "public", private: false, security_and_analysis: null, delete_branch_on_merge: true, ...over });
const routes = (repo = PRODUCT, over = {}, kind = "product") => healthyRoutes(repo, kind, { [`repos/${repo}`]: info(repo), ...over });
const rec = (over = {}) => C.buildRecord({ repo: PRODUCT, ownerId: OWNER_ID, repoId: REPO_ID, checkId: "secret-scanning", reason: "admin-only", defaultBranch: "main", catalogue, confirmedAt: new Date(T0), days: 90, ...over });
const run = (repo, r, confirmations, now = T0, cat = catalogue) => R.checkRepo(repo, { gh: fakeGh(r), rules, catalogue: cat, harness: HARNESS, loadPins: CLEAN_PINS, confirmations, now: () => now });
const byId = (res, id) => res.checks.find((c) => c.id === id);

test("canonicalJson: sorted keys at every depth, no spaces, JSON values only", () => {
  assert.equal(C.canonicalJson({ b: [1, { d: null, c: "x" }], a: true }), '{"a":true,"b":[1,{"c":"x","d":null}]}');
  assert.equal(C.canonicalJson("é\n"), JSON.stringify("é\n"));
  for (const bad of [undefined, Number.NaN, Infinity, () => 1, new Date(0), { a: undefined }, [1n]]) assert.throws(() => C.canonicalJson(bad), TypeError, String(bad));
  assert.equal(C.catalogueHash({ b: 1, a: 2 }), C.sha256('{"a":2,"b":1}'));
});

test("isConfirmable: the code allowlist AND the catalogue; read failures never, whatever the catalogue says", () => {
  assert.ok(C.isConfirmable(catalogue, "secret-scanning", "admin-only"));
  assert.ok(C.isConfirmable(catalogue, "dependabot-alerts", "admin-only-404"));
  assert.ok(!C.isConfirmable(catalogue, "dependabot-alerts", "admin-only"), "only the reason the entry lists");
  const widened = structuredClone(catalogue);
  widened["ruleset-bypass"].reasons["read-failed"] = { confirmable: true };
  widened["auto-delete-branches"].reasons = { "not-reported": { confirmable: true } };
  widened["auto-delete-branches"].attest = "x";
  assert.ok(!C.isConfirmable(widened, "ruleset-bypass", "read-failed"), "a catalogue edit cannot make a read failure confirmable");
  assert.ok(!C.isConfirmable(widened, "auto-delete-branches", "not-reported"));
  for (const r of ["read-failed", "read-forbidden", "enforcement-unverified", "not-reported", "", undefined, "__proto__"]) {
    for (const id of R.CHECK_IDS) assert.ok(!C.isConfirmable(catalogue, id, r), `${id} ${r}`);
  }
  const noAttest = structuredClone(catalogue);
  delete noAttest["secret-scanning"].attest;
  assert.ok(!C.isConfirmable(noAttest, "secret-scanning", "admin-only"));
  const notTrue = structuredClone(catalogue);
  notTrue["secret-scanning"].reasons["admin-only"].confirmable = "yes";
  assert.ok(!C.isConfirmable(notTrue, "secret-scanning", "admin-only"));
  assert.ok(!C.isConfirmable(catalogue, "constructor", "admin-only"));
  assert.ok(!C.isConfirmable(null, "secret-scanning", "admin-only"));
});

test("catalogue: every confirmable reason is allowlisted and known, with an attestation; reason codes are documented", () => {
  for (const [id, e] of Object.entries(catalogue)) {
    if (!e.reasons) {
      assert.equal(e.attest, undefined, id);
      continue;
    }
    assert.ok(typeof e.attest === "string" && e.attest.length > 10, `${id}.attest`);
    for (const [r, v] of Object.entries(e.reasons)) {
      assert.ok(C.CONFIRMABLE_REASONS.includes(r), `${id}: ${r} is on the code allowlist`);
      assert.ok(Object.hasOwn(R.REASONS, r), `${id}: ${r} is a known reason`);
      assert.deepEqual(v, { confirmable: true }, `${id}.${r}`);
    }
  }
  for (const r of C.CONFIRMABLE_REASONS) assert.ok(Object.hasOwn(R.REASONS, r), r);
  const docs = readFileSync(new URL("../docs/repo-health.md", import.meta.url), "utf8");
  for (const r of Object.keys(R.REASONS)) assert.ok(docs.includes(`\`${r}\``), `docs/repo-health.md explains ${r}`);
});

test("the repository name rule here mirrors lib/repos.js", () => {
  const names = ["a/b", "Org-1/repo_name.x", "x".repeat(39) + "/" + "y".repeat(100), "a/-x", "-a/b", "a_b/c", "a/.hidden", "a/b/c", "x".repeat(40) + "/r", "a/b\n"];
  for (const n of names) {
    const r = rec();
    const v = C.validateRecord({ ...r, repo: n }, `${r.id}.json`, T0).ok;
    assert.equal(v, R.isValidRepo(n), n);
  }
});

test("buildRecord: the documented shape; payload is the canonical JSON that was fingerprinted", () => {
  const r = rec();
  assert.deepEqual(Object.keys(r), ["v", "id", "scope", "repo", "repoId", "checkId", "reason", "defaultBranch", "fingerprint", "confirmedAt", "expiresAt", "payload", "sig"]);
  assert.equal(r.id, "r4242-secret-scanning");
  assert.equal(r.expiresAt, new Date(T0 + 90 * DAY).toISOString());
  assert.equal(r.sig, null);
  assert.deepEqual(JSON.parse(r.payload), ["studio-confirm/v2", "repo", "secret-scanning", "admin-only", OWNER_ID, REPO_ID, "main", C.catalogueHash(catalogue["secret-scanning"])]);
  assert.equal(r.fingerprint, C.sha256(r.payload));
  assert.deepEqual(C.validateRecord(r, `${r.id}.json`, T0), { ok: true });
  assert.equal(rec({ days: 1 }).expiresAt, new Date(T0 + DAY).toISOString());
  assert.equal(rec({ days: 180 }).expiresAt, new Date(T0 + 180 * DAY).toISOString());
  for (const [over, why] of [
    [{ days: 0 }, /--days takes 1 to 180/], [{ days: 181 }, /--days/], [{ days: 1.5 }, /--days/], [{ reason: "read-failed" }, /cannot be confirmed/],
    [{ checkId: "auto-delete-branches", reason: "not-reported" }, /cannot be confirmed/], [{ repoId: 0 }, /numeric ids/], [{ repoId: "4242" }, /numeric ids/], [{ ownerId: undefined }, /numeric ids/], [{ ownerId: -3 }, /numeric ids/],
    [{ defaultBranch: "" }, /default branch/], [{ defaultBranch: "ma\nin" }, /default branch/], [{ repo: "bad name" }, /repository name/], [{ checkId: "Bad" }, /check id/],
    [{ confirmedAt: "2026-01-01" }, /no confirmation time/], [{ confirmedAt: new Date(Number.NaN) }, /no confirmation time/],
  ]) assert.throws(() => rec(over), why, JSON.stringify(over));
});

test("validateRecord: strict and specific; every tampering is caught", () => {
  const r = rec();
  const name = `${r.id}.json`;
  const why = (o, n = name, now = T0) => C.validateRecord(o, n, now).why;
  const reFp = (o) => ({ ...o, fingerprint: C.sha256(o.payload) });
  const { sig, ...noSig } = r;
  const cases = [
    [null, /not a JSON object/], [[], /not a JSON object/], [{ ...r, v: 2 }, /unknown version 2/], [noSig, /missing sig/], [{ ...r, extra: 1 }, /unexpected field "extra"/],
    [{ ...r, scope: "machine" }, /unknown scope/], [{ ...r, repoId: -1 }, /bad repository id/], [{ ...r, repoId: 2 ** 53 }, /bad repository id/], [{ ...r, checkId: "../x" }, /bad check id/],
    [{ ...r, reason: "read-failed" }, /reason is not confirmable/], [{ ...r, defaultBranch: "a\u0007" }, /bad default branch/], [{ ...r, defaultBranch: "x".repeat(256) }, /bad default branch/],
    [{ ...r, id: "r4242-push-protection" }, /id does not match/], [{ ...r, sig: "abc" }, /sig is set/], [{ ...r, sig: {} }, /sig is set/],
    [{ ...r, confirmedAt: "2026-12-01T12:00:00Z" }, /bad dates/], [{ ...r, expiresAt: "soon" }, /bad dates/], [{ ...r, expiresAt: r.confirmedAt }, /expiry is not 1 to 180 days/],
    [{ ...r, expiresAt: new Date(T0 + 181 * DAY).toISOString() }, /expiry is not/], [{ ...r, fingerprint: "x".repeat(64) }, /bad fingerprint/],
    [{ ...r, fingerprint: "0".repeat(64) }, /fingerprint does not match its payload/], [{ ...r, payload: 5 }, /bad payload/], [{ ...r, payload: "x".repeat(2000) }, /bad payload/],
    [reFp({ ...r, payload: "[not json" }), /payload is not JSON/], [reFp({ ...r, payload: r.payload.replace(/,/g, ", ") }), /canonical form/],
    [reFp({ ...r, payload: '{"a":1}' }), /canonical form/], [reFp({ ...r, payload: r.payload.replace('"main"', '"other"') }), /payload does not match the record/],
    [reFp({ ...r, payload: r.payload.replace("studio-confirm/v2", "studio-confirm/v1") }), /payload does not match/],
    [reFp({ ...r, payload: r.payload.replace(`,${OWNER_ID},`, ",0,") }), /payload does not match/],
    [reFp({ ...r, payload: JSON.stringify(JSON.parse(r.payload).filter((_, i) => i !== 4)) }), /canonical form/],
    [reFp({ ...r, payload: r.payload.replace(/"[0-9a-f]{64}"/, '"short"') }), /payload does not match/],
  ];
  for (const [o, re] of cases) assert.match(String(why(o)), re, JSON.stringify(o)?.slice(0, 120));
  assert.match(why(r, "other.json"), /file name does not match/);
  assert.match(why(rec({ confirmedAt: new Date(T0 + DAY) })), /confirmed in the future/);
  assert.equal(C.validateRecord(rec({ confirmedAt: new Date(T0 + 60_000) }), name, T0).ok, true, "a little clock skew is allowed");
});

test("writeRecord {via}: the audit line says where the confirmation came from; an unknown via writes nothing", () => {
  const dir = state();
  const cp = C.confirmationPaths(dir);
  const r = rec();
  for (const via of ["tty", "telegram", "", 5]) {
    assert.throws(() => C.writeRecord(dir, r, T0, { via }), /via must be one of: cli, console, console-remote/, String(via));
  }
  assert.equal(existsSync(cp.audit), false, "no audit line for a refused via");
  C.writeRecord(dir, r, T0, { via: "console" });
  C.writeRecord(dir, r, T0 + 1000, { via: "cli" });
  const audit = readFileSync(cp.audit, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.deepEqual(audit.map((a) => [a.action, a.via]), [["confirm", "console"], ["confirm", "cli"]]);
  assert.deepEqual(C.CONFIRM_VIA, ["cli", "console", "console-remote"]);
});

test("writeRecord via console-remote: names its device (a validated device name), and only it does", () => {
  const dir = state();
  const cp = C.confirmationPaths(dir);
  const r = rec();
  for (const [opts, why] of [
    [{ via: "console-remote" }, "no device"],
    [{ via: "console-remote", device: "My Phone" }, "not a device name"],
    [{ via: "console-remote", device: "<script>" }, "markup"],
    [{ via: "console-remote", device: "phone\n{\"action\":\"clear\"}" }, "a line break"],
    [{ via: "console-remote", device: 7 }, "not text"],
    [{ via: "console", device: "phone" }, "a device on a local confirmation"],
    [{ device: "phone" }, "a device without via"],
  ]) assert.throws(() => C.writeRecord(dir, r, T0, opts), /names its device, and only it does/, why);
  assert.equal(existsSync(cp.audit), false, "nothing written");
  C.writeRecord(dir, r, T0, { via: "console-remote", device: "phone" });
  const [line] = readFileSync(cp.audit, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.deepEqual([line.action, line.via, line.device], ["confirm", "console-remote", "phone"]);
});

test("writeRecord: folder 700, file 600, atomic, audited; readRecords and loadValid see it until it expires", () => {
  const dir = state();
  const cp = C.confirmationPaths(dir);
  assert.deepEqual(C.readRecords(dir, T0), { entries: [], problem: "" }, "nothing yet, no folder");
  assert.deepEqual(C.loadValid(dir, T0), []);
  const r = rec();
  assert.equal(C.writeRecord(dir, r, T0), null);
  assert.equal(mode(cp.dir), 0o700);
  assert.equal(mode(join(cp.dir, `${r.id}.json`)), 0o600);
  assert.deepEqual(readdirSync(cp.dir), [`${r.id}.json`], "no temporary file left");
  assert.deepEqual(JSON.parse(readFileSync(join(cp.dir, `${r.id}.json`), "utf8")), r);
  const audit = readFileSync(cp.audit, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.deepEqual(audit, [{ ts: new Date(T0).toISOString(), action: "confirm", id: r.id, repo: PRODUCT, checkId: "secret-scanning", expiresAt: r.expiresAt }]);
  assert.equal(mode(cp.audit), 0o600);
  assert.deepEqual(C.loadValid(dir, T0), [r]);
  assert.equal(C.readRecords(dir, T0 + 90 * DAY).entries[0].state, "expired");
  assert.deepEqual(C.loadValid(dir, T0 + 90 * DAY), []);
  // Confirming again replaces the record and returns the previous one.
  const again = rec({ confirmedAt: new Date(T0 + DAY), days: 30 });
  assert.deepEqual(C.writeRecord(dir, again, T0 + DAY), r);
  assert.deepEqual(C.loadValid(dir, T0 + DAY), [again]);
  assert.throws(() => C.writeRecord(dir, { ...r, sig: "x" }, T0), /invalid record/);
  assert.throws(() => C.writeRecord(dir, null, T0), /invalid record/);
});

test("reads fail closed: mode, symlink, size, JSON, odd names and odd folders; never a throw", () => {
  const dir = state();
  const cp = C.confirmationPaths(dir);
  const good = rec();
  C.writeRecord(dir, good, T0);
  const put = (name, text, m = 0o600) => {
    writeFileSync(join(cp.dir, name), text, { mode: m });
    chmodSync(join(cp.dir, name), m);
  };
  const other = rec({ checkId: "push-protection" });
  put(`${other.id}.json`, JSON.stringify(other), 0o644);
  const alerts = rec({ checkId: "dependabot-alerts", reason: "admin-only-404" });
  symlinkSync(join(cp.dir, `${good.id}.json`), join(cp.dir, `${alerts.id}.json`));
  put("r1-workflows-token-permissions.json", " ".repeat(C.MAX_RECORD_BYTES + 1));
  put("r2-ruleset-bypass.json", "{nope");
  put("r3-dependabot-updates.json", Buffer.from([0x7b, 0xff, 0x7d]));
  put("r4-secret-scanning.json", JSON.stringify({ ...rec({ repoId: 4 }), v: 9 }));
  put("r5-secret-scanning.json", JSON.stringify(rec()), 0o600); // a record under another record's name
  mkdirSync(join(cp.dir, "r6-secret-scanning.json"));
  put("notes.txt", "x");
  put("r7-x.json.123.abc.tmp", "x");
  execFileSync("mkfifo", [join(cp.dir, "r8-push-protection.json")]);
  const { entries, problem } = C.readRecords(dir, T0);
  assert.equal(problem, "");
  const whyOf = (name) => entries.find((e) => e.name === name)?.why;
  assert.equal(entries.find((e) => e.name === `${good.id}.json`).state, "valid");
  assert.match(whyOf(`${other.id}.json`), /mode 644, not 600/);
  assert.match(whyOf(`${alerts.id}.json`), /symbolic link/);
  assert.match(whyOf("r1-workflows-token-permissions.json"), /larger than 8192 bytes/);
  assert.match(whyOf("r2-ruleset-bypass.json"), /not valid JSON/);
  assert.match(whyOf("r3-dependabot-updates.json"), /not valid UTF-8/);
  assert.match(whyOf("r4-secret-scanning.json"), /unknown version 9/);
  assert.match(whyOf("r5-secret-scanning.json"), /file name does not match/);
  assert.match(whyOf("r6-secret-scanning.json"), /not a regular file/);
  assert.match(whyOf("notes.txt"), /unexpected file name/);
  assert.match(whyOf("r7-x.json.123.abc.tmp"), /left-over temporary file/);
  assert.match(whyOf("r8-push-protection.json"), /not a regular file/, "a FIFO never blocks the read");
  assert.deepEqual(C.loadValid(dir, T0), [good], "only the one good record counts");
  // A folder others can use, or a link in place of it, makes nothing count.
  chmodSync(cp.dir, 0o755);
  assert.match(C.readRecords(dir, T0).problem, /can be used by other users \(mode 755\)/);
  assert.deepEqual(C.loadValid(dir, T0), []);
  chmodSync(cp.dir, 0o700);
  chmodSync(cp.director.director, 0o750);
  assert.match(C.readRecords(dir, T0).problem, /director can be used by other users/);
  chmodSync(cp.director.director, 0o700);
  const linked = state();
  mkdirSync(join(linked, "director"), { mode: 0o700 });
  symlinkSync(cp.dir, join(linked, "director", "confirmations"));
  assert.match(C.readRecords(linked, T0).problem, /is a symbolic link/);
  assert.deepEqual(C.loadValid(linked, T0), []);
  const fileDir = state();
  mkdirSync(join(fileDir, "director"), { mode: 0o700 });
  writeFileSync(join(fileDir, "director", "confirmations"), "x");
  assert.match(C.readRecords(fileDir, T0).problem, /is not a directory/);
  // An unreadable folder, a relative or missing state dir: nothing, never a throw.
  chmodSync(cp.dir, 0o300);
  assert.match(C.readRecords(dir, T0).problem, /cannot be listed/);
  chmodSync(cp.dir, 0o700);
  assert.match(C.readRecords("relative/dir", T0).problem, /cannot be read/);
  for (const d of ["relative/dir", "", undefined, 5, join(dir, "missing")]) assert.deepEqual(C.loadValid(d, T0), [], String(d));
});

test("readRecords reads at most MAX_RECORDS files", () => {
  const dir = state();
  const cp = C.confirmationPaths(dir);
  C.writeRecord(dir, rec(), T0);
  for (let i = 0; i < C.MAX_RECORDS + 5; i++) writeFileSync(join(cp.dir, `a${String(i).padStart(4, "0")}.txt`), "");
  const { entries } = C.readRecords(dir, T0);
  assert.equal(entries.length, C.MAX_RECORDS + 1);
  assert.match(entries.at(-1).why, /more than 200 files/);
});

test("producer: a valid confirmation keeps status manual, adds confirmation, and the repository passes", async () => {
  const records = [rec(), rec({ checkId: "push-protection" })];
  const res = await run(PRODUCT, routes(), records);
  assert.equal(res.repoId, REPO_ID);
  assert.equal(res.defaultBranch, "main");
  for (const id of ["secret-scanning", "push-protection"]) {
    const c = byId(res, id);
    assert.equal(c.status, "manual");
    assert.equal(c.reason, "admin-only");
    assert.equal(c.confirmable, true);
    assert.deepEqual(c.confirmation, { confirmedAt: records[0].confirmedAt, expiresAt: records[0].expiresAt });
  }
  assert.equal(res.status, "pass", "computed as if the confirmed items passed");
  assert.equal(res.counts.manual, 2, "they stay in counts.manual");
  assert.equal(res.counts.confirmed, 2);
  // One of two confirmed: still needs you.
  const one = await run(PRODUCT, routes(), [records[0]]);
  assert.equal(one.status, "manual");
  assert.equal(one.counts.confirmed, 1);
  assert.equal(byId(one, "push-protection").confirmation, undefined);
  // Without records, or with a bad list, nothing changes.
  for (const r of [[], undefined, null, "x", [null, 5]]) {
    const plain = await run(PRODUCT, routes(), r);
    assert.equal(plain.status, "manual", String(r));
    assert.equal(plain.counts.confirmed, 0);
  }
});

test("producer: a rename keeps a confirmation (numeric id); a changed branch, reason, id or catalogue text, or expiry breaks it", async () => {
  const records = [rec(), rec({ checkId: "push-protection" })];
  const renamed = "example-org/renamed-repo";
  const r1 = await run(renamed, routes(renamed), records);
  assert.equal(r1.counts.confirmed, 2, "matched by the repository's numeric id, not its name");
  const otherBranch = await run(PRODUCT, routes(PRODUCT, { [`repos/${PRODUCT}`]: info(PRODUCT, { default_branch: "trunk" }), [`repos/${PRODUCT}/rules/branches/trunk`]: routes()[`repos/${PRODUCT}/rules/branches/main`] }), records);
  assert.equal(otherBranch.defaultBranch, "trunk");
  assert.equal(otherBranch.counts.confirmed, 0, "a changed default branch invalidates it");
  const transferred = await run(PRODUCT, routes(PRODUCT, { [`repos/${PRODUCT}`]: info(PRODUCT, { owner: { id: 78 } }) }), records);
  assert.equal(transferred.ownerId, 78);
  assert.equal(transferred.counts.confirmed, 0, "a transfer to another owner invalidates it");
  const noOwner = await run(PRODUCT, routes(PRODUCT, { [`repos/${PRODUCT}`]: info(PRODUCT, { owner: null }) }), records);
  assert.equal(noOwner.ownerId, undefined);
  assert.equal(noOwner.counts.confirmed, 0);
  const otherRepo = await run(PRODUCT, routes(PRODUCT, { [`repos/${PRODUCT}`]: info(PRODUCT, { id: 999 }) }), records);
  assert.equal(otherRepo.counts.confirmed, 0, "another repository (a new one under the old name) does not inherit it");
  const edited = structuredClone(catalogue);
  edited["secret-scanning"].what += " Changed.";
  const r2 = await run(PRODUCT, routes(), records, T0, edited);
  assert.equal(byId(r2, "secret-scanning").confirmation, undefined, "changed catalogue text invalidates it");
  assert.ok(byId(r2, "push-protection").confirmation, "other checks keep theirs");
  const expired = await run(PRODUCT, routes(), records, T0 + 90 * DAY);
  assert.equal(expired.counts.confirmed, 0);
  assert.ok((await run(PRODUCT, routes(), records, T0 + 90 * DAY - 1)).counts.confirmed === 2, "valid until the last millisecond");
  // Now readable (admin): passes or fails on its own; the confirmation does nothing.
  const sa = { secret_scanning: { status: "disabled" }, secret_scanning_push_protection: { status: "enabled" } };
  const admin = await run(PRODUCT, routes(PRODUCT, { [`repos/${PRODUCT}`]: info(PRODUCT, { security_and_analysis: sa }) }), records);
  assert.equal(byId(admin, "secret-scanning").status, "fail");
  assert.equal(byId(admin, "secret-scanning").confirmation, undefined);
  assert.equal(byId(admin, "push-protection").confirmation, undefined);
  assert.equal(admin.status, "fail");
  // A record object that was tampered with after it was read does not apply either.
  const tampered = [{ ...records[0], fingerprint: C.sha256("x") }, { ...records[1], sig: "forged" }];
  assert.equal((await run(PRODUCT, routes(), tampered)).counts.confirmed, 0);
  // No repository id from GitHub: no confirmation can apply.
  const noId = await run(PRODUCT, routes(PRODUCT, { [`repos/${PRODUCT}`]: info(PRODUCT, { id: "4242" }) }), records);
  assert.equal(noId.repoId, undefined);
  assert.equal(noId.counts.confirmed, 0);
});

test("producer: a changed reason breaks it, and only allowlisted reasons are ever confirmable", async () => {
  // ruleset-bypass: admin-only when the bypass list is hidden, read-failed when the ruleset cannot be read.
  const hidden = { [`repos/${PRODUCT}/rulesets/1`]: ok({ name: "main rules", enforcement: "active" }) };
  const bypass = rec({ checkId: "ruleset-bypass" });
  const h = await run(PRODUCT, routes(PRODUCT, hidden), [bypass]);
  assert.equal(byId(h, "ruleset-bypass").reason, "admin-only");
  assert.ok(byId(h, "ruleset-bypass").confirmation);
  const failed = await run(PRODUCT, routes(PRODUCT, { [`repos/${PRODUCT}/rulesets/1`]: err("timeout") }), [bypass]);
  const c = byId(failed, "ruleset-bypass");
  assert.equal(c.status, "manual");
  assert.equal(c.reason, "read-failed");
  assert.equal(c.confirmable, undefined);
  assert.equal(c.confirmation, undefined, "a read failure is never covered, even with a record for the check");
  // Every manual item carries a known reason; confirmable only on the allowlist.
  const odd = await run(PRODUCT, routes(PRODUCT, {
    [`repos/${PRODUCT}`]: info(PRODUCT, { delete_branch_on_merge: undefined }),
    [`repos/${PRODUCT}/rules/branches/main`]: ok([{ ruleset_id: 7, type: "pull_request" }]),
    [`repos/${PRODUCT}/rulesets/7`]: err("forbidden", 403),
    [`repos/${PRODUCT}/dependency-graph/sbom`]: err("forbidden", 403),
    [`repos/${PRODUCT}/actions/permissions/workflow`]: err("notfound", 404),
    [`repos/${PRODUCT}/vulnerability-alerts`]: err("notfound", 404),
    [`repos/${PRODUCT}/automated-security-fixes`]: err("notfound", 404),
  }), []);
  const reasons = Object.fromEntries(odd.checks.filter((x) => x.status === "manual").map((x) => [x.id, x.reason]));
  assert.equal(reasons["auto-delete-branches"], "not-reported");
  assert.equal(reasons["dependency-graph"], "read-forbidden");
  assert.equal(reasons["workflows-token-permissions"], "admin-only");
  assert.equal(reasons["dependabot-alerts"], "admin-only-404");
  assert.equal(reasons["dependabot-updates"], "admin-only-404");
  assert.ok(Object.values(reasons).includes("enforcement-unverified"), JSON.stringify(reasons));
  for (const x of odd.checks) {
    if (x.status !== "manual") {
      assert.equal(x.reason, undefined, x.id);
      continue;
    }
    assert.ok(Object.hasOwn(R.REASONS, x.reason), `${x.id}: ${x.reason}`);
    assert.equal(x.confirmable === true, C.CONFIRMABLE_REASONS.includes(x.reason) && C.isConfirmable(catalogue, x.id, x.reason), x.id);
  }
  for (const x of odd.checks.filter((y) => ["read-forbidden", "read-failed", "enforcement-unverified", "not-reported"].includes(y.reason))) assert.equal(x.confirmable, undefined, x.id);
});

test("security settings: security_and_analysis present without the key is not-reported, never confirmable", async () => {
  const sa = { secret_scanning: { status: "enabled" } };
  const res = await run(PRODUCT, routes(PRODUCT, { [`repos/${PRODUCT}`]: info(PRODUCT, { security_and_analysis: sa }) }), [rec({ checkId: "push-protection" })]);
  const c = byId(res, "push-protection");
  assert.equal(c.status, "manual");
  assert.equal(c.reason, "not-reported");
  assert.equal(c.confirmable, undefined);
  assert.equal(c.confirmation, undefined);
  assert.match(c.detail, /not reported by GitHub, although the other security settings were/);
  assert.equal(byId(res, "secret-scanning").status, "pass");
});

test("applyConfirmations never throws into the health check", () => {
  const checks = [{ id: "secret-scanning", status: "manual", reason: "admin-only" }];
  const evil = new Proxy({}, { getOwnPropertyDescriptor: () => { throw new Error("boom"); } });
  assert.equal(C.applyConfirmations({ checks, repoId: REPO_ID, defaultBranch: "main", catalogue: evil, records: [rec()], now: T0 }), checks);
  assert.equal(C.applyConfirmations({ checks, repoId: REPO_ID, defaultBranch: "ma\u0000in", catalogue, records: [rec()], now: T0 }), checks);
  assert.equal(C.applyConfirmations({ checks: [null, { status: "pass" }], repoId: REPO_ID, defaultBranch: "main", catalogue, records: [rec()], now: T0 }).length, 2);
});

test("summarise: a confirmed manual item ranks as pass; counts.confirmed is always there", () => {
  const s = (...list) => R.summarise(list);
  assert.deepEqual(s({ status: "info" }), { status: "info", counts: { pass: 0, warn: 0, fail: 0, manual: 0, info: 1, confirmed: 0 } });
  assert.equal(s({ status: "info" }, { status: "manual", confirmation: {} }).status, "pass");
  assert.equal(s({ status: "manual", confirmation: {} }, { status: "manual" }).status, "manual");
  assert.equal(s({ status: "manual", confirmation: {} }, { status: "warn" }).status, "warn");
  assert.equal(s({ status: "pass", confirmation: {} }).counts.confirmed, 0, "only manual items count as confirmed");
});

test("text output: confirmed items are shown apart, with the expiry; unconfirmed ones say how the Director can confirm", async () => {
  const records = [rec({ days: 20 }), rec({ checkId: "push-protection", days: 100 })];
  const res = await run(PRODUCT, routes(), records, T0 + 10 * DAY);
  const text = R.renderText({ at: new Date(T0 + 10 * DAY).toISOString(), repos: [res] });
  assert.match(text, /\(product\): PASS {2}19 pass, 0 warn, 0 fail, 0 need you, 2 confirmed by you, 1 info/);
  assert.match(text, /CONFIRMED Secret scanning: .*\n {12}confirmed by you until 2026-12-21; confirmation expires in 10 days\n {12}settings: /);
  assert.match(text, /CONFIRMED Push protection: .*\n {12}confirmed by you until 2027-03-11\n/, "no expiry note more than 14 days out");
  assert.doesNotMatch(text, /studio confirm repo/, "nothing left to confirm");
  const one = R.renderText({ at: new Date(T0 + 89 * DAY).toISOString(), repos: [await run(PRODUCT, routes(), [rec()], T0 + 89 * DAY)] });
  assert.match(one, /1 need you, 1 confirmed by you/);
  assert.match(one, /confirmation expires in 1 day\n/);
  assert.match(one, /NEEDS YOU Push protection: .*\n {12}settings: .*\n {12}the Director can record a check by hand: studio confirm repo example-org\/example-repo push-protection/);
});

test("cache and doctor: each confirmation counts until its own expiry", async () => {
  const dir = state();
  const file = join(dir, "c.json");
  const records = [rec({ days: 20 }), rec({ checkId: "push-protection", days: 100 })];
  const res = await run(PRODUCT, routes(), records, T0);
  R.writeCache(file, { at: new Date(T0).toISOString(), repos: [res] });
  const cache = R.readCache(file);
  assert.deepEqual(Object.keys(cache.repos[0].carry.verdicts).sort(), [...R.CARRY_IDS].sort(), "the verdicts for in-progress runs are kept");
  assert.deepEqual({ ...cache.repos[0], carry: undefined }, {
    repo: PRODUCT, kind: "product", status: "pass", counts: { pass: 19, warn: 0, fail: 0, manual: 2, info: 1, confirmed: 2 }, repoId: REPO_ID,
    confirmations: [{ checkId: "secret-scanning", expiresAt: records[0].expiresAt }, { checkId: "push-protection", expiresAt: records[1].expiresAt }],
    carry: undefined,
  });
  const line = (now) => R.doctorLines([PRODUCT], cache, now)[0];
  assert.equal(line(T0), `pass\texample-org/example-repo\tall 19 pass, 2 confirmed by you\t0h ago\t${new Date(T0).toISOString()}`);
  assert.match(line(T0 + 10 * DAY), /2 confirmed by you \(confirmation expires in 10 days\)/);
  assert.match(line(T0 + 20 * DAY), /^manual\texample-org\/example-repo\t1 needs you, 1 confirmed by you\t/, "only the expired one needs you again");
  assert.match(line(T0 + 95 * DAY), /confirmation expires in 5 days/);
  assert.match(line(T0 + 100 * DAY), /^manual\texample-org\/example-repo\t2 need you\t/);
  // A plain repository keeps the old slim shape (plus its id).
  const plain = await run(PRODUCT, routes(), [], T0);
  R.writeCache(file, { at: new Date(T0).toISOString(), repos: [plain] });
  assert.deepEqual(Object.keys(R.readCache(file).repos[0]), ["repo", "kind", "status", "counts", "repoId", "carry"]);
  // A cache that claims confirmations without their check ids and expiries counts only those it can expire.
  const until = records[0].expiresAt;
  for (const [bad, left] of [[{}, 0], [{ confirmations: "x" }, 0], [{ confirmations: [{ checkId: "BAD", expiresAt: until }, { checkId: "x", expiresAt: "never" }, null] }, 0], [{ confirmations: [{ checkId: "secret-scanning", expiresAt: until }] }, 1]]) {
    writeFileSync(file, JSON.stringify({ at: new Date(T0).toISOString(), repos: [{ repo: PRODUCT, status: "pass", counts: { pass: 1, manual: 2, confirmed: 2 }, ...bad }] }));
    const c = R.readCache(file).repos[0];
    assert.equal(c.counts.confirmed, left, JSON.stringify(bad));
    assert.equal(c.status, "manual");
  }
  // confirmed is never more than manual, nor than the listed confirmations; a fail stays a fail
  writeFileSync(file, JSON.stringify({ at: new Date(T0).toISOString(), repos: [{ repo: PRODUCT, status: "fail", counts: { manual: 1, confirmed: 5 }, repoId: "x", confirmations: [{ checkId: "a", expiresAt: until }, { checkId: "b", expiresAt: until }] }] }));
  const f = R.readCache(file).repos[0];
  assert.equal(f.counts.confirmed, 1);
  assert.equal(f.repoId, undefined);
  assert.match(R.doctorLines([PRODUCT], R.readCache(file), T0)[0], /^warn\texample-org\/example-repo\tall 0 pass, 1 confirmed by you\t/);
});

test("dropCachedConfirmations: only the removed checks of that repository id; best effort", () => {
  const dir = state();
  const file = join(dir, "c.json");
  const until = new Date(T0 + DAY).toISOString();
  const entry = (repo, repoId, ids, status = "pass") => ({ repo, kind: "product", status, counts: { pass: 1, manual: ids.length, confirmed: ids.length }, repoId, confirmations: ids.map((checkId) => ({ checkId, expiresAt: until })) });
  writeFileSync(file, JSON.stringify({ at: new Date(T0).toISOString(), repos: [entry(PRODUCT, REPO_ID, ["secret-scanning", "push-protection"]), entry("example-org/other", 5, ["secret-scanning"], "warn"), { repo: "example-org/plain", status: "pass", counts: {} }] }));
  assert.equal(R.dropCachedConfirmations(file, [{ repoId: REPO_ID, checkId: "secret-scanning" }, { repoId: 5, checkId: "push-protection" }]), 1);
  const c = R.readCache(file);
  assert.equal(c.repos[0].status, "manual");
  assert.equal(c.repos[0].counts.confirmed, 1);
  assert.equal(c.repos[1].status, "warn");
  assert.equal(c.repos[1].counts.confirmed, 1);
  assert.equal(R.dropCachedConfirmations(file, [{ repoId: 5, checkId: "secret-scanning" }]), 1);
  assert.equal(R.readCache(file).repos[1].status, "warn", "warn stays warn");
  assert.equal(R.readCache(file).repos[1].confirmations, undefined);
  assert.equal(R.dropCachedConfirmations(file, []), 0);
  // An entry from an older version (no repoId) matched by name: nothing counts as confirmed, it needs you.
  const legacy = { repo: "example-org/legacy", kind: "product", status: "pass", counts: { pass: 3, manual: 2, confirmed: 2 }, confirmations: [{ checkId: "secret-scanning", expiresAt: until }, { checkId: "push-protection", expiresAt: until }] };
  writeFileSync(file, JSON.stringify({ at: new Date(T0).toISOString(), repos: [legacy, { ...legacy, repo: "example-org/untouched" }, { repo: "example-org/none", status: "pass", counts: { pass: 1 } }] }));
  assert.equal(R.dropCachedConfirmations(file, [{ repoId: 9, checkId: "secret-scanning" }]), 0, "no name, no match");
  assert.equal(R.dropCachedConfirmations(file, [{ repoId: 9, checkId: "secret-scanning", repo: "example-org/legacy" }, { repoId: 9, checkId: "x", repo: "example-org/none" }]), 1);
  const after = R.readCache(file).repos;
  assert.equal(after[0].status, "manual");
  assert.equal(after[0].counts.confirmed, 0);
  assert.equal(after[0].confirmations, undefined);
  assert.equal(after[1].counts.confirmed, 2, "another repository is untouched");
  assert.equal(after[2].status, "pass");
  assert.equal(R.dropCachedConfirmations(join(dir, "none.json"), [{ repoId: 1, checkId: "x" }]), 0);
  assert.equal(statSync(file).mode & 0o777, 0o600);
});

test("main: repo check applies the records in STUDIO_STATE_DIR; exit codes unchanged", async () => {
  const dir = state();
  // The fixture clock, never the real one: records, the check and the doctor lines all run at T0.
  C.writeRecord(dir, rec({ days: 30 }), T0);
  C.writeRecord(dir, rec({ checkId: "push-protection", days: 30 }), T0);
  const cap = () => { const o = { out: "", err: "" }; return [o, { out: (s) => (o.out += s), err: (s) => (o.err += s), now: () => T0 }]; };
  const env = { STUDIO_HARNESS_REPO: HARNESS, STUDIO_REPOS: PRODUCT, STUDIO_REPO_CACHE: join(dir, "cache.json"), STUDIO_STATE_DIR: dir };
  let [o, io] = cap();
  assert.equal(await R.main(["check", "--json"], env, { ...io, gh: fakeGh(routes()), loadPins: CLEAN_PINS }), 0);
  const report = JSON.parse(o.out);
  assert.equal(report.repos[0].status, "pass");
  assert.equal(report.repos[0].counts.confirmed, 2);
  assert.ok(report.repos[0].checks.find((c) => c.id === "secret-scanning").confirmation.expiresAt);
  [o, io] = cap();
  assert.equal(await R.main(["doctor-lines"], env, io), 0);
  assert.match(o.out, /^pass\t.*2 confirmed by you/);
  // Without the state dir nothing is applied.
  [o, io] = cap();
  assert.equal(await R.main(["check", "--json", PRODUCT], { ...env, STUDIO_STATE_DIR: "" }, { ...io, gh: fakeGh(routes()), loadPins: CLEAN_PINS }), 0);
  assert.equal(JSON.parse(o.out).repos[0].counts.confirmed, 0);
  assert.ok(existsSync(join(dir, "cache.json")));
});

test("audit before effect: no audit line, no change; a failed change is audited as failed", () => {
  const dir = state();
  const cp = C.confirmationPaths(dir);
  const r = rec();
  C.writeRecord(dir, r, T0);
  // The audit log cannot be appended to (a folder in its place): confirm, clear and prune change nothing.
  const auditText = readFileSync(cp.audit, "utf8");
  execFileSync("mv", [cp.audit, `${cp.audit}.keep`]);
  mkdirSync(cp.audit);
  const b = rec({ checkId: "push-protection" });
  assert.throws(() => C.writeRecord(dir, b, T0));
  assert.equal(existsSync(join(cp.dir, `${b.id}.json`)), false, "no record without its audit line");
  assert.throws(() => C.clearRecord(dir, r.id, T0));
  assert.ok(existsSync(join(cp.dir, `${r.id}.json`)), "not cleared without its audit line");
  writeFileSync(join(cp.dir, "junk"), "x", { mode: 0o600 });
  assert.throws(() => C.pruneRecords(dir, T0));
  assert.ok(existsSync(join(cp.dir, "junk")), "not pruned without its audit line");
  execFileSync("rmdir", [cp.audit]);
  execFileSync("mv", [`${cp.audit}.keep`, cp.audit]);
  assert.equal(readFileSync(cp.audit, "utf8"), auditText);
  // The record cannot be put in place (a folder where it goes; then a read-only folder): the intent and the
  // failure are both audited.
  mkdirSync(join(cp.dir, `${b.id}.json`));
  assert.throws(() => C.writeRecord(dir, b, T0), (e) => e.effectFailed === true);
  execFileSync("rmdir", [join(cp.dir, `${b.id}.json`)]);
  for (const f of readdirSync(cp.dir).filter((n) => n.endsWith(".tmp"))) execFileSync("rm", [join(cp.dir, f)]);
  chmodSync(cp.dir, 0o500);
  assert.throws(() => C.clearRecord(dir, r.id, T0), /EACCES/);
  assert.deepEqual(C.pruneRecords(dir, T0), [], "a file that cannot be removed stays and is not reported as removed");
  chmodSync(cp.dir, 0o700);
  const lines = readFileSync(cp.audit, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.deepEqual(lines.map((x) => x.action), ["confirm", "confirm", "confirm-failed", "clear", "clear-failed", "prune", "prune-failed"]);
  assert.match(lines[2].error, /^E[A-Z]+$/);
  assert.equal(lines[4].error, "EACCES");
  assert.deepEqual(C.loadValid(dir, T0), [r], "nothing changed");
});

test("clearRecord and pruneRecords: under the lock, audited, files only", () => {
  const dir = state();
  const cp = C.confirmationPaths(dir);
  const a = rec();
  const b = rec({ checkId: "push-protection", days: 10 });
  C.writeRecord(dir, a, T0);
  C.writeRecord(dir, b, T0);
  writeFileSync(join(cp.dir, "r9-secret-scanning.json"), "{bad", { mode: 0o600 });
  writeFileSync(join(cp.dir, "stray.txt"), "x", { mode: 0o600 });
  mkdirSync(join(cp.dir, "r8-secret-scanning.json"));
  assert.throws(() => C.clearRecord(dir, "../x", T0), /not a confirmation id/);
  assert.equal(C.clearRecord(dir, "r1-secret-scanning", T0), null);
  assert.deepEqual(C.clearRecord(dir, "r9-secret-scanning", T0), { id: "r9-secret-scanning", checkId: "secret-scanning" }, "an invalid record can be cleared too");
  const removed = C.pruneRecords(dir, T0 + 11 * DAY);
  assert.deepEqual(removed.map((e) => e.name).sort(), ["r4242-push-protection.json", "stray.txt"]);
  assert.ok(existsSync(join(cp.dir, "r8-secret-scanning.json")), "a folder is never removed");
  assert.deepEqual(C.loadValid(dir, T0 + 11 * DAY), [a]);
  assert.deepEqual(C.clearRecord(dir, a.id, T0), a);
  const audit = readFileSync(cp.audit, "utf8").trim().split("\n").map((l) => JSON.parse(l));
  assert.deepEqual(audit.map((x) => x.action), ["confirm", "confirm", "clear", "prune", "prune", "clear"]);
  assert.equal(audit[2].invalid, "not valid JSON");
  assert.equal(audit[3].state, "expired");
  assert.equal(audit.at(-1).expiresAt, a.expiresAt);
  for (const x of audit) assert.deepEqual(Object.keys(x).slice(0, 6), ["ts", "action", "id", "repo", "checkId", "expiresAt"]);
  chmodSync(cp.dir, 0o755);
  assert.throws(() => C.pruneRecords(dir, T0), /can be used by other users/);
  chmodSync(cp.dir, 0o700);
  assert.deepEqual(C.pruneRecords(dir, T0), []);
});
