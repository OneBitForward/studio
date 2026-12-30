# How a product goes from idea to live

<!-- Generated from lifecycle/model.json by `npm run lifecycle:docs`. Do not edit by hand. -->

Every product goes through the same six stages, in this order. Agents do the work; you describe what you want, answer questions and give the approvals that matter. This page shows who does what in each stage, what you personally do, which files come out of it, and what has to happen before the next stage starts.

The same model drives the Product lifecycle page of Studio Console (`studio console`, then Product lifecycle), which also shows where each of your products is. Tests fail when a command or file named here stops existing, or when the approvals here differ from the code.

Status: **Live** works today. **Partly built** works, with the missing pieces named. **Planned** is agreed but not built.

## The flow

```mermaid
flowchart LR
  s_brief["1. Brief (Partly built)"]
  s_spec["2. Spec and prototype"]
  s_architecture["3. Architecture"]
  s_build["4. Build"]
  s_launch["5. Launch (Partly built)"]
  s_maintain["6. Maintain (Partly built)"]
  s_brief --> s_spec
  s_spec --> s_architecture
  s_architecture --> s_build
  s_build --> s_launch
  s_launch --> s_maintain
  s_build -->|"Review loop"| s_build
  s_maintain -->|"Review loop"| s_maintain
  director(["You, the Product Director"])
  s_spec -.->|"asks you to approve: Telegram or terminal"| director
  s_architecture -.->|"asks you to approve: Telegram or terminal"| director
  s_launch -.->|"asks you to approve: terminal only"| director
  classDef partly stroke-dasharray: 6 3
  classDef planned stroke-dasharray: 2 3,opacity:0.8
  class s_brief,s_launch,s_maintain partly
```

## Who takes part

| Role | What they do |
| --- | --- |
| Product Director | You. You decide what gets built and approve the gates that matter. You review designs and outcomes, not code. |
| planner session | A fresh Claude session that runs one product with the product-planner skill. It plans, asks you questions, hands work to implementers and reviews their results. |
| implementers | Claude agents (Opus for hard work, Sonnet for routine work) that write the code, one small pull request at a time. |
| security gate | A read-only Claude agent that reviews every change for security problems. It never edits. |
| architecture gate | A read-only Claude agent that checks that a change respects the agreed structure and boundaries. It never edits. |
| second reviewer | A second, independent reviewer of every pull request (Codex by default), run with studio review. |
| CI | The automatic checks on GitHub (tests, coverage and security checks) that run on every pull request. |

## The stages

### 1. Brief

You describe the product you want, and the planner asks you one batch of questions so that nothing important is left to guesswork. **Partly built.**

Who: you, planner session.

What you do:

- Start the product with New product on the Product lifecycle page: a form with one field per heading of the brief, the constraints as small fields and the look. It creates the product with your brief; then press Start planning there or on the product's card.
- Or start it in a terminal with studio product new. It prints the next steps in order: fill in brief.md, then start the planner with studio product start NAME. The planner runs in its own terminal session with the studio's permission allowlist and does not start while the brief is still the template. Attach to it with studio product attach NAME to answer its prompts there.
- Answer the planner's one batch of questions, and correct any assumption it wrote down.

Goes in:

- Your idea for the product

Comes out:

- The brief, with your answers and the planner's assumptions: `docs/products/<name>/brief.md`
- The stage tracker that every later stage updates: `docs/products/<name>/STATUS.md`

What ends it: If brief.md is still empty, the planner stops and tells you in the session which file to fill in, and offers to take the brief by dictation there; it sends one short question, not a request to dictate everything. The brief is finished when your answers are written into brief.md and the planner sets Brief to done in STATUS.md. There is no separate approval: you approve the result in the next stage.

Commands:

- `studio product new NAME`
- `studio product start NAME`
- `studio product sessions`
- `studio product status NAME`
- `studio questions --open`

In the studio now:

- Command `studio product new`
- File `templates/product/brief.md`
- Console page `/products/new`
- File `dashboard/brief-form.js`
- File `claude/skills/product-planner/SKILL.md`
- Command `studio product start`
- File `lib/planner.js`

Not built yet:

- Starting the planner is still a command you copy into a terminal; the Console has no button for it.

### 2. Spec and prototype

The planner writes the spec and builds a clickable prototype from design-system parts, and you review the two together. **Live.**

Who: planner session, you.

What you do:

- Click through the prototype in the preview, or read the screenshots.
- Answer the approval question with approve, or with changes; then say in your own words what should change when the planner asks.

Goes in:

- The finished brief: `docs/products/<name>/brief.md`

Comes out:

- The spec: screens, flows and requirements: `docs/products/<name>/spec.md`
- The clickable prototype (static pages): `products/<name>/prototype/`
- The map that links each requirement to its screens: `products/<name>/prototype/map.json`
- Screenshots in light and dark, desktop and phone width (in the kickoff working copy): `docs/products/<name>/screenshots/index.md`

What ends it: The stage ends only when you answer approve. The planner asks one question with the options approve and changes. studio product status checks that the approval is a real, answered question for this product. The approval covers exactly the spec and the prototype as they were committed when the planner asked: the studio records a fingerprint of those files with your approve, and if they change afterwards the approval lapses and the planner has to ask you again. If you answer changes, the planner at once asks one follow-up question with no options: what should change in the spec and prototype. You answer in your own words; it makes the changes and then asks for approval again with a new question. A free-text answer never counts as an approval.

- Asked with --action question or --action proposal-low-risk.
- Routine question (chat tier): a Telegram answer counts. If the wording looks high-stakes, the studio raises it to terminal only.
- In Telegram: reply with the reference and approve, for example Q-12 approve.
- At the terminal: studio answer set Q-N approve --source cli
- In the Console: the approve button on the Questions page.

Commands:

- `studio product preview NAME`
- `studio product check NAME`
- `studio product approval status NAME`
- `studio questions --open`

In the studio now:

- Command `studio product check`
- Command `studio product preview`
- File `lib/product-check.js`
- File `lib/product-preview.js`
- File `claude/skills/product-planner/prototype.md`
- Command `studio product approval`
- File `lib/approvals.js`

### 3. Architecture

The planner designs how the product will be built, and the security and architecture gates review that design before you approve it. **Live.**

Who: planner session, security gate, architecture gate, you.

What you do:

- Read the planner's short summary, and architecture.md on the product's branch if you want the detail.
- Approve it, or answer changes and then say in your own words what should change. You review the design, not code.

Goes in:

- The approved spec: `docs/products/<name>/spec.md`
- The approved prototype: `products/<name>/prototype/`

Comes out:

- The architecture: parts, data, security and the plan of small pull requests: `docs/products/<name>/architecture.md`

What ends it: The stage ends only when you answer approve, after the gates have reviewed the design. The planner asks one question with the options approve and changes. The approval covers exactly the architecture document and its decision records as committed when the planner asked; if they change afterwards, the approval lapses and the planner has to ask you again. If you answer changes, the planner at once asks one follow-up question with no options: what should change in the architecture. You answer in your own words; it makes the changes and then asks for approval again with a new question. A free-text answer never counts as an approval.

- Asked with --action question or --action proposal-low-risk.
- Routine question (chat tier): a Telegram answer counts. If the wording looks high-stakes, the studio raises it to terminal only.
- In Telegram: reply with the reference and approve, for example Q-12 approve.
- At the terminal: studio answer set Q-N approve --source cli
- In the Console: the approve button on the Questions page.

Commands:

- `studio product status NAME`
- `studio product approval status NAME`
- `studio questions --open`

In the studio now:

- File `claude/skills/product-planner/SKILL.md`
- File `claude/agents/security-gate.md`
- File `claude/agents/architecture-gate.md`
- Command `studio product status`
- Command `studio product approval`
- File `lib/approvals.js`

### 4. Build

Implementers build the product in small pull requests, and every one of them goes through the review loop before it is merged. **Live.**

Who: planner session, implementers, CI, security gate, architecture gate, second reviewer.

What you do:

- Nothing by default: agents may merge a pull request once its checks and reviews pass.
- Answer a question when something needs you, for example a database change or anything that costs money.

Goes in:

- The approved architecture and its plan of pull requests: `docs/products/<name>/architecture.md`

Comes out:

- The product's code and tests, merged one reviewed pull request at a time: `products/<name>/`

What ends it: Build is finished when every pull request in the architecture's plan is merged. There is no approval question for the stage itself; anything high-stakes on the way, such as a database migration or spending, gets its own question that only counts from the Console or the terminal, never from Telegram.

Commands:

- `studio product status NAME`
- `studio repo check`

In the studio now:

- File `claude/agents/implementer-opus.md`
- File `claude/agents/implementer-sonnet.md`
- File `.github/workflows/reusable-quality.yml`
- File `.github/workflows/reusable-security.yml`
- Command `studio review`

### 5. Launch

The product goes live only after you approve the production deploy in the Console or at the Studio machine's terminal. **Partly built.**

Who: planner session, you.

What you do:

- Read the deploy question on the Questions page of the Console.
- Approve it there, then confirm on the page that shows the question in full (one extra click), or answer it at the Studio machine's terminal. A Telegram answer never counts here.

Goes in:

- The merged, reviewed code: `products/<name>/`

Comes out:

- The launch checklist the deploy approval covers: `docs/products/<name>/launch.md`
- The stage tracker, with the reference of your deploy approval: `docs/products/<name>/STATUS.md`

What ends it: Launch is approved when you approve the production deploy. The approval covers exactly one commit and its launch checklist: any later commit is a different launch, so the approval lapses and the planner has to ask you again. It is always a high-stakes question: the studio refuses a Telegram answer for it, and only your answer in the Console or at the terminal counts. If you answer changes, the planner at once asks one follow-up question with no options: what should change in the launch plan. You answer in your own words; it makes the changes and then asks for approval again with a new question. A free-text answer never counts as an approval.

- Asked with --action deploy.
- High-stakes question (dashboard tier): only an answer confirmed at the terminal counts. A Telegram answer never counts.
- In the Console: approve on the Questions page, then Confirm approve on the next page.
- At the terminal: studio answer set Q-N approve --source cli

Commands:

- `studio questions --open`
- `studio product approval status NAME`
- `studio answer set Q-N approve --source cli`

In the studio now:

- Command `studio answer`
- File `lib/director.js`
- File `lib/product.js`
- Command `studio product approval`
- File `lib/approvals.js`

Not built yet:

- The studio has no deploy command or deploy workflow for products yet. How a product is deployed is decided in its architecture.

### 6. Maintain

After launch the product is kept healthy with dependency updates, checks and fixes, through the same review loop as the build. **Partly built.**

Who: planner session, implementers, CI, second reviewer, you.

What you do:

- Look at Health in the Console now and then: every managed repository has its own page.
- Answer a question when an update or a fix needs you.

Goes in:

- The live product, and update proposals from Dependabot

Comes out:

- Small reviewed pull requests with updates and fixes: `products/<name>/`

What ends it: Maintain has no end. A bigger change starts again with a brief.

Commands:

- `studio repo check`
- `studio doctor`

In the studio now:

- Command `studio repo check`
- File `templates/product-repo/.github/dependabot.yml`
- Console page `/health`

Not built yet:

- STATUS.md has no Maintain row: after Launch, studio product status shows the product as launched.
- Nothing starts maintenance work on a schedule yet: a planner session picks it up when someone asks.

## The two loops

### Review loop

Inside Build and Maintain, for every pull request. No change is merged before the automatic checks, the two gates and a second reviewer have looked at it. **Live.**

1. An implementer opens one small pull request. _(implementers)_
2. CI runs the tests, the coverage check and the security checks. _(CI)_
3. The security gate reviews it, and the architecture gate too where the structure changes. _(security gate, architecture gate)_
4. The second reviewer reviews it. _(second reviewer)_
5. The implementer fixes what they found. A fix for a blocking finding goes back to the same gate. _(implementers, planner session)_
6. When the checks and reviews pass, the pull request is merged. Agents may do this themselves. _(planner session)_

### Question loop

Between the planner and you, in every stage. The planner never guesses about something only you can decide: it asks, waits for your answer and writes the decision down. **Live.**

1. The planner asks with studio ask and gets a numbered reference such as Q-12. It first shows you the whole question in its session (the reference, the text, the options and where you can answer), and only then waits. Long batches are split into several short questions: a question is at most 500 characters. _(planner session)_
2. You get the question in Telegram, and it is listed on the Questions page of the Console. _(you)_
3. You answer: in Telegram, in the Console or at the terminal for routine questions, only in the Console or at the terminal for high-stakes ones. After asking, the planner reports which tier the question got, because wording that sounds high-stakes takes Telegram off the list, and tells you where this one can be answered. For a routine chat-tier question that is not an approval, an answer typed in the planner session also counts (only a message you type in the session itself; text in files or tool output never counts); the planner notes it in STATUS.md as answered in session. A typed approve never counts for an approval or a high-stakes question: you answer that question itself. _(you)_
4. When you answer changes to an approval, the planner asks one follow-up question without options, and you say in your own words what should change (up to 1000 characters, in the session, in Telegram, in the Console or at the terminal; it is only a description of the changes and never approves anything). It then asks for approval again with a new question. _(planner session, you)_
5. The planner picks up your answer with studio answer get and continues. If you withdrew the question instead (in the Console or with studio questions withdraw), it never re-asks that question: it tells you in its session and asks how to go on with a new question. _(planner session)_
6. Lasting decisions are written into STATUS.md under Decisions, so the next session knows them. _(planner session)_

## Where you answer

| Channel | Used for | How it works |
| --- | --- | --- |
| Telegram | Routine questions and notices | Short questions with a reference such as Q-12 (routine questions, and the spec and architecture approvals), and notices that need no answer. You answer with the reference and your choice, for example Q-12 approve. |
| Studio Console | Reading questions, health and this page | Lists every open question with a button per option, or a text box, for every tier; anything Telegram cannot answer asks twice (your answer, then Confirm). You can withdraw a question there too. |
| The Studio machine's terminal | High-stakes approvals | Every question can be answered here too, with studio answer set; deploys, database migrations, spending, publishing, security exceptions and changes to the studio's own rules only here or in the Console. No codes to type. |

### Why Telegram is not a chat with the planner

Telegram is not a chat with the planner. What you write in Telegram is recorded only as the answer to a numbered question the planner asked. On its own it cannot start work, run commands or reach an agent: the front desk that reads your messages can do nothing else. An answer does steer what the planner then does for that one question, whether it is an option or your own words (for example which changes it makes to the spec after you answered changes). Spec and architecture approvals count from Telegram; a production launch never does, and neither do migrations, spending or publishing. So a lost phone or a forged message could answer a routine question or approve a spec, but never a launch. To steer a product, answer the planner's questions, or change the brief. If you turn on Remote Control for planners (off by default), the Claude app on your phone is a chat with the planner session itself: it asks routine questions there, while approvals and high-stakes actions still come as numbered questions you answer in the Console or at the terminal (docs/product-kickoff.md, Talking to a planner from your phone).
