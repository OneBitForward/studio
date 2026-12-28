// asInReview: a copy of the model with the Director channel (PR #44) put back in review, so the
// tests of in-review rendering and promotion keep a realistic example after PR #44 is live.
const PR44 = ["front-desk", "director-inbox", "decide-routine", "refuse-telegram-approval"];
const KEEP = { "director-inbox": ["lib/notification-policy.js"] };

export function asInReview(model) {
  const m = structuredClone(model);
  for (const it of [...m.components, ...m.decisions]) {
    if (!PR44.includes(it.id)) continue;
    const keep = KEEP[it.id] ?? [];
    it.wouldBe = it.evidence.filter((e) => !keep.includes(e.value));
    it.evidence = it.evidence.filter((e) => keep.includes(e.value));
    it.status = "in-review";
    it.pr = 44;
    delete it.try;
  }
  const q = m.flows.find((f) => f.id === "question");
  q.status = "in-review";
  q.pr = 44;
  return m;
}
