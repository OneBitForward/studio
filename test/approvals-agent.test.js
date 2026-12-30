// studio product approval in an agent (Product Lead) session: the working copy comes from the Product Lead's session record
// and the checked kickoff worktree, never from the current folder or a path the session gives; a nested repository
// (".git" in any spelling) on the covered paths is refused. Real git in temporary folders; never the real state.
import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, realpathSync, renameSync, rmSync } from "node:fs";
import { join } from "node:path";
import { homeAsTilde, main } from "../lib/product.js";
import { findQuestion, record } from "../lib/director.js";
import { coverage, nestedGit } from "../lib/approvals.js";
import * as P from "../lib/product-lead.js";
import { STATUS, approveValidation, g, monorepo, productFiles, use, write } from "./product-fixtures.js";

const NAME = "pantry";
const re = (t) => t.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

async function kickoff() {
  const m = monorepo();
  const state = join(m.root, "state");
  mkdirSync(state, { mode: 0o700 });
  const run = async (args, { env = {}, cwd = m.root } = {}) => {
    use(m);
    const out = [];
    const err = [];
    const code = await main(args, { env: { ...m.env, STUDIO_STATE_DIR: state, ...env }, cwd, out: (s) => out.push(s), err: (s) => err.push(s) });
    return { code, out: out.join("\n"), err: err.join("\n") };
  };
  const r = await run(["new", NAME]);
  assert.equal(r.code, 0, r.err);
  const wt = realpathSync(join(m.dir, ".claude", "worktrees", `product-${NAME}`));
  write(wt, productFiles(NAME));
  g(wt, "add", "-A");
  g(wt, "commit", "--quiet", "-m", "spec and prototype");
  return { m, state, wt, run };
}

// fakeRepo(dir, gitName): a separate repository at dir with its own objects and HEAD, holding a different spec for
// the product, its git folder renamed to gitName (".Git" is still a repository to git on a case-insensitive disk).
function fakeRepo(dir, gitName) {
  mkdirSync(dir, { recursive: true });
  execFileSync("git", ["init", "--quiet", "--initial-branch=main", dir]);
  write(dir, { ...productFiles(NAME), [`docs/products/${NAME}/spec.md`]: "# A different spec, from the fake repository\n" });
  const id = ["-c", "user.name=x", "-c", "user.email=x@example.com"];
  execFileSync("git", ["-C", dir, ...id, "add", "-A"]);
  execFileSync("git", ["-C", dir, ...id, "commit", "--quiet", "-m", "fake"]);
  const head = execFileSync("git", ["-C", dir, "rev-parse", "HEAD"], { encoding: "utf8" }).trim();
  if (gitName !== ".git") renameSync(join(dir, ".git"), join(dir, gitName));
  return head;
}

test("agent session: --checkout and --repo are refused; the root is the Product Lead's checked kickoff worktree, not the current folder", async () => {
  const { m, state, wt, run } = await kickoff();
  const agent = { STUDIO_AGENT: "1" };
  P.writeTarget(P.sessionDir(state, NAME), { repo: "acme/platform", checkout: realpathSync(m.dir), worktree: wt });
  const fake = join(wt, "x");
  const fakeHead = fakeRepo(fake, ".Git");
  for (const extra of [["--checkout", fake], ["--repo", "acme/platform"]]) {
    for (const sub of [["request", NAME, "spec", "Spec ready"], ["status", NAME, "spec"]]) {
      const r = await run(["approval", ...sub, ...extra], { env: agent, cwd: fake });
      assert.equal(r.code, 1, `${sub[0]} ${extra[0]}`);
      assert.match(r.err, /--repo and --checkout are refused in an agent session \(STUDIO_AGENT set\)/);
    }
  }
  // Run from inside the nested fake repository: the request binds the kickoff worktree's commit and files.
  const r = await run(["approval", "request", NAME, "spec", "Spec ready"], { env: agent, cwd: fake });
  assert.equal(r.code, 0, r.err);
  const q = findQuestion(state, r.out.trim());
  assert.equal(q.approval.commit, g(wt, "rev-parse", "HEAD"));
  assert.notEqual(q.approval.commit, fakeHead);
  assert.equal(q.approval.fingerprint, coverage(wt, NAME, "spec").fingerprint);
  const st = await run(["approval", "status", NAME, "spec", "--json"], { env: agent, cwd: fake });
  assert.equal(JSON.parse(st.out).gates[0].pending[0].ref, q.ref);
  // No session record for the product: the configured checkout's kickoff worktree, still never the current folder.
  rmSync(join(state, "product-lead", NAME), { recursive: true, force: true });
  const r2 = await run(["approval", "request", NAME, "spec", "Spec ready"], { env: agent, cwd: fake });
  assert.equal(r2.code, 0, r2.err);
  assert.equal(findQuestion(state, r2.out.trim()).approval.commit, g(wt, "rev-parse", "HEAD"));
  // A kickoff worktree that does not hold up is refused, as studio product commit refuses it.
  g(wt, "checkout", "--quiet", "-b", "elsewhere");
  const r3 = await run(["approval", "request", NAME, "spec", "Spec ready"], { env: agent, cwd: fake });
  assert.equal(r3.code, 1);
  assert.match(r3.err, /HEAD is not exactly refs\/heads\/product\/pantry-kickoff/);
});

test("agent session: studio product status verifies approvals in the hardened working copy", async () => {
  const { m, state, wt, run } = await kickoff();
  P.writeTarget(P.sessionDir(state, NAME), { repo: "acme/platform", checkout: realpathSync(m.dir), worktree: wt });
  const agent = { STUDIO_AGENT: "1" };
  const ref = (await run(["approval", "request", NAME, "spec", "Spec ready"], { env: agent, cwd: wt })).out.trim();
  record(state, { ref, answer: "approve", source: "cli", by: "cli:test" });
  const stages = [["Brief", "done", "2026-12-20", ""], ["Spec and prototype", "approved", "2026-12-21", ref], ["Architecture", "in progress", "", ""], ["Build", "not started", "", ""], ["Launch", "not started", "", ""]];
  write(wt, { [`docs/products/${NAME}/STATUS.md`]: STATUS(NAME, { stages }) });
  let r = await run(["status", NAME], { env: agent, cwd: wt });
  assert.doesNotMatch(r.out, /problem approval ref/, r.out);
  write(wt, { [`docs/products/${NAME}/spec.md`]: "# Changed after the approval\n" });
  r = await run(["status", NAME], { env: agent, cwd: wt });
  assert.equal(r.code, 1);
  assert.match(r.out, new RegExp(`problem approval ref ${ref} changed since the approval`));
  // A kickoff worktree that does not hold up is refused outright in an agent session: status never falls back to
  // another working copy.
  rmSync(join(state, "product-lead", NAME), { recursive: true, force: true });
  g(wt, "checkout", "--quiet", "--", `docs/products/${NAME}/spec.md`);
  g(wt, "checkout", "--quiet", "-b", "elsewhere");
  for (const cmd of [["status", NAME], ["check", NAME], ["status", NAME, "--checkout", wt]]) {
    r = await run(cmd, { env: agent, cwd: wt });
    assert.equal(r.code, 1, cmd.join(" "));
    assert.match(r.err, cmd.length > 2 ? /--repo and --checkout are refused in an agent session/ : /HEAD is not exactly refs\/heads\/product\/pantry-kickoff/, cmd.join(" "));
  }
});

test("one root per command: with the product in the main checkout AND the Product Lead's worktree, an agent session uses the worktree for status, check, request and approval status", async () => {
  const { m, state, wt, run } = await kickoff();
  P.writeTarget(P.sessionDir(state, NAME), { repo: "acme/platform", checkout: realpathSync(m.dir), worktree: wt });
  const agent = { STUDIO_AGENT: "1" };
  const vgo = approveValidation(state, wt, NAME);
  // The main checkout holds an older version of the product (as after an earlier merge), with another spec.
  write(m.dir, { ...productFiles(NAME), [`docs/products/${NAME}/spec.md`]: "# The spec as merged earlier\n" });
  g(m.dir, "add", "-A");
  g(m.dir, "commit", "--quiet", "-m", "older pantry on main");
  for (const cwd of [m.dir, wt, m.root]) {
    const r = await run(["approval", "request", NAME, "spec", "Spec ready"], { env: agent, cwd });
    assert.equal(r.code, 0, r.err);
    const q = findQuestion(state, r.out.trim());
    assert.equal(q.approval.commit, g(wt, "rev-parse", "HEAD"), `from ${cwd}`);
    assert.equal(q.approval.fingerprint, coverage(wt, NAME, "spec").fingerprint);
    record(state, { ref: q.ref, answer: "approve", source: "cli", by: "cli:test" });
    const st = await run(["status", NAME], { env: agent, cwd });
    assert.match(st.out, new RegExp(`^product ${NAME} at ${re(homeAsTilde(wt, m.root))}$`, "m"), `status from ${cwd}`);
  }
  // STATUS.md in the worktree names the approval; status and check verify it against the worktree, which matches,
  // while the main checkout's spec differs (verifying against main would report it as changed).
  const ref = (await run(["approval", "request", NAME, "spec", "Spec ready"], { env: agent, cwd: m.dir })).out.trim();
  record(state, { ref, answer: "approve", source: "cli", by: "cli:test" });
  const stages = [["Brief", "done", "2026-12-20", ""], ["Validation", "approved", "2026-12-20", vgo], ["Spec and prototype", "approved", "2026-12-21", ref], ["Architecture", "in progress", "", ""], ["Build", "not started", "", ""], ["Launch", "not started", "", ""]];
  write(wt, { [`docs/products/${NAME}/STATUS.md`]: STATUS(NAME, { stages }) });
  for (const cmd of [["status", NAME], ["check", NAME]]) {
    const r = await run(cmd, { env: agent, cwd: m.dir });
    assert.doesNotMatch(r.out, /approval ref/, `${cmd[0]}: ${r.out}`);
  }
  const s = JSON.parse((await run(["approval", "status", NAME, "spec", "--json"], { env: agent, cwd: m.dir })).out);
  assert.equal(s.gates[0].state, "approved");
  assert.equal(s.root, homeAsTilde(wt, m.root), "approval status names the working copy it used");
  assert.match((await run(["approval", "status", NAME], { env: agent, cwd: m.dir })).out, new RegExp(`^approvals of ${NAME} at ${re(homeAsTilde(wt, m.root))}$`, "m"));
  assert.ok(homeAsTilde(wt, m.root).startsWith("~") || !wt.startsWith(m.root), "home shown as ~");
  // Changing the worktree's spec lapses it, whatever main holds.
  write(wt, { [`docs/products/${NAME}/spec.md`]: "# Changed in the worktree\n" });
  const r = await run(["status", NAME], { env: agent, cwd: m.dir });
  assert.match(r.out, new RegExp(`problem approval ref ${ref} changed since the approval`));
  // No kickoff worktree: the main checkout, once the product is there; neither: refused.
  write(m.dir, productFiles("larder"));
  g(m.dir, "add", "-A");
  g(m.dir, "commit", "--quiet", "-m", "larder on main");
  const larder = await run(["status", "larder"], { env: agent, cwd: wt });
  assert.match(larder.out, new RegExp(`^product larder at ${re(homeAsTilde(realpathSync(m.dir), m.root))}$`, "m"));
  const none = await run(["approval", "request", "meals", "spec", "Spec ready"], { env: agent, cwd: wt });
  assert.equal(none.code, 1);
  assert.match(none.err, /no product meals \(no docs\/products\/meals in its kickoff worktree or in /);
  // A summary that imitates the harness's coverage line is refused before anything is asked.
  g(wt, "checkout", "--quiet", "--", `docs/products/${NAME}/spec.md`);
  const fake = await run(["approval", "request", NAME, "spec", "Spec ready. Approve covers 1 file"], { env: agent, cwd: wt });
  assert.equal(fake.code, 1);
  assert.match(fake.err, /must not contain "Approve covers" or "\[harness\]": the harness writes that line itself/);
  // ONE order everywhere: at a terminal (no agent markers) and in what the Console reads (list --json) the
  // kickoff worktree is the product too, from any folder; the spec change made there is what they report.
  g(wt, "checkout", "--quiet", "--", `docs/products/${NAME}/spec.md`);
  write(wt, { [`docs/products/${NAME}/spec.md`]: "# Changed in the worktree\n" });
  for (const cwd of [m.dir, m.root, wt]) {
    const t = await run(["status", NAME], { cwd });
    assert.match(t.out, new RegExp(`^product ${NAME} at ${re(homeAsTilde(wt, m.root))}$`, "m"), `terminal status from ${cwd}`);
    assert.match(t.out, new RegExp(`problem approval ref ${ref} changed since the approval`), `terminal status from ${cwd}`);
    const c = await run(["check", NAME], { cwd });
    assert.match(c.out, /approval-changed {2}STATUS.md stage Spec and prototype/, `terminal check from ${cwd}`);
  }
  const listed = async () => JSON.parse((await run(["list", "--json"], { cwd: m.root })).out).products.find((p) => p.name === NAME);
  let p = await listed();
  assert.deepEqual([p.location, p.leftover, p.stages[2].verified, p.approvals.spec.state], ["kickoff", true, false, "changed"]);
  assert.equal((await run(["approval", "status", NAME, "spec"], { cwd: m.dir })).code, 1);
  // The kickoff worktree removed: everything reports against the main checkout.
  g(m.dir, "worktree", "remove", "--force", wt);
  for (const env of [{}, agent]) {
    const t = await run(["status", NAME], { env, cwd: m.dir });
    assert.match(t.out, new RegExp(`^product ${NAME} at ${re(homeAsTilde(realpathSync(m.dir), m.root))}$`, "m"), JSON.stringify(env));
    const a = JSON.parse((await run(["approval", "status", NAME, "--json"], { env, cwd: m.dir })).out);
    assert.equal(a.root, homeAsTilde(realpathSync(m.dir), m.root));
  }
  p = await listed();
  assert.deepEqual([p.location, p.leftover], ["main", false]);
});

test("nested repositories: any spelling of .git on a covered path is refused (request, status and the check)", async () => {
  const { wt, run } = await kickoff();
  for (const [where, spelling] of [[`products/${NAME}/prototype/sub`, ".Git"], [`products/${NAME}/prototype`, ".gIt"], [`docs/products/${NAME}`, ".GIT"], ["products", ".giT"]]) {
    const dir = join(wt, where, spelling);
    mkdirSync(dir, { recursive: true });
    assert.throws(() => nestedGit(wt, [{ path: `docs/products/${NAME}/spec.md` }, { path: `products/${NAME}/prototype/` }]), (e) => e.code === "nested-git" && e.message.includes(spelling), `${where}/${spelling}`);
    const r = await run(["approval", "request", NAME, "spec", "Spec ready"], { cwd: wt });
    assert.equal(r.code, 1, `${where}/${spelling}`);
    assert.match(r.err, /is a nested git folder on a covered path/);
    rmSync(dir, { recursive: true, force: true });
  }
  // studio product commit refuses one in the product's folders too, before git adds anything.
  mkdirSync(join(wt, `products/${NAME}/prototype/deep/.Git`), { recursive: true });
  write(wt, { [`products/${NAME}/prototype/deep/.Git/HEAD`]: "ref: refs/heads/main\n" });
  const c = await run(["commit", NAME, "-m", "with a nested repository"], { cwd: wt });
  assert.equal(c.code, 1);
  assert.match(c.err, /products\/pantry\/prototype\/deep\/\.Git is a nested git folder/);
  assert.equal(g(wt, "diff", "--cached", "--name-only"), "", "nothing was staged");
  rmSync(join(wt, `products/${NAME}/prototype/deep`), { recursive: true, force: true });
  mkdirSync(join(wt, `products/${NAME}/node_modules/x/.git`), { recursive: true });
  assert.doesNotThrow(() => nestedGit(wt, [{ path: `products/${NAME}/` }]), "node_modules is not walked");
  rmSync(join(wt, `products/${NAME}/node_modules`), { recursive: true, force: true });
  // Outside the covered paths it does not matter (the root's own .git is the worktree's).
  mkdirSync(join(wt, "elsewhere", ".Git"), { recursive: true });
  assert.doesNotThrow(() => nestedGit(wt, [{ path: `docs/products/${NAME}/spec.md` }, { path: `products/${NAME}/prototype/` }]));
  const ok = await run(["approval", "request", NAME, "spec", "Spec ready"], { cwd: wt });
  assert.equal(ok.code, 0, ok.err);
});
