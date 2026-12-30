// Which products the harness knows, and which product a Product Lead session works on: the one rule for lessons
// (lib/lessons.js), costs (lib/costs.js), the question CLI (lib/director-cli.js) and the Console, so they never
// disagree. A known product is one studio product list gives, or one with a Product Lead record
// (<state>/product-lead/<name>/target.json).
import { lstatSync, readdirSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { NAME_RE } from "./product-check.js";
import { leadRoot } from "./product-lead-hook.js";

/**
 * productLeadProduct(stateDir, cwd) -> the product whose Product Lead session works in cwd (its recorded kickoff worktree,
 * <state>/product-lead/<name>/target.json, which the Product Lead can neither read nor write), else null.
 */
export async function productLeadProduct(stateDir, cwd) {
  let names = [];
  try {
    names = readdirSync(leadRoot(stateDir)).filter((n) => NAME_RE.test(n));
  } catch {
    return null;
  }
  let here;
  try {
    here = realpathSync(cwd);
  } catch {
    return null;
  }
  const { readTarget } = await import("./product-lead.js");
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
 * gave) and those with a Product Lead record, sorted. The one rule for the CLI and the Console, so they never disagree.
 */
export function knownProductNames(listed, stateDir) {
  const names = new Set();
  for (const n of Array.isArray(listed) ? listed : []) if (typeof n === "string" && NAME_RE.test(n)) names.add(n);
  if (typeof stateDir !== "string" || !stateDir) return [...names].sort();
  try {
    for (const n of readdirSync(leadRoot(stateDir))) if (NAME_RE.test(n) && lstatSync(join(leadRoot(stateDir), n, "target.json"), { throwIfNoEntry: false })?.isFile()) names.add(n);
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
    // no product monorepo found: only Product Lead records count
  }
  return knownProductNames(listed, stateDir);
}
