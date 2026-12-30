// The Validation gate: is the product worth building? Node built-ins only, no studio imports, so lib/product.js,
// lib/research.js and the Console can share it without a cycle.
//
// The decision lives in the question store, never in STATUS.md alone: the Validation row names the ref (Q-n) of
// a `studio ask` question for this product, asked with the options below, and lib/product.js approvalProblems
// checks that its accepted answer is "go" (state approved) or "no-go" (state stopped). "change direction" is
// never an approval: the planner asks what to change (skill 2.13), the brief changes, the research can be run
// again, and the planner asks a new question.
//
// Fitting PR #97 (approvals tied to exact files, lib/approval-record.js): the gate is "validation", its stage
// "Validation", action "question" at chat tier, approve word "go" (#97 uses "approve" for the other gates), and
// it covers the brief as committed on the kickoff branch plus the research record in the state folder (the
// document is not in the repository when the repository is public). covers() below is that list; #97's gate map
// needs one entry for it and a fingerprint part for the state record (VALIDATION_RECORD below names it).

export const VALIDATION_GATE = Object.freeze({
  gate: "validation",
  stage: "Validation",
  actions: Object.freeze(["question", "proposal-low-risk"]),
  options: Object.freeze(["go", "no-go", "change direction"]),
  approve: "go",
  stop: "no-go",
  change: "change direction",
});

/** The research record a Validation approval covers, relative to the state folder. */
export const VALIDATION_RECORD = (name) => `research/products/${name}/validation.md`;

/** covers(name): what a Validation approval covers (#97 binding): the committed brief and the research record. */
export const validationCovers = (name) => Object.freeze([`docs/products/${name}/brief.md`, `state:${VALIDATION_RECORD(name)}`]);
