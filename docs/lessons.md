# Lessons

A lesson is one short record of something that went wrong and what fixed it, so the same mistake does not happen again. Lessons are the first half of The Loop in [architecture.md](architecture.md): they are collected now; analysing them and proposing rule changes (harness rules, which need the Product Director's approval) come later, on real data.

## What a lesson holds

- `--stage`: brief, spec, architecture, build, launch, maintain, or harness (the studio's own tools).
- `--kind`: `correction` (the Director corrected the work), `review` (a reviewer or gate sent it back), `failure` (a check, tool or process failed in a way worth remembering) or `idea`.
- `--product` (optional): a product the studio knows (`studio product list`, or one with a planner session).
- A short title (at most 120 characters), `--what` went wrong and what fixed it (`--fix`), at most 1500 characters each. `--what -` or `--fix -` reads that text from stdin.
- `--ref` (optional): a question ref (`Q-12`), a pull request number (`#12`) or a pull request URL on github.com.
- Recorded by the harness itself: the id (`L-7`), the time, the studio commit, and where it came from (a planner session, another agent session, the Director's terminal, or the Console).

Lessons never hold secrets, customer data or code. Text that looks like a token or key, an email address or a code block is refused; control and invisible characters are stripped. Describe the cause and the fix in words and point to the PR.

## Who records them

- Agents and planners, with `studio lesson add`, when the Director corrects something they produced, when a review, gate or check sends their work back for a reason likely to recur, or when a tool or process failure cost real time. One lesson per cause, not per symptom; no routine review nits. The rule is in [claude/STUDIO.md](../claude/STUDIO.md) and the product-planner skill. A planner runs it from inside its sandbox like `studio ask` (the command runs outside it), with the text as arguments.
- The Director, at a terminal or with "Add a lesson" on the Console's Lessons page (what is typed there is kept as a draft in that browser until the lesson is recorded).

Only the Director removes a lesson: `studio lesson remove L-7 [--reason "text"]` at their own terminal, or Remove in the Console. The command refuses in agent and CI sessions, and planner sessions deny it.

## Reading them

```sh
studio lesson list [--product NAME] [--stage STAGE] [--kind KIND] [--json]
studio lesson show L-7 [--json]
```

The Console's Lessons page lists them newest first, with filters by product, stage and kind.

## Where they live

In the state folder (`STUDIO_STATE_DIR`), folder `lessons/` (mode 700, files 600):

- `lessons.jsonl`: one lesson per line, appended under a lock. Removing a lesson rewrites the file without it, so its text really leaves the disk.
- `audit.jsonl`: append-only, one line per add and remove (id, source, time, and the reason for a removal), never the lesson's text.
- `ids/`: one empty file per id given out, so an id is never reused.

The store holds at most 4 MB; beyond that, adds are refused until old lessons are removed.
