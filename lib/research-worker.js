#!/usr/bin/env node
// The detached research run (studio product research starts it: node lib/research-worker.js <name>). The job
// comes from the state folder, never from arguments, and the document goes to the state folder only.
import { realpathSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { worker } from "./research.js";
import { readStatus, writeStatus } from "./research-state.js";

/** run(name, env) -> exit code. A worker that throws leaves a failed status, never a running one. */
export async function run(name, env, deps = { worker }) {
  try {
    await deps.worker(name, { env });
    return 0;
  } catch (e) {
    process.stderr.write(`research worker: ${String(e?.message ?? e).slice(0, 300)}\n`);
    try {
      const s = readStatus(env.STUDIO_STATE_DIR, name, { isAlive: () => true });
      if (s?.state === "running") writeStatus(env.STUDIO_STATE_DIR, name, { ...s, state: "failed", reason: "worker-error", message: "the research run failed unexpectedly; run it again (studio doctor checks the setup)", finishedAt: new Date().toISOString() });
    } catch {
      // nothing more to do
    }
    return 1;
  }
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  run(process.argv[2], process.env).then((code) => {
    process.exitCode = code;
  });
}
