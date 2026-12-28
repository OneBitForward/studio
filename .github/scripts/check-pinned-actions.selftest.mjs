// Self-test for check-pinned-actions.mjs. Run: node .github/scripts/check-pinned-actions.selftest.mjs
// Runs unconditionally (no entry-point detection), and fails unless cases actually ran, so a path quirk
// can never turn the self-test into a silent pass.
import { loadPins } from "./check-pinned-actions.mjs";
import { selftestText, selftestTree } from "./pin-selftest-cases.mjs";

const pins = await loadPins();
const t = selftestText(pins);
const d = selftestTree(pins);
if (!(t > 0 && d > 0)) {
  console.error("check-pinned-actions self-test: no cases ran");
  process.exit(1);
}
console.log(`ok: ${t} file fixtures and ${d} repository and command cases`);
