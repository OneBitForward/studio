import { test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { chmodSync, copyFileSync, cpSync, existsSync, mkdtempSync, readFileSync, realpathSync, writeFileSync, readdirSync, lstatSync, readlinkSync, mkdirSync, symlinkSync, rmSync, statSync, renameSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";

const studio = resolve("bin/studio");

const tmp = () => mkdtempSync(join(tmpdir(), "studio-test-"));

// cliSandbox: a temp HOME and a fake Homebrew whose prefix is a temp directory, first on PATH, so
// `studio link` never writes to the real Homebrew bin or the real ~/.local/bin.
function cliSandbox({ brewOnPath = true, brew = true } = {}) {
  const dir = tmp();
  const prefix = join(dir, "brew");
  const fake = join(dir, "fakebin");
  mkdirSync(join(prefix, "bin"), { recursive: true });
  mkdirSync(fake);
  if (brew) {
    writeFileSync(join(fake, "brew"), `#!/bin/sh\n[ "$1" = --prefix ] && printf '%s\\n' '${prefix}'\nexit 0\n`);
    chmodSync(join(fake, "brew"), 0o755);
  }
  const home = join(dir, "home");
  mkdirSync(home);
  const PATH = [fake, ...(brewOnPath ? [join(prefix, "bin")] : []), ...(process.env.PATH ?? "").split(":").filter((d) => d && !d.includes("homebrew") && !d.includes(".local/bin"))].join(":");
  return { dir, prefix, home, env: { HOME: home, PATH, STUDIO_TEST: "1", STUDIO_TEST_HOME: home, STUDIO_BREW_PREFIX: prefix } };
}
const SANDBOX = cliSandbox();

function run(home, ...args) {
  return execFileSync(studio, args, {
    env: { ...process.env, ...SANDBOX.env, STUDIO_CLAUDE_HOME: home, STUDIO_BIN_DIR: join(SANDBOX.dir, "cli-bin"), STUDIO_CONFIG_FILE: join(home, "..", "no-such-machine.local.env") },
    encoding: "utf8",
  });
}

test("help lists all subcommands", () => {
  const out = run(tmp(), "help");
  for (const c of ["bootstrap", "update", "doctor", "link", "config", "secrets", "dashboard", "review", "version", "help"]) {
    assert.match(out, new RegExp(`^  ${c}\\b`, "m"));
  }
});

test("link creates per-file symlinks and is idempotent", () => {
  const home = tmp();
  run(home, "link");
  const agent = join(home, "agents", "engineer.md");
  assert.ok(lstatSync(agent).isSymbolicLink());
  assert.ok(readlinkSync(agent).endsWith("claude/agents/engineer.md"));
  assert.ok(lstatSync(join(home, "agents")).isDirectory());
  assert.ok(!lstatSync(join(home, "agents")).isSymbolicLink());
  run(home, "link");
  assert.equal(readdirSync(join(home, "agents")).filter((f) => f.includes(".bak.")).length, 0);
});

test("link removes the links of the old role names that point into this checkout, and nothing else", () => {
  const repo = realpathSync(resolve("."));
  const home = tmp();
  mkdirSync(join(home, "agents"), { recursive: true });
  mkdirSync(join(home, "skills"), { recursive: true });
  // What an earlier studio link made: links to the old paths in this very checkout (now dangling).
  const stale = ["agents/implementer-opus.md", "agents/implementer-sonnet.md", "agents/security-gate.md", "agents/architecture-gate.md", "skills/product-planner"];
  for (const rel of stale) symlinkSync(join(repo, "claude", rel), join(home, rel));
  // Anything else under an old name stays: the Director's own file, a link elsewhere, a link into another checkout.
  const elsewhere = tmp();
  writeFileSync(join(home, "agents", "implementer-opus.md.bak.1"), "a backup\n");
  const home2 = tmp();
  mkdirSync(join(home2, "agents"), { recursive: true });
  mkdirSync(join(home2, "skills"), { recursive: true });
  writeFileSync(join(home2, "agents", "implementer-opus.md"), "my own agent\n");
  symlinkSync(join(elsewhere, "security-gate.md"), join(home2, "agents", "security-gate.md"));
  symlinkSync(join(elsewhere, "studio", "claude", "agents", "architecture-gate.md"), join(home2, "agents", "architecture-gate.md"));
  mkdirSync(join(home2, "skills", "product-planner"));
  writeFileSync(join(home2, "skills", "product-planner", "SKILL.md"), "mine\n");
  symlinkSync(`${repo}/claude/agents/implementer-sonnet.md/`, join(home2, "agents", "implementer-sonnet.md"));

  const dry = execFileSync(studio, ["link", "--dry-run"], { env: { ...process.env, ...SANDBOX.env, STUDIO_CLAUDE_HOME: home, STUDIO_CONFIG_FILE: join(home, "..", "none.env") }, encoding: "utf8" });
  for (const rel of stale) {
    const shown = join(home, rel).replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
    // One line per link in a dry run: what would run, and nothing that reads as done.
    assert.match(dry, new RegExp(`^\\[dry-run\\] rm -f ${shown} \\(the old name of a renamed agent or skill\\)$`, "m"), rel);
    assert.equal(dry.split("\n").filter((l) => l.includes(join(home, rel))).length, 1, `one line for ${rel}`);
    assert.ok(lstatSync(join(home, rel)).isSymbolicLink(), `--dry-run removes nothing: ${rel}`);
  }
  assert.doesNotMatch(dry, /^remove /m, "a dry run never says remove");
  const out = run(home, "link");
  for (const rel of stale) assert.equal(lstatSync(join(home, rel), { throwIfNoEntry: false }), undefined, `removed: ${rel}`);
  assert.match(out, /remove  .*skills\/product-planner \(the old name of a renamed agent or skill; its new name is linked\)/);
  assert.equal(readFileSync(join(home, "agents", "implementer-opus.md.bak.1"), "utf8"), "a backup\n");
  for (const n of ["senior-engineer", "engineer", "security-reviewer", "architecture-reviewer"]) assert.equal(readlinkSync(join(home, "agents", `${n}.md`)), join(repo, "claude", "agents", `${n}.md`));
  assert.equal(readlinkSync(join(home, "skills", "product-lead")), join(repo, "claude", "skills", "product-lead"));

  const out2 = run(home2, "link");
  assert.doesNotMatch(out2, /^remove /m, "nothing of the Director's own is removed");
  assert.equal(readFileSync(join(home2, "agents", "implementer-opus.md"), "utf8"), "my own agent\n");
  assert.equal(readlinkSync(join(home2, "agents", "security-gate.md")), join(elsewhere, "security-gate.md"));
  assert.equal(readlinkSync(join(home2, "agents", "architecture-gate.md")), join(elsewhere, "studio", "claude", "agents", "architecture-gate.md"));
  assert.equal(readlinkSync(join(home2, "agents", "implementer-sonnet.md")), `${repo}/claude/agents/implementer-sonnet.md/`, "only the exact old target counts");
  assert.equal(readFileSync(join(home2, "skills", "product-planner", "SKILL.md"), "utf8"), "mine\n");
});

test("link backs up existing files instead of destroying them", () => {
  const home = tmp();
  mkdirSync(join(home, "agents"), { recursive: true });
  const target = join(home, "agents", "security-reviewer.md");
  writeFileSync(target, "my own agent\n");
  run(home, "link");
  const backups = readdirSync(join(home, "agents")).filter((f) => f.startsWith("security-reviewer.md.bak."));
  assert.equal(backups.length, 1);
  assert.equal(readFileSync(join(home, "agents", backups[0]), "utf8"), "my own agent\n");
  assert.ok(lstatSync(target).isSymbolicLink());
});

test("CLAUDE.md import line is appended once and content is kept", () => {
  const home = tmp();
  writeFileSync(join(home, "CLAUDE.md"), "# Mine\nkeep this");
  run(home, "link");
  run(home, "link");
  const text = readFileSync(join(home, "CLAUDE.md"), "utf8");
  assert.ok(text.startsWith("# Mine\nkeep this\n"));
  assert.equal(text.split("\n").filter((l) => l === "@STUDIO.md").length, 1);
});

test("dry-run link changes nothing", () => {
  const home = tmp();
  const sb = cliSandbox();
  const out = execFileSync(studio, ["link", "--dry-run"], { env: { ...process.env, ...sb.env, STUDIO_CLAUDE_HOME: home }, encoding: "utf8" });
  assert.match(out, /\[dry-run\]/);
  assert.match(out, new RegExp(`\\[dry-run\\] ln -s ${REPO}/bin/studio ${sb.prefix}/bin/studio`));
  assert.deepEqual(readdirSync(home), []);
  assert.deepEqual(readdirSync(join(sb.prefix, "bin")), []);
});

test("settings.json: link adds only the harness deny rules, keeps everything else, and is idempotent", () => {
  const home = tmp();
  const managed = JSON.parse(readFileSync(resolve("config/claude-permissions.json"), "utf8")).deny;
  const before = { model: "x", permissions: { allow: ["Read"], deny: ["WebFetch"], defaultMode: "default" }, hooks: {} };
  writeFileSync(join(home, "settings.json"), `${JSON.stringify(before, null, 2)}\n`);
  const out = run(home, "link");
  const after = JSON.parse(readFileSync(join(home, "settings.json"), "utf8"));
  assert.deepEqual(after, { ...before, permissions: { ...before.permissions, deny: ["WebFetch", ...managed] } });
  for (const r of managed) assert.ok(out.includes(`deny    ${r} (added to ${join(home, "settings.json")})`), r);
  const text = readFileSync(join(home, "settings.json"), "utf8");
  const again = run(home, "link");
  assert.match(again, /^ok {6}.*settings\.json has the \d+ harness deny rules$/m);
  assert.equal(readFileSync(join(home, "settings.json"), "utf8"), text, "a second link changes nothing");
  assert.equal(readdirSync(home).filter((f) => f.startsWith("settings.json.studio-backup-")).length, 1, "one backup, before the first change");
});

test("symlinked CLAUDE.md is left untouched with a warning", () => {
  const home = tmp();
  const real = join(tmp(), "real.md");
  writeFileSync(real, "# Real\n");
  symlinkSync(real, join(home, "CLAUDE.md"));
  const out = run(home, "link");
  assert.match(out, /WARN/);
  assert.equal(readFileSync(real, "utf8"), "# Real\n");
});

test("backups never overwrite an existing backup", () => {
  const home = tmp();
  mkdirSync(join(home, "agents"), { recursive: true });
  const target = join(home, "agents", "security-reviewer.md");
  writeFileSync(target, "one\n");
  run(home, "link");
  rmSync(target);
  writeFileSync(target, "two\n");
  run(home, "link");
  const backups = readdirSync(join(home, "agents")).filter((f) => f.startsWith("security-reviewer.md.bak."));
  assert.equal(backups.length, 2);
});

test("ollama config merge sets disable_ollama_cloud and keeps other keys", { skip: spawnSync("jq", ["--version"]).error !== undefined }, () => {
  const oh = tmp();
  writeFileSync(join(oh, "server.json"), '{"other": 1}');
  const env = { ...process.env, STUDIO_CLAUDE_HOME: tmp(), STUDIO_OLLAMA_HOME: oh };
  const out = execFileSync(studio, ["_ollama_config"], { env, encoding: "utf8" });
  assert.match(out, /disable_ollama_cloud/);
  assert.deepEqual(JSON.parse(readFileSync(join(oh, "server.json"), "utf8")), { other: 1, disable_ollama_cloud: true });
  execFileSync(studio, ["_ollama_config"], { env });
  assert.equal(JSON.parse(readFileSync(join(oh, "server.json"), "utf8")).other, 1);
});

test("model manifest lists the line-up and accepts tags with - . _ and :", () => {
  const models = run(tmp(), "_manifest_models").split("\n").filter(Boolean);
  assert.ok(models.includes("qwen3-coder:30b"));
  assert.ok(models.includes("qwen3:30b-a3b-instruct-2507-q4_K_M"));
  assert.ok(models.includes("qwen3-embedding:4b"));
  assert.ok(!models.includes("qwen3:8b"));
  assert.ok(!models.includes("qwen3:30b"));
  for (const m of models) assert.match(m, /^[A-Za-z0-9][A-Za-z0-9._:-]*$/);
});

test("manifest lines that are not plain model tags are skipped with a warning", () => {
  const repo = tmp();
  for (const d of ["bin", "lib", "models", "config"]) cpSync(resolve(d), join(repo, d), { recursive: true });
  writeFileSync(join(repo, "models", "manifest.txt"), "good:1.0_a-b\n--insecure\n*\n$(touch x)\nqwen3-embedding:4b # ok\n");
  const r = spawnSync(join(repo, "bin", "studio"), ["_manifest_models"], {
    env: { ...process.env, STUDIO_CLAUDE_HOME: tmp() },
    encoding: "utf8",
  });
  assert.equal(r.stdout, "good:1.0_a-b\nqwen3-embedding:4b\n");
  assert.match(r.stderr, /skipping invalid model name in manifest: --insecure/);
  assert.match(r.stderr, /: \*/);
});

// ---------- studio on PATH (studio link) ----------

const REPO = realpathSync(resolve("."));
function linkIn(sb, extra = {}) {
  return spawnSync(join(REPO, "bin", "studio"), ["link"], { env: { ...process.env, ...sb.env, STUDIO_CLAUDE_HOME: join(sb.dir, "claude"), ...extra }, encoding: "utf8" });
}
// A copy of bin/studio in another folder stands in for another checkout (its first lines are the real ones).
function otherCheckout(sb, name) {
  const bin = join(sb.dir, name, "bin");
  mkdirSync(bin, { recursive: true });
  writeFileSync(join(bin, "studio"), readFileSync(join(REPO, "bin", "studio"), "utf8"));
  chmodSync(join(bin, "studio"), 0o755);
  return join(bin, "studio");
}

test("studio link: puts studio in Homebrew's bin, idempotent; through the link REPO is the real checkout", () => {
  const sb = cliSandbox();
  const r = linkIn(sb);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  const dest = join(sb.prefix, "bin", "studio");
  assert.equal(readlinkSync(dest), join(REPO, "bin", "studio"));
  assert.match(r.stdout, /^link {4}.*\/brew\/bin\/studio -> /m);
  assert.doesNotMatch(r.stdout, /not on PATH/);
  const again = linkIn(sb);
  assert.match(again.stdout, /^ok {6}.*\/brew\/bin\/studio/m);
  // Run through a chain of links (one relative): the script finds its real checkout.
  const chain = join(sb.dir, "chain");
  mkdirSync(chain);
  symlinkSync(dest, join(chain, "first"));
  symlinkSync("first", join(chain, "studio"));
  const v = spawnSync(join(chain, "studio"), ["version"], { env: { ...process.env, ...sb.env }, encoding: "utf8" });
  assert.equal(v.status, 0, v.stderr);
  assert.match(v.stdout, /^studio [0-9a-f]+/);
  // A link loop is refused instead of spinning.
  symlinkSync(join(chain, "loop-b"), join(chain, "loop-a"));
  symlinkSync(join(chain, "loop-a"), join(chain, "loop-b"));
  const loop = spawnSync("/bin/bash", [join(chain, "loop-a")], { encoding: "utf8" });
  assert.notEqual(loop.status, 0);
});

test("studio link: ~/.local/bin when Homebrew's bin is not usable, with the PATH line to add; never edits a profile", () => {
  for (const sb of [cliSandbox({ brew: false }), cliSandbox({ brewOnPath: false })]) {
    const r = linkIn(sb);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    const dest = join(sb.home, ".local", "bin", "studio");
    assert.equal(readlinkSync(dest), join(REPO, "bin", "studio"));
    assert.equal((statSync(join(sb.home, ".local", "bin")).mode & 0o777).toString(8), "755");
    assert.match(r.stdout, /is not on PATH/);
    assert.ok(r.stdout.includes(`export PATH="${sb.home}/.local/bin:$PATH"`), r.stdout);
    assert.deepEqual(readdirSync(sb.home).filter((f) => f !== ".local"), [], "no shell profile written");
    assert.deepEqual(readdirSync(join(sb.prefix, "bin")), []);
  }
});

test("studio link: a group-writable Homebrew bin (the default, 775) is used; a world-writable or symlinked one is not", () => {
  for (const mode of [0o775, 0o755]) {
    const sb = cliSandbox();
    chmodSync(join(sb.prefix, "bin"), mode);
    const r = linkIn(sb);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.equal(readlinkSync(join(sb.prefix, "bin", "studio")), join(REPO, "bin", "studio"), mode.toString(8));
    assert.equal(existsSync(join(sb.home, ".local")), false);
  }
  for (const mode of [0o757, 0o777]) {
    const sb = cliSandbox();
    chmodSync(join(sb.prefix, "bin"), mode);
    const r = linkIn(sb);
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.equal(readlinkSync(join(sb.home, ".local", "bin", "studio")), join(REPO, "bin", "studio"), mode.toString(8));
    assert.deepEqual(readdirSync(join(sb.prefix, "bin")), []);
  }
  // A symlinked bin folder is refused.
  const sb = cliSandbox();
  const real = join(sb.dir, "realbin");
  renameSync(join(sb.prefix, "bin"), real);
  symlinkSync(real, join(sb.prefix, "bin"));
  const r = linkIn(sb);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(readlinkSync(join(sb.home, ".local", "bin", "studio")), join(REPO, "bin", "studio"));
  assert.deepEqual(readdirSync(real), []);
});

test("studio link: into Homebrew's bin removes an older ~/.local/bin link to this checkout only", () => {
  const sb = cliSandbox();
  const old = join(sb.home, ".local", "bin", "studio");
  mkdirSync(join(sb.home, ".local", "bin"), { recursive: true });
  symlinkSync(join(REPO, "bin", "studio"), old);
  const r = linkIn(sb);
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.match(r.stdout, /^remove {2}.*\/\.local\/bin\/studio/m);
  assert.equal(lstatSync(old, { throwIfNoEntry: false }), undefined);
  assert.equal(readlinkSync(join(sb.prefix, "bin", "studio")), join(REPO, "bin", "studio"));
  // A link to another checkout, and a regular file, stay.
  for (const make of [(p) => symlinkSync(otherCheckout(sb, "elsewhere"), p), (p) => writeFileSync(p, "x")]) {
    const sb2 = cliSandbox();
    const o = join(sb2.home, ".local", "bin", "studio");
    mkdirSync(join(sb2.home, ".local", "bin"), { recursive: true });
    make(o);
    const r2 = linkIn(sb2);
    assert.equal(r2.status, 0, r2.stdout + r2.stderr);
    assert.doesNotMatch(r2.stdout, /^remove /m);
    assert.notEqual(lstatSync(o, { throwIfNoEntry: false }), undefined);
  }
});

test("a checkout path with spaces or quotes prints a single-quoted command that runs as shown", { skip: spawnSync("jq", ["--version"]).error !== undefined }, () => {
  const sb = cliSandbox();
  const copy = join(sb.dir, "my studio's");
  for (const f of execFileSync("git", ["ls-files", "-co", "--exclude-standard"], { encoding: "utf8" }).split("\n").filter(Boolean)) {
    if (!existsSync(f) || lstatSync(f).isSymbolicLink() || !lstatSync(f).isFile()) continue;
    mkdirSync(dirname(join(copy, f)), { recursive: true });
    copyFileSync(f, join(copy, f));
  }
  chmodSync(join(copy, "bin", "studio"), 0o755);
  const r = spawnSync(join(copy, "bin", "studio"), ["doctor"], { env: { ...process.env, ...sb.env, STUDIO_CLAUDE_HOME: join(sb.dir, "claude"), STUDIO_SKIP_NETWORK_CHECK: "1", STUDIO_SKIP_MODELS: "1" }, encoding: "utf8" });
  const quoted = `'${realpathSync(copy).replace(/'/g, "'\\''")}/bin/studio'`;
  const line = r.stdout.split("\n").find((l) => l.includes("studio is not on PATH") || /studio-on-path|not on PATH/.test(l));
  assert.ok(line && line.endsWith(`-> ${quoted} link`), `${line}\n${r.stdout}`);
  // The printed form runs as shown: a fixed script has the shell parse it, as a pasted command is.
  const v = spawnSync("/bin/sh", ["-c", 'eval "$STUDIO_PRINTED version"'], { env: { ...process.env, ...sb.env, STUDIO_PRINTED: quoted }, encoding: "utf8" });
  assert.equal(v.status, 0, v.stderr);
});

test("studio link: re-points a link to a moved checkout, and another checkout's only with --force-cli; never replaces anything else", () => {
  const sb = cliSandbox();
  const dest = join(sb.prefix, "bin", "studio");
  // Moved checkout: a dangling link to .../bin/studio heals.
  symlinkSync(join(sb.dir, "gone", "bin", "studio"), dest);
  let r = linkIn(sb);
  assert.equal(r.status, 0, r.stdout);
  assert.match(r.stdout, /^relink /m);
  assert.equal(readlinkSync(dest), join(REPO, "bin", "studio"));
  // Another checkout that exists: only with --force-cli.
  rmSync(dest);
  symlinkSync(otherCheckout(sb, "old-checkout"), dest);
  r = linkIn(sb);
  assert.equal(r.status, 1);
  assert.match(r.stdout, /runs another studio checkout/);
  r = spawnSync(join(REPO, "bin", "studio"), ["link", "--force-cli"], { env: { ...process.env, ...sb.env, STUDIO_CLAUDE_HOME: join(sb.dir, "claude") }, encoding: "utf8" });
  assert.match(r.stdout, /^replace /m);
  assert.equal(readlinkSync(dest), join(REPO, "bin", "studio"));
  // A link to some other program, a dangling link to something else, a regular file: left alone.
  for (const make of [
    () => { writeFileSync(join(sb.dir, "other-tool"), "#!/bin/sh\n"); symlinkSync(join(sb.dir, "other-tool"), dest); },
    () => symlinkSync(join(sb.dir, "nowhere", "tool"), dest),
    () => writeFileSync(dest, "#!/bin/sh\necho mine\n"),
  ]) {
    rmSync(dest, { force: true });
    make();
    const before = lstatSync(dest).isSymbolicLink() ? readlinkSync(dest) : readFileSync(dest, "utf8");
    r = linkIn(sb);
    assert.equal(r.status, 1, r.stdout);
    assert.match(r.stdout, /not modified/);
    assert.equal(lstatSync(dest).isSymbolicLink() ? readlinkSync(dest) : readFileSync(dest, "utf8"), before);
  }
});

test("doctor studio-on-path: this checkout passes; missing, broken, another checkout and another program warn", { skip: spawnSync("jq", ["--version"]).error !== undefined }, () => {
  const sb = cliSandbox();
  const check = () => {
    const r = spawnSync(join(REPO, "bin", "studio"), ["doctor", "--json"], { env: { ...process.env, ...sb.env, STUDIO_CLAUDE_HOME: join(sb.dir, "claude"), STUDIO_SKIP_NETWORK_CHECK: "1", STUDIO_SKIP_MODELS: "1" }, encoding: "utf8" });
    return JSON.parse(r.stdout).checks.find((c) => c.id === "studio-on-path");
  };
  const dest = join(sb.prefix, "bin", "studio");
  let c = check();
  assert.equal(c.status, "warn");
  assert.match(c.title, /not on PATH/);
  assert.equal(c.fix, "bin/studio link");
  linkIn(sb);
  assert.equal(check().status, "pass");
  rmSync(dest);
  symlinkSync(otherCheckout(sb, "elsewhere"), dest);
  c = check();
  if (REPO.includes("/.claude/worktrees/")) {
    // Run from a worktree (local development): the command running another checkout is as it should be.
    assert.equal(c.status, "pass", c.title);
  } else {
    assert.equal(c.status, "warn");
    assert.match(c.title, /runs another checkout/);
    assert.equal(c.fix, "bin/studio link --force-cli");
  }
  rmSync(dest);
  symlinkSync(join(sb.dir, "gone", "bin", "studio"), dest);
  assert.match(check().title, /broken link/);
  rmSync(dest);
  writeFileSync(dest, "#!/bin/sh\n");
  chmodSync(dest, 0o755);
  assert.match(check().title, /is not OneBit Studio/);
  assert.ok(!existsSync(join(sb.home, ".local", "bin")), "doctor never creates the link folder");
});

test("update warns about running Product Lead sessions (stop before, start after) and restarts an installed Console", () => {
  const dir = tmp();
  const fake = join(dir, "fakebin");
  mkdirSync(fake);
  // A fake tmux that lists two Product Lead sessions, one of them ended, and an unrelated session.
  writeFileSync(join(fake, "tmux"), `#!/bin/sh\ncase "$*" in *list-sessions*) printf 'studio-product-pantry\\t1767000000\\t0\\nstudio-product-atlas\\t1767000000\\t1\\nother\\t1\\t0\\n' ;; esac\nexit 0\n`);
  chmodSync(join(fake, "tmux"), 0o755);
  const home = join(dir, "home");
  mkdirSync(home);
  const state = join(dir, "state");
  mkdirSync(state, { mode: 0o700 });
  const env = { ...process.env, ...SANDBOX.env, HOME: home, STUDIO_TEST_HOME: home, PATH: `${fake}:${SANDBOX.env.PATH}`, STUDIO_STATE_DIR: state, XDG_CONFIG_HOME: join(home, ".config"), STUDIO_BIN_DIRS: "", STUDIO_BIN_DIR: join(dir, "cli-bin"), STUDIO_CLAUDE_HOME: join(dir, "claude"), STUDIO_CONFIG_FILE: join(dir, "no-such-machine.local.env") };
  const update = () => spawnSync(studio, ["--dry-run", "update"], { env, encoding: "utf8" });
  let r = update();
  assert.match(r.stdout, /Product Lead sessions are running: pantry\n/);
  assert.match(r.stdout, /Stop each one before updating \([^)]*product stop NAME\) and start it again after \([^)]*product start NAME\)/);
  assert.match(r.stdout, /Start the Product Lead sessions again so they load the update \(pantry\)/);
  assert.ok(r.stdout.indexOf("Product Lead sessions are running") < r.stdout.indexOf("[dry-run] git"), "the warning comes before the pull");
  assert.ok(!r.stdout.includes("atlas"), "an ended session is not listed");
  assert.ok(!/Console service/.test(r.stdout), "no Console service installed: nothing to restart");
  // Installed: restart, and only restart.
  const svc = process.platform === "darwin" ? join(home, "Library", "LaunchAgents", "com.onebitstudio.console.plist") : join(home, ".config", "systemd", "user", "studio-console.service");
  mkdirSync(dirname(svc), { recursive: true });
  writeFileSync(svc, "x");
  r = update();
  assert.match(r.stdout, /Restarting the Console service so it runs the update\.\n\[dry-run\] studio console restart/);
  assert.ok(!/console (install|uninstall|stop)/.test(r.stdout));
  // No sessions: no warning.
  writeFileSync(join(fake, "tmux"), "#!/bin/sh\nexit 0\n");
  r = update();
  assert.ok(!r.stdout.includes("Product Lead sessions"));
});

// ---------- the command link stays where it is told (STUDIO_BIN_DIR, --force-cli, worktrees) ----------

// realSnapshot: the machine's real command links and the Claude config entries studio link writes, as a snapshot (missing ones skipped).
function realSnapshot() {
  let prefix = "";
  try { prefix = execFileSync("brew", ["--prefix"], { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] }).trim(); } catch { /* no brew */ }
  const home = process.env.HOME ?? "";
  const paths = [prefix && join(prefix, "bin", "studio"), home && join(home, ".local", "bin", "studio"), ...(home ? ["agents", "skills", "STUDIO.md", "settings.json"].map((f) => join(home, ".claude", f)) : [])].filter(Boolean);
  const out = {};
  for (const p of paths) {
    const st = lstatSync(p, { throwIfNoEntry: false });
    if (!st) continue;
    out[p] = st.isSymbolicLink() ? readlinkSync(p) : st.isDirectory() ? readdirSync(p).sort().join(",") : String(st.mtimeMs);
  }
  return out;
}
const noTestMarkers = (env) => { const { NODE_TEST_CONTEXT, STUDIO_TEST, ...rest } = env; void NODE_TEST_CONTEXT; void STUDIO_TEST; return rest; };
function treeOf(dir) {
  const out = [];
  const walk = (d) => { for (const f of readdirSync(d)) { const p = join(d, f); out.push(p); if (lstatSync(p).isDirectory()) walk(p); } };
  walk(dir);
  return out.sort();
}

test("studio link with a throwaway home, Claude folder and STUDIO_BIN_DIR touches nothing outside them, even outside a test run", () => {
  const dir = realpathSync(tmp());
  const home = join(dir, "home");
  const claude = join(dir, "claude");
  const bin = join(dir, "bin");
  mkdirSync(home);
  const before = realSnapshot();
  // As a manual check would run it: no test markers at all.
  const env = { ...noTestMarkers(process.env), HOME: home, STUDIO_CLAUDE_HOME: claude, STUDIO_BIN_DIR: bin, STUDIO_CONFIG_FILE: join(dir, "none.env"), XDG_CONFIG_HOME: join(home, ".config") };
  const r = spawnSync(studio, ["link"], { env, encoding: "utf8" });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(readlinkSync(join(bin, "studio")), join(REPO, "bin", "studio"));
  assert.deepEqual(realSnapshot(), before, "the machine's command links and Claude folder are unchanged");
  // Everything written is under the throwaway folders.
  const written = treeOf(dir);
  assert.ok(written.every((p) => [home, claude, bin].some((d) => p === d || p.startsWith(`${d}/`))), written.join("\n"));
  assert.ok(written.includes(join(claude, "STUDIO.md")));
  // A relative STUDIO_BIN_DIR is refused, and links nothing.
  const rel = spawnSync(studio, ["link"], { env: { ...env, STUDIO_BIN_DIR: "bin" }, encoding: "utf8", cwd: dir });
  assert.equal(rel.status, 1);
  assert.match(rel.stdout, /STUDIO_BIN_DIR must be an absolute path; the studio command was not linked/);
  assert.deepEqual(realSnapshot(), before);
});

test("studio link never moves a command link that runs another checkout without --force-cli", () => {
  const sb = cliSandbox();
  const other = otherCheckout(sb, "main-checkout");
  const dest = join(sb.prefix, "bin", "studio");
  symlinkSync(other, dest);
  const r = linkIn(sb);
  assert.equal(r.status, 1);
  assert.match(r.stdout, /^WARN {4}.*\/brew\/bin\/studio runs another studio checkout \(.*main-checkout\); not modified\. Run studio link from that checkout, or bin\/studio link --force-cli here to point it at /m);
  assert.equal(readlinkSync(dest), other, "unchanged");
  // --dry-run --force-cli says what it would replace and changes nothing.
  const dry = spawnSync(join(REPO, "bin", "studio"), ["link", "--force-cli", "--dry-run"], { env: { ...process.env, ...sb.env, STUDIO_CLAUDE_HOME: join(sb.dir, "claude") }, encoding: "utf8" });
  assert.match(dry.stdout, new RegExp(`^replace .*/brew/bin/studio -> ${REPO.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}/bin/studio \\(was ${other.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}, another checkout; --force-cli\\)$`, "m"));
  assert.equal(readlinkSync(dest), other);
  // --force-cli moves it.
  const f = spawnSync(join(REPO, "bin", "studio"), ["link", "--force-cli"], { env: { ...process.env, ...sb.env, STUDIO_CLAUDE_HOME: join(sb.dir, "claude") }, encoding: "utf8" });
  assert.equal(f.status, 0, f.stdout + f.stderr);
  assert.equal(readlinkSync(dest), join(REPO, "bin", "studio"));
  // Run from the checkout the link already points to: ok, nothing to move.
  assert.match(linkIn(sb).stdout, /^ok {6}.*\/brew\/bin\/studio/m);
  // A link to a checkout that no longer exists is pointed here (a moved checkout heals).
  rmSync(dest);
  symlinkSync(join(sb.dir, "gone", "bin", "studio"), dest);
  const heal = linkIn(sb);
  assert.equal(heal.status, 0, heal.stdout);
  assert.match(heal.stdout, /^relink {2}.*\(was .*gone\/bin\/studio, which no longer exists\)$/m);
  assert.equal(readlinkSync(dest), join(REPO, "bin", "studio"));
  // Only --force-cli is accepted.
  assert.equal(spawnSync(join(REPO, "bin", "studio"), ["link", "--force"], { env: { ...process.env, ...sb.env }, encoding: "utf8" }).status, 2);
});

test("a worktree under .claude/worktrees never takes over the studio command, even outside a test run", () => {
  const dir = realpathSync(tmp());
  // A worktree stand-in: its own bin/studio, the rest of the checkout linked in.
  const wt = join(dir, "co", ".claude", "worktrees", "feature");
  mkdirSync(join(wt, "bin"), { recursive: true });
  copyFileSync(join(REPO, "bin", "studio"), join(wt, "bin", "studio"));
  chmodSync(join(wt, "bin", "studio"), 0o755);
  for (const f of readdirSync(REPO)) if (!["bin", ".git", "node_modules", "machine.local.env"].includes(f)) symlinkSync(join(REPO, f), join(wt, f));
  // Belt and braces: the only brew it can find is a fake one in this folder, and HOME is a throwaway one.
  const prefix = join(dir, "brew");
  const fake = join(dir, "fakebin");
  mkdirSync(join(prefix, "bin"), { recursive: true });
  mkdirSync(fake);
  writeFileSync(join(fake, "brew"), `#!/bin/sh\n[ "$1" = --prefix ] && printf '%s\\n' '${prefix}'\nexit 0\n`);
  chmodSync(join(fake, "brew"), 0o755);
  const home = join(dir, "home");
  mkdirSync(home);
  const before = realSnapshot();
  const PATH = [fake, join(prefix, "bin"), ...(process.env.PATH ?? "").split(":").filter((d) => d && !d.includes("homebrew") && !d.includes(".local/bin"))].join(":");
  const env = { ...noTestMarkers(process.env), HOME: home, PATH, STUDIO_CLAUDE_HOME: join(dir, "claude"), STUDIO_CONFIG_FILE: join(dir, "none.env") };
  for (const args of [["link"], ["link", "--force-cli"]]) {
    const r = spawnSync(join(wt, "bin", "studio"), args, { env, encoding: "utf8" });
    assert.equal(r.status, 0, r.stdout + r.stderr);
    assert.match(r.stdout, /^skip {4}the studio command link: .*\/\.claude\/worktrees\/feature is a worktree, and a worktree never takes over the studio command/m, args.join(" "));
    assert.deepEqual(readdirSync(join(prefix, "bin")), [], "nothing linked into the (fake) Homebrew bin");
    assert.equal(existsSync(join(home, ".local")), false);
  }
  // An explicit folder of the caller's own is fine.
  const own = join(dir, "own-bin");
  const r = spawnSync(join(wt, "bin", "studio"), ["link"], { env: { ...env, STUDIO_BIN_DIR: own }, encoding: "utf8" });
  assert.equal(r.status, 0, r.stdout + r.stderr);
  assert.equal(readlinkSync(join(own, "studio")), join(wt, "bin", "studio"));
  // Doctor in the worktree: the command running the main checkout is as it should be, and is not to be "fixed".
  if (spawnSync("jq", ["--version"]).error === undefined) {
    const pathBin = join(dir, "pathbin");
    mkdirSync(pathBin);
    symlinkSync(join(REPO, "bin", "studio"), join(pathBin, "studio"));
    const d = spawnSync(join(wt, "bin", "studio"), ["doctor", "--json"], { env: { ...env, PATH: `${pathBin}:${PATH}`, STUDIO_TEST: "1", STUDIO_SKIP_NETWORK_CHECK: "1", STUDIO_SKIP_MODELS: "1", STUDIO_REPOS: "" }, encoding: "utf8" });
    const c = JSON.parse(d.stdout).checks.find((x) => x.id === "studio-on-path");
    assert.equal(c.status, "pass", c.title);
    assert.match(c.title, /not this worktree \(as it should\)/);
  }
  assert.deepEqual(realSnapshot(), before);
});

test("doctor: the studio command must run the checkout that holds the machine settings file", { skip: spawnSync("jq", ["--version"]).error !== undefined }, () => {
  const sb = cliSandbox();
  const bin = join(sb.dir, "pathbin");
  mkdirSync(bin);
  const row = (target) => {
    rmSync(join(bin, "studio"), { force: true });
    symlinkSync(target, join(bin, "studio"));
    const r = spawnSync(join(REPO, "bin", "studio"), ["doctor", "--json"], { env: { ...process.env, ...sb.env, PATH: `${bin}:${sb.env.PATH}`, STUDIO_CLAUDE_HOME: join(sb.dir, "claude"), STUDIO_CONFIG_FILE: join(sb.dir, "none.env"), STUDIO_SKIP_NETWORK_CHECK: "1", STUDIO_SKIP_MODELS: "1", STUDIO_REPOS: "" }, encoding: "utf8" });
    return JSON.parse(r.stdout).checks.find((c) => c.id === "studio-command-settings");
  };
  const other = otherCheckout(sb, "with-settings");
  writeFileSync(join(dirname(dirname(other)), "machine.local.env"), "");
  assert.equal(row(other)?.status, "pass");
  const bare = otherCheckout(sb, "no-settings");
  const w = row(bare);
  assert.equal(w?.status, "warn");
  assert.match(w.title, /the studio command runs .*no-settings, which has no machine settings file/);
  assert.match(w.fix, /--force-cli/);
});
