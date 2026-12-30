// Which products the harness knows, and which product a planner session works on: the one rule for lessons
// (lib/lessons.js), costs (lib/costs.js), the question CLI (lib/director-cli.js) and the Console, so they never
// disagree. A known product is one studio product list gives, or one with a planner record
// (<state>/planner/<name>/target.json).
import { lstatSync, readdirSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { NAME_RE } from "./product-check.js";

/**
 * plannerProduct(stateDir, cwd) -> the product whose planner session works in cwd (its recorded kickoff worktree,
 * <state>/planner/<name>/target.json, which the planner can neither read nor write), else null.
 */
export async function plannerProduct(stateDir, cwd) {
  let names = [];
  try {
    names = readdirSync(join(stateDir, "planner")).filter((n) => NAME_RE.test(n));
  } catch {
    return null;
  }
  let here;
  try {
    here = realpathSync(cwd);
  } catch {
    return null;
  }
  const { readTarget } = await import("./planner.js");
  for (const name of names) {
    try {
      const t = readTarget(stateDir, name);
      if (!t) continue;
      const wt = realpathSync(t.worktree);
      if (here === wt || here.startsWith(`${wt}/`)) return name;
    } catch {
      // no usable record for this one
    }
  }
  return null;
}

/**
 * knownProductNames(listed, stateDir) -> the products a lesson or a cost may name: `listed` (the names studio product list
 * gave) and those with a planner record, sorted. The one rule for the CLI and the Console, so they never disagree.
 */
export function knownProductNames(listed, stateDir) {
  const names = new Set();
  for (const n of Array.isArray(listed) ? listed : []) if (typeof n === "string" && NAME_RE.test(n)) names.add(n);
  if (typeof stateDir !== "string" || !stateDir) return [...names].sort();
  try {
    for (const n of readdirSync(join(stateDir, "planner"))) if (NAME_RE.test(n) && lstatSync(join(stateDir, "planner", n, "target.json"), { throwIfNoEntry: false })?.isFile()) names.add(n);
  } catch {
    // none
  }
  return [...names].sort();
}

/** knownProducts(env, stateDir) -> knownProductNames with the product monorepo's list (lib/product.js productList). */
export async function knownProducts(env, stateDir) {
  let listed = [];
  try {
    const { productList } = await import("./product.js");
    listed = (await productList({ env })).products.map((p) => p.name);
  } catch {
    // no product monorepo found: only planner records count
  }
  return knownProductNames(listed, stateDir);
}
