# How a product goes from idea to live

<!-- Generated from lifecycle/model.json by `npm run lifecycle:docs`. Do not edit by hand. -->

Every product goes through the same six stages, in this order. Agents do the work; you describe what you want, answer questions and give the approvals that matter. This page shows who does what in each stage, what you personally do, which files come out of it, and what has to happen before the next stage starts.

The same model drives the Product lifecycle page of Studio Console (`studio console`, then Product lifecycle); the Products page shows where each of your products is. Tests fail when a command or file named here stops existing, or when the approvals here differ from the code.

Status: **Live** works today. **Partly built** works, with the missing pieces named. **Planned** is agreed but not built.

## The flow

```mermaid
flowchart LR
  s_brief["1. Brief"]
  s_validation["2. Validation (Partly built)"]
  s_spec["3. Spec and prototype"]
  s_architecture["4. Architecture"]
  s_build["5. Build (Partly built)"]
  s_launch["6. Launch (Partly built)"]
  s_maintain["7. Maintain (Partly built)"]
  s_brief --> s_validation
  s_validation --> s_spec
  s_spec --> s_architecture
  s_architecture --> s_build
  s_build --> s_launch
  s_launch --> s_maintain
  s_build -->|"Review loop"| s_build
  s_maintain -->|"Review loop"| s_maintain
  director(["You, the Product Director"])
  s_validation -.->|"asks you to approve: Telegram, Console or terminal"| director
  s_spec -.->|"asks you to approve: Telegram, Console or terminal"| director
  s_architecture -.->|"asks you to approve: Telegram, Console or terminal"| director
  s_launch -.->|"asks you to approve: Console or terminal"| director
  classDef partly stroke-dasharray: 6 3
  classDef planned stroke-dasharray: 2 3,opacity:0.8
  class s_validation,s_build,s_launch,s_maintain partly
```

## Who takes part

| Role | What they do |
| --- | --- |
| Product Director | You. You decide what gets built and approve the gates that matter. You review designs and outcomes, not code. |
| Product Lead | The lead agent for one product: a fresh top-tier Claude session that runs it with the product-lead skill. It plans, decides and reviews, asks you questions, hands work to the Software Factory and reviews its results. It works inside a sandbox the computer itself enforces: no network (local ports for tests are off unless you switch them on with STUDIO\_PRODUCT\_LEAD\_LOCAL\_PORTS), no reading of your passwords or logins, and writes only inside the product's working copy and the test tooling's own temporary folders. It saves its work with studio product commit and installs packages with studio product install (the official npm registry only). It cannot run git commit or npm ci itself. |
| Market Analyst | A locked-down Claude session that does the Validation market research (studio product research). It can only search the web and read pages, writes one research document into the studio state folder, and decides nothing. |
| Senior Engineer | A Claude agent (Opus) that writes the code for hard or security-sensitive work, one small slice at a time. Inside a product it runs as a subagent of the Product Lead, in the same sandbox. Part of the Software Factory. |
| Engineer | A Claude agent (Sonnet) that writes the code for routine, well-scoped work and fixes review comments, one small slice at a time. Inside a product it runs as a subagent of the Product Lead, in the same sandbox. Part of the Software Factory. |
| Code Reviewer | An independent reviewer of every pull request, run with studio review outside the Product Lead's session: Codex by default for the studio's own pull requests; for a product's pull requests always Claude, shut inside a throwaway copy of the code, because Codex cannot be kept from reading the rest of the machine. Part of the Software Factory. |
| Security Reviewer | A read-only Claude agent that reviews every change for security problems. It never edits. Part of the Software Factory. |
| Architecture Reviewer | A read-only Claude agent that checks that a change respects the agreed structure and boundaries. It never edits. Part of the Software Factory. |
| CI | The automatic checks on GitHub (tests, coverage and security checks) that run on every pull request. |

## The stages

### 1. Brief

You describe the product you want, and the Product Lead asks you one batch of questions so that nothing important is left to guesswork. The Product Lead works inside a sandbox: no network (local ports for tests are off unless you switch them on), no access to your credentials, and writes only inside the product's working copy and the test tooling's own temporary folders. **Live.**

Who: you, Product Lead.

What you do:

- Start the product with New product on the Products page: a form with one field per heading of the brief, the constraints as small fields and the look. It creates the product with your brief and opens the Products page at its card. Then press Start the Product Lead on that card; Stop is under More.
- Or work in a terminal: studio product new NAME, fill in brief.md, then studio product start NAME. The Product Lead does not start while the brief is still the template. It runs in its own terminal session: studio product attach NAME shows it. A new working copy first asks Claude Code's folder-trust question, so attach once and answer it.
- Answer the Product Lead's one batch of questions in Needs you, the Console's home page (on your phone too). Correct any assumption it wrote down.

Goes in:

- Your idea for the product

Comes out:

- The brief, with your answers and the Product Lead's assumptions: `docs/products/<name>/brief.md`
- The stage tracker that every later stage updates: `docs/products/<name>/STATUS.md`

What ends it: If brief.md is still empty, the Product Lead stops and tells you in the session which file to fill in, and offers to take the brief by dictation there; it sends one short question, not a request to dictate everything. The brief is finished when your answers are written into brief.md and the Product Lead sets Brief to done in STATUS.md. There is no separate approval: you approve the result in the next stage.

Commands:

- `studio product new NAME`
- `studio product start NAME`
- `studio product attach NAME`
- `studio product stop NAME`
- `studio product sessions`
- `studio product status NAME`
- `studio questions --open`

In the studio now:

- Command `studio product new`
- File `templates/product/brief.md`
- Console page `/products/new`
- File `dashboard/brief-form.js`
- File `claude/skills/product-lead/SKILL.md`
- Command `studio product start`
- File `lib/product-lead.js`
- File `dashboard/lifecycle-page.js`
- Command `studio product sessions`
- Command `studio product attach`
- Command `studio product stop`
- Console page `/lifecycle`

### 2. Validation

Before anything is designed, the Market Analyst, a separate research session, checks on the public web whether the product is worth building: who has the problem, the competitors and their prices, how it could stand out, a rough revenue and cost picture, feasibility, risks and the cheapest real test of demand. Then you decide: go, no-go or change direction. **Partly built.**

Who: Product Lead, Market Analyst, you.

What you do:

- The Product Lead starts the research itself once the brief is done. You can also run it from More on the product's card on the Products page, or at a terminal: studio product research NAME. Its search queries describe the market and go to Anthropic's web search (Claude Code's own, on the research login's Claude subscription); the pages found are fetched from this machine. Your brief text is not sent as it is, but the idea can be inferred from the queries.
- Read the research on the product's card (View research) and the Product Lead's short summary. Every fact carries its source address; Unknown means nothing was found. Desk research does not prove that people will pay.
- Answer the Product Lead's question with go, no-go or change direction. On change direction, say in your own words what should change when the Product Lead asks.

Goes in:

- The finished brief, as committed on the product's branch: `docs/products/<name>/brief.md`

Comes out:

- The research document (untrusted research, kept on this machine only, never in a repository): `~/.local/state/studio/research/products/<name>/validation.md` (on the Studio machine)
- The stage tracker, with the reference of your go or no-go: `docs/products/<name>/STATUS.md`

What ends it: The stage ends only when you answer go. The Product Lead asks with studio product approval request NAME validation, which offers go, no-go and change direction and records the fingerprint of what you decide on: the brief as committed and the research document in the state folder (its run and short digest, shown on the question and on the research page). Go approves Validation; studio product approval status says whether it still stands: a commit that changes the brief, or a new research run, makes it lapse, and you are asked again. No-go stops the product: nothing after it starts until you answer a newer validation request go or change direction (an open question does not lift it). No spec work starts before go. If you answer change direction with a note that says what should change (the Console's note field, or studio answer set --note), the Product Lead uses it; without one, it at once asks one follow-up question with no options: what should change in the direction. You answer in your own words; it updates the brief, has the research run again (any committed change to the brief needs a new run), and asks you again with a new question. A free-text answer never counts as an approval.

- Asked with --action question.
- Routine question (chat tier): a Telegram answer counts. If the wording looks high-stakes, the studio raises it, and then only the Console or the terminal counts.
- In Telegram: reply with the reference and your answer, for example Q-12 go.
- At the terminal: studio answer set Q-N go --source cli
- In the Console: the answer buttons in Needs you or on the Questions page.

Commands:

- `studio product research NAME`
- `studio product research status NAME`
- `studio product research show NAME`
- `studio product research stop NAME`
- `studio product research login`
- `studio questions --open`
- `studio product approval status NAME validation`

In the studio now:

- Command `studio product research`
- File `lib/research.js`
- File `lib/research-hook.js`
- File `lib/research-seen.js`
- File `lib/web-policy.js`
- File `lib/research-doc.js`
- File `lib/research-backend.js`
- File `lib/approval-record.js`

Not built yet:

- A first real run is recorded: Claude Code's built-in web search and page reader, the research session's own subscription sign-in (studio product research login) and the configured model.
- That run shows real search results reach the hook with their addresses, and pages at those addresses are read.
- The real model writes the ten-heading document with a go, no-go or change direction recommendation researching without a limit on search calls, pages or time (the Director's decision of 2026-12-31) until further searching stops changing the conclusion, and the stall stop (60 minutes without any output) never stops an active run, including the long final answer.
- The start-up event of a subscription session is checked (its apiKeySource value), and the Director's go or no-go on a real studio product approval request is recorded and verified by studio product approval status and studio product status.

### 3. Spec and prototype

The Product Lead writes the spec and builds a clickable prototype from design-system parts, and you review the two together. **Live.**

Who: Product Lead, you.

What you do:

- Click through the prototype in the preview, or read the screenshots.
- Answer the approval question with approve, or with changes and a note that says what should change (without a note, the Product Lead asks you).

Goes in:

- The finished brief: `docs/products/<name>/brief.md`

Comes out:

- The spec: screens, flows and requirements: `docs/products/<name>/spec.md`
- The clickable prototype (static pages): `products/<name>/prototype/`
- The map that links each requirement to its screens: `products/<name>/prototype/map.json`
- Screenshots in light and dark, desktop and phone width (in the kickoff working copy): `docs/products/<name>/screenshots/index.md`

What ends it: The stage ends only when you answer approve. The Product Lead asks one question with the options approve and changes. studio product status checks that the approval is a real, answered, fingerprinted approval question for this product. The approval covers exactly the spec and the prototype as they were committed when the Product Lead asked: the studio records a fingerprint of those files with your approve, and if they change afterwards the approval lapses and the Product Lead has to ask you again. If you answer changes with a note that says what should change, the Product Lead uses it; without one, it at once asks one follow-up question with no options: what should change in the spec and prototype. You answer in your own words; it makes the changes and then asks for approval again with a new question. A free-text answer never counts as an approval.

- Asked with --action question.
- Routine question (chat tier): a Telegram answer counts. If the wording looks high-stakes, the studio raises it, and then only the Console or the terminal counts.
- In Telegram: reply with the reference and approve, for example Q-12 approve.
- At the terminal: studio answer set Q-N approve --source cli
- In the Console: the approve button in Needs you or on the Questions page.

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
- File `claude/skills/product-lead/prototype.md`
- Command `studio product approval`
- File `lib/approvals.js`

### 4. Architecture

The Product Lead designs how the product will be built, and the Security Reviewer and the Architecture Reviewer review that design before you approve it. **Live.**

Who: Product Lead, Security Reviewer, Architecture Reviewer, you.

What you do:

- Read the Product Lead's short summary, and architecture.md on the product's branch if you want the detail.
- Approve it, or answer changes with a note that says what should change (without a note, the Product Lead asks). You review the design, not code.

Goes in:

- The approved spec: `docs/products/<name>/spec.md`
- The approved prototype: `products/<name>/prototype/`

Comes out:

- The architecture: parts, data, security and the plan of small pull requests: `docs/products/<name>/architecture.md`

What ends it: The stage ends only when you answer approve, after the Security and Architecture Reviewers have reviewed the design. The Product Lead asks one question with the options approve and changes. The approval covers exactly the architecture document and its decision records as committed when the Product Lead asked; if they change afterwards, the approval lapses and the Product Lead has to ask you again. If you answer changes with a note that says what should change, the Product Lead uses it; without one, it at once asks one follow-up question with no options: what should change in the architecture. You answer in your own words; it makes the changes and then asks for approval again with a new question. A free-text answer never counts as an approval.

- Asked with --action question.
- Routine question (chat tier): a Telegram answer counts. If the wording looks high-stakes, the studio raises it, and then only the Console or the terminal counts.
- In Telegram: reply with the reference and approve, for example Q-12 approve.
- At the terminal: studio answer set Q-N approve --source cli
- In the Console: the approve button in Needs you or on the Questions page.

Commands:

- `studio product status NAME`
- `studio product approval status NAME`
- `studio questions --open`

In the studio now:

- File `claude/skills/product-lead/SKILL.md`
- File `claude/agents/security-reviewer.md`
- File `claude/agents/architecture-reviewer.md`
- Command `studio product status`
- Command `studio product approval`
- File `lib/approvals.js`

### 5. Build (Software Factory)

The Software Factory builds the product in small slices: the Product Lead plans each one, a Senior Engineer or an Engineer implements it inside the Product Lead's session, and the Security and Architecture Reviewers check it there. studio product pr then pushes the slice to its own branch, opens the pull request, runs the Code Reviewer and a security review on the exact commit, and merges it once everything passes. **Partly built.**

Who: Product Lead, Senior Engineer, Engineer, Security Reviewer, Architecture Reviewer, CI, Code Reviewer, you.

The Software Factory: The build machinery: the Senior Engineer and the Engineer write the code, the automatic checks and three reviewers look at every pull request, and it is merged once all of them pass. The engineers and the Security and Architecture Reviewers work inside the Product Lead's session; studio product pr pushes, reviews and merges outside it, and asks you only for migrations, deploy settings, new dependencies or anything it cannot settle.

1. Plan a slice: the Product Lead picks the next small change from the architecture's plan and briefs a Senior Engineer or an Engineer. _(Product Lead)_
2. Implement: the Senior Engineer (hard or security-sensitive work) or the Engineer (routine work) runs as a subagent in the Product Lead's session, under the same sandbox, and writes the code and its tests in the product's kickoff working copy. The Product Lead saves it with studio product commit. _(Senior Engineer, Engineer, Product Lead)_
3. Security and Architecture Reviewers: subagents in the same session review the committed change, the Architecture Reviewer where the structure changes. A fix for a blocking finding goes back to the same reviewer. _(Security Reviewer, Architecture Reviewer)_
4. Open the pull request: studio product pr ship checks the slice first (the product's own folders only, its size, the approvals, a secret scan of every added line), then pushes it to its own branch product/NAME/NN-slug and opens the pull request. Nothing is ever force-pushed or pushed to main. _(Product Lead)_
5. Checks: CI runs the tests, the coverage check and the security checks on the pull request. _(CI)_
6. Code Reviewer and a security review: the harness runs both on the exact commit of the pull request, outside the session, with the Claude reviewer only (never Codex), shut inside a throwaway copy of that commit. A high or medium finding goes back to the Product Lead (studio product pr findings) for a fix; after three rounds it asks you. _(Code Reviewer, Security Reviewer)_
7. Merge: once every required check is green on that commit, both reviews found nothing high or medium and nobody else left an open thread, the harness checks the pull request again and squash-merges exactly that commit. Database migrations, deploy settings and new dependencies wait for your answer first. _(Product Lead)_

What you do:

- Answer when studio product pr asks: a database migration or schema, deploy settings, a new dependency, review comments from someone other than the harness, or findings still open after three rounds. The pull request stays open until you do.
- Answer a question when something needs you, for example a database change or anything that costs money.
- If the Product Lead changed files that decide what its check commands run (package scripts, the lockfile, hooks, test settings), its check commands ask first. Read the list and press Accept these changes on the Product Lead's card or its Needs you row, or run studio product accept-check-files NAME in a terminal.

Goes in:

- The approved architecture and its plan of pull requests: `docs/products/<name>/architecture.md`

Comes out:

- The product's code and tests, merged one reviewed pull request at a time: `products/<name>/`

What ends it: Build is finished when every pull request in the architecture's plan is merged. There is no approval question for the stage itself; anything high-stakes on the way, such as a database migration or spending, gets its own question that only counts from the Console or the terminal, never from Telegram.

Commands:

- `studio product status NAME`
- `studio product pr status NAME`
- `studio product accept-check-files NAME`
- `studio repo check`

In the studio now:

- File `claude/agents/senior-engineer.md`
- File `claude/agents/engineer.md`
- File `claude/agents/security-reviewer.md`
- File `claude/agents/architecture-reviewer.md`
- File `.github/workflows/reusable-quality.yml`
- File `.github/workflows/reusable-security.yml`
- Command `studio review`
- File `lib/product-lead-guard.js`
- Command `studio product commit`
- Command `studio product install`
- Command `studio product accept-check-files`
- Command `studio product pr`
- File `lib/product-pr.js`
- File `lib/product-pr-worker.js`

Not built yet:

- The Console's list of a product's pull requests, and resuming a waiting slice from the Console once you answer.
- A required review status on GitHub, so the default branch itself refuses a merge without the harness's reviews.
- Stacked slices (more than one open pull request per product) and pull requests to the shared packages.

### 6. Launch

The product goes live only after you approve the production deploy in the Console or at the Studio machine's terminal. **Partly built.**

Who: Product Lead, you.

What you do:

- Read the deploy question in Needs you or on the Questions page of the Console, also on your phone.
- Approve it there, then confirm on the page that shows the question in full (one extra click), or answer it at the Studio machine's terminal. A Telegram answer never counts here.

Goes in:

- The merged, reviewed code: `products/<name>/`

Comes out:

- The launch checklist the deploy approval covers: `docs/products/<name>/launch.md`
- The stage tracker, with the reference of your deploy approval: `docs/products/<name>/STATUS.md`

What ends it: Launch is approved when you approve the production deploy. The approval covers deploying exactly one commit, with its launch checklist. Before deploying, the Product Lead checks with studio product approval status NAME launch --commit SHA (the commit's full id) that the commit it deploys is the approved one; anything else needs a new approval. It is always a high-stakes question: the studio refuses a Telegram answer for it, and only your answer in the Console or at the terminal counts. If you answer changes with a note that says what should change, the Product Lead uses it; without one, it at once asks one follow-up question with no options: what should change in the launch plan. You answer in your own words; it makes the changes and then asks for approval again with a new question. A free-text answer never counts as an approval.

- Asked with --action deploy.
- High-stakes question (dashboard tier): only an answer you give in the Console (with its extra Confirm) or at the terminal counts. A Telegram answer never counts.
- In the Console: approve in Needs you or on the Questions page, then Confirm approve on the next page.
- At the terminal: studio answer set Q-N approve --source cli

Commands:

- `studio questions --open`
- `studio product approval status NAME launch --commit SHA`
- `studio answer set Q-N approve --source cli`

In the studio now:

- Command `studio answer`
- File `lib/director.js`
- File `lib/product.js`
- Command `studio product approval`
- File `lib/approvals.js`

Not built yet:

- The studio has no deploy command or deploy workflow for products yet. How a product is deployed is decided in its architecture.
- No harness step enforces the deploy approval yet: a deploy command or workflow that refuses any commit but the approved one (studio product approval status NAME launch --commit SHA) is not built; today the Product Lead runs that check before deploying.

### 7. Maintain

After launch the product is kept healthy with dependency updates, checks and fixes, through the same review loop as the build. **Partly built.**

Who: Product Lead, Senior Engineer, Engineer, CI, Code Reviewer, you.

What you do:

- Look at Health in the Console now and then: every managed repository has its own page. A setting only GitHub's admins can see waits for you there: check it on GitHub, then press Mark as checked.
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
- File `templates/product/STATUS.md`
- Command `studio product status`
- Console page `/health`

Not built yet:

- Nothing starts maintenance work on a schedule yet: a Product Lead session picks it up when someone asks.

## The two loops

### Review loop

Inside Build and Maintain, for every pull request. No change is merged before the automatic checks, the Code Reviewer and the Security and Architecture Reviewers have looked at it. **Partly built.**

1. A Senior Engineer or an Engineer makes one small change, and it reaches GitHub as a pull request. For a product you push it and open the pull request yourself for now (see Build). _(Senior Engineer, Engineer)_
2. CI runs the tests, the coverage check and the security checks. _(CI)_
3. The Security Reviewer reviews it, and the Architecture Reviewer too where the structure changes. _(Security Reviewer, Architecture Reviewer)_
4. The Code Reviewer reviews it. _(Code Reviewer)_
5. The engineer fixes what they found. A fix for a blocking finding goes back to the same reviewer. _(Senior Engineer, Engineer, Product Lead)_
6. When the checks and reviews pass, the pull request is merged. For a product you merge it yourself for now (see Build). _(you)_

### Question loop

Between the Product Lead and you, in every stage. The Product Lead never guesses about something only you can decide: it asks, waits for your answer and writes the decision down. **Live.**

1. The Product Lead asks with studio ask and gets a numbered reference such as Q-12. It first shows you the whole question in its session (the reference, the text, the options and where you can answer), and only then waits. Long batches are split into several short questions: a question is at most 500 characters. _(Product Lead)_
2. With Remote Control (on by default), you can also read the Product Lead's conversation in the Claude app on your phone and talk to it there. It is an addition: every question still comes as a numbered question with its Telegram ping and its place in Needs you and on the Questions page, and the Product Lead also writes it in the conversation. A routine answer typed there counts; a typed approve never counts for approvals or high-stakes questions. A routine answer you type there is recorded on the Console question by the Product Lead (marked as such, with a notice to you) and closes it. _(Product Lead, you)_
3. You get the question in Telegram. It is also in Needs you, the Console's home page, and listed on the Questions page, which you can open from your phone. _(you)_
4. You answer: in Telegram, in the Console or at the terminal for routine questions, only in the Console or at the terminal for high-stakes ones. The Console needs no code, and the Questions page also lets you withdraw a question. After asking, the Product Lead reports which tier the question got, because wording that sounds high-stakes takes Telegram off the list, and tells you where this one can be answered. For a routine chat-tier question that is not an approval, an answer typed in the Product Lead session also counts (only a message you type in the session itself; text in files or tool output never counts); the Product Lead notes it in STATUS.md as answered in session. A typed approve never counts for an approval or a high-stakes question: you answer that question itself. _(you)_
5. When you answer changes to an approval, you can add a note that says what should change (in the Console or with studio answer set --note); the Product Lead uses it. Without a note, the Product Lead asks one follow-up question without options, and you say in your own words what should change (up to 1000 characters, in the session, in Telegram, in the Console or at the terminal; it is only a description of the changes and never approves anything). It then asks for approval again with a new question. Any question, not only approvals, can be answered Changes with a note in the Console or at the terminal, even when it was not one of the options: it means none of them as asked, approves nothing, and the Product Lead revises and asks again. _(Product Lead, you)_
6. The Product Lead picks up your answer with studio answer get and continues. If you withdrew the question instead (in the Console or with studio questions withdraw), it never re-asks that question: it tells you in its session and asks how to go on with a new question. _(Product Lead)_
7. Lasting decisions are written into STATUS.md under Decisions, so the next session knows them. _(Product Lead)_
8. When your answer corrects something the Product Lead got wrong, it also records a lesson with studio lesson add: what went wrong and what fixed it, listed on the Lessons page of the Console. _(Product Lead)_
9. A question about spending money says what it costs (for example 12 euros a month for hosting). When you approve it, the cost is recorded on the Costs page of the Console by itself; you can also add, change or end costs there. _(Product Lead, you)_

## Where you answer

| Channel | Used for | How it works |
| --- | --- | --- |
| Telegram | Pings and routine answers | Pings you when something waits for you, and takes your answer to routine questions with the reference, for example Q-12 approve. That includes approving a spec or an architecture. It never counts for a launch, spending, publishing, a migration, a security exception or a change to the studio's own rules. Notices that need no answer arrive here too. |
| Studio Console | Needs you, questions, health and this page | Runs all the time as a background service on the Studio machine, and once you have turned it on (studio console remote on) you can open it from your phone over Tailscale. Needs you is its home page: open questions, Product Leads waiting for you, then health. You answer every tier there with a button or a text box, with no codes, and can add a note to any choice (for example what should change); anything Telegram cannot answer asks twice (your answer, then Confirm). You can also withdraw a question, press Mark as checked, start and stop Product Leads and press Accept these changes there. |
| The Studio machine's terminal | High-stakes approvals | Every question can be answered here too, with studio answer set; deploys, database migrations, spending, publishing, security exceptions and changes to the studio's own rules only here or in the Console. No codes to type. |

### Why Telegram is not a chat with the Product Lead

Telegram is not a chat with the Product Lead. What you write in Telegram is recorded only as the answer to a numbered question the Product Lead asked. On its own it cannot start work, run commands or reach an agent: the front desk that reads your messages can do nothing else. An answer does steer what the Product Lead then does for that one question, whether it is an option or your own words (for example which changes it makes to the spec after you answered changes). Spec and architecture approvals count from Telegram; a production launch never does, and neither do migrations, spending, publishing or security exceptions. So a lost phone or a forged message could answer a routine question or approve a spec, but never a launch. To steer a product, answer the Product Lead's questions, or change the brief. With Remote Control for Product Leads (on by default), the Claude app on your phone is also a chat with the Product Lead session itself. Every question still comes as a numbered question in the Console and Telegram, and the Product Lead repeats it in the conversation. A routine answer you type there is recorded by the Product Lead on that question, marked as recorded by it, and you get a notice; approvals and high-stakes actions only count when you answer them in the Console or at the terminal (docs/product-kickoff.md, Talking to a Product Lead from your phone).
