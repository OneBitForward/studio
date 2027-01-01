// Studio Console: what each product costs, one line on its card on the Products page. Read-only: the ledger is
// read (lib/costs.js readLedger, which never writes; the approval sync of the Costs page is not run here) and
// summed with the same totals() and renewals() the Costs page uses; no money maths of its own.
import { esc, icon } from "./ui.js";
import { readLedger, localDay, WARN_DAYS } from "../lib/costs.js";
import { totals, renewals, formatMoney } from "../lib/spend.js";

const SOON = WARN_DAYS;
const SHOWN = 3;

/**
 * readProductCosts(stateDir, questions, today) -> { state: "ok", byProduct: Map name -> { amounts: [text], renewals: [{ day, what }] } }
 * or { state: "unavailable" } when the ledger cannot be read. Unbacked approval entries are left out, as on the Costs page.
 */
export function readProductCosts(stateDir, questions, today = localDay()) {
  // The question store could not be read: approval-backed entries would look unbacked and drop out, so no figure.
  if (questions === null || questions === undefined) return { state: "unavailable" };
  let entries;
  try {
    entries = readLedger(stateDir, { questions }).entries.filter((e) => !e.unbacked);
  } catch {
    return { state: "unavailable" };
  }
  const byProduct = new Map();
  for (const e of entries) {
    if (!byProduct.has(e.product)) byProduct.set(e.product, []);
    byProduct.get(e.product).push(e);
  }
  const out = new Map();
  for (const [name, list] of byProduct) {
    out.set(name, {
      any: true,
      amounts: totals(list, today).filter((t) => t.yearlyMinor > 0).map((t) => `${formatMoney(t.monthlyMinor, t.currency)} a month`),
      renewals: renewals(list, today, SOON).filter((r) => !r.overdue).map((r) => ({ day: r.day, what: r.entry.what })),
    });
  }
  return { state: "ok", byProduct: out };
}

/** costLines(costs, name): the card's cost line (a link to the filtered Costs page) and any renewal lines, escaped. */
export function costLines(costs, name) {
  if (!costs) return "";
  const href = `/costs?product=${encodeURIComponent(name)}`;
  if (costs.state !== "ok") return `<p class="lc-cost muted small">Costs unavailable. <a class="ob-link ob-link--plain" href="${esc(href)}">Open Costs${icon("chevron-right", "sm")}</a></p>`;
  const c = costs.byProduct.get(name);
  const text = c && c.amounts.length ? c.amounts.join(" + ") : "";
  const words = text ? `Costs: ${esc(text)}` : c?.any ? "No recurring costs" : "No costs recorded";
  const line = `<p class="lc-cost"><a class="ob-link ob-link--plain" href="${esc(href)}">${words}${icon("chevron-right", "sm")}</a></p>`;
  const more = c ? c.renewals : [];
  const renew = more.slice(0, SHOWN).map((r) => `<p class="lc-cost muted small">Renews ${esc(r.day)}: ${esc(r.what)}</p>`).join("");
  const rest = more.length > SHOWN ? `<p class="lc-cost muted small">and ${more.length - SHOWN} more renewing soon</p>` : "";
  return line + renew + rest;
}
